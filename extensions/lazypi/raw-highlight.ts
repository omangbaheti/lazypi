import { getLanguageFromPath, highlightCode } from "@earendil-works/pi-coding-agent";
import { PALETTE, paint } from "./ansi.ts";
import type { ToolCallRecord } from "./types.ts";

const ANSI_SGR_RE = /\x1b\[[0-9;]*m/;
const FORCED_BG_RE = /\x1b\[48;(?:2;\d+;\d+;\d+|5;\d+)m/g;
const MAX_SYNTAX_HIGHLIGHT_LINES = 1200;

const MAGENTA = "\x1b[35m";
const DIM_MAGENTA = "\x1b[2;35m";

export function stripForcedBg(text: string): string {
	return text.includes("\x1b[48;") ? text.replace(FORCED_BG_RE, "") : text;
}

function tryPiHighlightCode(code: string, lang?: string): string[] | null {
	try {
		const lines = highlightCode(code, lang).map(stripForcedBg);
		if (lines.some((l) => ANSI_SGR_RE.test(l))) {
			return lines;
		}
		return null;
	} catch {
		return null;
	}
}

const JSON_TOKEN_RE =
	/("(?:\\.|[^"\\])*"\s*:)|("(?:\\.|[^"\\])*")|(-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?\b)|\b(true|false)\b|\b(null)\b|([{}\[\],:])/g;

function highlightJsonLine(line: string): string {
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

function highlightCodeLineFallback(line: string): string {
	// Keep leading read-tool line numbers subtly dimmed
	const lnMatch = line.match(/^(\s*\d+[:|│]\s?)(.*)$/);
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
	const candidatePath =
		(typeof args?.path === "string" && args.path) ||
		(typeof args?.Path === "string" && args.Path) ||
		(typeof args?.file_path === "string" && args.file_path) ||
		(tool.target && /\.[a-zA-Z0-9]{1,8}$/.test(tool.target) ? tool.target : undefined);

	if (candidatePath) {
		try {
			const lang = getLanguageFromPath(candidatePath);
			if (lang) return lang;
		} catch {
			// fall through to extension check
		}
		const ext = candidatePath.split(".").pop()?.toLowerCase();
		if (ext && /^[a-z0-9]+$/.test(ext)) return ext;
	}
	return undefined;
}

const FILE_LOC_RE = /^([\w./@~-]+\.[a-zA-Z0-9]{1,10}):(\d+(?::\d+)?):(.*)$/;
const LINE_NUM_RE = /^(\s*\d+[:|│])(.*)$/;
const BANNER_RE = /^(?:===.*===|==>.*<==|--- .* ---)$/;
const ERROR_LINE_RE =
	/(?:^|\s)(?:Error:|TypeError:|SyntaxError:|ReferenceError:|RangeError:|FAIL\b|ERR!|not ok\b|✗|✘|fatal:|panic:)/;
const WARN_LINE_RE = /(?:^|\s)(?:Warning:|WARN\b|⚠)/;
const PASS_LINE_RE = /(?:^|\s)(?:PASS\b|✓|✔|✔|ok \d+|Script completed)/;

function highlightGenericTerminalLine(line: string): string {
	if (!line) return "";
	if (ANSI_SGR_RE.test(line)) return stripForcedBg(line);

	const trimmed = line.trim();
	if (BANNER_RE.test(trimmed)) {
		return paint(line, PALETTE.info, PALETTE.bold);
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
		return `${paint(locMatch[1]!, PALETTE.info)}:${paint(locMatch[2]!, PALETTE.accent)}:${locMatch[3]!}`;
	}

	const lnMatch = line.match(LINE_NUM_RE);
	if (lnMatch) {
		return `${paint(lnMatch[1]!, PALETTE.inkMuted)}${lnMatch[2]!}`;
	}

	return line;
}

/**
 * Colorize tool JSON arguments for the Raw transcript tab using terminal-native ANSI.
 */
export function highlightRawToolArgs(argsJson: string): string[] {
	if (!argsJson) return [];
	return highlightJsonLines(argsJson);
}

/**
 * Colorize tool output for the Raw transcript / Tools tab using terminal-native ANSI:
 * - Preserves existing ANSI SGR color sequences (stripping only forced RGB/256 backgrounds)
 * - Highlights unified diffs (green/red/cyan)
 * - Syntax-highlights code from read/write tools via Pi's highlightCode (with ANSI fallback)
 * - Syntax-highlights JSON payloads
 * - Colors terminal diagnostics (errors, warnings, passes, file:line refs, banners)
 */
export function highlightRawToolOutput(tool: ToolCallRecord, text: string): string[] {
	if (!text) return [];
	if (ANSI_SGR_RE.test(text)) {
		return text.split("\n").map(stripForcedBg);
	}

	if (looksLikeUnifiedDiff(tool.name, text)) {
		return highlightDiffLines(text);
	}

	const trimmed = text.trim();
	if (
		(trimmed.startsWith("{") && trimmed.endsWith("}")) ||
		(trimmed.startsWith("[") && trimmed.endsWith("]"))
	) {
		try {
			JSON.parse(trimmed);
			return highlightJsonLines(text);
		} catch {
			// Not valid JSON; continue to language / terminal heuristics
		}
	}

	const lang = resolveToolLanguage(tool);
	if (lang) {
		const rawLines = text.split("\n");
		if (rawLines.length <= MAX_SYNTAX_HIGHLIGHT_LINES) {
			const piHighlighted = tryPiHighlightCode(text, lang);
			if (piHighlighted) return piHighlighted;
		}
		return rawLines.map(highlightCodeLineFallback);
	}

	if (tool.status === "error") {
		return text.split("\n").map((line) => (line ? paint(line, PALETTE.danger) : ""));
	}

	return text.split("\n").map(highlightGenericTerminalLine);
}
