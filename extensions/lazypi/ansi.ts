import { CURSOR_MARKER, truncateToWidth, visibleWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import { normalizeLineEndings } from "./terminal.ts";

const RESET = "\x1b[0m";
const SGR_SEQUENCE_RE = /\x1b\[([0-9;:]*)m/g;
const NON_SGR_ESCAPE_RE =
	/\x1b_pi:c\x07|\x1b\[[0-9;:]*m|\x1b\][\s\S]*?(?:\x07|\x1b\\)|\x1b[PX^_][\s\S]*?(?:\x07|\x1b\\)|\x1b\[[0-?]*[ -/]*[@-~]|\x1b[@-Z\\-_]/g;
const SAFE_OSC8_RE = /^\x1b\]8;;(?:(?:https?:\/\/|file:\/\/|mailto:)[^\x00-\x1f\x7f]{1,2048})?(?:\x07|\x1b\\)$/i;
const FIRST_OSC8_URL_RE = /\x1b\]8;[^;]*;((?:https?:\/\/|file:\/\/|mailto:)[^\x00-\x1f\x7f]{1,2048})(?:\x07|\x1b\\)/i;
const UNSAFE_C0_RE = /[\x00-\x08\x0b-\x1a\x1c-\x1f\x7f]/g;
const INTERNAL_RESET_RE = /\x1b\[0?m/g;
const STRIP_ALL_SGR_AND_CURSOR_RE = /\x1b_pi:c\x07|\x1b\[[0-9;:]*m/g;
const CURSOR_MARKER_SENTINEL = "\uE000PI_CUR\uE001";

const HAS_BG_SGR_RE = /\x1b\[(?:[0-9;:]*;)?(?:4[0-8]|10[0-7])(?:[;:m])/;

export function stripForcedBg(text: string): string {
	if (!text.includes("\x1b[") || !HAS_BG_SGR_RE.test(text)) return text;
	return text.replace(SGR_SEQUENCE_RE, (_full, paramsStr: string) => {
		if (!paramsStr) return "\x1b[m";
		const tokens = paramsStr.split(";");
		const kept: string[] = [];
		for (let i = 0; i < tokens.length; i++) {
			const tok = tokens[i]!;
			if (tok === "38" || tok === "58") {
				const mode = tokens[i + 1];
				const span = mode === "5" ? 3 : mode === "2" ? 5 : 1;
				for (let k = 0; k < span && i + k < tokens.length; k++) kept.push(tokens[i + k]!);
				i += span - 1;
				continue;
			}
			if (tok === "48") {
				const mode = tokens[i + 1];
				if (mode === "5") i += 2;
				else if (mode === "2") i += 4;
				continue;
			}
			if (tok.startsWith("48:")) continue;
			const n = Number(tok);
			if (Number.isInteger(n) && ((n >= 40 && n <= 47) || (n >= 100 && n <= 107))) continue;
			kept.push(tok);
		}
		return kept.length > 0 ? `\x1b[${kept.join(";")}m` : "";
	});
}

export function sanitizeTerminalLine(line: string): string {
	if (!line) return "";
	let out = line;
	const hasCursorMarker = out.includes("\x1b_pi:c\x07");
	if (hasCursorMarker) out = out.replaceAll("\x1b_pi:c\x07", CURSOR_MARKER_SENTINEL);
	if (out.includes("\x1b")) {
		out = out.replace(NON_SGR_ESCAPE_RE, (seq) => {
			if (seq.startsWith("\x1b[") && seq.endsWith("m")) return seq;
			if (SAFE_OSC8_RE.test(seq)) return seq.endsWith("\x07") ? `${seq.slice(0, -1)}\x1b\\` : seq;
			return "";
		});
	}
	if (out.includes("\r")) out = out.replace(/\r/g, "");
	if (UNSAFE_C0_RE.test(out)) {
		UNSAFE_C0_RE.lastIndex = 0;
		out = out.replace(UNSAFE_C0_RE, "");
	}
	return hasCursorMarker ? out.replaceAll(CURSOR_MARKER_SENTINEL, "\x1b_pi:c\x07") : out;
}

export function extractFirstOsc8Link(line: string): string | undefined {
	if (!line || !line.includes("\x1b]8;")) return undefined;
	return FIRST_OSC8_URL_RE.exec(line)?.[1];
}

export const PALETTE = {
	border: "\x1b[2m", ink: "", inkSecondary: "", inkMuted: "\x1b[2m",
	focus: "\x1b[32m", accent: "\x1b[33m", success: "\x1b[32m", danger: "\x1b[31m", info: "\x1b[36m", magenta: "\x1b[35m",
	bold: "\x1b[1m", dim: "\x1b[2m", italic: "\x1b[3m", underline: "\x1b[4m", strike: "\x1b[9m", inverse: "\x1b[7m",
	reset: RESET,
} as const;

export function paint(text: string, ...codes: string[]): string {
	let prefix = "";
	for (let i = 0; i < codes.length; i++) if (codes[i]) prefix += codes[i];
	return prefix ? `${prefix}${text}${RESET}` : text;
}

export function paintSelectedRow(row: string): string {
	const style = PALETTE.inverse;
	return `${style}${row.replace(INTERNAL_RESET_RE, `${RESET}${style}`)}${RESET}`;
}

export function paintInactiveSelectedRow(row: string): string {
	const style = `${PALETTE.dim}${PALETTE.inverse}`;
	return `${style}${row.replace(INTERNAL_RESET_RE, `${RESET}${style}`)}${RESET}`;
}

export function padRight(text: string, width: number, bgCode = ""): string {
	if (width <= 0) return "";
	if (!text) {
		const spaces = " ".repeat(width);
		return bgCode ? `${bgCode}${spaces}${RESET}` : spaces;
	}
	const w0 = visibleWidth(text);
	const fitted = w0 > width ? truncateToWidth(text, width, "") : text;
	const w = w0 > width ? visibleWidth(fitted) : w0;
	const spaces = w < width ? " ".repeat(width - w) : "";
	return bgCode ? `${bgCode}${fitted}${bgCode}${spaces}${RESET}` : spaces ? `${fitted}${spaces}` : fitted;
}

export function fillRow(left: string, right: string, width: number, bgCode = ""): string {
	if (width <= 0) return "";
	const rightW = right ? visibleWidth(right) : 0;
	if (rightW >= width) return padRight(truncateToWidth(right, width, ""), width, bgCode);
	const maxLeft = Math.max(0, width - rightW - (rightW > 0 ? 1 : 0));
	const leftW0 = left ? visibleWidth(left) : 0;
	const clippedLeft = leftW0 > maxLeft ? truncateToWidth(left, maxLeft, maxLeft > 1 ? "…" : "") : left;
	const leftW = leftW0 > maxLeft ? visibleWidth(clippedLeft) : leftW0;
	const gapStr = " ".repeat(Math.max(0, width - leftW - rightW));
	return bgCode ? `${bgCode}${clippedLeft}${bgCode}${gapStr}${bgCode}${right}${RESET}` : `${clippedLeft}${gapStr}${right}`;
}

export function wrapPlain(text: string, width: number): string[] {
	if (width <= 0 || !text) return [""];
	const out: string[] = [];
	for (const rawLine of normalizeLineEndings(text).split("\n")) {
		const safeLine = sanitizeTerminalLine(rawLine);
		if (!safeLine) out.push("");
		else if (visibleWidth(safeLine) <= width) out.push(safeLine);
		else out.push(...wrapTextWithAnsi(safeLine, width));
	}
	return out.length > 0 ? out : [""];
}

export interface BoxFrameOptions {
	title: string;
	titleRich?: string;
	rightLabel?: string;
	rightRich?: string;
	bottomLeft?: string;
	bottomRight?: string;
	width: number;
	height: number;
	focused: boolean;
	collapsed?: boolean;
	borderColor?: string;
	titleColor?: string;
	lines: string[];
}

function formatBoxBorder(
	leftRaw: string,
	rightRaw: string,
	innerW: number,
	leftFrac: number,
	minLeftFloor: number,
	borderFg: string,
	openCorner: string,
	closeCorner: string,
): string {
	const leftRawW = leftRaw ? visibleWidth(leftRaw) : 0;
	const rightRawW = rightRaw ? visibleWidth(rightRaw) : 0;
	const minLeft = leftRaw ? Math.min(leftRawW, Math.max(minLeftFloor, Math.floor(innerW * leftFrac))) : 0;
	const maxRight = leftRaw ? Math.max(0, innerW - minLeft - 2) : Math.max(0, innerW);
	const rightRendered =
		rightRaw && maxRight >= 4
			? rightRawW > maxRight ? `${truncateToWidth(rightRaw, Math.max(1, maxRight - 1), "…")} ` : rightRaw
			: "";
	const rightW = visibleWidth(rightRendered);
	const availLeft = Math.max(0, innerW - rightW - (leftRaw ? 1 : 0));
	const clippedLeft =
		leftRaw && availLeft > 0
			? leftRawW > availLeft ? truncateToWidth(leftRaw, availLeft, availLeft > 1 ? "…" : "") : leftRaw
			: "";
	const dashCount = Math.max(0, innerW - visibleWidth(clippedLeft) - rightW - (clippedLeft ? 1 : 0));
	return `${borderFg}${openCorner}${clippedLeft ? "─" : ""}${RESET}${clippedLeft}${RESET}${borderFg}${"─".repeat(dashCount)}${RESET}${rightRendered}${RESET}${borderFg}${closeCorner}${RESET}`;
}

export function renderBoxPane(opts: BoxFrameOptions): string[] {
	const width = Math.max(4, opts.width);
	const borderFg = opts.borderColor ?? (opts.focused ? PALETTE.focus : PALETTE.border);
	const titleFg = opts.titleColor ?? (opts.focused ? PALETTE.focus : PALETTE.inkMuted);
	const rightFg = PALETTE.inkMuted;
	const innerW = width - 2;
	const titleWeight = opts.focused ? PALETTE.bold : "";
	const rawTitle = opts.titleRich ? ` ${opts.titleRich} ` : opts.title ? ` ${titleWeight}${titleFg}${opts.title}${RESET} ` : "";
	const rawRight = opts.rightRich ? ` ${opts.rightRich} ` : opts.rightLabel ? ` ${rightFg}${opts.rightLabel}${RESET} ` : "";
	const topLine = formatBoxBorder(rawTitle, rawRight, innerW, 0.55, 6, borderFg, "╭", "╮");
	if (opts.collapsed || opts.height <= 1) return [topLine];

	const result: string[] = [topLine];
	const bodyHeight = Math.max(0, opts.height - 2);
	const blankRow = `${borderFg}│${RESET}${" ".repeat(innerW)}${borderFg}│${RESET}`;
	for (let i = 0; i < bodyHeight; i++) {
		const rawLine = opts.lines[i];
		if (!rawLine) {
			result.push(blankRow);
			continue;
		}
		const raw = rawLine.includes("\r") ? sanitizeTerminalLine(rawLine) : rawLine;
		const w0 = visibleWidth(raw);
		const fitted = w0 > innerW ? truncateToWidth(raw, innerW, "") : raw;
		const w = w0 > innerW ? visibleWidth(fitted) : w0;
		result.push(`${borderFg}│${RESET}${fitted}${RESET}${w < innerW ? " ".repeat(innerW - w) : ""}${borderFg}│${RESET}`);
	}

	result.push(
		opts.bottomLeft || opts.bottomRight
			? formatBoxBorder(opts.bottomLeft ? ` ${opts.bottomLeft} ` : "", opts.bottomRight ? ` ${opts.bottomRight} ` : "", innerW, 0.45, 4, borderFg, "╰", "╯")
			: `${borderFg}╰${"─".repeat(innerW)}╯${RESET}`,
	);
	return result;
}

export function renderInputText(
	value: string,
	placeholder: string,
	focused: boolean,
	cursorVisible: boolean,
	valueColor: string = PALETTE.ink,
	valueBold = false,
): string {
	if (!focused) return value ? paint(value, valueColor, valueBold ? PALETTE.bold : "") : paint(placeholder, PALETTE.inkMuted);
	const cur = cursorVisible ? `${PALETTE.inverse} ${PALETTE.reset}` : " ";
	if (value) return `${paint(value, valueColor, valueBold ? PALETTE.bold : "")}${CURSOR_MARKER}${cur}`;
	if (!placeholder) return `${CURSOR_MARKER}${cur}`;
	const head = cursorVisible ? `${PALETTE.inverse}${placeholder[0]!}${PALETTE.reset}` : paint(placeholder[0]!, PALETTE.inkMuted);
	return `${CURSOR_MARKER}${head}${placeholder.length > 1 ? paint(placeholder.slice(1), PALETTE.inkMuted) : ""}`;
}

export function joinColumns(
	leftLines: string[],
	rightLines: string[],
	leftWidth: number,
	rightWidth: number,
	gap = 1,
	gapBg = "",
): string[] {
	const height = Math.max(leftLines.length, rightLines.length);
	const spacer = gapBg ? `${gapBg}${" ".repeat(gap)}${RESET}` : " ".repeat(gap);
	const out: string[] = [];
	for (let i = 0; i < height; i++) {
		out.push(`${padRight(leftLines[i] ?? "", leftWidth)}${spacer}${padRight(rightLines[i] ?? "", rightWidth)}`);
	}
	return out;
}

export function dimBackdropScreen(screen: string[], _width?: number, _height?: number): string[] {
	for (let i = 0; i < screen.length; i++) {
		const raw = screen[i] ?? "";
		if (!raw) continue;
		const plain = raw.replace(STRIP_ALL_SGR_AND_CURSOR_RE, "");
		screen[i] = plain.trim() ? `\x1b[2m${plain}${RESET}` : plain;
	}
	return screen;
}

export function formatRelativeAge(ts: number, now = Date.now()): string {
	const diffSec = Math.max(0, Math.floor((now - ts) / 1000));
	if (diffSec < 15) return "now";
	if (diffSec < 60) return `${diffSec}s`;
	const mins = Math.floor(diffSec / 60);
	if (mins < 60) return `${mins}m`;
	const hrs = Math.floor(mins / 60);
	return hrs < 24 ? `${hrs}h` : `${Math.floor(hrs / 24)}d`;
}
