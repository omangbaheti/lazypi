import { truncateToWidth, visibleWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import { PALETTE, fillRow, formatRelativeAge, padRight, paint, sanitizeTerminalLine, stripForcedBg, wrapPlain } from "./ansi.ts";
import { isAskUserQuestionTool } from "./ask-user-question.ts";
import { formatCacheBreakLabel, formatCacheReadWriteCompact, formatSavingsUsd } from "./cache-telemetry.ts";
import { formatDurationCompact, formatUserBashSummary } from "./checkpoints.ts";
import { LruCache } from "./fs-utils.ts";
import type { TranscriptMarkdownRenderer } from "./markdown.ts";
import {
	type DiffHighlightBg,
	applyDiffRowBg,
	applyToolOutputBg,
	highlightRawToolArgs,
	highlightRawToolArgsCapped,
	highlightRawToolOutput,
	highlightRawToolOutputCapped,
	resolveDiffHighlightBg,
	resolveToolOutputBg,
} from "./raw-highlight.ts";
import { formatPromptForDisplay } from "./skill-tags.ts";
import { getGlyphs } from "./terminal.ts";
import { hashDualFnv1a } from "./text-utils.ts";
import type { Checkpoint, CodemodeChildCall, DiffHunkLine, FileDiffRecord, ToolCallRecord } from "./types.ts";

export interface TranscriptLine {
	line: string;
	checkpointId?: string;
	toolIndex?: number;
	toolToggleRow?: boolean;
}

export interface TranscriptAnchor {
	checkpointId: string;
	startLine: number;
	endLine: number;
}

export function paintDiffStatus(status: FileDiffRecord["status"]): string {
	if (status === "A" || status === "?") return paint(status, PALETTE.success, PALETTE.bold);
	if (status === "D") return paint(status, PALETTE.danger, PALETTE.bold);
	if (status === "R") return paint(status, PALETTE.info, PALETTE.bold);
	return paint(status ?? "M", PALETTE.accent, PALETTE.bold);
}

function wrapPlainTextChunks(text: string, maxWidth: number): string[] {
	const safeW = Math.max(4, maxWidth);
	if (visibleWidth(text) <= safeW) return [text];
	const chunks: string[] = [];
	let pos = 0;
	while (pos < text.length) {
		const rest = text.slice(pos);
		if (visibleWidth(rest) <= safeW) {
			chunks.push(rest);
			break;
		}
		let end = pos;
		let cols = 0;
		let lastBreak = -1;
		const minBreakCols = Math.max(1, Math.floor(safeW * 0.35));
		while (end < text.length) {
			const charLen = text.codePointAt(end)! > 0xffff ? 2 : 1;
			const ch = text.slice(end, end + charLen);
			const cw = Math.max(0, visibleWidth(ch));
			if (cols + cw > safeW && end > pos) break;
			cols += cw;
			end += charLen;
			if (cols >= minBreakCols && (ch === " " || ch === "," || ch === "/" || ch === "(" || ch === ";")) lastBreak = end;
		}
		const splitAt = lastBreak > pos ? lastBreak : end === pos ? Math.min(text.length, pos + 1) : end;
		chunks.push(text.slice(pos, splitAt));
		pos = splitAt;
	}
	return chunks;
}

export function wrapDiffLine(dl: DiffHunkLine, width: number, gutterWidth = 4, highlightedBody?: string, diffBg?: DiffHighlightBg): string[] {
	const expanded = dl.text.replace(/\r/g, "").replace(/\t/g, "  ");
	if (dl.kind === "hunk") {
		return wrapPlainTextChunks(expanded, Math.max(6, width - 2)).map((chunk) => padRight(`  ${paint(chunk, PALETTE.info)}`, width));
	}
	const gw = Math.max(4, gutterWidth);
	const ln = dl.lineNo !== undefined ? String(dl.lineNo).padStart(gw, " ") : " ".repeat(gw);
	const blankLn = " ".repeat(gw);
	const color = dl.kind === "add" ? PALETTE.success : dl.kind === "del" ? PALETTE.danger : PALETTE.inkMuted;
	const hasSign = expanded.startsWith("+") || expanded.startsWith("-") || expanded.startsWith(" ");
	const sign = hasSign ? expanded[0]! : dl.kind === "add" ? "+" : dl.kind === "del" ? "-" : " ";
	const body = hasSign ? expanded.slice(1) : expanded;
	const bodyWidth = Math.max(6, width - (gw + 3));

	if (highlightedBody !== undefined) {
		const safeHl = stripForcedBg(sanitizeTerminalLine(highlightedBody));
		const wrapped = safeHl.length > 0 ? wrapTextWithAnsi(safeHl, bodyWidth) : [""];
		const chunks = wrapped.length > 0 ? wrapped : [""];
		const lnStyled = paint(ln, color);
		const signStyled = dl.kind === "add" ? paint("+", PALETTE.success, PALETTE.bold) : dl.kind === "del" ? paint("-", PALETTE.danger, PALETTE.bold) : " ";
		const bg = diffBg ?? resolveDiffHighlightBg();
		const rowBg = dl.kind === "add" ? bg.addBg : dl.kind === "del" ? bg.delBg : "";
		return chunks.map((chunk, idx) => {
			const safeChunk = `${truncateToWidth(chunk, bodyWidth, "")}\x1b[0m`;
			const padded = idx === 0 ? padRight(` ${lnStyled} ${signStyled}${safeChunk}`, width) : padRight(` ${blankLn}  ${safeChunk}`, width);
			return rowBg ? applyDiffRowBg(padded, rowBg) : padded;
		});
	}
	return wrapPlainTextChunks(body, bodyWidth).map((chunk, idx) =>
		idx === 0 ? padRight(` ${paint(ln, PALETTE.inkMuted)} ${paint(`${sign}${chunk}`, color)}`, width) : padRight(` ${blankLn} ${paint(` ${chunk}`, color)}`, width),
	);
}

export function formatDiffLine(dl: DiffHunkLine, width: number, gutterWidth = 4): string {
	return wrapDiffLine(dl, width, gutterWidth)[0] ?? padRight("", width);
}

const getToolStatusColor = (status: ToolCallRecord["status"]) =>
	status === "error" ? PALETTE.danger : status === "cancelled" ? PALETTE.inkMuted : status === "running" ? PALETTE.accent : PALETTE.success;

const getToolRailColor = (status: ToolCallRecord["status"]) =>
	status === "error" ? PALETTE.danger : status === "running" ? PALETTE.accent : PALETTE.border;

function getActiveRunningTool(ckpt: Checkpoint): ToolCallRecord | undefined {
	if (!ckpt.streaming) return undefined;
	for (let i = ckpt.tools.length - 1; i >= 0; i--) if (ckpt.tools[i]!.status === "running") return ckpt.tools[i]!;
	return undefined;
}

function serializeToolArgs(args: Record<string, unknown> | undefined): string {
	if (!args) return "";
	try {
		return Object.keys(args).length === 0 ? "" : JSON.stringify(args, null, 2);
	} catch {
		return String(args);
	}
}

function fingerprintCheckpoint(ckpt: Checkpoint, width: number, glyphSig: string, raw: boolean, activeTool: ToolCallRecord | undefined): string {
	let h1 = 0x811c9dc5;
	let h2 = 0x9e3779b9;
	let n = 0;
	const mixN = (v: number | undefined) => {
		const k = v === undefined ? -1 : Number.isFinite(v) ? Math.trunc(v * 1000) : 0;
		h1 = Math.imul(h1 ^ k, 0x01000193);
		h2 = Math.imul(h2 ^ (k + ++n), 0x01000193);
	};
	const mixS = (s: string | undefined) => {
		if (s === undefined) return mixN(-2);
		mixN(s.length);
		for (let i = 0; i < s.length; i++) {
			const c = s.charCodeAt(i);
			h1 = Math.imul(h1 ^ c, 0x01000193);
			h2 = Math.imul(h2 ^ ((c << 5) ^ i), 0x01000193);
		}
	};
	const mixAny = (val: unknown, depth = 0): void => {
		if (val === undefined || val === null) return mixN(val === null ? -3 : -2);
		if (typeof val === "string") return mixS(val);
		if (typeof val === "number") return mixN(val);
		if (typeof val === "boolean") return mixN(val ? 1 : 0);
		if (depth >= 4) return mixN(-4);
		if (Array.isArray(val)) {
			mixN(val.length);
			for (let i = 0; i < val.length; i++) mixAny(val[i], depth + 1);
			return;
		}
		if (typeof val === "object") {
			const rec = val as Record<string, unknown>;
			const keys = Object.keys(rec);
			mixN(keys.length);
			for (let i = 0; i < keys.length; i++) {
				mixS(keys[i]!);
				mixAny(rec[keys[i]!], depth + 1);
			}
			return;
		}
		mixS(String(val));
	};
	const mixAll = (...vals: unknown[]) => {
		for (const v of vals) mixAny(v, 0);
	};

	mixAll(raw, width, glyphSig, ckpt.streaming, ckpt.livePhase, ckpt.userPrompt, ckpt.summary, ckpt.assistantText, ckpt.thinkingText);
	if (raw) {
		mixAll(ckpt.tokensUsed, ckpt.costUsd, ckpt.inputTokens, ckpt.cacheReadTokens, ckpt.cacheWriteTokens, ckpt.cacheSavingsUsd, ckpt.cacheMiss, ckpt.cacheBreakDetail);
	} else {
		const ub = ckpt.userBash;
		mixAll(activeTool?.name, activeTool?.target, activeTool?.summary, ub?.status, ub?.output, ub?.exitCode, ub?.cancelled, ub?.truncated, ub?.fullOutputPath, ub?.fullOutputError, ub?.durationMs, ub?.excludeFromContext);
	}
	const tl = ckpt.timeline;
	mixN(tl?.length ?? 0);
	if (tl) {
		for (const e of tl) {
			mixS(e.kind);
			if (e.kind === "tool") mixS(e.toolId);
			else {
				mixS(e.text);
				if (e.kind === "error") mixAny(e.aborted);
			}
		}
	}
	mixN(ckpt.tools.length);
	for (const t of ckpt.tools) {
		mixAll(t.id, t.name, t.target, t.status, t.summary, t.durationMs, raw ? true : t.expanded);
		if (t.children?.length) {
			mixN(t.children.length);
			for (const c of t.children) mixAll(c.name, c.target, c.status, c.durationMs, c.error);
		}
		if (raw || t.expanded) {
			mixS(t.output);
			mixAny(t.args);
		}
	}
	return `${n}:${(h1 >>> 0).toString(36)}:${(h2 >>> 0).toString(36)}`;
}

function formatCompactToolRightMeta(tool: ToolCallRecord, maxSummaryChars = 26): string {
	const durCompact = formatDurationCompact(tool.durationMs);
	const rawSummary = (tool.summary ?? "").replace(/\s+/g, " ").trim();
	const diffMatch = /^\+(\d+)\s+-(\d+)(?:\s*·\s*(.+))?$/.exec(rawSummary);
	if (diffMatch) {
		const durPart = durCompact ? paint(` · ${durCompact}`, PALETTE.inkMuted) : diffMatch[3] ? paint(` · ${diffMatch[3].trim()}`, PALETTE.inkMuted) : "";
		return `${paint(`+${diffMatch[1]}`, PALETTE.success)} ${paint(`-${diffMatch[2]}`, PALETTE.danger)}${durPart}`;
	}
	if (tool.status === "running") {
		const label = rawSummary || "running…";
		return paint(label.length > maxSummaryChars ? `${label.slice(0, maxSummaryChars - 1)}…` : label, PALETTE.accent);
	}
	if (tool.status === "cancelled") return paint(durCompact ? `cancelled · ${durCompact}` : "cancelled", PALETTE.inkMuted);
	const cleaned = rawSummary.replace(/\s*·\s*\d+(?:\.\d+)?m?s$/i, "").trim();
	const color = tool.status === "error" ? PALETTE.danger : PALETTE.inkMuted;
	const lowerName = tool.name.toLowerCase();
	if (tool.children?.length) {
		const errCount = tool.children.filter((c) => c.status === "error").length;
		const baseLbl = `${tool.children.length} ${tool.children.length === 1 ? "call" : "calls"}`;
		const errPart = errCount > 0 ? paint(` · ${errCount} err`, PALETTE.danger) : "";
		const durPart = durCompact ? paint(` · ${durCompact}`, PALETTE.inkMuted) : "";
		return `${paint(baseLbl, PALETTE.inkMuted)}${errPart}${durPart}`;
	}
	if (tool.status === "ok" && (lowerName === "read" || lowerName === "read_file") && tool.output && !cleaned.startsWith("[")) {
		const trimmedOut = tool.output.replace(/\r\n?/g, "\n").replace(/\n+$/, "");
		const lc = trimmedOut ? trimmedOut.split("\n").length : 0;
		const lbl = `${lc} ${lc === 1 ? "line" : "lines"}`;
		return durCompact ? `${paint(lbl, PALETTE.inkMuted)}${paint(` · ${durCompact}`, PALETTE.inkMuted)}` : paint(lbl, PALETTE.inkMuted);
	}
	if (!cleaned || cleaned.toLowerCase() === "done") return paint(durCompact || (tool.status === "error" ? "error" : "ok"), color);
	const clipped = cleaned.length > maxSummaryChars ? `${cleaned.slice(0, maxSummaryChars - 1)}…` : cleaned;
	return durCompact ? `${paint(clipped, color)}${paint(` · ${durCompact}`, PALETTE.inkMuted)}` : paint(clipped, color);
}

function getToolDisplayMeta(tool: ToolCallRecord, highlightSubagent = true) {
	const isAsk = isAskUserQuestionTool(tool.name);
	const isSub = highlightSubagent && (tool.name === "subagent" || tool.name === "subagent_resume");
	const rawTarget = (tool.target ?? "").replace(/\s+/g, " ").trim();
	return {
		displayName: isAsk ? "Ask" : tool.name,
		nameColor: isAsk ? PALETTE.accent : isSub ? PALETTE.magenta : PALETTE.info,
		cleanTarget: rawTarget && rawTarget.toLowerCase() !== tool.name.toLowerCase() ? rawTarget : "",
	};
}

const PLAIN_ASCII_LINE_RE = /^[\x20-\x7e]*$/;

function wrapHighlightedLines(highlighted: readonly string[], wrapWidth: number): string[] {
	const out: string[] = [];
	for (const hl of highlighted) {
		if (!hl) out.push("");
		else if (hl.length <= wrapWidth && PLAIN_ASCII_LINE_RE.test(hl)) out.push(hl);
		else if (!hl.includes("\n") && !hl.includes("\r") && visibleWidth(hl) <= wrapWidth) out.push(hl);
		else for (const wl of wrapPlain(hl, wrapWidth)) out.push(wl);
	}
	return out;
}

function appendCappedLines(
	lines: TranscriptLine[],
	wrapped: readonly string[],
	prefix: string,
	formatLine: (s: string) => string,
	maxLines: number | undefined,
	truncSuffix: string,
	meta: Omit<TranscriptLine, "line">,
	omittedRawLines = 0,
): void {
	const shown = maxLines !== undefined ? Math.min(maxLines, wrapped.length) : wrapped.length;
	for (let j = 0; j < shown; j++) lines.push({ line: `${prefix}${formatLine(wrapped[j]!)}`, ...meta });
	const rem = (wrapped.length - shown) + omittedRawLines;
	if (rem > 0) {
		lines.push({ line: `${prefix}${paint(`… +${rem} more ${rem === 1 ? "line" : "lines"}${truncSuffix}`, PALETTE.inkMuted, PALETTE.italic)}`, ...meta });
	}
}

function appendPromptLines(lines: TranscriptLine[], prompt: string, width: number, checkpointId: string, maxLines?: number): void {
	const wrapped = wrapPlain(prompt, Math.max(10, width - 4));
	const chevron = paint(`${getGlyphs().promptChevron} `, PALETTE.focus);
	const limit = maxLines !== undefined ? Math.min(maxLines, wrapped.length) : wrapped.length;
	for (let i = 0; i < limit; i++) {
		lines.push({ line: `  ${i === 0 ? chevron : "  "}${paint(wrapped[i] ?? "", PALETTE.info, PALETTE.bold)}`, checkpointId });
	}
}

interface TimelineWalkHandlers {
	onThinking?: (text: string) => void;
	onTool: (tool: ToolCallRecord, index: number) => void;
	onAssistant: (text: string, isTrailing: boolean) => void;
	onError: (text: string, aborted?: boolean) => void;
}

function walkCheckpointTimeline(ckpt: Checkpoint, includeToolsOnlyTimeline: boolean, h: TimelineWalkHandlers): void {
	const tl = ckpt.timeline;
	if (!tl || tl.length === 0 || (includeToolsOnlyTimeline && ckpt.tools.length === 0)) {
		if (h.onThinking && ckpt.thinkingText) h.onThinking(ckpt.thinkingText);
		for (let idx = 0; idx < ckpt.tools.length; idx++) h.onTool(ckpt.tools[idx]!, idx);
		if (ckpt.assistantText) h.onAssistant(ckpt.assistantText, true);
		return;
	}
	const toolIdxById = new Map(ckpt.tools.map((t, idx) => [t.id, idx]));
	const renderedToolIds = new Set<string>();
	let renderedAssistantOrError = false;
	let lastAssistantIdx = -1;
	for (let i = 0; i < tl.length; i++) if (tl[i]!.kind === "assistant") lastAssistantIdx = i;

	for (let i = 0; i < tl.length; i++) {
		const entry = tl[i]!;
		if (entry.kind === "thinking") {
			if (h.onThinking && entry.text) h.onThinking(entry.text);
		} else if (entry.kind === "tool") {
			const idx = toolIdxById.get(entry.toolId);
			if (idx !== undefined && !renderedToolIds.has(entry.toolId)) {
				renderedToolIds.add(entry.toolId);
				h.onTool(ckpt.tools[idx]!, idx);
			}
		} else if (entry.kind === "assistant") {
			renderedAssistantOrError = true;
			h.onAssistant(entry.text, includeToolsOnlyTimeline ? i === lastAssistantIdx : i === tl.length - 1);
		} else if (entry.kind === "error") {
			renderedAssistantOrError = true;
			h.onError(entry.text, entry.aborted);
		}
	}
	for (let idx = 0; idx < ckpt.tools.length; idx++) if (!renderedToolIds.has(ckpt.tools[idx]!.id)) h.onTool(ckpt.tools[idx]!, idx);
	if (includeToolsOnlyTimeline && !renderedAssistantOrError && ckpt.assistantText) h.onAssistant(ckpt.assistantText, true);
}

function appendStreamingStatus(lines: TranscriptLine[], ckpt: Checkpoint, width: number, activeTool: ToolCallRecord | undefined, prevHasContent: boolean, raw: boolean): void {
	if (!ckpt.streaming) return;
	const g = getGlyphs();
	const phase = ckpt.livePhase ?? (ckpt.assistantText ? "text" : "thinking");
	const push = (line: string) => lines.push({ line, checkpointId: ckpt.id });
	if (!raw && phase === "bash") {
		const cmd = ckpt.userBash?.command ?? activeTool?.target ?? "";
		return push(`  ${paint(cmd ? `${g.diamond} Running ${ckpt.userBash?.excludeFromContext ? "!!" : "!"}${cmd}…` : `${g.diamond} Running bash command…`, PALETTE.info, PALETTE.bold)}`);
	}
	if (phase === "thinking" && (raw || Boolean(ckpt.thinkingText))) {
		if (!raw && prevHasContent) push("");
		push(`  ${paint(`${g.diamond} Thinking…`, PALETTE.accent, PALETTE.bold)}`);
		if (!raw && ckpt.thinkingText) {
			for (const tl of wrapPlain(ckpt.thinkingText, Math.max(10, width - 6)).slice(-3)) {
				push(`  ${paint("│", PALETTE.border)} ${paint(tl, PALETTE.inkMuted, PALETTE.italic)}`);
			}
		}
		return;
	}
	if (phase === "waiting_user") {
		if (!raw && prevHasContent) push("");
		push(`  ${paint(`${g.diamond} Waiting for your answer…`, PALETTE.accent, PALETTE.bold)}`);
		if (!raw && activeTool && isAskUserQuestionTool(activeTool.name)) {
			push(fillRow(`  ${paint("Ask", PALETTE.accent, PALETTE.bold)} ${paint(activeTool.target, PALETTE.ink)}`, `${paint(activeTool.summary, PALETTE.accent)}  `, width));
		}
		return;
	}
	if (phase === "tool") {
		const label = activeTool
			? `${g.diamond} Running ${activeTool.name}${activeTool.target && activeTool.target !== activeTool.name ? ` ${activeTool.target}` : ""}…`
			: `${g.diamond} Running tool…`;
		return push(`  ${paint(label, PALETTE.info, PALETTE.bold)}`);
	}
	push(ckpt.assistantText ? `  ${paint(`${g.diamond} Streaming…`, PALETTE.success)}` : `  ${paint(`${g.diamond} Generating response…`, PALETTE.success, PALETTE.bold)}`);
}

interface CachedSection {
	fp: string;
	lines: TranscriptLine[];
	bytes: number;
	assistantText?: string;
	thinkingText?: string;
}

function estimateTranscriptBytes(lines: readonly TranscriptLine[]): number {
	let bytes = 64;
	for (let i = 0; i < lines.length; i++) bytes += lines[i]!.line.length * 2 + 24;
	return bytes;
}

function getToolsExpandedSig(tools: readonly ToolCallRecord[]): string {
	if (tools.length === 0) return "";
	let sig = "";
	for (let i = 0; i < tools.length; i++) sig += tools[i]!.expanded ? "1" : "0";
	return sig;
}

function appendCodemodeChildTreeLines(
	out: TranscriptLine[],
	children: readonly CodemodeChildCall[],
	opts: {
		prefix: string;
		width: number;
		maxVisible?: number;
		showCheck?: boolean;
		meta: Omit<TranscriptLine, "line">;
	},
): void {
	const g = getGlyphs();
	const shown = opts.maxVisible !== undefined ? Math.min(opts.maxVisible, children.length) : children.length;
	const hidden = children.length - shown;
	for (let i = 0; i < shown; i++) {
		const child = children[i]!;
		const isLast = i === shown - 1 && hidden === 0;
		const branch = paint(isLast ? "└─" : "├─", PALETTE.border);
		const isAsk = isAskUserQuestionTool(child.name);
		const isSub = child.name === "subagent" || child.name === "subagent_resume";
		const nameColor = isAsk ? PALETTE.accent : isSub ? PALETTE.magenta : PALETTE.info;
		const statusColor = getToolStatusColor(child.status);
		const statusGlyph = child.status === "error" ? g.cross : child.status === "cancelled" ? "○" : child.status === "running" ? g.diamond : opts.showCheck ? g.check : "";
		const statusPart = statusGlyph ? `${paint(statusGlyph, statusColor)} ` : "";
		const dur = formatDurationCompact(child.durationMs);
		let right = "";
		if (child.status === "error") right = paint(dur ? `err · ${dur}` : "err", PALETTE.danger);
		else if (child.status === "cancelled") right = paint(dur ? `cancelled · ${dur}` : "cancelled", PALETTE.inkMuted);
		else if (child.status === "running") right = paint("running…", PALETTE.accent);
		else if (dur) right = paint(dur, PALETTE.inkMuted);
		const left = `${opts.prefix}${branch} ${statusPart}${paint(isAsk ? "Ask" : child.name, nameColor)}${child.target ? ` ${paint(child.target, PALETTE.inkSecondary)}` : ""}`;
		out.push({ line: fillRow(left, right ? `${right}  ` : "", opts.width), ...opts.meta });
	}
	if (hidden > 0) {
		out.push({
			line: `${opts.prefix}${paint("└─", PALETTE.border)} ${paint(`… +${hidden} more ${hidden === 1 ? "call" : "calls"} (Space to expand)`, PALETTE.inkMuted, PALETTE.italic)}`,
			...opts.meta,
		});
	}
}

function fingerprintToolBlock(tool: ToolCallRecord, toolIdx: number, glyphSig: string): string {
	if (tool.version !== undefined) return `v:${tool.version}:${tool.expanded ? 1 : 0}:${toolIdx}:${glyphSig}`;
	const argsSig = tool.args ? hashDualFnv1a(serializeToolArgs(tool.args)) : "";
	const childSig = tool.children?.length ? hashDualFnv1a(tool.children.map((c) => `${c.name}:${c.target}:${c.status}:${c.durationMs ?? ""}`).join("\n")) : "";
	return `h:${tool.status}:${tool.expanded ? 1 : 0}:${tool.durationMs ?? ""}:${toolIdx}:${hashDualFnv1a(tool.target)}:${hashDualFnv1a(tool.summary)}:${tool.output.length}:${hashDualFnv1a(tool.output)}:${argsSig}:${childSig}:${glyphSig}`;
}

const toolsLinesCache = new LruCache<string, CachedSection>(32, 2 * 1024 * 1024, (e) => e.bytes);
const thinkingLinesCache = new LruCache<string, CachedSection>(32, 2 * 1024 * 1024, (e) => e.bytes);

interface AssembledCkptRef {
	ckpt: Checkpoint;
	assistantText: string;
	thinkingText: string;
	summary: string | undefined;
	title: string;
	pinned: boolean;
	diffsLen: number;
	toolsLen: number;
}

interface AssembledTranscriptCache {
	key: string;
	refs: AssembledCkptRef[];
	lines: TranscriptLine[];
	anchors: TranscriptAnchor[];
	headerCounts: number[];
	selectedCheckpointId: string | undefined;
	ageBucket: number;
}

export interface TranscriptViewResult {
	lines: readonly TranscriptLine[];
	anchors: readonly TranscriptAnchor[];
}

function captureCkptRefs(allCheckpoints: readonly Checkpoint[], count: number): AssembledCkptRef[] {
	const refs: AssembledCkptRef[] = new Array(count);
	for (let i = 0; i < count; i++) {
		const c = allCheckpoints[i]!;
		refs[i] = { ckpt: c, assistantText: c.assistantText, thinkingText: c.thinkingText, summary: c.summary, title: c.title, pinned: c.pinned, diffsLen: c.diffs.length, toolsLen: c.tools.length };
	}
	return refs;
}

function ckptRefsMatch(refs: readonly AssembledCkptRef[], allCheckpoints: readonly Checkpoint[], count: number): boolean {
	if (refs.length !== count) return false;
	for (let i = 0; i < count; i++) {
		const r = refs[i]!;
		const c = allCheckpoints[i]!;
		if (r.ckpt !== c || r.assistantText !== c.assistantText || r.thinkingText !== c.thinkingText || r.summary !== c.summary || r.title !== c.title || r.pinned !== c.pinned || r.diffsLen !== c.diffs.length || r.toolsLen !== c.tools.length) return false;
	}
	return true;
}

export class TranscriptSectionCache {
	private sectionCache = new LruCache<string, CachedSection>(256, 48 * 1024 * 1024, (e) => e.bytes);
	private toolBlockCache = new LruCache<string, CachedSection>(512, 24 * 1024 * 1024, (e) => e.bytes);
	private assembledByMode: { compact?: AssembledTranscriptCache; raw?: AssembledTranscriptCache } = {};
	private prefixByMode: { compact?: AssembledTranscriptCache; raw?: AssembledTranscriptCache } = {};

	clear(): void {
		this.sectionCache.clear();
		this.toolBlockCache.clear();
		this.assembledByMode = {};
		this.prefixByMode = {};
	}

	getRawTranscriptView(
		allCheckpoints: readonly Checkpoint[],
		selectedCheckpointId: string | undefined,
		width: number,
		markdown: TranscriptMarkdownRenderer,
		theme?: { getBgAnsi?: (color: "toolPendingBg") => string },
	): TranscriptViewResult {
		return this.getTranscriptView(allCheckpoints, selectedCheckpointId, width, markdown, true, theme);
	}

	getFullTranscriptView(
		allCheckpoints: readonly Checkpoint[],
		selectedCheckpointId: string | undefined,
		width: number,
		markdown: TranscriptMarkdownRenderer,
		theme?: { getBgAnsi?: (color: "toolPendingBg") => string },
	): TranscriptViewResult {
		return this.getTranscriptView(allCheckpoints, selectedCheckpointId, width, markdown, false, theme);
	}

	buildRawTranscriptLines(
		allCheckpoints: readonly Checkpoint[],
		selectedCheckpointId: string | undefined,
		width: number,
		markdown: TranscriptMarkdownRenderer,
		out: TranscriptLine[],
		theme?: { getBgAnsi?: (color: "toolPendingBg") => string },
	): TranscriptAnchor[] {
		const baseOffset = out.length;
		const view = this.getTranscriptView(allCheckpoints, selectedCheckpointId, width, markdown, true, theme);
		for (let i = 0; i < view.lines.length; i++) out.push(view.lines[i]!);
		return baseOffset === 0
			? view.anchors.slice()
			: view.anchors.map((a) => ({ checkpointId: a.checkpointId, startLine: a.startLine + baseOffset, endLine: a.endLine + baseOffset }));
	}

	buildFullTranscriptLines(
		allCheckpoints: readonly Checkpoint[],
		selectedCheckpointId: string | undefined,
		width: number,
		markdown: TranscriptMarkdownRenderer,
		out: TranscriptLine[],
		theme?: { getBgAnsi?: (color: "toolPendingBg") => string },
	): TranscriptAnchor[] {
		const baseOffset = out.length;
		const view = this.getTranscriptView(allCheckpoints, selectedCheckpointId, width, markdown, false, theme);
		for (let i = 0; i < view.lines.length; i++) out.push(view.lines[i]!);
		return baseOffset === 0
			? view.anchors.slice()
			: view.anchors.map((a) => ({ checkpointId: a.checkpointId, startLine: a.startLine + baseOffset, endLine: a.endLine + baseOffset }));
	}

	private buildVersionRangeKey(
		allCheckpoints: readonly Checkpoint[],
		count: number,
		width: number,
		raw: boolean,
		toolOutputBg: string,
		glyphSig: string,
	): string | undefined {
		if (count <= 0) return undefined;
		const parts: string[] = [raw ? "r" : "c", String(width), toolOutputBg, glyphSig, String(count)];
		for (let i = 0; i < count; i++) {
			const c = allCheckpoints[i]!;
			if (c.version === undefined) return undefined;
			parts.push(`${c.id}:${c.version}:${c.streaming ? 1 : 0}:${c.livePhase ?? ""}:${getToolsExpandedSig(c.tools)}`);
		}
		return parts.join("|");
	}

	private patchCachedHeadersInPlace(
		cached: AssembledTranscriptCache,
		allCheckpoints: readonly Checkpoint[],
		count: number,
		selectedCheckpointId: string | undefined,
		width: number,
		now: number,
		ageBucket: number,
	): boolean {
		const ageChanged = cached.ageBucket !== ageBucket;
		const selChanged = cached.selectedCheckpointId !== selectedCheckpointId;
		if (!ageChanged && !selChanged) return true;
		const oldSel = cached.selectedCheckpointId;
		const scratch: TranscriptLine[] = [];
		for (let i = 0; i < count; i++) {
			const ckpt = allCheckpoints[i]!;
			if (!ageChanged && ckpt.id !== oldSel && ckpt.id !== selectedCheckpointId) continue;
			const anchor = cached.anchors[i];
			const expectedCount = cached.headerCounts[i];
			if (!anchor || expectedCount === undefined) return false;
			scratch.length = 0;
			this.appendHeaderLines(ckpt, ckpt.id === selectedCheckpointId, width, now, scratch);
			if (scratch.length !== expectedCount) return false;
			for (let k = 0; k < scratch.length; k++) cached.lines[anchor.startLine + k] = scratch[k]!;
		}
		cached.selectedCheckpointId = selectedCheckpointId;
		cached.ageBucket = ageBucket;
		return true;
	}

	private getTranscriptView(
		allCheckpoints: readonly Checkpoint[],
		selectedCheckpointId: string | undefined,
		width: number,
		markdown: TranscriptMarkdownRenderer,
		raw: boolean,
		theme?: { getBgAnsi?: (color: "toolPendingBg") => string },
	): TranscriptViewResult {
		const now = Date.now();
		const ageBucket = Math.floor(now / 60_000);
		const toolOutputBg = resolveToolOutputBg(theme);
		const g = getGlyphs();
		const glyphSig = `${g.diamond}${g.promptChevron}${g.leftBarThin}${g.check}${g.cross}${g.caretRight}${g.caretDown}${g.star}`;
		const modeKey = raw ? "raw" : "compact";
		const fullKey = this.buildVersionRangeKey(allCheckpoints, allCheckpoints.length, width, raw, toolOutputBg, glyphSig);
		const cachedFull = this.assembledByMode[modeKey];
		if (
			fullKey &&
			cachedFull?.key === fullKey &&
			ckptRefsMatch(cachedFull.refs, allCheckpoints, allCheckpoints.length) &&
			this.patchCachedHeadersInPlace(cachedFull, allCheckpoints, allCheckpoints.length, selectedCheckpointId, width, now, ageBucket)
		) {
			return { lines: cachedFull.lines, anchors: cachedFull.anchors };
		}

		const lines: TranscriptLine[] = [];
		const anchors: TranscriptAnchor[] = [];
		const headerCounts: number[] = [];
		const sepLine = `  ${paint("─".repeat(Math.max(4, width - 4)), PALETTE.border)}`;
		let startIdx = 0;
		if (allCheckpoints.length > 1) {
			const prefixCount = allCheckpoints.length - 1;
			const prefixKey = this.buildVersionRangeKey(allCheckpoints, prefixCount, width, raw, toolOutputBg, glyphSig);
			const cachedPrefix = this.prefixByMode[modeKey];
			if (
				prefixKey &&
				cachedPrefix?.key === prefixKey &&
				ckptRefsMatch(cachedPrefix.refs, allCheckpoints, prefixCount) &&
				this.patchCachedHeadersInPlace(cachedPrefix, allCheckpoints, prefixCount, selectedCheckpointId, width, now, ageBucket)
			) {
				for (let i = 0; i < cachedPrefix.lines.length; i++) lines.push(cachedPrefix.lines[i]!);
				for (let i = 0; i < cachedPrefix.anchors.length; i++) {
					anchors.push(cachedPrefix.anchors[i]!);
					headerCounts.push(cachedPrefix.headerCounts[i]!);
				}
				startIdx = prefixCount;
			}
		}

		for (let i = startIdx; i < allCheckpoints.length; i++) {
			const ckpt = allCheckpoints[i]!;
			if (i > 0) lines.push({ line: "" }, { line: sepLine, checkpointId: ckpt.id });
			const startLine = lines.length;
			this.appendHeaderLines(ckpt, ckpt.id === selectedCheckpointId, width, now, lines);
			const headerLen = lines.length - startLine;
			for (const line of this.getOrBuildSection(ckpt, width, markdown, toolOutputBg, raw)) lines.push(line);
			anchors.push({ checkpointId: ckpt.id, startLine, endLine: Math.max(startLine, lines.length - 1) });
			headerCounts.push(headerLen);
			if (i === allCheckpoints.length - 2 && allCheckpoints.length > 1) {
				const prefixCount = allCheckpoints.length - 1;
				const prefixKey = this.buildVersionRangeKey(allCheckpoints, prefixCount, width, raw, toolOutputBg, glyphSig);
				if (prefixKey) {
					this.prefixByMode[modeKey] = {
						key: prefixKey,
						refs: captureCkptRefs(allCheckpoints, prefixCount),
						lines: lines.slice(),
						anchors: anchors.slice(),
						headerCounts: headerCounts.slice(),
						selectedCheckpointId,
						ageBucket,
					};
				}
			}
		}

		if (fullKey) {
			this.assembledByMode[modeKey] = {
				key: fullKey,
				refs: captureCkptRefs(allCheckpoints, allCheckpoints.length),
				lines,
				anchors,
				headerCounts,
				selectedCheckpointId,
				ageBucket,
			};
		}
		return { lines, anchors };
	}

	private appendHeaderLines(ckpt: Checkpoint, isCurrent: boolean, width: number, now: number, out: TranscriptLine[]): void {
		let dAdd = 0;
		let dDel = 0;
		for (const d of ckpt.diffs) {
			dAdd += d.added;
			dDel += d.removed;
		}
		const g = getGlyphs();
		const glyph = ckpt.pinned ? `${g.star} ` : ckpt.streaming ? `${g.diamond} ` : "";
		const idPaint = paint(`${glyph}${ckpt.id}`, isCurrent ? PALETTE.ink : PALETTE.inkMuted, isCurrent ? PALETTE.bold : "");
		const metaParts: string[] = [];
		if (dAdd > 0 || dDel > 0) metaParts.push(`${paint(`+${dAdd}`, PALETTE.success)} ${paint(`-${dDel}`, PALETTE.danger)}`);
		if (ckpt.diffs.length > 0) metaParts.push(paint(`${ckpt.diffs.length} ${ckpt.diffs.length === 1 ? "file" : "files"}`, PALETTE.inkMuted));
		if (ckpt.userBash) {
			const ub = ckpt.userBash;
			const badgeColor = ub.status === "running" ? PALETTE.info : ub.status === "error" ? PALETTE.danger : ub.status === "cancelled" ? PALETTE.inkMuted : PALETTE.success;
			const icon = ub.status === "running" ? g.diamond : ub.status === "error" || ub.status === "cancelled" ? g.cross : g.check;
			metaParts.push(paint(`${icon} ${formatUserBashSummary(ub)}`, badgeColor, PALETTE.bold));
			if (ub.excludeFromContext) metaParts.push(paint("excluded", PALETTE.inkMuted));
		} else if (ckpt.tools.length > 0) {
			metaParts.push(paint(`${ckpt.tools.length} ${ckpt.tools.length === 1 ? "tool" : "tools"}`, PALETTE.inkMuted));
		}
		if (ckpt.cacheMiss) {
			metaParts.push(paint(`!cache miss${ckpt.cacheBreakReason ? ` (${formatCacheBreakLabel(ckpt.cacheBreakReason)})` : ""}`, PALETTE.danger, PALETTE.bold));
		}
		metaParts.push(paint(formatRelativeAge(ckpt.createdAt, now), PALETTE.inkMuted));
		const metaLine = metaParts.join(paint(" · ", PALETTE.border));
		if (ckpt.explicitTitle || ckpt.userPrompt.trim().length === 0) {
			const titleLeft = `  ${idPaint}  ${paint(ckpt.title, isCurrent ? PALETTE.accent : PALETTE.ink, PALETTE.bold)}`;
			const metaRight = `${metaLine}  `;
			if (visibleWidth(titleLeft) + visibleWidth(metaRight) + 2 <= width) out.push({ line: fillRow(titleLeft, metaRight, width), checkpointId: ckpt.id });
			else out.push({ line: titleLeft, checkpointId: ckpt.id }, { line: `  ${metaLine}`, checkpointId: ckpt.id });
		} else {
			out.push({ line: `  ${idPaint}  ${metaLine}`, checkpointId: ckpt.id });
		}
	}

	private getOrBuildSection(ckpt: Checkpoint, width: number, markdown: TranscriptMarkdownRenderer, toolOutputBg: string, raw: boolean): TranscriptLine[] {
		const g = getGlyphs();
		const glyphSig = `${g.diamond}${g.promptChevron}${g.leftBarThin}${g.check}${g.cross}${g.caretRight}${g.caretDown}${toolOutputBg}`;
		const activeTool = getActiveRunningTool(ckpt);
		const fp = ckpt.version !== undefined
			? `v:${ckpt.version}:${width}:${raw ? 1 : 0}:${ckpt.streaming ? 1 : 0}:${ckpt.livePhase ?? ""}:${activeTool?.id ?? ""}:${activeTool?.version ?? 0}:${getToolsExpandedSig(ckpt.tools)}:${glyphSig}`
			: fingerprintCheckpoint(ckpt, width, glyphSig, raw, activeTool);
		const cacheKey = `${raw ? "r" : "c"}:${ckpt.id}`;
		const cached = this.sectionCache.get(cacheKey);
		if (cached && cached.fp === fp && cached.assistantText === ckpt.assistantText && cached.thinkingText === ckpt.thinkingText) return cached.lines;

		const lines = raw ? this.buildRawBodyLines(ckpt, width, markdown, toolOutputBg, activeTool, glyphSig) : this.buildCompactBodyLines(ckpt, width, markdown, toolOutputBg, activeTool, glyphSig);
		this.sectionCache.set(cacheKey, { fp, lines, bytes: estimateTranscriptBytes(lines), assistantText: ckpt.assistantText, thinkingText: ckpt.thinkingText });
		return lines;
	}

	private buildCompactBodyLines(ckpt: Checkpoint, width: number, markdown: TranscriptMarkdownRenderer, toolOutputBg: string, activeTool: ToolCallRecord | undefined, glyphSig: string): TranscriptLine[] {
		const g = getGlyphs();
		const lines: TranscriptLine[] = [];
		const push = (line: string) => lines.push({ line, checkpointId: ckpt.id });
		const displayPrompt = formatPromptForDisplay(ckpt.userPrompt);
		const hasPrompt = displayPrompt.trim().length > 0;
		if (hasPrompt) appendPromptLines(lines, displayPrompt, width, ckpt.id, 6);
		if (ckpt.summary) for (const l of wrapPlain(ckpt.summary, Math.max(10, width - 6))) push(`  ${paint("│", PALETTE.border)} ${paint(l, PALETTE.inkMuted, PALETTE.italic)}`);
		if (hasPrompt || ckpt.summary) push("");

		if (ckpt.userBash) {
			const ub = ckpt.userBash;
			const cleanOut = ub.output.replace(/\r\n/g, "\n").replace(/\r/g, "\n").replace(/\n+$/, "");
			if (ub.status !== "running") {
				const dur = formatDurationCompact(ub.durationMs);
				const durPart = dur ? ` · ${dur}` : "";
				const [label, col] =
					ub.status === "cancelled" || ub.cancelled ? [`${g.cross} Command cancelled${dur ? ` (${dur})` : ""}`, PALETTE.inkMuted]
					: ub.status === "error" ? [`${g.cross} Command failed (${ub.exitCode !== undefined ? `exit ${ub.exitCode}${durPart}` : dur || "failed"})`, PALETTE.danger]
					: [`${g.check} Ran command (exit ${ub.exitCode ?? 0}${durPart})`, PALETTE.success];
				push(`  ${paint(label, col, PALETTE.bold)}${ub.excludeFromContext ? paint(" · not sent to model", PALETTE.inkMuted) : ""}`);
			}
			if (cleanOut) {
				const wrappedOut = wrapPlain(cleanOut, Math.max(10, width - 6));
				const maxLines = ub.status === "running" ? 24 : 80;
				if (wrappedOut.length > maxLines) push(`  ${paint("│", PALETTE.border)} ${paint(`… ${wrappedOut.length - maxLines} earlier lines (see Raw tab for full output)`, PALETTE.inkMuted, PALETTE.italic)}`);
				for (const ol of wrappedOut.length > maxLines ? wrappedOut.slice(-maxLines) : wrappedOut) push(`  ${paint("│", PALETTE.border)} ${paint(ol, PALETTE.inkSecondary)}`);
			} else if (ub.status !== "running") push(`  ${paint("(no output)", PALETTE.inkMuted, PALETTE.italic)}`);
			if (ub.truncated) {
				push(`  ${paint(ub.fullOutputPath ? `Output truncated · full log: ${ub.fullOutputPath}` : ub.fullOutputError ? `Output truncated (${ub.fullOutputError})` : "Output truncated", PALETTE.inkMuted, PALETTE.italic)}`);
			}
		}

		const toolWrapW = Math.max(10, width - 9);
		const toolOutBoxW = Math.max(8, width - 9);
		const toolOutWrapW = Math.max(6, toolOutBoxW - 2);
		const maxRightSummaryChars = width < 72 ? 16 : width < 96 ? 22 : 28;
		let prevBlockKind: "none" | "prose" | "tool-collapsed" | "tool-expanded" = "none";

		const pushCompactTool = (tool: ToolCallRecord, toolIdx: number) => {
			if (prevBlockKind !== "none" && !(prevBlockKind === "tool-collapsed" && !tool.expanded)) push("");
			if (!tool.expanded) {
				const statusGlyph = tool.status === "error" ? g.cross : tool.status === "cancelled" ? "○" : tool.status === "running" ? g.diamond : "";
				const statusPart = statusGlyph ? `${paint(statusGlyph, getToolStatusColor(tool.status))} ` : "";
				const caret = paint(g.caretRight, PALETTE.inkMuted);
				const { displayName, nameColor, cleanTarget } = getToolDisplayMeta(tool, true);
				const toggleMeta = { checkpointId: ckpt.id, toolIndex: toolIdx, toolToggleRow: true };
				lines.push({
					line: fillRow(`  ${caret} ${statusPart}${paint(displayName, nameColor)}${cleanTarget ? ` ${paint(cleanTarget, PALETTE.ink)}` : ""}`, `${formatCompactToolRightMeta(tool, maxRightSummaryChars)}  `, width),
					...toggleMeta,
				});
				if (tool.children?.length) {
					appendCodemodeChildTreeLines(lines, tool.children, { prefix: "    ", width, maxVisible: 12, showCheck: false, meta: toggleMeta });
				}
				prevBlockKind = "tool-collapsed";
				return;
			}
			const toolKey = `c:${ckpt.id}:${tool.id}:${width}:1:${toolOutputBg}`;
			const toolFp = fingerprintToolBlock(tool, toolIdx, glyphSig);
			const cachedTool = this.toolBlockCache.get(toolKey);
			if (cachedTool && cachedTool.fp === toolFp) {
				for (let i = 0; i < cachedTool.lines.length; i++) lines.push(cachedTool.lines[i]!);
				prevBlockKind = "tool-expanded";
				return;
			}
			const toolLines: TranscriptLine[] = [];
			const statusGlyph = tool.status === "error" ? g.cross : tool.status === "cancelled" ? "○" : tool.status === "running" ? g.diamond : "";
			const statusPart = statusGlyph ? `${paint(statusGlyph, getToolStatusColor(tool.status), PALETTE.bold)} ` : "";
			const caret = paint(g.caretDown, PALETTE.accent, PALETTE.bold);
			const { displayName, nameColor, cleanTarget } = getToolDisplayMeta(tool, true);
			toolLines.push({
				line: fillRow(`  ${caret} ${statusPart}${paint(displayName, nameColor, PALETTE.bold)}${cleanTarget ? ` ${paint(cleanTarget, PALETTE.ink)}` : ""}`, `${formatCompactToolRightMeta(tool, maxRightSummaryChars)}  `, width),
				checkpointId: ckpt.id, toolIndex: toolIdx, toolToggleRow: true,
			});
			const rc = getToolRailColor(tool.status);
			const rail = paint("│", rc);
			const tee = paint("├─", rc);
			const meta = { checkpointId: ckpt.id, toolIndex: toolIdx, toolToggleRow: false };
			if (tool.children?.length) {
				toolLines.push({ line: `    ${tee} ${paint(`calls (${tool.children.length})`, PALETTE.info, PALETTE.dim)}`, ...meta });
				appendCodemodeChildTreeLines(toolLines, tool.children, { prefix: `    ${rail}  `, width, showCheck: false, meta });
				toolLines.push({ line: `    ${rail}`, ...meta });
			}
			const argsJson = serializeToolArgs(tool.args);
			if (argsJson) {
				toolLines.push({ line: `    ${tee} ${paint("args", PALETTE.info, PALETTE.dim)}`, ...meta });
				const argsRes = highlightRawToolArgsCapped(argsJson, 120);
				appendCappedLines(toolLines, wrapHighlightedLines(argsRes.lines, toolWrapW), `    ${rail}  `, (s) => s, 120, " (r for Raw tab)", meta, argsRes.omittedRawLines);
				toolLines.push({ line: `    ${rail}`, ...meta });
			}
			toolLines.push({ line: `    ${tee} ${paint("output", PALETTE.info, PALETTE.dim)}`, ...meta });
			if (tool.output) {
				const outRes = highlightRawToolOutputCapped(tool, tool.output, 160);
				appendCappedLines(toolLines, wrapHighlightedLines(outRes.lines, toolOutWrapW), `    ${rail}  `, (s) => applyToolOutputBg(s, toolOutBoxW, toolOutputBg), 160, " (r for Raw tab)", meta, outRes.omittedRawLines);
			} else {
				toolLines.push({ line: `    ${rail}  ${paint("(no text output)", PALETTE.inkMuted, PALETTE.italic)}`, ...meta });
			}
			toolLines.push({ line: `    ${paint("└─", rc)} ${paint("Space / Enter to collapse", PALETTE.inkMuted, PALETTE.italic)}`, checkpointId: ckpt.id, toolIndex: toolIdx, toolToggleRow: true });
			this.toolBlockCache.set(toolKey, { fp: toolFp, lines: toolLines, bytes: estimateTranscriptBytes(toolLines) });
			for (let i = 0; i < toolLines.length; i++) lines.push(toolLines[i]!);
			prevBlockKind = "tool-expanded";
		};

		const pushAssistantProse = (text: string, isTrailing: boolean) => {
			if (!text) return;
			if (prevBlockKind !== "none") push("");
			for (const ml of markdown.render(text, width, 2, ckpt.streaming && isTrailing)) push(ml);
			prevBlockKind = "prose";
		};

		const pushErrorNotice = (text: string, aborted?: boolean) => {
			if (!text) return;
			if (prevBlockKind !== "none") push("");
			const color = aborted ? PALETTE.inkMuted : PALETTE.danger;
			for (const el of wrapPlain(`${aborted ? "Aborted: " : "Error: "}${text}`, Math.max(10, width - 4))) push(`  ${paint(el, color, aborted ? PALETTE.italic : PALETTE.bold)}`);
			prevBlockKind = "prose";
		};

		if (ckpt.userBash) {
			if (ckpt.assistantText) pushAssistantProse(ckpt.assistantText, true);
		} else {
			walkCheckpointTimeline(ckpt, true, { onTool: pushCompactTool, onAssistant: pushAssistantProse, onError: pushErrorNotice });
		}
		appendStreamingStatus(lines, ckpt, width, activeTool, prevBlockKind !== "none", false);
		return lines;
	}

	private buildRawBodyLines(ckpt: Checkpoint, width: number, markdown: TranscriptMarkdownRenderer, toolOutputBg: string, activeTool: ToolCallRecord | undefined, glyphSig: string): TranscriptLine[] {
		const g = getGlyphs();
		const lines: TranscriptLine[] = [];
		const push = (line: string) => lines.push({ line, checkpointId: ckpt.id });
		const innerWrapW = Math.max(10, width - 6);
		const rawOutBoxW = Math.max(8, width - 6);
		const rawOutWrapW = Math.max(6, rawOutBoxW - 2);

		if (ckpt.tokensUsed !== undefined || ckpt.costUsd !== undefined || ckpt.cacheReadTokens !== undefined || ckpt.cacheWriteTokens !== undefined) {
			const usageParts: string[] = [];
			if (ckpt.tokensUsed !== undefined) usageParts.push(paint(`tokens: ${ckpt.tokensUsed.toLocaleString()}`, PALETTE.inkMuted));
			if (ckpt.costUsd !== undefined) usageParts.push(paint(`cost: $${ckpt.costUsd.toFixed(4)}`, PALETTE.inkMuted));
			const cr = ckpt.cacheReadTokens ?? 0;
			const cw = ckpt.cacheWriteTokens ?? 0;
			if (cr > 0 || cw > 0) {
				const denom = (ckpt.inputTokens ?? 0) + cr + cw;
				const hitPct = denom > 0 ? Math.round((cr / denom) * 100) : 0;
				const hitCol = ckpt.cacheMiss || hitPct < 40 ? PALETTE.danger : hitPct < 75 ? PALETTE.accent : PALETTE.success;
				const savingsTag = ckpt.cacheSavingsUsd && ckpt.cacheSavingsUsd > 0 ? `, saved ${formatSavingsUsd(ckpt.cacheSavingsUsd)}` : "";
				usageParts.push(`${paint(`cache: ${hitPct}% hit`, hitCol)}${paint(` (${formatCacheReadWriteCompact(cr, cw)}${savingsTag})`, PALETTE.inkMuted)}`);
			}
			if (ckpt.cacheMiss) usageParts.push(paint(`!cache miss${ckpt.cacheBreakDetail ? ` · ${ckpt.cacheBreakDetail}` : ""}`, PALETTE.danger, PALETTE.bold));
			push(`  ${usageParts.join(paint(" · ", PALETTE.border))}`);
		}

		if (ckpt.userPrompt.trim().length > 0) {
			appendPromptLines(lines, ckpt.userPrompt, width, ckpt.id);
			push("");
		}
		if (ckpt.summary) {
			for (const l of wrapPlain(ckpt.summary, innerWrapW)) push(`  ${paint("│", PALETTE.info)} ${paint(l, PALETTE.accent, PALETTE.italic)}`);
			push("");
		}

		const meta = { checkpointId: ckpt.id };
		walkCheckpointTimeline(ckpt, false, {
			onThinking: (text) => {
				push(`  ${paint(`${g.diamond} Thinking`, PALETTE.accent, PALETTE.bold)}`);
				for (const tl of wrapPlain(text, innerWrapW)) push(`  ${paint("│", PALETTE.border)} ${paint(tl, PALETTE.inkMuted, PALETTE.italic)}`);
				push("");
			},
			onTool: (tool, toolIdx) => {
				const toolKey = `r:${ckpt.id}:${tool.id}:${width}:${tool.expanded ? 1 : 0}:${toolOutputBg}`;
				const toolFp = fingerprintToolBlock(tool, toolIdx, glyphSig);
				const cachedTool = this.toolBlockCache.get(toolKey);
				if (cachedTool && cachedTool.fp === toolFp) {
					for (let i = 0; i < cachedTool.lines.length; i++) lines.push(cachedTool.lines[i]!);
					return;
				}
				const toolLines: TranscriptLine[] = [];
				const pushTool = (line: string) => toolLines.push({ line, checkpointId: ckpt.id });
				const statusColor = getToolStatusColor(tool.status);
				const { displayName, nameColor } = getToolDisplayMeta(tool, false);
				const glyph = tool.status === "error" ? g.cross : tool.status === "cancelled" ? "○" : tool.status === "running" ? g.diamond : g.check;
				const durCompact = formatDurationCompact(tool.durationMs);
				const rail = paint("│", getToolRailColor(tool.status));
				pushTool(fillRow(`  ${paint(glyph, statusColor, PALETTE.bold)} ${paint(displayName, nameColor, PALETTE.bold)} ${paint(tool.target, PALETTE.accent)}`, `${paint(`${tool.status}${durCompact ? ` · ${durCompact}` : ""}`, statusColor)}  `, width));
				if (tool.children?.length) {
					pushTool(`  ${rail} ${paint(`calls (${tool.children.length}):`, PALETTE.info, PALETTE.dim)}`);
					appendCodemodeChildTreeLines(toolLines, tool.children, { prefix: `  ${rail} `, width, showCheck: true, meta });
				}
				const argsJson = serializeToolArgs(tool.args);
				if (argsJson) {
					pushTool(`  ${rail} ${paint("args:", PALETTE.info, PALETTE.dim)}`);
					appendCappedLines(toolLines, wrapHighlightedLines(highlightRawToolArgs(argsJson), innerWrapW), `  ${rail} `, (s) => s, undefined, "", meta);
				}
				pushTool(`  ${rail} ${paint("output:", PALETTE.info, PALETTE.dim)}`);
				if (tool.output) {
					appendCappedLines(toolLines, wrapHighlightedLines(highlightRawToolOutput(tool, tool.output), rawOutWrapW), `  ${rail} `, (s) => applyToolOutputBg(s, rawOutBoxW, toolOutputBg), undefined, "", meta);
				} else pushTool(`  ${rail} ${paint("(no text output)", PALETTE.inkMuted, PALETTE.italic)}`);
				pushTool("");
				this.toolBlockCache.set(toolKey, { fp: toolFp, lines: toolLines, bytes: estimateTranscriptBytes(toolLines) });
				for (let i = 0; i < toolLines.length; i++) lines.push(toolLines[i]!);
			},
			onAssistant: (text, isTrailing) => {
				if (!text) return;
				push(`  ${paint(`${g.diamond} Assistant`, PALETTE.success, PALETTE.bold)}`);
				for (const ml of markdown.render(text, width, 2, ckpt.streaming && isTrailing)) push(ml);
				if (!isTrailing) push("");
			},
			onError: (text, aborted) => {
				if (!text) return;
				const color = aborted ? PALETTE.inkMuted : PALETTE.danger;
				push(`  ${paint(`${g.diamond} ${aborted ? "Aborted" : "Error"}`, color, PALETTE.bold)}`);
				for (const el of wrapPlain(text, innerWrapW)) push(`  ${paint("│", color)} ${paint(el, color)}`);
				push("");
			},
		});

		appendStreamingStatus(lines, ckpt, width, activeTool, false, true);
		return lines;
	}
}

export function formatRawCheckpointText(ckpt: Checkpoint): string {
	const parts: string[] = [`${ckpt.id} · ${ckpt.title}`];
	if (ckpt.userPrompt.trim()) parts.push(`USER:\n${ckpt.userPrompt}`);
	if (ckpt.summary) parts.push(`SUMMARY:\n${ckpt.summary}`);
	walkCheckpointTimeline(ckpt, false, {
		onThinking: (text) => parts.push(`THINKING:\n${text}`),
		onTool: (tool) => {
			const argsJson = serializeToolArgs(tool.args);
			parts.push([`TOOL: ${tool.name} (${tool.status}) ${tool.target}`, ...(argsJson ? [`ARGS:\n${argsJson}`] : []), `OUTPUT:\n${tool.output || "(no text output)"}`].join("\n"));
		},
		onAssistant: (text) => { if (text) parts.push(`ASSISTANT:\n${text}`); },
		onError: (text, aborted) => { if (text) parts.push(`${aborted ? "ABORTED" : "ERROR"}:\n${text}`); },
	});
	return parts.join("\n\n");
}

export function buildToolsLines(ckpt: Checkpoint, width: number, out: TranscriptLine[], theme?: { getBgAnsi?: (color: "toolPendingBg") => string }): void {
	const toolOutputBg = resolveToolOutputBg(theme);
	const g = getGlyphs();
	const glyphSig = `${g.caretDown}${g.caretRight}`;
	const cacheKey = `${ckpt.id}:${width}:${toolOutputBg}:${glyphSig}`;
	const fp = ckpt.version !== undefined
		? `v:${ckpt.version}:${getToolsExpandedSig(ckpt.tools)}`
		: `h:${ckpt.tools.map((t, i) => fingerprintToolBlock(t, i, glyphSig)).join("|")}`;
	const cached = toolsLinesCache.get(cacheKey);
	if (cached && cached.fp === fp) {
		for (let i = 0; i < cached.lines.length; i++) out.push(cached.lines[i]!);
		return;
	}
	const built: TranscriptLine[] = [];
	const toolsOutBoxW = Math.max(8, width - 6);
	const toolsOutWrapW = Math.max(6, toolsOutBoxW - 2);
	if (ckpt.tools.length === 0) {
		built.push({ line: "" }, { line: paint(`  No tool calls in ${ckpt.id}.`, PALETTE.inkMuted) });
	} else {
		for (let idx = 0; idx < ckpt.tools.length; idx++) {
			const tool = ckpt.tools[idx]!;
			const { displayName, nameColor } = getToolDisplayMeta(tool, false);
			built.push({
				line: fillRow(`  ${paint(tool.expanded ? g.caretDown : g.caretRight, PALETTE.inkMuted)} ${paint(displayName, nameColor, PALETTE.bold)} ${paint(tool.target, PALETTE.ink)}`, `${paint(tool.summary, getToolStatusColor(tool.status))}  `, width),
				toolIndex: idx,
			});
			if (tool.children?.length) {
				appendCodemodeChildTreeLines(built, tool.children, { prefix: "    ", width, maxVisible: tool.expanded ? undefined : 8, showCheck: false, meta: { toolIndex: idx } });
			}
			if (tool.output) {
				const maxLines = tool.expanded ? 40 : 4;
				const outRes = highlightRawToolOutputCapped(tool, tool.output, maxLines);
				appendCappedLines(built, wrapHighlightedLines(outRes.lines, toolsOutWrapW), "    ", (s) => applyToolOutputBg(s, toolsOutBoxW, toolOutputBg), maxLines, tool.expanded ? "" : " (Space expand)", {}, outRes.omittedRawLines);
			} else built.push({ line: `    ${paint("(no text output)", PALETTE.inkMuted, PALETTE.italic)}` });
			built.push({ line: "" });
		}
	}
	toolsLinesCache.set(cacheKey, { fp, lines: built, bytes: estimateTranscriptBytes(built) });
	for (let i = 0; i < built.length; i++) out.push(built[i]!);
}

export function buildThinkingLines(ckpt: Checkpoint, width: number, out: TranscriptLine[]): void {
	const cacheKey = `${ckpt.id}:${width}`;
	const fp = ckpt.version !== undefined ? `v:${ckpt.version}` : `h:${ckpt.thinkingText.length}:${hashDualFnv1a(ckpt.thinkingText)}`;
	const cached = thinkingLinesCache.get(cacheKey);
	if (cached && cached.fp === fp && cached.thinkingText === ckpt.thinkingText) {
		for (let i = 0; i < cached.lines.length; i++) out.push(cached.lines[i]!);
		return;
	}
	const built: TranscriptLine[] = [{ line: "" }];
	if (!ckpt.thinkingText) {
		built.push({ line: paint(`  No thinking trace in ${ckpt.id}.`, PALETTE.inkMuted) });
	} else {
		for (const l of wrapPlain(ckpt.thinkingText, Math.max(10, width - 4))) built.push({ line: `  ${paint(l, PALETTE.inkMuted)}` });
	}
	thinkingLinesCache.set(cacheKey, { fp, lines: built, bytes: estimateTranscriptBytes(built), thinkingText: ckpt.thinkingText });
	for (let i = 0; i < built.length; i++) out.push(built[i]!);
}
