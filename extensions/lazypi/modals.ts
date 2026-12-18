import { compositeTuiLine, type Component, truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import { PALETTE, fillRow, padRight, paint, renderBoxPane } from "./ansi.ts";
import type { PanelContentRect } from "./mouse.ts";
import { getGlyphs, isWindowsTerminal } from "./terminal.ts";
import type { Checkpoint, FuzzyCommandSuggestion, HitRegion, ThreadNode } from "./types.ts";

export interface ActiveSubmenuBounds {
	innerX: number;
	innerY: number;
	innerW: number;
	innerH: number;
	component: Component;
}

export function highlightQueryChars(text: string, query: string, isSelected: boolean): string {
	const q = query.trim().replace(/^[/ @"]+/, "").toLowerCase();
	if (!q) {
		return isSelected ? text : paint(text, PALETTE.ink);
	}
	const lower = text.toLowerCase();
	const subIdx = lower.indexOf(q);
	if (subIdx >= 0) {
		const pre = text.slice(0, subIdx);
		const hit = text.slice(subIdx, subIdx + q.length);
		const post = text.slice(subIdx + q.length);
		if (isSelected) {
			return `${pre}${PALETTE.underline}${hit}\x1b[24m${post}`;
		}
		return `${paint(pre, PALETTE.ink)}${paint(hit, PALETTE.accent, PALETTE.bold, PALETTE.underline)}${paint(post, PALETTE.ink)}`;
	}
	let qi = 0;
	let out = "";
	for (const ch of text) {
		if (qi < q.length && ch.toLowerCase() === q[qi]) {
			out += isSelected
				? `${PALETTE.underline}${ch}\x1b[24m`
				: paint(ch, PALETTE.accent, PALETTE.bold, PALETTE.underline);
			qi++;
		} else {
			out += isSelected ? ch : paint(ch, PALETTE.ink);
		}
	}
	return out;
}

export function compositePiSubmenuModal(
	screen: string[],
	totalWidth: number,
	termHeight: number,
	submenu: { component: Component; title: string },
): ActiveSubmenuBounds {
	const modalW = Math.max(
		34,
		Math.min(totalWidth - 2, Math.max(88, Math.floor(totalWidth * 0.84))),
	);
	const innerW = Math.max(20, modalW - 4);
	const maxInnerH = Math.max(5, termHeight - 4);

	let rawLines: readonly string[];
	try {
		rawLines = submenu.component.render(innerW);
	} catch {
		rawLines = [paint(" (submenu failed to render)", PALETTE.danger)];
	}

	// Trim excessive leading/trailing blank padding while preserving content
	let start = 0;
	let end = rawLines.length;
	while (start < end && visibleWidth(rawLines[start] ?? "") === 0) start++;
	while (end > start && visibleWidth(rawLines[end - 1] ?? "") === 0) end--;
	const trimmed = end > start ? rawLines.slice(start, end) : rawLines;

	let visibleLines = trimmed;
	if (trimmed.length > maxInnerH) {
		// Keep cursor or selected item ("→" / CURSOR_MARKER) centered in view when taller than terminal
		const focusIdx = trimmed.findIndex(
			(l) => l.includes("\x1b_pi:c\x07") || l.includes("→ ") || l.includes("❯ "),
		);
		const sliceStart =
			focusIdx >= 0
				? Math.max(
						0,
						Math.min(trimmed.length - maxInnerH, focusIdx - Math.floor(maxInnerH / 2)),
					)
				: 0;
		visibleLines = trimmed.slice(sliceStart, sliceStart + maxInnerH);
	}

	const bodyLines = visibleLines.map((l) => padRight(` ${l}`, modalW - 2));
	const modalH = Math.min(termHeight - 2, Math.max(5, bodyLines.length + 2));
	const startRow = Math.max(1, Math.floor((termHeight - modalH) / 2));
	const startCol = Math.max(1, Math.floor((totalWidth - modalW) / 2));

	const box = renderBoxPane({
		title: `Pi · ${submenu.title}`,
		rightLabel: "Esc close",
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

	return {
		innerX: startCol + 2,
		innerY: startRow + 1,
		innerW,
		innerH: modalH - 2,
		component: submenu.component,
	};
}

export function compositeAutocompletePopup(options: {
	screen: string[];
	totalWidth: number;
	promptStartY: number;
	items: readonly FuzzyCommandSuggestion[];
	selIdx: number;
	rawQuery: string;
	hitRegions: HitRegion[];
}): void {
	const { screen, totalWidth, promptStartY, items, selIdx, rawQuery, hitRegions } = options;
	if (items.length === 0) return;

	const popWidth = totalWidth;
	const popHeight = Math.min(items.length + 2, 10);
	const startRow = Math.max(1, promptStartY - popHeight);
	const startCol = 0;

	const innerW = popWidth - 2;
	const rows: string[] = [];
	const maxVisible = Math.max(1, popHeight - 2);
	const clampedSel = Math.max(0, Math.min(selIdx, items.length - 1));
	const scrollStart = Math.max(
		0,
		Math.min(clampedSel - maxVisible + 1, Math.max(0, items.length - maxVisible)),
	);
	const visibleCount = Math.min(maxVisible, items.length - scrollStart);

	for (let rowIdx = 0; rowIdx < visibleCount; rowIdx++) {
		const i = scrollStart + rowIdx;
		const item = items[i]!;
		const isSel = i === clampedSel;
		const kindText =
			item.kind === "model"
				? "[MODEL]"
				: item.kind === "skill"
					? "[SKILL]"
					: item.kind === "preset"
						? "[AGENT]"
						: item.kind === "checkpoint"
							? "[CKPT] "
							: item.kind === "dir"
								? "[DIR]  "
								: item.kind === "file"
									? "[FILE] "
									: "[CMD]  ";
		const cleanDesc = item.description.replace(/\s+/g, " ").trim();

		if (isSel) {
			const labelHl = highlightQueryChars(item.label, rawQuery, true);
			const leftPlain = ` ${getGlyphs().play} ${kindText} ${labelHl}`;
			const leftW = visibleWidth(leftPlain);
			// Always preserve the full skill/command/file name on the left; truncate description to fit remaining space
			const descBudget = innerW - leftW - 3;
			const rightPlain =
				cleanDesc && descBudget >= 8
					? `${truncateToWidth(cleanDesc, descBudget, "…")} `
					: "";
			const rowText = rightPlain ? fillRow(leftPlain, rightPlain, innerW) : padRight(leftPlain, innerW);
			rows.push(`${PALETTE.inverse}${PALETTE.bold}${rowText}${PALETTE.reset}`);
		} else {
			const kindTag =
				item.kind === "model"
					? paint(kindText, PALETTE.accent, PALETTE.bold)
					: item.kind === "skill"
						? paint(kindText, PALETTE.accent, PALETTE.bold)
						: item.kind === "preset"
							? paint(kindText, PALETTE.magenta, PALETTE.bold)
							: item.kind === "checkpoint"
								? paint(kindText, PALETTE.info)
								: item.kind === "dir"
									? paint(kindText, PALETTE.info, PALETTE.bold)
									: item.kind === "file"
										? paint(kindText, PALETTE.success)
										: paint(kindText, PALETTE.inkMuted);
			const labelHl = highlightQueryChars(item.label, rawQuery, false);
			const left = `   ${kindTag} ${labelHl}`;
			const leftW = visibleWidth(left);
			const descBudget = innerW - leftW - 3;
			const right =
				cleanDesc && descBudget >= 8
					? paint(`${truncateToWidth(cleanDesc, descBudget, "…")} `, PALETTE.inkMuted)
					: "";
			rows.push(right ? fillRow(left, right, innerW) : padRight(left, innerW));
		}

		hitRegions.push({
			x: startCol + 1,
			y: startRow + 1 + rowIdx,
			width: innerW,
			height: 1,
			action: { type: "accept_autocomplete", index: i },
		});
	}

	const isAtSkillOnly = /^@skill:/i.test(rawQuery);
	const isAtRefPopup =
		rawQuery.startsWith("@") ||
		items.some(
			(i) =>
				i.kind === "file" ||
				i.kind === "dir" ||
				i.kind === "checkpoint" ||
				i.kind === "preset" ||
				(i.kind === "skill" && i.value.startsWith("@")),
		);
	const box = renderBoxPane({
		title: isAtSkillOnly
			? "@ Tag Skill (Tab/Enter select · Esc close)"
			: isAtRefPopup
				? "@ Tag File / Folder / Skill / Subagent (Tab/Enter select · Esc close)"
				: "Fuzzy Match (Tab complete · Enter run)",
		rightLabel: `${items.length} matches`,
		width: popWidth,
		height: popHeight,
		focused: true,
		lines: rows,
	});

	for (let i = 0; i < box.length; i++) {
		const r = startRow + i;
		if (r >= 0 && r < screen.length) {
			screen[r] = compositeTuiLine(screen[r]!, box[i]!, startCol, popWidth, totalWidth);
		}
	}
}

export function compositeQuickJumpModal(options: {
	screen: string[];
	totalWidth: number;
	termHeight: number;
	matches: readonly Checkpoint[];
	quickJumpQuery: string;
	quickJumpIdx: number;
	hitRegions: HitRegion[];
}): void {
	const { screen, totalWidth, termHeight, matches, quickJumpQuery, quickJumpIdx, hitRegions } =
		options;
	const modalW = Math.min(totalWidth - 4, 76);
	const modalH = Math.min(termHeight - 4, Math.max(8, matches.length + 4));
	const startRow = Math.max(1, Math.floor((termHeight - modalH) / 2));
	const startCol = Math.max(2, Math.floor((totalWidth - modalW) / 2));
	const innerW = modalW - 2;

	const g = getGlyphs();
	const rows: string[] = [];
	rows.push(
		fillRow(
			` ${paint("JUMP", PALETTE.accent, PALETTE.bold)} ${paint(g.promptChevron, PALETTE.accent)} ${paint(quickJumpQuery || "type checkpoint id or keyword…", quickJumpQuery ? PALETTE.ink : PALETTE.inkMuted)}`,
			paint(`${matches.length} matches `, PALETTE.inkMuted),
			innerW,
		),
	);

	const maxRows = Math.max(1, modalH - 3);
	const clampedIdx = Math.max(0, Math.min(quickJumpIdx, Math.max(0, matches.length - 1)));
	const scrollStart = Math.max(
		0,
		Math.min(clampedIdx - maxRows + 1, Math.max(0, matches.length - maxRows)),
	);
	const visibleCount = Math.min(maxRows, matches.length - scrollStart);

	for (let i = 0; i < visibleCount; i++) {
		const realIdx = scrollStart + i;
		const c = matches[realIdx]!;
		const isSel = realIdx === clampedIdx;
		if (isSel) {
			const rowText = fillRow(` ${g.play} ${c.pinned ? g.star : " "} ${c.id}  ${c.title}`, "", innerW);
			rows.push(`${PALETTE.inverse}${PALETTE.bold}${rowText}${PALETTE.reset}`);
		} else {
			rows.push(
				fillRow(
					`   ${paint(c.pinned ? g.star : " ", PALETTE.accent)} ${paint(c.id, PALETTE.info)}  ${paint(c.title, PALETTE.ink)}`,
					"",
					innerW,
				),
			);
		}
		hitRegions.push({
			x: startCol + 1,
			y: startRow + 2 + i,
			width: innerW,
			height: 1,
			action: { type: "accept_quickjump", id: c.id },
		});
	}

	const box = renderBoxPane({
		title: "Checkpoint Quick-Jump (Ctrl+P)",
		rightLabel: "Enter jump · Esc close",
		width: modalW,
		height: modalH,
		focused: true,
		lines: rows,
	});

	for (let i = 0; i < box.length; i++) {
		const r = startRow + i;
		if (r >= 0 && r < screen.length) {
			screen[r] = compositeTuiLine(screen[r]!, box[i]!, startCol, modalW, totalWidth);
		}
	}
}

export function compositeThreadPickerModal(options: {
	screen: string[];
	totalWidth: number;
	termHeight: number;
	matches: readonly ThreadNode[];
	query: string;
	selectedIdx: number;
	hitRegions: HitRegion[];
}): void {
	const { screen, totalWidth, termHeight, matches, query, selectedIdx, hitRegions } = options;
	const modalW = Math.min(totalWidth - 4, 82);
	const modalH = Math.min(termHeight - 4, Math.max(7, Math.min(18, matches.length + 4)));
	const startRow = Math.max(1, Math.floor((termHeight - modalH) / 2));
	const startCol = Math.max(2, Math.floor((totalWidth - modalW) / 2));
	const innerW = modalW - 2;
	const g = getGlyphs();

	const rows: string[] = [];
	rows.push(
		fillRow(
			` ${paint("THREAD", PALETTE.accent, PALETTE.bold)} ${paint(g.promptChevron, PALETTE.accent)} ${paint(query || "fuzzy filter active & history threads…", query ? PALETTE.ink : PALETTE.inkMuted)}`,
			paint(`${matches.length} threads `, PALETTE.inkMuted),
			innerW,
		),
	);

	const maxRows = Math.max(1, modalH - 3);
	const clampedIdx = Math.max(0, Math.min(selectedIdx, Math.max(0, matches.length - 1)));
	const scrollStart = Math.max(
		0,
		Math.min(clampedIdx - maxRows + 1, Math.max(0, matches.length - maxRows)),
	);
	const visibleCount = Math.min(maxRows, matches.length - scrollStart);

	for (let i = 0; i < visibleCount; i++) {
		const realIdx = scrollStart + i;
		const t = matches[realIdx]!;
		const isSel = realIdx === clampedIdx;
		const kindIcon = t.kind === "main" ? "●" : t.kind === "fork" ? g.fork : g.diamond;
		const wtTag = t.worktreeBranch ? ` [wt:${t.worktreeBranch}]` : "";
		const statusRaw = t.resolved ? "history" : t.status === "blocked" ? "!blocked" : t.status;
		const statusColor =
			t.resolved
				? PALETTE.inkMuted
				: t.status === "blocked" || t.status === "error"
					? PALETTE.danger
					: t.status === "working"
						? PALETTE.accent
						: t.status === "done"
							? PALETTE.success
							: PALETTE.inkMuted;
		if (isSel) {
			const rowText = fillRow(
				` ${g.play} ${kindIcon} ${t.name}${wtTag}`,
				`${t.isCurrent ? "current · " : ""}${statusRaw} `,
				innerW,
			);
			rows.push(`${PALETTE.inverse}${PALETTE.bold}${rowText}${PALETTE.reset}`);
		} else {
			const left = `   ${paint(kindIcon, t.isCurrent ? PALETTE.accent : PALETTE.info)} ${paint(t.name, t.resolved ? PALETTE.inkMuted : PALETTE.ink)}${wtTag ? paint(wtTag, PALETTE.info) : ""}`;
			const right = `${t.isCurrent ? paint("current · ", PALETTE.accent) : ""}${paint(statusRaw, statusColor)} `;
			rows.push(fillRow(left, right, innerW));
		}
		hitRegions.push({
			x: startCol + 1,
			y: startRow + 2 + i,
			width: innerW,
			height: 1,
			action: { type: "accept_thread_picker", sessionPath: t.sessionPath },
		});
	}

	const box = renderBoxPane({
		title: "Switch / Reopen Thread (Ctrl+T)",
		rightLabel: "Enter focus/reopen · Esc close",
		width: modalW,
		height: modalH,
		focused: true,
		lines: rows,
	});

	for (let i = 0; i < box.length; i++) {
		const r = startRow + i;
		if (r >= 0 && r < screen.length) {
			screen[r] = compositeTuiLine(screen[r]!, box[i]!, startCol, modalW, totalWidth);
		}
	}
}

export function compositeForkModal(options: {
	screen: string[];
	totalWidth: number;
	termHeight: number;
	mode?: "create" | "rename" | "new-thread";
	worktree?: boolean;
	checkpoint?: Checkpoint;
	targetLabel?: string;
	forkName: string;
	baseDir?: string;
	activeField?: "name" | "dir" | "mode";
	dirMatches?: readonly string[];
	dirMatchIdx?: number;
	hitRegions: HitRegion[];
}): void {
	const {
		screen,
		totalWidth,
		termHeight,
		mode = "create",
		worktree = false,
		checkpoint,
		targetLabel,
		forkName,
		baseDir = "",
		activeField = "name",
		dirMatches = [],
		dirMatchIdx = 0,
		hitRegions,
	} = options;
	const modalW = Math.min(totalWidth - 4, 68);
	const innerW = modalW - 2;
	const isRename = mode === "rename";
	const isNewThread = mode === "new-thread";
	const g = getGlyphs();
	const defaultName = isRename
		? targetLabel || "Renamed fork"
		: isNewThread
			? worktree
				? "Worktree thread"
				: "New thread"
			: checkpoint
				? `Fork of ${checkpoint.title}`
				: "Forked conversation";

	const fieldPrefix = (label: string, focused: boolean) =>
		` ${paint(label.padEnd(4), focused ? PALETTE.accent : PALETTE.info, PALETTE.bold)} ${focused ? paint(g.promptChevron, PALETTE.accent) : " "} `;

	const rows: string[] = [];
	if (!isNewThread) {
		const sourceLabel = isRename
			? targetLabel || "Selected fork"
			: checkpoint
				? `${checkpoint.id} · ${checkpoint.title}`
				: "Current conversation";
		rows.push(
			fillRow(
				`${fieldPrefix(isRename ? "FORK" : "FROM", false)}${paint(sourceLabel, PALETTE.ink)}`,
				"",
				innerW,
			),
		);
	}
	rows.push(
		fillRow(
			`${fieldPrefix("NAME", isRename || activeField === "name")}${paint(forkName || defaultName, forkName ? PALETTE.ink : PALETTE.inkMuted)}`,
			"",
			innerW,
		),
	);
	if (isNewThread) {
		const dirFocused = activeField === "dir";
		rows.push(
			fillRow(
				`${fieldPrefix("DIR", dirFocused)}${paint(baseDir || "fuzzy filter directory…", baseDir ? PALETTE.ink : PALETTE.inkMuted)}`,
				dirFocused ? paint("Tab pick ", PALETTE.inkMuted) : "",
				innerW,
			),
		);
		if (dirFocused && dirMatches.length > 0) {
			const maxVisible = Math.min(6, dirMatches.length);
			const clamped = Math.max(0, Math.min(dirMatchIdx, dirMatches.length - 1));
			const start = Math.max(0, Math.min(clamped - maxVisible + 1, dirMatches.length - maxVisible));
			for (let i = 0; i < maxVisible; i++) {
				const realIdx = start + i;
				const item = dirMatches[realIdx]!;
				const isSel = realIdx === clamped;
				if (isSel) {
					const line = fillRow(`       ${g.play} ${item}`, "", innerW);
					rows.push(`${PALETTE.inverse}${PALETTE.bold}${line}${PALETTE.reset}`);
				} else {
					rows.push(fillRow(`         ${paint(item, PALETTE.inkMuted)}`, "", innerW));
				}
			}
		}
	}
	if (!isRename) {
		const modeFocused = activeField === "mode";
		rows.push(
			fillRow(
				`${fieldPrefix("MODE", modeFocused)}${worktree ? paint("Git worktree", PALETTE.success, PALETTE.bold) : paint("Same directory", PALETTE.ink)}`,
				paint("Tab ", PALETTE.inkMuted),
				innerW,
			),
		);
	}

	const modalH = Math.min(termHeight - 4, rows.length + 2);
	const startRow = Math.max(1, Math.floor((termHeight - modalH) / 2));
	const startCol = Math.max(2, Math.floor((totalWidth - modalW) / 2));

	const box = renderBoxPane({
		title: isRename
			? "Rename Fork (r)"
			: isNewThread
				? worktree
					? "New Worktree Thread (N)"
					: "New Thread (n)"
				: worktree
					? checkpoint
						? `Worktree Fork ${checkpoint.id} (F)`
						: "Worktree Fork (F)"
					: checkpoint
						? `Fork Checkpoint ${checkpoint.id} (f)`
						: "Fork Session (f)",
		rightLabel: isRename
			? "Enter · Esc"
			: isNewThread
				? "↑↓ field · Enter · Esc"
				: "Tab mode · Enter · Esc",
		width: modalW,
		height: modalH,
		focused: true,
		lines: rows,
	});

	hitRegions.push({
		x: startCol,
		y: startRow,
		width: modalW,
		height: modalH,
		action: { type: "close_modal" },
	});

	for (let i = 0; i < box.length; i++) {
		const r = startRow + i;
		if (r >= 0 && r < screen.length) {
			screen[r] = compositeTuiLine(screen[r]!, box[i]!, startCol, modalW, totalWidth);
		}
	}
}

export function compositeHelpModal(
	screen: string[],
	totalWidth: number,
	termHeight: number,
	hitRegions: HitRegion[],
	panelRects?: PanelContentRect[],
	helpScroll = 0,
): void {
	const g = getGlyphs();
	const wt = isWindowsTerminal();
	const modalW = Math.min(totalWidth - 4, 74);
	const newlineKeyLabel = wt ? "Ctrl+J · Ctrl+←/→ " : `Shift+${g.returnKey} · Ctrl+←/→`;
	const lines = [
		`  ${paint("PANES & VIM NAVIGATION", PALETTE.accent, PALETTE.bold)}`,
		`  ${paint("1 · 2 · 3 · 4   ", PALETTE.ink, PALETTE.bold)}${paint("Focus Threads / Checkpoints / Extensions / Output", PALETTE.inkMuted)}`,
		`  ${paint("j / k · g / G   ", PALETTE.ink, PALETTE.bold)}${paint("Move cursor in Transcript/Raw, browse [2], or scroll", PALETTE.inkMuted)}`,
		`  ${paint("Shift+J / K     ", PALETTE.ink, PALETTE.bold)}${paint("Scroll full page down / up (hold to keep scrolling)", PALETTE.inkMuted)}`,
		`  ${paint("[ / ] · h / l · r", PALETTE.ink, PALETTE.bold)}${paint("Switch sub-tabs (r toggles Raw untruncated transcript)", PALETTE.inkMuted)}`,
		`  ${paint("Shift+[ / ]     ", PALETTE.ink, PALETTE.bold)}${paint("Resize panel width (outer sidebar or Diff file list)", PALETTE.inkMuted)}`,
		`  ${paint("Diff: Enter/Esc ", PALETTE.ink, PALETTE.bold)}${paint("j/k choose file · Enter focus diff · Esc back to files · s scope", PALETTE.inkMuted)}`,
		`  ${paint("Context: c / f  ", PALETTE.ink, PALETTE.bold)}${paint("ncdu usage bars: j/k move · Enter open · Esc back · f Window/Used", PALETTE.inkMuted)}`,
		`  ${paint("n/N · f/F · m   ", PALETTE.ink, PALETTE.bold)}${paint(`Fresh thread (n/N wt) · Parallel fork (f/F wt) · Pin ${g.star} · Ctrl+P`, PALETTE.inkMuted)}`,
		`  ${paint("gt/gT · gp · gl ", PALETTE.ink, PALETTE.bold)}${paint("Next/prev · Parent · Last thread · gn/gN new · gf/gF fork", PALETTE.inkMuted)}`,
		`  ${paint("ga · Ctrl+T     ", PALETTE.ink, PALETTE.bold)}${paint("Jump to !blocked/done thread · Fuzzy Thread Picker (Active+History)", PALETTE.inkMuted)}`,
		`  ${paint("x/X · H · u     ", PALETTE.ink, PALETTE.bold)}${paint("[1] Threads: resolve & park · bulk resolve · History · unresolve", PALETTE.inkMuted)}`,
		"",
		`  ${paint("COLLAPSIBLE PANELS & ZEN MODE", PALETTE.accent, PALETTE.bold)}`,
		`  ${paint("b / Ctrl+B      ", PALETTE.ink, PALETTE.bold)}${paint("Collapse / expand [3] Skills, Plugins & MCP (auto-refreshes)", PALETTE.inkMuted)}`,
		`  ${paint("z / Ctrl+\\      ", PALETTE.ink, PALETTE.bold)}${paint("Zen mode: hide entire sidebar (looks like open-tui)", PALETTE.inkMuted)}`,
		`  ${paint("Q / Alt+L       ", PALETTE.ink, PALETTE.bold)}${paint("Disable LazyPi overlay & view Pi TUI (/lazypi on/off)", PALETTE.inkMuted)}`,
		`  ${paint("Space · Enter   ", PALETTE.ink, PALETTE.bold)}${paint("[3] Skills & MCP: Space cycle/toggle · A all skills off/on · Enter read/tools · t scope", PALETTE.inkMuted)}`,
		"",
		`  ${paint("PROMPT & FUZZY COMMANDS", PALETTE.accent, PALETTE.bold)}`,
		`  ${paint("i / Esc         ", PALETTE.ink, PALETTE.bold)}${paint("Focus bottom prompt / return to NAV mode", PALETTE.inkMuted)}`,
		`  ${paint(newlineKeyLabel, PALETTE.ink, PALETTE.bold)}${paint("Newline (auto-grows box) · Skip words · Ctrl+Bksp delete word", PALETTE.inkMuted)}`,
		`  ${paint("/neo            ", PALETTE.ink, PALETTE.bold)}${paint("Fuzzy match commands & models (/model gemini-4-neon)", PALETTE.inkMuted)}`,
		`  ${paint("/presets · @    ", PALETTE.ink, PALETTE.bold)}${paint("Subagent presets · Fuzzy-tag @subagents, @skill:name & @files", PALETTE.inkMuted)}`,
		`  ${paint("@c05 · Mouse    ", PALETTE.ink, PALETTE.bold)}${paint("Reference checkpoint · Click panes/tabs/rows & wheel", PALETTE.inkMuted)}`,
	];
	const modalH = Math.max(6, Math.min(termHeight - 4, lines.length + 2));
	const bodyH = Math.max(1, modalH - 2);
	const maxScroll = Math.max(0, lines.length - bodyH);
	const safeScroll = Math.max(0, Math.min(helpScroll, maxScroll));
	const visibleLines = maxScroll > 0 ? lines.slice(safeScroll, safeScroll + bodyH) : lines;
	const startRow = Math.max(1, Math.floor((termHeight - modalH) / 2));
	const startCol = Math.max(2, Math.floor((totalWidth - modalW) / 2));

	const box = renderBoxPane({
		title: "LazyPi Keybindings & Mouse Controls",
		rightLabel: maxScroll > 0 ? "j/k scroll · Esc / ? close" : "Esc / ? close",
		width: modalW,
		height: modalH,
		focused: true,
		lines: visibleLines,
	});

	hitRegions.push({
		x: startCol,
		y: startRow,
		width: modalW,
		height: modalH,
		action: { type: "close_modal" },
	});
	panelRects?.push({
		id: "modal-help",
		x: startCol + 1,
		y: startRow + 1,
		width: Math.max(1, modalW - 2),
		height: Math.max(1, modalH - 2),
	});

	for (let i = 0; i < box.length; i++) {
		const r = startRow + i;
		if (r >= 0 && r < screen.length) {
			screen[r] = compositeTuiLine(screen[r]!, box[i]!, startCol, modalW, totalWidth);
		}
	}
}
