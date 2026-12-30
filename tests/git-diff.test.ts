import assert from "node:assert/strict"; import { execFileSync } from "node:child_process"; import { mkdirSync, unlinkSync, writeFileSync } from "node:fs"; import { join } from "node:path"; import test from "node:test"; import { visibleWidth } from "@earendil-works/pi-tui";
import { buildDiffFromToolCall, parseUnifiedDiff } from "../extensions/lazypi/checkpoints.ts"; import { renderDiffViewport } from "../extensions/lazypi/diff-view.ts"; import { DEFAULT_DIFF_ADD_BG, DEFAULT_DIFF_DEL_BG, highlightDiffLinesForFile } from "../extensions/lazypi/raw-highlight.ts";
import { captureAgentDiffSnapshot, captureHeadSha, captureTurnTreeSnapshot, diffTurnTreeSnapshots, parseMultiFileGitDiff, readGitSummary } from "../extensions/lazypi/git.ts"; import { wrapDiffLine } from "../extensions/lazypi/transcript-renderer.ts"; import { makeGitRepo, withTempDir } from "./test-helpers.ts";

function git(cwd: string, args: string[]): string {
	return execFileSync("git", args, {
		cwd,
		encoding: "utf8",
		env: { ...process.env, GIT_AUTHOR_NAME: "LazyPi Test", GIT_AUTHOR_EMAIL: "test@lazypi.dev", GIT_COMMITTER_NAME: "LazyPi Test", GIT_COMMITTER_EMAIL: "test@lazypi.dev" },
	});
}

test("readGitSummary returns ALL modified, staged, deleted, renamed, nested untracked, and huge (>128KB) untracked files", async () => {
	const dir = makeGitRepo({
		"tracked.ts": "export const a = 1;\nexport const b = 2;\n",
		"to-delete.ts": "delete me\nline two\n",
		"old-name.ts": "export const renamed = true;\n",
	});
	try {
		writeFileSync(join(dir, "tracked.ts"), "export const a = 10;\nexport const b = 2;\nexport const c = 3;\n"); unlinkSync(join(dir, "to-delete.ts")); git(dir, ["mv", "old-name.ts", "new-name.ts"]); writeFileSync(join(dir, "staged-new.ts"), "export const staged = 1;\n");
		git(dir, ["add", "staged-new.ts"]); mkdirSync(join(dir, "nested", "deep"), { recursive: true }); writeFileSync(join(dir, "nested", "one.ts"), "const one = 1;\n"); writeFileSync(join(dir, "nested", "deep", "two.ts"), "const two = 2;\nconst three = 3;\n");
		writeFileSync(join(dir, "huge.log"), `${"0123456789abcdef".repeat(4)}\n`.repeat(4000));
		const summary = await readGitSummary(dir); assert.equal(summary.branch, "main"); assert.equal(summary.dirty, true); const diffs = summary.diffs ?? []; const byPath = new Map(diffs.map((d) => [d.path, d]));
		assert.equal(summary.modifiedFiles, 7, `expected all 7 files, got: ${diffs.map((d) => d.path).join(", ")}`);
		assert.equal(byPath.get("tracked.ts")?.status, "M"); assert.equal(byPath.get("tracked.ts")?.added, 2); assert.equal(byPath.get("tracked.ts")?.removed, 1); assert.equal(byPath.get("to-delete.ts")?.status, "D"); assert.equal(byPath.get("to-delete.ts")?.removed, 2);
		assert.equal(byPath.get("new-name.ts")?.status, "R"); assert.equal(byPath.get("staged-new.ts")?.status, "A"); assert.equal(byPath.get("staged-new.ts")?.added, 1); assert.equal(byPath.get("nested/one.ts")?.status, "?"); assert.equal(byPath.get("nested/one.ts")?.added, 1);
		assert.equal(byPath.get("nested/deep/two.ts")?.status, "?"); assert.equal(byPath.get("nested/deep/two.ts")?.added, 2); const huge = byPath.get("huge.log"); assert.ok(huge, "huge.log should appear in diffs"); assert.equal(huge.status, "?");
		assert.ok(huge.lines.some((l) => l.text.includes("exceeds 128KB preview")), "should report 128KB preview truncation");
	} finally {
		execFileSync("rm", ["-rf", dir]);
	}
});

test("readGitSummary works on an unborn branch with zero commits", async () => {
	await withTempDir("lazypi-git-unborn-", async (dir) => {
		git(dir, ["init", "-b", "main"]); writeFileSync(join(dir, "staged.ts"), "export const s = 1;\n"); git(dir, ["add", "staged.ts"]); writeFileSync(join(dir, "untracked.ts"), "export const u = 2;\n"); const summary = await readGitSummary(dir); assert.equal(summary.branch, "main");
		assert.equal(summary.dirty, true); assert.deepEqual((summary.diffs ?? []).map((d) => d.path).sort(), ["staged.ts", "untracked.ts"]);
	});
});

test("parseUnifiedDiff extracts single real file line-number column from Pi edit diffs without duplicate 1..N numbers", () => {
	const piDiff = [" 142 const foo = 1;", "-143 const bar = 2;", "+143 const bar = 3;", " 144 ", "     ...", " 210 export const ok = true;"].join("\n"); const parsed = parseUnifiedDiff("src/foo.ts", piDiff); assert.equal(parsed.added, 1); assert.equal(parsed.removed, 1);
	assert.deepEqual(parsed.lines, [
		{ kind: "ctx", lineNo: 142, text: " const foo = 1;" },
		{ kind: "del", lineNo: 143, text: "-const bar = 2;" },
		{ kind: "add", lineNo: 143, text: "+const bar = 3;" },
		{ kind: "ctx", lineNo: 144, text: " " },
		{ kind: "hunk", text: "···" },
		{ kind: "ctx", lineNo: 210, text: " export const ok = true;" },
	]);
});

test("buildDiffFromToolCall resolves real file line numbers on disk and never fabricates 1..N when missing", async () => {
	await withTempDir("lazypi-edit-lines-", (dir) => {
		const target = join(dir, "sample.ts");
		const lines = Array.from({ length: 40 }, (_, i) => `export const v${i + 1} = ${i + 1};`);
		lines[29] = "export const v30 = 999;"; writeFileSync(target, lines.join("\n") + "\n"); const resolved = buildDiffFromToolCall("edit", { path: target, edits: [{ oldText: "export const v30 = 30;", newText: "export const v30 = 999;" }] }); assert.ok(resolved);
		assert.equal(resolved.lines.find((l) => l.kind === "del")?.lineNo, 30); assert.equal(resolved.lines.find((l) => l.kind === "add")?.lineNo, 30); const unknownFile = buildDiffFromToolCall("edit", { path: join(dir, "does-not-exist.ts"), oldText: "old()", newText: "new()" }); assert.ok(unknownFile);
		assert.equal(unknownFile.lines.find((l) => l.kind === "del")?.lineNo, undefined); assert.equal(unknownFile.lines.find((l) => l.kind === "add")?.lineNo, undefined);
	});
});

test("parseMultiFileGitDiff tracks real old/new line numbers and sanitizes CRLF in git and unified diffs", () => {
	const diffText = [
		"diff --git a/removed.ts b/removed.ts",
		"deleted file mode 100644",
		"--- a/removed.ts",
		"+++ /dev/null",
		"@@ -1,2 +0,0 @@",
		"-const a = 1;",
		"-const b = 2;",
		"diff --git a/shifted.ts b/shifted.ts",
		"--- a/shifted.ts",
		"+++ b/shifted.ts",
		"@@ -120,3 +145,3 @@",
		" const ctx = true;",
		"-const oldVal = 1;",
		"+const newVal = 2;",
	].join("\n");
	const parsed = parseMultiFileGitDiff(diffText); assert.equal(parsed.length, 2); assert.deepEqual(parsed[0]!.lines.filter((l) => l.kind === "del").map((l) => l.lineNo), [1, 2], "Deleted file lines must show real old-file line numbers (not 0)"); const shifted = parsed[1]!.lines;
	assert.equal(shifted.find((l) => l.kind === "ctx")?.lineNo, 145); assert.equal(shifted.find((l) => l.kind === "del")?.lineNo, 121); assert.equal(shifted.find((l) => l.kind === "add")?.lineNo, 146);

	const gitDiff = "diff --git a/a.ts b/a.ts\r\n@@ -1,1 +1,1 @@\r\n-old\r\n+new\r\n"; assert.equal(parseMultiFileGitDiff(gitDiff)[0]?.lines.some((l) => l.text.includes("\r")), false);
	assert.equal(parseUnifiedDiff("a.ts", "@@ -1,1 +1,1 @@\r\n-old\r\n+new\r\n").lines.some((l) => l.text.includes("\r")), false); assert.equal(wrapDiffLine({ kind: "add", lineNo: 1, text: "+const x = 1;\r" }, 40)[0]?.includes("\r"), false);
});

test("wrapDiffLine and renderDiffViewport wrap overflowing diff lines without clipping", () => {
	const strip = (s: string) => s.replace(/\x1b\[[0-9;?]*[a-zA-Z]/g, "");
	const longLine = "+const result = calculateSomethingVeryImportant(firstArgumentName, secondArgumentName, thirdArgumentName);"; const wrapped = wrapDiffLine({ kind: "add", lineNo: 143, text: longLine }, 44, 4); assert.ok(wrapped.length >= 3, "Long diff line must wrap across multiple rows");
	for (const row of wrapped) assert.equal(visibleWidth(row), 44); const combinedPlain = wrapped.map((r) => strip(r).trim()).join(" "); assert.ok(combinedPlain.includes("143")); assert.ok(combinedPlain.includes("thirdArgumentName);"), "No characters should be clipped offscreen");
	const res = renderDiffViewport({
		startX: 0,
		startY: 0,
		width: 72,
		height: 10,
		allFiles: [{ path: "src/long.ts", status: "M", added: 1, removed: 0, lines: [{ kind: "add", lineNo: 143, text: longLine }] }],
		ckptFiles: [],
		selectedCkpt: undefined,
		state: { diffScope: "all", diffSubFocus: "diff", diffFileIdx: 0, diffListScroll: 0, outputScroll: 0, diffFilesWidthRatio: 0.34, isOutputFocused: true },
		hitRegions: [],
	} as any);
	const plainViewport = strip(res.lines.join("\n")); assert.ok(plainViewport.includes("143"), "Real file line number should appear once"); assert.ok(plainViewport.includes("thirdArgumentName);"), "Wrapped tail must remain visible in viewport");
});

test("captureTurnTreeSnapshot + diffTurnTreeSnapshots preserve exact per-turn diffs even when git commit runs mid-turn", async () => {
	const dir = makeGitRepo({ "a.ts": "export const a = 1;\n", "b.ts": "export const b = 1;\n" });
	try {
		const pre1 = await captureTurnTreeSnapshot(dir); assert.ok(pre1, "Should capture pre-turn 1 tree snapshot"); writeFileSync(join(dir, "a.ts"), "export const a = 200;\n", "utf8"); const turn1Diffs = await diffTurnTreeSnapshots(dir, pre1!); assert.equal(turn1Diffs.length, 1);
		assert.equal(turn1Diffs[0]!.path, "a.ts"); assert.ok(turn1Diffs[0]!.lines.some((l) => l.text.includes("+export const a = 200;"))); const pre2 = await captureTurnTreeSnapshot(dir); assert.ok(pre2, "Should capture pre-turn 2 tree snapshot");
		writeFileSync(join(dir, "b.ts"), "export const b = 99;\n", "utf8"); writeFileSync(join(dir, "c.ts"), "export const c = true;\n", "utf8"); git(dir, ["add", "-A"]); git(dir, ["commit", "-m", "turn 2 committed everything"]);
		assert.equal((await readGitSummary(dir)).diffs.length, 0, "Working tree should be clean after commit"); const turn2Diffs = await diffTurnTreeSnapshots(dir, pre2!); assert.deepEqual(turn2Diffs.map((d) => d.path).sort(), ["b.ts", "c.ts"]); const bDiff = turn2Diffs.find((d) => d.path === "b.ts")!;
		assert.equal(bDiff.status, "M"); assert.ok(bDiff.lines.some((l) => l.text.includes("-export const b = 1;"))); assert.ok(bDiff.lines.some((l) => l.text.includes("+export const b = 99;"))); const cDiff = turn2Diffs.find((d) => d.path === "c.ts")!; assert.equal(cDiff.status, "A");
		assert.ok(cDiff.lines.some((l) => l.text.includes("+export const c = true;")));
	} finally {
		execFileSync("rm", ["-rf", dir]);
	}
});

test("highlightDiffLinesForFile and renderDiffViewport apply syntax highlighting cleanly without forced RGB backgrounds", () => {
	const lines = [
		{ kind: "hunk" as const, text: "@@ -1,2 +1,2 @@" },
		{ kind: "del" as const, lineNo: 1, text: '-const oldVal = "old";' },
		{ kind: "add" as const, lineNo: 1, text: '+const newVal = "new\x1b[2J\x1b[48;2;255;0;0m";' },
		{ kind: "ctx" as const, lineNo: 2, text: " return newVal;" },
	];
	const tsHl = highlightDiffLinesForFile("src/app.ts", lines); assert.equal(tsHl.length, lines.length); assert.equal(tsHl[0], undefined, "Hunk headers should not be syntax highlighted as code"); assert.ok(tsHl[1]?.includes("\x1b["), "Deleted TS line should be syntax highlighted");
	assert.ok(tsHl[2]?.includes("\x1b["), "Added TS line should be syntax highlighted"); assert.equal(tsHl[2]?.includes("\x1b[2J"), false, "CSI escapes in source code must be stripped");
	assert.equal(/\x1b\[[0-9;]*48[;:]/.test(tsHl[2] ?? ""), false, "Forced RGB backgrounds must be stripped");
	assert.deepEqual(highlightDiffLinesForFile("notes.txt", lines), [undefined, undefined, undefined, undefined], "Plain text files should return undefined");
	const res = renderDiffViewport({
		startX: 0,
		startY: 0,
		width: 84,
		height: 10,
		allFiles: [{ path: "src/app.ts", status: "M", added: 1, removed: 1, lines }],
		ckptFiles: [],
		selectedCkpt: undefined,
		state: { diffScope: "all", diffSubFocus: "diff", diffFileIdx: 0, diffListScroll: 0, outputScroll: 0, diffFilesWidthRatio: 0.3, isOutputFocused: true },
		hitRegions: [],
	} as any);
	const joined = res.lines.join("\n"); assert.equal(joined.includes("\x1b[48;2;255;0;0m"), false, "Untrusted injected RGB bg must still be stripped"); assert.equal(joined.includes("\x1b[2J"), false, "Diff viewport must strip CSI escapes");
	for (const row of res.lines) assert.equal(visibleWidth(row), 84); const delLine = res.lines.find((l) => l.includes("oldVal")); assert.ok(delLine?.includes(DEFAULT_DIFF_DEL_BG), "Removed line should have subtle red diff highlight");
	assert.ok(delLine?.includes("\x1b[31m\x1b[1m-\x1b[0m"), "Removed line should render bold red '-' marker"); const addLine = res.lines.find((l) => l.includes("newVal")); assert.ok(addLine?.includes(DEFAULT_DIFF_ADD_BG), "Added line should have subtle green diff highlight");
	assert.ok(addLine?.includes("\x1b[32m\x1b[1m+\x1b[0m"), "Diff viewport should render bold green '+' marker with syntax-highlighted code"); const ctxLine = res.lines.find((l) => l.includes("return"));
	assert.ok(ctxLine && !/\x1b\[[0-9;]*48[;:]/.test(ctxLine), "Context line should inherit default terminal background");
});

test("captureAgentDiffSnapshot captures full shared-checkout and git-worktree diffs across commits and uncommitted edits", async () => {
	await withTempDir("lazypi-agent-diff-snap-", async (outer) => {
		const repo = makeGitRepo({ "src/base.ts": "export const x = 1;\n" });
		const worktreeDir = join(outer, "wt-subagent");
		try {
			const baseline = await captureTurnTreeSnapshot(repo);
			const parentHead = await captureHeadSha(repo);
			assert.ok(baseline && parentHead);

			writeFileSync(join(repo, "src/base.ts"), "export const x = 2;\nexport const y = 3;\n");
			git(repo, ["add", "src/base.ts"]);
			git(repo, ["commit", "-m", "subagent mid-run commit"]);
			writeFileSync(join(repo, "src/uncommitted.ts"), "export const z = 4;\n");

			const sharedSnap = await captureAgentDiffSnapshot({ parentCwd: repo, baseline });
			const sharedPaths = sharedSnap.diffs.map((d) => d.path).sort();
			assert.deepEqual(sharedPaths, ["src/base.ts", "src/uncommitted.ts"]);
			assert.ok(sharedSnap.diffs.find((d) => d.path === "src/base.ts")!.lines.some((l) => l.text.includes("+export const y = 3;")));

			const wtBaseHead = await captureHeadSha(repo);
			git(repo, ["worktree", "add", "-b", "feat/wt-test", worktreeDir]);
			writeFileSync(join(worktreeDir, "src/wt-committed.ts"), "export const wtCommit = true;\n");
			git(worktreeDir, ["add", "src/wt-committed.ts"]);
			git(worktreeDir, ["commit", "-m", "worktree commit"]);
			writeFileSync(join(worktreeDir, "src/wt-dirty.ts"), "export const wtDirty = true;\n");

			const wtSnap = await captureAgentDiffSnapshot({ parentCwd: repo, worktreePath: worktreeDir, parentHeadSha: wtBaseHead });
			const wtPaths = wtSnap.diffs.map((d) => d.path).sort();
			assert.deepEqual(wtPaths, ["src/wt-committed.ts", "src/wt-dirty.ts"]);
		} finally {
			try { git(repo, ["worktree", "remove", "--force", worktreeDir]); } catch {}
			try { const { rmSync } = await import("node:fs"); rmSync(repo, { recursive: true, force: true }); } catch {}
		}
	});
});
