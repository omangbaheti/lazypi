import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { visibleWidth } from "@earendil-works/pi-tui";
import { CheckpointStore } from "../extensions/lazypi/checkpoints.ts";
import { ExtensionsManager } from "../extensions/lazypi/extensions-manager.ts";
import { FuzzyCommandEngine } from "../extensions/lazypi/fuzzy-commands.ts";
import lazypi from "../extensions/lazypi/index.ts";
import { PresetsModalController } from "../extensions/lazypi/presets-modal.ts";
import {
	ALL_THINKING_LEVELS,
	PRESET_CONTEXT_MARKER,
	SubagentPresetStore,
	appendPresetContextToPrompt,
	clampThinkingLevel,
	extractModelSupportedThinkingLevels,
	extractReferencedPresets,
	formatPresetContextBlock,
	toPresetModelOption,
	validatePresetName,
} from "../extensions/lazypi/presets-store.ts";
import { PromptInput } from "../extensions/lazypi/prompt-input.ts";
import type { ManagedMcpServer, SubagentPreset } from "../extensions/lazypi/types.ts";
import { LazyPiWorkspaceView } from "../extensions/lazypi/workspace-view.ts";

const stripAnsi = (s: string) => s.replace(/\x1b\[[0-9;]*m|\x1b\][^\x07]*\x07/g, "");

function makeTempDirs() {
	const root = mkdtempSync(join(tmpdir(), "lazypi-presets-"));
	const cwd = join(root, "workspace");
	const agentDir = join(root, "agent");
	mkdirSync(join(cwd, "extensions", "lazypi"), { recursive: true });
	mkdirSync(join(cwd, "docs"), { recursive: true });
	mkdirSync(agentDir, { recursive: true });
	writeFileSync(join(cwd, "README.md"), "# readme\n");
	writeFileSync(join(cwd, "review-notes.md"), "# review\n");
	writeFileSync(join(cwd, "extensions", "lazypi", "workspace-view.ts"), "export {};\n");
	writeFileSync(join(cwd, "extensions", "lazypi", "index.ts"), "export {};\n");
	writeFileSync(join(cwd, "docs", "workflow.md"), "# workflow\n");
	return { root, cwd, agentDir };
}

test("SubagentPresetStore CRUD, validation, scope override, atomic writes, and resilience", () => {
	const { root, cwd, agentDir } = makeTempDirs();
	try {
		const store = new SubagentPresetStore({ cwd, agentDir });
		assert.deepEqual(store.getAll(), []);

		// Validation rules
		assert.equal(validatePresetName("", []).ok, false);
		assert.equal(validatePresetName("Reviewer", []).ok, false);
		assert.equal(validatePresetName("bad/name", []).ok, false);
		assert.equal(validatePresetName("bad.name", []).ok, false);
		assert.equal(validatePresetName("bad name", []).ok, false);
		assert.equal(validatePresetName("-leading-dash", []).ok, false);
		assert.equal(validatePresetName("a".repeat(41), []).ok, false);
		assert.equal(validatePresetName("fast-scout_1", []).ok, true);
		assert.equal(validatePresetName("reviewer", ["reviewer"]).ok, false);
		assert.equal(validatePresetName("reviewer", ["reviewer"], "reviewer").ok, true);

		// Save global preset
		const gRes = store.savePreset(
			{
				name: "reviewer",
				model: "antigravity/claude-sonnet-5-5",
				thinking: "medium",
				skills: ["code-review"],
				tools: ["read", "bash"],
				mcpServers: [],
				scope: "global",
			},
			{ scope: "global" },
		);
		assert.equal(gRes.ok, true);
		assert.equal(store.getByName("reviewer")?.scope, "global");

		// Duplicate in same scope rejected
		const dupRes = store.savePreset(
			{
				name: "reviewer",
				model: "antigravity/claude-opus-5-5",
				thinking: "high",
				skills: [],
				tools: [],
				mcpServers: [],
				scope: "global",
			},
			{ scope: "global" },
		);
		assert.equal(dupRes.ok, false);

		// Project preset overrides global preset of the same name
		const pRes = store.savePreset(
			{
				name: "reviewer",
				model: "antigravity/claude-opus-5-5",
				thinking: "high",
				skills: ["code-review", "security"],
				tools: ["read"],
				mcpServers: ["github"],
				scope: "project",
			},
			{ scope: "project" },
		);
		assert.equal(pRes.ok, true);
		assert.equal(store.getByName("reviewer")?.scope, "project");
		assert.equal(store.getByName("reviewer")?.model, "antigravity/claude-opus-5-5");

		// Ensure no leftover atomic .tmp-* files on disk
		const projDir = join(cwd, ".pi", "lazypi");
		assert.deepEqual(readdirSync(projDir), ["presets.json"]);

		// Reload from fresh store instance verifies persistence
		const reloaded = new SubagentPresetStore({ cwd, agentDir });
		assert.equal(reloaded.getAll().length, 1);
		assert.deepEqual(reloaded.getByName("reviewer")?.skills, ["code-review", "security"]);
		assert.deepEqual(reloaded.getByName("reviewer")?.mcpServers, ["github"]);

		// Rename project preset
		const renRes = reloaded.savePreset(
			{
				name: "sec-reviewer",
				model: "antigravity/claude-opus-5-5",
				thinking: "high",
				skills: ["code-review"],
				tools: ["read"],
				mcpServers: ["github"],
				scope: "project",
			},
			{ originalName: "reviewer", originalScope: "project", scope: "project" },
		);
		assert.equal(renRes.ok, true);
		assert.equal(reloaded.getByName("sec-reviewer")?.scope, "project");
		// Global "reviewer" is now visible again!
		assert.equal(reloaded.getByName("reviewer")?.scope, "global");

		// Delete project preset
		assert.equal(reloaded.deletePreset("sec-reviewer", "project"), true);
		assert.equal(reloaded.getByName("sec-reviewer"), undefined);

		// Corrupt JSON & UTF-8 BOM resilience
		writeFileSync(join(projDir, "presets.json"), "{ invalid json", "utf8");
		reloaded.reload();
		assert.equal(reloaded.getByName("reviewer")?.scope, "global");

		writeFileSync(
			join(projDir, "presets.json"),
			`\uFEFF${JSON.stringify({ version: 1, presets: [{ name: "bom-agent", model: "openai/gpt-5", thinking: "low", skills: [], tools: [], mcpServers: [] }] })}`,
			"utf8",
		);
		reloaded.reload();
		assert.equal(reloaded.getByName("bom-agent")?.model, "openai/gpt-5");
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("Model thinking level extraction and clamping respects reasoning & thinkingLevelMap", () => {
	const nonReasoning = toPresetModelOption({
		provider: "antigravity",
		id: "gemini-pro-orchestrator",
		reasoning: false,
	});
	assert.deepEqual(nonReasoning.supportedThinkingLevels, ["off"]);
	assert.equal(clampThinkingLevel("high", nonReasoning.supportedThinkingLevels), "off");

	const partialReasoning = toPresetModelOption({
		provider: "antigravity",
		id: "claude-opus-5-5",
		reasoning: true,
		thinkingLevelMap: {
			off: null,
			minimal: null,
			low: "low",
			medium: "medium",
			high: "high",
			xhigh: null,
			max: null,
		},
	});
	assert.deepEqual(partialReasoning.supportedThinkingLevels, ["low", "medium", "high"]);
	assert.equal(clampThinkingLevel("xhigh", partialReasoning.supportedThinkingLevels), "high");
	assert.equal(clampThinkingLevel("max", partialReasoning.supportedThinkingLevels), "high");
	assert.equal(clampThinkingLevel("off", partialReasoning.supportedThinkingLevels), "low");
	assert.equal(clampThinkingLevel("medium", partialReasoning.supportedThinkingLevels), "medium");

	// Sparse thinkingLevelMap (like claude-sonnet-5 / claude-fable-5-2): omitted standard levels remain enabled!
	const sparseAll = toPresetModelOption({
		provider: "claude-code",
		id: "claude-sonnet-5",
		reasoning: true,
		thinkingLevelMap: { xhigh: "xhigh", max: "max" },
	});
	assert.deepEqual(sparseAll.supportedThinkingLevels, [
		"off",
		"minimal",
		"low",
		"medium",
		"high",
		"xhigh",
		"max",
	]);

	const sparseNoOff = toPresetModelOption({
		provider: "claude-code",
		id: "claude-fable-5-2",
		reasoning: true,
		thinkingLevelMap: { xhigh: "xhigh", max: "max", off: null },
	});
	assert.deepEqual(sparseNoOff.supportedThinkingLevels, [
		"minimal",
		"low",
		"medium",
		"high",
		"xhigh",
		"max",
	]);

	// Reasoning model with no thinkingLevelMap exposes standard off..high (xhigh/max are opt-in)
	const noMapReasoning = toPresetModelOption({
		provider: "claude-code",
		id: "claude-haiku-4-5-20251001",
		reasoning: true,
	});
	assert.deepEqual(noMapReasoning.supportedThinkingLevels, [
		"off",
		"minimal",
		"low",
		"medium",
		"high",
	]);

	// Unknown / offline model falls back to all 7 levels
	assert.deepEqual(extractModelSupportedThinkingLevels(undefined), [...ALL_THINKING_LEVELS]);
});

test("Prompt @<preset-name> resolution matches saved presets cleanly without breaking paths, emails, or checkpoints", () => {
	const presets: SubagentPreset[] = [
		{
			name: "reviewer",
			model: "antigravity/claude-opus-5-5",
			thinking: "high",
			skills: ["code-review"],
			tools: ["read", "bash"],
			mcpServers: ["github"],
		},
		{
			name: "readme",
			model: "antigravity/gemini-4-neon",
			thinking: "low",
			skills: [],
			tools: [],
			mcpServers: [],
		},
	];
	const mcpServers: ManagedMcpServer[] = [
		{
			name: "github",
			transport: "http",
			endpoint: "https://mcp.github.example",
			description: "GitHub MCP",
			scope: "global",
			enabled: true,
			exposure: "codemode",
			connected: true,
			estimatedTokens: 500,
			tools: [
				{
					name: "list_prs",
					fullName: "mcp__github__list_prs",
					serverName: "github",
					description: "List PRs",
					enabled: true,
					exposure: "codemode",
					active: true,
					estimatedTokens: 250,
				},
			],
		},
	];

	// Should match @reviewer but NOT @README.md, @extensions/lazypi/index.ts, user@reviewer.com, @c05, or @unknown
	const prompt =
		"Ask @reviewer to check @README.md, @extensions/lazypi/index.ts, @c05, user@reviewer.com, and @unknown.";
	const matched = extractReferencedPresets(prompt, presets);
	assert.deepEqual(
		matched.map((p) => p.name),
		["reviewer"],
	);

	// Sentence-ending period after @readme DOES match @readme
	const periodMatch = extractReferencedPresets("Run @readme.", presets);
	assert.deepEqual(
		periodMatch.map((p) => p.name),
		["readme"],
	);

	// Context block includes model, thinking, skills, tools + MCP tools
	const block = formatPresetContextBlock(matched, mcpServers);
	assert.ok(block.includes(PRESET_CONTEXT_MARKER));
	assert.ok(block.includes("@reviewer"));
	assert.ok(block.includes("model=antigravity/claude-opus-5-5"));
	assert.ok(block.includes("thinking=high"));
	assert.ok(block.includes('skills="code-review"'));
	assert.ok(block.includes("mcp__github__list_prs"));
	assert.ok(block.includes("mcpServers=[github (mcp__github__list_prs)]"));

	// appendPresetContextToPrompt is idempotent
	const once = appendPresetContextToPrompt("Check with @reviewer", presets, mcpServers);
	assert.equal(once.matched.length, 1);
	assert.ok(once.prompt.includes(PRESET_CONTEXT_MARKER));
	const twice = appendPresetContextToPrompt(once.prompt, presets, mcpServers);
	assert.equal(twice.matched.length, 0);
	assert.equal(twice.prompt, once.prompt);
});

test("Unified @ fuzzy finder returns both subagent presets and files/folders, supports fuzzy matching, and renders [AGENT] badge", async () => {
	const { root, cwd } = makeTempDirs();
	try {
		const presets: SubagentPreset[] = [
			{
				name: "reviewer",
				model: "antigravity/claude-opus-5-5",
				thinking: "high",
				skills: ["code-review"],
				tools: ["read", "bash"],
				mcpServers: ["github"],
			},
			{
				name: "fast-scout",
				model: "antigravity/gemini-4-neon",
				thinking: "low",
				skills: [],
				tools: ["read"],
				mcpServers: [],
			},
			{
				name: "worker",
				model: "opencode-go/gpt-5.6-luna",
				thinking: "medium",
				skills: [],
				tools: [],
				mcpServers: [],
			},
		];

		const engine = new FuzzyCommandEngine({
			getCommands: () => [],
			getModels: () => [],
			getCheckpoints: () => [
				{
					id: "c01",
					index: 1,
					title: "Initial setup",
					explicitTitle: true,
					pinned: false,
					streaming: false,
					createdAt: Date.now(),
					userPrompt: "init",
					assistantText: "ok",
					thinkingText: "",
					tools: [],
					diffs: [],
				},
			],
			getPresets: () => presets,
			getCwd: () => cwd,
		});

		// 1. Empty "@" returns BOTH subagent presets AND top-level files/folders
		const emptyHits = engine.searchAtReferences("@", 10);
		assert.ok(emptyHits.some((h) => h.kind === "preset" && h.value === "@reviewer"));
		assert.ok(emptyHits.some((h) => h.kind === "dir" && h.label === "@extensions/"));
		assert.ok(emptyHits.some((h) => h.kind === "file" && h.label === "@README.md"));

		// 2. Fuzzy query "@rev" matches both @reviewer preset AND @review-notes.md file!
		const revHits = engine.searchAtReferences("@rev", 10);
		assert.ok(revHits.some((h) => h.kind === "preset" && h.value === "@reviewer"));
		assert.ok(revHits.some((h) => h.kind === "file" && h.value === "@review-notes.md"));

		// 3. Fuzzy query "@neon" matches @fast-scout via its model (antigravity/gemini-4-neon)!
		const neonHits = engine.searchAtReferences("@neon", 10);
		assert.ok(neonHits.some((h) => h.kind === "preset" && h.value === "@fast-scout"));

		// 4. Fuzzy query "@work" matches both @worker preset AND workspace-view.ts / workflow.md!
		const workHits = engine.searchAtReferences("@work", 10);
		assert.ok(workHits.some((h) => h.kind === "preset" && h.value === "@worker"));
		assert.ok(workHits.some((h) => h.kind === "file" && h.value.includes("workspace-view.ts")));

		// 5. Path-scoped queries (@extensions/, @./) target files cleanly
		const pathHits = engine.searchAtReferences("@extensions/", 10);
		assert.ok(pathHits.length > 0);
		assert.equal(pathHits.some((h) => h.kind === "preset"), false);

		const dotSlashHits = engine.searchAtReferences("@./", 10);
		assert.ok(dotSlashHits.some((h) => h.value === "@./README.md"));
		assert.equal(dotSlashHits.some((h) => h.kind === "preset"), false);

		// 5b. Non-starvation: even with 12 presets, empty "@" still surfaces top-level files & folders
		const manyEngine = new FuzzyCommandEngine({
			getCommands: () => [],
			getModels: () => [],
			getCheckpoints: () => [],
			getPresets: () =>
				Array.from({ length: 12 }, (_, i) => ({
					name: `agent-${String(i).padStart(2, "0")}`,
					model: "antigravity/gemini-4-neon",
					thinking: "medium" as const,
					skills: [],
					tools: [],
					mcpServers: [],
				})),
			getCwd: () => cwd,
		});
		const manyRoot = manyEngine.searchAtReferences("@", 10);
		assert.equal(manyRoot.length, 10);
		assert.ok(manyRoot.some((h) => h.kind === "preset"), "presets must be visible");
		assert.ok(manyRoot.some((h) => h.kind === "dir" || h.kind === "file"), "files/dirs must not be starved by many presets");

		// 5c. wrapPiAutocompleteProvider also merges presets alongside native @ file suggestions
		const wrapped = engine.wrapPiAutocompleteProvider({
			triggerCharacters: ["/", "@"],
			getSuggestions: async () => ({
				prefix: "@rev",
				items: [{ value: "@review-notes.md", label: "@review-notes.md", description: "file" }],
			}),
			applyCompletion: (lines, cl, cc) => ({ lines, cursorLine: cl, cursorCol: cc }),
		});
		const nativeSugg = await wrapped.getSuggestions(["ask @rev"], 0, 8, {
			signal: new AbortController().signal,
		});
		assert.ok(nativeSugg);
		assert.ok(nativeSugg.items.some((i) => i.value === "@reviewer" && i.description?.includes("[AGENT]")));
		assert.ok(nativeSugg.items.some((i) => i.value === "@review-notes.md"));

		// 6. Checkpoint query "@c01" still prioritizes checkpoint
		const ckptHits = engine.searchAtReferences("@c01", 10);
		assert.equal(ckptHits[0]?.kind, "checkpoint");
		assert.equal(ckptHits[0]?.value, "@c01");

		// 7. PromptInput inserts @<preset-name> with trailing space and does NOT submit on Enter
		const prompt = new PromptInput(engine);
		prompt.setText("ask @rev");
		assert.ok(prompt.hasSuggestions());
		const revIdx = prompt.getSuggestions().findIndex((s) => s.kind === "preset" && s.value === "@reviewer");
		assert.ok(revIdx >= 0);
		for (let i = 0; i < revIdx; i++) prompt.handleInput("\x1b[B");
		const acceptRes = prompt.handleInput("\r");
		assert.equal(acceptRes.action, "handled");
		assert.equal(prompt.getText(), "ask @reviewer ");
		assert.equal(prompt.hasSuggestions(), false);

		// 8. LazyPiWorkspaceView renders [AGENT] badge + model/thinking alongside [DIR] and [FILE]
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
			fuzzy: engine,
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
					cwdLabel: "~/workspace",
					modelLabel: "gemini-4-neon",
					thinkingLevel: "medium",
					contextLabel: "ctx 5%",
					costLabel: "$0.00",
					streaming: false,
					git: { branch: "main", dirty: false, added: 0, removed: 0, modifiedFiles: 0 },
				}),
			},
		});

		view.handleInput("i");
		view.handleInput("@");
		const rendered = stripAnsi(view.render(120).join("\n"));
		assert.ok(rendered.includes("agent  @reviewer"), "popup should show agent tag for @reviewer");
		assert.ok(rendered.includes("claude-opus-5-5 (high)"), "popup should show model + thinking metadata");
		assert.ok(rendered.includes("dir  "), "popup should also show dir tag");
		assert.ok(rendered.includes("file "), "popup should also show file tag");
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("PresetsModalController supports full keyboard and mouse CRUD flows including thinking clamping, pickers, and custom models", () => {
	const { root, cwd, agentDir } = makeTempDirs();
	try {
		const store = new SubagentPresetStore({ cwd, agentDir });
		const toasts: string[] = [];
		let changedCount = 0;

		const models = [
			toPresetModelOption({
				provider: "antigravity",
				id: "gemini-4-neon",
				name: "Gemini 4 Neon",
				reasoning: true,
				thinkingLevelMap: { off: null, minimal: null, low: "low", medium: "medium", high: "high", xhigh: "xhigh", max: null },
			}),
			toPresetModelOption({
				provider: "antigravity",
				id: "claude-opus-5-5",
				name: "Claude Opus",
				reasoning: true,
				thinkingLevelMap: { off: null, minimal: null, low: "low", medium: "medium", high: "high", xhigh: null, max: null },
			}),
			toPresetModelOption({
				provider: "antigravity",
				id: "gemini-pro-orchestrator",
				reasoning: false,
			}),
		];

		const modal = new PresetsModalController({
			store,
			getAvailableModels: () => models,
			getAvailableSkills: () => [
				{ name: "code-review", description: "Review diffs", group: "qa", enabled: true },
				{ name: "diagnosing-bugs", description: "Debug hard bugs", group: "dev", enabled: true },
			],
			getAvailableTools: () => [
				{ name: "read", description: "Read files" },
				{ name: "bash", description: "Run shell" },
				{ name: "edit", description: "Edit files" },
			],
			getAvailableMcpServers: () => [
				{
					name: "github",
					description: "GitHub API",
					enabled: true,
					connected: true,
					tools: [
						{ name: "list_prs", fullName: "mcp__github__list_prs" },
						{ name: "get_pr", fullName: "mcp__github__get_pr" },
					],
				},
			],
			onPresetsChanged: () => {
				changedCount++;
			},
			showToast: (m) => toasts.push(m),
		});

		const renderScreen = () => {
			const screen = Array.from({ length: 32 }, () => " ".repeat(110));
			modal.composite(screen, 110, 32);
			return screen.map(stripAnsi);
		};

		// Open in empty list view
		modal.open();
		assert.equal(modal.isOpen(), true);
		assert.equal(modal.getView(), "list");
		let lines = renderScreen();
		assert.ok(lines.join("\n").includes("No subagent presets configured yet"));

		// Press 'n' to create a new preset
		modal.handleInput("n");
		assert.equal(modal.getView(), "form");
		assert.equal(modal.getFormField(), "name");

		// Uppercase name rejected on Ctrl+S
		for (const ch of "BadName") modal.handleInput(ch);
		modal.handleInput("\x13"); // Ctrl+S
		assert.equal(modal.getView(), "form");
		assert.ok(modal.getFormError()?.includes("lowercase"));

		// Clear with Ctrl+U and enter valid slug "reviewer"
		modal.handleInput("\x15");
		for (const ch of "reviewer") modal.handleInput(ch);

		// Move to Thinking and set to "xhigh" (valid for default gemini-4-neon)
		modal.handleInput("\t"); // scope
		modal.handleInput("\t"); // model
		modal.handleInput("\t"); // thinking
		assert.equal(modal.getFormField(), "thinking");
		modal.handleInput("\x1b[C"); // right -> high
		modal.handleInput("\x1b[C"); // right -> xhigh
		assert.equal(modal.getDraft().thinking, "xhigh");

		// Go back to Model, open picker, filter "opus", select claude-opus-5-5 -> thinking clamps to "high"!
		modal.handleInput("\x1b[A"); // up -> model
		modal.handleInput("\r"); // open model picker
		assert.equal(modal.getView(), "picker");
		assert.equal(modal.getPickerKind(), "model");
		for (const ch of "opus") modal.handleInput(ch);
		modal.handleInput("\r"); // choose claude-opus-5-5
		assert.equal(modal.getView(), "form");
		assert.equal(modal.getFormField(), "thinking", "cursor advances to Thinking after selecting model");
		assert.equal(modal.getDraft().model, "antigravity/claude-opus-5-5");
		assert.equal(modal.getDraft().thinking, "high", "thinking should clamp xhigh -> high for opus");

		// Skills multi-select picker
		modal.handleInput("\t"); // skills
		assert.equal(modal.getFormField(), "skills");
		modal.handleInput("\r");
		assert.equal(modal.getView(), "picker");
		assert.equal(modal.getPickerKind(), "skills");
		// Skills default to panel [3]-style group sort with selectable headers: group "dev" ("diagnosing-bugs") -> header "qa" -> "code-review"
		modal.handleInput("\x1b[B"); // move onto "qa" group header
		modal.handleInput("\x1b[B"); // move onto "code-review" under group "qa"
		modal.handleInput(" "); // off -> visible
		modal.handleInput(" "); // visible -> on (directly injected)
		modal.handleInput("\r"); // apply
		assert.deepEqual(modal.getDraft().skills, ["code-review"]);

		// Tools multi-select picker
		modal.handleInput("\t"); // tools
		modal.handleInput("\r");
		assert.equal(modal.getPickerKind(), "tools");
		modal.handleInput(" "); // toggle "bash" (sorted alpha: bash, edit, read)
		modal.handleInput("\x1b[B"); // down -> edit
		modal.handleInput("\x1b[B"); // down -> read
		modal.handleInput(" "); // toggle "read"
		modal.handleInput("\r");
		assert.deepEqual(modal.getDraft().tools, ["bash", "read"]);

		// MCP Servers multi-select picker (verifies MCP tool preview & mouse click toggle + apply)
		modal.handleInput("\t"); // mcpServers
		modal.handleInput("\r");
		assert.equal(modal.getPickerKind(), "mcp");
		lines = renderScreen();
		assert.ok(lines.join("\n").includes("list_prs"), "MCP picker should note corresponding MCP tools");
		// Click the github row via mouse
		const githubRowY = lines.findIndex((l) => l.includes("github") && l.includes("[ ]"));
		assert.ok(githubRowY > 0);
		modal.handleMouse({ type: "click", button: "left", x: 20, y: githubRowY } as any);
		lines = renderScreen();
		assert.ok(lines[githubRowY]!.includes("[x]"), "mouse click should toggle MCP server");
		// Click Apply (Enter) button
		const applyY = lines.findIndex((l) => l.includes("Apply (Enter)"));
		const applyX = lines[applyY]!.indexOf("Apply (Enter)") + 2;
		modal.handleMouse({ type: "click", button: "left", x: applyX, y: applyY } as any);
		assert.equal(modal.getView(), "form");
		assert.deepEqual(modal.getDraft().mcpServers, ["github"]);

		// Tab to System Prompt box, type multiline instructions (including j/k & Enter newline)
		modal.handleInput("\t"); // systemPrompt
		lines = renderScreen();
		assert.ok(lines.join("\n").includes("System Prompt"));
		for (const ch of "Just keep diffs minimal.") modal.handleInput(ch);
		modal.handleInput("\r"); // newline inside box
		for (const ch of "Verify tests.") modal.handleInput(ch);
		assert.equal(modal.getDraft().systemPrompt, "Just keep diffs minimal.\nVerify tests.");
		lines = renderScreen();
		assert.ok(lines.join("\n").includes("Just keep diffs minimal."));
		assert.ok(lines.join("\n").includes("Verify tests."));

		// Save via Ctrl+S
		modal.handleInput("\x13");
		assert.equal(modal.getView(), "list");
		assert.equal(changedCount, 1);
		assert.ok(toasts.some((t) => t.includes("@reviewer")));

		// Verify persisted on disk & injected into preset context block
		const saved = store.getByName("reviewer");
		assert.ok(saved);
		assert.equal(saved.model, "antigravity/claude-opus-5-5");
		assert.equal(saved.thinking, "high");
		assert.deepEqual(saved.skills, ["code-review"]);
		assert.deepEqual(saved.tools, ["bash", "read"]);
		assert.deepEqual(saved.mcpServers, ["github"]);
		assert.equal(saved.systemPrompt, "Just keep diffs minimal.\nVerify tests.");
		const ctxBlock = formatPresetContextBlock([saved]);
		assert.ok(ctxBlock.includes("systemPrompt:"));
		assert.ok(ctxBlock.includes("Just keep diffs minimal."));
		assert.ok(ctxBlock.includes("Verify tests."));

		// Edit via mouse click on already-selected row, test custom offline model input & thinking pill click
		lines = renderScreen();
		const revRowY = lines.findIndex((l) => l.includes("@reviewer") && l.includes("· proj"));
		assert.ok(revRowY > 0);
		modal.handleMouse({ type: "click", button: "left", x: 18, y: revRowY } as any);
		assert.equal(modal.getView(), "form");

		// Click "low" thinking pill directly (no brackets on active pill, unsupported levels omitted)
		lines = renderScreen();
		const thinkRowY = lines.findIndex((l) => l.includes("Thinking"));
		const thinkLine = lines[thinkRowY]!;
		assert.ok(!thinkLine.includes("[high]"), "active thinking pill should not have [ ] brackets");
		assert.ok(!thinkLine.includes("xhigh") && !thinkLine.includes("off"), "unsupported levels should be hidden");
		const lowX = thinkLine.indexOf(" low ") + 2;
		modal.handleMouse({ type: "click", button: "left", x: lowX, y: thinkRowY } as any);
		assert.equal(modal.getDraft().thinking, "low");

		// Open model picker, type custom model id not in registry, select it
		const modelRowY = lines.findIndex((l) => l.includes("Model"));
		modal.handleMouse({ type: "click", button: "left", x: 20, y: modelRowY } as any);
		assert.equal(modal.getView(), "picker");
		for (const ch of "custom/offline-model") modal.handleInput(ch);
		modal.handleInput("\r");
		assert.equal(modal.getView(), "form");
		assert.equal(modal.getDraft().model, "custom/offline-model");
		modal.handleInput("\x13"); // save update
		assert.equal(store.getByName("reviewer")?.model, "custom/offline-model");

		// Mouse wheel scrolls form fields and list cursor cleanly
		store.savePreset(
			{
				name: "scout",
				model: "antigravity/gemini-4-neon",
				thinking: "low",
				skills: [],
				tools: ["read"],
				mcpServers: [],
				scope: "project",
			},
			{ scope: "project" },
		);
		renderScreen();
		const prevCursor = modal.getListCursor();
		modal.handleMouse({ type: "wheel", wheelDelta: 1, x: 20, y: 10 } as any);
		assert.equal(modal.getListCursor(), Math.min(1, prevCursor + 1));
		modal.handleMouse({ type: "wheel", wheelDelta: -1, x: 20, y: 10 } as any);
		assert.equal(modal.getListCursor(), 0);
		store.deletePreset("scout", "project");

		// Delete with confirmation via keyboard
		modal.handleInput("d");
		lines = renderScreen();
		assert.ok(lines.join("\n").includes("Delete @reviewer?"));
		modal.handleInput("y");
		assert.equal(store.getAll().length, 0);

		// Click outside modal closes it
		renderScreen();
		modal.handleMouse({ type: "click", button: "left", x: 0, y: 0 } as any);
		assert.equal(modal.isOpen(), false);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("LazyPi extension registers /presets, surfaces it in / fuzzy modal, and resolves @preset mentions on before_agent_start", async () => {
	const { root, cwd, agentDir } = makeTempDirs();
	const prevAgentDir = process.env.PI_CODING_AGENT_DIR;
	process.env.PI_CODING_AGENT_DIR = agentDir;

	try {
		// Seed a saved project preset on disk
		const seedStore = new SubagentPresetStore({ cwd, agentDir });
		seedStore.savePreset(
			{
				name: "reviewer",
				model: "antigravity/claude-opus-5-5",
				thinking: "high",
				skills: ["code-review"],
				tools: ["read", "bash"],
				mcpServers: [],
				scope: "project",
			},
			{ scope: "project" },
		);

		const handlers = new Map<string, Array<(...args: any[]) => any>>();
		const commands = new Map<string, any>();
		const sentMessages: Array<{ text: string; opts?: any }> = [];

		const mockPi: any = {
			on(event: string, fn: (...args: any[]) => any) {
				const list = handlers.get(event) ?? [];
				list.push(fn);
				handlers.set(event, list);
				return () => {};
			},
			registerTool() {},
			registerCommand(name: string, opts: any) {
				commands.set(name, opts);
			},
			registerShortcut() {},
			appendEntry() {},
			getCommands() {
				return [
					{ name: "lazypi", description: "Open LazyPi", source: "extension" },
					{ name: "presets", description: "Configure subagent presets", source: "extension" },
				];
			},
			getAllTools() {
				return [
					{ name: "read", description: "Read file" },
					{ name: "bash", description: "Run command" },
				];
			},
			getActiveTools: () => ["read", "bash"],
			setActiveTools() {},
			getThinkingLevel: () => "medium",
			setThinkingLevel() {},
			setModel: async () => true,
			sendUserMessage(text: string, opts?: any) {
				sentMessages.push({ text, opts });
			},
		};

		lazypi(mockPi);

		// 1. /presets registered, does NOT collide with pi-herdr-agents /subagent or /subagents-init
		assert.ok(commands.has("presets"), "/presets command must be registered");
		assert.equal(commands.has("subagent"), false);
		assert.equal(commands.has("subagents-init"), false);

		// 2. Fuzzy / command search surfaces /presets
		const fuzzy = new FuzzyCommandEngine({
			getCommands: () => mockPi.getCommands(),
			getModels: () => [],
			getCheckpoints: () => [],
		});
		const slashHits = fuzzy.searchSlash("/pre", 5);
		assert.equal(slashHits[0]?.value, "/presets");

		// 3. Start session & mount overlay
		let mountedView: LazyPiWorkspaceView | undefined;
		const mockCtx: any = {
			hasUI: true,
			mode: "tui",
			cwd,
			model: { provider: "antigravity", id: "gemini-4-neon", name: "Gemini 4 Neon" },
			getContextUsage: () => ({ tokens: 1000, contextWindow: 100000, percent: 1 }),
			modelRegistry: {
				getAvailable: () => [
					{ provider: "antigravity", id: "claude-opus-5-5", name: "Claude Opus", reasoning: true },
				],
				getAll: () => [],
			},
			sessionManager: { getBranch: () => [] },
			ui: {
				setStatus() {},
				notify() {},
				addAutocompleteProvider() {},
				getEditorComponent: () => undefined,
				setEditorComponent() {},
				onTerminalInput: () => () => {},
				custom(factory: any, opts: any) {
					const fakeTui = {
						requestRender() {},
						terminal: { columns: 120, rows: 34 },
					};
					mountedView = factory(fakeTui, undefined, undefined, () => {});
					opts?.onHandle?.({
						setHidden() {},
						isHidden: () => false,
						focus() {},
						isFocused: () => true,
					});
					return new Promise(() => {});
				},
			},
		};

		for (const fn of handlers.get("session_start") ?? []) {
			await fn({}, mockCtx);
		}
		await new Promise((r) => setTimeout(r, 15));
		assert.ok(mountedView, "LazyPiWorkspaceView should mount");

		// 4. Running /presets command opens the Presets modal popup
		await commands.get("presets").handler("", mockCtx);
		assert.equal(mountedView.isPresetsModalOpen(), true);
		const modalRender = stripAnsi(mountedView.render(120).join("\n"));
		assert.ok(modalRender.includes("Subagent Presets"));
		assert.ok(!modalRender.includes("Subagent Presets (@name)"));
		assert.ok(modalRender.includes("@reviewer"));
		mountedView.handleInput("\x1b"); // Esc closes modal
		assert.equal(mountedView.isPresetsModalOpen(), false);

		// 4b. Submitting /presets directly from LazyPi prompt box opens the Presets modal
		mountedView.handleInput("i");
		mountedView.prompt.setText("/presets");
		mountedView.handleInput("\r");
		await new Promise((r) => setTimeout(r, 15));
		assert.equal(mountedView.isPresetsModalOpen(), true);
		mountedView.handleInput("\x1b");
		assert.equal(mountedView.isPresetsModalOpen(), false);

		// 5. before_agent_start resolves @reviewer into a hidden structured preset context message
		const beforeHandlers = handlers.get("before_agent_start") ?? [];
		assert.ok(beforeHandlers.length > 0);
		const resolvedResult = await beforeHandlers[0]!({
			type: "before_agent_start",
			messageType: "user",
			prompt: "Have @reviewer audit @extensions/lazypi/index.ts",
			systemPrompt: "",
			systemPromptOptions: {},
		}, mockCtx);
		assert.ok(resolvedResult?.message, "before_agent_start should return hidden preset context message");
		assert.equal(resolvedResult.message.customType, "lazypi-subagent-presets");
		assert.equal(resolvedResult.message.display, false);
		assert.ok(resolvedResult.message.content.includes("@reviewer"));
		assert.ok(resolvedResult.message.content.includes("antigravity/claude-opus-5-5"));
		assert.ok(resolvedResult.message.content.includes("thinking=high"));

		// 6. Regular prompts without saved @preset mentions return undefined (no interference!)
		const plainResult = await beforeHandlers[0]!({
			type: "before_agent_start",
			messageType: "user",
			prompt: "Read @extensions/lazypi/index.ts and @c05 or email user@reviewer.com",
			systemPrompt: "",
			systemPromptOptions: {},
		}, mockCtx);
		assert.equal(plainResult, undefined);

		// 7. Mid-turn steering prompt appends preset context directly
		for (const fn of handlers.get("agent_start") ?? []) await fn({}, mockCtx);
		mountedView.prompt.setText("Now delegate to @reviewer");
		mountedView.handleInput("i");
		// First Enter accepts @reviewer autocomplete (with trailing space), second Enter submits
		mountedView.handleInput("\r");
		assert.equal(mountedView.prompt.getText(), "Now delegate to @reviewer ");
		mountedView.handleInput("\r");
		await new Promise((r) => setTimeout(r, 10));
		assert.ok(
			sentMessages.some((m) => m.text.includes(PRESET_CONTEXT_MARKER) && m.text.includes("@reviewer")),
			"mid-turn steer message should include resolved preset context",
		);

		mountedView.dispose();
	} finally {
		if (prevAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = prevAgentDir;
		rmSync(root, { recursive: true, force: true });
	}
});

test("PresetsModalController skills picker renders color-coded groups like panel [3] and supports group toggle + sort switch", () => {
	const root = mkdtempSync(join(tmpdir(), "lazypi-preset-skill-groups-"));
	try {
		const store = new SubagentPresetStore({ cwd: root, agentDir: join(root, "agent") });
		const modal = new PresetsModalController({
			store,
			getAvailableModels: () => [],
			getAvailableSkills: () => [
				{
					name: "grill-me",
					description: "Interview relentlessly",
					group: "pstack",
					groupColor: "\x1b[35m",
					enabled: false,
					state: "model-disabled",
				},
				{
					name: "diagnosing-bugs",
					description: "Root cause debugging",
					group: "pstack",
					groupColor: "\x1b[35m",
					enabled: true,
					state: "enabled",
				},
				{
					name: "animate",
					description: "Build fluid motion",
					group: "emil",
					groupColor: "\x1b[36m",
					enabled: false,
					state: "disabled",
				},
			],
			getAvailableTools: () => [],
			getAvailableMcpServers: () => [],
		});

		const renderRaw = (): string[] => {
			const screen = Array.from({ length: 30 }, () => " ".repeat(110));
			modal.composite(screen, 110, 30);
			return screen;
		};

		modal.open();
		modal.handleInput("n"); // new preset form
		// Navigate to Skills field: name -> scope -> model -> thinking -> skills
		modal.handleInput("\t");
		modal.handleInput("\t");
		modal.handleInput("\t");
		modal.handleInput("\t");
		assert.equal(modal.getFormField(), "skills");
		modal.handleInput("\r"); // open skills picker
		assert.equal(modal.getPickerKind(), "skills");

		const rawLines = renderRaw();
		const plain = stripAnsi(rawLines.join("\n"));

		// Verify collapsible group headers matching panel [3] style
		assert.ok(plain.includes("▾ ● emil (1)"), "should render emil group header with expanded caret and count");
		assert.ok(plain.includes("▾ ● pstack (2)"), "should render pstack group header with expanded caret and count");
		assert.ok(plain.includes("Group (^S)"), "should default to Group sort mode");
		// Verify terminal-native ANSI color coding from groupColor is emitted
		const rawJoined = rawLines.join("\n");
		assert.ok(rawJoined.includes("\x1b[36m"), "should emit cyan ANSI color for emil group");
		assert.ok(rawJoined.includes("\x1b[35m"), "should emit magenta ANSI color for pstack group");
		// Verify emil appears before pstack in group sort
		assert.ok(plain.indexOf("● emil") < plain.indexOf("● pstack"));

		// Clicking the pstack group header collapses pstack (coherent with [3] Skills) and focuses Skill Group summary
		const pstackHeaderY = rawLines.findIndex((l) => stripAnsi(l).includes("▾ ● pstack (2)"));
		assert.ok(pstackHeaderY >= 0, "pstack group header should be rendered");
		modal.handleMouse({ type: "click", button: "left", x: 30, y: pstackHeaderY });
		assert.equal(modal.isSkillGroupCollapsed("pstack"), true, "clicking group header should collapse it");
		assert.equal(modal.getSelectedSkillGroup(), "pstack");
		const collapsedLeft = renderRaw().map((l) => stripAnsi(l).slice(0, 44)).join("\n");
		assert.ok(collapsedLeft.includes("▸ ● pstack (2)"), "collapsed header should show right caret");
		assert.equal(collapsedLeft.includes("diagnosing-bugs"), false, "collapsed group hides its skills from left pane");
		const collapsedAll = stripAnsi(renderRaw().join("\n"));
		assert.ok(collapsedAll.includes("Skill Group · pstack"), "right panel shows Skill Group summary card");

		// Ctrl+G on focused pstack header cycles pstack skills: off -> visible -> on
		modal.handleInput("\x07"); // Ctrl+G -> all pstack visible
		assert.equal(modal.getSkillPickerState("diagnosing-bugs"), "visible");
		assert.equal(modal.getSkillPickerState("grill-me"), "visible");
		modal.handleInput("\x07"); // Ctrl+G -> all pstack on (injected)
		assert.equal(modal.getSkillPickerState("diagnosing-bugs"), "on");
		assert.equal(modal.getSkillPickerState("grill-me"), "on");
		const afterGroupOn = stripAnsi(renderRaw().join("\n"));
		assert.ok(afterGroupOn.includes("2●"), "pstack header should show 2● injected count");

		// Expand pstack via Space on focused header, then cycle emil to visible via Ctrl+G
		modal.handleInput(" ");
		assert.equal(modal.isSkillGroupCollapsed("pstack"), false, "Space on focused header expands group");
		modal.handleInput("\x1b[A"); // move up to animate (group emil)
		modal.handleInput("\x07"); // Ctrl+G -> emil visible
		assert.equal(modal.getSkillPickerState("animate"), "visible");

		// Ctrl+S switches to Alphabetical [A-Z] view while keeping colored group tags
		modal.handleInput("\x13"); // Ctrl+S
		modal.handleInput("\x1b[B"); // move cursor off animate so both emil & pstack unselected rows render colors
		const alphaRaw = renderRaw().join("\n");
		const alphaPlain = stripAnsi(alphaRaw);
		assert.ok(alphaPlain.includes("A-Z (^S)"), "Ctrl+S should switch to A-Z sort");
		assert.ok(!alphaPlain.includes("▾ ● pstack (2)"), "A-Z view should not show group header rows");
		assert.ok(alphaRaw.includes("\x1b[35m") && alphaRaw.includes("\x1b[36m"), "A-Z view should retain group colors");

		modal.handleInput("\r"); // apply
		assert.deepEqual(modal.getDraft().skills, ["diagnosing-bugs", "grill-me"]);
		assert.deepEqual(modal.getDraft().visibleSkills, ["animate"]);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("Unified @ fuzzy finder surfaces subagent presets, hidden skills, and files together without cross-interference", () => {
	const root = mkdtempSync(join(tmpdir(), "lazypi-unified-at-all3-"));
	try {
		mkdirSync(join(root, "src"), { recursive: true });
		writeFileSync(join(root, "src", "app.ts"), "export const ok = true;\n");
		writeFileSync(join(root, "README.md"), "# Test\n");

		const presets: SubagentPreset[] = [
			{
				name: "reviewer",
				model: "antigravity/gemini-4-neon",
				thinking: "high",
				skills: ["grill-me"],
				tools: ["read"],
				mcpServers: [],
				scope: "project",
			},
		];
		const skills = [
			{
				id: "skill:grill-me",
				name: "grill-me",
				description: "Relentless design interview",
				scope: "global" as const,
				source: "pstack",
				filePath: join(root, "grill-me", "SKILL.md"),
				enabled: false,
				state: "model-disabled" as const,
				stateSource: "global" as const,
				group: "pstack",
				groupColor: "\x1b[35m",
			},
			{
				id: "skill:secret-perf",
				name: "secret-perf",
				description: "Hidden perf audit",
				scope: "project" as const,
				source: "local",
				filePath: join(root, "secret-perf", "SKILL.md"),
				enabled: false,
				state: "disabled" as const,
				stateSource: "project" as const,
				group: "local",
				groupColor: "\x1b[36m",
			},
		];

		const engine = new FuzzyCommandEngine({
			getCommands: () => [],
			getModels: () => [],
			getCheckpoints: () => [],
			getPresets: () => presets,
			getSkills: () => skills,
			getCwd: () => root,
		});

		// 1. Bare "@" returns ALL THREE: presets, workspace files/dirs, AND hidden skills
		const bareHits = engine.searchAtReferences("@", 10);
		assert.ok(bareHits.some((h) => h.kind === "preset" && h.value === "@reviewer"), "bare @ should show presets");
		assert.ok(bareHits.some((h) => h.kind === "dir" || h.kind === "file"), "bare @ should show files/folders");
		assert.ok(
			bareHits.some((h) => h.kind === "skill" && h.value === "@skill:grill-me"),
			"bare @ should show hidden skills",
		);

		// 2. "@skill:" filters strictly to skills (including model-disabled and disabled)
		const skillOnly = engine.searchAtReferences("@skill:", 10);
		assert.equal(skillOnly.length, 2);
		assert.ok(skillOnly.every((h) => h.kind === "skill"));

		// 3. "@src/" stays strictly file/folder path-scoped
		const pathOnly = engine.searchAtReferences("@src/", 10);
		assert.ok(pathOnly.length > 0 && pathOnly.every((h) => h.kind === "file" || h.kind === "dir"));
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("PresetsModalController skills picker renders full adjacent SKILL.md panel with live preview, scrolling, focus toggle, and narrow fallback", () => {
	const root = mkdtempSync(join(tmpdir(), "lazypi-preset-skill-preview-"));
	try {
		const longSkillPath = join(root, "formal-verify", "SKILL.md");
		mkdirSync(join(root, "formal-verify"), { recursive: true });
		writeFileSync(
			longSkillPath,
			[
				"---",
				"name: create-formal-verification-skill",
				"description: Frontmatter summary that should be stripped",
				"---",
				"# Formal Verification Guide",
				"",
				"Verify critical state machines before shipping.",
				"",
				...Array.from(
					{ length: 28 },
					(_, i) => `- Step ${i + 1}: verify invariant #${i + 1} across all transitions.`,
				),
				"",
				"END_OF_FULL_SKILL_CONTENT_MARKER",
			].join("\n"),
			"utf8",
		);

		const store = new SubagentPresetStore({ cwd: root, agentDir: join(root, "agent") });
		const modal = new PresetsModalController({
			store,
			getAvailableModels: () => [],
			getAvailableSkills: () => [
				{
					name: "animate",
					description: "Build fluid UI animations",
					group: "emil",
					groupColor: "\x1b[36m",
					content: "---\nname: animate\n---\n# Animate\n\nINLINE_SKILL_BODY_MARKER\n",
					enabled: false,
					state: "disabled",
				},
				{
					name: "create-formal-verification-skill",
					description: "Generate a formal verification skill for critical invariants",
					group: "pstack",
					groupColor: "\x1b[35m",
					filePath: longSkillPath,
					enabled: true,
					state: "enabled",
				},
				{
					name: "missing-file-skill",
					description: "Skill whose file no longer exists",
					group: "z-missing",
					filePath: join(root, "does-not-exist", "SKILL.md"),
					enabled: true,
					state: "enabled",
				},
			],
			getAvailableTools: () => [],
			getAvailableMcpServers: () => [],
		});

		const renderAt = (w: number, h: number): { raw: string[]; plain: string } => {
			const screen = Array.from({ length: h }, () => " ".repeat(w));
			modal.composite(screen, w, h, true);
			return { raw: screen, plain: stripAnsi(screen.join("\n")) };
		};

		modal.open();
		modal.handleInput("n");
		assert.equal(renderAt(118, 26).plain.includes("▶"), false, "Presets form should omit redundant ▶ arrows alongside accent+bold");
		for (let i = 0; i < 4; i++) modal.handleInput("\t");
		assert.equal(modal.getFormField(), "skills");
		modal.handleInput("\r");
		assert.equal(modal.getView(), "picker");
		assert.equal(modal.getPickerKind(), "skills");
		assert.equal(modal.getPickerFocus(), "list");

		// 1. First skill ("animate" under group "emil") renders inline content with frontmatter stripped
		let snap = renderAt(118, 26);
		assert.ok(snap.plain.includes("SKILL.md · animate"), "adjacent right panel should show active skill title");
		assert.ok(snap.plain.includes("INLINE_SKILL_BODY_MARKER"), "adjacent panel should render skill body");
		assert.ok(!snap.plain.includes("name: animate"), "YAML frontmatter should be stripped");
		assert.ok(
			!/\x1b\[48;[25];/.test(snap.raw.join("\n")),
			"adjacent skill preview must not emit forced RGB/256 backgrounds",
		);

		// 2. Navigate down past pstack group header to file-backed skill ("create-formal-verification-skill")
		modal.handleInput("\x1b[B"); // pstack group header
		assert.equal(modal.getSelectedSkillGroup(), "pstack");
		modal.handleInput("\x1b[B"); // create-formal-verification-skill
		snap = renderAt(118, 26);
		assert.ok(snap.plain.includes("SKILL.md · create-formal-verification-skill"));
		assert.ok(snap.plain.includes("Formal Verification Guide"));
		assert.ok(!snap.plain.includes("Frontmatter summary that should be stripped"));
		assert.ok(snap.plain.includes("Tab read · 0%"), "long skill should advertise scroll progress");

		// 3. Peek-scroll from list focus using PageDown & Shift+Down without leaving list focus
		modal.handleInput("\x1b[6~"); // PageDown
		assert.equal(modal.getPickerFocus(), "list");
		const afterPgDn = modal.getSkillPreviewScroll();
		assert.ok(afterPgDn > 0, "PageDown should scroll adjacent preview from list focus");
		modal.handleInput("\x1b[1;2B"); // Shift+Down
		assert.ok(modal.getSkillPreviewScroll() > afterPgDn, "Shift+Down should peek-scroll preview");

		// 4. Tab focuses preview pane; left row switches to accent+bold without redundant ▌ marker; G scrolls to very end of file
		modal.handleInput("\t");
		assert.equal(modal.getPickerFocus(), "preview");
		modal.handleInput("G");
		snap = renderAt(118, 26);
		assert.equal(snap.plain.includes("▌"), false, "left list should omit redundant ▌ marker while preview is focused");
		assert.ok(snap.raw.join("\n").includes("\x1b[33m\x1b[1m"), "left list should keep accent+bold highlight while preview is focused");
		assert.ok(
			snap.plain.includes("END_OF_FULL_SKILL_CONTENT_MARKER"),
			"scrolling to bottom should reach the very end of SKILL.md",
		);
		assert.ok(snap.plain.includes("Esc list · 100%"), "bottom indicator should show 100%");

		// 5. Space in preview focus cycles 3-state (off -> visible -> on); g returns to top showing active preset mode pills
		modal.handleInput(" "); // off -> visible
		assert.equal(modal.getSkillPickerState("create-formal-verification-skill"), "visible");
		modal.handleInput(" "); // visible -> on (injected)
		assert.equal(modal.getSkillPickerState("create-formal-verification-skill"), "on");
		modal.handleInput("g");
		assert.equal(modal.getSkillPreviewScroll(), 0);
		snap = renderAt(118, 26);
		assert.ok(snap.plain.includes("● On (injected)"), "Space twice in preview should set skill to On (injected)");

		// 6. Esc in preview focus returns to list without closing picker
		modal.handleInput("\x1b");
		assert.equal(modal.getView(), "picker");
		assert.equal(modal.getPickerFocus(), "list");

		// 7. Mouse wheel over right pane scrolls preview; clicking right pane focuses preview; clicking sort pill returns to list
		const rightX = 80;
		const midY = 12;
		modal.handleMouse({ type: "wheel", wheelDelta: 1, x: rightX, y: midY });
		assert.ok(modal.getSkillPreviewScroll() > 0, "mouse wheel over preview should scroll content");
		modal.handleMouse({ type: "click", button: "left", x: rightX, y: midY });
		assert.equal(modal.getPickerFocus(), "preview", "clicking right panel should focus preview");
		const sortY = snap.raw.findIndex((l) => stripAnsi(l).includes("Group (^S)"));
		const sortX = stripAnsi(snap.raw[sortY]!).indexOf("Group (^S)") + 2;
		modal.handleMouse({ type: "click", button: "left", x: sortX, y: sortY });
		assert.equal(modal.getPickerFocus(), "list", "clicking left toolbar should return focus to list");

		// Switch back to Group sort so cursor order is predictable, then verify moving cursor resets scroll & handles missing file
		modal.handleInput("\x13"); // Ctrl+S -> group (lands on animate)
		modal.handleInput("\x1b[B"); // pstack header
		modal.handleInput("\x1b[B"); // create-formal-verification-skill
		modal.handleInput("\x1b[6~"); // scroll down
		assert.ok(modal.getSkillPreviewScroll() > 0);
		modal.handleInput("\x1b[B"); // z-missing header
		modal.handleInput("\x1b[B"); // missing-file-skill
		snap = renderAt(118, 26);
		assert.equal(modal.getSkillPreviewScroll(), 0, "switching skills must reset preview scroll to 0");
		assert.ok(snap.plain.includes("(Could not read skill file)"), "missing SKILL.md should show clean fallback");

		// 8. Minimum split width (88 cols): left footer stays intact (no truncated Esc) and 3-state pills stay visible
		modal.handleInput("\x1b[A"); // z-missing header
		modal.handleInput("\x1b[A"); // back to create-formal-verification-skill (on)
		snap = renderAt(88, 24);
		assert.ok(snap.plain.includes("Apply (Enter) · Esc"), "88-col split footer should keep Apply · Esc intact");
		assert.ok(snap.plain.includes("● On"), "88-col preview should keep 3-state mode pills intact");

		// 9. Narrow terminal fallback (< 88 cols): single-pane picker, Tab does not trap focus in hidden preview
		snap = renderAt(76, 22);
		assert.ok(!snap.plain.includes("SKILL.md · "), "narrow terminal should fall back to single-pane picker");
		assert.ok(snap.plain.includes("Apply (Enter) · Cancel (Esc)"));
		assert.equal(modal.getPickerFocus(), "list");
		modal.handleInput("\t");
		assert.equal(modal.getPickerFocus(), "list", "Tab on narrow single-pane picker must not focus hidden preview");

		// Apply selected skill and verify it persisted into the preset draft
		modal.handleInput("\r");
		assert.equal(modal.getView(), "form");
		assert.deepEqual(modal.getDraft().skills, ["create-formal-verification-skill"]);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("PresetsModalController item 11 fixes: narrow fit, short form scroll + hit clipping, 7-level thinking pills at 80 cols, and Edit delete confirmation", () => {
	const root = mkdtempSync(join(tmpdir(), "lazypi-presets-item11-"));
	try {
		const projectDir = join(root, "proj");
		mkdirSync(projectDir, { recursive: true });
		const store = new SubagentPresetStore({ cwd: projectDir, agentDir: join(root, "agent") });
		store.savePreset({
			name: "auditor",
			model: "claude-code/claude-opus-5",
			thinking: "high",
			skills: [],
			tools: [],
			mcpServers: [],
			systemPrompt: "Check everything",
			scope: "project",
		});

		const modal = new PresetsModalController({
			store,
			getAvailableModels: () => [
				{
					provider: "claude-code",
					id: "claude-opus-5",
					fullId: "claude-code/claude-opus-5",
					name: "Claude Opus 5",
					reasoning: true,
					supportedThinkingLevels: ["off", "minimal", "low", "medium", "high", "xhigh", "max"],
				},
			],
			getAvailableSkills: () => [],
			getAvailableTools: () => [],
			getAvailableMcpServers: () => [],
			onToast() {},
		});

		const renderAt = (w: number, h: number) => {
			const screen = Array.from({ length: h }, () => " ".repeat(w));
			modal.composite(screen, w, h, true);
			return { raw: screen, plain: stripAnsi(screen.join("\n")) };
		};

		modal.open();
		modal.handleInput("\r"); // open Edit form for @auditor
		assert.equal(modal.getView(), "form");

		// 1. Narrow 40x16 terminal: modal must fit within 40 cols and NOT leak button hits below modal
		const narrow40 = renderAt(40, 16);
		for (const line of narrow40.raw) {
			assert.ok(visibleWidth(line) <= 40, `narrow modal line overflowed 40 cols: ${stripAnsi(line)}`);
		}
		// Clicking the bottom workspace row (y=15) closes modal (outside click) instead of triggering hidden Save/Delete
		modal.handleMouse({ type: "click", button: "left", x: 10, y: 15 });
		assert.equal(modal.isOpen(), false, "clicking outside short modal must close it, not hit leaked form buttons");
		assert.ok(store.getByName("auditor"), "leaked Delete hit must not delete preset");

		// 2. 80-col terminal: all 7 thinking levels including 'max' must render intact without clipping
		modal.open();
		modal.handleInput("\r");
		const wide80 = renderAt(80, 24);
		const thinkLine = wide80.raw.map(stripAnsi).find((l) => l.includes("Thinking")) ?? "";
		assert.ok(
			thinkLine.includes("off") && thinkLine.includes("xhigh") && thinkLine.includes("max"),
			`7-level Thinking pills must not clip 'max' at 80 cols: ${thinkLine}`,
		);

		// 3. Edit form Delete requires inline confirmation (n cancels, y deletes)
		// Move to actions -> Delete button (index 2)
		for (let i = 0; i < 8; i++) modal.handleInput("\t");
		modal.handleInput("l"); // Cancel
		modal.handleInput("l"); // Delete
		modal.handleInput("\r"); // Trigger inline confirm (must NOT delete yet!)
		assert.ok(store.getByName("auditor"), "pressing Enter on Delete in Edit form must ask confirmation first");
		const confirmFrame = renderAt(80, 24).plain;
		assert.ok(confirmFrame.includes("Delete @auditor?") && confirmFrame.includes("Delete (y)"));

		// Press 'n' -> cancels delete and stays in Edit form
		modal.handleInput("n");
		assert.ok(store.getByName("auditor"));
		assert.equal(modal.getView(), "form");

		// Trigger Delete again and press 'y' -> deletes preset
		modal.handleInput("\r");
		modal.handleInput("y");
		assert.equal(store.getByName("auditor"), undefined, "confirming with y must delete preset");
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("Presets 3-state skills (off / visible / on injected) persist disjointly, format injected vs visible blocks, and support collapsible groups + clickable mode pills", () => {
	const root = mkdtempSync(join(tmpdir(), "lazypi-preset-3state-"));
	try {
		const skillDir = join(root, "skills", "aws-s3");
		mkdirSync(skillDir, { recursive: true });
		const s3Path = join(skillDir, "SKILL.md");
		writeFileSync(
			s3Path,
			"---\nname: aws-s3\ndescription: S3 storage helper\n---\n# S3 Rules\nAlways enable bucket encryption.\n",
			"utf8",
		);
		const iamPath = join(root, "skills", "aws-iam", "SKILL.md");
		mkdirSync(join(root, "skills", "aws-iam"), { recursive: true });
		writeFileSync(
			iamPath,
			"---\nname: aws-iam\ndescription: IAM helper\n---\n# IAM Rules\nUse least privilege.\n",
			"utf8",
		);

		const store = new SubagentPresetStore({ cwd: root, agentDir: join(root, "agent") });
		const persistedCollapsed: string[][] = [];
		const availableSkills = [
			{
				name: "aws-iam",
				description: "IAM helper",
				filePath: iamPath,
				group: "aws",
				groupColor: "\x1b[36m",
				enabled: true,
				state: "enabled" as const,
			},
			{
				name: "aws-s3",
				description: "S3 storage helper",
				filePath: s3Path,
				group: "aws",
				groupColor: "\x1b[36m",
				enabled: true,
				state: "enabled" as const,
			},
			{
				name: "impeccable",
				description: "Design craft",
				group: "design",
				groupColor: "\x1b[35m",
				enabled: true,
				state: "enabled" as const,
				content: "# Design\nBe crisp.",
			},
		];

		const modal = new PresetsModalController({
			store,
			getAvailableModels: () => [],
			getAvailableSkills: () => availableSkills,
			getAvailableTools: () => [],
			getAvailableMcpServers: () => [],
			onCollapsedSkillGroupsChange: (groups) => persistedCollapsed.push([...groups]),
		});

		const renderAt = (w = 114, h = 22) => {
			const screen = Array.from({ length: h }, () => " ".repeat(w));
			modal.composite(screen, w, h, true);
			return { raw: screen, plain: stripAnsi(screen.join("\n")) };
		};

		// Open Create form -> name "cloud-ops" -> Skills picker
		modal.open("new");
		for (const ch of "cloud-ops") modal.handleInput(ch);
		for (let i = 0; i < 4; i++) modal.handleInput("\t");
		assert.equal(modal.getFormField(), "skills");
		modal.handleInput("\r");

		// 1. Click "Visible" pill in right preview for aws-iam, then navigate to aws-s3 and click "On (injected)" pill
		let snap = renderAt();
		const pillRowY = snap.raw.findIndex((l) => stripAnsi(l).includes("○ Off") && stripAnsi(l).includes("Visible"));
		assert.ok(pillRowY >= 0, "right preview should render clickable Off / Visible / On pills");
		const visX = stripAnsi(snap.raw[pillRowY]!).indexOf("Visible") + 1;
		modal.handleMouse({ type: "click", button: "left", x: visX, y: pillRowY });
		assert.equal(modal.getSkillPickerState("aws-iam"), "visible");

		modal.handleInput("\x1b[B"); // aws-s3
		snap = renderAt();
		const onX = stripAnsi(snap.raw[pillRowY]!).indexOf("On (injected)") + 1;
		modal.handleMouse({ type: "click", button: "left", x: onX, y: pillRowY });
		assert.equal(modal.getSkillPickerState("aws-s3"), "on");

		// 2. Left arrow collapses current skill's group ("aws") and syncs collapsed callback; search auto-expands it
		modal.handleInput("\x1b[D"); // Left -> collapses aws, lands on aws header
		assert.equal(modal.isSkillGroupCollapsed("aws"), true);
		assert.equal(modal.getSelectedSkillGroup(), "aws");
		assert.deepEqual(persistedCollapsed.at(-1), ["aws"]);

		// Typing "s3" temporarily reveals aws-s3 even while aws is collapsed
		modal.handleInput("s");
		modal.handleInput("3");
		snap = renderAt();
		const leftCol = snap.raw.map((l) => stripAnsi(l).slice(0, 42)).join("\n");
		assert.ok(leftCol.includes("aws-s3"), "active search should auto-expand matching collapsed group");
		modal.handleInput("\x15"); // Ctrl+U clears search -> aws returns to collapsed
		snap = renderAt();
		const leftAfterClear = snap.raw.map((l) => stripAnsi(l).slice(0, 42)).join("\n");
		assert.ok(leftAfterClear.includes("▸ ● aws (2)"));
		assert.equal(leftAfterClear.includes("aws-s3"), false);

		// 3. Ctrl+E collapses all groups, and Ctrl+E again expands all groups
		modal.handleInput("\x05"); // Ctrl+E -> collapse all
		assert.deepEqual(modal.getCollapsedSkillGroups(), ["aws", "design"]);
		modal.handleInput("\x05"); // Ctrl+E -> expand all
		assert.deepEqual(modal.getCollapsedSkillGroups(), []);

		// 4. Apply picker -> verify form summary & save/reload persistence (disjoint skills vs visibleSkills)
		modal.handleInput("\r"); // Apply
		assert.equal(modal.getView(), "form");
		assert.deepEqual(modal.getDraft().skills, ["aws-s3"]);
		assert.deepEqual(modal.getDraft().visibleSkills, ["aws-iam"]);
		const formPlain = renderAt().plain;
		assert.ok(formPlain.includes("● 1 on") && formPlain.includes("1 visible"), "form should summarize both on and visible skill counts");

		// Save preset (Tab from skills -> tools -> mcp -> systemPrompt -> actions -> Enter)
		for (let i = 0; i < 4; i++) modal.handleInput("\t");
		modal.handleInput("\r");
		assert.equal(modal.getView(), "list");

		const reloadedStore = new SubagentPresetStore({ cwd: root, agentDir: join(root, "agent") });
		const saved = reloadedStore.getByName("cloud-ops");
		assert.ok(saved);
		assert.deepEqual(saved!.skills, ["aws-s3"]);
		assert.deepEqual(saved!.visibleSkills, ["aws-iam"]);

		// 5. formatPresetContextBlock injects full SKILL.md body for "on" skills and catalog-only line for "visible" skills
		const block = formatPresetContextBlock([saved!], [], availableSkills);
		assert.ok(block.includes('skills="aws-s3"'));
		assert.ok(block.includes('visibleSkills="aws-iam"'));
		assert.ok(block.includes("Always enable bucket encryption."), "on skill SKILL.md body must be directly injected");
		assert.ok(block.includes("visibleSkills (available to read on demand):"), "visible skills listed in catalog");
		assert.ok(block.includes("- aws-iam: IAM helper"), "visible skill catalog includes description");
		assert.equal(block.includes("Use least privilege."), false, "visible-only skill body must NOT be directly injected");

		// 6. Disjointness guard: if a skill is passed in both skills and visibleSkills, "on" wins cleanly
		const disjointRes = store.savePreset({
			name: "disjoint-check",
			model: "",
			thinking: "low",
			skills: ["aws-s3"],
			visibleSkills: ["aws-s3", "aws-iam"],
			tools: [],
			mcpServers: [],
		});
		assert.equal(disjointRes.ok, true);
		if (disjointRes.ok) {
			assert.deepEqual(disjointRes.preset.skills, ["aws-s3"]);
			assert.deepEqual(disjointRes.preset.visibleSkills, ["aws-iam"]);
		}
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("PresetsModalController supports in-place preset apply confirm box, cache-impact preview, Esc cancel, and revert", () => {
	const root = mkdtempSync(join(tmpdir(), "lazypi-presets-apply-"));
	try {
		const store = new SubagentPresetStore({ cwd: root, agentDir: join(root, "agent") });
		store.savePreset({
			name: "architect",
			model: "anthropic/claude-opus-4-6",
			thinking: "high",
			skills: ["arch-skill"],
			tools: ["read", "edit"],
			mcpServers: [],
			systemPrompt: "Think in systems.",
			scope: "project",
		});

		let appliedName: string | undefined;
		let applyCalls = 0;
		let revertCalls = 0;
		const toasts: string[] = [];

		const modal = new PresetsModalController({
			store,
			getAvailableModels: () => [
				{
					provider: "anthropic",
					id: "claude-sonnet-4-6",
					fullId: "anthropic/claude-sonnet-4-6",
					name: "Claude Sonnet 4.6",
					reasoning: true,
					supportedThinking: ["off", "low", "medium", "high"],
				},
				{
					provider: "anthropic",
					id: "claude-opus-4-6",
					fullId: "anthropic/claude-opus-4-6",
					name: "Claude Opus 4.6",
					reasoning: true,
					supportedThinking: ["off", "low", "medium", "high", "max"],
				},
			],
			getAvailableSkills: () => [],
			getAvailableTools: () => [],
			getAvailableMcpServers: () => [],
			getCurrentSessionState: () => ({
				model: "anthropic/claude-sonnet-4-6",
				thinking: "medium",
				skills: [],
				visibleSkills: [],
				tools: ["read"],
				mcpServers: [],
			}),
			getAppliedPresetName: () => appliedName,
			onApplyPresetInPlace: (preset) => {
				applyCalls++;
				appliedName = preset.name;
				return { applied: true, message: `Applied @${preset.name}` };
			},
			onRevertAppliedPreset: () => {
				revertCalls++;
				appliedName = undefined;
				return { reverted: true, message: "Reverted preset" };
			},
			showToast: (msg) => toasts.push(msg),
		});

		const renderScreen = (w = 96, h = 26) => {
			const screen = Array.from({ length: h }, () => " ".repeat(w));
			modal.composite(screen, w, h);
			return { raw: screen, plain: screen.map(stripAnsi).join("\n") };
		};

		modal.open();
		const listBefore = renderScreen();
		assert.ok(listBefore.plain.includes("[a] Apply in-place"), "list toolbar should show [a] Apply in-place");
		assert.equal(listBefore.plain.includes("[active]"), false);

		// Press 'a' -> opens apply-confirm view with cache-impact preview
		modal.handleInput("a");
		assert.equal(modal.getView(), "apply-confirm");
		const confirmView = renderScreen();
		assert.ok(confirmView.plain.includes("Apply Preset @architect"), "confirm box title should show preset name");
		assert.ok(confirmView.plain.includes("CACHE BUST"), "confirm box should preview cache bust impact");
		assert.equal(/\x1b\[48;(2|5);/.test(confirmView.raw.join("\n")), false, "confirm box must use zero forced RGB backgrounds");

		// Press Esc -> cancels and returns to list without applying
		modal.handleInput("\x1b");
		assert.equal(modal.getView(), "list");
		assert.equal(applyCalls, 0);

		// Press 'a' then Enter -> applies preset in-place and shows toast
		modal.handleInput("a");
		assert.equal(modal.getView(), "apply-confirm");
		modal.handleInput("\r");
		assert.equal(modal.getView(), "list");
		assert.equal(applyCalls, 1);
		assert.equal(appliedName, "architect");
		assert.ok(toasts.includes("Applied @architect"));

		// List view now shows [active] indicator
		const listActive = renderScreen();
		assert.ok(listActive.plain.includes("[active]"), "active preset should display [active] badge");

		// Press 'a' then 'r' inside confirm view -> reverts active override
		modal.handleInput("a");
		assert.equal(modal.getView(), "apply-confirm");
		modal.handleInput("r");
		assert.equal(modal.getView(), "list");
		assert.equal(revertCalls, 1);
		assert.equal(appliedName, undefined);
		assert.ok(toasts.includes("Reverted preset"));

		// Re-apply then press Shift+R in list view -> reverts active override
		modal.handleInput("a");
		modal.handleInput("\r");
		assert.equal(appliedName, "architect");
		modal.handleInput("R");
		assert.equal(revertCalls, 2);
		assert.equal(appliedName, undefined);

		// Uppercase 'R' also reverts inside apply-confirm
		modal.handleInput("a");
		modal.handleInput("\r");
		assert.equal(appliedName, "architect");
		modal.handleInput("a");
		assert.equal(modal.getView(), "apply-confirm");
		modal.handleInput("R");
		assert.equal(modal.getView(), "list");
		assert.equal(revertCalls, 3);
		assert.equal(appliedName, undefined);

		// Close/reopen from apply-confirm resets view and stale confirm state cleanly
		modal.handleInput("a");
		assert.equal(modal.getView(), "apply-confirm");
		modal.close();
		assert.equal(modal.getView(), "list");
		modal.open();
		assert.equal(modal.getView(), "list");

		// Clicking outside modal while in apply-confirm closes and resets cleanly
		modal.handleInput("a");
		assert.equal(modal.getView(), "apply-confirm");
		renderScreen(96, 26);
		modal.handleMouse({ type: "click", button: "left", x: 0, y: 0 });
		assert.equal(modal.isOpen(), false);
		assert.equal(modal.getView(), "list");

		// Narrow 50-col toolbar hitRegions never exceed modal bounds or overlap right counter
		modal.open();
		renderScreen(50, 22);
		const bounds = (modal as unknown as { modalBounds?: { x: number; y: number; width: number; height: number } }).modalBounds;
		const regions = (modal as unknown as { hitRegions: Array<{ x: number; y: number; width: number; height: number }> }).hitRegions;
		assert.ok(bounds, "modalBounds should be set after composite");
		const toolbarY = bounds!.y + 1;
		const rightCounterWidth = "1 preset".length + 1;
		const maxToolbarX = bounds!.x + 1 + (bounds!.width - 2) - rightCounterWidth;
		for (const r of regions) {
			assert.ok(r.x >= bounds!.x, "hitRegion x must stay inside modal left border");
			assert.ok(r.x + r.width <= bounds!.x + bounds!.width, "hitRegion must not exceed modal right border");
			if (r.y === toolbarY) {
				assert.ok(r.x + r.width <= maxToolbarX, "toolbar hitRegion must not overlap right counter");
			}
		}

		// Empty list + 'a' when onApplyPresetInPlace is wired shows toast instead of opening create form
		store.deletePreset("architect", "project");
		modal.open();
		modal.handleInput("a");
		assert.equal(modal.getView(), "list");
		assert.ok(toasts.includes("No preset selected to apply"));
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});
