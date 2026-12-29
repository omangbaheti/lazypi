import { getLanguageFromPath, highlightCode } from "@earendil-works/pi-coding-agent";
import { PALETTE, paint, sanitizeTerminalLine, stripForcedBg } from "./ansi.ts";
import type { ToolCallRecord } from "./types.ts";

export { stripForcedBg };

const ANSI_SGR_RE = /\x1b\[[0-9;:]*m/;
const MAX_SYNTAX_HIGHLIGHT_LINES = 1200;

const MAGENTA = "\x1b[35m";
const DIM_MAGENTA = "\x1b[2;35m";

const LANG_ALIASES: Record<string, string> = {
	ts: "typescript",
	tsx: "typescript",
	mts: "typescript",
	cts: "typescript",
	js: "javascript",
	jsx: "javascript",
	mjs: "javascript",
	cjs: "javascript",
	jsonc: "json",
	jsonl: "json",
	ndjson: "json",
	md: "markdown",
	mdx: "markdown",
	yml: "yaml",
	sh: "bash",
	zsh: "bash",
	ksh: "bash",
	shell: "bash",
	py: "python",
	rs: "rust",
	rb: "ruby",
	el: "lisp",
	elisp: "lisp",
	org: "markdown",
	svelte: "html",
	vue: "html",
	astro: "html",
	proto: "protobuf",
	tf: "hcl",
	fish: "bash",
	ps1: "powershell",
	hs: "haskell",
	ex: "elixir",
	exs: "elixir",
	conf: "ini",
	cfg: "ini",
	env: "ini",
	patch: "diff",
};

const KNOWN_TEXT_LANGS = new Set([
	"typescript",
	"javascript",
	"json",
	"markdown",
	"yaml",
	"toml",
	"bash",
	"python",
	"rust",
	"go",
	"ruby",
	"java",
	"kotlin",
	"swift",
	"c",
	"cpp",
	"csharp",
	"css",
	"scss",
	"html",
	"xml",
	"sql",
	"nix",
	"lua",
	"php",
	"dockerfile",
	"makefile",
	"ini",
	"diff",
	"graphql",
	"zig",
	"lisp",
	"protobuf",
	"hcl",
	"powershell",
	"haskell",
	"elixir",
	"scala",
	"r",
	"vim",
]);

function normalizeLanguage(raw: string | undefined): string | undefined {
	if (!raw) return undefined;
	const lower = raw.trim().toLowerCase();
	if (!lower) return undefined;
	const mapped = LANG_ALIASES[lower] ?? lower;
	return KNOWN_TEXT_LANGS.has(mapped) ? mapped : undefined;
}

function languageFromFilePath(candidate: string | undefined): string | undefined {
	if (!candidate) return undefined;
	// Strip line/range suffixes like "prompt-input.ts (151-689)" or "foo.ts:12:4"
	const cleaned = candidate
		.trim()
		.replace(/^["'`]|["'`]$/g, "")
		.replace(/\s*\([^)]*\)\s*$/, "")
		.replace(/:\d+(?::\d+)?$/, "");
	if (!cleaned) return undefined;
	try {
		const lang = normalizeLanguage(getLanguageFromPath(cleaned));
		if (lang) return lang;
	} catch {
		// fall through to extension check
	}
	const base = cleaned.split(/[\\/]/).pop() ?? cleaned;
	const baseLower = base.toLowerCase();
	if (baseLower === "makefile") return "makefile";
	if (baseLower === "dockerfile") return "dockerfile";
	const dot = baseLower.lastIndexOf(".");
	if (dot > 0 && dot < baseLower.length - 1) {
		return normalizeLanguage(baseLower.slice(dot + 1));
	}
	return undefined;
}

/** Normalize CRLF and resolve bare-CR progress overwrites so raw \r never corrupts borders. */
function normalizeRawOutputText(text: string): string {
	if (!text.includes("\r")) return text;
	return text
		.replace(/\r\n/g, "\n")
		.split("\n")
		.map((line) => {
			if (!line.includes("\r")) return line;
			const parts = line.split("\r");
			for (let i = parts.length - 1; i >= 0; i--) {
				if (parts[i]!.length > 0) return parts[i]!;
			}
			return "";
		})
		.join("\n");
}

function tryPiHighlightCode(code: string, lang?: string): string[] | null {
	try {
		const lines = highlightCode(code, lang).map((l) => sanitizeTerminalLine(stripForcedBg(l)));
		if (lines.some((l) => ANSI_SGR_RE.test(l))) {
			return lines;
		}
		return null;
	} catch {
		return null;
	}
}

const JSON_TOKEN_RE =
	/("(?:\\.|[^"\\])*"\s*:)|("(?:\\.|[^"\\])*")|(-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?\b)|\b(true|false)\b|\b(null)\b|([{}[\],:])/g;

function highlightJsonLine(line: string): string {
	if (!line) return "";
	let out = "";
	let lastIdx = 0;
	JSON_TOKEN_RE.lastIndex = 0;
	let m: RegExpExecArray | null;
	while ((m = JSON_TOKEN_RE.exec(line)) !== null) {
		if (m.index > lastIdx) {
			out += line.slice(lastIdx, m.index);
		}
		if (m[1]) {
			const colonIdx = m[1].lastIndexOf(":");
			const key = m[1].slice(0, colonIdx);
			const rest = m[1].slice(colonIdx);
			out += `${paint(key, PALETTE.info)}${paint(rest, PALETTE.inkMuted)}`;
		} else if (m[2]) {
			out += paint(m[2], PALETTE.success);
		} else if (m[3]) {
			out += paint(m[3], PALETTE.accent);
		} else if (m[4]) {
			out += paint(m[4], MAGENTA);
		} else if (m[5]) {
			out += paint(m[5], DIM_MAGENTA);
		} else if (m[6]) {
			out += paint(m[6], PALETTE.inkMuted);
		}
		lastIdx = JSON_TOKEN_RE.lastIndex;
	}
	if (lastIdx < line.length) {
		out += line.slice(lastIdx);
	}
	return out;
}

export function highlightJsonLines(json: string): string[] {
	const rawLines = json.split("\n");
	if (rawLines.length <= MAX_SYNTAX_HIGHLIGHT_LINES) {
		const piHighlighted = tryPiHighlightCode(json, "json");
		if (piHighlighted) return piHighlighted;
	}
	return rawLines.map(highlightJsonLine);
}

const CODE_TOKEN_RE =
	/(\/\/.*$|#.*$)|("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`)|\b(import|export|from|const|let|var|function|async|await|return|if|else|for|while|switch|case|break|continue|class|interface|type|extends|implements|new|try|catch|finally|throw|typeof|instanceof|in|of|def|elif|pass|with|as|fn|pub|struct|enum|impl|match|mut|mod|use|package|func|go|defer|select|chan)\b|\b(true|false|null|undefined|None|True|False|self|this|super|void|string|number|boolean|unknown|never|any)\b|\b(\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)\b/g;

function highlightCodeLineFallback(line: string, allowReadPrefix = true): string {
	// Keep leading read-tool line numbers subtly dimmed
	const lnMatch = allowReadPrefix ? line.match(/^(\s*\d+[:|│]\s?)(.*)$/) : null;
	const prefix = lnMatch ? paint(lnMatch[1]!, PALETTE.inkMuted) : "";
	const body = lnMatch ? lnMatch[2]! : line;

	let out = "";
	let lastIdx = 0;
	CODE_TOKEN_RE.lastIndex = 0;
	let m: RegExpExecArray | null;
	while ((m = CODE_TOKEN_RE.exec(body)) !== null) {
		if (m.index > lastIdx) {
			out += body.slice(lastIdx, m.index);
		}
		if (m[1]) {
			out += paint(m[1], PALETTE.inkMuted, PALETTE.italic);
		} else if (m[2]) {
			out += paint(m[2], PALETTE.success);
		} else if (m[3]) {
			out += paint(m[3], MAGENTA);
		} else if (m[4]) {
			out += paint(m[4], PALETTE.info);
		} else if (m[5]) {
			out += paint(m[5], PALETTE.accent);
		}
		lastIdx = CODE_TOKEN_RE.lastIndex;
	}
	if (lastIdx < body.length) {
		out += body.slice(lastIdx);
	}
	return prefix + out;
}

function looksLikeUnifiedDiff(toolName: string, text: string): boolean {
	const lower = toolName.toLowerCase();
	if (lower === "edit" || lower === "edit_file" || lower.endsWith("_edit")) {
		if (/^(?:@@ |diff --git |--- |\+\+\+ |[+-])/m.test(text)) return true;
	}
	if (/^diff --git /m.test(text) || /^@@\s+-\d+/m.test(text)) return true;
	if (/^---\s+a\//m.test(text) && /^\+\+\+\s+b\//m.test(text)) return true;
	return false;
}

export function highlightDiffLines(text: string): string[] {
	return text.split("\n").map((line) => {
		if (line.startsWith("diff --git ") || line.startsWith("index ")) {
			return paint(line, PALETTE.info, PALETTE.bold);
		}
		if (line.startsWith("--- ") || line.startsWith("+++ ")) {
			return paint(line, PALETTE.accent, PALETTE.bold);
		}
		if (line.startsWith("@@")) {
			return paint(line, PALETTE.info);
		}
		if (line.startsWith("+")) {
			return paint(line, PALETTE.success);
		}
		if (line.startsWith("-")) {
			return paint(line, PALETTE.danger);
		}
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

	const fromDirect = languageFromFilePath(directPath);
	if (fromDirect) return fromDirect;

	const fromTarget = languageFromFilePath(tool.target);
	if (fromTarget) return fromTarget;

	// For bash commands inspecting a single source file (cat/sed/head/tail/nl/bat), infer its language
	const cmd = typeof args?.command === "string" ? args.command : undefined;
	if (cmd) {
		const cmdMatch = cmd.match(
			/\b(?:cat|sed|head|tail|nl|bat)\b[^|;&]*\s+["']?([^\s"';|&>]+\.[a-zA-Z0-9]{1,8})["']?/,
		);
		if (cmdMatch?.[1]) {
			const fromCmd = languageFromFilePath(cmdMatch[1]);
			if (fromCmd) return fromCmd;
		}
	}

	return undefined;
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
const TRUNCATION_FOOTER_RE =
	/^\[(?:\d+ more lines in file\.|Full output:|\.\.\.\s*truncated)/;

function highlightGenericTerminalLine(line: string): string {
	if (!line) return "";
	if (ANSI_SGR_RE.test(line)) return stripForcedBg(line);

	const trimmed = line.trim();
	if (BANNER_RE.test(trimmed)) {
		return paint(line, PALETTE.info, PALETTE.bold);
	}
	if (TRUNCATION_FOOTER_RE.test(trimmed)) {
		return paint(line, PALETTE.inkMuted, PALETTE.italic);
	}
	if (line.startsWith("@@") && line.includes("@@", 2)) {
		return paint(line, PALETTE.info);
	}
	if (ERROR_LINE_RE.test(line)) {
		return paint(line, PALETTE.danger);
	}
	if (WARN_LINE_RE.test(line)) {
		return paint(line, PALETTE.accent);
	}
	if (PASS_LINE_RE.test(line)) {
		return paint(line, PALETTE.success);
	}

	const locMatch = line.match(FILE_LOC_RE);
	if (locMatch) {
		const body = locMatch[3]!;
		const hlBody = body ? highlightCodeLineFallback(body) : "";
		return `${paint(locMatch[1]!, PALETTE.info)}:${paint(locMatch[2]!, PALETTE.accent)}:${hlBody}`;
	}

	const lnMatch = line.match(LINE_NUM_RE);
	if (lnMatch) {
		const body = lnMatch[2]!;
		return `${paint(lnMatch[1]!, PALETTE.inkMuted)}${body ? highlightCodeLineFallback(body) : ""}`;
	}

	const envMatch = line.match(ENV_ASSIGN_RE);
	if (envMatch) {
		return `${paint(envMatch[1]!, PALETTE.info)}${paint("=", PALETTE.inkMuted)}${paint(envMatch[2]!, PALETTE.success)}`;
	}

	const gitStat = line.match(GIT_SHORT_STATUS_RE);
	if (gitStat && gitStat[1]!.trim().length > 0 && /[./]/.test(gitStat[2]!)) {
		const st = gitStat[1]!;
		const stColor = st.includes("?") || st.includes("A")
			? PALETTE.success
			: st.includes("D")
				? PALETTE.danger
				: PALETTE.accent;
		return `${paint(st, stColor, PALETTE.bold)} ${paint(gitStat[2]!, PALETTE.info)}`;
	}

	if (trimmed.startsWith("ℹ ")) {
		return paint(line, PALETTE.info);
	}
	if (/^at\s+.+\(.+:\d+:\d+\)$/.test(trimmed)) {
		return paint(line, PALETTE.inkMuted);
	}
	const diffStat = line.match(/^(\s*[^|\s][^|]*?)(\|\s*\d+\s*)(\+*)(-*)$/);
	if (diffStat && (diffStat[3] || diffStat[4])) {
		return `${paint(diffStat[1]!, PALETTE.info)}${paint(diffStat[2]!, PALETTE.inkMuted)}${paint(diffStat[3]!, PALETTE.success)}${paint(diffStat[4]!, PALETTE.danger)}`;
	}

	const kvMatch = line.match(KV_HEADER_RE);
	if (kvMatch && !trimmed.startsWith("http://") && !trimmed.startsWith("https://")) {
		const val = kvMatch[2] ?? "";
		return `${paint(`${kvMatch[1]!}:`, PALETTE.info, PALETTE.bold)}${val}`;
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
	if (ansiLines === 0) return false;
	if (nonEmpty <= 4) return true;
	return ansiLines >= 3 && ansiLines / nonEmpty >= 0.25;
}

function looksLikeJsonBlock(text: string): boolean {
	const trimmed = text.trim();
	if (!trimmed) return false;
	const startsJson = trimmed.startsWith("{") || trimmed.startsWith("[");
	if (!startsJson) return false;
	if (
		(trimmed.startsWith("{") && trimmed.endsWith("}")) ||
		(trimmed.startsWith("[") && trimmed.endsWith("]"))
	) {
		try {
			JSON.parse(trimmed);
			return true;
		} catch {
			// Fall through to truncated-JSON check
		}
	}
	// Truncated pretty-printed JSON (e.g. from read with limit or truncated codemode output)
	const lines = trimmed.split("\n").slice(0, 25);
	let keyLines = 0;
	for (const l of lines) {
		if (/^\s*"(?:\\.|[^"\\])*"\s*:/.test(l)) keyLines++;
	}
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

function sniffCodeLanguage(lines: readonly string[]): string | undefined {
	const sample = lines.filter((l) => l.trim().length > 0).slice(0, 45);
	if (sample.length === 0) return undefined;

	const first = sample[0]!.trim();
	if (first.startsWith("#!")) {
		if (/python/i.test(first)) return "python";
		if (/node|deno|bun/i.test(first)) return "javascript";
		if (/(?:ba|z|a|da|k)?sh\b/i.test(first)) return "bash";
	}

	let tsScore = 0;
	let pyScore = 0;
	let rustScore = 0;
	let goScore = 0;
	let mdScore = 0;

	for (const raw of sample) {
		const t = raw.trim();
		if (/^(?:import|export)\s+/.test(t)) tsScore += 3;
		if (/\b(?:interface|type)\s+[A-Z]\w*/.test(t)) tsScore += 3;
		if (/^(?:const|let|var|async\s+function|function|class)\s+\w+/.test(t)) tsScore += 2;
		if (/=>\s*[{(]?/.test(t) || /^\}\s*(?:else|catch|finally)\b/.test(t)) tsScore += 1;
		if (/\b(?:private|public|protected|readonly)\s+\w+/.test(t)) tsScore += 2;
		if (/^(?:return|throw|await|if|for|while)\b.*[;{]$/.test(t)) tsScore += 1;
		if (/^\/\/\s/.test(t)) tsScore += 1;
		if (/^[a-zA-Z_$][\w$.]*\([^)]*\);$/.test(t)) tsScore += 1;

		if (/^(?:def|async\s+def)\s+\w+\s*\(.*\)\s*(?:->.*)?:$/.test(t)) pyScore += 3;
		if (/^from\s+[\w.]+\s+import\s+/.test(t)) pyScore += 3;
		if (/^(?:elif|except|finally):/.test(t)) pyScore += 2;

		if (/^(?:pub\s+)?(?:async\s+)?fn\s+\w+/.test(t)) rustScore += 3;
		if (/^(?:pub\s+)?(?:struct|enum|trait|impl)\s+/.test(t)) rustScore += 3;
		if (/^use\s+[\w:]+;/.test(t)) rustScore += 2;

		if (/^package\s+\w+$/.test(t)) goScore += 3;
		if (/^func\s+(?:\([^)]+\)\s*)?\w+\(/.test(t)) goScore += 3;
		if (/:=/.test(t)) goScore += 1;

		if (/^#{1,6}\s+\S/.test(t)) mdScore += 2;
		if (/^```[a-zA-Z0-9_-]*$/.test(t)) mdScore += 2;
		if (/^\|\s*---/.test(t)) mdScore += 2;
	}

	const best = [
		{ lang: "typescript", score: tsScore },
		{ lang: "python", score: pyScore },
		{ lang: "rust", score: rustScore },
		{ lang: "go", score: goScore },
		{ lang: "markdown", score: mdScore },
	].sort((a, b) => b.score - a.score)[0]!;

	return best.score >= 4 ? best.lang : undefined;
}

function highlightCodeWithPiOrFallback(text: string, lang: string): string[] {
	if (lang === "json") return highlightJsonLines(text);
	if (lang === "diff") return highlightDiffLines(text);

	const rawLines = text.split("\n");
	if (rawLines.length <= MAX_SYNTAX_HIGHLIGHT_LINES) {
		const piHighlighted = tryPiHighlightCode(text, lang);
		if (piHighlighted) return piHighlighted;
	}
	return rawLines.map((l) => sanitizeTerminalLine(highlightCodeLineFallback(l)));
}

function highlightTextBlock(
	text: string,
	hintLang: string | undefined,
	toolName: string,
	toolStatus?: ToolCallRecord["status"],
): string[] {
	if (!text) return [];
	const rawLines = text.split("\n");

	// Detach trailing truncation metadata line (e.g. "[120 more lines in file...]") so JSON/code detection succeeds
	let footerLine: string | undefined;
	let bodyLines = rawLines;
	let lastNonEmpty = rawLines.length - 1;
	while (lastNonEmpty >= 0 && rawLines[lastNonEmpty]!.trim() === "") lastNonEmpty--;
	if (lastNonEmpty > 0 && TRUNCATION_FOOTER_RE.test(rawLines[lastNonEmpty]!.trim())) {
		footerLine = rawLines[lastNonEmpty]!;
		bodyLines = rawLines.slice(0, lastNonEmpty);
	}
	const bodyText = bodyLines.join("\n");

	const appendFooter = (out: string[]): string[] => {
		if (footerLine !== undefined) {
			out.push(paint(sanitizeTerminalLine(footerLine), PALETTE.inkMuted, PALETTE.italic));
		}
		return out;
	};

	// Preserve output that is predominantly pre-styled ANSI (unless it's a source file read with an explicit language)
	if (!hintLang && isPredominantlyAnsiStyled(bodyLines)) {
		return appendFooter(bodyLines.map((l) => sanitizeTerminalLine(stripForcedBg(l))));
	}

	if (looksLikeUnifiedDiff(toolName, bodyText)) {
		return appendFooter(highlightDiffLines(bodyText).map(sanitizeTerminalLine));
	}

	if (looksLikeJsonBlock(bodyText)) {
		return appendFooter(highlightJsonLines(bodyText).map(sanitizeTerminalLine));
	}

	if (looksLikeJsonLines(bodyLines)) {
		return appendFooter(bodyLines.map((l) => sanitizeTerminalLine(highlightJsonLine(l))));
	}

	const lang = hintLang ?? sniffCodeLanguage(bodyLines);
	if (lang) {
		return appendFooter(highlightCodeWithPiOrFallback(bodyText, lang));
	}

	if (toolStatus === "error") {
		return appendFooter(
			bodyLines.map((line) => (line ? paint(sanitizeTerminalLine(line), PALETTE.danger) : "")),
		);
	}

	return appendFooter(bodyLines.map((l) => sanitizeTerminalLine(highlightGenericTerminalLine(l))));
}

function isCodemodeTool(name: string): boolean {
	const lower = name.toLowerCase();
	return lower === "codemode" || lower.endsWith("_codemode");
}

const CODEMODE_SECTION_RE = /^==>\s+text\s+\d+\/\d+\s+<==$/;
const SECTION_LABEL_RE = /^([^\n]{1,90}):$/;

function highlightCodemodeSection(sectionText: string, toolName: string): string[] {
	if (!sectionText) return [];
	const lines = sectionText.split("\n");
	const first = lines[0] ?? "";
	const labelMatch = first.match(SECTION_LABEL_RE);

	// Recognize labeled sections like "ansi.ts:", "prompt-input.ts (151-689):", "PACKAGE.JSON:", "ENV:"
	if (labelMatch && lines.length > 1) {
		const labelText = labelMatch[1]!.trim();
		const inferredLang = languageFromFilePath(labelText);
		const body = lines.slice(1).join("\n");
		const headerLine = paint(sanitizeTerminalLine(first), PALETTE.info, PALETTE.bold);
		return [headerLine, ...highlightTextBlock(body, inferredLang, toolName)];
	}

	return highlightTextBlock(sectionText, undefined, toolName);
}

function highlightCodemodeOutput(tool: ToolCallRecord, text: string): string[] {
	const lines = text.split("\n");
	const out: string[] = [];
	let idx = 0;

	// Highlight leading codemode envelope lines ("Script completed", "Wall time ...", "Output:")
	while (idx < lines.length) {
		const line = lines[idx]!;
		const trimmed = line.trim();
		if (trimmed === "Script completed") {
			out.push(paint(line, PALETTE.success, PALETTE.bold));
			idx++;
			continue;
		}
		if (trimmed === "Script failed") {
			out.push(paint(line, PALETTE.danger, PALETTE.bold));
			idx++;
			continue;
		}
		if (trimmed.startsWith("Wall time ") || trimmed.startsWith("Total output lines:")) {
			out.push(paint(line, PALETTE.inkMuted));
			idx++;
			continue;
		}
		if (trimmed.startsWith("Warning:")) {
			out.push(paint(line, PALETTE.accent));
			idx++;
			continue;
		}
		if (trimmed === "Output:") {
			out.push(paint(line, PALETTE.info, PALETTE.bold));
			idx++;
			continue;
		}
		if (trimmed === "" && out.length > 0) {
			out.push("");
			idx++;
			continue;
		}
		break;
	}

	const restLines = lines.slice(idx);
	if (restLines.length === 0) return out;

	// Split multi-section codemode outputs ("==> text 1/N <==") so each section gets its own language/JSON/diff highlighting
	const hasSections = restLines.some((l) => CODEMODE_SECTION_RE.test(l.trim()));
	if (!hasSections) {
		out.push(...highlightCodemodeSection(restLines.join("\n"), tool.name));
		return out;
	}

	let buf: string[] = [];
	const flushBuf = () => {
		if (buf.length === 0) return;
		out.push(...highlightCodemodeSection(buf.join("\n"), tool.name));
		buf = [];
	};

	for (const line of restLines) {
		if (CODEMODE_SECTION_RE.test(line.trim())) {
			flushBuf();
			out.push(paint(sanitizeTerminalLine(line), PALETTE.info, PALETTE.bold));
		} else {
			buf.push(line);
		}
	}
	flushBuf();
	return out;
}

/**
 * Colorize tool JSON arguments for the Raw transcript tab using terminal-native ANSI.
 */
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

export function detectCodeLanguageFromPath(filePath: string | undefined): string | undefined {
	if (!filePath) return undefined;
	const cleaned = filePath
		.trim()
		.replace(/^["'`]|["'`]$/g, "")
		.replace(/\s*\([^)]*\)\s*$/, "")
		.replace(/:\d+(?::\d+)?$/, "");
	if (!cleaned) return undefined;
	try {
		const piLang = getLanguageFromPath(cleaned)?.trim().toLowerCase();
		if (piLang) {
			const mapped = LANG_ALIASES[piLang] ?? piLang;
			if (mapped && mapped !== "diff") return mapped;
		}
	} catch {
		// fall through to extension lookup
	}
	const fallback = languageFromFilePath(cleaned);
	return fallback && fallback !== "diff" ? fallback : undefined;
}

const MAX_HIGHLIGHT_CACHE_ENTRIES = 128;
const MAX_HIGHLIGHT_CACHE_CHARS = 200_000;
const highlightBlockCache = new Map<string, string[]>();

function cacheGet(key: string): string[] | undefined {
	const hit = highlightBlockCache.get(key);
	if (!hit) return undefined;
	// Refresh LRU recency
	highlightBlockCache.delete(key);
	highlightBlockCache.set(key, hit);
	return hit;
}

function cacheSet(key: string, value: string[]): void {
	if (highlightBlockCache.has(key)) {
		highlightBlockCache.delete(key);
	} else if (highlightBlockCache.size >= MAX_HIGHLIGHT_CACHE_ENTRIES) {
		const oldest = highlightBlockCache.keys().next().value;
		if (oldest !== undefined) highlightBlockCache.delete(oldest);
	}
	highlightBlockCache.set(key, value);
}

/**
 * Syntax-highlights an array of source lines for the given file path.
 * Uses Pi's theme-aware highlightCode() when initialized, falling back cleanly
 * to adaptive terminal-native token highlighting (JSON / generic code).
 * Returns null if no code language is detected for the path.
 */
export function highlightCodeLinesForPath(
	filePath: string | undefined,
	rawLines: readonly string[],
): string[] | null {
	const lang = detectCodeLanguageFromPath(filePath);
	if (!lang) return null;
	if (rawLines.length === 0) return [];

	const cleaned = rawLines.map(cleanSourceLineForHighlighting);
	const joined = cleaned.join("\n");
	const cacheable = joined.length <= MAX_HIGHLIGHT_CACHE_CHARS;

	const fitLength = (lines: string[]): string[] => {
		if (lines.length === cleaned.length) return lines;
		if (lines.length > cleaned.length) return lines.slice(0, cleaned.length);
		const padded = [...lines];
		while (padded.length < cleaned.length) padded.push(cleaned[padded.length]!);
		return padded;
	};

	if (lang === "json") {
		const jsonKey = `json\0${joined}`;
		if (cacheable) {
			const cached = cacheGet(jsonKey);
			if (cached) return cached;
		}
		const out = fitLength(
			cleaned.map((l) => stripForcedBg(sanitizeTerminalLine(highlightJsonLine(l)))),
		);
		if (cacheable) cacheSet(jsonKey, out);
		return out;
	}

	const piKey = `pi\0${lang}\0${joined}`;
	if (cacheable) {
		const cached = cacheGet(piKey);
		if (cached) return cached;
	}

	if (cleaned.length <= MAX_SYNTAX_HIGHLIGHT_LINES) {
		const piHighlighted = tryPiHighlightCode(joined, lang);
		if (piHighlighted) {
			const out = fitLength(piHighlighted);
			if (cacheable) cacheSet(piKey, out);
			return out;
		}
	}

	const fbKey = `fb\0${lang}\0${joined}`;
	if (cacheable) {
		const cached = cacheGet(fbKey);
		if (cached) return cached;
	}
	const out = fitLength(
		cleaned.map((l) => stripForcedBg(sanitizeTerminalLine(highlightCodeLineFallback(l, false)))),
	);
	if (cacheable) cacheSet(fbKey, out);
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

/**
 * Produces a noticeably brighter (on dark themes) or richer (on light themes)
 * variant of an RGB background SGR sequence for the active cursor/selected diff row.
 */
export function brightenDiffBg(bgAnsi: string): string {
	const m = bgAnsi.match(/\x1b\[48;2;(\d+);(\d+);(\d+)m/);
	if (!m) return bgAnsi;
	const r = Number(m[1]);
	const g = Number(m[2]);
	const b = Number(m[3]);
	const lum = 0.299 * r + 0.587 * g + 0.114 * b;
	if (lum < 128) {
		const nr = Math.min(255, Math.round(r * 1.45 + 10));
		const ng = Math.min(255, Math.round(g * 1.45 + 10));
		const nb = Math.min(255, Math.round(b * 1.45 + 10));
		return `\x1b[48;2;${nr};${ng};${nb}m`;
	}
	const nr = Math.max(0, Math.round(r - (255 - r) * 0.75 - 12));
	const ng = Math.max(0, Math.round(g - (255 - g) * 0.75 - 12));
	const nb = Math.max(0, Math.round(b - (255 - b) * 0.75 - 12));
	return `\x1b[48;2;${nr};${ng};${nb}m`;
}

export const DEFAULT_DIFF_ADD_CURSOR_BG = brightenDiffBg(DEFAULT_DIFF_ADD_BG);
export const DEFAULT_DIFF_DEL_CURSOR_BG = brightenDiffBg(DEFAULT_DIFF_DEL_BG);

/**
 * Resolves subtle green/red diff line highlight backgrounds (and brighter cursor-row
 * variants) from Pi's active Theme (adapting automatically to dark, light, and custom
 * Pi themes), with readable dark-safe defaults when no theme is provided.
 */
export function resolveDiffHighlightBg(theme?: {
	getBgAnsi?: (color: "toolSuccessBg" | "toolErrorBg" | "selectedBg") => string;
}): DiffHighlightBg {
	let addBg = "";
	let delBg = "";
	let cursorBg = "";
	if (theme?.getBgAnsi) {
		try {
			addBg = theme.getBgAnsi("toolSuccessBg") ?? "";
		} catch {
			addBg = "";
		}
		try {
			delBg = theme.getBgAnsi("toolErrorBg") ?? "";
		} catch {
			delBg = "";
		}
		try {
			cursorBg = theme.getBgAnsi("selectedBg") ?? "";
		} catch {
			cursorBg = "";
		}
	}
	const resolvedAdd = addBg || DEFAULT_DIFF_ADD_BG;
	const resolvedDel = delBg || DEFAULT_DIFF_DEL_BG;
	return {
		addBg: resolvedAdd,
		delBg: resolvedDel,
		addCursorBg: brightenDiffBg(resolvedAdd),
		delCursorBg: brightenDiffBg(resolvedDel),
		cursorBg: cursorBg || DEFAULT_DIFF_CURSOR_BG,
	};
}

/**
 * Applies a continuous background tint underneath an already-padded ANSI-styled diff row
 * (re-applying the background after any internal SGR reset so syntax colors stay intact
 * with zero gaps, and terminating with \x1b[0m so the tint never bleeds past the row/half).
 */
export function applyDiffRowBg(styledPaddedText: string, bgAnsi: string): string {
	if (!bgAnsi) return styledPaddedText;
	const reapplied = styledPaddedText.replace(/\x1b\[([0-9;:]*)m/g, (seq, params: string) => {
		if (params === "" || params === "0" || params === "49") {
			return `${seq}${bgAnsi}`;
		}
		const parts = params.split(";");
		if (parts.includes("0") || parts.includes("49")) {
			return `${seq}${bgAnsi}`;
		}
		return seq;
	});
	return `${bgAnsi}${reapplied}\x1b[0m`;
}

export interface DiffHighlightLineInput {
	kind: "hunk" | "ctx" | "add" | "del";
	text: string;
}

function stripDiffLineSigil(text: string, kind: "ctx" | "add" | "del"): string {
	if (kind === "add" && text.startsWith("+")) return text.slice(1);
	if (kind === "del" && text.startsWith("-")) return text.slice(1);
	if (kind === "ctx" && text.startsWith(" ")) return text.slice(1);
	return text;
}

/**
 * Syntax-highlights diff lines coherently per hunk by highlighting the OLD stream
 * (ctx + del) and NEW stream (ctx + add) separately so multiline comments/strings
 * never bleed across deleted and added code or across unrelated hunks.
 *
 * Returns an array aligned 1:1 with `lines`, containing ANSI-highlighted code
 * (without leading +/- sigil and with zero forced RGB backgrounds), or undefined
 * for hunk headers and unrecognized plain-text files.
 */
export function highlightDiffLinesForFile(
	filePath: string | undefined,
	lines: readonly DiffHighlightLineInput[],
): Array<string | undefined> {
	const result: Array<string | undefined> = new Array(lines.length).fill(undefined);
	if (lines.length === 0 || !detectCodeLanguageFromPath(filePath)) {
		return result;
	}

	const flushHunk = (start: number, end: number): void => {
		if (start >= end) return;
		const oldIndices: number[] = [];
		const oldTexts: string[] = [];
		const newIndices: number[] = [];
		const newTexts: string[] = [];

		for (let i = start; i < end; i++) {
			const dl = lines[i]!;
			if (dl.kind === "hunk") continue;
			const body = stripDiffLineSigil(dl.text, dl.kind);
			if (dl.kind === "del") {
				oldIndices.push(i);
				oldTexts.push(body);
			} else if (dl.kind === "add") {
				newIndices.push(i);
				newTexts.push(body);
			} else {
				oldIndices.push(i);
				oldTexts.push(body);
				newIndices.push(i);
				newTexts.push(body);
			}
		}

		if (oldTexts.length > 0) {
			const hlOld = highlightCodeLinesForPath(filePath, oldTexts);
			if (hlOld) {
				for (let k = 0; k < oldIndices.length; k++) {
					const idx = oldIndices[k]!;
					if (lines[idx]!.kind === "del" || result[idx] === undefined) {
						result[idx] = hlOld[k];
					}
				}
			}
		}

		if (newTexts.length > 0) {
			const hlNew = highlightCodeLinesForPath(filePath, newTexts);
			if (hlNew) {
				for (let k = 0; k < newIndices.length; k++) {
					const idx = newIndices[k]!;
					result[idx] = hlNew[k];
				}
			}
		}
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

export function highlightRawToolArgs(argsJson: string): string[] {
	if (!argsJson) return [];
	return highlightJsonLines(argsJson);
}

/**
 * Colorize tool output for the Raw transcript / Tools tab using terminal-native ANSI:
 * - Unpacks codemode envelopes & multi-section outputs so every section gets its own highlighting
 * - Preserves predominantly pre-styled ANSI terminal output (stripping forced RGB/256 backgrounds)
 * - Highlights unified diffs (green/red/cyan)
 * - Syntax-highlights JSON / JSONL / truncated JSON payloads
 * - Syntax-highlights code via path hints, bash file targets, section headers, or content sniffing
 * - Colors terminal diagnostics (errors, warnings, passes, file:line refs, env assignments, git status)
 */
export function highlightRawToolOutput(tool: ToolCallRecord, rawText: string): string[] {
	if (!rawText) return [];
	const text = normalizeRawOutputText(rawText);

	if (isCodemodeTool(tool.name) || /^Script (?:completed|failed)\n/.test(text)) {
		return highlightCodemodeOutput(tool, text);
	}

	const hintLang = resolveToolLanguage(tool);
	return highlightTextBlock(text, hintLang, tool.name, tool.status);
}
