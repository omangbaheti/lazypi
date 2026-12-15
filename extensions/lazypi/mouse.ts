import {
	sliceByColumn,
	stripTerminalSequences,
	type TuiMouseEvent,
	visibleWidth,
} from "@earendil-works/pi-tui";

/** Enable SGR mouse button-motion tracking (press/drag/release/wheel) for main-screen TUI mode. */
export const ENABLE_SGR_MOUSE = "\x1b[?1000h\x1b[?1002h\x1b[?1006h";
/** Restore terminal mouse tracking to default disabled state. */
export const DISABLE_SGR_MOUSE = "\x1b[?1006l\x1b[?1002l\x1b[?1000l";

const SGR_MOUSE_RE = /\x1b\[<(\d+);(\d+);(\d+)([Mm])/g;

export interface RawTerminalMouseEvent {
	button: number;
	x: number;
	y: number;
	release: boolean;
}

/**
 * Parses one or more coalesced SGR (`\x1b[<btn;x;yM/m`) or legacy X10 (`\x1b[M...`)
 * mouse sequences from a terminal stdin chunk.
 */
export function parseTerminalMouseSequences(data: string): {
	events: RawTerminalMouseEvent[];
	consumedAll: boolean;
} {
	if (!data || !data.includes("\x1b[")) {
		return { events: [], consumedAll: false };
	}

	const events: RawTerminalMouseEvent[] = [];
	let matchedBytes = 0;

	SGR_MOUSE_RE.lastIndex = 0;
	let match: RegExpExecArray | null;
	while ((match = SGR_MOUSE_RE.exec(data)) !== null) {
		const button = Number.parseInt(match[1] ?? "0", 10);
		const x = Math.max(0, Number.parseInt(match[2] ?? "1", 10) - 1);
		const y = Math.max(0, Number.parseInt(match[3] ?? "1", 10) - 1);
		const release = match[4] === "m";
		events.push({ button, x, y, release });
		matchedBytes += match[0].length;
	}

	if (events.length > 0) {
		return { events, consumedAll: matchedBytes === data.length };
	}

	// Legacy X10 6-byte sequence (`\x1b[M` + 3 bytes)
	if (data.length >= 6 && data.length % 6 === 0 && data.startsWith("\x1b[M")) {
		let offset = 0;
		while (offset + 6 <= data.length && data.startsWith("\x1b[M", offset)) {
			const cb = data.charCodeAt(offset + 3) - 32;
			const x = Math.max(0, data.charCodeAt(offset + 4) - 33);
			const y = Math.max(0, data.charCodeAt(offset + 5) - 33);
			const release = (cb & 3) === 3 && (cb & 64) === 0;
			events.push({ button: cb, x, y, release });
			offset += 6;
		}
		if (events.length > 0) {
			return { events, consumedAll: offset === data.length };
		}
	}

	return { events: [], consumedAll: false };
}

function decodeMouseButton(button: number): TuiMouseEvent["button"] {
	switch (button & 3) {
		case 0:
			return "left";
		case 1:
			return "middle";
		case 2:
			return "right";
		default:
			return "none";
	}
}

/**
 * Stateful translator from raw terminal mouse sequences into pi-tui `TuiMouseEvent`s
 * (matching `TuiAltScreen`'s press/drag/release/click/wheel semantics for `TuiMainScreen`).
 */
export class TerminalMouseBridge {
	private pressPoint: { x: number; y: number } | undefined;
	private pressButton: TuiMouseEvent["button"] = "none";
	private pressMoved = false;
	private lastClick: { time: number; x: number; y: number; count: number } | undefined;

	reset(): void {
		this.pressPoint = undefined;
		this.pressButton = "none";
		this.pressMoved = false;
	}

	translate(
		raw: RawTerminalMouseEvent,
		viewportWidth: number,
		viewportHeight: number,
	): TuiMouseEvent[] {
		const width = Math.max(1, viewportWidth);
		const height = Math.max(1, viewportHeight);
		const shift = (raw.button & 4) !== 0;
		const alt = (raw.button & 8) !== 0;
		const ctrl = (raw.button & 16) !== 0;

		// Wheel events (bit 6 set, low bits 0 = up, 1 = down)
		if ((raw.button & 64) !== 0) {
			const dir = raw.button & 3;
			if (dir !== 0 && dir !== 1) return [];
			const wheelDelta = (dir === 0 ? -1 : 1) * (alt ? 5 : 1);
			return [
				{
					type: "wheel",
					button: "none",
					x: raw.x,
					y: raw.y,
					screenX: raw.x,
					screenY: raw.y,
					width,
					height,
					shift,
					alt,
					ctrl,
					wheelDelta,
				},
			];
		}

		const isMotion = (raw.button & 32) !== 0;
		const decodedBtn = decodeMouseButton(raw.button);

		if (raw.release) {
			const btn = decodedBtn !== "none" ? decodedBtn : this.pressButton;
			if (
				this.pressPoint &&
				(raw.x !== this.pressPoint.x || raw.y !== this.pressPoint.y)
			) {
				this.pressMoved = true;
			}
			const out: TuiMouseEvent[] = [
				{
					type: "release",
					button: btn,
					x: raw.x,
					y: raw.y,
					screenX: raw.x,
					screenY: raw.y,
					width,
					height,
					shift,
					alt,
					ctrl,
				},
			];
			if (
				!this.pressMoved &&
				this.pressPoint &&
				this.pressPoint.x === raw.x &&
				this.pressPoint.y === raw.y
			) {
				const now = Date.now();
				const clickCount =
					this.lastClick &&
					now - this.lastClick.time <= 500 &&
					this.lastClick.x === raw.x &&
					this.lastClick.y === raw.y
						? (this.lastClick.count % 3) + 1
						: 1;
				this.lastClick = { time: now, x: raw.x, y: raw.y, count: clickCount };
				out.push({
					type: "click",
					button: btn,
					x: raw.x,
					y: raw.y,
					screenX: raw.x,
					screenY: raw.y,
					width,
					height,
					shift,
					alt,
					ctrl,
					clickCount,
				});
			}
			this.reset();
			return out;
		}

		if (isMotion) {
			if (
				this.pressPoint &&
				(raw.x !== this.pressPoint.x || raw.y !== this.pressPoint.y)
			) {
				this.pressMoved = true;
			}
			const btn = decodedBtn !== "none" ? decodedBtn : this.pressButton;
			return [
				{
					type: btn === "none" ? "move" : "drag",
					button: btn,
					x: raw.x,
					y: raw.y,
					screenX: raw.x,
					screenY: raw.y,
					width,
					height,
					shift,
					alt,
					ctrl,
				},
			];
		}

		// Fresh button press
		this.pressPoint = { x: raw.x, y: raw.y };
		this.pressButton = decodedBtn;
		this.pressMoved = false;
		return [
			{
				type: "press",
				button: decodedBtn,
				x: raw.x,
				y: raw.y,
				screenX: raw.x,
				screenY: raw.y,
				width,
				height,
				shift,
				alt,
				ctrl,
			},
		];
	}
}

// ── Panel-Scoped Text Selection & Highlighting ───────────────────────────────

export interface PanelContentRect {
	id: string;
	x: number;
	y: number;
	width: number;
	height: number;
}

export interface PanelSelectionState {
	rect: PanelContentRect;
	anchorX: number;
	anchorY: number;
	focusX: number;
	focusY: number;
	dragging: boolean;
}

export function findPanelRectAt(
	rects: readonly PanelContentRect[],
	x: number,
	y: number,
): PanelContentRect | undefined {
	for (let i = rects.length - 1; i >= 0; i--) {
		const r = rects[i]!;
		if (
			r.width > 0 &&
			r.height > 0 &&
			x >= r.x &&
			x < r.x + r.width &&
			y >= r.y &&
			y < r.y + r.height
		) {
			return r;
		}
	}
	return undefined;
}

export function clampToPanelRect(
	rect: PanelContentRect,
	x: number,
	y: number,
): { x: number; y: number } {
	return {
		x: Math.max(rect.x, Math.min(rect.x + rect.width - 1, x)),
		y: Math.max(rect.y, Math.min(rect.y + rect.height - 1, y)),
	};
}

export function getNormalizedSelection(sel: PanelSelectionState):
	| {
			startRow: number;
			startCol: number;
			endRow: number;
			endCol: number;
	  }
	| undefined {
	if (sel.anchorX === sel.focusX && sel.anchorY === sel.focusY) {
		return undefined;
	}
	const forward =
		sel.anchorY < sel.focusY || (sel.anchorY === sel.focusY && sel.anchorX <= sel.focusX);
	return forward
		? { startRow: sel.anchorY, startCol: sel.anchorX, endRow: sel.focusY, endCol: sel.focusX }
		: { startRow: sel.focusY, startCol: sel.focusX, endRow: sel.anchorY, endCol: sel.anchorX };
}

function getSelectionRowSpan(
	row: number,
	rect: PanelContentRect,
	norm: { startRow: number; startCol: number; endRow: number; endCol: number },
): { colStart: number; colEnd: number } {
	const rectLeft = rect.x;
	const rectRight = rect.x + rect.width;
	const colStart = row === norm.startRow ? Math.max(rectLeft, norm.startCol) : rectLeft;
	const colEnd = row === norm.endRow ? Math.min(rectRight, norm.endCol + 1) : rectRight;
	return { colStart, colEnd: Math.max(colStart, colEnd) };
}

/**
 * Extracts selected plain text strictly constrained to `sel.rect` so dragging across
 * a panel NEVER copies borders (`│`) or text from adjacent panels!
 */
export function extractPanelSelectionText(
	screenLines: readonly string[],
	sel: PanelSelectionState,
): string | undefined {
	const norm = getNormalizedSelection(sel);
	if (!norm) return undefined;

	const lines: string[] = [];
	const minRow = Math.max(sel.rect.y, norm.startRow);
	const maxRow = Math.min(sel.rect.y + sel.rect.height - 1, norm.endRow);

	for (let row = minRow; row <= maxRow; row++) {
		const rawLine = screenLines[row] ?? "";
		const { colStart, colEnd } = getSelectionRowSpan(row, sel.rect, norm);
		if (colEnd <= colStart) {
			lines.push("");
			continue;
		}
		const sliced = sliceByColumn(rawLine, colStart, colEnd - colStart, true);
		lines.push(stripTerminalSequences(sliced).trimEnd());
	}

	// Trim trailing empty lines caused by dragging into blank padding at bottom of a panel
	while (lines.length > 1 && lines.at(-1) === "") {
		lines.pop();
	}
	const text = lines.join("\n");
	return text.length > 0 ? text : undefined;
}

/**
 * Highlights the panel-constrained selection directly onto rendered screen lines
 * using terminal-native reverse video (`\x1b[7m...\x1b[27m`).
 */
export function applyPanelSelectionHighlight(
	screenLines: string[],
	sel: PanelSelectionState,
): void {
	const norm = getNormalizedSelection(sel);
	if (!norm) return;

	const minRow = Math.max(0, Math.max(sel.rect.y, norm.startRow));
	const maxRow = Math.min(screenLines.length - 1, Math.min(sel.rect.y + sel.rect.height - 1, norm.endRow));

	for (let row = minRow; row <= maxRow; row++) {
		const rawLine = screenLines[row];
		if (!rawLine) continue;
		const { colStart, colEnd } = getSelectionRowSpan(row, sel.rect, norm);
		if (colEnd <= colStart) continue;

		const totalW = visibleWidth(rawLine);
		if (colStart >= totalW) continue;

		const before = colStart > 0 ? sliceByColumn(rawLine, 0, colStart, true) : "";
		const middle = stripTerminalSequences(
			sliceByColumn(rawLine, colStart, colEnd - colStart, true),
		).replace(/\r/g, "");
		const after = colEnd < totalW ? sliceByColumn(rawLine, colEnd, totalW - colEnd, true) : "";
		screenLines[row] = `${before}\x1b[0m\x1b[7m${middle}\x1b[0m${after}`;
	}
}
