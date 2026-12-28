import { compositeTuiLine, type Component, truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import { PALETTE, fillRow, formatRelativeAge, padRight, paint, paintSelectedRow, renderBoxPane, renderInputText, wrapPlain } from "./ansi.ts";
import type { PanelContentRect } from "./mouse.ts";
import { getGlyphs, isWindowsTerminal } from "./terminal.ts";
import type {
	Checkpoint,
	CheckpointFilter,
	ExtensionsTab,
	FuzzyCommandSuggestion,
	HitRegion,
	InputFocus,
	OutputTab,
	ThreadNode,
} from "./types.ts";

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
		Math.min(totalWidth - 4, Math.max(88, Math.floor(totalWidth * 0.84))),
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
	let sliced = false;
	if (trimmed.length > maxInnerH) {
		sliced = true;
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
	const startCol = Math.max(2, Math.floor((totalWidth - modalW) / 2));

	const box = renderBoxPane({
		title: `Pi · ${submenu.title}`,
		rightLabel: "Esc",
		bottomRight: sliced ? paint("↑↓ scroll", PALETTE.inkMuted) : undefined,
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
	autoRecall?: boolean;
	hitRegions: HitRegion[];
}): void {
	const { screen, totalWidth, promptStartY, items, selIdx, rawQuery, autoRecall, hitRegions } = options;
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
				? "model"
				: item.kind === "skill"
					? "skill"
					: item.kind === "preset"
						? "agent"
						: item.kind === "recall"
							? "recl "
							: item.kind === "thread"
								? "thrd "
								: item.kind === "checkpoint"
									? "ckpt "
									: item.kind === "dir"
										? "dir  "
										: item.kind === "file"
											? "file "
											: "cmd  ";
		const cleanDesc = item.description.replace(/\s+/g, " ").trim();

		if (isSel) {
			const labelHl = highlightQueryChars(item.label, rawQuery, true);
			const leftPlain = `  ${kindText}  ${labelHl}`;
			const leftW = visibleWidth(leftPlain);
			// Always preserve the full skill/command/file name on the left; truncate description to fit remaining space
			const descBudget = innerW - leftW - 3;
			const rightPlain =
				cleanDesc && descBudget >= 8
					? `${truncateToWidth(cleanDesc, descBudget, "…")} `
					: "";
			const rowText = rightPlain ? fillRow(leftPlain, rightPlain, innerW) : padRight(leftPlain, innerW);
			rows.push(paintSelectedRow(rowText));
		} else {
			const kindTag =
				item.kind === "model"
					? paint(kindText, PALETTE.accent, PALETTE.bold)
					: item.kind === "skill"
						? paint(kindText, PALETTE.accent, PALETTE.bold)
						: item.kind === "preset"
							? paint(kindText, PALETTE.magenta, PALETTE.bold)
							: item.kind === "recall"
								? paint(kindText, PALETTE.accent, PALETTE.bold)
								: item.kind === "thread"
									? paint(kindText, PALETTE.info, PALETTE.bold)
									: item.kind === "checkpoint"
										? paint(kindText, PALETTE.info)
										: item.kind === "dir"
											? paint(kindText, PALETTE.info, PALETTE.bold)
											: item.kind === "file"
												? paint(kindText, PALETTE.success)
												: paint(kindText, PALETTE.inkMuted);
			const labelHl = highlightQueryChars(item.label, rawQuery, false);
			const left = `  ${kindTag}  ${labelHl}`;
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
	const isAtThreadPopup =
		/^@(?:thread|t|recall):/i.test(rawQuery) ||
		items.some((i) => i.kind === "thread" || i.kind === "recall");
	const isRecallActive =
		isAtThreadPopup &&
		(/^@recall:/i.test(rawQuery) ||
			items.some((i) => i.kind === "recall") ||
			Boolean(autoRecall));
	const isAtRefPopup =
		rawQuery.startsWith("@") ||
		items.some(
			(i) =>
				i.kind === "file" ||
				i.kind === "dir" ||
				i.kind === "checkpoint" ||
				i.kind === "preset" ||
				i.kind === "thread" ||
				i.kind === "recall" ||
				(i.kind === "skill" && i.value.startsWith("@")),
		);
	const countLabel =
		items.length > maxVisible ? `${clampedSel + 1}/${items.length}` : `${items.length}`;
	const recallPill = isAtThreadPopup
		? isRecallActive
			? paint("Ctrl+R @recall:ON", PALETTE.accent, PALETTE.bold)
			: paint("Ctrl+R @recall:off", PALETTE.inkMuted)
		: "";
	const metaRight = paint(`${countLabel} · Tab · Esc`, PALETTE.inkMuted);
	const rightRich = isAtThreadPopup
		? `${recallPill} ${paint("·", PALETTE.border)} ${metaRight}`
		: undefined;
	const box = renderBoxPane({
		title: isAtSkillOnly
			? "@ Skill"
			: isAtThreadPopup
				? isRecallActive
					? "@ Recall Thread"
					: "@ Thread"
				: isAtRefPopup
					? "@ Reference"
					: "Commands",
		rightLabel: isAtThreadPopup ? undefined : `${countLabel} · Tab · Esc`,
		rightRich,
		width: popWidth,
		height: popHeight,
		focused: true,
		lines: rows,
	});
	if (isAtThreadPopup && rightRich) {
		// renderBoxPane wraps rightRich as ` ${rightRich} ╮`, so rightRich starts at popWidth - 2 - visibleWidth(rightRich)
		const pillW = visibleWidth(recallPill);
		const fullRightW = visibleWidth(rightRich);
		const pillX = Math.max(startCol + 1, startCol + popWidth - 2 - fullRightW);
		hitRegions.push({
			x: pillX,
			y: startRow,
			width: pillW,
			height: 1,
			action: { type: "toggle_autocomplete_recall" },
		});
	}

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
	cursorVisible?: boolean;
	hitRegions: HitRegion[];
}): void {
	const {
		screen,
		totalWidth,
		termHeight,
		matches,
		quickJumpQuery,
		quickJumpIdx,
		cursorVisible = true,
		hitRegions,
	} = options;
	const modalW = Math.min(totalWidth - 4, 76);
	const modalH = Math.min(termHeight - 4, Math.max(8, matches.length + 5));
	const startRow = Math.max(1, Math.floor((termHeight - modalH) / 2));
	const startCol = Math.max(2, Math.floor((totalWidth - modalW) / 2));
	const innerW = modalW - 2;

	// Outside click closes modal; inside click defaults to noop unless on a row
	hitRegions.push(
		{ x: 0, y: 0, width: totalWidth, height: termHeight, action: { type: "close_modal" } },
		{ x: startCol, y: startRow, width: modalW, height: modalH, action: { type: "noop" } },
	);

	const g = getGlyphs();
	const now = Date.now();
	const maxRows = Math.max(1, modalH - 4);
	const clampedIdx = Math.max(0, Math.min(quickJumpIdx, Math.max(0, matches.length - 1)));
	const matchCounter = matches.length > 0 ? `${clampedIdx + 1}/${matches.length} ` : "0 ";
	const rows: string[] = [];
	rows.push(
		fillRow(
			` ${paint(g.promptChevron, PALETTE.accent, PALETTE.bold)} ${renderInputText(quickJumpQuery, "Search checkpoints…", true, cursorVisible)}`,
			paint(matchCounter, PALETTE.inkMuted),
			innerW,
		),
	);
	rows.push(paint("─".repeat(innerW), PALETTE.border));
	const scrollStart = Math.max(
		0,
		Math.min(clampedIdx - maxRows + 1, Math.max(0, matches.length - maxRows)),
	);
	const visibleCount = Math.min(maxRows, matches.length - scrollStart);

	if (matches.length === 0) {
		rows.push(padRight(`  ${paint("No matching checkpoints", PALETTE.inkMuted)}`, innerW));
	}

	for (let i = 0; i < visibleCount; i++) {
		const realIdx = scrollStart + i;
		const c = matches[realIdx]!;
		const isSel = realIdx === clampedIdx;
		const age = formatRelativeAge(c.createdAt, now);
		const titleHl = highlightQueryChars(c.title, quickJumpQuery, isSel);
		if (isSel) {
			const rowText = fillRow(` ${c.pinned ? g.star : " "} ${c.id}  ${titleHl}`, `${age} `, innerW);
			rows.push(paintSelectedRow(rowText));
		} else {
			rows.push(
				fillRow(
					` ${paint(c.pinned ? g.star : " ", PALETTE.accent)} ${paint(c.id, PALETTE.info)}  ${titleHl}`,
					paint(`${age} `, PALETTE.inkMuted),
					innerW,
				),
			);
		}
		hitRegions.push({
			x: startCol + 1,
			y: startRow + 3 + i,
			width: innerW,
			height: 1,
			action: { type: "accept_quickjump", id: c.id },
		});
	}

	const box = renderBoxPane({
		title: "Jump to Checkpoint (Ctrl+P)",
		rightLabel: "Enter · Esc",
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
	cursorVisible?: boolean;
	hitRegions: HitRegion[];
}): void {
	const {
		screen,
		totalWidth,
		termHeight,
		matches,
		query,
		selectedIdx,
		cursorVisible = true,
		hitRegions,
	} = options;
	const modalW = Math.min(totalWidth - 4, 76);
	const modalH = Math.min(termHeight - 4, Math.max(8, Math.min(19, matches.length + 5)));
	const startRow = Math.max(1, Math.floor((termHeight - modalH) / 2));
	const startCol = Math.max(2, Math.floor((totalWidth - modalW) / 2));
	const innerW = modalW - 2;
	const g = getGlyphs();

	hitRegions.push(
		{ x: 0, y: 0, width: totalWidth, height: termHeight, action: { type: "close_modal" } },
		{ x: startCol, y: startRow, width: modalW, height: modalH, action: { type: "noop" } },
	);

	const maxRows = Math.max(1, modalH - 4);
	const clampedIdx = Math.max(0, Math.min(selectedIdx, Math.max(0, matches.length - 1)));
	const matchCounter = matches.length > 0 ? `${clampedIdx + 1}/${matches.length} ` : "0 ";
	const rows: string[] = [];
	rows.push(
		fillRow(
			` ${paint(g.promptChevron, PALETTE.accent, PALETTE.bold)} ${renderInputText(query, "Search threads…", true, cursorVisible)}`,
			paint(matchCounter, PALETTE.inkMuted),
			innerW,
		),
	);
	rows.push(paint("─".repeat(innerW), PALETTE.border));
	const scrollStart = Math.max(
		0,
		Math.min(clampedIdx - maxRows + 1, Math.max(0, matches.length - maxRows)),
	);
	const visibleCount = Math.min(maxRows, matches.length - scrollStart);

	if (matches.length === 0) {
		rows.push(padRight(`  ${paint("No matching threads", PALETTE.inkMuted)}`, innerW));
	}

	for (let i = 0; i < visibleCount; i++) {
		const realIdx = scrollStart + i;
		const t = matches[realIdx]!;
		const isSel = realIdx === clampedIdx;
		const kindIcon = t.kind === "main" ? "●" : t.kind === "fork" ? g.fork : g.diamond;
		const projTag = t.projectName ? `[${t.projectName}] ` : "";
		const wtTag = t.worktreeBranch ? ` · ${t.worktreeBranch}` : "";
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
		const nameHl = t.resolved && !isSel
			? paint(t.name, PALETTE.inkMuted)
			: highlightQueryChars(t.name, query, isSel);
		if (isSel) {
			const rowText = fillRow(
				`  ${kindIcon} ${projTag}${nameHl}${wtTag}`,
				`${t.isCurrent ? "current · " : ""}${statusRaw} `,
				innerW,
			);
			rows.push(paintSelectedRow(rowText));
		} else {
			const left = `  ${paint(kindIcon, t.isCurrent ? PALETTE.accent : PALETTE.info)} ${projTag ? paint(projTag, PALETTE.inkMuted) : ""}${nameHl}${wtTag ? paint(wtTag, PALETTE.info) : ""}`;
			const right = `${t.isCurrent ? paint("current · ", PALETTE.accent) : ""}${paint(statusRaw, statusColor)} `;
			rows.push(fillRow(left, right, innerW));
		}
		hitRegions.push({
			x: startCol + 1,
			y: startRow + 3 + i,
			width: innerW,
			height: 1,
			action: { type: "accept_thread_picker", sessionPath: t.sessionPath },
		});
	}

	const box = renderBoxPane({
		title: "Threads (Ctrl+T)",
		rightLabel: "Enter · Esc",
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
		screen,
		totalWidth,
		termHeight,
		mode = "create",
		isThread = false,
		worktree = false,
		checkpoint,
		targetLabel,
		forkName,
		baseDir = "",
		activeField = "name",
		dirMatches = [],
		dirMatchIdx = 0,
		cursorVisible = true,
		hitRegions,
	} = options;
	const modalW = Math.min(totalWidth - 4, 72);
	const innerW = modalW - 2;
	const isRename = mode === "rename";
	const isNewThread = mode === "new-thread";
	const g = getGlyphs();
	const defaultName = isRename
		? targetLabel || (isThread ? "Renamed thread" : "Renamed fork")
		: isNewThread
			? worktree
				? "Worktree thread"
				: "New thread"
			: checkpoint
				? `Fork of ${checkpoint.title}`
				: "Forked conversation";

	const fieldPrefix = (label: string, focused: boolean) =>
		focused
			? ` ${paint(g.play, PALETTE.accent, PALETTE.bold)} ${paint(label.padEnd(5), PALETTE.accent, PALETTE.bold)} `
			: `   ${paint(label.padEnd(5), PALETTE.inkMuted)} `;

	const rows: string[] = [];
	const deferredHits: Array<{
		rowOffset: number;
		colOffset?: number;
		width?: number;
		action: HitRegion["action"];
	}> = [];

	if (!isNewThread) {
		const sourceLabel = isRename
			? targetLabel || (isThread ? "Selected thread" : "Selected fork")
			: checkpoint
				? `${checkpoint.id} · ${checkpoint.title}`
				: "Current conversation";
		const renameFieldLabel = isThread ? "Thread" : "Fork";
		rows.push(
			fillRow(
				`   ${paint((isRename ? renameFieldLabel : "From").padEnd(6), PALETTE.inkMuted)} ${paint(sourceLabel, PALETTE.inkMuted)}`,
				"",
				innerW,
			),
		);
		rows.push(paint("─".repeat(innerW), PALETTE.border));
	}

	const nameFocused = isRename || activeField === "name";
	deferredHits.push({
		rowOffset: rows.length,
		action: { type: "focus_fork_field", field: "name" },
	});
	rows.push(
		fillRow(
			`${fieldPrefix("Name", nameFocused)}${renderInputText(forkName, defaultName, nameFocused, cursorVisible)}`,
			"",
			innerW,
		),
	);

	if (isNewThread) {
		const dirFocused = activeField === "dir";
		deferredHits.push({
			rowOffset: rows.length,
			action: { type: "focus_fork_field", field: "dir" },
		});
		rows.push(
			fillRow(
				`${fieldPrefix("Dir", dirFocused)}${renderInputText(baseDir, "Search directory…", dirFocused, cursorVisible)}`,
				dirFocused && dirMatches.length > 0 ? paint("Tab complete ", PALETTE.inkMuted) : "",
				innerW,
			),
		);
		if (dirFocused && dirMatches.length > 0) {
			rows.push(paint("─".repeat(innerW), PALETTE.border));
			const maxVisible = Math.min(6, dirMatches.length);
			const clamped = Math.max(0, Math.min(dirMatchIdx, dirMatches.length - 1));
			const start = Math.max(0, Math.min(clamped - maxVisible + 1, dirMatches.length - maxVisible));
			for (let i = 0; i < maxVisible; i++) {
				const realIdx = start + i;
				const item = dirMatches[realIdx]!;
				const isSel = realIdx === clamped;
				deferredHits.push({
					rowOffset: rows.length,
					action: { type: "select_fork_dir", index: realIdx },
				});
				if (isSel) {
					const line = fillRow(`         ${item}`, "", innerW);
					rows.push(paintSelectedRow(line));
				} else {
					rows.push(fillRow(`         ${paint(item, PALETTE.inkMuted)}`, "", innerW));
				}
			}
		}
	}

	if (!isRename) {
		const modeFocused = activeField === "mode";
		const sameRaw = " Same dir ";
		const wtRaw = " Worktree ";
		const samePill = !worktree
			? `${PALETTE.inverse}${PALETTE.bold}${sameRaw}${PALETTE.reset}`
			: paint(sameRaw, PALETTE.inkMuted);
		const wtPill = worktree
			? `${PALETTE.inverse}${PALETTE.bold}${wtRaw}${PALETTE.reset}`
			: paint(wtRaw, PALETTE.inkMuted);
		const modeRowOffset = rows.length;
		deferredHits.push(
			{
				rowOffset: modeRowOffset,
				action: { type: "focus_fork_field", field: "mode" },
			},
			{
				rowOffset: modeRowOffset,
				colOffset: 9,
				width: sameRaw.length,
				action: { type: "set_fork_worktree", worktree: false },
			},
			{
				rowOffset: modeRowOffset,
				colOffset: 9 + sameRaw.length + 1,
				width: wtRaw.length,
				action: { type: "set_fork_worktree", worktree: true },
			},
		);
		rows.push(
			fillRow(
				`${fieldPrefix("Mode", modeFocused)}${samePill} ${wtPill}`,
				modeFocused ? paint("Tab toggle ", PALETTE.inkMuted) : "",
				innerW,
			),
		);
	}

	const modalH = Math.min(termHeight - 4, rows.length + 2);
	const startRow = Math.max(1, Math.floor((termHeight - modalH) / 2));
	const startCol = Math.max(2, Math.floor((totalWidth - modalW) / 2));

	const box = renderBoxPane({
		title: isRename
			? isThread
				? "Rename Thread (r)"
				: "Rename Fork (r)"
			: isNewThread
				? worktree
					? "New Worktree Thread (N)"
					: "New Thread (n)"
				: worktree
					? checkpoint
						? `Worktree Fork ${checkpoint.id} (N)`
						: "Worktree Fork (N)"
					: checkpoint
						? `Fork Checkpoint ${checkpoint.id} (n)`
						: "Fork Session (n)",
		rightLabel: isRename
			? "Enter · Esc"
			: isNewThread
				? "↑↓ field · Tab mode · Enter"
				: "Tab mode · Enter · Esc",
		width: modalW,
		height: modalH,
		focused: true,
		lines: rows,
	});

	// Outside click closes modal; clicks inside select fields/options instead of dismissing
	hitRegions.push(
		{ x: 0, y: 0, width: totalWidth, height: termHeight, action: { type: "close_modal" } },
		{ x: startCol, y: startRow, width: modalW, height: modalH, action: { type: "noop" } },
	);
	const bodyH = Math.max(0, modalH - 2);
	for (const h of deferredHits) {
		if (h.rowOffset >= bodyH) continue;
		hitRegions.push({
			x: startCol + 1 + (h.colOffset ?? 0),
			y: startRow + 1 + h.rowOffset,
			width: h.width ?? innerW,
			height: 1,
			action: h.action,
		});
	}

	for (let i = 0; i < box.length; i++) {
		const r = startRow + i;
		if (r >= 0 && r < screen.length) {
			screen[r] = compositeTuiLine(screen[r]!, box[i]!, startCol, modalW, totalWidth);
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
	const innerW = modalW - 2;
	const keyColW = 21;
	const descW = Math.max(12, innerW - keyColW - 3);
	const focus = context?.activeFocus ?? "output";
	const outputTab = context?.outputTab ?? "transcript";
	const extTab = context?.extensionsTab ?? "skills";
	const ckptFilter = context?.ckptFilter ?? "all";
	const hasThreads = context?.hasThreadTree ?? true;

	const newlineKey = wt ? "Ctrl+J" : `Shift+${g.returnKey}`;
	const followUpKey = wt ? "Ctrl+Enter" : "Alt+Enter";
	const heading = (title: string) => `  ${paint(title, PALETTE.accent, PALETTE.bold)}`;
	const divider = () => paint("─".repeat(innerW), PALETTE.border);

	interface HelpSection {
		title?: string;
		rows: Array<[string, string]>;
	}

	let contextLabel = "Workspace";
	let contextSection: HelpSection;

	if (focus === "session" && hasThreads) {
		contextLabel = "[1] Threads";
		contextSection = {
			rows: [
				["j / k · g / G", "Browse threads (live-previews [2] and [4])"],
				["Shift+J/K · PgUp/Dn", "Scroll page down / up (Ctrl+D / Ctrl+U half-page)"],
				["Enter", "Focus live thread, reopen parked thread, or fold project"],
				["i", "Send a prompt directly to the highlighted thread"],
				["Space · h / l", "Collapse/expand project or children · switch Global / Project / History"],
				["n / N", "New fresh thread (same dir / Git worktree)"],
				["x / X", "Resolve & park thread · bulk-resolve completed children"],
				["H / u", "Toggle History view · unresolve & reopen thread"],
				["r", "Rename selected thread"],
			],
		};
	} else if (focus === "checkpoints") {
		const isForks = ckptFilter === "forks";
		contextLabel = isForks ? "[2] Forks" : "[2] Checkpoints";
		contextSection = isForks
			? {
					rows: [
						["j / k · g / G", "Browse fork tree (previews in [4])"],
						["Enter", "Switch to selected fork"],
						["r", "Rename selected fork"],
						["n / N", "Parallel fork / Git worktree fork"],
						["h / l · [ / ]", "Switch tab (Checkpoints / Code / Pin / Forks)"],
					],
				}
			: {
					rows: [
						["j / k · g / G", "Select checkpoint (G jumps to latest & follows live)"],
						["Enter", "Focus [4] Output for selected checkpoint"],
						["h / l · [ / ]", "Switch filter (Checkpoints / Code / Pin / Forks)"],
						["m", `Pin or unpin checkpoint (${g.star})`],
						["n / N", "Parallel fork / Git worktree fork from checkpoint"],
						["Ctrl+P", "Fuzzy jump to checkpoint"],
					],
				};
	} else if (focus === "extensions") {
		const tabName = extTab === "skills" ? "Skills" : extTab === "plugins" ? "Plugins" : "MCP";
		contextLabel = `[3] ${tabName}`;
		const extraRows: Array<[string, string]> =
			extTab === "skills"
				? [
						["Space", "Cycle skill state (enabled / model-off / disabled)"],
						["Enter", "Read SKILL.md inspector (j/k scroll · Esc back)"],
						["c / C", "Collapse/expand skill group (or Space/Enter on header) · fold all"],
						["A · a / n", "Toggle all skills off/on · enable all / disable all"],
						["s / t / u", "Sort (Group / A-Z) · scope (Global / Project) · unset override"],
					]
				: extTab === "mcp"
					? [
							["Space / Tab", "Toggle MCP server enabled / disabled"],
							["Enter", "Inspect server tools (Space toggle · Esc back)"],
							["e / t", "Cycle exposure (codemode / deferred / direct) · scope"],
							["a / n", "Enable all / disable all MCP servers"],
						]
					: [
							["Space / Enter", "Toggle plugin enabled / disabled"],
							["a / n", "Enable all / disable all plugins"],
						];
		contextSection = {
			rows: [
				["j / k · g / G", "Move cursor · Ctrl+D / Ctrl+U page"],
				["h / l · [ / ]", "Switch tab (Skills / Plugins / MCP)"],
				["/", "Live filter list (Esc clears)"],
				...extraRows,
			],
		};
	} else if (focus === "output" && outputTab === "diff") {
		contextLabel = "[4] Diff";
		contextSection = {
			rows: [
				["j / k · n / p", "Select changed file (or scroll diff when focused)"],
				["Enter / Esc", "Focus diff viewer / return to file list"],
				["Shift+J / K", "Scroll full page down / up (Ctrl+D / Ctrl+U half)"],
				["s", "Toggle diff scope (All Session / Checkpoint)"],
				["{ / } · Shift+[ / ]", "Resize diff file list width"],
				["y", "Copy active diff"],
				["d · h / l", "Back to Transcript · switch [4] sub-tab"],
			],
		};
	} else if (focus === "output" && outputTab === "context") {
		contextLabel = "[4] Context";
		contextSection = {
			rows: [
				["j / k · g / G", "Select context usage bar"],
				["Enter / Space", "Drill into selected group"],
				["Esc / Bksp", "Zoom out to parent level"],
				["f", "Toggle Window vs Used percentage scale"],
				["c / d / r", "Switch to Transcript / Diff / Raw"],
				["h / l · [ / ]", "Switch [4] sub-tab"],
			],
		};
	} else if (focus === "prompt") {
		contextLabel = "Prompt";
		contextSection = {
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
	} else {
		const outName =
			outputTab === "raw"
				? "Raw"
				: outputTab === "tools"
					? "Tools"
					: outputTab === "thinking"
						? "Thinking"
						: "Transcript";
		contextLabel = `[4] ${outName}`;
		contextSection = {
			rows: [
				["j / k · g / G", "Move cursor or scroll · jump to top / bottom"],
				["Shift+J / K", "Scroll full page down / up (Ctrl+D / Ctrl+U half)"],
				["h / l · [ / ]", "Switch tab (Transcript / Diff / Tools / Thinking / Context / Raw)"],
				["r / d / c", "Toggle Raw / Diff / Context tab"],
				...(outputTab === "transcript"
					? ([
							["Space / Enter", "Expand or collapse focused tool call (or jump to tool)"],
							["e", "Expand or collapse all tool calls in checkpoint"],
						] as Array<[string, string]>)
					: outputTab === "tools"
						? ([["Space / Enter", "Expand or collapse tool outputs"]] as Array<[string, string]>)
						: []),
				["y", "Copy active output or mouse selection"],
			],
		};
	}

	const sections: HelpSection[] = [contextSection];

	if (hasThreads) {
		sections.push({
			title: "Thread Chords (Anywhere in NAV)",
			rows: [
				["gt / gT", "Next / previous active thread"],
				["gp / gl", "Jump to parent / last-visited thread"],
				["ga / Ctrl+G", "Jump to next !blocked or done thread"],
				["gH", "Toggle History view in [1] Threads"],
				["gn / gN", "New fresh thread / Git worktree thread"],
				["Ctrl+T", "Fuzzy Thread Switcher (Global & History)"],
			],
		});
	}

	sections.push({
		title: "Global Navigation & Layout",
		rows: [
			["1 · 2 · 3 · 4", hasThreads ? "Focus Threads / Checkpoints / Extensions / Output" : "Focus Status / Checkpoints / Extensions / Output"],
			["Tab / Shift+Tab", "Cycle focus across panes"],
			["i / a / o · /", "Focus Prompt box · start slash command"],
			["Ctrl+P", "Jump to Checkpoint"],
			["{ / } · Shift+[ / ]", "Resize sidebar or diff file list width"],
			["z / q / Ctrl+\\", "Toggle Zen mode (hide sidebar)"],
			["Q / Alt+L", "Disable LazyPi overlay (native Pi TUI)"],
			["R", "Refresh skills, plugins, git, threads & checkpoints"],
			["Ctrl+C / Ctrl+D", "Abort streaming or clear prompt (2x exits) · Exit idle"],
		],
	});

	if (focus !== "prompt") {
		sections.push({
			title: "Prompt & Fuzzy Commands",
			rows: [
				["i / Esc", "Focus prompt box / return to NAV mode"],
				[`${newlineKey} · ${followUpKey}`, "Insert newline · queue follow-up while streaming"],
				["Ctrl+←/→ · ^W", "Skip words · Ctrl+Bksp / Ctrl+W delete word"],
				["/command · @tag", "Fuzzy /commands, /model, /presets · @presets, @skills, @files"],
				["!cmd / !!cmd", "Run shell command (!! excluded from context)"],
				["Mouse", "Click panes, tabs, rows · drag select · wheel scroll"],
			],
		});
	}

	const lines: string[] = [];
	const contIndent = " ".repeat(2 + keyColW);
	for (let sIdx = 0; sIdx < sections.length; sIdx++) {
		const sec = sections[sIdx]!;
		if (sIdx > 0) {
			lines.push("");
			lines.push(divider());
		}
		if (sec.title) lines.push(heading(sec.title));
		for (const [k, d] of sec.rows) {
			const wrapped = wrapPlain(d, descW);
			lines.push(
				`  ${paint(k.padEnd(keyColW), PALETTE.ink, PALETTE.bold)}${paint(wrapped[0] ?? "", PALETTE.inkMuted)}`,
			);
			for (let wIdx = 1; wIdx < wrapped.length; wIdx++) {
				lines.push(`${contIndent}${paint(wrapped[wIdx]!, PALETTE.inkMuted)}`);
			}
		}
	}

	const modalH = Math.max(8, Math.min(termHeight - 4, lines.length + 2));
	const bodyH = Math.max(1, modalH - 2);
	const maxScroll = Math.max(0, lines.length - bodyH);
	const safeScroll = Math.max(0, Math.min(helpScroll, maxScroll));
	const visibleLines = maxScroll > 0 ? lines.slice(safeScroll, safeScroll + bodyH) : lines;
	const startRow = Math.max(1, Math.floor((termHeight - modalH) / 2));
	const startCol = Math.max(2, Math.floor((totalWidth - modalW) / 2));

	const scrollPct =
		maxScroll > 0 ? `${Math.round((safeScroll / maxScroll) * 100)}%` : undefined;
	const box = renderBoxPane({
		title: `Keybindings · ${contextLabel}`,
		rightLabel: maxScroll > 0 ? "j/k scroll · Esc" : "Esc / ?",
		bottomRight: scrollPct ? paint(scrollPct, PALETTE.accent) : undefined,
		width: modalW,
		height: modalH,
		focused: true,
		lines: visibleLines,
	});

	hitRegions.push(
		{ x: 0, y: 0, width: totalWidth, height: termHeight, action: { type: "close_modal" } },
		{ x: startCol, y: startRow, width: modalW, height: modalH, action: { type: "noop" } },
	);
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
	return { maxScroll };
}
