import { closeSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, renameSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve, sep } from "node:path";
import { SessionManager, type SessionInfo } from "@earendil-works/pi-coding-agent";
import { fuzzyMatch } from "@earendil-works/pi-tui";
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

export interface ThreadUiSyncState {
	/** Previous thread sessionPath so gl jumps straight back across Herdr panes */
	lastVisitedPath?: string;
	/** Target thread sessionPath receiving focus */
	targetSessionPath?: string;
	/** Target Herdr pane_id receiving focus (used when delegating [1] to the tab leader) */
	targetPaneId?: string;
	/** Focused LazyPi pane at handoff time */
	activeFocus?: "session" | "checkpoints" | "extensions" | "output" | "prompt";
	/** Explicit handoff intent so Enter activation never accidentally keeps [1] focused */
	sourceAction?: "activate" | "focus-threads";
	/** Global vs Project vs History filter in [1] Threads */
	threadFilter?: ThreadFilter;
	/** Collapsed project / parent thread keys */
	collapsedPaths?: string[];
	/** Sidebar width ratio so middle rail stays rock-solid across panes */
	sidebarWidthRatio?: number;
	/** Threads column width ratio */
	threadsWidthRatio?: number;
	/** Zen mode flag */
	zenMode?: boolean;
	/** Handoff epoch ms */
	handedOffAt: number;
}

export interface PendingThreadPrompt {
	id: string;
	targetSessionPath: string;
	text: string;
	mode: "prompt" | "steer" | "followUp";
	createdAt: number;
}

export interface PersistedThreadStore {
	version: 1;
	resolved: Record<string, ResolvedThreadRecord>;
	metadata: Record<string, ThreadMetadataRecord>;
	uiSync?: ThreadUiSyncState;
	pendingPrompt?: PendingThreadPrompt;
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
		const resolved = resolve(wsl);
		if (process.platform === "win32" && /^[a-z]:[\\/]/.test(resolved)) {
			return resolved[0]!.toUpperCase() + resolved.slice(1);
		}
		return resolved;
	} catch {
		return wsl;
	}
}

export function normalizeThreadFilter(raw: unknown): ThreadFilter {
	if (raw === "project" || raw === "history" || raw === "global") return raw;
	return "global";
}

export function normalizeCollapseKey(p: string | undefined): string {
	if (!p) return "";
	if (p.startsWith("history:project:")) {
		const root = normalizeThreadPath(p.slice("history:project:".length));
		return root ? `history:project:${root}` : "";
	}
	if (p.startsWith("project:")) {
		const root = normalizeThreadPath(p.slice("project:".length));
		return root ? `project:${root}` : "";
	}
	return normalizeThreadPath(p);
}

const projectRootCache = new Map<string, string>();
const HERDR_WORKTREES_RE = /[\\/]\.herdr(?:-worktrees|[\\/]worktrees)[\\/]/;

/**
 * Resolves a thread's working directory to its canonical project root.
 * Git worktrees (`.worktrees/<branch>`, `.herdr-worktrees/<repo>/<branch>`,
 * `.herdr/worktrees/<repo>/<branch>`, or any directory whose `.git` file points
 * to `<repo>/.git/worktrees/...`) are grouped back under their main repository root.
 */
export function resolveProjectRoot(
	cwd: string | undefined,
	knownRoots?: ReadonlySet<string>,
): string {
	const norm = normalizeThreadPath(cwd);
	if (!norm) return "";

	// Fast pattern: <repo>/.worktrees/<name>
	const wtMatch = /[\\/]\.worktrees[\\/]/.exec(norm);
	if (wtMatch && wtMatch.index > 0) {
		return norm.slice(0, wtMatch.index);
	}

	// Check cached .git worktree resolution
	const cached = projectRootCache.get(norm);
	if (cached !== undefined) {
		if (cached !== norm) return cached;
	} else {
		let resolvedRoot = norm;
		try {
			const dotGit = join(norm, ".git");
			if (existsSync(dotGit) && statSync(dotGit).isFile()) {
				const rawGit = readFileSync(dotGit, "utf8");
				const match = /^gitdir:\s*(.+)$/m.exec(rawGit);
				if (match?.[1]) {
					const gitDir = resolve(norm, match[1].trim());
					const wtGitMatch = /[\\/]\.git[\\/]worktrees[\\/]/.exec(gitDir);
					if (wtGitMatch && wtGitMatch.index > 0) {
						resolvedRoot = normalizeThreadPath(gitDir.slice(0, wtGitMatch.index));
					}
				}
			}
		} catch {
			// ignore unreadable .git file
		}
		projectRootCache.set(norm, resolvedRoot);
		if (resolvedRoot !== norm) return resolvedRoot;
	}

	// Fallback for deleted Herdr worktrees: .../.herdr/worktrees/<repoName>/<branch> or .../.herdr-worktrees/<repoName>/<branch>
	const herdrWtMatch = /^(.*[\\/]\.herdr(?:-worktrees|[\\/]worktrees)[\\/]([^\\/]+))(?:[\\/].*)?$/.exec(norm);
	if (herdrWtMatch) {
		const repoName = herdrWtMatch[2]!;
		if (knownRoots) {
			for (const candidate of knownRoots) {
				if (HERDR_WORKTREES_RE.test(candidate)) continue;
				if (basename(candidate) === repoName) return candidate;
			}
		}
		return herdrWtMatch[1]!;
	}

	return norm;
}

export function buildProjectDisplayNames(
	projectRoots: Iterable<string>,
	home = homedir(),
): Map<string, string> {
	const normHome = normalizeThreadPath(home);
	const unique = Array.from(new Set(Array.from(projectRoots).filter(Boolean)));
	const byBase = new Map<string, string[]>();
	const baseLabelFor = (root: string): string => {
		if (normHome && root === normHome) return "~";
		const herdrMatch = /[\\/]\.herdr(?:-worktrees|[\\/]worktrees)[\\/]([^\\/]+)$/.exec(root);
		if (herdrMatch?.[1]) return herdrMatch[1];
		return basename(root) || root;
	};
	for (const root of unique) {
		const base = baseLabelFor(root);
		const bucket = byBase.get(base) ?? [];
		bucket.push(root);
		byBase.set(base, bucket);
	}
	const out = new Map<string, string>();
	for (const [base, roots] of byBase.entries()) {
		if (roots.length === 1) {
			out.set(roots[0]!, base);
			continue;
		}
		const byParentBase = new Map<string, string[]>();
		for (const root of roots) {
			const parentName = basename(dirname(root));
			const lbl = parentName ? `${parentName}/${base}` : formatDisplayDir(root, home);
			const b = byParentBase.get(lbl) ?? [];
			b.push(root);
			byParentBase.set(lbl, b);
		}
		for (const [lbl, list] of byParentBase.entries()) {
			if (list.length === 1) {
				out.set(list[0]!, lbl);
			} else {
				for (const root of list) {
					out.set(root, formatDisplayDir(root, home));
				}
			}
		}
	}
	return out;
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
		const rawSync = raw.uiSync as Partial<ThreadUiSyncState> | undefined;
		const uiSync: ThreadUiSyncState | undefined =
			rawSync && typeof rawSync === "object" && typeof rawSync.handedOffAt === "number"
				? {
						lastVisitedPath: rawSync.lastVisitedPath ? normalizeThreadPath(rawSync.lastVisitedPath) : undefined,
						targetSessionPath: rawSync.targetSessionPath ? normalizeThreadPath(rawSync.targetSessionPath) : undefined,
						targetPaneId: typeof rawSync.targetPaneId === "string" && rawSync.targetPaneId.trim() ? rawSync.targetPaneId.trim() : undefined,
						activeFocus: rawSync.activeFocus,
						sourceAction:
							rawSync.sourceAction === "activate" || rawSync.sourceAction === "focus-threads"
								? rawSync.sourceAction
								: undefined,
						threadFilter: normalizeThreadFilter(rawSync.threadFilter),
						collapsedPaths: Array.isArray(rawSync.collapsedPaths)
							? rawSync.collapsedPaths.map((p) => normalizeCollapseKey(String(p))).filter(Boolean)
							: undefined,
						sidebarWidthRatio: typeof rawSync.sidebarWidthRatio === "number" ? rawSync.sidebarWidthRatio : undefined,
						threadsWidthRatio: typeof rawSync.threadsWidthRatio === "number" ? rawSync.threadsWidthRatio : undefined,
						zenMode: typeof rawSync.zenMode === "boolean" ? rawSync.zenMode : undefined,
						handedOffAt: rawSync.handedOffAt,
					}
				: undefined;
		const rawPending = raw.pendingPrompt as Partial<PendingThreadPrompt> | undefined;
		const pendingPrompt: PendingThreadPrompt | undefined =
			rawPending &&
			typeof rawPending === "object" &&
			typeof rawPending.id === "string" &&
			typeof rawPending.targetSessionPath === "string" &&
			typeof rawPending.text === "string" &&
			typeof rawPending.createdAt === "number"
				? {
						id: rawPending.id,
						targetSessionPath: normalizeThreadPath(rawPending.targetSessionPath),
						text: rawPending.text,
						mode:
							rawPending.mode === "steer" || rawPending.mode === "followUp"
								? rawPending.mode
								: "prompt",
						createdAt: rawPending.createdAt,
					}
				: undefined;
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
			...(uiSync ? { uiSync } : {}),
			...(pendingPrompt ? { pendingPrompt } : {}),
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

export function writeThreadUiSync(
	store: PersistedThreadStore,
	sync: ThreadUiSyncState,
	storePath = resolveThreadsStorePath(),
): void {
	store.uiSync = {
		...sync,
		lastVisitedPath: sync.lastVisitedPath ? normalizeThreadPath(sync.lastVisitedPath) : undefined,
		targetSessionPath: sync.targetSessionPath ? normalizeThreadPath(sync.targetSessionPath) : undefined,
		targetPaneId: sync.targetPaneId?.trim() || undefined,
		threadFilter: sync.threadFilter ? normalizeThreadFilter(sync.threadFilter) : undefined,
		collapsedPaths: sync.collapsedPaths?.map((p) => normalizeCollapseKey(p)).filter(Boolean),
	};
	saveThreadStore(store, storePath);
}

export function readThreadUiSync(
	storePath = resolveThreadsStorePath(),
): ThreadUiSyncState | undefined {
	return loadThreadStore(storePath).uiSync;
}

export function writePendingThreadPrompt(
	store: PersistedThreadStore,
	prompt: PendingThreadPrompt,
	storePath = resolveThreadsStorePath(),
): void {
	store.pendingPrompt = {
		...prompt,
		targetSessionPath: normalizeThreadPath(prompt.targetSessionPath),
	};
	saveThreadStore(store, storePath);
}

export function consumePendingThreadPrompt(
	currentSessionPath: string | undefined,
	storePath = resolveThreadsStorePath(),
	maxAgeMs = 25_000,
): PendingThreadPrompt | undefined {
	const curNorm = normalizeThreadPath(currentSessionPath);
	if (!curNorm) return undefined;
	const store = loadThreadStore(storePath);
	const pending = store.pendingPrompt;
	if (!pending) return undefined;
	if (Date.now() - pending.createdAt > maxAgeMs) {
		delete store.pendingPrompt;
		saveThreadStore(store, storePath);
		return undefined;
	}
	if (pending.targetSessionPath !== curNorm) return undefined;
	delete store.pendingPrompt;
	saveThreadStore(store, storePath);
	return pending;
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
					if (
						b.type === "toolCall" &&
						(b.name === "subagent" || b.name === "subagent_resume") &&
						typeof b.id === "string"
					) {
						const args = b.arguments as { worktree?: { branch?: unknown } } | undefined;
						if (typeof args?.worktree?.branch === "string" && args.worktree.branch.trim()) {
							worktreeByCallId.set(b.id, args.worktree.branch.trim());
						}
					}
				}
			} else if (
				msg.role === "toolResult" &&
				(msg.toolName === "subagent" || msg.toolName === "subagent_resume")
			) {
				const details = msg.details as Record<string, unknown> | undefined;
				const rawSessionFile =
					typeof details?.sessionFile === "string" ? details.sessionFile : undefined;
				if (!rawSessionFile) continue;
				const childNorm = normalizeThreadPath(rawSessionFile);
				if (!childNorm) continue;
				const name =
					(typeof details?.name === "string" && details.name.trim()) ||
					basename(childNorm, ".jsonl") ||
					"subagent";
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
			const childNorm = rawSessionFile ? normalizeThreadPath(rawSessionFile) : "";
			const name =
				(typeof details?.name === "string" && details.name.trim()) ||
				(childNorm ? basename(childNorm, ".jsonl") : "");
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

export function extractSubagentLinksFromSessionFile(sessionPath: string): DiscoveredSubagentLink[] {
	return scanSessionFileFast(sessionPath).subagentLinks;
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

function statSessionTimes(filePath: string): { createdMs?: number; modifiedMs?: number } {
	try {
		if (!filePath || !existsSync(filePath)) return {};
		const st = statSync(filePath);
		return {
			createdMs: st.birthtimeMs > 0 ? st.birthtimeMs : st.mtimeMs,
			modifiedMs: st.mtimeMs,
		};
	} catch {
		return {};
	}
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

	// 2. Index discovered subagent links by normalized child session path.
	// When forked child sessions contain copied subagent entries from an ancestor, prefer the
	// earliest-created parent session (the original launcher) on equal modifiedMs so forks never
	// steal their parent's subagents.
	const sessionCreatedByPath = new Map<string, number>();
	for (const s of options.sessions) {
		const norm = normalizeThreadPath(s.path);
		if (!norm) continue;
		const createdMs = s.created instanceof Date ? s.created.getTime() : Number(s.created) || 0;
		sessionCreatedByPath.set(norm, createdMs);
	}
	const subagentByPath = new Map<string, DiscoveredSubagentLink>();
	for (const link of options.subagentLinks ?? []) {
		const norm = normalizeThreadPath(link.sessionPath);
		if (!norm) continue;
		const parentNorm = normalizeThreadPath(link.parentSessionPath);
		const prev = subagentByPath.get(norm);
		if (!prev) {
			subagentByPath.set(norm, { ...link, sessionPath: norm, parentSessionPath: parentNorm });
			continue;
		}
		if (link.modifiedMs > prev.modifiedMs) {
			subagentByPath.set(norm, { ...link, sessionPath: norm, parentSessionPath: parentNorm });
			continue;
		}
		if (link.modifiedMs === prev.modifiedMs && parentNorm && parentNorm !== prev.parentSessionPath) {
			const candCreated = sessionCreatedByPath.get(parentNorm) ?? Number.POSITIVE_INFINITY;
			const prevCreated = sessionCreatedByPath.get(prev.parentSessionPath) ?? Number.POSITIVE_INFINITY;
			if (candCreated < prevCreated) {
				subagentByPath.set(norm, { ...link, sessionPath: norm, parentSessionPath: parentNorm });
			}
		}
	}

	// 2b. Index persisted metadata & resolved maps by normalized path so POSIX/Windows/case variants always match
	const metadataByPath = new Map<string, ThreadMetadataRecord>();
	for (const [rawKey, rec] of Object.entries(persisted.metadata ?? {})) {
		const normKey = normalizeThreadPath(rawKey);
		if (normKey) metadataByPath.set(normKey, rec);
	}
	const resolvedByPath = new Map<string, ResolvedThreadRecord>();
	for (const [rawKey, rec] of Object.entries(persisted.resolved ?? {})) {
		const normKey = normalizeThreadPath(rawKey);
		if (normKey) resolvedByPath.set(normKey, rec);
	}

	// 3. Build records from Pi SessionInfo list
	const byPath = new Map<string, RawThreadRecord>();
	for (const s of options.sessions) {
		const norm = normalizeThreadPath(s.path);
		if (!norm) continue;
		const meta = metadataByPath.get(norm);
		const resRec = resolvedByPath.get(norm);
		const sub = subagentByPath.get(norm);
		const livePane = paneBySession.get(norm);
		const isCurrent =
			(Boolean(currentPath) && norm === currentPath) ||
			(!currentPath && Boolean(currentId) && s.id === currentId);

		const parentNorm = normalizeThreadPath(
			sub?.parentSessionPath ?? meta?.parentSessionPath ?? s.parentSessionPath ?? resRec?.parentSessionPath,
		);
		const kind: ThreadKind = sub
			? "subagent"
			: meta?.kind
				? meta.kind
				: resRec?.kind
					? resRec.kind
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
			modifiedMs: Math.max(
				s.modified instanceof Date ? s.modified.getTime() : Number(s.modified) || Date.now(),
				sub?.modifiedMs ?? 0,
			),
			sourceCheckpointId: meta?.sourceCheckpointId,
			summary: sub?.summary ?? resRec?.summary,
		});
	}

	// 4. Include discovered subagent links whose .jsonl wasn't in SessionManager.list (e.g. just spawned or in worktree)
	for (const [childNorm, sub] of subagentByPath.entries()) {
		if (byPath.has(childNorm)) continue;
		const meta = metadataByPath.get(childNorm);
		const resRec = resolvedByPath.get(childNorm);
		const livePane = paneBySession.get(childNorm);
		const fileTimes = statSessionTimes(childNorm);
		const isCurrent = Boolean(currentPath) && childNorm === currentPath;
		const status: ThreadStatus = isCurrent
			? options.currentBlocked
				? "blocked"
				: options.currentStreaming
					? "working"
					: livePane
						? mapHerdrStatus(livePane.agent_status)
						: "idle"
			: livePane
				? mapHerdrStatus(livePane.agent_status)
				: sub.status === "working"
					? "working"
					: sub.status;
		const parentRec = sub.parentSessionPath ? byPath.get(sub.parentSessionPath) : undefined;
		byPath.set(childNorm, {
			sessionPath: childNorm,
			id: childNorm,
			parentSessionPath: sub.parentSessionPath || undefined,
			kind: "subagent",
			name: sub.name || meta?.name || resRec?.name || basename(childNorm, ".jsonl"),
			explicitName: sub.name || meta?.name,
			model: sub.model ?? meta?.model,
			status,
			resolved: isCurrent ? false : Boolean(resRec),
			resolvedAt: resRec?.resolvedAt,
			cwd:
				normalizeThreadPath(
					livePane?.cwd ?? sub.worktreePath ?? meta?.worktreePath ?? parentRec?.cwd,
				) || currentCwd,
			worktreeBranch: sub.worktreeBranch ?? meta?.worktreeBranch ?? resRec?.worktreeBranch,
			worktreePath: sub.worktreePath ?? meta?.worktreePath ?? resRec?.worktreePath,
			paneId: livePane?.pane_id,
			tabId: livePane?.tab_id,
			workspaceId: livePane?.workspace_id,
			isCurrent,
			messageCount: 0,
			createdMs: sub.createdMs || fileTimes.createdMs || Date.now(),
			modifiedMs: Math.max(sub.modifiedMs, fileTimes.modifiedMs ?? 0),
			summary: sub.summary ?? resRec?.summary,
		});
	}

	// 5. Include live Herdr panes pointing to a session not in SessionManager.list (e.g. worktree fork in another cwd)
	for (const [norm, livePane] of paneBySession.entries()) {
		if (byPath.has(norm)) continue;
		const meta = metadataByPath.get(norm);
		const resRec = resolvedByPath.get(norm);
		const isCurrent = Boolean(currentPath) && norm === currentPath;
		const parentNorm = normalizeThreadPath(meta?.parentSessionPath ?? resRec?.parentSessionPath);
		const fileTimes = statSessionTimes(norm);
		byPath.set(norm, {
			sessionPath: norm,
			id: norm,
			parentSessionPath: parentNorm || undefined,
			kind: meta?.kind ?? resRec?.kind ?? (parentNorm ? "fork" : "main"),
			name: meta?.name ?? resRec?.name ?? (livePane.terminal_title_stripped || basename(norm, ".jsonl")),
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
			worktreeBranch: meta?.worktreeBranch ?? resRec?.worktreeBranch,
			worktreePath: meta?.worktreePath ?? resRec?.worktreePath,
			paneId: livePane.pane_id,
			tabId: livePane.tab_id,
			workspaceId: livePane.workspace_id,
			isCurrent,
			messageCount: 0,
			createdMs: fileTimes.createdMs ?? Date.now(),
			modifiedMs: fileTimes.modifiedMs ?? Date.now(),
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

	// 7. Build parent -> children adjacency and emit DFS forest strictly sorted by recency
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

	const hasLivePaneCache = new Map<string, boolean>();
	const hasLivePane = (path: string, seen = new Set<string>()): boolean => {
		if (hasLivePaneCache.has(path)) return hasLivePaneCache.get(path)!;
		if (seen.has(path)) return false;
		seen.add(path);
		const rec = byPath.get(path);
		if (!rec) return false;
		if (rec.paneId) {
			hasLivePaneCache.set(path, true);
			return true;
		}
		for (const c of childrenByParent.get(path) ?? []) {
			if (hasLivePane(c.sessionPath, seen)) {
				hasLivePaneCache.set(path, true);
				return true;
			}
		}
		hasLivePaneCache.set(path, false);
		return false;
	};

	const activeRecencyCache = new Map<string, number>();
	const activeRecencyMs = (path: string, seen = new Set<string>()): number => {
		if (activeRecencyCache.has(path)) return activeRecencyCache.get(path)!;
		if (seen.has(path)) return 0;
		seen.add(path);
		const rec = byPath.get(path);
		if (!rec) return 0;
		let best = rec.modifiedMs;
		for (const c of childrenByParent.get(path) ?? []) {
			// Ignore hidden resolved children when ranking an unresolved lineage in Active view
			if (!rec.resolved && c.resolved) continue;
			best = Math.max(best, activeRecencyMs(c.sessionPath, seen));
		}
		activeRecencyCache.set(path, best);
		return best;
	};

	const compareByRecency = (a: RawThreadRecord, b: RawThreadRecord): number => {
		const ra = activeRecencyMs(a.sessionPath);
		const rb = activeRecencyMs(b.sessionPath);
		if (ra !== rb) return rb - ra;
		if (a.modifiedMs !== b.modifiedMs) return b.modifiedMs - a.modifiedMs;
		if (a.createdMs !== b.createdMs) return b.createdMs - a.createdMs;
		return a.name.localeCompare(b.name);
	};

	// Always sort both root lineages and child threads newest-first by recency
	roots.sort(compareByRecency);

	for (const bucket of childrenByParent.values()) {
		bucket.sort(compareByRecency);
	}

	// Keep the current lineage + any live Herdr pane lineages + recent unresolved roots
	const keepRoot = (r: RawThreadRecord): boolean => {
		if (containsCurrent(r.sessionPath)) return true;
		if (hasLivePane(r.sessionPath)) return true;
		const kids = childrenByParent.get(r.sessionPath) ?? [];
		if (kids.some((k) => !k.resolved)) return true;
		return !r.resolved;
	};

	const activeRoots = roots.filter(keepRoot);
	const resolvedRoots = roots.filter((r) => !keepRoot(r));
	// Keep ALL active and resolved roots so users can scroll through every thread across projects
	const orderedRoots = [...activeRoots, ...resolvedRoots];

	// Collect non-worktree project roots first so deleted .herdr/worktrees/<repo> roots match back to their repo
	const knownRoots = new Set<string>();
	const curProjRaw = currentCwd ? resolveProjectRoot(currentCwd) : "";
	if (curProjRaw && !HERDR_WORKTREES_RE.test(curProjRaw)) knownRoots.add(curProjRaw);
	for (const r of orderedRoots) {
		const raw = resolveProjectRoot(r.cwd);
		if (raw && !HERDR_WORKTREES_RE.test(raw)) knownRoots.add(raw);
	}
	const rootProjectByPath = new Map<string, string>();
	for (const r of orderedRoots) {
		const proj = resolveProjectRoot(r.cwd, knownRoots) || currentCwd || r.cwd;
		rootProjectByPath.set(r.sessionPath, proj);
	}
	const projectNames = buildProjectDisplayNames(rootProjectByPath.values());

	const out: ThreadNode[] = [];
	const visited = new Set<string>();

	const visit = (
		rec: RawThreadRecord,
		depth: number,
		ancestorHasMore: boolean[],
		isLast: boolean,
		lineageProjectRoot: string,
		lineageProjectName: string,
	) => {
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
			projectRoot: lineageProjectRoot,
			projectName: lineageProjectName,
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
			visit(
				kids[i]!,
				depth + 1,
				depth > 0 ? [...ancestorHasMore, !isLast] : [],
				childIsLast,
				lineageProjectRoot,
				lineageProjectName,
			);
		}
	};

	for (let i = 0; i < orderedRoots.length; i++) {
		const root = orderedRoots[i]!;
		const projRoot = rootProjectByPath.get(root.sessionPath) || currentCwd || root.cwd;
		const projName = projectNames.get(projRoot) || basename(projRoot) || projRoot || "project";
		visit(root, 0, [], i === orderedRoots.length - 1, projRoot, projName);
	}

	return out;
}

interface FastSessionScanCacheEntry {
	mtimeMs: number;
	size: number;
	info: SessionInfo | null;
	subagentLinks: DiscoveredSubagentLink[];
}

interface SerializedSessionInfo {
	path: string;
	id: string;
	cwd: string;
	name?: string;
	parentSessionPath?: string;
	createdMs: number;
	modifiedMs: number;
	messageCount: number;
	firstMessage: string;
}

interface SerializedSessionIndexEntry {
	mtimeMs: number;
	size: number;
	info: SerializedSessionInfo | null;
	subagentLinks: DiscoveredSubagentLink[];
}

interface DiskSessionIndexFile {
	version: 1;
	entries: Record<string, SerializedSessionIndexEntry>;
}

const fastSessionScanCache = new Map<string, FastSessionScanCacheEntry>();
const loadedDiskIndexDirs = new Set<string>();
const SESSION_INDEX_VERSION = 1;
const CHUNK_SCAN_THRESHOLD_BYTES = 512 * 1024;
const CHUNK_SCAN_BUFFER_BYTES = 256 * 1024;
const MAX_SINGLE_LINE_BYTES = 16 * 1024 * 1024;

const BUF_SESSION_INFO = Buffer.from('"session_info"');
const BUF_TYPE_MSG_1 = Buffer.from('"type":"message"');
const BUF_TYPE_MSG_2 = Buffer.from('"type": "message"');
const BUF_ROLE_USER_1 = Buffer.from('"role":"user"');
const BUF_ROLE_USER_2 = Buffer.from('"role": "user"');
const BUF_SUBAGENT = Buffer.from('"subagent"');
const BUF_SUBAGENT_RESUME = Buffer.from('"subagent_resume"');
const BUF_SUBAGENT_RESULT = Buffer.from('"subagent_result"');

function resolveSessionIndexPath(agentDir: string): string {
	return join(agentDir, ".lazy-cache", "lazypi-session-index-v1.json");
}

function hydrateSessionInfo(s: SerializedSessionInfo): SessionInfo {
	return {
		path: s.path,
		id: s.id,
		cwd: s.cwd,
		name: s.name,
		parentSessionPath: s.parentSessionPath,
		created: new Date(s.createdMs),
		modified: new Date(s.modifiedMs),
		messageCount: s.messageCount,
		firstMessage: s.firstMessage,
		allMessagesText: "",
	};
}

function serializeSessionInfo(info: SessionInfo): SerializedSessionInfo {
	return {
		path: info.path,
		id: info.id,
		cwd: info.cwd,
		...(info.name ? { name: info.name } : {}),
		...(info.parentSessionPath ? { parentSessionPath: info.parentSessionPath } : {}),
		createdMs: info.created instanceof Date ? info.created.getTime() : Number(info.created) || 0,
		modifiedMs: info.modified instanceof Date ? info.modified.getTime() : Number(info.modified) || 0,
		messageCount: info.messageCount,
		firstMessage: info.firstMessage,
	};
}

function ensureDiskSessionIndexLoaded(agentDir: string): void {
	const normAgent = normalizeThreadPath(agentDir);
	if (!normAgent || loadedDiskIndexDirs.has(normAgent)) return;
	loadedDiskIndexDirs.add(normAgent);
	const indexPath = resolveSessionIndexPath(normAgent);
	if (!existsSync(indexPath)) return;
	try {
		const raw = JSON.parse(stripUtf8Bom(readFileSync(indexPath, "utf8"))) as Partial<DiskSessionIndexFile>;
		if (raw?.version !== SESSION_INDEX_VERSION || !raw.entries || typeof raw.entries !== "object") {
			return;
		}
		for (const [rawKey, entry] of Object.entries(raw.entries)) {
			if (!entry || typeof entry.mtimeMs !== "number" || typeof entry.size !== "number") continue;
			const key = normalizeThreadPath(rawKey);
			if (!key || fastSessionScanCache.has(key)) continue;
			fastSessionScanCache.set(key, {
				mtimeMs: entry.mtimeMs,
				size: entry.size,
				info: entry.info ? hydrateSessionInfo(entry.info) : null,
				subagentLinks: Array.isArray(entry.subagentLinks) ? entry.subagentLinks : [],
			});
		}
	} catch {
		// ignore corrupt disk cache — will rebuild cleanly
	}
}

function persistDiskSessionIndex(agentDir: string, activeFiles?: ReadonlySet<string>): void {
	const normAgent = normalizeThreadPath(agentDir);
	if (!normAgent) return;
	const indexPath = resolveSessionIndexPath(normAgent);
	const sessionsPrefix = `${normalizeThreadPath(join(normAgent, "sessions"))}${sep}`;
	const entries: Record<string, SerializedSessionIndexEntry> = {};
	for (const [key, entry] of fastSessionScanCache.entries()) {
		if (activeFiles) {
			if (!activeFiles.has(key)) continue;
		} else if (!key.startsWith(sessionsPrefix)) {
			continue;
		}
		entries[key] = {
			mtimeMs: entry.mtimeMs,
			size: entry.size,
			info: entry.info ? serializeSessionInfo(entry.info) : null,
			subagentLinks: entry.subagentLinks,
		};
	}
	try {
		mkdirSync(dirname(indexPath), { recursive: true });
		const payload: DiskSessionIndexFile = { version: SESSION_INDEX_VERSION, entries };
		const tmpPath = `${indexPath}.${process.pid}.${Date.now()}.tmp`;
		writeFileSync(tmpPath, JSON.stringify(payload), "utf8");
		renameSync(tmpPath, indexPath);
	} catch {
		// ignore write errors (e.g. read-only agentDir)
	}
}

function extractUserTextFromMessage(message: Record<string, unknown>): string {
	const content = message.content;
	if (typeof content === "string") return content.trim();
	if (!Array.isArray(content)) return "";
	const parts: string[] = [];
	for (const block of content) {
		if (!block || typeof block !== "object") continue;
		const b = block as { type?: unknown; text?: unknown };
		if (b.type === "text" && typeof b.text === "string" && b.text.trim()) {
			parts.push(b.text.trim());
		}
	}
	return parts.join(" ").trim();
}

function parseTimestampFromMessageLine(lastMessageLine: string): number {
	if (!lastMessageLine) return NaN;
	try {
		const parsed = JSON.parse(lastMessageLine) as {
			timestamp?: unknown;
			message?: { timestamp?: unknown };
		};
		return typeof parsed.message?.timestamp === "number"
			? parsed.message.timestamp
			: typeof parsed.timestamp === "string"
				? Date.parse(parsed.timestamp)
				: typeof parsed.timestamp === "number"
					? parsed.timestamp
					: NaN;
	} catch {
		return NaN;
	}
}

/**
 * Streams a large `.jsonl` session file in 256KB Buffer chunks so we NEVER allocate a
 * multi-megabyte string and NEVER miss subagent links anywhere in the file.
 * Fast native Buffer.includes() filters out 99% of lines without UTF-8 decoding.
 */
function scanLargeSessionFileChunked(
	norm: string,
	st: ReturnType<typeof statSync>,
): { info: SessionInfo | null; subagentLinks: DiscoveredSubagentLink[] } {
	let header: Record<string, unknown> | null = null;
	let name: string | undefined;
	let firstMessage = "";
	let messageCount = 0;
	let lastMessageLine = "";
	const subagentEntries: Record<string, unknown>[] = [];
	let invalidHeader = false;

	const processLineBuffer = (lineBuf: Buffer) => {
		if (invalidHeader || lineBuf.length === 0) return;
		const trimmedLen = lineBuf[lineBuf.length - 1] === 0x0d ? lineBuf.length - 1 : lineBuf.length;
		if (trimmedLen <= 0) return;
		const slice = trimmedLen === lineBuf.length ? lineBuf : lineBuf.subarray(0, trimmedLen);

		if (!header) {
			try {
				const parsed = JSON.parse(stripUtf8Bom(slice.toString("utf8"))) as Record<string, unknown>;
				if (parsed?.type !== "session") {
					invalidHeader = true;
					return;
				}
				header = parsed;
			} catch {
				invalidHeader = true;
			}
			return;
		}

		let decoded: string | undefined;
		const getStr = () => {
			if (decoded === undefined) decoded = slice.toString("utf8");
			return decoded;
		};

		if (slice.includes(BUF_SESSION_INFO)) {
			try {
				const parsed = JSON.parse(getStr()) as { type?: unknown; name?: unknown };
				if (parsed.type === "session_info") {
					name = typeof parsed.name === "string" && parsed.name.trim() ? parsed.name.trim() : undefined;
				}
			} catch {
				// ignore malformed line
			}
		}

		const isMsg = slice.includes(BUF_TYPE_MSG_1) || slice.includes(BUF_TYPE_MSG_2);
		if (isMsg) {
			messageCount++;
			// Only keep lastMessageLine when reasonably bounded (timestamp is near top of entry anyway)
			if (slice.length <= 512 * 1024) {
				lastMessageLine = getStr();
			} else {
				const headTs = slice.subarray(0, 512).toString("utf8");
				const tsMatch = /"timestamp"\s*:\s*("[^"]+"|\d+)/.exec(headTs);
				if (tsMatch?.[1]) {
					lastMessageLine = `{"timestamp":${tsMatch[1]}}`;
				}
			}
			if (!firstMessage && (slice.includes(BUF_ROLE_USER_1) || slice.includes(BUF_ROLE_USER_2))) {
				try {
					const parsed = JSON.parse(getStr()) as { type?: unknown; message?: Record<string, unknown> };
					if (parsed.type === "message" && parsed.message?.role === "user") {
						const text = extractUserTextFromMessage(parsed.message);
						if (text) firstMessage = text;
					}
				} catch {
					// ignore malformed line
				}
			}
		}

		if (
			slice.includes(BUF_SUBAGENT) ||
			slice.includes(BUF_SUBAGENT_RESULT) ||
			slice.includes(BUF_SUBAGENT_RESUME)
		) {
			try {
				const parsed = JSON.parse(getStr()) as Record<string, unknown>;
				if (parsed && typeof parsed === "object") subagentEntries.push(parsed);
			} catch {
				// ignore malformed line
			}
		}
	};

	const fd = openSync(norm, "r");
	try {
		const chunk = Buffer.allocUnsafe(CHUNK_SCAN_BUFFER_BYTES);
		let carry: Buffer | null = null;
		let skipOversizedLine = false;
		let pos = 0;

		while (pos < st.size && !invalidHeader) {
			const bytesRead = readSync(fd, chunk, 0, CHUNK_SCAN_BUFFER_BYTES, pos);
			if (bytesRead <= 0) break;
			pos += bytesRead;

			let start = 0;
			while (start < bytesRead && !invalidHeader) {
				const nl = chunk.indexOf(0x0a, start);
				if (nl === -1 || nl >= bytesRead) {
					if (!skipOversizedLine) {
						const tail = chunk.subarray(start, bytesRead);
						const nextLen = (carry?.length ?? 0) + tail.length;
						if (nextLen > MAX_SINGLE_LINE_BYTES) {
							carry = null;
							skipOversizedLine = true;
						} else {
							carry = carry ? Buffer.concat([carry, tail]) : Buffer.from(tail);
						}
					}
					break;
				}

				if (skipOversizedLine) {
					skipOversizedLine = false;
					carry = null;
				} else if (carry) {
					const piece = chunk.subarray(start, nl);
					if (carry.length + piece.length <= MAX_SINGLE_LINE_BYTES) {
						processLineBuffer(Buffer.concat([carry, piece]));
					}
					carry = null;
				} else {
					processLineBuffer(chunk.subarray(start, nl));
				}
				start = nl + 1;
			}
		}

		if (carry && !skipOversizedLine && !invalidHeader) {
			processLineBuffer(carry);
		}
	} finally {
		closeSync(fd);
	}

	if (!header || invalidHeader) {
		return { info: null, subagentLinks: [] };
	}

	const headerTime = typeof (header as Record<string, unknown>).timestamp === "string"
		? Date.parse(String((header as Record<string, unknown>).timestamp))
		: NaN;
	let lastActivityMs = Number.isNaN(headerTime) ? st.mtimeMs : headerTime;
	const msgTs = parseTimestampFromMessageLine(lastMessageLine);
	if (Number.isFinite(msgTs) && msgTs > 0) {
		lastActivityMs = Math.max(lastActivityMs, msgTs);
	}

	const h = header as Record<string, unknown>;
	const created = new Date(Number.isNaN(headerTime) ? st.birthtimeMs || st.mtimeMs : headerTime);
	const modified = new Date(Math.max(lastActivityMs, st.mtimeMs));
	const info: SessionInfo = {
		path: norm,
		id: typeof h.id === "string" && h.id ? h.id : basename(norm, ".jsonl"),
		cwd: typeof h.cwd === "string" ? h.cwd : "",
		name,
		parentSessionPath: typeof h.parentSession === "string" ? h.parentSession : undefined,
		created,
		modified,
		messageCount,
		firstMessage: firstMessage || "(no messages)",
		allMessagesText: "",
	};
	const subagentLinks =
		subagentEntries.length > 0 ? extractSubagentLinksFromEntries(norm, subagentEntries) : [];
	return { info, subagentLinks };
}

function scanSessionFileFast(filePath: string): {
	info: SessionInfo | null;
	subagentLinks: DiscoveredSubagentLink[];
	cacheHit: boolean;
} {
	const norm = normalizeThreadPath(filePath);
	if (!norm) return { info: null, subagentLinks: [], cacheHit: true };
	let st: ReturnType<typeof statSync>;
	try {
		st = statSync(norm);
	} catch {
		fastSessionScanCache.delete(norm);
		return { info: null, subagentLinks: [], cacheHit: false };
	}
	const cached = fastSessionScanCache.get(norm);
	if (cached && cached.mtimeMs === st.mtimeMs && cached.size === st.size) {
		return { info: cached.info, subagentLinks: cached.subagentLinks, cacheHit: true };
	}

	try {
		if (st.size > CHUNK_SCAN_THRESHOLD_BYTES) {
			const scanned = scanLargeSessionFileChunked(norm, st);
			fastSessionScanCache.set(norm, {
				mtimeMs: st.mtimeMs,
				size: st.size,
				info: scanned.info,
				subagentLinks: scanned.subagentLinks,
			});
			return { ...scanned, cacheHit: false };
		}

		const raw = readFileSync(norm, "utf8");
		const lines = raw.split("\n");
		let header: Record<string, unknown> | null = null;
		let name: string | undefined;
		let firstMessage = "";
		let messageCount = 0;
		let lastMessageLine = "";
		const subagentEntries: Record<string, unknown>[] = [];
		const hasSubagent =
			raw.includes('"subagent"') ||
			raw.includes('"subagent_result"') ||
			raw.includes('"subagent_resume"');

		for (let i = 0; i < lines.length; i++) {
			const line = lines[i]!;
			if (!line) continue;
			if (!header) {
				try {
					const parsed = JSON.parse(stripUtf8Bom(line)) as Record<string, unknown>;
					if (parsed?.type !== "session") {
						fastSessionScanCache.set(norm, { mtimeMs: st.mtimeMs, size: st.size, info: null, subagentLinks: [] });
						return { info: null, subagentLinks: [], cacheHit: false };
					}
					header = parsed;
				} catch {
					fastSessionScanCache.set(norm, { mtimeMs: st.mtimeMs, size: st.size, info: null, subagentLinks: [] });
					return { info: null, subagentLinks: [], cacheHit: false };
				}
				continue;
			}

			if (line.includes('"session_info"')) {
				try {
					const parsed = JSON.parse(line) as { type?: unknown; name?: unknown };
					if (parsed.type === "session_info") {
						name = typeof parsed.name === "string" && parsed.name.trim() ? parsed.name.trim() : undefined;
					}
				} catch {
					// ignore malformed line
				}
			}

			const isMessageLine = line.includes('"type":"message"') || line.includes('"type": "message"');
			if (isMessageLine) {
				messageCount++;
				lastMessageLine = line;
				if (!firstMessage && (line.includes('"role":"user"') || line.includes('"role": "user"'))) {
					try {
						const parsed = JSON.parse(line) as { type?: unknown; message?: Record<string, unknown> };
						if (parsed.type === "message" && parsed.message?.role === "user") {
							const text = extractUserTextFromMessage(parsed.message);
							if (text) firstMessage = text;
						}
					} catch {
						// ignore malformed line
					}
				}
			}

			if (
				hasSubagent &&
				(line.includes('"subagent"') ||
					line.includes('"subagent_result"') ||
					line.includes('"subagent_resume"'))
			) {
				try {
					const parsed = JSON.parse(line) as Record<string, unknown>;
					if (parsed && typeof parsed === "object") subagentEntries.push(parsed);
				} catch {
					// ignore malformed line
				}
			}
		}

		if (!header) {
			fastSessionScanCache.set(norm, { mtimeMs: st.mtimeMs, size: st.size, info: null, subagentLinks: [] });
			return { info: null, subagentLinks: [], cacheHit: false };
		}

		const headerTime = typeof header.timestamp === "string" ? Date.parse(header.timestamp) : NaN;
		let lastActivityMs = Number.isNaN(headerTime) ? st.mtimeMs : headerTime;
		const msgTs = parseTimestampFromMessageLine(lastMessageLine);
		if (Number.isFinite(msgTs) && msgTs > 0) {
			lastActivityMs = Math.max(lastActivityMs, msgTs);
		}

		const created = new Date(Number.isNaN(headerTime) ? st.birthtimeMs || st.mtimeMs : headerTime);
		const modified = new Date(Math.max(lastActivityMs, st.mtimeMs));
		const info: SessionInfo = {
			path: norm,
			id: typeof header.id === "string" && header.id ? header.id : basename(norm, ".jsonl"),
			cwd: typeof header.cwd === "string" ? header.cwd : "",
			name,
			parentSessionPath: typeof header.parentSession === "string" ? header.parentSession : undefined,
			created,
			modified,
			messageCount,
			firstMessage: firstMessage || "(no messages)",
			allMessagesText: "",
		};
		const subagentLinks =
			subagentEntries.length > 0 ? extractSubagentLinksFromEntries(norm, subagentEntries) : [];

		fastSessionScanCache.set(norm, { mtimeMs: st.mtimeMs, size: st.size, info, subagentLinks });
		return { info, subagentLinks, cacheHit: false };
	} catch {
		return { info: null, subagentLinks: [], cacheHit: false };
	}
}

async function scanSessionsFromDirsAsync(
	dirs: readonly string[],
	agentDir?: string,
	pruneMissing = false,
): Promise<{
	sessions: SessionInfo[];
	subagentLinks: DiscoveredSubagentLink[];
}> {
	if (agentDir) {
		ensureDiskSessionIndexLoaded(agentDir);
	}
	const sessions: SessionInfo[] = [];
	const subagentLinks: DiscoveredSubagentLink[] = [];
	const seenFiles = new Set<string>();
	let dirty = false;
	let batchStart = Date.now();

	for (const dir of dirs) {
		if (!dir || !existsSync(dir)) continue;
		let files: string[];
		try {
			files = readdirSync(dir);
		} catch {
			continue;
		}
		for (const file of files) {
			if (!file.endsWith(".jsonl")) continue;
			const full = normalizeThreadPath(join(dir, file));
			if (!full || seenFiles.has(full)) continue;
			seenFiles.add(full);
			const scanned = scanSessionFileFast(full);
			if (!scanned.cacheHit) {
				dirty = true;
				// Yield periodically during cold scans so the TUI stays 100% responsive
				if (Date.now() - batchStart >= 12) {
					await new Promise<void>((resolveYield) => setImmediate(resolveYield));
					batchStart = Date.now();
				}
			}
			if (scanned.info) sessions.push(scanned.info);
			if (scanned.subagentLinks.length > 0) subagentLinks.push(...scanned.subagentLinks);
		}
	}

	if (agentDir && dirty) {
		persistDiskSessionIndex(agentDir, pruneMissing ? seenFiles : undefined);
	}

	return { sessions, subagentLinks };
}

/**
 * Fast stat + disk-index cached session scanner for a single session directory.
 * Shared with `forks.ts` so `refreshForks` avoids redundantly re-parsing `.jsonl` files.
 */
export async function scanSessionsInDir(
	dir: string,
	agentDir = resolveAgentDir(),
): Promise<SessionInfo[]> {
	if (!dir || !existsSync(dir)) return [];
	const { sessions } = await scanSessionsFromDirsAsync([dir], agentDir, false);
	return sessions;
}

/**
 * Discovers the unified cross-project Thread Tree by combining:
 * - Fast stat-cached + disk-indexed scanning across ALL Pi project session directories (under `<agentDir>/sessions/`)
 * - Current workspace session dir (including custom `--session-dir` overrides)
 * - Subagent links parsed from full session files (chunked for >512KB files) & live Herdr panes
 * - Live Herdr snapshot (if inside Herdr)
 * - Persisted resolve/metadata store
 */
export async function listWorkspaceThreadTree(options: {
	cwd: string;
	sessionDir?: string;
	includeAllProjects?: boolean;
	agentDir?: string;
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
	const resolvedAgentDir = options.agentDir ?? resolveAgentDir();
	const sessionsRoot = normalizeThreadPath(join(resolvedAgentDir, "sessions"));
	const normSessionDir = options.sessionDir ? normalizeThreadPath(options.sessionDir) : "";
	const sessionsRootWithSep = sessionsRoot
		? sessionsRoot.endsWith(sep)
			? sessionsRoot
			: `${sessionsRoot}${sep}`
		: "";
	const isCustomSessionDir = Boolean(
		normSessionDir &&
			sessionsRoot &&
			normSessionDir !== sessionsRoot &&
			!normSessionDir.startsWith(sessionsRootWithSep) &&
			!normSessionDir.startsWith(`${sessionsRoot}/`),
	);
	const includeAllProjects = options.includeAllProjects ?? !isCustomSessionDir;

	const sessionsByPath = new Map<string, SessionInfo>();
	const subagentLinks: DiscoveredSubagentLink[] = [];
	const scannedParents = new Set<string>();

	if (includeAllProjects) {
		const dirsToScan: string[] = [];
		if (sessionsRoot && existsSync(sessionsRoot)) {
			try {
				for (const entry of readdirSync(sessionsRoot, { withFileTypes: true })) {
					if (entry.isDirectory() || entry.isSymbolicLink()) {
						dirsToScan.push(join(sessionsRoot, entry.name));
					}
				}
			} catch {
				// ignore unreadable sessions root
			}
		}
		if (normSessionDir && !dirsToScan.includes(normSessionDir)) {
			dirsToScan.push(normSessionDir);
		}
		const scanned = await scanSessionsFromDirsAsync(dirsToScan, resolvedAgentDir, true);
		for (const s of scanned.sessions) {
			const norm = normalizeThreadPath(s.path);
			if (norm) {
				sessionsByPath.set(norm, s);
				scannedParents.add(norm);
			}
		}
		subagentLinks.push(...scanned.subagentLinks);
	} else {
		let localSessions: SessionInfo[] = [];
		if (normSessionDir && existsSync(normSessionDir)) {
			const scanned = await scanSessionsFromDirsAsync([normSessionDir], resolvedAgentDir, false);
			localSessions = scanned.sessions;
			subagentLinks.push(...scanned.subagentLinks);
			for (const s of scanned.sessions) {
				const norm = normalizeThreadPath(s.path);
				if (norm) scannedParents.add(norm);
			}
		} else {
			try {
				localSessions = await SessionManager.list(options.cwd, options.sessionDir);
			} catch {
				localSessions = [];
			}
		}
		for (const s of localSessions) {
			const norm = normalizeThreadPath(s.path);
			if (norm) sessionsByPath.set(norm, s);
		}
	}

	const currentNorm = normalizeThreadPath(options.currentSessionFile);
	if (currentNorm && options.currentBranchEntries && options.currentBranchEntries.length > 0) {
		scannedParents.add(currentNorm);
		subagentLinks.push(
			...extractSubagentLinksFromEntries(currentNorm, options.currentBranchEntries),
		);
	}

	// Ensure current session file and live Herdr panes are always scanned even if stored outside default dirs
	const extraPaths: string[] = [];
	if (currentNorm) extraPaths.push(currentNorm);
	if (options.herdrSnapshot) {
		for (const pane of options.herdrSnapshot.panes) {
			const p = normalizeThreadPath(pane.agent_session?.value);
			if (p) extraPaths.push(p);
		}
	}
	if (!includeAllProjects) {
		for (const p of sessionsByPath.keys()) {
			extraPaths.push(p);
		}
	}
	for (const p of extraPaths) {
		if (!p) continue;
		if (!sessionsByPath.has(p) && existsSync(p)) {
			const scanned = scanSessionFileFast(p);
			if (scanned.info) sessionsByPath.set(p, scanned.info);
			if (!scannedParents.has(p)) {
				scannedParents.add(p);
				subagentLinks.push(...scanned.subagentLinks);
			}
			continue;
		}
		if (!scannedParents.has(p)) {
			scannedParents.add(p);
			subagentLinks.push(...extractSubagentLinksFromSessionFile(p));
		}
	}

	const sessions = Array.from(sessionsByPath.values());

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

/**
 * Creates a brand-new empty Pi session file on disk (flushing the v3 header + session_info name)
 * WITHOUT mutating or replacing the currently running Pi session. Supports both same-dir fresh
 * threads and isolated Git worktree threads.
 */
export function createFreshThreadSession(options: {
	name: string;
	targetCwd: string;
	sessionDir?: string;
	worktreeBranch?: string;
	worktreePath?: string;
	store?: PersistedThreadStore;
	storePath?: string;
}): { ok: boolean; sessionPath?: string; name: string; error?: string } {
	const cleanName = options.name.replace(/[\r\n]+/g, " ").trim() || "New thread";
	try {
		const fresh = SessionManager.create(options.targetCwd, options.sessionDir);
		fresh.appendSessionInfo(cleanName);
		const rawPath = fresh.getSessionFile();
		if (!rawPath) {
			return { ok: false, name: cleanName, error: "Could not allocate new session file path" };
		}
		const header = fresh.getHeader();
		if (!header) {
			return { ok: false, name: cleanName, error: "Could not construct session header" };
		}
		mkdirSync(dirname(rawPath), { recursive: true });
		const lines = [
			JSON.stringify({ ...header, cwd: options.targetCwd }),
			...fresh.getEntries().map((e) => JSON.stringify(e)),
		];
		writeFileSync(rawPath, `${lines.join("\n")}\n`, "utf8");

		const normPath = normalizeThreadPath(rawPath);
		if (options.store) {
			upsertThreadMetadata(
				options.store,
				normPath,
				{
					name: cleanName,
					kind: "main",
					worktreeBranch: options.worktreeBranch,
					worktreePath: options.worktreePath,
				},
				options.storePath,
			);
		}
		return { ok: true, sessionPath: normPath, name: cleanName };
	} catch (err) {
		return {
			ok: false,
			name: cleanName,
			error: err instanceof Error ? err.message : String(err),
		};
	}
}

function statusPriority(status: ThreadStatus): number {
	switch (status) {
		case "blocked":
			return 5;
		case "working":
			return 4;
		case "error":
			return 3;
		case "done":
			return 2;
		case "idle":
			return 1;
		default:
			return 0;
	}
}

export function resolveCurrentProjectRoot(
	nodes: readonly ThreadNode[],
	currentCwd?: string,
): string {
	const cur = nodes.find((n) => n.isCurrent && n.kind !== "project");
	if (cur?.projectRoot) return cur.projectRoot;
	if (cur?.cwd) return resolveProjectRoot(cur.cwd);
	return currentCwd ? resolveProjectRoot(currentCwd) : "";
}

/**
 * Filter and flatten ThreadNodes for Global (project -> thread -> children),
 * Project (current project thread -> children), or History (project -> resolved thread -> children) view.
 */
export function getVisibleThreadNodes(
	nodes: readonly ThreadNode[],
	filter: ThreadFilter,
	collapsedPaths?: ReadonlySet<string>,
	currentCwd?: string,
): ThreadNode[] {
	const normFilter = normalizeThreadFilter(filter);
	const realNodes = nodes.filter((n) => n.kind !== "project");

	if (normFilter === "history") {
		const resolvedNodes = realNodes.filter((n) => n.resolved);
		if (resolvedNodes.length === 0) return [];

		const resolvedByPath = new Map<string, ThreadNode>();
		for (const n of resolvedNodes) {
			resolvedByPath.set(n.sessionPath, n);
		}
		const histChildrenByParent = new Map<string, ThreadNode[]>();
		const histRoots: ThreadNode[] = [];
		for (const n of resolvedNodes) {
			const parentKey = n.parentSessionPath;
			if (parentKey && parentKey !== n.sessionPath && resolvedByPath.has(parentKey)) {
				const bucket = histChildrenByParent.get(parentKey) ?? [];
				bucket.push(n);
				histChildrenByParent.set(parentKey, bucket);
			} else {
				histRoots.push(n);
			}
		}

		const histActivityCache = new Map<string, number>();
		const histActivityMs = (node: ThreadNode, seen = new Set<string>()): number => {
			if (histActivityCache.has(node.sessionPath)) return histActivityCache.get(node.sessionPath)!;
			if (seen.has(node.sessionPath)) return Math.max(node.resolvedAt ?? 0, node.modifiedMs);
			seen.add(node.sessionPath);
			let best = Math.max(node.resolvedAt ?? 0, node.modifiedMs);
			for (const kid of histChildrenByParent.get(node.sessionPath) ?? []) {
				best = Math.max(best, histActivityMs(kid, seen));
			}
			histActivityCache.set(node.sessionPath, best);
			return best;
		};

		const compareHistory = (a: ThreadNode, b: ThreadNode): number =>
			histActivityMs(b) - histActivityMs(a) ||
			Math.max(b.resolvedAt ?? 0, b.modifiedMs) - Math.max(a.resolvedAt ?? 0, a.modifiedMs) ||
			b.modifiedMs - a.modifiedMs ||
			a.name.localeCompare(b.name);

		histRoots.sort(compareHistory);
		for (const kids of histChildrenByParent.values()) {
			kids.sort(compareHistory);
		}

		// Collect non-worktree roots across ALL threads so deleted worktree history still maps back to its project
		const knownRoots = new Set<string>();
		const curProjRaw = currentCwd ? resolveProjectRoot(currentCwd) : "";
		if (curProjRaw && !HERDR_WORKTREES_RE.test(curProjRaw)) knownRoots.add(curProjRaw);
		for (const n of realNodes) {
			const pr = n.projectRoot || resolveProjectRoot(n.cwd);
			if (pr && !HERDR_WORKTREES_RE.test(pr)) knownRoots.add(pr);
		}
		const rootProjectFor = (r: ThreadNode): string =>
			r.projectRoot || resolveProjectRoot(r.cwd, knownRoots) || normalizeThreadPath(r.cwd) || "default";
		const currentProjectRoot = resolveCurrentProjectRoot(realNodes, currentCwd);

		interface HistoryProjectBucket {
			projectRoot: string;
			roots: ThreadNode[];
			allThreads: ThreadNode[];
			hasCurrent: boolean;
			maxActivityMs: number;
			minCreatedMs: number;
			explicitName?: string;
		}

		const collectHistSubtree = (root: ThreadNode, acc: ThreadNode[], seen = new Set<string>()) => {
			if (seen.has(root.sessionPath)) return;
			seen.add(root.sessionPath);
			acc.push(root);
			for (const kid of histChildrenByParent.get(root.sessionPath) ?? []) {
				collectHistSubtree(kid, acc, seen);
			}
		};

		const buckets = new Map<string, HistoryProjectBucket>();
		for (const root of histRoots) {
			const projRoot = rootProjectFor(root);
			let bucket = buckets.get(projRoot);
			if (!bucket) {
				bucket = {
					projectRoot: projRoot,
					roots: [],
					allThreads: [],
					hasCurrent: Boolean(currentProjectRoot && projRoot === currentProjectRoot),
					maxActivityMs: 0,
					minCreatedMs: Number.POSITIVE_INFINITY,
					explicitName: root.projectName,
				};
				buckets.set(projRoot, bucket);
			}
			bucket.roots.push(root);
			const sub: ThreadNode[] = [];
			collectHistSubtree(root, sub);
			for (const item of sub) {
				bucket.allThreads.push(item);
				const actMs = Math.max(item.resolvedAt ?? 0, item.modifiedMs);
				if (actMs > bucket.maxActivityMs) bucket.maxActivityMs = actMs;
				if (item.createdMs < bucket.minCreatedMs) bucket.minCreatedMs = item.createdMs;
			}
		}

		const displayNames = buildProjectDisplayNames(buckets.keys());
		const orderedBuckets = Array.from(buckets.values()).sort((a, b) => {
			if (a.hasCurrent !== b.hasCurrent) return a.hasCurrent ? -1 : 1;
			if (a.maxActivityMs !== b.maxActivityMs) return b.maxActivityMs - a.maxActivityMs;
			const na = displayNames.get(a.projectRoot) ?? a.explicitName ?? a.projectRoot;
			const nb = displayNames.get(b.projectRoot) ?? b.explicitName ?? b.projectRoot;
			return na.localeCompare(nb);
		});

		const histOut: ThreadNode[] = [];
		const histVisited = new Set<string>();
		const visitHist = (node: ThreadNode, depth: number, ancestorHasMore: boolean[], isLast: boolean) => {
			if (histVisited.has(node.sessionPath)) return;
			histVisited.add(node.sessionPath);

			let prefix = "";
			if (depth > 0) {
				for (let i = 0; i < ancestorHasMore.length; i++) {
					prefix += ancestorHasMore[i] ? "│ " : "  ";
				}
				prefix += isLast ? "└─" : "├─";
			}

			const kids = (histChildrenByParent.get(node.sessionPath) ?? []).filter(
				(k) => !histVisited.has(k.sessionPath),
			);
			const hasChildren = kids.length > 0;
			const childCount = kids.length;

			histOut.push({
				...node,
				depth,
				prefix,
				hasChildren,
				childCount,
			});

			if (collapsedPaths?.has(node.sessionPath) && hasChildren) {
				return;
			}
			const nextAncestors = depth > 0 ? [...ancestorHasMore, !isLast] : [];
			for (let i = 0; i < kids.length; i++) {
				visitHist(kids[i]!, depth + 1, nextAncestors, i === kids.length - 1);
			}
		};

		for (const bucket of orderedBuckets) {
			const projName =
				displayNames.get(bucket.projectRoot) ??
				bucket.explicitName ??
				basename(bucket.projectRoot) ??
				bucket.projectRoot;
			const groupKey = `history:project:${bucket.projectRoot}`;
			const projectNode: ThreadNode = {
				id: groupKey,
				sessionPath: groupKey,
				kind: "project",
				name: projName,
				status: "parked",
				resolved: false,
				cwd: bucket.projectRoot,
				projectRoot: bucket.projectRoot,
				projectName: projName,
				isCurrent: false,
				depth: 0,
				prefix: "",
				hasChildren: bucket.allThreads.length > 0,
				childCount: bucket.allThreads.length,
				messageCount: bucket.allThreads.reduce((sum, t) => sum + (t.messageCount || 0), 0),
				createdMs: Number.isFinite(bucket.minCreatedMs) ? bucket.minCreatedMs : bucket.maxActivityMs,
				modifiedMs: bucket.maxActivityMs,
				isSynthetic: true,
			};
			histOut.push(projectNode);

			if (collapsedPaths?.has(groupKey)) continue;

			for (let i = 0; i < bucket.roots.length; i++) {
				visitHist(bucket.roots[i]!, 1, [], i === bucket.roots.length - 1);
			}
		}

		return histOut;
	}

	const allByPath = new Map<string, ThreadNode>();
	for (const n of realNodes) {
		allByPath.set(n.sessionPath, n);
	}
	const activeSet = new Set<string>();
	for (const n of realNodes) {
		if (!n.resolved || n.isCurrent) activeSet.add(n.sessionPath);
	}
	// If the currently open thread is a child/subagent whose parent was previously resolved,
	// keep its ancestor chain visible in Active view so the parent -> child hierarchy never breaks.
	for (const n of realNodes) {
		if (!n.isCurrent) continue;
		let parentKey = n.parentSessionPath;
		const guard = new Set<string>([n.sessionPath]);
		while (parentKey && !guard.has(parentKey)) {
			guard.add(parentKey);
			const parentNode = allByPath.get(parentKey);
			if (!parentNode) break;
			activeSet.add(parentNode.sessionPath);
			parentKey = parentNode.parentSessionPath;
		}
	}
	const activeNodes = realNodes.filter((n) => activeSet.has(n.sessionPath));
	if (activeNodes.length === 0) return [];

	// Build parent -> children map over active real threads
	const activeByPath = new Map<string, ThreadNode>();
	for (const n of activeNodes) {
		activeByPath.set(n.sessionPath, n);
	}
	const childrenByParent = new Map<string, ThreadNode[]>();
	const roots: ThreadNode[] = [];
	for (const n of activeNodes) {
		const parentKey = n.parentSessionPath;
		if (parentKey && parentKey !== n.sessionPath && activeByPath.has(parentKey)) {
			const bucket = childrenByParent.get(parentKey) ?? [];
			bucket.push(n);
			childrenByParent.set(parentKey, bucket);
		} else {
			roots.push(n);
		}
	}

	// Known non-worktree roots for fallback resolution when callers build synthetic ThreadNodes directly
	const knownRoots = new Set<string>();
	for (const r of roots) {
		const pr = r.projectRoot || resolveProjectRoot(r.cwd);
		if (pr && !HERDR_WORKTREES_RE.test(pr)) knownRoots.add(pr);
	}
	const rootProjectFor = (r: ThreadNode): string =>
		r.projectRoot || resolveProjectRoot(r.cwd, knownRoots) || normalizeThreadPath(r.cwd) || "default";

	const currentProjectRoot = resolveCurrentProjectRoot(realNodes, currentCwd);

	const out: ThreadNode[] = [];
	const visited = new Set<string>();
	const visit = (node: ThreadNode, depth: number, ancestorHasMore: boolean[], isLast: boolean) => {
		if (visited.has(node.sessionPath)) return;
		visited.add(node.sessionPath);

		let prefix = "";
		if (depth > 0) {
			for (let i = 0; i < ancestorHasMore.length; i++) {
				prefix += ancestorHasMore[i] ? "│ " : "  ";
			}
			prefix += isLast ? "└─" : "├─";
		}

		const kids = (childrenByParent.get(node.sessionPath) ?? []).filter(
			(k) => !visited.has(k.sessionPath),
		);
		const hasChildren = kids.length > 0;
		const childCount = kids.length;

		if (
			node.depth === depth &&
			node.prefix === prefix &&
			node.hasChildren === hasChildren &&
			node.childCount === childCount
		) {
			out.push(node);
		} else {
			out.push({
				...node,
				depth,
				prefix,
				hasChildren,
				childCount,
			});
		}

		if (collapsedPaths?.has(node.sessionPath) && hasChildren) {
			return;
		}
		const nextAncestors = depth > 0 ? [...ancestorHasMore, !isLast] : [];
		for (let i = 0; i < kids.length; i++) {
			visit(kids[i]!, depth + 1, nextAncestors, i === kids.length - 1);
		}
	};

	if (normFilter === "project") {
		const scopedRoots = currentProjectRoot
			? roots.filter((r) => rootProjectFor(r) === currentProjectRoot)
			: roots;
		for (let i = 0; i < scopedRoots.length; i++) {
			visit(scopedRoots[i]!, 0, [], i === scopedRoots.length - 1);
		}
		return out;
	}

	// Global view: project -> thread -> child threads hierarchy
	interface ProjectBucket {
		projectRoot: string;
		roots: ThreadNode[];
		allThreads: ThreadNode[];
		hasCurrent: boolean;
		maxModifiedMs: number;
		minCreatedMs: number;
		bestStatus: ThreadStatus;
		explicitName?: string;
	}

	const collectSubtree = (root: ThreadNode, acc: ThreadNode[], seen = new Set<string>()) => {
		if (seen.has(root.sessionPath)) return;
		seen.add(root.sessionPath);
		acc.push(root);
		for (const kid of childrenByParent.get(root.sessionPath) ?? []) {
			collectSubtree(kid, acc, seen);
		}
	};

	const buckets = new Map<string, ProjectBucket>();
	for (const root of roots) {
		const projRoot = rootProjectFor(root);
		let bucket = buckets.get(projRoot);
		if (!bucket) {
			bucket = {
				projectRoot: projRoot,
				roots: [],
				allThreads: [],
				hasCurrent: projRoot === currentProjectRoot,
				maxModifiedMs: 0,
				minCreatedMs: Number.POSITIVE_INFINITY,
				bestStatus: "parked",
				explicitName: root.projectName,
			};
			buckets.set(projRoot, bucket);
		}
		bucket.roots.push(root);
		const sub: ThreadNode[] = [];
		collectSubtree(root, sub);
		for (const item of sub) {
			bucket.allThreads.push(item);
			if (item.isCurrent) bucket.hasCurrent = true;
			if (item.modifiedMs > bucket.maxModifiedMs) bucket.maxModifiedMs = item.modifiedMs;
			if (item.createdMs < bucket.minCreatedMs) bucket.minCreatedMs = item.createdMs;
			if (statusPriority(item.status) > statusPriority(bucket.bestStatus)) {
				bucket.bestStatus = item.status;
			}
		}
	}

	const displayNames = buildProjectDisplayNames(buckets.keys());
	const orderedBuckets = Array.from(buckets.values()).sort((a, b) => {
		if (a.hasCurrent !== b.hasCurrent) return a.hasCurrent ? -1 : 1;
		if (a.maxModifiedMs !== b.maxModifiedMs) return b.maxModifiedMs - a.maxModifiedMs;
		const na = displayNames.get(a.projectRoot) ?? a.explicitName ?? a.projectRoot;
		const nb = displayNames.get(b.projectRoot) ?? b.explicitName ?? b.projectRoot;
		return na.localeCompare(nb);
	});

	for (const bucket of orderedBuckets) {
		const projName =
			displayNames.get(bucket.projectRoot) ??
			bucket.explicitName ??
			basename(bucket.projectRoot) ??
			bucket.projectRoot;
		const groupKey = `project:${bucket.projectRoot}`;
		const projectNode: ThreadNode = {
			id: groupKey,
			sessionPath: groupKey,
			kind: "project",
			name: projName,
			status: bucket.bestStatus,
			resolved: false,
			cwd: bucket.projectRoot,
			projectRoot: bucket.projectRoot,
			projectName: projName,
			isCurrent: false,
			depth: 0,
			prefix: "",
			hasChildren: bucket.allThreads.length > 0,
			childCount: bucket.allThreads.length,
			messageCount: bucket.allThreads.reduce((sum, t) => sum + (t.messageCount || 0), 0),
			createdMs: Number.isFinite(bucket.minCreatedMs) ? bucket.minCreatedMs : bucket.maxModifiedMs,
			modifiedMs: bucket.maxModifiedMs,
			isSynthetic: true,
		};
		out.push(projectNode);

		if (collapsedPaths?.has(groupKey)) continue;

		for (let i = 0; i < bucket.roots.length; i++) {
			visit(bucket.roots[i]!, 1, [], i === bucket.roots.length - 1);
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
	const threads = visibleNodes.filter((n) => n.kind !== "project");
	if (threads.length === 0) return undefined;
	const norm = normalizeThreadPath(currentSessionPath);
	let idx = norm
		? threads.findIndex((n) => n.sessionPath === norm)
		: threads.findIndex((n) => n.isCurrent);
	if (idx < 0) idx = threads.findIndex((n) => n.isCurrent);
	if (idx < 0) idx = 0;
	const nextIdx = (idx + delta + threads.length) % threads.length;
	return threads[nextIdx];
}

/** Style B: gp -> jump to parent thread of the current thread. */
export function findParentThread(
	allNodes: readonly ThreadNode[],
	currentSessionPath: string | undefined,
): ThreadNode | undefined {
	const real = allNodes.filter((n) => n.kind !== "project");
	const norm = normalizeThreadPath(currentSessionPath);
	const current =
		(norm ? real.find((n) => n.sessionPath === norm) : undefined) ??
		real.find((n) => n.isCurrent);
	if (!current?.parentSessionPath) return undefined;
	return real.find((n) => n.sessionPath === current.parentSessionPath);
}

/** Style B: ga -> jump to next thread needing attention (blocked first, then done/error). */
export function findAttentionThread(
	allNodes: readonly ThreadNode[],
	currentSessionPath: string | undefined,
): ThreadNode | undefined {
	const norm = normalizeThreadPath(currentSessionPath);
	const active = allNodes.filter(
		(n) => n.kind !== "project" && !n.resolved && !n.isCurrent && (!norm || n.sessionPath !== norm),
	);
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
	const real = allNodes.filter((n) => n.kind !== "project");
	// Collect entire descendant set under parentSessionPath
	const descendants = new Set<string>();
	let grew = true;
	while (grew) {
		grew = false;
		for (const n of real) {
			if (descendants.has(n.sessionPath)) continue;
			if (n.parentSessionPath === norm || (n.parentSessionPath && descendants.has(n.parentSessionPath))) {
				descendants.add(n.sessionPath);
				grew = true;
			}
		}
	}
	return real.filter(
		(n) =>
			descendants.has(n.sessionPath) &&
			!n.resolved &&
			!n.isCurrent &&
			n.status !== "working" &&
			n.status !== "blocked",
	);
}

export interface SubagentRuntimeInfo {
	isSubagent: boolean;
	subagentId?: string;
	depth: number;
}

/**
 * Detects whether this Pi process was spawned as a delegated subagent child
 * (pi-herdr-agents exports PI_SUBAGENT_ID and PI_SUBAGENT_DEPTH > 0).
 */
export function detectSubagentContext(env: NodeJS.ProcessEnv = process.env): SubagentRuntimeInfo {
	const subagentId = env.PI_SUBAGENT_ID?.trim() || undefined;
	const rawDepth = env.PI_SUBAGENT_DEPTH?.trim();
	const depth = rawDepth !== undefined && /^\d+$/.test(rawDepth) ? Number.parseInt(rawDepth, 10) : 0;
	return {
		isSubagent: Boolean(subagentId) || depth > 0,
		subagentId,
		depth,
	};
}

export interface SharedThreadsLeaderInfo {
	/** True when this pane owns rendering [1] Threads (solo pane, tab leader, or outside Herdr). */
	isLeader: boolean;
	/** Number of Pi/agent panes sharing this Herdr tab (1 when solo or outside Herdr). */
	siblingPaneCount: number;
	/** Pane ID of the tab leader owning [1] Threads. */
	leaderPaneId?: string;
	/** Herdr tab ID shared by sibling panes. */
	tabId?: string;
	/** Herdr workspace ID containing the tab. */
	workspaceId?: string;
	/** Session path of the tab leader when available. */
	leaderSessionPath?: string;
}

/**
 * Deterministically elects a single [1] Threads tab leader per Herdr tab so split panes
 * share one [1] panel instead of duplicating [1] in every side-by-side pane.
 * Non-Pi shell panes in the same tab are ignored. Non-subagent/shallowest panes always win.
 */
export function resolveSharedThreadsLeader(
	snapshot: HerdrSnapshot | null | undefined,
	currentPaneId: string | undefined,
	allNodes?: readonly ThreadNode[],
): SharedThreadsLeaderInfo {
	const curPane = currentPaneId?.trim();
	if (!snapshot || !curPane) {
		return { isLeader: true, siblingPaneCount: 1 };
	}
	const myPane = snapshot.panes.find((p) => p.pane_id === curPane);
	if (!myPane?.tab_id) {
		return { isLeader: true, siblingPaneCount: 1 };
	}

	const nodeByPaneId = new Map<string, ThreadNode>();
	if (allNodes) {
		for (const n of allNodes) {
			if (n.kind !== "project" && n.paneId && !nodeByPaneId.has(n.paneId)) {
				nodeByPaneId.set(n.paneId, n);
			}
		}
	}

	const isPiPane = (p: HerdrPaneSnapshot): boolean =>
		p.pane_id === curPane ||
		Boolean(p.agent) ||
		Boolean(p.agent_session?.value) ||
		nodeByPaneId.has(p.pane_id);

	const piTabPanes = snapshot.panes
		.map((pane, idx) => ({ pane, idx }))
		.filter(({ pane }) => pane.tab_id === myPane.tab_id && isPiPane(pane));

	if (piTabPanes.length <= 1) {
		const selfNode = nodeByPaneId.get(curPane);
		return {
			isLeader: true,
			siblingPaneCount: 1,
			leaderPaneId: curPane,
			tabId: myPane.tab_id,
			workspaceId: myPane.workspace_id,
			leaderSessionPath: normalizeThreadPath(myPane.agent_session?.value) || selfNode?.sessionPath,
		};
	}

	const kindRank = (paneId: string): number => {
		const kind = nodeByPaneId.get(paneId)?.kind;
		if (kind === "main") return 0;
		if (kind === "fork") return 1;
		if (kind === "subagent") return 3;
		return 2;
	};

	piTabPanes.sort((a, b) => {
		const ra = kindRank(a.pane.pane_id);
		const rb = kindRank(b.pane.pane_id);
		if (ra !== rb) return ra - rb;
		const da = nodeByPaneId.get(a.pane.pane_id)?.depth ?? 0;
		const db = nodeByPaneId.get(b.pane.pane_id)?.depth ?? 0;
		if (da !== db) return da - db;
		return a.idx - b.idx;
	});

	const leader = piTabPanes[0]!.pane;
	const leaderNode = nodeByPaneId.get(leader.pane_id);
	return {
		isLeader: leader.pane_id === curPane,
		siblingPaneCount: piTabPanes.length,
		leaderPaneId: leader.pane_id,
		tabId: myPane.tab_id,
		workspaceId: myPane.workspace_id,
		leaderSessionPath: normalizeThreadPath(leader.agent_session?.value) || leaderNode?.sessionPath,
	};
}

export interface ThreadAttentionCounts {
	active: number;
	projectActive: number;
	working: number;
	blocked: number;
	done: number;
	resolved: number;
	firstBlockedName?: string;
}

export function countThreadAttention(
	nodes: readonly ThreadNode[],
	currentCwd?: string,
): ThreadAttentionCounts {
	let active = 0;
	let projectActive = 0;
	let working = 0;
	let blocked = 0;
	let done = 0;
	let resolved = 0;
	let firstBlockedName: string | undefined;
	const realNodes = nodes.filter((n) => n.kind !== "project");
	const curProjRoot = resolveCurrentProjectRoot(realNodes, currentCwd);
	const activeByPath = new Map<string, ThreadNode>();
	for (const n of realNodes) {
		if (!n.resolved) activeByPath.set(n.sessionPath, n);
	}
	const rootProjectCache = new Map<string, string>();
	const getLineageProject = (n: ThreadNode, seen = new Set<string>()): string => {
		if (rootProjectCache.has(n.sessionPath)) return rootProjectCache.get(n.sessionPath)!;
		if (seen.has(n.sessionPath)) return n.projectRoot || resolveProjectRoot(n.cwd);
		seen.add(n.sessionPath);
		const parent = n.parentSessionPath ? activeByPath.get(n.parentSessionPath) : undefined;
		const res = parent ? getLineageProject(parent, seen) : n.projectRoot || resolveProjectRoot(n.cwd);
		rootProjectCache.set(n.sessionPath, res);
		return res;
	};

	for (const n of realNodes) {
		if (n.resolved) {
			resolved++;
			continue;
		}
		active++;
		if (!curProjRoot || getLineageProject(n) === curProjRoot) {
			projectActive++;
		}
		if (n.status === "working") working++;
		if (n.status === "blocked") {
			blocked++;
			if (!firstBlockedName && !n.isCurrent) firstBlockedName = n.name;
		}
		if (n.status === "done" && !n.isCurrent) done++;
	}
	return { active, projectActive, working, blocked, done, resolved, firstBlockedName };
}

export function slugifyBranchName(raw: string, prefix = "fork"): string {
	const cleaned = raw
		.toLowerCase()
		.replace(/[^a-z0-9_-]+/g, "-")
		.replace(/-+/g, "-")
		.replace(/^-+|-+$/g, "")
		.slice(0, 48);
	const base = cleaned || `session-${Date.now().toString(36).slice(-4)}`;
	const dupPrefix = `${prefix}-`;
	return base.startsWith(dupPrefix)
		? `${prefix}/${base.slice(dupPrefix.length) || "session"}`
		: `${prefix}/${base}`;
}

/** Format an absolute path concisely with `~` when inside the user's home directory. */
export function formatDisplayDir(absPath: string, home = homedir()): string {
	const toSlash = (p: string): string => {
		const normalized = normalizeWslPath(p).replace(/\\/g, "/").replace(/\/+$/, "");
		return normalized || "/";
	};
	const norm = toSlash(absPath);
	const normHome = toSlash(home);
	if (normHome) {
		const same =
			process.platform === "win32"
				? norm.toLowerCase() === normHome.toLowerCase()
				: norm === normHome;
		if (same) return "~";
		const prefix = `${normHome}/`;
		const within =
			process.platform === "win32"
				? norm.toLowerCase().startsWith(prefix.toLowerCase())
				: norm.startsWith(prefix);
		if (within) return `~/${norm.slice(prefix.length)}`;
	}
	return norm;
}

/** Expand `~`, normalize WSL paths, and resolve relative paths against `fallbackCwd`. */
export function resolveBaseDirectory(
	rawInput: string | undefined,
	fallbackCwd: string,
	home = homedir(),
): { ok: boolean; path: string; error?: string } {
	const trimmed = (rawInput ?? "").trim();
	let expanded: string;
	if (!trimmed) {
		expanded = fallbackCwd;
	} else if (trimmed === "~") {
		expanded = home;
	} else if (trimmed.startsWith("~/") || trimmed.startsWith("~\\")) {
		expanded = join(home, trimmed.slice(2));
	} else {
		expanded = normalizeWslPath(trimmed);
	}
	const resolved = resolve(fallbackCwd, expanded);
	try {
		const st = statSync(resolved);
		if (!st.isDirectory()) {
			return { ok: false, path: resolved, error: `Not a directory: ${formatDisplayDir(resolved, home)}` };
		}
		return { ok: true, path: resolved };
	} catch {
		return { ok: false, path: resolved, error: `Directory not found: ${formatDisplayDir(resolved, home)}` };
	}
}

/** List matching subdirectory paths for Tab-completion in the New Thread DIR input. */
export function listDirectoryCompletions(
	rawInput: string,
	fallbackCwd: string,
	home = homedir(),
): string[] {
	const trimmed = rawInput.trim();
	const useTilde = trimmed === "~" || trimmed.startsWith("~/");
	let expanded: string;
	if (!trimmed) {
		expanded = fallbackCwd.endsWith("/") ? fallbackCwd : `${fallbackCwd}/`;
	} else if (trimmed === "~") {
		expanded = `${home}/`;
	} else if (trimmed.startsWith("~/")) {
		expanded = join(home, trimmed.slice(2)) + (trimmed.endsWith("/") ? "/" : "");
	} else {
		expanded = normalizeWslPath(trimmed);
	}

	const abs = resolve(fallbackCwd, expanded) + (expanded.endsWith("/") && expanded !== "/" ? "/" : "");
	const endsWithSlash = abs.endsWith("/");
	const parentDir = endsWithSlash ? abs.replace(/\/+$/, "") || "/" : dirname(abs);
	const prefix = endsWithSlash ? "" : basename(abs);
	const prefixLower = prefix.toLowerCase();
	const includeHidden = prefix.startsWith(".");

	try {
		const entries = readdirSync(parentDir, { withFileTypes: true });
		const matches: string[] = [];
		for (const entry of entries) {
			if (!includeHidden && entry.name.startsWith(".")) continue;
			if (!entry.name.toLowerCase().startsWith(prefixLower)) continue;
			const full = join(parentDir, entry.name);
			let isDir = entry.isDirectory();
			if (!isDir && entry.isSymbolicLink()) {
				try {
					isDir = statSync(full).isDirectory();
				} catch {
					isDir = false;
				}
			}
			if (!isDir) continue;
			matches.push(useTilde ? formatDisplayDir(full, home) : full);
		}
		matches.sort((a, b) => a.localeCompare(b));
		return matches;
	} catch {
		return [];
	}
}

const SKIP_FUZZY_DIR_NAMES = new Set([
	"node_modules",
	".git",
	"dist",
	"build",
	"target",
	".next",
	".nuxt",
	".cache",
	"vendor",
	"__pycache__",
	".venv",
	"venv",
	"coverage",
]);

const WORKSPACE_CONTAINER_NAMES = [
	"Repositories",
	"Projects",
	"projects",
	"Code",
	"code",
	"dev",
	"src",
	"workspace",
	"work",
	"repos",
];

const dirPoolCache = new Map<string, { at: number; dirs: string[] }>();
const DIR_POOL_TTL_MS = 8_000;

function readChildDirs(parentDir: string, includeHidden = false): string[] {
	try {
		const entries = readdirSync(parentDir, { withFileTypes: true });
		const out: string[] = [];
		for (const entry of entries) {
			if (!includeHidden && entry.name.startsWith(".")) continue;
			if (SKIP_FUZZY_DIR_NAMES.has(entry.name)) continue;
			const full = join(parentDir, entry.name);
			let isDir = entry.isDirectory();
			if (!isDir && entry.isSymbolicLink()) {
				try {
					isDir = statSync(full).isDirectory();
				} catch {
					isDir = false;
				}
			}
			if (isDir) out.push(full);
		}
		return out;
	} catch {
		return [];
	}
}

function getFuzzyDirPool(currentCwd: string, home: string): string[] {
	const key = `${currentCwd}::${home}`;
	const cached = dirPoolCache.get(key);
	if (cached && Date.now() - cached.at < DIR_POOL_TTL_MS) {
		return cached.dirs;
	}
	const seen = new Set<string>();
	const add = (p: string | undefined) => {
		if (!p) return;
		const norm = normalizeWslPath(p).replace(/\/+$/, "") || "/";
		seen.add(norm);
	};

	add(currentCwd);
	// Sibling directories of current workspace (e.g. ~/Repositories/*)
	const parentOfCwd = dirname(currentCwd);
	if (parentOfCwd && parentOfCwd !== currentCwd) {
		for (const d of readChildDirs(parentOfCwd, false)) add(d);
	}
	// Direct subdirectories of current workspace
	for (const d of readChildDirs(currentCwd, false)) add(d);
	// Common workspace containers & top-level home dirs
	if (home) {
		add(home);
		for (const dot of [".dotfiles", ".config"]) {
			const dotPath = join(home, dot);
			if (existsSync(dotPath)) add(dotPath);
		}
		for (const d of readChildDirs(home, false)) add(d);
		for (const name of WORKSPACE_CONTAINER_NAMES) {
			const root = join(home, name);
			if (!existsSync(root)) continue;
			add(root);
			for (const d of readChildDirs(root, false)) add(d);
		}
	}

	const dirs = Array.from(seen);
	dirPoolCache.set(key, { at: Date.now(), dirs });
	return dirs;
}

/**
 * Fuzzy-finds directories from the workspace pool + live filesystem path drilling.
 * Supports both bare fuzzy queries (e.g. "lazy", "dot") and path queries (e.g. "~/Repositories/l", "/tmp/").
 */
export function fuzzyFindDirectories(
	rawQuery: string,
	currentCwd: string,
	options?: { extraDirs?: readonly string[]; home?: string; limit?: number },
): string[] {
	const home = options?.home ?? homedir();
	const limit = options?.limit ?? 8;
	const trimmed = rawQuery.trim();
	const curNorm = normalizeWslPath(currentCwd).replace(/\/+$/, "") || "/";
	const curDisplay = formatDisplayDir(curNorm, home);

	const pool = new Set<string>(getFuzzyDirPool(curNorm, home));
	if (options?.extraDirs) {
		for (const d of options.extraDirs) {
			if (!d) continue;
			pool.add(normalizeWslPath(d).replace(/\/+$/, "") || "/");
		}
	}

	// If query looks like a path, also live-scan the parent directory (and itself if it's a dir)
	const looksLikePath =
		trimmed.startsWith("/") ||
		trimmed.startsWith("~") ||
		trimmed.startsWith(".") ||
		trimmed.includes("/");
	if (looksLikePath) {
		let expanded: string;
		if (trimmed === "~") expanded = home;
		else if (trimmed.startsWith("~/")) expanded = join(home, trimmed.slice(2));
		else expanded = normalizeWslPath(trimmed);
		const abs = resolve(curNorm, expanded);
		const endsWithSlash = trimmed.endsWith("/");
		const scanDir = endsWithSlash ? abs : dirname(abs);
		const basePrefix = endsWithSlash ? "" : basename(abs);
		const includeHidden = basePrefix.startsWith(".");
		if (existsSync(scanDir)) {
			pool.add(scanDir.replace(/\/+$/, "") || "/");
			for (const d of readChildDirs(scanDir, includeHidden)) pool.add(d);
		}
		if (!endsWithSlash && existsSync(abs)) {
			try {
				if (statSync(abs).isDirectory()) {
					pool.add(abs.replace(/\/+$/, "") || "/");
					for (const d of readChildDirs(abs, false)) pool.add(d);
				}
			} catch {
				// ignore
			}
		}
	}

	const displayItems = Array.from(pool).map((abs) => ({
		abs,
		display: formatDisplayDir(abs, home),
		base: basename(abs) || abs,
	}));

	// Empty query: show current dir first, then sibling/workspace dirs alphabetically
	if (!trimmed) {
		displayItems.sort((a, b) => {
			if (a.abs === curNorm) return -1;
			if (b.abs === curNorm) return 1;
			const aSibling = dirname(a.abs) === dirname(curNorm);
			const bSibling = dirname(b.abs) === dirname(curNorm);
			if (aSibling !== bSibling) return aSibling ? -1 : 1;
			return a.display.localeCompare(b.display);
		});
		return displayItems.slice(0, limit).map((x) => x.display);
	}

	const qLower = trimmed.toLowerCase();
	const qNormDisplay = looksLikePath
		? formatDisplayDir(
				resolve(
					curNorm,
					trimmed === "~"
						? home
						: trimmed.startsWith("~/")
							? join(home, trimmed.slice(2))
							: normalizeWslPath(trimmed),
				),
				home,
			)
		: trimmed;
	const qNormLower = qNormDisplay.toLowerCase();

	const scored: Array<{ display: string; score: number }> = [];
	for (const item of displayItems) {
		const dispLower = item.display.toLowerCase();
		const baseLower = item.base.toLowerCase();
		const pathHit = fuzzyMatch(trimmed, item.display);
		const normPathHit = qNormDisplay !== trimmed ? fuzzyMatch(qNormDisplay, item.display) : pathHit;
		const baseHit = !looksLikePath ? fuzzyMatch(trimmed, item.base) : { matches: false, score: 0 };
		if (!pathHit.matches && !normPathHit.matches && !baseHit.matches) continue;

		let best = Number.POSITIVE_INFINITY;
		if (pathHit.matches) best = Math.min(best, pathHit.score);
		if (normPathHit.matches) best = Math.min(best, normPathHit.score);
		if (baseHit.matches) best = Math.min(best, baseHit.score - 40);

		// Strong ranking bonuses for exact/prefix/substring matches
		if (dispLower === qLower || dispLower === qNormLower) best -= 200;
		else if (baseLower === qLower) best -= 160;
		else if (baseLower.startsWith(qLower)) best -= 100;
		else if (dispLower.startsWith(qLower) || dispLower.startsWith(qNormLower)) best -= 80;
		else if (baseLower.includes(qLower)) best -= 50;
		if (item.display === curDisplay) best -= 5;

		scored.push({ display: item.display, score: best });
	}

	scored.sort((a, b) => a.score - b.score || a.display.length - b.display.length || a.display.localeCompare(b.display));
	return scored.slice(0, limit).map((x) => x.display);
}
