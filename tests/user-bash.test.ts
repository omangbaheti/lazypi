import assert from "node:assert/strict";
import test from "node:test";
import { CheckpointStore, resolveCheckpointForkEntryId } from "../extensions/lazypi/checkpoints.ts";
import { buildContextTreemapSnapshot } from "../extensions/lazypi/context-treemap.ts";
import { ExtensionsManager } from "../extensions/lazypi/extensions-manager.ts";
import { FuzzyCommandEngine } from "../extensions/lazypi/fuzzy-commands.ts";
import lazypi from "../extensions/lazypi/index.ts";
import { DEFAULT_LAZYPI_CONFIG } from "../extensions/lazypi/persistence.ts";
import { PromptInput, formatStreamingBadge } from "../extensions/lazypi/prompt-input.ts";
import { LazyPiWorkspaceView } from "../extensions/lazypi/workspace-view.ts";
import { renderPlain, stripAnsi, waitFor, withAgentDir, withTempDir } from "./test-helpers.ts";

const bashEntry = (id: string, command: string, output: string, exitCode: number | undefined, excludeFromContext: boolean, extra: Record<string, unknown> = {}) => ({
	type: "message", id,
	message: { role: "bashExecution", command, output, exitCode, cancelled: false, truncated: false, excludeFromContext, ...extra },
});
const emptyFuzzy = () => new FuzzyCommandEngine({ getCommands: () => [], getModels: () => [], getCheckpoints: () => [] });
const submitBash = (view: LazyPiWorkspaceView, text: string) => { view.handleInput("i"); view.prompt.setText(text); view.handleInput("\r"); };

test("CheckpointStore replays bashExecution entries, keeps fork entry IDs aligned, and preserves live LLM turn", () => {
	const store = new CheckpointStore();
	const now = Date.now();
	const entries = [
		{ type: "message", id: "e-u1", timestamp: now - 60_000, message: { role: "user", content: "initial task" } },
		{ type: "message", id: "e-a1", timestamp: now - 55_000, message: { role: "assistant", content: [{ type: "text", text: "Done." }] } },
		{ ...bashEntry("e-b1", "pi install npm:context-mode", "Installing npm:context-mode...\n\nadded 1 package in 587ms\nInstalled npm:context-mode\n", 0, false, { timestamp: now - 40_000 }), timestamp: now - 40_000 },
		{ ...bashEntry("e-b2", "false", "", 1, true, { timestamp: now - 30_000 }), timestamp: now - 30_000 },
		{ type: "message", id: "e-u2", timestamp: now - 10_000, message: { role: "user", content: "follow up" } },
	];
	store.loadFromSessionEntries(entries);
	const all = store.getAll();
	assert.equal(all.length, 4);
	assert.deepEqual([all[1]!.id, all[1]!.userPrompt, all[1]!.userBash?.status, all[1]!.userBash?.exitCode, all[1]!.userBash?.excludeFromContext, all[1]!.tools[0]?.name, all[1]!.tools[0]?.status], ["c02", "!pi install npm:context-mode", "ok", 0, false, "!bash", "ok"]);
	assert.deepEqual([all[2]!.id, all[2]!.userPrompt, all[2]!.userBash?.status, all[2]!.userBash?.exitCode, all[2]!.userBash?.excludeFromContext, all[2]!.tools[0]?.name], ["c03", "!!false", "error", 1, true, "!!bash"]);
	assert.deepEqual([1, 2, 3, 4].map((i) => resolveCheckpointForkEntryId(entries, i)), ["e-a1", "e-b1", "e-b2", "e-u2"]);

	const llmTurn = store.onUserPrompt("stream while bash runs");
	const bashCkpt = store.onUserBashStart("echo live", false);
	assert.deepEqual([bashCkpt.streaming, bashCkpt.livePhase], [true, "bash"]);
	store.onAssistantUpdate([{ type: "text", text: "still streaming LLM" }]);
	assert.deepEqual([llmTurn.assistantText, bashCkpt.assistantText], ["still streaming LLM", ""]);
	store.onUserBashUpdate("line 1\n");
	assert.equal(bashCkpt.userBash?.output, "line 1\n");
	store.onUserBashEnd({ output: "line 1\nline 2\n", exitCode: 0 });
	assert.deepEqual([bashCkpt.streaming, bashCkpt.userBash?.status, bashCkpt.userBash?.output, store.getActiveUserBash()], [false, "ok", "line 1\nline 2\n", undefined]);
});

test("PromptInput and WorkspaceView render running, succeeded, silent, failed, and cancelled !bash states cleanly", () => {
	const fuzzy = emptyFuzzy();
	const prompt = new PromptInput(fuzzy);
	for (const [text, badge] of [["!pi install npm:context-mode", "! bash"], ["!!ls -la", "! bash (no context)"]] as const) {
		prompt.setText(text);
		assert.ok(stripAnsi(prompt.renderPromptBox({ width: 70, focused: true, streaming: false }).join("\n")).includes(badge));
	}
	assert.ok(stripAnsi(formatStreamingBadge("bash", 0)).includes("running bash"));

	const store = new CheckpointStore();
	const bashCkpt = store.onUserBashStart("pi install npm:context-mode", false);
	store.onUserBashUpdate("Installing npm:context-mode...");
	let bashRunning = true;
	const view = new LazyPiWorkspaceView({
		tui: { terminal: { columns: 120, rows: 34 }, requestRender() {} } as any, theme: {} as any,
		checkpoints: store, fuzzy, zenMode: false, extensionsCollapsed: true, extensionsTab: "skills", selectedCheckpointId: bashCkpt.id,
		extensions: new ExtensionsManager({ getCommands: () => [] } as any, structuredClone(DEFAULT_LAZYPI_CONFIG), () => {}),
		callbacks: {
			onSubmitPrompt() {}, onToggleZen() {}, onDisableLazyPi() {}, onToggleExtCollapse() {}, onChangeExtTab() {},
			onSelectCheckpoint() {}, onChangeOutputTab() {}, onPinCheckpoint() {}, onRefreshAll() {}, onReloadSession() {}, onAbortStreaming() {},
			getSessionMeta: () => ({
				cwdLabel: "~/repo", modelLabel: "gemini-4-neon", thinkingLevel: "high", contextLabel: "ctx 12%", costLabel: "$0.01",
				streaming: bashRunning, agentStreaming: false, bashRunning, git: { branch: "main", ahead: 0, behind: 0, dirtyCount: 0, diffs: [] },
			}),
		},
	});
	try {
		const rawRunning = view.render(120).join("\n");
		assert.equal(/\x1b\[48;2;/.test(rawRunning), false);
		for (const s of ["running bash", "Running !pi install npm:context-mode", "Installing npm:context-mode..."]) assert.ok(stripAnsi(rawRunning).includes(s));
		bashRunning = false;
		store.onUserBashEnd({ output: "Installing npm:context-mode...\n\nadded 1 package in 587ms\nInstalled npm:context-mode\n", exitCode: 0 });
		view.onCheckpointsChanged();
		const doneText = renderPlain(view, 120);
		assert.ok(doneText.includes("Ran command (exit 0") && doneText.includes("Installed npm:context-mode"));
		const silent = store.onUserBashStart("true", false);
		store.onUserBashEnd({ output: "", exitCode: 0 });
		view.onNewTurnStarted();
		assert.equal(silent.userBash?.status, "ok");
		const silentText = renderPlain(view, 120);
		assert.ok(silentText.includes("Ran command (exit 0") && silentText.includes("(no output)"));
		store.onUserBashStart("false", true);
		store.onUserBashEnd({ output: "boom", exitCode: 1 });
		view.onNewTurnStarted();
		const failText = renderPlain(view, 120);
		assert.ok(failText.includes("Command failed (exit 1") && failText.includes("not sent to model"));
	} finally { view.dispose(); }
});

test("context-treemap counts normal !bash tokens and excludes !!bash from context", () => {
	const snap = buildContextTreemapSnapshot({
		branchEntries: [
			bashEntry("e1", "pi install npm:context-mode", "Installed npm:context-mode\n".repeat(10), 0, false),
			bashEntry("e2", "secret-dump", "X".repeat(2000), 0, true),
		],
		checkpoints: [], systemPrompt: "", allTools: [], activeToolNames: [], managedSkills: [], managedMcpServers: [],
	});
	const userCat = snap.categories.find((c) => c.id === "user");
	assert.ok(userCat && userCat.tokens > 0);
	assert.equal(userCat.children.some((ch) => ch.label.includes("secret-dump")), false);
});

test("lazypi extension tracks !bash end-to-end: live component streaming, completion toast, Ctrl+C cancel, and non-blocking user_bash observer", async () => {
	await withTempDir("lazypi-bash-", (tempAgentDir) =>
		withAgentDir(tempAgentDir, async () => {
			const handlers = new Map<string, Array<(...args: any[]) => any>>();
			lazypi({
				on: (e: string, fn: (...a: any[]) => any) => { handlers.set(e, [...(handlers.get(e) ?? []), fn]); return () => {}; },
				registerTool() {}, registerCommand() {}, registerShortcut() {}, appendEntry() {}, sendUserMessage() {},
				getCommands: () => [], getAllTools: () => [], getActiveTools: () => [], setActiveTools() {},
				getThinkingLevel: () => "high", setThinkingLevel() {}, setModel: async () => true,
			} as any);

			const branchEntries: Array<Record<string, unknown>> = [];
			const chatContainer: { children: any[] } = { children: [] };
			let mountedView: LazyPiWorkspaceView | undefined;
			let capturedEditor: any;
			let escapeCount = 0;
			let submitCount = 0;
			let resolvePendingSubmit: (() => void) | undefined;
			let activeMockBashComp: any;
			const fakeTui: any = { terminal: { columns: 120, rows: 32 }, children: [chatContainer], requestRender() {} };

			const mockCtx: any = {
				hasUI: true, mode: "tui", cwd: process.cwd(), model: { provider: "antigravity", id: "gemini-4-neon" },
				modelRegistry: { getAvailable: () => [], getAll: () => [] },
				getContextUsage: () => ({ percent: 10 }), getSystemPrompt: () => "", abort() {}, shutdown() {},
				sessionManager: { getBranch: () => branchEntries, getSessionDir: () => tempAgentDir, getSessionId: () => "s-bash" },
				ui: {
					setStatus() {}, notify() {}, onTerminalInput: () => () => {}, addAutocompleteProvider() {}, getEditorComponent: () => undefined,
					setEditorComponent(factory: any) {
						const ed = factory(fakeTui, {}, {});
						ed.onEscape = () => {
							escapeCount++;
							if (activeMockBashComp) {
								activeMockBashComp.status = "cancelled";
								activeMockBashComp.setComplete(undefined, true);
								branchEntries.push(bashEntry("e-cancel", activeMockBashComp.command, activeMockBashComp.outputLines.join("\n"), undefined, false, { cancelled: true }));
							}
							resolvePendingSubmit?.();
						};
						ed.onSubmit = async (text: string) => {
							submitCount++;
							const isExcluded = text.startsWith("!!");
							const command = (isExcluded ? text.slice(2) : text.slice(1)).trim();
							for (const fn of handlers.get("user_bash") ?? []) assert.equal(await fn({ type: "user_bash", command, excludeFromContext: isExcluded, cwd: mockCtx.cwd }, mockCtx), undefined);
							activeMockBashComp = {
								command, outputLines: ["Installing npm:context-mode..."], status: "running", exitCode: undefined as number | undefined,
								appendOutput(chunk: string) { this.outputLines.push(chunk); },
								setComplete(code?: number, cancelled?: boolean) { this.exitCode = code; this.status = cancelled ? "cancelled" : code && code !== 0 ? "error" : "complete"; },
							};
							chatContainer.children.push(activeMockBashComp);
							await new Promise<void>((resolve) => { resolvePendingSubmit = resolve; });
						};
						capturedEditor = ed;
					},
					custom(factory: any, opts: any) {
						mountedView = factory(fakeTui, {}, {}, () => {});
						opts?.onHandle?.({ setHidden() {}, isHidden: () => false, focus() {}, unfocus() {}, hide() {} });
						return new Promise(() => {});
					},
				},
			};

			for (const fn of handlers.get("session_start") ?? []) await fn({ type: "session_start" }, mockCtx);
			await waitFor(() => mountedView && capturedEditor);
			const waitForScreen = (pred: (s: string) => boolean) => waitFor(() => { const s = renderPlain(mountedView!, 120); return pred(s) ? s : undefined; });

			submitBash(mountedView!, "!pi install npm:context-mode");
			await waitForScreen((s) => s.includes("running bash") && s.includes("Installing npm:context-mode..."));
			submitBash(mountedView!, "!echo second");
			await waitForScreen((s) => s.includes("already running"));
			assert.equal(submitCount, 1);

			activeMockBashComp.appendOutput("added 1 package in 587ms");
			activeMockBashComp.appendOutput("Installed npm:context-mode");
			activeMockBashComp.setComplete(0, false);
			branchEntries.push(bashEntry("e-bash-1", "pi install npm:context-mode", "Installing npm:context-mode...\nadded 1 package in 587ms\nInstalled npm:context-mode\n", 0, false));
			resolvePendingSubmit?.();
			const doneScreen = await waitForScreen((s) => s.includes("Ran command (exit 0"));
			assert.ok(doneScreen.includes("Installed npm:context-mode") && !doneScreen.includes("running bash"));

			submitBash(mountedView!, "!sleep 30");
			await waitFor(() => activeMockBashComp?.command === "sleep 30");
			mountedView!.handleInput("\x03");
			await waitFor(() => escapeCount === 1 && renderPlain(mountedView!, 120).includes("Command cancelled"));
			for (const fn of handlers.get("session_shutdown") ?? []) await fn({ type: "session_shutdown" }, mockCtx);
		}),
	);
});
