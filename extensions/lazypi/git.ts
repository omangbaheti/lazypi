import { execFile } from "node:child_process"; import { randomBytes } from "node:crypto"; import { existsSync } from "node:fs"; import { copyFile, open, rm } from "node:fs/promises"; import { tmpdir } from "node:os"; import { isAbsolute, join, relative, resolve } from "node:path"; import { promisify } from "node:util"; import { LruCache, normalizeFsPath } from "./fs-utils.ts"; import { normalizeLineEndings } from "./terminal.ts"; import type { DiffFileStatus, DiffHunkLine, FileDiffRecord, GitSummary } from "./types.ts";

const execFileAsync = promisify(execFile); const MAX_GIT_BUFFER = 8 * 1024 * 1024; const MAX_LINES_PER_FILE = 300; const MAX_UNTRACKED_BYTES = 128 * 1024; const UNTRACKED_READ_CONCURRENCY = 16;

export function emptyGitSummary(): GitSummary {
	return { branch: "", dirty: false, added: 0, removed: 0, modifiedFiles: 0, diffs: [] };
}

export function normalizeDiffPath(filePath: string, cwd?: string): string {
	let cleaned = filePath.trim(); if (cwd && isAbsolute(cleaned)) {
		const rel = relative(normalizeFsPath(cwd), normalizeFsPath(cleaned)); if (rel && !rel.startsWith("..")) {
			cleaned = rel;
		}
	}
	cleaned = cleaned.replace(/\\/g, "/").replace(/^\.\//, ""); return cleaned;
}

function unquoteGitPath(raw: string): string {
	const trimmed = raw.trim(); if (trimmed.startsWith('"') && trimmed.endsWith('"')) {
		return trimmed.slice(1, -1).replace(/\\"/g, '"').replace(/\\\\/g, "\\");
	}
	return trimmed;
}

export function parseMultiFileGitDiff(diffText: string, pathMapper?: (gitPath: string) => string): FileDiffRecord[] {
	const results: FileDiffRecord[] = []; if (!diffText.trim()) return results;

	const normalizedDiff = normalizeLineEndings(diffText); const rawBlocks = normalizedDiff.split(/^diff --git /m).filter(Boolean); for (const block of rawBlocks) {
		const rawLines = block.split("\n"); const header = rawLines[0] ?? ""; const headerMatch = header.match(/^a\/(.+?)\s+b\/(.+)$/);

		let oldPath = headerMatch ? unquoteGitPath(headerMatch[1]!) : ""; let newPath = headerMatch ? unquoteGitPath(headerMatch[2]!) : ""; let status: DiffFileStatus = "M"; let isBinary = false;

		const lines: DiffHunkLine[] = []; let added = 0; let removed = 0; let oldLineNo = 1; let newLineNo = 1; let truncatedCount = 0;

		for (let i = 1; i < rawLines.length; i++) {
			const raw = rawLines[i]!; if (raw.startsWith("new file mode ")) {
				status = "A"; continue;
			}
			if (raw.startsWith("deleted file mode ")) {
				status = "D"; continue;
			}
			if (raw.startsWith("rename from ")) {
				status = "R"; oldPath = unquoteGitPath(raw.slice("rename from ".length)); continue;
			}
			if (raw.startsWith("rename to ")) {
				status = "R"; newPath = unquoteGitPath(raw.slice("rename to ".length)); continue;
			}
			if (raw.startsWith("--- ")) {
				const p = raw.slice(4).trim(); if (p === "/dev/null") status = "A"; else if (p.startsWith("a/")) oldPath = unquoteGitPath(p.slice(2)); continue;
			}
			if (raw.startsWith("+++ ")) {
				const p = raw.slice(4).trim(); if (p === "/dev/null") status = "D"; else if (p.startsWith("b/")) newPath = unquoteGitPath(p.slice(2)); continue;
			}
			if (raw.startsWith("Binary files ") || raw.startsWith("GIT binary patch")) {
				isBinary = true; continue;
			}
			if (
				raw.startsWith("index ") ||
				raw.startsWith("old mode ") ||
				raw.startsWith("new mode ") ||
				raw.startsWith("similarity index ") ||
				raw.startsWith("dissimilarity index ") ||
				raw.startsWith("\\ No newline at end of file")
			) {
				continue;
			}

			if (raw.startsWith("@@")) {
				const match = raw.match(/^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/); if (match) {
					oldLineNo = Number.parseInt(match[1] ?? "1", 10); newLineNo = Number.parseInt(match[2] ?? "1", 10);
				} else {
					const plusOnly = raw.match(/\+(\d+)/); if (plusOnly) {
						newLineNo = Number.parseInt(plusOnly[1] ?? "1", 10); oldLineNo = newLineNo;
					}
				}
				if (lines.length < MAX_LINES_PER_FILE) {
					lines.push({ kind: "hunk", text: raw });
				} else {
					truncatedCount++;
				}
			} else if (raw.startsWith("+")) {
				added++; if (lines.length < MAX_LINES_PER_FILE) {
					lines.push({ kind: "add", lineNo: newLineNo++, text: raw });
				} else {
					newLineNo++; truncatedCount++;
				}
			} else if (raw.startsWith("-")) {
				removed++; if (lines.length < MAX_LINES_PER_FILE) {
					lines.push({ kind: "del", lineNo: oldLineNo++, text: raw });
				} else {
					oldLineNo++; truncatedCount++;
				}
			} else if (raw.startsWith(" ")) {
				if (lines.length < MAX_LINES_PER_FILE) {
					lines.push({ kind: "ctx", lineNo: newLineNo++, text: raw });
				} else {
					newLineNo++; truncatedCount++;
				}
				oldLineNo++;
			}
		}

		if (isBinary) {
			lines.push({ kind: "ctx", text: "  (binary file changed)" });
		} else if (truncatedCount > 0) {
			lines.push({ kind: "ctx", text: `  … ${truncatedCount} more diff lines` });
		}

		const chosenPath = status === "D" ? oldPath || newPath : newPath || oldPath; if (!chosenPath) continue; const displayPath = pathMapper ? pathMapper(chosenPath) : chosenPath;

		results.push({
			path: displayPath,
			status,
			source: "git",
			added,
			removed,
			lines: lines.length > 0 ? lines : [{ kind: "ctx", text: status === "R" ? `  renamed from ${oldPath}` : "  (no text diff)" }],
		});
	}

	return results;
}

interface PorcelainEntry {
	xy: string; status: DiffFileStatus; gitPath: string; oldGitPath?: string;
}

function parseBranchFromStatusHeader(headerLine: string): string {
	const body = headerLine.replace(/^##\s*/, "").trim(); if (!body || body.startsWith("HEAD (")) return "HEAD"; const unborn = /^(?:No commits yet|Initial commit) on (.+)$/.exec(body); if (unborn?.[1]) return unborn[1].trim() || "HEAD"; const dotsIdx = body.indexOf("..."); if (dotsIdx > 0) return body.slice(0, dotsIdx).trim() || "HEAD"; const spaceIdx = body.indexOf(" "); return (spaceIdx > 0 ? body.slice(0, spaceIdx) : body).trim() || "HEAD";
}

function parsePorcelainStatusWithBranch(stdout: string): { branch: string; entries: PorcelainEntry[] } {
	const lines = normalizeLineEndings(stdout).split("\n"); let branch = "HEAD"; let startIdx = 0; if (lines[0]?.startsWith("##")) {
		branch = parseBranchFromStatusHeader(lines[0]); startIdx = 1;
	}
	const entries: PorcelainEntry[] = []; for (let i = startIdx; i < lines.length; i++) {
		const line = lines[i]!; if (!line || line.length < 4) continue; const xy = line.slice(0, 2); const rest = line.slice(3).trimEnd(); if (!rest) continue;

		let gitPath = rest; let oldGitPath: string | undefined; if ((xy.includes("R") || xy.includes("C")) && rest.includes(" -> ")) {
			const [from, to] = rest.split(" -> "); oldGitPath = unquoteGitPath(from ?? ""); gitPath = unquoteGitPath(to ?? rest);
		} else {
			gitPath = unquoteGitPath(rest);
		}

		let status: DiffFileStatus = "M"; if (xy === "??") status = "?"; else if (xy.includes("D")) status = "D"; else if (xy.includes("R")) status = "R"; else if (xy.includes("A")) status = "A";

		entries.push({ xy, status, gitPath, oldGitPath });
	}
	return { branch, entries };
}

async function buildUntrackedFileDiff(fullPath: string, displayPath: string): Promise<FileDiffRecord> {
	let fh: Awaited<ReturnType<typeof open>> | undefined; try {
		fh = await open(fullPath, "r"); const st = await fh.stat(); const totalSize = st.size; if (totalSize === 0) {
			return {
				path: displayPath,
				status: "?",
				source: "git",
				added: 0,
				removed: 0,
				lines: [{ kind: "hunk", text: `@@ new untracked file ${displayPath} (empty) @@` }],
			};
		}
		const toRead = Math.min(totalSize, MAX_UNTRACKED_BYTES); const buf = Buffer.allocUnsafe(toRead); const { bytesRead } = await fh.read(buf, 0, toRead, 0); const slice = buf.subarray(0, bytesRead);

		const sampleLen = Math.min(slice.length, 4096); for (let i = 0; i < sampleLen; i++) {
			if (slice[i] === 0) {
				return {
					path: displayPath,
					status: "?",
					source: "git",
					added: 0,
					removed: 0,
					lines: [{ kind: "ctx", text: `  (untracked binary file, ${totalSize} bytes)` }],
				};
			}
		}

		const text = normalizeLineEndings(slice.toString("utf8")); const allLines = text.split("\n"); if (allLines.length > 1 && allLines.at(-1) === "") {
			allLines.pop();
		}
		const preview = allLines.slice(0, MAX_LINES_PER_FILE); const lines: DiffHunkLine[] = [
			{ kind: "hunk", text: `@@ untracked file ${displayPath} (${allLines.length} lines) @@` },
			...preview.map<DiffHunkLine>((l, idx) => ({ kind: "add", lineNo: idx + 1, text: `+${l}` })),
		]; if (allLines.length > preview.length || totalSize > MAX_UNTRACKED_BYTES) {
			const remaining = Math.max(0, allLines.length - preview.length); lines.push({ kind: "ctx", text: totalSize > MAX_UNTRACKED_BYTES ? "  … file truncated (exceeds 128KB preview)" : `  … ${remaining} more lines` });
		}
		return { path: displayPath, status: "?", source: "git", added: allLines.length, removed: 0, lines };
	} catch {
		return { path: displayPath, status: "?", source: "git", added: 0, removed: 0, lines: [{ kind: "ctx", text: "  (untracked file)" }] };
	} finally {
		await fh?.close().catch(() => {});
	}
}

async function mapWithConcurrency<T, R>(items: readonly T[], concurrency: number, worker: (item: T) => Promise<R>): Promise<R[]> {
	if (items.length === 0) return []; const results = new Array<R>(items.length); let nextIdx = 0; const runWorker = async () => {
		while (nextIdx < items.length) {
			const idx = nextIdx++; results[idx] = await worker(items[idx]!);
		}
	}; const workerCount = Math.min(concurrency, items.length); await Promise.all(Array.from({ length: workerCount }, () => runWorker())); return results;
}

export async function readGitSummary(cwd: string): Promise<GitSummary> {
	try {
		const statusRes = await execFileAsync("git", ["-c", "core.quotepath=false", "status", "--porcelain=v1", "--branch", "-uall"], {
			cwd,
			timeout: 2500,
			maxBuffer: MAX_GIT_BUFFER,
		});

		const { branch, entries: statusEntries } = parsePorcelainStatusWithBranch(statusRes.stdout);

		if (statusEntries.length === 0) {
			return { branch, dirty: false, added: 0, removed: 0, modifiedFiles: 0, diffs: [] };
		}

		const hasTrackedChanges = statusEntries.some((e) => e.status !== "?");

		const fetchTrackedDiff = async (): Promise<string> => {
			if (!hasTrackedChanges) return ""; try {
				const headDiff = await execFileAsync("git", ["-c", "core.quotepath=false", "diff", "--no-color", "-U3", "HEAD"], {
					cwd,
					timeout: 3000,
					maxBuffer: MAX_GIT_BUFFER,
				}); return headDiff.stdout;
			} catch {
				const [stagedRes, unstagedRes] = await Promise.all([
					execFileAsync("git", ["-c", "core.quotepath=false", "diff", "--no-color", "--cached", "-U3"], { cwd, timeout: 2500, maxBuffer: MAX_GIT_BUFFER }).catch(
						() => ({ stdout: "" }),
					),
					execFileAsync("git", ["-c", "core.quotepath=false", "diff", "--no-color", "-U3"], { cwd, timeout: 2500, maxBuffer: MAX_GIT_BUFFER }).catch(() => ({
						stdout: "",
					})),
				]); return `${stagedRes.stdout}\n${unstagedRes.stdout}`;
			}
		};

		const [topRes, diffStdout] = await Promise.all([execFileAsync("git", ["rev-parse", "--show-toplevel"], { cwd, timeout: 2000 }), fetchTrackedDiff()]); const repoRoot = topRes.stdout.trim() || cwd;

		const toDisplayPath = (gitRelPath: string): string => {
			const abs = join(repoRoot, gitRelPath); const rel = relative(cwd, abs).replace(/\\/g, "/"); if (!rel || rel.startsWith("../..")) return gitRelPath; return rel.replace(/^\.\//, "");
		};

		const parsedDiffs = parseMultiFileGitDiff(diffStdout, toDisplayPath); const diffByPath = new Map<string, FileDiffRecord>(); for (const d of parsedDiffs) {
			diffByPath.set(d.path, d);
		}

		const orderedDiffs: FileDiffRecord[] = []; const seen = new Set<string>(); const untrackedEntries = statusEntries.filter((e) => e.status === "?"); const untrackedDiffs = await mapWithConcurrency(untrackedEntries, UNTRACKED_READ_CONCURRENCY, (e) =>
			buildUntrackedFileDiff(join(repoRoot, e.gitPath), toDisplayPath(e.gitPath)),
		); const untrackedByPath = new Map<string, FileDiffRecord>(); for (const ud of untrackedDiffs) {
			untrackedByPath.set(ud.path, ud);
		}

		for (const entry of statusEntries) {
			const displayPath = toDisplayPath(entry.gitPath); if (seen.has(displayPath)) continue; seen.add(displayPath);

			if (entry.status === "?") {
				const ud = untrackedByPath.get(displayPath); if (ud) orderedDiffs.push(ud); continue;
			}

			const existing = diffByPath.get(displayPath); if (existing) {
				existing.status = entry.status; orderedDiffs.push(existing);
			} else {
				orderedDiffs.push({
					path: displayPath,
					status: entry.status,
					source: "git",
					added: 0,
					removed: 0,
					lines: [
						{
							kind: "ctx",
							text: entry.status === "R" && entry.oldGitPath ? `  renamed from ${toDisplayPath(entry.oldGitPath)}` : `  (${entry.xy.trim() || entry.status} changed)`,
						},
					],
				});
			}
		}

		for (const d of parsedDiffs) {
			if (!seen.has(d.path)) {
				seen.add(d.path); orderedDiffs.push(d);
			}
		}

		let added = 0; let removed = 0; for (const d of orderedDiffs) {
			added += d.added; removed += d.removed;
		}

		return { branch, dirty: orderedDiffs.length > 0, added, removed, modifiedFiles: orderedDiffs.length, diffs: orderedDiffs };
	} catch {
		return emptyGitSummary();
	}
}

export interface TurnGitSnapshot {
	repoRoot: string; treeSha: string; capturedAt: number;
}

const GIT_REPO_META_TTL_MS = 60_000;
const gitRepoMetaCache = new LruCache<string, { repoRoot: string; realIndexPath: string; expiresAt: number }>(64);

export async function captureTurnTreeSnapshot(cwd: string, timeoutMs = 2500): Promise<TurnGitSnapshot | null> {
	if (!cwd) return null;
	const cacheKey = normalizeFsPath(cwd);
	let tmpIndexPath: string | undefined;
	try {
		const now = Date.now();
		const cached = cacheKey ? gitRepoMetaCache.get(cacheKey) : undefined;
		let repoRoot: string;
		let realIndexPath: string;
		if (cached && cached.expiresAt > now) {
			repoRoot = cached.repoRoot;
			realIndexPath = cached.realIndexPath;
		} else {
			const [topRes, idxRes] = await Promise.all([
				execFileAsync("git", ["rev-parse", "--show-toplevel"], { cwd, timeout: timeoutMs, maxBuffer: 256 * 1024 }),
				execFileAsync("git", ["rev-parse", "--git-path", "index"], { cwd, timeout: timeoutMs, maxBuffer: 256 * 1024 }),
			]);
			repoRoot = topRes.stdout.trim();
			if (!repoRoot) return null;
			const rawIndexPath = idxRes.stdout.trim();
			realIndexPath = rawIndexPath ? (isAbsolute(rawIndexPath) ? rawIndexPath : resolve(cwd, rawIndexPath)) : "";
			if (cacheKey) gitRepoMetaCache.set(cacheKey, { repoRoot, realIndexPath, expiresAt: now + GIT_REPO_META_TTL_MS });
		}

		tmpIndexPath = join(tmpdir(), `lazypi-turn-idx-${process.pid}-${Date.now()}-${randomBytes(6).toString("hex")}`);
		if (realIndexPath && existsSync(realIndexPath)) {
			await copyFile(realIndexPath, tmpIndexPath);
		}

		const env = { ...process.env, GIT_INDEX_FILE: tmpIndexPath };
		await execFileAsync("git", ["add", "-A"], { cwd: repoRoot, env, timeout: timeoutMs, maxBuffer: MAX_GIT_BUFFER });
		const treeRes = await execFileAsync("git", ["write-tree"], { cwd: repoRoot, env, timeout: timeoutMs, maxBuffer: 256 * 1024 });
		const treeSha = treeRes.stdout.trim();
		if (!/^[0-9a-f]{40,64}$/i.test(treeSha)) return null;
		return { repoRoot, treeSha, capturedAt: Date.now() };
	} catch {
		if (cacheKey) gitRepoMetaCache.delete(cacheKey);
		return null;
	} finally {
		if (tmpIndexPath) {
			await rm(tmpIndexPath, { force: true }).catch(() => {});
		}
	}
}

export async function diffTurnTreeSnapshots(cwd: string, pre: TurnGitSnapshot, post?: TurnGitSnapshot | null, timeoutMs = 3000): Promise<FileDiffRecord[]> {
	const endSnap = post === undefined ? await captureTurnTreeSnapshot(cwd, timeoutMs) : post; if (!endSnap || pre.treeSha === endSnap.treeSha) return []; try {
		const diffRes = await execFileAsync("git", ["-c", "core.quotepath=false", "diff", "--no-color", "-U3", "-M", pre.treeSha, endSnap.treeSha], {
			cwd: pre.repoRoot,
			timeout: timeoutMs,
			maxBuffer: MAX_GIT_BUFFER,
		}); const toDisplayPath = (gitPath: string): string => {
			const abs = join(pre.repoRoot, gitPath); const rel = relative(cwd, abs); if (rel && !rel.startsWith("..")) {
				return normalizeDiffPath(rel);
			}
			return normalizeDiffPath(gitPath);
		}; const parsed = parseMultiFileGitDiff(diffRes.stdout, toDisplayPath); return parsed.map((d) => ({ ...d, source: "checkpoint" as const }));
	} catch {
		return [];
	}
}

export async function captureHeadSha(cwd: string, timeoutMs = 1500): Promise<string | null> {
	if (!cwd) return null;
	try {
		const res = await execFileAsync("git", ["rev-parse", "HEAD"], { cwd, timeout: timeoutMs, maxBuffer: 64 * 1024 });
		const sha = res.stdout.trim();
		return /^[0-9a-f]{40,64}$/i.test(sha) ? sha : null;
	} catch {
		return null;
	}
}

async function resolveTreeSha(repoRoot: string, ref: string, timeoutMs: number): Promise<string | null> {
	try {
		const res = await execFileAsync("git", ["rev-parse", `${ref}^{tree}`], { cwd: repoRoot, timeout: timeoutMs, maxBuffer: 64 * 1024 });
		const sha = res.stdout.trim();
		return /^[0-9a-f]{40,64}$/i.test(sha) ? sha : null;
	} catch {
		return null;
	}
}

export async function captureAgentDiffSnapshot(opts: {
	parentCwd: string; worktreePath?: string; baseline?: TurnGitSnapshot | null;
	parentHeadSha?: string | null; timeoutMs?: number;
}): Promise<{ diffs: FileDiffRecord[]; cwd: string; endSnapshot: TurnGitSnapshot | null }> {
	const timeoutMs = opts.timeoutMs ?? 3000;
	const useWorktree = Boolean(opts.worktreePath && existsSync(opts.worktreePath));
	const targetCwd = useWorktree ? opts.worktreePath! : opts.parentCwd;
	if (!targetCwd) return { diffs: [], cwd: targetCwd, endSnapshot: null };
	const endSnapshot = await captureTurnTreeSnapshot(targetCwd, timeoutMs);
	if (!endSnapshot) return { diffs: [], cwd: targetCwd, endSnapshot: null };
	let baseTreeSha: string | null = null;
	if (opts.baseline && opts.baseline.repoRoot === endSnapshot.repoRoot) {
		baseTreeSha = opts.baseline.treeSha;
	} else if (useWorktree) {
		const parentHead = opts.parentHeadSha ?? (await captureHeadSha(opts.parentCwd, 1500));
		if (parentHead) {
			try {
				const mb = await execFileAsync("git", ["merge-base", "HEAD", parentHead], { cwd: endSnapshot.repoRoot, timeout: timeoutMs, maxBuffer: 64 * 1024 });
				const baseCommit = mb.stdout.trim();
				if (/^[0-9a-f]{40,64}$/i.test(baseCommit)) baseTreeSha = await resolveTreeSha(endSnapshot.repoRoot, baseCommit, timeoutMs);
			} catch {}
		}
		if (!baseTreeSha) baseTreeSha = await resolveTreeSha(endSnapshot.repoRoot, "HEAD", timeoutMs);
	} else {
		baseTreeSha = await resolveTreeSha(endSnapshot.repoRoot, "HEAD", timeoutMs);
	}
	if (!baseTreeSha || baseTreeSha === endSnapshot.treeSha) return { diffs: [], cwd: targetCwd, endSnapshot };
	const diffs = await diffTurnTreeSnapshots(targetCwd, { repoRoot: endSnapshot.repoRoot, treeSha: baseTreeSha, capturedAt: Date.now() }, endSnapshot, timeoutMs);
	return { diffs, cwd: targetCwd, endSnapshot };
}
