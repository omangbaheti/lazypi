import { compositeTuiLine, matchesKey, truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import { PALETTE, dimBackdropScreen, fillRow, padRight, paint, paintSelectedRow, renderBoxPane, renderInputText, sanitizeTerminalLine, stripForcedBg } from "./ansi.ts";
import { getGlyphs } from "./terminal.ts";
import {
	extractBracketedPasteText,
	extractPrintableInput,
	findNextWordBoundary,
	findPrevWordBoundary,
	isKittyKeyRelease,
	isWordBackspaceKey,
	isWordDeleteForwardKey,
	isWordLeftKey,
	isWordRightKey,
	nextCodePointIndex,
	prevCodePointIndex,
} from "./prompt-input.ts";

export interface RectHitRegion<TAction = unknown> {
	x: number;
	y: number;
	width: number;
	height: number;
	action: TAction;
}

export class HitRegistry<TAction = unknown> {
	private items: RectHitRegion<TAction>[] = [];

	clear(): void {
		this.items.length = 0;
	}

	add(x: number, y: number, width: number, height: number, action: TAction): void {
		if (width <= 0 || height <= 0) return;
		this.items.push({ x, y, width, height, action });
	}

	push(region: RectHitRegion<TAction>): void {
		if (region.width <= 0 || region.height <= 0) return;
		this.items.push(region);
	}

	all(): RectHitRegion<TAction>[] {
		return this.items;
	}

	hitTest(x: number, y: number): TAction | undefined {
		for (let i = this.items.length - 1; i >= 0; i--) {
			const r = this.items[i]!;
			if (x >= r.x && x < r.x + r.width && y >= r.y && y < r.y + r.height) {
				return r.action;
			}
		}
		return undefined;
	}
}

export function hitTestRegions<TAction>(
	regions: readonly RectHitRegion<TAction>[],
	x: number,
	y: number,
): TAction | undefined {
	for (let i = regions.length - 1; i >= 0; i--) {
		const r = regions[i]!;
		if (x >= r.x && x < r.x + r.width && y >= r.y && y < r.y + r.height) {
			return r.action;
		}
	}
	return undefined;
}

export function clampIndex(index: number, length: number): number {
	if (length <= 0) return 0;
	return Math.max(0, Math.min(length - 1, index));
}

export function ensureScrollVisible(
	cursor: number,
	scroll: number,
	viewportHeight: number,
	totalItems: number,
): number {
	const vh = Math.max(1, viewportHeight);
	const maxScroll = Math.max(0, totalItems - vh);
	let next = Math.max(0, Math.min(scroll, maxScroll));
	if (cursor < next) next = cursor;
	else if (cursor >= next + vh) next = cursor - vh + 1;
	return Math.max(0, Math.min(next, maxScroll));
}

export function fitCell(text: string, width: number): string {
	if (width <= 0) return "";
	if (!text.includes("\x1b")) {
		let ascii = true;
		for (let i = 0; i < text.length; i++) {
			const code = text.charCodeAt(i);
			if (code < 0x20 || code > 0x7e) {
				ascii = false;
				break;
			}
		}
		if (ascii) {
			if (text.length === width) return text;
			if (text.length < width) return text + " ".repeat(width - text.length);
			return width === 1 ? "…" : text.slice(0, width - 1) + "…";
		}
	}
	return padRight(truncateToWidth(text, width), width);
}

export interface TextFieldState {
	value: string;
	cursor: number;
	pasteBuffer: string | null;
}

export function createTextFieldState(value = ""): TextFieldState {
	return { value, cursor: value.length, pasteBuffer: null };
}

export function sanitizePastedText(raw: string, multiline: boolean): string {
	const noEsc = raw
		.replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, "")
		.replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, "")
		.replace(/\r\n/g, "\n")
		.replace(/\r/g, "\n");
	if (multiline) {
		return noEsc.replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, "");
	}
	return noEsc.replace(/[\n\t]+/g, " ").replace(/[\x00-\x1f\x7f]/g, "");
}

export function handleTextFieldKey(
	state: TextFieldState,
	data: string,
	opts?: { multiline?: boolean; allowedPattern?: RegExp },
): "edited" | "moved" | "ignored" {
	const multiline = Boolean(opts?.multiline);
	state.cursor = Math.max(0, Math.min(state.cursor, state.value.length));

	if (isKittyKeyRelease(data)) return "ignored";

	if (state.pasteBuffer !== null || data.includes("\x1b[200~")) {
		const chunk = state.pasteBuffer !== null ? state.pasteBuffer + data : data;
		if (!chunk.includes("\x1b[201~")) {
			state.pasteBuffer = chunk;
			return "moved";
		}
		state.pasteBuffer = null;
		const extracted = extractBracketedPasteText(chunk);
		const clean = sanitizePastedText(extracted ?? "", multiline);
		if (!clean) return "moved";
		const filtered = opts?.allowedPattern ? [...clean].filter((c) => opts.allowedPattern!.test(c)).join("") : clean;
		if (!filtered) return "moved";
		state.value = state.value.slice(0, state.cursor) + filtered + state.value.slice(state.cursor);
		state.cursor += filtered.length;
		return "edited";
	}

	if (isWordLeftKey(data)) {
		state.cursor = findPrevWordBoundary(state.value, state.cursor);
		return "moved";
	}
	if (isWordRightKey(data)) {
		state.cursor = findNextWordBoundary(state.value, state.cursor);
		return "moved";
	}
	if (isWordBackspaceKey(data) || matchesKey(data, "ctrl+w")) {
		const prev = findPrevWordBoundary(state.value, state.cursor);
		if (prev < state.cursor) {
			state.value = state.value.slice(0, prev) + state.value.slice(state.cursor);
			state.cursor = prev;
			return "edited";
		}
		return "moved";
	}
	if (isWordDeleteForwardKey(data)) {
		const next = findNextWordBoundary(state.value, state.cursor);
		if (next > state.cursor) {
			state.value = state.value.slice(0, state.cursor) + state.value.slice(next);
			return "edited";
		}
		return "moved";
	}
	if (matchesKey(data, "left") || matchesKey(data, "ctrl+b")) {
		state.cursor = prevCodePointIndex(state.value, state.cursor);
		return "moved";
	}
	if (matchesKey(data, "right") || matchesKey(data, "ctrl+f")) {
		state.cursor = nextCodePointIndex(state.value, state.cursor);
		return "moved";
	}
	if (matchesKey(data, "home") || matchesKey(data, "ctrl+a")) {
		if (multiline) {
			const nl = state.value.lastIndexOf("\n", Math.max(0, state.cursor - 1));
			state.cursor = nl === -1 ? 0 : nl + 1;
		} else {
			state.cursor = 0;
		}
		return "moved";
	}
	if (matchesKey(data, "end") || matchesKey(data, "ctrl+e")) {
		if (multiline) {
			const nl = state.value.indexOf("\n", state.cursor);
			state.cursor = nl === -1 ? state.value.length : nl;
		} else {
			state.cursor = state.value.length;
		}
		return "moved";
	}
	if (matchesKey(data, "ctrl+u")) {
		if (multiline) {
			const nl = state.value.lastIndexOf("\n", Math.max(0, state.cursor - 1));
			const start = nl === -1 ? 0 : nl + 1;
			if (start < state.cursor) {
				state.value = state.value.slice(0, start) + state.value.slice(state.cursor);
				state.cursor = start;
				return "edited";
			}
			return "moved";
		}
		if (state.value.length > 0) {
			state.value = "";
			state.cursor = 0;
			return "edited";
		}
		return "moved";
	}
	if (matchesKey(data, "ctrl+k")) {
		const nl = multiline ? state.value.indexOf("\n", state.cursor) : -1;
		const end = nl === -1 ? state.value.length : nl;
		if (end > state.cursor) {
			state.value = state.value.slice(0, state.cursor) + state.value.slice(end);
			return "edited";
		}
		return "moved";
	}
	if (matchesKey(data, "backspace")) {
		if (state.cursor > 0) {
			const prev = prevCodePointIndex(state.value, state.cursor);
			state.value = state.value.slice(0, prev) + state.value.slice(state.cursor);
			state.cursor = prev;
			return "edited";
		}
		return "moved";
	}
	if (matchesKey(data, "delete") || matchesKey(data, "ctrl+d")) {
		if (state.cursor < state.value.length) {
			const next = nextCodePointIndex(state.value, state.cursor);
			state.value = state.value.slice(0, state.cursor) + state.value.slice(next);
			return "edited";
		}
		return "moved";
	}
	if (multiline && (matchesKey(data, "shift+enter") || matchesKey(data, "ctrl+j"))) {
		state.value = state.value.slice(0, state.cursor) + "\n" + state.value.slice(state.cursor);
		state.cursor += 1;
		return "edited";
	}

	const printable = extractPrintableInput(data);
	if (printable) {
		const filtered = opts?.allowedPattern
			? [...printable].filter((c) => opts.allowedPattern!.test(c)).join("")
			: printable;
		if (!filtered) return "ignored";
		state.value = state.value.slice(0, state.cursor) + filtered + state.value.slice(state.cursor);
		state.cursor += filtered.length;
		return "edited";
	}
	return "ignored";
}

export function blitBoxIntoScreen(
	screen: string[],
	boxLines: readonly string[],
	x: number,
	y: number,
	boxWidth: number,
	totalWidth: number,
	opts?: { stripBg?: boolean; sanitize?: boolean; clampToBoxWidth?: boolean; maxHeight?: number },
): void {
	const limit = Math.min(boxLines.length, opts?.maxHeight ?? boxLines.length);
	for (let i = 0; i < limit; i++) {
		const row = y + i;
		if (row < 0 || row >= screen.length) continue;
		let line = boxLines[i] ?? "";
		if (opts?.sanitize) line = sanitizeTerminalLine(line);
		if (opts?.clampToBoxWidth) line = padRight(truncateToWidth(line, boxWidth), boxWidth);
		if (opts?.stripBg) line = stripForcedBg(line);
		screen[row] = compositeTuiLine(screen[row]!, line, x, boxWidth, totalWidth);
	}
}

export function compositeCenteredModal(
	screen: string[],
	boxLines: readonly string[],
	width: number,
	height: number,
): { lines: string[]; x: number; y: number; boxWidth: number; boxHeight: number } {
	const boxHeight = Math.min(height, boxLines.length);
	const boxWidth = boxLines.length > 0 ? Math.min(width, visibleWidth(boxLines[0]!)) : 0;
	const x = Math.max(0, Math.floor((width - boxWidth) / 2));
	const y = Math.max(0, Math.floor((height - boxHeight) / 2));
	const out = dimBackdropScreen(screen, width, height).slice();
	blitBoxIntoScreen(out, boxLines, x, y, boxWidth, width, {
		stripBg: true,
		clampToBoxWidth: true,
		maxHeight: boxHeight,
	});
	return { lines: out, x, y, boxWidth, boxHeight };
}

export function blitCenteredModalBox(
	screen: string[],
	boxLines: readonly string[],
	totalWidth: number,
	termHeight: number,
	opts?: { dimBackdrop?: boolean; stripBg?: boolean; sanitize?: boolean; clampToBoxWidth?: boolean },
): { x: number; y: number; boxWidth: number; boxHeight: number } {
	const boxHeight = Math.min(termHeight, boxLines.length);
	const boxWidth = boxLines.length > 0 ? Math.min(totalWidth, visibleWidth(boxLines[0]!)) : 0;
	const x = Math.max(0, Math.floor((totalWidth - boxWidth) / 2));
	const y = Math.max(0, Math.floor((termHeight - boxHeight) / 2));
	if (opts?.dimBackdrop !== false) {
		const dimmed = dimBackdropScreen(screen, totalWidth, termHeight);
		for (let i = 0; i < dimmed.length && i < screen.length; i++) screen[i] = dimmed[i]!;
	}
	blitBoxIntoScreen(screen, boxLines, x, y, boxWidth, totalWidth, {
		stripBg: opts?.stripBg ?? true,
		sanitize: opts?.sanitize ?? false,
		clampToBoxWidth: opts?.clampToBoxWidth ?? true,
		maxHeight: boxHeight,
	});
	return { x, y, boxWidth, boxHeight };
}

export function renderFillBar(
	percent: number | null | undefined,
	opts?: {
		barWidth?: number;
		minWidth?: number;
		color?: string;
		showPercent?: boolean;
		padPercent?: boolean;
		emptyPercentLabel?: string;
	},
): string {
	const g = getGlyphs();
	const isAscii = g.waveOn === "#";
	const fillChar = isAscii ? "#" : "█";
	const emptyChar = isAscii ? "-" : "░";
	const w = Math.max(opts?.minWidth ?? 1, opts?.barWidth ?? 8);
	if (percent == null || !Number.isFinite(percent)) {
		const emptyBar = paint(emptyChar.repeat(w), PALETTE.border);
		if (!opts?.showPercent) return emptyBar;
		const emptyLbl = opts.emptyPercentLabel ?? (opts.padPercent ? "—   " : "—");
		return `${emptyBar} ${paint(emptyLbl, PALETTE.inkMuted)}`;
	}
	const clamped = Math.max(0, Math.min(100, percent));
	const color = opts?.color ?? (clamped >= 85 ? PALETTE.danger : PALETTE.accent);
	const filled = Math.round((clamped / 100) * w);
	const bar = filled > 0
		? `${paint(fillChar.repeat(Math.min(w, filled)), color)}${filled < w ? paint(emptyChar.repeat(w - filled), PALETTE.border) : ""}`
		: clamped > 0 && w >= 2
			? `${paint(g.barTiny, color)}${paint(emptyChar.repeat(w - 1), PALETTE.border)}`
			: paint(emptyChar.repeat(w), PALETTE.border);
	if (!opts?.showPercent) return bar;
	const pctStr = opts.padPercent ? `${Math.round(clamped)}%`.padEnd(4, " ") : `${Math.round(clamped)}%`;
	return `${bar} ${paint(pctStr, color)}`;
}

export interface InlineConfirmRowResult {
	line: string;
	yesHit: { x: number; width: number };
	noHit: { x: number; width: number };
}

export function renderInlineConfirmRow(opts: {
	prompt: string;
	yesLabel: string;
	noLabel: string;
	width: number;
	originX: number;
	align?: "left" | "right";
	promptColor?: string;
	yesColor?: string;
	emphasizeYes?: boolean;
}): InlineConfirmRowResult {
	const promptColor = opts.promptColor ?? PALETTE.danger;
	const yesColor = opts.yesColor ?? PALETTE.danger;
	const yesStyled = opts.emphasizeYes
		? `${PALETTE.inverse}${yesColor}${PALETTE.bold}${opts.yesLabel}${PALETTE.reset}`
		: paint(opts.yesLabel, yesColor, PALETTE.bold);
	const noStyled = paint(opts.noLabel, PALETTE.inkMuted);
	if (opts.align === "right") {
		const promptTxt = ` ${paint(opts.prompt, promptColor, PALETTE.bold)}`;
		const rightBtns = `${yesStyled}  ${noStyled} `;
		const rightW = visibleWidth(rightBtns);
		return {
			line: fillRow(promptTxt, rightBtns, opts.width),
			yesHit: { x: opts.originX + Math.max(0, opts.width - rightW), width: opts.yesLabel.length },
			noHit: { x: opts.originX + Math.max(0, opts.width - opts.noLabel.length - 1), width: opts.noLabel.length },
		};
	}
	const prefix = ` ${paint(opts.prompt, promptColor, PALETTE.bold)}  `;
	const yesX = opts.originX + visibleWidth(prefix);
	return {
		line: padRight(`${prefix}${yesStyled}  ${noStyled}`, opts.width),
		yesHit: { x: yesX, width: opts.yesLabel.length },
		noHit: { x: yesX + opts.yesLabel.length + 2, width: opts.noLabel.length },
	};
}

export function renderFloatingConfirmBox(opts: {
	title: string;
	rightLabel?: string;
	bodyLines: readonly string[];
	width: number;
	height: number;
	borderColor?: string;
	yesLabel?: string;
	noLabel?: string;
	yesColor?: string;
	footerLine?: string;
	xOffset?: number;
	yOffset?: number;
}): {
	lines: string[];
	yesHit?: { x: number; y: number; width: number };
	noHit?: { x: number; y: number; width: number };
} {
	const safeW = Math.floor(opts.width);
	const safeH = Math.floor(opts.height);
	if (safeW <= 0 || safeH <= 0) return { lines: [] };
	const boxW = Math.max(4, safeW);
	const boxH = Math.max(2, safeH);
	const innerW = Math.max(0, boxW - 2);
	const bodyHeight = Math.max(0, boxH - 2);
	const hasActionBar = Boolean(opts.yesLabel || opts.noLabel || opts.footerLine);
	const contentLines: string[] = [];
	let yesHit: { x: number; y: number; width: number } | undefined;
	let noHit: { x: number; y: number; width: number } | undefined;
	if (bodyHeight > 0) {
		const maxContent = hasActionBar ? Math.max(0, bodyHeight - 1) : bodyHeight;
		contentLines.push(...opts.bodyLines.slice(0, maxContent));
		while (contentLines.length < maxContent) contentLines.push(fitCell("", innerW));
		if (hasActionBar) {
			const footerY = (opts.yOffset ?? 0) + 1 + contentLines.length;
			if (opts.footerLine !== undefined) {
				contentLines.push(fitCell(opts.footerLine, innerW));
			} else {
				const yesLabel = opts.yesLabel ?? "";
				const noLabel = opts.noLabel ?? "";
				const left = yesLabel ? ` ${paint(yesLabel, opts.yesColor ?? PALETTE.success, PALETTE.bold)}` : "";
				const right = noLabel ? `${paint(noLabel, PALETTE.inkMuted)} ` : "";
				contentLines.push(fillRow(left, right, innerW));
				if (yesLabel) yesHit = { x: (opts.xOffset ?? 0) + 2, y: footerY, width: yesLabel.length };
				if (noLabel) noHit = { x: (opts.xOffset ?? 0) + 1 + Math.max(0, innerW - noLabel.length - 1), y: footerY, width: noLabel.length };
			}
		}
	}
	const lines = renderBoxPane({
		title: opts.title,
		rightLabel: opts.rightLabel,
		width: boxW,
		height: boxH,
		focused: true,
		borderColor: opts.borderColor ?? PALETTE.focus,
		lines: contentLines,
	})
		.slice(0, safeH)
		.map((line) => stripForcedBg(sanitizeTerminalLine(line)));
	return { lines, yesHit, noHit };
}

export function renderSelectableRow(
	selected: boolean,
	leftPlain: string,
	rightPlain: string,
	leftStyled: string,
	rightStyled: string,
	width: number,
): string {
	if (selected) {
		return paintSelectedRow(
			rightPlain ? fillRow(leftPlain, rightPlain, width) : padRight(truncateToWidth(leftPlain, width, "…"), width),
		);
	}
	return rightStyled ? fillRow(leftStyled, rightStyled, width) : padRight(truncateToWidth(leftStyled, width, "…"), width);
}

export function renderSearchBarRow(opts: {
	query: string;
	placeholder: string;
	width: number;
	rightStyled?: string;
	focused?: boolean;
	cursor?: number;
	cursorVisible?: boolean;
	prefixGlyph?: string;
	prefixColor?: string;
	prefixBold?: boolean;
}): string {
	const g = getGlyphs();
	const focused = opts.focused ?? true;
	const glyph = opts.prefixGlyph ?? g.promptChevron;
	const glyphColor = opts.prefixColor ?? (focused ? PALETTE.focus : PALETTE.inkMuted);
	const promptPrefix = opts.prefixBold
		? ` ${paint(glyph, glyphColor, PALETTE.bold)} `
		: ` ${paint(glyph, glyphColor)} `;
	const rightStyled = opts.rightStyled ?? "";
	if (opts.cursor !== undefined) {
		const availW = Math.max(1, opts.width - visibleWidth(promptPrefix) - visibleWidth(rightStyled) - 1);
		let queryRendered: string;
		if (!opts.query) {
			queryRendered = focused
				? `${paint(" ", PALETTE.inverse)}${paint(truncateToWidth(opts.placeholder, Math.max(0, availW - 1), "…"), PALETTE.inkMuted)}`
				: paint(truncateToWidth(opts.placeholder, availW, "…"), PALETTE.inkMuted);
		} else {
			const cursorIdx = Math.max(0, Math.min(opts.cursor, opts.query.length));
			let start = 0;
			while (start < cursorIdx && visibleWidth(opts.query.slice(start, cursorIdx)) + 1 > availW) start++;
			const before = opts.query.slice(start, cursorIdx);
			const at = opts.query.slice(cursorIdx, cursorIdx + 1) || " ";
			const after = truncateToWidth(opts.query.slice(cursorIdx + 1), Math.max(0, availW - visibleWidth(before) - visibleWidth(at)), "");
			queryRendered = focused
				? `${paint(before, PALETTE.ink)}${paint(at, PALETTE.inverse)}${paint(after, PALETTE.ink)}`
				: paint(truncateToWidth(opts.query, availW, "…"), PALETTE.ink);
		}
		return fillRow(`${promptPrefix}${queryRendered}`, rightStyled, opts.width);
	}
	return fillRow(
		`${promptPrefix}${renderInputText(opts.query, opts.placeholder, focused, opts.cursorVisible ?? true)}`,
		rightStyled,
		opts.width,
	);
}

export function renderScrollablePickerList<T>(opts: {
	items: readonly T[];
	selectedIndex: number;
	scrollOffset?: number;
	maxRows: number;
	width: number;
	emptyLabel?: string;
	padToMaxRows?: boolean;
	formatRow: (item: T, isSelected: boolean, index: number, width: number) => string;
	onVisibleRow?: (item: T, index: number, rowOffset: number) => void;
}): { lines: string[]; selectedIndex: number; scrollOffset: number; visibleCount: number } {
	const maxRows = Math.max(1, opts.maxRows);
	const clampedIdx = clampIndex(opts.selectedIndex, opts.items.length);
	const scrollStart = opts.scrollOffset !== undefined
		? ensureScrollVisible(clampedIdx, opts.scrollOffset, maxRows, opts.items.length)
		: Math.max(0, Math.min(clampedIdx - maxRows + 1, Math.max(0, opts.items.length - maxRows)));
	const lines: string[] = [];
	if (opts.items.length === 0) {
		if (opts.emptyLabel) lines.push(fitCell(paint(`  ${opts.emptyLabel}`, PALETTE.inkMuted), opts.width));
		if (opts.padToMaxRows) {
			while (lines.length < maxRows) lines.push(padRight("", opts.width));
		}
		return { lines, selectedIndex: 0, scrollOffset: 0, visibleCount: 0 };
	}
	const visibleCount = Math.min(maxRows, opts.items.length - scrollStart);
	for (let i = 0; i < visibleCount; i++) {
		const idx = scrollStart + i;
		const item = opts.items[idx]!;
		lines.push(opts.formatRow(item, idx === clampedIdx, idx, opts.width));
		opts.onVisibleRow?.(item, idx, i);
	}
	if (opts.padToMaxRows) {
		while (lines.length < maxRows) lines.push(padRight("", opts.width));
	}
	return { lines, selectedIndex: clampedIdx, scrollOffset: scrollStart, visibleCount };
}

export function renderCollapsibleGroupRow(opts: {
	label: string;
	collapsed: boolean;
	selected: boolean;
	focused?: boolean;
	width: number;
	countText?: string;
	labelColor?: string;
	labelBold?: boolean;
	rightPlain?: string;
	rightStyled?: string;
	rightColor?: string;
}): string {
	const g = getGlyphs();
	const caret = opts.collapsed ? g.caretRight : g.caretDown;
	const countSuffix = opts.countText ? ` ${opts.countText}` : "";
	const leftPlain = ` ${caret} ${opts.label}${countSuffix}`;
	const labelPainted = opts.labelBold
		? paint(opts.label, opts.labelColor ?? PALETTE.ink, PALETTE.bold)
		: paint(opts.label, opts.labelColor ?? PALETTE.ink);
	const leftStyled = ` ${paint(caret, PALETTE.inkMuted)} ${labelPainted}${opts.countText ? ` ${paint(opts.countText, PALETTE.inkMuted)}` : ""}`;
	const rightPlain = opts.rightPlain ?? "";
	const rightStyled = opts.rightStyled ?? (rightPlain ? paint(rightPlain, opts.rightColor ?? PALETTE.inkMuted) : "");
	return renderSelectableRow(
		(opts.focused ?? true) && opts.selected,
		leftPlain,
		rightPlain,
		leftStyled,
		rightStyled,
		opts.width,
	);
}
