import {
	CURSOR_MARKER, fuzzyMatch, matchesKey, truncateToWidth, visibleWidth,
	type TuiMouseEvent, type TuiMouseEventResult,
} from "@earendil-works/pi-tui";
import {
	PALETTE, fillRow, joinColumns, padRight, paint, paintSelectedRow, renderBoxPane, renderInputText,
} from "./ansi.ts";
import { readSkillMarkdownBody } from "./extensions-pane.ts";
import { LruCache } from "./fs-utils.ts";
import {
	HitRegistry,
	blitBoxIntoScreen,
	clampIndex,
	createTextFieldState,
	ensureScrollVisible,
	handleTextFieldKey,
	renderInlineConfirmRow,
	renderScrollablePickerList,
	renderSearchBarRow,
} from "./ui-kit.ts";
import { analyzePresetApplyImpact, renderApplyPresetConfirmBox, type PresetApplyImpact, type PresetSessionState } from "./preset-apply.ts";
import { TranscriptMarkdownRenderer } from "./markdown.ts";
import { ALL_THINKING_LEVELS, clampThinkingLevel, cyclePresetSkillState, SubagentPresetStore, validatePresetName } from "./presets-store.ts";
import { extractBracketedPasteText, extractPrintableInput, isKittyKeyRelease } from "./prompt-input.ts";
import { GROUP_COLOR_PALETTE } from "./skill-groups.ts";
import {
	buildSharedSkillDisplayRows,
	computeSharedSkillScroll,
	renderSharedSkillDetailLines,
	renderSharedSkillFilterBar,
	renderSharedSkillGroupHeaderRow,
	renderSharedSkillGroupInspectorLines,
	renderSharedSkillItemRow,
	resolveSharedSkillCursor,
	type SharedSkillDisplayRow,
	type SkillListEntry,
	type SkillVisualState,
} from "./skills-list-view.ts";
import { getGlyphs, normalizeLineEndings } from "./terminal.ts";
import type {
	PresetConfigScope, PresetModelOption, PresetSkillState, PresetThinkingLevel, SkillInvocationState, SubagentPreset,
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
export interface PresetToolChoice { name: string; description: string; }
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
	onApplyPresetInPlace?: (preset: SubagentPreset) => Promise<{ applied: boolean; message?: string }> | { applied: boolean; message?: string } | void;
	onRevertAppliedPreset?: () => Promise<{ reverted: boolean; message?: string }> | { reverted: boolean; message?: string } | void;
}

type ModalView = "list" | "form" | "picker" | "apply-confirm";
type FormField = "name" | "scope" | "model" | "thinking" | "skills" | "tools" | "mcpServers" | "systemPrompt" | "actions";
type PickerKind = "model" | "skills" | "tools" | "mcp";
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
type SkillDisplayRow = SharedSkillDisplayRow<PickerRowItem>;
interface DeferredHit { rowStart: number; rowSpan: number; x: number; width: number; onClick: () => void; }

const FORM_FIELDS: readonly FormField[] = ["name", "scope", "model", "thinking", "skills", "tools", "mcpServers", "systemPrompt", "actions"];
const PICKER_LABELS: Record<PickerKind, string> = { model: "Model", skills: "Skills", tools: "Tools", mcp: "MCP Servers" };

const isEnter = (d: string) => matchesKey(d, "enter") || d === "\r";
const isConfirmYes = (d: string, ch?: string) => ch === "y" || ch === "Y" || isEnter(d);
const isConfirmNo = (d: string, ch?: string) => ch === "n" || ch === "N" || matchesKey(d, "escape");
const isNext = (d: string) => matchesKey(d, "down") || matchesKey(d, "ctrl+n");
const isPrev = (d: string) => matchesKey(d, "up") || matchesKey(d, "ctrl+p");
const slugPreset = (raw = "") => raw.trim().toLowerCase().replace(/[^a-z0-9_-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40);
const pill = (raw: string, active: boolean, color: string) =>
	active ? `${PALETTE.inverse}${PALETTE.bold}${raw}${PALETTE.reset}` : paint(raw, color);
const cmp = (a: string, b: string) => a.localeCompare(b);

function resolveSkillGroupColor(group: string, explicitColor?: string): string {
	if (explicitColor) return explicitColor;
	let hash = 0;
	for (let i = 0; i < group.length; i++) hash = (hash * 31 + group.charCodeAt(i)) >>> 0;
	return GROUP_COLOR_PALETTE[hash % GROUP_COLOR_PALETTE.length]!;
}

function formatThinkingRange(levels?: readonly PresetThinkingLevel[]): string {
	if (!levels?.length) return "all thinking";
	if (levels.length === 1 && levels[0] === "off") return "non-reasoning";
	return levels.length === ALL_THINKING_LEVELS.length ? "off..max" : levels.join("/");
}

function summarizeList(items: readonly string[], emptyLabel: string, maxShown = 3): string {
	if (!items.length) return emptyLabel;
	const head = items.slice(0, maxShown).join(", ");
	return items.length > maxShown ? `${head} +${items.length - maxShown} more` : head;
}

function wrapSystemPromptLines(text: string, maxWidth: number): string[] {
	const safeW = Math.max(8, maxWidth);
	const out: string[] = [];
	for (const line of text.replace(/\r\n?/g, "\n").split("\n")) {
		if (!line) { out.push(""); continue; }
		let cur = "";
		let curW = 0;
		for (const ch of line) {
			const cw = visibleWidth(ch) || 1;
			if (curW + cw > safeW && cur) { out.push(cur); cur = ch; curW = cw; }
			else { cur += ch; curW += cw; }
		}
		out.push(cur);
	}
	return out.length ? out : [""];
}

function fuzzyFilterSort(items: PickerRowItem[], q: string, grouped: boolean): PickerRowItem[] {
	return items
		.map((item) => {
			const hit = fuzzyMatch(q, `${item.label} ${item.group ?? ""} ${item.detail}`.toLowerCase());
			if (!hit.matches) return null;
			const bonus = (item.label.toLowerCase().includes(q) ? -80 : 0) + ((item.group ?? "").toLowerCase().includes(q) ? -40 : 0);
			return { item, score: hit.score + bonus };
		})
		.filter((x): x is { item: PickerRowItem; score: number } => x !== null)
		.sort((a, b) => (grouped ? cmp(a.item.group ?? "local", b.item.group ?? "local") : 0) || a.score - b.score || cmp(a.item.label, b.item.label))
		.map((x) => x.item);
}



function runActionResult<T extends { message?: string }>(
	fn: () => Promise<T | void> | T | void,
	toast: ((msg: string) => void) | undefined,
	describe: (res: T | void) => string,
	errPrefix: string,
): void {
	const onOk = (res: T | void) => toast?.(res?.message || describe(res));
	const onErr = (err: unknown) => toast?.(`${errPrefix}: ${err instanceof Error ? err.message : String(err)}`);
	try {
		const res = fn();
		if (res && typeof (res as Promise<unknown>).then === "function") void (res as Promise<T | void>).then(onOk, onErr);
		else onOk(res as T | void);
	} catch (err) { onErr(err); }
}

function buildConfirmRow(name: string, originX: number, innerW: number, onYes: () => void, onNo: () => void) {
	const res = renderInlineConfirmRow({
		prompt: `Delete @${name}?`,
		yesLabel: " [y] Delete ",
		noLabel: " [n] Cancel ",
		width: innerW,
		originX,
		emphasizeYes: true,
	});
	return {
		line: res.line,
		hits: [
			{ ...res.yesHit, onClick: onYes },
			{ ...res.noHit, onClick: onNo },
		],
	};
}

export class PresetsModalController {
	private readonly deps: PresetsModalDeps;
	private openFlag = false;
	private applyMode = false;
	private view: ModalView = "list";
	private returnCreateCallbacks?: { onSaved?: (preset: SubagentPreset) => void; onCancel?: () => void };
	private listCursor = 0;
	private listScroll = 0;
	private confirmDeleteName: string | undefined;
	private applyConfirmPreset: SubagentPreset | undefined;
	private applyConfirmImpact: PresetApplyImpact | undefined;
	private editingOriginalName: string | undefined;
	private editingOriginalScope: PresetConfigScope | undefined;
	private formScroll = 0;
	private lastFormMaxScroll = 0;
	private editConfirmDelete = false;
	private draft: SubagentPreset = { name: "", model: "", thinking: "medium", skills: [], tools: [], mcpServers: [], systemPrompt: "", scope: "project" };
	private formField: FormField = "name";
	private actionBtnIdx = 0;
	private formError: string | undefined;
	private formNote: string | undefined;
	private pickerKind: PickerKind = "model";
	private pickerQuery = "";
	private pickerFilterMode = false;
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
	private readonly fallbackSkillCache = new LruCache<string, string>(32, 256 * 1024, (v) => v.length);
	private modalBounds: { x: number; y: number; width: number; height: number } | undefined;
	private previewBounds: { x: number; y: number; width: number; height: number } | undefined;
	private readonly hits = new HitRegistry<() => void>();
	private cursorVisible = true;

	constructor(deps: PresetsModalDeps) { this.deps = deps; }

	private get hitRegions() { return this.hits.all(); }
	private getMarkdownRenderer(): TranscriptMarkdownRenderer {
		if (this.deps.markdown) return this.deps.markdown;
		return (this.fallbackMarkdown ??= new TranscriptMarkdownRenderer());
	}
	private getSkillContentCache(): { get(k: string): string | undefined; set(k: string, v: string): unknown; clear(): void } {
		return this.deps.skillContentCache ?? this.fallbackSkillCache;
	}

	isOpen(): boolean { return this.openFlag; }
	getView(): ModalView { return this.view; }
	getFormField(): FormField { return this.formField; }
	getPickerKind(): PickerKind { return this.pickerKind; }
	getPickerFocus(): "list" | "preview" { return this.pickerFocus; }
	getSkillPreviewScroll(): number { return this.skillPreviewScroll; }
	getSkillPickerState(id: string): PresetSkillState { return this.pickerSkillStates.get(id) ?? "off"; }
	getCollapsedSkillGroups(): string[] { return Array.from(this.collapsedSkillGroups).sort(cmp); }
	isSkillGroupCollapsed(group: string): boolean { return this.collapsedSkillGroups.has(group); }
	getSelectedSkillGroup(): string | undefined { return this.selectedSkillGroup; }
	getDraft(): Readonly<SubagentPreset> { return this.draft; }
	getFormError(): string | undefined { return this.formError; }
	getListCursor(): number { return this.listCursor; }

	private resetTransientState(): void {
		this.applyConfirmPreset = undefined;
		this.applyConfirmImpact = undefined;
		this.confirmDeleteName = undefined;
		this.formError = undefined;
		this.formNote = undefined;
	}

	open(initialArg?: string): void {
		this.returnCreateCallbacks = undefined;
		this.deps.store.reload();
		this.openFlag = true;
		this.view = "list";
		this.applyMode = false;
		this.resetTransientState();
		const arg = initialArg?.trim().toLowerCase() ?? "";
		if (arg === "--apply" || arg === "apply") {
			this.applyMode = true;
			this.listCursor = clampIndex(this.listCursor, this.deps.store.getAll().length);
			this.listScroll = 0;
			return;
		}
		if (arg === "new" || arg === "add" || arg === "create") return this.startCreateForm();
		if (arg) {
			const existing = this.deps.store.getByName(arg);
			return existing ? this.startEditForm(existing) : this.startCreateForm(arg);
		}
		this.listCursor = clampIndex(this.listCursor, this.deps.store.getAll().length);
		this.listScroll = 0;
	}

	openForCreate(prefillName?: string, callbacks?: { onSaved?: (preset: SubagentPreset) => void; onCancel?: () => void }): void {
		this.deps.store.reload();
		this.openFlag = true;
		this.resetTransientState();
		this.returnCreateCallbacks = callbacks;
		this.startCreateForm(slugPreset(prefillName));
	}

	close(): void {
		const cancelCb = this.returnCreateCallbacks?.onCancel;
		this.returnCreateCallbacks = undefined;
		this.openFlag = false;
		this.view = "list";
		this.resetTransientState();
		this.editConfirmDelete = false;
		this.formScroll = 0;
		this.lastFormMaxScroll = 0;
		this.pickerFocus = "list";
		this.splitPreviewVisible = true;
		this.skillPreviewScroll = 0;
		this.hits.clear();
		this.modalBounds = undefined;
		this.previewBounds = undefined;
		this.fallbackSkillCache.clear();
		if (!this.deps.markdown) this.fallbackMarkdown = undefined;
		cancelCb?.();
	}

	private hasProjectScope(): boolean { return Boolean(this.deps.store.getScopePaths().projectPath); }
	private findModelOption(modelStr: string): PresetModelOption | undefined {
		const clean = modelStr.trim().toLowerCase();
		return clean ? this.deps.getAvailableModels().find((m) => m.fullId.toLowerCase() === clean || m.id.toLowerCase() === clean) : undefined;
	}
	private getSupportedThinkingForDraft(): PresetThinkingLevel[] {
		const levels = this.findModelOption(this.draft.model)?.supportedThinkingLevels;
		return levels?.length ? [...levels] : [...ALL_THINKING_LEVELS];
	}
	private applyModelToDraft(modelValue: string): void {
		this.draft.model = modelValue.trim();
		const clamped = clampThinkingLevel(this.draft.thinking, this.getSupportedThinkingForDraft());
		this.formNote = clamped !== this.draft.thinking
			? `Thinking clamped from "${this.draft.thinking}" → "${clamped}" for selected model`
			: undefined;
		this.draft.thinking = clamped;
	}

	private enterForm(draft: SubagentPreset, origName?: string, origScope?: PresetConfigScope): void {
		this.editingOriginalName = origName;
		this.editingOriginalScope = origScope;
		this.draft = draft;
		this.formField = "name";
		this.actionBtnIdx = 0;
		this.formScroll = 0;
		this.editConfirmDelete = false;
		this.formError = undefined;
		this.formNote = undefined;
		this.confirmDeleteName = undefined;
		this.view = "form";
	}
	private startCreateForm(prefillName = ""): void {
		const first = this.deps.getAvailableModels()[0];
		this.enterForm({
			name: prefillName,
			model: first?.fullId ?? "",
			thinking: clampThinkingLevel("medium", first?.supportedThinkingLevels),
			skills: [], visibleSkills: undefined, tools: [], mcpServers: [], systemPrompt: "",
			scope: this.hasProjectScope() ? "project" : "global",
		});
	}
	private startEditForm(preset: SubagentPreset): void {
		this.enterForm({
			name: preset.name, model: preset.model, thinking: preset.thinking,
			skills: [...preset.skills],
			visibleSkills: preset.visibleSkills?.length ? [...preset.visibleSkills] : undefined,
			tools: [...preset.tools], mcpServers: [...preset.mcpServers],
			systemPrompt: preset.systemPrompt ?? "", scope: preset.scope ?? "project",
		}, preset.name, preset.scope ?? "project");
	}

	private openPicker(kind: PickerKind): void {
		this.pickerKind = kind;
		this.pickerQuery = "";
		this.pickerFilterMode = false;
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
			for (const id of this.draft.visibleSkills ?? []) this.pickerSkillStates.set(id, "visible");
			for (const id of this.draft.skills) this.pickerSkillStates.set(id, "on");
			if (this.deps.getCollapsedSkillGroups) this.collapsedSkillGroups = new Set(this.deps.getCollapsedSkillGroups());
			this.pickerSelected = new Set();
		} else {
			this.pickerSelected = new Set(kind === "tools" ? this.draft.tools : kind === "mcp" ? this.draft.mcpServers : []);
		}
		this.view = "picker";
		if (kind === "model") {
			const idx = this.getPickerRows().findIndex((r) => r.id === this.draft.model);
			if (idx >= 0) this.pickerCursor = idx;
		}
	}

	private getPickerRows(): PickerRowItem[] {
		const q = this.pickerQuery.trim().toLowerCase();
		if (this.pickerKind === "model") {
			const base: PickerRowItem[] = [
				{ id: "", label: "(inherit parent model)", detail: "uses session model" },
				...this.deps.getAvailableModels().map((m) => ({
					id: m.fullId, label: m.fullId,
					detail: `${formatThinkingRange(m.supportedThinkingLevels)}${m.name && m.name !== m.id ? ` · ${m.name}` : ""}`,
				})),
			];
			if (this.draft.model && !base.some((b) => b.id.toLowerCase() === this.draft.model.toLowerCase())) {
				base.splice(1, 0, { id: this.draft.model, label: this.draft.model, detail: "custom / saved model", isCustom: true });
			}
			if (!q) return base;
			const filtered = fuzzyFilterSort(base, q, false);
			const raw = this.pickerQuery.trim();
			if (raw && !filtered.some((f) => f.id.toLowerCase() === q)) filtered.push({ id: raw, label: raw, detail: "use custom model id", isCustom: true });
			return filtered;
		}

		const isSkills = this.pickerKind === "skills";
		const rows: PickerRowItem[] = isSkills
			? this.deps.getAvailableSkills().map((s) => {
					const group = s.group?.trim() || "local";
					return { id: s.name, label: s.name, detail: s.description || "skill", filePath: s.filePath, content: s.content, group, groupColor: resolveSkillGroupColor(group, s.groupColor), state: s.state ?? (s.enabled ? "enabled" : "disabled") };
				})
			: this.pickerKind === "tools"
				? this.deps.getAvailableTools().map((t) => ({ id: t.name, label: t.name, detail: t.description || "tool" }))
				: this.deps.getAvailableMcpServers().map((srv) => {
						const names = srv.tools.map((t) => t.name);
						return { id: srv.name, label: srv.name, detail: names.length ? `${names.length} tool${names.length === 1 ? "" : "s"}: ${summarizeList(names, "", 3)}` : srv.description || "0 runtime tools" };
					});
		const seen = new Set(rows.map((r) => r.id));
		for (const sel of isSkills ? this.pickerSkillStates.keys() : this.pickerSelected) {
			if (!seen.has(sel)) rows.push({ id: sel, label: sel, detail: "(saved · not currently discovered)", group: isSkills ? "saved" : undefined, groupColor: isSkills ? PALETTE.inkMuted : undefined, isUnavailable: true });
		}
		const grouped = isSkills && this.skillsSortMode === "group";
		rows.sort((a, b) => (grouped ? cmp(a.group ?? "local", b.group ?? "local") : 0) || cmp(a.label, b.label));
		return q ? fuzzyFilterSort(rows, q, grouped) : rows;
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
		if (!ids.length) return;
		const next: PresetSkillState = ids.every((id) => this.getSkillPickerState(id) === "on") ? "off" : ids.some((id) => this.getSkillPickerState(id) === "off") ? "visible" : "on";
		for (const id of ids) this.setSkillPickerState(id, next);
	}
	private toggleSkillGroupCollapse(group: string, focusHeader = true): void {
		if (this.collapsedSkillGroups.has(group)) this.collapsedSkillGroups.delete(group);
		else this.collapsedSkillGroups.add(group);
		if (focusHeader) this.selectedSkillGroup = group;
		this.deps.onCollapsedSkillGroupsChange?.(this.getCollapsedSkillGroups());
	}
	private toggleAllSkillGroupsCollapse(items: readonly PickerRowItem[]): void {
		const groups = Array.from(new Set(items.map((it) => it.group ?? "local")));
		if (!groups.length) return;
		if (groups.every((g) => this.collapsedSkillGroups.has(g))) {
			this.collapsedSkillGroups.clear();
		} else {
			this.selectedSkillGroup = this.selectedSkillGroup ?? items[clampIndex(this.pickerCursor, items.length)]?.group ?? groups[0];
			for (const g of groups) this.collapsedSkillGroups.add(g);
		}
		this.deps.onCollapsedSkillGroupsChange?.(this.getCollapsedSkillGroups());
	}

	private toSkillVisualState(state: PresetSkillState): SkillVisualState {
		return state === "on" ? "enabled" : state === "visible" ? "model-disabled" : "disabled";
	}

	private toPickerSkillEntries(items: readonly PickerRowItem[]): SkillListEntry<PickerRowItem>[] {
		return items.map((it) => ({
			id: it.id,
			name: it.label,
			group: it.group ?? "local",
			description: it.detail === "skill" ? "" : it.detail,
			state: this.toSkillVisualState(this.getSkillPickerState(it.id)),
			color: it.groupColor ?? resolveSkillGroupColor(it.group ?? "local"),
			unavailable: it.isUnavailable,
			filePath: it.filePath,
			raw: it,
		}));
	}

	private buildSkillPickerDisplayRows(items: readonly PickerRowItem[]): SkillDisplayRow[] {
		return buildSharedSkillDisplayRows(this.toPickerSkillEntries(items), this.skillsSortMode, this.collapsedSkillGroups, this.pickerQuery);
	}

	private resolveSkillCursorDisplayIdx(items: readonly PickerRowItem[], displayRows: readonly SkillDisplayRow[]) {
		return resolveSharedSkillCursor(this.toPickerSkillEntries(items), displayRows, this.skillsSortMode, this.pickerCursor, this.selectedSkillGroup);
	}

	private moveSkillPickerCursor(items: readonly PickerRowItem[], delta: number, wrap: boolean): void {
		if (!items.length) return;
		const displayRows = this.buildSkillPickerDisplayRows(items);
		if (!displayRows.length) return;
		const { cursorDisplayIdx } = this.resolveSkillCursorDisplayIdx(items, displayRows);
		const nextIdx = wrap
			? ((cursorDisplayIdx + delta) % displayRows.length + displayRows.length) % displayRows.length
			: clampIndex(cursorDisplayIdx + delta, displayRows.length);
		const target = displayRows[nextIdx]!;
		this.selectedSkillGroup = target.kind === "header" ? target.group : undefined;
		this.pickerCursor = target.kind === "header" ? target.firstItemIdx : target.itemIdx;
	}

	private commitPicker(): void {
		if (this.pickerKind === "skills") {
			const onSkills: string[] = [];
			const visibleSkills: string[] = [];
			for (const [id, st] of this.pickerSkillStates.entries()) {
				if (st === "on") onSkills.push(id);
				else if (st === "visible") visibleSkills.push(id);
			}
			this.draft.skills = onSkills.sort(cmp);
			this.draft.visibleSkills = visibleSkills.length ? visibleSkills.sort(cmp) : undefined;
		} else if (this.pickerKind === "tools") {
			this.draft.tools = Array.from(this.pickerSelected).sort(cmp);
		} else if (this.pickerKind === "mcp") {
			this.draft.mcpServers = Array.from(this.pickerSelected).sort(cmp);
		}
		this.view = "form";
	}

	private saveDraft(): boolean {
		const res = this.deps.store.savePreset(
			{ ...this.draft, thinking: clampThinkingLevel(this.draft.thinking, this.getSupportedThinkingForDraft()) },
			{ originalName: this.editingOriginalName, originalScope: this.editingOriginalScope, scope: this.draft.scope },
		);
		if (!res.ok) { this.formError = res.error; this.formField = "name"; return false; }
		this.formError = undefined;
		this.formNote = undefined;
		const savedIdx = this.deps.store.getAll().findIndex((p) => p.name === res.preset.name);
		this.listCursor = savedIdx >= 0 ? savedIdx : 0;
		this.view = "list";
		this.deps.onPresetsChanged?.();
		this.deps.showToast?.(`${this.editingOriginalName ? "Updated" : "Created"} preset @${res.preset.name}`);
		if (this.returnCreateCallbacks) {
			const savedCb = this.returnCreateCallbacks.onSaved;
			this.returnCreateCallbacks = undefined;
			this.close();
			savedCb?.(res.preset);
		}
		return true;
	}

	private executeDelete(name: string, scope?: PresetConfigScope): void {
		const ok = this.deps.store.deletePreset(name, scope);
		this.confirmDeleteName = undefined;
		if (!ok) return;
		this.listCursor = clampIndex(this.listCursor, this.deps.store.getAll().length);
		this.view = "list";
		this.deps.onPresetsChanged?.();
		this.deps.showToast?.(`Deleted preset @${name}`);
	}

	private openApplyConfirm(preset: SubagentPreset): void {
		const currentState: PresetSessionState = this.deps.getCurrentSessionState?.() ?? { model: "", thinking: "medium", skills: [], visibleSkills: [], tools: [], mcpServers: [] };
		this.applyConfirmPreset = preset;
		this.applyConfirmImpact = analyzePresetApplyImpact(currentState, preset, this.deps.getAvailableModels());
		this.confirmDeleteName = undefined;
		this.view = "apply-confirm";
	}

	private executeApplyPresetInPlace(preset: SubagentPreset): void {
		const fn = this.deps.onApplyPresetInPlace;
		this.view = "list";
		this.applyConfirmPreset = undefined;
		this.applyConfirmImpact = undefined;
		if (!fn) return;
		runActionResult(() => fn(preset), this.deps.showToast, (r) => !r || r.applied ? `Applied preset @${preset.name} in-place` : `Could not apply preset @${preset.name}`, `Failed to apply preset @${preset.name}`);
	}

	private executeRevertAppliedPreset(): void {
		const fn = this.deps.onRevertAppliedPreset;
		if (!fn) return;
		runActionResult(fn, this.deps.showToast, (r) => !r || r.reverted ? "Reverted applied preset to baseline" : "Could not revert applied preset", "Failed to revert preset");
	}

	handleInput(data: string): void {
		if (!this.openFlag || isKittyKeyRelease(data)) return;
		const ch = extractPrintableInput(data);
		if (this.view === "apply-confirm") this.handleApplyConfirmInput(data, ch);
		else if (this.view === "list") this.handleListInput(data, ch);
		else if (this.view === "form") this.handleFormInput(data, ch);
		else this.handlePickerInput(data, ch);
	}

	private handleApplyConfirmInput(data: string, ch: string | undefined): void {
		if (isConfirmNo(data, ch)) { this.view = "list"; this.resetTransientState(); }
		else if (isConfirmYes(data, ch) && this.applyConfirmPreset) this.executeApplyPresetInPlace(this.applyConfirmPreset);
		else if ((ch === "r" || ch === "R") && this.deps.onRevertAppliedPreset && this.deps.getAppliedPresetName?.()) {
			this.view = "list";
			this.resetTransientState();
			this.executeRevertAppliedPreset();
		}
	}

	private handleListInput(data: string, ch: string | undefined): void {
		const presets = this.deps.store.getAll();
		if (this.confirmDeleteName) {
			if (isConfirmYes(data, ch)) this.executeDelete(this.confirmDeleteName, this.deps.store.getByName(this.confirmDeleteName)?.scope);
			else if (isConfirmNo(data, ch)) this.confirmDeleteName = undefined;
			return;
		}
		if (matchesKey(data, "escape") || ch === "q") return this.close();
		if ((ch === "a" || ch === "A") && this.deps.onApplyPresetInPlace) {
			const sel = presets[this.listCursor];
			if (sel) this.openApplyConfirm(sel);
			else this.deps.showToast?.("No preset selected to apply");
			return;
		}
		if ((ch === "r" || ch === "R") && this.deps.onRevertAppliedPreset && this.deps.getAppliedPresetName?.()) return this.executeRevertAppliedPreset();
		if (ch === "n" || ch === "N" || ch === "a" || ch === "A") return this.startCreateForm();
		if (!presets.length) { if (isEnter(data)) this.startCreateForm(); return; }
		if (isNext(data) || ch === "j") this.listCursor = clampIndex(this.listCursor + 1, presets.length);
		else if (isPrev(data) || ch === "k") this.listCursor = clampIndex(this.listCursor - 1, presets.length);
		else if (ch === "g" || matchesKey(data, "home")) this.listCursor = 0;
		else if (ch === "G" || matchesKey(data, "end")) this.listCursor = presets.length - 1;
		else if (matchesKey(data, "ctrl+d") || matchesKey(data, "pageDown")) this.listCursor = clampIndex(this.listCursor + 5, presets.length);
		else if (matchesKey(data, "ctrl+u") || matchesKey(data, "pageUp")) this.listCursor = clampIndex(this.listCursor - 5, presets.length);
		else if (isEnter(data)) { const sel = presets[this.listCursor]; if (sel) { if (this.applyMode && this.deps.onApplyPresetInPlace) this.openApplyConfirm(sel); else this.startEditForm(sel); } }
		else if (ch === "e" || ch === "E") { const sel = presets[this.listCursor]; if (sel) this.startEditForm(sel); }
		else if (ch === "d" || ch === "D" || ch === "x" || matchesKey(data, "delete") || matchesKey(data, "backspace") || data === "\x7f") {
			const sel = presets[this.listCursor];
			if (sel) this.confirmDeleteName = sel.name;
		}
	}

	private moveFormField(delta: -1 | 1): void {
		this.editConfirmDelete = false;
		this.formField = FORM_FIELDS[(FORM_FIELDS.indexOf(this.formField) + delta + FORM_FIELDS.length) % FORM_FIELDS.length]!;
		if (this.formField === "actions") this.actionBtnIdx = 0;
	}
	private cycleModel(delta: -1 | 1): void {
		const options = ["", ...this.deps.getAvailableModels().map((m) => m.fullId)];
		if (this.draft.model && !options.includes(this.draft.model)) options.push(this.draft.model);
		this.applyModelToDraft(options[(options.indexOf(this.draft.model) + delta + options.length) % options.length] ?? "");
	}
	private cycleThinking(delta: -1 | 1): void {
		const supported = this.getSupportedThinkingForDraft();
		if (!supported.length) return;
		this.draft.thinking = supported[(Math.max(0, supported.indexOf(this.draft.thinking)) + delta + supported.length) % supported.length]!;
		this.formNote = undefined;
	}

	private handleFormInput(data: string, ch: string | undefined): void {
		if (this.editConfirmDelete) {
			if (isConfirmYes(data, ch)) {
				this.editConfirmDelete = false;
				if (this.editingOriginalName) this.executeDelete(this.editingOriginalName, this.editingOriginalScope);
			} else if (isConfirmNo(data, ch)) this.editConfirmDelete = false;
			return;
		}
		if (matchesKey(data, "ctrl+s")) { this.saveDraft(); return; }
		if (matchesKey(data, "escape")) {
			this.editConfirmDelete = false;
			this.formError = undefined;
			this.formNote = undefined;
			if (this.returnCreateCallbacks) this.close(); else this.view = "list";
			return;
		}
		if (matchesKey(data, "tab") || isNext(data)) return this.moveFormField(1);
		if (matchesKey(data, "shift+tab") || isPrev(data)) return this.moveFormField(-1);

		if (this.formField === "name") {
			if (isEnter(data)) return this.moveFormField(1);
			const pasted = extractBracketedPasteText(data);
			if (pasted !== undefined) {
				const clean = pasted.replace(/\s+/g, "-").toLowerCase();
				if (clean) { this.draft.name += clean; this.formError = undefined; }
				return;
			}
			const field = createTextFieldState(this.draft.name);
			if (handleTextFieldKey(field, data, { multiline: false }) === "edited") {
				this.draft.name = field.value;
				this.formError = undefined;
			}
			return;
		}
		if (this.formField === "systemPrompt") {
			const cur = this.draft.systemPrompt ?? "";
			if (isEnter(data) || data === "\n") { this.draft.systemPrompt = `${cur}\n`; return; }
			const field = createTextFieldState(cur);
			if (handleTextFieldKey(field, data, { multiline: true }) === "edited") this.draft.systemPrompt = field.value;
			return;
		}

		if (ch === "j") return this.moveFormField(1);
		if (ch === "k") return this.moveFormField(-1);
		const left = matchesKey(data, "left") || ch === "h";
		const right = matchesKey(data, "right") || ch === "l";
		const act = isEnter(data) || ch === " ";

		if (this.formField === "scope" && (left || right || act)) {
			this.draft.scope = this.hasProjectScope() ? (this.draft.scope === "project" ? "global" : "project") : "global";
		} else if (this.formField === "model") {
			if (left) this.cycleModel(-1); else if (right) this.cycleModel(1); else if (act) this.openPicker("model");
		} else if (this.formField === "thinking") {
			if (left) this.cycleThinking(-1); else if (right || act) this.cycleThinking(1);
		} else if ((this.formField === "skills" || this.formField === "tools" || this.formField === "mcpServers") && act) {
			this.openPicker(this.formField === "mcpServers" ? "mcp" : this.formField);
		} else if (this.formField === "actions") {
			const btnCount = this.editingOriginalName ? 3 : 2;
			if (left) this.actionBtnIdx = (this.actionBtnIdx - 1 + btnCount) % btnCount;
			else if (right) this.actionBtnIdx = (this.actionBtnIdx + 1) % btnCount;
			else if (act) {
				if (this.actionBtnIdx === 0) this.saveDraft();
				else if (this.actionBtnIdx === 1) this.view = "list";
				else if (this.editingOriginalName) this.editConfirmDelete = true;
			}
		}
	}

	private scrollSkillPreview(delta: number): void {
		this.skillPreviewScroll = Math.max(0, Math.min(this.lastSkillPreviewMaxScroll, this.skillPreviewScroll + delta));
	}
	private cycleTargetSkillGroup(rows: readonly PickerRowItem[]): void {
		const target = this.selectedSkillGroup ?? rows[clampIndex(this.pickerCursor, rows.length)]?.group;
		if (target) this.cycleSkillGroupIds(rows.filter((r) => (r.group ?? "local") === target).map((r) => r.id));
	}
	private toggleSelectedSkillOrGroup(rows: readonly PickerRowItem[]): void {
		if (this.skillsSortMode === "group" && this.selectedSkillGroup !== undefined) return this.toggleSkillGroupCollapse(this.selectedSkillGroup, true);
		const sel = rows[clampIndex(this.pickerCursor, rows.length)];
		if (sel) this.cycleSkillPickerState(sel.id);
	}
	private toggleSortMode(): void {
		this.skillsSortMode = this.skillsSortMode === "group" ? "alpha" : "group";
		this.selectedSkillGroup = undefined;
		this.pickerCursor = 0;
		this.pickerScroll = 0;
	}

	private handlePickerInput(data: string, ch: string | undefined): void {
		const rows = this.getPickerRows();
		const isSkills = this.pickerKind === "skills";
		if (matchesKey(data, "ctrl+s") && this.pickerKind !== "model") {
			this.pickerFilterMode = false;
			this.commitPicker();
			return;
		}
		if (isSkills) {
			if (this.pickerFilterMode) {
				if (matchesKey(data, "escape")) {
					this.pickerQuery = "";
					this.pickerFilterMode = false;
					this.pickerCursor = 0;
					this.selectedSkillGroup = undefined;
					return;
				}
				if (isEnter(data)) {
					this.pickerFilterMode = false;
					return;
				}
				if (isNext(data) || isPrev(data)) {
					this.moveSkillPickerCursor(rows, isNext(data) ? 1 : -1, false);
					return;
				}
				const field = createTextFieldState(this.pickerQuery);
				if (handleTextFieldKey(field, data, { multiline: false }) === "edited") {
					this.pickerQuery = field.value;
					this.pickerCursor = 0;
					this.selectedSkillGroup = undefined;
				}
				return;
			}
			if (matchesKey(data, "tab") || matchesKey(data, "shift+tab")) {
				if (this.splitPreviewVisible) this.pickerFocus = this.pickerFocus === "list" ? "preview" : "list";
				return;
			}
			const page = Math.max(4, this.lastSkillPreviewViewportH - 2);
			if (this.splitPreviewVisible && matchesKey(data, "pageDown")) return this.scrollSkillPreview(page);
			if (this.splitPreviewVisible && matchesKey(data, "pageUp")) return this.scrollSkillPreview(-page);
			if (this.pickerFocus === "preview") {
				const half = Math.max(3, Math.floor(this.lastSkillPreviewViewportH / 2));
				if (matchesKey(data, "escape") || ch === "q" || matchesKey(data, "left") || ch === "h") this.pickerFocus = "list";
				else if (ch === "j" || isNext(data)) this.scrollSkillPreview(1);
				else if (ch === "k" || isPrev(data)) this.scrollSkillPreview(-1);
				else if (ch === "J" || matchesKey(data, "shift+down")) this.scrollSkillPreview(page);
				else if (ch === "K" || matchesKey(data, "shift+up")) this.scrollSkillPreview(-page);
				else if (matchesKey(data, "ctrl+d")) this.scrollSkillPreview(half);
				else if (matchesKey(data, "ctrl+u")) this.scrollSkillPreview(-half);
				else if (ch === "g" || matchesKey(data, "home")) this.skillPreviewScroll = 0;
				else if (ch === "G" || matchesKey(data, "end")) this.skillPreviewScroll = this.lastSkillPreviewMaxScroll;
				else if (ch === " ") this.toggleSelectedSkillOrGroup(rows);
				else if (ch === "s" || ch === "S") this.toggleSortMode();
				else if (ch === "A" || matchesKey(data, "ctrl+a")) this.cycleSkillGroupIds(rows.map((r) => r.id));
				else if (matchesKey(data, "ctrl+g")) this.cycleTargetSkillGroup(rows);
				else if (isEnter(data)) {
					if (this.skillsSortMode === "group" && this.selectedSkillGroup !== undefined) this.toggleSkillGroupCollapse(this.selectedSkillGroup, true);
					else this.pickerFocus = "list";
				}
				return;
			}
			if (matchesKey(data, "shift+down") || ch === "J") return this.scrollSkillPreview(3);
			if (matchesKey(data, "shift+up") || ch === "K") return this.scrollSkillPreview(-3);
			if (matchesKey(data, "escape") || ch === "q") { this.view = "form"; return; }
			if (ch === "/") { this.pickerFilterMode = true; return; }
			if (isNext(data) || ch === "j") { this.moveSkillPickerCursor(rows, 1, false); return; }
			if (isPrev(data) || ch === "k") { this.moveSkillPickerCursor(rows, -1, false); return; }
			if (matchesKey(data, "ctrl+d")) { this.moveSkillPickerCursor(rows, 6, false); return; }
			if (matchesKey(data, "ctrl+u")) { this.moveSkillPickerCursor(rows, -6, false); return; }
			if (ch === "g" || matchesKey(data, "home")) {
				const dRows = this.buildSkillPickerDisplayRows(rows);
				this.pickerCursor = 0;
				this.selectedSkillGroup = dRows[0]?.kind === "header" ? dRows[0].group : undefined;
				this.pickerScroll = 0;
				return;
			}
			if (ch === "G" || matchesKey(data, "end")) {
				const dRows = this.buildSkillPickerDisplayRows(rows);
				const last = dRows[dRows.length - 1];
				if (last?.kind === "header") { this.selectedSkillGroup = last.group; this.pickerCursor = last.firstItemIdx; }
				else if (last?.kind === "item") { this.selectedSkillGroup = undefined; this.pickerCursor = last.itemIdx; }
				return;
			}
			if (this.skillsSortMode === "group" && !this.pickerQuery.trim()) {
				if (matchesKey(data, "left") || ch === "h") {
					const grp = this.selectedSkillGroup ?? rows[clampIndex(this.pickerCursor, rows.length)]?.group ?? "local";
					if (!this.collapsedSkillGroups.has(grp)) this.toggleSkillGroupCollapse(grp, true);
					else this.selectedSkillGroup = grp;
					return;
				}
				if ((matchesKey(data, "right") || ch === "l") && this.selectedSkillGroup !== undefined) {
					if (this.collapsedSkillGroups.has(this.selectedSkillGroup)) this.toggleSkillGroupCollapse(this.selectedSkillGroup, true);
					else this.moveSkillPickerCursor(rows, 1, false);
					return;
				}
				if (ch === "c") {
					const grp = this.selectedSkillGroup ?? rows[clampIndex(this.pickerCursor, rows.length)]?.group ?? "local";
					if (rows.length > 0) this.toggleSkillGroupCollapse(grp, true);
					return;
				}
			}
			if (ch === " ") { this.toggleSelectedSkillOrGroup(rows); return; }
			if (ch === "C" || matchesKey(data, "ctrl+e")) { if (this.skillsSortMode === "group") this.toggleAllSkillGroupsCollapse(rows); return; }
			if (matchesKey(data, "ctrl+g")) return this.cycleTargetSkillGroup(rows);
			if (ch === "s" || ch === "S") return this.toggleSortMode();
			if (ch === "A" || matchesKey(data, "ctrl+a")) { this.cycleSkillGroupIds(rows.map((r) => r.id)); return; }
			if (isEnter(data)) {
				if (this.skillsSortMode === "group" && this.selectedSkillGroup !== undefined) {
					this.toggleSkillGroupCollapse(this.selectedSkillGroup, true);
					return;
				}
				if (this.splitPreviewVisible) {
					this.pickerFocus = "preview";
					return;
				}
				return this.commitPicker();
			}
			return;
		}
		if (matchesKey(data, "escape")) { this.view = "form"; return; }
		if (isNext(data) || isPrev(data)) {
			const delta = isNext(data) ? 1 : -1;
			if (rows.length) this.pickerCursor = clampIndex(this.pickerCursor + delta, rows.length);
			return;
		}
		if (this.pickerKind === "model") {
			if (isEnter(data)) {
				const sel = rows[clampIndex(this.pickerCursor, rows.length)];
				if (sel) this.applyModelToDraft(sel.id);
				this.view = "form";
				this.formField = "thinking";
				return;
			}
		} else {
			if (ch === " ") {
				const sel = rows[clampIndex(this.pickerCursor, rows.length)];
				if (sel) this.pickerSelected.has(sel.id) ? this.pickerSelected.delete(sel.id) : this.pickerSelected.add(sel.id);
				return;
			}
			if (matchesKey(data, "ctrl+a")) {
				const all = rows.length > 0 && rows.every((r) => this.pickerSelected.has(r.id));
				for (const r of rows) all ? this.pickerSelected.delete(r.id) : this.pickerSelected.add(r.id);
				return;
			}
			if (isEnter(data)) return this.commitPicker();
		}
		const field = createTextFieldState(this.pickerQuery);
		if (handleTextFieldKey(field, data, { multiline: false }) === "edited") {
			this.pickerQuery = field.value;
			this.pickerCursor = 0;
			this.selectedSkillGroup = undefined;
		}
	}

	handleMouse(event: TuiMouseEvent): TuiMouseEventResult {
		if (!this.openFlag) return { handled: false, render: false };
		if (event.type === "wheel") {
			const delta: -1 | 1 = (event.wheelDelta ?? 0) > 0 ? 1 : -1;
			if (this.view === "list") {
				const n = this.deps.store.getAll().length;
				if (n) this.listCursor = clampIndex(this.listCursor + delta, n);
			} else if (this.view === "form") {
				if (this.lastFormMaxScroll > 0) this.formScroll = Math.max(0, Math.min(this.lastFormMaxScroll, this.formScroll + delta * 2));
				else this.moveFormField(delta);
			} else if (
				this.view === "picker" && this.pickerKind === "skills" && this.previewBounds &&
				event.x >= this.previewBounds.x && event.x < this.previewBounds.x + this.previewBounds.width &&
				event.y >= this.previewBounds.y && event.y < this.previewBounds.y + this.previewBounds.height
			) {
				this.scrollSkillPreview(delta * 3);
			} else {
				const rows = this.getPickerRows();
				if (this.pickerKind === "skills") this.moveSkillPickerCursor(rows, delta, false);
				else if (rows.length) this.pickerCursor = clampIndex(this.pickerCursor + delta, rows.length);
			}
			return { handled: true, render: true };
		}
		if (event.type !== "click" || event.button !== "left") return { handled: true, render: false };
		const hit = this.hits.hitTest(event.x, event.y);
		if (hit) { hit(); return { handled: true, render: true }; }
		const b = this.modalBounds;
		if (b && (event.x < b.x || event.x >= b.x + b.width || event.y < b.y || event.y >= b.y + b.height)) {
			this.close();
			return { handled: true, render: true };
		}
		return { handled: true, render: false };
	}

	composite(screen: string[], totalWidth: number, termHeight: number, cursorVisible = true): void {
		if (!this.openFlag) return;
		this.cursorVisible = cursorVisible;
		this.hits.clear();
		if (this.view === "picker" && this.pickerKind === "skills" && totalWidth >= 88) {
			const items = this.getPickerRows();
			const modalW = Math.max(84, Math.min(totalWidth - 4, Math.min(156, Math.max(104, Math.floor(totalWidth * 0.92)))));
			const modalH = Math.max(14, Math.min(termHeight - 4, Math.max(20, Math.floor(termHeight * 0.84))));
			const leftW = Math.max(36, Math.min(48, Math.round(modalW * 0.37)));
			const rightW = Math.max(36, modalW - leftW - 1);
			const startRow = Math.max(1, Math.floor((termHeight - modalH) / 2));
			const startCol = Math.max(2, Math.floor((totalWidth - modalW) / 2));
			const rightX = startCol + leftW + 1;
			this.modalBounds = { x: startCol, y: startRow, width: modalW, height: modalH };
			this.previewBounds = { x: rightX, y: startRow, width: rightW, height: modalH };
			this.splitPreviewVisible = true;
			this.hits.add(startCol, startRow, leftW, modalH, () => { this.pickerFocus = "list"; });
			this.hits.add(rightX, startRow, rightW, modalH, () => { this.pickerFocus = "preview"; });
			const selectedSkill = items.length && !(this.skillsSortMode === "group" && this.selectedSkillGroup !== undefined) ? items[clampIndex(this.pickerCursor, items.length)] : undefined;
			const leftBox = renderBoxPane({
				title: "Preset · Skills",
				width: leftW,
				height: modalH,
				focused: this.pickerFocus === "list",
				lines: this.renderPickerBody(leftW - 2, Math.max(4, modalH - 2), startCol + 1, startRow + 1, items, true),
			});
			const rightBox = this.renderSkillPreviewBox(selectedSkill, items, rightX, startRow, rightW, modalH);
			return blitBoxIntoScreen(screen, joinColumns(leftBox, rightBox, leftW, rightW, 1), startCol, startRow, modalW, totalWidth);
		}
		this.previewBounds = undefined;
		this.splitPreviewVisible = false;
		if (this.pickerFocus !== "list") this.pickerFocus = "list";
		const modalW = Math.max(24, Math.min(totalWidth - 2, Math.max(34, Math.min(totalWidth - 4, 92))));
		const maxModalH = termHeight - 4 >= 8 ? termHeight - 4 : Math.max(6, termHeight - 2);
		const fitModal = (targetH: number) => {
			const h = Math.max(6, Math.min(maxModalH, targetH));
			const row = Math.max(1, Math.floor((termHeight - h) / 2));
			const col = Math.max(1, Math.floor((totalWidth - modalW) / 2));
			this.modalBounds = { x: col, y: row, width: modalW, height: h };
			return { h, row, col };
		};
		if (this.view === "apply-confirm" && this.applyConfirmPreset && this.applyConfirmImpact) {
			const { h, row, col } = fitModal(Math.min(20, Math.max(11, 8 + this.applyConfirmImpact.changedFields.length + this.applyConfirmImpact.cacheReasons.length)));
			return blitBoxIntoScreen(screen, renderApplyPresetConfirmBox(this.applyConfirmPreset, this.applyConfirmImpact, modalW, h), col, row, modalW, totalWidth);
		}
		const pickerItems = this.view === "picker" ? this.getPickerRows() : undefined;
		const listLen = this.deps.store.getAll().length;
		const targetH = this.view === "form" ? 20
			: this.view === "list" ? (listLen ? Math.min(24, Math.max(12, listLen + 8)) : 11)
			: Math.min(24, Math.max(11, (pickerItems?.length ?? 0) + (this.pickerKind === "skills" && this.skillsSortMode === "group" ? 9 : 6)));
		const { h: modalH, row: startRow, col: startCol } = fitModal(targetH);
		const innerW = modalW - 2;
		const bodyH = Math.max(4, modalH - 2);
		const [title, lines] = this.view === "list"
			? [this.applyMode ? "Apply Preset" : "Subagent Presets", this.renderListBody(innerW, bodyH, startCol + 1, startRow + 1)]
			: this.view === "form"
				? [this.editingOriginalName ? `Edit Preset · @${this.editingOriginalName}` : "New Preset", this.renderFormBody(innerW, bodyH, startCol + 1, startRow + 1)]
				: [`Preset · ${PICKER_LABELS[this.pickerKind]}`, this.renderPickerBody(innerW, bodyH, startCol + 1, startRow + 1, pickerItems, false)];
		blitBoxIntoScreen(screen, renderBoxPane({ title, width: modalW, height: modalH, focused: true, lines }), startCol, startRow, modalW, totalWidth);
	}

	private renderListBody(innerW: number, bodyH: number, originX: number, originY: number): string[] {
		const presets = this.deps.store.getAll();
		const rows: string[] = [];
		const countInfo = `${presets.length} preset${presets.length === 1 ? "" : "s"}`;
		const maxToolbarX = originX + innerW - (countInfo.length + 1);
		const cur = () => presets[this.listCursor];
		const hasApplied = Boolean(this.deps.getAppliedPresetName?.());
		const btns: Array<[string, string, boolean, () => void]> = [
			["[N]ew", PALETTE.ink, false, () => this.startCreateForm()],
			...(presets.length ? [
				...(this.applyMode && this.deps.onApplyPresetInPlace
					? [
						["[A]pply", PALETTE.focus, true, () => { const p = cur(); if (p) this.openApplyConfirm(p); }] as [string, string, boolean, () => void],
						["[E]dit", PALETTE.inkMuted, false, () => { const p = cur(); if (p) this.startEditForm(p); }] as [string, string, boolean, () => void],
					]
					: [
						["[E]dit", PALETTE.ink, false, () => { const p = cur(); if (p) this.startEditForm(p); }] as [string, string, boolean, () => void],
					]),
				["[D]elete", PALETTE.inkMuted, false, () => { const p = cur(); if (p) this.confirmDeleteName = p.name; }] as [string, string, boolean, () => void],
				...(!this.applyMode && this.deps.onApplyPresetInPlace ? [["[A]pply", PALETTE.focus, false, () => { const p = cur(); if (p) this.openApplyConfirm(p); }] as [string, string, boolean, () => void]] : []),
			] : []),
			...(hasApplied && this.deps.onRevertAppliedPreset ? [["[R]evert", PALETTE.accent, false, () => { this.executeRevertAppliedPreset(); }] as [string, string, boolean, () => void]] : []),
		];
		let bx = originX + 1;
		const leftBar = ` ${btns.map(([lbl, col, bold, fn]) => {
			const w = Math.min(lbl.length, maxToolbarX - bx);
			if (w > 0) this.hits.add(bx, originY, w, 1, fn);
			bx += lbl.length + 3;
			if (lbl.startsWith("[") && lbl[2] === "]") {
				return `${paint(lbl.slice(0, 3), PALETTE.inkMuted)}${bold ? paint(lbl.slice(3), col, PALETTE.bold) : paint(lbl.slice(3), col)}`;
			}
			return bold ? paint(lbl, col, PALETTE.bold) : paint(lbl, col);
		}).join(paint(" · ", PALETTE.border))}`;
		rows.push(fillRow(leftBar, `${paint(countInfo, PALETTE.inkMuted)} `, innerW), paint("─".repeat(innerW), PALETTE.border));

		const footerLines = bodyH >= 10 ? 4 : 2;
		const listH = Math.max(2, bodyH - rows.length - footerLines);
		if (!presets.length) {
			rows.push("", padRight(`  ${paint("No presets configured yet.", PALETTE.inkMuted)}`, innerW));
			while (rows.length < bodyH) rows.push("");
			return rows.slice(0, bodyH);
		}
		this.listCursor = clampIndex(this.listCursor, presets.length);
		this.listScroll = ensureScrollVisible(this.listCursor, this.listScroll, listH, presets.length);
		const appliedName = this.deps.getAppliedPresetName?.();
		for (let i = 0; i < Math.min(listH, presets.length - this.listScroll); i++) {
			const idx = this.listScroll + i;
			const p = presets[idx]!;
			const isSel = idx === this.listCursor;
			const isApplied = appliedName === p.name;
			const scopeTag = p.scope === "global" ? "glob" : "proj";
			const dot = isApplied ? (isSel ? "●" : paint("●", PALETTE.success)) : " ";
			const rightMeta = `${p.model || "inherit"} · ${p.thinking} · ${scopeTag} `;
			const left = isSel
				? ` ${dot} @${p.name}${isApplied ? " [active]" : ""}`
				: ` ${dot} ${paint(`@${p.name}`, PALETTE.ink)}${isApplied ? ` ${paint("[active]", PALETTE.success)}` : ""}`;
			const rightFit = truncateToWidth(rightMeta, Math.max(8, innerW - visibleWidth(left) - 2), "…");
			const line = fillRow(left, isSel ? rightFit : paint(rightFit, PALETTE.inkMuted), innerW);
			this.hits.add(originX, originY + rows.length, innerW, 1, () => {
				if (this.listCursor === idx) this.startEditForm(p);
				else { this.listCursor = idx; this.confirmDeleteName = undefined; }
			});
			rows.push(isSel ? paintSelectedRow(line) : line);
		}
		while (rows.length < bodyH - footerLines) rows.push("");
		rows.push(paint("─".repeat(innerW), PALETTE.border));
		const sel = presets[this.listCursor]!;
		if (this.confirmDeleteName) {
			const name = this.confirmDeleteName;
			const confirmY = originY + rows.length;
			const c = buildConfirmRow(name, originX, innerW, () => this.executeDelete(name, this.deps.store.getByName(name)?.scope), () => { this.confirmDeleteName = undefined; });
			rows.push(c.line);
			for (const h of c.hits) this.hits.add(h.x, confirmY, h.width, 1, h.onClick);
		} else if (footerLines >= 4) {
			const kv = (lbl: string, val: string, muted = false, pad = 8) => `${paint(lbl.padEnd(pad), PALETTE.inkMuted)}${paint(val, muted ? PALETTE.inkMuted : PALETTE.ink)}`;
			const splitRow = (leftText: string, rightText: string) => {
				if (innerW < 58 || !rightText) return padRight(`  ${truncateToWidth(leftText, Math.max(8, innerW - 3), "…")}`, innerW);
				const colW = Math.floor((innerW - 4) / 2);
				const lCell = padRight(truncateToWidth(leftText, colW - 2, "…"), colW);
				const rCell = truncateToWidth(rightText, Math.max(8, innerW - 3 - colW), "…");
				return padRight(`  ${lCell}${rCell}`, innerW);
			};
			const visCount = sel.visibleSkills?.length ?? 0;
			const skillsSummary = sel.skills.length
				? `${summarizeList(sel.skills, "", 3)}${visCount ? ` (+${visCount} vis)` : ""}`
				: visCount ? `${summarizeList(sel.visibleSkills ?? [], "", 3)} (visible)` : "none";
			const toolsSummary = sel.tools.length ? summarizeList(sel.tools, "", 4) : "all";
			const mcpSummary = sel.mcpServers.length ? summarizeList(sel.mcpServers, "", 3) : "none";
			const preview = sel.systemPrompt?.trim().replace(/\s+/g, " ") ?? "";
			rows.push(
				splitRow(kv("Model", sel.model || "inherit parent", !sel.model, 8), kv("Thinking", sel.thinking, false, 10)),
				splitRow(kv("Skills", skillsSummary, skillsSummary === "none", 8), kv("Tools", toolsSummary, toolsSummary === "all", 10)),
				splitRow(kv("MCP", mcpSummary, mcpSummary === "none", 8), kv("Prompt", preview || "none", !preview, 10)),
			);
		} else {
			rows.push(padRight(`  ${paint(`@${sel.name}`, PALETTE.ink, PALETTE.bold)} ${paint(`· ${sel.model || "inherit"} · ${sel.thinking}`, PALETTE.inkMuted)}`, innerW));
		}
		while (rows.length < bodyH) rows.push("");
		return rows.slice(0, bodyH);
	}

	private renderFormBody(innerW: number, bodyH: number, originX: number, originY: number): string[] {
		const g = getGlyphs();
		const rows: string[] = [];
		const deferred: DeferredHit[] = [];
		let focusStart = 0;
		let focusEnd = 0;
		const markFocus = (start: number, span = 1) => { focusStart = start; focusEnd = start + span - 1; };
		const hasAlert = Boolean(this.formError || this.formNote);
		const footerH = 2 + (hasAlert ? 1 : 0);
		const scrollH = Math.max(3, bodyH - footerH);
		const labelPrefix = (f: FormField, label: string, pillAligned = false) => {
			const focused = this.formField === f;
			const lbl = paint(label.padEnd(10), focused ? PALETTE.focus : PALETTE.inkMuted, ...(focused ? [PALETTE.bold] : []));
			return `  ${lbl}${pillAligned ? " " : "  "}`;
		};
		const chevronFor = (f: FormField) => paint(`${g.caretRight} `, this.formField === f ? PALETTE.focus : PALETTE.border);
		const addRow = (field: FormField, label: string, value: string, right: string, onClick: () => void, pillAligned = false) => {
			if (this.formField === field) markFocus(rows.length);
			deferred.push({ rowStart: rows.length, rowSpan: 1, x: originX, width: innerW, onClick });
			rows.push(fillRow(`${labelPrefix(field, label, pillAligned)}${value}`, right, innerW));
		};

		if (scrollH >= 13) rows.push("");

		const hasProject = this.hasProjectScope();
		const nameVal = `${paint("@", PALETTE.inkMuted)}${renderInputText(
			this.draft.name, "reviewer", this.formField === "name", this.cursorVisible, PALETTE.ink, true,
		)}`;
		const scopeVal = (["project", "global"] as const)
			.map((sc) => pill(` ${sc} `, this.draft.scope === sc, PALETTE.inkMuted)).join(" ");
		const modelVal = this.draft.model
			? paint(this.draft.model, PALETTE.ink)
			: paint("inherit parent", PALETTE.inkMuted);
		addRow("name", "Name", nameVal, "", () => { this.formField = "name"; });
		addRow("scope", "Scope", scopeVal, hasProject ? "" : paint("global only ", PALETTE.inkMuted), () => {
			this.formField = "scope";
			if (hasProject) this.draft.scope = this.draft.scope === "project" ? "global" : "project";
		}, true);
		addRow("model", "Model", modelVal, chevronFor("model"), () => { this.formField = "model"; this.openPicker("model"); });

		const thinkRowIdx = rows.length;
		if (this.formField === "thinking") markFocus(thinkRowIdx);
		const supported = this.getSupportedThinkingForDraft();
		const levels = supported.includes(this.draft.thinking) ? supported : [...supported, this.draft.thinking];
		const fullW = levels.reduce((s, l) => s + l.length + 2, 0) + Math.max(0, levels.length - 1);
		const basePrefixW = 14;
		const tight = fullW > Math.max(8, innerW - basePrefixW - 1);
		const tPrefix = labelPrefix("thinking", "Thinking", !tight);
		const tPrefixW = visibleWidth(tPrefix);
		const maxEndX = originX + innerW;
		let pillX = originX + tPrefixW;
		const tParts = levels.map((lvl) => {
			const raw = tight ? lvl : ` ${lvl} `;
			const w = Math.min(raw.length, maxEndX - pillX);
			if (w > 0) deferred.push({ rowStart: thinkRowIdx, rowSpan: 1, x: pillX, width: w, onClick: () => { this.formField = "thinking"; this.draft.thinking = lvl; this.formNote = undefined; } });
			pillX += raw.length + 1;
			return pill(raw, this.draft.thinking === lvl, PALETTE.inkMuted);
		});
		rows.push(fillRow(`${tPrefix}${tParts.join(" ")}`, "", innerW));

		if (scrollH >= 11) rows.push("");

		const onSkills = this.draft.skills;
		const visSkills = this.draft.visibleSkills ?? [];
		const skillParts = [onSkills.length && paint(`● ${onSkills.length} on`, PALETTE.success, PALETTE.bold), visSkills.length && paint(`${g.modelOff} ${visSkills.length} visible`, PALETTE.accent, PALETTE.bold)].filter(Boolean);
		const mcpServers = this.deps.getAvailableMcpServers();
		const mcpTools = this.draft.mcpServers.reduce((a, n) => a + (mcpServers.find((s) => s.name === n)?.tools.length ?? 0), 0);
		const skillsVal = skillParts.length
			? `${skillParts.join(paint(" · ", PALETTE.border))} ${paint(`(${summarizeList([...onSkills, ...visSkills], "", 3)})`, PALETTE.inkMuted)}`
			: paint(`none (${this.deps.getAvailableSkills().length})`, PALETTE.inkMuted);
		const toolsVal = this.draft.tools.length
			? `${paint(`${this.draft.tools.length} selected`, PALETTE.success, PALETTE.bold)} ${paint(`(${summarizeList(this.draft.tools, "", 4)})`, PALETTE.inkMuted)}`
			: paint(`all (${this.deps.getAvailableTools().length})`, PALETTE.inkMuted);
		const mcpSummary = summarizeList(this.draft.mcpServers, "", 3);
		const mcpVal = this.draft.mcpServers.length
			? `${paint(`${this.draft.mcpServers.length} selected`, PALETTE.success, PALETTE.bold)} ${paint(`(${mcpSummary}${mcpTools ? ` · ${mcpTools} ${mcpTools === 1 ? "tool" : "tools"}` : ""})`, PALETTE.inkMuted)}`
			: paint(`none (${mcpServers.length})`, PALETTE.inkMuted);
		addRow("skills", "Skills", skillsVal, chevronFor("skills"), () => { this.formField = "skills"; this.openPicker("skills"); });
		addRow("tools", "Tools", toolsVal, chevronFor("tools"), () => { this.formField = "tools"; this.openPicker("tools"); });
		addRow("mcpServers", "MCP", mcpVal, chevronFor("mcpServers"), () => { this.formField = "mcpServers"; this.openPicker("mcp"); });

		if (scrollH >= 11) rows.push("");

		const pFocused = this.formField === "systemPrompt";
		const promptBodyH = Math.max(2, scrollH - rows.length - 1);
		const promptWrapW = Math.max(10, innerW - 6);
		const rawPrompt = this.draft.systemPrompt ?? "";
		const cursor = pFocused ? `${CURSOR_MARKER}${this.cursorVisible ? `${PALETTE.inverse} ${PALETTE.reset}` : " "}` : "";
		const contentLines = !rawPrompt
			? [renderInputText("", "Optional instructions…", pFocused, this.cursorVisible)]
			: wrapSystemPromptLines(rawPrompt, promptWrapW).slice(-promptBodyH).map((ln, i, a) => `${paint(ln, PALETTE.ink)}${i === a.length - 1 ? cursor : ""}`);
		const promptStart = rows.length;
		rows.push(padRight(`  ${paint("System Prompt", pFocused ? PALETTE.focus : PALETTE.inkMuted, ...(pFocused ? [PALETTE.bold] : []))}`, innerW));
		for (let i = 0; i < promptBodyH; i++) {
			rows.push(padRight(`  ${contentLines[i] ?? ""}`, innerW));
		}
		if (pFocused) markFocus(promptStart, 1 + promptBodyH);
		deferred.push({ rowStart: promptStart, rowSpan: 1 + promptBodyH, x: originX, width: innerW, onClick: () => { this.formField = "systemPrompt"; } });

		const maxScroll = Math.max(0, rows.length - scrollH);
		this.lastFormMaxScroll = maxScroll;
		this.formScroll = maxScroll === 0 ? 0 : Math.max(0, Math.min(maxScroll, focusStart < this.formScroll ? focusStart : focusEnd >= this.formScroll + scrollH ? focusEnd - scrollH + 1 : this.formScroll));
		const visEnd = this.formScroll + scrollH;
		for (const h of deferred) {
			const s = Math.max(h.rowStart, this.formScroll);
			const e = Math.min(h.rowStart + h.rowSpan, visEnd);
			const w = Math.min(h.width, originX + innerW - h.x);
			if (e > s && w > 0) this.hits.add(h.x, originY + (s - this.formScroll), w, e - s, h.onClick);
		}
		const out = rows.slice(this.formScroll, visEnd);
		while (out.length < scrollH) out.push("");

		if (hasAlert) {
			const alertMsg = this.formError
				? paint(`! ${this.formError}`, PALETTE.danger, PALETTE.bold)
				: paint(`${g.diamond} ${this.formNote}`, PALETTE.accent);
			out.push(padRight(`  ${alertMsg}`, innerW));
		}
		out.push(paint("─".repeat(innerW), PALETTE.border));

		const actY = originY + out.length;
		const actFocused = this.formField === "actions" || this.editConfirmDelete;
		if (this.editConfirmDelete && this.editingOriginalName) {
			const c = buildConfirmRow(
				this.editingOriginalName, originX, innerW,
				() => {
					this.editConfirmDelete = false;
					if (this.editingOriginalName) this.executeDelete(this.editingOriginalName, this.editingOriginalScope);
				},
				() => { this.editConfirmDelete = false; },
			);
			out.push(c.line);
			for (const h of c.hits) this.hits.add(h.x, actY, h.width, 1, h.onClick);
		} else {
			const saveLbl = innerW < 42 ? " Save " : " [Ctrl+S] Save ";
			const cancelLbl = " Cancel ";
			const saveFocused = actFocused && this.actionBtnIdx === 0;
			const cancelFocused = actFocused && this.actionBtnIdx === 1;
			const saveStyled = saveFocused
				? `${PALETTE.inverse}${PALETTE.bold}${saveLbl}${PALETTE.reset}`
				: innerW < 42
					? paint(saveLbl, PALETTE.success, PALETTE.bold)
					: ` ${paint("[Ctrl+S]", PALETTE.inkMuted)} ${paint("Save", PALETTE.success, PALETTE.bold)} `;
			const cancelStyled = cancelFocused
				? `${PALETTE.inverse}${PALETTE.bold}${cancelLbl}${PALETTE.reset}`
				: paint(cancelLbl, PALETTE.inkMuted);
			const leftActs = ` ${saveStyled} ${cancelStyled}`;
			this.hits.add(originX + 1, actY, saveLbl.length, 1, () => this.saveDraft());
			this.hits.add(originX + 1 + saveLbl.length + 1, actY, cancelLbl.length, 1, () => { this.editConfirmDelete = false; this.formError = undefined; this.view = "list"; });

			let rightAct = "";
			if (this.editingOriginalName) {
				const delLbl = " Delete ";
				const delFocused = actFocused && this.actionBtnIdx === 2;
				rightAct = `${delFocused ? `${PALETTE.inverse}${PALETTE.danger}${PALETTE.bold}${delLbl}${PALETTE.reset}` : paint(delLbl, PALETTE.danger)} `;
				this.hits.add(originX + Math.max(0, innerW - delLbl.length - 1), actY, delLbl.length, 1, () => { this.formField = "actions"; this.actionBtnIdx = 2; this.editConfirmDelete = true; });
			}
			out.push(fillRow(leftActs, rightAct, innerW));
		}

		return out.slice(0, bodyH);
	}

	private renderSkillPreviewBox(item: PickerRowItem | undefined, allItems: readonly PickerRowItem[], originX: number, originY: number, width: number, height: number): string[] {
		const innerW = Math.max(12, width - 2);
		const viewportH = Math.max(1, height - 2);
		const focused = this.pickerFocus === "preview";
		const g = getGlyphs();
		const syncKey = (k: string) => { if (k !== this.lastSkillPreviewKey) { this.lastSkillPreviewKey = k; this.skillPreviewScroll = 0; } };
		const clampScroll = (total: number) => {
			const max = Math.max(0, total - viewportH);
			this.lastSkillPreviewMaxScroll = max;
			this.lastSkillPreviewViewportH = viewportH;
			this.skillPreviewScroll = Math.max(0, Math.min(max, this.skillPreviewScroll));
			return max;
		};

		if (this.skillsSortMode === "group" && this.selectedSkillGroup !== undefined) {
			const grp = this.selectedSkillGroup;
			syncKey(`group:${grp}`);
			const grpEntries = this.toPickerSkillEntries(allItems.filter((it) => (it.group ?? "local") === grp));
			const collapsed = !this.pickerQuery.trim() && this.collapsedSkillGroups.has(grp);
			const lines = renderSharedSkillGroupInspectorLines({ group: grp, entries: grpEntries, innerW });
			clampScroll(lines.length);
			return renderBoxPane({ title: `Skill Group · ${grp}`, rightLabel: collapsed ? "collapsed" : "expanded", width, height, focused, lines: lines.slice(this.skillPreviewScroll, this.skillPreviewScroll + viewportH) });
		}

		syncKey(item ? `${item.id}:${item.filePath ?? ""}:${item.content?.length ?? 0}` : "");
		let lines: string[] = [];
		let modeRowIdx = -1;
		const pillHits: Array<[number, number, PresetSkillState]> = [];
		if (!item) {
			lines = [paint("  No matching skill selected.", PALETTE.inkMuted)];
		} else {
			const presetState = this.getSkillPickerState(item.id);
			let col = visibleWidth("  Preset  ");
			const modes: Array<[PresetSkillState, string, string]> = [["off", " ○ Off ", PALETTE.inkMuted], ["visible", ` ${g.modelOff} Visible `, PALETTE.accent], ["on", " ● On ", PALETTE.success]];
			const modeRow = `  ${paint("Preset", PALETTE.inkMuted)}  ${modes.map(([ms, raw, color]) => {
				const w = visibleWidth(raw);
				pillHits.push([col, w, ms]);
				col += w + 1;
				return pill(raw, presetState === ms, color);
			}).join(" ")}`;
			const metaLines = [modeRow];
			if (item.filePath) metaLines.push(`  ${paint("Path ", PALETTE.inkMuted)}${paint(truncateToWidth(item.filePath, Math.max(10, innerW - 9), "…"), PALETTE.inkMuted)}`);
			const bodyText = item.content !== undefined
				? normalizeLineEndings(item.content).replace(/^---\n[\s\S]*?\n---\n?/, "").trim() || normalizeLineEndings(item.content).trim()
				: item.filePath ? readSkillMarkdownBody(item.filePath, this.getSkillContentCache()) : undefined;
			const headerProbe = `  ${paint(item.label, PALETTE.ink, PALETTE.bold)}  ${paint(item.group ?? "local", PALETTE.inkMuted)}`;
			modeRowIdx = visibleWidth(headerProbe) <= innerW ? 1 : 2;
			lines = renderSharedSkillDetailLines({
				name: item.label,
				group: item.group ?? "local",
				description: item.detail && item.detail !== "skill" && !item.isUnavailable ? item.detail : undefined,
				metaLines,
				markdownBody: bodyText,
				emptyBodyNote: item.isUnavailable ? "(Saved skill — not currently discovered)" : item.filePath ? "(Could not read skill file)" : "(No SKILL.md file path available)",
				innerW,
				markdown: this.getMarkdownRenderer(),
			});
		}
		const maxScroll = clampScroll(lines.length);
		if (item && modeRowIdx >= this.skillPreviewScroll && modeRowIdx < this.skillPreviewScroll + viewportH) {
			const pillY = originY + 1 + (modeRowIdx - this.skillPreviewScroll);
			for (const [offset, w, st] of pillHits) {
				const hitW = Math.min(w, innerW - offset);
				if (offset < innerW && hitW > 0) this.hits.add(originX + 1 + offset, pillY, hitW, 1, () => this.setSkillPickerState(item.id, st));
			}
		}
		const pct = maxScroll > 0 ? `${Math.round((this.skillPreviewScroll / maxScroll) * 100)}%` : undefined;
		return renderBoxPane({
			title: item ? `SKILL.md · ${item.label}` : "SKILL.md",
			bottomRight: pct ? paint(pct, focused ? PALETTE.accent : PALETTE.inkMuted) : undefined,
			width, height, focused,
			lines: lines.slice(this.skillPreviewScroll, this.skillPreviewScroll + viewportH),
		});
	}

	private renderPickerBody(innerW: number, bodyH: number, originX: number, originY: number, precomputed?: readonly PickerRowItem[], compact = false): string[] {
		const g = getGlyphs();
		const isSkills = this.pickerKind === "skills";
		const items = precomputed ?? this.getPickerRows();
		const listFocused = !(compact && this.pickerFocus === "preview");
		const rows: string[] = [];
		const sortModeLbl = this.skillsSortMode === "group" ? "Group" : "A-Z";
		const sortPill = isSkills ? `[S] ${sortModeLbl}` : "";
		const sortStyled = isSkills ? `${paint("[S]", PALETTE.inkMuted)} ${paint(sortModeLbl, PALETTE.ink)}` : "";
		let onN = 0;
		if (isSkills) for (const st of this.pickerSkillStates.values()) { if (st === "on") onN++; }
		const countMeta = this.pickerKind === "model" ? `${items.length} ` : isSkills ? `${onN}/${items.length} ` : `${this.pickerSelected.size}/${items.length} `;
		const filterRight = isSkills ? `${paint(countMeta, PALETTE.inkMuted)}${paint("· ", PALETTE.border)}${sortStyled} ` : paint(countMeta, PALETTE.inkMuted);
		const filterRow = isSkills
			? renderSharedSkillFilterBar({ query: this.pickerQuery, focused: listFocused && this.pickerFilterMode, cursorVisible: this.cursorVisible, rightStyled: filterRight, width: innerW })
			: renderSearchBarRow({
				query: this.pickerQuery,
				placeholder: this.pickerKind === "model" ? "Search or type provider/model…" : "Search…",
				width: innerW,
				rightStyled: filterRight,
				focused: listFocused,
				cursorVisible: this.cursorVisible,
				prefixBold: listFocused,
			});
		rows.push(filterRow, paint("─".repeat(innerW), PALETTE.border));
		if (isSkills) {
			const sortX = originX + Math.max(0, innerW - sortPill.length - 1);
			this.hits.add(originX, originY, Math.max(1, sortX - originX), 1, () => { this.pickerFocus = "list"; this.pickerFilterMode = true; });
			if (sortPill) this.hits.add(sortX, originY, sortPill.length, 1, () => { this.pickerFocus = "list"; this.pickerFilterMode = false; this.toggleSortMode(); });
		}

		const footerH = this.pickerKind === "model" ? 0 : 2;
		const listH = Math.max(2, bodyH - rows.length - footerH);
		if (!items.length) rows.push(padRight(`  ${paint("No matching items.", PALETTE.inkMuted)}`, innerW));
		else if (isSkills) this.renderSkillPickerRows(rows, items, innerW, listH, originX, originY, listFocused, compact);
		else this.renderSimplePickerRows(rows, items, innerW, listH, originX, originY);

		if (footerH > 0) {
			while (rows.length < bodyH - footerH) rows.push("");
			rows.push(paint("─".repeat(innerW), PALETTE.border));
			const footerY = originY + rows.length;
			const applyBtn = isSkills ? (innerW < 42 ? "[^S] Apply" : "[Ctrl+S] Apply") : "Apply";
			const backBtn = "Cancel";
			const hint = isSkills ? (compact && innerW < 42 ? "[A]·[C] " : "[A]ll · [C] fold ") : "[^A] all ";
			rows.push(fillRow(` ${paint(applyBtn, PALETTE.success, PALETTE.bold)}${paint(" · ", PALETTE.border)}${paint(backBtn, PALETTE.inkMuted)}`, paint(hint, PALETTE.inkMuted), innerW));
			this.hits.add(originX + 1, footerY, applyBtn.length, 1, () => this.commitPicker());
			this.hits.add(originX + 1 + applyBtn.length + 3, footerY, backBtn.length, 1, () => { this.view = "form"; });
		}
		while (rows.length < bodyH) rows.push("");
		return rows.slice(0, bodyH);
	}

	private renderSkillPickerRows(rows: string[], items: readonly PickerRowItem[], innerW: number, listH: number, originX: number, originY: number, listFocused: boolean, compact: boolean): void {
		const g = getGlyphs();
		const displayRows = this.buildSkillPickerDisplayRows(items);
		this.pickerCursor = clampIndex(this.pickerCursor, items.length);
		const resolved = this.resolveSkillCursorDisplayIdx(items, displayRows);
		this.selectedSkillGroup = resolved.selectedGroup;
		this.pickerScroll = computeSharedSkillScroll(displayRows, resolved.cursorDisplayIdx, resolved.selectedGroup, this.pickerScroll, listH);
		for (let i = 0; i < Math.min(listH, displayRows.length - this.pickerScroll); i++) {
			const row = displayRows[this.pickerScroll + i]!;
			const rowY = originY + rows.length;
			if (row.kind === "header") {
				const selHdr = resolved.selectedGroup === row.group;
				rows.push(
					renderSharedSkillGroupHeaderRow({
						group: row.group,
						count: row.count,
						enabledCount: row.enabledCount,
						collapsed: row.collapsed,
						selected: selHdr,
						focused: listFocused,
						width: innerW,
					}),
				);
				this.hits.add(originX, rowY, innerW, 1, () => { this.pickerFocus = "list"; this.pickerCursor = row.firstItemIdx; this.toggleSkillGroupCollapse(row.group, true); });
				continue;
			}
			const { entry, itemIdx } = row;
			const isSel = resolved.selectedGroup === undefined && itemIdx === this.pickerCursor;
			const { line } = renderSharedSkillItemRow({
				entry,
				sortMode: this.skillsSortMode,
				selected: isSel,
				focused: listFocused,
				width: innerW,
				showAlphaGroup: true,
				inlineDetail: !compact ? entry.description : undefined,
			});
			rows.push(line);
			this.hits.add(originX, rowY, innerW, 1, () => { this.pickerFocus = "list"; this.selectedSkillGroup = undefined; this.pickerCursor = itemIdx; this.cycleSkillPickerState(entry.id); });
		}
	}

	private renderSimplePickerRows(rows: string[], items: readonly PickerRowItem[], innerW: number, listH: number, originX: number, originY: number): void {
		const isModel = this.pickerKind === "model";
		const baseY = originY + rows.length;
		const listRes = renderScrollablePickerList({
			items,
			selectedIndex: this.pickerCursor,
			scrollOffset: this.pickerScroll,
			maxRows: listH,
			width: innerW,
			formatRow: (item, isSel, _idx, w) => {
				const checked = isModel ? item.id === this.draft.model : this.pickerSelected.has(item.id);
				const mark = isModel ? (checked ? "(*)" : "( )") : checked ? "[x]" : "[ ]";
				const left = isSel
					? `  ${mark} ${item.label}`
					: `  ${checked ? paint(mark, PALETTE.success, PALETTE.bold) : paint(mark, PALETTE.inkMuted)} ${paint(item.label, item.isCustom ? PALETTE.accent : item.isUnavailable ? PALETTE.inkMuted : PALETTE.ink, ...(item.isCustom ? [PALETTE.bold] : []))}`;
				const rightRaw = item.detail ? `${truncateToWidth(item.detail, Math.max(8, w - visibleWidth(left) - 3), "…")} ` : "";
				const line = fillRow(left, isSel ? rightRaw : rightRaw ? paint(rightRaw, PALETTE.inkMuted) : "", w);
				return isSel ? paintSelectedRow(line) : line;
			},
			onVisibleRow: (item, idx, rowOffset) => {
				this.hits.add(originX, baseY + rowOffset, innerW, 1, () => {
					this.pickerCursor = idx;
					if (isModel) { this.applyModelToDraft(item.id); this.view = "form"; this.formField = "thinking"; }
					else this.pickerSelected.has(item.id) ? this.pickerSelected.delete(item.id) : this.pickerSelected.add(item.id);
				});
			},
		});
		this.pickerCursor = listRes.selectedIndex;
		this.pickerScroll = listRes.scrollOffset;
		rows.push(...listRes.lines);
	}
}

export { validatePresetName };
