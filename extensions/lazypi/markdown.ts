import { highlightCode, type Theme } from "@earendil-works/pi-coding-agent";
import { Markdown, type MarkdownTheme } from "@earendil-works/pi-tui";
import { PALETTE, paint, stripForcedBg } from "./ansi.ts";
import { LruCache } from "./fs-utils.ts";
import { normalizeLineEndings } from "./terminal.ts";
import { hashDualFnv1a } from "./text-utils.ts";

const FENCE_RE = /^\s*```/gm;
const MAX_MD_CACHE_ENTRIES = 80;
const MAX_MD_CACHE_BYTES = 4 * 1024 * 1024;
const FULL_SIG_THRESHOLD = 65536;

export function buildPiMarkdownTheme(theme?: Theme): MarkdownTheme {
	const fg = (token: Parameters<Theme["fg"]>[0], ...fallback: string[]) =>
		theme
			? (t: string) => {
					try {
						return stripForcedBg(theme.fg(token, t));
					} catch {
						return t;
					}
				}
			: (t: string) => paint(t, ...fallback);
	const codeFallback = fg("mdCodeBlock", PALETTE.info);
	return {
		heading: fg("mdHeading", PALETTE.accent, PALETTE.bold),
		link: fg("mdLink", PALETTE.info, PALETTE.underline),
		linkUrl: fg("mdLinkUrl", PALETTE.inkMuted),
		code: fg("mdCode", "\x1b[35m"),
		codeBlock: fg("mdCodeBlock", PALETTE.ink),
		codeBlockBorder: fg("mdCodeBlockBorder", PALETTE.inkMuted),
		quote: fg("mdQuote", PALETTE.inkMuted, PALETTE.italic),
		quoteBorder: fg("mdQuoteBorder", PALETTE.info),
		hr: fg("mdHr", PALETTE.border),
		listBullet: fg("mdListBullet", PALETTE.info, PALETTE.bold),
		bold: theme ? (t) => theme.bold(t) : (t) => paint(t, PALETTE.bold),
		italic: theme ? (t) => theme.italic(t) : (t) => paint(t, PALETTE.italic),
		strikethrough: theme ? (t) => theme.strikethrough(t) : (t) => paint(t, PALETTE.strike),
		underline: theme ? (t) => theme.underline(t) : (t) => paint(t, PALETTE.underline),
		highlightCode: (code, lang) => {
			try {
				return highlightCode(code, lang).map(stripForcedBg);
			} catch {
				return normalizeLineEndings(code).split("\n").map(codeFallback);
			}
		},
	};
}

interface CachedMarkdown {
	sig: string;
	lines: string[];
	bytes: number;
}

export class TranscriptMarkdownRenderer {
	private mdTheme: MarkdownTheme;
	private cache = new LruCache<string, CachedMarkdown>(MAX_MD_CACHE_ENTRIES, MAX_MD_CACHE_BYTES, (e) => e.bytes);
	private streamingCache: { key: string; sig: string; lines: string[] } | undefined;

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
		let prepared = markdownText;
		if (streaming && prepared.includes("```")) {
			const fences = prepared.match(FENCE_RE);
			if (fences && fences.length % 2 === 1) prepared = `${prepared}\n\`\`\``;
		}
		const key = `${safeW}:${paddingX}:${hashDualFnv1a(prepared)}`;
		const sig = prepared.length <= FULL_SIG_THRESHOLD ? prepared : `${prepared.slice(0, 64)}\0${prepared.slice(-64)}`;

		if (streaming) {
			if (this.streamingCache?.key === key && this.streamingCache.sig === sig) return this.streamingCache.lines;
		} else {
			const cached = this.cache.get(key);
			if (cached && cached.sig === sig) return cached.lines;
		}

		let lines: string[];
		try {
			lines = new Markdown(prepared, paddingX, 0, this.mdTheme).render(safeW).map(stripForcedBg);
		} catch {
			const pad = " ".repeat(paddingX);
			lines = normalizeLineEndings(prepared).split("\n").map((l) => `${pad}${l}`);
		}

		if (streaming) {
			this.streamingCache = { key, sig, lines };
		} else {
			let bytes = 64 + sig.length * 2;
			for (let i = 0; i < lines.length; i++) bytes += lines[i]!.length * 2 + 16;
			this.cache.set(key, { sig, lines, bytes });
		}
		return lines;
	}
}
