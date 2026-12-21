/**
 * Terminal capability detection, crisp cross-terminal glyphs, and WSL path helpers.
 *
 * Keeps Kitty, Alacritty, Ghostty, WezTerm, and iTerm2 rendering 100% byte-identical
 * to LazyPi's default Unicode theme while substituting DirectWrite-native 1-column
 * glyphs in Windows Terminal (avoiding blurry/pixelated Segoe UI Symbol or Emoji
 * fallbacks such as ▰/▱, ⑂, ★, ◐, ✎, ✗, ▶, ⏎).
 */

export interface LazyPiGlyphs {
	waveOn: string;
	waveOff: string;
	star: string;
	fork: string;
	returnKey: string;
	promptChevron: string;
	modelOff: string;
	pencil: string;
	check: string;
	cross: string;
	diamond: string;
	play: string;
	caretRight: string;
	caretDown: string;
	arrowRight: string;
	leftBarThin: string;
	barTiny: string;
	heavyRule: string;
	dashRule: string;
}

export const UNICODE_GLYPHS: Readonly<LazyPiGlyphs> = {
	waveOn: "▰",
	waveOff: "▱",
	star: "★",
	fork: "⑂",
	returnKey: "⏎",
	promptChevron: "❯",
	modelOff: "◐",
	pencil: "✎",
	check: "✓",
	cross: "✗",
	diamond: "◆",
	play: "▶",
	caretRight: "▸",
	caretDown: "▾",
	arrowRight: "→",
	leftBarThin: "▎",
	barTiny: "▏",
	heavyRule: "━",
	dashRule: "┄",
};

/**
 * Verified 100% native across Cascadia Mono/Code, JetBrainsMono Nerd Font,
 * Consolas, and Courier New (zero Segoe UI Symbol / Emoji fallback in Windows Terminal).
 */
export const WT_SAFE_GLYPHS: Readonly<LazyPiGlyphs> = {
	waveOn: "■",
	waveOff: "▫",
	star: "*",
	fork: "○",
	returnKey: "Enter",
	promptChevron: "›",
	modelOff: "▪",
	pencil: "~",
	check: "+",
	cross: "×",
	diamond: "•",
	play: "›",
	caretRight: "›",
	caretDown: "v",
	arrowRight: "→",
	leftBarThin: "│",
	barTiny: "│",
	heavyRule: "─",
	dashRule: "─",
};

export const ASCII_GLYPHS: Readonly<LazyPiGlyphs> = {
	waveOn: "#",
	waveOff: "-",
	star: "*",
	fork: "Y",
	returnKey: "Enter",
	promptChevron: ">",
	modelOff: "~",
	pencil: "*",
	check: "+",
	cross: "x",
	diamond: "*",
	play: ">",
	caretRight: ">",
	caretDown: "v",
	arrowRight: "->",
	leftBarThin: "|",
	barTiny: "|",
	heavyRule: "-",
	dashRule: "-",
};

export function isWSL(env: NodeJS.ProcessEnv = process.env): boolean {
	return Boolean(env.WSL_DISTRO_NAME || env.WSL_INTEROP);
}

/**
 * Detects Windows Terminal (including WSL sessions launched from Windows Terminal where
 * WT_SESSION / WT_PROFILE_ID are forwarded via WSLENV). Never activates inside Kitty,
 * Alacritty, Ghostty, WezTerm, iTerm2, or remote SSH sessions unless explicitly forced.
 */
export function isWindowsTerminal(env: NodeJS.ProcessEnv = process.env): boolean {
	const override = env.LAZYPI_WT_COMPAT?.trim().toLowerCase();
	if (override === "1" || override === "true" || override === "yes") return true;
	if (override === "0" || override === "false" || override === "no") return false;

	const glyphOverride = env.LAZYPI_GLYPHS?.trim().toLowerCase();
	if (glyphOverride === "wt" || glyphOverride === "ascii") return true;
	if (glyphOverride === "unicode") return false;

	if (env.SSH_CONNECTION || env.SSH_CLIENT || env.SSH_TTY) return false;
	if (
		env.KITTY_WINDOW_ID ||
		env.ALACRITTY_WINDOW_ID ||
		env.ALACRITTY_SOCKET ||
		env.ALACRITTY_LOG ||
		env.WEZTERM_EXECUTABLE ||
		env.GHOSTTY_RESOURCES_DIR ||
		env.ITERM_SESSION_ID
	) {
		return false;
	}
	return Boolean(env.WT_SESSION || env.WT_PROFILE_ID);
}

export function getGlyphs(env: NodeJS.ProcessEnv = process.env): Readonly<LazyPiGlyphs> {
	const glyphOverride = env.LAZYPI_GLYPHS?.trim().toLowerCase();
	if (glyphOverride === "ascii") return ASCII_GLYPHS;
	if (glyphOverride === "unicode") return UNICODE_GLYPHS;
	if (glyphOverride === "wt") return WT_SAFE_GLYPHS;
	return isWindowsTerminal(env) ? WT_SAFE_GLYPHS : UNICODE_GLYPHS;
}

export function stripUtf8Bom(text: string): string {
	return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
}

export function normalizeLineEndings(text: string): string {
	return text.includes("\r") ? text.replace(/\r\n?/g, "\n") : text;
}

/**
 * Normalizes Windows drive paths (e.g. `C:\Users\foo`) and WSL UNC paths
 * (`\\wsl.localhost\NixOS\home\foo` or `\\wsl$\NixOS\home\foo`) into POSIX WSL paths
 * when running on Linux/WSL. Leaves native POSIX paths untouched.
 */
export function normalizeWslPath(filePath: string, platform: NodeJS.Platform = process.platform): string {
	if (!filePath || platform === "win32") return filePath;

	const uncMatch = filePath.match(/^(?:\\\\|\/\/)wsl(?:\.localhost|\$)[\\/][^\\/]+([\\/].*)?$/i);
	if (uncMatch) {
		const rest = (uncMatch[1] ?? "/").replace(/\\/g, "/");
		return rest.startsWith("/") ? rest : `/${rest}`;
	}

	const driveMatch = filePath.match(/^([A-Za-z]):([\\/].*)$/);
	if (driveMatch) {
		const drive = driveMatch[1]!.toLowerCase();
		const rest = driveMatch[2]!.replace(/\\/g, "/");
		return `/mnt/${drive}${rest}`;
	}

	return filePath;
}
