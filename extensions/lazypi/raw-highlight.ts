import { getLanguageFromPath, highlightCode } from "@earendil-works/pi-coding-agent";
import { truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import { PALETTE, padRight, paint, sanitizeTerminalLine, stripForcedBg } from "./ansi.ts";
import { LruCache } from "./fs-utils.ts";
import { hashDualFnv1a } from "./text-utils.ts";
import type { ToolCallRecord } from "./types.ts";

export { stripForcedBg };

const ANSI_SGR_RE = /\x1b\[[0-9;:]*m/;
const MAX_SYNTAX_HIGHLIGHT_LINES = 1200;
const MAGENTA = "\x1b[35m";
const DIM_MAGENTA = "\x1b[2;35m";

const LANG_ALIASES: Record<string, string> = {
	ts: "typescript", tsx: "typescript", mts: "typescript", cts: "typescript",
	js: "javascript", jsx: "javascript", mjs: "javascript", cjs: "javascript",
	jsonc: "json", jsonl: "json", ndjson: "json", md: "markdown", mdx: "markdown",
	yml: "yaml", sh: "bash", zsh: "bash", ksh: "bash", shell: "bash", fish: "bash",
	py: "python", rs: "rust", rb: "ruby", el: "lisp", elisp: "lisp", org: "markdown",
	svelte: "html", vue: "html", astro: "html", proto: "protobuf", tf: "hcl",
	ps1: "powershell", hs: "haskell", ex: "elixir", exs: "elixir",
	conf: "ini", cfg: "ini", env: "ini", patch: "diff",
};

const KNOWN_TEXT_LANGS = new Set(
	"typescript javascript json markdown yaml toml bash python rust go ruby java kotlin swift c cpp csharp css scss html xml sql nix lua php dockerfile makefile ini diff graphql zig lisp protobuf hcl powershell haskell elixir scala r vim".split(" "),
);

function normalizeLanguage(raw: string | undefined, requireKnown = true): string | undefined {
	if (!raw) return undefined;
	const lower = raw.trim().toLowerCase();
	if (!lower) return undefined;
	const mapped = LANG_ALIASES[lower] ?? lower;
	return !requireKnown || KNOWN_TEXT_LANGS.has(mapped) ? mapped : undefined;
}

function resolveLanguageFromPath(candidate: string | undefined, allowDiff: boolean): string | undefined {
	if (!candidate) return undefined;
	const cleaned = candidate.trim().replace(/^["'`]|["'`]$/g, "").replace(/\s*\([^)]*\)\s*$/, "").replace(/:\d+(?::\d+)?$/, "");
	if (!cleaned) return undefined;
	try {
		const piLang = normalizeLanguage(getLanguageFromPath(cleaned), allowDiff);
		if (piLang && (allowDiff || piLang !== "diff")) return piLang;
	} catch {}
	const base = (cleaned.split(/[\\/]/).pop() ?? cleaned).toLowerCase();
	if (base === "makefile" || base === "dockerfile") return base;
	const dot = base.lastIndexOf(".");
	const fallback = dot > 0 && dot < base.length - 1 ? normalizeLanguage(base.slice(dot + 1)) : undefined;
	return fallback && (allowDiff || fallback !== "diff") ? fallback : undefined;
}

export function detectCodeLanguageFromPath(filePath: string | undefined): string | undefined {
	return resolveLanguageFromPath(filePath, false);
}

function normalizeRawOutputText(text: string): string {
	if (!text.includes("\r")) return text;
	return text
		.replace(/\r\n/g, "\n")
		.split("\n")
		.map((line) => {
			if (!line.includes("\r")) return line;
			const parts = line.split("\r");
			for (let i = parts.length - 1; i >= 0; i--) if (parts[i]!.length > 0) return parts[i]!;
			return "";
		})
		.join("\n");
}

function tryPiHighlightCode(code: string, lang?: string): string[] | null {
	try {
		const lines = highlightCode(code, lang).map((l) => sanitizeTerminalLine(stripForcedBg(l)));
		return lines.some((l) => ANSI_SGR_RE.test(l)) ? lines : null;
	} catch {
		return null;
	}
}

function highlightByTokenRe(text: string, re: RegExp, paintMatch: (m: RegExpExecArray) => string): string {
	if (!text) return "";
	let out = "";
	let lastIdx = 0;
	re.lastIndex = 0;
	let m: RegExpExecArray | null;
	while ((m = re.exec(text)) !== null) {
		if (m.index > lastIdx) out += text.slice(lastIdx, m.index);
		out += paintMatch(m);
		lastIdx = re.lastIndex;
	}
	return lastIdx < text.length ? out + text.slice(lastIdx) : out;
}

const JSON_TOKEN_RE =
	/("(?:\\.|[^"\\])*"\s*:)|("(?:\\.|[^"\\])*")|(-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?\b)|\b(true|false)\b|\b(null)\b|([{}[\],:])/g;

function highlightJsonLine(line: string): string {
	return highlightByTokenRe(line, JSON_TOKEN_RE, (m) => {
		if (m[1]) {
			const c = m[1].lastIndexOf(":");
			return `${paint(m[1].slice(0, c), PALETTE.info)}${paint(m[1].slice(c), PALETTE.inkMuted)}`;
		}
		if (m[2]) return paint(m[2], PALETTE.success);
		if (m[3]) return paint(m[3], PALETTE.accent);
		if (m[4]) return paint(m[4], MAGENTA);
		if (m[5]) return paint(m[5], DIM_MAGENTA);
		return paint(m[6]!, PALETTE.inkMuted);
	});
}

const CODE_TOKEN_RE =
	/(\/\/.*$|#.*$)|("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`)|\b(import|export|from|const|let|var|function|async|await|return|if|else|for|while|switch|case|break|continue|class|interface|type|extends|implements|new|try|catch|finally|throw|typeof|instanceof|in|of|def|elif|pass|with|as|fn|pub|struct|enum|impl|match|mut|mod|use|package|func|go|defer|select|chan)\b|\b(true|false|null|undefined|None|True|False|self|this|super|void|string|number|boolean|unknown|never|any)\b|\b(\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)\b/g;

function highlightCodeLineFallback(line: string, allowReadPrefix = true): string {
	const lnMatch = allowReadPrefix ? line.match(/^(\s*\d+[:|│]\s?)(.*)$/) : null;
	const prefix = lnMatch ? paint(lnMatch[1]!, PALETTE.inkMuted) : "";
	const body = lnMatch ? lnMatch[2]! : line;
	return prefix + highlightByTokenRe(body, CODE_TOKEN_RE, (m) =>
		m[1] ? paint(m[1], PALETTE.inkMuted, PALETTE.italic) : m[2] ? paint(m[2], PALETTE.success) : m[3] ? paint(m[3], MAGENTA) : m[4] ? paint(m[4], PALETTE.info) : paint(m[5]!, PALETTE.accent),
	);
}

export function highlightJsonLines(json: string): string[] {
	const rawLines = json.split("\n");
	if (rawLines.length <= MAX_SYNTAX_HIGHLIGHT_LINES) {
		const piHighlighted = tryPiHighlightCode(json, "json");
		if (piHighlighted) return piHighlighted;
		return rawLines.map(highlightJsonLine);
	}
	const out: string[] = new Array(rawLines.length);
	for (let i = 0; i < rawLines.length; i++) {
		out[i] = i < MAX_SYNTAX_HIGHLIGHT_LINES ? highlightJsonLine(rawLines[i]!) : sanitizeTerminalLine(rawLines[i]!);
	}
	return out;
}

function looksLikeUnifiedDiff(toolName: string, text: string): boolean {
	const lower = toolName.toLowerCase();
	if ((lower === "edit" || lower === "edit_file" || lower.endsWith("_edit")) && /^(?:@@ |diff --git |--- |\+\+\+ |[+-])/m.test(text)) return true;
	return /^diff --git /m.test(text) || /^@@\s+-\d+/m.test(text) || (/^---\s+a\//m.test(text) && /^\+\+\+\s+b\//m.test(text));
}

export function highlightDiffLines(text: string): string[] {
	return text.split("\n").map((line) => {
		if (line.startsWith("diff --git ") || line.startsWith("index ")) return paint(line, PALETTE.info, PALETTE.bold);
		if (line.startsWith("--- ") || line.startsWith("+++ ")) return paint(line, PALETTE.accent, PALETTE.bold);
		if (line.startsWith("@@")) return paint(line, PALETTE.info);
		if (line.startsWith("+")) return paint(line, PALETTE.success);
		if (line.startsWith("-")) return paint(line, PALETTE.danger);
		return line;
	});
}

function resolveToolLanguage(tool: ToolCallRecord): string | undefined {
	const args = tool.args;
	const directPath =
		(typeof args?.path === "string" && args.path) ||
		(typeof args?.Path === "string" && args.Path) ||
		(typeof args?.file_path === "string" && args.file_path) ||
		(typeof args?.filePath === "string" && args.filePath) ||
		undefined;
	const lang = resolveLanguageFromPath(directPath, true) ?? resolveLanguageFromPath(tool.target, true);
	if (lang) return lang;
	const cmd = typeof args?.command === "string" ? args.command : undefined;
	const cmdMatch = cmd?.match(/\b(?:cat|sed|head|tail|nl|bat)\b[^|;&]*\s+["']?([^\s"';|&>]+\.[a-zA-Z0-9]{1,8})["']?/);
	return cmdMatch?.[1] ? resolveLanguageFromPath(cmdMatch[1], true) : undefined;
}

const FILE_LOC_RE = /^([\w./@~-]+\.[a-zA-Z0-9]{1,10}):(\d+(?::\d+)?):(.*)$/;
const LINE_NUM_RE = /^(\s*\d+[:|│])(.*)$/;
const BANNER_RE = /^(?:===.*===|==>.*<==|--- .* ---)$/;
const ERROR_LINE_RE =
	/(?:^|\s)(?:Error:|TypeError:|SyntaxError:|ReferenceError:|RangeError:|FAIL\b|ERR!|not ok\b|✗|✘|✖|fatal:|panic:|Script failed\b)/;
const WARN_LINE_RE = /(?:^|\s)(?:Warning:|WARN\b|⚠)/;
const PASS_LINE_RE = /(?:^|\s)(?:PASS\b|✓|✔|ok \d+|Script completed\b)/;
const ENV_ASSIGN_RE = /^([A-Z][A-Z0-9_]{1,40})=(.*)$/;
const GIT_SHORT_STATUS_RE = /^([ MADRCU?!]{2})\s+(\S.*)$/;
const KV_HEADER_RE = /^([A-Z][A-Za-z0-9 _/-]{1,28}):(\s+.*)?$/;
const TRUNCATION_FOOTER_RE = /^\[(?:\d+ more lines in file\.|Full output:|\.\.\.\s*truncated)/;
const DIFF_STAT_RE = /^(\s*[^|\s][^|]*?)(\|\s*\d+\s*)(\+*)(-*)$/;

function highlightGenericTerminalLine(line: string): string {
	if (!line) return "";
	if (ANSI_SGR_RE.test(line)) return stripForcedBg(line);
	const trimmed = line.trim();
	if (!trimmed) return line;
	if (BANNER_RE.test(trimmed)) return paint(line, PALETTE.info, PALETTE.bold);
	if (TRUNCATION_FOOTER_RE.test(trimmed)) return paint(line, PALETTE.inkMuted, PALETTE.italic);
	if (line.startsWith("@@") && line.includes("@@", 2)) return paint(line, PALETTE.info);
	if (ERROR_LINE_RE.test(line)) return paint(line, PALETTE.danger);
	if (WARN_LINE_RE.test(line)) return paint(line, PALETTE.accent);
	if (PASS_LINE_RE.test(line)) return paint(line, PALETTE.success);

	const hasColon = line.includes(":");
	if (hasColon) {
		const loc = line.match(FILE_LOC_RE);
		if (loc) return `${paint(loc[1]!, PALETTE.info)}:${paint(loc[2]!, PALETTE.accent)}:${loc[3] ? highlightCodeLineFallback(loc[3]) : ""}`;
	}
	if (hasColon || line.includes("|") || line.includes("│")) {
		const ln = line.match(LINE_NUM_RE);
		if (ln) return `${paint(ln[1]!, PALETTE.inkMuted)}${ln[2] ? highlightCodeLineFallback(ln[2]) : ""}`;
	}
	if (line.includes("=")) {
		const env = line.match(ENV_ASSIGN_RE);
		if (env) return `${paint(env[1]!, PALETTE.info)}${paint("=", PALETTE.inkMuted)}${paint(env[2]!, PALETTE.success)}`;
	}
	const gitStat = line.match(GIT_SHORT_STATUS_RE);
	if (gitStat && gitStat[1]!.trim().length > 0 && /[./]/.test(gitStat[2]!)) {
		const st = gitStat[1]!;
		const stColor = st.includes("?") || st.includes("A") ? PALETTE.success : st.includes("D") ? PALETTE.danger : PALETTE.accent;
		return `${paint(st, stColor, PALETTE.bold)} ${paint(gitStat[2]!, PALETTE.info)}`;
	}
	if (trimmed.startsWith("ℹ ")) return paint(line, PALETTE.info);
	if (/^at\s+.+\(.+:\d+:\d+\)$/.test(trimmed)) return paint(line, PALETTE.inkMuted);
	if (line.includes("|")) {
		const ds = line.match(DIFF_STAT_RE);
		if (ds && (ds[3] || ds[4])) {
			return `${paint(ds[1]!, PALETTE.info)}${paint(ds[2]!, PALETTE.inkMuted)}${paint(ds[3]!, PALETTE.success)}${paint(ds[4]!, PALETTE.danger)}`;
		}
	}
	if (hasColon && !trimmed.startsWith("http://") && !trimmed.startsWith("https://")) {
		const kv = line.match(KV_HEADER_RE);
		if (kv) return `${paint(`${kv[1]!}:`, PALETTE.info, PALETTE.bold)}${kv[2] ?? ""}`;
	}
	return line;
}

function isPredominantlyAnsiStyled(lines: readonly string[]): boolean {
	let nonEmpty = 0;
	let ansiLines = 0;
	for (const line of lines) {
		if (!line.trim()) continue;
		nonEmpty++;
		if (ANSI_SGR_RE.test(line)) ansiLines++;
	}
	return ansiLines > 0 && (nonEmpty <= 4 || (ansiLines >= 3 && ansiLines / nonEmpty >= 0.25));
}

function looksLikeJsonBlock(text: string): boolean {
	const t = text.trim();
	if (!t || (t[0] !== "{" && t[0] !== "[")) return false;
	if ((t[0] === "{" && t.endsWith("}")) || (t[0] === "[" && t.endsWith("]"))) {
		try {
			JSON.parse(t);
			return true;
		} catch {}
	}
	let keyLines = 0;
	for (const l of t.split("\n").slice(0, 25)) if (/^\s*"(?:\\.|[^"\\])*"\s*:/.test(l)) keyLines++;
	return keyLines >= 2;
}

function looksLikeJsonLines(lines: readonly string[]): boolean {
	let checked = 0;
	let matched = 0;
	for (const l of lines) {
		const t = l.trim();
		if (!t) continue;
		checked++;
		if (t.startsWith("{") && t.endsWith("}")) matched++;
		if (checked >= 8) break;
	}
	return checked >= 2 && matched === checked;
}

const SNIFF_RULES: ReadonlyArray<readonly [string, ReadonlyArray<readonly [RegExp, number]>]> = [
	["typescript", [[/^(?:import|export)\s+/, 3], [/\b(?:interface|type)\s+[A-Z]\w*/, 3], [/^(?:const|let|var|async\s+function|function|class)\s+\w+/, 2], [/\b(?:private|public|protected|readonly)\s+\w+/, 2], [/=>\s*[{(]?|^\}\s*(?:else|catch|finally)\b/, 1], [/^(?:return|throw|await|if|for|while)\b.*[;{]$/, 1], [/^\/\/\s/, 1], [/^[a-zA-Z_$][\w$.]*\([^)]*\);$/, 1]]],
	["python", [[/^(?:def|async\s+def)\s+\w+\s*\(.*\)\s*(?:->.*)?:$/, 3], [/^from\s+[\w.]+\s+import\s+/, 3], [/^(?:elif|except|finally):/, 2]]],
	["rust", [[/^(?:pub\s+)?(?:async\s+)?fn\s+\w+/, 3], [/^(?:pub\s+)?(?:struct|enum|trait|impl)\s+\w+/, 3], [/^use\s+[\w:]+;/, 2]]],
	["go", [[/^package\s+\w+$/, 3], [/^func\s+(?:\([^)]+\)\s*)?\w+\(/, 3], [/:=/, 1]]],
	["markdown", [[/^#{1,6}\s+\S/, 2], [/^```[a-zA-Z0-9_-]*$/, 2], [/^\|\s*---/, 2]]],
];

function sniffCodeLanguage(lines: readonly string[]): string | undefined {
	const sample = lines.filter((l) => l.trim().length > 0).slice(0, 45);
	if (sample.length === 0) return undefined;
	const first = sample[0]!.trim();
	if (first.startsWith("#!")) {
		if (/python/i.test(first)) return "python";
		if (/node|deno|bun/i.test(first)) return "javascript";
		if (/(?:ba|z|a|da|k)?sh\b/i.test(first)) return "bash";
	}
	let bestLang: string | undefined;
	let bestScore = 3;
	for (const [lang, rules] of SNIFF_RULES) {
		let score = 0;
		for (const raw of sample) {
			const t = raw.trim();
			for (const [re, weight] of rules) if (re.test(t)) score += weight;
		}
		if (score > bestScore) {
			bestScore = score;
			bestLang = lang;
		}
	}
	return bestLang;
}

const MAX_HIGHLIGHT_CACHE_CHARS = 200_000;
const highlightBlockCache = new LruCache<string, string[]>(64, 4 * 1024 * 1024, (lines) => {
	let bytes = 64;
	for (let i = 0; i < lines.length; i++) bytes += lines[i]!.length * 2 + 16;
	return bytes;
});

const ALL_ANSI_AND_CTRL_RE =
	/\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][\s\S]*?(?:\x07|\x1b\\)|\x1b[PX^_][\s\S]*?(?:\x07|\x1b\\)|\x1b[@-Z\\-_]|[\x00-\x08\x0b-\x1a\x1c-\x1f\x7f]/g;

function cleanSourceLineForHighlighting(line: string): string {
	if (!line) return "";
	let out = line.replace(/\r/g, "").replace(/\t/g, "  ");
	if (out.includes("\x1b") || /[\x00-\x08\x0b-\x1a\x1c-\x1f\x7f]/.test(out)) {
		ALL_ANSI_AND_CTRL_RE.lastIndex = 0;
		out = out.replace(ALL_ANSI_AND_CTRL_RE, "");
	}
	return out;
}

function fitLineCount(lines: string[], expected: readonly string[]): string[] {
	if (lines.length === expected.length) return lines;
	if (lines.length > expected.length) return lines.slice(0, expected.length);
	return [...lines, ...expected.slice(lines.length)];
}

function highlightCodeStage(
	lines: readonly string[],
	joined: string,
	lang: string,
	opts: { allowReadPrefix: boolean; forceJsonFallback: boolean; cache: boolean },
): string[] {
	if (lang === "diff") return highlightDiffLines(joined);
	const cacheable = opts.cache && joined.length <= MAX_HIGHLIGHT_CACHE_CHARS;
	const cacheKey = cacheable ? `${lang}\0${opts.forceJsonFallback ? 1 : 0}\0${hashDualFnv1a(joined)}` : "";
	if (cacheable) {
		const cached = highlightBlockCache.get(cacheKey);
		if (cached && cached.length === lines.length) return cached;
	}
	let out: string[];
	if (lang === "json") {
		out = opts.forceJsonFallback
			? fitLineCount(
					lines.map((l, idx) =>
						idx < MAX_SYNTAX_HIGHLIGHT_LINES
							? stripForcedBg(sanitizeTerminalLine(highlightJsonLine(l)))
							: stripForcedBg(sanitizeTerminalLine(l)),
					),
					lines,
				)
			: highlightJsonLines(joined);
	} else {
		const pi = lines.length <= MAX_SYNTAX_HIGHLIGHT_LINES ? tryPiHighlightCode(joined, lang) : null;
		out = fitLineCount(
			pi ??
				lines.map((l, idx) =>
					idx < MAX_SYNTAX_HIGHLIGHT_LINES
						? stripForcedBg(sanitizeTerminalLine(highlightCodeLineFallback(l, opts.allowReadPrefix)))
						: stripForcedBg(sanitizeTerminalLine(l)),
				),
			lines,
		);
	}
	if (cacheable) highlightBlockCache.set(cacheKey, out);
	return out;
}

export function highlightCodeLinesForPath(filePath: string | undefined, rawLines: readonly string[]): string[] | null {
	const lang = detectCodeLanguageFromPath(filePath);
	if (!lang) return null;
	if (rawLines.length === 0) return [];
	const cleaned = rawLines.map(cleanSourceLineForHighlighting);
	return highlightCodeStage(cleaned, cleaned.join("\n"), lang, { allowReadPrefix: false, forceJsonFallback: true, cache: true });
}

function highlightTextBlock(
	text: string,
	hintLang: string | undefined,
	toolName: string,
	toolStatus?: ToolCallRecord["status"],
): string[] {
	if (!text) return [];
	const rawLines = text.split("\n");
	let footerLine: string | undefined;
	let bodyLines = rawLines;
	let lastNonEmpty = rawLines.length - 1;
	while (lastNonEmpty >= 0 && rawLines[lastNonEmpty]!.trim() === "") lastNonEmpty--;
	if (lastNonEmpty > 0 && TRUNCATION_FOOTER_RE.test(rawLines[lastNonEmpty]!.trim())) {
		footerLine = rawLines[lastNonEmpty]!;
		bodyLines = rawLines.slice(0, lastNonEmpty);
	}
	const bodyText = bodyLines.join("\n");
	const finish = (out: string[]) => (footerLine !== undefined ? [...out, paint(sanitizeTerminalLine(footerLine), PALETTE.inkMuted, PALETTE.italic)] : out);

	if (!hintLang && isPredominantlyAnsiStyled(bodyLines)) return finish(bodyLines.map((l) => sanitizeTerminalLine(stripForcedBg(l))));
	if (looksLikeUnifiedDiff(toolName, bodyText)) return finish(highlightDiffLines(bodyText).map(sanitizeTerminalLine));
	if (looksLikeJsonBlock(bodyText)) return finish(highlightJsonLines(bodyText).map(sanitizeTerminalLine));
	if (looksLikeJsonLines(bodyLines)) return finish(bodyLines.map((l) => sanitizeTerminalLine(highlightJsonLine(l))));
	const lang = hintLang ?? sniffCodeLanguage(bodyLines);
	if (lang) return finish(highlightCodeStage(bodyLines, bodyText, lang, { allowReadPrefix: true, forceJsonFallback: false, cache: true }));
	if (toolStatus === "error") return finish(bodyLines.map((l) => (l ? paint(sanitizeTerminalLine(l), PALETTE.danger) : "")));
	return finish(bodyLines.map((l) => sanitizeTerminalLine(highlightGenericTerminalLine(l))));
}

const CODEMODE_SECTION_RE = /^==>\s+text\s+\d+\/\d+\s+<==$/;
const SECTION_LABEL_RE = /^([^\n]{1,90}):$/;

function highlightCodemodeSection(sectionText: string, toolName: string): string[] {
	if (!sectionText) return [];
	const lines = sectionText.split("\n");
	const first = lines[0] ?? "";
	const labelMatch = first.match(SECTION_LABEL_RE);
	if (labelMatch && lines.length > 1) {
		return [
			paint(sanitizeTerminalLine(first), PALETTE.info, PALETTE.bold),
			...highlightTextBlock(lines.slice(1).join("\n"), resolveLanguageFromPath(labelMatch[1]!.trim(), true), toolName),
		];
	}
	return highlightTextBlock(sectionText, undefined, toolName);
}

function highlightCodemodeOutput(tool: ToolCallRecord, text: string): string[] {
	const lines = text.split("\n");
	const out: string[] = [];
	let idx = 0;
	while (idx < lines.length) {
		const line = lines[idx]!;
		const t = line.trim();
		if (t === "Script completed") out.push(paint(line, PALETTE.success, PALETTE.bold));
		else if (t === "Script failed") out.push(paint(line, PALETTE.danger, PALETTE.bold));
		else if (t.startsWith("Wall time ") || t.startsWith("Total output lines:")) out.push(paint(line, PALETTE.inkMuted));
		else if (t.startsWith("Warning:")) out.push(paint(line, PALETTE.accent));
		else if (t === "Output:") out.push(paint(line, PALETTE.info, PALETTE.bold));
		else if (t === "" && out.length > 0) out.push("");
		else break;
		idx++;
	}
	const rest = lines.slice(idx);
	if (rest.length === 0) return out;
	if (!rest.some((l) => CODEMODE_SECTION_RE.test(l.trim()))) {
		return [...out, ...highlightCodemodeSection(rest.join("\n"), tool.name)];
	}
	let buf: string[] = [];
	const flush = () => {
		if (buf.length > 0) {
			out.push(...highlightCodemodeSection(buf.join("\n"), tool.name));
			buf = [];
		}
	};
	for (const line of rest) {
		if (CODEMODE_SECTION_RE.test(line.trim())) {
			flush();
			out.push(paint(sanitizeTerminalLine(line), PALETTE.info, PALETTE.bold));
		} else buf.push(line);
	}
	flush();
	return out;
}

export interface DiffHighlightBg {
	addBg: string;
	delBg: string;
	addCursorBg: string;
	delCursorBg: string;
	cursorBg: string;
}

export const DEFAULT_DIFF_ADD_BG = "\x1b[48;2;26;54;36m";
export const DEFAULT_DIFF_DEL_BG = "\x1b[48;2;66;28;31m";
export const DEFAULT_DIFF_CURSOR_BG = "\x1b[48;2;52;64;82m";
export const DEFAULT_TOOL_OUTPUT_BG = "\x1b[48;2;22;36;54m";

export function brightenDiffBg(bgAnsi: string): string {
	const m = bgAnsi.match(/\x1b\[48;2;(\d+);(\d+);(\d+)m/);
	if (!m) return bgAnsi;
	const [r, g, b] = [Number(m[1]), Number(m[2]), Number(m[3])];
	const dark = 0.299 * r + 0.587 * g + 0.114 * b < 128;
	const adj = (c: number) => (dark ? Math.min(255, Math.round(c * 1.45 + 10)) : Math.max(0, Math.round(c - (255 - c) * 0.75 - 12)));
	return `\x1b[48;2;${adj(r)};${adj(g)};${adj(b)}m`;
}

export const DEFAULT_DIFF_ADD_CURSOR_BG = brightenDiffBg(DEFAULT_DIFF_ADD_BG);
export const DEFAULT_DIFF_DEL_CURSOR_BG = brightenDiffBg(DEFAULT_DIFF_DEL_BG);

function safeThemeBg<K extends string>(theme: { getBgAnsi?: (color: K) => string } | undefined, key: K, fallback: string): string {
	if (!theme?.getBgAnsi) return fallback;
	try {
		return theme.getBgAnsi(key) || fallback;
	} catch {
		return fallback;
	}
}

export function resolveDiffHighlightBg(theme?: {
	getBgAnsi?: (color: "toolSuccessBg" | "toolErrorBg" | "selectedBg") => string;
}): DiffHighlightBg {
	const addBg = safeThemeBg(theme, "toolSuccessBg", DEFAULT_DIFF_ADD_BG);
	const delBg = safeThemeBg(theme, "toolErrorBg", DEFAULT_DIFF_DEL_BG);
	return { addBg, delBg, addCursorBg: brightenDiffBg(addBg), delCursorBg: brightenDiffBg(delBg), cursorBg: safeThemeBg(theme, "selectedBg", DEFAULT_DIFF_CURSOR_BG) };
}

export function applyDiffRowBg(styledPaddedText: string, bgAnsi: string): string {
	if (!bgAnsi) return styledPaddedText;
	if (!styledPaddedText.includes("\x1b[0") && !styledPaddedText.includes("\x1b[m") && !styledPaddedText.includes("\x1b[49") && !styledPaddedText.includes(";0") && !styledPaddedText.includes(";49")) {
		return `${bgAnsi}${styledPaddedText}\x1b[0m`;
	}
	const reapplied = styledPaddedText.replace(/\x1b\[([0-9;:]*)m/g, (seq, params: string) => {
		if (!params || params === "0" || params === "49") return `${seq}${bgAnsi}`;
		if (!params.includes(";")) return seq;
		const parts = params.split(";");
		return parts.includes("0") || parts.includes("49") ? `${seq}${bgAnsi}` : seq;
	});
	return `${bgAnsi}${reapplied}\x1b[0m`;
}

export function resolveToolOutputBg(theme?: { getBgAnsi?: (color: "toolPendingBg") => string }): string {
	return safeThemeBg(theme, "toolPendingBg", DEFAULT_TOOL_OUTPUT_BG);
}

const PLAIN_ASCII_BG_RE = /^[\x20-\x7e]*$/;

export function applyToolOutputBg(styledText: string, boxWidth: number, bgAnsi: string): string {
	const innerW = Math.max(1, Math.max(1, Math.floor(boxWidth)) - 2);
	if (!styledText) return bgAnsi ? `${bgAnsi}${" ".repeat(innerW + 2)}\x1b[0m` : " ".repeat(innerW + 2);
	if (styledText.length <= innerW && PLAIN_ASCII_BG_RE.test(styledText)) {
		const pad = styledText.length < innerW ? " ".repeat(innerW - styledText.length) : "";
		return bgAnsi ? `${bgAnsi} ${styledText}${pad} \x1b[0m` : ` ${styledText}${pad} `;
	}
	const w0 = visibleWidth(styledText);
	const fitted = w0 > innerW ? truncateToWidth(styledText, innerW, "") : styledText;
	const w = w0 > innerW ? visibleWidth(fitted) : w0;
	const pad = w < innerW ? " ".repeat(innerW - w) : "";
	return applyDiffRowBg(` ${fitted}${pad} `, bgAnsi);
}

export interface DiffHighlightLineInput {
	kind: "hunk" | "ctx" | "add" | "del";
	text: string;
}

export function highlightDiffLinesForFile(filePath: string | undefined, lines: readonly DiffHighlightLineInput[]): Array<string | undefined> {
	const result: Array<string | undefined> = new Array(lines.length).fill(undefined);
	if (lines.length === 0 || !detectCodeLanguageFromPath(filePath)) return result;

	const flushHunk = (start: number, end: number): void => {
		if (start >= end) return;
		const oldIdx: number[] = [];
		const oldTxt: string[] = [];
		const newIdx: number[] = [];
		const newTxt: string[] = [];
		for (let i = start; i < end; i++) {
			const dl = lines[i]!;
			if (dl.kind === "hunk") continue;
			const sigil = dl.kind === "add" ? "+" : dl.kind === "del" ? "-" : " ";
			const body = dl.text.startsWith(sigil) ? dl.text.slice(1) : dl.text;
			if (dl.kind !== "add") {
				oldIdx.push(i);
				oldTxt.push(body);
			}
			if (dl.kind !== "del") {
				newIdx.push(i);
				newTxt.push(body);
			}
		}
		const hlOld = oldTxt.length > 0 ? highlightCodeLinesForPath(filePath, oldTxt) : null;
		if (hlOld) for (let k = 0; k < oldIdx.length; k++) if (lines[oldIdx[k]!]!.kind === "del" || result[oldIdx[k]!] === undefined) result[oldIdx[k]!] = hlOld[k];
		const hlNew = newTxt.length > 0 ? highlightCodeLinesForPath(filePath, newTxt) : null;
		if (hlNew) for (let k = 0; k < newIdx.length; k++) result[newIdx[k]!] = hlNew[k];
	};

	let hunkStart = 0;
	for (let i = 0; i < lines.length; i++) {
		if (lines[i]!.kind === "hunk") {
			flushHunk(hunkStart, i);
			hunkStart = i + 1;
		}
	}
	flushHunk(hunkStart, lines.length);
	return result;
}

function sliceRawLines(text: string, maxLines: number | undefined): { sliced: string; omittedRawLines: number } {
	if (maxLines === undefined || maxLines < 0 || !text) return { sliced: text, omittedRawLines: 0 };
	let nlCount = 0;
	let pos = 0;
	let cutIdx = -1;
	while (true) {
		const next = text.indexOf("\n", pos);
		if (next < 0) break;
		nlCount++;
		if (nlCount === maxLines) {
			cutIdx = next;
			break;
		}
		pos = next + 1;
	}
	if (cutIdx < 0) return { sliced: text, omittedRawLines: 0 };
	let omittedRawLines = 1;
	let remPos = cutIdx + 1;
	while (true) {
		const next = text.indexOf("\n", remPos);
		if (next < 0) break;
		omittedRawLines++;
		remPos = next + 1;
	}
	return { sliced: text.slice(0, cutIdx), omittedRawLines };
}

export function highlightRawToolArgsCapped(argsJson: string, maxLines?: number): { lines: string[]; omittedRawLines: number } {
	if (!argsJson) return { lines: [], omittedRawLines: 0 };
	const { sliced, omittedRawLines } = sliceRawLines(argsJson, maxLines);
	return { lines: highlightJsonLines(sliced), omittedRawLines };
}

export function highlightRawToolArgs(argsJson: string): string[] {
	return highlightRawToolArgsCapped(argsJson).lines;
}

export function highlightRawToolOutputCapped(tool: ToolCallRecord, rawOutput: string, maxLines?: number): { lines: string[]; omittedRawLines: number } {
	if (!rawOutput) return { lines: [], omittedRawLines: 0 };
	const text = normalizeRawOutputText(rawOutput);
	const { sliced, omittedRawLines } = sliceRawLines(text, maxLines);
	const lower = tool.name.toLowerCase();
	if (lower === "codemode" || lower.endsWith("_codemode") || /^Script (?:completed|failed)\n/.test(sliced)) {
		return { lines: highlightCodemodeOutput(tool, sliced), omittedRawLines };
	}
	return { lines: highlightTextBlock(sliced, resolveToolLanguage(tool), tool.name, tool.status), omittedRawLines };
}

export function highlightRawToolOutput(tool: ToolCallRecord, rawText: string): string[] {
	return highlightRawToolOutputCapped(tool, rawText).lines;
}
