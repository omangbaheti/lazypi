import {
	fuzzyMatch,
	isKeyRelease,
	matchesKey,
	truncateToWidth,
	visibleWidth,
} from "@earendil-works/pi-tui";
import {
	PALETTE,
	fillRow,
	padRight,
	paint,
	paintSelectedRow,
	renderBoxPane,
	sanitizeTerminalLine,
	stripForcedBg,
} from "./ansi.ts";
import { cycleItem } from "./key-match.ts";
import { highlightQueryChars } from "./modals.ts";
import { getGlyphs } from "./terminal.ts";

export type ViewSwitcherCategory = "view" | "mode" | "command" | "session" | "tool";
export type ViewSwitcherCategoryFilter = "all" | "view" | "mode" | "command" | "session" | "tool";
export type ViewSwitcherModeTarget = "overlay" | "output-mode";

export const VIEW_SWITCHER_CATEGORY_FILTERS: readonly ViewSwitcherCategoryFilter[] = [
	"all",
	"view",
	"mode",
	"command",
	"session",
	"tool",
];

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

function normalizeSlashName(raw: string): string {
	return raw.trim().replace(/^\/+/, "").toLowerCase();
}

export class ViewSwitcherRegistry {
	private readonly entries = new Map<string, ViewSwitcherEntry>();
	private readonly mruOrder: string[] = [];

	register(entry: ViewSwitcherEntry): this {
		this.entries.set(entry.id, entry);
		return this;
	}

	registerMany(entries: readonly ViewSwitcherEntry[]): this {
		for (const entry of entries) {
			this.register(entry);
		}
		return this;
	}

	unregister(id: string): boolean {
		const removed = this.entries.delete(id);
		if (removed) {
			const idx = this.mruOrder.indexOf(id);
			if (idx >= 0) this.mruOrder.splice(idx, 1);
		}
		return removed;
	}

	get(id: string): ViewSwitcherEntry | undefined {
		return this.entries.get(id);
	}

	has(id: string): boolean {
		return this.entries.has(id);
	}

	list(categoryFilter?: ViewSwitcherCategoryFilter | ViewSwitcherCategory): ViewSwitcherEntry[] {
		const all = Array.from(this.entries.values());
		if (!categoryFilter || categoryFilter === "all") return all;
		return all.filter((e) => e.category === categoryFilter);
	}

	recordUsage(id: string): void {
		if (!this.entries.has(id)) return;
		const existing = this.mruOrder.indexOf(id);
		if (existing >= 0) this.mruOrder.splice(existing, 1);
		this.mruOrder.unshift(id);
	}

	getMruOrder(): readonly string[] {
		return this.mruOrder;
	}

	clearMru(): void {
		this.mruOrder.length = 0;
	}

	findBySlashCommand(command: string): ViewSwitcherEntry | undefined {
		const target = normalizeSlashName(command);
		if (!target) return undefined;
		for (const entry of this.entries.values()) {
			if (entry.slashCommand && normalizeSlashName(entry.slashCommand) === target) {
				return entry;
			}
		}
		for (const entry of this.entries.values()) {
			if (entry.aliases) {
				for (const alias of entry.aliases) {
					if (normalizeSlashName(alias) === target) {
						return entry;
					}
				}
			}
		}
		return undefined;
	}

	query(rawQuery: string, options: ViewSwitcherQueryOptions = {}): ViewSwitcherQueryResult[] {
		const candidates = this.list(options.category);
		const trimmed = rawQuery.trim();
		const mruIndex = new Map<string, number>();
		for (let i = 0; i < this.mruOrder.length; i++) {
			mruIndex.set(this.mruOrder[i]!, i);
		}

		if (!trimmed) {
			const results: ViewSwitcherQueryResult[] = candidates.map((entry, idx) => {
				const rank = mruIndex.has(entry.id) ? mruIndex.get(entry.id)! : null;
				return {
					entry,
					score: rank !== null ? rank : 10000 + idx,
					mruRank: rank,
					matchedField: "none",
				};
			});
			results.sort((a, b) => a.score - b.score);
			return options.limit !== undefined ? results.slice(0, options.limit) : results;
		}

		const normalizedQuery = trimmed.replace(/^\/+/, "");
		if (trimmed.startsWith("/") && !normalizedQuery) {
			const slashResults: ViewSwitcherQueryResult[] = candidates
				.filter((entry) => Boolean(entry.slashCommand))
				.map((entry, idx) => {
					const rank = mruIndex.has(entry.id) ? mruIndex.get(entry.id)! : null;
					return {
						entry,
						score: rank !== null ? rank : 10000 + idx,
						mruRank: rank,
						matchedField: "slashCommand",
					};
				});
			slashResults.sort((a, b) => a.score - b.score);
			return options.limit !== undefined ? slashResults.slice(0, options.limit) : slashResults;
		}
		const lowerQuery = normalizedQuery.toLowerCase();
		const matched: ViewSwitcherQueryResult[] = [];

		for (const entry of candidates) {
			let bestScore = Number.POSITIVE_INFINITY;
			let bestField: ViewSwitcherQueryResult["matchedField"] = "none";

			const consider = (
				text: string | undefined,
				field: ViewSwitcherQueryResult["matchedField"],
				fieldPenalty: number,
				isSlashLike = false,
			) => {
				if (!text) return;
				const candidateText = isSlashLike ? normalizeSlashName(text) : text;
				const q = isSlashLike ? normalizedQuery : trimmed;
				if (!q) return;

				// Exact match bonus
				if (candidateText.toLowerCase() === lowerQuery) {
					const exactScore = -100 + fieldPenalty;
					if (exactScore < bestScore) {
						bestScore = exactScore;
						bestField = field;
					}
					return;
				}

				const res = fuzzyMatch(q, candidateText);
				if (res.matches) {
					const total = res.score + fieldPenalty;
					if (total < bestScore) {
						bestScore = total;
						bestField = field;
					}
				}
			};

			consider(entry.slashCommand, "slashCommand", 0, true);
			if (entry.aliases) {
				for (const alias of entry.aliases) {
					consider(alias, "alias", 2, true);
				}
			}
			consider(entry.title, "title", 1);
			consider(entry.category, "category", 12);
			consider(entry.description, "description", 18);

			if (Number.isFinite(bestScore)) {
				const rank = mruIndex.has(entry.id) ? mruIndex.get(entry.id)! : null;
				// Small MRU boost (lower score is better in pi-tui fuzzyMatch)
				const mruBoost = rank !== null ? Math.max(1, 10 - rank) * 0.5 : 0;
				matched.push({
					entry,
					score: bestScore - mruBoost,
					mruRank: rank,
					matchedField: bestField,
				});
			}
		}

		matched.sort((a, b) => {
			if (a.score !== b.score) return a.score - b.score;
			const aMru = a.mruRank ?? Number.POSITIVE_INFINITY;
			const bMru = b.mruRank ?? Number.POSITIVE_INFINITY;
			if (aMru !== bMru) return aMru - bMru;
			return a.entry.title.localeCompare(b.entry.title);
		});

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

export function createDefaultViewEntries(handlers: DefaultViewHandlers = {}): ViewSwitcherEntry[] {
	const checkActive = (id: string) =>
		handlers.isActive ? () => Boolean(handlers.isActive!(id)) : undefined;

	return [
		{
			id: "review",
			title: "Diff Review",
			slashCommand: "/review",
			aliases: ["diff-review", "pr-review"],
			category: "view",
			description: "Interactive hunk-by-hunk diff review in [4] workspace",
			shortcut: "g r",
			modeTarget: "output-mode",
			enabled: Boolean(handlers.review),
			isActive: checkActive("review"),
			run: handlers.review ?? noop,
		},
		{
			id: "kanban",
			title: "Org Kanban",
			slashCommand: "/kanban",
			aliases: ["board", "org-kanban"],
			category: "view",
			description: "Org-mode taskboard columns & status triage",
			shortcut: "g k",
			modeTarget: "output-mode",
			enabled: Boolean(handlers.kanban),
			isActive: checkActive("kanban"),
			run: handlers.kanban ?? noop,
		},
		{
			id: "btw",
			title: "Side-Question Overlay",
			slashCommand: "/btw",
			aliases: ["aside", "side"],
			category: "command",
			description: "Ask a transient side question without polluting main thread",
			shortcut: "g b",
			modeTarget: "overlay",
			enabled: Boolean(handlers.btw),
			isActive: checkActive("btw"),
			run: handlers.btw ?? noop,
		},
		{
			id: "handoff",
			title: "Sibling Handoff",
			slashCommand: "/handoff",
			aliases: ["ho", "sibling"],
			category: "session",
			description: "Hand off current context into a fresh sibling session",
			modeTarget: "overlay",
			enabled: Boolean(handlers.handoff),
			isActive: checkActive("handoff"),
			run: handlers.handoff ?? noop,
		},
		{
			id: "workflows",
			title: "Loops & Topologies",
			slashCommand: "/workflows",
			aliases: ["wf", "loops"],
			category: "mode",
			description: "Inspect and control active agent loops and topologies",
			shortcut: "g w",
			modeTarget: "output-mode",
			enabled: Boolean(handlers.workflows),
			isActive: checkActive("workflows"),
			run: handlers.workflows ?? noop,
		},
		{
			id: "quota",
			title: "Usage & Quota",
			slashCommand: "/quota",
			aliases: ["usage", "limits"],
			category: "view",
			description: "Provider token usage, rate limits, and quota breakdown",
			shortcut: "g q",
			modeTarget: "output-mode",
			enabled: Boolean(handlers.quota),
			isActive: checkActive("quota"),
			run: handlers.quota ?? noop,
		},
		{
			id: "apply-preset",
			title: "Apply Preset In-Place",
			slashCommand: "/apply-preset",
			aliases: ["ap", "preset-apply"],
			category: "mode",
			description: "Apply a subagent preset model and thinking budget in-place",
			modeTarget: "overlay",
			enabled: Boolean(handlers.applyPreset),
			isActive: checkActive("apply-preset"),
			run: handlers.applyPreset ?? noop,
		},
		{
			id: "remote",
			title: "Remote Herdr",
			slashCommand: "/remote",
			aliases: ["herdr", "ssh"],
			category: "tool",
			description: "Connect and manage remote Herdr workspaces",
			modeTarget: "overlay",
			enabled: Boolean(handlers.remote),
			isActive: checkActive("remote"),
			run: handlers.remote ?? noop,
		},
		{
			id: "emacs",
			title: "Emacs Companion",
			slashCommand: "/emacs",
			aliases: ["vterm", "elisp"],
			category: "tool",
			description: "Sync buffers, jump to definitions, and drive Emacs companion",
			modeTarget: "overlay",
			enabled: Boolean(handlers.emacs),
			isActive: checkActive("emacs"),
			run: handlers.emacs ?? noop,
		},
		{
			id: "presets",
			title: "Presets Modal",
			slashCommand: "/presets",
			aliases: ["subagents"],
			category: "command",
			description: "Configure and edit @preset subagent definitions",
			modeTarget: "overlay",
			enabled: Boolean(handlers.presets),
			isActive: checkActive("presets"),
			run: handlers.presets ?? noop,
		},
	];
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
	if (!match) return null;
	const rawName = match[1]!;
	const args = (match[2] ?? "").trim();
	return {
		command: rawName.toLowerCase(),
		rawCommand: `/${rawName}`,
		args,
	};
}

export type SlashDispatchResult =
	| { handled: true; entry: ViewSwitcherEntry; command: string; args: string }
	| { handled: false; parsed: ParsedSlashDispatch | null };

export async function dispatchSlashCommand(
	input: string,
	registry: ViewSwitcherRegistry,
): Promise<SlashDispatchResult> {
	const parsed = parseSlashDispatch(input);
	if (!parsed) {
		return { handled: false, parsed: null };
	}
	const entry = registry.findBySlashCommand(parsed.command);
	if (!entry || entry.enabled === false) {
		return { handled: false, parsed };
	}
	registry.recordUsage(entry.id);
	await entry.run(parsed.args || undefined);
	return {
		handled: true,
		entry,
		command: parsed.command,
		args: parsed.args,
	};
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

const CATEGORY_LABELS: Record<ViewSwitcherCategoryFilter, string> = {
	all: "All",
	view: "Views",
	mode: "Modes",
	command: "Commands",
	session: "Sessions",
	tool: "Tools",
};

function formatCategoryPill(category: ViewSwitcherCategory, isSelected: boolean): string {
	const short =
		category === "command"
			? "cmd"
			: category === "session"
				? "sess"
				: category;
	const label = `[${short}]`;
	if (isSelected) return label;
	const color =
		category === "view"
			? PALETTE.info
			: category === "mode"
				? PALETTE.magenta
				: category === "command"
					? PALETTE.accent
					: category === "session"
						? PALETTE.success
						: PALETTE.inkMuted;
	return paint(label, color);
}

export class ViewSwitcherModalController {
	public isOpen = false;
	public query = "";
	public cursor = 0;
	public selectedIndex = 0;
	public scrollOffset = 0;
	public categoryFilter: ViewSwitcherCategoryFilter = "all";
	private lastVisibleRows = 8;
	private readonly registry: ViewSwitcherRegistry;

	constructor(registry: ViewSwitcherRegistry) {
		this.registry = registry;
	}

	open(initialQuery = "", category: ViewSwitcherCategoryFilter = "all"): void {
		this.isOpen = true;
		this.query = initialQuery;
		this.cursor = initialQuery.length;
		this.categoryFilter = category;
		this.selectedIndex = 0;
		this.scrollOffset = 0;
	}

	close(): void {
		this.isOpen = false;
	}

	getResults(): ViewSwitcherQueryResult[] {
		return this.registry.query(this.query, { category: this.categoryFilter });
	}

	getSelectedEntry(): ViewSwitcherEntry | undefined {
		const results = this.getResults();
		if (results.length === 0) return undefined;
		const clamped = Math.max(0, Math.min(this.selectedIndex, results.length - 1));
		return results[clamped]?.entry;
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
		if (resultCount <= 0) {
			this.selectedIndex = 0;
			this.scrollOffset = 0;
			return;
		}
		this.selectedIndex = Math.max(0, Math.min(this.selectedIndex, resultCount - 1));
		const maxVisible = Math.max(1, this.lastVisibleRows);
		if (this.selectedIndex < this.scrollOffset) {
			this.scrollOffset = this.selectedIndex;
		} else if (this.selectedIndex >= this.scrollOffset + maxVisible) {
			this.scrollOffset = this.selectedIndex - maxVisible + 1;
		}
		const maxScroll = Math.max(0, resultCount - maxVisible);
		if (this.scrollOffset > maxScroll) {
			this.scrollOffset = maxScroll;
		}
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
			const safePromise = (res as Promise<void>).then(
				() => {
					this.registry.recordUsage(entry.id);
				},
				() => {
					// Safely swallow rejection so async view errors do not crash the TUI
				},
			);
			return { handled: true, closed: true, executed: entry, promise: safePromise };
		}
		this.registry.recordUsage(entry.id);
		return { handled: true, closed: true, executed: entry };
	}

	handleKey(data: string): ViewSwitcherKeyAction {
		if (!this.isOpen) return { handled: false };
		if (isKeyRelease(data)) return { handled: true };

		// Escape -> close
		if (matchesKey(data, "escape") || data === "\x1b") {
			this.close();
			return { handled: true, closed: true };
		}

		// Enter -> execute selected & close
		if (matchesKey(data, "enter") || data === "\r" || data === "\n") {
			const selected = this.getSelectedEntry();
			if (!selected) {
				this.close();
				return { handled: true, closed: true };
			}
			return this.executeEntry(selected);
		}

		// Shift+Tab / Tab -> cycle category filter
		if (matchesKey(data, "shift+tab") || data === "\x1b[Z") {
			this.cycleCategory(-1);
			return { handled: true };
		}
		if (matchesKey(data, "tab") || data === "\t") {
			this.cycleCategory(1);
			return { handled: true };
		}

		// Ctrl+U -> clear query
		if (matchesKey(data, "ctrl+u") || data === "\x15") {
			this.query = "";
			this.cursor = 0;
			this.selectedIndex = 0;
			this.scrollOffset = 0;
			return { handled: true };
		}

		// Ctrl+W -> delete word backward
		if (matchesKey(data, "ctrl+w") || data === "\x17") {
			if (this.cursor > 0) {
				const before = this.query.slice(0, this.cursor);
				const trimmedRight = before.replace(/\s+$/, "");
				const newBefore = trimmedRight.replace(/[^\s]+$/, "");
				this.query = newBefore + this.query.slice(this.cursor);
				this.cursor = newBefore.length;
				this.selectedIndex = 0;
				this.scrollOffset = 0;
			}
			return { handled: true };
		}

		// Up / Ctrl+P
		if (
			matchesKey(data, "up") ||
			matchesKey(data, "ctrl+p") ||
			data === "\x1b[A" ||
			data === "\x10"
		) {
			const count = this.getResults().length;
			if (count > 0) {
				this.selectedIndex = Math.max(0, this.selectedIndex - 1);
				this.clampSelection(count);
			}
			return { handled: true };
		}

		// Down / Ctrl+N
		if (
			matchesKey(data, "down") ||
			matchesKey(data, "ctrl+n") ||
			data === "\x1b[B" ||
			data === "\x0e"
		) {
			const count = this.getResults().length;
			if (count > 0) {
				this.selectedIndex = Math.min(count - 1, this.selectedIndex + 1);
				this.clampSelection(count);
			}
			return { handled: true };
		}

		// Backspace
		if (matchesKey(data, "backspace") || data === "\x7f" || data === "\b") {
			if (this.cursor > 0) {
				this.query = this.query.slice(0, this.cursor - 1) + this.query.slice(this.cursor);
				this.cursor--;
				this.selectedIndex = 0;
				this.scrollOffset = 0;
			}
			return { handled: true };
		}

		// Delete
		if (matchesKey(data, "delete") || data === "\x1b[3~") {
			if (this.cursor < this.query.length) {
				this.query = this.query.slice(0, this.cursor) + this.query.slice(this.cursor + 1);
				this.selectedIndex = 0;
				this.scrollOffset = 0;
			}
			return { handled: true };
		}

		// Cursor movement Left/Right/Home/End
		if (matchesKey(data, "left") || data === "\x1b[D") {
			this.cursor = Math.max(0, this.cursor - 1);
			return { handled: true };
		}
		if (matchesKey(data, "right") || data === "\x1b[C") {
			this.cursor = Math.min(this.query.length, this.cursor + 1);
			return { handled: true };
		}
		if (matchesKey(data, "home") || matchesKey(data, "ctrl+a") || data === "\x1b[H" || data === "\x01") {
			this.cursor = 0;
			return { handled: true };
		}
		if (matchesKey(data, "end") || matchesKey(data, "ctrl+e") || data === "\x1b[F" || data === "\x05") {
			this.cursor = this.query.length;
			return { handled: true };
		}

		// Printable characters (ignore other escape/control sequences)
		if (data.length > 0 && !data.startsWith("\x1b") && !/[\x00-\x1f\x7f]/.test(data)) {
			this.query = this.query.slice(0, this.cursor) + data + this.query.slice(this.cursor);
			this.cursor += data.length;
			this.selectedIndex = 0;
			this.scrollOffset = 0;
			return { handled: true };
		}

		// Consume non-actionable/unknown keys while open so keys never leak to underlying panes
		return { handled: true };
	}

	handleMouseClick(
		x: number,
		y: number,
		hitRegions: readonly ViewSwitcherHitRegion[],
	): ViewSwitcherKeyAction {
		if (!this.isOpen) return { handled: false };
		for (const region of hitRegions) {
			if (
				x >= region.x &&
				x < region.x + region.width &&
				y >= region.y &&
				y < region.y + region.height
			) {
				if (region.action.type === "close") {
					this.close();
					return { handled: true, closed: true };
				}
				if (region.action.type === "select_category") {
					this.setCategory(region.action.category);
					return { handled: true };
				}
				if (region.action.type === "select_row") {
					const results = this.getResults();
					const target = results[region.action.index];
					if (target && target.entry.id === region.action.entryId) {
						this.selectedIndex = region.action.index;
						return this.executeEntry(target.entry);
					}
					return { handled: true };
				}
			}
		}
		return { handled: false };
	}

	render(
		width: number,
		height: number,
		options?: { xOffset?: number; yOffset?: number },
	): { lines: string[]; hitRegions: ViewSwitcherHitRegion[] } {
		const boxW = Math.max(0, Math.floor(width));
		const boxH = Math.max(0, Math.floor(height));
		const xOffset = options?.xOffset ?? 0;
		const yOffset = options?.yOffset ?? 0;
		const hitRegions: ViewSwitcherHitRegion[] = [];

		if (boxW === 0 || boxH === 0) {
			return { lines: [], hitRegions };
		}

		const glyphs = getGlyphs();
		const innerW = Math.max(0, boxW - 2);
		const title = "View Switcher · M-x";
		const rightLabel = "Esc";

		// Only emit close-button hit region when renderBoxPane actually renders rightLabel
		if (boxW >= 4 && boxH >= 1) {
			const rawTitleW = visibleWidth(` ${title} `);
			const rawRightW = visibleWidth(` ${rightLabel} `);
			const minTitleBudget = Math.min(rawTitleW, Math.max(6, Math.floor(innerW * 0.55)));
			const maxRightW = Math.max(0, innerW - minTitleBudget - 2);
			if (maxRightW >= 4) {
				const renderedRightW = rawRightW > maxRightW ? maxRightW : rawRightW;
				hitRegions.push({
					x: xOffset + boxW - 1 - renderedRightW,
					y: yOffset,
					width: renderedRightW,
					height: 1,
					action: { type: "close" },
				});
			}
		}

		const results = this.getResults();
		const bodyH = Math.max(0, boxH - 2);
		const showSearch = bodyH >= 1;
		const showPills = bodyH >= 2;
		const showFooter = bodyH >= 4;
		const listHeight = Math.max(
			0,
			bodyH - (showSearch ? 1 : 0) - (showPills ? 1 : 0) - (showFooter ? 1 : 0),
		);
		this.lastVisibleRows = Math.max(1, listHeight);
		this.clampSelection(results.length);

		const bodyLines: string[] = [];

		// 1. Search input row (y = 1 inside box)
		const sanitizedQuery = sanitizeTerminalLine(this.query);
		if (showSearch) {
			const promptPrefix = paint(` ${glyphs.promptChevron} `, PALETTE.accent, PALETTE.bold);
			const countRight = paint(`${results.length} `, PALETTE.inkMuted);
			const availQueryW = Math.max(
				1,
				innerW - visibleWidth(promptPrefix) - visibleWidth(countRight) - 1,
			);

			let queryRendered: string;
			if (sanitizedQuery.length === 0) {
				const placeholder = truncateToWidth(
					"Type to filter views, modes, or /commands...",
					Math.max(0, availQueryW - 1),
					"…",
				);
				queryRendered = `${paint(" ", PALETTE.inverse)}${paint(placeholder, PALETTE.inkMuted)}`;
			} else {
				const cursorIdx = Math.max(0, Math.min(this.cursor, sanitizedQuery.length));
				let start = 0;
				while (
					start < cursorIdx &&
					visibleWidth(sanitizedQuery.slice(start, cursorIdx)) + 1 > availQueryW
				) {
					start++;
				}
				const beforeCursor = sanitizedQuery.slice(start, cursorIdx);
				const atCursor = sanitizedQuery.slice(cursorIdx, cursorIdx + 1) || " ";
				const remAfter = Math.max(
					0,
					availQueryW - visibleWidth(beforeCursor) - visibleWidth(atCursor),
				);
				const afterCursor = truncateToWidth(sanitizedQuery.slice(cursorIdx + 1), remAfter, "");
				queryRendered = `${paint(beforeCursor, PALETTE.ink)}${paint(atCursor, PALETTE.inverse)}${paint(afterCursor, PALETTE.ink)}`;
			}
			const searchRow = fillRow(`${promptPrefix}${queryRendered}`, countRight, innerW);
			bodyLines.push(searchRow);
		}

		// 2. Category pills row (y = 2 inside box)
		if (showPills) {
			const pillsY = 1 + (showSearch ? 1 : 0);
			let pillCursorX = 2; // 1 for left border + 1 leading space
			const pillParts: string[] = [];
			for (const cat of VIEW_SWITCHER_CATEGORY_FILTERS) {
				const label = CATEGORY_LABELS[cat];
				const active = this.categoryFilter === cat;
				const plainText = active ? `[${label}]` : ` ${label} `;
				const styled = active
					? paint(plainText, PALETTE.accent, PALETTE.bold)
					: paint(plainText, PALETTE.inkMuted);
				const w = visibleWidth(plainText);
				const pillStartInner = pillCursorX - 1;
				if (pillStartInner < innerW) {
					const clippedW = Math.min(w, innerW - pillStartInner);
					if (clippedW > 0) {
						hitRegions.push({
							x: xOffset + pillCursorX,
							y: yOffset + pillsY,
							width: clippedW,
							height: 1,
							action: { type: "select_category", category: cat },
						});
					}
				}
				pillParts.push(styled);
				pillCursorX += w + 1;
			}
			const pillsRow = padRight(truncateToWidth(` ${pillParts.join(" ")}`, innerW, ""), innerW);
			bodyLines.push(pillsRow);
		}

		// 3. Scrollable results list
		const listStartY = 1 + (showSearch ? 1 : 0) + (showPills ? 1 : 0);
		const listLines: string[] = [];
		if (listHeight > 0) {
			if (results.length === 0) {
				listLines.push(
					padRight(
						truncateToWidth(paint("  No matching views or commands", PALETTE.inkMuted), innerW, "…"),
						innerW,
					),
				);
			} else {
				const slice = results.slice(this.scrollOffset, this.scrollOffset + listHeight);
				for (let i = 0; i < slice.length; i++) {
					const absIdx = this.scrollOffset + i;
					const item = slice[i]!;
					const entry = item.entry;
					const isSelected = absIdx === this.selectedIndex;
					const isActive = Boolean(entry.isActive?.());

					const activeDot = isActive
						? isSelected
							? glyphs.diamond
							: paint(glyphs.diamond, PALETTE.success)
						: " ";
					const safeTitle = sanitizeTerminalLine(entry.title);
					const safeSlash = entry.slashCommand ? sanitizeTerminalLine(entry.slashCommand) : "";
					const safeDesc = entry.description ? sanitizeTerminalLine(entry.description) : "";
					const safeShortcut = entry.shortcut ? sanitizeTerminalLine(entry.shortcut) : "";

					const titleText = highlightQueryChars(safeTitle, sanitizedQuery, isSelected);
					const slashText = safeSlash
						? isSelected
							? ` ${safeSlash}`
							: ` ${paint(safeSlash, PALETTE.info)}`
						: "";
					const catPill = formatCategoryPill(entry.category, isSelected);
					const shortcutText = safeShortcut
						? isSelected
							? ` ${safeShortcut} `
							: ` ${paint(safeShortcut, PALETTE.inkMuted)} `
						: " ";

					const rightCol = `${catPill}${shortcutText}`;
					const rightW = visibleWidth(rightCol);
					const leftAvail = Math.max(0, innerW - rightW - 1);

					const baseLeft = ` ${activeDot} ${titleText}${slashText}`;
					const baseW = visibleWidth(baseLeft);
					let leftCol = baseLeft;
					if (baseW + 4 < leftAvail && safeDesc) {
						const descAvail = leftAvail - baseW - 3;
						const desc = truncateToWidth(safeDesc, descAvail, "…");
						leftCol += isSelected ? ` · ${desc}` : paint(` · ${desc}`, PALETTE.inkMuted);
					}

					const row = fillRow(leftCol, rightCol, innerW);
					listLines.push(isSelected ? paintSelectedRow(row) : row);

					if (innerW > 0) {
						hitRegions.push({
							x: xOffset + 1,
							y: yOffset + listStartY + i,
							width: innerW,
							height: 1,
							action: { type: "select_row", index: absIdx, entryId: entry.id },
						});
					}
				}
			}

			while (listLines.length < listHeight) {
				listLines.push(padRight("", innerW));
			}
			bodyLines.push(...listLines);
		}

		// 4. Footer hints
		if (showFooter) {
			const footerText = paint(
				" ↑↓/C-p/C-n nav · Enter run · Tab filter · C-u clear · Esc close",
				PALETTE.inkMuted,
			);
			const footerRow = padRight(truncateToWidth(footerText, innerW, "…"), innerW);
			bodyLines.push(footerRow);
		}

		const rawBoxLines = renderBoxPane({
			title,
			rightLabel,
			width: Math.max(4, boxW),
			height: boxH,
			focused: true,
			lines: bodyLines,
		}).map(stripForcedBg);

		const boxLines = rawBoxLines
			.slice(0, boxH)
			.map((line) => (visibleWidth(line) > boxW ? truncateToWidth(line, boxW, "") : line));

		return { lines: boxLines, hitRegions };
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
		const existingIdx = this.overlayStack.findIndex((o) => o.id === overlay.id);
		if (existingIdx >= 0) {
			const existing = this.overlayStack[existingIdx];
			existing?.onClose?.();
			this.overlayStack.splice(existingIdx, 1);
		}
		this.overlayStack.push(overlay);
	}

	popOverlay(): TransientOverlay | undefined {
		const popped = this.overlayStack.pop();
		if (popped) {
			popped.onClose?.();
		}
		return popped;
	}

	replaceOverlay(overlay: TransientOverlay): void {
		if (this.overlayStack.length > 0) {
			const prev = this.overlayStack.pop();
			prev?.onClose?.();
		}
		this.pushOverlay(overlay);
	}

	clearOverlays(): void {
		while (this.overlayStack.length > 0) {
			const popped = this.overlayStack.pop();
			popped?.onClose?.();
		}
	}

	getTopOverlay(): TransientOverlay | undefined {
		return this.overlayStack[this.overlayStack.length - 1];
	}

	getOverlays(): readonly TransientOverlay[] {
		return this.overlayStack;
	}

	hasOverlay(): boolean {
		return this.overlayStack.length > 0;
	}

	setOutputMode(mode: WorkspaceOutputMode): void {
		if (this.activeOutputMode && this.activeOutputMode.id !== mode.id) {
			this.activeOutputMode.onExit?.();
		}
		this.activeOutputMode = mode;
	}

	clearOutputMode(): WorkspaceOutputMode | undefined {
		if (!this.activeOutputMode) return undefined;
		const prev = this.activeOutputMode;
		this.activeOutputMode = null;
		prev.onExit?.();
		return prev;
	}

	getOutputMode(): WorkspaceOutputMode | null {
		return this.activeOutputMode;
	}

	isOutputModeActive(id?: string): boolean {
		if (!this.activeOutputMode) return false;
		return id === undefined ? true : this.activeOutputMode.id === id;
	}

	handleKey(data: string): boolean {
		const top = this.getTopOverlay();
		if (!top?.handleKey) return false;
		return Boolean(top.handleKey(data));
	}

	renderTopOverlay(width: number, height: number): string[] | null {
		const top = this.getTopOverlay();
		if (!top?.render) return null;
		return top.render(width, height).map(sanitizeTerminalLine);
	}

	handleEscape(): EscapeUnwindResult {
		if (this.overlayStack.length > 0) {
			const popped = this.popOverlay()!;
			return { consumed: true, closedType: "overlay", closedId: popped.id };
		}
		if (this.activeOutputMode) {
			const prev = this.clearOutputMode()!;
			return { consumed: true, closedType: "output-mode", closedId: prev.id };
		}
		return { consumed: false, closedType: "none" };
	}

	formatActiveViewBadge(): string {
		return formatActiveViewBadge({
			overlay: this.getTopOverlay() ?? null,
			outputMode: this.activeOutputMode,
		});
	}
}

export function formatActiveViewBadge(
	source:
		| ViewOverlayHost
		| { overlay?: TransientOverlay | null; outputMode?: WorkspaceOutputMode | null },
): string {
	const overlay = source instanceof ViewOverlayHost ? source.getTopOverlay() ?? null : source.overlay ?? null;
	const outputMode = source instanceof ViewOverlayHost ? source.getOutputMode() : source.outputMode ?? null;

	const parts: string[] = [];
	if (outputMode) {
		const label = sanitizeTerminalLine(outputMode.badge ?? outputMode.title);
		parts.push(paint(`[4:${label}]`, PALETTE.info, PALETTE.bold));
	}
	if (overlay) {
		const safeTitle = sanitizeTerminalLine(overlay.title);
		parts.push(paint(`[${safeTitle}]`, PALETTE.accent, PALETTE.bold));
	}
	return parts.join(" ");
}
