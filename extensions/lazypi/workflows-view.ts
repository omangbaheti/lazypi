import {
	CURSOR_MARKER,
	fuzzyMatch,
	isKeyRelease,
	matchesKey,
	truncateToWidth,
	visibleWidth,
} from "@earendil-works/pi-tui";
import {
	PALETTE,
	fillRow,
	padRight,
	paint,
	paintSelectedRow,
	renderBoxPane,
	renderInputText,
	sanitizeTerminalLine,
	stripForcedBg,
	wrapPlain,
} from "./ansi.ts";
import { extractPrintableInput } from "./prompt-input.ts";
import { getGlyphs } from "./terminal.ts";
import type { SubagentPreset } from "./types.ts";
import {
	navigateGraphSpatially,
	renderRunGraph,
	renderWorkflowGraph,
} from "./workflow-graph.ts";
import {
	collectAncestorNodeIds,
	createTopologyTemplate,
	validateWorkflowDag,
	type IterationLoopState,
	type TopologyKind,
	type WorkflowDefinition,
	type WorkflowNodeDef,
	type WorkflowNodeStatus,
	type WorkflowRunState,
} from "./workflows.ts";

export type WorkflowsTab = "runs" | "templates" | "loops";

export type WorkflowsViewMode =
	| "tabs"
	| "inspect-template"
	| "edit-workflow"
	| "edit-node"
	| "pick-preset"
	| "pick-deps";

const TABS: WorkflowsTab[] = ["runs", "templates", "loops"];

const TAB_LABELS: Record<WorkflowsTab, string> = {
	runs: "Runs",
	templates: "Templates",
	loops: "Loops",
};

export const BUILTIN_TOPOLOGY_KINDS: TopologyKind[] = [
	"software-factory",
	"hub-and-spoke",
	"pipeline",
	"fan-out-fan-in",
	"builder-reviewer",
	"org-kanban-dispatch",
];

const EDITOR_TOPOLOGY_CHOICES: Array<{ kind: TopologyKind; short: string }> = [
	{ kind: "custom", short: "custom" },
	{ kind: "pipeline", short: "pipeline" },
	{ kind: "builder-reviewer", short: "builder-rev" },
	{ kind: "hub-and-spoke", short: "hub-spoke" },
	{ kind: "fan-out-fan-in", short: "fan-out" },
	{ kind: "software-factory", short: "factory" },
	{ kind: "org-kanban-dispatch", short: "kanban" },
];

const CONCURRENCY_CHOICES = [1, 2, 4, 8] as const;
const LOOP_ROUND_CHOICES = [1, 2, 3, 5] as const;
const RETRY_CHOICES = [0, 1, 2, 3] as const;

type WorkflowFormField = "name" | "id" | "topology" | "concurrency" | "description" | "nodes";
const WORKFLOW_FORM_FIELDS: WorkflowFormField[] = [
	"name",
	"id",
	"topology",
	"concurrency",
	"description",
	"nodes",
];

type NodeFormField =
	| "mode"
	| "name"
	| "id"
	| "preset"
	| "prompt"
	| "command"
	| "dependsOn"
	| "retryTarget"
	| "loopRounds"
	| "retries";

export interface WorkflowsStartLoopInput {
	goal: string;
	verifyCommand?: string;
	preset?: string;
	maxIterations?: number;
}

export interface WorkflowsModalCallbacks {
	onStartTemplate?: (template: WorkflowDefinition, goal?: string) => void;
	onStartLoop?: (input: WorkflowsStartLoopInput) => void;
	onSaveTemplate?: (
		definition: WorkflowDefinition,
		originalId?: string,
	) => { ok: boolean; errors?: string[] } | boolean | void;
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

export interface WorkflowsModalRenderOptions {
	xOffset?: number;
	yOffset?: number;
}

interface ModalHitRegion {
	x: number;
	y: number;
	width: number;
	height: number;
	onClick: () => void;
}

export type WorkflowsInputMode = "none" | "template-goal" | "new-loop";

type PresetPickerTarget =
	| { scope: "workflow-node"; nodeIndex: number; returnTo: "edit-workflow" | "edit-node" }
	| { scope: "loop-default" };

function cleanText(text: string): string {
	return stripForcedBg(sanitizeTerminalLine(text));
}

function slugifyId(raw: string): string {
	const slug = raw
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, "-")
		.replace(/^-+|-+$/g, "")
		.slice(0, 40);
	return slug || "custom-workflow";
}

function cloneWorkflowDef(def: WorkflowDefinition): WorkflowDefinition {
	return {
		...def,
		nodes: def.nodes.map((n) => ({
			...n,
			dependsOn: [...n.dependsOn],
			metadata: n.metadata ? { ...n.metadata } : undefined,
		})),
	};
}

function formatDuration(ms?: number): string {
	if (ms === undefined || !Number.isFinite(ms) || ms < 0) return "-";
	if (ms < 1000) return `${Math.round(ms)}ms`;
	const sec = ms / 1000;
	if (sec < 60) return `${sec.toFixed(1)}s`;
	const min = Math.floor(sec / 60);
	const rem = Math.round(sec % 60);
	return `${min}m${rem}s`;
}

function formatCost(costUsd: number): string {
	const safe = Number.isFinite(costUsd) && costUsd >= 0 ? costUsd : 0;
	return `$${safe.toFixed(4)}`;
}

function formatPresetShortSummary(preset: SubagentPreset): string {
	const parts: string[] = [];
	if (preset.model) parts.push(preset.model);
	if (preset.thinking) parts.push(`think:${preset.thinking}`);
	if (preset.tools.length > 0) parts.push(`tools:${preset.tools.length}`);
	if (preset.skills.length > 0) parts.push(`skills:${preset.skills.length}`);
	if (preset.mcpServers.length > 0) parts.push(`mcp:${preset.mcpServers.length}`);
	return parts.join(" · ") || "default session settings";
}

function nodeStatusGlyph(status: WorkflowNodeStatus): string {
	const g = getGlyphs();
	switch (status) {
		case "completed":
			return paint(g.check, PALETTE.success, PALETTE.bold);
		case "failed":
			return paint(g.cross, PALETTE.danger, PALETTE.bold);
		case "running":
			return paint(g.play, PALETTE.accent, PALETTE.bold);
		case "skipped":
			return paint("-", PALETTE.inkMuted);
		case "cancelled":
			return paint("x", PALETTE.danger);
		default:
			return paint(g.diamond, PALETTE.inkMuted);
	}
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

	// Inspector state
	private inspectTemplateId?: string;
	private inspectNodeIdx = 0;

	// Workflow Editor state (Presets-modal direct-typing + live 2D Node Graph Canvas)
	private draft: WorkflowDefinition | null = null;
	private draftOriginalId?: string;
	private draftIdManuallyEdited = false;
	private workflowField: WorkflowFormField = "name";
	private draftNodeCursor = 0;
	private editorNotice = "";

	// Node Editor state (Presets-modal direct-typing style)
	private editingNodeIdx = 0;
	private nodeField: NodeFormField = "name";

	// Fuzzy Preset Picker & Dependencies Picker state
	private presetPickerTarget: PresetPickerTarget | null = null;
	private presetPickerQuery = "";
	private presetPickerIdx = 0;
	private depPickerIdx = 0;

	// Inline quick-launch bar (Templates goal & Loops new-loop prompts)
	private inputMode: WorkflowsInputMode = "none";
	private inputBuffer = "";

	// Unified clickable hit regions (exact Presets-modal pattern)
	private hitRegions: ModalHitRegion[] = [];

	constructor(options: WorkflowsModalOptions = {}) {
		this.activeTab = options.initialTab ?? "runs";
		this.runs = options.runs ? [...options.runs] : [];
		this.templates =
			options.templates && options.templates.length > 0
				? [...options.templates]
				: BUILTIN_TOPOLOGY_KINDS.map((k) => createTopologyTemplate(k));
		this.loops = options.loops ? [...options.loops] : [];
		this.staticPresets = options.presets ? [...options.presets] : [];
		this.getPresetsFn = options.getPresets;
		this.getTemplateSourceFn = options.getTemplateSource;
		this.callbacks = options.callbacks ?? {};
	}

	getActiveTab(): WorkflowsTab {
		return this.activeTab;
	}

	getViewMode(): WorkflowsViewMode {
		return this.viewMode;
	}

	isGraphViewEnabled(): boolean {
		return this.graphViewEnabled;
	}

	setActiveTab(tab: WorkflowsTab): void {
		this.activeTab = tab;
		this.viewMode = "tabs";
		this.inspectingNode = false;
		this.clearInlineInput();
	}

	getRunsCount(): number {
		return this.runs.length;
	}

	getInputMode(): WorkflowsInputMode {
		return this.inputMode;
	}

	getWorkflowField(): WorkflowFormField {
		return this.workflowField;
	}

	getNodeField(): NodeFormField {
		return this.nodeField;
	}

	getPresets(): readonly SubagentPreset[] {
		return this.getPresetsFn ? this.getPresetsFn() : this.staticPresets;
	}

	setPresets(presets: readonly SubagentPreset[]): void {
		this.staticPresets = [...presets];
	}

	private findPreset(name?: string): SubagentPreset | undefined {
		const clean = name?.trim().toLowerCase();
		if (!clean) return undefined;
		return this.getPresets().find((p) => p.name.toLowerCase() === clean);
	}

	private getTemplateSource(id: string): "builtin" | "override" | "custom" {
		if (this.getTemplateSourceFn) return this.getTemplateSourceFn(id);
		return id.startsWith("tpl-") ? "builtin" : "custom";
	}

	setRuns(runs: WorkflowRunState[]): void {
		this.runs = [...runs];
		this.clampSelections();
	}

	setTemplates(templates: WorkflowDefinition[]): void {
		this.templates = [...templates];
		this.clampSelections();
	}

	setLoops(loops: IterationLoopState[]): void {
		this.loops = [...loops];
		this.clampSelections();
	}

	getSelectedRun(): WorkflowRunState | undefined {
		return this.runs[this.selectedRunIdx];
	}

	getSelectedTemplate(): WorkflowDefinition | undefined {
		return this.templates[this.selectedTemplateIdx];
	}

	getSelectedLoop(): IterationLoopState | undefined {
		return this.loops[this.selectedLoopIdx];
	}

	isInspectingNode(): boolean {
		return this.inspectingNode;
	}

	getDraft(): WorkflowDefinition | null {
		return this.draft ? cloneWorkflowDef(this.draft) : null;
	}

	getSelectedDraftNodeId(): string | undefined {
		return this.draft?.nodes[this.draftNodeCursor]?.id;
	}

	focusRun(runId: string, nodeId?: string, openInspect = false): boolean {
		const rIdx = this.runs.findIndex((r) => r.runId === runId);
		if (rIdx < 0) return false;
		this.activeTab = "runs";
		this.viewMode = "tabs";
		this.selectedRunIdx = rIdx;
		const run = this.runs[rIdx]!;
		if (nodeId) {
			const nIdx = run.nodeOrder.indexOf(nodeId);
			this.selectedNodeIdx = nIdx >= 0 ? nIdx : 0;
		} else {
			this.selectedNodeIdx = 0;
		}
		this.inspectingNode = openInspect && run.nodeOrder.length > 0;
		return true;
	}

	focusLoop(loopId: string, openInspect = false): boolean {
		const lIdx = this.loops.findIndex((l) => l.config.id === loopId);
		if (lIdx < 0) return false;
		this.activeTab = "loops";
		this.viewMode = "tabs";
		this.selectedLoopIdx = lIdx;
		this.inspectingNode = openInspect;
		return true;
	}

	openTemplateInspector(templateOrId?: WorkflowDefinition | string): boolean {
		let tpl: WorkflowDefinition | undefined;
		if (typeof templateOrId === "string") {
			const q = templateOrId.trim().toLowerCase();
			tpl =
				this.templates.find((t) => t.id.toLowerCase() === q) ??
				this.templates.find((t) => t.topology.toLowerCase() === q) ??
				this.templates.find((t) => t.name.toLowerCase().includes(q));
		} else if (templateOrId) {
			tpl = templateOrId;
		} else {
			tpl = this.getSelectedTemplate();
		}
		if (!tpl) return false;
		const idx = this.templates.findIndex((t) => t.id === tpl!.id);
		if (idx >= 0) this.selectedTemplateIdx = idx;
		this.activeTab = "templates";
		this.inspectTemplateId = tpl.id;
		this.inspectNodeIdx = 0;
		this.viewMode = "inspect-template";
		this.clearInlineInput();
		return true;
	}

	openNewWorkflowEditor(): void {
		this.activeTab = "templates";
		const existingIds = new Set(this.templates.map((t) => t.id));
		let seq = 1;
		let id = "custom-workflow";
		while (existingIds.has(id)) {
			seq += 1;
			id = `custom-workflow-${seq}`;
		}
		const firstPreset = this.getPresets()[0]?.name;
		this.draft = {
			id,
			name: "",
			description: "",
			topology: "custom",
			maxConcurrency: 4,
			nodes: [
				{
					id: "build",
					name: "Build",
					preset: firstPreset,
					prompt: "Implement the requested task cleanly.",
					dependsOn: [],
				},
				{
					id: "review",
					name: "Review",
					prompt: "Review changes for bugs, edge cases, and regressions.",
					dependsOn: ["build"],
					retryTargetNodeId: "build",
					maxLoopRounds: 2,
				},
			],
		};
		this.draftOriginalId = undefined;
		this.draftIdManuallyEdited = false;
		this.workflowField = "name";
		this.draftNodeCursor = 0;
		this.editorNotice = "";
		this.viewMode = "edit-workflow";
		this.clearInlineInput();
	}

	openEditWorkflow(templateOrId?: WorkflowDefinition | string, duplicate = false): boolean {
		let tpl: WorkflowDefinition | undefined;
		if (typeof templateOrId === "string") {
			const q = templateOrId.trim().toLowerCase();
			tpl =
				this.templates.find((t) => t.id.toLowerCase() === q) ??
				this.templates.find((t) => t.topology.toLowerCase() === q) ??
				this.templates.find((t) => t.name.toLowerCase().includes(q));
		} else if (templateOrId) {
			tpl = templateOrId;
		} else {
			tpl = this.getSelectedTemplate();
		}
		if (!tpl) return false;
		const cloned = cloneWorkflowDef(tpl);
		if (duplicate) {
			const existingIds = new Set(this.templates.map((t) => t.id));
			const base = cloned.id.replace(/^tpl-/, "");
			let candidate = `${base}-custom`;
			let seq = 2;
			while (existingIds.has(candidate)) {
				candidate = `${base}-custom-${seq++}`;
			}
			cloned.id = candidate;
			cloned.name = `${cloned.name} (Custom)`;
			this.draftOriginalId = undefined;
			this.draftIdManuallyEdited = false;
		} else {
			this.draftOriginalId = tpl.id;
			this.draftIdManuallyEdited = true;
		}
		this.activeTab = "templates";
		this.draft = cloned;
		this.workflowField = "name";
		this.draftNodeCursor = 0;
		this.editorNotice = "";
		this.viewMode = "edit-workflow";
		this.clearInlineInput();
		return true;
	}

	private clearInlineInput(): void {
		this.inputMode = "none";
		this.inputBuffer = "";
	}

	private clampSelections(): void {
		this.selectedRunIdx = Math.max(0, Math.min(this.selectedRunIdx, Math.max(0, this.runs.length - 1)));
		const run = this.runs[this.selectedRunIdx];
		const nodeCount = run ? run.nodeOrder.length : 0;
		this.selectedNodeIdx = Math.max(0, Math.min(this.selectedNodeIdx, Math.max(0, nodeCount - 1)));
		this.selectedTemplateIdx = Math.max(
			0,
			Math.min(this.selectedTemplateIdx, Math.max(0, this.templates.length - 1)),
		);
		this.selectedLoopIdx = Math.max(0, Math.min(this.selectedLoopIdx, Math.max(0, this.loops.length - 1)));
		if (this.draft) {
			this.draftNodeCursor = Math.max(0, Math.min(this.draftNodeCursor, Math.max(0, this.draft.nodes.length - 1)));
			this.editingNodeIdx = Math.max(0, Math.min(this.editingNodeIdx, Math.max(0, this.draft.nodes.length - 1)));
		}
	}

	private switchRun(delta: number): void {
		if (this.runs.length <= 1) return;
		this.selectedRunIdx = (this.selectedRunIdx + delta + this.runs.length) % this.runs.length;
		this.selectedNodeIdx = 0;
		this.inspectingNode = false;
	}

	private getInspectedTemplate(): WorkflowDefinition | undefined {
		if (this.inspectTemplateId) {
			const found = this.templates.find((t) => t.id === this.inspectTemplateId);
			if (found) return found;
		}
		return this.getSelectedTemplate();
	}

	private getNodeFormFields(node: WorkflowNodeDef): NodeFormField[] {
		const isShell = typeof node.metadata?.command === "string";
		const base: NodeFormField[] = isShell
			? ["mode", "name", "id", "command", "dependsOn", "retryTarget"]
			: ["mode", "name", "id", "preset", "prompt", "dependsOn", "retryTarget"];
		if (node.retryTargetNodeId) base.push("loopRounds");
		base.push("retries");
		return base;
	}

	private setNodeShellMode(node: WorkflowNodeDef, shell: boolean): void {
		if (shell) {
			const cur = typeof node.metadata?.command === "string" ? node.metadata.command : "npm test";
			node.metadata = { ...(node.metadata ?? {}), command: cur };
		} else if (node.metadata) {
			const nextMeta = { ...node.metadata };
			delete nextMeta.command;
			node.metadata = Object.keys(nextMeta).length > 0 ? nextMeta : undefined;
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
			if (other.retryTargetNodeId === oldId) {
				other.retryTargetNodeId = newId;
			}
		}
	}

	private submitInlineInput(): void {
		const raw = this.inputBuffer.trim();
		const mode = this.inputMode;
		this.clearInlineInput();

		if (mode === "template-goal") {
			if ((this.viewMode === "edit-workflow" || this.viewMode === "edit-node") && this.draft) {
				const candidate = cloneWorkflowDef(this.draft);
				if (!candidate.name.trim()) candidate.name = candidate.id.trim() || "Custom Workflow";
				if (!candidate.id.trim()) candidate.id = slugifyId(candidate.name);
				const validation = validateWorkflowDag(candidate);
				if (!validation.valid) {
					this.editorNotice = `Cannot run: ${validation.errors[0] ?? "Invalid DAG"}`;
					return;
				}
				this.draft = null;
				this.draftOriginalId = undefined;
				this.editorNotice = "";
				this.viewMode = "tabs";
				this.callbacks.onStartTemplate?.(candidate, raw || undefined);
				return;
			}
			const tpl =
				this.viewMode === "inspect-template"
					? this.getInspectedTemplate()
					: this.getSelectedTemplate();
			if (tpl) {
				this.viewMode = "tabs";
				this.callbacks.onStartTemplate?.(tpl, raw || undefined);
			}
			return;
		}

		if (mode === "new-loop") {
			if (!raw) return;
			const pipeIdx = raw.indexOf("|");
			let goalPart = (pipeIdx >= 0 ? raw.slice(0, pipeIdx) : raw).trim();
			const verifyCommand = pipeIdx >= 0 ? raw.slice(pipeIdx + 1).trim() || undefined : undefined;
			let preset = this.loopDefaultPreset;
			const presetMatch = goalPart.match(/^@([a-z0-9][a-z0-9_-]{0,39})\s+(.+)$/i);
			if (presetMatch) {
				preset = presetMatch[1]!.toLowerCase();
				goalPart = presetMatch[2]!.trim();
			}
			if (!goalPart) return;
			this.callbacks.onStartLoop?.({
				goal: goalPart,
				verifyCommand,
				...(preset ? { preset } : {}),
				maxIterations: 5,
			});
		}
	}

	private saveDraft(): boolean {
		if (!this.draft) return false;
		const candidate = cloneWorkflowDef(this.draft);
		if (!candidate.name.trim()) {
			candidate.name = candidate.id.trim() || "Custom Workflow";
		}
		if (!candidate.id.trim()) {
			candidate.id = slugifyId(candidate.name);
		}
		const validation = validateWorkflowDag(candidate);
		if (!validation.valid) {
			this.editorNotice = `Cannot save: ${validation.errors[0] ?? "Invalid DAG"}`;
			return false;
		}
		const savedId = candidate.id.trim();
		const res = this.callbacks.onSaveTemplate?.(candidate, this.draftOriginalId);
		if (res && typeof res === "object" && !res.ok) {
			this.editorNotice = `Save failed: ${res.errors?.join("; ") ?? "unknown error"}`;
			return false;
		}
		if (res === false) {
			this.editorNotice = "Save failed";
			return false;
		}
		if (!this.callbacks.onSaveTemplate) {
			const next = this.templates.filter(
				(t) => t.id !== savedId && (!this.draftOriginalId || t.id !== this.draftOriginalId),
			);
			next.push(candidate);
			this.templates = next;
		}
		const idx = this.templates.findIndex((t) => t.id === savedId);
		if (idx >= 0) this.selectedTemplateIdx = idx;
		this.draft = null;
		this.draftOriginalId = undefined;
		this.editorNotice = "";
		this.viewMode = "tabs";
		this.activeTab = "templates";
		return true;
	}

	private startDraftGoalPrompt(): boolean {
		if (!this.draft) return false;
		const candidate = cloneWorkflowDef(this.draft);
		if (!candidate.name.trim()) candidate.name = candidate.id.trim() || "Custom Workflow";
		if (!candidate.id.trim()) candidate.id = slugifyId(candidate.name);
		const validation = validateWorkflowDag(candidate);
		if (!validation.valid) {
			this.editorNotice = `Cannot run: ${validation.errors[0] ?? "Invalid DAG"}`;
			return false;
		}
		this.editorNotice = "";
		this.inputMode = "template-goal";
		this.inputBuffer = "";
		return true;
	}

	private openPresetPicker(target: PresetPickerTarget, currentPreset?: string): void {
		this.presetPickerTarget = target;
		this.presetPickerQuery = "";
		const presets = this.getPresets();
		const idx = currentPreset
			? presets.findIndex((p) => p.name.toLowerCase() === currentPreset.toLowerCase())
			: -1;
		this.presetPickerIdx = idx >= 0 ? idx + 1 : 0;
		this.viewMode = "pick-preset";
	}

	private getFilteredPresetRows(): Array<{
		kind: "none" | "preset" | "create";
		label: string;
		preset?: SubagentPreset;
		createName?: string;
	}> {
		const presets = this.getPresets();
		const q = this.presetPickerQuery.trim();
		const cleanSlug = q
			.toLowerCase()
			.replace(/[^a-z0-9_-]+/g, "-")
			.replace(/^-+|-+$/g, "")
			.slice(0, 40);
		const noneRow = { kind: "none" as const, label: "(None — inherit active session model & tools)" };
		const exactExists = cleanSlug.length > 0 && presets.some((p) => p.name.toLowerCase() === cleanSlug);
		const createRow = {
			kind: "create" as const,
			label:
				cleanSlug && !exactExists
					? `+ Create new preset "@${cleanSlug}"…`
					: "+ Create new preset… (^N)",
			createName: cleanSlug && !exactExists ? cleanSlug : undefined,
		};
		if (!q) {
			return [
				noneRow,
				...presets.map((p) => ({
					kind: "preset" as const,
					label: `@${cleanText(p.name)}  [${cleanText(p.scope)}]  ${cleanText(formatPresetShortSummary(p))}`,
					preset: p,
				})),
				createRow,
			];
		}
		const matched = presets
			.map((p) => {
				const haystack = `${p.name} ${p.model} ${p.thinking} ${p.tools.join(" ")} ${p.skills.join(" ")}`;
				const m = fuzzyMatch(q, haystack);
				return m.matches ? { p, score: m.score } : null;
			})
			.filter((x): x is { p: SubagentPreset; score: number } => x !== null)
			.sort((a, b) => a.score - b.score)
			.map(({ p }) => ({
				kind: "preset" as const,
				label: `@${cleanText(p.name)}  [${cleanText(p.scope)}]  ${cleanText(formatPresetShortSummary(p))}`,
				preset: p,
			}));
		return [noneRow, ...matched, createRow];
	}

	private assignPresetToPickerTarget(presetName: string | undefined): void {
		const target = this.presetPickerTarget;
		if (!target) {
			this.viewMode = "tabs";
			return;
		}
		if (target.scope === "workflow-node" && this.draft) {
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
		const slug = (prefillName ?? this.presetPickerQuery)
			.trim()
			.toLowerCase()
			.replace(/[^a-z0-9_-]+/g, "-")
			.replace(/^-+|-+$/g, "")
			.slice(0, 40);
		if (this.callbacks.onCreatePreset) {
			this.callbacks.onCreatePreset(slug || undefined, (createdName) => {
				if (createdName) this.assignPresetToPickerTarget(createdName);
			});
			return;
		}
		this.callbacks.onOpenPresets?.();
	}

	private applyPresetPickerSelection(): void {
		const rows = this.getFilteredPresetRows();
		const clamped = Math.max(0, Math.min(this.presetPickerIdx, Math.max(0, rows.length - 1)));
		const row = rows[clamped];
		if (!row) return;
		if (row.kind === "create") {
			this.triggerCreatePresetFromPicker(row.createName);
			return;
		}
		this.assignPresetToPickerTarget(row.preset?.name);
	}

	private nextUniqueNodeId(prefix: string): string {
		const existing = new Set((this.draft?.nodes ?? []).map((n) => n.id));
		let seq = (this.draft?.nodes.length ?? 0) + 1;
		let id = `${prefix}-${seq}`;
		while (existing.has(id)) {
			seq += 1;
			id = `${prefix}-${seq}`;
		}
		return id;
	}

	private addChainedNode(openEditor = true): void {
		if (!this.draft) return;
		const anchor = this.draft.nodes[this.draftNodeCursor] ?? this.draft.nodes[this.draft.nodes.length - 1];
		const id = this.nextUniqueNodeId("step");
		const newNode: WorkflowNodeDef = {
			id,
			name: `Step ${this.draft.nodes.length + 1}`,
			dependsOn: anchor ? [anchor.id] : [],
		};
		this.draft.nodes.push(newNode);
		this.draftNodeCursor = this.draft.nodes.length - 1;
		this.workflowField = "nodes";
		this.editorNotice = "";
		if (openEditor) {
			this.editingNodeIdx = this.draftNodeCursor;
			this.nodeField = "name";
			this.viewMode = "edit-node";
		}
	}

	private addParallelBranchNode(openEditor = false): void {
		if (!this.draft) return;
		const anchor = this.draft.nodes[this.draftNodeCursor] ?? this.draft.nodes[this.draft.nodes.length - 1];
		const id = this.nextUniqueNodeId("branch");
		const newNode: WorkflowNodeDef = {
			id,
			name: `Parallel Branch ${this.draft.nodes.length + 1}`,
			preset: anchor?.preset,
			dependsOn: anchor ? [...anchor.dependsOn] : [],
		};
		const insertAt = Math.min(this.draft.nodes.length, this.draftNodeCursor + 1);
		this.draft.nodes.splice(insertAt, 0, newNode);
		this.draftNodeCursor = insertAt;
		this.workflowField = "nodes";
		this.editorNotice = "";
		if (openEditor) {
			this.editingNodeIdx = insertAt;
			this.nodeField = "name";
			this.viewMode = "edit-node";
		}
	}

	private addFanInMergeNode(openEditor = false): void {
		if (!this.draft) return;
		const dependedOn = new Set<string>();
		for (const n of this.draft.nodes) {
			for (const d of n.dependsOn) dependedOn.add(d);
		}
		const leaves = this.draft.nodes.filter((n) => !dependedOn.has(n.id)).map((n) => n.id);
		const id = this.nextUniqueNodeId("merge");
		const newNode: WorkflowNodeDef = {
			id,
			name: "Synthesize / Join",
			dependsOn: leaves.length > 0 ? leaves : this.draft.nodes.slice(-1).map((n) => n.id),
		};
		this.draft.nodes.push(newNode);
		this.draftNodeCursor = this.draft.nodes.length - 1;
		this.workflowField = "nodes";
		this.editorNotice = "";
		if (openEditor) {
			this.editingNodeIdx = this.draftNodeCursor;
			this.nodeField = "name";
			this.viewMode = "edit-node";
		}
	}

	private applyTopologyBlueprintToDraft(): void {
		if (!this.draft) return;
		const blueprint = createTopologyTemplate(this.draft.topology);
		this.draft.nodes = blueprint.nodes.map((n) => ({
			...n,
			dependsOn: [...n.dependsOn],
			metadata: n.metadata ? { ...n.metadata } : undefined,
		}));
		this.draftNodeCursor = 0;
		this.editorNotice = "";
	}

	private removeDraftNode(nodeIndex: number): void {
		if (!this.draft || nodeIndex < 0 || nodeIndex >= this.draft.nodes.length) return;
		if (this.draft.nodes.length <= 1) {
			this.editorNotice = "Workflow must have at least one node";
			return;
		}
		const [removed] = this.draft.nodes.splice(nodeIndex, 1);
		if (removed) {
			for (const n of this.draft.nodes) {
				n.dependsOn = n.dependsOn.filter((d) => d !== removed.id);
				if (n.retryTargetNodeId === removed.id) {
					n.retryTargetNodeId = undefined;
				}
			}
		}
		this.editorNotice = "";
		this.clampSelections();
	}

	private moveDraftNode(nodeIndex: number, delta: number): void {
		if (!this.draft) return;
		const nextIdx = nodeIndex + delta;
		if (nextIdx < 0 || nextIdx >= this.draft.nodes.length) return;
		const tmp = this.draft.nodes[nodeIndex]!;
		this.draft.nodes[nodeIndex] = this.draft.nodes[nextIdx]!;
		this.draft.nodes[nextIdx] = tmp;
		this.draftNodeCursor = nextIdx;
	}

	private handleInspectTemplateKey(key: string): boolean {
		const tpl = this.getInspectedTemplate();
		if (matchesKey(key, "escape") || key === "Escape" || key === "escape" || key === "q" || matchesKey(key, "q")) {
			this.viewMode = "tabs";
			return true;
		}
		if (!tpl) {
			this.viewMode = "tabs";
			return true;
		}
		const dag = validateWorkflowDag(tpl);
		const orderedNodes = dag.valid
			? dag.topologicalOrder
					.map((id) => tpl.nodes.find((n) => n.id === id))
					.filter((n): n is WorkflowNodeDef => Boolean(n))
			: tpl.nodes;
		const curNodeId = orderedNodes[this.inspectNodeIdx]?.id;
		const moveInspectDir = (dir: "up" | "down" | "left" | "right") => {
			const nextId = navigateGraphSpatially(orderedNodes, curNodeId, dir);
			if (nextId) {
				const nextIdx = orderedNodes.findIndex((n) => n.id === nextId);
				if (nextIdx >= 0) this.inspectNodeIdx = nextIdx;
			}
		};
		if (matchesKey(key, "down") || key === "ArrowDown" || key === "j" || matchesKey(key, "j")) {
			moveInspectDir("down");
			return true;
		}
		if (matchesKey(key, "up") || key === "ArrowUp" || key === "k" || matchesKey(key, "k")) {
			moveInspectDir("up");
			return true;
		}
		if (matchesKey(key, "left") || key === "ArrowLeft" || key === "h" || matchesKey(key, "h")) {
			moveInspectDir("left");
			return true;
		}
		if (matchesKey(key, "right") || key === "ArrowRight" || key === "l" || matchesKey(key, "l")) {
			moveInspectDir("right");
			return true;
		}
		if (key === "e" || matchesKey(key, "e")) {
			this.openEditWorkflow(tpl, false);
			return true;
		}
		if (key === "d" || matchesKey(key, "d")) {
			this.openEditWorkflow(tpl, true);
			return true;
		}
		if (key === "P") {
			this.callbacks.onOpenPresets?.();
			return true;
		}
		if (key === "g" || matchesKey(key, "g")) {
			this.inputMode = "template-goal";
			this.inputBuffer = "";
			return true;
		}
		if (key === "r" || matchesKey(key, "r")) {
			this.viewMode = "tabs";
			this.callbacks.onStartTemplate?.(tpl);
			return true;
		}
		if (matchesKey(key, "return") || matchesKey(key, "enter") || key === "Enter" || key === "\r" || key === "\n") {
			this.openEditWorkflow(tpl, false);
			return true;
		}
		return true;
	}

	private handleEditWorkflowKey(key: string): boolean {
		if (!this.draft) {
			this.viewMode = "tabs";
			return true;
		}
		if (matchesKey(key, "escape") || key === "Escape" || key === "escape") {
			this.draft = null;
			this.draftOriginalId = undefined;
			this.editorNotice = "";
			this.viewMode = "tabs";
			return true;
		}
		if (matchesKey(key, "ctrl+s")) {
			this.saveDraft();
			return true;
		}
		if (matchesKey(key, "ctrl+r")) {
			this.startDraftGoalPrompt();
			return true;
		}

		const isTextField =
			this.workflowField === "name" ||
			this.workflowField === "id" ||
			this.workflowField === "description";

		const isTab = matchesKey(key, "tab") || key === "Tab" || key === "\t";
		const isShiftTab = matchesKey(key, "shift+tab") || key === "\x1b[Z";
		const isArrowDown = matchesKey(key, "down") || key === "ArrowDown";
		const isArrowUp = matchesKey(key, "up") || key === "ArrowUp";
		const isVimDown = !isTextField && (key === "j" || matchesKey(key, "j"));
		const isVimUp = !isTextField && (key === "k" || matchesKey(key, "k"));

		if (isTab || isShiftTab) {
			const idx = WORKFLOW_FORM_FIELDS.indexOf(this.workflowField);
			const delta = isShiftTab ? -1 : 1;
			this.workflowField =
				WORKFLOW_FORM_FIELDS[(idx + delta + WORKFLOW_FORM_FIELDS.length) % WORKFLOW_FORM_FIELDS.length]!;
			return true;
		}

		if (isArrowDown || isVimDown) {
			if (this.workflowField === "nodes") {
				if (this.graphViewEnabled) {
					const curId = this.draft.nodes[this.draftNodeCursor]?.id;
					const nextId = navigateGraphSpatially(this.draft.nodes, curId, "down");
					if (nextId) {
						const nextIdx = this.draft.nodes.findIndex((n) => n.id === nextId);
						if (nextIdx >= 0) this.draftNodeCursor = nextIdx;
					}
				} else if (this.draftNodeCursor < this.draft.nodes.length - 1) {
					this.draftNodeCursor += 1;
				}
			} else {
				const idx = WORKFLOW_FORM_FIELDS.indexOf(this.workflowField);
				this.workflowField = WORKFLOW_FORM_FIELDS[Math.min(WORKFLOW_FORM_FIELDS.length - 1, idx + 1)]!;
				if (this.workflowField === "nodes") this.draftNodeCursor = 0;
			}
			return true;
		}

		if (isArrowUp || isVimUp) {
			if (this.workflowField === "nodes") {
				if (this.graphViewEnabled) {
					const curId = this.draft.nodes[this.draftNodeCursor]?.id;
					const prevId = navigateGraphSpatially(this.draft.nodes, curId, "up");
					if (prevId) {
						const prevIdx = this.draft.nodes.findIndex((n) => n.id === prevId);
						if (prevIdx >= 0) this.draftNodeCursor = prevIdx;
					} else {
						this.workflowField = "description";
					}
				} else if (this.draftNodeCursor > 0) {
					this.draftNodeCursor -= 1;
				} else {
					this.workflowField = "description";
				}
			} else {
				const idx = WORKFLOW_FORM_FIELDS.indexOf(this.workflowField);
				this.workflowField = WORKFLOW_FORM_FIELDS[Math.max(0, idx - 1)]!;
			}
			return true;
		}

		if (isTextField) {
			if (matchesKey(key, "return") || matchesKey(key, "enter") || key === "Enter" || key === "\r" || key === "\n") {
				const idx = WORKFLOW_FORM_FIELDS.indexOf(this.workflowField);
				this.workflowField = WORKFLOW_FORM_FIELDS[Math.min(WORKFLOW_FORM_FIELDS.length - 1, idx + 1)]!;
				return true;
			}
			if (matchesKey(key, "ctrl+u")) {
				if (this.workflowField === "name") this.draft.name = "";
				else if (this.workflowField === "id") {
					this.draft.id = "";
					this.draftIdManuallyEdited = true;
				} else if (this.workflowField === "description") this.draft.description = "";
				return true;
			}
			if (matchesKey(key, "backspace") || key === "Backspace" || key === "\x7f" || key === "\x08") {
				if (this.workflowField === "name") {
					this.draft.name = this.draft.name.slice(0, -1);
					if (!this.draftIdManuallyEdited) this.draft.id = slugifyId(this.draft.name);
				} else if (this.workflowField === "id") {
					this.draft.id = this.draft.id.slice(0, -1);
					this.draftIdManuallyEdited = true;
				} else if (this.workflowField === "description") {
					this.draft.description = (this.draft.description ?? "").slice(0, -1);
				}
				return true;
			}
			const printable = extractPrintableInput(key);
			if (printable) {
				if (this.workflowField === "name") {
					this.draft.name += printable;
					if (!this.draftIdManuallyEdited) this.draft.id = slugifyId(this.draft.name);
				} else if (this.workflowField === "id") {
					const clean = printable.toLowerCase().replace(/[^a-z0-9_-]/g, "-");
					if (clean) {
						this.draft.id += clean;
						this.draftIdManuallyEdited = true;
					}
				} else if (this.workflowField === "description") {
					this.draft.description = (this.draft.description ?? "") + printable;
				}
			}
			return true;
		}

		if (key === "s" || matchesKey(key, "s")) {
			this.saveDraft();
			return true;
		}
		if (key === "P") {
			this.callbacks.onOpenPresets?.();
			return true;
		}

		const isLeft = matchesKey(key, "left") || key === "ArrowLeft" || key === "h" || matchesKey(key, "h");
		const isRight = matchesKey(key, "right") || key === "ArrowRight" || key === "l" || matchesKey(key, "l");
		const isActivate =
			matchesKey(key, "return") ||
			matchesKey(key, "enter") ||
			key === "Enter" ||
			key === "\r" ||
			key === "\n" ||
			key === " ";

		if (this.workflowField === "topology") {
			if (key === "L") {
				this.applyTopologyBlueprintToDraft();
				return true;
			}
			if (isLeft || isRight || isActivate) {
				const curIdx = EDITOR_TOPOLOGY_CHOICES.findIndex((c) => c.kind === this.draft!.topology);
				const safeIdx = curIdx >= 0 ? curIdx : 0;
				const delta = isLeft ? -1 : 1;
				this.draft.topology =
					EDITOR_TOPOLOGY_CHOICES[(safeIdx + delta + EDITOR_TOPOLOGY_CHOICES.length) % EDITOR_TOPOLOGY_CHOICES.length]!.kind;
				return true;
			}
			return true;
		}

		if (this.workflowField === "concurrency") {
			if (isLeft || isRight || isActivate) {
				const cur = this.draft.maxConcurrency ?? 4;
				const idx = CONCURRENCY_CHOICES.indexOf(cur as (typeof CONCURRENCY_CHOICES)[number]);
				const safeIdx = idx >= 0 ? idx : 2;
				const delta = isLeft ? -1 : 1;
				this.draft.maxConcurrency =
					CONCURRENCY_CHOICES[(safeIdx + delta + CONCURRENCY_CHOICES.length) % CONCURRENCY_CHOICES.length]!;
				return true;
			}
			return true;
		}

		if (this.workflowField === "nodes") {
			if (key === "v" || matchesKey(key, "v")) {
				this.graphViewEnabled = !this.graphViewEnabled;
				return true;
			}
			if (this.graphViewEnabled && (isLeft || isRight)) {
				const curId = this.draft.nodes[this.draftNodeCursor]?.id;
				const nextId = navigateGraphSpatially(this.draft.nodes, curId, isLeft ? "left" : "right");
				if (nextId) {
					const nextIdx = this.draft.nodes.findIndex((n) => n.id === nextId);
					if (nextIdx >= 0) this.draftNodeCursor = nextIdx;
				}
				return true;
			}
			if (key === "a" || matchesKey(key, "a")) {
				this.addChainedNode(true);
				return true;
			}
			if (key === "b" || matchesKey(key, "b")) {
				this.addParallelBranchNode(false);
				return true;
			}
			if (key === "m" || matchesKey(key, "m")) {
				this.addFanInMergeNode(false);
				return true;
			}
			if (key === "x" || matchesKey(key, "x") || matchesKey(key, "delete")) {
				this.removeDraftNode(this.draftNodeCursor);
				return true;
			}
			if (key === "K") {
				this.moveDraftNode(this.draftNodeCursor, -1);
				return true;
			}
			if (key === "J") {
				this.moveDraftNode(this.draftNodeCursor, 1);
				return true;
			}
			if (key === "p" || matchesKey(key, "p")) {
				const node = this.draft.nodes[this.draftNodeCursor];
				if (node) {
					this.openPresetPicker(
						{ scope: "workflow-node", nodeIndex: this.draftNodeCursor, returnTo: "edit-workflow" },
						node.preset,
					);
				}
				return true;
			}
			if (key === "e" || matchesKey(key, "e") || isActivate) {
				if (this.draft.nodes[this.draftNodeCursor]) {
					this.editingNodeIdx = this.draftNodeCursor;
					this.nodeField = "name";
					this.viewMode = "edit-node";
				}
				return true;
			}
		}

		return true;
	}

	private handleEditNodeKey(key: string): boolean {
		if (!this.draft) {
			this.viewMode = "tabs";
			return true;
		}
		const node = this.draft.nodes[this.editingNodeIdx];
		if (!node) {
			this.viewMode = "edit-workflow";
			return true;
		}
		if (matchesKey(key, "escape") || key === "Escape" || key === "escape") {
			this.viewMode = "edit-workflow";
			return true;
		}
		if (matchesKey(key, "ctrl+s")) {
			this.saveDraft();
			return true;
		}
		if (matchesKey(key, "ctrl+r")) {
			this.startDraftGoalPrompt();
			return true;
		}

		const fields = this.getNodeFormFields(node);
		if (!fields.includes(this.nodeField)) {
			this.nodeField = fields[0]!;
		}
		const isTextField =
			this.nodeField === "name" ||
			this.nodeField === "id" ||
			this.nodeField === "prompt" ||
			this.nodeField === "command";

		const isTab = matchesKey(key, "tab") || key === "Tab" || key === "\t";
		const isShiftTab = matchesKey(key, "shift+tab") || key === "\x1b[Z";
		const isArrowDown = matchesKey(key, "down") || key === "ArrowDown";
		const isArrowUp = matchesKey(key, "up") || key === "ArrowUp";
		const isVimDown = !isTextField && (key === "j" || matchesKey(key, "j"));
		const isVimUp = !isTextField && (key === "k" || matchesKey(key, "k"));

		if (isTab || isShiftTab) {
			const idx = fields.indexOf(this.nodeField);
			const delta = isShiftTab ? -1 : 1;
			this.nodeField = fields[(idx + delta + fields.length) % fields.length]!;
			return true;
		}
		if (isArrowDown || isVimDown) {
			const idx = fields.indexOf(this.nodeField);
			this.nodeField = fields[Math.min(fields.length - 1, idx + 1)]!;
			return true;
		}
		if (isArrowUp || isVimUp) {
			const idx = fields.indexOf(this.nodeField);
			this.nodeField = fields[Math.max(0, idx - 1)]!;
			return true;
		}

		if (isTextField) {
			if (matchesKey(key, "return") || matchesKey(key, "enter") || key === "Enter" || key === "\r" || key === "\n") {
				const idx = fields.indexOf(this.nodeField);
				this.nodeField = fields[Math.min(fields.length - 1, idx + 1)]!;
				return true;
			}
			if (matchesKey(key, "ctrl+u")) {
				if (this.nodeField === "name") node.name = "";
				else if (this.nodeField === "id") this.renameDraftNodeId(node, "");
				else if (this.nodeField === "prompt") node.prompt = "";
				else if (this.nodeField === "command") {
					node.metadata = { ...(node.metadata ?? {}), command: "" };
				}
				return true;
			}
			if (matchesKey(key, "backspace") || key === "Backspace" || key === "\x7f" || key === "\x08") {
				if (this.nodeField === "name") node.name = node.name.slice(0, -1);
				else if (this.nodeField === "id") this.renameDraftNodeId(node, node.id.slice(0, -1));
				else if (this.nodeField === "prompt") node.prompt = (node.prompt ?? "").slice(0, -1);
				else if (this.nodeField === "command") {
					const cur = typeof node.metadata?.command === "string" ? node.metadata.command : "";
					node.metadata = { ...(node.metadata ?? {}), command: cur.slice(0, -1) };
				}
				return true;
			}
			const printable = extractPrintableInput(key);
			if (printable) {
				if (this.nodeField === "name") node.name += printable;
				else if (this.nodeField === "id") {
					const clean = printable.toLowerCase().replace(/[^a-z0-9_-]/g, "-");
					if (clean) this.renameDraftNodeId(node, node.id + clean);
				} else if (this.nodeField === "prompt") {
					node.prompt = (node.prompt ?? "") + printable;
				} else if (this.nodeField === "command") {
					const cur = typeof node.metadata?.command === "string" ? node.metadata.command : "";
					node.metadata = { ...(node.metadata ?? {}), command: cur + printable };
				}
			}
			return true;
		}

		if (key === "P") {
			this.callbacks.onOpenPresets?.();
			return true;
		}

		const isLeft = matchesKey(key, "left") || key === "ArrowLeft" || key === "h" || matchesKey(key, "h");
		const isRight = matchesKey(key, "right") || key === "ArrowRight" || key === "l" || matchesKey(key, "l");
		const isActivate =
			matchesKey(key, "return") ||
			matchesKey(key, "enter") ||
			key === "Enter" ||
			key === "\r" ||
			key === "\n" ||
			key === " ";
		const isClear = matchesKey(key, "backspace") || key === "Backspace" || key === "\x7f" || key === "x";

		if (this.nodeField === "mode") {
			if (isLeft || isRight || isActivate) {
				const isShell = typeof node.metadata?.command === "string";
				this.setNodeShellMode(node, !isShell);
			}
			return true;
		}
		if (this.nodeField === "preset") {
			if (isClear) {
				node.preset = undefined;
			} else if (isLeft || isRight) {
				const names = [undefined, ...this.getPresets().map((p) => p.name)];
				const curIdx = node.preset
					? names.findIndex((n) => n?.toLowerCase() === node.preset?.toLowerCase())
					: 0;
				const safeIdx = curIdx >= 0 ? curIdx : 0;
				const delta = isLeft ? -1 : 1;
				node.preset = names[(safeIdx + delta + names.length) % names.length];
			} else if (isActivate) {
				this.openPresetPicker(
					{ scope: "workflow-node", nodeIndex: this.editingNodeIdx, returnTo: "edit-node" },
					node.preset,
				);
			}
			return true;
		}

		if (this.nodeField === "dependsOn") {
			if (isClear) {
				node.dependsOn = [];
				node.retryTargetNodeId = undefined;
			} else if (isActivate) {
				this.depPickerIdx = 0;
				this.viewMode = "pick-deps";
			}
			return true;
		}
		if (this.nodeField === "retryTarget") {
			if (isClear) {
				node.retryTargetNodeId = undefined;
			} else if (isLeft || isRight || isActivate) {
				const ancestors = collectAncestorNodeIds(this.draft, node.id);
				const choices: Array<string | undefined> = [undefined, ...ancestors];
				const curIdx = node.retryTargetNodeId ? choices.indexOf(node.retryTargetNodeId) : 0;
				const safeIdx = curIdx >= 0 ? curIdx : 0;
				const delta = isLeft ? -1 : 1;
				node.retryTargetNodeId = choices[(safeIdx + delta + choices.length) % choices.length];
			}
			return true;
		}
		if (this.nodeField === "loopRounds") {
			if (isLeft || isRight || isActivate) {
				const cur = node.maxLoopRounds ?? 2;
				const idx = LOOP_ROUND_CHOICES.indexOf(cur as (typeof LOOP_ROUND_CHOICES)[number]);
				const safeIdx = idx >= 0 ? idx : 1;
				const delta = isLeft ? -1 : 1;
				node.maxLoopRounds =
					LOOP_ROUND_CHOICES[(safeIdx + delta + LOOP_ROUND_CHOICES.length) % LOOP_ROUND_CHOICES.length]!;
			}
			return true;
		}
		if (this.nodeField === "retries") {
			if (key === "c" || matchesKey(key, "c") || key === " ") {
				node.continueOnError = !node.continueOnError;
			} else if (isLeft || isRight || isActivate) {
				const cur = node.maxRetries ?? 0;
				const idx = RETRY_CHOICES.indexOf(cur as (typeof RETRY_CHOICES)[number]);
				const safeIdx = idx >= 0 ? idx : 0;
				const delta = isLeft ? -1 : 1;
				node.maxRetries = RETRY_CHOICES[(safeIdx + delta + RETRY_CHOICES.length) % RETRY_CHOICES.length]!;
			}
			return true;
		}

		return true;
	}

	private handlePresetPickerKey(key: string): boolean {
		const rows = this.getFilteredPresetRows();
		if (matchesKey(key, "escape") || key === "Escape" || key === "escape") {
			const target = this.presetPickerTarget;
			this.presetPickerTarget = null;
			this.presetPickerQuery = "";
			this.viewMode = target?.scope === "workflow-node" ? target.returnTo : "tabs";
			return true;
		}
		if (matchesKey(key, "ctrl+n")) {
			this.triggerCreatePresetFromPicker();
			return true;
		}
		if (matchesKey(key, "down") || key === "ArrowDown") {
			this.presetPickerIdx = Math.min(rows.length - 1, this.presetPickerIdx + 1);
			return true;
		}
		if (matchesKey(key, "up") || key === "ArrowUp" || matchesKey(key, "ctrl+p")) {
			this.presetPickerIdx = Math.max(0, this.presetPickerIdx - 1);
			return true;
		}
		if (matchesKey(key, "return") || matchesKey(key, "enter") || key === "Enter" || key === "\r" || key === "\n") {
			this.applyPresetPickerSelection();
			return true;
		}
		if (matchesKey(key, "backspace") || key === "Backspace" || key === "\x7f" || key === "\x08") {
			if (this.presetPickerQuery.length > 0) {
				this.presetPickerQuery = this.presetPickerQuery.slice(0, -1);
				this.presetPickerIdx = 0;
			}
			return true;
		}
		if (matchesKey(key, "ctrl+u")) {
			this.presetPickerQuery = "";
			this.presetPickerIdx = 0;
			return true;
		}
		if (key === "P" && this.presetPickerQuery.length === 0) {
			this.callbacks.onOpenPresets?.();
			return true;
		}
		const printable = extractPrintableInput(key);
		if (printable) {
			this.presetPickerQuery += printable;
			this.presetPickerIdx = 0;
		}
		return true;
	}

	private handleDepPickerKey(key: string): boolean {
		if (!this.draft) {
			this.viewMode = "tabs";
			return true;
		}
		const node = this.draft.nodes[this.editingNodeIdx];
		if (!node) {
			this.viewMode = "edit-workflow";
			return true;
		}
		const candidates = this.draft.nodes.filter((n) => n.id !== node.id);
		if (
			matchesKey(key, "escape") ||
			key === "Escape" ||
			key === "escape" ||
			key === "q" ||
			matchesKey(key, "q") ||
			matchesKey(key, "return") ||
			matchesKey(key, "enter") ||
			key === "Enter" ||
			key === "\r" ||
			key === "\n"
		) {
			this.viewMode = "edit-node";
			return true;
		}
		if (matchesKey(key, "down") || key === "ArrowDown" || key === "j" || matchesKey(key, "j")) {
			if (candidates.length > 0) {
				this.depPickerIdx = Math.min(candidates.length - 1, this.depPickerIdx + 1);
			}
			return true;
		}
		if (matchesKey(key, "up") || key === "ArrowUp" || key === "k" || matchesKey(key, "k")) {
			this.depPickerIdx = Math.max(0, this.depPickerIdx - 1);
			return true;
		}
		if (key === " ") {
			const cand = candidates[this.depPickerIdx];
			if (cand) this.toggleNodeDep(node, cand.id);
			return true;
		}
		return true;
	}

	private toggleNodeDep(node: WorkflowNodeDef, depId: string): void {
		if (!this.draft) return;
		if (node.dependsOn.includes(depId)) {
			node.dependsOn = node.dependsOn.filter((d) => d !== depId);
		} else {
			node.dependsOn = [...node.dependsOn, depId];
		}
		if (node.retryTargetNodeId) {
			const validAncestors = collectAncestorNodeIds(this.draft, node.id);
			if (!validAncestors.includes(node.retryTargetNodeId)) {
				node.retryTargetNodeId = undefined;
			}
		}
	}

	handleKey(key: string): boolean {
		if (isKeyRelease(key)) return true;

		if (this.inputMode !== "none") {
			if (matchesKey(key, "escape") || key === "Escape" || key === "escape") {
				this.clearInlineInput();
				return true;
			}
			if (matchesKey(key, "return") || matchesKey(key, "enter") || key === "Enter" || key === "\r" || key === "\n") {
				this.submitInlineInput();
				return true;
			}
			if (matchesKey(key, "backspace") || key === "Backspace" || key === "\x7f" || key === "\x08") {
				if (this.inputBuffer.length > 0) this.inputBuffer = this.inputBuffer.slice(0, -1);
				return true;
			}
			if (matchesKey(key, "ctrl+u")) {
				this.inputBuffer = "";
				return true;
			}
			const printable = extractPrintableInput(key);
			if (printable) this.inputBuffer += printable;
			return true;
		}

		if (this.viewMode === "inspect-template") return this.handleInspectTemplateKey(key);
		if (this.viewMode === "edit-workflow") return this.handleEditWorkflowKey(key);
		if (this.viewMode === "edit-node") return this.handleEditNodeKey(key);
		if (this.viewMode === "pick-preset") return this.handlePresetPickerKey(key);
		if (this.viewMode === "pick-deps") return this.handleDepPickerKey(key);

		if (matchesKey(key, "escape") || key === "Escape" || key === "escape" || key === "q" || matchesKey(key, "q")) {
			if (this.inspectingNode) {
				this.inspectingNode = false;
				return true;
			}
			this.callbacks.onClose?.();
			return true;
		}

		if (matchesKey(key, "tab") || key === "Tab" || key === "\t") {
			const idx = TABS.indexOf(this.activeTab);
			this.setActiveTab(TABS[(idx + 1) % TABS.length]!);
			return true;
		}

		if (matchesKey(key, "left") || key === "ArrowLeft" || key === "h" || matchesKey(key, "h")) {
			const idx = TABS.indexOf(this.activeTab);
			this.setActiveTab(TABS[(idx - 1 + TABS.length) % TABS.length]!);
			return true;
		}

		if (matchesKey(key, "right") || key === "ArrowRight" || key === "l" || matchesKey(key, "l")) {
			const idx = TABS.indexOf(this.activeTab);
			this.setActiveTab(TABS[(idx + 1) % TABS.length]!);
			return true;
		}

		if (matchesKey(key, "down") || key === "ArrowDown" || key === "j" || matchesKey(key, "j")) {
			this.moveSelection(1);
			return true;
		}

		if (matchesKey(key, "up") || key === "ArrowUp" || key === "k" || matchesKey(key, "k")) {
			this.moveSelection(-1);
			return true;
		}

		if (key === "[" || matchesKey(key, "[")) {
			if (this.activeTab === "runs") this.switchRun(-1);
			return true;
		}

		if (key === "]" || matchesKey(key, "]")) {
			if (this.activeTab === "runs") this.switchRun(1);
			return true;
		}

		if (key === "P") {
			this.callbacks.onOpenPresets?.();
			return true;
		}

		if (matchesKey(key, "return") || matchesKey(key, "enter") || key === "Enter" || key === "\r" || key === "\n") {
			if (this.activeTab === "templates") {
				this.openEditWorkflow(undefined, false);
				return true;
			}
			if (this.activeTab === "runs") {
				const run = this.getSelectedRun();
				if (run && run.nodeOrder.length > 0) this.inspectingNode = !this.inspectingNode;
				return true;
			}
			if (this.activeTab === "loops") {
				const loop = this.getSelectedLoop();
				if (loop) {
					this.inspectingNode = !this.inspectingNode;
				} else {
					this.inputMode = "new-loop";
					this.inputBuffer = "";
				}
				return true;
			}
			return true;
		}

		if (this.activeTab === "templates") {
			if (key === "i" || matchesKey(key, "i") || key === " ") {
				this.openTemplateInspector();
				return true;
			}
			if (key === "n" || matchesKey(key, "n")) {
				this.openNewWorkflowEditor();
				return true;
			}
			if (key === "e" || matchesKey(key, "e")) {
				this.openEditWorkflow(undefined, false);
				return true;
			}
			if (key === "d" || matchesKey(key, "d")) {
				this.openEditWorkflow(undefined, true);
				return true;
			}
			if (key === "D") {
				const tpl = this.getSelectedTemplate();
				if (tpl) this.callbacks.onDeleteTemplate?.(tpl);
				return true;
			}
			if (key === "r" || matchesKey(key, "r")) {
				const tpl = this.getSelectedTemplate();
				if (tpl) this.callbacks.onStartTemplate?.(tpl);
				return true;
			}
			if (key === "g" || matchesKey(key, "g")) {
				if (this.getSelectedTemplate()) {
					this.inputMode = "template-goal";
					this.inputBuffer = "";
				}
				return true;
			}
		}

		if (key === "n" || matchesKey(key, "n")) {
			if (this.activeTab === "loops") {
				this.inputMode = "new-loop";
				this.inputBuffer = "";
			}
			return true;
		}

		if (key === "p" || matchesKey(key, "p")) {
			if (this.activeTab === "runs") {
				const run = this.getSelectedRun();
				if (run && (run.status === "running" || run.status === "paused")) {
					this.callbacks.onPauseResumeRun?.(run);
				}
			} else if (this.activeTab === "loops") {
				this.openPresetPicker({ scope: "loop-default" }, this.loopDefaultPreset);
			}
			return true;
		}

		if (key === "x" || matchesKey(key, "x")) {
			if (this.activeTab === "runs") {
				const run = this.getSelectedRun();
				if (run && (run.status === "running" || run.status === "paused")) {
					this.callbacks.onCancelRun?.(run);
				}
			} else if (this.activeTab === "loops") {
				const loop = this.getSelectedLoop();
				if (loop && loop.status === "running") {
					this.callbacks.onCancelLoop?.(loop);
				}
			}
			return true;
		}

		if (key === "f" || matchesKey(key, "f")) {
			if (this.activeTab === "runs") {
				const run = this.getSelectedRun();
				const selId = run?.nodeOrder[this.selectedNodeIdx];
				const ns = selId ? run?.nodes[selId] : undefined;
				const paneId = typeof ns?.metadata?.herdrPaneId === "string" ? ns.metadata.herdrPaneId : undefined;
				if (paneId) {
					const wsId = typeof ns?.metadata?.herdrWorkspaceId === "string" ? ns.metadata.herdrWorkspaceId : undefined;
					const tabId = typeof ns?.metadata?.herdrTabId === "string" ? ns.metadata.herdrTabId : undefined;
					this.callbacks.onFocusNodePane?.(paneId, wsId, tabId);
				}
			}
			return true;
		}

		if (key === "v" || matchesKey(key, "v")) {
			if (this.activeTab === "runs") {
				this.graphViewEnabled = !this.graphViewEnabled;
			}
			return true;
		}

		if (key === "r" || matchesKey(key, "r")) {
			if (this.activeTab === "runs") {
				const run = this.getSelectedRun();
				if (run && (run.status === "failed" || run.status === "cancelled")) {
					this.callbacks.onRetryRun?.(run);
				}
			}
			return true;
		}

		return true;
	}

	handleClick(x: number, y: number): boolean {
		for (let i = this.hitRegions.length - 1; i >= 0; i--) {
			const r = this.hitRegions[i]!;
			if (x >= r.x && x < r.x + r.width && y >= r.y && y < r.y + r.height) {
				r.onClick();
				return true;
			}
		}
		return false;
	}

	private moveSelection(delta: number): void {
		if (this.activeTab === "runs") {
			const run = this.getSelectedRun();
			if (run && run.nodeOrder.length > 0) {
				this.selectedNodeIdx = Math.max(0, Math.min(run.nodeOrder.length - 1, this.selectedNodeIdx + delta));
			}
		} else if (this.activeTab === "templates") {
			if (this.templates.length > 0) {
				this.selectedTemplateIdx = Math.max(0, Math.min(this.templates.length - 1, this.selectedTemplateIdx + delta));
			}
		} else if (this.activeTab === "loops") {
			if (this.loops.length > 0) {
				this.selectedLoopIdx = Math.max(0, Math.min(this.loops.length - 1, this.selectedLoopIdx + delta));
			}
		}
	}

	private pushHit(x: number, y: number, width: number, onClick: () => void, height = 1): void {
		if (width <= 0 || height <= 0) return;
		this.hitRegions.push({ x, y, width, height, onClick });
	}

	private buildTabBar(innerWidth: number, xOffset: number, yOffset: number): string {
		const parts: string[] = [];
		let cursorX = 1;
		for (let i = 0; i < TABS.length; i++) {
			const tab = TABS[i]!;
			const label = ` ${TAB_LABELS[tab]} `;
			const labelW = visibleWidth(label);
			const startX = cursorX;
			const endX = cursorX + labelW - 1;
			if (startX <= innerWidth) {
				const clippedW = Math.min(endX, innerWidth) - startX + 1;
				this.pushHit(xOffset + startX, yOffset + 1, clippedW, () => {
					this.setActiveTab(tab);
				});
			}
			parts.push(
				tab === this.activeTab
					? paint(label, PALETTE.accent, PALETTE.bold, PALETTE.underline)
					: paint(label, PALETTE.inkMuted),
			);
			cursorX = endX + 1;
			if (i < TABS.length - 1) {
				parts.push(paint("|", PALETTE.border));
				cursorX += 1;
			}
		}
		return padRight(truncateToWidth(parts.join(""), innerWidth, ""), innerWidth);
	}

	render(width: number, height: number, options?: WorkflowsModalRenderOptions): string[] {
		this.clampSelections();
		this.hitRegions = [];
		const xOffset = options?.xOffset ?? 0;
		const yOffset = options?.yOffset ?? 0;
		const safeW = Math.max(0, Math.floor(width));
		const safeH = Math.max(0, Math.floor(height));
		if (safeW === 0 || safeH === 0) return [];

		const innerW = Math.max(1, safeW - 2);
		const innerH = Math.max(0, safeH - 2);
		const bodyLines: string[] = [];
		const inputRows = this.inputMode !== "none" && innerH >= 5 ? 2 : 0;

		let title = "Workflows & Topologies";
		let rightLabel = `${this.runs.length} runs | ${this.loops.length} loops`;
		let footer = "";

		if (this.viewMode === "tabs") {
			if (innerH >= 1) bodyLines.push(this.buildTabBar(innerW, xOffset, yOffset));
			if (innerH >= 2) bodyLines.push(paint(getGlyphs().dashRule.repeat(innerW), PALETTE.border));
			const contentBudget = Math.max(0, innerH - 2 - inputRows);
			if (contentBudget > 0) {
				let tabContent: string[] = [];
				if (this.activeTab === "runs") {
					tabContent = this.renderRunsTab(innerW, contentBudget, xOffset, yOffset + 3);
				} else if (this.activeTab === "templates") {
					tabContent = this.renderTemplatesTab(innerW, contentBudget, xOffset, yOffset + 3);
				} else {
					tabContent = this.renderLoopsTab(innerW, contentBudget, xOffset, yOffset + 3);
				}
				for (let i = 0; i < contentBudget; i++) {
					bodyLines.push(padRight(truncateToWidth(cleanText(tabContent[i] ?? ""), innerW, ""), innerW));
				}
			}
			footer =
				this.activeTab === "templates"
					? "Enter edit · r run · g goal · i inspect · n new · d dup · D del · P presets · Esc close"
					: this.activeTab === "loops"
						? "n new loop · p preset · Enter inspect · x cancel · Tab tabs · Esc close"
						: "[/] run · j/k node · Enter inspect · f pane · v view · p pause · x cancel · r retry · Esc close";
		} else {
			const contentBudget = Math.max(0, innerH - inputRows);
			let subLines: string[] = [];
			if (this.viewMode === "inspect-template") {
				const tpl = this.getInspectedTemplate();
				title = `Workflow Inspector · ${cleanText(tpl?.name ?? "Unknown")}`;
				rightLabel = tpl ? `${tpl.nodes.length} nodes · ${this.getTemplateSource(tpl.id)}` : "";
				subLines = this.renderInspectTemplate(innerW, contentBudget, xOffset, yOffset + 1);
				footer = "h/j/k/l or click node · Enter/e edit · r run · g goal · d dup · P presets · Esc back";
			} else if (this.viewMode === "edit-workflow") {
				title = this.draftOriginalId ? "Workflow Node Editor (Edit)" : "Workflow Node Editor (New)";
				rightLabel = `${this.draft?.nodes.length ?? 0} nodes · ${this.getPresets().length} presets`;
				subLines = this.renderEditWorkflow(innerW, contentBudget, xOffset, yOffset + 1);
				footer =
					this.workflowField === "nodes"
						? "h/j/k/l move · a chain · b branch · m join · p preset · Enter edit · ^R run · ^S save"
						: "Type directly · Tab/↑↓ fields · ←→ pills · ^R run · ^S save · Esc cancel";
			} else if (this.viewMode === "edit-node") {
				const node = this.draft?.nodes[this.editingNodeIdx];
				title = `Edit Node · ${cleanText(node?.id || "node")}`;
				rightLabel = `node ${this.editingNodeIdx + 1}/${this.draft?.nodes.length ?? 0}`;
				subLines = this.renderEditNode(innerW, contentBudget, xOffset, yOffset + 1);
				footer = "Type directly · Tab/↑↓ fields · ←→ cycle · Enter pick · ^S save · Esc back";
			} else if (this.viewMode === "pick-preset") {
				title = "Select Preset Building Block";
				rightLabel = `${this.getPresets().length} presets`;
				subLines = this.renderPresetPicker(innerW, contentBudget, xOffset, yOffset + 1);
				footer = "Type to filter · ↑↓ select · Enter assign · P manage presets · Esc back";
			} else if (this.viewMode === "pick-deps") {
				const node = this.draft?.nodes[this.editingNodeIdx];
				title = `Upstream Dependencies · ${cleanText(node?.id || "node")}`;
				rightLabel = `${node?.dependsOn.length ?? 0} selected`;
				subLines = this.renderDepPicker(innerW, contentBudget, xOffset, yOffset + 1);
				footer = "↑↓ move · Space toggle · Enter/Esc done";
			}
			for (let i = 0; i < contentBudget; i++) {
				bodyLines.push(padRight(truncateToWidth(cleanText(subLines[i] ?? ""), innerW, ""), innerW));
			}
		}

		if (inputRows === 2) {
			bodyLines.push(paint(getGlyphs().dashRule.repeat(innerW), PALETTE.accent));
			const goalName =
				this.viewMode === "edit-workflow" || this.viewMode === "edit-node"
					? this.draft?.name || this.draft?.id || "Workflow"
					: (this.viewMode === "inspect-template" ? this.getInspectedTemplate() : this.getSelectedTemplate())?.name ?? "Workflow";
			const label =
				this.inputMode === "template-goal"
					? `Goal (${cleanText(goalName)}): `
					: `New Loop${this.loopDefaultPreset ? ` [@${this.loopDefaultPreset}]` : ""} ([@preset] goal | verify cmd): `;
			const promptLine = ` ${paint(label, PALETTE.accent, PALETTE.bold)}${renderInputText(this.inputBuffer, "", true, true, PALETTE.ink, true)}`;
			bodyLines.push(padRight(truncateToWidth(promptLine, innerW, ""), innerW));
			footer = "Enter launch · Ctrl+U clear · Esc cancel";
		}

		const footerBudget = Math.max(0, safeW - 6);
		const rendered = renderBoxPane({
			title,
			rightLabel,
			bottomLeft: footerBudget > 0 ? truncateToWidth(footer, footerBudget, "") : "",
			width: safeW,
			height: safeH,
			focused: true,
			lines: bodyLines,
		});

		return rendered
			.slice(0, safeH)
			.map((line) => truncateToWidth(cleanText(line), safeW, ""));
	}

	private renderInspectTemplate(
		width: number,
		height: number,
		xOffset: number,
		contentStartY: number,
	): string[] {
		const lines: string[] = [];
		const tpl = this.getInspectedTemplate();
		if (!tpl) {
			lines.push(paint(" No workflow selected.", PALETTE.inkMuted));
			return lines;
		}
		const dag = validateWorkflowDag(tpl);

		const editBtn = "Edit (Enter)";
		const dupBtn = "Duplicate (d)";
		const runBtn = "Run (r)";
		const sep = paint(" · ", PALETTE.border);
		let cursorX = xOffset + 2;
		const leftToolbar = ` ${paint(editBtn, PALETTE.info, PALETTE.bold)}${sep}${paint(dupBtn, PALETTE.ink)}${sep}${paint(runBtn, PALETTE.success, PALETTE.bold)}`;
		this.pushHit(cursorX, contentStartY, editBtn.length, () => this.openEditWorkflow(tpl, false));
		cursorX += editBtn.length + 3;
		this.pushHit(cursorX, contentStartY, dupBtn.length, () => this.openEditWorkflow(tpl, true));
		cursorX += dupBtn.length + 3;
		this.pushHit(cursorX, contentStartY, runBtn.length, () => {
			this.viewMode = "tabs";
			this.callbacks.onStartTemplate?.(tpl);
		});
		const dagBadge = dag.valid
			? paint("✓ Valid DAG ", PALETTE.success, PALETTE.bold)
			: paint(`✗ ${cleanText(dag.errors[0] ?? "Invalid")} `, PALETTE.danger, PALETTE.bold);
		lines.push(fillRow(leftToolbar, dagBadge, width));
		if (lines.length < height) lines.push(paint("─".repeat(width), PALETTE.border));

		if (lines.length < height) {
			const metaLine = ` ${paint(cleanText(tpl.name), PALETTE.bold)} ${paint(`(${cleanText(tpl.id)})`, PALETTE.inkMuted)}  ${paint(`[${cleanText(tpl.topology)}]`, PALETTE.accent)}  conc:${tpl.maxConcurrency ?? 4}`;
			lines.push(truncateToWidth(metaLine, width, ""));
		}
		if (tpl.description && lines.length < height) {
			lines.push(paint(truncateToWidth(` ${cleanText(tpl.description)}`, width, ""), PALETTE.inkMuted));
		}

		const orderedNodes = dag.valid
			? dag.topologicalOrder
					.map((id) => tpl.nodes.find((n) => n.id === id))
					.filter((n): n is WorkflowNodeDef => Boolean(n))
			: tpl.nodes;
		const safeIdx = Math.max(0, Math.min(this.inspectNodeIdx, Math.max(0, orderedNodes.length - 1)));
		this.inspectNodeIdx = safeIdx;
		const sel = orderedNodes[safeIdx];

		const remaining = Math.max(0, height - lines.length);
		if (remaining === 0) return lines;
		const detailReserve = remaining >= 10 ? 5 : remaining >= 6 ? 3 : 0;
		const graphBudget = Math.max(1, remaining - detailReserve);
		const graphStartY = contentStartY + lines.length;
		const graph = renderWorkflowGraph(orderedNodes, {
			width,
			height: graphBudget,
			selectedNodeId: sel?.id,
			focused: true,
			xOffset: xOffset + 1,
			yOffset: graphStartY,
		});
		for (const hb of graph.hitBoxes) {
			const targetIdx = orderedNodes.findIndex((n) => n.id === hb.nodeId);
			if (targetIdx >= 0) {
				this.pushHit(hb.x, hb.y, hb.width, () => {
					this.inspectNodeIdx = targetIdx;
				}, hb.height);
			}
		}
		for (const gl of graph.lines) {
			if (lines.length < height - detailReserve) lines.push(gl);
		}
		while (lines.length < height - detailReserve) lines.push("");

		if (sel && lines.length < height) {
			lines.push(paint("─".repeat(width), PALETTE.border));
			const cmd = typeof sel.metadata?.command === "string" ? sel.metadata.command : undefined;
			if (lines.length < height) {
				const loopInfo = sel.retryTargetNodeId ? `  ↺ ${cleanText(sel.retryTargetNodeId)}(${sel.maxLoopRounds ?? 2}x)` : "";
				lines.push(
					paint(
						truncateToWidth(
							` Node [${cleanText(sel.id)}] ${cleanText(sel.name)}  deps:${sel.dependsOn.join(", ") || "none"}${loopInfo}`,
							width,
							"",
						),
						PALETTE.accent,
						PALETTE.bold,
					),
				);
			}
			if (sel.preset && lines.length < height) {
				const resolved = this.findPreset(sel.preset);
				if (resolved) {
					lines.push(
						paint(
							truncateToWidth(` Preset @${cleanText(resolved.name)}: ${cleanText(formatPresetShortSummary(resolved))}`, width, ""),
							PALETTE.success,
						),
					);
					if (resolved.skills.length > 0 && lines.length < height) {
						lines.push(paint(truncateToWidth(`   Skills: ${resolved.skills.join(", ")}`, width, ""), PALETTE.inkMuted));
					}
					if (resolved.tools.length > 0 && lines.length < height) {
						lines.push(paint(truncateToWidth(`   Tools: ${resolved.tools.join(", ")}`, width, ""), PALETTE.inkMuted));
					}
				} else {
					lines.push(
						paint(
							truncateToWidth(` Preset @${cleanText(sel.preset)}: not found (press P to create in /presets)`, width, ""),
							PALETTE.accent,
						),
					);
				}
			}
			if (cmd && lines.length < height) {
				lines.push(paint(truncateToWidth(` Shell gate: $ ${cleanText(cmd)}`, width, ""), PALETTE.accent));
			}
			const promptText = sel.prompt
				? ` Prompt: ${cleanText(sel.prompt)}`
				: " Prompt: (inherits workflow goal + upstream node outputs)";
			for (const w of wrapPlain(promptText, width).slice(0, Math.max(0, height - lines.length))) {
				lines.push(paint(w, PALETTE.ink));
			}
		}
		return lines;
	}

	private renderEditWorkflow(
		width: number,
		height: number,
		xOffset: number,
		contentStartY: number,
	): string[] {
		const lines: string[] = [];
		if (!this.draft) return lines;

		const addFieldRow = (
			field: WorkflowFormField,
			label: string,
			valueRendered: string,
			hint: string,
			onClick?: () => void,
		) => {
			if (lines.length >= height - 2) return;
			const isFocused = this.workflowField === field;
			const rowY = contentStartY + lines.length;
			const prefix = isFocused
				? ` ${paint(label.padEnd(11), PALETTE.accent, PALETTE.bold)}  `
				: ` ${paint(label.padEnd(11), PALETTE.inkMuted)}  `;
			const hintStr = hint && width >= 54 ? `${paint(hint, PALETTE.inkMuted)} ` : "";
			lines.push(fillRow(`${prefix}${valueRendered}`, hintStr, width));
			if (onClick) this.pushHit(xOffset + 1, rowY, width, onClick);
		};

		addFieldRow(
			"name",
			"Name",
			renderInputText(this.draft.name, "e.g. Ship Feature, Parallel Audit", this.workflowField === "name", true, PALETTE.ink, true),
			"type directly",
			() => {
				this.workflowField = "name";
			},
		);

		addFieldRow(
			"id",
			"ID",
			renderInputText(this.draft.id, "slug-id", this.workflowField === "id", true, PALETTE.info, true),
			"a-z 0-9 - _",
			() => {
				this.workflowField = "id";
			},
		);

		if (lines.length < height - 2) {
			const rowY = contentStartY + lines.length;
			const isFocused = this.workflowField === "topology";
			const prefix = isFocused
				? ` ${paint("Topology".padEnd(11), PALETTE.accent, PALETTE.bold)}  `
				: ` ${paint("Topology".padEnd(11), PALETTE.inkMuted)}  `;
			let pillX = xOffset + 1 + visibleWidth(prefix);
			const pillParts: string[] = [];
			for (const choice of EDITOR_TOPOLOGY_CHOICES) {
				const active = this.draft.topology === choice.kind;
				const raw = ` ${choice.short} `;
				if (pillX + raw.length <= xOffset + width - 1) {
					this.pushHit(pillX, rowY, raw.length, () => {
						this.workflowField = "topology";
						if (this.draft) this.draft.topology = choice.kind;
					});
				}
				pillParts.push(
					active
						? `${PALETTE.inverse}${PALETTE.bold}${raw}${PALETTE.reset}`
						: paint(raw, PALETTE.inkMuted),
				);
				pillX += raw.length + 1;
			}
			const hint = width >= 72 ? paint("←→ · L load blueprint ", PALETTE.inkMuted) : "";
			lines.push(fillRow(`${prefix}${pillParts.join(" ")}`, hint, width));
		}

		if (lines.length < height - 2) {
			const rowY = contentStartY + lines.length;
			const isFocused = this.workflowField === "concurrency";
			const prefix = isFocused
				? ` ${paint("Parallel".padEnd(11), PALETTE.accent, PALETTE.bold)}  `
				: ` ${paint("Parallel".padEnd(11), PALETTE.inkMuted)}  `;
			let pillX = xOffset + 1 + visibleWidth(prefix);
			const pillParts: string[] = [];
			const cur = this.draft.maxConcurrency ?? 4;
			for (const num of CONCURRENCY_CHOICES) {
				const active = cur === num;
				const raw = ` ${num} `;
				this.pushHit(pillX, rowY, raw.length, () => {
					this.workflowField = "concurrency";
					if (this.draft) this.draft.maxConcurrency = num;
				});
				pillParts.push(
					active
						? `${PALETTE.inverse}${PALETTE.bold}${raw}${PALETTE.reset}`
						: paint(raw, PALETTE.inkMuted),
				);
				pillX += raw.length + 1;
			}
			const hint = width >= 54 ? paint("max concurrent nodes ", PALETTE.inkMuted) : "";
			lines.push(fillRow(`${prefix}${pillParts.join(" ")}`, hint, width));
		}

		addFieldRow(
			"description",
			"Summary",
			renderInputText(this.draft.description ?? "", "short description of what this workflow does", this.workflowField === "description", true, PALETTE.ink, true),
			"optional",
			() => {
				this.workflowField = "description";
			},
		);

		const footerReserve = 2;
		if (lines.length < height - footerReserve) {
			lines.push(paint("─".repeat(width), PALETTE.border));
		}
		if (lines.length < height - footerReserve) {
			const rowY = contentStartY + lines.length;
			const nodesFocused = this.workflowField === "nodes";
			const hdrLabel = paint(`Graph (${this.draft.nodes.length})`, nodesFocused ? PALETTE.accent : PALETTE.ink, PALETTE.bold);
			const chainBtn = "+ Chain (a)";
			const branchBtn = "+ Branch (b)";
			const joinBtn = "+ Join (m)";
			const presetBtn = "@Preset (p)";
			const sep = paint(" · ", PALETTE.border);
			const left = ` ${hdrLabel}  ${paint(chainBtn, PALETTE.success, PALETTE.bold)}${sep}${paint(branchBtn, PALETTE.info, PALETTE.bold)}${sep}${paint(joinBtn, PALETTE.accent)}${sep}${paint(presetBtn, PALETTE.magenta)}`;

			let bx = xOffset + 2 + visibleWidth(`Graph (${this.draft.nodes.length})  `);
			this.pushHit(bx, rowY, chainBtn.length, () => this.addChainedNode(true));
			bx += chainBtn.length + 3;
			this.pushHit(bx, rowY, branchBtn.length, () => this.addParallelBranchNode(false));
			bx += branchBtn.length + 3;
			this.pushHit(bx, rowY, joinBtn.length, () => this.addFanInMergeNode(false));
			bx += joinBtn.length + 3;
			this.pushHit(bx, rowY, presetBtn.length, () => {
				const node = this.draft?.nodes[this.draftNodeCursor];
				if (node) {
					this.openPresetPicker(
						{ scope: "workflow-node", nodeIndex: this.draftNodeCursor, returnTo: "edit-workflow" },
						node.preset,
					);
				}
			});

			lines.push(fillRow(left, paint("Enter edit · x del ", PALETTE.inkMuted), width));
		}

		const selStripReserve = height - footerReserve - lines.length >= 5 ? 1 : 0;
		const nodeBudget = Math.max(0, height - footerReserve - selStripReserve - lines.length);
		const selectedNode = this.draft.nodes[this.draftNodeCursor];

		if (this.graphViewEnabled && nodeBudget >= 3) {
			const graphStartY = contentStartY + lines.length;
			const graph = renderWorkflowGraph(this.draft.nodes, {
				width,
				height: nodeBudget,
				selectedNodeId: selectedNode?.id,
				focused: this.workflowField === "nodes",
				xOffset: xOffset + 1,
				yOffset: graphStartY,
			});
			for (const hb of graph.hitBoxes) {
				const idx = this.draft.nodes.findIndex((n) => n.id === hb.nodeId);
				if (idx >= 0) {
					this.pushHit(hb.x, hb.y, hb.width, () => {
						const already = this.workflowField === "nodes" && this.draftNodeCursor === idx;
						this.workflowField = "nodes";
						this.draftNodeCursor = idx;
						if (already) {
							this.editingNodeIdx = idx;
							this.nodeField = "name";
							this.viewMode = "edit-node";
						}
					}, hb.height);
				}
			}
			for (const gl of graph.lines) {
				if (lines.length < height - footerReserve - selStripReserve) lines.push(gl);
			}
		} else {
			const startNode = Math.max(0, Math.min(this.draftNodeCursor, Math.max(0, this.draft.nodes.length - nodeBudget)));
			for (let i = startNode; i < this.draft.nodes.length && lines.length < height - footerReserve - selStripReserve; i++) {
				const n = this.draft.nodes[i]!;
				const rowY = contentStartY + lines.length;
				const isSel = this.workflowField === "nodes" && i === this.draftNodeCursor;
				this.pushHit(xOffset + 1, rowY, width, () => {
					const already = this.workflowField === "nodes" && this.draftNodeCursor === i;
					this.workflowField = "nodes";
					this.draftNodeCursor = i;
					if (already) {
						this.editingNodeIdx = i;
						this.nodeField = "name";
						this.viewMode = "edit-node";
					}
				});
				const cmd = typeof n.metadata?.command === "string" ? n.metadata.command : undefined;
				const badge = cmd
					? paint(`$ ${cleanText(cmd)}`, PALETTE.accent)
					: n.preset
						? paint(`@${cleanText(n.preset)}`, PALETTE.magenta, PALETTE.bold)
						: paint("(session default)", PALETTE.inkMuted);
				const deps = n.dependsOn.length > 0 ? paint(` ← ${n.dependsOn.map(cleanText).join(",")}`, PALETTE.inkMuted) : "";
				const retry = n.retryTargetNodeId ? paint(` ↺${cleanText(n.retryTargetNodeId)}`, PALETTE.accent) : "";
				const marker = isSel ? paint("▸", PALETTE.accent, PALETTE.bold) : " ";
				const left = ` ${marker} ${i + 1}. ${paint(cleanText(n.id), PALETTE.info, PALETTE.bold)} · ${cleanText(n.name)}  ${badge}${deps}${retry}`;
				const line = padRight(truncateToWidth(left, width, ""), width);
				lines.push(isSel ? paintSelectedRow(line) : line);
			}
		}

		while (lines.length < height - footerReserve - selStripReserve) {
			lines.push("");
		}
		if (selStripReserve === 1 && selectedNode && lines.length < height - footerReserve) {
			const cmd = typeof selectedNode.metadata?.command === "string" ? selectedNode.metadata.command : undefined;
			const resolved = this.findPreset(selectedNode.preset);
			const blockInfo = cmd
				? paint(`Shell: $ ${cleanText(cmd)}`, PALETTE.accent)
				: selectedNode.preset
					? `${paint(`@${cleanText(selectedNode.preset)}`, PALETTE.magenta, PALETTE.bold)}${resolved ? paint(` (${formatPresetShortSummary(resolved)})`, PALETTE.inkMuted) : ""}`
					: paint("session default", PALETTE.inkMuted);
			const depsInfo = selectedNode.dependsOn.length > 0 ? ` · deps:${selectedNode.dependsOn.join(",")}` : " · entry";
			const retryInfo = selectedNode.retryTargetNodeId ? ` · ↺${selectedNode.retryTargetNodeId}(${selectedNode.maxLoopRounds ?? 2}x)` : "";
			const stripLeft = ` ${paint("Node:", PALETTE.inkMuted)} ${paint(cleanText(selectedNode.id), PALETTE.info, PALETTE.bold)} (${cleanText(selectedNode.name)}) · ${blockInfo}${paint(depsInfo + retryInfo, PALETTE.inkMuted)}`;
			lines.push(fillRow(stripLeft, paint("v graph/list ", PALETTE.inkMuted), width));
		}

		if (lines.length < height) lines.push(paint("─".repeat(width), PALETTE.border));
		if (lines.length < height) {
			const rowY = contentStartY + lines.length;
			const dag = validateWorkflowDag(this.draft);
			const statusLeft = this.editorNotice
				? ` ${paint(cleanText(this.editorNotice), PALETTE.danger, PALETTE.bold)}`
				: dag.valid
					? ` ${paint(`✓ Valid DAG (${this.draft.nodes.length} nodes)`, PALETTE.success)}`
					: ` ${paint(`✗ ${cleanText(dag.errors[0] ?? "Invalid DAG")}`, PALETTE.danger)}`;
			const runTxt = " Run (^R) ";
			const saveTxt = " Save (^S) ";
			const cancelTxt = " Cancel (Esc) ";
			const rightBar = `${PALETTE.inverse}${PALETTE.bold}${paint(runTxt, PALETTE.info)}${PALETTE.reset} ${PALETTE.inverse}${PALETTE.bold}${paint(saveTxt, PALETTE.success)}${PALETTE.reset} ${paint(cancelTxt, PALETTE.inkMuted)} `;
			const cancelX = xOffset + 1 + Math.max(0, width - cancelTxt.length - 1);
			const saveX = cancelX - saveTxt.length - 1;
			const runX = saveX - runTxt.length - 1;
			this.pushHit(runX, rowY, runTxt.length, () => {
				this.startDraftGoalPrompt();
			});
			this.pushHit(saveX, rowY, saveTxt.length, () => {
				this.saveDraft();
			});
			this.pushHit(cancelX, rowY, cancelTxt.length, () => {
				this.draft = null;
				this.draftOriginalId = undefined;
				this.editorNotice = "";
				this.viewMode = "tabs";
			});
			lines.push(fillRow(statusLeft, rightBar, width));
		}

		return lines;
	}

	private renderEditNode(
		width: number,
		height: number,
		xOffset: number,
		contentStartY: number,
	): string[] {
		const lines: string[] = [];
		const node = this.draft?.nodes[this.editingNodeIdx];
		if (!this.draft || !node) return lines;

		const isShell = typeof node.metadata?.command === "string";
		const footerReserve = 2;

		const addField = (
			field: NodeFormField,
			label: string,
			valueRendered: string,
			hint: string,
			onClick?: () => void,
		) => {
			if (lines.length >= height - footerReserve) return;
			const isFocused = this.nodeField === field;
			const rowY = contentStartY + lines.length;
			const prefix = isFocused
				? ` ${paint(label.padEnd(11), PALETTE.accent, PALETTE.bold)}  `
				: ` ${paint(label.padEnd(11), PALETTE.inkMuted)}  `;
			const hintStr = hint && width >= 54 ? `${paint(hint, PALETTE.inkMuted)} ` : "";
			lines.push(fillRow(`${prefix}${valueRendered}`, hintStr, width));
			if (onClick) this.pushHit(xOffset + 1, rowY, width, onClick);
		};

		if (lines.length < height - footerReserve) {
			const rowY = contentStartY + lines.length;
			const isFocused = this.nodeField === "mode";
			const prefix = isFocused
				? ` ${paint("Mode".padEnd(11), PALETTE.accent, PALETTE.bold)}  `
				: ` ${paint("Mode".padEnd(11), PALETTE.inkMuted)}  `;
			const agentRaw = " Pi Agent ";
			const shellRaw = " Shell Gate ";
			const baseX = xOffset + 1 + visibleWidth(prefix);
			this.pushHit(baseX, rowY, agentRaw.length, () => {
				this.nodeField = "mode";
				this.setNodeShellMode(node, false);
			});
			this.pushHit(baseX + agentRaw.length + 1, rowY, shellRaw.length, () => {
				this.nodeField = "mode";
				this.setNodeShellMode(node, true);
			});
			const agentPill = !isShell
				? `${PALETTE.inverse}${PALETTE.bold}${agentRaw}${PALETTE.reset}`
				: paint(agentRaw, PALETTE.inkMuted);
			const shellPill = isShell
				? `${PALETTE.inverse}${PALETTE.bold}${shellRaw}${PALETTE.reset}`
				: paint(shellRaw, PALETTE.inkMuted);
			lines.push(fillRow(`${prefix}${agentPill} ${shellPill}`, paint("Space/←→ toggle ", PALETTE.inkMuted), width));
		}

		addField(
			"name",
			"Name",
			renderInputText(node.name, "e.g. Build Feature, Run Tests", this.nodeField === "name", true, PALETTE.ink, true),
			"type directly",
			() => {
				this.nodeField = "name";
			},
		);

		addField(
			"id",
			"Node ID",
			renderInputText(node.id, "e.g. build, verify", this.nodeField === "id", true, PALETTE.info, true),
			"a-z 0-9 - _",
			() => {
				this.nodeField = "id";
			},
		);

		if (!isShell) {
			const resolved = this.findPreset(node.preset);
			const presetVal = node.preset
				? resolved
					? `${paint(`@${resolved.name}`, PALETTE.magenta, PALETTE.bold)} ${paint(`(${formatPresetShortSummary(resolved)})`, PALETTE.inkMuted)}`
					: `${paint(`@${node.preset}`, PALETTE.accent, PALETTE.bold)} ${paint("(not found)", PALETTE.accent)}`
				: paint("(inherit session default)", PALETTE.inkMuted);
			addField("preset", "Preset", presetVal, "Enter pick · ←→ cycle", () => {
				this.nodeField = "preset";
				this.openPresetPicker(
					{ scope: "workflow-node", nodeIndex: this.editingNodeIdx, returnTo: "edit-node" },
					node.preset,
				);
			});



			const isPromptFocused = this.nodeField === "prompt";
			const rawPrompt = node.prompt ?? "";
			const boxW = Math.max(20, width - 2);
			const remainingBeforeFooter = height - footerReserve - lines.length;
			if (remainingBeforeFooter >= 7) {
				const boxH = Math.min(5, Math.max(3, remainingBeforeFooter - 4));
				const innerBoxW = Math.max(8, boxW - 2);
				const innerBoxH = Math.max(1, boxH - 2);
				const promptCursor = isPromptFocused ? `${CURSOR_MARKER}${PALETTE.inverse} ${PALETTE.reset}` : "";
				let content: string[];
				if (!rawPrompt) {
					content = [
						` ${renderInputText("", "Node instructions (optional — inherits workflow goal + upstream outputs)", isPromptFocused, true, PALETTE.ink, true)}`,
					];
				} else {
					const wrapped = wrapPlain(cleanText(rawPrompt), Math.max(4, innerBoxW - 2));
					const tail = wrapped.slice(-innerBoxH);
					content = tail.map((w, idx) =>
						idx === tail.length - 1 ? ` ${paint(w, PALETTE.ink)}${promptCursor}` : ` ${paint(w, PALETTE.ink)}`,
					);
				}
				const boxStartY = contentStartY + lines.length;
				const boxLines = renderBoxPane({
					title: "Node Instructions",
					rightLabel: isPromptFocused ? "typing" : "optional",
					width: boxW,
					height: boxH,
					focused: isPromptFocused,
					lines: content,
				});
				this.pushHit(xOffset + 2, boxStartY, boxW, () => {
					this.nodeField = "prompt";
				}, boxH);
				for (const bl of boxLines) {
					if (lines.length < height - footerReserve) lines.push(` ${bl}`);
				}
			} else {
				addField(
					"prompt",
					"Prompt",
					renderInputText(rawPrompt, "optional node instructions", isPromptFocused, true, PALETTE.ink, true),
					"type directly",
					() => {
						this.nodeField = "prompt";
					},
				);
			}
		} else {
			const cmd = typeof node.metadata?.command === "string" ? node.metadata.command : "";
			addField(
				"command",
				"Command",
				`${paint("$ ", PALETTE.accent, PALETTE.bold)}${renderInputText(cmd, "e.g. npm test", this.nodeField === "command", true, PALETTE.ink, true)}`,
				"bash -lc",
				() => {
					this.nodeField = "command";
				},
			);
		}

		const depVal =
			node.dependsOn.length > 0
				? node.dependsOn.map((d) => paint(` ${cleanText(d)} `, PALETTE.info, PALETTE.bold)).join(" ")
				: paint("(entry node — runs immediately)", PALETTE.inkMuted);
		addField("dependsOn", "Depends On", depVal, "Enter pick · Backspace clear", () => {
			this.nodeField = "dependsOn";
			this.depPickerIdx = 0;
			this.viewMode = "pick-deps";
		});

		if (lines.length < height - footerReserve) {
			const rowY = contentStartY + lines.length;
			const isFocused = this.nodeField === "retryTarget";
			const prefix = isFocused
				? ` ${paint("Loop Back".padEnd(11), PALETTE.accent, PALETTE.bold)}  `
				: ` ${paint("Loop Back".padEnd(11), PALETTE.inkMuted)}  `;
			const ancestors = collectAncestorNodeIds(this.draft, node.id);
			const choices: Array<string | undefined> = [undefined, ...ancestors];
			let px = xOffset + 1 + visibleWidth(prefix);
			const parts: string[] = [];
			for (const ch of choices) {
				const active = (node.retryTargetNodeId ?? undefined) === ch;
				const raw = ` ${ch ?? "none"} `;
				if (px + raw.length <= xOffset + width - 1) {
					this.pushHit(px, rowY, raw.length, () => {
						this.nodeField = "retryTarget";
						node.retryTargetNodeId = ch;
					});
				}
				parts.push(
					active
						? `${PALETTE.inverse}${PALETTE.bold}${raw}${PALETTE.reset}`
						: paint(raw, PALETTE.inkMuted),
				);
				px += raw.length + 1;
			}
			const hint =
				ancestors.length === 0
					? paint("add dependency first ", PALETTE.inkMuted)
					: node.retryTargetNodeId
						? paint("auto-checks VERDICT ", PALETTE.accent)
						: paint("loop on VERDICT ", PALETTE.inkMuted);
			lines.push(fillRow(`${prefix}${parts.join(" ")}`, hint, width));
		}

		if (node.retryTargetNodeId && lines.length < height - footerReserve) {
			const rowY = contentStartY + lines.length;
			const isFocused = this.nodeField === "loopRounds";
			const prefix = isFocused
				? ` ${paint("Max Loops".padEnd(11), PALETTE.accent, PALETTE.bold)}  `
				: ` ${paint("Max Loops".padEnd(11), PALETTE.inkMuted)}  `;
			let px = xOffset + 1 + visibleWidth(prefix);
			const parts: string[] = [];
			const cur = node.maxLoopRounds ?? 2;
			for (const r of LOOP_ROUND_CHOICES) {
				const active = cur === r;
				const raw = ` ${r}x `;
				this.pushHit(px, rowY, raw.length, () => {
					this.nodeField = "loopRounds";
					node.maxLoopRounds = r;
				});
				parts.push(
					active ? `${PALETTE.inverse}${PALETTE.bold}${raw}${PALETTE.reset}` : paint(raw, PALETTE.inkMuted),
				);
				px += raw.length + 1;
			}
			lines.push(fillRow(`${prefix}${parts.join(" ")}`, "", width));
		}

		if (lines.length < height - footerReserve) {
			const rowY = contentStartY + lines.length;
			const isFocused = this.nodeField === "retries";
			const prefix = isFocused
				? ` ${paint("Retries".padEnd(11), PALETTE.accent, PALETTE.bold)}  `
				: ` ${paint("Retries".padEnd(11), PALETTE.inkMuted)}  `;
			let px = xOffset + 1 + visibleWidth(prefix);
			const parts: string[] = [];
			const cur = node.maxRetries ?? 0;
			for (const r of RETRY_CHOICES) {
				const active = cur === r;
				const raw = ` ${r} `;
				this.pushHit(px, rowY, raw.length, () => {
					this.nodeField = "retries";
					node.maxRetries = r;
				});
				parts.push(
					active ? `${PALETTE.inverse}${PALETTE.bold}${raw}${PALETTE.reset}` : paint(raw, PALETTE.inkMuted),
				);
				px += raw.length + 1;
			}
			const contLabel = node.continueOnError ? " cont-on-err:ON " : " cont-on-err:off ";
			this.pushHit(px + 2, rowY, contLabel.length, () => {
				this.nodeField = "retries";
				node.continueOnError = !node.continueOnError;
			});
			const contPill = node.continueOnError
				? `${PALETTE.inverse}${PALETTE.bold}${contLabel}${PALETTE.reset}`
				: paint(contLabel, PALETTE.inkMuted);
			lines.push(fillRow(`${prefix}${parts.join(" ")}  ${contPill}`, paint("c toggle cont ", PALETTE.inkMuted), width));
		}

		while (lines.length < height - footerReserve) lines.push("");
		if (lines.length < height) lines.push(paint("─".repeat(width), PALETTE.border));
		if (lines.length < height) {
			const rowY = contentStartY + lines.length;
			const backTxt = " ← Back to Workflow (Esc) ";
			const saveTxt = " Save Workflow (^S) ";
			this.pushHit(xOffset + 2, rowY, backTxt.length, () => {
				this.viewMode = "edit-workflow";
			});
			this.pushHit(xOffset + 1 + Math.max(0, width - saveTxt.length - 1), rowY, saveTxt.length, () => {
				this.saveDraft();
			});
			lines.push(
				fillRow(
					` ${paint(backTxt, PALETTE.info, PALETTE.bold)}`,
					`${PALETTE.inverse}${PALETTE.bold}${paint(saveTxt, PALETTE.success)}${PALETTE.reset} `,
					width,
				),
			);
		}
		return lines;
	}

	private renderPresetPicker(
		width: number,
		height: number,
		xOffset: number,
		contentStartY: number,
	): string[] {
		const lines: string[] = [];
		const g = getGlyphs();
		const rows = this.getFilteredPresetRows();
		const clampedIdx = Math.max(0, Math.min(this.presetPickerIdx, Math.max(0, rows.length - 1)));
		this.presetPickerIdx = clampedIdx;

		const filterLeft = ` ${paint(g.promptChevron, PALETTE.accent, PALETTE.bold)} ${renderInputText(this.presetPickerQuery, "Search presets by name, model, tool, skill…", true, true)}`;
		const manageBtn = "Manage Presets (P)";
		const filterRight = `${paint(`${rows.length - 1} `, PALETTE.inkMuted)}${paint("· ", PALETTE.border)}${paint(manageBtn, PALETTE.accent, PALETTE.bold)} `;
		this.pushHit(
			xOffset + 1 + Math.max(0, width - manageBtn.length - 1),
			contentStartY,
			manageBtn.length,
			() => this.callbacks.onOpenPresets?.(),
		);
		lines.push(fillRow(filterLeft, filterRight, width));
		if (lines.length < height) lines.push(paint("─".repeat(width), PALETTE.border));

		const remaining = Math.max(0, height - lines.length);
		const listBudget = Math.max(1, Math.floor(remaining * 0.58));
		const startIdx = Math.max(0, Math.min(clampedIdx, Math.max(0, rows.length - listBudget)));

		for (let i = startIdx; i < rows.length && lines.length < 2 + listBudget; i++) {
			const rowY = contentStartY + lines.length;
			this.pushHit(xOffset + 1, rowY, width, () => {
				const already = this.presetPickerIdx === i;
				this.presetPickerIdx = i;
				if (already) this.applyPresetPickerSelection();
			});
			const fitted = padRight(truncateToWidth(` ${rows[i]!.label}`, width, ""), width);
			lines.push(i === clampedIdx ? paintSelectedRow(fitted) : fitted);
		}

		if (lines.length < height) lines.push(paint("─".repeat(width), PALETTE.border));
		const sel = rows[clampedIdx]?.preset;
		if (sel) {
			const details = [
				` Model: ${sel.model || "(session default)"}  ·  Thinking: ${sel.thinking}`,
				` Tools: ${sel.tools.length > 0 ? sel.tools.join(", ") : "(all default)"}`,
				` Skills: ${sel.skills.length > 0 ? sel.skills.join(", ") : "(none)"}`,
				` MCP: ${sel.mcpServers.length > 0 ? sel.mcpServers.join(", ") : "(none)"}`,
				...(sel.systemPrompt ? [` System prompt: ${sel.systemPrompt.replace(/\s+/g, " ").trim()}`] : []),
			];
			for (const d of details) {
				if (lines.length >= height) break;
				lines.push(paint(truncateToWidth(cleanText(d), width, ""), PALETTE.inkMuted));
			}
		} else if (lines.length < height) {
			const hint =
				this.getPresets().length === 0
					? " No presets configured yet. Press P to open /presets and create reusable agent building blocks."
					: " Node will inherit your active session model, thinking level, tools, and skills.";
			for (const w of wrapPlain(hint, width).slice(0, Math.max(0, height - lines.length))) {
				lines.push(paint(w, PALETTE.inkMuted));
			}
		}
		return lines;
	}

	private renderDepPicker(
		width: number,
		height: number,
		xOffset: number,
		contentStartY: number,
	): string[] {
		const lines: string[] = [];
		const node = this.draft?.nodes[this.editingNodeIdx];
		if (!this.draft || !node) return lines;
		const candidates = this.draft.nodes.filter((n) => n.id !== node.id);
		if (candidates.length === 0) {
			lines.push(paint(" No other nodes in this workflow yet.", PALETTE.inkMuted));
			return lines;
		}
		for (let i = 0; i < candidates.length && lines.length < height; i++) {
			const cand = candidates[i]!;
			const rowY = contentStartY + lines.length;
			this.pushHit(xOffset + 1, rowY, width, () => {
				this.depPickerIdx = i;
				this.toggleNodeDep(node, cand.id);
			});
			const checked = node.dependsOn.includes(cand.id);
			const checkBox = checked ? paint("[✓]", PALETTE.success, PALETTE.bold) : paint("[ ]", PALETTE.inkMuted);
			const presetTag = cand.preset ? paint(` @${cleanText(cand.preset)}`, PALETTE.magenta) : "";
			const row = ` ${checkBox} ${paint(cleanText(cand.id), PALETTE.info, PALETTE.bold)} · ${cleanText(cand.name)}${presetTag}`;
			const fitted = padRight(truncateToWidth(row, width, ""), width);
			lines.push(i === this.depPickerIdx ? paintSelectedRow(fitted) : fitted);
		}
		return lines;
	}

	private renderRunsTab(width: number, height: number, xOffset: number, contentStartY: number): string[] {
		const lines: string[] = [];
		const run = this.getSelectedRun();
		if (!run) {
			lines.push(paint(" No workflow runs yet. Switch to Templates tab and press Enter to start.", PALETTE.inkMuted));
			return lines;
		}

		const safeRunName = cleanText(run.name);
		const safeTopology = cleanText(run.topology);
		const safeStatus = cleanText(run.status);
		const dur =
			run.startedAt !== undefined
				? formatDuration((run.finishedAt ?? Date.now()) - run.startedAt)
				: "-";
		const runCounter = this.runs.length > 1 ? `[${this.selectedRunIdx + 1}/${this.runs.length}] ` : "";
		const header = `${runCounter}${paint(safeRunName, PALETTE.bold)} [${safeTopology}]  status:${safeStatus}  rounds:${run.rounds}  cost:${formatCost(run.totalCostUsd)}  dur:${dur}`;
		lines.push(truncateToWidth(header, width, ""));

		if (this.runs.length > 1 && lines.length < height) {
			const chips: string[] = [];
			let cursorX = 1;
			const rowY = contentStartY + lines.length;
			for (let i = 0; i < this.runs.length; i++) {
				const r = this.runs[i]!;
				const chipLabel = ` ${i + 1}:${cleanText(r.name)} `;
				const chipW = visibleWidth(chipLabel);
				if (cursorX <= width) {
					const clippedW = Math.min(cursorX + chipW - 1, width) - cursorX + 1;
					this.pushHit(xOffset + cursorX, rowY, clippedW, () => {
						this.selectedRunIdx = i;
						this.selectedNodeIdx = 0;
						this.inspectingNode = false;
					});
				}
				chips.push(
					i === this.selectedRunIdx
						? paint(chipLabel, PALETTE.accent, PALETTE.bold, PALETTE.underline)
						: paint(chipLabel, PALETTE.inkMuted),
				);
				cursorX += chipW + 1;
			}
			lines.push(truncateToWidth(chips.join(" "), width, ""));
		}

		if (this.inspectingNode) {
			const selId = run.nodeOrder[this.selectedNodeIdx];
			const selNode = selId ? run.nodes[selId] : undefined;
			if (!selNode) {
				lines.push(paint(" No node selected.", PALETTE.inkMuted));
				return lines;
			}
			if (lines.length < height) lines.push(paint(getGlyphs().dashRule.repeat(width), PALETTE.border));
			if (lines.length < height) {
				const presetPart = selNode.preset ? ` @${cleanText(selNode.preset)}` : "";
				const nodeTitle = `Inspecting Node: ${cleanText(selNode.name)} [${cleanText(selNode.id)}]${presetPart} (${cleanText(selNode.status)})`;
				lines.push(paint(truncateToWidth(nodeTitle, width, ""), PALETTE.accent, PALETTE.bold));
			}
			if (lines.length < height) {
				const deps = selNode.dependsOn.length > 0 ? selNode.dependsOn.map(cleanText).join(", ") : "none";
				const verdict = selNode.verdict ? `  verdict:${cleanText(selNode.verdict)}` : "";
				const meta = `role:${cleanText(selNode.role ?? "-")}  deps:${deps}  retries:${selNode.retries}  dur:${formatDuration(selNode.durationMs)}  cost:${formatCost(selNode.costUsd)}${verdict}`;
				lines.push(paint(truncateToWidth(meta, width, ""), PALETTE.inkMuted));
			}
			if (lines.length < height) lines.push(paint(getGlyphs().dashRule.repeat(width), PALETTE.border));
			const bodyText = selNode.error
				? `Error: ${cleanText(selNode.error)}`
				: cleanText(selNode.output || "(no output yet)");
			const remaining = Math.max(0, height - lines.length);
			for (const w of wrapPlain(bodyText, width).slice(0, remaining)) {
				lines.push(paint(w, selNode.error ? PALETTE.danger : PALETTE.ink));
			}
			return lines;
		}

		const remainingH = Math.max(0, height - lines.length);
		if (remainingH === 0) return lines;

		const listBudget = Math.max(1, Math.floor(remainingH * 0.65));
		const previewBudget = Math.max(0, remainingH - listBudget);

		if (this.graphViewEnabled && listBudget >= 4 && width >= 28) {
			const graphStartY = contentStartY + lines.length;
			const selId = run.nodeOrder[this.selectedNodeIdx];
			const graph = renderRunGraph(run, {
				width,
				height: listBudget,
				selectedNodeId: selId,
				focused: true,
				xOffset: xOffset + 1,
				yOffset: graphStartY,
			});
			for (const hb of graph.hitBoxes) {
				const targetIdx = run.nodeOrder.indexOf(hb.nodeId);
				if (targetIdx >= 0) {
					this.pushHit(hb.x, hb.y, hb.width, () => {
						const already = this.selectedNodeIdx === targetIdx;
						this.selectedNodeIdx = targetIdx;
						if (already) this.inspectingNode = !this.inspectingNode;
					}, hb.height);
				}
			}
			for (const gl of graph.lines) lines.push(gl);
			while (lines.length < height - previewBudget) lines.push("");
		} else {
			const startIdx = Math.max(0, Math.min(this.selectedNodeIdx, Math.max(0, run.nodeOrder.length - listBudget)));
			const visibleNodes = run.nodeOrder.slice(startIdx, startIdx + listBudget);

			for (let i = 0; i < visibleNodes.length; i++) {
				const nodeId = visibleNodes[i]!;
				const ns = run.nodes[nodeId];
				if (!ns) continue;
				const rowY = contentStartY + lines.length;
				const targetIdx = startIdx + i;
				this.pushHit(xOffset + 1, rowY, width, () => {
					const already = this.selectedNodeIdx === targetIdx;
					this.selectedNodeIdx = targetIdx;
					if (already) this.inspectingNode = !this.inspectingNode;
				});
				const isSelected = targetIdx === this.selectedNodeIdx;
				const glyph = nodeStatusGlyph(ns.status);
				const presetPart = ns.preset ? ` [@${cleanText(ns.preset)}]` : "";
				const deps = ns.dependsOn.length > 0 ? ` <- ${ns.dependsOn.map(cleanText).join(",")}` : "";
				const meta = `${formatDuration(ns.durationMs)}  ${formatCost(ns.costUsd)}`;
				const rowText = `${glyph} ${cleanText(ns.name)}${presetPart} (${cleanText(ns.status)})${deps}  ${meta}`;
				const fitted = padRight(truncateToWidth(rowText, width, ""), width);
				lines.push(isSelected ? paintSelectedRow(fitted) : fitted);
			}
		}

		if (previewBudget > 0) {
			lines.push(paint(getGlyphs().dashRule.repeat(width), PALETTE.border));
			const selId = run.nodeOrder[this.selectedNodeIdx];
			const selNode = selId ? run.nodes[selId] : undefined;
			if (selNode) {
				const detail = selNode.error
					? `Error: ${cleanText(selNode.error)}`
					: cleanText(selNode.output || "(no output yet)");
				const wrapped = wrapPlain(`[${cleanText(selNode.id)}] ${detail}`, width);
				for (const w of wrapped.slice(0, Math.max(0, previewBudget - 1))) {
					lines.push(paint(w, selNode.error ? PALETTE.danger : PALETTE.ink));
				}
			}
		}

		return lines;
	}

	private renderTemplatesTab(width: number, height: number, xOffset: number, contentStartY: number): string[] {
		const lines: string[] = [];

		if (height >= 4) {
			const newBtn = "+ New (n)";
			const editBtn = "Edit (Enter)";
			const runBtn = "Run (r)";
			const inspectBtn = "Inspect (i)";
			const presetsBtn = "Presets (P)";
			const sep = paint(" · ", PALETTE.border);
			const left = ` ${paint(newBtn, PALETTE.success, PALETTE.bold)}${sep}${paint(editBtn, PALETTE.info, PALETTE.bold)}${sep}${paint(runBtn, PALETTE.accent, PALETTE.bold)}${sep}${paint(inspectBtn, PALETTE.ink)}${sep}${paint(presetsBtn, PALETTE.magenta)}`;
			let bx = xOffset + 2;
			this.pushHit(bx, contentStartY, newBtn.length, () => this.openNewWorkflowEditor());
			bx += newBtn.length + 3;
			this.pushHit(bx, contentStartY, editBtn.length, () => {
				this.openEditWorkflow(undefined, false);
			});
			bx += editBtn.length + 3;
			this.pushHit(bx, contentStartY, runBtn.length, () => {
				const tpl = this.getSelectedTemplate();
				if (tpl) this.callbacks.onStartTemplate?.(tpl);
			});
			bx += runBtn.length + 3;
			this.pushHit(bx, contentStartY, inspectBtn.length, () => {
				this.openTemplateInspector();
			});
			bx += inspectBtn.length + 3;
			this.pushHit(bx, contentStartY, presetsBtn.length, () => {
				this.callbacks.onOpenPresets?.();
			});
			const right = paint(`${this.templates.length} workflows `, PALETTE.inkMuted);
			lines.push(fillRow(left, right, width));
			lines.push(paint("─".repeat(width), PALETTE.border));
		}

		if (this.templates.length === 0) {
			lines.push(paint(" No workflow templates available. Press n to create one.", PALETTE.inkMuted));
			return lines;
		}

		const remaining = Math.max(1, height - lines.length);
		const previewReserve = remaining >= 10 ? Math.min(9, Math.floor(remaining * 0.5)) : remaining >= 5 ? 3 : 0;
		const listBudget = Math.max(1, remaining - previewReserve);
		const startIdx = Math.max(0, Math.min(this.selectedTemplateIdx, Math.max(0, this.templates.length - listBudget)));

		for (let i = startIdx; i < this.templates.length && lines.length < height - previewReserve; i++) {
			const tpl = this.templates[i]!;
			const isSelected = i === this.selectedTemplateIdx;
			const rowY = contentStartY + lines.length;
			this.pushHit(xOffset + 1, rowY, width, () => {
				const already = this.selectedTemplateIdx === i;
				this.selectedTemplateIdx = i;
				if (already) this.openEditWorkflow(tpl, false);
			});
			const src = this.getTemplateSource(tpl.id);
			const srcTag =
				src === "custom"
					? paint(" custom", PALETTE.success)
					: src === "override"
						? paint(" edited", PALETTE.accent)
						: "";
			const presetsUsed = Array.from(new Set(tpl.nodes.map((n) => n.preset).filter(Boolean)));
			const presetTag =
				presetsUsed.length > 0
					? paint(` · ${presetsUsed.map((p) => `@${cleanText(p!)}`).join(",")}`, PALETTE.magenta)
					: "";
			const left = ` ${cleanText(tpl.name)}${srcTag}  ${paint(`[${cleanText(tpl.topology)}]`, PALETTE.info)}${presetTag}`;
			const right = paint(`${tpl.nodes.length} nodes · ${tpl.maxConcurrency ?? 4}x `, PALETTE.inkMuted);
			const line = fillRow(left, right, width);
			lines.push(isSelected ? paintSelectedRow(line) : line);
		}

		const sel = this.getSelectedTemplate();
		if (sel && previewReserve > 0 && lines.length < height) {
			lines.push(paint("─".repeat(width), PALETTE.border));
			if (sel.description && lines.length < height) {
				lines.push(paint(truncateToWidth(` ${cleanText(sel.description)}`, width, ""), PALETTE.inkMuted));
			}
			const graphBudget = Math.max(0, height - lines.length);
			if (graphBudget > 0) {
				const previewGraph = renderWorkflowGraph(sel.nodes, {
					width,
					height: graphBudget,
					focused: false,
				});
				for (const gl of previewGraph.lines) {
					if (lines.length < height) lines.push(gl);
				}
			}
		}
		return lines;
	}

	private renderLoopsTab(width: number, height: number, xOffset: number, contentStartY: number): string[] {
		const lines: string[] = [];

		if (height >= 4) {
			const newBtn = "+ New Loop (n)";
			const presetBtn = this.loopDefaultPreset ? `Preset: @${cleanText(this.loopDefaultPreset)} (p)` : "Preset (p)";
			const sep = paint(" · ", PALETTE.border);
			const left = ` ${paint(newBtn, PALETTE.success, PALETTE.bold)}${sep}${paint(presetBtn, PALETTE.magenta)}`;
			let bx = xOffset + 2;
			this.pushHit(bx, contentStartY, newBtn.length, () => {
				this.inputMode = "new-loop";
				this.inputBuffer = "";
			});
			bx += newBtn.length + 3;
			this.pushHit(bx, contentStartY, presetBtn.length, () => {
				this.openPresetPicker({ scope: "loop-default" }, this.loopDefaultPreset);
			});
			lines.push(fillRow(left, paint(`${this.loops.length} loops `, PALETTE.inkMuted), width));
			lines.push(paint("─".repeat(width), PALETTE.border));
		}

		if (this.loops.length === 0) {
			lines.push(paint(" No iteration loops yet. Press n (or Enter) to launch a Ralph loop.", PALETTE.inkMuted));
			return lines;
		}
		if (this.inspectingNode) {
			const sel = this.getSelectedLoop();
			if (!sel) {
				lines.push(paint(" No loop selected.", PALETTE.inkMuted));
				return lines;
			}
			const presetPart = sel.config.preset ? ` @${cleanText(sel.config.preset)}` : "";
			const title = `Inspecting Loop: ${cleanText(sel.config.name)}${presetPart} [${cleanText(sel.status)}]`;
			lines.push(paint(truncateToWidth(title, width, ""), PALETTE.accent, PALETTE.bold));
			if (lines.length < height) {
				const meta = `iter:${sel.currentIteration}/${sel.config.maxIterations}  cost:${formatCost(sel.totalCostUsd)}  failures:${sel.consecutiveFailures}`;
				lines.push(paint(truncateToWidth(meta, width, ""), PALETTE.inkMuted));
			}
			if (lines.length < height) lines.push(paint("─".repeat(width), PALETTE.border));
			const detail = cleanText(sel.handoffDigest || sel.stopReason || `Goal: ${sel.config.goal}`);
			for (const w of wrapPlain(detail, width).slice(0, Math.max(0, height - lines.length))) {
				lines.push(paint(w, PALETTE.ink));
			}
			return lines;
		}

		const remaining = Math.max(1, height - lines.length);
		const listBudget = Math.max(1, Math.floor(remaining * 0.55));
		for (let i = 0; i < this.loops.length && lines.length < 2 + listBudget; i++) {
			const loop = this.loops[i]!;
			const isSelected = i === this.selectedLoopIdx;
			const rowY = contentStartY + lines.length;
			this.pushHit(xOffset + 1, rowY, width, () => {
				const already = this.selectedLoopIdx === i;
				this.selectedLoopIdx = i;
				if (already) this.inspectingNode = !this.inspectingNode;
			});
			const budgetStr =
				loop.config.budgetCapUsd !== undefined
					? `${formatCost(loop.totalCostUsd)}/${formatCost(loop.config.budgetCapUsd)}`
					: formatCost(loop.totalCostUsd);
			const presetPart = loop.config.preset ? ` [@${cleanText(loop.config.preset)}]` : "";
			const row = ` ${cleanText(loop.config.name)}${presetPart} [${cleanText(loop.status)}] iter ${loop.currentIteration}/${loop.config.maxIterations} budget ${budgetStr}`;
			const fitted = padRight(truncateToWidth(row, width, ""), width);
			lines.push(isSelected ? paintSelectedRow(fitted) : fitted);
		}
		const sel = this.getSelectedLoop();
		if (sel && lines.length + 2 <= height) {
			lines.push(paint("─".repeat(width), PALETTE.border));
			const preview = cleanText(sel.handoffDigest || sel.stopReason || `Goal: ${sel.config.goal}`);
			for (const w of wrapPlain(preview, width).slice(0, height - lines.length)) {
				lines.push(paint(w, PALETTE.ink));
			}
		}
		return lines;
	}
}
