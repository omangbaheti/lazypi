import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { sanitizeTerminalLine } from "./ansi.ts";
import { isEditLikeTool, isWriteLikeTool, resolveCheckpointForkEntryId } from "./checkpoints.ts";
import { stripUtf8Bom } from "./terminal.ts";
import type { Checkpoint, FuzzyCommandSuggestion } from "./types.ts";

export const HANDOFF_CUSTOM_ENTRY_TYPE = "lazypi_handoff";
export const DEFAULT_HANDOFF_MAX_CHARS = 6000;

export interface HandoffTriggerMatch {
	matched: boolean;
	mode?: "at" | "slash";
	checkpointId?: string;
	goalText: string;
	cleanedPrompt: string;
	raw: string;
}

export interface DistillHandoffOptions {
	sessionFile?: string;
	sessionId: string;
	threadName: string;
	cwd: string;
	gitBranch?: string;
	checkpoints?: readonly Checkpoint[];
	checkpointId?: string;
	userGoal?: string;
	maxChars?: number;
	summarizeFn?: (rawDigest: string, goal: string) => Promise<string> | string;
}

export interface TouchedFileSummary {
	path: string;
	status?: string;
	additions?: number;
	deletions?: number;
}

export interface DistilledHandoffContext {
	sourceSessionId: string;
	sourceSessionFile?: string;
	sourceThreadName: string;
	sourceCwd: string;
	sourceGitBranch?: string;
	sourceCheckpointId?: string;
	userGoal: string;
	userHistory: string[];
	keyDecisions: string[];
	touchedFiles: TouchedFileSummary[];
	openIssues: string[];
	lastState: string;
	summary: string;
	usedCustomSummarizer: boolean;
	truncated: boolean;
}

export interface HandoffSessionMetadata {
	sourceSessionId: string;
	sourceSessionFile?: string;
	sourceThreadName: string;
	sourceCheckpointId?: string;
	createdAt: string;
	summary: string;
}

export interface SpawnHandoffCallbackOptions {
	workspaceId?: string;
	cwd: string;
	label: string;
	sessionPath: string;
	focus?: boolean;
	seedPrompt: string;
	siblingSessionId: string;
}

export type SpawnHandoffCallbackResult =
	| { ok: boolean; tabId?: string; paneId?: string; workspaceId?: string; error?: string }
	| boolean
	| void;

export interface SpawnHandoffSiblingOptions extends DistillHandoffOptions {
	sessionDir: string;
	siblingName?: string;
	parentSessionPath?: string;
	workspaceId?: string;
	focus?: boolean;
	spawnSession?: (
		options: SpawnHandoffCallbackOptions,
	) => Promise<SpawnHandoffCallbackResult> | SpawnHandoffCallbackResult;
}

export interface SpawnHandoffSiblingResult {
	siblingSessionId: string;
	siblingSessionFile: string;
	siblingName: string;
	seedPrompt: string;
	handoffSummary: string;
	spawned: boolean;
	distilled: DistilledHandoffContext;
	spawnError?: string;
}

interface Range {
	start: number;
	end: number;
}

const ANSI_SGR_RE = /\x1b\[[0-9;:]*m/g;
const CONTROL_CHARS_RE = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g;

function stripAnsiAndControls(text: string): string {
	if (!text) return "";
	return sanitizeTerminalLine(text)
		.replace(ANSI_SGR_RE, "")
		.replace(CONTROL_CHARS_RE, "");
}

/**
 * Finds fenced code block ranges (supporting nested fences such as 4-backtick
 * fences enclosing 3-backtick fences, and `~~~` fences), inline code spans,
 * and XML blocks (`<handoff_context>`, `<thread_ref>`, `<skill>`) so triggers
 * inside them are ignored.
 */
function findIgnoredRanges(input: string): Range[] {
	const ranges: Range[] = [];

	// 1. Line-by-line fenced code block scanner (handles nested fences)
	const lines = input.split("\n");
	let offset = 0;
	let inFence = false;
	let fenceChar = "";
	let fenceLen = 0;
	let fenceStart = 0;

	for (let i = 0; i < lines.length; i++) {
		const line = lines[i]!;
		const lineLen = line.length;
		const lineEnd = offset + lineLen + (i < lines.length - 1 ? 1 : 0);

		if (!inFence) {
			const openMatch = line.match(/^[ \t]*(`{3,}|~{3,})/);
			if (openMatch) {
				const marker = openMatch[1]!;
				// Backtick fences cannot have backticks in the info string
				const rest = line.slice(openMatch[0].length);
				if (marker[0] !== "`" || !rest.includes("`")) {
					inFence = true;
					fenceChar = marker[0]!;
					fenceLen = marker.length;
					fenceStart = offset;
				}
			}
		} else {
			const closeRe = new RegExp(`^[ \\t]*${fenceChar}{${fenceLen},}[ \\t]*\\r?$`);
			if (closeRe.test(line)) {
				ranges.push({ start: fenceStart, end: lineEnd });
				inFence = false;
			}
		}

		offset = lineEnd;
	}
	if (inFence) {
		ranges.push({ start: fenceStart, end: input.length });
	}

	// 2. Inline code spans outside fenced blocks
	let pos = 0;
	while (pos < input.length) {
		if (isInsideRanges(pos, ranges)) {
			pos++;
			continue;
		}
		if (input[pos] === "`") {
			let runLen = 1;
			while (pos + runLen < input.length && input[pos + runLen] === "`") {
				runLen++;
			}
			const spanStart = pos;
			let searchPos = pos + runLen;
			let closed = false;
			while (searchPos < input.length) {
				const nextTick = input.indexOf("`", searchPos);
				if (nextTick === -1) break;
				let closeLen = 1;
				while (nextTick + closeLen < input.length && input[nextTick + closeLen] === "`") {
					closeLen++;
				}
				if (closeLen === runLen) {
					ranges.push({ start: spanStart, end: nextTick + closeLen });
					pos = nextTick + closeLen;
					closed = true;
					break;
				}
				searchPos = nextTick + closeLen;
			}
			if (!closed) {
				pos += runLen;
			}
		} else {
			pos++;
		}
	}

	// 3. XML blocks: <handoff_context>, <thread_ref>, <skill>
	const xmlBlockRe = /<(handoff_context|thread_ref|skill)(?:\s[^>]*)?>[\s\S]*?<\/\1>/gi;
	let xmlMatch: RegExpExecArray | null;
	while ((xmlMatch = xmlBlockRe.exec(input)) !== null) {
		ranges.push({ start: xmlMatch.index, end: xmlMatch.index + xmlMatch[0].length });
	}

	return ranges;
}

function isInsideRanges(index: number, ranges: readonly Range[]): boolean {
	for (const r of ranges) {
		if (index >= r.start && index < r.end) return true;
	}
	return false;
}

function normalizeCheckpointId(raw: string | undefined): string | undefined {
	if (!raw) return undefined;
	const trimmed = raw.trim();
	return trimmed ? trimmed.toLowerCase() : undefined;
}

/**
 * Splices out the matched trigger while collapsing only spaces around the splice
 * site, preserving multiline formatting and code indentation elsewhere.
 */
function spliceTrigger(raw: string, startIdx: number, endIdx: number): string {
	let before = raw.slice(0, startIdx);
	let after = raw.slice(endIdx);

	const beforeIsLineStart = before.length === 0 || before.endsWith("\n");
	const afterIsLineEnd = after.length === 0 || after.startsWith("\n") || after.startsWith("\r\n");

	if (beforeIsLineStart && afterIsLineEnd) {
		// Trigger was alone on its line; remove the now-empty line cleanly
		if (after.startsWith("\r\n")) {
			after = after.slice(2);
		} else if (after.startsWith("\n")) {
			after = after.slice(1);
		} else if (before.endsWith("\r\n")) {
			before = before.slice(0, -2);
		} else if (before.endsWith("\n")) {
			before = before.slice(0, -1);
		}
		return `${before}${after}`;
	}

	if (beforeIsLineStart) {
		after = after.replace(/^[ \t]+/, "");
		return `${before}${after}`;
	}

	if (afterIsLineEnd) {
		before = before.replace(/[ \t]+$/, "");
		return `${before}${after}`;
	}

	const hadSpaceBefore = /[ \t]$/.test(before);
	const hadSpaceAfter = /^[ \t]/.test(after);
	before = before.replace(/[ \t]+$/, "");
	after = after.replace(/^[ \t]+/, "");

	const glue = hadSpaceBefore || hadSpaceAfter ? " " : "";
	const joined = `${before}${glue}${after}`;
	return joined.includes("\n") ? joined.replace(/^\r?\n+|\r?\n+$/g, "") : joined.trim();
}

/**
 * Detects `@handoff`, `@handoff:<checkpointId>`, or `/handoff [@checkpointId] [goal]`
 * while ignoring email addresses, URLs, inline code spans, fenced code blocks
 * (including nested fences), and XML context blocks.
 */
export function parseHandoffTrigger(input: string): HandoffTriggerMatch {
	const raw = input ?? "";
	if (!raw.trim()) {
		return { matched: false, goalText: "", cleanedPrompt: "", raw };
	}

	// 1. Slash command at start of prompt: /handoff [@checkpointId] [goal]
	const slashMatch = raw.match(/^[ \t]*\/handoff(?=$|\s)([\s\S]*)$/i);
	if (slashMatch) {
		const rest = (slashMatch[1] ?? "").replace(/^[ \t]+/, "");
		let checkpointId: string | undefined;
		let goalText = rest.includes("\n") ? rest.replace(/^\r?\n+|\r?\n+$/g, "") : rest.trim();

		if (rest.trim()) {
			const tokenMatch = rest.match(/^(\S+)(?:([ \t]+|\r?\n)([\s\S]*))?$/);
			if (tokenMatch) {
				const firstToken = tokenMatch[1] ?? "";
				const remaining = tokenMatch[3] ?? "";
				if (/^@?c\d+$/i.test(firstToken)) {
					checkpointId = normalizeCheckpointId(firstToken.replace(/^@/, ""));
					goalText = remaining.includes("\n")
						? remaining.replace(/^\r?\n+|\r?\n+$/g, "")
						: remaining.trim();
				}
			}
		}

		return {
			matched: true,
			mode: "slash",
			checkpointId,
			goalText,
			cleanedPrompt: goalText,
			raw,
		};
	}

	// 2. Inline @handoff or @handoff:<checkpointId> outside ignored ranges
	const ignoredRanges = findIgnoredRanges(raw);
	const atRe = /@handoff(?::([A-Za-z0-9_-]*))?/gi;
	let match: RegExpExecArray | null;

	while ((match = atRe.exec(raw)) !== null) {
		const idx = match.index;
		if (isInsideRanges(idx, ignoredRanges)) continue;

		// Enforce whitespace, start-of-string, or opening bracket boundary before @
		if (idx > 0 && !/[\s(\[{]/.test(raw[idx - 1]!)) continue;

		// Reject domain suffixes or identifier continuations (e.g. @handoff.com, @handoffer)
		const endIdx = idx + match[0].length;
		const nextChar = endIdx < raw.length ? raw[endIdx] : "";
		if (nextChar && /[A-Za-z0-9_-]/.test(nextChar)) continue;
		if (nextChar === "." && endIdx + 1 < raw.length && /[A-Za-z]/.test(raw[endIdx + 1] ?? "")) {
			continue;
		}

		const checkpointId = normalizeCheckpointId(match[1]);
		const cleanedPrompt = spliceTrigger(raw, idx, endIdx);

		return {
			matched: true,
			mode: "at",
			checkpointId,
			goalText: cleanedPrompt,
			cleanedPrompt,
			raw,
		};
	}

	return {
		matched: false,
		goalText: "",
		cleanedPrompt: raw.includes("\n") ? raw : raw.trim(),
		raw,
	};
}

function truncateText(text: string, maxLen: number): string {
	const cleaned = stripAnsiAndControls(text).replace(/\s+/g, " ").trim();
	if (cleaned.length <= maxLen) return cleaned;
	if (maxLen <= 1) return cleaned.slice(0, maxLen);
	return `${cleaned.slice(0, maxLen - 1).trimEnd()}…`;
}

function fuzzySubsequenceScore(needle: string, haystack: string): number | null {
	if (!needle) return 0;
	const n = needle.toLowerCase();
	const h = haystack.toLowerCase();
	const exactIdx = h.indexOf(n);
	if (exactIdx === 0) return -50;
	if (exactIdx > 0) return exactIdx;

	let ni = 0;
	let gaps = 0;
	for (let hi = 0; hi < h.length && ni < n.length; hi++) {
		if (h[hi] === n[ni]) {
			ni++;
		} else if (ni > 0) {
			gaps++;
		}
	}
	return ni === n.length ? 20 + gaps : null;
}

/**
 * Returns FuzzyCommandSuggestion[] so typing `@han` or `@handoff:c0` suggests
 * `@handoff` (current thread) and checkpoint-specific `@handoff:c02`, `@handoff:c01`, etc.
 * (ordered newest-first). Requires a real prefix match of `"handoff"`.
 */
export function searchHandoffSuggestions(
	query: string,
	checkpoints: readonly Checkpoint[] = [],
	options?: { limit?: number },
): FuzzyCommandSuggestion[] {
	const limit = options?.limit ?? 12;
	const trimmed = (query ?? "").trim();
	const withoutAt = trimmed.replace(/^@/, "").toLowerCase();

	const hasColon = withoutAt.includes(":");
	const colonIdx = withoutAt.indexOf(":");
	const basePart = hasColon ? withoutAt.slice(0, colonIdx) : withoutAt;
	const cpFilter = hasColon ? withoutAt.slice(colonIdx + 1).trim() : "";

	// Require a real non-empty prefix match of "handoff" (no empty or unrelated single-letter spam)
	if (!basePart || !"handoff".startsWith(basePart)) {
		return [];
	}
	if (hasColon && basePart !== "handoff") {
		return [];
	}

	const suggestions: Array<FuzzyCommandSuggestion & { order: number }> = [];

	if (!hasColon) {
		suggestions.push({
			value: "@handoff",
			label: "@handoff",
			description: "Handoff current thread to a fresh sibling session",
			kind: "thread",
			score: -100,
			trailingSpace: true,
			order: -1,
		});
	}

	// Iterate newest-first
	for (let revIdx = 0; revIdx < checkpoints.length; revIdx++) {
		const cp = checkpoints[checkpoints.length - 1 - revIdx];
		if (!cp?.id) continue;
		const token = `@handoff:${cp.id}`;
		const title = truncateText(cp.title || cp.userPrompt || "checkpoint", 48);

		if (hasColon) {
			const idScore = fuzzySubsequenceScore(cpFilter, cp.id);
			const titleScore = fuzzySubsequenceScore(cpFilter, cp.title || cp.userPrompt || "");
			if (idScore === null && titleScore === null) continue;
			const best = Math.min(
				idScore ?? Number.POSITIVE_INFINITY,
				titleScore !== null ? titleScore + 15 : Number.POSITIVE_INFINITY,
			);
			suggestions.push({
				value: token,
				label: token,
				description: `Handoff up to ${cp.id}: ${title}`,
				kind: "checkpoint",
				score: best + revIdx * 0.01,
				trailingSpace: true,
				order: revIdx,
			});
		} else {
			suggestions.push({
				value: token,
				label: token,
				description: `Handoff up to ${cp.id}: ${title}`,
				kind: "checkpoint",
				score: 10 + revIdx,
				trailingSpace: true,
				order: revIdx,
			});
		}
	}

	suggestions.sort((a, b) => a.score - b.score || a.order - b.order);
	return suggestions.slice(0, limit).map(({ order: _order, ...rest }) => rest);
}

interface ParsedSessionEntry {
	id?: string;
	parentId?: string | null;
	type?: string;
	customType?: string;
	data?: unknown;
	name?: string;
	cwd?: string;
	parentSession?: string;
	message?: {
		role?: string;
		content?: unknown;
		toolName?: string;
		isError?: boolean;
		command?: string;
		output?: string;
		exitCode?: number;
		cancelled?: boolean;
	};
}

interface LoadedSessionJsonl {
	header?: ParsedSessionEntry;
	activeEntries: ParsedSessionEntry[];
}

function extractMessageText(content: unknown): string {
	if (typeof content === "string") return stripAnsiAndControls(content).trim();
	if (!Array.isArray(content)) return "";
	const parts: string[] = [];
	for (const block of content) {
		if (!block || typeof block !== "object") continue;
		const b = block as Record<string, unknown>;
		if (b.type === "text" && typeof b.text === "string") {
			const cleaned = stripAnsiAndControls(b.text).trim();
			if (cleaned) parts.push(cleaned);
		}
	}
	return parts.join("\n").trim();
}

function extractToolCallsFromContent(content: unknown): Array<{ name: string; path?: string }> {
	if (!Array.isArray(content)) return [];
	const calls: Array<{ name: string; path?: string }> = [];
	for (const block of content) {
		if (!block || typeof block !== "object") continue;
		const b = block as Record<string, unknown>;
		if (b.type === "toolCall" && typeof b.name === "string") {
			const args = (b.arguments ?? b.args) as Record<string, unknown> | undefined;
			const filePath =
				typeof args?.path === "string"
					? args.path
					: typeof args?.file_path === "string"
						? args.file_path
						: undefined;
			calls.push({ name: b.name, path: filePath });
		}
	}
	return calls;
}

/**
 * Reads a Pi session JSONL file (stripping UTF-8 BOM) and reconstructs the active
 * `parentId` branch to the leaf so abandoned `/branch` entries are excluded.
 */
function readSessionJsonl(sessionFile: string | undefined): LoadedSessionJsonl {
	if (!sessionFile || !existsSync(sessionFile)) return { activeEntries: [] };
	let raw: string;
	try {
		raw = stripUtf8Bom(readFileSync(sessionFile, "utf-8"));
	} catch {
		return { activeEntries: [] };
	}

	let header: ParsedSessionEntry | undefined;
	const bodyEntries: ParsedSessionEntry[] = [];
	for (const line of raw.split(/\r?\n/)) {
		const trimmed = line.trim();
		if (!trimmed) continue;
		try {
			const parsed = JSON.parse(trimmed) as ParsedSessionEntry;
			if (!parsed || typeof parsed !== "object") continue;
			if (parsed.type === "session" && !header) {
				header = parsed;
			} else {
				bodyEntries.push(parsed);
			}
		} catch {
			// Skip malformed lines gracefully
		}
	}

	if (bodyEntries.length === 0) {
		return { header, activeEntries: [] };
	}

	// Reconstruct active branch from leaf via parentId
	const byId = new Map<string, ParsedSessionEntry>();
	let leaf: ParsedSessionEntry | undefined;
	for (const entry of bodyEntries) {
		if (typeof entry.id === "string" && entry.id.length > 0) {
			byId.set(entry.id, entry);
			leaf = entry;
		}
	}

	if (!leaf) {
		return { header, activeEntries: bodyEntries };
	}

	const branch: ParsedSessionEntry[] = [];
	const visited = new Set<string>();
	let cur: ParsedSessionEntry | undefined = leaf;
	while (cur) {
		const id = cur.id;
		if (id) {
			if (visited.has(id)) break;
			visited.add(id);
		}
		branch.push(cur);
		if (typeof cur.parentId === "string" && cur.parentId.length > 0) {
			cur = byId.get(cur.parentId);
		} else {
			break;
		}
	}
	branch.reverse();

	return { header, activeEntries: branch };
}

function mergeTouchedFile(
	map: Map<string, TouchedFileSummary>,
	file: TouchedFileSummary,
): void {
	const key = file.path.trim();
	if (!key) return;
	const existing = map.get(key);
	if (!existing) {
		map.set(key, { ...file, path: key });
		return;
	}
	if (file.status) existing.status = file.status;
	if (typeof file.additions === "number") {
		existing.additions = (existing.additions ?? 0) + file.additions;
	}
	if (typeof file.deletions === "number") {
		existing.deletions = (existing.deletions ?? 0) + file.deletions;
	}
}

function clampToMaxChars(text: string, maxChars: number): { text: string; truncated: boolean } {
	if (text.length <= maxChars) return { text, truncated: false };
	const suffix = "\n...[truncated]";
	if (maxChars <= suffix.length) {
		return { text: text.slice(0, maxChars), truncated: true };
	}
	const budget = maxChars - suffix.length;
	return {
		text: `${text.slice(0, budget).trimEnd()}${suffix}`,
		truncated: true,
	};
}

function resolveMaxChars(raw: number | undefined): number {
	if (raw === undefined) return DEFAULT_HANDOFF_MAX_CHARS;
	if (Number.isFinite(raw) && raw > 0) return Math.floor(raw);
	return DEFAULT_HANDOFF_MAX_CHARS;
}

/**
 * Priority-based budget allocation:
 * Always preserves Header + Next Goal + Last State + Open Issues first,
 * then fills remaining budget with Touched Files, Key Decisions, User History.
 */
function buildDeterministicDigest(
	data: {
		sourceSessionId: string;
		sourceSessionFile?: string;
		sourceThreadName: string;
		sourceCwd: string;
		sourceGitBranch?: string;
		sourceCheckpointId?: string;
		userGoal: string;
		userHistory: string[];
		keyDecisions: string[];
		touchedFiles: TouchedFileSummary[];
		openIssues: string[];
		lastState: string;
	},
	maxChars: number,
): { text: string; truncated: boolean } {
	const metaLines = [
		"## Source Thread",
		`- Name: ${data.sourceThreadName}`,
		`- Session ID: ${data.sourceSessionId}`,
		`- CWD: ${data.sourceCwd}`,
	];
	if (data.sourceGitBranch) metaLines.push(`- Git Branch: ${data.sourceGitBranch}`);
	if (data.sourceCheckpointId) metaLines.push(`- Checkpoint: ${data.sourceCheckpointId}`);
	if (data.sourceSessionFile) metaLines.push(`- Session File: ${data.sourceSessionFile}`);
	const headerSection = metaLines.join("\n");

	const nextGoalSection = `## Next Goal\n${data.userGoal}`;

	const lastStateSection = data.lastState
		? `## Last State\n${truncateText(data.lastState, 600)}`
		: "";

	const openIssuesSection =
		data.openIssues.length > 0
			? [
					"## Open Issues & Errors",
					...data.openIssues.slice(-6).map((issue) => `- ${truncateText(issue, 220)}`),
				].join("\n")
			: "";

	const touchedFilesSection =
		data.touchedFiles.length > 0
			? [
					"## Touched Files",
					...data.touchedFiles.slice(0, 25).map((f) => {
						const stats: string[] = [];
						if (f.status) stats.push(f.status);
						if (typeof f.additions === "number" || typeof f.deletions === "number") {
							stats.push(`+${f.additions ?? 0}/-${f.deletions ?? 0}`);
						}
						return `- ${f.path}${stats.length > 0 ? ` (${stats.join(", ")})` : ""}`;
					}),
				].join("\n")
			: "";

	const keyDecisionsSection =
		data.keyDecisions.length > 0
			? [
					"## Key Decisions & Completed Work",
					...data.keyDecisions.slice(-10).map((item) => `- ${truncateText(item, 240)}`),
				].join("\n")
			: "";

	const userHistorySection =
		data.userHistory.length > 0
			? [
					"## User Objective & History",
					...data.userHistory.slice(-8).map((item) => `- ${truncateText(item, 220)}`),
				].join("\n")
			: "";

	type SectionKey =
		| "header"
		| "userHistory"
		| "keyDecisions"
		| "touchedFiles"
		| "openIssues"
		| "lastState"
		| "nextGoal";

	const allSections: Record<SectionKey, string> = {
		header: headerSection,
		userHistory: userHistorySection,
		keyDecisions: keyDecisionsSection,
		touchedFiles: touchedFilesSection,
		openIssues: openIssuesSection,
		lastState: lastStateSection,
		nextGoal: nextGoalSection,
	};

	const displayOrder: SectionKey[] = [
		"header",
		"userHistory",
		"keyDecisions",
		"touchedFiles",
		"openIssues",
		"lastState",
		"nextGoal",
	];

	// Priority order: Header + Next Goal + Last State + Open Issues first,
	// then Touched Files, Key Decisions, User History.
	const priorityOrder: SectionKey[] = [
		"header",
		"nextGoal",
		"lastState",
		"openIssues",
		"touchedFiles",
		"keyDecisions",
		"userHistory",
	];

	const included = new Set<SectionKey>();
	let usedChars = 0;
	let truncated = false;

	const joinCost = (key: SectionKey): number => {
		const content = allSections[key];
		if (!content) return 0;
		return (included.size > 0 ? 2 : 0) + content.length;
	};

	// Always include header and nextGoal; then try remaining in priority order
	for (const key of priorityOrder) {
		const content = allSections[key];
		if (!content) continue;
		const cost = joinCost(key);
		if (usedChars + cost <= maxChars) {
			included.add(key);
			usedChars += cost;
		} else if (key === "header" || key === "nextGoal") {
			included.add(key);
			usedChars += cost;
			truncated = true;
		} else {
			truncated = true;
		}
	}

	const assembled = displayOrder
		.filter((k) => included.has(k) && allSections[k])
		.map((k) => allSections[k])
		.join("\n\n");

	if (assembled.length > maxChars) {
		return clampToMaxChars(assembled, maxChars);
	}

	return { text: assembled, truncated };
}

/**
 * Distills a source thread (JSONL session file and/or Checkpoint list), optionally sliced
 * up to a specific checkpointId, into a bounded handoff context.
 */
export async function distillHandoffContext(
	options: DistillHandoffOptions,
): Promise<DistilledHandoffContext> {
	const maxChars = resolveMaxChars(options.maxChars);
	const normalizedCpId = normalizeCheckpointId(options.checkpointId);
	const userGoal = options.userGoal?.trim() || "Continue from the handed-off context.";

	// Slice checkpoints up to checkpointId if specified
	let activeCheckpoints: readonly Checkpoint[] = options.checkpoints ?? [];
	let targetCheckpoint: Checkpoint | undefined;
	let matchedCheckpoint = false;

	if (normalizedCpId && activeCheckpoints.length > 0) {
		const cpIndex = activeCheckpoints.findIndex(
			(cp) => cp.id.toLowerCase() === normalizedCpId,
		);
		if (cpIndex >= 0) {
			targetCheckpoint = activeCheckpoints[cpIndex];
			activeCheckpoints = activeCheckpoints.slice(0, cpIndex + 1);
			matchedCheckpoint = true;
		}
	}

	// Read active branch of JSONL session entries and optionally slice to checkpointId
	const loaded = readSessionJsonl(options.sessionFile);
	let entries = loaded.activeEntries;

	if (normalizedCpId) {
		let slicedJsonl = false;
		if (entries.length > 0) {
			let forkEntryId = targetCheckpoint?.tailEntryId;
			if (!forkEntryId && targetCheckpoint) {
				forkEntryId = resolveCheckpointForkEntryId(
					entries as unknown as readonly Record<string, unknown>[],
					targetCheckpoint.index,
				);
			}
			if (!forkEntryId && !targetCheckpoint) {
				const cpNumMatch = normalizedCpId.match(/^c(\d+)$/i);
				if (cpNumMatch) {
					const cpNum = Number.parseInt(cpNumMatch[1]!, 10);
					forkEntryId = resolveCheckpointForkEntryId(
						entries as unknown as readonly Record<string, unknown>[],
						cpNum,
					);
				}
			}

			if (forkEntryId) {
				const tailIdx = entries.findIndex((e) => e.id === forkEntryId);
				if (tailIdx >= 0) {
					entries = entries.slice(0, tailIdx + 1);
					slicedJsonl = true;
				}
			} else {
				const directIdx = entries.findIndex(
					(e) =>
						e.id?.toLowerCase() === normalizedCpId ||
						(e.type === "custom" &&
							e.data !== null &&
							typeof e.data === "object" &&
							typeof (e.data as Record<string, unknown>).id === "string" &&
							((e.data as Record<string, unknown>).id as string).toLowerCase() ===
								normalizedCpId),
				);
				if (directIdx >= 0) {
					entries = entries.slice(0, directIdx + 1);
					slicedJsonl = true;
				}
			}
		}

		if (!matchedCheckpoint && !slicedJsonl) {
			throw new Error(`Checkpoint "${normalizedCpId}" not found in source thread.`);
		}
	}

	const userHistory: string[] = [];
	const keyDecisions: string[] = [];
	const touchedMap = new Map<string, TouchedFileSummary>();
	const openIssues: string[] = [];
	const seenIssues = new Set<string>();
	let lastState = "";

	const addOpenIssue = (issue: string): void => {
		const cleaned = stripAnsiAndControls(issue).replace(/\s+/g, " ").trim();
		if (!cleaned) return;
		const key = cleaned.toLowerCase();
		if (seenIssues.has(key)) return;
		seenIssues.add(key);
		openIssues.push(cleaned);
	};

	// Extract from checkpoints first
	for (const cp of activeCheckpoints) {
		if (cp.userPrompt?.trim()) {
			userHistory.push(stripAnsiAndControls(cp.userPrompt).trim());
		}
		if (cp.title?.trim() || cp.summary?.trim()) {
			const label = cp.summary?.trim()
				? `[${cp.id}] ${cp.title}: ${cp.summary.trim()}`
				: `[${cp.id}] ${cp.title}`;
			keyDecisions.push(stripAnsiAndControls(label));
		}
		for (const diff of cp.diffs ?? []) {
			mergeTouchedFile(touchedMap, {
				path: diff.path,
				status: diff.status,
				additions: diff.added,
				deletions: diff.removed,
			});
		}
		for (const tool of cp.tools ?? []) {
			if (tool.status === "error") {
				const detail = tool.output || tool.summary || tool.target || "error";
				addOpenIssue(`Tool ${tool.name} failed: ${truncateText(detail, 160)}`);
			}
		}
		if (cp.userBash && cp.userBash.exitCode && cp.userBash.exitCode !== 0) {
			addOpenIssue(
				`Command "${stripAnsiAndControls(cp.userBash.command)}" exited with code ${cp.userBash.exitCode}`,
			);
		}
		if (cp.assistantText?.trim()) {
			lastState = stripAnsiAndControls(cp.assistantText).trim();
		}
	}

	// Extract from JSONL entries (fills in when checkpoints are absent or partial)
	for (const entry of entries) {
		if (entry.type !== "message" || !entry.message) continue;
		const role = entry.message.role;
		const msgText = extractMessageText(entry.message.content);

		if (role === "user" && msgText) {
			if (!userHistory.includes(msgText)) {
				userHistory.push(msgText);
			}
		} else if (role === "bashExecution") {
			const cmd = typeof entry.message.command === "string"
				? stripAnsiAndControls(entry.message.command).trim()
				: "";
			const exitCode = entry.message.exitCode;
			const output = typeof entry.message.output === "string"
				? stripAnsiAndControls(entry.message.output).trim()
				: msgText;
			if ((typeof exitCode === "number" && exitCode !== 0) || entry.message.isError) {
				const detail = output ? `: ${truncateText(output, 160)}` : "";
				addOpenIssue(
					cmd
						? `Command "${cmd}" exited with code ${exitCode ?? 1}${detail}`
						: `Bash execution failed${detail}`,
				);
			}
		} else if (role === "assistant") {
			if (msgText) {
				lastState = msgText;
				if (activeCheckpoints.length === 0) {
					keyDecisions.push(truncateText(msgText, 220));
				}
			}
			for (const call of extractToolCallsFromContent(entry.message.content)) {
				if (call.path && (isEditLikeTool(call.name) || isWriteLikeTool(call.name))) {
					mergeTouchedFile(touchedMap, { path: call.path });
				}
			}
		} else if (role === "toolResult" && entry.message.isError) {
			const errDetail = msgText || "tool execution error";
			addOpenIssue(`${entry.message.toolName ?? "tool"} error: ${truncateText(errDetail, 160)}`);
		}
	}

	const touchedFiles = Array.from(touchedMap.values());
	const baseData = {
		sourceSessionId: options.sessionId,
		sourceSessionFile: options.sessionFile,
		sourceThreadName: options.threadName,
		sourceCwd: options.cwd,
		sourceGitBranch: options.gitBranch,
		sourceCheckpointId: targetCheckpoint?.id ?? normalizedCpId,
		userGoal,
		userHistory,
		keyDecisions,
		touchedFiles,
		openIssues,
		lastState,
	};

	const deterministic = buildDeterministicDigest(baseData, maxChars);
	let finalSummary = deterministic.text;
	let truncated = deterministic.truncated;
	let usedCustomSummarizer = false;

	if (options.summarizeFn) {
		try {
			const custom = await options.summarizeFn(deterministic.text, userGoal);
			if (typeof custom === "string" && custom.trim().length > 0) {
				const clamped = clampToMaxChars(custom.trim(), maxChars);
				finalSummary = clamped.text;
				truncated = clamped.truncated;
				usedCustomSummarizer = true;
			}
		} catch {
			// Fall back cleanly to deterministic local distiller
		}
	}

	return {
		...baseData,
		summary: finalSummary,
		usedCustomSummarizer,
		truncated,
	};
}

function escapeXmlAttr(value: string): string {
	return value
		.replace(/[\r\n\x00-\x1f\x7f]/g, " ")
		.replace(/&/g, "&amp;")
		.replace(/"/g, "&quot;")
		.replace(/</g, "&lt;")
		.replace(/>/g, "&gt;");
}

function sanitizeXmlBody(value: string): string {
	return value.replace(/<\/handoff_context>/gi, "&lt;/handoff_context&gt;");
}

/**
 * Formats a clean `<handoff_context ...>...</handoff_context>` seed block + prompt text.
 */
export function formatHandoffSeedPrompt(distilled: DistilledHandoffContext): string {
	const attrs: string[] = [
		`source_session_id="${escapeXmlAttr(distilled.sourceSessionId)}"`,
		`source_thread="${escapeXmlAttr(distilled.sourceThreadName)}"`,
		`cwd="${escapeXmlAttr(distilled.sourceCwd)}"`,
	];
	if (distilled.sourceGitBranch) {
		attrs.push(`branch="${escapeXmlAttr(distilled.sourceGitBranch)}"`);
	}
	if (distilled.sourceCheckpointId) {
		attrs.push(`checkpoint="${escapeXmlAttr(distilled.sourceCheckpointId)}"`);
	}

	return [
		`<handoff_context ${attrs.join(" ")}>`,
		sanitizeXmlBody(distilled.summary),
		"</handoff_context>",
		"",
		distilled.userGoal,
	].join("\n");
}

function formatSessionFileTimestamp(iso: string): string {
	return iso.replace(/[:.]/g, "-");
}

function allocateDistinctEntryId(used: Set<string>): string {
	let id = randomUUID().slice(0, 8);
	while (used.has(id)) {
		id = randomUUID().slice(0, 8);
	}
	used.add(id);
	return id;
}

/**
 * Creates a fresh sibling Pi session JSONL file with handoff metadata and a real
 * `custom_message` LLM context entry, then optionally spawns it via `spawnSession`.
 */
export async function spawnHandoffSibling(
	options: SpawnHandoffSiblingOptions,
): Promise<SpawnHandoffSiblingResult> {
	if (!options.sessionDir || !options.sessionDir.trim()) {
		throw new Error("sessionDir must be a non-empty path.");
	}

	const distilled = await distillHandoffContext(options);
	const seedPrompt = formatHandoffSeedPrompt(distilled);

	const siblingSessionId = randomUUID();
	const createdAt = new Date().toISOString();
	const rawSiblingName = options.siblingName?.trim() || `${options.threadName} (handoff)`;
	const siblingName = stripAnsiAndControls(rawSiblingName).replace(/[\r\n]+/g, " ").trim() || "handoff";

	// Inherit parentSession from explicit option or source session header
	const sourceHeader = readSessionJsonl(options.sessionFile).header;
	const parentSession = options.parentSessionPath?.trim() || sourceHeader?.parentSession;

	mkdirSync(options.sessionDir, { recursive: true });
	const fileName = `${formatSessionFileTimestamp(createdAt)}_${siblingSessionId}.jsonl`;
	const siblingSessionFile = join(options.sessionDir, fileName);

	const usedIds = new Set<string>();
	const infoEntryId = allocateDistinctEntryId(usedIds);
	const customEntryId = allocateDistinctEntryId(usedIds);
	const customMessageEntryId = allocateDistinctEntryId(usedIds);

	const metadata: HandoffSessionMetadata = {
		sourceSessionId: options.sessionId,
		sourceSessionFile: options.sessionFile,
		sourceThreadName: options.threadName,
		sourceCheckpointId: distilled.sourceCheckpointId,
		createdAt,
		summary: distilled.summary,
	};

	const sessionHeader: Record<string, unknown> = {
		type: "session",
		version: 3,
		id: siblingSessionId,
		timestamp: createdAt,
		cwd: options.cwd,
	};
	if (parentSession) {
		sessionHeader.parentSession = parentSession;
	}

	const entries = [
		sessionHeader,
		{
			type: "session_info",
			id: infoEntryId,
			parentId: null,
			timestamp: createdAt,
			name: siblingName,
		},
		{
			type: "custom",
			id: customEntryId,
			parentId: infoEntryId,
			timestamp: createdAt,
			customType: HANDOFF_CUSTOM_ENTRY_TYPE,
			data: metadata,
		},
		{
			type: "custom_message",
			id: customMessageEntryId,
			parentId: customEntryId,
			timestamp: createdAt,
			customType: HANDOFF_CUSTOM_ENTRY_TYPE,
			content: seedPrompt,
			display: true,
			details: metadata,
		},
	];

	writeFileSync(
		siblingSessionFile,
		`${entries.map((e) => JSON.stringify(e)).join("\n")}\n`,
		{ encoding: "utf-8", flag: "wx" },
	);

	let spawned = false;
	let spawnError: string | undefined;
	if (options.spawnSession) {
		try {
			const res = await options.spawnSession({
				workspaceId: options.workspaceId,
				cwd: options.cwd,
				label: siblingName,
				sessionPath: siblingSessionFile,
				focus: options.focus,
				seedPrompt,
				siblingSessionId,
			});
			if (typeof res === "boolean") {
				spawned = res;
			} else if (res && typeof res === "object" && "ok" in res) {
				spawned = Boolean(res.ok);
				if (!res.ok && res.error) spawnError = res.error;
			} else {
				spawned = true;
			}
		} catch (err) {
			spawned = false;
			spawnError = err instanceof Error ? err.message : String(err);
		}
	}

	return {
		siblingSessionId,
		siblingSessionFile,
		siblingName,
		seedPrompt,
		handoffSummary: distilled.summary,
		spawned,
		distilled,
		spawnError,
	};
}
