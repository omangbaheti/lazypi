import {
	CURSOR_MARKER,
	isKeyRelease,
	matchesKey,
	truncateToWidth,
	visibleWidth,
} from "@earendil-works/pi-tui";
import {
	PALETTE,
	fillRow,
	padRight,
	paint,
	renderBoxPane,
	renderInputText,
	sanitizeTerminalLine,
	stripForcedBg,
	wrapPlain,
} from "./ansi.ts";
import { extractPlainMessageText } from "./checkpoints.ts";
import { getVerticalScrollCounts } from "./key-match.ts";
import { TranscriptMarkdownRenderer } from "./markdown.ts";
import {
	STREAM_WAVE_POSITIONS,
	extractPrintableInput,
	findNextWordBoundary,
	findPrevWordBoundary,
	formatStreamingBadge,
	isKittyKeyRelease,
	nextCodePointIndex,
	prevCodePointIndex,
	wrapPromptVisualLines,
} from "./prompt-input.ts";
import { getGlyphs } from "./terminal.ts";
import { type TranscriptLine, TranscriptSectionCache } from "./transcript-renderer.ts";
import type { Checkpoint, RawTimelineEntry, ToolCallRecord } from "./types.ts";

export interface ParsedBtwCommand {
	matched: boolean;
	question: string;
}

/**
 * Parses `/btw` and `/btw <question>` commands without matching unrelated prefixes
 * like `/btw2` or non-leading occurrences.
 */
export function parseBtwCommand(input: string): ParsedBtwCommand {
	const trimmed = input.trim();
	const match = /^\/btw(?:\s+([\s\S]*))?$/i.exec(trimmed);
	if (!match) {
		return { matched: false, question: "" };
	}
	return {
		matched: true,
		question: (match[1] ?? "").trim(),
	};
}

export interface BtwMessageLike {
	role: string;
	content: unknown;
	timestamp?: number;
}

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

const DEFAULT_MAX_CONTEXT_CHARS = 12_000;
const CHECKPOINT_REF_RE = /(?:^|[\s([{"'`,;:])@(c\d+)(?=$|[\s)\]}"'`,;:.!?])/gi;
const CTRL_OR_ALT_BS_KITTY_RE = /^\x1b\[(?:8|127);(?:3|5)(?::[12])?u$/;
const CTRL_OR_ALT_BS_MOK_RE = /^\x1b\[27;(?:3|5);(?:8|127)~$/;

function extractCheckpointRefIds(text: string): string[] {
	const ids = new Set<string>();
	let m: RegExpExecArray | null;
	CHECKPOINT_REF_RE.lastIndex = 0;
	while ((m = CHECKPOINT_REF_RE.exec(text)) !== null) {
		ids.add(m[1]!.toLowerCase());
	}
	return [...ids];
}

function sanitizeOutput(text: string): string {
	return stripForcedBg(sanitizeTerminalLine(text));
}

function sanitizeInputChunk(raw: string, preserveNewlines = false): string {
	let out = raw.replace(/\x1b\[200~/g, "").replace(/\x1b\[201~/g, "");
	out = out
		.replace(/\x1b\][\s\S]*?(?:\x07|\x1b\\)/g, "")
		.replace(/\x1b[PX^_][\s\S]*?(?:\x07|\x1b\\)/g, "")
		.replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "")
		.replace(/\x1b[@-Z\\-_]/g, "");
	if (preserveNewlines) {
		out = out.replace(/\r\n?/g, "\n");
		out = out.replace(/[\x00-\x09\x0b-\x1f\x7f]/g, "");
	} else {
		out = out.replace(/[\x00-\x1f\x7f]/g, "");
	}
	return out;
}

function isWordLeftKey(data: string): boolean {
	return matchesKey(data, "ctrl+left") || matchesKey(data, "alt+left");
}

function isWordRightKey(data: string): boolean {
	return matchesKey(data, "ctrl+right") || matchesKey(data, "alt+right");
}

function isWordBackspaceKey(data: string): boolean {
	return (
		matchesKey(data, "ctrl+backspace") ||
		matchesKey(data, "alt+backspace") ||
		matchesKey(data, "ctrl+w") ||
		data === "\x08" ||
		CTRL_OR_ALT_BS_KITTY_RE.test(data) ||
		CTRL_OR_ALT_BS_MOK_RE.test(data)
	);
}

function isWordDeleteForwardKey(data: string): boolean {
	return (
		matchesKey(data, "ctrl+delete") ||
		matchesKey(data, "alt+delete") ||
		matchesKey(data, "alt+d")
	);
}

function renderScrolledSingleLineInput(
	value: string,
	cursor: number,
	placeholder: string,
	focused: boolean,
	maxWidth: number,
): string {
	if (maxWidth <= 0) return "";
	const safeVal = sanitizeOutput(value.replace(/\n/g, " "));
	const cur = Math.max(0, Math.min(safeVal.length, cursor));

	if (!focused) {
		return safeVal
			? paint(truncateToWidth(safeVal, maxWidth, ""), PALETTE.ink)
			: paint(truncateToWidth(placeholder, maxWidth, ""), PALETTE.inkMuted);
	}

	if (!safeVal) {
		return truncateToWidth(renderInputText("", placeholder, true, true), maxWidth, "");
	}

	const totalCells = safeVal.length + (cur === safeVal.length ? 1 : 0);
	let winStart = 0;
	if (totalCells > maxWidth) {
		winStart = Math.max(0, Math.min(cur - maxWidth + 1, totalCells - maxWidth));
		if (cur < winStart) winStart = cur;
	}
	const winEnd = Math.min(safeVal.length, winStart + maxWidth);
	const before = safeVal.slice(winStart, cur);
	const atCur = cur < safeVal.length ? safeVal[cur]! : " ";
	const after = cur < safeVal.length ? safeVal.slice(cur + 1, winEnd) : "";

	return (
		(before ? paint(before, PALETTE.ink) : "") +
		`${CURSOR_MARKER}${PALETTE.inverse}${atCur}${PALETTE.reset}` +
		(after ? paint(after, PALETTE.ink) : "")
	);
}

function locateCursorInLines(
	lines: ReadonlyArray<{ text: string; start: number; end: number; logicalIndex: number }>,
	cursor: number,
): { row: number; col: number } {
	for (let r = 0; r < lines.length; r++) {
		const line = lines[r]!;
		const next = lines[r + 1];
		const isLastChunkOfLogical = !next || next.logicalIndex !== line.logicalIndex;
		if (cursor >= line.start && (cursor < line.end || (isLastChunkOfLogical && cursor === line.end))) {
			return { row: r, col: cursor - line.start };
		}
	}
	const lastRow = Math.max(0, lines.length - 1);
	const last = lines[lastRow]!;
	return { row: lastRow, col: last.text.length };
}

function formatElapsedShort(ms: number): string {
	const secs = Math.max(0, Math.floor(ms / 1000));
	if (secs < 60) return `${secs}s`;
	const mins = Math.floor(secs / 60);
	const rem = secs % 60;
	return `${mins}m${String(rem).padStart(2, "0")}s`;
}

/**
 * Builds an immutable, read-only ephemeral context snapshot from the main session
 * without mutating any main session entries or interrupting main turn streaming.
 */
export function buildBtwContextSnapshot(input: BtwContextSnapshotInput): BtwContextSnapshot {
	const sessionId = input.sessionId ?? "ephemeral";
	const threadName = input.threadName ?? "current";
	const cwd = input.cwd ?? "";
	const maxChars =
		typeof input.maxChars === "number" && Number.isFinite(input.maxChars) && input.maxChars > 0
			? Math.floor(input.maxChars)
			: DEFAULT_MAX_CONTEXT_CHARS;
	const messages = input.messages ?? [];
	const checkpoints = input.checkpoints ?? [];

	// Resolve @c01 style checkpoint references from the question (if provided)
	const refIds = input.question ? extractCheckpointRefIds(input.question) : [];
	const referencedCheckpoints: BtwCheckpointRef[] = [];
	if (refIds.length > 0 && checkpoints.length > 0) {
		const byId = new Map<string, Checkpoint>();
		for (const ckpt of checkpoints) {
			byId.set(ckpt.id.toLowerCase(), ckpt);
		}
		for (const id of refIds) {
			const ckpt = byId.get(id);
			if (ckpt) {
				referencedCheckpoints.push(
					Object.freeze({
						id: ckpt.id,
						title: ckpt.title,
						userPrompt: ckpt.userPrompt,
						assistantText: ckpt.assistantText,
					}),
				);
			}
		}
	}

	const fixedSections: string[] = [];
	const headerParts = [`Thread: ${threadName}`, `Session: ${sessionId}`];
	if (cwd) headerParts.push(`CWD: ${cwd}`);
	fixedSections.push(headerParts.join(" | "));

	if (referencedCheckpoints.length > 0) {
		const refLines = referencedCheckpoints.map(
			(ref) =>
				`[@${ref.id} ${ref.title}]\nUser: ${ref.userPrompt}\nAssistant: ${ref.assistantText}`,
		);
		fixedSections.push(`Referenced Checkpoints:\n${refLines.join("\n---\n")}`);
	}

	const msgLines: string[] = [];
	for (const msg of messages) {
		const body = extractPlainMessageText(msg.content).trim();
		if (!body) continue;
		msgLines.push(`[${msg.role}]: ${body}`);
	}

	const fixedPrefix = fixedSections.join("\n\n");
	let truncated = false;
	let summaryText = fixedPrefix;

	if (msgLines.length > 0) {
		const historyHeader = "\n\nRecent History:\n";
		const fullWithHistory = `${fixedPrefix}${historyHeader}${msgLines.join("\n")}`;
		if (fullWithHistory.length <= maxChars) {
			summaryText = fullWithHistory;
		} else {
			truncated = true;
			const omittedMarker = "...[older messages truncated]\n";
			const baseBudget = maxChars - fixedPrefix.length - historyHeader.length - omittedMarker.length;
			if (baseBudget > 0) {
				const keptNewest: string[] = [];
				let used = 0;
				for (let i = msgLines.length - 1; i >= 0; i--) {
					const line = msgLines[i]!;
					const needed = keptNewest.length === 0 ? line.length : line.length + 1;
					if (used + needed <= baseBudget) {
						keptNewest.push(line);
						used += needed;
					} else {
						if (keptNewest.length === 0) {
							keptNewest.push(line.slice(0, baseBudget));
						}
						break;
					}
				}
				keptNewest.reverse();
				summaryText = `${fixedPrefix}${historyHeader}${omittedMarker}${keptNewest.join("\n")}`;
			} else {
				const suffix = "\n...[truncated]";
				const keep = Math.max(0, maxChars - suffix.length);
				summaryText = (keep > 0 ? fullWithHistory.slice(0, keep) : "") + suffix.slice(0, maxChars);
			}
		}
	} else if (fixedPrefix.length > maxChars) {
		truncated = true;
		const suffix = "\n...[truncated]";
		const keep = Math.max(0, maxChars - suffix.length);
		summaryText = (keep > 0 ? fixedPrefix.slice(0, keep) : "") + suffix.slice(0, maxChars);
	}

	return Object.freeze({
		sessionId,
		threadName,
		cwd,
		createdAt: Date.now(),
		maxChars,
		truncated,
		summaryText,
		referencedCheckpoints: Object.freeze(referencedCheckpoints),
		messageCount: messages.length,
		checkpointCount: checkpoints.length,
	});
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

export interface BtwSideChatState {
	sessionId: string;
	open: boolean;
	focus: BtwFocusMode;
	inputValue: string;
	inputCursor: number;
	scrollOffset: number;
	turns: BtwTurn[];
	statusMessage?: string;
	statusKind?: "info" | "success" | "danger";
}

export function formatBtwPromotionSeed(turns: readonly BtwTurn[]): string {
	if (turns.length === 0) {
		return "Continue from /btw side-chat.";
	}
	const blocks = turns.map((turn, idx) => {
		const answer = turn.answer.trim() || (turn.error ? `[Error: ${turn.error}]` : "(no answer)");
		return `### Side-Question ${idx + 1}\n**Q:** ${turn.question}\n\n**A:** ${answer}`;
	});
	return `Promoted from ephemeral /btw side-chat:\n\n${blocks.join("\n\n---\n\n")}\n\nContinue this thread from the discussion above.`;
}

export interface BtwToolStartEvent {
	id: string;
	name: string;
	target: string;
	args?: Record<string, unknown>;
}

export interface BtwToolUpdateEvent {
	id: string;
	summary?: string;
	output?: string;
}

export interface BtwToolEndEvent {
	id: string;
	status: "ok" | "error" | "cancelled";
	summary?: string;
	output?: string;
	durationMs?: number;
}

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

export interface BtwPromoteParams {
	turns: readonly BtwTurn[];
	contextSnapshot: BtwContextSnapshot;
	seedPrompt: string;
}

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

export interface BtwHitRegion {
	x: number;
	y: number;
	width: number;
	height: number;
	action: BtwHitAction;
}

export interface BtwRenderOptions {
	xOffset?: number;
	yOffset?: number;
	spinnerFrame?: number;
}

export interface BtwMouseEvent {
	x: number;
	y: number;
	button: "left" | "wheel_up" | "wheel_down";
}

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
	private inBracketedPaste = false;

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
			open: false,
			focus: "input",
			inputValue: "",
			inputCursor: 0,
			scrollOffset: 0,
			turns: [],
		};
	}

	getState(): Readonly<BtwSideChatState> {
		return this.state;
	}

	getHitRegions(): readonly BtwHitRegion[] {
		return this.lastHitRegions;
	}

	isOpen(): boolean {
		return this.state.open;
	}

	isStreaming(): boolean {
		return this.state.turns.some((t) => t.streaming);
	}

	hasUnreadBackgroundResult(): boolean {
		return this.unreadWhileHidden;
	}

	getActiveTurnPhase(): Checkpoint["livePhase"] | undefined {
		const active = [...this.state.turns].reverse().find((t) => t.streaming);
		return active?.livePhase ?? (active ? (active.answer ? "text" : "thinking") : undefined);
	}

	open(initialQuestion?: string, contextOverride?: BtwContextSnapshotInput): Promise<BtwTurn | undefined> | undefined {
		const ctxInput = contextOverride ?? this.getContextInput?.() ?? {};
		if (ctxInput.sessionId && ctxInput.sessionId !== this.state.sessionId) {
			// Retain turns only for the current session; reset if switched to a new session
			this.abortStream();
			this.onClear?.();
			this.transcriptCache.clear();
			this.state.sessionId = ctxInput.sessionId;
			this.state.turns = [];
			this.state.scrollOffset = 0;
			this.transcriptCursor = 0;
			this.followLive = true;
			this.lastSnapshot = null;
		}
		this.state.open = true;
		this.unreadWhileHidden = false;
		this.state.focus = "input";
		this.state.statusMessage = undefined;
		this.notify();

		const trimmed = initialQuestion?.trim() ?? "";
		if (trimmed.length > 0) {
			return this.ask(trimmed, ctxInput);
		}
		return undefined;
	}

	/**
	 * Minimizes/hides the /btw overlay WITHOUT aborting any active background stream.
	 */
	hide(): void {
		if (!this.state.open) return;
		this.state.open = false;
		this.state.statusMessage = undefined;
		this.notify();
	}

	/**
	 * Dismisses the /btw overlay without stopping background streaming (Esc behavior).
	 */
	dismiss(): void {
		this.hide();
	}

	/**
	 * Hard teardown: aborts any active stream and closes the overlay (used on app exit).
	 */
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
			if (turn.streaming) {
				turn.streaming = false;
				turn.aborted = true;
				turn.finishedAt = Date.now();
				if (turn.tools) {
					for (const tool of turn.tools) {
						if (tool.status === "running") {
							tool.status = "cancelled";
							tool.summary = "cancelled";
						}
					}
				}
				if (!turn.timeline) turn.timeline = [];
				turn.timeline.push({ kind: "error", text: "Stream cancelled", aborted: true });
			}
		}
		this.state.statusMessage = "Stream cancelled";
		this.state.statusKind = "info";
		this.notify();
		return true;
	}

	async ask(question: string, contextOverride?: BtwContextSnapshotInput): Promise<BtwTurn | undefined> {
		const trimmed = question.trim();
		if (trimmed.length === 0) {
			return undefined;
		}
		// Abort any prior in-flight side-question (never touches main agent)
		if (this.activeAbort) {
			this.abortStream();
		}

		const ctxInput = contextOverride ?? this.getContextInput?.() ?? {};
		const snapshot = buildBtwContextSnapshot({
			...ctxInput,
			question: trimmed,
		});
		this.lastSnapshot = snapshot;

		const historySnapshot: readonly BtwTurn[] = Object.freeze(
			this.state.turns.map((t) => ({ ...t })),
		);

		const turn: BtwTurn = {
			id: `#${++this.turnCounter}`,
			question: trimmed,
			answer: "",
			thinkingText: "",
			tools: [],
			timeline: [],
			livePhase: "thinking",
			streaming: true,
			startedAt: Date.now(),
		};
		this.state.turns.push(turn);
		this.state.statusMessage = undefined;
		this.followLive = true;
		this.state.scrollOffset = Number.MAX_SAFE_INTEGER;
		const abortController = new AbortController();
		this.activeAbort = abortController;
		this.notify();

		const appendTimelineText = (delta: string) => {
			if (!turn.timeline) turn.timeline = [];
			const last = turn.timeline[turn.timeline.length - 1];
			if (last && last.kind === "assistant") {
				last.text += delta;
			} else {
				turn.timeline.push({ kind: "assistant", text: delta });
			}
		};

		try {
			const finalText = await this.askFn({
				question: trimmed,
				contextSnapshot: snapshot,
				history: historySnapshot,
				signal: abortController.signal,
				onDelta: (delta: string) => {
					if (abortController.signal.aborted) return;
					turn.answer += delta;
					turn.livePhase = "text";
					appendTimelineText(delta);
					this.waveTick = (this.waveTick + 1) % STREAM_WAVE_POSITIONS.length;
					this.notify();
				},
				onThinking: (delta: string) => {
					if (abortController.signal.aborted) return;
					turn.thinkingText = (turn.thinkingText ?? "") + delta;
					if (!turn.answer) {
						turn.livePhase = "thinking";
					}
					this.waveTick = (this.waveTick + 1) % STREAM_WAVE_POSITIONS.length;
					this.notify();
				},
				onToolStart: (ev) => {
					if (abortController.signal.aborted) return;
					if (!turn.tools) turn.tools = [];
					if (!turn.timeline) turn.timeline = [];
					const toolRecord: ToolCallRecord = {
						id: ev.id,
						name: ev.name,
						target: ev.target,
						status: "running",
						summary: "running…",
						args: ev.args,
						output: "",
						expanded: false,
					};
					turn.tools.push(toolRecord);
					turn.timeline.push({ kind: "tool", toolId: ev.id });
					turn.livePhase = "tool";
					this.notify();
				},
				onToolUpdate: (ev) => {
					if (abortController.signal.aborted) return;
					const tool = turn.tools?.find((t) => t.id === ev.id);
					if (!tool) return;
					if (ev.summary !== undefined) tool.summary = ev.summary;
					if (ev.output !== undefined) tool.output = ev.output;
					this.notify();
				},
				onToolEnd: (ev) => {
					if (abortController.signal.aborted) return;
					const tool = turn.tools?.find((t) => t.id === ev.id);
					if (tool) {
						tool.status = ev.status;
						if (ev.summary !== undefined) tool.summary = ev.summary;
						if (ev.output !== undefined) tool.output = ev.output;
						if (ev.durationMs !== undefined) tool.durationMs = ev.durationMs;
					}
					this.notify();
				},
				onPhase: (phase) => {
					if (abortController.signal.aborted) return;
					turn.livePhase = phase;
					this.notify();
				},
				onStatus: (message: string | undefined) => {
					if (abortController.signal.aborted) return;
					this.state.statusMessage = message;
					this.state.statusKind = message ? "info" : undefined;
					this.notify();
				},
			});
			if (!abortController.signal.aborted && typeof finalText === "string" && finalText.length > 0 && turn.answer.length === 0) {
				turn.answer = finalText;
				appendTimelineText(finalText);
			}
		} catch (err) {
			if (!abortController.signal.aborted) {
				turn.error = err instanceof Error ? err.message : String(err);
				if (!turn.timeline) turn.timeline = [];
				turn.timeline.push({ kind: "error", text: turn.error });
				this.state.statusMessage = `Error: ${turn.error}`;
				this.state.statusKind = "danger";
			}
		} finally {
			if (this.activeAbort === abortController) {
				this.activeAbort = null;
			}
			turn.streaming = false;
			turn.finishedAt = Date.now();
			if (!this.state.open && !abortController.signal.aborted) {
				this.unreadWhileHidden = true;
				this.onBackgroundComplete?.(turn);
			}
			this.notify();
		}

		return turn;
	}

	async copyLastAnswer(): Promise<boolean> {
		const lastWithAnswer = [...this.state.turns].reverse().find((t) => t.answer.trim().length > 0);
		if (!lastWithAnswer) {
			this.state.statusMessage = "Nothing to copy";
			this.state.statusKind = "info";
			this.notify();
			return false;
		}
		if (!this.copyFn) {
			this.state.statusMessage = "Copy unavailable";
			this.state.statusKind = "danger";
			this.notify();
			return false;
		}
		try {
			await this.copyFn(lastWithAnswer.answer);
			this.state.statusMessage = "Copied last answer";
			this.state.statusKind = "success";
			this.notify();
			return true;
		} catch (err) {
			const msg = err instanceof Error ? err.message : String(err);
			this.state.statusMessage = `Copy failed: ${msg}`;
			this.state.statusKind = "danger";
			this.notify();
			return false;
		}
	}

	clear(): void {
		this.abortStream();
		this.onClear?.();
		this.transcriptCache.clear();
		this.state.turns = [];
		this.state.scrollOffset = 0;
		this.transcriptCursor = 0;
		this.followLive = true;
		this.unreadWhileHidden = false;
		this.state.statusMessage = "Side-chat cleared";
		this.state.statusKind = "info";
		this.notify();
	}

	async promoteToFork(): Promise<boolean> {
		if (this.state.turns.length === 0) {
			this.state.statusMessage = "No turns to promote";
			this.state.statusKind = "info";
			this.notify();
			return false;
		}
		if (!this.promoteToForkFn) {
			this.state.statusMessage = "Promote unavailable";
			this.state.statusKind = "danger";
			this.notify();
			return false;
		}
		const snapshot =
			this.lastSnapshot ??
			buildBtwContextSnapshot(this.getContextInput?.() ?? { sessionId: this.state.sessionId });
		const seedPrompt = formatBtwPromotionSeed(this.state.turns);
		try {
			await this.promoteToForkFn({
				turns: this.state.turns.map((t) => ({ ...t })),
				contextSnapshot: snapshot,
				seedPrompt,
			});
			this.state.statusMessage = "Promoted to forked thread";
			this.state.statusKind = "success";
			this.notify();
			return true;
		} catch (err) {
			const msg = err instanceof Error ? err.message : String(err);
			this.state.statusMessage = `Promote failed: ${msg}`;
			this.state.statusKind = "danger";
			this.notify();
			return false;
		}
	}

	private pushInputHistory(entry: string): void {
		if (this.inputHistory.at(-1) !== entry) {
			this.inputHistory.push(entry);
			if (this.inputHistory.length > 50) this.inputHistory.shift();
		}
		this.inputHistoryIdx = -1;
	}

	private insertInputText(str: string): void {
		if (!str) return;
		this.state.inputValue =
			this.state.inputValue.slice(0, this.state.inputCursor) +
			str +
			this.state.inputValue.slice(this.state.inputCursor);
		this.state.inputCursor += str.length;
		this.inputHistoryIdx = -1;
		this.notify();
	}

	private toggleToolExpanded(turnId: string, toolIndex: number, lineIndex?: number): boolean {
		const turn = this.state.turns.find((t) => t.id === turnId);
		const tool = turn?.tools?.[toolIndex];
		if (!tool) return false;
		tool.expanded = !tool.expanded;
		this.followLive = false;
		if (lineIndex !== undefined) {
			this.transcriptCursor = Math.max(0, Math.min(Math.max(0, this.lastTranscriptLines.length - 1), lineIndex));
		}
		this.notify();
		return true;
	}

	private findToolHeaderLine(turnId: string, toolIndex: number): number {
		for (let i = 0; i < this.lastTranscriptLines.length; i++) {
			const entry = this.lastTranscriptLines[i]!;
			if (entry.checkpointId === turnId && entry.toolIndex === toolIndex && entry.toolToggleRow) {
				return i;
			}
		}
		return -1;
	}

	private findNearestToolLine(fromIdx: number): number {
		const total = this.lastTranscriptLines.length;
		if (total === 0) return -1;
		for (let i = Math.max(0, fromIdx); i < total; i++) {
			const e = this.lastTranscriptLines[i]!;
			if (e.toolIndex !== undefined && e.toolToggleRow !== false) return i;
		}
		for (let i = Math.min(total - 1, fromIdx - 1); i >= 0; i--) {
			const e = this.lastTranscriptLines[i]!;
			if (e.toolIndex !== undefined && e.toolToggleRow !== false) return i;
		}
		return -1;
	}

	handleKey(data: string): boolean {
		if (!this.state.open) return false;
		if (isKeyRelease(data) || isKittyKeyRelease(data)) return true;

		// Stateful bracketed paste handling (in input mode)
		if (this.state.focus === "input" && (this.inBracketedPaste || data.includes("\x1b[200~"))) {
			let chunk = data;
			if (!this.inBracketedPaste) {
				const startIdx = chunk.indexOf("\x1b[200~");
				chunk = chunk.slice(startIdx + 6);
				this.inBracketedPaste = true;
			}
			const endIdx = chunk.indexOf("\x1b[201~");
			if (endIdx !== -1) {
				chunk = chunk.slice(0, endIdx);
				this.inBracketedPaste = false;
			}
			const clean = sanitizeInputChunk(chunk, true);
			if (clean.length > 0) this.insertInputText(clean);
			return true;
		}
		if (data === "\x1b[201~") {
			this.inBracketedPaste = false;
			return true;
		}

		const ch = extractPrintableInput(data);

		// Ctrl+C explicitly aborts an active stream; when idle clears non-empty input, else hides panel
		if (matchesKey(data, "ctrl+c") || data === "\x03") {
			if (this.isStreaming()) {
				this.abortStream();
			} else if (this.state.focus === "input" && this.state.inputValue.length > 0) {
				this.state.inputValue = "";
				this.state.inputCursor = 0;
				this.inputHistoryIdx = -1;
				this.notify();
			} else {
				this.hide();
			}
			return true;
		}

		// Esc ALWAYS hides/minimizes the panel WITHOUT stopping any active background stream
		if (matchesKey(data, "escape") || data === "\x1b" || data === "\x1b[27u") {
			this.hide();
			return true;
		}

		// Ctrl+Y copies last answer anytime
		if (matchesKey(data, "ctrl+y")) {
			void this.copyLastAnswer();
			return true;
		}

		// Alt+F promotes to forked thread anytime (works in INSERT and NAV)
		if (matchesKey(data, "alt+f")) {
			void this.promoteToFork();
			return true;
		}

		// Alt+X clears side-chat anytime (works in INSERT and NAV)
		if (matchesKey(data, "alt+x")) {
			this.clear();
			return true;
		}

		// Tab toggles focus between input prompt box and scrollable transcript NAV mode
		if (matchesKey(data, "tab") || data === "\t") {
			this.state.focus = this.state.focus === "input" ? "answer" : "input";
			if (this.state.focus === "answer") {
				const maxLine = Math.max(0, this.lastTranscriptLines.length - 1);
				if (this.transcriptCursor > maxLine) this.transcriptCursor = maxLine;
			}
			this.notify();
			return true;
		}

		// PageUp / PageDown always scroll the transcript pane
		if (matchesKey(data, "pageUp")) {
			this.scrollBy(-Math.max(1, this.lastViewportHeight - 1), true);
			return true;
		}
		if (matchesKey(data, "pageDown")) {
			this.scrollBy(Math.max(1, this.lastViewportHeight - 1), true);
			return true;
		}

		// ── Transcript NAV mode (mirrors regular LazyPi transcript keybinds) ──
		if (this.state.focus === "answer") {
			const { shiftJCount, shiftKCount, lowerJCount, lowerKCount } = getVerticalScrollCounts(data, ch);
			const fullPage = Math.max(1, this.lastViewportHeight - 1);
			const halfPage = Math.max(3, Math.floor(this.lastViewportHeight / 2));

			if (shiftJCount > 0) {
				this.scrollBy(fullPage * shiftJCount, true);
				return true;
			}
			if (shiftKCount > 0) {
				this.scrollBy(-fullPage * shiftKCount, true);
				return true;
			}
			if (lowerJCount > 0) {
				this.moveTranscriptCursor(lowerJCount);
				return true;
			}
			if (lowerKCount > 0) {
				this.moveTranscriptCursor(-lowerKCount);
				return true;
			}
			if (matchesKey(data, "ctrl+d")) {
				this.scrollBy(halfPage, true);
				return true;
			}
			if (matchesKey(data, "ctrl+u")) {
				this.scrollBy(-halfPage, true);
				return true;
			}
			if (ch === "g") {
				this.followLive = false;
				this.state.scrollOffset = 0;
				this.transcriptCursor = 0;
				this.notify();
				return true;
			}
			if (ch === "G") {
				this.followLive = true;
				this.state.scrollOffset = this.lastMaxScroll;
				this.transcriptCursor = Math.max(0, this.lastTranscriptLines.length - 1);
				this.notify();
				return true;
			}
			if (ch === " " || matchesKey(data, "space") || matchesKey(data, "enter") || data === "\r") {
				const cur = this.lastTranscriptLines[this.transcriptCursor];
				if (cur?.checkpointId && cur.toolIndex !== undefined) {
					const headerIdx = this.findToolHeaderLine(cur.checkpointId, cur.toolIndex);
					this.toggleToolExpanded(cur.checkpointId, cur.toolIndex, headerIdx >= 0 ? headerIdx : this.transcriptCursor);
					return true;
				}
				const nearest = this.findNearestToolLine(this.transcriptCursor);
				if (nearest >= 0) {
					this.followLive = false;
					this.transcriptCursor = nearest;
					this.ensureCursorVisible();
					this.notify();
				}
				return true;
			}
			if (ch === "i" || ch === "a") {
				this.state.focus = "input";
				this.notify();
				return true;
			}
			if (ch === "y") {
				void this.copyLastAnswer();
				return true;
			}
			if (ch === "f") {
				void this.promoteToFork();
				return true;
			}
			if (ch === "x") {
				this.clear();
				return true;
			}
			if (ch === "q") {
				this.hide();
				return true;
			}
			return true;
		}

		// ── Input mode (mirrors regular LazyPi PromptInput keybinds) ──────────
		if (matchesKey(data, "shift+enter") || matchesKey(data, "ctrl+j")) {
			this.insertInputText("\n");
			return true;
		}

		if (matchesKey(data, "enter") || data === "\r" || data === "\n" || data === "\x1b[13u") {
			const q = this.state.inputValue.trim();
			if (q.length > 0) {
				this.pushInputHistory(q);
				this.state.inputValue = "";
				this.state.inputCursor = 0;
				void this.ask(q);
			}
			return true;
		}

		// Word navigation & deletion (check before single-char arrows & backspace)
		if (isWordLeftKey(data)) {
			this.state.inputCursor = findPrevWordBoundary(this.state.inputValue, this.state.inputCursor);
			this.notify();
			return true;
		}
		if (isWordRightKey(data)) {
			this.state.inputCursor = findNextWordBoundary(this.state.inputValue, this.state.inputCursor);
			this.notify();
			return true;
		}
		if (isWordBackspaceKey(data)) {
			if (this.state.inputCursor > 0) {
				const target = findPrevWordBoundary(this.state.inputValue, this.state.inputCursor);
				this.state.inputValue =
					this.state.inputValue.slice(0, target) + this.state.inputValue.slice(this.state.inputCursor);
				this.state.inputCursor = target;
				this.notify();
			}
			return true;
		}
		if (isWordDeleteForwardKey(data)) {
			if (this.state.inputCursor < this.state.inputValue.length) {
				const target = findNextWordBoundary(this.state.inputValue, this.state.inputCursor);
				this.state.inputValue =
					this.state.inputValue.slice(0, this.state.inputCursor) + this.state.inputValue.slice(target);
				this.notify();
			}
			return true;
		}

		// Cursor movement & readline shortcuts
		if (matchesKey(data, "left") || matchesKey(data, "ctrl+b")) {
			this.state.inputCursor = prevCodePointIndex(this.state.inputValue, this.state.inputCursor);
			this.notify();
			return true;
		}
		if (matchesKey(data, "right") || matchesKey(data, "ctrl+f")) {
			this.state.inputCursor = nextCodePointIndex(this.state.inputValue, this.state.inputCursor);
			this.notify();
			return true;
		}
		if (matchesKey(data, "home") || matchesKey(data, "ctrl+a")) {
			const lineStart = this.state.inputValue.lastIndexOf("\n", Math.max(0, this.state.inputCursor - 1)) + 1;
			this.state.inputCursor = lineStart;
			this.notify();
			return true;
		}
		if (matchesKey(data, "end") || matchesKey(data, "ctrl+e")) {
			const nextNl = this.state.inputValue.indexOf("\n", this.state.inputCursor);
			this.state.inputCursor = nextNl === -1 ? this.state.inputValue.length : nextNl;
			this.notify();
			return true;
		}
		if (matchesKey(data, "ctrl+u")) {
			const lineStart = this.state.inputValue.lastIndexOf("\n", Math.max(0, this.state.inputCursor - 1)) + 1;
			this.state.inputValue =
				this.state.inputValue.slice(0, lineStart) + this.state.inputValue.slice(this.state.inputCursor);
			this.state.inputCursor = lineStart;
			this.notify();
			return true;
		}
		if (matchesKey(data, "ctrl+k")) {
			const nextNl = this.state.inputValue.indexOf("\n", this.state.inputCursor);
			const end = nextNl === -1 ? this.state.inputValue.length : nextNl;
			this.state.inputValue =
				this.state.inputValue.slice(0, this.state.inputCursor) + this.state.inputValue.slice(end);
			this.notify();
			return true;
		}
		if (matchesKey(data, "backspace") || data === "\x7f") {
			if (this.state.inputCursor > 0) {
				const prev = prevCodePointIndex(this.state.inputValue, this.state.inputCursor);
				this.state.inputValue =
					this.state.inputValue.slice(0, prev) + this.state.inputValue.slice(this.state.inputCursor);
				this.state.inputCursor = prev;
				this.notify();
			}
			return true;
		}
		if (matchesKey(data, "delete")) {
			if (this.state.inputCursor < this.state.inputValue.length) {
				const next = nextCodePointIndex(this.state.inputValue, this.state.inputCursor);
				this.state.inputValue =
					this.state.inputValue.slice(0, this.state.inputCursor) + this.state.inputValue.slice(next);
				this.notify();
			}
			return true;
		}
		if (matchesKey(data, "up")) {
			const visualLines = wrapPromptVisualLines(this.state.inputValue, this.lastWrapWidth);
			const pos = locateCursorInLines(visualLines, this.state.inputCursor);
			if (pos.row > 0) {
				const prev = visualLines[pos.row - 1]!;
				this.state.inputCursor = Math.min(prev.end, prev.start + pos.col);
				this.notify();
				return true;
			}
			if (this.state.inputValue.length === 0 && this.inputHistoryIdx === -1 && this.lastMaxScroll > 0) {
				this.scrollBy(-1, true);
				return true;
			}
			if (this.inputHistory.length > 0) {
				if (this.inputHistoryIdx === -1) {
					this.draftBeforeHistory = this.state.inputValue;
					this.inputHistoryIdx = this.inputHistory.length - 1;
				} else if (this.inputHistoryIdx > 0) {
					this.inputHistoryIdx--;
				}
				const entry = this.inputHistory[this.inputHistoryIdx] ?? "";
				this.state.inputValue = entry;
				this.state.inputCursor = entry.length;
				this.notify();
			}
			return true;
		}
		if (matchesKey(data, "down")) {
			const visualLines = wrapPromptVisualLines(this.state.inputValue, this.lastWrapWidth);
			const pos = locateCursorInLines(visualLines, this.state.inputCursor);
			if (pos.row < visualLines.length - 1) {
				const next = visualLines[pos.row + 1]!;
				this.state.inputCursor = Math.min(next.end, next.start + pos.col);
				this.notify();
				return true;
			}
			if (this.inputHistoryIdx !== -1) {
				if (this.inputHistoryIdx < this.inputHistory.length - 1) {
					this.inputHistoryIdx++;
					const entry = this.inputHistory[this.inputHistoryIdx] ?? "";
					this.state.inputValue = entry;
					this.state.inputCursor = entry.length;
				} else {
					this.inputHistoryIdx = -1;
					this.state.inputValue = this.draftBeforeHistory;
					this.state.inputCursor = this.draftBeforeHistory.length;
				}
				this.notify();
				return true;
			}
			if (this.state.inputValue.length === 0 && this.lastMaxScroll > 0) {
				this.scrollBy(1, true);
			}
			return true;
		}

		// Printable characters (Kitty CSI-u, modifyOtherKeys, plain UTF-8)
		const decoded = ch ?? (!data.startsWith("\x1b") ? sanitizeInputChunk(data) : "");
		if (decoded.length > 0) {
			const clean = sanitizeInputChunk(decoded);
			if (clean.length > 0) {
				this.insertInputText(clean);
			}
			return true;
		}

		// Consume all unrecognized/non-actionable keys while open so nothing leaks to underlying panes
		return true;
	}

	handleMouse(event: BtwMouseEvent): boolean {
		if (!this.state.open) return false;
		if (event.button === "wheel_up") {
			this.scrollBy(-3, true);
			return true;
		}
		if (event.button === "wheel_down") {
			this.scrollBy(3, true);
			return true;
		}
		if (event.button === "left") {
			// Check most-specific (later-added) hit regions first so tool rows win over general transcript area
			for (let i = this.lastHitRegions.length - 1; i >= 0; i--) {
				const region = this.lastHitRegions[i]!;
				if (
					event.x >= region.x &&
					event.x < region.x + region.width &&
					event.y >= region.y &&
					event.y < region.y + region.height
				) {
					this.dispatchHitAction(region.action);
					return true;
				}
			}
		}
		return false;
	}

	private dispatchHitAction(action: BtwHitAction): void {
		switch (action.type) {
			case "copy":
				void this.copyLastAnswer();
				break;
			case "promote":
				void this.promoteToFork();
				break;
			case "clear":
				this.clear();
				break;
			case "stop":
				this.abortStream();
				break;
			case "close":
				this.hide();
				break;
			case "focus_input":
				this.state.focus = "input";
				this.notify();
				break;
			case "focus_answer":
				this.state.focus = "answer";
				this.notify();
				break;
			case "toggle_tool":
				this.state.focus = "answer";
				this.toggleToolExpanded(action.turnId, action.toolIndex, action.lineIndex);
				break;
		}
	}

	private ensureCursorVisible(): void {
		if (this.transcriptCursor < this.state.scrollOffset) {
			this.state.scrollOffset = this.transcriptCursor;
		} else if (this.transcriptCursor >= this.state.scrollOffset + this.lastViewportHeight) {
			this.state.scrollOffset = Math.max(0, this.transcriptCursor - this.lastViewportHeight + 1);
		}
		this.state.scrollOffset = Math.max(0, Math.min(this.lastMaxScroll, this.state.scrollOffset));
	}

	private moveTranscriptCursor(delta: number): void {
		const total = this.lastTranscriptLines.length;
		if (total === 0) return;
		const maxLine = total - 1;
		const next = Math.max(0, Math.min(maxLine, this.transcriptCursor + delta));
		this.transcriptCursor = next;
		this.ensureCursorVisible();
		if (delta < 0) {
			this.followLive = false;
		} else if (next >= maxLine && this.state.scrollOffset >= this.lastMaxScroll) {
			this.followLive = true;
		}
		this.notify();
	}

	private scrollBy(delta: number, syncCursor = false): void {
		const clampedCurrent = Math.min(this.state.scrollOffset, this.lastMaxScroll);
		const next = Math.max(0, Math.min(this.lastMaxScroll, clampedCurrent + delta));
		this.state.scrollOffset = next;
		if (delta < 0) {
			this.followLive = false;
		} else if (next >= this.lastMaxScroll) {
			this.followLive = true;
		}
		if (syncCursor && this.lastTranscriptLines.length > 0) {
			const maxLine = this.lastTranscriptLines.length - 1;
			this.transcriptCursor = Math.max(
				next,
				Math.min(Math.min(maxLine, next + Math.max(0, this.lastViewportHeight - 1)), this.transcriptCursor + delta),
			);
		}
		this.notify();
	}

	private notify(): void {
		this.onStateChange?.();
	}

	private buildTurnCheckpoints(): Checkpoint[] {
		return this.state.turns.map((turn, idx) => {
			const timeline: RawTimelineEntry[] = [];
			if (turn.timeline && turn.timeline.length > 0) {
				for (const item of turn.timeline) {
					if (item.kind === "tool") {
						timeline.push(item);
					} else if (item.kind === "assistant") {
						timeline.push({ kind: "assistant", text: sanitizeOutput(item.text) });
					} else {
						timeline.push({ kind: "error", text: sanitizeOutput(item.text), aborted: item.aborted });
					}
				}
			} else if (turn.error) {
				if (turn.answer) timeline.push({ kind: "assistant", text: sanitizeOutput(turn.answer) });
				timeline.push({ kind: "error", text: sanitizeOutput(turn.error) });
			} else if (turn.aborted) {
				if (turn.answer) timeline.push({ kind: "assistant", text: sanitizeOutput(turn.answer) });
				timeline.push({ kind: "error", text: "Stream cancelled", aborted: true });
			}

			return {
				id: turn.id,
				index: idx + 1,
				title: "",
				explicitTitle: false,
				pinned: false,
				streaming: turn.streaming,
				livePhase: turn.livePhase,
				createdAt: turn.startedAt,
				userPrompt: sanitizeOutput(turn.question),
				assistantText: sanitizeOutput(turn.answer),
				thinkingText: sanitizeOutput(turn.thinkingText ?? ""),
				tools: turn.tools ?? [],
				timeline: timeline.length > 0 ? timeline : undefined,
				diffs: [],
			};
		});
	}

	private applyCursorMarker(line: string, width: number, focused: boolean, glyphs: ReturnType<typeof getGlyphs>): string {
		const marker = focused
			? paint(glyphs.caretRight, PALETTE.accent, PALETTE.bold)
			: paint(glyphs.caretRight, PALETTE.inkMuted);
		if (line.startsWith(" ")) {
			return padRight(truncateToWidth(`${marker}${line.slice(1)}`, width, ""), width);
		}
		if (!line) {
			return padRight(marker, width);
		}
		return padRight(truncateToWidth(`${marker}${line}`, width, ""), width);
	}

	private renderBoxedPrompt(
		boxWidth: number,
		maxInnerLines: number,
		focused: boolean,
		streaming: boolean,
		livePhase: Checkpoint["livePhase"] | undefined,
		spinnerFrame: number,
		glyphs: ReturnType<typeof getGlyphs>,
	): string[] {
		const innerW = boxWidth - 2;
		const wrapW = Math.max(8, innerW - 5);
		this.lastWrapWidth = wrapW;
		const borderColor = focused
			? PALETTE.accent
			: streaming
				? PALETTE.success
				: PALETTE.border;
		const chevron = paint(`${glyphs.promptChevron} `, focused ? PALETTE.accent : PALETTE.inkMuted, PALETTE.bold);
		const contPrefix = "  ";

		const visualLines = wrapPromptVisualLines(this.state.inputValue, wrapW);
		const curPos = locateCursorInLines(visualLines, this.state.inputCursor);
		const visibleCount = Math.max(1, Math.min(maxInnerLines, visualLines.length));

		let scrollTop = 0;
		if (visualLines.length > visibleCount) {
			scrollTop = Math.max(
				0,
				Math.min(visualLines.length - visibleCount, curPos.row - visibleCount + 1),
			);
		}

		const promptBody: string[] = [];
		for (let i = 0; i < visibleCount; i++) {
			const rowIdx = scrollTop + i;
			const vline = visualLines[rowIdx]!;
			const prefix = rowIdx === 0 ? chevron : contPrefix;
			const safeText = sanitizeOutput(vline.text);

			let lineDisplay: string;
			if (focused && rowIdx === curPos.row) {
				if (this.state.inputValue.length === 0) {
					const placeholder = "Ask follow-up (/btw)...";
					lineDisplay = `${CURSOR_MARKER}${PALETTE.inverse} ${PALETTE.reset}${paint(truncateToWidth(placeholder, Math.max(0, wrapW - 1), ""), PALETTE.inkMuted)}`;
				} else {
					const safeCol = Math.min(curPos.col, safeText.length);
					const leftPart = safeText.slice(0, safeCol);
					const cursorEnd = safeCol < safeText.length ? nextCodePointIndex(safeText, safeCol) : safeCol;
					const cursorChar = safeCol < safeText.length ? safeText.slice(safeCol, cursorEnd) : " ";
					const rightPart = safeText.slice(cursorEnd);
					lineDisplay =
						`${paint(leftPart, PALETTE.ink)}` +
						`${CURSOR_MARKER}${PALETTE.inverse}${cursorChar}${PALETTE.reset}` +
						`${paint(rightPart, PALETTE.ink)}`;
				}
			} else if (focused) {
				lineDisplay = paint(safeText, PALETTE.ink);
			} else if (this.state.inputValue.length === 0 && rowIdx === 0) {
				lineDisplay = paint(truncateToWidth("Press i or Tab to type follow-up...", wrapW, "…"), PALETTE.inkMuted);
			} else {
				lineDisplay = paint(truncateToWidth(safeText, wrapW + 1, "…"), PALETTE.inkSecondary);
			}

			promptBody.push(fillRow(` ${prefix}${lineDisplay}`, "", innerW));
		}

		const titleRich = streaming
			? formatStreamingBadge(livePhase, spinnerFrame, boxWidth < 56)
			: undefined;
		const bottomRight =
			visualLines.length > visibleCount
				? paint(`L${curPos.row + 1}/${visualLines.length}`, PALETTE.inkMuted)
				: undefined;

		return renderBoxPane({
			title: "",
			titleRich,
			bottomRight,
			width: boxWidth,
			height: visibleCount + 2,
			focused,
			borderColor,
			lines: promptBody,
		});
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
		const activeTurn = [...this.state.turns].reverse().find((t) => t.streaming);
		const livePhase = this.getActiveTurnPhase();
		const spinnerFrame = options?.spinnerFrame ?? this.waveTick;

		// Build transcript lines using the exact regular-chat TranscriptSectionCache
		const transcriptLines: TranscriptLine[] = [];
		const contentW = Math.max(4, innerW);
		if (this.state.turns.length === 0) {
			const emptyHint = wrapPlain(
				"Ask an ephemeral side-question. Main history & prompt cache stay untouched. Press Esc anytime to hide while it keeps running in the background.",
				Math.max(4, contentW - 4),
			);
			transcriptLines.push({ line: "" });
			for (const l of emptyHint) {
				transcriptLines.push({ line: `  ${paint(l, PALETTE.inkMuted)}` });
			}
		} else {
			const ckpts = this.buildTurnCheckpoints();
			const activeId = activeTurn?.id ?? ckpts[ckpts.length - 1]?.id;
			this.transcriptCache.buildFullTranscriptLines(ckpts, activeId, contentW, this.mdRenderer, transcriptLines);
		}
		this.lastTranscriptLines = transcriptLines;

		// Decide whether we have room for the full regular-chat boxed multiline prompt
		const useBoxedPrompt = innerW >= 26 && innerH >= 7;
		const hasFooter = innerH >= 3;
		const hasInput = innerH >= 2;
		let promptBoxLines: string[] = [];
		if (useBoxedPrompt) {
			const maxPromptInner = Math.max(1, Math.min(4, innerH - 5));
			promptBoxLines = this.renderBoxedPrompt(
				innerW,
				maxPromptInner,
				this.state.focus === "input",
				streaming,
				livePhase,
				spinnerFrame,
				glyphs,
			);
		}

		const hasCompactDivider = !useBoxedPrompt && innerH >= 4;
		const reservedBottom = useBoxedPrompt
			? promptBoxLines.length + (hasFooter ? 1 : 0)
			: (hasCompactDivider ? 1 : 0) + (hasInput ? 1 : 0) + (hasFooter ? 1 : 0);
		const viewportH = Math.max(0, innerH - reservedBottom);
		this.lastViewportHeight = Math.max(1, viewportH);
		this.lastMaxScroll = Math.max(0, transcriptLines.length - viewportH);

		const maxLineIdx = Math.max(0, transcriptLines.length - 1);
		if (this.followLive) {
			this.state.scrollOffset = this.lastMaxScroll;
			this.transcriptCursor = maxLineIdx;
		} else {
			this.state.scrollOffset = Math.max(0, Math.min(this.lastMaxScroll, this.state.scrollOffset));
			this.transcriptCursor = Math.max(0, Math.min(maxLineIdx, this.transcriptCursor));
		}

		const hitRegions: BtwHitRegion[] = [];
		if (viewportH > 0 && innerW > 0) {
			hitRegions.push({
				x: xOffset + 1,
				y: yOffset + 1,
				width: innerW,
				height: viewportH,
				action: { type: "focus_answer" },
			});
		}

		const bodyLines: string[] = [];
		const showNavCursor = this.state.focus === "answer" && this.state.turns.length > 0;
		for (let i = 0; i < viewportH; i++) {
			const lineIdx = this.state.scrollOffset + i;
			const entry = transcriptLines[lineIdx];
			const safeLine = sanitizeOutput(entry?.line ?? "");
			const rendered =
				showNavCursor && entry !== undefined && lineIdx === this.transcriptCursor
					? this.applyCursorMarker(safeLine, innerW, true, glyphs)
					: padRight(truncateToWidth(safeLine, innerW, ""), innerW);
			bodyLines.push(rendered);

			if (entry?.checkpointId && entry.toolIndex !== undefined && entry.toolToggleRow !== false && innerW > 0) {
				hitRegions.push({
					x: xOffset + 1,
					y: yOffset + 1 + i,
					width: innerW,
					height: 1,
					action: {
						type: "toggle_tool",
						turnId: entry.checkpointId,
						toolIndex: entry.toolIndex,
						lineIndex: lineIdx,
					},
				});
			}
		}

		// Prompt area (full boxed multiline prompt matching regular chat, or compact fallback on tiny screens)
		if (useBoxedPrompt) {
			const promptStartY = yOffset + 1 + viewportH;
			if (innerW > 0) {
				hitRegions.push({
					x: xOffset + 1,
					y: promptStartY,
					width: innerW,
					height: promptBoxLines.length,
					action: { type: "focus_input" },
				});
			}
			for (const pl of promptBoxLines) {
				bodyLines.push(padRight(truncateToWidth(sanitizeOutput(pl), innerW, ""), innerW));
			}
		} else {
			if (hasCompactDivider) {
				bodyLines.push(paint(glyphs.dashRule.repeat(innerW), PALETTE.border));
			}
			if (hasInput) {
				const inputRowY = yOffset + 1 + viewportH + (hasCompactDivider ? 1 : 0);
				if (innerW > 0) {
					hitRegions.push({
						x: xOffset + 1,
						y: inputRowY,
						width: innerW,
						height: 1,
						action: { type: "focus_input" },
					});
				}
				const inputPrefix = paint(
					` ${glyphs.promptChevron} `,
					this.state.focus === "input" ? PALETTE.accent : PALETTE.inkMuted,
				);
				const prefixW = visibleWidth(inputPrefix);
				const inputAvailW = Math.max(0, innerW - prefixW);
				const inputBody = renderScrolledSingleLineInput(
					this.state.inputValue,
					this.state.inputCursor,
					"Ask follow-up (/btw)...",
					this.state.focus === "input",
					inputAvailW,
				);
				bodyLines.push(padRight(truncateToWidth(`${inputPrefix}${inputBody}`, innerW, ""), innerW));
			}
		}

		// Action / keybind footer row with exact clickable hit regions
		if (hasFooter) {
			const actionRowY =
				yOffset +
				1 +
				viewportH +
				(useBoxedPrompt ? promptBoxLines.length : (hasCompactDivider ? 1 : 0) + (hasInput ? 1 : 0));
			const inNav = this.state.focus === "answer";
			const buttons: Array<{ label: string; action: BtwHitAction; color?: string }> = inNav
				? [
						{ label: "[y Copy]", action: { type: "copy" } },
						{ label: "[f Promote]", action: { type: "promote" } },
						{ label: "[x Clear]", action: { type: "clear" } },
						...(streaming ? [{ label: "[Ctrl+C Stop]", action: { type: "stop" as const }, color: PALETTE.danger }] : []),
						{ label: "[Esc Hide]", action: { type: "close" } },
					]
				: [
						{ label: "[Ctrl+Y Copy]", action: { type: "copy" } },
						{ label: "[Alt+F Promote]", action: { type: "promote" } },
						{ label: "[Alt+X Clear]", action: { type: "clear" } },
						...(streaming ? [{ label: "[Ctrl+C Stop]", action: { type: "stop" as const }, color: PALETTE.danger }] : []),
						{ label: "[Esc Hide]", action: { type: "close" } },
					];

			let innerPos = 1;
			const footerParts: string[] = [];
			for (const btn of buttons) {
				const w = visibleWidth(btn.label);
				if (innerPos + w <= innerW) {
					hitRegions.push({
						x: xOffset + 1 + innerPos,
						y: actionRowY,
						width: w,
						height: 1,
						action: btn.action,
					});
					footerParts.push(paint(btn.label, btn.color ?? PALETTE.info));
					innerPos += w + 1;
				}
			}

			if (this.state.statusMessage) {
				const safeStatus = sanitizeOutput(this.state.statusMessage);
				const statusColor =
					this.state.statusKind === "danger"
						? PALETTE.danger
						: this.state.statusKind === "success"
							? PALETTE.success
							: PALETTE.inkMuted;
				footerParts.push(paint(safeStatus, statusColor));
			} else if (innerPos + 20 < innerW) {
				const modeHint =
					this.state.focus === "input"
						? "Tab scroll · Shift+Enter newline"
						: "i prompt · j/k scroll · Space tool";
				footerParts.push(paint(`· ${modeHint}`, PALETTE.inkMuted));
			}

			const footerLine = truncateToWidth(` ${footerParts.join(" ")}`, innerW, "");
			bodyLines.push(padRight(footerLine, innerW));
		}
		this.lastHitRegions = hitRegions;

		// Header right badge (live animated streaming + elapsed, or mode indicator)
		const modeBadge =
			this.state.focus === "input"
				? paint("INSERT", PALETTE.accent, PALETTE.bold)
				: paint("NAV", PALETTE.info, PALETTE.bold);
		let rightRich: string;
		if (streaming && activeTurn) {
			const elapsed = formatElapsedShort(Date.now() - activeTurn.startedAt);
			const badge = formatStreamingBadge(livePhase, spinnerFrame, true);
			rightRich = `${badge} ${paint(elapsed, PALETTE.inkMuted)} · ${modeBadge}`;
		} else {
			rightRich = `${modeBadge} ${paint(this.state.focus === "input" ? "· Tab:NAV" : "· i:prompt", PALETTE.inkMuted)}`;
		}

		const scrollPct =
			this.lastMaxScroll > 0
				? `${Math.round((this.state.scrollOffset / this.lastMaxScroll) * 100)}%`
				: "";

		const box = renderBoxPane({
			title: "/btw side-chat",
			rightRich,
			bottomLeft: paint(
				streaming ? "Esc hides & keeps running in background" : "ephemeral fork · main history untouched",
				PALETTE.inkMuted,
			),
			bottomRight: scrollPct ? paint(`${glyphs.caretDown} ${scrollPct}`, PALETTE.inkMuted) : undefined,
			width: safeW,
			height: safeH,
			focused: true,
			lines: bodyLines,
		});

		return box.slice(0, safeH).map((line) => truncateToWidth(sanitizeOutput(line), safeW, ""));
	}
}
