import { existsSync, readFileSync } from "node:fs";
import { relative, resolve } from "node:path";

const DIRECTIVE_PATTERNS = [
	/^@ts-(expect-error|ignore|nocheck|check)\b/,
	/^\/\s*<reference\b/,
	/^eslint(-disable|-enable|\s|$)/,
	/^globals?\b/,
	/^(v8|c8|istanbul)\s+ignore\b/,
];

export function isExemptJsTsComment(comment) {
	if (!comment) return false;
	if (comment.type === "Shebang") return true;
	const value = String(comment.value ?? "").trim();
	return DIRECTIVE_PATTERNS.some((re) => re.test(value));
}

function loadRatchet(ratchetPath) {
	if (!existsSync(ratchetPath)) {
		return { files: {} };
	}
	try {
		const parsed = JSON.parse(readFileSync(ratchetPath, "utf8"));
		if (parsed && typeof parsed === "object" && parsed.files && typeof parsed.files === "object") {
			return parsed;
		}
	} catch {
		return { files: {} };
	}
	return { files: {} };
}

function normalizeRelPath(cwd, filename) {
	return relative(cwd, filename).replace(/\\/g, "/");
}

export const noCommentsRatchetRule = {
	meta: {
		type: "problem",
		docs: {
			description: "Ban non-exempt code comments using a per-file ratchet baseline.",
		},
		schema: [
			{
				type: "object",
				properties: {
					ratchetFile: { type: "string" },
				},
				additionalProperties: false,
			},
		],
		messages: {
			disallowedComment:
				"Non-exempt comment banned by ratchet ({{count}}/{{allowed}} in {{file}}). Delete tautologies/stale comments, file Excuses in tasks.org, or move Decision Records to docs/adr/.",
			tightenRatchet:
				"Comment count in {{file}} dropped from {{allowed}} to {{count}}. Tighten .comment-ratchet.json by running `npm run lint:comments:ratchet`.",
		},
	},
	create(context) {
		const options = context.options[0] ?? {};
		const cwd = context.cwd ?? process.cwd();
		const ratchetPath = resolve(cwd, options.ratchetFile ?? ".comment-ratchet.json");
		const filename = context.filename ?? context.getFilename();
		const relPath = normalizeRelPath(cwd, filename);
		const sourceCode = context.sourceCode ?? context.getSourceCode();

		return {
			"Program:exit"(node) {
				const ratchet = loadRatchet(ratchetPath);
				const allowed =
					typeof ratchet.files[relPath] === "number" && ratchet.files[relPath] >= 0
						? ratchet.files[relPath]
						: 0;
				const nonExempt = sourceCode
					.getAllComments()
					.filter((comment) => !isExemptJsTsComment(comment));
				const count = nonExempt.length;

				if (count > allowed) {
					for (const comment of nonExempt.slice(allowed)) {
						context.report({
							loc: comment.loc,
							messageId: "disallowedComment",
							data: {
								count: String(count),
								allowed: String(allowed),
								file: relPath,
							},
						});
					}
				} else if (count < allowed) {
					context.report({
						node,
						loc: { line: 1, column: 0 },
						messageId: "tightenRatchet",
						data: {
							count: String(count),
							allowed: String(allowed),
							file: relPath,
						},
					});
				}
			},
		};
	},
};

export const lazypiCommentsPlugin = {
	rules: {
		"no-comments-ratchet": noCommentsRatchetRule,
	},
};
