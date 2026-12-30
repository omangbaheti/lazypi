import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import lazypi from "../extensions/lazypi/index.ts";
import { waitFor, withAgentDir, withTempDir } from "./test-helpers.ts";

test("lazypi registers checkpoint tool, /lazypi command, ctrl+\\ shortcut, live skill filter, and session reload", async () => {
	await withTempDir("lazypi-agent-", (tempAgentDir) =>
		withAgentDir(tempAgentDir, async () => {
			const handlers = new Map<string, Array<(...args: any[]) => any>>();
			const tools = new Map<string, any>();
			const commands = new Map<string, any>();
			const shortcuts = new Map<string, any>();
			const appendedEntries: Array<{ type: string; data: unknown }> = [];
			const models = [{ provider: "antigravity", id: "gemini-4-neon", name: "Gemini 4 Neon" }];
			let activeTools = ["read", "bash", "edit", "write", "checkpoint"];

			lazypi({
				on: (e: string, fn: (...a: any[]) => any) => { handlers.set(e, [...(handlers.get(e) ?? []), fn]); return () => {}; },
				registerTool: (d: any) => tools.set(d.name, d),
				registerCommand: (n: string, o: any) => commands.set(n, o),
				registerShortcut: (k: string, o: any) => shortcuts.set(k, o),
				appendEntry: (type: string, data: unknown) => appendedEntries.push({ type, data }),
				getCommands: () => [
					{ name: "lazypi", description: "Open LazyPi", source: "extension" },
					{ name: "skill:diagnosing-bugs", description: "Debug loop", source: "skill" },
				],
				getAllTools: () => [], getActiveTools: () => activeTools,
				setActiveTools: (next: string[]) => { activeTools = next; },
				getThinkingLevel: () => "high", setThinkingLevel() {},
				setModel: async () => true, sendUserMessage() {},
			} as any);

			for (const [map, key] of [[tools, "checkpoint"], [commands, "lazypi"], [shortcuts, "ctrl+\\"], [shortcuts, "alt+l"]] as const) {
				assert.ok(map.has(key), `${key} must be registered`);
			}

			let autocompleteWrapper: any;
			const overlayHiddenStates: boolean[] = [];
			let overlayMounted = false;
			let mountedView: any;
			const mockCtx: any = {
				hasUI: true, mode: "tui", cwd: process.cwd(), model: models[0],
				getContextUsage: () => ({ tokens: 20000, contextWindow: 200000, percent: 10 }),
				modelRegistry: { getAvailable: () => models, getAll: () => models },
				sessionManager: {
					getBranch: () => [
						{ id: "entry-u1", type: "message", timestamp: Date.now() - 10_000, message: { role: "user", content: "Restored session prompt" } },
						{ id: "entry-a1", type: "message", timestamp: Date.now() - 8_000, message: { role: "assistant", content: [{ type: "text", text: "Restored assistant output" }] } },
					],
				},
				ui: {
					setStatus() {}, getEditorComponent: () => undefined, setEditorComponent() {},
					addAutocompleteProvider(factory: any) {
						autocompleteWrapper = factory({ getSuggestions: async () => null, applyCompletion: (lines: string[], cursorLine: number, cursorCol: number) => ({ lines, cursorLine, cursorCol }) });
					},
					custom(factory: any, opts: any) {
						overlayMounted = true;
						mountedView = factory({ terminal: { columns: 120, rows: 32 }, requestRender() {} }, {}, {}, () => {});
						opts?.onHandle?.({ setHidden: (h: boolean) => overlayHiddenStates.push(h), isHidden: () => overlayHiddenStates.at(-1) ?? false, focus() {}, unfocus() {}, hide() {} });
						return new Promise(() => {});
					},
				},
			};

			for (const fn of handlers.get("session_start") ?? []) await fn({ type: "session_start" }, mockCtx);
			await waitFor(() => overlayMounted && autocompleteWrapper);
			assert.equal((await autocompleteWrapper.getSuggestions(["/neo"], 0, 4, { signal: new AbortController().signal }))?.items[0]?.value, "/model gemini-4-neon");

			const toolRes = await tools.get("checkpoint").execute("tc-99", { title: "Complete LazyPi plugin", summary: "All tests pass", pin: true }, new AbortController().signal, () => {}, mockCtx);
			assert.match(toolRes.content[0].text, /Checkpoint c02 recorded: Complete LazyPi plugin/);
			assert.ok(appendedEntries.some((e) => e.type === "lazypi:checkpoint"));

			const readAutoOpen = () => JSON.parse(readFileSync(join(tempAgentDir, "lazypi.json"), "utf8")).autoOpen;
			await shortcuts.get("ctrl+\\").handler(mockCtx);
			assert.deepEqual([overlayHiddenStates.at(-1), mountedView.isZenMode()], [false, true]);
			await shortcuts.get("ctrl+\\").handler(mockCtx);
			assert.deepEqual([overlayHiddenStates.at(-1), mountedView.isZenMode()], [false, false]);
			await commands.get("lazypi").handler("raw", mockCtx);
			assert.equal(mountedView.getOutputTab(), "raw");
			await commands.get("lazypi").handler("off", mockCtx);
			assert.deepEqual([overlayHiddenStates.at(-1), readAutoOpen()], [true, false]);
			await shortcuts.get("alt+l").handler(mockCtx);
			assert.deepEqual([overlayHiddenStates.at(-1), readAutoOpen()], [false, true]);

			const forkCalls: Array<{ entryId: string; options: any }> = [];
			const appendedNames: string[] = [];
			const notifications: string[] = [];
			const mockCmdCtx: any = {
				...mockCtx,
				async fork(entryId: string, options: any) {
					forkCalls.push({ entryId, options });
					await options?.withSession?.({
						sessionManager: { appendSessionInfo: (name: string) => { appendedNames.push(name); return "si-1"; } },
						ui: { notify: (msg: string) => notifications.push(msg) },
					});
					return { cancelled: false };
				},
			};
			await commands.get("lazypi").handler("fork c01 experiment-alpha", mockCmdCtx);
			assert.deepEqual([forkCalls.length, forkCalls[0]!.entryId, forkCalls[0]!.options.position, appendedNames], [1, "entry-a1", "at", ["experiment-alpha"]]);
			assert.ok(notifications.some((n) => n.includes("experiment-alpha")));
			await commands.get("lazypi").handler("forks", mockCmdCtx);
			assert.equal(mountedView.getCheckpointFilter(), "forks");
		}),
	);
});
