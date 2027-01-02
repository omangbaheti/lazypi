import { highlightCode, type Theme } from "@earendil-works/pi-coding-agent";
import { Markdown, type MarkdownTheme } from "@earendil-works/pi-tui";
import { PALETTE, paint, stripForcedBg } from "./ansi.ts";
import { LruCache } from "./fs-utils.ts";
import { normalizeLineEndings } from "./terminal.ts";
import { hashDualFnv1a } from "./text-utils.ts";

const FENCE_RE = /^\s*```/gm;
const FENCE_OPEN_RE = /^[ \t]{0,3}(`{3,}|~{3,})(.*)$/;
const SETEXT_UNDERLINE_RE = /^[ \t]{0,3}(?:={2,}|-{2,})[ \t]*$/;
const MAX_MD_CACHE_ENTRIES = 80;
const MAX_MD_CACHE_BYTES = 4 * 1024 * 1024;
const MAX_STREAMING_BLOCK_CACHE_ENTRIES = 64;
const MAX_STREAMING_BLOCK_CACHE_BYTES = 2 * 1024 * 1024;
const MAX_HIGHLIGHT_CACHE_ENTRIES = 64;
const MAX_HIGHLIGHT_CACHE_BYTES = 2 * 1024 * 1024;
const MAX_HIGHLIGHT_LINES = 1200;
const STREAMING_SPLIT_MIN_CHARS = 512;
const STREAMING_PLAIN_FENCE_LINES = 40;
const FULL_SIG_THRESHOLD = 65536;

function countLines(text: string): number {
	if (!text) return 0;
	let count = 1;
	let idx = text.indexOf("\n");
	while (idx >= 0) {
		count++;
		idx = text.indexOf("\n", idx + 1);
	}
	return count;
}

function estimateLinesBytes(lines: readonly string[]): number {
	let bytes = 64;
	for (let i = 0; i < lines.length; i++) bytes += lines[i]!.length * 2 + 16;
	return bytes;
}

function makeCodeFallback(theme?: Theme): (t: string) => string {
	if (!theme) return (t: string) => paint(t, PALETTE.info);
	return (t: string) => {
		try {
			return stripForcedBg(theme.fg("mdCodeBlock", t));
		} catch {
			return t;
		}
	};
}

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
	const codeFallback = makeCodeFallback(theme);
	const highlightCache = new LruCache<string, string[]>(MAX_HIGHLIGHT_CACHE_ENTRIES, MAX_HIGHLIGHT_CACHE_BYTES, estimateLinesBytes);
	const baseLinkUrl = fg("mdLinkUrl", PALETTE.inkMuted);
	return {
		heading: fg("mdHeading", PALETTE.accent, PALETTE.bold),
		link: fg("mdLink", PALETTE.info, PALETTE.underline),
		linkUrl: (t) => (/^ \(file:\/\/[^)]+\)$/i.test(t) ? "" : baseLinkUrl(t)),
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
			const cacheKey = `${lang ?? ""}\0${code.length}\0${hashDualFnv1a(code)}`;
			const cached = highlightCache.get(cacheKey);
			if (cached) return cached;
			let result: string[];
			if (countLines(code) > MAX_HIGHLIGHT_LINES) {
				result = normalizeLineEndings(code).split("\n").map(codeFallback);
			} else {
				try {
					result = highlightCode(code, lang).map(stripForcedBg);
				} catch {
					result = normalizeLineEndings(code).split("\n").map(codeFallback);
				}
			}
			highlightCache.set(cacheKey, result);
			return result;
		},
	};
}

function buildStreamingCodeTheme(base: MarkdownTheme, theme?: Theme): MarkdownTheme {
	const codeFallback = makeCodeFallback(theme);
	return {
		...base,
		highlightCode: (code) => normalizeLineEndings(code).split("\n").map(codeFallback),
	};
}

interface StreamingSplitResult {
	stableBlocks: string[];
	trailing: string;
	openFenceMarker: string | undefined;
	openFenceLines: number;
}

function splitStreamingMarkdownBlocks(rawText: string): StreamingSplitResult {
	const text = normalizeLineEndings(rawText);
	const lines = text.split("\n");
	const stableBlocks: string[] = [];
	let blockStart = 0;
	let fenceChar = "";
	let fenceLen = 0;
	let fenceStartLine = -1;

	for (let i = 0; i < lines.length; i++) {
		const line = lines[i]!;
		if (fenceChar) {
			const trimmed = line.trim();
			if (trimmed.length >= fenceLen && trimmed[0] === fenceChar) {
				let allSame = true;
				for (let k = 0; k < trimmed.length; k++) {
					if (trimmed[k] !== fenceChar) {
						allSame = false;
						break;
					}
				}
				if (allSame) {
					fenceChar = "";
					fenceLen = 0;
					fenceStartLine = -1;
				}
			}
			continue;
		}
		const openMatch = FENCE_OPEN_RE.exec(line);
		if (openMatch) {
			const marker = openMatch[1]!;
			const rest = openMatch[2] ?? "";
			if (marker[0] === "~" || !rest.includes("`")) {
				fenceChar = marker[0]!;
				fenceLen = marker.length;
				fenceStartLine = i;
				continue;
			}
		}
		if (line.trim().length === 0 && i > blockStart && i + 1 < lines.length) {
			let nextNonBlank = i + 1;
			while (nextNonBlank < lines.length && lines[nextNonBlank]!.trim().length === 0) nextNonBlank++;
			if (nextNonBlank < lines.length && !SETEXT_UNDERLINE_RE.test(lines[nextNonBlank]!)) {
				const block = lines.slice(blockStart, i).join("\n").trimEnd();
				if (block.length > 0) stableBlocks.push(block);
				blockStart = nextNonBlank;
				i = nextNonBlank - 1;
			}
		}
	}

	const trailing = lines.slice(blockStart).join("\n");
	const openFenceMarker = fenceChar ? fenceChar.repeat(fenceLen) : undefined;
	const openFenceLines = fenceChar && fenceStartLine >= 0 ? Math.max(0, lines.length - 1 - fenceStartLine) : 0;
	return { stableBlocks, trailing, openFenceMarker, openFenceLines };
}

interface CachedMarkdown {
	sig: string;
	lines: string[];
	bytes: number;
}

export class TranscriptMarkdownRenderer {
	private mdTheme: MarkdownTheme;
	private streamingCodeTheme: MarkdownTheme;
	private cache = new LruCache<string, CachedMarkdown>(MAX_MD_CACHE_ENTRIES, MAX_MD_CACHE_BYTES, (e) => e.bytes);
	private streamingBlockCache = new LruCache<string, CachedMarkdown>(MAX_STREAMING_BLOCK_CACHE_ENTRIES, MAX_STREAMING_BLOCK_CACHE_BYTES, (e) => e.bytes);
	private streamingCache: { key: string; sig: string; lines: string[] } | undefined;

	constructor(theme?: Theme) {
		this.mdTheme = buildPiMarkdownTheme(theme);
		this.streamingCodeTheme = buildStreamingCodeTheme(this.mdTheme, theme);
	}

	setTheme(theme?: Theme): void {
		this.mdTheme = buildPiMarkdownTheme(theme);
		this.streamingCodeTheme = buildStreamingCodeTheme(this.mdTheme, theme);
		this.cache.clear();
		this.streamingBlockCache.clear();
		this.streamingCache = undefined;
	}

	private renderSingle(text: string, safeW: number, paddingX: number, mdTheme: MarkdownTheme): string[] {
		try {
			return new Markdown(text, paddingX, 0, mdTheme).render(safeW).map(stripForcedBg);
		} catch {
			const pad = " ".repeat(paddingX);
			return normalizeLineEndings(text).split("\n").map((l) => `${pad}${l}`);
		}
	}

	private makeSig(text: string): string {
		return text.length <= FULL_SIG_THRESHOLD ? text : `${text.slice(0, 64)}\0${text.slice(-64)}`;
	}

	render(markdownText: string, width: number, paddingX = 2, streaming = false): string[] {
		const safeW = Math.max(12, width);
		if (streaming && markdownText.length > STREAMING_SPLIT_MIN_CHARS) {
			const fullKey = `s:${safeW}:${paddingX}:${hashDualFnv1a(markdownText)}`;
			const fullSig = this.makeSig(markdownText);
			if (this.streamingCache?.key === fullKey && this.streamingCache.sig === fullSig) return this.streamingCache.lines;

			const split = splitStreamingMarkdownBlocks(markdownText);
			if (split.stableBlocks.length > 0 || split.openFenceLines > STREAMING_PLAIN_FENCE_LINES) {
				const out: string[] = [];
				for (let i = 0; i < split.stableBlocks.length; i++) {
					const block = split.stableBlocks[i]!;
					const bKey = `${safeW}:${paddingX}:${hashDualFnv1a(block)}`;
					const bSig = this.makeSig(block);
					let cached = this.streamingBlockCache.get(bKey);
					if (!cached || cached.sig !== bSig) {
						const blockLines = this.renderSingle(block, safeW, paddingX, this.mdTheme);
						const bytes = 64 + bSig.length * 2 + estimateLinesBytes(blockLines);
						cached = { sig: bSig, lines: blockLines, bytes };
						this.streamingBlockCache.set(bKey, cached);
					}
					if (out.length > 0 && cached.lines.length > 0 && out[out.length - 1] !== "" && cached.lines[0] !== "") out.push("");
					for (let j = 0; j < cached.lines.length; j++) out.push(cached.lines[j]!);
				}

				let trailingText = split.trailing;
				if (split.openFenceMarker) trailingText = `${trailingText}\n${split.openFenceMarker}`;
				if (trailingText.trim().length > 0) {
					const trailingTheme = split.openFenceLines > STREAMING_PLAIN_FENCE_LINES ? this.streamingCodeTheme : this.mdTheme;
					const trailingLines = this.renderSingle(trailingText, safeW, paddingX, trailingTheme);
					if (out.length > 0 && trailingLines.length > 0 && out[out.length - 1] !== "" && trailingLines[0] !== "") out.push("");
					for (let j = 0; j < trailingLines.length; j++) out.push(trailingLines[j]!);
				}
				this.streamingCache = { key: fullKey, sig: fullSig, lines: out };
				return out;
			}
		}

		let prepared = markdownText;
		if (streaming && prepared.includes("```")) {
			const fences = prepared.match(FENCE_RE);
			if (fences && fences.length % 2 === 1) prepared = `${prepared}\n\`\`\``;
		}
		const key = `${safeW}:${paddingX}:${hashDualFnv1a(prepared)}`;
		const sig = this.makeSig(prepared);

		if (streaming) {
			if (this.streamingCache?.key === key && this.streamingCache.sig === sig) return this.streamingCache.lines;
		} else {
			const cached = this.cache.get(key);
			if (cached && cached.sig === sig) return cached.lines;
		}

		const lines = this.renderSingle(prepared, safeW, paddingX, this.mdTheme);

		if (streaming) {
			this.streamingCache = { key, sig, lines };
		} else {
			const bytes = 64 + sig.length * 2 + estimateLinesBytes(lines);
			this.cache.set(key, { sig, lines, bytes });
		}
		return lines;
	}
}
