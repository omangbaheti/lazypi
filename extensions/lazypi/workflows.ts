import { join } from "node:path";
import { readJsonFile, writeJsonAtomic } from "./fs-utils.ts";
import { resolveAgentDir } from "./persistence.ts";

export type IterationLoopStatus = "idle" | "running" | "completed" | "max_iterations" | "budget_cap" |
	"timeout" | "consecutive_failures" | "cancelled" | "failed";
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
const finite = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value);
const costOf = (value: unknown): number => finite(value) && value >= 0 ? value : 0;

export function buildFreshContextHandoff(
	goal: string, records: IterationRecord[], maxChars = DEFAULT_MAX_HANDOFF_CHARS,
): string {
	if (!records.length || !finite(maxChars) || maxChars <= 0) return "";
	const limit = Math.floor(maxChars);
	if (limit <= 0) return "";
	const latest = records.at(-1)!, modified = [...new Set(records.flatMap((r) => r.modifiedFiles ?? []))];
	const parts = [`[Handoff after iteration ${latest.iteration}]`, `Goal: ${goal}`];
	if (latest.summary) parts.push(`Last summary: ${latest.summary}`);
	if (latest.verification) {
		const code = latest.verification.exitCode !== undefined ? ` (exit ${latest.verification.exitCode})` : "";
		parts.push(`Verification: ${latest.verification.passed ? "PASSED" : "FAILED"}${code} - ${latest.verification.summary}`);
	} else if (latest.error) parts.push(`Last error: ${latest.error}`);
	if (modified.length) parts.push(`Modified files: ${modified.slice(0, 20).join(", ")}`);
	const output = latest.output.trim();
	if (output) parts.push(`Last output excerpt: ${output.slice(0, 500)}`);
	const combined = parts.join("\n"), suffix = "...[truncated]";
	return combined.length <= limit ? combined : limit <= suffix.length ? combined.slice(0, limit) :
		`${combined.slice(0, limit - suffix.length)}${suffix}`;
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
		this.state = this.initialState("idle");
	}

	private initialState(status: IterationLoopStatus, startedAt?: number): IterationLoopState {
		return { config: { ...this.config }, status, currentIteration: 0, totalCostUsd: 0,
			consecutiveFailures: 0, startedAt, handoffDigest: "", records: [] };
	}

	getState(): IterationLoopState {
		return { ...this.state, config: { ...this.state.config }, records: [...this.state.records] };
	}

	cancel(): void { this.abortController?.abort(); }
	private emit(): void { this.onUpdate?.(this.getState()); }

	async run(opts?: { signal?: AbortSignal }): Promise<IterationLoopState> {
		if (this.running) throw new Error("IterationLoopRunner is already running");
		this.running = true;
		const ac = new AbortController();
		this.abortController = ac;
		let timedOut = false, timeoutHandle: ReturnType<typeof setTimeout> | undefined;
		const onExternalAbort = () => ac.abort();
		if (opts?.signal?.aborted) ac.abort();
		else opts?.signal?.addEventListener("abort", onExternalAbort, { once: true });
		const startedAt = this.now();
		this.state = this.initialState("running", startedAt);
		this.emit();
		const maxIterations = finite(this.config.maxIterations) ? Math.max(0, Math.floor(this.config.maxIterations)) : 0;
		const budgetCapUsd = finite(this.config.budgetCapUsd) && this.config.budgetCapUsd >= 0 ? this.config.budgetCapUsd : undefined;
		const maxDurationMs = finite(this.config.maxDurationMs) && this.config.maxDurationMs >= 0 ? this.config.maxDurationMs : undefined;
		const abortResult = (during?: string) => this.finish(timedOut ? "timeout" : "cancelled",
			timedOut ? `Exceeded maxDurationMs (${maxDurationMs}ms)` : during ?? "Cancelled by abort signal");
		if (maxDurationMs !== undefined && !ac.signal.aborted) {
			timeoutHandle = setTimeout(() => { timedOut = true; ac.abort(); }, maxDurationMs);
			timeoutHandle.unref?.();
		}
		try {
			if (ac.signal.aborted) return abortResult("Cancelled before start");
			if (!maxIterations) return this.finish("max_iterations", "Reached maxIterations (0)");
			for (let iteration = 1; iteration <= maxIterations; iteration++) {
				if (ac.signal.aborted) return abortResult();
				if (maxDurationMs !== undefined && this.now() - startedAt >= maxDurationMs) {
					timedOut = true; return abortResult();
				}
				if (budgetCapUsd !== undefined && this.state.totalCostUsd >= budgetCapUsd) {
					return this.finish("budget_cap", `Reached budgetCapUsd (${budgetCapUsd.toFixed(4)})`);
				}
				this.state.currentIteration = iteration;
				const handoffDigest = this.config.freshContextHandoff ? this.state.handoffDigest : "";
				this.emit();
				const iterStart = this.now();
				let execResult: IterationExecutionResult | undefined, verification: VerificationResult | undefined, iterError: string | undefined;
				try {
					execResult = await this.runIterationFn({ iteration, goal: this.config.goal, handoffDigest, signal: ac.signal });
				} catch (err) {
					iterError = ac.signal.aborted ? timedOut ? `Exceeded maxDurationMs (${maxDurationMs}ms)` : "Cancelled during iteration" :
						err instanceof Error ? err.message : String(err);
				}
				const costUsd = costOf(execResult?.costUsd);
				this.state.totalCostUsd += costUsd;
				if (!iterError && !ac.signal.aborted) try {
					verification = await this.verifyFn({ iteration, output: execResult?.output ?? "", signal: ac.signal });
				} catch (err) {
					iterError = ac.signal.aborted ? timedOut ? `Exceeded maxDurationMs (${maxDurationMs}ms)` : "Cancelled during verification" :
						err instanceof Error ? err.message : String(err);
				}
				const iterEnd = this.now();
				this.state.records.push({
					iteration, startedAt: iterStart, finishedAt: iterEnd, durationMs: Math.max(0, iterEnd - iterStart),
					output: execResult?.output ?? "", summary: execResult?.summary, modifiedFiles: execResult?.modifiedFiles,
					costUsd, verification, error: iterError, handoffDigest: handoffDigest || undefined,
				});
				if (this.config.freshContextHandoff) this.state.handoffDigest = buildFreshContextHandoff(
					this.config.goal, this.state.records, this.config.maxHandoffChars ?? DEFAULT_MAX_HANDOFF_CHARS,
				);
				if (ac.signal.aborted) return abortResult();
				if (verification?.passed) {
					this.state.consecutiveFailures = 0;
					return this.finish("completed", verification.summary || "Verification passed");
				}
				this.state.consecutiveFailures++;
				this.emit();
				const stop = this.config.stopOnConsecutiveFailures;
				if (stop !== undefined && stop > 0 && this.state.consecutiveFailures >= stop) {
					return this.finish("consecutive_failures", `Stopped after ${this.state.consecutiveFailures} consecutive failures`);
				}
				if (budgetCapUsd !== undefined && this.state.totalCostUsd >= budgetCapUsd) {
					return this.finish("budget_cap", `Reached budgetCapUsd (${budgetCapUsd.toFixed(4)})`);
				}
				if (maxDurationMs !== undefined && this.now() - startedAt >= maxDurationMs) {
					timedOut = true; return abortResult();
				}
			}
			return this.finish("max_iterations", `Reached maxIterations (${maxIterations}) without passing verification`);
		} finally {
			if (timeoutHandle !== undefined) clearTimeout(timeoutHandle);
			opts?.signal?.removeEventListener("abort", onExternalAbort);
			this.abortController = null;
			this.running = false;
		}
	}

	private finish(status: IterationLoopStatus, stopReason: string): IterationLoopState {
		Object.assign(this.state, { status, stopReason, finishedAt: this.now() });
		this.emit();
		return this.getState();
	}
}

export type TopologyKind = "software-factory" | "hub-and-spoke" | "pipeline" | "fan-out-fan-in" |
	"builder-reviewer" | "org-kanban-dispatch" | "custom";
export type WorkflowNodeStatus = "pending" | "running" | "completed" | "failed" | "skipped" | "cancelled";
export type WorkflowRunStatus = "idle" | "running" | "paused" | "completed" | "failed" | "cancelled";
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

function ancestors(nodes: ReadonlyMap<string, WorkflowNodeDef>, startId: string, includeSelf = false): Set<string> {
	const found = new Set<string>(includeSelf ? [startId] : []);
	const stack = [...(nodes.get(startId)?.dependsOn ?? [])];
	while (stack.length) {
		const id = stack.pop()!;
		if (found.has(id) || !nodes.has(id)) continue;
		found.add(id);
		stack.push(...(nodes.get(id)?.dependsOn ?? []));
	}
	return found;
}

export function validateWorkflowDag(def: WorkflowDefinition): DagValidationResult {
	const errors: string[] = [], nodeMap = new Map<string, WorkflowNodeDef>();
	for (const node of def.nodes) {
		if (!node.id?.trim()) errors.push("Node has empty id");
		else if (nodeMap.has(node.id)) errors.push(`Duplicate node id: "${node.id}"`);
		else nodeMap.set(node.id, node);
	}
	const inDegree = new Map([...nodeMap.keys()].map((id) => [id, 0]));
	const dependents = new Map([...nodeMap.keys()].map((id) => [id, [] as string[]]));
	for (const node of nodeMap.values()) {
		for (const dep of node.dependsOn) {
			if (dep === node.id) { errors.push(`Node "${node.id}" cannot depend on itself`); continue; }
			if (!nodeMap.has(dep)) { errors.push(`Node "${node.id}" references missing dependency "${dep}"`); continue; }
			dependents.get(dep)!.push(node.id);
			inDegree.set(node.id, inDegree.get(node.id)! + 1);
		}
		if (node.retryTargetNodeId && !nodeMap.has(node.retryTargetNodeId)) {
			errors.push(`Node "${node.id}" references missing retryTargetNodeId "${node.retryTargetNodeId}"`);
		}
	}
	const queue = [...inDegree].filter(([, degree]) => degree === 0).map(([id]) => id), topologicalOrder: string[] = [];
	while (queue.length) {
		const id = queue.shift()!;
		topologicalOrder.push(id);
		for (const next of dependents.get(id)!) if (inDegree.set(next, inDegree.get(next)! - 1).get(next) === 0) queue.push(next);
	}
	if (topologicalOrder.length !== nodeMap.size) errors.push(`Cyclic dependency detected involving: ${
		[...nodeMap.keys()].filter((id) => !topologicalOrder.includes(id)).join(", ")}`);
	for (const node of nodeMap.values()) if (node.retryTargetNodeId && nodeMap.has(node.retryTargetNodeId) &&
		!ancestors(nodeMap, node.id, true).has(node.retryTargetNodeId)) {
		errors.push(`Node "${node.id}" has retryTargetNodeId "${node.retryTargetNodeId}" which is not an ancestor of "${node.id}"`);
	}
	return { valid: !errors.length, errors, topologicalOrder: errors.length ? [] : topologicalOrder };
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

const node = (id: string, name: string, role: string, dependsOn: string[] = [], extra: Partial<WorkflowNodeDef> = {}): WorkflowNodeDef =>
	({ id, name, role, dependsOn, ...extra });

export function createTopologyTemplate(kind: TopologyKind, options: TopologyTemplateOptions = {}): WorkflowDefinition {
	const maxRounds = options.maxRounds ?? 2, maxConcurrency = options.maxConcurrency ?? 4;
	let name = "", description = "", nodes: WorkflowNodeDef[];
	switch (kind) {
		case "software-factory": {
			name = "Software Factory";
			description = "spec -> worktree-impl -> verify -> adversarial-review -> merge-ready with bounded retry loops";
			const retry = { retryTargetNodeId: "worktree-impl", maxLoopRounds: maxRounds };
			nodes = [
				node("spec", "Specification", "architect"),
				node("worktree-impl", "Worktree Implementation", "builder", ["spec"]),
				node("verify", "Verification Suite", "verifier", ["worktree-impl"], retry),
				node("adversarial-review", "Adversarial Review", "reviewer", ["verify"], retry),
				node("merge-ready", "Merge Ready", "integrator", ["adversarial-review"]),
			];
			break;
		}
		case "hub-and-spoke": {
			name = "Hub & Spoke"; description = "Coordinator dispatches N parallel workers and synthesizes results";
			const ids = Array.from({ length: Math.max(1, options.workerCount ?? 3) }, (_, i) => `worker-${i + 1}`);
			nodes = [node("coordinator", "Coordinator", "coordinator"),
				...ids.map((id, i) => node(id, `Worker ${i + 1}`, "worker", ["coordinator"])),
				node("synthesis", "Coordinator Synthesis", "coordinator", ids)];
			break;
		}
		case "pipeline": {
			name = "Sequential Pipeline"; description = "Sequential multi-stage execution pipeline";
			const stages = options.stages?.length ? options.stages : ["ingest", "implement", "verify", "release"];
			nodes = stages.map((id, i) => node(id, id.charAt(0).toUpperCase() + id.slice(1), "stage", i ? [stages[i - 1]!] : []));
			break;
		}
		case "fan-out-fan-in": {
			name = "Fan-Out / Fan-In"; description = "Parallel map across targets followed by a reducer/aggregator";
			const targets = options.targets?.length ? options.targets : ["target-1", "target-2", "target-3"];
			const ids = targets.map((_, i) => `map-${i + 1}`);
			nodes = [...targets.map((target, i) => node(ids[i]!, `Map: ${target}`, "mapper", [], { metadata: { target } })),
				node("reduce", "Reduce / Aggregate", "reducer", ids)];
			break;
		}
		case "builder-reviewer":
			name = "Builder <-> Reviewer"; description = "Builder and reviewer loop until approved or maxRounds reached";
			nodes = [node("builder", "Builder", "builder"), node("reviewer", "Reviewer", "reviewer", ["builder"],
				{ retryTargetNodeId: "builder", maxLoopRounds: options.maxRounds ?? 3 })];
			break;
		case "org-kanban-dispatch": {
			name = "Org Kanban Dispatch"; description = "Dispatches parallel workers for Kanban cards and tracks card status";
			const cards = options.cards?.length ? options.cards : [
				{ id: "CARD-1", title: "Implement feature", status: "TODO" },
				{ id: "CARD-2", title: "Write tests", status: "TODO" },
			];
			const ids = cards.map((card) => `card-${card.id}`);
			nodes = [...cards.map((card, i) => node(ids[i]!, `${card.id}: ${card.title}`, "kanban-worker", [], {
				continueOnError: true, metadata: { cardId: card.id, cardTitle: card.title, initialStatus: card.status },
			})), node("kanban-summary", "Dispatch Summary", "coordinator", ids)];
			break;
		}
		case "custom":
			name = "Custom Topology"; description = "User-defined DAG topology with parallel branches, joins, and retry loops";
			nodes = [node("plan", "Plan", "planner"), node("execute", "Execute", "builder", ["plan"])];
			break;
	}
	return { id: options.id ?? `tpl-${kind}`, name: options.name ?? name, description, topology: kind,
		maxConcurrency: kind === "pipeline" || kind === "builder-reviewer" ? 1 : maxConcurrency, nodes };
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
	onCardStatusChange?: (cardId: string, newStatus: "IN-PROGRESS" | "DONE" | "WAIT") => void | Promise<void>;
	now?: () => number;
}

const clearNode = (ns: WorkflowNodeState): void => {
	Object.assign(ns, { status: "pending", startedAt: undefined, finishedAt: undefined, durationMs: undefined,
		error: undefined, verdict: undefined });
};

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
		if (!validation.valid) throw new Error(`Invalid workflow DAG: ${validation.errors.join("; ")}`);
		this.definition = { ...options.definition, nodes: options.definition.nodes.map((n) => ({
			...n, dependsOn: [...n.dependsOn], metadata: n.metadata ? { ...n.metadata } : undefined,
		})) };
		this.executeNodeFn = options.executeNode;
		this.onUpdate = options.onUpdate;
		this.onCardStatusChange = options.onCardStatusChange;
		this.now = options.now ?? (() => Date.now());
		for (const node of this.definition.nodes) { this.nodeMap.set(node.id, node); this.dependents.set(node.id, []); }
		for (const node of this.definition.nodes) for (const dep of node.dependsOn) this.dependents.get(dep)!.push(node.id);
		const nodes = Object.fromEntries(validation.topologicalOrder.map((id) => {
			const def = this.nodeMap.get(id)!;
			return [id, { id, name: def.name, role: def.role, preset: def.preset, dependsOn: [...def.dependsOn],
				status: "pending", costUsd: 0, retries: 0, metadata: def.metadata ? { ...def.metadata } : undefined }];
		})) as Record<string, WorkflowNodeState>;
		this.state = { runId: options.runId ?? `run-${this.definition.id}-${this.now()}`, workflowId: this.definition.id,
			name: this.definition.name, topology: this.definition.topology, status: "idle", totalCostUsd: 0,
			rounds: 1, nodes, nodeOrder: validation.topologicalOrder };
	}

	getState(): WorkflowRunState {
		return { ...this.state, nodes: Object.fromEntries(Object.entries(this.state.nodes).map(([id, ns]) => [id, {
			...ns, dependsOn: [...ns.dependsOn], metadata: ns.metadata ? { ...ns.metadata } : undefined,
		}])), nodeOrder: [...this.state.nodeOrder] };
	}

	pause(): void {
		if (this.state.status === "running") { this.paused = true; this.state.status = "paused"; this.emit(); }
	}

	private releasePause(): void {
		this.paused = false;
		for (const resolve of this.resumeResolvers.splice(0)) resolve();
	}

	resume(): void {
		if (!this.paused) return;
		this.paused = false;
		if (this.state.status === "paused") { this.state.status = "running"; this.emit(); }
		for (const resolve of this.resumeResolvers.splice(0)) resolve();
	}

	cancel(): void { this.abortController?.abort(); if (this.paused) this.releasePause(); }
	private emit(): void { this.onUpdate?.(this.getState()); }

	private async waitIfPaused(signal: AbortSignal): Promise<void> {
		while (this.paused && !signal.aborted) await new Promise<void>((resolve) => {
			const onAbort = () => resolve();
			signal.addEventListener("abort", onAbort, { once: true });
			this.resumeResolvers.push(() => { signal.removeEventListener("abort", onAbort); resolve(); });
		});
	}

	private collectDownstream(startId: string): Set<string> {
		const visited = new Set<string>(), queue = [...(this.dependents.get(startId) ?? [])];
		while (queue.length) {
			const id = queue.shift()!;
			if (visited.has(id)) continue;
			visited.add(id);
			queue.push(...(this.dependents.get(id) ?? []));
		}
		return visited;
	}

	private resetLoopSubgraph(targetId: string): void {
		for (const id of new Set([targetId, ...this.collectDownstream(targetId)])) {
			const ns = this.state.nodes[id];
			if (ns && ns.status !== "running") clearNode(ns);
		}
	}

	private async safeCardStatusChange(cardId: string | undefined, status: "IN-PROGRESS" | "DONE" | "WAIT"): Promise<void> {
		if (!cardId || !this.onCardStatusChange) return;
		try { await this.onCardStatusChange(cardId, status); } catch {}
	}

	async run(opts?: { signal?: AbortSignal }): Promise<WorkflowRunState> {
		const ac = new AbortController();
		this.abortController = ac;
		const onExternalAbort = () => this.cancel();
		if (opts?.signal?.aborted) ac.abort();
		else opts?.signal?.addEventListener("abort", onExternalAbort, { once: true });
		const maxConcurrency = Math.max(1, this.definition.maxConcurrency ?? 4);
		this.paused = false;
		Object.assign(this.state, { status: "running", startedAt: this.now(), finishedAt: undefined,
			error: undefined, totalCostUsd: 0, rounds: 1 });
		for (const ns of Object.values(this.state.nodes)) {
			clearNode(ns);
			Object.assign(ns, { costUsd: 0, retries: 0, output: undefined });
		}
		this.emit();
		const inFlight = new Set<Promise<void>>(), inFlightByNode = new Map<string, Promise<void>>();
		const resetBlockedNodes = new Set<string>(), loopCounts = new Map<string, number>();
		const loopFeedback = new Map<string, { feedback: string; priorLoopOutput: string; loopRound: number }>();
		const skipDownstreamOf = (failedId: string) => {
			for (const id of this.collectDownstream(failedId)) {
				const ns = this.state.nodes[id];
				if (ns?.status === "pending") { ns.status = "skipped"; ns.error = `Skipped due to failed upstream node "${failedId}"`; }
			}
		};
		const isReady = (id: string): boolean => {
			const ns = this.state.nodes[id];
			if (resetBlockedNodes.has(id) || ns?.status !== "pending") return false;
			return ns.dependsOn.every((depId) => {
				const dep = this.state.nodes[depId], def = this.nodeMap.get(depId);
				return dep?.status === "completed" || (dep?.status === "failed" && def?.continueOnError);
			});
		};
		const runSingleNode = async (id: string): Promise<void> => {
			const def = this.nodeMap.get(id)!, ns = this.state.nodes[id]!;
			const cardId = typeof def.metadata?.cardId === "string" ? def.metadata.cardId : undefined;
			Object.assign(ns, { status: "running", startedAt: this.now(), error: undefined });
			this.emit();
			await this.safeCardStatusChange(cardId, "IN-PROGRESS");
			const upstreamOutputs = Object.fromEntries(def.dependsOn.flatMap((dep) => {
				const output = this.state.nodes[dep]?.output;
				return output === undefined ? [] : [[dep, output]];
			}));
			const fb = loopFeedback.get(id), maxRetries = Math.max(0, def.maxRetries ?? 0);
			let attempt = 0, result: NodeExecutionResult | undefined, lastError: string | undefined;
			while (attempt <= maxRetries && !ac.signal.aborted) {
				try {
					result = await this.executeNodeFn({ node: def, upstreamOutputs, round: this.state.rounds,
						loopRound: fb?.loopRound ?? 0, feedback: fb?.feedback, priorLoopOutput: fb?.priorLoopOutput, signal: ac.signal });
					lastError = undefined;
					break;
				} catch (err) {
					if (ac.signal.aborted) break;
					lastError = err instanceof Error ? err.message : String(err);
					if (++attempt <= maxRetries) ns.retries++;
				}
			}
			ns.finishedAt = this.now();
			ns.durationMs = Math.max(0, ns.finishedAt - (ns.startedAt ?? ns.finishedAt));
			if (ac.signal.aborted) {
				Object.assign(ns, { status: "cancelled", error: "Cancelled" });
				await this.safeCardStatusChange(cardId, "WAIT"); this.emit(); return;
			}
			if (lastError !== undefined || !result) {
				Object.assign(ns, { status: "failed", error: lastError ?? "Node execution failed" });
				await this.safeCardStatusChange(cardId, "WAIT");
				if (!def.continueOnError) skipDownstreamOf(id);
				this.emit(); return;
			}
			const cost = costOf(result.costUsd);
			ns.costUsd += cost; this.state.totalCostUsd += cost; ns.output = result.output; ns.verdict = result.verdict;
			const wantsLoopBack = def.retryTargetNodeId && (result.verdict === "changes_requested" || result.verdict === "failed");
			if (wantsLoopBack && def.retryTargetNodeId) {
				const usedRounds = loopCounts.get(id) ?? 0, allowedRounds = def.maxLoopRounds ?? 2;
				if (usedRounds < allowedRounds) {
					const loopRound = usedRounds + 1;
					loopCounts.set(id, loopRound); this.state.rounds++; ns.retries++;
					loopFeedback.set(def.retryTargetNodeId, { feedback: result.output, priorLoopOutput: result.output, loopRound });
					const subgraph = new Set([def.retryTargetNodeId, ...this.collectDownstream(def.retryTargetNodeId)]);
					const other = [...subgraph].flatMap((subId) => {
						resetBlockedNodes.add(subId);
						const promise = subId === id ? undefined : inFlightByNode.get(subId);
						return promise ? [promise] : [];
					});
					if (other.length) await Promise.allSettled(other);
					ns.status = "pending";
					this.resetLoopSubgraph(def.retryTargetNodeId);
					for (const subId of subgraph) resetBlockedNodes.delete(subId);
					this.emit(); return;
				}
				Object.assign(ns, { status: "failed", error: `Exceeded maxLoopRounds (${allowedRounds}) on "${id}"` });
				if (!def.continueOnError) skipDownstreamOf(id);
				this.emit(); return;
			}
			ns.status = "completed";
			await this.safeCardStatusChange(cardId, "DONE");
			this.emit();
		};
		try {
			while (true) {
				await this.waitIfPaused(ac.signal);
				if (ac.signal.aborted) {
					if (inFlight.size) await Promise.allSettled(inFlight);
					for (const ns of Object.values(this.state.nodes)) if (ns.status === "pending") ns.status = "cancelled";
					Object.assign(this.state, { status: "cancelled", finishedAt: this.now() });
					this.emit(); return this.getState();
				}
				const readyIds = this.state.nodeOrder.filter(isReady);
				while (readyIds.length && inFlight.size < maxConcurrency && !this.paused && !ac.signal.aborted) {
					const id = readyIds.shift()!;
					const task = runSingleNode(id).finally(() => {
						inFlight.delete(task);
						if (inFlightByNode.get(id) === task) inFlightByNode.delete(id);
					});
					inFlight.add(task); inFlightByNode.set(id, task);
				}
				if (!inFlight.size) break;
				await Promise.race(inFlight);
			}
			const states = Object.values(this.state.nodes), statuses = states.map((n) => n.status);
			const hardFailure = states.some((n) => n.status === "failed" && !this.nodeMap.get(n.id)?.continueOnError);
			if (ac.signal.aborted) this.state.status = "cancelled";
			else if (hardFailure) Object.assign(this.state, { status: "failed", error: "One or more workflow nodes failed" });
			else if (statuses.every((s) => s === "completed" || s === "skipped" || s === "failed")) this.state.status = "completed";
			else Object.assign(this.state, { status: "failed", error: "Workflow stalled with unresolved pending nodes" });
			this.state.finishedAt = this.now();
			this.emit(); return this.getState();
		} finally {
			opts?.signal?.removeEventListener("abort", onExternalAbort);
			this.abortController = null;
		}
	}
}

export function resolveWorkflowDefinitionsPath(agentDir = resolveAgentDir()): string {
	return join(agentDir, "lazypi-workflows.json");
}

const VALID_TOPOLOGIES = new Set<TopologyKind>(["software-factory", "hub-and-spoke", "pipeline",
	"fan-out-fan-in", "builder-reviewer", "org-kanban-dispatch", "custom"]);

export function loadWorkflowDefinitions(filePath = resolveWorkflowDefinitionsPath()): WorkflowDefinition[] {
	const parsed = readJsonFile<unknown>(filePath, null);
	return Array.isArray(parsed) ? parsed.filter(isValidWorkflowDefinition) : [];
}

function isValidWorkflowDefinition(item: unknown): item is WorkflowDefinition {
	if (!item || typeof item !== "object") return false;
	const rec = item as Record<string, unknown>;
	if (typeof rec.id !== "string" || !rec.id.trim() || typeof rec.name !== "string" ||
		typeof rec.topology !== "string" || !VALID_TOPOLOGIES.has(rec.topology as TopologyKind) || !Array.isArray(rec.nodes)) return false;
	return rec.nodes.every((node) => node && typeof node === "object" &&
		typeof (node as Record<string, unknown>).id === "string" && typeof (node as Record<string, unknown>).name === "string" &&
		Array.isArray((node as Record<string, unknown>).dependsOn)) && validateWorkflowDag(item as WorkflowDefinition).valid;
}

export function saveWorkflowDefinitions(
	definitions: WorkflowDefinition[], filePath = resolveWorkflowDefinitionsPath(),
): boolean { return writeJsonAtomic(filePath, definitions); }

export function collectAncestorNodeIds(def: WorkflowDefinition, nodeId: string): string[] {
	return [...ancestors(new Map(def.nodes.map((n) => [n.id, n])), nodeId)];
}

export function upsertWorkflowDefinition(
	definition: WorkflowDefinition, options?: { filePath?: string; originalId?: string },
): { ok: boolean; errors?: string[]; definitions: WorkflowDefinition[] } {
	const filePath = options?.filePath ?? resolveWorkflowDefinitionsPath(), validation = validateWorkflowDag(definition);
	if (!validation.valid) return { ok: false, errors: validation.errors, definitions: loadWorkflowDefinitions(filePath) };
	const existing = loadWorkflowDefinitions(filePath), now = Date.now();
	const cleanDef: WorkflowDefinition = {
		...definition, id: definition.id.trim(), name: definition.name.trim() || definition.id.trim(),
		description: definition.description?.trim() || undefined, createdAt: definition.createdAt ?? now, updatedAt: now,
		nodes: definition.nodes.map((n) => ({
			...n, id: n.id.trim(), name: n.name.trim() || n.id.trim(), role: n.role?.trim() || undefined,
			preset: n.preset?.trim() || undefined, prompt: n.prompt?.trim() || undefined,
			dependsOn: [...new Set(n.dependsOn.map((d) => d.trim()).filter(Boolean))],
			retryTargetNodeId: n.retryTargetNodeId?.trim() || undefined,
			metadata: n.metadata && Object.keys(n.metadata).length ? { ...n.metadata } : undefined,
		})),
	};
	const dropId = options?.originalId?.trim(), next = existing.filter((d) => d.id !== cleanDef.id && (!dropId || d.id !== dropId));
	next.push(cleanDef);
	const saved = saveWorkflowDefinitions(next, filePath);
	return { ok: saved, errors: saved ? undefined : ["Failed to write workflows file"], definitions: saved ? next : existing };
}

export function deleteWorkflowDefinition(
	id: string, filePath = resolveWorkflowDefinitionsPath(),
): { ok: boolean; removed: boolean; definitions: WorkflowDefinition[] } {
	const existing = loadWorkflowDefinitions(filePath), next = existing.filter((d) => d.id !== id);
	if (next.length === existing.length) return { ok: true, removed: false, definitions: existing };
	const saved = saveWorkflowDefinitions(next, filePath);
	return { ok: saved, removed: saved, definitions: saved ? next : existing };
}
