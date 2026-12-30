import { CURSOR_MARKER, isKeyRelease, matchesKey, truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import { PALETTE, fillRow, padRight, paint, renderBoxPane, renderInputText, sanitizeTerminalLine, stripForcedBg } from "./ansi.ts";
import { extractPlainMessageText } from "./checkpoints.ts";
import { getVerticalScrollCounts } from "./key-match.ts";
import { TranscriptMarkdownRenderer } from "./markdown.ts";
import {
	STREAM_WAVE_POSITIONS, extractPrintableInput, formatStreamingBadge,
	isKittyKeyRelease, nextCodePointIndex, wrapPromptVisualLines,
} from "./prompt-input.ts";
import { getGlyphs } from "./terminal.ts";
import { type TranscriptLine, TranscriptSectionCache } from "./transcript-renderer.ts";
import type { Checkpoint, RawTimelineEntry, ToolCallRecord } from "./types.ts";
import { HitRegistry, clampIndex, ensureScrollVisible, handleTextFieldKey, type TextFieldState } from "./ui-kit.ts";

export interface ParsedBtwCommand { matched: boolean; question: string; }
export interface BtwMessageLike { role: string; content: unknown; timestamp?: number; }
export interface BtwContextSnapshotInput {
	sessionId?: string;
	threadName?: string;
	messages?: readonly BtwMessageLike[];
	checkpoints?: readonly Checkpoint[];
	cwd?: string;
	maxChars?: number;
	question?: string;
}
export interface BtwCheckpointRef {
	readonly id: string;
	readonly title: string;
	readonly userPrompt: string;
	readonly assistantText: string;
}
export interface BtwContextSnapshot {
	readonly sessionId: string;
	readonly threadName: string;
	readonly cwd: string;
	readonly createdAt: number;
	readonly maxChars: number;
	readonly truncated: boolean;
	readonly summaryText: string;
	readonly referencedCheckpoints: readonly BtwCheckpointRef[];
	readonly messageCount: number;
	readonly checkpointCount: number;
}
export interface BtwTurn {
	id: string;
	question: string;
	answer: string;
	thinkingText?: string;
	tools?: ToolCallRecord[];
	timeline?: RawTimelineEntry[];
	livePhase?: Checkpoint["livePhase"];
	streaming: boolean;
	aborted?: boolean;
	error?: string;
	startedAt: number;
	finishedAt?: number;
}
export type BtwFocusMode = "input" | "answer";
export type BtwViewMode = "raw" | "transcript";
export interface BtwSideChatState {
	sessionId: string;
	open: boolean;
	focus: BtwFocusMode;
	viewMode: BtwViewMode;
	inputValue: string;
	inputCursor: number;
	scrollOffset: number;
	turns: BtwTurn[];
	statusMessage?: string;
	statusKind?: "info" | "success" | "danger";
}
export interface BtwToolStartEvent { id: string; name: string; target: string; args?: Record<string, unknown>; }
export interface BtwToolUpdateEvent { id: string; summary?: string; output?: string; }
export interface BtwToolEndEvent { id: string; status: "ok" | "error" | "cancelled"; summary?: string; output?: string; durationMs?: number; }
export interface BtwAskParams {
	question: string;
	contextSnapshot: BtwContextSnapshot;
	history: readonly BtwTurn[];
	signal: AbortSignal;
	onDelta: (delta: string) => void;
	onThinking?: (delta: string) => void;
	onToolStart?: (tool: BtwToolStartEvent) => void;
	onToolUpdate?: (tool: BtwToolUpdateEvent) => void;
	onToolEnd?: (tool: BtwToolEndEvent) => void;
	onPhase?: (phase: Checkpoint["livePhase"]) => void;
	onStatus?: (message: string | undefined) => void;
}
export type BtwAskFn = (params: BtwAskParams) => Promise<string | void>;
export interface BtwPromoteParams { turns: readonly BtwTurn[]; contextSnapshot: BtwContextSnapshot; seedPrompt: string; }
export type BtwPromoteFn = (params: BtwPromoteParams) => Promise<void> | void;
export type BtwCopyFn = (text: string) => Promise<void> | void;
export type BtwHitAction =
	| { type: "copy" }
	| { type: "promote" }
	| { type: "clear" }
	| { type: "stop" }
	| { type: "close" }
	| { type: "focus_input" }
	| { type: "focus_answer" }
	| { type: "toggle_tool"; turnId: string; toolIndex: number; lineIndex: number };
export interface BtwHitRegion { x: number; y: number; width: number; height: number; action: BtwHitAction; }
export interface BtwRenderOptions { xOffset?: number; yOffset?: number; spinnerFrame?: number; }
export interface BtwMouseEvent { x: number; y: number; button: "left" | "wheel_up" | "wheel_down"; }
export interface BtwOverlayControllerOptions {
	askFn: BtwAskFn;
	copyFn?: BtwCopyFn;
	promoteToForkFn?: BtwPromoteFn;
	getContextInput?: () => BtwContextSnapshotInput;
	onClear?: () => void;
	onStateChange?: () => void;
	onBackgroundComplete?: (turn: BtwTurn) => void;
	env?: NodeJS.ProcessEnv;
}

const DEFAULT_MAX_CONTEXT_CHARS = 12_000;
const MAX_COMPLETED_TOOL_OUTPUT_CHARS = 16_384;
const CHECKPOINT_REF_RE = /(?:^|[\s([{"'`,;:])@(c\d+)(?=$|[\s)\]}"'`,;:.!?])/gi;
const TRUNC_SUFFIX = "\n...[truncated]";

const sanitizeOutput = (text: string): string => stripForcedBg(sanitizeTerminalLine(text));
const padClip = (text: string, width: number): string => padRight(truncateToWidth(text, width, ""), width);
const capTail = (text: string, maxChars: number): string => {
	const keep = Math.max(0, maxChars - TRUNC_SUFFIX.length);
	return (keep > 0 ? text.slice(0, keep) : "") + TRUNC_SUFFIX.slice(0, maxChars);
};
const sanitizeInputChunk = (raw: string): string =>
	raw.replace(/\x1b\[20[01]~/g, "")
		.replace(/\x1b\][\s\S]*?(?:\x07|\x1b\\)/g, "")
		.replace(/\x1b[PX^_][\s\S]*?(?:\x07|\x1b\\)/g, "")
		.replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "")
		.replace(/\x1b[@-Z\\-_]/g, "")
		.replace(/[\x00-\x1f\x7f]/g, "");

export function parseBtwCommand(input: string): ParsedBtwCommand {
	const match = /^\/btw(?:\s+([\s\S]*))?$/i.exec(input.trim());
	return match ? { matched: true, question: (match[1] ?? "").trim() } : { matched: false, question: "" };
}

function renderScrolledSingleLineInput(value: string, cursor: number, placeholder: string, focused: boolean, maxWidth: number): string {
	if (maxWidth <= 0) return "";
	const safe = sanitizeOutput(value.replace(/\n/g, " "));
	if (!focused) return paint(truncateToWidth(safe || placeholder, maxWidth, ""), safe ? PALETTE.ink : PALETTE.inkMuted);
	if (!safe) return truncateToWidth(renderInputText("", placeholder, true, true), maxWidth, "");
	const cur = Math.max(0, Math.min(safe.length, cursor));
	const total = safe.length + (cur === safe.length ? 1 : 0);
	const winStart = total > maxWidth ? Math.max(0, Math.min(cur - maxWidth + 1, total - maxWidth)) : 0;
	const winEnd = Math.min(safe.length, winStart + maxWidth);
	const before = safe.slice(winStart, cur);
	const after = cur < safe.length ? safe.slice(cur + 1, winEnd) : "";
	return (before ? paint(before, PALETTE.ink) : "") +
		`${CURSOR_MARKER}${PALETTE.inverse}${safe[cur] ?? " "}${PALETTE.reset}` +
		(after ? paint(after, PALETTE.ink) : "");
}

function locateCursorInLines(
	lines: ReadonlyArray<{ text: string; start: number; end: number; logicalIndex: number }>,
	cursor: number,
): { row: number; col: number } {
	for (let r = 0; r < lines.length; r++) {
		const line = lines[r]!;
		const isLast = !lines[r + 1] || lines[r + 1]!.logicalIndex !== line.logicalIndex;
		if (cursor >= line.start && (cursor < line.end || (isLast && cursor === line.end))) return { row: r, col: cursor - line.start };
	}
	const lastRow = Math.max(0, lines.length - 1);
	return { row: lastRow, col: lines[lastRow]!.text.length };
}

export function buildBtwContextSnapshot(input: BtwContextSnapshotInput): BtwContextSnapshot {
	const sessionId = input.sessionId ?? "ephemeral";
	const threadName = input.threadName ?? "current";
	const cwd = input.cwd ?? "";
	const maxChars = typeof input.maxChars === "number" && Number.isFinite(input.maxChars) && input.maxChars > 0
		? Math.floor(input.maxChars) : DEFAULT_MAX_CONTEXT_CHARS;
	const messages = input.messages ?? [];
	const checkpoints = input.checkpoints ?? [];
	const refIds = new Set<string>();
	if (input.question) for (const m of input.question.matchAll(CHECKPOINT_REF_RE)) refIds.add(m[1]!.toLowerCase());
	const referencedCheckpoints: BtwCheckpointRef[] = [];
	if (refIds.size && checkpoints.length) {
		const byId = new Map(checkpoints.map((c) => [c.id.toLowerCase(), c]));
		for (const id of refIds) {
			const c = byId.get(id);
			if (c) referencedCheckpoints.push(Object.freeze({ id: c.id, title: c.title, userPrompt: c.userPrompt, assistantText: c.assistantText }));
		}
	}
	const fixedSections = [[`Thread: ${threadName}`, `Session: ${sessionId}`, ...(cwd ? [`CWD: ${cwd}`] : [])].join(" | ")];
	if (referencedCheckpoints.length) {
		fixedSections.push(`Referenced Checkpoints:\n${referencedCheckpoints.map((r) => `[@${r.id} ${r.title}]\nUser: ${r.userPrompt}\nAssistant: ${r.assistantText}`).join("\n---\n")}`);
	}
	const msgLines = messages.map((m) => [m.role, extractPlainMessageText(m.content).trim()] as const)
		.filter(([, body]) => body.length > 0)
		.map(([role, body]) => `[${role}]: ${body}`);
	const fixedPrefix = fixedSections.join("\n\n");
	let truncated = false;
	let summaryText = fixedPrefix;

	if (msgLines.length) {
		const historyHeader = "\n\nRecent History:\n";
		const full = `${fixedPrefix}${historyHeader}${msgLines.join("\n")}`;
		if (full.length <= maxChars) summaryText = full;
		else {
			truncated = true;
			const omitted = "...[older messages truncated]\n";
			const budget = maxChars - fixedPrefix.length - historyHeader.length - omitted.length;
			if (budget > 0) {
				const kept: string[] = [];
				let used = 0;
				for (let i = msgLines.length - 1; i >= 0; i--) {
					const line = msgLines[i]!;
					const need = kept.length ? line.length + 1 : line.length;
					if (used + need <= budget) { kept.push(line); used += need; }
					else { if (!kept.length) kept.push(line.slice(0, budget)); break; }
				}
				summaryText = `${fixedPrefix}${historyHeader}${omitted}${kept.reverse().join("\n")}`;
			} else summaryText = capTail(full, maxChars);
		}
	} else if (fixedPrefix.length > maxChars) {
		truncated = true;
		summaryText = capTail(fixedPrefix, maxChars);
	}
	return Object.freeze({
		sessionId, threadName, cwd, createdAt: Date.now(), maxChars, truncated, summaryText,
		referencedCheckpoints: Object.freeze(referencedCheckpoints), messageCount: messages.length, checkpointCount: checkpoints.length,
	});
}

export function formatBtwPromotionSeed(turns: readonly BtwTurn[]): string {
	if (!turns.length) return "Continue from /btw side-chat.";
	const blocks = turns.map((t, i) =>
		`### Side-Question ${i + 1}\n**Q:** ${t.question}\n\n**A:** ${t.answer.trim() || (t.error ? `[Error: ${t.error}]` : "(no answer)")}`,
	);
	return `Promoted from ephemeral /btw side-chat:\n\n${blocks.join("\n\n---\n\n")}\n\nContinue this thread from the discussion above.`;
}

export class BtwOverlayController {
	private state: BtwSideChatState;
	private readonly askFn: BtwAskFn;
	private readonly copyFn?: BtwCopyFn;
	private readonly promoteToForkFn?: BtwPromoteFn;
	private readonly getContextInput?: () => BtwContextSnapshotInput;
	private readonly onClear?: () => void;
	private readonly onStateChange?: () => void;
	private readonly onBackgroundComplete?: (turn: BtwTurn) => void;
	private readonly env: NodeJS.ProcessEnv;
	private readonly mdRenderer = new TranscriptMarkdownRenderer();
	private readonly transcriptCache = new TranscriptSectionCache();
	private activeAbort: AbortController | null = null;
	private turnCounter = 0;
	private waveTick = 0;
	private lastSnapshot: BtwContextSnapshot | null = null;
	private lastHitRegions: BtwHitRegion[] = [];
	private lastViewportHeight = 10;
	private lastMaxScroll = 0;
	private lastTranscriptLines: TranscriptLine[] = [];
	private transcriptCursor = 0;
	private followLive = true;
	private unreadWhileHidden = false;
	private inputHistory: string[] = [];
	private inputHistoryIdx = -1;
	private draftBeforeHistory = "";
	private lastWrapWidth = 60;
	private inputPasteBuffer: string | null = null;

	constructor(options: BtwOverlayControllerOptions) {
		this.askFn = options.askFn;
		this.copyFn = options.copyFn;
		this.promoteToForkFn = options.promoteToForkFn;
		this.getContextInput = options.getContextInput;
		this.onClear = options.onClear;
		this.onStateChange = options.onStateChange;
		this.onBackgroundComplete = options.onBackgroundComplete;
		this.env = options.env ?? process.env;
		this.state = {
			sessionId: options.getContextInput?.().sessionId ?? "ephemeral",
			open: false, focus: "input", viewMode: "raw", inputValue: "", inputCursor: 0, scrollOffset: 0, turns: [],
		};
	}

	private activeTurn(): BtwTurn | undefined {
		for (let i = this.state.turns.length - 1; i >= 0; i--) if (this.state.turns[i]!.streaming) return this.state.turns[i];
		return undefined;
	}
	private setStatus(message: string | undefined, kind: BtwSideChatState["statusKind"] = message ? "info" : undefined): void {
		this.state.statusMessage = message;
		this.state.statusKind = kind;
		this.notify();
	}
	private resetTurns(nextSessionId?: string): void {
		this.abortStream();
		this.onClear?.();
		this.transcriptCache.clear();
		if (nextSessionId !== undefined) this.state.sessionId = nextSessionId;
		this.state.turns = [];
		this.state.scrollOffset = 0;
		this.transcriptCursor = 0;
		this.followLive = true;
	}
	private notify(): void { this.onStateChange?.(); }

	getState(): Readonly<BtwSideChatState> { return this.state; }
	getHitRegions(): readonly BtwHitRegion[] { return this.lastHitRegions; }
	isOpen(): boolean { return this.state.open; }
	isStreaming(): boolean { return this.activeTurn() !== undefined; }
	hasUnreadBackgroundResult(): boolean { return this.unreadWhileHidden; }
	getActiveTurnPhase(): Checkpoint["livePhase"] | undefined {
		const active = this.activeTurn();
		return active?.livePhase ?? (active ? (active.answer ? "text" : "thinking") : undefined);
	}
	getViewMode(): BtwViewMode { return this.state.viewMode; }
	setViewMode(mode: BtwViewMode): void {
		if (this.state.viewMode !== mode) { this.state.viewMode = mode; this.notify(); }
	}
	toggleViewMode(): void {
		this.state.viewMode = this.state.viewMode === "raw" ? "transcript" : "raw";
		this.notify();
	}

	open(initialQuestion?: string, contextOverride?: BtwContextSnapshotInput): Promise<BtwTurn | undefined> | undefined {
		const ctxInput = contextOverride ?? this.getContextInput?.() ?? {};
		if (ctxInput.sessionId && ctxInput.sessionId !== this.state.sessionId) {
			this.resetTurns(ctxInput.sessionId);
			this.lastSnapshot = null;
		}
		this.state.open = true;
		this.unreadWhileHidden = false;
		this.state.focus = "input";
		this.setStatus(undefined);
		const trimmed = initialQuestion?.trim() ?? "";
		return trimmed ? this.ask(trimmed, ctxInput) : undefined;
	}

	hide(): void {
		if (!this.state.open) return;
		this.state.open = false;
		this.setStatus(undefined);
	}
	dismiss(): void { this.hide(); }
	closeImmediate(): void {
		this.abortStream();
		this.state.open = false;
		this.unreadWhileHidden = false;
		this.notify();
	}

	abortStream(): boolean {
		if (!this.activeAbort) return false;
		const controller = this.activeAbort;
		this.activeAbort = null;
		controller.abort();
		for (const turn of this.state.turns) {
			if (!turn.streaming) continue;
			turn.streaming = false;
			turn.aborted = true;
			turn.finishedAt = Date.now();
			for (const tool of turn.tools ?? []) if (tool.status === "running") { tool.status = "cancelled"; tool.summary = "cancelled"; }
			(turn.timeline ??= []).push({ kind: "error", text: "Stream cancelled", aborted: true });
		}
		this.setStatus("Stream cancelled", "info");
		return true;
	}

	async ask(question: string, contextOverride?: BtwContextSnapshotInput): Promise<BtwTurn | undefined> {
		const trimmed = question.trim();
		if (!trimmed) return undefined;
		if (this.activeAbort) this.abortStream();

		const snapshot = buildBtwContextSnapshot({ ...(contextOverride ?? this.getContextInput?.() ?? {}), question: trimmed });
		this.lastSnapshot = snapshot;
		const history: readonly BtwTurn[] = Object.freeze(this.state.turns.map((t) => ({ ...t })));
		const turn: BtwTurn = {
			id: `#${++this.turnCounter}`, question: trimmed, answer: "", thinkingText: "",
			tools: [], timeline: [], livePhase: "thinking", streaming: true, startedAt: Date.now(),
		};
		this.state.turns.push(turn);
		this.followLive = true;
		this.state.scrollOffset = Number.MAX_SAFE_INTEGER;
		const ac = new AbortController();
		this.activeAbort = ac;
		this.setStatus(undefined);

		const appendTimeline = (kind: "assistant" | "thinking", delta: string) => {
			const tl = (turn.timeline ??= []);
			const last = tl[tl.length - 1];
			if (last?.kind === kind) last.text += delta;
			else tl.push({ kind, text: delta });
		};
		const bumpWave = () => { this.waveTick = (this.waveTick + 1) % STREAM_WAVE_POSITIONS.length; this.notify(); };
		const live = (fn: () => void) => { if (!ac.signal.aborted) fn(); };

		try {
			const finalText = await this.askFn({
				question: trimmed, contextSnapshot: snapshot, history, signal: ac.signal,
				onDelta: (d) => live(() => { turn.answer += d; turn.livePhase = "text"; appendTimeline("assistant", d); bumpWave(); }),
				onThinking: (d) => live(() => {
					turn.thinkingText = (turn.thinkingText ?? "") + d;
					appendTimeline("thinking", d);
					if (!turn.answer) turn.livePhase = "thinking";
					bumpWave();
				}),
				onToolStart: (ev) => live(() => {
					(turn.tools ??= []).push({ id: ev.id, name: ev.name, target: ev.target, status: "running", summary: "running…", args: ev.args, output: "", expanded: false });
					(turn.timeline ??= []).push({ kind: "tool", toolId: ev.id });
					turn.livePhase = "tool";
					this.notify();
				}),
				onToolUpdate: (ev) => live(() => {
					const tool = turn.tools?.find((t) => t.id === ev.id);
					if (!tool) return;
					if (ev.summary !== undefined) tool.summary = ev.summary;
					if (ev.output !== undefined) tool.output = ev.output;
					this.notify();
				}),
				onToolEnd: (ev) => live(() => {
					const tool = turn.tools?.find((t) => t.id === ev.id);
					if (tool) {
						tool.status = ev.status;
						if (ev.summary !== undefined) tool.summary = ev.summary;
						if (ev.output !== undefined) {
							tool.output = ev.output.length > MAX_COMPLETED_TOOL_OUTPUT_CHARS
								? ev.output.slice(0, MAX_COMPLETED_TOOL_OUTPUT_CHARS) + "\n…[truncated]" : ev.output;
						}
						if (ev.durationMs !== undefined) tool.durationMs = ev.durationMs;
					}
					this.notify();
				}),
				onPhase: (phase) => live(() => { turn.livePhase = phase; this.notify(); }),
				onStatus: (msg) => live(() => this.setStatus(msg)),
			});
			if (!ac.signal.aborted && typeof finalText === "string" && finalText && !turn.answer) {
				turn.answer = finalText;
				appendTimeline("assistant", finalText);
			}
		} catch (err) {
			if (!ac.signal.aborted) {
				turn.error = err instanceof Error ? err.message : String(err);
				(turn.timeline ??= []).push({ kind: "error", text: turn.error });
				this.setStatus(`Error: ${turn.error}`, "danger");
			}
		} finally {
			if (this.activeAbort === ac) this.activeAbort = null;
			turn.streaming = false;
			turn.finishedAt = Date.now();
			if (!this.state.open && !ac.signal.aborted) { this.unreadWhileHidden = true; this.onBackgroundComplete?.(turn); }
			this.notify();
		}
		return turn;
	}

	async copyLastAnswer(): Promise<boolean> {
		const last = [...this.state.turns].reverse().find((t) => t.answer.trim().length > 0);
		if (!last) { this.setStatus("Nothing to copy", "info"); return false; }
		if (!this.copyFn) { this.setStatus("Copy unavailable", "danger"); return false; }
		try { await this.copyFn(last.answer); this.setStatus("Copied last answer", "success"); return true; }
		catch (err) { this.setStatus(`Copy failed: ${err instanceof Error ? err.message : String(err)}`, "danger"); return false; }
	}

	clear(): void {
		this.resetTurns();
		this.unreadWhileHidden = false;
		this.setStatus("Side-chat cleared", "info");
	}

	async promoteToFork(): Promise<boolean> {
		if (!this.state.turns.length) { this.setStatus("No turns to promote", "info"); return false; }
		if (!this.promoteToForkFn) { this.setStatus("Promote unavailable", "danger"); return false; }
		const contextSnapshot = this.lastSnapshot ?? buildBtwContextSnapshot(this.getContextInput?.() ?? { sessionId: this.state.sessionId });
		try {
			await this.promoteToForkFn({ turns: this.state.turns.map((t) => ({ ...t })), contextSnapshot, seedPrompt: formatBtwPromotionSeed(this.state.turns) });
			this.setStatus("Promoted to forked thread", "success");
			return true;
		} catch (err) { this.setStatus(`Promote failed: ${err instanceof Error ? err.message : String(err)}`, "danger"); return false; }
	}

	private applyInputField(data: string): boolean {
		const field: TextFieldState = { value: this.state.inputValue, cursor: this.state.inputCursor, pasteBuffer: this.inputPasteBuffer };
		const res = handleTextFieldKey(field, data, { multiline: true });
		this.inputPasteBuffer = field.pasteBuffer;
		if (res === "ignored") return false;
		this.state.inputValue = field.value;
		this.state.inputCursor = field.cursor;
		if (res === "edited") this.inputHistoryIdx = -1;
		this.notify();
		return true;
	}

	private toggleToolExpanded(turnId: string, toolIndex: number, lineIndex?: number): boolean {
		const tool = this.state.turns.find((t) => t.id === turnId)?.tools?.[toolIndex];
		if (!tool) return false;
		tool.expanded = !tool.expanded;
		this.followLive = false;
		if (lineIndex !== undefined) this.transcriptCursor = clampIndex(lineIndex, this.lastTranscriptLines.length);
		this.notify();
		return true;
	}

	private moveVisualLineOrHistory(dir: -1 | 1): void {
		const lines = wrapPromptVisualLines(this.state.inputValue, this.lastWrapWidth);
		const pos = locateCursorInLines(lines, this.state.inputCursor);
		const targetRow = pos.row + dir;
		if (targetRow >= 0 && targetRow < lines.length) {
			const row = lines[targetRow]!;
			this.state.inputCursor = Math.min(row.end, row.start + pos.col);
			this.notify();
			return;
		}
		if (dir === -1) {
			if (!this.state.inputValue.length && this.inputHistoryIdx === -1 && this.lastMaxScroll > 0) { this.scrollBy(-1, true); return; }
			if (!this.inputHistory.length) return;
			if (this.inputHistoryIdx === -1) { this.draftBeforeHistory = this.state.inputValue; this.inputHistoryIdx = this.inputHistory.length - 1; }
			else if (this.inputHistoryIdx > 0) this.inputHistoryIdx--;
		} else {
			if (this.inputHistoryIdx === -1) {
				if (!this.state.inputValue.length && this.lastMaxScroll > 0) this.scrollBy(1, true);
				return;
			}
			this.inputHistoryIdx = this.inputHistoryIdx < this.inputHistory.length - 1 ? this.inputHistoryIdx + 1 : -1;
		}
		const entry = this.inputHistoryIdx === -1 ? this.draftBeforeHistory : (this.inputHistory[this.inputHistoryIdx] ?? "");
		this.state.inputValue = entry;
		this.state.inputCursor = entry.length;
		this.notify();
	}

	handleKey(data: string): boolean {
		if (!this.state.open) return false;
		if (isKeyRelease(data) || isKittyKeyRelease(data)) return true;
		if (this.state.focus === "input" && (this.inputPasteBuffer !== null || data.includes("\x1b[200~"))) {
			this.applyInputField(data);
			return true;
		}
		if (data === "\x1b[201~") { this.inputPasteBuffer = null; return true; }

		const ch = extractPrintableInput(data);
		if (matchesKey(data, "ctrl+c") || data === "\x03") {
			if (this.isStreaming()) this.abortStream();
			else if (this.state.focus === "input" && this.state.inputValue) {
				this.state.inputValue = ""; this.state.inputCursor = 0; this.inputHistoryIdx = -1; this.notify();
			} else this.hide();
			return true;
		}
		if (matchesKey(data, "escape") || data === "\x1b" || data === "\x1b[27u") { this.hide(); return true; }
		const fullPage = Math.max(1, this.lastViewportHeight - 1);
		const globals: ReadonlyArray<[string, () => void]> = [
			["ctrl+y", () => void this.copyLastAnswer()],
			["alt+f", () => void this.promoteToFork()],
			["alt+x", () => this.clear()],
			["alt+r", () => this.toggleViewMode()],
			["pageUp", () => this.scrollBy(-fullPage, true)],
			["pageDown", () => this.scrollBy(fullPage, true)],
		];
		for (const [key, run] of globals) if (matchesKey(data, key)) { run(); return true; }
		if (matchesKey(data, "tab") || data === "\t") {
			this.state.focus = this.state.focus === "input" ? "answer" : "input";
			if (this.state.focus === "answer") this.transcriptCursor = Math.min(this.transcriptCursor, Math.max(0, this.lastTranscriptLines.length - 1));
			this.notify();
			return true;
		}

		if (this.state.focus === "answer") {
			const { shiftJCount, shiftKCount, lowerJCount, lowerKCount } = getVerticalScrollCounts(data, ch);
			const halfPage = Math.max(3, Math.floor(this.lastViewportHeight / 2));
			if (shiftJCount > 0) this.scrollBy(fullPage * shiftJCount, true);
			else if (shiftKCount > 0) this.scrollBy(-fullPage * shiftKCount, true);
			else if (lowerJCount > 0) this.moveTranscriptCursor(lowerJCount);
			else if (lowerKCount > 0) this.moveTranscriptCursor(-lowerKCount);
			else if (matchesKey(data, "ctrl+d")) this.scrollBy(halfPage, true);
			else if (matchesKey(data, "ctrl+u")) this.scrollBy(-halfPage, true);
			else if (ch === "g") { this.followLive = false; this.state.scrollOffset = 0; this.transcriptCursor = 0; this.notify(); }
			else if (ch === "G") { this.followLive = true; this.state.scrollOffset = this.lastMaxScroll; this.transcriptCursor = Math.max(0, this.lastTranscriptLines.length - 1); this.notify(); }
			else if (ch === " " || matchesKey(data, "space") || matchesKey(data, "enter") || data === "\r") {
				const cur = this.lastTranscriptLines[this.transcriptCursor];
				if (cur?.checkpointId && cur.toolIndex !== undefined) {
					const headerIdx = this.lastTranscriptLines.findIndex((e) => e.checkpointId === cur.checkpointId && e.toolIndex === cur.toolIndex && e.toolToggleRow);
					this.toggleToolExpanded(cur.checkpointId, cur.toolIndex, headerIdx >= 0 ? headerIdx : this.transcriptCursor);
				} else {
					const total = this.lastTranscriptLines.length;
					let nearest = -1;
					for (let i = Math.max(0, this.transcriptCursor); i < total; i++) {
						if (this.lastTranscriptLines[i]!.toolIndex !== undefined && this.lastTranscriptLines[i]!.toolToggleRow !== false) { nearest = i; break; }
					}
					if (nearest < 0) for (let i = Math.min(total - 1, this.transcriptCursor - 1); i >= 0; i--) {
						if (this.lastTranscriptLines[i]!.toolIndex !== undefined && this.lastTranscriptLines[i]!.toolToggleRow !== false) { nearest = i; break; }
					}
					if (nearest >= 0) { this.followLive = false; this.transcriptCursor = nearest; this.ensureCursorVisible(); this.notify(); }
				}
			} else {
				const nav: Record<string, () => void> = {
					i: () => { this.state.focus = "input"; this.notify(); },
					a: () => { this.state.focus = "input"; this.notify(); },
					y: () => void this.copyLastAnswer(),
					f: () => void this.promoteToFork(),
					r: () => this.toggleViewMode(),
					x: () => this.clear(),
					q: () => this.hide(),
				};
				if (ch && nav[ch]) nav[ch]!();
			}
			return true;
		}

		if ((matchesKey(data, "enter") || data === "\r" || data === "\n" || data === "\x1b[13u") && !(matchesKey(data, "shift+enter") || matchesKey(data, "ctrl+j"))) {
			const q = this.state.inputValue.trim();
			if (q) {
				if (this.inputHistory.at(-1) !== q) {
					this.inputHistory.push(q);
					if (this.inputHistory.length > 50) this.inputHistory.shift();
				}
				this.inputHistoryIdx = -1;
				this.state.inputValue = "";
				this.state.inputCursor = 0;
				void this.ask(q);
			}
			return true;
		}
		if (matchesKey(data, "up")) { this.moveVisualLineOrHistory(-1); return true; }
		if (matchesKey(data, "down")) { this.moveVisualLineOrHistory(1); return true; }
		if (this.applyInputField(data)) return true;

		const clean = sanitizeInputChunk(ch ?? (!data.startsWith("\x1b") ? data : ""));
		if (clean) {
			this.state.inputValue = this.state.inputValue.slice(0, this.state.inputCursor) + clean + this.state.inputValue.slice(this.state.inputCursor);
			this.state.inputCursor += clean.length;
			this.inputHistoryIdx = -1;
			this.notify();
		}
		return true;
	}

	handleMouse(event: BtwMouseEvent): boolean {
		if (!this.state.open) return false;
		if (event.button === "wheel_up" || event.button === "wheel_down") {
			this.scrollBy(event.button === "wheel_up" ? -3 : 3, true);
			return true;
		}
		const action = event.button === "left" ? this.lastHitRegions.findLast((r) => event.x >= r.x && event.x < r.x + r.width && event.y >= r.y && event.y < r.y + r.height)?.action : undefined;
		if (!action) return false;
		if (action.type === "copy") void this.copyLastAnswer();
		else if (action.type === "promote") void this.promoteToFork();
		else if (action.type === "clear") this.clear();
		else if (action.type === "stop") this.abortStream();
		else if (action.type === "close") this.hide();
		else if (action.type === "focus_input") { this.state.focus = "input"; this.notify(); }
		else if (action.type === "focus_answer") { this.state.focus = "answer"; this.notify(); }
		else { this.state.focus = "answer"; this.toggleToolExpanded(action.turnId, action.toolIndex, action.lineIndex); }
		return true;
	}

	private ensureCursorVisible(): void {
		this.state.scrollOffset = ensureScrollVisible(this.transcriptCursor, this.state.scrollOffset, this.lastViewportHeight, this.lastTranscriptLines.length);
	}
	private moveTranscriptCursor(delta: number): void {
		const maxLine = this.lastTranscriptLines.length - 1;
		if (maxLine < 0) return;
		this.transcriptCursor = clampIndex(this.transcriptCursor + delta, maxLine + 1);
		this.ensureCursorVisible();
		if (delta < 0) this.followLive = false;
		else if (this.transcriptCursor >= maxLine && this.state.scrollOffset >= this.lastMaxScroll) this.followLive = true;
		this.notify();
	}
	private scrollBy(delta: number, syncCursor = false): void {
		const next = Math.max(0, Math.min(this.lastMaxScroll, Math.min(this.state.scrollOffset, this.lastMaxScroll) + delta));
		this.state.scrollOffset = next;
		if (delta < 0) this.followLive = false;
		else if (next >= this.lastMaxScroll) this.followLive = true;
		if (syncCursor && this.lastTranscriptLines.length) {
			const maxLine = this.lastTranscriptLines.length - 1;
			this.transcriptCursor = Math.max(next, Math.min(Math.min(maxLine, next + Math.max(0, this.lastViewportHeight - 1)), this.transcriptCursor + delta));
		}
		this.notify();
	}

	private buildTurnCheckpoints(): Checkpoint[] {
		return this.state.turns.map((turn, idx) => {
			let timeline: RawTimelineEntry[] | undefined;
			if (turn.timeline?.length) {
				timeline = turn.timeline.map((it) => it.kind === "tool" ? it : { ...it, text: sanitizeOutput(it.text) });
			} else if (turn.error || turn.aborted) {
				timeline = [
					...(turn.answer ? [{ kind: "assistant" as const, text: sanitizeOutput(turn.answer) }] : []),
					{ kind: "error" as const, text: turn.error ? sanitizeOutput(turn.error) : "Stream cancelled", ...(turn.aborted ? { aborted: true } : {}) },
				];
			}
			return {
				id: turn.id, index: idx + 1, title: "", explicitTitle: false, pinned: false,
				streaming: turn.streaming, livePhase: turn.livePhase, createdAt: turn.startedAt,
				userPrompt: sanitizeOutput(turn.question), assistantText: sanitizeOutput(turn.answer),
				thinkingText: sanitizeOutput(turn.thinkingText ?? ""), tools: turn.tools ?? [], timeline, diffs: [],
			};
		});
	}

	private renderBoxedPrompt(
		boxWidth: number, maxInnerLines: number, focused: boolean, streaming: boolean,
		livePhase: Checkpoint["livePhase"] | undefined, spinnerFrame: number, glyphs: ReturnType<typeof getGlyphs>,
	): string[] {
		const wrapW = Math.max(8, boxWidth - 5);
		this.lastWrapWidth = wrapW;
		const borderColor = focused ? PALETTE.accent : streaming ? PALETTE.success : PALETTE.border;
		const chevron = paint(`${glyphs.promptChevron} `, focused ? PALETTE.accent : PALETTE.inkMuted, PALETTE.bold);
		const visualLines = wrapPromptVisualLines(this.state.inputValue, wrapW);
		const curPos = locateCursorInLines(visualLines, this.state.inputCursor);
		const visibleCount = Math.max(1, Math.min(maxInnerLines, visualLines.length));
		const scrollTop = visualLines.length > visibleCount ? Math.max(0, Math.min(visualLines.length - visibleCount, curPos.row - visibleCount + 1)) : 0;
		const body: string[] = [];
		for (let i = 0; i < visibleCount; i++) {
			const rowIdx = scrollTop + i;
			const safeText = sanitizeOutput(visualLines[rowIdx]!.text);
			let display: string;
			if (focused && rowIdx === curPos.row) {
				if (!this.state.inputValue) {
					display = `${CURSOR_MARKER}${PALETTE.inverse} ${PALETTE.reset}${paint(truncateToWidth("Ask follow-up (/btw)...", Math.max(0, wrapW - 1), ""), PALETTE.inkMuted)}`;
				} else {
					const col = Math.min(curPos.col, safeText.length);
					const end = col < safeText.length ? nextCodePointIndex(safeText, col) : col;
					display = `${paint(safeText.slice(0, col), PALETTE.ink)}${CURSOR_MARKER}${PALETTE.inverse}${col < safeText.length ? safeText.slice(col, end) : " "}${PALETTE.reset}${paint(safeText.slice(end), PALETTE.ink)}`;
				}
			} else if (focused) display = paint(safeText, PALETTE.ink);
			else if (!this.state.inputValue && rowIdx === 0) display = paint(truncateToWidth("Press i or Tab to type follow-up...", wrapW, "…"), PALETTE.inkMuted);
			else display = paint(truncateToWidth(safeText, wrapW + 1, "…"), PALETTE.inkSecondary);
			body.push(fillRow(` ${rowIdx === 0 ? chevron : "  "}${display}`, "", boxWidth));
		}
		const leftChip = streaming ? ` ${formatStreamingBadge(livePhase, spinnerFrame, boxWidth < 56)} ` : "";
		const rightChip = visualLines.length > visibleCount ? ` ${paint(`L${curPos.row + 1}/${visualLines.length}`, PALETTE.inkMuted)} ` : "";
		const lw = visibleWidth(leftChip);
		const rw = visibleWidth(rightChip);
		let ruleLine: string;
		if (!leftChip && !rightChip) ruleLine = paint("─".repeat(boxWidth), borderColor);
		else if (lw + rw + 2 <= boxWidth) {
			const fillW = Math.max(0, boxWidth - (leftChip ? 1 : 0) - lw - rw - (rightChip ? 1 : 0));
			ruleLine = `${leftChip ? paint("─", borderColor) : ""}${leftChip}${paint("─".repeat(fillW), borderColor)}${rightChip}${rightChip ? paint("─", borderColor) : ""}`;
		} else {
			const combined = truncateToWidth(`${leftChip}${rightChip}`, Math.max(1, boxWidth - 2), "…");
			ruleLine = `${paint("─", borderColor)}${combined}${paint("─".repeat(Math.max(0, boxWidth - visibleWidth(combined) - 1)), borderColor)}`;
		}
		return [ruleLine, ...body];
	}

	render(width: number, height: number, options?: BtwRenderOptions): string[] {
		const safeW = Math.max(1, Math.floor(width));
		const safeH = Math.max(1, Math.floor(height));
		const xOffset = Math.floor(options?.xOffset ?? 0);
		const yOffset = Math.floor(options?.yOffset ?? 0);
		const innerW = Math.max(0, safeW - 2);
		const innerH = Math.max(0, safeH - 2);
		const glyphs = getGlyphs(this.env);
		const streaming = this.isStreaming();
		const activeTurn = this.activeTurn();
		const transcriptLines: TranscriptLine[] = [];
		if (this.state.turns.length) {
			const ckpts = this.buildTurnCheckpoints();
			const activeId = activeTurn?.id ?? ckpts[ckpts.length - 1]?.id;
			const build = this.state.viewMode === "raw"
				? this.transcriptCache.buildRawTranscriptLines.bind(this.transcriptCache)
				: this.transcriptCache.buildFullTranscriptLines.bind(this.transcriptCache);
			build(ckpts, activeId, Math.max(4, innerW), this.mdRenderer, transcriptLines);
		}
		this.lastTranscriptLines = transcriptLines;

		const useBoxed = innerW >= 26 && innerH >= 7;
		const hasFooter = innerH >= 3;
		const hasInput = innerH >= 2;
		const hasDivider = !useBoxed && innerH >= 4;
		const promptBoxLines = useBoxed
			? this.renderBoxedPrompt(innerW, Math.max(1, Math.min(4, innerH - 5)), this.state.focus === "input", streaming, this.getActiveTurnPhase(), options?.spinnerFrame ?? this.waveTick, glyphs)
			: [];
		const promptH = useBoxed ? promptBoxLines.length : (hasDivider ? 1 : 0) + (hasInput ? 1 : 0);
		const viewportH = Math.max(0, innerH - promptH - (hasFooter ? 1 : 0));
		this.lastViewportHeight = Math.max(1, viewportH);
		this.lastMaxScroll = Math.max(0, transcriptLines.length - viewportH);
		const maxLineIdx = Math.max(0, transcriptLines.length - 1);
		this.state.scrollOffset = this.followLive ? this.lastMaxScroll : Math.max(0, Math.min(this.lastMaxScroll, this.state.scrollOffset));
		this.transcriptCursor = this.followLive ? maxLineIdx : Math.max(0, Math.min(maxLineIdx, this.transcriptCursor));

		const hits = new HitRegistry<BtwHitAction>();
		hits.add(xOffset + 1, yOffset + 1, innerW, viewportH, { type: "focus_answer" });
		const bodyLines: string[] = [];
		const showCursor = this.state.focus === "answer" && this.state.turns.length > 0;
		const marker = paint(glyphs.caretRight, PALETTE.accent, PALETTE.bold);
		for (let i = 0; i < viewportH; i++) {
			const lineIdx = this.state.scrollOffset + i;
			const entry = transcriptLines[lineIdx];
			const safe = sanitizeOutput(entry?.line ?? "");
			bodyLines.push(showCursor && entry !== undefined && lineIdx === this.transcriptCursor
				? padClip(`${marker}${safe.startsWith(" ") ? safe.slice(1) : safe}`, innerW)
				: padClip(safe, innerW));
			if (entry?.checkpointId && entry.toolIndex !== undefined && entry.toolToggleRow !== false) {
				hits.add(xOffset + 1, yOffset + 1 + i, innerW, 1, { type: "toggle_tool", turnId: entry.checkpointId, toolIndex: entry.toolIndex, lineIndex: lineIdx });
			}
		}

		const promptY = yOffset + 1 + viewportH;
		if (useBoxed) {
			hits.add(xOffset + 1, promptY, innerW, promptBoxLines.length, { type: "focus_input" });
			for (const pl of promptBoxLines) bodyLines.push(padClip(sanitizeOutput(pl), innerW));
		} else {
			if (hasDivider) bodyLines.push(paint(glyphs.dashRule.repeat(innerW), PALETTE.border));
			if (hasInput) {
				hits.add(xOffset + 1, promptY + (hasDivider ? 1 : 0), innerW, 1, { type: "focus_input" });
				const prefix = paint(` ${glyphs.promptChevron} `, this.state.focus === "input" ? PALETTE.accent : PALETTE.inkMuted);
				const inputBody = renderScrolledSingleLineInput(this.state.inputValue, this.state.inputCursor, "Ask follow-up (/btw)...", this.state.focus === "input", Math.max(0, innerW - visibleWidth(prefix)));
				bodyLines.push(padClip(`${prefix}${inputBody}`, innerW));
			}
		}

		if (hasFooter) {
			const actionY = promptY + promptH;
			const inNav = this.state.focus === "answer";
			const buttons: ReadonlyArray<[string, string, BtwHitAction, string?]> = [
				[inNav ? "y" : "Ctrl+Y", "copy", { type: "copy" }],
				[inNav ? "f" : "Alt+F", "promote", { type: "promote" }],
				[inNav ? "x" : "Alt+X", "clear", { type: "clear" }],
				...(streaming ? [["Ctrl+C", "stop", { type: "stop" as const }, PALETTE.danger] as const] : []),
				["Esc", "hide", { type: "close" }],
			];
			const sep = paint(" · ", PALETTE.border);
			let pos = 1;
			const parts: string[] = [];
			for (const [key, label, action, color] of buttons) {
				const w = visibleWidth(`${key} ${label}`);
				const need = parts.length ? 3 + w : w;
				if (pos + need <= innerW) {
					if (parts.length) pos += 3;
					hits.add(xOffset + 1 + pos, actionY, w, 1, action);
					parts.push(`${paint(key, color ?? PALETTE.ink, PALETTE.bold)} ${paint(label, color ?? PALETTE.inkMuted)}`);
					pos += w;
				}
			}
			if (this.state.statusMessage) {
				const color = this.state.statusKind === "danger" ? PALETTE.danger : this.state.statusKind === "success" ? PALETTE.success : PALETTE.inkMuted;
				parts.push(paint(sanitizeOutput(this.state.statusMessage), color));
			} else if (pos + 24 < innerW) {
				parts.push(paint(inNav ? (this.state.viewMode === "raw" ? "i prompt · r clean" : "i prompt · Space tool · r raw") : "Tab scroll · Alt+R raw", PALETTE.inkMuted));
			}
			bodyLines.push(padClip(` ${parts.join(sep)}`, innerW));
		}
		this.lastHitRegions = hits.all();
		const viewBadge = this.state.viewMode === "raw" ? paint("Raw", PALETTE.accent) : paint("Clean", PALETTE.inkMuted);
		const modeBadge = this.state.focus === "input" ? paint("INSERT", PALETTE.accent, PALETTE.bold) : paint("NAV", PALETTE.info, PALETTE.bold);
		const scrollPct = this.lastMaxScroll > 0 ? `${Math.round((this.state.scrollOffset / this.lastMaxScroll) * 100)}%` : "";
		return renderBoxPane({
			title: "/btw side-chat",
			rightRich: `${viewBadge} · ${modeBadge} ${paint(this.state.focus === "input" ? "· Tab:NAV" : "· i:prompt", PALETTE.inkMuted)}`,
			bottomRight: scrollPct ? paint(`${glyphs.caretDown} ${scrollPct}`, PALETTE.inkMuted) : undefined,
			width: safeW, height: safeH, focused: true, lines: bodyLines,
		}).slice(0, safeH).map((l) => truncateToWidth(sanitizeOutput(l), safeW, ""));
	}
}
