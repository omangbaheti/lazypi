import {
	CURSOR_MARKER,
	compositeTuiLine,
	fuzzyMatch,
	matchesKey,
	truncateToWidth,
	visibleWidth,
	type TuiMouseEvent,
	type TuiMouseEventResult,
} from "@earendil-works/pi-tui";
import {
	PALETTE,
	fillRow,
	joinColumns,
	padRight,
	paint,
	paintSelectedRow,
	renderBoxPane,
	renderInputText,
	wrapPlain,
} from "./ansi.ts";
import { readSkillMarkdownBody } from "./extensions-pane.ts";
import {
	analyzePresetApplyImpact,
	renderApplyPresetConfirmBox,
	type PresetApplyImpact,
	type PresetSessionState,
} from "./preset-apply.ts";
import { TranscriptMarkdownRenderer } from "./markdown.ts";
import {
	ALL_THINKING_LEVELS,
	clampThinkingLevel,
	cyclePresetSkillState,
	SubagentPresetStore,
	validatePresetName,
} from "./presets-store.ts";
import {
	extractBracketedPasteText,
	extractPrintableInput,
	findPrevWordBoundary,
	isKittyKeyRelease,
	prevCodePointIndex,
} from "./prompt-input.ts";
import { GROUP_COLOR_PALETTE } from "./skill-groups.ts";
import { formatSkillStateLabel } from "./supi-skills-store.ts";
import { getGlyphs, normalizeLineEndings } from "./terminal.ts";
import type {
	PresetConfigScope,
	PresetModelOption,
	PresetSkillState,
	PresetThinkingLevel,
	SkillInvocationState,
	SubagentPreset,
} from "./types.ts";

export interface PresetSkillChoice {
	name: string;
	description: string;
	filePath?: string;
	content?: string;
	group?: string;
	groupColor?: string;
	enabled: boolean;
	state?: SkillInvocationState;
}

export interface PresetToolChoice {
	name: string;
	description: string;
}

export interface PresetMcpChoice {
	name: string;
	description: string;
	enabled: boolean;
	connected?: boolean;
	tools: Array<{ name: string; fullName: string }>;
}

export interface PresetsModalDeps {
	store: SubagentPresetStore;
	markdown?: TranscriptMarkdownRenderer;
	skillContentCache?: Map<string, string>;
	getAvailableModels(): PresetModelOption[];
	getAvailableSkills(): PresetSkillChoice[];
	getAvailableTools(): PresetToolChoice[];
	getAvailableMcpServers(): PresetMcpChoice[];
	getCollapsedSkillGroups?(): ReadonlySet<string>;
	onCollapsedSkillGroupsChange?(groups: string[]): void;
	onPresetsChanged?(): void;
	showToast?(message: string): void;
	getCurrentSessionState?: () => PresetSessionState;
	getAppliedPresetName?: () => string | undefined;
	onApplyPresetInPlace?: (
		preset: SubagentPreset,
	) => Promise<{ applied: boolean; message?: string }> | { applied: boolean; message?: string } | void;
	onRevertAppliedPreset?: () =>
		| Promise<{ reverted: boolean; message?: string }>
		| { reverted: boolean; message?: string }
		| void;
}

type ModalView = "list" | "form" | "picker" | "apply-confirm";
type FormField =
	| "name"
	| "scope"
	| "model"
	| "thinking"
	| "skills"
	| "tools"
	| "mcpServers"
	| "systemPrompt"
	| "actions";
type PickerKind = "model" | "skills" | "tools" | "mcp";

const FORM_FIELDS: readonly FormField[] = [
	"name",
	"scope",
	"model",
	"thinking",
	"skills",
	"tools",
	"mcpServers",
	"systemPrompt",
	"actions",
] as const;

interface ModalHitRegion {
	x: number;
	y: number;
	width: number;
	height: number;
	onClick: () => void;
}

interface PickerRowItem {
	id: string;
	label: string;
	detail: string;
	filePath?: string;
	content?: string;
	group?: string;
	groupColor?: string;
	state?: SkillInvocationState;
	isCustom?: boolean;
	isUnavailable?: boolean;
}

function resolveSkillGroupColor(group: string, explicitColor?: string): string {
	if (explicitColor) return explicitColor;
	let hash = 0;
	for (let i = 0; i < group.length; i++) {
		hash = (hash * 31 + group.charCodeAt(i)) >>> 0;
	}
	return GROUP_COLOR_PALETTE[hash % GROUP_COLOR_PALETTE.length]!;
}

function formatThinkingRange(levels?: readonly PresetThinkingLevel[]): string {
	if (!levels || levels.length === 0) return "all thinking";
	if (levels.length === 1 && levels[0] === "off") return "non-reasoning";
	if (levels.length === ALL_THINKING_LEVELS.length) return "off..max";
	return levels.join("/");
}

function summarizeList(items: readonly string[], emptyLabel: string, maxShown = 3): string {
	if (items.length === 0) return emptyLabel;
	const head = items.slice(0, maxShown).join(", ");
	return items.length > maxShown ? `${head} +${items.length - maxShown} more` : head;
}

function wrapSystemPromptLines(text: string, maxWidth: number): string[] {
	const safeW = Math.max(8, maxWidth);
	const rawLines = text.replace(/\r\n?/g, "\n").split("\n");
	const out: string[] = [];
	for (const line of rawLines) {
		if (line.length === 0) {
			out.push("");
			continue;
		}
		let cur = "";
		let curW = 0;
		for (const ch of line) {
			const cw = visibleWidth(ch) || 1;
			if (curW + cw > safeW && cur.length > 0) {
				out.push(cur);
				cur = ch;
				curW = cw;
			} else {
				cur += ch;
				curW += cw;
			}
		}
		out.push(cur);
	}
	return out.length > 0 ? out : [""];
}

export class PresetsModalController {
	private readonly deps: PresetsModalDeps;

	private openFlag = false;
	private view: ModalView = "list";
	private returnCreateCallbacks?: {
		onSaved?: (preset: SubagentPreset) => void;
		onCancel?: () => void;
	};

	// List view state
	private listCursor = 0;
	private listScroll = 0;
	private confirmDeleteName: string | undefined;

	// In-place apply confirmation state
	private applyConfirmPreset: SubagentPreset | undefined;
	private applyConfirmImpact: PresetApplyImpact | undefined;

	// Form view state
	private editingOriginalName: string | undefined;
	private editingOriginalScope: PresetConfigScope | undefined;
	private formScroll = 0;
	private lastFormMaxScroll = 0;
	private editConfirmDelete = false;
	private draft: SubagentPreset = {
		name: "",
		model: "",
		thinking: "medium",
		skills: [],
		tools: [],
		mcpServers: [],
		systemPrompt: "",
		scope: "project",
	};
	private formField: FormField = "name";
	private actionBtnIdx = 0; // 0 = Save, 1 = Cancel, 2 = Delete (when editing)
	private formError: string | undefined;
	private formNote: string | undefined;

	// Picker subview state
	private pickerKind: PickerKind = "model";
	private pickerQuery = "";
	private pickerCursor = 0;
	private pickerScroll = 0;
	private pickerSelected = new Set<string>();
	private pickerSkillStates = new Map<string, PresetSkillState>();
	private collapsedSkillGroups = new Set<string>();
	private selectedSkillGroup: string | undefined;
	private skillsSortMode: "group" | "alpha" = "group";
	private pickerFocus: "list" | "preview" = "list";
	private splitPreviewVisible = true;
	private skillPreviewScroll = 0;
	private lastSkillPreviewKey = "";
	private lastSkillPreviewMaxScroll = 0;
	private lastSkillPreviewViewportH = 12;
	private fallbackMarkdown: TranscriptMarkdownRenderer | undefined;
	private readonly fallbackSkillCache = new Map<string, string>();

	// Mouse hit-testing state from most recent composite()
	private modalBounds: { x: number; y: number; width: number; height: number } | undefined;
	private previewBounds: { x: number; y: number; width: number; height: number } | undefined;
	private hitRegions: ModalHitRegion[] = [];
	private cursorVisible = true;

	constructor(deps: PresetsModalDeps) {
		this.deps = deps;
	}

	private getMarkdownRenderer(): TranscriptMarkdownRenderer {
		if (this.deps.markdown) return this.deps.markdown;
		if (!this.fallbackMarkdown) this.fallbackMarkdown = new TranscriptMarkdownRenderer();
		return this.fallbackMarkdown;
	}

	private getSkillContentCache(): Map<string, string> {
		return this.deps.skillContentCache ?? this.fallbackSkillCache;
	}

	isOpen(): boolean {
		return this.openFlag;
	}

	getView(): ModalView {
		return this.view;
	}

	getFormField(): FormField {
		return this.formField;
	}

	getPickerKind(): PickerKind {
		return this.pickerKind;
	}

	getPickerFocus(): "list" | "preview" {
		return this.pickerFocus;
	}

	getSkillPreviewScroll(): number {
		return this.skillPreviewScroll;
	}

	getSkillPickerState(id: string): PresetSkillState {
		return this.pickerSkillStates.get(id) ?? "off";
	}

	getCollapsedSkillGroups(): string[] {
		return Array.from(this.collapsedSkillGroups).sort((a, b) => a.localeCompare(b));
	}

	isSkillGroupCollapsed(group: string): boolean {
		return this.collapsedSkillGroups.has(group);
	}

	getSelectedSkillGroup(): string | undefined {
		return this.selectedSkillGroup;
	}

	getDraft(): Readonly<SubagentPreset> {
		return this.draft;
	}

	getFormError(): string | undefined {
		return this.formError;
	}

	getListCursor(): number {
		return this.listCursor;
	}

	open(initialArg?: string): void {
		this.returnCreateCallbacks = undefined;
		this.deps.store.reload();
		this.openFlag = true;
		this.view = "list";
		this.applyConfirmPreset = undefined;
		this.applyConfirmImpact = undefined;
		this.confirmDeleteName = undefined;
		this.formError = undefined;
		this.formNote = undefined;
		const presets = this.deps.store.getAll();
		const cleanArg = initialArg?.trim().toLowerCase() ?? "";

		if (cleanArg === "new" || cleanArg === "add" || cleanArg === "create") {
			this.startCreateForm();
			return;
		}
		if (cleanArg) {
			const existing = this.deps.store.getByName(cleanArg);
			if (existing) {
				this.startEditForm(existing);
				return;
			}
			this.startCreateForm(cleanArg);
			return;
		}

		this.view = "list";
		this.listCursor = Math.min(this.listCursor, Math.max(0, presets.length - 1));
		this.listScroll = 0;
	}

	openForCreate(
		prefillName?: string,
		callbacks?: { onSaved?: (preset: SubagentPreset) => void; onCancel?: () => void },
	): void {
		this.deps.store.reload();
		this.openFlag = true;
		this.applyConfirmPreset = undefined;
		this.applyConfirmImpact = undefined;
		this.confirmDeleteName = undefined;
		this.formError = undefined;
		this.formNote = undefined;
		this.returnCreateCallbacks = callbacks;
		const cleanSlug = (prefillName ?? "")
			.trim()
			.toLowerCase()
			.replace(/[^a-z0-9_-]+/g, "-")
			.replace(/^-+|-+$/g, "")
			.slice(0, 40);
		this.startCreateForm(cleanSlug);
	}

	close(): void {
		const cancelCb = this.returnCreateCallbacks?.onCancel;
		this.returnCreateCallbacks = undefined;
		this.openFlag = false;
		this.view = "list";
		this.applyConfirmPreset = undefined;
		this.applyConfirmImpact = undefined;
		this.confirmDeleteName = undefined;
		this.editConfirmDelete = false;
		this.formScroll = 0;
		this.lastFormMaxScroll = 0;
		this.formError = undefined;
		this.formNote = undefined;
		this.pickerFocus = "list";
		this.splitPreviewVisible = true;
		this.skillPreviewScroll = 0;
		this.hitRegions = [];
		this.modalBounds = undefined;
		this.previewBounds = undefined;
		cancelCb?.();
	}

	private findModelOption(modelStr: string): PresetModelOption | undefined {
		const clean = modelStr.trim().toLowerCase();
		if (!clean) return undefined;
		const models = this.deps.getAvailableModels();
		return models.find(
			(m) => m.fullId.toLowerCase() === clean || m.id.toLowerCase() === clean,
		);
	}

	private getSupportedThinkingForDraft(): PresetThinkingLevel[] {
		const opt = this.findModelOption(this.draft.model);
		if (opt?.supportedThinkingLevels && opt.supportedThinkingLevels.length > 0) {
			return [...opt.supportedThinkingLevels];
		}
		return [...ALL_THINKING_LEVELS];
	}

	private applyModelToDraft(modelValue: string): void {
		this.draft.model = modelValue.trim();
		const supported = this.getSupportedThinkingForDraft();
		const clamped = clampThinkingLevel(this.draft.thinking, supported);
		if (clamped !== this.draft.thinking) {
			this.formNote = `Thinking clamped from "${this.draft.thinking}" → "${clamped}" for selected model`;
			this.draft.thinking = clamped;
		} else {
			this.formNote = undefined;
		}
	}

	private startCreateForm(prefillName = ""): void {
		const models = this.deps.getAvailableModels();
		const defaultModel = models[0]?.fullId ?? "";
		const defaultSupported = models[0]?.supportedThinkingLevels;
		const defaultThinking = clampThinkingLevel("medium", defaultSupported);
		const hasProject = Boolean(this.deps.store.getScopePaths().projectPath);

		this.editingOriginalName = undefined;
		this.editingOriginalScope = undefined;
		this.draft = {
			name: prefillName,
			model: defaultModel,
			thinking: defaultThinking,
			skills: [],
			visibleSkills: undefined,
			tools: [],
			mcpServers: [],
			systemPrompt: "",
			scope: hasProject ? "project" : "global",
		};
		this.formField = "name";
		this.actionBtnIdx = 0;
		this.formScroll = 0;
		this.editConfirmDelete = false;
		this.formError = undefined;
		this.formNote = undefined;
		this.confirmDeleteName = undefined;
		this.view = "form";
	}

	private startEditForm(preset: SubagentPreset): void {
		this.editingOriginalName = preset.name;
		this.editingOriginalScope = preset.scope ?? "project";
		this.draft = {
			name: preset.name,
			model: preset.model,
			thinking: preset.thinking,
			skills: [...preset.skills],
			visibleSkills: preset.visibleSkills && preset.visibleSkills.length > 0 ? [...preset.visibleSkills] : undefined,
			tools: [...preset.tools],
			mcpServers: [...preset.mcpServers],
			systemPrompt: preset.systemPrompt ?? "",
			scope: preset.scope ?? "project",
		};
		this.formField = "name";
		this.actionBtnIdx = 0;
		this.formScroll = 0;
		this.editConfirmDelete = false;
		this.formError = undefined;
		this.formNote = undefined;
		this.confirmDeleteName = undefined;
		this.view = "form";
	}

	private openPicker(kind: PickerKind): void {
		this.pickerKind = kind;
		this.pickerQuery = "";
		this.pickerCursor = 0;
		this.pickerScroll = 0;
		this.pickerFocus = "list";
		this.selectedSkillGroup = undefined;
		this.splitPreviewVisible = true;
		this.skillPreviewScroll = 0;
		this.lastSkillPreviewKey = "";
		this.lastSkillPreviewMaxScroll = 0;
		if (kind === "skills") {
			this.pickerSkillStates = new Map();
			for (const id of this.draft.visibleSkills ?? []) {
				this.pickerSkillStates.set(id, "visible");
			}
			for (const id of this.draft.skills) {
				this.pickerSkillStates.set(id, "on");
			}
			if (this.deps.getCollapsedSkillGroups) {
				this.collapsedSkillGroups = new Set(this.deps.getCollapsedSkillGroups());
			}
			this.pickerSelected = new Set();
		} else {
			this.pickerSelected = new Set(
				kind === "tools"
					? this.draft.tools
					: kind === "mcp"
						? this.draft.mcpServers
						: [],
			);
		}
		this.view = "picker";
		if (kind === "model") {
			const rows = this.getPickerRows();
			const curIdx = rows.findIndex((r) => r.id === this.draft.model);
			if (curIdx >= 0) this.pickerCursor = curIdx;
		}
	}

	private getPickerRows(): PickerRowItem[] {
		const q = this.pickerQuery.trim().toLowerCase();

		if (this.pickerKind === "model") {
			const models = this.deps.getAvailableModels();
			const base: PickerRowItem[] = [
				{
					id: "",
					label: "(inherit parent model)",
					detail: "uses session model",
				},
				...models.map((m) => ({
					id: m.fullId,
					label: m.fullId,
					detail: `${formatThinkingRange(m.supportedThinkingLevels)}${m.name && m.name !== m.id ? ` · ${m.name}` : ""}`,
				})),
			];
			// Preserve existing custom model if not in discovered list
			if (
				this.draft.model &&
				!base.some((b) => b.id.toLowerCase() === this.draft.model.toLowerCase())
			) {
				base.splice(1, 0, {
					id: this.draft.model,
					label: this.draft.model,
					detail: "custom / saved model",
					isCustom: true,
				});
			}

			if (!q) return base;
			const filtered = base
				.map((item) => {
					const hay = `${item.label} ${item.detail}`.toLowerCase();
					const hit = fuzzyMatch(q, hay);
					if (!hit.matches) return null;
					const sub = item.label.toLowerCase().includes(q) ? -80 : 0;
					return { item, score: hit.score + sub };
				})
				.filter((x): x is { item: PickerRowItem; score: number } => x !== null)
				.sort((a, b) => a.score - b.score || a.item.label.localeCompare(b.item.label))
				.map((x) => x.item);

			const rawTrim = this.pickerQuery.trim();
			if (rawTrim && !filtered.some((f) => f.id.toLowerCase() === q)) {
				filtered.push({
					id: rawTrim,
					label: rawTrim,
					detail: "use custom model id",
					isCustom: true,
				});
			}
			return filtered;
		}

		const items: PickerRowItem[] = [];
		const seen = new Set<string>();

		if (this.pickerKind === "skills") {
			for (const s of this.deps.getAvailableSkills()) {
				seen.add(s.name);
				const group = s.group?.trim() || "local";
				items.push({
					id: s.name,
					label: s.name,
					detail: s.description || "skill",
					filePath: s.filePath,
					content: s.content,
					group,
					groupColor: resolveSkillGroupColor(group, s.groupColor),
					state: s.state ?? (s.enabled ? "enabled" : "disabled"),
				});
			}
		} else if (this.pickerKind === "tools") {
			for (const t of this.deps.getAvailableTools()) {
				seen.add(t.name);
				items.push({
					id: t.name,
					label: t.name,
					detail: t.description || "tool",
				});
			}
		} else if (this.pickerKind === "mcp") {
			for (const srv of this.deps.getAvailableMcpServers()) {
				seen.add(srv.name);
				const toolNames = srv.tools.map((t) => t.name);
				const toolSummary =
					toolNames.length > 0
						? `${toolNames.length} tool${toolNames.length === 1 ? "" : "s"}: ${summarizeList(toolNames, "", 3)}`
						: srv.description || "0 runtime tools";
				items.push({
					id: srv.name,
					label: srv.name,
					detail: toolSummary,
				});
			}
		}

		// Preserve previously saved items not currently discovered (offline / other machine)
		const savedIds =
			this.pickerKind === "skills"
				? Array.from(this.pickerSkillStates.keys())
				: Array.from(this.pickerSelected);
		for (const sel of savedIds) {
			if (!seen.has(sel)) {
				items.push({
					id: sel,
					label: sel,
					detail: "(saved · not currently discovered)",
					group: this.pickerKind === "skills" ? "saved" : undefined,
					groupColor: this.pickerKind === "skills" ? PALETTE.inkMuted : undefined,
					isUnavailable: true,
				});
			}
		}

		const isGroupedSkills = this.pickerKind === "skills" && this.skillsSortMode === "group";
		if (isGroupedSkills) {
			items.sort((a, b) => {
				const g = (a.group ?? "local").localeCompare(b.group ?? "local");
				if (g !== 0) return g;
				return a.label.localeCompare(b.label);
			});
		} else {
			items.sort((a, b) => a.label.localeCompare(b.label));
		}
		if (!q) return items;

		const matched = items
			.map((item) => {
				const hay = `${item.label} ${item.group ?? ""} ${item.detail}`.toLowerCase();
				const hit = fuzzyMatch(q, hay);
				if (!hit.matches) return null;
				const sub = item.label.toLowerCase().includes(q) ? -80 : 0;
				const grpSub = (item.group ?? "").toLowerCase().includes(q) ? -40 : 0;
				return { item, score: hit.score + sub + grpSub };
			})
			.filter((x): x is { item: PickerRowItem; score: number } => x !== null);

		if (isGroupedSkills) {
			matched.sort((a, b) => {
				const g = (a.item.group ?? "local").localeCompare(b.item.group ?? "local");
				if (g !== 0) return g;
				return a.score - b.score || a.item.label.localeCompare(b.item.label);
			});
		} else {
			matched.sort((a, b) => a.score - b.score || a.item.label.localeCompare(b.item.label));
		}
		return matched.map((x) => x.item);
	}

	private setSkillPickerState(id: string, state: PresetSkillState): void {
		if (state === "off") this.pickerSkillStates.delete(id);
		else this.pickerSkillStates.set(id, state);
	}

	private cycleSkillPickerState(id: string): PresetSkillState {
		const next = cyclePresetSkillState(this.getSkillPickerState(id));
		this.setSkillPickerState(id, next);
		return next;
	}

	private cycleSkillGroupIds(ids: readonly string[]): void {
		if (ids.length === 0) return;
		const allOn = ids.every((id) => this.getSkillPickerState(id) === "on");
		const anyOff = ids.some((id) => this.getSkillPickerState(id) === "off");
		const nextState: PresetSkillState = allOn ? "off" : anyOff ? "visible" : "on";
		for (const id of ids) {
			this.setSkillPickerState(id, nextState);
		}
	}

	private persistCollapsedSkillGroups(): void {
		this.deps.onCollapsedSkillGroupsChange?.(this.getCollapsedSkillGroups());
	}

	private toggleSkillGroupCollapse(group: string, focusHeader = true): void {
		if (this.collapsedSkillGroups.has(group)) {
			this.collapsedSkillGroups.delete(group);
		} else {
			this.collapsedSkillGroups.add(group);
		}
		if (focusHeader) {
			this.selectedSkillGroup = group;
		}
		this.persistCollapsedSkillGroups();
	}

	private toggleAllSkillGroupsCollapse(items: readonly PickerRowItem[]): void {
		const groups = Array.from(new Set(items.map((it) => it.group ?? "local")));
		if (groups.length === 0) return;
		const allCollapsed = groups.every((g) => this.collapsedSkillGroups.has(g));
		if (allCollapsed) {
			this.collapsedSkillGroups.clear();
		} else {
			const cur = items[Math.min(this.pickerCursor, Math.max(0, items.length - 1))];
			const anchorGroup = this.selectedSkillGroup ?? cur?.group ?? groups[0];
			for (const g of groups) this.collapsedSkillGroups.add(g);
			this.selectedSkillGroup = anchorGroup;
		}
		this.persistCollapsedSkillGroups();
	}

	private buildSkillPickerDisplayRows(items: readonly PickerRowItem[]): Array<
		| {
				kind: "header";
				group: string;
				color: string;
				itemIds: string[];
				firstItemIdx: number;
				onCount: number;
				visibleCount: number;
				collapsed: boolean;
		  }
		| { kind: "item"; itemIdx: number; item: PickerRowItem }
	> {
		const displayRows: Array<
			| {
					kind: "header";
					group: string;
					color: string;
					itemIds: string[];
					firstItemIdx: number;
					onCount: number;
					visibleCount: number;
					collapsed: boolean;
			  }
			| { kind: "item"; itemIdx: number; item: PickerRowItem }
		> = [];
		if (this.skillsSortMode !== "group") {
			for (let idx = 0; idx < items.length; idx++) {
				displayRows.push({ kind: "item", itemIdx: idx, item: items[idx]! });
			}
			return displayRows;
		}
		const hasActiveQuery = this.pickerQuery.trim().length > 0;
		const groupIdsMap = new Map<string, string[]>();
		for (const it of items) {
			const grp = it.group ?? "local";
			const list = groupIdsMap.get(grp) ?? [];
			list.push(it.id);
			groupIdsMap.set(grp, list);
		}
		let lastGroup: string | undefined;
		let lastCollapsed = false;
		for (let idx = 0; idx < items.length; idx++) {
			const it = items[idx]!;
			const grp = it.group ?? "local";
			if (grp !== lastGroup) {
				const ids = groupIdsMap.get(grp) ?? [];
				let onCount = 0;
				let visibleCount = 0;
				for (const id of ids) {
					const st = this.getSkillPickerState(id);
					if (st === "on") onCount++;
					else if (st === "visible") visibleCount++;
				}
				const collapsed = !hasActiveQuery && this.collapsedSkillGroups.has(grp);
				displayRows.push({
					kind: "header",
					group: grp,
					color: it.groupColor ?? resolveSkillGroupColor(grp),
					itemIds: ids,
					firstItemIdx: idx,
					onCount,
					visibleCount,
					collapsed,
				});
				lastGroup = grp;
				lastCollapsed = collapsed;
			}
			if (!lastCollapsed) {
				displayRows.push({ kind: "item", itemIdx: idx, item: it });
			}
		}
		return displayRows;
	}

	private moveSkillPickerCursor(items: readonly PickerRowItem[], delta: number, wrap: boolean): void {
		if (items.length === 0) return;
		const displayRows = this.buildSkillPickerDisplayRows(items);
		if (displayRows.length === 0) return;
		let curIdx = -1;
		if (this.skillsSortMode === "group" && this.selectedSkillGroup !== undefined) {
			curIdx = displayRows.findIndex(
				(r) => r.kind === "header" && r.group === this.selectedSkillGroup,
			);
		}
		if (curIdx < 0) {
			const clamped = Math.max(0, Math.min(this.pickerCursor, items.length - 1));
			curIdx = displayRows.findIndex((r) => r.kind === "item" && r.itemIdx === clamped);
			if (curIdx < 0 && items[clamped]) {
				const grp = items[clamped]!.group ?? "local";
				curIdx = displayRows.findIndex((r) => r.kind === "header" && r.group === grp);
			}
		}
		if (curIdx < 0) curIdx = 0;

		const nextIdx = wrap
			? ((curIdx + delta) % displayRows.length + displayRows.length) % displayRows.length
			: Math.max(0, Math.min(displayRows.length - 1, curIdx + delta));
		const target = displayRows[nextIdx]!;
		if (target.kind === "header") {
			this.selectedSkillGroup = target.group;
			this.pickerCursor = target.firstItemIdx;
		} else {
			this.selectedSkillGroup = undefined;
			this.pickerCursor = target.itemIdx;
		}
	}

	private commitPicker(): void {
		if (this.pickerKind === "skills") {
			const onSkills: string[] = [];
			const visibleSkills: string[] = [];
			for (const [id, st] of this.pickerSkillStates.entries()) {
				if (st === "on") onSkills.push(id);
				else if (st === "visible") visibleSkills.push(id);
			}
			onSkills.sort((a, b) => a.localeCompare(b));
			visibleSkills.sort((a, b) => a.localeCompare(b));
			this.draft.skills = onSkills;
			this.draft.visibleSkills = visibleSkills.length > 0 ? visibleSkills : undefined;
		} else if (this.pickerKind === "tools") {
			this.draft.tools = Array.from(this.pickerSelected).sort((a, b) => a.localeCompare(b));
		} else if (this.pickerKind === "mcp") {
			this.draft.mcpServers = Array.from(this.pickerSelected).sort((a, b) => a.localeCompare(b));
		}
		this.view = "form";
	}

	private saveDraft(): boolean {
		const supported = this.getSupportedThinkingForDraft();
		const safeThinking = clampThinkingLevel(this.draft.thinking, supported);
		const result = this.deps.store.savePreset(
			{
				...this.draft,
				thinking: safeThinking,
			},
			{
				originalName: this.editingOriginalName,
				originalScope: this.editingOriginalScope,
				scope: this.draft.scope,
			},
		);
		if (!result.ok) {
			this.formError = result.error;
			this.formField = "name";
			return false;
		}
		this.formError = undefined;
		this.formNote = undefined;
		const presets = this.deps.store.getAll();
		const savedIdx = presets.findIndex((p) => p.name === result.preset.name);
		this.listCursor = savedIdx >= 0 ? savedIdx : 0;
		this.view = "list";
		this.deps.onPresetsChanged?.();
		this.deps.showToast?.(
			this.editingOriginalName
				? `Updated preset @${result.preset.name}`
				: `Created preset @${result.preset.name}`,
		);
		if (this.returnCreateCallbacks) {
			const savedCb = this.returnCreateCallbacks.onSaved;
			this.returnCreateCallbacks = undefined;
			this.close();
			savedCb?.(result.preset);
		}
		return true;
	}

	private executeDelete(name: string, scope?: PresetConfigScope): void {
		const ok = this.deps.store.deletePreset(name, scope);
		this.confirmDeleteName = undefined;
		if (ok) {
			const remaining = this.deps.store.getAll();
			this.listCursor = Math.min(this.listCursor, Math.max(0, remaining.length - 1));
			this.view = "list";
			this.deps.onPresetsChanged?.();
			this.deps.showToast?.(`Deleted preset @${name}`);
		}
	}

	// ── Keyboard Handling ────────────────────────────────────────────────────

	handleInput(data: string): void {
		if (!this.openFlag) return;
		if (isKittyKeyRelease(data)) return;

		const ch = extractPrintableInput(data);

		if (this.view === "apply-confirm") {
			this.handleApplyConfirmInput(data, ch);
			return;
		}
		if (this.view === "list") {
			this.handleListInput(data, ch);
			return;
		}
		if (this.view === "form") {
			this.handleFormInput(data, ch);
			return;
		}
		this.handlePickerInput(data, ch);
	}

	private openApplyConfirm(preset: SubagentPreset): void {
		const currentState: PresetSessionState = this.deps.getCurrentSessionState
			? this.deps.getCurrentSessionState()
			: {
					model: "",
					thinking: "medium",
					skills: [],
					visibleSkills: [],
					tools: [],
					mcpServers: [],
				};
		const impact = analyzePresetApplyImpact(
			currentState,
			preset,
			this.deps.getAvailableModels(),
		);
		this.applyConfirmPreset = preset;
		this.applyConfirmImpact = impact;
		this.confirmDeleteName = undefined;
		this.view = "apply-confirm";
	}

	private executeApplyPresetInPlace(preset: SubagentPreset): void {
		const fn = this.deps.onApplyPresetInPlace;
		this.view = "list";
		this.applyConfirmPreset = undefined;
		this.applyConfirmImpact = undefined;
		if (!fn) return;
		const handleResult = (res: { applied: boolean; message?: string } | void) => {
			if (res && typeof res === "object") {
				if (res.message) {
					this.deps.showToast?.(res.message);
				} else if (res.applied) {
					this.deps.showToast?.(`Applied preset @${preset.name} in-place`);
				} else {
					this.deps.showToast?.(`Could not apply preset @${preset.name}`);
				}
			} else {
				this.deps.showToast?.(`Applied preset @${preset.name} in-place`);
			}
		};
		try {
			const maybePromise = fn(preset);
			if (maybePromise && typeof (maybePromise as Promise<unknown>).then === "function") {
				void (maybePromise as Promise<{ applied: boolean; message?: string } | void>).then(
					handleResult,
					(err) => {
						const msg = err instanceof Error ? err.message : String(err);
						this.deps.showToast?.(`Failed to apply preset @${preset.name}: ${msg}`);
					},
				);
			} else {
				handleResult(maybePromise as { applied: boolean; message?: string } | void);
			}
		} catch (err) {
			const msg = err instanceof Error ? err.message : String(err);
			this.deps.showToast?.(`Failed to apply preset @${preset.name}: ${msg}`);
		}
	}

	private executeRevertAppliedPreset(): void {
		const fn = this.deps.onRevertAppliedPreset;
		if (!fn) return;
		const handleResult = (res: { reverted: boolean; message?: string } | void) => {
			if (res && typeof res === "object") {
				if (res.message) {
					this.deps.showToast?.(res.message);
				} else if (res.reverted) {
					this.deps.showToast?.("Reverted applied preset to baseline");
				} else {
					this.deps.showToast?.("Could not revert applied preset");
				}
			} else {
				this.deps.showToast?.("Reverted applied preset to baseline");
			}
		};
		try {
			const maybePromise = fn();
			if (maybePromise && typeof (maybePromise as Promise<unknown>).then === "function") {
				void (maybePromise as Promise<{ reverted: boolean; message?: string } | void>).then(
					handleResult,
					(err) => {
						const msg = err instanceof Error ? err.message : String(err);
						this.deps.showToast?.(`Failed to revert preset: ${msg}`);
					},
				);
			} else {
				handleResult(maybePromise as { reverted: boolean; message?: string } | void);
			}
		} catch (err) {
			const msg = err instanceof Error ? err.message : String(err);
			this.deps.showToast?.(`Failed to revert preset: ${msg}`);
		}
	}

	private handleApplyConfirmInput(data: string, ch: string | undefined): void {
		if (matchesKey(data, "escape")) {
			this.view = "list";
			this.applyConfirmPreset = undefined;
			this.applyConfirmImpact = undefined;
			return;
		}
		if (matchesKey(data, "enter") || data === "\r") {
			if (this.applyConfirmPreset) {
				this.executeApplyPresetInPlace(this.applyConfirmPreset);
			}
			return;
		}
		if (ch === "r" || ch === "R") {
			if (this.deps.onRevertAppliedPreset && this.deps.getAppliedPresetName?.()) {
				this.view = "list";
				this.applyConfirmPreset = undefined;
				this.applyConfirmImpact = undefined;
				this.executeRevertAppliedPreset();
			}
			return;
		}
	}

	private handleListInput(data: string, ch: string | undefined): void {
		const presets = this.deps.store.getAll();

		// Inline delete confirmation takes priority
		if (this.confirmDeleteName) {
			if (ch === "y" || ch === "Y" || matchesKey(data, "enter") || data === "\r") {
				const target = this.deps.store.getByName(this.confirmDeleteName);
				this.executeDelete(this.confirmDeleteName, target?.scope);
				return;
			}
			if (ch === "n" || ch === "N" || matchesKey(data, "escape")) {
				this.confirmDeleteName = undefined;
				return;
			}
			return;
		}

		if (matchesKey(data, "escape") || ch === "q") {
			this.close();
			return;
		}
		if (ch === "a" && this.deps.onApplyPresetInPlace) {
			const selected = presets[this.listCursor];
			if (selected) {
				this.openApplyConfirm(selected);
			} else {
				this.deps.showToast?.("No preset selected to apply");
			}
			return;
		}
		if (ch === "R" && this.deps.onRevertAppliedPreset && this.deps.getAppliedPresetName?.()) {
			this.executeRevertAppliedPreset();
			return;
		}
		if (ch === "n" || ch === "a") {
			this.startCreateForm();
			return;
		}
		if (presets.length === 0) {
			if (matchesKey(data, "enter") || data === "\r") {
				this.startCreateForm();
			}
			return;
		}
		if (matchesKey(data, "down") || ch === "j" || matchesKey(data, "ctrl+n")) {
			this.listCursor = (this.listCursor + 1) % presets.length;
			return;
		}
		if (matchesKey(data, "up") || ch === "k" || matchesKey(data, "ctrl+p")) {
			this.listCursor = (this.listCursor - 1 + presets.length) % presets.length;
			return;
		}
		if (matchesKey(data, "enter") || data === "\r" || ch === "e") {
			const selected = presets[this.listCursor];
			if (selected) this.startEditForm(selected);
			return;
		}
		if (ch === "d" || matchesKey(data, "delete") || matchesKey(data, "backspace") || data === "\x7f") {
			const selected = presets[this.listCursor];
			if (selected) this.confirmDeleteName = selected.name;
			return;
		}
	}

	private moveFormField(delta: -1 | 1): void {
		this.editConfirmDelete = false;
		const idx = FORM_FIELDS.indexOf(this.formField);
		const next = (idx + delta + FORM_FIELDS.length) % FORM_FIELDS.length;
		this.formField = FORM_FIELDS[next]!;
		if (this.formField === "actions") {
			this.actionBtnIdx = 0;
		}
	}

	private cycleModel(delta: -1 | 1): void {
		const models = this.deps.getAvailableModels();
		const options = ["", ...models.map((m) => m.fullId)];
		if (this.draft.model && !options.includes(this.draft.model)) {
			options.push(this.draft.model);
		}
		const idx = options.indexOf(this.draft.model);
		const next = options[(idx + delta + options.length) % options.length] ?? "";
		this.applyModelToDraft(next);
	}

	private cycleThinking(delta: -1 | 1): void {
		const supported = this.getSupportedThinkingForDraft();
		if (supported.length === 0) return;
		const idx = supported.indexOf(this.draft.thinking);
		const baseIdx = idx >= 0 ? idx : 0;
		this.draft.thinking = supported[(baseIdx + delta + supported.length) % supported.length]!;
		this.formNote = undefined;
	}

	private handleFormInput(data: string, ch: string | undefined): void {
		if (this.editConfirmDelete) {
			if (ch === "y" || ch === "Y" || matchesKey(data, "enter") || data === "\r") {
				this.editConfirmDelete = false;
				if (this.editingOriginalName) {
					this.executeDelete(this.editingOriginalName, this.editingOriginalScope);
				}
				return;
			}
			if (ch === "n" || ch === "N" || matchesKey(data, "escape")) {
				this.editConfirmDelete = false;
				return;
			}
			return;
		}
		if (matchesKey(data, "ctrl+s")) {
			this.saveDraft();
			return;
		}
		if (matchesKey(data, "escape")) {
			this.editConfirmDelete = false;
			this.formError = undefined;
			this.formNote = undefined;
			if (this.returnCreateCallbacks) {
				this.close();
				return;
			}
			this.view = "list";
			return;
		}
		if (matchesKey(data, "tab")) {
			this.moveFormField(1);
			return;
		}
		if (matchesKey(data, "shift+tab")) {
			this.moveFormField(-1);
			return;
		}
		if (matchesKey(data, "down") || matchesKey(data, "ctrl+n")) {
			this.moveFormField(1);
			return;
		}
		if (matchesKey(data, "up") || matchesKey(data, "ctrl+p")) {
			this.moveFormField(-1);
			return;
		}

		// Text input on Name field
		if (this.formField === "name") {
			if (matchesKey(data, "enter") || data === "\r") {
				this.moveFormField(1);
				return;
			}
			const pasted = extractBracketedPasteText(data);
			if (pasted !== undefined) {
				const clean = pasted.replace(/\s+/g, "-").toLowerCase();
				if (clean) {
					this.draft.name += clean;
					this.formError = undefined;
				}
				return;
			}
			if (
				matchesKey(data, "ctrl+backspace") ||
				matchesKey(data, "ctrl+w") ||
				data === "\x08" ||
				data === "\x17"
			) {
				const cut = findPrevWordBoundary(this.draft.name, this.draft.name.length);
				this.draft.name = this.draft.name.slice(0, cut);
				this.formError = undefined;
				return;
			}
			if (matchesKey(data, "backspace") || data === "\x7f") {
				this.draft.name = this.draft.name.slice(
					0,
					prevCodePointIndex(this.draft.name, this.draft.name.length),
				);
				this.formError = undefined;
				return;
			}
			if (matchesKey(data, "ctrl+u")) {
				this.draft.name = "";
				this.formError = undefined;
				return;
			}
			if (ch !== undefined) {
				this.draft.name += ch;
				this.formError = undefined;
			}
			return;
		}

		// Multiline text input on System Prompt box
		if (this.formField === "systemPrompt") {
			const cur = this.draft.systemPrompt ?? "";
			if (
				matchesKey(data, "enter") ||
				matchesKey(data, "shift+enter") ||
				matchesKey(data, "ctrl+j") ||
				data === "\r" ||
				data === "\n"
			) {
				this.draft.systemPrompt = `${cur}\n`;
				return;
			}
			const pasted = extractBracketedPasteText(data);
			if (pasted !== undefined) {
				const clean = pasted.replace(/\r\n?/g, "\n");
				if (clean) {
					this.draft.systemPrompt = cur + clean;
				}
				return;
			}
			if (
				matchesKey(data, "ctrl+backspace") ||
				matchesKey(data, "ctrl+w") ||
				data === "\x08" ||
				data === "\x17"
			) {
				const cut = findPrevWordBoundary(cur, cur.length);
				this.draft.systemPrompt = cur.slice(0, cut);
				return;
			}
			if (matchesKey(data, "backspace") || data === "\x7f") {
				this.draft.systemPrompt = cur.slice(0, prevCodePointIndex(cur, cur.length));
				return;
			}
			if (matchesKey(data, "ctrl+u")) {
				this.draft.systemPrompt = "";
				return;
			}
			if (ch !== undefined) {
				this.draft.systemPrompt = cur + ch;
			}
			return;
		}

		// Non-text fields support j/k vertical navigation too
		if (ch === "j") {
			this.moveFormField(1);
			return;
		}
		if (ch === "k") {
			this.moveFormField(-1);
			return;
		}

		if (this.formField === "scope") {
			if (
				matchesKey(data, "left") ||
				matchesKey(data, "right") ||
				ch === "h" ||
				ch === "l" ||
				ch === " " ||
				matchesKey(data, "enter") ||
				data === "\r"
			) {
				const hasProject = Boolean(this.deps.store.getScopePaths().projectPath);
				if (hasProject) {
					this.draft.scope = this.draft.scope === "project" ? "global" : "project";
				} else {
					this.draft.scope = "global";
				}
			}
			return;
		}

		if (this.formField === "model") {
			if (matchesKey(data, "left") || ch === "h") {
				this.cycleModel(-1);
				return;
			}
			if (matchesKey(data, "right") || ch === "l") {
				this.cycleModel(1);
				return;
			}
			if (matchesKey(data, "enter") || data === "\r" || ch === " ") {
				this.openPicker("model");
			}
			return;
		}

		if (this.formField === "thinking") {
			if (matchesKey(data, "left") || ch === "h") {
				this.cycleThinking(-1);
				return;
			}
			if (matchesKey(data, "right") || ch === "l" || ch === " " || matchesKey(data, "enter") || data === "\r") {
				this.cycleThinking(1);
			}
			return;
		}

		if (this.formField === "skills") {
			if (matchesKey(data, "enter") || data === "\r" || ch === " ") {
				this.openPicker("skills");
			}
			return;
		}

		if (this.formField === "tools") {
			if (matchesKey(data, "enter") || data === "\r" || ch === " ") {
				this.openPicker("tools");
			}
			return;
		}

		if (this.formField === "mcpServers") {
			if (matchesKey(data, "enter") || data === "\r" || ch === " ") {
				this.openPicker("mcp");
			}
			return;
		}

		if (this.formField === "actions") {
			const btnCount = this.editingOriginalName ? 3 : 2;
			if (matchesKey(data, "left") || ch === "h") {
				this.actionBtnIdx = (this.actionBtnIdx - 1 + btnCount) % btnCount;
				return;
			}
			if (matchesKey(data, "right") || ch === "l") {
				this.actionBtnIdx = (this.actionBtnIdx + 1) % btnCount;
				return;
			}
			if (matchesKey(data, "enter") || data === "\r" || ch === " ") {
				if (this.actionBtnIdx === 0) {
					this.saveDraft();
				} else if (this.actionBtnIdx === 1) {
					this.view = "list";
				} else if (this.actionBtnIdx === 2 && this.editingOriginalName) {
					this.editConfirmDelete = true;
				}
			}
		}
	}

	private scrollSkillPreview(delta: number): void {
		this.skillPreviewScroll = Math.max(
			0,
			Math.min(this.lastSkillPreviewMaxScroll, this.skillPreviewScroll + delta),
		);
	}

	private handlePickerInput(data: string, ch: string | undefined): void {
		const rows = this.getPickerRows();

		// Skills picker adjacent preview focus & scrolling
		if (this.pickerKind === "skills") {
			if (matchesKey(data, "tab") || matchesKey(data, "shift+tab")) {
				if (this.splitPreviewVisible) {
					this.pickerFocus = this.pickerFocus === "list" ? "preview" : "list";
				}
				return;
			}
			const pageStep = Math.max(4, this.lastSkillPreviewViewportH - 2);
			if (this.splitPreviewVisible && matchesKey(data, "pageDown")) {
				this.scrollSkillPreview(pageStep);
				return;
			}
			if (this.splitPreviewVisible && matchesKey(data, "pageUp")) {
				this.scrollSkillPreview(-pageStep);
				return;
			}

			if (this.pickerFocus === "preview") {
				if (matchesKey(data, "escape") || matchesKey(data, "left") || ch === "h") {
					this.pickerFocus = "list";
					return;
				}
				if (ch === "j" || matchesKey(data, "down") || matchesKey(data, "ctrl+n")) {
					this.scrollSkillPreview(1);
					return;
				}
				if (ch === "k" || matchesKey(data, "up") || matchesKey(data, "ctrl+p")) {
					this.scrollSkillPreview(-1);
					return;
				}
				if (ch === "J" || matchesKey(data, "shift+down")) {
					this.scrollSkillPreview(pageStep);
					return;
				}
				if (ch === "K" || matchesKey(data, "shift+up")) {
					this.scrollSkillPreview(-pageStep);
					return;
				}
				if (matchesKey(data, "ctrl+d")) {
					this.scrollSkillPreview(Math.max(3, Math.floor(this.lastSkillPreviewViewportH / 2)));
					return;
				}
				if (matchesKey(data, "ctrl+u")) {
					this.scrollSkillPreview(-Math.max(3, Math.floor(this.lastSkillPreviewViewportH / 2)));
					return;
				}
				if (ch === "g" || matchesKey(data, "home")) {
					this.skillPreviewScroll = 0;
					return;
				}
				if (ch === "G" || matchesKey(data, "end")) {
					this.skillPreviewScroll = this.lastSkillPreviewMaxScroll;
					return;
				}
				if (ch === " ") {
					if (this.skillsSortMode === "group" && this.selectedSkillGroup !== undefined) {
						this.toggleSkillGroupCollapse(this.selectedSkillGroup, true);
					} else {
						const sel = rows[Math.min(this.pickerCursor, Math.max(0, rows.length - 1))];
						if (sel) this.cycleSkillPickerState(sel.id);
					}
					return;
				}
				if (matchesKey(data, "ctrl+g")) {
					const sel = rows[Math.min(this.pickerCursor, Math.max(0, rows.length - 1))];
					const targetGroup = this.selectedSkillGroup ?? sel?.group ?? "local";
					const groupIds = rows
						.filter((r) => (r.group ?? "local") === targetGroup)
						.map((r) => r.id);
					this.cycleSkillGroupIds(groupIds);
					return;
				}
				if (matchesKey(data, "enter") || data === "\r") {
					this.commitPicker();
					return;
				}
				return;
			}

			// Allow peeking down/up the adjacent skill preview without leaving search/list focus
			if (matchesKey(data, "shift+down")) {
				this.scrollSkillPreview(3);
				return;
			}
			if (matchesKey(data, "shift+up")) {
				this.scrollSkillPreview(-3);
				return;
			}
		}

		if (matchesKey(data, "escape")) {
			this.view = "form";
			return;
		}
		if (matchesKey(data, "down") || matchesKey(data, "ctrl+n")) {
			if (this.pickerKind === "skills") {
				this.moveSkillPickerCursor(rows, 1, true);
			} else if (rows.length > 0) {
				this.pickerCursor = (this.pickerCursor + 1) % rows.length;
			}
			return;
		}
		if (matchesKey(data, "up") || matchesKey(data, "ctrl+p")) {
			if (this.pickerKind === "skills") {
				this.moveSkillPickerCursor(rows, -1, true);
			} else if (rows.length > 0) {
				this.pickerCursor = (this.pickerCursor - 1 + rows.length) % rows.length;
			}
			return;
		}
		if (this.pickerKind === "skills" && this.skillsSortMode === "group" && !this.pickerQuery.trim()) {
			if (matchesKey(data, "left")) {
				const sel = rows[Math.min(this.pickerCursor, Math.max(0, rows.length - 1))];
				const targetGroup = this.selectedSkillGroup ?? sel?.group ?? "local";
				if (targetGroup && !this.collapsedSkillGroups.has(targetGroup)) {
					this.toggleSkillGroupCollapse(targetGroup, true);
				} else if (targetGroup) {
					this.selectedSkillGroup = targetGroup;
				}
				return;
			}
			if (matchesKey(data, "right") && this.selectedSkillGroup !== undefined) {
				if (this.collapsedSkillGroups.has(this.selectedSkillGroup)) {
					this.toggleSkillGroupCollapse(this.selectedSkillGroup, true);
				} else {
					this.moveSkillPickerCursor(rows, 1, false);
				}
				return;
			}
		}

		if (this.pickerKind === "model") {
			if (matchesKey(data, "enter") || data === "\r") {
				const sel = rows[Math.min(this.pickerCursor, Math.max(0, rows.length - 1))];
				if (sel) {
					this.applyModelToDraft(sel.id);
				}
				this.view = "form";
				this.formField = "thinking";
				return;
			}
		} else {
			// Multi-select pickers: Space toggles/cycles row (or folds focused skill group), Ctrl+A cycles all visible, Enter applies
			if (ch === " ") {
				if (this.pickerKind === "skills") {
					if (this.skillsSortMode === "group" && this.selectedSkillGroup !== undefined) {
						this.toggleSkillGroupCollapse(this.selectedSkillGroup, true);
					} else {
						const sel = rows[Math.min(this.pickerCursor, Math.max(0, rows.length - 1))];
						if (sel) this.cycleSkillPickerState(sel.id);
					}
				} else {
					const sel = rows[Math.min(this.pickerCursor, Math.max(0, rows.length - 1))];
					if (sel) {
						if (this.pickerSelected.has(sel.id)) this.pickerSelected.delete(sel.id);
						else this.pickerSelected.add(sel.id);
					}
				}
				return;
			}
			if (this.pickerKind === "skills" && matchesKey(data, "ctrl+e")) {
				if (this.skillsSortMode === "group") {
					this.toggleAllSkillGroupsCollapse(rows);
				}
				return;
			}
			if (this.pickerKind === "skills" && matchesKey(data, "ctrl+g")) {
				const sel = rows[Math.min(this.pickerCursor, Math.max(0, rows.length - 1))];
				const targetGroup = this.selectedSkillGroup ?? sel?.group;
				if (targetGroup) {
					const groupIds = rows
						.filter((r) => (r.group ?? "local") === targetGroup)
						.map((r) => r.id);
					this.cycleSkillGroupIds(groupIds);
				}
				return;
			}
			if (this.pickerKind === "skills" && matchesKey(data, "ctrl+s")) {
				this.skillsSortMode = this.skillsSortMode === "group" ? "alpha" : "group";
				this.selectedSkillGroup = undefined;
				this.pickerCursor = 0;
				this.pickerScroll = 0;
				return;
			}
			if (matchesKey(data, "ctrl+a")) {
				if (this.pickerKind === "skills") {
					this.cycleSkillGroupIds(rows.map((r) => r.id));
				} else {
					const allChecked = rows.length > 0 && rows.every((r) => this.pickerSelected.has(r.id));
					for (const r of rows) {
						if (allChecked) this.pickerSelected.delete(r.id);
						else this.pickerSelected.add(r.id);
					}
				}
				return;
			}
			if (matchesKey(data, "enter") || data === "\r") {
				this.commitPicker();
				return;
			}
		}

		// Filter query editing
		const pasted = extractBracketedPasteText(data);
		if (pasted !== undefined) {
			const clean = pasted.replace(/\n+/g, " ").trim();
			if (clean) {
				this.pickerQuery += clean;
				this.pickerCursor = 0;
				this.selectedSkillGroup = undefined;
			}
			return;
		}
		if (
			matchesKey(data, "ctrl+backspace") ||
			matchesKey(data, "ctrl+w") ||
			data === "\x08" ||
			data === "\x17"
		) {
			const cut = findPrevWordBoundary(this.pickerQuery, this.pickerQuery.length);
			this.pickerQuery = this.pickerQuery.slice(0, cut);
			this.pickerCursor = 0;
			this.selectedSkillGroup = undefined;
			return;
		}
		if (matchesKey(data, "backspace") || data === "\x7f") {
			this.pickerQuery = this.pickerQuery.slice(
				0,
				prevCodePointIndex(this.pickerQuery, this.pickerQuery.length),
			);
			this.pickerCursor = 0;
			this.selectedSkillGroup = undefined;
			return;
		}
		if (matchesKey(data, "ctrl+u")) {
			this.pickerQuery = "";
			this.pickerCursor = 0;
			this.selectedSkillGroup = undefined;
			return;
		}
		if (ch !== undefined) {
			this.pickerQuery += ch;
			this.pickerCursor = 0;
			this.selectedSkillGroup = undefined;
		}
	}

	// ── Mouse Handling ───────────────────────────────────────────────────────

	handleMouse(event: TuiMouseEvent): TuiMouseEventResult {
		if (!this.openFlag) return { handled: false, render: false };

		if (event.type === "wheel") {
			const delta: -1 | 1 = (event.wheelDelta ?? 0) > 0 ? 1 : -1;
			if (this.view === "list") {
				const presets = this.deps.store.getAll();
				if (presets.length > 0) {
					this.listCursor = Math.max(0, Math.min(presets.length - 1, this.listCursor + delta));
				}
				return { handled: true, render: true };
			}
			if (this.view === "form") {
				if (this.lastFormMaxScroll > 0) {
					this.formScroll = Math.max(0, Math.min(this.lastFormMaxScroll, this.formScroll + delta * 2));
				} else {
					this.moveFormField(delta);
				}
				return { handled: true, render: true };
			}
			if (
				this.view === "picker" &&
				this.pickerKind === "skills" &&
				this.previewBounds &&
				event.x >= this.previewBounds.x &&
				event.x < this.previewBounds.x + this.previewBounds.width &&
				event.y >= this.previewBounds.y &&
				event.y < this.previewBounds.y + this.previewBounds.height
			) {
				this.scrollSkillPreview(delta * 3);
				return { handled: true, render: true };
			}
			const rows = this.getPickerRows();
			if (this.pickerKind === "skills") {
				this.moveSkillPickerCursor(rows, delta, false);
			} else if (rows.length > 0) {
				this.pickerCursor = Math.max(0, Math.min(rows.length - 1, this.pickerCursor + delta));
			}
			return { handled: true, render: true };
		}

		if (event.type !== "click" || event.button !== "left") {
			return { handled: true, render: false };
		}

		// Check hit regions inside modal first
		for (let i = this.hitRegions.length - 1; i >= 0; i--) {
			const r = this.hitRegions[i]!;
			if (
				event.x >= r.x &&
				event.x < r.x + r.width &&
				event.y >= r.y &&
				event.y < r.y + r.height
			) {
				r.onClick();
				return { handled: true, render: true };
			}
		}

		// Clicking outside the modal closes it cleanly
		if (this.modalBounds) {
			const b = this.modalBounds;
			const inside =
				event.x >= b.x &&
				event.x < b.x + b.width &&
				event.y >= b.y &&
				event.y < b.y + b.height;
			if (!inside) {
				this.close();
				return { handled: true, render: true };
			}
		}

		return { handled: true, render: false };
	}

	// ── Rendering ────────────────────────────────────────────────────────────

	composite(screen: string[], totalWidth: number, termHeight: number, cursorVisible = true): void {
		if (!this.openFlag) return;
		this.cursorVisible = cursorVisible;
		this.hitRegions = [];

		// Split-pane Skills picker with full adjacent SKILL.md preview on terminals >= 88 cols
		if (this.view === "picker" && this.pickerKind === "skills" && totalWidth >= 88) {
			const items = this.getPickerRows();
			const modalW = Math.max(
				84,
				Math.min(totalWidth - 4, Math.min(156, Math.max(104, Math.floor(totalWidth * 0.92)))),
			);
			const modalH = Math.max(
				14,
				Math.min(termHeight - 4, Math.max(20, Math.floor(termHeight * 0.84))),
			);
			const leftW = Math.max(36, Math.min(48, Math.round(modalW * 0.37)));
			const rightW = Math.max(36, modalW - leftW - 1);
			const startRow = Math.max(1, Math.floor((termHeight - modalH) / 2));
			const startCol = Math.max(2, Math.floor((totalWidth - modalW) / 2));
			const bodyH = Math.max(4, modalH - 2);
			const rightStartX = startCol + leftW + 1;

			this.modalBounds = { x: startCol, y: startRow, width: modalW, height: modalH };
			this.previewBounds = { x: rightStartX, y: startRow, width: rightW, height: modalH };
			this.splitPreviewVisible = true;

			// Base pane focus hit regions (registered first so interactive rows take priority)
			this.hitRegions.push(
				{
					x: startCol,
					y: startRow,
					width: leftW,
					height: modalH,
					onClick: () => {
						this.pickerFocus = "list";
					},
				},
				{
					x: rightStartX,
					y: startRow,
					width: rightW,
					height: modalH,
					onClick: () => {
						this.pickerFocus = "preview";
					},
				},
			);

			const leftBody = this.renderPickerBody(
				leftW - 2,
				bodyH,
				startCol + 1,
				startRow + 1,
				items,
				true,
			);
			const selectedSkill =
				items.length > 0 && !(this.skillsSortMode === "group" && this.selectedSkillGroup !== undefined)
					? items[Math.max(0, Math.min(this.pickerCursor, items.length - 1))]
					: undefined;
			const leftBox = renderBoxPane({
				title: "Preset · Skills",
				rightLabel: this.pickerFocus === "list" ? "Space · Tab" : "Tab list",
				width: leftW,
				height: modalH,
				focused: this.pickerFocus === "list",
				lines: leftBody,
			});
			const rightBox = this.renderSkillPreviewBox(
				selectedSkill,
				items,
				rightStartX,
				startRow,
				rightW,
				modalH,
			);
			const combined = joinColumns(leftBox, rightBox, leftW, rightW, 1);

			for (let i = 0; i < combined.length; i++) {
				const r = startRow + i;
				if (r >= 0 && r < screen.length) {
					screen[r] = compositeTuiLine(screen[r]!, combined[i]!, startCol, modalW, totalWidth);
				}
			}
			return;
		}

		this.previewBounds = undefined;
		this.splitPreviewVisible = false;
		if (this.pickerFocus !== "list") this.pickerFocus = "list";
		const modalW = Math.max(24, Math.min(totalWidth - 2, Math.max(34, Math.min(totalWidth - 4, 92))));
		const pickerItems = this.view === "picker" ? this.getPickerRows() : undefined;
		let targetH: number;
		if (this.view === "apply-confirm" && this.applyConfirmPreset && this.applyConfirmImpact) {
			const confirmTargetH = Math.min(20, Math.max(11, 8 + this.applyConfirmImpact.changedFields.length + this.applyConfirmImpact.cacheReasons.length));
			const maxConfirmH = termHeight - 4 >= 8 ? termHeight - 4 : Math.max(6, termHeight - 2);
			const confirmH = Math.max(6, Math.min(maxConfirmH, confirmTargetH));
			const confirmRow = Math.max(1, Math.floor((termHeight - confirmH) / 2));
			const confirmCol = Math.max(1, Math.floor((totalWidth - modalW) / 2));
			this.modalBounds = { x: confirmCol, y: confirmRow, width: modalW, height: confirmH };
			const box = renderApplyPresetConfirmBox(
				this.applyConfirmPreset,
				this.applyConfirmImpact,
				modalW,
				confirmH,
			);
			for (let i = 0; i < box.length; i++) {
				const r = confirmRow + i;
				if (r >= 0 && r < screen.length) {
					screen[r] = compositeTuiLine(screen[r]!, box[i]!, confirmCol, modalW, totalWidth);
				}
			}
			return;
		}
		if (this.view === "form") {
			targetH = 24;
		} else if (this.view === "list") {
			const count = this.deps.store.getAll().length;
			targetH = count === 0 ? 11 : Math.min(24, Math.max(12, count + 8));
		} else {
			const count = pickerItems?.length ?? 0;
			const extra = this.pickerKind === "skills" && this.skillsSortMode === "group" ? 9 : 6;
			targetH = Math.min(24, Math.max(11, count + extra));
		}
		const maxModalH = termHeight - 4 >= 8 ? termHeight - 4 : Math.max(6, termHeight - 2);
		const modalH = Math.max(6, Math.min(maxModalH, targetH));
		const startRow = Math.max(1, Math.floor((termHeight - modalH) / 2));
		const startCol = Math.max(1, Math.floor((totalWidth - modalW) / 2));
		const innerW = modalW - 2;
		const bodyH = Math.max(4, modalH - 2);
		const bodyOriginX = startCol + 1;
		const bodyOriginY = startRow + 1;

		this.modalBounds = { x: startCol, y: startRow, width: modalW, height: modalH };

		let title = "Subagent Presets";
		let rightLabel = "Esc";
		let bodyLines: string[];

		if (this.view === "list") {
			const hasApplied = Boolean(this.deps.getAppliedPresetName?.());
			rightLabel = this.deps.onApplyPresetInPlace
				? hasApplied
					? "a apply · R revert · n new · d del · Esc"
					: "a apply · n new · d del · Esc"
				: "n new · d del · Esc";
			bodyLines = this.renderListBody(innerW, bodyH, bodyOriginX, bodyOriginY);
		} else if (this.view === "form") {
			title = this.editingOriginalName
				? `Edit Preset · @${this.editingOriginalName}`
				: "New Preset";
			rightLabel = "Ctrl+S save · Esc";
			bodyLines = this.renderFormBody(innerW, bodyH, bodyOriginX, bodyOriginY);
		} else {
			const kindLabel =
				this.pickerKind === "model"
					? "Model"
					: this.pickerKind === "skills"
						? "Skills"
						: this.pickerKind === "tools"
							? "Tools"
							: "MCP Servers";
			title = `Preset · ${kindLabel}`;
			rightLabel =
				this.pickerKind === "model"
					? "Enter · Esc"
					: "Space · Enter · Esc";
			bodyLines = this.renderPickerBody(innerW, bodyH, bodyOriginX, bodyOriginY, pickerItems, false);
		}

		const box = renderBoxPane({
			title,
			rightLabel,
			width: modalW,
			height: modalH,
			focused: true,
			lines: bodyLines,
		});

		for (let i = 0; i < box.length; i++) {
			const r = startRow + i;
			if (r >= 0 && r < screen.length) {
				screen[r] = compositeTuiLine(screen[r]!, box[i]!, startCol, modalW, totalWidth);
			}
		}
	}

	private renderListBody(
		innerW: number,
		bodyH: number,
		originX: number,
		originY: number,
	): string[] {
		const g = getGlyphs();
		const presets = this.deps.store.getAll();
		const rows: string[] = [];

		// Row 0: Action toolbar (clean text actions without bracket clutter)
		const newBtn = "+ New (n)";
		const editBtn = "Edit (Enter)";
		const delBtn = "Delete (d)";
		const countInfo = `${presets.length} preset${presets.length === 1 ? "" : "s"}`;

		const rightBar = `${paint(countInfo, PALETTE.inkMuted)} `;
		const rightWidth = countInfo.length + 1;
		const maxToolbarX = originX + innerW - rightWidth;
		const pushToolbarHit = (x: number, width: number, onClick: () => void): void => {
			const clampedW = Math.min(width, maxToolbarX - x);
			if (clampedW > 0) {
				this.hitRegions.push({ x, y: originY, width: clampedW, height: 1, onClick });
			}
		};

		let leftBar = ` ${paint(newBtn, PALETTE.success, PALETTE.bold)}`;
		pushToolbarHit(originX + 1, newBtn.length, () => this.startCreateForm());

		if (presets.length > 0) {
			const sep = paint(" · ", PALETTE.border);
			const editX = originX + 1 + newBtn.length + 3;
			leftBar += `${sep}${paint(editBtn, PALETTE.info, PALETTE.bold)}`;
			pushToolbarHit(editX, editBtn.length, () => {
				const cur = presets[this.listCursor];
				if (cur) this.startEditForm(cur);
			});
			const delX = editX + editBtn.length + 3;
			leftBar += `${sep}${paint(delBtn, PALETTE.danger)}`;
			pushToolbarHit(delX, delBtn.length, () => {
				const cur = presets[this.listCursor];
				if (cur) this.confirmDeleteName = cur.name;
			});
			if (this.deps.onApplyPresetInPlace) {
				const applyBtn = "[a] Apply in-place";
				const applyX = delX + delBtn.length + 3;
				leftBar += `${sep}${paint(applyBtn, PALETTE.accent, PALETTE.bold)}`;
				pushToolbarHit(applyX, applyBtn.length, () => {
					const cur = presets[this.listCursor];
					if (cur) this.openApplyConfirm(cur);
				});
			}
		}
		rows.push(fillRow(leftBar, rightBar, innerW));
		rows.push(paint("─".repeat(innerW), PALETTE.border));

		// Reserve footer preview (3 lines + divider) if enough height
		const footerLines = bodyH >= 10 ? 4 : 2;
		const listH = Math.max(2, bodyH - rows.length - footerLines);

		if (presets.length === 0) {
			rows.push("");
			rows.push(
				padRight(
					`  ${paint("No subagent presets configured yet.", PALETTE.ink, PALETTE.bold)}`,
					innerW,
				),
			);
			rows.push(
				padRight(
					`  ${paint("Press n to create a reusable @name subagent preset.", PALETTE.inkMuted)}`,
					innerW,
				),
			);
			while (rows.length < bodyH) rows.push("");
			return rows.slice(0, bodyH);
		}

		const clampedCursor = Math.max(0, Math.min(this.listCursor, presets.length - 1));
		this.listCursor = clampedCursor;
		if (clampedCursor < this.listScroll) this.listScroll = clampedCursor;
		if (clampedCursor >= this.listScroll + listH) this.listScroll = clampedCursor - listH + 1;
		this.listScroll = Math.max(0, Math.min(this.listScroll, Math.max(0, presets.length - listH)));

		const appliedPresetName = this.deps.getAppliedPresetName?.();
		const visibleCount = Math.min(listH, presets.length - this.listScroll);
		for (let i = 0; i < visibleCount; i++) {
			const idx = this.listScroll + i;
			const p = presets[idx]!;
			const isSel = idx === clampedCursor;
			const isApplied = Boolean(appliedPresetName && appliedPresetName === p.name);
			const rowY = originY + rows.length;
			const scopeTag = p.scope === "global" ? "glob" : "proj";
			const modelDisp = p.model || "inherit";
			const counts: string[] = [];
			if (p.skills.length > 0) counts.push(`${p.skills.length}s`);
			if ((p.visibleSkills?.length ?? 0) > 0) counts.push(`${p.visibleSkills!.length}v`);
			if (p.tools.length > 0) counts.push(`${p.tools.length}t`);
			if (p.mcpServers.length > 0) counts.push(`${p.mcpServers.length}mcp`);
			if (p.systemPrompt?.trim()) counts.push("prompt");
			const rightMeta = `${modelDisp} (${p.thinking})${counts.length ? ` · ${counts.join(" ")}` : ""} `;

			if (isSel) {
				const leftText = `  @${p.name} · ${scopeTag}${isApplied ? " [active]" : ""}`;
				const budget = Math.max(8, innerW - visibleWidth(leftText) - 2);
				const rightFit = truncateToWidth(rightMeta, budget, "…");
				rows.push(paintSelectedRow(fillRow(leftText, rightFit, innerW)));
			} else {
				const activeTag = isApplied ? ` ${paint("[active]", PALETTE.success)}` : "";
				const leftText = `  ${paint(`@${p.name}`, PALETTE.magenta, PALETTE.bold)} ${paint(`· ${scopeTag}`, PALETTE.inkMuted)}${activeTag}`;
				const budget = Math.max(8, innerW - visibleWidth(leftText) - 2);
				const rightFit = paint(truncateToWidth(rightMeta, budget, "…"), PALETTE.inkMuted);
				rows.push(fillRow(leftText, rightFit, innerW));
			}

			this.hitRegions.push({
				x: originX,
				y: rowY,
				width: innerW,
				height: 1,
				onClick: () => {
					if (this.listCursor === idx) {
						this.startEditForm(p);
					} else {
						this.listCursor = idx;
						this.confirmDeleteName = undefined;
					}
				},
			});
		}

		while (rows.length < bodyH - footerLines) rows.push("");
		rows.push(paint("─".repeat(innerW), PALETTE.border));

		const selected = presets[clampedCursor]!;
		if (this.confirmDeleteName) {
			const confirmY = originY + rows.length;
			const yesLabel = " Delete (y) ";
			const noLabel = " Cancel (n) ";
			const prefix = ` ${paint(`Delete @${this.confirmDeleteName}?`, PALETTE.danger, PALETTE.bold)}  `;
			const yesX = originX + visibleWidth(prefix);
			const noX = yesX + yesLabel.length + 2;
			rows.push(
				padRight(
					`${prefix}${PALETTE.inverse}${PALETTE.danger}${PALETTE.bold}${yesLabel}${PALETTE.reset}  ${paint(noLabel, PALETTE.inkMuted)}`,
					innerW,
				),
			);
			this.hitRegions.push({
				x: yesX,
				y: confirmY,
				width: yesLabel.length,
				height: 1,
				onClick: () => {
					const target = this.deps.store.getByName(this.confirmDeleteName!);
					this.executeDelete(this.confirmDeleteName!, target?.scope);
				},
			});
			this.hitRegions.push({
				x: noX,
				y: confirmY,
				width: noLabel.length,
				height: 1,
				onClick: () => {
					this.confirmDeleteName = undefined;
				},
			});
		} else if (footerLines >= 4) {
			rows.push(
				padRight(
					` ${paint("Model:", PALETTE.accent, PALETTE.bold)} ${paint(selected.model || "(inherit parent)", PALETTE.ink)}   ${paint("Thinking:", PALETTE.accent, PALETTE.bold)} ${paint(selected.thinking, PALETTE.info, PALETTE.bold)}`,
					innerW,
				),
			);
			rows.push(
				padRight(
					` ${paint("Skills:", PALETTE.inkMuted)} ${paint(summarizeList(selected.skills, "none", 4), PALETTE.ink)}   ${paint("Tools:", PALETTE.inkMuted)} ${paint(summarizeList(selected.tools, "all (unrestricted)", 4), PALETTE.ink)}`,
					innerW,
				),
			);
			const promptPreview = selected.systemPrompt?.trim()
				? selected.systemPrompt.trim().replace(/\s+/g, " ")
				: "";
			const mcpPart = ` ${paint("MCP:", PALETTE.inkMuted)} ${paint(summarizeList(selected.mcpServers, "none", 3), PALETTE.ink)}`;
			const promptPart = promptPreview
				? `   ${paint("Prompt:", PALETTE.inkMuted)} ${paint(truncateToWidth(promptPreview, Math.max(10, innerW - visibleWidth(mcpPart) - 12), "…"), PALETTE.ink)}`
				: "";
			rows.push(padRight(`${mcpPart}${promptPart}`, innerW));
		} else {
			rows.push(
				padRight(
					` ${paint(`@${selected.name}`, PALETTE.magenta, PALETTE.bold)} · ${selected.model || "inherit"} (${selected.thinking})`,
					innerW,
				),
			);
		}

		while (rows.length < bodyH) rows.push("");
		return rows.slice(0, bodyH);
	}

	private renderFormBody(
		innerW: number,
		bodyH: number,
		originX: number,
		originY: number,
	): string[] {
		const g = getGlyphs();
		const rows: string[] = [];
		const deferredHits: Array<{
			rowStart: number;
			rowSpan: number;
			x: number;
			width: number;
			onClick: () => void;
		}> = [];
		let focusStartRow = 0;
		let focusEndRow = 0;
		const supportedThinking = this.getSupportedThinkingForDraft();
		const selectedModelOpt = this.findModelOption(this.draft.model);

		const addFieldRow = (
			field: FormField,
			label: string,
			valueRendered: string,
			hint: string,
			onClick?: () => void,
		) => {
			const isFocused = this.formField === field;
			const rowIdx = rows.length;
			if (isFocused) {
				focusStartRow = rowIdx;
				focusEndRow = rowIdx;
			}
			const prefix = isFocused
				? ` ${paint(label.padEnd(11), PALETTE.accent, PALETTE.bold)}  `
				: ` ${paint(label.padEnd(11), PALETTE.inkMuted)}  `;
			const hintStr = hint && innerW >= 50 ? `${paint(hint, PALETTE.inkMuted)} ` : "";
			const line = fillRow(`${prefix}${valueRendered}`, hintStr, innerW);
			rows.push(line);
			if (onClick) {
				deferredHits.push({
					rowStart: rowIdx,
					rowSpan: 1,
					x: originX,
					width: innerW,
					onClick,
				});
			}
		};

		// 1. Name
		const isNameFocused = this.formField === "name";
		const nameVal = `${paint("@", PALETTE.magenta, this.draft.name ? PALETTE.bold : "")}${renderInputText(
			this.draft.name,
			"slug (e.g. reviewer, fast-scout)",
			isNameFocused,
			this.cursorVisible,
			PALETTE.ink,
			true,
		)}`;
		addFieldRow("name", "Name", nameVal, "a-z 0-9 - _", () => {
			this.formField = "name";
		});

		// 2. Scope
		const hasProject = Boolean(this.deps.store.getScopePaths().projectPath);
		const projPill =
			this.draft.scope === "project"
				? `${PALETTE.inverse}${PALETTE.bold} project ${PALETTE.reset}`
				: paint(" project ", PALETTE.inkMuted);
		const globPill =
			this.draft.scope === "global"
				? `${PALETTE.inverse}${PALETTE.bold} global ${PALETTE.reset}`
				: paint(" global ", PALETTE.inkMuted);
		addFieldRow(
			"scope",
			"Scope",
			`${projPill} ${globPill}`,
			hasProject ? "Space/←→ toggle" : "global only (no cwd)",
			() => {
				this.formField = "scope";
				if (hasProject) {
					this.draft.scope = this.draft.scope === "project" ? "global" : "project";
				}
			},
		);

		// 3. Model
		const modelText = this.draft.model
			? paint(this.draft.model, PALETTE.info, PALETTE.bold)
			: paint("(inherit parent model)", PALETTE.inkMuted);
		const modelRangeHint = selectedModelOpt
			? `${formatThinkingRange(selectedModelOpt.supportedThinkingLevels)} · Enter pick`
			: "←→ cycle · Enter pick/type";
		addFieldRow("model", "Model", modelText, modelRangeHint, () => {
			this.formField = "model";
			this.openPicker("model");
		});

		// 4. Thinking (inline clickable pills for supported levels only)
		const thinkingRowIdx = rows.length;
		const isThinkingFocused = this.formField === "thinking";
		if (isThinkingFocused) {
			focusStartRow = thinkingRowIdx;
			focusEndRow = thinkingRowIdx;
		}
		const thinkingPrefix = isThinkingFocused
			? ` ${paint("Thinking".padEnd(11), PALETTE.accent, PALETTE.bold)}  `
			: ` ${paint("Thinking".padEnd(11), PALETTE.inkMuted)}  `;
		const prefixW = visibleWidth(thinkingPrefix);
		const visibleLevels = supportedThinking.includes(this.draft.thinking)
			? supportedThinking
			: [...supportedThinking, this.draft.thinking];
		const fullPillsW =
			visibleLevels.reduce((sum, lvl) => sum + lvl.length + 2, 0) +
			Math.max(0, visibleLevels.length - 1);
		const hintRaw = "←→ cycle ";
		const availPillsW = Math.max(8, innerW - prefixW - 1);
		const tightPills = fullPillsW > availPillsW;
		const showCycleHint = !tightPills && prefixW + fullPillsW + 1 + hintRaw.length <= innerW;
		const maxPillEndX = originX + (showCycleHint ? innerW - hintRaw.length - 1 : innerW);
		let pillX = originX + prefixW;
		const pillParts: string[] = [];
		for (const lvl of visibleLevels) {
			const isActive = this.draft.thinking === lvl;
			const rawPill = tightPills ? lvl : ` ${lvl} `;
			const styled = isActive
				? `${PALETTE.inverse}${PALETTE.bold}${rawPill}${PALETTE.reset}`
				: paint(rawPill, PALETTE.inkMuted);
			pillParts.push(styled);
			const clickX = pillX;
			const hitW = Math.min(rawPill.length, maxPillEndX - clickX);
			if (hitW > 0) {
				deferredHits.push({
					rowStart: thinkingRowIdx,
					rowSpan: 1,
					x: clickX,
					width: hitW,
					onClick: () => {
						this.formField = "thinking";
						this.draft.thinking = lvl;
						this.formNote = undefined;
					},
				});
			}
			pillX += rawPill.length + 1;
		}
		rows.push(
			fillRow(
				`${thinkingPrefix}${pillParts.join(" ")}`,
				showCycleHint ? paint(hintRaw, PALETTE.inkMuted) : "",
				innerW,
			),
		);

		// 5. Skills
		const skillAvail = this.deps.getAvailableSkills().length;
		const onSkills = this.draft.skills;
		const visSkills = this.draft.visibleSkills ?? [];
		const skillStatParts: string[] = [];
		if (onSkills.length > 0) {
			skillStatParts.push(paint(`● ${onSkills.length} on`, PALETTE.success, PALETTE.bold));
		}
		if (visSkills.length > 0) {
			skillStatParts.push(paint(`${g.modelOff} ${visSkills.length} visible`, PALETTE.accent, PALETTE.bold));
		}
		const combinedSkillNames = [...onSkills, ...visSkills];
		const skillsVal =
			skillStatParts.length > 0
				? `${skillStatParts.join(paint(" · ", PALETTE.border))} ${paint(`(${summarizeList(combinedSkillNames, "", 3)})`, PALETTE.inkMuted)}`
				: paint(`none (${skillAvail} available)`, PALETTE.inkMuted);
		addFieldRow("skills", "Skills", skillsVal, "Enter pick", () => {
			this.formField = "skills";
			this.openPicker("skills");
		});

		// 6. Tools
		const toolAvail = this.deps.getAvailableTools().length;
		const toolsVal =
			this.draft.tools.length > 0
				? `${paint(`${this.draft.tools.length} selected`, PALETTE.success, PALETTE.bold)} ${paint(`(${summarizeList(this.draft.tools, "", 4)})`, PALETTE.inkMuted)}`
				: paint(`all / unrestricted (${toolAvail} discovered)`, PALETTE.inkMuted);
		addFieldRow("tools", "Tools", toolsVal, "Enter pick", () => {
			this.formField = "tools";
			this.openPicker("tools");
		});

		// 7. MCP Servers
		const mcpServers = this.deps.getAvailableMcpServers();
		const selectedMcpToolCount = this.draft.mcpServers.reduce((acc, name) => {
			const srv = mcpServers.find((s) => s.name === name);
			return acc + (srv?.tools.length ?? 0);
		}, 0);
		const mcpVal =
			this.draft.mcpServers.length > 0
				? `${paint(`${this.draft.mcpServers.length} selected`, PALETTE.success, PALETTE.bold)} ${paint(`(${summarizeList(this.draft.mcpServers, "", 3)}${selectedMcpToolCount > 0 ? ` · ${selectedMcpToolCount} ${selectedMcpToolCount === 1 ? "tool" : "tools"}` : ""})`, PALETTE.inkMuted)}`
				: paint(`none (${mcpServers.length} available)`, PALETTE.inkMuted);
		addFieldRow("mcpServers", "MCP", mcpVal, "Enter pick", () => {
			this.formField = "mcpServers";
			this.openPicker("mcp");
		});

		// 8. System Prompt bordered multiline input box
		const isPromptFocused = this.formField === "systemPrompt";
		const reservedBottom = 4; // spacer/banner + divider + actions
		const availForBox = Math.max(3, bodyH - rows.length - reservedBottom);
		const promptBoxH = Math.max(3, Math.min(8, availForBox));
		const promptBoxW = Math.max(20, innerW - 4);
		const promptInnerW = Math.max(8, promptBoxW - 2);
		const promptInnerH = Math.max(1, promptBoxH - 2);
		const rawPrompt = this.draft.systemPrompt ?? "";
		const promptCursor = isPromptFocused
			? `${CURSOR_MARKER}${this.cursorVisible ? `${PALETTE.inverse} ${PALETTE.reset}` : " "}`
			: "";
		let boxContentLines: string[];
		if (!rawPrompt) {
			boxContentLines = [
				` ${renderInputText("", "Optional system prompt for this subagent…", isPromptFocused, this.cursorVisible)}`,
			];
		} else {
			const wrapped = wrapSystemPromptLines(rawPrompt, Math.max(8, promptInnerW - 3));
			const visibleSlice = wrapped.slice(Math.max(0, wrapped.length - promptInnerH));
			boxContentLines = visibleSlice.map((ln, idx) => {
				const isLast = idx === visibleSlice.length - 1;
				return ` ${paint(ln, PALETTE.ink)}${isLast ? promptCursor : ""}`;
			});
		}
		const promptBox = renderBoxPane({
			title: "System Prompt",
			rightLabel: isPromptFocused ? "Enter newline · Tab next" : undefined,
			width: promptBoxW,
			height: promptBoxH,
			focused: isPromptFocused,
			lines: boxContentLines,
		});
		const promptBoxStartIdx = rows.length;
		for (const boxLine of promptBox) {
			rows.push(padRight(`  ${boxLine}`, innerW));
		}
		if (isPromptFocused) {
			focusStartRow = promptBoxStartIdx;
			focusEndRow = promptBoxStartIdx + promptBoxH - 1;
		}
		deferredHits.push({
			rowStart: promptBoxStartIdx,
			rowSpan: promptBoxH,
			x: originX + 2,
			width: promptBoxW,
			onClick: () => {
				this.formField = "systemPrompt";
			},
		});

		// Validation error or note banner
		if (this.formError) {
			rows.push(padRight(`  ${paint(`! ${this.formError}`, PALETTE.danger, PALETTE.bold)}`, innerW));
		} else if (this.formNote) {
			rows.push(padRight(`  ${paint(`${g.diamond} ${this.formNote}`, PALETTE.accent)}`, innerW));
		} else {
			const previewName = this.draft.name.trim() || "<name>";
			rows.push(
				padRight(
					`  ${paint(`Reference in prompts with @${previewName}`, PALETTE.inkMuted)}`,
					innerW,
				),
			);
		}

		rows.push(paint("─".repeat(innerW), PALETTE.border));

		// 8. Action buttons row (Save / Cancel / Delete or inline Delete confirmation)
		const actionsRowIdx = rows.length;
		const isActionsFocused = this.formField === "actions" || this.editConfirmDelete;
		if (isActionsFocused) {
			focusStartRow = Math.max(0, actionsRowIdx - 1);
			focusEndRow = actionsRowIdx;
		}

		if (this.editConfirmDelete && this.editingOriginalName) {
			const yesLabel = " Delete (y) ";
			const noLabel = " Cancel (n) ";
			const prefix = ` ${paint(`Delete @${this.editingOriginalName}?`, PALETTE.danger, PALETTE.bold)}  `;
			const yesX = originX + visibleWidth(prefix);
			const noX = yesX + yesLabel.length + 2;
			rows.push(
				padRight(
					`${prefix}${PALETTE.inverse}${PALETTE.danger}${PALETTE.bold}${yesLabel}${PALETTE.reset}  ${paint(noLabel, PALETTE.inkMuted)}`,
					innerW,
				),
			);
			deferredHits.push({
				rowStart: actionsRowIdx,
				rowSpan: 1,
				x: yesX,
				width: yesLabel.length,
				onClick: () => {
					this.editConfirmDelete = false;
					if (this.editingOriginalName) {
						this.executeDelete(this.editingOriginalName, this.editingOriginalScope);
					}
				},
			});
			deferredHits.push({
				rowStart: actionsRowIdx,
				rowSpan: 1,
				x: noX,
				width: noLabel.length,
				onClick: () => {
					this.editConfirmDelete = false;
				},
			});
		} else {
			const saveLabel = innerW < 42 ? " Save " : " Save (Ctrl+S) ";
			const cancelLabel = " Cancel ";
			const delLabel = " Delete ";

			const styleBtn = (label: string, idx: number, baseColor: string) =>
				isActionsFocused && this.actionBtnIdx === idx
					? `${PALETTE.inverse}${PALETTE.bold}${label}${PALETTE.reset}`
					: paint(label, baseColor, PALETTE.bold);

			const btnLead = " ";
			let btnX = originX + visibleWidth(btnLead);
			let btnLine = `${btnLead}${styleBtn(saveLabel, 0, PALETTE.success)}`;
			deferredHits.push({
				rowStart: actionsRowIdx,
				rowSpan: 1,
				x: btnX,
				width: saveLabel.length,
				onClick: () => this.saveDraft(),
			});
			btnX += saveLabel.length + 2;

			btnLine += `  ${styleBtn(cancelLabel, 1, PALETTE.inkMuted)}`;
			deferredHits.push({
				rowStart: actionsRowIdx,
				rowSpan: 1,
				x: btnX,
				width: cancelLabel.length,
				onClick: () => {
					this.editConfirmDelete = false;
					this.formError = undefined;
					this.view = "list";
				},
			});
			btnX += cancelLabel.length + 2;

			if (this.editingOriginalName) {
				btnLine += `  ${styleBtn(delLabel, 2, PALETTE.danger)}`;
				deferredHits.push({
					rowStart: actionsRowIdx,
					rowSpan: 1,
					x: btnX,
					width: delLabel.length,
					onClick: () => {
						if (this.editingOriginalName) {
							this.formField = "actions";
							this.actionBtnIdx = 2;
							this.editConfirmDelete = true;
						}
					},
				});
			}
			rows.push(padRight(btnLine, innerW));
		}

		// Scroll form body on short terminals so focused field stays visible and zero hit regions leak
		const maxScroll = Math.max(0, rows.length - bodyH);
		this.lastFormMaxScroll = maxScroll;
		if (maxScroll === 0) {
			this.formScroll = 0;
		} else {
			if (focusStartRow < this.formScroll) {
				this.formScroll = focusStartRow;
			} else if (focusEndRow >= this.formScroll + bodyH) {
				this.formScroll = focusEndRow - bodyH + 1;
			}
			this.formScroll = Math.max(0, Math.min(maxScroll, this.formScroll));
		}

		const visEnd = this.formScroll + bodyH;
		const maxRightX = originX + innerW;
		for (const h of deferredHits) {
			const clippedStart = Math.max(h.rowStart, this.formScroll);
			const clippedEnd = Math.min(h.rowStart + h.rowSpan, visEnd);
			if (clippedEnd <= clippedStart) continue;
			const hitW = Math.min(h.width, maxRightX - h.x);
			if (hitW <= 0) continue;
			this.hitRegions.push({
				x: h.x,
				y: originY + (clippedStart - this.formScroll),
				width: hitW,
				height: clippedEnd - clippedStart,
				onClick: h.onClick,
			});
		}

		const visibleRows = rows.slice(this.formScroll, visEnd);
		while (visibleRows.length < bodyH) visibleRows.push("");
		return visibleRows;
	}

	private renderSkillPreviewBox(
		item: PickerRowItem | undefined,
		allItems: readonly PickerRowItem[],
		originX: number,
		originY: number,
		width: number,
		height: number,
	): string[] {
		const innerW = Math.max(12, width - 2);
		const viewportH = Math.max(1, height - 2);
		const previewFocused = this.pickerFocus === "preview";
		const g = getGlyphs();

		if (this.skillsSortMode === "group" && this.selectedSkillGroup !== undefined) {
			const grpName = this.selectedSkillGroup;
			const grpKey = `group:${grpName}`;
			if (grpKey !== this.lastSkillPreviewKey) {
				this.lastSkillPreviewKey = grpKey;
				this.skillPreviewScroll = 0;
			}
			const grpItems = allItems.filter((it) => (it.group ?? "local") === grpName);
			const grpColor = grpItems[0]?.groupColor ?? resolveSkillGroupColor(grpName);
			const isCollapsed = !this.pickerQuery.trim() && this.collapsedSkillGroups.has(grpName);
			let onN = 0;
			let visN = 0;
			let offN = 0;
			for (const it of grpItems) {
				const st = this.getSkillPickerState(it.id);
				if (st === "on") onN++;
				else if (st === "visible") visN++;
				else offN++;
			}
			const lines: string[] = [
				`  ${paint("●", grpColor, PALETTE.bold)} ${paint(grpName, grpColor, PALETTE.bold)} ${paint(`(${grpItems.length} ${grpItems.length === 1 ? "skill" : "skills"})`, PALETTE.inkMuted)}  ${paint(isCollapsed ? `${g.caretRight} collapsed` : `${g.caretDown} expanded`, isCollapsed ? PALETTE.accent : PALETTE.inkMuted)}`,
				`  ${paint(`● ${onN} on (injected)`, PALETTE.success)} · ${paint(`${g.modelOff} ${visN} visible`, PALETTE.accent)} · ${paint(`○ ${offN} off`, PALETTE.inkMuted)}`,
				`  ${paint("Space / ←→", PALETTE.ink, PALETTE.bold)} ${paint("fold", PALETTE.inkMuted)} · ${paint("^G", PALETTE.ink, PALETTE.bold)} ${paint("cycle group", PALETTE.inkMuted)} · ${paint("^E", PALETTE.ink, PALETTE.bold)} ${paint("fold all", PALETTE.inkMuted)}`,
				paint("─".repeat(innerW), PALETTE.border),
			];
			for (const it of grpItems) {
				const st = this.getSkillPickerState(it.id);
				const glyph =
					st === "on"
						? paint("●", PALETTE.success, PALETTE.bold)
						: st === "visible"
							? paint(g.modelOff, PALETTE.accent)
							: paint("○", PALETTE.inkMuted);
				const namePaint =
					st === "on"
						? paint(it.label, PALETTE.ink, PALETTE.bold)
						: st === "visible"
							? paint(it.label, PALETTE.accent)
							: paint(it.label, PALETTE.inkMuted);
				const desc = it.detail && it.detail !== "skill" ? it.detail.replace(/\s+/g, " ").trim() : "";
				lines.push(`  ${glyph} ${namePaint}${desc ? `  ${paint(desc, PALETTE.inkMuted)}` : ""}`);
			}
			const maxScroll = Math.max(0, lines.length - viewportH);
			this.lastSkillPreviewMaxScroll = maxScroll;
			this.lastSkillPreviewViewportH = viewportH;
			this.skillPreviewScroll = Math.max(0, Math.min(maxScroll, this.skillPreviewScroll));
			const visibleLines = lines.slice(this.skillPreviewScroll, this.skillPreviewScroll + viewportH);
			return renderBoxPane({
				title: `Skill Group · ${grpName}`,
				rightLabel: isCollapsed ? "collapsed" : "expanded",
				width,
				height,
				focused: previewFocused,
				lines: visibleLines,
			});
		}

		const skillKey = item ? `${item.id}:${item.filePath ?? ""}:${item.content ? item.content.length : 0}` : "";
		if (skillKey !== this.lastSkillPreviewKey) {
			this.lastSkillPreviewKey = skillKey;
			this.skillPreviewScroll = 0;
		}

		const lines: string[] = [];
		let modePillsRowIdx = -1;
		const pillHitSpecs: Array<{ colOffset: number; width: number; state: PresetSkillState }> = [];
		if (!item) {
			lines.push(paint("  No matching skill selected.", PALETTE.inkMuted));
		} else {
			const presetState = this.getSkillPickerState(item.id);
			const st = item.state ?? "enabled";
			const sessionBadge =
				st === "model-disabled"
					? paint(`session: ${formatSkillStateLabel(st).toLowerCase()}`, PALETTE.inkMuted)
					: st === "disabled"
						? paint("session: off", PALETTE.danger)
						: "";
			const grpName = item.group ?? "local";
			const grpColor = item.groupColor ?? resolveSkillGroupColor(grpName);
			const groupBadge = paint(`● ${grpName}`, grpColor, PALETTE.bold);

			const metaBadges = [groupBadge, sessionBadge].filter(Boolean).join("  ");
			const combinedHeader = `  ${paint(item.label, PALETTE.ink, PALETTE.bold)}  ${metaBadges}`;
			if (visibleWidth(combinedHeader) <= innerW) {
				lines.push(combinedHeader);
			} else {
				lines.push(`  ${paint(item.label, PALETTE.ink, PALETTE.bold)}`, `  ${metaBadges}`);
			}

			const modeLead = "  Preset  ";
			const modeSpecs: Array<{ state: PresetSkillState; raw: string; color: string }> = [
				{ state: "off", raw: " ○ Off ", color: PALETTE.inkMuted },
				{ state: "visible", raw: ` ${g.modelOff} Visible `, color: PALETTE.accent },
				{
					state: "on",
					raw: innerW >= 50 ? " ● On (injected) " : " ● On ",
					color: PALETTE.success,
				},
			];
			let colCursor = visibleWidth(modeLead);
			const renderedPills: string[] = [];
			for (const spec of modeSpecs) {
				const active = presetState === spec.state;
				const pillW = visibleWidth(spec.raw);
				pillHitSpecs.push({ colOffset: colCursor, width: pillW, state: spec.state });
				renderedPills.push(
					active
						? `${PALETTE.inverse}${PALETTE.bold}${spec.raw}${PALETTE.reset}`
						: paint(spec.raw, spec.color),
				);
				colCursor += pillW + 1;
			}
			modePillsRowIdx = lines.length;
			lines.push(`  ${paint("Preset", PALETTE.inkMuted)}  ${renderedPills.join(" ")}`);

			if (item.detail && item.detail !== "skill" && !item.isUnavailable) {
				for (const dl of wrapPlain(item.detail, Math.max(12, innerW - 4))) {
					lines.push(`  ${paint(dl, PALETTE.inkMuted)}`);
				}
			}

			if (item.filePath) {
				lines.push(
					`  ${paint("Path ", PALETTE.inkMuted)}${paint(truncateToWidth(item.filePath, Math.max(10, innerW - 9), "…"), PALETTE.inkMuted)}`,
				);
			}

			let bodyText: string | undefined;
			if (item.content !== undefined) {
				const normalized = normalizeLineEndings(item.content);
				const stripped = normalized.replace(/^---\n[\s\S]*?\n---\n?/, "").trim();
				bodyText = stripped || normalized.trim();
			} else if (item.filePath) {
				bodyText = readSkillMarkdownBody(item.filePath, this.getSkillContentCache());
			}

			lines.push(paint("─".repeat(innerW), PALETTE.border));
			if (bodyText) {
				const renderedMd = this.getMarkdownRenderer().render(bodyText, innerW, 2);
				lines.push(...renderedMd);
			} else {
				lines.push(
					paint(
						item.isUnavailable
							? "  (Saved skill — not currently discovered)"
							: item.filePath
								? "  (Could not read skill file)"
								: "  (No SKILL.md file path available)",
						PALETTE.inkMuted,
					),
				);
			}
		}

		const maxScroll = Math.max(0, lines.length - viewportH);
		this.lastSkillPreviewMaxScroll = maxScroll;
		this.lastSkillPreviewViewportH = viewportH;
		this.skillPreviewScroll = Math.max(0, Math.min(maxScroll, this.skillPreviewScroll));

		if (item && modePillsRowIdx >= this.skillPreviewScroll && modePillsRowIdx < this.skillPreviewScroll + viewportH) {
			const pillY = originY + 1 + (modePillsRowIdx - this.skillPreviewScroll);
			for (const spec of pillHitSpecs) {
				if (spec.colOffset >= innerW) continue;
				const hitW = Math.min(spec.width, innerW - spec.colOffset);
				if (hitW <= 0) continue;
				this.hitRegions.push({
					x: originX + 1 + spec.colOffset,
					y: pillY,
					width: hitW,
					height: 1,
					onClick: () => {
						this.setSkillPickerState(item.id, spec.state);
					},
				});
			}
		}

		const visibleLines = lines.slice(this.skillPreviewScroll, this.skillPreviewScroll + viewportH);
		const pct =
			maxScroll > 0 ? `${Math.round((this.skillPreviewScroll / maxScroll) * 100)}%` : undefined;
		const bottomMeta = previewFocused
			? pct
				? `Esc list · ${pct}`
				: "Esc list"
			: pct
				? `Tab read · ${pct}`
				: undefined;
		const rightHint = previewFocused
			? width >= 58
				? "j/k · PgUp/Dn · Space"
				: "j/k · Space"
			: width >= 52
				? "PgUp/Dn · Tab"
				: "Tab";

		return renderBoxPane({
			title: item ? `SKILL.md · ${item.label}` : "SKILL.md",
			rightLabel: rightHint,
			bottomRight: bottomMeta
				? paint(bottomMeta, previewFocused ? PALETTE.accent : PALETTE.inkMuted)
				: undefined,
			width,
			height,
			focused: previewFocused,
			lines: visibleLines,
		});
	}

	private renderPickerBody(
		innerW: number,
		bodyH: number,
		originX: number,
		originY: number,
		precomputedItems?: readonly PickerRowItem[],
		compactForSplit = false,
	): string[] {
		const g = getGlyphs();
		const items = precomputedItems ?? this.getPickerRows();
		const listFocused = !(compactForSplit && this.pickerFocus === "preview");
		const rows: string[] = [];

		// Row 0: Minimal search bar
		const filterPlaceholder =
			this.pickerKind === "model"
				? "Search or type provider/model…"
				: "Search…";
		const filterLeft =
			` ${paint(g.promptChevron, listFocused ? PALETTE.accent : PALETTE.inkMuted, PALETTE.bold)} ` +
			renderInputText(this.pickerQuery, filterPlaceholder, listFocused, this.cursorVisible);
		const sortPillRaw =
			this.pickerKind === "skills"
				? this.skillsSortMode === "group"
					? "Group (^S)"
					: "A-Z (^S)"
				: "";
		let skillOnTotal = 0;
		let skillVisTotal = 0;
		if (this.pickerKind === "skills") {
			for (const st of this.pickerSkillStates.values()) {
				if (st === "on") skillOnTotal++;
				else if (st === "visible") skillVisTotal++;
			}
		}
		const skillCountParts: string[] = [];
		if (skillOnTotal > 0) skillCountParts.push(`${skillOnTotal}●`);
		if (skillVisTotal > 0) skillCountParts.push(`${skillVisTotal}${g.modelOff}`);
		const countMeta =
			this.pickerKind === "model"
				? `${items.length} `
				: this.pickerKind === "skills"
					? skillCountParts.length > 0
						? `${skillCountParts.join(" ")} `
						: `0/${items.length} `
					: `${this.pickerSelected.size}/${items.length} `;
		const filterRight =
			this.pickerKind === "skills"
				? `${paint(countMeta, PALETTE.inkMuted)}${paint("· ", PALETTE.border)}${paint(sortPillRaw, PALETTE.accent, PALETTE.bold)} `
				: paint(countMeta, PALETTE.inkMuted);
		const filterY = originY + rows.length;
		rows.push(fillRow(filterLeft, filterRight, innerW));
		if (this.pickerKind === "skills" && sortPillRaw) {
			this.hitRegions.push({
				x: originX + Math.max(0, innerW - sortPillRaw.length - 1),
				y: filterY,
				width: sortPillRaw.length,
				height: 1,
				onClick: () => {
					this.pickerFocus = "list";
					this.skillsSortMode = this.skillsSortMode === "group" ? "alpha" : "group";
					this.selectedSkillGroup = undefined;
					this.pickerCursor = 0;
					this.pickerScroll = 0;
				},
			});
		}
		rows.push(paint("─".repeat(innerW), PALETTE.border));

		// Reserve bottom action bar (2 lines for multi-select; none needed for single-click model picker)
		const footerH = this.pickerKind === "model" ? 0 : 2;
		const listH = Math.max(2, bodyH - rows.length - footerH);

		if (items.length === 0) {
			rows.push(padRight(`  ${paint("No matching items.", PALETTE.inkMuted)}`, innerW));
		} else if (this.pickerKind === "skills") {
			// Panel [3]-coherent collapsible groups + 3-state (off / visible / on) skills display
			const displayRows = this.buildSkillPickerDisplayRows(items);
			const clampedCursor = Math.max(0, Math.min(this.pickerCursor, items.length - 1));
			this.pickerCursor = clampedCursor;

			let resolvedSelectedGroup =
				this.skillsSortMode === "group" ? this.selectedSkillGroup : undefined;
			let cursorDisplayIdx = -1;
			if (resolvedSelectedGroup !== undefined) {
				cursorDisplayIdx = displayRows.findIndex(
					(r) => r.kind === "header" && r.group === resolvedSelectedGroup,
				);
				if (cursorDisplayIdx < 0) resolvedSelectedGroup = undefined;
			}
			if (cursorDisplayIdx < 0) {
				cursorDisplayIdx = displayRows.findIndex(
					(r) => r.kind === "item" && r.itemIdx === clampedCursor,
				);
			}
			if (cursorDisplayIdx < 0 && items[clampedCursor]) {
				const parentGroup = items[clampedCursor]!.group ?? "local";
				cursorDisplayIdx = displayRows.findIndex(
					(r) => r.kind === "header" && r.group === parentGroup,
				);
				if (cursorDisplayIdx >= 0) resolvedSelectedGroup = parentGroup;
			}
			if (cursorDisplayIdx < 0) {
				cursorDisplayIdx = 0;
				const first = displayRows[0];
				if (first?.kind === "header") resolvedSelectedGroup = first.group;
			}
			this.selectedSkillGroup = resolvedSelectedGroup;

			if (cursorDisplayIdx < this.pickerScroll) {
				this.pickerScroll =
					resolvedSelectedGroup === undefined &&
					cursorDisplayIdx > 0 &&
					displayRows[cursorDisplayIdx - 1]?.kind === "header"
						? cursorDisplayIdx - 1
						: cursorDisplayIdx;
			}
			if (cursorDisplayIdx >= this.pickerScroll + listH) {
				this.pickerScroll = cursorDisplayIdx - listH + 1;
			}
			this.pickerScroll = Math.max(
				0,
				Math.min(this.pickerScroll, Math.max(0, displayRows.length - listH)),
			);

			const visibleCount = Math.min(listH, displayRows.length - this.pickerScroll);
			for (let i = 0; i < visibleCount; i++) {
				const row = displayRows[this.pickerScroll + i]!;
				const rowY = originY + rows.length;
				if (row.kind === "header") {
					const total = row.itemIds.length;
					const caret = row.collapsed ? g.caretRight : g.caretDown;
					const isSelHdr = resolvedSelectedGroup === row.group;
					const statParts: string[] = [];
					if (row.onCount > 0) statParts.push(`${row.onCount}●`);
					if (row.visibleCount > 0) statParts.push(`${row.visibleCount}${g.modelOff}`);
					const ratioPlain =
						innerW >= 24 && total > 0
							? statParts.length > 0
								? `${statParts.join(" ")} `
								: `0/${total} `
							: "";
					if (isSelHdr && listFocused) {
						const leftPlain = ` ${caret} ● ${row.group} (${total})`;
						const fitted = ratioPlain
							? fillRow(leftPlain, ratioPlain, innerW)
							: padRight(truncateToWidth(leftPlain, innerW, "…"), innerW);
						rows.push(paintSelectedRow(fitted));
					} else {
						const caretStyled = paint(
							caret,
							row.collapsed || isSelHdr ? PALETTE.accent : PALETTE.inkMuted,
						);
						const leftStyled = ` ${caretStyled} ${paint("●", row.color, PALETTE.bold)} ${paint(row.group, isSelHdr ? PALETTE.accent : row.color, PALETTE.bold)} ${paint(`(${total})`, PALETTE.inkMuted)}`;
						const rightStyled = ratioPlain
							? statParts.length > 0
								? `${[
										...(row.onCount > 0 ? [paint(`${row.onCount}●`, PALETTE.success, PALETTE.bold)] : []),
										...(row.visibleCount > 0 ? [paint(`${row.visibleCount}${g.modelOff}`, PALETTE.accent)] : []),
									].join(" ")} `
								: paint(ratioPlain, PALETTE.inkMuted)
							: "";
						rows.push(
							rightStyled
								? fillRow(leftStyled, rightStyled, innerW)
								: padRight(truncateToWidth(leftStyled, innerW, "…"), innerW),
						);
					}
					this.hitRegions.push({
						x: originX,
						y: rowY,
						width: innerW,
						height: 1,
						onClick: () => {
							this.pickerFocus = "list";
							this.pickerCursor = row.firstItemIdx;
							this.toggleSkillGroupCollapse(row.group, true);
						},
					});
					continue;
				}

				const { item, itemIdx } = row;
				const isSel = resolvedSelectedGroup === undefined && itemIdx === clampedCursor;
				const presetState = this.getSkillPickerState(item.id);
				const stateGlyph =
					presetState === "on" ? "●" : presetState === "visible" ? g.modelOff : "○";
				const grpLabel = item.group ?? "local";
				const grpColor = item.groupColor ?? resolveSkillGroupColor(grpLabel);
				const modeBadgePlain =
					presetState === "on" ? "on" : presetState === "visible" ? "vis" : "";
				const detailPlain =
					modeBadgePlain && item.detail && item.detail !== "skill"
						? `${modeBadgePlain} · ${item.detail}`
						: modeBadgePlain || (item.detail !== "skill" ? item.detail : "");

				const indent = this.skillsSortMode === "group" ? "   " : " ";
				if (isSel && listFocused) {
					const alphaDot = this.skillsSortMode === "alpha" ? "▪ " : "";
					const left = `${indent}${stateGlyph} ${alphaDot}${item.label}`;
					const budget = Math.max(8, innerW - visibleWidth(left) - 3);
					const rightLabel = compactForSplit
						? this.skillsSortMode === "alpha"
							? modeBadgePlain
								? `${modeBadgePlain} · ${grpLabel}`
								: grpLabel
							: modeBadgePlain
						: this.skillsSortMode === "alpha"
							? `${grpLabel}${detailPlain ? ` · ${detailPlain}` : ""}`
							: detailPlain;
					const right = rightLabel ? `${truncateToWidth(rightLabel, budget, "…")} ` : "";
					rows.push(paintSelectedRow(fillRow(left, right, innerW)));
				} else {
					const glyphStyled =
						presetState === "on"
							? paint(stateGlyph, PALETTE.success, PALETTE.bold)
							: presetState === "visible"
								? paint(stateGlyph, PALETTE.accent)
								: paint(stateGlyph, PALETTE.inkMuted);
					const alphaDotStyled =
						this.skillsSortMode === "alpha" ? `${paint("▪", grpColor)} ` : "";
					const lblStyled = isSel
						? paint(item.label, PALETTE.accent, PALETTE.bold)
						: item.isUnavailable
							? paint(item.label, PALETTE.inkMuted)
							: presetState === "on"
								? paint(item.label, PALETTE.ink, PALETTE.bold)
								: paint(item.label, PALETTE.ink);
					const left = `${indent}${glyphStyled} ${alphaDotStyled}${lblStyled}`;
					const budget = Math.max(8, innerW - visibleWidth(left) - 3);
					let right = "";
					if (compactForSplit) {
						if (this.skillsSortMode === "alpha" && budget >= grpLabel.length + 1) {
							right = `${paint(grpLabel, grpColor)} `;
						} else if (modeBadgePlain && budget >= modeBadgePlain.length + 1) {
							right = paint(
								`${modeBadgePlain} `,
								presetState === "on" ? PALETTE.success : PALETTE.accent,
							);
						}
					} else if (this.skillsSortMode === "alpha" && budget >= grpLabel.length + 2) {
						const rem = budget - grpLabel.length - 3;
						const descPart =
							detailPlain && rem >= 8
								? `${paint(`${truncateToWidth(detailPlain, rem, "…")} · `, PALETTE.inkMuted)}`
								: "";
						right = `${descPart}${paint(grpLabel, grpColor)} `;
					} else if (detailPlain) {
						right = paint(`${truncateToWidth(detailPlain, budget, "…")} `, PALETTE.inkMuted);
					}
					rows.push(fillRow(left, right, innerW));
				}

				this.hitRegions.push({
					x: originX,
					y: rowY,
					width: innerW,
					height: 1,
					onClick: () => {
						this.pickerFocus = "list";
						this.selectedSkillGroup = undefined;
						this.pickerCursor = itemIdx;
						this.cycleSkillPickerState(item.id);
					},
				});
			}
		} else {
			const clampedCursor = Math.max(0, Math.min(this.pickerCursor, items.length - 1));
			this.pickerCursor = clampedCursor;
			if (clampedCursor < this.pickerScroll) this.pickerScroll = clampedCursor;
			if (clampedCursor >= this.pickerScroll + listH) this.pickerScroll = clampedCursor - listH + 1;
			this.pickerScroll = Math.max(0, Math.min(this.pickerScroll, Math.max(0, items.length - listH)));

			const visibleCount = Math.min(listH, items.length - this.pickerScroll);
			for (let i = 0; i < visibleCount; i++) {
				const idx = this.pickerScroll + i;
				const item = items[idx]!;
				const isSel = idx === clampedCursor;
				const rowY = originY + rows.length;
				const isChecked =
					this.pickerKind === "model"
						? item.id === this.draft.model
						: this.pickerSelected.has(item.id);
				const checkMark =
					this.pickerKind === "model"
						? isChecked
							? "(*)"
							: "( )"
						: isChecked
							? "[x]"
							: "[ ]";

				if (isSel) {
					const left = `  ${checkMark} ${item.label}`;
					const budget = Math.max(8, innerW - visibleWidth(left) - 3);
					const right = item.detail ? `${truncateToWidth(item.detail, budget, "…")} ` : "";
					rows.push(paintSelectedRow(fillRow(left, right, innerW)));
				} else {
					const markStyled = isChecked
						? paint(checkMark, PALETTE.success, PALETTE.bold)
						: paint(checkMark, PALETTE.inkMuted);
					const lblStyled = item.isCustom
						? paint(item.label, PALETTE.accent, PALETTE.bold)
						: item.isUnavailable
							? paint(item.label, PALETTE.inkMuted)
							: paint(item.label, PALETTE.ink);
					const left = `  ${markStyled} ${lblStyled}`;
					const budget = Math.max(8, innerW - visibleWidth(left) - 3);
					const right = item.detail
						? paint(`${truncateToWidth(item.detail, budget, "…")} `, PALETTE.inkMuted)
						: "";
					rows.push(fillRow(left, right, innerW));
				}

				this.hitRegions.push({
					x: originX,
					y: rowY,
					width: innerW,
					height: 1,
					onClick: () => {
						this.pickerCursor = idx;
						if (this.pickerKind === "model") {
							this.applyModelToDraft(item.id);
							this.view = "form";
							this.formField = "thinking";
						} else {
							if (this.pickerSelected.has(item.id)) this.pickerSelected.delete(item.id);
							else this.pickerSelected.add(item.id);
						}
					},
				});
			}
		}

		if (footerH > 0) {
			while (rows.length < bodyH - footerH) rows.push("");
			rows.push(paint("─".repeat(innerW), PALETTE.border));

			// Footer action row (clean text actions without bracket clutter)
			const footerY = originY + rows.length;
			const applyBtn = "Apply (Enter)";
			const backBtn = compactForSplit && innerW < 42 ? "Esc" : "Cancel (Esc)";
			const footerHint =
				this.pickerKind === "skills"
					? compactForSplit && innerW < 38
						? "←→ · ^G · ^E "
						: compactForSplit && innerW < 46
							? "←→ fold · ^G grp · ^E "
							: "Space cycle · ←→ fold · ^G grp · ^E all "
					: "Space toggle · ^A all ";
			rows.push(
				fillRow(
					` ${paint(applyBtn, PALETTE.success, PALETTE.bold)}${paint(" · ", PALETTE.border)}${paint(backBtn, PALETTE.inkMuted)}`,
					paint(footerHint, PALETTE.inkMuted),
					innerW,
				),
			);
			this.hitRegions.push({
				x: originX + 1,
				y: footerY,
				width: applyBtn.length,
				height: 1,
				onClick: () => this.commitPicker(),
			});
			this.hitRegions.push({
				x: originX + 1 + applyBtn.length + 3,
				y: footerY,
				width: backBtn.length,
				height: 1,
				onClick: () => {
					this.view = "form";
				},
			});
		}

		while (rows.length < bodyH) rows.push("");
		return rows.slice(0, bodyH);
	}
}

// Re-export validatePresetName for tests/callers inspecting modal validation rules
export { validatePresetName };
