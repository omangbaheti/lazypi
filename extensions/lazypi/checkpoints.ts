import { readFileSync, statSync } from "node:fs";
import {
	describeAskUserTarget,
	formatAskUserResult,
	isAskUserQuestionTool,
} from "./ask-user-question.ts";
import {
	PromptCacheTracker,
	type CacheTurnResult,
} from "./cache-telemetry.ts";
import { normalizeDiffPath } from "./git.ts";
import { formatPromptForDisplay } from "./skill-tags.ts";
import { normalizeLineEndings, normalizeWslPath } from "./terminal.ts";
import type {
	Checkpoint,
	CheckpointFilter,
	DiffHunkLine,
	FileDiffRecord,
	PromptCacheSummary,
	PromptCacheUsage,
	RawTimelineEntry,
	SessionCheckpointDiffEntry,
	SessionCheckpointEntry,
	SessionPinEntry,
	ToolCallRecord,
	UserBashRecord,
} from "./types.ts";

export const CHECKPOINT_ENTRY_TYPE = "lazypi:checkpoint";
export const CHECKPOINT_DIFF_ENTRY_TYPE = "lazypi:checkpoint-diff";
export const PIN_ENTRY_TYPE = "lazypi:pin";
export const UI_ENTRY_TYPE = "lazypi:ui";

const MAX_PERSISTED_DIFF_FILES = 60;
const MAX_PERSISTED_DIFF_LINES_PER_FILE = 320;

export function sanitizePersistedDiffs(diffs: readonly FileDiffRecord[]): FileDiffRecord[] {
	return diffs.slice(0, MAX_PERSISTED_DIFF_FILES).map((d) => ({
		path: d.path,
		status: d.status,
		source: "checkpoint",
		checkpointId: d.checkpointId,
		added: d.added,
		removed: d.removed,
		lines:
			d.lines.length > MAX_PERSISTED_DIFF_LINES_PER_FILE
				? [
						...d.lines.slice(0, MAX_PERSISTED_DIFF_LINES_PER_FILE),
						{
							kind: "hunk" as const,
							text: `@@ ... ${d.lines.length - MAX_PERSISTED_DIFF_LINES_PER_FILE} more lines truncated @@`,
						},
					]
				: d.lines,
	}));
}

const MAX_DIFF_LINES_PER_EDIT = 400;

/** O(line-length) scan for the first non-whitespace line without splitting the full string. */
export function firstNonEmptyLine(text: string): string | undefined {
	let start = 0;
	const len = text.length;
	while (start < len) {
		const nl = text.indexOf("\n", start);
		const end = nl === -1 ? len : nl;
		const trimmed = text.slice(start, end).trim();
		if (trimmed.length > 0) return trimmed;
		if (nl === -1) break;
		start = nl + 1;
	}
	return undefined;
}

/** O(line-length) reverse scan for the last non-whitespace line without splitting the full string. */
export function lastNonEmptyLine(text: string): string | undefined {
	let end = text.length;
	while (end > 0) {
		const nl = text.lastIndexOf("\n", end - 1);
		const start = nl === -1 ? 0 : nl + 1;
		const trimmed = text.slice(start, end).trim();
		if (trimmed.length > 0) return trimmed;
		if (nl === -1) break;
		end = nl;
	}
	return undefined;
}

export function extractPlainMessageText(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	const parts: string[] = [];
	for (const block of content) {
		if (
			block &&
			typeof block === "object" &&
			(block as { type?: unknown }).type === "text" &&
			typeof (block as { text?: unknown }).text === "string"
		) {
			parts.push((block as { text: string }).text);
		}
	}
	return parts.join("\n");
}

function formatCheckpointId(index: number): string {
	return `c${String(index).padStart(2, "0")}`;
}

function summarizePromptTitle(prompt: string): string {
	const cleaned = formatPromptForDisplay(prompt)
		.replace(/\s+/g, " ")
		.replace(/^[\s>*-]+/, "")
		.trim();
	if (!cleaned) return "Turn checkpoint";
	if (cleaned.length <= 58) return cleaned;
	return `${cleaned.slice(0, 55)}…`;
}

function extractTextFromContent(content: unknown): {
	text: string;
	thinking: string;
	toolCalls: Array<{ id: string; name: string; arguments: Record<string, unknown> }>;
} {
	if (typeof content === "string") {
		return { text: content, thinking: "", toolCalls: [] };
	}
	if (!Array.isArray(content)) {
		return { text: "", thinking: "", toolCalls: [] };
	}
	const textParts: string[] = [];
	const thinkingParts: string[] = [];
	const toolCalls: Array<{ id: string; name: string; arguments: Record<string, unknown> }> = [];

	for (const block of content) {
		if (!block || typeof block !== "object") continue;
		const b = block as Record<string, unknown>;
		if (b.type === "text" && typeof b.text === "string") {
			textParts.push(b.text);
		} else if (b.type === "thinking" && typeof b.thinking === "string") {
			thinkingParts.push(b.thinking);
		} else if (b.type === "toolCall" && typeof b.name === "string") {
			toolCalls.push({
				id: typeof b.id === "string" ? b.id : `tc-${toolCalls.length}`,
				name: b.name,
				arguments:
					b.arguments && typeof b.arguments === "object"
						? (b.arguments as Record<string, unknown>)
						: {},
			});
		}
	}
	return {
		text: textParts.join("\n").trim(),
		thinking: thinkingParts.join("\n\n").trim(),
		toolCalls,
	};
}

export function describeToolTarget(name: string, args: Record<string, unknown>): string {
	const lower = name.toLowerCase();
	if (isAskUserQuestionTool(lower)) return describeAskUserTarget(args);
	if (typeof args.path === "string") return args.path;
	if (typeof args.Path === "string") return args.Path;
	if (typeof args.command === "string") return args.command.replace(/\s+/g, " ").slice(0, 80);
	if (typeof args.query === "string") return args.query;
	if (typeof args.title === "string") return args.title;
	const firstVal = Object.values(args).find((v) => typeof v === "string");
	return typeof firstVal === "string" ? firstVal.replace(/\s+/g, " ").slice(0, 72) : name;
}

/**
 * Resolve the last persisted Pi SessionEntry ID belonging to the given 1-based checkpoint index.
 * Matches loadFromSessionEntries turn grouping so live turns resolve identically to replayed turns.
 */
export function resolveCheckpointForkEntryId(
	entries: readonly Record<string, unknown>[],
	checkpointIndex: number,
): string | undefined {
	if (checkpointIndex < 1) return undefined;
	let turnIdx = 0;
	let targetEntryId: string | undefined;
	for (const raw of entries) {
		const entryId = typeof raw.id === "string" ? raw.id : undefined;
		if (!entryId) continue;
		if (raw.type === "message" && raw.message && typeof raw.message === "object") {
			const role = (raw.message as Record<string, unknown>).role;
			if (role === "user" || role === "bashExecution") {
				turnIdx++;
				if (turnIdx > checkpointIndex) break;
				if (turnIdx === checkpointIndex) targetEntryId = entryId;
			} else if (role === "assistant") {
				if (turnIdx === 0) turnIdx = 1;
				if (turnIdx === checkpointIndex) targetEntryId = entryId;
			} else if (role === "toolResult" && turnIdx === checkpointIndex) {
				targetEntryId = entryId;
			}
		} else if (turnIdx === checkpointIndex && raw.type === "custom") {
			targetEntryId = entryId;
		}
	}
	return targetEntryId;
}

export function isEditLikeTool(name: string): boolean {
	const lower = name.toLowerCase();
	return (
		lower === "edit" ||
		lower === "edit_file" ||
		lower.endsWith("_edit") ||
		lower.endsWith("_edit_file")
	);
}

export function isWriteLikeTool(name: string): boolean {
	const lower = name.toLowerCase();
	return (
		lower === "write" ||
		lower === "write_file" ||
		lower.endsWith("_write") ||
		lower.endsWith("_write_file")
	);
}

export function buildDiffFromToolCall(
	name: string,
	args: Record<string, unknown>,
	details?: unknown,
): FileDiffRecord | null {
	const filePath =
		typeof args.path === "string"
			? args.path
			: typeof args.Path === "string"
				? args.Path
				: undefined;
	if (!filePath) return null;

	// Parse Pi's native edit tool diff string if present in details
	if (details && typeof details === "object" && "diff" in details) {
		const diffText = (details as { diff?: unknown }).diff;
		if (typeof diffText === "string" && diffText.trim()) {
			const parsed = parseUnifiedDiff(filePath, diffText);
			parsed.status = isWriteLikeTool(name) ? "A" : "M";
			parsed.source = "checkpoint";
			return parsed;
		}
	}

	// Fallback: synthesize clean diff lines from edit / write arguments
	if (isEditLikeTool(name)) {
		const lines: DiffHunkLine[] = [];
		let added = 0;
		let removed = 0;

		const edits = Array.isArray(args.edits)
			? (args.edits as Array<{ oldText?: string; newText?: string }>)
			: typeof args.oldText === "string" || typeof args.newText === "string"
				? [{ oldText: String(args.oldText ?? ""), newText: String(args.newText ?? "") }]
				: typeof args.Target === "string" || typeof args.Replacement === "string"
					? [{ oldText: String(args.Target ?? ""), newText: String(args.Replacement ?? "") }]
					: [];

		// Resolve real 1-based file line numbers when possible (never fabricate 1..N!)
		const detailFirstLine =
			details &&
			typeof details === "object" &&
			typeof (details as { firstChangedLine?: unknown }).firstChangedLine === "number"
				? (details as { firstChangedLine: number }).firstChangedLine
				: undefined;
		const fsPath = normalizeWslPath(filePath);
		let fileContent: string | undefined;
		try {
			const st = statSync(fsPath);
			if (st.isFile() && st.size <= 512 * 1024) {
				fileContent = normalizeLineEndings(readFileSync(fsPath, "utf8"));
			}
		} catch {
			// File may be unavailable or deleted; omit line numbers instead of faking 1..N
		}
		const locateSnippetLine = (snippet: string | undefined): number | undefined => {
			if (!fileContent || !snippet) return undefined;
			const normSnippet = normalizeLineEndings(snippet);
			const idx = fileContent.indexOf(normSnippet);
			if (idx === -1) return undefined;
			let lineNum = 1;
			for (let k = 0; k < idx; k++) {
				if (fileContent.charCodeAt(k) === 10) lineNum++;
			}
			return lineNum;
		};

		for (let editIdx = 0; editIdx < edits.length; editIdx++) {
			const edit = edits[editIdx]!;
			const oldLines = normalizeLineEndings(edit.oldText ?? "").split("\n");
			const newLines = normalizeLineEndings(edit.newText ?? "").split("\n");
			const resolvedStart =
				locateSnippetLine(edit.newText) ??
				locateSnippetLine(edit.oldText) ??
				(editIdx === 0 ? detailFirstLine : undefined);

			lines.push({
				kind: "hunk",
				text:
					resolvedStart !== undefined
						? `@@ ${filePath}:${resolvedStart} @@`
						: `@@ edit ${filePath} @@`,
			});
			let delLn = resolvedStart;
			for (const l of oldLines) {
				if (l.length === 0 && oldLines.length === 1) continue;
				removed++;
				lines.push({
					kind: "del",
					lineNo: delLn !== undefined ? delLn++ : undefined,
					text: `-${l}`,
				});
			}
			let addLn = resolvedStart;
			for (const l of newLines) {
				if (l.length === 0 && newLines.length === 1) continue;
				added++;
				lines.push({
					kind: "add",
					lineNo: addLn !== undefined ? addLn++ : undefined,
					text: `+${l}`,
				});
			}
		}
		if (added > 0 || removed > 0) {
			return { path: filePath, status: "M", source: "checkpoint", added, removed, lines };
		}
	}

	const writeContent =
		typeof args.content === "string"
			? args.content
			: typeof args.Content === "string"
				? args.Content
				: undefined;
	if (isWriteLikeTool(name) && writeContent !== undefined) {
		const rawLines = normalizeLineEndings(writeContent).split("\n");
		const preview = rawLines.slice(0, 200);
		const lines: DiffHunkLine[] = [
			{ kind: "hunk", text: `@@ new file ${filePath} (${rawLines.length} lines) @@` },
			...preview.map<DiffHunkLine>((text, idx) => ({
				kind: "add",
				lineNo: idx + 1,
				text: `+ ${text}`,
			})),
		];
		if (rawLines.length > preview.length) {
			lines.push({
				kind: "ctx",
				text: `  … ${rawLines.length - preview.length} more lines`,
			});
		}
		return {
			path: filePath,
			status: "A",
			source: "checkpoint",
			added: rawLines.length,
			removed: 0,
			lines,
		};
	}

	return null;
}

function isCodemodeTool(name: string): boolean {
	const lower = name.toLowerCase();
	return lower === "codemode" || lower.endsWith("_codemode");
}

function extractTruncatedJsonPath(rawArgs: string): string | undefined {
	const m = rawArgs.match(/"(?:path|Path)"\s*:\s*"((?:\\.|[^"\\])*)"/);
	if (!m || !m[1]) return undefined;
	try {
		return JSON.parse(`"${m[1]}"`) as string;
	} catch {
		return m[1];
	}
}

/**
 * Extract one or more per-file diff records from a tool call, including nested
 * `edit` / `write` sub-calls inside `codemode` tool results (`details.calls`).
 */
export function buildDiffsFromToolCall(
	name: string,
	args: Record<string, unknown>,
	details?: unknown,
): FileDiffRecord[] {
	const single = buildDiffFromToolCall(name, args, details);
	if (single) return [single];

	if (!isCodemodeTool(name) || !details || typeof details !== "object") {
		return [];
	}

	const calls = (details as { calls?: unknown }).calls;
	if (!Array.isArray(calls)) return [];

	const out: FileDiffRecord[] = [];
	for (const rawCall of calls) {
		if (!rawCall || typeof rawCall !== "object") continue;
		const call = rawCall as {
			name?: unknown;
			args?: unknown;
			status?: unknown;
			details?: unknown;
		};
		if (typeof call.name !== "string") continue;
		if (call.status === "error") continue;
		if (!isEditLikeTool(call.name) && !isWriteLikeTool(call.name)) continue;

		if (call.args && typeof call.args === "object") {
			const parsedDiff = buildDiffFromToolCall(
				call.name,
				call.args as Record<string, unknown>,
				call.details,
			);
			if (parsedDiff) {
				out.push(parsedDiff);
				continue;
			}
		}

		if (typeof call.args === "string") {
			try {
				const parsedObj = JSON.parse(call.args);
				if (parsedObj && typeof parsedObj === "object") {
					const parsedDiff = buildDiffFromToolCall(
						call.name,
						parsedObj as Record<string, unknown>,
						call.details,
					);
					if (parsedDiff) {
						out.push(parsedDiff);
						continue;
					}
				}
			} catch {
				// Pi truncates codemode details.calls[].args at 200 chars; recover path
			}

			const filePath = extractTruncatedJsonPath(call.args);
			if (filePath) {
				out.push({
					path: filePath,
					status: isWriteLikeTool(call.name) ? "A" : "M",
					source: "checkpoint",
					added: 0,
					removed: 0,
					lines: [],
				});
			}
		}
	}

	return out;
}

const PI_NUMBERED_DIFF_LINE_RE = /^([+\- ]) *(\d+)(?: (.*))?$/;
const PI_DIFF_ELLIPSIS_RE = /^ +\.\.\.$/;

/**
 * Detect Pi's display-oriented edit diff format (e.g. "+143 code", "-143 old", " 144 ctx", "    ...")
 * which embeds real file line numbers directly after the +/-/' ' prefix without @@ headers.
 */
function isPiNumberedDiff(rawLines: readonly string[]): boolean {
	let matched = 0;
	for (const raw of rawLines) {
		if (!raw) continue;
		if (raw.startsWith("@@ ")) return false;
		if (PI_DIFF_ELLIPSIS_RE.test(raw)) continue;
		if (PI_NUMBERED_DIFF_LINE_RE.test(raw)) {
			matched++;
		} else {
			return false;
		}
	}
	return matched > 0;
}

export function parseUnifiedDiff(path: string, diffText: string): FileDiffRecord {
	const lines: DiffHunkLine[] = [];
	let added = 0;
	let removed = 0;
	let oldLineNo: number | undefined;
	let newLineNo: number | undefined;
	let truncatedCount = 0;

	const pushLine = (entry: DiffHunkLine) => {
		if (lines.length < MAX_DIFF_LINES_PER_EDIT) {
			lines.push(entry);
		} else {
			truncatedCount++;
		}
	};

	const rawLines = normalizeLineEndings(diffText).split("\n");
	if (isPiNumberedDiff(rawLines)) {
		for (const raw of rawLines) {
			if (!raw) continue;
			if (PI_DIFF_ELLIPSIS_RE.test(raw)) {
				pushLine({ kind: "hunk", text: "···" });
				continue;
			}
			const m = raw.match(PI_NUMBERED_DIFF_LINE_RE);
			if (!m) continue;
			const sign = m[1]!;
			const fileLineNo = Number.parseInt(m[2]!, 10);
			const code = m[3] ?? "";
			if (sign === "+") {
				added++;
				pushLine({ kind: "add", lineNo: fileLineNo, text: `+${code}` });
			} else if (sign === "-") {
				removed++;
				pushLine({ kind: "del", lineNo: fileLineNo, text: `-${code}` });
			} else {
				pushLine({ kind: "ctx", lineNo: fileLineNo, text: ` ${code}` });
			}
		}
	} else {
		for (const raw of rawLines) {
			if (raw.startsWith("@@")) {
				const match = raw.match(/^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/);
				if (match) {
					oldLineNo = Number.parseInt(match[1] ?? "1", 10);
					newLineNo = Number.parseInt(match[2] ?? "1", 10);
				} else {
					const plusOnly = raw.match(/\+(\d+)/);
					if (plusOnly) {
						newLineNo = Number.parseInt(plusOnly[1] ?? "1", 10);
						oldLineNo = newLineNo;
					}
				}
				pushLine({ kind: "hunk", text: raw });
			} else if (raw.startsWith("+") && !raw.startsWith("+++")) {
				added++;
				pushLine({
					kind: "add",
					lineNo: newLineNo !== undefined ? newLineNo++ : undefined,
					text: raw,
				});
			} else if (raw.startsWith("-") && !raw.startsWith("---")) {
				removed++;
				pushLine({
					kind: "del",
					lineNo: oldLineNo !== undefined ? oldLineNo++ : undefined,
					text: raw,
				});
			} else if (raw.trim().length > 0 && !raw.startsWith("---") && !raw.startsWith("+++")) {
				const ctxLn = newLineNo !== undefined ? newLineNo++ : undefined;
				if (oldLineNo !== undefined) oldLineNo++;
				pushLine({ kind: "ctx", lineNo: ctxLn, text: raw });
			}
		}
	}

	if (truncatedCount > 0) {
		lines.push({ kind: "ctx", text: `  … ${truncatedCount} more diff lines` });
	}

	return { path, added, removed, lines };
}

function mergeDiff(diffs: FileDiffRecord[], incoming: FileDiffRecord): void {
	const existing = diffs.find((d) => d.path === incoming.path);
	if (!existing) {
		diffs.push(incoming);
		return;
	}
	existing.added += incoming.added;
	existing.removed += incoming.removed;
	existing.lines.push(...incoming.lines);
}

/**
 * Manages pseudo-commit checkpoints:
 * - Reconstructs full history from Pi session branch entries on startup/resume.
 * - Updates live during streaming turns and tool calls (even while sidebar/zen is collapsed!).
 * - Supports explicit model-emitted `checkpoint` tool calls without duplicate spam.
 */
export function formatDurationCompact(ms: number | undefined): string {
	if (ms === undefined || !Number.isFinite(ms) || ms < 0) return "";
	if (ms < 1000) return `${Math.round(ms)}ms`;
	const sec = ms / 1000;
	if (sec < 60) return `${sec.toFixed(1)}s`;
	const mins = Math.floor(sec / 60);
	const rem = Math.round(sec % 60);
	return `${mins}m ${rem}s`;
}

export function formatUserBashSummary(
	bash: Pick<UserBashRecord, "status" | "exitCode" | "cancelled" | "durationMs">,
): string {
	if (bash.status === "running") return "running…";
	const dur = formatDurationCompact(bash.durationMs);
	const suffix = dur ? ` · ${dur}` : "";
	if (bash.status === "cancelled" || bash.cancelled) return `cancelled${suffix}`;
	if (bash.status === "error") {
		return bash.exitCode !== undefined ? `exit ${bash.exitCode}${suffix}` : `failed${suffix}`;
	}
	return `exit ${bash.exitCode ?? 0}${suffix}`;
}

export class CheckpointStore {
	private checkpoints: Checkpoint[] = [];
	private checkpointsById = new Map<string, Checkpoint>();
	private activeTurn: Checkpoint | null = null;
	private activeUserBash: { ckpt: Checkpoint; toolId: string; startedAt: number } | null = null;
	private userBashSeq = 0;
	private committedAssistantText = "";
	private committedThinkingText = "";
	private streamingAssistantText = "";
	private streamingThinkingText = "";
	private liveThinkingEntry: Extract<RawTimelineEntry, { kind: "thinking" }> | null = null;
	private liveAssistantEntry: Extract<RawTimelineEntry, { kind: "assistant" }> | null = null;
	private readonly cacheTracker = new PromptCacheTracker();
	private lastCacheTurnResult: CacheTurnResult | undefined;
	private toolArgsById = new Map<string, { name: string; args: Record<string, unknown> }>();

	private ensureTimeline(ckpt: Checkpoint): RawTimelineEntry[] {
		if (!ckpt.timeline) ckpt.timeline = [];
		return ckpt.timeline;
	}

	private appendTimelineTool(ckpt: Checkpoint, toolId: string): void {
		const tl = this.ensureTimeline(ckpt);
		if (!tl.some((e) => e.kind === "tool" && e.toolId === toolId)) {
			tl.push({ kind: "tool", toolId });
		}
	}

	private pushCheckpoint(ckpt: Checkpoint): void {
		this.checkpoints.push(ckpt);
		this.checkpointsById.set(ckpt.id, ckpt);
	}

	getAll(): Checkpoint[] {
		return this.checkpoints;
	}

	/** Ascending chronological order (c01, c02, ...) matching transcript order */
	getFiltered(filter: CheckpointFilter): Checkpoint[] {
		if (filter === "forks") return [];
		const out: Checkpoint[] = [];
		for (let i = 0; i < this.checkpoints.length; i++) {
			const c = this.checkpoints[i]!;
			if (filter === "code" && c.diffs.length === 0) continue;
			if (filter === "pinned" && !c.pinned) continue;
			out.push(c);
		}
		return out;
	}

	getById(id: string | undefined): Checkpoint | undefined {
		if (!id) return undefined;
		return this.checkpointsById.get(id);
	}

	getLatest(): Checkpoint | undefined {
		return this.checkpoints.at(-1);
	}

	getTotalCostUsd(): number {
		let total = 0;
		for (const ckpt of this.checkpoints) {
			if (ckpt.costUsd) total += ckpt.costUsd;
		}
		return total;
	}

	/** Counts unique changed file paths across all checkpoints without cloning diff records or line arrays. */
	collectSessionDiffPaths(cwd: string | undefined, target: Set<string>): void {
		for (const ckpt of this.checkpoints) {
			for (const d of ckpt.diffs) {
				target.add(normalizeDiffPath(d.path, cwd));
			}
		}
	}

	getTotalDiffStats(): { added: number; removed: number; files: number } {
		let added = 0;
		let removed = 0;
		const files = new Set<string>();
		for (const ckpt of this.checkpoints) {
			for (const d of ckpt.diffs) {
				added += d.added;
				removed += d.removed;
				files.add(normalizeDiffPath(d.path));
			}
		}
		return { added, removed, files: files.size };
	}

	/** Aggregate all file diffs across every checkpoint in the session (deduplicated by normalized path). */
	getSessionDiffs(cwd?: string): FileDiffRecord[] {
		const byPath = new Map<string, FileDiffRecord>();
		const ordered: FileDiffRecord[] = [];
		for (const ckpt of this.checkpoints) {
			for (const d of ckpt.diffs) {
				const normPath = normalizeDiffPath(d.path, cwd);
				const existing = byPath.get(normPath);
				if (!existing) {
					const clone: FileDiffRecord = {
						path: normPath,
						status: d.status ?? "M",
						source: "checkpoint",
						checkpointId: ckpt.id,
						added: d.added,
						removed: d.removed,
						lines: [...d.lines],
					};
					byPath.set(normPath, clone);
					ordered.push(clone);
				} else {
					existing.added += d.added;
					existing.removed += d.removed;
					existing.checkpointId = ckpt.id;
					existing.lines.push(...d.lines);
				}
			}
		}
		return ordered;
	}

	togglePin(id: string): boolean | undefined {
		const ckpt = this.getById(id);
		if (!ckpt) return undefined;
		ckpt.pinned = !ckpt.pinned;
		return ckpt.pinned;
	}

	getCacheSummary(): PromptCacheSummary {
		return this.cacheTracker.getSummary();
	}

	getLastCacheTurnResult(): CacheTurnResult | undefined {
		return this.lastCacheTurnResult;
	}

	recordPrefixMutation(reason: string): void {
		this.cacheTracker.recordPrefixMutation(reason);
	}

	recordCompaction(): void {
		this.cacheTracker.recordCompaction();
	}

	toggleToolExpanded(checkpointId: string, toolIndex: number): boolean {
		const ckpt = this.getById(checkpointId);
		const tool = ckpt?.tools[toolIndex];
		if (!tool) return false;
		tool.expanded = !tool.expanded;
		return true;
	}

	/**
	 * Rebuild complete checkpoint timeline from Pi's persisted SessionEntry branch.
	 * Called on session_start, session_tree, session_compact, or manual reload.
	 */
	loadFromSessionEntries(entries: readonly Record<string, unknown>[]): void {
		this.checkpoints = [];
		this.checkpointsById.clear();
		this.activeTurn = null;
		this.activeUserBash = null;
		this.committedAssistantText = "";
		this.committedThinkingText = "";
		this.streamingAssistantText = "";
		this.streamingThinkingText = "";
		this.liveThinkingEntry = null;
		this.liveAssistantEntry = null;
		this.toolArgsById.clear();
		this.cacheTracker.reset();
		this.lastCacheTurnResult = undefined;

		const pendingPins = new Map<string, boolean>();
		const explicitByIndex: SessionCheckpointEntry[] = [];
		const persistedDiffsById = new Map<string, FileDiffRecord[]>();

		let current: Checkpoint | null = null;
		const toolById = new Map<string, { ckpt: Checkpoint; record: ToolCallRecord }>();

		const ensureCurrent = (createdAt: number, prompt = "", entryId?: string): Checkpoint => {
			if (current) {
				if (entryId) current.tailEntryId = entryId;
				return current;
			}
			const index = this.checkpoints.length + 1;
			current = {
				id: formatCheckpointId(index),
				index,
				title: prompt ? summarizePromptTitle(prompt) : `Turn ${index}`,
				explicitTitle: false,
				firstEntryId: entryId,
				tailEntryId: entryId,
				pinned: false,
				streaming: false,
				createdAt,
				userPrompt: prompt,
				assistantText: "",
				thinkingText: "",
				tools: [],
				diffs: [],
				timeline: [],
			};
			this.pushCheckpoint(current);
			return current;
		};

		let activeModel: string | undefined;
		let activeThinking: string | undefined;

		for (const raw of entries) {
			if (raw && typeof raw === "object") {
				if (raw.type === "compaction") {
					this.cacheTracker.recordCompaction();
					continue;
				}
				if (raw.type === "model_change") {
					if (typeof raw.modelId === "string" && raw.modelId) activeModel = raw.modelId;
					continue;
				}
				if (raw.type === "thinking_level_change") {
					if (typeof raw.thinkingLevel === "string" && raw.thinkingLevel) {
						activeThinking = raw.thinkingLevel;
					}
					continue;
				}
			}
			const type = raw.type;
			const entryId = typeof raw.id === "string" ? raw.id : undefined;
			const ts =
				typeof raw.timestamp === "string"
					? Date.parse(raw.timestamp) || Date.now()
					: typeof raw.timestamp === "number"
						? raw.timestamp
						: Date.now();

			if (type === "message" && raw.message && typeof raw.message === "object") {
				const msg = raw.message as Record<string, unknown>;
				const role = msg.role;
				const parsed = extractTextFromContent(msg.content);

				if (role === "user") {
					// Start a new turn checkpoint for each user prompt
					current = null;
					current = ensureCurrent(ts, parsed.text, entryId);
				} else if (role === "bashExecution") {
					const command = typeof msg.command === "string" ? msg.command : "";
					const excludeFromContext = msg.excludeFromContext === true;
					const output = typeof msg.output === "string" ? msg.output : "";
					const exitCode = typeof msg.exitCode === "number" ? msg.exitCode : undefined;
					const cancelled = msg.cancelled === true;
					const truncated = msg.truncated === true;
					const fullOutputPath =
						typeof msg.fullOutputPath === "string" ? msg.fullOutputPath : undefined;
					const fullOutputError =
						typeof msg.fullOutputError === "string" ? msg.fullOutputError : undefined;
					const status: UserBashRecord["status"] = cancelled
						? "cancelled"
						: exitCode !== undefined && exitCode !== 0
							? "error"
							: "ok";
					const prefix = excludeFromContext ? "!!" : "!";
					current = null;
					const ckpt = ensureCurrent(ts, `${prefix}${command}`, entryId);
					const bashRec: UserBashRecord = {
						command,
						excludeFromContext,
						status,
						output,
						exitCode,
						cancelled,
						truncated,
						fullOutputPath,
						fullOutputError,
					};
					ckpt.userBash = bashRec;
					const toolId = entryId ? `user-bash-${entryId}` : `user-bash-${ckpt.index}`;
					ckpt.tools.push({
						id: toolId,
						name: excludeFromContext ? "!!bash" : "!bash",
						target: command,
						status,
						summary: formatUserBashSummary(bashRec),
						output,
						startedAt: ts,
						expanded: true,
						args: { command, excludeFromContext },
					});
					this.appendTimelineTool(ckpt, toolId);
					current = null;
				} else if (role === "assistant") {
					const ckpt = ensureCurrent(ts, "", entryId);
					const tl = this.ensureTimeline(ckpt);
					if (parsed.thinking) {
						ckpt.thinkingText = ckpt.thinkingText
							? `${ckpt.thinkingText}\n\n${parsed.thinking}`
							: parsed.thinking;
						tl.push({ kind: "thinking", text: parsed.thinking });
					}
					if (parsed.text) {
						ckpt.assistantText = ckpt.assistantText
							? `${ckpt.assistantText}\n\n${parsed.text}`
							: parsed.text;
						tl.push({ kind: "assistant", text: parsed.text });
					}
					if (
						(msg.stopReason === "error" || msg.stopReason === "aborted") &&
						typeof msg.errorMessage === "string" &&
						msg.errorMessage.trim()
					) {
						const aborted = msg.stopReason === "aborted";
						const notice = aborted ? `_${msg.errorMessage}_` : `**Error:** ${msg.errorMessage}`;
						ckpt.assistantText = ckpt.assistantText ? `${ckpt.assistantText}\n\n${notice}` : notice;
						tl.push({ kind: "error", text: msg.errorMessage, aborted });
					}
					if (msg.usage && typeof msg.usage === "object") {
						const u = msg.usage as Partial<PromptCacheUsage>;
						if (typeof u.totalTokens === "number") {
							ckpt.tokensUsed = (ckpt.tokensUsed ?? 0) + u.totalTokens;
						}
						if (typeof u.cost?.total === "number") {
							ckpt.costUsd = (ckpt.costUsd ?? 0) + u.cost.total;
						}
						const msgModel = typeof msg.model === "string" && msg.model ? msg.model : activeModel;
						if (msgModel) activeModel = msgModel;
						const msgTs =
							typeof msg.timestamp === "number"
								? msg.timestamp
								: typeof raw.timestamp === "string"
									? Date.parse(raw.timestamp)
									: undefined;
						const cacheRes = this.cacheTracker.recordTurn({
							usage: u,
							timestamp: Number.isFinite(msgTs) ? msgTs : undefined,
							model: msgModel,
							thinkingLevel: activeThinking,
							checkpointId: ckpt.id,
						});
						if (cacheRes.recorded) {
							ckpt.inputTokens = (ckpt.inputTokens ?? 0) + cacheRes.input;
							ckpt.outputTokens = (ckpt.outputTokens ?? 0) + cacheRes.output;
							ckpt.cacheReadTokens = (ckpt.cacheReadTokens ?? 0) + cacheRes.cacheRead;
							ckpt.cacheWriteTokens = (ckpt.cacheWriteTokens ?? 0) + cacheRes.cacheWrite;
							if (cacheRes.savingsUsd > 0) {
								ckpt.cacheSavingsUsd = (ckpt.cacheSavingsUsd ?? 0) + cacheRes.savingsUsd;
							}
							if (cacheRes.isMiss && cacheRes.breakEvent) {
								ckpt.cacheMiss = true;
								ckpt.cacheBreakReason = cacheRes.breakEvent.reason;
								ckpt.cacheBreakDetail = cacheRes.breakEvent.detail;
							}
							this.lastCacheTurnResult = cacheRes;
						}
					}

					for (const tc of parsed.toolCalls) {
						if (tc.name === "checkpoint") {
							if (typeof tc.arguments.title === "string" && tc.arguments.title.trim()) {
								ckpt.title = tc.arguments.title.trim();
								ckpt.explicitTitle = true;
							}
							if (typeof tc.arguments.summary === "string" && tc.arguments.summary.trim()) {
								ckpt.summary = tc.arguments.summary.trim();
							}
							if (tc.arguments.pin === true) {
								ckpt.pinned = true;
							}
							continue;
						}

						this.toolArgsById.set(tc.id, { name: tc.name, args: tc.arguments });
						const rec: ToolCallRecord = {
							id: tc.id,
							name: tc.name,
							target: describeToolTarget(tc.name, tc.arguments),
							status: "ok",
							summary: "done",
							output: "",
							startedAt: ts,
							expanded: false,
							args: tc.arguments,
						};
						ckpt.tools.push(rec);
						this.appendTimelineTool(ckpt, tc.id);
						toolById.set(tc.id, { ckpt, record: rec });
					}
				} else if (role === "toolResult") {
					if (current && entryId) current.tailEntryId = entryId;
					const tcId = typeof msg.toolCallId === "string" ? msg.toolCallId : "";
					const bound = toolById.get(tcId);
					const outText = parsed.text;
					const isError = msg.isError === true;
					if (bound) {
						const savedArgs = this.toolArgsById.get(tcId);
						if (savedArgs && isAskUserQuestionTool(savedArgs.name)) {
							const formatted = formatAskUserResult(
								savedArgs.args,
								msg.details,
								outText,
								isError,
							);
							bound.record.status = isError
								? "error"
								: formatted.cancelled
									? "cancelled"
									: "ok";
							bound.record.output = formatted.output;
							bound.record.summary = formatted.summary;
						} else {
							bound.record.status = isError ? "error" : "ok";
							bound.record.output = outText;
							const firstLine = firstNonEmptyLine(outText) ?? "done";
							bound.record.summary =
								firstLine.length > 40 ? `${firstLine.slice(0, 37)}…` : firstLine;

							if (savedArgs) {
								const diffs = buildDiffsFromToolCall(savedArgs.name, savedArgs.args, msg.details);
								if (diffs.length > 0) {
									let addSum = 0;
									let delSum = 0;
									for (const diff of diffs) {
										mergeDiff(bound.ckpt.diffs, diff);
										addSum += diff.added;
										delSum += diff.removed;
									}
									if (addSum > 0 || delSum > 0) {
										bound.record.summary = `+${addSum} -${delSum}`;
									}
								}
							}
						}
					}
				}
			} else if (type === "custom" && typeof raw.customType === "string") {
				if (raw.customType === CHECKPOINT_ENTRY_TYPE && raw.data && typeof raw.data === "object") {
					const data = raw.data as SessionCheckpointEntry;
					explicitByIndex.push(data);
				} else if (raw.customType === PIN_ENTRY_TYPE && raw.data && typeof raw.data === "object") {
					const data = raw.data as SessionPinEntry;
					if (typeof data.id === "string" && typeof data.pinned === "boolean") {
						pendingPins.set(data.id, data.pinned);
					}
				} else if (
					raw.customType === CHECKPOINT_DIFF_ENTRY_TYPE &&
					raw.data &&
					typeof raw.data === "object"
				) {
					const data = raw.data as SessionCheckpointDiffEntry;
					if (typeof data.checkpointId === "string" && Array.isArray(data.diffs)) {
						persistedDiffsById.set(data.checkpointId, data.diffs);
					}
				}
			}
		}

		// Apply persisted explicit checkpoint metadata & pin toggles
		for (const explicit of explicitByIndex) {
			const existing = this.getById(explicit.id);
			if (existing) {
				existing.title = explicit.title;
				existing.summary = explicit.summary ?? existing.summary;
				existing.explicitTitle = true;
				if (explicit.pinned !== undefined) existing.pinned = explicit.pinned;
			}
		}
		for (const [id, pinned] of pendingPins) {
			const existing = this.getById(id);
			if (existing) existing.pinned = pinned;
		}
		for (const [checkpointId, diffs] of persistedDiffsById) {
			this.applyTurnDiffs(checkpointId, diffs);
		}
	}

	/**
	 * Applies authoritative per-turn diffs (e.g. from pre/post git tree snapshots or
	 * persisted session entries) onto a checkpoint. Replaces 0-line codemode stubs and
	 * captures bash/committed edits while preserving any non-empty diffs for files outside git.
	 */
	applyTurnDiffs(
		checkpointId: string,
		turnDiffs: readonly FileDiffRecord[],
		cwd?: string,
	): boolean {
		const ckpt = this.getById(checkpointId);
		if (!ckpt || turnDiffs.length === 0) return false;

		const normalizedIncoming = turnDiffs
			.filter((d) => d && typeof d.path === "string" && d.path.trim().length > 0)
			.map((d) => ({
				...d,
				path: normalizeDiffPath(d.path, cwd),
				source: "checkpoint" as const,
				checkpointId: ckpt.id,
				lines: Array.isArray(d.lines) ? d.lines : [],
			}));
		if (normalizedIncoming.length === 0) return false;

		const byPath = new Map<string, FileDiffRecord>();
		for (const d of normalizedIncoming) {
			byPath.set(d.path, d);
		}
		// Preserve any existing non-empty diffs for files not in the git snapshot (e.g. outside repo)
		for (const existing of ckpt.diffs) {
			const key = normalizeDiffPath(existing.path, cwd);
			if (!byPath.has(key) && existing.lines.length > 0) {
				byPath.set(key, { ...existing, path: key, checkpointId: ckpt.id });
			}
		}
		ckpt.diffs = [...byPath.values()];
		return true;
	}

	// ── Live Event Updaters (work even when sidebar/Zen is collapsed!) ────────

	private static joinParagraphs(committed: string, streaming: string): string {
		const left = committed.trim();
		const right = streaming.trim();
		if (left && right) return `${left}\n\n${right}`;
		return left || right;
	}

	onUserPrompt(text: string): Checkpoint {
		if (this.activeTurn) {
			this.activeTurn.streaming = false;
			this.activeTurn.livePhase = undefined;
		}
		this.committedAssistantText = "";
		this.committedThinkingText = "";
		this.streamingAssistantText = "";
		this.streamingThinkingText = "";
		this.liveThinkingEntry = null;
		this.liveAssistantEntry = null;
		const index = this.checkpoints.length + 1;
		const ckpt: Checkpoint = {
			id: formatCheckpointId(index),
			index,
			title: summarizePromptTitle(text),
			explicitTitle: false,
			pinned: false,
			streaming: true,
			livePhase: "thinking",
			createdAt: Date.now(),
			userPrompt: text,
			assistantText: "",
			thinkingText: "",
			tools: [],
			diffs: [],
			timeline: [],
		};
		this.pushCheckpoint(ckpt);
		this.activeTurn = ckpt;
		return ckpt;
	}

	/** Called on `message_start` for an assistant message within a multi-step turn. */
	onAssistantStart(content?: unknown): Checkpoint {
		const ckpt = this.ensureActiveTurn();
		ckpt.streaming = true;
		// Commit any prior un-ended streaming buffer before starting the next assistant message
		if (this.streamingAssistantText) {
			this.committedAssistantText = CheckpointStore.joinParagraphs(
				this.committedAssistantText,
				this.streamingAssistantText,
			);
			this.streamingAssistantText = "";
		}
		if (this.streamingThinkingText) {
			this.committedThinkingText = CheckpointStore.joinParagraphs(
				this.committedThinkingText,
				this.streamingThinkingText,
			);
			this.streamingThinkingText = "";
		}
		this.liveThinkingEntry = null;
		this.liveAssistantEntry = null;
		ckpt.livePhase = "thinking";
		if (content !== undefined) {
			return this.onAssistantUpdate(content);
		}
		return ckpt;
	}

	onAssistantUpdate(
		content: unknown,
		assistantMessageEvent?: Record<string, unknown>,
	): Checkpoint {
		const ckpt = this.ensureActiveTurn();
		ckpt.streaming = true;

		const parsed = extractTextFromContent(content);
		const evType =
			assistantMessageEvent && typeof assistantMessageEvent.type === "string"
				? assistantMessageEvent.type
				: undefined;
		const evDelta =
			assistantMessageEvent && typeof assistantMessageEvent.delta === "string"
				? assistantMessageEvent.delta
				: undefined;

		if (parsed.text) {
			this.streamingAssistantText = parsed.text;
		} else if (evType === "text_delta" && evDelta) {
			this.streamingAssistantText += evDelta;
		}

		if (parsed.thinking) {
			this.streamingThinkingText = parsed.thinking;
		} else if (evType === "thinking_delta" && evDelta) {
			this.streamingThinkingText += evDelta;
		}

		const tl = this.ensureTimeline(ckpt);
		if (this.streamingThinkingText) {
			if (!this.liveThinkingEntry) {
				this.liveThinkingEntry = { kind: "thinking", text: this.streamingThinkingText };
				tl.push(this.liveThinkingEntry);
			} else {
				this.liveThinkingEntry.text = this.streamingThinkingText;
			}
		}
		if (this.streamingAssistantText) {
			if (!this.liveAssistantEntry) {
				this.liveAssistantEntry = { kind: "assistant", text: this.streamingAssistantText };
				tl.push(this.liveAssistantEntry);
			} else {
				this.liveAssistantEntry.text = this.streamingAssistantText;
			}
		}

		if (evType === "text_delta" || evType === "text_start" || parsed.text) {
			ckpt.livePhase = "text";
		} else if (evType === "thinking_delta" || evType === "thinking_start" || parsed.thinking) {
			ckpt.livePhase = "thinking";
		}

		// Surface in-flight toolCall blocks as soon as the model starts generating them
		if (parsed.toolCalls.length > 0) {
			ckpt.livePhase = "tool";
			for (const tc of parsed.toolCalls) {
				if (tc.name === "checkpoint") continue;
				const target = describeToolTarget(tc.name, tc.arguments);
				const existing = ckpt.tools.find((t) => t.id === tc.id);
				if (!existing) {
					ckpt.tools.push({
						id: tc.id,
						name: tc.name,
						target,
						status: "running",
						summary: "preparing…",
						output: "",
						startedAt: Date.now(),
						expanded: false,
					});
				} else if (existing.status === "running" && target && target !== tc.name) {
					existing.target = target;
				}
				this.appendTimelineTool(ckpt, tc.id);
			}
		} else if (evType === "toolcall_start" || evType === "toolcall_delta") {
			ckpt.livePhase = "tool";
		}

		ckpt.assistantText = CheckpointStore.joinParagraphs(
			this.committedAssistantText,
			this.streamingAssistantText,
		);
		ckpt.thinkingText = CheckpointStore.joinParagraphs(
			this.committedThinkingText,
			this.streamingThinkingText,
		);
		return ckpt;
	}

	onAssistantEnd(
		content: unknown,
		usage?: Partial<PromptCacheUsage> & { totalTokens?: number; cost?: { total?: number } },
		meta?: { stopReason?: string; errorMessage?: string; model?: string; thinkingLevel?: string; timestamp?: number },
	): Checkpoint {
		const ckpt = this.ensureActiveTurn();
		const parsed = extractTextFromContent(content);
		const finalText = parsed.text || this.streamingAssistantText;
		const finalThinking = parsed.thinking || this.streamingThinkingText;

		const tl = this.ensureTimeline(ckpt);
		if (finalThinking) {
			this.committedThinkingText = CheckpointStore.joinParagraphs(
				this.committedThinkingText,
				finalThinking,
			);
			if (this.liveThinkingEntry) {
				this.liveThinkingEntry.text = finalThinking;
			} else {
				tl.push({ kind: "thinking", text: finalThinking });
			}
		}
		if (finalText) {
			this.committedAssistantText = CheckpointStore.joinParagraphs(
				this.committedAssistantText,
				finalText,
			);
			if (this.liveAssistantEntry) {
				this.liveAssistantEntry.text = finalText;
			} else {
				tl.push({ kind: "assistant", text: finalText });
			}
		}
		if ((meta?.stopReason === "error" || meta?.stopReason === "aborted") && meta.errorMessage) {
			const aborted = meta.stopReason === "aborted";
			const notice = aborted ? `_${meta.errorMessage}_` : `**Error:** ${meta.errorMessage}`;
			this.committedAssistantText = CheckpointStore.joinParagraphs(
				this.committedAssistantText,
				notice,
			);
			tl.push({ kind: "error", text: meta.errorMessage, aborted });
		}

		this.streamingAssistantText = "";
		this.streamingThinkingText = "";
		this.liveThinkingEntry = null;
		this.liveAssistantEntry = null;
		ckpt.assistantText = this.committedAssistantText;
		ckpt.thinkingText = this.committedThinkingText;

		if (typeof usage?.totalTokens === "number") {
			ckpt.tokensUsed = (ckpt.tokensUsed ?? 0) + usage.totalTokens;
		}
		if (typeof usage?.cost?.total === "number") {
			ckpt.costUsd = (ckpt.costUsd ?? 0) + usage.cost.total;
		}
		if (usage) {
			const cacheRes = this.cacheTracker.recordTurn({
				usage,
				timestamp: meta?.timestamp,
				model: meta?.model,
				thinkingLevel: meta?.thinkingLevel,
				checkpointId: ckpt.id,
			});
			if (cacheRes.recorded) {
				ckpt.inputTokens = (ckpt.inputTokens ?? 0) + cacheRes.input;
				ckpt.outputTokens = (ckpt.outputTokens ?? 0) + cacheRes.output;
				ckpt.cacheReadTokens = (ckpt.cacheReadTokens ?? 0) + cacheRes.cacheRead;
				ckpt.cacheWriteTokens = (ckpt.cacheWriteTokens ?? 0) + cacheRes.cacheWrite;
				if (cacheRes.savingsUsd > 0) {
					ckpt.cacheSavingsUsd = (ckpt.cacheSavingsUsd ?? 0) + cacheRes.savingsUsd;
				}
				if (cacheRes.isMiss && cacheRes.breakEvent) {
					ckpt.cacheMiss = true;
					ckpt.cacheBreakReason = cacheRes.breakEvent.reason;
					ckpt.cacheBreakDetail = cacheRes.breakEvent.detail;
				}
				this.lastCacheTurnResult = cacheRes;
			}
		}
		return ckpt;
	}

	onToolStart(toolCallId: string, toolName: string, args: Record<string, unknown>): Checkpoint {
		const ckpt = this.ensureActiveTurn();
		if (toolName === "checkpoint") return ckpt;
		const isAsk = isAskUserQuestionTool(toolName);
		ckpt.streaming = true;
		ckpt.livePhase = isAsk ? "waiting_user" : "tool";
		this.toolArgsById.set(toolCallId, { name: toolName, args });
		const target = describeToolTarget(toolName, args);
		const initialSummary = isAsk ? "awaiting answer…" : "running…";
		const existing = ckpt.tools.find((t) => t.id === toolCallId);
		if (!existing) {
			ckpt.tools.push({
				id: toolCallId,
				name: toolName,
				target,
				status: "running",
				summary: initialSummary,
				output: "",
				startedAt: Date.now(),
				expanded: false,
				args,
			});
		} else {
			existing.target = target;
			existing.status = "running";
			existing.summary = initialSummary;
			existing.args = args;
		}
		this.appendTimelineTool(ckpt, toolCallId);
		this.liveThinkingEntry = null;
		this.liveAssistantEntry = null;
		return ckpt;
	}

	onAskUserPrompt(toolCallId: string, target: string): void {
		const ckpt = this.activeTurn;
		if (!ckpt) return;
		ckpt.livePhase = "waiting_user";
		const rec = ckpt.tools.find((t) => t.id === toolCallId);
		if (rec) {
			if (target && target !== "questionnaire") {
				rec.target = target;
			}
			if (rec.status === "running") {
				rec.summary = "awaiting answer…";
			}
		}
	}

	onToolUpdate(toolCallId: string, toolName: string, partialResult: unknown): Checkpoint {
		const ckpt = this.ensureActiveTurn();
		if (toolName === "checkpoint") return ckpt;
		const rec = ckpt.tools.find((t) => t.id === toolCallId);
		if (!rec) return ckpt;
		const resObj =
			partialResult && typeof partialResult === "object"
				? (partialResult as Record<string, unknown>)
				: {};
		const parsed = extractTextFromContent(resObj.content);
		if (parsed.text) {
			rec.output = parsed.text;
			const lastLine = lastNonEmptyLine(parsed.text) ?? "running…";
			const short = lastLine.length > 36 ? `${lastLine.slice(0, 33)}…` : lastLine;
			rec.summary = `… ${short}`;
		}
		return ckpt;
	}

	onToolEnd(
		toolCallId: string,
		toolName: string,
		result: unknown,
		isError: boolean,
	): Checkpoint {
		const ckpt = this.ensureActiveTurn();
		if (toolName === "checkpoint") return ckpt;
		const rec = ckpt.tools.find((t) => t.id === toolCallId);
		const now = Date.now();
		const resObj = result && typeof result === "object" ? (result as Record<string, unknown>) : {};
		const parsed = extractTextFromContent(resObj.content);

		const saved = this.toolArgsById.get(toolCallId);
		if (rec) {
			rec.durationMs = Math.max(1, now - rec.startedAt);
			if (isAskUserQuestionTool(toolName)) {
				const formatted = formatAskUserResult(
					saved?.args,
					resObj.details,
					parsed.text,
					isError,
				);
				rec.status = isError ? "error" : formatted.cancelled ? "cancelled" : "ok";
				rec.output = formatted.output;
				rec.summary = formatted.summary;
				if (ckpt.livePhase === "waiting_user") {
					ckpt.livePhase = "tool";
				}
			} else {
				rec.status = isError ? "error" : "ok";
				rec.output = parsed.text;
				const firstLine = firstNonEmptyLine(parsed.text) ?? "done";
				const short = firstLine.length > 36 ? `${firstLine.slice(0, 33)}…` : firstLine;
				rec.summary = `${short} · ${rec.durationMs}ms`;
			}
		}

		if (saved && !isError && !isAskUserQuestionTool(toolName)) {
			const diffs = buildDiffsFromToolCall(saved.name, saved.args, resObj.details);
			if (diffs.length > 0) {
				let addSum = 0;
				let delSum = 0;
				for (const diff of diffs) {
					mergeDiff(ckpt.diffs, diff);
					addSum += diff.added;
					delSum += diff.removed;
				}
				if (rec && (addSum > 0 || delSum > 0)) {
					rec.summary = `+${addSum} -${delSum} · ${rec.durationMs ?? 1}ms`;
				}
			}
		}
		return ckpt;
	}

	onAgentEnd(): void {
		if (this.activeTurn) {
			if (this.streamingAssistantText) {
				this.committedAssistantText = CheckpointStore.joinParagraphs(
					this.committedAssistantText,
					this.streamingAssistantText,
				);
				this.activeTurn.assistantText = this.committedAssistantText;
				this.streamingAssistantText = "";
			}
			if (this.streamingThinkingText) {
				this.committedThinkingText = CheckpointStore.joinParagraphs(
					this.committedThinkingText,
					this.streamingThinkingText,
				);
				this.activeTurn.thinkingText = this.committedThinkingText;
				this.streamingThinkingText = "";
			}
			for (const tool of this.activeTurn.tools) {
				if (tool.status === "running") {
					tool.status = "cancelled";
					if (!tool.output) tool.summary = "interrupted";
				}
			}
			this.liveThinkingEntry = null;
			this.liveAssistantEntry = null;
			this.activeTurn.streaming = false;
			this.activeTurn.livePhase = undefined;
		}
	}

	/**
	 * Called by the model's lightweight `checkpoint` tool.
	 * Upgrades the active turn checkpoint with a clean commit-style title & summary
	 * (or creates a new milestone checkpoint if the active turn already has a distinct explicit checkpoint).
	 */
	recordExplicitCheckpoint(title: string, summary?: string, pin?: boolean): Checkpoint {
		const cleanTitle = title.trim().slice(0, 80) || "Milestone checkpoint";
		const cleanSummary = summary?.trim();

		if (this.activeTurn && !this.activeTurn.explicitTitle) {
			this.activeTurn.title = cleanTitle;
			this.activeTurn.explicitTitle = true;
			if (cleanSummary) this.activeTurn.summary = cleanSummary;
			if (pin !== undefined) this.activeTurn.pinned = pin;
			return this.activeTurn;
		}

		const index = this.checkpoints.length + 1;
		const ckpt: Checkpoint = {
			id: formatCheckpointId(index),
			index,
			title: cleanTitle,
			summary: cleanSummary,
			explicitTitle: true,
			pinned: pin ?? false,
			streaming: false,
			createdAt: Date.now(),
			userPrompt: this.activeTurn?.userPrompt ?? "",
			assistantText: cleanSummary ?? "",
			thinkingText: "",
			tools: [],
			diffs: [],
		};
		this.pushCheckpoint(ckpt);
		return ckpt;
	}

	onUserBashStart(command: string, excludeFromContext = false): Checkpoint {
		if (this.activeUserBash) {
			this.onUserBashEnd({ cancelled: true });
		}
		const now = Date.now();
		const index = this.checkpoints.length + 1;
		const prefix = excludeFromContext ? "!!" : "!";
		const promptText = `${prefix}${command}`;
		const toolId = `user-bash-live-${++this.userBashSeq}`;
		const bashRec: UserBashRecord = {
			command,
			excludeFromContext,
			status: "running",
			output: "",
		};
		const ckpt: Checkpoint = {
			id: formatCheckpointId(index),
			index,
			title: summarizePromptTitle(promptText),
			explicitTitle: false,
			pinned: false,
			streaming: true,
			livePhase: "bash",
			createdAt: now,
			userPrompt: promptText,
			assistantText: "",
			thinkingText: "",
			tools: [
				{
					id: toolId,
					name: excludeFromContext ? "!!bash" : "!bash",
					target: command,
					status: "running",
					summary: "running…",
					output: "",
					startedAt: now,
					expanded: true,
					args: { command, excludeFromContext },
				},
			],
			diffs: [],
			userBash: bashRec,
			timeline: [{ kind: "tool", toolId }],
		};
		this.pushCheckpoint(ckpt);
		this.activeUserBash = { ckpt, toolId, startedAt: now };
		return ckpt;
	}

	onUserBashUpdate(output: string): Checkpoint | undefined {
		const active = this.activeUserBash;
		if (!active) return undefined;
		const { ckpt, toolId } = active;
		if (ckpt.userBash) {
			ckpt.userBash.output = output;
		}
		const rec = ckpt.tools.find((t) => t.id === toolId);
		if (rec) {
			rec.output = output;
			const lastLine = lastNonEmptyLine(output);
			if (lastLine) {
				const short = lastLine.length > 36 ? `${lastLine.slice(0, 33)}…` : lastLine;
				rec.summary = `… ${short}`;
			}
		}
		return ckpt;
	}

	onUserBashEnd(result: {
		output?: string;
		exitCode?: number;
		cancelled?: boolean;
		truncated?: boolean;
		fullOutputPath?: string;
		fullOutputError?: string;
		errorMessage?: string;
		entryId?: string;
	}): Checkpoint | undefined {
		const active = this.activeUserBash;
		if (!active) return undefined;
		this.activeUserBash = null;
		const { ckpt, toolId, startedAt } = active;
		const durationMs = Math.max(0, Date.now() - startedAt);
		const cancelled = result.cancelled === true;
		const exitCode = result.exitCode;
		const failed = Boolean(result.errorMessage) || (exitCode !== undefined && exitCode !== 0);
		const status: UserBashRecord["status"] = cancelled ? "cancelled" : failed ? "error" : "ok";
		const finalOutput =
			result.output !== undefined
				? result.output
				: result.errorMessage && !ckpt.userBash?.output
					? result.errorMessage
					: (ckpt.userBash?.output ?? "");

		ckpt.streaming = false;
		ckpt.livePhase = undefined;
		if (result.entryId) {
			if (!ckpt.firstEntryId) ckpt.firstEntryId = result.entryId;
			ckpt.tailEntryId = result.entryId;
		}
		if (ckpt.userBash) {
			ckpt.userBash.status = status;
			ckpt.userBash.output = finalOutput;
			ckpt.userBash.exitCode = exitCode;
			ckpt.userBash.cancelled = cancelled;
			ckpt.userBash.truncated = result.truncated === true;
			ckpt.userBash.fullOutputPath = result.fullOutputPath;
			ckpt.userBash.fullOutputError = result.fullOutputError;
			ckpt.userBash.durationMs = durationMs;
		}
		const rec = ckpt.tools.find((t) => t.id === toolId);
		if (rec && ckpt.userBash) {
			rec.status = status;
			rec.durationMs = durationMs;
			rec.output = finalOutput;
			rec.summary = formatUserBashSummary(ckpt.userBash);
		}
		return ckpt;
	}

	getActiveUserBash(): Checkpoint | undefined {
		return this.activeUserBash?.ckpt;
	}

	private ensureActiveTurn(): Checkpoint {
		if (this.activeTurn) return this.activeTurn;
		const latest = this.checkpoints.at(-1);
		if (latest && latest.streaming && !latest.userBash) {
			this.activeTurn = latest;
			return latest;
		}
		return this.onUserPrompt("");
	}
}
