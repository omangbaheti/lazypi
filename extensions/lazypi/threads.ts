import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { SessionManager, type SessionInfo } from "@earendil-works/pi-coding-agent";
import type { HerdrPaneSnapshot, HerdrSnapshot } from "./herdr-bridge.ts";
import { resolveAgentDir } from "./persistence.ts";
import { normalizeLineEndings, normalizeWslPath, stripUtf8Bom } from "./terminal.ts";
import type { ThreadFilter, ThreadKind, ThreadNode, ThreadStatus } from "./types.ts";

export interface ResolvedThreadRecord {
	resolvedAt: number;
	name?: string;
	kind?: ThreadKind;
	parentSessionPath?: string;
	worktreeBranch?: string;
	worktreePath?: string;
	summary?: string;
}

export interface ThreadMetadataRecord {
	name?: string;
	kind?: ThreadKind;
	parentSessionPath?: string;
	sourceCheckpointId?: string;
	worktreeBranch?: string;
	worktreePath?: string;
	model?: string;
}

export interface PersistedThreadStore {
	version: 1;
	resolved: Record<string, ResolvedThreadRecord>;
	metadata: Record<string, ThreadMetadataRecord>;
}

export interface DiscoveredSubagentLink {
	parentSessionPath: string;
	sessionPath: string;
	name: string;
	model?: string;
	status: "working" | "done" | "error" | "cancelled";
	worktreeBranch?: string;
	worktreePath?: string;
	createdMs: number;
	modifiedMs: number;
	summary?: string;
}

export function normalizeThreadPath(p: string | undefined): string {
	if (!p) return "";
	const wsl = normalizeWslPath(p);
	try {
		return resolve(wsl);
	} catch {
		return wsl;
	}
}

export function resolveThreadsStorePath(agentDir = resolveAgentDir()): string {
	return join(agentDir, "lazypi-threads.json");
}

export function emptyThreadStore(): PersistedThreadStore {
	return { version: 1, resolved: {}, metadata: {} };
}

export function loadThreadStore(storePath = resolveThreadsStorePath()): PersistedThreadStore {
	if (!existsSync(storePath)) return emptyThreadStore();
	try {
		const raw = JSON.parse(stripUtf8Bom(readFileSync(storePath, "utf8"))) as Partial<PersistedThreadStore>;
		return {
			version: 1,
			resolved:
				raw.resolved && typeof raw.resolved === "object" && !Array.isArray(raw.resolved)
					? { ...raw.resolved }
					: {},
			metadata:
				raw.metadata && typeof raw.metadata === "object" && !Array.isArray(raw.metadata)
					? { ...raw.metadata }
					: {},
		};
	} catch {
		return emptyThreadStore();
	}
}

export function saveThreadStore(
	store: PersistedThreadStore,
	storePath = resolveThreadsStorePath(),
): void {
	try {
		mkdirSync(dirname(storePath), { recursive: true });
		writeFileSync(storePath, `${JSON.stringify(store, null, 2)}\n`, "utf8");
	} catch {
		// ignore persistence errors
	}
}

export function markThreadResolved(
	store: PersistedThreadStore,
	sessionPath: string,
	info: Omit<ResolvedThreadRecord, "resolvedAt"> = {},
	storePath?: string,
): PersistedThreadStore {
	const key = normalizeThreadPath(sessionPath);
	if (!key) return store;
	store.resolved[key] = {
		...info,
		parentSessionPath: info.parentSessionPath
			? normalizeThreadPath(info.parentSessionPath)
			: undefined,
		resolvedAt: Date.now(),
	};
	if (storePath) saveThreadStore(store, storePath);
	return store;
}

export function markThreadUnresolved(
	store: PersistedThreadStore,
	sessionPath: string,
	storePath?: string,
): PersistedThreadStore {
	const key = normalizeThreadPath(sessionPath);
	if (!key) return store;
	delete store.resolved[key];
	if (storePath) saveThreadStore(store, storePath);
	return store;
}

export function upsertThreadMetadata(
	store: PersistedThreadStore,
	sessionPath: string,
	patch: ThreadMetadataRecord,
	storePath?: string,
): PersistedThreadStore {
	const key = normalizeThreadPath(sessionPath);
	if (!key) return store;
	store.metadata[key] = {
		...(store.metadata[key] ?? {}),
		...patch,
		parentSessionPath: patch.parentSessionPath
			? normalizeThreadPath(patch.parentSessionPath)
			: store.metadata[key]?.parentSessionPath,
	};
	if (storePath) saveThreadStore(store, storePath);
	return store;
}

/**
 * Extracts subagent child links from Pi session entries (both toolResult launches
 * and custom_message subagent_result outcomes) so auto-exited lightweight subagents
 * stay nested under their parent thread with full read-only history.
 */
export function extractSubagentLinksFromEntries(
	parentSessionPath: string,
	entries: readonly Record<string, unknown>[],
): DiscoveredSubagentLink[] {
	const parentNorm = normalizeThreadPath(parentSessionPath);
	if (!parentNorm) return [];

	const worktreeByCallId = new Map<string, string>();
	const byChildPath = new Map<string, DiscoveredSubagentLink>();
	const byName = new Map<string, DiscoveredSubagentLink>();

	const parseTs = (raw: unknown): number => {
		if (typeof raw === "number" && Number.isFinite(raw)) return raw;
		if (typeof raw === "string") {
			const parsed = Date.parse(raw);
			if (!Number.isNaN(parsed)) return parsed;
		}
		return Date.now();
	};

	for (const entry of entries) {
		const ts = parseTs(entry.timestamp);
		if (entry.type === "message" && entry.message && typeof entry.message === "object") {
			const msg = entry.message as Record<string, unknown>;
			if (msg.role === "assistant" && Array.isArray(msg.content)) {
				for (const block of msg.content) {
					if (!block || typeof block !== "object") continue;
					const b = block as { type?: unknown; id?: unknown; name?: unknown; arguments?: unknown };
					if (b.type === "toolCall" && b.name === "subagent" && typeof b.id === "string") {
						const args = b.arguments as { worktree?: { branch?: unknown } } | undefined;
						if (typeof args?.worktree?.branch === "string" && args.worktree.branch.trim()) {
							worktreeByCallId.set(b.id, args.worktree.branch.trim());
						}
					}
				}
			} else if (msg.role === "toolResult" && msg.toolName === "subagent") {
				const details = msg.details as Record<string, unknown> | undefined;
				const rawSessionFile =
					typeof details?.sessionFile === "string" ? details.sessionFile : undefined;
				const name = typeof details?.name === "string" ? details.name.trim() : "";
				if (!rawSessionFile || !name) continue;
				const childNorm = normalizeThreadPath(rawSessionFile);
				const callId = typeof msg.toolCallId === "string" ? msg.toolCallId : "";
				const model =
					typeof details?.model === "string"
						? details.model
						: typeof (details?.runtimePlan as { model?: unknown } | undefined)?.model === "string"
							? String((details?.runtimePlan as { model: string }).model)
							: undefined;
				const worktreeBranch =
					worktreeByCallId.get(callId) ??
					(typeof (details?.worktree as { branch?: unknown } | undefined)?.branch === "string"
						? String((details?.worktree as { branch: string }).branch)
						: undefined);
				const worktreePath =
					typeof details?.worktreePath === "string"
						? normalizeThreadPath(details.worktreePath)
						: typeof (details?.worktree as { path?: unknown } | undefined)?.path === "string"
							? normalizeThreadPath(String((details?.worktree as { path: string }).path))
							: undefined;
				const isErr = msg.isError === true || Boolean(details?.error);
				const hasExitCode = typeof details?.exitCode === "number";
				const initialStatus: DiscoveredSubagentLink["status"] = isErr
					? "error"
					: hasExitCode
						? (details!.exitCode === 0 ? "done" : "error")
						: "working";
				const existing = byChildPath.get(childNorm);
				const link: DiscoveredSubagentLink = {
					parentSessionPath: parentNorm,
					sessionPath: childNorm,
					name,
					model: model ?? existing?.model,
					status: existing && existing.status !== "working" ? existing.status : initialStatus,
					worktreeBranch: worktreeBranch ?? existing?.worktreeBranch,
					worktreePath: worktreePath ?? existing?.worktreePath,
					createdMs: existing?.createdMs ?? ts,
					modifiedMs: Math.max(existing?.modifiedMs ?? 0, ts),
					summary: existing?.summary,
				};
				byChildPath.set(childNorm, link);
				byName.set(name, link);
			}
		} else if (entry.type === "custom_message" && entry.customType === "subagent_result") {
			const details = entry.details as Record<string, unknown> | undefined;
			const rawSessionFile =
				typeof details?.sessionFile === "string" ? details.sessionFile : undefined;
			const name = typeof details?.name === "string" ? details.name.trim() : "";
			const childNorm = rawSessionFile ? normalizeThreadPath(rawSessionFile) : "";
			const target =
				(childNorm ? byChildPath.get(childNorm) : undefined) ??
				(name ? byName.get(name) : undefined);

			const errText = typeof details?.error === "string" ? details.error : "";
			const exitCode = typeof details?.exitCode === "number" ? details.exitCode : 0;
			const nextStatus: DiscoveredSubagentLink["status"] =
				errText === "cancelled" || /was cancelled/i.test(String(entry.content ?? ""))
					? "cancelled"
					: errText || exitCode !== 0
						? "error"
						: "done";

			const model =
				typeof details?.model === "string"
					? details.model
					: typeof (details?.runtimePlan as { model?: unknown } | undefined)?.model === "string"
						? String((details?.runtimePlan as { model: string }).model)
						: undefined;

			if (target) {
				target.status = nextStatus;
				target.modifiedMs = Math.max(target.modifiedMs, ts);
				if (model && !target.model) target.model = model;
			} else if (childNorm && name) {
				const link: DiscoveredSubagentLink = {
					parentSessionPath: parentNorm,
					sessionPath: childNorm,
					name,
					model,
					status: nextStatus,
					createdMs: ts,
					modifiedMs: ts,
				};
				byChildPath.set(childNorm, link);
				byName.set(name, link);
			}
		}
	}

	return Array.from(byChildPath.values());
}

const subagentScanCache = new Map<string, { mtimeMs: number; size: number; links: DiscoveredSubagentLink[] }>();

export function extractSubagentLinksFromSessionFile(sessionPath: string): DiscoveredSubagentLink[] {
	const norm = normalizeThreadPath(sessionPath);
	if (!norm || !existsSync(norm)) return [];
	try {
		const st = statSync(norm);
		const cached = subagentScanCache.get(norm);
		if (cached && cached.mtimeMs === st.mtimeMs && cached.size === st.size) {
			return cached.links;
		}
		// Fast check before JSON parsing every line
		const raw = readFileSync(norm, "utf8");
		if (!raw.includes('"subagent"') && !raw.includes('"subagent_result"')) {
			subagentScanCache.set(norm, { mtimeMs: st.mtimeMs, size: st.size, links: [] });
			return [];
		}
		const entries: Record<string, unknown>[] = [];
		for (const line of raw.split("\n")) {
			if (!line) continue;
			if (!line.includes('"subagent"') && !line.includes('"subagent_result"')) continue;
			try {
				const parsed = JSON.parse(line);
				if (parsed && typeof parsed === "object") entries.push(parsed as Record<string, unknown>);
			} catch {
				// ignore malformed line
			}
		}
		const links = extractSubagentLinksFromEntries(norm, entries);
		if (subagentScanCache.size >= 80) {
			const first = subagentScanCache.keys().next().value;
			if (first !== undefined) subagentScanCache.delete(first);
		}
		subagentScanCache.set(norm, { mtimeMs: st.mtimeMs, size: st.size, links });
		return links;
	} catch {
		return [];
	}
}

function mapHerdrStatus(raw: string | undefined): ThreadStatus {
	const s = (raw ?? "").toLowerCase();
	if (s === "working" || s === "running" || s === "busy") return "working";
	if (s === "blocked" || s === "needs_input" || s === "waiting" || s === "question") return "blocked";
	if (s === "done" || s === "completed") return "done";
	if (s === "error" || s === "failed") return "error";
	return "idle";
}

function summarizeSessionLabel(info: Pick<SessionInfo, "name" | "firstMessage" | "path">): string {
	const explicit = info.name?.trim();
	if (explicit) return explicit;
	const first = info.firstMessage.replace(/\s+/g, " ").trim();
	if (first) return first.length > 36 ? `${first.slice(0, 33)}…` : first;
	return basename(info.path, ".jsonl") || "main";
}

export interface BuildThreadTreeOptions {
	sessions: readonly SessionInfo[];
	herdrSnapshot?: HerdrSnapshot | null;
	subagentLinks?: readonly DiscoveredSubagentLink[];
	persisted?: PersistedThreadStore;
	currentSessionFile?: string;
	currentSessionId?: string;
	currentSessionName?: string;
	currentCwd: string;
	currentStreaming?: boolean;
	currentBlocked?: boolean;
	currentPaneId?: string;
}

interface RawThreadRecord {
	sessionPath: string;
	id: string;
	parentSessionPath?: string;
	kind: ThreadKind;
	name: string;
	explicitName?: string;
	model?: string;
	status: ThreadStatus;
	resolved: boolean;
	resolvedAt?: number;
	cwd: string;
	worktreeBranch?: string;
	worktreePath?: string;
	paneId?: string;
	tabId?: string;
	workspaceId?: string;
	isCurrent: boolean;
	messageCount: number;
	createdMs: number;
	modifiedMs: number;
	sourceCheckpointId?: string;
	summary?: string;
	isSynthetic?: boolean;
}

/**
 * Fuses Pi sessions (forks), lightweight subagent links (from parent .jsonl history),
 * live Herdr panes (from herdr.sock snapshot), and persisted resolve/metadata state
 * into a single deterministic hierarchical Thread Tree.
 */
export function buildThreadTree(options: BuildThreadTreeOptions): ThreadNode[] {
	const persisted = options.persisted ?? emptyThreadStore();
	const currentPath = normalizeThreadPath(options.currentSessionFile);
	const currentId = options.currentSessionId ?? "";
	const currentCwd = normalizeThreadPath(options.currentCwd) || options.currentCwd;

	// 1. Index live Herdr panes by normalized Pi session path
	const paneBySession = new Map<string, HerdrPaneSnapshot>();
	const snapshot = options.herdrSnapshot;
	if (snapshot) {
		const candidates = [...snapshot.agents, ...snapshot.panes];
		for (const pane of candidates) {
			const rawRef = pane.agent_session?.value;
			if (!rawRef) continue;
			const norm = normalizeThreadPath(rawRef);
			if (!norm) continue;
			const existing = paneBySession.get(norm);
			// Prefer focused or working/blocked pane if multiple panes opened same session
			if (
				!existing ||
				pane.focused ||
				(options.currentPaneId && pane.pane_id === options.currentPaneId) ||
				(mapHerdrStatus(pane.agent_status) === "working" && mapHerdrStatus(existing.agent_status) !== "working")
			) {
				paneBySession.set(norm, pane);
			}
		}
	}

	// 2. Index discovered subagent links by normalized child session path
	const subagentByPath = new Map<string, DiscoveredSubagentLink>();
	for (const link of options.subagentLinks ?? []) {
		const norm = normalizeThreadPath(link.sessionPath);
		if (!norm) continue;
		const prev = subagentByPath.get(norm);
		if (!prev || link.modifiedMs >= prev.modifiedMs) {
			subagentByPath.set(norm, { ...link, sessionPath: norm, parentSessionPath: normalizeThreadPath(link.parentSessionPath) });
		}
	}

	// 3. Build records from Pi SessionInfo list
	const byPath = new Map<string, RawThreadRecord>();
	for (const s of options.sessions) {
		const norm = normalizeThreadPath(s.path);
		if (!norm) continue;
		const meta = persisted.metadata[norm];
		const resRec = persisted.resolved[norm];
		const sub = subagentByPath.get(norm);
		const livePane = paneBySession.get(norm);
		const isCurrent =
			(Boolean(currentPath) && norm === currentPath) ||
			(!currentPath && Boolean(currentId) && s.id === currentId);

		const parentNorm = normalizeThreadPath(
			sub?.parentSessionPath ?? meta?.parentSessionPath ?? s.parentSessionPath,
		);
		const kind: ThreadKind = sub
			? "subagent"
			: meta?.kind
				? meta.kind
				: parentNorm
					? "fork"
					: "main";

		let status: ThreadStatus;
		if (isCurrent) {
			status = options.currentBlocked
				? "blocked"
				: options.currentStreaming
					? "working"
					: livePane
						? mapHerdrStatus(livePane.agent_status)
						: "idle";
		} else if (livePane) {
			status = mapHerdrStatus(livePane.agent_status);
		} else if (sub) {
			// Lightweight auto-exited subagent: if not running in a live pane, "working" means finished/stale -> parked/done
			status = sub.status === "working" ? "parked" : sub.status;
		} else {
			status = "parked";
		}

		const resolved = isCurrent ? false : Boolean(resRec);
		const name =
			(isCurrent && options.currentSessionName?.trim()) ||
			sub?.name ||
			meta?.name ||
			s.name?.trim() ||
			summarizeSessionLabel(s);

		byPath.set(norm, {
			sessionPath: norm,
			id: s.id || norm,
			parentSessionPath: parentNorm || undefined,
			kind,
			name,
			explicitName: s.name?.trim() || meta?.name || sub?.name,
			model: sub?.model ?? meta?.model,
			status,
			resolved,
			resolvedAt: resRec?.resolvedAt,
			cwd: normalizeThreadPath(livePane?.cwd ?? s.cwd) || currentCwd,
			worktreeBranch: sub?.worktreeBranch ?? meta?.worktreeBranch ?? resRec?.worktreeBranch,
			worktreePath: sub?.worktreePath ?? meta?.worktreePath ?? resRec?.worktreePath,
			paneId: livePane?.pane_id,
			tabId: livePane?.tab_id,
			workspaceId: livePane?.workspace_id,
			isCurrent,
			messageCount: s.messageCount,
			createdMs: s.created instanceof Date ? s.created.getTime() : Number(s.created) || Date.now(),
			modifiedMs: s.modified instanceof Date ? s.modified.getTime() : Number(s.modified) || Date.now(),
			sourceCheckpointId: meta?.sourceCheckpointId,
			summary: sub?.summary ?? resRec?.summary,
		});
	}

	// 4. Include discovered subagent links whose .jsonl wasn't in SessionManager.list (e.g. just spawned or in worktree)
	for (const [childNorm, sub] of subagentByPath.entries()) {
		if (byPath.has(childNorm)) continue;
		const resRec = persisted.resolved[childNorm];
		const livePane = paneBySession.get(childNorm);
		const status: ThreadStatus = livePane
			? mapHerdrStatus(livePane.agent_status)
			: sub.status === "working"
				? "working"
				: sub.status;
		byPath.set(childNorm, {
			sessionPath: childNorm,
			id: childNorm,
			parentSessionPath: sub.parentSessionPath || undefined,
			kind: "subagent",
			name: sub.name,
			explicitName: sub.name,
			model: sub.model,
			status,
			resolved: Boolean(resRec),
			resolvedAt: resRec?.resolvedAt,
			cwd: normalizeThreadPath(livePane?.cwd ?? sub.worktreePath) || currentCwd,
			worktreeBranch: sub.worktreeBranch,
			worktreePath: sub.worktreePath,
			paneId: livePane?.pane_id,
			tabId: livePane?.tab_id,
			workspaceId: livePane?.workspace_id,
			isCurrent: Boolean(currentPath) && childNorm === currentPath,
			messageCount: 0,
			createdMs: sub.createdMs,
			modifiedMs: sub.modifiedMs,
			summary: sub.summary,
		});
	}

	// 5. Include live Herdr panes pointing to a session not in SessionManager.list (e.g. worktree fork in another cwd)
	for (const [norm, livePane] of paneBySession.entries()) {
		if (byPath.has(norm)) continue;
		const meta = persisted.metadata[norm];
		const resRec = persisted.resolved[norm];
		const isCurrent = Boolean(currentPath) && norm === currentPath;
		const parentNorm = normalizeThreadPath(meta?.parentSessionPath);
		byPath.set(norm, {
			sessionPath: norm,
			id: norm,
			parentSessionPath: parentNorm || undefined,
			kind: meta?.kind ?? (parentNorm ? "fork" : "main"),
			name: meta?.name ?? (livePane.terminal_title_stripped || basename(norm, ".jsonl")),
			explicitName: meta?.name,
			model: meta?.model,
			status: isCurrent && options.currentBlocked
				? "blocked"
				: isCurrent && options.currentStreaming
					? "working"
					: mapHerdrStatus(livePane.agent_status),
			resolved: isCurrent ? false : Boolean(resRec),
			resolvedAt: resRec?.resolvedAt,
			cwd: normalizeThreadPath(livePane.cwd) || currentCwd,
			worktreeBranch: meta?.worktreeBranch,
			worktreePath: meta?.worktreePath,
			paneId: livePane.pane_id,
			tabId: livePane.tab_id,
			workspaceId: livePane.workspace_id,
			isCurrent,
			messageCount: 0,
			createdMs: Date.now(),
			modifiedMs: Date.now(),
			sourceCheckpointId: meta?.sourceCheckpointId,
		});
	}

	// 6. Ensure current session is always represented even before first message is persisted
	const hasCurrent = Array.from(byPath.values()).some((r) => r.isCurrent);
	if (!hasCurrent) {
		const synthPath = currentPath || `synthetic:${currentId || "current"}`;
		const livePane = currentPath ? paneBySession.get(currentPath) : undefined;
		byPath.set(synthPath, {
			sessionPath: synthPath,
			id: currentId || synthPath,
			kind: "main",
			name: options.currentSessionName?.trim() || basename(currentCwd) || "main",
			explicitName: options.currentSessionName?.trim() || undefined,
			status: options.currentBlocked
				? "blocked"
				: options.currentStreaming
					? "working"
					: "idle",
			resolved: false,
			cwd: currentCwd,
			paneId: livePane?.pane_id ?? options.currentPaneId,
			tabId: livePane?.tab_id,
			workspaceId: livePane?.workspace_id,
			isCurrent: true,
			messageCount: 0,
			createdMs: Date.now(),
			modifiedMs: Date.now(),
			isSynthetic: !currentPath,
		});
	}

	// 7. Build parent -> children adjacency and emit DFS forest
	// Prioritize roots containing the current thread or live panes first
	const childrenByParent = new Map<string, RawThreadRecord[]>();
	const roots: RawThreadRecord[] = [];

	for (const rec of byPath.values()) {
		const parentKey = rec.parentSessionPath;
		if (parentKey && parentKey !== rec.sessionPath && byPath.has(parentKey)) {
			const bucket = childrenByParent.get(parentKey) ?? [];
			bucket.push(rec);
			childrenByParent.set(parentKey, bucket);
		} else {
			roots.push(rec);
		}
	}

	const containsCurrentCache = new Map<string, boolean>();
	const containsCurrent = (path: string, seen = new Set<string>()): boolean => {
		if (containsCurrentCache.has(path)) return containsCurrentCache.get(path)!;
		if (seen.has(path)) return false;
		seen.add(path);
		const rec = byPath.get(path);
		if (!rec) return false;
		if (rec.isCurrent) {
			containsCurrentCache.set(path, true);
			return true;
		}
		for (const c of childrenByParent.get(path) ?? []) {
			if (containsCurrent(c.sessionPath, seen)) {
				containsCurrentCache.set(path, true);
				return true;
			}
		}
		containsCurrentCache.set(path, false);
		return false;
	};

	const statusRank = (r: RawThreadRecord): number => {
		if (r.isCurrent) return 0;
		if (r.status === "blocked") return 1;
		if (r.status === "working") return 2;
		if (r.paneId) return 3;
		if (r.kind === "fork") return 4;
		return 5;
	};

	// Sort roots: active lineage containing current first, then live panes, then most recently active
	roots.sort((a, b) => {
		const ca = containsCurrent(a.sessionPath) ? 0 : 1;
		const cb = containsCurrent(b.sessionPath) ? 0 : 1;
		if (ca !== cb) return ca - cb;
		const la = a.paneId ? 0 : 1;
		const lb = b.paneId ? 0 : 1;
		if (la !== lb) return la - lb;
		return b.modifiedMs - a.modifiedMs;
	});

	for (const bucket of childrenByParent.values()) {
		bucket.sort((a, b) => {
			const ra = statusRank(a);
			const rb = statusRank(b);
			if (ra !== rb) return ra - rb;
			return a.createdMs - b.createdMs || a.name.localeCompare(b.name);
		});
	}

	// Keep the current lineage + any live Herdr pane lineages + recent unresolved roots
	const keepRoot = (r: RawThreadRecord): boolean => {
		if (containsCurrent(r.sessionPath)) return true;
		if (r.paneId) return true;
		const kids = childrenByParent.get(r.sessionPath) ?? [];
		if (kids.some((k) => Boolean(k.paneId) || !k.resolved)) return true;
		return !r.resolved;
	};

	const activeRoots = roots.filter(keepRoot);
	const resolvedRoots = roots.filter((r) => !keepRoot(r));
	const orderedRoots = [...activeRoots.slice(0, 12), ...resolvedRoots.slice(0, 20)];

	const out: ThreadNode[] = [];
	const visited = new Set<string>();

	const visit = (rec: RawThreadRecord, depth: number, ancestorHasMore: boolean[], isLast: boolean) => {
		if (visited.has(rec.sessionPath)) return;
		visited.add(rec.sessionPath);

		let prefix = "";
		if (depth > 0) {
			for (let i = 0; i < ancestorHasMore.length; i++) {
				prefix += ancestorHasMore[i] ? "│ " : "  ";
			}
			prefix += isLast ? "└─" : "├─";
		}

		const kids = (childrenByParent.get(rec.sessionPath) ?? []).filter(
			(k) => !visited.has(k.sessionPath),
		);

		out.push({
			id: rec.id,
			sessionPath: rec.sessionPath,
			parentSessionPath: rec.parentSessionPath,
			kind: rec.kind,
			name: rec.name,
			explicitName: rec.explicitName,
			model: rec.model,
			status: rec.status,
			resolved: rec.resolved,
			resolvedAt: rec.resolvedAt,
			cwd: rec.cwd,
			worktreeBranch: rec.worktreeBranch,
			worktreePath: rec.worktreePath,
			paneId: rec.paneId,
			tabId: rec.tabId,
			workspaceId: rec.workspaceId,
			isCurrent: rec.isCurrent,
			depth,
			prefix,
			hasChildren: kids.length > 0,
			childCount: kids.length,
			messageCount: rec.messageCount,
			createdMs: rec.createdMs,
			modifiedMs: rec.modifiedMs,
			sourceCheckpointId: rec.sourceCheckpointId,
			summary: rec.summary,
			isSynthetic: rec.isSynthetic,
		});

		for (let i = 0; i < kids.length; i++) {
			const childIsLast = i === kids.length - 1;
			visit(kids[i]!, depth + 1, depth > 0 ? [...ancestorHasMore, !isLast] : [], childIsLast);
		}
	};

	for (let i = 0; i < orderedRoots.length; i++) {
		visit(orderedRoots[i]!, 0, [], i === orderedRoots.length - 1);
	}

	return out;
}

/**
 * Discovers the unified Thread Tree for the active workspace by combining:
 * - Pi's SessionManager.list() sessions
 * - Subagent links parsed from the current session + recent parent sessions
 * - Live Herdr snapshot (if inside Herdr)
 * - Persisted resolve/metadata store
 */
export async function listWorkspaceThreadTree(options: {
	cwd: string;
	sessionDir?: string;
	currentSessionFile?: string;
	currentSessionId?: string;
	currentSessionName?: string;
	currentBranchEntries?: readonly Record<string, unknown>[];
	currentStreaming?: boolean;
	currentBlocked?: boolean;
	currentPaneId?: string;
	herdrSnapshot?: HerdrSnapshot | null;
	persisted?: PersistedThreadStore;
}): Promise<ThreadNode[]> {
	let sessions: SessionInfo[] = [];
	try {
		sessions = await SessionManager.list(options.cwd, options.sessionDir);
	} catch {
		sessions = [];
	}

	const subagentLinks: DiscoveredSubagentLink[] = [];
	const scannedParents = new Set<string>();

	const currentNorm = normalizeThreadPath(options.currentSessionFile);
	if (currentNorm && options.currentBranchEntries && options.currentBranchEntries.length > 0) {
		scannedParents.add(currentNorm);
		subagentLinks.push(
			...extractSubagentLinksFromEntries(currentNorm, options.currentBranchEntries),
		);
	}

	// Scan current session file + recent root/fork sessions for subagent children
	const parentCandidates = [
		...(currentNorm ? [currentNorm] : []),
		...sessions.slice(0, 12).map((s) => normalizeThreadPath(s.path)),
	];
	for (const p of parentCandidates) {
		if (!p || scannedParents.has(p)) continue;
		scannedParents.add(p);
		subagentLinks.push(...extractSubagentLinksFromSessionFile(p));
	}

	return buildThreadTree({
		sessions,
		herdrSnapshot: options.herdrSnapshot,
		subagentLinks,
		persisted: options.persisted,
		currentSessionFile: options.currentSessionFile,
		currentSessionId: options.currentSessionId,
		currentSessionName: options.currentSessionName,
		currentCwd: options.cwd,
		currentStreaming: options.currentStreaming,
		currentBlocked: options.currentBlocked,
		currentPaneId: options.currentPaneId,
	});
}

/**
 * Creates a true parallel Pi fork session file on disk up to `entryId` WITHOUT mutating
 * or replacing the currently running Pi session. Supports both same-dir parallel forks
 * and isolated worktree forks (`targetCwd` updated in the new session header).
 */
export function createParallelForkSession(options: {
	sourceSessionFile: string;
	entryId?: string;
	name: string;
	targetCwd: string;
	sessionDir?: string;
	sourceCheckpointId?: string;
	worktreeBranch?: string;
	worktreePath?: string;
	store?: PersistedThreadStore;
	storePath?: string;
}): { ok: boolean; sessionPath?: string; name: string; error?: string } {
	const sourceNorm = normalizeThreadPath(options.sourceSessionFile);
	const cleanName = options.name.replace(/[\r\n]+/g, " ").trim() || "Forked session";
	if (!sourceNorm || !existsSync(sourceNorm)) {
		return { ok: false, name: cleanName, error: "Source session file not found on disk" };
	}

	try {
		let newSessionPath: string | undefined;
		if (options.entryId) {
			const isolated = SessionManager.open(sourceNorm, options.sessionDir);
			newSessionPath = isolated.createBranchedSession(options.entryId);
		} else {
			const forked = SessionManager.forkFrom(sourceNorm, options.targetCwd, options.sessionDir);
			newSessionPath = forked.getSessionFile();
		}

		if (!newSessionPath || !existsSync(newSessionPath)) {
			return { ok: false, name: cleanName, error: "Failed to write branched session file" };
		}

		// Ensure header points to targetCwd (for worktree forks) and preserves parentSession link
		const raw = normalizeLineEndings(stripUtf8Bom(readFileSync(newSessionPath, "utf8")));
		const nlIdx = raw.indexOf("\n");
		const firstLine = nlIdx === -1 ? raw : raw.slice(0, nlIdx);
		const rest = nlIdx === -1 ? "" : raw.slice(nlIdx);
		try {
			const header = JSON.parse(firstLine) as Record<string, unknown>;
			if (header.type === "session") {
				header.cwd = options.targetCwd;
				header.parentSession = sourceNorm;
				writeFileSync(newSessionPath, `${JSON.stringify(header)}${rest}`, "utf8");
			}
		} catch {
			// keep file as-is if header parse fails
		}

		// Persist display name via Pi's native session_info entry
		try {
			const opened = SessionManager.open(newSessionPath, options.sessionDir);
			opened.appendSessionInfo(cleanName);
		} catch {
			// ignore name write failure
		}

		if (options.store) {
			upsertThreadMetadata(
				options.store,
				newSessionPath,
				{
					name: cleanName,
					kind: "fork",
					parentSessionPath: sourceNorm,
					sourceCheckpointId: options.sourceCheckpointId,
					worktreeBranch: options.worktreeBranch,
					worktreePath: options.worktreePath,
				},
				options.storePath,
			);
		}

		return { ok: true, sessionPath: normalizeThreadPath(newSessionPath), name: cleanName };
	} catch (err) {
		return {
			ok: false,
			name: cleanName,
			error: err instanceof Error ? err.message : String(err),
		};
	}
}

/** Filter and flatten ThreadNodes for Active vs History view (honoring collapsed parent subtrees). */
export function getVisibleThreadNodes(
	nodes: readonly ThreadNode[],
	filter: ThreadFilter,
	collapsedPaths?: ReadonlySet<string>,
): ThreadNode[] {
	if (filter === "history") {
		return nodes
			.filter((n) => n.resolved)
			.sort((a, b) => (b.resolvedAt ?? b.modifiedMs) - (a.resolvedAt ?? a.modifiedMs));
	}

	const out: ThreadNode[] = [];
	let hiddenBelowDepth: number | null = null;
	for (const node of nodes) {
		if (hiddenBelowDepth !== null) {
			if (node.depth > hiddenBelowDepth) continue;
			hiddenBelowDepth = null;
		}
		if (node.resolved) {
			// Resolved nodes are hidden in Active view (and their resolved subtrees too)
			continue;
		}
		out.push(node);
		if (collapsedPaths?.has(node.sessionPath) && node.hasChildren) {
			hiddenBelowDepth = node.depth;
		}
	}
	return out;
}

/** Style B: ]t / [t / gt / gT next/previous active thread in tree order. */
export function findNextThread(
	visibleNodes: readonly ThreadNode[],
	currentSessionPath: string | undefined,
	delta: -1 | 1,
): ThreadNode | undefined {
	if (visibleNodes.length === 0) return undefined;
	const norm = normalizeThreadPath(currentSessionPath);
	let idx = norm
		? visibleNodes.findIndex((n) => n.sessionPath === norm)
		: visibleNodes.findIndex((n) => n.isCurrent);
	if (idx < 0) idx = visibleNodes.findIndex((n) => n.isCurrent);
	if (idx < 0) idx = 0;
	const nextIdx = (idx + delta + visibleNodes.length) % visibleNodes.length;
	return visibleNodes[nextIdx];
}

/** Style B: gp -> jump to parent thread of the current thread. */
export function findParentThread(
	allNodes: readonly ThreadNode[],
	currentSessionPath: string | undefined,
): ThreadNode | undefined {
	const norm = normalizeThreadPath(currentSessionPath);
	const current =
		(norm ? allNodes.find((n) => n.sessionPath === norm) : undefined) ??
		allNodes.find((n) => n.isCurrent);
	if (!current?.parentSessionPath) return undefined;
	return allNodes.find((n) => n.sessionPath === current.parentSessionPath);
}

/** Style B: ga -> jump to next thread needing attention (blocked first, then done/error). */
export function findAttentionThread(
	allNodes: readonly ThreadNode[],
	currentSessionPath: string | undefined,
): ThreadNode | undefined {
	const norm = normalizeThreadPath(currentSessionPath);
	const active = allNodes.filter((n) => !n.resolved && !n.isCurrent && (!norm || n.sessionPath !== norm));
	const blocked = active.find((n) => n.status === "blocked");
	if (blocked) return blocked;
	const errored = active.find((n) => n.status === "error");
	if (errored) return errored;
	const done = active.find((n) => n.status === "done");
	if (done) return done;
	return active.find((n) => n.status === "working");
}

/** Bulk-resolve target list (X): all unresolved, non-current, non-working/non-blocked child threads under parent. */
export function getBulkResolvableChildThreads(
	allNodes: readonly ThreadNode[],
	parentSessionPath: string | undefined,
): ThreadNode[] {
	const norm = normalizeThreadPath(parentSessionPath);
	if (!norm) return [];
	// Collect entire descendant set under parentSessionPath
	const descendants = new Set<string>();
	let grew = true;
	while (grew) {
		grew = false;
		for (const n of allNodes) {
			if (descendants.has(n.sessionPath)) continue;
			if (n.parentSessionPath === norm || (n.parentSessionPath && descendants.has(n.parentSessionPath))) {
				descendants.add(n.sessionPath);
				grew = true;
			}
		}
	}
	return allNodes.filter(
		(n) =>
			descendants.has(n.sessionPath) &&
			!n.resolved &&
			!n.isCurrent &&
			n.status !== "working" &&
			n.status !== "blocked",
	);
}

export interface ThreadAttentionCounts {
	active: number;
	working: number;
	blocked: number;
	done: number;
	resolved: number;
	firstBlockedName?: string;
}

export function countThreadAttention(nodes: readonly ThreadNode[]): ThreadAttentionCounts {
	let active = 0;
	let working = 0;
	let blocked = 0;
	let done = 0;
	let resolved = 0;
	let firstBlockedName: string | undefined;
	for (const n of nodes) {
		if (n.resolved) {
			resolved++;
			continue;
		}
		active++;
		if (n.status === "working") working++;
		if (n.status === "blocked") {
			blocked++;
			if (!firstBlockedName && !n.isCurrent) firstBlockedName = n.name;
		}
		if (n.status === "done" && !n.isCurrent) done++;
	}
	return { active, working, blocked, done, resolved, firstBlockedName };
}

export function slugifyBranchName(raw: string): string {
	const cleaned = raw
		.toLowerCase()
		.replace(/[^a-z0-9_-]+/g, "-")
		.replace(/-+/g, "-")
		.replace(/^-+|-+$/g, "")
		.slice(0, 48);
	const base = cleaned || `session-${Date.now().toString(36).slice(-4)}`;
	return base.startsWith("fork-") ? `fork/${base.slice(5) || "session"}` : `fork/${base}`;
}
