import { randomUUID } from "node:crypto"; import { existsSync, mkdirSync, writeFileSync } from "node:fs"; import { join } from "node:path"; import { sanitizeTerminalLine } from "./ansi.ts"; import { isEditLikeTool, isWriteLikeTool, resolveCheckpointForkEntryId } from "./checkpoints.ts"; import { readTextFile } from "./fs-utils.ts"; import {
	cleanSingleLine,
	escapeXmlAttr as escapeXml,
	findIgnoredRanges,
	isOffsetInsideRanges,
	scoreFuzzyText,
	spliceOutSpans,
	truncatePlain,
} from "./text-utils.ts"; import type { Checkpoint, FuzzyCommandSuggestion } from "./types.ts";

export const HANDOFF_CUSTOM_ENTRY_TYPE = "lazypi_handoff"; export const DEFAULT_HANDOFF_MAX_CHARS = 6000;

export interface HandoffTriggerMatch {
	matched: boolean; mode?: "at" | "slash"; checkpointId?: string; goalText: string; cleanedPrompt: string; raw: string;
}

export interface DistillHandoffOptions {
	sessionFile?: string; sessionId: string; threadName: string; cwd: string; gitBranch?: string; checkpoints?: readonly Checkpoint[]; checkpointId?: string; userGoal?: string; maxChars?: number; summarizeFn?: (rawDigest: string, goal: string) => Promise<string> | string;
}

export interface TouchedFileSummary {
	path: string; status?: string; additions?: number; deletions?: number;
}

export interface DistilledHandoffContext {
	sourceSessionId: string; sourceSessionFile?: string; sourceThreadName: string; sourceCwd: string; sourceGitBranch?: string; sourceCheckpointId?: string; userGoal: string; userHistory: string[]; keyDecisions: string[]; touchedFiles: TouchedFileSummary[]; openIssues: string[]; lastState: string; summary: string; usedCustomSummarizer: boolean; truncated: boolean;
}

export interface HandoffSessionMetadata {
	sourceSessionId: string; sourceSessionFile?: string; sourceThreadName: string; sourceCheckpointId?: string; createdAt: string; summary: string;
}

export interface SpawnHandoffCallbackOptions {
	workspaceId?: string; cwd: string; label: string; sessionPath: string; focus?: boolean; seedPrompt: string; siblingSessionId: string;
}

export type SpawnHandoffCallbackResult = { ok: boolean; tabId?: string; paneId?: string; workspaceId?: string; error?: string } | boolean | void;

export interface SpawnHandoffSiblingOptions extends DistillHandoffOptions {
	sessionDir: string; siblingName?: string; parentSessionPath?: string; workspaceId?: string; focus?: boolean; spawnSession?: (options: SpawnHandoffCallbackOptions) => Promise<SpawnHandoffCallbackResult> | SpawnHandoffCallbackResult;
}

export interface SpawnHandoffSiblingResult {
	siblingSessionId: string; siblingSessionFile: string; siblingName: string; seedPrompt: string; handoffSummary: string; spawned: boolean; distilled: DistilledHandoffContext; spawnError?: string;
}

const ANSI_SGR_RE = /\x1b\[[0-9;:]*m/g; const CONTROL_CHARS_RE = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g;

function stripAnsiAndControls(text: string): string {
	if (!text) return ""; return sanitizeTerminalLine(text).replace(ANSI_SGR_RE, "").replace(CONTROL_CHARS_RE, "");
}

function normalizeCheckpointId(raw: string | undefined): string | undefined {
	if (!raw) return undefined; const trimmed = raw.trim(); return trimmed ? trimmed.toLowerCase() : undefined;
}

export function parseHandoffTrigger(input: string): HandoffTriggerMatch {
	const raw = input ?? ""; if (!raw.trim()) {
		return { matched: false, goalText: "", cleanedPrompt: "", raw };
	}

	const slashMatch = raw.match(/^[ \t]*\/handoff(?=$|\s)([\s\S]*)$/i); if (slashMatch) {
		const rest = (slashMatch[1] ?? "").replace(/^[ \t]+/, ""); let checkpointId: string | undefined; let goalText = rest.includes("\n") ? rest.replace(/^\r?\n+|\r?\n+$/g, "") : rest.trim();

		if (rest.trim()) {
			const tokenMatch = rest.match(/^(\S+)(?:([ \t]+|\r?\n)([\s\S]*))?$/); if (tokenMatch) {
				const firstToken = tokenMatch[1] ?? ""; const remaining = tokenMatch[3] ?? ""; if (/^@?c\d+$/i.test(firstToken)) {
					checkpointId = normalizeCheckpointId(firstToken.replace(/^@/, "")); goalText = remaining.includes("\n") ? remaining.replace(/^\r?\n+|\r?\n+$/g, "") : remaining.trim();
				}
			}
		}

		return { matched: true, mode: "slash", checkpointId, goalText, cleanedPrompt: goalText, raw };
	}

	const ignoredRanges = findIgnoredRanges(raw.replace(/<\/?(?:handoff_context|thread_ref|skill)/gi, (tag) => tag.toLowerCase())); const atRe = /@handoff(?::([A-Za-z0-9_-]*))?/gi; let match: RegExpExecArray | null;

	while ((match = atRe.exec(raw)) !== null) {
		const idx = match.index; if (isOffsetInsideRanges(idx, ignoredRanges)) continue;

		if (idx > 0 && !/[\s(\[{]/.test(raw[idx - 1]!)) continue;

		const endIdx = idx + match[0].length; const nextChar = endIdx < raw.length ? raw[endIdx] : ""; if (nextChar && /[A-Za-z0-9_-]/.test(nextChar)) continue; if (nextChar === "." && endIdx + 1 < raw.length && /[A-Za-z]/.test(raw[endIdx + 1] ?? "")) {
			continue;
		}

		const checkpointId = normalizeCheckpointId(match[1]); const cleanedPrompt = spliceOutSpans(raw, [{ start: idx, end: endIdx }]);

		return { matched: true, mode: "at", checkpointId, goalText: cleanedPrompt, cleanedPrompt, raw };
	}

	return { matched: false, goalText: "", cleanedPrompt: raw.includes("\n") ? raw : raw.trim(), raw };
}

function truncateText(text: string, maxLen: number): string {
	const cleaned = cleanSingleLine(stripAnsiAndControls(text)); if (cleaned.length <= maxLen || maxLen <= 1) return cleaned.slice(0, maxLen); return `${truncatePlain(cleaned, maxLen).slice(0, -1).trimEnd()}…`;
}

function fuzzySubsequenceScore(needle: string, haystack: string): number | null {
	if (!needle) return 0; const score = scoreFuzzyText(needle, haystack); if (score === null) return null; if (score < 10) return -50; if (score < 40) return haystack.toLowerCase().indexOf(needle.toLowerCase()); const n = needle.toLowerCase(),
		h = haystack.toLowerCase();
	let ni = 0,
		gaps = 0;
	for (let hi = 0; hi < h.length && ni < n.length; hi++) {
		if (h[hi] === n[ni]) ni++; else if (ni > 0) gaps++;
	}
	return 20 + gaps;
}

export function searchHandoffSuggestions(query: string, checkpoints: readonly Checkpoint[] = [], options?: { limit?: number }): FuzzyCommandSuggestion[] {
	const limit = options?.limit ?? 12; const trimmed = (query ?? "").trim(); const withoutAt = trimmed.replace(/^@/, "").toLowerCase();

	const hasColon = withoutAt.includes(":"); const colonIdx = withoutAt.indexOf(":"); const basePart = hasColon ? withoutAt.slice(0, colonIdx) : withoutAt; const cpFilter = hasColon ? withoutAt.slice(colonIdx + 1).trim() : "";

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

	for (let revIdx = 0; revIdx < checkpoints.length; revIdx++) {
		const cp = checkpoints[checkpoints.length - 1 - revIdx]; if (!cp?.id) continue; const token = `@handoff:${cp.id}`; const title = truncateText(cp.title || cp.userPrompt || "checkpoint", 48);

		if (hasColon) {
			const idScore = fuzzySubsequenceScore(cpFilter, cp.id); const titleScore = fuzzySubsequenceScore(cpFilter, cp.title || cp.userPrompt || ""); if (idScore === null && titleScore === null) continue; const best = Math.min(idScore ?? Number.POSITIVE_INFINITY, titleScore !== null ? titleScore + 15 : Number.POSITIVE_INFINITY); suggestions.push({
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

	suggestions.sort((a, b) => a.score - b.score || a.order - b.order); return suggestions.slice(0, limit).map(({ order: _order, ...rest }) => rest);
}

interface ParsedSessionEntry {
	id?: string; parentId?: string | null; type?: string; customType?: string; data?: unknown; name?: string; cwd?: string; parentSession?: string; message?: {
		role?: string; content?: unknown; toolName?: string; isError?: boolean; command?: string; output?: string; exitCode?: number; cancelled?: boolean;
	};
}

interface LoadedSessionJsonl {
	header?: ParsedSessionEntry; activeEntries: ParsedSessionEntry[];
}

function extractMessageText(content: unknown): string {
	if (typeof content === "string") return stripAnsiAndControls(content).trim(); if (!Array.isArray(content)) return ""; const parts: string[] = []; for (const block of content) {
		if (!block || typeof block !== "object") continue; const b = block as Record<string, unknown>; if (b.type === "text" && typeof b.text === "string") {
			const cleaned = stripAnsiAndControls(b.text).trim(); if (cleaned) parts.push(cleaned);
		}
	}
	return parts.join("\n").trim();
}

function extractToolCallsFromContent(content: unknown): Array<{ name: string; path?: string }> {
	if (!Array.isArray(content)) return []; const calls: Array<{ name: string; path?: string }> = []; for (const block of content) {
		if (!block || typeof block !== "object") continue; const b = block as Record<string, unknown>; if (b.type === "toolCall" && typeof b.name === "string") {
			const args = (b.arguments ?? b.args) as Record<string, unknown> | undefined; const filePath = typeof args?.path === "string" ? args.path : typeof args?.file_path === "string" ? args.file_path : undefined; calls.push({ name: b.name, path: filePath });
		}
	}
	return calls;
}

function readSessionJsonl(sessionFile: string | undefined): LoadedSessionJsonl {
	if (!sessionFile || !existsSync(sessionFile)) return { activeEntries: [] }; let raw: string; try {
		raw = readTextFile(sessionFile) ?? "";
	} catch {
		return { activeEntries: [] };
	}

	let header: ParsedSessionEntry | undefined; const bodyEntries: ParsedSessionEntry[] = []; for (const line of raw.split(/\r?\n/)) {
		const trimmed = line.trim(); if (!trimmed) continue; try {
			const parsed = JSON.parse(trimmed) as ParsedSessionEntry; if (!parsed || typeof parsed !== "object") continue; if (parsed.type === "session" && !header) {
				header = parsed;
			} else {
				bodyEntries.push(parsed);
			}
		} catch {}
	}

	if (bodyEntries.length === 0) {
		return { header, activeEntries: [] };
	}

	const byId = new Map<string, ParsedSessionEntry>(); let leaf: ParsedSessionEntry | undefined; for (const entry of bodyEntries) {
		if (typeof entry.id === "string" && entry.id.length > 0) {
			byId.set(entry.id, entry); leaf = entry;
		}
	}

	if (!leaf) {
		return { header, activeEntries: bodyEntries };
	}

	const branch: ParsedSessionEntry[] = []; const visited = new Set<string>(); let cur: ParsedSessionEntry | undefined = leaf; while (cur) {
		const id = cur.id; if (id) {
			if (visited.has(id)) break; visited.add(id);
		}
		branch.push(cur); if (typeof cur.parentId === "string" && cur.parentId.length > 0) {
			cur = byId.get(cur.parentId);
		} else {
			break;
		}
	}
	branch.reverse();

	return { header, activeEntries: branch };
}

function mergeTouchedFile(map: Map<string, TouchedFileSummary>, file: TouchedFileSummary): void {
	const key = file.path.trim(); if (!key) return; const existing = map.get(key); if (!existing) {
		map.set(key, { ...file, path: key }); return;
	}
	if (file.status) existing.status = file.status; if (typeof file.additions === "number") {
		existing.additions = (existing.additions ?? 0) + file.additions;
	}
	if (typeof file.deletions === "number") {
		existing.deletions = (existing.deletions ?? 0) + file.deletions;
	}
}

function clampToMaxChars(text: string, maxChars: number): { text: string; truncated: boolean } {
	if (text.length <= maxChars) return { text, truncated: false }; const suffix = "\n...[truncated]"; if (maxChars <= suffix.length) {
		return { text: text.slice(0, maxChars), truncated: true };
	}
	const budget = maxChars - suffix.length; return { text: `${text.slice(0, budget).trimEnd()}${suffix}`, truncated: true };
}

function resolveMaxChars(raw: number | undefined): number {
	if (raw === undefined) return DEFAULT_HANDOFF_MAX_CHARS; if (Number.isFinite(raw) && raw > 0) return Math.floor(raw); return DEFAULT_HANDOFF_MAX_CHARS;
}

function buildDeterministicDigest(
	data: {
		sourceSessionId: string; sourceSessionFile?: string; sourceThreadName: string; sourceCwd: string; sourceGitBranch?: string; sourceCheckpointId?: string; userGoal: string; userHistory: string[]; keyDecisions: string[]; touchedFiles: TouchedFileSummary[]; openIssues: string[]; lastState: string;
	},
	maxChars: number,
): { text: string; truncated: boolean } {
	const metaLines = ["## Source Thread", `- Name: ${data.sourceThreadName}`, `- Session ID: ${data.sourceSessionId}`, `- CWD: ${data.sourceCwd}`]; if (data.sourceGitBranch) metaLines.push(`- Git Branch: ${data.sourceGitBranch}`); if (data.sourceCheckpointId) metaLines.push(`- Checkpoint: ${data.sourceCheckpointId}`); if (data.sourceSessionFile) metaLines.push(`- Session File: ${data.sourceSessionFile}`); const headerSection = metaLines.join("\n");

	const nextGoalSection = `## Next Goal\n${data.userGoal}`;

	const lastStateSection = data.lastState ? `## Last State\n${truncateText(data.lastState, 600)}` : "";

	const openIssuesSection =
		data.openIssues.length > 0 ? ["## Open Issues & Errors", ...data.openIssues.slice(-6).map((issue) => `- ${truncateText(issue, 220)}`)].join("\n") : "";

	const touchedFilesSection =
		data.touchedFiles.length > 0
			? [
					"## Touched Files",
					...data.touchedFiles.slice(0, 25).map((f) => {
						const stats: string[] = []; if (f.status) stats.push(f.status); if (typeof f.additions === "number" || typeof f.deletions === "number") {
							stats.push(`+${f.additions ?? 0}/-${f.deletions ?? 0}`);
						}
						return `- ${f.path}${stats.length > 0 ? ` (${stats.join(", ")})` : ""}`;
					}),
				].join("\n")
			: "";

	const keyDecisionsSection =
		data.keyDecisions.length > 0
			? ["## Key Decisions & Completed Work", ...data.keyDecisions.slice(-10).map((item) => `- ${truncateText(item, 240)}`)].join("\n")
			: "";

	const userHistorySection =
		data.userHistory.length > 0 ? ["## User Objective & History", ...data.userHistory.slice(-8).map((item) => `- ${truncateText(item, 220)}`)].join("\n") : "";

	type SectionKey = "header" | "userHistory" | "keyDecisions" | "touchedFiles" | "openIssues" | "lastState" | "nextGoal";

	const allSections: Record<SectionKey, string> = {
		header: headerSection,
		userHistory: userHistorySection,
		keyDecisions: keyDecisionsSection,
		touchedFiles: touchedFilesSection,
		openIssues: openIssuesSection,
		lastState: lastStateSection,
		nextGoal: nextGoalSection,
	};

	const displayOrder: SectionKey[] = ["header", "userHistory", "keyDecisions", "touchedFiles", "openIssues", "lastState", "nextGoal"];

	const priorityOrder: SectionKey[] = ["header", "nextGoal", "lastState", "openIssues", "touchedFiles", "keyDecisions", "userHistory"];

	const included = new Set<SectionKey>(); let usedChars = 0; let truncated = false;

	const joinCost = (key: SectionKey): number => {
		const content = allSections[key]; if (!content) return 0; return (included.size > 0 ? 2 : 0) + content.length;
	};

	for (const key of priorityOrder) {
		const content = allSections[key]; if (!content) continue; const cost = joinCost(key); if (usedChars + cost <= maxChars) {
			included.add(key); usedChars += cost;
		} else if (key === "header" || key === "nextGoal") {
			included.add(key); usedChars += cost; truncated = true;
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

export async function distillHandoffContext(options: DistillHandoffOptions): Promise<DistilledHandoffContext> {
	const maxChars = resolveMaxChars(options.maxChars); const normalizedCpId = normalizeCheckpointId(options.checkpointId); const userGoal = options.userGoal?.trim() || "Continue from the handed-off context.";

	let activeCheckpoints: readonly Checkpoint[] = options.checkpoints ?? []; let targetCheckpoint: Checkpoint | undefined; let matchedCheckpoint = false;

	if (normalizedCpId && activeCheckpoints.length > 0) {
		const cpIndex = activeCheckpoints.findIndex((cp) => cp.id.toLowerCase() === normalizedCpId); if (cpIndex >= 0) {
			targetCheckpoint = activeCheckpoints[cpIndex]; activeCheckpoints = activeCheckpoints.slice(0, cpIndex + 1); matchedCheckpoint = true;
		}
	}

	const loaded = readSessionJsonl(options.sessionFile); let entries = loaded.activeEntries;

	if (normalizedCpId) {
		let slicedJsonl = false; if (entries.length > 0) {
			let forkEntryId = targetCheckpoint?.tailEntryId; if (!forkEntryId && targetCheckpoint) {
				forkEntryId = resolveCheckpointForkEntryId(entries as unknown as readonly Record<string, unknown>[], targetCheckpoint.index);
			}
			if (!forkEntryId && !targetCheckpoint) {
				const cpNumMatch = normalizedCpId.match(/^c(\d+)$/i); if (cpNumMatch) {
					const cpNum = Number.parseInt(cpNumMatch[1]!, 10); forkEntryId = resolveCheckpointForkEntryId(entries as unknown as readonly Record<string, unknown>[], cpNum);
				}
			}

			if (forkEntryId) {
				const tailIdx = entries.findIndex((e) => e.id === forkEntryId); if (tailIdx >= 0) {
					entries = entries.slice(0, tailIdx + 1); slicedJsonl = true;
				}
			} else {
				const directIdx = entries.findIndex(
					(e) =>
						e.id?.toLowerCase() === normalizedCpId ||
						(e.type === "custom" &&
							e.data !== null &&
							typeof e.data === "object" &&
							typeof (e.data as Record<string, unknown>).id === "string" &&
							((e.data as Record<string, unknown>).id as string).toLowerCase() === normalizedCpId),
				); if (directIdx >= 0) {
					entries = entries.slice(0, directIdx + 1); slicedJsonl = true;
				}
			}
		}

		if (!matchedCheckpoint && !slicedJsonl) {
			throw new Error(`Checkpoint "${normalizedCpId}" not found in source thread.`);
		}
	}

	const userHistory: string[] = []; const keyDecisions: string[] = []; const touchedMap = new Map<string, TouchedFileSummary>(); const openIssues: string[] = []; const seenIssues = new Set<string>(); let lastState = "";

	const addOpenIssue = (issue: string): void => {
		const cleaned = stripAnsiAndControls(issue).replace(/\s+/g, " ").trim(); if (!cleaned) return; const key = cleaned.toLowerCase(); if (seenIssues.has(key)) return; seenIssues.add(key); openIssues.push(cleaned);
	};

	for (const cp of activeCheckpoints) {
		if (cp.userPrompt?.trim()) {
			userHistory.push(stripAnsiAndControls(cp.userPrompt).trim());
		}
		if (cp.title?.trim() || cp.summary?.trim()) {
			const label = cp.summary?.trim() ? `[${cp.id}] ${cp.title}: ${cp.summary.trim()}` : `[${cp.id}] ${cp.title}`; keyDecisions.push(stripAnsiAndControls(label));
		}
		for (const diff of cp.diffs ?? []) {
			mergeTouchedFile(touchedMap, { path: diff.path, status: diff.status, additions: diff.added, deletions: diff.removed });
		}
		for (const tool of cp.tools ?? []) {
			if (tool.status === "error") {
				const detail = tool.output || tool.summary || tool.target || "error"; addOpenIssue(`Tool ${tool.name} failed: ${truncateText(detail, 160)}`);
			}
		}
		if (cp.userBash && cp.userBash.exitCode && cp.userBash.exitCode !== 0) {
			addOpenIssue(`Command "${stripAnsiAndControls(cp.userBash.command)}" exited with code ${cp.userBash.exitCode}`);
		}
		if (cp.assistantText?.trim()) {
			lastState = stripAnsiAndControls(cp.assistantText).trim();
		}
	}

	for (const entry of entries) {
		if (entry.type !== "message" || !entry.message) continue; const role = entry.message.role; const msgText = extractMessageText(entry.message.content);

		if (role === "user" && msgText) {
			if (!userHistory.includes(msgText)) {
				userHistory.push(msgText);
			}
		} else if (role === "bashExecution") {
			const cmd = typeof entry.message.command === "string" ? stripAnsiAndControls(entry.message.command).trim() : ""; const exitCode = entry.message.exitCode; const output = typeof entry.message.output === "string" ? stripAnsiAndControls(entry.message.output).trim() : msgText; if ((typeof exitCode === "number" && exitCode !== 0) || entry.message.isError) {
				const detail = output ? `: ${truncateText(output, 160)}` : ""; addOpenIssue(cmd ? `Command "${cmd}" exited with code ${exitCode ?? 1}${detail}` : `Bash execution failed${detail}`);
			}
		} else if (role === "assistant") {
			if (msgText) {
				lastState = msgText; if (activeCheckpoints.length === 0) {
					keyDecisions.push(truncateText(msgText, 220));
				}
			}
			for (const call of extractToolCallsFromContent(entry.message.content)) {
				if (call.path && (isEditLikeTool(call.name) || isWriteLikeTool(call.name))) {
					mergeTouchedFile(touchedMap, { path: call.path });
				}
			}
		} else if (role === "toolResult" && entry.message.isError) {
			const errDetail = msgText || "tool execution error"; addOpenIssue(`${entry.message.toolName ?? "tool"} error: ${truncateText(errDetail, 160)}`);
		}
	}

	const touchedFiles = Array.from(touchedMap.values()); const baseData = {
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

	const deterministic = buildDeterministicDigest(baseData, maxChars); let finalSummary = deterministic.text; let truncated = deterministic.truncated; let usedCustomSummarizer = false;

	if (options.summarizeFn) {
		try {
			const custom = await options.summarizeFn(deterministic.text, userGoal); if (typeof custom === "string" && custom.trim().length > 0) {
				const clamped = clampToMaxChars(custom.trim(), maxChars); finalSummary = clamped.text; truncated = clamped.truncated; usedCustomSummarizer = true;
			}
		} catch {}
	}

	return { ...baseData, summary: finalSummary, usedCustomSummarizer, truncated };
}

function escapeXmlAttr(value: string): string {
	return escapeXml(value.replace(/[\r\n\x00-\x1f\x7f]/g, " "));
}

function sanitizeXmlBody(value: string): string {
	return value.replace(/<\/handoff_context>/gi, "&lt;/handoff_context&gt;");
}

export function formatHandoffSeedPrompt(distilled: DistilledHandoffContext): string {
	const attrs: string[] = [
		`source_session_id="${escapeXmlAttr(distilled.sourceSessionId)}"`,
		`source_thread="${escapeXmlAttr(distilled.sourceThreadName)}"`,
		`cwd="${escapeXmlAttr(distilled.sourceCwd)}"`,
	]; if (distilled.sourceGitBranch) {
		attrs.push(`branch="${escapeXmlAttr(distilled.sourceGitBranch)}"`);
	}
	if (distilled.sourceCheckpointId) {
		attrs.push(`checkpoint="${escapeXmlAttr(distilled.sourceCheckpointId)}"`);
	}

	return [`<handoff_context ${attrs.join(" ")}>`, sanitizeXmlBody(distilled.summary), "</handoff_context>", "", distilled.userGoal].join("\n");
}

function formatSessionFileTimestamp(iso: string): string {
	return iso.replace(/[:.]/g, "-");
}

function allocateDistinctEntryId(used: Set<string>): string {
	let id = randomUUID().slice(0, 8); while (used.has(id)) {
		id = randomUUID().slice(0, 8);
	}
	used.add(id); return id;
}

export async function spawnHandoffSibling(options: SpawnHandoffSiblingOptions): Promise<SpawnHandoffSiblingResult> {
	if (!options.sessionDir || !options.sessionDir.trim()) {
		throw new Error("sessionDir must be a non-empty path.");
	}

	const distilled = await distillHandoffContext(options); const seedPrompt = formatHandoffSeedPrompt(distilled);

	const siblingSessionId = randomUUID(); const createdAt = new Date().toISOString(); const rawSiblingName = options.siblingName?.trim() || `${options.threadName} (handoff)`; const siblingName =
		stripAnsiAndControls(rawSiblingName)
			.replace(/[\r\n]+/g, " ")
			.trim() || "handoff";

	const sourceHeader = readSessionJsonl(options.sessionFile).header; const parentSession = options.parentSessionPath?.trim() || sourceHeader?.parentSession;

	mkdirSync(options.sessionDir, { recursive: true }); const fileName = `${formatSessionFileTimestamp(createdAt)}_${siblingSessionId}.jsonl`; const siblingSessionFile = join(options.sessionDir, fileName);

	const usedIds = new Set<string>(); const infoEntryId = allocateDistinctEntryId(usedIds); const customEntryId = allocateDistinctEntryId(usedIds); const customMessageEntryId = allocateDistinctEntryId(usedIds);

	const metadata: HandoffSessionMetadata = {
		sourceSessionId: options.sessionId,
		sourceSessionFile: options.sessionFile,
		sourceThreadName: options.threadName,
		sourceCheckpointId: distilled.sourceCheckpointId,
		createdAt,
		summary: distilled.summary,
	};

	const sessionHeader: Record<string, unknown> = { type: "session", version: 3, id: siblingSessionId, timestamp: createdAt, cwd: options.cwd }; if (parentSession) {
		sessionHeader.parentSession = parentSession;
	}

	const entries = [
		sessionHeader,
		{ type: "session_info", id: infoEntryId, parentId: null, timestamp: createdAt, name: siblingName },
		{ type: "custom", id: customEntryId, parentId: infoEntryId, timestamp: createdAt, customType: HANDOFF_CUSTOM_ENTRY_TYPE, data: metadata },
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

	writeFileSync(siblingSessionFile, `${entries.map((e) => JSON.stringify(e)).join("\n")}\n`, { encoding: "utf-8", flag: "wx" });

	let spawned = false; let spawnError: string | undefined; if (options.spawnSession) {
		try {
			const res = await options.spawnSession({
				workspaceId: options.workspaceId,
				cwd: options.cwd,
				label: siblingName,
				sessionPath: siblingSessionFile,
				focus: options.focus,
				seedPrompt,
				siblingSessionId,
			}); if (typeof res === "boolean") {
				spawned = res;
			} else if (res && typeof res === "object" && "ok" in res) {
				spawned = Boolean(res.ok); if (!res.ok && res.error) spawnError = res.error;
			} else {
				spawned = true;
			}
		} catch (err) {
			spawned = false; spawnError = err instanceof Error ? err.message : String(err);
		}
	}

	return { siblingSessionId, siblingSessionFile, siblingName, seedPrompt, handoffSummary: distilled.summary, spawned, distilled, spawnError };
}
