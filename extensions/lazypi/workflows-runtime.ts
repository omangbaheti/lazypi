import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadKanbanBoard, moveCard } from "./org-kanban.ts";
import { formatPresetContextBlock } from "./presets-store.ts";
import type { ManagedMcpServer, ManagedSkill, SubagentPreset, ThreadNode, ThreadStatus } from "./types.ts";
import {
	createTopologyTemplate,
	deleteWorkflowDefinition,
	IterationLoopRunner,
	loadWorkflowDefinitions,
	upsertWorkflowDefinition,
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
	/** Optional custom LLM/agent runner override (primarily for tests or custom backends). */
	runAgentPrompt?: (opts: WorkflowAgentRunRequest) => Promise<{ output: string; costUsd?: number }>;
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

export function parseVerdictFromOutput(
	output: string,
	role?: string,
	hasLoopBack = false,
): NodeVerdict | undefined {
	const explicit = output.match(/VERDICT\s*:\s*(APPROVED|CHANGES_REQUESTED|PASSED|FAILED)/i);
	if (explicit) {
		const token = explicit[1]!.toLowerCase();
		if (token === "approved") return "approved";
		if (token === "changes_requested") return "changes_requested";
		if (token === "passed") return "passed";
		if (token === "failed") return "failed";
	}
	if (hasLoopBack || role === "reviewer") {
		if (/\bchanges[ _-]?requested\b/i.test(output) || /\brequest(?:s|ed)?\s+changes\b/i.test(output)) {
			return "changes_requested";
		}
		if (hasLoopBack && /\b(?:failed|failing)\b/i.test(output) && !/\b0\s+failed\b/i.test(output)) {
			return "failed";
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
	preset?: SubagentPreset,
	mcpServers: readonly ManagedMcpServer[] = [],
	skills: readonly ManagedSkill[] = [],
): string {
	const presetLabel = ctx.node.preset ? `, preset: @${ctx.node.preset}` : "";
	const sections: string[] = [
		`You are executing node "${ctx.node.name}" (id: ${ctx.node.id}${presetLabel}) inside the "${definition.name}" (${definition.topology}) workflow.`,
		`Overall Goal: ${goal}`,
	];

	if (ctx.node.prompt) {
		sections.push(`Node Instructions: ${ctx.node.prompt}`);
	}

	if (preset) {
		const hasSkills = preset.skills.length > 0 || (preset.visibleSkills?.length ?? 0) > 0;
		if (hasSkills) {
			const block = formatPresetContextBlock([preset], mcpServers, skills);
			if (block.trim()) sections.push(block);
		}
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

	if (ctx.node.retryTargetNodeId || ctx.node.role === "reviewer") {
		sections.push(
			`Evaluate the upstream work. End your response with either "VERDICT: APPROVED" to continue or "VERDICT: CHANGES_REQUESTED" followed by concrete findings to loop back to "${ctx.node.retryTargetNodeId ?? "upstream"}".`,
		);
	} else if (ctx.node.role === "verifier") {
		sections.push(
			`Verify the implementation. End your response with either "VERDICT: PASSED" or "VERDICT: FAILED" and summarize the result.`,
		);
	} else {
		sections.push("Complete this workflow stage concisely and summarize what you produced or changed.");
	}

	return sections.join("\n\n");
}

export function buildPiArgsForPreset(opts: {
	prompt: string;
	model?: WorkflowRuntimeModelInfo;
	preset?: SubagentPreset;
	skills?: readonly ManagedSkill[];
}): string[] {
	const args = ["--print", "--no-session"];
	const preset = opts.preset;

	const modelSpec = preset?.model?.trim()
		? preset.model.trim()
		: opts.model?.provider && opts.model?.id
			? `${opts.model.provider}/${opts.model.id}`
			: undefined;
	if (modelSpec) {
		args.push("--model", modelSpec);
	}

	if (preset?.thinking) {
		args.push("--thinking", preset.thinking);
	}

	if (preset?.systemPrompt?.trim()) {
		args.push("--append-system-prompt", preset.systemPrompt.trim());
	}

	if (preset) {
		const toolList = [...preset.tools];
		for (const server of preset.mcpServers) {
			const clean = server.trim();
			if (clean) toolList.push(`mcp__${clean}__*`);
		}
		if (toolList.length > 0) {
			args.push("--tools", Array.from(new Set(toolList)).join(","));
		}
		if (preset.mcpServers.length === 0 && preset.tools.length > 0) {
			args.push("--no-mcp");
		}
		if (opts.skills && opts.skills.length > 0) {
			const skillNames = new Set(
				[...preset.skills, ...(preset.visibleSkills ?? [])].map((s) => s.toLowerCase()),
			);
			const addedPaths = new Set<string>();
			for (const sk of opts.skills) {
				if (skillNames.has(sk.name.toLowerCase()) && sk.filePath && existsSync(sk.filePath)) {
					if (!addedPaths.has(sk.filePath)) {
						addedPaths.add(sk.filePath);
						args.push("--skill", sk.filePath);
					}
				}
			}
		}
	}

	args.push("--", opts.prompt);
	return args;
}

function posixQuote(value: string): string {
	return `'${value.replace(/'/g, "'\\''")}'`;
}

async function runInHerdrPane(opts: {
	herdr: WorkflowHerdrExecutor;
	cwd: string;
	label: string;
	shellBody: string;
	promptContent?: string;
	signal: AbortSignal;
	onPaneSpawned?: (info: WorkflowHerdrPaneInfo) => void;
}): Promise<{ ok: true; output: string; exitCode: number; pane: WorkflowHerdrPaneInfo } | { ok: false }> {
	if (opts.signal.aborted) {
		throw new Error("Cancelled");
	}
	const tmpDir = mkdtempSync(join(tmpdir(), "lazypi-wf-"));
	const promptPath = join(tmpDir, "prompt.txt");
	const outputPath = join(tmpDir, "output.log");
	const exitPath = join(tmpDir, "exit.code");
	const exitTmpPath = join(tmpDir, "exit.code.tmp");
	const scriptPath = join(tmpDir, "run.sh");

	if (opts.promptContent !== undefined) {
		writeFileSync(promptPath, opts.promptContent, "utf8");
	}

	const scriptLines = [
		"#!/usr/bin/env bash",
		"set -o pipefail",
		"export LAZYPI_DISABLE=1",
		`PROMPT_FILE=${posixQuote(promptPath)}`,
		`(${opts.shellBody}) 2>&1 | tee ${posixQuote(outputPath)}`,
		"EXIT_CODE=${PIPESTATUS[0]}",
		`printf '%s' "$EXIT_CODE" > ${posixQuote(exitTmpPath)} && mv ${posixQuote(exitTmpPath)} ${posixQuote(exitPath)}`,
		"exit $EXIT_CODE",
	];
	writeFileSync(scriptPath, `${scriptLines.join("\n")}\n`, { encoding: "utf8", mode: 0o700 });

	const spawned = await opts.herdr.spawnCommandInNewTab({
		workspaceId: opts.herdr.getWorkspaceId(),
		cwd: opts.cwd,
		label: opts.label,
		command: `bash ${posixQuote(scriptPath)}`,
		focus: false,
	});
	if (!spawned.ok || !spawned.paneId) {
		try {
			rmSync(tmpDir, { recursive: true, force: true });
		} catch {
			// ignore
		}
		return { ok: false };
	}

	const paneInfo: WorkflowHerdrPaneInfo = {
		paneId: spawned.paneId,
		tabId: spawned.tabId,
		workspaceId: spawned.workspaceId,
	};
	opts.onPaneSpawned?.(paneInfo);

	return new Promise((resolve, reject) => {
		let settled = false;
		const cleanup = () => {
			clearInterval(timer);
			opts.signal.removeEventListener("abort", onAbort);
			try {
				rmSync(tmpDir, { recursive: true, force: true });
			} catch {
				// ignore
			}
		};
		const onAbort = () => {
			if (settled) return;
			settled = true;
			void opts.herdr.closePane(paneInfo.paneId);
			cleanup();
			reject(new Error("Cancelled"));
		};
		opts.signal.addEventListener("abort", onAbort, { once: true });

		const timer = setInterval(() => {
			if (settled) return;
			if (opts.signal.aborted) {
				onAbort();
				return;
			}
			if (!existsSync(exitPath)) return;
			settled = true;
			let exitCode = 1;
			let output = "";
			try {
				const rawCode = readFileSync(exitPath, "utf8").trim();
				const parsed = Number.parseInt(rawCode, 10);
				if (Number.isFinite(parsed)) exitCode = parsed;
			} catch {
				// keep default 1
			}
			try {
				if (existsSync(outputPath)) {
					output = readFileSync(outputPath, "utf8").slice(0, MAX_OUTPUT_CHARS);
				}
			} catch {
				// ignore
			}
			cleanup();
			resolve({ ok: true, output, exitCode, pane: paneInfo });
		}, 150);
		timer.unref?.();
	});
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

function defaultRunPiAgent(opts: WorkflowAgentRunRequest): Promise<{ output: string; costUsd?: number }> {
	return new Promise((resolve, reject) => {
		if (opts.signal.aborted) {
			reject(new Error("Cancelled"));
			return;
		}
		const args = buildPiArgsForPreset({
			prompt: opts.prompt,
			model: opts.model,
			preset: opts.preset,
			skills: opts.skills,
		});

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
	nodePanes: Map<string, WorkflowHerdrPaneInfo>;
}

interface ActiveLoopEntry {
	runner: IterationLoopRunner;
	config: IterationLoopConfig;
	verifyCommand?: string;
	state: IterationLoopState;
}

export type TemplateSourceKind = "builtin" | "override" | "custom";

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

	constructor(deps: WorkflowRuntimeDeps) {
		this.deps = deps;
		this.reloadTemplates();
	}

	reloadTemplates(): WorkflowDefinition[] {
		const builtins = BUILTIN_TOPOLOGY_ORDER.map((k) => createTopologyTemplate(k));
		this.builtinIds.clear();
		for (const b of builtins) this.builtinIds.add(b.id);

		const custom = loadWorkflowDefinitions(this.deps.definitionsPath);
		this.customIds.clear();
		for (const c of custom) this.customIds.add(c.id);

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

	getTemplateSource(id: string): TemplateSourceKind {
		const isCustom = this.customIds.has(id);
		const isBuiltin = this.builtinIds.has(id);
		if (isCustom && isBuiltin) return "override";
		if (isCustom) return "custom";
		return "builtin";
	}

	getCustomTemplateIds(): ReadonlySet<string> {
		return this.customIds;
	}

	getBuiltinTemplateIds(): ReadonlySet<string> {
		return this.builtinIds;
	}

	saveTemplate(
		definition: WorkflowDefinition,
		originalId?: string,
	): { ok: boolean; errors?: string[] } {
		const res = upsertWorkflowDefinition(definition, {
			filePath: this.deps.definitionsPath,
			originalId,
		});
		if (!res.ok) {
			return { ok: false, errors: res.errors };
		}
		this.reloadTemplates();
		this.deps.onStatusMessage?.(`Saved workflow "${definition.name}"`);
		this.deps.onUpdate?.();
		return { ok: true };
	}

	deleteTemplate(id: string): { ok: boolean; removed: boolean } {
		const source = this.getTemplateSource(id);
		if (source === "builtin") {
			this.deps.onStatusMessage?.("Built-in templates cannot be deleted (press e to customize or d to duplicate)");
			return { ok: false, removed: false };
		}
		const res = deleteWorkflowDefinition(id, this.deps.definitionsPath);
		this.reloadTemplates();
		if (res.removed) {
			this.deps.onStatusMessage?.(
				source === "override"
					? `Reset built-in workflow "${id}" to default`
					: `Deleted workflow "${id}"`,
			);
			this.deps.onUpdate?.();
		}
		return { ok: res.ok, removed: res.removed };
	}

	getTemplates(): WorkflowDefinition[] {
		return [...this.templates];
	}

	getPresets(): readonly SubagentPreset[] {
		return this.deps.getPresets?.() ?? [];
	}

	resolvePreset(name?: string): SubagentPreset | undefined {
		const clean = name?.trim().toLowerCase();
		if (!clean) return undefined;
		return this.getPresets().find((p) => p.name.toLowerCase() === clean);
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
			this.templates.find((t) => t.id.toLowerCase() === q) ??
			this.templates.find((t) => t.topology.toLowerCase() === q) ??
			this.templates.find((t) => t.name.toLowerCase() === q) ??
			this.templates.find(
				(t) =>
					t.id.toLowerCase().includes(q) ||
					t.topology.toLowerCase().includes(q) ||
					t.name.toLowerCase().includes(q),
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
					const defaultWorkerPreset = template.nodes.find((n) => n.id !== "kanban-summary" && n.preset)?.preset;
					const summaryPreset = template.nodes.find((n) => n.id === "kanban-summary" && n.preset)?.preset;
					const dynamicDef = createTopologyTemplate("org-kanban-dispatch", {
						id: template.id,
						name: template.name,
						cards: selected.map((c) => ({ id: c.id, title: c.title, status: c.status })),
					});
					for (const n of dynamicDef.nodes) {
						if (n.id === "kanban-summary" && summaryPreset) n.preset = summaryPreset;
						else if (n.id !== "kanban-summary" && defaultWorkerPreset) n.preset = defaultWorkerPreset;
					}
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

		const nodePanes = new Map<string, WorkflowHerdrPaneInfo>();
		const attachPaneMeta = (state: WorkflowRunState): WorkflowRunState => {
			if (nodePanes.size === 0) return state;
			const nodes = { ...state.nodes };
			for (const [nodeId, pane] of nodePanes.entries()) {
				const ns = nodes[nodeId];
				if (!ns) continue;
				nodes[nodeId] = {
					...ns,
					metadata: {
						...(ns.metadata ?? {}),
						herdrPaneId: pane.paneId,
						herdrTabId: pane.tabId,
						herdrWorkspaceId: pane.workspaceId,
					},
				};
			}
			return { ...state, nodes };
		};

		const runner = new WorkflowDagRunner({
			definition,
			runId,
			executeNode: async (ctx: NodeExecutionContext): Promise<NodeExecutionResult> => {
				const shellCmd =
					typeof ctx.node.metadata?.command === "string"
						? ctx.node.metadata.command.trim()
						: undefined;
				const useHerdr = Boolean(this.deps.herdr?.isAvailable());
				const paneLabel = ctx.node.preset
					? `wf: ${ctx.node.id} (@${ctx.node.preset})`
					: `wf: ${ctx.node.id}`;

				if (shellCmd) {
					if (useHerdr && !this.deps.runShellCommand && this.deps.herdr) {
						const herdrRes = await runInHerdrPane({
							herdr: this.deps.herdr,
							cwd,
							label: paneLabel,
							shellBody: shellCmd,
							signal: ctx.signal,
							onPaneSpawned: (pane) => {
								nodePanes.set(ctx.node.id, pane);
								entry.state = attachPaneMeta(entry.state);
								this.deps.onUpdate?.();
							},
						});
						if (herdrRes.ok) {
							const output = herdrRes.output.trim() || `(exit ${herdrRes.exitCode})`;
							return {
								output,
								verdict: herdrRes.exitCode === 0 ? "passed" : "failed",
							};
						}
					}
					const res = await runShell({ command: shellCmd, cwd, signal: ctx.signal });
					const output = [res.stdout.trim(), res.stderr.trim()].filter(Boolean).join("\n") || `(exit ${res.exitCode})`;
					return {
						output,
						verdict: res.exitCode === 0 ? "passed" : "failed",
					};
				}

				const preset = this.resolvePreset(ctx.node.preset);
				const skills = this.deps.getAvailableSkills?.() ?? [];
				const mcpServers = this.deps.getAvailableMcpServers?.() ?? [];
				const prompt = buildNodePrompt(definition, ctx, goal, preset, mcpServers, skills);

				if (useHerdr && !this.deps.runAgentPrompt && this.deps.herdr) {
					const piArgsWithoutPrompt = buildPiArgsForPreset({
						prompt: "",
						model: this.deps.getModel?.(),
						preset,
						skills,
					}).slice(0, -1); // drop trailing empty prompt; read from "$PROMPT_FILE"
					const quotedFlags = piArgsWithoutPrompt.map(posixQuote).join(" ");
					const herdrRes = await runInHerdrPane({
						herdr: this.deps.herdr,
						cwd,
						label: paneLabel,
						promptContent: prompt,
						shellBody: `pi ${quotedFlags} "$(cat "$PROMPT_FILE")"`,
						signal: ctx.signal,
						onPaneSpawned: (pane) => {
							nodePanes.set(ctx.node.id, pane);
							entry.state = attachPaneMeta(entry.state);
							this.deps.onUpdate?.();
						},
					});
					if (herdrRes.ok) {
						const combined = herdrRes.output.trim();
						if (herdrRes.exitCode !== 0) {
							throw new Error(combined || `pi exited with code ${herdrRes.exitCode}`);
						}
						const output = combined || "(completed with empty output)";
						const verdict = parseVerdictFromOutput(output, ctx.node.role, Boolean(ctx.node.retryTargetNodeId));
						return { output, verdict };
					}
				}

				const result = await runAgent({
					prompt,
					cwd,
					model: this.deps.getModel?.(),
					preset,
					skills,
					mcpServers,
					signal: ctx.signal,
				});
				const verdict = parseVerdictFromOutput(result.output, ctx.node.role, Boolean(ctx.node.retryTargetNodeId));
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
				entry.state = attachPaneMeta(nextState);
				this.deps.onUpdate?.();
			},
		});

		const entry: ActiveRunEntry = {
			runner,
			definition,
			goal,
			state: runner.getState(),
			nodePanes,
		};
		this.runEntries.unshift(entry);
		this.runById.set(runId, entry);
		this.deps.onStatusMessage?.(`Started workflow "${definition.name}" (${definition.nodes.length} nodes)`);
		this.deps.onUpdate?.();

		void runner.run().then(
			(finalState) => {
				entry.state = attachPaneMeta(finalState);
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
		const presetName = req.preset?.trim() || undefined;
		const name =
			req.name?.trim() ||
			(presetName ? `[@${presetName}] ` : "") +
				(goal.length > 36 ? `${goal.slice(0, 35)}…` : goal || `Loop ${this.loopSeq}`);
		const verifyCommand = req.verifyCommand?.trim() || undefined;
		const preset = this.resolvePreset(presetName);
		const config: IterationLoopConfig = {
			id: loopId,
			name,
			goal,
			preset: presetName,
			model: preset?.model || undefined,
			thinking: preset?.thinking || undefined,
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
				const resolvedPreset = this.resolvePreset(presetName);
				const skills = this.deps.getAvailableSkills?.() ?? [];
				const mcpServers = this.deps.getAvailableMcpServers?.() ?? [];
				const parts = [
					`Ralph autonomous iteration ${ctx.iteration}/${config.maxIterations}${presetName ? ` (preset: @${presetName})` : ""}.`,
					`Goal: ${ctx.goal}`,
				];
				if (resolvedPreset && (resolvedPreset.skills.length > 0 || (resolvedPreset.visibleSkills?.length ?? 0) > 0)) {
					const block = formatPresetContextBlock([resolvedPreset], mcpServers, skills);
					if (block.trim()) parts.push(block);
				}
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
					preset: resolvedPreset,
					skills,
					mcpServers,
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

	dismissRun(runId: string): boolean {
		const entry = this.runById.get(runId);
		if (!entry) return false;
		if (entry.state.status === "running" || entry.state.status === "paused") {
			entry.runner.cancel();
		}
		if (this.deps.herdr?.isAvailable()) {
			for (const pane of entry.nodePanes.values()) {
				void this.deps.herdr.closePane(pane.paneId);
			}
		}
		this.runById.delete(runId);
		const idx = this.runEntries.indexOf(entry);
		if (idx >= 0) this.runEntries.splice(idx, 1);
		this.deps.onUpdate?.();
		return true;
	}

	dismissLoop(loopId: string): boolean {
		const entry = this.loopById.get(loopId);
		if (!entry) return false;
		if (entry.state.status === "running") {
			entry.runner.cancel();
		}
		this.loopById.delete(loopId);
		const idx = this.loopEntries.indexOf(entry);
		if (idx >= 0) this.loopEntries.splice(idx, 1);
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

export type ParsedWorkflowThreadTarget =
	| { kind: "run"; runId: string }
	| { kind: "node"; runId: string; nodeId: string }
	| { kind: "loop"; loopId: string };

export function parseWorkflowThreadSessionPath(sessionPath: string): ParsedWorkflowThreadTarget | null {
	const nodeMatch = sessionPath.match(/^workflow:\/\/run\/([^/]+)\/node\/([^/]+)$/);
	if (nodeMatch) {
		return { kind: "node", runId: decodeURIComponent(nodeMatch[1]!), nodeId: decodeURIComponent(nodeMatch[2]!) };
	}
	const runMatch = sessionPath.match(/^workflow:\/\/run\/([^/]+)$/);
	if (runMatch) {
		return { kind: "run", runId: decodeURIComponent(runMatch[1]!) };
	}
	const loopMatch = sessionPath.match(/^workflow:\/\/loop\/([^/]+)$/);
	if (loopMatch) {
		return { kind: "loop", loopId: decodeURIComponent(loopMatch[1]!) };
	}
	return null;
}

function mapRunStatusToThreadStatus(status: WorkflowRunState["status"]): ThreadStatus {
	switch (status) {
		case "running":
			return "working";
		case "paused":
			return "blocked";
		case "completed":
			return "done";
		case "failed":
			return "error";
		case "cancelled":
			return "cancelled";
		default:
			return "idle";
	}
}

function mapNodeStatusToThreadStatus(status: string): ThreadStatus {
	switch (status) {
		case "running":
			return "working";
		case "completed":
			return "done";
		case "failed":
			return "error";
		case "cancelled":
		case "skipped":
			return "cancelled";
		default:
			return "idle";
	}
}

function mapLoopStatusToThreadStatus(status: IterationLoopState["status"]): ThreadStatus {
	switch (status) {
		case "running":
			return "working";
		case "completed":
			return "done";
		case "cancelled":
			return "cancelled";
		case "failed":
		case "consecutive_failures":
		case "timeout":
		case "budget_cap":
		case "max_iterations":
			return "error";
		default:
			return "idle";
	}
}

export function buildWorkflowThreadNodes(
	runs: readonly WorkflowRunState[],
	loops: readonly IterationLoopState[],
	options: { cwd: string; projectRoot?: string; projectName?: string },
): ThreadNode[] {
	const nodes: ThreadNode[] = [];
	const now = Date.now();

	for (const run of runs) {
		const runPath = `workflow://run/${encodeURIComponent(run.runId)}`;
		const doneCount = run.nodeOrder.filter((id) => run.nodes[id]?.status === "completed").length;
		const createdMs = run.startedAt ?? now;
		const modifiedMs = run.finishedAt ?? run.startedAt ?? now;
		nodes.push({
			id: `wf-run:${run.runId}`,
			sessionPath: runPath,
			kind: "main",
			name: `wf: ${run.name} (${doneCount}/${run.nodeOrder.length})`,
			status: mapRunStatusToThreadStatus(run.status),
			resolved: false,
			cwd: options.cwd,
			projectRoot: options.projectRoot,
			projectName: options.projectName,
			isCurrent: false,
			depth: 0,
			prefix: "",
			hasChildren: run.nodeOrder.length > 0,
			childCount: run.nodeOrder.length,
			messageCount: run.rounds,
			createdMs,
			modifiedMs,
			summary: run.error ?? `${run.topology} · ${run.status}`,
			isSynthetic: true,
		});

		for (const nodeId of run.nodeOrder) {
			const ns = run.nodes[nodeId];
			if (!ns) continue;
			const paneId = typeof ns.metadata?.herdrPaneId === "string" ? ns.metadata.herdrPaneId : undefined;
			const tabId = typeof ns.metadata?.herdrTabId === "string" ? ns.metadata.herdrTabId : undefined;
			const workspaceId = typeof ns.metadata?.herdrWorkspaceId === "string" ? ns.metadata.herdrWorkspaceId : undefined;
			const cmd = typeof ns.metadata?.command === "string" ? ns.metadata.command : undefined;
			const tag = cmd ? ` ($ ${cmd})` : ns.preset ? ` (@${ns.preset})` : "";
			nodes.push({
				id: `wf-node:${run.runId}:${ns.id}`,
				sessionPath: `workflow://run/${encodeURIComponent(run.runId)}/node/${encodeURIComponent(ns.id)}`,
				parentSessionPath: runPath,
				kind: "subagent",
				name: `${ns.id}${tag}`,
				status: mapNodeStatusToThreadStatus(ns.status),
				resolved: false,
				cwd: options.cwd,
				projectRoot: options.projectRoot,
				projectName: options.projectName,
				paneId,
				tabId,
				workspaceId,
				isCurrent: false,
				depth: 1,
				prefix: "",
				hasChildren: false,
				childCount: 0,
				messageCount: ns.retries,
				createdMs: ns.startedAt ?? createdMs,
				modifiedMs: ns.finishedAt ?? ns.startedAt ?? modifiedMs,
				summary: ns.error ?? ns.output?.slice(0, 140),
				isSynthetic: true,
			});
		}
	}

	for (const loop of loops) {
		const presetTag = loop.config.preset ? ` (@${loop.config.preset})` : "";
		nodes.push({
			id: `wf-loop:${loop.config.id}`,
			sessionPath: `workflow://loop/${encodeURIComponent(loop.config.id)}`,
			kind: "main",
			name: `loop: ${loop.config.name}${presetTag} (${loop.currentIteration}/${loop.config.maxIterations})`,
			status: mapLoopStatusToThreadStatus(loop.status),
			resolved: false,
			cwd: options.cwd,
			projectRoot: options.projectRoot,
			projectName: options.projectName,
			isCurrent: false,
			depth: 0,
			prefix: "",
			hasChildren: false,
			childCount: 0,
			messageCount: loop.currentIteration,
			createdMs: loop.startedAt ?? now,
			modifiedMs: loop.finishedAt ?? loop.startedAt ?? now,
			summary: loop.stopReason ?? loop.config.goal,
			isSynthetic: true,
		});
	}

	return nodes;
}
