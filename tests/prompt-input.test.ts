import assert from "node:assert/strict"; import test from "node:test"; import { visibleWidth } from "@earendil-works/pi-tui"; import { FuzzyCommandEngine } from "../extensions/lazypi/fuzzy-commands.ts";
import { PromptInput, findNextWordBoundary, findPrevWordBoundary, wrapPromptVisualLines } from "../extensions/lazypi/prompt-input.ts"; import { stripAnsi } from "./test-helpers.ts";

function makePrompt(): PromptInput {
	return new PromptInput(new FuzzyCommandEngine({ getCommands: () => [], getModels: () => [], getCheckpoints: () => [] }));
}

test("Ctrl+Left / Ctrl+Right skip words and punctuation across terminals (xterm, Kitty, Alt)", () => {
	const p = makePrompt(); p.setText("fix foo/bar.ts and baz"); assert.equal(p.getCursor(), 22);
	for (const [seq, cursor] of [
		["\x1b[1;5D", 19],
		["\x1b[1;5D", 15],
		["\x1b[57417;5u", 12],
		["\x1b[1;3D", 11],
		["\x1b[1;5C", 12],
		["\x1b[1;5C", 14],
		["\x1b[1;5C", 18],
		["\x1b[1;5C", 22],
	] as Array<[string, number]>) {
		p.handleInput(seq); assert.equal(p.getCursor(), cursor, seq);
	}
	assert.equal(findPrevWordBoundary("line1\nline2", 6), 5); assert.equal(findNextWordBoundary("line1\nline2", 5), 6);
});

test("Ctrl+Backspace deletes whole words across Kitty CSI-u, modifyOtherKeys, legacy BS, Alt+Bksp, and Ctrl+Delete", () => {
	const p = makePrompt(); p.setText("one two three four five");
	for (const [seq, expected] of [
		["\x1b[127;5u", "one two three four "],
		["\x1b[27;5;127~", "one two three "],
		["\x08", "one two "],
		["\x1b[8;5u", "one "],
		["\x7f", "one"],
	] as Array<[string, string]>) {
		p.handleInput(seq); assert.equal(p.getText(), expected, seq);
	}
	p.setText("alpha beta gamma"); p.handleInput("\x1b[1;5D"); p.handleInput("\x1b[1;5D"); p.handleInput("\x1b[3;5~"); assert.equal(p.getText(), "alpha  gamma");
});

test("multiline and wrapped prompts automatically grow prompt box height and scroll above cap", () => {
	const p = makePrompt(); assert.equal(p.measureBoxHeight(60, 6), 3); assert.equal(p.renderPromptBox({ width: 60, focused: true, streaming: false, maxInnerLines: 6 }).length, 3); p.setText("first line"); p.handleInput("\x1b[13;2u"); assert.equal(p.getText(), "first line\n");
	assert.equal(p.measureBoxHeight(60, 6), 4); p.handleInput("second line"); p.handleInput("\x0a"); p.handleInput("third line"); assert.equal(p.measureBoxHeight(60, 6), 5); const box = p.renderPromptBox({ width: 60, focused: true, streaming: false, maxInnerLines: 6 }); assert.equal(box.length, 5);
	for (const line of box) assert.equal(visibleWidth(line), 60); const plain = stripAnsi(box.join("\n")); for (const frag of ["first line", "second line", "third line"]) assert.ok(plain.includes(frag), frag); assert.equal(plain.includes("❯"), false); p.handleInput("\x1b[A"); assert.ok(p.getCursor() >= 11 && p.getCursor() <= 22);
	p.handleInput("\x1b[A"); assert.ok(p.getCursor() <= 10); p.setText("one two three four five six seven eight nine ten eleven twelve"); const wrapped = wrapPromptVisualLines(p.getText(), 24); assert.ok(wrapped.length >= 3); assert.equal(p.measureBoxHeight(31, 6), wrapped.length + 2);
	p.setText("l1\nl2\nl3\nl4\nl5\nl6\nl7\nl8"); const capped = p.renderPromptBox({ width: 50, focused: true, streaming: false, maxInnerLines: 4 }); assert.equal(capped.length, 6); assert.ok(stripAnsi(capped.at(-1)!).includes("L8/8")); for (const line of capped) assert.equal(visibleWidth(line), 50);
	p.clear(); assert.equal(p.measureBoxHeight(60, 6), 3);
});

test("PromptInput supports ConPTY chunked bracketed paste, Ctrl+Enter follow-up, and surrogate-safe emoji editing", () => {
	const input = makePrompt(); assert.equal(input.handleInput("\x1b[200~first\r\n").action, "handled"); assert.equal(input.handleInput("second\r\n").action, "handled"); assert.equal(input.handleInput("third\x1b[201~").action, "handled"); assert.equal(input.getText(), "first\nsecond\nthird");
	const sub = input.handleInput("\x1b[13;5u"); assert.equal(sub.action, "submit");
	if (sub.action === "submit") {
		assert.equal(sub.event.mode, "followUp"); assert.equal(sub.event.text, "first\nsecond\nthird");
	}
	input.setText("hi 😀!"); input.handleInput("\x1b[D"); input.handleInput("\x7f"); assert.equal(input.getText(), "hi !"); const wrapped = wrapPromptVisualLines("😀😀😀😀😀", 6); assert.ok(wrapped.length >= 2, "wide emoji line should wrap by display width, not code units");
});
