import {
	CURSOR_MARKER,
	decodeKittyPrintable,
	matchesKey,
	truncateToWidth,
	visibleWidth,
} from "@earendil-works/pi-tui";
import { PALETTE, fillRow, paint, renderBoxPane } from "./ansi.ts";
import { extractAtTokenBeforeCursor } from "./file-search.ts";
import type { FuzzyCommandEngine } from "./fuzzy-commands.ts";
import { getGlyphs } from "./terminal.ts";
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
		phase === "thinking"
			? PALETTE.accent
			: phase === "tool" || phase === "bash"
				? PALETTE.info
				: PALETTE.success;
	const label =
		phase === "thinking"
			? "thinking"
			: phase === "bash"
				? "running bash"
				: phase === "tool"
					? "running tool"
					: "streaming";

	const g = getGlyphs();
	let wave = "";
	for (let i = 0; i < 5; i++) {
		wave += activeCells.includes(i as never)
			? paint(g.waveOn, color, PALETTE.bold)
			: paint(g.waveOff, PALETTE.inkMuted);
	}
	const suffix = compact ? "" : paint(" · Ctrl+C stop", PALETTE.inkMuted);
	return `${wave} ${paint(label, color, PALETTE.bold)}${suffix}`;
}

const MODIFY_OTHER_KEYS_RE = /^\x1b\[27;(\d+);(\d+)~$/;
const KITTY_RELEASE_RE = /^\x1b\[[0-9:]+;[0-9]+:3[u~]$/;
const CTRL_OR_ALT_BS_KITTY_RE = /^\x1b\[(?:8|127);(?:3|5)(?::[12])?u$/;
const CTRL_OR_ALT_BS_MOK_RE = /^\x1b\[27;(?:3|5);(?:8|127)~$/;
const WORD_CHAR_RE = /[\p{L}\p{N}_]/u;
const HAS_NON_ASCII_RE = /[^\x00-\x7f]/;

/** Step one full Unicode code point backward (never splits surrogate pairs like Windows Win+. emoji). */
export function prevCodePointIndex(text: string, index: number): number {
	const i = Math.max(0, Math.min(text.length, index));
	if (i <= 0) return 0;
	if (i >= 2) {
		const lo = text.charCodeAt(i - 1);
		const hi = text.charCodeAt(i - 2);
		if (lo >= 0xdc00 && lo <= 0xdfff && hi >= 0xd800 && hi <= 0xdbff) {
			return i - 2;
		}
	}
	return i - 1;
}

/** Step one full Unicode code point forward (never splits surrogate pairs). */
export function nextCodePointIndex(text: string, index: number): number {
	const i = Math.max(0, Math.min(text.length, index));
	if (i >= text.length) return text.length;
	const cp = text.codePointAt(i)!;
	return Math.min(text.length, i + (cp > 0xffff ? 2 : 1));
}

/**
 * Extract pasted text from a bracketed-paste chunk (`\x1b[200~...\x1b[201~`),
 * normalizing CRLF/CR line endings for Windows Terminal / WSL.
 */
export function extractBracketedPasteText(data: string): string | undefined {
	if (!data.includes("\x1b[200~") && !data.includes("\x1b[201~")) return undefined;
	return data
		.replace(/\x1b\[200~/g, "")
		.replace(/\x1b\[201~/g, "")
		.replace(/\r\n?/g, "\n");
}

function isWordChar(ch: string): boolean {
	return WORD_CHAR_RE.test(ch);
}

/** Move left across one word or punctuation run (stops cleanly at line breaks). */
export function findPrevWordBoundary(text: string, cursor: number): number {
	let i = Math.max(0, Math.min(text.length, cursor));
	if (i <= 0) return 0;
	if (text[i - 1] === "\n") return i - 1;
	while (i > 0 && (text[i - 1] === " " || text[i - 1] === "\t")) i--;
	if (i === 0 || text[i - 1] === "\n") return i;
	if (isWordChar(text[i - 1]!)) {
		while (i > 0 && isWordChar(text[i - 1]!)) i--;
	} else {
		while (i > 0 && !isWordChar(text[i - 1]!) && !/\s/.test(text[i - 1]!)) i--;
	}
	return i;
}

/** Move right across one word or punctuation run (stops cleanly at line breaks). */
export function findNextWordBoundary(text: string, cursor: number): number {
	const len = text.length;
	let i = Math.max(0, Math.min(len, cursor));
	if (i >= len) return len;
	if (text[i] === "\n") return i + 1;
	while (i < len && (text[i] === " " || text[i] === "\t")) i++;
	if (i >= len || text[i] === "\n") return i;
	if (isWordChar(text[i]!)) {
		while (i < len && isWordChar(text[i]!)) i++;
	} else {
		while (i < len && !isWordChar(text[i]!) && !/\s/.test(text[i]!)) i++;
	}
	return i;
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

interface VisualPromptLine {
	text: string;
	start: number;
	end: number;
	logicalIndex: number;
}

export function wrapPromptVisualLines(text: string, maxWidth: number): VisualPromptLine[] {
	const safeW = Math.max(4, maxWidth);
	const out: VisualPromptLine[] = [];
	let logicalIndex = 0;
	let lineStart = 0;

	while (lineStart <= text.length) {
		const nl = text.indexOf("\n", lineStart);
		const lineEnd = nl === -1 ? text.length : nl;

		if (lineStart === lineEnd) {
			out.push({ text: "", start: lineStart, end: lineEnd, logicalIndex });
		} else {
			const logicalText = text.slice(lineStart, lineEnd);
			const nonAscii = HAS_NON_ASCII_RE.test(logicalText);
			let pos = lineStart;
			while (pos < lineEnd) {
				if (!nonAscii) {
					if (lineEnd - pos <= safeW) {
						out.push({
							text: text.slice(pos, lineEnd),
							start: pos,
							end: lineEnd,
							logicalIndex,
						});
						break;
					}
					// Prefer wrapping cleanly after whitespace so words stay intact
					const hardEnd = pos + safeW;
					let splitAt = hardEnd;
					const minWordSplit = pos + Math.max(1, Math.floor(safeW * 0.3));
					for (let k = hardEnd; k > minWordSplit; k--) {
						if (text[k - 1] === " " || text[k - 1] === "\t") {
							splitAt = k;
							break;
						}
					}
					out.push({
						text: text.slice(pos, splitAt),
						start: pos,
						end: splitAt,
						logicalIndex,
					});
					pos = splitAt;
				} else {
					const rest = text.slice(pos, lineEnd);
					if (visibleWidth(rest) <= safeW) {
						out.push({ text: rest, start: pos, end: lineEnd, logicalIndex });
						break;
					}
					let end = pos;
					let cols = 0;
					let lastWordSplit = -1;
					const minBreakCols = Math.max(1, Math.floor(safeW * 0.3));
					while (end < lineEnd) {
						const next = nextCodePointIndex(text, end);
						const ch = text.slice(end, next);
						const cw = Math.max(0, visibleWidth(ch));
						if (cols + cw > safeW && end > pos) break;
						cols += cw;
						end = next;
						if (cols >= minBreakCols && (ch === " " || ch === "\t")) {
							lastWordSplit = end;
						}
					}
					if (end === pos) end = nextCodePointIndex(text, pos);
					const splitAt = lastWordSplit > pos ? lastWordSplit : end;
					out.push({
						text: text.slice(pos, splitAt),
						start: pos,
						end: splitAt,
						logicalIndex,
					});
					pos = splitAt;
				}
			}
		}

		if (nl === -1) break;
		lineStart = nl + 1;
		logicalIndex++;
	}

	return out.length > 0 ? out : [{ text: "", start: 0, end: 0, logicalIndex: 0 }];
}

function locateCursorInVisualLines(
	lines: readonly VisualPromptLine[],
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
	private lastWrapWidth = 76;
	private inBracketedPaste = false;

	private readonly fuzzy: FuzzyCommandEngine;

	constructor(fuzzy: FuzzyCommandEngine) {
		this.fuzzy = fuzzy;
	}

	getText(): string {
		return this.text;
	}

	getCursor(): number {
		return this.cursor;
	}

	private computeWrapWidth(boxWidth: number): number {
		const safeBoxW = Math.max(24, boxWidth);
		const innerW = safeBoxW - 2;
		// Reserve 3 cols for " ❯ " prefix + 1 col right margin + 1 col for EOL block cursor
		return Math.max(8, innerW - 5);
	}

	measureBoxHeight(boxWidth: number, maxInnerLines = 8): number {
		const wrapW = this.computeWrapWidth(boxWidth);
		this.lastWrapWidth = wrapW;
		const visualLines = wrapPromptVisualLines(this.text, wrapW);
		const innerLines = Math.max(1, Math.min(Math.max(1, maxInnerLines), visualLines.length));
		return innerLines + 2;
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
		// Slash fuzzy completion on first line (keep generous cap so all command sub-commands are scrollable)
		if (before.startsWith("/") && !before.includes("\n")) {
			this.suggestionPrefix = before;
			this.suggestions = this.fuzzy.searchSlash(before, 64);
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

	isThreadSuggestionPopupOpen(): boolean {
		if (this.suggestions.length === 0) return false;
		return (
			/^@(?:thread|t|recall):/i.test(this.suggestionPrefix) ||
			this.suggestions.some((s) => s.kind === "thread" || s.kind === "recall")
		);
	}

	isRecallPopupActive(): boolean | undefined {
		if (!this.isThreadSuggestionPopupOpen()) return undefined;
		if (/^@recall:/i.test(this.suggestionPrefix)) return true;
		if (/^@(?:thread|t):/i.test(this.suggestionPrefix)) {
			return this.suggestions.some((s) => s.kind === "recall");
		}
		return this.suggestions.some((s) => s.kind === "recall");
	}

	/**
	 * Syncs the active `@thread:` / `@recall:` prefix before the cursor when toggling
	 * `@recall` mode and immediately refreshes autocomplete suggestions.
	 */
	syncThreadRecallPrefix(enableRecall: boolean): void {
		const before = this.text.slice(0, this.cursor);
		const after = this.text.slice(this.cursor);
		const match = /(^|[\s(\[{])(@(?:thread|t|recall):([^\s"]*))$/i.exec(before);
		if (match) {
			const lead = match[1] ?? "";
			const rest = match[3] ?? "";
			const nextToken = `${enableRecall ? "@recall:" : "@thread:"}${rest}`;
			const replaceStart = match.index + lead.length;
			this.text = `${before.slice(0, replaceStart)}${nextToken}${after}`;
			this.cursor = replaceStart + nextToken.length;
		}
		this.refreshSuggestions();
	}

	acceptSuggestion(index = this.suggestionIdx): boolean {
		const item = this.suggestions[index];
		if (!item) return false;
		const before = this.text.slice(0, this.cursor);
		const after = this.text.slice(this.cursor);
		const prefixStart = Math.max(0, before.length - this.suggestionPrefix.length);
		const needsTrailingSpace =
			(item.trailingSpace === true ||
				item.kind === "checkpoint" ||
				item.kind === "file" ||
				item.kind === "preset" ||
				item.kind === "thread" ||
				item.kind === "recall" ||
				(item.kind === "skill" && item.value.startsWith("@"))) &&
			!after.startsWith(" ");
		const spacer = needsTrailingSpace ? " " : "";
		const inserted = `${item.value}${spacer}`;
		this.text = `${this.text.slice(0, prefixStart)}${inserted}${after}`;
		this.cursor = prefixStart + inserted.length;
		if (item.kind === "dir" || item.trailingSpace === true) {
			// Immediately show nested directory entries or deeper sub-command completions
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
		| { action: "toggle_recall" }
		| { action: "handled" } {
		// Stateful bracketed paste handling (supports ConPTY/WSL pastes split across multiple stdin chunks)
		if (this.inBracketedPaste || data.includes("\x1b[200~")) {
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
			const pasted = chunk.replace(/\x1b\[200~/g, "").replace(/\x1b\[201~/g, "").replace(/\r\n?/g, "\n");
			if (pasted.length > 0) this.insertText(pasted);
			return { action: "handled" };
		}
		if (data === "\x1b[201~") {
			this.inBracketedPaste = false;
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
			if (this.isThreadSuggestionPopupOpen() && matchesKey(data, "ctrl+r")) {
				return { action: "toggle_recall" };
			}
		}

		// Alt+Enter or Ctrl+Enter -> queue follow-up (Ctrl+Enter works when Windows Terminal intercepts Alt+Enter for fullscreen)
		if (
			matchesKey(data, "alt+enter") ||
			matchesKey(data, "ctrl+enter") ||
			data === "\x1b\r" ||
			data === "\x1b\n" ||
			data === "\x1b[13;5u" ||
			data === "\x1b[27;5;13~"
		) {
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
			const trimmedSlash = this.text.trim();
			const selectedSlash = this.suggestions[this.suggestionIdx];
			// Never let autocomplete strip arguments the user has already typed (e.g. "/hunk config" -> "/hunk")
			const stripsTypedArgs =
				selectedSlash !== undefined &&
				trimmedSlash.toLowerCase().startsWith(`${selectedSlash.value.toLowerCase()} `);
			if (
				this.suggestions.length > 0 &&
				this.text.startsWith("/") &&
				selectedSlash &&
				selectedSlash.value !== trimmedSlash &&
				!stripsTypedArgs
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

		// Word movement & deletion (check BEFORE single-char arrows & backspace!)
		if (isWordLeftKey(data)) {
			this.cursor = findPrevWordBoundary(this.text, this.cursor);
			this.refreshSuggestions();
			return { action: "handled" };
		}
		if (isWordRightKey(data)) {
			this.cursor = findNextWordBoundary(this.text, this.cursor);
			this.refreshSuggestions();
			return { action: "handled" };
		}
		if (isWordBackspaceKey(data)) {
			if (this.cursor > 0) {
				const target = findPrevWordBoundary(this.text, this.cursor);
				this.text = this.text.slice(0, target) + this.text.slice(this.cursor);
				this.cursor = target;
				this.refreshSuggestions();
			}
			return { action: "handled" };
		}
		if (isWordDeleteForwardKey(data)) {
			if (this.cursor < this.text.length) {
				const target = findNextWordBoundary(this.text, this.cursor);
				this.text = this.text.slice(0, this.cursor) + this.text.slice(target);
				this.refreshSuggestions();
			}
			return { action: "handled" };
		}

		// Cursor movement & readline shortcuts (code-point safe for emoji / astral chars)
		if (matchesKey(data, "left") || matchesKey(data, "ctrl+b")) {
			this.cursor = prevCodePointIndex(this.text, this.cursor);
			this.refreshSuggestions();
			return { action: "handled" };
		}
		if (matchesKey(data, "right") || matchesKey(data, "ctrl+f")) {
			this.cursor = nextCodePointIndex(this.text, this.cursor);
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
		if (matchesKey(data, "backspace") || data === "\x7f") {
			if (this.cursor > 0) {
				const prev = prevCodePointIndex(this.text, this.cursor);
				this.text = this.text.slice(0, prev) + this.text.slice(this.cursor);
				this.cursor = prev;
				this.refreshSuggestions();
			}
			return { action: "handled" };
		}
		if (matchesKey(data, "delete")) {
			if (this.cursor < this.text.length) {
				const next = nextCodePointIndex(this.text, this.cursor);
				this.text = this.text.slice(0, this.cursor) + this.text.slice(next);
				this.refreshSuggestions();
			}
			return { action: "handled" };
		}

		// Multiline Up/Down cursor movement (falls through to prompt history on top/bottom line)
		if (matchesKey(data, "up")) {
			const visualLines = wrapPromptVisualLines(this.text, this.lastWrapWidth);
			const pos = locateCursorInVisualLines(visualLines, this.cursor);
			if (pos.row > 0) {
				const prev = visualLines[pos.row - 1]!;
				this.cursor = Math.min(prev.end, prev.start + pos.col);
				this.refreshSuggestions();
				return { action: "handled" };
			}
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
			const visualLines = wrapPromptVisualLines(this.text, this.lastWrapWidth);
			const pos = locateCursorInVisualLines(visualLines, this.cursor);
			if (pos.row < visualLines.length - 1) {
				const next = visualLines[pos.row + 1]!;
				this.cursor = Math.min(next.end, next.start + pos.col);
				this.refreshSuggestions();
				return { action: "handled" };
			}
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
	 * Render a clean persistent prompt box that automatically grows vertically
	 * as multiline or wrapped input expands (up to maxInnerLines).
	 */
	renderPromptBox(options: {
		width: number;
		focused: boolean;
		streaming: boolean;
		streamingPhase?: Checkpoint["livePhase"];
		awaitingUserAnswer?: boolean;
		spinnerFrame?: number;
		maxInnerLines?: number;
		targetThreadLabel?: string;
	}): string[] {
		const width = Math.max(24, options.width);
		const innerW = width - 2;
		const maxInner = Math.max(1, options.maxInnerLines ?? 8);
		const borderColor = options.focused
			? PALETTE.accent
			: options.streaming
				? PALETTE.success
				: PALETTE.border;

		const chevron = paint(`${getGlyphs().promptChevron} `, options.focused ? PALETTE.accent : PALETTE.inkMuted, PALETTE.bold);
		const contPrefix = "  ";
		const wrapW = this.computeWrapWidth(width);
		this.lastWrapWidth = wrapW;

		const visualLines = wrapPromptVisualLines(this.text, wrapW);
		const curPos = locateCursorInVisualLines(visualLines, this.cursor);
		const visibleCount = Math.max(1, Math.min(maxInner, visualLines.length));

		// Scroll vertically to keep cursor visible when prompt exceeds maxInnerLines
		let scrollTop = 0;
		if (visualLines.length > visibleCount) {
			scrollTop = Math.max(
				0,
				Math.min(visualLines.length - visibleCount, curPos.row - visibleCount + 1),
			);
		}

		const bodyLines: string[] = [];
		for (let i = 0; i < visibleCount; i++) {
			const rowIdx = scrollTop + i;
			const vline = visualLines[rowIdx]!;
			const prefix = rowIdx === 0 ? chevron : contPrefix;

			let lineDisplay: string;
			if (options.focused && rowIdx === curPos.row) {
				const leftPart = vline.text.slice(0, curPos.col);
				const cursorEnd = curPos.col < vline.text.length ? nextCodePointIndex(vline.text, curPos.col) : curPos.col;
				const cursorChar = curPos.col < vline.text.length ? vline.text.slice(curPos.col, cursorEnd) : " ";
				const rightPart = vline.text.slice(cursorEnd);
				lineDisplay =
					`${paint(leftPart, PALETTE.ink)}` +
					`${CURSOR_MARKER}${paint(cursorChar, PALETTE.inverse)}` +
					`${paint(rightPart, PALETTE.ink)}`;
			} else if (options.focused) {
				lineDisplay = paint(vline.text, PALETTE.ink);
			} else {
				lineDisplay = paint(truncateToWidth(vline.text, wrapW + 1, "…"), PALETTE.inkSecondary);
			}

			bodyLines.push(fillRow(` ${prefix}${lineDisplay}`, "", innerW));
		}

		const trimmedDraft = this.text.trimStart();
		const isBashDraft = trimmedDraft.startsWith("!");
		const isExcludedBashDraft = trimmedDraft.startsWith("!!");
		const bashDraftBadge = isBashDraft
			? paint(
					isExcludedBashDraft ? "! bash (no context)" : "! bash",
					isExcludedBashDraft ? PALETTE.inkMuted : PALETTE.info,
					PALETTE.bold,
				)
			: undefined;
		const targetBadge = options.targetThreadLabel
			? paint(`${getGlyphs().arrowRight} ${options.targetThreadLabel}`, PALETTE.accent, PALETTE.bold)
			: undefined;
		const statusBadge =
			options.streaming && !options.awaitingUserAnswer
				? formatStreamingBadge(options.streamingPhase, options.spinnerFrame ?? 0, width < 68)
				: bashDraftBadge;
		const titleRich = targetBadge ?? statusBadge;
		const rightRich = targetBadge ? statusBadge : undefined;

		const bottomRight =
			visualLines.length > visibleCount
				? paint(`L${curPos.row + 1}/${visualLines.length}`, PALETTE.inkMuted)
				: undefined;

		return renderBoxPane({
			title: "",
			titleRich,
			rightRich,
			bottomRight,
			width,
			height: visibleCount + 2,
			focused: options.focused,
			borderColor,
			lines: bodyLines,
		});
	}
}
