import { CURSOR_MARKER, decodeKittyPrintable, matchesKey, truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import { PALETTE, fillRow, paint, renderBoxPane } from "./ansi.ts";
import { extractAtTokenBeforeCursor } from "./file-search.ts";
import type { FuzzyCommandEngine } from "./fuzzy-commands.ts";
import { getGlyphs } from "./terminal.ts";
import type { Checkpoint, FuzzyCommandSuggestion } from "./types.ts";

export const STREAM_WAVE_POSITIONS = [[0], [0, 1], [1, 2], [2, 3], [3, 4], [4], [3, 4], [2, 3], [1, 2], [0, 1]] as const;

export function formatStreamingBadge(phase: Checkpoint["livePhase"] | undefined, frameIndex: number, compact = false): string {
	const frames = STREAM_WAVE_POSITIONS;
	const activeCells = frames[((frameIndex % frames.length) + frames.length) % frames.length]!;
	const color = phase === "thinking" ? PALETTE.accent : phase === "tool" || phase === "bash" ? PALETTE.info : PALETTE.success;
	const label = phase === "thinking" ? "thinking" : phase === "bash" ? "running bash" : phase === "tool" ? "running tool" : "streaming";
	const g = getGlyphs();
	let wave = "";
	for (let i = 0; i < 5; i++) wave += activeCells.includes(i as never) ? paint(g.waveOn, color, PALETTE.bold) : paint(g.waveOff, PALETTE.inkMuted);
	const suffix = compact ? "" : paint(" · Ctrl+C stop", PALETTE.inkMuted);
	return `${wave} ${paint(label, color, PALETTE.bold)}${suffix}`;
}

const MODIFY_OTHER_KEYS_RE = /^\x1b\[27;(\d+);(\d+)~$/;
const KITTY_RELEASE_RE = /^\x1b\[[0-9:]+;[0-9]+:3[u~]$/;
const CTRL_OR_ALT_BS_KITTY_RE = /^\x1b\[(?:8|127);(?:3|5)(?::[12])?u$/;
const CTRL_OR_ALT_BS_MOK_RE = /^\x1b\[27;(?:3|5);(?:8|127)~$/;
const WORD_CHAR_RE = /[\p{L}\p{N}_]/u;
const HAS_NON_ASCII_RE = /[^\x00-\x7f]/;
const FOLLOW_UP_RAW_KEYS = new Set(["\x1b\r", "\x1b\n", "\x1b[13;5u", "\x1b[27;5;13~"]);
const SPACE_SUGGESTION_KINDS = new Set<FuzzyCommandSuggestion["kind"]>(["checkpoint", "file", "preset", "thread", "recall"]);
const HANDLED = { action: "handled" } as const;

export function prevCodePointIndex(text: string, index: number): number {
	const i = Math.max(0, Math.min(text.length, index));
	if (i <= 0) return 0;
	if (i >= 2 && text.charCodeAt(i - 1) >= 0xdc00 && text.charCodeAt(i - 1) <= 0xdfff && text.charCodeAt(i - 2) >= 0xd800 && text.charCodeAt(i - 2) <= 0xdbff) return i - 2;
	return i - 1;
}

export function nextCodePointIndex(text: string, index: number): number {
	const i = Math.max(0, Math.min(text.length, index));
	if (i >= text.length) return text.length;
	const cp = text.codePointAt(i)!;
	return Math.min(text.length, i + (cp > 0xffff ? 2 : 1));
}

export function extractBracketedPasteText(data: string): string | undefined {
	if (!data.includes("\x1b[200~") && !data.includes("\x1b[201~")) return undefined;
	return data.replace(/\x1b\[200~/g, "").replace(/\x1b\[201~/g, "").replace(/\r\n?/g, "\n");
}

function isWordChar(ch: string): boolean { return WORD_CHAR_RE.test(ch); }

export function findPrevWordBoundary(text: string, cursor: number): number {
	let i = Math.max(0, Math.min(text.length, cursor));
	if (i <= 0) return 0;
	if (text[i - 1] === "\n") return i - 1;
	while (i > 0 && (text[i - 1] === " " || text[i - 1] === "\t")) i--;
	if (i === 0 || text[i - 1] === "\n") return i;
	if (isWordChar(text[i - 1]!)) while (i > 0 && isWordChar(text[i - 1]!)) i--;
	else while (i > 0 && !isWordChar(text[i - 1]!) && !/\s/.test(text[i - 1]!)) i--;
	return i;
}

export function findNextWordBoundary(text: string, cursor: number): number {
	const len = text.length;
	let i = Math.max(0, Math.min(len, cursor));
	if (i >= len) return len;
	if (text[i] === "\n") return i + 1;
	while (i < len && (text[i] === " " || text[i] === "\t")) i++;
	if (i >= len || text[i] === "\n") return i;
	if (isWordChar(text[i]!)) while (i < len && isWordChar(text[i]!)) i++;
	else while (i < len && !isWordChar(text[i]!) && !/\s/.test(text[i]!)) i++;
	return i;
}

export function isWordLeftKey(data: string): boolean { return matchesKey(data, "ctrl+left") || matchesKey(data, "alt+left"); }
export function isWordRightKey(data: string): boolean { return matchesKey(data, "ctrl+right") || matchesKey(data, "alt+right"); }
export function isWordBackspaceKey(data: string): boolean {
	return matchesKey(data, "ctrl+backspace") || matchesKey(data, "alt+backspace") || matchesKey(data, "ctrl+w") || data === "\x08" || CTRL_OR_ALT_BS_KITTY_RE.test(data) || CTRL_OR_ALT_BS_MOK_RE.test(data);
}
export function isWordDeleteForwardKey(data: string): boolean {
	return matchesKey(data, "ctrl+delete") || matchesKey(data, "alt+delete") || matchesKey(data, "alt+d");
}

interface VisualPromptLine { text: string; start: number; end: number; logicalIndex: number; }

function visualLine(text: string, start: number, end: number, logicalIndex: number): VisualPromptLine {
	return { text, start, end, logicalIndex };
}

export function wrapPromptVisualLines(text: string, maxWidth: number): VisualPromptLine[] {
	const safeW = Math.max(4, maxWidth);
	const out: VisualPromptLine[] = [];
	let logicalIndex = 0;
	let lineStart = 0;
	while (lineStart <= text.length) {
		const nl = text.indexOf("\n", lineStart);
		const lineEnd = nl === -1 ? text.length : nl;
		if (lineStart === lineEnd) out.push(visualLine("", lineStart, lineEnd, logicalIndex));
		else {
			const nonAscii = HAS_NON_ASCII_RE.test(text.slice(lineStart, lineEnd));
			let pos = lineStart;
			while (pos < lineEnd) {
				if (!nonAscii) {
					if (lineEnd - pos <= safeW) { out.push(visualLine(text.slice(pos, lineEnd), pos, lineEnd, logicalIndex)); break; }
					const hardEnd = pos + safeW;
					let splitAt = hardEnd;
					const minWordSplit = pos + Math.max(1, Math.floor(safeW * 0.3));
					for (let k = hardEnd; k > minWordSplit; k--) if (text[k - 1] === " " || text[k - 1] === "\t") { splitAt = k; break; }
					out.push(visualLine(text.slice(pos, splitAt), pos, splitAt, logicalIndex));
					pos = splitAt;
				} else {
					const rest = text.slice(pos, lineEnd);
					if (visibleWidth(rest) <= safeW) { out.push(visualLine(rest, pos, lineEnd, logicalIndex)); break; }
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
						if (cols >= minBreakCols && (ch === " " || ch === "\t")) lastWordSplit = end;
					}
					if (end === pos) end = nextCodePointIndex(text, pos);
					const splitAt = lastWordSplit > pos ? lastWordSplit : end;
					out.push(visualLine(text.slice(pos, splitAt), pos, splitAt, logicalIndex));
					pos = splitAt;
				}
			}
		}
		if (nl === -1) break;
		lineStart = nl + 1;
		logicalIndex++;
	}
	return out.length > 0 ? out : [visualLine("", 0, 0, 0)];
}

export function locateCursorInVisualLines(lines: readonly VisualPromptLine[], cursor: number): { row: number; col: number } {
	for (let r = 0; r < lines.length; r++) {
		const line = lines[r]!;
		const next = lines[r + 1];
		const isLastChunkOfLogical = !next || next.logicalIndex !== line.logicalIndex;
		if (cursor >= line.start && (cursor < line.end || (isLastChunkOfLogical && cursor === line.end))) return { row: r, col: cursor - line.start };
	}
	const lastRow = Math.max(0, lines.length - 1);
	return { row: lastRow, col: lines[lastRow]!.text.length };
}

export function isKittyKeyRelease(data: string): boolean { return KITTY_RELEASE_RE.test(data); }

export function extractPrintableInput(data: string): string | undefined {
	if (isKittyKeyRelease(data)) return undefined;
	const kitty = decodeKittyPrintable(data);
	if (kitty !== undefined) return kitty;
	const mok = data.match(MODIFY_OTHER_KEYS_RE);
	if (mok) {
		const mod = Number.parseInt(mok[1] ?? "1", 10) - 1;
		const cp = Number.parseInt(mok[2] ?? "", 10);
		if ((mod & ~1) === 0 && Number.isFinite(cp) && cp >= 32 && cp !== 127) {
			try { return String.fromCodePoint(cp); } catch { return undefined; }
		}
		return undefined;
	}
	if (data.length > 0 && !data.startsWith("\x1b") && data.charCodeAt(0) >= 32 && data.charCodeAt(0) !== 127) return data;
	return undefined;
}

export function renderBorderlessPromptRule(
	width: number,
	borderColor: string,
	leftChip: string,
	rightChip: string,
): string {
	const leftW = visibleWidth(leftChip);
	const rightW = visibleWidth(rightChip);
	if (!leftChip && !rightChip) return paint("─".repeat(width), borderColor);
	if (leftW + rightW + 2 <= width) {
		const lead = leftChip ? paint("─", borderColor) : "";
		const trail = rightChip ? paint("─", borderColor) : "";
		const fillW = Math.max(0, width - (leftChip ? 1 : 0) - leftW - rightW - (rightChip ? 1 : 0));
		return `${lead}${leftChip}${paint("─".repeat(fillW), borderColor)}${rightChip}${trail}`;
	}
	const combined = truncateToWidth(`${leftChip}${rightChip}`, Math.max(1, width - 2), "…");
	const fillW = Math.max(0, width - visibleWidth(combined) - 1);
	return `${paint("─", borderColor)}${combined}${paint("─".repeat(fillW), borderColor)}`;
}

export function renderMultilinePromptBox(opts: {
	text: string;
	cursor: number;
	width: number;
	wrapWidth: number;
	maxInnerLines: number;
	focused: boolean;
	borderless?: boolean;
	borderColor?: string;
	placeholder?: string;
	firstLinePrefix?: string;
	continuationPrefix?: string;
	leftChipRich?: string;
	rightChipRich?: string;
	sanitizeLine?: (line: string) => string;
}): string[] {
	const borderless = Boolean(opts.borderless);
	const innerW = borderless ? opts.width : opts.width - 2;
	const maxInner = Math.max(1, opts.maxInnerLines);
	const borderColor = opts.borderColor ?? (opts.focused ? PALETTE.focus : PALETTE.border);
	const visualLines = wrapPromptVisualLines(opts.text, opts.wrapWidth);
	const curPos = locateCursorInVisualLines(visualLines, opts.cursor);
	const visibleCount = Math.max(1, Math.min(maxInner, visualLines.length));
	const scrollTop = visualLines.length > visibleCount
		? Math.max(0, Math.min(visualLines.length - visibleCount, curPos.row - visibleCount + 1))
		: 0;
	const firstPre = opts.firstLinePrefix ?? " ";
	const contPre = opts.continuationPrefix ?? firstPre;
	const bodyLines: string[] = [];
	for (let i = 0; i < visibleCount; i++) {
		const rowIdx = scrollTop + i;
		const rawText = visualLines[rowIdx]!.text;
		const text = opts.sanitizeLine ? opts.sanitizeLine(rawText) : rawText;
		let lineDisplay: string;
		if (opts.focused && rowIdx === curPos.row) {
			if (!opts.text && opts.placeholder) {
				lineDisplay = `${CURSOR_MARKER}${PALETTE.inverse} ${PALETTE.reset}${paint(truncateToWidth(opts.placeholder, Math.max(0, opts.wrapWidth - 1), ""), PALETTE.inkMuted)}`;
			} else {
				const col = Math.min(curPos.col, text.length);
				const cursorEnd = col < text.length ? nextCodePointIndex(text, col) : col;
				const cursorChar = text.slice(col, cursorEnd) || " ";
				lineDisplay = `${paint(text.slice(0, col), PALETTE.ink)}${CURSOR_MARKER}${paint(cursorChar, PALETTE.inverse)}${paint(text.slice(cursorEnd), PALETTE.ink)}`;
			}
		} else if (opts.focused) {
			lineDisplay = paint(text, PALETTE.ink);
		} else if (!opts.text && rowIdx === 0) {
			lineDisplay = "";
		} else {
			lineDisplay = paint(truncateToWidth(text, opts.wrapWidth + 1, "…"), PALETTE.inkSecondary);
		}
		const prefix = rowIdx === 0 ? firstPre : contPre;
		bodyLines.push(fillRow(`${prefix}${lineDisplay}`, "", innerW));
	}
	const bottomRight = visualLines.length > visibleCount ? paint(`L${curPos.row + 1}/${visualLines.length}`, PALETTE.inkMuted) : undefined;
	if (borderless) {
		const leftChip = opts.leftChipRich ? ` ${opts.leftChipRich} ` : "";
		const rightToken = opts.rightChipRich && bottomRight
			? `${opts.rightChipRich}${paint(" · ", PALETTE.border)}${bottomRight}`
			: (opts.rightChipRich ?? bottomRight);
		const rightChip = rightToken ? ` ${rightToken} ` : "";
		return [renderBorderlessPromptRule(opts.width, borderColor, leftChip, rightChip), ...bodyLines];
	}
	return renderBoxPane({
		title: "",
		titleRich: opts.leftChipRich,
		rightRich: opts.rightChipRich,
		bottomRight,
		width: opts.width,
		height: visibleCount + 2,
		focused: opts.focused,
		borderColor,
		lines: bodyLines,
	});
}

export interface PromptSubmitEvent { text: string; mode: "send" | "followUp"; }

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

	constructor(fuzzy: FuzzyCommandEngine) { this.fuzzy = fuzzy; }
	getText(): string { return this.text; }
	getCursor(): number { return this.cursor; }

	private computeWrapWidth(boxWidth: number, borderless = false): number {
		const safeBoxW = Math.max(24, boxWidth);
		return Math.max(8, (borderless ? safeBoxW : safeBoxW - 2) - 3);
	}

	measureBoxHeight(boxWidth: number, maxInnerLines = 8, borderless = false): number {
		this.lastWrapWidth = this.computeWrapWidth(boxWidth, borderless);
		const visualLines = wrapPromptVisualLines(this.text, this.lastWrapWidth);
		return Math.max(1, Math.min(Math.max(1, maxInnerLines), visualLines.length)) + (borderless ? 1 : 2);
	}

	setText(next: string): void { this.text = next; this.cursor = next.length; this.refreshSuggestions(); }
	clear(): void { this.text = ""; this.cursor = 0; this.historyIdx = -1; this.suggestions = []; this.suggestionIdx = 0; }
	getSuggestions(): readonly FuzzyCommandSuggestion[] { return this.suggestions; }
	getSelectedSuggestionIndex(): number { return this.suggestionIdx; }
	hasSuggestions(): boolean { return this.suggestions.length > 0; }
	getSuggestionPrefix(): string { return this.suggestionPrefix; }

	refreshSuggestions(): void {
		const before = this.text.slice(0, this.cursor);
		const slash = before.startsWith("/") && !before.includes("\n");
		const atMatch = slash ? undefined : extractAtTokenBeforeCursor(before);
		if (slash) { this.suggestionPrefix = before; this.suggestions = this.fuzzy.searchSlash(before, 64); }
		else if (atMatch) { this.suggestionPrefix = atMatch.token; this.suggestions = this.fuzzy.searchAtReferences(atMatch.token, 10); }
		else { this.suggestions = []; this.suggestionIdx = 0; this.suggestionPrefix = ""; return; }
		this.suggestionIdx = Math.min(this.suggestionIdx, Math.max(0, this.suggestions.length - 1));
	}

	isThreadSuggestionPopupOpen(): boolean {
		if (this.suggestions.length === 0) return false;
		return /^@(?:thread|t|recall):/i.test(this.suggestionPrefix) || this.suggestions.some((s) => s.kind === "thread" || s.kind === "recall");
	}

	isRecallPopupActive(): boolean | undefined {
		return this.isThreadSuggestionPopupOpen() ? this.suggestions.some((s) => s.kind === "recall") : undefined;
	}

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
			(item.trailingSpace === true || SPACE_SUGGESTION_KINDS.has(item.kind) || (item.kind === "skill" && item.value.startsWith("@"))) &&
			!after.startsWith(" ");
		const inserted = `${item.value}${needsTrailingSpace ? " " : ""}`;
		this.text = `${this.text.slice(0, prefixStart)}${inserted}${after}`;
		this.cursor = prefixStart + inserted.length;
		if (item.kind === "dir" || item.trailingSpace === true) { this.suggestionIdx = 0; this.refreshSuggestions(); return true; }
		this.suggestions = [];
		this.suggestionIdx = 0;
		this.suggestionPrefix = "";
		return true;
	}

	private moveCursor(next: number): void { this.cursor = next; this.refreshSuggestions(); }

	private mutate(from: number, to: number, insert = ""): void {
		this.text = this.text.slice(0, from) + insert + this.text.slice(to);
		this.cursor = from + insert.length;
		this.refreshSuggestions();
	}

	private lineStartAt(): number { return this.text.lastIndexOf("\n", Math.max(0, this.cursor - 1)) + 1; }
	private lineEndAt(): number { const nextNl = this.text.indexOf("\n", this.cursor); return nextNl === -1 ? this.text.length : nextNl; }

	private moveVertical(delta: -1 | 1): boolean {
		const visualLines = wrapPromptVisualLines(this.text, this.lastWrapWidth);
		const pos = locateCursorInVisualLines(visualLines, this.cursor);
		const target = visualLines[pos.row + delta];
		if (!target) return false;
		this.moveCursor(Math.min(target.end, target.start + pos.col));
		return true;
	}

	private submit(mode: PromptSubmitEvent["mode"], text: string) {
		this.pushHistory(text);
		this.clear();
		return { action: "submit" as const, event: { text, mode } };
	}

	handleInput(data: string): { action: "blur" } | { action: "submit"; event: PromptSubmitEvent } | { action: "toggle_recall" } | { action: "handled" } {
		if (this.inBracketedPaste || data.includes("\x1b[200~")) {
			let chunk = data;
			if (!this.inBracketedPaste) { chunk = chunk.slice(chunk.indexOf("\x1b[200~") + 6); this.inBracketedPaste = true; }
			const endIdx = chunk.indexOf("\x1b[201~");
			if (endIdx !== -1) { chunk = chunk.slice(0, endIdx); this.inBracketedPaste = false; }
			const pasted = chunk.replace(/\x1b\[200~/g, "").replace(/\x1b\[201~/g, "").replace(/\r\n?/g, "\n");
			if (pasted.length > 0) this.insertText(pasted);
			return HANDLED;
		}
		if (data === "\x1b[201~") { this.inBracketedPaste = false; return HANDLED; }
		if (matchesKey(data, "escape")) {
			if (this.suggestions.length === 0) return { action: "blur" };
			this.suggestions = [];
			this.suggestionIdx = 0;
			return HANDLED;
		}
		if (this.suggestions.length > 0) {
			const count = this.suggestions.length;
			if (matchesKey(data, "down") || matchesKey(data, "ctrl+n")) { this.suggestionIdx = (this.suggestionIdx + 1) % count; return HANDLED; }
			if (matchesKey(data, "up") || matchesKey(data, "ctrl+p")) { this.suggestionIdx = (this.suggestionIdx - 1 + count) % count; return HANDLED; }
			if (matchesKey(data, "tab")) { this.acceptSuggestion(this.suggestionIdx); return HANDLED; }
			if (this.isThreadSuggestionPopupOpen() && matchesKey(data, "ctrl+r")) return { action: "toggle_recall" };
		}
		if (matchesKey(data, "alt+enter") || matchesKey(data, "ctrl+enter") || FOLLOW_UP_RAW_KEYS.has(data)) {
			const trimmed = this.text.trim();
			return trimmed ? this.submit("followUp", trimmed) : HANDLED;
		}
		if (matchesKey(data, "shift+enter") || matchesKey(data, "ctrl+j")) { this.insertText("\n"); return HANDLED; }
		if (matchesKey(data, "enter") || data === "\r") {
			if (this.suggestions.length > 0 && this.suggestionPrefix.startsWith("@")) { this.acceptSuggestion(this.suggestionIdx); return HANDLED; }
			const trimmedSlash = this.text.trim();
			const selectedSlash = this.suggestions[this.suggestionIdx];
			const stripsTypedArgs = selectedSlash !== undefined && trimmedSlash.toLowerCase().startsWith(`${selectedSlash.value.toLowerCase()} `);
			if (this.suggestions.length > 0 && this.text.startsWith("/") && selectedSlash && selectedSlash.value !== trimmedSlash && !stripsTypedArgs) {
				this.acceptSuggestion(this.suggestionIdx);
				const resolved = this.text.trim();
				return resolved ? this.submit("send", resolved) : HANDLED;
			}
			const trimmed = this.text.trim();
			return trimmed ? this.submit("send", trimmed) : HANDLED;
		}
		if (isWordLeftKey(data)) { this.moveCursor(findPrevWordBoundary(this.text, this.cursor)); return HANDLED; }
		if (isWordRightKey(data)) { this.moveCursor(findNextWordBoundary(this.text, this.cursor)); return HANDLED; }
		if (isWordBackspaceKey(data)) { if (this.cursor > 0) this.mutate(findPrevWordBoundary(this.text, this.cursor), this.cursor); return HANDLED; }
		if (isWordDeleteForwardKey(data)) { if (this.cursor < this.text.length) this.mutate(this.cursor, findNextWordBoundary(this.text, this.cursor)); return HANDLED; }
		if (matchesKey(data, "left") || matchesKey(data, "ctrl+b")) { this.moveCursor(prevCodePointIndex(this.text, this.cursor)); return HANDLED; }
		if (matchesKey(data, "right") || matchesKey(data, "ctrl+f")) { this.moveCursor(nextCodePointIndex(this.text, this.cursor)); return HANDLED; }
		if (matchesKey(data, "home") || matchesKey(data, "ctrl+a")) { this.moveCursor(this.lineStartAt()); return HANDLED; }
		if (matchesKey(data, "end") || matchesKey(data, "ctrl+e")) { this.moveCursor(this.lineEndAt()); return HANDLED; }
		if (matchesKey(data, "ctrl+u")) { this.mutate(this.lineStartAt(), this.cursor); return HANDLED; }
		if (matchesKey(data, "ctrl+k")) { this.mutate(this.cursor, this.lineEndAt()); return HANDLED; }
		if (matchesKey(data, "backspace") || data === "\x7f") { if (this.cursor > 0) this.mutate(prevCodePointIndex(this.text, this.cursor), this.cursor); return HANDLED; }
		if (matchesKey(data, "delete")) { if (this.cursor < this.text.length) this.mutate(this.cursor, nextCodePointIndex(this.text, this.cursor)); return HANDLED; }
		if (matchesKey(data, "up")) {
			if (!this.moveVertical(-1) && this.history.length > 0) {
				if (this.historyIdx === -1) { this.draftBeforeHistory = this.text; this.historyIdx = this.history.length - 1; }
				else if (this.historyIdx > 0) this.historyIdx--;
				this.setText(this.history[this.historyIdx] ?? "");
			}
			return HANDLED;
		}
		if (matchesKey(data, "down")) {
			if (!this.moveVertical(1) && this.historyIdx !== -1) {
				if (this.historyIdx < this.history.length - 1) { this.historyIdx++; this.setText(this.history[this.historyIdx] ?? ""); }
				else { this.historyIdx = -1; this.setText(this.draftBeforeHistory); }
			}
			return HANDLED;
		}
		const printable = extractPrintableInput(data);
		if (printable !== undefined) this.insertText(printable);
		return HANDLED;
	}

	private insertText(str: string): void {
		this.mutate(this.cursor, this.cursor, str);
		this.historyIdx = -1;
	}

	private pushHistory(entry: string): void {
		if (this.history.at(-1) !== entry) {
			this.history.push(entry);
			if (this.history.length > 100) this.history.shift();
		}
		this.historyIdx = -1;
	}

	renderPromptBox(options: {
		width: number; focused: boolean; streaming: boolean; streamingPhase?: Checkpoint["livePhase"];
		awaitingUserAnswer?: boolean; spinnerFrame?: number; maxInnerLines?: number;
		targetThreadLabel?: string; borderless?: boolean;
	}): string[] {
		const width = Math.max(24, options.width);
		const borderless = Boolean(options.borderless);
		const wrapW = this.computeWrapWidth(width, borderless);
		this.lastWrapWidth = wrapW;
		const trimmedDraft = this.text.trimStart();
		const isExcludedBashDraft = trimmedDraft.startsWith("!!");
		const bashDraftBadge = trimmedDraft.startsWith("!")
			? paint(isExcludedBashDraft ? "! bash (no context)" : "! bash", isExcludedBashDraft ? PALETTE.inkMuted : PALETTE.info)
			: undefined;
		const targetBadge = options.targetThreadLabel ? paint(`${getGlyphs().arrowRight} ${options.targetThreadLabel}`, PALETTE.focus) : undefined;
		const statusBadge = options.streaming && !options.awaitingUserAnswer ? formatStreamingBadge(options.streamingPhase, options.spinnerFrame ?? 0, width < 68) : bashDraftBadge;
		return renderMultilinePromptBox({
			text: this.text,
			cursor: this.cursor,
			width,
			wrapWidth: wrapW,
			maxInnerLines: Math.max(1, options.maxInnerLines ?? 8),
			focused: options.focused,
			borderless,
			leftChipRich: targetBadge ?? statusBadge,
			rightChipRich: targetBadge ? statusBadge : undefined,
		});
	}
}
