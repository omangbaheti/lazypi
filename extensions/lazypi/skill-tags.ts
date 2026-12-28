import { readFileSync } from "node:fs";
import { dirname } from "node:path";
import { fuzzyMatch } from "@earendil-works/pi-tui";
import { stripUtf8Bom } from "./terminal.ts";
import { extractCondensedThreadRefs, isExplicitThreadTagQuery } from "./thread-tags.ts";
import type { FuzzyCommandSuggestion, ManagedSkill } from "./types.ts";

export const SKILL_TAG_PREFIX = "skill:";

export interface SkillTagMention {
	/** Exact matched token including leading `@skill:` (e.g. "@skill:diagnosing-bugs"). */
	raw: string;
	/** Parsed skill name after `@skill:`. */
	name: string;
	/** Start offset of the `@` character in the source text. */
	start: number;
	/** End offset (exclusive) of the mention in the source text. */
	end: number;
}

export interface FailedSkillExpansion {
	name: string;
	filePath: string;
	error: string;
}

export interface ExpandSkillTagsResult {
	/** Final prompt text with resolved skills injected as `<skill>` blocks. */
	text: string;
	/** Remaining user prompt text after removing resolved `@skill:<name>` tags. */
	remainingText: string;
	/** Resolved & injected skills in first-seen order (deduplicated). */
	injectedSkills: ManagedSkill[];
	/** Mentioned skill names that did not match any discovered skill (deduplicated). */
	unknownSkills: string[];
	/** Matched skills whose SKILL.md could not be read (deduplicated). */
	failedSkills: FailedSkillExpansion[];
	/** True when at least one skill block was injected. */
	changed: boolean;
}

const SKILL_BLOCK_RE = /<skill\s+name="([^"]+)"\s+location="[^"]*">[\s\S]*?<\/skill>/g;
const THREAD_REF_SKIP_RE = /<thread_ref\b[^>]*>[\s\S]*?<\/thread_ref>/g;
const SKILL_TAG_MENTION_RE =
	/(^|[\s(\[{])(@skill:([A-Za-z0-9][A-Za-z0-9_-]*(?:\.[A-Za-z0-9_-]+)*))(?=$|[\s.,;:!?)\]}])/gi;

/**
 * Returns true when an `@` query explicitly targets skills via `@skill:` / `skill:`.
 */
export function isExplicitSkillTagQuery(query: string): boolean {
	return /^skill:/i.test(query);
}

/**
 * Returns true when an `@` query should include skill suggestions alongside files/folders.
 * Path-prefixed queries (`./`, `~/`, `/`) and checkpoint IDs (`@c01`) stay focused on files/checkpoints.
 */
export function shouldSearchSkillsForAtQuery(query: string): boolean {
	if (isExplicitSkillTagQuery(query)) return true;
	if (isExplicitThreadTagQuery(query)) return false;
	if (!query) return true;
	if (
		query.startsWith("./") ||
		query.startsWith("~/") ||
		query === "~" ||
		query.includes("/") ||
		query.includes("\\")
	) {
		return false;
	}
	if (/^c\d/i.test(query)) return false;
	return true;
}

/**
 * Formats concise right-hand metadata for a skill entry in the `@` fuzzy finder popup:
 * includes state badge for `model-disabled` (`model-off`) and `disabled` (`off`),
 * group hint, and single-line description.
 */
export function formatSkillTagDescription(skill: ManagedSkill): string {
	const parts: string[] = [];
	if (skill.state === "model-disabled") {
		parts.push("model-off");
	} else if (skill.state === "disabled") {
		parts.push("off");
	}
	const group = skill.group?.trim();
	if (group) {
		parts.push(group);
	}
	const desc = (skill.description ?? "").replace(/\s+/g, " ").trim();
	if (desc) {
		parts.push(desc);
	}
	return parts.join(" · ") || "skill";
}

function scoreSkillEntry(skill: ManagedSkill, queryLower: string): number | null {
	const nameLower = skill.name.toLowerCase();
	const groupLower = (skill.group ?? "").toLowerCase();
	const descLower = (skill.description ?? "").replace(/\s+/g, " ").trim().toLowerCase();

	let bestScore: number | null = null;

	// 1. Primary: skill name matching (calibrated to WorkspaceFileIndex score scale)
	if (nameLower === queryLower) {
		bestScore = -225;
	} else if (nameLower.startsWith(queryLower)) {
		bestScore = -145 + (nameLower.length - queryLower.length) * 0.5;
	} else {
		const subIdx = nameLower.indexOf(queryLower);
		if (subIdx >= 0) {
			bestScore = -92 + subIdx * 1.5;
		} else {
			const nameHit = fuzzyMatch(queryLower, nameLower);
			if (nameHit.matches) {
				bestScore = nameHit.score - 35;
			}
		}
	}

	// 2. Secondary: group hint matching
	if (groupLower) {
		if (groupLower === queryLower) {
			bestScore = Math.min(bestScore ?? Infinity, -75);
		} else if (groupLower.startsWith(queryLower)) {
			bestScore = Math.min(bestScore ?? Infinity, -55 + (groupLower.length - queryLower.length) * 0.4);
		} else if (queryLower.length >= 2 && groupLower.includes(queryLower)) {
			bestScore = Math.min(bestScore ?? Infinity, -35 + groupLower.indexOf(queryLower) * 0.5);
		}
	}

	// 3. Tertiary: contiguous substring inside description (avoids scattered fuzzy noise)
	if (queryLower.length >= 2 && descLower) {
		const descIdx = descLower.indexOf(queryLower);
		if (descIdx >= 0) {
			bestScore = Math.min(bestScore ?? Infinity, 15 + descIdx * 0.1);
		}
	}

	// 4. Typing bare "@skill" (without colon yet) also surfaces skills cleanly
	if (bestScore === null && queryLower === "skill") {
		bestScore = -50;
	}

	if (bestScore === null) return null;
	return bestScore + nameLower.length * 0.08;
}

/**
 * Fuzzy-searches ALL discovered skills (`enabled`, `model-disabled`, and `disabled`)
 * for the unified `@` trigger and targeted `@skill:<query>` lookup.
 */
export function searchSkillTagSuggestions(
	skills: readonly ManagedSkill[],
	rawQuery: string,
	options?: { limit?: number },
): FuzzyCommandSuggestion[] {
	if (skills.length === 0) return [];
	const limit = options?.limit ?? 10;
	const explicit = isExplicitSkillTagQuery(rawQuery);
	const cleanQuery = (explicit ? rawQuery.slice(SKILL_TAG_PREFIX.length) : rawQuery)
		.trim()
		.toLowerCase();

	if (!cleanQuery) {
		// Deterministic alphabetical ordering so hidden/disabled skills are equally easy to locate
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

	const scored: Array<{ suggestion: FuzzyCommandSuggestion; nameLower: string }> = [];
	for (const skill of skills) {
		const score = scoreSkillEntry(skill, cleanQuery);
		if (score === null) continue;
		scored.push({
			nameLower: skill.name.toLowerCase(),
			suggestion: {
				value: `@skill:${skill.name}`,
				label: `@skill:${skill.name}`,
				description: formatSkillTagDescription(skill),
				kind: "skill",
				score,
			},
		});
	}

	scored.sort(
		(a, b) => a.suggestion.score - b.suggestion.score || a.nameLower.localeCompare(b.nameLower),
	);
	return scored.slice(0, limit).map((item) => item.suggestion);
}

/**
 * Merges workspace file/folder suggestions with skill suggestions for the unified `@` popup.
 * - `@skill:` queries return only skills.
 * - Bare `@` balances both files/folders and skills so neither hides the other.
 * - Filtered `@<query>` ranks both pools by calibrated fuzzy score.
 */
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

	// Bare "@" -> reserve visible room for both workspace files/folders AND skills
	if (!query.trim()) {
		const targetSkills = Math.min(skillMatches.length, Math.max(2, Math.floor(limit * 0.4)));
		const targetFiles = Math.min(fileMatches.length, Math.max(0, limit - targetSkills));
		const leftover = Math.max(0, limit - targetFiles - targetSkills);
		const extraFiles = Math.min(Math.max(0, fileMatches.length - targetFiles), leftover);
		const extraSkills = Math.min(
			Math.max(0, skillMatches.length - targetSkills),
			Math.max(0, leftover - extraFiles),
		);
		return [
			...fileMatches.slice(0, targetFiles + extraFiles),
			...skillMatches.slice(0, targetSkills + extraSkills),
		].slice(0, limit);
	}

	// Non-empty query -> rank by calibrated score across both skills and files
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

/**
 * Strips UTF-8 BOM, normalizes line endings, and removes leading YAML frontmatter
 * matching Pi's native `stripFrontmatter` behavior.
 */
export function stripSkillFrontmatter(content: string): string {
	const normalized = stripUtf8Bom(content).replace(/\r\n/g, "\n").replace(/\r/g, "\n");
	if (!normalized.startsWith("---")) {
		return normalized.trim();
	}
	// Ensure opening delimiter is on its own line (--- optionally followed by horizontal whitespace)
	const firstNl = normalized.indexOf("\n");
	if (firstNl === -1) {
		return normalized.trim();
	}
	if (!/^---[ \t]*$/.test(normalized.slice(0, firstNl))) {
		return normalized.trim();
	}
	const endIndex = normalized.indexOf("\n---", firstNl);
	if (endIndex === -1) {
		return normalized.trim();
	}
	const afterClose = endIndex + 4;
	const closeLineEnd = normalized.indexOf("\n", afterClose);
	const bodyStart = closeLineEnd === -1 ? normalized.length : closeLineEnd + 1;
	return normalized.slice(bodyStart).trim();
}

/**
 * Formats a skill into Pi's native `<skill name="..." location="...">` block.
 */
export function formatSkillBlock(
	skill: Pick<ManagedSkill, "name" | "filePath">,
	body: string,
): string {
	const baseDir = dirname(skill.filePath);
	const trimmedBody = body.trim();
	return `<skill name="${skill.name}" location="${skill.filePath}">\nReferences are relative to ${baseDir}.\n\n${trimmedBody}\n</skill>`;
}

function findExistingSkillBlockRanges(text: string): Array<{ start: number; end: number }> {
	const ranges: Array<{ start: number; end: number }> = [];
	SKILL_BLOCK_RE.lastIndex = 0;
	let match: RegExpExecArray | null;
	while ((match = SKILL_BLOCK_RE.exec(text)) !== null) {
		ranges.push({ start: match.index, end: match.index + match[0].length });
	}
	if (text.includes("<thread_ref")) {
		THREAD_REF_SKIP_RE.lastIndex = 0;
		while ((match = THREAD_REF_SKIP_RE.exec(text)) !== null) {
			ranges.push({ start: match.index, end: match.index + match[0].length });
		}
	}
	return ranges;
}

function isInsideRanges(
	index: number,
	ranges: readonly { start: number; end: number }[],
): boolean {
	for (const r of ranges) {
		if (index >= r.start && index < r.end) return true;
	}
	return false;
}

/**
 * Parses all `@skill:<name>` mentions in order from user prompt text.
 * Skips mentions inside existing `<skill ...>...</skill>` blocks and ignores
 * email addresses, `@file` paths, and `@c01` checkpoint tags.
 */
export function parseSkillTagMentions(text: string): SkillTagMention[] {
	if (!text.includes("@")) return [];
	const blockedRanges = text.includes("<skill ") ? findExistingSkillBlockRanges(text) : [];
	const mentions: SkillTagMention[] = [];
	SKILL_TAG_MENTION_RE.lastIndex = 0;
	let match: RegExpExecArray | null;
	while ((match = SKILL_TAG_MENTION_RE.exec(text)) !== null) {
		const lead = match[1] ?? "";
		const raw = match[2] ?? "";
		const name = match[3] ?? "";
		const start = match.index + lead.length;
		const end = start + raw.length;
		if (isInsideRanges(start, blockedRanges)) continue;
		mentions.push({ raw, name, start, end });
	}
	return mentions;
}

function removeResolvedSpans(text: string, spans: readonly { start: number; end: number }[]): string {
	if (spans.length === 0) return text;

	const lines = text.split("\n");
	const lineStarts: number[] = [];
	let offset = 0;
	for (const line of lines) {
		lineStarts.push(offset);
		offset += line.length + 1;
	}

	const sorted = [...spans].sort((a, b) => a.start - b.start);
	const touchedLines = new Set<number>();

	let rebuilt = "";
	let cursor = 0;
	for (const span of sorted) {
		if (span.start < cursor) continue;
		rebuilt += text.slice(cursor, span.start);
		// Record which line index this span belonged to
		let lineIdx = 0;
		for (let i = lineStarts.length - 1; i >= 0; i--) {
			if (span.start >= lineStarts[i]!) {
				lineIdx = i;
				break;
			}
		}
		touchedLines.add(lineIdx);
		cursor = span.end;
	}
	rebuilt += text.slice(cursor);

	const outLines = rebuilt.split("\n").map((line, idx) => {
		if (!touchedLines.has(idx)) return line;
		return line
			.replace(/[ \t]{2,}/g, " ")
			.replace(/^[ \t]+|[ \t]+$/g, "");
	});

	// Trim leading & trailing blank lines introduced by removing standalone @skill lines
	let first = 0;
	while (first < outLines.length && outLines[first]!.trim() === "") first++;
	let last = outLines.length - 1;
	while (last >= first && outLines[last]!.trim() === "") last--;
	return outLines.slice(first, last + 1).join("\n");
}

function resolveSkillByName(
	skills: readonly ManagedSkill[],
	name: string,
): ManagedSkill | undefined {
	const exact = skills.find((s) => s.name === name);
	if (exact) return exact;
	const lower = name.toLowerCase();
	return skills.find((s) => s.name.toLowerCase() === lower);
}

/**
 * Expands all resolvable `@skill:<name>` mentions in a prompt into Pi-native
 * `<skill name="..." location="...">...</skill>` blocks on the fly (including
 * `model-disabled` and `disabled` skills) without mutating saved skill config.
 *
 * Unknown skills and unreadable `SKILL.md` files are left untouched in the prompt
 * and reported in `unknownSkills` / `failedSkills` (never throwing).
 */
export function expandSkillTagMentions(
	text: string,
	skills: readonly ManagedSkill[],
	options?: { readFile?: (filePath: string) => string },
): ExpandSkillTagsResult {
	const mentions = parseSkillTagMentions(text);
	if (mentions.length === 0) {
		return {
			text,
			remainingText: text,
			injectedSkills: [],
			unknownSkills: [],
			failedSkills: [],
			changed: false,
		};
	}

	const readFn = options?.readFile ?? ((p: string) => readFileSync(p, "utf8"));
	const injectedSkills: ManagedSkill[] = [];
	const skillBlocks: string[] = [];
	const unknownSkills: string[] = [];
	const failedSkills: FailedSkillExpansion[] = [];

	const resolvedCanonical = new Map<string, "ok" | "failed">();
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
		const priorStatus = resolvedCanonical.get(canonicalKey);
		if (priorStatus === "ok") {
			// Deduplicate repeated mentions while stripping the duplicate tag cleanly
			spansToStrip.push({ start: mention.start, end: mention.end });
			continue;
		}
		if (priorStatus === "failed") {
			continue;
		}

		if (!skill.filePath) {
			resolvedCanonical.set(canonicalKey, "failed");
			failedSkills.push({
				name: skill.name,
				filePath: "",
				error: "Skill has no SKILL.md file path",
			});
			continue;
		}

		try {
			const rawContent = readFn(skill.filePath);
			const body = stripSkillFrontmatter(rawContent);
			skillBlocks.push(formatSkillBlock(skill, body));
			injectedSkills.push(skill);
			resolvedCanonical.set(canonicalKey, "ok");
			spansToStrip.push({ start: mention.start, end: mention.end });
		} catch (err) {
			resolvedCanonical.set(canonicalKey, "failed");
			failedSkills.push({
				name: skill.name,
				filePath: skill.filePath,
				error: err instanceof Error ? err.message : String(err),
			});
		}
	}

	if (skillBlocks.length === 0) {
		return {
			text,
			remainingText: text,
			injectedSkills,
			unknownSkills,
			failedSkills,
			changed: false,
		};
	}

	const remainingText = removeResolvedSpans(text, spansToStrip);
	const blocksJoined = skillBlocks.join("\n\n");
	const finalText = remainingText ? `${blocksJoined}\n\n${remainingText}` : blocksJoined;

	return {
		text: finalText,
		remainingText,
		injectedSkills,
		unknownSkills,
		failedSkills,
		changed: true,
	};
}

/**
 * Condenses expanded `<skill name="..." location="...">...</skill>` blocks into concise
 * `@skill:<name>` tags for readable checkpoint titles and transcript display.
 */
export function formatPromptForDisplay(prompt: string): string {
	if (!prompt || (!prompt.includes("<skill ") && !prompt.includes("<thread_ref"))) return prompt;
	const skillNames: string[] = [];
	const seen = new Set<string>();
	SKILL_BLOCK_RE.lastIndex = 0;
	const afterSkills = prompt.includes("<skill ")
		? prompt.replace(SKILL_BLOCK_RE, (_full, name: string) => {
				const trimmed = name.trim();
				if (trimmed && !seen.has(trimmed)) {
					seen.add(trimmed);
					skillNames.push(trimmed);
				}
				return "";
			})
		: prompt;

	const threadRes = extractCondensedThreadRefs(afterSkills);
	if (skillNames.length === 0 && threadRes.tags.length === 0) return prompt;

	// When @recall:<thread> already carries the recall skill, avoid duplicating "@skill:recall @recall:<thread>"
	const visibleSkills = threadRes.hasRecallTag
		? skillNames.filter((n) => n.toLowerCase() !== "recall")
		: skillNames;
	const allTags = [...visibleSkills.map((n) => `@skill:${n}`), ...threadRes.tags];
	const tagsStr = allTags.join(" ");
	const remainder = threadRes.stripped.trim();
	if (!remainder) return tagsStr;
	return remainder.includes("\n") ? `${tagsStr}\n${remainder}` : `${tagsStr} ${remainder}`;
}
