import { matchesKey, truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import { dimBackdropScreen, padRight, stripForcedBg } from "./ansi.ts";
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

export function compositeCenteredModal(
	screen: string[],
	boxLines: string[],
	width: number,
	height: number,
): { lines: string[]; x: number; y: number; boxWidth: number; boxHeight: number } {
	const boxHeight = Math.min(height, boxLines.length);
	const boxWidth = boxLines.length > 0 ? Math.min(width, visibleWidth(boxLines[0]!)) : 0;
	const x = Math.max(0, Math.floor((width - boxWidth) / 2));
	const y = Math.max(0, Math.floor((height - boxHeight) / 2));
	const dimmed = dimBackdropScreen(screen, width, height);
	const out = dimmed.slice();
	for (let row = 0; row < boxHeight && y + row < out.length; row++) {
		const bg = out[y + row]!;
		const left = x > 0 ? truncateToWidth(bg, x, "") : "";
		const leftPad = " ".repeat(Math.max(0, x - visibleWidth(left)));
		const rightStart = x + boxWidth;
		const rightWidth = Math.max(0, width - rightStart);
		const right = rightWidth > 0 ? "\x1b[2;90m" + " ".repeat(rightWidth) + "\x1b[0m" : "";
		const mid = stripForcedBg(padRight(truncateToWidth(boxLines[row]!, boxWidth), boxWidth));
		out[y + row] = padRight(truncateToWidth(left + leftPad + "\x1b[0m" + mid + "\x1b[0m" + right, width), width);
	}
	return { lines: out, x, y, boxWidth, boxHeight };
}
