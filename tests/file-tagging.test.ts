import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
const stripAnsi = (s: string) => s.replace(/\x1b\[[0-9;]*m/g, "");
import { CheckpointStore } from "../extensions/lazypi/checkpoints.ts";
import { ExtensionsManager } from "../extensions/lazypi/extensions-manager.ts";
import { extractAtTokenBeforeCursor } from "../extensions/lazypi/file-search.ts";
import { FuzzyCommandEngine } from "../extensions/lazypi/fuzzy-commands.ts";
import { PromptInput } from "../extensions/lazypi/prompt-input.ts";
import { LazyPiWorkspaceView } from "../extensions/lazypi/workspace-view.ts";

function makeTempWorkspace(): string {
	const dir = mkdtempSync(join(tmpdir(), "lazypi-filetag-"));
	mkdirSync(join(dir, "extensions", "lazypi"), { recursive: true });
	mkdirSync(join(dir, "docs", "guides"), { recursive: true });
	mkdirSync(join(dir, "my folder"), { recursive: true });
	writeFileSync(join(dir, "README.md"), "# readme\n");
	writeFileSync(join(dir, "package.json"), "{}\n");
	writeFileSync(join(dir, "extensions", "lazypi", "workspace-view.ts"), "export {};\n");
	writeFileSync(join(dir, "extensions", "lazypi", "prompt-input.ts"), "export {};\n");
	writeFileSync(join(dir, "docs", "guides", "getting-started.md"), "# guide\n");
	writeFileSync(join(dir, "my folder", "hello world.ts"), "export const x = 1;\n");
	return dir;
}

function makeEngine(cwd: string) {
	return new FuzzyCommandEngine({
		getCommands: () => [],
		getModels: () => [],
		getCwd: () => cwd,
		getCheckpoints: () => [
			{
				id: "c01",
				index: 1,
				title: "Initial layout",
				explicitTitle: true,
				pinned: false,
				streaming: false,
				createdAt: Date.now(),
				userPrompt: "init",
				assistantText: "done",
				thinkingText: "",
				tools: [],
				diffs: [],
			},
		],
	});
}

test("extractAtTokenBeforeCursor parses unquoted and quoted @ tokens without triggering on emails", () => {
	assert.deepEqual(extractAtTokenBeforeCursor("@"), { token: "@", query: "", isQuoted: false });
	assert.deepEqual(extractAtTokenBeforeCursor("fix @ext/work"), {
		token: "@ext/work",
		query: "ext/work",
		isQuoted: false,
	});
	assert.deepEqual(extractAtTokenBeforeCursor('open @"my folder/hel'), {
		token: '@"my folder/hel',
		query: "my folder/hel",
		isQuoted: true,
	});
	assert.equal(extractAtTokenBeforeCursor("email user@example.com"), null);
	assert.equal(extractAtTokenBeforeCursor("explain @README.md "), null);
});

test("@ fuzzy search lists top-level dirs first, filters as directory name is typed, and supports multi-segment fuzzy paths", () => {
	const cwd = makeTempWorkspace();
	try {
		const engine = makeEngine(cwd);

		// Empty "@" lists top-level directories before files
		const root = engine.searchAtReferences("@", 10);
		assert.ok(root.length >= 4);
		assert.equal(root[0]!.kind, "dir");
		assert.ok(root.some((r) => r.label === "@extensions/" && r.kind === "dir"));
		assert.ok(root.some((r) => r.label === "@README.md" && r.kind === "file"));

		// Typing directory name "@ext" surfaces @extensions/ and files under it
		const extHits = engine.searchAtReferences("@ext", 10);
		assert.equal(extHits[0]!.label, "@extensions/");
		assert.equal(extHits[0]!.kind, "dir");

		// Typing "@extensions/" lists contents of extensions/
		const insideExt = engine.searchAtReferences("@extensions/", 10);
		assert.equal(insideExt[0]!.label, "@extensions/lazypi/");
		assert.equal(insideExt[0]!.kind, "dir");

		// Typing "@extensions/laz" surfaces @extensions/lazypi/ first
		const insideExtFuzzy = engine.searchAtReferences("@extensions/laz", 10);
		assert.equal(insideExtFuzzy[0]!.label, "@extensions/lazypi/");

		// Multi-segment fuzzy path "@ext/ws" finds extensions/lazypi/workspace-view.ts
		const multiSeg = engine.searchAtReferences("@ext/ws", 10);
		assert.ok(
			multiSeg.some((r) => r.value === "@extensions/lazypi/workspace-view.ts"),
			`expected workspace-view.ts in ${multiSeg.map((r) => r.value).join(", ")}`,
		);

		// Checkpoint ref "@c01" still surfaces checkpoint first
		const ckpt = engine.searchAtReferences("@c01", 10);
		assert.equal(ckpt[0]!.kind, "checkpoint");
		assert.equal(ckpt[0]!.value, "@c01");
	} finally {
		rmSync(cwd, { recursive: true, force: true });
	}
});

test("PromptInput Tab/Enter drills into directories without trailing space, tags files without premature submit, and quotes spaces", () => {
	const cwd = makeTempWorkspace();
	try {
		const prompt = new PromptInput(makeEngine(cwd));

		// Mid-sentence typing "explain @ext"
		prompt.setText("explain @ext");
		assert.ok(prompt.hasSuggestions());
		assert.equal(prompt.getSuggestions()[0]!.label, "@extensions/");

		// Pressing Tab accepts directory and immediately opens contents of @extensions/
		const tabRes = prompt.handleInput("\t");
		assert.equal(tabRes.action, "handled");
		assert.equal(prompt.getText(), "explain @extensions/");
		assert.ok(prompt.hasSuggestions(), "directory accept should immediately list children");
		assert.equal(prompt.getSuggestions()[0]!.label, "@extensions/lazypi/");

		// Pressing Enter on directory drills in without submitting
		const dirEnter = prompt.handleInput("\r");
		assert.equal(dirEnter.action, "handled");
		assert.equal(prompt.getText(), "explain @extensions/lazypi/");
		assert.ok(
			prompt.getSuggestions().some((s) => s.value === "@extensions/lazypi/workspace-view.ts"),
		);

		// Filter to workspace-view.ts and press Enter -> inserts with trailing space, does NOT submit yet
		prompt.handleInput("w");
		prompt.handleInput("o");
		prompt.handleInput("r");
		prompt.handleInput("k");
		const fileEnter = prompt.handleInput("\r");
		assert.equal(fileEnter.action, "handled");
		assert.equal(prompt.getText(), "explain @extensions/lazypi/workspace-view.ts ");
		assert.equal(prompt.hasSuggestions(), false);

		// Next Enter submits the completed prompt
		const submitRes = prompt.handleInput("\r");
		assert.equal(submitRes.action, "submit");
		if (submitRes.action === "submit") {
			assert.equal(submitRes.event.text, "explain @extensions/lazypi/workspace-view.ts");
		}

		// Paths with spaces get quoted cleanly across dir drill-down -> file accept
		prompt.setText("read @my");
		assert.ok(prompt.getSuggestions().some((s) => s.label === "@my folder/"));
		const dirIdx = prompt.getSuggestions().findIndex((s) => s.label === "@my folder/");
		prompt.acceptSuggestion(dirIdx);
		assert.equal(prompt.getText(), 'read @"my folder/');
		assert.ok(prompt.getSuggestions().some((s) => s.label === "@my folder/hello world.ts"));
		prompt.acceptSuggestion(0);
		assert.equal(prompt.getText(), 'read @"my folder/hello world.ts" ');
	} finally {
		rmSync(cwd, { recursive: true, force: true });
	}
});

test("LazyPiWorkspaceView renders [DIR] and [FILE] badges in @ tag autocomplete popup", () => {
	const cwd = makeTempWorkspace();
	try {
		const checkpoints = new CheckpointStore();
		const view = new LazyPiWorkspaceView({
			tui: { requestRender() {}, terminal: { columns: 120, rows: 34 } } as any,
			checkpoints,
			extensions: new ExtensionsManager(
			{ getCommands: () => [], getAllTools: () => [], getActiveTools: () => [], setActiveTools: () => {} } as any,
			{
				version: 1,
				autoOpen: true,
				zenMode: false,
				extensionsCollapsed: false,
				extensionsTab: "skills",
				disabledSkills: [],
				disabledPlugins: [],
			},
			() => {},
		),
			fuzzy: makeEngine(cwd),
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
					cwd,
					cwdLabel: "~/tmp",
					modelLabel: "gemini-4-neon",
					thinkingLevel: "medium",
					contextLabel: "ctx 5%",
					costLabel: "$0.00",
					streaming: false,
					git: { branch: "main", dirty: false, added: 0, removed: 0, modifiedFiles: 0 },
				}),
			},
		});

		view.handleInput("i"); // focus prompt
		view.handleInput("@");
		const rendered = stripAnsi(view.render(120).join("\n"));
		assert.ok(rendered.includes("@ Tag File / Folder"), "popup title should show @ tag header");
		assert.ok(rendered.includes("[DIR]"), "popup should show [DIR] badge");
		assert.ok(rendered.includes("[FILE]"), "popup should show [FILE] badge");
		assert.ok(rendered.includes("@extensions/"), "popup should show extensions directory");
	} finally {
		rmSync(cwd, { recursive: true, force: true });
	}
});
