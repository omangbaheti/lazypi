import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { HerdrBridge } from "../extensions/lazypi/herdr-bridge.ts";
import { PresetsModalController } from "../extensions/lazypi/presets-modal.ts";
import { SubagentPresetStore } from "../extensions/lazypi/presets-store.ts";
import { TaskboardHub } from "../extensions/lazypi/taskboard-hub.ts";
import { getVisibleThreadNodes } from "../extensions/lazypi/threads.ts";
import type { SubagentPreset } from "../extensions/lazypi/types.ts";
import { computeGraphLayers, navigateGraphSpatially, renderWorkflowGraph } from "../extensions/lazypi/workflow-graph.ts";
import {
	WorkflowRuntimeManager,
	buildPiArgsForPreset,
	buildWorkflowThreadNodes,
	parseVerdictFromOutput,
	parseWorkflowThreadSessionPath,
} from "../extensions/lazypi/workflows-runtime.ts";
import { WorkflowsModalController } from "../extensions/lazypi/workflows-view.ts";
import {
	IterationLoopRunner,
	WorkflowDagRunner,
	buildFreshContextHandoff,
	createTopologyTemplate,
	loadWorkflowDefinitions,
	saveWorkflowDefinitions,
	validateWorkflowDag,
	type IterationLoopState,
	type WorkflowDefinition,
	type WorkflowRunState,
} from "../extensions/lazypi/workflows.ts";
import { assertNoForcedRgb, assertViewportBounds, stripAnsi, waitFor, withTempDir } from "./test-helpers.ts";

const sampleRun = (overrides: Partial<WorkflowRunState> = {}): WorkflowRunState => ({
	runId: "run-1", workflowId: "tpl-software-factory", name: "Software Factory", topology: "software-factory",
	status: "failed", startedAt: Date.now() - 2500, finishedAt: Date.now(), totalCostUsd: 0.045, rounds: 2,
	nodeOrder: ["spec", "worktree-impl", "verify"],
	nodes: {
		spec: { id: "spec", name: "Specification", dependsOn: [], status: "completed", durationMs: 400, costUsd: 0.01, retries: 0, output: "Spec written" },
		"worktree-impl": { id: "worktree-impl", name: "Worktree Implementation", dependsOn: ["spec"], status: "completed", durationMs: 1200, costUsd: 0.025, retries: 1, output: "Implemented feature" },
		verify: { id: "verify", name: "Verification Suite", dependsOn: ["worktree-impl"], status: "failed", durationMs: 900, costUsd: 0.01, retries: 0, error: "1 test failed" },
	},
	...overrides,
});

const sampleLoop: IterationLoopState = {
	config: { id: "loop-1", name: "Auto-fix lint", goal: "Zero lint errors", maxIterations: 5, budgetCapUsd: 0.25, freshContextHandoff: true },
	status: "running", currentIteration: 2, totalCostUsd: 0.04, consecutiveFailures: 1,
	handoffDigest: "[Handoff after iteration 1] 2 warnings remaining", records: [],
};

const typeKeys = (modal: WorkflowsModalController, seq: string | readonly string[]) => {
	for (const k of seq) modal.handleKey(k);
};

test("IterationLoopRunner handles completion, all stop conditions, abort, NaN safety, and in-flight timeout", async () => {
	const updates: IterationLoopState[] = [];
	const seenHandoffs: string[] = [];
	const passState = await new IterationLoopRunner({
		config: { id: "loop-pass", name: "Fix tests", goal: "Make all unit tests pass", maxIterations: 5, freshContextHandoff: true },
		runIteration: async ({ iteration, handoffDigest }) => {
			seenHandoffs.push(handoffDigest);
			return { output: `attempt-${iteration} output`, costUsd: 0.02, summary: `Tried fix ${iteration}`, modifiedFiles: [`src/file${iteration}.ts`] };
		},
		verify: async ({ iteration }) => ({ passed: iteration === 2, summary: iteration === 2 ? "All green" : "1 test failed", exitCode: iteration === 2 ? 0 : 1 }),
		onUpdate: (s) => updates.push(s),
	}).run();
	assert.deepEqual([passState.status, passState.currentIteration, passState.records.length], ["completed", 2, 2]);
	assert.ok(Math.abs(passState.totalCostUsd - 0.04) < 1e-9 && updates.length >= 3);
	assert.equal(seenHandoffs[0], "");
	assert.ok(seenHandoffs[1].includes("Handoff after iteration 1") && seenHandoffs[1].includes("1 test failed") && seenHandoffs[1].includes("src/file1.ts"));

	const stopCases = [
		{ id: "loop-max", config: { maxIterations: 3, freshContextHandoff: false }, cost: 0.01, expected: ["max_iterations", 3] },
		{ id: "loop-budget", config: { maxIterations: 10, budgetCapUsd: 0.05, freshContextHandoff: true }, cost: 0.03, expected: ["budget_cap", 2] },
		{ id: "loop-consec", config: { maxIterations: 10, stopOnConsecutiveFailures: 2, freshContextHandoff: true, maxHandoffChars: 120 }, cost: 0, expected: ["consecutive_failures", 2] },
	] as const;
	for (const c of stopCases) {
		const s = await new IterationLoopRunner({
			config: { id: c.id, name: c.id, goal: "g", ...c.config },
			runIteration: async ({ iteration, handoffDigest }) => {
				if (!c.config.freshContextHandoff) assert.equal(handoffDigest, "");
				return { output: "x".repeat(400), costUsd: c.cost, summary: `Attempt ${iteration}` };
			},
			verify: async () => ({ passed: false, summary: "fail", exitCode: 1 }),
		}).run();
		assert.deepEqual([s.status, s.currentIteration], [...c.expected], c.id);
		if (c.id === "loop-budget") assert.ok(s.totalCostUsd >= 0.05);
		if (c.id === "loop-consec") assert.ok(s.handoffDigest.length <= 120);
	}

	let fakeNow = 1000;
	const timeoutState = await new IterationLoopRunner({
		config: { id: "loop-timeout", name: "t", goal: "g", maxIterations: 5, maxDurationMs: 500, freshContextHandoff: false },
		now: () => fakeNow,
		runIteration: async () => { fakeNow += 600; return { output: "slow" }; },
		verify: async () => ({ passed: false, summary: "slow fail" }),
	}).run();
	assert.deepEqual([timeoutState.status, timeoutState.currentIteration], ["timeout", 1]);

	const ac = new AbortController();
	const abortState = await new IterationLoopRunner({
		config: { id: "loop-abort", name: "a", goal: "g", maxIterations: 5, freshContextHandoff: false },
		runIteration: async ({ iteration }) => { if (iteration === 2) ac.abort(); return { output: `iter ${iteration}` }; },
		verify: async () => ({ passed: false, summary: "not yet" }),
	}).run({ signal: ac.signal });
	assert.deepEqual([abortState.status, abortState.currentIteration], ["cancelled", 2]);

	const nanState = await new IterationLoopRunner({
		config: { id: "nan-cost", name: "NaN", goal: "g", maxIterations: 3, budgetCapUsd: 0.05, freshContextHandoff: true, maxHandoffChars: 12 },
		runIteration: async ({ iteration }) => ({ output: `iter-${iteration}-long-output-text`, costUsd: iteration === 1 ? Number.NaN : 0.06 }),
		verify: async () => ({ passed: false, summary: "keep going" }),
	}).run();
	assert.deepEqual([nanState.status, Number.isFinite(nanState.totalCostUsd), nanState.totalCostUsd], ["budget_cap", true, 0.06]);
	assert.ok(nanState.handoffDigest.length <= 12);
	assert.equal(buildFreshContextHandoff("g", nanState.records, Number.NaN), "");
	assert.equal(buildFreshContextHandoff("g", nanState.records, 0), "");

	let sawAbort = false;
	const inflight = await new IterationLoopRunner({
		config: { id: "timeout-inflight", name: "t", goal: "g", maxIterations: 5, maxDurationMs: 30, freshContextHandoff: false },
		runIteration: async ({ signal }) => {
			await new Promise<void>((resolve, reject) => {
				const t = setTimeout(resolve, 500);
				signal.addEventListener("abort", () => { clearTimeout(t); sawAbort = true; reject(new Error("aborted by timeout")); }, { once: true });
			});
			return { output: "never" };
		},
		verify: async () => ({ passed: true, summary: "ok" }),
	}).run();
	assert.deepEqual([sawAbort, inflight.status, inflight.records.length], [true, "timeout", 1]);
});

test("validateWorkflowDag and WorkflowDagRunner cover validation, topologies, loops, feedback, pause/abort/retry, and persistence", async () => {
	const invalidCases: Array<[WorkflowDefinition, RegExp]> = [
		[{ id: "cyc", name: "Cyc", topology: "pipeline", nodes: [{ id: "a", name: "A", dependsOn: ["c"] }, { id: "b", name: "B", dependsOn: ["a"] }, { id: "c", name: "C", dependsOn: ["b"] }] }, /cyclic/i],
		[{ id: "miss", name: "Miss", topology: "pipeline", nodes: [{ id: "a", name: "A", dependsOn: ["nonexistent"] }] }, /nonexistent/],
		[{ id: "bad-down", name: "Down", topology: "pipeline", nodes: [{ id: "a", name: "A", dependsOn: [], retryTargetNodeId: "b" }, { id: "b", name: "B", dependsOn: ["a"] }] }, /not an ancestor/],
		[{ id: "bad-sib", name: "Sib", topology: "fan-out-fan-in", nodes: [{ id: "a", name: "A", dependsOn: [] }, { id: "b", name: "B", dependsOn: [], retryTargetNodeId: "a" }] }, /not an ancestor/],
	];
	for (const [def, re] of invalidCases) {
		const res = validateWorkflowDag(def);
		assert.equal(res.valid, false, def.id);
		assert.ok(res.errors.some((e) => re.test(e)), def.id);
	}
	assert.throws(() => new WorkflowDagRunner({ definition: invalidCases[0][0], executeNode: async () => ({ output: "" }) }), /Invalid workflow DAG/);

	let active = 0;
	let peak = 0;
	let reduceKeys: string[] = [];
	const fanState = await new WorkflowDagRunner({
		definition: createTopologyTemplate("fan-out-fan-in", { targets: ["t1", "t2", "t3", "t4", "t5"], maxConcurrency: 2 }),
		executeNode: async ({ node, upstreamOutputs }) => {
			active++; peak = Math.max(peak, active);
			await new Promise((r) => setTimeout(r, 10));
			active--;
			if (node.id === "reduce") { reduceKeys = Object.keys(upstreamOutputs).sort(); return { output: `reduced ${reduceKeys.length}`, costUsd: 0.01 }; }
			return { output: `mapped ${node.id}`, costUsd: 0.005 };
		},
	}).run();
	assert.deepEqual([fanState.status, peak, reduceKeys, fanState.nodes["reduce"].output], ["completed", 2, ["map-1", "map-2", "map-3", "map-4", "map-5"], "reduced 5"]);

	const failState = await new WorkflowDagRunner({
		definition: createTopologyTemplate("pipeline", { stages: ["s1", "s2", "s3"] }),
		executeNode: async ({ node }) => { if (node.id === "s2") throw new Error("s2 exploded"); return { output: `ok-${node.id}` }; },
	}).run();
	assert.deepEqual([failState.status, failState.nodes["s1"].status, failState.nodes["s2"].status, failState.nodes["s3"].status], ["failed", "completed", "failed", "skipped"]);

	const executed: string[] = [];
	const feedbackSeen: Array<{ round: number; loopRound?: number; feedback?: string; priorLoopOutput?: string }> = [];
	let sfReviews = 0;
	const sfDef = createTopologyTemplate("software-factory", { maxRounds: 2 });
	sfDef.nodes[0].metadata = { cardId: "CARD-ERR" };
	const sfState = await new WorkflowDagRunner({
		definition: sfDef,
		onCardStatusChange: async () => { throw new Error("kanban backend down"); },
		executeNode: async ({ node, round, loopRound, feedback, priorLoopOutput }) => {
			executed.push(node.id);
			if (node.id === "worktree-impl") feedbackSeen.push({ round, loopRound, feedback, priorLoopOutput });
			if (node.id === "adversarial-review") {
				sfReviews++;
				return sfReviews === 1 ? { output: "Fix null check in parser.ts", verdict: "changes_requested", costUsd: 0.02 } : { output: "LGTM", verdict: "approved", costUsd: 0.02 };
			}
			return { output: `${node.id}-done`, costUsd: 0.01 };
		},
	}).run();
	assert.deepEqual([sfState.status, sfState.rounds, sfState.nodes["merge-ready"].status], ["completed", 2, "completed"]);
	assert.deepEqual(executed, ["spec", "worktree-impl", "verify", "adversarial-review", "worktree-impl", "verify", "adversarial-review", "merge-ready"]);
	assert.deepEqual([feedbackSeen[0].feedback, feedbackSeen[1].feedback, feedbackSeen[1].priorLoopOutput, feedbackSeen[1].loopRound], [undefined, "Fix null check in parser.ts", "Fix null check in parser.ts", 1]);

	const exhausted = await new WorkflowDagRunner({
		definition: createTopologyTemplate("software-factory", { maxRounds: 1 }),
		executeNode: async ({ node }) => node.id === "adversarial-review" ? { output: "Still broken", verdict: "changes_requested" } : { output: `ok:${node.id}`, verdict: "passed" },
	}).run();
	assert.deepEqual([exhausted.status, exhausted.nodes["adversarial-review"].status, exhausted.nodes["merge-ready"].status], ["failed", "failed", "skipped"]);
	assert.match(exhausted.nodes["adversarial-review"].error ?? "", /Exceeded maxLoopRounds/);

	let brReviews = 0;
	const brState = await new WorkflowDagRunner({
		definition: createTopologyTemplate("builder-reviewer", { maxRounds: 3 }),
		executeNode: async ({ node, round }) => node.id === "reviewer" ? { output: ++brReviews < 3 ? "needs work" : "approved", verdict: brReviews < 3 ? "changes_requested" : "approved" } : { output: `build round ${round}` },
	}).run();
	assert.deepEqual([brState.status, brReviews, brState.rounds], ["completed", 3, 3]);

	const transitions: Array<[string, string]> = [];
	const kbState = await new WorkflowDagRunner({
		definition: createTopologyTemplate("org-kanban-dispatch", { cards: [{ id: "K-1", title: "Alpha", status: "TODO" }, { id: "K-2", title: "Beta", status: "TODO" }], maxConcurrency: 2 }),
		onCardStatusChange: (id, s) => { transitions.push([id, s]); },
		executeNode: async ({ node }) => { if (node.id === "card-K-2") throw new Error("blocked"); return { output: `finished ${node.id}` }; },
	}).run();
	assert.deepEqual([kbState.status, kbState.nodes["kanban-summary"].status], ["completed", "completed"]);
	for (const pair of [["K-1", "IN-PROGRESS"], ["K-1", "DONE"], ["K-2", "IN-PROGRESS"], ["K-2", "WAIT"]]) {
		assert.ok(transitions.some(([id, s]) => id === pair[0] && s === pair[1]));
	}

	const pauseOrder: string[] = [];
	let pauseRunner!: WorkflowDagRunner;
	pauseRunner = new WorkflowDagRunner({
		definition: createTopologyTemplate("pipeline", { stages: ["a", "b"] }),
		executeNode: async ({ node }) => {
			pauseOrder.push(node.id);
			if (node.id === "a") { pauseRunner.pause(); queueMicrotask(() => pauseRunner.resume()); }
			return { output: `done:${node.id}` };
		},
	});
	assert.equal((await pauseRunner.run()).status, "completed");
	assert.deepEqual(pauseOrder, ["a", "b"]);

	const dagAc = new AbortController();
	const cancelState = await new WorkflowDagRunner({
		definition: createTopologyTemplate("pipeline", { stages: ["a", "b", "c"] }),
		executeNode: async ({ node, signal }) => { if (node.id === "a") dagAc.abort(); if (signal.aborted) throw new Error("aborted"); return { output: "ok" }; },
	}).run({ signal: dagAc.signal });
	assert.deepEqual([cancelState.status, cancelState.nodes.b.status, cancelState.nodes.c.status], ["cancelled", "cancelled", "cancelled"]);

	let attempts = 0;
	const retryState = await new WorkflowDagRunner({
		definition: { id: "retry-test", name: "Retry", topology: "pipeline", nodes: [{ id: "flaky", name: "Flaky", dependsOn: [], maxRetries: 2 }, { id: "after", name: "After", dependsOn: ["flaky"] }] },
		executeNode: async ({ node }) => { if (node.id === "flaky" && ++attempts < 3) throw new Error("transient"); return { output: `ok:${node.id}` }; },
	}).run();
	assert.deepEqual([retryState.status, attempts, retryState.nodes.flaky.retries, retryState.nodes.after.status], ["completed", 3, 2, "completed"]);

	withTempDir("lazypi-wf-", (dir) => {
		const fp = join(dir, "workflows.json");
		assert.deepEqual(loadWorkflowDefinitions(fp), []);
		assert.equal(saveWorkflowDefinitions([createTopologyTemplate("software-factory"), createTopologyTemplate("hub-and-spoke", { workerCount: 2 })], fp), true);
		const loaded = loadWorkflowDefinitions(fp);
		assert.deepEqual([loaded.length, loaded[0].topology, loaded[1].nodes.length], [2, "software-factory", 4]);
		writeFileSync(fp, "{bad json", "utf8");
		assert.deepEqual(loadWorkflowDefinitions(fp), []);
		const validDef = createTopologyTemplate("pipeline");
		saveWorkflowDefinitions([validDef, { ...validDef, id: "bad-topo", topology: "not-a-topology" } as WorkflowDefinition, invalidCases[0][0]], fp);
		assert.deepEqual(loadWorkflowDefinitions(fp).map((d) => d.id), [validDef.id]);
	});
});

test("WorkflowsModalController covers tabs, sanitization, narrow bounds, composers, editors, graph, and preset creation", () => {
	let startedTpl = "";
	let retriedId = "";
	let cancelledLoop = "";
	let closed = false;
	const m1 = new WorkflowsModalController({
		runs: [sampleRun()], loops: [sampleLoop],
		callbacks: { onStartTemplate: (t) => { startedTpl = t.id; }, onRetryRun: (r) => { retriedId = r.runId; }, onCancelLoop: (l) => { cancelledLoop = l.config.id; }, onClose: () => { closed = true; } },
	});
	const lines = m1.render(90, 22);
	assertViewportBounds(lines, 90, 22, "wf modal");
	assertNoForcedRgb(lines, "wf modal");
	assert.deepEqual([m1.handleKey("j"), m1.handleKey("r"), retriedId], [true, true, "run-1"]);
	m1.handleKey("Tab");
	assert.equal(m1.getActiveTab(), "templates");
	assert.equal(m1.render(90, 22).length, 22);
	m1.handleKey("Enter");
	assert.deepEqual([m1.getViewMode(), startedTpl], ["edit-workflow", ""]);
	m1.handleKey("Escape");
	assert.equal(m1.getViewMode(), "tabs");
	m1.handleKey("r");
	assert.equal(startedTpl, "tpl-software-factory");
	m1.handleKey("l");
	assert.equal(m1.getActiveTab(), "loops");
	assert.equal(m1.render(90, 22).length, 22);
	m1.handleKey("x");
	assert.equal(cancelledLoop, "loop-1");
	assert.equal(m1.handleClick(2, 1), true);
	assert.equal(m1.getActiveTab(), "runs");
	m1.handleKey("Escape");
	assert.equal(closed, true);

	let closed2 = false;
	const dirty = sampleRun({ runId: "r1", name: "Run\x1b[48;2;255;0;0m\x1b[2JOne", status: "running", nodes: { n1: { id: "n1", name: "Node\x1b[48;5;196mOne", dependsOn: [], status: "completed", costUsd: 0.01, retries: 0, output: "Output\x1b[48;2;1;2;3m\x1b]0;title\x07clean" }, n2: { id: "n2", name: "NodeTwo", dependsOn: ["n1"], status: "running", costUsd: 0, retries: 0 } }, nodeOrder: ["n1", "n2"] });
	const m2 = new WorkflowsModalController({ runs: [dirty, { ...dirty, runId: "r2", name: "RunTwo" }], callbacks: { onClose: () => { closed2 = true; } } });
	assert.ok(m2.handleKey("z") && m2.handleKey("?"));
	assert.equal(m2.getSelectedRun()?.runId, "r1");
	m2.handleKey("]");
	assert.equal(m2.getSelectedRun()?.runId, "r2");
	m2.handleKey("[");
	assert.equal(m2.getSelectedRun()?.runId, "r1");
	typeKeys(m2, ["\x1b[B", "\r"]);
	assert.ok(m2.isInspectingNode() && m2.render(60, 14).some((l) => l.includes("Inspecting Node:")));
	m2.handleKey("\x1b");
	assert.deepEqual([m2.isInspectingNode(), closed2], [false, false]);
	m2.handleKey("\x1b[D");
	assert.equal(m2.getActiveTab(), "loops");
	m2.setActiveTab("runs");
	for (const l of m2.render(60, 14, { xOffset: 5, yOffset: 3 })) {
		assert.equal(/\x1b\[48;(2|5);|\x1b\[2J|\x1b\]/.test(l), false);
	}
	assertViewportBounds(m2.render(16, 6), 16, 6, "wf narrow");
	m2.handleKey("\x1b");
	assert.equal(closed2, true);

	let launchedGoal: { id: string; goal?: string } | undefined;
	let launchedLoop: { goal: string; verifyCommand?: string; maxIterations?: number } | undefined;
	const m3 = new WorkflowsModalController({ initialTab: "templates", callbacks: { onStartTemplate: (tpl, goal) => { launchedGoal = { id: tpl.id, goal }; }, onStartLoop: (inp) => { launchedLoop = inp; } } });
	m3.render(80, 20, { xOffset: 4, yOffset: 2 });
	assert.ok(m3.handleClick(10, 8) && m3.getSelectedTemplate()?.topology === "hub-and-spoke" && !launchedGoal);
	assert.ok(m3.handleClick(10, 8) && m3.getViewMode() === "edit-workflow" && !launchedGoal);
	m3.handleKey("\x12");
	typeKeys(m3, "Edited goal");
	m3.handleKey("Enter");
	assert.deepEqual(launchedGoal, { id: "tpl-hub-and-spoke", goal: "Edited goal" });
	m3.handleKey("g");
	typeKeys(m3, "Refactor auth");
	assert.ok(m3.render(80, 20).some((l) => l.includes("Refactor auth")));
	m3.handleKey("Enter");
	assert.deepEqual([m3.getInputMode(), launchedGoal], ["none", { id: "tpl-hub-and-spoke", goal: "Refactor auth" }]);
	m3.setActiveTab("loops");
	m3.handleKey("Enter");
	typeKeys(m3, "Fix tests | npm test");
	m3.handleKey("Enter");
	assert.deepEqual(launchedLoop, { goal: "Fix tests", verifyCommand: "npm test", maxIterations: 5 });

	const receivedArgs: string[] = [];
	const hub = new TaskboardHub({ onWorkflowsCommand: (a) => receivedArgs.push(a) });
	hub.openWorkflows();
	assert.ok(hub.isAnyModalOpen() && hub.getStatusBarExtras(80).includes("Workflows") && hub.workflowsModal.getActiveTab() === "templates");
	hub.openWorkflows("loops");
	assert.equal(hub.workflowsModal.getActiveTab(), "loops");
	hub.openWorkflows("start pipeline Ship release");
	assert.deepEqual(receivedArgs, ["start pipeline Ship release"]);
	hub.openWorkflows("new");
	assert.equal(hub.workflowsModal.getViewMode(), "edit-workflow");
	hub.openWorkflows("inspect software-factory");
	assert.equal(hub.workflowsModal.getViewMode(), "inspect-template");
	hub.openWorkflows("edit software-factory");
	assert.equal(hub.workflowsModal.getViewMode(), "edit-workflow");

	const presets: SubagentPreset[] = [
		{ name: "coder", model: "antigravity/gemini-4-neon", thinking: "medium", skills: ["ts"], tools: ["read", "edit", "bash"], mcpServers: [], scope: "global" },
		{ name: "auditor", model: "antigravity/claude-opus-5-5", thinking: "high", skills: [], tools: ["read"], mcpServers: [], scope: "project" },
	];
	let savedDef: WorkflowDefinition | undefined;
	const ed = new WorkflowsModalController({ initialTab: "templates", presets, callbacks: { onSaveTemplate: (d) => { savedDef = d; return { ok: true }; } } });
	ed.handleKey("i");
	const insp = ed.render(90, 22);
	assert.ok(ed.getViewMode() === "inspect-template" && insp.some((l) => l.includes("Valid DAG")));
	assertViewportBounds(insp, 90, 22);
	assertNoForcedRgb(insp);
	ed.handleKey("Escape");
	ed.handleKey("n");
	typeKeys(ed, "Ship Custom DAG");
	assert.deepEqual([ed.getDraft()?.name, ed.getDraft()?.id, ed.getDraft()?.topology], ["Ship Custom DAG", "ship-custom-dag", "custom"]);
	const edLines = ed.render(90, 22);
	assertViewportBounds(edLines, 90, 22);
	assertNoForcedRgb(edLines);
	assert.equal(edLines.some((l) => l.includes("Topology") || l.includes("Summary")), false);
	typeKeys(ed, ["Tab", "Tab", "Tab", "j", "p"]);
	typeKeys(ed, "aud");
	assert.ok(ed.render(90, 22).some((l) => l.includes("@auditor")));
	typeKeys(ed, ["ArrowDown", "Enter"]);
	assert.equal(ed.getDraft()?.nodes[1]?.preset, "auditor");
	ed.handleKey("b");
	assert.deepEqual([ed.getDraft()?.nodes.length, ed.getDraft()?.nodes[2]?.dependsOn], [3, ["build"]]);
	ed.handleKey("m");
	assert.deepEqual([ed.getDraft()?.nodes.length, ed.getDraft()?.nodes[3]?.dependsOn.length], [4, 2]);
	typeKeys(ed, ["a", "ArrowUp", " ", "ArrowDown", "ArrowDown", "ArrowDown", "\x15"]);
	typeKeys(ed, "npm run check");
	typeKeys(ed, ["ArrowDown", "Enter"]);
	assert.ok(ed.getViewMode() === "pick-deps" && ed.render(90, 22).some((l) => l.includes("[✓]")));
	typeKeys(ed, ["Enter", "\x13"]);
	assert.ok(ed.getViewMode() === "tabs" && savedDef?.id === "ship-custom-dag" && savedDef?.nodes.length === 5 && savedDef.nodes[0]?.preset === "coder" && savedDef.nodes[1]?.preset === "auditor" && savedDef.nodes[4]?.metadata?.command === "npm run check");

	const hubTpl = createTopologyTemplate("hub-and-spoke", { workers: 3 });
	for (const i of [1, 2, 3]) hubTpl.nodes[i]!.preset = "fast";
	hubTpl.nodes[4]!.preset = "lead";
	assert.deepEqual([computeGraphLayers(hubTpl.nodes).length, computeGraphLayers(hubTpl.nodes)[1]!.length], [3, 3]);
	for (const [from, dir, expected] of [
		["coordinator", "down", "worker-2"], ["worker-2", "left", "worker-1"], ["worker-2", "right", "worker-3"],
		["worker-1", "down", "synthesis"], ["coordinator", "up", undefined],
	] as const) assert.equal(navigateGraphSpatially(hubTpl.nodes, from, dir), expected);
	const graph = renderWorkflowGraph(hubTpl.nodes, { width: 80, height: 18, selectedNodeId: "worker-2", xOffset: 4, yOffset: 2 });
	assert.deepEqual([graph.boxes.length, graph.hitBoxes.length], [5, 5]);
	const gPlain = graph.lines.map(stripAnsi);
	assert.ok(gPlain.some((l) => l.includes("┏") && l.includes("worker-2")) && gPlain.some((l) => l.includes("@fast")) && gPlain.some((l) => l.includes("▼")));
	assertViewportBounds(graph.lines, 80, 18);
	assertNoForcedRgb(graph.lines);
	const sfGraph = renderWorkflowGraph(createTopologyTemplate("software-factory").nodes, { width: 72, height: 24, selectedNodeId: "verify" }).lines.map(stripAnsi);
	assert.ok(sfGraph.some((l) => l.includes("↺2x")) && !sfGraph.some((l) => l.includes("undefined")));
	assertViewportBounds(renderWorkflowGraph(createTopologyTemplate("software-factory").nodes, { width: 16, height: 4, selectedNodeId: "spec" }).lines, 16, 4);
	const gm = new WorkflowsModalController({ initialTab: "templates" });
	gm.openEditWorkflow("hub-and-spoke");
	gm.render(96, 28, { xOffset: 2, yOffset: 1 });
	typeKeys(gm, ["Tab", "Tab", "Tab", "j"]);
	assert.equal(gm.getSelectedDraftNodeId(), "worker-2");
	gm.handleKey("h");
	assert.equal(gm.getSelectedDraftNodeId(), "worker-1");
	typeKeys(gm, ["l", "l"]);
	assert.equal(gm.getSelectedDraftNodeId(), "worker-3");

	withTempDir("lazypi-wf-create-preset-", (tmp) => {
		const store = new SubagentPresetStore({ agentDir: tmp, cwd: tmp });
		const pModal = new PresetsModalController({
			store,
			getAvailableModels: () => [{ provider: "antigravity", id: "gemini-4-neon", fullId: "antigravity/gemini-4-neon", name: "Gemini 4 Neon", reasoning: true, supportedThinkingLevels: ["low", "medium", "high"] }],
			getAvailableSkills: () => [], getAvailableTools: () => [{ name: "read", description: "Read files" }], getAvailableMcpServers: () => [],
		});
		const wfModal = new WorkflowsModalController({
			initialTab: "templates", getPresets: () => store.getAll(),
			callbacks: { onCreatePreset: (prefill, onCreated) => { pModal.openForCreate(prefill, { onSaved: (p) => onCreated?.(p.name) }); } },
		});
		wfModal.openNewWorkflowEditor();
		typeKeys(wfModal, ["Tab", "Tab", "Tab", "p"]);
		typeKeys(wfModal, "security");
		assert.ok(wfModal.render(90, 22).some((l) => l.includes('Create new preset "@security"')));
		typeKeys(wfModal, ["ArrowDown", "Enter"]);
		assert.deepEqual([pModal.isOpen(), pModal.getDraft().name], [true, "security"]);
		pModal.handleInput("\x13");
		assert.ok(!pModal.isOpen() && wfModal.getViewMode() === "edit-workflow" && wfModal.getDraft()?.nodes[0]?.preset === "security" && store.getByName("security"));
		typeKeys(wfModal, ["p", "\x0e"]);
		assert.equal(pModal.isOpen(), true);
		pModal.handleInput("\x1b");
		assert.ok(!pModal.isOpen() && wfModal.getViewMode() === "pick-preset");
	});
});

test("WorkflowRuntimeManager executes templates, loops, presets, role-less loopback, Herdr panes, and Org Kanban dispatch", async () => {
	assert.equal(parseVerdictFromOutput("Looks great! VERDICT: APPROVED", "reviewer"), "approved");
	assert.equal(parseVerdictFromOutput("VERDICT: CHANGES_REQUESTED fix edge case", "reviewer"), "changes_requested");
	assert.equal(parseVerdictFromOutput("VERDICT: FAILED", "verifier"), "failed");

	let updateCount = 0;
	const prompts: string[] = [];
	const mgr = new WorkflowRuntimeManager({
		getCwd: () => process.cwd(), definitionsPath: join(tmpdir(), `nonexistent-wf-${Date.now()}.json`),
		runAgentPrompt: async ({ prompt }) => { prompts.push(prompt); return { output: prompt.includes("VERDICT: APPROVED") ? "All checks solid. VERDICT: APPROVED" : "Stage done. VERDICT: PASSED", costUsd: 0.01 }; },
		runShellCommand: async ({ command }) => command === "git status --porcelain" ? { stdout: " M extensions/lazypi/workflows.ts\n", stderr: "", exitCode: 0 } : { stdout: "all tests passed", stderr: "", exitCode: 0 },
		onUpdate: () => { updateCount += 1; },
	});
	assert.equal(mgr.getTemplates().length, 6);
	const tpl = mgr.findTemplateByQuery("builder-reviewer")!;
	assert.ok(mgr.startTemplate(tpl, "Add input validation").runId);
	await waitFor(() => mgr.getRuns()[0]?.status === "completed");
	assert.ok(prompts.some((p) => p.includes("Add input validation")) && updateCount >= 2);
	mgr.startLoop({ goal: "Make tests green", verifyCommand: "echo ok", maxIterations: 3 });
	await waitFor(() => mgr.getLoops()[0]?.status === "completed");
	assert.equal(mgr.getLoops()[0]!.currentIteration, 1);
	mgr.dispose();

	await withTempDir("lazypi-wf-preset-", async (tmp) => {
		const skillFile = join(tmp, "SKILL.md");
		writeFileSync(skillFile, "# Security Skill\nCheck auth boundaries.\n", "utf8");
		const builderPreset: SubagentPreset = { name: "fast-builder", model: "antigravity/gemini-4-neon", thinking: "low", skills: ["sec-skill"], tools: ["read", "edit", "write", "bash"], mcpServers: [], systemPrompt: "Be concise and surgical.", scope: "global" };
		const reviewerPreset: SubagentPreset = { name: "strict-reviewer", model: "antigravity/claude-opus-5-5", thinking: "high", skills: [], tools: ["read", "bash"], mcpServers: ["doop"], systemPrompt: "Find real bugs.", scope: "project" };
		const args = buildPiArgsForPreset({ prompt: "Do work", preset: builderPreset, skills: [{ name: "sec-skill", description: "Security", filePath: skillFile, enabled: true, source: "user" } as any] });
		assert.deepEqual([args[args.indexOf("--model") + 1], args[args.indexOf("--thinking") + 1], args[args.indexOf("--tools") + 1], args.includes("--no-mcp"), args[args.indexOf("--append-system-prompt") + 1], args[args.indexOf("--skill") + 1]], ["antigravity/gemini-4-neon", "low", "read,edit,write,bash", true, "Be concise and surgical.", skillFile]);
		const revArgs = buildPiArgsForPreset({ prompt: "Review", preset: reviewerPreset });
		assert.deepEqual([revArgs[revArgs.indexOf("--tools") + 1], revArgs.includes("--no-mcp")], ["read,bash,mcp__doop__*", false]);

		const seenPresets: Array<string | undefined> = [];
		const pMgr = new WorkflowRuntimeManager({
			getCwd: () => tmp, definitionsPath: join(tmp, "lazypi-workflows.json"),
			getPresets: () => [builderPreset, reviewerPreset],
			getAvailableSkills: () => [{ name: "sec-skill", description: "Security", filePath: skillFile, enabled: true, source: "user" } as any],
			runAgentPrompt: async ({ preset, prompt }) => { seenPresets.push(preset?.name); return { output: prompt.includes("VERDICT: APPROVED") ? "Clean diff. VERDICT: APPROVED" : "Implemented. VERDICT: PASSED" }; },
			runShellCommand: async () => ({ stdout: "", stderr: "", exitCode: 0 }),
		});
		const customDef: WorkflowDefinition = {
			id: "preset-flow", name: "Preset Powered Flow", topology: "builder-reviewer", maxConcurrency: 2,
			nodes: [{ id: "build", name: "Build", role: "builder", preset: "fast-builder", dependsOn: [] }, { id: "review", name: "Review", role: "reviewer", preset: "strict-reviewer", dependsOn: ["build"], retryTargetNodeId: "build", maxLoopRounds: 2 }],
		};
		assert.equal(pMgr.saveTemplate(customDef).ok, true);
		assert.deepEqual([pMgr.getTemplateSource("preset-flow"), pMgr.getTemplateSource("tpl-software-factory")], ["custom", "builtin"]);
		pMgr.startTemplate(pMgr.findTemplateByQuery("preset-flow")!, "Build feature X");
		await waitFor(() => pMgr.getRuns()[0]?.status === "completed");
		assert.deepEqual([pMgr.getRuns()[0]!.nodes.build?.preset, pMgr.getRuns()[0]!.nodes.review?.preset, seenPresets], ["fast-builder", "strict-reviewer", ["fast-builder", "strict-reviewer"]]);
		pMgr.startLoop({ goal: "Fix lint", preset: "fast-builder", verifyCommand: "true", maxIterations: 2 });
		await waitFor(() => pMgr.getLoops()[0]?.status === "completed");
		assert.equal(pMgr.getLoops()[0]!.config.preset, "fast-builder");
		assert.equal(pMgr.deleteTemplate("preset-flow").removed, true);
		assert.equal(pMgr.findTemplateByQuery("preset-flow"), undefined);
		pMgr.dispose();
	});

	const roleModal = new WorkflowsModalController({ initialTab: "templates" });
	roleModal.openNewWorkflowEditor();
	typeKeys(roleModal, ["Tab", "Tab", "Tab", "Enter"]);
	assert.equal(roleModal.getNodeField(), "name");
	typeKeys(roleModal, ["ArrowDown", "ArrowDown"]);
	assert.equal(roleModal.getNodeField(), "preset");
	roleModal.handleKey("ArrowDown");
	assert.equal(roleModal.getNodeField(), "prompt");
	let gateCalls = 0;
	let sawVerdictPrompt = false;
	let sawFeedbackOnBuild = false;
	const rlMgr = new WorkflowRuntimeManager({
		getCwd: () => process.cwd(), definitionsPath: join(tmpdir(), `nonexistent-roleless-${Date.now()}.json`),
		runAgentPrompt: async ({ prompt }) => {
			if (prompt.includes("id: gate")) {
				gateCalls++;
				if (prompt.includes("VERDICT: APPROVED")) sawVerdictPrompt = true;
				return { output: gateCalls === 1 ? "Missing null check. VERDICT: CHANGES_REQUESTED" : "All fixed. VERDICT: APPROVED" };
			}
			if (prompt.includes("Missing null check")) sawFeedbackOnBuild = true;
			return { output: "Implemented" };
		},
	});
	rlMgr.startTemplate({ id: "roleless-loop", name: "Roleless", topology: "custom", nodes: [{ id: "build", name: "Build", preset: "coder", dependsOn: [] }, { id: "gate", name: "Gate", preset: "auditor", dependsOn: ["build"], retryTargetNodeId: "build", maxLoopRounds: 2 }] }, "Ship feature");
	await waitFor(() => rlMgr.getRuns()[0]?.status === "completed");
	assert.deepEqual([gateCalls, sawVerdictPrompt, sawFeedbackOnBuild], [2, true, true]);
	rlMgr.dispose();

	const sentCalls: Array<{ method: string; params: Record<string, unknown> }> = [];
	const bridge = new HerdrBridge({
		env: { HERDR_SOCKET: "/tmp/fake-herdr.sock", HERDR_PANE_ID: "p-main" },
		requestFn: async (method, params) => {
			sentCalls.push({ method, params });
			return method === "tab.create" ? { ok: true, result: { tab: { tab_id: "tab-wf-1", workspace_id: "ws-1" }, root_pane: { pane_id: "pane-wf-1" } } } : { ok: true, result: {} };
		},
	});
	const tabSpawn = await bridge.spawnCommandInNewTab({ workspaceId: "ws-1", cwd: process.cwd(), label: "wf: check", command: "echo hello" });
	assert.deepEqual([tabSpawn.ok, tabSpawn.paneId, tabSpawn.tabId, sentCalls[0]?.method, sentCalls[1]?.method], [true, "pane-wf-1", "tab-wf-1", "tab.create", "pane.send_text"]);
	const spawnedPanes: string[] = [];
	const closedPanes: string[] = [];
	const hMgr = new WorkflowRuntimeManager({
		getCwd: () => process.cwd(), definitionsPath: join(tmpdir(), `nonexistent-herdr-${Date.now()}.json`),
		herdr: {
			isAvailable: () => true, getWorkspaceId: () => "ws-1",
			spawnCommandInNewTab: async ({ label, command, cwd }) => {
				const paneId = `pane-${spawnedPanes.length + 1}`;
				spawnedPanes.push(`${paneId}:${label}`);
				spawn("bash", ["-lc", command], { cwd, stdio: "ignore" }).unref();
				return { ok: true, workspaceId: "ws-1", tabId: "tab-1", paneId };
			},
			closePane: async (paneId) => { closedPanes.push(paneId); return true; },
		},
	});
	const run0 = hMgr.startTemplate({ id: "herdr-gate", name: "Herdr Gate", topology: "custom", nodes: [{ id: "check", name: "Echo Check", dependsOn: [], metadata: { command: "echo herdr-ok" } }] }, "Verify Herdr pane");
	await waitFor(() => hMgr.getRuns()[0]?.status === "completed");
	const comp = hMgr.getRuns()[0]!;
	assert.ok(comp.nodes.check?.output?.includes("herdr-ok") && comp.nodes.check?.metadata?.herdrPaneId === "pane-1" && spawnedPanes[0] === "pane-1:wf: check");
	const wfNodes = buildWorkflowThreadNodes(hMgr.getRuns(), hMgr.getLoops(), { cwd: process.cwd() });
	assert.deepEqual([wfNodes.length, wfNodes[0]?.kind, wfNodes[1]?.kind, wfNodes[1]?.paneId], [2, "main", "subagent", "pane-1"]);
	assert.deepEqual(parseWorkflowThreadSessionPath(wfNodes[0]!.sessionPath), { kind: "run", runId: run0.runId });
	assert.deepEqual(parseWorkflowThreadSessionPath(wfNodes[1]!.sessionPath), { kind: "node", runId: run0.runId, nodeId: "check" });
	assert.ok(getVisibleThreadNodes(wfNodes, "global", undefined, process.cwd()).some((n) => n.sessionPath === wfNodes[0]!.sessionPath));
	assert.ok(getVisibleThreadNodes(wfNodes, "project", undefined, process.cwd()).some((n) => n.sessionPath === wfNodes[1]!.sessionPath));
	let focusedPane: { paneId: string; wsId?: string; tabId?: string } | undefined;
	const fModal = new WorkflowsModalController({ runs: hMgr.getRuns(), callbacks: { onFocusNodePane: (paneId, wsId, tabId) => { focusedPane = { paneId, wsId, tabId }; } } });
	assert.equal(fModal.focusRun(run0.runId, "check", false), true);
	fModal.handleKey("f");
	assert.deepEqual(focusedPane, { paneId: "pane-1", wsId: "ws-1", tabId: "tab-1" });
	assert.deepEqual([hMgr.dismissRun(run0.runId), hMgr.getRuns().length, closedPanes], [true, 0, ["pane-1"]]);
	hMgr.dispose();

	await withTempDir("lazypi-kanban-dispatch-", async (tmp) => {
		const orgFile = join(tmp, "tasks.org");
		writeFileSync(orgFile, ["#+TODO: TODO NEXT IN-PROGRESS WAIT | DONE", "* TODO Implement API", ":PROPERTIES:", ":ID: K-API", ":END:", "* NEXT Write integration tests", ":PROPERTIES:", ":ID: K-TESTS", ":END:", "* IN-PROGRESS Fix flaky worker", ":PROPERTIES:", ":ID: K-FLAKY", ":END:", "* WAIT Blocked on upstream", ":PROPERTIES:", ":ID: K-WAIT", ":END:", "* DONE Already shipped", ":PROPERTIES:", ":ID: K-DONE", ":END:", ""].join("\n"), "utf8");
		let inFlight = 0;
		let peakInFlight = 0;
		const promptsSent: string[] = [];
		const kbMgr = new WorkflowRuntimeManager({
			getCwd: () => tmp, getOrgAgendaFiles: () => [orgFile],
			runAgentPrompt: async ({ prompt }) => {
				promptsSent.push(prompt); inFlight++; peakInFlight = Math.max(peakInFlight, inFlight);
				await new Promise((r) => setTimeout(r, 15)); inFlight--;
				if (prompt.includes("K-FLAKY")) throw new Error("worker failed on K-FLAKY");
				return { output: "completed: " + prompt.split("\n")[0], costUsd: 0.01 };
			},
		});
		kbMgr.startTemplate(kbMgr.findTemplateByQuery("org-kanban-dispatch")!, "Ship sprint cards");
		await waitFor(() => kbMgr.getRuns()[0]?.status === "completed");
		const kbRun = kbMgr.getRuns()[0]!;
		assert.deepEqual(Object.keys(kbRun.nodes).sort(), ["card-K-API", "card-K-FLAKY", "card-K-TESTS", "kanban-summary"]);
		assert.deepEqual([kbRun.nodes["card-K-API"]?.status, kbRun.nodes["card-K-TESTS"]?.status, kbRun.nodes["card-K-FLAKY"]?.status, kbRun.nodes["kanban-summary"]?.status], ["completed", "completed", "failed", "completed"]);
		assert.ok(peakInFlight >= 2);
		const sumPrompt = promptsSent.find((p) => p.includes("kanban-summary"))!;
		assert.ok(sumPrompt.includes("card-K-API") && sumPrompt.includes("card-K-TESTS"));
		const updated = readFileSync(orgFile, "utf8");
		for (const re of [/^\* DONE Implement API$/m, /^\* DONE Write integration tests$/m, /^\* WAIT Fix flaky worker$/m, /^\* WAIT Blocked on upstream$/m, /^\* DONE Already shipped$/m]) assert.match(updated, re);
		kbMgr.dispose();

		const waitFile = join(tmp, "wait-only.org");
		const waitBody = "* WAIT test\n* DONE finished\n";
		writeFileSync(waitFile, waitBody, "utf8");
		const fbMgr = new WorkflowRuntimeManager({ getCwd: () => tmp, getOrgAgendaFiles: () => [waitFile], runAgentPrompt: async () => ({ output: "ok" }) });
		fbMgr.startTemplate(fbMgr.findTemplateByQuery("org-kanban-dispatch")!, "Fallback");
		await waitFor(() => fbMgr.getRuns()[0]?.status === "completed");
		assert.deepEqual(Object.keys(fbMgr.getRuns()[0]!.nodes).sort(), ["card-CARD-1", "card-CARD-2", "kanban-summary"]);
		assert.equal(readFileSync(waitFile, "utf8"), waitBody);
		fbMgr.dispose();

		const manyFile = join(tmp, "many.org");
		writeFileSync(manyFile, ["#+TODO: TODO IN-PROGRESS WAIT | DONE", ...Array.from({ length: 8 }, (_, i) => `* TODO Task ${i + 1}\n:PROPERTIES:\n:ID: C-${i + 1}\n:END:`)].join("\n") + "\n", "utf8");
		const capMgr = new WorkflowRuntimeManager({ getCwd: () => tmp, getOrgAgendaFiles: () => [manyFile], runAgentPrompt: async () => ({ output: "done" }) });
		capMgr.startTemplate(capMgr.findTemplateByQuery("org-kanban-dispatch")!, "Cap");
		await waitFor(() => capMgr.getRuns()[0]?.status === "completed");
		assert.deepEqual([Object.keys(capMgr.getRuns()[0]!.nodes).length, Boolean(capMgr.getRuns()[0]!.nodes["card-C-6"]), capMgr.getRuns()[0]!.nodes["card-C-7"], capMgr.getRuns()[0]!.nodes["card-C-8"]], [7, true, undefined, undefined]);
		const updatedMany = readFileSync(manyFile, "utf8");
		for (const re of [/^\* DONE Task 6$/m, /^\* TODO Task 7$/m, /^\* TODO Task 8$/m]) assert.match(updatedMany, re);
		capMgr.dispose();
	});
});
