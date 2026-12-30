import { execFileSync } from "node:child_process"; import { readdirSync, statSync } from "node:fs"; import { homedir } from "node:os"; import { join, resolve } from "node:path"; import { LruCache, normalizeFsPath } from "./fs-utils.ts"; import { scoreFuzzyText } from "./text-utils.ts"; import type { FuzzyCommandSuggestion } from "./types.ts";

export interface AtTokenMatch {
	token: string; query: string; isQuoted: boolean;
}

export interface WorkspaceFileEntry {
	path: string; name: string; isDirectory: boolean; nameLower: string; pathLower: string; depth: number;
}

const SKIP_DIRS = new Set([
	".git",
	"node_modules",
	"dist",
	"build",
	"target",
	".next",
	".nuxt",
	".cache",
	"coverage",
	"__pycache__",
	".venv",
	"venv",
	".turbo",
]);

const INDEX_TTL_MS = 4_000; const MAX_INDEX_ENTRIES = 4_000; const MAX_WALK_DEPTH = 8; const WHITESPACE_RE = /\s/;

export function extractAtTokenBeforeCursor(beforeCursor: string): AtTokenMatch | null {
	const quotedMatch = beforeCursor.match(/(?:^|\s)(@"[^"]*)$/); if (quotedMatch) {
		const token = quotedMatch[1]!; return { token, query: token.slice(2), isQuoted: true };
	}

	const plainMatch = beforeCursor.match(/(?:^|\s)(@[^\s"]*)$/); if (plainMatch) {
		const token = plainMatch[1]!; return { token, query: token.slice(1), isQuoted: false };
	}

	return null;
}

function normalizeDisplayPath(raw: string): string {
	return raw.replace(/\\/g, "/").replace(/\/+/g, "/");
}

function formatAtValue(relPath: string, isDirectory: boolean, isQuoted: boolean, prefixStyle: "" | "./" | "~/"): { value: string; label: string } {
	const withPrefix = prefixStyle ? `${prefixStyle}${relPath}` : relPath; const display = isDirectory ? `${withPrefix}/` : withPrefix; const needsQuotes = isQuoted || WHITESPACE_RE.test(display); if (needsQuotes) {
		const value = isDirectory ? `@"${display}` : `@"${display}"`; return { value, label: `@${display}` };
	}
	return { value: `@${display}`, label: `@${display}` };
}

function formatDescription(relPath: string, isDirectory: boolean): string {
	const slashIdx = relPath.lastIndexOf("/"); const parent = slashIdx >= 0 ? relPath.slice(0, slashIdx) : ""; if (isDirectory) {
		return parent ? `dir · ${parent}/` : "directory";
	}
	return parent ? `${parent}/` : "file";
}

function buildEntry(relPath: string, isDirectory: boolean): WorkspaceFileEntry {
	const clean = normalizeDisplayPath(relPath).replace(/^\/+|\/+$/g, ""); const slashIdx = clean.lastIndexOf("/"); const name = slashIdx >= 0 ? clean.slice(slashIdx + 1) : clean; let depth = 0; for (let i = 0; i < clean.length; i++) {
		if (clean.charCodeAt(i) === 47) depth++;
	}
	return { path: clean, name, isDirectory, nameLower: name.toLowerCase(), pathLower: clean.toLowerCase(), depth };
}

function listWithFd(cwd: string): WorkspaceFileEntry[] | null {
	try {
		const out = execFileSync(
			"fd",
			[
				"--base-directory",
				cwd,
				"--max-results",
				String(MAX_INDEX_ENTRIES),
				"--type",
				"f",
				"--type",
				"d",
				"--follow",
				"--hidden",
				"--color",
				"never",
				"--exclude",
				".git",
				"--exclude",
				".git/*",
				"--exclude",
				".git/**",
				"--exclude",
				"node_modules",
				"--exclude",
				"node_modules/**",
			],
			{ encoding: "utf8", timeout: 350, maxBuffer: 4 * 1024 * 1024, stdio: ["ignore", "pipe", "ignore"] },
		); const entries: WorkspaceFileEntry[] = []; for (const rawLine of out.split("\n")) {
			const trimmed = rawLine.trim(); if (!trimmed) continue; const isDir = trimmed.endsWith("/") || trimmed.endsWith("\\"); const rel = isDir ? trimmed.slice(0, -1) : trimmed; if (!rel || rel === ".") continue; entries.push(buildEntry(rel, isDir));
		}
		return entries;
	} catch {
		return null;
	}
}

function walkWorkspaceSync(cwd: string): WorkspaceFileEntry[] {
	const entries: WorkspaceFileEntry[] = []; const queue: Array<{ abs: string; rel: string; depth: number }> = [{ abs: cwd, rel: "", depth: 0 }];

	while (queue.length > 0 && entries.length < MAX_INDEX_ENTRIES) {
		const cur = queue.shift()!; let dirents; try {
			dirents = readdirSync(cur.abs, { withFileTypes: true });
		} catch {
			continue;
		}
		for (const d of dirents) {
			if (entries.length >= MAX_INDEX_ENTRIES) break; const name = d.name; let isDir = d.isDirectory(); if (!isDir && d.isSymbolicLink()) {
				try {
					isDir = statSync(join(cur.abs, name)).isDirectory();
				} catch {
					continue;
				}
			}
			if (isDir && SKIP_DIRS.has(name)) continue; const rel = cur.rel ? `${cur.rel}/${name}` : name; entries.push(buildEntry(rel, isDir)); if (isDir && cur.depth + 1 < MAX_WALK_DEPTH) {
				queue.push({ abs: join(cur.abs, name), rel, depth: cur.depth + 1 });
			}
		}
	}
	return entries;
}

function listImmediateDir(absDir: string, relPrefix: string, includeHidden: boolean): WorkspaceFileEntry[] {
	let dirents; try {
		dirents = readdirSync(absDir, { withFileTypes: true });
	} catch {
		return [];
	}
	const out: WorkspaceFileEntry[] = []; for (const d of dirents) {
		const name = d.name; if (name === ".git") continue; if (!includeHidden && name.startsWith(".")) continue; let isDir = d.isDirectory(); if (!isDir && d.isSymbolicLink()) {
			try {
				isDir = statSync(join(absDir, name)).isDirectory();
			} catch {
				continue;
			}
		}
		const rel = relPrefix ? `${relPrefix}/${name}` : name; out.push(buildEntry(rel, isDir));
	}
	out.sort((a, b) => {
		if (a.isDirectory !== b.isDirectory) return a.isDirectory ? -1 : 1; return a.nameLower.localeCompare(b.nameLower);
	}); return out;
}

function rankedScore(
	query: string,
	target: string,
	weights: readonly [number, number, number, number],
	prefixFactor: number,
	subFactor: number,
): number | null {
	const score = scoreFuzzyText(query, target); if (score === null) return null; if (score === 0) return weights[0]; if (score < 10) return weights[1] + (target.length - query.length) * prefixFactor; if (score < 40) return weights[2] + target.indexOf(query) * subFactor; return weights[3] + score - 40;
}

function scoreFileEntry(entry: WorkspaceFileEntry, queryLower: string, scopedBaseLower: string | null): number | null {
	const targetName = scopedBaseLower ?? queryLower; let best = targetName ? rankedScore(targetName, entry.nameLower, [-220, -140, -90, 5], 0.5, 1.5) : null; if (scopedBaseLower === null) {
		const pathScore = rankedScore(queryLower, entry.pathLower, [-230, -155, -80, 50], 0.3, 0.5); if (pathScore !== null) best = Math.min(best ?? Infinity, pathScore);
	}
	return best === null ? null : best + (entry.isDirectory ? -14 : 0) + entry.depth * 3 + entry.path.length * 0.08;
}

function isHiddenPath(relPath: string): boolean {
	return relPath.split("/").some((seg) => seg.startsWith("."));
}

export class WorkspaceFileIndex {
	private readonly cache = new LruCache<string, { at: number; entries: WorkspaceFileEntry[] }>(8);

	invalidate(): void {
		this.cache.clear();
	}

	private getEntries(cwd: string): WorkspaceFileEntry[] {
		const now = Date.now(); const cacheKey = normalizeFsPath(cwd); const cached = this.cache.get(cacheKey); if (cached && cached.entries.length > 0 && now - cached.at < INDEX_TTL_MS) return cached.entries; const entries = listWithFd(cwd) ?? walkWorkspaceSync(cwd); this.cache.set(cacheKey, { at: now, entries }); return entries;
	}

	search(cwd: string, rawQuery: string, options?: { isQuoted?: boolean; limit?: number }): FuzzyCommandSuggestion[] {
		if (!cwd) return []; const limit = options?.limit ?? 10; const isQuoted = options?.isQuoted ?? false; const normalized = normalizeDisplayPath(rawQuery);

		let rootDir = cwd; let prefixStyle: "" | "./" | "~/" = ""; let cleanQuery = normalized;

		if (normalized.startsWith("~/")) {
			rootDir = homedir(); prefixStyle = "~/"; cleanQuery = normalized.slice(2);
		} else if (normalized === "~") {
			rootDir = homedir(); prefixStyle = "~/"; cleanQuery = "";
		} else if (normalized.startsWith("./")) {
			prefixStyle = "./"; cleanQuery = normalized.slice(2);
		}

		if (!cleanQuery) {
			const immediate = listImmediateDir(rootDir, "", false); return immediate.slice(0, limit).map((e, i) => {
				const { value, label } = formatAtValue(e.path, e.isDirectory, isQuoted, prefixStyle); return { value, label, description: formatDescription(e.path, e.isDirectory), kind: e.isDirectory ? "dir" : "file", score: i };
			});
		}

		if (cleanQuery.endsWith("/")) {
			const dirRel = cleanQuery.replace(/\/+$/, ""); const absTarget = resolve(rootDir, dirRel); const immediate = listImmediateDir(absTarget, dirRel, false); return immediate.slice(0, limit).map((e, i) => {
				const { value, label } = formatAtValue(e.path, e.isDirectory, isQuoted, prefixStyle); return { value, label, description: formatDescription(e.path, e.isDirectory), kind: e.isDirectory ? "dir" : "file", score: i };
			});
		}

		const queryLower = cleanQuery.toLowerCase(); const lastSlash = cleanQuery.lastIndexOf("/"); const wantHidden = cleanQuery.startsWith(".") || (lastSlash >= 0 && cleanQuery.slice(lastSlash + 1).startsWith("."));

		const resultsByPath = new Map<string, { entry: WorkspaceFileEntry; score: number }>();

		if (lastSlash >= 0) {
			const dirRel = cleanQuery.slice(0, lastSlash); const baseQuery = cleanQuery.slice(lastSlash + 1).toLowerCase(); const absParent = resolve(rootDir, dirRel); const directChildren = listImmediateDir(absParent, dirRel, wantHidden); for (const child of directChildren) {
				const s = scoreFileEntry(child, queryLower, baseQuery); if (s !== null) {
					resultsByPath.set(child.path, { entry: child, score: s - 60 });
				}
			}

			if (prefixStyle !== "~/") {
				const dirPrefixLower = `${dirRel.toLowerCase()}/`; for (const entry of this.getEntries(cwd)) {
					if (!entry.pathLower.startsWith(dirPrefixLower)) continue; if (!wantHidden && isHiddenPath(entry.path)) continue; if (resultsByPath.has(entry.path)) continue; const relInside = entry.pathLower.slice(dirPrefixLower.length); const hit = scoreFileEntry({ ...entry, pathLower: relInside }, baseQuery, null); if (hit !== null) {
						resultsByPath.set(entry.path, { entry, score: hit });
					}
				}
			}
		}

		if (prefixStyle !== "~/") {
			for (const entry of this.getEntries(cwd)) {
				if (!wantHidden && isHiddenPath(entry.path)) continue; const score = scoreFileEntry(entry, queryLower, null); if (score === null) continue; const existing = resultsByPath.get(entry.path); if (!existing || score < existing.score) {
					resultsByPath.set(entry.path, { entry, score });
				}
			}
		} else if (lastSlash === -1) {
			for (const child of listImmediateDir(rootDir, "", wantHidden)) {
				const score = scoreFileEntry(child, queryLower, queryLower); if (score !== null) {
					resultsByPath.set(child.path, { entry: child, score });
				}
			}
		}

		const sorted = Array.from(resultsByPath.values()).sort((a, b) => a.score - b.score || a.entry.pathLower.localeCompare(b.entry.pathLower));

		return sorted.slice(0, limit).map(({ entry, score }) => {
			const { value, label } = formatAtValue(entry.path, entry.isDirectory, isQuoted, prefixStyle); return { value, label, description: formatDescription(entry.path, entry.isDirectory), kind: entry.isDirectory ? "dir" : "file", score };
		});
	}
}
