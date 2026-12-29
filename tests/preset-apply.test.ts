import assert from "node:assert/strict";
import test from "node:test";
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
import type { PresetModelOption } from "../extensions/lazypi/types.ts";

const stripAnsi = (s: string) => s.replace(/\x1b\[[0-9;:]*m|\x1b\][^\x07]*\x07/g, "");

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
	return {
		name: "reviewer",
		model: "",
		thinking: "medium",
		skills: [],
		visibleSkills: [],
		tools: [],
		mcpServers: [],
		...overrides,
	};
}

function makeMockAdapter(
	initial: PresetSessionState,
	failOn?: keyof PresetSessionAdapter,
): { state: PresetSessionState; calls: string[]; adapter: PresetSessionAdapter } {
	const state: PresetSessionState = {
		...initial,
		skills: [...initial.skills],
		visibleSkills: [...initial.visibleSkills],
		tools: [...initial.tools],
		mcpServers: [...initial.mcpServers],
	};
	const calls: string[] = [];

	const adapter: PresetSessionAdapter = {
		getCurrentState: () => ({
			...state,
			skills: [...state.skills],
			visibleSkills: [...state.visibleSkills],
			tools: [...state.tools],
			mcpServers: [...state.mcpServers],
		}),
		setModel: async (model) => {
			calls.push(`setModel:${model}`);
			if (failOn === "setModel") throw new Error("model switch failed");
			state.model = model;
		},
		setThinking: async (thinking) => {
			calls.push(`setThinking:${thinking}`);
			if (failOn === "setThinking") throw new Error("thinking switch failed");
			state.thinking = thinking;
		},
		setSystemPromptOverride: async (systemPrompt) => {
			calls.push(`setSystemPromptOverride:${systemPrompt ?? "undefined"}`);
			if (failOn === "setSystemPromptOverride") throw new Error("prompt override failed");
			state.systemPrompt = systemPrompt;
		},
		setSkillConfig: async (cfg) => {
			calls.push(`setSkillConfig:${cfg.skills.join(",")}|vis:${cfg.visibleSkills.join(",")}`);
			if (failOn === "setSkillConfig") throw new Error("skill config failed");
			state.skills = [...cfg.skills];
			state.visibleSkills = [...cfg.visibleSkills];
		},
		setTools: async (tools) => {
			calls.push(`setTools:${tools.join(",")}`);
			if (failOn === "setTools") throw new Error("tools update failed");
			state.tools = [...tools];
		},
		setMcpServers: async (mcpServers) => {
			calls.push(`setMcpServers:${mcpServers.join(",")}`);
			if (failOn === "setMcpServers") throw new Error("mcp update failed");
			state.mcpServers = [...mcpServers];
		},
	};

	return { state, calls, adapter };
}

test("analyzePresetApplyImpact classifies no-op / inherited preset as cacheImpact 'none'", () => {
	const current = makeBaseState();
	const preset = makePreset({ name: "noop", thinking: "medium" });
	const impact = analyzePresetApplyImpact(current, preset);

	assert.equal(impact.hasChanges, false);
	assert.deepEqual(impact.changedFields, []);
	assert.equal(impact.cacheImpact, "none");
	assert.deepEqual(impact.cacheReasons, []);
	assert.equal(impact.diffs.model.inherited, true);
	assert.equal(impact.diffs.tools.inherited, true);
	assert.deepEqual(impact.effectiveState, current);
});

test("analyzePresetApplyImpact classifies thinking-only change as cacheImpact 'partial'", () => {
	const current = makeBaseState({ thinking: "low" });
	const preset = makePreset({ name: "deep-think", thinking: "high" });
	const impact = analyzePresetApplyImpact(current, preset);

	assert.equal(impact.hasChanges, true);
	assert.deepEqual(impact.changedFields, ["thinking"]);
	assert.equal(impact.cacheImpact, "partial");
	assert.equal(impact.cacheReasons.length, 1);
	assert.match(impact.cacheReasons[0]!, /thinking/i);
});

test("analyzePresetApplyImpact classifies model, prompt, skills, visibleSkills, tools, mcp changes as 'bust'", () => {
	const current = makeBaseState();
	const preset = makePreset({
		name: "full-override",
		model: "openai/o3",
		thinking: "high",
		systemPrompt: "Strict reviewer prompt",
		skills: ["security-audit"],
		visibleSkills: ["security-audit"],
		tools: ["read"],
		mcpServers: ["github"],
	});
	const impact = analyzePresetApplyImpact(current, preset);

	assert.equal(impact.hasChanges, true);
	assert.equal(impact.cacheImpact, "bust");
	assert.deepEqual(impact.changedFields, [
		"model",
		"thinking",
		"systemPrompt",
		"skills",
		"visibleSkills",
		"tools",
		"mcpServers",
	]);
	assert.equal(impact.cacheReasons.length, 6);
});

test("analyzePresetApplyImpact clamps unsupported thinking level and emits warning", () => {
	const current = makeBaseState({ thinking: "low" });
	const preset = makePreset({
		name: "max-think",
		model: "openai/gpt-4o-mini",
		thinking: "max",
	});
	const modelOptions: PresetModelOption[] = [
		{
			provider: "openai",
			id: "gpt-4o-mini",
			fullId: "openai/gpt-4o-mini",
			reasoning: false,
			supportedThinkingLevels: ["off"],
		},
	];

	const impact = analyzePresetApplyImpact(current, preset, modelOptions);
	assert.equal(impact.effectiveState.thinking, "off");
	assert.deepEqual(impact.thinkingClamped, {
		requested: "max",
		applied: "off",
		model: "openai/gpt-4o-mini",
	});
	assert.equal(impact.warnings.length, 1);
	assert.match(impact.warnings[0]!, /does not support thinking level "max".*clamped to "off"/i);
	assert.match(impact.diffs.thinking.note ?? "", /clamped from max to off/i);
});

test("InPlacePresetManager applies single preset, chains a second preset, and reverts to original baseline", async () => {
	const initial = makeBaseState();
	const { state, adapter } = makeMockAdapter(initial);
	const manager = new InPlacePresetManager();

	assert.equal(manager.isActive(), false);
	assert.equal(manager.getBaseline(), null);

	// First apply: change model and tools
	const first = makePreset({
		name: "scout",
		model: "google/gemini-2.5-flash",
		thinking: "low",
		tools: ["read"],
	});
	const res1 = await manager.apply(first, adapter);
	assert.equal(res1.ok, true);
	assert.equal(res1.baselineCaptured, true);
	assert.deepEqual(res1.appliedFields, ["model", "thinking", "tools"]);
	assert.equal(state.model, "google/gemini-2.5-flash");
	assert.equal(state.thinking, "low");
	assert.deepEqual(state.tools, ["read"]);
	// Inherited fields remain untouched
	assert.equal(state.systemPrompt, initial.systemPrompt);
	assert.deepEqual(state.mcpServers, initial.mcpServers);

	// Second chained apply: change systemPrompt and mcpServers
	const second = makePreset({
		name: "architect",
		thinking: "high",
		systemPrompt: "Architecture mode",
		mcpServers: ["doop", "docs"],
	});
	const res2 = await manager.apply(second, adapter);
	assert.equal(res2.ok, true);
	assert.equal(res2.baselineCaptured, false); // original baseline preserved!
	assert.equal(manager.getActivePresetName(), "architect");
	assert.deepEqual(manager.getHistory(), ["scout", "architect"]);
	assert.equal(manager.getBaseline()?.state.model, initial.model);
	assert.equal(manager.getBaseline()?.state.thinking, initial.thinking);

	// Revert restores original baseline (before first apply!)
	const rev = await manager.revert(adapter);
	assert.equal(rev.ok, true);
	assert.equal(rev.revertedFromPreset, "architect");
	assert.deepEqual(state, initial);
	assert.equal(manager.isActive(), false);
	assert.equal(manager.getBaseline(), null);

	// Reverting again when inactive returns clean error
	const revAgain = await manager.revert(adapter);
	assert.equal(revAgain.ok, false);
	assert.match(revAgain.error ?? "", /No active preset/i);
});

test("InPlacePresetManager rolls back cleanly when an adapter call throws partway through", async () => {
	const initial = makeBaseState();
	const { state, adapter } = makeMockAdapter(initial, "setTools");
	const manager = new InPlacePresetManager();

	const preset = makePreset({
		name: "broken-apply",
		model: "openai/o3",
		thinking: "high",
		systemPrompt: "Override prompt",
		tools: ["read"],
	});

	const res = await manager.apply(preset, adapter);
	assert.equal(res.ok, false);
	assert.equal(res.rolledBack, true);
	assert.match(res.error ?? "", /tools update failed/i);
	// All previously mutated fields (model, thinking, systemPrompt) must be restored
	assert.deepEqual(state, initial);
	// Baseline should not remain captured after a failed first apply
	assert.equal(manager.isActive(), false);
	assert.equal(manager.getBaseline(), null);
});

test("parseApplyPresetCommand parses apply, revert, alias, and picker forms", () => {
	assert.deepEqual(parseApplyPresetCommand("/apply-preset reviewer"), {
		kind: "apply",
		presetName: "reviewer",
	});
	assert.deepEqual(parseApplyPresetCommand("/apply-preset @Fast-Scout"), {
		kind: "apply",
		presetName: "fast-scout",
	});
	assert.deepEqual(parseApplyPresetCommand("/preset-apply architect"), {
		kind: "apply",
		presetName: "architect",
	});
	assert.deepEqual(parseApplyPresetCommand("/apply-preset --revert"), { kind: "revert" });
	assert.deepEqual(parseApplyPresetCommand("/apply-preset revert"), { kind: "revert" });
	assert.deepEqual(parseApplyPresetCommand("/apply-preset"), { kind: "picker" });
	assert.deepEqual(parseApplyPresetCommand("  /preset-apply  "), { kind: "picker" });
	assert.equal(parseApplyPresetCommand("/model gpt-4o"), null);
	assert.equal(parseApplyPresetCommand("apply-preset reviewer"), null);
});

test("formatApplyPresetFeedback and formatActivePresetBadge produce clear status output", async () => {
	const initial = makeBaseState();
	const { adapter } = makeMockAdapter(initial);
	const manager = new InPlacePresetManager();

	assert.equal(formatActivePresetBadge(manager), "");

	const applyRes = await manager.apply(
		makePreset({ name: "reviewer", model: "openai/o3", thinking: "high" }),
		adapter,
	);
	const applyMsg = formatApplyPresetFeedback(applyRes);
	assert.match(applyMsg, /Applied @reviewer/);
	assert.match(applyMsg, /cache: bust/);

	const badge = formatActivePresetBadge(manager);
	assert.match(stripAnsi(badge), /preset:@reviewer/);
	assert.equal(badge.includes("48;2;"), false);

	const revertRes = await manager.revert(adapter);
	const revertMsg = formatApplyPresetFeedback(revertRes);
	assert.match(revertMsg, /Reverted @reviewer/);
	assert.equal(formatActivePresetBadge(manager), "");
});

test("renderApplyPresetConfirmBox renders diffs, cache warning, keybindings, and zero forced RGB bg", () => {
	const current = makeBaseState();
	const preset = makePreset({
		name: "reviewer",
		model: "openai/o3",
		thinking: "high",
		tools: ["read"],
	});
	const impact = analyzePresetApplyImpact(current, preset);
	const lines = renderApplyPresetConfirmBox(preset, impact, 72, 14);

	assert.equal(lines.length, 14);
	for (const line of lines) {
		assert.equal(visibleWidth(line), 72);
		assert.equal(line.includes("48;2;"), false, "must not contain forced RGB background");
		assert.equal(line.includes("48;5;"), false, "must not contain forced 256-color background");
	}

	const plain = lines.map(stripAnsi).join("\n");
	assert.match(plain, /Apply Preset @reviewer/);
	assert.match(plain, /CACHE BUST/);
	assert.match(plain, /model:/);
	assert.match(plain, /thinking:/);
	assert.match(plain, /tools:/);
	assert.match(plain, /\[Enter\] Apply · \[r\] Revert · \[Esc\] Cancel/);
});

test("renderApplyPresetConfirmBox sanitizes multiline systemPrompt, CSI/OSC, and RGB backgrounds", () => {
	const current = makeBaseState({
		systemPrompt: "Line 1\nLine 2\r\n\x1b[2J\x1b[48;2;255;0;0mRedBg\x1b[0m",
	});
	const preset = makePreset({
		name: "evil\x1b[31m\x1b[48;2;1;2;3m\x1b]0;title\x07name",
		systemPrompt: "New\nPrompt\r\nWith\x1b[2J\x1b[48;5;196mBg\x1b[0m",
		thinking: "high",
	});
	const impact = analyzePresetApplyImpact(current, preset);
	impact.warnings.push("Warn\n\x1b[2J\x1b[48;2;10;20;30mBadBg");

	const lines = renderApplyPresetConfirmBox(preset, impact, 72, 14);
	assert.equal(lines.length, 14);
	for (const line of lines) {
		assert.equal(line.includes("\n"), false, "must not contain raw LF");
		assert.equal(line.includes("\r"), false, "must not contain raw CR");
		assert.equal(line.includes("\x1b[2J"), false, "must strip non-SGR CSI");
		assert.equal(line.includes("\x1b]0;"), false, "must strip OSC");
		assert.equal(line.includes("48;2;"), false, "must strip forced RGB bg");
		assert.equal(line.includes("48;5;"), false, "must strip forced 256-color bg");
		assert.equal(visibleWidth(line), 72);
	}
});

test("renderApplyPresetConfirmBox strictly respects narrow 20x6 viewport bounds", () => {
	const current = makeBaseState();
	const preset = makePreset({ name: "reviewer", model: "openai/o3", thinking: "high" });
	const impact = analyzePresetApplyImpact(current, preset);

	const lines = renderApplyPresetConfirmBox(preset, impact, 20, 6);
	assert.equal(lines.length, 6);
	for (const line of lines) {
		assert.ok(visibleWidth(line) <= 20, `expected width <= 20, got ${visibleWidth(line)}`);
	}
});

test("analyzePresetApplyImpact filters effectiveVisibleSkills to be disjoint from effectiveSkills", () => {
	const current = makeBaseState({ skills: ["git-workflow"], visibleSkills: ["code-review"] });
	const preset = makePreset({
		name: "overlap-test",
		skills: ["security-audit", "git-workflow"],
		visibleSkills: ["security-audit", "docs", "git-workflow"],
	});
	const impact = analyzePresetApplyImpact(current, preset);
	assert.deepEqual(impact.effectiveState.skills, ["security-audit", "git-workflow"]);
	assert.deepEqual(impact.effectiveState.visibleSkills, ["docs"]);
});

test("analyzePresetApplyImpact deduplicates canonical model IDs and warns on unknown model", () => {
	const modelOptions: PresetModelOption[] = [
		{
			provider: "openai",
			id: "gpt-4o",
			fullId: "openai/gpt-4o",
			reasoning: false,
		},
	];

	// Same canonical model ("gpt-4o" vs "openai/gpt-4o") should not cause a model change / cache bust
	const current = makeBaseState({ model: "gpt-4o", thinking: "off" });
	const sameModelPreset = makePreset({
		name: "same-model",
		model: "openai/gpt-4o",
		thinking: "off",
	});
	const sameImpact = analyzePresetApplyImpact(current, sameModelPreset, modelOptions);
	assert.equal(sameImpact.diffs.model.changed, false);
	assert.equal(sameImpact.cacheImpact, "none");
	assert.equal(sameImpact.effectiveState.model, "openai/gpt-4o");

	// Non-reasoning model without explicit supportedThinkingLevels clamps thinking to "off"
	const clampPreset = makePreset({
		name: "non-reasoning-clamp",
		model: "openai/gpt-4o",
		thinking: "high",
	});
	const clampImpact = analyzePresetApplyImpact(current, clampPreset, modelOptions);
	assert.equal(clampImpact.effectiveState.thinking, "off");
	assert.equal(clampImpact.thinkingClamped?.applied, "off");
	assert.ok(clampImpact.warnings.some((w) => /clamped to "off"/i.test(w)));

	// Unknown model emits a clear warning
	const unknownPreset = makePreset({
		name: "unknown-model",
		model: "openai/nonexistent-model",
		thinking: "medium",
	});
	const unknownImpact = analyzePresetApplyImpact(current, unknownPreset, modelOptions);
	assert.ok(unknownImpact.warnings.some((w) => /not found in available model options/i.test(w)));
});

test("InPlacePresetManager reports rolledBack: false when rollback itself throws", async () => {
	const initial = makeBaseState();
	let modelCalls = 0;
	const adapter: PresetSessionAdapter = {
		getCurrentState: () => ({ ...initial }),
		setModel: async () => {
			modelCalls++;
			if (modelCalls === 2) throw new Error("rollback model failed");
		},
		setTools: async () => {
			throw new Error("tools update failed");
		},
	};
	const manager = new InPlacePresetManager();
	const res = await manager.apply(
		makePreset({ name: "broken-rb", model: "openai/o3", tools: ["read"] }),
		adapter,
	);

	assert.equal(res.ok, false);
	assert.equal(res.rolledBack, false);
	assert.deepEqual(res.rollbackErrors, ["rollback model failed"]);
	assert.match(formatApplyPresetFeedback(res), /rollback failed/i);
});

test("InPlacePresetManager revert() returns error when an adapter setter throws", async () => {
	const initial = makeBaseState();
	let failModel = false;
	const state = { ...initial, skills: [...initial.skills], visibleSkills: [...initial.visibleSkills], tools: [...initial.tools], mcpServers: [...initial.mcpServers] };
	const adapter: PresetSessionAdapter = {
		getCurrentState: () => ({ ...state }),
		setModel: async (m) => {
			if (failModel) throw new Error("revert model failed");
			state.model = m;
		},
	};
	const manager = new InPlacePresetManager();
	const applyRes = await manager.apply(makePreset({ name: "m1", model: "openai/o3" }), adapter);
	assert.equal(applyRes.ok, true);

	failModel = true;
	const revRes = await manager.revert(adapter);
	assert.equal(revRes.ok, false);
	assert.match(revRes.error ?? "", /revert model failed/i);
	assert.equal(manager.isActive(), true);
});

test("InPlacePresetManager warns on missing optional adapter setters and omits them from appliedFields", async () => {
	const initial = makeBaseState();
	const adapter: PresetSessionAdapter = {
		getCurrentState: () => ({ ...initial }),
		// Omit setTools and setModel
	};
	const manager = new InPlacePresetManager();
	const res = await manager.apply(
		makePreset({ name: "partial-adapter", model: "openai/o3", tools: ["read"] }),
		adapter,
	);

	assert.equal(res.ok, true);
	assert.deepEqual(res.appliedFields, []);
	assert.ok(
		res.impact.warnings.some((w) => /Skipped unsupported session setter.*model.*tools/i.test(w)),
	);
	const feedback = formatApplyPresetFeedback(res);
	assert.match(feedback, /none applied/);
	assert.match(feedback, /Skipped unsupported session setter/);
});

test("InPlacePresetManager rejects concurrent apply() calls cleanly", async () => {
	const initial = makeBaseState();
	let releaseFirst!: () => void;
	const firstGate = new Promise<void>((resolve) => {
		releaseFirst = resolve;
	});
	const adapter: PresetSessionAdapter = {
		getCurrentState: () => ({ ...initial }),
		setModel: async () => {
			await firstGate;
		},
	};
	const manager = new InPlacePresetManager();
	const p1 = manager.apply(makePreset({ name: "first", model: "openai/o3" }), adapter);
	const res2 = await manager.apply(makePreset({ name: "second", model: "google/gemini-2.5-flash" }), adapter);
	releaseFirst();
	const res1 = await p1;

	assert.equal(res1.ok, true);
	assert.equal(res2.ok, false);
	assert.match(res2.error ?? "", /already in progress/i);
});

test("parseApplyPresetCommand rejects unknown flags and invalid preset names", () => {
	assert.equal(parseApplyPresetCommand("/apply-preset --unknown"), null);
	assert.equal(parseApplyPresetCommand("/apply-preset -x"), null);
	assert.equal(parseApplyPresetCommand("/apply-preset !!!"), null);
	assert.equal(parseApplyPresetCommand("/apply-preset " + "a".repeat(41)), null);
});

