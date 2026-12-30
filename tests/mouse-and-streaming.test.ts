import assert from "node:assert/strict";
import test from "node:test";
import { CheckpointStore } from "../extensions/lazypi/checkpoints.ts";
import { FuzzyCommandEngine } from "../extensions/lazypi/fuzzy-commands.ts";
import lazypi from "../extensions/lazypi/index.ts";
import { DISABLE_SGR_MOUSE, ENABLE_SGR_MOUSE, parseTerminalMouseSequences, TerminalMouseBridge } from "../extensions/lazypi/mouse.ts";
import { LazyPiWorkspaceView } from "../extensions/lazypi/workspace-view.ts";
import { stripAnsi, waitFor, withAgentDir, withTempDir } from "./test-helpers.ts";

const mouseEv = (type: "press" | "drag" | "release", x: number, y: number, width = 130, height = 32) => ({
	type, button: "left" as const, x, y, screenX: x, screenY: y, width, height, shift: false, alt: false, ctrl: false,
});

function makeView(checkpoints: CheckpointStore, opts: { cols?: number; rows?: number; skills?: any[]; streaming?: () => boolean; onCopyText?: (text: string) => boolean; requestRender?: () => void } = {}) {
	const skills = opts.skills ?? [];
	return new LazyPiWorkspaceView({
		tui: { terminal: { columns: opts.cols ?? 130, rows: opts.rows ?? 32 }, requestRender: opts.requestRender ?? (() => {}) } as any,
		checkpoints,
		fuzzy: new FuzzyCommandEngine({ getCommands: () => [], getModels: () => [], getCheckpoints: () => checkpoints.getAll() }),
		extensions: {
			getSkills: () => skills, getPlugins: () => [], getPendingChangeCount: () => 0,
			getCounts: () => ({ enabledSkills: skills.length, modelDisabledSkills: 0, totalSkills: skills.length, enabledPlugins: 0, totalPlugins: 0 }),
		} as any,
		callbacks: {
			onSubmitPrompt() {}, onToggleZen() {}, onToggleExtCollapse() {}, onExtensionsTabChange() {},
			onPinCheckpoint() {}, onRefreshAll() {}, onReloadSession() {}, onAbortStreaming() {},
			onCopyText: opts.onCopyText,
			getSessionMeta: () => ({
				cwdLabel: "~/repo", modelLabel: "gemini-4-neon", thinkingLevel: "high", contextLabel: "ctx 10%", costLabel: "$0.01",
				streaming: opts.streaming?.() ?? false,
				git: { branch: "main", dirty: false, added: 0, removed: 0, modifiedFiles: 0, diffs: [] },
			}),
		},
	});
}

test("parseTerminalMouseSequences and TerminalMouseBridge handle coalesced SGR wheel, clicks, and drags", () => {
	const wheelChunk = parseTerminalMouseSequences("\x1b[<64;80;10M\x1b[<64;80;10M");
	assert.deepEqual([wheelChunk.consumedAll, wheelChunk.events.length], [true, 2]);
	const bridge = new TerminalMouseBridge();
	const w1 = bridge.translate(wheelChunk.events[0]!, 120, 36);
	assert.equal(w1.length, 1);
	assert.deepEqual([w1[0]!.type, w1[0]!.wheelDelta, w1[0]!.x, w1[0]!.y], ["wheel", -1, 79, 9]);

	const clickSeq = parseTerminalMouseSequences("\x1b[<0;12;5M\x1b[<0;12;5m");
	assert.equal(clickSeq.events.length, 2);
	assert.equal(bridge.translate(clickSeq.events[0]!, 120, 36)[0]!.type, "press");
	assert.deepEqual(bridge.translate(clickSeq.events[1]!, 120, 36).map((e) => e.type), ["release", "click"]);

	const dragSeq = parseTerminalMouseSequences("\x1b[<0;50;6M\x1b[<32;60;8M\x1b[<0;60;8m");
	assert.deepEqual(dragSeq.events.map((ev) => bridge.translate(ev, 120, 36).map((e) => e.type)), [["press"], ["drag"], ["release"]]);
});

test("panel-scoped mouse drag copies ONLY text inside the started panel (never crosses borders or adjacent panels)", () => {
	const store = new CheckpointStore();
	store.onUserPrompt("Inspect alpha");
	store.onAssistantEnd([{ type: "text", text: "RIGHT_LINE_ONE alpha beta\nRIGHT_LINE_TWO gamma delta\nRIGHT_LINE_THREE epsilon zeta" }]);
	store.recordExplicitCheckpoint("LEFT_CKPT_TITLE_NEVER_COPY", undefined, false);
	store.onAgentEnd();
	const copied: string[] = [];
	const view = makeView(store, {
		skills: [{ name: "LEFT_SKILL_NEVER_COPY", description: "desc", scope: "global", source: "user", filePath: "", group: "local", groupColor: "\x1b[36m", state: "enabled", stateSource: "default", sourceDefaultDisabled: false, enabled: true, canPersistToSettings: true }],
		onCopyText: (text) => { copied.push(text); return true; },
	});
	try {
		const plainLines = view.render(130).map(stripAnsi);
		const row1 = plainLines.findIndex((l) => l.includes("RIGHT_LINE_ONE"));
		const row3 = plainLines.findIndex((l) => l.includes("RIGHT_LINE_THREE"));
		const startX = plainLines[row1]!.indexOf("RIGHT_LINE_ONE");
		assert.ok(row1 >= 0 && row3 > row1 && startX > 35);
		assert.equal(view.handleMouse(mouseEv("press", startX, row1))?.capture, true);
		assert.equal(view.handleMouse(mouseEv("drag", 2, row3))?.render, true);
		assert.ok(view.render(130)[row1]!.includes("\x1b[7m"));
		view.handleMouse(mouseEv("release", startX + 16, row3));
		assert.equal(copied.length, 1);
		for (const s of ["RIGHT_LINE_ONE alpha beta", "RIGHT_LINE_TWO gamma delta", "RIGHT_LINE_THREE"]) assert.ok(copied[0]!.includes(s));
		for (const s of ["LEFT_CKPT_TITLE_NEVER_COPY", "LEFT_SKILL_NEVER_COPY", "│"]) assert.equal(copied[0]!.includes(s), false);
	} finally { view.dispose(); }
});

test("prompt bar displays animated streaming spinner that advances frames and stops cleanly", async () => {
	const store = new CheckpointStore();
	store.onUserPrompt("Stream something");
	store.onAssistantUpdate([], { type: "thinking_delta", delta: "Thinking..." });
	let streaming = true;
	let renders = 0;
	const view = makeView(store, { cols: 120, rows: 30, streaming: () => streaming, requestRender: () => { renders++; } });
	try {
		const rendered0 = view.render(120).slice(-5).map(stripAnsi);
		const promptTop0 = rendered0[0] ?? "";
		const brailleRe = /[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏]/;
		assert.equal(brailleRe.test(promptTop0) || brailleRe.test(rendered0[3] ?? ""), false);
		assert.ok(promptTop0.includes("▰▱▱▱▱") && promptTop0.indexOf("▰") < 10 && promptTop0.includes("thinking"));
		await waitFor(() => renders > 0 && !stripAnsi(view.render(120).slice(-5)[0] ?? "").includes("▰▱▱▱▱"));
		store.onAssistantUpdate([{ type: "text", text: "Hello!" }], { type: "text_delta", delta: "Hello!" });
		const promptTopNext = stripAnsi(view.render(120).slice(-5)[0] ?? "");
		assert.ok(promptTopNext.includes("streaming") && !promptTopNext.includes("▰▱▱▱▱") && promptTopNext.includes("▰") && promptTopNext.includes("▱"));
		streaming = false;
		store.onAgentEnd();
		const stopped = stripAnsi(view.render(120).slice(-5).join("\n"));
		assert.ok(!stopped.includes("Ctrl+C stop") && !stopped.includes("▰"));
	} finally { view.dispose(); }
});

test("lazypi enables SGR mouse tracking and routes wheel scrolling in Pi regular (TuiMainScreen) mode", async () => {
	await withTempDir("lazypi-mouse-ext-", (tempAgentDir) =>
		withAgentDir(tempAgentDir, async () => {
			const handlers = new Map<string, Array<(...args: any[]) => any>>();
			const writes: string[] = [];
			let terminalInputListener: ((data: string) => any) | undefined;
			let mountedView: LazyPiWorkspaceView | undefined;
			let renderCount = 0;
			lazypi({
				registerTool() {}, registerCommand() {}, registerShortcut() {}, appendEntry() {}, sendUserMessage() {},
				on: (e: string, fn: (...a: any[]) => any) => { handlers.set(e, [...(handlers.get(e) ?? []), fn]); },
				events: { on: () => () => {} }, getCommands: () => [], getAllTools: () => [], getActiveTools: () => [],
				setActiveTools() {}, getThinkingLevel: () => "medium", setThinkingLevel() {}, setModel: async () => true,
			} as any);
			const longText = Array.from({ length: 60 }, (_, i) => `Transcript line ${i + 1}`).join("\n");
			const mockTui = { mode: "regular", terminal: { columns: 120, rows: 24, write: (s: string) => writes.push(s) }, overlayStack: [] as any[], renderedOverlayLayouts: [] as any[], requestRender: () => { renderCount++; } };
			const mockCtx = {
				hasUI: true, mode: "tui", cwd: tempAgentDir, model: { provider: "antigravity", id: "gemini-4-neon" },
				modelRegistry: { getAvailable: () => [], getAll: () => [] },
				sessionManager: { getBranch: () => [{ type: "message", timestamp: 1, message: { role: "user", content: "Long prompt" } }, { type: "message", timestamp: 2, message: { role: "assistant", content: [{ type: "text", text: longText }] } }] },
				getContextUsage: () => ({ percent: 15 }), abort() {}, shutdown() {},
				ui: {
					setStatus() {}, addAutocompleteProvider() {}, getEditorComponent: () => undefined, setEditorComponent() {},
					onTerminalInput: (fn: (data: string) => any) => { terminalInputListener = fn; },
					custom(factory: any, opts: any) {
						mountedView = factory(mockTui, undefined, undefined, () => {});
						const entry = { component: mountedView, hidden: false };
						mockTui.overlayStack.push(entry);
						mockTui.renderedOverlayLayouts.push({ entry, row: 0, col: 0, width: 120, height: 24 });
						opts?.onHandle?.({ setHidden() {}, isHidden: () => false, isFocused: () => true, focus() {}, hide() {} });
						return new Promise(() => {});
					},
				},
			};
			for (const fn of handlers.get("session_start") ?? []) await fn({}, mockCtx);
			await waitFor(() => mountedView);
			assert.ok(writes.includes(ENABLE_SGR_MOUSE) && terminalInputListener);
			mountedView!.render(120);
			const bottomScroll = mountedView!.getOutputScroll();
			assert.ok(bottomScroll > 10);
			assert.deepEqual(terminalInputListener!("\x1b[<64;85;10M"), { consume: true });
			assert.ok(mountedView!.getOutputScroll() < bottomScroll && renderCount > 0);
			for (const fn of handlers.get("session_shutdown") ?? []) await fn({}, mockCtx);
			assert.ok(writes.includes(DISABLE_SGR_MOUSE));
		}),
	);
});
