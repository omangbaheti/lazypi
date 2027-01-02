import { statSync } from "node:fs";
import { describeAskUserTarget, formatAskUserResult, isAskUserQuestionTool } from "./ask-user-question.ts";
import { PromptCacheTracker, type CacheTurnResult } from "./cache-telemetry.ts";
import { readTextFile } from "./fs-utils.ts";
import { normalizeDiffPath } from "./git.ts";
import { formatPromptForDisplay } from "./skill-tags.ts";
import { normalizeLineEndings, normalizeWslPath } from "./terminal.ts";
import type {
	AgentPingRecord, Checkpoint, CheckpointFilter, CodemodeChildCall, DiffHunkLine, FileDiffRecord, PromptCacheSummary,
	PromptCacheUsage, RawTimelineEntry, SessionCheckpointDiffEntry, SessionCheckpointEntry,
	SessionPinEntry, ToolCallRecord, UserBashRecord,
} from "./types.ts";

export const CHECKPOINT_ENTRY_TYPE = "lazypi:checkpoint";
export const CHECKPOINT_DIFF_ENTRY_TYPE = "lazypi:checkpoint-diff";
export const PIN_ENTRY_TYPE = "lazypi:pin";
export const UI_ENTRY_TYPE = "lazypi:ui";

const MAX_PERSISTED_DIFF_FILES = 60;
const MAX_PERSISTED_DIFF_LINES_PER_FILE = 320;
const MAX_DIFF_LINES_PER_EDIT = 400;
const EMPTY_CONTENT = { text: "", thinking: "", toolCalls: [] };
type ToolArgs = { name: string; args: Record<string, unknown> };
type ParsedContent = {
	text: string;
	thinking: string;
	toolCalls: Array<{ id: string; name: string; arguments: Record<string, unknown> }>;
};
type CacheMeta = { model?: string; thinkingLevel?: string; timestamp?: number };

const record = (value: unknown): Record<string, unknown> =>
	value && typeof value === "object" ? value as Record<string, unknown> : {};
const text = (value: unknown): string | undefined => typeof value === "string" ? value : undefined;
const joinParagraphs = (left = "", right = ""): string => {
	const a = left.trim(), b = right.trim();
	return a && b ? `${a}\n\n${b}` : a || b;
};
const short = (value: string, max: number): string => value.length > max ? `${value.slice(0, max - 3)}…` : value;

export function sanitizePersistedDiffs(diffs: readonly FileDiffRecord[]): FileDiffRecord[] {
	return diffs.slice(0, MAX_PERSISTED_DIFF_FILES).map((d) => ({
		path: d.path, status: d.status, source: "checkpoint", checkpointId: d.checkpointId,
		added: d.added, removed: d.removed,
		lines: d.lines.length <= MAX_PERSISTED_DIFF_LINES_PER_FILE ? d.lines : [
			...d.lines.slice(0, MAX_PERSISTED_DIFF_LINES_PER_FILE),
			{ kind: "hunk", text: `@@ ... ${d.lines.length - MAX_PERSISTED_DIFF_LINES_PER_FILE} more lines truncated @@` },
		],
	}));
}

export function firstNonEmptyLine(value: string): string | undefined {
	let pos = 0;
	const len = value.length;
	while (pos < len) {
		let nl = value.indexOf("\n", pos);
		if (nl < 0) nl = len;
		const trimmed = value.slice(pos, nl).trim();
		if (trimmed.length > 0) return trimmed;
		pos = nl + 1;
	}
	return undefined;
}

export function lastNonEmptyLine(value: string): string | undefined {
	let end = value.length;
	while (end > 0) {
		const nl = value.lastIndexOf("\n", end - 1);
		const trimmed = value.slice(nl + 1, end).trim();
		if (trimmed.length > 0) return trimmed;
		if (nl < 0) break;
		end = nl;
	}
	return undefined;
}

export function extractPlainMessageText(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content.flatMap((block) => record(block).type === "text" && typeof record(block).text === "string" ? [record(block).text as string] : []).join("\n");
}

function formatCheckpointId(index: number): string {
	return `c${String(index).padStart(2, "0")}`;
}

function summarizePromptTitle(prompt: string): string {
	const cleaned = formatPromptForDisplay(prompt).replace(/\s+/g, " ").replace(/^[\s>*-]+/, "").trim();
	return !cleaned ? "Turn checkpoint" : cleaned.length <= 58 ? cleaned : `${cleaned.slice(0, 55)}…`;
}

function extractTextFromContent(content: unknown): ParsedContent {
	if (typeof content === "string") return { text: content, thinking: "", toolCalls: [] };
	if (!Array.isArray(content)) return { ...EMPTY_CONTENT, toolCalls: [] };
	const texts: string[] = [], thoughts: string[] = [], toolCalls: ParsedContent["toolCalls"] = [];
	for (const block of content) {
		if (!block || typeof block !== "object") continue;
		const b = block as Record<string, unknown>;
		if (b.type === "text" && typeof b.text === "string") texts.push(b.text);
		else if (b.type === "thinking" && typeof b.thinking === "string") thoughts.push(b.thinking);
		else if (b.type === "toolCall" && typeof b.name === "string") toolCalls.push({
			id: typeof b.id === "string" ? b.id : `tc-${toolCalls.length}`,
			name: b.name,
			arguments: b.arguments && typeof b.arguments === "object" ? b.arguments as Record<string, unknown> : {},
		});
	}
	return { text: texts.join("\n").trim(), thinking: thoughts.join("\n\n").trim(), toolCalls };
}

export function describeToolTarget(name: string, args: Record<string, unknown>): string {
	const lower = name.toLowerCase();
	if (isAskUserQuestionTool(lower)) return describeAskUserTarget(args);
	for (const key of ["path", "Path"]) if (typeof args[key] === "string") return args[key] as string;
	if (typeof args.command === "string") return args.command.slice(0, 256).replace(/\s+/g, " ").slice(0, 80);
	for (const key of ["query", "title"]) if (typeof args[key] === "string") return args[key] as string;
	const first = Object.values(args).find((v): v is string => typeof v === "string");
	return first ? first.slice(0, 256).replace(/\s+/g, " ").slice(0, 72) : name;
}

export function resolveCheckpointForkEntryId(
	entries: readonly Record<string, unknown>[], checkpointIndex: number,
): string | undefined {
	if (checkpointIndex < 1) return undefined;
	let turn = 0, target: string | undefined;
	for (const raw of entries) {
		const id = text(raw.id);
		if (!id) continue;
		if (raw.type === "message" && raw.message && typeof raw.message === "object") {
			const role = (raw.message as Record<string, unknown>).role;
			if (role === "user" || role === "bashExecution") {
				if (++turn > checkpointIndex) break;
				if (turn === checkpointIndex) target = id;
			} else if (role === "assistant") {
				if (turn === 0) turn = 1;
				if (turn === checkpointIndex) target = id;
			} else if (role === "toolResult" && turn === checkpointIndex) target = id;
		} else if (raw.type === "custom" && turn === checkpointIndex) target = id;
	}
	return target;
}

export function isEditLikeTool(name: string): boolean {
	const n = name.toLowerCase();
	return n === "edit" || n === "edit_file" || n.endsWith("_edit") || n.endsWith("_edit_file");
}

export function isWriteLikeTool(name: string): boolean {
	const n = name.toLowerCase();
	return n === "write" || n === "write_file" || n.endsWith("_write") || n.endsWith("_write_file");
}

function toolPath(args: Record<string, unknown>): string | undefined {
	return text(args.path) ?? text(args.Path);
}

function snippetLine(content: string | undefined, snippet: string | undefined): number | undefined {
	if (!content || !snippet) return undefined;
	const index = content.indexOf(normalizeLineEndings(snippet));
	return index < 0 ? undefined : content.slice(0, index).split("\n").length;
}

function changedLines(
	lines: DiffHunkLine[], values: string[], kind: "add" | "del", start: number | undefined,
): number {
	let count = 0, lineNo = start;
	for (const value of values) {
		if (!value && values.length === 1) continue;
		lines.push({ kind, lineNo: lineNo !== undefined ? lineNo++ : undefined, text: `${kind === "add" ? "+" : "-"}${value}` });
		count++;
	}
	return count;
}

export function buildDiffFromToolCall(
	name: string, args: Record<string, unknown>, details?: unknown,
): FileDiffRecord | null {
	const filePath = toolPath(args);
	if (!filePath) return null;
	const detail = record(details);
	if (typeof detail.diff === "string" && detail.diff.trim()) {
		return { ...parseUnifiedDiff(filePath, detail.diff), status: isWriteLikeTool(name) ? "A" : "M", source: "checkpoint" };
	}
	if (isEditLikeTool(name)) {
		const edits = Array.isArray(args.edits) ? args.edits as Array<{ oldText?: string; newText?: string }> :
			typeof args.oldText === "string" || typeof args.newText === "string" ? [{ oldText: String(args.oldText ?? ""), newText: String(args.newText ?? "") }] :
			typeof args.Target === "string" || typeof args.Replacement === "string" ? [{ oldText: String(args.Target ?? ""), newText: String(args.Replacement ?? "") }] : [];
		let fileContent: string | undefined;
		try {
			const fsPath = normalizeWslPath(filePath), st = statSync(fsPath);
			if (st.isFile() && st.size <= 512 * 1024) fileContent = normalizeLineEndings(readTextFile(fsPath) ?? "");
		} catch {}
		const lines: DiffHunkLine[] = [];
		let added = 0, removed = 0;
		for (let i = 0; i < edits.length; i++) {
			const edit = edits[i]!, start = snippetLine(fileContent, edit.newText) ?? snippetLine(fileContent, edit.oldText) ??
				(i === 0 && typeof detail.firstChangedLine === "number" ? detail.firstChangedLine : undefined);
			lines.push({ kind: "hunk", text: start === undefined ? `@@ edit ${filePath} @@` : `@@ ${filePath}:${start} @@` });
			removed += changedLines(lines, normalizeLineEndings(edit.oldText ?? "").split("\n"), "del", start);
			added += changedLines(lines, normalizeLineEndings(edit.newText ?? "").split("\n"), "add", start);
		}
		if (added || removed) return { path: filePath, status: "M", source: "checkpoint", added, removed, lines };
	}
	const content = text(args.content) ?? text(args.Content);
	if (isWriteLikeTool(name) && content !== undefined) {
		const rawLines = normalizeLineEndings(content).split("\n"), preview = rawLines.slice(0, 200);
		const lines: DiffHunkLine[] = [
			{ kind: "hunk", text: `@@ new file ${filePath} (${rawLines.length} lines) @@` },
			...preview.map((line, i): DiffHunkLine => ({ kind: "add", lineNo: i + 1, text: `+ ${line}` })),
		];
		if (rawLines.length > preview.length) lines.push({ kind: "ctx", text: `  … ${rawLines.length - preview.length} more lines` });
		return { path: filePath, status: "A", source: "checkpoint", added: rawLines.length, removed: 0, lines };
	}
	return null;
}

function extractTruncatedJsonStringField(rawArgs: string, keysPattern: string): string | undefined {
	const re = new RegExp(`"(?:${keysPattern})"\\s*:\\s*"((?:\\\\.|[^"\\\\])*)"`);
	const match = re.exec(rawArgs);
	if (!match?.[1]) return undefined;
	try { return JSON.parse(`"${match[1]}"`) as string; } catch { return match[1]; }
}

function extractTruncatedJsonPath(rawArgs: string): string | undefined {
	return extractTruncatedJsonStringField(rawArgs, "path|Path");
}

function isCodemodeToolName(name: string): boolean {
	const lower = name.toLowerCase();
	return lower === "codemode" || lower.endsWith("_codemode");
}

function describeCodemodeChildTarget(name: string, rawArgs: unknown): string {
	if (rawArgs && typeof rawArgs === "object") {
		const target = describeToolTarget(name, rawArgs as Record<string, unknown>);
		return target.toLowerCase() === name.toLowerCase() ? "" : target;
	}
	if (typeof rawArgs !== "string") return "";
	const trimmed = rawArgs.trim();
	if (!trimmed || trimmed === "{}") return "";
	try {
		const parsed = JSON.parse(trimmed);
		if (parsed && typeof parsed === "object") {
			const target = describeToolTarget(name, parsed as Record<string, unknown>);
			return target.toLowerCase() === name.toLowerCase() ? "" : target;
		}
	} catch {}
	const field = extractTruncatedJsonStringField(trimmed, "path|Path|command|pattern|query|title|name|file_path");
	if (field) return field.slice(0, 256).replace(/\s+/g, " ").trim().slice(0, 72);
	const stripped = trimmed.replace(/^\{\s*/, "").replace(/\s*\}$/, "").slice(0, 256).replace(/\s+/g, " ").trim();
	return stripped.slice(0, 72);
}

export function extractCodemodeChildCalls(toolName: string, details: unknown): CodemodeChildCall[] | undefined {
	if (!isCodemodeToolName(toolName)) return undefined;
	const rawCalls = record(details).calls;
	if (!Array.isArray(rawCalls) || rawCalls.length === 0) return undefined;
	const out: CodemodeChildCall[] = [];
	for (const item of rawCalls) {
		if (!item || typeof item !== "object") continue;
		const call = item as Record<string, unknown>;
		const name = typeof call.name === "string" && call.name.trim() ? call.name.trim() : undefined;
		if (!name) continue;
		const rawStatus = typeof call.status === "string" ? call.status.toLowerCase() : "";
		const status: CodemodeChildCall["status"] =
			rawStatus === "error" || rawStatus === "failed" ? "error"
			: rawStatus === "cancelled" || rawStatus === "canceled" ? "cancelled"
			: rawStatus === "running" || rawStatus === "pending" ? "running"
			: rawStatus === "ok" || rawStatus === "done" || rawStatus === "completed" ? "ok"
			: typeof call.durationMs === "number" ? "ok" : "running";
		const durationMs = typeof call.durationMs === "number" && Number.isFinite(call.durationMs) ? Math.max(1, Math.round(call.durationMs)) : undefined;
		const errLine = typeof call.error === "string" ? firstNonEmptyLine(call.error) : undefined;
		out.push({
			id: typeof call.id === "string" ? call.id : undefined,
			name,
			target: describeCodemodeChildTarget(name, call.args),
			status,
			durationMs,
			error: errLine ? short(errLine, 60) : undefined,
		});
	}
	return out.length > 0 ? out : undefined;
}

export function buildDiffsFromToolCall(
	name: string, args: Record<string, unknown>, details?: unknown,
): FileDiffRecord[] {
	const single = buildDiffFromToolCall(name, args, details);
	if (single) return [single];
	const lower = name.toLowerCase();
	if ((lower !== "codemode" && !lower.endsWith("_codemode")) || !Array.isArray(record(details).calls)) return [];
	const out: FileDiffRecord[] = [];
	for (const raw of record(details).calls as unknown[]) {
		if (!raw || typeof raw !== "object") continue;
		const call = raw as { name?: unknown; args?: unknown; status?: unknown; details?: unknown };
		if (typeof call.name !== "string" || call.status === "error" || (!isEditLikeTool(call.name) && !isWriteLikeTool(call.name))) continue;
		let callArgs = call.args && typeof call.args === "object" ? call.args as Record<string, unknown> : undefined;
		if (!callArgs && typeof call.args === "string") {
			try {
				const parsed = JSON.parse(call.args);
				if (parsed && typeof parsed === "object") callArgs = parsed as Record<string, unknown>;
			} catch {}
		}
		const diff = callArgs && buildDiffFromToolCall(call.name, callArgs, call.details);
		if (diff) out.push(diff);
		else if (typeof call.args === "string") {
			const path = extractTruncatedJsonPath(call.args);
			if (path) out.push({ path, status: isWriteLikeTool(call.name) ? "A" : "M", source: "checkpoint", added: 0, removed: 0, lines: [] });
		}
	}
	return out;
}

const PI_NUMBERED_DIFF_LINE_RE = /^([+\- ]) *(\d+)(?: (.*))?$/;
const PI_DIFF_ELLIPSIS_RE = /^ +\.\.\.$/;

function isPiNumberedDiff(rawLines: readonly string[]): boolean {
	let matched = 0;
	for (const raw of rawLines) {
		if (!raw || PI_DIFF_ELLIPSIS_RE.test(raw)) continue;
		if (raw.startsWith("@@ ")) return false;
		if (PI_NUMBERED_DIFF_LINE_RE.test(raw)) matched++;
		else return false;
	}
	return matched > 0;
}

export function parseUnifiedDiff(path: string, diffText: string): FileDiffRecord {
	const lines: DiffHunkLine[] = [], rawLines = normalizeLineEndings(diffText).split("\n");
	let added = 0, removed = 0, oldLineNo: number | undefined, newLineNo: number | undefined, truncated = 0;
	const push = (entry: DiffHunkLine) => { if (lines.length < MAX_DIFF_LINES_PER_EDIT) lines.push(entry); else truncated++; };
	if (isPiNumberedDiff(rawLines)) {
		for (const raw of rawLines) {
			if (!raw) continue;
			if (PI_DIFF_ELLIPSIS_RE.test(raw)) { push({ kind: "hunk", text: "···" }); continue; }
			const match = raw.match(PI_NUMBERED_DIFF_LINE_RE);
			if (!match) continue;
			const sign = match[1]!, lineNo = Number.parseInt(match[2]!, 10), code = match[3] ?? "";
			if (sign === "+") { added++; push({ kind: "add", lineNo, text: `+${code}` }); }
			else if (sign === "-") { removed++; push({ kind: "del", lineNo, text: `-${code}` }); }
			else push({ kind: "ctx", lineNo, text: ` ${code}` });
		}
	} else for (const raw of rawLines) {
		if (raw.startsWith("\\") && raw.includes("No newline at end of file")) continue;
		if (raw.startsWith("@@")) {
			const match = raw.match(/^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/);
			if (match) { oldLineNo = Number.parseInt(match[1]!, 10); newLineNo = Number.parseInt(match[2]!, 10); }
			else {
				const plus = raw.match(/\+(\d+)/);
				if (plus) oldLineNo = newLineNo = Number.parseInt(plus[1]!, 10);
			}
			push({ kind: "hunk", text: raw });
		} else if (raw.startsWith("+") && !raw.startsWith("+++")) {
			added++; push({ kind: "add", lineNo: newLineNo !== undefined ? newLineNo++ : undefined, text: raw });
		} else if (raw.startsWith("-") && !raw.startsWith("---")) {
			removed++; push({ kind: "del", lineNo: oldLineNo !== undefined ? oldLineNo++ : undefined, text: raw });
		} else if (raw.trim() && !raw.startsWith("---") && !raw.startsWith("+++")) {
			const lineNo = newLineNo !== undefined ? newLineNo++ : undefined;
			if (oldLineNo !== undefined) oldLineNo++;
			push({ kind: "ctx", lineNo, text: raw });
		}
	}
	if (truncated) lines.push({ kind: "ctx", text: `  … ${truncated} more diff lines` });
	return { path, added, removed, lines };
}

function mergeDiff(diffs: FileDiffRecord[], incoming: FileDiffRecord): void {
	const existing = diffs.find((d) => d.path === incoming.path);
	if (!existing) { diffs.push(incoming); return; }
	existing.added += incoming.added;
	existing.removed += incoming.removed;
	existing.lines.push(...incoming.lines);
}

export function formatDurationCompact(ms: number | undefined): string {
	if (ms === undefined || !Number.isFinite(ms) || ms < 0) return "";
	if (ms < 1000) return `${Math.round(ms)}ms`;
	const seconds = ms / 1000;
	return seconds < 60 ? `${seconds.toFixed(1)}s` : `${Math.floor(seconds / 60)}m ${Math.round(seconds % 60)}s`;
}

export function formatUserBashSummary(
	bash: Pick<UserBashRecord, "status" | "exitCode" | "cancelled" | "durationMs">,
): string {
	if (bash.status === "running") return "running…";
	const duration = formatDurationCompact(bash.durationMs), suffix = duration ? ` · ${duration}` : "";
	if (bash.status === "cancelled" || bash.cancelled) return `cancelled${suffix}`;
	if (bash.status === "error") return `${bash.exitCode !== undefined ? `exit ${bash.exitCode}` : "failed"}${suffix}`;
	return `exit ${bash.exitCode ?? 0}${suffix}`;
}

const AGENT_PING_CUSTOM_TYPES = new Set([
	"subagent_result", "subagent_ping", "entwurf-complete", "entwurf-message",
]);

export function isAgentPingMessage(raw: Record<string, unknown>): boolean {
	if (!raw || typeof raw !== "object") return false;
	if (raw.display === false) return false;
	const customType = text(raw.customType);
	if (customType && AGENT_PING_CUSTOM_TYPES.has(customType)) return true;
	const body = extractPlainMessageText(raw.content);
	return body.includes("<subagent_report ");
}

export function parseAgentPingMeta(raw: Record<string, unknown>): { title: string; promptText: string; ping: AgentPingRecord } | null {
	if (!isAgentPingMessage(raw)) return null;
	const customType = text(raw.customType);
	const details = record(raw.details);
	const wt = record(details.worktree);
	const rawBody = extractPlainMessageText(raw.content) || text(details.resultContent) || "";
	const reportMatch = rawBody.match(/<subagent_report\s+from="([^"]+)"(?:\s+kind="([^"]+)")?/i);
	const name =
		text(details.name)?.trim() ||
		text(details.agent)?.trim() ||
		text(details.from)?.trim() ||
		text(details.sender)?.trim() ||
		reportMatch?.[1]?.trim() ||
		(customType?.startsWith("entwurf") ? "sibling" : "subagent");
	const isSibling = Boolean(customType?.startsWith("entwurf")) || text(details.kind) === "sibling";
	const kind: AgentPingRecord["kind"] = isSibling ? "sibling" : "subagent";
	const errText = text(details.error) ?? "";
	const exitCode = typeof details.exitCode === "number" ? details.exitCode : undefined;
	const status: AgentPingRecord["status"] =
		customType === "subagent_ping" || reportMatch?.[2] === "help-request"
			? "ping"
			: errText === "cancelled" || /was cancelled/i.test(rawBody)
				? "cancelled"
				: errText || (exitCode !== undefined && exitCode !== 0)
					? "error"
					: "done";
	const sessionPath = text(details.sessionFile)?.trim() || undefined;
	const worktreePath = text(details.worktreePath)?.trim() || text(wt.path)?.trim() || undefined;
	const worktreeBranch = text(details.worktreeBranch)?.trim() || text(wt.branch)?.trim() || undefined;
	const suffix = status === "ping" ? "ping" : status === "cancelled" ? "cancelled" : status === "error" ? "failed" : "done";
	const title = short(`${kind}: ${name} · ${suffix}`, 52);
	return {
		title,
		promptText: rawBody || title,
		ping: { name, kind, status, sessionPath, worktreePath, worktreeBranch, customType },
	};
}

export function extractDiffsFromChildSessionFile(sessionPath: string | undefined, cwd?: string): FileDiffRecord[] {
	if (!sessionPath) return [];
	const raw = readTextFile(sessionPath);
	if (!raw) return [];
	const entries: Record<string, unknown>[] = [];
	for (const line of raw.split(/\r?\n/)) {
		if (!line.trim()) continue;
		try {
			const parsed = JSON.parse(line);
			if (parsed && typeof parsed === "object") entries.push(parsed as Record<string, unknown>);
		} catch {}
	}
	if (entries.length === 0) return [];
	const childStore = new CheckpointStore();
	childStore.loadFromSessionEntries(entries);
	return childStore.getSessionDiffs(cwd);
}

let nextRevision = 1;

function newCheckpoint(index: number, title: string, createdAt: number, prompt = ""): Checkpoint {
	return {
		id: formatCheckpointId(index), index, title, explicitTitle: false, pinned: false,
		streaming: false, createdAt, userPrompt: prompt, assistantText: "", thinkingText: "",
		tools: [], diffs: [], timeline: [], version: ++nextRevision,
	};
}

function newTool(id: string, name: string, target: string, startedAt: number): ToolCallRecord {
	return { id, name, target, status: "running", summary: "running…", output: "", startedAt, expanded: false, version: ++nextRevision };
}

function appendJoined(current: string, addition: string): string {
	return current ? `${current}\n\n${addition}` : addition;
}

export class CheckpointStore {
	private checkpoints: Checkpoint[] = [];
	private checkpointsById = new Map<string, Checkpoint>();
	private activeTurn: Checkpoint | null = null;
	private activeUserBash: { ckpt: Checkpoint; toolId: string; startedAt: number } | null = null;
	private userBashSeq = 0;
	private committedAssistantText = "";
	private committedThinkingText = "";
	private streamingAssistantText = "";
	private streamingThinkingText = "";
	private liveThinkingEntry: Extract<RawTimelineEntry, { kind: "thinking" }> | null = null;
	private liveAssistantEntry: Extract<RawTimelineEntry, { kind: "assistant" }> | null = null;
	private readonly cacheTracker = new PromptCacheTracker();
	private lastCacheTurnResult: CacheTurnResult | undefined;
	private toolArgsById = new Map<string, ToolArgs>();
	private nestedChildStartedAt = new Map<string, number>();
	private recordedNestedDiffIds = new Set<string>();
	private revision = 0;

	private touch(ckpt?: Checkpoint, tool?: ToolCallRecord): void {
		const rev = ++nextRevision;
		if (tool) tool.version = rev;
		if (ckpt) ckpt.version = rev;
		this.revision = rev;
	}

	getRevision(): number { return this.revision; }

	private ensureTimeline(ckpt: Checkpoint): RawTimelineEntry[] {
		return ckpt.timeline ??= [];
	}

	private appendTimelineTool(ckpt: Checkpoint, toolId: string): void {
		const timeline = this.ensureTimeline(ckpt);
		if (!timeline.some((e) => e.kind === "tool" && e.toolId === toolId)) timeline.push({ kind: "tool", toolId });
	}

	private pushCheckpoint(ckpt: Checkpoint): void {
		this.checkpoints.push(ckpt);
		this.checkpointsById.set(ckpt.id, ckpt);
		this.touch(ckpt);
	}

	private clearLive(): void {
		this.streamingAssistantText = this.streamingThinkingText = "";
		this.liveThinkingEntry = this.liveAssistantEntry = null;
	}

	private resetTurnText(): void {
		this.committedAssistantText = this.committedThinkingText = "";
		this.nestedChildStartedAt.clear();
		this.recordedNestedDiffIds.clear();
		this.clearLive();
	}

	private resolveParentTool(ckpt: Checkpoint, toolCallId: string, parentToolCallId?: string): ToolCallRecord | undefined {
		if (parentToolCallId) {
			let probe = parentToolCallId;
			while (probe) {
				const hit = ckpt.tools.find((t) => t.id === probe);
				if (hit) return hit;
				const slash = probe.lastIndexOf("/");
				probe = slash > 0 ? probe.slice(0, slash) : "";
			}
		}
		const slash = toolCallId.lastIndexOf("/");
		if (slash > 0) {
			let probe = toolCallId.slice(0, slash);
			while (probe) {
				const hit = ckpt.tools.find((t) => t.id === probe && isCodemodeToolName(t.name));
				if (hit) return hit;
				const nextSlash = probe.lastIndexOf("/");
				probe = nextSlash > 0 ? probe.slice(0, nextSlash) : "";
			}
		}
		return undefined;
	}

	private pruneTopLevelChildren(ckpt: Checkpoint, parentId: string, children: readonly CodemodeChildCall[]): void {
		const childIds = new Set<string>();
		for (const c of children) if (c.id) childIds.add(c.id);
		const prefix = `${parentId}/`;
		const isDup = (id: string) => id !== parentId && (childIds.has(id) || id.startsWith(prefix));
		if (ckpt.tools.some((t) => isDup(t.id))) {
			ckpt.tools = ckpt.tools.filter((t) => !isDup(t.id));
		}
		if (ckpt.timeline?.some((e) => e.kind === "tool" && isDup(e.toolId))) {
			ckpt.timeline = ckpt.timeline.filter((e) => !(e.kind === "tool" && isDup(e.toolId)));
		}
	}

	private upsertNestedChild(parent: ToolCallRecord, child: CodemodeChildCall): void {
		const list = parent.children ? [...parent.children] : [];
		const idx = child.id ? list.findIndex((c) => c.id === child.id) : -1;
		if (idx >= 0) list[idx] = { ...list[idx]!, ...child };
		else list.push(child);
		parent.children = list;
	}

	getAll(): Checkpoint[] { return this.checkpoints; }

	getFiltered(filter: CheckpointFilter): Checkpoint[] {
		if (filter === "forks") return [];
		return this.checkpoints.filter((c) => (filter !== "code" || c.diffs.length > 0) && (filter !== "pinned" || c.pinned));
	}

	getById(id: string | undefined): Checkpoint | undefined { return id ? this.checkpointsById.get(id) : undefined; }
	getLatest(): Checkpoint | undefined { return this.checkpoints.at(-1); }
	getTotalCostUsd(): number { return this.checkpoints.reduce((sum, c) => sum + (c.costUsd || 0), 0); }
	getCacheSummary(): PromptCacheSummary { return this.cacheTracker.getSummary(); }
	getLastCacheTurnResult(): CacheTurnResult | undefined { return this.lastCacheTurnResult; }
	recordPrefixMutation(reason: string): void { this.cacheTracker.recordPrefixMutation(reason); this.touch(); }
	recordCompaction(): void { this.cacheTracker.recordCompaction(); this.touch(); }

	collectSessionDiffPaths(cwd: string | undefined, target: Set<string>): void {
		for (const c of this.checkpoints) for (const d of c.diffs) target.add(normalizeDiffPath(d.path, cwd));
	}

	getTotalDiffStats(): { added: number; removed: number; files: number } {
		let added = 0, removed = 0;
		const files = new Set<string>();
		for (const c of this.checkpoints) for (const d of c.diffs) {
			added += d.added; removed += d.removed; files.add(normalizeDiffPath(d.path));
		}
		return { added, removed, files: files.size };
	}

	getSessionDiffs(cwd?: string): FileDiffRecord[] {
		const byPath = new Map<string, FileDiffRecord>(), ordered: FileDiffRecord[] = [];
		for (const c of this.checkpoints) for (const d of c.diffs) {
			const path = normalizeDiffPath(d.path, cwd), existing = byPath.get(path);
			if (existing) {
				existing.added += d.added; existing.removed += d.removed; existing.checkpointId = c.id;
				existing.lines.push(...d.lines);
			} else {
				const clone = { ...d, path, status: d.status ?? "M", source: "checkpoint" as const, checkpointId: c.id, lines: [...d.lines] };
				byPath.set(path, clone); ordered.push(clone);
			}
		}
		return ordered;
	}

	togglePin(id: string): boolean | undefined {
		const ckpt = this.getById(id);
		if (!ckpt) return undefined;
		ckpt.pinned = !ckpt.pinned;
		this.touch(ckpt);
		return ckpt.pinned;
	}

	toggleToolExpanded(checkpointId: string, toolIndex: number): boolean {
		const ckpt = this.getById(checkpointId);
		const tool = ckpt?.tools[toolIndex];
		if (!ckpt || !tool) return false;
		tool.expanded = !tool.expanded;
		this.touch(ckpt, tool);
		return true;
	}

	private addUsage(ckpt: Checkpoint, usage: Partial<PromptCacheUsage>, meta: CacheMeta): void {
		if (typeof usage.totalTokens === "number") ckpt.tokensUsed = (ckpt.tokensUsed ?? 0) + usage.totalTokens;
		if (typeof usage.cost?.total === "number") ckpt.costUsd = (ckpt.costUsd ?? 0) + usage.cost.total;
		const result = this.cacheTracker.recordTurn({ usage, timestamp: meta.timestamp, model: meta.model,
			thinkingLevel: meta.thinkingLevel, checkpointId: ckpt.id });
		if (!result.recorded) return;
		const amounts = {
			inputTokens: result.input, outputTokens: result.output, cacheReadTokens: result.cacheRead,
			cacheWriteTokens: result.cacheWrite, cacheSavingsUsd: result.savingsUsd > 0 ? result.savingsUsd : 0,
		};
		for (const [key, amount] of Object.entries(amounts)) if (amount) {
			const field = key as keyof typeof amounts;
			(ckpt[field] as number | undefined) = (ckpt[field] as number | undefined ?? 0) + amount;
		}
		if (result.isMiss && result.breakEvent) {
			ckpt.cacheMiss = true;
			ckpt.cacheBreakReason = result.breakEvent.reason;
			ckpt.cacheBreakDetail = result.breakEvent.detail;
		}
		this.lastCacheTurnResult = result;
	}

	private addDiffs(ckpt: Checkpoint, saved: ToolArgs, details: unknown, rec?: ToolCallRecord, live = false): void {
		const diffs = buildDiffsFromToolCall(saved.name, saved.args, details);
		let added = 0, removed = 0;
		for (const diff of diffs) { mergeDiff(ckpt.diffs, diff); added += diff.added; removed += diff.removed; }
		if (rec && (added || removed)) rec.summary = `+${added} -${removed}${live ? ` · ${rec.durationMs ?? 1}ms` : ""}`;
	}

	private finishTool(rec: ToolCallRecord, saved: ToolArgs | undefined, msg: Record<string, unknown>, output: string): void {
		const isError = msg.isError === true;
		if (saved && isAskUserQuestionTool(saved.name)) {
			const result = formatAskUserResult(saved.args, msg.details, output, isError);
			rec.status = isError ? "error" : result.cancelled ? "cancelled" : "ok";
			rec.output = result.output; rec.summary = result.summary;
			return;
		}
		rec.status = isError ? "error" : "ok";
		rec.output = output;
		const children = extractCodemodeChildCalls(saved?.name ?? rec.name, msg.details);
		if (children) rec.children = children;
		rec.summary = short(firstNonEmptyLine(output) ?? "done", 40);
	}

	loadFromSessionEntries(entries: readonly Record<string, unknown>[]): void {
		this.checkpoints = [];
		this.checkpointsById.clear();
		this.activeTurn = this.activeUserBash = null;
		this.toolArgsById.clear();
		this.cacheTracker.reset();
		this.lastCacheTurnResult = undefined;
		this.resetTurnText();
		const pendingPins = new Map<string, boolean>(), explicit: SessionCheckpointEntry[] = [];
		const persistedDiffs = new Map<string, FileDiffRecord[]>();
		const toolById = new Map<string, { ckpt: Checkpoint; record: ToolCallRecord }>();
		let current: Checkpoint | null = null, activeModel: string | undefined, activeThinking: string | undefined;
		const ensureCurrent = (createdAt: number, prompt = "", entryId?: string): Checkpoint => {
			if (current) { if (entryId) current.tailEntryId = entryId; return current; }
			const index = this.checkpoints.length + 1;
			current = newCheckpoint(index, prompt ? summarizePromptTitle(prompt) : `Turn ${index}`, createdAt, prompt);
			current.firstEntryId = current.tailEntryId = entryId;
			this.pushCheckpoint(current);
			return current;
		};
		for (const raw of entries) {
			if (raw.type === "compaction") { this.cacheTracker.recordCompaction(); continue; }
			if (raw.type === "model_change") { if (text(raw.modelId)) activeModel = raw.modelId as string; continue; }
			if (raw.type === "thinking_level_change") { if (text(raw.thinkingLevel)) activeThinking = raw.thinkingLevel as string; continue; }
			const entryId = text(raw.id), type = raw.type;
			const ts = typeof raw.timestamp === "string" ? Date.parse(raw.timestamp) || Date.now() :
				typeof raw.timestamp === "number" ? raw.timestamp : Date.now();
			if (type === "message" && raw.message && typeof raw.message === "object") {
				const msg = raw.message as Record<string, unknown>, role = msg.role, parsed = extractTextFromContent(msg.content);
				if (role === "user") {
					current = null;
					current = ensureCurrent(ts, parsed.text, entryId);
				} else if (role === "bashExecution") {
					current = null;
					const command = text(msg.command) ?? "", excluded = msg.excludeFromContext === true;
					current = ensureCurrent(ts, `${excluded ? "!!" : "!"}${command}`, entryId);
					const ckpt = current;
					const exitCode = typeof msg.exitCode === "number" ? msg.exitCode : undefined, cancelled = msg.cancelled === true;
					const bash: UserBashRecord = {
						command, excludeFromContext: excluded, status: cancelled ? "cancelled" : exitCode !== undefined && exitCode !== 0 ? "error" : "ok",
						output: text(msg.output) ?? "", exitCode, cancelled, truncated: msg.truncated === true,
						fullOutputPath: text(msg.fullOutputPath), fullOutputError: text(msg.fullOutputError),
					};
					const toolId = `user-bash-${entryId ?? ckpt.index}`;
					ckpt.userBash = bash;
					ckpt.tools.push({ ...newTool(toolId, excluded ? "!!bash" : "!bash", command, ts), status: bash.status,
						summary: formatUserBashSummary(bash), output: bash.output, expanded: true, args: { command, excludeFromContext: excluded } });
					this.appendTimelineTool(ckpt, toolId);
					current = null;
				} else if (role === "assistant") {
					const ckpt = ensureCurrent(ts, "", entryId), timeline = this.ensureTimeline(ckpt);
					if (parsed.thinking) { ckpt.thinkingText = appendJoined(ckpt.thinkingText, parsed.thinking); timeline.push({ kind: "thinking", text: parsed.thinking }); }
					if (parsed.text) { ckpt.assistantText = appendJoined(ckpt.assistantText, parsed.text); timeline.push({ kind: "assistant", text: parsed.text }); }
					if ((msg.stopReason === "error" || msg.stopReason === "aborted") && text(msg.errorMessage)?.trim()) {
						const aborted = msg.stopReason === "aborted", error = msg.errorMessage as string;
						ckpt.assistantText = appendJoined(ckpt.assistantText, aborted ? `_${error}_` : `**Error:** ${error}`);
						timeline.push({ kind: "error", text: error, aborted });
					}
					if (msg.usage && typeof msg.usage === "object") {
						const model = text(msg.model) || activeModel;
						if (model) activeModel = model;
						const stamp = typeof msg.timestamp === "number" ? msg.timestamp : typeof raw.timestamp === "string" ? Date.parse(raw.timestamp) : undefined;
						this.addUsage(ckpt, msg.usage as Partial<PromptCacheUsage>, {
							model, thinkingLevel: activeThinking, timestamp: Number.isFinite(stamp) ? stamp : undefined,
						});
					}
					for (const tc of parsed.toolCalls) {
						if (tc.name === "checkpoint") {
							if (text(tc.arguments.title)?.trim()) { ckpt.title = (tc.arguments.title as string).trim(); ckpt.explicitTitle = true; }
							if (text(tc.arguments.summary)?.trim()) ckpt.summary = (tc.arguments.summary as string).trim();
							if (tc.arguments.pin === true) ckpt.pinned = true;
							continue;
						}
						this.toolArgsById.set(tc.id, { name: tc.name, args: tc.arguments });
						const rec = { ...newTool(tc.id, tc.name, describeToolTarget(tc.name, tc.arguments), ts), status: "ok" as const,
							summary: "done", args: tc.arguments };
						ckpt.tools.push(rec); this.appendTimelineTool(ckpt, tc.id); toolById.set(tc.id, { ckpt, record: rec });
					}
				} else if (role === "toolResult") {
					if (current && entryId) current.tailEntryId = entryId;
					const id = text(msg.toolCallId) ?? "", bound = toolById.get(id);
					if (bound) {
						const saved = this.toolArgsById.get(id);
						this.finishTool(bound.record, saved, msg, parsed.text);
						if (saved && !isAskUserQuestionTool(saved.name)) this.addDiffs(bound.ckpt, saved, msg.details, bound.record);
					}
				}
			} else if (type === "custom_message" && isAgentPingMessage(raw)) {
				const pingMeta = parseAgentPingMeta(raw);
				if (pingMeta) {
					current = null;
					const index = this.checkpoints.length + 1;
					current = newCheckpoint(index, pingMeta.title, ts, pingMeta.promptText);
					current.agentPing = pingMeta.ping;
					current.firstEntryId = current.tailEntryId = entryId;
					this.pushCheckpoint(current);
				}
			} else if (type === "custom" && typeof raw.customType === "string" && raw.data && typeof raw.data === "object") {
				if (raw.customType === CHECKPOINT_ENTRY_TYPE) explicit.push(raw.data as SessionCheckpointEntry);
				else if (raw.customType === PIN_ENTRY_TYPE) {
					const data = raw.data as SessionPinEntry;
					if (typeof data.id === "string" && typeof data.pinned === "boolean") pendingPins.set(data.id, data.pinned);
				} else if (raw.customType === CHECKPOINT_DIFF_ENTRY_TYPE) {
					const data = raw.data as SessionCheckpointDiffEntry;
					if (typeof data.checkpointId === "string" && Array.isArray(data.diffs)) persistedDiffs.set(data.checkpointId, data.diffs);
				}
			}
		}
		for (const item of explicit) {
			const ckpt = this.getById(item.id);
			if (!ckpt) continue;
			ckpt.title = item.title; ckpt.summary = item.summary ?? ckpt.summary; ckpt.explicitTitle = true;
			if (item.pinned !== undefined) ckpt.pinned = item.pinned;
		}
		for (const [id, pinned] of pendingPins) { const ckpt = this.getById(id); if (ckpt) ckpt.pinned = pinned; }
		for (const [id, diffs] of persistedDiffs) this.applyTurnDiffs(id, diffs);
		for (const ckpt of this.checkpoints) {
			for (const tool of ckpt.tools) tool.version = ++nextRevision;
			ckpt.version = ++nextRevision;
		}
		this.touch();
	}

	applyTurnDiffs(checkpointId: string, turnDiffs: readonly FileDiffRecord[], cwd?: string): boolean {
		const ckpt = this.getById(checkpointId);
		if (!ckpt || !turnDiffs.length) return false;
		const byPath = new Map<string, FileDiffRecord>();
		for (const d of turnDiffs) if (d && typeof d.path === "string" && d.path.trim()) {
			const path = normalizeDiffPath(d.path, cwd);
			byPath.set(path, { ...d, path, source: "checkpoint", checkpointId: ckpt.id, lines: Array.isArray(d.lines) ? d.lines : [] });
		}
		if (!byPath.size) return false;
		for (const existing of ckpt.diffs) {
			const path = normalizeDiffPath(existing.path, cwd);
			if (!byPath.has(path) && existing.lines.length) byPath.set(path, { ...existing, path, checkpointId: ckpt.id });
		}
		ckpt.diffs = [...byPath.values()];
		this.touch(ckpt);
		return true;
	}

	onUserPrompt(prompt: string): Checkpoint {
		if (this.activeTurn) { this.activeTurn.streaming = false; this.activeTurn.livePhase = undefined; this.touch(this.activeTurn); }
		this.resetTurnText();
		const ckpt = newCheckpoint(this.checkpoints.length + 1, summarizePromptTitle(prompt), Date.now(), prompt);
		ckpt.streaming = true; ckpt.livePhase = "thinking";
		this.pushCheckpoint(ckpt);
		return this.activeTurn = ckpt;
	}

	onAgentPing(meta: { title: string; promptText: string; ping: AgentPingRecord; createdAt?: number }): Checkpoint {
		if (this.activeTurn) { this.activeTurn.streaming = false; this.activeTurn.livePhase = undefined; this.touch(this.activeTurn); }
		this.resetTurnText();
		const ckpt = newCheckpoint(this.checkpoints.length + 1, meta.title, meta.createdAt ?? Date.now(), meta.promptText);
		ckpt.agentPing = meta.ping;
		ckpt.streaming = true; ckpt.livePhase = "thinking";
		this.pushCheckpoint(ckpt);
		return this.activeTurn = ckpt;
	}

	private commitStream(kind: "assistant" | "thinking"): void {
		const streaming = kind === "assistant" ? this.streamingAssistantText : this.streamingThinkingText;
		if (!streaming) return;
		if (kind === "assistant") {
			this.committedAssistantText = joinParagraphs(this.committedAssistantText, streaming);
			this.streamingAssistantText = "";
		} else {
			this.committedThinkingText = joinParagraphs(this.committedThinkingText, streaming);
			this.streamingThinkingText = "";
		}
	}

	onAssistantStart(content?: unknown): Checkpoint {
		const ckpt = this.ensureActiveTurn();
		ckpt.streaming = true;
		this.commitStream("assistant"); this.commitStream("thinking");
		this.liveThinkingEntry = this.liveAssistantEntry = null;
		ckpt.livePhase = "thinking";
		if (content === undefined) {
			this.touch(ckpt);
			return ckpt;
		}
		return this.onAssistantUpdate(content);
	}

	private updateLiveEntry(ckpt: Checkpoint, kind: "assistant" | "thinking", value: string): void {
		if (!value) return;
		const current = kind === "assistant" ? this.liveAssistantEntry : this.liveThinkingEntry;
		if (current) { current.text = value; return; }
		if (kind === "assistant") {
			const entry = { kind, text: value } as const;
			this.ensureTimeline(ckpt).push(entry);
			this.liveAssistantEntry = entry;
		} else {
			const entry = { kind, text: value } as const;
			this.ensureTimeline(ckpt).push(entry);
			this.liveThinkingEntry = entry;
		}
	}

	onAssistantUpdate(content: unknown, event?: Record<string, unknown>): Checkpoint {
		const ckpt = this.ensureActiveTurn(), parsed = extractTextFromContent(content);
		ckpt.streaming = true;
		const type = text(event?.type), delta = text(event?.delta);
		if (parsed.text) this.streamingAssistantText = parsed.text;
		else if (type === "text_delta" && delta) this.streamingAssistantText += delta;
		if (parsed.thinking) this.streamingThinkingText = parsed.thinking;
		else if (type === "thinking_delta" && delta) this.streamingThinkingText += delta;
		this.updateLiveEntry(ckpt, "thinking", this.streamingThinkingText);
		this.updateLiveEntry(ckpt, "assistant", this.streamingAssistantText);
		if (type === "text_delta" || type === "text_start" || parsed.text) ckpt.livePhase = "text";
		else if (type === "thinking_delta" || type === "thinking_start" || parsed.thinking) ckpt.livePhase = "thinking";
		if (parsed.toolCalls.length) {
			ckpt.livePhase = "tool";
			for (const tc of parsed.toolCalls) {
				if (tc.name === "checkpoint") continue;
				const target = describeToolTarget(tc.name, tc.arguments), existing = ckpt.tools.find((t) => t.id === tc.id);
				if (!existing) ckpt.tools.push({ ...newTool(tc.id, tc.name, target, Date.now()), summary: "preparing…" });
				else if (existing.status === "running" && target && target !== tc.name && existing.target !== target) {
					existing.target = target;
					existing.version = ++nextRevision;
				}
				this.appendTimelineTool(ckpt, tc.id);
			}
		} else if (type === "toolcall_start" || type === "toolcall_delta") ckpt.livePhase = "tool";
		ckpt.assistantText = joinParagraphs(this.committedAssistantText, this.streamingAssistantText);
		ckpt.thinkingText = joinParagraphs(this.committedThinkingText, this.streamingThinkingText);
		this.touch(ckpt);
		return ckpt;
	}

	onAssistantEnd(
		content: unknown, usage?: Partial<PromptCacheUsage> & { totalTokens?: number; cost?: { total?: number } },
		meta?: CacheMeta & { stopReason?: string; errorMessage?: string },
	): Checkpoint {
		const ckpt = this.ensureActiveTurn(), parsed = extractTextFromContent(content);
		const finalText = parsed.text || this.streamingAssistantText, finalThinking = parsed.thinking || this.streamingThinkingText;
		if (finalThinking) {
			this.committedThinkingText = joinParagraphs(this.committedThinkingText, finalThinking);
			this.updateLiveEntry(ckpt, "thinking", finalThinking);
		}
		if (finalText) {
			this.committedAssistantText = joinParagraphs(this.committedAssistantText, finalText);
			this.updateLiveEntry(ckpt, "assistant", finalText);
		}
		if ((meta?.stopReason === "error" || meta?.stopReason === "aborted") && meta.errorMessage) {
			const aborted = meta.stopReason === "aborted";
			this.committedAssistantText = joinParagraphs(this.committedAssistantText, aborted ? `_${meta.errorMessage}_` : `**Error:** ${meta.errorMessage}`);
			this.ensureTimeline(ckpt).push({ kind: "error", text: meta.errorMessage, aborted });
		}
		this.clearLive();
		ckpt.assistantText = this.committedAssistantText;
		ckpt.thinkingText = this.committedThinkingText;
		if (usage) this.addUsage(ckpt, usage, meta ?? {});
		this.touch(ckpt);
		return ckpt;
	}

	onToolStart(toolCallId: string, toolName: string, args: Record<string, unknown>, parentToolCallId?: string): Checkpoint {
		const ckpt = this.ensureActiveTurn();
		if (toolName === "checkpoint") return ckpt;
		const asking = isAskUserQuestionTool(toolName);
		ckpt.streaming = true; ckpt.livePhase = asking ? "waiting_user" : "tool";
		this.toolArgsById.set(toolCallId, { name: toolName, args });
		const parentRec = this.resolveParentTool(ckpt, toolCallId, parentToolCallId);
		if (parentRec || parentToolCallId) {
			this.nestedChildStartedAt.set(toolCallId, Date.now());
			if (parentRec) {
				this.upsertNestedChild(parentRec, { id: toolCallId, name: toolName, target: describeCodemodeChildTarget(toolName, args), status: "running" });
				if (!parentRec.output && parentRec.children?.length) {
					parentRec.summary = `${parentRec.children.length} ${parentRec.children.length === 1 ? "call" : "calls"}…`;
				}
				this.touch(ckpt, parentRec);
			}
			return ckpt;
		}
		const target = describeToolTarget(toolName, args);
		let rec = ckpt.tools.find((t) => t.id === toolCallId);
		if (!rec) {
			rec = { ...newTool(toolCallId, toolName, target, Date.now()), summary: asking ? "awaiting answer…" : "running…", args };
			ckpt.tools.push(rec);
		} else {
			Object.assign(rec, { target, status: "running", summary: asking ? "awaiting answer…" : "running…", args });
		}
		this.appendTimelineTool(ckpt, toolCallId);
		this.liveThinkingEntry = this.liveAssistantEntry = null;
		this.touch(ckpt, rec);
		return ckpt;
	}

	onAskUserPrompt(toolCallId: string, target: string): void {
		const ckpt = this.activeTurn;
		if (!ckpt) return;
		ckpt.livePhase = "waiting_user";
		const rec = ckpt.tools.find((t) => t.id === toolCallId);
		if (rec) {
			if (target && target !== "questionnaire") rec.target = target;
			if (rec.status === "running") rec.summary = "awaiting answer…";
		}
		this.touch(ckpt, rec);
	}

	onToolUpdate(toolCallId: string, toolName: string, partialResult: unknown, parentToolCallId?: string): Checkpoint {
		const ckpt = this.ensureActiveTurn();
		if (toolName === "checkpoint") return ckpt;
		if (parentToolCallId || this.resolveParentTool(ckpt, toolCallId, parentToolCallId)) return ckpt;
		const rec = ckpt.tools.find((t) => t.id === toolCallId), partial = record(partialResult), parsed = extractTextFromContent(partial.content);
		const children = extractCodemodeChildCalls(toolName, partial.details);
		if (rec && (parsed.text || children)) {
			if (parsed.text) {
				rec.output = parsed.text;
				rec.summary = `… ${short(lastNonEmptyLine(parsed.text) ?? "running…", 36)}`;
			}
			if (children) {
				rec.children = children;
				this.pruneTopLevelChildren(ckpt, rec.id, children);
				if (!parsed.text) rec.summary = `${children.length} ${children.length === 1 ? "call" : "calls"}…`;
			}
			this.touch(ckpt, rec);
		}
		return ckpt;
	}

	onToolEnd(toolCallId: string, toolName: string, result: unknown, isError: boolean, parentToolCallId?: string): Checkpoint {
		const ckpt = this.ensureActiveTurn();
		if (toolName === "checkpoint") return ckpt;
		const res = record(result), parsed = extractTextFromContent(res.content);
		const saved = this.toolArgsById.get(toolCallId);
		const parentRec = this.resolveParentTool(ckpt, toolCallId, parentToolCallId);
		if (parentRec || parentToolCallId) {
			const startedAt = this.nestedChildStartedAt.get(toolCallId);
			this.nestedChildStartedAt.delete(toolCallId);
			if (isAskUserQuestionTool(toolName) && ckpt.livePhase === "waiting_user") ckpt.livePhase = "tool";
			if (parentRec) {
				const errLine = isError ? firstNonEmptyLine(parsed.text) : undefined;
				this.upsertNestedChild(parentRec, {
					id: toolCallId,
					name: toolName,
					target: describeCodemodeChildTarget(toolName, saved?.args),
					status: isError ? "error" : "ok",
					durationMs: startedAt !== undefined ? Math.max(1, Date.now() - startedAt) : undefined,
					error: errLine ? short(errLine, 60) : undefined,
				});
				if (saved && !isError && !isAskUserQuestionTool(toolName) && (isEditLikeTool(saved.name) || isWriteLikeTool(saved.name))) {
					this.addDiffs(ckpt, saved, res.details, undefined, true);
					this.recordedNestedDiffIds.add(toolCallId);
				}
				this.touch(ckpt, parentRec);
			}
			return ckpt;
		}
		const rec = ckpt.tools.find((t) => t.id === toolCallId);
		if (rec) {
			rec.durationMs = Math.max(1, Date.now() - rec.startedAt);
			if (isAskUserQuestionTool(toolName)) {
				const formatted = formatAskUserResult(saved?.args, res.details, parsed.text, isError);
				rec.status = isError ? "error" : formatted.cancelled ? "cancelled" : "ok";
				rec.output = formatted.output; rec.summary = formatted.summary;
				if (ckpt.livePhase === "waiting_user") ckpt.livePhase = "tool";
			} else {
				rec.status = isError ? "error" : "ok"; rec.output = parsed.text;
				const children = extractCodemodeChildCalls(toolName, res.details);
				if (children) {
					rec.children = children;
					this.pruneTopLevelChildren(ckpt, rec.id, children);
				}
				rec.summary = `${short(firstNonEmptyLine(parsed.text) ?? "done", 36)} · ${rec.durationMs}ms`;
			}
		}
		if (saved && !isError && !isAskUserQuestionTool(toolName)) {
			let diffDetails = res.details;
			if (isCodemodeToolName(saved.name) && this.recordedNestedDiffIds.size > 0 && Array.isArray(record(res.details).calls)) {
				const filteredCalls = (record(res.details).calls as unknown[]).filter((c) => {
					const id = c && typeof c === "object" ? (c as Record<string, unknown>).id : undefined;
					return typeof id !== "string" || !this.recordedNestedDiffIds.has(id);
				});
				diffDetails = { ...record(res.details), calls: filteredCalls };
			}
			this.addDiffs(ckpt, saved, diffDetails, rec, true);
		}
		this.touch(ckpt, rec);
		return ckpt;
	}

	onAgentEnd(): void {
		const ckpt = this.activeTurn;
		if (!ckpt) return;
		this.commitStream("assistant"); this.commitStream("thinking");
		ckpt.assistantText = this.committedAssistantText;
		ckpt.thinkingText = this.committedThinkingText;
		for (const tool of ckpt.tools) if (tool.status === "running") {
			tool.status = "cancelled";
			if (!tool.output) tool.summary = "interrupted";
			tool.version = ++nextRevision;
		}
		this.liveThinkingEntry = this.liveAssistantEntry = null;
		ckpt.streaming = false; ckpt.livePhase = undefined;
		this.touch(ckpt);
	}

	recordExplicitCheckpoint(title: string, summary?: string, pin?: boolean): Checkpoint {
		const cleanTitle = title.trim().slice(0, 80) || "Milestone checkpoint", cleanSummary = summary?.trim();
		if (this.activeTurn && !this.activeTurn.explicitTitle) {
			Object.assign(this.activeTurn, { title: cleanTitle, explicitTitle: true });
			if (cleanSummary) this.activeTurn.summary = cleanSummary;
			if (pin !== undefined) this.activeTurn.pinned = pin;
			this.touch(this.activeTurn);
			return this.activeTurn;
		}
		const ckpt = newCheckpoint(this.checkpoints.length + 1, cleanTitle, Date.now(), this.activeTurn?.userPrompt ?? "");
		Object.assign(ckpt, { summary: cleanSummary, explicitTitle: true, pinned: pin ?? false, assistantText: cleanSummary ?? "" });
		delete ckpt.timeline;
		this.pushCheckpoint(ckpt);
		return ckpt;
	}

	onUserBashStart(command: string, excludeFromContext = false): Checkpoint {
		if (this.activeUserBash) this.onUserBashEnd({ cancelled: true });
		const now = Date.now(), prompt = `${excludeFromContext ? "!!" : "!"}${command}`, toolId = `user-bash-live-${++this.userBashSeq}`;
		const ckpt = newCheckpoint(this.checkpoints.length + 1, summarizePromptTitle(prompt), now, prompt);
		ckpt.streaming = true; ckpt.livePhase = "bash";
		ckpt.userBash = { command, excludeFromContext, status: "running", output: "" };
		ckpt.tools = [{ ...newTool(toolId, excludeFromContext ? "!!bash" : "!bash", command, now), expanded: true, args: { command, excludeFromContext } }];
		ckpt.timeline = [{ kind: "tool", toolId }];
		this.pushCheckpoint(ckpt);
		this.activeUserBash = { ckpt, toolId, startedAt: now };
		return ckpt;
	}

	onUserBashUpdate(output: string): Checkpoint | undefined {
		const active = this.activeUserBash;
		if (!active) return undefined;
		const { ckpt, toolId } = active, rec = ckpt.tools.find((t) => t.id === toolId);
		if (ckpt.userBash) ckpt.userBash.output = output;
		if (rec) {
			rec.output = output;
			const line = lastNonEmptyLine(output);
			if (line) rec.summary = `… ${short(line, 36)}`;
		}
		this.touch(ckpt, rec);
		return ckpt;
	}

	onUserBashEnd(result: {
		output?: string; exitCode?: number; cancelled?: boolean; truncated?: boolean;
		fullOutputPath?: string; fullOutputError?: string; errorMessage?: string; entryId?: string;
	}): Checkpoint | undefined {
		const active = this.activeUserBash;
		if (!active) return undefined;
		this.activeUserBash = null;
		const { ckpt, toolId, startedAt } = active, durationMs = Math.max(0, Date.now() - startedAt);
		const cancelled = result.cancelled === true, exitCode = result.exitCode;
		const failed = Boolean(result.errorMessage) || (exitCode !== undefined && exitCode !== 0);
		const status: UserBashRecord["status"] = cancelled ? "cancelled" : failed ? "error" : "ok";
		const output = result.output ?? (result.errorMessage && !ckpt.userBash?.output ? result.errorMessage : ckpt.userBash?.output ?? "");
		ckpt.streaming = false; ckpt.livePhase = undefined;
		if (result.entryId) { if (!ckpt.firstEntryId) ckpt.firstEntryId = result.entryId; ckpt.tailEntryId = result.entryId; }
		if (ckpt.userBash) Object.assign(ckpt.userBash, {
			status, output, exitCode, cancelled, truncated: result.truncated === true,
			fullOutputPath: result.fullOutputPath, fullOutputError: result.fullOutputError, durationMs,
		});
		const rec = ckpt.tools.find((t) => t.id === toolId);
		if (rec && ckpt.userBash) Object.assign(rec, { status, durationMs, output, summary: formatUserBashSummary(ckpt.userBash) });
		this.touch(ckpt, rec);
		return ckpt;
	}

	getActiveUserBash(): Checkpoint | undefined { return this.activeUserBash?.ckpt; }

	private ensureActiveTurn(): Checkpoint {
		if (this.activeTurn) return this.activeTurn;
		const latest = this.checkpoints.at(-1);
		if (latest?.streaming && !latest.userBash) return this.activeTurn = latest;
		return this.onUserPrompt("");
	}
}
