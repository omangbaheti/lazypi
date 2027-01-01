import { compositeTuiLine, type Component, truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import { PALETTE, fillRow, formatRelativeAge, padRight, paint, paintSelectedRow, renderBoxPane, renderInputText, wrapPlain } from "./ansi.ts";
import type { PanelContentRect } from "./mouse.ts";
import { getGlyphs, isWindowsTerminal } from "./terminal.ts";
import type { Checkpoint, CheckpointFilter, ExtensionsTab, FuzzyCommandSuggestion, HitRegion, InputFocus, OutputTab, ThreadNode } from "./types.ts";
import { clampIndex, compositeCenteredModal } from "./ui-kit.ts";

export interface ActiveSubmenuBounds {
	innerX: number;
	innerY: number;
	innerW: number;
	innerH: number;
	component: Component;
}

export function highlightQueryChars(text: string, query: string, isSelected: boolean): string {
	const q = query.trim().replace(/^[/ @"]+/, "").toLowerCase();
	if (!q) return isSelected ? text : paint(text, PALETTE.ink);
	const subIdx = text.toLowerCase().indexOf(q);
	if (subIdx >= 0) {
		const [pre, hit, post] = [text.slice(0, subIdx), text.slice(subIdx, subIdx + q.length), text.slice(subIdx + q.length)];
		return isSelected
			? `${pre}${PALETTE.underline}${hit}\x1b[24m${post}`
			: `${paint(pre, PALETTE.ink)}${paint(hit, PALETTE.accent, PALETTE.bold, PALETTE.underline)}${paint(post, PALETTE.ink)}`;
	}
	let qi = 0;
	let out = "";
	for (const ch of text) {
		if (qi < q.length && ch.toLowerCase() === q[qi]) {
			out += isSelected ? `${PALETTE.underline}${ch}\x1b[24m` : paint(ch, PALETTE.accent, PALETTE.bold, PALETTE.underline);
			qi++;
		} else out += isSelected ? ch : paint(ch, PALETTE.ink);
	}
	return out;
}

function blitCenteredModal(screen: string[], box: string[], totalWidth: number, termHeight: number, hitRegions?: HitRegion[]) {
	const res = compositeCenteredModal(screen, box, totalWidth, termHeight);
	for (let i = 0; i < res.lines.length && i < screen.length; i++) screen[i] = res.lines[i]!;
	if (hitRegions) {
		hitRegions.push(
			{ x: 0, y: 0, width: totalWidth, height: termHeight, action: { type: "close_modal" } },
			{ x: res.x, y: res.y, width: res.boxWidth, height: res.boxHeight, action: { type: "noop" } },
		);
	}
	return { startCol: res.x, startRow: res.y };
}

export function compositePiSubmenuModal(
	screen: string[],
	totalWidth: number,
	termHeight: number,
	submenu: { component: Component; title: string },
): ActiveSubmenuBounds {
	const modalW = Math.max(34, Math.min(totalWidth - 4, Math.max(88, Math.floor(totalWidth * 0.84))));
	const innerW = Math.max(20, modalW - 4);
	const maxInnerH = Math.max(5, termHeight - 4);
	let rawLines: readonly string[];
	try {
		rawLines = submenu.component.render(innerW);
	} catch {
		rawLines = [paint(" (submenu failed to render)", PALETTE.danger)];
	}
	let start = 0;
	let end = rawLines.length;
	while (start < end && visibleWidth(rawLines[start] ?? "") === 0) start++;
	while (end > start && visibleWidth(rawLines[end - 1] ?? "") === 0) end--;
	const trimmed = end > start ? rawLines.slice(start, end) : rawLines;
	const sliced = trimmed.length > maxInnerH;
	let visibleLines = trimmed;
	if (sliced) {
		const focusIdx = trimmed.findIndex((l) => l.includes("\x1b_pi:c\x07") || l.includes("→ ") || l.includes("❯ "));
		const sliceStart = focusIdx >= 0 ? Math.max(0, Math.min(trimmed.length - maxInnerH, focusIdx - Math.floor(maxInnerH / 2))) : 0;
		visibleLines = trimmed.slice(sliceStart, sliceStart + maxInnerH);
	}
	const bodyLines = visibleLines.map((l) => padRight(` ${l}`, modalW - 2));
	const modalH = Math.min(termHeight - 2, Math.max(5, bodyLines.length + 2));
	const box = renderBoxPane({
		title: `Pi · ${submenu.title}`, rightLabel: "Esc",
		bottomRight: sliced ? paint("↑↓ scroll", PALETTE.inkMuted) : undefined,
		width: modalW, height: modalH, focused: true, lines: bodyLines,
	});
	const { startCol, startRow } = blitCenteredModal(screen, box, totalWidth, termHeight);
	return { innerX: startCol + 2, innerY: startRow + 1, innerW, innerH: modalH - 2, component: submenu.component };
}

const AUTOCOMPLETE_KIND_META: Record<string, readonly [string, string, boolean]> = {
	model: ["model", PALETTE.inkMuted, false], skill: ["skill", PALETTE.info, false], preset: ["agent", PALETTE.focus, false],
	recall: ["recl ", PALETTE.inkMuted, false], thread: ["thrd ", PALETTE.inkMuted, false], checkpoint: ["ckpt ", PALETTE.inkMuted, false],
	dir: ["dir  ", PALETTE.info, false], file: ["file ", PALETTE.inkMuted, false], command: ["cmd  ", PALETTE.inkMuted, false],
};

export function compositeAutocompletePopup(options: {
	screen: string[];
	totalWidth: number;
	startCol?: number;
	popupWidth?: number;
	promptStartY: number;
	items: readonly FuzzyCommandSuggestion[];
	selIdx: number;
	rawQuery: string;
	autoRecall?: boolean;
	hitRegions: HitRegion[];
}): void {
	const { screen, totalWidth, promptStartY, items, selIdx, rawQuery, autoRecall, hitRegions } = options;
	if (items.length === 0) return;

	const startCol = Math.max(0, Math.min(totalWidth - 24, options.startCol ?? 0));
	const boxW = Math.max(24, Math.min(totalWidth - startCol, options.popupWidth ?? (totalWidth - startCol)));
	const popHeight = Math.min(items.length + 2, 10);
	const startRow = Math.max(1, promptStartY - popHeight);
	const innerW = boxW - 2;
	const maxVisible = Math.max(1, popHeight - 2);
	const clampedSel = clampIndex(selIdx, items.length);
	const scrollStart = Math.max(0, Math.min(clampedSel - maxVisible + 1, Math.max(0, items.length - maxVisible)));
	const rows: string[] = [];

	for (let rowIdx = 0; rowIdx < Math.min(maxVisible, items.length - scrollStart); rowIdx++) {
		const i = scrollStart + rowIdx;
		const item = items[i]!;
		const isSel = i === clampedSel;
		const [kindText, kindColor, kindBold] = AUTOCOMPLETE_KIND_META[item.kind] ?? AUTOCOMPLETE_KIND_META.command!;
		const cleanDesc = item.description.replace(/\s+/g, " ").trim();
		const labelHl = highlightQueryChars(item.label, rawQuery, isSel);
		const left = isSel ? `  ${kindText}  ${labelHl}` : `  ${paint(kindText, kindColor, kindBold ? PALETTE.bold : "")}  ${labelHl}`;
		const descBudget = innerW - visibleWidth(left) - 3;
		const clippedDesc = cleanDesc && descBudget >= 8 ? `${truncateToWidth(cleanDesc, descBudget, "…")} ` : "";
		const right = clippedDesc ? (isSel ? clippedDesc : paint(clippedDesc, PALETTE.inkMuted)) : "";
		const row = right ? fillRow(left, right, innerW) : padRight(left, innerW);
		rows.push(isSel ? paintSelectedRow(row) : row);
		hitRegions.push({ x: startCol + 1, y: startRow + 1 + rowIdx, width: innerW, height: 1, action: { type: "accept_autocomplete", index: i } });
	}

	const isAtSkillOnly = /^@skill:/i.test(rawQuery);
	const isAtThreadPopup = /^@(?:thread|t|recall):/i.test(rawQuery) || items.some((i) => i.kind === "thread" || i.kind === "recall");
	const isRecallActive = isAtThreadPopup && (/^@recall:/i.test(rawQuery) || items.some((i) => i.kind === "recall") || Boolean(autoRecall));
	const isAtRefPopup = rawQuery.startsWith("@") || items.some((i) => i.kind !== "command" && i.kind !== "model" && (i.kind !== "skill" || i.value.startsWith("@")));
	const countLabel = items.length > maxVisible ? `${clampedSel + 1}/${items.length}` : `${items.length}`;
	const recallPill = isAtThreadPopup ? paint(isRecallActive ? "Ctrl+R @recall:ON" : "Ctrl+R @recall:off", isRecallActive ? PALETTE.accent : PALETTE.inkMuted, isRecallActive ? PALETTE.bold : "") : "";
	const rightRich = isAtThreadPopup ? `${recallPill} ${paint("·", PALETTE.border)} ${paint(`${countLabel} · Tab · Esc`, PALETTE.inkMuted)}` : undefined;
	const box = renderBoxPane({
		title: isAtSkillOnly ? "@ Skill" : isAtThreadPopup ? (isRecallActive ? "@ Recall Thread" : "@ Thread") : isAtRefPopup ? "@ Reference" : "Commands",
		rightLabel: isAtThreadPopup ? undefined : `${countLabel} · Tab · Esc`,
		rightRich, width: boxW, height: popHeight, focused: true, lines: rows,
	});
	if (isAtThreadPopup && rightRich) {
		hitRegions.push({ x: Math.max(startCol + 1, startCol + boxW - 2 - visibleWidth(rightRich)), y: startRow, width: visibleWidth(recallPill), height: 1, action: { type: "toggle_autocomplete_recall" } });
	}
	for (let i = 0; i < box.length; i++) {
		const r = startRow + i;
		if (r >= 0 && r < screen.length) screen[r] = compositeTuiLine(screen[r]!, box[i]!, startCol, boxW, totalWidth);
	}
}

function compositeSearchPickerModal<T>(options: {
	screen: string[];
	totalWidth: number;
	termHeight: number;
	title: string;
	placeholder: string;
	emptyLabel: string;
	maxModalRows?: number;
	matches: readonly T[];
	query: string;
	selectedIdx: number;
	cursorVisible?: boolean;
	hitRegions: HitRegion[];
	formatRow: (item: T, isSel: boolean, innerW: number) => string;
	hitAction: (item: T) => HitRegion["action"];
}): void {
	const { screen, totalWidth, termHeight, title, placeholder, emptyLabel, maxModalRows, matches, query, selectedIdx, cursorVisible = true, hitRegions, formatRow, hitAction } = options;
	const modalW = Math.min(totalWidth - 4, 76);
	const modalH = Math.min(termHeight - 4, Math.max(8, maxModalRows !== undefined ? Math.min(maxModalRows, matches.length + 5) : matches.length + 5));
	const innerW = modalW - 2;
	const maxRows = Math.max(1, modalH - 4);
	const clampedIdx = clampIndex(selectedIdx, matches.length);
	const rows: string[] = [
		fillRow(` ${paint(getGlyphs().promptChevron, PALETTE.accent, PALETTE.bold)} ${renderInputText(query, placeholder, true, cursorVisible)}`, paint(matches.length > 0 ? `${clampedIdx + 1}/${matches.length} ` : "0 ", PALETTE.inkMuted), innerW),
		paint("─".repeat(innerW), PALETTE.border),
	];
	const scrollStart = Math.max(0, Math.min(clampedIdx - maxRows + 1, Math.max(0, matches.length - maxRows)));
	const visibleCount = Math.min(maxRows, matches.length - scrollStart);
	if (matches.length === 0) rows.push(padRight(`  ${paint(emptyLabel, PALETTE.inkMuted)}`, innerW));
	const visibleItems: T[] = [];
	for (let i = 0; i < visibleCount; i++) {
		const item = matches[scrollStart + i]!;
		visibleItems.push(item);
		rows.push(formatRow(item, scrollStart + i === clampedIdx, innerW));
	}
	const box = renderBoxPane({ title, rightLabel: "Enter · Esc", width: modalW, height: modalH, focused: true, lines: rows });
	const { startCol, startRow } = blitCenteredModal(screen, box, totalWidth, termHeight, hitRegions);
	for (let i = 0; i < visibleItems.length; i++) {
		hitRegions.push({ x: startCol + 1, y: startRow + 3 + i, width: innerW, height: 1, action: hitAction(visibleItems[i]!) });
	}
}

export function compositeQuickJumpModal(options: {
	screen: string[];
	totalWidth: number;
	termHeight: number;
	matches: readonly Checkpoint[];
	quickJumpQuery: string;
	quickJumpIdx: number;
	cursorVisible?: boolean;
	hitRegions: HitRegion[];
}): void {
	const g = getGlyphs();
	const now = Date.now();
	compositeSearchPickerModal({
		...options,
		title: "Jump to Checkpoint (Ctrl+J)", placeholder: "Search checkpoints…", emptyLabel: "No matching checkpoints",
		query: options.quickJumpQuery, selectedIdx: options.quickJumpIdx,
		formatRow: (c, isSel, innerW) => {
			const age = formatRelativeAge(c.createdAt, now);
			const titleHl = highlightQueryChars(c.title, options.quickJumpQuery, isSel);
			return isSel
				? paintSelectedRow(fillRow(` ${c.pinned ? g.star : " "} ${c.id}  ${titleHl}`, `${age} `, innerW))
				: fillRow(` ${paint(c.pinned ? g.star : " ", PALETTE.accent)} ${paint(c.id, PALETTE.info)}  ${titleHl}`, paint(`${age} `, PALETTE.inkMuted), innerW);
		},
		hitAction: (c) => ({ type: "accept_quickjump", id: c.id }),
	});
}

export function compositeThreadPickerModal(options: {
	screen: string[];
	totalWidth: number;
	termHeight: number;
	matches: readonly ThreadNode[];
	query: string;
	selectedIdx: number;
	cursorVisible?: boolean;
	hitRegions: HitRegion[];
}): void {
	const g = getGlyphs();
	compositeSearchPickerModal({
		...options,
		title: "Threads (Ctrl+T)", placeholder: "Search threads…", emptyLabel: "No matching threads", maxModalRows: 19,
		formatRow: (t, isSel, innerW) => {
			const kindIcon = t.kind === "main" ? "●" : t.kind === "fork" ? g.fork : g.diamond;
			const projTag = t.projectName ? `[${t.projectName}] ` : "";
			const wtTag = t.worktreeBranch ? ` · ${t.worktreeBranch}` : "";
			const statusRaw = t.resolved ? "history" : t.status === "blocked" ? "!blocked" : t.status;
			const statusColor = t.resolved ? PALETTE.inkMuted : t.status === "blocked" || t.status === "error" ? PALETTE.danger : t.status === "working" ? PALETTE.accent : t.status === "done" ? PALETTE.success : PALETTE.inkMuted;
			const nameHl = t.resolved && !isSel ? paint(t.name, PALETTE.inkMuted) : highlightQueryChars(t.name, options.query, isSel);
			if (isSel) return paintSelectedRow(fillRow(`  ${kindIcon} ${projTag}${nameHl}${wtTag}`, `${t.isCurrent ? "current · " : ""}${statusRaw} `, innerW));
			return fillRow(
				`  ${paint(kindIcon, t.isCurrent ? PALETTE.accent : PALETTE.info)} ${projTag ? paint(projTag, PALETTE.inkMuted) : ""}${nameHl}${wtTag ? paint(wtTag, PALETTE.info) : ""}`,
				`${t.isCurrent ? paint("current · ", PALETTE.accent) : ""}${paint(statusRaw, statusColor)} `,
				innerW,
			);
		},
		hitAction: (t) => ({ type: "accept_thread_picker", sessionPath: t.sessionPath }),
	});
}

export function compositeForkModal(options: {
	screen: string[];
	totalWidth: number;
	termHeight: number;
	mode?: "create" | "rename" | "new-thread";
	isThread?: boolean;
	worktree?: boolean;
	checkpoint?: Checkpoint;
	targetLabel?: string;
	forkName: string;
	baseDir?: string;
	activeField?: "name" | "dir" | "mode";
	dirMatches?: readonly string[];
	dirMatchIdx?: number;
	cursorVisible?: boolean;
	hitRegions: HitRegion[];
}): void {
	const {
		screen, totalWidth, termHeight, mode = "create", isThread = false, worktree = false, checkpoint,
		forkName, baseDir = "", activeField = "name", dirMatches = [], dirMatchIdx = 0, cursorVisible = true, hitRegions,
	} = options;
	const isRename = mode === "rename";
	const isNewThread = mode === "new-thread";
	const modalW = Math.min(totalWidth - 4, isRename ? 56 : 72);
	const innerW = modalW - 2;
	const fieldPrefix = (label: string, focused: boolean) => ` ${paint(label.padEnd(5), focused ? PALETTE.focus : PALETTE.inkMuted, focused ? PALETTE.bold : "")}  `;
	const rows: string[] = [];
	const deferredHits: Array<{ rowOffset: number; colOffset?: number; width?: number; action: HitRegion["action"] }> = [];

	const nameFocused = isRename || activeField === "name";
	deferredHits.push({ rowOffset: rows.length, action: { type: "focus_fork_field", field: "name" } });
	rows.push(
		fillRow(
			isRename ? ` ${paint(getGlyphs().promptChevron, PALETTE.accent, PALETTE.bold)} ${renderInputText(forkName, "", true, cursorVisible)}` : `${fieldPrefix("Name", nameFocused)}${renderInputText(forkName, "", nameFocused, cursorVisible)}`,
			"", innerW,
		),
	);

	if (isNewThread) {
		const dirFocused = activeField === "dir";
		deferredHits.push({ rowOffset: rows.length, action: { type: "focus_fork_field", field: "dir" } });
		rows.push(fillRow(`${fieldPrefix("Dir", dirFocused)}${renderInputText(baseDir, "Search directory…", dirFocused, cursorVisible)}`, dirFocused && dirMatches.length > 0 ? paint("Tab complete ", PALETTE.inkMuted) : "", innerW));
		if (dirFocused && dirMatches.length > 0) {
			rows.push(paint("─".repeat(innerW), PALETTE.border));
			const maxVisible = Math.min(6, dirMatches.length);
			const clamped = clampIndex(dirMatchIdx, dirMatches.length);
			const start = Math.max(0, Math.min(clamped - maxVisible + 1, dirMatches.length - maxVisible));
			for (let i = 0; i < maxVisible; i++) {
				const realIdx = start + i;
				deferredHits.push({ rowOffset: rows.length, action: { type: "select_fork_dir", index: realIdx } });
				rows.push(realIdx === clamped ? paintSelectedRow(fillRow(`        ${dirMatches[realIdx]!}`, "", innerW)) : fillRow(`        ${paint(dirMatches[realIdx]!, PALETTE.inkMuted)}`, "", innerW));
			}
		}
	}

	if (!isRename) {
		const modeFocused = activeField === "mode";
		const [sameRaw, wtRaw] = [" Same dir ", " Worktree "];
		const pill = (raw: string, active: boolean) => (active ? `${PALETTE.inverse}${PALETTE.bold}${raw}${PALETTE.reset}` : paint(raw, PALETTE.inkMuted));
		deferredHits.push(
			{ rowOffset: rows.length, action: { type: "focus_fork_field", field: "mode" } },
			{ rowOffset: rows.length, colOffset: 8, width: sameRaw.length, action: { type: "set_fork_worktree", worktree: false } },
			{ rowOffset: rows.length, colOffset: 9 + sameRaw.length, width: wtRaw.length, action: { type: "set_fork_worktree", worktree: true } },
		);
		rows.push(fillRow(`${fieldPrefix("Mode", modeFocused)}${pill(sameRaw, !worktree)} ${pill(wtRaw, worktree)}`, modeFocused ? paint("Tab toggle ", PALETTE.inkMuted) : "", innerW));
	}

	const modalH = Math.min(termHeight - 4, rows.length + 2);
	const title = isRename
		? isThread ? "Rename Thread" : "Rename Fork"
		: isNewThread ? (worktree ? "New Worktree Thread" : "New Thread")
		: worktree ? (checkpoint ? `Worktree Fork ${checkpoint.id}` : "Worktree Fork")
		: checkpoint ? `Fork Checkpoint ${checkpoint.id}` : "Fork Session";
	const box = renderBoxPane({
		title, rightLabel: isRename ? "Enter · Esc" : isNewThread ? "↑↓ field · Tab mode · Enter" : "Tab mode · Enter · Esc",
		width: modalW, height: modalH, focused: true, lines: rows,
	});
	const { startCol, startRow } = blitCenteredModal(screen, box, totalWidth, termHeight, hitRegions);
	for (const h of deferredHits) {
		if (h.rowOffset < Math.max(0, modalH - 2)) {
			hitRegions.push({ x: startCol + 1 + (h.colOffset ?? 0), y: startRow + 1 + h.rowOffset, width: h.width ?? innerW, height: 1, action: h.action });
		}
	}
}

export interface HelpModalContext {
	activeFocus: InputFocus;
	outputTab?: OutputTab;
	extensionsTab?: ExtensionsTab;
	ckptFilter?: CheckpointFilter;
	hasThreadTree?: boolean;
}

type HelpRow = readonly [string, string];

const STATIC_HELP: Record<string, HelpRow[]> = {
	threads: [
		["j / k · g / G", "Browse threads (live-previews [2] and [4])"],
		["Shift+J/K · PgUp/Dn", "Scroll page down / up (Ctrl+D / Ctrl+U half-page)"],
		["Enter", "Focus live thread, reopen parked thread, or fold project"],
		["i", "Send a prompt directly to the highlighted thread"],
		["Space · h / l", "Collapse/expand project or children · switch Global / Project / History"],
		["n / N", "New fresh thread (same dir / Git worktree)"],
		["x / X", "Resolve & park thread · bulk-resolve completed children"],
		["H / u", "Toggle History view · unresolve & reopen thread"],
		["r", "Rename selected thread"],
		["Esc", "Focus prompt box"],
	],
	forks: [
		["j / k · g / G", "Browse fork tree (previews in [4])"],
		["Enter", "Switch to selected fork"],
		["r", "Rename selected fork"],
		["n / N", "Parallel fork / Git worktree fork"],
		["h / l · [ / ]", "Switch tab (Checkpoints / Code / Pin / Forks)"],
	],
	diff: [
		["j / k · n / p", "Select changed file (or scroll diff when focused)"],
		["Enter / Esc", "Open full-screen split diff review / exit review"],
		["Shift+J / K", "Scroll full page down / up (Ctrl+D / Ctrl+U half)"],
		["s", "Toggle diff scope (All Session / Checkpoint)"],
		["{ / } · Shift+[ / ]", "Resize diff file list width"],
		["y", "Copy active diff"],
		["d · h / l", "Back to Transcript · switch [4] sub-tab"],
	],
	context: [
		["j / k · g / G", "Select context usage bar"],
		["Enter / Space", "Drill into selected group"],
		["Esc / Bksp", "Zoom out to parent level"],
		["f", "Toggle Window vs Used percentage scale"],
		["c / d / r", "Switch to Transcript / Diff / Raw"],
		["h / l · [ / ]", "Switch [4] sub-tab"],
	],
	threadChords: [
		["gt / gT", "Next / previous active thread"],
		["gp / gl", "Jump to parent / last-visited thread"],
		["ga / Ctrl+G", "Jump to next !blocked or done thread"],
		["gH", "Toggle History view in [1] Threads"],
		["gn / gN", "New fresh thread / Git worktree thread"],
		["Ctrl+T", "Fuzzy Thread Switcher (Global & History)"],
	],
};

const EXT_HELP_EXTRA: Record<ExtensionsTab, HelpRow[]> = {
	skills: [
		["Space", "Cycle skill state (enabled / model-off / disabled)"],
		["Enter", "Read SKILL.md inspector (j/k scroll · Esc back)"],
		["c / C", "Collapse/expand skill group (or Space/Enter on header) · fold all"],
		["A · a / n", "Toggle all skills off/on · enable all / disable all"],
		["s / t / u", "Sort (Group / A-Z) · scope (Global / Project) · unset override"],
		["+ / i · L", "Skills Manager (Add / Search · Lockfile)"],
		["x · U", "Remove selected skill · check/update lockfile"],
	],
	mcp: [
		["Space / Tab", "Toggle MCP server enabled / disabled"],
		["Enter", "Inspect server tools (Space toggle · Esc back)"],
		["e / t", "Cycle exposure (codemode / deferred / direct) · scope"],
		["a / n", "Enable all / disable all MCP servers"],
	],
	plugins: [
		["Space / Enter", "Toggle plugin enabled / disabled"],
		["a / n", "Enable all / disable all plugins"],
	],
};

function buildContextHelp(focus: InputFocus, outputTab: OutputTab, extTab: ExtensionsTab, ckptFilter: CheckpointFilter, hasThreads: boolean, newlineKey: string, followUpKey: string, star: string): { label: string; rows: HelpRow[] } {
	if (focus === "session" && hasThreads) return { label: "[1] Threads", rows: STATIC_HELP.threads! };
	if (focus === "checkpoints") {
		if (ckptFilter === "forks") return { label: "[2] Forks", rows: STATIC_HELP.forks! };
		return {
			label: "[2] Checkpoints",
			rows: [
				["j / k · g / G", "Select checkpoint (G jumps to latest & follows live)"],
				["Enter", "Focus [4] Output for selected checkpoint"],
				["h / l · [ / ]", "Switch filter (Checkpoints / Code / Pin / Forks)"],
				["m", `Pin or unpin checkpoint (${star})`],
				["n / N", "Parallel fork / Git worktree fork from checkpoint"],
				["Ctrl+P", "Open View Switcher / Command Palette"],
				["Ctrl+J", "Fuzzy jump to checkpoint"],
			],
		};
	}
	if (focus === "extensions") {
		const tabName = extTab === "skills" ? "Skills" : extTab === "plugins" ? "Plugins" : "MCP";
		return {
			label: `[3] ${tabName}`,
			rows: [["j / k · g / G", "Move cursor · Ctrl+D / Ctrl+U page"], ["h / l · [ / ]", "Switch tab (Skills / Plugins / MCP)"], ["/", "Live filter list (Esc clears)"], ["Esc", "Focus prompt box"], ...EXT_HELP_EXTRA[extTab]],
		};
	}
	if (focus === "output" && (outputTab === "diff" || outputTab === "context")) {
		return { label: outputTab === "diff" ? "[4] Diff" : "[4] Context", rows: STATIC_HELP[outputTab]! };
	}
	if (focus === "prompt") {
		return {
			label: "Prompt",
			rows: [
				["Enter", "Submit prompt (or steer while streaming)"],
				[followUpKey, "Queue follow-up message while streaming"],
				[newlineKey, "Insert newline (box auto-grows)"],
				["Ctrl+← / →", "Skip word left / right"],
				["Ctrl+Bksp / ^W", "Delete word · Ctrl+U clear line"],
				["/command", "Fuzzy match commands & models (/model, /presets, /lazypi)"],
				["@tag", "Fuzzy tag @thread:/@recall: (Ctrl+R toggle), @skill:, @presets, @c05 & @files"],
				["!cmd / !!cmd", "Run shell command (!! excluded from context)"],
				["Esc", "Return to NAV mode"],
			],
		};
	}
	const outName = outputTab === "raw" ? "Raw" : outputTab === "tools" ? "Tools" : outputTab === "thinking" ? "Thinking" : "Transcript";
	const extra: HelpRow[] = outputTab === "transcript"
		? [["Space / Enter", "Expand or collapse focused tool call (or jump to tool)"], ["e", "Expand or collapse all tool calls in checkpoint"]]
		: outputTab === "tools" ? [["Space / Enter", "Expand or collapse tool outputs"]] : [];
	return {
		label: `[4] ${outName}`,
		rows: [
			["j / k · g / G", "Move cursor or scroll · jump to top / bottom"],
			["Shift+J / K", "Scroll full page down / up (Ctrl+D / Ctrl+U half)"],
			["h / l · [ / ]", "Switch tab (Transcript / Diff / Tools / Thinking / Context / Raw)"],
			["r / d / c", "Toggle Raw / Diff / Context tab"],
			...extra,
			["y", "Copy active output or mouse selection"],
		],
	};
}

export function compositeHelpModal(
	screen: string[],
	totalWidth: number,
	termHeight: number,
	hitRegions: HitRegion[],
	panelRects?: PanelContentRect[],
	helpScroll = 0,
	context?: HelpModalContext,
): { maxScroll: number } {
	const g = getGlyphs();
	const wt = isWindowsTerminal();
	const modalW = Math.min(totalWidth - 4, 76);
	const keyColW = 21;
	const descW = Math.max(12, modalW - 2 - keyColW - 3);
	const focus = context?.activeFocus ?? "output";
	const hasThreads = context?.hasThreadTree ?? true;
	const newlineKey = wt ? "Ctrl+J" : `Shift+${g.returnKey}`;
	const followUpKey = wt ? "Ctrl+Enter" : "Alt+Enter";

	const ctxHelp = buildContextHelp(focus, context?.outputTab ?? "transcript", context?.extensionsTab ?? "skills", context?.ckptFilter ?? "all", hasThreads, newlineKey, followUpKey, g.star);
	const sections: Array<{ title?: string; rows: HelpRow[] }> = [
		{ rows: ctxHelp.rows },
		...(hasThreads ? [{ title: "Thread Chords (Anywhere in NAV)", rows: STATIC_HELP.threadChords! }] : []),
		{
			title: "Global Navigation & Layout",
			rows: [
				["1 · 2 · 3 · 4", hasThreads ? "Focus Threads / Checkpoints / Extensions / Output" : "Focus Status / Checkpoints / Extensions / Output"],
				["Tab / Shift+Tab", "Cycle focus across panes"],
				["i / a / o · /", "Focus Prompt box · start slash command"],
				["Ctrl+P", "View Switcher"],
				["Ctrl+J", "Jump to Checkpoint"],
				["{ / } · Shift+[ / ]", "Resize sidebar or diff file list width"],
				["z / q / Ctrl+\\", "Toggle Zen mode (hide sidebar)"],
				["Q / Alt+L", "Disable LazyPi overlay (native Pi TUI)"],
				["R", "Refresh skills, plugins, git, threads & checkpoints"],
				["Ctrl+C / Ctrl+D", "Abort streaming or clear prompt (2x exits) · Exit idle"],
			],
		},
		...(focus !== "prompt"
			? [{
					title: "Prompt & Fuzzy Commands",
					rows: [
						["i / Esc", "Focus prompt box / return to NAV mode"],
						[`${newlineKey} · ${followUpKey}`, "Insert newline · queue follow-up while streaming"],
						["Ctrl+←/→ · ^W", "Skip words · Ctrl+Bksp / Ctrl+W delete word"],
						["/command · @tag", "Fuzzy /commands, /model, /presets · @presets, @skills, @files"],
						["!cmd / !!cmd", "Run shell command (!! excluded from context)"],
						["Mouse", "Click panes, tabs, rows · drag select · wheel scroll"],
					] as HelpRow[],
				}]
			: []),
	];

	const lines: string[] = [];
	const contIndent = " ".repeat(2 + keyColW);
	for (let sIdx = 0; sIdx < sections.length; sIdx++) {
		const sec = sections[sIdx]!;
		if (sIdx > 0) lines.push("");
		if (sec.title) lines.push(`  ${paint(sec.title, PALETTE.accent, PALETTE.bold)}`);
		for (const [k, d] of sec.rows) {
			const wrapped = wrapPlain(d, descW);
			lines.push(`  ${paint(k.padEnd(keyColW), PALETTE.ink, PALETTE.bold)}${paint(wrapped[0] ?? "", PALETTE.inkMuted)}`);
			for (let wIdx = 1; wIdx < wrapped.length; wIdx++) lines.push(`${contIndent}${paint(wrapped[wIdx]!, PALETTE.inkMuted)}`);
		}
	}

	const modalH = Math.max(8, Math.min(termHeight - 4, lines.length + 2));
	const bodyH = Math.max(1, modalH - 2);
	const maxScroll = Math.max(0, lines.length - bodyH);
	const safeScroll = Math.max(0, Math.min(helpScroll, maxScroll));
	const box = renderBoxPane({
		title: `Keybindings · ${ctxHelp.label}`,
		rightLabel: maxScroll > 0 ? "j/k scroll · Esc" : "Esc / ?",
		bottomRight: maxScroll > 0 ? paint(`${Math.round((safeScroll / maxScroll) * 100)}%`, PALETTE.accent) : undefined,
		width: modalW, height: modalH, focused: true, lines: maxScroll > 0 ? lines.slice(safeScroll, safeScroll + bodyH) : lines,
	});
	const { startCol, startRow } = blitCenteredModal(screen, box, totalWidth, termHeight, hitRegions);
	panelRects?.push({ id: "modal-help", x: startCol + 1, y: startRow + 1, width: Math.max(1, modalW - 2), height: Math.max(1, modalH - 2) });
	return { maxScroll };
}
