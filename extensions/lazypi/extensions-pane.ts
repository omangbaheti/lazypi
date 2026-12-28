import { fuzzyMatch, truncateToWidth } from "@earendil-works/pi-tui";
import { PALETTE, fillRow, padRight, paint, paintSelectedRow, renderBoxPane, renderInputText, wrapPlain } from "./ansi.ts";
import type { ExtensionsManager } from "./extensions-manager.ts";
import type { TranscriptMarkdownRenderer } from "./markdown.ts";
import { formatMcpExposureShort } from "./mcp-store.ts";
import { readFileHead } from "./skill-groups.ts";
import { formatSkillStateLabel } from "./supi-skills-store.ts";
import { getGlyphs, normalizeLineEndings, stripUtf8Bom } from "./terminal.ts";
import type {
	ExtensionsTab,
	HitRegion,
	McpExposureMode,
	SkillConfigScope,
	SkillInvocationState,
	SkillSortMode,
	SkillStateSource,
} from "./types.ts";

export interface FilteredExtensionItem {
	id: string;
	name: string;
	scope: string;
	enabled: boolean;
	description: string;
	isSelf?: boolean;
	group?: string;
	groupColor?: string;
	state?: SkillInvocationState;
	stateSource?: SkillStateSource;
	mcpConnected?: boolean;
	mcpExposure?: McpExposureMode;
	mcpToolCount?: number;
	mcpEnabledToolCount?: number;
}

export function getFilteredExtensions(
	extensions: ExtensionsManager,
	extensionsTab: ExtensionsTab,
	filterQuery: string,
	sortMode: SkillSortMode,
): FilteredExtensionItem[] {
	const q = filterQuery.trim().toLowerCase();
	if (extensionsTab === "skills") {
		const rawItems: FilteredExtensionItem[] = extensions.getSkills().map((s) => ({
			id: s.name,
			name: s.name,
			scope: s.scope,
			enabled: s.enabled,
			description: s.description,
			group: s.group ?? "local",
			groupColor: s.groupColor ?? PALETTE.info,
			state: s.state ?? (s.enabled ? "enabled" : "disabled"),
			stateSource: s.stateSource ?? "default",
		}));
		const filtered = q
			? rawItems.filter(
					(i) =>
						fuzzyMatch(q, i.name.toLowerCase()).matches ||
						(i.group ?? "").toLowerCase().includes(q) ||
						i.description.toLowerCase().includes(q),
				)
			: rawItems;
		if (sortMode === "group") {
			return filtered.sort((a, b) => {
				const g = (a.group ?? "local").localeCompare(b.group ?? "local");
				if (g !== 0) return g;
				return a.name.localeCompare(b.name);
			});
		}
		return filtered.sort((a, b) => a.name.localeCompare(b.name));
	}
	if (extensionsTab === "mcp") {
		const servers = extensions.getMcpServers?.() ?? [];
		const items: FilteredExtensionItem[] = servers.map((srv) => {
			let enabledTools = 0;
			for (const t of srv.tools) {
				if (t.enabled) enabledTools++;
			}
			return {
				id: srv.name,
				name: srv.name,
				scope: srv.scope,
				enabled: srv.enabled,
				description: srv.description || srv.endpoint,
				mcpConnected: srv.connected,
				mcpExposure: srv.exposure,
				mcpToolCount: srv.tools.length,
				mcpEnabledToolCount: enabledTools,
			};
		});
		if (!q) return items;
		return items.filter((item, idx) => {
			const srv = servers[idx];
			return (
				fuzzyMatch(q, item.name.toLowerCase()).matches ||
				item.description.toLowerCase().includes(q) ||
				Boolean(srv?.tools.some((t) => t.name.toLowerCase().includes(q)))
			);
		});
	}
	const items: FilteredExtensionItem[] = extensions.getPlugins().map((p) => ({
		id: p.id,
		name: p.name,
		scope:
			p.tools.length > 0 ? `${p.type} · ${p.tools.length}t` : `${p.type} · ${p.scope}`,
		enabled: p.enabled,
		description: p.description,
		isSelf: p.isSelf,
	}));
	return q
		? items.filter(
				(i) =>
					fuzzyMatch(q, i.name.toLowerCase()).matches ||
					i.description.toLowerCase().includes(q),
			)
		: items;
}

export function readSkillMarkdownBody(
	filePath: string,
	cache: Map<string, string>,
	maxBytes = 262144,
): string | undefined {
	if (!filePath) return undefined;
	const cached = cache.get(filePath);
	if (cached !== undefined) {
		// True LRU refresh
		cache.delete(filePath);
		cache.set(filePath, cached);
		return cached;
	}
	const raw = readFileHead(filePath, maxBytes);
	if (raw === undefined) return undefined;
	const normalized = normalizeLineEndings(stripUtf8Bom(raw));
	// Strip leading YAML frontmatter (`--- ... ---`) so the reader jumps straight to the skill content
	const body = normalized.replace(/^---\n[\s\S]*?\n---\n?/, "").trim();
	const content = body || normalized.trim();
	if (cache.size >= 64) {
		const firstKey = cache.keys().next().value;
		if (firstKey !== undefined) cache.delete(firstKey);
	}
	cache.set(filePath, content);
	return content;
}

export type SkillDisplayRow =
	| {
			kind: "header";
			group: string;
			color: string;
			count: number;
			enabledCount: number;
			collapsed: boolean;
		}
	| { kind: "item"; itemIdx: number; item: FilteredExtensionItem };

/**
 * Builds the visible row list for the `[3] Skills` tab, emitting collapsible group
 * headers in `group` sort mode (auto-expanding matching groups while a `/` filter is active).
 */
export function buildSkillDisplayRows(
	extItems: readonly FilteredExtensionItem[],
	sortMode: SkillSortMode,
	collapsedGroups?: ReadonlySet<string>,
	filterQuery = "",
): SkillDisplayRow[] {
	const rows: SkillDisplayRow[] = [];
	if (sortMode !== "group") {
		for (let idx = 0; idx < extItems.length; idx++) {
			rows.push({ kind: "item", itemIdx: idx, item: extItems[idx]! });
		}
		return rows;
	}
	const hasActiveFilter = filterQuery.trim().length > 0;
	const groupCounts = new Map<string, { total: number; enabled: number }>();
	for (const it of extItems) {
		const g = it.group ?? "local";
		const st = it.state ?? (it.enabled ? "enabled" : "disabled");
		const bucket = groupCounts.get(g) ?? { total: 0, enabled: 0 };
		bucket.total++;
		if (st === "enabled") bucket.enabled++;
		groupCounts.set(g, bucket);
	}
	let lastGroup: string | undefined;
	let lastCollapsed = false;
	for (let idx = 0; idx < extItems.length; idx++) {
		const it = extItems[idx]!;
		const g = it.group ?? "local";
		if (g !== lastGroup) {
			const stats = groupCounts.get(g) ?? { total: 1, enabled: 0 };
			const collapsed = !hasActiveFilter && Boolean(collapsedGroups?.has(g));
			rows.push({
				kind: "header",
				group: g,
				color: it.groupColor ?? PALETTE.info,
				count: stats.total,
				enabledCount: stats.enabled,
				collapsed,
			});
			lastGroup = g;
			lastCollapsed = collapsed;
		}
		if (!lastCollapsed) {
			rows.push({ kind: "item", itemIdx: idx, item: it });
		}
	}
	return rows;
}

export interface RenderExtensionsPaneResult {
	lines: string[];
	extCursor: number;
	extScroll: number;
	selectedSkillGroup?: string;
}

export function renderExtensionsPane(options: {
	startX?: number;
	width: number;
	height: number;
	startY: number;
	counts: ReturnType<ExtensionsManager["getCounts"]>;
	collapsible: boolean;
	extensionsCollapsed: boolean;
	extensionsTab: ExtensionsTab;
	isFocused: boolean;
	extInspectorFocused: boolean;
	extItems: readonly FilteredExtensionItem[];
	extCursor: number;
	extScroll: number;
	extFilterMode: boolean;
	extFilterQuery: string;
	cursorVisible?: boolean;
	scopeMode: SkillConfigScope;
	sortMode: SkillSortMode;
	mcpScopeMode?: SkillConfigScope;
	collapsedSkillGroups?: ReadonlySet<string>;
	selectedSkillGroup?: string;
	hitRegions: HitRegion[];
}): RenderExtensionsPaneResult {
	const ox = options.startX ?? 0;
	const {
		width,
		height,
		startY,
		counts,
		collapsible,
		extensionsCollapsed,
		extensionsTab,
		isFocused,
		extInspectorFocused,
		extItems,
		extFilterMode,
		extFilterQuery,
		cursorVisible = true,
		scopeMode,
		sortMode,
		mcpScopeMode = "global",
		hitRegions,
	} = options;
	const compactTabs = width < 33;
	const sLabel = compactTabs ? "Skl" : "Skills";
	const pLabel = compactTabs ? "Plg" : "Plugins";
	const mLabel = "MCP";

	if (collapsible && extensionsCollapsed) {
		hitRegions.push({
			x: ox,
			y: startY,
			width,
			height: 1,
			action: { type: "toggle_ext_collapse" },
		});
		return {
			lines: renderBoxPane({
				title: `${getGlyphs().caretRight} [3] Skills · Plugins · MCP`,
				rightLabel: `${counts.enabledSkills}/${counts.totalSkills}`,
				width,
				height: 1,
				focused: false,
				collapsed: true,
				lines: [],
			}),
			extCursor: options.extCursor,
			extScroll: options.extScroll,
		};
	}

	hitRegions.push({
		x: ox,
		y: startY,
		width,
		height,
		action: { type: "focus_pane", pane: "extensions" },
	});

	const mkExtTab = (label: string, active: boolean) =>
		active
			? paint(label, isFocused ? PALETTE.accent : PALETTE.ink, PALETTE.bold)
			: paint(label, PALETTE.inkMuted);
	const prefix = "[3]";
	const sepRaw = compactTabs ? "·" : " · ";
	const sep = paint(sepRaw, PALETTE.border);
	const titleRich =
		`${paint(prefix, isFocused ? PALETTE.accent : PALETTE.ink, PALETTE.bold)} ` +
		`${mkExtTab(sLabel, extensionsTab === "skills")}${sep}` +
		`${mkExtTab(pLabel, extensionsTab === "plugins")}${sep}` +
		`${mkExtTab(mLabel, extensionsTab === "mcp")}`;

	let tx = ox + 3 + prefix.length + 1;
	hitRegions.push({
		x: tx,
		y: startY,
		width: sLabel.length,
		height: 1,
		action: { type: "select_ext_tab", tab: "skills" },
	});
	tx += sLabel.length + sepRaw.length;
	hitRegions.push({
		x: tx,
		y: startY,
		width: pLabel.length,
		height: 1,
		action: { type: "select_ext_tab", tab: "plugins" },
	});
	tx += pLabel.length + sepRaw.length;
	hitRegions.push({
		x: tx,
		y: startY,
		width: mLabel.length,
		height: 1,
		action: { type: "select_ext_tab", tab: "mcp" },
	});

	const extInnerW = width - 2;
	const extBody: string[] = [];
	const extCursor = Math.max(0, Math.min(options.extCursor, Math.max(0, extItems.length - 1)));
	let extScroll = options.extScroll;
	let selectedSkillGroupOut: string | undefined = options.selectedSkillGroup;

	let rowOffsetY = 1;

	// Skills scope (Project/Global) + sort (Group/A-Z) + master All toggle
	if (extensionsTab === "skills" && height >= 5) {
		const scopeRaw = scopeMode === "project" ? "Project" : "Global";
		const sortRaw = sortMode === "group" ? "Group" : "A-Z";
		const activeSkills = counts.enabledSkills + (counts.modelDisabledSkills ?? 0);
		const anyActive = activeSkills > 0;
		const statusGlyph = !anyActive
			? paint("○", PALETTE.danger)
			: counts.enabledSkills > 0
				? paint("●", PALETTE.success, PALETTE.bold)
				: paint(getGlyphs().modelOff, PALETTE.accent, PALETTE.bold);

		if (counts.totalSkills > 0 && height <= 6) {
			// Compact single-row toolbar when panel height is tight
			const compactScope = extInnerW < 30 ? (scopeMode === "project" ? "Proj" : "Glob") : scopeRaw;
			const compactSort = extInnerW < 30 ? (sortMode === "group" ? "Grp" : "A-Z") : sortRaw;
			const leftBar = ` ${paint(compactScope, PALETTE.accent, PALETTE.bold)}${paint("(t)", PALETTE.inkMuted)}${paint("·", PALETTE.border)}${paint(compactSort, PALETTE.info, PALETTE.bold)}${paint("(s)", PALETTE.inkMuted)}`;
			const actionBadge = anyActive
				? `${paint("Off", PALETTE.danger, PALETTE.bold)}${paint("(A) ", PALETTE.inkMuted)}`
				: `${paint("On", PALETTE.success, PALETTE.bold)}${paint("(A) ", PALETTE.inkMuted)}`;
			extBody.push(fillRow(leftBar, actionBadge, extInnerW));
			const barY = startY + rowOffsetY;
			const scopeW = compactScope.length + 4;
			const sortW = compactSort.length + 4;
			const toggleW = Math.max(7, extInnerW - scopeW - sortW);
			hitRegions.push(
				{ x: ox + 1, y: barY, width: scopeW, height: 1, action: { type: "toggle_skill_scope" } },
				{ x: ox + 1 + scopeW, y: barY, width: sortW, height: 1, action: { type: "toggle_skill_sort" } },
				{ x: ox + 1 + scopeW + sortW, y: barY, width: toggleW, height: 1, action: { type: "toggle_all_skills" } },
			);
			rowOffsetY++;
		} else {
			const leftBar = ` ${paint(scopeRaw, PALETTE.accent, PALETTE.bold)}${paint(" (t)", PALETTE.inkMuted)}`;
			const rightBar = `${paint(sortRaw, PALETTE.info, PALETTE.bold)}${paint(" (s) ", PALETTE.inkMuted)}`;
			extBody.push(fillRow(leftBar, rightBar, extInnerW));
			const barY = startY + rowOffsetY;
			hitRegions.push({
				x: ox + 1,
				y: barY,
				width: Math.max(10, Math.floor(extInnerW / 2)),
				height: 1,
				action: { type: "toggle_skill_scope" },
			});
			hitRegions.push({
				x: ox + 1 + Math.max(10, Math.floor(extInnerW / 2)),
				y: barY,
				width: Math.max(8, extInnerW - Math.max(10, Math.floor(extInnerW / 2))),
				height: 1,
				action: { type: "toggle_skill_sort" },
			});
			rowOffsetY++;

			// Clickable master toggle to disable or re-enable all skills at once
			if (counts.totalSkills > 0 && height >= 7) {
				const labelText = extInnerW < 28 ? "All" : "All skills";
				const countText = `(${activeSkills}/${counts.totalSkills})`;
				const leftToggle = ` ${statusGlyph} ${paint(labelText, anyActive ? PALETTE.ink : PALETTE.inkMuted, PALETTE.bold)} ${paint(countText, PALETTE.inkMuted)}`;
				const actionBadge = anyActive
					? `${paint("Off", PALETTE.danger, PALETTE.bold)}${paint(" (A) ", PALETTE.inkMuted)}`
					: `${paint("On", PALETTE.success, PALETTE.bold)}${paint(" (A) ", PALETTE.inkMuted)}`;
				extBody.push(fillRow(leftToggle, actionBadge, extInnerW));
				hitRegions.push({
					x: ox + 1,
					y: startY + rowOffsetY,
					width: extInnerW,
					height: 1,
					action: { type: "toggle_all_skills" },
				});
				rowOffsetY++;
			}
		}
	}

	// MCP scope (Global/Project mcp.json) compact clickable toolbar
	if (extensionsTab === "mcp" && height >= 5) {
		const scopeRaw = mcpScopeMode === "project" ? "Project" : "Global";
		const enabledCount = extItems.filter((it) => it.enabled).length;
		const leftBar = ` ${paint(scopeRaw, PALETTE.accent, PALETTE.bold)}${paint(" (t)", PALETTE.inkMuted)}`;
		const rightBar = `${paint(`${enabledCount}/${extItems.length} on`, PALETTE.info)} `;
		extBody.push(fillRow(leftBar, rightBar, extInnerW));
		hitRegions.push({
			x: ox + 1,
			y: startY + rowOffsetY,
			width: Math.max(10, Math.floor(extInnerW / 2)),
			height: 1,
			action: { type: "toggle_mcp_scope" },
		});
		rowOffsetY++;
	}

	if (extFilterMode || extFilterQuery) {
		const slash = extFilterMode
			? paint("/", PALETTE.accent, PALETTE.bold)
			: paint("/", PALETTE.inkMuted);
		const rightMeta = extFilterMode ? `${extItems.length} · Esc ` : `${extItems.length} `;
		extBody.push(
			fillRow(
				` ${slash} ${renderInputText(extFilterQuery, "filter…", extFilterMode, cursorVisible)}`,
				paint(rightMeta, PALETTE.inkMuted),
				extInnerW,
			),
		);
		rowOffsetY++;
	}

	const listSpace = Math.max(1, height - 2 - (rowOffsetY - 1));

	if (extItems.length === 0) {
		extBody.push(
			paint(
				extensionsTab === "mcp" && !extFilterQuery
					? " No MCP servers in mcp.json"
					: " No matches",
				PALETTE.inkMuted,
			),
		);
	} else if (extensionsTab === "skills") {
		const displayRows = buildSkillDisplayRows(
			extItems,
			sortMode,
			options.collapsedSkillGroups,
			extFilterQuery,
		);

		// Resolve cursor position (either a group header or an expanded skill row)
		let resolvedSelectedGroup = sortMode === "group" ? options.selectedSkillGroup : undefined;
		let cursorDisplayIdx = -1;
		if (resolvedSelectedGroup !== undefined) {
			cursorDisplayIdx = displayRows.findIndex(
				(r) => r.kind === "header" && r.group === resolvedSelectedGroup,
			);
			if (cursorDisplayIdx < 0) resolvedSelectedGroup = undefined;
		}
		if (cursorDisplayIdx < 0) {
			cursorDisplayIdx = displayRows.findIndex(
				(r) => r.kind === "item" && r.itemIdx === extCursor,
			);
		}
		if (cursorDisplayIdx < 0 && extItems[extCursor]) {
			// Selected skill's group is collapsed -> land cursor cleanly on its group header
			const parentGroup = extItems[extCursor]!.group ?? "local";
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
		selectedSkillGroupOut = resolvedSelectedGroup;

		if (cursorDisplayIdx < extScroll) {
			extScroll =
				resolvedSelectedGroup === undefined &&
				cursorDisplayIdx > 0 &&
				displayRows[cursorDisplayIdx - 1]?.kind === "header"
					? cursorDisplayIdx - 1
					: cursorDisplayIdx;
		}
		if (cursorDisplayIdx >= extScroll + listSpace) {
			extScroll = cursorDisplayIdx - listSpace + 1;
		}
		extScroll = Math.max(0, Math.min(extScroll, Math.max(0, displayRows.length - listSpace)));

		const glyphs = getGlyphs();
		for (let i = 0; i < listSpace; i++) {
			const row = displayRows[extScroll + i];
			if (!row) break;
			const rowY = startY + rowOffsetY + i;
			if (row.kind === "header") {
				const caret = row.collapsed ? glyphs.caretRight : glyphs.caretDown;
				const isSelHdr = resolvedSelectedGroup === row.group;
				const isCurHdr = isFocused && isSelHdr;
				const showRatio = extInnerW >= 24 && row.count > 0;
				const ratioPlain = showRatio ? `${row.enabledCount}/${row.count} ` : "";
				if (isCurHdr) {
					const leftPlain = ` ${caret} ● ${row.group} (${row.count})`;
					const fitted = ratioPlain
						? fillRow(leftPlain, ratioPlain, extInnerW)
						: padRight(truncateToWidth(leftPlain, extInnerW, "…"), extInnerW);
					extBody.push(paintSelectedRow(fitted));
				} else {
					const caretStyled = paint(caret, row.collapsed || isSelHdr ? PALETTE.accent : PALETTE.inkMuted);
					const leftStyled = ` ${caretStyled} ${paint("●", row.color, PALETTE.bold)} ${paint(row.group, isSelHdr ? PALETTE.accent : row.color, PALETTE.bold)} ${paint(`(${row.count})`, PALETTE.inkMuted)}`;
					const rightStyled = ratioPlain ? paint(ratioPlain, PALETTE.inkMuted) : "";
					extBody.push(
						rightStyled
							? fillRow(leftStyled, rightStyled, extInnerW)
							: padRight(truncateToWidth(leftStyled, extInnerW, "…"), extInnerW),
					);
				}
				hitRegions.push({
					x: ox + 1,
					y: rowY,
					width: extInnerW,
					height: 1,
					action: { type: "toggle_skill_group", group: row.group },
				});
				continue;
			}

			const { item, itemIdx } = row;
			const isSelRow = resolvedSelectedGroup === undefined && itemIdx === extCursor;
			const isCur = isFocused && isSelRow;
			const state = item.state ?? (item.enabled ? "enabled" : "disabled");
			const glyphPlain = state === "enabled" ? "●" : state === "model-disabled" ? getGlyphs().modelOff : "○";
			const grpColor = item.groupColor ?? PALETTE.info;
			const grpLabel = item.group ?? "local";
			const srcBadge =
				item.stateSource === "project" ? "P" : item.stateSource === "global" ? "G" : "";
			const showGroupTag = sortMode === "alpha" && extInnerW >= 24;

			if (isCur) {
				const rightPlain = showGroupTag
					? `${grpLabel}${srcBadge ? `·${srcBadge}` : ""} `
					: srcBadge
						? `${srcBadge} `
						: "";
				const groupDotPlain = sortMode === "alpha" ? "▪ " : "";
				const leftPlain = ` ${glyphPlain} ${groupDotPlain}${item.name}`;
				const fitted = rightPlain
					? fillRow(leftPlain, rightPlain, extInnerW)
					: padRight(truncateToWidth(leftPlain, extInnerW, "…"), extInnerW);
				extBody.push(paintSelectedRow(fitted));
			} else {
				const glyphStyled =
					state === "enabled"
						? paint(glyphPlain, PALETTE.success, PALETTE.bold)
						: state === "model-disabled"
							? paint(glyphPlain, PALETTE.accent)
							: paint(glyphPlain, PALETTE.danger);
				const nameStyled =
					state === "disabled"
						? isSelRow
							? paint(item.name, PALETTE.accent, PALETTE.bold, PALETTE.strike)
							: paint(item.name, PALETTE.inkMuted, PALETTE.strike)
						: isSelRow
							? paint(item.name, PALETTE.accent, PALETTE.bold)
							: state === "model-disabled"
								? paint(item.name, PALETTE.inkMuted)
								: paint(item.name, PALETTE.ink);
				const groupDot = sortMode === "alpha" ? `${paint("▪", grpColor)} ` : "";
				const leftStyled = ` ${glyphStyled} ${groupDot}${nameStyled}`;
				const rightStyled = showGroupTag
					? `${paint(grpLabel, grpColor)}${srcBadge ? paint(`·${srcBadge}`, PALETTE.inkMuted) : ""} `
					: srcBadge
						? `${paint(srcBadge, item.stateSource === "project" ? PALETTE.accent : PALETTE.info)} `
						: "";
				extBody.push(
					rightStyled
						? fillRow(leftStyled, rightStyled, extInnerW)
						: padRight(truncateToWidth(leftStyled, extInnerW, "…"), extInnerW),
				);
			}

					hitRegions.push({
				x: ox + 1,
				y: rowY,
				width: extInnerW,
				height: 1,
				action: { type: "select_ext_row", index: itemIdx, toggle: false },
			});
			hitRegions.push({
				x: ox + 1,
				y: rowY,
				width: 4,
				height: 1,
				action: { type: "select_ext_row", index: itemIdx, toggle: true },
			});
		}
	} else if (extensionsTab === "mcp") {
		if (extCursor < extScroll) extScroll = extCursor;
		if (extCursor >= extScroll + listSpace) {
			extScroll = extCursor - listSpace + 1;
		}
		extScroll = Math.max(0, Math.min(extScroll, Math.max(0, extItems.length - listSpace)));
		for (let i = 0; i < listSpace; i++) {
			const realIdx = extScroll + i;
			const item = extItems[realIdx];
			if (!item) break;
			const isSelRow = realIdx === extCursor;
			const isCur = isFocused && isSelRow;
			const glyphPlain = !item.enabled ? "○" : item.mcpConnected ? "●" : getGlyphs().modelOff;
			const toolCount = item.mcpToolCount ?? 0;
			const enabledToolCount = item.mcpEnabledToolCount ?? 0;
			const expTag = item.mcpExposure ? formatMcpExposureShort(item.mcpExposure) : "cm";
			const rightPlain = !item.enabled
				? "off "
				: toolCount > 0
					? `${enabledToolCount}/${toolCount}t·${expTag} `
					: `${expTag} `;

			if (isCur) {
				const leftPlain = ` ${glyphPlain} ${item.name}`;
				const fitted =
					extInnerW >= 22
						? fillRow(leftPlain, rightPlain, extInnerW)
						: padRight(truncateToWidth(leftPlain, extInnerW, "…"), extInnerW);
				extBody.push(paintSelectedRow(fitted));
			} else {
				const glyphStyled = !item.enabled
					? paint(glyphPlain, PALETTE.danger)
					: item.mcpConnected
						? paint(glyphPlain, PALETTE.success, PALETTE.bold)
						: paint(glyphPlain, PALETTE.accent);
				const nameStyled = !item.enabled
					? isSelRow
						? paint(item.name, PALETTE.accent, PALETTE.bold, PALETTE.strike)
						: paint(item.name, PALETTE.inkMuted, PALETTE.strike)
					: isSelRow
						? paint(item.name, PALETTE.accent, PALETTE.bold)
						: paint(item.name, PALETTE.ink);
				const leftStyled = ` ${glyphStyled} ${nameStyled}`;
				const rightStyled =
					extInnerW >= 22
						? paint(rightPlain, !item.enabled ? PALETTE.inkMuted : PALETTE.info)
						: "";
				extBody.push(
					rightStyled
						? fillRow(leftStyled, rightStyled, extInnerW)
						: padRight(truncateToWidth(leftStyled, extInnerW, "…"), extInnerW),
				);
			}

			const rowY = startY + rowOffsetY + i;
			hitRegions.push({
				x: ox + 1,
				y: rowY,
				width: extInnerW,
				height: 1,
				action: { type: "select_ext_row", index: realIdx, toggle: false },
			});
			hitRegions.push({
				x: ox + 1,
				y: rowY,
				width: 4,
				height: 1,
				action: { type: "select_ext_row", index: realIdx, toggle: true },
			});
		}
	} else {
		if (extCursor < extScroll) extScroll = extCursor;
		if (extCursor >= extScroll + listSpace) {
			extScroll = extCursor - listSpace + 1;
		}
		extScroll = Math.max(0, Math.min(extScroll, Math.max(0, extItems.length - listSpace)));
		for (let i = 0; i < listSpace; i++) {
			const realIdx = extScroll + i;
			const item = extItems[realIdx];
			if (!item) break;
			const isSelRow = realIdx === extCursor;
			const isCur = isFocused && isSelRow;
			const glyphPlain = item.enabled ? "●" : "○";

			if (isCur) {
				const rawLine = ` ${glyphPlain} ${item.name}`;
				const fitted = padRight(truncateToWidth(rawLine, extInnerW, "…"), extInnerW);
				extBody.push(paintSelectedRow(fitted));
			} else {
				const glyphStyled = item.enabled
					? paint(glyphPlain, PALETTE.success, PALETTE.bold)
					: paint(glyphPlain, PALETTE.danger);
				const nameStyled = !item.enabled
					? isSelRow
						? paint(item.name, PALETTE.accent, PALETTE.bold, PALETTE.strike)
						: paint(item.name, PALETTE.inkMuted, PALETTE.strike)
					: isSelRow
						? paint(item.name, PALETTE.accent, PALETTE.bold)
						: paint(item.name, PALETTE.ink);
				extBody.push(padRight(truncateToWidth(` ${glyphStyled} ${nameStyled}`, extInnerW, "…"), extInnerW));
			}

			const rowY = startY + rowOffsetY + i;
			hitRegions.push({
				x: ox + 1,
				y: rowY,
				width: extInnerW,
				height: 1,
				action: { type: "select_ext_row", index: realIdx, toggle: false },
			});
			hitRegions.push({
				x: ox + 1,
				y: rowY,
				width: 4,
				height: 1,
				action: { type: "select_ext_row", index: realIdx, toggle: true },
			});
		}
	}

	const counter = extItems.length > 0 ? `${extCursor + 1}/${extItems.length}` : undefined;
	return {
		lines: renderBoxPane({
			title: "[3] Skills · Plugins · MCP",
			titleRich,
			bottomRight: counter ? paint(counter, isFocused ? PALETTE.accent : PALETTE.inkMuted) : undefined,
			width,
			height,
			focused: isFocused,
			lines: extBody,
		}),
		extCursor,
		extScroll,
		selectedSkillGroup: extensionsTab === "skills" && sortMode === "group" ? selectedSkillGroupOut : undefined,
	};
}

export interface RenderExtensionInspectorResult {
	lines: string[];
	extInspectorScroll: number;
	lastExtInspectorMaxScroll: number;
	lastExtInspectorViewportHeight: number;
	lastExtInspectorSkillKey: string;
	mcpToolCursor: number;
}

export function renderExtensionInspector(options: {
	startX: number;
	startY: number;
	width: number;
	height: number;
	extensions: ExtensionsManager;
	extensionsTab: ExtensionsTab;
	filteredItems: readonly FilteredExtensionItem[];
	extCursor: number;
	extInspectorFocused: boolean;
	extInspectorScroll: number;
	lastExtInspectorSkillKey: string;
	mcpToolCursor: number;
	activeScope: SkillConfigScope;
	mcpScope: SkillConfigScope;
	sortMode: SkillSortMode;
	selectedSkillGroup?: string;
	collapsedSkillGroups?: ReadonlySet<string>;
	markdown: TranscriptMarkdownRenderer;
	skillContentCache: Map<string, string>;
	hitRegions: HitRegion[];
}): RenderExtensionInspectorResult {
	const {
		startX,
		startY,
		width,
		height,
		extensions,
		extensionsTab,
		filteredItems,
		extCursor,
		extInspectorFocused,
		activeScope,
		mcpScope,
		sortMode,
		markdown,
		skillContentCache,
		hitRegions,
	} = options;
	const innerW = width - 2;
	const viewportH = Math.max(1, height - 2);
	const lines: string[] = [];

	if (extensionsTab === "skills" && sortMode === "group" && options.selectedSkillGroup) {
		const grpName = options.selectedSkillGroup;
		const grpItems = filteredItems.filter((it) => (it.group ?? "local") === grpName);
		const grpColor = grpItems[0]?.groupColor ?? PALETTE.info;
		const isCollapsed = Boolean(options.collapsedSkillGroups?.has(grpName));
		const g = getGlyphs();
		let enabledN = 0;
		let modelOffN = 0;
		let disabledN = 0;
		for (const it of grpItems) {
			const st = it.state ?? (it.enabled ? "enabled" : "disabled");
			if (st === "enabled") enabledN++;
			else if (st === "model-disabled") modelOffN++;
			else disabledN++;
		}
		lines.push(
			`  ${paint("●", grpColor, PALETTE.bold)} ${paint(grpName, grpColor, PALETTE.bold)} ${paint(`(${grpItems.length} ${grpItems.length === 1 ? "skill" : "skills"})`, PALETTE.inkMuted)}  ${paint(isCollapsed ? `${g.caretRight} collapsed` : `${g.caretDown} expanded`, isCollapsed ? PALETTE.accent : PALETTE.inkMuted)}`,
			`  ${paint(`● ${enabledN} enabled`, PALETTE.success)} · ${paint(`${g.modelOff} ${modelOffN} model-off`, PALETTE.accent)} · ${paint(`○ ${disabledN} disabled`, PALETTE.inkMuted)}`,
			`  ${paint("Space / Enter / c", PALETTE.ink, PALETTE.bold)} ${paint("toggle group", PALETTE.inkMuted)} · ${paint("C", PALETTE.ink, PALETTE.bold)} ${paint("collapse/expand all", PALETTE.inkMuted)}`,
			`  ${paint("─".repeat(Math.max(4, innerW - 4)), PALETTE.border)}`,
		);
		for (const it of grpItems) {
			const st = it.state ?? (it.enabled ? "enabled" : "disabled");
			const glyph = st === "enabled" ? paint("●", PALETTE.success, PALETTE.bold) : st === "model-disabled" ? paint(g.modelOff, PALETTE.accent) : paint("○", PALETTE.danger);
			const namePaint = st === "disabled" ? paint(it.name, PALETTE.inkMuted, PALETTE.strike) : st === "model-disabled" ? paint(it.name, PALETTE.inkMuted) : paint(it.name, PALETTE.ink, PALETTE.bold);
			const desc = it.description.replace(/\s+/g, " ").trim();
			lines.push(`  ${glyph} ${namePaint}${desc ? `  ${paint(desc, PALETTE.inkMuted)}` : ""}`);
		}
		const maxScroll = Math.max(0, lines.length - viewportH);
		const scroll = Math.max(0, Math.min(options.extInspectorScroll, maxScroll));
		const visible = lines.slice(scroll, scroll + viewportH).map((l) => padRight(l, innerW));
		return {
			lines: renderBoxPane({
				title: `Skill Group · ${grpName}`,
				rightLabel: isCollapsed ? "collapsed" : "expanded",
				width,
				height,
				focused: extInspectorFocused,
				lines: visible,
			}),
			extInspectorScroll: scroll,
			lastExtInspectorMaxScroll: maxScroll,
			lastExtInspectorViewportHeight: viewportH,
			lastExtInspectorSkillKey: `group:${grpName}`,
			mcpToolCursor: options.mcpToolCursor,
		};
	}

	if (extensionsTab === "skills") {
		const skills = extensions.getSkills();
		const cur = filteredItems[extCursor];
		const full = cur ? skills.find((s) => s.name === cur.id) : undefined;

		const skillKey = full ? `${full.name}:${full.filePath}` : "";
		let extInspectorScroll =
			skillKey !== options.lastExtInspectorSkillKey ? 0 : options.extInspectorScroll;

		if (!full) {
			lines.push("", paint("  No skill selected.", PALETTE.inkMuted));
		} else {
			const st = full.state ?? (full.enabled ? "enabled" : "disabled");
			const stGlyph = st === "enabled" ? "●" : st === "model-disabled" ? getGlyphs().modelOff : "○";
			const stColor =
				st === "enabled"
					? PALETTE.success
					: st === "model-disabled"
						? PALETTE.accent
						: PALETTE.danger;
			const status = paint(`${stGlyph} ${formatSkillStateLabel(st)}`, stColor, PALETTE.bold);
			const groupTag = paint(
				`● ${full.group ?? "local"}`,
				full.groupColor ?? PALETTE.info,
				PALETTE.bold,
			);
			const srcTag = paint(`(${full.stateSource ?? "default"})`, PALETTE.inkMuted);
			lines.push(
				"",
				`  ${paint(full.name, PALETTE.ink, PALETTE.bold)}  ${status} ${srcTag}  ${groupTag}`,
				`  ${paint("─".repeat(Math.max(4, innerW - 4)), PALETTE.border)}`,
				"",
			);
			for (const dl of wrapPlain(full.description, Math.max(12, innerW - 4))) {
				lines.push(`  ${paint(dl, PALETTE.ink)}`);
			}
			const projText = full.projectState
				? paint(formatSkillStateLabel(full.projectState), PALETTE.accent, PALETTE.bold)
				: paint("inherit", PALETTE.inkMuted);
			const globText = full.globalState
				? paint(formatSkillStateLabel(full.globalState), PALETTE.info, PALETTE.bold)
				: paint(
						full.sourceDefaultDisabled ? "default (Model-off)" : "default (Visible)",
						PALETTE.inkMuted,
					);
			lines.push(
				"",
				`  ${paint("Group    ", PALETTE.inkMuted)}${groupTag}`,
				`  ${paint("Editing  ", PALETTE.inkMuted)}${paint(activeScope === "project" ? "Project (.pi/supi/config.json)" : "Global (~/.pi/agent/supi/config.json)", PALETTE.accent, PALETTE.bold)}`,
				`  ${paint("Project  ", PALETTE.inkMuted)}${projText}`,
				`  ${paint("Global   ", PALETTE.inkMuted)}${globText}`,
				`  ${paint("Path     ", PALETTE.inkMuted)}${paint(full.filePath || "(runtime)", PALETTE.inkMuted)}`,
			);

			const bodyText = readSkillMarkdownBody(full.filePath, skillContentCache);
			lines.push(
				"",
				`  ${paint("SKILL.md", PALETTE.info, PALETTE.bold)}`,
				`  ${paint("─".repeat(Math.max(4, innerW - 4)), PALETTE.border)}`,
			);
			if (bodyText) {
				const renderedMd = markdown.render(bodyText, innerW, 2);
				lines.push(...renderedMd);
			} else {
				lines.push(
					paint(
						full.filePath
							? "  (Could not read skill file)"
							: "  (Runtime skill — no SKILL.md on disk)",
						PALETTE.inkMuted,
					),
				);
			}
		}

		const maxScroll = Math.max(0, lines.length - viewportH);
		extInspectorScroll = Math.max(0, Math.min(maxScroll, extInspectorScroll));
		const visibleLines = lines.slice(extInspectorScroll, extInspectorScroll + viewportH);
		const pct =
			maxScroll > 0 ? `${Math.round((extInspectorScroll / maxScroll) * 100)}%` : undefined;
		const scrollMeta = extInspectorFocused
			? pct
				? `Esc back to [3] · ${pct}`
				: "Esc back to [3]"
			: pct
				? `Enter read · ${pct}`
				: "Enter read";

		return {
			lines: renderBoxPane({
				title: `[4] Skill${full ? ` · ${full.name}` : ""}`,
				bottomRight: paint(scrollMeta, extInspectorFocused ? PALETTE.accent : PALETTE.inkMuted),
				width,
				height,
				focused: extInspectorFocused,
				lines: visibleLines,
			}),
			extInspectorScroll,
			lastExtInspectorMaxScroll: maxScroll,
			lastExtInspectorViewportHeight: viewportH,
			lastExtInspectorSkillKey: skillKey,
			mcpToolCursor: options.mcpToolCursor,
		};
	}

	if (extensionsTab === "mcp") {
		const servers = extensions.getMcpServers?.() ?? [];
		const cur = filteredItems[extCursor];
		const full = cur ? servers.find((s) => s.name === cur.id) : undefined;
		const serverKey = full ? `mcp:${full.name}` : "mcp:";
		let mcpToolCursor =
			serverKey !== options.lastExtInspectorSkillKey ? 0 : options.mcpToolCursor;
		let extInspectorScroll =
			serverKey !== options.lastExtInspectorSkillKey ? 0 : options.extInspectorScroll;

		if (!full) {
			lines.push(
				"",
				paint("  No MCP server selected.", PALETTE.inkMuted),
				"",
				paint(
					"  Add servers via `pi mcp add <name> ...` or edit ~/.pi/agent/mcp.json",
					PALETTE.inkMuted,
				),
			);
			return {
				lines: renderBoxPane({
					title: "[4] MCP",
					width,
					height,
					focused: extInspectorFocused,
					lines,
				}),
				extInspectorScroll: 0,
				lastExtInspectorMaxScroll: 0,
				lastExtInspectorViewportHeight: viewportH,
				lastExtInspectorSkillKey: serverKey,
				mcpToolCursor: 0,
			};
		}

		const tools = full.tools;
		mcpToolCursor = Math.max(0, Math.min(mcpToolCursor, Math.max(0, tools.length - 1)));
		const enabledToolCount = tools.filter((t) => t.enabled).length;

		const statusBadge = !full.enabled
			? paint("○ Disabled", PALETTE.danger, PALETTE.bold)
			: full.connected
				? paint("● Connected", PALETTE.success, PALETTE.bold)
				: paint(`${getGlyphs().modelOff} Enabled (reload to connect)`, PALETTE.accent, PALETTE.bold);
		const expBadge = paint(full.exposure, PALETTE.info, PALETTE.bold);

		const headerLines: string[] = [
			"",
			`  ${paint(full.name, PALETTE.ink, PALETTE.bold)}  ${statusBadge}  ${paint("·", PALETTE.border)}  ${expBadge}`,
			`  ${paint("─".repeat(Math.max(4, innerW - 4)), PALETTE.border)}`,
		];
		if (full.description) {
			for (const dl of wrapPlain(full.description, Math.max(12, innerW - 4)).slice(0, 2)) {
				headerLines.push(`  ${paint(dl, PALETTE.ink)}`);
			}
		}
		headerLines.push(
			`  ${paint("Endpoint ", PALETTE.inkMuted)}${paint(`${full.transport} · ${full.endpoint}`, PALETTE.ink)}`,
			`  ${paint("Config   ", PALETTE.inkMuted)}${paint(
				mcpScope === "project"
					? `${full.scope} (editing .pi/mcp.json)`
					: `${full.scope} (editing ~/.pi/agent/mcp.json)`,
				PALETTE.accent,
			)}`,
			"",
			`  ${paint(`Tools (${enabledToolCount}/${tools.length})`, PALETTE.info, PALETTE.bold)}${full.estimatedTokens > 0 ? paint(` · ~${full.estimatedTokens} tokens`, PALETTE.inkMuted) : ""}`,
			`  ${paint("─".repeat(Math.max(4, innerW - 4)), PALETTE.border)}`,
		);

		const selectedTool = tools[mcpToolCursor];
		const descReserve = selectedTool ? 3 : 0;
		const toolListHeight = Math.max(1, viewportH - headerLines.length - descReserve);

		if (tools.length === 0) {
			headerLines.push(
				paint(
					full.enabled
						? "  (No tools loaded yet — run /reload or /mcp to connect this server)"
						: "  (Server is disabled — press Space/Tab in [3] to enable, then /reload)",
					PALETTE.inkMuted,
				),
			);
			return {
				lines: renderBoxPane({
					title: `[4] MCP · ${full.name}`,
					bottomRight: paint(
						extInspectorFocused ? "Esc back to [3]" : "Space toggle · e exposure",
						extInspectorFocused ? PALETTE.accent : PALETTE.inkMuted,
					),
					width,
					height,
					focused: extInspectorFocused,
					lines: headerLines.slice(0, viewportH),
				}),
				extInspectorScroll: 0,
				lastExtInspectorMaxScroll: 0,
				lastExtInspectorViewportHeight: toolListHeight,
				lastExtInspectorSkillKey: serverKey,
				mcpToolCursor: 0,
			};
		}

		if (mcpToolCursor < extInspectorScroll) extInspectorScroll = mcpToolCursor;
		if (mcpToolCursor >= extInspectorScroll + toolListHeight) {
			extInspectorScroll = mcpToolCursor - toolListHeight + 1;
		}
		const maxScroll = Math.max(0, tools.length - toolListHeight);
		extInspectorScroll = Math.max(0, Math.min(maxScroll, extInspectorScroll));

		const bodyLines: string[] = [...headerLines];
		const toolStartRowY = startY + 1 + headerLines.length;

		for (let i = 0; i < toolListHeight; i++) {
			const idx = extInspectorScroll + i;
			const tool = tools[idx];
			if (!tool) break;
			const isCur = extInspectorFocused && idx === mcpToolCursor;
			const effectiveOn = full.enabled && tool.enabled;
			const glyphPlain = tool.enabled ? "●" : "○";
			const expShort = formatMcpExposureShort(tool.exposure);
			const overrideMark = tool.explicitExposure ? "*" : "";
			const tokStr = tool.estimatedTokens > 0 ? ` ~${tool.estimatedTokens}t` : "";
			const roMark = tool.destructive ? " !" : tool.readOnly ? " ro" : "";
			const rightPlain = `${expShort}${overrideMark}${roMark}${tokStr} `;

			if (isCur) {
				const row = fillRow(`  ${glyphPlain} ${tool.name}`, rightPlain, innerW);
				bodyLines.push(paintSelectedRow(row));
			} else {
				const glyphStyled = effectiveOn
					? paint(glyphPlain, PALETTE.success, PALETTE.bold)
					: tool.enabled
						? paint(glyphPlain, PALETTE.inkMuted)
						: paint(glyphPlain, PALETTE.danger);
				const nameStyled = effectiveOn
					? paint(tool.name, PALETTE.ink)
					: paint(tool.name, PALETTE.inkMuted, PALETTE.strike);
				const expColor =
					tool.exposure === "hidden"
						? PALETTE.danger
						: tool.exposure === "direct"
							? PALETTE.success
							: tool.exposure === "deferred"
								? PALETTE.accent
								: PALETTE.info;
				const rightStyled = `${paint(`${expShort}${overrideMark}`, expColor)}${paint(`${roMark}${tokStr} `, PALETTE.inkMuted)}`;
				bodyLines.push(fillRow(`  ${glyphStyled} ${nameStyled}`, rightStyled, innerW));
			}

			hitRegions.push({
				x: startX + 1,
				y: toolStartRowY + i,
				width: innerW,
				height: 1,
				action: { type: "select_mcp_tool", serverName: full.name, toolIndex: idx, toggle: true },
			});
		}

		if (selectedTool && bodyLines.length < viewportH) {
			bodyLines.push(`  ${paint("─".repeat(Math.max(4, innerW - 4)), PALETTE.border)}`);
			for (const dl of wrapPlain(
				`${selectedTool.fullName}: ${selectedTool.description}`,
				Math.max(12, innerW - 4),
			).slice(0, Math.max(1, viewportH - bodyLines.length))) {
				bodyLines.push(`  ${paint(dl, PALETTE.inkMuted)}`);
			}
		}

		const bottomMeta = extInspectorFocused
			? `Esc back to [3] · ${mcpToolCursor + 1}/${tools.length}`
			: `Enter tools (${enabledToolCount}/${tools.length})`;

		return {
			lines: renderBoxPane({
				title: `[4] MCP · ${full.name}`,
				bottomRight: paint(bottomMeta, extInspectorFocused ? PALETTE.accent : PALETTE.inkMuted),
				width,
				height,
				focused: extInspectorFocused,
				lines: bodyLines,
			}),
			extInspectorScroll,
			lastExtInspectorMaxScroll: maxScroll,
			lastExtInspectorViewportHeight: toolListHeight,
			lastExtInspectorSkillKey: serverKey,
			mcpToolCursor,
		};
	}

	const plugins = extensions.getPlugins();
	const cur = filteredItems[extCursor];
	const full = cur ? plugins.find((p) => p.id === cur.id) : undefined;
	const pluginKey = full ? `plugin:${full.id}` : "plugin:";
	let pluginScroll =
		pluginKey !== options.lastExtInspectorSkillKey ? 0 : options.extInspectorScroll;

	if (!full) {
		lines.push("", paint("  No plugin selected.", PALETTE.inkMuted));
	} else {
		const status = full.enabled
			? paint("● Enabled", PALETTE.success, PALETTE.bold)
			: paint("○ Disabled", PALETTE.danger, PALETTE.bold);
		lines.push(
			"",
			`  ${paint(full.name, PALETTE.ink, PALETTE.bold)}  ${status}  ${paint("·", PALETTE.border)}  ${paint(`${full.type} · ${full.version}`, PALETTE.info)}`,
			`  ${paint("─".repeat(Math.max(4, innerW - 4)), PALETTE.border)}`,
			"",
		);
		for (const dl of wrapPlain(full.description, Math.max(12, innerW - 4))) {
			lines.push(`  ${paint(dl, PALETTE.ink)}`);
		}
		const toolsText = full.tools.length > 0 ? full.tools.join(", ") : "(UI / commands only)";
		const wrappedTools = wrapPlain(toolsText, Math.max(12, innerW - 13));
		lines.push(
			"",
			`  ${paint("Source   ", PALETTE.inkMuted)}${paint(full.id, PALETTE.ink)}`,
			`  ${paint("Tools    ", PALETTE.inkMuted)}${paint(wrappedTools[0] ?? "", PALETTE.info)}`,
			...wrappedTools.slice(1).map((tl) => `  ${" ".repeat(9)}${paint(tl, PALETTE.info)}`),
			`  ${paint("Overhead ", PALETTE.inkMuted)}${paint(full.estimatedTokens > 0 ? `~${full.estimatedTokens} tokens` : "0 tool tokens", PALETTE.inkMuted)}`,
			`  ${paint("Reload   ", PALETTE.inkMuted)}${paint(full.tools.length > 0 ? "Tools toggle live immediately" : "Saved to lazypi.json (/reload for UI)", PALETTE.success)}`,
		);
	}
	const pluginMaxScroll = Math.max(0, lines.length - viewportH);
	pluginScroll = Math.max(0, Math.min(pluginMaxScroll, pluginScroll));
	const visiblePluginLines = lines.slice(pluginScroll, pluginScroll + viewportH);
	const pluginPct =
		pluginMaxScroll > 0 ? `${Math.round((pluginScroll / pluginMaxScroll) * 100)}%` : undefined;

	return {
		lines: renderBoxPane({
			title: `[4] Plugin${full ? ` · ${full.name}` : ""}`,
			bottomRight: pluginPct
				? paint(pluginPct, options.extInspectorFocused ? PALETTE.accent : PALETTE.inkMuted)
				: undefined,
			width,
			height,
			focused: options.extInspectorFocused,
			lines: visiblePluginLines,
		}),
		extInspectorScroll: pluginScroll,
		lastExtInspectorMaxScroll: pluginMaxScroll,
		lastExtInspectorViewportHeight: viewportH,
		lastExtInspectorSkillKey: pluginKey,
		mcpToolCursor: options.mcpToolCursor,
	};
}
