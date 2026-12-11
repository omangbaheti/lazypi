import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { readGitSummary } from "../extensions/lazypi/git.ts";

function git(cwd: string, args: string[]): string {
	return execFileSync("git", args, {
		cwd,
		encoding: "utf8",
		env: {
			...process.env,
			GIT_AUTHOR_NAME: "LazyPi Test",
			GIT_AUTHOR_EMAIL: "test@lazypi.dev",
			GIT_COMMITTER_NAME: "LazyPi Test",
			GIT_COMMITTER_EMAIL: "test@lazypi.dev",
		},
	});
}

test("readGitSummary returns ALL modified, staged, deleted, renamed, and nested untracked files", async () => {
	const dir = mkdtempSync(join(tmpdir(), "lazypi-git-diff-"));
	try {
		git(dir, ["init", "-b", "main"]);
		writeFileSync(join(dir, "tracked.ts"), "export const a = 1;\nexport const b = 2;\n");
		writeFileSync(join(dir, "to-delete.ts"), "delete me\nline two\n");
		writeFileSync(join(dir, "old-name.ts"), "export const renamed = true;\n");
		git(dir, ["add", "."]);
		git(dir, ["commit", "-m", "initial"]);

		// 1. Modify tracked file (unstaged)
		writeFileSync(join(dir, "tracked.ts"), "export const a = 10;\nexport const b = 2;\nexport const c = 3;\n");
		// 2. Delete a tracked file
		unlinkSync(join(dir, "to-delete.ts"));
		// 3. Rename a tracked file (staged)
		git(dir, ["mv", "old-name.ts", "new-name.ts"]);
		// 4. Add a new staged file
		writeFileSync(join(dir, "staged-new.ts"), "export const staged = 1;\n");
		git(dir, ["add", "staged-new.ts"]);
		// 5. Add MULTIPLE untracked files inside a brand-new nested folder
		mkdirSync(join(dir, "nested", "deep"), { recursive: true });
		writeFileSync(join(dir, "nested", "one.ts"), "const one = 1;\n");
		writeFileSync(join(dir, "nested", "deep", "two.ts"), "const two = 2;\nconst three = 3;\n");

		const summary = await readGitSummary(dir);
		assert.equal(summary.branch, "main");
		assert.equal(summary.dirty, true);
		const diffs = summary.diffs ?? [];
		const byPath = new Map(diffs.map((d) => [d.path, d]));

		assert.equal(summary.modifiedFiles, 6, `expected all 6 files, got: ${diffs.map((d) => d.path).join(", ")}`);
		assert.ok(byPath.has("tracked.ts"));
		assert.equal(byPath.get("tracked.ts")?.status, "M");
		assert.equal(byPath.get("tracked.ts")?.added, 2);
		assert.equal(byPath.get("tracked.ts")?.removed, 1);

		assert.ok(byPath.has("to-delete.ts"));
		assert.equal(byPath.get("to-delete.ts")?.status, "D");
		assert.equal(byPath.get("to-delete.ts")?.removed, 2);

		assert.ok(byPath.has("new-name.ts"));
		assert.equal(byPath.get("new-name.ts")?.status, "R");

		assert.ok(byPath.has("staged-new.ts"));
		assert.equal(byPath.get("staged-new.ts")?.status, "A");
		assert.equal(byPath.get("staged-new.ts")?.added, 1);

		// Nested untracked files must EACH appear individually (-uall), not collapsed as "nested/"
		assert.ok(byPath.has("nested/one.ts"));
		assert.equal(byPath.get("nested/one.ts")?.status, "?");
		assert.equal(byPath.get("nested/one.ts")?.added, 1);

		assert.ok(byPath.has("nested/deep/two.ts"));
		assert.equal(byPath.get("nested/deep/two.ts")?.status, "?");
		assert.equal(byPath.get("nested/deep/two.ts")?.added, 2);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("readGitSummary works on an unborn branch with zero commits", async () => {
	const dir = mkdtempSync(join(tmpdir(), "lazypi-git-unborn-"));
	try {
		git(dir, ["init", "-b", "main"]);
		writeFileSync(join(dir, "staged.ts"), "export const s = 1;\n");
		git(dir, ["add", "staged.ts"]);
		writeFileSync(join(dir, "untracked.ts"), "export const u = 2;\n");

		const summary = await readGitSummary(dir);
		assert.equal(summary.branch, "main");
		assert.equal(summary.dirty, true);
		const paths = (summary.diffs ?? []).map((d) => d.path).sort();
		assert.deepEqual(paths, ["staged.ts", "untracked.ts"]);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
