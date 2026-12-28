import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
	CheckpointStore,
	firstNonEmptyLine,
	lastNonEmptyLine,
	parseUnifiedDiff,
} from "../extensions/lazypi/checkpoints.ts";
import { FuzzyCommandEngine } from "../extensions/lazypi/fuzzy-commands.ts";
import { readGitSummary } from "../extensions/lazypi/git.ts";
import { TranscriptMarkdownRenderer } from "../extensions/lazypi/markdown.ts";
import {
	getSupiConfigPath,
	readSupiSkillStates,
	writeSupiSkillStatesBatch,
} from "../extensions/lazypi/supi-skills-store.ts";
import { LazyPiWorkspaceView } from "../extensions/lazypi/workspace-view.ts";

function stripAnsi(str: string): string {
	return str.replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, "").replace(/\x1b_pi:[^\x07]*\x07/g, "");
}

test("TranscriptMarkdownRenderer avoids middle-edit cache collisions and keeps completed LRU separate from streaming", () => {
	const renderer = new TranscriptMarkdownRenderer();
	const prefix = "A".repeat(80);
	const suffix = "Z".repeat(80);

	const doc1 = `${prefix}\n\nMIDDLE_ALPHA_123\n\n${suffix}`;
	const doc2 = `${prefix}\n\nMIDDLE_OMEGA_987\n\n${suffix}`;
	assert.equal(doc1.length, doc2.length);

	const out1 = renderer.render(doc1, 80, 2, false);
	const out2 = renderer.render(doc2, 80, 2, false);
	assert.ok(stripAnsi(out1.join("\n")).includes("MIDDLE_ALPHA_123"));
	assert.ok(stripAnsi(out2.join("\n")).includes("MIDDLE_OMEGA_987"));
	assert.notEqual(out1, out2);

	// 120 streaming prefixes must NOT evict completed doc1 from the completed LRU cache
	for (let i = 0; i < 120; i++) {
		renderer.render(`Streaming chunk ${i} ${"x".repeat(i)}`, 80, 2, true);
	}
	const out1Again = renderer.render(doc1, 80, 2, false);
	assert.equal(out1Again, out1, "completed checkpoint should still be cached after streaming");
});

test("writeSupiSkillStatesBatch persists multiple skills atomically while preserving other sections", () => {
	const root = mkdtempSync(join(tmpdir(), "lazypi-batch-"));
	const agentDir = join(root, "agent");
	const cwd = join(root, "repo");
	mkdirSync(join(cwd, ".pi", "supi"), { recursive: true });

	try {
		const projPath = getSupiConfigPath("project", { cwd, agentDir });
		writeFileSync(projPath, JSON.stringify({ customSection: { keep: 42 } }, null, 2));

		const ok = writeSupiSkillStatesBatch(
			[
				["skill-a", "enabled"],
				["skill-b", "model-disabled"],
				["skill-c", "disabled"],
			],
			"project",
			{ cwd, agentDir },
		);
		assert.equal(ok, true);

		const raw = JSON.parse(readFileSync(projPath, "utf8"));
		assert.deepEqual(raw.customSection, { keep: 42 });

		const loaded = readSupiSkillStates("project", { cwd, agentDir });
		assert.equal(loaded.get("skill-a"), "enabled");
		assert.equal(loaded.get("skill-b"), "model-disabled");
		assert.equal(loaded.get("skill-c"), "disabled");
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("readGitSummary handles large (>128KB) untracked files cleanly with bounded read", async () => {
	const dir = mkdtempSync(join(tmpdir(), "lazypi-big-untracked-"));
	try {
		execFileSync("git", ["init", "-q"], { cwd: dir });
		execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: dir });
		execFileSync("git", ["config", "user.name", "Test"], { cwd: dir });
		writeFileSync(join(dir, "README.md"), "# hi\n");
		execFileSync("git", ["add", "README.md"], { cwd: dir });
		execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: dir });

		// Write a ~256KB untracked text file
		const bigContent = `${"0123456789abcdef".repeat(4)}\n`.repeat(4000);
		writeFileSync(join(dir, "huge.log"), bigContent);

		const summary = await readGitSummary(dir);
		const huge = summary.diffs?.find((d) => d.path === "huge.log");
		assert.ok(huge, "huge.log should appear in diffs");
		assert.equal(huge.status, "?");
		assert.ok(
			huge.lines.some((l) => l.text.includes("exceeds 128KB preview")),
			"should report 128KB preview truncation",
		);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("firstNonEmptyLine, lastNonEmptyLine, parseUnifiedDiff cap, and collectSessionDiffPaths work accurately", () => {
	assert.equal(firstNonEmptyLine("\n  \n  hello world  \nsecond"), "hello world");
	assert.equal(firstNonEmptyLine("   \n\t\n"), undefined);
	assert.equal(lastNonEmptyLine("first\n  final line  \n\n  "), "final line");
	assert.equal(lastNonEmptyLine(""), undefined);

	const manyAdds = ["@@ -1,1 +1,500 @@", ...Array.from({ length: 500 }, (_, i) => `+line ${i}`)];
	const parsed = parseUnifiedDiff("big.ts", manyAdds.join("\n"));
	assert.equal(parsed.added, 500);
	assert.ok(parsed.lines.length <= 401, "parsed diff lines should be capped");
	assert.ok(parsed.lines.at(-1)?.text.includes("more diff lines"));

	const store = new CheckpointStore();
	store.onUserPrompt("Edit files");
	store.onToolStart("t1", "edit", { path: "src/a.ts", oldText: "1", newText: "2" });
	store.onToolEnd("t1", "edit", { content: [{ type: "text", text: "ok" }] }, false);
	store.onToolStart("t2", "edit", { path: "./src/a.ts", oldText: "2", newText: "3" });
	store.onToolEnd("t2", "edit", { content: [{ type: "text", text: "ok" }] }, false);
	store.onToolStart("t3", "edit", { path: "src/b.ts", oldText: "x", newText: "y" });
	store.onToolEnd("t3", "edit", { content: [{ type: "text", text: "ok" }] }, false);
	store.onAgentEnd();

	const paths = new Set<string>();
	store.collectSessionDiffPaths(undefined, paths);
	assert.equal(paths.size, 2);
	assert.equal(store.getSessionDiffs().length, 2);
});

test("Quick-Jump modal scrolls selection into view on short terminals and transcript cache invalidates on exact content change", () => {
	const store = new CheckpointStore();
	for (let i = 1; i <= 10; i++) {
		store.onUserPrompt(`Task number ${i}`);
		store.onAssistantEnd([{ type: "text", text: `Body AAA_${i}_ZZZ` }]);
		store.onAgentEnd();
	}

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

	const view = new LazyPiWorkspaceView({
		tui: { terminal: { columns: 100, rows: 12 }, requestRender: () => {} } as any,
		checkpoints: store,
		extensions: fakeExt,
		fuzzy,
		extensionsCollapsed: false,
		extensionsTab: "skills",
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
				streaming: false,
				git: { branch: "main", dirty: false, added: 0, removed: 0, modifiedFiles: 0, diffs: [] },
			}),
		},
	});

	try {
		// Verify exact content change of equal length & identical edges invalidates transcript cache
		const before = stripAnsi(view.render(100).join("\n"));
		assert.ok(before.includes("Body AAA_10_ZZZ"));
		store.getById("c10")!.assistantText = "Body BBB_10_ZZZ";
		const after = stripAnsi(view.render(100).join("\n"));
		assert.ok(after.includes("Body BBB_10_ZZZ"));

		// Open Quick-Jump on a 12-row terminal and move selection to the last item (c10)
		view.handleInput("\x10"); // Ctrl+P
		for (let i = 0; i < 9; i++) {
			view.handleInput("\x1b[B"); // Down arrow
		}
		const modalRaw = view.render(100).join("\n");
		const modalScreen = stripAnsi(modalRaw);
		assert.ok(modalRaw.includes("\x1b[7m") && modalScreen.includes("c10"), "selected off-screen match should scroll into view");
	} finally {
		view.dispose();
	}
});

test("Transcript tab shows compact 1-line tool calls (collapsed by default, expandable inline), while Tools and Diff tabs display dedicated views", () => {
	const store = new CheckpointStore();
	store.onUserPrompt("Audit codebase");
	store.onToolStart("t1", "bash", { command: "npm test" });
	store.onToolEnd("t1", "bash", { content: [{ type: "text", text: "all 42 tests passed" }] }, false);
	store.onToolStart("t2", "edit", {
		path: "src/app.ts",
		oldText: "const oldVal = 1;",
		newText: "const newVal = 2;",
	});
	store.onToolEnd("t2", "edit", { content: [{ type: "text", text: "edited" }] }, false);
	store.onAssistantEnd([{ type: "text", text: "Audit complete and all checks pass." }]);
	store.onAgentEnd();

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

	const view = new LazyPiWorkspaceView({
		tui: { terminal: { columns: 130, rows: 36 }, requestRender: () => {} } as any,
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
				streaming: false,
				git: { branch: "main", dirty: false, added: 0, removed: 0, modifiedFiles: 0, diffs: [] },
			}),
		},
	});

	try {
		const transcriptPlain = stripAnsi(view.render(130).join("\n"));
		assert.ok(transcriptPlain.includes("Audit complete and all checks pass."));
		assert.ok(transcriptPlain.includes("▸ ✓ bash"), "Transcript should show compact collapsed bash tool row");
		assert.ok(transcriptPlain.includes("▸ ✓ edit"), "Transcript should show compact collapsed edit tool row");
		assert.equal(transcriptPlain.includes("@@ edit src/app.ts"), false, "Collapsed Transcript must not embed diff hunks");
		assert.equal(transcriptPlain.includes("const newVal = 2;"), false, "Collapsed Transcript must not embed full tool args/diff lines");
		assert.equal(transcriptPlain.includes("all 42 tests passed"), true, "Compact summary may appear on collapsed row");

		// Expanding a tool call inline shows its full args & output in Transcript
		store.toggleToolExpanded("c01", 1);
		const expandedPlain = stripAnsi(view.render(130).join("\n"));
		assert.ok(expandedPlain.includes("▾ ✓ edit"), "Expanded tool row should flip caret to ▾");
		assert.ok(expandedPlain.includes("const newVal = 2;"), "Expanded tool call should show full args in Transcript");
		store.toggleToolExpanded("c01", 1);

		// Switch to Diff tab: diff IS shown there
		view.handleInput("4");
		view.handleInput("]"); // Transcript -> Diff
		const diffPlain = stripAnsi(view.render(130).join("\n"));
		assert.ok(diffPlain.includes("src/app.ts") && diffPlain.includes("const newVal = 2;"));

		// Switch to Tools tab: tool calls ARE shown there
		view.handleInput("]"); // Diff -> Tools
		const toolsPlain = stripAnsi(view.render(130).join("\n"));
		assert.ok(toolsPlain.includes("bash") && toolsPlain.includes("npm test"));
		assert.ok(toolsPlain.includes("edit") && toolsPlain.includes("src/app.ts"));
	} finally {
		view.dispose();
	}
});
