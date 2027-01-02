import assert from "node:assert/strict";
import { mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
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
import { assertNoForcedRgb, assertViewportBounds, defaultSessionMeta, noopCallbacks, stripAnsi, waitFor, withAgentDir, withTempDir } from "./test-helpers.ts";

const makeWorkspace = (root: string) => {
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
	return { cwd, agentDir };
};

const renderModal = (modal: PresetsModalController, w = 110, h = 32, dim?: boolean) => {
	const raw = Array.from({ length: h }, () => " ".repeat(w));
	if (dim === undefined) modal.composite(raw, w, h);
	else modal.composite(raw, w, h, dim);
	return { raw, lines: raw.map(stripAnsi), plain: stripAnsi(raw.join("\n")) };
};

const keys = (modal: PresetsModalController, seq: string | readonly string[]) => {
	for (const k of seq) modal.handleInput(k);
};

const makePresetModal = (cwd: string, agentDir: string, overrides: Partial<ConstructorParameters<typeof PresetsModalController>[0]> = {}) => {
	const store = overrides.store ?? new SubagentPresetStore({ cwd, agentDir });
	const modal = new PresetsModalController({
		store,
		getAvailableModels: () => [],
		getAvailableSkills: () => [],
		getAvailableTools: () => [],
		getAvailableMcpServers: () => [],
		...overrides,
	});
	return { store, modal };
};

test("SubagentPresetStore CRUD, validation, scope override, atomic writes, BOM, and thinking clamping", () =>
	withTempDir("lazypi-presets-", (root) => {
		const { cwd, agentDir } = makeWorkspace(root);
		const store = new SubagentPresetStore({ cwd, agentDir });
		assert.deepEqual(store.getAll(), []);

		for (const [name, existing, current, ok] of [
			["", [], undefined, false], ["Reviewer", [], undefined, false], ["bad/name", [], undefined, false],
			["bad.name", [], undefined, false], ["bad name", [], undefined, false], ["-leading-dash", [], undefined, false],
			["a".repeat(41), [], undefined, false], ["fast-scout_1", [], undefined, true],
			["reviewer", ["reviewer"], undefined, false], ["reviewer", ["reviewer"], "reviewer", true],
		] as const) assert.equal(validatePresetName(name, [...existing], current).ok, ok, name);

		const base = { name: "reviewer", model: "antigravity/claude-sonnet-5-5", thinking: "medium" as const, skills: ["code-review"], tools: ["read", "bash"], mcpServers: [] as string[] };
		assert.equal(store.savePreset({ ...base, scope: "global" }, { scope: "global" }).ok, true);
		assert.equal(store.getByName("reviewer")?.scope, "global");
		assert.equal(store.savePreset({ ...base, model: "antigravity/claude-opus-5-5", thinking: "high", skills: [], tools: [], scope: "global" }, { scope: "global" }).ok, false);
		assert.equal(store.savePreset({ ...base, model: "antigravity/claude-opus-5-5", thinking: "high", skills: ["code-review", "security"], tools: ["read"], mcpServers: ["github"], scope: "project" }, { scope: "project" }).ok, true);
		assert.deepEqual([store.getByName("reviewer")?.scope, store.getByName("reviewer")?.model], ["project", "antigravity/claude-opus-5-5"]);

		const projDir = join(cwd, ".pi", "lazypi");
		assert.deepEqual(readdirSync(projDir), ["presets.json"]);
		const reloaded = new SubagentPresetStore({ cwd, agentDir });
		assert.equal(reloaded.getAll().length, 1);
		assert.deepEqual(reloaded.getByName("reviewer")?.skills, ["code-review", "security"]);
		assert.deepEqual(reloaded.getByName("reviewer")?.mcpServers, ["github"]);

		assert.equal(reloaded.savePreset({ ...base, name: "sec-reviewer", model: "antigravity/claude-opus-5-5", thinking: "high", tools: ["read"], mcpServers: ["github"], scope: "project" }, { originalName: "reviewer", originalScope: "project", scope: "project" }).ok, true);
		assert.deepEqual([reloaded.getByName("sec-reviewer")?.scope, reloaded.getByName("reviewer")?.scope], ["project", "global"]);
		assert.equal(reloaded.deletePreset("sec-reviewer", "project"), true);
		assert.equal(reloaded.getByName("sec-reviewer"), undefined);

		writeFileSync(join(projDir, "presets.json"), "{ invalid json", "utf8");
		reloaded.reload();
		assert.equal(reloaded.getByName("reviewer")?.scope, "global");

		writeFileSync(join(projDir, "presets.json"), `\uFEFF${JSON.stringify({ version: 1, presets: [{ name: "bom-agent", model: "openai/gpt-5", thinking: "low", skills: [], tools: [], mcpServers: [] }] })}`, "utf8");
		reloaded.reload();
		assert.equal(reloaded.getByName("bom-agent")?.model, "openai/gpt-5");

		for (const [model, expectedLevels, clamps] of [
			[{ provider: "antigravity", id: "gemini-pro-orchestrator", reasoning: false }, ["off"], [["high", "off"]]],
			[{ provider: "antigravity", id: "claude-opus-5-5", reasoning: true, thinkingLevelMap: { off: null, minimal: null, low: "low", medium: "medium", high: "high", xhigh: null, max: null } }, ["low", "medium", "high"], [["xhigh", "high"], ["max", "high"], ["off", "low"], ["medium", "medium"]]],
			[{ provider: "claude-code", id: "claude-sonnet-5", reasoning: true, thinkingLevelMap: { xhigh: "xhigh", max: "max" } }, ["off", "minimal", "low", "medium", "high", "xhigh", "max"], []],
			[{ provider: "claude-code", id: "claude-fable-5-2", reasoning: true, thinkingLevelMap: { xhigh: "xhigh", max: "max", off: null } }, ["minimal", "low", "medium", "high", "xhigh", "max"], []],
			[{ provider: "claude-code", id: "claude-haiku-4-5-20251001", reasoning: true }, ["off", "minimal", "low", "medium", "high"], []],
		] as const) {
			const opt = toPresetModelOption(model as never);
			assert.deepEqual(opt.supportedThinkingLevels, expectedLevels);
			for (const [input, out] of clamps) assert.equal(clampThinkingLevel(input, opt.supportedThinkingLevels), out);
		}
		assert.deepEqual(extractModelSupportedThinkingLevels(undefined), [...ALL_THINKING_LEVELS]);
	}));

test("@<preset-name> resolution and unified @ fuzzy finder cover presets, hidden skills, files, dirs, and checkpoints", async () =>
	withTempDir("lazypi-presets-at-", async (root) => {
		const { cwd } = makeWorkspace(root);
		mkdirSync(join(cwd, "src"), { recursive: true });
		writeFileSync(join(cwd, "src", "app.ts"), "export const ok = true;\n");

		const presets: SubagentPreset[] = [
			{ name: "reviewer", model: "antigravity/claude-opus-5-5", thinking: "high", skills: ["code-review"], tools: ["read", "bash"], mcpServers: ["github"], scope: "project" },
			{ name: "fast-scout", model: "antigravity/gemini-4-neon", thinking: "low", skills: [], tools: ["read"], mcpServers: [] },
			{ name: "worker", model: "opencode-go/gpt-5.6-luna", thinking: "medium", skills: [], tools: [], mcpServers: [] },
			{ name: "readme", model: "antigravity/gemini-4-neon", thinking: "low", skills: [], tools: [], mcpServers: [] },
		];
		const mcpServers: ManagedMcpServer[] = [{
			name: "github", transport: "http", endpoint: "https://mcp.github.example", description: "GitHub MCP",
			scope: "global", enabled: true, exposure: "codemode", connected: true, estimatedTokens: 500,
			tools: [{ name: "list_prs", fullName: "mcp__github__list_prs", serverName: "github", description: "List PRs", enabled: true, exposure: "codemode", active: true, estimatedTokens: 250 }],
		}];
		const matched = extractReferencedPresets("Ask @reviewer to check @README.md, @extensions/lazypi/index.ts, @c05, user@reviewer.com, and @unknown.", presets);
		assert.deepEqual(matched.map((p) => p.name), ["reviewer"]);
		assert.deepEqual(extractReferencedPresets("Run @readme.", presets).map((p) => p.name), ["readme"]);
		const block = formatPresetContextBlock(matched, mcpServers);
		for (const s of [PRESET_CONTEXT_MARKER, "@reviewer", "model=antigravity/claude-opus-5-5", "thinking=high", 'skills="code-review"', "mcp__github__list_prs", "mcpServers=[github (mcp__github__list_prs)]"]) {
			assert.ok(block.includes(s), s);
		}
		const once = appendPresetContextToPrompt("Check with @reviewer", presets, mcpServers);
		assert.ok(once.matched.length === 1 && once.prompt.includes(PRESET_CONTEXT_MARKER));
		const twice = appendPresetContextToPrompt(once.prompt, presets, mcpServers);
		assert.ok(twice.matched.length === 0 && twice.prompt === once.prompt);

		const skills = [
			{ id: "skill:grill-me", name: "grill-me", description: "Relentless design interview", scope: "global" as const, source: "pstack", filePath: join(cwd, "grill-me", "SKILL.md"), enabled: false, state: "model-disabled" as const, stateSource: "global" as const, group: "pstack", groupColor: "\x1b[35m" },
			{ id: "skill:secret-perf", name: "secret-perf", description: "Hidden perf audit", scope: "project" as const, source: "local", filePath: join(cwd, "secret-perf", "SKILL.md"), enabled: false, state: "disabled" as const, stateSource: "project" as const, group: "local", groupColor: "\x1b[36m" },
		];
		const engine = new FuzzyCommandEngine({
			getCommands: () => [], getModels: () => [],
			getCheckpoints: () => [{ id: "c01", index: 1, title: "Initial setup", explicitTitle: true, pinned: false, streaming: false, createdAt: Date.now(), userPrompt: "init", assistantText: "ok", thinkingText: "", tools: [], diffs: [] }],
			getPresets: () => presets, getSkills: () => skills, getCwd: () => cwd,
		});

		const bare = engine.searchAtReferences("@", 10);
		assert.ok(bare.some((h) => h.kind === "preset" && h.value === "@reviewer"));
		assert.ok(bare.some((h) => h.kind === "dir" && h.label === "@extensions/"));
		assert.ok(bare.some((h) => h.kind === "file" && h.label === "@README.md"));
		assert.ok(bare.some((h) => h.kind === "skill" && h.value === "@skill:grill-me"));

		const rev = engine.searchAtReferences("@rev", 10);
		assert.ok(rev.some((h) => h.kind === "preset" && h.value === "@reviewer") && rev.some((h) => h.kind === "file" && h.value === "@review-notes.md"));
		assert.ok(engine.searchAtReferences("@neon", 10).some((h) => h.kind === "preset" && h.value === "@fast-scout"));
		const work = engine.searchAtReferences("@work", 10);
		assert.ok(work.some((h) => h.kind === "preset" && h.value === "@worker") && work.some((h) => h.kind === "file" && h.value.includes("workspace-view.ts")));
		const pathHits = engine.searchAtReferences("@extensions/", 10);
		assert.ok(pathHits.length > 0 && !pathHits.some((h) => h.kind === "preset"));
		const dotHits = engine.searchAtReferences("@./", 10);
		assert.ok(dotHits.some((h) => h.value === "@./README.md") && !dotHits.some((h) => h.kind === "preset"));
		const skillOnly = engine.searchAtReferences("@skill:", 10);
		assert.ok(skillOnly.length === 2 && skillOnly.every((h) => h.kind === "skill"));
		const srcOnly = engine.searchAtReferences("@src/", 10);
		assert.ok(srcOnly.length > 0 && srcOnly.every((h) => h.kind === "file" || h.kind === "dir"));
		assert.deepEqual([engine.searchAtReferences("@c01", 10)[0]?.kind, engine.searchAtReferences("@c01", 10)[0]?.value], ["checkpoint", "@c01"]);

		const manyRoot = new FuzzyCommandEngine({
			getCommands: () => [], getModels: () => [], getCheckpoints: () => [], getCwd: () => cwd,
			getPresets: () => Array.from({ length: 12 }, (_, i) => ({ name: `agent-${String(i).padStart(2, "0")}`, model: "antigravity/gemini-4-neon", thinking: "medium" as const, skills: [], tools: [], mcpServers: [] })),
		}).searchAtReferences("@", 10);
		assert.ok(manyRoot.length === 10 && manyRoot.some((h) => h.kind === "preset") && manyRoot.some((h) => h.kind === "dir" || h.kind === "file"));

		const wrapped = engine.wrapPiAutocompleteProvider({
			triggerCharacters: ["/", "@"],
			getSuggestions: async () => ({ prefix: "@rev", items: [{ value: "@review-notes.md", label: "@review-notes.md", description: "file" }] }),
			applyCompletion: (lines, cl, cc) => ({ lines, cursorLine: cl, cursorCol: cc }),
		});
		const nativeSugg = await wrapped.getSuggestions(["ask @rev"], 0, 8, { signal: new AbortController().signal });
		assert.ok(nativeSugg?.items.some((i) => i.value === "@reviewer" && i.description?.includes("[AGENT]")));
		assert.ok(nativeSugg?.items.some((i) => i.value === "@review-notes.md"));

		const prompt = new PromptInput(engine);
		prompt.setText("ask @rev");
		const revIdx = prompt.getSuggestions().findIndex((s) => s.kind === "preset" && s.value === "@reviewer");
		assert.ok(prompt.hasSuggestions() && revIdx >= 0);
		for (let i = 0; i < revIdx; i++) prompt.handleInput("\x1b[B");
		assert.equal(prompt.handleInput("\r").action, "handled");
		assert.deepEqual([prompt.getText(), prompt.hasSuggestions()], ["ask @reviewer ", false]);

		const view = new LazyPiWorkspaceView({
			tui: { requestRender() {}, terminal: { columns: 120, rows: 34 } } as any,
			checkpoints: new CheckpointStore(),
			extensions: new ExtensionsManager(
				{ getCommands: () => [], getAllTools: () => [], getActiveTools: () => [], setActiveTools: () => {} } as any,
				{ version: 1, autoOpen: true, zenMode: false, extensionsCollapsed: false, extensionsTab: "skills", disabledSkills: [], disabledPlugins: [] },
				() => {},
			),
			fuzzy: engine,
			callbacks: noopCallbacks({ getSessionMeta: () => defaultSessionMeta({ cwd, cwdLabel: "~/workspace", modelLabel: "gemini-4-neon", thinkingLevel: "medium", contextLabel: "ctx 5%", costLabel: "$0.00", streaming: false, git: { branch: "main", dirty: false, added: 0, removed: 0, modifiedFiles: 0 } } as never) }),
		});
		view.handleInput("i");
		view.handleInput("@");
		const popup = stripAnsi(view.render(120).join("\n"));
		for (const s of ["agent  @reviewer", "claude-opus-5-5 (high)", "dir  ", "file "]) assert.ok(popup.includes(s), s);
	}));

test("PresetsModalController handles CRUD, thinking clamping, pickers, custom models, item-11 bounds/delete-confirm", () =>
	withTempDir("lazypi-presets-crud-", (root) => {
		const { cwd, agentDir } = makeWorkspace(root);
		const toasts: string[] = [];
		let changedCount = 0;
		const models = [
			toPresetModelOption({ provider: "antigravity", id: "gemini-4-neon", name: "Gemini 4 Neon", reasoning: true, thinkingLevelMap: { off: null, minimal: null, low: "low", medium: "medium", high: "high", xhigh: "xhigh", max: null } }),
			toPresetModelOption({ provider: "antigravity", id: "claude-opus-5-5", name: "Claude Opus", reasoning: true, thinkingLevelMap: { off: null, minimal: null, low: "low", medium: "medium", high: "high", xhigh: null, max: null } }),
			toPresetModelOption({ provider: "antigravity", id: "gemini-pro-orchestrator", reasoning: false }),
		];
		const { store, modal } = makePresetModal(cwd, agentDir, {
			getAvailableModels: () => models,
			getAvailableSkills: () => [{ name: "code-review", description: "Review diffs", group: "qa", enabled: true }, { name: "diagnosing-bugs", description: "Debug hard bugs", group: "dev", enabled: true }],
			getAvailableTools: () => [{ name: "read", description: "Read files" }, { name: "bash", description: "Run shell" }, { name: "edit", description: "Edit files" }],
			getAvailableMcpServers: () => [{ name: "github", description: "GitHub API", enabled: true, connected: true, tools: [{ name: "list_prs", fullName: "mcp__github__list_prs" }, { name: "get_pr", fullName: "mcp__github__get_pr" }] }],
			onPresetsChanged: () => { changedCount++; },
			showToast: (m) => toasts.push(m),
		});

		modal.open();
		assert.deepEqual([modal.isOpen(), modal.getView()], [true, "list"]);
		assert.ok(renderModal(modal).plain.includes("No presets configured yet"));
		modal.handleInput("n");
		assert.deepEqual([modal.getView(), modal.getFormField()], ["form", "name"]);
		keys(modal, "BadName");
		modal.handleInput("\x13");
		assert.ok(modal.getView() === "form" && modal.getFormError()?.includes("lowercase"));
		modal.handleInput("\x15");
		keys(modal, "reviewer");
		keys(modal, ["\t", "\t", "\t"]);
		assert.equal(modal.getFormField(), "thinking");
		keys(modal, ["\x1b[C", "\x1b[C"]);
		assert.equal(modal.getDraft().thinking, "xhigh");
		keys(modal, ["\x1b[A", "\r"]);
		assert.deepEqual([modal.getView(), modal.getPickerKind()], ["picker", "model"]);
		keys(modal, "opus");
		modal.handleInput("\r");
		assert.deepEqual([modal.getView(), modal.getFormField(), modal.getDraft().model, modal.getDraft().thinking], ["form", "thinking", "antigravity/claude-opus-5-5", "high"]);

		keys(modal, ["\t", "\r"]);
		assert.equal(modal.getPickerKind(), "skills");
		keys(modal, ["\x1b[B", "\x1b[B", " ", " ", "\x13"]);
		assert.deepEqual(modal.getDraft().skills, ["code-review"]);
		keys(modal, ["\t", "\r"]);
		assert.equal(modal.getPickerKind(), "tools");
		keys(modal, [" ", "\x1b[B", "\x1b[B", " ", "\r"]);
		assert.deepEqual(modal.getDraft().tools, ["bash", "read"]);
		keys(modal, ["\t", "\r"]);
		assert.equal(modal.getPickerKind(), "mcp");
		let snap = renderModal(modal);
		assert.ok(snap.plain.includes("list_prs"));
		const ghY = snap.lines.findIndex((l) => l.includes("github") && l.includes("[ ]"));
		assert.ok(ghY > 0);
		modal.handleMouse({ type: "click", button: "left", x: 20, y: ghY } as any);
		snap = renderModal(modal);
		assert.ok(snap.lines[ghY]!.includes("[x]"));
		const applyY = snap.lines.findIndex((l) => l.includes("Apply · Cancel"));
		modal.handleMouse({ type: "click", button: "left", x: snap.lines[applyY]!.indexOf("Apply · Cancel") + 2, y: applyY } as any);
		assert.deepEqual([modal.getView(), modal.getDraft().mcpServers], ["form", ["github"]]);

		modal.handleInput("\t");
		assert.ok(renderModal(modal).plain.includes("System Prompt"));
		keys(modal, "Just keep diffs minimal.");
		modal.handleInput("\r");
		keys(modal, "Verify tests.");
		assert.equal(modal.getDraft().systemPrompt, "Just keep diffs minimal.\nVerify tests.");
		snap = renderModal(modal);
		assert.ok(snap.plain.includes("Just keep diffs minimal.") && snap.plain.includes("Verify tests."));
		modal.handleInput("\x13");
		assert.deepEqual([modal.getView(), changedCount], ["list", 1]);
		assert.ok(toasts.some((t) => t.includes("@reviewer")));
		const saved = store.getByName("reviewer")!;
		assert.deepEqual([saved.model, saved.thinking, saved.skills, saved.tools, saved.mcpServers, saved.systemPrompt], ["antigravity/claude-opus-5-5", "high", ["code-review"], ["bash", "read"], ["github"], "Just keep diffs minimal.\nVerify tests."]);
		assert.ok(formatPresetContextBlock([saved]).includes("systemPrompt:") && formatPresetContextBlock([saved]).includes("Verify tests."));

		snap = renderModal(modal);
		const revY = snap.lines.findIndex((l) => l.includes("@reviewer") && l.includes("· proj"));
		modal.handleMouse({ type: "click", button: "left", x: 18, y: revY } as any);
		assert.equal(modal.getView(), "form");
		snap = renderModal(modal);
		const thinkY = snap.lines.findIndex((l) => l.includes("Thinking"));
		const thinkLine = snap.lines[thinkY]!;
		assert.ok(!thinkLine.includes("[high]") && !thinkLine.includes("xhigh") && !thinkLine.includes("off"));
		modal.handleMouse({ type: "click", button: "left", x: thinkLine.indexOf(" low ") + 2, y: thinkY } as any);
		assert.equal(modal.getDraft().thinking, "low");
		const modelY = snap.lines.findIndex((l) => l.includes("Model"));
		modal.handleMouse({ type: "click", button: "left", x: 20, y: modelY } as any);
		keys(modal, "custom/offline-model");
		keys(modal, ["\r", "\x13"]);
		assert.equal(store.getByName("reviewer")?.model, "custom/offline-model");

		store.savePreset({ name: "scout", model: "antigravity/gemini-4-neon", thinking: "low", skills: [], tools: ["read"], mcpServers: [], scope: "project" }, { scope: "project" });
		renderModal(modal);
		const prevCursor = modal.getListCursor();
		modal.handleMouse({ type: "wheel", wheelDelta: 1, x: 20, y: 10 } as any);
		assert.equal(modal.getListCursor(), Math.min(1, prevCursor + 1));
		modal.handleMouse({ type: "wheel", wheelDelta: -1, x: 20, y: 10 } as any);
		assert.equal(modal.getListCursor(), 0);
		store.deletePreset("scout", "project");
		modal.handleInput("d");
		assert.ok(renderModal(modal).plain.includes("Delete @reviewer?"));
		modal.handleInput("y");
		assert.equal(store.getAll().length, 0);
		renderModal(modal);
		modal.handleMouse({ type: "click", button: "left", x: 0, y: 0 } as any);
		assert.equal(modal.isOpen(), false);

		const m11 = makePresetModal(cwd, agentDir, {
			getAvailableModels: () => [{ provider: "claude-code", id: "claude-opus-5", fullId: "claude-code/claude-opus-5", name: "Claude Opus 5", reasoning: true, supportedThinkingLevels: ["off", "minimal", "low", "medium", "high", "xhigh", "max"] }],
			onToast() {},
		});
		m11.store.savePreset({ name: "auditor", model: "claude-code/claude-opus-5", thinking: "high", skills: [], tools: [], mcpServers: [], systemPrompt: "Check everything", scope: "project" });
		m11.modal.open();
		m11.modal.handleInput("\r");
		assertViewportBounds(renderModal(m11.modal, 40, 16, true).raw, 40, 16, "narrow40");
		m11.modal.handleMouse({ type: "click", button: "left", x: 10, y: 15 } as any);
		assert.ok(!m11.modal.isOpen() && m11.store.getByName("auditor"));
		m11.modal.open();
		m11.modal.handleInput("\r");
		const t80 = renderModal(m11.modal, 80, 24, true).lines.find((l) => l.includes("Thinking")) ?? "";
		assert.ok(t80.includes("off") && t80.includes("xhigh") && t80.includes("max"));
		keys(m11.modal, ["\t", "\t", "\t", "\t", "\t", "\t", "\t", "\t", "l", "l", "\r"]);
		assert.ok(m11.store.getByName("auditor"));
		assert.ok(renderModal(m11.modal, 80, 24, true).plain.includes("Delete @auditor?") && renderModal(m11.modal, 80, 24, true).plain.includes("[y] Delete"));
		m11.modal.handleInput("n");
		assert.ok(m11.store.getByName("auditor") && m11.modal.getView() === "form");
		keys(m11.modal, ["\r", "y"]);
		assert.equal(m11.store.getByName("auditor"), undefined);
	}));

test("PresetsModalController skills picker supports color groups, SKILL.md preview, 3-state disjoint skills, and apply-confirm", () =>
	withTempDir("lazypi-preset-skills-", (root) => {
		const agentDir = join(root, "agent");
		const longSkillPath = join(root, "formal-verify", "SKILL.md");
		mkdirSync(join(root, "formal-verify"), { recursive: true });
		writeFileSync(longSkillPath, ["---", "name: create-formal-verification-skill", "description: Frontmatter summary that should be stripped", "---", "# Formal Verification Guide", "", "Verify critical state machines before shipping.", "", ...Array.from({ length: 28 }, (_, i) => `- Step ${i + 1}: verify invariant #${i + 1} across all transitions.`), "", "END_OF_FULL_SKILL_CONTENT_MARKER"].join("\n"), "utf8");

		const grp = makePresetModal(root, agentDir, {
			getAvailableSkills: () => [
				{ name: "grill-me", description: "Interview relentlessly", group: "pstack", groupColor: "\x1b[35m", enabled: false, state: "model-disabled" },
				{ name: "diagnosing-bugs", description: "Root cause debugging", group: "pstack", groupColor: "\x1b[35m", enabled: true, state: "enabled" },
				{ name: "animate", description: "Build fluid motion", group: "emil", groupColor: "\x1b[36m", enabled: false, state: "disabled" },
			],
		});
		grp.modal.open();
		keys(grp.modal, ["n", "\t", "\t", "\t", "\t", "\r"]);
		let snap = renderModal(grp.modal, 110, 30);
		assert.ok(snap.plain.includes("▾ emil (1)") && snap.plain.includes("▾ pstack (2)") && !snap.plain.includes("▾ ●") && snap.plain.includes("[S] Group"));
		assert.ok(snap.plain.indexOf("▾ emil") < snap.plain.indexOf("▾ pstack"));
		grp.modal.handleMouse({ type: "click", button: "left", x: 30, y: snap.lines.findIndex((l) => l.includes("▾ pstack (2)")) });
		assert.ok(grp.modal.isSkillGroupCollapsed("pstack") && grp.modal.getSelectedSkillGroup() === "pstack");
		const collapsedLeft = renderModal(grp.modal, 110, 30).lines.map((l) => l.slice(0, 44)).join("\n");
		assert.ok(collapsedLeft.includes("▸ pstack (2)") && !collapsedLeft.includes("diagnosing-bugs"));
		assert.ok(renderModal(grp.modal, 110, 30).plain.includes("Skill Group · pstack"));
		keys(grp.modal, ["\x07"]);
		assert.deepEqual([grp.modal.getSkillPickerState("diagnosing-bugs"), grp.modal.getSkillPickerState("grill-me")], ["visible", "visible"]);
		keys(grp.modal, ["\x07"]);
		assert.deepEqual([grp.modal.getSkillPickerState("diagnosing-bugs"), grp.modal.getSkillPickerState("grill-me")], ["on", "on"]);
		const groupSnap = renderModal(grp.modal, 110, 30).plain;
		assert.ok(groupSnap.includes("2/2") && groupSnap.includes("2/3") && !groupSnap.includes("2●"));
		grp.modal.handleInput("\r");
		assert.equal(grp.modal.isOpen(), true);
		assert.equal(grp.modal.isSkillGroupCollapsed("pstack"), false);
		grp.modal.handleInput("\r");
		assert.equal(grp.modal.isSkillGroupCollapsed("pstack"), true);
		keys(grp.modal, [" ", "\x1b[A", "\x07", "s", "\x1b[B"]);
		snap = renderModal(grp.modal, 110, 30);
		assert.ok(snap.plain.includes("[S] A-Z") && !snap.plain.includes("▾ pstack (2)") && !snap.plain.includes("▪"));
		grp.modal.handleInput("\r");
		assert.equal(grp.modal.getPickerFocus(), "preview");
		grp.modal.handleInput("q");
		assert.equal(grp.modal.getPickerFocus(), "list");
		grp.modal.handleInput("\x13");
		assert.deepEqual([grp.modal.getDraft().skills, grp.modal.getDraft().visibleSkills], [["diagnosing-bugs", "grill-me"], ["animate"]]);

		const prev = makePresetModal(root, agentDir, {
			getAvailableSkills: () => [
				{ name: "animate", description: "Build fluid UI animations", group: "emil", groupColor: "\x1b[36m", content: "---\nname: animate\n---\n# Animate\n\nINLINE_SKILL_BODY_MARKER\n", enabled: false, state: "disabled" },
				{ name: "create-formal-verification-skill", description: "Generate a formal verification skill", group: "pstack", groupColor: "\x1b[35m", filePath: longSkillPath, enabled: true, state: "enabled" },
				{ name: "missing-file-skill", description: "Missing", group: "z-missing", filePath: join(root, "does-not-exist", "SKILL.md"), enabled: true, state: "enabled" },
			],
		});
		prev.modal.open();
		prev.modal.handleInput("n");
		assert.equal(renderModal(prev.modal, 118, 26, true).plain.includes("▶"), false);
		keys(prev.modal, ["\t", "\t", "\t", "\t", "\r"]);
		snap = renderModal(prev.modal, 118, 26, true);
		assert.ok(snap.plain.includes("SKILL.md · animate") && snap.plain.includes("INLINE_SKILL_BODY_MARKER") && !snap.plain.includes("name: animate"));
		assertNoForcedRgb(snap.raw, "skill preview");
		keys(prev.modal, ["\x1b[B", "\x1b[B"]);
		snap = renderModal(prev.modal, 118, 26, true);
		assert.ok(snap.plain.includes("SKILL.md · create-formal-verification-skill") && snap.plain.includes("Formal Verification Guide") && !snap.plain.includes("Frontmatter summary") && snap.plain.includes("0%"));
		prev.modal.handleInput("\x1b[6~");
		const afterPgDn = prev.modal.getSkillPreviewScroll();
		assert.ok(prev.modal.getPickerFocus() === "list" && afterPgDn > 0);
		prev.modal.handleInput("\x1b[1;2B");
		assert.ok(prev.modal.getSkillPreviewScroll() > afterPgDn);
		keys(prev.modal, ["\t", "G"]);
		snap = renderModal(prev.modal, 118, 26, true);
		assert.ok(prev.modal.getPickerFocus() === "preview" && !snap.plain.includes("▌") && snap.raw.join("\n").includes("\x1b[1m") && snap.plain.includes("END_OF_FULL_SKILL_CONTENT_MARKER") && snap.plain.includes("100%"));
		keys(prev.modal, [" ", " ", "g"]);
		assert.ok(prev.modal.getSkillPreviewScroll() === 0 && renderModal(prev.modal, 118, 26, true).plain.includes("● On"));
		prev.modal.handleInput("\x1b");
		assert.equal(prev.modal.getPickerFocus(), "list");
		prev.modal.handleMouse({ type: "wheel", wheelDelta: 1, x: 80, y: 12 });
		assert.ok(prev.modal.getSkillPreviewScroll() > 0);
		prev.modal.handleMouse({ type: "click", button: "left", x: 80, y: 12 });
		assert.equal(prev.modal.getPickerFocus(), "preview");
		const sortY = snap.lines.findIndex((l) => l.includes("[S] Group"));
		prev.modal.handleMouse({ type: "click", button: "left", x: snap.lines[sortY]!.indexOf("[S] Group") + 2, y: sortY });
		assert.equal(prev.modal.getPickerFocus(), "list");
		keys(prev.modal, ["s", "\x1b[B", "\x1b[B", "\x1b[6~", "\x1b[B", "\x1b[B"]);
		snap = renderModal(prev.modal, 118, 26, true);
		assert.ok(prev.modal.getSkillPreviewScroll() === 0 && snap.plain.includes("(Could not read skill file)"));
		keys(prev.modal, ["\x1b[A", "\x1b[A"]);
		const w88 = renderModal(prev.modal, 88, 24, true).plain;
		assert.ok(w88.includes("Apply · Cancel") && w88.includes("● On"));
		const w76 = renderModal(prev.modal, 76, 22, true).plain;
		assert.ok(!w76.includes("SKILL.md · ") && w76.includes("Apply · Cancel"));
		prev.modal.handleInput("\t");
		assert.equal(prev.modal.getPickerFocus(), "list");
		prev.modal.handleInput("\r");
		assert.deepEqual(prev.modal.getDraft().skills, ["create-formal-verification-skill"]);

		const s3Path = join(root, "skills", "aws-s3", "SKILL.md");
		const iamPath = join(root, "skills", "aws-iam", "SKILL.md");
		mkdirSync(join(root, "skills", "aws-s3"), { recursive: true });
		mkdirSync(join(root, "skills", "aws-iam"), { recursive: true });
		writeFileSync(s3Path, "---\nname: aws-s3\ndescription: S3 storage helper\n---\n# S3 Rules\nAlways enable bucket encryption.\n", "utf8");
		writeFileSync(iamPath, "---\nname: aws-iam\ndescription: IAM helper\n---\n# IAM Rules\nUse least privilege.\n", "utf8");
		const persistedCollapsed: string[][] = [];
		const avail3 = [
			{ name: "aws-iam", description: "IAM helper", filePath: iamPath, group: "aws", groupColor: "\x1b[36m", enabled: true, state: "enabled" as const },
			{ name: "aws-s3", description: "S3 storage helper", filePath: s3Path, group: "aws", groupColor: "\x1b[36m", enabled: true, state: "enabled" as const },
			{ name: "impeccable", description: "Design craft", group: "design", groupColor: "\x1b[35m", enabled: true, state: "enabled" as const, content: "# Design\nBe crisp." },
		];
		const st3 = makePresetModal(root, agentDir, { getAvailableSkills: () => avail3, onCollapsedSkillGroupsChange: (g) => persistedCollapsed.push([...g]) });
		st3.modal.open("new");
		keys(st3.modal, "cloud-ops");
		keys(st3.modal, ["\t", "\t", "\t", "\t", "\r"]);
		snap = renderModal(st3.modal, 114, 22, true);
		const pillY = snap.lines.findIndex((l) => l.includes("○ Off") && l.includes("Visible"));
		st3.modal.handleMouse({ type: "click", button: "left", x: snap.lines[pillY]!.indexOf("Visible") + 1, y: pillY });
		assert.equal(st3.modal.getSkillPickerState("aws-iam"), "visible");
		st3.modal.handleInput("\x1b[B");
		snap = renderModal(st3.modal, 114, 22, true);
		st3.modal.handleMouse({ type: "click", button: "left", x: snap.lines[pillY]!.indexOf("● On") + 1, y: pillY });
		assert.equal(st3.modal.getSkillPickerState("aws-s3"), "on");
		st3.modal.handleInput("\x1b[D");
		assert.deepEqual([st3.modal.isSkillGroupCollapsed("aws"), st3.modal.getSelectedSkillGroup(), persistedCollapsed.at(-1)], [true, "aws", ["aws"]]);
		keys(st3.modal, "/s3");
		assert.ok(renderModal(st3.modal, 114, 22, true).lines.map((l) => l.slice(0, 42)).join("\n").includes("aws-s3"));
		st3.modal.handleInput("\x1b");
		const clearLeft = renderModal(st3.modal, 114, 22, true).lines.map((l) => l.slice(0, 42)).join("\n");
		assert.ok(clearLeft.includes("▸ aws (2)") && !clearLeft.includes("aws-s3"));
		st3.modal.handleInput("C");
		assert.deepEqual(st3.modal.getCollapsedSkillGroups(), ["aws", "design"]);
		st3.modal.handleInput("C");
		assert.deepEqual(st3.modal.getCollapsedSkillGroups(), []);
		st3.modal.handleInput("\x13");
		assert.deepEqual([st3.modal.getDraft().skills, st3.modal.getDraft().visibleSkills], [["aws-s3"], ["aws-iam"]]);
		assert.ok(renderModal(st3.modal, 114, 22, true).plain.includes("● 1 on") && renderModal(st3.modal, 114, 22, true).plain.includes("1 visible"));
		keys(st3.modal, ["\t", "\t", "\t", "\t", "\r"]);
		const cloud = new SubagentPresetStore({ cwd: root, agentDir }).getByName("cloud-ops")!;
		const block3 = formatPresetContextBlock([cloud], [], avail3);
		assert.ok(block3.includes('skills="aws-s3"') && block3.includes('visibleSkills="aws-iam"') && block3.includes("Always enable bucket encryption.") && block3.includes("visibleSkills (available to read on demand):") && block3.includes("- aws-iam: IAM helper") && !block3.includes("Use least privilege."));
		const disjoint = st3.store.savePreset({ name: "disjoint-check", model: "", thinking: "low", skills: ["aws-s3"], visibleSkills: ["aws-s3", "aws-iam"], tools: [], mcpServers: [] });
		assert.ok(disjoint.ok);
		if (disjoint.ok) assert.deepEqual([disjoint.preset.skills, disjoint.preset.visibleSkills], [["aws-s3"], ["aws-iam"]]);

		let appliedName: string | undefined;
		let applyCalls = 0;
		let revertCalls = 0;
		const applyToasts: string[] = [];
		const appDir = join(root, "apply-iso");
		const app = makePresetModal(appDir, join(appDir, "agent"), {
			getAvailableModels: () => [
				{ provider: "anthropic", id: "claude-sonnet-4-6", fullId: "anthropic/claude-sonnet-4-6", name: "Claude Sonnet 4.6", reasoning: true, supportedThinking: ["off", "low", "medium", "high"] },
				{ provider: "anthropic", id: "claude-opus-4-6", fullId: "anthropic/claude-opus-4-6", name: "Claude Opus 4.6", reasoning: true, supportedThinking: ["off", "low", "medium", "high", "max"] },
			] as never,
			getCurrentSessionState: () => ({ model: "anthropic/claude-sonnet-4-6", thinking: "medium", skills: [], visibleSkills: [], tools: ["read"], mcpServers: [] }),
			getAppliedPresetName: () => appliedName,
			onApplyPresetInPlace: (p) => { applyCalls++; appliedName = p.name; return { applied: true, message: `Applied @${p.name}` }; },
			onRevertAppliedPreset: () => { revertCalls++; appliedName = undefined; return { reverted: true, message: "Reverted preset" }; },
			showToast: (m) => applyToasts.push(m),
		});
		app.store.savePreset({ name: "architect", model: "anthropic/claude-opus-4-6", thinking: "high", skills: ["arch-skill"], tools: ["read", "edit"], mcpServers: [], systemPrompt: "Think in systems.", scope: "project" });
		app.modal.open();
		const before = renderModal(app.modal, 96, 26).plain;
		assert.ok(before.includes("[A]pply") && !before.includes("[active]"));
		app.modal.handleInput("a");
		const confirm = renderModal(app.modal, 96, 26);
		assert.ok(app.modal.getView() === "apply-confirm" && confirm.plain.includes("Apply Preset @architect") && confirm.plain.includes("CACHE BUST"));
		assertNoForcedRgb(confirm.raw, "apply-confirm");
		keys(app.modal, ["\x1b"]);
		assert.deepEqual([app.modal.getView(), applyCalls], ["list", 0]);
		keys(app.modal, ["a", "\r"]);
		assert.deepEqual([app.modal.getView(), applyCalls, appliedName], ["list", 1, "architect"]);
		assert.ok(applyToasts.includes("Applied @architect") && renderModal(app.modal, 96, 26).plain.includes("[active]"));
		keys(app.modal, ["a", "r"]);
		assert.deepEqual([revertCalls, appliedName], [1, undefined]);
		assert.ok(applyToasts.includes("Reverted preset"));
		keys(app.modal, ["a", "\r", "R"]);
		assert.deepEqual([revertCalls, appliedName], [2, undefined]);
		keys(app.modal, ["a", "\r", "a", "R"]);
		assert.deepEqual([app.modal.getView(), revertCalls, appliedName], ["list", 3, undefined]);
		keys(app.modal, ["a"]);
		app.modal.close();
		app.modal.open();
		assert.equal(app.modal.getView(), "list");
		app.modal.handleInput("a");
		renderModal(app.modal, 96, 26);
		app.modal.handleMouse({ type: "click", button: "left", x: 0, y: 0 });
		assert.deepEqual([app.modal.isOpen(), app.modal.getView()], [false, "list"]);

		app.modal.open();
		renderModal(app.modal, 50, 22);
		const bounds = (app.modal as unknown as { modalBounds?: { x: number; y: number; width: number; height: number } }).modalBounds!;
		const regions = (app.modal as unknown as { hitRegions: Array<{ x: number; y: number; width: number; height: number }> }).hitRegions;
		const maxToolbarX = bounds.x + 1 + (bounds.width - 2) - ("1 preset".length + 1);
		for (const r of regions) {
			assert.ok(r.x >= bounds.x && r.x + r.width <= bounds.x + bounds.width);
			if (r.y === bounds.y + 1) assert.ok(r.x + r.width <= maxToolbarX);
		}
		app.store.deletePreset("architect", "project");
		app.modal.open();
		app.modal.handleInput("a");
		assert.ok(app.modal.getView() === "list" && applyToasts.includes("No preset selected to apply"));
	}));

test("LazyPi extension registers /presets, surfaces in / fuzzy modal, and resolves @preset on before_agent_start & steer", async () =>
	withTempDir("lazypi-presets-e2e-", async (root) => {
		const { cwd, agentDir } = makeWorkspace(root);
		await withAgentDir(agentDir, async () => {
			new SubagentPresetStore({ cwd, agentDir }).savePreset({
				name: "reviewer", model: "antigravity/claude-opus-5-5", thinking: "high",
				skills: ["code-review"], tools: ["read", "bash"], mcpServers: [], scope: "project",
			}, { scope: "project" });

			const handlers = new Map<string, Array<(...args: any[]) => any>>();
			const commands = new Map<string, any>();
			const sentMessages: Array<{ text: string; opts?: any }> = [];
			const mockPi: any = {
				on: (ev: string, fn: (...args: any[]) => any) => { handlers.set(ev, [...(handlers.get(ev) ?? []), fn]); return () => {}; },
				registerTool() {}, registerCommand: (n: string, o: any) => { commands.set(n, o); },
				registerShortcut() {}, appendEntry() {},
				getCommands: () => [{ name: "lazypi", description: "Open LazyPi", source: "extension" }, { name: "presets", description: "Configure subagent presets", source: "extension" }],
				getAllTools: () => [{ name: "read", description: "Read file" }, { name: "bash", description: "Run command" }],
				getActiveTools: () => ["read", "bash"], setActiveTools() {}, getThinkingLevel: () => "medium", setThinkingLevel() {},
				setModel: async () => true, sendUserMessage: (text: string, opts?: any) => { sentMessages.push({ text, opts }); },
			};
			lazypi(mockPi);
			assert.ok(commands.has("presets") && !commands.has("subagent") && !commands.has("subagents-init"));
			assert.equal(new FuzzyCommandEngine({ getCommands: () => mockPi.getCommands(), getModels: () => [], getCheckpoints: () => [] }).searchSlash("/pre", 5)[0]?.value, "/presets");

			let mountedView: LazyPiWorkspaceView | undefined;
			const mockCtx: any = {
				hasUI: true, mode: "tui", cwd,
				model: { provider: "antigravity", id: "gemini-4-neon", name: "Gemini 4 Neon" },
				getContextUsage: () => ({ tokens: 1000, contextWindow: 100000, percent: 1 }),
				modelRegistry: { getAvailable: () => [{ provider: "antigravity", id: "claude-opus-5-5", name: "Claude Opus", reasoning: true }], getAll: () => [] },
				sessionManager: { getBranch: () => [] },
				ui: {
					setStatus() {}, notify() {}, addAutocompleteProvider() {}, getEditorComponent: () => undefined, setEditorComponent() {}, onTerminalInput: () => () => {},
					custom(factory: any, opts: any) {
						mountedView = factory({ requestRender() {}, terminal: { columns: 120, rows: 34 } }, undefined, undefined, () => {});
						opts?.onHandle?.({ setHidden() {}, isHidden: () => false, focus() {}, isFocused: () => true });
						return new Promise(() => {});
					},
				},
			};
			for (const fn of handlers.get("session_start") ?? []) await fn({}, mockCtx);
			await waitFor(() => mountedView !== undefined);
			try {
				await commands.get("presets").handler("", mockCtx);
				const modalRender = stripAnsi(mountedView!.render(120).join("\n"));
				assert.ok(mountedView!.isPresetsModalOpen() && modalRender.includes("Subagent Presets") && !modalRender.includes("Subagent Presets (@name)") && modalRender.includes("@reviewer"));
				mountedView!.handleInput("\x1b");
				assert.equal(mountedView!.isPresetsModalOpen(), false);

				mountedView!.handleInput("i");
				mountedView!.prompt.setText("/presets");
				mountedView!.handleInput("\r");
				await waitFor(() => mountedView!.isPresetsModalOpen());
				mountedView!.handleInput("\x1b");
				assert.equal(mountedView!.isPresetsModalOpen(), false);

				const beforeFn = handlers.get("before_agent_start")![0]!;
				const resolved = await beforeFn({ type: "before_agent_start", messageType: "user", prompt: "Have @reviewer audit @extensions/lazypi/index.ts", systemPrompt: "", systemPromptOptions: {} }, mockCtx);
				assert.deepEqual([resolved?.message?.customType, resolved?.message?.display], ["lazypi-subagent-presets", false]);
				assert.ok(resolved.message.content.includes("@reviewer") && resolved.message.content.includes("antigravity/claude-opus-5-5") && resolved.message.content.includes("thinking=high"));
				assert.equal(await beforeFn({ type: "before_agent_start", messageType: "user", prompt: "Read @extensions/lazypi/index.ts and @c05 or email user@reviewer.com", systemPrompt: "", systemPromptOptions: {} }, mockCtx), undefined);

				for (const fn of handlers.get("agent_start") ?? []) await fn({}, mockCtx);
				mountedView!.prompt.setText("Now delegate to @reviewer");
				mountedView!.handleInput("i");
				mountedView!.handleInput("\r");
				assert.equal(mountedView!.prompt.getText(), "Now delegate to @reviewer ");
				mountedView!.handleInput("\r");
				await waitFor(() => sentMessages.some((m) => m.text.includes(PRESET_CONTEXT_MARKER) && m.text.includes("@reviewer")));
			} finally {
				mountedView?.dispose();
			}
		});
	}));
