import { CURSOR_MARKER, truncateToWidth, visibleWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import { normalizeLineEndings } from "./terminal.ts";

/**
 * Terminal-native adaptive ANSI palette.
 *
 * Never forces a black background or hardcoded RGB colors:
 * - Inherits the terminal emulator's default background & foreground (works with any custom
 *   theme in Alacritty, Ghostty, Kitty, WezTerm, iTerm2, Foot, tmux, light/dark, or transparent).
 * - Semantic hues map to standard terminal ANSI slots so every accent follows the user's theme.
 */
const RESET = "\x1b[0m";
const SGR_SEQUENCE_RE = /\x1b\[([0-9;:]*)m/g;
// Strip non-SGR escape sequences (CSI cursor/clear, OSC, APC/DCS/PM, 2-byte ESC) while preserving SGR & Pi cursor marker.
const NON_SGR_ESCAPE_RE =
	/\x1b_pi:c\x07|\x1b\[[0-9;:]*m|\x1b\][\s\S]*?(?:\x07|\x1b\\)|\x1b[PX^_][\s\S]*?(?:\x07|\x1b\\)|\x1b\[[0-?]*[ -/]*[@-~]|\x1b[@-Z\\-_]/g;
const UNSAFE_C0_RE = /[\x00-\x08\x0b-\x1a\x1c-\x1f\x7f]/g;

/**
 * Parameter-aware forced RGB/256 background stripper.
 * Handles standalone (`\x1b[48;2;r;g;bm`, `\x1b[48;5;nm`), colon (`\x1b[48:2:...m`),
 * and compound SGR (`\x1b[1;38;2;255;0;0;48;2;10;20;30m`) while keeping foregrounds intact.
 */
export function stripForcedBg(text: string): string {
	if (!text.includes("\x1b[") || (!text.includes("48;") && !text.includes("48:"))) {
		return text;
	}
	return text.replace(SGR_SEQUENCE_RE, (_full, paramsStr: string) => {
		if (!paramsStr) return "\x1b[m";
		const tokens = paramsStr.split(";");
		const kept: string[] = [];
		for (let i = 0; i < tokens.length; i++) {
			const tok = tokens[i]!;
			if (tok === "48") {
				const mode = tokens[i + 1];
				if (mode === "5") {
					i += 2;
					continue;
				}
				if (mode === "2") {
					i += 4;
					continue;
				}
				continue;
			}
			if (tok.startsWith("48:")) {
				continue;
			}
			kept.push(tok);
		}
		return kept.length > 0 ? `\x1b[${kept.join(";")}m` : "";
	});
}

/**
 * Strips raw CR (`\r`), dangerous C0 controls, and non-SGR escape sequences that could
 * jump the cursor or corrupt box borders in Windows Terminal / ConPTY.
 * Preserves valid ANSI SGR styling and Pi's cursor marker (`\x1b_pi:c\x07`).
 */
const CURSOR_MARKER_SENTINEL = "\uE000PI_CUR\uE001";

export function sanitizeTerminalLine(line: string): string {
	if (!line) return "";
	let out = line;
	const hasCursorMarker = out.includes("\x1b_pi:c\x07");
	if (hasCursorMarker) {
		out = out.replaceAll("\x1b_pi:c\x07", CURSOR_MARKER_SENTINEL);
	}
	if (out.includes("\x1b")) {
		out = out.replace(NON_SGR_ESCAPE_RE, (seq) => {
			if (seq.startsWith("\x1b[") && seq.endsWith("m")) return seq;
			return "";
		});
	}
	if (out.includes("\r")) {
		out = out.replace(/\r/g, "");
	}
	if (UNSAFE_C0_RE.test(out)) {
		UNSAFE_C0_RE.lastIndex = 0;
		out = out.replace(UNSAFE_C0_RE, "");
	}
	if (hasCursorMarker) {
		out = out.replaceAll(CURSOR_MARKER_SENTINEL, "\x1b_pi:c\x07");
	}
	return out;
}

export const PALETTE = {
	// Terminal-native semantic foregrounds (adapt automatically to user's terminal theme)
	border: "\x1b[2m", // dim default fg — crisp on both dark & light themes
	ink: "", // terminal default foreground
	inkSecondary: "", // alias for default foreground
	inkMuted: "\x1b[2m", // terminal-native faint/dim
	accent: "\x1b[33m", // user's theme yellow/amber
	success: "\x1b[32m", // user's theme green
	danger: "\x1b[31m", // user's theme red
	info: "\x1b[36m", // user's theme cyan
	magenta: "\x1b[35m", // user's theme magenta

	bold: "\x1b[1m",
	dim: "\x1b[2m",
	italic: "\x1b[3m",
	underline: "\x1b[4m",
	strike: "\x1b[9m",
	inverse: "\x1b[7m",
	reset: RESET,
} as const;

const INTERNAL_RESET_RE = /\x1b\[0?m/g;

export function paint(text: string, ...codes: string[]): string {
	let prefix = "";
	for (let i = 0; i < codes.length; i++) {
		const c = codes[i];
		if (c) prefix += c;
	}
	return prefix ? `${prefix}${text}${RESET}` : text;
}

/**
 * Paint a full-width selected row with inverse + bold styling, restoring
 * inverse + bold after any embedded ANSI reset (e.g. `\x1b[0m…\x1b[0m`
 * injected by `truncateToWidth`) so the selection bar never breaks mid-row.
 */
export function paintSelectedRow(row: string): string {
	const style = `${PALETTE.inverse}${PALETTE.bold}`;
	return `${style}${row.replace(INTERNAL_RESET_RE, `${RESET}${style}`)}${RESET}`;
}

export function padRight(text: string, width: number, bgCode = ""): string {
	if (width <= 0) return "";
	if (!text) {
		const spaces = " ".repeat(width);
		return bgCode ? `${bgCode}${spaces}${RESET}` : spaces;
	}
	let fitted = text;
	let w = visibleWidth(text);
	if (w > width) {
		fitted = truncateToWidth(text, width, "");
		w = visibleWidth(fitted);
	}
	const spaces = w < width ? " ".repeat(width - w) : "";
	if (!bgCode) return spaces ? `${fitted}${spaces}` : fitted;
	return `${bgCode}${fitted}${bgCode}${spaces}${RESET}`;
}

export function fillRow(
	left: string,
	right: string,
	width: number,
	bgCode = "",
): string {
	if (width <= 0) return "";
	const rightW = right ? visibleWidth(right) : 0;
	if (rightW >= width) {
		return padRight(truncateToWidth(right, width, ""), width, bgCode);
	}
	const maxLeft = Math.max(0, width - rightW - (rightW > 0 ? 1 : 0));
	let clippedLeft = left;
	let leftW = left ? visibleWidth(left) : 0;
	if (leftW > maxLeft) {
		clippedLeft = truncateToWidth(left, maxLeft, maxLeft > 1 ? "…" : "");
		leftW = visibleWidth(clippedLeft);
	}
	const gap = Math.max(0, width - leftW - rightW);
	const gapStr = gap > 0 ? " ".repeat(gap) : "";
	if (!bgCode) {
		return `${clippedLeft}${gapStr}${right}`;
	}
	return `${bgCode}${clippedLeft}${bgCode}${gapStr}${bgCode}${right}${RESET}`;
}

export function wrapPlain(text: string, width: number): string[] {
	if (width <= 0) return [""];
	if (!text) return [""];
	const out: string[] = [];
	for (const rawLine of normalizeLineEndings(text).split("\n")) {
		const safeLine = sanitizeTerminalLine(rawLine);
		if (safeLine.length === 0) {
			out.push("");
			continue;
		}
		const wrapped = wrapTextWithAnsi(safeLine, width);
		for (const w of wrapped) out.push(w);
	}
	return out.length > 0 ? out : [""];
}

export interface BoxFrameOptions {
	title: string;
	/** Optional pre-styled rich header text placed in the top border (overrides plain title styling). */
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

/**
 * Renders a crisp lazygit-style bordered terminal pane with exact width and height,
 * supporting rich sub-tab headlines in the top border and optional metadata in the bottom border.
 */
export function renderBoxPane(opts: BoxFrameOptions): string[] {
	const width = Math.max(4, opts.width);
	const borderFg = opts.borderColor ?? (opts.focused ? PALETTE.accent : PALETTE.border);
	const titleFg = opts.titleColor ?? (opts.focused ? PALETTE.accent : PALETTE.ink);
	const rightFg = opts.focused ? PALETTE.accent : PALETTE.inkMuted;
	const innerW = width - 2;

	const rawTitle = opts.titleRich
		? ` ${opts.titleRich} `
		: opts.title
			? ` ${PALETTE.bold}${titleFg}${opts.title}${RESET} `
			: "";
	const rawRight = opts.rightRich
		? ` ${opts.rightRich} `
		: opts.rightLabel
			? ` ${rightFg}${opts.rightLabel}${RESET} `
			: "";

	const rawTitleW = rawTitle ? visibleWidth(rawTitle) : 0;
	const rawRightW = rawRight ? visibleWidth(rawRight) : 0;

	// Give the title protected space so long right-side labels never erase titles or clip ╮
	const minTitleBudget = rawTitle ? Math.min(rawTitleW, Math.max(6, Math.floor(innerW * 0.55))) : 0;
	const maxRightW = rawTitle
		? Math.max(0, innerW - minTitleBudget - 2)
		: Math.max(0, innerW);
	let rightRendered = "";
	if (rawRight && maxRightW >= 4) {
		rightRendered =
			rawRightW > maxRightW
				? `${truncateToWidth(rawRight, Math.max(1, maxRightW - 1), "…")} `
				: rawRight;
	}
	const rightW = visibleWidth(rightRendered);
	const availTitleW = Math.max(0, innerW - rightW - (rawTitle ? 1 : 0));
	const clippedTitle =
		rawTitle && availTitleW > 0
			? rawTitleW > availTitleW
				? truncateToWidth(rawTitle, availTitleW, availTitleW > 1 ? "…" : "")
				: rawTitle
			: "";
	const titleW = visibleWidth(clippedTitle);
	const dashCount = Math.max(0, innerW - titleW - rightW - (clippedTitle ? 1 : 0));

	const topLine =
		`${borderFg}╭${clippedTitle ? "─" : ""}${RESET}` +
		`${clippedTitle}${RESET}` +
		`${borderFg}${"─".repeat(dashCount)}${RESET}` +
		`${rightRendered}${RESET}` +
		`${borderFg}╮${RESET}`;

	if (opts.collapsed || opts.height <= 1) {
		return [topLine];
	}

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
		let fitted = raw;
		let w = visibleWidth(raw);
		if (w > innerW) {
			fitted = truncateToWidth(raw, innerW, "");
			w = visibleWidth(fitted);
		}
		const pad = w < innerW ? " ".repeat(innerW - w) : "";
		result.push(`${borderFg}│${RESET}${fitted}${RESET}${pad}${borderFg}│${RESET}`);
	}

	let bottomLine: string;
	if (opts.bottomLeft || opts.bottomRight) {
		const bLeftRaw = opts.bottomLeft ? ` ${opts.bottomLeft} ` : "";
		const bRightRaw = opts.bottomRight ? ` ${opts.bottomRight} ` : "";
		const bLeftRawW = bLeftRaw ? visibleWidth(bLeftRaw) : 0;
		const bRightRawW = bRightRaw ? visibleWidth(bRightRaw) : 0;

		const minBLeft = bLeftRaw ? Math.min(bLeftRawW, Math.max(4, Math.floor(innerW * 0.45))) : 0;
		const maxBRight = bLeftRaw ? Math.max(0, innerW - minBLeft - 2) : Math.max(0, innerW);
		let bRight = "";
		if (bRightRaw && maxBRight >= 4) {
			bRight =
				bRightRawW > maxBRight
					? `${truncateToWidth(bRightRaw, Math.max(1, maxBRight - 1), "…")} `
					: bRightRaw;
		}
		const bRightW = visibleWidth(bRight);
		const bLeftMax = Math.max(0, innerW - bRightW - (bLeftRaw ? 1 : 0));
		const bLeft =
			bLeftRaw && bLeftMax > 0
				? bLeftRawW > bLeftMax
					? truncateToWidth(bLeftRaw, bLeftMax, bLeftMax > 1 ? "…" : "")
					: bLeftRaw
				: "";
		const bLeftW = visibleWidth(bLeft);
		const bDash = Math.max(0, innerW - bLeftW - bRightW - (bLeft ? 1 : 0));
		bottomLine =
			`${borderFg}╰${bLeft ? "─" : ""}${RESET}` +
			`${bLeft}${RESET}` +
			`${borderFg}${"─".repeat(bDash)}${RESET}` +
			`${bRight}${RESET}` +
			`${borderFg}╯${RESET}`;
	} else {
		bottomLine = `${borderFg}╰${"─".repeat(innerW)}╯${RESET}`;
	}
	result.push(bottomLine);
	return result;
}

/**
 * Shared single-line input text renderer with terminal-native blinking inverse block cursor.
 * When empty and focused, places the inverse cursor cleanly over the first placeholder character.
 */
export function renderInputText(
	value: string,
	placeholder: string,
	focused: boolean,
	cursorVisible: boolean,
	valueColor: string = PALETTE.ink,
	valueBold = false,
): string {
	if (!focused) {
		return value
			? paint(value, valueColor, valueBold ? PALETTE.bold : "")
			: paint(placeholder, PALETTE.inkMuted);
	}
	if (value) {
		const cur = cursorVisible ? `${PALETTE.inverse} ${PALETTE.reset}` : " ";
		return `${paint(value, valueColor, valueBold ? PALETTE.bold : "")}${CURSOR_MARKER}${cur}`;
	}
	if (!placeholder) {
		return `${CURSOR_MARKER}${cursorVisible ? `${PALETTE.inverse} ${PALETTE.reset}` : " "}`;
	}
	const first = placeholder[0]!;
	const rest = placeholder.slice(1);
	const head = cursorVisible
		? `${PALETTE.inverse}${first}${PALETTE.reset}`
		: paint(first, PALETTE.inkMuted);
	return `${CURSOR_MARKER}${head}${rest ? paint(rest, PALETTE.inkMuted) : ""}`;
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
		const l = padRight(leftLines[i] ?? "", leftWidth);
		const r = padRight(rightLines[i] ?? "", rightWidth);
		out.push(`${l}${spacer}${r}`);
	}
	return out;
}

const STRIP_ALL_SGR_AND_CURSOR_RE = /\x1b_pi:c\x07|\x1b\[[0-9;:]*m/g;

/**
 * Desaturates and dims the entire workspace backdrop behind a floating modal
 * using standard adaptive terminal ANSI (\x1b[2;90m), stripping all colors,
 * bold/inverse highlights, diff backgrounds, and cursor markers so the floating
 * panel pops cleanly with zero background clutter.
 */
export function dimBackdropScreen(screen: string[]): void {
	for (let i = 0; i < screen.length; i++) {
		const raw = screen[i] ?? "";
		if (!raw) continue;
		const plain = raw.replace(STRIP_ALL_SGR_AND_CURSOR_RE, "");
		if (!plain.trim()) {
			screen[i] = plain;
		} else {
			screen[i] = `\x1b[2;90m${plain}${RESET}`;
		}
	}
}

export function formatRelativeAge(ts: number, now = Date.now()): string {
	const diffSec = Math.max(0, Math.floor((now - ts) / 1000));
	if (diffSec < 15) return "now";
	if (diffSec < 60) return `${diffSec}s`;
	const mins = Math.floor(diffSec / 60);
	if (mins < 60) return `${mins}m`;
	const hrs = Math.floor(mins / 60);
	if (hrs < 24) return `${hrs}h`;
	return `${Math.floor(hrs / 24)}d`;
}
