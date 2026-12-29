import assert from "node:assert/strict";
import test from "node:test";
import { CURSOR_MARKER, visibleWidth } from "@earendil-works/pi-tui";
import {
	BtwOverlayController,
	buildBtwContextSnapshot,
	formatBtwPromotionSeed,
	parseBtwCommand,
} from "../extensions/lazypi/btw-overlay.ts";
import type { Checkpoint } from "../extensions/lazypi/types.ts";

const FORCED_RGB_BG_RE = /\x1b\[48;(?:2;\d+;\d+;\d+|5;\d+)m/;
const ANSI_STRIP_RE = /\x1b_pi:c\x07|\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07]*(?:\x07|\x1b\\)/g;

function stripAnsi(text: string): string {
	return text.replace(ANSI_STRIP_RE, "");
}

function makeCheckpoint(id: string, title: string): Checkpoint {
	return {
		id,
		index: 1,
		title,
		explicitTitle: true,
		pinned: false,
		streaming: false,
		createdAt: 1_700_000_000_000,
		userPrompt: `Prompt for ${id}`,
		assistantText: `Answer for ${id}`,
		thinkingText: "",
		tools: [],
		diffs: [],
	};
}

test("parseBtwCommand parses /btw and /btw <question> cleanly", () => {
	assert.deepEqual(parseBtwCommand("/btw"), { matched: true, question: "" });
	assert.deepEqual(parseBtwCommand("  /BTW   "), { matched: true, question: "" });
	assert.deepEqual(parseBtwCommand("/btw what does @c01 do?"), {
		matched: true,
		question: "what does @c01 do?",
	});
	assert.deepEqual(parseBtwCommand("/btw2 foo"), { matched: false, question: "" });
	assert.deepEqual(parseBtwCommand("hello /btw world"), { matched: false, question: "" });
});

test("buildBtwContextSnapshot is immutable, bounded, resolves @c01 refs with token boundaries, and retains newest messages", () => {
	const messages = [
		{ role: "user", content: "OLDEST_MSG_1" },
		{ role: "assistant", content: [{ type: "text", text: "MIDDLE_MSG_2" }] },
		{ role: "user", content: "NEWEST_MSG_3" },
	];
	const checkpoints = [makeCheckpoint("c01", "Auth refactor"), makeCheckpoint("c02", "DB migration")];

	const snap = buildBtwContextSnapshot({
		sessionId: "sess-1",
		threadName: "main-thread",
		cwd: "/repo",
		messages,
		checkpoints,
		question: "Explain @c01 briefly, ignore foo@c02.com and @c02bar",
		maxChars: 500,
	});

	assert.equal(Object.isFrozen(snap), true);
	assert.equal(Object.isFrozen(snap.referencedCheckpoints), true);
	assert.equal(snap.referencedCheckpoints.length, 1);
	assert.equal(snap.referencedCheckpoints[0]!.id, "c01");
	assert.match(snap.summaryText, /Auth refactor/);
	assert.doesNotMatch(snap.summaryText, /DB migration/);
	assert.match(snap.summaryText, /OLDEST_MSG_1/);
	assert.equal(snap.truncated, false);

	// Original inputs remain untouched
	assert.equal(messages.length, 3);
	assert.equal(checkpoints.length, 2);

	// Under tight maxChars, newest messages are retained while older messages are dropped first
	const manyMsgs = Array.from({ length: 10 }, (_, i) => ({
		role: "user",
		content: `MESSAGE_NUMBER_${String(i + 1).padStart(2, "0")}_PAYLOAD`,
	}));
	const newestKept = buildBtwContextSnapshot({
		sessionId: "sess-1",
		threadName: "t",
		messages: manyMsgs,
		maxChars: 160,
	});
	assert.equal(newestKept.truncated, true);
	assert.ok(newestKept.summaryText.length <= 160, `length ${newestKept.summaryText.length} > 160`);
	assert.match(newestKept.summaryText, /MESSAGE_NUMBER_10_PAYLOAD/);
	assert.doesNotMatch(newestKept.summaryText, /MESSAGE_NUMBER_01_PAYLOAD/);

	// Invalid maxChars (NaN, 0, negative) falls back safely without crashing
	const invalidMax = buildBtwContextSnapshot({
		sessionId: "sess-1",
		messages,
		maxChars: Number.NaN,
	});
	assert.ok(invalidMax.maxChars > 0);
	assert.match(invalidMax.summaryText, /NEWEST_MSG_3/);
});

test("BtwOverlayController streams deltas concurrently, supports abort, retains state across dismiss/re-open, and ignores whitespace questions", async () => {
	let capturedSignal: AbortSignal | undefined;
	let askCalls = 0;
	const controller = new BtwOverlayController({
		getContextInput: () => ({ sessionId: "sess-1", threadName: "t1" }),
		askFn: async ({ question, signal, onDelta }) => {
			askCalls++;
			capturedSignal = signal;
			onDelta(`Echo: ${question.slice(0, 4)}`);
			await new Promise<void>((resolve) => {
				const timer = setTimeout(() => {
					if (!signal.aborted) onDelta(question.slice(4));
					resolve();
				}, 15);
				signal.addEventListener("abort", () => {
					clearTimeout(timer);
					resolve();
				});
			});
		},
	});

	// Whitespace-only question is ignored without calling askFn or pushing a turn
	const emptyTurn = await controller.ask("   \t  ");
	assert.equal(emptyTurn, undefined);
	assert.equal(askCalls, 0);
	assert.equal(controller.getState().turns.length, 0);

	// Open with initial question and stream to completion
	await controller.open("hello world");
	assert.equal(controller.isOpen(), true);
	assert.equal(controller.getState().turns.length, 1);
	assert.equal(controller.getState().turns[0]!.answer, "Echo: hello world");
	assert.equal(controller.getState().turns[0]!.streaming, false);

	// Dismiss while idle preserves turns
	controller.dismiss();
	assert.equal(controller.isOpen(), false);
	assert.equal(controller.getState().turns.length, 1);

	// Re-open retains previous turns
	controller.open();
	assert.equal(controller.isOpen(), true);
	assert.equal(controller.getState().turns.length, 1);

	// Multi-turn follow-up: Esc hides panel WITHOUT aborting the active stream
	let bgCompleted = false;
	const bgPending = controller.ask("second question");
	assert.equal(controller.isStreaming(), true);
	controller.handleKey("\x1b"); // Esc hides panel, stream keeps running in background
	assert.equal(controller.isOpen(), false);
	assert.equal(capturedSignal?.aborted, false, "Esc must NOT abort active /btw stream");
	assert.equal(controller.isStreaming(), true, "stream must keep running in background");
	await bgPending;
	bgCompleted = controller.getState().turns[1]!.answer === "Echo: second question";
	assert.equal(bgCompleted, true, "background stream should finish cleanly while hidden");
	assert.equal(controller.hasUnreadBackgroundResult(), true);

	// Re-opening clears unread badge and displays completed answer
	controller.open();
	assert.equal(controller.isOpen(), true);
	assert.equal(controller.hasUnreadBackgroundResult(), false);

	// Ctrl+C explicitly aborts an active stream and keeps panel open
	const abortPending = controller.ask("third question");
	assert.equal(controller.isStreaming(), true);
	controller.handleKey("\x03"); // Ctrl+C stops stream explicitly
	assert.equal(capturedSignal?.aborted, true, "Ctrl+C should explicitly abort active stream");
	await abortPending;
	assert.equal(controller.isStreaming(), false);
	assert.equal(controller.isOpen(), true);

	// Esc closes when idle
	controller.handleKey("\x1b");
	assert.equal(controller.isOpen(), false);
});

test("BtwOverlayController supports copy, promote-to-fork, clear, keyboard, mouse, and exact footer button hit-region alignment", async () => {
	let copied = "";
	let promotedSeed = "";
	const controller = new BtwOverlayController({
		getContextInput: () => ({ sessionId: "sess-2" }),
		askFn: async ({ question, onDelta }) => {
			onDelta(`Answer to ${question}`);
		},
		copyFn: (text) => {
			copied = text;
		},
		promoteToForkFn: ({ seedPrompt }) => {
			promotedSeed = seedPrompt;
		},
	});

	await controller.open("Why is sky blue?");
	assert.match(formatBtwPromotionSeed(controller.getState().turns), /Why is sky blue\?/);

	// Input typing + backspace
	controller.handleKey("a");
	controller.handleKey("b");
	controller.handleKey("\x7f");
	assert.equal(controller.getState().inputValue, "a");

	// Tab switches to answer focus; y copies, f promotes
	controller.handleKey("\t");
	assert.equal(controller.getState().focus, "answer");
	controller.handleKey("y");
	await new Promise((r) => setTimeout(r, 5));
	assert.equal(copied, "Answer to Why is sky blue?");

	controller.handleKey("f");
	await new Promise((r) => setTimeout(r, 5));
	assert.match(promotedSeed, /Promoted from ephemeral \/btw side-chat/);

	// Verify exact footer button hit-region x..x+width alignment against rendered text (NAV mode)
	const lines = controller.render(100, 20);
	const expectedButtons: Array<[string, string]> = [
		["copy", "[y Copy]"],
		["promote", "[f Promote]"],
		["clear", "[x Clear]"],
		["close", "[Esc Hide]"],
	];
	for (const [type, label] of expectedButtons) {
		const region = controller.getHitRegions().find((r) => r.action.type === type);
		assert.ok(region, `expected ${type} hit region`);
		const plainRow = stripAnsi(lines[region.y]!);
		assert.equal(
			plainRow.slice(region.x, region.x + region.width),
			label,
			`hit region for ${type} misaligned`,
		);
	}

	// Verify xOffset and yOffset shift all hit regions
	controller.render(100, 20, { xOffset: 10, yOffset: 5 });
	const offsetCopy = controller.getHitRegions().find((r) => r.action.type === "copy");
	assert.ok(offsetCopy);
	assert.equal(offsetCopy.x, 12); // 10 + 1 (border) + 1 (leading space)
	assert.equal(offsetCopy.y, 5 + 18); // 5 + actionRowY

	// Click Clear button via mouse using offset coordinates
	const clearRegion = controller.getHitRegions().find((r) => r.action.type === "clear");
	assert.ok(clearRegion, "expected Clear button hit region");
	controller.handleMouse({ x: clearRegion.x, y: clearRegion.y, button: "left" });
	assert.equal(controller.getState().turns.length, 0);
});

test("BtwOverlayController sanitizes CSI/OSC escapes in rendered output and pasted input", async () => {
	const controller = new BtwOverlayController({
		getContextInput: () => ({ sessionId: "sess-sanitize" }),
		askFn: async ({ onDelta }) => {
			onDelta("Safe\x1b[2J\x1b[Htext\x1b]0;evil-title\x07end");
		},
	});

	await controller.open("Question\x1b[2J\x1b[Hhere");

	// Bracketed paste strips embedded CSI & C0 controls while preserving clean multiline newlines
	controller.handleKey("\x1b[200~hello\x1b[2J\r\n\x07world\x1b[201~");
	assert.equal(controller.getState().inputValue, "hello\nworld");

	const lines = controller.render(80, 16);
	for (const line of lines) {
		assert.equal(line.includes("\x1b[2J"), false, "CSI clear screen leaked");
		assert.equal(line.includes("\x1b[H"), false, "CSI cursor home leaked");
		assert.equal(line.includes("\x1b]0;"), false, "OSC title sequence leaked");
	}
});

test("BtwOverlayController renders mid-string inputCursor with CURSOR_MARKER and horizontal scroll", () => {
	const controller = new BtwOverlayController({
		getContextInput: () => ({ sessionId: "sess-cursor" }),
		askFn: async () => "ok",
	});

	controller.open();
	controller.handleKey("abcd");
	controller.handleKey("\x1b[D"); // left -> cursor at 3 ('d')
	controller.handleKey("\x1b[D"); // left -> cursor at 2 ('c')
	assert.equal(controller.getState().inputCursor, 2);

	// Insert mid-string
	controller.handleKey("X");
	assert.equal(controller.getState().inputValue, "abXcd");
	assert.equal(controller.getState().inputCursor, 3); // on 'c'

	const lines = controller.render(40, 10);
	const inputRow = lines.find((l) => l.includes(CURSOR_MARKER));
	assert.ok(inputRow, "expected CURSOR_MARKER in rendered input row");
	// Cursor should be placed right before the inverse-highlighted 'c'
	assert.ok(
		inputRow.includes(`${CURSOR_MARKER}\x1b[7mc\x1b[0m`),
		`expected cursor on mid-string 'c', got: ${JSON.stringify(inputRow)}`,
	);

	// Long input horizontally scrolls without overflowing width
	controller.handleKey("\x1b[F"); // End
	controller.handleKey("0123456789abcdefghijklmnopqrstuvwxyz");
	const narrowLines = controller.render(24, 10);
	for (const line of narrowLines) {
		assert.ok(visibleWidth(line) <= 24, `line exceeded width 24: ${visibleWidth(line)}`);
	}
	assert.ok(narrowLines.some((l) => l.includes(CURSOR_MARKER)));
});

test("BtwOverlayController handles Kitty CSI-u keys, key releases, and consumes unknown keys while open", async () => {
	const controller = new BtwOverlayController({
		getContextInput: () => ({ sessionId: "sess-kitty" }),
		askFn: async ({ question }) => `Ans: ${question}`,
	});

	controller.open();

	// Unknown function key (F5) is consumed while open and does not mutate input
	assert.equal(controller.handleKey("\x1b[15~"), true);
	assert.equal(controller.getState().inputValue, "");

	// Key release event is consumed without inserting text
	assert.equal(controller.handleKey("\x1b[97;1:3u"), true);
	assert.equal(controller.getState().inputValue, "");

	// Kitty CSI-u Enter submits question
	controller.handleKey("hi");
	assert.equal(controller.handleKey("\x1b[13u"), true);
	await new Promise((r) => setTimeout(r, 10));
	assert.equal(controller.getState().turns.length, 1);
	assert.equal(controller.getState().turns[0]!.question, "hi");

	// Kitty CSI-u Escape dismisses overlay
	assert.equal(controller.handleKey("\x1b[27u"), true);
	assert.equal(controller.isOpen(), false);
});

test("BtwOverlayController guards copyFn/promoteToForkFn errors and clears snapshot on session switch", async () => {
	let promotedSessionId = "";
	let currentSession = "sess-A";
	const controller = new BtwOverlayController({
		getContextInput: () => ({ sessionId: currentSession }),
		askFn: async () => "some answer",
		copyFn: async () => {
			throw new Error("clipboard denied");
		},
		promoteToForkFn: async ({ contextSnapshot }) => {
			promotedSessionId = contextSnapshot.sessionId;
			throw new Error("fork failed");
		},
	});

	await controller.open("first question");

	const copyOk = await controller.copyLastAnswer();
	assert.equal(copyOk, false);
	assert.equal(controller.getState().statusKind, "danger");
	assert.match(controller.getState().statusMessage ?? "", /clipboard denied/);

	const promoteOk = await controller.promoteToFork();
	assert.equal(promoteOk, false);
	assert.equal(controller.getState().statusKind, "danger");
	assert.match(controller.getState().statusMessage ?? "", /fork failed/);
	assert.equal(promotedSessionId, "sess-A");

	// Switch session -> clears turns and stale lastSnapshot
	currentSession = "sess-B";
	controller.open();
	assert.equal(controller.getState().sessionId, "sess-B");
	assert.equal(controller.getState().turns.length, 0);
});

test("BtwOverlayController renders within strict width/height bounds including narrow 16x6 with zero forced RGB backgrounds", async () => {
	const controller = new BtwOverlayController({
		getContextInput: () => ({ sessionId: "sess-3" }),
		askFn: async ({ onDelta }) => {
			onDelta(
				"Here is a **markdown** answer with `inline code` and a long sentence that must wrap cleanly without overflowing.",
			);
		},
		env: { LAZYPI_GLYPHS: "ascii" },
	});

	await controller.open("Check narrow and wide rendering");

	for (const [w, h] of [
		[16, 6],
		[50, 14],
		[140, 28],
	] as const) {
		const lines = controller.render(w, h);
		assert.equal(lines.length, h, `expected ${h} lines for ${w}x${h}`);
		for (const line of lines) {
			assert.ok(
				visibleWidth(line) <= w,
				`line exceeded width ${w}: visibleWidth=${visibleWidth(line)}`,
			);
			assert.equal(
				FORCED_RGB_BG_RE.test(line),
				false,
				`found forced RGB background in line: ${line}`,
			);
			assert.equal(line.includes("↕"), false, "hardcoded ↕ should not appear");
		}
	}
});

test("BtwOverlayController accepts Kitty CSI-u printable input and invokes onClear on clear & session switch", async () => {
	let clearCount = 0;
	let currentSessionId = "sess-a";
	const controller = new BtwOverlayController({
		getContextInput: () => ({ sessionId: currentSessionId }),
		askFn: async () => "ok",
		onClear: () => {
			clearCount++;
		},
	});

	controller.open();
	// Kitty CSI-u 'h', 'i', shifted '!' (33;2u)
	controller.handleKey("\x1b[104u");
	controller.handleKey("\x1b[105u");
	controller.handleKey("\x1b[33;2u");
	assert.equal(controller.getState().inputValue, "hi!");

	controller.clear();
	assert.equal(clearCount, 1);

	currentSessionId = "sess-b";
	controller.open();
	assert.equal(clearCount, 2);
});

test("BtwOverlayController supports regular-chat UI (boxed prompt, thinking, expandable tools) and full Vim/readline keybinds", async () => {
	let copied = "";
	let promoted = 0;
	let bgToastTurnId = "";
	const controller = new BtwOverlayController({
		getContextInput: () => ({ sessionId: "sess-ux" }),
		copyFn: (t) => {
			copied = t;
		},
		promoteToForkFn: () => {
			promoted++;
		},
		onBackgroundComplete: (turn) => {
			bgToastTurnId = turn.id;
		},
		askFn: async ({ onThinking, onToolStart, onToolEnd, onDelta }) => {
			onThinking?.("Checking workspace-view.ts key routing");
			onToolStart?.({
				id: "tool-1",
				name: "read",
				target: "extensions/lazypi/workspace-view.ts",
				args: { path: "extensions/lazypi/workspace-view.ts" },
			});
			onToolEnd?.({
				id: "tool-1",
				status: "ok",
				summary: "42 lines",
				output: "line 1\nline 2\nline 3",
				durationMs: 12,
			});
			onDelta(Array.from({ length: 24 }, (_, i) => `Paragraph line ${i + 1}`).join("\n\n"));
		},
	});

	await controller.open("Where is Esc handled?");
	// INSERT mode shortcuts: Ctrl+Y copies, Alt+F promotes, Shift+Enter inserts newline, Ctrl+W deletes word
	controller.handleKey("\x19"); // Ctrl+Y
	await new Promise((r) => setTimeout(r, 5));
	assert.match(copied, /Paragraph line 1/);

	controller.handleKey("\x1bf"); // Alt+F
	await new Promise((r) => setTimeout(r, 5));
	assert.equal(promoted, 1);

	controller.handleKey("first second");
	controller.handleKey("\x17"); // Ctrl+W deletes "second"
	assert.equal(controller.getState().inputValue, "first ");
	controller.handleKey("\x0a"); // Ctrl+J inserts newline
	controller.handleKey("line2");
	assert.equal(controller.getState().inputValue, "first \nline2");

	// Ctrl+C when idle clears non-empty input instead of closing
	controller.handleKey("\x03");
	assert.equal(controller.getState().inputValue, "");
	assert.equal(controller.isOpen(), true);

	// Render wide frame -> boxed prompt + collapsible tool row present
	const wideInsert = stripAnsi(controller.render(100, 24).join("\n"));
	assert.match(wideInsert, /INSERT/);
	assert.match(wideInsert, /Ctrl\+Y Copy/);
	assert.match(wideInsert, /Alt\+F Promote/);

	// Tab enters NAV mode; g jumps to top, Space expands tool call, i returns to INSERT, q hides
	controller.handleKey("\t");
	assert.equal(controller.getState().focus, "answer");
	controller.handleKey("g");
	assert.equal(controller.getState().scrollOffset, 0);

	const navFrameTop = stripAnsi(controller.render(100, 24).join("\n"));
	assert.match(navFrameTop, /NAV/);
	assert.match(navFrameTop, /read/);
	assert.match(navFrameTop, /workspace-view\.ts/);

	// First Space jumps to tool row (or expands if already on it), second Space toggles expanded
	controller.handleKey(" ");
	controller.handleKey(" ");
	assert.equal(controller.getState().turns[0]!.tools![0]!.expanded, true);

	// Kitty CSI-u Shift+J scrolls down a full page; G jumps to bottom
	controller.handleKey("\x1b[106;2u");
	assert.ok(controller.getState().scrollOffset > 0, "Kitty Shift+J should scroll down");
	controller.handleKey("G");
	const atBottom = controller.getState().scrollOffset;
	assert.ok(atBottom > 0);

	// i returns to input mode
	controller.handleKey("i");
	assert.equal(controller.getState().focus, "input");

	// Tab back to NAV, q hides cleanly
	controller.handleKey("\t");
	controller.handleKey("q");
	assert.equal(controller.isOpen(), false);
	assert.equal(bgToastTurnId, "", "already-open completion should not fire background toast");
});
