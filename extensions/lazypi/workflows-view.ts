import {
	CURSOR_MARKER, fuzzyMatch, isKeyRelease, matchesKey, truncateToWidth, visibleWidth,
} from "@earendil-works/pi-tui";
import {
	PALETTE, fillRow, padRight, paint, paintSelectedRow, renderBoxPane, renderInputText,
	sanitizeTerminalLine, stripForcedBg, wrapPlain,
} from "./ansi.ts";
import { extractPrintableInput } from "./prompt-input.ts";
import { getGlyphs } from "./terminal.ts";
import { slugify } from "./text-utils.ts";
import { HitRegistry, clampIndex, createTextFieldState, handleTextFieldKey } from "./ui-kit.ts";
import type { SubagentPreset } from "./types.ts";
import {
	navigateGraphSpatially, renderRunGraph, renderWorkflowGraph, type GraphNodeHitBox,
} from "./workflow-graph.ts";
import {
	collectAncestorNodeIds, createTopologyTemplate, validateWorkflowDag,
	type IterationLoopState, type TopologyKind, type WorkflowDefinition,
	type WorkflowNodeDef, type WorkflowNodeStatus, type WorkflowRunState,
} from "./workflows.ts";

export type WorkflowsTab = "runs" | "templates" | "loops";
export type WorkflowsViewMode = "tabs" | "inspect-template" | "edit-workflow" | "edit-node" | "pick-preset" | "pick-deps";
export type WorkflowsInputMode = "none" | "template-goal" | "new-loop";

const TABS: WorkflowsTab[] = ["runs", "templates", "loops"];
const TAB_LABELS: Record<WorkflowsTab, string> = { runs: "Runs", templates: "Templates", loops: "Loops" };
export const BUILTIN_TOPOLOGY_KINDS: TopologyKind[] = [
	"software-factory", "hub-and-spoke", "pipeline", "fan-out-fan-in", "builder-reviewer", "org-kanban-dispatch",
];
const CONCURRENCY_CHOICES = [1, 2, 4, 8] as const;
const LOOP_ROUND_CHOICES = [1, 2, 3, 5] as const;
const RETRY_CHOICES = [0, 1, 2, 3] as const;

type WorkflowFormField = "name" | "id" | "concurrency" | "nodes";
const WORKFLOW_FORM_FIELDS: WorkflowFormField[] = ["name", "id", "concurrency", "nodes"];
type NodeFormField =
	| "mode" | "name" | "id" | "preset" | "prompt" | "command"
	| "dependsOn" | "retryTarget" | "loopRounds" | "retries";

export interface WorkflowsStartLoopInput {
	goal: string;
	verifyCommand?: string;
	preset?: string;
	maxIterations?: number;
}
export interface WorkflowsModalCallbacks {
	onStartTemplate?: (template: WorkflowDefinition, goal?: string) => void;
	onStartLoop?: (input: WorkflowsStartLoopInput) => void;
	onSaveTemplate?: (definition: WorkflowDefinition, originalId?: string) => { ok: boolean; errors?: string[] } | boolean | void;
	onDeleteTemplate?: (template: WorkflowDefinition) => { ok: boolean; removed?: boolean } | boolean | void;
	onOpenPresets?: () => void;
	onCreatePreset?: (prefillName?: string, onCreated?: (presetName: string) => void) => void;
	onPauseResumeRun?: (run: WorkflowRunState) => void;
	onCancelRun?: (run: WorkflowRunState) => void;
	onRetryRun?: (run: WorkflowRunState) => void;
	onCancelLoop?: (loop: IterationLoopState) => void;
	onFocusNodePane?: (paneId: string, workspaceId?: string, tabId?: string) => void;
	onClose?: () => void;
}
export interface WorkflowsModalOptions {
	runs?: WorkflowRunState[];
	templates?: WorkflowDefinition[];
	loops?: IterationLoopState[];
	presets?: readonly SubagentPreset[];
	getPresets?: () => readonly SubagentPreset[];
	getTemplateSource?: (id: string) => "builtin" | "override" | "custom";
	initialTab?: WorkflowsTab;
	callbacks?: WorkflowsModalCallbacks;
}
export interface WorkflowsModalRenderOptions { xOffset?: number; yOffset?: number; }

type PresetPickerTarget =
	| { scope: "workflow-node"; nodeIndex: number; returnTo: "edit-workflow" | "edit-node" }
	| { scope: "loop-default" };
type ToolbarButton = { label: string; color: string; bold?: boolean; onClick: () => void };
type PillChoice = { raw: string; active: boolean; onClick: () => void };

const isKey = (k: string, ch: string) => k === ch || matchesKey(k, ch);
const isEsc = (k: string) => matchesKey(k, "escape") || k === "Escape" || k === "escape";
const isEnter = (k: string) => matchesKey(k, "return") || matchesKey(k, "enter") || k === "Enter" || k === "\r" || k === "\n";
const isTab = (k: string) => matchesKey(k, "tab") || k === "Tab" || k === "\t";
const isShiftTab = (k: string) => matchesKey(k, "shift+tab") || k === "\x1b[Z";
const isDown = (k: string, vim = true) => matchesKey(k, "down") || k === "ArrowDown" || (vim && isKey(k, "j"));
const isUp = (k: string, vim = true) => matchesKey(k, "up") || k === "ArrowUp" || (vim && isKey(k, "k"));
const isLeft = (k: string, vim = true) => matchesKey(k, "left") || k === "ArrowLeft" || (vim && isKey(k, "h"));
const isRight = (k: string, vim = true) => matchesKey(k, "right") || k === "ArrowRight" || (vim && isKey(k, "l"));
const isBackspace = (k: string) => matchesKey(k, "backspace") || k === "Backspace" || k === "\x7f" || k === "\x08";
const isActivate = (k: string) => isEnter(k) || k === " ";
const isQuit = (k: string) => isEsc(k) || isKey(k, "q");

const cleanText = (text: string) => stripForcedBg(sanitizeTerminalLine(text));
const slugifyId = (raw: string) => slugify(raw, 40) || "custom-workflow";
const presetSlug = (raw: string) => raw.trim().toLowerCase().replace(/[^a-z0-9_-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40);
const isShellNode = (node: WorkflowNodeDef) => typeof node.metadata?.command === "string";
const nodeCmd = (node: WorkflowNodeDef) => (typeof node.metadata?.command === "string" ? node.metadata.command : undefined);
const trunc = (text: string, width: number) => truncateToWidth(text, width, "");
const paintLine = (text: string, width: number, color: string, bold = false) =>
	bold ? paint(trunc(text, width), color, PALETTE.bold) : paint(trunc(text, width), color);
const stylePill = (raw: string, active: boolean) =>
	active ? `${PALETTE.inverse}${PALETTE.bold}${raw}${PALETTE.reset}` : paint(raw, PALETTE.inkMuted);
const fieldPrefix = (label: string, focused: boolean) =>
	focused ? ` ${paint(label.padEnd(11), PALETTE.accent, PALETTE.bold)}  ` : ` ${paint(label.padEnd(11), PALETTE.inkMuted)}  `;
const cycleChoice = <T>(choices: readonly T[], current: T, delta: number, fallbackIdx = 0): T => {
	const idx = choices.indexOf(current);
	return choices[((idx >= 0 ? idx : fallbackIdx) + delta + choices.length) % choices.length]!;
};
const cloneWorkflowDef = (def: WorkflowDefinition): WorkflowDefinition => ({
	...def,
	nodes: def.nodes.map((n) => ({ ...n, dependsOn: [...n.dependsOn], metadata: n.metadata ? { ...n.metadata } : undefined })),
});
const formatDuration = (ms?: number) => {
	if (ms === undefined || !Number.isFinite(ms) || ms < 0) return "-";
	if (ms < 1000) return `${Math.round(ms)}ms`;
	const sec = ms / 1000;
	return sec < 60 ? `${sec.toFixed(1)}s` : `${Math.floor(sec / 60)}m${Math.round(sec % 60)}s`;
};
const formatCost = (costUsd: number) => `$${(Number.isFinite(costUsd) && costUsd >= 0 ? costUsd : 0).toFixed(4)}`;
const formatPresetShortSummary = (preset: SubagentPreset) =>
	[
		preset.model,
		preset.thinking && `think:${preset.thinking}`,
		preset.tools.length && `tools:${preset.tools.length}`,
		preset.skills.length && `skills:${preset.skills.length}`,
		preset.mcpServers.length && `mcp:${preset.mcpServers.length}`,
	].filter(Boolean).join(" · ") || "default session settings";

function nodeStatusGlyph(status: WorkflowNodeStatus): string {
	const g = getGlyphs();
	const map: Record<string, [string, string, boolean]> = {
		completed: [g.check, PALETTE.success, true],
		failed: [g.cross, PALETTE.danger, true],
		running: [g.play, PALETTE.accent, true],
		skipped: ["-", PALETTE.inkMuted, false],
		cancelled: ["x", PALETTE.danger, false],
	};
	const [ch, col, bold] = map[status] ?? [g.diamond, PALETTE.inkMuted, false];
	return bold ? paint(ch, col, PALETTE.bold) : paint(ch, col);
}

function getOrderedNodes(tpl: WorkflowDefinition): WorkflowNodeDef[] {
	const dag = validateWorkflowDag(tpl);
	if (!dag.valid) return tpl.nodes;
	return dag.topologicalOrder.map((id) => tpl.nodes.find((n) => n.id === id)).filter((n): n is WorkflowNodeDef => Boolean(n));
}

function wrapIntoLines(lines: string[], text: string, color: string, width: number, maxLen: number): void {
	for (const w of wrapPlain(text, width).slice(0, Math.max(0, maxLen - lines.length))) lines.push(paint(w, color));
}

function formatLoopSummary(loop: IterationLoopState): string {
	return cleanText(loop.handoffDigest || loop.stopReason || `Goal: ${loop.config.goal}`);
}

export class WorkflowsModalController {
	private activeTab: WorkflowsTab;
	private viewMode: WorkflowsViewMode = "tabs";
	private runs: WorkflowRunState[];
	private templates: WorkflowDefinition[];
	private loops: IterationLoopState[];
	private staticPresets: SubagentPreset[];
	private readonly getPresetsFn?: () => readonly SubagentPreset[];
	private readonly getTemplateSourceFn?: (id: string) => "builtin" | "override" | "custom";
	private readonly callbacks: WorkflowsModalCallbacks;
	private selectedRunIdx = 0;
	private selectedNodeIdx = 0;
	private selectedTemplateIdx = 0;
	private selectedLoopIdx = 0;
	private inspectingNode = false;
	private graphViewEnabled = true;
	private loopDefaultPreset?: string;
	private inspectTemplateId?: string;
	private inspectNodeIdx = 0;
	private draft: WorkflowDefinition | null = null;
	private draftOriginalId?: string;
	private draftIdManuallyEdited = false;
	private workflowField: WorkflowFormField = "name";
	private draftNodeCursor = 0;
	private editorNotice = "";
	private editingNodeIdx = 0;
	private nodeField: NodeFormField = "name";
	private presetPickerTarget: PresetPickerTarget | null = null;
	private presetPickerQuery = "";
	private presetPickerIdx = 0;
	private depPickerIdx = 0;
	private inputMode: WorkflowsInputMode = "none";
	private inputBuffer = "";
	private readonly hits = new HitRegistry<() => void>();

	constructor(options: WorkflowsModalOptions = {}) {
		this.activeTab = options.initialTab ?? "runs";
		this.runs = options.runs ? [...options.runs] : [];
		this.templates = options.templates?.length
			? [...options.templates]
			: BUILTIN_TOPOLOGY_KINDS.map((k) => createTopologyTemplate(k));
		this.loops = options.loops ? [...options.loops] : [];
		this.staticPresets = options.presets ? [...options.presets] : [];
		this.getPresetsFn = options.getPresets;
		this.getTemplateSourceFn = options.getTemplateSource;
		this.callbacks = options.callbacks ?? {};
	}

	getActiveTab(): WorkflowsTab { return this.activeTab; }
	getViewMode(): WorkflowsViewMode { return this.viewMode; }
	isGraphViewEnabled(): boolean { return this.graphViewEnabled; }
	getRunsCount(): number { return this.runs.length; }
	getInputMode(): WorkflowsInputMode { return this.inputMode; }
	getWorkflowField(): WorkflowFormField { return this.workflowField; }
	getNodeField(): NodeFormField { return this.nodeField; }
	getPresets(): readonly SubagentPreset[] { return this.getPresetsFn ? this.getPresetsFn() : this.staticPresets; }
	setPresets(presets: readonly SubagentPreset[]): void { this.staticPresets = [...presets]; }
	getSelectedRun(): WorkflowRunState | undefined { return this.runs[this.selectedRunIdx]; }
	getSelectedTemplate(): WorkflowDefinition | undefined { return this.templates[this.selectedTemplateIdx]; }
	getSelectedLoop(): IterationLoopState | undefined { return this.loops[this.selectedLoopIdx]; }
	isInspectingNode(): boolean { return this.inspectingNode; }
	getDraft(): WorkflowDefinition | null { return this.draft ? cloneWorkflowDef(this.draft) : null; }
	getSelectedDraftNodeId(): string | undefined { return this.draft?.nodes[this.draftNodeCursor]?.id; }

	setActiveTab(tab: WorkflowsTab): void {
		this.activeTab = tab;
		this.viewMode = "tabs";
		this.inspectingNode = false;
		this.clearInlineInput();
	}
	setRuns(runs: WorkflowRunState[]): void { this.runs = [...runs]; this.clampSelections(); }
	setTemplates(templates: WorkflowDefinition[]): void { this.templates = [...templates]; this.clampSelections(); }
	setLoops(loops: IterationLoopState[]): void { this.loops = [...loops]; this.clampSelections(); }

	private findPreset(name?: string): SubagentPreset | undefined {
		const clean = name?.trim().toLowerCase();
		return clean ? this.getPresets().find((p) => p.name.toLowerCase() === clean) : undefined;
	}
	private getTemplateSource(id: string): "builtin" | "override" | "custom" {
		return this.getTemplateSourceFn ? this.getTemplateSourceFn(id) : id.startsWith("tpl-") ? "builtin" : "custom";
	}
	private resolveTemplate(templateOrId?: WorkflowDefinition | string): WorkflowDefinition | undefined {
		if (typeof templateOrId === "string") {
			const q = templateOrId.trim().toLowerCase();
			return (
				this.templates.find((t) => t.id.toLowerCase() === q) ??
				this.templates.find((t) => t.topology.toLowerCase() === q) ??
				this.templates.find((t) => t.name.toLowerCase().includes(q))
			);
		}
		return templateOrId ?? this.getSelectedTemplate();
	}
	private getInspectedTemplate(): WorkflowDefinition | undefined {
		return (this.inspectTemplateId && this.templates.find((t) => t.id === this.inspectTemplateId)) || this.getSelectedTemplate();
	}
	private formatNodeBadge(node: WorkflowNodeDef, verbose = false): string {
		const cmd = nodeCmd(node);
		if (cmd) return paint(`${verbose ? "Shell: " : ""}$ ${cleanText(cmd)}`, PALETTE.accent);
		if (node.preset) {
			const resolved = verbose ? this.findPreset(node.preset) : undefined;
			const tag = paint(`@${cleanText(node.preset)}`, PALETTE.magenta, PALETTE.bold);
			return resolved ? `${tag}${paint(` (${formatPresetShortSummary(resolved)})`, PALETTE.inkMuted)}` : tag;
		}
		return paint(verbose ? "session default" : "(session default)", PALETTE.inkMuted);
	}

	focusRun(runId: string, nodeId?: string, openInspect = false): boolean {
		const rIdx = this.runs.findIndex((r) => r.runId === runId);
		if (rIdx < 0) return false;
		this.setActiveTab("runs");
		this.selectedRunIdx = rIdx;
		const run = this.runs[rIdx]!;
		const nIdx = nodeId ? run.nodeOrder.indexOf(nodeId) : -1;
		this.selectedNodeIdx = nIdx >= 0 ? nIdx : 0;
		this.inspectingNode = openInspect && run.nodeOrder.length > 0;
		return true;
	}
	focusLoop(loopId: string, openInspect = false): boolean {
		const lIdx = this.loops.findIndex((l) => l.config.id === loopId);
		if (lIdx < 0) return false;
		this.setActiveTab("loops");
		this.selectedLoopIdx = lIdx;
		this.inspectingNode = openInspect;
		return true;
	}
	openTemplateInspector(templateOrId?: WorkflowDefinition | string): boolean {
		const tpl = this.resolveTemplate(templateOrId);
		if (!tpl) return false;
		const idx = this.templates.findIndex((t) => t.id === tpl.id);
		if (idx >= 0) this.selectedTemplateIdx = idx;
		this.activeTab = "templates";
		this.inspectTemplateId = tpl.id;
		this.inspectNodeIdx = 0;
		this.viewMode = "inspect-template";
		this.clearInlineInput();
		return true;
	}
	private enterWorkflowEditor(draft: WorkflowDefinition, origId?: string, idEdited = false): void {
		this.activeTab = "templates";
		this.draft = draft;
		this.draftOriginalId = origId;
		this.draftIdManuallyEdited = idEdited;
		this.workflowField = "name";
		this.draftNodeCursor = 0;
		this.editorNotice = "";
		this.viewMode = "edit-workflow";
		this.clearInlineInput();
	}
	private nextTemplateId(base: string, firstSuffix = ""): string {
		const existing = new Set(this.templates.map((t) => t.id));
		let id = firstSuffix ? `${base}-${firstSuffix}` : base;
		let seq = firstSuffix ? 2 : 1;
		while (existing.has(id)) id = firstSuffix ? `${base}-${firstSuffix}-${seq++}` : `${base}-${++seq}`;
		return id;
	}
	openNewWorkflowEditor(): void {
		this.enterWorkflowEditor({
			id: this.nextTemplateId("custom-workflow"), name: "", description: "", topology: "custom", maxConcurrency: 4,
			nodes: [
				{ id: "build", name: "Build", preset: this.getPresets()[0]?.name, prompt: "Implement the requested task cleanly.", dependsOn: [] },
				{ id: "review", name: "Review", prompt: "Review changes for bugs, edge cases, and regressions.", dependsOn: ["build"], retryTargetNodeId: "build", maxLoopRounds: 2 },
			],
		});
	}
	openEditWorkflow(templateOrId?: WorkflowDefinition | string, duplicate = false): boolean {
		const tpl = this.resolveTemplate(templateOrId);
		if (!tpl) return false;
		const cloned = cloneWorkflowDef(tpl);
		if (duplicate) {
			cloned.id = this.nextTemplateId(cloned.id.replace(/^tpl-/, ""), "custom");
			cloned.name = `${cloned.name} (Custom)`;
			this.enterWorkflowEditor(cloned, undefined, false);
		} else {
			this.enterWorkflowEditor(cloned, tpl.id, true);
		}
		return true;
	}

	private clearInlineInput(): void { this.inputMode = "none"; this.inputBuffer = ""; }
	private clampSelections(): void {
		this.selectedRunIdx = clampIndex(this.selectedRunIdx, this.runs.length);
		this.selectedNodeIdx = clampIndex(this.selectedNodeIdx, this.runs[this.selectedRunIdx]?.nodeOrder.length ?? 0);
		this.selectedTemplateIdx = clampIndex(this.selectedTemplateIdx, this.templates.length);
		this.selectedLoopIdx = clampIndex(this.selectedLoopIdx, this.loops.length);
		if (this.draft) {
			this.draftNodeCursor = clampIndex(this.draftNodeCursor, this.draft.nodes.length);
			this.editingNodeIdx = clampIndex(this.editingNodeIdx, this.draft.nodes.length);
		}
	}
	private switchRun(delta: number): void {
		if (this.runs.length <= 1) return;
		this.selectedRunIdx = (this.selectedRunIdx + delta + this.runs.length) % this.runs.length;
		this.selectedNodeIdx = 0;
		this.inspectingNode = false;
	}
	private getNodeFormFields(node: WorkflowNodeDef): NodeFormField[] {
		const base: NodeFormField[] = isShellNode(node)
			? ["mode", "name", "id", "command", "dependsOn", "retryTarget"]
			: ["mode", "name", "id", "preset", "prompt", "dependsOn", "retryTarget"];
		if (node.retryTargetNodeId) base.push("loopRounds");
		base.push("retries");
		return base;
	}
	private setNodeShellMode(node: WorkflowNodeDef, shell: boolean): void {
		if (shell) node.metadata = { ...(node.metadata ?? {}), command: nodeCmd(node) ?? "npm test" };
		else if (node.metadata) {
			const nextMeta = { ...node.metadata };
			delete nextMeta.command;
			node.metadata = Object.keys(nextMeta).length ? nextMeta : undefined;
		}
	}
	private renameDraftNodeId(node: WorkflowNodeDef, newId: string): void {
		if (!this.draft) return;
		const oldId = node.id;
		node.id = newId;
		if (!oldId || oldId === newId) return;
		for (const other of this.draft.nodes) {
			if (other === node) continue;
			other.dependsOn = other.dependsOn.map((d) => (d === oldId ? newId : d));
			if (other.retryTargetNodeId === oldId) other.retryTargetNodeId = newId;
		}
	}
	private buildValidatedDraft(action: "run" | "save"): WorkflowDefinition | null {
		if (!this.draft) return null;
		const candidate = cloneWorkflowDef(this.draft);
		if (!candidate.name.trim()) candidate.name = candidate.id.trim() || "Custom Workflow";
		if (!candidate.id.trim()) candidate.id = slugifyId(candidate.name);
		const validation = validateWorkflowDag(candidate);
		if (!validation.valid) {
			this.editorNotice = `Cannot ${action}: ${validation.errors[0] ?? "Invalid DAG"}`;
			return null;
		}
		return candidate;
	}
	private closeDraftEditor(): void {
		this.draft = null;
		this.draftOriginalId = undefined;
		this.editorNotice = "";
		this.viewMode = "tabs";
	}
	private submitInlineInput(): void {
		const raw = this.inputBuffer.trim();
		const mode = this.inputMode;
		this.clearInlineInput();
		if (mode === "template-goal") {
			if ((this.viewMode === "edit-workflow" || this.viewMode === "edit-node") && this.draft) {
				const candidate = this.buildValidatedDraft("run");
				if (!candidate) return;
				this.closeDraftEditor();
				this.callbacks.onStartTemplate?.(candidate, raw || undefined);
				return;
			}
			const tpl = this.viewMode === "inspect-template" ? this.getInspectedTemplate() : this.getSelectedTemplate();
			if (tpl) { this.viewMode = "tabs"; this.callbacks.onStartTemplate?.(tpl, raw || undefined); }
			return;
		}
		if (mode === "new-loop" && raw) {
			const pipeIdx = raw.indexOf("|");
			let goalPart = (pipeIdx >= 0 ? raw.slice(0, pipeIdx) : raw).trim();
			const verifyCommand = pipeIdx >= 0 ? raw.slice(pipeIdx + 1).trim() || undefined : undefined;
			let preset = this.loopDefaultPreset;
			const m = goalPart.match(/^@([a-z0-9][a-z0-9_-]{0,39})\s+(.+)$/i);
			if (m) { preset = m[1]!.toLowerCase(); goalPart = m[2]!.trim(); }
			if (goalPart) this.callbacks.onStartLoop?.({ goal: goalPart, verifyCommand, ...(preset ? { preset } : {}), maxIterations: 5 });
		}
	}
	private saveDraft(): boolean {
		const candidate = this.buildValidatedDraft("save");
		if (!candidate) return false;
		const savedId = candidate.id.trim();
		const res = this.callbacks.onSaveTemplate?.(candidate, this.draftOriginalId);
		if (res && typeof res === "object" && !res.ok) {
			this.editorNotice = `Save failed: ${res.errors?.join("; ") ?? "unknown error"}`;
			return false;
		}
		if (res === false) { this.editorNotice = "Save failed"; return false; }
		if (!this.callbacks.onSaveTemplate) {
			this.templates = [...this.templates.filter((t) => t.id !== savedId && t.id !== this.draftOriginalId), candidate];
		}
		const idx = this.templates.findIndex((t) => t.id === savedId);
		if (idx >= 0) this.selectedTemplateIdx = idx;
		this.closeDraftEditor();
		this.activeTab = "templates";
		return true;
	}
	private startDraftGoalPrompt(): boolean {
		if (!this.buildValidatedDraft("run")) return false;
		this.editorNotice = "";
		this.inputMode = "template-goal";
		this.inputBuffer = "";
		return true;
	}

	private openPresetPicker(target: PresetPickerTarget, currentPreset?: string): void {
		this.presetPickerTarget = target;
		this.presetPickerQuery = "";
		const idx = currentPreset ? this.getPresets().findIndex((p) => p.name.toLowerCase() === currentPreset.toLowerCase()) : -1;
		this.presetPickerIdx = idx >= 0 ? idx + 1 : 0;
		this.viewMode = "pick-preset";
	}
	private getFilteredPresetRows(): Array<{ kind: "none" | "preset" | "create"; label: string; preset?: SubagentPreset; createName?: string }> {
		const presets = this.getPresets();
		const q = this.presetPickerQuery.trim();
		const slug = presetSlug(q);
		const exact = slug.length > 0 && presets.some((p) => p.name.toLowerCase() === slug);
		const noneRow = { kind: "none" as const, label: "(None — inherit active session model & tools)" };
		const createRow = {
			kind: "create" as const,
			label: slug && !exact ? `+ Create new preset "@${slug}"…` : "+ Create new preset… (^N)",
			createName: slug && !exact ? slug : undefined,
		};
		const toRow = (p: SubagentPreset) => ({
			kind: "preset" as const,
			label: `@${cleanText(p.name)}  [${cleanText(p.scope)}]  ${cleanText(formatPresetShortSummary(p))}`,
			preset: p,
		});
		if (!q) return [noneRow, ...presets.map(toRow), createRow];
		const matched = presets
			.map((p) => {
				const hit = fuzzyMatch(q, `${p.name} ${p.model} ${p.thinking} ${p.tools.join(" ")} ${p.skills.join(" ")}`);
				return hit.matches ? { p, score: hit.score } : null;
			})
			.filter((x): x is { p: SubagentPreset; score: number } => x !== null)
			.sort((a, b) => a.score - b.score)
			.map(({ p }) => toRow(p));
		return [noneRow, ...matched, createRow];
	}
	private assignPresetToPickerTarget(presetName: string | undefined): void {
		const target = this.presetPickerTarget;
		if (!target) this.viewMode = "tabs";
		else if (target.scope === "workflow-node" && this.draft) {
			const node = this.draft.nodes[target.nodeIndex];
			if (node) node.preset = presetName;
			this.viewMode = target.returnTo;
		} else if (target.scope === "loop-default") {
			this.loopDefaultPreset = presetName;
			this.viewMode = "tabs";
			this.activeTab = "loops";
		}
		this.presetPickerTarget = null;
		this.presetPickerQuery = "";
	}
	private triggerCreatePresetFromPicker(prefillName?: string): void {
		const slug = presetSlug(prefillName ?? this.presetPickerQuery);
		if (this.callbacks.onCreatePreset) {
			this.callbacks.onCreatePreset(slug || undefined, (name) => { if (name) this.assignPresetToPickerTarget(name); });
			return;
		}
		this.callbacks.onOpenPresets?.();
	}
	private applyPresetPickerSelection(): void {
		const rows = this.getFilteredPresetRows();
		const row = rows[clampIndex(this.presetPickerIdx, rows.length)];
		if (!row) return;
		if (row.kind === "create") this.triggerCreatePresetFromPicker(row.createName);
		else this.assignPresetToPickerTarget(row.preset?.name);
	}

	private nextUniqueNodeId(prefix: string): string {
		const existing = new Set((this.draft?.nodes ?? []).map((n) => n.id));
		let seq = (this.draft?.nodes.length ?? 0) + 1;
		while (existing.has(`${prefix}-${seq}`)) seq += 1;
		return `${prefix}-${seq}`;
	}
	private insertDraftNode(node: WorkflowNodeDef, insertAt: number, openEditor: boolean): void {
		if (!this.draft) return;
		this.draft.nodes.splice(insertAt, 0, node);
		this.draftNodeCursor = insertAt;
		this.workflowField = "nodes";
		this.editorNotice = "";
		if (openEditor) this.openNodeEditor(insertAt);
	}
	private addNodeKind(kind: "chain" | "branch" | "merge"): void {
		if (!this.draft) return;
		const anchor = this.draft.nodes[this.draftNodeCursor] ?? this.draft.nodes[this.draft.nodes.length - 1];
		const n = this.draft.nodes.length;
		if (kind === "chain") {
			this.insertDraftNode(
				{ id: this.nextUniqueNodeId("step"), name: `Step ${n + 1}`, dependsOn: anchor ? [anchor.id] : [] }, n, true,
			);
		} else if (kind === "branch") {
			this.insertDraftNode(
				{ id: this.nextUniqueNodeId("branch"), name: `Parallel Branch ${n + 1}`, preset: anchor?.preset, dependsOn: anchor ? [...anchor.dependsOn] : [] },
				Math.min(n, this.draftNodeCursor + 1), false,
			);
		} else {
			const depended = new Set(this.draft.nodes.flatMap((node) => node.dependsOn));
			const leaves = this.draft.nodes.filter((node) => !depended.has(node.id)).map((node) => node.id);
			this.insertDraftNode(
				{ id: this.nextUniqueNodeId("merge"), name: "Synthesize / Join", dependsOn: leaves.length ? leaves : this.draft.nodes.slice(-1).map((node) => node.id) },
				n, false,
			);
		}
	}
	private removeDraftNode(nodeIndex: number): void {
		if (!this.draft || nodeIndex < 0 || nodeIndex >= this.draft.nodes.length) return;
		if (this.draft.nodes.length <= 1) { this.editorNotice = "Workflow must have at least one node"; return; }
		const [removed] = this.draft.nodes.splice(nodeIndex, 1);
		if (removed) {
			for (const n of this.draft.nodes) {
				n.dependsOn = n.dependsOn.filter((d) => d !== removed.id);
				if (n.retryTargetNodeId === removed.id) n.retryTargetNodeId = undefined;
			}
		}
		this.editorNotice = "";
		this.clampSelections();
	}
	private moveDraftNode(nodeIndex: number, delta: number): void {
		if (!this.draft) return;
		const nextIdx = nodeIndex + delta;
		if (nextIdx < 0 || nextIdx >= this.draft.nodes.length) return;
		[this.draft.nodes[nodeIndex], this.draft.nodes[nextIdx]] = [this.draft.nodes[nextIdx]!, this.draft.nodes[nodeIndex]!];
		this.draftNodeCursor = nextIdx;
	}
	private toggleNodeDep(node: WorkflowNodeDef, depId: string): void {
		if (!this.draft) return;
		node.dependsOn = node.dependsOn.includes(depId) ? node.dependsOn.filter((d) => d !== depId) : [...node.dependsOn, depId];
		if (node.retryTargetNodeId && !collectAncestorNodeIds(this.draft, node.id).includes(node.retryTargetNodeId)) node.retryTargetNodeId = undefined;
	}
	private stepNodeInGraph(nodes: readonly WorkflowNodeDef[], curIdx: number, dir: "up" | "down" | "left" | "right"): number {
		const nextId = navigateGraphSpatially(nodes, nodes[curIdx]?.id, dir);
		return nextId ? nodes.findIndex((n) => n.id === nextId) : -1;
	}
	private openNodeEditor(idx: number): void {
		if (!this.draft?.nodes[idx]) return;
		this.editingNodeIdx = idx;
		this.nodeField = "name";
		this.viewMode = "edit-node";
	}
	private handleFormCommonKey(key: string, onEsc: () => void): boolean {
		if (isEsc(key)) { onEsc(); return true; }
		if (matchesKey(key, "ctrl+s")) { this.saveDraft(); return true; }
		if (matchesKey(key, "ctrl+r")) { this.startDraftGoalPrompt(); return true; }
		return false;
	}

	private handleInspectTemplateKey(key: string): boolean {
		const tpl = this.getInspectedTemplate();
		if (isQuit(key) || !tpl) { this.viewMode = "tabs"; return true; }
		const ordered = getOrderedNodes(tpl);
		const dir = isDown(key) ? "down" : isUp(key) ? "up" : isLeft(key) ? "left" : isRight(key) ? "right" : null;
		if (dir) {
			const next = this.stepNodeInGraph(ordered, this.inspectNodeIdx, dir);
			if (next >= 0) this.inspectNodeIdx = next;
		} else if (isKey(key, "e") || isEnter(key)) this.openEditWorkflow(tpl, false);
		else if (isKey(key, "d")) this.openEditWorkflow(tpl, true);
		else if (key === "P") this.callbacks.onOpenPresets?.();
		else if (isKey(key, "g")) { this.inputMode = "template-goal"; this.inputBuffer = ""; }
		else if (isKey(key, "r")) { this.viewMode = "tabs"; this.callbacks.onStartTemplate?.(tpl); }
		return true;
	}

	private handleEditWorkflowKey(key: string): boolean {
		if (!this.draft) { this.viewMode = "tabs"; return true; }
		if (this.handleFormCommonKey(key, () => this.closeDraftEditor())) return true;
		const isText = this.workflowField === "name" || this.workflowField === "id";
		const fIdx = WORKFLOW_FORM_FIELDS.indexOf(this.workflowField);
		if (isTab(key) || isShiftTab(key)) {
			this.workflowField = cycleChoice(WORKFLOW_FORM_FIELDS, this.workflowField, isShiftTab(key) ? -1 : 1);
			return true;
		}
		if (isDown(key, !isText)) {
			if (this.workflowField === "nodes") {
				const next = this.graphViewEnabled ? this.stepNodeInGraph(this.draft.nodes, this.draftNodeCursor, "down") : Math.min(this.draft.nodes.length - 1, this.draftNodeCursor + 1);
				if (next >= 0) this.draftNodeCursor = next;
			} else {
				this.workflowField = WORKFLOW_FORM_FIELDS[Math.min(WORKFLOW_FORM_FIELDS.length - 1, fIdx + 1)]!;
				if (this.workflowField === "nodes") this.draftNodeCursor = 0;
			}
			return true;
		}
		if (isUp(key, !isText)) {
			if (this.workflowField === "nodes") {
				const prev = this.graphViewEnabled ? this.stepNodeInGraph(this.draft.nodes, this.draftNodeCursor, "up") : this.draftNodeCursor - 1;
				if (prev >= 0) this.draftNodeCursor = prev;
				else this.workflowField = "concurrency";
			} else {
				this.workflowField = WORKFLOW_FORM_FIELDS[Math.max(0, fIdx - 1)]!;
			}
			return true;
		}
		if (isText) {
			if (isEnter(key)) { this.workflowField = WORKFLOW_FORM_FIELDS[Math.min(WORKFLOW_FORM_FIELDS.length - 1, fIdx + 1)]!; return true; }
			const field = createTextFieldState(this.workflowField === "name" ? this.draft.name : this.draft.id);
			if (handleTextFieldKey(field, key, { multiline: false }) === "edited") {
				if (this.workflowField === "name") {
					this.draft.name = field.value;
					if (!this.draftIdManuallyEdited) this.draft.id = slugifyId(this.draft.name);
				} else {
					this.draft.id = field.value.toLowerCase().replace(/[^a-z0-9_-]/g, "-");
					this.draftIdManuallyEdited = true;
				}
			}
			return true;
		}
		if (isKey(key, "s")) { this.saveDraft(); return true; }
		if (key === "P") { this.callbacks.onOpenPresets?.(); return true; }
		const left = isLeft(key);
		const right = isRight(key);
		if (this.workflowField === "concurrency") {
			if (left || right || isActivate(key)) {
				this.draft.maxConcurrency = cycleChoice(CONCURRENCY_CHOICES, (this.draft.maxConcurrency ?? 4) as 1 | 2 | 4 | 8, left ? -1 : 1, 2);
			}
			return true;
		}
		if (isKey(key, "v")) this.graphViewEnabled = !this.graphViewEnabled;
		else if (this.graphViewEnabled && (left || right)) {
			const next = this.stepNodeInGraph(this.draft.nodes, this.draftNodeCursor, left ? "left" : "right");
			if (next >= 0) this.draftNodeCursor = next;
		} else if (isKey(key, "a")) this.addNodeKind("chain");
		else if (isKey(key, "b")) this.addNodeKind("branch");
		else if (isKey(key, "m")) this.addNodeKind("merge");
		else if (isKey(key, "x") || matchesKey(key, "delete")) this.removeDraftNode(this.draftNodeCursor);
		else if (key === "K") this.moveDraftNode(this.draftNodeCursor, -1);
		else if (key === "J") this.moveDraftNode(this.draftNodeCursor, 1);
		else if (isKey(key, "p")) {
			const node = this.draft.nodes[this.draftNodeCursor];
			if (node) this.openPresetPicker({ scope: "workflow-node", nodeIndex: this.draftNodeCursor, returnTo: "edit-workflow" }, node.preset);
		} else if (isKey(key, "e") || isActivate(key)) this.openNodeEditor(this.draftNodeCursor);
		return true;
	}

	private handleEditNodeKey(key: string): boolean {
		if (!this.draft) { this.viewMode = "tabs"; return true; }
		const node = this.draft.nodes[this.editingNodeIdx];
		if (!node) { this.viewMode = "edit-workflow"; return true; }
		if (this.handleFormCommonKey(key, () => { this.viewMode = "edit-workflow"; })) return true;
		const fields = this.getNodeFormFields(node);
		if (!fields.includes(this.nodeField)) this.nodeField = fields[0]!;
		const isText = this.nodeField === "name" || this.nodeField === "id" || this.nodeField === "prompt" || this.nodeField === "command";
		const fIdx = fields.indexOf(this.nodeField);
		if (isTab(key) || isShiftTab(key)) { this.nodeField = cycleChoice(fields, this.nodeField, isShiftTab(key) ? -1 : 1); return true; }
		if (isDown(key, !isText)) { this.nodeField = fields[Math.min(fields.length - 1, fIdx + 1)]!; return true; }
		if (isUp(key, !isText)) { this.nodeField = fields[Math.max(0, fIdx - 1)]!; return true; }
		if (isText) {
			if (isEnter(key)) { this.nodeField = fields[Math.min(fields.length - 1, fIdx + 1)]!; return true; }
			const cur = this.nodeField === "name" ? node.name : this.nodeField === "id" ? node.id : this.nodeField === "prompt" ? (node.prompt ?? "") : (nodeCmd(node) ?? "");
			const field = createTextFieldState(cur);
			if (handleTextFieldKey(field, key, { multiline: false }) === "edited") {
				if (this.nodeField === "name") node.name = field.value;
				else if (this.nodeField === "id") this.renameDraftNodeId(node, field.value.toLowerCase().replace(/[^a-z0-9_-]/g, "-"));
				else if (this.nodeField === "prompt") node.prompt = field.value;
				else node.metadata = { ...(node.metadata ?? {}), command: field.value };
			}
			return true;
		}
		if (key === "P") { this.callbacks.onOpenPresets?.(); return true; }
		const left = isLeft(key);
		const right = isRight(key);
		const act = isActivate(key);
		const clear = isBackspace(key) || key === "x";
		const delta = left ? -1 : 1;
		if (this.nodeField === "mode" && (left || right || act)) this.setNodeShellMode(node, !isShellNode(node));
		else if (this.nodeField === "preset") {
			if (clear) node.preset = undefined;
			else if (left || right) {
				const names: Array<string | undefined> = [undefined, ...this.getPresets().map((p) => p.name)];
				const curIdx = node.preset ? names.findIndex((n) => n?.toLowerCase() === node.preset?.toLowerCase()) : 0;
				node.preset = names[(Math.max(0, curIdx) + delta + names.length) % names.length];
			} else if (act) this.openPresetPicker({ scope: "workflow-node", nodeIndex: this.editingNodeIdx, returnTo: "edit-node" }, node.preset);
		} else if (this.nodeField === "dependsOn") {
			if (clear) { node.dependsOn = []; node.retryTargetNodeId = undefined; }
			else if (act) { this.depPickerIdx = 0; this.viewMode = "pick-deps"; }
		} else if (this.nodeField === "retryTarget") {
			if (clear) node.retryTargetNodeId = undefined;
			else if (left || right || act) node.retryTargetNodeId = cycleChoice([undefined, ...collectAncestorNodeIds(this.draft, node.id)], node.retryTargetNodeId, delta, 0);
		} else if (this.nodeField === "loopRounds" && (left || right || act)) {
			node.maxLoopRounds = cycleChoice(LOOP_ROUND_CHOICES, (node.maxLoopRounds ?? 2) as 1 | 2 | 3 | 5, delta, 1);
		} else if (this.nodeField === "retries") {
			if (isKey(key, "c") || key === " ") node.continueOnError = !node.continueOnError;
			else if (left || right || act) node.maxRetries = cycleChoice(RETRY_CHOICES, (node.maxRetries ?? 0) as 0 | 1 | 2 | 3, delta, 0);
		}
		return true;
	}

	private handlePresetPickerKey(key: string): boolean {
		const rows = this.getFilteredPresetRows();
		if (isEsc(key)) {
			const target = this.presetPickerTarget;
			this.presetPickerTarget = null;
			this.presetPickerQuery = "";
			this.viewMode = target?.scope === "workflow-node" ? target.returnTo : "tabs";
		} else if (matchesKey(key, "ctrl+n")) this.triggerCreatePresetFromPicker();
		else if (isDown(key, false)) this.presetPickerIdx = Math.min(rows.length - 1, this.presetPickerIdx + 1);
		else if (isUp(key, false) || matchesKey(key, "ctrl+p")) this.presetPickerIdx = Math.max(0, this.presetPickerIdx - 1);
		else if (isEnter(key)) this.applyPresetPickerSelection();
		else if (isBackspace(key)) { if (this.presetPickerQuery) { this.presetPickerQuery = this.presetPickerQuery.slice(0, -1); this.presetPickerIdx = 0; } }
		else if (matchesKey(key, "ctrl+u")) { this.presetPickerQuery = ""; this.presetPickerIdx = 0; }
		else if (key === "P" && !this.presetPickerQuery) this.callbacks.onOpenPresets?.();
		else { const ch = extractPrintableInput(key); if (ch) { this.presetPickerQuery += ch; this.presetPickerIdx = 0; } }
		return true;
	}

	private handleDepPickerKey(key: string): boolean {
		const node = this.draft?.nodes[this.editingNodeIdx];
		if (!this.draft || !node) { this.viewMode = this.draft ? "edit-workflow" : "tabs"; return true; }
		const cands = this.draft.nodes.filter((n) => n.id !== node.id);
		if (isQuit(key) || isEnter(key)) this.viewMode = "edit-node";
		else if (isDown(key) && cands.length) this.depPickerIdx = Math.min(cands.length - 1, this.depPickerIdx + 1);
		else if (isUp(key)) this.depPickerIdx = Math.max(0, this.depPickerIdx - 1);
		else if (key === " " && cands[this.depPickerIdx]) this.toggleNodeDep(node, cands[this.depPickerIdx]!.id);
		return true;
	}

	handleKey(key: string): boolean {
		if (isKeyRelease(key)) return true;
		if (this.inputMode !== "none") {
			if (isEsc(key)) this.clearInlineInput();
			else if (isEnter(key)) this.submitInlineInput();
			else if (isBackspace(key)) this.inputBuffer = this.inputBuffer.slice(0, -1);
			else if (matchesKey(key, "ctrl+u")) this.inputBuffer = "";
			else { const ch = extractPrintableInput(key); if (ch) this.inputBuffer += ch; }
			return true;
		}
		if (this.viewMode === "inspect-template") return this.handleInspectTemplateKey(key);
		if (this.viewMode === "edit-workflow") return this.handleEditWorkflowKey(key);
		if (this.viewMode === "edit-node") return this.handleEditNodeKey(key);
		if (this.viewMode === "pick-preset") return this.handlePresetPickerKey(key);
		if (this.viewMode === "pick-deps") return this.handleDepPickerKey(key);
		if (isQuit(key)) { if (this.inspectingNode) this.inspectingNode = false; else this.callbacks.onClose?.(); }
		else if (isTab(key) || isRight(key)) this.setActiveTab(cycleChoice(TABS, this.activeTab, 1));
		else if (isLeft(key)) this.setActiveTab(cycleChoice(TABS, this.activeTab, -1));
		else if (isDown(key)) this.moveSelection(1);
		else if (isUp(key)) this.moveSelection(-1);
		else if (key === "P") this.callbacks.onOpenPresets?.();
		else if (isEnter(key)) {
			if (this.activeTab === "templates") this.openEditWorkflow(undefined, false);
			else if (this.activeTab === "runs") { if (this.getSelectedRun()?.nodeOrder.length) this.inspectingNode = !this.inspectingNode; }
			else if (this.getSelectedLoop()) this.inspectingNode = !this.inspectingNode;
			else { this.inputMode = "new-loop"; this.inputBuffer = ""; }
		} else if (this.activeTab === "runs") this.handleRunsTabKey(key);
		else if (this.activeTab === "templates") this.handleTemplatesTabKey(key);
		else this.handleLoopsTabKey(key);
		return true;
	}

	private handleRunsTabKey(key: string): void {
		const run = this.getSelectedRun();
		if (isKey(key, "[")) this.switchRun(-1);
		else if (isKey(key, "]")) this.switchRun(1);
		else if (isKey(key, "v")) this.graphViewEnabled = !this.graphViewEnabled;
		else if (isKey(key, "p") && run && (run.status === "running" || run.status === "paused")) this.callbacks.onPauseResumeRun?.(run);
		else if (isKey(key, "x") && run && (run.status === "running" || run.status === "paused")) this.callbacks.onCancelRun?.(run);
		else if (isKey(key, "r") && run && (run.status === "failed" || run.status === "cancelled")) this.callbacks.onRetryRun?.(run);
		else if (isKey(key, "f") && run) {
			const meta = run.nodes[run.nodeOrder[this.selectedNodeIdx] ?? ""]?.metadata;
			const paneId = typeof meta?.herdrPaneId === "string" ? meta.herdrPaneId : undefined;
			if (paneId) {
				this.callbacks.onFocusNodePane?.(
					paneId,
					typeof meta?.herdrWorkspaceId === "string" ? meta.herdrWorkspaceId : undefined,
					typeof meta?.herdrTabId === "string" ? meta.herdrTabId : undefined,
				);
			}
		}
	}
	private handleTemplatesTabKey(key: string): void {
		const tpl = this.getSelectedTemplate();
		if (isKey(key, "i") || key === " ") this.openTemplateInspector();
		else if (isKey(key, "n")) this.openNewWorkflowEditor();
		else if (isKey(key, "e")) this.openEditWorkflow(undefined, false);
		else if (isKey(key, "d")) this.openEditWorkflow(undefined, true);
		else if (key === "D" && tpl) this.callbacks.onDeleteTemplate?.(tpl);
		else if (isKey(key, "r") && tpl) this.callbacks.onStartTemplate?.(tpl);
		else if (isKey(key, "g") && tpl) { this.inputMode = "template-goal"; this.inputBuffer = ""; }
	}
	private handleLoopsTabKey(key: string): void {
		if (isKey(key, "n")) { this.inputMode = "new-loop"; this.inputBuffer = ""; }
		else if (isKey(key, "p")) this.openPresetPicker({ scope: "loop-default" }, this.loopDefaultPreset);
		else if (isKey(key, "x")) { const loop = this.getSelectedLoop(); if (loop?.status === "running") this.callbacks.onCancelLoop?.(loop); }
	}

	handleClick(x: number, y: number): boolean {
		const hit = this.hits.hitTest(x, y);
		if (!hit) return false;
		hit();
		return true;
	}
	private moveSelection(delta: number): void {
		if (this.activeTab === "runs") this.selectedNodeIdx = clampIndex(this.selectedNodeIdx + delta, this.getSelectedRun()?.nodeOrder.length ?? 0);
		else if (this.activeTab === "templates") this.selectedTemplateIdx = clampIndex(this.selectedTemplateIdx + delta, this.templates.length);
		else this.selectedLoopIdx = clampIndex(this.selectedLoopIdx + delta, this.loops.length);
	}
	private addToolbarLine(buttons: readonly ToolbarButton[], rightText: string, width: number, startX: number, y: number): string {
		let bx = startX;
		const left = ` ${buttons.map((b) => {
			this.hits.add(bx, y, b.label.length, 1, b.onClick);
			bx += b.label.length + 3;
			return b.bold ? paint(b.label, b.color, PALETTE.bold) : paint(b.label, b.color);
		}).join(paint(" · ", PALETTE.border))}`;
		return fillRow(left, rightText, width);
	}
	private pushRow(lines: string[], xOffset: number, contentStartY: number, width: number, raw: string, selected: boolean, onClick: () => void): void {
		this.hits.add(xOffset + 1, contentStartY + lines.length, width, 1, onClick);
		const fitted = padRight(trunc(raw, width), width);
		lines.push(selected ? paintSelectedRow(fitted) : fitted);
	}
	private addFieldLine(
		lines: string[], maxLen: number, label: string, focused: boolean, value: string, hint: string,
		width: number, xOffset: number, contentStartY: number, onClick: () => void,
	): void {
		if (lines.length >= maxLen) return;
		this.hits.add(xOffset + 1, contentStartY + lines.length, width, 1, onClick);
		lines.push(fillRow(`${fieldPrefix(label, focused)}${value}`, hint && width >= 54 ? `${paint(hint, PALETTE.inkMuted)} ` : "", width));
	}
	private addPillLine(
		lines: string[], maxLen: number, label: string, focused: boolean, pills: readonly PillChoice[], hint: string,
		width: number, xOffset: number, contentStartY: number, extraRight?: { raw: string; active: boolean; onClick: () => void },
	): void {
		if (lines.length >= maxLen) return;
		const rowY = contentStartY + lines.length;
		const prefix = fieldPrefix(label, focused);
		let px = xOffset + 1 + visibleWidth(prefix);
		const parts = pills.map((p) => {
			if (px + p.raw.length <= xOffset + width - 1) this.hits.add(px, rowY, p.raw.length, 1, p.onClick);
			px += p.raw.length + 1;
			return stylePill(p.raw, p.active);
		});
		let body = `${prefix}${parts.join(" ")}`;
		if (extraRight) {
			this.hits.add(px + 2, rowY, extraRight.raw.length, 1, extraRight.onClick);
			body += `  ${stylePill(extraRight.raw, extraRight.active)}`;
		}
		lines.push(fillRow(body, hint ? paint(hint, PALETTE.inkMuted) : "", width));
	}
	private addGraphHitBoxes(hitBoxes: readonly GraphNodeHitBox[], findIdx: (id: string) => number, onSelect: (idx: number) => void): void {
		for (const hb of hitBoxes) {
			const idx = findIdx(hb.nodeId);
			if (idx >= 0) this.hits.add(hb.x, hb.y, hb.width, hb.height, () => onSelect(idx));
		}
	}
	private buildTabBar(innerWidth: number, xOffset: number, yOffset: number): string {
		let cx = 1;
		const parts = TABS.flatMap((tab, i) => {
			const label = ` ${TAB_LABELS[tab]} `;
			const w = visibleWidth(label);
			if (cx <= innerWidth) this.hits.add(xOffset + cx, yOffset + 1, Math.min(cx + w - 1, innerWidth) - cx + 1, 1, () => this.setActiveTab(tab));
			cx += w + (i < TABS.length - 1 ? 1 : 0);
			const styled = tab === this.activeTab ? paint(label, PALETTE.accent, PALETTE.bold, PALETTE.underline) : paint(label, PALETTE.inkMuted);
			return i < TABS.length - 1 ? [styled, paint("·", PALETTE.border)] : [styled];
		});
		return padRight(trunc(parts.join(""), innerWidth), innerWidth);
	}

	render(width: number, height: number, options?: WorkflowsModalRenderOptions): string[] {
		this.clampSelections();
		this.hits.clear();
		const xOffset = options?.xOffset ?? 0;
		const yOffset = options?.yOffset ?? 0;
		const safeW = Math.max(0, Math.floor(width));
		const safeH = Math.max(0, Math.floor(height));
		if (!safeW || !safeH) return [];
		const innerW = Math.max(1, safeW - 2);
		const innerH = Math.max(0, safeH - 2);
		const bodyLines: string[] = [];
		const inputRows = this.inputMode !== "none" && innerH >= 5 ? 2 : 0;
		let title = "Workflows";
		let rightLabel = `${this.runs.length} runs · ${this.loops.length} loops`;
		let footer = "";
		let content: string[] = [];
		let budget = Math.max(0, innerH - inputRows);

		if (this.viewMode === "tabs") {
			if (innerH >= 1) bodyLines.push(this.buildTabBar(innerW, xOffset, yOffset));
			if (innerH >= 2) bodyLines.push(padRight("", innerW));
			budget = Math.max(0, innerH - 2 - inputRows);
			if (budget > 0) {
				content = this.activeTab === "runs"
					? this.renderRunsTab(innerW, budget, xOffset, yOffset + 3)
					: this.activeTab === "templates"
						? this.renderTemplatesTab(innerW, budget, xOffset, yOffset + 3)
						: this.renderLoopsTab(innerW, budget, xOffset, yOffset + 3);
			}
			footer = this.activeTab === "templates"
				? "Enter edit · r run · n new · i inspect · Esc close"
				: this.activeTab === "loops"
					? "n new loop · Enter inspect · x cancel · Esc close"
					: "[/] run · j/k node · Enter inspect · v view · Esc close";
		} else if (this.viewMode === "inspect-template") {
			const tpl = this.getInspectedTemplate();
			title = `Workflow Inspector · ${cleanText(tpl?.name ?? "Unknown")}`;
			rightLabel = tpl ? `${tpl.nodes.length} nodes · ${this.getTemplateSource(tpl.id)}` : "";
			content = this.renderInspectTemplate(innerW, budget, xOffset, yOffset + 1);
			footer = "h/j/k/l or click node · Enter/e edit · r run · g goal · d dup · P presets · Esc back";
		} else if (this.viewMode === "edit-workflow") {
			title = this.draftOriginalId ? "Workflow Node Editor (Edit)" : "Workflow Node Editor (New)";
			rightLabel = `${this.draft?.nodes.length ?? 0} nodes · ${this.getPresets().length} presets`;
			content = this.renderEditWorkflow(innerW, budget, xOffset, yOffset + 1);
			footer = this.workflowField === "nodes"
				? "h/j/k/l move · a chain · b branch · m join · p preset · Enter edit · ^R run · ^S save"
				: "Type directly · Tab/↑↓ fields · ←→ pills · ^R run · ^S save · Esc cancel";
		} else if (this.viewMode === "edit-node") {
			const node = this.draft?.nodes[this.editingNodeIdx];
			title = `Edit Node · ${cleanText(node?.id || "node")}`;
			rightLabel = `node ${this.editingNodeIdx + 1}/${this.draft?.nodes.length ?? 0}`;
			content = this.renderEditNode(innerW, budget, xOffset, yOffset + 1);
			footer = "Type directly · Tab/↑↓ fields · ←→ cycle · Enter pick · ^S save · Esc back";
		} else if (this.viewMode === "pick-preset") {
			title = "Select Preset Building Block";
			rightLabel = `${this.getPresets().length} presets`;
			content = this.renderPresetPicker(innerW, budget, xOffset, yOffset + 1);
			footer = "Type to filter · ↑↓ select · Enter assign · P manage presets · Esc back";
		} else {
			const node = this.draft?.nodes[this.editingNodeIdx];
			title = `Upstream Dependencies · ${cleanText(node?.id || "node")}`;
			rightLabel = `${node?.dependsOn.length ?? 0} selected`;
			content = this.renderDepPicker(innerW, budget, xOffset, yOffset + 1);
			footer = "↑↓ move · Space toggle · Enter/Esc done";
		}
		for (let i = 0; i < budget; i++) bodyLines.push(padRight(trunc(cleanText(content[i] ?? ""), innerW), innerW));

		if (inputRows === 2) {
			const goalName = this.viewMode === "edit-workflow" || this.viewMode === "edit-node"
				? this.draft?.name || this.draft?.id || "Workflow"
				: (this.viewMode === "inspect-template" ? this.getInspectedTemplate() : this.getSelectedTemplate())?.name ?? "Workflow";
			const label = this.inputMode === "template-goal"
				? `Goal (${cleanText(goalName)}): `
				: `New Loop${this.loopDefaultPreset ? ` [@${this.loopDefaultPreset}]` : ""} ([@preset] goal | verify cmd): `;
			bodyLines.push(
				paint(getGlyphs().dashRule.repeat(innerW), PALETTE.accent),
				padRight(trunc(` ${paint(label, PALETTE.accent, PALETTE.bold)}${renderInputText(this.inputBuffer, "", true, true, PALETTE.ink, true)}`, innerW), innerW),
			);
			footer = "Enter launch · Ctrl+U clear · Esc cancel";
		}
		return renderBoxPane({
			title, rightLabel, bottomLeft: safeW > 6 ? trunc(footer, safeW - 6) : "",
			width: safeW, height: safeH, focused: true, lines: bodyLines,
		}).slice(0, safeH).map((ln) => trunc(cleanText(ln), safeW));
	}

	private renderInspectTemplate(width: number, height: number, xOffset: number, contentStartY: number): string[] {
		const tpl = this.getInspectedTemplate();
		if (!tpl) return [paint(" No workflow selected.", PALETTE.inkMuted)];
		const dag = validateWorkflowDag(tpl);
		const lines: string[] = [
			this.addToolbarLine([
				{ label: "Edit (Enter)", color: PALETTE.info, bold: true, onClick: () => this.openEditWorkflow(tpl, false) },
				{ label: "Duplicate (d)", color: PALETTE.ink, onClick: () => this.openEditWorkflow(tpl, true) },
				{ label: "Run (r)", color: PALETTE.success, bold: true, onClick: () => { this.viewMode = "tabs"; this.callbacks.onStartTemplate?.(tpl); } },
			], dag.valid ? paint("✓ Valid DAG ", PALETTE.success, PALETTE.bold) : paint(`✗ ${cleanText(dag.errors[0] ?? "Invalid")} `, PALETTE.danger, PALETTE.bold), width, xOffset + 2, contentStartY),
		];
		if (lines.length < height) lines.push(paint("─".repeat(width), PALETTE.border));
		if (lines.length < height) lines.push(trunc(` ${paint(cleanText(tpl.name), PALETTE.bold)} ${paint(`(${cleanText(tpl.id)})`, PALETTE.inkMuted)}  ${paint(`[${cleanText(tpl.topology)}]`, PALETTE.accent)}  conc:${tpl.maxConcurrency ?? 4}`, width));
		if (tpl.description && lines.length < height) lines.push(paintLine(` ${cleanText(tpl.description)}`, width, PALETTE.inkMuted));

		const ordered = getOrderedNodes(tpl);
		this.inspectNodeIdx = clampIndex(this.inspectNodeIdx, ordered.length);
		const sel = ordered[this.inspectNodeIdx];
		const remaining = Math.max(0, height - lines.length);
		if (!remaining) return lines;
		const detailReserve = remaining >= 10 ? 5 : remaining >= 6 ? 3 : 0;
		const graph = renderWorkflowGraph(ordered, { width, height: Math.max(1, remaining - detailReserve), selectedNodeId: sel?.id, focused: true, xOffset: xOffset + 1, yOffset: contentStartY + lines.length });
		this.addGraphHitBoxes(graph.hitBoxes, (id) => ordered.findIndex((n) => n.id === id), (idx) => { this.inspectNodeIdx = idx; });
		for (const gl of graph.lines) if (lines.length < height - detailReserve) lines.push(gl);
		while (lines.length < height - detailReserve) lines.push("");

		if (sel && lines.length < height) {
			lines.push(paint("─".repeat(width), PALETTE.border));
			const loopInfo = sel.retryTargetNodeId ? `  ↺ ${cleanText(sel.retryTargetNodeId)}(${sel.maxLoopRounds ?? 2}x)` : "";
			if (lines.length < height) lines.push(paintLine(` Node [${cleanText(sel.id)}] ${cleanText(sel.name)}  deps:${sel.dependsOn.join(", ") || "none"}${loopInfo}`, width, PALETTE.accent, true));
			if (sel.preset && lines.length < height) {
				const resolved = this.findPreset(sel.preset);
				if (resolved) {
					lines.push(paintLine(` Preset @${cleanText(resolved.name)}: ${cleanText(formatPresetShortSummary(resolved))}`, width, PALETTE.success));
					if (resolved.skills.length && lines.length < height) lines.push(paintLine(`   Skills: ${resolved.skills.join(", ")}`, width, PALETTE.inkMuted));
					if (resolved.tools.length && lines.length < height) lines.push(paintLine(`   Tools: ${resolved.tools.join(", ")}`, width, PALETTE.inkMuted));
				} else lines.push(paintLine(` Preset @${cleanText(sel.preset)}: not found (press P to create in /presets)`, width, PALETTE.accent));
			}
			const cmd = nodeCmd(sel);
			if (cmd && lines.length < height) lines.push(paintLine(` Shell gate: $ ${cleanText(cmd)}`, width, PALETTE.accent));
			wrapIntoLines(lines, sel.prompt ? ` Prompt: ${cleanText(sel.prompt)}` : " Prompt: (inherits workflow goal + upstream node outputs)", PALETTE.ink, width, height);
		}
		return lines;
	}

	private renderEditWorkflow(width: number, height: number, xOffset: number, contentStartY: number): string[] {
		const draft = this.draft;
		if (!draft) return [];
		const lines: string[] = [];
		const maxLen = height - 2;
		const addF = (label: string, focused: boolean, val: string, hint: string, onClick: () => void) =>
			this.addFieldLine(lines, maxLen, label, focused, val, hint, width, xOffset, contentStartY, onClick);
		const addP = (label: string, focused: boolean, pills: readonly PillChoice[], hint: string) =>
			this.addPillLine(lines, maxLen, label, focused, pills, hint, width, xOffset, contentStartY);
		addF("Name", this.workflowField === "name",
			renderInputText(draft.name, "e.g. Ship Feature, Parallel Audit", this.workflowField === "name", true, PALETTE.ink, true),
			"type directly", () => { this.workflowField = "name"; });
		addF("ID", this.workflowField === "id",
			renderInputText(draft.id, "slug-id", this.workflowField === "id", true, PALETTE.info, true),
			"a-z 0-9 - _", () => { this.workflowField = "id"; });
		addP("Parallel", this.workflowField === "concurrency",
			CONCURRENCY_CHOICES.map((num) => ({
				raw: ` ${num} `, active: (draft.maxConcurrency ?? 4) === num,
				onClick: () => { this.workflowField = "concurrency"; if (this.draft) this.draft.maxConcurrency = num; },
			})),
			width >= 54 ? "max concurrent nodes " : "");
		if (lines.length < maxLen) lines.push(paint("─".repeat(width), PALETTE.border));
		if (lines.length < maxLen) {
			const hdr = `Graph (${draft.nodes.length})`;
			const btns: ToolbarButton[] = [
				{ label: "+ Chain (a)", color: PALETTE.success, bold: true, onClick: () => this.addNodeKind("chain") },
				{ label: "+ Branch (b)", color: PALETTE.info, bold: true, onClick: () => this.addNodeKind("branch") },
				{ label: "+ Join (m)", color: PALETTE.accent, onClick: () => this.addNodeKind("merge") },
				{ label: "@Preset (p)", color: PALETTE.magenta, onClick: () => { const n = this.draft?.nodes[this.draftNodeCursor]; if (n) this.openPresetPicker({ scope: "workflow-node", nodeIndex: this.draftNodeCursor, returnTo: "edit-workflow" }, n.preset); } },
			];
			let bx = xOffset + 2 + visibleWidth(`${hdr}  `);
			const btnText = btns.map((b) => { this.hits.add(bx, contentStartY + lines.length, b.label.length, 1, b.onClick); bx += b.label.length + 3; return b.bold ? paint(b.label, b.color, PALETTE.bold) : paint(b.label, b.color); }).join(paint(" · ", PALETTE.border));
			lines.push(fillRow(` ${paint(hdr, this.workflowField === "nodes" ? PALETTE.accent : PALETTE.ink, PALETTE.bold)}  ${btnText}`, paint("Enter edit · x del ", PALETTE.inkMuted), width));
		}

		const selStrip = maxLen - lines.length >= 5 ? 1 : 0;
		const nodeBudget = Math.max(0, maxLen - selStrip - lines.length);
		const selNode = draft.nodes[this.draftNodeCursor];
		const clickNode = (idx: number) => {
			const already = this.workflowField === "nodes" && this.draftNodeCursor === idx;
			this.workflowField = "nodes";
			this.draftNodeCursor = idx;
			if (already) this.openNodeEditor(idx);
		};
		if (this.graphViewEnabled && nodeBudget >= 3) {
			const graph = renderWorkflowGraph(draft.nodes, { width, height: nodeBudget, selectedNodeId: selNode?.id, focused: this.workflowField === "nodes", xOffset: xOffset + 1, yOffset: contentStartY + lines.length });
			this.addGraphHitBoxes(graph.hitBoxes, (id) => draft.nodes.findIndex((n) => n.id === id), clickNode);
			for (const gl of graph.lines) if (lines.length < maxLen - selStrip) lines.push(gl);
		} else {
			const start = Math.max(0, Math.min(this.draftNodeCursor, Math.max(0, draft.nodes.length - nodeBudget)));
			for (let i = start; i < draft.nodes.length && lines.length < maxLen - selStrip; i++) {
				const n = draft.nodes[i]!;
				const isSel = this.workflowField === "nodes" && i === this.draftNodeCursor;
				const deps = n.dependsOn.length ? paint(` ← ${n.dependsOn.map(cleanText).join(",")}`, PALETTE.inkMuted) : "";
				const retry = n.retryTargetNodeId ? paint(` ↺${cleanText(n.retryTargetNodeId)}`, PALETTE.accent) : "";
				this.pushRow(lines, xOffset, contentStartY, width, ` ${isSel ? paint("▸", PALETTE.accent, PALETTE.bold) : " "} ${i + 1}. ${paint(cleanText(n.id), PALETTE.info, PALETTE.bold)} · ${cleanText(n.name)}  ${this.formatNodeBadge(n)}${deps}${retry}`, isSel, () => clickNode(i));
			}
		}
		while (lines.length < maxLen - selStrip) lines.push("");
		if (selStrip && selNode && lines.length < maxLen) {
			const depsInfo = selNode.dependsOn.length ? ` · deps:${selNode.dependsOn.join(",")}` : " · entry";
			const retryInfo = selNode.retryTargetNodeId ? ` · ↺${selNode.retryTargetNodeId}(${selNode.maxLoopRounds ?? 2}x)` : "";
			lines.push(fillRow(` ${paint("Node:", PALETTE.inkMuted)} ${paint(cleanText(selNode.id), PALETTE.info, PALETTE.bold)} (${cleanText(selNode.name)}) · ${this.formatNodeBadge(selNode, true)}${paint(depsInfo + retryInfo, PALETTE.inkMuted)}`, paint("v graph/list ", PALETTE.inkMuted), width));
		}
		if (lines.length < height) lines.push(paint("─".repeat(width), PALETTE.border));
		if (lines.length < height) {
			const rowY = contentStartY + lines.length;
			const dag = validateWorkflowDag(draft);
			const statusLeft = this.editorNotice
				? ` ${paint(cleanText(this.editorNotice), PALETTE.danger, PALETTE.bold)}`
				: dag.valid ? ` ${paint(`✓ Valid DAG (${draft.nodes.length} nodes)`, PALETTE.success)}` : ` ${paint(`✗ ${cleanText(dag.errors[0] ?? "Invalid DAG")}`, PALETTE.danger)}`;
			const [runTxt, saveTxt, cancelTxt] = [" Run (^R) ", " Save (^S) ", " Cancel (Esc) "];
			const cancelX = xOffset + 1 + Math.max(0, width - cancelTxt.length - 1);
			const saveX = cancelX - saveTxt.length - 1;
			this.hits.add(saveX - runTxt.length - 1, rowY, runTxt.length, 1, () => this.startDraftGoalPrompt());
			this.hits.add(saveX, rowY, saveTxt.length, 1, () => this.saveDraft());
			this.hits.add(cancelX, rowY, cancelTxt.length, 1, () => this.closeDraftEditor());
			lines.push(fillRow(statusLeft, `${PALETTE.inverse}${PALETTE.bold}${paint(runTxt, PALETTE.info)}${PALETTE.reset} ${PALETTE.inverse}${PALETTE.bold}${paint(saveTxt, PALETTE.success)}${PALETTE.reset} ${paint(cancelTxt, PALETTE.inkMuted)} `, width));
		}
		return lines;
	}

	private renderEditNode(width: number, height: number, xOffset: number, contentStartY: number): string[] {
		const node = this.draft?.nodes[this.editingNodeIdx];
		if (!this.draft || !node) return [];
		const lines: string[] = [];
		const isShell = isShellNode(node);
		const maxLen = height - 2;
		const addF = (label: string, focused: boolean, val: string, hint: string, onClick: () => void) =>
			this.addFieldLine(lines, maxLen, label, focused, val, hint, width, xOffset, contentStartY, onClick);
		const addP = (
			label: string, focused: boolean, pills: readonly PillChoice[], hint: string,
			extra?: { raw: string; active: boolean; onClick: () => void },
		) => this.addPillLine(lines, maxLen, label, focused, pills, hint, width, xOffset, contentStartY, extra);

		addP("Mode", this.nodeField === "mode", [
			{ raw: " Pi Agent ", active: !isShell, onClick: () => { this.nodeField = "mode"; this.setNodeShellMode(node, false); } },
			{ raw: " Shell Gate ", active: isShell, onClick: () => { this.nodeField = "mode"; this.setNodeShellMode(node, true); } },
		], "Space/←→ toggle ");
		addF("Name", this.nodeField === "name",
			renderInputText(node.name, "e.g. Build Feature, Run Tests", this.nodeField === "name", true, PALETTE.ink, true),
			"type directly", () => { this.nodeField = "name"; });
		addF("Node ID", this.nodeField === "id",
			renderInputText(node.id, "e.g. build, verify", this.nodeField === "id", true, PALETTE.info, true),
			"a-z 0-9 - _", () => { this.nodeField = "id"; });
		if (!isShell) {
			const resolved = this.findPreset(node.preset);
			const presetVal = node.preset
				? resolved
					? `${paint(`@${resolved.name}`, PALETTE.magenta, PALETTE.bold)} ${paint(`(${formatPresetShortSummary(resolved)})`, PALETTE.inkMuted)}`
					: `${paint(`@${node.preset}`, PALETTE.accent, PALETTE.bold)} ${paint("(not found)", PALETTE.accent)}`
				: paint("(inherit session default)", PALETTE.inkMuted);
			addF("Preset", this.nodeField === "preset", presetVal, "Enter pick · ←→ cycle", () => {
				this.nodeField = "preset";
				this.openPresetPicker({ scope: "workflow-node", nodeIndex: this.editingNodeIdx, returnTo: "edit-node" }, node.preset);
			});
			const pFocused = this.nodeField === "prompt";
			const rawPrompt = node.prompt ?? "";
			const rem = maxLen - lines.length;
			if (rem >= 7) {
				const boxW = Math.max(20, width - 2);
				const boxH = Math.min(5, Math.max(3, rem - 4));
				const cursor = pFocused ? `${CURSOR_MARKER}${PALETTE.inverse} ${PALETTE.reset}` : "";
				const content = !rawPrompt
					? [` ${renderInputText("", "Node instructions (optional — inherits workflow goal + upstream outputs)", pFocused, true, PALETTE.ink, true)}`]
					: wrapPlain(cleanText(rawPrompt), Math.max(4, boxW - 4))
						.slice(-Math.max(1, boxH - 2))
						.map((w, i, a) => ` ${paint(w, PALETTE.ink)}${i === a.length - 1 ? cursor : ""}`);
				const hdrC = pFocused ? PALETTE.accent : PALETTE.border;
				const hdrL = ` ${paint("Node Instructions", pFocused ? PALETTE.accent : PALETTE.inkMuted, PALETTE.bold)} `;
				const hdrR = ` ${paint(pFocused ? "typing" : "optional", pFocused ? PALETTE.accent : PALETTE.inkMuted)} `;
				const fill = paint("─".repeat(Math.max(1, boxW - visibleWidth(hdrL) - visibleWidth(hdrR) - 1)), hdrC);
				const section = [`${paint("─", hdrC)}${hdrL}${fill}${hdrR}`, ...content.slice(0, Math.max(1, boxH - 1))];
				this.hits.add(xOffset + 2, contentStartY + lines.length, boxW, section.length, () => { this.nodeField = "prompt"; });
				for (const sl of section) if (lines.length < maxLen) lines.push(` ${padRight(sl, boxW)}`);
			} else {
				addF("Prompt", pFocused, renderInputText(rawPrompt, "optional node instructions", pFocused, true, PALETTE.ink, true), "type directly", () => { this.nodeField = "prompt"; });
			}
		} else {
			const cmdVal = `${paint("$ ", PALETTE.accent, PALETTE.bold)}${renderInputText(nodeCmd(node) ?? "", "e.g. npm test", this.nodeField === "command", true, PALETTE.ink, true)}`;
			addF("Command", this.nodeField === "command", cmdVal, "bash -lc", () => { this.nodeField = "command"; });
		}
		const depVal = node.dependsOn.length
			? node.dependsOn.map((d) => paint(` ${cleanText(d)} `, PALETTE.info, PALETTE.bold)).join(" ")
			: paint("(entry node — runs immediately)", PALETTE.inkMuted);
		addF("Depends On", this.nodeField === "dependsOn", depVal, "Enter pick · Backspace clear", () => {
			this.nodeField = "dependsOn"; this.depPickerIdx = 0; this.viewMode = "pick-deps";
		});
		const ancestors = collectAncestorNodeIds(this.draft, node.id);
		const loopHint = !ancestors.length ? "add dependency first " : node.retryTargetNodeId ? "auto-checks VERDICT " : "loop on VERDICT ";
		addP("Loop Back", this.nodeField === "retryTarget",
			[undefined, ...ancestors].map((ch) => ({
				raw: ` ${ch ?? "none"} `, active: (node.retryTargetNodeId ?? undefined) === ch,
				onClick: () => { this.nodeField = "retryTarget"; node.retryTargetNodeId = ch; },
			})),
			loopHint);
		if (node.retryTargetNodeId) {
			addP("Max Loops", this.nodeField === "loopRounds",
				LOOP_ROUND_CHOICES.map((r) => ({
					raw: ` ${r}x `, active: (node.maxLoopRounds ?? 2) === r,
					onClick: () => { this.nodeField = "loopRounds"; node.maxLoopRounds = r; },
				})),
				"");
		}
		addP("Retries", this.nodeField === "retries",
			RETRY_CHOICES.map((r) => ({
				raw: ` ${r} `, active: (node.maxRetries ?? 0) === r,
				onClick: () => { this.nodeField = "retries"; node.maxRetries = r; },
			})),
			"c toggle cont ",
			{
				raw: node.continueOnError ? " cont-on-err:ON " : " cont-on-err:off ",
				active: Boolean(node.continueOnError),
				onClick: () => { this.nodeField = "retries"; node.continueOnError = !node.continueOnError; },
			});
		while (lines.length < maxLen) lines.push("");
		if (lines.length < height) lines.push(paint("─".repeat(width), PALETTE.border));
		if (lines.length < height) {
			const [backTxt, saveTxt] = [" ← Back to Workflow (Esc) ", " Save Workflow (^S) "];
			this.hits.add(xOffset + 2, contentStartY + lines.length, backTxt.length, 1, () => { this.viewMode = "edit-workflow"; });
			this.hits.add(xOffset + 1 + Math.max(0, width - saveTxt.length - 1), contentStartY + lines.length, saveTxt.length, 1, () => this.saveDraft());
			lines.push(fillRow(` ${paint(backTxt, PALETTE.info, PALETTE.bold)}`, `${PALETTE.inverse}${PALETTE.bold}${paint(saveTxt, PALETTE.success)}${PALETTE.reset} `, width));
		}
		return lines;
	}

	private renderPresetPicker(width: number, height: number, xOffset: number, contentStartY: number): string[] {
		const rows = this.getFilteredPresetRows();
		const clampedIdx = clampIndex(this.presetPickerIdx, rows.length);
		this.presetPickerIdx = clampedIdx;
		const manageBtn = "Manage Presets (P)";
		this.hits.add(xOffset + 1 + Math.max(0, width - manageBtn.length - 1), contentStartY, manageBtn.length, 1, () => this.callbacks.onOpenPresets?.());
		const lines: string[] = [
			fillRow(` ${paint(getGlyphs().promptChevron, PALETTE.accent, PALETTE.bold)} ${renderInputText(this.presetPickerQuery, "Search presets by name, model, tool, skill…", true, true)}`, `${paint(`${rows.length - 1} `, PALETTE.inkMuted)}${paint("· ", PALETTE.border)}${paint(manageBtn, PALETTE.accent, PALETTE.bold)} `, width),
		];
		if (lines.length < height) lines.push(paint("─".repeat(width), PALETTE.border));
		const listBudget = Math.max(1, Math.floor(Math.max(0, height - lines.length) * 0.58));
		const startIdx = Math.max(0, Math.min(clampedIdx, Math.max(0, rows.length - listBudget)));
		for (let i = startIdx; i < rows.length && lines.length < 2 + listBudget; i++) {
			this.pushRow(lines, xOffset, contentStartY, width, ` ${rows[i]!.label}`, i === clampedIdx, () => {
				const already = this.presetPickerIdx === i;
				this.presetPickerIdx = i;
				if (already) this.applyPresetPickerSelection();
			});
		}
		if (lines.length < height) lines.push(paint("─".repeat(width), PALETTE.border));
		const sel = rows[clampedIdx]?.preset;
		if (sel) {
			for (const d of [
				` Model: ${sel.model || "(session default)"}  ·  Thinking: ${sel.thinking}`,
				` Tools: ${sel.tools.length ? sel.tools.join(", ") : "(all default)"}`,
				` Skills: ${sel.skills.length ? sel.skills.join(", ") : "(none)"}`,
				` MCP: ${sel.mcpServers.length ? sel.mcpServers.join(", ") : "(none)"}`,
				...(sel.systemPrompt ? [` System prompt: ${sel.systemPrompt.replace(/\s+/g, " ").trim()}`] : []),
			]) if (lines.length < height) lines.push(paintLine(cleanText(d), width, PALETTE.inkMuted));
		} else {
			wrapIntoLines(lines, !this.getPresets().length ? " No presets configured yet. Press P to open /presets and create reusable agent building blocks." : " Node will inherit your active session model, thinking level, tools, and skills.", PALETTE.inkMuted, width, height);
		}
		return lines;
	}

	private renderDepPicker(width: number, height: number, xOffset: number, contentStartY: number): string[] {
		const node = this.draft?.nodes[this.editingNodeIdx];
		if (!this.draft || !node) return [];
		const cands = this.draft.nodes.filter((n) => n.id !== node.id);
		if (!cands.length) return [paint(" No other nodes in this workflow yet.", PALETTE.inkMuted)];
		const lines: string[] = [];
		for (let i = 0; i < cands.length && lines.length < height; i++) {
			const cand = cands[i]!;
			const box = node.dependsOn.includes(cand.id) ? paint("[✓]", PALETTE.success, PALETTE.bold) : paint("[ ]", PALETTE.inkMuted);
			this.pushRow(lines, xOffset, contentStartY, width, ` ${box} ${paint(cleanText(cand.id), PALETTE.info, PALETTE.bold)} · ${cleanText(cand.name)}${cand.preset ? paint(` @${cleanText(cand.preset)}`, PALETTE.magenta) : ""}`, i === this.depPickerIdx, () => { this.depPickerIdx = i; this.toggleNodeDep(node, cand.id); });
		}
		return lines;
	}

	private renderRunsTab(width: number, height: number, xOffset: number, contentStartY: number): string[] {
		const run = this.getSelectedRun();
		if (!run) return [paint(" No workflow runs yet. Switch to Templates tab and press Enter to start.", PALETTE.inkMuted)];
		const dur = run.startedAt !== undefined ? formatDuration((run.finishedAt ?? Date.now()) - run.startedAt) : "-";
		const lines: string[] = [trunc(`${this.runs.length > 1 ? `[${this.selectedRunIdx + 1}/${this.runs.length}] ` : ""}${paint(cleanText(run.name), PALETTE.bold)} [${cleanText(run.topology)}]  status:${cleanText(run.status)}  rounds:${run.rounds}  cost:${formatCost(run.totalCostUsd)}  dur:${dur}`, width)];
		if (this.runs.length > 1 && lines.length < height) {
			let cx = 1;
			const chips = this.runs.map((r, i) => {
				const lbl = ` ${i + 1}:${cleanText(r.name)} `;
				const w = visibleWidth(lbl);
				if (cx <= width) this.hits.add(xOffset + cx, contentStartY + lines.length, Math.min(cx + w - 1, width) - cx + 1, 1, () => { this.selectedRunIdx = i; this.selectedNodeIdx = 0; this.inspectingNode = false; });
				cx += w + 1;
				return i === this.selectedRunIdx ? paint(lbl, PALETTE.accent, PALETTE.bold, PALETTE.underline) : paint(lbl, PALETTE.inkMuted);
			});
			lines.push(trunc(chips.join(" "), width));
		}
		const rule = paint(getGlyphs().dashRule.repeat(width), PALETTE.border);
		const selNode = run.nodes[run.nodeOrder[this.selectedNodeIdx] ?? ""];
		if (this.inspectingNode) {
			if (!selNode) return [paint(" No node selected.", PALETTE.inkMuted)];
			if (lines.length < height) lines.push(rule);
			if (lines.length < height) lines.push(paintLine(`Inspecting Node: ${cleanText(selNode.name)} [${cleanText(selNode.id)}]${selNode.preset ? ` @${cleanText(selNode.preset)}` : ""} (${cleanText(selNode.status)})`, width, PALETTE.accent, true));
			if (lines.length < height) lines.push(paintLine(`role:${cleanText(selNode.role ?? "-")}  deps:${selNode.dependsOn.length ? selNode.dependsOn.map(cleanText).join(", ") : "none"}  retries:${selNode.retries}  dur:${formatDuration(selNode.durationMs)}  cost:${formatCost(selNode.costUsd)}${selNode.verdict ? `  verdict:${cleanText(selNode.verdict)}` : ""}`, width, PALETTE.inkMuted));
			if (lines.length < height) lines.push(rule);
			wrapIntoLines(lines, selNode.error ? `Error: ${cleanText(selNode.error)}` : cleanText(selNode.output || "(no output yet)"), selNode.error ? PALETTE.danger : PALETTE.ink, width, height);
			return lines;
		}
		const remainingH = Math.max(0, height - lines.length);
		if (!remainingH) return lines;
		const listBudget = Math.max(1, Math.floor(remainingH * 0.65));
		const previewBudget = Math.max(0, remainingH - listBudget);
		const pickNode = (idx: number) => { const already = this.selectedNodeIdx === idx; this.selectedNodeIdx = idx; if (already) this.inspectingNode = !this.inspectingNode; };
		if (this.graphViewEnabled && listBudget >= 4 && width >= 28) {
			const graph = renderRunGraph(run, { width, height: listBudget, selectedNodeId: run.nodeOrder[this.selectedNodeIdx], focused: true, xOffset: xOffset + 1, yOffset: contentStartY + lines.length });
			this.addGraphHitBoxes(graph.hitBoxes, (id) => run.nodeOrder.indexOf(id), pickNode);
			lines.push(...graph.lines);
			while (lines.length < height - previewBudget) lines.push("");
		} else {
			const start = Math.max(0, Math.min(this.selectedNodeIdx, Math.max(0, run.nodeOrder.length - listBudget)));
			for (let i = start; i < run.nodeOrder.length && i < start + listBudget; i++) {
				const ns = run.nodes[run.nodeOrder[i]!];
				if (!ns) continue;
				const deps = ns.dependsOn.length ? ` <- ${ns.dependsOn.map(cleanText).join(",")}` : "";
				this.pushRow(lines, xOffset, contentStartY, width, `${nodeStatusGlyph(ns.status)} ${cleanText(ns.name)}${ns.preset ? ` [@${cleanText(ns.preset)}]` : ""} (${cleanText(ns.status)})${deps}  ${formatDuration(ns.durationMs)}  ${formatCost(ns.costUsd)}`, i === this.selectedNodeIdx, () => pickNode(i));
			}
		}
		if (previewBudget > 0) {
			lines.push(rule);
			if (selNode) wrapIntoLines(lines, `[${cleanText(selNode.id)}] ${selNode.error ? `Error: ${cleanText(selNode.error)}` : cleanText(selNode.output || "(no output yet)")}`, selNode.error ? PALETTE.danger : PALETTE.ink, width, lines.length + Math.max(0, previewBudget - 1));
		}
		return lines;
	}

	private renderTemplatesTab(width: number, height: number, xOffset: number, contentStartY: number): string[] {
		const lines: string[] = [];
		if (height >= 4) {
			lines.push(
				this.addToolbarLine([
					{ label: "+ New (n)", color: PALETTE.success, bold: true, onClick: () => this.openNewWorkflowEditor() },
					{ label: "Edit (Enter)", color: PALETTE.info, bold: true, onClick: () => this.openEditWorkflow(undefined, false) },
					{ label: "Run (r)", color: PALETTE.accent, bold: true, onClick: () => { const tpl = this.getSelectedTemplate(); if (tpl) this.callbacks.onStartTemplate?.(tpl); } },
					{ label: "Inspect (i)", color: PALETTE.ink, onClick: () => this.openTemplateInspector() },
					{ label: "Presets (P)", color: PALETTE.magenta, onClick: () => this.callbacks.onOpenPresets?.() },
				], paint(`${this.templates.length} workflows `, PALETTE.inkMuted), width, xOffset + 2, contentStartY),
				paint("─".repeat(width), PALETTE.border),
			);
		}
		if (!this.templates.length) return [...lines, paint(" No workflow templates available. Press n to create one.", PALETTE.inkMuted)];
		const remaining = Math.max(1, height - lines.length);
		const previewReserve = remaining >= 10 ? Math.min(9, Math.floor(remaining * 0.5)) : remaining >= 5 ? 3 : 0;
		const listBudget = Math.max(1, remaining - previewReserve);
		const start = Math.max(0, Math.min(this.selectedTemplateIdx, Math.max(0, this.templates.length - listBudget)));
		for (let i = start; i < this.templates.length && lines.length < height - previewReserve; i++) {
			const tpl = this.templates[i]!;
			this.hits.add(xOffset + 1, contentStartY + lines.length, width, 1, () => { const already = this.selectedTemplateIdx === i; this.selectedTemplateIdx = i; if (already) this.openEditWorkflow(tpl, false); });
			const src = this.getTemplateSource(tpl.id);
			const srcTag = src === "custom" ? paint(" custom", PALETTE.success) : src === "override" ? paint(" edited", PALETTE.accent) : "";
			const presetsUsed = Array.from(new Set(tpl.nodes.map((n) => n.preset).filter(Boolean)));
			const presetTag = presetsUsed.length ? paint(` · ${presetsUsed.map((p) => `@${cleanText(p!)}`).join(",")}`, PALETTE.magenta) : "";
			const line = fillRow(` ${cleanText(tpl.name)}${srcTag}  ${paint(`[${cleanText(tpl.topology)}]`, PALETTE.info)}${presetTag}`, paint(`${tpl.nodes.length} nodes · ${tpl.maxConcurrency ?? 4}x `, PALETTE.inkMuted), width);
			lines.push(i === this.selectedTemplateIdx ? paintSelectedRow(line) : line);
		}
		const sel = this.getSelectedTemplate();
		if (sel && previewReserve > 0 && lines.length < height) {
			lines.push(paint("─".repeat(width), PALETTE.border));
			if (sel.description && lines.length < height) lines.push(paintLine(` ${cleanText(sel.description)}`, width, PALETTE.inkMuted));
			const graphBudget = Math.max(0, height - lines.length);
			if (graphBudget > 0) for (const gl of renderWorkflowGraph(sel.nodes, { width, height: graphBudget, focused: false }).lines) if (lines.length < height) lines.push(gl);
		}
		return lines;
	}

	private renderLoopsTab(width: number, height: number, xOffset: number, contentStartY: number): string[] {
		const lines: string[] = [];
		if (height >= 4) {
			lines.push(
				this.addToolbarLine([
					{ label: "+ New Loop (n)", color: PALETTE.success, bold: true, onClick: () => { this.inputMode = "new-loop"; this.inputBuffer = ""; } },
					{ label: this.loopDefaultPreset ? `Preset: @${cleanText(this.loopDefaultPreset)} (p)` : "Preset (p)", color: PALETTE.magenta, onClick: () => this.openPresetPicker({ scope: "loop-default" }, this.loopDefaultPreset) },
				], paint(`${this.loops.length} loops `, PALETTE.inkMuted), width, xOffset + 2, contentStartY),
				paint("─".repeat(width), PALETTE.border),
			);
		}
		if (!this.loops.length) return [...lines, paint(" No iteration loops yet. Press n (or Enter) to launch a Ralph loop.", PALETTE.inkMuted)];
		const sel = this.getSelectedLoop();
		if (this.inspectingNode) {
			if (!sel) return [...lines, paint(" No loop selected.", PALETTE.inkMuted)];
			lines.push(paintLine(`Inspecting Loop: ${cleanText(sel.config.name)}${sel.config.preset ? ` @${cleanText(sel.config.preset)}` : ""} [${cleanText(sel.status)}]`, width, PALETTE.accent, true));
			if (lines.length < height) lines.push(paintLine(`iter:${sel.currentIteration}/${sel.config.maxIterations}  cost:${formatCost(sel.totalCostUsd)}  failures:${sel.consecutiveFailures}`, width, PALETTE.inkMuted));
			if (lines.length < height) lines.push(paint("─".repeat(width), PALETTE.border));
			wrapIntoLines(lines, formatLoopSummary(sel), PALETTE.ink, width, height);
			return lines;
		}
		const listBudget = Math.max(1, Math.floor(Math.max(1, height - lines.length) * 0.55));
		for (let i = 0; i < this.loops.length && lines.length < 2 + listBudget; i++) {
			const loop = this.loops[i]!;
			const budget = loop.config.budgetCapUsd !== undefined ? `${formatCost(loop.totalCostUsd)}/${formatCost(loop.config.budgetCapUsd)}` : formatCost(loop.totalCostUsd);
			this.pushRow(lines, xOffset, contentStartY, width, ` ${cleanText(loop.config.name)}${loop.config.preset ? ` [@${cleanText(loop.config.preset)}]` : ""} [${cleanText(loop.status)}] iter ${loop.currentIteration}/${loop.config.maxIterations} budget ${budget}`, i === this.selectedLoopIdx, () => {
				const already = this.selectedLoopIdx === i;
				this.selectedLoopIdx = i;
				if (already) this.inspectingNode = !this.inspectingNode;
			});
		}
		if (sel && lines.length + 2 <= height) {
			lines.push(paint("─".repeat(width), PALETTE.border));
			wrapIntoLines(lines, formatLoopSummary(sel), PALETTE.ink, width, height);
		}
		return lines;
	}
}
