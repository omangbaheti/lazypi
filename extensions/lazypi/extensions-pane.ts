import { fuzzyMatch, truncateToWidth } from "@earendil-works/pi-tui";
import { PALETTE, fillRow, padRight, paint, renderBoxPane, wrapPlain } from "./ansi.ts";
import type { ExtensionsManager } from "./extensions-manager.ts";
import { LruCache } from "./fs-utils.ts";
import type { TranscriptMarkdownRenderer } from "./markdown.ts";
import { formatMcpExposureShort } from "./mcp-store.ts";
import { readFileHead } from "./skill-groups.ts";
import { formatSkillStateLabel } from "./supi-skills-store.ts";
import { getGlyphs, normalizeLineEndings, stripUtf8Bom } from "./terminal.ts";
import { stripYamlFrontmatter } from "./text-utils.ts";
import type { ExtensionsTab, HitRegion, McpExposureMode, SkillConfigScope, SkillInvocationState, SkillSortMode, SkillStateSource } from "./types.ts";
import {
	buildSharedSkillDisplayRows,
	computeSharedSkillScroll,
	getSkillStateGlyph,
	renderSharedSelectableRow,
	renderSharedSkillDetailLines,
	renderSharedSkillFilterBar,
	renderSharedSkillGroupHeaderRow,
	renderSharedSkillGroupInspectorLines,
	renderSharedSkillItemRow,
	resolveSharedSkillCursor,
	type SkillListEntry,
} from "./skills-list-view.ts";
import { clampIndex, ensureScrollVisible } from "./ui-kit.ts";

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

export function getFilteredExtensions(extensions: ExtensionsManager, extensionsTab: ExtensionsTab, filterQuery: string, sortMode: SkillSortMode): FilteredExtensionItem[] {
	const q = filterQuery.trim().toLowerCase();
	const matchesBase = (name: string, desc: string) => fuzzyMatch(q, name.toLowerCase()).matches || desc.toLowerCase().includes(q);
	if (extensionsTab === "skills") {
		const items: FilteredExtensionItem[] = extensions.getSkills().map((s) => ({
			id: s.name, name: s.name, scope: s.scope, enabled: s.enabled, description: s.description,
			group: s.group ?? "local", groupColor: s.groupColor ?? PALETTE.info,
			state: s.state ?? (s.enabled ? "enabled" : "disabled"), stateSource: s.stateSource ?? "default",
		}));
		const filtered = q ? items.filter((i) => matchesBase(i.name, i.description) || (i.group ?? "").toLowerCase().includes(q)) : items;
		return sortMode === "group"
			? filtered.sort((a, b) => (a.group ?? "local").localeCompare(b.group ?? "local") || a.name.localeCompare(b.name))
			: filtered.sort((a, b) => a.name.localeCompare(b.name));
	}
	if (extensionsTab === "mcp") {
		const servers = extensions.getMcpServers?.() ?? [];
		const items: FilteredExtensionItem[] = servers.map((srv) => ({
			id: srv.name, name: srv.name, scope: srv.scope, enabled: srv.enabled, description: srv.description || srv.endpoint,
			mcpConnected: srv.connected, mcpExposure: srv.exposure, mcpToolCount: srv.tools.length, mcpEnabledToolCount: srv.tools.filter((t) => t.enabled).length,
		}));
		return q ? items.filter((i, idx) => matchesBase(i.name, i.description) || Boolean(servers[idx]?.tools.some((t) => t.name.toLowerCase().includes(q)))) : items;
	}
	const items: FilteredExtensionItem[] = extensions.getPlugins().map((p) => ({
		id: p.id, name: p.name, scope: p.tools.length > 0 ? `${p.type} · ${p.tools.length}t` : `${p.type} · ${p.scope}`,
		enabled: p.enabled, description: p.description, isSelf: p.isSelf,
	}));
	return q ? items.filter((i) => matchesBase(i.name, i.description)) : items;
}

const mapSkillLruBackings = new WeakMap<Map<string, string>, LruCache<string, string>>();
const SKILL_CACHE_SENTINEL = "\0__lru__";

function resolveSkillLru(cache: Map<string, string> | LruCache<string, string>): LruCache<string, string> {
	if (cache instanceof LruCache) return cache;
	let lru = mapSkillLruBackings.get(cache);
	if (!lru) {
		lru = new LruCache<string, string>(32, 2 * 1024 * 1024, (v) => v.length * 2 + 32);
		mapSkillLruBackings.set(cache, lru);
	}
	if (cache.size === 0 && lru.size > 0) lru.clear();
	return lru;
}

export function readSkillMarkdownBody(filePath: string, cache: Map<string, string> | LruCache<string, string>, maxBytes = 65536): string | undefined {
	if (!filePath) return undefined;
	const lru = resolveSkillLru(cache);
	const cached = lru.get(filePath);
	if (cached !== undefined) return cached;
	if (!(cache instanceof LruCache)) {
		const seeded = cache.get(filePath);
		if (seeded !== undefined) {
			lru.set(filePath, seeded);
			return seeded;
		}
	}
	const raw = readFileHead(filePath, maxBytes);
	if (raw === undefined) return undefined;
	const { body } = stripYamlFrontmatter(raw);
	const content = body.trim() || normalizeLineEndings(stripUtf8Bom(raw)).trim();
	lru.set(filePath, content);
	if (!(cache instanceof LruCache)) cache.set(SKILL_CACHE_SENTINEL, "");
	return content;
}

export type SkillDisplayRow =
	| { kind: "header"; group: string; color: string; count: number; enabledCount: number; collapsed: boolean }
	| { kind: "item"; itemIdx: number; item: FilteredExtensionItem };

function toSkillListEntries(extItems: readonly FilteredExtensionItem[]): SkillListEntry<FilteredExtensionItem>[] {
	return extItems.map((it) => ({
		id: it.id,
		name: it.name,
		group: it.group ?? "local",
		description: it.description,
		state: it.state ?? (it.enabled ? "enabled" : "disabled"),
		color: it.groupColor,
		rightTag: it.stateSource === "project" ? "P" : it.stateSource === "global" ? "G" : undefined,
		rightTagColor: it.stateSource === "project" ? PALETTE.accent : PALETTE.info,
		raw: it,
	}));
}

export function buildSkillDisplayRows(extItems: readonly FilteredExtensionItem[], sortMode: SkillSortMode, collapsedGroups?: ReadonlySet<string>, filterQuery = ""): SkillDisplayRow[] {
	return buildSharedSkillDisplayRows(toSkillListEntries(extItems), sortMode, collapsedGroups, filterQuery).map((row) =>
		row.kind === "header"
			? { kind: "header", group: row.group, color: row.color, count: row.count, enabledCount: row.enabledCount, collapsed: row.collapsed }
			: { kind: "item", itemIdx: row.itemIdx, item: row.entry.raw },
	);
}

export interface RenderExtensionsPaneResult {
	lines: string[];
	extCursor: number;
	extScroll: number;
	selectedSkillGroup?: string;
}

const renderSelectableRow = renderSharedSelectableRow;

function renderExtItemRow(
	item: FilteredExtensionItem,
	itemIdx: number,
	tab: ExtensionsTab,
	sortMode: SkillSortMode,
	isSelRow: boolean,
	isFocused: boolean,
	innerW: number,
	ox: number,
	rowY: number,
	hitRegions: HitRegion[],
): string {
	if (tab === "skills") {
		const entry = toSkillListEntries([item])[0]!;
		const rendered = renderSharedSkillItemRow({
			entry,
			sortMode,
			selected: isSelRow,
			focused: isFocused,
			width: innerW,
			strikeDisabled: true,
		});
		hitRegions.push(
			{ x: ox + 1, y: rowY, width: innerW, height: 1, action: { type: "select_ext_row", index: itemIdx, toggle: false } },
			{ x: ox + 1, y: rowY, width: rendered.indentWidth + 3, height: 1, action: { type: "select_ext_row", index: itemIdx, toggle: true } },
		);
		return rendered.line;
	}
	const g = getGlyphs();
	const st = item.enabled ? "enabled" : "disabled";
	const isModelOff = tab === "mcp" && item.enabled && !item.mcpConnected;
	const glyphPlain = st === "disabled" ? "○" : isModelOff ? g.modelOff : "●";
	const glyphStyled = st === "disabled" ? paint(glyphPlain, PALETTE.inkMuted) : isModelOff ? paint(glyphPlain, PALETTE.accent) : paint(glyphPlain, PALETTE.success);
	const nameStyled =
		st === "disabled" ? paint(item.name, PALETTE.inkMuted, PALETTE.strike)
		: isSelRow ? paint(item.name, PALETTE.ink, PALETTE.bold)
		: paint(item.name, PALETTE.ink);

	let rightPlain = "";
	let rightStyled = "";
	if (tab === "mcp" && innerW >= 22) {
		const toolCount = item.mcpToolCount ?? 0;
		const expTag = item.mcpExposure ? formatMcpExposureShort(item.mcpExposure) : "cm";
		rightPlain = !item.enabled ? "off " : toolCount > 0 ? `${item.mcpEnabledToolCount ?? 0}/${toolCount}t·${expTag} ` : `${expTag} `;
		rightStyled = paint(rightPlain, !item.enabled ? PALETTE.inkMuted : PALETTE.info);
	}

	hitRegions.push(
		{ x: ox + 1, y: rowY, width: innerW, height: 1, action: { type: "select_ext_row", index: itemIdx, toggle: false } },
		{ x: ox + 1, y: rowY, width: 4, height: 1, action: { type: "select_ext_row", index: itemIdx, toggle: true } },
	);
	return renderSelectableRow(isFocused && isSelRow, ` ${glyphPlain} ${item.name}`, rightPlain, ` ${glyphStyled} ${nameStyled}`, rightStyled, innerW);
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
		width, height, startY, counts, collapsible, extensionsCollapsed, extensionsTab, isFocused,
		extItems, extFilterMode, extFilterQuery, cursorVisible = true, scopeMode, sortMode,
		mcpScopeMode = "global", hitRegions,
	} = options;
	const g = getGlyphs();
	const compactTabs = width < 33;
	const tabSpecs: Array<{ tab: ExtensionsTab; label: string }> = [
		{ tab: "skills", label: compactTabs ? "Skl" : "Skills" },
		{ tab: "plugins", label: compactTabs ? "Plg" : "Plugins" },
		{ tab: "mcp", label: "MCP" },
	];

	if (collapsible && extensionsCollapsed) {
		hitRegions.push({ x: ox, y: startY, width, height: 1, action: { type: "toggle_ext_collapse" } });
		const rightLbl = `${counts.enabledSkills}/${counts.totalSkills}`;
		const fullT = `${g.caretRight} [3] Skills · Plugins · MCP`;
		const midT = `${g.caretRight} [3] Skills · Plg · MCP`;
		const title = width >= fullT.length + rightLbl.length + 7 ? fullT : width >= midT.length + rightLbl.length + 7 ? midT : `${g.caretRight} [3] Skills`;
		return { lines: renderBoxPane({ title, rightLabel: rightLbl, width, height: 1, focused: false, collapsed: true, lines: [] }), extCursor: options.extCursor, extScroll: options.extScroll };
	}

	hitRegions.push({ x: ox, y: startY, width, height, action: { type: "focus_pane", pane: "extensions" } });
	const sepRaw = compactTabs ? "·" : " · ";
	const titleRich =
		`${paint("[3]", isFocused ? PALETTE.focus : PALETTE.inkMuted, isFocused ? PALETTE.bold : "")} ` +
		tabSpecs.map(({ tab, label }) => (extensionsTab === tab ? paint(label, isFocused ? PALETTE.focus : PALETTE.ink, isFocused ? PALETTE.bold : "") : paint(label, PALETTE.inkMuted))).join(paint(sepRaw, PALETTE.border));
	let tx = ox + 7;
	for (const { tab, label } of tabSpecs) {
		hitRegions.push({ x: tx, y: startY, width: label.length, height: 1, action: { type: "select_ext_tab", tab } });
		tx += label.length + sepRaw.length;
	}

	const extInnerW = width - 2;
	const extBody: string[] = [];
	const extCursor = clampIndex(options.extCursor, extItems.length);
	let extScroll = options.extScroll;
	let selectedSkillGroupOut = options.selectedSkillGroup;
	let rowOffsetY = 1;

	if (extensionsTab === "skills" && height >= 5) {
		const scopeRaw = scopeMode === "project" ? "Project" : "Global";
		const sortRaw = sortMode === "group" ? "Group" : "A-Z";
		const activeSkills = counts.enabledSkills + (counts.modelDisabledSkills ?? 0);
		const anyActive = activeSkills > 0;
		const statusGlyph = !anyActive ? paint("○", PALETTE.inkMuted) : counts.enabledSkills > 0 ? paint("●", PALETTE.success) : paint(g.modelOff, PALETTE.accent);
		const mkBadge = () => (anyActive ? paint("Off ", PALETTE.inkMuted) : paint("On ", PALETTE.success));
		const barY = startY + rowOffsetY++;
		const scopeCap = `${paint("[t]", PALETTE.inkMuted)} ${paint(scopeRaw, PALETTE.ink)}`;
		const sortLabel = extInnerW >= 26
			? `${paint("[S]", PALETTE.inkMuted)}${paint("ort:", PALETTE.inkMuted)} ${paint(sortRaw, PALETTE.ink)} `
			: `${paint("[S]", PALETTE.inkMuted)} ${paint(sortRaw, PALETTE.ink)} `;
		if (counts.totalSkills > 0 && height <= 6) {
			const cScope = extInnerW < 30 ? (scopeMode === "project" ? "Proj" : "Glob") : scopeRaw;
			const cSort = extInnerW < 30 ? (sortMode === "group" ? "Grp" : "A-Z") : sortRaw;
			const cScopePlain = `[t] ${cScope}`;
			const cSortPlain = `[S] ${cSort}`;
			extBody.push(fillRow(` ${paint("[t]", PALETTE.inkMuted)} ${paint(cScope, PALETTE.ink)}${paint("·", PALETTE.border)}${paint("[S]", PALETTE.inkMuted)} ${paint(cSort, PALETTE.ink)}`, mkBadge(), extInnerW));
			const [scopeW, sortW] = [cScopePlain.length + 1, cSortPlain.length + 1];
			hitRegions.push(
				{ x: ox + 1, y: barY, width: scopeW, height: 1, action: { type: "toggle_skill_scope" } },
				{ x: ox + 1 + scopeW, y: barY, width: sortW, height: 1, action: { type: "toggle_skill_sort" } },
				{ x: ox + 1 + scopeW + sortW, y: barY, width: Math.max(5, extInnerW - scopeW - sortW), height: 1, action: { type: "toggle_all_skills" } },
			);
		} else {
			extBody.push(fillRow(` ${scopeCap}`, sortLabel, extInnerW));
			const halfW = Math.max(10, Math.floor(extInnerW / 2));
			hitRegions.push(
				{ x: ox + 1, y: barY, width: halfW, height: 1, action: { type: "toggle_skill_scope" } },
				{ x: ox + 1 + halfW, y: barY, width: Math.max(8, extInnerW - halfW), height: 1, action: { type: "toggle_skill_sort" } },
			);
			if (counts.totalSkills > 0 && height >= 7) {
				const allRest = extInnerW < 28 ? "ll" : "ll skills";
				const allColor = anyActive ? PALETTE.ink : PALETTE.inkMuted;
				extBody.push(fillRow(` ${statusGlyph} ${paint("[A]", PALETTE.inkMuted)}${paint(allRest, allColor)} ${paint(`(${activeSkills}/${counts.totalSkills})`, PALETTE.inkMuted)}`, mkBadge(), extInnerW));
				hitRegions.push({ x: ox + 1, y: startY + rowOffsetY++, width: extInnerW, height: 1, action: { type: "toggle_all_skills" } });
			}
		}
	} else if (extensionsTab === "mcp" && height >= 5) {
		extBody.push(fillRow(` ${paint(mcpScopeMode === "project" ? "Project" : "Global", PALETTE.accent, PALETTE.bold)}`, `${paint(`${extItems.filter((it) => it.enabled).length}/${extItems.length} on`, PALETTE.info)} `, extInnerW));
		hitRegions.push({ x: ox + 1, y: startY + rowOffsetY++, width: Math.max(10, Math.floor(extInnerW / 2)), height: 1, action: { type: "toggle_mcp_scope" } });
	}

	if (extFilterMode || extFilterQuery) {
		extBody.push(renderSharedSkillFilterBar({ query: extFilterQuery, focused: extFilterMode, cursorVisible, rightStyled: paint(`${extItems.length} `, PALETTE.inkMuted), width: extInnerW }));
		rowOffsetY++;
	}

	const listSpace = Math.max(1, height - 2 - (rowOffsetY - 1));
	if (extItems.length === 0) {
		if (extensionsTab === "skills" && !extFilterQuery) {
			extBody.push(paint(" No skills · press + to add", PALETTE.inkMuted));
			hitRegions.push({ x: ox + 1, y: startY + rowOffsetY, width: extInnerW, height: 1, action: { type: "open_skills_modal" } });
		} else {
			extBody.push(paint(extensionsTab === "mcp" && !extFilterQuery ? " No MCP servers in mcp.json" : " No matches", PALETTE.inkMuted));
		}
	} else if (extensionsTab === "skills") {
		const entries = toSkillListEntries(extItems);
		const displayRows = buildSharedSkillDisplayRows(entries, sortMode, options.collapsedSkillGroups, extFilterQuery);
		const { selectedGroup: resolvedGroup, cursorDisplayIdx: cursorIdx } = resolveSharedSkillCursor(entries, displayRows, sortMode, extCursor, options.selectedSkillGroup);
		selectedSkillGroupOut = resolvedGroup;
		extScroll = computeSharedSkillScroll(displayRows, cursorIdx, resolvedGroup, extScroll, listSpace);

		for (let i = 0; i < listSpace; i++) {
			const row = displayRows[extScroll + i];
			if (!row) break;
			const rowY = startY + rowOffsetY + i;
			if (row.kind === "header") {
				const isSelHdr = resolvedGroup === row.group;
				extBody.push(
					renderSharedSkillGroupHeaderRow({
						group: row.group,
						count: row.count,
						enabledCount: row.enabledCount,
						collapsed: row.collapsed,
						selected: isSelHdr,
						focused: isFocused,
						width: extInnerW,
					}),
				);
				hitRegions.push({ x: ox + 1, y: rowY, width: extInnerW, height: 1, action: { type: "toggle_skill_group", group: row.group } });
			} else {
				extBody.push(renderExtItemRow(row.entry.raw, row.itemIdx, "skills", sortMode, resolvedGroup === undefined && row.itemIdx === extCursor, isFocused, extInnerW, ox, rowY, hitRegions));
			}
		}
	} else {
		extScroll = ensureScrollVisible(extCursor, extScroll, listSpace, extItems.length);
		for (let i = 0; i < listSpace; i++) {
			const realIdx = extScroll + i;
			const item = extItems[realIdx];
			if (!item) break;
			extBody.push(renderExtItemRow(item, realIdx, extensionsTab, sortMode, realIdx === extCursor, isFocused, extInnerW, ox, startY + rowOffsetY + i, hitRegions));
		}
	}

	return {
		lines: renderBoxPane({
			title: "[3] Skills · Plugins · MCP", titleRich,
			bottomRight: extItems.length > 0 ? paint(`${extCursor + 1}/${extItems.length}`, PALETTE.inkMuted) : undefined,
			width, height, focused: isFocused, lines: extBody,
		}),
		extCursor, extScroll,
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

function finishScrollableInspector(opts: {
	title: string;
	rightLabel?: string;
	bottomRight?: (scroll: number, maxScroll: number) => string | undefined;
	lines: string[];
	scroll: number;
	width: number;
	height: number;
	viewportH: number;
	focused: boolean;
	skillKey: string;
	mcpToolCursor: number;
	padInner?: boolean;
}): RenderExtensionInspectorResult {
	const maxScroll = Math.max(0, opts.lines.length - opts.viewportH);
	const clampedScroll = Math.max(0, Math.min(maxScroll, opts.scroll));
	const sliced = opts.lines.slice(clampedScroll, clampedScroll + opts.viewportH);
	return {
		lines: renderBoxPane({
			title: opts.title, rightLabel: opts.rightLabel, bottomRight: opts.bottomRight?.(clampedScroll, maxScroll),
			width: opts.width, height: opts.height, focused: opts.focused,
			lines: opts.padInner ? sliced.map((l) => padRight(l, opts.width - 2)) : sliced,
		}),
		extInspectorScroll: clampedScroll, lastExtInspectorMaxScroll: maxScroll,
		lastExtInspectorViewportHeight: opts.viewportH, lastExtInspectorSkillKey: opts.skillKey, mcpToolCursor: opts.mcpToolCursor,
	};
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
	skillContentCache: Map<string, string> | LruCache<string, string>;
	hitRegions: HitRegion[];
}): RenderExtensionInspectorResult {
	const {
		startX, startY, width, height, extensions, extensionsTab, filteredItems, extCursor,
		extInspectorFocused, activeScope, mcpScope, sortMode, markdown, skillContentCache, hitRegions,
	} = options;
	const innerW = width - 2;
	const viewportH = Math.max(1, height - 2);
	const rule = `  ${paint("─".repeat(Math.max(4, innerW - 4)), PALETTE.border)}`;
	const kv = (label: string, val: string) => `  ${paint(label.padEnd(9), PALETTE.inkMuted)}${val}`;
	const g = getGlyphs();
	const cur = filteredItems[extCursor];

	if (extensionsTab === "skills" && sortMode === "group" && options.selectedSkillGroup) {
		const grpName = options.selectedSkillGroup;
		const grpItems = filteredItems.filter((it) => (it.group ?? "local") === grpName);
		const isCollapsed = Boolean(options.collapsedSkillGroups?.has(grpName));
		const lines = renderSharedSkillGroupInspectorLines({
			group: grpName,
			entries: toSkillListEntries(grpItems),
			innerW,
			labels: { enabled: "enabled", visible: "model-off", disabled: "disabled" },
			strikeDisabled: true,
		});
		return finishScrollableInspector({
			title: `Skill Group · ${grpName}`, rightLabel: isCollapsed ? "collapsed" : "expanded", lines,
			scroll: options.extInspectorScroll, width, height, viewportH, focused: extInspectorFocused,
			skillKey: `group:${grpName}`, mcpToolCursor: options.mcpToolCursor, padInner: true,
		});
	}

	if (extensionsTab === "skills") {
		const full = cur ? extensions.getSkills().find((s) => s.name === cur.id) : undefined;
		const skillKey = full ? `${full.name}:${full.filePath}` : "";
		const lines: string[] = !full ? ["", paint("  No skill selected.", PALETTE.inkMuted)] : (() => {
			const st = full.state ?? (full.enabled ? "enabled" : "disabled");
			const { glyph, color } = getSkillStateGlyph(st);
			const bodyText = readSkillMarkdownBody(full.filePath, skillContentCache);
			return renderSharedSkillDetailLines({
				name: full.name,
				group: full.group ?? "local",
				description: full.description,
				extraHeaderBadge: `${paint(`${glyph} ${formatSkillStateLabel(st)}`, color, PALETTE.bold)} ${paint(`(${full.stateSource ?? "default"})`, PALETTE.inkMuted)}`,
				metaLines: [
					kv("Editing", paint(activeScope === "project" ? "Project (.pi/supi/config.json)" : "Global (~/.pi/agent/supi/config.json)", PALETTE.ink)),
					kv("Project", full.projectState ? paint(formatSkillStateLabel(full.projectState), PALETTE.ink) : paint("inherit", PALETTE.inkMuted)),
					kv("Global", full.globalState ? paint(formatSkillStateLabel(full.globalState), PALETTE.ink) : paint(full.sourceDefaultDisabled ? "default (Model-off)" : "default (Visible)", PALETTE.inkMuted)),
					kv("Path", paint(full.filePath || "(runtime)", PALETTE.inkMuted)),
					`  ${paint("SKILL.md", PALETTE.inkMuted, PALETTE.bold)}`,
				],
				markdownBody: bodyText,
				emptyBodyNote: full.filePath ? "(Could not read skill file)" : "(Runtime skill — no SKILL.md on disk)",
				innerW,
				markdown,
			});
		})();
		return finishScrollableInspector({
			title: `[4] Skill${full ? ` · ${full.name}` : ""}`,
			bottomRight: (s, max) => (max > 0 ? paint(`${Math.round((s / max) * 100)}%`, extInspectorFocused ? PALETTE.accent : PALETTE.inkMuted) : undefined),
			lines, scroll: skillKey !== options.lastExtInspectorSkillKey ? 0 : options.extInspectorScroll,
			width, height, viewportH, focused: extInspectorFocused, skillKey, mcpToolCursor: options.mcpToolCursor,
		});
	}

	if (extensionsTab === "mcp") {
		const full = cur ? (extensions.getMcpServers?.() ?? []).find((s) => s.name === cur.id) : undefined;
		const serverKey = full ? `mcp:${full.name}` : "mcp:";
		const resetKey = serverKey !== options.lastExtInspectorSkillKey;
		if (!full) {
			return finishScrollableInspector({
				title: "[4] MCP",
				lines: ["", paint("  No MCP server selected.", PALETTE.inkMuted), "", paint("  Add servers via `pi mcp add <name> ...` or edit ~/.pi/agent/mcp.json", PALETTE.inkMuted)],
				scroll: 0, width, height, viewportH, focused: extInspectorFocused, skillKey: serverKey, mcpToolCursor: 0,
			});
		}

		const tools = full.tools;
		const mcpToolCursor = clampIndex(resetKey ? 0 : options.mcpToolCursor, tools.length);
		const enabledToolCount = tools.filter((t) => t.enabled).length;
		const statusBadge = !full.enabled ? paint("○ Disabled", PALETTE.danger, PALETTE.bold) : full.connected ? paint("● Connected", PALETTE.success, PALETTE.bold) : paint(`${g.modelOff} Enabled (reload to connect)`, PALETTE.accent, PALETTE.bold);
		const headerLines: string[] = [
			"",
			`  ${paint(full.name, PALETTE.ink, PALETTE.bold)}  ${statusBadge}  ${paint("·", PALETTE.border)}  ${paint(full.exposure, PALETTE.info, PALETTE.bold)}`,
			rule,
			...(full.description ? wrapPlain(full.description, Math.max(12, innerW - 4)).slice(0, 2).map((dl) => `  ${paint(dl, PALETTE.ink)}`) : []),
			kv("Endpoint", paint(`${full.transport} · ${full.endpoint}`, PALETTE.ink)),
			kv("Config", paint(mcpScope === "project" ? `${full.scope} (editing .pi/mcp.json)` : `${full.scope} (editing ~/.pi/agent/mcp.json)`, PALETTE.accent)),
			"",
			`  ${paint(`Tools (${enabledToolCount}/${tools.length})`, PALETTE.info, PALETTE.bold)}${full.estimatedTokens > 0 ? paint(` · ~${full.estimatedTokens} tokens`, PALETTE.inkMuted) : ""}`,
			rule,
		];
		const selectedTool = tools[mcpToolCursor];
		const toolListHeight = Math.max(1, viewportH - headerLines.length - (selectedTool ? 3 : 0));
		const bodyLines: string[] = [...headerLines];
		let extInspectorScroll = 0;

		if (tools.length === 0) {
			bodyLines.push(paint(full.enabled ? "  (No tools loaded yet — run /reload or /mcp to connect this server)" : "  (Server is disabled — press Space/Tab in [3] to enable, then /reload)", PALETTE.inkMuted));
		} else {
			extInspectorScroll = ensureScrollVisible(mcpToolCursor, resetKey ? 0 : options.extInspectorScroll, toolListHeight, tools.length);
			const toolStartRowY = startY + 1 + headerLines.length;
			for (let i = 0; i < toolListHeight; i++) {
				const idx = extInspectorScroll + i;
				const tool = tools[idx];
				if (!tool) break;
				const effectiveOn = full.enabled && tool.enabled;
				const glyphPlain = tool.enabled ? "●" : "○";
				const expShort = formatMcpExposureShort(tool.exposure);
				const overrideMark = tool.explicitExposure ? "*" : "";
				const tokStr = tool.estimatedTokens > 0 ? ` ~${tool.estimatedTokens}t` : "";
				const roMark = tool.destructive ? " !" : tool.readOnly ? " ro" : "";
				const expColor = tool.exposure === "hidden" ? PALETTE.danger : tool.exposure === "direct" ? PALETTE.success : tool.exposure === "deferred" ? PALETTE.accent : PALETTE.info;
				bodyLines.push(
					renderSelectableRow(
						extInspectorFocused && idx === mcpToolCursor, `  ${glyphPlain} ${tool.name}`, `${expShort}${overrideMark}${roMark}${tokStr} `,
						`  ${effectiveOn ? paint(glyphPlain, PALETTE.success, PALETTE.bold) : paint(glyphPlain, tool.enabled ? PALETTE.inkMuted : PALETTE.danger)} ${effectiveOn ? paint(tool.name, PALETTE.ink) : paint(tool.name, PALETTE.inkMuted, PALETTE.strike)}`,
						`${paint(`${expShort}${overrideMark}`, expColor)}${paint(`${roMark}${tokStr} `, PALETTE.inkMuted)}`, innerW,
					),
				);
				hitRegions.push({ x: startX + 1, y: toolStartRowY + i, width: innerW, height: 1, action: { type: "select_mcp_tool", serverName: full.name, toolIndex: idx, toggle: true } });
			}
			if (selectedTool && bodyLines.length < viewportH) {
				bodyLines.push(rule, ...wrapPlain(`${selectedTool.fullName}: ${selectedTool.description}`, Math.max(12, innerW - 4)).slice(0, Math.max(1, viewportH - bodyLines.length - 1)).map((dl) => `  ${paint(dl, PALETTE.inkMuted)}`));
			}
		}

		const bottomMeta = tools.length === 0
			? undefined
			: extInspectorFocused ? `${mcpToolCursor + 1}/${tools.length}` : `${enabledToolCount}/${tools.length} on`;
		return {
			lines: renderBoxPane({ title: `[4] MCP · ${full.name}`, bottomRight: bottomMeta ? paint(bottomMeta, extInspectorFocused ? PALETTE.accent : PALETTE.inkMuted) : undefined, width, height, focused: extInspectorFocused, lines: bodyLines.slice(0, viewportH) }),
			extInspectorScroll, lastExtInspectorMaxScroll: Math.max(0, tools.length - toolListHeight),
			lastExtInspectorViewportHeight: toolListHeight, lastExtInspectorSkillKey: serverKey, mcpToolCursor,
		};
	}

	const full = cur ? extensions.getPlugins().find((p) => p.id === cur.id) : undefined;
	const pluginKey = full ? `plugin:${full.id}` : "plugin:";
	const lines: string[] = !full ? ["", paint("  No plugin selected.", PALETTE.inkMuted)] : (() => {
		const status = full.enabled ? paint("● Enabled", PALETTE.success, PALETTE.bold) : paint("○ Disabled", PALETTE.danger, PALETTE.bold);
		const wrappedTools = wrapPlain(full.tools.length > 0 ? full.tools.join(", ") : "(UI / commands only)", Math.max(12, innerW - 13));
		return [
			"", `  ${paint(full.name, PALETTE.ink, PALETTE.bold)}  ${status}  ${paint("·", PALETTE.border)}  ${paint(`${full.type} · ${full.version}`, PALETTE.info)}`, rule, "",
			...wrapPlain(full.description, Math.max(12, innerW - 4)).map((dl) => `  ${paint(dl, PALETTE.ink)}`), "",
			kv("Source", paint(full.id, PALETTE.ink)),
			kv("Tools", paint(wrappedTools[0] ?? "", PALETTE.info)),
			...wrappedTools.slice(1).map((tl) => `  ${" ".repeat(9)}${paint(tl, PALETTE.info)}`),
			kv("Overhead", paint(full.estimatedTokens > 0 ? `~${full.estimatedTokens} tokens` : "0 tool tokens", PALETTE.inkMuted)),
			kv("Reload", paint(full.tools.length > 0 ? "Tools toggle live immediately" : "Saved to lazypi.json (/reload for UI)", PALETTE.success)),
		];
	})();
	return finishScrollableInspector({
		title: `[4] Plugin${full ? ` · ${full.name}` : ""}`,
		bottomRight: (s, max) => (max > 0 ? paint(`${Math.round((s / max) * 100)}%`, extInspectorFocused ? PALETTE.accent : PALETTE.inkMuted) : undefined),
		lines, scroll: pluginKey !== options.lastExtInspectorSkillKey ? 0 : options.extInspectorScroll,
		width, height, viewportH, focused: extInspectorFocused, skillKey: pluginKey, mcpToolCursor: options.mcpToolCursor,
	});
}
