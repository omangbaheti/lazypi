import { unlinkSync } from "node:fs";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import type { Checkpoint, RawTimelineEntry, ToolCallRecord } from "./types.ts";

export const LIVE_STREAM_DIR_NAME = ".lazypi-live";
export const LIVE_STREAM_STALE_MS = 15_000;
const MIN_PUBLISH_INTERVAL_MS = 120;
const MAX_SIDECAR_TOOLS = 32;
const MAX_SIDECAR_TOOL_OUTPUT_CHARS = 24_000;
const MAX_SIDECAR_TIMELINE_ENTRIES = 64;

export interface LiveStreamCheckpointPayload {
	id: string;
	index: number;
	title: string;
	createdAt: number;
	userPrompt: string;
	assistantText: string;
	thinkingText: string;
	streaming: boolean;
	livePhase?: Checkpoint["livePhase"];
	timeline?: RawTimelineEntry[];
	tools: ToolCallRecord[];
}

export interface LiveStreamSnapshot {
	version: 1;
	sessionPath: string;
	updatedAt: number;
	pid: number;
	checkpoint: LiveStreamCheckpointPayload;
}

export function resolveLiveStreamDir(sessionPath: string): string {
	return join(dirname(sessionPath), LIVE_STREAM_DIR_NAME);
}

export function resolveLiveStreamFileName(sessionPath: string): string {
	const base = basename(sessionPath, ".jsonl") || basename(sessionPath);
	return `${base}.json`;
}

export function resolveLiveStreamPath(sessionPath: string): string {
	return join(resolveLiveStreamDir(sessionPath), resolveLiveStreamFileName(sessionPath));
}

function compactToolForSidecar(tool: ToolCallRecord): ToolCallRecord {
	const output = tool.output && tool.output.length > MAX_SIDECAR_TOOL_OUTPUT_CHARS
		? `… ${tool.output.length - MAX_SIDECAR_TOOL_OUTPUT_CHARS} earlier chars …\n${tool.output.slice(-MAX_SIDECAR_TOOL_OUTPUT_CHARS)}`
		: tool.output;
	return {
		id: tool.id,
		name: tool.name,
		target: tool.target,
		status: tool.status,
		summary: tool.summary,
		startedAt: tool.startedAt,
		durationMs: tool.durationMs,
		expanded: false,
		output,
		...(tool.children?.length ? { children: tool.children } : {}),
	};
}

export function buildLiveStreamSnapshot(sessionPath: string, ckpt: Checkpoint, now = Date.now()): LiveStreamSnapshot {
	const tools = ckpt.tools.length > MAX_SIDECAR_TOOLS
		? ckpt.tools.slice(-MAX_SIDECAR_TOOLS).map(compactToolForSidecar)
		: ckpt.tools.map(compactToolForSidecar);
	const timeline = ckpt.timeline && ckpt.timeline.length > MAX_SIDECAR_TIMELINE_ENTRIES
		? ckpt.timeline.slice(-MAX_SIDECAR_TIMELINE_ENTRIES)
		: ckpt.timeline ? ckpt.timeline.slice() : undefined;
	return {
		version: 1,
		sessionPath,
		updatedAt: now,
		pid: process.pid,
		checkpoint: {
			id: ckpt.id,
			index: ckpt.index,
			title: ckpt.title,
			createdAt: ckpt.createdAt,
			userPrompt: ckpt.userPrompt,
			assistantText: ckpt.assistantText,
			thinkingText: ckpt.thinkingText,
			streaming: ckpt.streaming,
			livePhase: ckpt.livePhase,
			timeline,
			tools,
		},
	};
}

export async function readLiveStreamSnapshotAsync(sessionPath: string, now = Date.now()): Promise<LiveStreamSnapshot | null> {
	if (!sessionPath) return null;
	const target = resolveLiveStreamPath(sessionPath);
	try {
		const raw = await readFile(target, "utf8");
		const parsed = JSON.parse(raw) as Partial<LiveStreamSnapshot> | null;
		if (!parsed || parsed.version !== 1 || typeof parsed.updatedAt !== "number" || !parsed.checkpoint) return null;
		if (!parsed.checkpoint.streaming) return null;
		if (now - parsed.updatedAt > LIVE_STREAM_STALE_MS) return null;
		return parsed as LiveStreamSnapshot;
	} catch {
		return null;
	}
}

let nextLiveMergeVersion = 1;

export function mergeLiveStreamCheckpoint(baseCheckpoints: readonly Checkpoint[], snap: LiveStreamSnapshot | null): Checkpoint[] {
	if (!snap || !snap.checkpoint.streaming) return baseCheckpoints as Checkpoint[];
	const c = snap.checkpoint;
	const tail = baseCheckpoints.at(-1);
	const tailPrompt = tail?.userPrompt.trim() ?? "";
	const livePrompt = c.userPrompt.trim();
	const matchesTail = Boolean(
		tail && (
			tailPrompt.length > 0 && livePrompt.length > 0
				? tailPrompt === livePrompt
				: tail.id === c.id
		),
	);
	const nextIndex = matchesTail && tail ? tail.index : baseCheckpoints.length + 1;
	const nextId = matchesTail && tail ? tail.id : `c${String(nextIndex).padStart(2, "0")}`;
	const version = ++nextLiveMergeVersion;
	const mergedCkpt: Checkpoint = {
		id: nextId,
		index: nextIndex,
		title: c.title || tail?.title || "Streaming…",
		createdAt: tail && matchesTail ? tail.createdAt : c.createdAt,
		pinned: tail && matchesTail ? tail.pinned : false,
		userPrompt: c.userPrompt || (tail && matchesTail ? tail.userPrompt : ""),
		assistantText: c.assistantText,
		thinkingText: c.thinkingText,
		timeline: c.timeline,
		tools: c.tools,
		diffs: tail && matchesTail ? tail.diffs : [],
		streaming: true,
		livePhase: c.livePhase,
		firstEntryId: tail && matchesTail ? tail.firstEntryId : undefined,
		tailEntryId: tail && matchesTail ? tail.tailEntryId : undefined,
		version,
	};
	if (matchesTail) return [...baseCheckpoints.slice(0, -1), mergedCkpt];
	return [...baseCheckpoints, mergedCkpt];
}

export class LiveStreamPublisher {
	private readonly enabled: boolean;
	private readonly intervalMs: number;
	private timer: ReturnType<typeof setTimeout> | undefined;
	private lastPublishedAt = 0;
	private writeInFlight = false;
	private pendingPayload: { sessionPath: string; checkpoint: Checkpoint } | undefined;
	private activeSessionPath: string | undefined;
	private ensuredDirs = new Set<string>();
	private gen = 0;

	constructor(options?: { enableInTests?: boolean; intervalMs?: number }) {
		this.enabled = options?.enableInTests ? true : !process.env.NODE_TEST_CONTEXT;
		this.intervalMs = options?.intervalMs ?? MIN_PUBLISH_INTERVAL_MS;
	}

	schedule(sessionPath: string | undefined, ckpt: Checkpoint | undefined): void {
		if (!this.enabled || !sessionPath || !ckpt || !ckpt.streaming) return;
		if (this.activeSessionPath && this.activeSessionPath !== sessionPath) {
			this.clearSync(this.activeSessionPath);
		}
		this.activeSessionPath = sessionPath;
		this.pendingPayload = { sessionPath, checkpoint: ckpt };
		if (this.writeInFlight) return;
		const elapsed = Date.now() - this.lastPublishedAt;
		if (elapsed >= this.intervalMs) {
			if (this.timer) { clearTimeout(this.timer); this.timer = undefined; }
			void this.flushNow();
			return;
		}
		this.timer ??= setTimeout(() => {
			this.timer = undefined;
			void this.flushNow();
		}, this.intervalMs - elapsed);
		this.timer.unref?.();
	}

	private async flushNow(): Promise<void> {
		if (this.writeInFlight || !this.pendingPayload) return;
		const next = this.pendingPayload;
		this.pendingPayload = undefined;
		const myGen = this.gen;
		this.writeInFlight = true;
		try {
			const dir = resolveLiveStreamDir(next.sessionPath);
			if (!this.ensuredDirs.has(dir)) {
				await mkdir(dir, { recursive: true });
				this.ensuredDirs.add(dir);
			}
			if (myGen !== this.gen) return;
			const target = resolveLiveStreamPath(next.sessionPath);
			const tmp = `${target}.${process.pid}.${Date.now()}.tmp`;
			const snap = buildLiveStreamSnapshot(next.sessionPath, next.checkpoint);
			await writeFile(tmp, JSON.stringify(snap), "utf8");
			if (myGen !== this.gen) {
				await rm(tmp, { force: true }).catch(() => {});
				return;
			}
			await rename(tmp, target);
			this.lastPublishedAt = Date.now();
		} catch {} finally {
			this.writeInFlight = false;
			if (this.pendingPayload && myGen === this.gen) {
				const elapsed = Date.now() - this.lastPublishedAt;
				if (elapsed >= this.intervalMs) void this.flushNow();
				else {
					this.timer ??= setTimeout(() => { this.timer = undefined; void this.flushNow(); }, this.intervalMs - elapsed);
					this.timer.unref?.();
				}
			}
		}
	}

	clear(sessionPath?: string): void {
		const targetSession = sessionPath ?? this.activeSessionPath;
		this.gen++;
		if (this.timer) { clearTimeout(this.timer); this.timer = undefined; }
		this.pendingPayload = undefined;
		if (!sessionPath || sessionPath === this.activeSessionPath) this.activeSessionPath = undefined;
		if (!this.enabled || !targetSession) return;
		void rm(resolveLiveStreamPath(targetSession), { force: true }).catch(() => {});
	}

	clearSync(sessionPath?: string): void {
		const targetSession = sessionPath ?? this.activeSessionPath;
		this.gen++;
		if (this.timer) { clearTimeout(this.timer); this.timer = undefined; }
		this.pendingPayload = undefined;
		if (!sessionPath || sessionPath === this.activeSessionPath) this.activeSessionPath = undefined;
		if (!this.enabled || !targetSession) return;
		try { unlinkSync(resolveLiveStreamPath(targetSession)); } catch {}
	}
}
