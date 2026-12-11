import { PALETTE, fillRow, formatRelativeAge, padRight, paint, wrapPlain } from "./ansi.ts";
import { isAskUserQuestionTool } from "./ask-user-question.ts";
import type { TranscriptMarkdownRenderer } from "./markdown.ts";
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

export function formatDiffLine(dl: DiffHunkLine, width: number): string {
	const ln = dl.lineNo !== undefined ? String(dl.lineNo).padStart(4, " ") : "    ";
	if (dl.kind === "hunk") {
		return padRight(`  ${paint(dl.text, PALETTE.info)}`, width);
	}
	if (dl.kind === "add") {
		return padRight(`  ${paint(ln, PALETTE.inkMuted)} ${paint(dl.text, PALETTE.success)}`, width);
	}
	if (dl.kind === "del") {
		return padRight(`  ${paint(ln, PALETTE.inkMuted)} ${paint(dl.text, PALETTE.danger)}`, width);
	}
	return padRight(`  ${paint(ln, PALETTE.inkMuted)} ${paint(dl.text, PALETTE.inkMuted)}`, width);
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
	private readonly maxEntries = 128;

	clear(): void {
		this.bodyCache.clear();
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
		const body = tool.output || "(no text output)";
		for (const l of wrapPlain(body, Math.max(10, width - 6)).slice(0, tool.expanded ? 40 : 4)) {
			out.push({ line: `    ${paint(l, PALETTE.inkMuted)}` });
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
