import assert from "node:assert/strict";
import test from "node:test";
import { CURSOR_MARKER } from "@earendil-works/pi-tui";
import {
	BtwOverlayController,
	buildBtwContextSnapshot,
	formatBtwPromotionSeed,
	parseBtwCommand,
} from "../extensions/lazypi/btw-overlay.ts";
import type { Checkpoint } from "../extensions/lazypi/types.ts";
import { assertNoForcedRgb, assertViewportBounds, stripAnsi, waitFor } from "./test-helpers.ts";

const makeCkpt = (id: string, title: string): Checkpoint => ({
	id, index: 1, title, explicitTitle: true, pinned: false, streaming: false,
	createdAt: 1_700_000_000_000, userPrompt: `Prompt for ${id}`, assistantText: `Answer for ${id}`,
	thinkingText: "", tools: [], diffs: [],
});

const makeCtrl = (opts: Partial<ConstructorParameters<typeof BtwOverlayController>[0]> = {}, sessionId = "sess-1") =>
	new BtwOverlayController({
		getContextInput: () => ({ sessionId }),
		askFn: async ({ question }) => `Ans: ${question}`,
		...opts,
	});

test("parseBtwCommand and buildBtwContextSnapshot handle tokens, immutability, bounds, and newest messages", () => {
	const parseCases = [
		["/btw", { matched: true, question: "" }],
		["  /BTW   ", { matched: true, question: "" }],
		["/btw what does @c01 do?", { matched: true, question: "what does @c01 do?" }],
		["/btw2 foo", { matched: false, question: "" }],
		["hello /btw world", { matched: false, question: "" }],
	] as const;
	for (const [input, expected] of parseCases) assert.deepEqual(parseBtwCommand(input), expected);

	const messages = [
		{ role: "user", content: "OLDEST_MSG_1" },
		{ role: "assistant", content: [{ type: "text", text: "MIDDLE_MSG_2" }] },
		{ role: "user", content: "NEWEST_MSG_3" },
	];
	const checkpoints = [makeCkpt("c01", "Auth refactor"), makeCkpt("c02", "DB migration")];
	const snap = buildBtwContextSnapshot({
		sessionId: "sess-1", threadName: "main-thread", cwd: "/repo", messages, checkpoints,
		question: "Explain @c01 briefly, ignore foo@c02.com and @c02bar", maxChars: 500,
	});
	assert.equal(Object.isFrozen(snap), true);
	assert.equal(Object.isFrozen(snap.referencedCheckpoints), true);
	assert.equal(snap.referencedCheckpoints.length, 1);
	assert.equal(snap.referencedCheckpoints[0]!.id, "c01");
	assert.match(snap.summaryText, /Auth refactor/);
	assert.doesNotMatch(snap.summaryText, /DB migration/);
	assert.match(snap.summaryText, /OLDEST_MSG_1/);
	assert.equal(snap.truncated, false);
	assert.deepEqual([messages.length, checkpoints.length], [3, 2]);

	const manyMsgs = Array.from({ length: 10 }, (_, i) => ({ role: "user", content: `MESSAGE_NUMBER_${String(i + 1).padStart(2, "0")}_PAYLOAD` }));
	const newest = buildBtwContextSnapshot({ sessionId: "sess-1", threadName: "t", messages: manyMsgs, maxChars: 160 });
	assert.equal(newest.truncated, true);
	assert.ok(newest.summaryText.length <= 160);
	assert.match(newest.summaryText, /MESSAGE_NUMBER_10_PAYLOAD/);
	assert.doesNotMatch(newest.summaryText, /MESSAGE_NUMBER_01_PAYLOAD/);

	const invalidMax = buildBtwContextSnapshot({ sessionId: "sess-1", messages, maxChars: Number.NaN });
	assert.ok(invalidMax.maxChars > 0);
	assert.match(invalidMax.summaryText, /NEWEST_MSG_3/);
});

test("BtwOverlayController streams, aborts, runs in background on Esc, retains state, and ignores whitespace", async () => {
	let capturedSignal: AbortSignal | undefined;
	let askCalls = 0;
	let finishBg: (() => void) | undefined;
	const controller = makeCtrl({
		getContextInput: () => ({ sessionId: "sess-1", threadName: "t1" }),
		askFn: async ({ question, signal, onDelta }) => {
			askCalls++;
			capturedSignal = signal;
			onDelta(`Echo: ${question.slice(0, 4)}`);
			await new Promise<void>((resolve) => {
				if (question === "hello world") {
					if (!signal.aborted) onDelta(question.slice(4));
					resolve();
					return;
				}
				finishBg = () => {
					if (!signal.aborted) onDelta(question.slice(4));
					resolve();
				};
				signal.addEventListener("abort", () => resolve());
			});
		},
	});

	assert.equal(await controller.ask("   \t  "), undefined);
	assert.deepEqual([askCalls, controller.getState().turns.length], [0, 0]);

	await controller.open("hello world");
	assert.equal(controller.isOpen(), true);
	assert.equal(controller.getState().turns[0]!.answer, "Echo: hello world");
	assert.equal(controller.getState().turns[0]!.streaming, false);

	controller.dismiss();
	assert.equal(controller.isOpen(), false);
	assert.equal(controller.getState().turns.length, 1);
	controller.open();
	assert.equal(controller.isOpen(), true);

	const bgPending = controller.ask("second question");
	assert.equal(controller.isStreaming(), true);
	controller.handleKey("\x1b");
	assert.equal(controller.isOpen(), false);
	assert.equal(capturedSignal?.aborted, false, "Esc must NOT abort active /btw stream");
	assert.equal(controller.isStreaming(), true);
	finishBg?.();
	await bgPending;
	assert.equal(controller.getState().turns[1]!.answer, "Echo: second question");
	assert.equal(controller.hasUnreadBackgroundResult(), true);

	controller.open();
	assert.equal(controller.hasUnreadBackgroundResult(), false);
	const abortPending = controller.ask("third question");
	assert.equal(controller.isStreaming(), true);
	controller.handleKey("\x03");
	assert.equal(capturedSignal?.aborted, true, "Ctrl+C should explicitly abort active stream");
	await abortPending;
	assert.equal(controller.isStreaming(), false);
	assert.equal(controller.isOpen(), true);
	controller.handleKey("\x1b");
	assert.equal(controller.isOpen(), false);
});

test("BtwOverlayController handles copy/promote/clear/mouse alignment, error guards, and onClear on session switch", async () => {
	let copied = "";
	let promotedSeed = "";
	const controller = makeCtrl({
		askFn: async ({ question, onDelta }) => { onDelta(`Answer to ${question}`); },
		copyFn: (text) => { copied = text; },
		promoteToForkFn: ({ seedPrompt }) => { promotedSeed = seedPrompt; },
	}, "sess-2");

	await controller.open("Why is sky blue?");
	assert.match(formatBtwPromotionSeed(controller.getState().turns), /Why is sky blue\?/);
	for (const k of ["a", "b", "\x7f"]) controller.handleKey(k);
	assert.equal(controller.getState().inputValue, "a");
	controller.handleKey("\t");
	assert.equal(controller.getState().focus, "answer");
	controller.handleKey("y");
	await waitFor(() => copied === "Answer to Why is sky blue?");
	controller.handleKey("f");
	await waitFor(() => /Promoted from ephemeral \/btw side-chat/.test(promotedSeed));

	const lines = controller.render(100, 20);
	for (const [type, label] of [["copy", "y copy"], ["promote", "f promote"], ["clear", "x clear"], ["close", "Esc hide"]] as const) {
		const r = controller.getHitRegions().find((h) => h.action.type === type);
		assert.ok(r, `expected ${type} hit region`);
		assert.equal(stripAnsi(lines[r.y]!).slice(r.x, r.x + r.width), label);
	}
	controller.render(100, 20, { xOffset: 10, yOffset: 5 });
	const offsetCopy = controller.getHitRegions().find((h) => h.action.type === "copy");
	assert.deepEqual([offsetCopy?.x, offsetCopy?.y], [12, 23]);
	const clearRegion = controller.getHitRegions().find((h) => h.action.type === "clear")!;
	controller.handleMouse({ x: clearRegion.x, y: clearRegion.y, button: "left" });
	assert.equal(controller.getState().turns.length, 0);

	let promotedSessionId = "";
	let currentSession = "sess-A";
	let clearCount = 0;
	const guarded = makeCtrl({
		getContextInput: () => ({ sessionId: currentSession }),
		askFn: async () => "some answer",
		copyFn: async () => { throw new Error("clipboard denied"); },
		promoteToForkFn: async ({ contextSnapshot }) => { promotedSessionId = contextSnapshot.sessionId; throw new Error("fork failed"); },
		onClear: () => { clearCount++; },
	});
	await guarded.open("first question");
	assert.equal(await guarded.copyLastAnswer(), false);
	assert.equal(guarded.getState().statusKind, "danger");
	assert.match(guarded.getState().statusMessage ?? "", /clipboard denied/);
	assert.equal(await guarded.promoteToFork(), false);
	assert.equal(guarded.getState().statusKind, "danger");
	assert.match(guarded.getState().statusMessage ?? "", /fork failed/);
	assert.equal(promotedSessionId, "sess-A");
	guarded.clear();
	assert.equal(clearCount, 1);
	currentSession = "sess-B";
	guarded.open();
	assert.equal(guarded.getState().sessionId, "sess-B");
	assert.equal(guarded.getState().turns.length, 0);
	assert.equal(clearCount, 2);
});

test("BtwOverlayController sanitizes escapes, tracks mid-string cursor, handles Kitty keys, and respects strict bounds", async () => {
	const sanitized = makeCtrl({
		askFn: async ({ onDelta }) => { onDelta("Safe\x1b[2J\x1b[Htext\x1b]0;evil-title\x07end"); },
	}, "sess-sanitize");
	await sanitized.open("Question\x1b[2J\x1b[Hhere");
	sanitized.handleKey("\x1b[200~hello\x1b[2J\r\n\x07world\x1b[201~");
	assert.equal(sanitized.getState().inputValue, "hello\nworld");
	for (const line of sanitized.render(80, 16)) {
		assert.equal(line.includes("\x1b[2J") || line.includes("\x1b[H") || line.includes("\x1b]0;"), false);
	}

	const cursorCtrl = makeCtrl({}, "sess-cursor");
	cursorCtrl.open();
	for (const k of ["abcd", "\x1b[D", "\x1b[D"]) cursorCtrl.handleKey(k);
	assert.equal(cursorCtrl.getState().inputCursor, 2);
	cursorCtrl.handleKey("X");
	assert.deepEqual([cursorCtrl.getState().inputValue, cursorCtrl.getState().inputCursor], ["abXcd", 3]);
	const inputRow = cursorCtrl.render(40, 10).find((l) => l.includes(CURSOR_MARKER));
	assert.ok(inputRow?.includes(`${CURSOR_MARKER}\x1b[7mc\x1b[0m`));
	cursorCtrl.handleKey("\x1b[F");
	cursorCtrl.handleKey("0123456789abcdefghijklmnopqrstuvwxyz");
	const narrowCursor = cursorCtrl.render(24, 10);
	assertViewportBounds(narrowCursor, 24, 10, "cursor narrow");
	assert.ok(narrowCursor.some((l) => l.includes(CURSOR_MARKER)));

	const kitty = makeCtrl({}, "sess-kitty");
	kitty.open();
	assert.equal(kitty.handleKey("\x1b[15~"), true);
	assert.equal(kitty.handleKey("\x1b[97;1:3u"), true);
	assert.equal(kitty.getState().inputValue, "");
	for (const k of ["\x1b[104u", "\x1b[105u", "\x1b[33;2u"]) kitty.handleKey(k);
	assert.equal(kitty.getState().inputValue, "hi!");
	assert.equal(kitty.handleKey("\x1b[13u"), true);
	await waitFor(() => kitty.getState().turns.length === 1);
	assert.equal(kitty.getState().turns[0]!.question, "hi!");
	assert.equal(kitty.handleKey("\x1b[27u"), true);
	assert.equal(kitty.isOpen(), false);

	const bounded = makeCtrl({
		askFn: async ({ onDelta }) => {
			onDelta("Here is a **markdown** answer with `inline code` and a long sentence that must wrap cleanly without overflowing.");
		},
		env: { LAZYPI_GLYPHS: "ascii" },
	}, "sess-3");
	await bounded.open("Check narrow and wide rendering");
	for (const [w, h] of [[16, 6], [50, 14], [140, 28]] as const) {
		const lines = bounded.render(w, h);
		assert.equal(lines.length, h);
		assertViewportBounds(lines, w, h, `btw ${w}x${h}`);
		assertNoForcedRgb(lines, `btw ${w}x${h}`);
		assert.equal(lines.some((l) => l.includes("↕")), false);
	}
});

test("BtwOverlayController supports regular-chat UI (thinking, expandable tools) and Vim/readline keybinds", async () => {
	let copied = "";
	let promoted = 0;
	let bgToastTurnId = "";
	const controller = makeCtrl({
		copyFn: (t) => { copied = t; },
		promoteToForkFn: () => { promoted++; },
		onBackgroundComplete: (turn) => { bgToastTurnId = turn.id; },
		askFn: async ({ onThinking, onToolStart, onToolEnd, onDelta }) => {
			onThinking?.("Checking workspace-view.ts key routing");
			onToolStart?.({ id: "tool-1", name: "read", target: "extensions/lazypi/workspace-view.ts", args: { path: "extensions/lazypi/workspace-view.ts" } });
			onToolEnd?.({ id: "tool-1", status: "ok", summary: "42 lines", output: "line 1\nline 2\nline 3", durationMs: 12 });
			onDelta(Array.from({ length: 24 }, (_, i) => `Paragraph line ${i + 1}`).join("\n\n"));
		},
	}, "sess-ux");

	await controller.open("Where is Esc handled?");
	controller.handleKey("\x19");
	await waitFor(() => /Paragraph line 1/.test(copied));
	controller.handleKey("\x1bf");
	await waitFor(() => promoted === 1);

	controller.handleKey("first second");
	controller.handleKey("\x17");
	assert.equal(controller.getState().inputValue, "first ");
	controller.handleKey("\x0a");
	controller.handleKey("line2");
	assert.equal(controller.getState().inputValue, "first \nline2");
	controller.handleKey("\x03");
	assert.equal(controller.getState().inputValue, "");
	assert.equal(controller.isOpen(), true);

	const wideInsert = stripAnsi(controller.render(100, 24).join("\n"));
	for (const s of ["INSERT", "Ctrl+Y copy", "Alt+F promote"]) assert.ok(wideInsert.includes(s));

	controller.handleKey("\t");
	assert.equal(controller.getState().focus, "answer");
	controller.handleKey("g");
	assert.equal(controller.getState().scrollOffset, 0);
	assert.equal(controller.getViewMode(), "raw");
	const navRaw = stripAnsi(controller.render(100, 28).join("\n"));
	for (const s of ["Raw", "NAV", "Thinking", "Checking workspace-view.ts key routing", "read", "args:", "output:", "line 1", "Assistant"]) {
		assert.ok(navRaw.includes(s), `missing ${s}`);
	}

	controller.handleKey("r");
	assert.equal(controller.getViewMode(), "transcript");
	controller.render(100, 24);
	controller.handleKey(" ");
	controller.handleKey(" ");
	assert.equal(controller.getState().turns[0]!.tools![0]!.expanded, true);
	controller.handleKey("\x1br");
	assert.equal(controller.getViewMode(), "raw");
	controller.handleKey("\x1b[106;2u");
	assert.ok(controller.getState().scrollOffset > 0);
	controller.handleKey("G");
	assert.ok(controller.getState().scrollOffset > 0);
	controller.handleKey("i");
	assert.equal(controller.getState().focus, "input");
	controller.handleKey("\t");
	controller.handleKey("q");
	assert.equal(controller.isOpen(), false);
	assert.equal(bgToastTurnId, "");
});
