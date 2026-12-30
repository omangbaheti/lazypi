import assert from "node:assert/strict";
import test from "node:test";
import { ASK_USER_BLOCKED_EVENT, ASK_USER_PROMPT_EVENT, AskUserQuestionTracker, describeAskUserTarget, formatAskUserResult } from "../extensions/lazypi/ask-user-question.ts";
import { CheckpointStore } from "../extensions/lazypi/checkpoints.ts";
import { FuzzyCommandEngine } from "../extensions/lazypi/fuzzy-commands.ts";
import lazypi from "../extensions/lazypi/index.ts";
import { LazyPiWorkspaceView } from "../extensions/lazypi/workspace-view.ts";
import { renderPlain, stripAnsi, waitFor, withAgentDir, withTempDir } from "./test-helpers.ts";

const q = (header: string, question: string, extra: Record<string, unknown> = {}) => ({ header, question, options: [], ...extra });
const ans = (questionIndex: number, question: string, answer: string, extra: Record<string, unknown> = {}) => ({ questionIndex, question, kind: "option" as const, answer, ...extra });

function makeViewForCheckpoints(checkpoints: CheckpointStore, opts?: { width?: number; height?: number; dockHeight?: () => number; awaitingUserAnswer?: () => boolean; askUserHeaders?: () => string[] }) {
	return new LazyPiWorkspaceView({
		tui: { terminal: { columns: opts?.width ?? 120, rows: opts?.height ?? 30 }, requestRender() {} } as any,
		checkpoints,
		fuzzy: new FuzzyCommandEngine({ getCommands: () => [], getModels: () => [], getCheckpoints: () => checkpoints.getAll() }),
		extensions: {
			getSkills: () => [], getPlugins: () => [], getPendingChangeCount: () => 0,
			getCounts: () => ({ enabledSkills: 0, totalSkills: 0, enabledPlugins: 0, totalPlugins: 0 }),
			toggleSkill: () => ({ ok: true, enabled: true, message: "" }), togglePlugin: () => ({ ok: true, enabled: true, message: "" }),
			setAllSkills() {}, getSkillScope: () => "project", setSkillScope() {}, toggleSkillScope: () => "global",
			getSkillSort: () => "group", toggleSkillSort: () => "alpha", unsetSkillOverride: () => ({ ok: true, enabled: true, message: "" }),
		} as any,
		callbacks: {
			onSubmitPrompt() {}, onToggleZen() {}, onToggleExtCollapse() {}, onExtensionsTabChange() {},
			onPinCheckpoint() {}, onRefreshAll() {}, onReloadSession() {}, onAbortStreaming() {},
			getBottomOverlayHeight: opts?.dockHeight,
			getSessionMeta: () => ({
				cwdLabel: "~/project", modelLabel: "gemini-4-neon", thinkingLevel: "high", contextLabel: "ctx 10%", costLabel: "$0.01",
				streaming: true, awaitingUserAnswer: opts?.awaitingUserAnswer?.() ?? false,
				askUserHeaders: opts?.askUserHeaders?.() ?? [], askUserCount: (opts?.awaitingUserAnswer?.() ?? false) ? 1 : 0,
				git: { branch: "main", dirty: false, added: 0, removed: 0, modifiedFiles: 0 },
			}),
		},
	});
}

test("transcript never repeats auto-derived prompt in checkpoint header (short, long, or multiline)", () => {
	const checkpoints = new CheckpointStore();
	const shortPrompt = "how to expose codemode to antigravity bridge as well";
	for (const [prompt, reply] of [
		[shortPrompt, "Run /agy bridge codemode."],
		["This is a much longer user prompt that exceeds fifty-eight characters so the sidebar truncates it", "Handled long prompt."],
		["Line one\nLine two", "Handled multiline."],
	] as const) {
		checkpoints.onUserPrompt(prompt);
		checkpoints.onAssistantEnd([{ type: "text", text: reply }]);
		checkpoints.onAgentEnd();
	}
	const view = makeViewForCheckpoints(checkpoints, { height: 60 });
	view.setZenMode(true);
	const plain = renderPlain(view, 120);
	for (const bad of [`c01  ${shortPrompt}`, "c02  This is a much longer", "c03  Line one"]) assert.equal(plain.includes(bad), false);
	for (const good of [`  ❯ ${shortPrompt}`, "  ❯ This is a much longer user prompt", "  ❯ Line one", "    Line two"]) assert.ok(plain.includes(good));
});

test("transcript shows explicit checkpoint title in header alongside user prompt", () => {
	const checkpoints = new CheckpointStore();
	checkpoints.onUserPrompt("wire ask user question");
	checkpoints.recordExplicitCheckpoint("Integrate rpiv-ask-user-question");
	checkpoints.onAssistantEnd([{ type: "text", text: "Done integrating." }]);
	checkpoints.onAgentEnd();
	const view = makeViewForCheckpoints(checkpoints, { height: 40 });
	view.setZenMode(true);
	const plain = renderPlain(view, 120);
	assert.ok(plain.includes("c01  Integrate rpiv-ask-user-question") && plain.includes("  ❯ wire ask user question"));
});

test("AskUserQuestionTracker tracks concurrent prompts and blocked state cleanly", () => {
	const tracker = new AskUserQuestionTracker();
	assert.equal(tracker.isBlocked(), false);
	tracker.onPrompt({
		toolCallId: "tc-1",
		questions: [
			q("Format", "Which format?", { multiSelect: false, options: [{ label: "JSON (Recommended)", description: "Structured" }, { label: "YAML", description: "Readable" }] }),
			q("Migration", "Auto migrate?", { multiSelect: false, options: [{ label: "Yes", description: "Run now" }, { label: "No", description: "Manual" }] }),
		],
	});
	assert.equal(tracker.isBlocked(), false);
	tracker.onBlocked({ active: true, toolCallId: "tc-1" });
	assert.deepEqual([tracker.isBlocked(), tracker.getActiveHeaders(), describeAskUserTarget(undefined, tracker.getPrompt("tc-1"))], [true, ["Format", "Migration"], "Format · Migration"]);

	tracker.onPrompt({ toolCallId: "tc-2", questions: [q("Scope", "Where?", { multiSelect: false })] });
	tracker.onBlocked({ active: true, toolCallId: "tc-2" });
	assert.deepEqual(tracker.getActiveHeaders(), ["Format", "Migration", "Scope"]);
	tracker.onBlocked({ active: false, toolCallId: "tc-1" });
	assert.deepEqual([tracker.isBlocked(), tracker.getActiveHeaders()], [true, ["Scope"]]);
	tracker.onBlocked({ active: false, toolCallId: "tc-2" });
	assert.deepEqual([tracker.isBlocked(), tracker.getActiveHeaders()], [false, []]);
});

test("formatAskUserResult formats single, multi, custom, notes, cancelled, and error receipts", () => {
	const singleArgs = { questions: [q("Approach", "Which approach?", { options: [{ label: "Docked (Recommended)", description: "Clean" }] })] };
	const single = formatAskUserResult(singleArgs, { answers: [ans(0, "Which approach?", "Docked (Recommended)", { notes: "keep scroll working" })], cancelled: false }, "User has answered your questions...", false);
	assert.deepEqual([single.cancelled, single.summary], [false, "✓ Docked"]);
	assert.ok(single.output.includes("✓ Docked") && single.output.includes("✎ keep scroll working"));

	const multi = formatAskUserResult(
		{ questions: [q("Format", "Which format?"), q("Features", "Which features?", { multiSelect: true })] },
		{ answers: [ans(0, "Which format?", "JSON"), { questionIndex: 1, question: "Which features?", kind: "multi", selected: ["Tests", "Docs"], answer: "CI" }], globalNote: "ship fast", cancelled: false },
		"User has answered your questions...", false,
	);
	assert.deepEqual([multi.cancelled, multi.summary], [false, "✓ 2/2 answered"]);
	assert.ok(multi.output.includes('Features: ✓ Tests, Docs, "CI"') && multi.output.includes("✎ ship fast"));

	const shortMulti = formatAskUserResult({ questions: [q("Format", "Format?"), q("Mode", "Mode?")] }, { answers: [ans(0, "Format?", "JSON"), ans(1, "Mode?", "Fast")], cancelled: false }, "User has answered your questions...", false);
	assert.equal(shortMulti.summary, "✓ Format: JSON · Mode: Fast");

	const cancelled = formatAskUserResult(singleArgs, { answers: [], cancelled: true, globalNote: "ask later" }, "User declined to answer questions", false);
	assert.deepEqual([cancelled.cancelled, cancelled.summary], [true, "✗ no answer"]);
	assert.ok(cancelled.output.includes("✗ no answer") && cancelled.output.includes("✎ ask later"));
	assert.equal(formatAskUserResult(singleArgs, { answers: [], cancelled: true, error: "no_ui" }, "Error: UI not available", true).summary, "✗ Error: UI not available");
});

test("CheckpointStore formats ask_user_question live and across session replay", () => {
	const store = new CheckpointStore();
	const args = { questions: [q("Auth", "Which auth method?", { options: [{ label: "OAuth (Recommended)", description: "Standard" }, { label: "API Key", description: "Simple" }] })] };
	store.onUserPrompt("Add auth");
	store.onToolStart("call-ask-1", "ask_user_question", args);
	let latest = store.getLatest()!;
	assert.deepEqual([latest.livePhase, latest.tools[0]?.target, latest.tools[0]?.summary], ["waiting_user", "Auth", "awaiting answer…"]);
	store.onToolEnd("call-ask-1", "ask_user_question", {
		content: [{ type: "text", text: 'User has answered your questions: "Which auth method?"="OAuth (Recommended)".' }],
		details: { answers: [ans(0, "Which auth method?", "OAuth (Recommended)")], cancelled: false },
	}, false);
	latest = store.getLatest()!;
	assert.deepEqual([latest.tools[0]?.status, latest.tools[0]?.summary], ["ok", "✓ OAuth"]);

	const replayed = new CheckpointStore();
	replayed.loadFromSessionEntries([
		{ type: "message", timestamp: Date.now() - 5000, message: { role: "user", content: "Add auth" } },
		{ type: "message", timestamp: Date.now() - 4000, message: { role: "assistant", content: [{ type: "toolCall", id: "call-ask-2", name: "ask_user_question", arguments: args }] } },
		{ type: "message", timestamp: Date.now() - 3000, message: { role: "toolResult", toolCallId: "call-ask-2", content: [{ type: "text", text: "User declined to answer questions" }], details: { answers: [], cancelled: true }, isError: false } },
	]);
	const rt = replayed.getLatest()!.tools[0]!;
	assert.deepEqual([rt.target, rt.status, rt.summary], ["Auth", "cancelled", "✗ no answer"]);
});

test("LazyPiWorkspaceView docks cleanly above bottom ask_user_question overlay and preserves scroll above dock", () => {
	const checkpoints = new CheckpointStore();
	checkpoints.onUserPrompt("Configure caching");
	checkpoints.onAssistantUpdate([{ type: "text", text: "I need to clarify your cache strategy before editing." }], undefined);
	checkpoints.onToolStart("ask-1", "ask_user_question", { questions: [q("Cache", "Which backend?")] });
	let dockHeight = 12;
	let blocked = true;
	const view = makeViewForCheckpoints(checkpoints, { width: 120, height: 32, dockHeight: () => dockHeight, awaitingUserAnswer: () => blocked, askUserHeaders: () => ["Cache"] });
	const dockedLines = view.render(120);
	assert.equal(dockedLines.length, 32);
	const topPlain = stripAnsi(dockedLines.slice(0, 20).join("\n"));
	assert.equal(stripAnsi(dockedLines.slice(20).join("\n")).trim(), "");
	for (const s of ["● Awaiting answer", "Cache", "◆ Waiting for your answer…", "Ask Cache"]) assert.ok(topPlain.includes(s));
	assert.equal(view.handleMouse({ type: "click", button: "left", x: 10, y: 25, screenX: 10, screenY: 25, width: 120, height: 32 } as any), undefined);
	assert.equal(view.handleMouse({ type: "wheel", button: "none", wheelDelta: -1, x: 80, y: 5, screenX: 80, screenY: 5, width: 120, height: 32 } as any)?.handled, true);
	dockHeight = 0;
	blocked = false;
	const restoredPlain = renderPlain(view, 120);
	assert.ok(restoredPlain.includes("❯") && restoredPlain.includes("z Zen") && !restoredPlain.includes("● Awaiting answer"));
});

test("lazypi extension wires rpiv:ask-user:* event bus listeners and restores focus after answer", async () => {
	await withTempDir("lazypi-ask-", (tempAgentDir) =>
		withAgentDir(tempAgentDir, async () => {
			const handlers = new Map<string, Array<(...args: any[]) => any>>();
			const busListeners = new Map<string, Array<(data: unknown) => void>>();
			let focusCount = 0;
			let renderCount = 0;
			let mountedView: any;
			const otherOverlay = { component: { render: () => [] }, hidden: false };
			const mockTui: any = { terminal: { columns: 120, rows: 32 }, overlayStack: [] as any[], renderedOverlayLayouts: [] as any[], requestRender() { renderCount++; } };
			const events = {
				on: (ch: string, fn: (data: unknown) => void) => { busListeners.set(ch, [...(busListeners.get(ch) ?? []), fn]); return () => busListeners.set(ch, (busListeners.get(ch) ?? []).filter((h) => h !== fn)); },
				emit: (ch: string, data: unknown) => { for (const fn of busListeners.get(ch) ?? []) fn(data); },
			};
			lazypi({
				events, on: (e: string, fn: (...a: any[]) => any) => { handlers.set(e, [...(handlers.get(e) ?? []), fn]); return () => {}; },
				registerTool() {}, registerCommand() {}, registerShortcut() {}, appendEntry() {}, sendUserMessage() {},
				getCommands: () => [], getAllTools: () => [], getActiveTools: () => [], setActiveTools() {},
				getThinkingLevel: () => "high", setThinkingLevel() {}, setModel: async () => true,
			} as any);
			assert.ok((busListeners.get(ASK_USER_PROMPT_EVENT)?.length ?? 0) >= 1 && (busListeners.get(ASK_USER_BLOCKED_EVENT)?.length ?? 0) >= 1);

			const mockCtx: any = {
				hasUI: true, mode: "tui", cwd: process.cwd(), model: { provider: "antigravity", id: "gemini-4-neon", name: "Gemini 4 Neon" },
				getContextUsage: () => ({ tokens: 1000, contextWindow: 100000, percent: 1 }),
				modelRegistry: { getAvailable: () => [], getAll: () => [] }, sessionManager: { getBranch: () => [] },
				ui: {
					setStatus() {}, addAutocompleteProvider() {}, getEditorComponent: () => undefined, setEditorComponent() {}, onTerminalInput: () => () => {},
					custom(factory: any, opts: any) {
						mountedView = factory(mockTui, undefined, undefined, () => {});
						mockTui.overlayStack.push({ component: mountedView, hidden: false });
						opts?.onHandle?.({ setHidden() {}, isHidden: () => false, focus() { focusCount++; }, isFocused: () => true, hide() {} });
						return new Promise(() => {});
					},
				},
			};
			for (const fn of handlers.get("session_start") ?? []) await fn({}, mockCtx);
			await waitFor(() => mountedView);
			const focusBeforeAsk = focusCount;
			const mountedEntry = { component: mountedView, hidden: false };
			mockTui.overlayStack.push(otherOverlay);
			mockTui.renderedOverlayLayouts = [{ entry: mountedEntry, row: 0, col: 0, width: 120, height: 32 }, { entry: otherOverlay, row: 20, col: 0, width: 120, height: 12 }];
			events.emit(ASK_USER_PROMPT_EVENT, { toolCallId: "tc-live", questions: [q("Deploy", "Ship now?", { multiSelect: false })] });
			events.emit(ASK_USER_BLOCKED_EVENT, { active: true, toolCallId: "tc-live" });
			assert.equal(focusCount, focusBeforeAsk);
			const dockedOut = renderPlain(mountedView, 120);
			assert.ok(dockedOut.includes("● Awaiting answer") && dockedOut.includes("Deploy"));
			mockTui.overlayStack.pop();
			mockTui.renderedOverlayLayouts = [{ entry: mountedEntry, row: 0, col: 0, width: 120, height: 32 }];
			const rendersBeforeClose = renderCount;
			events.emit(ASK_USER_BLOCKED_EVENT, { active: false, toolCallId: "tc-live" });
			assert.ok(focusCount === focusBeforeAsk + 1 && renderCount > rendersBeforeClose);
			for (const fn of handlers.get("session_shutdown") ?? []) await fn({}, mockCtx);
			assert.deepEqual([busListeners.get(ASK_USER_PROMPT_EVENT)?.length ?? 0, busListeners.get(ASK_USER_BLOCKED_EVENT)?.length ?? 0], [0, 0]);
		}),
	);
});
