import {
	CURSOR_MARKER,
	decodeKittyPrintable,
	matchesKey,
	truncateToWidth,
} from "@earendil-works/pi-tui";
import { PALETTE, fillRow, paint, renderBoxPane } from "./ansi.ts";
import { extractAtTokenBeforeCursor } from "./file-search.ts";
import type { FuzzyCommandEngine } from "./fuzzy-commands.ts";
import type { Checkpoint, FuzzyCommandSuggestion } from "./types.ts";

export const STREAM_WAVE_POSITIONS = [
	[0],
	[0, 1],
	[1, 2],
	[2, 3],
	[3, 4],
	[4],
	[3, 4],
	[2, 3],
	[1, 2],
	[0, 1],
] as const;

export function formatStreamingBadge(
	phase: Checkpoint["livePhase"] | undefined,
	frameIndex: number,
	compact = false,
): string {
	const safeIdx =
		((frameIndex % STREAM_WAVE_POSITIONS.length) + STREAM_WAVE_POSITIONS.length) %
		STREAM_WAVE_POSITIONS.length;
	const activeCells = STREAM_WAVE_POSITIONS[safeIdx]!;
	const color =
		phase === "thinking" ? PALETTE.accent : phase === "tool" ? PALETTE.info : PALETTE.success;
	const label =
		phase === "thinking"
			? "thinking"
			: phase === "tool"
				? "running tool"
				: "streaming";

	let wave = "";
	for (let i = 0; i < 5; i++) {
		wave += activeCells.includes(i as never)
			? paint("▰", color, PALETTE.bold)
			: paint("▱", PALETTE.inkMuted);
	}
	const suffix = compact ? "" : paint(" · Ctrl+C stop", PALETTE.inkMuted);
	return `${wave} ${paint(label, color, PALETTE.bold)}${suffix}`;
}

const MODIFY_OTHER_KEYS_RE = /^\x1b\[27;(\d+);(\d+)~$/;
const KITTY_RELEASE_RE = /^\x1b\[[0-9:]+;[0-9]+:3[u~]$/;

/** Returns true for Kitty Keyboard Protocol key-release events (event type :3). */
export function isKittyKeyRelease(data: string): boolean {
	return KITTY_RELEASE_RE.test(data);
}

/**
 * Extract printable text from Kitty CSI-u (Alacritty, Ghostty, Kitty, WezTerm, Foot),
 * xterm modifyOtherKeys (iTerm2, xterm, tmux), and plain UTF-8 terminal input.
 */
export function extractPrintableInput(data: string): string | undefined {
	if (isKittyKeyRelease(data)) return undefined;
	const kitty = decodeKittyPrintable(data);
	if (kitty !== undefined) return kitty;

	const mok = data.match(MODIFY_OTHER_KEYS_RE);
	if (mok) {
		const mod = Number.parseInt(mok[1] ?? "1", 10) - 1;
		const cp = Number.parseInt(mok[2] ?? "", 10);
		// Only allow unmodified or Shift-only printable codepoints (exclude Ctrl/Alt/Super)
		if ((mod & ~1) === 0 && Number.isFinite(cp) && cp >= 32 && cp !== 127) {
			try {
				return String.fromCodePoint(cp);
			} catch {
				return undefined;
			}
		}
		return undefined;
	}

	if (
		data.length > 0 &&
		!data.startsWith("\x1b") &&
		data.charCodeAt(0) >= 32 &&
		data.charCodeAt(0) !== 127
	) {
		return data;
	}
	return undefined;
}

export interface PromptSubmitEvent {
	text: string;
	mode: "send" | "followUp";
}

export class PromptInput {
	private text = "";
	private cursor = 0;
	private history: string[] = [];
	private historyIdx = -1;
	private draftBeforeHistory = "";

	private suggestions: FuzzyCommandSuggestion[] = [];
	private suggestionIdx = 0;
	private suggestionPrefix = "";

	private readonly fuzzy: FuzzyCommandEngine;

	constructor(fuzzy: FuzzyCommandEngine) {
		this.fuzzy = fuzzy;
	}

	getText(): string {
		return this.text;
	}

	setText(next: string): void {
		this.text = next;
		this.cursor = next.length;
		this.refreshSuggestions();
	}

	clear(): void {
		this.text = "";
		this.cursor = 0;
		this.historyIdx = -1;
		this.suggestions = [];
		this.suggestionIdx = 0;
	}

	getSuggestions(): readonly FuzzyCommandSuggestion[] {
		return this.suggestions;
	}

	getSelectedSuggestionIndex(): number {
		return this.suggestionIdx;
	}

	hasSuggestions(): boolean {
		return this.suggestions.length > 0;
	}

	getSuggestionPrefix(): string {
		return this.suggestionPrefix;
	}

	refreshSuggestions(): void {
		const before = this.text.slice(0, this.cursor);
		// Slash fuzzy completion on first line
		if (before.startsWith("/") && !before.includes("\n")) {
			this.suggestionPrefix = before;
			this.suggestions = this.fuzzy.searchSlash(before, 8);
			this.suggestionIdx = Math.min(this.suggestionIdx, Math.max(0, this.suggestions.length - 1));
			return;
		}
		// Workspace file/folder & checkpoint fuzzy completion on `@` tokens
		const atMatch = extractAtTokenBeforeCursor(before);
		if (atMatch) {
			this.suggestionPrefix = atMatch.token;
			this.suggestions = this.fuzzy.searchAtReferences(atMatch.token, 10);
			this.suggestionIdx = Math.min(this.suggestionIdx, Math.max(0, this.suggestions.length - 1));
			return;
		}
		this.suggestions = [];
		this.suggestionIdx = 0;
		this.suggestionPrefix = "";
	}

	acceptSuggestion(index = this.suggestionIdx): boolean {
		const item = this.suggestions[index];
		if (!item) return false;
		const before = this.text.slice(0, this.cursor);
		const after = this.text.slice(this.cursor);
		const prefixStart = Math.max(0, before.length - this.suggestionPrefix.length);
		const needsTrailingSpace =
			(item.kind === "checkpoint" || item.kind === "file") && !after.startsWith(" ");
		const spacer = needsTrailingSpace ? " " : "";
		const inserted = `${item.value}${spacer}`;
		this.text = `${this.text.slice(0, prefixStart)}${inserted}${after}`;
		this.cursor = prefixStart + inserted.length;
		if (item.kind === "dir") {
			// Immediately show files & subfolders inside the selected directory
			this.suggestionIdx = 0;
			this.refreshSuggestions();
			return true;
		}
		this.suggestions = [];
		this.suggestionIdx = 0;
		this.suggestionPrefix = "";
		return true;
	}

	/**
	 * Handle terminal keyboard input while the prompt box is focused.
	 * Returns:
	 * - `{ action: "blur" }` when Esc is pressed (with no open suggestion menu)
	 * - `{ action: "submit", event }` when Enter or Alt+Enter is pressed
	 * - `{ action: "handled" }` for ordinary edits
	 */
	handleInput(
		data: string,
	):
		| { action: "blur" }
		| { action: "submit"; event: PromptSubmitEvent }
		| { action: "handled" } {
		// Bracketed paste stripping
		if (data.startsWith("\x1b[200~")) {
			const pasted = data.replace(/^\x1b\[200~/, "").replace(/\x1b\[201~$/, "");
			this.insertText(pasted);
			return { action: "handled" };
		}

		// Escape: dismiss suggestions first; otherwise return to NAV mode
		if (matchesKey(data, "escape")) {
			if (this.suggestions.length > 0) {
				this.suggestions = [];
				this.suggestionIdx = 0;
				return { action: "handled" };
			}
			return { action: "blur" };
		}

		// Autocomplete navigation when suggestions are open
		if (this.suggestions.length > 0) {
			if (matchesKey(data, "down") || matchesKey(data, "ctrl+n")) {
				this.suggestionIdx = (this.suggestionIdx + 1) % this.suggestions.length;
				return { action: "handled" };
			}
			if (matchesKey(data, "up") || matchesKey(data, "ctrl+p")) {
				this.suggestionIdx =
					(this.suggestionIdx - 1 + this.suggestions.length) % this.suggestions.length;
				return { action: "handled" };
			}
			if (matchesKey(data, "tab")) {
				this.acceptSuggestion(this.suggestionIdx);
				return { action: "handled" };
			}
		}

		// Alt+Enter -> queue follow-up
		if (matchesKey(data, "alt+enter") || data === "\x1b\r" || data === "\x1b\n") {
			const trimmed = this.text.trim();
			if (trimmed) {
				this.pushHistory(trimmed);
				this.clear();
				return { action: "submit", event: { text: trimmed, mode: "followUp" } };
			}
			return { action: "handled" };
		}

		// Shift+Enter or Ctrl+J -> newline
		if (matchesKey(data, "shift+enter") || matchesKey(data, "ctrl+j")) {
			this.insertText("\n");
			return { action: "handled" };
		}

		// Enter -> accept @ file/folder suggestion without prematurely submitting,
		// or accept fuzzy slash command and run, or submit prompt!
		if (matchesKey(data, "enter") || data === "\r") {
			if (this.suggestions.length > 0 && this.suggestionPrefix.startsWith("@")) {
				this.acceptSuggestion(this.suggestionIdx);
				return { action: "handled" };
			}
			if (
				this.suggestions.length > 0 &&
				this.text.startsWith("/") &&
				this.suggestions[this.suggestionIdx] &&
				this.suggestions[this.suggestionIdx]!.value !== this.text.trim()
			) {
				this.acceptSuggestion(this.suggestionIdx);
				const resolved = this.text.trim();
				if (resolved) {
					this.pushHistory(resolved);
					this.clear();
					return { action: "submit", event: { text: resolved, mode: "send" } };
				}
				return { action: "handled" };
			}
			const trimmed = this.text.trim();
			if (trimmed) {
				this.pushHistory(trimmed);
				this.clear();
				return { action: "submit", event: { text: trimmed, mode: "send" } };
			}
			return { action: "handled" };
		}

		// Cursor movement & readline shortcuts
		if (matchesKey(data, "left") || matchesKey(data, "ctrl+b")) {
			this.cursor = Math.max(0, this.cursor - 1);
			this.refreshSuggestions();
			return { action: "handled" };
		}
		if (matchesKey(data, "right") || matchesKey(data, "ctrl+f")) {
			this.cursor = Math.min(this.text.length, this.cursor + 1);
			this.refreshSuggestions();
			return { action: "handled" };
		}
		if (matchesKey(data, "home") || matchesKey(data, "ctrl+a")) {
			const lineStart = this.text.lastIndexOf("\n", Math.max(0, this.cursor - 1)) + 1;
			this.cursor = lineStart;
			this.refreshSuggestions();
			return { action: "handled" };
		}
		if (matchesKey(data, "end") || matchesKey(data, "ctrl+e")) {
			const nextNl = this.text.indexOf("\n", this.cursor);
			this.cursor = nextNl === -1 ? this.text.length : nextNl;
			this.refreshSuggestions();
			return { action: "handled" };
		}
		if (matchesKey(data, "ctrl+u")) {
			const lineStart = this.text.lastIndexOf("\n", Math.max(0, this.cursor - 1)) + 1;
			this.text = this.text.slice(0, lineStart) + this.text.slice(this.cursor);
			this.cursor = lineStart;
			this.refreshSuggestions();
			return { action: "handled" };
		}
		if (matchesKey(data, "ctrl+k")) {
			const nextNl = this.text.indexOf("\n", this.cursor);
			const end = nextNl === -1 ? this.text.length : nextNl;
			this.text = this.text.slice(0, this.cursor) + this.text.slice(end);
			this.refreshSuggestions();
			return { action: "handled" };
		}
		if (matchesKey(data, "ctrl+w")) {
			const before = this.text.slice(0, this.cursor);
			const trimmed = before.replace(/\S+\s*$/, "");
			this.text = trimmed + this.text.slice(this.cursor);
			this.cursor = trimmed.length;
			this.refreshSuggestions();
			return { action: "handled" };
		}
		if (matchesKey(data, "backspace") || data === "\x7f" || data === "\b") {
			if (this.cursor > 0) {
				this.text = this.text.slice(0, this.cursor - 1) + this.text.slice(this.cursor);
				this.cursor--;
				this.refreshSuggestions();
			}
			return { action: "handled" };
		}
		if (matchesKey(data, "delete")) {
			if (this.cursor < this.text.length) {
				this.text = this.text.slice(0, this.cursor) + this.text.slice(this.cursor + 1);
				this.refreshSuggestions();
			}
			return { action: "handled" };
		}

		// History navigation when no autocomplete open
		if (matchesKey(data, "up")) {
			if (this.history.length > 0) {
				if (this.historyIdx === -1) {
					this.draftBeforeHistory = this.text;
					this.historyIdx = this.history.length - 1;
				} else if (this.historyIdx > 0) {
					this.historyIdx--;
				}
				this.setText(this.history[this.historyIdx] ?? "");
			}
			return { action: "handled" };
		}
		if (matchesKey(data, "down")) {
			if (this.historyIdx !== -1) {
				if (this.historyIdx < this.history.length - 1) {
					this.historyIdx++;
					this.setText(this.history[this.historyIdx] ?? "");
				} else {
					this.historyIdx = -1;
					this.setText(this.draftBeforeHistory);
				}
			}
			return { action: "handled" };
		}

		// Printable characters (supports Kitty CSI-u, modifyOtherKeys, and legacy UTF-8)
		const printable = extractPrintableInput(data);
		if (printable !== undefined) {
			this.insertText(printable);
		}
		return { action: "handled" };
	}

	private insertText(str: string): void {
		this.text = this.text.slice(0, this.cursor) + str + this.text.slice(this.cursor);
		this.cursor += str.length;
		this.historyIdx = -1;
		this.refreshSuggestions();
	}

	private pushHistory(entry: string): void {
		if (this.history.at(-1) !== entry) {
			this.history.push(entry);
			if (this.history.length > 100) this.history.shift();
		}
		this.historyIdx = -1;
	}

	/**
	 * Render a clean, pure 3-row persistent prompt box with unbroken borders.
	 * Status and keybind instructions render cleanly on separate lines underneath.
	 */
	renderPromptBox(options: {
		width: number;
		focused: boolean;
		streaming: boolean;
		streamingPhase?: Checkpoint["livePhase"];
		awaitingUserAnswer?: boolean;
		spinnerFrame?: number;
	}): string[] {
		const width = Math.max(24, options.width);
		const innerW = width - 2;
		const borderColor = options.focused
			? PALETTE.accent
			: options.streaming
				? PALETTE.success
				: PALETTE.border;

		const chevron = paint("❯ ", options.focused ? PALETTE.accent : PALETTE.inkMuted, PALETTE.bold);
		const textAvail = Math.max(8, innerW - 4);

		let inputDisplay: string;
		if (!this.text) {
			inputDisplay = options.focused
				? `${CURSOR_MARKER}${paint(" ", PALETTE.inverse)}`
				: "";
		} else {
			const flat = this.text.replace(/\n/g, " ↵ ");
			const before = this.text.slice(0, this.cursor).replace(/\n/g, " ↵ ");
			const curPos = before.length;
			let start = 0;
			if (curPos > textAvail - 2) {
				start = Math.max(0, curPos - (textAvail - 4));
			}
			const slice = flat.slice(start, start + textAvail);
			const relCur = curPos - start;
			if (options.focused) {
				const leftPart = slice.slice(0, relCur);
				const cursorChar = slice[relCur] ?? " ";
				const rightPart = slice.slice(relCur + 1);
				inputDisplay =
					`${paint(leftPart, PALETTE.ink)}` +
					`${CURSOR_MARKER}${paint(cursorChar, PALETTE.inverse)}` +
					`${paint(rightPart, PALETTE.ink)}`;
			} else {
				inputDisplay = paint(truncateToWidth(slice, textAvail, "…"), PALETTE.inkSecondary);
			}
		}

		const streamingLeft =
			options.streaming && !options.awaitingUserAnswer
				? formatStreamingBadge(options.streamingPhase, options.spinnerFrame ?? 0, width < 68)
				: undefined;

		const inputRow = fillRow(` ${chevron}${inputDisplay}`, "", innerW);
		return renderBoxPane({
			title: "",
			titleRich: streamingLeft,
			width,
			height: 3,
			focused: options.focused,
			borderColor,
			lines: [inputRow],
		});
	}
}
