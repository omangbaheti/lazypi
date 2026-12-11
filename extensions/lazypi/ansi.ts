import { truncateToWidth, visibleWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";

/**
 * Terminal-native adaptive ANSI palette.
 *
 * Never forces a black background or hardcoded RGB colors:
 * - Inherits the terminal emulator's default background & foreground (works with any custom
 *   theme in Alacritty, Ghostty, Kitty, WezTerm, iTerm2, Foot, tmux, light/dark, or transparent).
 * - Semantic hues map to standard terminal ANSI slots so every accent follows the user's theme.
 */
const RESET = "\x1b[0m";

export const PALETTE = {
	// Always inherit terminal default background (no forced black slabs)
	groundBg: "",
	surfaceBg: "",
	elevatedBg: "",
	selectedBg: "",
	successBg: "",
	dangerBg: "",
	infoBg: "",
	accentBg: "\x1b[7m", // terminal-native reverse video for active keycaps/pills

	// Terminal-native semantic foregrounds (adapt automatically to user's terminal theme)
	border: "\x1b[2m", // dim default fg — crisp on both dark & light themes
	borderSubtle: "\x1b[2m",
	ink: "", // terminal default foreground
	inkSecondary: "", // terminal default foreground for effortless contrast
	inkMuted: "\x1b[2m", // terminal-native faint/dim
	accent: "\x1b[33m", // user's theme yellow/amber
	accentInk: "", // reverse-video paired with accentBg
	success: "\x1b[32m", // user's theme green
	danger: "\x1b[31m", // user's theme red
	info: "\x1b[36m", // user's theme cyan

	bold: "\x1b[1m",
	dim: "\x1b[2m",
	italic: "\x1b[3m",
	underline: "\x1b[4m",
	strike: "\x1b[9m",
	inverse: "\x1b[7m",
	reset: RESET,
} as const;

export function paint(text: string, ...codes: string[]): string {
	let prefix = "";
	for (let i = 0; i < codes.length; i++) {
		const c = codes[i];
		if (c) prefix += c;
	}
	return prefix ? `${prefix}${text}${RESET}` : text;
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
	for (const rawLine of text.split("\n")) {
		if (rawLine.length === 0) {
			out.push("");
			continue;
		}
		const wrapped = wrapTextWithAnsi(rawLine, width);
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

	const rightRendered = opts.rightRich
		? ` ${opts.rightRich} `
		: opts.rightLabel
			? ` ${rightFg}${opts.rightLabel}${RESET} `
			: "";
	const rightW = visibleWidth(rightRendered);
	const availTitleW = Math.max(0, innerW - rightW - 2);

	const rawTitle = opts.titleRich
		? ` ${opts.titleRich} `
		: opts.title
			? ` ${PALETTE.bold}${titleFg}${opts.title}${RESET} `
			: "";
	const clippedTitle = rawTitle ? truncateToWidth(rawTitle, availTitleW, availTitleW > 1 ? "…" : "") : "";
	const titleW = visibleWidth(clippedTitle);
	const dashCount = Math.max(0, innerW - titleW - rightW - (clippedTitle ? 1 : 0));

	const topLine =
		`${borderFg}╭${clippedTitle ? "─" : ""}${RESET}` +
		`${clippedTitle}${RESET}` +
		`${borderFg}${"─".repeat(dashCount)}${RESET}` +
		rightRendered +
		`${borderFg}╮${RESET}`;

	if (opts.collapsed || opts.height <= 1) {
		return [truncateToWidth(topLine, width, "")];
	}

	const result: string[] = [topLine];
	const bodyHeight = Math.max(0, opts.height - 2);
	const blankRow = `${borderFg}│${RESET}${" ".repeat(innerW)}${borderFg}│${RESET}`;
	for (let i = 0; i < bodyHeight; i++) {
		const raw = opts.lines[i];
		if (!raw) {
			result.push(blankRow);
			continue;
		}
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
		const bRight = opts.bottomRight ? ` ${opts.bottomRight} ` : "";
		const bRightW = visibleWidth(bRight);
		const bLeftMax = Math.max(0, innerW - bRightW - 2);
		const bLeftRaw = opts.bottomLeft ? ` ${opts.bottomLeft} ` : "";
		const bLeft = bLeftRaw ? truncateToWidth(bLeftRaw, bLeftMax, bLeftMax > 1 ? "…" : "") : "";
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
	result.push(truncateToWidth(bottomLine, width, ""));
	return result;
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
