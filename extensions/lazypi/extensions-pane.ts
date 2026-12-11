import { fuzzyMatch, truncateToWidth } from "@earendil-works/pi-tui";
import { PALETTE, fillRow, padRight, paint, renderBoxPane, wrapPlain } from "./ansi.ts";
import type { ExtensionsManager } from "./extensions-manager.ts";
import type { TranscriptMarkdownRenderer } from "./markdown.ts";
import { readFileHead } from "./skill-groups.ts";
import { formatSkillStateLabel } from "./supi-skills-store.ts";
import type {
	ExtensionsTab,
	HitRegion,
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
): string | undefined {
	if (!filePath) return undefined;
	const cached = cache.get(filePath);
	if (cached !== undefined) {
		// True LRU refresh
		cache.delete(filePath);
		cache.set(filePath, cached);
		return cached;
	}
	const raw = readFileHead(filePath, 65536);
	if (raw === undefined) return undefined;
	// Strip leading YAML frontmatter (`--- ... ---`) so the reader jumps straight to the skill content
	const body = raw.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n?/, "").trim();
	const content = body || raw.trim();
	if (cache.size >= 64) {
		const firstKey = cache.keys().next().value;
		if (firstKey !== undefined) cache.delete(firstKey);
	}
	cache.set(filePath, content);
	return content;
}

export interface RenderExtensionsPaneResult {
	lines: string[];
	extCursor: number;
	extScroll: number;
}

export function renderExtensionsPane(options: {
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
	scopeMode: SkillConfigScope;
	sortMode: SkillSortMode;
	hitRegions: HitRegion[];
}): RenderExtensionsPaneResult {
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
		scopeMode,
		sortMode,
		hitRegions,
	} = options;
	const sLabel = "Skills";
	const pLabel = "Plugins";

	if (collapsible && extensionsCollapsed) {
		hitRegions.push({
			x: 0,
			y: startY,
			width,
			height: 1,
			action: { type: "toggle_ext_collapse" },
		});
		return {
			lines: renderBoxPane({
				title: `▸ [3] Skills - Plugins`,
				rightLabel: `${counts.enabledSkills}/${counts.totalSkills} · b`,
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
		x: 0,
		y: startY,
		width,
		height,
		action: { type: "focus_pane", pane: "extensions" },
	});

	const mkExtTab = (label: string, active: boolean) =>
		active
			? paint(label, isFocused ? PALETTE.accent : PALETTE.ink, PALETTE.bold, PALETTE.underline)
			: paint(label, PALETTE.inkMuted);
	const prefix = "[3]";
	const sepRaw = " - ";
	const sep = paint(sepRaw, PALETTE.border);
	const titleRich = `${paint(prefix, isFocused ? PALETTE.accent : PALETTE.ink, PALETTE.bold)} ${mkExtTab(sLabel, extensionsTab === "skills")}${sep}${mkExtTab(pLabel, extensionsTab === "plugins")}`;

	let tx = 3 + prefix.length + 1;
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
	if (collapsible) {
		hitRegions.push({
			x: Math.max(0, width - 8),
			y: startY,
			width: 8,
			height: 1,
			action: { type: "toggle_ext_collapse" },
		});
	}

	const extInnerW = width - 2;
	const extBody: string[] = [];
	const extCursor = Math.max(0, Math.min(options.extCursor, Math.max(0, extItems.length - 1)));
	let extScroll = options.extScroll;

	let rowOffsetY = 1;

	// Skills scope (Project/Global) + sort (Group/A-Z) compact clickable toolbar
	if (extensionsTab === "skills" && height >= 5) {
		const scopeRaw = scopeMode === "project" ? "Project" : "Global";
		const sortRaw = sortMode === "group" ? "Group" : "A-Z";
		const leftBar = ` ${paint(scopeRaw, PALETTE.accent, PALETTE.bold)}${paint(" (t)", PALETTE.inkMuted)}`;
		const rightBar = `${paint(sortRaw, PALETTE.info, PALETTE.bold)}${paint(" (s) ", PALETTE.inkMuted)}`;
		extBody.push(fillRow(leftBar, rightBar, extInnerW));
		const barY = startY + rowOffsetY;
		hitRegions.push({
			x: 1,
			y: barY,
			width: Math.max(10, Math.floor(extInnerW / 2)),
			height: 1,
			action: { type: "toggle_skill_scope" },
		});
		hitRegions.push({
			x: 1 + Math.max(10, Math.floor(extInnerW / 2)),
			y: barY,
			width: Math.max(8, extInnerW - Math.max(10, Math.floor(extInnerW / 2))),
			height: 1,
			action: { type: "toggle_skill_sort" },
		});
		rowOffsetY++;
	}

	if (extFilterMode || extFilterQuery) {
		const filterText = extFilterQuery || "filter…";
		extBody.push(
			fillRow(
				` ${paint("/", PALETTE.accent, PALETTE.bold)} ${paint(filterText, extFilterQuery ? PALETTE.ink : PALETTE.inkMuted)}`,
				paint(`${extItems.length} `, PALETTE.inkMuted),
				extInnerW,
			),
		);
		rowOffsetY++;
	}

	const listSpace = Math.max(1, height - 2 - (rowOffsetY - 1));

	if (extItems.length === 0) {
		extBody.push(paint(" No matches", PALETTE.inkMuted));
	} else if (extensionsTab === "skills") {
		type SkillDisplayRow =
			| { kind: "header"; group: string; color: string; count: number }
			| { kind: "item"; itemIdx: number; item: FilteredExtensionItem };

		const displayRows: SkillDisplayRow[] = [];
		if (sortMode === "group") {
			const groupCounts = new Map<string, number>();
			for (const it of extItems) {
				const g = it.group ?? "local";
				groupCounts.set(g, (groupCounts.get(g) ?? 0) + 1);
			}
			let lastGroup: string | undefined;
			for (let idx = 0; idx < extItems.length; idx++) {
				const it = extItems[idx]!;
				const g = it.group ?? "local";
				if (g !== lastGroup) {
					displayRows.push({
						kind: "header",
						group: g,
						color: it.groupColor ?? PALETTE.info,
						count: groupCounts.get(g) ?? 1,
					});
					lastGroup = g;
				}
				displayRows.push({ kind: "item", itemIdx: idx, item: it });
			}
		} else {
			for (let idx = 0; idx < extItems.length; idx++) {
				displayRows.push({ kind: "item", itemIdx: idx, item: extItems[idx]! });
			}
		}

		// Keep selected skill row (and its group header if right above it) in view
		let cursorDisplayIdx = displayRows.findIndex(
			(r) => r.kind === "item" && r.itemIdx === extCursor,
		);
		if (cursorDisplayIdx < 0) cursorDisplayIdx = 0;
		if (cursorDisplayIdx < extScroll) {
			extScroll =
				cursorDisplayIdx > 0 && displayRows[cursorDisplayIdx - 1]?.kind === "header"
					? cursorDisplayIdx - 1
					: cursorDisplayIdx;
		}
		if (cursorDisplayIdx >= extScroll + listSpace) {
			extScroll = cursorDisplayIdx - listSpace + 1;
		}
		extScroll = Math.max(0, Math.min(extScroll, Math.max(0, displayRows.length - listSpace)));

		for (let i = 0; i < listSpace; i++) {
			const row = displayRows[extScroll + i];
			if (!row) break;
			if (row.kind === "header") {
				const hdr = ` ${paint("●", row.color, PALETTE.bold)} ${paint(row.group, row.color, PALETTE.bold)} ${paint(`(${row.count})`, PALETTE.inkMuted)}`;
				extBody.push(padRight(truncateToWidth(hdr, extInnerW, "…"), extInnerW));
				continue;
			}

			const { item, itemIdx } = row;
			const isSelRow = itemIdx === extCursor;
			const isCur = isFocused && isSelRow;
			const state = item.state ?? (item.enabled ? "enabled" : "disabled");
			const glyphPlain = state === "enabled" ? "●" : state === "model-disabled" ? "◐" : "○";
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
				const leftPlain = ` ${glyphPlain} ${item.name}`;
				const fitted = rightPlain
					? fillRow(leftPlain, rightPlain, extInnerW)
					: padRight(truncateToWidth(leftPlain, extInnerW, "…"), extInnerW);
				extBody.push(`${PALETTE.inverse}${PALETTE.bold}${fitted}${PALETTE.reset}`);
			} else {
				const glyphStyled =
					state === "enabled"
						? paint(glyphPlain, PALETTE.success, PALETTE.bold)
						: state === "model-disabled"
							? paint(glyphPlain, PALETTE.accent)
							: paint(glyphPlain, PALETTE.danger);
				const nameStyled =
					state === "disabled"
						? paint(item.name, PALETTE.inkMuted, PALETTE.strike)
						: state === "model-disabled"
							? paint(item.name, PALETTE.inkMuted)
							: isSelRow && extInspectorFocused
								? paint(item.name, PALETTE.accent, PALETTE.bold)
								: paint(item.name, PALETTE.ink);
				const lead = isSelRow && extInspectorFocused ? paint("▌", PALETTE.accent) : " ";
				const groupDot = sortMode === "alpha" ? `${paint("▪", grpColor)} ` : "  ";
				const leftStyled = `${lead}${glyphStyled} ${groupDot}${nameStyled}`;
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

			const rowY = startY + rowOffsetY + i;
			hitRegions.push({
				x: 1,
				y: rowY,
				width: extInnerW,
				height: 1,
				action: { type: "select_ext_row", index: itemIdx, toggle: false },
			});
			hitRegions.push({
				x: 1,
				y: rowY,
				width: 4,
				height: 1,
				action: { type: "select_ext_row", index: itemIdx, toggle: true },
			});
		}
	} else {
		if (extCursor < extScroll) extScroll = extCursor;
		if (extCursor >= extScroll + listSpace) {
			extScroll = extCursor - listSpace + 1;
		}
		for (let i = 0; i < listSpace; i++) {
			const realIdx = extScroll + i;
			const item = extItems[realIdx];
			if (!item) break;
			const isCur = isFocused && realIdx === extCursor;
			const boxStr = item.enabled ? "[x]" : "[ ]";

			if (isCur) {
				const rawLine = ` ${boxStr} ${item.name}`;
				const fitted = padRight(truncateToWidth(rawLine, extInnerW, "…"), extInnerW);
				extBody.push(`${PALETTE.inverse}${PALETTE.bold}${fitted}${PALETTE.reset}`);
			} else {
				const check = item.enabled
					? paint(boxStr, PALETTE.success)
					: paint(boxStr, PALETTE.inkMuted);
				const nameStyled = item.enabled
					? paint(item.name, PALETTE.ink)
					: paint(item.name, PALETTE.inkMuted, PALETTE.strike);
				extBody.push(padRight(truncateToWidth(` ${check} ${nameStyled}`, extInnerW, "…"), extInnerW));
			}

			const rowY = startY + rowOffsetY + i;
			hitRegions.push({
				x: 1,
				y: rowY,
				width: extInnerW,
				height: 1,
				action: { type: "select_ext_row", index: realIdx, toggle: false },
			});
			hitRegions.push({
				x: 1,
				y: rowY,
				width: 5,
				height: 1,
				action: { type: "select_ext_row", index: realIdx, toggle: true },
			});
		}
	}

	const counter = extItems.length > 0 ? `${extCursor + 1} of ${extItems.length}` : undefined;
	return {
		lines: renderBoxPane({
			title: "[3] Skills - Plugins",
			titleRich,
			rightLabel: collapsible ? "b" : undefined,
			bottomRight: counter ? paint(counter, isFocused ? PALETTE.accent : PALETTE.inkMuted) : undefined,
			width,
			height,
			focused: isFocused,
			lines: extBody,
		}),
		extCursor,
		extScroll,
	};
}

export interface RenderExtensionInspectorResult {
	lines: string[];
	extInspectorScroll: number;
	lastExtInspectorMaxScroll: number;
	lastExtInspectorViewportHeight: number;
	lastExtInspectorSkillKey: string;
}

export function renderExtensionInspector(options: {
	width: number;
	height: number;
	extensions: ExtensionsManager;
	extensionsTab: ExtensionsTab;
	filteredItems: readonly FilteredExtensionItem[];
	extCursor: number;
	extInspectorFocused: boolean;
	extInspectorScroll: number;
	lastExtInspectorSkillKey: string;
	activeScope: SkillConfigScope;
	sortMode: SkillSortMode;
	markdown: TranscriptMarkdownRenderer;
	skillContentCache: Map<string, string>;
}): RenderExtensionInspectorResult {
	const {
		width,
		height,
		extensions,
		extensionsTab,
		filteredItems,
		extCursor,
		extInspectorFocused,
		activeScope,
		sortMode,
		markdown,
		skillContentCache,
	} = options;
	const innerW = width - 2;
	const viewportH = Math.max(1, height - 2);
	const lines: string[] = [];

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
			const stGlyph = st === "enabled" ? "●" : st === "model-disabled" ? "◐" : "○";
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
				`  ${paint("group   ", PALETTE.inkMuted)}${groupTag}`,
				`  ${paint("editing ", PALETTE.inkMuted)}${paint(activeScope === "project" ? "Project (.pi/supi/config.json)" : "Global (~/.pi/agent/supi/config.json)", PALETTE.accent, PALETTE.bold)}`,
				`  ${paint("project ", PALETTE.inkMuted)}${projText}`,
				`  ${paint("global  ", PALETTE.inkMuted)}${globText}`,
				`  ${paint("sort    ", PALETTE.inkMuted)}${paint(sortMode === "group" ? "By Group" : "Alphabetical (A-Z)", PALETTE.ink)}`,
				`  ${paint("path    ", PALETTE.inkMuted)}${paint(full.filePath || "(runtime)", PALETTE.inkMuted)}`,
				"",
				`  ${paint("Tab", PALETTE.accent, PALETTE.bold)} ${paint("cycle ● Visible (model catalog) → ◐ Model-off (/skill only) → ○ Disabled", PALETTE.inkMuted)}`,
				`  ${paint("Enter", PALETTE.accent, PALETTE.bold)} ${paint("read skill (j/k scroll · Esc back) · ", PALETTE.inkMuted)}${paint("t", PALETTE.accent, PALETTE.bold)} ${paint("scope · ", PALETTE.inkMuted)}${paint("s", PALETTE.accent, PALETTE.bold)} ${paint("sort · ", PALETTE.inkMuted)}${paint("u", PALETTE.accent, PALETTE.bold)} ${paint("unset", PALETTE.inkMuted)}`,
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
		};
	}

	const plugins = extensions.getPlugins();
	const cur = filteredItems[extCursor];
	const full = cur ? plugins.find((p) => p.id === cur.id) : undefined;
	if (!full) {
		lines.push("", paint("  No plugin selected.", PALETTE.inkMuted));
	} else {
		const status = full.enabled
			? paint("enabled", PALETTE.success, PALETTE.bold)
			: paint("disabled", PALETTE.danger, PALETTE.bold);
		lines.push(
			"",
			`  ${paint(full.name, PALETTE.ink, PALETTE.bold)}  ${status}  ${paint(`${full.type} · ${full.version}`, PALETTE.info)}`,
			`  ${paint("─".repeat(Math.max(4, innerW - 4)), PALETTE.border)}`,
			"",
		);
		for (const dl of wrapPlain(full.description, Math.max(12, innerW - 4))) {
			lines.push(`  ${paint(dl, PALETTE.ink)}`);
		}
		lines.push(
			"",
			`  ${paint("source    ", PALETTE.inkMuted)}${paint(full.id, PALETTE.ink)}`,
			`  ${paint("tools     ", PALETTE.inkMuted)}${paint(full.tools.length > 0 ? full.tools.join(", ") : "(UI / commands only)", PALETTE.info)}`,
			`  ${paint("overhead  ", PALETTE.inkMuted)}${paint(full.estimatedTokens > 0 ? `~${full.estimatedTokens} tokens` : "0 tool tokens", PALETTE.inkMuted)}`,
			`  ${paint("reload    ", PALETTE.inkMuted)}${paint(full.tools.length > 0 ? "Tools toggle live immediately" : "Saved to lazypi.json (/reload for UI)", PALETTE.success)}`,
		);
	}
	return {
		lines: renderBoxPane({
			title: `[4] Plugin${full ? ` · ${full.name}` : ""}`,
			width,
			height,
			focused: false,
			lines,
		}),
		extInspectorScroll: options.extInspectorScroll,
		lastExtInspectorMaxScroll: 0,
		lastExtInspectorViewportHeight: viewportH,
		lastExtInspectorSkillKey: options.lastExtInspectorSkillKey,
	};
}
