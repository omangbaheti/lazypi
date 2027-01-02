import { basename, join, resolve } from "node:path";
import { isKeyRelease, matchesKey, visibleWidth } from "@earendil-works/pi-tui";
import {
	joinColumns,
	padRight,
	paint,
	paintSelectedRow,
	PALETTE,
	renderBoxPane,
	renderInputText,
	sanitizeTerminalLine,
	stripForcedBg,
	wrapPlain,
} from "./ansi.ts";
import { getVerticalScrollCounts } from "./key-match.ts";
import {
	commentCard,
	createCard,
	loadKanbanBoard,
	moveCard,
	type OrgKanbanBoard,
	type OrgKanbanCard,
	type OrgKanbanOptions,
	type OrgPriority,
	updateCard,
} from "./org-kanban.ts";
import { getGlyphs } from "./terminal.ts";
import {
	HitRegistry,
	clampIndex,
	createTextFieldState,
	ensureScrollVisible,
	fitCell,
	handleTextFieldKey,
	type RectHitRegion,
	type TextFieldState,
} from "./ui-kit.ts";

export type OrgKanbanHitAction =
	| { type: "select_column"; columnIndex: number }
	| { type: "select_card"; columnIndex: number; cardIndex: number; cardId: string };

export type OrgKanbanHitRegion = RectHitRegion<OrgKanbanHitAction>;
export type KanbanInputMode = "none" | "filter" | "add" | "comment";

const PRIORITY_CYCLE: Array<OrgPriority | null> = ["A", "B", "C", null];
const MIN_MULTI_COL_WIDTH = 16;
const MAX_VISIBLE_COLS = 5;
const cleanText = (text: string): string => stripForcedBg(sanitizeTerminalLine(text));

function fuzzyMatch(query: string, text: string): boolean {
	const q = query.trim().toLowerCase();
	if (!q) return true;
	const hay = text.toLowerCase();
	if (hay.includes(q)) return true;
	let qi = 0;
	for (let i = 0; i < hay.length && qi < q.length; i++) {
		if (hay[i] === q[qi]) qi++;
	}
	return qi === q.length;
}

export class OrgKanbanController {
	public board: OrgKanbanBoard;
	public readonly options: OrgKanbanOptions;
	public selectedColumnIndex = 0;
	public selectedCardByColumn = new Map<number, number>();
	public scrollOffsetByColumn = new Map<number, number>();
	public detailOpen = false;
	public filterQuery = "";
	public inputMode: KanbanInputMode = "none";
	public inputBuffer = "";
	public statusMessage = "";
	public closed = false;
	public lastHitRegions: OrgKanbanHitRegion[] = [];
	private inputField: TextFieldState = createTextFieldState("");

	constructor(options: OrgKanbanOptions = {}) {
		this.options = options;
		this.board = loadKanbanBoard(options);
		this.clampSelections();
	}

	private runBoardAction(fn: () => string): void {
		try {
			this.statusMessage = fn();
		} catch (err) {
			this.statusMessage = `Error: ${err instanceof Error ? err.message : String(err)}`;
		}
	}

	reload(): void {
		this.runBoardAction(() => {
			this.board = loadKanbanBoard(this.options);
			this.clampSelections();
			return `Reloaded ${this.board.cards.length} cards from ${this.board.files.length} file(s)`;
		});
	}

	getVisibleCards(columnIndex: number): OrgKanbanCard[] {
		const col = this.board.columns[columnIndex];
		if (!col) return [];
		const hasFilter = this.filterQuery.trim().length > 0;
		return this.board.cards.filter(
			(c) =>
				c.status === col.keyword &&
				(!hasFilter || fuzzyMatch(this.filterQuery, `${c.title} ${c.tags.join(" ")} ${c.priority ?? ""} ${c.body}`)),
		);
	}

	getSelectedCardIndex(columnIndex = this.selectedColumnIndex): number {
		const len = this.getVisibleCards(columnIndex).length;
		return len === 0 ? -1 : clampIndex(this.selectedCardByColumn.get(columnIndex) ?? 0, len);
	}

	getSelectedCard(): OrgKanbanCard | undefined {
		const cards = this.getVisibleCards(this.selectedColumnIndex);
		const idx = this.getSelectedCardIndex(this.selectedColumnIndex);
		return idx >= 0 ? cards[idx] : undefined;
	}

	private setInputMode(mode: KanbanInputMode, initial = ""): void {
		this.inputMode = mode;
		this.inputBuffer = initial;
		this.inputField = createTextFieldState(initial);
	}

	private clampSelections(): void {
		const colCount = this.board.columns.length;
		if (colCount === 0) {
			this.selectedColumnIndex = 0;
			return;
		}
		this.selectedColumnIndex = clampIndex(this.selectedColumnIndex, colCount);
		for (let i = 0; i < colCount; i++) {
			const len = this.getVisibleCards(i).length;
			this.selectedCardByColumn.set(i, clampIndex(this.selectedCardByColumn.get(i) ?? 0, len));
			this.scrollOffsetByColumn.set(i, clampIndex(this.scrollOffsetByColumn.get(i) ?? 0, len));
		}
	}

	private handleInputModeKey(key: string): boolean {
		if (key === "Escape" || key === "\x1b" || matchesKey(key, "escape")) {
			if (this.inputMode === "filter") {
				this.filterQuery = "";
				this.clampSelections();
			}
			this.setInputMode("none");
			return true;
		}
		if (key === "Enter" || key === "\r" || key === "\n" || matchesKey(key, "enter")) {
			const val = this.inputBuffer.trim();
			const mode = this.inputMode;
			this.setInputMode("none");
			if (mode === "filter") {
				this.filterQuery = val;
				this.clampSelections();
			} else if (mode === "add" && val) {
				this.runBoardAction(() => {
					const col = this.board.columns[this.selectedColumnIndex];
					const targetFile = this.board.files[0] ?? join(resolve(this.options.cwd ?? process.cwd()), "tasks.org");
					const created = createCard({ filePath: targetFile, title: val, status: col?.keyword ?? "TODO" }, this.options);
					this.board = loadKanbanBoard(this.options);
					const newIdx = this.getVisibleCards(this.selectedColumnIndex).findIndex((c) => c.id === created.id);
					if (newIdx >= 0) this.selectedCardByColumn.set(this.selectedColumnIndex, newIdx);
					return `Added: ${created.title}`;
				});
			} else if (mode === "comment" && val) {
				const card = this.getSelectedCard();
				if (card) {
					this.runBoardAction(() => {
						commentCard(card.id, val, undefined, this.options);
						this.board = loadKanbanBoard(this.options);
						this.clampSelections();
						return `Commented on: ${card.title}`;
					});
				}
			}
			return true;
		}
		this.inputField.value = this.inputBuffer;
		this.inputField.cursor = Math.min(this.inputField.cursor, this.inputBuffer.length);
		const res = handleTextFieldKey(this.inputField, key, { multiline: false });
		if (res === "edited") {
			this.inputBuffer = this.inputField.value;
			if (this.inputMode === "filter") {
				this.filterQuery = this.inputBuffer;
				this.clampSelections();
			}
		}
		return true;
	}

	handleKey(key: string): boolean {
		if (!key || isKeyRelease(key)) return false;
		if (this.inputMode !== "none") return this.handleInputModeKey(key);
		const colCount = this.board.columns.length;
		if (key === "H" || key === "Shift+Left" || key === "\x1b[1;2D" || matchesKey(key, "shift+left") || matchesKey(key, "shift+h")) {
			return this.moveSelectedCardBy(-1);
		}
		if (key === "L" || key === "Shift+Right" || key === "\x1b[1;2C" || matchesKey(key, "shift+right") || matchesKey(key, "shift+l")) {
			return this.moveSelectedCardBy(1);
		}
		if (key === "h" || key === "Left" || key === "\x1b[D" || matchesKey(key, "left") || matchesKey(key, "h")) {
			if (colCount > 0) {
				this.selectedColumnIndex = Math.max(0, this.selectedColumnIndex - 1);
				this.clampSelections();
			}
			return true;
		}
		if (key === "l" || key === "Right" || key === "\x1b[C" || matchesKey(key, "right") || matchesKey(key, "l")) {
			if (colCount > 0) {
				this.selectedColumnIndex = Math.min(colCount - 1, this.selectedColumnIndex + 1);
				this.clampSelections();
			}
			return true;
		}
		const vScroll = getVerticalScrollCounts(key, key.length === 1 ? key : undefined);
		if (vScroll.lowerJCount > 0 || key === "Down" || key === "\x1b[B") {
			const len = this.getVisibleCards(this.selectedColumnIndex).length;
			if (len > 0) this.selectedCardByColumn.set(this.selectedColumnIndex, Math.min(len - 1, this.getSelectedCardIndex() + Math.max(1, vScroll.lowerJCount)));
			return true;
		}
		if (vScroll.lowerKCount > 0 || key === "Up" || key === "\x1b[A") {
			if (this.getVisibleCards(this.selectedColumnIndex).length > 0) {
				this.selectedCardByColumn.set(this.selectedColumnIndex, Math.max(0, this.getSelectedCardIndex() - Math.max(1, vScroll.lowerKCount)));
			}
			return true;
		}
		if (key === "g" || matchesKey(key, "g") || matchesKey(key, "home")) {
			if (this.getVisibleCards(this.selectedColumnIndex).length > 0) this.selectedCardByColumn.set(this.selectedColumnIndex, 0);
			return true;
		}
		if (key === "G" || matchesKey(key, "shift+g") || matchesKey(key, "end")) {
			const len = this.getVisibleCards(this.selectedColumnIndex).length;
			if (len > 0) this.selectedCardByColumn.set(this.selectedColumnIndex, len - 1);
			return true;
		}
		if (matchesKey(key, "ctrl+d") || matchesKey(key, "pageDown")) {
			const len = this.getVisibleCards(this.selectedColumnIndex).length;
			if (len > 0) this.selectedCardByColumn.set(this.selectedColumnIndex, Math.min(len - 1, this.getSelectedCardIndex() + 5));
			return true;
		}
		if (matchesKey(key, "ctrl+u") || matchesKey(key, "pageUp")) {
			if (this.getVisibleCards(this.selectedColumnIndex).length > 0) this.selectedCardByColumn.set(this.selectedColumnIndex, Math.max(0, this.getSelectedCardIndex() - 5));
			return true;
		}
		if (key === "Enter" || key === "\r" || key === "\n" || matchesKey(key, "enter")) {
			if (this.getSelectedCard()) this.detailOpen = !this.detailOpen;
			return true;
		}
		if (key === "a" || key === "n" || matchesKey(key, "a") || matchesKey(key, "n")) {
			this.setInputMode("add");
			return true;
		}
		if (key === "c" || matchesKey(key, "c")) {
			if (this.getSelectedCard()) this.setInputMode("comment");
			return true;
		}
		if (key === "p" || matchesKey(key, "p")) {
			const card = this.getSelectedCard();
			if (card) {
				this.runBoardAction(() => {
					const nextPrio = PRIORITY_CYCLE[(PRIORITY_CYCLE.indexOf(card.priority ?? null) + 1) % PRIORITY_CYCLE.length];
					updateCard(card.id, { priority: nextPrio }, this.options);
					this.board = loadKanbanBoard(this.options);
					this.clampSelections();
					return nextPrio ? `Priority [#${nextPrio}]: ${card.title}` : `Cleared priority: ${card.title}`;
				});
			}
			return true;
		}
		if (key === "/" || matchesKey(key, "/")) {
			this.setInputMode("filter", this.filterQuery);
			return true;
		}
		if (key === "r" || matchesKey(key, "r")) {
			this.reload();
			return true;
		}
		if (key === "q" || matchesKey(key, "q")) {
			this.closed = true;
			return true;
		}
		if (key === "Escape" || key === "\x1b" || matchesKey(key, "escape")) {
			if (this.detailOpen) this.detailOpen = false;
			else if (this.filterQuery) {
				this.filterQuery = "";
				this.clampSelections();
			} else this.closed = true;
			return true;
		}
		return false;
	}

	private moveSelectedCardBy(delta: -1 | 1): boolean {
		const card = this.getSelectedCard();
		const targetColIdx = this.selectedColumnIndex + delta;
		if (!card || targetColIdx < 0 || targetColIdx >= this.board.columns.length) return true;
		const targetCol = this.board.columns[targetColIdx]!;
		this.runBoardAction(() => {
			const moved = moveCard(card.id, targetCol.keyword, this.options);
			this.board = loadKanbanBoard(this.options);
			this.selectedColumnIndex = targetColIdx;
			const newIdx = this.getVisibleCards(targetColIdx).findIndex((c) => c.id === moved.id);
			this.selectedCardByColumn.set(targetColIdx, newIdx >= 0 ? newIdx : 0);
			this.clampSelections();
			return `Moved "${moved.title}" -> ${targetCol.keyword}`;
		});
		return true;
	}

	handleClick(x: number, y: number): boolean {
		const registry = new HitRegistry<OrgKanbanHitAction>();
		for (const r of this.lastHitRegions) registry.push(r);
		const action = registry.hitTest(x, y);
		if (!action) return false;
		this.selectedColumnIndex = action.columnIndex;
		if (action.type === "select_card") this.selectedCardByColumn.set(action.columnIndex, action.cardIndex);
		else this.clampSelections();
		return true;
	}

	private formatPriorityBadge(priority?: OrgPriority): string {
		if (!priority) return "";
		const color = priority === "A" ? PALETTE.danger : priority === "B" ? PALETTE.accent : PALETTE.inkMuted;
		return paint(`[#${priority}]`, color) + " ";
	}

	render(width: number, height: number): { lines: string[]; hitRegions: OrgKanbanHitRegion[] } {
		const safeWidth = Math.max(4, Math.floor(width));
		const safeHeight = Math.max(3, Math.floor(height));
		const innerW = Math.max(1, safeWidth - 2);
		const innerH = Math.max(1, safeHeight - 2);
		const glyphs = getGlyphs();
		const hits = new HitRegistry<OrgKanbanHitAction>();
		const lines: string[] = [];

		const safeFilter = cleanText(this.filterQuery);
		const safeStatus = cleanText(this.statusMessage);
		if ((safeFilter || safeStatus) && innerH >= 3) {
			lines.push(padRight(` ${paint([safeFilter ? `filter:"${safeFilter}"` : "", safeStatus].filter(Boolean).join(" · "), PALETTE.inkMuted)}`, innerW));
		}

		const inputHeight = this.inputMode !== "none" && innerH >= 3 ? 1 : 0;
		const rem = Math.max(0, innerH - lines.length - inputHeight);
		const detailHeight = this.detailOpen && this.getSelectedCard() && rem >= 5 ? Math.min(7, Math.max(3, Math.floor(rem * 0.35))) : 0;
		const boardHeight = Math.max(1, rem - detailHeight);

		const totalCols = this.board.columns.length;
		const maxColsByWidth = Math.max(1, Math.floor((innerW + 1) / (MIN_MULTI_COL_WIDTH + 1)));
		const breakpointCap = innerW < 78 ? 1 : innerW < 108 ? 2 : MAX_VISIBLE_COLS;
		let visibleColCount = Math.max(1, Math.min(totalCols, breakpointCap, maxColsByWidth));
		let gap = visibleColCount > 1 ? 1 : 0;
		let colWidth = Math.max(1, Math.floor((innerW - gap * (visibleColCount - 1)) / visibleColCount));
		if (visibleColCount > 1 && colWidth < MIN_MULTI_COL_WIDTH) {
			visibleColCount = 1;
			gap = 0;
			colWidth = innerW;
		}

		const startCol = visibleColCount < totalCols ? Math.max(0, Math.min(this.selectedColumnIndex, totalCols - visibleColCount)) : 0;
		const visibleColIndices = Array.from({ length: Math.min(visibleColCount, totalCols) }, (_, i) => startCol + i);

		let bodyStartRow = 1 + lines.length;
		let columnBodyHeight = boardHeight;
		if (visibleColCount < totalCols && boardHeight >= 2) {
			const tabRow = 1 + lines.length;
			let tabX = 2;
			const tabParts: string[] = [];
			for (let idx = 0; idx < totalCols; idx++) {
				const c = this.board.columns[idx]!;
				const label = `${cleanText(c.label)}(${this.getVisibleCards(idx).length})`;
				const tabW = visibleWidth(label);
				if (tabX - 1 < innerW && tabW > 0) hits.add(tabX, tabRow, Math.min(tabW, innerW - (tabX - 1)), 1, { type: "select_column", columnIndex: idx });
				tabParts.push(idx === this.selectedColumnIndex ? paint(label, PALETTE.focus, PALETTE.bold) : paint(label, PALETTE.inkMuted));
				tabX += tabW + 3;
			}
			lines.push(padRight(` ${tabParts.join(paint(" · ", PALETTE.border))}`, innerW));
			bodyStartRow = 1 + lines.length;
			columnBodyHeight = Math.max(1, boardHeight - 1);
		}

		const renderedCols: string[][] = [];
		let xCursor = 1;
		for (const colIdx of visibleColIndices) {
			const col = this.board.columns[colIdx]!;
			const isFocusedCol = colIdx === this.selectedColumnIndex;
			const cards = this.getVisibleCards(colIdx);
			const selCardIdx = this.getSelectedCardIndex(colIdx);
			const colColor = isFocusedCol ? PALETTE.focus : PALETTE.inkMuted;
			const colLines = [fitCell(paint(` ${isFocusedCol ? glyphs.caretDown : glyphs.caretRight} ${cleanText(col.label)} (${cards.length})`, colColor, isFocusedCol ? PALETTE.bold : ""), colWidth)];
			if (columnBodyHeight >= 2) colLines.push(padRight(` ${paint("─".repeat(Math.max(1, colWidth - 2)), isFocusedCol ? PALETTE.focus : PALETTE.border)}`, colWidth));
			hits.add(xCursor, bodyStartRow, colWidth, columnBodyHeight, { type: "select_column", columnIndex: colIdx });

			const headerRows = colLines.length;
			const listHeight = Math.max(0, columnBodyHeight - headerRows);
			const scroll = selCardIdx >= 0 && listHeight > 0 ? ensureScrollVisible(selCardIdx, this.scrollOffsetByColumn.get(colIdx) ?? 0, listHeight, cards.length) : 0;
			this.scrollOffsetByColumn.set(colIdx, scroll);

			if (listHeight > 0) {
				if (cards.length === 0) colLines.push(padRight(paint(" (empty)", PALETTE.dim), colWidth));
				else {
					for (let row = 0; row < listHeight && scroll + row < cards.length; row++) {
						const cardIdx = scroll + row;
						const card = cards[cardIdx]!;
						const safeTags = card.tags.map(cleanText).filter(Boolean);
						const rowText = fitCell(` ${this.formatPriorityBadge(card.priority)}${cleanText(card.title)}${safeTags.length ? " " + paint(`:${safeTags.join(":")}:`, PALETTE.dim) : ""}`, colWidth);
						colLines.push(isFocusedCol && cardIdx === selCardIdx ? paintSelectedRow(rowText) : rowText);
						hits.add(xCursor, bodyStartRow + headerRows + row, colWidth, 1, { type: "select_card", columnIndex: colIdx, cardIndex: cardIdx, cardId: card.id });
					}
				}
			}
			while (colLines.length < columnBodyHeight) colLines.push(" ".repeat(colWidth));
			renderedCols.push(colLines.slice(0, columnBodyHeight));
			xCursor += colWidth + gap;
		}

		let joined = renderedCols[0] ?? [];
		for (let i = 1; i < renderedCols.length; i++) joined = joinColumns(joined, renderedCols[i]!, i * colWidth + (i - 1) * gap, colWidth, gap);
		for (const row of joined) lines.push(padRight(row, innerW));

		if (detailHeight > 0) {
			const card = this.getSelectedCard()!;
			const safeTags = card.tags.map(cleanText).filter(Boolean);
			const meta = [`[${cleanText(card.status)}]`, card.priority ? `[#${card.priority}]` : "", safeTags.length ? `:${safeTags.join(":")}:` : "", card.scheduled ? `SCHED ${cleanText(card.scheduled)}` : "", card.deadline ? `DUE ${cleanText(card.deadline)}` : "", `${basename(card.filePath)}:${card.lineNumber}`].filter(Boolean).join("  ");
			lines.push(paint("─".repeat(innerW), PALETTE.border));
			lines.push(fitCell(paint(` ${cleanText(card.title)}  ${meta}`, PALETTE.bold), innerW));
			const safeBody = cleanText(card.body);
			const bodyLines = safeBody ? wrapPlain(safeBody, Math.max(1, innerW - 3)) : ["(no body)"];
			for (let i = 0; i < Math.max(0, detailHeight - 2); i++) lines.push(fitCell(bodyLines[i] ? `  ${bodyLines[i]}` : "", innerW));
		}

		if (inputHeight > 0) {
			const [label, ph] = this.inputMode === "filter" ? [" /", "filter cards..."] : this.inputMode === "add" ? [" Add card: ", "new card title..."] : [" Comment: ", "add comment..."];
			lines.push(padRight(`${paint(label, PALETTE.accent, PALETTE.bold)}${renderInputText(cleanText(this.inputBuffer), ph, true, true, PALETTE.accent, true)}`, innerW));
		}

		const cardCount = this.board.cards.length;
		const boxed = renderBoxPane({
			title: "Org Kanban",
			rightLabel: `${cardCount} ${cardCount === 1 ? "card" : "cards"}`,
			bottomLeft: paint("[H/L] move · [a] add · [c] comment · [/] filter", PALETTE.inkMuted),
			width: safeWidth,
			height: safeHeight,
			focused: true,
			lines: lines.slice(0, innerH),
		});
		this.lastHitRegions = hits.all();
		return { lines: boxed.slice(0, safeHeight), hitRegions: this.lastHitRegions };
	}
}
