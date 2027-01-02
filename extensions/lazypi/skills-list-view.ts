import { truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import { PALETTE, fillRow, padRight, paint, wrapPlain } from "./ansi.ts";
import type { LruCache } from "./fs-utils.ts";
import type { TranscriptMarkdownRenderer } from "./markdown.ts";
import { getGlyphs } from "./terminal.ts";
import type { SkillSortMode } from "./types.ts";
import { clampIndex, ensureScrollVisible, renderCollapsibleGroupRow, renderSearchBarRow, renderSelectableRow } from "./ui-kit.ts";

export type SkillVisualState = "enabled" | "model-disabled" | "disabled";

export interface SkillListEntry<TItem = unknown> {
	id: string;
	name: string;
	group: string;
	description: string;
	state: SkillVisualState;
	color?: string;
	rightTag?: string;
	rightTagColor?: string;
	unavailable?: boolean;
	filePath?: string;
	raw: TItem;
}

export type SharedSkillDisplayRow<TItem = unknown> =
	| {
		kind: "header";
		group: string;
		color: string;
		itemIds: string[];
		firstItemIdx: number;
		count: number;
		enabledCount: number;
		visibleCount: number;
		collapsed: boolean;
	}
	| {
		kind: "item";
		itemIdx: number;
		entry: SkillListEntry<TItem>;
	};

export function renderSharedSelectableRow(
	isCur: boolean,
	leftPlain: string,
	rightPlain: string,
	leftStyled: string,
	rightStyled: string,
	width: number,
): string {
	return renderSelectableRow(isCur, leftPlain, rightPlain, leftStyled, rightStyled, width);
}

export function getSkillStateGlyph(state: SkillVisualState): { glyph: string; color: string } {
	const g = getGlyphs();
	if (state === "enabled") return { glyph: "●", color: PALETTE.success };
	if (state === "model-disabled") return { glyph: g.modelOff, color: PALETTE.accent };
	return { glyph: "○", color: PALETTE.inkMuted };
}

export function buildSharedSkillDisplayRows<TItem>(
	entries: readonly SkillListEntry<TItem>[],
	sortMode: SkillSortMode,
	collapsedGroups?: ReadonlySet<string>,
	filterQuery = "",
): SharedSkillDisplayRow<TItem>[] {
	if (sortMode !== "group") return entries.map((entry, itemIdx) => ({ kind: "item", itemIdx, entry }));
	const hasActiveFilter = filterQuery.trim().length > 0;
	const groupMap = new Map<string, { ids: string[]; enabled: number; visible: number }>();
	for (const e of entries) {
		const g = e.group || "local";
		const rec = groupMap.get(g) ?? { ids: [], enabled: 0, visible: 0 };
		rec.ids.push(e.id);
		if (e.state === "enabled") rec.enabled++;
		else if (e.state === "model-disabled") rec.visible++;
		groupMap.set(g, rec);
	}
	const out: SharedSkillDisplayRow<TItem>[] = [];
	let lastGroup: string | undefined;
	let lastCollapsed = false;
	for (let idx = 0; idx < entries.length; idx++) {
		const entry = entries[idx]!;
		const g = entry.group || "local";
		if (g !== lastGroup) {
			const rec = groupMap.get(g) ?? { ids: [entry.id], enabled: 0, visible: 0 };
			const collapsed = !hasActiveFilter && Boolean(collapsedGroups?.has(g));
			out.push({
				kind: "header",
				group: g,
				color: entry.color ?? PALETTE.info,
				itemIds: rec.ids,
				firstItemIdx: idx,
				count: rec.ids.length,
				enabledCount: rec.enabled,
				visibleCount: rec.visible,
				collapsed,
			});
			lastGroup = g;
			lastCollapsed = collapsed;
		}
		if (!lastCollapsed) out.push({ kind: "item", itemIdx: idx, entry });
	}
	return out;
}

export function resolveSharedSkillCursor<TItem>(
	entries: readonly SkillListEntry<TItem>[],
	displayRows: readonly SharedSkillDisplayRow<TItem>[],
	sortMode: SkillSortMode,
	itemCursor: number,
	selectedGroup: string | undefined,
): { selectedGroup: string | undefined; cursorDisplayIdx: number } {
	const clamped = clampIndex(itemCursor, entries.length);
	let resolvedGroup = sortMode === "group" ? selectedGroup : undefined;
	let idx = resolvedGroup !== undefined ? displayRows.findIndex((r) => r.kind === "header" && r.group === resolvedGroup) : -1;
	if (idx < 0) {
		resolvedGroup = undefined;
		idx = displayRows.findIndex((r) => r.kind === "item" && r.itemIdx === clamped);
	}
	if (idx < 0 && entries[clamped]) {
		const grp = entries[clamped]!.group || "local";
		idx = displayRows.findIndex((r) => r.kind === "header" && r.group === grp);
		if (idx >= 0) resolvedGroup = grp;
	}
	if (idx < 0) {
		idx = 0;
		if (displayRows[0]?.kind === "header") resolvedGroup = displayRows[0].group;
	}
	return { selectedGroup: resolvedGroup, cursorDisplayIdx: idx };
}

export function computeSharedSkillScroll<TItem>(
	displayRows: readonly SharedSkillDisplayRow<TItem>[],
	cursorDisplayIdx: number,
	selectedGroup: string | undefined,
	prevScroll: number,
	viewportHeight: number,
): number {
	let scroll = prevScroll;
	if (cursorDisplayIdx < scroll) {
		scroll = selectedGroup === undefined && cursorDisplayIdx > 0 && displayRows[cursorDisplayIdx - 1]?.kind === "header"
			? cursorDisplayIdx - 1
			: cursorDisplayIdx;
	}
	return ensureScrollVisible(cursorDisplayIdx, scroll, viewportHeight, displayRows.length);
}

export function renderSharedSkillFilterBar(options: {
	query: string;
	focused: boolean;
	cursorVisible: boolean;
	rightStyled: string;
	width: number;
}): string {
	return renderSearchBarRow({
		query: options.query,
		placeholder: "filter…",
		width: options.width,
		rightStyled: options.rightStyled,
		focused: options.focused,
		cursorVisible: options.cursorVisible,
		prefixGlyph: "/",
		prefixBold: options.focused,
	});
}

export function renderSharedSkillGroupHeaderRow(options: {
	group: string;
	count: number;
	enabledCount?: number;
	collapsed: boolean;
	selected: boolean;
	focused: boolean;
	width: number;
	rightPlain?: string;
	rightStyled?: string;
}): string {
	const defaultRatio = options.enabledCount !== undefined && options.width >= 24 && options.count > 0
		? `${options.enabledCount}/${options.count} `
		: "";
	return renderCollapsibleGroupRow({
		label: options.group,
		countText: `(${options.count})`,
		collapsed: options.collapsed,
		selected: options.selected,
		focused: options.focused,
		labelBold: options.selected,
		rightPlain: options.rightPlain ?? defaultRatio,
		rightStyled: options.rightStyled,
		width: options.width,
	});
}

export function renderSharedSkillItemRow<TItem>(options: {
	entry: SkillListEntry<TItem>;
	sortMode: SkillSortMode;
	selected: boolean;
	focused: boolean;
	width: number;
	strikeDisabled?: boolean;
	showAlphaGroup?: boolean;
	inlineDetail?: string;
}): { line: string; indentWidth: number } {
	const { entry, sortMode, selected, focused, width } = options;
	const { glyph, color } = getSkillStateGlyph(entry.state);
	const indent = sortMode === "group" ? "   " : " ";
	const nameStyled =
		entry.state === "disabled" && options.strikeDisabled
			? paint(entry.name, PALETTE.inkMuted, PALETTE.strike)
			: selected
				? paint(entry.name, PALETTE.ink, PALETTE.bold)
				: entry.state === "enabled" && !entry.unavailable
					? paint(entry.name, PALETTE.ink)
					: paint(entry.name, PALETTE.inkMuted);
	const leftPlain = `${indent}${glyph} ${entry.name}`;
	const leftStyled = `${indent}${paint(glyph, color)} ${nameStyled}`;

	let rightPlain = "";
	let rightStyled = "";
	const grpLabel = entry.group || "local";
	const tag = entry.rightTag ?? "";
	const budget = Math.max(8, width - visibleWidth(leftPlain) - 3);
	const showAlphaGrp = sortMode === "alpha" && (options.showAlphaGroup ?? width >= 24);
	const detail = options.inlineDetail?.trim() ?? "";

	if (showAlphaGrp) {
		const grpWithTag = tag ? `${grpLabel}·${tag}` : grpLabel;
		if (detail) {
			const rem = budget - grpWithTag.length - 3;
			const clippedDetail = rem >= 8 ? truncateToWidth(detail, rem, "…") : "";
			rightPlain = `${clippedDetail ? `${clippedDetail} · ` : ""}${grpWithTag} `;
			rightStyled = `${clippedDetail ? paint(`${clippedDetail} · `, PALETTE.inkMuted) : ""}${paint(grpLabel, PALETTE.inkMuted)}${tag ? paint(`·${tag}`, PALETTE.inkMuted) : ""} `;
		} else {
			rightPlain = `${grpWithTag} `;
			rightStyled = `${paint(grpLabel, PALETTE.inkMuted)}${tag ? paint(`·${tag}`, PALETTE.inkMuted) : ""} `;
		}
	} else if (tag) {
		rightPlain = `${tag} `;
		rightStyled = `${paint(tag, entry.rightTagColor ?? PALETTE.inkMuted)} `;
	} else if (detail) {
		const clipped = truncateToWidth(detail, budget, "…");
		rightPlain = `${clipped} `;
		rightStyled = paint(rightPlain, PALETTE.inkMuted);
	}

	return {
		line: renderSharedSelectableRow(focused && selected, leftPlain, rightPlain, leftStyled, rightStyled, width),
		indentWidth: indent.length,
	};
}

export function renderSharedSkillGroupInspectorLines<TItem>(options: {
	group: string;
	entries: readonly SkillListEntry<TItem>[];
	innerW: number;
	labels?: { enabled: string; visible: string; disabled: string };
	strikeDisabled?: boolean;
}): string[] {
	const g = getGlyphs();
	const labels = options.labels ?? { enabled: "on", visible: "visible", disabled: "off" };
	let enabledN = 0;
	let visibleN = 0;
	let disabledN = 0;
	for (const e of options.entries) {
		if (e.state === "enabled") enabledN++;
		else if (e.state === "model-disabled") visibleN++;
		else disabledN++;
	}
	const countLbl = `(${options.entries.length} ${options.entries.length === 1 ? "skill" : "skills"})`;
	return [
		`  ${paint(options.group, PALETTE.ink, PALETTE.bold)} ${paint(countLbl, PALETTE.inkMuted)}`,
		`  ${paint(`● ${enabledN} ${labels.enabled}`, PALETTE.success)} · ${paint(`${g.modelOff} ${visibleN} ${labels.visible}`, PALETTE.accent)} · ${paint(`○ ${disabledN} ${labels.disabled}`, PALETTE.inkMuted)}`,
		`  ${paint("─".repeat(Math.max(4, options.innerW - 4)), PALETTE.border)}`,
		...options.entries.map((e) => {
			const { glyph, color } = getSkillStateGlyph(e.state);
			const namePaint =
				e.state === "disabled" && options.strikeDisabled
					? paint(e.name, PALETTE.inkMuted, PALETTE.strike)
					: e.state === "enabled"
						? paint(e.name, PALETTE.ink, PALETTE.bold)
						: paint(e.name, PALETTE.inkMuted);
			const desc = e.description.replace(/\s+/g, " ").trim();
			return `  ${paint(glyph, color)} ${namePaint}${desc ? `  ${paint(desc, PALETTE.inkMuted)}` : ""}`;
		}),
	];
}

export function renderSharedSkillDetailLines(options: {
	name: string;
	group: string;
	description?: string;
	extraHeaderBadge?: string;
	metaLines?: readonly string[];
	markdownBody?: string;
	emptyBodyNote?: string;
	innerW: number;
	markdown: TranscriptMarkdownRenderer;
}): string[] {
	const { name, group, innerW } = options;
	const badges = [options.extraHeaderBadge, paint(group || "local", PALETTE.inkMuted)].filter(Boolean).join("  ");
	const header = `  ${paint(name, PALETTE.ink, PALETTE.bold)}  ${badges}`;
	const lines: string[] = visibleWidth(header) <= innerW
		? [header]
		: [`  ${paint(name, PALETTE.ink, PALETTE.bold)}`, `  ${badges}`];
	if (options.metaLines?.length) lines.push(...options.metaLines);
	if (options.description?.trim()) {
		lines.push(...wrapPlain(options.description.trim(), Math.max(12, innerW - 4)).map((dl) => `  ${paint(dl, PALETTE.inkMuted)}`));
	}
	lines.push(`  ${paint("─".repeat(Math.max(4, innerW - 4)), PALETTE.border)}`);
	if (options.markdownBody) lines.push(...options.markdown.render(options.markdownBody, innerW, 2));
	else if (options.emptyBodyNote) lines.push(paint(`  ${options.emptyBodyNote}`, PALETTE.inkMuted));
	return lines;
}

export type SkillMarkdownCache = Map<string, string> | LruCache<string, string>;
