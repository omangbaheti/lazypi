import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { basename, dirname, resolve, sep } from "node:path";
import { LruCache } from "./fs-utils.ts";
import { findIgnoredRanges, isOffsetInsideRanges, scoreFuzzyText, spliceOutSpans, stripYamlFrontmatter } from "./text-utils.ts";
import { extractCondensedThreadRefs, isExplicitThreadTagQuery } from "./thread-tags.ts";
import type { FuzzyCommandSuggestion, ManagedSkill } from "./types.ts";

export const SKILL_TAG_PREFIX = "skill:";

export interface SkillSubcommand {
	name: string;
	description: string;
	referencePath?: string;
}

export interface SkillTagMention {
	raw: string;
	name: string;
	subcommand?: string;
	start: number;
	end: number;
}

export interface FailedSkillExpansion {
	name: string;
	filePath: string;
	error: string;
}

export interface ExpandSkillTagsResult {
	text: string;
	remainingText: string;
	injectedSkills: ManagedSkill[];
	unknownSkills: string[];
	failedSkills: FailedSkillExpansion[];
	changed: boolean;
}

const SKILL_BLOCK_RE = /<skill\s+name="([^"]+)"\s+location="[^"]*">[\s\S]*?<\/skill>/g;
const SKILL_SUBCOMMAND_BLOCK_RE = /<skill_subcommand\s+skill="([^"]+)"\s+command="([^"]+)"(?:\s+location="[^"]*")?>[\s\S]*?<\/skill_subcommand>/g;
const SKILL_TAG_MENTION_RE = /(^|[\s(\[{])(@skill:([A-Za-z0-9][A-Za-z0-9_-]*(?:\.[A-Za-z0-9_-]+)*)(?::([A-Za-z0-9][A-Za-z0-9_-]*))?)(?=$|[\s.,;:!?)\]}])/g;
const SUBCOMMAND_SECTION_RE = /^#{2,3}\s+(?:commands|subcommands|sub-commands|sub-skills|subskills|playbooks|actions)\s*$/i;
const HEADER_SKIP_WORDS = new Set(["command", "commands", "subcommand", "subcommands", "name", "skill", "sub-skill", "playbook", "action", "mode"]);
const SUBCMD_NAME_RE = /^[a-z][a-z0-9_-]{0,47}$/i;
const BACKTICK_RE = new RegExp("\x60([^\x60]+)\x60", "g");
const BACKTICK_FIRST_RE = new RegExp("\x60([^\x60]+)\x60");
const BULLET_SUBCMD_RE = new RegExp("^[-*+]\\s+(?:\x60\\/?([^\x60]+)\x60|\\*\\*([^*]+)\\*\\*)\\s*(?:[:—–-]\\s*|\\s+)(.*)$");
const FENCE_PREFIX = "\x60\x60\x60";

const skillSubcommandsCache = new LruCache<string, { sig: string; items: SkillSubcommand[] }>(256);

export function isExplicitSkillTagQuery(query: string): boolean {
	return query.trim().toLowerCase().startsWith(SKILL_TAG_PREFIX);
}

export function shouldSearchSkillsForAtQuery(query: string): boolean {
	const trimmed = query.trim();
	if (!trimmed) return true;
	if (isExplicitSkillTagQuery(trimmed)) return true;
	if (isExplicitThreadTagQuery(trimmed)) return false;
	if (trimmed.includes("/") || trimmed.includes("\\")) return false;
	if (/^c\d/i.test(trimmed)) return false;
	return true;
}

export function formatSkillTagDescription(skill: ManagedSkill): string {
	const parts: string[] = [];
	if (skill.state === "model-disabled") {
		parts.push("model-off");
	} else if (skill.state === "disabled") {
		parts.push("off");
	}
	const group = skill.group?.trim();
	if (group) parts.push(group);
	const desc = (skill.description ?? "").replace(/\s+/g, " ").trim();
	if (desc) parts.push(desc);
	return parts.join(" · ") || "skill";
}

function resolveSafeSubcommandPath(skillDir: string | undefined, rawHref: string | undefined): string | undefined {
	if (!skillDir || !rawHref) return undefined;
	const clean = rawHref.trim().split("#")[0]?.split("?")[0]?.trim() ?? "";
	if (!clean || /^https?:\/\//i.test(clean) || !clean.toLowerCase().endsWith(".md")) return undefined;
	const base = resolve(skillDir);
	const resolved = resolve(base, clean);
	if (resolved !== base && !resolved.startsWith(base + sep)) return undefined;
	return resolved;
}

function cleanMarkdownCell(raw: string, skillDir?: string): { text: string; referencePath?: string } {
	let referencePath: string | undefined;
	const cleaned = raw
		.replace(/\[([^\]]+)\]\(([^)]+)\)/g, (_m, label: string, href: string) => {
			if (!referencePath) referencePath = resolveSafeSubcommandPath(skillDir, href);
			return label.trim();
		})
		.replace(BACKTICK_RE, "$1")
		.replace(/\*\*([^*]+)\*\*/g, "$1")
		.replace(/\*([^*]+)\*/g, "$1")
		.replace(/\s+/g, " ")
		.trim();
	return { text: cleaned, referencePath };
}

function extractCommandToken(rawCell: string): string | undefined {
	const trimmed = rawCell.trim();
	const codeMatch = BACKTICK_FIRST_RE.exec(trimmed);
	const candidate = (codeMatch ? codeMatch[1]! : trimmed.replace(/^\*\*|\*\*$/g, "")).trim();
	const tokens = candidate.replace(/^\//, "").split(/\s+/).filter(Boolean);
	const token = tokens.length > 1 ? tokens[tokens.length - 1]! : tokens[0];
	if (!token || !SUBCMD_NAME_RE.test(token)) return undefined;
	if (HEADER_SKIP_WORDS.has(token.toLowerCase())) return undefined;
	return token.toLowerCase();
}

export function extractSkillSubcommandsFromContent(content: string, skillDir?: string): SkillSubcommand[] {
	if (!content) return [];
	const body = stripYamlFrontmatter(content).body;
	const lines = body.split(/\r?\n/);
	const out: SkillSubcommand[] = [];
	const seen = new Set<string>();
	let inSection = false;
	let inFence = false;

	const add = (item: SkillSubcommand) => {
		const key = item.name.toLowerCase();
		if (!key || seen.has(key)) return;
		seen.add(key);
		out.push(item);
	};

	for (const rawLine of lines) {
		const trimmed = rawLine.trim();
		if (trimmed.startsWith(FENCE_PREFIX)) {
			inFence = !inFence;
			continue;
		}
		if (inFence) continue;
		if (/^#{1,3}\s+/.test(trimmed)) {
			inSection = SUBCOMMAND_SECTION_RE.test(trimmed);
			continue;
		}
		if (!inSection || !trimmed) continue;

		if (trimmed.startsWith("|")) {
			const cells = trimmed.replace(/^\|/, "").replace(/\|$/, "").split("|").map((c) => c.trim());
			if (cells.length < 2) continue;
			if (cells.every((c) => /^:?-{2,}:?$/.test(c))) continue;
			const cmd = extractCommandToken(cells[0] ?? "");
			if (!cmd) continue;
			const parsed = cleanMarkdownCell(cells.slice(1).join(" · "), skillDir);
			add({ name: cmd, description: parsed.text || cmd, ...(parsed.referencePath ? { referencePath: parsed.referencePath } : {}) });
			continue;
		}

		const bulletMatch = BULLET_SUBCMD_RE.exec(trimmed);
		if (bulletMatch) {
			const rawToken = (bulletMatch[1] ?? bulletMatch[2] ?? "").trim();
			const cmd = extractCommandToken(rawToken);
			if (!cmd) continue;
			const parsed = cleanMarkdownCell(bulletMatch[3] ?? "", skillDir);
			add({ name: cmd, description: parsed.text || cmd, ...(parsed.referencePath ? { referencePath: parsed.referencePath } : {}) });
		}
	}

	return out;
}

function scanSubcommandDir(dirPath: string): SkillSubcommand[] {
	if (!existsSync(dirPath)) return [];
	const out: SkillSubcommand[] = [];
	try {
		for (const ent of readdirSync(dirPath, { withFileTypes: true })) {
			if (!ent.isFile() || !ent.name.toLowerCase().endsWith(".md")) continue;
			const slug = basename(ent.name, ".md").toLowerCase();
			if (!SUBCMD_NAME_RE.test(slug) || slug === "readme") continue;
			const fullPath = resolve(dirPath, ent.name);
			let desc = slug;
			try {
				const raw = stripYamlFrontmatter(readFileSync(fullPath, "utf8")).body;
				const firstLine = raw.split(/\r?\n/).map((l) => l.replace(/^#+\s*/, "").trim()).find(Boolean);
				if (firstLine) desc = firstLine.slice(0, 120);
			} catch {}
			out.push({ name: slug, description: desc, referencePath: fullPath });
		}
	} catch {}
	return out;
}

export function getSkillSubcommands(
	skill: Pick<ManagedSkill, "name" | "filePath">,
	options?: { readFile?: (filePath: string) => string },
): SkillSubcommand[] {
	if (!skill.filePath) return [];
	const skillDir = dirname(skill.filePath);
	if (options?.readFile) {
		try {
			return extractSkillSubcommandsFromContent(options.readFile(skill.filePath), skillDir);
		} catch {
			return [];
		}
	}
	let sig = "";
	try {
		const st = statSync(skill.filePath);
		sig = st.mtimeMs + ":" + st.size;
	} catch {
		return [];
	}
	const cached = skillSubcommandsCache.get(skill.filePath);
	if (cached && cached.sig === sig) return cached.items;

	let items: SkillSubcommand[] = [];
	try {
		const raw = readFileSync(skill.filePath, "utf8");
		items = extractSkillSubcommandsFromContent(raw, skillDir);
	} catch {
		items = [];
	}

	const seen = new Set(items.map((i) => i.name.toLowerCase()));
	for (const subDirName of ["commands", "subskills"]) {
		for (const item of scanSubcommandDir(resolve(skillDir, subDirName))) {
			if (!seen.has(item.name.toLowerCase())) {
				seen.add(item.name.toLowerCase());
				items.push(item);
			}
		}
	}

	skillSubcommandsCache.set(skill.filePath, { sig, items });
	return items;
}

function rankedScore(
	query: string,
	target: string,
	weights: readonly [number, number, number, number],
	prefixFactor: number,
	subFactor: number,
): number | null {
	const score = scoreFuzzyText(query, target);
	if (score === null) return null;
	if (score === 0) return weights[0];
	if (score < 10) return weights[1] + (target.length - query.length) * prefixFactor;
	if (score < 40) return weights[2] + target.indexOf(query) * subFactor;
	return weights[3] + score - 40;
}

function scoreSkillEntry(skill: ManagedSkill, queryLower: string): number | null {
	const name = skill.name.toLowerCase();
	const group = (skill.group ?? "").toLowerCase();
	const desc = (skill.description ?? "").replace(/\s+/g, " ").trim().toLowerCase();
	let best = rankedScore(queryLower, name, [-225, -145, -92, 5], 0.5, 1.5);
	if (group) {
		const groupScore = rankedScore(queryLower, group, [-75, -55, -35, Infinity], 0.4, 0.5);
		if (groupScore !== null && Number.isFinite(groupScore) && (queryLower.length >= 2 || !group.includes(queryLower) || group.startsWith(queryLower))) {
			best = Math.min(best ?? Infinity, groupScore);
		}
	}
	const descIdx = queryLower.length >= 2 ? desc.indexOf(queryLower) : -1;
	if (descIdx >= 0 && scoreFuzzyText(queryLower, desc, true) !== null) best = Math.min(best ?? Infinity, 15 + descIdx * 0.1);
	if (best === null && queryLower === "skill") best = -50;
	return best === null ? null : best + name.length * 0.08;
}

function scoreSubcommandEntry(skill: ManagedSkill, sub: SkillSubcommand, queryLower: string): number | null {
	const subLower = sub.name.toLowerCase();
	const fullLower = skill.name.toLowerCase() + ":" + subLower;
	const descLower = sub.description.toLowerCase();
	let best = rankedScore(queryLower, subLower, [-210, -135, -80, 12], 0.5, 1.2);
	const fullScore = rankedScore(queryLower, fullLower, [-220, -140, -85, 8], 0.4, 1.0);
	if (fullScore !== null) best = Math.min(best ?? Infinity, fullScore);
	if (queryLower.length >= 2) {
		const descIdx = descLower.indexOf(queryLower);
		if (descIdx >= 0) best = Math.min(best ?? Infinity, 20 + descIdx * 0.1);
	}
	return best === null ? null : best + subLower.length * 0.05;
}

export function searchSkillTagSuggestions(
	skills: readonly ManagedSkill[],
	rawQuery: string,
	options?: { limit?: number; readFile?: (filePath: string) => string },
): FuzzyCommandSuggestion[] {
	if (skills.length === 0) return [];
	const limit = options?.limit ?? 10;
	const explicit = isExplicitSkillTagQuery(rawQuery);
	const cleanQuery = (explicit ? rawQuery.slice(SKILL_TAG_PREFIX.length) : rawQuery).trim().toLowerCase();

	if (!cleanQuery) {
		return [...skills]
			.sort((a, b) => a.name.localeCompare(b.name))
			.slice(0, limit)
			.map((skill, idx) => ({
				value: "@skill:" + skill.name,
				label: "@skill:" + skill.name,
				description: formatSkillTagDescription(skill),
				kind: "skill",
				score: idx,
			}));
	}

	const sepMatch = /^([a-z0-9][a-z0-9._-]*)[:/](.*)$/i.exec(cleanQuery);
	if (sepMatch) {
		const parentQuery = sepMatch[1]!.toLowerCase();
		const subQuery = sepMatch[2]!.trim().toLowerCase();
		const matchingParents = skills
			.map((skill) => ({ skill, score: rankedScore(parentQuery, skill.name.toLowerCase(), [-225, -145, -92, 5], 0.5, 1.5) }))
			.filter((x): x is { skill: ManagedSkill; score: number } => x.score !== null)
			.sort((a, b) => a.score - b.score || a.skill.name.localeCompare(b.skill.name));

		const scoredSubs: Array<{ suggestion: FuzzyCommandSuggestion; sortKey: string }> = [];
		for (const { skill, score: parentScore } of matchingParents) {
			if (!subQuery) {
				const baseVal = "@skill:" + skill.name;
				scoredSubs.push({
					sortKey: baseVal.toLowerCase(),
					suggestion: {
						value: baseVal,
						label: baseVal,
						description: formatSkillTagDescription(skill),
						kind: "skill",
						score: parentScore - 5,
					},
				});
			}
			const subs = getSkillSubcommands(skill, options?.readFile ? { readFile: options.readFile } : undefined);
			for (let idx = 0; idx < subs.length; idx++) {
				const sub = subs[idx]!;
				let subScore: number | null;
				if (!subQuery) {
					subScore = parentScore + 1 + idx * 0.1;
				} else {
					subScore = scoreSubcommandEntry(skill, sub, subQuery);
					if (subScore !== null) subScore += parentScore * 0.1;
				}
				if (subScore === null) continue;
				const value = "@skill:" + skill.name + ":" + sub.name;
				scoredSubs.push({
					sortKey: value.toLowerCase(),
					suggestion: {
						value,
						label: value,
						description: skill.name + " › " + sub.description,
						kind: "skill",
						score: subScore,
					},
				});
			}
		}
		scoredSubs.sort((a, b) => a.suggestion.score - b.suggestion.score || a.sortKey.localeCompare(b.sortKey));
		return scoredSubs.slice(0, limit).map((item) => item.suggestion);
	}

	const scored: Array<{ suggestion: FuzzyCommandSuggestion; nameLower: string }> = [];
	const matchedParentSkills: Array<{ skill: ManagedSkill; score: number; exactOrPrefix: boolean }> = [];

	for (const skill of skills) {
		const score = scoreSkillEntry(skill, cleanQuery);
		if (score !== null) {
			const nameLower = skill.name.toLowerCase();
			scored.push({
				nameLower,
				suggestion: { value: "@skill:" + skill.name, label: "@skill:" + skill.name, description: formatSkillTagDescription(skill), kind: "skill", score },
			});
			const exactOrPrefix = nameLower === cleanQuery || (cleanQuery.length >= 3 && nameLower.startsWith(cleanQuery));
			if (exactOrPrefix) matchedParentSkills.push({ skill, score, exactOrPrefix });
		}
	}

	if (explicit) {
		const seenSubs = new Set<string>();
		for (const { skill, score: parentScore } of matchedParentSkills) {
			const exactParent = skill.name.toLowerCase() === cleanQuery;
			const subs = getSkillSubcommands(skill, options?.readFile ? { readFile: options.readFile } : undefined);
			for (let idx = 0; idx < subs.length; idx++) {
				const sub = subs[idx]!;
				const value = "@skill:" + skill.name + ":" + sub.name;
				const key = value.toLowerCase();
				if (seenSubs.has(key)) continue;
				seenSubs.add(key);
				scored.push({
					nameLower: key,
					suggestion: {
						value,
						label: value,
						description: skill.name + " › " + sub.description,
						kind: "skill",
						score: parentScore + (exactParent ? 2 : 25) + idx * 0.1,
					},
				});
			}
		}

		if (cleanQuery.length >= 2) {
			for (const skill of skills) {
				const subs = getSkillSubcommands(skill, options?.readFile ? { readFile: options.readFile } : undefined);
				for (const sub of subs) {
					const value = "@skill:" + skill.name + ":" + sub.name;
					const key = value.toLowerCase();
					if (seenSubs.has(key)) continue;
					const subScore = scoreSubcommandEntry(skill, sub, cleanQuery);
					if (subScore === null) continue;
					seenSubs.add(key);
					scored.push({
						nameLower: key,
						suggestion: {
							value,
							label: value,
							description: skill.name + " › " + sub.description,
							kind: "skill",
							score: subScore + 5,
						},
					});
				}
			}
		}
	}

	scored.sort((a, b) => a.suggestion.score - b.suggestion.score || a.nameLower.localeCompare(b.nameLower));
	return scored.slice(0, limit).map((item) => item.suggestion);
}

export function mergeAtSuggestions(options: {
	query: string;
	fileMatches: readonly FuzzyCommandSuggestion[];
	skillMatches: readonly FuzzyCommandSuggestion[];
	limit: number;
}): FuzzyCommandSuggestion[] {
	const { query, fileMatches, skillMatches, limit } = options;
	if (isExplicitSkillTagQuery(query)) {
		return skillMatches.slice(0, limit);
	}
	if (skillMatches.length === 0) {
		return fileMatches.slice(0, limit);
	}
	if (fileMatches.length === 0) {
		return skillMatches.slice(0, limit);
	}

	if (!query.trim()) {
		const targetSkills = Math.min(skillMatches.length, Math.max(2, Math.floor(limit * 0.4)));
		const targetFiles = Math.min(fileMatches.length, Math.max(0, limit - targetSkills));
		const leftover = Math.max(0, limit - targetFiles - targetSkills);
		const extraFiles = Math.min(Math.max(0, fileMatches.length - targetFiles), leftover);
		const extraSkills = Math.min(Math.max(0, skillMatches.length - targetSkills), Math.max(0, leftover - extraFiles));
		return [...fileMatches.slice(0, targetFiles + extraFiles), ...skillMatches.slice(0, targetSkills + extraSkills)].slice(0, limit);
	}

	const merged = [...fileMatches, ...skillMatches];
	merged.sort((a, b) => a.score - b.score || a.label.localeCompare(b.label));
	const seen = new Set<string>();
	const out: FuzzyCommandSuggestion[] = [];
	for (const item of merged) {
		if (seen.has(item.value)) continue;
		seen.add(item.value);
		out.push(item);
		if (out.length >= limit) break;
	}
	return out;
}

export function stripSkillFrontmatter(content: string): string {
	return stripYamlFrontmatter(content).body.trim();
}

export function formatSkillBlock(skill: Pick<ManagedSkill, "name" | "filePath">, body: string): string {
	const baseDir = dirname(skill.filePath);
	const trimmedBody = body.trim();
	return '<skill name="' + skill.name + '" location="' + skill.filePath + '">\nReferences are relative to ' + baseDir + '.\n\n' + trimmedBody + '\n</skill>';
}

export function formatSkillSubcommandBlock(
	skill: Pick<ManagedSkill, "name">,
	subcommand: SkillSubcommand,
	body?: string,
): string {
	const locAttr = subcommand.referencePath ? ' location="' + subcommand.referencePath + '"' : "";
	const trimmedBody = (body ?? "").trim();
	const inner = trimmedBody || 'Execute the "' + subcommand.name + '" command from skill "' + skill.name + '": ' + subcommand.description;
	return '<skill_subcommand skill="' + skill.name + '" command="' + subcommand.name + '"' + locAttr + '>\n' + inner + '\n</skill_subcommand>';
}

export function parseSkillTagMentions(text: string): SkillTagMention[] {
	if (!text.includes("@")) return [];
	const blockedRanges = findIgnoredRanges(text, ["skill", "skill_subcommand", "thread_ref"]);
	const mentions: SkillTagMention[] = [];
	SKILL_TAG_MENTION_RE.lastIndex = 0;
	let match: RegExpExecArray | null;
	while ((match = SKILL_TAG_MENTION_RE.exec(text)) !== null) {
		const lead = match[1] ?? "";
		const raw = match[2] ?? "";
		const name = match[3] ?? "";
		const subcommand = match[4] || undefined;
		const start = match.index + lead.length;
		const end = start + raw.length;
		if (isOffsetInsideRanges(start, blockedRanges)) continue;
		mentions.push({ raw, name, ...(subcommand ? { subcommand } : {}), start, end });
	}
	return mentions;
}

function resolveSkillByName(skills: readonly ManagedSkill[], name: string): ManagedSkill | undefined {
	const exact = skills.find((s) => s.name === name);
	if (exact) return exact;
	const lower = name.toLowerCase();
	return skills.find((s) => s.name.toLowerCase() === lower);
}

export function expandSkillTagMentions(
	text: string,
	skills: readonly ManagedSkill[],
	options?: { readFile?: (filePath: string) => string },
): ExpandSkillTagsResult {
	const mentions = parseSkillTagMentions(text);
	if (mentions.length === 0) {
		return { text, remainingText: text, injectedSkills: [], unknownSkills: [], failedSkills: [], changed: false };
	}

	const readFn = options?.readFile ?? ((p: string) => readFileSync(p, "utf8"));
	const injectedSkills: ManagedSkill[] = [];
	const skillBlocks: string[] = [];
	const unknownSkills: string[] = [];
	const failedSkills: FailedSkillExpansion[] = [];

	const resolvedCanonical = new Map<string, "ok" | "failed">();
	const injectedSubcommands = new Set<string>();
	const unknownSeen = new Set<string>();
	const spansToStrip: Array<{ start: number; end: number }> = [];

	for (const mention of mentions) {
		const skill = resolveSkillByName(skills, mention.name);
		if (!skill) {
			const key = mention.name.toLowerCase();
			if (!unknownSeen.has(key)) {
				unknownSeen.add(key);
				unknownSkills.push(mention.name);
			}
			continue;
		}

		const canonicalKey = skill.name.toLowerCase();
		let priorStatus = resolvedCanonical.get(canonicalKey);
		if (priorStatus === "failed") continue;

		if (!priorStatus) {
			if (!skill.filePath) {
				resolvedCanonical.set(canonicalKey, "failed");
				failedSkills.push({ name: skill.name, filePath: "", error: "Skill has no SKILL.md file path" });
				continue;
			}
			try {
				const rawContent = readFn(skill.filePath);
				const body = stripSkillFrontmatter(rawContent);
				skillBlocks.push(formatSkillBlock(skill, body));
				injectedSkills.push(skill);
				resolvedCanonical.set(canonicalKey, "ok");
				priorStatus = "ok";
			} catch (err) {
				resolvedCanonical.set(canonicalKey, "failed");
				failedSkills.push({ name: skill.name, filePath: skill.filePath, error: err instanceof Error ? err.message : String(err) });
				continue;
			}
		}

		if (mention.subcommand) {
			const subKey = canonicalKey + ":" + mention.subcommand.toLowerCase();
			if (!injectedSubcommands.has(subKey)) {
				const subs = getSkillSubcommands(skill, options?.readFile ? { readFile: options.readFile } : undefined);
				const matchedSub = subs.find((s) => s.name.toLowerCase() === mention.subcommand!.toLowerCase());
				const subEntry: SkillSubcommand = matchedSub ?? {
					name: mention.subcommand,
					description: "Subcommand " + mention.subcommand,
				};
				let subBody: string | undefined;
				if (subEntry.referencePath) {
					try {
						subBody = stripSkillFrontmatter(readFn(subEntry.referencePath));
					} catch {}
				}
				skillBlocks.push(formatSkillSubcommandBlock(skill, subEntry, subBody));
				injectedSubcommands.add(subKey);
			}
		}

		spansToStrip.push({ start: mention.start, end: mention.end });
	}

	if (skillBlocks.length === 0) {
		return { text, remainingText: text, injectedSkills, unknownSkills, failedSkills, changed: false };
	}

	const remainingText = spliceOutSpans(text, spansToStrip);
	const blocksJoined = skillBlocks.join("\n\n");
	const finalText = remainingText ? blocksJoined + "\n\n" + remainingText : blocksJoined;

	return { text: finalText, remainingText, injectedSkills, unknownSkills, failedSkills, changed: true };
}

export function formatPromptForDisplay(prompt: string): string {
	if (!prompt || (!prompt.includes("<skill ") && !prompt.includes("<skill_subcommand ") && !prompt.includes("<thread_ref"))) return prompt;
	const skillNames: string[] = [];
	const seen = new Set<string>();
	const subTags: string[] = [];
	const subParents = new Set<string>();

	SKILL_SUBCOMMAND_BLOCK_RE.lastIndex = 0;
	const afterSubcommands = prompt.includes("<skill_subcommand ")
		? prompt.replace(SKILL_SUBCOMMAND_BLOCK_RE, (_full, sk: string, cmd: string) => {
				const s = sk.trim();
				const c = cmd.trim();
				if (s && c) {
					const tag = "@skill:" + s + ":" + c;
					if (!seen.has(tag)) {
						seen.add(tag);
						subTags.push(tag);
						subParents.add(s.toLowerCase());
					}
				}
				return "";
			})
		: prompt;

	SKILL_BLOCK_RE.lastIndex = 0;
	const afterSkills = afterSubcommands.includes("<skill ")
		? afterSubcommands.replace(SKILL_BLOCK_RE, (_full, name: string) => {
				const trimmed = name.trim();
				if (trimmed && !seen.has(trimmed)) {
					seen.add(trimmed);
					skillNames.push(trimmed);
				}
				return "";
			})
		: afterSubcommands;

	const threadRes = extractCondensedThreadRefs(afterSkills);
	if (skillNames.length === 0 && subTags.length === 0 && threadRes.tags.length === 0) return prompt;

	const visibleSkills = skillNames.filter((n) => {
		const lower = n.toLowerCase();
		if (threadRes.hasRecallTag && lower === "recall") return false;
		if (subParents.has(lower)) return false;
		return true;
	});
	const allTags = [...visibleSkills.map((n) => "@skill:" + n), ...subTags, ...threadRes.tags];
	const tagsStr = allTags.join(" ");
	const remainder = threadRes.stripped.trim();
	if (!remainder) return tagsStr;
	return remainder.includes("\n") ? tagsStr + "\n" + remainder : tagsStr + " " + remainder;
}
