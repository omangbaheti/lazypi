import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import lazypi from "../extensions/lazypi/index.ts";

test("lazypi registers checkpoint tool, /lazypi command, ctrl+\\ shortcut, live skill filter, and session reload", async () => {
	const tempAgentDir = mkdtempSync(join(tmpdir(), "lazypi-agent-"));
	const prevAgentDir = process.env.PI_CODING_AGENT_DIR;
	process.env.PI_CODING_AGENT_DIR = tempAgentDir;

	try {
		const handlers = new Map<string, Array<(...args: any[]) => any>>();
		const tools = new Map<string, any>();
		const commands = new Map<string, any>();
		const shortcuts = new Map<string, any>();
		const appendedEntries: Array<{ type: string; data: unknown }> = [];
		let activeTools = ["read", "bash", "edit", "write", "checkpoint"];

		const mockPi: any = {
			on(event: string, fn: (...args: any[]) => any) {
				const list = handlers.get(event) ?? [];
				list.push(fn);
				handlers.set(event, list);
				return () => {};
			},
			registerTool(def: any) {
				tools.set(def.name, def);
			},
			registerCommand(name: string, opts: any) {
				commands.set(name, opts);
			},
			registerShortcut(key: string, opts: any) {
				shortcuts.set(key, opts);
			},
			appendEntry(customType: string, data: unknown) {
				appendedEntries.push({ type: customType, data });
			},
			getCommands() {
				return [
					{ name: "lazypi", description: "Open LazyPi", source: "extension" },
					{ name: "skill:diagnosing-bugs", description: "Debug loop", source: "skill" },
				];
			},
			getAllTools() {
				return [];
			},
			getActiveTools() {
				return activeTools;
			},
			setActiveTools(next: string[]) {
				activeTools = next;
			},
			getThinkingLevel() {
				return "high";
			},
			setThinkingLevel() {},
			setModel: async () => true,
			sendUserMessage() {},
		};

		lazypi(mockPi);

		assert.ok(tools.has("checkpoint"), "checkpoint tool must be registered");
		assert.ok(commands.has("lazypi"), "/lazypi command must be registered");
		assert.ok(shortcuts.has("ctrl+\\"), "ctrl+\\ Zen shortcut must be registered");
		assert.ok(shortcuts.has("alt+l"), "alt+l LazyPi toggle shortcut must be registered");

		let autocompleteWrapper: any;
		let overlayHiddenStates: boolean[] = [];
		let overlayMounted = false;
		let mountedView: any;

		const mockCtx: any = {
			hasUI: true,
			mode: "tui",
			cwd: process.cwd(),
			model: { provider: "antigravity", id: "gemini-4-neon", name: "Gemini 4 Neon" },
			getContextUsage: () => ({ tokens: 20000, contextWindow: 200000, percent: 10 }),
			modelRegistry: {
				getAvailable: () => [
					{ provider: "antigravity", id: "gemini-4-neon", name: "Gemini 4 Neon" },
				],
				getAll: () => [
					{ provider: "antigravity", id: "gemini-4-neon", name: "Gemini 4 Neon" },
				],
			},
			sessionManager: {
				getBranch: () => [
					{
						id: "entry-u1",
						type: "message",
						timestamp: Date.now() - 10_000,
						message: { role: "user", content: "Restored session prompt" },
					},
					{
						type: "message",
						id: "entry-a1",
						timestamp: Date.now() - 8_000,
						message: {
							role: "assistant",
							content: [{ type: "text", text: "Restored assistant output" }],
						},
					},
				],
			},
			ui: {
				setStatus() {},
				addAutocompleteProvider(factory: any) {
					autocompleteWrapper = factory({
						getSuggestions: async () => null,
						applyCompletion: (l: string[], cl: number, cc: number) => ({
							lines: l,
							cursorLine: cl,
							cursorCol: cc,
						}),
					});
				},
				getEditorComponent: () => undefined,
				setEditorComponent: () => {},
				custom(factory: any, opts: any) {
					overlayMounted = true;
					const fakeTui = { terminal: { columns: 120, rows: 32 }, requestRender() {} };
					mountedView = factory(fakeTui, {}, {}, () => {});
					const handle = {
						setHidden(h: boolean) {
							overlayHiddenStates.push(h);
						},
						isHidden: () => overlayHiddenStates.at(-1) ?? false,
						focus() {},
						unfocus() {},
						hide() {},
					};
					opts?.onHandle?.(handle);
					return new Promise(() => {});
				},
			},
		};

		// Trigger session_start and allow deferred post-startup mount tick to settle
		for (const fn of handlers.get("session_start") ?? []) {
			await fn({ type: "session_start" }, mockCtx);
		}
		await new Promise((r) => setTimeout(r, 20));
		assert.equal(overlayMounted, true, "LazyPi overlay should mount after session_start");
		assert.ok(autocompleteWrapper, "fuzzy autocomplete provider should be installed");

		// Verify /neo resolves to /model gemini-4-neon in wrapped Pi editor autocomplete
		const ac = new AbortController();
		const sugg = await autocompleteWrapper.getSuggestions(["/neo"], 0, 4, {
			signal: ac.signal,
		});
		assert.equal(sugg?.items[0]?.value, "/model gemini-4-neon");

		// Execute the LLM checkpoint tool
		const ckptTool = tools.get("checkpoint");
		const toolRes = await ckptTool.execute(
			"tc-99",
			{ title: "Complete LazyPi plugin", summary: "All tests pass", pin: true },
			new AbortController().signal,
			() => {},
			mockCtx,
		);
		assert.match(toolRes.content[0].text, /Checkpoint c02 recorded: Complete LazyPi plugin/);
		assert.ok(appendedEntries.some((e) => e.type === "lazypi:checkpoint"));

		// Toggle Zen Mode via ctrl+\ shortcut -> stays inside LazyPi (does NOT hide overlay!), collapses sidebar!
		await shortcuts.get("ctrl+\\").handler(mockCtx);
		assert.equal(overlayHiddenStates.at(-1), false, "Zen mode must NOT disable/hide LazyPi");
		assert.equal(mountedView.isZenMode(), true, "Zen mode should be active inside LazyPi");

		// Toggle Zen Mode off again -> expands sidebar panels 1, 2, 3
		await shortcuts.get("ctrl+\\").handler(mockCtx);
		assert.equal(overlayHiddenStates.at(-1), false);
		assert.equal(mountedView.isZenMode(), false);

		// /lazypi raw switches output tab to Raw
		await commands.get("lazypi").handler("raw", mockCtx);
		assert.equal(mountedView.getOutputTab(), "raw");

		// /lazypi off hides LazyPi overlay and persists autoOpen: false
		await commands.get("lazypi").handler("off", mockCtx);
		assert.equal(overlayHiddenStates.at(-1), true, "/lazypi off must hide LazyPi overlay");
		const disabledCfg = JSON.parse(readFileSync(join(tempAgentDir, "lazypi.json"), "utf8"));
		assert.equal(disabledCfg.autoOpen, false);

		// alt+l re-enables LazyPi overlay and persists autoOpen: true
		await shortcuts.get("alt+l").handler(mockCtx);
		assert.equal(overlayHiddenStates.at(-1), false, "alt+l must re-show LazyPi overlay");
		const enabledCfg = JSON.parse(readFileSync(join(tempAgentDir, "lazypi.json"), "utf8"));
		assert.equal(enabledCfg.autoOpen, true);

		// /lazypi fork c01 my-fork invokes Pi's ctx.fork(entryId, { position: "at", withSession }) and sets session name
		const forkCalls: Array<{ entryId: string; options: any }> = [];
		const appendedNames: string[] = [];
		const notifications: string[] = [];
		const mockCmdCtx: any = {
			...mockCtx,
			async fork(entryId: string, options: any) {
				forkCalls.push({ entryId, options });
				await options?.withSession?.({
					sessionManager: {
						appendSessionInfo(name: string) {
							appendedNames.push(name);
							return "si-1";
						},
					},
					ui: {
						notify(msg: string) {
							notifications.push(msg);
						},
					},
				});
				return { cancelled: false };
			},
		};
		await commands.get("lazypi").handler("fork c01 experiment-alpha", mockCmdCtx);
		assert.equal(forkCalls.length, 1);
		assert.equal(forkCalls[0]!.entryId, "entry-a1");
		assert.equal(forkCalls[0]!.options.position, "at");
		assert.deepEqual(appendedNames, ["experiment-alpha"]);
		assert.ok(notifications.some((n) => n.includes("experiment-alpha")));

		// /lazypi forks switches [2] to Forks sub-tab
		await commands.get("lazypi").handler("forks", mockCmdCtx);
		assert.equal(mountedView.getCheckpointFilter(), "forks");
	} finally {
		if (prevAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = prevAgentDir;
		rmSync(tempAgentDir, { recursive: true, force: true });
	}
});
