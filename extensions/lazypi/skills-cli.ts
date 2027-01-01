import { execFile } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";

export type SkillManageScope = "user" | "project";

export interface SkillLockEntry {
	name: string;
	source: string;
	sourceType: string;
	commit?: string;
	computedHash?: string;
	skillPath?: string;
	installed: boolean;
}

export interface SkillLockfileSnapshot {
	scope: SkillManageScope;
	scopeDir: string;
	lockfilePath: string;
	exists: boolean;
	entries: SkillLockEntry[];
	unlockedLocal: string[];
	error?: string;
}

export interface SkillSearchResult {
	spec: string;
	source: string;
	skillName: string;
	installs?: string;
	url?: string;
}

export interface RepoSkillInfo {
	name: string;
	description: string;
}

export interface SkillCheckEntry {
	name: string;
	source?: string;
	scope?: string;
	status: "up_to_date" | "update_available" | "missing" | "error" | string;
	hash?: string;
	error?: string;
}

export interface SkillCliActionResult {
	ok: boolean;
	summary: string;
	skills: string[];
	details?: string;
	error?: string;
}

export type ClassifiedSkillInput =
	| { kind: "empty" }
	| { kind: "repo"; source: string; explicitSkill?: string }
	| { kind: "search"; query: string };

export interface SkillsCliClient {
	readLockfile(scope: SkillManageScope, projectCwd: string): SkillLockfileSnapshot;
	findSkills(query: string, signal?: AbortSignal): Promise<SkillSearchResult[]>;
	listRepoSkills(source: string, signal?: AbortSignal): Promise<RepoSkillInfo[]>;
	addSkills(opts: {
		source: string;
		skills?: string[];
		scope: SkillManageScope;
		projectCwd: string;
		signal?: AbortSignal;
	}): Promise<SkillCliActionResult>;
	removeSkills(opts: {
		names: string[];
		scope: SkillManageScope;
		projectCwd: string;
		signal?: AbortSignal;
	}): Promise<SkillCliActionResult>;
	checkSkills(scope: SkillManageScope, projectCwd: string, signal?: AbortSignal): Promise<SkillCheckEntry[]>;
	updateSkills(opts: {
		names?: string[];
		scope: SkillManageScope;
		projectCwd: string;
		signal?: AbortSignal;
	}): Promise<SkillCliActionResult>;
	restoreLockedSkills(scope: SkillManageScope, projectCwd: string, signal?: AbortSignal): Promise<SkillCliActionResult>;
}

const ANSI_CSI_OSC_RE = /\x1b(?:\[[0-9;?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\))/g;

export function stripAnsiCodes(raw: string): string {
	return raw.replace(ANSI_CSI_OSC_RE, "").replace(/\r/g, "");
}

export function resolveSkillScopeDir(scope: SkillManageScope, projectCwd: string): string {
	if (scope === "user") return resolve(homedir());
	return resolve(projectCwd || process.cwd());
}

export function classifySkillInput(raw: string): ClassifiedSkillInput {
	const trimmed = raw.trim();
	if (!trimmed) return { kind: "empty" };
	const skillsShMatch = /^https?:\/\/skills\.sh\/([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)(?:\/([A-Za-z0-9_.:-]+))?\/?$/i.exec(trimmed);
	if (skillsShMatch) {
		return {
			kind: "repo",
			source: skillsShMatch[1]!,
			explicitSkill: skillsShMatch[2] || undefined,
		};
	}
	if (/^(?:https?:\/\/|ssh:\/\/|git@|\.{1,2}\/|\/|~\/)/i.test(trimmed)) {
		return { kind: "repo", source: trimmed };
	}
	const ghMatch = /^([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)(?:@([A-Za-z0-9_.:-]+))?$/.exec(trimmed);
	if (ghMatch) {
		return {
			kind: "repo",
			source: ghMatch[1]!,
			explicitSkill: ghMatch[2] || undefined,
		};
	}
	return { kind: "search", query: trimmed };
}

export function extractTrailingJson<T>(raw: string): T | null {
	const cleaned = stripAnsiCodes(raw).trim();
	if (!cleaned) return null;
	try {
		return JSON.parse(cleaned) as T;
	} catch {}
	const lines = cleaned.split("\n");
	for (let i = lines.length - 1; i >= 0; i--) {
		const line = lines[i]!.trim();
		if (line.startsWith("[") || line.startsWith("{")) {
			const candidate = lines.slice(i).join("\n").trim();
			try {
				return JSON.parse(candidate) as T;
			} catch {}
		}
	}
	const arrIdx = cleaned.lastIndexOf("\n[");
	if (arrIdx >= 0) {
		try {
			return JSON.parse(cleaned.slice(arrIdx + 1).trim()) as T;
		} catch {}
	}
	return null;
}

export function parseSkillsFindOutput(raw: string): SkillSearchResult[] {
	const lines = stripAnsiCodes(raw).split("\n");
	const results: SkillSearchResult[] = [];
	const seen = new Set<string>();
	const specRe = /^([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)@([^\s]+)(?:\s+([0-9.,]+[KMBkmb]?\s+installs?))?$/i;

	for (let i = 0; i < lines.length; i++) {
		const line = lines[i]!.trim();
		if (!line) continue;
		const m = specRe.exec(line);
		if (!m) continue;
		const source = m[1]!;
		const skillName = m[2]!;
		const installs = m[3]?.replace(/\s+installs?$/i, "").trim();
		const spec = `${source}@${skillName}`;
		if (seen.has(spec)) continue;
		seen.add(spec);
		let url: string | undefined;
		for (let j = i + 1; j < Math.min(lines.length, i + 3); j++) {
			const next = lines[j]!.trim();
			if (!next) continue;
			const urlMatch = /(https?:\/\/\S+)/.exec(next);
			if (urlMatch) {
				url = urlMatch[1];
				break;
			}
			if (specRe.test(next)) break;
		}
		results.push({ spec, source, skillName, installs, url });
	}
	return results;
}

export function parseSkillsRepoListOutput(raw: string): RepoSkillInfo[] {
	const lines = stripAnsiCodes(raw).split("\n");
	const results: RepoSkillInfo[] = [];
	const seen = new Set<string>();
	let inSection = false;
	let current: RepoSkillInfo | null = null;
	let nameIndent: number | null = null;

	const flush = () => {
		if (!current) return;
		current.description = current.description.replace(/\s+/g, " ").trim();
		if (!seen.has(current.name)) {
			seen.add(current.name);
			results.push(current);
		}
		current = null;
	};

	for (const rawLine of lines) {
		const strippedTrim = rawLine.trim();
		if (!inSection) {
			if (/Available Skills/i.test(strippedTrim)) inSection = true;
			continue;
		}
		if (/^[└╰]/.test(strippedTrim) || /Use --skill\b/i.test(strippedTrim)) {
			flush();
			break;
		}
		const withoutRail = rawLine.replace(/^\s*[│|]/, "");
		if (!withoutRail.trim()) continue;
		const indent = withoutRail.length - withoutRail.trimStart().length;
		const content = withoutRail.trim();
		const isSingleSkillToken = /^[A-Za-z0-9][A-Za-z0-9._:-]*$/.test(content);

		if (nameIndent === null && isSingleSkillToken) {
			nameIndent = indent;
		}

		if (isSingleSkillToken && nameIndent !== null && indent <= nameIndent + 1) {
			flush();
			current = { name: content, description: "" };
			continue;
		}

		if (current) {
			current.description = current.description ? `${current.description} ${content}` : content;
		}
	}
	flush();
	return results;
}

export function parseSkillsLockfileJson(raw: string, scope: SkillManageScope, scopeDir: string, lockfilePath: string): SkillLockfileSnapshot {
	let parsed: unknown;
	try {
		parsed = JSON.parse(raw);
	} catch (err) {
		return {
			scope,
			scopeDir,
			lockfilePath,
			exists: true,
			entries: [],
			unlockedLocal: [],
			error: err instanceof Error ? err.message : "Invalid skills-lock.json",
		};
	}
	const skillsObj =
		parsed && typeof parsed === "object" && "skills" in parsed && (parsed as { skills?: unknown }).skills && typeof (parsed as { skills?: unknown }).skills === "object"
			? ((parsed as { skills: Record<string, Record<string, unknown>> }).skills)
			: {};
	const entries: SkillLockEntry[] = [];
	const lockedNames = new Set<string>();
	for (const [name, meta] of Object.entries(skillsObj)) {
		if (!meta || typeof meta !== "object") continue;
		lockedNames.add(name);
		const skillPath = typeof meta.skillPath === "string" ? meta.skillPath : undefined;
		const defaultSkillMd = join(scopeDir, ".agents", "skills", name, "SKILL.md");
		const explicitPath = skillPath ? join(scopeDir, skillPath) : undefined;
		const installed = Boolean((explicitPath && existsSync(explicitPath)) || existsSync(defaultSkillMd));
		entries.push({
			name,
			source: typeof meta.source === "string" ? meta.source : "unknown",
			sourceType: typeof meta.sourceType === "string" ? meta.sourceType : "github",
			commit: typeof meta.commit === "string" ? meta.commit : undefined,
			computedHash: typeof meta.computedHash === "string" ? meta.computedHash : undefined,
			skillPath,
			installed,
		});
	}
	entries.sort((a, b) => a.name.localeCompare(b.name));

	const unlockedLocal: string[] = [];
	const skillsDir = join(scopeDir, ".agents", "skills");
	if (existsSync(skillsDir)) {
		try {
			for (const dirent of readdirSync(skillsDir, { withFileTypes: true })) {
				if (dirent.name.startsWith(".")) continue;
				if (!dirent.isDirectory() && !dirent.isSymbolicLink()) continue;
				if (lockedNames.has(dirent.name)) continue;
				if (existsSync(join(skillsDir, dirent.name, "SKILL.md"))) {
					unlockedLocal.push(dirent.name);
				}
			}
		} catch {}
	}
	unlockedLocal.sort((a, b) => a.localeCompare(b));

	return {
		scope,
		scopeDir,
		lockfilePath,
		exists: true,
		entries,
		unlockedLocal,
	};
}

export function readSkillsLockfile(scope: SkillManageScope, projectCwd: string): SkillLockfileSnapshot {
	const scopeDir = resolveSkillScopeDir(scope, projectCwd);
	const lockfilePath = join(scopeDir, "skills-lock.json");
	if (!existsSync(lockfilePath)) {
		const unlockedLocal: string[] = [];
		const skillsDir = join(scopeDir, ".agents", "skills");
		if (existsSync(skillsDir)) {
			try {
				for (const dirent of readdirSync(skillsDir, { withFileTypes: true })) {
					if (dirent.name.startsWith(".")) continue;
					if (!dirent.isDirectory() && !dirent.isSymbolicLink()) continue;
					if (existsSync(join(skillsDir, dirent.name, "SKILL.md"))) unlockedLocal.push(dirent.name);
				}
			} catch {}
		}
		unlockedLocal.sort((a, b) => a.localeCompare(b));
		return { scope, scopeDir, lockfilePath, exists: false, entries: [], unlockedLocal };
	}
	try {
		const raw = readFileSync(lockfilePath, "utf8");
		return parseSkillsLockfileJson(raw, scope, scopeDir, lockfilePath);
	} catch (err) {
		return {
			scope,
			scopeDir,
			lockfilePath,
			exists: true,
			entries: [],
			unlockedLocal: [],
			error: err instanceof Error ? err.message : String(err),
		};
	}
}

interface ExecResult {
	code: number;
	stdout: string;
	stderr: string;
}

function runNpxSkills(args: string[], cwd: string, timeoutMs: number, signal?: AbortSignal): Promise<ExecResult> {
	return new Promise((resolvePromise, rejectPromise) => {
		const cmd = process.platform === "win32" ? "npx.cmd" : "npx";
		const child = execFile(
			cmd,
			["--yes", "skills", ...args],
			{
				cwd,
				timeout: timeoutMs,
				maxBuffer: 4 * 1024 * 1024,
				env: {
					...process.env,
					NO_COLOR: "1",
					FORCE_COLOR: "0",
				},
				signal,
			},
			(err, stdout, stderr) => {
				if (err && (err as NodeJS.ErrnoException).name === "AbortError") {
					rejectPromise(new Error("Cancelled"));
					return;
				}
				const exitCode =
					err && typeof (err as { code?: unknown }).code === "number"
						? ((err as { code: number }).code)
						: err
							? 1
							: 0;
				resolvePromise({
					code: exitCode,
					stdout: String(stdout ?? ""),
					stderr: String(stderr ?? ""),
				});
			},
		);
		child.stdin?.end();
	});
}

function extractCliError(res: ExecResult, parsed: unknown): string {
	if (Array.isArray(parsed)) {
		const failed = parsed.find((x) => x && typeof x === "object" && (x as { status?: string }).status === "failed") as
			| { error?: string; name?: string }
			| undefined;
		if (failed?.error) return failed.error;
	}
	const combined = stripAnsiCodes(`${res.stderr}\n${res.stdout}`).trim();
	const lines = combined
		.split("\n")
		.map((l) => l.replace(/^[│◇●◆■▲└╰\s]+/, "").trim())
		.filter((l) => l.length > 0 && !l.startsWith("[") && !l.startsWith("{") && !l.startsWith("}") && !l.startsWith("]"));
	return lines[lines.length - 1] ?? `skills CLI exited with code ${res.code}`;
}

export function createSkillsCliClient(): SkillsCliClient {
	return {
		readLockfile(scope, projectCwd) {
			return readSkillsLockfile(scope, projectCwd);
		},

		async findSkills(query, signal) {
			const clean = query.trim();
			if (!clean) return [];
			const res = await runNpxSkills(["find", clean], homedir(), 25_000, signal);
			const parsed = parseSkillsFindOutput(`${res.stdout}\n${res.stderr}`);
			if (res.code !== 0 && parsed.length === 0) {
				throw new Error(extractCliError(res, null));
			}
			return parsed;
		},

		async listRepoSkills(source, signal) {
			const clean = source.trim();
			if (!clean) return [];
			const res = await runNpxSkills(["add", clean, "--list", "--no-telemetry"], homedir(), 60_000, signal);
			const parsed = parseSkillsRepoListOutput(`${res.stdout}\n${res.stderr}`);
			if (res.code !== 0 && parsed.length === 0) {
				throw new Error(extractCliError(res, null));
			}
			return parsed;
		},

		async addSkills({ source, skills, scope, projectCwd, signal }) {
			const scopeDir = resolveSkillScopeDir(scope, projectCwd);
			const args = ["add", source.trim()];
			if (skills && skills.length > 0) args.push("-s", ...skills);
			else args.push("-s", "*");
			args.push("-a", "pi", "-y", "--json", "--no-telemetry");
			const res = await runNpxSkills(args, scopeDir, 90_000, signal);
			const parsed = extractTrailingJson<Array<{ name?: string; status?: string; error?: string }>>(res.stdout);
			if (Array.isArray(parsed)) {
				const installed = parsed.filter((r) => r.status !== "failed" && r.name).map((r) => r.name!);
				const failed = parsed.filter((r) => r.status === "failed");
				if (installed.length > 0) {
					const failNote = failed.length > 0 ? ` (${failed.length} failed)` : "";
					return {
						ok: true,
						skills: installed,
						summary: `Installed ${installed.length} skill${installed.length === 1 ? "" : "s"} (${scope === "user" ? "User ~" : "Project"})${failNote}`,
					};
				}
				return {
					ok: false,
					skills: [],
					summary: "Install failed",
					error: failed[0]?.error ?? extractCliError(res, parsed),
				};
			}
			if (res.code === 0) {
				return {
					ok: true,
					skills: skills ?? [],
					summary: `Installed from ${source.trim()} (${scope === "user" ? "User ~" : "Project"})`,
				};
			}
			return { ok: false, skills: [], summary: "Install failed", error: extractCliError(res, parsed) };
		},

		async removeSkills({ names, scope, projectCwd, signal }) {
			const cleanNames = names.map((n) => n.trim()).filter(Boolean);
			if (cleanNames.length === 0) return { ok: false, skills: [], summary: "Nothing to remove", error: "No skill selected" };
			const scopeDir = resolveSkillScopeDir(scope, projectCwd);
			const args = ["remove", ...cleanNames, "-y", "--json", "--no-telemetry"];
			const res = await runNpxSkills(args, scopeDir, 45_000, signal);
			const parsed = extractTrailingJson<Array<{ name?: string; status?: string; error?: string }>>(res.stdout);
			if (Array.isArray(parsed)) {
				const removed = parsed.filter((r) => r.status === "removed" && r.name).map((r) => r.name!);
				if (removed.length > 0) {
					return {
						ok: true,
						skills: removed,
						summary: `Removed ${removed.join(", ")} (${scope === "user" ? "User ~" : "Project"})`,
					};
				}
			}
			if (res.code === 0) {
				return {
					ok: true,
					skills: cleanNames,
					summary: `Removed ${cleanNames.join(", ")} (${scope === "user" ? "User ~" : "Project"})`,
				};
			}
			return { ok: false, skills: [], summary: "Remove failed", error: extractCliError(res, parsed) };
		},

		async checkSkills(scope, projectCwd, signal) {
			const scopeDir = resolveSkillScopeDir(scope, projectCwd);
			const res = await runNpxSkills(["check", "--json", "--no-telemetry"], scopeDir, 45_000, signal);
			const parsed = extractTrailingJson<SkillCheckEntry[]>(res.stdout);
			if (Array.isArray(parsed)) return parsed;
			if (res.code !== 0) throw new Error(extractCliError(res, parsed));
			return [];
		},

		async updateSkills({ names, scope, projectCwd, signal }) {
			const scopeDir = resolveSkillScopeDir(scope, projectCwd);
			const cleanNames = (names ?? []).map((n) => n.trim()).filter(Boolean);
			const args = ["update", ...cleanNames, "-y", "--json", "--no-telemetry"];
			const res = await runNpxSkills(args, scopeDir, 90_000, signal);
			const parsed = extractTrailingJson<Array<{ name?: string; status?: string; error?: string }>>(res.stdout);
			if (Array.isArray(parsed)) {
				const updated = parsed.filter((r) => r.status === "updated" && r.name).map((r) => r.name!);
				const upToDate = parsed.filter((r) => r.status === "up_to_date").length;
				const failed = parsed.filter((r) => r.status === "failed" || r.status === "error");
				if (updated.length > 0) {
					return {
						ok: true,
						skills: updated,
						summary: `Updated ${updated.length} skill${updated.length === 1 ? "" : "s"}${failed.length ? ` (${failed.length} failed)` : ""}`,
					};
				}
				if (failed.length === 0) {
					return {
						ok: true,
						skills: [],
						summary: upToDate > 0 ? `All ${upToDate} skill${upToDate === 1 ? "" : "s"} already up to date` : "No locked skills to update",
					};
				}
				return { ok: false, skills: [], summary: "Update failed", error: failed[0]?.error ?? extractCliError(res, parsed) };
			}
			if (res.code === 0) {
				return { ok: true, skills: cleanNames, summary: "Skills updated" };
			}
			return { ok: false, skills: [], summary: "Update failed", error: extractCliError(res, parsed) };
		},

		async restoreLockedSkills(scope, projectCwd, signal) {
			const scopeDir = resolveSkillScopeDir(scope, projectCwd);
			const args = ["install", "-a", "pi", "-y", "--no-telemetry"];
			const res = await runNpxSkills(args, scopeDir, 120_000, signal);
			if (res.code === 0) {
				return {
					ok: true,
					skills: [],
					summary: `Restored skills from ${scope === "user" ? "~/skills-lock.json" : "project skills-lock.json"}`,
				};
			}
			return { ok: false, skills: [], summary: "Restore failed", error: extractCliError(res, null) };
		},
	};
}
