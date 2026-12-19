import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
	ASK_USER_BLOCKED_EVENT,
	ASK_USER_PROMPT_EVENT,
	AskUserQuestionTracker,
	describeAskUserTarget,
	formatAskUserResult,
} from "../extensions/lazypi/ask-user-question.ts";
import { CheckpointStore } from "../extensions/lazypi/checkpoints.ts";
import { FuzzyCommandEngine } from "../extensions/lazypi/fuzzy-commands.ts";
import lazypi from "../extensions/lazypi/index.ts";
import { LazyPiWorkspaceView } from "../extensions/lazypi/workspace-view.ts";

function stripAnsi(str: string): string {
	return str.replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, "").replace(/\x1b_pi:[^\x07]*\x07/g, "");
}

function makeViewForCheckpoints(
	checkpoints: CheckpointStore,
	opts?: {
		width?: number;
		height?: number;
		dockHeight?: () => number;
		awaitingUserAnswer?: () => boolean;
		askUserHeaders?: () => string[];
	},
) {
	const width = opts?.width ?? 120;
	const height = opts?.height ?? 30;
	const fuzzy = new FuzzyCommandEngine({
		getCommands: () => [],
		getModels: () => [],
		getCheckpoints: () => checkpoints.getAll(),
	});
	return new LazyPiWorkspaceView({
		tui: { terminal: { columns: width, rows: height }, requestRender() {} } as any,
		checkpoints,
		extensions: {
			getSkills: () => [],
			getPlugins: () => [],
			getPendingChangeCount: () => 0,
			getCounts: () => ({
				enabledSkills: 0,
				totalSkills: 0,
				enabledPlugins: 0,
				totalPlugins: 0,
			}),
			toggleSkill: () => ({ ok: true, enabled: true, message: "" }),
			togglePlugin: () => ({ ok: true, enabled: true, message: "" }),
			setAllSkills() {},
			getSkillScope: () => "project",
			setSkillScope() {},
			toggleSkillScope: () => "global",
			getSkillSort: () => "group",
			toggleSkillSort: () => "alpha",
			unsetSkillOverride: () => ({ ok: true, enabled: true, message: "" }),
		} as any,
		fuzzy,
		callbacks: {
			onSubmitPrompt() {},
			onToggleZen() {},
			onToggleExtCollapse() {},
			onExtensionsTabChange() {},
			onPinCheckpoint() {},
			onRefreshAll() {},
			onReloadSession() {},
			onAbortStreaming() {},
			getBottomOverlayHeight: opts?.dockHeight,
			getSessionMeta: () => ({
				cwdLabel: "~/project",
				modelLabel: "gemini-4-neon",
				thinkingLevel: "high",
				contextLabel: "ctx 10%",
				costLabel: "$0.01",
				streaming: true,
				awaitingUserAnswer: opts?.awaitingUserAnswer?.() ?? false,
				askUserHeaders: opts?.askUserHeaders?.() ?? [],
				askUserCount: (opts?.awaitingUserAnswer?.() ?? false) ? 1 : 0,
				git: { branch: "main", dirty: false, added: 0, removed: 0, modifiedFiles: 0 },
			}),
		},
	});
}

test("transcript never repeats auto-derived prompt in checkpoint header (short, long, or multiline)", () => {
	const checkpoints = new CheckpointStore();
	const shortPrompt = "how to expose codemode to antigravity bridge as well";
	checkpoints.onUserPrompt(shortPrompt);
	checkpoints.onAssistantEnd([{ type: "text", text: "Run /agy bridge codemode." }]);
	checkpoints.onAgentEnd();

	const longPrompt =
		"This is a much longer user prompt that exceeds fifty-eight characters so the sidebar truncates it";
	checkpoints.onUserPrompt(longPrompt);
	checkpoints.onAssistantEnd([{ type: "text", text: "Handled long prompt." }]);
	checkpoints.onAgentEnd();

	checkpoints.onUserPrompt("Line one\nLine two");
	checkpoints.onAssistantEnd([{ type: "text", text: "Handled multiline." }]);
	checkpoints.onAgentEnd();

	const view = makeViewForCheckpoints(checkpoints, { height: 60 });
	view.setZenMode(true); // isolate transcript pane from [2] Checkpoints sidebar
	const plain = stripAnsi(view.render(120).join("\n"));

	// Each prompt appears once via ❯ (no vertical bar) and is NOT repeated on the c01/c02/c03 header line
	assert.equal(plain.includes(`c01  ${shortPrompt}`), false);
	assert.ok(plain.includes(`  ❯ ${shortPrompt}`));

	assert.equal(plain.includes("c02  This is a much longer"), false);
	assert.ok(plain.includes("  ❯ This is a much longer user prompt"));

	assert.equal(plain.includes("c03  Line one"), false);
	assert.ok(plain.includes("  ❯ Line one"));
	assert.ok(plain.includes("    Line two"));
});

test("transcript shows explicit checkpoint title in header alongside user prompt", () => {
	const checkpoints = new CheckpointStore();
	checkpoints.onUserPrompt("wire ask user question");
	checkpoints.recordExplicitCheckpoint("Integrate rpiv-ask-user-question");
	checkpoints.onAssistantEnd([{ type: "text", text: "Done integrating." }]);
	checkpoints.onAgentEnd();

	const view = makeViewForCheckpoints(checkpoints, { height: 40 });
	view.setZenMode(true);
	const plain = stripAnsi(view.render(120).join("\n"));

	assert.ok(plain.includes("c01  Integrate rpiv-ask-user-question"));
	assert.ok(plain.includes("  ❯ wire ask user question"));
});

test("AskUserQuestionTracker tracks concurrent prompts and blocked state cleanly", () => {
	const tracker = new AskUserQuestionTracker();
	assert.equal(tracker.isBlocked(), false);

	tracker.onPrompt({
		toolCallId: "tc-1",
		questions: [
			{
				header: "Format",
				question: "Which format?",
				multiSelect: false,
				options: [
					{ label: "JSON (Recommended)", description: "Structured" },
					{ label: "YAML", description: "Readable" },
				],
			},
			{
				header: "Migration",
				question: "Auto migrate?",
				multiSelect: false,
				options: [
					{ label: "Yes", description: "Run now" },
					{ label: "No", description: "Manual" },
				],
			},
		],
	});
	assert.equal(tracker.isBlocked(), false);

	tracker.onBlocked({ active: true, toolCallId: "tc-1" });
	assert.equal(tracker.isBlocked(), true);
	assert.deepEqual(tracker.getActiveHeaders(), ["Format", "Migration"]);
	assert.equal(describeAskUserTarget(undefined, tracker.getPrompt("tc-1")), "Format · Migration");

	// Second concurrent prompt
	tracker.onPrompt({
		toolCallId: "tc-2",
		questions: [{ header: "Scope", question: "Where?", multiSelect: false, options: [] }],
	});
	tracker.onBlocked({ active: true, toolCallId: "tc-2" });
	assert.deepEqual(tracker.getActiveHeaders(), ["Format", "Migration", "Scope"]);

	// Closing tc-1 keeps tc-2 blocked
	tracker.onBlocked({ active: false, toolCallId: "tc-1" });
	assert.equal(tracker.isBlocked(), true);
	assert.deepEqual(tracker.getActiveHeaders(), ["Scope"]);

	// Closing tc-2 clears blocked state
	tracker.onBlocked({ active: false, toolCallId: "tc-2" });
	assert.equal(tracker.isBlocked(), false);
	assert.deepEqual(tracker.getActiveHeaders(), []);
});

test("formatAskUserResult formats single, multi, custom, notes, cancelled, and error receipts", () => {
	const singleArgs = {
		questions: [
			{
				header: "Approach",
				question: "Which approach?",
				options: [{ label: "Docked (Recommended)", description: "Clean" }],
			},
		],
	};

	const single = formatAskUserResult(
		singleArgs,
		{
			answers: [
				{
					questionIndex: 0,
					question: "Which approach?",
					kind: "option",
					answer: "Docked (Recommended)",
					notes: "keep scroll working",
				},
			],
			cancelled: false,
		},
		"User has answered your questions...",
		false,
	);
	assert.equal(single.cancelled, false);
	assert.equal(single.summary, "✓ Docked");
	assert.ok(single.output.includes("✓ Docked"));
	assert.ok(single.output.includes("✎ keep scroll working"));

	const multi = formatAskUserResult(
		{
			questions: [
				{ header: "Format", question: "Which format?", options: [] },
				{ header: "Features", question: "Which features?", multiSelect: true, options: [] },
			],
		},
		{
			answers: [
				{ questionIndex: 0, question: "Which format?", kind: "option", answer: "JSON" },
				{
					questionIndex: 1,
					question: "Which features?",
					kind: "multi",
					selected: ["Tests", "Docs"],
					answer: "CI",
				},
			],
			globalNote: "ship fast",
			cancelled: false,
		},
		"User has answered your questions...",
		false,
	);
	assert.equal(multi.cancelled, false);
	assert.equal(multi.summary, "✓ 2/2 answered");
	assert.ok(multi.output.includes('Features: ✓ Tests, Docs, "CI"'));
	assert.ok(multi.output.includes("✎ ship fast"));

	const shortMulti = formatAskUserResult(
		{
			questions: [
				{ header: "Format", question: "Format?", options: [] },
				{ header: "Mode", question: "Mode?", options: [] },
			],
		},
		{
			answers: [
				{ questionIndex: 0, question: "Format?", kind: "option", answer: "JSON" },
				{ questionIndex: 1, question: "Mode?", kind: "option", answer: "Fast" },
			],
			cancelled: false,
		},
		"User has answered your questions...",
		false,
	);
	assert.equal(shortMulti.summary, "✓ Format: JSON · Mode: Fast");

	const cancelled = formatAskUserResult(
		singleArgs,
		{ answers: [], cancelled: true, globalNote: "ask later" },
		"User declined to answer questions",
		false,
	);
	assert.equal(cancelled.cancelled, true);
	assert.equal(cancelled.summary, "✗ no answer");
	assert.ok(cancelled.output.includes("✗ no answer"));
	assert.ok(cancelled.output.includes("✎ ask later"));

	const errored = formatAskUserResult(
		singleArgs,
		{ answers: [], cancelled: true, error: "no_ui" },
		"Error: UI not available",
		true,
	);
	assert.equal(errored.summary, "✗ Error: UI not available");
});

test("CheckpointStore formats ask_user_question live and across session replay", () => {
	const store = new CheckpointStore();
	const args = {
		questions: [
			{
				header: "Auth",
				question: "Which auth method?",
				options: [
					{ label: "OAuth (Recommended)", description: "Standard" },
					{ label: "API Key", description: "Simple" },
				],
			},
		],
	};

	store.onUserPrompt("Add auth");
	store.onToolStart("call-ask-1", "ask_user_question", args);
	let latest = store.getLatest()!;
	assert.equal(latest.livePhase, "waiting_user");
	assert.equal(latest.tools[0]?.target, "Auth");
	assert.equal(latest.tools[0]?.summary, "awaiting answer…");

	store.onToolEnd(
		"call-ask-1",
		"ask_user_question",
		{
			content: [{ type: "text", text: 'User has answered your questions: "Which auth method?"="OAuth (Recommended)".' }],
			details: {
				answers: [
					{
						questionIndex: 0,
						question: "Which auth method?",
						kind: "option",
						answer: "OAuth (Recommended)",
					},
				],
				cancelled: false,
			},
		},
		false,
	);
	latest = store.getLatest()!;
	assert.equal(latest.tools[0]?.status, "ok");
	assert.equal(latest.tools[0]?.summary, "✓ OAuth");

	// Replay from persisted session entries
	const replayed = new CheckpointStore();
	replayed.loadFromSessionEntries([
		{
			type: "message",
			timestamp: Date.now() - 5000,
			message: { role: "user", content: "Add auth" },
		},
		{
			type: "message",
			timestamp: Date.now() - 4000,
			message: {
				role: "assistant",
				content: [{ type: "toolCall", id: "call-ask-2", name: "ask_user_question", arguments: args }],
			},
		},
		{
			type: "message",
			timestamp: Date.now() - 3000,
			message: {
				role: "toolResult",
				toolCallId: "call-ask-2",
				content: [{ type: "text", text: "User declined to answer questions" }],
				details: { answers: [], cancelled: true },
				isError: false,
			},
		},
	]);
	const replayedTool = replayed.getLatest()!.tools[0]!;
	assert.equal(replayedTool.target, "Auth");
	assert.equal(replayedTool.status, "cancelled");
	assert.equal(replayedTool.summary, "✗ no answer");
});

test("LazyPiWorkspaceView docks cleanly above bottom ask_user_question overlay and preserves scroll above dock", () => {
	const checkpoints = new CheckpointStore();
	checkpoints.onUserPrompt("Configure caching");
	checkpoints.onAssistantUpdate(
		[{ type: "text", text: "I need to clarify your cache strategy before editing." }],
		undefined,
	);
	checkpoints.onToolStart("ask-1", "ask_user_question", {
		questions: [{ header: "Cache", question: "Which backend?", options: [] }],
	});

	let dockHeight = 12;
	let blocked = true;
	const view = makeViewForCheckpoints(checkpoints, {
		width: 120,
		height: 32,
		dockHeight: () => dockHeight,
		awaitingUserAnswer: () => blocked,
		askUserHeaders: () => ["Cache"],
	});

	const dockedLines = view.render(120);
	assert.equal(dockedLines.length, 32);

	// Top 20 rows contain the workspace + docked status bar; bottom 12 rows are reserved blank for the stacked overlay
	const topPlain = stripAnsi(dockedLines.slice(0, 20).join("\n"));
	const bottomPlain = stripAnsi(dockedLines.slice(20).join("\n")).trim();
	assert.equal(bottomPlain, "", "bottom rows reserved for stacked overlay must remain clear");
	assert.ok(topPlain.includes("● Awaiting answer"), "docked status strip names ask_user_question");
	assert.ok(topPlain.includes("Cache"), "docked status strip displays active question headers");
	assert.ok(topPlain.includes("◆ Waiting for your answer…"), "transcript shows waiting_user phase");
	assert.ok(topPlain.includes("Ask Cache"), "tool row formats ask_user_question cleanly as Ask <headers>");

	// Mouse clicks inside bottom docked overlay region pass through (undefined)
	const lowerClick = view.handleMouse({
		type: "click",
		button: "left",
		x: 10,
		y: 25,
		screenX: 10,
		screenY: 25,
		width: 120,
		height: 32,
	} as any);
	assert.equal(lowerClick, undefined);

	// Wheel events above the docked overlay still scroll the output pane
	const upperWheel = view.handleMouse({
		type: "wheel",
		button: "none",
		wheelDelta: -1,
		x: 80,
		y: 5,
		screenX: 80,
		screenY: 5,
		width: 120,
		height: 32,
	} as any);
	assert.equal(upperWheel?.handled, true);

	// When overlay closes, LazyPi restores full height with prompt box & status bar
	dockHeight = 0;
	blocked = false;
	const restoredPlain = stripAnsi(view.render(120).join("\n"));
	assert.ok(restoredPlain.includes("❯"));
	assert.ok(restoredPlain.includes("z Zen"));
	assert.equal(restoredPlain.includes("● Awaiting answer"), false);
});

test("lazypi extension wires rpiv:ask-user:* event bus listeners and restores focus after answer", async () => {
	const tempAgentDir = mkdtempSync(join(tmpdir(), "lazypi-ask-"));
	const prevAgentDir = process.env.PI_CODING_AGENT_DIR;
	process.env.PI_CODING_AGENT_DIR = tempAgentDir;

	try {
		const handlers = new Map<string, Array<(...args: any[]) => any>>();
		const busListeners = new Map<string, Array<(data: unknown) => void>>();
		let focusCount = 0;
		let renderCount = 0;
		let mountedView: any;
		const otherOverlay = { component: { render: () => [] }, hidden: false };
		const mockTui: any = {
			terminal: { columns: 120, rows: 32 },
			overlayStack: [] as any[],
			renderedOverlayLayouts: [] as any[],
			requestRender() {
				renderCount++;
			},
		};

		const mockPi: any = {
			events: {
				on(channel: string, fn: (data: unknown) => void) {
					const list = busListeners.get(channel) ?? [];
					list.push(fn);
					busListeners.set(channel, list);
					return () => {
						busListeners.set(
							channel,
							(busListeners.get(channel) ?? []).filter((h) => h !== fn),
						);
					};
				},
				emit(channel: string, data: unknown) {
					for (const fn of busListeners.get(channel) ?? []) fn(data);
				},
			},
			on(event: string, fn: (...args: any[]) => any) {
				const list = handlers.get(event) ?? [];
				list.push(fn);
				handlers.set(event, list);
				return () => {};
			},
			registerTool() {},
			registerCommand() {},
			registerShortcut() {},
			appendEntry() {},
			getCommands: () => [],
			getAllTools: () => [],
			getActiveTools: () => [],
			setActiveTools() {},
			getThinkingLevel: () => "high",
			setThinkingLevel() {},
			setModel: async () => true,
			sendUserMessage() {},
		};

		lazypi(mockPi);
		assert.ok((busListeners.get(ASK_USER_PROMPT_EVENT)?.length ?? 0) >= 1);
		assert.ok((busListeners.get(ASK_USER_BLOCKED_EVENT)?.length ?? 0) >= 1);

		const mockCtx: any = {
			hasUI: true,
			mode: "tui",
			cwd: process.cwd(),
			model: { provider: "antigravity", id: "gemini-4-neon", name: "Gemini 4 Neon" },
			getContextUsage: () => ({ tokens: 1000, contextWindow: 100000, percent: 1 }),
			modelRegistry: { getAvailable: () => [], getAll: () => [] },
			sessionManager: { getBranch: () => [] },
			ui: {
				setStatus() {},
				addAutocompleteProvider() {},
				getEditorComponent: () => undefined,
				setEditorComponent() {},
				onTerminalInput() {
					return () => {};
				},
				custom(factory: any, opts: any) {
					mountedView = factory(mockTui, undefined, undefined, () => {});
					mockTui.overlayStack.push({ component: mountedView, hidden: false });
					opts?.onHandle?.({
						setHidden() {},
						isHidden: () => false,
						focus() {
							focusCount++;
						},
						isFocused: () => true,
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

		const focusBeforeAsk = focusCount;
		mockTui.overlayStack.push(otherOverlay);
		mockTui.renderedOverlayLayouts = [
			{ entry: { component: mountedView, hidden: false }, row: 0, col: 0, width: 120, height: 32 },
			{ entry: otherOverlay, row: 20, col: 0, width: 120, height: 12 },
		];

		mockPi.events.emit(ASK_USER_PROMPT_EVENT, {
			toolCallId: "tc-live",
			questions: [{ header: "Deploy", question: "Ship now?", multiSelect: false, options: [] }],
		});
		mockPi.events.emit(ASK_USER_BLOCKED_EVENT, { active: true, toolCallId: "tc-live" });

		// Focus must NOT be stolen while questionnaire is blocked & visible
		assert.equal(focusCount, focusBeforeAsk);
		const dockedOut = stripAnsi(mountedView.render(120).join("\n"));
		assert.ok(dockedOut.includes("● Awaiting answer"));
		assert.ok(dockedOut.includes("Deploy"));

		// When questionnaire closes, LazyPi re-claims focus cleanly
		mockTui.overlayStack.pop();
		mockTui.renderedOverlayLayouts = [
			{ entry: { component: mountedView, hidden: false }, row: 0, col: 0, width: 120, height: 32 },
		];
		const rendersBeforeClose = renderCount;
		mockPi.events.emit(ASK_USER_BLOCKED_EVENT, { active: false, toolCallId: "tc-live" });
		assert.equal(focusCount, focusBeforeAsk + 1);
		assert.ok(renderCount > rendersBeforeClose);

		// Shutdown unsubscribes bus listeners cleanly
		for (const fn of handlers.get("session_shutdown") ?? []) {
			await fn({}, mockCtx);
		}
		assert.equal(busListeners.get(ASK_USER_PROMPT_EVENT)?.length ?? 0, 0);
		assert.equal(busListeners.get(ASK_USER_BLOCKED_EVENT)?.length ?? 0, 0);
	} finally {
		if (prevAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = prevAgentDir;
		rmSync(tempAgentDir, { recursive: true, force: true });
	}
});
