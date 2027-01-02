import assert from "node:assert/strict"; import test from "node:test";
import { visibleWidth } from "@earendil-works/pi-tui";
import {
	type ApplicablePreset,
	InPlacePresetManager,
	type PresetSessionAdapter,
	type PresetSessionState,
	analyzePresetApplyImpact,
	formatActivePresetBadge,
	formatApplyPresetFeedback,
	parseApplyPresetCommand,
	renderApplyPresetConfirmBox,
} from "../extensions/lazypi/preset-apply.ts";
import { createHostServices } from "../extensions/lazypi/host-services.ts";
import { PresetsModalController } from "../extensions/lazypi/presets-modal.ts";
import { SubagentPresetStore } from "../extensions/lazypi/presets-store.ts";
import type { PresetModelOption } from "../extensions/lazypi/types.ts";
import { assertNoForcedRgb, assertViewportBounds, stripAnsi, withTempDir } from "./test-helpers.ts";

function makeBaseState(overrides: Partial<PresetSessionState> = {}): PresetSessionState {
	return {
		model: "anthropic/claude-sonnet-4-5",
		thinking: "medium",
		systemPrompt: "Base system prompt",
		skills: ["git-workflow"],
		visibleSkills: ["code-review"],
		tools: ["read", "edit", "bash"],
		mcpServers: ["doop"],
		...overrides,
	};
}

function makePreset(overrides: Partial<ApplicablePreset> = {}): ApplicablePreset {
	return { name: "reviewer", model: "", thinking: "medium", skills: [], visibleSkills: [], tools: [], mcpServers: [], ...overrides };
}

function makeMockAdapter(initial: PresetSessionState, failOn?: keyof PresetSessionAdapter) {
	const clone = (s: PresetSessionState) => ({
		...s,
		skills: [...s.skills],
		visibleSkills: [...s.visibleSkills],
		tools: [...s.tools],
		mcpServers: [...s.mcpServers],
	});
	const state = clone(initial); const calls: string[] = [];
	const guard = (name: string, err: string) => {
		if (failOn === name) throw new Error(err);
	};
	const adapter: PresetSessionAdapter = {
		getCurrentState: () => clone(state),
		setModel: async (model) => {
			calls.push(`setModel:${model}`);
			guard("setModel", "model switch failed"); state.model = model;
		},
		setThinking: async (thinking) => {
			calls.push(`setThinking:${thinking}`);
			guard("setThinking", "thinking switch failed"); state.thinking = thinking;
		},
		setSystemPromptOverride: async (systemPrompt) => {
			calls.push(`setSystemPromptOverride:${systemPrompt ?? "undefined"}`);
			guard("setSystemPromptOverride", "prompt override failed"); state.systemPrompt = systemPrompt;
		},
		setSkillConfig: async (cfg) => {
			calls.push(`setSkillConfig:${cfg.skills.join(",")}|vis:${cfg.visibleSkills.join(",")}`);
			guard("setSkillConfig", "skill config failed"); state.skills = [...cfg.skills]; state.visibleSkills = [...cfg.visibleSkills];
		},
		setTools: async (tools) => {
			calls.push(`setTools:${tools.join(",")}`);
			guard("setTools", "tools update failed"); state.tools = [...tools];
		},
		setMcpServers: async (mcpServers) => {
			calls.push(`setMcpServers:${mcpServers.join(",")}`);
			guard("setMcpServers", "mcp update failed"); state.mcpServers = [...mcpServers];
		},
	};
	return { state, calls, adapter };
}

test("analyzePresetApplyImpact classifies no-op, thinking-only, full bust, and clamped thinking", () => {
	const base = makeBaseState(); const noop = analyzePresetApplyImpact(base, makePreset({ name: "noop", thinking: "medium" })); assert.equal(noop.hasChanges, false); assert.deepEqual(noop.changedFields, []); assert.equal(noop.cacheImpact, "none"); assert.deepEqual(noop.cacheReasons, []);
	assert.equal(noop.diffs.model.inherited, true); assert.equal(noop.diffs.tools.inherited, true); assert.deepEqual(noop.effectiveState, base);

	const partial = analyzePresetApplyImpact(makeBaseState({ thinking: "low" }), makePreset({ name: "deep-think", thinking: "high" })); assert.equal(partial.hasChanges, true); assert.deepEqual(partial.changedFields, ["thinking"]); assert.equal(partial.cacheImpact, "partial");
	assert.equal(partial.cacheReasons.length, 1); assert.match(partial.cacheReasons[0]!, /thinking/i);

	const bust = analyzePresetApplyImpact(
		base,
		makePreset({
			name: "full-override",
			model: "openai/o3",
			thinking: "high",
			systemPrompt: "Strict reviewer prompt",
			skills: ["security-audit"],
			visibleSkills: ["security-audit"],
			tools: ["read"],
			mcpServers: ["github"],
		}),
	);
	assert.equal(bust.hasChanges, true); assert.equal(bust.cacheImpact, "bust"); assert.deepEqual(bust.changedFields, ["model", "thinking", "systemPrompt", "skills", "visibleSkills", "tools", "mcpServers"]); assert.equal(bust.cacheReasons.length, 6);

	const clamped = analyzePresetApplyImpact(
		makeBaseState({ thinking: "low" }),
		makePreset({ name: "max-think", model: "openai/gpt-4o-mini", thinking: "max" }),
		[{ provider: "openai", id: "gpt-4o-mini", fullId: "openai/gpt-4o-mini", reasoning: false, supportedThinkingLevels: ["off"] } as PresetModelOption],
	);
	assert.equal(clamped.effectiveState.thinking, "off"); assert.deepEqual(clamped.thinkingClamped, { requested: "max", applied: "off", model: "openai/gpt-4o-mini" }); assert.equal(clamped.warnings.length, 1);
	assert.match(clamped.warnings[0]!, /does not support thinking level "max".*clamped to "off"/i); assert.match(clamped.diffs.thinking.note ?? "", /clamped from max to off/i);
});

test("analyzePresetApplyImpact filters disjoint visibleSkills and deduplicates/warns on model IDs", () => {
	const overlap = analyzePresetApplyImpact(
		makeBaseState({ skills: ["git-workflow"], visibleSkills: ["code-review"] }),
		makePreset({ name: "overlap-test", skills: ["security-audit", "git-workflow"], visibleSkills: ["security-audit", "docs", "git-workflow"] }),
	);
	assert.deepEqual(overlap.effectiveState.skills, ["security-audit", "git-workflow"]); assert.deepEqual(overlap.effectiveState.visibleSkills, ["docs"]);

	const modelOptions: PresetModelOption[] = [{ provider: "openai", id: "gpt-4o", fullId: "openai/gpt-4o", reasoning: false }]; const current = makeBaseState({ model: "gpt-4o", thinking: "off" });
	const same = analyzePresetApplyImpact(current, makePreset({ name: "same-model", model: "openai/gpt-4o", thinking: "off" }), modelOptions); assert.equal(same.diffs.model.changed, false); assert.equal(same.cacheImpact, "none"); assert.equal(same.effectiveState.model, "openai/gpt-4o");
	const clamp = analyzePresetApplyImpact(current, makePreset({ name: "non-reasoning-clamp", model: "openai/gpt-4o", thinking: "high" }), modelOptions); assert.equal(clamp.effectiveState.thinking, "off"); assert.equal(clamp.thinkingClamped?.applied, "off");
	assert.ok(clamp.warnings.some((w) => /clamped to "off"/i.test(w))); const unknown = analyzePresetApplyImpact(current, makePreset({ name: "unknown-model", model: "openai/nonexistent-model", thinking: "medium" }), modelOptions); assert.ok(unknown.warnings.some((w) => /not found in available model options/i.test(w)));
});

test("InPlacePresetManager applies single preset, chains a second preset, reverts to baseline, and feeds status output", async () => {
	const initial = makeBaseState(); const { state, adapter } = makeMockAdapter(initial); const manager = new InPlacePresetManager(); assert.equal(manager.isActive(), false); assert.equal(manager.getBaseline(), null); assert.equal(formatActivePresetBadge(manager), "");

	const first = makePreset({ name: "scout", model: "google/gemini-2.5-flash", thinking: "low", tools: ["read"] }); const res1 = await manager.apply(first, adapter); assert.equal(res1.ok, true); assert.equal(res1.baselineCaptured, true);
	assert.deepEqual(res1.appliedFields, ["model", "thinking", "tools"]); assert.equal(state.model, "google/gemini-2.5-flash"); assert.equal(state.thinking, "low"); assert.deepEqual(state.tools, ["read"]); assert.equal(state.systemPrompt, initial.systemPrompt); assert.deepEqual(state.mcpServers, initial.mcpServers);

	const second = makePreset({ name: "architect", thinking: "high", systemPrompt: "Architecture mode", mcpServers: ["doop", "docs"] }); const res2 = await manager.apply(second, adapter); assert.equal(res2.ok, true); assert.equal(res2.baselineCaptured, false);
	assert.equal(manager.getActivePresetName(), "architect"); assert.deepEqual(manager.getHistory(), ["scout", "architect"]); assert.equal(manager.getBaseline()?.state.model, initial.model); assert.equal(manager.getBaseline()?.state.thinking, initial.thinking);
	const badge = formatActivePresetBadge(manager); assert.match(stripAnsi(badge), /preset:@architect/); assert.equal(badge.includes("48;2;"), false);

	const rev = await manager.revert(adapter); assert.equal(rev.ok, true); assert.equal(rev.revertedFromPreset, "architect"); assert.deepEqual(state, initial); assert.equal(manager.isActive(), false); assert.equal(manager.getBaseline(), null); assert.equal(formatActivePresetBadge(manager), "");
	const revAgain = await manager.revert(adapter); assert.equal(revAgain.ok, false); assert.match(revAgain.error ?? "", /No active preset/i);

	const applyRes = await manager.apply(makePreset({ name: "reviewer", model: "openai/o3", thinking: "high" }), adapter); const applyMsg = formatApplyPresetFeedback(applyRes); assert.match(applyMsg, /Applied @reviewer/); assert.match(applyMsg, /cache: bust/);
	const revertRes = await manager.revert(adapter); assert.match(formatApplyPresetFeedback(revertRes), /Reverted @reviewer/);
});

test("InPlacePresetManager rolls back on mid-apply throw and reports rollback failures", async () => {
	const initial = makeBaseState(); const first = makeMockAdapter(initial, "setTools"); const manager = new InPlacePresetManager();
	const res = await manager.apply(makePreset({ name: "broken-apply", model: "openai/o3", thinking: "high", systemPrompt: "Override prompt", tools: ["read"] }), first.adapter); assert.equal(res.ok, false); assert.equal(res.rolledBack, true); assert.match(res.error ?? "", /tools update failed/i);
	assert.deepEqual(first.state, initial); assert.equal(manager.isActive(), false); assert.equal(manager.getBaseline(), null);

	let modelCalls = 0;
	const failingRollback: PresetSessionAdapter = {
		getCurrentState: () => ({ ...initial }),
		setModel: async () => {
			modelCalls++; if (modelCalls === 2) throw new Error("rollback model failed");
		},
		setTools: async () => {
			throw new Error("tools update failed");
		},
	};
	const res2 = await new InPlacePresetManager().apply(makePreset({ name: "broken-rb", model: "openai/o3", tools: ["read"] }), failingRollback); assert.equal(res2.ok, false); assert.equal(res2.rolledBack, false); assert.deepEqual(res2.rollbackErrors, ["rollback model failed"]);
	assert.match(formatApplyPresetFeedback(res2), /rollback failed/i);
});

test("InPlacePresetManager revert errors, missing setters, and concurrent apply guards", async () => {
	const initial = makeBaseState(); let failModel = false; const state = { ...initial, skills: [...initial.skills], visibleSkills: [...initial.visibleSkills], tools: [...initial.tools], mcpServers: [...initial.mcpServers] };
	const revertAdapter: PresetSessionAdapter = {
		getCurrentState: () => ({ ...state }),
		setModel: async (m) => {
			if (failModel) throw new Error("revert model failed"); state.model = m;
		},
	};
	const manager = new InPlacePresetManager(); const applyRes = await manager.apply(makePreset({ name: "m1", model: "openai/o3" }), revertAdapter); assert.equal(applyRes.ok, true); failModel = true; const revRes = await manager.revert(revertAdapter); assert.equal(revRes.ok, false);
	assert.match(revRes.error ?? "", /revert model failed/i); assert.equal(manager.isActive(), true);

	const partial = await new InPlacePresetManager().apply(makePreset({ name: "partial-adapter", model: "openai/o3", tools: ["read"] }), { getCurrentState: () => ({ ...initial }) }); assert.equal(partial.ok, true); assert.deepEqual(partial.appliedFields, []);
	assert.ok(partial.impact.warnings.some((w) => /Skipped unsupported session setter.*model.*tools/i.test(w))); const feedback = formatApplyPresetFeedback(partial); assert.match(feedback, /none applied/); assert.match(feedback, /Skipped unsupported session setter/);

	let releaseFirst!: () => void;
	const firstGate = new Promise<void>((resolve) => {
		releaseFirst = resolve;
	});
	const gatedAdapter: PresetSessionAdapter = {
		getCurrentState: () => ({ ...initial }),
		setModel: async () => {
			await firstGate;
		},
	};
	const concurrent = new InPlacePresetManager(); const p1 = concurrent.apply(makePreset({ name: "first", model: "openai/o3" }), gatedAdapter); const res2 = await concurrent.apply(makePreset({ name: "second", model: "google/gemini-2.5-flash" }), gatedAdapter); releaseFirst();
	assert.equal((await p1).ok, true); assert.equal(res2.ok, false); assert.match(res2.error ?? "", /already in progress/i);
});

test("parseApplyPresetCommand parses apply, revert, alias, picker forms and rejects bad input", () => {
	const cases: Array<[string, unknown]> = [
		["/apply-preset reviewer", { kind: "apply", presetName: "reviewer" }],
		["/apply-preset @Fast-Scout", { kind: "apply", presetName: "fast-scout" }],
		["/preset-apply architect", { kind: "apply", presetName: "architect" }],
		["/apply-preset --revert", { kind: "revert" }],
		["/apply-preset revert", { kind: "revert" }],
		["/apply-preset", { kind: "picker" }],
		["  /preset-apply  ", { kind: "picker" }],
		["/model gpt-4o", null],
		["apply-preset reviewer", null],
		["/apply-preset --unknown", null],
		["/apply-preset -x", null],
		["/apply-preset !!!", null],
		["/apply-preset " + "a".repeat(41), null],
	];
	for (const [input, expected] of cases) assert.deepEqual(parseApplyPresetCommand(input), expected, input);
});

test("renderApplyPresetConfirmBox renders diffs, cache warning, keybindings, zero forced RGB, and sanitizes input", () => {
	const current = makeBaseState(); const preset = makePreset({ name: "reviewer", model: "openai/o3", thinking: "high", tools: ["read"] }); const impact = analyzePresetApplyImpact(current, preset); const lines = renderApplyPresetConfirmBox(preset, impact, 72, 14);
	assertViewportBounds(lines, 72, 14, "confirm");
	for (const line of lines) assert.equal(visibleWidth(line), 72); assertNoForcedRgb(lines, "confirm"); assert.equal(lines.length, 14);
	for (const line of lines) {
		assert.equal(line.includes("48;2;"), false, "must not contain forced RGB background"); assert.equal(line.includes("48;5;"), false, "must not contain forced 256-color background");
	}
	const plain = lines.map(stripAnsi).join("\n");
	for (const pattern of [/Apply Preset @reviewer/, /CACHE BUST/, /model:/, /thinking:/, /tools:/, /\[y\] Apply · \[n\] Cancel · \[R\]evert/]) {
		assert.match(plain, pattern);
	}

	const evilCurrent = makeBaseState({ systemPrompt: "Line 1\nLine 2\r\n\x1b[2J\x1b[48;2;255;0;0mRedBg\x1b[0m" });
	const evilPreset = makePreset({
		name: "evil\x1b[31m\x1b[48;2;1;2;3m\x1b]0;title\x07name",
		systemPrompt: "New\nPrompt\r\nWith\x1b[2J\x1b[48;5;196mBg\x1b[0m",
		thinking: "high",
	});
	const evilImpact = analyzePresetApplyImpact(evilCurrent, evilPreset); evilImpact.warnings.push("Warn\n\x1b[2J\x1b[48;2;10;20;30mBadBg"); const sanitized = renderApplyPresetConfirmBox(evilPreset, evilImpact, 72, 14); assert.equal(sanitized.length, 14);
	for (const line of sanitized) {
		for (const bad of ["\n", "\r", "\x1b[2J", "\x1b]0;", "48;2;", "48;5;"]) {
			assert.equal(line.includes(bad), false, `must not contain ${JSON.stringify(bad)}`);
		}
	}
	assertViewportBounds(sanitized, 72, 14, "sanitized");
	for (const line of sanitized) assert.equal(visibleWidth(line), 72);

	const narrow = renderApplyPresetConfirmBox(preset, impact, 20, 6); assert.equal(narrow.length, 6); assertViewportBounds(narrow, 20, 6, "narrow");
});

test("PresetsModalController.open('--apply') opens apply confirmation on Enter and executes onApplyPresetInPlace", async () => {
	await withTempDir("lazypi-presets-apply-modal-", (root) => {
		const store = new SubagentPresetStore({ cwd: root, agentDir: root });
		store.savePreset({
			name: "fast",
			model: "antigravity/gemini-4-carbon",
			thinking: "low",
			skills: [],
			visibleSkills: [],
			tools: ["read"],
			mcpServers: [],
			scope: "project",
		});
		const applied: string[] = [];
		const modal = new PresetsModalController({
			store,
			getAvailableModels: () => [{ id: "gemini-4-carbon", provider: "antigravity", fullId: "antigravity/gemini-4-carbon", label: "Gemini 4 Carbon", reasoning: true, supportedThinkingLevels: ["low", "medium", "high"] }],
			getAvailableSkills: () => [],
			getAvailableTools: () => [{ name: "read", description: "Read files" }],
			getAvailableMcpServers: () => [],
			onApplyPresetInPlace: async (preset) => {
				applied.push(preset.name);
				return { applied: true, message: `Applied ${preset.name}` };
			},
			getCurrentSessionState: () => makeBaseState(),
			showToast: () => {},
		});

		const renderModal = () => {
			const screen = Array.from({ length: 26 }, () => " ".repeat(90));
			modal.composite(screen, 90, 26);
			return screen.map(stripAnsi).join("\n");
		};

		modal.open("--apply");
		const listView = renderModal();
		assert.match(listView, /Apply Preset/);
		assert.match(listView, /\[A\]pply · \[E\]dit/);

		modal.handleInput("\r");
		const confirmView = renderModal();
		assert.match(confirmView, /Apply Preset @fast/);

		modal.handleInput("\r");
		assert.deepEqual(applied, ["fast"]);

		modal.open("");
		const editListView = renderModal();
		assert.match(editListView, /\[E\]dit · \[D\]elete/);
	});
});

test("createHostServices handleApplyPresetCommand supports picker --apply, prefix match, MCP tool filtering, and --revert", async () => {
	await withTempDir("lazypi-host-apply-preset-", async (root) => {
		const store = new SubagentPresetStore({ cwd: root, agentDir: root });
		store.savePreset({
			name: "deep-review",
			model: "",
			thinking: "high",
			systemPrompt: "Review carefully",
			skills: ["code-review"],
			visibleSkills: [],
			tools: [],
			mcpServers: ["doop"],
			scope: "project",
		});

		let thinking = "medium";
		let activeTools = ["read", "edit", "mcp__doop__run", "mcp__other__ping"];
		const allTools = activeTools.map((name) => ({ name }));
		const popupArgs: string[] = [];
		const notifications: string[] = [];
		const prefixMutations: string[] = [];

		const hostState: any = {
			pi: {
				getThinkingLevel: () => thinking,
				setThinkingLevel: (lvl: string) => { thinking = lvl; },
				getActiveTools: () => activeTools,
				setActiveTools: (tools: string[]) => { activeTools = [...tools]; },
				getAllTools: () => allTools,
				setModel: async () => true,
			},
			lastCtx: { cwd: root, hasUI: true, model: { provider: "anthropic", id: "claude-sonnet-4-5" } },
			presetStore: store,
			checkpoints: { recordPrefixMutation: (reason: string) => prefixMutations.push(reason) },
			extensions: { getMcpServers: () => [{ name: "doop", enabled: true }, { name: "other", enabled: true }] },
			getAvailablePresetModels: () => [],
			resolveFuzzyModel: async () => undefined,
			openPresetsPopup: async (args: string) => { popupArgs.push(args); },
			notifyBoth: (msg: string) => { notifications.push(msg); },
			requestRender: () => {},
		};

		const services = createHostServices(hostState);
		await services.handleApplyPresetCommand("", hostState.lastCtx);
		assert.deepEqual(popupArgs, ["--apply"]);

		await services.handleApplyPresetCommand("deep", hostState.lastCtx);
		assert.equal(thinking, "high");
		assert.deepEqual(activeTools, ["read", "edit", "mcp__doop__run"]);
		assert.equal(services.getPresetOverrides().appliedSystemPrompt, "Review carefully");
		assert.deepEqual(services.getPresetOverrides().appliedMcpServers, ["doop"]);
		assert.ok(prefixMutations.includes("preset:deep-review"));

		await services.handleApplyPresetCommand("--revert", hostState.lastCtx);
		assert.equal(thinking, "medium");
		assert.deepEqual(activeTools, ["read", "edit", "mcp__doop__run", "mcp__other__ping"]);
		assert.equal(services.getPresetOverrides().appliedSystemPrompt, undefined);
		assert.equal(services.getPresetOverrides().appliedMcpServers, undefined);
		assert.ok(notifications.some((m) => /revert/i.test(m)));
	});
});
