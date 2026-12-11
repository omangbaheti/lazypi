import { highlightCode, type Theme } from "@earendil-works/pi-coding-agent";
import { Markdown, type MarkdownTheme } from "@earendil-works/pi-tui";
import { PALETTE, paint } from "./ansi.ts";

// Strip only forced RGB/256 background sequences so custom terminal backgrounds stay intact
const FORCED_BG_RE = /\x1b\[48;(?:2;\d+;\d+;\d+|5;\d+)m/g;

function stripForcedBg(text: string): string {
	return text.replace(FORCED_BG_RE, "");
}

function buildFallbackMarkdownTheme(): MarkdownTheme {
	return {
		heading: (t) => paint(t, PALETTE.accent, PALETTE.bold),
		link: (t) => paint(t, PALETTE.info, PALETTE.underline),
		linkUrl: (t) => paint(t, PALETTE.inkMuted),
		code: (t) => paint(t, "\x1b[35m"), // terminal magenta for inline code (matches Pi/open-tui)
		codeBlock: (t) => paint(t, PALETTE.ink),
		codeBlockBorder: (t) => paint(t, PALETTE.inkMuted),
		quote: (t) => paint(t, PALETTE.inkMuted, PALETTE.italic),
		quoteBorder: (t) => paint(t, PALETTE.info),
		hr: (t) => paint(t, PALETTE.border),
		listBullet: (t) => paint(t, PALETTE.info, PALETTE.bold),
		bold: (t) => paint(t, PALETTE.bold),
		italic: (t) => paint(t, PALETTE.italic),
		strikethrough: (t) => paint(t, PALETTE.strike),
		underline: (t) => paint(t, PALETTE.underline),
		highlightCode: (code, lang) => {
			try {
				return highlightCode(code, lang).map(stripForcedBg);
			} catch {
				return code.split("\n").map((l) => paint(l, PALETTE.info));
			}
		},
	};
}

export function buildPiMarkdownTheme(theme?: Theme): MarkdownTheme {
	if (!theme) return buildFallbackMarkdownTheme();

	const safeFg = (token: Parameters<Theme["fg"]>[0], text: string): string => {
		try {
			return stripForcedBg(theme.fg(token, text));
		} catch {
			return text;
		}
	};

	return {
		heading: (t) => safeFg("mdHeading", t),
		link: (t) => safeFg("mdLink", t),
		linkUrl: (t) => safeFg("mdLinkUrl", t),
		code: (t) => safeFg("mdCode", t),
		codeBlock: (t) => safeFg("mdCodeBlock", t),
		codeBlockBorder: (t) => safeFg("mdCodeBlockBorder", t),
		quote: (t) => safeFg("mdQuote", t),
		quoteBorder: (t) => safeFg("mdQuoteBorder", t),
		hr: (t) => safeFg("mdHr", t),
		listBullet: (t) => safeFg("mdListBullet", t),
		bold: (t) => theme.bold(t),
		italic: (t) => theme.italic(t),
		strikethrough: (t) => theme.strikethrough(t),
		underline: (t) => theme.underline(t),
		highlightCode: (code, lang) => {
			try {
				return highlightCode(code, lang).map(stripForcedBg);
			} catch {
				return code.split("\n").map((l) => safeFg("mdCodeBlock", l));
			}
		},
	};
}

/**
 * Renders markdown into color-coded ANSI lines matching Pi / open-tui,
 * with a small LRU cache so continuous scrolling stays 60fps.
 */
export class TranscriptMarkdownRenderer {
	private mdTheme: MarkdownTheme;
	private cache = new Map<string, string[]>();
	private readonly maxEntries = 80;

	constructor(theme?: Theme) {
		this.mdTheme = buildPiMarkdownTheme(theme);
	}

	setTheme(theme?: Theme): void {
		this.mdTheme = buildPiMarkdownTheme(theme);
		this.cache.clear();
	}

	render(markdownText: string, width: number, paddingX = 2, streaming = false): string[] {
		const safeW = Math.max(12, width);
		// Auto-close an in-progress fenced code block while streaming so syntax highlighting works live
		let prepared = markdownText;
		if (streaming) {
			const fences = prepared.match(/^\s*```/gm);
			if (fences && fences.length % 2 === 1) {
				prepared = `${prepared}\n\`\`\``;
			}
		}
		const key = `${safeW}:${paddingX}:${streaming ? 1 : 0}:${prepared.length}:${prepared.slice(0, 64)}:${prepared.slice(-64)}`;
		const cached = this.cache.get(key);
		if (cached) return cached;

		let lines: string[];
		try {
			const md = new Markdown(prepared, paddingX, 0, this.mdTheme);
			lines = md.render(safeW).map(stripForcedBg);
		} catch {
			lines = prepared.split("\n").map((l) => `${" ".repeat(paddingX)}${l}`);
		}

		if (this.cache.size >= this.maxEntries) {
			const firstKey = this.cache.keys().next().value;
			if (firstKey !== undefined) this.cache.delete(firstKey);
		}
		this.cache.set(key, lines);
		return lines;
	}
}
