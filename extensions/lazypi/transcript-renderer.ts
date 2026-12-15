import { visibleWidth } from "@earendil-works/pi-tui";
import { PALETTE, fillRow, formatRelativeAge, padRight, paint, wrapPlain } from "./ansi.ts";
import { isAskUserQuestionTool } from "./ask-user-question.ts";
import type { TranscriptMarkdownRenderer } from "./markdown.ts";
import { highlightRawToolArgs, highlightRawToolOutput } from "./raw-highlight.ts";
import type { Checkpoint, DiffHunkLine, FileDiffRecord, ToolCallRecord } from "./types.ts";

export interface TranscriptLine {
	line: string;
	checkpointId?: string;
	toolIndex?: number;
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

export function wrapDiffLine(dl: DiffHunkLine, width: number, gutterWidth = 4): string[] {
	const expanded = dl.text.replace(/\t/g, "  ");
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
	const sign = hasSign ? expanded[0]! : " ";
	const body = hasSign ? expanded.slice(1) : expanded;

	// Prefix layout: " " + ln(gw) + " " + sign(1)  =>  gw + 3 chars
	const bodyWidth = Math.max(6, width - (gw + 3));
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

interface CachedBody {
	width: number;
	streaming: boolean;
	livePhase: Checkpoint["livePhase"];
	userPrompt: string;
	summary: string | undefined;
	assistantText: string;
	thinkingText: string;
	activeToolName: string | undefined;
	activeToolTarget: string | undefined;
	activeToolSummary: string | undefined;
	lines: TranscriptLine[];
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
	streaming: boolean;
	livePhase: Checkpoint["livePhase"];
	userPrompt: string;
	summary: string | undefined;
	assistantText: string;
	thinkingText: string;
	tokensUsed: number | undefined;
	costUsd: number | undefined;
	tools: RawToolSnapshot[];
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

function matchesCachedRawBody(
	cached: CachedRawBody,
	ckpt: Checkpoint,
	width: number,
	toolSnaps: readonly RawToolSnapshot[],
): boolean {
	if (
		cached.width !== width ||
		cached.streaming !== ckpt.streaming ||
		cached.livePhase !== ckpt.livePhase ||
		cached.userPrompt !== ckpt.userPrompt ||
		cached.summary !== ckpt.summary ||
		cached.assistantText !== ckpt.assistantText ||
		cached.thinkingText !== ckpt.thinkingText ||
		cached.tokensUsed !== ckpt.tokensUsed ||
		cached.costUsd !== ckpt.costUsd ||
		cached.tools.length !== toolSnaps.length
	) {
		return false;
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
	activeTool: ToolCallRecord | undefined,
): boolean {
	return (
		cached.width === width &&
		cached.streaming === ckpt.streaming &&
		cached.livePhase === ckpt.livePhase &&
		cached.userPrompt === ckpt.userPrompt &&
		cached.summary === ckpt.summary &&
		cached.assistantText === ckpt.assistantText &&
		cached.thinkingText === ckpt.thinkingText &&
		cached.activeToolName === activeTool?.name &&
		cached.activeToolTarget === activeTool?.target &&
		cached.activeToolSummary === activeTool?.summary
	);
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
		const glyph = ckpt.pinned ? "★ " : ckpt.streaming ? "◆ " : "";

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
		if (ckpt.tools.length > 0) {
			metaParts.push(
				paint(`${ckpt.tools.length} ${ckpt.tools.length === 1 ? "tool" : "tools"}`, PALETTE.inkMuted),
			);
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
		const activeTool = getActiveRunningTool(ckpt);
		const cached = this.bodyCache.get(ckpt.id);
		if (cached && matchesCachedBody(cached, ckpt, width, activeTool)) {
			return cached.lines;
		}

		const lines: TranscriptLine[] = [];
		const hasPrompt = ckpt.userPrompt.trim().length > 0;

		if (hasPrompt) {
			const wrappedPrompt = wrapPlain(ckpt.userPrompt, Math.max(10, width - 6));
			const bar = paint("  ▎", PALETTE.accent, PALETTE.bold);
			const promptChevron = paint("❯ ", PALETTE.accent, PALETTE.bold);
			for (let i = 0; i < Math.min(6, wrappedPrompt.length); i++) {
				const lead = i === 0 ? promptChevron : "  ";
				lines.push({
					line: `${bar} ${lead}${paint(wrappedPrompt[i] ?? "", PALETTE.info, PALETTE.bold)}`,
					checkpointId: ckpt.id,
				});
			}
			lines.push({ line: "", checkpointId: ckpt.id });
		}

		if (ckpt.summary) {
			for (const l of wrapPlain(ckpt.summary, Math.max(10, width - 6))) {
				lines.push({
					line: `  ${paint("▎", PALETTE.info)} ${paint(l, PALETTE.accent, PALETTE.italic)}`,
					checkpointId: ckpt.id,
				});
			}
			lines.push({ line: "", checkpointId: ckpt.id });
		}

		if (ckpt.assistantText) {
			const mdLines = markdown.render(ckpt.assistantText, width, 2, ckpt.streaming);
			for (const ml of mdLines) {
				lines.push({ line: ml, checkpointId: ckpt.id });
			}
		}

		if (ckpt.streaming) {
			const phase = ckpt.livePhase ?? (ckpt.assistantText ? "text" : "thinking");
			if (phase === "thinking" && ckpt.thinkingText) {
				if (ckpt.assistantText) lines.push({ line: "", checkpointId: ckpt.id });
				lines.push({
					line: `  ${paint("◆ Thinking…", PALETTE.accent, PALETTE.bold)}`,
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
				lines.push({
					line: `  ${paint("◆ Waiting for your answer…", PALETTE.accent, PALETTE.bold)}`,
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
					? `◆ Running ${activeTool.name}${activeTool.target && activeTool.target !== activeTool.name ? ` ${activeTool.target}` : ""}…`
					: "◆ Running tool…";
				lines.push({
					line: `  ${paint(liveLabel, PALETTE.info, PALETTE.bold)}`,
					checkpointId: ckpt.id,
				});
			} else if (ckpt.assistantText) {
				lines.push({
					line: `  ${paint("◆ Streaming…", PALETTE.success)}`,
					checkpointId: ckpt.id,
				});
			} else {
				lines.push({
					line: `  ${paint("◆ Generating response…", PALETTE.success, PALETTE.bold)}`,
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
			streaming: ckpt.streaming,
			livePhase: ckpt.livePhase,
			userPrompt: ckpt.userPrompt,
			summary: ckpt.summary,
			assistantText: ckpt.assistantText,
			thinkingText: ckpt.thinkingText,
			activeToolName: activeTool?.name,
			activeToolTarget: activeTool?.target,
			activeToolSummary: activeTool?.summary,
			lines,
		});
		return lines;
	}

	private getOrBuildRawBodyLines(
		ckpt: Checkpoint,
		width: number,
		markdown: TranscriptMarkdownRenderer,
	): TranscriptLine[] {
		const toolSnaps = snapshotRawTools(ckpt.tools);
		const cached = this.rawBodyCache.get(ckpt.id);
		if (cached && matchesCachedRawBody(cached, ckpt, width, toolSnaps)) {
			return cached.lines;
		}

		const lines: TranscriptLine[] = [];
		const innerWrapW = Math.max(10, width - 6);
		const toolWrapW = Math.max(10, width - 8);

		if (ckpt.tokensUsed !== undefined || ckpt.costUsd !== undefined) {
			const usageParts: string[] = [];
			if (ckpt.tokensUsed !== undefined) usageParts.push(`tokens: ${ckpt.tokensUsed.toLocaleString()}`);
			if (ckpt.costUsd !== undefined) usageParts.push(`cost: $${ckpt.costUsd.toFixed(4)}`);
			lines.push({
				line: `  ${paint(usageParts.join(" · "), PALETTE.inkMuted)}`,
				checkpointId: ckpt.id,
			});
		}

		if (ckpt.userPrompt.trim().length > 0) {
			const wrappedPrompt = wrapPlain(ckpt.userPrompt, innerWrapW);
			const bar = paint("  ▎", PALETTE.accent, PALETTE.bold);
			const promptChevron = paint("❯ ", PALETTE.accent, PALETTE.bold);
			for (let i = 0; i < wrappedPrompt.length; i++) {
				const lead = i === 0 ? promptChevron : "  ";
				lines.push({
					line: `${bar} ${lead}${paint(wrappedPrompt[i] ?? "", PALETTE.info, PALETTE.bold)}`,
					checkpointId: ckpt.id,
				});
			}
			lines.push({ line: "", checkpointId: ckpt.id });
		}

		if (ckpt.summary) {
			for (const l of wrapPlain(ckpt.summary, innerWrapW)) {
				lines.push({
					line: `  ${paint("▎", PALETTE.info)} ${paint(l, PALETTE.accent, PALETTE.italic)}`,
					checkpointId: ckpt.id,
				});
			}
			lines.push({ line: "", checkpointId: ckpt.id });
		}

		if (ckpt.thinkingText) {
			lines.push({
				line: `  ${paint("◆ THINKING", PALETTE.accent, PALETTE.bold)}`,
				checkpointId: ckpt.id,
			});
			for (const tl of wrapPlain(ckpt.thinkingText, innerWrapW)) {
				lines.push({
					line: `  ${paint("│", PALETTE.border)} ${paint(tl, PALETTE.inkMuted, PALETTE.italic)}`,
					checkpointId: ckpt.id,
				});
			}
			lines.push({ line: "", checkpointId: ckpt.id });
		}

		for (let idx = 0; idx < ckpt.tools.length; idx++) {
			const tool = ckpt.tools[idx]!;
			const snap = toolSnaps[idx]!;
			const statusColor = getToolStatusColor(tool.status);
			const isAsk = isAskUserQuestionTool(tool.name);
			const displayName = isAsk ? "Ask" : tool.name;
			const nameColor = isAsk ? PALETTE.accent : PALETTE.info;
			const glyph =
				tool.status === "error"
					? "✗"
					: tool.status === "cancelled"
						? "○"
						: tool.status === "running"
							? "◆"
							: "✓";
			const dur = tool.durationMs !== undefined ? ` · ${tool.durationMs}ms` : "";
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
		}

		if (ckpt.assistantText) {
			lines.push({
				line: `  ${paint("◆ ASSISTANT", PALETTE.success, PALETTE.bold)}`,
				checkpointId: ckpt.id,
			});
			const mdLines = markdown.render(ckpt.assistantText, width, 2, ckpt.streaming);
			for (const ml of mdLines) {
				lines.push({ line: ml, checkpointId: ckpt.id });
			}
		}

		if (ckpt.streaming) {
			const phase = ckpt.livePhase ?? (ckpt.assistantText ? "text" : "thinking");
			const activeTool = getActiveRunningTool(ckpt);
			if (phase === "waiting_user") {
				lines.push({
					line: `  ${paint("◆ Waiting for your answer…", PALETTE.accent, PALETTE.bold)}`,
					checkpointId: ckpt.id,
				});
			} else if (phase === "tool") {
				const liveLabel = activeTool
					? `◆ Running ${activeTool.name}${activeTool.target && activeTool.target !== activeTool.name ? ` ${activeTool.target}` : ""}…`
					: "◆ Running tool…";
				lines.push({
					line: `  ${paint(liveLabel, PALETTE.info, PALETTE.bold)}`,
					checkpointId: ckpt.id,
				});
			} else if (phase === "thinking") {
				lines.push({
					line: `  ${paint("◆ Thinking…", PALETTE.accent, PALETTE.bold)}`,
					checkpointId: ckpt.id,
				});
			} else if (ckpt.assistantText) {
				lines.push({
					line: `  ${paint("◆ Streaming…", PALETTE.success)}`,
					checkpointId: ckpt.id,
				});
			} else {
				lines.push({
					line: `  ${paint("◆ Generating response…", PALETTE.success, PALETTE.bold)}`,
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
			streaming: ckpt.streaming,
			livePhase: ckpt.livePhase,
			userPrompt: ckpt.userPrompt,
			summary: ckpt.summary,
			assistantText: ckpt.assistantText,
			thinkingText: ckpt.thinkingText,
			tokensUsed: ckpt.tokensUsed,
			costUsd: ckpt.costUsd,
			tools: toolSnaps,
			lines,
		});
		return lines;
	}
}

export function formatRawCheckpointText(ckpt: Checkpoint): string {
	const parts: string[] = [`${ckpt.id} · ${ckpt.title}`];
	if (ckpt.userPrompt.trim()) parts.push(`USER:\n${ckpt.userPrompt}`);
	if (ckpt.summary) parts.push(`SUMMARY:\n${ckpt.summary}`);
	if (ckpt.thinkingText) parts.push(`THINKING:\n${ckpt.thinkingText}`);
	for (const tool of ckpt.tools) {
		const argsJson = serializeToolArgs(tool.args);
		const lines = [`TOOL: ${tool.name} (${tool.status}) ${tool.target}`];
		if (argsJson) lines.push(`ARGS:\n${argsJson}`);
		lines.push(`OUTPUT:\n${tool.output || "(no text output)"}`);
		parts.push(lines.join("\n"));
	}
	if (ckpt.assistantText) parts.push(`ASSISTANT:\n${ckpt.assistantText}`);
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
				`  ${paint(tool.expanded ? "▾" : "▸", PALETTE.inkMuted)} ${paint(displayName, nameColor, PALETTE.bold)} ${paint(tool.target, PALETTE.ink)}`,
				`${paint(tool.summary, statusColor)}  `,
				width,
			),
			toolIndex: idx,
		});
		const maxLines = tool.expanded ? 40 : 4;
		if (tool.output) {
			const highlighted = highlightRawToolOutput(tool, tool.output);
			let emitted = 0;
			for (const hl of highlighted) {
				if (emitted >= maxLines) break;
				for (const l of wrapPlain(hl, Math.max(10, width - 6))) {
					if (emitted >= maxLines) break;
					out.push({ line: `    ${l}` });
					emitted++;
				}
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
