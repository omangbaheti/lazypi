import { closeSync, existsSync, openSync, readFileSync, readSync } from "node:fs"; import { homedir } from "node:os"; import { basename, dirname, join, sep } from "node:path"; import { readJsonFile, stripUtf8Bom } from "./fs-utils.ts"; import { stripYamlFrontmatter } from "./text-utils.ts";

export function readFileHead(filePath: string, maxBytes: number): string | undefined {
	if (!filePath || !existsSync(filePath)) return undefined; let fd: number | undefined; try {
		fd = openSync(filePath, "r"); const buf = Buffer.allocUnsafe(maxBytes); const bytesRead = readSync(fd, buf, 0, maxBytes, 0); return stripUtf8Bom(buf.subarray(0, bytesRead).toString("utf8")).text;
	} catch {
		return undefined;
	} finally {
		if (fd !== undefined) {
			try {
				closeSync(fd);
			} catch {}
		}
	}
}

export const GROUP_COLOR_PALETTE = [
	"\x1b[36m",
	"\x1b[35m",
	"\x1b[33m",
	"\x1b[32m",
	"\x1b[34m",
	"\x1b[31m",
	"\x1b[96m",
	"\x1b[95m",
	"\x1b[92m",
	"\x1b[93m",
	"\x1b[94m",
	"\x1b[91m",
] as const;

export interface SkillGroupCandidate {
	name: string; scope: "global" | "project" | "package" | "runtime"; source: string; filePath: string; description?: string;
}

export interface ResolveSkillGroupsOptions {
	cwd: string; homeDir?: string; customGroups?: Readonly<Record<string, string>>;
}

const GENERIC_SKILL_REPO_NAMES = new Set(["skills", "agent-skills", "agents-skills", "claude-skills", "pi-skills"]);

function formatLockRepoGroup(rawSource: string): string | undefined {
	const parts = rawSource
		.trim()
		.replace(/\.git$/i, "")
		.split("/")
		.filter(Boolean);
	const repo = parts.at(-1)?.toLowerCase();
	if (!repo) return undefined;
	if (GENERIC_SKILL_REPO_NAMES.has(repo) && parts.length >= 2) {
		const owner = parts.at(-2)?.toLowerCase();
		if (owner && !owner.includes(".")) return `${owner}/${repo}`;
	}
	return repo;
}

function readSkillLockSources(paths: string[]): Map<string, string> {
	const map = new Map<string, string>(); for (const lockPath of paths) {
		if (!existsSync(lockPath)) continue; try {
			const parsed = readJsonFile<{ skills?: Record<string, { source?: string; sourceUrl?: string }> }>(lockPath, {}); if (!parsed.skills || typeof parsed.skills !== "object") continue; for (const [skillName, info] of Object.entries(parsed.skills)) {
				const rawSource = info?.source || info?.sourceUrl || ""; if (!rawSource) continue; const groupName = formatLockRepoGroup(rawSource);
				if (groupName) {
					map.set(skillName, groupName);
				}
			}
		} catch {}
	}
	return map;
}

function readFrontmatterGroup(filePath: string): string | undefined {
	const raw = readFileHead(filePath, 2048); if (!raw) return undefined; const { frontmatter } = stripYamlFrontmatter(raw); return (frontmatter.group ?? frontmatter.category ?? frontmatter.pack)?.trim().toLowerCase();
}

function cleanPackageGroupName(source: string): string {
	let s = source.trim(); if (s.startsWith("npm:")) s = s.slice(4); if (s.startsWith("git:")) s = s.slice(4); const atIdx = s.lastIndexOf("@"); if (atIdx > 0) s = s.slice(0, atIdx); const parts = s
		.replace(/\.git$/, "")
		.split("/")
		.filter(Boolean);
	return (parts.at(-1) ?? s).toLowerCase();
}

function detectNestedSubdirGroup(filePath: string): string | undefined {
	if (!filePath) return undefined; const parts = filePath.split(sep).filter(Boolean); const skillsIdx = parts.lastIndexOf("skills"); if (skillsIdx >= 0 && parts.length - skillsIdx >= 4) {
		const candidate = parts[skillsIdx + 1]; if (candidate && candidate !== "SKILL.md") {
			return candidate.toLowerCase();
		}
	}
	return undefined;
}

function detectRouterPackMembers(skills: readonly SkillGroupCandidate[], alreadyGrouped: ReadonlyMap<string, string>): Map<string, string> {
	const skillNames = new Set(skills.map((s) => s.name)); const discovered = new Map<string, string>();

	for (const skill of skills) {
		if (!skill.filePath || !existsSync(skill.filePath)) continue; const askMatch = skill.name.match(/^ask-([a-z0-9_-]+)$/); const rootMatch = skill.name.match(/^([a-z0-9_-]+)-root$/); const packName = askMatch?.[1] ?? rootMatch?.[1]; if (!packName) continue;

		try {
			const content = readFileSync(skill.filePath, "utf8"); const looksLikeRouter = Boolean(rootMatch) || /router over the skills|skills in this repo|select the smallest useful/i.test(content); if (!looksLikeRouter) continue;

			if (!alreadyGrouped.has(skill.name)) {
				discovered.set(skill.name, packName.toLowerCase());
			}

			const slashRefs = content.match(/\/([a-z0-9][a-z0-9-]*)/g) ?? []; for (const ref of slashRefs) {
				const target = ref.slice(1); if (skillNames.has(target) && !alreadyGrouped.has(target) && !discovered.has(target)) {
					discovered.set(target, packName.toLowerCase());
				}
			}
			const tickRefs = content.match(/`([a-z0-9][a-z0-9-]*)`/g) ?? []; for (const ref of tickRefs) {
				const target = ref.slice(1, -1); if (skillNames.has(target) && !alreadyGrouped.has(target) && !discovered.has(target)) {
					discovered.set(target, packName.toLowerCase());
				}
			}
		} catch {}
	}

	return discovered;
}

function inferFallbackGroup(skill: SkillGroupCandidate): string {
	const name = skill.name.toLowerCase(); if (skill.scope === "project") return "project"; if (skill.scope === "runtime") return "runtime"; if (name.startsWith("writing-")) return "writing"; if (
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
	if (name.startsWith("setup-") || name.startsWith("git-") || name.startsWith("migrate-") || name === "find-skills") {
		return "tooling";
	}
	return "local";
}

export function assignGroupColors(groups: Iterable<string>): Map<string, string> {
	const uniqueSorted = Array.from(new Set(groups)).sort((a, b) => a.localeCompare(b)); const colorMap = new Map<string, string>(); for (let i = 0; i < uniqueSorted.length; i++) {
		const group = uniqueSorted[i]!; colorMap.set(group, GROUP_COLOR_PALETTE[i % GROUP_COLOR_PALETTE.length]!);
	}
	return colorMap;
}

export function resolveSkillGroups(skills: readonly SkillGroupCandidate[], options: ResolveSkillGroupsOptions): Map<string, { group: string; color: string }> {
	const home = options.homeDir ?? homedir(); const lockSources = readSkillLockSources([
		join(home, ".agents", ".skill-lock.json"),
		join(home, "skills-lock.json"),
		join(options.cwd, ".agents", ".skill-lock.json"),
		join(options.cwd, "skills-lock.json"),
	]);

	const groupBySkill = new Map<string, string>();

	for (const skill of skills) {
		const custom = options.customGroups?.[skill.name]?.trim().toLowerCase(); if (custom) {
			groupBySkill.set(skill.name, custom); continue;
		}
		const fmGroup = readFrontmatterGroup(skill.filePath); if (fmGroup) {
			groupBySkill.set(skill.name, fmGroup); continue;
		}
		const lockGroup = lockSources.get(skill.name); if (lockGroup) {
			groupBySkill.set(skill.name, lockGroup); continue;
		}
		if (skill.scope === "package" && skill.source) {
			groupBySkill.set(skill.name, cleanPackageGroupName(skill.source)); continue;
		}
		const nested = detectNestedSubdirGroup(skill.filePath); if (nested && nested !== basename(dirname(skill.filePath)).toLowerCase()) {
			groupBySkill.set(skill.name, nested); continue;
		}
	}

	const routerGroups = detectRouterPackMembers(skills, groupBySkill); for (const [skillName, group] of routerGroups) {
		if (!groupBySkill.has(skillName)) {
			groupBySkill.set(skillName, group);
		}
	}

	for (const skill of skills) {
		if (!groupBySkill.has(skill.name)) {
			groupBySkill.set(skill.name, inferFallbackGroup(skill));
		}
	}

	const colorMap = assignGroupColors(groupBySkill.values()); const resolved = new Map<string, { group: string; color: string }>(); for (const skill of skills) {
		const group = groupBySkill.get(skill.name) ?? "local"; resolved.set(skill.name, { group, color: colorMap.get(group) ?? GROUP_COLOR_PALETTE[0] });
	}
	return resolved;
}
