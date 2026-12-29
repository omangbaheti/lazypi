import { basename, join, resolve } from "node:path";
import { isKeyRelease, matchesKey, visibleWidth } from "@earendil-works/pi-tui";
import {
	joinColumns,
	padRight,
	paint,
	paintSelectedRow,
	PALETTE,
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

export interface OrgKanbanHitRegion {
	x: number;
	y: number;
	width: number;
	height: number;
	action:
		| { type: "select_column"; columnIndex: number }
		| { type: "select_card"; columnIndex: number; cardIndex: number; cardId: string };
}

export type KanbanInputMode = "none" | "filter" | "add" | "comment";

const PRIORITY_CYCLE: Array<OrgPriority | null> = ["A", "B", "C", null];
const MIN_MULTI_COL_WIDTH = 16;
const MAX_VISIBLE_COLS = 5;

function cleanText(text: string): string {
	return stripForcedBg(sanitizeTerminalLine(text));
}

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

function extractPrintableInput(data: string): string {
	// Strip bracketed paste wrappers
	let s = data.replace(/\x1b\[200~/g, "").replace(/\x1b\[201~/g, "");
	// Reject other escape sequences (arrow keys, function keys, etc.)
	if (s.includes("\x1b")) return "";
	// Replace newlines/tabs with space and strip remaining C0/DEL control chars
	s = s.replace(/[\r\n\t]+/g, " ").replace(/[\x00-\x1f\x7f]/g, "");
	return s;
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

	constructor(options: OrgKanbanOptions = {}) {
		this.options = options;
		this.board = loadKanbanBoard(options);
		this.clampSelections();
	}

	reload(): void {
		try {
			this.board = loadKanbanBoard(this.options);
			this.clampSelections();
			this.statusMessage = `Reloaded ${this.board.cards.length} cards from ${this.board.files.length} file(s)`;
		} catch (err) {
			this.statusMessage = `Error: ${err instanceof Error ? err.message : String(err)}`;
		}
	}

	getVisibleCards(columnIndex: number): OrgKanbanCard[] {
		const col = this.board.columns[columnIndex];
		if (!col) return [];
		return this.board.cards.filter((card) => {
			if (card.status !== col.keyword) return false;
			if (!this.filterQuery.trim()) return true;
			const hay = `${card.title} ${card.tags.join(" ")} ${card.priority ?? ""} ${card.body}`;
			return fuzzyMatch(this.filterQuery, hay);
		});
	}

	getSelectedCardIndex(columnIndex = this.selectedColumnIndex): number {
		const cards = this.getVisibleCards(columnIndex);
		if (cards.length === 0) return -1;
		const cur = this.selectedCardByColumn.get(columnIndex) ?? 0;
		return Math.max(0, Math.min(cur, cards.length - 1));
	}

	getSelectedCard(): OrgKanbanCard | undefined {
		const cards = this.getVisibleCards(this.selectedColumnIndex);
		const idx = this.getSelectedCardIndex(this.selectedColumnIndex);
		return idx >= 0 ? cards[idx] : undefined;
	}

	private clampSelections(): void {
		const colCount = this.board.columns.length;
		if (colCount === 0) {
			this.selectedColumnIndex = 0;
			return;
		}
		this.selectedColumnIndex = Math.max(0, Math.min(this.selectedColumnIndex, colCount - 1));
		for (let i = 0; i < colCount; i++) {
			const cards = this.getVisibleCards(i);
			const cur = this.selectedCardByColumn.get(i) ?? 0;
			this.selectedCardByColumn.set(i, cards.length > 0 ? Math.max(0, Math.min(cur, cards.length - 1)) : 0);
			const scroll = this.scrollOffsetByColumn.get(i) ?? 0;
			this.scrollOffsetByColumn.set(i, Math.max(0, Math.min(scroll, Math.max(0, cards.length - 1))));
		}
	}

	private handleInputModeKey(key: string): boolean {
		if (key === "Escape" || key === "\x1b" || matchesKey(key, "escape")) {
			if (this.inputMode === "filter") {
				this.filterQuery = "";
				this.clampSelections();
			}
			this.inputMode = "none";
			this.inputBuffer = "";
			return true;
		}

		if (key === "Enter" || key === "\r" || key === "\n" || matchesKey(key, "enter")) {
			const val = this.inputBuffer.trim();
			const mode = this.inputMode;
			this.inputMode = "none";
			this.inputBuffer = "";

			if (mode === "filter") {
				this.filterQuery = val;
				this.clampSelections();
				return true;
			}
			if (mode === "add" && val) {
				try {
					const col = this.board.columns[this.selectedColumnIndex];
					const targetFile =
						this.board.files[0] ?? join(resolve(this.options.cwd ?? process.cwd()), "tasks.org");
					const created = createCard(
						{
							filePath: targetFile,
							title: val,
							status: col?.keyword ?? "TODO",
						},
						this.options,
					);
					this.board = loadKanbanBoard(this.options);
					const cards = this.getVisibleCards(this.selectedColumnIndex);
					const newIdx = cards.findIndex((c) => c.id === created.id);
					if (newIdx >= 0) this.selectedCardByColumn.set(this.selectedColumnIndex, newIdx);
					this.statusMessage = `Added: ${created.title}`;
				} catch (err) {
					this.statusMessage = `Error: ${err instanceof Error ? err.message : String(err)}`;
				}
				return true;
			}
			if (mode === "comment" && val) {
				const card = this.getSelectedCard();
				if (card) {
					try {
						commentCard(card.id, val, undefined, this.options);
						this.board = loadKanbanBoard(this.options);
						this.clampSelections();
						this.statusMessage = `Commented on: ${card.title}`;
					} catch (err) {
						this.statusMessage = `Error: ${err instanceof Error ? err.message : String(err)}`;
					}
				}
				return true;
			}
			return true;
		}

		if (key === "Backspace" || key === "\x7f" || key === "\b" || matchesKey(key, "backspace")) {
			this.inputBuffer = this.inputBuffer.slice(0, -1);
			if (this.inputMode === "filter") {
				this.filterQuery = this.inputBuffer;
				this.clampSelections();
			}
			return true;
		}

		const printable = extractPrintableInput(key);
		if (printable.length > 0) {
			this.inputBuffer += printable;
			if (this.inputMode === "filter") {
				this.filterQuery = this.inputBuffer;
				this.clampSelections();
			}
			return true;
		}

		// Consume all other keys while in input mode
		return true;
	}

	handleKey(key: string): boolean {
		if (!key || isKeyRelease(key)) {
			return false;
		}

		if (this.inputMode !== "none") {
			return this.handleInputModeKey(key);
		}

		const colCount = this.board.columns.length;
		const singleChar = key.length === 1 ? key : undefined;

		// Move card across columns (check Shift variants before plain h/l/left/right)
		if (
			key === "H" ||
			key === "Shift+Left" ||
			key === "\x1b[1;2D" ||
			matchesKey(key, "shift+left") ||
			matchesKey(key, "shift+h")
		) {
			return this.moveSelectedCardBy(-1);
		}
		if (
			key === "L" ||
			key === "Shift+Right" ||
			key === "\x1b[1;2C" ||
			matchesKey(key, "shift+right") ||
			matchesKey(key, "shift+l")
		) {
			return this.moveSelectedCardBy(1);
		}

		// Column navigation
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

		// Card navigation (supports j/k, arrows, and Kitty CSI-u)
		const vScroll = getVerticalScrollCounts(key, singleChar);
		if (vScroll.lowerJCount > 0 || key === "Down" || key === "\x1b[B") {
			const cards = this.getVisibleCards(this.selectedColumnIndex);
			if (cards.length > 0) {
				const delta = Math.max(1, vScroll.lowerJCount);
				const next = Math.min(cards.length - 1, this.getSelectedCardIndex() + delta);
				this.selectedCardByColumn.set(this.selectedColumnIndex, next);
			}
			return true;
		}
		if (vScroll.lowerKCount > 0 || key === "Up" || key === "\x1b[A") {
			const cards = this.getVisibleCards(this.selectedColumnIndex);
			if (cards.length > 0) {
				const delta = Math.max(1, vScroll.lowerKCount);
				const prev = Math.max(0, this.getSelectedCardIndex() - delta);
				this.selectedCardByColumn.set(this.selectedColumnIndex, prev);
			}
			return true;
		}

		// Detail drawer
		if (key === "Enter" || key === "\r" || key === "\n" || matchesKey(key, "enter")) {
			if (this.getSelectedCard()) {
				this.detailOpen = !this.detailOpen;
			}
			return true;
		}

		// Add card
		if (key === "a" || key === "n" || matchesKey(key, "a") || matchesKey(key, "n")) {
			this.inputMode = "add";
			this.inputBuffer = "";
			return true;
		}

		// Comment card
		if (key === "c" || matchesKey(key, "c")) {
			if (this.getSelectedCard()) {
				this.inputMode = "comment";
				this.inputBuffer = "";
			}
			return true;
		}

		// Cycle priority
		if (key === "p" || matchesKey(key, "p")) {
			const card = this.getSelectedCard();
			if (card) {
				try {
					const curIdx = PRIORITY_CYCLE.indexOf(card.priority ?? null);
					const nextPrio = PRIORITY_CYCLE[(curIdx + 1) % PRIORITY_CYCLE.length];
					updateCard(card.id, { priority: nextPrio }, this.options);
					this.board = loadKanbanBoard(this.options);
					this.clampSelections();
					this.statusMessage = nextPrio
						? `Priority [#${nextPrio}]: ${card.title}`
						: `Cleared priority: ${card.title}`;
				} catch (err) {
					this.statusMessage = `Error: ${err instanceof Error ? err.message : String(err)}`;
				}
			}
			return true;
		}

		// Fuzzy filter
		if (key === "/" || matchesKey(key, "/")) {
			this.inputMode = "filter";
			this.inputBuffer = this.filterQuery;
			return true;
		}

		// Reload
		if (key === "r" || matchesKey(key, "r")) {
			this.reload();
			return true;
		}

		// Close
		if (key === "q" || matchesKey(key, "q")) {
			this.closed = true;
			return true;
		}
		if (key === "Escape" || key === "\x1b" || matchesKey(key, "escape")) {
			if (this.detailOpen) {
				this.detailOpen = false;
			} else if (this.filterQuery) {
				this.filterQuery = "";
				this.clampSelections();
			} else {
				this.closed = true;
			}
			return true;
		}

		return false;
	}

	private moveSelectedCardBy(delta: -1 | 1): boolean {
		const card = this.getSelectedCard();
		if (!card) return true;
		const targetColIdx = this.selectedColumnIndex + delta;
		if (targetColIdx < 0 || targetColIdx >= this.board.columns.length) return true;
		const targetCol = this.board.columns[targetColIdx];
		try {
			const moved = moveCard(card.id, targetCol.keyword, this.options);
			this.board = loadKanbanBoard(this.options);
			this.selectedColumnIndex = targetColIdx;
			const targetCards = this.getVisibleCards(targetColIdx);
			const newIdx = targetCards.findIndex((c) => c.id === moved.id);
			this.selectedCardByColumn.set(targetColIdx, newIdx >= 0 ? newIdx : 0);
			this.clampSelections();
			this.statusMessage = `Moved "${moved.title}" -> ${targetCol.keyword}`;
		} catch (err) {
			this.statusMessage = `Error: ${err instanceof Error ? err.message : String(err)}`;
		}
		return true;
	}

	handleClick(x: number, y: number): boolean {
		for (let i = this.lastHitRegions.length - 1; i >= 0; i--) {
			const r = this.lastHitRegions[i];
			if (x >= r.x && x < r.x + r.width && y >= r.y && y < r.y + r.height) {
				if (r.action.type === "select_card") {
					this.selectedColumnIndex = r.action.columnIndex;
					this.selectedCardByColumn.set(r.action.columnIndex, r.action.cardIndex);
					return true;
				}
				if (r.action.type === "select_column") {
					this.selectedColumnIndex = r.action.columnIndex;
					this.clampSelections();
					return true;
				}
			}
		}
		return false;
	}

	private formatPriorityBadge(priority?: OrgPriority): string {
		if (!priority) return "";
		const color =
			priority === "A" ? PALETTE.danger : priority === "B" ? PALETTE.accent : PALETTE.info;
		return paint(`[#${priority}]`, color, PALETTE.bold) + " ";
	}

	render(width: number, height: number): { lines: string[]; hitRegions: OrgKanbanHitRegion[] } {
		const safeWidth = Math.max(1, Math.floor(width));
		const safeHeight = Math.max(1, Math.floor(height));
		const glyphs = getGlyphs();
		const hitRegions: OrgKanbanHitRegion[] = [];
		const lines: string[] = [];

		// Header
		const safeFilter = cleanText(this.filterQuery);
		const safeStatus = cleanText(this.statusMessage);
		const filterBadge = safeFilter ? `  filter:"${safeFilter}"` : "";
		const headerTitle = paint(
			`${glyphs.diamond} Org Kanban (${this.board.cards.length} cards)`,
			PALETTE.bold,
			PALETTE.accent,
		);
		const headerMeta = paint(
			`${filterBadge}${safeStatus ? `  ${safeStatus}` : ""}`,
			PALETTE.dim,
		);
		lines.push(padRight(`${headerTitle}${headerMeta}`, safeWidth));
		if (safeHeight >= 5) {
			lines.push(paint(glyphs.dashRule.repeat(safeWidth), PALETTE.border));
		}

		// Reserve space for detail drawer, composer, and footer within safeHeight
		const footerHeight = safeHeight >= 3 ? 1 : 0;
		const inputHeight = this.inputMode !== "none" && safeHeight >= 4 ? 1 : 0;
		const remainingAfterChrome = Math.max(0, safeHeight - lines.length - inputHeight - footerHeight);
		const detailHeight =
			this.detailOpen && this.getSelectedCard() && remainingAfterChrome >= 5
				? Math.min(7, Math.max(3, Math.floor(remainingAfterChrome * 0.35)))
				: 0;
		const boardHeight = Math.max(1, remainingAfterChrome - detailHeight);

		// Responsive column windowing: never exceed safeWidth or collapse colWidth < MIN_MULTI_COL_WIDTH
		const totalCols = this.board.columns.length;
		const maxColsByWidth = Math.max(1, Math.floor((safeWidth + 1) / (MIN_MULTI_COL_WIDTH + 1)));
		const breakpointCap = safeWidth < 80 ? 1 : safeWidth < 110 ? 2 : MAX_VISIBLE_COLS;
		let visibleColCount = Math.max(1, Math.min(totalCols, breakpointCap, maxColsByWidth));
		let gap = visibleColCount > 1 ? 1 : 0;
		let colWidth = Math.max(
			1,
			Math.floor((safeWidth - gap * (visibleColCount - 1)) / visibleColCount),
		);
		if (visibleColCount > 1 && colWidth < MIN_MULTI_COL_WIDTH) {
			visibleColCount = 1;
			gap = 0;
			colWidth = safeWidth;
		}

		let startCol = 0;
		if (visibleColCount < totalCols) {
			startCol = Math.max(
				0,
				Math.min(this.selectedColumnIndex, totalCols - visibleColCount),
			);
		}
		const visibleColIndices: number[] = [];
		for (let i = 0; i < visibleColCount && i < totalCols; i++) {
			visibleColIndices.push(startCol + i);
		}

		// Column tabs indicator when windowed (narrow terminals or >MAX_VISIBLE_COLS)
		let bodyStartRow = lines.length;
		let columnBodyHeight = boardHeight;
		if (visibleColCount < totalCols && boardHeight >= 2) {
			const tabRow = lines.length;
			let tabX = 0;
			const tabParts: string[] = [];
			for (let idx = 0; idx < this.board.columns.length; idx++) {
				const c = this.board.columns[idx];
				const cnt = this.getVisibleCards(idx).length;
				const plainLabel = ` ${cleanText(c.label)}(${cnt}) `;
				const tabW = visibleWidth(plainLabel);
				if (tabX < safeWidth && tabW > 0) {
					hitRegions.push({
						x: tabX,
						y: tabRow,
						width: Math.min(tabW, safeWidth - tabX),
						height: 1,
						action: { type: "select_column", columnIndex: idx },
					});
				}
				tabParts.push(
					idx === this.selectedColumnIndex
						? paint(plainLabel, PALETTE.inverse, PALETTE.bold)
						: paint(plainLabel, PALETTE.dim),
				);
				tabX += tabW + 1;
			}
			lines.push(padRight(tabParts.join(" "), safeWidth));
			bodyStartRow = lines.length;
			columnBodyHeight = Math.max(1, boardHeight - 1);
		}

		const renderedCols: string[][] = [];
		let xCursor = 0;

		for (const colIdx of visibleColIndices) {
			const col = this.board.columns[colIdx];
			const isFocusedCol = colIdx === this.selectedColumnIndex;
			const cards = this.getVisibleCards(colIdx);
			const selCardIdx = this.getSelectedCardIndex(colIdx);
			const colLines: string[] = [];

			// Column hit region
			hitRegions.push({
				x: xCursor,
				y: bodyStartRow,
				width: colWidth,
				height: columnBodyHeight,
				action: { type: "select_column", columnIndex: colIdx },
			});

			// Column header
			const colColor = col.isDone
				? PALETTE.success
				: isFocusedCol
					? PALETTE.accent
					: PALETTE.info;
			const marker = isFocusedCol ? glyphs.caretDown : glyphs.caretRight;
			const titleText = `${marker} ${cleanText(col.label)} (${cards.length})`;
			colLines.push(
				padRight(
					paint(titleText, colColor, isFocusedCol ? PALETTE.bold : ""),
					colWidth,
				),
			);
			if (columnBodyHeight >= 2) {
				colLines.push(
					paint(glyphs.dashRule.repeat(colWidth), isFocusedCol ? PALETTE.accent : PALETTE.border),
				);
			}

			const headerRows = colLines.length;
			const listHeight = Math.max(0, columnBodyHeight - headerRows);
			let scroll = this.scrollOffsetByColumn.get(colIdx) ?? 0;
			if (selCardIdx >= 0 && listHeight > 0) {
				if (selCardIdx < scroll) scroll = selCardIdx;
				if (selCardIdx >= scroll + listHeight) scroll = selCardIdx - listHeight + 1;
				this.scrollOffsetByColumn.set(colIdx, scroll);
			}

			if (listHeight > 0) {
				if (cards.length === 0) {
					colLines.push(padRight(paint("(empty)", PALETTE.dim), colWidth));
				} else {
					for (let row = 0; row < listHeight; row++) {
						const cardIdx = scroll + row;
						if (cardIdx >= cards.length) break;
						const card = cards[cardIdx];
						const isSelected = isFocusedCol && cardIdx === selCardIdx;
						const prio = this.formatPriorityBadge(card.priority);
						const safeCardTitle = cleanText(card.title);
						const safeTags = card.tags.map((t) => cleanText(t)).filter(Boolean);
						const tags =
							safeTags.length > 0
								? " " + paint(`:${safeTags.join(":")}:`, PALETTE.dim)
								: "";
						const rowText = padRight(` ${prio}${safeCardTitle}${tags}`, colWidth);
						colLines.push(isSelected ? paintSelectedRow(rowText) : rowText);

						hitRegions.push({
							x: xCursor,
							y: bodyStartRow + headerRows + row,
							width: colWidth,
							height: 1,
							action: {
								type: "select_card",
								columnIndex: colIdx,
								cardIndex: cardIdx,
								cardId: card.id,
							},
						});
					}
				}
			}

			while (colLines.length < columnBodyHeight) {
				colLines.push(" ".repeat(colWidth));
			}
			renderedCols.push(colLines.slice(0, columnBodyHeight));
			xCursor += colWidth + gap;
		}

		// Join columns side-by-side with exact cumulative leftWidth
		let joined = renderedCols[0] ?? [];
		for (let i = 1; i < renderedCols.length; i++) {
			joined = joinColumns(joined, renderedCols[i]!, i * colWidth + (i - 1) * gap, colWidth, gap);
		}
		for (const row of joined) {
			lines.push(padRight(row, safeWidth));
		}

		// Detail drawer
		if (detailHeight > 0) {
			const card = this.getSelectedCard()!;
			lines.push(paint(glyphs.dashRule.repeat(safeWidth), PALETTE.border));
			const safeCardTitle = cleanText(card.title);
			const safeTags = card.tags.map((t) => cleanText(t)).filter(Boolean);
			const metaParts = [
				`[${cleanText(card.status)}]`,
				card.priority ? `[#${card.priority}]` : "",
				safeTags.length ? `:${safeTags.join(":")}:` : "",
				card.scheduled ? `SCHED ${cleanText(card.scheduled)}` : "",
				card.deadline ? `DUE ${cleanText(card.deadline)}` : "",
				`${basename(card.filePath)}:${card.lineNumber}`,
			].filter(Boolean);
			lines.push(padRight(paint(`${safeCardTitle}  ${metaParts.join("  ")}`, PALETTE.bold), safeWidth));
			const safeBody = cleanText(card.body);
			const bodyLines = safeBody ? wrapPlain(safeBody, Math.max(1, safeWidth - 2)) : ["(no body)"];
			const avail = Math.max(0, detailHeight - 2);
			for (let i = 0; i < avail; i++) {
				lines.push(padRight(bodyLines[i] ? `  ${bodyLines[i]}` : "", safeWidth));
			}
		}

		// Inline composer / filter bar
		if (inputHeight > 0) {
			const promptLabel =
				this.inputMode === "filter"
					? "/"
					: this.inputMode === "add"
						? "Add card: "
						: "Comment: ";
			const placeholder =
				this.inputMode === "filter"
					? "filter cards..."
					: this.inputMode === "add"
						? "new card title..."
						: "add comment...";
			const renderedInput = renderInputText(
				cleanText(this.inputBuffer),
				placeholder,
				true,
				true,
				PALETTE.accent,
				true,
			);
			lines.push(
				padRight(`${paint(promptLabel, PALETTE.accent, PALETTE.bold)}${renderedInput}`, safeWidth),
			);
		}

		// Footer
		if (footerHeight > 0) {
			const footerText =
				"h/l cols  j/k cards  H/L move  Enter detail  a add  c comment  p prio  / filter  r reload  q close";
			lines.push(padRight(paint(footerText, PALETTE.dim), safeWidth));
		}

		this.lastHitRegions = hitRegions;
		return { lines: lines.slice(0, safeHeight), hitRegions };
	}
}
