import { randomBytes } from "node:crypto";
import { closeSync, type Dirent, existsSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, type Stats, statSync, writeFileSync } from "node:fs";
import { mkdir, rename, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, join, resolve, sep } from "node:path";
import { SessionManager, type SessionInfo } from "@earendil-works/pi-coding-agent";
import { fuzzyMatch } from "@earendil-works/pi-tui";
import { LruCache, readJsonFile, writeJsonAtomic } from "./fs-utils.ts";
import type { HerdrPaneSnapshot, HerdrSnapshot } from "./herdr-bridge.ts";
import { resolveAgentDir } from "./persistence.ts";
import { normalizeLineEndings, normalizeWslPath, stripUtf8Bom } from "./terminal.ts";
import { cleanSingleLine } from "./text-utils.ts";
import type { ThreadFilter, ThreadKind, ThreadNode, ThreadStatus } from "./types.ts";

export interface ResolvedThreadRecord {
	resolvedAt: number; name?: string; kind?: ThreadKind; parentSessionPath?: string;
	worktreeBranch?: string; worktreePath?: string; summary?: string;
}
export interface ThreadMetadataRecord {
	name?: string; kind?: ThreadKind; parentSessionPath?: string; sourceCheckpointId?: string;
	worktreeBranch?: string; worktreePath?: string; model?: string;
}
export interface ThreadUiSyncState {
	lastVisitedPath?: string; targetSessionPath?: string; targetPaneId?: string;
	activeFocus?: "session" | "checkpoints" | "extensions" | "output" | "prompt";
	sourceAction?: "activate" | "focus-threads"; threadFilter?: ThreadFilter; collapsedPaths?: string[];
	sidebarWidthRatio?: number; threadsWidthRatio?: number; zenMode?: boolean; handedOffAt: number;
}
export interface PendingThreadPrompt {
	id: string; targetSessionPath: string; text: string; mode: "prompt" | "steer" | "followUp"; createdAt: number;
}
export interface PersistedThreadStore {
	version: 1; resolved: Record<string, ResolvedThreadRecord>; metadata: Record<string, ThreadMetadataRecord>;
	uiSync?: ThreadUiSyncState; pendingPrompt?: PendingThreadPrompt;
}
export interface DiscoveredSubagentLink {
	parentSessionPath: string; sessionPath: string; name: string; model?: string;
	status: "working" | "done" | "error" | "cancelled"; live?: boolean; worktreeBranch?: string; worktreePath?: string;
	createdMs: number; modifiedMs: number; summary?: string;
}

type Obj = Record<string, unknown>;
const isPlainObj = (v: unknown): v is Obj => Boolean(v) && typeof v === "object" && !Array.isArray(v);
const isObj = (v: unknown): v is Obj => Boolean(v) && typeof v === "object";
const trimStr = (v: unknown): string | undefined => (typeof v === "string" && v.trim() ? v.trim() : undefined);
const optNum = (v: unknown): number | undefined => (typeof v === "number" ? v : undefined);
const optBool = (v: unknown): boolean | undefined => (typeof v === "boolean" ? v : undefined);
const normOpt = (p: unknown): string | undefined => (typeof p === "string" && p ? normalizeThreadPath(p) : undefined);
const toMs = (d: Date | number): number => (d instanceof Date ? d.getTime() : Number(d) || 0);
const parseAnyTs = (raw: unknown): number =>
	typeof raw === "number" && Number.isFinite(raw) ? raw : typeof raw === "string" && !Number.isNaN(Date.parse(raw)) ? Date.parse(raw) : Date.now();
const trimSlashes = (p: string): string => normalizeWslPath(p).replace(/\/+$/, "") || "/";
const expandTilde = (raw: string, home: string): string =>
	raw === "~" ? home : raw.startsWith("~/") || raw.startsWith("~\\") ? join(home, raw.slice(2)) : normalizeWslPath(raw);
const treePrefix = (depth: number, anc: boolean[], isLast: boolean): string =>
	depth > 0 ? anc.map((m) => (m ? "│ " : "  ")).join("") + (isLast ? "└─" : "├─") : "";
const safeStat = (p: string): Stats | null => { try { return statSync(p); } catch { return null; } };
const isDirEntry = (parentDir: string, entry: Dirent): boolean =>
	entry.isDirectory() || (entry.isSymbolicLink() && Boolean(safeStat(join(parentDir, entry.name))?.isDirectory()));
const modelFromDetails = (details: Obj | undefined): string | undefined =>
	typeof details?.model === "string"
		? details.model
		: typeof (details?.runtimePlan as { model?: unknown } | undefined)?.model === "string"
			? String((details!.runtimePlan as { model: string }).model)
			: undefined;

export function normalizeThreadPath(p: string | undefined): string {
	if (!p) return "";
	if (p.startsWith("pending-subagent:") || p.startsWith("synthetic:")) return p;
	const wsl = normalizeWslPath(p);
	try {
		const resolved = resolve(wsl);
		return process.platform === "win32" && /^[a-z]:[\\/]/.test(resolved) ? resolved[0]!.toUpperCase() + resolved.slice(1) : resolved;
	} catch {
		return wsl;
	}
}

export const normalizeThreadFilter = (raw: unknown): ThreadFilter =>
	raw === "project" || raw === "history" || raw === "global" ? raw : "global";

export function normalizeCollapseKey(p: string | undefined): string {
	if (!p) return "";
	for (const prefix of ["history:project:", "project:"]) {
		if (p.startsWith(prefix)) {
			const root = normalizeThreadPath(p.slice(prefix.length));
			return root ? `${prefix}${root}` : "";
		}
	}
	return normalizeThreadPath(p);
}

const projectRootCache = new Map<string, string>();
const HERDR_WORKTREES_RE = /[\\/]\.herdr(?:-worktrees|[\\/]worktrees)[\\/]/;
const HERDR_WT_GROUP_RE = /^(.*[\\/]\.herdr(?:-worktrees|[\\/]worktrees)[\\/]([^\\/]+))(?:[\\/].*)?$/;

export function resolveProjectRoot(cwd: string | undefined, knownRoots?: ReadonlySet<string>): string {
	const norm = normalizeThreadPath(cwd);
	if (!norm) return "";
	const wtMatch = /[\\/]\.worktrees[\\/]/.exec(norm);
	if (wtMatch && wtMatch.index > 0) return norm.slice(0, wtMatch.index);

	const cached = projectRootCache.get(norm);
	if (cached !== undefined) {
		if (cached !== norm) return cached;
	} else {
		let resolvedRoot = norm;
		try {
			const dotGit = join(norm, ".git");
			if (existsSync(dotGit) && statSync(dotGit).isFile()) {
				const match = /^gitdir:\s*(.+)$/m.exec(readFileSync(dotGit, "utf8"));
				if (match?.[1]) {
					const gitDir = resolve(norm, match[1].trim());
					const wtGitMatch = /[\\/]\.git[\\/]worktrees[\\/]/.exec(gitDir);
					if (wtGitMatch && wtGitMatch.index > 0) resolvedRoot = normalizeThreadPath(gitDir.slice(0, wtGitMatch.index));
				}
			}
		} catch {}
		projectRootCache.set(norm, resolvedRoot);
		if (resolvedRoot !== norm) return resolvedRoot;
	}

	const herdrMatch = HERDR_WT_GROUP_RE.exec(norm);
	if (herdrMatch) {
		const repoName = herdrMatch[2]!;
		if (knownRoots) {
			for (const candidate of knownRoots) {
				if (!HERDR_WORKTREES_RE.test(candidate) && basename(candidate) === repoName) return candidate;
			}
		}
		return herdrMatch[1]!;
	}
	return norm;
}

const pushTo = <K, V>(map: Map<K, V[]>, key: K, val: V): void => {
	const b = map.get(key);
	if (b) b.push(val);
	else map.set(key, [val]);
};

export function buildProjectDisplayNames(projectRoots: Iterable<string>, home = homedir()): Map<string, string> {
	const normHome = normalizeThreadPath(home);
	const byBase = new Map<string, string[]>();
	for (const root of new Set(Array.from(projectRoots).filter(Boolean))) {
		const hm = /[\\/]\.herdr(?:-worktrees|[\\/]worktrees)[\\/]([^\\/]+)$/.exec(root);
		const base = normHome && root === normHome ? "~" : hm?.[1] || basename(root) || root;
		pushTo(byBase, base, root);
	}
	const out = new Map<string, string>();
	for (const [base, roots] of byBase) {
		if (roots.length === 1) { out.set(roots[0]!, base); continue; }
		const byParent = new Map<string, string[]>();
		for (const root of roots) {
			const parentName = basename(dirname(root));
			pushTo(byParent, parentName ? `${parentName}/${base}` : formatDisplayDir(root, home), root);
		}
		for (const [lbl, list] of byParent) {
			for (const root of list) out.set(root, list.length === 1 ? lbl : formatDisplayDir(root, home));
		}
	}
	return out;
}

export const resolveThreadsStorePath = (agentDir = resolveAgentDir()): string => join(agentDir, "lazypi-threads.json");
export const emptyThreadStore = (): PersistedThreadStore => ({ version: 1, resolved: {}, metadata: {} });

export function loadThreadStore(storePath = resolveThreadsStorePath()): PersistedThreadStore {
	const raw = readJsonFile<Partial<PersistedThreadStore> | null>(storePath, null);
	if (!raw || typeof raw !== "object") return emptyThreadStore();
	try {
		const rs = isObj(raw.uiSync) ? (raw.uiSync as Partial<ThreadUiSyncState>) : undefined;
		const uiSync: ThreadUiSyncState | undefined = rs && typeof rs.handedOffAt === "number" ? {
			lastVisitedPath: normOpt(rs.lastVisitedPath), targetSessionPath: normOpt(rs.targetSessionPath), targetPaneId: trimStr(rs.targetPaneId),
			activeFocus: rs.activeFocus, sourceAction: rs.sourceAction === "activate" || rs.sourceAction === "focus-threads" ? rs.sourceAction : undefined,
			threadFilter: normalizeThreadFilter(rs.threadFilter),
			collapsedPaths: Array.isArray(rs.collapsedPaths) ? rs.collapsedPaths.map((p) => normalizeCollapseKey(String(p))).filter(Boolean) : undefined,
			sidebarWidthRatio: optNum(rs.sidebarWidthRatio), threadsWidthRatio: optNum(rs.threadsWidthRatio), zenMode: optBool(rs.zenMode), handedOffAt: rs.handedOffAt,
		} : undefined;
		const rp = isObj(raw.pendingPrompt) ? (raw.pendingPrompt as Partial<PendingThreadPrompt>) : undefined;
		const pendingPrompt: PendingThreadPrompt | undefined =
			rp && typeof rp.id === "string" && typeof rp.targetSessionPath === "string" && typeof rp.text === "string" && typeof rp.createdAt === "number"
				? { id: rp.id, targetSessionPath: normalizeThreadPath(rp.targetSessionPath), text: rp.text, mode: rp.mode === "steer" || rp.mode === "followUp" ? rp.mode : "prompt", createdAt: rp.createdAt }
				: undefined;
		return { version: 1, resolved: isPlainObj(raw.resolved) ? { ...raw.resolved } : {}, metadata: isPlainObj(raw.metadata) ? { ...raw.metadata } : {}, ...(uiSync ? { uiSync } : {}), ...(pendingPrompt ? { pendingPrompt } : {}) };
	} catch { return emptyThreadStore(); }
}

export function saveThreadStore(store: PersistedThreadStore, storePath = resolveThreadsStorePath()): void {
	writeJsonAtomic(storePath, store);
}

export function markThreadResolved(
	store: PersistedThreadStore,
	sessionPath: string,
	info: Omit<ResolvedThreadRecord, "resolvedAt"> = {},
	storePath?: string,
): PersistedThreadStore {
	const key = normalizeThreadPath(sessionPath);
	if (!key) return store;
	store.resolved[key] = { ...info, parentSessionPath: normOpt(info.parentSessionPath), resolvedAt: Date.now() };
	if (storePath) saveThreadStore(store, storePath);
	return store;
}

export function markThreadUnresolved(store: PersistedThreadStore, sessionPath: string, storePath?: string): PersistedThreadStore {
	const key = normalizeThreadPath(sessionPath);
	if (!key) return store;
	delete store.resolved[key];
	if (storePath) saveThreadStore(store, storePath);
	return store;
}

export function writeThreadUiSync(store: PersistedThreadStore, sync: ThreadUiSyncState, storePath = resolveThreadsStorePath()): void {
	store.uiSync = {
		...sync,
		lastVisitedPath: normOpt(sync.lastVisitedPath),
		targetSessionPath: normOpt(sync.targetSessionPath),
		targetPaneId: trimStr(sync.targetPaneId),
		threadFilter: sync.threadFilter ? normalizeThreadFilter(sync.threadFilter) : undefined,
		collapsedPaths: sync.collapsedPaths?.map((p) => normalizeCollapseKey(p)).filter(Boolean),
	};
	saveThreadStore(store, storePath);
}

export const readThreadUiSync = (storePath = resolveThreadsStorePath()): ThreadUiSyncState | undefined =>
	loadThreadStore(storePath).uiSync;

export function writePendingThreadPrompt(store: PersistedThreadStore, prompt: PendingThreadPrompt, storePath = resolveThreadsStorePath()): void {
	store.pendingPrompt = { ...prompt, targetSessionPath: normalizeThreadPath(prompt.targetSessionPath) };
	saveThreadStore(store, storePath);
}

export function consumePendingThreadPrompt(currentSessionPath: string | undefined, storePath = resolveThreadsStorePath(), maxAgeMs = 25_000): PendingThreadPrompt | undefined {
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

export function upsertThreadMetadata(store: PersistedThreadStore, sessionPath: string, patch: ThreadMetadataRecord, storePath?: string): PersistedThreadStore {
	const key = normalizeThreadPath(sessionPath);
	if (!key) return store;
	store.metadata[key] = { ...store.metadata[key], ...patch, parentSessionPath: normOpt(patch.parentSessionPath) ?? store.metadata[key]?.parentSessionPath };
	if (storePath) saveThreadStore(store, storePath);
	return store;
}

const isSubagentTool = (name: unknown): boolean => name === "subagent" || name === "subagent_resume";

export function extractSubagentLinksFromEntries(parentSessionPath: string, entries: readonly Obj[]): DiscoveredSubagentLink[] {
	const parentNorm = normalizeThreadPath(parentSessionPath);
	if (!parentNorm) return [];
	const worktreeByCallId = new Map<string, string>();
	const byChildPath = new Map<string, DiscoveredSubagentLink>();
	const byName = new Map<string, DiscoveredSubagentLink>();

	for (const entry of entries) {
		const ts = parseAnyTs(entry.timestamp);
		if (entry.type === "message" && isObj(entry.message)) {
			const msg = entry.message;
			if (msg.role === "assistant" && Array.isArray(msg.content)) {
				for (const block of msg.content) {
					if (!isObj(block) || block.type !== "toolCall" || !isSubagentTool(block.name) || typeof block.id !== "string") continue;
					const branch = trimStr((block.arguments as { worktree?: { branch?: unknown } } | undefined)?.worktree?.branch);
					if (branch) worktreeByCallId.set(block.id, branch);
				}
			} else if (msg.role === "toolResult" && isSubagentTool(msg.toolName)) {
				const details = isObj(msg.details) ? msg.details : undefined;
				const childNorm = normOpt(details?.sessionFile);
				if (!childNorm) continue;
				const name = trimStr(details?.name) || basename(childNorm, ".jsonl") || "subagent";
				const callId = typeof msg.toolCallId === "string" ? msg.toolCallId : "";
				const wt = isObj(details?.worktree) ? details.worktree : undefined;
				const worktreeBranch = worktreeByCallId.get(callId) ?? (typeof wt?.branch === "string" ? wt.branch : undefined);
				const worktreePath = normOpt(details?.worktreePath) ?? normOpt(wt?.path);
				const isErr = msg.isError === true || Boolean(details?.error);
				const initialStatus: DiscoveredSubagentLink["status"] = isErr ? "error" : typeof details?.exitCode === "number" ? (details.exitCode === 0 ? "done" : "error") : "working";
				const existing = byChildPath.get(childNorm);
				const link: DiscoveredSubagentLink = {
					parentSessionPath: parentNorm,
					sessionPath: childNorm,
					name,
					model: modelFromDetails(details) ?? existing?.model,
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
			const details = isObj(entry.details) ? entry.details : undefined;
			const childNorm = normOpt(details?.sessionFile) ?? "";
			const name = trimStr(details?.name) || (childNorm ? basename(childNorm, ".jsonl") : "");
			const target = (childNorm ? byChildPath.get(childNorm) : undefined) ?? (name ? byName.get(name) : undefined);
			const errText = typeof details?.error === "string" ? details.error : "";
			const exitCode = typeof details?.exitCode === "number" ? details.exitCode : 0;
			const nextStatus: DiscoveredSubagentLink["status"] =
				errText === "cancelled" || /was cancelled/i.test(String(entry.content ?? "")) ? "cancelled" : errText || exitCode !== 0 ? "error" : "done";
			const model = modelFromDetails(details);
			if (target) {
				target.status = nextStatus;
				target.modifiedMs = Math.max(target.modifiedMs, ts);
				if (model && !target.model) target.model = model;
			} else if (childNorm && name) {
				const link: DiscoveredSubagentLink = { parentSessionPath: parentNorm, sessionPath: childNorm, name, model, status: nextStatus, createdMs: ts, modifiedMs: ts };
				byChildPath.set(childNorm, link);
				byName.set(name, link);
			}
		}
	}
	return Array.from(byChildPath.values());
}

export const extractSubagentLinksFromSessionFile = (sessionPath: string): DiscoveredSubagentLink[] =>
	scanSessionFileFast(sessionPath).subagentLinks;

const artifactScriptCache = new LruCache<string, { mtimeMs: number; size: number; parsed: { name?: string; sessionPath: string; childId?: string; createdMs: number; worktreePath?: string; model?: string } | null }>(1024);
const subagentActivityCache = new LruCache<string, { mtimeMs: number; size: number; data: Record<string, unknown> | null }>(512);

function readSubagentActivityCached(actPath: string): Record<string, unknown> | null {
	const st = safeStat(actPath);
	if (!st) {
		subagentActivityCache.delete(actPath);
		return null;
	}
	const cached = subagentActivityCache.get(actPath);
	if (cached && cached.mtimeMs === st.mtimeMs && cached.size === st.size) return cached.data;
	const raw = readJsonFile<Record<string, unknown> | null>(actPath, null);
	const data = isPlainObj(raw) ? raw : null;
	subagentActivityCache.set(actPath, { mtimeMs: st.mtimeMs, size: st.size, data });
	return data;
}

function parseSubagentLaunchScript(scriptPath: string, mtimeMs: number, size: number) {
	const cached = artifactScriptCache.get(scriptPath);
	if (cached && cached.mtimeMs === mtimeMs && cached.size === size) return cached.parsed;
	let content = "";
	try { content = readFileSync(scriptPath, "utf8"); } catch { return null; }
	const sessionMatch = content.match(/^# Session:\s*(.+)$/m) ?? content.match(/PI_SUBAGENT_SESSION='([^']+)'/);
	const sessionPath = normOpt(sessionMatch?.[1]?.trim());
	if (!sessionPath) { artifactScriptCache.set(scriptPath, { mtimeMs, size, parsed: null }); return null; }
	const nameMatch = content.match(/^# Subagent launch script for\s+(.+)$/m) ?? content.match(/PI_SUBAGENT_NAME='([^']+)'/);
	const genMatch = content.match(/^# Generated:\s*(.+)$/m);
	const idMatch = content.match(/PI_SUBAGENT_ID='([^']+)'/);
	const cdMatch = content.match(/^cd\s+'([^']+)'/m);
	const modelMatch = content.match(/--model\s+'([^']+)'/);
	const createdMs = genMatch?.[1] && !Number.isNaN(Date.parse(genMatch[1].trim())) ? Date.parse(genMatch[1].trim()) : mtimeMs;
	const parsed = {
		name: trimStr(nameMatch?.[1]) ?? basename(sessionPath, ".jsonl"),
		sessionPath,
		childId: trimStr(idMatch?.[1]),
		createdMs,
		worktreePath: normOpt(cdMatch?.[1]),
		model: trimStr(modelMatch?.[1]),
	};
	artifactScriptCache.set(scriptPath, { mtimeMs, size, parsed });
	return parsed;
}

export function discoverSubagentLinksFromArtifacts(
	sessionDirs: readonly string[],
	sessionIdToPath: ReadonlyMap<string, string>,
	now = Date.now(),
): DiscoveredSubagentLink[] {
	const out: DiscoveredSubagentLink[] = [];
	const visitedDirs = new Set<string>();
	for (const dir of sessionDirs) {
		const normDir = normalizeThreadPath(dir);
		if (!normDir || visitedDirs.has(normDir)) continue;
		visitedDirs.add(normDir);
		const artifactsRoot = join(normDir, "artifacts");
		if (!existsSync(artifactsRoot)) continue;
		let parentDirs: Dirent[] = [];
		try { parentDirs = readdirSync(artifactsRoot, { withFileTypes: true }); } catch { continue; }
		for (const pEntry of parentDirs) {
			if (!isDirEntry(artifactsRoot, pEntry)) continue;
			const parentSessionPath = sessionIdToPath.get(pEntry.name);
			if (!parentSessionPath) continue;
			const parentArtDir = join(artifactsRoot, pEntry.name);
			const scriptsDir = join(parentArtDir, "subagent-scripts");
			if (!existsSync(scriptsDir)) continue;
			let scriptFiles: Dirent[] = [];
			try { scriptFiles = readdirSync(scriptsDir, { withFileTypes: true }); } catch { continue; }
			const activityDir = join(parentArtDir, "subagent-activity");
			for (const sf of scriptFiles) {
				if (!sf.isFile() || !sf.name.endsWith(".sh")) continue;
				const full = join(scriptsDir, sf.name);
				const st = safeStat(full);
				if (!st) continue;
				const parsed = parseSubagentLaunchScript(full, st.mtimeMs, st.size);
				if (!parsed) continue;
				let status: DiscoveredSubagentLink["status"] = "working";
				let live = now - parsed.createdMs <= 60_000;
				let modifiedMs = Math.max(parsed.createdMs, st.mtimeMs);
				if (parsed.childId) {
					const actPath = join(activityDir, `${parsed.childId}.json`);
					const act = readSubagentActivityCached(actPath);
					if (act) {
						const phase = trimStr(act.phase)?.toLowerCase() ?? "";
						const updated = typeof act.updatedAt === "number" && Number.isFinite(act.updatedAt) ? act.updatedAt : modifiedMs;
						modifiedMs = Math.max(modifiedMs, updated);
						if (phase === "done" || phase === "completed") { status = "done"; live = false; }
						else if (phase === "cancelled" || phase === "canceled") { status = "cancelled"; live = false; }
						else if (phase === "error" || phase === "failed") { status = "error"; live = false; }
						else if (act.agentActive === true || act.turnActive === true || act.toolActive === true || phase === "running" || phase === "starting") {
							status = "working";
							live = true;
						} else {
							live = false;
						}
					}
				}
				out.push({
					parentSessionPath,
					sessionPath: parsed.sessionPath,
					name: parsed.name || basename(parsed.sessionPath, ".jsonl"),
					model: parsed.model,
					status,
					live,
					worktreePath: parsed.worktreePath,
					createdMs: parsed.createdMs,
					modifiedMs,
				});
			}
		}
	}
	return out;
}

const HERDR_STATUS_MAP: Record<string, ThreadStatus> = {
	working: "working", running: "working", busy: "working",
	blocked: "blocked", needs_input: "blocked", waiting: "blocked", question: "blocked",
	done: "done", completed: "done", error: "error", failed: "error",
};
const mapHerdrStatus = (raw: string | undefined): ThreadStatus => HERDR_STATUS_MAP[(raw ?? "").toLowerCase()] ?? "idle";

function summarizeSessionLabel(info: Pick<SessionInfo, "name" | "firstMessage" | "path">): string {
	const explicit = info.name?.trim();
	if (explicit) return explicit;
	const first = cleanSingleLine(info.firstMessage);
	return first ? (first.length > 36 ? `${first.slice(0, 33)}…` : first) : basename(info.path, ".jsonl") || "main";
}

function statSessionTimes(filePath: string): { createdMs?: number; modifiedMs?: number } {
	const st = filePath ? safeStat(filePath) : null;
	return st ? { createdMs: st.birthtimeMs > 0 ? st.birthtimeMs : st.mtimeMs, modifiedMs: st.mtimeMs } : {};
}

export interface BuildThreadTreeOptions {
	sessions: readonly SessionInfo[]; herdrSnapshot?: HerdrSnapshot | null; subagentLinks?: readonly DiscoveredSubagentLink[];
	persisted?: PersistedThreadStore; currentSessionFile?: string; currentSessionId?: string; currentSessionName?: string;
	currentCwd: string; currentStreaming?: boolean; currentBlocked?: boolean; currentPaneId?: string;
}

type RawThreadRecord = Omit<ThreadNode, "projectRoot" | "projectName" | "depth" | "prefix" | "hasChildren" | "childCount">;

const normRecordMap = <T>(raw: Record<string, T> | undefined): Map<string, T> => {
	const out = new Map<string, T>();
	for (const [k, v] of Object.entries(raw ?? {})) {
		const nk = normalizeThreadPath(k);
		if (nk) out.set(nk, v);
	}
	return out;
};

const addKnownRoots = (set: Set<string>, items: Iterable<string | undefined>): void => {
	for (const item of items) {
		const r = item ? resolveProjectRoot(item) : "";
		if (r && !HERDR_WORKTREES_RE.test(r)) set.add(r);
	}
};

export function buildThreadTree(options: BuildThreadTreeOptions): ThreadNode[] {
	const persisted = options.persisted ?? emptyThreadStore();
	const currentPath = normalizeThreadPath(options.currentSessionFile);
	const currentId = options.currentSessionId ?? "";
	const currentCwd = normalizeThreadPath(options.currentCwd) || options.currentCwd;

	const currentStatus = (livePane: HerdrPaneSnapshot | undefined, fallback: ThreadStatus): ThreadStatus =>
		options.currentBlocked ? "blocked" : options.currentStreaming ? "working" : livePane ? mapHerdrStatus(livePane.agent_status) : fallback;

	const paneBySession = new Map<string, HerdrPaneSnapshot>();
	if (options.herdrSnapshot) {
		for (const pane of [...options.herdrSnapshot.agents, ...options.herdrSnapshot.panes]) {
			const norm = normOpt(pane.agent_session?.value);
			if (!norm) continue;
			const prev = paneBySession.get(norm);
			if (!prev || pane.focused || (options.currentPaneId && pane.pane_id === options.currentPaneId) || (mapHerdrStatus(pane.agent_status) === "working" && mapHerdrStatus(prev.agent_status) !== "working")) {
				paneBySession.set(norm, pane);
			}
		}
	}

	const sessionCreatedByPath = new Map<string, number>();
	for (const s of options.sessions) {
		const norm = normalizeThreadPath(s.path);
		if (norm) sessionCreatedByPath.set(norm, toMs(s.created));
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
		const prevTerminal = prev.status !== "working";
		const linkTerminal = link.status !== "working";
		const preferLink =
			(linkTerminal && !prevTerminal) ||
			(!prevTerminal && link.live && !prev.live) ||
			(link.modifiedMs > prev.modifiedMs && (!prevTerminal || linkTerminal || Boolean(link.live))) ||
			(link.modifiedMs === prev.modifiedMs && parentNorm && parentNorm !== prev.parentSessionPath &&
				(sessionCreatedByPath.get(parentNorm) ?? Infinity) < (sessionCreatedByPath.get(prev.parentSessionPath) ?? Infinity));
		const chosen = preferLink ? link : prev;
		const other = preferLink ? prev : link;
		subagentByPath.set(norm, {
			...other,
			...chosen,
			sessionPath: norm,
			parentSessionPath: normalizeThreadPath(chosen.parentSessionPath) || normalizeThreadPath(other.parentSessionPath),
			model: chosen.model ?? other.model,
			worktreeBranch: chosen.worktreeBranch ?? other.worktreeBranch,
			worktreePath: chosen.worktreePath ?? other.worktreePath,
			summary: chosen.summary ?? other.summary,
			createdMs: Math.min(prev.createdMs || Infinity, link.createdMs || Infinity) || chosen.createdMs,
			modifiedMs: Math.max(prev.modifiedMs, link.modifiedMs),
			live: chosen.status === "working" ? Boolean(chosen.live || other.live) : false,
		});
	}

	const metadataByPath = normRecordMap(persisted.metadata);
	const resolvedByPath = normRecordMap(persisted.resolved);
	const byPath = new Map<string, RawThreadRecord>();
	const putRecord = (
		norm: string,
		meta: ThreadMetadataRecord | undefined,
		resRec: ResolvedThreadRecord | undefined,
		livePane: HerdrPaneSnapshot | undefined,
		sub: DiscoveredSubagentLink | undefined,
		rec: Omit<RawThreadRecord, "sessionPath" | "resolved" | "resolvedAt" | "paneId" | "tabId" | "workspaceId" | "model" | "worktreeBranch" | "worktreePath" | "summary" | "sourceCheckpointId"> & { summary?: string; sourceCheckpointId?: string },
	) => {
		byPath.set(norm, {
			...rec,
			sessionPath: norm,
			model: sub?.model ?? meta?.model,
			resolved: rec.isCurrent ? false : Boolean(resRec),
			resolvedAt: resRec?.resolvedAt,
			worktreeBranch: sub?.worktreeBranch ?? meta?.worktreeBranch ?? resRec?.worktreeBranch,
			worktreePath: sub?.worktreePath ?? meta?.worktreePath ?? resRec?.worktreePath,
			paneId: livePane?.pane_id,
			tabId: livePane?.tab_id,
			workspaceId: livePane?.workspace_id,
			summary: rec.summary ?? sub?.summary ?? resRec?.summary,
			sourceCheckpointId: rec.sourceCheckpointId ?? meta?.sourceCheckpointId,
		});
	};

	for (const s of options.sessions) {
		const norm = normalizeThreadPath(s.path);
		if (!norm) continue;
		const meta = metadataByPath.get(norm), resRec = resolvedByPath.get(norm), sub = subagentByPath.get(norm), livePane = paneBySession.get(norm);
		const isCurrent = (Boolean(currentPath) && norm === currentPath) || (!currentPath && Boolean(currentId) && s.id === currentId);
		const parentNorm = normalizeThreadPath(sub?.parentSessionPath ?? meta?.parentSessionPath ?? s.parentSessionPath ?? resRec?.parentSessionPath);
		putRecord(norm, meta, resRec, livePane, sub, {
			id: s.id || norm, parentSessionPath: parentNorm || undefined,
			kind: sub ? "subagent" : meta?.kind ?? resRec?.kind ?? (parentNorm ? "fork" : "main"),
			name: (isCurrent && options.currentSessionName?.trim()) || sub?.name || meta?.name || s.name?.trim() || summarizeSessionLabel(s),
			explicitName: s.name?.trim() || meta?.name || sub?.name,
			status: isCurrent ? currentStatus(livePane, "idle") : livePane ? mapHerdrStatus(livePane.agent_status) : sub ? (sub.status === "working" ? (sub.live ? "working" : "parked") : sub.status) : "parked",
			cwd: normalizeThreadPath(livePane?.cwd ?? s.cwd) || currentCwd, isCurrent, messageCount: s.messageCount,
			createdMs: toMs(s.created) || Date.now(), modifiedMs: Math.max(toMs(s.modified) || Date.now(), sub?.modifiedMs ?? 0),
		});
	}

	for (const [childNorm, sub] of subagentByPath) {
		if (byPath.has(childNorm)) continue;
		const meta = metadataByPath.get(childNorm), resRec = resolvedByPath.get(childNorm), livePane = paneBySession.get(childNorm);
		const fileTimes = statSessionTimes(childNorm);
		const isCurrent = Boolean(currentPath) && childNorm === currentPath;
		const parentRec = sub.parentSessionPath ? byPath.get(sub.parentSessionPath) : undefined;
		putRecord(childNorm, meta, resRec, livePane, sub, {
			id: childNorm, parentSessionPath: sub.parentSessionPath || undefined, kind: "subagent",
			name: sub.name || meta?.name || resRec?.name || basename(childNorm, ".jsonl"), explicitName: sub.name || meta?.name,
			status: isCurrent ? currentStatus(livePane, "idle") : livePane ? mapHerdrStatus(livePane.agent_status) : sub.status,
			cwd: normalizeThreadPath(livePane?.cwd ?? sub.worktreePath ?? meta?.worktreePath ?? parentRec?.cwd) || currentCwd,
			isCurrent, isSynthetic: childNorm.startsWith("pending-subagent:"), messageCount: 0, createdMs: sub.createdMs || fileTimes.createdMs || Date.now(), modifiedMs: Math.max(sub.modifiedMs, fileTimes.modifiedMs ?? 0),
		});
	}

	for (const [norm, livePane] of paneBySession) {
		if (byPath.has(norm)) continue;
		const meta = metadataByPath.get(norm), resRec = resolvedByPath.get(norm);
		const isCurrent = Boolean(currentPath) && norm === currentPath;
		const parentNorm = normalizeThreadPath(meta?.parentSessionPath ?? resRec?.parentSessionPath);
		const fileTimes = statSessionTimes(norm);
		putRecord(norm, meta, resRec, livePane, undefined, {
			id: norm, parentSessionPath: parentNorm || undefined, kind: meta?.kind ?? resRec?.kind ?? (parentNorm ? "fork" : "main"),
			name: meta?.name ?? resRec?.name ?? (livePane.terminal_title_stripped || basename(norm, ".jsonl")), explicitName: meta?.name,
			status: isCurrent ? currentStatus(livePane, mapHerdrStatus(livePane.agent_status)) : mapHerdrStatus(livePane.agent_status),
			cwd: normalizeThreadPath(livePane.cwd) || currentCwd, isCurrent, messageCount: 0,
			createdMs: fileTimes.createdMs ?? Date.now(), modifiedMs: fileTimes.modifiedMs ?? Date.now(),
		});
	}

	if (!Array.from(byPath.values()).some((r) => r.isCurrent)) {
		const synthPath = currentPath || `synthetic:${currentId || "current"}`;
		const livePane = currentPath ? paneBySession.get(currentPath) : undefined;
		byPath.set(synthPath, {
			sessionPath: synthPath, id: currentId || synthPath, kind: "main",
			name: options.currentSessionName?.trim() || basename(currentCwd) || "main",
			explicitName: options.currentSessionName?.trim() || undefined,
			status: options.currentBlocked ? "blocked" : options.currentStreaming ? "working" : "idle",
			resolved: false, cwd: currentCwd, paneId: livePane?.pane_id ?? options.currentPaneId, tabId: livePane?.tab_id, workspaceId: livePane?.workspace_id,
			isCurrent: true, messageCount: 0, createdMs: Date.now(), modifiedMs: Date.now(), isSynthetic: !currentPath,
		});
	}

	const childrenByParent = new Map<string, RawThreadRecord[]>();
	const roots: RawThreadRecord[] = [];
	for (const rec of byPath.values()) {
		const p = rec.parentSessionPath;
		if (p && p !== rec.sessionPath && byPath.has(p)) pushTo(childrenByParent, p, rec);
		else roots.push(rec);
	}

	const memoBool = (pred: (r: RawThreadRecord) => boolean) => {
		const cache = new Map<string, boolean>();
		const fn = (path: string, seen = new Set<string>()): boolean => {
			if (cache.has(path)) return cache.get(path)!;
			if (seen.has(path)) return false;
			seen.add(path);
			const rec = byPath.get(path);
			const hit = Boolean(rec && (pred(rec) || (childrenByParent.get(path) ?? []).some((c) => fn(c.sessionPath, seen))));
			if (rec) cache.set(path, hit);
			return hit;
		};
		return fn;
	};
	const containsCurrent = memoBool((r) => r.isCurrent);
	const hasLivePane = memoBool((r) => Boolean(r.paneId));

	const recencyCache = new Map<string, number>();
	const activeRecencyMs = (path: string, seen = new Set<string>()): number => {
		if (recencyCache.has(path)) return recencyCache.get(path)!;
		if (seen.has(path)) return 0;
		seen.add(path);
		const rec = byPath.get(path);
		if (!rec) return 0;
		let best = rec.modifiedMs;
		for (const c of childrenByParent.get(path) ?? []) {
			if (!rec.resolved && c.resolved) continue;
			best = Math.max(best, activeRecencyMs(c.sessionPath, seen));
		}
		recencyCache.set(path, best);
		return best;
	};

	const byRecency = (a: RawThreadRecord, b: RawThreadRecord): number =>
		activeRecencyMs(b.sessionPath) - activeRecencyMs(a.sessionPath) ||
		b.modifiedMs - a.modifiedMs ||
		b.createdMs - a.createdMs ||
		a.name.localeCompare(b.name);

	roots.sort(byRecency);
	for (const bucket of childrenByParent.values()) bucket.sort(byRecency);

	const keepRoot = (r: RawThreadRecord): boolean =>
		containsCurrent(r.sessionPath) || hasLivePane(r.sessionPath) || (childrenByParent.get(r.sessionPath) ?? []).some((k) => !k.resolved) || !r.resolved;
	const orderedRoots = [...roots.filter(keepRoot), ...roots.filter((r) => !keepRoot(r))];

	const knownRoots = new Set<string>();
	addKnownRoots(knownRoots, [currentCwd, ...orderedRoots.map((r) => r.cwd)]);
	const rootProjectByPath = new Map(orderedRoots.map((r) => [r.sessionPath, resolveProjectRoot(r.cwd, knownRoots) || currentCwd || r.cwd]));
	const projectNames = buildProjectDisplayNames(rootProjectByPath.values());

	const out: ThreadNode[] = [];
	const visited = new Set<string>();
	const visit = (rec: RawThreadRecord, depth: number, anc: boolean[], isLast: boolean, projRoot: string, projName: string) => {
		if (visited.has(rec.sessionPath)) return;
		visited.add(rec.sessionPath);
		const kids = (childrenByParent.get(rec.sessionPath) ?? []).filter((k) => !visited.has(k.sessionPath));
		out.push({
			...rec,
			projectRoot: projRoot,
			projectName: projName,
			depth,
			prefix: treePrefix(depth, anc, isLast),
			hasChildren: kids.length > 0,
			childCount: kids.length,
		});
		const nextAnc = depth > 0 ? [...anc, !isLast] : [];
		kids.forEach((k, i) => visit(k, depth + 1, nextAnc, i === kids.length - 1, projRoot, projName));
	};
	orderedRoots.forEach((root, i) => {
		const projRoot = rootProjectByPath.get(root.sessionPath) || currentCwd || root.cwd;
		visit(root, 0, [], i === orderedRoots.length - 1, projRoot, projectNames.get(projRoot) || basename(projRoot) || projRoot || "project");
	});
	return out;
}

interface FastSessionScanCacheEntry { mtimeMs: number; size: number; info: SessionInfo | null; subagentLinks: DiscoveredSubagentLink[]; }
interface SerializedSessionInfo {
	path: string; id: string; cwd: string; name?: string; parentSessionPath?: string;
	createdMs: number; modifiedMs: number; messageCount: number; firstMessage: string;
}
interface DiskSessionIndexFile {
	version: 1;
	entries: Record<string, { mtimeMs: number; size: number; info: SerializedSessionInfo | null; subagentLinks: DiscoveredSubagentLink[] }>;
}

interface FullProjectScanCache {
	sessions: SessionInfo[];
	subagentLinks: DiscoveredSubagentLink[];
	updatedAt: number;
}
const FAST_SESSION_SCAN_CACHE_MAX = 2000;
const fastSessionScanCache = new Map<string, FastSessionScanCacheEntry>();
const loadedDiskIndexDirs = new Set<string>();
const persistedDiskIndexAt = new Map<string, number>();
const pendingDiskIndexWrites = new Map<string, { timer: ReturnType<typeof setTimeout>; activeFiles?: ReadonlySet<string> }>();
const fullScanCacheByAgentDir = new LruCache<string, FullProjectScanCache>(8);
const DISK_INDEX_DEBOUNCE_MS = 15_000;
const SESSION_INDEX_VERSION = 1;
const CHUNK_SCAN_THRESHOLD_BYTES = 512 * 1024;
const CHUNK_SCAN_BUFFER_BYTES = 256 * 1024;
const MAX_SINGLE_LINE_BYTES = 16 * 1024 * 1024;

const BUF_SESSION_INFO = Buffer.from('"session_info"');
const BUF_MSG_1 = Buffer.from('"type":"message"');
const BUF_MSG_2 = Buffer.from('"type": "message"');
const BUF_USER_1 = Buffer.from('"role":"user"');
const BUF_USER_2 = Buffer.from('"role": "user"');
const BUF_SUB_TAGS = [Buffer.from('"subagent"'), Buffer.from('"subagent_resume"'), Buffer.from('"subagent_result"')];

function cacheFastScan(key: string, value: FastSessionScanCacheEntry): void {
	fastSessionScanCache.delete(key);
	fastSessionScanCache.set(key, value);
	if (fastSessionScanCache.size > FAST_SESSION_SCAN_CACHE_MAX) {
		const oldest = fastSessionScanCache.keys().next();
		if (!oldest.done) fastSessionScanCache.delete(oldest.value);
	}
}

const resolveSessionIndexPath = (agentDir: string): string => join(agentDir, ".lazy-cache", "lazypi-session-index-v1.json");
const hydrateSessionInfo = (s: SerializedSessionInfo): SessionInfo => ({
	path: s.path, id: s.id, cwd: s.cwd, name: s.name, parentSessionPath: s.parentSessionPath,
	created: new Date(s.createdMs), modified: new Date(s.modifiedMs), messageCount: s.messageCount, firstMessage: s.firstMessage, allMessagesText: "",
});
const serializeSessionInfo = (info: SessionInfo): SerializedSessionInfo => ({
	path: info.path, id: info.id, cwd: info.cwd,
	...(info.name ? { name: info.name } : {}),
	...(info.parentSessionPath ? { parentSessionPath: info.parentSessionPath } : {}),
	createdMs: toMs(info.created), modifiedMs: toMs(info.modified), messageCount: info.messageCount, firstMessage: info.firstMessage,
});

function ensureDiskSessionIndexLoaded(agentDir: string): void {
	const normAgent = normalizeThreadPath(agentDir);
	if (!normAgent || loadedDiskIndexDirs.has(normAgent)) return;
	loadedDiskIndexDirs.add(normAgent);
	const raw = readJsonFile<Partial<DiskSessionIndexFile> | null>(resolveSessionIndexPath(normAgent), null);
	if (!raw || raw.version !== SESSION_INDEX_VERSION || !isObj(raw.entries)) return;
	try {
		for (const [rawKey, entry] of Object.entries(raw.entries)) {
			if (!entry || typeof entry.mtimeMs !== "number" || typeof entry.size !== "number") continue;
			const key = normalizeThreadPath(rawKey);
			if (key && !fastSessionScanCache.has(key)) {
				cacheFastScan(key, { mtimeMs: entry.mtimeMs, size: entry.size, info: entry.info ? hydrateSessionInfo(entry.info) : null, subagentLinks: Array.isArray(entry.subagentLinks) ? entry.subagentLinks : [] });
			}
		}
	} catch {}
}

function buildDiskSessionIndexPayload(normAgent: string, activeFiles?: ReadonlySet<string>): DiskSessionIndexFile {
	const sessionsPrefix = `${normalizeThreadPath(join(normAgent, "sessions"))}${sep}`;
	const entries: DiskSessionIndexFile["entries"] = {};
	for (const [key, entry] of fastSessionScanCache) {
		if (activeFiles ? !activeFiles.has(key) : !key.startsWith(sessionsPrefix)) continue;
		entries[key] = { mtimeMs: entry.mtimeMs, size: entry.size, info: entry.info ? serializeSessionInfo(entry.info) : null, subagentLinks: entry.subagentLinks };
	}
	return { version: SESSION_INDEX_VERSION, entries };
}

async function writeJsonAtomicAsync(filePath: string, data: unknown): Promise<void> {
	const tmp = `${filePath}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
	try {
		await mkdir(dirname(filePath), { recursive: true });
		await writeFile(tmp, `${JSON.stringify(data, null, 2)}\n`, "utf8");
		await rename(tmp, filePath);
	} catch {
		await rm(tmp, { force: true }).catch(() => {});
	}
}

function persistDiskSessionIndex(agentDir: string, activeFiles?: ReadonlySet<string>, defer = false): void {
	const normAgent = normalizeThreadPath(agentDir);
	if (!normAgent) return;
	const indexPath = resolveSessionIndexPath(normAgent);
	if (defer && (persistedDiskIndexAt.has(normAgent) || existsSync(indexPath))) {
		const existing = pendingDiskIndexWrites.get(normAgent);
		if (existing) clearTimeout(existing.timer);
		const nextActiveFiles = activeFiles ?? undefined;
		const timer = setTimeout(() => {
			pendingDiskIndexWrites.delete(normAgent);
			persistedDiskIndexAt.set(normAgent, Date.now());
			void writeJsonAtomicAsync(indexPath, buildDiskSessionIndexPayload(normAgent, nextActiveFiles));
		}, DISK_INDEX_DEBOUNCE_MS);
		timer.unref?.();
		pendingDiskIndexWrites.set(normAgent, { timer, activeFiles: nextActiveFiles });
		return;
	}
	const existing = pendingDiskIndexWrites.get(normAgent);
	if (existing) {
		clearTimeout(existing.timer);
		pendingDiskIndexWrites.delete(normAgent);
	}
	writeJsonAtomic(indexPath, buildDiskSessionIndexPayload(normAgent, activeFiles));
	persistedDiskIndexAt.set(normAgent, Date.now());
}

export function flushDiskSessionIndex(): void {
	for (const [normAgent, pending] of Array.from(pendingDiskIndexWrites.entries())) {
		clearTimeout(pending.timer);
		pendingDiskIndexWrites.delete(normAgent);
		writeJsonAtomic(resolveSessionIndexPath(normAgent), buildDiskSessionIndexPayload(normAgent, pending.activeFiles));
		persistedDiskIndexAt.set(normAgent, Date.now());
	}
}

function readSessionHeaderOnly(norm: string): { id: string; cwd: string; parentSessionPath?: string; createdMs?: number } | null {
	let fd: number | undefined;
	try {
		fd = openSync(norm, "r");
		const buf = Buffer.allocUnsafe(16 * 1024);
		const bytesRead = readSync(fd, buf, 0, buf.length, 0);
		if (bytesRead <= 0) return null;
		const nl = buf.indexOf(0x0a);
		const end = nl !== -1 && nl < bytesRead ? nl : bytesRead;
		const line = stripUtf8Bom(buf.subarray(0, end).toString("utf8")).replace(/\r$/, "");
		if (!line) return null;
		const parsed = JSON.parse(line);
		if (!isObj(parsed) || parsed.type !== "session") return null;
		const headerTime = typeof parsed.timestamp === "string" ? Date.parse(parsed.timestamp) : NaN;
		return {
			id: typeof parsed.id === "string" && parsed.id ? parsed.id : basename(norm, ".jsonl"),
			cwd: typeof parsed.cwd === "string" ? parsed.cwd : "",
			parentSessionPath: typeof parsed.parentSession === "string" ? parsed.parentSession : undefined,
			createdMs: Number.isNaN(headerTime) ? undefined : headerTime,
		};
	} catch {
		return null;
	} finally {
		if (fd !== undefined) {
			try { closeSync(fd); } catch {}
		}
	}
}

function synthesizeCurrentSessionInfo(
	norm: string,
	branchEntries: readonly Obj[],
	opts: { cwd: string; currentSessionId?: string; currentSessionName?: string },
): { info: SessionInfo | null; st: Stats | null } {
	const st = safeStat(norm);
	const cachedInfo = fastSessionScanCache.get(norm)?.info ?? null;
	const header = cachedInfo ? null : (st ? readSessionHeaderOnly(norm) : null);
	if (!cachedInfo && !header && !st) return { info: null, st: null };
	let messageCount = 0;
	let firstMessage = "";
	let entryName: string | undefined;
	let lastActivityMs = 0;
	for (const entry of branchEntries) {
		if (entry.type === "session_info") {
			const n = trimStr(entry.name);
			if (n) entryName = n;
		} else if (entry.type === "message") {
			messageCount++;
			const msg = isObj(entry.message) ? entry.message : undefined;
			const ts = typeof msg?.timestamp === "number"
				? msg.timestamp
				: typeof entry.timestamp === "string"
					? Date.parse(entry.timestamp)
					: typeof entry.timestamp === "number"
						? entry.timestamp
						: NaN;
			if (Number.isFinite(ts) && ts > lastActivityMs) lastActivityMs = ts;
			if (!firstMessage && msg && msg.role === "user") {
				firstMessage = extractUserText(msg) || firstMessage;
			}
		}
	}
	const createdMs = cachedInfo
		? toMs(cachedInfo.created)
		: header?.createdMs ?? (st ? (st.birthtimeMs > 0 ? st.birthtimeMs : st.mtimeMs) : Date.now());
	const modifiedMs = Math.max(
		lastActivityMs,
		st?.mtimeMs ?? 0,
		cachedInfo ? toMs(cachedInfo.modified) : 0,
		createdMs,
	);
	const cachedFirst = cachedInfo?.firstMessage && cachedInfo.firstMessage !== "(no messages)" ? cachedInfo.firstMessage : "";
	return {
		st,
		info: {
			path: norm,
			id: cachedInfo?.id || header?.id || opts.currentSessionId || basename(norm, ".jsonl"),
			cwd: cachedInfo?.cwd || header?.cwd || opts.cwd,
			name: entryName || opts.currentSessionName?.trim() || cachedInfo?.name,
			parentSessionPath: cachedInfo?.parentSessionPath ?? header?.parentSessionPath,
			created: new Date(createdMs),
			modified: new Date(modifiedMs),
			messageCount: branchEntries.length > 0 ? messageCount : (cachedInfo?.messageCount ?? 0),
			firstMessage: firstMessage || cachedFirst || "(no messages)",
			allMessagesText: "",
		},
	};
}

function extractUserText(message: Obj): string {
	const c = message.content;
	if (typeof c === "string") return c.trim();
	if (!Array.isArray(c)) return "";
	return c.map((b) => (isObj(b) && b.type === "text" && typeof b.text === "string" ? b.text.trim() : "")).filter(Boolean).join(" ").trim();
}

function parseTimestampFromMessageLine(line: string): number {
	if (!line) return NaN;
	try {
		const p = JSON.parse(line) as { timestamp?: unknown; message?: { timestamp?: unknown } };
		return typeof p.message?.timestamp === "number" ? p.message.timestamp : typeof p.timestamp === "string" ? Date.parse(p.timestamp) : typeof p.timestamp === "number" ? p.timestamp : NaN;
	} catch {
		return NaN;
	}
}

const hasSubTagStr = (s: string): boolean => s.includes('"subagent"') || s.includes('"subagent_result"') || s.includes('"subagent_resume"');

function createSessionScanner(norm: string, st: Stats) {
	let header: Obj | null = null;
	let invalidHeader = false;
	let name: string | undefined;
	let firstMessage = "";
	let messageCount = 0;
	let lastMessageLine = "";
	const subagentEntries: Obj[] = [];

	const tryJson = (s: string): Obj | null => { try { const p = JSON.parse(s); return isObj(p) ? p : null; } catch { return null; } };
	const feedFlags = (getStr: () => string, isInfo: boolean, isMsg: boolean, isUser: boolean, isSub: boolean, bigLine: boolean) => {
		if (invalidHeader) return;
		if (!header) {
			const parsed = tryJson(stripUtf8Bom(getStr()));
			if (parsed?.type === "session") header = parsed; else invalidHeader = true;
			return;
		}
		if (isInfo) {
			const p = tryJson(getStr());
			if (p?.type === "session_info") name = trimStr(p.name);
		}
		if (isMsg) {
			messageCount++;
			if (!bigLine) lastMessageLine = getStr();
			else {
				const m = /"timestamp"\s*:\s*("[^"]+"|\d+)/.exec(getStr().slice(0, 512));
				if (m?.[1]) lastMessageLine = `{"timestamp":${m[1]}}`;
			}
			if (!firstMessage && isUser) {
				const p = tryJson(getStr());
				if (p?.type === "message" && isObj(p.message) && p.message.role === "user") firstMessage = extractUserText(p.message) || firstMessage;
			}
		}
		if (isSub) {
			const p = tryJson(getStr());
			if (p) subagentEntries.push(p);
		}
	};

	return {
		isInvalid: () => invalidHeader,
		feedLine(line: string, checkSub: boolean) {
			if (!line || invalidHeader) return;
			if (!header) { feedFlags(() => line, false, false, false, false, false); return; }
			const isMsg = line.includes('"type":"message"') || line.includes('"type": "message"');
			feedFlags(() => line, line.includes('"session_info"'), isMsg, isMsg && !firstMessage && (line.includes('"role":"user"') || line.includes('"role": "user"')), checkSub && hasSubTagStr(line), false);
		},
		feedBuf(lineBuf: Buffer) {
			if (invalidHeader || lineBuf.length === 0) return;
			const len = lineBuf[lineBuf.length - 1] === 0x0d ? lineBuf.length - 1 : lineBuf.length;
			if (len <= 0) return;
			const slice = len === lineBuf.length ? lineBuf : lineBuf.subarray(0, len);
			let decoded: string | undefined;
			const getStr = () => (decoded ??= slice.toString("utf8"));
			if (!header) { feedFlags(getStr, false, false, false, false, false); return; }
			const isMsg = slice.includes(BUF_MSG_1) || slice.includes(BUF_MSG_2);
			feedFlags(
				getStr,
				slice.includes(BUF_SESSION_INFO),
				isMsg,
				isMsg && !firstMessage && (slice.includes(BUF_USER_1) || slice.includes(BUF_USER_2)),
				BUF_SUB_TAGS.some((t) => slice.includes(t)),
				slice.length > CHUNK_SCAN_THRESHOLD_BYTES,
			);
		},
		finish(): { info: SessionInfo | null; subagentLinks: DiscoveredSubagentLink[] } {
			if (!header || invalidHeader) return { info: null, subagentLinks: [] };
			const headerTime = typeof header.timestamp === "string" ? Date.parse(header.timestamp) : NaN;
			const msgTs = parseTimestampFromMessageLine(lastMessageLine);
			const lastActivityMs = Math.max(Number.isNaN(headerTime) ? st.mtimeMs : headerTime, Number.isFinite(msgTs) && msgTs > 0 ? msgTs : 0);
			return {
				info: {
					path: norm,
					id: typeof header.id === "string" && header.id ? header.id : basename(norm, ".jsonl"),
					cwd: typeof header.cwd === "string" ? header.cwd : "",
					name,
					parentSessionPath: typeof header.parentSession === "string" ? header.parentSession : undefined,
					created: new Date(Number.isNaN(headerTime) ? st.birthtimeMs || st.mtimeMs : headerTime),
					modified: new Date(Math.max(lastActivityMs, st.mtimeMs)),
					messageCount,
					firstMessage: firstMessage || "(no messages)",
					allMessagesText: "",
				},
				subagentLinks: subagentEntries.length > 0 ? extractSubagentLinksFromEntries(norm, subagentEntries) : [],
			};
		},
	};
}

function scanLargeSessionFileChunked(norm: string, st: Stats) {
	const scanner = createSessionScanner(norm, st);
	const fd = openSync(norm, "r");
	try {
		const chunk = Buffer.allocUnsafe(CHUNK_SCAN_BUFFER_BYTES);
		let carry: Buffer | null = null;
		let skipOversized = false;
		let pos = 0;
		while (pos < st.size && !scanner.isInvalid()) {
			const bytesRead = readSync(fd, chunk, 0, CHUNK_SCAN_BUFFER_BYTES, pos);
			if (bytesRead <= 0) break;
			pos += bytesRead;
			let start = 0;
			while (start < bytesRead && !scanner.isInvalid()) {
				const nl = chunk.indexOf(0x0a, start);
				if (nl === -1 || nl >= bytesRead) {
					if (!skipOversized) {
						const tail = chunk.subarray(start, bytesRead);
						if ((carry?.length ?? 0) + tail.length > MAX_SINGLE_LINE_BYTES) { carry = null; skipOversized = true; }
						else carry = carry ? Buffer.concat([carry, tail]) : Buffer.from(tail);
					}
					break;
				}
				if (skipOversized) { skipOversized = false; carry = null; }
				else if (carry) {
					const piece = chunk.subarray(start, nl);
					if (carry.length + piece.length <= MAX_SINGLE_LINE_BYTES) scanner.feedBuf(Buffer.concat([carry, piece]));
					carry = null;
				} else scanner.feedBuf(chunk.subarray(start, nl));
				start = nl + 1;
			}
		}
		if (carry && !skipOversized && !scanner.isInvalid()) scanner.feedBuf(carry);
	} finally {
		closeSync(fd);
	}
	return scanner.finish();
}

function scanSessionFileFast(filePath: string): { info: SessionInfo | null; subagentLinks: DiscoveredSubagentLink[]; cacheHit: boolean } {
	const norm = normalizeThreadPath(filePath);
	if (!norm) return { info: null, subagentLinks: [], cacheHit: true };
	const st = safeStat(norm);
	if (!st) { fastSessionScanCache.delete(norm); return { info: null, subagentLinks: [], cacheHit: false }; }
	const cached = fastSessionScanCache.get(norm);
	if (cached && cached.mtimeMs === st.mtimeMs && cached.size === st.size) {
		return { info: cached.info, subagentLinks: cached.subagentLinks, cacheHit: true };
	}
	try {
		let scanned: { info: SessionInfo | null; subagentLinks: DiscoveredSubagentLink[] };
		if (st.size > CHUNK_SCAN_THRESHOLD_BYTES) {
			scanned = scanLargeSessionFileChunked(norm, st);
		} else {
			const raw = readFileSync(norm, "utf8");
			const hasSub = hasSubTagStr(raw);
			const scanner = createSessionScanner(norm, st);
			for (const line of raw.split("\n")) {
				scanner.feedLine(line, hasSub);
				if (scanner.isInvalid()) break;
			}
			scanned = scanner.finish();
		}
		cacheFastScan(norm, { mtimeMs: st.mtimeMs, size: st.size, info: scanned.info, subagentLinks: scanned.subagentLinks });
		return { ...scanned, cacheHit: false };
	} catch {
		return { info: null, subagentLinks: [], cacheHit: false };
	}
}

async function scanSessionsFromDirsAsync(
	dirs: readonly string[],
	agentDir?: string,
	pruneMissing = false,
	skipPaths?: ReadonlySet<string>,
	deferIndexPersist = false,
) {
	if (agentDir) ensureDiskSessionIndexLoaded(agentDir);
	const sessions: SessionInfo[] = [];
	const subagentLinks: DiscoveredSubagentLink[] = [];
	const seenFiles = new Set<string>();
	let dirty = false;
	let batchStart = Date.now();
	for (const dir of dirs) {
		if (!dir || !existsSync(dir)) continue;
		let files: string[];
		try { files = readdirSync(dir); } catch { continue; }
		for (const file of files) {
			if (!file.endsWith(".jsonl")) continue;
			const full = normalizeThreadPath(join(dir, file));
			if (!full || seenFiles.has(full)) continue;
			seenFiles.add(full);
			if (skipPaths?.has(full)) continue;
			const scanned = scanSessionFileFast(full);
			if (!scanned.cacheHit) {
				dirty = true;
				if (Date.now() - batchStart >= 12) {
					await new Promise<void>((r) => setImmediate(r));
					batchStart = Date.now();
				}
			}
			if (scanned.info) sessions.push(scanned.info);
			if (scanned.subagentLinks.length) subagentLinks.push(...scanned.subagentLinks);
		}
	}
	if (agentDir && dirty) persistDiskSessionIndex(agentDir, pruneMissing ? seenFiles : undefined, deferIndexPersist);
	return { sessions, subagentLinks };
}

export async function scanSessionsInDir(dir: string, agentDir = resolveAgentDir()): Promise<SessionInfo[]> {
	return dir && existsSync(dir) ? (await scanSessionsFromDirsAsync([dir], agentDir, false)).sessions : [];
}

export async function listWorkspaceThreadTree(options: {
	cwd: string; sessionDir?: string; includeAllProjects?: boolean; agentDir?: string;
	currentSessionFile?: string; currentSessionId?: string; currentSessionName?: string;
	currentBranchEntries?: readonly Obj[]; currentStreaming?: boolean; currentBlocked?: boolean;
	currentPaneId?: string; herdrSnapshot?: HerdrSnapshot | null; persisted?: PersistedThreadStore;
	liveSubagentLinks?: readonly DiscoveredSubagentLink[];
	deferIndexPersist?: boolean; currentProjectOnly?: boolean;
}): Promise<ThreadNode[]> {
	const resolvedAgentDir = options.agentDir ?? resolveAgentDir();
	const normAgentDir = normalizeThreadPath(resolvedAgentDir);
	const sessionsRoot = normalizeThreadPath(join(resolvedAgentDir, "sessions"));
	const normSessionDir = options.sessionDir ? normalizeThreadPath(options.sessionDir) : "";
	const currentNorm = normalizeThreadPath(options.currentSessionFile);
	const activeProjectDir = normSessionDir || (currentNorm ? normalizeThreadPath(dirname(currentNorm)) : "");
	const isCustomSessionDir = Boolean(
		normSessionDir && sessionsRoot && normSessionDir !== sessionsRoot &&
		!normSessionDir.startsWith(sessionsRoot.endsWith(sep) ? sessionsRoot : `${sessionsRoot}${sep}`) &&
		!normSessionDir.startsWith(`${sessionsRoot}/`),
	);
	const includeAllProjects = options.includeAllProjects ?? !isCustomSessionDir;
	const skipCurrentScan = Boolean(currentNorm && options.currentBranchEntries !== undefined);
	const skipPaths = skipCurrentScan ? new Set<string>([currentNorm]) : undefined;
	const deferPersist = Boolean(options.deferIndexPersist);
	const cachedFull = options.currentProjectOnly && includeAllProjects && activeProjectDir && normAgentDir
		? fullScanCacheByAgentDir.get(normAgentDir)
		: undefined;
	const sessionsByPath = new Map<string, SessionInfo>();
	const subagentLinks: DiscoveredSubagentLink[] = [];
	const scannedParents = new Set<string>();
	const scannedDirs: string[] = [];
	const addSessions = (list: readonly SessionInfo[], markScanned: boolean) => {
		for (const s of list) {
			const n = normalizeThreadPath(s.path);
			if (!n) continue;
			sessionsByPath.set(n, s);
			if (markScanned) scannedParents.add(n);
		}
	};

	if (cachedFull && activeProjectDir) {
		for (const s of cachedFull.sessions) {
			const n = normalizeThreadPath(s.path);
			if (!n || n === currentNorm || normalizeThreadPath(dirname(n)) === activeProjectDir) continue;
			sessionsByPath.set(n, s);
			scannedParents.add(n);
		}
		for (const l of cachedFull.subagentLinks) {
			const pn = normalizeThreadPath(l.parentSessionPath);
			if (!pn || pn === currentNorm || normalizeThreadPath(dirname(pn)) === activeProjectDir) continue;
			subagentLinks.push(l);
		}
		if (existsSync(activeProjectDir)) {
			scannedDirs.push(activeProjectDir);
			const scanned = await scanSessionsFromDirsAsync([activeProjectDir], resolvedAgentDir, false, skipPaths, deferPersist);
			addSessions(scanned.sessions, true);
			subagentLinks.push(...scanned.subagentLinks);
		}
	} else if (includeAllProjects) {
		const dirs: string[] = [];
		if (sessionsRoot && existsSync(sessionsRoot)) {
			try {
				for (const e of readdirSync(sessionsRoot, { withFileTypes: true })) {
					if (e.isDirectory() || e.isSymbolicLink()) dirs.push(join(sessionsRoot, e.name));
				}
			} catch {}
		}
		if (normSessionDir && !dirs.includes(normSessionDir)) dirs.push(normSessionDir);
		scannedDirs.push(...dirs);
		const scanned = await scanSessionsFromDirsAsync(dirs, resolvedAgentDir, true, skipPaths, deferPersist);
		addSessions(scanned.sessions, true);
		subagentLinks.push(...scanned.subagentLinks);
	} else if (normSessionDir && existsSync(normSessionDir)) {
		scannedDirs.push(normSessionDir);
		const scanned = await scanSessionsFromDirsAsync([normSessionDir], resolvedAgentDir, false, skipPaths, deferPersist);
		addSessions(scanned.sessions, true);
		subagentLinks.push(...scanned.subagentLinks);
	} else {
		try { addSessions(await SessionManager.list(options.cwd, options.sessionDir), false); } catch {}
	}

	if (skipCurrentScan && currentNorm && options.currentBranchEntries) {
		ensureDiskSessionIndexLoaded(resolvedAgentDir);
		const currentLinks = options.currentBranchEntries.length > 0
			? extractSubagentLinksFromEntries(currentNorm, options.currentBranchEntries)
			: [];
		const synth = synthesizeCurrentSessionInfo(currentNorm, options.currentBranchEntries, {
			cwd: options.cwd,
			currentSessionId: options.currentSessionId,
			currentSessionName: options.currentSessionName,
		});
		if (synth.info) {
			sessionsByPath.set(currentNorm, synth.info);
			if (synth.st) {
				cacheFastScan(currentNorm, { mtimeMs: synth.st.mtimeMs, size: synth.st.size, info: synth.info, subagentLinks: currentLinks });
			}
		}
		scannedParents.add(currentNorm);
		if (currentLinks.length > 0) subagentLinks.push(...currentLinks);
	} else if (currentNorm && options.currentBranchEntries?.length) {
		scannedParents.add(currentNorm);
		subagentLinks.push(...extractSubagentLinksFromEntries(currentNorm, options.currentBranchEntries));
	}

	const extraPaths: string[] = [];
	if (currentNorm && !skipCurrentScan) extraPaths.push(currentNorm);
	for (const pane of options.herdrSnapshot?.panes ?? []) {
		const p = normOpt(pane.agent_session?.value);
		if (p) extraPaths.push(p);
	}
	if (!includeAllProjects) extraPaths.push(...sessionsByPath.keys());
	for (const p of extraPaths) {
		if (!p) continue;
		if (!sessionsByPath.has(p) && existsSync(p)) {
			const scanned = scanSessionFileFast(p);
			if (scanned.info) sessionsByPath.set(p, scanned.info);
			if (!scannedParents.has(p)) { scannedParents.add(p); subagentLinks.push(...scanned.subagentLinks); }
		} else if (!scannedParents.has(p)) {
			scannedParents.add(p);
			subagentLinks.push(...extractSubagentLinksFromSessionFile(p));
		}
	}

	const sessionIdToPath = new Map<string, string>();
	for (const [p, info] of sessionsByPath) { if (info.id) sessionIdToPath.set(info.id, p); }
	if (options.currentSessionId && currentNorm) sessionIdToPath.set(options.currentSessionId, currentNorm);
	if (currentNorm) scannedDirs.push(dirname(currentNorm));
	if (normSessionDir) scannedDirs.push(normSessionDir);
	const artifactLinks = discoverSubagentLinksFromArtifacts(scannedDirs, sessionIdToPath);
	subagentLinks.push(...artifactLinks);
	if (includeAllProjects && !cachedFull && normAgentDir) {
		fullScanCacheByAgentDir.set(normAgentDir, {
			sessions: Array.from(sessionsByPath.values()),
			subagentLinks: [...subagentLinks],
			updatedAt: Date.now(),
		});
	}
	if (options.liveSubagentLinks?.length) {
		const realByParentAndName = new Set<string>();
		for (const l of subagentLinks) {
			if (!l.sessionPath.startsWith("pending-subagent:")) {
				realByParentAndName.add(`${normalizeThreadPath(l.parentSessionPath)}::${l.name}`);
			}
		}
		for (const l of options.liveSubagentLinks) {
			if (l.sessionPath.startsWith("pending-subagent:") && realByParentAndName.has(`${normalizeThreadPath(l.parentSessionPath)}::${l.name}`)) continue;
			subagentLinks.push(l);
		}
	}

	return buildThreadTree({
		sessions: Array.from(sessionsByPath.values()),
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

export function createParallelForkSession(options: {
	sourceSessionFile: string; entryId?: string; name: string; targetCwd: string; sessionDir?: string;
	sourceCheckpointId?: string; worktreeBranch?: string; worktreePath?: string; store?: PersistedThreadStore; storePath?: string;
}): { ok: boolean; sessionPath?: string; name: string; error?: string } {
	const sourceNorm = normalizeThreadPath(options.sourceSessionFile);
	const cleanName = options.name.replace(/[\r\n]+/g, " ").trim() || "Forked session";
	if (!sourceNorm || !existsSync(sourceNorm)) return { ok: false, name: cleanName, error: "Source session file not found on disk" };
	try {
		const newSessionPath = options.entryId
			? SessionManager.open(sourceNorm, options.sessionDir).createBranchedSession(options.entryId)
			: SessionManager.forkFrom(sourceNorm, options.targetCwd, options.sessionDir).getSessionFile();
		if (!newSessionPath || !existsSync(newSessionPath)) return { ok: false, name: cleanName, error: "Failed to write branched session file" };

		const raw = normalizeLineEndings(stripUtf8Bom(readFileSync(newSessionPath, "utf8")));
		const nl = raw.indexOf("\n");
		try {
			const header = JSON.parse(nl === -1 ? raw : raw.slice(0, nl)) as Obj;
			if (header.type === "session") {
				header.cwd = options.targetCwd;
				header.parentSession = sourceNorm;
				writeFileSync(newSessionPath, `${JSON.stringify(header)}${nl === -1 ? "" : raw.slice(nl)}`, "utf8");
			}
		} catch {}
		try { SessionManager.open(newSessionPath, options.sessionDir).appendSessionInfo(cleanName); } catch {}
		if (options.store) {
			upsertThreadMetadata(options.store, newSessionPath, {
				name: cleanName, kind: "fork", parentSessionPath: sourceNorm,
				sourceCheckpointId: options.sourceCheckpointId, worktreeBranch: options.worktreeBranch, worktreePath: options.worktreePath,
			}, options.storePath);
		}
		return { ok: true, sessionPath: normalizeThreadPath(newSessionPath), name: cleanName };
	} catch (err) {
		return { ok: false, name: cleanName, error: err instanceof Error ? err.message : String(err) };
	}
}

export function createFreshThreadSession(options: {
	name: string; targetCwd: string; sessionDir?: string;
	worktreeBranch?: string; worktreePath?: string; store?: PersistedThreadStore; storePath?: string;
}): { ok: boolean; sessionPath?: string; name: string; error?: string } {
	const cleanName = options.name.replace(/[\r\n]+/g, " ").trim() || "New thread";
	try {
		const fresh = SessionManager.create(options.targetCwd, options.sessionDir);
		fresh.appendSessionInfo(cleanName);
		const rawPath = fresh.getSessionFile();
		const header = fresh.getHeader();
		if (!rawPath) return { ok: false, name: cleanName, error: "Could not allocate new session file path" };
		if (!header) return { ok: false, name: cleanName, error: "Could not construct session header" };
		mkdirSync(dirname(rawPath), { recursive: true });
		writeFileSync(rawPath, `${[JSON.stringify({ ...header, cwd: options.targetCwd }), ...fresh.getEntries().map((e) => JSON.stringify(e))].join("\n")}\n`, "utf8");
		const normPath = normalizeThreadPath(rawPath);
		if (options.store) {
			upsertThreadMetadata(options.store, normPath, { name: cleanName, kind: "main", worktreeBranch: options.worktreeBranch, worktreePath: options.worktreePath }, options.storePath);
		}
		return { ok: true, sessionPath: normPath, name: cleanName };
	} catch (err) {
		return { ok: false, name: cleanName, error: err instanceof Error ? err.message : String(err) };
	}
}

const STATUS_PRIORITY: Partial<Record<ThreadStatus, number>> = { blocked: 5, working: 4, error: 3, done: 2, idle: 1 };

export function resolveCurrentProjectRoot(nodes: readonly ThreadNode[], currentCwd?: string): string {
	const cur = nodes.find((n) => n.isCurrent && n.kind !== "project");
	return cur?.projectRoot || (cur?.cwd ? resolveProjectRoot(cur.cwd) : currentCwd ? resolveProjectRoot(currentCwd) : "");
}

function buildThreadAdjacency(nodes: readonly ThreadNode[]) {
	const byPath = new Map(nodes.map((n) => [n.sessionPath, n]));
	const childrenByParent = new Map<string, ThreadNode[]>();
	const roots: ThreadNode[] = [];
	for (const n of nodes) {
		const p = n.parentSessionPath;
		if (p && p !== n.sessionPath && byPath.has(p)) pushTo(childrenByParent, p, n);
		else roots.push(n);
	}
	return { byPath, childrenByParent, roots };
}

function flattenGroupTree(opts: {
	prefixKey: string; roots: readonly ThreadNode[]; childrenByParent: Map<string, ThreadNode[]>;
	rootProjectFor: (r: ThreadNode) => string; currentProjectRoot: string; activityMs: (n: ThreadNode) => number;
	trackStatus: boolean; collapsedPaths?: ReadonlySet<string>;
	visit: (node: ThreadNode, depth: number, anc: boolean[], isLast: boolean) => void; out: ThreadNode[];
}): void {
	const collect = (node: ThreadNode, acc: ThreadNode[], seen = new Set<string>()) => {
		if (seen.has(node.sessionPath)) return;
		seen.add(node.sessionPath); acc.push(node);
		for (const k of opts.childrenByParent.get(node.sessionPath) ?? []) collect(k, acc, seen);
	};
	interface Bucket {
		projectRoot: string; roots: ThreadNode[]; allThreads: ThreadNode[]; hasCurrent: boolean;
		maxMs: number; minCreatedMs: number; bestStatus: ThreadStatus; explicitName?: string;
	}
	const buckets = new Map<string, Bucket>();
	for (const root of opts.roots) {
		const projRoot = opts.rootProjectFor(root);
		let b = buckets.get(projRoot);
		if (!b) {
			b = {
				projectRoot: projRoot, roots: [], allThreads: [],
				hasCurrent: Boolean(opts.currentProjectRoot && projRoot === opts.currentProjectRoot),
				maxMs: 0, minCreatedMs: Infinity, bestStatus: "parked", explicitName: root.projectName,
			};
			buckets.set(projRoot, b);
		}
		b.roots.push(root);
		const sub: ThreadNode[] = [];
		collect(root, sub);
		for (const item of sub) {
			b.allThreads.push(item);
			if (opts.trackStatus && item.isCurrent) b.hasCurrent = true;
			const ms = opts.activityMs(item);
			if (ms > b.maxMs) b.maxMs = ms;
			if (item.createdMs < b.minCreatedMs) b.minCreatedMs = item.createdMs;
			if (opts.trackStatus && (STATUS_PRIORITY[item.status] ?? 0) > (STATUS_PRIORITY[b.bestStatus] ?? 0)) b.bestStatus = item.status;
		}
	}

	const displayNames = buildProjectDisplayNames(buckets.keys());
	const ordered = Array.from(buckets.values()).sort((a, b) =>
		a.hasCurrent !== b.hasCurrent ? (a.hasCurrent ? -1 : 1) :
		a.maxMs !== b.maxMs ? b.maxMs - a.maxMs :
		(displayNames.get(a.projectRoot) ?? a.explicitName ?? a.projectRoot).localeCompare(displayNames.get(b.projectRoot) ?? b.explicitName ?? b.projectRoot),
	);
	for (const b of ordered) {
		const projName = displayNames.get(b.projectRoot) ?? b.explicitName ?? basename(b.projectRoot) ?? b.projectRoot;
		const groupKey = `${opts.prefixKey}${b.projectRoot}`;
		opts.out.push({
			id: groupKey, sessionPath: groupKey, kind: "project", name: projName, status: b.bestStatus, resolved: false,
			cwd: b.projectRoot, projectRoot: b.projectRoot, projectName: projName, isCurrent: false, depth: 0, prefix: "",
			hasChildren: b.allThreads.length > 0, childCount: b.allThreads.length,
			messageCount: b.allThreads.reduce((s, t) => s + (t.messageCount || 0), 0),
			createdMs: Number.isFinite(b.minCreatedMs) ? b.minCreatedMs : b.maxMs, modifiedMs: b.maxMs, isSynthetic: true,
		});
		if (!opts.collapsedPaths?.has(groupKey)) b.roots.forEach((r, i) => opts.visit(r, 1, [], i === b.roots.length - 1));
	}
}

export function getVisibleThreadNodes(
	nodes: readonly ThreadNode[],
	filter: ThreadFilter,
	collapsedPaths?: ReadonlySet<string>,
	currentCwd?: string,
): ThreadNode[] {
	const normFilter = normalizeThreadFilter(filter);
	const realNodes = nodes.filter((n) => n.kind !== "project");
	const currentProjectRoot = resolveCurrentProjectRoot(realNodes, currentCwd);
	const out: ThreadNode[] = [];
	const visited = new Set<string>();

	const makeVisitor = (childrenByParent: Map<string, ThreadNode[]>, reuseUnchanged: boolean) => {
		const visit = (node: ThreadNode, depth: number, anc: boolean[], isLast: boolean) => {
			if (visited.has(node.sessionPath)) return;
			visited.add(node.sessionPath);
			const prefix = treePrefix(depth, anc, isLast);
			const kids = (childrenByParent.get(node.sessionPath) ?? []).filter((k) => !visited.has(k.sessionPath));
			const hasChildren = kids.length > 0;
			out.push(
				reuseUnchanged && node.depth === depth && node.prefix === prefix && node.hasChildren === hasChildren && node.childCount === kids.length
					? node
					: { ...node, depth, prefix, hasChildren, childCount: kids.length },
			);
			if (collapsedPaths?.has(node.sessionPath) && hasChildren) return;
			const nextAnc = depth > 0 ? [...anc, !isLast] : [];
			kids.forEach((k, i) => visit(k, depth + 1, nextAnc, i === kids.length - 1));
		};
		return visit;
	};

	if (normFilter === "history") {
		const resolvedNodes = realNodes.filter((n) => n.resolved);
		if (!resolvedNodes.length) return [];
		const { childrenByParent, roots } = buildThreadAdjacency(resolvedNodes);
		const actCache = new Map<string, number>();
		const histAct = (n: ThreadNode, seen = new Set<string>()): number => {
			if (actCache.has(n.sessionPath)) return actCache.get(n.sessionPath)!;
			const base = Math.max(n.resolvedAt ?? 0, n.modifiedMs);
			if (seen.has(n.sessionPath)) return base;
			seen.add(n.sessionPath);
			let best = base;
			for (const k of childrenByParent.get(n.sessionPath) ?? []) best = Math.max(best, histAct(k, seen));
			actCache.set(n.sessionPath, best);
			return best;
		};
		const cmpHist = (a: ThreadNode, b: ThreadNode) =>
			histAct(b) - histAct(a) || Math.max(b.resolvedAt ?? 0, b.modifiedMs) - Math.max(a.resolvedAt ?? 0, a.modifiedMs) || b.modifiedMs - a.modifiedMs || a.name.localeCompare(b.name);
		roots.sort(cmpHist);
		for (const kids of childrenByParent.values()) kids.sort(cmpHist);

		const knownRoots = new Set<string>();
		addKnownRoots(knownRoots, [currentCwd, ...realNodes.map((n) => n.projectRoot || n.cwd)]);
		flattenGroupTree({
			prefixKey: "history:project:", roots, childrenByParent, currentProjectRoot, collapsedPaths, out,
			rootProjectFor: (r) => r.projectRoot || resolveProjectRoot(r.cwd, knownRoots) || normalizeThreadPath(r.cwd) || "default",
			activityMs: (n) => Math.max(n.resolvedAt ?? 0, n.modifiedMs),
			trackStatus: false,
			visit: makeVisitor(childrenByParent, false),
		});
		return out;
	}

	const allByPath = new Map(realNodes.map((n) => [n.sessionPath, n]));
	const activeSet = new Set(realNodes.filter((n) => !n.resolved || n.isCurrent).map((n) => n.sessionPath));
	for (const n of realNodes) {
		if (!n.isCurrent) continue;
		let p = n.parentSessionPath;
		const guard = new Set([n.sessionPath]);
		while (p && !guard.has(p)) {
			guard.add(p);
			const parentNode = allByPath.get(p);
			if (!parentNode) break;
			activeSet.add(parentNode.sessionPath);
			p = parentNode.parentSessionPath;
		}
	}
	const activeNodes = realNodes.filter((n) => activeSet.has(n.sessionPath));
	if (!activeNodes.length) return [];
	const { childrenByParent, roots } = buildThreadAdjacency(activeNodes);
	const knownRoots = new Set<string>();
	addKnownRoots(knownRoots, roots.map((r) => r.projectRoot || r.cwd));
	const rootProjectFor = (r: ThreadNode) => r.projectRoot || resolveProjectRoot(r.cwd, knownRoots) || normalizeThreadPath(r.cwd) || "default";
	const visit = makeVisitor(childrenByParent, true);

	if (normFilter === "project") {
		const scoped = currentProjectRoot ? roots.filter((r) => rootProjectFor(r) === currentProjectRoot) : roots;
		scoped.forEach((r, i) => visit(r, 0, [], i === scoped.length - 1));
		return out;
	}

	flattenGroupTree({
		prefixKey: "project:", roots, childrenByParent, rootProjectFor, currentProjectRoot, collapsedPaths, out,
		activityMs: (n) => n.modifiedMs,
		trackStatus: true,
		visit,
	});
	return out;
}

export function findNextThread(visibleNodes: readonly ThreadNode[], currentSessionPath: string | undefined, delta: -1 | 1): ThreadNode | undefined {
	const threads = visibleNodes.filter((n) => n.kind !== "project");
	if (!threads.length) return undefined;
	const norm = normalizeThreadPath(currentSessionPath);
	let idx = norm ? threads.findIndex((n) => n.sessionPath === norm) : threads.findIndex((n) => n.isCurrent);
	if (idx < 0) idx = threads.findIndex((n) => n.isCurrent);
	return threads[((idx < 0 ? 0 : idx) + delta + threads.length) % threads.length];
}

export function findParentThread(allNodes: readonly ThreadNode[], currentSessionPath: string | undefined): ThreadNode | undefined {
	const real = allNodes.filter((n) => n.kind !== "project");
	const norm = normalizeThreadPath(currentSessionPath);
	const cur = (norm ? real.find((n) => n.sessionPath === norm) : undefined) ?? real.find((n) => n.isCurrent);
	return cur?.parentSessionPath ? real.find((n) => n.sessionPath === cur.parentSessionPath) : undefined;
}

export function findAttentionThread(allNodes: readonly ThreadNode[], currentSessionPath: string | undefined): ThreadNode | undefined {
	const norm = normalizeThreadPath(currentSessionPath);
	const active = allNodes.filter((n) => n.kind !== "project" && !n.resolved && !n.isCurrent && (!norm || n.sessionPath !== norm));
	for (const status of ["blocked", "error", "done", "working"] as const) {
		const hit = active.find((n) => n.status === status);
		if (hit) return hit;
	}
	return undefined;
}

export function getBulkResolvableChildThreads(allNodes: readonly ThreadNode[], parentSessionPath: string | undefined): ThreadNode[] {
	const norm = normalizeThreadPath(parentSessionPath);
	if (!norm) return [];
	const real = allNodes.filter((n) => n.kind !== "project");
	const descendants = new Set<string>();
	let grew = true;
	while (grew) {
		grew = false;
		for (const n of real) {
			if (!descendants.has(n.sessionPath) && (n.parentSessionPath === norm || (n.parentSessionPath && descendants.has(n.parentSessionPath)))) {
				descendants.add(n.sessionPath);
				grew = true;
			}
		}
	}
	return real.filter((n) => descendants.has(n.sessionPath) && !n.resolved && !n.isCurrent && n.status !== "working" && n.status !== "blocked");
}

export interface SubagentRuntimeInfo { isSubagent: boolean; subagentId?: string; depth: number; }
export function detectSubagentContext(env: NodeJS.ProcessEnv = process.env): SubagentRuntimeInfo {
	const subagentId = trimStr(env.PI_SUBAGENT_ID);
	const rawDepth = env.PI_SUBAGENT_DEPTH?.trim();
	const depth = rawDepth !== undefined && /^\d+$/.test(rawDepth) ? Number.parseInt(rawDepth, 10) : 0;
	return { isSubagent: Boolean(subagentId) || depth > 0, subagentId, depth };
}
export interface SharedThreadsLeaderInfo {
	isLeader: boolean; siblingPaneCount: number; leaderPaneId?: string; tabId?: string; workspaceId?: string; leaderSessionPath?: string;
}

const LEADER_KIND_RANK: Partial<Record<ThreadKind, number>> = { main: 0, fork: 1, subagent: 3 };

export function resolveSharedThreadsLeader(
	snapshot: HerdrSnapshot | null | undefined,
	currentPaneId: string | undefined,
	allNodes?: readonly ThreadNode[],
): SharedThreadsLeaderInfo {
	const curPane = trimStr(currentPaneId);
	const myPane = snapshot && curPane ? snapshot.panes.find((p) => p.pane_id === curPane) : undefined;
	if (!snapshot || !curPane || !myPane?.tab_id) return { isLeader: true, siblingPaneCount: 1 };

	const nodeByPaneId = new Map<string, ThreadNode>();
	for (const n of allNodes ?? []) {
		if (n.kind !== "project" && n.paneId && !nodeByPaneId.has(n.paneId)) nodeByPaneId.set(n.paneId, n);
	}
	const isPiPane = (p: HerdrPaneSnapshot) => p.pane_id === curPane || Boolean(p.agent) || Boolean(p.agent_session?.value) || nodeByPaneId.has(p.pane_id);
	const piTabPanes = snapshot.panes.map((pane, idx) => ({ pane, idx })).filter(({ pane }) => pane.tab_id === myPane.tab_id && isPiPane(pane));
	const kindRank = (id: string) => LEADER_KIND_RANK[nodeByPaneId.get(id)?.kind ?? "project"] ?? 2;
	if (piTabPanes.length > 1) {
		piTabPanes.sort((a, b) =>
			kindRank(a.pane.pane_id) - kindRank(b.pane.pane_id) ||
			(nodeByPaneId.get(a.pane.pane_id)?.depth ?? 0) - (nodeByPaneId.get(b.pane.pane_id)?.depth ?? 0) ||
			a.idx - b.idx,
		);
	}
	const leader = piTabPanes[0]?.pane ?? myPane;
	return {
		isLeader: leader.pane_id === curPane,
		siblingPaneCount: Math.max(1, piTabPanes.length),
		leaderPaneId: leader.pane_id,
		tabId: myPane.tab_id,
		workspaceId: myPane.workspace_id,
		leaderSessionPath: normalizeThreadPath(leader.agent_session?.value) || nodeByPaneId.get(leader.pane_id)?.sessionPath,
	};
}

export interface ThreadAttentionCounts {
	active: number; projectActive: number; working: number; blocked: number; done: number; resolved: number; firstBlockedName?: string;
}

export function countThreadAttention(nodes: readonly ThreadNode[], currentCwd?: string): ThreadAttentionCounts {
	let active = 0, projectActive = 0, working = 0, blocked = 0, done = 0, resolved = 0;
	let firstBlockedName: string | undefined;
	const realNodes = nodes.filter((n) => n.kind !== "project");
	const curProjRoot = resolveCurrentProjectRoot(realNodes, currentCwd);
	const activeByPath = new Map(realNodes.filter((n) => !n.resolved).map((n) => [n.sessionPath, n]));
	const cache = new Map<string, string>();
	const lineageProj = (n: ThreadNode, seen = new Set<string>()): string => {
		if (cache.has(n.sessionPath)) return cache.get(n.sessionPath)!;
		const fallback = n.projectRoot || resolveProjectRoot(n.cwd);
		if (seen.has(n.sessionPath)) return fallback;
		seen.add(n.sessionPath);
		const parent = n.parentSessionPath ? activeByPath.get(n.parentSessionPath) : undefined;
		const res = parent ? lineageProj(parent, seen) : fallback;
		cache.set(n.sessionPath, res);
		return res;
	};
	for (const n of realNodes) {
		if (n.resolved) { resolved++; continue; }
		active++;
		if (!curProjRoot || lineageProj(n) === curProjRoot) projectActive++;
		if (n.status === "working") working++;
		if (n.status === "blocked") { blocked++; if (!firstBlockedName && !n.isCurrent) firstBlockedName = n.name; }
		if (n.status === "done" && !n.isCurrent) done++;
	}
	return { active, projectActive, working, blocked, done, resolved, firstBlockedName };
}

export function slugifyBranchName(raw: string, prefix = "fork"): string {
	const cleaned = raw.toLowerCase().replace(/[^a-z0-9_-]+/g, "-").replace(/-+/g, "-").replace(/^-+|-+$/g, "").slice(0, 48);
	const base = cleaned || `session-${Date.now().toString(36).slice(-4)}`;
	const dup = `${prefix}-`;
	return base.startsWith(dup) ? `${prefix}/${base.slice(dup.length) || "session"}` : `${prefix}/${base}`;
}

export function formatDisplayDir(absPath: string, home = homedir()): string {
	const toSlash = (p: string) => normalizeWslPath(p).replace(/\\/g, "/").replace(/\/+$/, "") || "/";
	const norm = toSlash(absPath);
	const normHome = toSlash(home);
	if (normHome) {
		const isWin = process.platform === "win32";
		const cmp = (a: string, b: string) => (isWin ? a.toLowerCase() === b.toLowerCase() : a === b);
		const starts = (a: string, b: string) => (isWin ? a.toLowerCase().startsWith(b.toLowerCase()) : a.startsWith(b));
		if (cmp(norm, normHome)) return "~";
		if (starts(norm, `${normHome}/`)) return `~/${norm.slice(normHome.length + 1)}`;
	}
	return norm;
}

export function resolveBaseDirectory(rawInput: string | undefined, fallbackCwd: string, home = homedir()): { ok: boolean; path: string; error?: string } {
	const trimmed = (rawInput ?? "").trim();
	const resolved = resolve(fallbackCwd, trimmed ? expandTilde(trimmed, home) : fallbackCwd);
	const st = safeStat(resolved);
	if (!st) return { ok: false, path: resolved, error: `Directory not found: ${formatDisplayDir(resolved, home)}` };
	return st.isDirectory() ? { ok: true, path: resolved } : { ok: false, path: resolved, error: `Not a directory: ${formatDisplayDir(resolved, home)}` };
}

export function listDirectoryCompletions(rawInput: string, fallbackCwd: string, home = homedir()): string[] {
	const trimmed = rawInput.trim();
	const useTilde = trimmed === "~" || trimmed.startsWith("~/");
	const expanded = !trimmed
		? (fallbackCwd.endsWith("/") ? fallbackCwd : `${fallbackCwd}/`)
		: trimmed === "~" ? `${home}/` : trimmed.startsWith("~/") ? join(home, trimmed.slice(2)) + (trimmed.endsWith("/") ? "/" : "") : normalizeWslPath(trimmed);
	const abs = resolve(fallbackCwd, expanded) + (expanded.endsWith("/") && expanded !== "/" ? "/" : "");
	const endsWithSlash = abs.endsWith("/");
	const parentDir = endsWithSlash ? abs.replace(/\/+$/, "") || "/" : dirname(abs);
	const prefix = endsWithSlash ? "" : basename(abs);
	const prefixLower = prefix.toLowerCase();
	const includeHidden = prefix.startsWith(".");
	try {
		return readdirSync(parentDir, { withFileTypes: true })
			.filter((e) => (includeHidden || !e.name.startsWith(".")) && e.name.toLowerCase().startsWith(prefixLower) && isDirEntry(parentDir, e))
			.map((e) => { const full = join(parentDir, e.name); return useTilde ? formatDisplayDir(full, home) : full; })
			.sort((a, b) => a.localeCompare(b));
	} catch {
		return [];
	}
}

const SKIP_FUZZY_DIR_NAMES = new Set(["node_modules", ".git", "dist", "build", "target", ".next", ".nuxt", ".cache", "vendor", "__pycache__", ".venv", "venv", "coverage"]);
const WORKSPACE_CONTAINER_NAMES = ["Repositories", "Projects", "projects", "Code", "code", "dev", "src", "workspace", "work", "repos"];
const dirPoolCache = new Map<string, { at: number; dirs: string[] }>();
const DIR_POOL_TTL_MS = 8_000;

function readChildDirs(parentDir: string, includeHidden = false): string[] {
	try {
		return readdirSync(parentDir, { withFileTypes: true })
			.filter((e) => (includeHidden || !e.name.startsWith(".")) && !SKIP_FUZZY_DIR_NAMES.has(e.name) && isDirEntry(parentDir, e))
			.map((e) => join(parentDir, e.name));
	} catch {
		return [];
	}
}

function getFuzzyDirPool(currentCwd: string, home: string): string[] {
	const key = `${currentCwd}::${home}`;
	const cached = dirPoolCache.get(key);
	if (cached && Date.now() - cached.at < DIR_POOL_TTL_MS) return cached.dirs;
	const seen = new Set<string>();
	const add = (p: string | undefined) => { if (p) seen.add(trimSlashes(p)); };
	add(currentCwd);
	const parent = dirname(currentCwd);
	if (parent && parent !== currentCwd) readChildDirs(parent).forEach(add);
	readChildDirs(currentCwd).forEach(add);
	if (home) {
		add(home);
		for (const dot of [".dotfiles", ".config"]) if (existsSync(join(home, dot))) add(join(home, dot));
		readChildDirs(home).forEach(add);
		for (const name of WORKSPACE_CONTAINER_NAMES) {
			const root = join(home, name);
			if (existsSync(root)) { add(root); readChildDirs(root).forEach(add); }
		}
	}
	const dirs = Array.from(seen);
	dirPoolCache.set(key, { at: Date.now(), dirs });
	return dirs;
}

export function fuzzyFindDirectories(rawQuery: string, currentCwd: string, options?: { extraDirs?: readonly string[]; home?: string; limit?: number }): string[] {
	const home = options?.home ?? homedir();
	const limit = options?.limit ?? 8;
	const trimmed = rawQuery.trim();
	const curNorm = trimSlashes(currentCwd);
	const curDisplay = formatDisplayDir(curNorm, home);
	const pool = new Set<string>(getFuzzyDirPool(curNorm, home));
	for (const d of options?.extraDirs ?? []) if (d) pool.add(trimSlashes(d));

	const looksLikePath = /^[~./]/.test(trimmed) || trimmed.includes("/");
	if (looksLikePath) {
		const abs = resolve(curNorm, expandTilde(trimmed, home));
		const endsWithSlash = trimmed.endsWith("/");
		const scanDir = endsWithSlash ? abs : dirname(abs);
		if (existsSync(scanDir)) {
			pool.add(scanDir.replace(/\/+$/, "") || "/");
			readChildDirs(scanDir, !endsWithSlash && basename(abs).startsWith(".")).forEach((d) => pool.add(d));
		}
		if (!endsWithSlash && safeStat(abs)?.isDirectory()) {
			pool.add(abs.replace(/\/+$/, "") || "/");
			readChildDirs(abs).forEach((d) => pool.add(d));
		}
	}

	const items = Array.from(pool, (abs) => ({ abs, display: formatDisplayDir(abs, home), base: basename(abs) || abs }));
	if (!trimmed) {
		return items
			.sort((a, b) => (a.abs === curNorm ? -1 : b.abs === curNorm ? 1 : (dirname(a.abs) === dirname(curNorm) ? 0 : 1) - (dirname(b.abs) === dirname(curNorm) ? 0 : 1) || a.display.localeCompare(b.display)))
			.slice(0, limit)
			.map((x) => x.display);
	}

	const qLower = trimmed.toLowerCase();
	const qNormDisplay = looksLikePath ? formatDisplayDir(resolve(curNorm, expandTilde(trimmed, home)), home) : trimmed;
	const qNormLower = qNormDisplay.toLowerCase();
	const scored: Array<{ display: string; score: number }> = [];
	for (const item of items) {
		const dispLower = item.display.toLowerCase();
		const baseLower = item.base.toLowerCase();
		const pathHit = fuzzyMatch(trimmed, item.display);
		const normHit = qNormDisplay !== trimmed ? fuzzyMatch(qNormDisplay, item.display) : pathHit;
		const baseHit = !looksLikePath ? fuzzyMatch(trimmed, item.base) : { matches: false, score: 0 };
		if (!pathHit.matches && !normHit.matches && !baseHit.matches) continue;
		let best = Math.min(pathHit.matches ? pathHit.score : Infinity, normHit.matches ? normHit.score : Infinity, baseHit.matches ? baseHit.score - 40 : Infinity);
		if (dispLower === qLower || dispLower === qNormLower) best -= 200;
		else if (baseLower === qLower) best -= 160;
		else if (baseLower.startsWith(qLower)) best -= 100;
		else if (dispLower.startsWith(qLower) || dispLower.startsWith(qNormLower)) best -= 80;
		else if (baseLower.includes(qLower)) best -= 50;
		if (item.display === curDisplay) best -= 5;
		scored.push({ display: item.display, score: best });
	}
	return scored.sort((a, b) => a.score - b.score || a.display.length - b.display.length || a.display.localeCompare(b.display)).slice(0, limit).map((x) => x.display);
}
