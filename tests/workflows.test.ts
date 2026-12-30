import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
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
import { WorkflowsModalController } from "../extensions/lazypi/workflows-view.ts";
import { parseVerdictFromOutput, WorkflowRuntimeManager } from "../extensions/lazypi/workflows-runtime.ts";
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

	// Switch to Templates tab via Tab and launch template with Enter
	modal.handleKey("Tab");
	assert.equal(modal.getActiveTab(), "templates");
	const tplLines = modal.render(width, height);
	assert.equal(tplLines.length, height);
	modal.handleKey("Enter");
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

	// Render Templates tab with offset and click second template row to select it, then click again to launch
	modal.render(80, 20, { xOffset: 4, yOffset: 2 });
	// contentStartY = yOffset + 3 = 5; row 0 is y=5, row 1 is y=6
	assert.equal(modal.handleClick(10, 6), true);
	assert.equal(modal.getSelectedTemplate()?.topology, "hub-and-spoke");
	assert.equal(launchedGoal, undefined);
	assert.equal(modal.handleClick(10, 6), true);
	assert.equal(launchedGoal?.id, "tpl-hub-and-spoke");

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
});
