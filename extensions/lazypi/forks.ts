import { basename, resolve } from "node:path";
import { SessionManager, type SessionInfo } from "@earendil-works/pi-coding-agent";
import { CheckpointStore } from "./checkpoints.ts";
import { normalizeWslPath } from "./terminal.ts";
import { scanSessionsInDir } from "./threads.ts";
import type { Checkpoint, ForkTreeNode } from "./types.ts";

function normalizeSessionPath(p: string | undefined): string {
	if (!p) return "";
	const normalized = normalizeWslPath(p);
	try {
		return resolve(normalized);
	} catch {
		return normalized;
	}
}

function summarizeSessionName(info: Pick<SessionInfo, "name" | "firstMessage" | "path">): string {
	const explicit = info.name?.trim();
	if (explicit) return explicit;
	const first = info.firstMessage.replace(/\s+/g, " ").trim();
	if (first) return first.length > 44 ? `${first.slice(0, 41)}…` : first;
	return basename(info.path, ".jsonl") || "Untitled session";
}

/**
 * Build a hierarchical fork tree from Pi SessionInfo records using `parentSessionPath`.
 * Includes the active session's entire fork lineage (ancestors, siblings, descendants)
 * plus any other multi-session fork trees in the same workspace.
 */
export function buildForkTree(
	sessions: readonly SessionInfo[],
	options?: {
		currentSessionFile?: string;
		currentSessionId?: string;
		currentSessionName?: string;
	},
): ForkTreeNode[] {
	const currentPath = normalizeSessionPath(options?.currentSessionFile);
	const currentId = options?.currentSessionId;

	const byPath = new Map<string, SessionInfo>();
	const childrenByParent = new Map<string, SessionInfo[]>();
	for (const s of sessions) {
		const norm = normalizeSessionPath(s.path);
		byPath.set(norm, s);
	}
	for (const s of sessions) {
		const parentNorm = normalizeSessionPath(s.parentSessionPath);
		if (parentNorm && byPath.has(parentNorm)) {
			const list = childrenByParent.get(parentNorm) ?? [];
			list.push(s);
			childrenByParent.set(parentNorm, list);
		}
	}
	const subtreeRecencyCache = new Map<string, number>();
	const subtreeRecencyMs = (normPath: string, seen = new Set<string>()): number => {
		if (subtreeRecencyCache.has(normPath)) return subtreeRecencyCache.get(normPath)!;
		if (seen.has(normPath)) return 0;
		seen.add(normPath);
		const info = byPath.get(normPath);
		if (!info) return 0;
		let best = info.modified.getTime();
		for (const child of childrenByParent.get(normPath) ?? []) {
			best = Math.max(best, subtreeRecencyMs(normalizeSessionPath(child.path), seen));
		}
		subtreeRecencyCache.set(normPath, best);
		return best;
	};

	for (const list of childrenByParent.values()) {
		list.sort((a, b) => {
			const ra = subtreeRecencyMs(normalizeSessionPath(a.path));
			const rb = subtreeRecencyMs(normalizeSessionPath(b.path));
			if (ra !== rb) return rb - ra;
			const ma = a.modified.getTime();
			const mb = b.modified.getTime();
			if (ma !== mb) return mb - ma;
			return b.created.getTime() - a.created.getTime();
		});
	}

	const rootOf = (s: SessionInfo): string => {
		let cur: SessionInfo | undefined = s;
		const seen = new Set<string>();
		while (cur) {
			const curNorm = normalizeSessionPath(cur.path);
			if (seen.has(curNorm)) break;
			seen.add(curNorm);
			const parentNorm = normalizeSessionPath(cur.parentSessionPath);
			if (!parentNorm || !byPath.has(parentNorm)) return curNorm;
			cur = byPath.get(parentNorm);
		}
		return normalizeSessionPath(s.path);
	};

	const currentMatch = sessions.find(
		(s) =>
			(currentPath && normalizeSessionPath(s.path) === currentPath) ||
			(currentId && s.id === currentId),
	);
	const currentRoot = currentMatch ? rootOf(currentMatch) : undefined;

	// Collect all root paths that have >= 2 sessions in their tree, plus the current session's root
	const rootGroups = new Map<string, SessionInfo[]>();
	for (const s of sessions) {
		const r = rootOf(s);
		const arr = rootGroups.get(r) ?? [];
		arr.push(s);
		rootGroups.set(r, arr);
	}

	const orderedRoots = [...rootGroups.entries()]
		.filter(([r, arr]) => r === currentRoot || arr.length > 1)
		.sort((a, b) => {
			const aMod = Math.max(...a[1].map((x) => x.modified.getTime()));
			const bMod = Math.max(...b[1].map((x) => x.modified.getTime()));
			return bMod - aMod;
		})
		.map(([r]) => r);

	const nodes: ForkTreeNode[] = [];

	const emitSubtree = (
		info: SessionInfo,
		depth: number,
		ancestorGuides: boolean[],
		isLastChild: boolean,
	) => {
		const norm = normalizeSessionPath(info.path);
		const isCurrent = Boolean(
			(currentPath && norm === currentPath) || (currentId && info.id === currentId),
		);
		let prefix = "";
		if (depth > 0) {
			const lead = ancestorGuides.map((hasMore) => (hasMore ? "│ " : "  ")).join("");
			prefix = `${lead}${isLastChild ? "└─ " : "├─ "}`;
		}
		nodes.push({
			path: info.path,
			id: info.id,
			name: summarizeSessionName(info),
			explicitName: info.name?.trim() || undefined,
			parentSessionPath: info.parentSessionPath,
			createdMs: info.created.getTime(),
			modifiedMs: info.modified.getTime(),
			messageCount: info.messageCount,
			firstMessage: info.firstMessage,
			depth,
			prefix,
			isCurrent,
		});
		const children = childrenByParent.get(norm) ?? [];
		const nextGuides = depth === 0 ? [] : [...ancestorGuides, !isLastChild];
		for (let i = 0; i < children.length; i++) {
			emitSubtree(children[i]!, depth + 1, nextGuides, i === children.length - 1);
		}
	};

	for (const r of orderedRoots) {
		const rootInfo = byPath.get(r);
		if (rootInfo) emitSubtree(rootInfo, 0, [], true);
	}

	if (!currentMatch && (currentPath || currentId || options?.currentSessionName)) {
		const now = Date.now();
		nodes.unshift({
			path: options?.currentSessionFile ?? "",
			id: currentId ?? "current",
			name: options?.currentSessionName?.trim() || "Current session (unsaved)",
			explicitName: options?.currentSessionName?.trim() || undefined,
			createdMs: now,
			modifiedMs: now,
			messageCount: 0,
			firstMessage: "",
			depth: 0,
			prefix: "",
			isCurrent: true,
			isSynthetic: true,
		});
	}

	return nodes;
}

export async function listForkTreeForSession(options: {
	cwd: string;
	sessionDir?: string;
	currentSessionFile?: string;
	currentSessionId?: string;
	currentSessionName?: string;
}): Promise<ForkTreeNode[]> {
	try {
		const sessions = options.sessionDir
			? await scanSessionsInDir(options.sessionDir)
			: await SessionManager.list(options.cwd, options.sessionDir);
		return buildForkTree(sessions, {
			currentSessionFile: options.currentSessionFile,
			currentSessionId: options.currentSessionId,
			currentSessionName: options.currentSessionName,
		});
	} catch {
		return buildForkTree([], {
			currentSessionFile: options.currentSessionFile,
			currentSessionId: options.currentSessionId,
			currentSessionName: options.currentSessionName,
		});
	}
}

const previewCache = new Map<string, { modifiedMs: number; checkpoints: Checkpoint[] }>();
const MAX_PREVIEW_CACHE = 24;

export function loadForkPreviewCheckpoints(sessionPath: string, modifiedMs = 0): Checkpoint[] {
	if (!sessionPath) return [];
	const cached = previewCache.get(sessionPath);
	if (cached && cached.modifiedMs === modifiedMs) {
		return cached.checkpoints;
	}
	try {
		const sm = SessionManager.open(sessionPath);
		const entries = sm.getBranch() as unknown as Array<Record<string, unknown>>;
		const store = new CheckpointStore();
		store.loadFromSessionEntries(entries);
		const checkpoints = store.getAll();
		if (!previewCache.has(sessionPath) && previewCache.size >= MAX_PREVIEW_CACHE) {
			const oldest = previewCache.keys().next().value;
			if (oldest !== undefined) previewCache.delete(oldest);
		}
		previewCache.set(sessionPath, { modifiedMs, checkpoints });
		return checkpoints;
	} catch {
		return [];
	}
}

export function renameForkSession(sessionPath: string, newName: string): boolean {
	const cleaned = newName.replace(/[\r\n]+/g, " ").trim();
	if (!sessionPath || !cleaned) return false;
	try {
		const sm = SessionManager.open(sessionPath);
		sm.appendSessionInfo(cleaned);
		previewCache.delete(sessionPath);
		return true;
	} catch {
		return false;
	}
}
