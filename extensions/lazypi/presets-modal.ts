import {
	CURSOR_MARKER, compositeTuiLine, fuzzyMatch, matchesKey, truncateToWidth, visibleWidth,
	type TuiMouseEvent, type TuiMouseEventResult,
} from "@earendil-works/pi-tui";
import {
	PALETTE, fillRow, joinColumns, padRight, paint, paintSelectedRow, renderBoxPane, renderInputText, wrapPlain,
} from "./ansi.ts";
import { readSkillMarkdownBody } from "./extensions-pane.ts";
import { LruCache } from "./fs-utils.ts";
import { HitRegistry, clampIndex, createTextFieldState, ensureScrollVisible, handleTextFieldKey } from "./ui-kit.ts";
import { analyzePresetApplyImpact, renderApplyPresetConfirmBox, type PresetApplyImpact, type PresetSessionState } from "./preset-apply.ts";
import { TranscriptMarkdownRenderer } from "./markdown.ts";
import { ALL_THINKING_LEVELS, clampThinkingLevel, cyclePresetSkillState, SubagentPresetStore, validatePresetName } from "./presets-store.ts";
import { extractBracketedPasteText, extractPrintableInput, isKittyKeyRelease } from "./prompt-input.ts";
import { GROUP_COLOR_PALETTE } from "./skill-groups.ts";
import { formatSkillStateLabel } from "./supi-skills-store.ts";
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
type SkillDisplayRow =
	| { kind: "header"; group: string; color: string; itemIds: string[]; firstItemIdx: number; onCount: number; visibleCount: number; collapsed: boolean }
	| { kind: "item"; itemIdx: number; item: PickerRowItem };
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

function blitBox(screen: string[], box: string[], col: number, row: number, boxW: number, totalW: number): void {
	for (let i = 0; i < box.length; i++) {
		const r = row + i;
		if (r >= 0 && r < screen.length) screen[r] = compositeTuiLine(screen[r]!, box[i]!, col, boxW, totalW);
	}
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
	const yesLabel = " Delete (y) ";
	const noLabel = " Cancel (n) ";
	const prefix = ` ${paint(`Delete @${name}?`, PALETTE.danger, PALETTE.bold)}  `;
	const yesX = originX + visibleWidth(prefix);
	return {
		line: padRight(`${prefix}${PALETTE.inverse}${PALETTE.danger}${PALETTE.bold}${yesLabel}${PALETTE.reset}  ${paint(noLabel, PALETTE.inkMuted)}`, innerW),
		hits: [
			{ x: yesX, width: yesLabel.length, onClick: onYes },
			{ x: yesX + yesLabel.length + 2, width: noLabel.length, onClick: onNo },
		],
	};
}

function skillStatsTokens(onCount: number, visCount: number, modelOff: string) {
	const plain: string[] = [];
	const styled: string[] = [];
	if (onCount > 0) { plain.push(`${onCount}●`); styled.push(paint(`${onCount}●`, PALETTE.success, PALETTE.bold)); }
	if (visCount > 0) { plain.push(`${visCount}${modelOff}`); styled.push(paint(`${visCount}${modelOff}`, PALETTE.accent)); }
	return { plain: plain.join(" "), styled: styled.join(" ") };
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

	private buildSkillPickerDisplayRows(items: readonly PickerRowItem[]): SkillDisplayRow[] {
		if (this.skillsSortMode !== "group") return items.map((item, itemIdx) => ({ kind: "item", itemIdx, item }));
		const hasQuery = this.pickerQuery.trim().length > 0;
		const groupIds = new Map<string, string[]>();
		for (const it of items) {
			const grp = it.group ?? "local";
			const list = groupIds.get(grp);
			if (list) list.push(it.id);
			else groupIds.set(grp, [it.id]);
		}
		const out: SkillDisplayRow[] = [];
		let lastGroup: string | undefined;
		let lastCollapsed = false;
		for (let idx = 0; idx < items.length; idx++) {
			const it = items[idx]!;
			const grp = it.group ?? "local";
			if (grp !== lastGroup) {
				const ids = groupIds.get(grp) ?? [];
				let onCount = 0;
				let visibleCount = 0;
				for (const id of ids) {
					const st = this.getSkillPickerState(id);
					if (st === "on") onCount++;
					else if (st === "visible") visibleCount++;
				}
				const collapsed = !hasQuery && this.collapsedSkillGroups.has(grp);
				out.push({ kind: "header", group: grp, color: it.groupColor ?? resolveSkillGroupColor(grp), itemIds: ids, firstItemIdx: idx, onCount, visibleCount, collapsed });
				lastGroup = grp;
				lastCollapsed = collapsed;
			}
			if (!lastCollapsed) out.push({ kind: "item", itemIdx: idx, item: it });
		}
		return out;
	}

	private resolveSkillCursorDisplayIdx(items: readonly PickerRowItem[], displayRows: readonly SkillDisplayRow[]) {
		const clamped = clampIndex(this.pickerCursor, items.length);
		let selectedGroup = this.skillsSortMode === "group" ? this.selectedSkillGroup : undefined;
		let idx = selectedGroup !== undefined ? displayRows.findIndex((r) => r.kind === "header" && r.group === selectedGroup) : -1;
		if (idx < 0) selectedGroup = undefined;
		if (idx < 0) idx = displayRows.findIndex((r) => r.kind === "item" && r.itemIdx === clamped);
		if (idx < 0 && items[clamped]) {
			const grp = items[clamped]!.group ?? "local";
			idx = displayRows.findIndex((r) => r.kind === "header" && r.group === grp);
			if (idx >= 0) selectedGroup = grp;
		}
		if (idx < 0) {
			idx = 0;
			if (displayRows[0]?.kind === "header") selectedGroup = displayRows[0].group;
		}
		return { cursorDisplayIdx: idx, selectedGroup };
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
		if (matchesKey(data, "escape")) { this.view = "list"; this.resetTransientState(); }
		else if (isEnter(data) && this.applyConfirmPreset) this.executeApplyPresetInPlace(this.applyConfirmPreset);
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
		if (ch === "a" && this.deps.onApplyPresetInPlace) {
			const sel = presets[this.listCursor];
			if (sel) this.openApplyConfirm(sel);
			else this.deps.showToast?.("No preset selected to apply");
			return;
		}
		if (ch === "R" && this.deps.onRevertAppliedPreset && this.deps.getAppliedPresetName?.()) return this.executeRevertAppliedPreset();
		if (ch === "n" || ch === "a") return this.startCreateForm();
		if (!presets.length) { if (isEnter(data)) this.startCreateForm(); return; }
		if (isNext(data) || ch === "j") this.listCursor = (this.listCursor + 1) % presets.length;
		else if (isPrev(data) || ch === "k") this.listCursor = (this.listCursor - 1 + presets.length) % presets.length;
		else if (isEnter(data)) { const sel = presets[this.listCursor]; if (sel) { if (this.applyMode && this.deps.onApplyPresetInPlace) this.openApplyConfirm(sel); else this.startEditForm(sel); } }
		else if (ch === "e") { const sel = presets[this.listCursor]; if (sel) this.startEditForm(sel); }
		else if (ch === "d" || matchesKey(data, "delete") || matchesKey(data, "backspace") || data === "\x7f") {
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
		if (isSkills) {
			if (matchesKey(data, "tab") || matchesKey(data, "shift+tab")) {
				if (this.splitPreviewVisible) this.pickerFocus = this.pickerFocus === "list" ? "preview" : "list";
				return;
			}
			const page = Math.max(4, this.lastSkillPreviewViewportH - 2);
			if (this.splitPreviewVisible && matchesKey(data, "pageDown")) return this.scrollSkillPreview(page);
			if (this.splitPreviewVisible && matchesKey(data, "pageUp")) return this.scrollSkillPreview(-page);
			if (this.pickerFocus === "preview") {
				const half = Math.max(3, Math.floor(this.lastSkillPreviewViewportH / 2));
				if (matchesKey(data, "escape") || matchesKey(data, "left") || ch === "h") this.pickerFocus = "list";
				else if (ch === "j" || isNext(data)) this.scrollSkillPreview(1);
				else if (ch === "k" || isPrev(data)) this.scrollSkillPreview(-1);
				else if (ch === "J" || matchesKey(data, "shift+down")) this.scrollSkillPreview(page);
				else if (ch === "K" || matchesKey(data, "shift+up")) this.scrollSkillPreview(-page);
				else if (matchesKey(data, "ctrl+d")) this.scrollSkillPreview(half);
				else if (matchesKey(data, "ctrl+u")) this.scrollSkillPreview(-half);
				else if (ch === "g" || matchesKey(data, "home")) this.skillPreviewScroll = 0;
				else if (ch === "G" || matchesKey(data, "end")) this.skillPreviewScroll = this.lastSkillPreviewMaxScroll;
				else if (ch === " ") this.toggleSelectedSkillOrGroup(rows);
				else if (matchesKey(data, "ctrl+g")) this.cycleTargetSkillGroup(rows);
				else if (isEnter(data)) this.commitPicker();
				return;
			}
			if (matchesKey(data, "shift+down")) return this.scrollSkillPreview(3);
			if (matchesKey(data, "shift+up")) return this.scrollSkillPreview(-3);
		}
		if (matchesKey(data, "escape")) { this.view = "form"; return; }
		if (isNext(data) || isPrev(data)) {
			const delta = isNext(data) ? 1 : -1;
			if (isSkills) this.moveSkillPickerCursor(rows, delta, true);
			else if (rows.length) this.pickerCursor = (this.pickerCursor + delta + rows.length) % rows.length;
			return;
		}
		if (isSkills && this.skillsSortMode === "group" && !this.pickerQuery.trim()) {
			if (matchesKey(data, "left")) {
				const grp = this.selectedSkillGroup ?? rows[clampIndex(this.pickerCursor, rows.length)]?.group ?? "local";
				if (!this.collapsedSkillGroups.has(grp)) this.toggleSkillGroupCollapse(grp, true);
				else this.selectedSkillGroup = grp;
				return;
			}
			if (matchesKey(data, "right") && this.selectedSkillGroup !== undefined) {
				if (this.collapsedSkillGroups.has(this.selectedSkillGroup)) this.toggleSkillGroupCollapse(this.selectedSkillGroup, true);
				else this.moveSkillPickerCursor(rows, 1, false);
				return;
			}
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
				if (isSkills) this.toggleSelectedSkillOrGroup(rows);
				else {
					const sel = rows[clampIndex(this.pickerCursor, rows.length)];
					if (sel) this.pickerSelected.has(sel.id) ? this.pickerSelected.delete(sel.id) : this.pickerSelected.add(sel.id);
				}
				return;
			}
			if (isSkills && matchesKey(data, "ctrl+e")) { if (this.skillsSortMode === "group") this.toggleAllSkillGroupsCollapse(rows); return; }
			if (isSkills && matchesKey(data, "ctrl+g")) return this.cycleTargetSkillGroup(rows);
			if (isSkills && matchesKey(data, "ctrl+s")) return this.toggleSortMode();
			if (matchesKey(data, "ctrl+a")) {
				if (isSkills) this.cycleSkillGroupIds(rows.map((r) => r.id));
				else {
					const all = rows.length > 0 && rows.every((r) => this.pickerSelected.has(r.id));
					for (const r of rows) all ? this.pickerSelected.delete(r.id) : this.pickerSelected.add(r.id);
				}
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
				rightLabel: this.pickerFocus === "list" ? "Space · Tab" : "Tab list",
				width: leftW,
				height: modalH,
				focused: this.pickerFocus === "list",
				lines: this.renderPickerBody(leftW - 2, Math.max(4, modalH - 2), startCol + 1, startRow + 1, items, true),
			});
			const rightBox = this.renderSkillPreviewBox(selectedSkill, items, rightX, startRow, rightW, modalH);
			return blitBox(screen, joinColumns(leftBox, rightBox, leftW, rightW, 1), startCol, startRow, modalW, totalWidth);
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
			return blitBox(screen, renderApplyPresetConfirmBox(this.applyConfirmPreset, this.applyConfirmImpact, modalW, h), col, row, modalW, totalWidth);
		}
		const pickerItems = this.view === "picker" ? this.getPickerRows() : undefined;
		const listLen = this.deps.store.getAll().length;
		const targetH = this.view === "form" ? 24
			: this.view === "list" ? (listLen ? Math.min(24, Math.max(12, listLen + 8)) : 11)
			: Math.min(24, Math.max(11, (pickerItems?.length ?? 0) + (this.pickerKind === "skills" && this.skillsSortMode === "group" ? 9 : 6)));
		const { h: modalH, row: startRow, col: startCol } = fitModal(targetH);
		const innerW = modalW - 2;
		const bodyH = Math.max(4, modalH - 2);
		const hasApplied = Boolean(this.deps.getAppliedPresetName?.());
		const [title, rightLabel, lines] = this.view === "list"
			? [this.applyMode ? "Apply Preset" : "Subagent Presets", this.deps.onApplyPresetInPlace ? (this.applyMode ? (hasApplied ? "Enter apply · e edit · R revert · Esc" : "Enter apply · e edit · Esc") : (hasApplied ? "a apply · R revert · n new · d del · Esc" : "a apply · n new · d del · Esc")) : "n new · d del · Esc", this.renderListBody(innerW, bodyH, startCol + 1, startRow + 1)]
			: this.view === "form"
				? [this.editingOriginalName ? `Edit Preset · @${this.editingOriginalName}` : "New Preset", "Ctrl+S save · Esc", this.renderFormBody(innerW, bodyH, startCol + 1, startRow + 1)]
				: [`Preset · ${PICKER_LABELS[this.pickerKind]}`, this.pickerKind === "model" ? "Enter · Esc" : "Space · Enter · Esc", this.renderPickerBody(innerW, bodyH, startCol + 1, startRow + 1, pickerItems, false)];
		blitBox(screen, renderBoxPane({ title, rightLabel, width: modalW, height: modalH, focused: true, lines }), startCol, startRow, modalW, totalWidth);
	}

	private renderListBody(innerW: number, bodyH: number, originX: number, originY: number): string[] {
		const presets = this.deps.store.getAll();
		const rows: string[] = [];
		const countInfo = `${presets.length} preset${presets.length === 1 ? "" : "s"}`;
		const maxToolbarX = originX + innerW - (countInfo.length + 1);
		const cur = () => presets[this.listCursor];
		const btns: Array<[string, string, boolean, () => void]> = [
			["+ New (n)", PALETTE.ink, false, () => this.startCreateForm()],
			...(presets.length ? [
				...(this.applyMode && this.deps.onApplyPresetInPlace
					? [
						["Apply (Enter)", PALETTE.focus, true, () => { const p = cur(); if (p) this.openApplyConfirm(p); }] as [string, string, boolean, () => void],
						["Edit (e)", PALETTE.inkMuted, false, () => { const p = cur(); if (p) this.startEditForm(p); }] as [string, string, boolean, () => void],
					]
					: [
						["Edit (Enter)", PALETTE.ink, false, () => { const p = cur(); if (p) this.startEditForm(p); }] as [string, string, boolean, () => void],
					]),
				["Delete (d)", PALETTE.inkMuted, false, () => { const p = cur(); if (p) this.confirmDeleteName = p.name; }] as [string, string, boolean, () => void],
				...(!this.applyMode && this.deps.onApplyPresetInPlace ? [["[a] Apply in-place", PALETTE.focus, false, () => { const p = cur(); if (p) this.openApplyConfirm(p); }] as [string, string, boolean, () => void]] : []),
			] : []),
		];
		let bx = originX + 1;
		const leftBar = ` ${btns.map(([lbl, col, bold, fn]) => {
			const w = Math.min(lbl.length, maxToolbarX - bx);
			if (w > 0) this.hits.add(bx, originY, w, 1, fn);
			bx += lbl.length + 3;
			return bold ? paint(lbl, col, PALETTE.bold) : paint(lbl, col);
		}).join(paint(" · ", PALETTE.border))}`;
		rows.push(fillRow(leftBar, `${paint(countInfo, PALETTE.inkMuted)} `, innerW), paint("─".repeat(innerW), PALETTE.border));

		const footerLines = bodyH >= 10 ? 4 : 2;
		const listH = Math.max(2, bodyH - rows.length - footerLines);
		if (!presets.length) {
			rows.push("", padRight(`  ${paint("No subagent presets configured yet.", PALETTE.ink, PALETTE.bold)}`, innerW), padRight(`  ${paint("Press n to create a reusable @name subagent preset.", PALETTE.inkMuted)}`, innerW));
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
			const counts = [
				p.skills.length && `${p.skills.length}s`,
				p.visibleSkills?.length && `${p.visibleSkills.length}v`,
				p.tools.length && `${p.tools.length}t`,
				p.mcpServers.length && `${p.mcpServers.length}mcp`,
				p.systemPrompt?.trim() && "prompt",
			].filter(Boolean);
			const rightMeta = `${p.model || "inherit"} (${p.thinking})${counts.length ? ` · ${counts.join(" ")}` : ""} `;
			const left = isSel
				? `  @${p.name} · ${scopeTag}${isApplied ? " [active]" : ""}`
				: `  ${paint(`@${p.name}`, PALETTE.ink)} ${paint(`· ${scopeTag}`, PALETTE.inkMuted)}${isApplied ? ` ${paint("[active]", PALETTE.success)}` : ""}`;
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
			const mcpPart = ` ${paint("MCP:", PALETTE.inkMuted)} ${paint(summarizeList(sel.mcpServers, "none", 3), PALETTE.ink)}`;
			const preview = sel.systemPrompt?.trim().replace(/\s+/g, " ") ?? "";
			const promptPart = preview ? `   ${paint("Prompt:", PALETTE.inkMuted)} ${paint(truncateToWidth(preview, Math.max(10, innerW - visibleWidth(mcpPart) - 12), "…"), PALETTE.ink)}` : "";
			rows.push(
				padRight(` ${paint("Model:", PALETTE.accent, PALETTE.bold)} ${paint(sel.model || "(inherit parent)", PALETTE.ink)}   ${paint("Thinking:", PALETTE.accent, PALETTE.bold)} ${paint(sel.thinking, PALETTE.info, PALETTE.bold)}`, innerW),
				padRight(` ${paint("Skills:", PALETTE.inkMuted)} ${paint(summarizeList(sel.skills, "none", 4), PALETTE.ink)}   ${paint("Tools:", PALETTE.inkMuted)} ${paint(summarizeList(sel.tools, "all (unrestricted)", 4), PALETTE.ink)}`, innerW),
				padRight(`${mcpPart}${promptPart}`, innerW),
			);
		} else {
			rows.push(padRight(` ${paint(`@${sel.name}`, PALETTE.magenta, PALETTE.bold)} · ${sel.model || "inherit"} (${sel.thinking})`, innerW));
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
		const labelPrefix = (f: FormField, label: string) => ` ${paint(label.padEnd(11), this.formField === f ? PALETTE.accent : PALETTE.inkMuted, ...(this.formField === f ? [PALETTE.bold] : []))}  `;
		const addRow = (field: FormField, label: string, value: string, hint: string, onClick: () => void) => {
			if (this.formField === field) markFocus(rows.length);
			deferred.push({ rowStart: rows.length, rowSpan: 1, x: originX, width: innerW, onClick });
			rows.push(fillRow(`${labelPrefix(field, label)}${value}`, hint && innerW >= 50 ? `${paint(hint, PALETTE.inkMuted)} ` : "", innerW));
		};

		const hasProject = this.hasProjectScope();
		const modelOpt = this.findModelOption(this.draft.model);
		const nameVal = `${paint("@", PALETTE.inkMuted)}${renderInputText(
			this.draft.name, "slug (e.g. reviewer, fast-scout)", this.formField === "name", this.cursorVisible, PALETTE.ink, true,
		)}`;
		const scopeVal = (["project", "global"] as const)
			.map((sc) => pill(` ${sc} `, this.draft.scope === sc, PALETTE.inkMuted)).join(" ");
		const modelVal = this.draft.model
			? paint(this.draft.model, PALETTE.ink)
			: paint("(inherit parent model)", PALETTE.inkMuted);
		const modelHint = modelOpt
			? `${formatThinkingRange(modelOpt.supportedThinkingLevels)} · Enter pick`
			: "←→ cycle · Enter pick/type";
		addRow("name", "Name", nameVal, "a-z 0-9 - _", () => { this.formField = "name"; });
		addRow("scope", "Scope", scopeVal, hasProject ? "Space/←→ toggle" : "global only (no cwd)", () => {
			this.formField = "scope";
			if (hasProject) this.draft.scope = this.draft.scope === "project" ? "global" : "project";
		});
		addRow("model", "Model", modelVal, modelHint, () => { this.formField = "model"; this.openPicker("model"); });

		const thinkRowIdx = rows.length;
		if (this.formField === "thinking") markFocus(thinkRowIdx);
		const tPrefix = labelPrefix("thinking", "Thinking");
		const tPrefixW = visibleWidth(tPrefix);
		const supported = this.getSupportedThinkingForDraft();
		const levels = supported.includes(this.draft.thinking) ? supported : [...supported, this.draft.thinking];
		const fullW = levels.reduce((s, l) => s + l.length + 2, 0) + Math.max(0, levels.length - 1);
		const hintRaw = "←→ cycle ";
		const tight = fullW > Math.max(8, innerW - tPrefixW - 1);
		const showHint = !tight && tPrefixW + fullW + 1 + hintRaw.length <= innerW;
		const maxEndX = originX + (showHint ? innerW - hintRaw.length - 1 : innerW);
		let pillX = originX + tPrefixW;
		const tParts = levels.map((lvl) => {
			const raw = tight ? lvl : ` ${lvl} `;
			const w = Math.min(raw.length, maxEndX - pillX);
			if (w > 0) deferred.push({ rowStart: thinkRowIdx, rowSpan: 1, x: pillX, width: w, onClick: () => { this.formField = "thinking"; this.draft.thinking = lvl; this.formNote = undefined; } });
			pillX += raw.length + 1;
			return pill(raw, this.draft.thinking === lvl, PALETTE.inkMuted);
		});
		rows.push(fillRow(`${tPrefix}${tParts.join(" ")}`, showHint ? paint(hintRaw, PALETTE.inkMuted) : "", innerW));

		const onSkills = this.draft.skills;
		const visSkills = this.draft.visibleSkills ?? [];
		const skillParts = [onSkills.length && paint(`● ${onSkills.length} on`, PALETTE.success, PALETTE.bold), visSkills.length && paint(`${g.modelOff} ${visSkills.length} visible`, PALETTE.accent, PALETTE.bold)].filter(Boolean);
		const mcpServers = this.deps.getAvailableMcpServers();
		const mcpTools = this.draft.mcpServers.reduce((a, n) => a + (mcpServers.find((s) => s.name === n)?.tools.length ?? 0), 0);
		const skillsVal = skillParts.length
			? `${skillParts.join(paint(" · ", PALETTE.border))} ${paint(`(${summarizeList([...onSkills, ...visSkills], "", 3)})`, PALETTE.inkMuted)}`
			: paint(`none (${this.deps.getAvailableSkills().length} available)`, PALETTE.inkMuted);
		const toolsVal = this.draft.tools.length
			? `${paint(`${this.draft.tools.length} selected`, PALETTE.success, PALETTE.bold)} ${paint(`(${summarizeList(this.draft.tools, "", 4)})`, PALETTE.inkMuted)}`
			: paint(`all / unrestricted (${this.deps.getAvailableTools().length} discovered)`, PALETTE.inkMuted);
		const mcpSummary = summarizeList(this.draft.mcpServers, "", 3);
		const mcpVal = this.draft.mcpServers.length
			? `${paint(`${this.draft.mcpServers.length} selected`, PALETTE.success, PALETTE.bold)} ${paint(`(${mcpSummary}${mcpTools ? ` · ${mcpTools} ${mcpTools === 1 ? "tool" : "tools"}` : ""})`, PALETTE.inkMuted)}`
			: paint(`none (${mcpServers.length} available)`, PALETTE.inkMuted);
		addRow("skills", "Skills", skillsVal, "Enter pick", () => { this.formField = "skills"; this.openPicker("skills"); });
		addRow("tools", "Tools", toolsVal, "Enter pick", () => { this.formField = "tools"; this.openPicker("tools"); });
		addRow("mcpServers", "MCP", mcpVal, "Enter pick", () => { this.formField = "mcpServers"; this.openPicker("mcp"); });

		const pFocused = this.formField === "systemPrompt";
		const boxH = Math.max(3, Math.min(8, Math.max(3, bodyH - rows.length - 4)));
		const boxW = Math.max(20, innerW - 4);
		const rawPrompt = this.draft.systemPrompt ?? "";
		const cursor = pFocused ? `${CURSOR_MARKER}${this.cursorVisible ? `${PALETTE.inverse} ${PALETTE.reset}` : " "}` : "";
		const boxLines = !rawPrompt
			? [` ${renderInputText("", "Optional system prompt for this subagent…", pFocused, this.cursorVisible)}`]
			: wrapSystemPromptLines(rawPrompt, Math.max(8, boxW - 5)).slice(-Math.max(1, boxH - 2)).map((ln, i, a) => ` ${paint(ln, PALETTE.ink)}${i === a.length - 1 ? cursor : ""}`);
		const hdrColor = pFocused ? PALETTE.accent : PALETTE.border;
		const hdrLeft = ` ${paint("System Prompt", pFocused ? PALETTE.accent : PALETTE.inkMuted, PALETTE.bold)} `;
		const hdrRight = pFocused ? ` ${paint("Enter newline · Tab next", PALETTE.inkMuted)} ` : "";
		const promptSection = [`${paint("─", hdrColor)}${hdrLeft}${paint("─".repeat(Math.max(1, boxW - visibleWidth(hdrLeft) - visibleWidth(hdrRight) - 1)), hdrColor)}${hdrRight}`, ...boxLines.slice(0, Math.max(1, boxH - 1))];
		const promptStart = rows.length;
		for (const ln of promptSection) rows.push(padRight(`  ${ln}`, innerW));
		if (pFocused) markFocus(promptStart, promptSection.length);
		deferred.push({ rowStart: promptStart, rowSpan: promptSection.length, x: originX + 2, width: boxW, onClick: () => { this.formField = "systemPrompt"; } });

		const statusMsg = this.formError
			? paint(`! ${this.formError}`, PALETTE.danger, PALETTE.bold)
			: this.formNote
				? paint(`${g.diamond} ${this.formNote}`, PALETTE.accent)
				: paint(`Reference in prompts with @${this.draft.name.trim() || "<name>"}`, PALETTE.inkMuted);
		rows.push(padRight(`  ${statusMsg}`, innerW));
		rows.push(paint("─".repeat(innerW), PALETTE.border));

		const actRow = rows.length;
		const actFocused = this.formField === "actions" || this.editConfirmDelete;
		if (actFocused) { focusStart = Math.max(0, actRow - 1); focusEnd = actRow; }
		if (this.editConfirmDelete && this.editingOriginalName) {
			const c = buildConfirmRow(
				this.editingOriginalName, originX, innerW,
				() => {
					this.editConfirmDelete = false;
					if (this.editingOriginalName) this.executeDelete(this.editingOriginalName, this.editingOriginalScope);
				},
				() => { this.editConfirmDelete = false; },
			);
			rows.push(c.line);
			for (const h of c.hits) deferred.push({ rowStart: actRow, rowSpan: 1, ...h });
		} else {
			const actions: Array<[string, string, () => void]> = [
				[innerW < 42 ? " Save " : " Save (Ctrl+S) ", PALETTE.success, () => this.saveDraft()],
				[" Cancel ", PALETTE.inkMuted, () => { this.editConfirmDelete = false; this.formError = undefined; this.view = "list"; }],
				...(this.editingOriginalName ? [[" Delete ", PALETTE.danger, () => { this.formField = "actions"; this.actionBtnIdx = 2; this.editConfirmDelete = true; }] as [string, string, () => void]] : []),
			];
			let ax = originX + 1;
			rows.push(padRight(` ${actions.map(([lbl, col, fn], i) => {
				deferred.push({ rowStart: actRow, rowSpan: 1, x: ax, width: lbl.length, onClick: fn });
				ax += lbl.length + 2;
				return actFocused && this.actionBtnIdx === i ? `${PALETTE.inverse}${PALETTE.bold}${lbl}${PALETTE.reset}` : paint(lbl, col, PALETTE.bold);
			}).join("  ")}`, innerW));
		}

		const maxScroll = Math.max(0, rows.length - bodyH);
		this.lastFormMaxScroll = maxScroll;
		this.formScroll = maxScroll === 0 ? 0 : Math.max(0, Math.min(maxScroll, focusStart < this.formScroll ? focusStart : focusEnd >= this.formScroll + bodyH ? focusEnd - bodyH + 1 : this.formScroll));
		const visEnd = this.formScroll + bodyH;
		for (const h of deferred) {
			const s = Math.max(h.rowStart, this.formScroll);
			const e = Math.min(h.rowStart + h.rowSpan, visEnd);
			const w = Math.min(h.width, originX + innerW - h.x);
			if (e > s && w > 0) this.hits.add(h.x, originY + (s - this.formScroll), w, e - s, h.onClick);
		}
		const out = rows.slice(this.formScroll, visEnd);
		while (out.length < bodyH) out.push("");
		return out;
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
			const grpItems = allItems.filter((it) => (it.group ?? "local") === grp);
			const grpColor = grpItems[0]?.groupColor ?? resolveSkillGroupColor(grp);
			const collapsed = !this.pickerQuery.trim() && this.collapsedSkillGroups.has(grp);
			const onN = grpItems.filter((it) => this.getSkillPickerState(it.id) === "on").length;
			const visN = grpItems.filter((it) => this.getSkillPickerState(it.id) === "visible").length;
			const countLbl = `(${grpItems.length} ${grpItems.length === 1 ? "skill" : "skills"})`;
			const foldLbl = paint(collapsed ? `${g.caretRight} collapsed` : `${g.caretDown} expanded`, collapsed ? PALETTE.accent : PALETTE.inkMuted);
			const lines = [
				`  ${paint("●", grpColor, PALETTE.bold)} ${paint(grp, grpColor, PALETTE.bold)} ${paint(countLbl, PALETTE.inkMuted)}  ${foldLbl}`,
				`  ${paint(`● ${onN} on (injected)`, PALETTE.success)} · ${paint(`${g.modelOff} ${visN} visible`, PALETTE.accent)} · ${paint(`○ ${grpItems.length - onN - visN} off`, PALETTE.inkMuted)}`,
				`  ${paint("Space / ←→", PALETTE.ink, PALETTE.bold)} ${paint("fold", PALETTE.inkMuted)} · ` +
					`${paint("^G", PALETTE.ink, PALETTE.bold)} ${paint("cycle group", PALETTE.inkMuted)} · ` +
					`${paint("^E", PALETTE.ink, PALETTE.bold)} ${paint("fold all", PALETTE.inkMuted)}`,
				paint("─".repeat(innerW), PALETTE.border),
				...grpItems.map((it) => {
					const st = this.getSkillPickerState(it.id);
					const glyph = st === "on" ? paint("●", PALETTE.success, PALETTE.bold) : st === "visible" ? paint(g.modelOff, PALETTE.accent) : paint("○", PALETTE.inkMuted);
					const desc = it.detail && it.detail !== "skill" ? `  ${paint(it.detail.replace(/\s+/g, " ").trim(), PALETTE.inkMuted)}` : "";
					return `  ${glyph} ${paint(it.label, st === "on" ? PALETTE.ink : st === "visible" ? PALETTE.accent : PALETTE.inkMuted, ...(st === "on" ? [PALETTE.bold] : []))}${desc}`;
				}),
			];
			clampScroll(lines.length);
			return renderBoxPane({ title: `Skill Group · ${grp}`, rightLabel: collapsed ? "collapsed" : "expanded", width, height, focused, lines: lines.slice(this.skillPreviewScroll, this.skillPreviewScroll + viewportH) });
		}

		syncKey(item ? `${item.id}:${item.filePath ?? ""}:${item.content?.length ?? 0}` : "");
		const lines: string[] = [];
		let modeRowIdx = -1;
		const pillHits: Array<[number, number, PresetSkillState]> = [];
		if (!item) {
			lines.push(paint("  No matching skill selected.", PALETTE.inkMuted));
		} else {
			const presetState = this.getSkillPickerState(item.id);
			const st = item.state ?? "enabled";
			const sess = st === "model-disabled" ? paint(`session: ${formatSkillStateLabel(st).toLowerCase()}`, PALETTE.inkMuted) : st === "disabled" ? paint("session: off", PALETTE.danger) : "";
			const grp = item.group ?? "local";
			const badges = [paint(`● ${grp}`, item.groupColor ?? resolveSkillGroupColor(grp), PALETTE.bold), sess].filter(Boolean).join("  ");
			const header = `  ${paint(item.label, PALETTE.ink, PALETTE.bold)}  ${badges}`;
			lines.push(...(visibleWidth(header) <= innerW ? [header] : [`  ${paint(item.label, PALETTE.ink, PALETTE.bold)}`, `  ${badges}`]));
			let col = visibleWidth("  Preset  ");
			const modes: Array<[PresetSkillState, string, string]> = [["off", " ○ Off ", PALETTE.inkMuted], ["visible", ` ${g.modelOff} Visible `, PALETTE.accent], ["on", innerW >= 50 ? " ● On (injected) " : " ● On ", PALETTE.success]];
			modeRowIdx = lines.length;
			lines.push(`  ${paint("Preset", PALETTE.inkMuted)}  ${modes.map(([ms, raw, color]) => {
				const w = visibleWidth(raw);
				pillHits.push([col, w, ms]);
				col += w + 1;
				return pill(raw, presetState === ms, color);
			}).join(" ")}`);
			if (item.detail && item.detail !== "skill" && !item.isUnavailable) lines.push(...wrapPlain(item.detail, Math.max(12, innerW - 4)).map((dl) => `  ${paint(dl, PALETTE.inkMuted)}`));
			if (item.filePath) lines.push(`  ${paint("Path ", PALETTE.inkMuted)}${paint(truncateToWidth(item.filePath, Math.max(10, innerW - 9), "…"), PALETTE.inkMuted)}`);
			const bodyText = item.content !== undefined
				? normalizeLineEndings(item.content).replace(/^---\n[\s\S]*?\n---\n?/, "").trim() || normalizeLineEndings(item.content).trim()
				: item.filePath ? readSkillMarkdownBody(item.filePath, this.getSkillContentCache()) : undefined;
			lines.push(paint("─".repeat(innerW), PALETTE.border));
			if (bodyText) lines.push(...this.getMarkdownRenderer().render(bodyText, innerW, 2));
			else lines.push(paint(item.isUnavailable ? "  (Saved skill — not currently discovered)" : item.filePath ? "  (Could not read skill file)" : "  (No SKILL.md file path available)", PALETTE.inkMuted));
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
		const bottomMeta = focused ? (pct ? `Esc list · ${pct}` : "Esc list") : pct ? `Tab read · ${pct}` : undefined;
		return renderBoxPane({
			title: item ? `SKILL.md · ${item.label}` : "SKILL.md",
			rightLabel: focused ? (width >= 58 ? "j/k · PgUp/Dn · Space" : "j/k · Space") : width >= 52 ? "PgUp/Dn · Tab" : "Tab",
			bottomRight: bottomMeta ? paint(bottomMeta, focused ? PALETTE.accent : PALETTE.inkMuted) : undefined,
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
		const filterLeft = ` ${paint(g.promptChevron, listFocused ? PALETTE.accent : PALETTE.inkMuted, PALETTE.bold)} ` + renderInputText(this.pickerQuery, this.pickerKind === "model" ? "Search or type provider/model…" : "Search…", listFocused, this.cursorVisible);
		const sortPill = isSkills ? (this.skillsSortMode === "group" ? "Group (^S)" : "A-Z (^S)") : "";
		let onN = 0;
		let visN = 0;
		if (isSkills) for (const st of this.pickerSkillStates.values()) { if (st === "on") onN++; else if (st === "visible") visN++; }
		const stats = skillStatsTokens(onN, visN, g.modelOff);
		const countMeta = this.pickerKind === "model" ? `${items.length} ` : isSkills ? (stats.plain ? `${stats.plain} ` : `0/${items.length} `) : `${this.pickerSelected.size}/${items.length} `;
		const filterRight = isSkills ? `${paint(countMeta, PALETTE.inkMuted)}${paint("· ", PALETTE.border)}${paint(sortPill, PALETTE.accent, PALETTE.bold)} ` : paint(countMeta, PALETTE.inkMuted);
		rows.push(fillRow(filterLeft, filterRight, innerW), paint("─".repeat(innerW), PALETTE.border));
		if (isSkills && sortPill) this.hits.add(originX + Math.max(0, innerW - sortPill.length - 1), originY, sortPill.length, 1, () => { this.pickerFocus = "list"; this.toggleSortMode(); });

		const footerH = this.pickerKind === "model" ? 0 : 2;
		const listH = Math.max(2, bodyH - rows.length - footerH);
		if (!items.length) rows.push(padRight(`  ${paint("No matching items.", PALETTE.inkMuted)}`, innerW));
		else if (isSkills) this.renderSkillPickerRows(rows, items, innerW, listH, originX, originY, listFocused, compact);
		else this.renderSimplePickerRows(rows, items, innerW, listH, originX, originY);

		if (footerH > 0) {
			while (rows.length < bodyH - footerH) rows.push("");
			rows.push(paint("─".repeat(innerW), PALETTE.border));
			const footerY = originY + rows.length;
			const applyBtn = "Apply (Enter)";
			const backBtn = compact && innerW < 42 ? "Esc" : "Cancel (Esc)";
			const hint = isSkills ? (compact && innerW < 38 ? "←→ · ^G · ^E " : compact && innerW < 46 ? "←→ fold · ^G grp · ^E " : "Space cycle · ←→ fold · ^G grp · ^E all ") : "Space toggle · ^A all ";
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
		const cIdx = resolved.cursorDisplayIdx;
		this.pickerScroll = cIdx < this.pickerScroll && resolved.selectedGroup === undefined && cIdx > 0 && displayRows[cIdx - 1]?.kind === "header"
			? cIdx - 1
			: ensureScrollVisible(cIdx, this.pickerScroll, listH, displayRows.length);
		const isAlpha = this.skillsSortMode === "alpha";
		for (let i = 0; i < Math.min(listH, displayRows.length - this.pickerScroll); i++) {
			const row = displayRows[this.pickerScroll + i]!;
			const rowY = originY + rows.length;
			if (row.kind === "header") {
				const total = row.itemIds.length;
				const caret = row.collapsed ? g.caretRight : g.caretDown;
				const selHdr = resolved.selectedGroup === row.group;
				const stats = skillStatsTokens(row.onCount, row.visibleCount, g.modelOff);
				const ratio = innerW >= 24 && total > 0 ? (stats.plain ? `${stats.plain} ` : `0/${total} `) : "";
				const left = selHdr && listFocused
					? ` ${caret} ● ${row.group} (${total})`
					: ` ${paint(caret, row.collapsed || selHdr ? PALETTE.accent : PALETTE.inkMuted)} ${paint("●", row.color, PALETTE.bold)} ${paint(row.group, selHdr ? PALETTE.accent : row.color, PALETTE.bold)} ${paint(`(${total})`, PALETTE.inkMuted)}`;
				const right = ratio ? (selHdr && listFocused ? ratio : stats.styled ? `${stats.styled} ` : paint(ratio, PALETTE.inkMuted)) : "";
				const line = right ? fillRow(left, right, innerW) : padRight(truncateToWidth(left, innerW, "…"), innerW);
				rows.push(selHdr && listFocused ? paintSelectedRow(line) : line);
				this.hits.add(originX, rowY, innerW, 1, () => { this.pickerFocus = "list"; this.pickerCursor = row.firstItemIdx; this.toggleSkillGroupCollapse(row.group, true); });
				continue;
			}
			const { item, itemIdx } = row;
			const isSel = resolved.selectedGroup === undefined && itemIdx === this.pickerCursor;
			const st = this.getSkillPickerState(item.id);
			const glyph = st === "on" ? "●" : st === "visible" ? g.modelOff : "○";
			const grp = item.group ?? "local";
			const grpColor = item.groupColor ?? resolveSkillGroupColor(grp);
			const badge = st === "on" ? "on" : st === "visible" ? "vis" : "";
			const hasDetail = item.detail && item.detail !== "skill";
			const detail = badge && hasDetail ? `${badge} · ${item.detail}` : badge || (hasDetail ? item.detail : "");
			const indent = isAlpha ? " " : "   ";
			const selRow = isSel && listFocused;
			const gCol = st === "on" ? PALETTE.success : st === "visible" ? PALETTE.accent : PALETTE.inkMuted;
			const lCol = isSel ? PALETTE.accent : item.isUnavailable ? PALETTE.inkMuted : PALETTE.ink;
			const gStyled = st === "on" ? paint(glyph, gCol, PALETTE.bold) : paint(glyph, gCol);
			const lStyled = isSel || st === "on" ? paint(item.label, lCol, PALETTE.bold) : paint(item.label, lCol);
			const left = selRow
				? `${indent}${glyph} ${isAlpha ? "▪ " : ""}${item.label}`
				: `${indent}${gStyled} ${isAlpha ? `${paint("▪", grpColor)} ` : ""}${lStyled}`;
			const budget = Math.max(8, innerW - visibleWidth(left) - 3);
			let right = "";
			if (selRow) {
				const rl = compact ? (isAlpha ? (badge ? `${badge} · ${grp}` : grp) : badge) : isAlpha ? `${grp}${detail ? ` · ${detail}` : ""}` : detail;
				right = rl ? `${truncateToWidth(rl, budget, "…")} ` : "";
			} else if (compact) {
				right = isAlpha && budget >= grp.length + 1 ? `${paint(grp, grpColor)} ` : badge && budget >= badge.length + 1 ? paint(`${badge} `, st === "on" ? PALETTE.success : PALETTE.accent) : "";
			} else if (isAlpha && budget >= grp.length + 2) {
				const rem = budget - grp.length - 3;
				right = `${detail && rem >= 8 ? paint(`${truncateToWidth(detail, rem, "…")} · `, PALETTE.inkMuted) : ""}${paint(grp, grpColor)} `;
			} else if (detail) {
				right = paint(`${truncateToWidth(detail, budget, "…")} `, PALETTE.inkMuted);
			}
			const line = fillRow(left, right, innerW);
			rows.push(selRow ? paintSelectedRow(line) : line);
			this.hits.add(originX, rowY, innerW, 1, () => { this.pickerFocus = "list"; this.selectedSkillGroup = undefined; this.pickerCursor = itemIdx; this.cycleSkillPickerState(item.id); });
		}
	}

	private renderSimplePickerRows(rows: string[], items: readonly PickerRowItem[], innerW: number, listH: number, originX: number, originY: number): void {
		const isModel = this.pickerKind === "model";
		this.pickerCursor = clampIndex(this.pickerCursor, items.length);
		this.pickerScroll = ensureScrollVisible(this.pickerCursor, this.pickerScroll, listH, items.length);
		for (let i = 0; i < Math.min(listH, items.length - this.pickerScroll); i++) {
			const idx = this.pickerScroll + i;
			const item = items[idx]!;
			const isSel = idx === this.pickerCursor;
			const checked = isModel ? item.id === this.draft.model : this.pickerSelected.has(item.id);
			const mark = isModel ? (checked ? "(*)" : "( )") : checked ? "[x]" : "[ ]";
			const left = isSel
				? `  ${mark} ${item.label}`
				: `  ${checked ? paint(mark, PALETTE.success, PALETTE.bold) : paint(mark, PALETTE.inkMuted)} ${paint(item.label, item.isCustom ? PALETTE.accent : item.isUnavailable ? PALETTE.inkMuted : PALETTE.ink, ...(item.isCustom ? [PALETTE.bold] : []))}`;
			const rightRaw = item.detail ? `${truncateToWidth(item.detail, Math.max(8, innerW - visibleWidth(left) - 3), "…")} ` : "";
			const line = fillRow(left, isSel ? rightRaw : rightRaw ? paint(rightRaw, PALETTE.inkMuted) : "", innerW);
			this.hits.add(originX, originY + rows.length, innerW, 1, () => {
				this.pickerCursor = idx;
				if (isModel) { this.applyModelToDraft(item.id); this.view = "form"; this.formField = "thinking"; }
				else this.pickerSelected.has(item.id) ? this.pickerSelected.delete(item.id) : this.pickerSelected.add(item.id);
			});
			rows.push(isSel ? paintSelectedRow(line) : line);
		}
	}
}

export { validatePresetName };
