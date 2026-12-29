import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { visibleWidth } from "@earendil-works/pi-tui";
import {
	buildFreshContextHandoff,
	createTopologyTemplate,
	IterationLoopRunner,
	loadWorkflowDefinitions,
	saveWorkflowDefinitions,
	validateWorkflowDag,
	WorkflowDagRunner,
	type IterationLoopState,
	type WorkflowDefinition,
	type WorkflowRunState,
} from "../extensions/lazypi/workflows.ts";
import { computeGraphLayers, navigateGraphSpatially, renderWorkflowGraph } from "../extensions/lazypi/workflow-graph.ts";
import { WorkflowsModalController } from "../extensions/lazypi/workflows-view.ts";
import { spawn } from "node:child_process";
import { HerdrBridge } from "../extensions/lazypi/herdr-bridge.ts";
import { PresetsModalController } from "../extensions/lazypi/presets-modal.ts";
import { SubagentPresetStore } from "../extensions/lazypi/presets-store.ts";
import { getVisibleThreadNodes } from "../extensions/lazypi/threads.ts";
import {
	buildPiArgsForPreset,
	buildWorkflowThreadNodes,
	parseVerdictFromOutput,
	parseWorkflowThreadSessionPath,
	WorkflowRuntimeManager,
} from "../extensions/lazypi/workflows-runtime.ts";
import type { SubagentPreset } from "../extensions/lazypi/types.ts";
import { TaskboardHub } from "../extensions/lazypi/taskboard-hub.ts";

// ============================================================================
// 1. Ralph-Style Iteration Loop Tests
// ============================================================================

test("IterationLoopRunner completes when verification passes and emits live updates", async () => {
	const updates: IterationLoopState[] = [];
	const seenHandoffs: string[] = [];

	const runner = new IterationLoopRunner({
		config: {
			id: "loop-pass",
			name: "Fix tests",
			goal: "Make all unit tests pass",
			maxIterations: 5,
			freshContextHandoff: true,
		},
		runIteration: async ({ iteration, handoffDigest }) => {
			seenHandoffs.push(handoffDigest);
			return {
				output: `attempt-${iteration} output`,
				costUsd: 0.02,
				summary: `Tried fix ${iteration}`,
				modifiedFiles: [`src/file${iteration}.ts`],
			};
		},
		verify: async ({ iteration }) => ({
			passed: iteration === 2,
			summary: iteration === 2 ? "All green" : "1 test failed",
			exitCode: iteration === 2 ? 0 : 1,
		}),
		onUpdate: (s) => updates.push(s),
	});

	const finalState = await runner.run();
	assert.equal(finalState.status, "completed");
	assert.equal(finalState.currentIteration, 2);
	assert.equal(finalState.records.length, 2);
	assert.ok(Math.abs(finalState.totalCostUsd - 0.04) < 1e-9);
	assert.equal(seenHandoffs[0], "");
	assert.ok(seenHandoffs[1].includes("Handoff after iteration 1"));
	assert.ok(seenHandoffs[1].includes("1 test failed"));
	assert.ok(seenHandoffs[1].includes("src/file1.ts"));
	assert.ok(updates.length >= 3);
});

test("IterationLoopRunner enforces maxIterations stop condition", async () => {
	const runner = new IterationLoopRunner({
		config: {
			id: "loop-max",
			name: "Never passes",
			goal: "Unreachable",
			maxIterations: 3,
			freshContextHandoff: false,
		},
		runIteration: async ({ iteration, handoffDigest }) => {
			assert.equal(handoffDigest, "");
			return { output: `iter ${iteration}`, costUsd: 0.01 };
		},
		verify: async () => ({ passed: false, summary: "still failing", exitCode: 1 }),
	});

	const state = await runner.run();
	assert.equal(state.status, "max_iterations");
	assert.equal(state.currentIteration, 3);
	assert.equal(state.records.length, 3);
});

test("IterationLoopRunner enforces budgetCapUsd stop condition", async () => {
	const runner = new IterationLoopRunner({
		config: {
			id: "loop-budget",
			name: "Budget capped",
			goal: "Stay cheap",
			maxIterations: 10,
			budgetCapUsd: 0.05,
			freshContextHandoff: true,
		},
		runIteration: async ({ iteration }) => ({
			output: `iter ${iteration}`,
			costUsd: 0.03,
		}),
		verify: async () => ({ passed: false, summary: "nope" }),
	});

	const state = await runner.run();
	assert.equal(state.status, "budget_cap");
	assert.equal(state.currentIteration, 2);
	assert.ok(state.totalCostUsd >= 0.05);
});

test("IterationLoopRunner enforces stopOnConsecutiveFailures and maxDurationMs", async () => {
	const runnerFail = new IterationLoopRunner({
		config: {
			id: "loop-consec",
			name: "Consecutive fail",
			goal: "Stop quickly",
			maxIterations: 10,
			stopOnConsecutiveFailures: 2,
			freshContextHandoff: true,
			maxHandoffChars: 120,
		},
		runIteration: async ({ iteration }) => ({
			output: "x".repeat(400),
			summary: `Attempt ${iteration}`,
		}),
		verify: async () => ({ passed: false, summary: "boom" }),
	});

	const failState = await runnerFail.run();
	assert.equal(failState.status, "consecutive_failures");
	assert.equal(failState.currentIteration, 2);
	assert.ok(failState.handoffDigest.length <= 120);

	let fakeNow = 1000;
	const runnerTimeout = new IterationLoopRunner({
		config: {
			id: "loop-timeout",
			name: "Timed out",
			goal: "Fast",
			maxIterations: 5,
			maxDurationMs: 500,
			freshContextHandoff: false,
		},
		now: () => fakeNow,
		runIteration: async () => {
			fakeNow += 600;
			return { output: "slow" };
		},
		verify: async () => ({ passed: false, summary: "slow fail" }),
	});

	const timeoutState = await runnerTimeout.run();
	assert.equal(timeoutState.status, "timeout");
	assert.equal(timeoutState.currentIteration, 1);
});

test("IterationLoopRunner respects AbortSignal cancellation", async () => {
	const ac = new AbortController();
	const runner = new IterationLoopRunner({
		config: {
			id: "loop-abort",
			name: "Abortable",
			goal: "Cancel mid-way",
			maxIterations: 5,
			freshContextHandoff: false,
		},
		runIteration: async ({ iteration }) => {
			if (iteration === 2) ac.abort();
			return { output: `iter ${iteration}` };
		},
		verify: async () => ({ passed: false, summary: "not yet" }),
	});

	const state = await runner.run({ signal: ac.signal });
	assert.equal(state.status, "cancelled");
	assert.equal(state.currentIteration, 2);
});

// ============================================================================
// 2. DAG Validation & WorkflowDagRunner Tests
// ============================================================================

test("validateWorkflowDag rejects cycles and missing dependencies cleanly", () => {
	const cyclic: WorkflowDefinition = {
		id: "cyc",
		name: "Cyclic",
		topology: "pipeline",
		nodes: [
			{ id: "a", name: "A", dependsOn: ["c"] },
			{ id: "b", name: "B", dependsOn: ["a"] },
			{ id: "c", name: "C", dependsOn: ["b"] },
		],
	};
	const cycRes = validateWorkflowDag(cyclic);
	assert.equal(cycRes.valid, false);
	assert.ok(cycRes.errors.some((e) => e.toLowerCase().includes("cyclic")));

	const missingDep: WorkflowDefinition = {
		id: "miss",
		name: "Missing Dep",
		topology: "pipeline",
		nodes: [
			{ id: "a", name: "A", dependsOn: ["nonexistent"] },
		],
	};
	const missRes = validateWorkflowDag(missingDep);
	assert.equal(missRes.valid, false);
	assert.ok(missRes.errors.some((e) => e.includes("nonexistent")));

	assert.throws(
		() => new WorkflowDagRunner({ definition: cyclic, executeNode: async () => ({ output: "" }) }),
		/Invalid workflow DAG/,
	);
});

test("WorkflowDagRunner executes fan-out-fan-in with maxConcurrency enforcement", async () => {
	const def = createTopologyTemplate("fan-out-fan-in", {
		targets: ["t1", "t2", "t3", "t4", "t5"],
		maxConcurrency: 2,
	});

	let active = 0;
	let peak = 0;
	let reducerUpstreamKeys: string[] = [];

	const runner = new WorkflowDagRunner({
		definition: def,
		executeNode: async ({ node, upstreamOutputs }) => {
			active += 1;
			peak = Math.max(peak, active);
			await new Promise((r) => setTimeout(r, 15));
			active -= 1;
			if (node.id === "reduce") {
				reducerUpstreamKeys = Object.keys(upstreamOutputs).sort();
				return { output: `reduced ${reducerUpstreamKeys.length}`, costUsd: 0.01 };
			}
			return { output: `mapped ${node.id}`, costUsd: 0.005 };
		},
	});

	const state = await runner.run();
	assert.equal(state.status, "completed");
	assert.equal(peak, 2);
	assert.deepEqual(reducerUpstreamKeys, ["map-1", "map-2", "map-3", "map-4", "map-5"]);
	assert.equal(state.nodes["reduce"].output, "reduced 5");
});

test("WorkflowDagRunner skips downstream nodes on hard failure", async () => {
	const def = createTopologyTemplate("pipeline", { stages: ["s1", "s2", "s3"] });
	const runner = new WorkflowDagRunner({
		definition: def,
		executeNode: async ({ node }) => {
			if (node.id === "s2") throw new Error("s2 exploded");
			return { output: `ok-${node.id}` };
		},
	});

	const state = await runner.run();
	assert.equal(state.status, "failed");
	assert.equal(state.nodes["s1"].status, "completed");
	assert.equal(state.nodes["s2"].status, "failed");
	assert.equal(state.nodes["s3"].status, "skipped");
});

test("software-factory topology retries worktree-impl when adversarial-review requests changes", async () => {
	const def = createTopologyTemplate("software-factory", { maxRounds: 2 });
	const executed: string[] = [];
	let reviewCalls = 0;

	const runner = new WorkflowDagRunner({
		definition: def,
		executeNode: async ({ node }) => {
			executed.push(node.id);
			if (node.id === "adversarial-review") {
				reviewCalls += 1;
				if (reviewCalls === 1) {
					return {
						output: "Please fix edge case",
						verdict: "changes_requested",
						costUsd: 0.02,
					};
				}
				return { output: "LGTM", verdict: "approved", costUsd: 0.02 };
			}
			return { output: `${node.id}-done`, costUsd: 0.01 };
		},
	});

	const state = await runner.run();
	assert.equal(state.status, "completed");
	assert.equal(state.rounds, 2);
	assert.deepEqual(executed, [
		"spec",
		"worktree-impl",
		"verify",
		"adversarial-review",
		"worktree-impl",
		"verify",
		"adversarial-review",
		"merge-ready",
	]);
	assert.equal(state.nodes["merge-ready"].status, "completed");
});

test("builder-reviewer topology loops until approved", async () => {
	const def = createTopologyTemplate("builder-reviewer", { maxRounds: 3 });
	let reviewCount = 0;

	const runner = new WorkflowDagRunner({
		definition: def,
		executeNode: async ({ node, round }) => {
			if (node.id === "reviewer") {
				reviewCount += 1;
				return {
					output: reviewCount < 3 ? "needs work" : "approved",
					verdict: reviewCount < 3 ? "changes_requested" : "approved",
				};
			}
			return { output: `build round ${round}` };
		},
	});

	const state = await runner.run();
	assert.equal(state.status, "completed");
	assert.equal(reviewCount, 3);
	assert.equal(state.rounds, 3);
});

test("org-kanban-dispatch transitions card statuses IN-PROGRESS -> DONE / WAIT", async () => {
	const def = createTopologyTemplate("org-kanban-dispatch", {
		cards: [
			{ id: "K-1", title: "Alpha", status: "TODO" },
			{ id: "K-2", title: "Beta", status: "TODO" },
		],
		maxConcurrency: 2,
	});

	const transitions: Array<[string, string]> = [];
	const runner = new WorkflowDagRunner({
		definition: def,
		onCardStatusChange: (cardId, status) => {
			transitions.push([cardId, status]);
		},
		executeNode: async ({ node }) => {
			if (node.id === "card-K-2") throw new Error("blocked on spec");
			return { output: `finished ${node.id}` };
		},
	});

	const state = await runner.run();
	assert.equal(state.status, "completed"); // card nodes have continueOnError: true
	assert.ok(transitions.some(([id, s]) => id === "K-1" && s === "IN-PROGRESS"));
	assert.ok(transitions.some(([id, s]) => id === "K-1" && s === "DONE"));
	assert.ok(transitions.some(([id, s]) => id === "K-2" && s === "IN-PROGRESS"));
	assert.ok(transitions.some(([id, s]) => id === "K-2" && s === "WAIT"));
	assert.equal(state.nodes["kanban-summary"].status, "completed");
});

// ============================================================================
// 3. Persistence Round-Trip Test
// ============================================================================

test("saveWorkflowDefinitions and loadWorkflowDefinitions round-trip atomically", () => {
	const dir = mkdtempSync(join(tmpdir(), "lazypi-wf-"));
	try {
		const filePath = join(dir, "workflows.json");
		assert.deepEqual(loadWorkflowDefinitions(filePath), []);

		const defs = [
			createTopologyTemplate("software-factory"),
			createTopologyTemplate("hub-and-spoke", { workerCount: 2 }),
		];
		assert.equal(saveWorkflowDefinitions(defs, filePath), true);

		const loaded = loadWorkflowDefinitions(filePath);
		assert.equal(loaded.length, 2);
		assert.equal(loaded[0].topology, "software-factory");
		assert.equal(loaded[1].nodes.length, 4);

		// Corrupt JSON handled gracefully
		writeFileSync(filePath, "{bad json", "utf8");
		assert.deepEqual(loadWorkflowDefinitions(filePath), []);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

// ============================================================================
// 4. TUI Dashboard (WorkflowsModalController) Tests
// ============================================================================

test("WorkflowsModalController renders within bounds with zero forced RGB backgrounds and handles controls", () => {
	const sampleRun: WorkflowRunState = {
		runId: "run-1",
		workflowId: "tpl-software-factory",
		name: "Software Factory",
		topology: "software-factory",
		status: "failed",
		startedAt: Date.now() - 2500,
		finishedAt: Date.now(),
		totalCostUsd: 0.045,
		rounds: 2,
		nodeOrder: ["spec", "worktree-impl", "verify"],
		nodes: {
			spec: {
				id: "spec",
				name: "Specification",
				dependsOn: [],
				status: "completed",
				durationMs: 400,
				costUsd: 0.01,
				retries: 0,
				output: "Spec written",
			},
			"worktree-impl": {
				id: "worktree-impl",
				name: "Worktree Implementation",
				dependsOn: ["spec"],
				status: "completed",
				durationMs: 1200,
				costUsd: 0.025,
				retries: 1,
				output: "Implemented feature",
			},
			verify: {
				id: "verify",
				name: "Verification Suite",
				dependsOn: ["worktree-impl"],
				status: "failed",
				durationMs: 900,
				costUsd: 0.01,
				retries: 0,
				error: "1 test failed",
			},
		},
	};

	const sampleLoop: IterationLoopState = {
		config: {
			id: "loop-1",
			name: "Auto-fix lint",
			goal: "Zero lint errors",
			maxIterations: 5,
			budgetCapUsd: 0.25,
			freshContextHandoff: true,
		},
		status: "running",
		currentIteration: 2,
		totalCostUsd: 0.04,
		consecutiveFailures: 1,
		handoffDigest: "[Handoff after iteration 1] 2 warnings remaining",
		records: [],
	};

	let startedTemplateId = "";
	let retriedRunId = "";
	let cancelledLoopId = "";
	let closed = false;

	const modal = new WorkflowsModalController({
		runs: [sampleRun],
		loops: [sampleLoop],
		callbacks: {
			onStartTemplate: (tpl) => {
				startedTemplateId = tpl.id;
			},
			onRetryRun: (run) => {
				retriedRunId = run.runId;
			},
			onCancelLoop: (loop) => {
				cancelledLoopId = loop.config.id;
			},
			onClose: () => {
				closed = true;
			},
		},
	});

	const width = 90;
	const height = 22;
	const lines = modal.render(width, height);
	assert.equal(lines.length, height);
	for (const line of lines) {
		assert.ok(visibleWidth(line) <= width, `Line exceeded width ${width}: ${visibleWidth(line)}`);
		assert.equal(/\x1b\[48;(2|5);/.test(line), false, "Must not contain forced RGB/256 backgrounds");
	}

	// Navigate nodes & retry failed run
	assert.equal(modal.handleKey("j"), true);
	assert.equal(modal.handleKey("r"), true);
	assert.equal(retriedRunId, "run-1");

	// Switch to Templates tab via Tab; Enter opens Editor, Esc returns, 'r' launches template
	modal.handleKey("Tab");
	assert.equal(modal.getActiveTab(), "templates");
	const tplLines = modal.render(width, height);
	assert.equal(tplLines.length, height);
	modal.handleKey("Enter");
	assert.equal(modal.getViewMode(), "edit-workflow");
	assert.equal(startedTemplateId, "");
	modal.handleKey("Escape");
	assert.equal(modal.getViewMode(), "tabs");
	modal.handleKey("r");
	assert.equal(startedTemplateId, "tpl-software-factory");

	// Switch to Loops tab via l and cancel running loop with x
	modal.handleKey("l");
	assert.equal(modal.getActiveTab(), "loops");
	const loopLines = modal.render(width, height);
	assert.equal(loopLines.length, height);
	modal.handleKey("x");
	assert.equal(cancelledLoopId, "loop-1");

	// Mouse click back to Runs tab (x=2, y=1)
	assert.equal(modal.handleClick(2, 1), true);
	assert.equal(modal.getActiveTab(), "runs");

	// Close with Esc
	modal.handleKey("Escape");
	assert.equal(closed, true);
});


test("WorkflowDagRunner supports pause() and resume()", async () => {
	const def = createTopologyTemplate("pipeline", { stages: ["a", "b"] });
	const executed: string[] = [];
	let runner!: WorkflowDagRunner;

	runner = new WorkflowDagRunner({
		definition: def,
		executeNode: async ({ node }) => {
			executed.push(node.id);
			if (node.id === "a") {
				runner.pause();
				setTimeout(() => runner.resume(), 25);
			}
			return { output: `done:${node.id}` };
		},
	});

	const state = await runner.run();
	assert.equal(state.status, "completed");
	assert.deepEqual(executed, ["a", "b"]);
});

test("WorkflowDagRunner respects AbortSignal cancellation", async () => {
	const def = createTopologyTemplate("pipeline", { stages: ["a", "b", "c"] });
	const ac = new AbortController();

	const runner = new WorkflowDagRunner({
		definition: def,
		executeNode: async ({ node, signal }) => {
			if (node.id === "a") {
				ac.abort();
				await new Promise((r) => setTimeout(r, 10));
			}
			if (signal.aborted) throw new Error("aborted");
			return { output: "ok" };
		},
	});

	const state = await runner.run({ signal: ac.signal });
	assert.equal(state.status, "cancelled");
	assert.equal(state.nodes.b.status, "cancelled");
	assert.equal(state.nodes.c.status, "cancelled");
});

test("WorkflowDagRunner retries transient node failures up to maxRetries", async () => {
	const def: WorkflowDefinition = {
		id: "retry-test",
		name: "Retry Test",
		topology: "pipeline",
		nodes: [
			{ id: "flaky", name: "Flaky", dependsOn: [], maxRetries: 2 },
			{ id: "after", name: "After", dependsOn: ["flaky"] },
		],
	};
	let attempts = 0;
	const runner = new WorkflowDagRunner({
		definition: def,
		executeNode: async ({ node }) => {
			if (node.id === "flaky") {
				attempts += 1;
				if (attempts < 3) throw new Error("transient failure");
			}
			return { output: `ok:${node.id}` };
		},
	});

	const state = await runner.run();
	assert.equal(state.status, "completed");
	assert.equal(attempts, 3);
	assert.equal(state.nodes.flaky.retries, 2);
	assert.equal(state.nodes.after.status, "completed");
});

test("WorkflowDagRunner fails and skips downstream when maxLoopRounds is exhausted", async () => {
	const def = createTopologyTemplate("software-factory", { maxRounds: 1 });
	const runner = new WorkflowDagRunner({
		definition: def,
		executeNode: async ({ node }) => {
			if (node.id === "adversarial-review") {
				return { output: "Still broken", verdict: "changes_requested" };
			}
			return { output: `ok:${node.id}`, verdict: "passed" };
		},
	});

	const state = await runner.run();
	assert.equal(state.status, "failed");
	assert.equal(state.nodes["adversarial-review"].status, "failed");
	assert.match(state.nodes["adversarial-review"].error ?? "", /Exceeded maxLoopRounds/);
	assert.equal(state.nodes["merge-ready"].status, "skipped");
});

test("validateWorkflowDag rejects non-ancestor retryTargetNodeId (downstream and sibling)", () => {
	const downstreamDef: WorkflowDefinition = {
		id: "bad-downstream",
		name: "Bad Downstream",
		topology: "pipeline",
		nodes: [
			{ id: "a", name: "A", dependsOn: [], retryTargetNodeId: "b" },
			{ id: "b", name: "B", dependsOn: ["a"] },
		],
	};
	const res1 = validateWorkflowDag(downstreamDef);
	assert.equal(res1.valid, false);
	assert.ok(res1.errors.some((e) => e.includes("not an ancestor")));

	const siblingDef: WorkflowDefinition = {
		id: "bad-sibling",
		name: "Bad Sibling",
		topology: "fan-out-fan-in",
		nodes: [
			{ id: "a", name: "A", dependsOn: [] },
			{ id: "b", name: "B", dependsOn: [], retryTargetNodeId: "a" },
		],
	};
	const res2 = validateWorkflowDag(siblingDef);
	assert.equal(res2.valid, false);
	assert.ok(res2.errors.some((e) => e.includes("not an ancestor")));
});

test("WorkflowDagRunner delivers reviewer feedback on loopback round and isolates onCardStatusChange errors", async () => {
	const def = createTopologyTemplate("software-factory", { maxRounds: 2 });
	def.nodes[0].metadata = { cardId: "CARD-ERR" };

	const receivedFeedback: Array<{ round: number; loopRound?: number; feedback?: string; priorLoopOutput?: string }> = [];
	let reviewCount = 0;

	const runner = new WorkflowDagRunner({
		definition: def,
		onCardStatusChange: async () => {
			throw new Error("kanban backend down");
		},
		executeNode: async ({ node, round, loopRound, feedback, priorLoopOutput }) => {
			if (node.id === "worktree-impl") {
				receivedFeedback.push({ round, loopRound, feedback, priorLoopOutput });
				return { output: `impl-r${round}` };
			}
			if (node.id === "adversarial-review") {
				reviewCount += 1;
				if (reviewCount === 1) {
					return { output: "Fix null check in parser.ts", verdict: "changes_requested" };
				}
				return { output: "LGTM", verdict: "approved" };
			}
			return { output: `ok:${node.id}`, verdict: "passed" };
		},
	});

	const state = await runner.run();
	assert.equal(state.status, "completed");
	assert.equal(receivedFeedback.length, 2);
	assert.equal(receivedFeedback[0].feedback, undefined);
	assert.equal(receivedFeedback[1].feedback, "Fix null check in parser.ts");
	assert.equal(receivedFeedback[1].priorLoopOutput, "Fix null check in parser.ts");
	assert.equal(receivedFeedback[1].loopRound, 1);
});

test("IterationLoopRunner protects against NaN cost/budget, enforces re-entrancy, and strict handoff maxChars", async () => {
	const runner = new IterationLoopRunner({
		config: {
			id: "nan-cost",
			name: "NaN Cost",
			goal: "Stay finite",
			maxIterations: 3,
			budgetCapUsd: 0.05,
			freshContextHandoff: true,
			maxHandoffChars: 12,
		},
		runIteration: async ({ iteration }) => ({
			output: `iter-${iteration}-long-output-text`,
			costUsd: iteration === 1 ? Number.NaN : 0.06,
		}),
		verify: async () => ({ passed: false, summary: "keep going" }),
	});

	const state = await runner.run();
	assert.equal(state.status, "budget_cap");
	assert.equal(Number.isFinite(state.totalCostUsd), true);
	assert.equal(state.totalCostUsd, 0.06);
	assert.ok(state.handoffDigest.length <= 12, `Handoff exceeded maxChars: ${state.handoffDigest.length}`);
	assert.equal(buildFreshContextHandoff("g", state.records, Number.NaN), "");
	assert.equal(buildFreshContextHandoff("g", state.records, 0), "");
});

test("IterationLoopRunner aborts in-flight iteration when maxDurationMs elapses", async () => {
	let sawAbort = false;
	const runner = new IterationLoopRunner({
		config: {
			id: "timeout-inflight",
			name: "Timeout In-Flight",
			goal: "Timeout mid-run",
			maxIterations: 5,
			maxDurationMs: 30,
			freshContextHandoff: false,
		},
		runIteration: async ({ signal }) => {
			await new Promise<void>((resolve, reject) => {
				const t = setTimeout(resolve, 500);
				signal.addEventListener(
					"abort",
					() => {
						clearTimeout(t);
						sawAbort = true;
						reject(new Error("aborted by timeout"));
					},
					{ once: true },
				);
			});
			return { output: "never" };
		},
		verify: async () => ({ passed: true, summary: "ok" }),
	});

	const state = await runner.run();
	assert.equal(sawAbort, true);
	assert.equal(state.status, "timeout");
	assert.equal(state.records.length, 1);
});

test("loadWorkflowDefinitions filters invalid topologies and invalid DAGs", () => {
	const tmpDir = mkdtempSync(join(tmpdir(), "lazypi-wf-invalid-"));
	const filePath = join(tmpDir, "lazypi-workflows.json");
	try {
		const validDef = createTopologyTemplate("pipeline");
		const invalidTopo = { ...validDef, id: "bad-topo", topology: "not-a-topology" };
		const cyclicDag: WorkflowDefinition = {
			id: "cyclic",
			name: "Cyclic",
			topology: "pipeline",
			nodes: [
				{ id: "a", name: "A", dependsOn: ["b"] },
				{ id: "b", name: "B", dependsOn: ["a"] },
			],
		};
		saveWorkflowDefinitions([validDef, invalidTopo as WorkflowDefinition, cyclicDag], filePath);
		const loaded = loadWorkflowDefinitions(filePath);
		assert.equal(loaded.length, 1);
		assert.equal(loaded[0].id, validDef.id);
	} finally {
		rmSync(tmpDir, { recursive: true, force: true });
	}
});

test("WorkflowsModalController handles raw terminal keys, unknown-key consumption, sanitization, inspect view, run switching, and 16x6 narrow bounds", () => {
	const run1: WorkflowRunState = {
		runId: "r1",
		workflowId: "w1",
		name: "Run\x1b[48;2;255;0;0m\x1b[2JOne",
		topology: "software-factory",
		status: "running",
		totalCostUsd: 0.01,
		rounds: 1,
		nodeOrder: ["n1", "n2"],
		nodes: {
			n1: {
				id: "n1",
				name: "Node\x1b[48;5;196mOne",
				dependsOn: [],
				status: "completed",
				costUsd: 0.01,
				retries: 0,
				output: "Output\x1b[48;2;1;2;3m\x1b]0;title\x07clean",
			},
			n2: {
				id: "n2",
				name: "NodeTwo",
				dependsOn: ["n1"],
				status: "running",
				costUsd: 0,
				retries: 0,
			},
		},
	};
	const run2: WorkflowRunState = {
		...run1,
		runId: "r2",
		name: "RunTwo",
	};

	let closed = false;
	const modal = new WorkflowsModalController({
		runs: [run1, run2],
		callbacks: { onClose: () => { closed = true; } },
	});

	// Unknown keys must be consumed (return true)
	assert.equal(modal.handleKey("z"), true);
	assert.equal(modal.handleKey("?"), true);

	// Switch runs with ] and [
	assert.equal(modal.getSelectedRun()?.runId, "r1");
	assert.equal(modal.handleKey("]"), true);
	assert.equal(modal.getSelectedRun()?.runId, "r2");
	assert.equal(modal.handleKey("["), true);
	assert.equal(modal.getSelectedRun()?.runId, "r1");

	// Raw terminal keys: \x1b[B (ArrowDown), \r (Enter inspect), \x1b (Escape exit inspect), \x1b[D (ArrowLeft)
	assert.equal(modal.handleKey("\x1b[B"), true);
	assert.equal(modal.handleKey("\r"), true);
	assert.equal(modal.isInspectingNode(), true);

	const inspectedLines = modal.render(60, 14);
	assert.ok(inspectedLines.some((l) => l.includes("Inspecting Node:")));

	// Escape exits inspect mode first without closing modal
	assert.equal(modal.handleKey("\x1b"), true);
	assert.equal(modal.isInspectingNode(), false);
	assert.equal(closed, false);

	// ArrowLeft switches tab
	assert.equal(modal.handleKey("\x1b[D"), true);
	assert.equal(modal.getActiveTab(), "loops");
	modal.setActiveTab("runs");

	// Sanitization: no forced RGB/256 backgrounds, no clear-screen CSI 2J, no OSC
	const normalLines = modal.render(60, 14, { xOffset: 5, yOffset: 3 });
	for (const line of normalLines) {
		assert.equal(/\x1b\[48;(2|5);/.test(line), false, "Must not contain forced RGB/256 bg");
		assert.equal(/\x1b\[2J/.test(line), false, "Must not contain CSI 2J");
		assert.equal(/\x1b\]/.test(line), false, "Must not contain OSC sequences");
	}

	// Narrow 16x6 bounds strictly respected
	const narrowLines = modal.render(16, 6);
	assert.ok(narrowLines.length <= 6, `Expected <= 6 lines, got ${narrowLines.length}`);
	for (const line of narrowLines) {
		assert.ok(visibleWidth(line) <= 16, `Line exceeded width 16: ${visibleWidth(line)}`);
	}

	// Final Escape closes modal
	assert.equal(modal.handleKey("\x1b"), true);
	assert.equal(closed, true);
});

test("WorkflowsModalController supports inline goal composer, new-loop composer, and row clicks", () => {
	let launchedGoal: { id: string; goal?: string } | undefined;
	let launchedLoop: { goal: string; verifyCommand?: string; maxIterations?: number } | undefined;

	const modal = new WorkflowsModalController({
		initialTab: "templates",
		callbacks: {
			onStartTemplate: (tpl, goal) => {
				launchedGoal = { id: tpl.id, goal };
			},
			onStartLoop: (input) => {
				launchedLoop = input;
			},
		},
	});

	// Render Templates tab with offset and click second template row to select it, then click again to open Editor
	modal.render(80, 20, { xOffset: 4, yOffset: 2 });
	// contentStartY = yOffset + 3 = 5; toolbar=5, divider=6, row 0=7, row 1=8
	assert.equal(modal.handleClick(10, 8), true);
	assert.equal(modal.getSelectedTemplate()?.topology, "hub-and-spoke");
	assert.equal(launchedGoal, undefined);
	assert.equal(modal.handleClick(10, 8), true);
	assert.equal(modal.getViewMode(), "edit-workflow");
	assert.equal(launchedGoal, undefined);
	// Inside Editor, Ctrl+R opens goal prompt and launches the edited draft
	modal.handleKey("\x12"); // Ctrl+R
	assert.equal(modal.getInputMode(), "template-goal");
	for (const ch of "Edited goal") modal.handleKey(ch);
	modal.handleKey("Enter");
	assert.deepEqual(launchedGoal, { id: "tpl-hub-and-spoke", goal: "Edited goal" });
	assert.equal(modal.getViewMode(), "tabs");

	// Press 'g' to enter inline goal composer, type a goal, submit with Enter
	launchedGoal = undefined;
	modal.handleKey("g");
	assert.equal(modal.getInputMode(), "template-goal");
	for (const ch of "Refactor auth") modal.handleKey(ch);
	const inputLines = modal.render(80, 20);
	assert.ok(inputLines.some((l) => l.includes("Refactor auth")));
	modal.handleKey("Enter");
	assert.equal(modal.getInputMode(), "none");
	assert.deepEqual(launchedGoal, { id: "tpl-hub-and-spoke", goal: "Refactor auth" });

	// Switch to Loops tab (empty), press 'n' (or Enter), type "Fix tests | npm test", submit
	modal.setActiveTab("loops");
	modal.handleKey("Enter");
	assert.equal(modal.getInputMode(), "new-loop");
	for (const ch of "Fix tests | npm test") modal.handleKey(ch);
	modal.handleKey("Enter");
	assert.equal(modal.getInputMode(), "none");
	assert.deepEqual(launchedLoop, {
		goal: "Fix tests",
		verifyCommand: "npm test",
		maxIterations: 5,
	});
});

test("WorkflowRuntimeManager executes workflows, pause/resume/retry, Ralph loops, and parses verdicts", async () => {
	assert.equal(parseVerdictFromOutput("Looks great! VERDICT: APPROVED", "reviewer"), "approved");
	assert.equal(parseVerdictFromOutput("VERDICT: CHANGES_REQUESTED fix edge case", "reviewer"), "changes_requested");
	assert.equal(parseVerdictFromOutput("VERDICT: FAILED", "verifier"), "failed");

	let updateCount = 0;
	const prompts: string[] = [];
	const manager = new WorkflowRuntimeManager({
		getCwd: () => process.cwd(),
		definitionsPath: join(tmpdir(), `nonexistent-wf-${Date.now()}.json`),
		runAgentPrompt: async ({ prompt }) => {
			prompts.push(prompt);
			if (prompt.includes("VERDICT: APPROVED")) {
				return { output: "All checks solid. VERDICT: APPROVED", costUsd: 0.01 };
			}
			return { output: "Stage done. VERDICT: PASSED", costUsd: 0.01 };
		},
		runShellCommand: async ({ command }) => {
			if (command === "git status --porcelain") {
				return { stdout: " M extensions/lazypi/workflows.ts\n", stderr: "", exitCode: 0 };
			}
			return { stdout: "all tests passed", stderr: "", exitCode: 0 };
		},
		onUpdate: () => {
			updateCount += 1;
		},
	});

	assert.equal(manager.getTemplates().length, 6);
	const tpl = manager.findTemplateByQuery("builder-reviewer")!;
	assert.equal(tpl.topology, "builder-reviewer");

	const initialRun = manager.startTemplate(tpl, "Add input validation");
	assert.ok(initialRun.runId);

	// Wait for completion
	for (let i = 0; i < 40; i++) {
		const latest = manager.getRuns()[0];
		if (latest && latest.status === "completed") break;
		await new Promise((r) => setTimeout(r, 15));
	}
	const completedRun = manager.getRuns()[0]!;
	assert.equal(completedRun.status, "completed");
	assert.ok(prompts.some((p) => p.includes("Add input validation")));
	assert.ok(updateCount >= 2);

	// Launch a Ralph loop with a verify command
	manager.startLoop({ goal: "Make tests green", verifyCommand: "echo ok", maxIterations: 3 });
	for (let i = 0; i < 40; i++) {
		const latest = manager.getLoops()[0];
		if (latest && latest.status === "completed") break;
		await new Promise((r) => setTimeout(r, 15));
	}
	const completedLoop = manager.getLoops()[0]!;
	assert.equal(completedLoop.status, "completed");
	assert.equal(completedLoop.currentIteration, 1);

	manager.dispose();
});

test("TaskboardHub.openWorkflows lands on Templates when no runs exist and forwards slash args", () => {
	const receivedArgs: string[] = [];
	const hub = new TaskboardHub({
		onWorkflowsCommand: (args) => {
			receivedArgs.push(args);
		},
	});

	hub.openWorkflows();
	assert.equal(hub.isAnyModalOpen(), true);
	assert.ok(hub.getStatusBarExtras(80).includes("Workflows"));
	assert.equal(hub.workflowsModal.getActiveTab(), "templates");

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
});

test("buildPiArgsForPreset and WorkflowRuntimeManager execute preset building blocks and persist CRUD", async () => {
	const tmpDir = mkdtempSync(join(tmpdir(), "lazypi-wf-preset-"));
	const defsPath = join(tmpDir, "lazypi-workflows.json");
	const skillFile = join(tmpDir, "SKILL.md");
	writeFileSync(skillFile, "# Security Skill\nCheck auth boundaries.\n", "utf8");

	const builderPreset: SubagentPreset = {
		name: "fast-builder",
		model: "antigravity/gemini-4-neon",
		thinking: "low",
		skills: ["sec-skill"],
		tools: ["read", "edit", "write", "bash"],
		mcpServers: [],
		systemPrompt: "Be concise and surgical.",
		scope: "global",
	};
	const reviewerPreset: SubagentPreset = {
		name: "strict-reviewer",
		model: "antigravity/claude-opus-5-5",
		thinking: "high",
		skills: [],
		tools: ["read", "bash"],
		mcpServers: ["doop"],
		systemPrompt: "Find real bugs.",
		scope: "project",
	};

	try {
		const args = buildPiArgsForPreset({
			prompt: "Do work",
			preset: builderPreset,
			skills: [{ name: "sec-skill", description: "Security", filePath: skillFile, enabled: true, source: "user" } as any],
		});
		assert.ok(args.includes("--model"));
		assert.equal(args[args.indexOf("--model") + 1], "antigravity/gemini-4-neon");
		assert.equal(args[args.indexOf("--thinking") + 1], "low");
		assert.equal(args[args.indexOf("--tools") + 1], "read,edit,write,bash");
		assert.ok(args.includes("--no-mcp"));
		assert.equal(args[args.indexOf("--append-system-prompt") + 1], "Be concise and surgical.");
		assert.equal(args[args.indexOf("--skill") + 1], skillFile);

		const revArgs = buildPiArgsForPreset({ prompt: "Review", preset: reviewerPreset });
		assert.equal(revArgs[revArgs.indexOf("--tools") + 1], "read,bash,mcp__doop__*");
		assert.equal(revArgs.includes("--no-mcp"), false);

		const seenPresets: Array<string | undefined> = [];
		const manager = new WorkflowRuntimeManager({
			getCwd: () => tmpDir,
			definitionsPath: defsPath,
			getPresets: () => [builderPreset, reviewerPreset],
			getAvailableSkills: () => [
				{ name: "sec-skill", description: "Security", filePath: skillFile, enabled: true, source: "user" } as any,
			],
			runAgentPrompt: async ({ preset, prompt }) => {
				seenPresets.push(preset?.name);
				if (prompt.includes("VERDICT: APPROVED")) {
					return { output: "Clean diff. VERDICT: APPROVED" };
				}
				return { output: "Implemented. VERDICT: PASSED" };
			},
			runShellCommand: async () => ({ stdout: "", stderr: "", exitCode: 0 }),
		});

		const customDef: WorkflowDefinition = {
			id: "preset-flow",
			name: "Preset Powered Flow",
			description: "Uses fast-builder then strict-reviewer",
			topology: "builder-reviewer",
			maxConcurrency: 2,
			nodes: [
				{ id: "build", name: "Build", role: "builder", preset: "fast-builder", dependsOn: [] },
				{
					id: "review",
					name: "Review",
					role: "reviewer",
					preset: "strict-reviewer",
					dependsOn: ["build"],
					retryTargetNodeId: "build",
					maxLoopRounds: 2,
				},
			],
		};

		const saveRes = manager.saveTemplate(customDef);
		assert.equal(saveRes.ok, true);
		assert.equal(manager.getTemplateSource("preset-flow"), "custom");
		assert.equal(manager.getTemplateSource("tpl-software-factory"), "builtin");
		assert.ok(manager.findTemplateByQuery("preset-flow"));

		manager.startTemplate(manager.findTemplateByQuery("preset-flow")!, "Build feature X");
		for (let i = 0; i < 40; i++) {
			if (manager.getRuns()[0]?.status === "completed") break;
			await new Promise((r) => setTimeout(r, 15));
		}
		const run = manager.getRuns()[0]!;
		assert.equal(run.status, "completed");
		assert.equal(run.nodes["build"]?.preset, "fast-builder");
		assert.equal(run.nodes["review"]?.preset, "strict-reviewer");
		assert.deepEqual(seenPresets, ["fast-builder", "strict-reviewer"]);

		// Ralph loop with preset building block
		manager.startLoop({ goal: "Fix lint", preset: "fast-builder", verifyCommand: "true", maxIterations: 2 });
		for (let i = 0; i < 40; i++) {
			if (manager.getLoops()[0]?.status === "completed") break;
			await new Promise((r) => setTimeout(r, 15));
		}
		const loop = manager.getLoops()[0]!;
		assert.equal(loop.status, "completed");
		assert.equal(loop.config.preset, "fast-builder");

		// Delete custom workflow
		const delRes = manager.deleteTemplate("preset-flow");
		assert.equal(delRes.removed, true);
		assert.equal(manager.findTemplateByQuery("preset-flow"), undefined);

		manager.dispose();
	} finally {
		rmSync(tmpDir, { recursive: true, force: true });
	}
});

test("WorkflowsModalController Inspector, Workflow Editor, Node Editor, Preset Picker, and Dep Picker work end-to-end", () => {
	const presets: SubagentPreset[] = [
		{
			name: "coder",
			model: "antigravity/gemini-4-neon",
			thinking: "medium",
			skills: ["ts"],
			tools: ["read", "edit", "bash"],
			mcpServers: [],
			scope: "global",
		},
		{
			name: "auditor",
			model: "antigravity/claude-opus-5-5",
			thinking: "high",
			skills: [],
			tools: ["read"],
			mcpServers: [],
			scope: "project",
		},
	];

	let savedDef: WorkflowDefinition | undefined;
	const modal = new WorkflowsModalController({
		initialTab: "templates",
		presets,
		callbacks: {
			onSaveTemplate: (def) => {
				savedDef = def;
				return { ok: true };
			},
		},
	});

	// 1. Inspect existing template ('i')
	modal.handleKey("i");
	assert.equal(modal.getViewMode(), "inspect-template");
	const inspectLines = modal.render(90, 22);
	assert.equal(inspectLines.length, 22);
	assert.ok(inspectLines.some((l) => l.includes("Valid DAG")));
	for (const line of inspectLines) {
		assert.ok(visibleWidth(line) <= 90);
		assert.equal(/\x1b\[48;(2|5);/.test(line), false);
	}
	modal.handleKey("Escape");
	assert.equal(modal.getViewMode(), "tabs");

	// 2. Create a new workflow ('n') -> defaults to "custom" topology, direct typing into Name auto-slugs ID
	modal.handleKey("n");
	assert.equal(modal.getViewMode(), "edit-workflow");
	assert.equal(modal.getWorkflowField(), "name");
	assert.equal(modal.getDraft()?.topology, "custom");
	for (const ch of "Ship Custom DAG") modal.handleKey(ch);
	assert.equal(modal.getDraft()?.name, "Ship Custom DAG");
	assert.equal(modal.getDraft()?.id, "ship-custom-dag");

	// Render editor and verify Presets-style layout stays strictly bounded
	const editorLines = modal.render(90, 22);
	assert.equal(editorLines.length, 22);
	for (const line of editorLines) {
		assert.ok(visibleWidth(line) <= 90);
		assert.equal(/\x1b\[48;(2|5);/.test(line), false);
	}

	// Tab down to Nodes section (name -> id -> topology -> concurrency -> description -> nodes)
	for (let i = 0; i < 5; i++) modal.handleKey("Tab");
	assert.equal(modal.getWorkflowField(), "nodes");

	// Move to node 2 ('review') and open fuzzy Preset Picker with 'p', filter by "aud", assign @auditor
	modal.handleKey("j");
	modal.handleKey("p");
	assert.equal(modal.getViewMode(), "pick-preset");
	for (const ch of "aud") modal.handleKey(ch);
	const pickerLines = modal.render(90, 22);
	assert.ok(pickerLines.some((l) => l.includes("@auditor")));
	// Row 0 is (None), row 1 is @auditor
	modal.handleKey("ArrowDown");
	modal.handleKey("Enter");
	assert.equal(modal.getViewMode(), "edit-workflow");
	assert.equal(modal.getDraft()?.nodes[1]?.preset, "auditor");

	// Press 'b' to create a parallel branch alongside 'review' (both depend on 'build')
	modal.handleKey("b");
	const afterBranch = modal.getDraft()!;
	assert.equal(afterBranch.nodes.length, 3);
	assert.deepEqual(afterBranch.nodes[2]?.dependsOn, ["build"]);

	// Press 'm' to create a fan-in join node depending on all leaf nodes ('review' and the new branch)
	modal.handleKey("m");
	const afterJoin = modal.getDraft()!;
	assert.equal(afterJoin.nodes.length, 4);
	assert.equal(afterJoin.nodes[3]?.dependsOn.length, 2);

	// Press 'a' to chain a new node after the join -> opens Node Editor; switch Mode to Shell Gate & type command
	modal.handleKey("a");
	assert.equal(modal.getViewMode(), "edit-node");
	modal.handleKey("ArrowUp"); // name -> mode
	assert.equal(modal.getNodeField(), "mode");
	modal.handleKey(" "); // toggle Pi Agent -> Shell Gate
	// Navigate to Command field (mode -> name -> id -> command)
	modal.handleKey("ArrowDown");
	modal.handleKey("ArrowDown");
	modal.handleKey("ArrowDown");
	assert.equal(modal.getNodeField(), "command");
	modal.handleKey("\x15"); // Ctrl+U clear default "npm test"
	for (const ch of "npm run check") modal.handleKey(ch);
	// Move down to Depends On and open Dep Picker
	modal.handleKey("ArrowDown");
	assert.equal(modal.getNodeField(), "dependsOn");
	modal.handleKey("Enter");
	assert.equal(modal.getViewMode(), "pick-deps");
	const depLines = modal.render(90, 22);
	assert.ok(depLines.some((l) => l.includes("[✓]")));
	modal.handleKey("Enter"); // confirm deps -> back to edit-node
	assert.equal(modal.getViewMode(), "edit-node");

	// Save directly from Node Editor with Ctrl+S
	modal.handleKey("\x13"); // Ctrl+S
	assert.equal(modal.getViewMode(), "tabs");
	assert.ok(savedDef);
	assert.equal(savedDef!.id, "ship-custom-dag");
	assert.equal(savedDef!.name, "Ship Custom DAG");
	assert.equal(savedDef!.topology, "custom");
	assert.equal(savedDef!.nodes.length, 5);
	assert.equal(savedDef!.nodes[0]?.preset, "coder");
	assert.equal(savedDef!.nodes[1]?.preset, "auditor");
	assert.equal(savedDef!.nodes[4]?.metadata?.command, "npm run check");
});

test("workflow-graph renders 2D node boxes, parallel wires, loopback rails, spatial navigation, and clickable hitboxes", () => {
	const hub = createTopologyTemplate("hub-and-spoke", { workers: 3 });
	hub.nodes[1]!.preset = "fast";
	hub.nodes[2]!.preset = "fast";
	hub.nodes[3]!.preset = "fast";
	hub.nodes[4]!.preset = "lead";

	const layers = computeGraphLayers(hub.nodes);
	assert.equal(layers.length, 3);
	assert.equal(layers[1]!.length, 3);

	// Spatial navigation across parallel lanes and vertical layers
	assert.equal(navigateGraphSpatially(hub.nodes, "coordinator", "down"), "worker-2");
	assert.equal(navigateGraphSpatially(hub.nodes, "worker-2", "left"), "worker-1");
	assert.equal(navigateGraphSpatially(hub.nodes, "worker-2", "right"), "worker-3");
	assert.equal(navigateGraphSpatially(hub.nodes, "worker-1", "down"), "synthesis");
	assert.equal(navigateGraphSpatially(hub.nodes, "coordinator", "up"), undefined);

	const res = renderWorkflowGraph(hub.nodes, {
		width: 80,
		height: 18,
		selectedNodeId: "worker-2",
		xOffset: 4,
		yOffset: 2,
	});
	assert.equal(res.boxes.length, 5);
	assert.equal(res.hitBoxes.length, 5);
	const plain = res.lines.map((l) => l.replace(/\x1b\[[0-9;]*m/g, ""));
	assert.ok(plain.some((l) => l.includes("┏") && l.includes("worker-2")), "Selected box should use heavy border");
	assert.ok(plain.some((l) => l.includes("@fast")), "Box should render @preset badge");
	assert.ok(plain.some((l) => l.includes("▼")), "Wires should include downstream arrowheads");
	for (const line of res.lines) {
		assert.ok(visibleWidth(line) <= 80);
		assert.equal(/\x1b\[48;(2|5);/.test(line), false);
	}

	// Software factory loopback rail check & strict narrow bounds
	const sf = createTopologyTemplate("software-factory");
	const sfRes = renderWorkflowGraph(sf.nodes, { width: 72, height: 24, selectedNodeId: "verify" });
	const sfPlain = sfRes.lines.map((l) => l.replace(/\x1b\[[0-9;]*m/g, ""));
	assert.ok(sfPlain.some((l) => l.includes("↺2x")), "Loopback rail should render retry label");
	assert.equal(sfPlain.some((l) => l.includes("undefined")), false, "Must never leak undefined style strings");

	const tiny = renderWorkflowGraph(sf.nodes, { width: 16, height: 4, selectedNodeId: "spec" });
	assert.ok(tiny.lines.length <= 4);
	for (const line of tiny.lines) {
		assert.ok(visibleWidth(line) <= 16);
	}

	// Clicking a node box in the Workflow Editor selects it and opens Node Editor on second click
	const modal = new WorkflowsModalController({ initialTab: "templates" });
	modal.openEditWorkflow("hub-and-spoke");
	modal.render(96, 28, { xOffset: 2, yOffset: 1 });
	// Select worker-1 via spatial nav after tabbing to nodes
	for (let i = 0; i < 5; i++) modal.handleKey("Tab");
	assert.equal(modal.getWorkflowField(), "nodes");
	modal.handleKey("j"); // coordinator -> worker-2
	assert.equal(modal.getSelectedDraftNodeId(), "worker-2");
	modal.handleKey("h"); // worker-2 -> worker-1
	assert.equal(modal.getSelectedDraftNodeId(), "worker-1");
	modal.handleKey("l"); // worker-1 -> worker-2
	modal.handleKey("l"); // worker-2 -> worker-3
	assert.equal(modal.getSelectedDraftNodeId(), "worker-3");
});

test("Role-less preset node with Loop Back triggers verdict prompt and loopback automatically, and Node Editor omits Role", async () => {
	// 1. Node Editor moves directly from preset -> prompt (no separate role row)
	const modal = new WorkflowsModalController({ initialTab: "templates" });
	modal.openNewWorkflowEditor();
	for (let i = 0; i < 5; i++) modal.handleKey("Tab"); // focus nodes
	modal.handleKey("Enter"); // open Node Editor on 'build'
	assert.equal(modal.getNodeField(), "name");
	modal.handleKey("ArrowDown"); // id
	modal.handleKey("ArrowDown"); // preset
	assert.equal(modal.getNodeField(), "preset");
	modal.handleKey("ArrowDown"); // prompt (no role field in between)
	assert.equal(modal.getNodeField(), "prompt");

	// 2. Runtime drives verdict prompting & loopback purely from retryTargetNodeId without any role field
	let gateCalls = 0;
	let sawVerdictPrompt = false;
	let sawFeedbackOnBuild = false;
	const manager = new WorkflowRuntimeManager({
		getCwd: () => process.cwd(),
		definitionsPath: join(tmpdir(), `nonexistent-roleless-${Date.now()}.json`),
		runAgentPrompt: async ({ prompt }) => {
			if (prompt.includes('id: gate')) {
				gateCalls += 1;
				if (prompt.includes("VERDICT: APPROVED")) sawVerdictPrompt = true;
				if (gateCalls === 1) {
					return { output: "Missing null check. VERDICT: CHANGES_REQUESTED" };
				}
				return { output: "All fixed. VERDICT: APPROVED" };
			}
			if (prompt.includes("Missing null check")) sawFeedbackOnBuild = true;
			return { output: "Implemented" };
		},
	});

	const def: WorkflowDefinition = {
		id: "roleless-loop",
		name: "Roleless Loop",
		topology: "custom",
		nodes: [
			{ id: "build", name: "Build", preset: "coder", dependsOn: [] },
			{
				id: "gate",
				name: "Gate",
				preset: "auditor",
				dependsOn: ["build"],
				retryTargetNodeId: "build",
				maxLoopRounds: 2,
			},
		],
	};

	manager.startTemplate(def, "Ship feature");
	for (let i = 0; i < 40; i++) {
		if (manager.getRuns()[0]?.status === "completed") break;
		await new Promise((r) => setTimeout(r, 15));
	}
	const run = manager.getRuns()[0]!;
	assert.equal(run.status, "completed");
	assert.equal(gateCalls, 2);
	assert.equal(sawVerdictPrompt, true);
	assert.equal(sawFeedbackOnBuild, true);
	manager.dispose();
});

test("Herdr integration: spawnCommandInNewTab, live Herdr pane execution, [1] Threads visibility, focusRun/f pane focus, and dismissRun cleanup", async () => {
	// 1. HerdrBridge.spawnCommandInNewTab sends tab.create + pane.send_text
	const sentCalls: Array<{ method: string; params: Record<string, unknown> }> = [];
	const bridge = new HerdrBridge({
		env: { HERDR_SOCKET: "/tmp/fake-herdr.sock", HERDR_PANE_ID: "p-main" },
		requestFn: async (method, params) => {
			sentCalls.push({ method, params });
			if (method === "tab.create") {
				return {
					ok: true,
					result: {
						tab: { tab_id: "tab-wf-1", workspace_id: "ws-1" },
						root_pane: { pane_id: "pane-wf-1" },
					},
				};
			}
			return { ok: true, result: {} };
		},
	});
	const tabSpawn = await bridge.spawnCommandInNewTab({
		workspaceId: "ws-1",
		cwd: process.cwd(),
		label: "wf: check",
		command: "echo hello",
	});
	assert.equal(tabSpawn.ok, true);
	assert.equal(tabSpawn.paneId, "pane-wf-1");
	assert.equal(tabSpawn.tabId, "tab-wf-1");
	assert.equal(sentCalls[0]?.method, "tab.create");
	assert.equal(sentCalls[1]?.method, "pane.send_text");

	// 2. WorkflowRuntimeManager runs Shell Gate node via Herdr pane executor and tracks pane metadata
	const spawnedPanes: string[] = [];
	const closedPanes: string[] = [];
	const manager = new WorkflowRuntimeManager({
		getCwd: () => process.cwd(),
		definitionsPath: join(tmpdir(), `nonexistent-herdr-${Date.now()}.json`),
		herdr: {
			isAvailable: () => true,
			getWorkspaceId: () => "ws-1",
			spawnCommandInNewTab: async ({ label, command, cwd }) => {
				const paneId = `pane-${spawnedPanes.length + 1}`;
				spawnedPanes.push(`${paneId}:${label}`);
				// Actually execute the generated wrapper script so output.log and exit.code are written!
				const child = spawn("bash", ["-lc", command], { cwd, stdio: "ignore" });
				child.unref();
				return { ok: true, workspaceId: "ws-1", tabId: "tab-1", paneId };
			},
			closePane: async (paneId) => {
				closedPanes.push(paneId);
				return true;
			},
		},
	});

	const def: WorkflowDefinition = {
		id: "herdr-gate",
		name: "Herdr Gate",
		topology: "custom",
		nodes: [
			{
				id: "check",
				name: "Echo Check",
				dependsOn: [],
				metadata: { command: "echo herdr-ok" },
			},
		],
	};

	const run0 = manager.startTemplate(def, "Verify Herdr pane");
	for (let i = 0; i < 40; i++) {
		if (manager.getRuns()[0]?.status === "completed") break;
		await new Promise((r) => setTimeout(r, 50));
	}
	const completed = manager.getRuns()[0]!;
	assert.equal(completed.status, "completed");
	assert.ok(completed.nodes["check"]?.output?.includes("herdr-ok"));
	assert.equal(completed.nodes["check"]?.metadata?.herdrPaneId, "pane-1");
	assert.equal(spawnedPanes[0], "pane-1:wf: check");

	// 3. buildWorkflowThreadNodes surfaces run + child node in [1] Threads (global and project filters)
	const wfThreadNodes = buildWorkflowThreadNodes(manager.getRuns(), manager.getLoops(), {
		cwd: process.cwd(),
	});
	assert.equal(wfThreadNodes.length, 2);
	assert.equal(wfThreadNodes[0]?.kind, "main");
	assert.equal(wfThreadNodes[1]?.kind, "subagent");
	assert.equal(wfThreadNodes[1]?.paneId, "pane-1");
	assert.deepEqual(parseWorkflowThreadSessionPath(wfThreadNodes[0]!.sessionPath), {
		kind: "run",
		runId: run0.runId,
	});
	assert.deepEqual(parseWorkflowThreadSessionPath(wfThreadNodes[1]!.sessionPath), {
		kind: "node",
		runId: run0.runId,
		nodeId: "check",
	});

	const visibleGlobal = getVisibleThreadNodes(wfThreadNodes, "global", undefined, process.cwd());
	const visibleProject = getVisibleThreadNodes(wfThreadNodes, "project", undefined, process.cwd());
	assert.ok(visibleGlobal.some((n) => n.sessionPath === wfThreadNodes[0]!.sessionPath));
	assert.ok(visibleGlobal.some((n) => n.sessionPath === wfThreadNodes[1]!.sessionPath));
	assert.ok(visibleProject.some((n) => n.sessionPath === wfThreadNodes[1]!.sessionPath));

	// 4. WorkflowsModalController.focusRun + 'f' triggers onFocusNodePane
	let focusedPane: { paneId: string; wsId?: string; tabId?: string } | undefined;
	const modal = new WorkflowsModalController({
		runs: manager.getRuns(),
		callbacks: {
			onFocusNodePane: (paneId, wsId, tabId) => {
				focusedPane = { paneId, wsId, tabId };
			},
		},
	});
	assert.equal(modal.focusRun(run0.runId, "check", false), true);
	modal.handleKey("f");
	assert.deepEqual(focusedPane, { paneId: "pane-1", wsId: "ws-1", tabId: "tab-1" });

	// 5. dismissRun closes tracked Herdr panes and removes the run
	assert.equal(manager.dismissRun(run0.runId), true);
	assert.equal(manager.getRuns().length, 0);
	assert.deepEqual(closedPanes, ["pane-1"]);
	manager.dispose();
});

test("Workflows Preset Picker supports '+ Create new preset' and auto-assigns the saved preset via PresetsModalController.openForCreate", () => {
	const tmpDir = mkdtempSync(join(tmpdir(), "lazypi-wf-create-preset-"));
	try {
		const store = new SubagentPresetStore({ agentDir: tmpDir, cwd: tmpDir });
		const presetsModal = new PresetsModalController({
			store,
			getAvailableModels: () => [
				{
					provider: "antigravity",
					id: "gemini-4-neon",
					fullId: "antigravity/gemini-4-neon",
					name: "Gemini 4 Neon",
					reasoning: true,
					supportedThinkingLevels: ["low", "medium", "high"],
				},
			],
			getAvailableSkills: () => [],
			getAvailableTools: () => [{ name: "read", description: "Read files" }],
			getAvailableMcpServers: () => [],
		});

		const wfModal = new WorkflowsModalController({
			initialTab: "templates",
			getPresets: () => store.getAll(),
			callbacks: {
				onCreatePreset: (prefillName, onCreated) => {
					presetsModal.openForCreate(prefillName, {
						onSaved: (preset) => {
							onCreated?.(preset.name);
						},
					});
				},
			},
		});

		// Open new workflow editor -> focus nodes -> open Preset Picker on 'build'
		wfModal.openNewWorkflowEditor();
		for (let i = 0; i < 5; i++) wfModal.handleKey("Tab");
		wfModal.handleKey("p");
		assert.equal(wfModal.getViewMode(), "pick-preset");

		// Type a brand-new preset name "security" -> '+ Create new preset "@security"...' row appears
		for (const ch of "security") wfModal.handleKey(ch);
		const lines = wfModal.render(90, 22);
		assert.ok(lines.some((l) => l.includes('Create new preset "@security"')));

		// Select the create row (index 1, right after None) and press Enter -> opens PresetsModal create form prefilled with "security"
		wfModal.handleKey("ArrowDown");
		wfModal.handleKey("Enter");
		assert.equal(presetsModal.isOpen(), true);
		assert.equal(presetsModal.getDraft().name, "security");

		// Save the new preset with Ctrl+S -> closes PresetsModal and auto-assigns @security to node 0 in Workflows!
		presetsModal.handleInput("\x13"); // Ctrl+S
		assert.equal(presetsModal.isOpen(), false);
		assert.equal(wfModal.getViewMode(), "edit-workflow");
		assert.equal(wfModal.getDraft()?.nodes[0]?.preset, "security");
		assert.ok(store.getByName("security"));

		// Verify Ctrl+N from Preset Picker also opens create form, and Esc cancels cleanly back to picker
		wfModal.handleKey("p");
		assert.equal(wfModal.getViewMode(), "pick-preset");
		wfModal.handleKey("\x0e"); // Ctrl+N
		assert.equal(presetsModal.isOpen(), true);
		presetsModal.handleInput("\x1b"); // Esc cancels
		assert.equal(presetsModal.isOpen(), false);
		assert.equal(wfModal.getViewMode(), "pick-preset");
	} finally {
		rmSync(tmpDir, { recursive: true, force: true });
	}
});

test("WorkflowRuntimeManager dispatches actionable Org Kanban cards in parallel and syncs card status to disk", async () => {
	const tmpDir = mkdtempSync(join(tmpdir(), "lazypi-kanban-dispatch-"));
	try {
		const orgFile = join(tmpDir, "tasks.org");
		writeFileSync(
			orgFile,
			[
				"#+TODO: TODO NEXT IN-PROGRESS WAIT | DONE",
				"* TODO Implement API",
				":PROPERTIES:",
				":ID: K-API",
				":END:",
				"* NEXT Write integration tests",
				":PROPERTIES:",
				":ID: K-TESTS",
				":END:",
				"* IN-PROGRESS Fix flaky worker",
				":PROPERTIES:",
				":ID: K-FLAKY",
				":END:",
				"* WAIT Blocked on upstream",
				":PROPERTIES:",
				":ID: K-WAIT",
				":END:",
				"* DONE Already shipped",
				":PROPERTIES:",
				":ID: K-DONE",
				":END:",
				"",
			].join("\n"),
			"utf8",
		);

		let inFlight = 0;
		let peakInFlight = 0;
		const dispatchedPrompts: string[] = [];

		const manager = new WorkflowRuntimeManager({
			getCwd: () => tmpDir,
			getOrgAgendaFiles: () => [orgFile],
			runAgentPrompt: async ({ prompt }) => {
				dispatchedPrompts.push(prompt);
				inFlight++;
				peakInFlight = Math.max(peakInFlight, inFlight);
				await new Promise((r) => setTimeout(r, 15));
				inFlight--;
				if (prompt.includes("K-FLAKY")) {
					throw new Error("worker failed on K-FLAKY");
				}
				return { output: "completed: " + prompt.split("\n")[0], costUsd: 0.01 };
			},
		});

		const tpl = manager.findTemplateByQuery("org-kanban-dispatch");
		assert.ok(tpl, "org-kanban-dispatch built-in template must exist");

		manager.startTemplate(tpl!, "Ship sprint cards");
		for (let i = 0; i < 80; i++) {
			if (manager.getRuns()[0]?.status === "completed") break;
			await new Promise((r) => setTimeout(r, 15));
		}

		const run = manager.getRuns()[0]!;
		assert.equal(run.status, "completed");
		assert.deepEqual(Object.keys(run.nodes).sort(), [
			"card-K-API",
			"card-K-FLAKY",
			"card-K-TESTS",
			"kanban-summary",
		]);
		assert.equal(run.nodes["card-K-API"]?.status, "completed");
		assert.equal(run.nodes["card-K-TESTS"]?.status, "completed");
		assert.equal(run.nodes["card-K-FLAKY"]?.status, "failed");
		assert.equal(run.nodes["kanban-summary"]?.status, "completed");
		assert.ok(peakInFlight >= 2, "expected parallel card execution, peak was " + peakInFlight);

		const summaryPrompt = dispatchedPrompts.find((p) => p.includes("kanban-summary"));
		assert.ok(summaryPrompt?.includes("card-K-API"));
		assert.ok(summaryPrompt?.includes("card-K-TESTS"));

		const updatedOrg = readFileSync(orgFile, "utf8");
		assert.match(updatedOrg, /^\* DONE Implement API$/m);
		assert.match(updatedOrg, /^\* DONE Write integration tests$/m);
		assert.match(updatedOrg, /^\* WAIT Fix flaky worker$/m);
		assert.match(updatedOrg, /^\* WAIT Blocked on upstream$/m);
		assert.match(updatedOrg, /^\* DONE Already shipped$/m);

		manager.dispose();
	} finally {
		rmSync(tmpDir, { recursive: true, force: true });
	}
});

test("WorkflowRuntimeManager org-kanban-dispatch falls back to template cards when no actionable cards exist and caps at 6 cards", async () => {
	const tmpDir = mkdtempSync(join(tmpdir(), "lazypi-kanban-edge-"));
	try {
		const waitOnlyFile = join(tmpDir, "wait-only.org");
		const waitOnlyContent = "* WAIT test\n* DONE finished\n";
		writeFileSync(waitOnlyFile, waitOnlyContent, "utf8");

		const manager1 = new WorkflowRuntimeManager({
			getCwd: () => tmpDir,
			getOrgAgendaFiles: () => [waitOnlyFile],
			runAgentPrompt: async () => ({ output: "ok" }),
		});
		const tpl = manager1.findTemplateByQuery("org-kanban-dispatch")!;
		manager1.startTemplate(tpl, "Fallback test");
		for (let i = 0; i < 60; i++) {
			if (manager1.getRuns()[0]?.status === "completed") break;
			await new Promise((r) => setTimeout(r, 15));
		}
		const fallbackRun = manager1.getRuns()[0]!;
		assert.equal(fallbackRun.status, "completed");
		assert.deepEqual(Object.keys(fallbackRun.nodes).sort(), [
			"card-CARD-1",
			"card-CARD-2",
			"kanban-summary",
		]);
		assert.equal(readFileSync(waitOnlyFile, "utf8"), waitOnlyContent);
		manager1.dispose();

		const manyCardsFile = join(tmpDir, "many.org");
		const manyLines = ["#+TODO: TODO IN-PROGRESS WAIT | DONE"];
		for (let i = 1; i <= 8; i++) {
			manyLines.push("* TODO Task " + i, ":PROPERTIES:", ":ID: C-" + i, ":END:");
		}
		writeFileSync(manyCardsFile, manyLines.join("\n") + "\n", "utf8");

		const manager2 = new WorkflowRuntimeManager({
			getCwd: () => tmpDir,
			getOrgAgendaFiles: () => [manyCardsFile],
			runAgentPrompt: async () => ({ output: "done" }),
		});
		manager2.startTemplate(tpl, "Cap test");
		for (let i = 0; i < 80; i++) {
			if (manager2.getRuns()[0]?.status === "completed") break;
			await new Promise((r) => setTimeout(r, 15));
		}
		const cappedRun = manager2.getRuns()[0]!;
		assert.equal(cappedRun.status, "completed");
		assert.equal(Object.keys(cappedRun.nodes).length, 7);
		assert.ok(cappedRun.nodes["card-C-6"]);
		assert.equal(cappedRun.nodes["card-C-7"], undefined);
		assert.equal(cappedRun.nodes["card-C-8"], undefined);
		const updatedMany = readFileSync(manyCardsFile, "utf8");
		assert.match(updatedMany, /^\* DONE Task 6$/m);
		assert.match(updatedMany, /^\* TODO Task 7$/m);
		assert.match(updatedMany, /^\* TODO Task 8$/m);
		manager2.dispose();
	} finally {
		rmSync(tmpDir, { recursive: true, force: true });
	}
});
