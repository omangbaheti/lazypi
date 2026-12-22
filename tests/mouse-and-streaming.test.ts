import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { CheckpointStore } from "../extensions/lazypi/checkpoints.ts";
import { FuzzyCommandEngine } from "../extensions/lazypi/fuzzy-commands.ts";
import lazypi from "../extensions/lazypi/index.ts";
import {
	DISABLE_SGR_MOUSE,
	ENABLE_SGR_MOUSE,
	parseTerminalMouseSequences,
	TerminalMouseBridge,
} from "../extensions/lazypi/mouse.ts";
import { LazyPiWorkspaceView } from "../extensions/lazypi/workspace-view.ts";

function stripAnsi(str: string): string {
	return str.replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, "").replace(/\x1b_pi:[^\x07]*\x07/g, "");
}

test("parseTerminalMouseSequences and TerminalMouseBridge handle coalesced SGR wheel, clicks, and drags", () => {
	// Coalesced 2 wheel-up events in one chunk
	const wheelChunk = parseTerminalMouseSequences("\x1b[<64;80;10M\x1b[<64;80;10M");
	assert.equal(wheelChunk.consumedAll, true);
	assert.equal(wheelChunk.events.length, 2);

	const bridge = new TerminalMouseBridge();
	const w1 = bridge.translate(wheelChunk.events[0]!, 120, 36);
	assert.equal(w1.length, 1);
	assert.equal(w1[0]!.type, "wheel");
	assert.equal(w1[0]!.wheelDelta, -1);
	assert.equal(w1[0]!.x, 79);
	assert.equal(w1[0]!.y, 9);

	// Click (press + release on same cell -> release + synthesized click)
	const clickSeq = parseTerminalMouseSequences("\x1b[<0;12;5M\x1b[<0;12;5m");
	assert.equal(clickSeq.events.length, 2);
	const pressEvs = bridge.translate(clickSeq.events[0]!, 120, 36);
	assert.equal(pressEvs[0]!.type, "press");
	const relEvs = bridge.translate(clickSeq.events[1]!, 120, 36);
	assert.deepEqual(
		relEvs.map((e) => e.type),
		["release", "click"],
	);

	// Drag (press + motion + release -> NO click synthesized)
	const dragSeq = parseTerminalMouseSequences("\x1b[<0;50;6M\x1b[<32;60;8M\x1b[<0;60;8m");
	assert.equal(bridge.translate(dragSeq.events[0]!, 120, 36)[0]!.type, "press");
	assert.equal(bridge.translate(dragSeq.events[1]!, 120, 36)[0]!.type, "drag");
	const dragEnd = bridge.translate(dragSeq.events[2]!, 120, 36);
	assert.deepEqual(
		dragEnd.map((e) => e.type),
		["release"],
	);
});

test("panel-scoped mouse drag copies ONLY text inside the started panel (never crosses borders or adjacent panels)", () => {
	const store = new CheckpointStore();
	store.onUserPrompt("Inspect alpha");
	store.onAssistantEnd([
		{
			type: "text",
			text: [
				"RIGHT_LINE_ONE alpha beta",
				"RIGHT_LINE_TWO gamma delta",
				"RIGHT_LINE_THREE epsilon zeta",
			].join("\n"),
		},
	]);
	store.recordExplicitCheckpoint("LEFT_CKPT_TITLE_NEVER_COPY", undefined, false);
	store.onAgentEnd();

	const fuzzy = new FuzzyCommandEngine({
		getCommands: () => [],
		getModels: () => [],
		getCheckpoints: () => store.getAll(),
	});
	const fakeExt = {
		getSkills: () => [
			{
				name: "LEFT_SKILL_NEVER_COPY",
				description: "desc",
				scope: "global",
				source: "user",
				filePath: "",
				group: "local",
				groupColor: "\x1b[36m",
				state: "enabled",
				stateSource: "default",
				sourceDefaultDisabled: false,
				enabled: true,
				canPersistToSettings: true,
			},
		],
		getPlugins: () => [],
		getPendingChangeCount: () => 0,
		getCounts: () => ({
			enabledSkills: 1,
			modelDisabledSkills: 0,
			totalSkills: 1,
			enabledPlugins: 0,
			totalPlugins: 0,
		}),
	} as any;

	const copied: string[] = [];
	const view = new LazyPiWorkspaceView({
		tui: { terminal: { columns: 130, rows: 32 }, requestRender: () => {} } as any,
		checkpoints: store,
		extensions: fakeExt,
		fuzzy,
		callbacks: {
			onSubmitPrompt: () => {},
			onToggleZen: () => {},
			onToggleExtCollapse: () => {},
			onExtensionsTabChange: () => {},
			onPinCheckpoint: () => {},
			onRefreshAll: () => {},
			onReloadSession: () => {},
			onAbortStreaming: () => {},
			onCopyText: (text) => {
				copied.push(text);
				return true;
			},
			getSessionMeta: () => ({
				cwdLabel: "~/repo",
				modelLabel: "gemini-4-neon",
				thinkingLevel: "high",
				contextLabel: "ctx 10%",
				costLabel: "$0.01",
				streaming: false,
				git: { branch: "main", dirty: false, added: 0, removed: 0, modifiedFiles: 0, diffs: [] },
			}),
		},
	});

	try {
		const initial = view.render(130);
		const plainLines = initial.map(stripAnsi);
		const row1 = plainLines.findIndex((l) => l.includes("RIGHT_LINE_ONE"));
		const row3 = plainLines.findIndex((l) => l.includes("RIGHT_LINE_THREE"));
		assert.ok(row1 >= 0 && row3 > row1, "should find rendered transcript rows");
		const startX = plainLines[row1]!.indexOf("RIGHT_LINE_ONE");
		assert.ok(startX > 35, "transcript text should be in right panel");

		// Press inside [4] Transcript, then drag wildly into left sidebar (x = 2)!
		const pressRes = view.handleMouse({
			type: "press",
			button: "left",
			x: startX,
			y: row1,
			screenX: startX,
			screenY: row1,
			width: 130,
			height: 32,
			shift: false,
			alt: false,
			ctrl: false,
		});
		assert.equal(pressRes?.capture, true);

		const dragRes = view.handleMouse({
			type: "drag",
			button: "left",
			x: 2, // intentionally dragged into left sidebar!
			y: row3,
			screenX: 2,
			screenY: row3,
			width: 130,
			height: 32,
			shift: false,
			alt: false,
			ctrl: false,
		});
		assert.equal(dragRes?.render, true);

		// Render with active selection highlight — must stay inside right panel only
		const highlighted = view.render(130);
		assert.ok(highlighted[row1]!.includes("\x1b[7m"), "selected row should show reverse-video highlight");

		view.handleMouse({
			type: "release",
			button: "left",
			x: startX + 16,
			y: row3,
			screenX: startX + 16,
			screenY: row3,
			width: 130,
			height: 32,
			shift: false,
			alt: false,
			ctrl: false,
		});

		assert.equal(copied.length, 1, "mouse release after drag should copy selected panel text");
		const clip = copied[0]!;
		assert.ok(clip.includes("RIGHT_LINE_ONE alpha beta"));
		assert.ok(clip.includes("RIGHT_LINE_TWO gamma delta"));
		assert.ok(clip.includes("RIGHT_LINE_THREE"));
		assert.equal(clip.includes("LEFT_CKPT_TITLE_NEVER_COPY"), false, "must NOT leak left checkpoint panel text");
		assert.equal(clip.includes("LEFT_SKILL_NEVER_COPY"), false, "must NOT leak left skills panel text");
		assert.equal(clip.includes("│"), false, "must NOT leak vertical box borders");
	} finally {
		view.dispose();
	}
});

test("prompt bar displays animated streaming spinner that advances frames and stops cleanly", async () => {
	const store = new CheckpointStore();
	store.onUserPrompt("Stream something");
	store.onAssistantUpdate([], { type: "thinking_delta", delta: "Thinking..." });

	const fuzzy = new FuzzyCommandEngine({
		getCommands: () => [],
		getModels: () => [],
		getCheckpoints: () => store.getAll(),
	});
	const fakeExt = {
		getSkills: () => [],
		getPlugins: () => [],
		getPendingChangeCount: () => 0,
		getCounts: () => ({
			enabledSkills: 0,
			modelDisabledSkills: 0,
			totalSkills: 0,
			enabledPlugins: 0,
			totalPlugins: 0,
		}),
	} as any;

	let streaming = true;
	let renders = 0;
	const view = new LazyPiWorkspaceView({
		tui: {
			terminal: { columns: 120, rows: 30 },
			requestRender: () => {
				renders++;
			},
		} as any,
		checkpoints: store,
		extensions: fakeExt,
		fuzzy,
		callbacks: {
			onSubmitPrompt: () => {},
			onToggleZen: () => {},
			onToggleExtCollapse: () => {},
			onExtensionsTabChange: () => {},
			onPinCheckpoint: () => {},
			onRefreshAll: () => {},
			onReloadSession: () => {},
			onAbortStreaming: () => {},
			getSessionMeta: () => ({
				cwdLabel: "~/repo",
				modelLabel: "gemini-4-neon",
				thinkingLevel: "high",
				contextLabel: "ctx 10%",
				costLabel: "$0.01",
				streaming,
				git: { branch: "main", dirty: false, added: 0, removed: 0, modifiedFiles: 0, diffs: [] },
			}),
		},
	});

	try {
		const rendered0 = view.render(120).slice(-5).map(stripAnsi);
		const promptTop0 = rendered0[0] ?? "";
		const statusBelow0 = rendered0[3] ?? "";
		const brailleRe = /[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏]/;
		assert.equal(brailleRe.test(promptTop0), false, "prompt bar should not show braille spinner");
		assert.equal(brailleRe.test(statusBelow0), false, "status bar below prompt box must not show braille spinner");
		assert.ok(promptTop0.includes("▰▱▱▱▱"), "prompt top border should render initial 5-cell sweeping wave");
		assert.ok(promptTop0.indexOf("▰") < 10, "streaming animation should be on the left side of the prompt box");
		assert.ok(promptTop0.includes("thinking"), "prompt bar should reflect live thinking phase");

		// Wait >140ms so the 100ms animation timer advances at least once
		await new Promise((r) => setTimeout(r, 150));
		assert.ok(renders > 0, "streaming animation timer should trigger re-renders");

		store.onAssistantUpdate([{ type: "text", text: "Hello!" }], { type: "text_delta", delta: "Hello!" });
		const promptTopNext = stripAnsi(view.render(120).slice(-5)[0] ?? "");
		assert.ok(promptTopNext.includes("streaming"), "prompt bar should switch label to streaming");
		assert.equal(promptTopNext.includes("▰▱▱▱▱"), false, "5-cell wave position should have advanced");
		assert.ok(promptTopNext.includes("▰") && promptTopNext.includes("▱"), "5-cell wave should still be animating");

		// Stop streaming -> wave disappears cleanly
		streaming = false;
		store.onAgentEnd();
		const stopped = stripAnsi(view.render(120).slice(-5).join("\n"));
		assert.equal(stopped.includes("Ctrl+C stop"), false, "streaming badge should clear when idle");
		assert.equal(stopped.includes("▰"), false, "wave should clear when idle");
	} finally {
		view.dispose();
	}
});

test("lazypi enables SGR mouse tracking and routes wheel scrolling in Pi regular (TuiMainScreen) mode", async () => {
	const tempAgentDir = mkdtempSync(join(tmpdir(), "lazypi-mouse-ext-"));
	const prevAgentDir = process.env.PI_CODING_AGENT_DIR;
	process.env.PI_CODING_AGENT_DIR = tempAgentDir;

	try {
		const handlers = new Map<string, Array<(...args: any[]) => any>>();
		const writes: string[] = [];
		let terminalInputListener: ((data: string) => any) | undefined;
		let mountedView: LazyPiWorkspaceView | undefined;
		let renderCount = 0;

		const mockPi = {
			registerTool() {},
			registerCommand() {},
			registerShortcut() {},
			on(event: string, fn: (...args: any[]) => any) {
				const arr = handlers.get(event) ?? [];
				arr.push(fn);
				handlers.set(event, arr);
			},
			events: { on: () => () => {} },
			getCommands: () => [],
			getAllTools: () => [],
			getActiveTools: () => [],
			setActiveTools() {},
			getThinkingLevel: () => "medium",
			setThinkingLevel() {},
			appendEntry() {},
			sendUserMessage() {},
			setModel: async () => true,
		};

		lazypi(mockPi as any);

		const longText = Array.from({ length: 60 }, (_, i) => `Transcript line ${i + 1}`).join("\n");
		const mockTui = {
			mode: "regular",
			terminal: {
				columns: 120,
				rows: 24,
				write: (s: string) => writes.push(s),
			},
			overlayStack: [] as any[],
			renderedOverlayLayouts: [] as any[],
			requestRender: () => {
				renderCount++;
			},
		};

		const mockCtx = {
			hasUI: true,
			mode: "tui",
			cwd: tempAgentDir,
			model: { provider: "antigravity", id: "gemini-4-neon" },
			modelRegistry: { getAvailable: () => [], getAll: () => [] },
			sessionManager: {
				getBranch: () => [
					{ type: "message", timestamp: 1, message: { role: "user", content: "Long prompt" } },
					{ type: "message", timestamp: 2, message: { role: "assistant", content: [{ type: "text", text: longText }] } },
				],
			},
			getContextUsage: () => ({ percent: 15 }),
			abort() {},
			shutdown() {},
			ui: {
				setStatus() {},
				addAutocompleteProvider() {},
				getEditorComponent: () => undefined,
				setEditorComponent() {},
				onTerminalInput(fn: (data: string) => any) {
					terminalInputListener = fn;
				},
				custom(factory: any, opts: any) {
					mountedView = factory(mockTui, undefined, undefined, () => {});
					mockTui.overlayStack.push({ component: mountedView, hidden: false });
					mockTui.renderedOverlayLayouts.push({
						entry: { component: mountedView, hidden: false },
						row: 0,
						col: 0,
						width: 120,
						height: 24,
					});
					opts?.onHandle?.({
						setHidden() {},
						isHidden: () => false,
						isFocused: () => true,
						focus() {},
						hide() {},
					});
					return new Promise(() => {});
				},
			},
		};

		for (const fn of handlers.get("session_start") ?? []) {
			await fn({}, mockCtx);
		}
		await new Promise((r) => setTimeout(r, 20));

		assert.ok(mountedView, "LazyPi overlay should mount");
		assert.ok(writes.includes(ENABLE_SGR_MOUSE), "should enable SGR mouse reporting in regular mode");
		assert.ok(terminalInputListener, "should register terminal input listener");

		// Initial render starts at bottom of long transcript
		mountedView.render(120);
		const bottomScroll = mountedView.getOutputScroll();
		assert.ok(bottomScroll > 10, `expected scrolled-down transcript, got ${bottomScroll}`);

		// Send raw SGR wheel-UP sequence over the right Transcript pane (col 85, row 10)
		const wheelResult = terminalInputListener("\x1b[<64;85;10M");
		assert.deepEqual(wheelResult, { consume: true }, "SGR mouse sequence must be consumed");
		assert.ok(mountedView.getOutputScroll() < bottomScroll, "wheel up must scroll transcript up");
		assert.ok(renderCount > 0, "wheel event should request render");

		// Shutdown must cleanly disable SGR mouse tracking so user's terminal is restored
		for (const fn of handlers.get("session_shutdown") ?? []) {
			await fn({}, mockCtx);
		}
		assert.ok(writes.includes(DISABLE_SGR_MOUSE), "session_shutdown must disable SGR mouse reporting");
	} finally {
		if (prevAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = prevAgentDir;
		try {
			rmSync(tempAgentDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
		} catch {
			// Best-effort temp cleanup on Windows if async background refresh briefly recreates sessions/
		}
	}
});
