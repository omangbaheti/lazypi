import { execFileSync } from "node:child_process";
import { readdirSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { fuzzyMatch } from "@earendil-works/pi-tui";
import type { FuzzyCommandSuggestion } from "./types.ts";

export interface AtTokenMatch {
	/** Raw matched token including leading `@` (and opening `"` if quoted). */
	token: string;
	/** Path query without leading `@` or opening `"`. */
	query: string;
	/** Whether the user opened a quoted `@"...` reference. */
	isQuoted: boolean;
}

export interface WorkspaceFileEntry {
	/** Relative path from cwd using forward slashes, without trailing slash. */
	path: string;
	/** Basename (last path segment). */
	name: string;
	isDirectory: boolean;
	nameLower: string;
	pathLower: string;
	depth: number;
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

const INDEX_TTL_MS = 4_000;
const MAX_INDEX_ENTRIES = 4_000;
const MAX_WALK_DEPTH = 8;
const WHITESPACE_RE = /\s/;

/**
 * Extract an active `@` reference token right before the cursor.
 * Supports unquoted `@extensions/laz` and quoted `@"my dir/file`.
 * Never triggers mid-word (e.g. `user@example.com`).
 */
export function extractAtTokenBeforeCursor(beforeCursor: string): AtTokenMatch | null {
	// Quoted @"... right before cursor (must be at line start or preceded by whitespace)
	const quotedMatch = beforeCursor.match(/(?:^|\s)(@"[^"]*)$/);
	if (quotedMatch) {
		const token = quotedMatch[1]!;
		return {
			token,
			query: token.slice(2),
			isQuoted: true,
		};
	}

	// Unquoted @... right before cursor (must be at line start or preceded by whitespace)
	const plainMatch = beforeCursor.match(/(?:^|\s)(@[^\s"]*)$/);
	if (plainMatch) {
		const token = plainMatch[1]!;
		return {
			token,
			query: token.slice(1),
			isQuoted: false,
		};
	}

	return null;
}

function normalizeDisplayPath(raw: string): string {
	return raw.replace(/\\/g, "/").replace(/\/+/g, "/");
}

function formatAtValue(
	relPath: string,
	isDirectory: boolean,
	isQuoted: boolean,
	prefixStyle: "" | "./" | "~/",
): { value: string; label: string } {
	const withPrefix = prefixStyle ? `${prefixStyle}${relPath}` : relPath;
	const display = isDirectory ? `${withPrefix}/` : withPrefix;
	const needsQuotes = isQuoted || WHITESPACE_RE.test(display);
	if (needsQuotes) {
		// Leave directory quote open so user can keep typing the filename inside the quote
		const value = isDirectory ? `@"${display}` : `@"${display}"`;
		return { value, label: `@${display}` };
	}
	return { value: `@${display}`, label: `@${display}` };
}

function formatDescription(relPath: string, isDirectory: boolean): string {
	const slashIdx = relPath.lastIndexOf("/");
	const parent = slashIdx >= 0 ? relPath.slice(0, slashIdx) : "";
	if (isDirectory) {
		return parent ? `dir · ${parent}/` : "directory";
	}
	return parent ? `${parent}/` : "file";
}

function buildEntry(relPath: string, isDirectory: boolean): WorkspaceFileEntry {
	const clean = normalizeDisplayPath(relPath).replace(/^\/+|\/+$/g, "");
	const slashIdx = clean.lastIndexOf("/");
	const name = slashIdx >= 0 ? clean.slice(slashIdx + 1) : clean;
	let depth = 0;
	for (let i = 0; i < clean.length; i++) {
		if (clean.charCodeAt(i) === 47) depth++;
	}
	return {
		path: clean,
		name,
		isDirectory,
		nameLower: name.toLowerCase(),
		pathLower: clean.toLowerCase(),
		depth,
	};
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
			{
				encoding: "utf8",
				timeout: 350,
				maxBuffer: 4 * 1024 * 1024,
				stdio: ["ignore", "pipe", "ignore"],
			},
		);
		const entries: WorkspaceFileEntry[] = [];
		for (const rawLine of out.split("\n")) {
			const trimmed = rawLine.trim();
			if (!trimmed) continue;
			const isDir = trimmed.endsWith("/") || trimmed.endsWith("\\");
			const rel = isDir ? trimmed.slice(0, -1) : trimmed;
			if (!rel || rel === ".") continue;
			entries.push(buildEntry(rel, isDir));
		}
		return entries;
	} catch {
		return null;
	}
}

function walkWorkspaceSync(cwd: string): WorkspaceFileEntry[] {
	const entries: WorkspaceFileEntry[] = [];
	const queue: Array<{ abs: string; rel: string; depth: number }> = [
		{ abs: cwd, rel: "", depth: 0 },
	];

	while (queue.length > 0 && entries.length < MAX_INDEX_ENTRIES) {
		const cur = queue.shift()!;
		let dirents;
		try {
			dirents = readdirSync(cur.abs, { withFileTypes: true });
		} catch {
			continue;
		}
		for (const d of dirents) {
			if (entries.length >= MAX_INDEX_ENTRIES) break;
			const name = d.name;
			let isDir = d.isDirectory();
			if (!isDir && d.isSymbolicLink()) {
				try {
					isDir = statSync(join(cur.abs, name)).isDirectory();
				} catch {
					continue;
				}
			}
			if (isDir && SKIP_DIRS.has(name)) continue;
			const rel = cur.rel ? `${cur.rel}/${name}` : name;
			entries.push(buildEntry(rel, isDir));
			if (isDir && cur.depth + 1 < MAX_WALK_DEPTH) {
				queue.push({ abs: join(cur.abs, name), rel, depth: cur.depth + 1 });
			}
		}
	}
	return entries;
}

function listImmediateDir(absDir: string, relPrefix: string, includeHidden: boolean): WorkspaceFileEntry[] {
	let dirents;
	try {
		dirents = readdirSync(absDir, { withFileTypes: true });
	} catch {
		return [];
	}
	const out: WorkspaceFileEntry[] = [];
	for (const d of dirents) {
		const name = d.name;
		if (name === ".git") continue;
		if (!includeHidden && name.startsWith(".")) continue;
		let isDir = d.isDirectory();
		if (!isDir && d.isSymbolicLink()) {
			try {
				isDir = statSync(join(absDir, name)).isDirectory();
			} catch {
				continue;
			}
		}
		const rel = relPrefix ? `${relPrefix}/${name}` : name;
		out.push(buildEntry(rel, isDir));
	}
	out.sort((a, b) => {
		if (a.isDirectory !== b.isDirectory) return a.isDirectory ? -1 : 1;
		return a.nameLower.localeCompare(b.nameLower);
	});
	return out;
}

function scoreFileEntry(
	entry: WorkspaceFileEntry,
	queryLower: string,
	scopedBaseLower: string | null,
): number | null {
	const name = entry.nameLower;
	const full = entry.pathLower;

	// If query contains no slash, check name first, then full path
	let bestScore: number | null = null;

	const targetName = scopedBaseLower ?? queryLower;
	if (targetName) {
		if (name === targetName) {
			bestScore = -220;
		} else if (name.startsWith(targetName)) {
			bestScore = -140 + (name.length - targetName.length) * 0.5;
		} else {
			const subIdx = name.indexOf(targetName);
			if (subIdx >= 0) {
				bestScore = -90 + subIdx * 1.5;
			} else {
				const nameHit = fuzzyMatch(targetName, name);
				if (nameHit.matches) {
					bestScore = nameHit.score - 35;
				}
			}
		}
	}

	// Full path fuzzy / substring matching (important for multi-segment queries like "ext/work" or "laz/ws")
	if (scopedBaseLower === null) {
		if (full === queryLower) {
			bestScore = Math.min(bestScore ?? Infinity, -230);
		} else if (full.startsWith(queryLower)) {
			bestScore = Math.min(bestScore ?? Infinity, -155 + (full.length - queryLower.length) * 0.3);
		} else {
			const pathSub = full.indexOf(queryLower);
			if (pathSub >= 0) {
				bestScore = Math.min(bestScore ?? Infinity, -80 + pathSub * 0.5);
			} else {
				const pathHit = fuzzyMatch(queryLower, full);
				if (pathHit.matches) {
					bestScore = Math.min(bestScore ?? Infinity, pathHit.score + 10);
				}
			}
		}
	}

	if (bestScore === null) return null;

	// Slight boost for directories so folders surface cleanly as you type directory names
	const dirBonus = entry.isDirectory ? -14 : 0;
	const depthPenalty = entry.depth * 3 + entry.path.length * 0.08;
	return bestScore + dirBonus + depthPenalty;
}

function isHiddenPath(relPath: string): boolean {
	return relPath.split("/").some((seg) => seg.startsWith("."));
}

/**
 * Cached workspace file & folder index powering fast `@` fuzzy tagging.
 */
export class WorkspaceFileIndex {
	private cachedCwd = "";
	private cachedAt = 0;
	private cachedEntries: WorkspaceFileEntry[] = [];

	invalidate(): void {
		this.cachedAt = 0;
		this.cachedEntries = [];
	}

	private getEntries(cwd: string): WorkspaceFileEntry[] {
		const now = Date.now();
		if (
			this.cachedCwd === cwd &&
			this.cachedEntries.length > 0 &&
			now - this.cachedAt < INDEX_TTL_MS
		) {
			return this.cachedEntries;
		}
		const entries = listWithFd(cwd) ?? walkWorkspaceSync(cwd);
		this.cachedCwd = cwd;
		this.cachedAt = now;
		this.cachedEntries = entries;
		return entries;
	}

	search(
		cwd: string,
		rawQuery: string,
		options?: { isQuoted?: boolean; limit?: number },
	): FuzzyCommandSuggestion[] {
		if (!cwd) return [];
		const limit = options?.limit ?? 10;
		const isQuoted = options?.isQuoted ?? false;
		const normalized = normalizeDisplayPath(rawQuery);

		// Determine root & display prefix style (~/, ./, or workspace-relative)
		let rootDir = cwd;
		let prefixStyle: "" | "./" | "~/" = "";
		let cleanQuery = normalized;

		if (normalized.startsWith("~/")) {
			rootDir = homedir();
			prefixStyle = "~/";
			cleanQuery = normalized.slice(2);
		} else if (normalized === "~") {
			rootDir = homedir();
			prefixStyle = "~/";
			cleanQuery = "";
		} else if (normalized.startsWith("./")) {
			prefixStyle = "./";
			cleanQuery = normalized.slice(2);
		}

		// Case 1: Empty query (just typed "@" or "@./" or "@~/") -> list top-level dirs & files
		if (!cleanQuery) {
			const immediate = listImmediateDir(rootDir, "", false);
			return immediate.slice(0, limit).map((e, i) => {
				const { value, label } = formatAtValue(e.path, e.isDirectory, isQuoted, prefixStyle);
				return {
					value,
					label,
					description: formatDescription(e.path, e.isDirectory),
					kind: e.isDirectory ? "dir" : "file",
					score: i,
				};
			});
		}

		// Case 2: Trailing slash (e.g. "@extensions/" or "@extensions/lazypi/") -> list directory contents immediately
		if (cleanQuery.endsWith("/")) {
			const dirRel = cleanQuery.replace(/\/+$/, "");
			const absTarget = resolve(rootDir, dirRel);
			const immediate = listImmediateDir(absTarget, dirRel, false);
			return immediate.slice(0, limit).map((e, i) => {
				const { value, label } = formatAtValue(e.path, e.isDirectory, isQuoted, prefixStyle);
				return {
					value,
					label,
					description: formatDescription(e.path, e.isDirectory),
					kind: e.isDirectory ? "dir" : "file",
					score: i,
				};
			});
		}

		const queryLower = cleanQuery.toLowerCase();
		const lastSlash = cleanQuery.lastIndexOf("/");
		const wantHidden =
			cleanQuery.startsWith(".") ||
			(lastSlash >= 0 && cleanQuery.slice(lastSlash + 1).startsWith("."));

		const resultsByPath = new Map<string, { entry: WorkspaceFileEntry; score: number }>();

		// Case 3: Query has an existing parent directory prefix (e.g. "extensions/laz" or "~/Doc")
		if (lastSlash >= 0) {
			const dirRel = cleanQuery.slice(0, lastSlash);
			const baseQuery = cleanQuery.slice(lastSlash + 1).toLowerCase();
			const absParent = resolve(rootDir, dirRel);
			const directChildren = listImmediateDir(absParent, dirRel, wantHidden);
			for (const child of directChildren) {
				const s = scoreFileEntry(child, queryLower, baseQuery);
				if (s !== null) {
					// Direct children of the typed directory get a strong boost
					resultsByPath.set(child.path, { entry: child, score: s - 60 });
				}
			}

			// Also search nested entries under that directory in the workspace index (for non-home paths)
			if (prefixStyle !== "~/") {
				const dirPrefixLower = `${dirRel.toLowerCase()}/`;
				for (const entry of this.getEntries(cwd)) {
					if (!entry.pathLower.startsWith(dirPrefixLower)) continue;
					if (!wantHidden && isHiddenPath(entry.path)) continue;
					if (resultsByPath.has(entry.path)) continue;
					const relInside = entry.pathLower.slice(dirPrefixLower.length);
					const hit = scoreFileEntry(
						{ ...entry, pathLower: relInside },
						baseQuery,
						null,
					);
					if (hit !== null) {
						resultsByPath.set(entry.path, { entry, score: hit });
					}
				}
			}
		}

		// Case 4: Full workspace fuzzy search (handles bare queries like "@ext", "@work",
		// AND multi-segment fuzzy paths like "@ext/ws" where "ext" is a fuzzy dir prefix!)
		if (prefixStyle !== "~/") {
			for (const entry of this.getEntries(cwd)) {
				if (!wantHidden && isHiddenPath(entry.path)) continue;
				const score = scoreFileEntry(entry, queryLower, null);
				if (score === null) continue;
				const existing = resultsByPath.get(entry.path);
				if (!existing || score < existing.score) {
					resultsByPath.set(entry.path, { entry, score });
				}
			}
		} else if (lastSlash === -1) {
			// Home root bare query like "@~doc"
			for (const child of listImmediateDir(rootDir, "", wantHidden)) {
				const score = scoreFileEntry(child, queryLower, queryLower);
				if (score !== null) {
					resultsByPath.set(child.path, { entry: child, score });
				}
			}
		}

		const sorted = Array.from(resultsByPath.values()).sort(
			(a, b) => a.score - b.score || a.entry.pathLower.localeCompare(b.entry.pathLower),
		);

		return sorted.slice(0, limit).map(({ entry, score }) => {
			const { value, label } = formatAtValue(
				entry.path,
				entry.isDirectory,
				isQuoted,
				prefixStyle,
			);
			return {
				value,
				label,
				description: formatDescription(entry.path, entry.isDirectory),
				kind: entry.isDirectory ? "dir" : "file",
				score,
			};
		});
	}
}
