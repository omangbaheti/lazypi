import { isKeyRelease, matchesKey, truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import {
	PALETTE,
	padRight,
	paint,
	paintSelectedRow,
	renderBoxPane,
	sanitizeTerminalLine,
	stripForcedBg,
	wrapPlain,
} from "./ansi.ts";
import { extractPrintableInput } from "./prompt-input.ts";
import { getGlyphs } from "./terminal.ts";
import {
	createTopologyTemplate,
	type IterationLoopState,
	type TopologyKind,
	type WorkflowDefinition,
	type WorkflowNodeStatus,
	type WorkflowRunState,
} from "./workflows.ts";

export type WorkflowsTab = "runs" | "templates" | "loops";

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

export interface WorkflowsStartLoopInput {
	goal: string;
	verifyCommand?: string;
	maxIterations?: number;
}

export interface WorkflowsModalCallbacks {
	onStartTemplate?: (template: WorkflowDefinition, goal?: string) => void;
	onStartLoop?: (input: WorkflowsStartLoopInput) => void;
	onPauseResumeRun?: (run: WorkflowRunState) => void;
	onCancelRun?: (run: WorkflowRunState) => void;
	onRetryRun?: (run: WorkflowRunState) => void;
	onCancelLoop?: (loop: IterationLoopState) => void;
	onClose?: () => void;
}

export interface WorkflowsModalOptions {
	runs?: WorkflowRunState[];
	templates?: WorkflowDefinition[];
	loops?: IterationLoopState[];
	initialTab?: WorkflowsTab;
	callbacks?: WorkflowsModalCallbacks;
}

export interface WorkflowsModalRenderOptions {
	xOffset?: number;
	yOffset?: number;
}

interface TabHitBox {
	tab: WorkflowsTab;
	xStart: number;
	xEnd: number;
	y: number;
}

interface RunHitBox {
	runIndex: number;
	xStart: number;
	xEnd: number;
	y: number;
}

interface RowHitBox {
	kind: "template" | "node" | "loop";
	index: number;
	xStart: number;
	xEnd: number;
	y: number;
}

export type WorkflowsInputMode = "none" | "template-goal" | "new-loop";

function cleanText(text: string): string {
	return stripForcedBg(sanitizeTerminalLine(text));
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
	private runs: WorkflowRunState[];
	private templates: WorkflowDefinition[];
	private loops: IterationLoopState[];
	private readonly callbacks: WorkflowsModalCallbacks;
	private selectedRunIdx = 0;
	private selectedNodeIdx = 0;
	private selectedTemplateIdx = 0;
	private selectedLoopIdx = 0;
	private inspectingNode = false;
	private inputMode: WorkflowsInputMode = "none";
	private inputBuffer = "";
	private tabHitBoxes: TabHitBox[] = [];
	private runHitBoxes: RunHitBox[] = [];
	private rowHitBoxes: RowHitBox[] = [];

	constructor(options: WorkflowsModalOptions = {}) {
		this.activeTab = options.initialTab ?? "runs";
		this.runs = options.runs ? [...options.runs] : [];
		this.templates =
			options.templates && options.templates.length > 0
				? [...options.templates]
				: BUILTIN_TOPOLOGY_KINDS.map((k) => createTopologyTemplate(k));
		this.loops = options.loops ? [...options.loops] : [];
		this.callbacks = options.callbacks ?? {};
	}

	getActiveTab(): WorkflowsTab {
		return this.activeTab;
	}

	setActiveTab(tab: WorkflowsTab): void {
		this.activeTab = tab;
		this.inspectingNode = false;
		this.inputMode = "none";
		this.inputBuffer = "";
	}

	getRunsCount(): number {
		return this.runs.length;
	}

	getInputMode(): WorkflowsInputMode {
		return this.inputMode;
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
	}

	private switchRun(delta: number): void {
		if (this.runs.length <= 1) return;
		this.selectedRunIdx = (this.selectedRunIdx + delta + this.runs.length) % this.runs.length;
		this.selectedNodeIdx = 0;
		this.inspectingNode = false;
	}

	private submitInlineInput(): void {
		const raw = this.inputBuffer.trim();
		const mode = this.inputMode;
		this.inputMode = "none";
		this.inputBuffer = "";
		if (mode === "template-goal") {
			const tpl = this.getSelectedTemplate();
			if (tpl) {
				this.callbacks.onStartTemplate?.(tpl, raw || undefined);
			}
			return;
		}
		if (mode === "new-loop") {
			if (!raw) return;
			const pipeIdx = raw.indexOf("|");
			const goal = (pipeIdx >= 0 ? raw.slice(0, pipeIdx) : raw).trim();
			const verifyCommand = pipeIdx >= 0 ? raw.slice(pipeIdx + 1).trim() || undefined : undefined;
			if (!goal) return;
			this.callbacks.onStartLoop?.({
				goal,
				verifyCommand,
				maxIterations: 5,
			});
		}
	}

	handleKey(key: string): boolean {
		if (isKeyRelease(key)) {
			return true;
		}

		if (this.inputMode !== "none") {
			if (matchesKey(key, "escape") || key === "Escape" || key === "escape") {
				this.inputMode = "none";
				this.inputBuffer = "";
				return true;
			}
			if (matchesKey(key, "return") || matchesKey(key, "enter") || key === "Enter" || key === "\r" || key === "\n") {
				this.submitInlineInput();
				return true;
			}
			if (matchesKey(key, "backspace") || key === "Backspace" || key === "\x7f" || key === "\x08") {
				if (this.inputBuffer.length > 0) {
					this.inputBuffer = this.inputBuffer.slice(0, -1);
				}
				return true;
			}
			if (matchesKey(key, "ctrl+u")) {
				this.inputBuffer = "";
				return true;
			}
			const printable = extractPrintableInput(key);
			if (printable) {
				this.inputBuffer += printable;
			}
			return true;
		}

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
			this.setActiveTab(TABS[(idx + 1) % TABS.length]);
			return true;
		}

		if (matchesKey(key, "left") || key === "ArrowLeft" || key === "h" || matchesKey(key, "h")) {
			const idx = TABS.indexOf(this.activeTab);
			this.setActiveTab(TABS[(idx - 1 + TABS.length) % TABS.length]);
			return true;
		}

		if (matchesKey(key, "right") || key === "ArrowRight" || key === "l" || matchesKey(key, "l")) {
			const idx = TABS.indexOf(this.activeTab);
			this.setActiveTab(TABS[(idx + 1) % TABS.length]);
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
			if (this.activeTab === "runs") {
				this.switchRun(-1);
			}
			return true;
		}

		if (key === "]" || matchesKey(key, "]")) {
			if (this.activeTab === "runs") {
				this.switchRun(1);
			}
			return true;
		}

		if (matchesKey(key, "return") || matchesKey(key, "enter") || key === "Enter" || key === "\r" || key === "\n") {
			if (this.activeTab === "templates") {
				const tpl = this.getSelectedTemplate();
				if (tpl) this.callbacks.onStartTemplate?.(tpl);
				return true;
			}
			if (this.activeTab === "runs") {
				const run = this.getSelectedRun();
				if (run && run.nodeOrder.length > 0) {
					this.inspectingNode = !this.inspectingNode;
				}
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

		if (key === "g" || matchesKey(key, "g")) {
			if (this.activeTab === "templates" && this.getSelectedTemplate()) {
				this.inputMode = "template-goal";
				this.inputBuffer = "";
			}
			return true;
		}

		if (key === "n" || matchesKey(key, "n")) {
			if (this.activeTab === "loops") {
				this.inputMode = "new-loop";
				this.inputBuffer = "";
			} else if (this.activeTab === "templates" && this.getSelectedTemplate()) {
				this.inputMode = "template-goal";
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

		if (key === "r" || matchesKey(key, "r")) {
			if (this.activeTab === "runs") {
				const run = this.getSelectedRun();
				if (run && (run.status === "failed" || run.status === "cancelled")) {
					this.callbacks.onRetryRun?.(run);
				}
			}
			return true;
		}

		// Consume all unknown keys while modal is open so nothing leaks to workspace panes
		return true;
	}

	handleClick(x: number, y: number): boolean {
		for (const box of this.tabHitBoxes) {
			if (y === box.y && x >= box.xStart && x <= box.xEnd) {
				this.setActiveTab(box.tab);
				return true;
			}
		}
		for (const box of this.runHitBoxes) {
			if (y === box.y && x >= box.xStart && x <= box.xEnd) {
				if (box.runIndex >= 0 && box.runIndex < this.runs.length) {
					this.selectedRunIdx = box.runIndex;
					this.selectedNodeIdx = 0;
					this.inspectingNode = false;
					return true;
				}
			}
		}
		for (const box of this.rowHitBoxes) {
			if (y === box.y && x >= box.xStart && x <= box.xEnd) {
				if (box.kind === "template" && box.index >= 0 && box.index < this.templates.length) {
					const alreadySelected = this.selectedTemplateIdx === box.index;
					this.selectedTemplateIdx = box.index;
					if (alreadySelected) {
						const tpl = this.getSelectedTemplate();
						if (tpl) this.callbacks.onStartTemplate?.(tpl);
					}
					return true;
				}
				if (box.kind === "node") {
					const run = this.getSelectedRun();
					if (run && box.index >= 0 && box.index < run.nodeOrder.length) {
						const alreadySelected = this.selectedNodeIdx === box.index;
						this.selectedNodeIdx = box.index;
						if (alreadySelected) this.inspectingNode = !this.inspectingNode;
						return true;
					}
				}
				if (box.kind === "loop" && box.index >= 0 && box.index < this.loops.length) {
					const alreadySelected = this.selectedLoopIdx === box.index;
					this.selectedLoopIdx = box.index;
					if (alreadySelected) this.inspectingNode = !this.inspectingNode;
					return true;
				}
			}
		}
		return false;
	}

	private moveSelection(delta: number): void {
		if (this.activeTab === "runs") {
			const run = this.getSelectedRun();
			if (run && run.nodeOrder.length > 0) {
				this.selectedNodeIdx = Math.max(
					0,
					Math.min(run.nodeOrder.length - 1, this.selectedNodeIdx + delta),
				);
			}
		} else if (this.activeTab === "templates") {
			if (this.templates.length > 0) {
				this.selectedTemplateIdx = Math.max(
					0,
					Math.min(this.templates.length - 1, this.selectedTemplateIdx + delta),
				);
			}
		} else if (this.activeTab === "loops") {
			if (this.loops.length > 0) {
				this.selectedLoopIdx = Math.max(
					0,
					Math.min(this.loops.length - 1, this.selectedLoopIdx + delta),
				);
			}
		}
	}

	private buildTabBar(innerWidth: number, xOffset: number, yOffset: number): string {
		this.tabHitBoxes = [];
		const parts: string[] = [];
		let cursorX = 1; // inside left border
		for (let i = 0; i < TABS.length; i++) {
			const tab = TABS[i];
			const label = ` ${TAB_LABELS[tab]} `;
			const labelW = visibleWidth(label);
			const startX = cursorX;
			const endX = cursorX + labelW - 1;
			if (startX <= innerWidth) {
				const clippedEnd = Math.min(endX, innerWidth);
				this.tabHitBoxes.push({
					tab,
					xStart: xOffset + startX,
					xEnd: xOffset + clippedEnd,
					y: yOffset + 1,
				});
			}
			if (tab === this.activeTab) {
				parts.push(paint(label, PALETTE.accent, PALETTE.bold, PALETTE.underline));
			} else {
				parts.push(paint(label, PALETTE.inkMuted));
			}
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
		this.runHitBoxes = [];
		this.rowHitBoxes = [];
		const xOffset = options?.xOffset ?? 0;
		const yOffset = options?.yOffset ?? 0;
		const safeW = Math.max(0, Math.floor(width));
		const safeH = Math.max(0, Math.floor(height));
		if (safeW === 0 || safeH === 0) {
			this.tabHitBoxes = [];
			return [];
		}

		const innerW = Math.max(1, safeW - 2);
		const innerH = Math.max(0, safeH - 2);

		const bodyLines: string[] = [];
		if (innerH >= 1) {
			bodyLines.push(this.buildTabBar(innerW, xOffset, yOffset));
		} else {
			this.tabHitBoxes = [];
		}
		if (innerH >= 2) {
			bodyLines.push(paint(getGlyphs().dashRule.repeat(innerW), PALETTE.border));
		}

		const inputRows = this.inputMode !== "none" && innerH >= 5 ? 2 : 0;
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
				const line = tabContent[i] ?? "";
				bodyLines.push(padRight(truncateToWidth(cleanText(line), innerW, ""), innerW));
			}
		}

		if (inputRows === 2) {
			bodyLines.push(paint(getGlyphs().dashRule.repeat(innerW), PALETTE.accent));
			const label =
				this.inputMode === "template-goal"
					? `Goal (${cleanText(this.getSelectedTemplate()?.name ?? "Workflow")}): `
					: "New Loop (goal | verify cmd): ";
			const promptLine = `${paint(label, PALETTE.accent, PALETTE.bold)}${cleanText(this.inputBuffer)}${paint("█", PALETTE.accent)}`;
			bodyLines.push(padRight(truncateToWidth(promptLine, innerW, ""), innerW));
		}

		const footer =
			this.inputMode !== "none"
				? "Type goal and press Enter to launch  Ctrl+U clear  Esc cancel"
				: this.activeTab === "templates"
					? "Tab/h/l tabs  j/k select  Enter launch  g launch w/ goal  Esc close"
					: this.activeTab === "loops"
						? "Tab/h/l tabs  j/k select  n new loop  Enter inspect  x cancel  Esc close"
						: "Tab/h/l tabs  [/] run  j/k node  Enter inspect  p pause  x cancel  r retry  Esc close";
		const footerBudget = Math.max(0, safeW - 6);
		const rendered = renderBoxPane({
			title: "Workflows & Topologies",
			rightLabel: `${this.runs.length} runs | ${this.loops.length} loops`,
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

	private renderRunsTab(width: number, height: number, xOffset: number, contentStartY: number): string[] {
		const lines: string[] = [];
		const run = this.getSelectedRun();
		if (!run) {
			lines.push(paint("No workflow runs yet. Switch to Templates tab and press Enter to start.", PALETTE.inkMuted));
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
				const r = this.runs[i];
				const chipLabel = ` ${i + 1}:${cleanText(r.name)} `;
				const chipW = visibleWidth(chipLabel);
				if (cursorX <= width) {
					this.runHitBoxes.push({
						runIndex: i,
						xStart: xOffset + cursorX,
						xEnd: xOffset + Math.min(cursorX + chipW - 1, width),
						y: rowY,
					});
				}
				chips.push(
					i === this.selectedRunIdx
						? paint(chipLabel, PALETTE.accent, PALETTE.bold)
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
				lines.push(paint("No node selected.", PALETTE.inkMuted));
				return lines;
			}
			if (lines.length < height) {
				lines.push(paint(getGlyphs().dashRule.repeat(width), PALETTE.border));
			}
			if (lines.length < height) {
				const nodeTitle = `Inspecting Node: ${cleanText(selNode.name)} [${cleanText(selNode.id)}] (${cleanText(selNode.status)})`;
				lines.push(paint(truncateToWidth(nodeTitle, width, ""), PALETTE.accent, PALETTE.bold));
			}
			if (lines.length < height) {
				const deps = selNode.dependsOn.length > 0 ? selNode.dependsOn.map(cleanText).join(", ") : "none";
				const verdict = selNode.verdict ? `  verdict:${cleanText(selNode.verdict)}` : "";
				const meta = `role:${cleanText(selNode.role ?? "-")}  deps:${deps}  retries:${selNode.retries}  dur:${formatDuration(selNode.durationMs)}  cost:${formatCost(selNode.costUsd)}${verdict}`;
				lines.push(paint(truncateToWidth(meta, width, ""), PALETTE.inkMuted));
			}
			if (lines.length < height) {
				lines.push(paint(getGlyphs().dashRule.repeat(width), PALETTE.border));
			}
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

		const listBudget = Math.max(1, Math.floor(remainingH * 0.6));
		const previewBudget = Math.max(0, remainingH - listBudget);

		const startIdx = Math.max(0, Math.min(this.selectedNodeIdx, Math.max(0, run.nodeOrder.length - listBudget)));
		const visibleNodes = run.nodeOrder.slice(startIdx, startIdx + listBudget);

		for (let i = 0; i < visibleNodes.length; i++) {
			const nodeId = visibleNodes[i];
			const ns = run.nodes[nodeId];
			if (!ns) continue;
			const rowY = contentStartY + lines.length;
			this.rowHitBoxes.push({
				kind: "node",
				index: startIdx + i,
				xStart: xOffset + 1,
				xEnd: xOffset + width,
				y: rowY,
			});
			const isSelected = startIdx + i === this.selectedNodeIdx;
			const glyph = nodeStatusGlyph(ns.status);
			const deps = ns.dependsOn.length > 0 ? ` <- ${ns.dependsOn.map(cleanText).join(",")}` : "";
			const meta = `${formatDuration(ns.durationMs)}  ${formatCost(ns.costUsd)}`;
			const rowText = `${glyph} ${cleanText(ns.name)} (${cleanText(ns.status)})${deps}  ${meta}`;
			const fitted = padRight(truncateToWidth(rowText, width, ""), width);
			lines.push(isSelected ? paintSelectedRow(fitted) : fitted);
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
		if (this.templates.length === 0) {
			lines.push(paint("No workflow templates available.", PALETTE.inkMuted));
			return lines;
		}
		for (let i = 0; i < this.templates.length && lines.length < height; i++) {
			const tpl = this.templates[i];
			const isSelected = i === this.selectedTemplateIdx;
			this.rowHitBoxes.push({
				kind: "template",
				index: i,
				xStart: xOffset + 1,
				xEnd: xOffset + width,
				y: contentStartY + lines.length,
			});
			const row = `${cleanText(tpl.name)} [${cleanText(tpl.topology)}] (${tpl.nodes.length} nodes, maxConc=${tpl.maxConcurrency ?? 4})`;
			const fitted = padRight(truncateToWidth(row, width, ""), width);
			lines.push(isSelected ? paintSelectedRow(fitted) : fitted);
		}
		const sel = this.getSelectedTemplate();
		if (sel && lines.length + 2 <= height) {
			lines.push(paint(getGlyphs().dashRule.repeat(width), PALETTE.border));
			const nodeFlow = sel.nodes.map((n) => cleanText(n.id)).join(" -> ");
			const desc = cleanText(sel.description ?? "Press Enter to launch this topology.");
			const detail = `${desc}  Nodes: ${nodeFlow}  (Enter: launch, g: launch with custom goal)`;
			for (const w of wrapPlain(detail, width).slice(0, height - lines.length)) {
				lines.push(paint(w, PALETTE.inkMuted));
			}
		}
		return lines;
	}

	private renderLoopsTab(width: number, height: number, xOffset: number, contentStartY: number): string[] {
		const lines: string[] = [];
		if (this.loops.length === 0) {
			lines.push(paint("No iteration loops recorded. Press n (or Enter) to start a Ralph loop.", PALETTE.inkMuted));
			return lines;
		}
		if (this.inspectingNode) {
			const sel = this.getSelectedLoop();
			if (!sel) {
				lines.push(paint("No loop selected.", PALETTE.inkMuted));
				return lines;
			}
			const title = `Inspecting Loop: ${cleanText(sel.config.name)} [${cleanText(sel.status)}]`;
			lines.push(paint(truncateToWidth(title, width, ""), PALETTE.accent, PALETTE.bold));
			if (lines.length < height) {
				const meta = `iter:${sel.currentIteration}/${sel.config.maxIterations}  cost:${formatCost(sel.totalCostUsd)}  failures:${sel.consecutiveFailures}`;
				lines.push(paint(truncateToWidth(meta, width, ""), PALETTE.inkMuted));
			}
			if (lines.length < height) {
				lines.push(paint(getGlyphs().dashRule.repeat(width), PALETTE.border));
			}
			const detail = cleanText(sel.handoffDigest || sel.stopReason || `Goal: ${sel.config.goal}`);
			for (const w of wrapPlain(detail, width).slice(0, Math.max(0, height - lines.length))) {
				lines.push(paint(w, PALETTE.ink));
			}
			return lines;
		}

		const listBudget = Math.max(1, Math.floor(height * 0.55));
		for (let i = 0; i < this.loops.length && lines.length < listBudget; i++) {
			const loop = this.loops[i];
			const isSelected = i === this.selectedLoopIdx;
			this.rowHitBoxes.push({
				kind: "loop",
				index: i,
				xStart: xOffset + 1,
				xEnd: xOffset + width,
				y: contentStartY + lines.length,
			});
			const budgetStr =
				loop.config.budgetCapUsd !== undefined
					? `${formatCost(loop.totalCostUsd)}/${formatCost(loop.config.budgetCapUsd)}`
					: formatCost(loop.totalCostUsd);
			const row = `${cleanText(loop.config.name)} [${cleanText(loop.status)}] iter ${loop.currentIteration}/${loop.config.maxIterations} budget ${budgetStr}`;
			const fitted = padRight(truncateToWidth(row, width, ""), width);
			lines.push(isSelected ? paintSelectedRow(fitted) : fitted);
		}
		const sel = this.getSelectedLoop();
		if (sel && lines.length + 2 <= height) {
			lines.push(paint(getGlyphs().dashRule.repeat(width), PALETTE.border));
			const preview = cleanText(sel.handoffDigest || sel.stopReason || `Goal: ${sel.config.goal}`);
			for (const w of wrapPlain(preview, width).slice(0, height - lines.length)) {
				lines.push(paint(w, PALETTE.ink));
			}
		}
		return lines;
	}
}
