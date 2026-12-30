import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { shellQuotePosix as posixQuote } from "./herdr-bridge.ts";
import { loadKanbanBoard, moveCard } from "./org-kanban.ts";
import { formatPresetContextBlock } from "./presets-store.ts";
import type { ManagedMcpServer, ManagedSkill, SubagentPreset, ThreadNode, ThreadStatus } from "./types.ts";
import {
	createTopologyTemplate, deleteWorkflowDefinition, IterationLoopRunner, loadWorkflowDefinitions,
	upsertWorkflowDefinition, WorkflowDagRunner, type IterationExecutionContext, type IterationExecutionResult,
	type IterationLoopConfig, type IterationLoopState, type NodeExecutionContext, type NodeExecutionResult,
	type NodeVerdict, type TopologyKind, type VerificationContext, type VerificationResult,
	type WorkflowDefinition, type WorkflowRunState,
} from "./workflows.ts";

export interface WorkflowRuntimeModelInfo {
	provider: string;
	id: string;
}

export interface WorkflowStartLoopRequest {
	name?: string;
	goal: string;
	verifyCommand?: string;
	preset?: string;
	maxIterations?: number;
	budgetCapUsd?: number;
	maxDurationMs?: number;
	freshContextHandoff?: boolean;
}

export interface WorkflowAgentRunRequest {
	prompt: string;
	cwd: string;
	model?: WorkflowRuntimeModelInfo;
	preset?: SubagentPreset;
	skills?: readonly ManagedSkill[];
	mcpServers?: readonly ManagedMcpServer[];
	signal: AbortSignal;
	onChunk?: (text: string) => void;
}

export interface WorkflowHerdrPaneInfo {
	workspaceId?: string;
	tabId?: string;
	paneId: string;
}

export interface WorkflowHerdrExecutor {
	isAvailable: () => boolean;
	getWorkspaceId: () => string | undefined;
	spawnCommandInNewTab: (opts: {
		workspaceId?: string;
		cwd: string;
		label: string;
		command: string;
		focus?: boolean;
	}) => Promise<{ ok: boolean; workspaceId?: string; tabId?: string; paneId?: string; error?: string }>;
	closePane: (paneId: string) => Promise<boolean>;
	focusPane?: (paneId: string, workspaceId?: string, tabId?: string) => Promise<boolean>;
}

export interface WorkflowRuntimeDeps {
	getCwd: () => string;
	getDefaultGoal?: () => string | undefined;
	getModel?: () => WorkflowRuntimeModelInfo | undefined;
	getOrgAgendaFiles?: () => string[] | undefined;
	getPresets?: () => readonly SubagentPreset[];
	getAvailableSkills?: () => readonly ManagedSkill[];
	getAvailableMcpServers?: () => readonly ManagedMcpServer[];
	herdr?: WorkflowHerdrExecutor;
	runAgentPrompt?: (opts: WorkflowAgentRunRequest) => Promise<{ output: string; costUsd?: number }>;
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
const combineOutput = (stdout: string, stderr: string): string => [stdout.trim(), stderr.trim()].filter(Boolean).join("\n");

export function parseVerdictFromOutput(output: string, role?: string, hasLoopBack = false): NodeVerdict | undefined {
	const explicit = output.match(/VERDICT\s*:\s*(APPROVED|CHANGES_REQUESTED|PASSED|FAILED)/i);
	if (explicit) return explicit[1]!.toLowerCase() as NodeVerdict;
	if (hasLoopBack || role === "reviewer") {
		if (/\bchanges[ _-]?requested\b/i.test(output) || /\brequest(?:s|ed)?\s+changes\b/i.test(output)) return "changes_requested";
		if (hasLoopBack && /\b(?:failed|failing)\b/i.test(output) && !/\b0\s+failed\b/i.test(output)) return "failed";
		return "approved";
	}
	if (role === "verifier") return /\b(?:failed|failing|error)\b/i.test(output) && !/\b0\s+failed\b/i.test(output) ? "failed" : "passed";
	return undefined;
}

export function buildNodePrompt(
	definition: WorkflowDefinition, ctx: NodeExecutionContext, goal: string, preset?: SubagentPreset,
	mcpServers: readonly ManagedMcpServer[] = [], skills: readonly ManagedSkill[] = [],
): string {
	const sections = [
		`You are executing node "${ctx.node.name}" (id: ${ctx.node.id}${ctx.node.preset ? `, preset: @${ctx.node.preset}` : ""}) inside the "${definition.name}" (${definition.topology}) workflow.`,
		`Overall Goal: ${goal}`,
	];
	if (ctx.node.prompt) sections.push(`Node Instructions: ${ctx.node.prompt}`);
	if (preset && (preset.skills.length || (preset.visibleSkills?.length ?? 0) > 0)) {
		const block = formatPresetContextBlock([preset], mcpServers, skills);
		if (block.trim()) sections.push(block);
	}
	const upstream = Object.entries(ctx.upstreamOutputs);
	if (upstream.length) sections.push(`Upstream Outputs:\n${upstream.map(([id, output]) =>
		`--- Upstream [${id}] ---\n${output.slice(0, 6000)}`).join("\n\n")}`);
	if (ctx.feedback) sections.push(`Feedback from previous round (round ${ctx.round}):\n${ctx.feedback.slice(0, 4000)}`);
	if (ctx.node.retryTargetNodeId || ctx.node.role === "reviewer") sections.push(
		`Evaluate the upstream work. End your response with either "VERDICT: APPROVED" to continue or "VERDICT: CHANGES_REQUESTED" followed by concrete findings to loop back to "${ctx.node.retryTargetNodeId ?? "upstream"}".`,
	);
	else if (ctx.node.role === "verifier") sections.push("Verify the implementation. End your response with either \"VERDICT: PASSED\" or \"VERDICT: FAILED\" and summarize the result.");
	else sections.push("Complete this workflow stage concisely and summarize what you produced or changed.");
	return sections.join("\n\n");
}

export function buildPiArgsForPreset(opts: {
	prompt: string; model?: WorkflowRuntimeModelInfo; preset?: SubagentPreset; skills?: readonly ManagedSkill[];
}): string[] {
	const args = ["--print", "--no-session"], preset = opts.preset;
	const model = preset?.model?.trim() || (opts.model?.provider && opts.model.id ? `${opts.model.provider}/${opts.model.id}` : undefined);
	if (model) args.push("--model", model);
	if (preset?.thinking) args.push("--thinking", preset.thinking);
	if (preset?.systemPrompt?.trim()) args.push("--append-system-prompt", preset.systemPrompt.trim());
	if (preset) {
		const tools = [...preset.tools, ...preset.mcpServers.map((s) => s.trim()).filter(Boolean).map((s) => `mcp__${s}__*`)];
		if (tools.length) args.push("--tools", [...new Set(tools)].join(","));
		if (!preset.mcpServers.length && preset.tools.length) args.push("--no-mcp");
		if (opts.skills?.length) {
			const names = new Set([...preset.skills, ...(preset.visibleSkills ?? [])].map((s) => s.toLowerCase())), paths = new Set<string>();
			for (const skill of opts.skills) if (names.has(skill.name.toLowerCase()) && skill.filePath && existsSync(skill.filePath) && !paths.has(skill.filePath)) {
				paths.add(skill.filePath); args.push("--skill", skill.filePath);
			}
		}
	}
	args.push("--", opts.prompt);
	return args;
}

async function runInHerdrPane(opts: {
	herdr: WorkflowHerdrExecutor; cwd: string; label: string; shellBody: string; promptContent?: string;
	signal: AbortSignal; onPaneSpawned?: (info: WorkflowHerdrPaneInfo) => void;
}): Promise<{ ok: true; output: string; exitCode: number; pane: WorkflowHerdrPaneInfo } | { ok: false }> {
	if (opts.signal.aborted) throw new Error("Cancelled");
	const tmpDir = mkdtempSync(join(tmpdir(), "lazypi-wf-"));
	const promptPath = join(tmpDir, "prompt.txt"), outputPath = join(tmpDir, "output.log");
	const exitPath = join(tmpDir, "exit.code"), exitTmpPath = join(tmpDir, "exit.code.tmp"), scriptPath = join(tmpDir, "run.sh");
	if (opts.promptContent !== undefined) writeFileSync(promptPath, opts.promptContent, "utf8");
	const cleanup = () => { try { rmSync(tmpDir, { recursive: true, force: true }); } catch {} };
	writeFileSync(scriptPath, [
		"#!/usr/bin/env bash", "set -o pipefail", "export LAZYPI_DISABLE=1", `PROMPT_FILE=${posixQuote(promptPath)}`,
		`(${opts.shellBody}) 2>&1 | tee ${posixQuote(outputPath)}`, "EXIT_CODE=${PIPESTATUS[0]}",
		`printf '%s' "$EXIT_CODE" > ${posixQuote(exitTmpPath)} && mv ${posixQuote(exitTmpPath)} ${posixQuote(exitPath)}`, "exit $EXIT_CODE",
	].join("\n") + "\n", { encoding: "utf8", mode: 0o700 });
	const spawned = await opts.herdr.spawnCommandInNewTab({ workspaceId: opts.herdr.getWorkspaceId(), cwd: opts.cwd,
		label: opts.label, command: `bash ${posixQuote(scriptPath)}`, focus: false });
	if (!spawned.ok || !spawned.paneId) { cleanup(); return { ok: false }; }
	const pane = { paneId: spawned.paneId, tabId: spawned.tabId, workspaceId: spawned.workspaceId };
	opts.onPaneSpawned?.(pane);
	return new Promise((resolve, reject) => {
		let settled = false;
		const onAbort = () => {
			if (settled) return;
			settled = true; void opts.herdr.closePane(pane.paneId); clearInterval(timer);
			opts.signal.removeEventListener("abort", onAbort); cleanup(); reject(new Error("Cancelled"));
		};
		opts.signal.addEventListener("abort", onAbort, { once: true });
		const timer = setInterval(() => {
			if (settled) return;
			if (opts.signal.aborted) { onAbort(); return; }
			if (!existsSync(exitPath)) return;
			settled = true;
			let exitCode = 1, output = "";
			try {
				const parsed = Number.parseInt(readFileSync(exitPath, "utf8").trim(), 10);
				if (Number.isFinite(parsed)) exitCode = parsed;
			} catch {}
			try { if (existsSync(outputPath)) output = readFileSync(outputPath, "utf8").slice(0, MAX_OUTPUT_CHARS); } catch {}
			clearInterval(timer); opts.signal.removeEventListener("abort", onAbort); cleanup();
			resolve({ ok: true, output, exitCode, pane });
		}, 150);
		timer.unref?.();
	});
}

type ShellResult = { stdout: string; stderr: string; exitCode: number };

function spawnCaptured(command: string, args: string[], opts: {
	cwd: string; signal: AbortSignal; onChunk?: (text: string) => void;
}): Promise<ShellResult> {
	return new Promise((resolve, reject) => {
		if (opts.signal.aborted) { reject(new Error("Cancelled")); return; }
		const child = spawn(command, args, { cwd: opts.cwd, env: { ...process.env, LAZYPI_DISABLE: "1" }, stdio: ["ignore", "pipe", "pipe"] });
		let stdout = "", stderr = "";
		const onAbort = () => {
			try {
				child.kill("SIGTERM");
				setTimeout(() => { try { child.kill("SIGKILL"); } catch {} }, 1500).unref();
			} catch {}
		};
		opts.signal.addEventListener("abort", onAbort, { once: true });
		child.stdout?.on("data", (chunk: Buffer) => {
			const value = chunk.toString("utf8");
			if (stdout.length < MAX_OUTPUT_CHARS) stdout += value.slice(0, MAX_OUTPUT_CHARS - stdout.length);
			opts.onChunk?.(stdout);
		});
		child.stderr?.on("data", (chunk: Buffer) => {
			if (stderr.length < MAX_OUTPUT_CHARS) stderr += chunk.toString("utf8").slice(0, MAX_OUTPUT_CHARS - stderr.length);
		});
		child.on("error", (err) => { opts.signal.removeEventListener("abort", onAbort); reject(err); });
		child.on("close", (code) => {
			opts.signal.removeEventListener("abort", onAbort);
			if (opts.signal.aborted) reject(new Error("Cancelled"));
			else resolve({ stdout, stderr, exitCode: code ?? 1 });
		});
	});
}

const defaultRunShellCommand = (opts: { command: string; cwd: string; signal: AbortSignal }): Promise<ShellResult> =>
	spawnCaptured("bash", ["-lc", opts.command], opts);

async function defaultRunPiAgent(opts: WorkflowAgentRunRequest): Promise<{ output: string; costUsd?: number }> {
	const result = await spawnCaptured("pi", buildPiArgsForPreset(opts), opts);
	const combined = result.stdout.trim() || result.stderr.trim();
	if (result.exitCode !== 0) throw new Error(combined || `pi exited with code ${result.exitCode}`);
	return { output: combined || "(completed with empty output)" };
}

async function detectModifiedFiles(
	runShell: NonNullable<WorkflowRuntimeDeps["runShellCommand"]>, cwd: string, signal: AbortSignal,
): Promise<string[]> {
	try {
		const res = await runShell({ command: "git status --porcelain", cwd, signal });
		return res.exitCode ? [] : res.stdout.split("\n").map((line) => line.trim()).filter(Boolean)
			.map((line) => line.slice(3).trim()).filter(Boolean).slice(0, 30);
	} catch { return []; }
}

interface ActiveRunEntry {
	runner: WorkflowDagRunner;
	definition: WorkflowDefinition;
	goal: string;
	state: WorkflowRunState;
	nodePanes: Map<string, WorkflowHerdrPaneInfo>;
}
interface ActiveLoopEntry {
	runner: IterationLoopRunner;
	config: IterationLoopConfig;
	verifyCommand?: string;
	state: IterationLoopState;
}
export type TemplateSourceKind = "builtin" | "override" | "custom";

function attachPaneMeta(state: WorkflowRunState, panes: Map<string, WorkflowHerdrPaneInfo>): WorkflowRunState {
	if (!panes.size) return state;
	const nodes = { ...state.nodes };
	for (const [id, pane] of panes) if (nodes[id]) nodes[id] = { ...nodes[id]!, metadata: { ...nodes[id]!.metadata,
		herdrPaneId: pane.paneId, herdrTabId: pane.tabId, herdrWorkspaceId: pane.workspaceId } };
	return { ...state, nodes };
}

export class WorkflowRuntimeManager {
	private readonly deps: WorkflowRuntimeDeps;
	private templates: WorkflowDefinition[] = [];
	private readonly builtinIds = new Set<string>();
	private readonly customIds = new Set<string>();
	private readonly runEntries: ActiveRunEntry[] = [];
	private readonly runById = new Map<string, ActiveRunEntry>();
	private readonly loopEntries: ActiveLoopEntry[] = [];
	private readonly loopById = new Map<string, ActiveLoopEntry>();
	private runSeq = 0;
	private loopSeq = 0;

	constructor(deps: WorkflowRuntimeDeps) { this.deps = deps; this.reloadTemplates(); }
	private notify(message?: string): void { if (message) this.deps.onStatusMessage?.(message); this.deps.onUpdate?.(); }

	reloadTemplates(): WorkflowDefinition[] {
		const builtins = BUILTIN_TOPOLOGY_ORDER.map((kind) => createTopologyTemplate(kind));
		this.builtinIds.clear(); this.customIds.clear();
		for (const item of builtins) this.builtinIds.add(item.id);
		const custom = loadWorkflowDefinitions(this.deps.definitionsPath);
		for (const item of custom) this.customIds.add(item.id);
		const merged = new Map(builtins.map((item) => [item.id, item]));
		for (const item of custom) merged.set(item.id, item);
		this.templates = [...merged.values()];
		return this.getTemplates();
	}

	getTemplateSource(id: string): TemplateSourceKind {
		return this.customIds.has(id) ? this.builtinIds.has(id) ? "override" : "custom" : "builtin";
	}

	getCustomTemplateIds(): ReadonlySet<string> { return this.customIds; }
	getBuiltinTemplateIds(): ReadonlySet<string> { return this.builtinIds; }

	saveTemplate(definition: WorkflowDefinition, originalId?: string): { ok: boolean; errors?: string[] } {
		const result = upsertWorkflowDefinition(definition, { filePath: this.deps.definitionsPath, originalId });
		if (!result.ok) return { ok: false, errors: result.errors };
		this.reloadTemplates(); this.notify(`Saved workflow "${definition.name}"`); return { ok: true };
	}

	deleteTemplate(id: string): { ok: boolean; removed: boolean } {
		const source = this.getTemplateSource(id);
		if (source === "builtin") {
			this.deps.onStatusMessage?.("Built-in templates cannot be deleted (press e to customize or d to duplicate)");
			return { ok: false, removed: false };
		}
		const result = deleteWorkflowDefinition(id, this.deps.definitionsPath);
		this.reloadTemplates();
		if (result.removed) this.notify(source === "override" ? `Reset built-in workflow "${id}" to default` : `Deleted workflow "${id}"`);
		return { ok: result.ok, removed: result.removed };
	}

	getTemplates(): WorkflowDefinition[] { return [...this.templates]; }
	getPresets(): readonly SubagentPreset[] { return this.deps.getPresets?.() ?? []; }

	resolvePreset(name?: string): SubagentPreset | undefined {
		const clean = name?.trim().toLowerCase();
		return clean ? this.getPresets().find((p) => p.name.toLowerCase() === clean) : undefined;
	}

	getRuns(): WorkflowRunState[] { return this.runEntries.map((e) => e.state); }
	getLoops(): IterationLoopState[] { return this.loopEntries.map((e) => e.state); }

	findTemplateByQuery(query: string): WorkflowDefinition | undefined {
		const q = query.trim().toLowerCase();
		if (!q) return undefined;
		const fields = (t: WorkflowDefinition) => [t.id, t.topology, t.name].map((s) => s.toLowerCase());
		return this.templates.find((t) => fields(t).includes(q)) ?? this.templates.find((t) => fields(t).some((s) => s.includes(q)));
	}

	private prepareDefinitionForLaunch(template: WorkflowDefinition, cwd: string): {
		definition: WorkflowDefinition; kanbanFileByCardId: Map<string, { file: string; line: number; id: string }>;
	} {
		const kanbanFileByCardId = new Map<string, { file: string; line: number; id: string }>();
		if (template.topology === "org-kanban-dispatch") try {
			const board = loadKanbanBoard({ cwd, files: this.deps.getOrgAgendaFiles?.() });
			const selected = board.cards.filter((c) => ["TODO", "IN-PROGRESS", "NEXT"].includes(c.status.toUpperCase())).slice(0, 6);
			if (selected.length) {
				for (const card of selected) kanbanFileByCardId.set(card.id, { file: card.filePath, line: card.lineNumber, id: card.id });
				const workerPreset = template.nodes.find((n) => n.id !== "kanban-summary" && n.preset)?.preset;
				const summaryPreset = template.nodes.find((n) => n.id === "kanban-summary" && n.preset)?.preset;
				const definition = createTopologyTemplate("org-kanban-dispatch", { id: template.id, name: template.name,
					cards: selected.map((c) => ({ id: c.id, title: c.title, status: c.status })) });
				for (const node of definition.nodes) {
					if (node.id === "kanban-summary" && summaryPreset) node.preset = summaryPreset;
					else if (node.id !== "kanban-summary" && workerPreset) node.preset = workerPreset;
				}
				return { definition, kanbanFileByCardId };
			}
		} catch {}
		return { definition: { ...template, nodes: template.nodes.map((n) => ({ ...n, dependsOn: [...n.dependsOn],
			metadata: n.metadata ? { ...n.metadata } : undefined })) }, kanbanFileByCardId };
	}

	startTemplate(template: WorkflowDefinition, goalInput?: string): WorkflowRunState {
		const cwd = this.deps.getCwd();
		const goal = goalInput?.trim() || this.deps.getDefaultGoal?.()?.trim() || template.description?.trim() || `Execute ${template.name} workflow in ${cwd}`;
		const { definition, kanbanFileByCardId } = this.prepareDefinitionForLaunch(template, cwd);
		const runId = `run-${++this.runSeq}-${definition.topology}`, nodePanes = new Map<string, WorkflowHerdrPaneInfo>();
		const runAgent = this.deps.runAgentPrompt ?? defaultRunPiAgent, runShell = this.deps.runShellCommand ?? defaultRunShellCommand;
		let entry: ActiveRunEntry;
		const updatePanes = (state: WorkflowRunState) => attachPaneMeta(state, nodePanes);
		const runner = new WorkflowDagRunner({
			definition, runId,
			executeNode: async (ctx: NodeExecutionContext): Promise<NodeExecutionResult> => {
				const shellCmd = typeof ctx.node.metadata?.command === "string" ? ctx.node.metadata.command.trim() : undefined;
				const useHerdr = Boolean(this.deps.herdr?.isAvailable()), label = `wf: ${ctx.node.id}${ctx.node.preset ? ` (@${ctx.node.preset})` : ""}`;
				const onPaneSpawned = (pane: WorkflowHerdrPaneInfo) => {
					nodePanes.set(ctx.node.id, pane); entry.state = updatePanes(entry.state); this.deps.onUpdate?.();
				};
				if (shellCmd) {
					if (useHerdr && !this.deps.runShellCommand && this.deps.herdr) {
						const result = await runInHerdrPane({ herdr: this.deps.herdr, cwd, label, shellBody: shellCmd, signal: ctx.signal, onPaneSpawned });
						if (result.ok) return { output: result.output.trim() || `(exit ${result.exitCode})`, verdict: result.exitCode === 0 ? "passed" : "failed" };
					}
					const result = await runShell({ command: shellCmd, cwd, signal: ctx.signal });
					return { output: combineOutput(result.stdout, result.stderr) || `(exit ${result.exitCode})`, verdict: result.exitCode === 0 ? "passed" : "failed" };
				}
				const preset = this.resolvePreset(ctx.node.preset), skills = this.deps.getAvailableSkills?.() ?? [];
				const mcpServers = this.deps.getAvailableMcpServers?.() ?? [];
				const prompt = buildNodePrompt(definition, ctx, goal, preset, mcpServers, skills);
				if (useHerdr && !this.deps.runAgentPrompt && this.deps.herdr) {
					const flags = buildPiArgsForPreset({ prompt: "", model: this.deps.getModel?.(), preset, skills }).slice(0, -1).map(posixQuote).join(" ");
					const result = await runInHerdrPane({ herdr: this.deps.herdr, cwd, label, promptContent: prompt,
						shellBody: `pi ${flags} "$(cat "$PROMPT_FILE")"`, signal: ctx.signal, onPaneSpawned });
					if (result.ok) {
						const output = result.output.trim();
						if (result.exitCode !== 0) throw new Error(output || `pi exited with code ${result.exitCode}`);
						const finalOutput = output || "(completed with empty output)";
						return { output: finalOutput, verdict: parseVerdictFromOutput(finalOutput, ctx.node.role, Boolean(ctx.node.retryTargetNodeId)) };
					}
				}
				const result = await runAgent({ prompt, cwd, model: this.deps.getModel?.(), preset, skills, mcpServers, signal: ctx.signal });
				return { output: result.output, costUsd: result.costUsd,
					verdict: parseVerdictFromOutput(result.output, ctx.node.role, Boolean(ctx.node.retryTargetNodeId)) };
			},
			onCardStatusChange: async (cardId, newStatus) => {
				if (!kanbanFileByCardId.has(cardId)) return;
				try { moveCard(cardId, newStatus, { cwd, files: this.deps.getOrgAgendaFiles?.() }); } catch {}
			},
			onUpdate: (state) => { entry.state = updatePanes(state); this.deps.onUpdate?.(); },
		});
		entry = { runner, definition, goal, state: runner.getState(), nodePanes };
		this.runEntries.unshift(entry); this.runById.set(runId, entry);
		this.notify(`Started workflow "${definition.name}" (${definition.nodes.length} nodes)`);
		void runner.run().then((state) => {
			entry.state = updatePanes(state); this.notify(`Workflow "${definition.name}" ${state.status}`);
		}, (err) => {
			entry.state = { ...entry.state, status: "failed", error: err instanceof Error ? err.message : String(err), finishedAt: Date.now() };
			this.notify(`Workflow "${definition.name}" failed`);
		});
		return entry.state;
	}

	pauseOrResumeRun(runId: string): boolean {
		const entry = this.runById.get(runId);
		if (!entry) return false;
		if (entry.state.status === "running") { entry.runner.pause(); this.notify(`Paused workflow "${entry.definition.name}"`); return true; }
		if (entry.state.status === "paused") { entry.runner.resume(); this.notify(`Resumed workflow "${entry.definition.name}"`); return true; }
		return false;
	}

	cancelRun(runId: string): boolean {
		const entry = this.runById.get(runId);
		if (!entry || (entry.state.status !== "running" && entry.state.status !== "paused")) return false;
		entry.runner.cancel(); this.notify(`Cancelling workflow "${entry.definition.name}"`); return true;
	}

	retryRun(runId: string): WorkflowRunState | undefined {
		const entry = this.runById.get(runId);
		return entry ? this.startTemplate(entry.definition, entry.goal) : undefined;
	}

	startLoop(req: WorkflowStartLoopRequest): IterationLoopState {
		const cwd = this.deps.getCwd(), goal = req.goal.trim(), loopId = `loop-${++this.loopSeq}`;
		const presetName = req.preset?.trim() || undefined, preset = this.resolvePreset(presetName), verifyCommand = req.verifyCommand?.trim() || undefined;
		const name = req.name?.trim() || (presetName ? `[@${presetName}] ` : "") + (goal.length > 36 ? `${goal.slice(0, 35)}…` : goal || `Loop ${this.loopSeq}`);
		const config: IterationLoopConfig = { id: loopId, name, goal, preset: presetName, model: preset?.model || undefined,
			thinking: preset?.thinking || undefined, maxIterations: Math.max(1, req.maxIterations ?? 5), budgetCapUsd: req.budgetCapUsd,
			maxDurationMs: req.maxDurationMs, freshContextHandoff: req.freshContextHandoff ?? true, stopOnConsecutiveFailures: 3 };
		const runAgent = this.deps.runAgentPrompt ?? defaultRunPiAgent, runShell = this.deps.runShellCommand ?? defaultRunShellCommand;
		let entry: ActiveLoopEntry;
		const runner = new IterationLoopRunner({
			config,
			runIteration: async (ctx: IterationExecutionContext): Promise<IterationExecutionResult> => {
				const resolved = this.resolvePreset(presetName), skills = this.deps.getAvailableSkills?.() ?? [], mcpServers = this.deps.getAvailableMcpServers?.() ?? [];
				const parts = [`Ralph autonomous iteration ${ctx.iteration}/${config.maxIterations}${presetName ? ` (preset: @${presetName})` : ""}.`, `Goal: ${ctx.goal}`];
				if (resolved && (resolved.skills.length || (resolved.visibleSkills?.length ?? 0) > 0)) {
					const block = formatPresetContextBlock([resolved], mcpServers, skills);
					if (block.trim()) parts.push(block);
				}
				if (ctx.handoffDigest) parts.push(`Prior iteration handoff:\n${ctx.handoffDigest}`);
				parts.push(verifyCommand ? `Verification command that will be checked after your turn: ${verifyCommand}` :
					`Work toward the goal and verify your own work. End with "VERDICT: PASSED" once the goal is completely satisfied, or "VERDICT: FAILED" if another iteration is needed.`);
				const result = await runAgent({ prompt: parts.join("\n\n"), cwd, model: this.deps.getModel?.(), preset: resolved, skills, mcpServers, signal: ctx.signal });
				const modifiedFiles = await detectModifiedFiles(runShell, cwd, ctx.signal);
				const firstLine = result.output.split("\n").find((line) => line.trim())?.trim() ?? "";
				return { output: result.output, costUsd: result.costUsd, summary: firstLine.slice(0, 200), modifiedFiles };
			},
			verify: async (ctx: VerificationContext): Promise<VerificationResult> => {
				if (verifyCommand) {
					const result = await runShell({ command: verifyCommand, cwd, signal: ctx.signal });
					const tail = combineOutput(result.stdout, result.stderr).split("\n").slice(-6).join(" | ").slice(0, 240);
					return { passed: result.exitCode === 0, exitCode: result.exitCode,
						summary: tail || (result.exitCode === 0 ? "Verification command passed" : `Exited with code ${result.exitCode}`) };
				}
				const verdict = parseVerdictFromOutput(ctx.output, "verifier"), passed = verdict === "passed" || verdict === "approved";
				return { passed, exitCode: passed ? 0 : 1, summary: passed ? "Agent reported goal satisfied" : "Continuing to next iteration" };
			},
			onUpdate: (state) => { entry.state = state; this.deps.onUpdate?.(); },
		});
		entry = { runner, config, verifyCommand, state: runner.getState() };
		this.loopEntries.unshift(entry); this.loopById.set(loopId, entry);
		this.notify(`Started Ralph loop "${name}" (max ${config.maxIterations} iters)`);
		void runner.run().then((state) => { entry.state = state; this.notify(`Loop "${name}" finished (${state.status})`); }, (err) => {
			entry.state = { ...entry.state, status: "failed", stopReason: err instanceof Error ? err.message : String(err), finishedAt: Date.now() };
			this.notify(`Loop "${name}" failed`);
		});
		return entry.state;
	}

	cancelLoop(loopId: string): boolean {
		const entry = this.loopById.get(loopId);
		if (!entry || entry.state.status !== "running") return false;
		entry.runner.cancel(); this.notify(`Cancelling loop "${entry.config.name}"`); return true;
	}

	dismissRun(runId: string): boolean {
		const entry = this.runById.get(runId);
		if (!entry) return false;
		if (entry.state.status === "running" || entry.state.status === "paused") entry.runner.cancel();
		if (this.deps.herdr?.isAvailable()) for (const pane of entry.nodePanes.values()) void this.deps.herdr.closePane(pane.paneId);
		this.runById.delete(runId); this.removeEntry(this.runEntries, entry); this.deps.onUpdate?.(); return true;
	}

	dismissLoop(loopId: string): boolean {
		const entry = this.loopById.get(loopId);
		if (!entry) return false;
		if (entry.state.status === "running") entry.runner.cancel();
		this.loopById.delete(loopId); this.removeEntry(this.loopEntries, entry); this.deps.onUpdate?.(); return true;
	}

	private removeEntry<T>(entries: T[], entry: T): void { const index = entries.indexOf(entry); if (index >= 0) entries.splice(index, 1); }

	dispose(): void {
		for (const entry of this.runEntries) if (entry.state.status === "running" || entry.state.status === "paused") entry.runner.cancel();
		for (const entry of this.loopEntries) if (entry.state.status === "running") entry.runner.cancel();
	}
}

export type ParsedWorkflowThreadTarget = { kind: "run"; runId: string } |
	{ kind: "node"; runId: string; nodeId: string } | { kind: "loop"; loopId: string };

export function parseWorkflowThreadSessionPath(sessionPath: string): ParsedWorkflowThreadTarget | null {
	const node = sessionPath.match(/^workflow:\/\/run\/([^/]+)\/node\/([^/]+)$/);
	if (node) return { kind: "node", runId: decodeURIComponent(node[1]!), nodeId: decodeURIComponent(node[2]!) };
	const run = sessionPath.match(/^workflow:\/\/run\/([^/]+)$/);
	if (run) return { kind: "run", runId: decodeURIComponent(run[1]!) };
	const loop = sessionPath.match(/^workflow:\/\/loop\/([^/]+)$/);
	return loop ? { kind: "loop", loopId: decodeURIComponent(loop[1]!) } : null;
}

const RUN_STATUS_THREAD: Record<WorkflowRunState["status"], ThreadStatus> = {
	idle: "idle", running: "working", paused: "blocked", completed: "done", failed: "error", cancelled: "cancelled",
};
const NODE_STATUS_THREAD: Record<string, ThreadStatus> = {
	pending: "idle", running: "working", completed: "done", failed: "error", cancelled: "cancelled", skipped: "cancelled",
};
const LOOP_STATUS_THREAD: Record<IterationLoopState["status"], ThreadStatus> = {
	idle: "idle", running: "working", completed: "done", cancelled: "cancelled", failed: "error",
	consecutive_failures: "error", timeout: "error", budget_cap: "error", max_iterations: "error",
};

export function buildWorkflowThreadNodes(
	runs: readonly WorkflowRunState[], loops: readonly IterationLoopState[],
	options: { cwd: string; projectRoot?: string; projectName?: string },
): ThreadNode[] {
	const nodes: ThreadNode[] = [], now = Date.now();
	const base = { resolved: false, cwd: options.cwd, projectRoot: options.projectRoot, projectName: options.projectName,
		isCurrent: false, prefix: "", hasChildren: false, childCount: 0, isSynthetic: true };
	for (const run of runs) {
		const runPath = `workflow://run/${encodeURIComponent(run.runId)}`, createdMs = run.startedAt ?? now, modifiedMs = run.finishedAt ?? createdMs;
		const done = run.nodeOrder.filter((id) => run.nodes[id]?.status === "completed").length;
		nodes.push({ ...base, id: `wf-run:${run.runId}`, sessionPath: runPath, kind: "main",
			name: `wf: ${run.name} (${done}/${run.nodeOrder.length})`, status: RUN_STATUS_THREAD[run.status] ?? "idle", depth: 0,
			hasChildren: run.nodeOrder.length > 0, childCount: run.nodeOrder.length, messageCount: run.rounds, createdMs, modifiedMs,
			summary: run.error ?? `${run.topology} · ${run.status}` });
		for (const id of run.nodeOrder) {
			const ns = run.nodes[id];
			if (!ns) continue;
			const cmd = typeof ns.metadata?.command === "string" ? ns.metadata.command : undefined;
			nodes.push({ ...base, id: `wf-node:${run.runId}:${ns.id}`,
				sessionPath: `workflow://run/${encodeURIComponent(run.runId)}/node/${encodeURIComponent(ns.id)}`, parentSessionPath: runPath,
				kind: "subagent", name: `${ns.id}${cmd ? ` ($ ${cmd})` : ns.preset ? ` (@${ns.preset})` : ""}`,
				status: NODE_STATUS_THREAD[ns.status] ?? "idle", paneId: typeof ns.metadata?.herdrPaneId === "string" ? ns.metadata.herdrPaneId : undefined,
				tabId: typeof ns.metadata?.herdrTabId === "string" ? ns.metadata.herdrTabId : undefined,
				workspaceId: typeof ns.metadata?.herdrWorkspaceId === "string" ? ns.metadata.herdrWorkspaceId : undefined,
				depth: 1, messageCount: ns.retries, createdMs: ns.startedAt ?? createdMs, modifiedMs: ns.finishedAt ?? ns.startedAt ?? modifiedMs,
				summary: ns.error ?? ns.output?.slice(0, 140) });
		}
	}
	for (const loop of loops) nodes.push({ ...base, id: `wf-loop:${loop.config.id}`,
		sessionPath: `workflow://loop/${encodeURIComponent(loop.config.id)}`, kind: "main",
		name: `loop: ${loop.config.name}${loop.config.preset ? ` (@${loop.config.preset})` : ""} (${loop.currentIteration}/${loop.config.maxIterations})`,
		status: LOOP_STATUS_THREAD[loop.status] ?? "idle", depth: 0, messageCount: loop.currentIteration,
		createdMs: loop.startedAt ?? now, modifiedMs: loop.finishedAt ?? loop.startedAt ?? now, summary: loop.stopReason ?? loop.config.goal });
	return nodes;
}
