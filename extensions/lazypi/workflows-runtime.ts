import { spawn } from "node:child_process";
import {
	createTopologyTemplate,
	IterationLoopRunner,
	loadWorkflowDefinitions,
	WorkflowDagRunner,
	type IterationExecutionContext,
	type IterationExecutionResult,
	type IterationLoopConfig,
	type IterationLoopState,
	type NodeExecutionContext,
	type NodeExecutionResult,
	type NodeVerdict,
	type TopologyKind,
	type VerificationContext,
	type VerificationResult,
	type WorkflowDefinition,
	type WorkflowRunState,
} from "./workflows.ts";
import { loadKanbanBoard, moveCard } from "./org-kanban.ts";

export interface WorkflowRuntimeModelInfo {
	provider: string;
	id: string;
}

export interface WorkflowStartLoopRequest {
	name?: string;
	goal: string;
	verifyCommand?: string;
	maxIterations?: number;
	budgetCapUsd?: number;
	maxDurationMs?: number;
	freshContextHandoff?: boolean;
}

export interface WorkflowRuntimeDeps {
	getCwd: () => string;
	getDefaultGoal?: () => string | undefined;
	getModel?: () => WorkflowRuntimeModelInfo | undefined;
	getOrgAgendaFiles?: () => string[] | undefined;
	/** Optional custom LLM/agent runner override (primarily for tests or custom backends). */
	runAgentPrompt?: (opts: {
		prompt: string;
		cwd: string;
		model?: WorkflowRuntimeModelInfo;
		signal: AbortSignal;
		onChunk?: (text: string) => void;
	}) => Promise<{ output: string; costUsd?: number }>;
	/** Optional custom shell command runner override (primarily for tests). */
	runShellCommand?: (opts: {
		command: string;
		cwd: string;
		signal: AbortSignal;
	}) => Promise<{ stdout: string; stderr: string; exitCode: number }>;
	onUpdate?: () => void;
	onStatusMessage?: (message: string) => void;
	definitionsPath?: string;
}

export const BUILTIN_TOPOLOGY_ORDER: TopologyKind[] = [
	"software-factory",
	"hub-and-spoke",
	"pipeline",
	"fan-out-fan-in",
	"builder-reviewer",
	"org-kanban-dispatch",
];

const MAX_OUTPUT_CHARS = 32_000;

export function parseVerdictFromOutput(output: string, role?: string): NodeVerdict | undefined {
	const explicit = output.match(/VERDICT\s*:\s*(APPROVED|CHANGES_REQUESTED|PASSED|FAILED)/i);
	if (explicit) {
		const token = explicit[1]!.toLowerCase();
		if (token === "approved") return "approved";
		if (token === "changes_requested") return "changes_requested";
		if (token === "passed") return "passed";
		if (token === "failed") return "failed";
	}
	if (role === "reviewer") {
		if (/\bchanges[ _-]?requested\b/i.test(output) || /\brequest(?:s|ed)?\s+changes\b/i.test(output)) {
			return "changes_requested";
		}
		if (/\bapproved\b/i.test(output) || /\blgtm\b/i.test(output)) {
			return "approved";
		}
		return "approved";
	}
	if (role === "verifier") {
		if (/\b(?:failed|failing|error)\b/i.test(output) && !/\b0\s+failed\b/i.test(output)) {
			return "failed";
		}
		return "passed";
	}
	return undefined;
}

export function buildNodePrompt(
	definition: WorkflowDefinition,
	ctx: NodeExecutionContext,
	goal: string,
): string {
	const sections: string[] = [
		`You are executing node "${ctx.node.name}" (id: ${ctx.node.id}, role: ${ctx.node.role ?? "worker"}) inside the "${definition.name}" (${definition.topology}) workflow.`,
		`Overall Goal: ${goal}`,
	];

	if (ctx.node.prompt) {
		sections.push(`Node Instructions: ${ctx.node.prompt}`);
	}

	const upstreamEntries = Object.entries(ctx.upstreamOutputs);
	if (upstreamEntries.length > 0) {
		const rendered = upstreamEntries
			.map(([depId, text]) => `--- Upstream [${depId}] ---\n${text.slice(0, 6000)}`)
			.join("\n\n");
		sections.push(`Upstream Outputs:\n${rendered}`);
	}

	if (ctx.feedback) {
		sections.push(`Feedback from previous round (round ${ctx.round}):\n${ctx.feedback.slice(0, 4000)}`);
	}

	if (ctx.node.role === "reviewer") {
		sections.push(
			`Review the upstream work rigorously. End your response with either "VERDICT: APPROVED" or "VERDICT: CHANGES_REQUESTED" followed by concrete findings.`,
		);
	} else if (ctx.node.role === "verifier") {
		sections.push(
			`Verify the implementation (run tests/checks as appropriate). End your response with either "VERDICT: PASSED" or "VERDICT: FAILED" and summarize the verification result.`,
		);
	} else {
		sections.push("Complete this workflow stage concisely and summarize what you produced or changed.");
	}

	return sections.join("\n\n");
}

function defaultRunShellCommand(opts: {
	command: string;
	cwd: string;
	signal: AbortSignal;
}): Promise<{ stdout: string; stderr: string; exitCode: number }> {
	return new Promise((resolve, reject) => {
		if (opts.signal.aborted) {
			reject(new Error("Cancelled"));
			return;
		}
		const child = spawn("bash", ["-lc", opts.command], {
			cwd: opts.cwd,
			env: { ...process.env, LAZYPI_DISABLE: "1" },
			stdio: ["ignore", "pipe", "pipe"],
		});
		let stdout = "";
		let stderr = "";
		const onAbort = () => {
			try {
				child.kill("SIGTERM");
				setTimeout(() => {
					try {
						child.kill("SIGKILL");
					} catch {
						// ignore
					}
				}, 1500).unref();
			} catch {
				// ignore
			}
		};
		opts.signal.addEventListener("abort", onAbort, { once: true });

		child.stdout?.on("data", (chunk: Buffer) => {
			if (stdout.length < MAX_OUTPUT_CHARS) {
				stdout += chunk.toString("utf8").slice(0, MAX_OUTPUT_CHARS - stdout.length);
			}
		});
		child.stderr?.on("data", (chunk: Buffer) => {
			if (stderr.length < MAX_OUTPUT_CHARS) {
				stderr += chunk.toString("utf8").slice(0, MAX_OUTPUT_CHARS - stderr.length);
			}
		});
		child.on("error", (err) => {
			opts.signal.removeEventListener("abort", onAbort);
			reject(err);
		});
		child.on("close", (code) => {
			opts.signal.removeEventListener("abort", onAbort);
			if (opts.signal.aborted) {
				reject(new Error("Cancelled"));
				return;
			}
			resolve({ stdout, stderr, exitCode: code ?? 1 });
		});
	});
}

function defaultRunPiAgent(opts: {
	prompt: string;
	cwd: string;
	model?: WorkflowRuntimeModelInfo;
	signal: AbortSignal;
	onChunk?: (text: string) => void;
}): Promise<{ output: string; costUsd?: number }> {
	return new Promise((resolve, reject) => {
		if (opts.signal.aborted) {
			reject(new Error("Cancelled"));
			return;
		}
		const args = ["--print", "--no-session", "--no-extensions"];
		if (opts.model?.provider && opts.model?.id) {
			args.push("--model", `${opts.model.provider}/${opts.model.id}`);
		}
		args.push("--", opts.prompt);

		const child = spawn("pi", args, {
			cwd: opts.cwd,
			env: { ...process.env, LAZYPI_DISABLE: "1" },
			stdio: ["ignore", "pipe", "pipe"],
		});

		let stdout = "";
		let stderr = "";
		const onAbort = () => {
			try {
				child.kill("SIGTERM");
				setTimeout(() => {
					try {
						child.kill("SIGKILL");
					} catch {
						// ignore
					}
				}, 1500).unref();
			} catch {
				// ignore
			}
		};
		opts.signal.addEventListener("abort", onAbort, { once: true });

		child.stdout?.on("data", (chunk: Buffer) => {
			const text = chunk.toString("utf8");
			if (stdout.length < MAX_OUTPUT_CHARS) {
				stdout += text.slice(0, MAX_OUTPUT_CHARS - stdout.length);
			}
			opts.onChunk?.(stdout);
		});
		child.stderr?.on("data", (chunk: Buffer) => {
			const text = chunk.toString("utf8");
			if (stderr.length < MAX_OUTPUT_CHARS) {
				stderr += text.slice(0, MAX_OUTPUT_CHARS - stderr.length);
			}
		});
		child.on("error", (err) => {
			opts.signal.removeEventListener("abort", onAbort);
			reject(err);
		});
		child.on("close", (code) => {
			opts.signal.removeEventListener("abort", onAbort);
			if (opts.signal.aborted) {
				reject(new Error("Cancelled"));
				return;
			}
			const combined = stdout.trim() || stderr.trim();
			if (code !== 0) {
				reject(new Error(combined || `pi exited with code ${code ?? 1}`));
				return;
			}
			resolve({ output: combined || "(completed with empty output)" });
		});
	});
}

async function detectModifiedFiles(
	runShell: NonNullable<WorkflowRuntimeDeps["runShellCommand"]>,
	cwd: string,
	signal: AbortSignal,
): Promise<string[]> {
	try {
		const res = await runShell({ command: "git status --porcelain", cwd, signal });
		if (res.exitCode !== 0) return [];
		return res.stdout
			.split("\n")
			.map((line) => line.trim())
			.filter(Boolean)
			.map((line) => line.slice(3).trim())
			.filter(Boolean)
			.slice(0, 30);
	} catch {
		return [];
	}
}

interface ActiveRunEntry {
	runner: WorkflowDagRunner;
	definition: WorkflowDefinition;
	goal: string;
	state: WorkflowRunState;
}

interface ActiveLoopEntry {
	runner: IterationLoopRunner;
	config: IterationLoopConfig;
	verifyCommand?: string;
	state: IterationLoopState;
}

export class WorkflowRuntimeManager {
	private readonly deps: WorkflowRuntimeDeps;
	private templates: WorkflowDefinition[] = [];
	private readonly runEntries: ActiveRunEntry[] = [];
	private readonly runById = new Map<string, ActiveRunEntry>();
	private readonly loopEntries: ActiveLoopEntry[] = [];
	private readonly loopById = new Map<string, ActiveLoopEntry>();
	private runSeq = 0;
	private loopSeq = 0;

	constructor(deps: WorkflowRuntimeDeps) {
		this.deps = deps;
		this.reloadTemplates();
	}

	reloadTemplates(): WorkflowDefinition[] {
		const builtins = BUILTIN_TOPOLOGY_ORDER.map((k) => createTopologyTemplate(k));
		const custom = loadWorkflowDefinitions(this.deps.definitionsPath);
		const seen = new Set<string>(builtins.map((b) => b.id));
		const merged = [...builtins];
		for (const def of custom) {
			if (!seen.has(def.id)) {
				merged.push(def);
				seen.add(def.id);
			} else {
				const idx = merged.findIndex((m) => m.id === def.id);
				if (idx >= 0) merged[idx] = def;
			}
		}
		this.templates = merged;
		return this.getTemplates();
	}

	getTemplates(): WorkflowDefinition[] {
		return [...this.templates];
	}

	getRuns(): WorkflowRunState[] {
		return this.runEntries.map((e) => e.state);
	}

	getLoops(): IterationLoopState[] {
		return this.loopEntries.map((e) => e.state);
	}

	findTemplateByQuery(query: string): WorkflowDefinition | undefined {
		const q = query.trim().toLowerCase();
		if (!q) return undefined;
		return (
			this.templates.find((t) => t.topology.toLowerCase() === q) ??
			this.templates.find((t) => t.id.toLowerCase() === q) ??
			this.templates.find((t) => t.name.toLowerCase() === q) ??
			this.templates.find(
				(t) =>
					t.topology.toLowerCase().includes(q) ||
					t.name.toLowerCase().includes(q) ||
					t.id.toLowerCase().includes(q),
			)
		);
	}

	private prepareDefinitionForLaunch(template: WorkflowDefinition, cwd: string): {
		definition: WorkflowDefinition;
		kanbanFileByCardId: Map<string, { file: string; line: number; id: string }>;
	} {
		const kanbanFileByCardId = new Map<string, { file: string; line: number; id: string }>();
		if (template.topology === "org-kanban-dispatch") {
			try {
				const board = loadKanbanBoard({ cwd, files: this.deps.getOrgAgendaFiles?.() });
				const actionable = board.cards.filter((c) => {
					const s = c.status.toUpperCase();
					return s === "TODO" || s === "IN-PROGRESS" || s === "NEXT";
				});
				if (actionable.length > 0) {
					const selected = actionable.slice(0, 6);
					for (const card of selected) {
						kanbanFileByCardId.set(card.id, { file: card.file, line: card.line, id: card.id });
					}
					const dynamicDef = createTopologyTemplate("org-kanban-dispatch", {
						id: template.id,
						name: template.name,
						cards: selected.map((c) => ({ id: c.id, title: c.title, status: c.status })),
					});
					return { definition: dynamicDef, kanbanFileByCardId };
				}
			} catch {
				// Fall back to static template cards if no Org files exist
			}
		}
		return {
			definition: {
				...template,
				nodes: template.nodes.map((n) => ({
					...n,
					dependsOn: [...n.dependsOn],
					metadata: n.metadata ? { ...n.metadata } : undefined,
				})),
			},
			kanbanFileByCardId,
		};
	}

	startTemplate(template: WorkflowDefinition, goalInput?: string): WorkflowRunState {
		const cwd = this.deps.getCwd();
		const goal =
			goalInput?.trim() ||
			this.deps.getDefaultGoal?.()?.trim() ||
			template.description?.trim() ||
			`Execute ${template.name} workflow in ${cwd}`;

		const { definition, kanbanFileByCardId } = this.prepareDefinitionForLaunch(template, cwd);
		const runId = `run-${++this.runSeq}-${definition.topology}`;
		const runAgent = this.deps.runAgentPrompt ?? defaultRunPiAgent;
		const runShell = this.deps.runShellCommand ?? defaultRunShellCommand;

		const runner = new WorkflowDagRunner({
			definition,
			runId,
			executeNode: async (ctx: NodeExecutionContext): Promise<NodeExecutionResult> => {
				const shellCmd =
					typeof ctx.node.metadata?.command === "string"
						? ctx.node.metadata.command.trim()
						: undefined;
				if (shellCmd) {
					const res = await runShell({ command: shellCmd, cwd, signal: ctx.signal });
					const output = [res.stdout.trim(), res.stderr.trim()].filter(Boolean).join("\n") || `(exit ${res.exitCode})`;
					return {
						output,
						verdict: res.exitCode === 0 ? "passed" : "failed",
					};
				}

				const prompt = buildNodePrompt(definition, ctx, goal);
				const result = await runAgent({
					prompt,
					cwd,
					model: this.deps.getModel?.(),
					signal: ctx.signal,
				});
				const verdict = parseVerdictFromOutput(result.output, ctx.node.role);
				return {
					output: result.output,
					costUsd: result.costUsd,
					verdict,
				};
			},
			onCardStatusChange: async (cardId, newStatus) => {
				if (!kanbanFileByCardId.has(cardId)) return;
				try {
					moveCard(cardId, newStatus, { cwd, files: this.deps.getOrgAgendaFiles?.() });
				} catch {
					// Best-effort Org Kanban sync
				}
			},
			onUpdate: (nextState) => {
				entry.state = nextState;
				this.deps.onUpdate?.();
			},
		});

		const entry: ActiveRunEntry = {
			runner,
			definition,
			goal,
			state: runner.getState(),
		};
		this.runEntries.unshift(entry);
		this.runById.set(runId, entry);
		this.deps.onStatusMessage?.(`Started workflow "${definition.name}" (${definition.nodes.length} nodes)`);
		this.deps.onUpdate?.();

		void runner.run().then(
			(finalState) => {
				entry.state = finalState;
				this.deps.onStatusMessage?.(`Workflow "${definition.name}" ${finalState.status}`);
				this.deps.onUpdate?.();
			},
			(err) => {
				entry.state = {
					...entry.state,
					status: "failed",
					error: err instanceof Error ? err.message : String(err),
					finishedAt: Date.now(),
				};
				this.deps.onStatusMessage?.(`Workflow "${definition.name}" failed`);
				this.deps.onUpdate?.();
			},
		);

		return entry.state;
	}

	pauseOrResumeRun(runId: string): boolean {
		const entry = this.runById.get(runId);
		if (!entry) return false;
		if (entry.state.status === "running") {
			entry.runner.pause();
			this.deps.onStatusMessage?.(`Paused workflow "${entry.definition.name}"`);
			this.deps.onUpdate?.();
			return true;
		}
		if (entry.state.status === "paused") {
			entry.runner.resume();
			this.deps.onStatusMessage?.(`Resumed workflow "${entry.definition.name}"`);
			this.deps.onUpdate?.();
			return true;
		}
		return false;
	}

	cancelRun(runId: string): boolean {
		const entry = this.runById.get(runId);
		if (!entry) return false;
		if (entry.state.status !== "running" && entry.state.status !== "paused") return false;
		entry.runner.cancel();
		this.deps.onStatusMessage?.(`Cancelling workflow "${entry.definition.name}"`);
		this.deps.onUpdate?.();
		return true;
	}

	retryRun(runId: string): WorkflowRunState | undefined {
		const entry = this.runById.get(runId);
		if (!entry) return undefined;
		return this.startTemplate(entry.definition, entry.goal);
	}

	startLoop(req: WorkflowStartLoopRequest): IterationLoopState {
		const cwd = this.deps.getCwd();
		const goal = req.goal.trim();
		const loopId = `loop-${++this.loopSeq}`;
		const name = req.name?.trim() || (goal.length > 36 ? `${goal.slice(0, 35)}…` : goal) || `Loop ${this.loopSeq}`;
		const verifyCommand = req.verifyCommand?.trim() || undefined;
		const config: IterationLoopConfig = {
			id: loopId,
			name,
			goal,
			maxIterations: Math.max(1, req.maxIterations ?? 5),
			budgetCapUsd: req.budgetCapUsd,
			maxDurationMs: req.maxDurationMs,
			freshContextHandoff: req.freshContextHandoff ?? true,
			stopOnConsecutiveFailures: 3,
		};

		const runAgent = this.deps.runAgentPrompt ?? defaultRunPiAgent;
		const runShell = this.deps.runShellCommand ?? defaultRunShellCommand;

		const runner = new IterationLoopRunner({
			config,
			runIteration: async (ctx: IterationExecutionContext): Promise<IterationExecutionResult> => {
				const parts = [
					`Ralph autonomous iteration ${ctx.iteration}/${config.maxIterations}.`,
					`Goal: ${ctx.goal}`,
				];
				if (ctx.handoffDigest) {
					parts.push(`Prior iteration handoff:\n${ctx.handoffDigest}`);
				}
				if (verifyCommand) {
					parts.push(`Verification command that will be checked after your turn: ${verifyCommand}`);
				} else {
					parts.push(
						`Work toward the goal and verify your own work. End with "VERDICT: PASSED" once the goal is completely satisfied, or "VERDICT: FAILED" if another iteration is needed.`,
					);
				}
				const res = await runAgent({
					prompt: parts.join("\n\n"),
					cwd,
					model: this.deps.getModel?.(),
					signal: ctx.signal,
				});
				const modifiedFiles = await detectModifiedFiles(runShell, cwd, ctx.signal);
				const firstLine = res.output.split("\n").find((l) => l.trim().length > 0)?.trim() ?? "";
				return {
					output: res.output,
					costUsd: res.costUsd,
					summary: firstLine.slice(0, 200),
					modifiedFiles,
				};
			},
			verify: async (ctx: VerificationContext): Promise<VerificationResult> => {
				if (verifyCommand) {
					const res = await runShell({ command: verifyCommand, cwd, signal: ctx.signal });
					const combined = [res.stdout.trim(), res.stderr.trim()].filter(Boolean).join("\n");
					const tail = combined.split("\n").slice(-6).join(" | ").slice(0, 240);
					return {
						passed: res.exitCode === 0,
						exitCode: res.exitCode,
						summary: tail || (res.exitCode === 0 ? "Verification command passed" : `Exited with code ${res.exitCode}`),
					};
				}
				const verdict = parseVerdictFromOutput(ctx.output, "verifier");
				return {
					passed: verdict === "passed" || verdict === "approved",
					exitCode: verdict === "passed" || verdict === "approved" ? 0 : 1,
					summary:
						verdict === "passed" || verdict === "approved"
							? "Agent reported goal satisfied"
							: "Continuing to next iteration",
				};
			},
			onUpdate: (nextState) => {
				entry.state = nextState;
				this.deps.onUpdate?.();
			},
		});

		const entry: ActiveLoopEntry = {
			runner,
			config,
			verifyCommand,
			state: runner.getState(),
		};
		this.loopEntries.unshift(entry);
		this.loopById.set(loopId, entry);
		this.deps.onStatusMessage?.(`Started Ralph loop "${name}" (max ${config.maxIterations} iters)`);
		this.deps.onUpdate?.();

		void runner.run().then(
			(finalState) => {
				entry.state = finalState;
				this.deps.onStatusMessage?.(`Loop "${name}" finished (${finalState.status})`);
				this.deps.onUpdate?.();
			},
			(err) => {
				entry.state = {
					...entry.state,
					status: "failed",
					stopReason: err instanceof Error ? err.message : String(err),
					finishedAt: Date.now(),
				};
				this.deps.onStatusMessage?.(`Loop "${name}" failed`);
				this.deps.onUpdate?.();
			},
		);

		return entry.state;
	}

	cancelLoop(loopId: string): boolean {
		const entry = this.loopById.get(loopId);
		if (!entry) return false;
		if (entry.state.status !== "running") return false;
		entry.runner.cancel();
		this.deps.onStatusMessage?.(`Cancelling loop "${entry.config.name}"`);
		this.deps.onUpdate?.();
		return true;
	}

	dispose(): void {
		for (const entry of this.runEntries) {
			if (entry.state.status === "running" || entry.state.status === "paused") {
				entry.runner.cancel();
			}
		}
		for (const entry of this.loopEntries) {
			if (entry.state.status === "running") {
				entry.runner.cancel();
			}
		}
	}
}
