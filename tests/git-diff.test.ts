import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { visibleWidth } from "@earendil-works/pi-tui";
import { buildDiffFromToolCall, parseUnifiedDiff } from "../extensions/lazypi/checkpoints.ts";
import { renderDiffViewport } from "../extensions/lazypi/diff-view.ts";
import {
	DEFAULT_DIFF_ADD_BG,
	DEFAULT_DIFF_DEL_BG,
	highlightDiffLinesForFile,
} from "../extensions/lazypi/raw-highlight.ts";
import { captureTurnTreeSnapshot, diffTurnTreeSnapshots, parseMultiFileGitDiff, readGitSummary } from "../extensions/lazypi/git.ts";
import { wrapDiffLine } from "../extensions/lazypi/transcript-renderer.ts";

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

test("parseUnifiedDiff extracts single real file line-number column from Pi edit diffs without duplicate 1..N numbers", () => {
	const piDiff = [
		" 142 const foo = 1;",
		"-143 const bar = 2;",
		"+143 const bar = 3;",
		" 144 ",
		"     ...",
		" 210 export const ok = true;",
	].join("\n");

	const parsed = parseUnifiedDiff("src/foo.ts", piDiff);
	assert.equal(parsed.added, 1);
	assert.equal(parsed.removed, 1);
	assert.deepEqual(parsed.lines, [
		{ kind: "ctx", lineNo: 142, text: " const foo = 1;" },
		{ kind: "del", lineNo: 143, text: "-const bar = 2;" },
		{ kind: "add", lineNo: 143, text: "+const bar = 3;" },
		{ kind: "ctx", lineNo: 144, text: " " },
		{ kind: "hunk", text: "···" },
		{ kind: "ctx", lineNo: 210, text: " export const ok = true;" },
	]);
});

test("buildDiffFromToolCall resolves real file line numbers on disk and never fabricates 1..N when missing", () => {
	const dir = mkdtempSync(join(tmpdir(), "lazypi-edit-lines-"));
	try {
		const target = join(dir, "sample.ts");
		const lines = Array.from({ length: 40 }, (_, i) => `export const v${i + 1} = ${i + 1};`);
		lines[29] = "export const v30 = 999;";
		writeFileSync(target, lines.join("\n") + "\n");

		const resolved = buildDiffFromToolCall("edit", {
			path: target,
			edits: [{ oldText: "export const v30 = 30;", newText: "export const v30 = 999;" }],
		});
		assert.ok(resolved);
		const delLine = resolved.lines.find((l) => l.kind === "del");
		const addLine = resolved.lines.find((l) => l.kind === "add");
		assert.equal(delLine?.lineNo, 30);
		assert.equal(addLine?.lineNo, 30);

		const unknownFile = buildDiffFromToolCall("edit", {
			path: join(dir, "does-not-exist.ts"),
			oldText: "old()",
			newText: "new()",
		});
		assert.ok(unknownFile);
		assert.equal(unknownFile.lines.find((l) => l.kind === "del")?.lineNo, undefined);
		assert.equal(unknownFile.lines.find((l) => l.kind === "add")?.lineNo, undefined);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("parseMultiFileGitDiff tracks real oldLineNo for deleted files/lines and real newLineNo for additions", () => {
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

	const parsed = parseMultiFileGitDiff(diffText);
	assert.equal(parsed.length, 2);
	const removedLines = parsed[0]!.lines.filter((l) => l.kind === "del");
	assert.deepEqual(
		removedLines.map((l) => l.lineNo),
		[1, 2],
		"Deleted file lines must show real old-file line numbers (not 0)",
	);
	const shifted = parsed[1]!.lines;
	assert.equal(shifted.find((l) => l.kind === "ctx")?.lineNo, 145);
	assert.equal(shifted.find((l) => l.kind === "del")?.lineNo, 121);
	assert.equal(shifted.find((l) => l.kind === "add")?.lineNo, 146);
});

test("wrapDiffLine and renderDiffViewport wrap overflowing diff lines without clipping", () => {
	const strip = (s: string) => s.replace(/\x1b\[[0-9;?]*[a-zA-Z]/g, "");
	const longLine =
		"+const result = calculateSomethingVeryImportant(firstArgumentName, secondArgumentName, thirdArgumentName);";
	const wrapped = wrapDiffLine({ kind: "add", lineNo: 143, text: longLine }, 44, 4);
	assert.ok(wrapped.length >= 3, "Long diff line must wrap across multiple rows");
	for (const row of wrapped) {
		assert.equal(visibleWidth(row), 44);
	}
	const combinedPlain = wrapped.map((r) => strip(r).trim()).join(" ");
	assert.ok(combinedPlain.includes("143"));
	assert.ok(combinedPlain.includes("thirdArgumentName);"), "No characters should be clipped offscreen");

	const res = renderDiffViewport({
		startX: 0,
		startY: 0,
		width: 72,
		height: 10,
		allFiles: [
			{
				path: "src/long.ts",
				status: "M",
				added: 1,
				removed: 0,
				lines: [{ kind: "add", lineNo: 143, text: longLine }],
			},
		],
		ckptFiles: [],
		selectedCkpt: undefined,
		state: {
			diffScope: "all",
			diffSubFocus: "diff",
			diffFileIdx: 0,
			diffListScroll: 0,
			outputScroll: 0,
			diffFilesWidthRatio: 0.34,
			isOutputFocused: true,
		},
		hitRegions: [],
	});
	const plainViewport = strip(res.lines.join("\n"));
	assert.ok(plainViewport.includes("143"), "Real file line number should appear once");
	assert.ok(plainViewport.includes("thirdArgumentName);"), "Wrapped tail must remain visible in viewport");
});

test("captureTurnTreeSnapshot + diffTurnTreeSnapshots preserve exact per-turn diffs even when git commit runs mid-turn", async () => {
	const dir = mkdtempSync(join(tmpdir(), "lazypi-turn-diff-"));
	try {
		git(dir, ["init", "-b", "main"]);
		writeFileSync(join(dir, "a.ts"), "export const a = 1;\n", "utf8");
		writeFileSync(join(dir, "b.ts"), "export const b = 1;\n", "utf8");
		git(dir, ["add", "-A"]);
		git(dir, ["commit", "-m", "initial"]);

		// Turn 1: edit a.ts and leave it uncommitted
		const pre1 = await captureTurnTreeSnapshot(dir);
		assert.ok(pre1, "Should capture pre-turn 1 tree snapshot");
		writeFileSync(join(dir, "a.ts"), "export const a = 2;\n", "utf8");
		const turn1Diffs = await diffTurnTreeSnapshots(dir, pre1!);
		assert.equal(turn1Diffs.length, 1);
		assert.equal(turn1Diffs[0]!.path, "a.ts");
		assert.ok(turn1Diffs[0]!.lines.some((l) => l.text.includes("+export const a = 2;")));

		// Turn 2: edit b.ts, add c.ts, AND commit everything (wiping git diff HEAD!)
		const pre2 = await captureTurnTreeSnapshot(dir);
		assert.ok(pre2, "Should capture pre-turn 2 tree snapshot");
		writeFileSync(join(dir, "b.ts"), "export const b = 99;\n", "utf8");
		writeFileSync(join(dir, "c.ts"), "export const c = true;\n", "utf8");
		git(dir, ["add", "-A"]);
		git(dir, ["commit", "-m", "turn 2 committed everything"]);

		// Working tree is now clean (git diff HEAD is empty)
		const cleanGit = await readGitSummary(dir);
		assert.equal(cleanGit.diffs.length, 0, "Working tree should be clean after commit");

		// Yet Turn 2's snapshot diff STILL captures b.ts & c.ts intact without leaking Turn 1's a.ts!
		const turn2Diffs = await diffTurnTreeSnapshots(dir, pre2!);
		const paths = turn2Diffs.map((d) => d.path).sort();
		assert.deepEqual(paths, ["b.ts", "c.ts"]);
		const bDiff = turn2Diffs.find((d) => d.path === "b.ts")!;
		assert.equal(bDiff.status, "M");
		assert.ok(bDiff.lines.some((l) => l.text.includes("-export const b = 1;")));
		assert.ok(bDiff.lines.some((l) => l.text.includes("+export const b = 99;")));
		const cDiff = turn2Diffs.find((d) => d.path === "c.ts")!;
		assert.equal(cDiff.status, "A");
		assert.ok(cDiff.lines.some((l) => l.text.includes("+export const c = true;")));
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("highlightDiffLinesForFile and renderDiffViewport apply syntax highlighting cleanly without forced RGB backgrounds", () => {
	const lines = [
		{ kind: "hunk" as const, text: "@@ -1,2 +1,2 @@" },
		{ kind: "del" as const, lineNo: 1, text: '-const oldVal = "old";' },
		{ kind: "add" as const, lineNo: 1, text: '+const newVal = "new\x1b[2J\x1b[48;2;255;0;0m";' },
		{ kind: "ctx" as const, lineNo: 2, text: " return newVal;" },
	];

	const tsHl = highlightDiffLinesForFile("src/app.ts", lines);
	assert.equal(tsHl.length, lines.length);
	assert.equal(tsHl[0], undefined, "Hunk headers should not be syntax highlighted as code");
	assert.ok(tsHl[1]?.includes("\x1b["), "Deleted TS line should be syntax highlighted");
	assert.ok(tsHl[2]?.includes("\x1b["), "Added TS line should be syntax highlighted");
	assert.equal(tsHl[2]?.includes("\x1b[2J"), false, "CSI escapes in source code must be stripped");
	assert.equal(/\x1b\[[0-9;]*48[;:]/.test(tsHl[2] ?? ""), false, "Forced RGB backgrounds must be stripped");

	const txtHl = highlightDiffLinesForFile("notes.txt", lines);
	assert.deepEqual(txtHl, [undefined, undefined, undefined, undefined], "Plain text files should return undefined");

	const res = renderDiffViewport({
		startX: 0,
		startY: 0,
		width: 84,
		height: 10,
		allFiles: [
			{
				path: "src/app.ts",
				status: "M",
				added: 1,
				removed: 1,
				lines,
			},
		],
		ckptFiles: [],
		selectedCkpt: undefined,
		state: {
			diffScope: "all",
			diffSubFocus: "diff",
			diffFileIdx: 0,
			diffListScroll: 0,
			outputScroll: 0,
			diffFilesWidthRatio: 0.3,
			isOutputFocused: true,
		},
		hitRegions: [],
	});
	const joined = res.lines.join("\n");
	assert.equal(joined.includes("\x1b[48;2;255;0;0m"), false, "Untrusted injected RGB bg must still be stripped");
	assert.equal(joined.includes("\x1b[2J"), false, "Diff viewport must strip CSI escapes");
	for (const row of res.lines) {
		assert.equal(visibleWidth(row), 84);
	}
	const delLine = res.lines.find((l) => l.includes("oldVal"));
	assert.ok(delLine?.includes(DEFAULT_DIFF_DEL_BG), "Removed line should have subtle red diff highlight");
	assert.ok(delLine?.includes("\x1b[31m\x1b[1m-\x1b[0m"), "Removed line should render bold red '-' marker");
	const addLine = res.lines.find((l) => l.includes("newVal"));
	assert.ok(addLine?.includes(DEFAULT_DIFF_ADD_BG), "Added line should have subtle green diff highlight");
	assert.ok(addLine?.includes("\x1b[32m\x1b[1m+\x1b[0m"), "Diff viewport should render bold green '+' marker with syntax-highlighted code");
	const ctxLine = res.lines.find((l) => l.includes("return"));
	assert.ok(ctxLine && !/\x1b\[[0-9;]*48[;:]/.test(ctxLine), "Context line should inherit default terminal background");
});
