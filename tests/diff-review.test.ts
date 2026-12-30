import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { CURSOR_MARKER, visibleWidth } from "@earendil-works/pi-tui";
import {
	DiffReviewController,
	DiffReviewStore,
	buildSplitDiffRows,
	deserializeDiffReviewComments,
	formatReviewBatchPrompt,
	parseDiffHunks,
	parseHunkHeader,
	renderDiffReviewViewport,
	serializeDiffReviewComments,
} from "../extensions/lazypi/diff-review.ts";
import {
	DEFAULT_DIFF_ADD_BG,
	DEFAULT_DIFF_ADD_CURSOR_BG,
	DEFAULT_DIFF_CURSOR_BG,
	DEFAULT_DIFF_DEL_BG,
	DEFAULT_DIFF_DEL_CURSOR_BG,
} from "../extensions/lazypi/raw-highlight.ts";
import type { FileDiffRecord } from "../extensions/lazypi/types.ts";
import { assertViewportBounds, stripAnsi } from "./test-helpers.ts";

const ALLOWED_DIFF_BGS = [DEFAULT_DIFF_ADD_BG, DEFAULT_DIFF_DEL_BG, DEFAULT_DIFF_ADD_CURSOR_BG, DEFAULT_DIFF_DEL_CURSOR_BG, DEFAULT_DIFF_CURSOR_BG];
const stripDiffBg = (line: string) => ALLOWED_DIFF_BGS.reduce((s, bg) => s.replaceAll(bg, ""), line);
const assertNoExtraBg = (lines: string[], re = /\x1b\[[0-9;]*48[;:]/) => {
	for (const l of lines) assert.equal(re.test(stripDiffBg(l)), false, `unexpected bg in ${JSON.stringify(l)}`);
};
const sampleFiles = (): FileDiffRecord[] => [
	{
		path: "src/auth.ts", status: "M", added: 3, removed: 2,
		lines: [
			{ kind: "hunk", text: "@@ -10,5 +10,6 @@ function verifyToken()" },
			{ kind: "ctx", text: "const token = req.headers.auth;" },
			{ kind: "del", text: "if (!token) return false;" },
			{ kind: "add", text: "if (!token) throw new AuthError();" },
			{ kind: "add", text: "const decoded = decode(token);" },
			{ kind: "ctx", text: "return decoded.valid;" },
			{ kind: "hunk", text: "@@ -40,3 +41,3 @@ function logout()" },
			{ kind: "del", text: "session.clear();" },
			{ kind: "add", text: "await session.destroy();" },
			{ kind: "ctx", text: "return true;" },
		],
	},
	{ path: "src/empty.ts", status: "M", added: 0, removed: 0, lines: [] },
	{
		path: "src/router.ts", status: "A", added: 2, removed: 0,
		lines: [{ kind: "hunk", text: "@@ -1,0 +1,2 @@" }, { kind: "add", text: "export function route() {" }, { kind: "add", text: "  return 200;" }],
	},
];
const typeKeys = (ctrl: DiffReviewController, keys: string | readonly string[]) => {
	for (const k of keys) ctrl.handleKey(k);
};

describe("parseHunkHeader & parseDiffHunks", () => {
	it("parses headers, multi-hunk line numbers, fallbacks, no-newline markers, and synthetic hunks", () => {
		assert.deepEqual(parseHunkHeader("@@ -10,6 +12,8 @@ function foo()"), { oldStart: 10, oldCount: 6, newStart: 12, newCount: 8 });
		assert.deepEqual(parseHunkHeader("@@ -5 +7 @@"), { oldStart: 5, oldCount: 1, newStart: 7, newCount: 1 });

		const hunks = parseDiffHunks(sampleFiles()[0]);
		assert.equal(hunks.length, 2);
		assert.deepEqual([hunks[0].hunkIndex, hunks[0].oldStart, hunks[0].newStart, hunks[0].additions, hunks[0].deletions, hunks[0].lines.length], [0, 10, 10, 2, 1, 5]);
		assert.deepEqual(
			hunks[0].lines.map((l) => [l.oldLine, l.newLine]),
			[[10, 10], [11, undefined], [undefined, 11], [undefined, 12], [12, 13]],
		);
		assert.deepEqual([hunks[1].hunkIndex, hunks[1].oldStart, hunks[1].newStart, hunks[1].additions, hunks[1].deletions], [1, 40, 41, 1, 1]);

		const fb = parseDiffHunks([{ kind: "ctx", lineNo: 5, text: "a" }, { kind: "add", text: "b" }]);
		assert.deepEqual([fb.length, fb[0].oldStart, fb[0].newStart, fb[0].additions, fb[0].lines[1].newLine], [1, 5, 5, 1, 6]);

		const noNl = parseDiffHunks([{ kind: "hunk", text: "@@ -1,2 +1,2 @@" }, { kind: "del", text: "old" }, { kind: "ctx", text: "\\ No newline at end of file" }, { kind: "add", text: "new" }]);
		assert.deepEqual([noNl[0].lines.length, noNl[0].lines[0].oldLine, noNl[0].lines[1].newLine], [2, 1, 1]);

		const fbCounts = parseDiffHunks([{ kind: "ctx", lineNo: 3, text: "a" }, { kind: "del", text: "b" }, { kind: "add", text: "c" }, { kind: "add", text: "d" }]);
		assert.deepEqual([fbCounts[0].oldCount, fbCounts[0].newCount], [2, 3]);

		const synth = parseDiffHunks([{ kind: "hunk", text: "@@ modified foo.ts in ckpt1 @@" }]);
		assert.deepEqual([synth.length, synth[0].lines.length], [1, 0]);
		const synthRes = renderDiffReviewViewport({ controller: new DiffReviewController([{ path: "foo.ts", status: "M", added: 0, removed: 0, lines: [{ kind: "hunk", text: "@@ modified foo.ts in ckpt1 @@" }] }]), width: 50, height: 8 });
		assert.equal(synthRes.lines.length, 8);
	});
});

describe("DiffReviewController navigation, visual selection, comments & store", () => {
	it("navigates hunks/lines, selects visual ranges, jumps commented hunks, and handles CRUD", () => {
		const ctrl = new DiffReviewController(sampleFiles());
		ctrl.setActive(true);
		assert.deepEqual([ctrl.getState().filePath, ctrl.getState().hunkIndex, ctrl.getState().lineCursor], ["src/auth.ts", 0, 0]);
		typeKeys(ctrl, ["j", "j", "k"]);
		assert.deepEqual([ctrl.getState().hunkIndex, ctrl.getState().lineCursor], [0, 1]);
		for (const [k, file, hunk] of [["]", "src/auth.ts", 1], ["]", "src/router.ts", 0], ["[", "src/auth.ts", 1], ["[", "src/auth.ts", 0]] as const) {
			ctrl.handleKey(k);
			assert.deepEqual([ctrl.getState().filePath, ctrl.getState().hunkIndex], [file, hunk]);
			if (k === "]" && file === "src/router.ts") assert.equal(ctrl.nextHunk(), false);
		}

		ctrl.nextLine();
		typeKeys(ctrl, ["v", "j", "j"]);
		assert.deepEqual([ctrl.getState().visualMode, ctrl.getState().visualAnchorLine, ctrl.getState().lineCursor], [true, 1, 3]);
		const range = ctrl.getSelectedLineRange()!;
		assert.deepEqual([range.startIndex, range.endIndex, range.startLine, range.endLine], [1, 3, 11, 12]);
		assert.ok(range.snippet.includes("-if (!token) return false;") && range.snippet.includes("+const decoded = decode(token);"));
		assert.equal(ctrl.handleKey("\x1b").type, "handled");
		assert.deepEqual([ctrl.getState().visualMode, ctrl.getState().active], [false, true]);
		assert.equal(ctrl.handleKey("\x1b").type, "exit_review");
		assert.equal(ctrl.getState().active, false);

		ctrl.setActive(true);
		ctrl.store.addComment({ filePath: "src/auth.ts", hunkIndex: 1, hunkHeader: "@@ -40,3 +41,3 @@ function logout()", startLine: 41, endLine: 41, snippet: "+await session.destroy();", body: "Handle rejection" });
		ctrl.store.addComment({ filePath: "src/router.ts", hunkIndex: 0, hunkHeader: "@@ -1,0 +1,2 @@", startLine: 1, endLine: 2, snippet: "+export function route() {", body: "Add types" });
		for (const [k, file, hunk] of [["n", "src/auth.ts", 1], ["n", "src/router.ts", 0], ["n", "src/auth.ts", 1], ["p", "src/router.ts", 0]] as const) {
			ctrl.handleKey(k);
			assert.deepEqual([ctrl.getState().filePath, ctrl.getState().hunkIndex], [file, hunk]);
		}

		const crud = new DiffReviewController(sampleFiles());
		crud.setActive(true);
		crud.handleKey("c");
		assert.equal(crud.getState().composer?.active, true);
		typeKeys(crud, "Fix bug");
		typeKeys(crud, ["\x1b[D", "\x1b[D", "\x1b[D"]);
		typeKeys(crud, "auth ");
		typeKeys(crud, ["\x7f", " "]);
		assert.equal(crud.getState().composer?.text, "Fix auth bug");
		assert.equal(crud.handleKey("\r").type, "comment_saved");
		assert.deepEqual([crud.getState().composer, crud.store.getPendingCount()], [undefined, 1]);
		crud.handleKey("e");
		assert.deepEqual([crud.getState().composer?.mode, crud.getState().composer?.text], ["edit", "Fix auth bug"]);
		typeKeys(crud, ["!", "\r"]);
		assert.equal(crud.store.getComments()[0].body, "Fix auth bug!");
		typeKeys(crud, ["c", "x", "\x1b"]);
		assert.deepEqual([crud.getState().composer, crud.store.getPendingCount()], [undefined, 1]);
		assert.equal(crud.handleKey("d").type, "comment_deleted");
		assert.equal(crud.store.getPendingCount(), 0);
	});

	it("formats batch prompts, dynamic fences, markSent/clearPending, serialization, line-range invariants, and setFiles", () => {
		const store = new DiffReviewStore();
		const c1 = store.addComment({ filePath: "src/auth.ts", hunkIndex: 0, hunkHeader: "@@ -10,5 +10,6 @@ function verifyToken()", startLine: 11, endLine: 12, snippet: "-if (!token) return false;\n+if (!token) throw new AuthError();", body: "Avoid throwing raw error without status code." });
		const c2 = store.addComment({ filePath: "src/router.ts", hunkIndex: 0, hunkHeader: "@@ -1,0 +1,2 @@", startLine: 1, endLine: 1, snippet: "+export function route() {", body: "Add explicit return type." });
		const prompt = formatReviewBatchPrompt(store.getComments());
		for (const s of ["2 diff review comments", "### `src/auth.ts`", "### `src/router.ts`", "**L11-L12**", "**L1**", "```diff", "Avoid throwing raw error without status code."]) {
			assert.ok(prompt.includes(s), `missing ${s}`);
		}
		assert.equal(store.markSent([c1.id]), 1);
		assert.deepEqual([store.getPendingCount(), store.getComments({ includeSent: true }).length], [1, 2]);
		assert.equal(store.clearPending(), 1);
		assert.deepEqual([store.getPendingCount(), store.getComments({ includeSent: true }).length, store.getComments({ includeSent: true })[0].id, store.getCommentById(c2.id)], [0, 1, c1.id, undefined]);

		const restored = DiffReviewStore.fromJSON(serializeDiffReviewComments(store.getComments({ includeSent: true })));
		assert.equal(restored.getComments({ includeSent: true })[0].body, "Avoid throwing raw error without status code.");
		assert.deepEqual(deserializeDiffReviewComments("not-json"), []);
		assert.deepEqual(deserializeDiffReviewComments(JSON.stringify({ comments: [{ bad: true }] })), []);

		const fenceStore = new DiffReviewStore();
		fenceStore.addComment({ filePath: "README.md", hunkIndex: 0, hunkHeader: "@@ -1,3 +1,3 @@", startLine: 1, endLine: 3, snippet: "+```ts\n+const a = 1;\n+```", body: "Fix example" });
		const fencePrompt = formatReviewBatchPrompt(fenceStore.getComments());
		assert.ok(fencePrompt.includes("````diff\n") && fencePrompt.includes("\n````\nFix example"));

		const shiftRange = new DiffReviewController([{ path: "src/shift.ts", status: "M", added: 1, removed: 1, lines: [{ kind: "hunk", text: "@@ -50,1 +10,1 @@" }, { kind: "del", text: "oldLineAt50();" }, { kind: "add", text: "newLineAt10();" }] }]).getSelectedLineRange()!;
		assert.deepEqual([shiftRange.startLine, shiftRange.endLine], [10, 10]);

		const files = sampleFiles();
		const sfCtrl = new DiffReviewController([files[1]!, files[0]!]);
		assert.deepEqual([sfCtrl.getState().filePath, sfCtrl.getState().fileIndex], ["src/auth.ts", 1]);
		sfCtrl.handleKey("c");
		sfCtrl.setFiles([files[2]!]);
		assert.deepEqual([sfCtrl.getState().filePath, sfCtrl.getState().composer], ["src/router.ts", undefined]);
	});
});

describe("renderDiffReviewViewport", () => {
	it("renders hunk/comments/composer/empty/narrow/scroll/cursor/CSI/Kitty cleanly", () => {
		const ctrl = new DiffReviewController(sampleFiles());
		ctrl.setActive(true);
		ctrl.store.addComment({ filePath: "src/auth.ts", hunkIndex: 0, hunkHeader: "@@ -10,5 +10,6 @@ function verifyToken()", startLine: 11, endLine: 12, snippet: "+if (!token) throw new AuthError();", body: "Include 401 status code." });
		const res = renderDiffReviewViewport({ controller: ctrl, width: 80, height: 18, focused: true });
		assert.deepEqual([res.lines.length, res.pendingCount], [18, 1]);
		assert.ok(res.statusLine.includes("Hunk 1/2"));
		assertViewportBounds(res.lines, 80, 18);
		assertNoExtraBg(res.lines, /\x1b\[48;2;/);
		const plain = res.lines.map(stripAnsi).join("\n");
		for (const s of ["Hunk 1/2", "Include 401 status code.", "[c] comment", "[S] send all (1)"]) assert.ok(plain.includes(s));

		ctrl.handleKey("c");
		typeKeys(ctrl, "Hello");
		for (const [w, h, mustInclude] of [[40, 14, "Hello"], [14, 4, ""]] as const) {
			const v = renderDiffReviewViewport({ controller: ctrl, width: w, height: h, focused: true });
			assert.equal(v.lines.length, h);
			assertViewportBounds(v.lines, w, h, `${w}x${h}`);
			if (w === 40) assertNoExtraBg(v.lines, /\x1b\[48;2;/);
			if (mustInclude) assert.ok(v.lines.map(stripAnsi).join("\n").includes(mustInclude));
		}
		assert.equal(renderDiffReviewViewport({ controller: new DiffReviewController([]), width: 40, height: 8 }).lines.length, 8);

		const cCtrl = new DiffReviewController(sampleFiles());
		cCtrl.setActive(true);
		cCtrl.handleKey("c");
		const emptyComp = renderDiffReviewViewport({ controller: cCtrl, width: 40, height: 14, focused: true }).lines.join("\n");
		assert.ok(emptyComp.includes(CURSOR_MARKER) && emptyComp.includes("\x1b[7m"));
		typeKeys(cCtrl, "0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ_TAIL");
		const scrolledComp = renderDiffReviewViewport({ controller: cCtrl, width: 32, height: 14, focused: true });
		assertViewportBounds(scrolledComp.lines, 32, 14);
		assert.ok(scrolledComp.lines.join("\n").includes(CURSOR_MARKER) && stripAnsi(scrolledComp.lines.join("\n")).includes("_TAIL"));

		const longLines = [{ kind: "hunk" as const, text: "@@ -1,25 +1,25 @@ longHunk()" }, ...Array.from({ length: 25 }, (_, i) => ({ kind: "ctx" as const, text: `const line_${i} = ${i};` }))];
		const longCtrl = new DiffReviewController([{ path: "src/long.ts", status: "M", added: 0, removed: 0, lines: longLines }]);
		longCtrl.setActive(true);
		for (let i = 0; i < 20; i++) longCtrl.nextLine();
		const sc = renderDiffReviewViewport({ controller: longCtrl, width: 80, height: 10, xOffset: 2, yOffset: 3 });
		assert.ok(sc.lines.map(stripAnsi).join("\n").includes("const line_20 = 20;"));
		const lineRegs = sc.hitRegions.filter((r) => r.action.type === "select_line");
		assert.ok(lineRegs.length > 0 && lineRegs.length <= 8);
		const target = lineRegs.find((r) => r.action.type === "select_line" && r.action.lineIndex === 20)!;
		assert.ok(target && target.y >= 4 && target.y <= 11);
		assert.equal(longCtrl.handleHitAction(lineRegs[0]!).type, "handled");
		const exitReg = sc.hitRegions.find((r) => r.action.type === "exit_review")!;
		assert.equal(longCtrl.handleHitAction(exitReg).type, "exit_review");
		assert.equal(longCtrl.getState().active, false);

		const csi = "\x1b[2J\x1b[H";
		const csiCtrl = new DiffReviewController([{ path: `src/${csi}evil.ts`, status: "M", added: 1, removed: 0, lines: [{ kind: "hunk", text: `@@ -1,1 +1,2 @@ ${csi}fn()` }, { kind: "add", text: `const x = "${csi}pwn";` }] }]);
		csiCtrl.setActive(true);
		csiCtrl.store.addComment({ filePath: `src/${csi}evil.ts`, hunkIndex: 0, hunkHeader: `@@ -1,1 +1,2 @@ ${csi}fn()`, startLine: 1, endLine: 1, snippet: "+x", body: `Fix ${csi}now` });
		csiCtrl.handleKey("c");
		csiCtrl.handleKey(`\x1b[200~hello${csi}\r\nworld\x1b[201~`);
		assert.equal(csiCtrl.getState().composer?.text, "helloworld");
		const csiRes = renderDiffReviewViewport({ controller: csiCtrl, width: 80, height: 16 });
		assert.equal(csiRes.lines.join("\n").includes("\x1b[2J") || csiRes.lines.join("\n").includes("\x1b[H") || csiRes.statusLine.includes("\x1b[2J"), false);

		const kCtrl = new DiffReviewController(sampleFiles());
		kCtrl.setActive(true);
		assert.equal(kCtrl.handleKey("S").type, "handled");
		assert.equal(kCtrl.handleKey("\x1b[99;1:3u").type, "none");
		assert.equal(kCtrl.getState().composer, undefined);
		kCtrl.handleKey("\x1b[118u");
		assert.equal(kCtrl.getState().visualMode, true);
		kCtrl.handleKey("\x1b[27u");
		assert.equal(kCtrl.getState().visualMode, false);
	});

	it("renders split diff, strips duplicate sigils, auto-collapses Files rail, anchors inline comments, highlights syntax, and toggles scope", () => {
		const files = sampleFiles();
		const ctrl = new DiffReviewController(files);
		ctrl.setFiles(files, "src/router.ts");
		assert.equal(ctrl.getState().filePath, "src/router.ts");
		ctrl.setFiles(files, "src/auth.ts");
		const splitRows = buildSplitDiffRows(ctrl.getCurrentHunk()!.lines);
		assert.ok(splitRows.some((r) => r.left?.kind === "del" && r.right?.kind === "add"));
		assert.ok(splitRows.some((r) => r.left?.kind === "ctx" && r.right?.kind === "ctx"));

		const wide = renderDiffReviewViewport({ controller: ctrl, width: 120, height: 24 });
		const widePlain = wide.lines.map(stripAnsi).join("\n");
		assert.equal(widePlain.includes("OLD (before)") || widePlain.includes("NEW (after)"), false);
		assert.ok(widePlain.includes("return false;") && widePlain.includes("AuthError"));
		assert.ok(wide.lines.some((l) => l.includes(" ▎ ") || l.includes(" │ ") || l.includes(" | ")));
		assertViewportBounds(wide.lines, 120, 24);
		assertNoExtraBg(wide.lines);
		assert.equal(renderDiffReviewViewport({ controller: ctrl, width: 60, height: 14 }).lines.map(stripAnsi).join("\n").includes(" ▎ "), false);

		ctrl.setActive(true);
		for (const [k, file] of [["L", "src/empty.ts"], ["L", "src/router.ts"], ["H", "src/empty.ts"]] as const) {
			ctrl.handleKey(k);
			assert.equal(ctrl.getState().filePath, file);
		}
		assert.equal(ctrl.handleKey("q").type, "exit_review");

		const cleanCtrl = new DiffReviewController([{
			path: "src/clean.ts", status: "M", added: 2, removed: 1,
			lines: [{ kind: "hunk", text: "@@ -1,2 +1,3 @@" }, { kind: "ctx", lineNo: 1, text: " const a = 1;" }, { kind: "del", lineNo: 2, text: "-const oldVal = 2;" }, { kind: "add", lineNo: 2, text: "+const newVal = 3;" }, { kind: "add", lineNo: 3, text: "+const extra = 4;" }],
		}]);
		const splitClean = renderDiffReviewViewport({ controller: cleanCtrl, width: 110, height: 14, showFilePanel: false });
		const splitPlain = splitClean.lines.map(stripAnsi).join("\n");
		assert.equal(splitPlain.includes("▸") || splitPlain.includes("+ +") || splitPlain.includes("- -"), false);
		assert.ok(splitPlain.includes("2 + const newVal = 3;") && splitPlain.includes("2 - const oldVal = 2;"));
		assert.ok(splitClean.lines.some((l) => l.includes(DEFAULT_DIFF_CURSOR_BG)));
		cleanCtrl.setActive(true);
		cleanCtrl.handleKey("\x1b[B");
		const hoveredRow = renderDiffReviewViewport({ controller: cleanCtrl, width: 110, height: 14, showFilePanel: false }).lines.find((l) => l.includes("oldVal") && l.includes("newVal"))!;
		assert.ok(hoveredRow && !hoveredRow.includes("\x1b[7m") && hoveredRow.includes(DEFAULT_DIFF_DEL_CURSOR_BG) && hoveredRow.includes(DEFAULT_DIFF_ADD_CURSOR_BG));
		const uniDel = renderDiffReviewViewport({ controller: cleanCtrl, width: 60, height: 14, layout: "unified" }).lines.find((l) => l.includes("oldVal"));
		assert.ok(uniDel?.includes(DEFAULT_DIFF_DEL_CURSOR_BG));
		cleanCtrl.handleKey("\x1b[B");
		const uniAddRes = renderDiffReviewViewport({ controller: cleanCtrl, width: 60, height: 14, layout: "unified" });
		assert.ok(uniAddRes.lines.find((l) => l.includes("newVal"))?.includes(DEFAULT_DIFF_ADD_CURSOR_BG));
		const uniPlain = uniAddRes.lines.map(stripAnsi).join("\n");
		assert.equal(uniPlain.includes("+ +") || uniPlain.includes("- -"), false);
		assert.ok(uniPlain.includes("+ const newVal = 3;"));
		const cleanRange = cleanCtrl.getSelectedLineRange()!;
		assert.equal(cleanRange.snippet.includes("++") || cleanRange.snippet.includes("--"), false);

		const railCtrl = new DiffReviewController(sampleFiles());
		railCtrl.setActive(true);
		const collapsed = renderDiffReviewViewport({ controller: railCtrl, width: 120, height: 18 });
		const collapsedPlain = collapsed.lines.map(stripAnsi).join("\n");
		assert.ok(collapsedPlain.includes("[F]") && collapsedPlain.includes("1/3") && !collapsedPlain.includes("Files (3)"));
		assertNoExtraBg(collapsed.lines);
		const railHit = collapsed.hitRegions.find((r) => r.action.type === "focus_files")!;
		railCtrl.handleHitAction(railHit);
		assert.equal(railCtrl.getState().focus, "files");
		const expanded = renderDiffReviewViewport({ controller: railCtrl, width: 120, height: 18 });
		const expandedPlain = expanded.lines.map(stripAnsi).join("\n");
		assert.ok(expandedPlain.includes("Files (3)") && expandedPlain.includes("src/auth.ts") && expandedPlain.includes("src/router.ts"));
		assertNoExtraBg(expanded.lines);
		typeKeys(railCtrl, ["j", "j", "\r"]);
		assert.deepEqual([railCtrl.getState().filePath, railCtrl.getState().focus], ["src/router.ts", "diff"]);
		railCtrl.handleKey("f");
		const authHit = renderDiffReviewViewport({ controller: railCtrl, width: 120, height: 18 }).hitRegions.find((r) => r.action.type === "select_file" && r.action.fileIndex === 0)!;
		railCtrl.handleHitAction(authHit);
		assert.deepEqual([railCtrl.getState().filePath, railCtrl.getState().focus], ["src/auth.ts", "diff"]);
		railCtrl.handleKey("h");
		assert.equal(railCtrl.handleKey("\x1b").type, "handled");
		assert.deepEqual([railCtrl.getState().focus, railCtrl.getState().active], ["diff", true]);
		assert.equal(railCtrl.handleKey("\x1b").type, "exit_review");

		const inlineCtrl = new DiffReviewController(sampleFiles());
		inlineCtrl.setActive(true);
		inlineCtrl.handleKey("c");
		typeKeys(inlineCtrl, "Check auth header");
		const checkInline = (lines: string[]) => {
			const p = lines.map(stripAnsi);
			const f = p.findIndex((l) => l.includes("const token = req.headers.auth;"));
			const c = p.findIndex((l) => l.includes("Check auth header"));
			const t = p.findIndex((l) => l.includes("return decoded.valid;"));
			assert.ok(f >= 0 && c > f && t > c);
			return { p, c };
		};
		const comp = checkInline(renderDiffReviewViewport({ controller: inlineCtrl, width: 120, height: 22 }).lines);
		const titleRow = comp.p.find((l) => l.includes("New comment"))!;
		assert.ok(titleRow && !/New comment \(L\d+/.test(titleRow));
		assert.equal(comp.p[comp.c - 2]?.replace(/[│]/g, "").trim(), "");
		assert.equal(comp.p[comp.c + 2]?.replace(/[│]/g, "").trim(), "");
		checkInline(renderDiffReviewViewport({ controller: inlineCtrl, width: 60, height: 22, showFilePanel: false }).lines);
		inlineCtrl.handleKey("\r");
		assert.equal(inlineCtrl.store.getComments()[0]?.anchorLineIndex, 0);
		checkInline(renderDiffReviewViewport({ controller: inlineCtrl, width: 120, height: 22 }).lines);
		inlineCtrl.handleKey("e");
		const editCheck = checkInline(renderDiffReviewViewport({ controller: inlineCtrl, width: 120, height: 22 }).lines);
		assert.equal(editCheck.p.filter((l) => l.includes("Check auth header")).length, 1);
		inlineCtrl.handleKey("\x1b");
		assert.equal(DiffReviewStore.fromJSON(inlineCtrl.store.toJSON()).getComments()[0]?.anchorLineIndex, 0);

		const synCtrl = new DiffReviewController([{
			path: "src/example.ts", status: "M", added: 2, removed: 1,
			lines: [{ kind: "hunk", text: "@@ -1,3 +1,4 @@ export function demo" }, { kind: "ctx", text: " // context comment" }, { kind: "ctx", text: " const unchanged = true;" }, { kind: "del", text: "-const oldCount = 42;" }, { kind: "add", text: "+const nextCount: number = 99;" }, { kind: "add", text: '+return "ok";' }],
		}]);
		synCtrl.setActive(true);
		for (const [label, w] of [["split", 120], ["unified", 60]] as const) {
			const r = renderDiffReviewViewport({ controller: synCtrl, width: w, height: 14, showFilePanel: false });
			for (const l of r.lines) assert.equal(visibleWidth(l), w, label);
			const ctxRow = r.lines.find((l) => l.includes("unchanged"))!;
			assert.equal(/\x1b\[[0-9;]*48[;:]/.test(ctxRow), false);
			const delRow = r.lines.find((l) => l.includes("oldCount"))!;
			assert.ok(delRow.includes(DEFAULT_DIFF_DEL_BG) && delRow.includes("\x1b[31m\x1b[1m-\x1b[0m"));
			const addRow = r.lines.find((l) => l.includes("nextCount"))!;
			assert.ok(addRow.includes(DEFAULT_DIFF_ADD_BG) && addRow.includes("\x1b[32m\x1b[1m+\x1b[0m"));
			assert.ok((addRow.match(/\x1b\[[0-9;:]*m/g) ?? []).length >= 6);
		}
		const lightTheme = { getBgAnsi: (k: string) => (k === "toolSuccessBg" ? "\x1b[48;2;222;233;225m" : "\x1b[48;2;238;226;225m") } as unknown as Parameters<typeof renderDiffReviewViewport>[0]["theme"];
		const lightJoined = renderDiffReviewViewport({ controller: synCtrl, width: 120, height: 14, showFilePanel: false, theme: lightTheme }).lines.join("\n");
		assert.ok(lightJoined.includes("\x1b[48;2;222;233;225m") && lightJoined.includes("\x1b[48;2;238;226;225m"));

		const scopeCtrl = new DiffReviewController(sampleFiles());
		scopeCtrl.setActive(true);
		assert.deepEqual(scopeCtrl.handleKey("s"), { type: "toggle_scope" });
		assert.equal(scopeCtrl.handleKey("S").type, "handled");
		scopeCtrl.setFocus("files");
		assert.deepEqual(scopeCtrl.handleKey("s"), { type: "toggle_scope" });
		scopeCtrl.setFocus("diff");
		const scoped = renderDiffReviewViewport({ controller: scopeCtrl, width: 120, height: 16, scopeInfo: { scope: "checkpoint", checkpointLabel: "c04", checkpointCount: 3, allCount: 7 } });
		const scopedPlain = scoped.lines.map(stripAnsi).join("\n");
		assert.ok(scopedPlain.includes("c04 (3)") && scopedPlain.includes("[s] scope"));
		const scopeHits = scoped.hitRegions.filter((r) => r.action.type === "toggle_scope");
		assert.ok(scopeHits.length >= 2);
		assert.deepEqual(scopeCtrl.handleHitAction(scopeHits[0]!), { type: "toggle_scope", scope: undefined });
		const emptyScope = renderDiffReviewViewport({ controller: new DiffReviewController([]), width: 100, height: 12, scopeInfo: { scope: "checkpoint", checkpointLabel: "c05", checkpointCount: 0, allCount: 4 } });
		const emptyScopePlain = emptyScope.lines.map(stripAnsi).join("\n");
		assert.ok(emptyScopePlain.includes("Press [s] to switch scope.") && emptyScopePlain.includes("c05 (0)") && emptyScope.hitRegions.some((r) => r.action.type === "toggle_scope"));
	});
});
