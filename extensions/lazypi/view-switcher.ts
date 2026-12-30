import { fuzzyMatch, isKeyRelease, matchesKey, truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import { PALETTE, fillRow, padRight, paint, paintSelectedRow, renderBoxPane, sanitizeTerminalLine, stripForcedBg } from "./ansi.ts";
import { cycleItem } from "./key-match.ts";
import { highlightQueryChars } from "./modals.ts";
import { getGlyphs } from "./terminal.ts";
import {
	HitRegistry,
	type TextFieldState,
	clampIndex,
	createTextFieldState,
	ensureScrollVisible,
	fitCell,
	handleTextFieldKey,
	hitTestRegions,
} from "./ui-kit.ts";

export type ViewSwitcherCategory = "view" | "mode" | "command" | "session" | "tool";
export type ViewSwitcherCategoryFilter = "all" | ViewSwitcherCategory;
export type ViewSwitcherModeTarget = "overlay" | "output-mode";
export const VIEW_SWITCHER_CATEGORY_FILTERS: readonly ViewSwitcherCategoryFilter[] = ["all", "view", "mode", "command", "session", "tool"];

export interface ViewSwitcherEntry {
	id: string;
	title: string;
	slashCommand?: string;
	aliases?: string[];
	category: ViewSwitcherCategory;
	description: string;
	shortcut?: string;
	modeTarget?: ViewSwitcherModeTarget;
	enabled?: boolean;
	isActive?: () => boolean;
	run: (args?: string) => void | Promise<void>;
}

export interface ViewSwitcherQueryResult {
	entry: ViewSwitcherEntry;
	score: number;
	mruRank: number | null;
	matchedField: "title" | "slashCommand" | "alias" | "category" | "description" | "none";
}

export interface ViewSwitcherQueryOptions {
	category?: ViewSwitcherCategoryFilter | ViewSwitcherCategory;
	limit?: number;
}

const normalizeSlashName = (raw: string) => raw.trim().replace(/^\/+/, "").toLowerCase();

export class ViewSwitcherRegistry {
	private readonly entries = new Map<string, ViewSwitcherEntry>();
	private readonly mruOrder: string[] = [];

	register(entry: ViewSwitcherEntry): this {
		this.entries.set(entry.id, entry);
		return this;
	}

	registerMany(entries: readonly ViewSwitcherEntry[]): this {
		for (const entry of entries) this.entries.set(entry.id, entry);
		return this;
	}

	unregister(id: string): boolean {
		if (!this.entries.delete(id)) return false;
		const idx = this.mruOrder.indexOf(id);
		if (idx >= 0) this.mruOrder.splice(idx, 1);
		return true;
	}

	get(id: string): ViewSwitcherEntry | undefined { return this.entries.get(id); }
	has(id: string): boolean { return this.entries.has(id); }
	getMruOrder(): readonly string[] { return this.mruOrder; }
	clearMru(): void { this.mruOrder.length = 0; }

	list(categoryFilter?: ViewSwitcherCategoryFilter | ViewSwitcherCategory): ViewSwitcherEntry[] {
		const all = Array.from(this.entries.values());
		return !categoryFilter || categoryFilter === "all" ? all : all.filter((e) => e.category === categoryFilter);
	}

	recordUsage(id: string): void {
		if (!this.entries.has(id)) return;
		const existing = this.mruOrder.indexOf(id);
		if (existing >= 0) this.mruOrder.splice(existing, 1);
		this.mruOrder.unshift(id);
	}

	findBySlashCommand(command: string): ViewSwitcherEntry | undefined {
		const target = normalizeSlashName(command);
		if (!target) return undefined;
		for (const e of this.entries.values()) if (e.slashCommand && normalizeSlashName(e.slashCommand) === target) return e;
		for (const e of this.entries.values()) if (e.aliases?.some((a) => normalizeSlashName(a) === target)) return e;
		return undefined;
	}

	query(rawQuery: string, options: ViewSwitcherQueryOptions = {}): ViewSwitcherQueryResult[] {
		const candidates = this.list(options.category);
		const trimmed = rawQuery.trim();
		const mruIndex = new Map(this.mruOrder.map((id, i) => [id, i]));
		const rankList = (items: ViewSwitcherEntry[], matchedField: ViewSwitcherQueryResult["matchedField"]) => {
			const res = items
				.map((entry, idx) => {
					const rank = mruIndex.get(entry.id) ?? null;
					return { entry, score: rank !== null ? rank : 10000 + idx, mruRank: rank, matchedField };
				})
				.sort((a, b) => a.score - b.score);
			return options.limit !== undefined ? res.slice(0, options.limit) : res;
		};

		if (!trimmed) return rankList(candidates, "none");
		const normalizedQuery = trimmed.replace(/^\/+/, "");
		if (trimmed.startsWith("/") && !normalizedQuery) return rankList(candidates.filter((e) => Boolean(e.slashCommand)), "slashCommand");

		const lowerQuery = normalizedQuery.toLowerCase();
		const matched: ViewSwitcherQueryResult[] = [];
		for (const entry of candidates) {
			let bestScore = Infinity;
			let bestField: ViewSwitcherQueryResult["matchedField"] = "none";
			const consider = (text: string | undefined, field: ViewSwitcherQueryResult["matchedField"], penalty: number, slashLike = false) => {
				if (!text) return;
				const candidateText = slashLike ? normalizeSlashName(text) : text;
				const q = slashLike ? normalizedQuery : trimmed;
				if (!q) return;
				if (candidateText.toLowerCase() === lowerQuery) {
					if (-100 + penalty < bestScore) {
						bestScore = -100 + penalty;
						bestField = field;
					}
					return;
				}
				const res = fuzzyMatch(q, candidateText);
				if (res.matches && res.score + penalty < bestScore) {
					bestScore = res.score + penalty;
					bestField = field;
				}
			};
			consider(entry.slashCommand, "slashCommand", 0, true);
			if (entry.aliases) for (const alias of entry.aliases) consider(alias, "alias", 2, true);
			consider(entry.title, "title", 1);
			consider(entry.category, "category", 12);
			consider(entry.description, "description", 18);
			if (Number.isFinite(bestScore)) {
				const rank = mruIndex.get(entry.id) ?? null;
				matched.push({ entry, score: bestScore - (rank !== null ? Math.max(1, 10 - rank) * 0.5 : 0), mruRank: rank, matchedField: bestField });
			}
		}
		matched.sort((a, b) => a.score - b.score || (a.mruRank ?? Infinity) - (b.mruRank ?? Infinity) || a.entry.title.localeCompare(b.entry.title));
		return options.limit !== undefined ? matched.slice(0, options.limit) : matched;
	}

	async execute(id: string, args?: string): Promise<boolean> {
		const entry = this.entries.get(id);
		if (!entry) return false;
		this.recordUsage(id);
		await entry.run(args);
		return true;
	}
}

export interface DefaultViewHandlers {
	review?: (args?: string) => void | Promise<void>;
	kanban?: (args?: string) => void | Promise<void>;
	btw?: (args?: string) => void | Promise<void>;
	handoff?: (args?: string) => void | Promise<void>;
	workflows?: (args?: string) => void | Promise<void>;
	quota?: (args?: string) => void | Promise<void>;
	applyPreset?: (args?: string) => void | Promise<void>;
	remote?: (args?: string) => void | Promise<void>;
	emacs?: (args?: string) => void | Promise<void>;
	presets?: (args?: string) => void | Promise<void>;
	isActive?: (id: string) => boolean;
}

const noop = () => {};
type HandlerKey = Exclude<keyof DefaultViewHandlers, "isActive">;

const DEFAULT_VIEW_SPECS: ReadonlyArray<
	readonly [string, HandlerKey, string, string, string[], ViewSwitcherCategory, string, ViewSwitcherModeTarget, string?]
> = [
	["review", "review", "Diff Review", "/review", ["diff-review", "pr-review"], "view", "Interactive hunk-by-hunk diff review in [4] workspace", "output-mode", "g r"],
	["kanban", "kanban", "Org Kanban", "/kanban", ["board", "org-kanban"], "view", "Org-mode taskboard columns & status triage", "output-mode", "g k"],
	["btw", "btw", "Side-Question Overlay", "/btw", ["aside", "side"], "command", "Ask a transient side question without polluting main thread", "overlay", "g b"],
	["handoff", "handoff", "Sibling Handoff", "/handoff", ["ho", "sibling"], "session", "Hand off current context into a fresh sibling session", "overlay"],
	["workflows", "workflows", "Loops & Topologies", "/workflows", ["wf", "loops"], "mode", "Inspect and control active agent loops and topologies", "output-mode", "g w"],
	["quota", "quota", "Usage & Quota", "/quota", ["usage", "limits"], "view", "Provider token usage, rate limits, and quota breakdown", "output-mode", "g q"],
	["apply-preset", "applyPreset", "Apply Preset In-Place", "/apply-preset", ["ap", "preset-apply"], "mode", "Apply a subagent preset model and thinking budget in-place", "overlay"],
	["remote", "remote", "Remote Herdr", "/remote", ["herdr", "ssh"], "tool", "Connect and manage remote Herdr workspaces", "overlay"],
	["emacs", "emacs", "Emacs Companion", "/emacs", ["vterm", "elisp"], "tool", "Sync buffers, jump to definitions, and drive Emacs companion", "overlay"],
	["presets", "presets", "Presets Modal", "/presets", ["subagents"], "command", "Configure and edit @preset subagent definitions", "overlay"],
];

export function createDefaultViewEntries(handlers: DefaultViewHandlers = {}): ViewSwitcherEntry[] {
	return DEFAULT_VIEW_SPECS.map(([id, hKey, title, slashCommand, aliases, category, description, modeTarget, shortcut]) => ({
		id, title, slashCommand, aliases, category, description, shortcut, modeTarget,
		enabled: Boolean(handlers[hKey]),
		isActive: handlers.isActive ? () => Boolean(handlers.isActive!(id)) : undefined,
		run: handlers[hKey] ?? noop,
	}));
}

export interface ParsedSlashDispatch {
	command: string;
	rawCommand: string;
	args: string;
}

export function parseSlashDispatch(input: string): ParsedSlashDispatch | null {
	const trimmed = input.trim();
	if (!trimmed.startsWith("/")) return null;
	const match = /^\/([^\s/][^\s]*)(?:\s+([\s\S]*))?$/.exec(trimmed);
	return match ? { command: match[1]!.toLowerCase(), rawCommand: `/${match[1]!}`, args: (match[2] ?? "").trim() } : null;
}

export type SlashDispatchResult =
	| { handled: true; entry: ViewSwitcherEntry; command: string; args: string }
	| { handled: false; parsed: ParsedSlashDispatch | null };

export async function dispatchSlashCommand(input: string, registry: ViewSwitcherRegistry): Promise<SlashDispatchResult> {
	const parsed = parseSlashDispatch(input);
	if (!parsed) return { handled: false, parsed: null };
	const entry = registry.findBySlashCommand(parsed.command);
	if (!entry || entry.enabled === false) return { handled: false, parsed };
	registry.recordUsage(entry.id);
	await entry.run(parsed.args || undefined);
	return { handled: true, entry, command: parsed.command, args: parsed.args };
}

export interface ViewSwitcherHitRegion {
	x: number;
	y: number;
	width: number;
	height: number;
	action:
		| { type: "select_category"; category: ViewSwitcherCategoryFilter }
		| { type: "select_row"; index: number; entryId: string }
		| { type: "close" };
}

export interface ViewSwitcherKeyAction {
	handled: boolean;
	closed?: boolean;
	executed?: ViewSwitcherEntry;
	promise?: Promise<void>;
	error?: unknown;
}

const CATEGORY_LABELS: Record<ViewSwitcherCategoryFilter, string> = { all: "All", view: "Views", mode: "Modes", command: "Commands", session: "Sessions", tool: "Tools" };
const CATEGORY_PILL_STYLE: Record<ViewSwitcherCategory, readonly [string, string]> = {
	view: ["view", PALETTE.info], mode: ["mode", PALETTE.magenta], command: ["cmd", PALETTE.accent], session: ["sess", PALETTE.success], tool: ["tool", PALETTE.inkMuted],
};

export class ViewSwitcherModalController {
	public isOpen = false;
	public selectedIndex = 0;
	public scrollOffset = 0;
	public categoryFilter: ViewSwitcherCategoryFilter = "all";
	private field: TextFieldState = createTextFieldState();
	private lastVisibleRows = 8;
	private readonly registry: ViewSwitcherRegistry;

	constructor(registry: ViewSwitcherRegistry) {
		this.registry = registry;
	}

	get query(): string { return this.field.value; }
	set query(v: string) { this.field.value = v; }
	get cursor(): number { return this.field.cursor; }
	set cursor(v: number) { this.field.cursor = v; }

	open(initialQuery = "", category: ViewSwitcherCategoryFilter = "all"): void {
		this.isOpen = true;
		this.field = createTextFieldState(initialQuery);
		this.categoryFilter = category;
		this.selectedIndex = 0;
		this.scrollOffset = 0;
	}

	close(): void { this.isOpen = false; }

	getResults(): ViewSwitcherQueryResult[] {
		return this.registry.query(this.field.value, { category: this.categoryFilter });
	}

	getSelectedEntry(): ViewSwitcherEntry | undefined {
		const results = this.getResults();
		return results.length > 0 ? results[clampIndex(this.selectedIndex, results.length)]?.entry : undefined;
	}

	setCategory(category: ViewSwitcherCategoryFilter): void {
		this.categoryFilter = category;
		this.selectedIndex = 0;
		this.scrollOffset = 0;
	}

	cycleCategory(delta: 1 | -1 = 1): ViewSwitcherCategoryFilter {
		const next = cycleItem(VIEW_SWITCHER_CATEGORY_FILTERS, this.categoryFilter, delta);
		this.setCategory(next);
		return next;
	}

	private clampSelection(resultCount: number): void {
		this.selectedIndex = clampIndex(this.selectedIndex, resultCount);
		this.scrollOffset = ensureScrollVisible(this.selectedIndex, this.scrollOffset, this.lastVisibleRows, resultCount);
	}

	private executeEntry(entry: ViewSwitcherEntry): ViewSwitcherKeyAction {
		this.close();
		let res: void | Promise<void>;
		try {
			res = entry.run();
		} catch (error) {
			return { handled: true, closed: true, executed: entry, error };
		}
		if (res && typeof (res as Promise<void>).then === "function") {
			const promise = (res as Promise<void>).then(() => { this.registry.recordUsage(entry.id); }, () => {});
			return { handled: true, closed: true, executed: entry, promise };
		}
		this.registry.recordUsage(entry.id);
		return { handled: true, closed: true, executed: entry };
	}

	handleKey(data: string): ViewSwitcherKeyAction {
		if (!this.isOpen) return { handled: false };
		if (isKeyRelease(data)) return { handled: true };
		if (matchesKey(data, "escape") || data === "\x1b") {
			this.close();
			return { handled: true, closed: true };
		}
		if (matchesKey(data, "enter") || data === "\r" || data === "\n") {
			const selected = this.getSelectedEntry();
			if (!selected) {
				this.close();
				return { handled: true, closed: true };
			}
			return this.executeEntry(selected);
		}
		if (matchesKey(data, "shift+tab") || data === "\x1b[Z") {
			this.cycleCategory(-1);
			return { handled: true };
		}
		if (matchesKey(data, "tab") || data === "\t") {
			this.cycleCategory(1);
			return { handled: true };
		}
		if (matchesKey(data, "up") || matchesKey(data, "ctrl+p") || data === "\x1b[A" || data === "\x10") {
			const count = this.getResults().length;
			if (count > 0) {
				this.selectedIndex = Math.max(0, this.selectedIndex - 1);
				this.clampSelection(count);
			}
			return { handled: true };
		}
		if (matchesKey(data, "down") || matchesKey(data, "ctrl+n") || data === "\x1b[B" || data === "\x0e") {
			const count = this.getResults().length;
			if (count > 0) {
				this.selectedIndex = Math.min(count - 1, this.selectedIndex + 1);
				this.clampSelection(count);
			}
			return { handled: true };
		}
		if (handleTextFieldKey(this.field, data, { multiline: false }) === "edited") {
			this.selectedIndex = 0;
			this.scrollOffset = 0;
		}
		return { handled: true };
	}

	handleMouseClick(x: number, y: number, hitRegions: readonly ViewSwitcherHitRegion[]): ViewSwitcherKeyAction {
		if (!this.isOpen) return { handled: false };
		const action = hitTestRegions(hitRegions, x, y);
		if (!action) return { handled: false };
		if (action.type === "close") {
			this.close();
			return { handled: true, closed: true };
		}
		if (action.type === "select_category") {
			this.setCategory(action.category);
			return { handled: true };
		}
		const target = this.getResults()[action.index];
		if (target && target.entry.id === action.entryId) {
			this.selectedIndex = action.index;
			return this.executeEntry(target.entry);
		}
		return { handled: true };
	}

	render(width: number, height: number, options?: { xOffset?: number; yOffset?: number }): { lines: string[]; hitRegions: ViewSwitcherHitRegion[] } {
		const boxW = Math.max(0, Math.floor(width));
		const boxH = Math.max(0, Math.floor(height));
		const xOffset = options?.xOffset ?? 0;
		const yOffset = options?.yOffset ?? 0;
		const hits = new HitRegistry<ViewSwitcherHitRegion["action"]>();
		if (boxW === 0 || boxH === 0) return { lines: [], hitRegions: [] };

		const glyphs = getGlyphs();
		const innerW = Math.max(0, boxW - 2);
		const title = "View Switcher";
		const rightLabel = "Esc";
		if (boxW >= 4 && boxH >= 1) {
			const maxRightW = Math.max(0, innerW - Math.min(visibleWidth(` ${title} `), Math.max(6, Math.floor(innerW * 0.55))) - 2);
			if (maxRightW >= 4) {
				const renderedRightW = Math.min(visibleWidth(` ${rightLabel} `), maxRightW);
				hits.add(xOffset + boxW - 1 - renderedRightW, yOffset, renderedRightW, 1, { type: "close" });
			}
		}

		const results = this.getResults();
		const bodyH = Math.max(0, boxH - 2);
		const showSearch = bodyH >= 1;
		const showPills = bodyH >= 2;
		const listHeight = Math.max(0, bodyH - (showSearch ? 1 : 0) - (showPills ? 1 : 0));
		this.lastVisibleRows = Math.max(1, listHeight);
		this.clampSelection(results.length);

		const bodyLines: string[] = [];
		const sanitizedQuery = sanitizeTerminalLine(this.field.value);

		if (showSearch) {
			const promptPrefix = paint(` ${glyphs.promptChevron} `, PALETTE.accent, PALETTE.bold);
			const countRight = paint(`${results.length} `, PALETTE.inkMuted);
			const availQueryW = Math.max(1, innerW - visibleWidth(promptPrefix) - visibleWidth(countRight) - 1);
			let queryRendered: string;
			if (!sanitizedQuery) {
				queryRendered = `${paint(" ", PALETTE.inverse)}${paint(truncateToWidth("Type to filter views, modes, or /commands...", Math.max(0, availQueryW - 1), "…"), PALETTE.inkMuted)}`;
			} else {
				const cursorIdx = Math.max(0, Math.min(this.field.cursor, sanitizedQuery.length));
				let start = 0;
				while (start < cursorIdx && visibleWidth(sanitizedQuery.slice(start, cursorIdx)) + 1 > availQueryW) start++;
				const before = sanitizedQuery.slice(start, cursorIdx);
				const at = sanitizedQuery.slice(cursorIdx, cursorIdx + 1) || " ";
				const after = truncateToWidth(sanitizedQuery.slice(cursorIdx + 1), Math.max(0, availQueryW - visibleWidth(before) - visibleWidth(at)), "");
				queryRendered = `${paint(before, PALETTE.ink)}${paint(at, PALETTE.inverse)}${paint(after, PALETTE.ink)}`;
			}
			bodyLines.push(fillRow(`${promptPrefix}${queryRendered}`, countRight, innerW));
		}

		if (showPills) {
			const pillsY = 1 + (showSearch ? 1 : 0);
			let pillX = 2;
			const pillParts: string[] = [];
			for (const cat of VIEW_SWITCHER_CATEGORY_FILTERS) {
				const label = CATEGORY_LABELS[cat];
				const w = visibleWidth(label);
				if (pillX - 1 < innerW) hits.add(xOffset + pillX, yOffset + pillsY, Math.min(w, innerW - (pillX - 1)), 1, { type: "select_category", category: cat });
				pillParts.push(this.categoryFilter === cat ? paint(label, PALETTE.accent, PALETTE.bold, PALETTE.underline) : paint(label, PALETTE.inkMuted));
				pillX += w + 3;
			}
			bodyLines.push(padRight(truncateToWidth(` ${pillParts.join(paint(" · ", PALETTE.border))}`, innerW, ""), innerW));
		}

		const listStartY = 1 + (showSearch ? 1 : 0) + (showPills ? 1 : 0);
		if (listHeight > 0) {
			const listLines: string[] = [];
			if (results.length === 0) {
				listLines.push(fitCell(paint("  No matching views or commands", PALETTE.inkMuted), innerW));
			} else {
				const slice = results.slice(this.scrollOffset, this.scrollOffset + listHeight);
				for (let i = 0; i < slice.length; i++) {
					const absIdx = this.scrollOffset + i;
					const entry = slice[i]!.entry;
					const isSelected = absIdx === this.selectedIndex;
					const activeDot = entry.isActive?.() ? (isSelected ? glyphs.diamond : paint(glyphs.diamond, PALETTE.success)) : " ";
					const [shortCat, catColor] = CATEGORY_PILL_STYLE[entry.category];
					const catPill = isSelected ? `[${shortCat}]` : paint(`[${shortCat}]`, catColor);
					const safeShortcut = entry.shortcut ? sanitizeTerminalLine(entry.shortcut) : "";
					const rightCol = `${catPill}${safeShortcut ? (isSelected ? ` ${safeShortcut} ` : ` ${paint(safeShortcut, PALETTE.inkMuted)} `) : " "}`;
					const leftAvail = Math.max(0, innerW - visibleWidth(rightCol) - 1);
					const safeSlash = entry.slashCommand ? sanitizeTerminalLine(entry.slashCommand) : "";
					let leftCol = ` ${activeDot} ${highlightQueryChars(sanitizeTerminalLine(entry.title), sanitizedQuery, isSelected)}${safeSlash ? (isSelected ? ` ${safeSlash}` : ` ${paint(safeSlash, PALETTE.info)}`) : ""}`;
					const baseW = visibleWidth(leftCol);
					const safeDesc = entry.description ? sanitizeTerminalLine(entry.description) : "";
					if (baseW + 4 < leftAvail && safeDesc) {
						const desc = truncateToWidth(safeDesc, leftAvail - baseW - 3, "…");
						leftCol += isSelected ? ` · ${desc}` : paint(` · ${desc}`, PALETTE.inkMuted);
					}
					const row = fillRow(leftCol, rightCol, innerW);
					listLines.push(isSelected ? paintSelectedRow(row) : row);
					hits.add(xOffset + 1, yOffset + listStartY + i, innerW, 1, { type: "select_row", index: absIdx, entryId: entry.id });
				}
			}
			while (listLines.length < listHeight) listLines.push(padRight("", innerW));
			bodyLines.push(...listLines);
		}

		const boxLines = renderBoxPane({
			title, rightLabel, bottomLeft: paint("↑↓ nav · Enter open · Tab filter · Esc close", PALETTE.inkMuted),
			width: Math.max(4, boxW), height: boxH, focused: true, lines: bodyLines,
		})
			.map(stripForcedBg)
			.slice(0, boxH)
			.map((line) => (visibleWidth(line) > boxW ? truncateToWidth(line, boxW, "") : line));
		return { lines: boxLines, hitRegions: hits.all() };
	}
}

export interface TransientOverlay {
	id: string;
	title: string;
	render?: (width: number, height: number) => string[];
	handleKey?: (data: string) => boolean;
	onClose?: () => void;
}

export interface WorkspaceOutputMode {
	id: string;
	title: string;
	badge?: string;
	onExit?: () => void;
}

export interface EscapeUnwindResult {
	consumed: boolean;
	closedType: "overlay" | "output-mode" | "none";
	closedId?: string;
}

export class ViewOverlayHost {
	private readonly overlayStack: TransientOverlay[] = [];
	private activeOutputMode: WorkspaceOutputMode | null = null;

	pushOverlay(overlay: TransientOverlay): void {
		const idx = this.overlayStack.findIndex((o) => o.id === overlay.id);
		if (idx >= 0) this.overlayStack.splice(idx, 1)[0]?.onClose?.();
		this.overlayStack.push(overlay);
	}

	popOverlay(): TransientOverlay | undefined {
		const popped = this.overlayStack.pop();
		popped?.onClose?.();
		return popped;
	}

	replaceOverlay(overlay: TransientOverlay): void {
		if (this.overlayStack.length > 0) this.overlayStack.pop()?.onClose?.();
		this.pushOverlay(overlay);
	}

	clearOverlays(): void { while (this.overlayStack.length > 0) this.overlayStack.pop()?.onClose?.(); }
	getTopOverlay(): TransientOverlay | undefined { return this.overlayStack[this.overlayStack.length - 1]; }
	getOverlays(): readonly TransientOverlay[] { return this.overlayStack; }
	hasOverlay(): boolean { return this.overlayStack.length > 0; }
	getOutputMode(): WorkspaceOutputMode | null { return this.activeOutputMode; }
	isOutputModeActive(id?: string): boolean { return this.activeOutputMode !== null && (id === undefined || this.activeOutputMode.id === id); }
	handleKey(data: string): boolean { return Boolean(this.getTopOverlay()?.handleKey?.(data)); }
	renderTopOverlay(width: number, height: number): string[] | null {
		const top = this.getTopOverlay();
		return top?.render ? top.render(width, height).map(sanitizeTerminalLine) : null;
	}

	setOutputMode(mode: WorkspaceOutputMode): void {
		if (this.activeOutputMode && this.activeOutputMode.id !== mode.id) this.activeOutputMode.onExit?.();
		this.activeOutputMode = mode;
	}

	clearOutputMode(): WorkspaceOutputMode | undefined {
		if (!this.activeOutputMode) return undefined;
		const prev = this.activeOutputMode;
		this.activeOutputMode = null;
		prev.onExit?.();
		return prev;
	}

	handleEscape(): EscapeUnwindResult {
		if (this.overlayStack.length > 0) return { consumed: true, closedType: "overlay", closedId: this.popOverlay()!.id };
		if (this.activeOutputMode) return { consumed: true, closedType: "output-mode", closedId: this.clearOutputMode()!.id };
		return { consumed: false, closedType: "none" };
	}

	formatActiveViewBadge(): string {
		return formatActiveViewBadge({ overlay: this.getTopOverlay() ?? null, outputMode: this.activeOutputMode });
	}
}

export function formatActiveViewBadge(
	source: ViewOverlayHost | { overlay?: TransientOverlay | null; outputMode?: WorkspaceOutputMode | null },
): string {
	const overlay = source instanceof ViewOverlayHost ? source.getTopOverlay() ?? null : source.overlay ?? null;
	const outputMode = source instanceof ViewOverlayHost ? source.getOutputMode() : source.outputMode ?? null;
	const parts: string[] = [];
	if (outputMode) parts.push(paint(`[4:${sanitizeTerminalLine(outputMode.badge ?? outputMode.title)}]`, PALETTE.info, PALETTE.bold));
	if (overlay) parts.push(paint(`[${sanitizeTerminalLine(overlay.title)}]`, PALETTE.accent, PALETTE.bold));
	return parts.join(" ");
}
