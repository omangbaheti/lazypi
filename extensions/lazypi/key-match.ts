import { matchesKey } from "@earendil-works/pi-tui";
import type { CheckpointFilter, ExtensionsTab, OutputTab } from "./types.ts";

export const CHECKPOINT_FILTERS: readonly CheckpointFilter[] = ["all", "code", "pinned", "forks"];
export const EXTENSIONS_TABS: readonly ExtensionsTab[] = ["skills", "plugins", "mcp"];
export const OUTPUT_TABS: readonly OutputTab[] = ["transcript", "diff", "tools", "thinking", "context", "raw"];

const RE_SHIFT_J_CHARS = /^J+$/;
const RE_SHIFT_K_CHARS = /^K+$/;
const RE_LOWER_J_CHARS = /^j+$/;
const RE_LOWER_K_CHARS = /^k+$/;
const RE_KITTY_SHIFT_J = /^\x1b\[(?:74|106(?::74)?);2(?::[12])?u$/;
const RE_KITTY_SHIFT_K = /^\x1b\[(?:75|107(?::75)?);2(?::[12])?u$/;
const RE_SHRINK_CHARS = /^\{+$/;
const RE_GROW_CHARS = /^\}+$/;
const RE_KITTY_SHIFT_LBRACKET = /^\x1b\[91(?::\d+)?;2(?::[12])?u$/;
const RE_KITTY_SHIFT_RBRACKET = /^\x1b\[93(?::\d+)?;2(?::[12])?u$/;

export interface VerticalScrollCounts {
	shiftJCount: number;
	shiftKCount: number;
	lowerJCount: number;
	lowerKCount: number;
}

/**
 * Extracts single-line (`j`/`k`/arrows) and full-page (`Shift+J`/`Shift+K`) scroll repeat
 * counts across legacy UTF-8, Kitty CSI-u (Alacritty/Ghostty/Kitty), and modifyOtherKeys.
 * Checks Shift+J/K before lowercase j/k because Kitty `\x1b[106;2u` decodes printable as `"j"`.
 */
export function getVerticalScrollCounts(
	data: string,
	ch: string | undefined,
): VerticalScrollCounts {
	const shiftJCount =
		ch !== undefined && RE_SHIFT_J_CHARS.test(ch)
			? ch.length
			: matchesKey(data, "shift+j") || RE_KITTY_SHIFT_J.test(data)
				? 1
				: 0;
	const shiftKCount =
		ch !== undefined && RE_SHIFT_K_CHARS.test(ch)
			? ch.length
			: matchesKey(data, "shift+k") || RE_KITTY_SHIFT_K.test(data)
				? 1
				: 0;
	const lowerJCount =
		shiftJCount === 0
			? ch !== undefined && RE_LOWER_J_CHARS.test(ch)
				? ch.length
				: matchesKey(data, "down")
					? 1
					: 0
			: 0;
	const lowerKCount =
		shiftKCount === 0
			? ch !== undefined && RE_LOWER_K_CHARS.test(ch)
				? ch.length
				: matchesKey(data, "up")
					? 1
					: 0
			: 0;
	return { shiftJCount, shiftKCount, lowerJCount, lowerKCount };
}

export function isResizeShrinkKey(data: string, ch: string | undefined): boolean {
	return (
		(ch !== undefined && RE_SHRINK_CHARS.test(ch)) ||
		matchesKey(data, "shift+[") ||
		RE_KITTY_SHIFT_LBRACKET.test(data) ||
		data === "\x1b[27;2;91~"
	);
}

export function isResizeGrowKey(data: string, ch: string | undefined): boolean {
	return (
		(ch !== undefined && RE_GROW_CHARS.test(ch)) ||
		matchesKey(data, "shift+]") ||
		RE_KITTY_SHIFT_RBRACKET.test(data) ||
		data === "\x1b[27;2;93~"
	);
}

export function getResizeRepeats(ch: string | undefined, shrink: boolean): number {
	if (!ch) return 1;
	const re = shrink ? RE_SHRINK_CHARS : RE_GROW_CHARS;
	return re.test(ch) ? ch.length : 1;
}

export function cycleItem<T>(items: readonly T[], current: T, delta: -1 | 1): T {
	const idx = items.indexOf(current);
	const safeIdx = idx < 0 ? 0 : idx;
	return items[(safeIdx + delta + items.length) % items.length]!;
}
