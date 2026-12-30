import assert from "node:assert/strict"; import { writeFileSync } from "node:fs"; import { join } from "node:path"; import test from "node:test"; import { Linter } from "eslint"; import tsParser from "@typescript-eslint/parser";
import { lazypiCommentsPlugin } from "../eslint-rules/no-comments-ratchet.mjs"; import { loadKanbanBoard } from "../extensions/lazypi/org-kanban.ts"; import { withTempDir } from "./test-helpers.ts";

function runLint(code: string, filename: string, ratchetFiles: Record<string, number>) {
	return withTempDir("lazypi-ratchet-test-", (dir) => {
		const ratchetPath = join(dir, ".comment-ratchet.json"); writeFileSync(ratchetPath, JSON.stringify({ version: 1, files: ratchetFiles }, null, 2), "utf8"); const linter = new Linter({ cwd: dir, configType: "flat" });
		return linter.verify(
			code,
			[
				{
					files: ["**/*.ts"],
					linterOptions: { reportUnusedDisableDirectives: "off" },
					languageOptions: { parser: tsParser, ecmaVersion: "latest", sourceType: "module" },
					plugins: { lazypi: lazypiCommentsPlugin },
					rules: { "lazypi/no-comments-ratchet": ["error", { ratchetFile: ".comment-ratchet.json" }] },
				},
			] as any,
			{ filename: join(dir, filename) },
		);
	});
}

test("no-comments-ratchet bans non-exempt comments and exempts tooling directives", async () => {
	const clean = ["#!/usr/bin/env node", "// @ts-expect-error intentional", "// eslint-disable-next-line no-console", "/* v8 ignore next */", "export const value = 42;"].join("\n"); assert.deepEqual(await runLint(clean, "src/clean.ts", {}), []);
	const errs = await runLint(["// tautology comment", "export const value = 42;"].join("\n"), "src/dirty.ts", {}); assert.equal(errs.length, 1); assert.equal(errs[0].messageId, "disallowedComment");
});

test("no-comments-ratchet enforces per-file ceilings and requires tightening when comments drop", async () => {
	const twoComments = ["// first", "const a = 1;", "// second", "export const b = a + 1;"].join("\n"); assert.deepEqual(await runLint(twoComments, "src/legacy.ts", { "src/legacy.ts": 2 }), []); const threeComments = ["// first", "// second", "// third", "export const b = 2;"].join("\n");
	const overErrs = await runLint(threeComments, "src/legacy.ts", { "src/legacy.ts": 2 }); assert.equal(overErrs.length, 1); assert.equal(overErrs[0].messageId, "disallowedComment"); assert.equal(overErrs[0].line, 3);
	const looseErrs = await runLint(["// first", "export const b = 2;"].join("\n"), "src/legacy.ts", { "src/legacy.ts": 2 }); assert.equal(looseErrs.length, 1); assert.equal(looseErrs[0].messageId, "tightenRatchet");
});

test("tasks.org parses cleanly in Org-Kanban and tracks filed Excuse TODO cards", () => {
	const board = loadKanbanBoard({ cwd: process.cwd(), files: ["tasks.org"] }); assert.equal(board.warnings.length, 0); const todoCards = board.cards.filter((c) => c.status === "TODO");
	assert.ok(todoCards.length >= 13, `expected at least 13 Excuse TODO cards, found ${todoCards.length}`);
	assert.ok(todoCards.every((c) => c.tags.includes("techdebt")));
});
