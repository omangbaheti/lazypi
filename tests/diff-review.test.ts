import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { CURSOR_MARKER, visibleWidth } from "@earendil-works/pi-tui";
import {
	DiffReviewController,
	DiffReviewStore,
	deserializeDiffReviewComments,
	formatReviewBatchPrompt,
	parseDiffHunks,
	parseHunkHeader,
	buildSplitDiffRows,
	renderDiffReviewViewport,
	serializeDiffReviewComments,
} from "../extensions/lazypi/diff-review.ts";
import type { FileDiffRecord } from "../extensions/lazypi/types.ts";

function stripAnsi(s: string): string {
	return s.replace(/\x1b\[[0-9;]*[a-zA-Z]/g, "");
}

function makeSampleFiles(): FileDiffRecord[] {
	return [
		{
			path: "src/auth.ts",
			status: "M",
			added: 3,
			removed: 2,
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
		{
			path: "src/empty.ts",
			status: "M",
			added: 0,
			removed: 0,
			lines: [],
		},
		{
			path: "src/router.ts",
			status: "A",
			added: 2,
			removed: 0,
			lines: [
				{ kind: "hunk", text: "@@ -1,0 +1,2 @@" },
				{ kind: "add", text: "export function route() {" },
				{ kind: "add", text: "  return 200;" },
			],
		},
	];
}

describe("parseHunkHeader & parseDiffHunks", () => {
	it("parses unified diff hunk headers with and without counts", () => {
		assert.deepEqual(parseHunkHeader("@@ -10,6 +12,8 @@ function foo()"), {
			oldStart: 10,
			oldCount: 6,
			newStart: 12,
			newCount: 8,
		});
		assert.deepEqual(parseHunkHeader("@@ -5 +7 @@"), {
			oldStart: 5,
			oldCount: 1,
			newStart: 7,
			newCount: 1,
		});
	});

	it("parses multiple hunks with accurate oldLine/newLine numbers and counts", () => {
		const [authFile] = makeSampleFiles();
		const hunks = parseDiffHunks(authFile);
		assert.equal(hunks.length, 2);

		const h0 = hunks[0];
		assert.equal(h0.hunkIndex, 0);
		assert.equal(h0.oldStart, 10);
		assert.equal(h0.newStart, 10);
		assert.equal(h0.additions, 2);
		assert.equal(h0.deletions, 1);
		assert.equal(h0.lines.length, 5);

		// ctx: old 10, new 10
		assert.equal(h0.lines[0].oldLine, 10);
		assert.equal(h0.lines[0].newLine, 10);
		// del: old 11, new undefined
		assert.equal(h0.lines[1].oldLine, 11);
		assert.equal(h0.lines[1].newLine, undefined);
		// add: old undefined, new 11
		assert.equal(h0.lines[2].oldLine, undefined);
		assert.equal(h0.lines[2].newLine, 11);
		// add: old undefined, new 12
		assert.equal(h0.lines[3].oldLine, undefined);
		assert.equal(h0.lines[3].newLine, 12);
		// ctx: old 12, new 13
		assert.equal(h0.lines[4].oldLine, 12);
		assert.equal(h0.lines[4].newLine, 13);

		const h1 = hunks[1];
		assert.equal(h1.hunkIndex, 1);
		assert.equal(h1.oldStart, 40);
		assert.equal(h1.newStart, 41);
		assert.equal(h1.additions, 1);
		assert.equal(h1.deletions, 1);
	});

	it("synthesizes a fallback hunk when lines lack an explicit @@ header", () => {
		const hunks = parseDiffHunks([
			{ kind: "ctx", lineNo: 5, text: "a" },
			{ kind: "add", text: "b" },
		]);
		assert.equal(hunks.length, 1);
		assert.equal(hunks[0].oldStart, 5);
		assert.equal(hunks[0].newStart, 5);
		assert.equal(hunks[0].additions, 1);
		assert.equal(hunks[0].lines[1].newLine, 6);
	});
});

describe("DiffReviewController navigation & visual selection", () => {
	it("navigates across hunks and files seamlessly with ]/[ and j/k, skipping empty files", () => {
		const ctrl = new DiffReviewController(makeSampleFiles());
		ctrl.setActive(true);
		assert.equal(ctrl.getState().filePath, "src/auth.ts");
		assert.equal(ctrl.getState().hunkIndex, 0);

		// ] -> auth.ts hunk 1
		ctrl.handleKey("]");
		assert.equal(ctrl.getState().filePath, "src/auth.ts");
		assert.equal(ctrl.getState().hunkIndex, 1);

		// j -> skips src/empty.ts -> router.ts hunk 0
		ctrl.handleKey("j");
		assert.equal(ctrl.getState().filePath, "src/router.ts");
		assert.equal(ctrl.getState().hunkIndex, 0);

		// At end, nextHunk returns false
		assert.equal(ctrl.nextHunk(), false);

		// [ -> back to auth.ts hunk 1
		ctrl.handleKey("[");
		assert.equal(ctrl.getState().filePath, "src/auth.ts");
		assert.equal(ctrl.getState().hunkIndex, 1);

		// k -> auth.ts hunk 0
		ctrl.handleKey("k");
		assert.equal(ctrl.getState().filePath, "src/auth.ts");
		assert.equal(ctrl.getState().hunkIndex, 0);
	});

	it("supports visual line-range selection with v, j/k, and Esc", () => {
		const ctrl = new DiffReviewController(makeSampleFiles());
		ctrl.setActive(true);

		// Move cursor to line 1 (del), enter visual mode, extend to line 3 (add)
		ctrl.nextLine();
		ctrl.handleKey("v");
		assert.equal(ctrl.getState().visualMode, true);
		assert.equal(ctrl.getState().visualAnchorLine, 1);

		ctrl.handleKey("j");
		ctrl.handleKey("j");
		assert.equal(ctrl.getState().lineCursor, 3);

		const range = ctrl.getSelectedLineRange();
		assert.ok(range);
		assert.equal(range.startIndex, 1);
		assert.equal(range.endIndex, 3);
		assert.equal(range.startLine, 11);
		assert.equal(range.endLine, 12);
		assert.ok(range.snippet.includes("-if (!token) return false;"));
		assert.ok(range.snippet.includes("+const decoded = decode(token);"));

		// Esc exits visual mode first, staying in review mode
		const esc1 = ctrl.handleKey("\x1b");
		assert.equal(esc1.type, "handled");
		assert.equal(ctrl.getState().visualMode, false);
		assert.equal(ctrl.getState().active, true);

		// Second Esc exits review mode
		const esc2 = ctrl.handleKey("\x1b");
		assert.equal(esc2.type, "exit_review");
		assert.equal(ctrl.getState().active, false);
	});

	it("jumps between commented hunks with n and p", () => {
		const ctrl = new DiffReviewController(makeSampleFiles());
		ctrl.setActive(true);

		ctrl.store.addComment({
			filePath: "src/auth.ts",
			hunkIndex: 1,
			hunkHeader: "@@ -40,3 +41,3 @@ function logout()",
			startLine: 41,
			endLine: 41,
			snippet: "+await session.destroy();",
			body: "Handle rejection",
		});
		ctrl.store.addComment({
			filePath: "src/router.ts",
			hunkIndex: 0,
			hunkHeader: "@@ -1,0 +1,2 @@",
			startLine: 1,
			endLine: 2,
			snippet: "+export function route() {",
			body: "Add types",
		});

		// Start at auth.ts hunk 0 -> n -> auth.ts hunk 1
		ctrl.handleKey("n");
		assert.equal(ctrl.getState().filePath, "src/auth.ts");
		assert.equal(ctrl.getState().hunkIndex, 1);

		// n -> router.ts hunk 0
		ctrl.handleKey("n");
		assert.equal(ctrl.getState().filePath, "src/router.ts");
		assert.equal(ctrl.getState().hunkIndex, 0);

		// n wraps around -> auth.ts hunk 1
		ctrl.handleKey("n");
		assert.equal(ctrl.getState().filePath, "src/auth.ts");
		assert.equal(ctrl.getState().hunkIndex, 1);

		// p wraps backwards -> router.ts hunk 0
		ctrl.handleKey("p");
		assert.equal(ctrl.getState().filePath, "src/router.ts");
		assert.equal(ctrl.getState().hunkIndex, 0);
	});
});

describe("Inline composer & comment CRUD", () => {
	it("creates, edits, and deletes comments via keyboard input", () => {
		const ctrl = new DiffReviewController(makeSampleFiles());
		ctrl.setActive(true);

		// Open composer with 'c'
		ctrl.handleKey("c");
		assert.equal(ctrl.getState().composer?.active, true);

		// Type "Fix bug", move left 3, insert "auth ", backspace, etc.
		for (const ch of "Fix bug") ctrl.handleKey(ch);
		ctrl.handleKey("\x1b[D"); // Left
		ctrl.handleKey("\x1b[D"); // Left
		ctrl.handleKey("\x1b[D"); // Left (before 'b')
		for (const ch of "auth ") ctrl.handleKey(ch);
		ctrl.handleKey("\x7f"); // Backspace removes space
		ctrl.handleKey(" "); // Put space back
		assert.equal(ctrl.getState().composer?.text, "Fix auth bug");

		// Save with Enter
		const saved = ctrl.handleKey("\r");
		assert.equal(saved.type, "comment_saved");
		assert.equal(ctrl.getState().composer, undefined);
		assert.equal(ctrl.store.getPendingCount(), 1);

		// Edit with 'e'
		ctrl.handleKey("e");
		assert.equal(ctrl.getState().composer?.mode, "edit");
		assert.equal(ctrl.getState().composer?.text, "Fix auth bug");
		ctrl.handleKey("!");
		const edited = ctrl.handleKey("\r");
		assert.equal(edited.type, "comment_saved");
		assert.equal(ctrl.store.getComments()[0].body, "Fix auth bug!");

		// Open composer and cancel with Esc
		ctrl.handleKey("c");
		ctrl.handleKey("x");
		ctrl.handleKey("\x1b");
		assert.equal(ctrl.getState().composer, undefined);
		assert.equal(ctrl.store.getPendingCount(), 1);

		// Delete with 'd'
		const del = ctrl.handleKey("d");
		assert.equal(del.type, "comment_deleted");
		assert.equal(ctrl.store.getPendingCount(), 0);
	});
});

describe("Batch prompt formatting, markSent/clearPending & persistence", () => {
	it("formats grouped Markdown batch prompt and supports markSent vs clearPending", () => {
		const store = new DiffReviewStore();
		const c1 = store.addComment({
			filePath: "src/auth.ts",
			hunkIndex: 0,
			hunkHeader: "@@ -10,5 +10,6 @@ function verifyToken()",
			startLine: 11,
			endLine: 12,
			snippet: "-if (!token) return false;\n+if (!token) throw new AuthError();",
			body: "Avoid throwing raw error without status code.",
		});
		const c2 = store.addComment({
			filePath: "src/router.ts",
			hunkIndex: 0,
			hunkHeader: "@@ -1,0 +1,2 @@",
			startLine: 1,
			endLine: 1,
			snippet: "+export function route() {",
			body: "Add explicit return type.",
		});

		const prompt = formatReviewBatchPrompt(store.getComments());
		assert.ok(prompt.includes("2 diff review comments"));
		assert.ok(prompt.includes("### `src/auth.ts`"));
		assert.ok(prompt.includes("### `src/router.ts`"));
		assert.ok(prompt.includes("**L11-L12**"));
		assert.ok(prompt.includes("**L1**"));
		assert.ok(prompt.includes("```diff"));
		assert.ok(prompt.includes("Avoid throwing raw error without status code."));

		// markSent keeps comments in store with sent=true
		assert.equal(store.markSent([c1.id]), 1);
		assert.equal(store.getPendingCount(), 1);
		assert.equal(store.getComments({ includeSent: true }).length, 2);

		// clearPending removes only unsent comments
		assert.equal(store.clearPending(), 1);
		assert.equal(store.getPendingCount(), 0);
		assert.equal(store.getComments({ includeSent: true }).length, 1);
		assert.equal(store.getComments({ includeSent: true })[0].id, c1.id);
		assert.equal(store.getCommentById(c2.id), undefined);
	});

	it("round-trips comments through JSON serialization and handles malformed input", () => {
		const store = new DiffReviewStore();
		store.addComment({
			filePath: "src/auth.ts",
			hunkIndex: 0,
			hunkHeader: "@@ -10,5 +10,6 @@",
			startLine: 10,
			endLine: 12,
			snippet: "+const x = 1;",
			body: "Check nullability",
		});

		const raw = serializeDiffReviewComments(store.getComments({ includeSent: true }));
		const restored = DiffReviewStore.fromJSON(raw);
		assert.equal(restored.getPendingCount(), 1);
		assert.equal(restored.getComments()[0].body, "Check nullability");

		assert.deepEqual(deserializeDiffReviewComments("not-json"), []);
		assert.deepEqual(deserializeDiffReviewComments(JSON.stringify({ comments: [{ bad: true }] })), []);
	});
});

describe("renderDiffReviewViewport", () => {
	it("renders hunk indicator, comments, composer, footer hints, and respects exact width/height", () => {
		const ctrl = new DiffReviewController(makeSampleFiles());
		ctrl.setActive(true);
		ctrl.store.addComment({
			filePath: "src/auth.ts",
			hunkIndex: 0,
			hunkHeader: "@@ -10,5 +10,6 @@ function verifyToken()",
			startLine: 11,
			endLine: 12,
			snippet: "+if (!token) throw new AuthError();",
			body: "Include 401 status code.",
		});

		// Standard width
		const res = renderDiffReviewViewport({ controller: ctrl, width: 80, height: 18, focused: true });
		assert.equal(res.lines.length, 18);
		assert.equal(res.pendingCount, 1);
		assert.ok(res.statusLine.includes("Hunk 1/2"));
		for (const line of res.lines) {
			assert.ok(visibleWidth(line) <= 80, `Line exceeded width 80: ${visibleWidth(line)}`);
			assert.equal(/\x1b\[48;2;/.test(line), false, "Must not use hardcoded RGB backgrounds");
		}
		const plain = res.lines.map(stripAnsi).join("\n");
		assert.ok(plain.includes("Hunk 1/2"));
		assert.ok(plain.includes("Include 401 status code."));
		assert.ok(plain.includes("[c] comment"));
		assert.ok(plain.includes("[S] send all (1)"));

		// With inline composer active on narrow 40-col viewport
		ctrl.handleKey("c");
		for (const ch of "Hello") ctrl.handleKey(ch);
		const narrow = renderDiffReviewViewport({ controller: ctrl, width: 40, height: 14, focused: true });
		assert.equal(narrow.lines.length, 14);
		for (const line of narrow.lines) {
			assert.ok(visibleWidth(line) <= 40, `Narrow line exceeded width 40: ${visibleWidth(line)}`);
			assert.equal(/\x1b\[48;2;/.test(line), false);
		}
		const narrowPlain = narrow.lines.map(stripAnsi).join("\n");
		assert.ok(narrowPlain.includes("Hello"));
	});

	it("renders cleanly when there are no files", () => {
		const ctrl = new DiffReviewController([]);
		const res = renderDiffReviewViewport({ controller: ctrl, width: 40, height: 8 });
		assert.equal(res.lines.length, 8);
		for (const line of res.lines) {
			assert.ok(visibleWidth(line) <= 40);
		}
	});

	it("renders visible cursor in empty composer and horizontally scrolls long composer text", () => {
		const ctrl = new DiffReviewController(makeSampleFiles());
		ctrl.setActive(true);
		ctrl.handleKey("c");

		const emptyRes = renderDiffReviewViewport({ controller: ctrl, width: 40, height: 14, focused: true });
		const joinedEmpty = emptyRes.lines.join("\n");
		assert.ok(joinedEmpty.includes(CURSOR_MARKER), "Empty composer must emit CURSOR_MARKER");
		assert.ok(joinedEmpty.includes("\x1b[7m"), "Empty composer must render visible inverse cursor");

		// Type a string much wider than the narrow composer box
		const longMsg = "0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ_TAIL";
		for (const ch of longMsg) ctrl.handleKey(ch);
		const scrolledRes = renderDiffReviewViewport({ controller: ctrl, width: 32, height: 14, focused: true });
		const joinedScrolled = scrolledRes.lines.join("\n");
		assert.ok(joinedScrolled.includes(CURSOR_MARKER), "Scrolled composer must emit CURSOR_MARKER");
		assert.ok(stripAnsi(joinedScrolled).includes("_TAIL"), "Horizontal scroll must keep cursor tail visible");
		for (const line of scrolledRes.lines) {
			assert.ok(visibleWidth(line) <= 32);
		}
	});

	it("scrolls long hunks to keep lineCursor visible, aligns post-scroll hitRegions, and executes handleHitAction", () => {
		const manyLines = [
			{ kind: "hunk" as const, text: "@@ -1,25 +1,25 @@ longHunk()" },
			...Array.from({ length: 25 }, (_, i) => ({
				kind: "ctx" as const,
				text: `const line_${i} = ${i};`,
			})),
		];
		const ctrl = new DiffReviewController([
			{ path: "src/long.ts", status: "M", added: 0, removed: 0, lines: manyLines },
		]);
		ctrl.setActive(true);
		for (let i = 0; i < 20; i++) ctrl.nextLine();
		assert.equal(ctrl.getState().lineCursor, 20);

		const res = renderDiffReviewViewport({ controller: ctrl, width: 80, height: 10, xOffset: 2, yOffset: 3 });
		assert.equal(res.lines.length, 10);
		const plain = res.lines.map(stripAnsi).join("\n");
		assert.ok(plain.includes("const line_20 = 20;"), "Viewport must scroll to keep lineCursor visible");

		const lineRegions = res.hitRegions.filter((r) => r.action.type === "select_line");
		assert.ok(lineRegions.length > 0 && lineRegions.length <= 8);
		const targetRegion = lineRegions.find((r) => r.action.type === "select_line" && r.action.lineIndex === 20);
		assert.ok(targetRegion, "Visible line 20 must have a hitRegion");
		assert.ok(targetRegion.y >= 4 && targetRegion.y <= 11, "Hit region y must be within visible post-scroll bounds");

		// Clicking another visible line updates lineCursor via handleHitAction
		const firstVisible = lineRegions[0]!;
		assert.equal(ctrl.handleHitAction(firstVisible).type, "handled");
		if (firstVisible.action.type === "select_line") {
			assert.equal(ctrl.getState().lineCursor, firstVisible.action.lineIndex);
		}

		// Footer exit_review hit region works via handleHitAction
		const exitRegion = res.hitRegions.find((r) => r.action.type === "exit_review");
		assert.ok(exitRegion, "Footer exit_review hitRegion should be emitted when visible");
		assert.equal(ctrl.handleHitAction(exitRegion).type, "exit_review");
		assert.equal(ctrl.getState().active, false);
	});

	it("sanitizes CSI escape sequences from diff lines, headers, paths, comments, and pasted composer input", () => {
		const csi = "\x1b[2J\x1b[H";
		const ctrl = new DiffReviewController([
			{
				path: `src/${csi}evil.ts`,
				status: "M",
				added: 1,
				removed: 0,
				lines: [
					{ kind: "hunk", text: `@@ -1,1 +1,2 @@ ${csi}fn()` },
					{ kind: "add", text: `const x = "${csi}pwn";` },
				],
			},
		]);
		ctrl.setActive(true);
		ctrl.store.addComment({
			filePath: `src/${csi}evil.ts`,
			hunkIndex: 0,
			hunkHeader: `@@ -1,1 +1,2 @@ ${csi}fn()`,
			startLine: 1,
			endLine: 1,
			snippet: "+x",
			body: `Fix ${csi}now`,
		});

		// Also open composer and send bracketed paste with embedded CSI and CR/LF
		ctrl.handleKey("c");
		ctrl.handleKey(`\x1b[200~hello${csi}\r\nworld\x1b[201~`);
		assert.equal(ctrl.getState().composer?.text, "helloworld");

		const res = renderDiffReviewViewport({ controller: ctrl, width: 80, height: 16 });
		const rawOut = res.lines.join("\n");
		assert.equal(rawOut.includes("\x1b[2J"), false, "Must strip CSI 2J");
		assert.equal(rawOut.includes("\x1b[H"), false, "Must strip CSI H");
		assert.equal(res.statusLine.includes("\x1b[2J"), false, "Must strip CSI from statusLine");
	});

	it("supports Kitty CSI-u keys, ignores key-release events, and does not submit empty batch on S", () => {
		const ctrl = new DiffReviewController(makeSampleFiles());
		ctrl.setActive(true);

		// S with 0 pending comments must NOT emit submit_batch
		const emptySubmit = ctrl.handleKey("S");
		assert.equal(emptySubmit.type, "handled");

		// Key-release event for 'c' (CSI 99;1:3u) must be ignored
		const rel = ctrl.handleKey("\x1b[99;1:3u");
		assert.equal(rel.type, "none");
		assert.equal(ctrl.getState().composer, undefined);

		// Kitty CSI-u press for 'v' (CSI 118u) toggles visual mode
		ctrl.handleKey("\x1b[118u");
		assert.equal(ctrl.getState().visualMode, true);

		// Kitty CSI-u Escape (CSI 27u) exits visual mode
		ctrl.handleKey("\x1b[27u");
		assert.equal(ctrl.getState().visualMode, false);
	});

	it("strictly respects narrow 14x4 viewport bounds without overflowing", () => {
		const ctrl = new DiffReviewController(makeSampleFiles());
		ctrl.setActive(true);
		const res = renderDiffReviewViewport({ controller: ctrl, width: 14, height: 4, focused: true });
		assert.equal(res.lines.length, 4);
		for (const line of res.lines) {
			assert.ok(visibleWidth(line) <= 14, `Line exceeded strict width 14: ${visibleWidth(line)}`);
		}
	});
});

describe("Edge cases: Markdown fences, line ranges, no-newline markers & setFiles", () => {
	it("uses a dynamic backtick fence longer than any backtick run in the snippet", () => {
		const store = new DiffReviewStore();
		store.addComment({
			filePath: "README.md",
			hunkIndex: 0,
			hunkHeader: "@@ -1,3 +1,3 @@",
			startLine: 1,
			endLine: 3,
			snippet: "+\`\`\`ts\n+const a = 1;\n+\`\`\`",
			body: "Fix example",
		});
		const prompt = formatReviewBatchPrompt(store.getComments());
		assert.ok(prompt.includes("\`\`\`\`diff\n"), "Must use 4-backtick fence when snippet contains triple backticks");
		assert.ok(prompt.includes("\n\`\`\`\`\nFix example"), "Must close with matching 4-backtick fence");
	});

	it("computes non-inverted line ranges across deletions and additions", () => {
		const ctrl = new DiffReviewController([
			{
				path: "src/shift.ts",
				status: "M",
				added: 1,
				removed: 1,
				lines: [
					{ kind: "hunk", text: "@@ -50,1 +10,1 @@" },
					{ kind: "del", text: "oldLineAt50();" },
					{ kind: "add", text: "newLineAt10();" },
				],
			},
		]);
		const range = ctrl.getSelectedLineRange();
		assert.ok(range);
		assert.ok(range.startLine <= range.endLine, `Range must not be inverted: L${range.startLine}-L${range.endLine}`);
		assert.equal(range.startLine, 10);
		assert.equal(range.endLine, 10);
	});

	it("skips \\ No newline markers, computes fallback hunk counts, and handles 0-line synthetic hunks", () => {
		const hunks = parseDiffHunks([
			{ kind: "hunk", text: "@@ -1,2 +1,2 @@" },
			{ kind: "del", text: "old" },
			{ kind: "ctx", text: "\\ No newline at end of file" },
			{ kind: "add", text: "new" },
		]);
		assert.equal(hunks[0].lines.length, 2);
		assert.equal(hunks[0].lines[0].oldLine, 1);
		assert.equal(hunks[0].lines[1].newLine, 1);

		const fallback = parseDiffHunks([
			{ kind: "ctx", lineNo: 3, text: "a" },
			{ kind: "del", text: "b" },
			{ kind: "add", text: "c" },
			{ kind: "add", text: "d" },
		]);
		assert.equal(fallback[0].oldCount, 2);
		assert.equal(fallback[0].newCount, 3);

		const synthetic = parseDiffHunks([
			{ kind: "hunk", text: "@@ modified foo.ts in ckpt1 @@" },
		]);
		assert.equal(synthetic.length, 1);
		assert.equal(synthetic[0].lines.length, 0);
		const ctrl = new DiffReviewController([
			{ path: "foo.ts", status: "M", added: 0, removed: 0, lines: [{ kind: "hunk", text: "@@ modified foo.ts in ckpt1 @@" }] },
		]);
		const res = renderDiffReviewViewport({ controller: ctrl, width: 50, height: 8 });
		assert.equal(res.lines.length, 8);
	});

	it("setFiles skips an empty first file and cancels a stale composer when its target file disappears", () => {
		const files = makeSampleFiles();
		// Put src/empty.ts first
		const ctrl = new DiffReviewController([files[1]!, files[0]!]);
		assert.equal(ctrl.getState().filePath, "src/auth.ts");
		assert.equal(ctrl.getState().fileIndex, 1);

		ctrl.handleKey("c");
		assert.equal(ctrl.getState().composer?.active, true);

		// Remove src/auth.ts -> stale composer must be cancelled
		ctrl.setFiles([files[2]!]);
		assert.equal(ctrl.getState().filePath, "src/router.ts");
		assert.equal(ctrl.getState().composer, undefined);
	});

	it("renders side-by-side split diff on wide viewports, selects preferredFile cleanly, and supports H/L file switching & q exit", () => {
		const files = makeSampleFiles();
		const ctrl = new DiffReviewController(files);
		assert.equal(ctrl.getState().filePath, "src/auth.ts");

		// Opening with preferredFile selects that exact file even after reviewing another file
		ctrl.setFiles(files, "src/router.ts");
		assert.equal(ctrl.getState().filePath, "src/router.ts");
		ctrl.setFiles(files, "src/auth.ts");
		assert.equal(ctrl.getState().filePath, "src/auth.ts");

		// Verify split row pairing (contiguous del + add paired side-by-side)
		const hunk = ctrl.getCurrentHunk()!;
		const splitRows = buildSplitDiffRows(hunk.lines);
		assert.ok(splitRows.some((r) => r.left?.kind === "del" && r.right?.kind === "add"), "del and add should pair side-by-side");
		assert.ok(splitRows.some((r) => r.left?.kind === "ctx" && r.right?.kind === "ctx"), "context lines should appear on both sides");

		// Wide viewport renders split diff side-by-side without OLD/NEW label clutter & strict width/height bounds
		const wide = renderDiffReviewViewport({ controller: ctrl, width: 120, height: 24 });
		assert.equal(wide.lines.length, 24);
		const plainWide = wide.lines.map((l) => l.replace(/\x1b\[[0-9;]*[a-zA-Z]/g, "")).join("\n");
		assert.equal(plainWide.includes("OLD (before)"), false, "wide viewport should not render OLD (before) header");
		assert.equal(plainWide.includes("NEW (after)"), false, "wide viewport should not render NEW (after) header");
		assert.ok(plainWide.includes("return false;") && plainWide.includes("AuthError"), "wide viewport should render paired old/new lines");
		assert.ok(wide.lines.some((l) => l.includes(" ▎ ") || l.includes(" │ ") || l.includes(" | ")), "wide viewport should render split divider");
		for (const line of wide.lines) {
			assert.ok(visibleWidth(line) <= 120, `Split line exceeded width 120: ${visibleWidth(line)}`);
			assert.equal(/\x1b\[[0-9;]*48[;:]/.test(line), false, "Split diff must not leak forced RGB/256 backgrounds");
		}

		// Narrow viewport (< 72 innerWidth) falls back to unified layout cleanly
		const narrow = renderDiffReviewViewport({ controller: ctrl, width: 60, height: 14 });
		const plainNarrow = narrow.lines.map((l) => l.replace(/\x1b\[[0-9;]*[a-zA-Z]/g, "")).join("\n");
		assert.equal(plainNarrow.includes(" ▎ "), false, "narrow viewport should fall back to unified layout");

		// H/L switches files and q exits review mode
		ctrl.setActive(true);
		ctrl.handleKey("L");
		assert.equal(ctrl.getState().filePath, "src/empty.ts");
		ctrl.handleKey("L");
		assert.equal(ctrl.getState().filePath, "src/router.ts");
		ctrl.handleKey("H");
		assert.equal(ctrl.getState().filePath, "src/empty.ts");
		const exitAction = ctrl.handleKey("q");
		assert.equal(exitAction.type, "exit_review");
		assert.equal(ctrl.getState().active, false);
	});


	it("strips duplicate leading diff sigils and omits redundant cursor arrows in split & unified modes", () => {
		const ctrl = new DiffReviewController([
			{
				path: "src/clean.ts",
				status: "M",
				added: 2,
				removed: 1,
				lines: [
					{ kind: "hunk", text: "@@ -1,2 +1,3 @@" },
					{ kind: "ctx", lineNo: 1, text: " const a = 1;" },
					{ kind: "del", lineNo: 2, text: "-const oldVal = 2;" },
					{ kind: "add", lineNo: 2, text: "+const newVal = 3;" },
					{ kind: "add", lineNo: 3, text: "+const extra = 4;" },
				],
			},
		]);

		// Split mode: active cursor row highlighted via inverse SGR, no ▸ arrow in diff gutter, no "+ +" or "- -"
		const splitRes = renderDiffReviewViewport({ controller: ctrl, width: 110, height: 14, showFilePanel: false });
		const splitPlain = splitRes.lines.map((l) => l.replace(/\x1b\[[0-9;]*[a-zA-Z]/g, "")).join("\n");
		assert.equal(splitPlain.includes("▸"), false, "Split diff gutter must not render redundant ▸ cursor arrow");
		assert.equal(splitPlain.includes("+ +"), false, "Split diff must not duplicate + sigil");
		assert.equal(splitPlain.includes("- -"), false, "Split diff must not duplicate - sigil");
		assert.ok(splitPlain.includes("2 + const newVal = 3;"), `Expected clean "2 + const newVal = 3;" in:\n${splitPlain}`);
		assert.ok(splitPlain.includes("2 - const oldVal = 2;"), `Expected clean "2 - const oldVal = 2;" in:\n${splitPlain}`);
		assert.ok(splitRes.lines.some((l) => l.includes("\x1b[7m")), "Active cursor line must be highlighted");

		// Unified mode: same clean gutter with no duplicate sigils
		const uniRes = renderDiffReviewViewport({ controller: ctrl, width: 60, height: 14, layout: "unified" });
		const uniPlain = uniRes.lines.map((l) => l.replace(/\x1b\[[0-9;]*[a-zA-Z]/g, "")).join("\n");
		assert.equal(uniPlain.includes("+ +"), false, "Unified diff must not duplicate + sigil");
		assert.equal(uniPlain.includes("- -"), false, "Unified diff must not duplicate - sigil");
		assert.ok(uniPlain.includes("+ const newVal = 3;"));

		// Batch snippet also avoids "++"
		const range = ctrl.getSelectedLineRange();
		assert.ok(range);
		assert.equal(range.snippet.includes("++"), false, "Batch snippet must not double-prefix ++");
		assert.equal(range.snippet.includes("--"), false, "Batch snippet must not double-prefix --");
	});


	it("renders an auto-collapsing Files side panel (minimized [F] rail when unfocused, expanded Files sidebar when focused)", () => {
		const files = makeSampleFiles();
		const ctrl = new DiffReviewController(files);
		ctrl.setActive(true);
		assert.equal(ctrl.getState().focus, "diff");

		// Unfocused (diff focus): auto-collapsed 6-col [F] rail with clickable focus_files hit region
		const collapsed = renderDiffReviewViewport({ controller: ctrl, width: 120, height: 18 });
		assert.equal(collapsed.lines.length, 18);
		const collapsedPlain = collapsed.lines.map((l) => l.replace(/\x1b\[[0-9;]*[a-zA-Z]/g, "")).join("\n");
		assert.ok(collapsedPlain.includes("[F]"), "Collapsed review mode should show [F] rail");
		assert.ok(collapsedPlain.includes("1/3"), "Collapsed [F] rail should show file index/count");
		assert.equal(collapsedPlain.includes("Files (3)"), false, "Files sidebar must be collapsed when diff is focused");
		const railHit = collapsed.hitRegions.find((r) => r.action.type === "focus_files");
		assert.ok(railHit, "Collapsed rail must emit focus_files hit region");
		for (const line of collapsed.lines) {
			assert.ok(visibleWidth(line) <= 120);
			assert.equal(/\x1b\[[0-9;]*48[;:]/.test(line), false);
		}

		// Clicking the rail (or pressing f / h / Tab) auto-expands the Files sidebar
		ctrl.handleHitAction(railHit!);
		assert.equal(ctrl.getState().focus, "files");
		const expanded = renderDiffReviewViewport({ controller: ctrl, width: 120, height: 18 });
		const expandedPlain = expanded.lines.map((l) => l.replace(/\x1b\[[0-9;]*[a-zA-Z]/g, "")).join("\n");
		assert.ok(expandedPlain.includes("Files (3)"), "Expanded sidebar must render Files (3) header");
		assert.ok(expandedPlain.includes("src/auth.ts") && expandedPlain.includes("src/router.ts"), "Expanded sidebar must list changed files");
		for (const line of expanded.lines) {
			assert.ok(visibleWidth(line) <= 120);
			assert.equal(/\x1b\[[0-9;]*48[;:]/.test(line), false);
		}

		// j/k in expanded sidebar live-switches file; Enter auto-collapses back to diff on that file
		ctrl.handleKey("j"); // src/empty.ts
		ctrl.handleKey("j"); // src/router.ts
		assert.equal(ctrl.getState().filePath, "src/router.ts");
		ctrl.handleKey("\r");
		assert.equal(ctrl.getState().focus, "diff", "Enter must auto-collapse Files sidebar back to diff");
		assert.equal(ctrl.getState().filePath, "src/router.ts");

		// f expands again, clicking a file row selects & auto-collapses
		ctrl.handleKey("f");
		assert.equal(ctrl.getState().focus, "files");
		const expanded2 = renderDiffReviewViewport({ controller: ctrl, width: 120, height: 18 });
		const authHit = expanded2.hitRegions.find((r) => r.action.type === "select_file" && r.action.fileIndex === 0);
		assert.ok(authHit, "Expanded sidebar must emit select_file hit regions");
		ctrl.handleHitAction(authHit!);
		assert.equal(ctrl.getState().filePath, "src/auth.ts");
		assert.equal(ctrl.getState().focus, "diff");

		// h expands, Esc collapses back to diff without exiting; second Esc exits review
		ctrl.handleKey("h");
		assert.equal(ctrl.getState().focus, "files");
		const collapseAct = ctrl.handleKey("\x1b");
		assert.equal(collapseAct.type, "handled");
		assert.equal(ctrl.getState().focus, "diff");
		assert.equal(ctrl.getState().active, true);
		const exitAct = ctrl.handleKey("\x1b");
		assert.equal(exitAct.type, "exit_review");
		assert.equal(ctrl.getState().active, false);
	});
});
