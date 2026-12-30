import { readFileSync } from "node:fs"; import { dirname } from "node:path"; import { findIgnoredRanges, isOffsetInsideRanges, scoreFuzzyText, spliceOutSpans, stripYamlFrontmatter } from "./text-utils.ts"; import { extractCondensedThreadRefs, isExplicitThreadTagQuery } from "./thread-tags.ts"; import type { FuzzyCommandSuggestion, ManagedSkill } from "./types.ts";

export const SKILL_TAG_PREFIX = "skill:";

export interface SkillTagMention {
	raw: string; name: string; start: number; end: number;
}

export interface FailedSkillExpansion {
	name: string; filePath: string; error: string;
}

export interface ExpandSkillTagsResult {
	text: string; remainingText: string; injectedSkills: ManagedSkill[]; unknownSkills: string[]; failedSkills: FailedSkillExpansion[]; changed: boolean;
}

const SKILL_BLOCK_RE = /<skill\s+name="([^"]+)"\s+location="[^"]*">[\s\S]*?<\/skill>/g; const SKILL_TAG_MENTION_RE = /(^|[\s(\[{])(@skill:([A-Za-z0-9][A-Za-z0-9_-]*(?:\.[A-Za-z0-9_-]+)*))(?=$|[\s.,;:!?)\]}])/gi;

export function isExplicitSkillTagQuery(query: string): boolean {
	return /^skill:/i.test(query);
}

export function shouldSearchSkillsForAtQuery(query: string): boolean {
	if (isExplicitSkillTagQuery(query)) return true; if (isExplicitThreadTagQuery(query)) return false; if (!query) return true; if (query.startsWith("./") || query.startsWith("~/") || query === "~" || query.includes("/") || query.includes("\\")) {
		return false;
	}
	if (/^c\d/i.test(query)) return false; return true;
}

export function formatSkillTagDescription(skill: ManagedSkill): string {
	const parts: string[] = []; if (skill.state === "model-disabled") {
		parts.push("model-off");
	} else if (skill.state === "disabled") {
		parts.push("off");
	}
	const group = skill.group?.trim(); if (group) {
		parts.push(group);
	}
	const desc = (skill.description ?? "").replace(/\s+/g, " ").trim(); if (desc) {
		parts.push(desc);
	}
	return parts.join(" · ") || "skill";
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

function scoreSkillEntry(skill: ManagedSkill, queryLower: string): number | null {
	const name = skill.name.toLowerCase(); const group = (skill.group ?? "").toLowerCase(); const desc = (skill.description ?? "").replace(/\s+/g, " ").trim().toLowerCase(); let best = rankedScore(queryLower, name, [-225, -145, -92, 5], 0.5, 1.5); if (group) {
		const groupScore = rankedScore(queryLower, group, [-75, -55, -35, Infinity], 0.4, 0.5); if (groupScore !== null && Number.isFinite(groupScore) && (queryLower.length >= 2 || !group.includes(queryLower) || group.startsWith(queryLower))) {
			best = Math.min(best ?? Infinity, groupScore);
		}
	}
	const descIdx = queryLower.length >= 2 ? desc.indexOf(queryLower) : -1; if (descIdx >= 0 && scoreFuzzyText(queryLower, desc, true) !== null) best = Math.min(best ?? Infinity, 15 + descIdx * 0.1); if (best === null && queryLower === "skill") best = -50; return best === null ? null : best + name.length * 0.08;
}

export function searchSkillTagSuggestions(skills: readonly ManagedSkill[], rawQuery: string, options?: { limit?: number }): FuzzyCommandSuggestion[] {
	if (skills.length === 0) return []; const limit = options?.limit ?? 10; const explicit = isExplicitSkillTagQuery(rawQuery); const cleanQuery = (explicit ? rawQuery.slice(SKILL_TAG_PREFIX.length) : rawQuery).trim().toLowerCase();

	if (!cleanQuery) {
		return [...skills]
			.sort((a, b) => a.name.localeCompare(b.name))
			.slice(0, limit)
			.map((skill, idx) => ({
				value: `@skill:${skill.name}`,
				label: `@skill:${skill.name}`,
				description: formatSkillTagDescription(skill),
				kind: "skill",
				score: idx,
			}));
	}

	const scored: Array<{ suggestion: FuzzyCommandSuggestion; nameLower: string }> = []; for (const skill of skills) {
		const score = scoreSkillEntry(skill, cleanQuery); if (score === null) continue; scored.push({
			nameLower: skill.name.toLowerCase(),
			suggestion: { value: `@skill:${skill.name}`, label: `@skill:${skill.name}`, description: formatSkillTagDescription(skill), kind: "skill", score },
		});
	}

	scored.sort((a, b) => a.suggestion.score - b.suggestion.score || a.nameLower.localeCompare(b.nameLower)); return scored.slice(0, limit).map((item) => item.suggestion);
}

export function mergeAtSuggestions(options: {
	query: string; fileMatches: readonly FuzzyCommandSuggestion[]; skillMatches: readonly FuzzyCommandSuggestion[]; limit: number;
}): FuzzyCommandSuggestion[] {
	const { query, fileMatches, skillMatches, limit } = options; if (isExplicitSkillTagQuery(query)) {
		return skillMatches.slice(0, limit);
	}
	if (skillMatches.length === 0) {
		return fileMatches.slice(0, limit);
	}
	if (fileMatches.length === 0) {
		return skillMatches.slice(0, limit);
	}

	if (!query.trim()) {
		const targetSkills = Math.min(skillMatches.length, Math.max(2, Math.floor(limit * 0.4))); const targetFiles = Math.min(fileMatches.length, Math.max(0, limit - targetSkills)); const leftover = Math.max(0, limit - targetFiles - targetSkills); const extraFiles = Math.min(Math.max(0, fileMatches.length - targetFiles), leftover); const extraSkills = Math.min(Math.max(0, skillMatches.length - targetSkills), Math.max(0, leftover - extraFiles)); return [...fileMatches.slice(0, targetFiles + extraFiles), ...skillMatches.slice(0, targetSkills + extraSkills)].slice(0, limit);
	}

	const merged = [...fileMatches, ...skillMatches]; merged.sort((a, b) => a.score - b.score || a.label.localeCompare(b.label)); const seen = new Set<string>(); const out: FuzzyCommandSuggestion[] = []; for (const item of merged) {
		if (seen.has(item.value)) continue; seen.add(item.value); out.push(item); if (out.length >= limit) break;
	}
	return out;
}

export function stripSkillFrontmatter(content: string): string {
	return stripYamlFrontmatter(content).body.trim();
}

export function formatSkillBlock(skill: Pick<ManagedSkill, "name" | "filePath">, body: string): string {
	const baseDir = dirname(skill.filePath); const trimmedBody = body.trim(); return `<skill name="${skill.name}" location="${skill.filePath}">\nReferences are relative to ${baseDir}.\n\n${trimmedBody}\n</skill>`;
}

export function parseSkillTagMentions(text: string): SkillTagMention[] {
	if (!text.includes("@")) return []; const blockedRanges = findIgnoredRanges(text, ["skill", "thread_ref"]); const mentions: SkillTagMention[] = []; SKILL_TAG_MENTION_RE.lastIndex = 0; let match: RegExpExecArray | null; while ((match = SKILL_TAG_MENTION_RE.exec(text)) !== null) {
		const lead = match[1] ?? ""; const raw = match[2] ?? ""; const name = match[3] ?? ""; const start = match.index + lead.length; const end = start + raw.length; if (isOffsetInsideRanges(start, blockedRanges)) continue; mentions.push({ raw, name, start, end });
	}
	return mentions;
}

function resolveSkillByName(skills: readonly ManagedSkill[], name: string): ManagedSkill | undefined {
	const exact = skills.find((s) => s.name === name); if (exact) return exact; const lower = name.toLowerCase(); return skills.find((s) => s.name.toLowerCase() === lower);
}

export function expandSkillTagMentions(
	text: string,
	skills: readonly ManagedSkill[],
	options?: { readFile?: (filePath: string) => string },
): ExpandSkillTagsResult {
	const mentions = parseSkillTagMentions(text); if (mentions.length === 0) {
		return { text, remainingText: text, injectedSkills: [], unknownSkills: [], failedSkills: [], changed: false };
	}

	const readFn = options?.readFile ?? ((p: string) => readFileSync(p, "utf8")); const injectedSkills: ManagedSkill[] = []; const skillBlocks: string[] = []; const unknownSkills: string[] = []; const failedSkills: FailedSkillExpansion[] = [];

	const resolvedCanonical = new Map<string, "ok" | "failed">(); const unknownSeen = new Set<string>(); const spansToStrip: Array<{ start: number; end: number }> = [];

	for (const mention of mentions) {
		const skill = resolveSkillByName(skills, mention.name); if (!skill) {
			const key = mention.name.toLowerCase(); if (!unknownSeen.has(key)) {
				unknownSeen.add(key); unknownSkills.push(mention.name);
			}
			continue;
		}

		const canonicalKey = skill.name.toLowerCase(); const priorStatus = resolvedCanonical.get(canonicalKey); if (priorStatus === "ok") {
			spansToStrip.push({ start: mention.start, end: mention.end }); continue;
		}
		if (priorStatus === "failed") {
			continue;
		}

		if (!skill.filePath) {
			resolvedCanonical.set(canonicalKey, "failed"); failedSkills.push({ name: skill.name, filePath: "", error: "Skill has no SKILL.md file path" }); continue;
		}

		try {
			const rawContent = readFn(skill.filePath); const body = stripSkillFrontmatter(rawContent); skillBlocks.push(formatSkillBlock(skill, body)); injectedSkills.push(skill); resolvedCanonical.set(canonicalKey, "ok"); spansToStrip.push({ start: mention.start, end: mention.end });
		} catch (err) {
			resolvedCanonical.set(canonicalKey, "failed"); failedSkills.push({ name: skill.name, filePath: skill.filePath, error: err instanceof Error ? err.message : String(err) });
		}
	}

	if (skillBlocks.length === 0) {
		return { text, remainingText: text, injectedSkills, unknownSkills, failedSkills, changed: false };
	}

	const remainingText = spliceOutSpans(text, spansToStrip); const blocksJoined = skillBlocks.join("\n\n"); const finalText = remainingText ? `${blocksJoined}\n\n${remainingText}` : blocksJoined;

	return { text: finalText, remainingText, injectedSkills, unknownSkills, failedSkills, changed: true };
}

export function formatPromptForDisplay(prompt: string): string {
	if (!prompt || (!prompt.includes("<skill ") && !prompt.includes("<thread_ref"))) return prompt; const skillNames: string[] = []; const seen = new Set<string>(); SKILL_BLOCK_RE.lastIndex = 0; const afterSkills = prompt.includes("<skill ")
		? prompt.replace(SKILL_BLOCK_RE, (_full, name: string) => {
				const trimmed = name.trim(); if (trimmed && !seen.has(trimmed)) {
					seen.add(trimmed); skillNames.push(trimmed);
				}
				return "";
			})
		: prompt;

	const threadRes = extractCondensedThreadRefs(afterSkills); if (skillNames.length === 0 && threadRes.tags.length === 0) return prompt;

	const visibleSkills = threadRes.hasRecallTag ? skillNames.filter((n) => n.toLowerCase() !== "recall") : skillNames; const allTags = [...visibleSkills.map((n) => `@skill:${n}`), ...threadRes.tags]; const tagsStr = allTags.join(" "); const remainder = threadRes.stripped.trim(); if (!remainder) return tagsStr; return remainder.includes("\n") ? `${tagsStr}\n${remainder}` : `${tagsStr} ${remainder}`;
}
