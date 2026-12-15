import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { CheckpointStore, resolveCheckpointForkEntryId } from "../extensions/lazypi/checkpoints.ts";
import { buildContextTreemapSnapshot } from "../extensions/lazypi/context-treemap.ts";
import { ExtensionsManager } from "../extensions/lazypi/extensions-manager.ts";
import { FuzzyCommandEngine } from "../extensions/lazypi/fuzzy-commands.ts";
import lazypi from "../extensions/lazypi/index.ts";
import { DEFAULT_LAZYPI_CONFIG } from "../extensions/lazypi/persistence.ts";
import { PromptInput, formatStreamingBadge } from "../extensions/lazypi/prompt-input.ts";
import { LazyPiWorkspaceView } from "../extensions/lazypi/workspace-view.ts";

function stripAnsi(s: string): string {
	return s.replace(/\x1b\[[0-9;?]*[a-zA-Z]/g, "").replace(/\x1b_pi:c\x07/g, "");
}

test("CheckpointStore replays bashExecution entries, keeps fork entry IDs aligned, and preserves live LLM turn", () => {
	const store = new CheckpointStore();
	const now = Date.now();
	const entries = [
		{
			type: "message",
			id: "e-u1",
			timestamp: now - 60_000,
			message: { role: "user", content: "initial task" },
		},
		{
			type: "message",
			id: "e-a1",
			timestamp: now - 55_000,
			message: { role: "assistant", content: [{ type: "text", text: "Done." }] },
		},
		{
			type: "message",
			id: "e-b1",
			timestamp: now - 40_000,
			message: {
				role: "bashExecution",
				command: "pi install npm:context-mode",
				output: "Installing npm:context-mode...\n\nadded 1 package in 587ms\nInstalled npm:context-mode\n",
				exitCode: 0,
				cancelled: false,
				truncated: false,
				excludeFromContext: false,
				timestamp: now - 40_000,
			},
		},
		{
			type: "message",
			id: "e-b2",
			timestamp: now - 30_000,
			message: {
				role: "bashExecution",
				command: "false",
				output: "",
				exitCode: 1,
				cancelled: false,
				truncated: false,
				excludeFromContext: true,
				timestamp: now - 30_000,
			},
		},
		{
			type: "message",
			id: "e-u2",
			timestamp: now - 10_000,
			message: { role: "user", content: "follow up" },
		},
	];

	store.loadFromSessionEntries(entries);
	const all = store.getAll();
	assert.equal(all.length, 4);
	assert.equal(all[1]!.id, "c02");
	assert.equal(all[1]!.userPrompt, "!pi install npm:context-mode");
	assert.equal(all[1]!.userBash?.status, "ok");
	assert.equal(all[1]!.userBash?.exitCode, 0);
	assert.equal(all[1]!.userBash?.excludeFromContext, false);
	assert.equal(all[1]!.tools[0]?.name, "!bash");
	assert.equal(all[1]!.tools[0]?.status, "ok");

	assert.equal(all[2]!.id, "c03");
	assert.equal(all[2]!.userPrompt, "!!false");
	assert.equal(all[2]!.userBash?.status, "error");
	assert.equal(all[2]!.userBash?.exitCode, 1);
	assert.equal(all[2]!.userBash?.excludeFromContext, true);
	assert.equal(all[2]!.tools[0]?.name, "!!bash");

	assert.equal(resolveCheckpointForkEntryId(entries, 1), "e-a1");
	assert.equal(resolveCheckpointForkEntryId(entries, 2), "e-b1");
	assert.equal(resolveCheckpointForkEntryId(entries, 3), "e-b2");
	assert.equal(resolveCheckpointForkEntryId(entries, 4), "e-u2");

	// Running a live !cmd while an LLM turn is streaming must NOT clobber the active LLM turn
	const llmTurn = store.onUserPrompt("stream while bash runs");
	const bashCkpt = store.onUserBashStart("echo live", false);
	assert.equal(bashCkpt.streaming, true);
	assert.equal(bashCkpt.livePhase, "bash");
	store.onAssistantUpdate([{ type: "text", text: "still streaming LLM" }]);
	assert.equal(llmTurn.assistantText, "still streaming LLM");
	assert.equal(bashCkpt.assistantText, "");

	store.onUserBashUpdate("line 1\n");
	assert.equal(bashCkpt.userBash?.output, "line 1\n");
	store.onUserBashEnd({ output: "line 1\nline 2\n", exitCode: 0 });
	assert.equal(bashCkpt.streaming, false);
	assert.equal(bashCkpt.userBash?.status, "ok");
	assert.equal(bashCkpt.userBash?.output, "line 1\nline 2\n");
	assert.equal(store.getActiveUserBash(), undefined);
});

test("PromptInput and WorkspaceView render running, succeeded, silent, failed, and cancelled !bash states cleanly", () => {
	const fuzzy = new FuzzyCommandEngine({
		getCommands: () => [],
		getModels: () => [],
		getCheckpoints: () => [],
	});
	const prompt = new PromptInput(fuzzy);
	prompt.setText("!pi install npm:context-mode");
	const bashDraftBox = stripAnsi(
		prompt.renderPromptBox({ width: 70, focused: true, streaming: false }).join("\n"),
	);
	assert.ok(bashDraftBox.includes("! bash"), "typing ! should show ! bash mode badge");

	prompt.setText("!!ls -la");
	const exclDraftBox = stripAnsi(
		prompt.renderPromptBox({ width: 70, focused: true, streaming: false }).join("\n"),
	);
	assert.ok(
		exclDraftBox.includes("! bash (no context)"),
		"typing !! should show no-context bash badge",
	);

	assert.ok(
		stripAnsi(formatStreamingBadge("bash", 0)).includes("running bash"),
		"bash streaming badge should say running bash",
	);

	const store = new CheckpointStore();
	const bashCkpt = store.onUserBashStart("pi install npm:context-mode", false);
	store.onUserBashUpdate("Installing npm:context-mode...");

	const tui = { terminal: { columns: 120, rows: 34 }, requestRender() {} } as any;
	const ext = new ExtensionsManager({ getCommands: () => [] } as any, structuredClone(DEFAULT_LAZYPI_CONFIG), () => {});
	let bashRunning = true;
	const view = new LazyPiWorkspaceView({
		tui,
		theme: {} as any,
		checkpoints: store,
		extensions: ext,
		fuzzy,
		zenMode: false,
		extensionsCollapsed: true,
		extensionsTab: "skills",
		selectedCheckpointId: bashCkpt.id,
		callbacks: {
			onSubmitPrompt() {},
			onToggleZen() {},
			onDisableLazyPi() {},
			onToggleExtCollapse() {},
			onChangeExtTab() {},
			onSelectCheckpoint() {},
			onChangeOutputTab() {},
			onPinCheckpoint() {},
			onRefreshAll() {},
			onReloadSession() {},
			onAbortStreaming() {},
			getSessionMeta: () => ({
				cwdLabel: "~/repo",
				modelLabel: "gemini-4-neon",
				thinkingLevel: "high",
				contextLabel: "ctx 12%",
				costLabel: "$0.01",
				streaming: bashRunning,
				agentStreaming: false,
				bashRunning,
				git: { branch: "main", ahead: 0, behind: 0, dirtyCount: 0, diffs: [] },
			}),
		},
	});

	try {
		// 1. Running view
		const rawRunning = view.render(120).join("\n");
		assert.equal(/\x1b\[48;2;/.test(rawRunning), false, "must never emit forced RGB backgrounds");
		const runningText = stripAnsi(rawRunning);
		assert.ok(runningText.includes("running bash"), "prompt box must show running bash indicator");
		assert.ok(
			runningText.includes("Running !pi install npm:context-mode"),
			"transcript must show running command indicator",
		);
		assert.ok(
			runningText.includes("Installing npm:context-mode..."),
			"transcript must show live streaming bash output",
		);

		// 2. Completed successfully
		bashRunning = false;
		store.onUserBashEnd({
			output: "Installing npm:context-mode...\n\nadded 1 package in 587ms\nInstalled npm:context-mode\n",
			exitCode: 0,
		});
		view.onCheckpointsChanged();
		const doneText = stripAnsi(view.render(120).join("\n"));
		assert.ok(doneText.includes("Ran command (exit 0"), "transcript must indicate command succeeded");
		assert.ok(doneText.includes("Installed npm:context-mode"), "transcript must display command output");

		// 3. Silent command (exit 0, no output)
		const silent = store.onUserBashStart("true", false);
		store.onUserBashEnd({ output: "", exitCode: 0 });
		view.onNewTurnStarted();
		assert.equal(silent.userBash?.status, "ok");
		const silentText = stripAnsi(view.render(120).join("\n"));
		assert.ok(silentText.includes("Ran command (exit 0"), "silent command must still show ran status");
		assert.ok(silentText.includes("(no output)"), "silent command must show (no output)");

		// 4. Failed command (exit 1)
		store.onUserBashStart("false", true);
		store.onUserBashEnd({ output: "boom", exitCode: 1 });
		view.onNewTurnStarted();
		const failText = stripAnsi(view.render(120).join("\n"));
		assert.ok(failText.includes("Command failed (exit 1"), "failed command must show exit code");
		assert.ok(failText.includes("not sent to model"), "!! command must show excluded notice");
	} finally {
		view.dispose();
	}
});

test("context-treemap counts normal !bash tokens and excludes !!bash from context", () => {
	const branch = [
		{
			type: "message",
			id: "e1",
			message: {
				role: "bashExecution",
				command: "pi install npm:context-mode",
				output: "Installed npm:context-mode\n".repeat(10),
				exitCode: 0,
				excludeFromContext: false,
			},
		},
		{
			type: "message",
			id: "e2",
			message: {
				role: "bashExecution",
				command: "secret-dump",
				output: "X".repeat(2000),
				exitCode: 0,
				excludeFromContext: true,
			},
		},
	];
	const snap = buildContextTreemapSnapshot({
		branchEntries: branch,
		checkpoints: [],
		systemPrompt: "",
		allTools: [],
		activeToolNames: [],
		managedSkills: [],
		managedMcpServers: [],
	});
	const userCat = snap.categories.find((c) => c.id === "user");
	assert.ok(userCat && userCat.tokens > 0, "included !bash command should count toward user context");
	assert.equal(
		userCat.children.some((ch) => ch.label.includes("secret-dump")),
		false,
		"excluded !!bash command must not be counted in model context",
	);
});

test("lazypi extension tracks !bash end-to-end: live component streaming, completion toast, Ctrl+C cancel, and non-blocking user_bash observer", async () => {
	const tempAgentDir = mkdtempSync(join(tmpdir(), "lazypi-bash-"));
	const prevAgentDir = process.env.PI_CODING_AGENT_DIR;
	process.env.PI_CODING_AGENT_DIR = tempAgentDir;

	try {
		const handlers = new Map<string, Array<(...args: any[]) => any>>();
		const mockPi: any = {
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

		const branchEntries: Array<Record<string, unknown>> = [];
		const chatContainer: { children: any[] } = { children: [] };
		let mountedView: LazyPiWorkspaceView | undefined;
		let capturedEditor: any;
		let escapeCount = 0;
		let submitCount = 0;

		let resolvePendingSubmit: (() => void) | undefined;
		let activeMockBashComp: any;

		const fakeTui: any = {
			terminal: { columns: 120, rows: 32 },
			children: [chatContainer],
			requestRender() {},
		};

		const mockCtx: any = {
			hasUI: true,
			mode: "tui",
			cwd: process.cwd(),
			model: { provider: "antigravity", id: "gemini-4-neon" },
			modelRegistry: { getAvailable: () => [], getAll: () => [] },
			getContextUsage: () => ({ percent: 10 }),
			getSystemPrompt: () => "",
			abort() {},
			shutdown() {},
			sessionManager: {
				getBranch: () => branchEntries,
				getSessionDir: () => tempAgentDir,
				getSessionId: () => "s-bash",
			},
			ui: {
				setStatus() {},
				notify() {},
				onTerminalInput: () => () => {},
				addAutocompleteProvider() {},
				getEditorComponent: () => undefined,
				setEditorComponent(factory: any) {
					const ed = factory(fakeTui, {}, {});
					ed.onEscape = () => {
						escapeCount++;
						if (activeMockBashComp) {
							activeMockBashComp.status = "cancelled";
							activeMockBashComp.setComplete(undefined, true);
							branchEntries.push({
								type: "message",
								id: "e-cancel",
								message: {
									role: "bashExecution",
									command: activeMockBashComp.command,
									output: activeMockBashComp.outputLines.join("\n"),
									exitCode: undefined,
									cancelled: true,
									truncated: false,
									excludeFromContext: false,
								},
							});
						}
						resolvePendingSubmit?.();
					};
					ed.onSubmit = async (text: string) => {
						submitCount++;
						const isExcluded = text.startsWith("!!");
						const command = (isExcluded ? text.slice(2) : text.slice(1)).trim();
						// Emit user_bash just like Pi InteractiveMode does; LazyPi must return undefined!
						for (const fn of handlers.get("user_bash") ?? []) {
							const res = await fn(
								{ type: "user_bash", command, excludeFromContext: isExcluded, cwd: mockCtx.cwd },
								mockCtx,
							);
							assert.equal(res, undefined, "LazyPi user_bash handler must return undefined to not shadow SSH/custom handlers");
						}
						const comp = {
							command,
							outputLines: ["Installing npm:context-mode..."],
							status: "running",
							exitCode: undefined as number | undefined,
							appendOutput(chunk: string) {
								this.outputLines.push(chunk);
							},
							setComplete(code?: number, cancelled?: boolean) {
								this.exitCode = code;
								this.status = cancelled ? "cancelled" : code && code !== 0 ? "error" : "complete";
							},
						};
						activeMockBashComp = comp;
						chatContainer.children.push(comp);
						await new Promise<void>((resolve) => {
							resolvePendingSubmit = resolve;
						});
					};
					capturedEditor = ed;
				},
				custom(factory: any, opts: any) {
					mountedView = factory(fakeTui, {}, {}, () => {});
					opts?.onHandle?.({
						setHidden() {},
						isHidden: () => false,
						focus() {},
						unfocus() {},
						hide() {},
					});
					return new Promise(() => {});
				},
			},
		};

		for (const fn of handlers.get("session_start") ?? []) {
			await fn({ type: "session_start" }, mockCtx);
		}
		await new Promise((r) => setTimeout(r, 20));
		assert.ok(mountedView, "view should mount");
		assert.ok(capturedEditor, "editor should be captured");

		// Focus prompt, type !pi install npm:context-mode and submit
		mountedView.handleInput("i");
		mountedView.prompt.setText("!pi install npm:context-mode");
		mountedView.handleInput("\r");

		// Wait for poller to observe streaming output from Pi's BashExecutionComponent
		await new Promise((r) => setTimeout(r, 90));
		const midScreen = stripAnsi(mountedView.render(120).join("\n"));
		assert.ok(midScreen.includes("running bash"), "should show running bash while command executes");
		assert.ok(
			midScreen.includes("Installing npm:context-mode..."),
			"should stream live output from BashExecutionComponent",
		);

		// Submitting a second !cmd while running should warn and NOT call onSubmit again
		mountedView.handleInput("i");
		mountedView.prompt.setText("!echo second");
		mountedView.handleInput("\r");
		await new Promise((r) => setTimeout(r, 10));
		assert.equal(submitCount, 1, "must not launch concurrent !bash command");
		assert.ok(
			stripAnsi(mountedView.render(120).join("\n")).includes("already running"),
			"should toast when a bash command is already running",
		);

		// Complete first command cleanly
		activeMockBashComp.appendOutput("added 1 package in 587ms");
		activeMockBashComp.appendOutput("Installed npm:context-mode");
		activeMockBashComp.setComplete(0, false);
		branchEntries.push({
			type: "message",
			id: "e-bash-1",
			message: {
				role: "bashExecution",
				command: "pi install npm:context-mode",
				output: "Installing npm:context-mode...\nadded 1 package in 587ms\nInstalled npm:context-mode\n",
				exitCode: 0,
				cancelled: false,
				truncated: false,
				excludeFromContext: false,
			},
		});
		resolvePendingSubmit?.();
		await new Promise((r) => setTimeout(r, 30));

		const doneScreen = stripAnsi(mountedView.render(120).join("\n"));
		assert.ok(doneScreen.includes("Ran command (exit 0"), "should show exit 0 completion status");
		assert.ok(doneScreen.includes("Installed npm:context-mode"), "should show final output");
		assert.equal(doneScreen.includes("running bash"), false, "running indicator must clear on finish");

		// Start a second command and cancel it via Ctrl+C
		mountedView.handleInput("i");
		mountedView.prompt.setText("!sleep 30");
		mountedView.handleInput("\r");
		await new Promise((r) => setTimeout(r, 30));
		mountedView.handleInput("\x03"); // Ctrl+C
		await new Promise((r) => setTimeout(r, 30));

		assert.equal(escapeCount, 1, "Ctrl+C while bash is running must invoke capturedEditor.onEscape");
		const cancelScreen = stripAnsi(mountedView.render(120).join("\n"));
		assert.ok(cancelScreen.includes("Command cancelled"), "should render cancelled bash status");

		for (const fn of handlers.get("session_shutdown") ?? []) {
			await fn({ type: "session_shutdown" }, mockCtx);
		}
	} finally {
		if (prevAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = prevAgentDir;
		rmSync(tempAgentDir, { recursive: true, force: true });
	}
});
