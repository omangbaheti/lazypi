import { closeSync, existsSync, openSync, readFileSync, readSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, sep } from "node:path";
import { stripUtf8Bom } from "./terminal.ts";

/** Read at most `maxBytes` from the start of a UTF-8 file without loading huge files into memory. */
export function readFileHead(filePath: string, maxBytes: number): string | undefined {
	if (!filePath || !existsSync(filePath)) return undefined;
	let fd: number | undefined;
	try {
		fd = openSync(filePath, "r");
		const buf = Buffer.allocUnsafe(maxBytes);
		const bytesRead = readSync(fd, buf, 0, maxBytes, 0);
		return stripUtf8Bom(buf.subarray(0, bytesRead).toString("utf8"));
	} catch {
		return undefined;
	} finally {
		if (fd !== undefined) {
			try {
				closeSync(fd);
			} catch {
				// ignore close errors
			}
		}
	}
}

/**
 * 12 distinct terminal-native ANSI foreground colors.
 * Adapts automatically to any custom Alacritty/Ghostty/Kitty/WezTerm theme (zero RGB background slabs).
 */
export const GROUP_COLOR_PALETTE = [
	"\x1b[36m", // cyan
	"\x1b[35m", // magenta
	"\x1b[33m", // yellow
	"\x1b[32m", // green
	"\x1b[34m", // blue
	"\x1b[31m", // red
	"\x1b[96m", // bright cyan
	"\x1b[95m", // bright magenta
	"\x1b[92m", // bright green
	"\x1b[93m", // bright yellow
	"\x1b[94m", // bright blue
	"\x1b[91m", // bright red
] as const;

export interface SkillGroupCandidate {
	name: string;
	scope: "global" | "project" | "package" | "runtime";
	source: string;
	filePath: string;
	description?: string;
}

export interface ResolveSkillGroupsOptions {
	cwd: string;
	homeDir?: string;
	customGroups?: Readonly<Record<string, string>>;
}

function readSkillLockSources(paths: string[]): Map<string, string> {
	const map = new Map<string, string>();
	for (const lockPath of paths) {
		if (!existsSync(lockPath)) continue;
		try {
			const parsed = JSON.parse(stripUtf8Bom(readFileSync(lockPath, "utf8"))) as {
				skills?: Record<string, { source?: string; sourceUrl?: string }>;
			};
			if (!parsed?.skills || typeof parsed.skills !== "object") continue;
			for (const [skillName, info] of Object.entries(parsed.skills)) {
				const rawSource = info?.source || info?.sourceUrl || "";
				if (!rawSource) continue;
				const cleanRepo = rawSource
					.replace(/\.git$/i, "")
					.split("/")
					.filter(Boolean)
					.pop();
				if (cleanRepo) {
					map.set(skillName, cleanRepo.toLowerCase());
				}
			}
		} catch {
			// ignore malformed lockfiles
		}
	}
	return map;
}

function readFrontmatterGroup(filePath: string): string | undefined {
	const raw = readFileHead(filePath, 2048);
	if (!raw) return undefined;
	const fm = raw.match(/^---\r?\n([\s\S]*?)\r?\n---/);
	if (!fm) return undefined;
	const m = fm[1]!.match(/^(?:group|category|pack)\s*:\s*["']?([a-zA-Z0-9._-]+)["']?/m);
	return m?.[1]?.trim().toLowerCase();
}

function cleanPackageGroupName(source: string): string {
	let s = source.trim();
	if (s.startsWith("npm:")) s = s.slice(4);
	if (s.startsWith("git:")) s = s.slice(4);
	const atIdx = s.lastIndexOf("@");
	if (atIdx > 0) s = s.slice(0, atIdx);
	const parts = s.replace(/\.git$/, "").split("/").filter(Boolean);
	return (parts.at(-1) ?? s).toLowerCase();
}

function detectNestedSubdirGroup(filePath: string): string | undefined {
	if (!filePath) return undefined;
	// Match .../skills/<group>/<skillName>/SKILL.md
	const parts = filePath.split(sep).filter(Boolean);
	const skillsIdx = parts.lastIndexOf("skills");
	if (skillsIdx >= 0 && parts.length - skillsIdx >= 4) {
		const candidate = parts[skillsIdx + 1];
		if (candidate && candidate !== "SKILL.md") {
			return candidate.toLowerCase();
		}
	}
	return undefined;
}

function detectRouterPackMembers(
	skills: readonly SkillGroupCandidate[],
	alreadyGrouped: ReadonlyMap<string, string>,
): Map<string, string> {
	const skillNames = new Set(skills.map((s) => s.name));
	const discovered = new Map<string, string>();

	for (const skill of skills) {
		if (!skill.filePath || !existsSync(skill.filePath)) continue;
		const askMatch = skill.name.match(/^ask-([a-z0-9_-]+)$/);
		const rootMatch = skill.name.match(/^([a-z0-9_-]+)-root$/);
		const packName = askMatch?.[1] ?? rootMatch?.[1];
		if (!packName) continue;

		try {
			const content = readFileSync(skill.filePath, "utf8");
			const looksLikeRouter =
				Boolean(rootMatch) ||
				/router over the skills|skills in this repo|select the smallest useful/i.test(content);
			if (!looksLikeRouter) continue;

			if (!alreadyGrouped.has(skill.name)) {
				discovered.set(skill.name, packName.toLowerCase());
			}

			// Extract `/skill-name` or backticked `skill-name` references to other installed skills
			const slashRefs = content.match(/\/([a-z0-9][a-z0-9-]*)/g) ?? [];
			for (const ref of slashRefs) {
				const target = ref.slice(1);
				if (skillNames.has(target) && !alreadyGrouped.has(target) && !discovered.has(target)) {
					discovered.set(target, packName.toLowerCase());
				}
			}
			const tickRefs = content.match(/`([a-z0-9][a-z0-9-]*)`/g) ?? [];
			for (const ref of tickRefs) {
				const target = ref.slice(1, -1);
				if (skillNames.has(target) && !alreadyGrouped.has(target) && !discovered.has(target)) {
					discovered.set(target, packName.toLowerCase());
				}
			}
		} catch {
			// ignore read errors
		}
	}

	return discovered;
}

function inferFallbackGroup(skill: SkillGroupCandidate): string {
	const name = skill.name.toLowerCase();
	if (skill.scope === "project") return "project";
	if (skill.scope === "runtime") return "runtime";
	if (name.startsWith("writing-")) return "writing";
	if (
		name.startsWith("fixing-") ||
		name.startsWith("ui-") ||
		name.endsWith("-ui") ||
		name.endsWith("-canvas") ||
		name.includes("design") ||
		name === "device-frames" ||
		name === "hallmark"
	) {
		return "ui-skills";
	}
	if (
		name.startsWith("setup-") ||
		name.startsWith("git-") ||
		name.startsWith("migrate-") ||
		name === "find-skills"
	) {
		return "tooling";
	}
	return "local";
}

/**
 * Deterministically assigns a distinct terminal-native ANSI color to every unique group.
 * Automatically scales as new skill groups are added!
 */
export function assignGroupColors(groups: Iterable<string>): Map<string, string> {
	const uniqueSorted = Array.from(new Set(groups)).sort((a, b) => a.localeCompare(b));
	const colorMap = new Map<string, string>();
	for (let i = 0; i < uniqueSorted.length; i++) {
		const group = uniqueSorted[i]!;
		colorMap.set(group, GROUP_COLOR_PALETTE[i % GROUP_COLOR_PALETTE.length]!);
	}
	return colorMap;
}

/**
 * Resolves an extensible group name + distinct ANSI color for every skill.
 * Priority:
 * 1. User override in `lazypi.json` (`skillGroups`)
 * 2. Explicit frontmatter `group:` / `category:` / `pack:` in SKILL.md
 * 3. `.skill-lock.json` source repo (global `~/.agents/.skill-lock.json` or project `.agents/.skill-lock.json`)
 * 4. Pi package name (`scope === "package"`)
 * 5. Nested directory group (`skills/<group>/<skill>/SKILL.md`)
 * 6. Router skill pack discovery (`ask-<pack>`, `<pack>-root`)
 * 7. Project scope / domain fallback (`project`, `ui-skills`, `writing`, `tooling`, `local`)
 */
export function resolveSkillGroups(
	skills: readonly SkillGroupCandidate[],
	options: ResolveSkillGroupsOptions,
): Map<string, { group: string; color: string }> {
	const home = options.homeDir ?? homedir();
	const lockSources = readSkillLockSources([
		join(home, ".agents", ".skill-lock.json"),
		join(options.cwd, ".agents", ".skill-lock.json"),
	]);

	const groupBySkill = new Map<string, string>();

	// Pass 1: explicit frontmatter, user overrides, lockfile repos, Pi packages, nested subdirs
	for (const skill of skills) {
		const custom = options.customGroups?.[skill.name]?.trim().toLowerCase();
		if (custom) {
			groupBySkill.set(skill.name, custom);
			continue;
		}
		const fmGroup = readFrontmatterGroup(skill.filePath);
		if (fmGroup) {
			groupBySkill.set(skill.name, fmGroup);
			continue;
		}
		const lockGroup = lockSources.get(skill.name);
		if (lockGroup) {
			groupBySkill.set(skill.name, lockGroup);
			continue;
		}
		if (skill.scope === "package" && skill.source) {
			groupBySkill.set(skill.name, cleanPackageGroupName(skill.source));
			continue;
		}
		const nested = detectNestedSubdirGroup(skill.filePath);
		if (nested && nested !== basename(dirname(skill.filePath)).toLowerCase()) {
			groupBySkill.set(skill.name, nested);
			continue;
		}
	}

	// Pass 2: router skill pack discovery (`ask-emil`, `ask-matt`, `ui-skills-root`, etc.)
	const routerGroups = detectRouterPackMembers(skills, groupBySkill);
	for (const [skillName, group] of routerGroups) {
		if (!groupBySkill.has(skillName)) {
			groupBySkill.set(skillName, group);
		}
	}

	// Pass 3: clean fallback for any remaining standalone local skills
	for (const skill of skills) {
		if (!groupBySkill.has(skill.name)) {
			groupBySkill.set(skill.name, inferFallbackGroup(skill));
		}
	}

	const colorMap = assignGroupColors(groupBySkill.values());
	const resolved = new Map<string, { group: string; color: string }>();
	for (const skill of skills) {
		const group = groupBySkill.get(skill.name) ?? "local";
		resolved.set(skill.name, {
			group,
			color: colorMap.get(group) ?? GROUP_COLOR_PALETTE[0],
		});
	}
	return resolved;
}
