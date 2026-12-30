import {
	CURSOR_MARKER,
	isKeyRelease,
	matchesKey,
	truncateToWidth,
	visibleWidth,
} from "@earendil-works/pi-tui";
import {
	PALETTE,
	padRight,
	paint,
	renderBoxPane,
	renderInputText,
	sanitizeTerminalLine,
	stripForcedBg,
	wrapPlain,
} from "./ansi.ts";
import { extractPlainMessageText } from "./checkpoints.ts";
import { TranscriptMarkdownRenderer } from "./markdown.ts";
import { extractPrintableInput } from "./prompt-input.ts";
import { getGlyphs } from "./terminal.ts";
import type { Checkpoint } from "./types.ts";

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

function sanitizeInputChunk(raw: string): string {
	let out = raw.replace(/\x1b\[200~/g, "").replace(/\x1b\[201~/g, "");
	out = out
		.replace(/\x1b\][\s\S]*?(?:\x07|\x1b\\)/g, "")
		.replace(/\x1b[PX^_][\s\S]*?(?:\x07|\x1b\\)/g, "")
		.replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "")
		.replace(/\x1b[@-Z\\-_]/g, "");
	out = out.replace(/[\x00-\x1f\x7f]/g, "");
	return out;
}

function renderScrolledInput(
	value: string,
	cursor: number,
	placeholder: string,
	focused: boolean,
	maxWidth: number,
): string {
	if (maxWidth <= 0) return "";
	const safeVal = sanitizeOutput(value);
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
							// Even the single newest message is longer than budget; keep its tail/head within budget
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
	streaming: boolean;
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

export interface BtwAskParams {
	question: string;
	contextSnapshot: BtwContextSnapshot;
	history: readonly BtwTurn[];
	signal: AbortSignal;
	onDelta: (delta: string) => void;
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
	| { type: "close" }
	| { type: "focus_input" }
	| { type: "focus_answer" };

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
	private readonly env: NodeJS.ProcessEnv;
	private readonly mdRenderer = new TranscriptMarkdownRenderer();
	private activeAbort: AbortController | null = null;
	private turnCounter = 0;
	private waveTick = 0;
	private lastSnapshot: BtwContextSnapshot | null = null;
	private lastHitRegions: BtwHitRegion[] = [];
	private lastViewportHeight = 10;
	private lastMaxScroll = 0;

	constructor(options: BtwOverlayControllerOptions) {
		this.askFn = options.askFn;
		this.copyFn = options.copyFn;
		this.promoteToForkFn = options.promoteToForkFn;
		this.getContextInput = options.getContextInput;
		this.onClear = options.onClear;
		this.onStateChange = options.onStateChange;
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

	open(initialQuestion?: string, contextOverride?: BtwContextSnapshotInput): Promise<BtwTurn | undefined> | undefined {
		const ctxInput = contextOverride ?? this.getContextInput?.() ?? {};
		if (ctxInput.sessionId && ctxInput.sessionId !== this.state.sessionId) {
			// Retain turns only for the current session; reset if switched to a new session
			this.abortStream();
			this.onClear?.();
			this.state.sessionId = ctxInput.sessionId;
			this.state.turns = [];
			this.state.scrollOffset = 0;
			this.lastSnapshot = null;
		}
		this.state.open = true;
		this.state.focus = "input";
		this.state.statusMessage = undefined;
		this.notify();

		const trimmed = initialQuestion?.trim() ?? "";
		if (trimmed.length > 0) {
			return this.ask(trimmed, ctxInput);
		}
		return undefined;
	}

	dismiss(): void {
		if (this.isStreaming()) {
			this.abortStream();
			return;
		}
		this.state.open = false;
		this.state.statusMessage = undefined;
		this.notify();
	}

	closeImmediate(): void {
		this.abortStream();
		this.state.open = false;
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
				turn.finishedAt = Date.now();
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
			id: `btw-${++this.turnCounter}`,
			question: trimmed,
			answer: "",
			streaming: true,
			startedAt: Date.now(),
		};
		this.state.turns.push(turn);
		this.state.statusMessage = undefined;
		this.state.scrollOffset = Number.MAX_SAFE_INTEGER; // auto-follow bottom
		const abortController = new AbortController();
		this.activeAbort = abortController;
		this.notify();

		try {
			const finalText = await this.askFn({
				question: trimmed,
				contextSnapshot: snapshot,
				history: historySnapshot,
				signal: abortController.signal,
				onDelta: (delta: string) => {
					if (abortController.signal.aborted) return;
					turn.answer += delta;
					this.waveTick = (this.waveTick + 1) % 6;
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
			}
		} catch (err) {
			if (!abortController.signal.aborted) {
				turn.error = err instanceof Error ? err.message : String(err);
				this.state.statusMessage = `Error: ${turn.error}`;
				this.state.statusKind = "danger";
			}
		} finally {
			if (this.activeAbort === abortController) {
				this.activeAbort = null;
			}
			turn.streaming = false;
			turn.finishedAt = Date.now();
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
		this.state.turns = [];
		this.state.scrollOffset = 0;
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

	handleKey(data: string): boolean {
		if (!this.state.open) return false;
		if (isKeyRelease(data)) return true;

		// Ctrl+C aborts active stream, or dismisses when idle
		if (matchesKey(data, "ctrl+c")) {
			if (this.isStreaming()) {
				this.abortStream();
			} else {
				this.dismiss();
			}
			return true;
		}

		// Esc cancels active stream if streaming, or dismisses when idle
		if (matchesKey(data, "escape")) {
			this.dismiss();
			return true;
		}

		// Ctrl+Y copies last answer anytime
		if (matchesKey(data, "ctrl+y")) {
			void this.copyLastAnswer();
			return true;
		}

		// Ctrl+F promotes to fork anytime
		if (matchesKey(data, "ctrl+f")) {
			void this.promoteToFork();
			return true;
		}

		// Tab toggles focus between input bar and scrollable answer pane
		if (matchesKey(data, "tab")) {
			this.state.focus = this.state.focus === "input" ? "answer" : "input";
			this.notify();
			return true;
		}

		// PageUp / PageDown always scroll the answer pane
		if (matchesKey(data, "pageUp")) {
			this.scrollBy(-Math.max(1, this.lastViewportHeight - 2));
			return true;
		}
		if (matchesKey(data, "pageDown")) {
			this.scrollBy(Math.max(1, this.lastViewportHeight - 2));
			return true;
		}

		if (this.state.focus === "answer") {
			if (matchesKey(data, "up") || matchesKey(data, "k")) {
				this.scrollBy(-1);
				return true;
			}
			if (matchesKey(data, "down") || matchesKey(data, "j")) {
				this.scrollBy(1);
				return true;
			}
			if (matchesKey(data, "y")) {
				void this.copyLastAnswer();
				return true;
			}
			if (matchesKey(data, "f")) {
				void this.promoteToFork();
				return true;
			}
			if (matchesKey(data, "x")) {
				this.clear();
				return true;
			}
			return true;
		}

		// Input mode
		if (matchesKey(data, "enter") || data === "\r" || data === "\n") {
			const q = this.state.inputValue.trim();
			if (q.length > 0) {
				this.state.inputValue = "";
				this.state.inputCursor = 0;
				void this.ask(q);
			}
			return true;
		}
		if (matchesKey(data, "backspace")) {
			if (this.state.inputCursor > 0) {
				this.state.inputValue =
					this.state.inputValue.slice(0, this.state.inputCursor - 1) +
					this.state.inputValue.slice(this.state.inputCursor);
				this.state.inputCursor--;
				this.notify();
			}
			return true;
		}
		if (matchesKey(data, "delete")) {
			if (this.state.inputCursor < this.state.inputValue.length) {
				this.state.inputValue =
					this.state.inputValue.slice(0, this.state.inputCursor) +
					this.state.inputValue.slice(this.state.inputCursor + 1);
				this.notify();
			}
			return true;
		}
		if (matchesKey(data, "left")) {
			this.state.inputCursor = Math.max(0, this.state.inputCursor - 1);
			this.notify();
			return true;
		}
		if (matchesKey(data, "right")) {
			this.state.inputCursor = Math.min(this.state.inputValue.length, this.state.inputCursor + 1);
			this.notify();
			return true;
		}
		if (matchesKey(data, "home")) {
			this.state.inputCursor = 0;
			this.notify();
			return true;
		}
		if (matchesKey(data, "end")) {
			this.state.inputCursor = this.state.inputValue.length;
			this.notify();
			return true;
		}
		if (matchesKey(data, "up")) {
			this.scrollBy(-1);
			return true;
		}
		if (matchesKey(data, "down")) {
			this.scrollBy(1);
			return true;
		}

		// Printable (including Kitty CSI u & modifyOtherKeys) / bracketed-paste text insertion
		const decoded = data.includes("\x1b[200~")
			? sanitizeInputChunk(data)
			: (extractPrintableInput(data) ?? (!data.startsWith("\x1b") ? sanitizeInputChunk(data) : ""));
		if (decoded.length > 0) {
			const clean = sanitizeInputChunk(decoded);
			if (clean.length > 0) {
				this.state.inputValue =
					this.state.inputValue.slice(0, this.state.inputCursor) +
					clean +
					this.state.inputValue.slice(this.state.inputCursor);
				this.state.inputCursor += clean.length;
				this.notify();
			}
			return true;
		}

		// Consume all unrecognized/non-actionable keys while open so nothing leaks to underlying panes
		return true;
	}

	handleMouse(event: BtwMouseEvent): boolean {
		if (!this.state.open) return false;
		if (event.button === "wheel_up") {
			this.scrollBy(-3);
			return true;
		}
		if (event.button === "wheel_down") {
			this.scrollBy(3);
			return true;
		}
		if (event.button === "left") {
			for (const region of this.lastHitRegions) {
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
			case "close":
				this.dismiss();
				break;
			case "focus_input":
				this.state.focus = "input";
				this.notify();
				break;
			case "focus_answer":
				this.state.focus = "answer";
				this.notify();
				break;
		}
	}

	private scrollBy(delta: number): void {
		const clampedCurrent = Math.min(this.state.scrollOffset, this.lastMaxScroll);
		const next = Math.max(0, Math.min(this.lastMaxScroll, clampedCurrent + delta));
		this.state.scrollOffset = next;
		this.notify();
	}

	private notify(): void {
		this.onStateChange?.();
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

		// Streaming wave indicator
		const wave = streaming
			? [0, 1, 2]
					.map((i) =>
						i === this.waveTick % 3
							? paint(glyphs.waveOn, PALETTE.accent)
							: paint(glyphs.waveOff, PALETTE.inkMuted),
					)
					.join("")
			: "";

		// Build answer pane lines
		const contentLines: string[] = [];
		const contentW = Math.max(1, innerW - 2);
		if (this.state.turns.length === 0) {
			const emptyHint = wrapPlain(
				"Ask a quick ephemeral side-question. Main history and prompt cache are untouched.",
				contentW,
			);
			for (const l of emptyHint) {
				contentLines.push(paint(` ${l}`, PALETTE.inkMuted));
			}
		} else {
			for (let i = 0; i < this.state.turns.length; i++) {
				const turn = this.state.turns[i]!;
				const safeQuestion = sanitizeOutput(turn.question);
				const qPrefix = paint(` ${glyphs.promptChevron} `, PALETTE.accent, PALETTE.bold);
				const qWrapped = wrapPlain(safeQuestion, Math.max(1, contentW - 3));
				qWrapped.forEach((line, idx) => {
					contentLines.push(
						idx === 0
							? `${qPrefix}${paint(line, PALETTE.ink, PALETTE.bold)}`
							: `   ${paint(line, PALETTE.ink, PALETTE.bold)}`,
					);
				});

				if (turn.error) {
					const safeError = sanitizeOutput(turn.error);
					for (const errLine of wrapPlain(`Error: ${safeError}`, contentW)) {
						contentLines.push(paint(` ${errLine}`, PALETTE.danger));
					}
				} else if (turn.answer.length > 0) {
					const safeAnswer = sanitizeOutput(turn.answer);
					const mdLines = this.mdRenderer.render(safeAnswer, contentW, 1, turn.streaming);
					for (const ml of mdLines) {
						contentLines.push(sanitizeOutput(ml));
					}
				} else if (turn.streaming) {
					contentLines.push(` ${wave} ${paint("thinking...", PALETTE.inkMuted)}`);
				}

				if (i < this.state.turns.length - 1) {
					contentLines.push(paint(` ${glyphs.dashRule.repeat(Math.max(1, contentW - 1))}`, PALETTE.inkMuted));
				}
			}
		}

		// Reserve up to 3 rows at bottom when height permits: divider, input bar, action/footer bar
		const hasFooter = innerH >= 3;
		const hasInput = innerH >= 2;
		const hasDivider = innerH >= 4;
		const reservedBottom = (hasDivider ? 1 : 0) + (hasInput ? 1 : 0) + (hasFooter ? 1 : 0);
		const viewportH = Math.max(0, innerH - reservedBottom);
		this.lastViewportHeight = Math.max(1, viewportH);
		this.lastMaxScroll = Math.max(0, contentLines.length - viewportH);
		if (this.state.scrollOffset > this.lastMaxScroll) {
			this.state.scrollOffset = this.lastMaxScroll;
		}
		const visibleAnswer = contentLines.slice(
			this.state.scrollOffset,
			this.state.scrollOffset + viewportH,
		);

		const bodyLines: string[] = [];
		for (let i = 0; i < viewportH; i++) {
			bodyLines.push(padRight(truncateToWidth(sanitizeOutput(visibleAnswer[i] ?? ""), innerW, ""), innerW));
		}

		// Divider row
		if (hasDivider) {
			bodyLines.push(paint(glyphs.dashRule.repeat(innerW), PALETTE.border));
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

		// Input bar row
		if (hasInput) {
			const inputRowY = yOffset + 1 + viewportH + (hasDivider ? 1 : 0);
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
			const inputBody = renderScrolledInput(
				this.state.inputValue,
				this.state.inputCursor,
				"Ask follow-up (/btw)...",
				this.state.focus === "input",
				inputAvailW,
			);
			const inputLine = truncateToWidth(`${inputPrefix}${inputBody}`, innerW, "");
			bodyLines.push(padRight(inputLine, innerW));
		}

		// Action / footer row with clickable buttons & hit regions
		if (hasFooter) {
			const actionRowY = yOffset + 1 + viewportH + (hasDivider ? 1 : 0) + (hasInput ? 1 : 0);
			const buttons: Array<{ label: string; action: BtwHitAction }> = [
				{ label: "[y Copy]", action: { type: "copy" } },
				{ label: "[f Promote]", action: { type: "promote" } },
				{ label: "[x Clear]", action: { type: "clear" } },
				{ label: "[Esc Close]", action: { type: "close" } },
			];

			// Leading space occupies inner column 0 (box-local x=1), so first button starts at inner column 1 (box-local x=2).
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
					footerParts.push(paint(btn.label, PALETTE.info));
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
			}

			const footerLine = truncateToWidth(` ${footerParts.join(" ")}`, innerW, "");
			bodyLines.push(padRight(footerLine, innerW));
		}
		this.lastHitRegions = hitRegions;

		// Scroll indicator (ASCII/WT/Unicode-safe via getGlyphs)
		const scrollPct =
			this.lastMaxScroll > 0
				? `${Math.round((this.state.scrollOffset / this.lastMaxScroll) * 100)}%`
				: "";
		const rightRich = streaming
			? `${wave} ${paint("streaming", PALETTE.accent)}`
			: paint(this.state.focus === "input" ? "Tab:scroll" : "Tab:input", PALETTE.inkMuted);

		const box = renderBoxPane({
			title: "/btw side-chat",
			rightRich,
			bottomLeft: paint("ephemeral · zero history", PALETTE.inkMuted),
			bottomRight: scrollPct ? paint(`${glyphs.caretDown} ${scrollPct}`, PALETTE.inkMuted) : undefined,
			width: safeW,
			height: safeH,
			focused: true,
			lines: bodyLines,
		});

		return box.slice(0, safeH).map((line) => truncateToWidth(sanitizeOutput(line), safeW, ""));
	}
}
