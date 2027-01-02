import { spawn } from "node:child_process";
import { basename } from "node:path";
import { fileURLToPath } from "node:url";

export interface LazyPiGlyphs {
	waveOn: string; waveOff: string; star: string; fork: string; returnKey: string; promptChevron: string;
	modelOff: string; pencil: string; check: string; cross: string; diamond: string; play: string;
	caretRight: string; caretDown: string; arrowRight: string; leftBarThin: string; barTiny: string;
	heavyRule: string; dashRule: string;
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

export function isWSL(env: NodeJS.ProcessEnv = process.env): boolean { return Boolean(env.WSL_DISTRO_NAME || env.WSL_INTEROP); }

export function isWindowsTerminal(env: NodeJS.ProcessEnv = process.env): boolean {
	const override = env.LAZYPI_WT_COMPAT?.trim().toLowerCase();
	if (override === "1" || override === "true" || override === "yes") return true;
	if (override === "0" || override === "false" || override === "no") return false;
	const glyphOverride = env.LAZYPI_GLYPHS?.trim().toLowerCase();
	if (glyphOverride === "wt" || glyphOverride === "ascii") return true;
	if (glyphOverride === "unicode") return false;
	if (env.SSH_CONNECTION || env.SSH_CLIENT || env.SSH_TTY) return false;
	const knownTerminal = env.KITTY_WINDOW_ID || env.ALACRITTY_WINDOW_ID || env.ALACRITTY_SOCKET || env.ALACRITTY_LOG || env.WEZTERM_EXECUTABLE || env.GHOSTTY_RESOURCES_DIR || env.ITERM_SESSION_ID;
	if (knownTerminal) return false;
	return Boolean(env.WT_SESSION || env.WT_PROFILE_ID);
}

export function getGlyphs(env: NodeJS.ProcessEnv = process.env): Readonly<LazyPiGlyphs> {
	const glyphOverride = env.LAZYPI_GLYPHS?.trim().toLowerCase();
	if (glyphOverride === "ascii") return ASCII_GLYPHS;
	if (glyphOverride === "unicode") return UNICODE_GLYPHS;
	if (glyphOverride === "wt") return WT_SAFE_GLYPHS;
	return isWindowsTerminal(env) ? WT_SAFE_GLYPHS : UNICODE_GLYPHS;
}

export function stripUtf8Bom(text: string): string { return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text; }

export function normalizeLineEndings(text: string): string { return text.includes("\r") ? text.replace(/\r\n?/g, "\n") : text; }

export function normalizeWslPath(filePath: string, platform: NodeJS.Platform = process.platform): string {
	if (!filePath || platform === "win32") return filePath;
	const uncMatch = filePath.match(/^(?:\\\\|\/\/)wsl(?:\.localhost|\$)[\\/][^\\/]+([\\/].*)?$/i);
	if (uncMatch) { const rest = (uncMatch[1] ?? "/").replace(/\\/g, "/"); return rest.startsWith("/") ? rest : `/${rest}`; }
	const driveMatch = filePath.match(/^([A-Za-z]):([\\/].*)$/);
	if (driveMatch) { const drive = driveMatch[1]!.toLowerCase(); const rest = driveMatch[2]!.replace(/\\/g, "/"); return `/mnt/${drive}${rest}`; }
	return filePath;
}

export interface OpenExternalUrlResult {
	ok: boolean;
	label: string;
	target?: string;
}

function spawnDetached(cmd: string, args: string[], onError?: () => void): void {
	try {
		const child = spawn(cmd, args, { stdio: "ignore", detached: true, windowsHide: true });
		child.on("error", () => onError?.());
		child.unref();
	} catch {
		onError?.();
	}
}

export function openExternalUrl(rawUrl: string): OpenExternalUrlResult {
	let parsed: URL;
	try {
		parsed = new URL(rawUrl.trim());
	} catch {
		return { ok: false, label: rawUrl };
	}
	if (!/^(?:https?|mailto|file):$/i.test(parsed.protocol)) return { ok: false, label: rawUrl };

	const launchPlatform = (target: string) => {
		if (process.platform === "darwin") spawnDetached("open", [target]);
		else if (process.platform === "win32") spawnDetached("cmd", ["/c", "start", "", target]);
		else spawnDetached("xdg-open", [target]);
	};

	if (parsed.protocol === "file:") {
		let filePath: string;
		try {
			filePath = fileURLToPath(new URL(`${parsed.origin}${parsed.pathname}`));
		} catch {
			return { ok: false, label: rawUrl };
		}
		const lineMatch = /^#L(\d+)/i.exec(parsed.hash);
		const lineNum = lineMatch ? Number(lineMatch[1]) : undefined;
		const label = `${basename(filePath) || filePath}${lineNum ? `:${lineNum}` : ""}`;
		const editor = (process.env.VISUAL || process.env.EDITOR || "").toLowerCase();
		if (process.platform !== "win32" && lineNum && editor.includes("emacs")) {
			const child = spawn("emacsclient", ["-n", `+${lineNum}`, filePath], { stdio: "ignore", detached: true, windowsHide: true });
			let fellBack = false;
			const fallback = () => { if (!fellBack) { fellBack = true; launchPlatform(filePath); } };
			child.on("error", fallback);
			child.on("exit", (code) => { if (code && code !== 0) fallback(); });
			child.unref();
		} else {
			launchPlatform(filePath);
		}
		return { ok: true, label, target: filePath };
	}

	const label = parsed.protocol === "mailto:" ? parsed.pathname : parsed.hostname || rawUrl;
	launchPlatform(parsed.href);
	return { ok: true, label, target: parsed.href };
}