import { basename, resolve } from "node:path";
import { SessionManager, type SessionInfo } from "@earendil-works/pi-coding-agent";
import { CheckpointStore } from "./checkpoints.ts";
import { normalizeWslPath } from "./terminal.ts";
import { scanSessionsInDir } from "./threads.ts";
import type { Checkpoint, ForkTreeNode } from "./types.ts";

function normalizeSessionPath(p: string | undefined): string { if (!p) return ""; const normalized = normalizeWslPath(p); try { return resolve(normalized); } catch { return normalized; } }

function summarizeSessionName(info: Pick<SessionInfo, "name" | "firstMessage" | "path">): string { const explicit = info.name?.trim(); if (explicit) return explicit; const first = info.firstMessage.replace(/\s+/g, " ").trim(); if (!first) return basename(info.path, ".jsonl") || "Untitled session"; return first.length > 44 ? `${first.slice(0, 41)}…` : first; }

export function buildForkTree(sessions: readonly SessionInfo[], options?: { currentSessionFile?: string; currentSessionId?: string; currentSessionName?: string }): ForkTreeNode[] {
	const currentPath = normalizeSessionPath(options?.currentSessionFile); const currentId = options?.currentSessionId;
	const byPath = new Map<string, SessionInfo>(); const childrenByParent = new Map<string, SessionInfo[]>();
	for (const s of sessions) byPath.set(normalizeSessionPath(s.path), s);
	for (const s of sessions) { const parentNorm = normalizeSessionPath(s.parentSessionPath); if (parentNorm && byPath.has(parentNorm)) childrenByParent.set(parentNorm, [...(childrenByParent.get(parentNorm) ?? []), s]); }
	const recencyCache = new Map<string, number>();
	const subtreeRecencyMs = (normPath: string, seen = new Set<string>()): number => {
		if (recencyCache.has(normPath)) return recencyCache.get(normPath)!; if (seen.has(normPath)) return 0; seen.add(normPath);
		const info = byPath.get(normPath); if (!info) return 0;
		let best = info.modified.getTime(); for (const child of childrenByParent.get(normPath) ?? []) best = Math.max(best, subtreeRecencyMs(normalizeSessionPath(child.path), seen)); recencyCache.set(normPath, best); return best;
	};
	for (const list of childrenByParent.values()) list.sort((a, b) => {
		const diff = subtreeRecencyMs(normalizeSessionPath(b.path)) - subtreeRecencyMs(normalizeSessionPath(a.path)); if (diff !== 0) return diff;
		const modDiff = b.modified.getTime() - a.modified.getTime(); return modDiff !== 0 ? modDiff : b.created.getTime() - a.created.getTime();
	});
	const rootOf = (s: SessionInfo): string => {
		let cur: SessionInfo | undefined = s; const seen = new Set<string>();
		while (cur) {
			const curNorm = normalizeSessionPath(cur.path); if (seen.has(curNorm)) break; seen.add(curNorm);
			const parentNorm = normalizeSessionPath(cur.parentSessionPath); if (!parentNorm || !byPath.has(parentNorm)) return curNorm;
			cur = byPath.get(parentNorm);
		}
		return normalizeSessionPath(s.path);
	};
	const matchesCurrent = (s: SessionInfo) => Boolean((currentPath && normalizeSessionPath(s.path) === currentPath) || (currentId && s.id === currentId));
	const currentMatch = sessions.find(matchesCurrent); const currentRoot = currentMatch ? rootOf(currentMatch) : undefined;
	const rootGroups = new Map<string, SessionInfo[]>();
	for (const s of sessions) { const r = rootOf(s); rootGroups.set(r, [...(rootGroups.get(r) ?? []), s]); }
	const lastModified = (arr: SessionInfo[]) => Math.max(...arr.map((x) => x.modified.getTime()));
	const orderedRoots = [...rootGroups.entries()].filter(([r, arr]) => r === currentRoot || arr.length > 1).sort((a, b) => lastModified(b[1]) - lastModified(a[1])).map(([r]) => r);
	const nodes: ForkTreeNode[] = [];
	const emitSubtree = (info: SessionInfo, depth: number, ancestorGuides: boolean[], isLastChild: boolean) => {
		const norm = normalizeSessionPath(info.path); const prefix = depth > 0 ? `${ancestorGuides.map((hasMore) => (hasMore ? "│ " : "  ")).join("")}${isLastChild ? "└─ " : "├─ "}` : "";
		nodes.push({
			path: info.path, id: info.id, name: summarizeSessionName(info), explicitName: info.name?.trim() || undefined, parentSessionPath: info.parentSessionPath,
			createdMs: info.created.getTime(), modifiedMs: info.modified.getTime(), messageCount: info.messageCount, firstMessage: info.firstMessage, depth, prefix,
			isCurrent: Boolean((currentPath && norm === currentPath) || (currentId && info.id === currentId)),
		});
		const children = childrenByParent.get(norm) ?? []; const nextGuides = depth === 0 ? [] : [...ancestorGuides, !isLastChild];
		for (let i = 0; i < children.length; i++) emitSubtree(children[i]!, depth + 1, nextGuides, i === children.length - 1);
	};
	for (const r of orderedRoots) { const rootInfo = byPath.get(r); if (rootInfo) emitSubtree(rootInfo, 0, [], true); }
	if (!currentMatch && (currentPath || currentId || options?.currentSessionName)) {
		const now = Date.now(); const name = options?.currentSessionName?.trim() || "Current session (unsaved)";
		nodes.unshift({ path: options?.currentSessionFile ?? "", id: currentId ?? "current", name, explicitName: options?.currentSessionName?.trim() || undefined, createdMs: now, modifiedMs: now, messageCount: 0, firstMessage: "", depth: 0, prefix: "", isCurrent: true, isSynthetic: true });
	}
	return nodes;
}

export async function listForkTreeForSession(options: { cwd: string; sessionDir?: string; currentSessionFile?: string; currentSessionId?: string; currentSessionName?: string }): Promise<ForkTreeNode[]> {
	const current = { currentSessionFile: options.currentSessionFile, currentSessionId: options.currentSessionId, currentSessionName: options.currentSessionName };
	try { return buildForkTree(options.sessionDir ? await scanSessionsInDir(options.sessionDir) : await SessionManager.list(options.cwd, options.sessionDir), current); }
	catch { return buildForkTree([], current); }
}

const previewCache = new Map<string, { modifiedMs: number; checkpoints: Checkpoint[] }>();
const MAX_PREVIEW_CACHE = 24;

export function loadForkPreviewCheckpoints(sessionPath: string, modifiedMs = 0): Checkpoint[] {
	if (!sessionPath) return [];
	const cached = previewCache.get(sessionPath); if (cached && cached.modifiedMs === modifiedMs) return cached.checkpoints;
	try {
		const sm = SessionManager.open(sessionPath); const store = new CheckpointStore();
		store.loadFromSessionEntries(sm.getBranch() as unknown as Array<Record<string, unknown>>);
		const checkpoints = store.getAll();
		if (!previewCache.has(sessionPath) && previewCache.size >= MAX_PREVIEW_CACHE) { const oldest = previewCache.keys().next().value; if (oldest !== undefined) previewCache.delete(oldest); }
		previewCache.set(sessionPath, { modifiedMs, checkpoints });
		return checkpoints;
	} catch { return []; }
}

export function renameForkSession(sessionPath: string, newName: string): boolean {
	const cleaned = newName.replace(/[\r\n]+/g, " ").trim();
	if (!sessionPath || !cleaned) return false;
	try { const sm = SessionManager.open(sessionPath); sm.appendSessionInfo(cleaned); previewCache.delete(sessionPath); return true; }
	catch { return false; }
}
