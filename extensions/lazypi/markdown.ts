import { highlightCode, type Theme } from "@earendil-works/pi-coding-agent";
import { Markdown, type MarkdownTheme } from "@earendil-works/pi-tui";
import { PALETTE, paint } from "./ansi.ts";

// Strip only forced RGB/256 background sequences so custom terminal backgrounds stay intact
const FORCED_BG_RE = /\x1b\[48;(?:2;\d+;\d+;\d+|5;\d+)m/g;
const FENCE_RE = /^\s*```/gm;

function stripForcedBg(text: string): string {
	return text.includes("\x1b[48;") ? text.replace(FORCED_BG_RE, "") : text;
}

/** Fast dual-32-bit FNV-1a content hash so equal-length edits never collide in the LRU cache. */
function hashString64(text: string): string {
	let h1 = 0x811c9dc5;
	let h2 = 0x9e3779b9;
	for (let i = 0; i < text.length; i++) {
		const c = text.charCodeAt(i);
		h1 ^= c;
		h1 = Math.imul(h1, 0x01000193);
		h2 ^= c + (i & 0xff);
		h2 = Math.imul(h2, 0x85ebca6b);
	}
	return `${(h1 >>> 0).toString(36)}:${(h2 >>> 0).toString(36)}`;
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
 * with a true LRU cache for completed messages plus a separate single-slot
 * streaming cache so live token updates never evict completed checkpoints.
 */
interface CachedMarkdown {
	source: string;
	lines: string[];
}

export class TranscriptMarkdownRenderer {
	private mdTheme: MarkdownTheme;
	private cache = new Map<string, CachedMarkdown>();
	private streamingCache: { key: string; source: string; lines: string[] } | undefined;
	private readonly maxEntries = 80;

	constructor(theme?: Theme) {
		this.mdTheme = buildPiMarkdownTheme(theme);
	}

	setTheme(theme?: Theme): void {
		this.mdTheme = buildPiMarkdownTheme(theme);
		this.cache.clear();
		this.streamingCache = undefined;
	}

	render(markdownText: string, width: number, paddingX = 2, streaming = false): string[] {
		const safeW = Math.max(12, width);
		// Auto-close an in-progress fenced code block while streaming so syntax highlighting works live
		let prepared = markdownText;
		if (streaming && prepared.includes("```")) {
			const fences = prepared.match(FENCE_RE);
			if (fences && fences.length % 2 === 1) {
				prepared = `${prepared}\n\`\`\``;
			}
		}
		const key = `${safeW}:${paddingX}:${prepared.length}:${hashString64(prepared)}`;

		if (streaming) {
			if (
				this.streamingCache &&
				this.streamingCache.key === key &&
				this.streamingCache.source === prepared
			) {
				return this.streamingCache.lines;
			}
		} else {
			const cached = this.cache.get(key);
			if (cached && cached.source === prepared) {
				// True LRU: promote hit to most-recently-used position
				this.cache.delete(key);
				this.cache.set(key, cached);
				return cached.lines;
			}
		}

		let lines: string[];
		try {
			const md = new Markdown(prepared, paddingX, 0, this.mdTheme);
			lines = md.render(safeW).map(stripForcedBg);
		} catch {
			const pad = " ".repeat(paddingX);
			lines = prepared.split("\n").map((l) => `${pad}${l}`);
		}

		if (streaming) {
			this.streamingCache = { key, source: prepared, lines };
		} else {
			if (this.cache.size >= this.maxEntries) {
				const oldestKey = this.cache.keys().next().value;
				if (oldestKey !== undefined) this.cache.delete(oldestKey);
			}
			this.cache.set(key, { source: prepared, lines });
		}
		return lines;
	}
}
