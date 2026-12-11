import { existsSync, readFileSync } from "node:fs";
import type { Theme } from "@earendil-works/pi-coding-agent";
import {
	compositeTuiLine,
	type Component,
	type Focusable,
	fuzzyMatch,
	matchesKey,
	truncateToWidth,
	type TUI,
	type TuiMouseEvent,
	type TuiMouseEventResult,
	visibleWidth,
} from "@earendil-works/pi-tui";
import {
	PALETTE,
	fillRow,
	formatRelativeAge,
	joinColumns,
	padRight,
	paint,
	renderBoxPane,
	wrapPlain,
} from "./ansi.ts";
import { isAskUserQuestionTool } from "./ask-user-question.ts";
import type { CheckpointStore } from "./checkpoints.ts";
import type { ExtensionsManager } from "./extensions-manager.ts";
import type { FuzzyCommandEngine } from "./fuzzy-commands.ts";
import { normalizeDiffPath } from "./git.ts";
import { TranscriptMarkdownRenderer } from "./markdown.ts";
import {
	extractPrintableInput,
	isKittyKeyRelease,
	PromptInput,
	type PromptSubmitEvent,
} from "./prompt-input.ts";
import { formatSkillStateLabel } from "./supi-skills-store.ts";
import type {
	Checkpoint,
	CheckpointFilter,
	DiffScope,
	ExtensionsTab,
	FileDiffRecord,
	GitSummary,
	HitRegion,
	InputFocus,
	OutputTab,
	PaneId,
	SkillConfigScope,
	SkillInvocationState,
	SkillSortMode,
	SkillStateSource,
} from "./types.ts";

export interface WorkspaceCallbacks {
	onSubmitPrompt(event: PromptSubmitEvent): void;
	onToggleZen(): void;
	onToggleExtCollapse(collapsed: boolean): void;
	onExtensionsTabChange(tab: ExtensionsTab): void;
	onOutputTabChange?(tab: OutputTab): void;
	onLayoutResize?(ratios: { sidebarWidthRatio: number; diffFilesWidthRatio: number }): void;
	onPinCheckpoint(id: string, pinned: boolean): void;
	onRefreshAll(): Promise<void> | void;
	onReloadSession(): void;
	onAbortStreaming(): void;
	onRequestExit?(): void;
	getActiveSubmenu?(): { component: Component; title: string } | undefined;
	onSubmenuClosed?(): void;
	getBottomOverlayHeight?(): number;
	getSessionMeta(): {
		cwd?: string;
		cwdLabel: string;
		modelLabel: string;
		thinkingLevel: string;
		contextLabel: string;
		costLabel: string;
		streaming: boolean;
		awaitingUserAnswer?: boolean;
		askUserHeaders?: string[];
		askUserCount?: number;
		git: GitSummary;
	};
}

export class LazyPiWorkspaceView implements Component, Focusable {
	focused = true;

	private readonly tui: TUI;
	private readonly checkpoints: CheckpointStore;
	private readonly extensions: ExtensionsManager;
	private readonly callbacks: WorkspaceCallbacks;
	private readonly markdown: TranscriptMarkdownRenderer;
	readonly prompt: PromptInput;

	private activeFocus: InputFocus = "checkpoints";
	private lastWorkspacePane: PaneId = "checkpoints";
	private zenMode: boolean;
	private ckptFilter: CheckpointFilter = "all";
	private selectedCheckpointId: string | undefined;
	private followLive = true;

	private extensionsCollapsed: boolean;
	private extensionsTab: ExtensionsTab;
	private extCursor = 0;
	private extScroll = 0;
	private extFilterMode = false;
	private extFilterQuery = "";
	private extInspectorFocused = false;
	private extInspectorScroll = 0;
	private lastExtInspectorMaxScroll = 0;
	private lastExtInspectorViewportHeight = 20;
	private lastExtInspectorSkillKey = "";
	private skillContentCache = new Map<string, string>();

	private outputTab: OutputTab = "transcript";
	private outputScroll = 0;
	private lastOutputMaxScroll = 0;
	private lastOutputViewportHeight = 20;
	private transcriptAnchors: Array<{
		checkpointId: string;
		startLine: number;
		endLine: number;
	}> = [];
	private pendingJumpToCheckpointId: string | undefined;
	private diffScope: DiffScope = "all";
	private diffSubFocus: "files" | "diff" = "files";
	private diffFileIdx = 0;
	private diffListScroll = 0;
	private diffListBounds: { startX: number; endX: number; startY: number; endY: number } | undefined;
	private sidebarWidthRatio: number;
	private diffFilesWidthRatio: number;
	private ckptScroll = 0;

	private quickJumpOpen = false;
	private quickJumpQuery = "";
	private quickJumpIdx = 0;
	private helpOpen = false;
	private wasSubmenuOpen = false;
	private dockedOverlayHeight = 0;
	private activeSubmenuModal:
		| {
				innerX: number;
				innerY: number;
				innerW: number;
				innerH: number;
				component: Component;
		  }
		| undefined;

	private toastMessage = "";
	private toastUntil = 0;
	private lastCtrlCAt = 0;

	private hitRegions: HitRegion[] = [];
	private layoutMeta = {
		width: 120,
		height: 36,
		narrow: false,
		leftWidth: 38,
		mainStartY: 0,
		mainHeight: 31,
		ckptStartY: 3,
		ckptEndY: 18,
		extStartY: 18,
		extEndY: 31,
		rightStartX: 39,
	};

	constructor(options: {
		tui: TUI;
		theme?: Theme;
		checkpoints: CheckpointStore;
		extensions: ExtensionsManager;
		fuzzy: FuzzyCommandEngine;
		callbacks: WorkspaceCallbacks;
		zenMode?: boolean;
		extensionsCollapsed: boolean;
		extensionsTab: ExtensionsTab;
		selectedCheckpointId?: string;
		outputTab?: OutputTab;
		sidebarWidthRatio?: number;
		diffFilesWidthRatio?: number;
	}) {
		this.tui = options.tui;
		this.checkpoints = options.checkpoints;
		this.extensions = options.extensions;
		this.callbacks = options.callbacks;
		this.markdown = new TranscriptMarkdownRenderer(options.theme);
		this.prompt = new PromptInput(options.fuzzy);
		this.zenMode = options.zenMode ?? false;
		if (this.zenMode) {
			this.activeFocus = "output";
			this.lastWorkspacePane = "output";
		}
		this.extensionsCollapsed = options.extensionsCollapsed;
		this.extensionsTab = options.extensionsTab;
		this.selectedCheckpointId = options.selectedCheckpointId;
		this.outputTab = options.outputTab ?? "transcript";
		this.sidebarWidthRatio =
			typeof options.sidebarWidthRatio === "number" && Number.isFinite(options.sidebarWidthRatio)
				? Math.max(0.18, Math.min(0.62, options.sidebarWidthRatio))
				: 0.30;
		this.diffFilesWidthRatio =
			typeof options.diffFilesWidthRatio === "number" && Number.isFinite(options.diffFilesWidthRatio)
				? Math.max(0.18, Math.min(0.65, options.diffFilesWidthRatio))
				: 0.34;
		if (options.selectedCheckpointId) {
			this.pendingJumpToCheckpointId = options.selectedCheckpointId;
		}
	}

	invalidate(): void {
		// Stateless per-frame render backed by live stores
	}

	showToast(message: string, durationMs = 3500): void {
		this.toastMessage = message;
		this.toastUntil = Date.now() + durationMs;
		this.tui.requestRender();
	}

	getSelectedCheckpointId(): string | undefined {
		this.syncSelectedCheckpoint();
		return this.selectedCheckpointId;
	}

	getOutputTab(): OutputTab {
		return this.outputTab;
	}

	getDiffSubFocus(): "files" | "diff" {
		return this.diffSubFocus;
	}

	getSidebarWidthRatio(): number {
		return this.sidebarWidthRatio;
	}

	getDiffFilesWidthRatio(): number {
		return this.diffFilesWidthRatio;
	}

	isExtInspectorFocused(): boolean {
		return this.extInspectorFocused;
	}

	getExtInspectorScroll(): number {
		return this.extInspectorScroll;
	}

	isExtensionsCollapsed(): boolean {
		return this.extensionsCollapsed;
	}

	isZenMode(): boolean {
		return this.zenMode;
	}

	setZenMode(zen: boolean): void {
		if (this.zenMode === zen) return;
		this.zenMode = zen;
		if (zen) {
			if (this.activeFocus !== "prompt") {
				this.activeFocus = "output";
				this.lastWorkspacePane = "output";
			}
		} else if (this.activeFocus === "output") {
			this.lastWorkspacePane = "output";
		}
		this.tui.requestRender();
	}

	getOutputScroll(): number {
		return this.outputScroll;
	}

	getExtensionsTab(): ExtensionsTab {
		return this.extensionsTab;
	}

	focusPane(pane: InputFocus): void {
		if (this.zenMode && (pane === "session" || pane === "checkpoints" || pane === "extensions")) {
			this.zenMode = false;
			this.callbacks.onToggleZen();
		}
		if (pane === "extensions" && this.extensionsCollapsed) {
			this.setExtensionsCollapsed(false);
		}
		if (pane !== "extensions") {
			this.extInspectorFocused = false;
		}
		this.activeFocus = pane;
		if (pane !== "prompt") {
			this.lastWorkspacePane = pane;
		}
		this.tui.requestRender();
	}

	selectExtensionsTab(tab: ExtensionsTab): void {
		this.extensionsTab = tab;
		this.extCursor = 0;
		this.extScroll = 0;
		this.callbacks.onExtensionsTabChange(tab);
		if (this.extensionsCollapsed) {
			this.setExtensionsCollapsed(false);
		}
		this.activeFocus = "extensions";
		this.lastWorkspacePane = "extensions";
		this.tui.requestRender();
	}

	setExtensionsCollapsed(collapsed: boolean): void {
		if (this.extensionsCollapsed === collapsed) return;
		this.extensionsCollapsed = collapsed;
		if (collapsed && this.activeFocus === "extensions") {
			this.activeFocus = "checkpoints";
			this.lastWorkspacePane = "checkpoints";
		}
		this.callbacks.onToggleExtCollapse(collapsed);
		if (!collapsed) {
			void Promise.resolve(this.callbacks.onRefreshAll()).finally(() => {
				this.tui.requestRender();
			});
		}
		this.tui.requestRender();
	}

	onNewTurnStarted(): void {
		this.followLive = true;
		this.pendingJumpToCheckpointId = undefined;
		const latest = this.checkpoints.getLatest();
		if (latest) {
			this.selectedCheckpointId = latest.id;
		}
		this.tui.requestRender();
	}

	onCheckpointsChanged(): void {
		if (this.followLive) {
			const latest = this.checkpoints.getLatest();
			if (latest) {
				this.selectedCheckpointId = latest.id;
			}
		} else {
			this.syncSelectedCheckpoint();
		}
		this.tui.requestRender();
	}

	private syncSelectedCheckpoint(): Checkpoint | undefined {
		const all = this.checkpoints.getAll();
		if (all.length === 0) {
			this.selectedCheckpointId = undefined;
			return undefined;
		}
		if (this.selectedCheckpointId) {
			const found = this.checkpoints.getById(this.selectedCheckpointId);
			if (found) return found;
		}
		const latest = this.checkpoints.getLatest();
		this.selectedCheckpointId = latest?.id;
		return latest;
	}

	private selectCheckpointById(id: string): void {
		const ckpt = this.checkpoints.getById(id);
		if (!ckpt) return;
		this.selectedCheckpointId = ckpt.id;
		this.diffFileIdx = 0;
		const latest = this.checkpoints.getLatest();
		const isLatestStreaming = Boolean(latest?.id === ckpt.id && latest.streaming);
		this.followLive = isLatestStreaming || (latest?.id === ckpt.id && this.outputTab !== "transcript");

		if (this.outputTab === "transcript") {
			if (isLatestStreaming) {
				// Selecting the active streaming checkpoint snaps straight to the live tail!
				this.pendingJumpToCheckpointId = undefined;
				this.outputScroll = this.lastOutputMaxScroll;
			} else {
				// Jump continuous transcript directly to this checkpoint's anchor line!
				this.pendingJumpToCheckpointId = ckpt.id;
				const anchor = this.transcriptAnchors.find((a) => a.checkpointId === ckpt.id);
				if (anchor) {
					this.outputScroll = anchor.startLine;
				}
			}
		} else {
			this.outputScroll = 0;
		}
	}

	private syncCheckpointFromTranscriptScroll(): void {
		if (this.outputTab !== "transcript" || this.transcriptAnchors.length === 0) return;
		// When scrolled to the very bottom, point to the latest checkpoint
		if (this.lastOutputMaxScroll > 0 && this.outputScroll >= this.lastOutputMaxScroll) {
			const lastAnchor = this.transcriptAnchors.at(-1);
			if (lastAnchor) this.selectedCheckpointId = lastAnchor.checkpointId;
			this.followLive = true;
			return;
		}
		// Find the checkpoint whose section covers the current top reading line
		const probeLine = this.outputScroll + 1;
		let matched = this.transcriptAnchors[0];
		for (const anchor of this.transcriptAnchors) {
			if (anchor.startLine <= probeLine) {
				matched = anchor;
			} else {
				break;
			}
		}
		if (matched) {
			this.selectedCheckpointId = matched.checkpointId;
		}
	}

	private scrollOutputBy(delta: number): void {
		this.pendingJumpToCheckpointId = undefined;
		this.outputScroll = Math.max(
			0,
			Math.min(this.lastOutputMaxScroll, this.outputScroll + delta),
		);
		this.followLive =
			this.lastOutputMaxScroll === 0 || this.outputScroll >= this.lastOutputMaxScroll;
		this.syncCheckpointFromTranscriptScroll();
	}

	private getAllChangedFiles(
		meta: ReturnType<WorkspaceCallbacks["getSessionMeta"]>,
	): FileDiffRecord[] {
		const cwd = meta.cwd;
		const combined: FileDiffRecord[] = [];
		const seen = new Set<string>();

		for (const gd of meta.git.diffs ?? []) {
			const key = normalizeDiffPath(gd.path, cwd);
			if (seen.has(key)) continue;
			seen.add(key);
			combined.push({
				...gd,
				path: key,
				source: gd.source ?? "git",
				status: gd.status ?? "M",
			});
		}

		for (const sd of this.checkpoints.getSessionDiffs(cwd)) {
			const key = normalizeDiffPath(sd.path, cwd);
			if (seen.has(key)) continue;
			seen.add(key);
			combined.push(sd);
		}

		return combined;
	}

	private getCheckpointDiffFiles(
		selectedCkpt: Checkpoint | undefined,
		cwd?: string,
	): FileDiffRecord[] {
		if (!selectedCkpt) return [];
		return selectedCkpt.diffs.map((d) => ({
			...d,
			path: normalizeDiffPath(d.path, cwd),
			status: d.status ?? "M",
			source: d.source ?? "checkpoint",
			checkpointId: selectedCkpt.id,
		}));
	}

	private getActiveDiffFiles(
		selectedCkpt: Checkpoint | undefined,
		meta: ReturnType<WorkspaceCallbacks["getSessionMeta"]>,
	): FileDiffRecord[] {
		if (this.diffScope === "checkpoint") {
			return this.getCheckpointDiffFiles(selectedCkpt, meta.cwd);
		}
		return this.getAllChangedFiles(meta);
	}

	private selectDiffFile(index: number): void {
		const meta = this.callbacks.getSessionMeta();
		const selectedCkpt = this.syncSelectedCheckpoint();
		const files = this.getActiveDiffFiles(selectedCkpt, meta);
		if (files.length === 0) return;
		const clamped = ((index % files.length) + files.length) % files.length;
		this.diffFileIdx = clamped;
		this.outputScroll = 0;
	}

	private setOutputTab(tab: OutputTab): void {
		this.outputTab = tab;
		if (tab === "diff") {
			this.diffSubFocus = "files";
		}
		if (tab === "transcript" && this.selectedCheckpointId) {
			this.pendingJumpToCheckpointId = this.selectedCheckpointId;
		} else {
			this.outputScroll = 0;
		}
		this.callbacks.onOutputTabChange?.(tab);
	}

	private isResizeShrinkKey(data: string, ch: string | undefined): boolean {
		return (
			(ch !== undefined && /^\{+$/.test(ch)) ||
			matchesKey(data, "shift+[") ||
			/^\x1b\[91(?::\d+)?;2(?::[12])?u$/.test(data) ||
			data === "\x1b[27;2;91~"
		);
	}

	private isResizeGrowKey(data: string, ch: string | undefined): boolean {
		return (
			(ch !== undefined && /^\}+$/ .test(ch)) ||
			matchesKey(data, "shift+]") ||
			/^\x1b\[93(?::\d+)?;2(?::[12])?u$/.test(data) ||
			data === "\x1b[27;2;93~"
		);
	}

	private resizeActivePanelWidth(delta: -1 | 1): void {
		const step = 0.04 * delta;
		if (this.activeFocus === "output" && this.outputTab === "diff") {
			const next = Math.round(Math.max(0.18, Math.min(0.65, this.diffFilesWidthRatio + step)) * 100) / 100;
			this.diffFilesWidthRatio = next;
			this.callbacks.onLayoutResize?.({
				sidebarWidthRatio: this.sidebarWidthRatio,
				diffFilesWidthRatio: this.diffFilesWidthRatio,
			});
			this.showToast(`Diff files width ${Math.round(next * 100)}%`, 1500);
			return;
		}
		if (!this.zenMode) {
			const next = Math.round(Math.max(0.18, Math.min(0.62, this.sidebarWidthRatio + step)) * 100) / 100;
			this.sidebarWidthRatio = next;
			this.callbacks.onLayoutResize?.({
				sidebarWidthRatio: this.sidebarWidthRatio,
				diffFilesWidthRatio: this.diffFilesWidthRatio,
			});
			this.showToast(`Sidebar width ${Math.round(next * 100)}%`, 1500);
		}
	}

	private jumpCheckpointDelta(delta: -1 | 1): void {
		const list = this.checkpoints.getFiltered(this.ckptFilter);
		if (list.length === 0) return;
		const curIdx = Math.max(
			0,
			list.findIndex((c) => c.id === this.selectedCheckpointId),
		);
		const nextIdx = Math.max(0, Math.min(list.length - 1, curIdx + delta));
		const next = list[nextIdx];
		if (next) this.selectCheckpointById(next.id);
	}

	private getSkillScope(): SkillConfigScope {
		return this.extensions.getSkillScope?.() ?? "project";
	}

	private getSkillSort(): SkillSortMode {
		return this.extensions.getSkillSort?.() ?? "alpha";
	}

	private toggleSkillScope(): void {
		const next: SkillConfigScope = this.getSkillScope() === "project" ? "global" : "project";
		this.extensions.setSkillScope?.(next);
		this.showToast(`Skills scope → ${next === "project" ? "Project (.pi/supi)" : "Global (~/.pi/agent/supi)"}`);
	}

	private toggleSkillSort(): void {
		const next: SkillSortMode = this.getSkillSort() === "group" ? "alpha" : "group";
		this.extensions.setSkillSort?.(next);
		this.extCursor = 0;
		this.extScroll = 0;
		this.showToast(`Skills sort → ${next === "group" ? "By Group" : "Alphabetical (A-Z)"}`);
	}

	private getFilteredExtensions(): Array<{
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
	}> {
		const q = this.extFilterQuery.trim().toLowerCase();
		if (this.extensionsTab === "skills") {
			const sortMode = this.getSkillSort();
			const rawItems = this.extensions.getSkills().map((s) => ({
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
							i.group.toLowerCase().includes(q) ||
							i.description.toLowerCase().includes(q),
					)
				: rawItems;
			if (sortMode === "group") {
				return filtered.sort((a, b) => {
					const g = a.group.localeCompare(b.group);
					if (g !== 0) return g;
					return a.name.localeCompare(b.name);
				});
			}
			return filtered.sort((a, b) => a.name.localeCompare(b.name));
		}
		const items = this.extensions.getPlugins().map((p) => ({
			id: p.id,
			name: p.name,
			scope:
				p.tools.length > 0
					? `${p.type} · ${p.tools.length}t`
					: `${p.type} · ${p.scope}`,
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

	private toggleExtensionAt(index: number): void {
		const items = this.getFilteredExtensions();
		const target = items[index];
		if (!target) return;
		if (this.extensionsTab === "skills") {
			const res = this.extensions.cycleSkill
				? this.extensions.cycleSkill(target.id)
				: this.extensions.toggleSkill(target.id);
			this.showToast(res.message);
		} else {
			const res = this.extensions.togglePlugin(target.id);
			this.showToast(res.message);
		}
	}

	private getQuickJumpMatches(): Checkpoint[] {
		const all = [...this.checkpoints.getAll()].reverse();
		const q = this.quickJumpQuery.trim().toLowerCase();
		if (!q) return all.slice(0, 10);
		return all
			.map((c) => {
				const hay = `${c.id} ${c.title} ${c.summary ?? ""} ${c.userPrompt}`.toLowerCase();
				const hit = fuzzyMatch(q, hay);
				return hit.matches ? { c, score: hit.score } : null;
			})
			.filter((x): x is { c: Checkpoint; score: number } => x !== null)
			.sort((a, b) => a.score - b.score)
			.map((x) => x.c)
			.slice(0, 10);
	}

	// ── Keyboard Input (Vim-first, Kitty/Alacritty/Ghostty/modifyOtherKeys) ───

	handleInput(data: string): void {
		// Never double-fire on Kitty Keyboard Protocol key-release events (:3)
		if (isKittyKeyRelease(data)) return;
		const ch = extractPrintableInput(data);

		if (matchesKey(data, "ctrl+\\") || matchesKey(data, "alt+z") || data === "\x1c") {
			this.callbacks.onToggleZen();
			return;
		}

		if (matchesKey(data, "ctrl+c")) {
			if (this.callbacks.getSessionMeta().streaming) {
				this.callbacks.onAbortStreaming();
				this.showToast("Aborted active generation");
				return;
			}
			if (this.activeFocus === "prompt" && this.prompt.getText().length > 0) {
				this.prompt.clear();
				this.tui.requestRender();
				return;
			}
			const now = Date.now();
			if (now - this.lastCtrlCAt < 1800) {
				this.callbacks.onRequestExit?.();
				return;
			}
			this.lastCtrlCAt = now;
			this.showToast("Press Ctrl+C again to exit Pi (or z for Zen mode)", 2000);
			return;
		}

		// Ctrl+D exits cleanly only when in the prompt box with empty input (never steals Vim Ctrl+D half-page scroll!)
		if (
			this.activeFocus === "prompt" &&
			matchesKey(data, "ctrl+d") &&
			this.prompt.getText().length === 0 &&
			!this.callbacks.getSessionMeta().streaming
		) {
			this.callbacks.onRequestExit?.();
			return;
		}

		if (this.helpOpen) {
			if (matchesKey(data, "escape") || ch === "?" || ch === "q" || matchesKey(data, "enter")) {
				this.helpOpen = false;
				this.tui.requestRender();
			}
			return;
		}

		if (this.quickJumpOpen) {
			this.handleQuickJumpInput(data, ch);
			return;
		}

		if (this.activeFocus === "prompt") {
			if (matchesKey(data, "ctrl+b")) {
				this.setExtensionsCollapsed(!this.extensionsCollapsed);
				return;
			}
			const result = this.prompt.handleInput(data);
			if (result.action === "blur") {
				this.activeFocus = this.lastWorkspacePane;
			} else if (result.action === "submit") {
				this.activeFocus = "checkpoints";
				this.lastWorkspacePane = "checkpoints";
				this.followLive = true;
				this.callbacks.onSubmitPrompt(result.event);
			}
			this.tui.requestRender();
			return;
		}

		if (this.activeFocus === "extensions" && this.extFilterMode) {
			if (matchesKey(data, "escape") || matchesKey(data, "enter")) {
				this.extFilterMode = false;
				if (matchesKey(data, "escape")) {
					this.extFilterQuery = "";
					this.extCursor = 0;
				}
				this.tui.requestRender();
				return;
			}
			if (matchesKey(data, "backspace") || data === "\x7f") {
				this.extFilterQuery = this.extFilterQuery.slice(0, -1);
				this.extCursor = 0;
				this.tui.requestRender();
				return;
			}
			if (ch !== undefined) {
				this.extFilterQuery += ch;
				this.extCursor = 0;
				this.tui.requestRender();
			}
			return;
		}

		// ── NAV Mode (Lazygit + Vim) ──────────────────────────────────────────
		if (ch === "?") {
			this.helpOpen = true;
			this.tui.requestRender();
			return;
		}
		if (matchesKey(data, "ctrl+p")) {
			this.quickJumpOpen = true;
			this.quickJumpQuery = "";
			this.quickJumpIdx = 0;
			this.tui.requestRender();
			return;
		}
		if (ch === "z" || ch === "q") {
			this.callbacks.onToggleZen();
			return;
		}
		if (ch === "b" || matchesKey(data, "ctrl+b")) {
			this.setExtensionsCollapsed(!this.extensionsCollapsed);
			return;
		}
		if (ch === "R") {
			void Promise.resolve(this.callbacks.onRefreshAll()).finally(() => {
				this.showToast("Refreshed skills, plugins, git & checkpoints");
			});
			return;
		}

		if (ch === "1") {
			this.focusPane("session");
			return;
		}
		if (ch === "2") {
			this.focusPane("checkpoints");
			return;
		}
		if (ch === "3") {
			this.focusPane("extensions");
			return;
		}
		if (ch === "4") {
			this.focusPane("output");
			return;
		}

		if (ch === "i" || ch === "a" || ch === "o") {
			this.activeFocus = "prompt";
			this.tui.requestRender();
			return;
		}
		if (ch === "/") {
			if (this.activeFocus === "extensions") {
				this.extFilterMode = true;
				this.tui.requestRender();
				return;
			}
			this.activeFocus = "prompt";
			this.prompt.setText("/");
			this.tui.requestRender();
			return;
		}

		// Check Shift+[ / Shift+] panel width resize BEFORE plain [ / ] tab switching!
		if (this.isResizeShrinkKey(data, ch)) {
			const repeats = ch && /^\{+$/.test(ch) ? ch.length : 1;
			for (let r = 0; r < repeats; r++) this.resizeActivePanelWidth(-1);
			return;
		}
		if (this.isResizeGrowKey(data, ch)) {
			const repeats = ch && /^\}+$/ .test(ch) ? ch.length : 1;
			for (let r = 0; r < repeats; r++) this.resizeActivePanelWidth(1);
			return;
		}

		if (ch === "[") {
			this.cycleActivePaneTab(-1);
			this.tui.requestRender();
			return;
		}
		if (ch === "]") {
			this.cycleActivePaneTab(1);
			this.tui.requestRender();
			return;
		}
		if (ch === "m") {
			const cur = this.syncSelectedCheckpoint();
			if (cur) {
				const pinned = this.checkpoints.togglePin(cur.id);
				if (pinned !== undefined) {
					this.callbacks.onPinCheckpoint(cur.id, pinned);
					this.showToast(`${cur.id} ${pinned ? "pinned ★" : "unpinned"}`);
				}
			}
			return;
		}

		if (matchesKey(data, "tab")) {
			// In [3] Skills (or while reading a skill in [4]), Tab cycles the skill's state!
			if (this.activeFocus === "extensions" && this.extensionsTab === "skills") {
				this.toggleExtensionAt(this.extCursor);
				this.tui.requestRender();
				return;
			}
			const order: InputFocus[] = this.extensionsCollapsed
				? ["session", "checkpoints", "output", "prompt"]
				: ["session", "checkpoints", "extensions", "output", "prompt"];
			const idx = order.indexOf(this.activeFocus);
			const next = order[(idx + 1) % order.length] ?? "checkpoints";
			this.activeFocus = next;
			if (next !== "extensions") this.extInspectorFocused = false;
			if (next !== "prompt") this.lastWorkspacePane = next;
			this.tui.requestRender();
			return;
		}
		if (matchesKey(data, "shift+tab")) {
			const order: InputFocus[] = this.extensionsCollapsed
				? ["session", "checkpoints", "output", "prompt"]
				: ["session", "checkpoints", "extensions", "output", "prompt"];
			const idx = order.indexOf(this.activeFocus);
			const next = order[(idx - 1 + order.length) % order.length] ?? "checkpoints";
			this.activeFocus = next;
			if (next !== "extensions") this.extInspectorFocused = false;
			if (next !== "prompt") this.lastWorkspacePane = next;
			this.tui.requestRender();
			return;
		}

		if (this.activeFocus === "checkpoints") {
			this.handleCheckpointsKey(data, ch);
			return;
		}
		if (this.activeFocus === "extensions") {
			this.handleExtensionsKey(data, ch);
			return;
		}
		if (this.activeFocus === "output") {
			this.handleOutputKey(data, ch);
			return;
		}
		if (this.activeFocus === "session") {
			if (ch === "j" || matchesKey(data, "down")) {
				this.focusPane("checkpoints");
			} else if (ch === "l" || matchesKey(data, "right")) {
				this.focusPane("output");
			}
		}
	}

	private cycleActivePaneTab(delta: -1 | 1): void {
		const pane = this.zenMode ? "output" : this.activeFocus;
		if (pane === "checkpoints") {
			const filters: CheckpointFilter[] = ["all", "code", "pinned"];
			const idx = filters.indexOf(this.ckptFilter);
			this.ckptFilter = filters[(idx + delta + filters.length) % filters.length] ?? "all";
			const nextFiltered = this.checkpoints.getFiltered(this.ckptFilter);
			if (nextFiltered[0]) this.selectCheckpointById(nextFiltered[0].id);
			return;
		}
		if (pane === "extensions") {
			const nextTab: ExtensionsTab = this.extensionsTab === "skills" ? "plugins" : "skills";
			this.selectExtensionsTab(nextTab);
			return;
		}
		if (pane === "output") {
			const tabs: OutputTab[] = ["transcript", "diff", "tools", "thinking"];
			const idx = tabs.indexOf(this.outputTab);
			this.setOutputTab(tabs[(idx + delta + tabs.length) % tabs.length] ?? "transcript");
		}
	}

	private handleCheckpointsKey(data: string, ch: string | undefined): void {
		if (ch === "j" || matchesKey(data, "down")) {
			this.jumpCheckpointDelta(1);
			this.tui.requestRender();
			return;
		}
		if (ch === "k" || matchesKey(data, "up")) {
			this.jumpCheckpointDelta(-1);
			this.tui.requestRender();
			return;
		}
		if (ch === "g" || ch === "G") {
			const list = this.checkpoints.getFiltered(this.ckptFilter);
			const target = ch === "g" ? list[0] : list.at(-1);
			if (target) {
				this.selectCheckpointById(target.id);
				if (ch === "g") this.followLive = true;
			}
			this.tui.requestRender();
			return;
		}
		if (ch === "h" || ch === "l" || matchesKey(data, "left") || matchesKey(data, "right")) {
			const filters: CheckpointFilter[] = ["all", "code", "pinned"];
			const idx = filters.indexOf(this.ckptFilter);
			const delta = ch === "h" || matchesKey(data, "left") ? -1 : 1;
			this.ckptFilter = filters[(idx + delta + filters.length) % filters.length] ?? "all";
			const nextFiltered = this.checkpoints.getFiltered(this.ckptFilter);
			if (nextFiltered[0]) this.selectCheckpointById(nextFiltered[0].id);
			this.tui.requestRender();
			return;
		}
		if (matchesKey(data, "enter")) {
			this.focusPane("output");
		}
	}

	private handleExtensionsKey(data: string, ch: string | undefined): void {
		// Shift+J / Shift+K or Ctrl+D/U / PgDn/PgUp scroll the skill SKILL.md preview on the right!
		const shiftJCount =
			ch !== undefined && /^J+$/.test(ch)
				? ch.length
				: matchesKey(data, "shift+j") || /^\x1b\[(?:74|106(?::74)?);2(?::[12])?u$/.test(data)
					? 1
					: 0;
		const shiftKCount =
			ch !== undefined && /^K+$/.test(ch)
				? ch.length
				: matchesKey(data, "shift+k") || /^\x1b\[(?:75|107(?::75)?);2(?::[12])?u$/.test(data)
					? 1
					: 0;
		if (shiftJCount > 0) {
			const page = Math.max(4, this.lastExtInspectorViewportHeight - 1);
			this.extInspectorScroll = Math.min(
				this.lastExtInspectorMaxScroll,
				this.extInspectorScroll + page * shiftJCount,
			);
			this.tui.requestRender();
			return;
		}
		if (shiftKCount > 0) {
			const page = Math.max(4, this.lastExtInspectorViewportHeight - 1);
			this.extInspectorScroll = Math.max(0, this.extInspectorScroll - page * shiftKCount);
			this.tui.requestRender();
			return;
		}
		if (matchesKey(data, "ctrl+d") || matchesKey(data, "pageDown")) {
			const half = Math.max(4, Math.floor(this.lastExtInspectorViewportHeight / 2));
			this.extInspectorScroll = Math.min(
				this.lastExtInspectorMaxScroll,
				this.extInspectorScroll + half,
			);
			this.tui.requestRender();
			return;
		}
		if (matchesKey(data, "ctrl+u") || matchesKey(data, "pageUp")) {
			const half = Math.max(4, Math.floor(this.lastExtInspectorViewportHeight / 2));
			this.extInspectorScroll = Math.max(0, this.extInspectorScroll - half);
			this.tui.requestRender();
			return;
		}

		const lowerJCount =
			shiftJCount === 0
				? ch !== undefined && /^j+$/.test(ch)
					? ch.length
					: matchesKey(data, "down")
						? 1
						: 0
				: 0;
		const lowerKCount =
			shiftKCount === 0
				? ch !== undefined && /^k+$/.test(ch)
					? ch.length
					: matchesKey(data, "up")
						? 1
						: 0
				: 0;

		// When reading a skill's SKILL.md in [4] Skill inspector:
		// j/k scroll line-by-line, g/G jump top/bottom, Esc returns focus to [3] Skills!
		if (this.extensionsTab === "skills" && this.extInspectorFocused) {
			if (matchesKey(data, "escape")) {
				this.extInspectorFocused = false;
				this.tui.requestRender();
				return;
			}
			if (lowerJCount > 0) {
				this.extInspectorScroll = Math.min(
					this.lastExtInspectorMaxScroll,
					this.extInspectorScroll + lowerJCount,
				);
				this.tui.requestRender();
				return;
			}
			if (lowerKCount > 0) {
				this.extInspectorScroll = Math.max(0, this.extInspectorScroll - lowerKCount);
				this.tui.requestRender();
				return;
			}
			if (ch === "g") {
				this.extInspectorScroll = 0;
				this.tui.requestRender();
				return;
			}
			if (ch === "G") {
				this.extInspectorScroll = this.lastExtInspectorMaxScroll;
				this.tui.requestRender();
				return;
			}
			if (ch === " " || matchesKey(data, "space")) {
				this.toggleExtensionAt(this.extCursor);
				this.tui.requestRender();
				return;
			}
			if (ch === "t") {
				this.toggleSkillScope();
				return;
			}
			if (ch === "s") {
				this.toggleSkillSort();
				return;
			}
			if (ch === "u") {
				const itemsNow = this.getFilteredExtensions();
				const target = itemsNow[this.extCursor];
				if (target && this.extensions.unsetSkillOverride) {
					const res = this.extensions.unsetSkillOverride(target.id);
					this.showToast(res.message);
				}
				return;
			}
			return;
		}

		const items = this.getFilteredExtensions();
		if (lowerJCount > 0) {
			if (items.length > 0) this.extCursor = Math.min(items.length - 1, this.extCursor + lowerJCount);
			this.tui.requestRender();
			return;
		}
		if (lowerKCount > 0) {
			this.extCursor = Math.max(0, this.extCursor - lowerKCount);
			this.tui.requestRender();
			return;
		}
		if (ch === "g") {
			this.extCursor = 0;
			this.tui.requestRender();
			return;
		}
		if (ch === "G") {
			this.extCursor = Math.max(0, items.length - 1);
			this.tui.requestRender();
			return;
		}
		if (ch === "h" || ch === "l" || matchesKey(data, "left") || matchesKey(data, "right")) {
			const nextTab: ExtensionsTab = this.extensionsTab === "skills" ? "plugins" : "skills";
			this.extInspectorFocused = false;
			this.selectExtensionsTab(nextTab);
			return;
		}
		if (matchesKey(data, "enter")) {
			if (this.extensionsTab === "skills") {
				this.extInspectorFocused = true;
				this.tui.requestRender();
				return;
			}
			this.toggleExtensionAt(this.extCursor);
			this.tui.requestRender();
			return;
		}
		if (ch === " " || matchesKey(data, "space")) {
			this.toggleExtensionAt(this.extCursor);
			this.tui.requestRender();
			return;
		}
		if (this.extensionsTab === "skills") {
			if (ch === "t") {
				this.toggleSkillScope();
				return;
			}
			if (ch === "s") {
				this.toggleSkillSort();
				return;
			}
			if (ch === "u") {
				const target = items[this.extCursor];
				if (target && this.extensions.unsetSkillOverride) {
					const res = this.extensions.unsetSkillOverride(target.id);
					this.showToast(res.message);
				}
				return;
			}
		}
		if (ch === "a") {
			if (this.extensionsTab === "skills") this.extensions.setAllSkills(true);
			else this.extensions.setAllPlugins(true);
			this.showToast(`Enabled all ${this.extensionsTab}`);
			return;
		}
		if (ch === "n") {
			if (this.extensionsTab === "skills") this.extensions.setAllSkills(false);
			else this.extensions.setAllPlugins(false);
			this.showToast(`Disabled all ${this.extensionsTab}`);
		}
	}

	private handleOutputKey(data: string, ch: string | undefined): void {
		// Check Shift+J / Shift+K BEFORE lowercase j / k (Kitty \x1b[106;2u decodes printable as "j")
		const shiftJCount =
			ch !== undefined && /^J+$/.test(ch)
				? ch.length
				: matchesKey(data, "shift+j") || /^\x1b\[(?:74|106(?::74)?);2(?::[12])?u$/.test(data)
					? 1
					: 0;
		const shiftKCount =
			ch !== undefined && /^K+$/.test(ch)
				? ch.length
				: matchesKey(data, "shift+k") || /^\x1b\[(?:75|107(?::75)?);2(?::[12])?u$/.test(data)
					? 1
					: 0;
		const lowerJCount =
			shiftJCount === 0
				? ch !== undefined && /^j+$/.test(ch)
					? ch.length
					: matchesKey(data, "down")
						? 1
						: 0
				: 0;
		const lowerKCount =
			shiftKCount === 0
				? ch !== undefined && /^k+$/.test(ch)
					? ch.length
					: matchesKey(data, "up")
						? 1
						: 0
				: 0;

		const fullPageStep = Math.max(1, this.lastOutputViewportHeight - 1);

		// ── Diff tab two-panel navigation (Left: Files list, Right: Diff viewer) ──
		if (this.outputTab === "diff") {
			if (ch === "s") {
				this.diffScope = this.diffScope === "all" ? "checkpoint" : "all";
				this.diffFileIdx = 0;
				this.diffListScroll = 0;
				this.outputScroll = 0;
				this.diffSubFocus = "files";
				this.tui.requestRender();
				return;
			}
			if (ch === "n") {
				this.selectDiffFile(this.diffFileIdx + 1);
				this.tui.requestRender();
				return;
			}
			if (ch === "p") {
				this.selectDiffFile(this.diffFileIdx - 1);
				this.tui.requestRender();
				return;
			}
			if (ch === "d") {
				this.setOutputTab("transcript");
				this.tui.requestRender();
				return;
			}
			if (ch === "h" || ch === "l" || matchesKey(data, "left") || matchesKey(data, "right")) {
				const tabs: OutputTab[] = ["transcript", "diff", "tools", "thinking"];
				const idx = tabs.indexOf(this.outputTab);
				const delta = ch === "h" || matchesKey(data, "left") ? -1 : 1;
				this.setOutputTab(tabs[(idx + delta + tabs.length) % tabs.length] ?? "transcript");
				this.tui.requestRender();
				return;
			}

			// Shift+J / Shift+K always page-scrolls the diff panel (even when held!)
			if (shiftJCount > 0) {
				this.scrollOutputBy(fullPageStep * shiftJCount);
				this.tui.requestRender();
				return;
			}
			if (shiftKCount > 0) {
				this.scrollOutputBy(-fullPageStep * shiftKCount);
				this.tui.requestRender();
				return;
			}

			if (this.diffSubFocus === "files") {
				if (lowerJCount > 0) {
					this.selectDiffFile(this.diffFileIdx + lowerJCount);
					this.tui.requestRender();
					return;
				}
				if (lowerKCount > 0) {
					this.selectDiffFile(this.diffFileIdx - lowerKCount);
					this.tui.requestRender();
					return;
				}
				if (ch === "g") {
					this.selectDiffFile(0);
					this.tui.requestRender();
					return;
				}
				if (ch === "G") {
					const meta = this.callbacks.getSessionMeta();
					const files = this.getActiveDiffFiles(this.syncSelectedCheckpoint(), meta);
					if (files.length > 0) this.selectDiffFile(files.length - 1);
					this.tui.requestRender();
					return;
				}
				if (matchesKey(data, "enter")) {
					this.diffSubFocus = "diff";
					this.tui.requestRender();
					return;
				}
				return;
			}

			// diffSubFocus === "diff": Esc returns focus to the left Files panel!
			if (matchesKey(data, "escape")) {
				this.diffSubFocus = "files";
				this.tui.requestRender();
				return;
			}
			if (lowerJCount > 0) {
				this.scrollOutputBy(lowerJCount);
				this.tui.requestRender();
				return;
			}
			if (lowerKCount > 0) {
				this.scrollOutputBy(-lowerKCount);
				this.tui.requestRender();
				return;
			}
			if (matchesKey(data, "ctrl+d") || matchesKey(data, "pageDown")) {
				this.scrollOutputBy(Math.max(4, Math.floor(this.lastOutputViewportHeight / 2)));
				this.tui.requestRender();
				return;
			}
			if (matchesKey(data, "ctrl+u") || matchesKey(data, "pageUp")) {
				this.scrollOutputBy(-Math.max(4, Math.floor(this.lastOutputViewportHeight / 2)));
				this.tui.requestRender();
				return;
			}
			if (ch === "g") {
				this.outputScroll = 0;
				this.tui.requestRender();
				return;
			}
			if (ch === "G") {
				this.outputScroll = this.lastOutputMaxScroll;
				this.tui.requestRender();
				return;
			}
			return;
		}

		// ── Transcript / Tools / Thinking navigation ──────────────────────────
		// Shift+J / Shift+K: scroll full pages (and keep scrolling smoothly while held!)
		if (shiftJCount > 0) {
			this.scrollOutputBy(fullPageStep * shiftJCount);
			this.tui.requestRender();
			return;
		}
		if (shiftKCount > 0) {
			this.scrollOutputBy(-fullPageStep * shiftKCount);
			this.tui.requestRender();
			return;
		}
		if (lowerJCount > 0) {
			this.scrollOutputBy(lowerJCount);
			this.tui.requestRender();
			return;
		}
		if (lowerKCount > 0) {
			this.scrollOutputBy(-lowerKCount);
			this.tui.requestRender();
			return;
		}
		if (matchesKey(data, "ctrl+d") || matchesKey(data, "pageDown")) {
			this.scrollOutputBy(Math.max(4, Math.floor(this.lastOutputViewportHeight / 2)));
			this.tui.requestRender();
			return;
		}
		if (matchesKey(data, "ctrl+u") || matchesKey(data, "pageUp")) {
			this.scrollOutputBy(-Math.max(4, Math.floor(this.lastOutputViewportHeight / 2)));
			this.tui.requestRender();
			return;
		}
		if (ch === "g") {
			this.pendingJumpToCheckpointId = undefined;
			this.outputScroll = 0;
			this.followLive = false;
			this.syncCheckpointFromTranscriptScroll();
			this.tui.requestRender();
			return;
		}
		if (ch === "G") {
			this.pendingJumpToCheckpointId = undefined;
			this.outputScroll = this.lastOutputMaxScroll;
			this.followLive = true;
			const latest = this.checkpoints.getLatest();
			if (latest) this.selectedCheckpointId = latest.id;
			this.tui.requestRender();
			return;
		}
		if (ch === "h" || ch === "l" || matchesKey(data, "left") || matchesKey(data, "right")) {
			const tabs: OutputTab[] = ["transcript", "diff", "tools", "thinking"];
			const idx = tabs.indexOf(this.outputTab);
			const delta = ch === "h" || matchesKey(data, "left") ? -1 : 1;
			this.setOutputTab(tabs[(idx + delta + tabs.length) % tabs.length] ?? "transcript");
			this.tui.requestRender();
			return;
		}
		if (ch === "d") {
			this.setOutputTab("diff");
			this.tui.requestRender();
			return;
		}
		if (ch === " " || matchesKey(data, "space") || matchesKey(data, "enter")) {
			const cur = this.syncSelectedCheckpoint();
			if (cur && cur.tools.length > 0) {
				const anyCollapsed = cur.tools.some((t) => !t.expanded);
				for (const t of cur.tools) t.expanded = anyCollapsed;
				this.tui.requestRender();
			}
		}
	}

	private handleQuickJumpInput(data: string, ch: string | undefined): void {
		if (matchesKey(data, "escape") || matchesKey(data, "ctrl+p")) {
			this.quickJumpOpen = false;
			this.tui.requestRender();
			return;
		}
		const matches = this.getQuickJumpMatches();
		if (matchesKey(data, "down") || matchesKey(data, "ctrl+n")) {
			if (matches.length > 0) this.quickJumpIdx = (this.quickJumpIdx + 1) % matches.length;
			this.tui.requestRender();
			return;
		}
		if (matchesKey(data, "up")) {
			if (matches.length > 0) {
				this.quickJumpIdx = (this.quickJumpIdx - 1 + matches.length) % matches.length;
			}
			this.tui.requestRender();
			return;
		}
		if (matchesKey(data, "enter")) {
			const hit = matches[this.quickJumpIdx];
			if (hit) {
				this.ckptFilter = "all";
				this.selectCheckpointById(hit.id);
				this.focusPane("output");
			}
			this.quickJumpOpen = false;
			this.tui.requestRender();
			return;
		}
		if (matchesKey(data, "backspace") || data === "\x7f") {
			this.quickJumpQuery = this.quickJumpQuery.slice(0, -1);
			this.quickJumpIdx = 0;
			this.tui.requestRender();
			return;
		}
		if (ch !== undefined) {
			this.quickJumpQuery += ch;
			this.quickJumpIdx = 0;
			this.tui.requestRender();
		}
	}

	// ── Mouse Support (Click + Scroll Wheel) ──────────────────────────────────

	handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
		if (
			this.dockedOverlayHeight > 0 &&
			event.y >= Math.max(0, this.layoutMeta.height - this.dockedOverlayHeight)
		) {
			return undefined;
		}
		// While a Pi submenu (/settings, /model, /resume, etc.) is rendered inside LazyPi's modal,
		// forward mouse events directly to the submenu and prevent clicks from leaking underneath.
		if (this.activeSubmenuModal) {
			const m = this.activeSubmenuModal;
			const inside =
				event.x >= m.innerX &&
				event.x < m.innerX + m.innerW &&
				event.y >= m.innerY &&
				event.y < m.innerY + m.innerH;
			if (inside && m.component.handleMouse) {
				const res = m.component.handleMouse({
					...event,
					x: event.x - m.innerX,
					y: event.y - m.innerY,
					width: m.innerW,
					height: m.innerH,
				});
				return res ?? { handled: true, render: true };
			}
			return { handled: true, render: false };
		}

		if (event.type === "wheel") {
			const delta = (event.wheelDelta ?? 0) > 0 ? 1 : -1;
			const wheelOverOutput = () => {
				if (
					this.outputTab === "diff" &&
					this.diffListBounds &&
					event.x >= this.diffListBounds.startX &&
					event.x < this.diffListBounds.endX &&
					event.y >= this.diffListBounds.startY &&
					event.y < this.diffListBounds.endY
				) {
					this.selectDiffFile(this.diffFileIdx + delta);
					return;
				}
				this.scrollOutputBy(delta * 3);
			};
			if (this.zenMode) {
				wheelOverOutput();
				return { handled: true, render: true };
			}
			if (this.layoutMeta.narrow) {
				const pane = this.activeFocus === "prompt" ? this.lastWorkspacePane : this.activeFocus;
				if (pane === "checkpoints") {
					this.jumpCheckpointDelta(delta > 0 ? 1 : -1);
					return { handled: true, render: true };
				}
				if (pane === "extensions") {
					const items = this.getFilteredExtensions();
					if (items.length > 0) {
						this.extCursor = Math.max(0, Math.min(items.length - 1, this.extCursor + delta));
					}
					return { handled: true, render: true };
				}
				wheelOverOutput();
				return { handled: true, render: true };
			}
			if (event.x >= this.layoutMeta.rightStartX) {
				if (this.activeFocus === "extensions" && !this.extensionsCollapsed) {
					this.extInspectorScroll = Math.max(
						0,
						Math.min(this.lastExtInspectorMaxScroll, this.extInspectorScroll + delta * 3),
					);
					return { handled: true, render: true };
				}
				wheelOverOutput();
				return { handled: true, render: true };
			}
			if (event.y >= this.layoutMeta.ckptStartY && event.y < this.layoutMeta.ckptEndY) {
				this.jumpCheckpointDelta(delta > 0 ? 1 : -1);
				return { handled: true, render: true };
			}
			if (
				!this.extensionsCollapsed &&
				event.y >= this.layoutMeta.extStartY &&
				event.y < this.layoutMeta.extEndY
			) {
				const items = this.getFilteredExtensions();
				if (items.length > 0) {
					this.extCursor = Math.max(0, Math.min(items.length - 1, this.extCursor + delta));
				}
				return { handled: true, render: true };
			}
			return { handled: true, render: false };
		}

		if (event.type !== "click" && event.type !== "press") {
			return undefined;
		}
		if (event.button !== "left") return undefined;

		for (let i = this.hitRegions.length - 1; i >= 0; i--) {
			const r = this.hitRegions[i]!;
			if (
				event.x >= r.x &&
				event.x < r.x + r.width &&
				event.y >= r.y &&
				event.y < r.y + r.height
			) {
				if (event.type === "press") {
					return { handled: true, render: false };
				}
				this.dispatchHitAction(r.action);
				return { handled: true, render: true };
			}
		}

		return { handled: true, render: false };
	}

	private dispatchHitAction(action: HitRegion["action"]): void {
		switch (action.type) {
			case "focus_pane":
				if (action.pane === "extensions") this.extInspectorFocused = false;
				this.focusPane(action.pane);
				return;
			case "focus_prompt":
				this.activeFocus = "prompt";
				return;
			case "toggle_zen":
				this.callbacks.onToggleZen();
				return;
			case "toggle_ext_collapse":
				this.setExtensionsCollapsed(!this.extensionsCollapsed);
				return;
			case "select_ckpt_filter": {
				this.ckptFilter = action.filter;
				this.focusPane("checkpoints");
				const nextList = this.checkpoints.getFiltered(this.ckptFilter);
				if (nextList[0]) this.selectCheckpointById(nextList[0].id);
				return;
			}
			case "select_ckpt":
				this.focusPane("checkpoints");
				this.selectCheckpointById(action.id);
				return;
			case "select_ext_tab":
				this.selectExtensionsTab(action.tab);
				return;
			case "select_ext_row":
				this.focusPane("extensions");
				this.extInspectorFocused = false;
				if (action.toggle || this.extCursor === action.index) {
					this.extCursor = action.index;
					this.toggleExtensionAt(action.index);
				} else {
					this.extCursor = action.index;
				}
				return;
			case "focus_ext_inspector":
				this.focusPane("extensions");
				this.extInspectorFocused = true;
				return;
			case "toggle_skill_scope":
				this.focusPane("extensions");
				this.toggleSkillScope();
				return;
			case "toggle_skill_sort":
				this.focusPane("extensions");
				this.toggleSkillSort();
				return;
			case "select_output_tab":
				this.focusPane("output");
				this.setOutputTab(action.tab);
				return;
			case "select_diff_scope":
				this.focusPane("output");
				this.diffScope = action.scope;
				this.diffFileIdx = 0;
				this.diffListScroll = 0;
				this.outputScroll = 0;
				this.diffSubFocus = "files";
				return;
			case "select_diff_file":
				this.focusPane("output");
				if (this.diffSubFocus === "files" && this.diffFileIdx === action.index) {
					this.diffSubFocus = "diff";
				} else {
					this.diffSubFocus = "files";
					this.selectDiffFile(action.index);
				}
				return;
			case "focus_diff_subpane":
				this.focusPane("output");
				this.diffSubFocus = action.subpane;
				return;
			case "toggle_tool":
				this.checkpoints.toggleToolExpanded(action.checkpointId, action.toolIndex);
				return;
			case "jump_delta":
				this.jumpCheckpointDelta(action.delta);
				return;
			case "snap_live": {
				const latest = this.checkpoints.getLatest();
				if (latest) this.selectCheckpointById(latest.id);
				this.followLive = true;
				return;
			}
			case "accept_autocomplete":
				this.prompt.acceptSuggestion(action.index);
				this.activeFocus = "prompt";
				return;
			case "accept_quickjump":
				this.ckptFilter = "all";
				this.selectCheckpointById(action.id);
				this.quickJumpOpen = false;
				this.focusPane("output");
				return;
			case "close_modal":
				this.quickJumpOpen = false;
				this.helpOpen = false;
				return;
			case "open_help":
				this.helpOpen = true;
				return;
			case "open_quickjump":
				this.quickJumpOpen = true;
				this.quickJumpQuery = "";
				this.quickJumpIdx = 0;
				return;
		}
	}

	// ── Lazygit-Style Rendering (Flush top panes, 1-line lists, calm spacing) ─

	render(width: number): string[] {
		const safeWidth = Math.max(36, width);
		const termHeight = Math.max(12, this.tui.terminal.rows || 36);
		this.hitRegions = [];

		const meta = this.callbacks.getSessionMeta();
		const selectedCkpt = this.syncSelectedCheckpoint();
		const counts = this.extensions.getCounts();

		const narrow = safeWidth < 76;
		const rawDockHeight = Math.max(
			0,
			Math.floor(this.callbacks.getBottomOverlayHeight?.() ?? 0),
		);
		const dockedAboveOverlay = rawDockHeight > 0 && termHeight - rawDockHeight >= 7;
		this.dockedOverlayHeight = dockedAboveOverlay ? rawDockHeight : 0;

		const showStatusStrip = dockedAboveOverlay || termHeight >= 18;
		const promptHeight = dockedAboveOverlay ? 0 : 3; // clean unbroken ╭─╮ │ ❯ │ ╰─╯
		const statusHeight = showStatusStrip ? 1 : 0;
		const footerHeight = dockedAboveOverlay ? 0 : 1;
		// No redundant top header bar — [1] Status and [4] Output start flush at row 0 like lazygit!
		const availableHeight = dockedAboveOverlay ? termHeight - rawDockHeight : termHeight;
		const mainHeight = Math.max(5, availableHeight - promptHeight - statusHeight - footerHeight);

		let workspaceLines: string[];
		if (this.zenMode) {
			// Zen Mode: collapse sidebar panels [1], [2], [3] completely and render an open-tui-style full-width view!
			this.layoutMeta = {
				width: safeWidth,
				height: termHeight,
				narrow: false,
				leftWidth: 0,
				mainStartY: 0,
				mainHeight,
				ckptStartY: 0,
				ckptEndY: 0,
				extStartY: 0,
				extEndY: 0,
				rightStartX: 0,
			};
			workspaceLines = this.renderZenWorkspace(safeWidth, mainHeight, meta, selectedCkpt);
		} else if (narrow) {
			this.layoutMeta = {
				width: safeWidth,
				height: termHeight,
				narrow: true,
				leftWidth: safeWidth,
				mainStartY: 0,
				mainHeight,
				ckptStartY: 1,
				ckptEndY: mainHeight,
				extStartY: 1,
				extEndY: mainHeight,
				rightStartX: 0,
			};
			workspaceLines = this.renderNarrowWorkspace(
				safeWidth,
				mainHeight,
				meta,
				selectedCkpt,
				counts,
			);
		} else {
			const leftWidth = Math.max(
				20,
				Math.min(safeWidth - 26, Math.round(safeWidth * this.sidebarWidthRatio)),
			);
			const rightWidth = Math.max(20, safeWidth - leftWidth - 1);

			this.layoutMeta = {
				width: safeWidth,
				height: termHeight,
				narrow: false,
				leftWidth,
				mainStartY: 0,
				mainHeight,
				ckptStartY: 0,
				ckptEndY: 0,
				extStartY: 0,
				extEndY: 0,
				rightStartX: leftWidth + 1,
			};

			const leftLines = this.renderLeftRail(leftWidth, mainHeight, meta, selectedCkpt, counts);
			const rightLines = this.renderRightRail(
				leftWidth + 1,
				0,
				rightWidth,
				mainHeight,
				meta,
				selectedCkpt,
			);
			workspaceLines = joinColumns(leftLines, rightLines, leftWidth, rightWidth, 1);
		}

		// Clean persistent bottom prompt box (unbroken borders!) — yielded while a stacked
		// bottom overlay (such as rpiv-ask-user-question) owns the bottom dock.
		const promptStartY = mainHeight;
		const promptLines = dockedAboveOverlay
			? []
			: this.prompt.renderPromptBox({
					width: safeWidth,
					focused: this.activeFocus === "prompt",
					streaming: meta.streaming,
				});
		if (!dockedAboveOverlay) {
			this.hitRegions.push({
				x: 0,
				y: promptStartY,
				width: safeWidth,
				height: promptLines.length,
				action: { type: "focus_prompt" },
			});
		}

		// Clean separate status line underneath prompt box (or directly above a docked overlay)
		const bottomMetaLines: string[] = [];
		if (showStatusStrip) {
			const statusY = promptStartY + promptLines.length;
			const pendingExt = this.extensions.getPendingChangeCount();
			const pendingTag = pendingExt > 0 ? ` (${pendingExt} pending)` : "";
			const branchPart = meta.git.branch ? ` (${meta.git.branch})` : "";
			const cwdShort = meta.cwdLabel.split("/").filter(Boolean).at(-1) ?? meta.cwdLabel;
			const toast =
				this.toastMessage && Date.now() < this.toastUntil
					? ` · ${paint(this.toastMessage, PALETTE.accent, PALETTE.bold)}`
					: "";
			const askHeaders =
				meta.askUserHeaders && meta.askUserHeaders.length > 0
					? ` (${meta.askUserHeaders.join(" · ")})`
					: "";
			const liveDot = meta.awaitingUserAnswer
				? ` ${paint(`● awaiting answer${askHeaders}`, PALETTE.accent, PALETTE.bold)}`
				: meta.streaming
					? ` ${paint("● streaming", PALETTE.success, PALETTE.bold)}`
					: "";
			const leftMeta = dockedAboveOverlay && meta.awaitingUserAnswer
				? `${paint("? Ask User Question", PALETTE.accent, PALETTE.bold)}${askHeaders ? paint(askHeaders, PALETTE.ink) : ""}${toast}`
				: safeWidth < 96
					? `${paint(`${cwdShort}${branchPart}`, PALETTE.inkMuted)} · ${paint(`${counts.enabledSkills}/${counts.totalSkills}s ${counts.enabledPlugins}/${counts.totalPlugins}p${pendingTag}`, PALETTE.inkMuted)}${liveDot}${toast}`
					: `${paint(`${meta.cwdLabel}${branchPart}`, PALETTE.inkMuted)} · ${paint(`${counts.enabledSkills}/${counts.totalSkills} skills · ${counts.enabledPlugins}/${counts.totalPlugins} plugins${pendingTag}`, PALETTE.inkMuted)}${liveDot}${toast}`;
			const zenBtn = paint(this.zenMode ? "[z Sidebar]" : "[z Zen]", PALETTE.accent);
			const rightMeta = dockedAboveOverlay
				? paint("scroll above · Ctrl+] collapse · Esc cancel", PALETTE.inkMuted)
				: safeWidth < 88
					? `${paint(`${meta.modelLabel} · ${meta.contextLabel}`, PALETTE.ink)}  ${zenBtn}`
					: `${paint(`${meta.modelLabel} (${meta.thinkingLevel}) · ${meta.contextLabel} · ${meta.costLabel}`, PALETTE.ink)}  ${zenBtn}`;
			if (!dockedAboveOverlay) {
				const zenW = visibleWidth(zenBtn);
				this.hitRegions.push({
					x: Math.max(0, safeWidth - zenW - 1),
					y: statusY,
					width: zenW,
					height: 1,
					action: { type: "toggle_zen" },
				});
			}
			bottomMetaLines.push(fillRow(` ${leftMeta}`, `${rightMeta} `, safeWidth));
		}

		// Concise lazygit-style single-line keybind bar
		const footerLines: string[] = [];
		if (!dockedAboveOverlay) {
			const footerY = promptStartY + promptLines.length + bottomMetaLines.length;
			const { left: navLeft, right: navRight } = this.buildNavInstructions(
				safeWidth,
				footerY,
				selectedCkpt?.id,
			);
			footerLines.push(fillRow(` ${navLeft}`, `${navRight} `, safeWidth));
		}

		const screen = [
			...workspaceLines.slice(0, mainHeight),
			...promptLines,
			...bottomMetaLines,
			...footerLines,
		];
		while (screen.length < termHeight) {
			screen.push(padRight("", safeWidth));
		}

		const activeSubmenu = dockedAboveOverlay ? undefined : this.callbacks.getActiveSubmenu?.();
		if (activeSubmenu) {
			this.wasSubmenuOpen = true;
			this.compositePiSubmenuModal(screen, safeWidth, termHeight, activeSubmenu);
		} else {
			this.activeSubmenuModal = undefined;
			if (this.wasSubmenuOpen) {
				this.wasSubmenuOpen = false;
				this.callbacks.onSubmenuClosed?.();
			}
			if (!dockedAboveOverlay) {
				if (this.activeFocus === "prompt" && this.prompt.hasSuggestions()) {
					this.compositeAutocompletePopup(screen, safeWidth, promptStartY);
				}
				if (this.quickJumpOpen) {
					this.compositeQuickJumpModal(screen, safeWidth, termHeight);
				} else if (this.helpOpen) {
					this.compositeHelpModal(screen, safeWidth, termHeight);
				}
			}
		}

		return screen.slice(0, termHeight);
	}

	/**
	 * Zen Mode layout modeled on pi-open-tui:
	 * Sidebar panels [1], [2], [3] are completely collapsed; full terminal width goes to the
	 * clean open-tui header + continuous scrollable transcript (keeping all lazypi shortcuts,
	 * fuzzy `/` commands, checkpoints, and mouse scrolling active!).
	 */
	private renderZenWorkspace(
		width: number,
		height: number,
		meta: ReturnType<WorkspaceCallbacks["getSessionMeta"]>,
		selectedCkpt: Checkpoint | undefined,
	): string[] {
		const totalCkpts = this.checkpoints.getAll().length;
		const branch = meta.git.branch ? ` (${meta.git.branch}${meta.git.dirty ? "*" : ""})` : "";
		const headerLeft =
			` ${paint("π", PALETTE.accent, PALETTE.bold)} ${paint("pi", PALETTE.ink, PALETTE.bold)}` +
			`  ${paint(meta.modelLabel, PALETTE.info, PALETTE.bold)} ${paint(`(${meta.thinkingLevel})`, PALETTE.inkMuted)}` +
			`  ${paint(`${meta.cwdLabel}${branch}`, PALETTE.inkMuted)}`;
		const ckptTag = selectedCkpt
			? `${paint(selectedCkpt.id, PALETTE.accent, PALETTE.bold)}${paint(`/${totalCkpts}`, PALETTE.inkMuted)}`
			: paint("0 ckpts", PALETTE.inkMuted);
		const diffCount = this.getActiveDiffFiles(selectedCkpt, meta).length;
		const tabLabels: Array<[string, OutputTab]> = [
			["Transcript", "transcript"],
			[diffCount > 0 ? `Diff(${diffCount})` : "Diff", "diff"],
			["Tools", "tools"],
			["Thinking", "thinking"],
		];
		const tabStr = tabLabels
			.map(([lbl, tab]) =>
				this.outputTab === tab
					? paint(lbl, PALETTE.accent, PALETTE.bold, PALETTE.underline)
					: paint(lbl, PALETTE.inkMuted),
			)
			.join(paint(" · ", PALETTE.border));
		const headerRight =
			width >= 90 ? `${tabStr}  ${paint("│", PALETTE.border)}  ${ckptTag} ` : `${ckptTag} `;

		// Clickable tabs in Zen header when wide enough
		if (width >= 90) {
			const rightW = visibleWidth(headerRight);
			let tx = Math.max(0, width - rightW);
			for (const [lbl, tab] of tabLabels) {
				this.hitRegions.push({
					x: tx,
					y: 0,
					width: lbl.length,
					height: 1,
					action: { type: "select_output_tab", tab },
				});
				tx += lbl.length + 3;
			}
		}

		const headerLine = fillRow(headerLeft, headerRight, width);
		const ruleLine = paint("─".repeat(width), PALETTE.border);
		const bodyHeight = Math.max(1, height - 2);

		this.hitRegions.push({
			x: 0,
			y: 2,
			width,
			height: bodyHeight,
			action: { type: "focus_pane", pane: "output" },
		});

		const bodyLines = this.renderOutputContentViewport({
			startX: 0,
			startY: 2,
			width,
			height: bodyHeight,
			meta,
			selectedCkpt,
		});

		return [headerLine, ruleLine, ...bodyLines];
	}

	private renderNarrowWorkspace(
		width: number,
		height: number,
		meta: ReturnType<WorkspaceCallbacks["getSessionMeta"]>,
		selectedCkpt: Checkpoint | undefined,
		counts: ReturnType<ExtensionsManager["getCounts"]>,
	): string[] {
		const activePane: PaneId =
			this.activeFocus === "prompt" ? this.lastWorkspacePane : this.activeFocus;
		const allCkpts = this.checkpoints.getAll();

		const tabs: Array<{ pane: PaneId; label: string }> = [
			{ pane: "session", label: "[1]Ses" },
			{ pane: "checkpoints", label: `[2]Ckpt(${allCkpts.length})` },
			{ pane: "extensions", label: `[3]Ext(${counts.enabledSkills})` },
			{ pane: "output", label: selectedCkpt ? `[4]${selectedCkpt.id}` : "[4]Out" },
		];
		const tabParts: string[] = [];
		let tx = 1;
		for (const t of tabs) {
			const isActive = activePane === t.pane;
			tabParts.push(
				isActive
					? paint(t.label, PALETTE.accent, PALETTE.bold, PALETTE.underline)
					: paint(t.label, PALETTE.inkMuted),
			);
			this.hitRegions.push({
				x: tx,
				y: 0,
				width: t.label.length,
				height: 1,
				action: { type: "focus_pane", pane: t.pane },
			});
			tx += t.label.length + 2;
		}
		const zenBtn = paint("[z Zen]", PALETTE.accent);
		this.hitRegions.push({
			x: Math.max(0, width - visibleWidth(zenBtn) - 1),
			y: 0,
			width: visibleWidth(zenBtn),
			height: 1,
			action: { type: "toggle_zen" },
		});
		const tabBar = fillRow(` ${tabParts.join("  ")}`, `${zenBtn} `, width);

		const paneHeight = Math.max(4, height - 1);
		let paneLines: string[];
		if (activePane === "session") {
			paneLines = this.renderStatusPane(width, paneHeight, 1, meta, selectedCkpt, counts);
		} else if (activePane === "checkpoints") {
			paneLines = this.renderCheckpointsPane(width, paneHeight, 1, selectedCkpt);
		} else if (activePane === "extensions") {
			paneLines = this.renderExtensionsPane(width, paneHeight, 1, counts, false);
		} else {
			paneLines = this.renderRightRail(0, 1, width, paneHeight, meta, selectedCkpt, true);
		}

		return [tabBar, ...paneLines.slice(0, paneHeight)];
	}

	/**
	 * Lazygit [1] Status pane: ultra-clean 3-row box (1 crisp line inside) at top-left!
	 */
	private renderStatusPane(
		width: number,
		height: number,
		startY: number,
		meta: ReturnType<WorkspaceCallbacks["getSessionMeta"]>,
		selectedCkpt: Checkpoint | undefined,
		counts: ReturnType<ExtensionsManager["getCounts"]>,
	): string[] {
		this.hitRegions.push({
			x: 0,
			y: startY,
			width,
			height,
			action: { type: "focus_pane", pane: "session" },
		});
		const repoShort = meta.cwdLabel.split("/").filter(Boolean).at(-1) ?? meta.cwdLabel;
		const branch = meta.git.branch ? `${paint(meta.git.branch, PALETTE.info, PALETTE.bold)} → ` : "";
		const dirtyMark = meta.git.dirty ? paint(" *", PALETTE.accent) : "";
		const liveTag = meta.streaming ? paint(" ●", PALETTE.success) : "";

		const lines = [
			` ${branch}${paint(repoShort, PALETTE.ink)}${dirtyMark}${liveTag}`,
		];
		if (height >= 4) {
			lines.push(
				` ${paint(selectedCkpt ? `${selectedCkpt.id}  ${selectedCkpt.title}` : "ready", PALETTE.inkMuted)}`,
			);
		}
		if (height >= 5) {
			lines.push(
				` ${paint(`${counts.enabledSkills}/${counts.totalSkills} skills · ${counts.enabledPlugins}/${counts.totalPlugins} plugins`, PALETTE.inkMuted)}`,
			);
		}

		return renderBoxPane({
			title: "[1] Status",
			width,
			height,
			collapsed: height <= 1,
			focused: this.activeFocus === "session",
			lines,
		});
	}

	/**
	 * Lazygit [2] Checkpoints pane:
	 * - Sub-tabs directly in top border: `[2] Checkpoints - Code - Pin`
	 * - Clean 1-line commit rows: ONLY `<id>  <title>` (no diff stats / timestamps clutter!)
	 * - Counter `1 of N` quietly in the bottom-right border (just like lazygit!).
	 */
	private renderCheckpointsPane(
		width: number,
		height: number,
		startY: number,
		selectedCkpt: Checkpoint | undefined,
	): string[] {
		this.hitRegions.push({
			x: 0,
			y: startY,
			width,
			height,
			action: { type: "focus_pane", pane: "checkpoints" },
		});
		const ckptInnerW = width - 2;
		const filtered = this.checkpoints.getFiltered(this.ckptFilter);
		const activeIdx = Math.max(
			0,
			filtered.findIndex((c) => c.id === selectedCkpt?.id),
		);

		const isFocused = this.activeFocus === "checkpoints";
		const mkTab = (label: string, active: boolean) =>
			active
				? paint(label, isFocused ? PALETTE.accent : PALETTE.ink, PALETTE.bold, PALETTE.underline)
				: paint(label, PALETTE.inkMuted);
		const prefix = "[2]";
		const tAll = width >= 34 ? "Checkpoints" : "All";
		const tCode = "Code";
		const tPin = "Pin";
		const sepRaw = " - ";
		const sep = paint(sepRaw, PALETTE.border);
		const titleRich = `${paint(prefix, isFocused ? PALETTE.accent : PALETTE.ink, PALETTE.bold)} ${mkTab(tAll, this.ckptFilter === "all")}${sep}${mkTab(tCode, this.ckptFilter === "code")}${sep}${mkTab(tPin, this.ckptFilter === "pinned")}`;

		// Clickable headline sub-tabs on top border (y = startY)
		let tx = 3 + prefix.length + 1;
		this.hitRegions.push({
			x: tx,
			y: startY,
			width: tAll.length,
			height: 1,
			action: { type: "select_ckpt_filter", filter: "all" },
		});
		tx += tAll.length + sepRaw.length;
		this.hitRegions.push({
			x: tx,
			y: startY,
			width: tCode.length,
			height: 1,
			action: { type: "select_ckpt_filter", filter: "code" },
		});
		tx += tCode.length + sepRaw.length;
		this.hitRegions.push({
			x: tx,
			y: startY,
			width: tPin.length,
			height: 1,
			action: { type: "select_ckpt_filter", filter: "pinned" },
		});

		const ckptBody: string[] = [];
		const visibleItems = Math.max(1, height - 2);

		if (activeIdx < this.ckptScroll) this.ckptScroll = activeIdx;
		if (activeIdx >= this.ckptScroll + visibleItems) {
			this.ckptScroll = activeIdx - visibleItems + 1;
		}
		this.ckptScroll = Math.max(
			0,
			Math.min(this.ckptScroll, Math.max(0, filtered.length - visibleItems)),
		);

		if (filtered.length === 0) {
			ckptBody.push(paint(" No checkpoints yet", PALETTE.inkMuted));
		} else {
			for (let i = 0; i < visibleItems; i++) {
				const ckpt = filtered[this.ckptScroll + i];
				if (!ckpt) break;
				const isSel = ckpt.id === selectedCkpt?.id;
				const mark = ckpt.streaming ? "◆" : ckpt.pinned ? "★" : " ";

				if (isSel && isFocused) {
					// Lazygit full-row reverse-video highlight when focused!
					const rawLine = ` ${mark}${ckpt.id}  ${ckpt.title}`;
					const fitted = padRight(truncateToWidth(rawLine, ckptInnerW, "…"), ckptInnerW);
					ckptBody.push(`${PALETTE.inverse}${PALETTE.bold}${fitted}${PALETTE.reset}`);
				} else if (isSel) {
					const markColored = ckpt.streaming
						? paint("◆", PALETTE.success)
						: ckpt.pinned
							? paint("★", PALETTE.accent)
							: " ";
					const row = `${paint("▌", PALETTE.accent)}${markColored}${paint(ckpt.id, PALETTE.accent, PALETTE.bold)}  ${paint(ckpt.title, PALETTE.ink, PALETTE.bold)}`;
					ckptBody.push(padRight(truncateToWidth(row, ckptInnerW, "…"), ckptInnerW));
				} else {
					const markColored = ckpt.streaming
						? paint("◆", PALETTE.success)
						: ckpt.pinned
							? paint("★", PALETTE.accent)
							: " ";
					const hashColor = ckpt.streaming ? PALETTE.success : PALETTE.info;
					const row = ` ${markColored}${paint(ckpt.id, hashColor)}  ${paint(ckpt.title, PALETTE.ink)}`;
					ckptBody.push(padRight(truncateToWidth(row, ckptInnerW, "…"), ckptInnerW));
				}

				const rowScreenY = startY + 1 + i;
				this.hitRegions.push({
					x: 1,
					y: rowScreenY,
					width: ckptInnerW,
					height: 1,
					action: { type: "select_ckpt", id: ckpt.id },
				});
			}
		}

		const counter = filtered.length > 0 ? `${activeIdx + 1} of ${filtered.length}` : undefined;
		return renderBoxPane({
			title: "[2] Checkpoints",
			titleRich,
			bottomRight: counter ? paint(counter, isFocused ? PALETTE.accent : PALETTE.inkMuted) : undefined,
			width,
			height,
			focused: isFocused,
			lines: ckptBody,
		});
	}

	/**
	 * Lazygit [3] Skills - Plugins pane:
	 * - Clean headline: `[3] Skills - Plugins`
	 * - Clean 1-line rows: `[x] name` (no per-row metadata clutter; full details preview in [4]!)
	 * - Counter `1 of N` in bottom-right border.
	 */
	private renderExtensionsPane(
		width: number,
		height: number,
		startY: number,
		counts: ReturnType<ExtensionsManager["getCounts"]>,
		collapsible: boolean,
	): string[] {
		const sLabel = "Skills";
		const pLabel = "Plugins";

		if (collapsible && this.extensionsCollapsed) {
			this.hitRegions.push({
				x: 0,
				y: startY,
				width,
				height: 1,
				action: { type: "toggle_ext_collapse" },
			});
			return renderBoxPane({
				title: `▸ [3] Skills - Plugins`,
				rightLabel: `${counts.enabledSkills}/${counts.totalSkills} · b`,
				width,
				height: 1,
				focused: false,
				collapsed: true,
				lines: [],
			});
		}

		this.hitRegions.push({
			x: 0,
			y: startY,
			width,
			height,
			action: { type: "focus_pane", pane: "extensions" },
		});

		const isFocused = this.activeFocus === "extensions" && !this.extInspectorFocused;
		const mkExtTab = (label: string, active: boolean) =>
			active
				? paint(label, isFocused ? PALETTE.accent : PALETTE.ink, PALETTE.bold, PALETTE.underline)
				: paint(label, PALETTE.inkMuted);
		const prefix = "[3]";
		const sepRaw = " - ";
		const sep = paint(sepRaw, PALETTE.border);
		const titleRich = `${paint(prefix, isFocused ? PALETTE.accent : PALETTE.ink, PALETTE.bold)} ${mkExtTab(sLabel, this.extensionsTab === "skills")}${sep}${mkExtTab(pLabel, this.extensionsTab === "plugins")}`;

		let tx = 3 + prefix.length + 1;
		this.hitRegions.push({
			x: tx,
			y: startY,
			width: sLabel.length,
			height: 1,
			action: { type: "select_ext_tab", tab: "skills" },
		});
		tx += sLabel.length + sepRaw.length;
		this.hitRegions.push({
			x: tx,
			y: startY,
			width: pLabel.length,
			height: 1,
			action: { type: "select_ext_tab", tab: "plugins" },
		});
		if (collapsible) {
			this.hitRegions.push({
				x: Math.max(0, width - 8),
				y: startY,
				width: 8,
				height: 1,
				action: { type: "toggle_ext_collapse" },
			});
		}

		const extInnerW = width - 2;
		const extBody: string[] = [];
		const extItems = this.getFilteredExtensions();
		this.extCursor = Math.max(0, Math.min(this.extCursor, Math.max(0, extItems.length - 1)));

		let rowOffsetY = 1;

		// Skills scope (Project/Global) + sort (Group/A-Z) compact clickable toolbar
		if (this.extensionsTab === "skills" && height >= 5) {
			const scopeMode = this.getSkillScope();
			const sortMode = this.getSkillSort();
			const scopeRaw = scopeMode === "project" ? "Project" : "Global";
			const sortRaw = sortMode === "group" ? "Group" : "A-Z";
			const leftBar = ` ${paint(scopeRaw, PALETTE.accent, PALETTE.bold)}${paint(" (t)", PALETTE.inkMuted)}`;
			const rightBar = `${paint(sortRaw, PALETTE.info, PALETTE.bold)}${paint(" (s) ", PALETTE.inkMuted)}`;
			extBody.push(fillRow(leftBar, rightBar, extInnerW));
			const barY = startY + rowOffsetY;
			this.hitRegions.push({
				x: 1,
				y: barY,
				width: Math.max(10, Math.floor(extInnerW / 2)),
				height: 1,
				action: { type: "toggle_skill_scope" },
			});
			this.hitRegions.push({
				x: 1 + Math.max(10, Math.floor(extInnerW / 2)),
				y: barY,
				width: Math.max(8, extInnerW - Math.max(10, Math.floor(extInnerW / 2))),
				height: 1,
				action: { type: "toggle_skill_sort" },
			});
			rowOffsetY++;
		}

		if (this.extFilterMode || this.extFilterQuery) {
			const filterText = this.extFilterQuery || "filter…";
			extBody.push(
				fillRow(
					` ${paint("/", PALETTE.accent, PALETTE.bold)} ${paint(filterText, this.extFilterQuery ? PALETTE.ink : PALETTE.inkMuted)}`,
					paint(`${extItems.length} `, PALETTE.inkMuted),
					extInnerW,
				),
			);
			rowOffsetY++;
		}

		const listSpace = Math.max(1, height - 2 - (rowOffsetY - 1));

		if (extItems.length === 0) {
			extBody.push(paint(" No matches", PALETTE.inkMuted));
		} else if (this.extensionsTab === "skills") {
			const sortMode = this.getSkillSort();
			type SkillDisplayRow =
				| { kind: "header"; group: string; color: string; count: number }
				| { kind: "item"; itemIdx: number; item: (typeof extItems)[number] };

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
				(r) => r.kind === "item" && r.itemIdx === this.extCursor,
			);
			if (cursorDisplayIdx < 0) cursorDisplayIdx = 0;
			if (cursorDisplayIdx < this.extScroll) {
				this.extScroll =
					cursorDisplayIdx > 0 && displayRows[cursorDisplayIdx - 1]?.kind === "header"
						? cursorDisplayIdx - 1
						: cursorDisplayIdx;
			}
			if (cursorDisplayIdx >= this.extScroll + listSpace) {
				this.extScroll = cursorDisplayIdx - listSpace + 1;
			}
			this.extScroll = Math.max(
				0,
				Math.min(this.extScroll, Math.max(0, displayRows.length - listSpace)),
			);

			for (let i = 0; i < listSpace; i++) {
				const row = displayRows[this.extScroll + i];
				if (!row) break;
				if (row.kind === "header") {
					const hdr = ` ${paint("●", row.color, PALETTE.bold)} ${paint(row.group, row.color, PALETTE.bold)} ${paint(`(${row.count})`, PALETTE.inkMuted)}`;
					extBody.push(padRight(truncateToWidth(hdr, extInnerW, "…"), extInnerW));
					continue;
				}

				const { item, itemIdx } = row;
				const isSelRow = itemIdx === this.extCursor;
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
								: isSelRow && this.extInspectorFocused
									? paint(item.name, PALETTE.accent, PALETTE.bold)
									: paint(item.name, PALETTE.ink);
					const lead = isSelRow && this.extInspectorFocused ? paint("▌", PALETTE.accent) : " ";
					const groupDot =
						sortMode === "alpha" ? `${paint("▪", grpColor)} ` : "  ";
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
				this.hitRegions.push({
					x: 1,
					y: rowY,
					width: extInnerW,
					height: 1,
					action: { type: "select_ext_row", index: itemIdx, toggle: false },
				});
				this.hitRegions.push({
					x: 1,
					y: rowY,
					width: 4,
					height: 1,
					action: { type: "select_ext_row", index: itemIdx, toggle: true },
				});
			}
		} else {
			if (this.extCursor < this.extScroll) this.extScroll = this.extCursor;
			if (this.extCursor >= this.extScroll + listSpace) {
				this.extScroll = this.extCursor - listSpace + 1;
			}
			for (let i = 0; i < listSpace; i++) {
				const realIdx = this.extScroll + i;
				const item = extItems[realIdx];
				if (!item) break;
				const isCur = isFocused && realIdx === this.extCursor;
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
				this.hitRegions.push({
					x: 1,
					y: rowY,
					width: extInnerW,
					height: 1,
					action: { type: "select_ext_row", index: realIdx, toggle: false },
				});
				this.hitRegions.push({
					x: 1,
					y: rowY,
					width: 5,
					height: 1,
					action: { type: "select_ext_row", index: realIdx, toggle: true },
				});
			}
		}

		const counter = extItems.length > 0 ? `${this.extCursor + 1} of ${extItems.length}` : undefined;
		return renderBoxPane({
			title: "[3] Skills - Plugins",
			titleRich,
			rightLabel: collapsible ? "b" : undefined,
			bottomRight: counter ? paint(counter, isFocused ? PALETTE.accent : PALETTE.inkMuted) : undefined,
			width,
			height,
			focused: isFocused,
			lines: extBody,
		});
	}

	private renderLeftRail(
		width: number,
		height: number,
		meta: ReturnType<WorkspaceCallbacks["getSessionMeta"]>,
		selectedCkpt: Checkpoint | undefined,
		counts: ReturnType<ExtensionsManager["getCounts"]>,
	): string[] {
		// Lazygit accordion proportions: slim 3-row [1] Status, focused pane expands!
		const statusHeight = height >= 12 ? 3 : 1;
		const remaining = Math.max(5, height - statusHeight);
		const extHeight = this.extensionsCollapsed
			? 1
			: this.activeFocus === "extensions"
				? Math.max(6, Math.floor(remaining * 0.58))
				: Math.max(5, Math.floor(remaining * 0.34));
		const ckptHeight = Math.max(4, remaining - extHeight);

		const yStatus = 0;
		const yCkpt = yStatus + statusHeight;
		const yExt = yCkpt + ckptHeight;

		this.layoutMeta.ckptStartY = yCkpt;
		this.layoutMeta.ckptEndY = yExt;
		this.layoutMeta.extStartY = yExt;
		this.layoutMeta.extEndY = yExt + extHeight;

		const statusLines = this.renderStatusPane(
			width,
			statusHeight,
			yStatus,
			meta,
			selectedCkpt,
			counts,
		);
		const ckptLines = this.renderCheckpointsPane(width, ckptHeight, yCkpt, selectedCkpt);
		const extLines = this.renderExtensionsPane(width, extHeight, yExt, counts, true);

		return [...statusLines, ...ckptLines, ...extLines];
	}

	private renderRightRail(
		startX: number,
		startY: number,
		width: number,
		height: number,
		meta: ReturnType<WorkspaceCallbacks["getSessionMeta"]>,
		selectedCkpt: Checkpoint | undefined,
		forceOutput = false,
	): string[] {
		if (!forceOutput && this.activeFocus === "extensions" && !this.extensionsCollapsed) {
			this.hitRegions.push({
				x: startX,
				y: startY,
				width,
				height,
				action: { type: "focus_ext_inspector" },
			});
			return this.renderExtensionInspector(width, height);
		}

		this.hitRegions.push({
			x: startX,
			y: startY,
			width,
			height,
			action: { type: "focus_pane", pane: "output" },
		});

		const innerW = width - 2;

		const isFocused = this.activeFocus === "output";
		const mkTab = (label: string, active: boolean) =>
			active
				? paint(label, isFocused ? PALETTE.accent : PALETTE.ink, PALETTE.bold, PALETTE.underline)
				: paint(label, PALETTE.inkMuted);
		const activeDiffs = this.getActiveDiffFiles(selectedCkpt, meta);
		const diffCount = activeDiffs.length;
		const toolCount = selectedCkpt?.tools.length ?? 0;
		const compactTabs = innerW < 52;
		const tTrans = compactTabs ? "Chat" : "Transcript";
		const tDiff = diffCount > 0 ? `Diff(${diffCount})` : "Diff";
		const tTools = toolCount > 0 ? `Tools(${toolCount})` : "Tools";
		const tThink = compactTabs ? "Think" : "Thinking";

		const prefix = "[4]";
		const sepRaw = " - ";
		const sep = paint(sepRaw, PALETTE.border);
		const titleRich =
			`${paint(prefix, isFocused ? PALETTE.accent : PALETTE.ink, PALETTE.bold)} ` +
			`${mkTab(tTrans, this.outputTab === "transcript")}${sep}` +
			`${mkTab(tDiff, this.outputTab === "diff")}${sep}` +
			`${mkTab(tTools, this.outputTab === "tools")}${sep}` +
			`${mkTab(tThink, this.outputTab === "thinking")}`;

		let tx = startX + 3 + prefix.length + 1;
		const tabPairs: Array<[string, OutputTab]> = [
			[tTrans, "transcript"],
			[tDiff, "diff"],
			[tTools, "tools"],
			[tThink, "thinking"],
		];
		for (const [label, tab] of tabPairs) {
			this.hitRegions.push({
				x: tx,
				y: startY,
				width: label.length,
				height: 1,
				action: { type: "select_output_tab", tab },
			});
			tx += label.length + sepRaw.length;
		}

		const viewportHeight = Math.max(1, height - 2);
		const bodyLines = this.renderOutputContentViewport({
			startX: startX + 1,
			startY: startY + 1,
			width: innerW,
			height: viewportHeight,
			meta,
			selectedCkpt,
		});

		const diffBottomTag =
			this.outputTab === "diff" && activeDiffs.length > 0
				? `${this.diffFileIdx + 1}/${activeDiffs.length} files`
				: undefined;
		const bottomMeta =
			!this.followLive && this.checkpoints.getLatest()?.streaming
				? "paused · G live"
				: diffBottomTag
					? this.lastOutputMaxScroll > 0
						? `${diffBottomTag} · ${Math.round((this.outputScroll / this.lastOutputMaxScroll) * 100)}%`
						: diffBottomTag
					: this.lastOutputMaxScroll > 0
						? `${this.selectedCheckpointId ?? selectedCkpt?.id ?? ""} · ${Math.round((this.outputScroll / this.lastOutputMaxScroll) * 100)}%`
						: (this.selectedCheckpointId ?? selectedCkpt?.id);

		return renderBoxPane({
			title: "[4] Output",
			titleRich,
			bottomRight: bottomMeta ? paint(bottomMeta, isFocused ? PALETTE.accent : PALETTE.inkMuted) : undefined,
			width,
			height,
			focused: isFocused,
			lines: bodyLines,
		});
	}

	/**
	 * Shared scrollable viewport renderer for both [4] Output and Zen Mode.
	 * In `transcript` tab, renders ALL checkpoints continuously and maintains exact
	 * bidirectional sync between scroll offset and active checkpoint selection!
	 * In `diff` tab, renders a pinned Changed Files selector on top + ONLY the selected
	 * file's diff below so you can inspect each file individually without scrolling past others!
	 */
	private renderOutputContentViewport(options: {
		startX: number;
		startY: number;
		width: number;
		height: number;
		meta: ReturnType<WorkspaceCallbacks["getSessionMeta"]>;
		selectedCkpt: Checkpoint | undefined;
	}): string[] {
		const { startX, startY, width, height, meta, selectedCkpt } = options;

		if (this.outputTab === "diff") {
			this.transcriptAnchors = [];
			return this.renderDiffViewport(options);
		}

		this.diffListBounds = undefined;
		this.lastOutputViewportHeight = height;

		const rawContentLines: Array<{ line: string; checkpointId?: string; toolIndex?: number }> = [];
		const allCheckpoints = this.checkpoints.getAll();

		if (allCheckpoints.length === 0) {
			this.transcriptAnchors = [];
			rawContentLines.push({ line: "" });
			rawContentLines.push({
				line: paint("  lazypi — lazygit-inspired TUI for Pi", PALETTE.ink, PALETTE.bold),
			});
			rawContentLines.push({ line: "" });
			rawContentLines.push({
				line: paint("  i         Focus prompt box", PALETTE.inkMuted),
			});
			rawContentLines.push({
				line: paint("  /neo      Fuzzy-find commands & models (/model gemini-4-neon)", PALETTE.inkMuted),
			});
			rawContentLines.push({
				line: paint("  j / k     Scroll transcript or browse checkpoints in [2]", PALETTE.inkMuted),
			});
			rawContentLines.push({
				line: paint("  b / z     Collapse [3] drawer / toggle Zen mode (open-tui layout)", PALETTE.inkMuted),
			});
		} else if (this.outputTab === "transcript") {
			this.buildFullTranscriptLines(allCheckpoints, width, rawContentLines);
		} else if (selectedCkpt && this.outputTab === "tools") {
			this.transcriptAnchors = [];
			this.buildToolsLines(selectedCkpt, width, rawContentLines);
		} else if (selectedCkpt) {
			this.transcriptAnchors = [];
			this.buildThinkingLines(selectedCkpt, width, rawContentLines);
		}

		const maxScroll = Math.max(0, rawContentLines.length - height);
		this.lastOutputMaxScroll = maxScroll;

		if (this.outputTab === "transcript") {
			if (this.pendingJumpToCheckpointId) {
				const anchor = this.transcriptAnchors.find(
					(a) => a.checkpointId === this.pendingJumpToCheckpointId,
				);
				if (anchor) {
					this.outputScroll = Math.max(0, Math.min(maxScroll, anchor.startLine));
				}
				this.pendingJumpToCheckpointId = undefined;
			} else if (this.followLive) {
				this.outputScroll = maxScroll;
			} else {
				this.outputScroll = Math.max(0, Math.min(maxScroll, this.outputScroll));
			}
		} else if (this.outputTab === "thinking" && this.followLive && selectedCkpt?.streaming) {
			this.outputScroll = maxScroll;
		} else {
			this.outputScroll = Math.max(0, Math.min(maxScroll, this.outputScroll));
		}

		const visibleSlice = rawContentLines.slice(this.outputScroll, this.outputScroll + height);
		const out: string[] = [];
		for (let r = 0; r < height; r++) {
			const entry = visibleSlice[r];
			out.push(padRight(entry?.line ?? "", width));
			if (entry?.toolIndex !== undefined) {
				const ownerId = entry.checkpointId ?? selectedCkpt?.id;
				if (ownerId) {
					this.hitRegions.push({
						x: startX,
						y: startY + r,
						width,
						height: 1,
						action: {
							type: "toggle_tool",
							checkpointId: ownerId,
							toolIndex: entry.toolIndex,
						},
					});
				}
			}
		}
		return out;
	}

	/**
	 * Two-panel Diff viewport (lazygit style):
	 * - Top: scope bar (All changed vs active checkpoint)
	 * - Left panel: Changed Files list (j/k to choose file, Enter to focus right Diff panel)
	 * - Right panel: Selected file's unified diff (j/k or Shift+J/K to scroll, Esc returns to Files)
	 * - Width split is resizable with Shift+[ and Shift+]!
	 */
	private renderDiffViewport(options: {
		startX: number;
		startY: number;
		width: number;
		height: number;
		meta: ReturnType<WorkspaceCallbacks["getSessionMeta"]>;
		selectedCkpt: Checkpoint | undefined;
	}): string[] {
		const { startX, startY, width, height, meta, selectedCkpt } = options;
		const allFiles = this.getAllChangedFiles(meta);
		const ckptFiles = this.getCheckpointDiffFiles(selectedCkpt, meta.cwd);
		const files = this.diffScope === "checkpoint" ? ckptFiles : allFiles;

		const out: string[] = [];

		// Row 0: Scope bar (All changed vs selected checkpoint)
		const allRaw = `All changed (${allFiles.length})`;
		const ckptRaw = selectedCkpt ? `${selectedCkpt.id} (${ckptFiles.length})` : undefined;
		const sepRaw = " · ";
		const allStyled =
			this.diffScope === "all"
				? paint(allRaw, PALETTE.accent, PALETTE.bold, PALETTE.underline)
				: paint(allRaw, PALETTE.inkMuted);
		const ckptStyled = ckptRaw
			? this.diffScope === "checkpoint"
				? paint(ckptRaw, PALETTE.accent, PALETTE.bold, PALETTE.underline)
				: paint(ckptRaw, PALETTE.inkMuted)
			: "";

		const totalAdd = files.reduce((s, d) => s + d.added, 0);
		const totalDel = files.reduce((s, d) => s + d.removed, 0);
		const scopeLeft = ckptRaw
			? ` ${allStyled}${paint(sepRaw, PALETTE.border)}${ckptStyled}`
			: ` ${allStyled}`;
		const hintText =
			this.diffSubFocus === "diff" ? "Esc files · s scope" : "Enter diff · s scope";
		const scopeRight =
			files.length > 0
				? `${paint(`+${totalAdd}`, PALETTE.success)} ${paint(`-${totalDel}`, PALETTE.danger)}  ${paint(hintText, PALETTE.inkMuted)} `
				: `${paint("s scope", PALETTE.inkMuted)} `;

		out.push(fillRow(scopeLeft, scopeRight, width));
		this.hitRegions.push({
			x: startX + 1,
			y: startY,
			width: allRaw.length,
			height: 1,
			action: { type: "select_diff_scope", scope: "all" },
		});
		if (ckptRaw) {
			this.hitRegions.push({
				x: startX + 1 + allRaw.length + sepRaw.length,
				y: startY,
				width: ckptRaw.length,
				height: 1,
				action: { type: "select_diff_scope", scope: "checkpoint" },
			});
		}

		if (files.length === 0) {
			this.diffListBounds = undefined;
			this.lastOutputViewportHeight = Math.max(1, height - 1);
			this.lastOutputMaxScroll = 0;
			this.outputScroll = 0;
			if (out.length < height) {
				out.push(padRight(` ${paint("─".repeat(Math.max(4, width - 2)), PALETTE.border)}`, width));
			}
			if (out.length < height) out.push(padRight("", width));
			if (out.length < height) {
				out.push(
					padRight(
						paint(
							this.diffScope === "checkpoint" && selectedCkpt
								? `  No file changes recorded in ${selectedCkpt.id}. Press s for all changed files.`
								: "  Working tree clean — no changed files.",
							PALETTE.inkMuted,
						),
						width,
					),
				);
			}
			while (out.length < height) out.push(padRight("", width));
			return out.slice(0, height);
		}

		this.diffFileIdx = Math.max(0, Math.min(this.diffFileIdx, files.length - 1));
		const selectedFile = files[this.diffFileIdx]!;
		const selSt = selectedFile.status ?? "M";
		const isOutputFocused = this.activeFocus === "output";
		const filesFocused = isOutputFocused && this.diffSubFocus === "files";
		const diffFocused = isOutputFocused && this.diffSubFocus === "diff";

		const paintStatus = (st: FileDiffRecord["status"]) => {
			if (st === "A" || st === "?") return paint(st, PALETTE.success, PALETTE.bold);
			if (st === "D") return paint(st, PALETTE.danger, PALETTE.bold);
			if (st === "R") return paint(st, PALETTE.info, PALETTE.bold);
			return paint(st ?? "M", PALETTE.accent, PALETTE.bold);
		};

		const splitHeight = Math.max(3, height - 1);
		const splitStartY = startY + 1;

		// Side-by-side two-panel Diff layout when width >= 54
		if (width >= 54) {
			const filesW = Math.max(
				18,
				Math.min(width - 26, Math.round(width * this.diffFilesWidthRatio)),
			);
			const diffW = Math.max(20, width - filesW - 1);
			const filesInnerW = Math.max(6, filesW - 2);
			const diffInnerW = Math.max(10, diffW - 2);
			const visibleFileRows = Math.max(1, splitHeight - 2);
			const diffBodyHeight = Math.max(1, splitHeight - 2);

			if (this.diffFileIdx < this.diffListScroll) {
				this.diffListScroll = this.diffFileIdx;
			} else if (this.diffFileIdx >= this.diffListScroll + visibleFileRows) {
				this.diffListScroll = this.diffFileIdx - visibleFileRows + 1;
			}
			this.diffListScroll = Math.max(
				0,
				Math.min(this.diffListScroll, Math.max(0, files.length - visibleFileRows)),
			);

			// Hit regions for sub-panel focus + wheel bounds
			this.diffListBounds = {
				startX,
				endX: startX + filesW,
				startY: splitStartY,
				endY: splitStartY + splitHeight,
			};
			this.hitRegions.push({
				x: startX,
				y: splitStartY,
				width: filesW,
				height: splitHeight,
				action: { type: "focus_diff_subpane", subpane: "files" },
			});
			this.hitRegions.push({
				x: startX + filesW + 1,
				y: splitStartY,
				width: diffW,
				height: splitHeight,
				action: { type: "focus_diff_subpane", subpane: "diff" },
			});

			// Left panel rows (Files list)
			const fileLines: string[] = [];
			for (let i = 0; i < visibleFileRows; i++) {
				const fileIdx = this.diffListScroll + i;
				const f = files[fileIdx];
				if (!f) break;
				const isSel = fileIdx === this.diffFileIdx;
				const st = f.status ?? "M";
				const statStr = `+${f.added}/-${f.removed}`;
				const showStats = filesInnerW >= 44;

				if (isSel && filesFocused) {
					const leftText = ` ${st} ${f.path}`;
					const row = showStats
						? fillRow(leftText, `${statStr} `, filesInnerW)
						: padRight(truncateToWidth(leftText, filesInnerW, "…"), filesInnerW);
					fileLines.push(`${PALETTE.inverse}${PALETTE.bold}${row}${PALETTE.reset}`);
				} else if (isSel) {
					const leftStyled = `${paint("▌", PALETTE.accent)}${paintStatus(st)} ${paint(f.path, PALETTE.accent, PALETTE.bold)}`;
					const rightStyled = showStats
						? `${paint(`+${f.added}`, PALETTE.success)}/${paint(`-${f.removed}`, PALETTE.danger)} `
						: "";
					fileLines.push(
						showStats
							? fillRow(leftStyled, rightStyled, filesInnerW)
							: padRight(truncateToWidth(leftStyled, filesInnerW, "…"), filesInnerW),
					);
				} else {
					const leftStyled = ` ${paintStatus(st)} ${paint(f.path, PALETTE.ink)}`;
					const rightStyled = showStats
						? `${paint(`+${f.added}`, PALETTE.success)}/${paint(`-${f.removed}`, PALETTE.danger)} `
						: "";
					fileLines.push(
						showStats
							? fillRow(leftStyled, rightStyled, filesInnerW)
							: padRight(truncateToWidth(leftStyled, filesInnerW, "…"), filesInnerW),
					);
				}

				this.hitRegions.push({
					x: startX + 1,
					y: splitStartY + 1 + i,
					width: filesInnerW,
					height: 1,
					action: { type: "select_diff_file", index: fileIdx },
				});
			}

			const leftBox = renderBoxPane({
				title: "Files",
				titleRich: paint("Files", filesFocused ? PALETTE.accent : PALETTE.ink, PALETTE.bold),
				bottomRight: paint(
					`${this.diffFileIdx + 1} of ${files.length}`,
					filesFocused ? PALETTE.accent : PALETTE.inkMuted,
				),
				width: filesW,
				height: splitHeight,
				focused: filesFocused,
				lines: fileLines,
			});

			// Right panel rows (ONLY the selected file's diff!)
			this.lastOutputViewportHeight = diffBodyHeight;
			const allDiffLines = selectedFile.lines.map((dl) => this.formatDiffLine(dl, diffInnerW));
			const maxScroll = Math.max(0, allDiffLines.length - diffBodyHeight);
			this.lastOutputMaxScroll = maxScroll;
			this.outputScroll = Math.max(0, Math.min(maxScroll, this.outputScroll));
			const visibleDiff = allDiffLines.slice(
				this.outputScroll,
				this.outputScroll + diffBodyHeight,
			);

			const scrollLabel =
				maxScroll > 0
					? `${Math.round((this.outputScroll / maxScroll) * 100)}%`
					: undefined;
			const rightBottom = diffFocused
				? scrollLabel
					? `Esc files · ${scrollLabel}`
					: "Esc files"
				: scrollLabel
					? `Enter diff · ${scrollLabel}`
					: "Enter diff";

			const rightBox = renderBoxPane({
				title: selectedFile.path,
				titleRich: `${paintStatus(selSt)} ${paint(selectedFile.path, diffFocused ? PALETTE.accent : PALETTE.ink, PALETTE.bold)}`,
				rightRich: `${paint(`+${selectedFile.added}`, PALETTE.success)} ${paint(`-${selectedFile.removed}`, PALETTE.danger)}`,
				bottomRight: paint(rightBottom, diffFocused ? PALETTE.accent : PALETTE.inkMuted),
				width: diffW,
				height: splitHeight,
				focused: diffFocused,
				lines: visibleDiff,
			});

			const joined = joinColumns(leftBox, rightBox, filesW, diffW, 1);
			out.push(...joined);
			while (out.length < height) out.push(padRight("", width));
			return out.slice(0, height);
		}

		// Ultra-narrow fallback (< 54 inner width): compact stacked file list + single-file diff
		const maxListRows = Math.max(1, Math.min(4, Math.floor((height - 2) * 0.35)));
		const visibleListRows = Math.min(files.length, maxListRows);
		if (this.diffFileIdx < this.diffListScroll) this.diffListScroll = this.diffFileIdx;
		else if (this.diffFileIdx >= this.diffListScroll + visibleListRows) {
			this.diffListScroll = this.diffFileIdx - visibleListRows + 1;
		}
		this.diffListBounds = {
			startX,
			endX: startX + width,
			startY: splitStartY,
			endY: splitStartY + visibleListRows,
		};
		for (let i = 0; i < visibleListRows; i++) {
			const fileIdx = this.diffListScroll + i;
			const f = files[fileIdx]!;
			const isSel = fileIdx === this.diffFileIdx;
			const st = f.status ?? "M";
			if (isSel && filesFocused) {
				const raw = fillRow(` ▸ ${st} ${f.path}`, `+${f.added} -${f.removed} `, width);
				out.push(`${PALETTE.inverse}${PALETTE.bold}${raw}${PALETTE.reset}`);
			} else {
				out.push(
					fillRow(
						` ${isSel ? paint("▸", PALETTE.accent) : " "} ${paintStatus(st)} ${paint(f.path, isSel ? PALETTE.accent : PALETTE.ink)}`,
						`${paint(`+${f.added}`, PALETTE.success)} ${paint(`-${f.removed}`, PALETTE.danger)} `,
						width,
					),
				);
			}
			this.hitRegions.push({
				x: startX,
				y: splitStartY + i,
				width,
				height: 1,
				action: { type: "select_diff_file", index: fileIdx },
			});
		}
		if (out.length < height) {
			out.push(
				fillRow(
					` ${paint("━", diffFocused ? PALETTE.accent : PALETTE.border)} ${paintStatus(selSt)} ${paint(selectedFile.path, PALETTE.accent, PALETTE.bold)}`,
					`${paint(`${this.diffFileIdx + 1}/${files.length}`, PALETTE.inkMuted)} `,
					width,
				),
			);
		}
		const diffBodyHeight = Math.max(1, height - out.length);
		this.lastOutputViewportHeight = diffBodyHeight;
		const diffLines = selectedFile.lines.map((dl) => this.formatDiffLine(dl, width));
		const maxScroll = Math.max(0, diffLines.length - diffBodyHeight);
		this.lastOutputMaxScroll = maxScroll;
		this.outputScroll = Math.max(0, Math.min(maxScroll, this.outputScroll));
		const visibleDiff = diffLines.slice(this.outputScroll, this.outputScroll + diffBodyHeight);
		for (let r = 0; r < diffBodyHeight && out.length < height; r++) {
			out.push(padRight(visibleDiff[r] ?? "", width));
		}
		while (out.length < height) out.push(padRight("", width));
		return out.slice(0, height);
	}

	/**
	 * Builds ONE continuous scrollable transcript across ALL checkpoints (c01 -> cN),
	 * recording exact start/end line anchors for bidirectional scroll <-> checkpoint sync.
	 */
	private buildFullTranscriptLines(
		allCheckpoints: readonly Checkpoint[],
		width: number,
		out: Array<{ line: string; checkpointId?: string; toolIndex?: number }>,
	): void {
		const anchors: Array<{ checkpointId: string; startLine: number; endLine: number }> = [];
		for (let i = 0; i < allCheckpoints.length; i++) {
			const ckpt = allCheckpoints[i]!;
			if (i > 0) {
				out.push({ line: "" });
			}
			const startLine = out.length;
			this.buildSingleCheckpointTranscript(ckpt, width, out);
			const endLine = Math.max(startLine, out.length - 1);
			anchors.push({ checkpointId: ckpt.id, startLine, endLine });
		}
		this.transcriptAnchors = anchors;
	}

	private buildSingleCheckpointTranscript(
		ckpt: Checkpoint,
		width: number,
		out: Array<{ line: string; checkpointId?: string; toolIndex?: number }>,
	): void {
		const dAdd = ckpt.diffs.reduce((s, d) => s + d.added, 0);
		const dDel = ckpt.diffs.reduce((s, d) => s + d.removed, 0);
		const isCurrent = ckpt.id === this.selectedCheckpointId;
		const glyph = ckpt.pinned ? "★ " : ckpt.streaming ? "◆ " : "";

		const idPaint = isCurrent
			? paint(`${glyph}${ckpt.id}`, PALETTE.accent, PALETTE.bold)
			: paint(`${glyph}${ckpt.id}`, PALETTE.info, PALETTE.bold);
		const metaParts: string[] = [];
		if (dAdd > 0 || dDel > 0) {
			metaParts.push(`${paint(`+${dAdd}`, PALETTE.success)} ${paint(`-${dDel}`, PALETTE.danger)}`);
		}
		if (ckpt.diffs.length > 0) {
			metaParts.push(
				paint(`${ckpt.diffs.length} ${ckpt.diffs.length === 1 ? "file" : "files"}`, PALETTE.inkMuted),
			);
		}
		if (ckpt.tools.length > 0) {
			metaParts.push(
				paint(`${ckpt.tools.length} ${ckpt.tools.length === 1 ? "tool" : "tools"}`, PALETTE.inkMuted),
			);
		}
		metaParts.push(paint(formatRelativeAge(ckpt.createdAt), PALETTE.inkMuted));
		const metaLine = metaParts.join(paint(" · ", PALETTE.border));
		const hasPrompt = ckpt.userPrompt.trim().length > 0;
		const showHeaderTitle = ckpt.explicitTitle || !hasPrompt;

		if (showHeaderTitle) {
			out.push({
				line: `  ${idPaint}  ${paint(ckpt.title, isCurrent ? PALETTE.accent : PALETTE.ink, PALETTE.bold)}`,
				checkpointId: ckpt.id,
			});
			out.push({ line: `  ${metaLine}`, checkpointId: ckpt.id });
		} else {
			out.push({
				line: `  ${idPaint}  ${metaLine}`,
				checkpointId: ckpt.id,
			});
		}
		out.push({
			line: `  ${paint("─".repeat(Math.max(4, width - 4)), isCurrent ? PALETTE.accent : PALETTE.border)}`,
			checkpointId: ckpt.id,
		});

		if (hasPrompt) {
			const wrappedPrompt = wrapPlain(ckpt.userPrompt, Math.max(10, width - 6));
			for (let i = 0; i < Math.min(6, wrappedPrompt.length); i++) {
				const bar = paint("  ▎", PALETTE.accent, PALETTE.bold);
				const lead = i === 0 ? paint("❯ ", PALETTE.accent, PALETTE.bold) : "  ";
				out.push({
					line: `${bar} ${lead}${paint(wrappedPrompt[i] ?? "", PALETTE.info, PALETTE.bold)}`,
					checkpointId: ckpt.id,
				});
			}
			out.push({ line: "", checkpointId: ckpt.id });
		}

		if (ckpt.summary) {
			for (const l of wrapPlain(ckpt.summary, Math.max(10, width - 6))) {
				out.push({
					line: `  ${paint("▎", PALETTE.info)} ${paint(l, PALETTE.accent, PALETTE.italic)}`,
					checkpointId: ckpt.id,
				});
			}
			out.push({ line: "", checkpointId: ckpt.id });
		}

		if (ckpt.assistantText) {
			// Full Pi / open-tui color-coded Markdown + live syntax-highlighted streaming code blocks!
			const mdLines = this.markdown.render(ckpt.assistantText, width, 2, ckpt.streaming);
			for (const ml of mdLines) {
				out.push({ line: ml, checkpointId: ckpt.id });
			}
		}

		if (ckpt.streaming) {
			const phase = ckpt.livePhase ?? (ckpt.assistantText ? "text" : "thinking");
			if (phase === "thinking" && ckpt.thinkingText) {
				if (ckpt.assistantText) out.push({ line: "", checkpointId: ckpt.id });
				out.push({
					line: `  ${paint("◆ Thinking…", PALETTE.accent, PALETTE.bold)}`,
					checkpointId: ckpt.id,
				});
				const thoughtLines = wrapPlain(ckpt.thinkingText, Math.max(10, width - 6)).slice(-3);
				for (const tl of thoughtLines) {
					out.push({
						line: `  ${paint("│", PALETTE.border)} ${paint(tl, PALETTE.inkMuted, PALETTE.italic)}`,
						checkpointId: ckpt.id,
					});
				}
			} else if (phase === "waiting_user") {
				out.push({
					line: `  ${paint("◆ Waiting for your answer…", PALETTE.accent, PALETTE.bold)}`,
					checkpointId: ckpt.id,
				});
			} else if (phase === "tool") {
				out.push({
					line: `  ${paint("◆ Running tool…", PALETTE.info, PALETTE.bold)}`,
					checkpointId: ckpt.id,
				});
			} else if (ckpt.assistantText) {
				out.push({
					line: `  ${paint("◆ Streaming…", PALETTE.success)}`,
					checkpointId: ckpt.id,
				});
			} else {
				out.push({
					line: `  ${paint("◆ Generating response…", PALETTE.success, PALETTE.bold)}`,
					checkpointId: ckpt.id,
				});
			}
		}

		if (ckpt.tools.length > 0) {
			out.push({ line: "", checkpointId: ckpt.id });
			for (let idx = 0; idx < ckpt.tools.length; idx++) {
				const tool = ckpt.tools[idx]!;
				const caret = tool.expanded ? "▾" : "▸";
				const statusColor =
					tool.status === "error"
						? PALETTE.danger
						: tool.status === "cancelled"
							? PALETTE.inkMuted
							: tool.status === "running"
								? PALETTE.accent
								: PALETTE.success;
				const lowerName = tool.name.toLowerCase();
				const isAsk = isAskUserQuestionTool(lowerName);
				const displayName = isAsk ? "Ask" : tool.name;
				const toolNameColor =
					isAsk
						? PALETTE.accent
						: lowerName === "bash"
							? "\x1b[35m" // magenta for shell commands
							: lowerName.includes("edit") || lowerName.includes("write")
								? PALETTE.accent // yellow/amber for file edits
								: lowerName === "read"
									? PALETTE.info // cyan for reads
									: "\x1b[34m"; // blue for search/other tools
				out.push({
					line: fillRow(
						`  ${paint(caret, PALETTE.inkMuted)} ${paint(displayName, toolNameColor, PALETTE.bold)} ${paint(tool.target, PALETTE.ink)}`,
						`${paint(tool.summary, statusColor)}  `,
						width,
					),
					checkpointId: ckpt.id,
					toolIndex: idx,
				});
				if (tool.expanded && tool.output) {
					const lines = wrapPlain(tool.output, Math.max(10, width - 6)).slice(0, 14);
					for (const ol of lines) {
						out.push({ line: `    ${paint(ol, PALETTE.inkMuted)}`, checkpointId: ckpt.id });
					}
				}
			}
		}

		const firstDiff = ckpt.diffs[0];
		if (firstDiff) {
			out.push({ line: "", checkpointId: ckpt.id });
			out.push({
				line: fillRow(
					`  ${paint(firstDiff.path, PALETTE.ink, PALETTE.bold)}`,
					`${paint(`+${firstDiff.added}`, PALETTE.success)} ${paint(`-${firstDiff.removed}`, PALETTE.danger)}  `,
					width,
				),
				checkpointId: ckpt.id,
			});
			for (const dl of firstDiff.lines.slice(0, 8)) {
				out.push({ line: this.formatDiffLine(dl, width), checkpointId: ckpt.id });
			}
		}
	}

	private buildToolsLines(
		ckpt: Checkpoint,
		width: number,
		out: Array<{ line: string; toolIndex?: number }>,
	): void {
		if (ckpt.tools.length === 0) {
			out.push({ line: "" });
			out.push({
				line: paint(`  No tool calls in ${ckpt.id}.`, PALETTE.inkMuted),
			});
			return;
		}
		for (let idx = 0; idx < ckpt.tools.length; idx++) {
			const tool = ckpt.tools[idx]!;
			const statusColor =
				tool.status === "error"
					? PALETTE.danger
					: tool.status === "cancelled"
						? PALETTE.inkMuted
						: tool.status === "running"
							? PALETTE.accent
							: PALETTE.success;
			const isAsk = isAskUserQuestionTool(tool.name);
			const displayName = isAsk ? "Ask" : tool.name;
			const nameColor = isAsk ? PALETTE.accent : PALETTE.info;
			out.push({
				line: fillRow(
					`  ${paint(tool.expanded ? "▾" : "▸", PALETTE.inkMuted)} ${paint(displayName, nameColor, PALETTE.bold)} ${paint(tool.target, PALETTE.ink)}`,
					`${paint(tool.summary, statusColor)}  `,
					width,
				),
				toolIndex: idx,
			});
			const body = tool.output || "(no text output)";
			for (const l of wrapPlain(body, Math.max(10, width - 6)).slice(0, tool.expanded ? 40 : 4)) {
				out.push({ line: `    ${paint(l, PALETTE.inkMuted)}` });
			}
			out.push({ line: "" });
		}
	}

	private buildThinkingLines(
		ckpt: Checkpoint,
		width: number,
		out: Array<{ line: string }>,
	): void {
		if (!ckpt.thinkingText) {
			out.push({ line: "" });
			out.push({
				line: paint(`  No thinking trace in ${ckpt.id}.`, PALETTE.inkMuted),
			});
			return;
		}
		out.push({ line: "" });
		for (const l of wrapPlain(ckpt.thinkingText, Math.max(10, width - 4))) {
			out.push({ line: `  ${paint(l, PALETTE.inkMuted)}` });
		}
	}

	private formatDiffLine(dl: { kind: string; lineNo?: number; text: string }, width: number): string {
		const ln = dl.lineNo !== undefined ? String(dl.lineNo).padStart(4, " ") : "    ";
		if (dl.kind === "hunk") {
			return padRight(`  ${paint(dl.text, PALETTE.info)}`, width);
		}
		if (dl.kind === "add") {
			return padRight(`  ${paint(ln, PALETTE.inkMuted)} ${paint(dl.text, PALETTE.success)}`, width);
		}
		if (dl.kind === "del") {
			return padRight(`  ${paint(ln, PALETTE.inkMuted)} ${paint(dl.text, PALETTE.danger)}`, width);
		}
		return padRight(`  ${paint(ln, PALETTE.inkMuted)} ${paint(dl.text, PALETTE.inkMuted)}`, width);
	}

	private readSkillMarkdownBody(filePath: string): string | undefined {
		if (!filePath) return undefined;
		const cached = this.skillContentCache.get(filePath);
		if (cached !== undefined) return cached;
		if (!existsSync(filePath)) return undefined;
		try {
			const raw = readFileSync(filePath, "utf8").slice(0, 65536);
			// Strip leading YAML frontmatter (`--- ... ---`) so the reader jumps straight to the skill content
			const body = raw.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n?/, "").trim();
			const content = body || raw.trim();
			if (this.skillContentCache.size >= 64) {
				const firstKey = this.skillContentCache.keys().next().value;
				if (firstKey !== undefined) this.skillContentCache.delete(firstKey);
			}
			this.skillContentCache.set(filePath, content);
			return content;
		} catch {
			return undefined;
		}
	}

	private renderExtensionInspector(width: number, height: number): string[] {
		const innerW = width - 2;
		const viewportH = Math.max(1, height - 2);
		this.lastExtInspectorViewportHeight = viewportH;
		const lines: string[] = [];

		if (this.extensionsTab === "skills") {
			const skills = this.extensions.getSkills();
			const filtered = this.getFilteredExtensions();
			const cur = filtered[this.extCursor];
			const full = cur ? skills.find((s) => s.name === cur.id) : undefined;
			const activeScope = this.getSkillScope();
			const sortMode = this.getSkillSort();

			const skillKey = full ? `${full.name}:${full.filePath}` : "";
			if (skillKey !== this.lastExtInspectorSkillKey) {
				this.lastExtInspectorSkillKey = skillKey;
				this.extInspectorScroll = 0;
			}

			if (!full) {
				this.lastExtInspectorMaxScroll = 0;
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
				const groupTag = paint(`● ${full.group ?? "local"}`, full.groupColor ?? PALETTE.info, PALETTE.bold);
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

				// Render the skill's full SKILL.md markdown content right underneath!
				const bodyText = this.readSkillMarkdownBody(full.filePath);
				lines.push(
					"",
					`  ${paint("SKILL.md", PALETTE.info, PALETTE.bold)}`,
					`  ${paint("─".repeat(Math.max(4, innerW - 4)), PALETTE.border)}`,
				);
				if (bodyText) {
					const renderedMd = this.markdown.render(bodyText, innerW, 2);
					lines.push(...renderedMd);
				} else {
					lines.push(
						paint(
							full.filePath ? "  (Could not read skill file)" : "  (Runtime skill — no SKILL.md on disk)",
							PALETTE.inkMuted,
						),
					);
				}
			}

			const maxScroll = Math.max(0, lines.length - viewportH);
			this.lastExtInspectorMaxScroll = maxScroll;
			this.extInspectorScroll = Math.max(0, Math.min(maxScroll, this.extInspectorScroll));
			const visibleLines = lines.slice(
				this.extInspectorScroll,
				this.extInspectorScroll + viewportH,
			);
			const pct = maxScroll > 0 ? `${Math.round((this.extInspectorScroll / maxScroll) * 100)}%` : undefined;
			const scrollMeta = this.extInspectorFocused
				? pct
					? `Esc back to [3] · ${pct}`
					: "Esc back to [3]"
				: pct
					? `Enter read · ${pct}`
					: "Enter read";

			return renderBoxPane({
				title: `[4] Skill${full ? ` · ${full.name}` : ""}`,
				bottomRight: paint(scrollMeta, this.extInspectorFocused ? PALETTE.accent : PALETTE.inkMuted),
				width,
				height,
				focused: this.extInspectorFocused,
				lines: visibleLines,
			});
		}

		const plugins = this.extensions.getPlugins();
		const filtered = this.getFilteredExtensions();
		const cur = filtered[this.extCursor];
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
		return renderBoxPane({
			title: `[4] Plugin${full ? ` · ${full.name}` : ""}`,
			width,
			height,
			focused: false,
			lines,
		});
	}

	private buildNavInstructions(
		width: number,
		rowY: number,
		activeCheckpointId?: string,
	): { left: string; right: string } {
		const k = (cap: string, label: string, accent = false) =>
			`${paint(cap, accent ? PALETTE.accent : PALETTE.ink, PALETTE.bold)} ${paint(label, PALETTE.inkMuted)}`;
		const ckptRef = activeCheckpointId ? `@${activeCheckpointId}` : "@c01";

		let items: string[];
		if (this.activeFocus === "prompt") {
			items =
				width < 76
					? [k("Esc", "nav", true), k("Tab", "complete"), k("⏎", "send"), k("Ctrl+\\", "zen")]
					: [
							k("Esc", "nav", true),
							k("Tab", "complete"),
							k("Enter", "send"),
							k("Alt+Enter", "queue"),
							k("/", "fuzzy cmd"),
							k(ckptRef, "ref"),
							k("Ctrl+\\", "zen"),
						];
		} else if (this.activeFocus === "extensions") {
			items =
				this.extensionsTab === "skills"
					? this.extInspectorFocused
						? width < 76
							? [k("Esc", "skills", true), k("j/k", "scroll"), k("J/K", "page"), k("Tab", "cycle")]
							: [
									k("Esc", "back to [3]", true),
									k("j/k", "scroll"),
									k("Shift+J/K", "page"),
									k("g/G", "top/end"),
									k("Tab", "cycle state"),
									k("t", "scope"),
								]
						: width < 76
							? [k("Tab", "cycle", true), k("Enter", "read"), k("t", "scope"), k("s", "sort"), k("[/]", "tab")]
							: [
									k("Tab", "cycle state", true),
									k("Enter", "read skill"),
									k("t", "scope"),
									k("s", "sort"),
									k("u", "unset"),
									k("/", "filter"),
									k("[/]", "tab"),
								]
					: width < 76
						? [k("i", "prompt", true), k("Enter", "toggle"), k("[/]", "tab"), k("b", "hide")]
						: [
								k("i", "prompt", true),
								k("Enter", "toggle"),
								k("[/]", "tab"),
								k("/", "filter"),
								k("b", "collapse"),
								k("z", "zen"),
							];
		} else if (this.activeFocus === "output" && this.outputTab === "diff") {
			items =
				this.diffSubFocus === "diff"
					? width < 76
						? [k("Esc", "files", true), k("j/k", "scroll"), k("J/K", "page"), k("{/}", "width")]
						: [
								k("Esc", "files", true),
								k("j/k", "scroll"),
								k("Shift+J/K", "page"),
								k("s", "scope"),
								k("[/]", "tab"),
								k("{/}", "width"),
								k("z", this.zenMode ? "sidebar" : "zen"),
							]
					: width < 76
						? [k("j/k", "file"), k("Enter", "diff", true), k("[/]", "tab"), k("{/}", "width")]
						: [
								k("i", "prompt", true),
								k("j/k", "file"),
								k("Enter", "diff"),
								k("s", "scope"),
								k("[/]", "tab"),
								k("{/}", "width"),
								k("z", this.zenMode ? "sidebar" : "zen"),
							];
		} else if (this.zenMode) {
			items =
				width < 76
					? [k("i", "prompt", true), k("/", "cmd"), k("j/k", "scroll"), k("J/K", "page"), k("z", "sidebar")]
					: [
							k("i", "prompt", true),
							k("/", "cmd"),
							k("j/k", "scroll"),
							k("Shift+J/K", "page"),
							k("[/]", "tab"),
							k("z", "sidebar"),
						];
		} else {
			items =
				width < 76
					? [k("i", "prompt", true), k("/", "cmd"), k("1-4", "pane"), k("j/k", "move"), k("z", "zen")]
					: [
							k("i", "prompt", true),
							k("/", "cmd"),
							k("1-4", "pane"),
							k("j/k", "move"),
							k("Shift+J/K", "page"),
							k("[/]", "tab"),
							k("{/}", "width"),
							k("z", "zen"),
						];
		}

		const left = items.join(paint(" · ", PALETTE.border));
		const right = width < 64 ? k("?", "help") : `${k("Ctrl+P", "jump")}${paint(" · ", PALETTE.border)}${k("?", "help")}`;
		if (width >= 64) {
			this.hitRegions.push({
				x: Math.max(0, width - visibleWidth(right) - 2),
				y: rowY,
				width: 12,
				height: 1,
				action: { type: "open_quickjump" },
			});
		}
		this.hitRegions.push({
			x: Math.max(0, width - 9),
			y: rowY,
			width: 8,
			height: 1,
			action: { type: "open_help" },
		});

		return { left, right };
	}

	private highlightQueryChars(text: string, query: string, isSelected: boolean): string {
		const q = query.trim().replace(/^[/ @]+/, "").toLowerCase();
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

	private compositePiSubmenuModal(
		screen: string[],
		totalWidth: number,
		termHeight: number,
		submenu: { component: Component; title: string },
	): void {
		const modalW = Math.max(34, Math.min(totalWidth - 2, Math.max(88, Math.floor(totalWidth * 0.84))));
		const innerW = Math.max(20, modalW - 4);
		const maxInnerH = Math.max(5, termHeight - 4);

		let rawLines: string[];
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
					? Math.max(0, Math.min(trimmed.length - maxInnerH, focusIdx - Math.floor(maxInnerH / 2)))
					: 0;
			visibleLines = trimmed.slice(sliceStart, sliceStart + maxInnerH);
		}

		const bodyLines = visibleLines.map((l) => padRight(` ${l}`, modalW - 2));
		const modalH = Math.min(termHeight - 2, Math.max(5, bodyLines.length + 2));
		const startRow = Math.max(1, Math.floor((termHeight - modalH) / 2));
		const startCol = Math.max(1, Math.floor((totalWidth - modalW) / 2));

		this.activeSubmenuModal = {
			innerX: startCol + 2,
			innerY: startRow + 1,
			innerW,
			innerH: modalH - 2,
			component: submenu.component,
		};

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
	}

	private compositeAutocompletePopup(
		screen: string[],
		totalWidth: number,
		promptStartY: number,
	): void {
		const items = this.prompt.getSuggestions();
		const selIdx = this.prompt.getSelectedSuggestionIndex();
		if (items.length === 0) return;

		const popWidth = totalWidth;
		const popHeight = Math.min(items.length + 2, 10);
		const startRow = Math.max(1, promptStartY - popHeight);
		const startCol = 0;

		const innerW = popWidth - 2;
		const rawQuery = this.prompt.getText();
		const rows: string[] = [];
		const maxVisible = popHeight - 2;
		for (let i = 0; i < Math.min(maxVisible, items.length); i++) {
			const item = items[i]!;
			const isSel = i === selIdx;
			const kindText =
				item.kind === "model"
					? "[MODEL]"
					: item.kind === "skill"
						? "[SKILL]"
						: item.kind === "checkpoint"
							? "[CKPT] "
							: "[CMD]  ";

			if (isSel) {
				const labelHl = this.highlightQueryChars(item.label, rawQuery, true);
				const rightPlain = `${item.description} `;
				const leftPlain = ` ▶ ${kindText} ${labelHl}`;
				const rowText = fillRow(leftPlain, rightPlain, innerW);
				rows.push(`${PALETTE.inverse}${PALETTE.bold}${rowText}${PALETTE.reset}`);
			} else {
				const kindTag =
					item.kind === "model"
						? paint(kindText, PALETTE.accent, PALETTE.bold)
						: item.kind === "skill"
							? paint(kindText, PALETTE.success)
							: item.kind === "checkpoint"
								? paint(kindText, PALETTE.info)
								: paint(kindText, PALETTE.inkMuted);
				const labelHl = this.highlightQueryChars(item.label, rawQuery, false);
				const left = `   ${kindTag} ${labelHl}`;
				const right = paint(`${item.description} `, PALETTE.inkMuted);
				rows.push(fillRow(left, right, innerW));
			}

			this.hitRegions.push({
				x: startCol + 1,
				y: startRow + 1 + i,
				width: innerW,
				height: 1,
				action: { type: "accept_autocomplete", index: i },
			});
		}

		const box = renderBoxPane({
			title: "Fuzzy Match (Tab complete · Enter run)",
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

	private compositeQuickJumpModal(
		screen: string[],
		totalWidth: number,
		termHeight: number,
	): void {
		const modalW = Math.min(totalWidth - 4, 76);
		const matches = this.getQuickJumpMatches();
		const modalH = Math.min(termHeight - 4, Math.max(8, matches.length + 4));
		const startRow = Math.max(1, Math.floor((termHeight - modalH) / 2));
		const startCol = Math.max(2, Math.floor((totalWidth - modalW) / 2));
		const innerW = modalW - 2;

		const rows: string[] = [];
		rows.push(
			fillRow(
				` ${paint("JUMP", PALETTE.accent, PALETTE.bold)} ${paint("❯", PALETTE.accent)} ${paint(this.quickJumpQuery || "type checkpoint id or keyword…", this.quickJumpQuery ? PALETTE.ink : PALETTE.inkMuted)}`,
				paint(`${matches.length} matches `, PALETTE.inkMuted),
				innerW,
			),
		);

		const maxRows = modalH - 3;
		for (let i = 0; i < Math.min(maxRows, matches.length); i++) {
			const c = matches[i]!;
			const isSel = i === this.quickJumpIdx;
			if (isSel) {
				const rowText = fillRow(` ▶ ${c.pinned ? "★" : " "} ${c.id}  ${c.title}`, "", innerW);
				rows.push(`${PALETTE.inverse}${PALETTE.bold}${rowText}${PALETTE.reset}`);
			} else {
				rows.push(
					fillRow(
						`   ${paint(c.pinned ? "★" : " ", PALETTE.accent)} ${paint(c.id, PALETTE.info)}  ${paint(c.title, PALETTE.ink)}`,
						"",
						innerW,
					),
				);
			}
			this.hitRegions.push({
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

	private compositeHelpModal(
		screen: string[],
		totalWidth: number,
		termHeight: number,
	): void {
		const modalW = Math.min(totalWidth - 4, 74);
		const lines = [
			`  ${paint("PANES & VIM NAVIGATION", PALETTE.accent, PALETTE.bold)}`,
			`  ${paint("1 · 2 · 3 · 4   ", PALETTE.ink, PALETTE.bold)}${paint("Focus Status / Checkpoints / Extensions / Output", PALETTE.inkMuted)}`,
			`  ${paint("j / k · g / G   ", PALETTE.ink, PALETTE.bold)}${paint("Move cursor / browse checkpoints in [2] / scroll", PALETTE.inkMuted)}`,
			`  ${paint("Shift+J / K     ", PALETTE.ink, PALETTE.bold)}${paint("Scroll full page down / up (hold to keep scrolling)", PALETTE.inkMuted)}`,
			`  ${paint("[ / ] · h / l   ", PALETTE.ink, PALETTE.bold)}${paint("Switch sub-tabs in the active panel", PALETTE.inkMuted)}`,
			`  ${paint("Shift+[ / ]     ", PALETTE.ink, PALETTE.bold)}${paint("Resize panel width (outer sidebar or Diff file list)", PALETTE.inkMuted)}`,
			`  ${paint("Diff: Enter/Esc ", PALETTE.ink, PALETTE.bold)}${paint("j/k choose file · Enter focus diff · Esc back to files · s scope", PALETTE.inkMuted)}`,
			`  ${paint("m · Ctrl+P      ", PALETTE.ink, PALETTE.bold)}${paint("Pin checkpoint ★ · Fuzzy quick-jump across checkpoints", PALETTE.inkMuted)}`,
			"",
			`  ${paint("COLLAPSIBLE PANELS & ZEN MODE", PALETTE.accent, PALETTE.bold)}`,
			`  ${paint("b / Ctrl+B      ", PALETTE.ink, PALETTE.bold)}${paint("Collapse / expand [3] Skills & Plugins (auto-refreshes)", PALETTE.inkMuted)}`,
			`  ${paint("z / Ctrl+\\      ", PALETTE.ink, PALETTE.bold)}${paint("Zen mode: hide entire sidebar (looks like open-tui)", PALETTE.inkMuted)}`,
			`  ${paint("Tab · Enter/Esc ", PALETTE.ink, PALETTE.bold)}${paint("Skills: Tab cycle state · Enter read (j/k scroll) · Esc back · t/s/u", PALETTE.inkMuted)}`,
			"",
			`  ${paint("PROMPT & FUZZY COMMANDS", PALETTE.accent, PALETTE.bold)}`,
			`  ${paint("i / Esc         ", PALETTE.ink, PALETTE.bold)}${paint("Focus bottom prompt / return to NAV mode", PALETTE.inkMuted)}`,
			`  ${paint("/neo            ", PALETTE.ink, PALETTE.bold)}${paint("Fuzzy match commands & models (/model gemini-4-neon)", PALETTE.inkMuted)}`,
			`  ${paint("@c05 · Mouse    ", PALETTE.ink, PALETTE.bold)}${paint("Reference checkpoint · Click panes/tabs/rows & wheel", PALETTE.inkMuted)}`,
		];
		const modalH = Math.min(termHeight - 4, lines.length + 2);
		const startRow = Math.max(1, Math.floor((termHeight - modalH) / 2));
		const startCol = Math.max(2, Math.floor((totalWidth - modalW) / 2));

		const box = renderBoxPane({
			title: "LazyPi Keybindings & Mouse Controls",
			rightLabel: "Esc / ? close",
			width: modalW,
			height: modalH,
			focused: true,
			lines,
		});

		this.hitRegions.push({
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
}
