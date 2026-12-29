import { truncateToWidth, visibleWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import { formatCacheBreakLabel, formatCacheReadWriteCompact, formatSavingsUsd } from "./cache-telemetry.ts";
import { PALETTE, fillRow, formatRelativeAge, padRight, paint, sanitizeTerminalLine, stripForcedBg, wrapPlain } from "./ansi.ts";
import { isAskUserQuestionTool } from "./ask-user-question.ts";
import { formatDurationCompact, formatUserBashSummary } from "./checkpoints.ts";
import type { TranscriptMarkdownRenderer } from "./markdown.ts";
import {
	type DiffHighlightBg,
	applyDiffRowBg,
	highlightRawToolArgs,
	highlightRawToolOutput,
	resolveDiffHighlightBg,
} from "./raw-highlight.ts";
import { formatPromptForDisplay } from "./skill-tags.ts";
import { getGlyphs } from "./terminal.ts";
import type {
	Checkpoint,
	DiffHunkLine,
	FileDiffRecord,
	RawTimelineEntry,
	ToolCallRecord,
	UserBashRecord,
} from "./types.ts";

export interface TranscriptLine {
	line: string;
	checkpointId?: string;
	toolIndex?: number;
	/** True on clickable toggle rows (header/footer) of a tool call; false on expanded body rows. */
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
		// Advance by code points until adding the next code point would exceed safeW display columns
		let end = pos;
		let cols = 0;
		let lastBreak = -1;
		const minBreakCols = Math.max(1, Math.floor(safeW * 0.35));
		while (end < text.length) {
			const cp = text.codePointAt(end)!;
			const charLen = cp > 0xffff ? 2 : 1;
			const ch = text.slice(end, end + charLen);
			const cw = Math.max(0, visibleWidth(ch));
			if (cols + cw > safeW && end > pos) break;
			cols += cw;
			end += charLen;
			if (
				cols >= minBreakCols &&
				(ch === " " || ch === "," || ch === "/" || ch === "(" || ch === ";")
			) {
				lastBreak = end;
			}
		}
		if (end === pos) end = Math.min(text.length, pos + 1);
		const splitAt = lastBreak > pos ? lastBreak : end;
		chunks.push(text.slice(pos, splitAt));
		pos = splitAt;
	}
	return chunks;
}

export function wrapDiffLine(
	dl: DiffHunkLine,
	width: number,
	gutterWidth = 4,
	highlightedBody?: string,
	diffBg?: DiffHighlightBg,
): string[] {
	const expanded = dl.text.replace(/\r/g, "").replace(/\t/g, "  ");
	if (dl.kind === "hunk") {
		const chunks = wrapPlainTextChunks(expanded, Math.max(6, width - 2));
		return chunks.map((chunk) => padRight(`  ${paint(chunk, PALETTE.info)}`, width));
	}

	const gw = Math.max(4, gutterWidth);
	const ln = dl.lineNo !== undefined ? String(dl.lineNo).padStart(gw, " ") : " ".repeat(gw);
	const blankLn = " ".repeat(gw);
	const color =
		dl.kind === "add"
			? PALETTE.success
			: dl.kind === "del"
				? PALETTE.danger
				: PALETTE.inkMuted;

	// Separate the 1-char diff sign (+/-/space) so wrapped continuation rows align directly under code
	const hasSign =
		expanded.startsWith("+") || expanded.startsWith("-") || expanded.startsWith(" ");
	const sign = hasSign ? expanded[0]! : dl.kind === "add" ? "+" : dl.kind === "del" ? "-" : " ";
	const body = hasSign ? expanded.slice(1) : expanded;

	// Prefix layout: " " + ln(gw) + " " + sign(1)  =>  gw + 3 chars
	const bodyWidth = Math.max(6, width - (gw + 3));

	if (highlightedBody !== undefined) {
		const safeHl = stripForcedBg(sanitizeTerminalLine(highlightedBody));
		const wrapped = safeHl.length > 0 ? wrapTextWithAnsi(safeHl, bodyWidth) : [""];
		const chunks = wrapped.length > 0 ? wrapped : [""];
		const lnStyled = paint(
			ln,
			dl.kind === "add" ? PALETTE.success : dl.kind === "del" ? PALETTE.danger : PALETTE.inkMuted,
		);
		const signStyled =
			dl.kind === "add"
				? paint("+", PALETTE.success, PALETTE.bold)
				: dl.kind === "del"
					? paint("-", PALETTE.danger, PALETTE.bold)
					: " ";
		const bg = diffBg ?? resolveDiffHighlightBg();
		const rowBg = dl.kind === "add" ? bg.addBg : dl.kind === "del" ? bg.delBg : "";
		return chunks.map((chunk, idx) => {
			const safeChunk = `${truncateToWidth(chunk, bodyWidth, "")}\x1b[0m`;
			const padded =
				idx === 0
					? padRight(` ${lnStyled} ${signStyled}${safeChunk}`, width)
					: padRight(` ${blankLn}  ${safeChunk}`, width);
			return rowBg ? applyDiffRowBg(padded, rowBg) : padded;
		});
	}

	const chunks = wrapPlainTextChunks(body, bodyWidth);
	return chunks.map((chunk, idx) => {
		if (idx === 0) {
			return padRight(` ${paint(ln, PALETTE.inkMuted)} ${paint(`${sign}${chunk}`, color)}`, width);
		}
		return padRight(` ${blankLn} ${paint(` ${chunk}`, color)}`, width);
	});
}

export function formatDiffLine(dl: DiffHunkLine, width: number, gutterWidth = 4): string {
	return wrapDiffLine(dl, width, gutterWidth)[0] ?? padRight("", width);
}

function getToolStatusColor(status: ToolCallRecord["status"]): string {
	if (status === "error") return PALETTE.danger;
	if (status === "cancelled") return PALETTE.inkMuted;
	if (status === "running") return PALETTE.accent;
	return PALETTE.success;
}

function getActiveRunningTool(ckpt: Checkpoint): ToolCallRecord | undefined {
	if (!ckpt.streaming) return undefined;
	for (let i = ckpt.tools.length - 1; i >= 0; i--) {
		const t = ckpt.tools[i]!;
		if (t.status === "running") return t;
	}
	return undefined;
}

interface BodyToolSnapshot {
	id: string;
	name: string;
	target: string;
	status: ToolCallRecord["status"];
	summary: string;
	durationMs: number | undefined;
	expanded: boolean;
	output: string | undefined;
	argsJson: string | undefined;
}

interface CachedBody {
	width: number;
	glyphSig: string;
	streaming: boolean;
	livePhase: Checkpoint["livePhase"];
	userPrompt: string;
	summary: string | undefined;
	assistantText: string;
	thinkingText: string;
	activeToolName: string | undefined;
	activeToolTarget: string | undefined;
	activeToolSummary: string | undefined;
	userBashStatus: UserBashRecord["status"] | undefined;
	userBashOutput: string | undefined;
	userBashExitCode: number | undefined;
	userBashCancelled: boolean | undefined;
	userBashTruncated: boolean | undefined;
	userBashFullOutputPath: string | undefined;
	userBashFullOutputError: string | undefined;
	userBashDurationMs: number | undefined;
	userBashExcluded: boolean | undefined;
	tools: BodyToolSnapshot[];
	timeline: RawTimelineEntry[];
	lines: TranscriptLine[];
}

function snapshotBodyTools(tools: readonly ToolCallRecord[]): BodyToolSnapshot[] {
	return tools.map((t) => ({
		id: t.id,
		name: t.name,
		target: t.target,
		status: t.status,
		summary: t.summary,
		durationMs: t.durationMs,
		expanded: t.expanded,
		output: t.expanded ? t.output : undefined,
		argsJson: t.expanded ? serializeToolArgs(t.args) : undefined,
	}));
}

interface RawToolSnapshot {
	id: string;
	name: string;
	status: ToolCallRecord["status"];
	target: string;
	summary: string;
	durationMs: number | undefined;
	output: string;
	argsJson: string;
}

interface CachedRawBody {
	width: number;
	glyphSig: string;
	streaming: boolean;
	livePhase: Checkpoint["livePhase"];
	userPrompt: string;
	summary: string | undefined;
	assistantText: string;
	thinkingText: string;
	tokensUsed: number | undefined;
	costUsd: number | undefined;
	cacheReadTokens: number | undefined;
	cacheWriteTokens: number | undefined;
	cacheMiss: boolean | undefined;
	tools: RawToolSnapshot[];
	timeline: RawTimelineEntry[];
	lines: TranscriptLine[];
}

function serializeToolArgs(args: Record<string, unknown> | undefined): string {
	if (!args) return "";
	try {
		const keys = Object.keys(args);
		if (keys.length === 0) return "";
		return JSON.stringify(args, null, 2);
	} catch {
		return String(args);
	}
}

function snapshotRawTools(tools: readonly ToolCallRecord[]): RawToolSnapshot[] {
	return tools.map((t) => ({
		id: t.id,
		name: t.name,
		status: t.status,
		target: t.target,
		summary: t.summary,
		durationMs: t.durationMs,
		output: t.output,
		argsJson: serializeToolArgs(t.args),
	}));
}

function snapshotTimeline(timeline: readonly RawTimelineEntry[] | undefined): RawTimelineEntry[] {
	if (!timeline || timeline.length === 0) return [];
	return timeline.map((e) => ({ ...e }));
}

function matchesCachedRawBody(
	cached: CachedRawBody,
	ckpt: Checkpoint,
	width: number,
	glyphSig: string,
	toolSnaps: readonly RawToolSnapshot[],
	timelineSnaps: readonly RawTimelineEntry[],
): boolean {
	if (
		cached.width !== width ||
		cached.glyphSig !== glyphSig ||
		cached.streaming !== ckpt.streaming ||
		cached.livePhase !== ckpt.livePhase ||
		cached.userPrompt !== ckpt.userPrompt ||
		cached.summary !== ckpt.summary ||
		cached.assistantText !== ckpt.assistantText ||
		cached.thinkingText !== ckpt.thinkingText ||
		cached.tokensUsed !== ckpt.tokensUsed ||
		cached.costUsd !== ckpt.costUsd ||
		cached.cacheReadTokens !== ckpt.cacheReadTokens ||
		cached.cacheWriteTokens !== ckpt.cacheWriteTokens ||
		cached.cacheMiss !== ckpt.cacheMiss ||
		cached.tools.length !== toolSnaps.length ||
		cached.timeline.length !== timelineSnaps.length
	) {
		return false;
	}
	for (let i = 0; i < timelineSnaps.length; i++) {
		const a = cached.timeline[i]!;
		const b = timelineSnaps[i]!;
		if (a.kind !== b.kind) return false;
		if (a.kind === "tool" && b.kind === "tool") {
			if (a.toolId !== b.toolId) return false;
		} else if (a.kind !== "tool" && b.kind !== "tool") {
			if (a.text !== b.text) return false;
			if (a.kind === "error" && b.kind === "error" && a.aborted !== b.aborted) return false;
		}
	}
	for (let i = 0; i < toolSnaps.length; i++) {
		const a = cached.tools[i]!;
		const b = toolSnaps[i]!;
		if (
			a.id !== b.id ||
			a.name !== b.name ||
			a.status !== b.status ||
			a.target !== b.target ||
			a.summary !== b.summary ||
			a.durationMs !== b.durationMs ||
			a.output !== b.output ||
			a.argsJson !== b.argsJson
		) {
			return false;
		}
	}
	return true;
}

function matchesCachedBody(
	cached: CachedBody,
	ckpt: Checkpoint,
	width: number,
	glyphSig: string,
	activeTool: ToolCallRecord | undefined,
	toolSnaps: readonly BodyToolSnapshot[],
	timelineSnaps: readonly RawTimelineEntry[],
): boolean {
	const ub = ckpt.userBash;
	if (
		cached.width !== width ||
		cached.glyphSig !== glyphSig ||
		cached.streaming !== ckpt.streaming ||
		cached.livePhase !== ckpt.livePhase ||
		cached.userPrompt !== ckpt.userPrompt ||
		cached.summary !== ckpt.summary ||
		cached.assistantText !== ckpt.assistantText ||
		cached.thinkingText !== ckpt.thinkingText ||
		cached.activeToolName !== activeTool?.name ||
		cached.activeToolTarget !== activeTool?.target ||
		cached.activeToolSummary !== activeTool?.summary ||
		cached.userBashStatus !== ub?.status ||
		cached.userBashOutput !== ub?.output ||
		cached.userBashExitCode !== ub?.exitCode ||
		cached.userBashCancelled !== ub?.cancelled ||
		cached.userBashTruncated !== ub?.truncated ||
		cached.userBashFullOutputPath !== ub?.fullOutputPath ||
		cached.userBashFullOutputError !== ub?.fullOutputError ||
		cached.userBashDurationMs !== ub?.durationMs ||
		cached.userBashExcluded !== ub?.excludeFromContext ||
		cached.tools.length !== toolSnaps.length ||
		cached.timeline.length !== timelineSnaps.length
	) {
		return false;
	}
	for (let i = 0; i < timelineSnaps.length; i++) {
		const a = cached.timeline[i]!;
		const b = timelineSnaps[i]!;
		if (a.kind !== b.kind) return false;
		if (a.kind === "tool" && b.kind === "tool") {
			if (a.toolId !== b.toolId) return false;
		} else if (a.kind !== "tool" && b.kind !== "tool") {
			if (a.text !== b.text) return false;
			if (a.kind === "error" && b.kind === "error" && a.aborted !== b.aborted) return false;
		}
	}
	for (let i = 0; i < toolSnaps.length; i++) {
		const a = cached.tools[i]!;
		const b = toolSnaps[i]!;
		if (
			a.id !== b.id ||
			a.name !== b.name ||
			a.target !== b.target ||
			a.status !== b.status ||
			a.summary !== b.summary ||
			a.durationMs !== b.durationMs ||
			a.expanded !== b.expanded ||
			a.output !== b.output ||
			a.argsJson !== b.argsJson
		) {
			return false;
		}
	}
	return true;
}

const COMPACT_TOOL_MAX_ARGS_LINES = 120;
const COMPACT_TOOL_MAX_OUTPUT_LINES = 160;

function formatCompactToolRightMeta(tool: ToolCallRecord, maxSummaryChars = 26): string {
	const durCompact = formatDurationCompact(tool.durationMs);
	const rawSummary = (tool.summary ?? "").replace(/\s+/g, " ").trim();

	// Highlight diff stat summaries (`+18 -6` or `+18 -6 · 12ms`) with semantic green/red colors
	const diffMatch = /^\+(\d+)\s+-(\d+)(?:\s*·\s*(.+))?$/.exec(rawSummary);
	if (diffMatch) {
		const addPart = paint(`+${diffMatch[1]}`, PALETTE.success);
		const delPart = paint(`-${diffMatch[2]}`, PALETTE.danger);
		const durPart = durCompact
			? paint(` · ${durCompact}`, PALETTE.inkMuted)
			: diffMatch[3]
				? paint(` · ${diffMatch[3].trim()}`, PALETTE.inkMuted)
				: "";
		return `${addPart} ${delPart}${durPart}`;
	}

	if (tool.status === "running") {
		const label = rawSummary || "running…";
		const clipped =
			label.length > maxSummaryChars ? `${label.slice(0, maxSummaryChars - 1)}…` : label;
		return paint(clipped, PALETTE.accent);
	}

	if (tool.status === "cancelled") {
		return paint(durCompact ? `cancelled · ${durCompact}` : "cancelled", PALETTE.inkMuted);
	}

	// Strip trailing ` · 123ms` since we format duration cleanly ourselves
	const cleaned = rawSummary.replace(/\s*·\s*\d+(?:\.\d+)?m?s$/i, "").trim();
	const color = tool.status === "error" ? PALETTE.danger : PALETTE.inkMuted;

	// For read tools, show clean line count instead of a chopped line of source code
	const lowerName = tool.name.toLowerCase();
	if (
		tool.status === "ok" &&
		(lowerName === "read" || lowerName === "read_file") &&
		tool.output &&
		!cleaned.startsWith("[")
	) {
		const trimmedOut = tool.output.replace(/\r\n?/g, "\n").replace(/\n+$/, "");
		const lineCount = trimmedOut ? trimmedOut.split("\n").length : 0;
		const linesLabel = `${lineCount} ${lineCount === 1 ? "line" : "lines"}`;
		return durCompact
			? `${paint(linesLabel, PALETTE.inkMuted)}${paint(` · ${durCompact}`, PALETTE.inkMuted)}`
			: paint(linesLabel, PALETTE.inkMuted);
	}

	if (!cleaned || cleaned.toLowerCase() === "done") {
		if (durCompact) return paint(durCompact, color);
		return paint(tool.status === "error" ? "error" : "ok", color);
	}

	const clipped =
		cleaned.length > maxSummaryChars ? `${cleaned.slice(0, maxSummaryChars - 1)}…` : cleaned;
	if (durCompact) {
		return `${paint(clipped, color)}${paint(` · ${durCompact}`, PALETTE.inkMuted)}`;
	}
	return paint(clipped, color);
}

function getToolDisplayMeta(tool: ToolCallRecord): {
	displayName: string;
	nameColor: string;
	cleanTarget: string;
} {
	const isAsk = isAskUserQuestionTool(tool.name);
	const isSub = tool.name === "subagent" || tool.name === "subagent_resume";
	const displayName = isAsk ? "Ask" : tool.name;
	const nameColor = isAsk ? PALETTE.accent : isSub ? PALETTE.magenta : PALETTE.info;
	const rawTarget = (tool.target ?? "").replace(/\s+/g, " ").trim();
	const cleanTarget =
		rawTarget && rawTarget.toLowerCase() !== tool.name.toLowerCase() ? rawTarget : "";
	return { displayName, nameColor, cleanTarget };
}

/**
 * Caches rendered transcript bodies per checkpoint so scrolling and live streaming only
 * render changed/active checkpoints instead of rebuilding all checkpoints every frame.
 */
export class TranscriptSectionCache {
	private bodyCache = new Map<string, CachedBody>();
	private rawBodyCache = new Map<string, CachedRawBody>();
	private readonly maxEntries = 128;

	clear(): void {
		this.bodyCache.clear();
		this.rawBodyCache.clear();
	}

	buildRawTranscriptLines(
		allCheckpoints: readonly Checkpoint[],
		selectedCheckpointId: string | undefined,
		width: number,
		markdown: TranscriptMarkdownRenderer,
		out: TranscriptLine[],
	): TranscriptAnchor[] {
		const now = Date.now();
		const anchors: TranscriptAnchor[] = [];

		for (let i = 0; i < allCheckpoints.length; i++) {
			const ckpt = allCheckpoints[i]!;
			if (i > 0) {
				out.push({ line: "" });
			}
			const startLine = out.length;
			const isCurrent = ckpt.id === selectedCheckpointId;
			this.appendHeaderLines(ckpt, isCurrent, width, now, out);
			const bodyLines = this.getOrBuildRawBodyLines(ckpt, width, markdown);
			for (let j = 0; j < bodyLines.length; j++) {
				out.push(bodyLines[j]!);
			}
			const endLine = Math.max(startLine, out.length - 1);
			anchors.push({ checkpointId: ckpt.id, startLine, endLine });
		}

		return anchors;
	}

	buildFullTranscriptLines(
		allCheckpoints: readonly Checkpoint[],
		selectedCheckpointId: string | undefined,
		width: number,
		markdown: TranscriptMarkdownRenderer,
		out: TranscriptLine[],
	): TranscriptAnchor[] {
		const now = Date.now();
		const anchors: TranscriptAnchor[] = [];

		for (let i = 0; i < allCheckpoints.length; i++) {
			const ckpt = allCheckpoints[i]!;
			if (i > 0) {
				out.push({ line: "" });
			}
			const startLine = out.length;
			const isCurrent = ckpt.id === selectedCheckpointId;
			this.appendHeaderLines(ckpt, isCurrent, width, now, out);
			const bodyLines = this.getOrBuildBodyLines(ckpt, width, markdown);
			for (let j = 0; j < bodyLines.length; j++) {
				out.push(bodyLines[j]!);
			}
			const endLine = Math.max(startLine, out.length - 1);
			anchors.push({ checkpointId: ckpt.id, startLine, endLine });
		}

		return anchors;
	}

	private appendHeaderLines(
		ckpt: Checkpoint,
		isCurrent: boolean,
		width: number,
		now: number,
		out: TranscriptLine[],
	): void {
		let dAdd = 0;
		let dDel = 0;
		for (let i = 0; i < ckpt.diffs.length; i++) {
			dAdd += ckpt.diffs[i]!.added;
			dDel += ckpt.diffs[i]!.removed;
		}
		const g = getGlyphs();
		const glyph = ckpt.pinned ? `${g.star} ` : ckpt.streaming ? `${g.diamond} ` : "";

		const idPaint = isCurrent
			? paint(`${glyph}${ckpt.id}`, PALETTE.accent, PALETTE.bold)
			: paint(`${glyph}${ckpt.id}`, PALETTE.info, PALETTE.bold);
		const metaParts: string[] = [];
		if (dAdd > 0 || dDel > 0) {
			metaParts.push(`${paint(`+${dAdd}`, PALETTE.success)} ${paint(`-${dDel}`, PALETTE.danger)}`);
		}
		if (ckpt.diffs.length > 0) {
			metaParts.push(
				paint(`${ckpt.diffs.length} ${ckpt.diffs.length === 1 ? "file" : "files"}`, PALETTE.inkMuted),
			);
		}
		if (ckpt.userBash) {
			const ub = ckpt.userBash;
			const badgeColor =
				ub.status === "running"
					? PALETTE.info
					: ub.status === "error"
						? PALETTE.danger
						: ub.status === "cancelled"
							? PALETTE.inkMuted
							: PALETTE.success;
			const icon =
				ub.status === "running"
					? g.diamond
					: ub.status === "error"
						? g.cross
						: ub.status === "cancelled"
							? g.cross
							: g.check;
			metaParts.push(paint(`${icon} ${formatUserBashSummary(ub)}`, badgeColor, PALETTE.bold));
			if (ub.excludeFromContext) {
				metaParts.push(paint("excluded", PALETTE.inkMuted));
			}
		} else if (ckpt.tools.length > 0) {
			metaParts.push(
				paint(`${ckpt.tools.length} ${ckpt.tools.length === 1 ? "tool" : "tools"}`, PALETTE.inkMuted),
			);
		}
		if (ckpt.cacheMiss) {
			const reasonTag = ckpt.cacheBreakReason ? ` (${formatCacheBreakLabel(ckpt.cacheBreakReason)})` : "";
			metaParts.push(paint(`!cache miss${reasonTag}`, PALETTE.danger, PALETTE.bold));
		}
		metaParts.push(paint(formatRelativeAge(ckpt.createdAt, now), PALETTE.inkMuted));
		const metaLine = metaParts.join(paint(" · ", PALETTE.border));
		const hasPrompt = ckpt.userPrompt.trim().length > 0;
		const showHeaderTitle = ckpt.explicitTitle || !hasPrompt;

		if (showHeaderTitle) {
			out.push({
				line: `  ${idPaint}  ${paint(ckpt.title, isCurrent ? PALETTE.accent : PALETTE.ink, PALETTE.bold)}`,
				checkpointId: ckpt.id,
			});
			out.push({ line: `  ${metaLine}`, checkpointId: ckpt.id });
		} else {
			out.push({
				line: `  ${idPaint}  ${metaLine}`,
				checkpointId: ckpt.id,
			});
		}
		out.push({
			line: `  ${paint("─".repeat(Math.max(4, width - 4)), isCurrent ? PALETTE.accent : PALETTE.border)}`,
			checkpointId: ckpt.id,
		});
	}

	private getOrBuildBodyLines(
		ckpt: Checkpoint,
		width: number,
		markdown: TranscriptMarkdownRenderer,
	): TranscriptLine[] {
		const g = getGlyphs();
		const glyphSig = `${g.diamond}${g.promptChevron}${g.leftBarThin}${g.check}${g.cross}${g.caretRight}${g.caretDown}`;
		const activeTool = getActiveRunningTool(ckpt);
		const toolSnaps = snapshotBodyTools(ckpt.tools);
		const timelineSnaps = snapshotTimeline(ckpt.timeline);
		const cached = this.bodyCache.get(ckpt.id);
		if (cached && matchesCachedBody(cached, ckpt, width, glyphSig, activeTool, toolSnaps, timelineSnaps)) {
			return cached.lines;
		}

		const lines: TranscriptLine[] = [];
		const displayPrompt = formatPromptForDisplay(ckpt.userPrompt);
		const hasPrompt = displayPrompt.trim().length > 0;

		if (hasPrompt) {
			const wrappedPrompt = wrapPlain(displayPrompt, Math.max(10, width - 4));
			const promptChevron = paint(`${g.promptChevron} `, PALETTE.accent, PALETTE.bold);
			for (let i = 0; i < Math.min(6, wrappedPrompt.length); i++) {
				const lead = i === 0 ? promptChevron : "  ";
				lines.push({
					line: `  ${lead}${paint(wrappedPrompt[i] ?? "", PALETTE.info, PALETTE.bold)}`,
					checkpointId: ckpt.id,
				});
			}
			lines.push({ line: "", checkpointId: ckpt.id });
		}

		if (ckpt.summary) {
			for (const l of wrapPlain(ckpt.summary, Math.max(10, width - 6))) {
				lines.push({
					line: `  ${paint("│", PALETTE.info)} ${paint(l, PALETTE.accent, PALETTE.italic)}`,
					checkpointId: ckpt.id,
				});
			}
			lines.push({ line: "", checkpointId: ckpt.id });
		}

		if (ckpt.userBash) {
			const ub = ckpt.userBash;
			const innerWrapW = Math.max(10, width - 6);
			const cleanOut = ub.output.replace(/\r\n/g, "\n").replace(/\r/g, "\n").replace(/\n+$/, "");

			if (ub.status !== "running") {
				const dur = formatDurationCompact(ub.durationMs);
				const durPart = dur ? ` · ${dur}` : "";
				let statusLabel: string;
				let statusColor: string;
				if (ub.status === "cancelled" || ub.cancelled) {
					statusLabel = `${g.cross} Command cancelled${dur ? ` (${dur})` : ""}`;
					statusColor = PALETTE.inkMuted;
				} else if (ub.status === "error") {
					const codePart = ub.exitCode !== undefined ? `exit ${ub.exitCode}${durPart}` : (dur || "failed");
					statusLabel = `${g.cross} Command failed (${codePart})`;
					statusColor = PALETTE.danger;
				} else {
					statusLabel = `${g.check} Ran command (exit ${ub.exitCode ?? 0}${durPart})`;
					statusColor = PALETTE.success;
				}
				const exclSuffix = ub.excludeFromContext
					? paint(" · not sent to model", PALETTE.inkMuted)
					: "";
				lines.push({
					line: `  ${paint(statusLabel, statusColor, PALETTE.bold)}${exclSuffix}`,
					checkpointId: ckpt.id,
				});
			}

			if (cleanOut.length > 0) {
				const wrappedOut = wrapPlain(cleanOut, innerWrapW);
				const maxLines = ub.status === "running" ? 24 : 80;
				const visibleOut =
					wrappedOut.length > maxLines ? wrappedOut.slice(-maxLines) : wrappedOut;
				if (wrappedOut.length > maxLines) {
					lines.push({
						line: `  ${paint("│", PALETTE.border)} ${paint(`… ${wrappedOut.length - maxLines} earlier lines (see Raw tab for full output)`, PALETTE.inkMuted, PALETTE.italic)}`,
						checkpointId: ckpt.id,
					});
				}
				for (const ol of visibleOut) {
					lines.push({
						line: `  ${paint("│", PALETTE.border)} ${paint(ol, PALETTE.inkSecondary)}`,
						checkpointId: ckpt.id,
					});
				}
			} else if (ub.status !== "running") {
				lines.push({
					line: `  ${paint("(no output)", PALETTE.inkMuted, PALETTE.italic)}`,
					checkpointId: ckpt.id,
				});
			}

			if (ub.truncated) {
				const note = ub.fullOutputPath
					? `Output truncated · full log: ${ub.fullOutputPath}`
					: ub.fullOutputError
						? `Output truncated (${ub.fullOutputError})`
						: "Output truncated";
				lines.push({
					line: `  ${paint(note, PALETTE.inkMuted, PALETTE.italic)}`,
					checkpointId: ckpt.id,
				});
			}
		}

		// Render compact collapsible tool calls interleaved chronologically with assistant prose
		const toolWrapW = Math.max(10, width - 9);
		const maxRightSummaryChars = width < 72 ? 16 : width < 96 ? 22 : 28;
		let prevBlockKind: "none" | "prose" | "tool-collapsed" | "tool-expanded" = "none";

		const pushCompactTool = (tool: ToolCallRecord, toolIdx: number, snap: BodyToolSnapshot) => {
			if (prevBlockKind === "prose" || prevBlockKind === "tool-expanded") {
				lines.push({ line: "", checkpointId: ckpt.id });
			}
			const statusColor = getToolStatusColor(tool.status);
			const statusGlyph =
				tool.status === "error"
					? g.cross
					: tool.status === "cancelled"
						? "○"
						: tool.status === "running"
							? g.diamond
							: g.check;
			const caret = tool.expanded
				? paint(g.caretDown, PALETTE.accent, PALETTE.bold)
				: paint(g.caretRight, PALETTE.inkMuted);
			const { displayName, nameColor, cleanTarget } = getToolDisplayMeta(tool);
			const targetPart = cleanTarget ? ` ${paint(cleanTarget, PALETTE.ink)}` : "";
			const rightMeta = formatCompactToolRightMeta(tool, maxRightSummaryChars);

			lines.push({
				line: fillRow(
					`  ${caret} ${paint(statusGlyph, statusColor, PALETTE.bold)} ${paint(displayName, nameColor, PALETTE.bold)}${targetPart}`,
					`${rightMeta}  `,
					width,
				),
				checkpointId: ckpt.id,
				toolIndex: toolIdx,
				toolToggleRow: true,
			});

			if (!tool.expanded) {
				prevBlockKind = "tool-collapsed";
				return;
			}

			const railColor =
				tool.status === "error"
					? PALETTE.danger
					: tool.status === "running"
						? PALETTE.accent
						: PALETTE.border;
			const rail = paint("│", railColor);
			const tee = paint("├─", railColor);
			const elbow = paint("└─", railColor);

			if (snap.argsJson) {
				lines.push({
					line: `    ${tee} ${paint("args", PALETTE.info, PALETTE.dim)}`,
					checkpointId: ckpt.id,
					toolIndex: toolIdx,
					toolToggleRow: false,
				});
				const highlightedArgs = highlightRawToolArgs(snap.argsJson);
				const wrappedArgs: string[] = [];
				for (const hl of highlightedArgs) {
					for (const al of wrapPlain(hl, toolWrapW)) {
						wrappedArgs.push(al);
					}
				}
				const argsShown = Math.min(COMPACT_TOOL_MAX_ARGS_LINES, wrappedArgs.length);
				for (let j = 0; j < argsShown; j++) {
					lines.push({
						line: `    ${rail}  ${wrappedArgs[j]!}`,
						checkpointId: ckpt.id,
						toolIndex: toolIdx,
						toolToggleRow: false,
					});
				}
				if (wrappedArgs.length > argsShown) {
					const rem = wrappedArgs.length - argsShown;
					lines.push({
						line: `    ${rail}  ${paint(`… +${rem} more ${rem === 1 ? "line" : "lines"} (r for Raw tab)`, PALETTE.inkMuted, PALETTE.italic)}`,
						checkpointId: ckpt.id,
						toolIndex: toolIdx,
						toolToggleRow: false,
					});
				}
			}

			lines.push({
				line: `    ${tee} ${paint("output", PALETTE.info, PALETTE.dim)}`,
				checkpointId: ckpt.id,
				toolIndex: toolIdx,
				toolToggleRow: false,
			});
			if (tool.output) {
				const highlightedOut = highlightRawToolOutput(tool, tool.output);
				const wrappedOut: string[] = [];
				for (const hl of highlightedOut) {
					for (const ol of wrapPlain(hl, toolWrapW)) {
						wrappedOut.push(ol);
					}
				}
				const outShown = Math.min(COMPACT_TOOL_MAX_OUTPUT_LINES, wrappedOut.length);
				for (let j = 0; j < outShown; j++) {
					lines.push({
						line: `    ${rail}  ${wrappedOut[j]!}`,
						checkpointId: ckpt.id,
						toolIndex: toolIdx,
						toolToggleRow: false,
					});
				}
				if (wrappedOut.length > outShown) {
					const rem = wrappedOut.length - outShown;
					lines.push({
						line: `    ${rail}  ${paint(`… +${rem} more ${rem === 1 ? "line" : "lines"} (r for Raw tab)`, PALETTE.inkMuted, PALETTE.italic)}`,
						checkpointId: ckpt.id,
						toolIndex: toolIdx,
						toolToggleRow: false,
					});
				}
			} else {
				lines.push({
					line: `    ${rail}  ${paint("(no text output)", PALETTE.inkMuted, PALETTE.italic)}`,
					checkpointId: ckpt.id,
					toolIndex: toolIdx,
					toolToggleRow: false,
				});
			}

			lines.push({
				line: `    ${elbow} ${paint("Space / Enter to collapse", PALETTE.inkMuted, PALETTE.italic)}`,
				checkpointId: ckpt.id,
				toolIndex: toolIdx,
				toolToggleRow: true,
			});
			prevBlockKind = "tool-expanded";
		};

		const pushAssistantProse = (text: string, isTrailing: boolean) => {
			if (!text) return;
			if (prevBlockKind !== "none") {
				lines.push({ line: "", checkpointId: ckpt.id });
			}
			const mdLines = markdown.render(text, width, 2, ckpt.streaming && isTrailing);
			for (const ml of mdLines) {
				lines.push({ line: ml, checkpointId: ckpt.id });
			}
			prevBlockKind = "prose";
		};

		const pushErrorNotice = (text: string, aborted?: boolean) => {
			if (!text) return;
			if (prevBlockKind !== "none") {
				lines.push({ line: "", checkpointId: ckpt.id });
			}
			const color = aborted ? PALETTE.inkMuted : PALETTE.danger;
			const prefix = aborted ? "Aborted: " : "Error: ";
			const wrapped = wrapPlain(`${prefix}${text}`, Math.max(10, width - 4));
			for (const el of wrapped) {
				lines.push({
					line: `  ${paint(el, color, aborted ? PALETTE.italic : PALETTE.bold)}`,
					checkpointId: ckpt.id,
				});
			}
			prevBlockKind = "prose";
		};

		if (ckpt.userBash) {
			if (ckpt.assistantText) {
				pushAssistantProse(ckpt.assistantText, true);
			}
		} else if (ckpt.tools.length > 0 && timelineSnaps.length > 0) {
			const toolIdxById = new Map<string, number>();
			for (let idx = 0; idx < ckpt.tools.length; idx++) {
				toolIdxById.set(ckpt.tools[idx]!.id, idx);
			}
			const renderedToolIds = new Set<string>();
			let renderedAssistantOrError = false;
			let lastAssistantTimelineIdx = -1;
			for (let i = 0; i < timelineSnaps.length; i++) {
				if (timelineSnaps[i]!.kind === "assistant") lastAssistantTimelineIdx = i;
			}
			for (let i = 0; i < timelineSnaps.length; i++) {
				const entry = timelineSnaps[i]!;
				if (entry.kind === "tool") {
					const idx = toolIdxById.get(entry.toolId);
					if (idx !== undefined && !renderedToolIds.has(entry.toolId)) {
						renderedToolIds.add(entry.toolId);
						pushCompactTool(ckpt.tools[idx]!, idx, toolSnaps[idx]!);
					}
				} else if (entry.kind === "assistant") {
					renderedAssistantOrError = true;
					pushAssistantProse(entry.text, i === lastAssistantTimelineIdx);
				} else if (entry.kind === "error") {
					renderedAssistantOrError = true;
					pushErrorNotice(entry.text, entry.aborted);
				}
			}
			for (let idx = 0; idx < ckpt.tools.length; idx++) {
				const tool = ckpt.tools[idx]!;
				if (!renderedToolIds.has(tool.id)) {
					pushCompactTool(tool, idx, toolSnaps[idx]!);
				}
			}
			if (!renderedAssistantOrError && ckpt.assistantText) {
				pushAssistantProse(ckpt.assistantText, true);
			}
		} else {
			for (let idx = 0; idx < ckpt.tools.length; idx++) {
				pushCompactTool(ckpt.tools[idx]!, idx, toolSnaps[idx]!);
			}
			if (ckpt.assistantText) {
				pushAssistantProse(ckpt.assistantText, true);
			}
		}

		if (ckpt.streaming) {
			const phase = ckpt.livePhase ?? (ckpt.assistantText ? "text" : "thinking");
			if (phase === "bash") {
				const cmd = ckpt.userBash?.command ?? activeTool?.target ?? "";
				const prefix = ckpt.userBash?.excludeFromContext ? "!!" : "!";
				const liveLabel = cmd
					? `${g.diamond} Running ${prefix}${cmd}…`
					: `${g.diamond} Running bash command…`;
				lines.push({
					line: `  ${paint(liveLabel, PALETTE.info, PALETTE.bold)}`,
					checkpointId: ckpt.id,
				});
			} else if (phase === "thinking" && ckpt.thinkingText) {
				if (prevBlockKind !== "none") lines.push({ line: "", checkpointId: ckpt.id });
				lines.push({
					line: `  ${paint(`${g.diamond} Thinking…`, PALETTE.accent, PALETTE.bold)}`,
					checkpointId: ckpt.id,
				});
				const thoughtLines = wrapPlain(ckpt.thinkingText, Math.max(10, width - 6)).slice(-3);
				for (const tl of thoughtLines) {
					lines.push({
						line: `  ${paint("│", PALETTE.border)} ${paint(tl, PALETTE.inkMuted, PALETTE.italic)}`,
						checkpointId: ckpt.id,
					});
				}
			} else if (phase === "waiting_user") {
				if (prevBlockKind !== "none") lines.push({ line: "", checkpointId: ckpt.id });
				lines.push({
					line: `  ${paint(`${g.diamond} Waiting for your answer…`, PALETTE.accent, PALETTE.bold)}`,
					checkpointId: ckpt.id,
				});
				if (activeTool && isAskUserQuestionTool(activeTool.name)) {
					lines.push({
						line: fillRow(
							`  ${paint("Ask", PALETTE.accent, PALETTE.bold)} ${paint(activeTool.target, PALETTE.ink)}`,
							`${paint(activeTool.summary, PALETTE.accent)}  `,
							width,
						),
						checkpointId: ckpt.id,
					});
				}
			} else if (phase === "tool") {
				const liveLabel = activeTool
					? `${g.diamond} Running ${activeTool.name}${activeTool.target && activeTool.target !== activeTool.name ? ` ${activeTool.target}` : ""}…`
					: `${g.diamond} Running tool…`;
				lines.push({
					line: `  ${paint(liveLabel, PALETTE.info, PALETTE.bold)}`,
					checkpointId: ckpt.id,
				});
			} else if (ckpt.assistantText) {
				lines.push({
					line: `  ${paint(`${g.diamond} Streaming…`, PALETTE.success)}`,
					checkpointId: ckpt.id,
				});
			} else {
				lines.push({
					line: `  ${paint(`${g.diamond} Generating response…`, PALETTE.success, PALETTE.bold)}`,
					checkpointId: ckpt.id,
				});
			}
		}

		if (!this.bodyCache.has(ckpt.id) && this.bodyCache.size >= this.maxEntries) {
			const oldest = this.bodyCache.keys().next().value;
			if (oldest !== undefined) this.bodyCache.delete(oldest);
		}
		this.bodyCache.set(ckpt.id, {
			width,
			glyphSig,
			streaming: ckpt.streaming,
			livePhase: ckpt.livePhase,
			userPrompt: ckpt.userPrompt,
			summary: ckpt.summary,
			assistantText: ckpt.assistantText,
			thinkingText: ckpt.thinkingText,
			activeToolName: activeTool?.name,
			activeToolTarget: activeTool?.target,
			activeToolSummary: activeTool?.summary,
			userBashStatus: ckpt.userBash?.status,
			userBashOutput: ckpt.userBash?.output,
			userBashExitCode: ckpt.userBash?.exitCode,
			userBashCancelled: ckpt.userBash?.cancelled,
			userBashTruncated: ckpt.userBash?.truncated,
			userBashFullOutputPath: ckpt.userBash?.fullOutputPath,
			userBashFullOutputError: ckpt.userBash?.fullOutputError,
			userBashDurationMs: ckpt.userBash?.durationMs,
			userBashExcluded: ckpt.userBash?.excludeFromContext,
			tools: toolSnaps,
			timeline: timelineSnaps,
			lines,
		});
		return lines;
	}

	private getOrBuildRawBodyLines(
		ckpt: Checkpoint,
		width: number,
		markdown: TranscriptMarkdownRenderer,
	): TranscriptLine[] {
		const g = getGlyphs();
		const glyphSig = `${g.diamond}${g.promptChevron}${g.leftBarThin}${g.check}${g.cross}`;
		const toolSnaps = snapshotRawTools(ckpt.tools);
		const timelineSnaps = snapshotTimeline(ckpt.timeline);
		const cached = this.rawBodyCache.get(ckpt.id);
		if (cached && matchesCachedRawBody(cached, ckpt, width, glyphSig, toolSnaps, timelineSnaps)) {
			return cached.lines;
		}

		const lines: TranscriptLine[] = [];
		const innerWrapW = Math.max(10, width - 6);
		const toolWrapW = Math.max(10, width - 8);

		if (
			ckpt.tokensUsed !== undefined ||
			ckpt.costUsd !== undefined ||
			ckpt.cacheReadTokens !== undefined ||
			ckpt.cacheWriteTokens !== undefined
		) {
			const usageParts: string[] = [];
			if (ckpt.tokensUsed !== undefined) usageParts.push(paint(`tokens: ${ckpt.tokensUsed.toLocaleString()}`, PALETTE.inkMuted));
			if (ckpt.costUsd !== undefined) usageParts.push(paint(`cost: $${ckpt.costUsd.toFixed(4)}`, PALETTE.inkMuted));
			const cr = ckpt.cacheReadTokens ?? 0;
			const cw = ckpt.cacheWriteTokens ?? 0;
			const ci = ckpt.inputTokens ?? 0;
			if (cr > 0 || cw > 0) {
				const denom = ci + cr + cw;
				const hitPct = denom > 0 ? Math.round((cr / denom) * 100) : 0;
				const hitCol = ckpt.cacheMiss || hitPct < 40 ? PALETTE.danger : hitPct < 75 ? PALETTE.accent : PALETTE.success;
				const savingsTag =
					ckpt.cacheSavingsUsd && ckpt.cacheSavingsUsd > 0
						? `, saved ${formatSavingsUsd(ckpt.cacheSavingsUsd)}`
						: "";
				usageParts.push(
					`${paint(`cache: ${hitPct}% hit`, hitCol)}${paint(` (${formatCacheReadWriteCompact(cr, cw)}${savingsTag})`, PALETTE.inkMuted)}`,
				);
			}
			if (ckpt.cacheMiss) {
				usageParts.push(
					paint(
						`!cache miss${ckpt.cacheBreakDetail ? ` · ${ckpt.cacheBreakDetail}` : ""}`,
						PALETTE.danger,
						PALETTE.bold,
					),
				);
			}
			lines.push({
				line: `  ${usageParts.join(paint(" · ", PALETTE.border))}`,
				checkpointId: ckpt.id,
			});
		}

		if (ckpt.userPrompt.trim().length > 0) {
			const wrappedPrompt = wrapPlain(ckpt.userPrompt, Math.max(10, width - 4));
			const promptChevron = paint(`${g.promptChevron} `, PALETTE.accent, PALETTE.bold);
			for (let i = 0; i < wrappedPrompt.length; i++) {
				const lead = i === 0 ? promptChevron : "  ";
				lines.push({
					line: `  ${lead}${paint(wrappedPrompt[i] ?? "", PALETTE.info, PALETTE.bold)}`,
					checkpointId: ckpt.id,
				});
			}
			lines.push({ line: "", checkpointId: ckpt.id });
		}

		if (ckpt.summary) {
			for (const l of wrapPlain(ckpt.summary, innerWrapW)) {
				lines.push({
					line: `  ${paint("│", PALETTE.info)} ${paint(l, PALETTE.accent, PALETTE.italic)}`,
					checkpointId: ckpt.id,
				});
			}
			lines.push({ line: "", checkpointId: ckpt.id });
		}

		const pushThinkingBlock = (text: string) => {
			if (!text) return;
			lines.push({
				line: `  ${paint(`${g.diamond} Thinking`, PALETTE.accent, PALETTE.bold)}`,
				checkpointId: ckpt.id,
			});
			for (const tl of wrapPlain(text, innerWrapW)) {
				lines.push({
					line: `  ${paint("│", PALETTE.border)} ${paint(tl, PALETTE.inkMuted, PALETTE.italic)}`,
					checkpointId: ckpt.id,
				});
			}
			lines.push({ line: "", checkpointId: ckpt.id });
		};

		const pushToolBlock = (tool: ToolCallRecord, snap: RawToolSnapshot) => {
			const statusColor = getToolStatusColor(tool.status);
			const isAsk = isAskUserQuestionTool(tool.name);
			const displayName = isAsk ? "Ask" : tool.name;
			const nameColor = isAsk ? PALETTE.accent : PALETTE.info;
			const glyph =
				tool.status === "error"
					? g.cross
					: tool.status === "cancelled"
						? "○"
						: tool.status === "running"
							? g.diamond
							: g.check;
			const durCompact = formatDurationCompact(tool.durationMs);
			const dur = durCompact ? ` · ${durCompact}` : "";
			const railColor =
				tool.status === "error"
					? PALETTE.danger
					: tool.status === "running"
						? PALETTE.accent
						: PALETTE.border;
			const rail = paint("│", railColor);
			lines.push({
				line: fillRow(
					`  ${paint(glyph, statusColor, PALETTE.bold)} ${paint(displayName, nameColor, PALETTE.bold)} ${paint(tool.target, PALETTE.accent)}`,
					`${paint(`${tool.status}${dur}`, statusColor)}  `,
					width,
				),
				checkpointId: ckpt.id,
			});
			if (snap.argsJson) {
				lines.push({
					line: `    ${paint("args:", PALETTE.info, PALETTE.dim)}`,
					checkpointId: ckpt.id,
				});
				for (const hl of highlightRawToolArgs(snap.argsJson)) {
					for (const al of wrapPlain(hl, toolWrapW)) {
						lines.push({
							line: `    ${rail} ${al}`,
							checkpointId: ckpt.id,
						});
					}
				}
			}
			lines.push({
				line: `    ${paint("output:", PALETTE.info, PALETTE.dim)}`,
				checkpointId: ckpt.id,
			});
			if (tool.output) {
				for (const hl of highlightRawToolOutput(tool, tool.output)) {
					for (const ol of wrapPlain(hl, toolWrapW)) {
						lines.push({
							line: `    ${rail} ${ol}`,
							checkpointId: ckpt.id,
						});
					}
				}
			} else {
				lines.push({
					line: `    ${rail} ${paint("(no text output)", PALETTE.inkMuted, PALETTE.italic)}`,
					checkpointId: ckpt.id,
				});
			}
			lines.push({ line: "", checkpointId: ckpt.id });
		};

		const pushAssistantBlock = (text: string, isTrailing: boolean) => {
			if (!text) return;
			lines.push({
				line: `  ${paint(`${g.diamond} Assistant`, PALETTE.success, PALETTE.bold)}`,
				checkpointId: ckpt.id,
			});
			const mdLines = markdown.render(text, width, 2, ckpt.streaming && isTrailing);
			for (const ml of mdLines) {
				lines.push({ line: ml, checkpointId: ckpt.id });
			}
			if (!isTrailing) lines.push({ line: "", checkpointId: ckpt.id });
		};

		const pushErrorBlock = (text: string, aborted?: boolean) => {
			if (!text) return;
			const title = aborted ? `${g.diamond} Aborted` : `${g.diamond} Error`;
			const color = aborted ? PALETTE.inkMuted : PALETTE.danger;
			lines.push({
				line: `  ${paint(title, color, PALETTE.bold)}`,
				checkpointId: ckpt.id,
			});
			for (const el of wrapPlain(text, innerWrapW)) {
				lines.push({
					line: `  ${paint("│", color)} ${paint(el, color)}`,
					checkpointId: ckpt.id,
				});
			}
			lines.push({ line: "", checkpointId: ckpt.id });
		};

		if (timelineSnaps.length > 0) {
			const toolById = new Map<string, { tool: ToolCallRecord; snap: RawToolSnapshot }>();
			for (let idx = 0; idx < ckpt.tools.length; idx++) {
				const tool = ckpt.tools[idx]!;
				toolById.set(tool.id, { tool, snap: toolSnaps[idx]! });
			}
			const renderedToolIds = new Set<string>();
			for (let i = 0; i < timelineSnaps.length; i++) {
				const entry = timelineSnaps[i]!;
				if (entry.kind === "thinking") {
					pushThinkingBlock(entry.text);
				} else if (entry.kind === "tool") {
					const pair = toolById.get(entry.toolId);
					if (pair && !renderedToolIds.has(entry.toolId)) {
						renderedToolIds.add(entry.toolId);
						pushToolBlock(pair.tool, pair.snap);
					}
				} else if (entry.kind === "assistant") {
					pushAssistantBlock(entry.text, i === timelineSnaps.length - 1);
				} else if (entry.kind === "error") {
					pushErrorBlock(entry.text, entry.aborted);
				}
			}
			for (let idx = 0; idx < ckpt.tools.length; idx++) {
				const tool = ckpt.tools[idx]!;
				if (!renderedToolIds.has(tool.id)) {
					pushToolBlock(tool, toolSnaps[idx]!);
				}
			}
		} else {
			pushThinkingBlock(ckpt.thinkingText);
			for (let idx = 0; idx < ckpt.tools.length; idx++) {
				pushToolBlock(ckpt.tools[idx]!, toolSnaps[idx]!);
			}
			pushAssistantBlock(ckpt.assistantText, true);
		}

		if (ckpt.streaming) {
			const phase = ckpt.livePhase ?? (ckpt.assistantText ? "text" : "thinking");
			const activeTool = getActiveRunningTool(ckpt);
			if (phase === "waiting_user") {
				lines.push({
					line: `  ${paint(`${g.diamond} Waiting for your answer…`, PALETTE.accent, PALETTE.bold)}`,
					checkpointId: ckpt.id,
				});
			} else if (phase === "tool") {
				const liveLabel = activeTool
					? `${g.diamond} Running ${activeTool.name}${activeTool.target && activeTool.target !== activeTool.name ? ` ${activeTool.target}` : ""}…`
					: `${g.diamond} Running tool…`;
				lines.push({
					line: `  ${paint(liveLabel, PALETTE.info, PALETTE.bold)}`,
					checkpointId: ckpt.id,
				});
			} else if (phase === "thinking") {
				lines.push({
					line: `  ${paint(`${g.diamond} Thinking…`, PALETTE.accent, PALETTE.bold)}`,
					checkpointId: ckpt.id,
				});
			} else if (ckpt.assistantText) {
				lines.push({
					line: `  ${paint(`${g.diamond} Streaming…`, PALETTE.success)}`,
					checkpointId: ckpt.id,
				});
			} else {
				lines.push({
					line: `  ${paint(`${g.diamond} Generating response…`, PALETTE.success, PALETTE.bold)}`,
					checkpointId: ckpt.id,
				});
			}
		}

		if (!this.rawBodyCache.has(ckpt.id) && this.rawBodyCache.size >= this.maxEntries) {
			const oldest = this.rawBodyCache.keys().next().value;
			if (oldest !== undefined) this.rawBodyCache.delete(oldest);
		}
		this.rawBodyCache.set(ckpt.id, {
			width,
			glyphSig,
			streaming: ckpt.streaming,
			livePhase: ckpt.livePhase,
			userPrompt: ckpt.userPrompt,
			summary: ckpt.summary,
			assistantText: ckpt.assistantText,
			thinkingText: ckpt.thinkingText,
			tokensUsed: ckpt.tokensUsed,
			costUsd: ckpt.costUsd,
			cacheReadTokens: ckpt.cacheReadTokens,
			cacheWriteTokens: ckpt.cacheWriteTokens,
			cacheMiss: ckpt.cacheMiss,
			tools: toolSnaps,
			timeline: timelineSnaps,
			lines,
		});
		return lines;
	}
}

export function formatRawCheckpointText(ckpt: Checkpoint): string {
	const parts: string[] = [`${ckpt.id} · ${ckpt.title}`];
	if (ckpt.userPrompt.trim()) parts.push(`USER:\n${ckpt.userPrompt}`);
	if (ckpt.summary) parts.push(`SUMMARY:\n${ckpt.summary}`);
	const formatTool = (tool: ToolCallRecord) => {
		const argsJson = serializeToolArgs(tool.args);
		const lines = [`TOOL: ${tool.name} (${tool.status}) ${tool.target}`];
		if (argsJson) lines.push(`ARGS:\n${argsJson}`);
		lines.push(`OUTPUT:\n${tool.output || "(no text output)"}`);
		return lines.join("\n");
	};
	if (ckpt.timeline && ckpt.timeline.length > 0) {
		const toolMap = new Map(ckpt.tools.map((t) => [t.id, t]));
		const seenTools = new Set<string>();
		for (const entry of ckpt.timeline) {
			if (entry.kind === "thinking" && entry.text) {
				parts.push(`THINKING:\n${entry.text}`);
			} else if (entry.kind === "tool") {
				const t = toolMap.get(entry.toolId);
				if (t && !seenTools.has(t.id)) {
					seenTools.add(t.id);
					parts.push(formatTool(t));
				}
			} else if (entry.kind === "assistant" && entry.text) {
				parts.push(`ASSISTANT:\n${entry.text}`);
			} else if (entry.kind === "error" && entry.text) {
				parts.push(`${entry.aborted ? "ABORTED" : "ERROR"}:\n${entry.text}`);
			}
		}
		for (const tool of ckpt.tools) {
			if (!seenTools.has(tool.id)) parts.push(formatTool(tool));
		}
	} else {
		if (ckpt.thinkingText) parts.push(`THINKING:\n${ckpt.thinkingText}`);
		for (const tool of ckpt.tools) parts.push(formatTool(tool));
		if (ckpt.assistantText) parts.push(`ASSISTANT:\n${ckpt.assistantText}`);
	}
	return parts.join("\n\n");
}

export function buildToolsLines(
	ckpt: Checkpoint,
	width: number,
	out: TranscriptLine[],
): void {
	if (ckpt.tools.length === 0) {
		out.push({ line: "" });
		out.push({
			line: paint(`  No tool calls in ${ckpt.id}.`, PALETTE.inkMuted),
		});
		return;
	}
	for (let idx = 0; idx < ckpt.tools.length; idx++) {
		const tool = ckpt.tools[idx]!;
		const statusColor = getToolStatusColor(tool.status);
		const isAsk = isAskUserQuestionTool(tool.name);
		const displayName = isAsk ? "Ask" : tool.name;
		const nameColor = isAsk ? PALETTE.accent : PALETTE.info;
		out.push({
			line: fillRow(
				`  ${paint(tool.expanded ? getGlyphs().caretDown : getGlyphs().caretRight, PALETTE.inkMuted)} ${paint(displayName, nameColor, PALETTE.bold)} ${paint(tool.target, PALETTE.ink)}`,
				`${paint(tool.summary, statusColor)}  `,
				width,
			),
			toolIndex: idx,
		});
		const maxLines = tool.expanded ? 40 : 4;
		if (tool.output) {
			const highlighted = highlightRawToolOutput(tool, tool.output);
			const wrappedAll: string[] = [];
			for (const hl of highlighted) {
				for (const l of wrapPlain(hl, Math.max(10, width - 6))) {
					wrappedAll.push(l);
				}
			}
			const shown = Math.min(maxLines, wrappedAll.length);
			for (let j = 0; j < shown; j++) {
				out.push({ line: `    ${wrappedAll[j]!}` });
			}
			if (wrappedAll.length > maxLines) {
				const rem = wrappedAll.length - maxLines;
				const cue = tool.expanded
					? `… +${rem} more ${rem === 1 ? "line" : "lines"}`
					: `… +${rem} more ${rem === 1 ? "line" : "lines"} (Space expand)`;
				out.push({ line: `    ${paint(cue, PALETTE.inkMuted, PALETTE.italic)}` });
			}
		} else {
			out.push({ line: `    ${paint("(no text output)", PALETTE.inkMuted, PALETTE.italic)}` });
		}
		out.push({ line: "" });
	}
}

export function buildThinkingLines(
	ckpt: Checkpoint,
	width: number,
	out: TranscriptLine[],
): void {
	if (!ckpt.thinkingText) {
		out.push({ line: "" });
		out.push({
			line: paint(`  No thinking trace in ${ckpt.id}.`, PALETTE.inkMuted),
		});
		return;
	}
	out.push({ line: "" });
	for (const l of wrapPlain(ckpt.thinkingText, Math.max(10, width - 4))) {
		out.push({ line: `  ${paint(l, PALETTE.inkMuted)}` });
	}
}
