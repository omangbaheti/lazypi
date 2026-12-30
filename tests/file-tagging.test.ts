import assert from "node:assert/strict"; import { mkdirSync, writeFileSync } from "node:fs"; import { join } from "node:path"; import test from "node:test"; import { CheckpointStore } from "../extensions/lazypi/checkpoints.ts";
import { ExtensionsManager } from "../extensions/lazypi/extensions-manager.ts"; import { extractAtTokenBeforeCursor } from "../extensions/lazypi/file-search.ts"; import { FuzzyCommandEngine } from "../extensions/lazypi/fuzzy-commands.ts";
import { PromptInput } from "../extensions/lazypi/prompt-input.ts"; import { LazyPiWorkspaceView } from "../extensions/lazypi/workspace-view.ts"; import { noopCallbacks, stripAnsi, withTempDir } from "./test-helpers.ts";

function makeTempWorkspace(dir: string): string {
	mkdirSync(join(dir, "extensions", "lazypi"), { recursive: true }); mkdirSync(join(dir, "docs", "guides"), { recursive: true }); mkdirSync(join(dir, "my folder"), { recursive: true }); writeFileSync(join(dir, "README.md"), "# readme\n"); writeFileSync(join(dir, "package.json"), "{}\n");
	writeFileSync(join(dir, "extensions", "lazypi", "workspace-view.ts"), "export {};\n"); writeFileSync(join(dir, "extensions", "lazypi", "prompt-input.ts"), "export {};\n"); writeFileSync(join(dir, "docs", "guides", "getting-started.md"), "# guide\n");
	writeFileSync(join(dir, "my folder", "hello world.ts"), "export const x = 1;\n"); return dir;
}

function makeEngine(cwd: string) {
	return new FuzzyCommandEngine({
		getCommands: () => [],
		getModels: () => [],
		getCwd: () => cwd,
		getCheckpoints: () => [
			{ id: "c01", index: 1, title: "Initial layout", explicitTitle: true, pinned: false, streaming: false, createdAt: Date.now(), userPrompt: "init", assistantText: "done", thinkingText: "", tools: [], diffs: [] },
		],
	} as any);
}

test("extractAtTokenBeforeCursor parses unquoted and quoted @ tokens without triggering on emails", () => {
	assert.deepEqual(extractAtTokenBeforeCursor("@"), { token: "@", query: "", isQuoted: false }); assert.deepEqual(extractAtTokenBeforeCursor("fix @ext/work"), { token: "@ext/work", query: "ext/work", isQuoted: false });
	assert.deepEqual(extractAtTokenBeforeCursor('open @"my folder/hel'), { token: '@"my folder/hel', query: "my folder/hel", isQuoted: true }); assert.equal(extractAtTokenBeforeCursor("email user@example.com"), null); assert.equal(extractAtTokenBeforeCursor("explain @README.md "), null);
});

test("@ fuzzy search lists top-level dirs first, filters as directory name is typed, and supports multi-segment fuzzy paths", async () => {
	await withTempDir("lazypi-filetag-", (dir) => {
		const engine = makeEngine(makeTempWorkspace(dir)); const root = engine.searchAtReferences("@", 10); assert.ok(root.length >= 4); assert.equal(root[0]!.kind, "dir"); assert.ok(root.some((r) => r.label === "@extensions/" && r.kind === "dir"));
		assert.ok(root.some((r) => r.label === "@README.md" && r.kind === "file")); const extHits = engine.searchAtReferences("@ext", 10); assert.equal(extHits[0]!.label, "@extensions/"); assert.equal(extHits[0]!.kind, "dir"); const insideExt = engine.searchAtReferences("@extensions/", 10);
		assert.equal(insideExt[0]!.label, "@extensions/lazypi/"); assert.equal(insideExt[0]!.kind, "dir"); assert.equal(engine.searchAtReferences("@extensions/laz", 10)[0]!.label, "@extensions/lazypi/"); const multiSeg = engine.searchAtReferences("@ext/ws", 10);
		assert.ok(multiSeg.some((r) => r.value === "@extensions/lazypi/workspace-view.ts"), `expected workspace-view.ts in ${multiSeg.map((r) => r.value).join(", ")}`);
		const ckpt = engine.searchAtReferences("@c01", 10); assert.equal(ckpt[0]!.kind, "checkpoint"); assert.equal(ckpt[0]!.value, "@c01");
	});
});

test("PromptInput Tab/Enter drills into directories without trailing space, tags files without premature submit, and quotes spaces", async () => {
	await withTempDir("lazypi-filetag-", (dir) => {
		const prompt = new PromptInput(makeEngine(makeTempWorkspace(dir))); prompt.setText("explain @ext"); assert.ok(prompt.hasSuggestions()); assert.equal(prompt.getSuggestions()[0]!.label, "@extensions/"); assert.equal(prompt.handleInput("\t").action, "handled");
		assert.equal(prompt.getText(), "explain @extensions/"); assert.ok(prompt.hasSuggestions(), "directory accept should immediately list children"); assert.equal(prompt.getSuggestions()[0]!.label, "@extensions/lazypi/"); assert.equal(prompt.handleInput("\r").action, "handled");
		assert.equal(prompt.getText(), "explain @extensions/lazypi/"); assert.ok(prompt.getSuggestions().some((s) => s.value === "@extensions/lazypi/workspace-view.ts")); for (const ch of "work") prompt.handleInput(ch); assert.equal(prompt.handleInput("\r").action, "handled");
		assert.equal(prompt.getText(), "explain @extensions/lazypi/workspace-view.ts "); assert.equal(prompt.hasSuggestions(), false); const submitRes = prompt.handleInput("\r"); assert.equal(submitRes.action, "submit");
		if (submitRes.action === "submit") assert.equal(submitRes.event.text, "explain @extensions/lazypi/workspace-view.ts"); prompt.setText("read @my"); assert.ok(prompt.getSuggestions().some((s) => s.label === "@my folder/"));
		prompt.acceptSuggestion(prompt.getSuggestions().findIndex((s) => s.label === "@my folder/")); assert.equal(prompt.getText(), 'read @"my folder/'); assert.ok(prompt.getSuggestions().some((s) => s.label === "@my folder/hello world.ts")); prompt.acceptSuggestion(0); assert.equal(prompt.getText(), 'read @"my folder/hello world.ts" ');
	});
});

test("LazyPiWorkspaceView renders [DIR] and [FILE] badges in @ tag autocomplete popup", async () => {
	await withTempDir("lazypi-filetag-", (dir) => {
		const cwd = makeTempWorkspace(dir);
		const view = new LazyPiWorkspaceView({
			tui: { requestRender() {}, terminal: { columns: 120, rows: 34 } } as any,
			checkpoints: new CheckpointStore(),
			extensions: new ExtensionsManager(
				{ getCommands: () => [], getAllTools: () => [], getActiveTools: () => [], setActiveTools: () => {} } as any,
				{ version: 1, autoOpen: true, zenMode: false, extensionsCollapsed: false, extensionsTab: "skills", disabledSkills: [], disabledPlugins: [] } as any,
				() => {},
			),
			fuzzy: makeEngine(cwd),
			callbacks: {
				...noopCallbacks(),
				onToggleExtCollapse() {},
				onExtensionsTabChange() {},
				onPinCheckpoint() {},
				onRefreshAll() {},
				onReloadSession() {},
				onAbortStreaming() {},
				getSessionMeta: () => ({ cwd, cwdLabel: "~/tmp", modelLabel: "gemini-4-neon", thinkingLevel: "medium", contextLabel: "ctx 5%", costLabel: "$0.00", streaming: false, git: { branch: "main", dirty: false, added: 0, removed: 0, modifiedFiles: 0 } }),
			},
		} as any);
		try {
			view.handleInput("i"); view.handleInput("@"); const rendered = stripAnsi(view.render(120).join("\n"));
			for (const frag of ["@ Reference", "dir  ", "file ", "@extensions/"]) {
				assert.ok(rendered.includes(frag), `popup should include ${frag}`);
			}
		} finally {
			view.dispose();
		}
	});
});
