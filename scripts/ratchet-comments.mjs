import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";

const RATCHET_FILE = ".comment-ratchet.json";
const TARGET_DIRS = ["extensions", "tests", "emacs", "scripts", "eslint-rules"];
const ROOT_FILES = ["eslint.config.mjs"];

const JS_DIRECTIVE_PATTERNS = [
	/^\/\/\s*@ts-(expect-error|ignore|nocheck|check)\b/,
	/^\/\/\/\s*<reference\b/,
	/^\/\*\s*eslint(-disable|-enable|\s)/,
	/^\/\/\s*eslint-disable/,
	/^\/\*\s*globals?\b/,
	/^\/\/\s*(v8|c8|istanbul)\s+ignore\b/,
	/^\/\*\s*(v8|c8|istanbul)\s+ignore\b/,
];

function walkFiles(rootDir) {
	const out = [];
	for (const rel of ROOT_FILES) {
		const abs = resolve(rootDir, rel);
		if (existsSync(abs)) out.push(rel);
	}
	const visit = (dir) => {
		if (!existsSync(dir)) return;
		for (const ent of readdirSync(dir, { withFileTypes: true })) {
			if (ent.name === "node_modules" || ent.name === ".git" || ent.name === ".devenv") continue;
			const full = join(dir, ent.name);
			if (ent.isDirectory()) {
				visit(full);
			} else if (/\.(ts|tsx|js|mjs|cjs|el)$/.test(ent.name)) {
				out.push(relative(rootDir, full).replace(/\\/g, "/"));
			}
		}
	};
	for (const dir of TARGET_DIRS) {
		visit(resolve(rootDir, dir));
	}
	return out.sort();
}

export function scanJsTsComments(src) {
	const comments = [];
	const n = src.length;
	let i = 0;
	let line = 1;
	let prevToken = "expr";
	const templateStack = [];

	while (i < n) {
		const ch = src[i];
		const next = src[i + 1];
		if (ch === " " || ch === "\t" || ch === "\r" || ch === "\f" || ch === "\v") {
			i++;
			continue;
		}
		if (ch === "\n") {
			line++;
			i++;
			continue;
		}
		if (i === 0 && ch === "#" && next === "!") {
			const start = i;
			const startLine = line;
			while (i < n && src[i] !== "\n") i++;
			comments.push({ kind: "shebang", start, end: i, startLine, endLine: line, text: src.slice(start, i) });
			continue;
		}
		if (ch === "/" && next === "/") {
			const start = i;
			const startLine = line;
			i += 2;
			while (i < n && src[i] !== "\n") i++;
			comments.push({ kind: "line", start, end: i, startLine, endLine: line, text: src.slice(start, i) });
			continue;
		}
		if (ch === "/" && next === "*") {
			const start = i;
			const startLine = line;
			i += 2;
			while (i < n && !(src[i] === "*" && src[i + 1] === "/")) {
				if (src[i] === "\n") line++;
				i++;
			}
			if (i < n) i += 2;
			comments.push({ kind: "block", start, end: i, startLine, endLine: line, text: src.slice(start, i) });
			continue;
		}
		if (ch === "'" || ch === '"') {
			const quote = ch;
			i++;
			while (i < n && src[i] !== quote) {
				if (src[i] === "\\") {
					if (src[i + 1] === "\n") line++;
					i += 2;
				} else {
					if (src[i] === "\n") line++;
					i++;
				}
			}
			if (i < n) i++;
			prevToken = "value";
			continue;
		}
		if (ch === "`") {
			i++;
			while (i < n) {
				if (src[i] === "\\") {
					if (src[i + 1] === "\n") line++;
					i += 2;
				} else if (src[i] === "`") {
					i++;
					prevToken = "value";
					break;
				} else if (src[i] === "$" && src[i + 1] === "{") {
					i += 2;
					templateStack.push(0);
					prevToken = "expr";
					break;
				} else {
					if (src[i] === "\n") line++;
					i++;
				}
			}
			continue;
		}
		if (ch === "{") {
			if (templateStack.length > 0) templateStack[templateStack.length - 1]++;
			prevToken = "expr";
			i++;
			continue;
		}
		if (ch === "}") {
			if (templateStack.length > 0) {
				if (templateStack[templateStack.length - 1] === 0) {
					templateStack.pop();
					i++;
					while (i < n) {
						if (src[i] === "\\") {
							if (src[i + 1] === "\n") line++;
							i += 2;
						} else if (src[i] === "`") {
							i++;
							prevToken = "value";
							break;
						} else if (src[i] === "$" && src[i + 1] === "{") {
							i += 2;
							templateStack.push(0);
							prevToken = "expr";
							break;
						} else {
							if (src[i] === "\n") line++;
							i++;
						}
					}
					continue;
				}
				templateStack[templateStack.length - 1]--;
			}
			prevToken = "expr";
			i++;
			continue;
		}
		if (ch === "/" && prevToken === "expr") {
			let j = i + 1;
			let inClass = false;
			let closed = false;
			while (j < n && src[j] !== "\n") {
				if (src[j] === "\\") {
					j += 2;
					continue;
				}
				if (src[j] === "[") inClass = true;
				else if (src[j] === "]") inClass = false;
				else if (src[j] === "/" && !inClass) {
					closed = true;
					j++;
					break;
				}
				j++;
			}
			if (closed) {
				while (j < n && /[a-z]/i.test(src[j])) j++;
				i = j;
				prevToken = "value";
				continue;
			}
		}
		if (/[a-zA-Z_$]/.test(ch)) {
			const start = i;
			i++;
			while (i < n && /[a-zA-Z0-9_$]/.test(src[i])) i++;
			const word = src.slice(start, i);
			prevToken = [
				"return",
				"case",
				"throw",
				"in",
				"of",
				"typeof",
				"void",
				"delete",
				"new",
				"yield",
				"await",
				"else",
				"do",
			].includes(word)
				? "expr"
				: "value";
			continue;
		}
		if (/[0-9]/.test(ch)) {
			i++;
			while (i < n && /[0-9a-fA-FxXoObBn._]/.test(src[i])) i++;
			prevToken = "value";
			continue;
		}
		prevToken = ch === ")" || ch === "]" ? "value" : "expr";
		i++;
	}
	return comments;
}

export function scanElispComments(src) {
	const comments = [];
	const n = src.length;
	let i = 0;
	let line = 1;
	while (i < n) {
		const ch = src[i];
		if (ch === "\n") {
			line++;
			i++;
			continue;
		}
		if (ch === '"') {
			i++;
			while (i < n && src[i] !== '"') {
				if (src[i] === "\\") {
					if (src[i + 1] === "\n") line++;
					i += 2;
				} else {
					if (src[i] === "\n") line++;
					i++;
				}
			}
			if (i < n) i++;
			continue;
		}
		if (ch === "?") {
			i += src[i + 1] === "\\" ? 3 : 2;
			continue;
		}
		if (ch === ";") {
			const start = i;
			const startLine = line;
			while (i < n && src[i] !== "\n") i++;
			comments.push({ kind: "elisp", start, end: i, startLine, endLine: line, text: src.slice(start, i) });
			continue;
		}
		i++;
	}
	return comments;
}

export function isExemptComment(file, comment) {
	if (comment.kind === "shebang") return true;
	const text = comment.text.trim();
	if (file.endsWith(".el")) {
		if (comment.startLine === 1 && /lexical-binding/.test(text)) return true;
		if (/^;;;###autoload\b/.test(text)) return true;
		if (/^;;;\s*(Commentary:|Code:|.*ends here)/.test(text)) return true;
		if (/^;;\s*(Author|Version|Package-Requires|Keywords|URL|License):/.test(text)) return true;
		return false;
	}
	return JS_DIRECTIVE_PATTERNS.some((re) => re.test(text));
}

function loadRatchet(rootDir) {
	const path = resolve(rootDir, RATCHET_FILE);
	if (!existsSync(path)) {
		return {
			version: 1,
			description:
				"Per-file ceiling of non-exempt comments. Omitted files have a ceiling of 0. Lower ceilings with `npm run lint:comments:ratchet` as comments are deleted.",
			files: {},
		};
	}
	return JSON.parse(readFileSync(path, "utf8"));
}

function main() {
	const args = new Set(process.argv.slice(2));
	const rootDir = process.cwd();
	const ratchet = loadRatchet(rootDir);
	const files = walkFiles(rootDir);

	if (args.has("--check-elisp")) {
		const elFiles = files.filter((f) => f.endsWith(".el"));
		let errors = 0;
		for (const file of elFiles) {
			const src = readFileSync(resolve(rootDir, file), "utf8");
			const nonExempt = scanElispComments(src).filter((c) => !isExemptComment(file, c));
			const allowed = typeof ratchet.files[file] === "number" ? ratchet.files[file] : 0;
			if (nonExempt.length > allowed) {
				for (const c of nonExempt.slice(allowed)) {
					console.error(
						`${file}:${c.startLine}: error Non-exempt comment banned by ratchet (${nonExempt.length}/${allowed}).`,
					);
					errors++;
				}
			} else if (nonExempt.length < allowed) {
				console.error(
					`${file}:1: error Comment count dropped from ${allowed} to ${nonExempt.length}. Run \`npm run lint:comments:ratchet\`.`,
				);
				errors++;
			}
		}
		if (errors > 0) process.exit(1);
		return;
	}

	if (args.has("--update") || args.has("--init")) {
		const allowRaise = args.has("--init");
		const nextFiles = {};
		let raisedBlocked = 0;
		for (const file of files) {
			const src = readFileSync(resolve(rootDir, file), "utf8");
			const comments = file.endsWith(".el") ? scanElispComments(src) : scanJsTsComments(src);
			const count = comments.filter((c) => !isExemptComment(file, c)).length;
			const prev = typeof ratchet.files[file] === "number" ? ratchet.files[file] : 0;
			if (!allowRaise && count > prev) {
				console.error(
					`Refusing to raise ratchet for ${file} (${prev} -> ${count}). Delete the new comments or pass --init explicitly.`,
				);
				raisedBlocked++;
				if (prev > 0) nextFiles[file] = prev;
			} else if (count > 0) {
				nextFiles[file] = count;
			}
		}
		if (raisedBlocked > 0) process.exit(1);
		const payload = {
			version: 1,
			description: ratchet.description,
			files: nextFiles,
		};
		writeFileSync(resolve(rootDir, RATCHET_FILE), JSON.stringify(payload, null, 2) + "\n", "utf8");
		console.log(`Updated ${RATCHET_FILE}: ${Object.keys(nextFiles).length} file(s) with non-zero ceilings.`);
		return;
	}

	let totalNonExempt = 0;
	let totalExempt = 0;
	let totalCommentLines = 0;
	for (const file of files) {
		const src = readFileSync(resolve(rootDir, file), "utf8");
		const comments = file.endsWith(".el") ? scanElispComments(src) : scanJsTsComments(src);
		const seen = new Set();
		for (const c of comments) {
			if (isExemptComment(file, c)) {
				totalExempt++;
			} else {
				totalNonExempt++;
				for (let ln = c.startLine; ln <= c.endLine; ln++) seen.add(ln);
			}
		}
		totalCommentLines += seen.size;
	}
	console.log(
		JSON.stringify({
			filesScanned: files.length,
			nonExemptComments: totalNonExempt,
			exemptDirectives: totalExempt,
			nonExemptCommentLines: totalCommentLines,
		}),
	);
}

main();
