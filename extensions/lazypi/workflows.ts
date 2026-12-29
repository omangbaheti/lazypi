import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { resolveAgentDir } from "./persistence.ts";

// ============================================================================
// 1. Ralph-Style Autonomous Iteration Loop
// ============================================================================

export type IterationLoopStatus =
	| "idle"
	| "running"
	| "completed"
	| "max_iterations"
	| "budget_cap"
	| "timeout"
	| "consecutive_failures"
	| "cancelled"
	| "failed";

export interface IterationLoopConfig {
	id: string;
	name: string;
	goal: string;
	maxIterations: number;
	budgetCapUsd?: number;
	maxDurationMs?: number;
	freshContextHandoff: boolean;
	stopOnConsecutiveFailures?: number;
	preset?: string;
	model?: string;
	thinking?: string;
	maxHandoffChars?: number;
}

export interface IterationExecutionContext {
	iteration: number;
	goal: string;
	handoffDigest: string;
	signal: AbortSignal;
}

export interface IterationExecutionResult {
	output: string;
	costUsd?: number;
	summary?: string;
	modifiedFiles?: string[];
}

export interface VerificationContext {
	iteration: number;
	output: string;
	signal: AbortSignal;
}

export interface VerificationResult {
	passed: boolean;
	summary: string;
	exitCode?: number;
}

export interface IterationRecord {
	iteration: number;
	startedAt: number;
	finishedAt: number;
	durationMs: number;
	output: string;
	summary?: string;
	modifiedFiles?: string[];
	costUsd: number;
	verification?: VerificationResult;
	error?: string;
	handoffDigest?: string;
}

export interface IterationLoopState {
	config: IterationLoopConfig;
	status: IterationLoopStatus;
	currentIteration: number;
	totalCostUsd: number;
	consecutiveFailures: number;
	startedAt?: number;
	finishedAt?: number;
	stopReason?: string;
	handoffDigest: string;
	records: IterationRecord[];
}

export interface IterationLoopRunnerOptions {
	config: IterationLoopConfig;
	runIteration: (ctx: IterationExecutionContext) => Promise<IterationExecutionResult>;
	verify: (ctx: VerificationContext) => Promise<VerificationResult>;
	onUpdate?: (state: IterationLoopState) => void;
	now?: () => number;
}

const DEFAULT_MAX_HANDOFF_CHARS = 1800;

export function buildFreshContextHandoff(
	goal: string,
	records: IterationRecord[],
	maxChars = DEFAULT_MAX_HANDOFF_CHARS,
): string {
	if (records.length === 0) return "";
	if (typeof maxChars !== "number" || !Number.isFinite(maxChars) || maxChars <= 0) return "";
	const limit = Math.floor(maxChars);
	if (limit <= 0) return "";
	const latest = records[records.length - 1];
	const allModified = Array.from(
		new Set(records.flatMap((r) => r.modifiedFiles ?? [])),
	);
	const parts: string[] = [
		`[Handoff after iteration ${latest.iteration}]`,
		`Goal: ${goal}`,
	];
	if (latest.summary) {
		parts.push(`Last summary: ${latest.summary}`);
	}
	if (latest.verification) {
		const codePart =
			latest.verification.exitCode !== undefined
				? ` (exit ${latest.verification.exitCode})`
				: "";
		parts.push(
			`Verification: ${latest.verification.passed ? "PASSED" : "FAILED"}${codePart} - ${latest.verification.summary}`,
		);
	} else if (latest.error) {
		parts.push(`Last error: ${latest.error}`);
	}
	if (allModified.length > 0) {
		parts.push(`Modified files: ${allModified.slice(0, 20).join(", ")}`);
	}
	if (latest.output) {
		const trimmed = latest.output.trim();
		if (trimmed) {
			parts.push(`Last output excerpt: ${trimmed.slice(0, 500)}`);
		}
	}
	const combined = parts.join("\n");
	if (combined.length <= limit) return combined;
	const suffix = "...[truncated]";
	if (limit <= suffix.length) {
		return combined.slice(0, limit);
	}
	const budget = limit - suffix.length;
	return `${combined.slice(0, budget)}${suffix}`;
}

export class IterationLoopRunner {
	private readonly config: IterationLoopConfig;
	private readonly runIterationFn: IterationLoopRunnerOptions["runIteration"];
	private readonly verifyFn: IterationLoopRunnerOptions["verify"];
	private readonly onUpdate?: (state: IterationLoopState) => void;
	private readonly now: () => number;
	private abortController: AbortController | null = null;
	private running = false;
	private state: IterationLoopState;

	constructor(options: IterationLoopRunnerOptions) {
		this.config = { ...options.config };
		this.runIterationFn = options.runIteration;
		this.verifyFn = options.verify;
		this.onUpdate = options.onUpdate;
		this.now = options.now ?? (() => Date.now());
		this.state = {
			config: { ...this.config },
			status: "idle",
			currentIteration: 0,
			totalCostUsd: 0,
			consecutiveFailures: 0,
			handoffDigest: "",
			records: [],
		};
	}

	getState(): IterationLoopState {
		return {
			...this.state,
			config: { ...this.state.config },
			records: this.state.records.map((r) => ({
				...r,
				modifiedFiles: r.modifiedFiles ? [...r.modifiedFiles] : undefined,
				verification: r.verification ? { ...r.verification } : undefined,
			})),
		};
	}

	cancel(): void {
		this.abortController?.abort();
	}

	private emit(): void {
		this.onUpdate?.(this.getState());
	}

	async run(opts?: { signal?: AbortSignal }): Promise<IterationLoopState> {
		if (this.running) {
			throw new Error("IterationLoopRunner is already running");
		}
		this.running = true;

		const ac = new AbortController();
		this.abortController = ac;
		let timedOut = false;
		let timeoutHandle: ReturnType<typeof setTimeout> | undefined;
		const onExternalAbort = () => ac.abort();
		if (opts?.signal) {
			if (opts.signal.aborted) {
				ac.abort();
			} else {
				opts.signal.addEventListener("abort", onExternalAbort, { once: true });
			}
		}

		const startedAt = this.now();
		this.state = {
			config: { ...this.config },
			status: "running",
			currentIteration: 0,
			totalCostUsd: 0,
			consecutiveFailures: 0,
			startedAt,
			handoffDigest: "",
			records: [],
		};
		this.emit();

		const maxIterations =
			typeof this.config.maxIterations === "number" && Number.isFinite(this.config.maxIterations)
				? Math.max(0, Math.floor(this.config.maxIterations))
				: 0;
		const budgetCapUsd =
			typeof this.config.budgetCapUsd === "number" &&
			Number.isFinite(this.config.budgetCapUsd) &&
			this.config.budgetCapUsd >= 0
				? this.config.budgetCapUsd
				: undefined;
		const maxDurationMs =
			typeof this.config.maxDurationMs === "number" &&
			Number.isFinite(this.config.maxDurationMs) &&
			this.config.maxDurationMs >= 0
				? this.config.maxDurationMs
				: undefined;

		if (maxDurationMs !== undefined && !ac.signal.aborted) {
			timeoutHandle = setTimeout(() => {
				timedOut = true;
				ac.abort();
			}, maxDurationMs);
			timeoutHandle.unref?.();
		}

		try {
			if (ac.signal.aborted) {
				return this.finish(
					timedOut ? "timeout" : "cancelled",
					timedOut ? `Exceeded maxDurationMs (${maxDurationMs}ms)` : "Cancelled before start",
				);
			}
			if (maxIterations === 0) {
				return this.finish("max_iterations", "Reached maxIterations (0)");
			}

			for (let iteration = 1; iteration <= maxIterations; iteration++) {
				if (ac.signal.aborted) {
					return this.finish(
						timedOut ? "timeout" : "cancelled",
						timedOut ? `Exceeded maxDurationMs (${maxDurationMs}ms)` : "Cancelled by abort signal",
					);
				}
				if (maxDurationMs !== undefined && this.now() - startedAt >= maxDurationMs) {
					return this.finish("timeout", `Exceeded maxDurationMs (${maxDurationMs}ms)`);
				}
				if (budgetCapUsd !== undefined && this.state.totalCostUsd >= budgetCapUsd) {
					return this.finish("budget_cap", `Reached budgetCapUsd (${budgetCapUsd.toFixed(4)})`);
				}

				this.state.currentIteration = iteration;
				const handoffDigest = this.config.freshContextHandoff
					? this.state.handoffDigest
					: "";
				this.emit();

				const iterStart = this.now();
				let execResult: IterationExecutionResult | undefined;
				let verification: VerificationResult | undefined;
				let iterError: string | undefined;

				try {
					execResult = await this.runIterationFn({
						iteration,
						goal: this.config.goal,
						handoffDigest,
						signal: ac.signal,
					});
				} catch (err) {
					iterError = ac.signal.aborted
						? timedOut
							? `Exceeded maxDurationMs (${maxDurationMs}ms)`
							: "Cancelled during iteration"
						: err instanceof Error
							? err.message
							: String(err);
				}

				const rawCost = execResult?.costUsd;
				const costUsd =
					typeof rawCost === "number" && Number.isFinite(rawCost) && rawCost >= 0
						? rawCost
						: 0;
				this.state.totalCostUsd += costUsd;

				if (!iterError && !ac.signal.aborted) {
					try {
						verification = await this.verifyFn({
							iteration,
							output: execResult?.output ?? "",
							signal: ac.signal,
						});
					} catch (err) {
						iterError = ac.signal.aborted
							? timedOut
								? `Exceeded maxDurationMs (${maxDurationMs}ms)`
								: "Cancelled during verification"
							: err instanceof Error
								? err.message
								: String(err);
					}
				}

				const iterEnd = this.now();
				const record: IterationRecord = {
					iteration,
					startedAt: iterStart,
					finishedAt: iterEnd,
					durationMs: Math.max(0, iterEnd - iterStart),
					output: execResult?.output ?? "",
					summary: execResult?.summary,
					modifiedFiles: execResult?.modifiedFiles,
					costUsd,
					verification,
					error: iterError,
					handoffDigest: handoffDigest || undefined,
				};
				this.state.records.push(record);

				if (this.config.freshContextHandoff) {
					this.state.handoffDigest = buildFreshContextHandoff(
						this.config.goal,
						this.state.records,
						this.config.maxHandoffChars ?? DEFAULT_MAX_HANDOFF_CHARS,
					);
				}

				if (ac.signal.aborted) {
					return this.finish(
						timedOut ? "timeout" : "cancelled",
						timedOut ? `Exceeded maxDurationMs (${maxDurationMs}ms)` : "Cancelled by abort signal",
					);
				}

				if (verification?.passed) {
					this.state.consecutiveFailures = 0;
					return this.finish("completed", verification.summary || "Verification passed");
				}

				this.state.consecutiveFailures += 1;
				this.emit();

				if (
					this.config.stopOnConsecutiveFailures !== undefined &&
					this.config.stopOnConsecutiveFailures > 0 &&
					this.state.consecutiveFailures >= this.config.stopOnConsecutiveFailures
				) {
					return this.finish(
						"consecutive_failures",
						`Stopped after ${this.state.consecutiveFailures} consecutive failures`,
					);
				}

				if (budgetCapUsd !== undefined && this.state.totalCostUsd >= budgetCapUsd) {
					return this.finish("budget_cap", `Reached budgetCapUsd (${budgetCapUsd.toFixed(4)})`);
				}

				if (maxDurationMs !== undefined && this.now() - startedAt >= maxDurationMs) {
					return this.finish("timeout", `Exceeded maxDurationMs (${maxDurationMs}ms)`);
				}
			}

			return this.finish(
				"max_iterations",
				`Reached maxIterations (${maxIterations}) without passing verification`,
			);
		} finally {
			if (timeoutHandle !== undefined) {
				clearTimeout(timeoutHandle);
			}
			if (opts?.signal) {
				opts.signal.removeEventListener("abort", onExternalAbort);
			}
			this.abortController = null;
			this.running = false;
		}
	}

	private finish(status: IterationLoopStatus, stopReason: string): IterationLoopState {
		this.state.status = status;
		this.state.stopReason = stopReason;
		this.state.finishedAt = this.now();
		this.emit();
		return this.getState();
	}
}

// ============================================================================
// 2. Multi-Agent Topologies & Software Factory DAG
// ============================================================================

export type TopologyKind =
	| "software-factory"
	| "hub-and-spoke"
	| "pipeline"
	| "fan-out-fan-in"
	| "builder-reviewer"
	| "org-kanban-dispatch"
	| "custom";

export type WorkflowNodeStatus =
	| "pending"
	| "running"
	| "completed"
	| "failed"
	| "skipped"
	| "cancelled";

export type WorkflowRunStatus =
	| "idle"
	| "running"
	| "paused"
	| "completed"
	| "failed"
	| "cancelled";

export type NodeVerdict = "approved" | "changes_requested" | "passed" | "failed";

export type KanbanCardStatus = "TODO" | "IN-PROGRESS" | "DONE" | "WAIT";

export interface KanbanCard {
	id: string;
	title: string;
	status: KanbanCardStatus | string;
}

export interface WorkflowNodeDef {
	id: string;
	name: string;
	role?: string;
	preset?: string;
	prompt?: string;
	dependsOn: string[];
	continueOnError?: boolean;
	maxRetries?: number;
	retryTargetNodeId?: string;
	maxLoopRounds?: number;
	metadata?: Record<string, unknown>;
}

export interface WorkflowDefinition {
	id: string;
	name: string;
	description?: string;
	topology: TopologyKind;
	maxConcurrency?: number;
	nodes: WorkflowNodeDef[];
	createdAt?: number;
	updatedAt?: number;
}

export interface WorkflowNodeState {
	id: string;
	name: string;
	role?: string;
	preset?: string;
	dependsOn: string[];
	status: WorkflowNodeStatus;
	startedAt?: number;
	finishedAt?: number;
	durationMs?: number;
	costUsd: number;
	retries: number;
	output?: string;
	error?: string;
	verdict?: NodeVerdict;
	metadata?: Record<string, unknown>;
}

export interface WorkflowRunState {
	runId: string;
	workflowId: string;
	name: string;
	topology: TopologyKind;
	status: WorkflowRunStatus;
	startedAt?: number;
	finishedAt?: number;
	totalCostUsd: number;
	rounds: number;
	nodes: Record<string, WorkflowNodeState>;
	nodeOrder: string[];
	error?: string;
}

export interface DagValidationResult {
	valid: boolean;
	errors: string[];
	topologicalOrder: string[];
}

export function validateWorkflowDag(def: WorkflowDefinition): DagValidationResult {
	const errors: string[] = [];
	const nodeMap = new Map<string, WorkflowNodeDef>();

	for (const node of def.nodes) {
		if (!node.id || !node.id.trim()) {
			errors.push("Node has empty id");
			continue;
		}
		if (nodeMap.has(node.id)) {
			errors.push(`Duplicate node id: "${node.id}"`);
			continue;
		}
		nodeMap.set(node.id, node);
	}

	const inDegree = new Map<string, number>();
	const dependents = new Map<string, string[]>();
	for (const id of nodeMap.keys()) {
		inDegree.set(id, 0);
		dependents.set(id, []);
	}

	for (const node of nodeMap.values()) {
		for (const dep of node.dependsOn) {
			if (dep === node.id) {
				errors.push(`Node "${node.id}" cannot depend on itself`);
				continue;
			}
			if (!nodeMap.has(dep)) {
				errors.push(`Node "${node.id}" references missing dependency "${dep}"`);
				continue;
			}
			dependents.get(dep)!.push(node.id);
			inDegree.set(node.id, (inDegree.get(node.id) ?? 0) + 1);
		}
		if (node.retryTargetNodeId && !nodeMap.has(node.retryTargetNodeId)) {
			errors.push(
				`Node "${node.id}" references missing retryTargetNodeId "${node.retryTargetNodeId}"`,
			);
		}
	}

	// Kahn's algorithm for cycle detection + topological order
	const queue: string[] = [];
	for (const [id, deg] of inDegree.entries()) {
		if (deg === 0) queue.push(id);
	}

	const topologicalOrder: string[] = [];
	while (queue.length > 0) {
		const current = queue.shift()!;
		topologicalOrder.push(current);
		for (const next of dependents.get(current) ?? []) {
			const nextDeg = (inDegree.get(next) ?? 0) - 1;
			inDegree.set(next, nextDeg);
			if (nextDeg === 0) queue.push(next);
		}
	}

	if (topologicalOrder.length !== nodeMap.size) {
		const inCycle = Array.from(nodeMap.keys()).filter(
			(id) => !topologicalOrder.includes(id),
		);
		errors.push(`Cyclic dependency detected involving: ${inCycle.join(", ")}`);
	}

	// Verify every retryTargetNodeId is an ancestor of node.id (or node.id itself)
	const collectAncestors = (startId: string): Set<string> => {
		const ancestors = new Set<string>([startId]);
		const stack = [...(nodeMap.get(startId)?.dependsOn ?? [])];
		while (stack.length > 0) {
			const cur = stack.pop()!;
			if (ancestors.has(cur) || !nodeMap.has(cur)) continue;
			ancestors.add(cur);
			for (const dep of nodeMap.get(cur)?.dependsOn ?? []) {
				stack.push(dep);
			}
		}
		return ancestors;
	};

	for (const node of nodeMap.values()) {
		if (node.retryTargetNodeId && nodeMap.has(node.retryTargetNodeId)) {
			const ancestors = collectAncestors(node.id);
			if (!ancestors.has(node.retryTargetNodeId)) {
				errors.push(
					`Node "${node.id}" has retryTargetNodeId "${node.retryTargetNodeId}" which is not an ancestor of "${node.id}"`,
				);
			}
		}
	}

	return {
		valid: errors.length === 0,
		errors,
		topologicalOrder: errors.length === 0 ? topologicalOrder : [],
	};
}

export interface TopologyTemplateOptions {
	id?: string;
	name?: string;
	maxConcurrency?: number;
	maxRounds?: number;
	workerCount?: number;
	stages?: string[];
	targets?: string[];
	cards?: KanbanCard[];
}

export function createTopologyTemplate(
	kind: TopologyKind,
	options: TopologyTemplateOptions = {},
): WorkflowDefinition {
	const maxRounds = options.maxRounds ?? 2;
	const maxConcurrency = options.maxConcurrency ?? 4;

	switch (kind) {
		case "software-factory":
			return {
				id: options.id ?? "tpl-software-factory",
				name: options.name ?? "Software Factory",
				description:
					"spec -> worktree-impl -> verify -> adversarial-review -> merge-ready with bounded retry loops",
				topology: "software-factory",
				maxConcurrency,
				nodes: [
					{
						id: "spec",
						name: "Specification",
						role: "architect",
						dependsOn: [],
					},
					{
						id: "worktree-impl",
						name: "Worktree Implementation",
						role: "builder",
						dependsOn: ["spec"],
					},
					{
						id: "verify",
						name: "Verification Suite",
						role: "verifier",
						dependsOn: ["worktree-impl"],
						retryTargetNodeId: "worktree-impl",
						maxLoopRounds: maxRounds,
					},
					{
						id: "adversarial-review",
						name: "Adversarial Review",
						role: "reviewer",
						dependsOn: ["verify"],
						retryTargetNodeId: "worktree-impl",
						maxLoopRounds: maxRounds,
					},
					{
						id: "merge-ready",
						name: "Merge Ready",
						role: "integrator",
						dependsOn: ["adversarial-review"],
					},
				],
			};

		case "hub-and-spoke": {
			const count = Math.max(1, options.workerCount ?? 3);
			const workerIds: string[] = [];
			const workerNodes: WorkflowNodeDef[] = [];
			for (let i = 1; i <= count; i++) {
				const wid = `worker-${i}`;
				workerIds.push(wid);
				workerNodes.push({
					id: wid,
					name: `Worker ${i}`,
					role: "worker",
					dependsOn: ["coordinator"],
				});
			}
			return {
				id: options.id ?? "tpl-hub-and-spoke",
				name: options.name ?? "Hub & Spoke",
				description: "Coordinator dispatches N parallel workers and synthesizes results",
				topology: "hub-and-spoke",
				maxConcurrency,
				nodes: [
					{
						id: "coordinator",
						name: "Coordinator",
						role: "coordinator",
						dependsOn: [],
					},
					...workerNodes,
					{
						id: "synthesis",
						name: "Coordinator Synthesis",
						role: "coordinator",
						dependsOn: workerIds,
					},
				],
			};
		}

		case "pipeline": {
			const stages =
				options.stages && options.stages.length > 0
					? options.stages
					: ["ingest", "implement", "verify", "release"];
			const nodes: WorkflowNodeDef[] = stages.map((stage, idx) => ({
				id: stage,
				name: stage.charAt(0).toUpperCase() + stage.slice(1),
				role: "stage",
				dependsOn: idx === 0 ? [] : [stages[idx - 1]],
			}));
			return {
				id: options.id ?? "tpl-pipeline",
				name: options.name ?? "Sequential Pipeline",
				description: "Sequential multi-stage execution pipeline",
				topology: "pipeline",
				maxConcurrency: 1,
				nodes,
			};
		}

		case "fan-out-fan-in": {
			const targets =
				options.targets && options.targets.length > 0
					? options.targets
					: ["target-1", "target-2", "target-3"];
			const mapIds: string[] = [];
			const mapNodes: WorkflowNodeDef[] = targets.map((t, i) => {
				const id = `map-${i + 1}`;
				mapIds.push(id);
				return {
					id,
					name: `Map: ${t}`,
					role: "mapper",
					dependsOn: [],
					metadata: { target: t },
				};
			});
			return {
				id: options.id ?? "tpl-fan-out-fan-in",
				name: options.name ?? "Fan-Out / Fan-In",
				description: "Parallel map across targets followed by a reducer/aggregator",
				topology: "fan-out-fan-in",
				maxConcurrency,
				nodes: [
					...mapNodes,
					{
						id: "reduce",
						name: "Reduce / Aggregate",
						role: "reducer",
						dependsOn: mapIds,
					},
				],
			};
		}

		case "builder-reviewer":
			return {
				id: options.id ?? "tpl-builder-reviewer",
				name: options.name ?? "Builder <-> Reviewer",
				description: "Builder and reviewer loop until approved or maxRounds reached",
				topology: "builder-reviewer",
				maxConcurrency: 1,
				nodes: [
					{
						id: "builder",
						name: "Builder",
						role: "builder",
						dependsOn: [],
					},
					{
						id: "reviewer",
						name: "Reviewer",
						role: "reviewer",
						dependsOn: ["builder"],
						retryTargetNodeId: "builder",
						maxLoopRounds: options.maxRounds ?? 3,
					},
				],
			};

		case "org-kanban-dispatch": {
			const cards: KanbanCard[] =
				options.cards && options.cards.length > 0
					? options.cards
					: [
							{ id: "CARD-1", title: "Implement feature", status: "TODO" },
							{ id: "CARD-2", title: "Write tests", status: "TODO" },
						];
			const cardNodeIds: string[] = [];
			const cardNodes: WorkflowNodeDef[] = cards.map((card) => {
				const id = `card-${card.id}`;
				cardNodeIds.push(id);
				return {
					id,
					name: `${card.id}: ${card.title}`,
					role: "kanban-worker",
					dependsOn: [],
					continueOnError: true,
					metadata: {
						cardId: card.id,
						cardTitle: card.title,
						initialStatus: card.status,
					},
				};
			});
			return {
				id: options.id ?? "tpl-org-kanban-dispatch",
				name: options.name ?? "Org Kanban Dispatch",
				description: "Dispatches parallel workers for Kanban cards and tracks card status",
				topology: "org-kanban-dispatch",
				maxConcurrency,
				nodes: [
					...cardNodes,
					{
						id: "kanban-summary",
						name: "Dispatch Summary",
						role: "coordinator",
						dependsOn: cardNodeIds,
					},
				],
			};
		}
		case "custom": {
			return {
				id: options.id ?? "tpl-custom",
				name: options.name ?? "Custom Topology",
				description: "User-defined DAG topology with parallel branches, joins, and retry loops",
				topology: "custom",
				maxConcurrency: options.maxConcurrency ?? 4,
				nodes: [
					{
						id: "plan",
						name: "Plan",
						role: "planner",
						dependsOn: [],
					},
					{
						id: "execute",
						name: "Execute",
						role: "builder",
						dependsOn: ["plan"],
					},
				],
			};
		}
	}
}

export interface NodeExecutionContext {
	node: WorkflowNodeDef;
	upstreamOutputs: Record<string, string>;
	round: number;
	loopRound?: number;
	feedback?: string;
	priorLoopOutput?: string;
	signal: AbortSignal;
}

export interface NodeExecutionResult {
	output: string;
	costUsd?: number;
	verdict?: NodeVerdict;
}

export interface WorkflowDagRunnerOptions {
	definition: WorkflowDefinition;
	runId?: string;
	executeNode: (ctx: NodeExecutionContext) => Promise<NodeExecutionResult>;
	onUpdate?: (state: WorkflowRunState) => void;
	onCardStatusChange?: (
		cardId: string,
		newStatus: "IN-PROGRESS" | "DONE" | "WAIT",
	) => void | Promise<void>;
	now?: () => number;
}

export class WorkflowDagRunner {
	private readonly definition: WorkflowDefinition;
	private readonly executeNodeFn: WorkflowDagRunnerOptions["executeNode"];
	private readonly onUpdate?: (state: WorkflowRunState) => void;
	private readonly onCardStatusChange?: WorkflowDagRunnerOptions["onCardStatusChange"];
	private readonly now: () => number;
	private readonly nodeMap = new Map<string, WorkflowNodeDef>();
	private readonly dependents = new Map<string, string[]>();
	private state: WorkflowRunState;
	private abortController: AbortController | null = null;
	private paused = false;
	private resumeResolvers: Array<() => void> = [];

	constructor(options: WorkflowDagRunnerOptions) {
		const validation = validateWorkflowDag(options.definition);
		if (!validation.valid) {
			throw new Error(`Invalid workflow DAG: ${validation.errors.join("; ")}`);
		}

		this.definition = {
			...options.definition,
			nodes: options.definition.nodes.map((n) => ({
				...n,
				dependsOn: [...n.dependsOn],
				metadata: n.metadata ? { ...n.metadata } : undefined,
			})),
		};
		this.executeNodeFn = options.executeNode;
		this.onUpdate = options.onUpdate;
		this.onCardStatusChange = options.onCardStatusChange;
		this.now = options.now ?? (() => Date.now());

		for (const node of this.definition.nodes) {
			this.nodeMap.set(node.id, node);
			this.dependents.set(node.id, []);
		}
		for (const node of this.definition.nodes) {
			for (const dep of node.dependsOn) {
				this.dependents.get(dep)!.push(node.id);
			}
		}

		const nodes: Record<string, WorkflowNodeState> = {};
		for (const id of validation.topologicalOrder) {
			const def = this.nodeMap.get(id)!;
			nodes[id] = {
				id: def.id,
				name: def.name,
				role: def.role,
				preset: def.preset,
				dependsOn: [...def.dependsOn],
				status: "pending",
				costUsd: 0,
				retries: 0,
				metadata: def.metadata ? { ...def.metadata } : undefined,
			};
		}

		this.state = {
			runId: options.runId ?? `run-${this.definition.id}-${this.now()}`,
			workflowId: this.definition.id,
			name: this.definition.name,
			topology: this.definition.topology,
			status: "idle",
			totalCostUsd: 0,
			rounds: 1,
			nodes,
			nodeOrder: validation.topologicalOrder,
		};
	}

	getState(): WorkflowRunState {
		const nodesCopy: Record<string, WorkflowNodeState> = {};
		for (const [id, ns] of Object.entries(this.state.nodes)) {
			nodesCopy[id] = {
				...ns,
				dependsOn: [...ns.dependsOn],
				metadata: ns.metadata ? { ...ns.metadata } : undefined,
			};
		}
		return {
			...this.state,
			nodes: nodesCopy,
			nodeOrder: [...this.state.nodeOrder],
		};
	}

	pause(): void {
		if (this.state.status === "running") {
			this.paused = true;
			this.state.status = "paused";
			this.emit();
		}
	}

	resume(): void {
		if (this.paused) {
			this.paused = false;
			if (this.state.status === "paused") {
				this.state.status = "running";
				this.emit();
			}
			const resolvers = this.resumeResolvers.splice(0);
			for (const resolve of resolvers) resolve();
		}
	}

	cancel(): void {
		this.abortController?.abort();
		if (this.paused) {
			this.paused = false;
			const resolvers = this.resumeResolvers.splice(0);
			for (const resolve of resolvers) resolve();
		}
	}

	private emit(): void {
		this.onUpdate?.(this.getState());
	}

	private async waitIfPaused(signal: AbortSignal): Promise<void> {
		while (this.paused && !signal.aborted) {
			await new Promise<void>((resolve) => {
				const onAbort = () => resolve();
				signal.addEventListener("abort", onAbort, { once: true });
				this.resumeResolvers.push(() => {
					signal.removeEventListener("abort", onAbort);
					resolve();
				});
			});
		}
	}

	private collectDownstream(startId: string): Set<string> {
		const visited = new Set<string>();
		const queue = [...(this.dependents.get(startId) ?? [])];
		while (queue.length > 0) {
			const id = queue.shift()!;
			if (visited.has(id)) continue;
			visited.add(id);
			for (const next of this.dependents.get(id) ?? []) {
				queue.push(next);
			}
		}
		return visited;
	}

	private resetLoopSubgraph(targetId: string): void {
		const toReset = new Set<string>([targetId, ...this.collectDownstream(targetId)]);
		for (const id of toReset) {
			const ns = this.state.nodes[id];
			if (!ns || ns.status === "running") continue;
			ns.status = "pending";
			ns.startedAt = undefined;
			ns.finishedAt = undefined;
			ns.durationMs = undefined;
			ns.error = undefined;
			ns.verdict = undefined;
		}
	}

	private async safeCardStatusChange(
		cardId: string | undefined,
		newStatus: "IN-PROGRESS" | "DONE" | "WAIT",
	): Promise<void> {
		if (!cardId || !this.onCardStatusChange) return;
		try {
			await this.onCardStatusChange(cardId, newStatus);
		} catch {
			// Isolate callback failures so sibling nodes and Promise.race never crash
		}
	}

	async run(opts?: { signal?: AbortSignal }): Promise<WorkflowRunState> {
		const ac = new AbortController();
		this.abortController = ac;
		const onExternalAbort = () => this.cancel();
		if (opts?.signal) {
			if (opts.signal.aborted) {
				ac.abort();
			} else {
				opts.signal.addEventListener("abort", onExternalAbort, { once: true });
			}
		}

		const maxConcurrency = Math.max(1, this.definition.maxConcurrency ?? 4);
		this.paused = false;
		this.state.status = "running";
		this.state.startedAt = this.now();
		this.state.finishedAt = undefined;
		this.state.error = undefined;
		this.state.totalCostUsd = 0;
		this.state.rounds = 1;
		for (const ns of Object.values(this.state.nodes)) {
			ns.status = "pending";
			ns.startedAt = undefined;
			ns.finishedAt = undefined;
			ns.durationMs = undefined;
			ns.costUsd = 0;
			ns.retries = 0;
			ns.output = undefined;
			ns.error = undefined;
			ns.verdict = undefined;
		}
		this.emit();

		const inFlight = new Set<Promise<void>>();
		const inFlightByNode = new Map<string, Promise<void>>();
		const resetBlockedNodes = new Set<string>();
		const loopCounts = new Map<string, number>();
		const loopFeedback = new Map<
			string,
			{ feedback: string; priorLoopOutput: string; loopRound: number }
		>();

		const skipDownstreamOf = (failedId: string) => {
			for (const downId of this.collectDownstream(failedId)) {
				const ns = this.state.nodes[downId];
				if (ns && ns.status === "pending") {
					ns.status = "skipped";
					ns.error = `Skipped due to failed upstream node "${failedId}"`;
				}
			}
		};

		const isReady = (id: string): boolean => {
			if (resetBlockedNodes.has(id)) return false;
			const ns = this.state.nodes[id];
			if (!ns || ns.status !== "pending") return false;
			for (const depId of ns.dependsOn) {
				const depState = this.state.nodes[depId];
				const depDef = this.nodeMap.get(depId);
				if (!depState) return false;
				if (depState.status === "completed") continue;
				if (depState.status === "failed" && depDef?.continueOnError) continue;
				return false;
			}
			return true;
		};

		const runSingleNode = async (id: string): Promise<void> => {
			const def = this.nodeMap.get(id)!;
			const ns = this.state.nodes[id]!;
			const cardId =
				typeof def.metadata?.cardId === "string" ? def.metadata.cardId : undefined;

			ns.status = "running";
			ns.startedAt = this.now();
			ns.error = undefined;
			this.emit();

			await this.safeCardStatusChange(cardId, "IN-PROGRESS");

			const upstreamOutputs: Record<string, string> = {};
			for (const depId of def.dependsOn) {
				const depOut = this.state.nodes[depId]?.output;
				if (depOut !== undefined) upstreamOutputs[depId] = depOut;
			}

			const fb = loopFeedback.get(id);
			const maxRetries = Math.max(0, def.maxRetries ?? 0);
			let attempt = 0;
			let result: NodeExecutionResult | undefined;
			let lastError: string | undefined;

			while (attempt <= maxRetries) {
				if (ac.signal.aborted) break;
				try {
					result = await this.executeNodeFn({
						node: def,
						upstreamOutputs,
						round: this.state.rounds,
						loopRound: fb?.loopRound ?? 0,
						feedback: fb?.feedback,
						priorLoopOutput: fb?.priorLoopOutput,
						signal: ac.signal,
					});
					lastError = undefined;
					break;
				} catch (err) {
					if (ac.signal.aborted) break;
					lastError = err instanceof Error ? err.message : String(err);
					attempt += 1;
					if (attempt <= maxRetries) {
						ns.retries += 1;
					}
				}
			}

			ns.finishedAt = this.now();
			ns.durationMs = Math.max(0, ns.finishedAt - (ns.startedAt ?? ns.finishedAt));

			if (ac.signal.aborted) {
				ns.status = "cancelled";
				ns.error = "Cancelled";
				await this.safeCardStatusChange(cardId, "WAIT");
				this.emit();
				return;
			}

			if (lastError !== undefined || !result) {
				ns.status = "failed";
				ns.error = lastError ?? "Node execution failed";
				await this.safeCardStatusChange(cardId, "WAIT");
				if (!def.continueOnError) {
					skipDownstreamOf(id);
				}
				this.emit();
				return;
			}

			const rawCost = result.costUsd;
			const cost = typeof rawCost === "number" && Number.isFinite(rawCost) && rawCost >= 0 ? rawCost : 0;
			ns.costUsd += cost;
			this.state.totalCostUsd += cost;
			ns.output = result.output;
			ns.verdict = result.verdict;

			const wantsLoopBack =
				def.retryTargetNodeId &&
				(result.verdict === "changes_requested" || result.verdict === "failed");

			if (wantsLoopBack && def.retryTargetNodeId) {
				const usedRounds = loopCounts.get(id) ?? 0;
				const allowedRounds = def.maxLoopRounds ?? 2;
				if (usedRounds < allowedRounds) {
					const nextLoopRound = usedRounds + 1;
					loopCounts.set(id, nextLoopRound);
					this.state.rounds += 1;
					ns.retries += 1;
					loopFeedback.set(def.retryTargetNodeId, {
						feedback: result.output,
						priorLoopOutput: result.output,
						loopRound: nextLoopRound,
					});

					const subgraph = new Set<string>([
						def.retryTargetNodeId,
						...this.collectDownstream(def.retryTargetNodeId),
					]);
					const otherInFlight: Promise<void>[] = [];
					for (const subId of subgraph) {
						resetBlockedNodes.add(subId);
						if (subId !== id) {
							const p = inFlightByNode.get(subId);
							if (p) otherInFlight.push(p);
						}
					}
					if (otherInFlight.length > 0) {
						await Promise.allSettled(otherInFlight);
					}
					ns.status = "pending";
					this.resetLoopSubgraph(def.retryTargetNodeId);
					for (const subId of subgraph) {
						resetBlockedNodes.delete(subId);
					}
					this.emit();
					return;
				}
				ns.status = "failed";
				ns.error = `Exceeded maxLoopRounds (${allowedRounds}) on "${id}"`;
				if (!def.continueOnError) {
					skipDownstreamOf(id);
				}
				this.emit();
				return;
			}

			ns.status = "completed";
			await this.safeCardStatusChange(cardId, "DONE");
			this.emit();
		};

		try {
			while (true) {
				await this.waitIfPaused(ac.signal);

				if (ac.signal.aborted) {
					if (inFlight.size > 0) {
						await Promise.allSettled(inFlight);
					}
					for (const ns of Object.values(this.state.nodes)) {
						if (ns.status === "pending") {
							ns.status = "cancelled";
						}
					}
					this.state.status = "cancelled";
					this.state.finishedAt = this.now();
					this.emit();
					return this.getState();
				}

				const readyIds = this.state.nodeOrder.filter((id) => isReady(id));
				while (readyIds.length > 0 && inFlight.size < maxConcurrency && !this.paused && !ac.signal.aborted) {
					const nextId = readyIds.shift()!;
					const task = runSingleNode(nextId).finally(() => {
						inFlight.delete(task);
						if (inFlightByNode.get(nextId) === task) {
							inFlightByNode.delete(nextId);
						}
					});
					inFlight.add(task);
					inFlightByNode.set(nextId, task);
				}

				if (inFlight.size === 0) {
					break;
				}

				await Promise.race(inFlight);
			}

			const statuses = Object.values(this.state.nodes).map((n) => n.status);
			const hasHardFailure = Object.values(this.state.nodes).some((n) => {
				if (n.status !== "failed") return false;
				return !this.nodeMap.get(n.id)?.continueOnError;
			});

			if (ac.signal.aborted) {
				this.state.status = "cancelled";
			} else if (hasHardFailure) {
				this.state.status = "failed";
				this.state.error = "One or more workflow nodes failed";
			} else if (statuses.every((s) => s === "completed" || s === "skipped" || s === "failed")) {
				this.state.status = "completed";
			} else {
				this.state.status = "failed";
				this.state.error = "Workflow stalled with unresolved pending nodes";
			}

			this.state.finishedAt = this.now();
			this.emit();
			return this.getState();
		} finally {
			if (opts?.signal) {
				opts.signal.removeEventListener("abort", onExternalAbort);
			}
			this.abortController = null;
		}
	}
}

// ============================================================================
// 3. Persistence Helpers (Atomic Temp + Rename)
// ============================================================================

export function resolveWorkflowDefinitionsPath(agentDir = resolveAgentDir()): string {
	return join(agentDir, "lazypi-workflows.json");
}

const VALID_TOPOLOGIES = new Set<TopologyKind>([
	"software-factory",
	"hub-and-spoke",
	"pipeline",
	"fan-out-fan-in",
	"builder-reviewer",
	"org-kanban-dispatch",
	"custom",
]);

export function loadWorkflowDefinitions(
	filePath = resolveWorkflowDefinitionsPath(),
): WorkflowDefinition[] {
	try {
		if (!existsSync(filePath)) return [];
		const raw = readFileSync(filePath, "utf8");
		const parsed = JSON.parse(raw);
		if (!Array.isArray(parsed)) return [];
		return parsed.filter((item): item is WorkflowDefinition => {
			if (!item || typeof item !== "object") return false;
			if (typeof item.id !== "string" || !item.id.trim()) return false;
			if (typeof item.name !== "string") return false;
			if (typeof item.topology !== "string" || !VALID_TOPOLOGIES.has(item.topology as TopologyKind)) {
				return false;
			}
			if (!Array.isArray(item.nodes)) return false;
			for (const node of item.nodes) {
				if (
					!node ||
					typeof node !== "object" ||
					typeof node.id !== "string" ||
					typeof node.name !== "string" ||
					!Array.isArray(node.dependsOn)
				) {
					return false;
				}
			}
			return validateWorkflowDag(item as WorkflowDefinition).valid;
		});
	} catch {
		return [];
	}
}

export function saveWorkflowDefinitions(
	definitions: WorkflowDefinition[],
	filePath = resolveWorkflowDefinitionsPath(),
): boolean {
	const dir = dirname(filePath);
	const suffix = randomBytes(6).toString("hex");
	const tmpPath = `${filePath}.${process.pid}.${Date.now()}.${suffix}.tmp`;
	try {
		mkdirSync(dir, { recursive: true });
		writeFileSync(tmpPath, `${JSON.stringify(definitions, null, 2)}\n`, "utf8");
		renameSync(tmpPath, filePath);
		return true;
	} catch {
		try {
			if (existsSync(tmpPath)) unlinkSync(tmpPath);
		} catch {
			// ignore cleanup error
		}
		return false;
	}
}

export function collectAncestorNodeIds(def: WorkflowDefinition, nodeId: string): string[] {
	const byId = new Map<string, WorkflowNodeDef>();
	for (const n of def.nodes) byId.set(n.id, n);
	const target = byId.get(nodeId);
	if (!target) return [];
	const visited = new Set<string>();
	const stack = [...target.dependsOn];
	while (stack.length > 0) {
		const cur = stack.pop()!;
		if (visited.has(cur) || !byId.has(cur)) continue;
		visited.add(cur);
		for (const dep of byId.get(cur)!.dependsOn) stack.push(dep);
	}
	return Array.from(visited);
}

export function upsertWorkflowDefinition(
	definition: WorkflowDefinition,
	options?: { filePath?: string; originalId?: string },
): { ok: boolean; errors?: string[]; definitions: WorkflowDefinition[] } {
	const filePath = options?.filePath ?? resolveWorkflowDefinitionsPath();
	const validation = validateWorkflowDag(definition);
	if (!validation.valid) {
		return { ok: false, errors: validation.errors, definitions: loadWorkflowDefinitions(filePath) };
	}
	const existing = loadWorkflowDefinitions(filePath);
	const now = Date.now();
	const cleanDef: WorkflowDefinition = {
		...definition,
		id: definition.id.trim(),
		name: definition.name.trim() || definition.id.trim(),
		description: definition.description?.trim() || undefined,
		createdAt: definition.createdAt ?? now,
		updatedAt: now,
		nodes: definition.nodes.map((n) => ({
			...n,
			id: n.id.trim(),
			name: n.name.trim() || n.id.trim(),
			role: n.role?.trim() || undefined,
			preset: n.preset?.trim() || undefined,
			prompt: n.prompt?.trim() || undefined,
			dependsOn: Array.from(new Set(n.dependsOn.map((d) => d.trim()).filter(Boolean))),
			retryTargetNodeId: n.retryTargetNodeId?.trim() || undefined,
			metadata: n.metadata && Object.keys(n.metadata).length > 0 ? { ...n.metadata } : undefined,
		})),
	};
	const dropId = options?.originalId?.trim();
	const next = existing.filter((d) => d.id !== cleanDef.id && (!dropId || d.id !== dropId));
	next.push(cleanDef);
	const saved = saveWorkflowDefinitions(next, filePath);
	return { ok: saved, errors: saved ? undefined : ["Failed to write workflows file"], definitions: saved ? next : existing };
}

export function deleteWorkflowDefinition(
	id: string,
	filePath = resolveWorkflowDefinitionsPath(),
): { ok: boolean; removed: boolean; definitions: WorkflowDefinition[] } {
	const existing = loadWorkflowDefinitions(filePath);
	const next = existing.filter((d) => d.id !== id);
	if (next.length === existing.length) {
		return { ok: true, removed: false, definitions: existing };
	}
	const saved = saveWorkflowDefinitions(next, filePath);
	return { ok: saved, removed: saved, definitions: saved ? next : existing };
}
