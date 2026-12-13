import assert from "node:assert/strict";
import test from "node:test";
import { visibleWidth } from "@earendil-works/pi-tui";
import { FuzzyCommandEngine } from "../extensions/lazypi/fuzzy-commands.ts";
import {
	PromptInput,
	findNextWordBoundary,
	findPrevWordBoundary,
	wrapPromptVisualLines,
} from "../extensions/lazypi/prompt-input.ts";

function stripAnsi(s: string): string {
	return s.replace(/\x1b\[[0-9;?]*[a-zA-Z]/g, "").replace(/\x1b_pi:c\x07/g, "");
}

function makePrompt(): PromptInput {
	const fuzzy = new FuzzyCommandEngine({
		getCommands: () => [],
		getModels: () => [],
		getCheckpoints: () => [],
	});
	return new PromptInput(fuzzy);
}

test("Ctrl+Left / Ctrl+Right skip words and punctuation across terminals (xterm, Kitty, Alt)", () => {
	const p = makePrompt();
	p.setText("fix foo/bar.ts and baz");
	assert.equal(p.getCursor(), 22);

	// xterm Ctrl+Left: \x1b[1;5D
	p.handleInput("\x1b[1;5D"); // before "baz"
	assert.equal(p.getCursor(), 19);
	p.handleInput("\x1b[1;5D"); // before "and"
	assert.equal(p.getCursor(), 15);
	p.handleInput("\x1b[57417;5u"); // Kitty Ctrl+Left -> before "ts"
	assert.equal(p.getCursor(), 12);
	p.handleInput("\x1b[1;3D"); // Alt+Left -> before "."
	assert.equal(p.getCursor(), 11);

	// Ctrl+Right forward
	p.handleInput("\x1b[1;5C"); // after "."
	assert.equal(p.getCursor(), 12);
	p.handleInput("\x1b[1;5C"); // after "ts"
	assert.equal(p.getCursor(), 14);
	p.handleInput("\x1b[1;5C"); // after "and"
	assert.equal(p.getCursor(), 18);
	p.handleInput("\x1b[1;5C"); // after "baz"
	assert.equal(p.getCursor(), 22);

	assert.equal(findPrevWordBoundary("line1\nline2", 6), 5);
	assert.equal(findNextWordBoundary("line1\nline2", 5), 6);
});

test("Ctrl+Backspace deletes whole words across Kitty CSI-u, modifyOtherKeys, legacy BS, Alt+Bksp, and Ctrl+Delete", () => {
	const p = makePrompt();
	p.setText("one two three four five");

	// Kitty CSI-u Ctrl+Backspace (Alacritty / Ghostty / Kitty)
	p.handleInput("\x1b[127;5u");
	assert.equal(p.getText(), "one two three four ");

	// modifyOtherKeys Ctrl+Backspace
	p.handleInput("\x1b[27;5;127~");
	assert.equal(p.getText(), "one two three ");

	// Legacy Ctrl+Backspace (\x08 / BS in Alacritty legacy / tmux)
	p.handleInput("\x08");
	assert.equal(p.getText(), "one two ");

	// Kitty codepoint 8 Ctrl+Backspace
	p.handleInput("\x1b[8;5u");
	assert.equal(p.getText(), "one ");

	// Plain Backspace (\x7f) still deletes a single character!
	p.handleInput("\x7f");
	assert.equal(p.getText(), "one");

	// Forward word delete with Ctrl+Delete (\x1b[3;5~)
	p.setText("alpha beta gamma");
	p.handleInput("\x1b[1;5D"); // before gamma
	p.handleInput("\x1b[1;5D"); // before beta
	p.handleInput("\x1b[3;5~"); // delete "beta"
	assert.equal(p.getText(), "alpha  gamma");
});

test("multiline and wrapped prompts automatically grow prompt box height and scroll above cap", () => {
	const p = makePrompt();

	// Empty / single line -> 3 rows (top + 1 body + bottom)
	assert.equal(p.measureBoxHeight(60, 6), 3);
	let box = p.renderPromptBox({ width: 60, focused: true, streaming: false, maxInnerLines: 6 });
	assert.equal(box.length, 3);

	// Explicit Shift+Enter newline grows box to 4 rows, then 5 rows
	p.setText("first line");
	p.handleInput("\x1b[13;2u"); // Shift+Enter
	assert.equal(p.getText(), "first line\n");
	assert.equal(p.measureBoxHeight(60, 6), 4);
	p.handleInput("second line");
	p.handleInput("\x0a"); // Ctrl+J
	p.handleInput("third line");
	assert.equal(p.measureBoxHeight(60, 6), 5);

	box = p.renderPromptBox({ width: 60, focused: true, streaming: false, maxInnerLines: 6 });
	assert.equal(box.length, 5);
	for (const line of box) {
		assert.equal(visibleWidth(line), 60);
	}
	const plain = stripAnsi(box.join("\n"));
	assert.ok(plain.includes("❯ first line"));
	assert.ok(plain.includes("second line"));
	assert.ok(plain.includes("third line"));

	// Up arrow moves cursor from line 3 -> line 2 -> line 1 without leaving multiline text
	p.handleInput("\x1b[A");
	assert.ok(p.getCursor() >= 11 && p.getCursor() <= 22);
	p.handleInput("\x1b[A");
	assert.ok(p.getCursor() <= 10);

	// Long single line soft-wraps automatically and grows box height
	p.setText("one two three four five six seven eight nine ten eleven twelve");
	const wrapped = wrapPromptVisualLines(p.getText(), 24);
	assert.ok(wrapped.length >= 3);
	assert.equal(p.measureBoxHeight(31, 6), wrapped.length + 2);

	// Exceeding maxInnerLines caps height at maxInnerLines + 2 and shows Lx/N indicator
	p.setText("l1\nl2\nl3\nl4\nl5\nl6\nl7\nl8");
	const capped = p.renderPromptBox({ width: 50, focused: true, streaming: false, maxInnerLines: 4 });
	assert.equal(capped.length, 6); // 4 inner + 2 borders
	assert.ok(stripAnsi(capped.at(-1)!).includes("L8/8"));
	for (const line of capped) {
		assert.equal(visibleWidth(line), 50);
	}

	// Clearing resets back to sleek 3-row box
	p.clear();
	assert.equal(p.measureBoxHeight(60, 6), 3);
});
