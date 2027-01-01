import type { Theme } from "@earendil-works/pi-coding-agent";
import { type Component, type Focusable, fuzzyMatch, type TUI, type TuiMouseEvent, type TuiMouseEventResult } from "@earendil-works/pi-tui";
import { PALETTE, paint } from "./ansi.ts";
import type { BtwAskFn, BtwContextSnapshotInput, BtwCopyFn, BtwPromoteFn } from "./btw-overlay.ts";
import type { CheckpointStore } from "./checkpoints.ts";
import { CONTEXT_FILE_ITEM_PREFIX, type ContextTreemapItem, type ContextTreemapSnapshot, PARENT_DIR_ITEM_ID, buildContextActiveItems, buildContextTreemapSnapshot, formatPercent, formatTokenCount } from "./context-treemap.ts";
import { getAllChangedFiles, getCheckpointDiffFiles } from "./diff-view.ts";
import type { ExtensionsManager } from "./extensions-manager.ts";
import { buildSkillDisplayRows, type FilteredExtensionItem, getFilteredExtensions } from "./extensions-pane.ts";
import { LruCache } from "./fs-utils.ts";
import type { FuzzyCommandEngine } from "./fuzzy-commands.ts";
import { TranscriptMarkdownRenderer } from "./markdown.ts";
import type { ActiveSubmenuBounds } from "./modals.ts";
import { type PanelContentRect, type PanelSelectionState, extractPanelSelectionText } from "./mouse.ts";
import type { InPlacePresetManager, PresetSessionAdapter } from "./preset-apply.ts";
import { PresetsModalController, type PresetsModalDeps } from "./presets-modal.ts";
import type { SkillsCliClient } from "./skills-cli.ts";
import { SkillsModalController, type SkillsModalOpenOptions } from "./skills-modal.ts";
import { SubagentPresetStore } from "./presets-store.ts";
import { PromptInput, type PromptSubmitEvent, STREAM_WAVE_POSITIONS } from "./prompt-input.ts";
import type { ProviderQuotaSnapshot } from "./quota-tracker.ts";
import { TaskboardHub } from "./taskboard-hub.ts";
import { getGlyphs } from "./terminal.ts";
import { formatDisplayDir, fuzzyFindDirectories, getVisibleThreadNodes, normalizeCollapseKey, normalizeThreadFilter, normalizeThreadPath, type ThreadUiSyncState } from "./threads.ts";
import { type TranscriptAnchor, type TranscriptLine, TranscriptSectionCache, formatRawCheckpointText } from "./transcript-renderer.ts";
import type { Checkpoint, CheckpointFilter, DiffScope, ExtensionsTab, FileDiffRecord, ForkTreeNode, GitSummary, HitRegion, InputFocus, OutputTab, PaneId, PresetModelOption, PromptCacheSummary, SkillConfigScope, SkillSortMode, ThreadFilter, ThreadNode } from "./types.ts";
import { clampIndex, createTextFieldState, HitRegistry } from "./ui-kit.ts";
import { handleWorkspaceInput } from "./workspace-keys.ts";
import { handleWorkspaceMouse } from "./workspace-mouse.ts";
import { renderWorkspace } from "./workspace-render.ts";

export interface WorkspaceCallbacks {
	onSubmitPrompt(event: PromptSubmitEvent): void;
	onSubmitPromptToThread?(node: ThreadNode, event: PromptSubmitEvent): void;
	onToggleZen(): void;
	onToggleAutoRecallThread?(enabled: boolean): void;
	onDisableLazyPi?(): void;
	onToggleExtCollapse(collapsed: boolean): void;
	onExtensionsTabChange(tab: ExtensionsTab): void;
	onCollapsedSkillGroupsChange?(groups: string[]): void;
	onOutputTabChange?(tab: OutputTab): void;
	onLayoutResize?(ratios: { sidebarWidthRatio: number; threadsWidthRatio?: number; diffFilesWidthRatio: number }): void;
	onPinCheckpoint(id: string, pinned: boolean): void;
	onForkCheckpoint?(checkpointId: string, name: string, options?: { worktree?: boolean }): void;
	onCreateThread?(name: string, options?: { worktree?: boolean; cwd?: string }): void;
	getForkTree?(): readonly ForkTreeNode[];
	getForkPreviewCheckpoints?(sessionPath: string, modifiedMs: number): readonly Checkpoint[];
	getCachedForkPreviewCheckpoints?(sessionPath: string, modifiedMs: number): readonly Checkpoint[] | undefined;
	getStaleCachedForkPreviewCheckpoints?(sessionPath: string): readonly Checkpoint[] | undefined;
	loadForkPreviewCheckpointsAsync?(sessionPath: string, modifiedMs: number): Promise<readonly Checkpoint[]>;
	onPreviewThreadTargetChanged?(sessionPath: string | undefined, isWorking: boolean): void;
	onSwitchFork?(sessionPath: string): void;
	onRenameFork?(sessionPath: string, newName: string, isCurrent: boolean): void;
	onRefreshForks?(): void;
	getThreadTree?(): readonly ThreadNode[];
	isThreadsDelegated?(): boolean;
	onFocusSharedThreads?(opts?: { filter?: ThreadFilter }): void;
	onThreadUiStateChange?(): void;
	onActivateThread?(node: ThreadNode): void;
	onResolveThread?(node: ThreadNode): void;
	onUnresolveThread?(node: ThreadNode): void;
	onBulkResolveThreads?(parentSessionPath: string): void;
	onRefreshAll(): Promise<void> | void;
	onReloadSession(): void;
	onAbortStreaming(): void;
	onRequestExit?(): void;
	onCopyText?(text: string): Promise<boolean | void> | boolean | void;
	getActiveSubmenu?(): { component: Component; title: string } | undefined;
	getAvailableModels?(): PresetModelOption[];
	getAvailableTools?(): Array<{ name: string; description: string }>;
	getContextSnapshot?(targetCheckpoint?: Checkpoint, forkCheckpoints?: readonly Checkpoint[]): ContextTreemapSnapshot;
	onSubmenuClosed?(): void;
	onPrefixMutated?(reason: string): void;
	getBottomOverlayHeight?(): number;
	onApplyPresetInPlace?: PresetsModalDeps["onApplyPresetInPlace"];
	onRevertAppliedPreset?: PresetsModalDeps["onRevertAppliedPreset"];
	getCurrentSessionState?: PresetsModalDeps["getCurrentSessionState"];
	getAppliedPresetName?: PresetsModalDeps["getAppliedPresetName"];
	presetApplyManager?: InPlacePresetManager;
	getPresetSessionAdapter?: () => PresetSessionAdapter | undefined;
	onHandoffTrigger?: (args?: string) => void | Promise<void>;
	onBtwAsk?: BtwAskFn;
	onBtwCopy?: BtwCopyFn;
	onBtwPromote?: BtwPromoteFn;
	onBtwClear?: () => void;
	getBtwContext?: () => BtwContextSnapshotInput;
	getQuotaSnapshots?: () => readonly ProviderQuotaSnapshot[];
	onRefreshQuota?: () => void | Promise<void>;
	orgAgendaFiles?: string[];
	getSessionMeta(): {
		cwd?: string; cwdLabel: string; modelProvider?: string; modelLabel: string; thinkingLevel: string;
		contextLabel: string; contextPercent?: number; contextTokens?: number; contextWindow?: number;
		costLabel: string; streaming: boolean; agentStreaming?: boolean; bashRunning?: boolean;
		awaitingUserAnswer?: boolean; askUserHeaders?: string[]; askUserCount?: number;
		cacheSummary?: PromptCacheSummary; git: GitSummary;
	};
}

export type SessionMeta = ReturnType<WorkspaceCallbacks["getSessionMeta"]>;

const parseCompactUnitNumber = (rawNum: string, unit: string): number => {
	const base = Number.parseFloat(rawNum);
	if (!Number.isFinite(base)) return NaN;
	const u = unit.toLowerCase();
	return u === "m" ? base * 1_000_000 : u === "k" ? base * 1_000 : base;
};

export function parseContextPercentFromMeta(meta: { contextPercent?: number; contextTokens?: number; contextWindow?: number; contextLabel?: string }): number | undefined {
	const clampPct = (n: number) => Math.max(0, Math.min(100, n));
	if (typeof meta.contextPercent === "number" && Number.isFinite(meta.contextPercent)) return clampPct(meta.contextPercent);
	if (typeof meta.contextTokens === "number" && typeof meta.contextWindow === "number" && Number.isFinite(meta.contextTokens) && Number.isFinite(meta.contextWindow) && meta.contextWindow > 0) {
		return clampPct((meta.contextTokens / meta.contextWindow) * 100);
	}
	const label = meta.contextLabel?.trim() ?? "";
	if (!label) return undefined;
	const pctMatch = /(\d+(?:\.\d+)?)\s*%/.exec(label);
	if (pctMatch?.[1]) { const v = Number.parseFloat(pctMatch[1]); if (Number.isFinite(v)) return clampPct(v); }
	const ratioMatch = /(\d+(?:\.\d+)?)\s*([km]?)\s*\/\s*(\d+(?:\.\d+)?)\s*([km]?)/i.exec(label);
	if (ratioMatch?.[1] && ratioMatch[3]) {
		const used = parseCompactUnitNumber(ratioMatch[1], ratioMatch[2] ?? "");
		const total = parseCompactUnitNumber(ratioMatch[3], ratioMatch[4] ?? "");
		if (Number.isFinite(used) && Number.isFinite(total) && total > 0) return clampPct((used / total) * 100);
	}
	return undefined;
}

export function renderContextFillBar(percent: number | undefined, barWidth = 8, padPercent = false): string {
	const g = getGlyphs();
	const isAscii = g.waveOn === "#";
	const fillChar = isAscii ? "#" : "█";
	const emptyChar = isAscii ? "-" : "░";
	const w = Math.max(4, barWidth);
	if (percent === undefined || !Number.isFinite(percent)) {
		return `${paint(emptyChar.repeat(w), PALETTE.border)} ${paint(padPercent ? "—   " : "—", PALETTE.inkMuted)}`;
	}
	const clamped = Math.max(0, Math.min(100, percent));
	const color = clamped >= 85 ? PALETTE.danger : PALETTE.accent;
	const filledCells = Math.round((clamped / 100) * w);
	const bar = filledCells > 0
		? `${paint(fillChar.repeat(Math.min(w, filledCells)), color)}${filledCells < w ? paint(emptyChar.repeat(w - filledCells), PALETTE.border) : ""}`
		: clamped > 0 && w >= 2
			? `${paint(g.barTiny, color)}${paint(emptyChar.repeat(w - 1), PALETTE.border)}`
			: paint(emptyChar.repeat(w), PALETTE.border);
	const pctStr = padPercent ? `${Math.round(clamped)}%`.padEnd(4, " ") : `${Math.round(clamped)}%`;
	return `${bar} ${paint(pctStr, color)}`;
}

const clampRatio = (v: number | undefined, lo: number, hi: number, def: number): number =>
	typeof v === "number" && Number.isFinite(v) ? Math.max(lo, Math.min(hi, v)) : def;

interface WorkspaceInitOptions {
	tui: TUI;
	theme?: Theme;
	checkpoints: CheckpointStore;
	extensions: ExtensionsManager;
	fuzzy: FuzzyCommandEngine;
	presets?: SubagentPresetStore;
	skillsCliClient?: SkillsCliClient;
	callbacks: WorkspaceCallbacks;
	zenMode?: boolean;
	autoRecallThread?: boolean;
	subagentMode?: boolean;
	subagentLabel?: string;
	extensionsCollapsed?: boolean;
	extensionsTab?: ExtensionsTab;
	collapsedSkillGroups?: readonly string[];
	selectedCheckpointId?: string;
	outputTab?: OutputTab;
	sidebarWidthRatio?: number;
	threadsWidthRatio?: number;
	diffFilesWidthRatio?: number;
}

function createInitialState(options: WorkspaceInitOptions) {
	const subagentMode = options.subagentMode ?? false;
	const zenMode = options.zenMode ?? subagentMode;
	return {
		activeFocus: (zenMode ? "output" : "checkpoints") as InputFocus,
		lastWorkspacePane: (zenMode ? "output" : "checkpoints") as PaneId,
		zenMode,
		autoRecallThread: options.autoRecallThread ?? options.fuzzy?.isAutoRecallEnabled?.() ?? false,
		subagentMode,
		subagentLabel: options.subagentLabel?.trim() || undefined,
		ckptFilter: "all" as CheckpointFilter,
		selectedCheckpointId: options.selectedCheckpointId as string | undefined,
		followLive: true,
		extensionsCollapsed: options.extensionsCollapsed ?? false,
		extensionsTab: (options.extensionsTab ?? "skills") as ExtensionsTab,
		extCursor: 0,
		extScroll: 0,
		collapsedSkillGroups: new Set<string>(options.collapsedSkillGroups ?? []),
		selectedSkillGroup: undefined as string | undefined,
		extFilterMode: false,
		extFilter: createTextFieldState(""),
		extInspectorFocused: false,
		extInspectorScroll: 0,
		mcpToolCursor: 0,
		lastExtInspectorMaxScroll: 0,
		lastExtInspectorViewportHeight: 20,
		lastExtInspectorSkillKey: "",
		skillContentCache: new Map<string, string>(),
		outputTab: (options.outputTab ?? "transcript") as OutputTab,
		outputScroll: 0,
		transcriptCursor: 0,
		lastOutputMaxScroll: 0,
		lastOutputTotalLines: 0,
		lastOutputViewportHeight: 20,
		transcriptAnchors: [] as readonly TranscriptAnchor[],
		lastTranscriptLines: [] as readonly TranscriptLine[],
		lastPreviewCheckpoints: undefined as readonly Checkpoint[] | undefined,
		pendingJumpToCheckpointId: options.selectedCheckpointId as string | undefined,
		diffScope: "checkpoint" as DiffScope,
		diffSubFocus: "files" as "files" | "diff",
		diffFileIdx: 0,
		diffListScroll: 0,
		diffListBounds: undefined as { startX: number; endX: number; startY: number; endY: number } | undefined,
		sidebarWidthRatio: clampRatio(options.sidebarWidthRatio, 0.18, 0.62, 0.3),
		threadsWidthRatio: clampRatio(options.threadsWidthRatio, 0.14, 0.38, 0.23),
		diffFilesWidthRatio: clampRatio(options.diffFilesWidthRatio, 0.18, 0.65, 0.34),
		ckptScroll: 0,
		forkCursor: 0,
		forkScroll: 0,
		quickJumpOpen: false,
		quickJump: createTextFieldState(""),
		quickJumpIdx: 0,
		forkModalOpen: false,
		forkModalMode: "create" as "create" | "rename" | "new-thread",
		forkModalCheckpointId: undefined as string | undefined,
		forkRenameTargetPath: undefined as string | undefined,
		forkRenameLabel: undefined as string | undefined,
		forkRenameIsCurrent: false,
		forkRenameIsThread: false,
		forkModalWorktree: false,
		forkName: createTextFieldState(""),
		forkDir: createTextFieldState(""),
		forkModalField: "name" as "name" | "dir" | "mode",
		forkDirMatches: [] as string[],
		forkDirMatchIdx: 0,
		threadFilter: "global" as ThreadFilter,
		lastActiveThreadFilter: "global" as "global" | "project",
		threadCursor: 0,
		threadScroll: 0,
		lastThreadsViewportHeight: 10,
		selectedThreadPath: undefined as string | undefined,
		collapsedThreadPaths: new Set<string>(),
		lastVisitedThreadPath: undefined as string | undefined,
		threadPickerOpen: false,
		threadPicker: createTextFieldState(""),
		threadPickerIdx: 0,
		preGState: undefined as ({
			at: number; focus: InputFocus; outputScroll: number; transcriptCursor: number; followLive: boolean;
			selectedCheckpointId: string | undefined; pendingJumpToCheckpointId: string | undefined;
			ckptScroll: number; forkCursor: number; forkScroll: number; threadCursor: number; threadScroll: number;
			selectedThreadPath: string | undefined; extCursor: number; extScroll: number; extInspectorScroll: number;
			mcpToolCursor: number; contextSelectedIdx: number; diffFileIdx: number; diffListScroll: number;
		} | undefined),
		helpOpen: false,
		helpScroll: 0,
		lastHelpMaxScroll: 0,
		wasSubmenuOpen: false,
		dockedOverlayHeight: 0,
		activeSubmenuModal: undefined as ActiveSubmenuBounds | undefined,
		contextDrillPath: [] as string[],
		contextSelectedIdx: 0,
		contextShowWindowFree: true,
		lastContextItems: [] as ContextTreemapItem[],
		cachedContextSnapshot: undefined as ContextTreemapSnapshot | undefined,
		cachedContextSnapshotKey: "",
		contextSnapshotDirty: true,
		lastContextSnapshotAt: 0,
		toastMessage: "",
		toastLevel: "info" as "info" | "warning" | "error",
		toastUntil: 0,
		toastTimer: undefined as ReturnType<typeof setTimeout> | undefined,
		streamSpinnerFrame: 0,
		streamAnimTimer: undefined as ReturnType<typeof setInterval> | undefined,
		cursorBlinkVisible: true,
		cursorBlinkTimer: undefined as ReturnType<typeof setInterval> | undefined,
		lastCtrlCAt: 0,
		lastForkPreviewKey: "",
		forkPreviewRev: 0,
		previewDebounceTimer: undefined as ReturnType<typeof setTimeout> | undefined,
		pendingPreviewKey: "",
		revalidatingPreviewKey: "",
		lastHoveredWatchSig: "",
		isDisposed: false,
		panelRects: [] as PanelContentRect[],
		lastRenderedScreen: [] as string[],
		panelSelection: undefined as PanelSelectionState | undefined,
		layoutMeta: { width: 120, height: 36, narrow: false, leftWidth: 38, threadsWidth: 0, midStartX: 0, midWidth: 38, mainStartY: 0, mainHeight: 31, ckptStartY: 3, ckptEndY: 18, extStartY: 18, extEndY: 31, rightStartX: 39 },
		bodyCache: undefined as ({
			key: string;
			lines: string[];
			hitRegions: HitRegion[];
			panelRects: PanelContentRect[];
			layoutMeta: {
				width: number; height: number; narrow: boolean; leftWidth: number; threadsWidth: number;
				midStartX: number; midWidth: number; mainStartY: number; mainHeight: number;
				ckptStartY: number; ckptEndY: number; extStartY: number; extEndY: number; rightStartX: number;
			};
			lastOutputTotalLines: number;
			lastOutputMaxScroll: number;
			lastOutputViewportHeight: number;
			transcriptAnchors: readonly TranscriptAnchor[];
			lastTranscriptLines: readonly TranscriptLine[];
			diffListBounds: { startX: number; endX: number; startY: number; endY: number } | undefined;
			lastContextItems: ContextTreemapItem[];
			lastPreviewCheckpoints: readonly Checkpoint[] | undefined;
			lastThreadsViewportHeight: number;
			extCursor: number;
			extScroll: number;
			selectedSkillGroup: string | undefined;
			extInspectorScroll: number;
			lastExtInspectorMaxScroll: number;
			lastExtInspectorViewportHeight: number;
			lastExtInspectorSkillKey: string;
			mcpToolCursor: number;
			diffFileIdx: number;
			diffListScroll: number;
			outputScroll: number;
			transcriptCursor: number;
			contextSelectedIdx: number;
			ckptScroll: number;
			forkCursor: number;
			forkScroll: number;
			threadCursor: number;
			threadScroll: number;
			selectedAssistantText: string | undefined;
			selectedThinkingText: string | undefined;
			latestAssistantText: string | undefined;
			latestThinkingText: string | undefined;
		} | undefined),
	};
}

export type WorkspaceState = ReturnType<typeof createInitialState>;
export type WorkspaceHost = LazyPiWorkspaceView;

export class LazyPiWorkspaceView implements Component, Focusable {
	focused = true;
	readonly tui: TUI;
	readonly theme?: Theme;
	readonly checkpoints: CheckpointStore;
	readonly extensions: ExtensionsManager;
	readonly fuzzy: FuzzyCommandEngine;
	readonly callbacks: WorkspaceCallbacks;
	readonly markdown: TranscriptMarkdownRenderer;
	readonly transcriptCache = new TranscriptSectionCache();
	readonly forkPreviewCache = new TranscriptSectionCache();
	private readonly forkPreviewCaches = new LruCache<string, TranscriptSectionCache>(32);
	private visibleThreadsCache: {
		all: readonly ThreadNode[];
		filter: ThreadFilter;
		cwd: string | undefined;
		collapsedKeys: string[];
		result: ThreadNode[];
	} | undefined;
	readonly prompt: PromptInput;
	readonly taskboardHub: TaskboardHub;
	readonly hitRegistry = new HitRegistry<HitRegion["action"]>();
	readonly s: WorkspaceState;

	private readonly presetStore: SubagentPresetStore;
	private readonly skillsCliClient?: SkillsCliClient;
	private _presetsModal?: PresetsModalController;
	private _skillsModal?: SkillsModalController;

	constructor(options: WorkspaceInitOptions) {
		this.tui = options.tui;
		this.theme = options.theme;
		this.checkpoints = options.checkpoints;
		this.extensions = options.extensions;
		this.fuzzy = options.fuzzy;
		this.callbacks = options.callbacks;
		this.markdown = new TranscriptMarkdownRenderer(options.theme);
		this.prompt = new PromptInput(options.fuzzy);
		const initialCwd = options.callbacks.getSessionMeta().cwd ?? "";
		this.presetStore = options.presets ?? new SubagentPresetStore({ cwd: initialCwd });
		this.skillsCliClient = options.skillsCliClient;
		this.s = createInitialState(options);
		const cb = this.callbacks;
		this.taskboardHub = new TaskboardHub({
			onRequestRender: () => this.tui.requestRender(),
			onSubmitPrompt: (raw) => cb.onSubmitPrompt({ text: raw, mode: "send" }),
			onStatusMessage: (msg) => this.showToast(msg),
			onHandoff: cb.onHandoffTrigger ? (args) => cb.onHandoffTrigger?.(args) : undefined,
			onPresets: (args) => this.openPresetsModal(args),
			isNavMode: () => this.s.activeFocus !== "prompt" && !this.isPresetsModalOpen() && !this.isSkillsModalOpen() && !this.s.forkModalOpen && !this.s.threadPickerOpen && !this.s.quickJumpOpen && !this.s.helpOpen,
			getTheme: () => this.theme,
			isDiffFocused: () => this.s.outputTab === "diff" && (this.s.activeFocus === "output" || this.s.zenMode),
			getDiffFiles: () => this.getActiveDiffFilesForReview(),
			getSelectedDiffFile: () => this.getActiveDiffFilesForReview()[this.s.diffFileIdx]?.path ?? this.s.diffFileIdx,
			getDiffScopeInfo: () => {
				const meta = cb.getSessionMeta();
				const selectedCkpt = this.checkpoints.getById(this.s.selectedCheckpointId);
				return {
					scope: this.s.diffScope === "checkpoint" && selectedCkpt ? "checkpoint" : "all",
					checkpointLabel: selectedCkpt?.id,
					checkpointCount: getCheckpointDiffFiles(selectedCkpt, meta.cwd, meta.git).length,
					allCount: getAllChangedFiles(this.checkpoints, meta.git, meta.cwd).length,
				};
			},
			onToggleDiffScope: (targetScope) => {
				const selectedCkpt = this.checkpoints.getById(this.s.selectedCheckpointId);
				this.s.diffScope = targetScope
					? (targetScope === "checkpoint" && !selectedCkpt ? "all" : targetScope)
					: (selectedCkpt && this.s.diffScope === "all" ? "checkpoint" : "all");
				this.s.diffFileIdx = 0; this.s.diffListScroll = 0; this.s.outputScroll = 0;
				return this.getActiveDiffFilesForReview();
			},
			getBtwContext: () => cb.getBtwContext?.() ?? { cwd: cb.getSessionMeta().cwd },
			btwAskFn: cb.onBtwAsk,
			btwCopyFn: cb.onBtwCopy ?? (cb.onCopyText ? async (txt) => { await cb.onCopyText?.(txt); } : undefined),
			btwPromoteToForkFn: cb.onBtwPromote,
			btwOnClear: cb.onBtwClear,
			orgKanbanOptions: { cwd: initialCwd, files: cb.orgAgendaFiles },
			quotaOptions: { onRefresh: cb.onRefreshQuota ? () => { void cb.onRefreshQuota?.(); } : undefined },
			getQuotaSnapshots: cb.getQuotaSnapshots,
			presetApplyManager: cb.presetApplyManager,
			onPresetPrefixMutated: (reason) => cb.onPrefixMutated?.(reason),
			getPresetAdapter: cb.getPresetSessionAdapter,
			getPresets: () => this.presetStore.getAll(),
			getAvailableModels: () => cb.getAvailableModels?.() ?? [],
		});
	}

	get presetsModal(): PresetsModalController {
		return (this._presetsModal ??= new PresetsModalController({
			store: this.presetStore,
			markdown: this.markdown,
			skillContentCache: this.s.skillContentCache,
			getAvailableModels: () => this.callbacks.getAvailableModels?.() ?? [],
			getAvailableSkills: () => this.extensions.getSkills().map(({ name, description, filePath, group, groupColor, enabled, state }) => ({ name, description, filePath, group, groupColor, enabled, state })),
			getAvailableTools: () => this.callbacks.getAvailableTools?.() ?? [],
			getAvailableMcpServers: () => this.extensions.getMcpServers().map(({ name, description, enabled, connected, tools }) => ({ name, description, enabled, connected, tools: tools.map(({ name: n, fullName }) => ({ name: n, fullName })) })),
			getCollapsedSkillGroups: () => this.s.collapsedSkillGroups,
			onCollapsedSkillGroupsChange: (groups) => { this.s.collapsedSkillGroups = new Set(groups); this.persistCollapsedSkillGroups(); },
			onPresetsChanged: () => this.prompt.refreshSuggestions(),
			showToast: (msg) => this.showToast(msg, 3500),
			getCurrentSessionState: this.callbacks.getCurrentSessionState,
			getAppliedPresetName: this.callbacks.getAppliedPresetName,
			onApplyPresetInPlace: this.callbacks.onApplyPresetInPlace,
			onRevertAppliedPreset: this.callbacks.onRevertAppliedPreset,
		}));
	}

	get skillsModal(): SkillsModalController {
		return (this._skillsModal ??= new SkillsModalController({
			client: this.skillsCliClient,
			getProjectCwd: () => this.callbacks.getSessionMeta().cwd || process.cwd(),
			getInstalledSkillNames: () => new Set(this.extensions.getSkills().map((sk) => sk.name)),
			onRequestRender: () => this.tui.requestRender(),
			onSkillsChanged: async () => {
				await this.callbacks.onRefreshAll();
				this.prompt.refreshSuggestions();
				this.invalidate();
				this.tui.requestRender();
			},
			onReloadSession: () => this.callbacks.onReloadSession(),
			showToast: (msg) => this.showToast(msg, 3500),
		}));
	}

	invalidate(): void {
		this.transcriptCache.clear();
		this.forkPreviewCache.clear();
		this.forkPreviewCaches.clear();
		this.visibleThreadsCache = undefined;
		this.s.contextSnapshotDirty = true;
		this.s.bodyCache = undefined;
	}
	dispose(): void {
		this.s.isDisposed = true;
		if (this.s.toastTimer) { clearTimeout(this.s.toastTimer); this.s.toastTimer = undefined; }
		if (this.s.streamAnimTimer) { clearInterval(this.s.streamAnimTimer); this.s.streamAnimTimer = undefined; }
		if (this.s.cursorBlinkTimer) { clearInterval(this.s.cursorBlinkTimer); this.s.cursorBlinkTimer = undefined; }
		if (this.s.previewDebounceTimer) { clearTimeout(this.s.previewDebounceTimer); this.s.previewDebounceTimer = undefined; }
		this.callbacks.onPreviewThreadTargetChanged?.(undefined, false);
		this._skillsModal?.close();
		this.taskboardHub.dispose();
		this.transcriptCache.clear();
		this.forkPreviewCache.clear();
		this.forkPreviewCaches.clear();
		this.visibleThreadsCache = undefined;
		this.s.skillContentCache.clear();
		this.s.bodyCache = undefined;
	}

	syncStreamAnimation(active: boolean): void {
		if (active && !this.s.streamAnimTimer) {
			this.s.streamAnimTimer = setInterval(() => { this.s.streamSpinnerFrame = (this.s.streamSpinnerFrame + 1) % STREAM_WAVE_POSITIONS.length; this.tui.requestRender(); }, 150);
			this.s.streamAnimTimer.unref?.();
		} else if (!active && this.s.streamAnimTimer) { clearInterval(this.s.streamAnimTimer); this.s.streamAnimTimer = undefined; this.s.streamSpinnerFrame = 0; }
	}

	syncCursorBlink(active: boolean): void {
		if (active && !this.s.cursorBlinkTimer) {
			this.s.cursorBlinkVisible = true;
			this.s.cursorBlinkTimer = setInterval(() => { this.s.cursorBlinkVisible = !this.s.cursorBlinkVisible; this.tui.requestRender(); }, 530);
			this.s.cursorBlinkTimer.unref?.();
		} else if (!active && this.s.cursorBlinkTimer) { clearInterval(this.s.cursorBlinkTimer); this.s.cursorBlinkTimer = undefined; this.s.cursorBlinkVisible = true; }
	}

	resetCursorBlink(): void {
		this.s.cursorBlinkVisible = true;
		if (this.s.cursorBlinkTimer) { clearInterval(this.s.cursorBlinkTimer); this.s.cursorBlinkTimer = undefined; this.syncCursorBlink(true); }
	}

	copyTextWithToast(text: string): void {
		if (!text) return;
		const lineCount = text.split("\n").length;
		const summary = lineCount > 1 ? `Copied ${lineCount} lines (${text.length} chars)` : `Copied ${text.length} chars`;
		if (!this.callbacks.onCopyText) { this.showToast(summary, 2200); return; }
		void Promise.resolve(this.callbacks.onCopyText(text))
			.then((ok) => this.showToast(ok === false ? "Clipboard unavailable" : summary, 2200))
			.catch(() => this.showToast("Clipboard unavailable", 2200));
	}

	yankActiveContent(): void {
		if (this.s.panelSelection) {
			const selected = extractPanelSelectionText(this.s.lastRenderedScreen, this.s.panelSelection);
			if (selected) { this.copyTextWithToast(selected); return; }
		}
		const ckpt = this.syncSelectedCheckpoint();
		if (this.s.outputTab === "diff") {
			const text = this.getActiveDiffFiles(ckpt, this.callbacks.getSessionMeta())[this.s.diffFileIdx]?.lines.map((l) => l.text).join("\n").trim();
			if (text) { this.copyTextWithToast(text); return; }
		} else if (this.s.outputTab === "context") {
			const snap = this.getContextSnapshot();
			this.copyTextWithToast([
				`Context: ${formatTokenCount(snap.usedTokens)} / ${formatTokenCount(snap.contextWindow)} (${formatPercent(snap.usedTokens, snap.contextWindow)})`,
				...snap.categories.map((cat) => `- ${cat.label}: ${formatTokenCount(cat.tokens)} (${formatPercent(cat.tokens, snap.usedTokens)})`),
			].join("\n"));
			return;
		} else if (this.s.outputTab === "raw" && ckpt) { this.copyTextWithToast(formatRawCheckpointText(ckpt)); return; }
		else if (this.s.outputTab === "thinking" && ckpt?.thinkingText) { this.copyTextWithToast(ckpt.thinkingText); return; }
		else if (ckpt?.userBash?.output) { this.copyTextWithToast(ckpt.userBash.output); return; }
		else if (ckpt?.assistantText) { this.copyTextWithToast(ckpt.assistantText); return; }
		this.showToast("Nothing to copy", 1500);
	}

	showToast(message: string, durationMs = 3500, level: "info" | "warning" | "error" = "info"): void {
		this.s.toastMessage = message;
		this.s.toastLevel = level;
		this.s.toastUntil = Date.now() + durationMs;
		if (this.s.toastTimer) clearTimeout(this.s.toastTimer);
		this.s.toastTimer = setTimeout(() => {
			this.s.toastTimer = undefined;
			if (Date.now() >= this.s.toastUntil) { this.s.toastMessage = ""; this.s.toastLevel = "info"; this.tui.requestRender(); }
		}, durationMs + 20);
		this.s.toastTimer.unref?.();
		this.tui.requestRender();
	}

	getSelectedCheckpointId(): string | undefined { this.syncSelectedCheckpoint(); return this.s.selectedCheckpointId; }
	getActiveFocus(): InputFocus { return this.s.activeFocus; }
	getOutputTab(): OutputTab { return this.s.outputTab; }
	getContextDrillPath(): readonly string[] { return this.s.contextDrillPath; }
	getContextSelectedIndex(): number { return this.s.contextSelectedIdx; }
	isContextWindowMode(): boolean { return this.s.contextShowWindowFree; }
	isForkModalOpen(): boolean { return this.s.forkModalOpen; }
	getCheckpointFilter(): CheckpointFilter { return this.s.ckptFilter; }
	getForkCursor(): number { return this.s.forkCursor; }
	getThreadFilter(): ThreadFilter { return this.s.threadFilter; }
	isThreadPickerOpen(): boolean { return this.s.threadPickerOpen; }
	isForkModalWorktree(): boolean { return this.s.forkModalWorktree; }
	isPresetsModalOpen(): boolean { return this._presetsModal?.isOpen() ?? false; }
	isSkillsModalOpen(): boolean { return this._skillsModal?.isOpen() ?? false; }
	getTranscriptCursor(): number { return this.s.transcriptCursor; }
	getDiffSubFocus(): "files" | "diff" { return this.s.diffSubFocus; }
	getSidebarWidthRatio(): number { return this.s.sidebarWidthRatio; }
	getDiffFilesWidthRatio(): number { return this.s.diffFilesWidthRatio; }
	isExtInspectorFocused(): boolean { return this.s.extInspectorFocused; }
	getExtInspectorScroll(): number { return this.s.extInspectorScroll; }
	isExtensionsCollapsed(): boolean { return this.s.extensionsCollapsed; }
	isSubagentMode(): boolean { return this.s.subagentMode; }
	isThreadsDelegated(): boolean { return Boolean(this.callbacks.isThreadsDelegated?.()); }
	isThreadsOwnedHere(): boolean { return this.hasThreadTree() && !this.isThreadsDelegated(); }
	isThreadsFocused(): boolean { return this.s.activeFocus === "session" || (this.s.activeFocus === "prompt" && this.s.lastWorkspacePane === "session"); }
	isThreadsMinimized(): boolean { return !this.s.zenMode && !this.s.layoutMeta.narrow && this.isThreadsOwnedHere() && !this.isThreadsFocused(); }
	isExtensionsEffectivelyCollapsed(): boolean { return this.s.activeFocus !== "extensions"; }
	isZenMode(): boolean { return this.s.zenMode; }
	isAutoRecallThread(): boolean { return this.s.autoRecallThread; }
	getOutputScroll(): number { return this.s.outputScroll; }
	getExtensionsTab(): ExtensionsTab { return this.s.extensionsTab; }
	getCollapsedSkillGroups(): string[] { return Array.from(this.s.collapsedSkillGroups).sort(); }
	isSkillGroupCollapsed(group: string): boolean { return this.s.collapsedSkillGroups.has(group); }
	getSelectedSkillGroup(): string | undefined { return this.s.selectedSkillGroup; }

	selectCheckpointFilter(filter: CheckpointFilter): void {
		this.s.ckptFilter = filter;
		if (filter === "forks") {
			this.callbacks.onRefreshForks?.();
			const forks = this.callbacks.getForkTree?.() ?? [];
			const curIdx = forks.findIndex((f) => f.isCurrent);
			this.s.forkCursor = curIdx >= 0 ? curIdx : clampIndex(this.s.forkCursor, forks.length);
		} else {
			const next = this.checkpoints.getFiltered(filter)[0];
			if (next) this.selectCheckpointById(next.id);
		}
		this.tui.requestRender();
	}

	private closeBuiltInModals(): void {
		this.s.forkModalOpen = false;
		this.s.threadPickerOpen = false;
		this.s.quickJumpOpen = false;
		this.s.helpOpen = false;
		this._presetsModal?.close();
		this._skillsModal?.close();
	}

	openForkModal(checkpointId?: string, worktree = false): void {
		const target = checkpointId ? this.checkpoints.getById(checkpointId) : this.syncSelectedCheckpoint();
		if (!target) { this.showToast("No checkpoint selected to fork"); return; }
		this.closeBuiltInModals();
		Object.assign(this.s, { forkModalMode: "create", forkModalWorktree: worktree, forkModalField: "name", forkModalCheckpointId: target.id, forkRenameTargetPath: undefined, forkRenameLabel: undefined, forkName: createTextFieldState(""), forkDir: createTextFieldState(""), forkDirMatches: [], forkDirMatchIdx: 0, forkModalOpen: true });
		this.tui.requestRender();
	}

	refreshForkDirMatches(): void {
		const extraDirs: string[] = [];
		for (const t of this.getAllThreads()) { if (t.cwd) extraDirs.push(t.cwd); if (t.worktreePath) extraDirs.push(t.worktreePath); }
		this.s.forkDirMatches = fuzzyFindDirectories(this.s.forkDir.value, this.callbacks.getSessionMeta().cwd || process.cwd(), { extraDirs, limit: 8 });
		this.s.forkDirMatchIdx = 0;
	}

	openNewThreadModal(worktree = false, explicitCwd?: string): void {
		const rawCwd = explicitCwd || this.callbacks.getSessionMeta().cwd || process.cwd();
		this.closeBuiltInModals();
		Object.assign(this.s, { forkModalMode: "new-thread", forkModalWorktree: worktree, forkModalField: "name", forkModalCheckpointId: undefined, forkRenameTargetPath: undefined, forkRenameLabel: undefined, forkName: createTextFieldState(""), forkDir: createTextFieldState(formatDisplayDir(rawCwd)), forkModalOpen: true });
		this.refreshForkDirMatches();
		this.tui.requestRender();
	}

	openRenameForkModal(node: ForkTreeNode, isThread = false): void {
		if (node.isSynthetic || !node.path) { this.showToast("Save at least one message before renaming"); return; }
		this.closeBuiltInModals();
		Object.assign(this.s, { forkModalMode: "rename", forkModalCheckpointId: undefined, forkRenameTargetPath: node.path, forkRenameLabel: node.name, forkRenameIsCurrent: node.isCurrent, forkRenameIsThread: isThread, forkName: createTextFieldState(node.explicitName ?? ""), forkModalOpen: true });
		this.tui.requestRender();
	}

	exportThreadUiSync(targetSessionPath?: string): ThreadUiSyncState {
		return {
			lastVisitedPath: this.getCurrentThreadNode()?.sessionPath,
			targetSessionPath: targetSessionPath ? normalizeThreadPath(targetSessionPath) : undefined,
			activeFocus: this.s.activeFocus === "session" ? "output" : this.s.activeFocus,
			threadFilter: this.s.threadFilter,
			collapsedPaths: Array.from(this.s.collapsedThreadPaths),
			sidebarWidthRatio: this.s.sidebarWidthRatio,
			threadsWidthRatio: this.s.threadsWidthRatio,
			zenMode: this.s.zenMode,
			handedOffAt: Date.now(),
		};
	}

	applyThreadUiSync(sync: ThreadUiSyncState, currentSessionPath?: string, currentPaneId?: string): boolean {
		const curRaw = currentSessionPath || this.getCurrentThreadNode()?.sessionPath;
		const curNorm = normalizeThreadPath(curRaw) || curRaw;
		const targetNorm = normalizeThreadPath(sync.targetSessionPath) || sync.targetSessionPath;
		const lastVisitedNorm = normalizeThreadPath(sync.lastVisitedPath) || sync.lastVisitedPath;
		const curPane = currentPaneId?.trim();
		if (sync.lastVisitedPath && lastVisitedNorm !== curNorm) this.s.lastVisitedThreadPath = sync.lastVisitedPath;
		if (Array.isArray(sync.collapsedPaths)) this.s.collapsedThreadPaths = new Set(sync.collapsedPaths.map((p) => normalizeCollapseKey(p)).filter(Boolean));
		if (sync.threadFilter) {
			this.s.threadFilter = normalizeThreadFilter(sync.threadFilter);
			if (this.s.threadFilter !== "history") this.s.lastActiveThreadFilter = this.s.threadFilter;
		}
		if (typeof sync.sidebarWidthRatio === "number" && Number.isFinite(sync.sidebarWidthRatio)) this.s.sidebarWidthRatio = Math.max(0.16, Math.min(0.62, sync.sidebarWidthRatio));
		if (typeof sync.threadsWidthRatio === "number" && Number.isFinite(sync.threadsWidthRatio)) this.s.threadsWidthRatio = Math.max(0.14, Math.min(0.38, sync.threadsWidthRatio));
		const isTargetedHere = Date.now() - sync.handedOffAt < 15_000 && ((Boolean(curNorm) && Boolean(targetNorm) && targetNorm === curNorm) || (Boolean(curPane) && Boolean(sync.targetPaneId) && sync.targetPaneId === curPane));
		if (isTargetedHere) {
			let effectiveFocus = sync.activeFocus;
			if (effectiveFocus === "session" && sync.sourceAction !== "focus-threads") {
				const all = this.getAllThreads();
				const curNode = all.find((n) => normalizeThreadPath(n.sessionPath) === curNorm || n.isCurrent);
				const senderNode = lastVisitedNorm ? all.find((n) => n.sessionPath === sync.lastVisitedPath || normalizeThreadPath(n.sessionPath) === lastVisitedNorm) : undefined;
				if (sync.sourceAction === "activate" || (sync.lastVisitedPath && !(curNode?.tabId && senderNode?.tabId && curNode.tabId === senderNode.tabId))) effectiveFocus = "output";
			}
			if (effectiveFocus === "session" && this.s.zenMode) this.s.zenMode = false;
			if (effectiveFocus && effectiveFocus !== "prompt") {
				this.s.activeFocus = effectiveFocus;
				this.s.lastWorkspacePane = effectiveFocus;
				if (effectiveFocus !== "extensions") this.s.extInspectorFocused = false;
			}
			const visible = this.getVisibleThreads();
			const selfIdx = visible.findIndex((n) => normalizeThreadPath(n.sessionPath) === curNorm || n.isCurrent);
			if (selfIdx >= 0) { this.s.threadCursor = selfIdx; this.s.selectedThreadPath = visible[selfIdx]?.sessionPath; }
		}
		this.tui.requestRender();
		return isTargetedHere;
	}

	private openTaskboardModal(fn: () => void): void { this.closeBuiltInModals(); fn(); this.tui.requestRender(); }

	openPresetsModal(initialArg?: string): void {
		this.s.forkModalOpen = false; this.s.quickJumpOpen = false; this.s.helpOpen = false;
		this._skillsModal?.close();
		this.presetsModal.open(initialArg);
		this.tui.requestRender();
	}

	openSkillsModal(options?: SkillsModalOpenOptions): void {
		this.closeBuiltInModals();
		this.skillsModal.open(options);
		this.tui.requestRender();
	}


	getActiveDiffFilesForReview(): FileDiffRecord[] {
		const meta = this.callbacks.getSessionMeta();
		const selectedCkpt = this.syncSelectedCheckpoint();
		return this.s.diffScope === "checkpoint" ? getCheckpointDiffFiles(selectedCkpt, meta.cwd, meta.git) : getAllChangedFiles(this.checkpoints, meta.git, meta.cwd);
	}

	openViewSwitcher(): void { this.openTaskboardModal(() => this.taskboardHub.openViewSwitcher()); }
	openQuickJump(): void { this.taskboardHub.closeAllModals(); this.s.quickJumpOpen = true; this.s.quickJump = createTextFieldState(""); this.s.quickJumpIdx = 0; this.tui.requestRender(); }
	openOrgKanban(): void { this.openTaskboardModal(() => this.taskboardHub.openOrgKanban()); }
	openBtwOverlay(question?: string): void { this.openTaskboardModal(() => this.taskboardHub.openBtw(question)); }
	openQuotaModal(): void { this.openTaskboardModal(() => this.taskboardHub.openQuota()); }

	openDiffReviewMode(selectedFile?: number | string): boolean {
		const files = this.getActiveDiffFilesForReview();
		if (files.length === 0) { this.showToast("No changed files to review"); return false; }
		this.closeBuiltInModals();
		const active = this.taskboardHub.openDiffReview(files, selectedFile ?? files[this.s.diffFileIdx]?.path ?? this.s.diffFileIdx);
		this.tui.requestRender();
		return active;
	}
	toggleDiffReviewMode(selectedFile?: number | string): boolean {
		const files = this.getActiveDiffFilesForReview();
		const active = this.taskboardHub.toggleDiffReview(files, selectedFile ?? files[this.s.diffFileIdx]?.path ?? this.s.diffFileIdx);
		this.tui.requestRender();
		return active;
	}
	syncDiffFileIndexFromReview(): void {
		const reviewedPath = this.taskboardHub.diffReview.getState().filePath;
		if (!reviewedPath) return;
		const idx = this.getActiveDiffFilesForReview().findIndex((f) => f.path === reviewedPath);
		if (idx >= 0) this.s.diffFileIdx = idx;
	}
	dispatchTaskboardSlash(input: string): Promise<boolean> { return this.taskboardHub.dispatchSlashCommand(input); }

	selectOutputTab(tab: OutputTab): void { this.setOutputTab(tab); this.s.activeFocus = "output"; this.s.lastWorkspacePane = "output"; this.tui.requestRender(); }

	toggleAutoRecallThread(): boolean {
		const next = !(this.prompt.isRecallPopupActive() ?? this.s.autoRecallThread);
		this.s.autoRecallThread = next;
		this.fuzzy?.setAutoRecallThread?.(next);
		this.callbacks.onToggleAutoRecallThread?.(next);
		this.prompt.syncThreadRecallPrefix(next);
		this.showToast(next ? "@recall ON — thread refs attach recall skill" : "@recall off — thread refs insert @thread: pointer only", 2000);
		return next;
	}

	setZenMode(zen: boolean): void {
		if (this.s.zenMode === zen) return;
		this.s.zenMode = zen;
		if (zen && this.s.activeFocus !== "prompt") { this.s.activeFocus = "output"; this.s.lastWorkspacePane = "output"; }
		else if (!zen && this.s.activeFocus === "output") this.s.lastWorkspacePane = "output";
		this.tui.requestRender();
	}

	focusPane(pane: InputFocus): void {
		if (pane === "session" && this.isThreadsDelegated()) { this.callbacks.onFocusSharedThreads?.(); return; }
		if (this.s.zenMode && (pane === "session" || pane === "checkpoints" || pane === "extensions")) { this.s.zenMode = false; this.callbacks.onToggleZen(); }
		if (pane === "extensions" && this.s.extensionsCollapsed) this.setExtensionsCollapsed(false);
		if (pane !== "extensions") this.s.extInspectorFocused = false;
		this.s.activeFocus = pane;
		if (pane !== "prompt") this.s.lastWorkspacePane = pane;
		this.tui.requestRender();
	}

	selectExtensionsTab(tab: ExtensionsTab): void {
		this.s.extensionsTab = tab; this.s.extCursor = 0; this.s.extScroll = 0; this.s.selectedSkillGroup = undefined;
		this.callbacks.onExtensionsTabChange(tab);
		if (this.s.extensionsCollapsed) this.setExtensionsCollapsed(false);
		this.s.activeFocus = "extensions"; this.s.lastWorkspacePane = "extensions";
		this.tui.requestRender();
	}

	setExtensionsCollapsed(collapsed: boolean): void {
		if (this.s.extensionsCollapsed === collapsed) return;
		this.s.extensionsCollapsed = collapsed;
		if (collapsed && this.s.activeFocus === "extensions") { this.s.activeFocus = "checkpoints"; this.s.lastWorkspacePane = "checkpoints"; }
		this.callbacks.onToggleExtCollapse(collapsed);
		if (!collapsed) void Promise.resolve(this.callbacks.onRefreshAll()).finally(() => this.tui.requestRender());
		this.tui.requestRender();
	}

	onNewTurnStarted(): void {
		this.s.followLive = true; this.s.pendingJumpToCheckpointId = undefined; this.s.contextSnapshotDirty = true;
		const latest = this.checkpoints.getLatest();
		if (latest) this.s.selectedCheckpointId = latest.id;
		this.tui.requestRender();
	}
	refreshPromptSuggestions(): void { this.prompt.refreshSuggestions(); this.tui.requestRender(); }
	onCheckpointsChanged(): void {
		this.s.contextSnapshotDirty = true;
		if (this.s.followLive) { const latest = this.checkpoints.getLatest(); if (latest) this.s.selectedCheckpointId = latest.id; }
		else this.syncSelectedCheckpoint();
		this.tui.requestRender();
	}

	syncSelectedCheckpoint(): Checkpoint | undefined {
		if (this.checkpoints.getAll().length === 0) { this.s.selectedCheckpointId = undefined; return undefined; }
		const found = this.s.selectedCheckpointId ? this.checkpoints.getById(this.s.selectedCheckpointId) : undefined;
		if (found) return found;
		const latest = this.checkpoints.getLatest();
		this.s.selectedCheckpointId = latest?.id;
		return latest;
	}

	isTranscriptView(): boolean { return this.s.outputTab === "transcript" || this.s.outputTab === "raw"; }
	hasOutputLineCursor(): boolean { return this.s.outputTab === "transcript" || this.s.outputTab === "raw" || this.s.outputTab === "tools" || this.s.outputTab === "thinking"; }

	selectCheckpointById(id: string): void {
		const ckpt = this.checkpoints.getById(id);
		if (!ckpt) return;
		this.s.selectedCheckpointId = ckpt.id; this.s.diffFileIdx = 0; this.s.diffListScroll = 0;
		const latest = this.checkpoints.getLatest();
		const isLatestStreaming = Boolean(latest?.id === ckpt.id && latest.streaming);
		const isTranscript = this.isTranscriptView();
		this.s.followLive = isLatestStreaming || (latest?.id === ckpt.id && !isTranscript);
		if (isTranscript) {
			if (isLatestStreaming) {
				this.s.pendingJumpToCheckpointId = undefined;
				this.s.outputScroll = this.s.lastOutputMaxScroll;
				this.s.transcriptCursor = Math.max(0, this.s.lastOutputTotalLines - 1);
			} else {
				this.s.pendingJumpToCheckpointId = ckpt.id;
				const anchor = this.s.transcriptAnchors.find((a) => a.checkpointId === ckpt.id);
				if (anchor) { this.s.outputScroll = anchor.startLine; this.s.transcriptCursor = anchor.startLine; }
			}
		} else this.s.outputScroll = 0;
	}

	getAllThreads(): readonly ThreadNode[] { return this.callbacks.getThreadTree?.() ?? []; }
	hasThreadTree(): boolean { return this.getAllThreads().length > 0; }
	getVisibleThreads(): ThreadNode[] {
		const all = this.getAllThreads();
		const filter = this.s.threadFilter;
		const cwd = this.callbacks.getSessionMeta().cwd;
		const collapsed = this.s.collapsedThreadPaths;
		const prev = this.visibleThreadsCache;
		if (prev && prev.all === all && prev.filter === filter && prev.cwd === cwd && prev.collapsedKeys.length === collapsed.size) {
			let same = true;
			for (let i = 0; i < prev.collapsedKeys.length; i++) if (!collapsed.has(prev.collapsedKeys[i]!)) { same = false; break; }
			if (same) return prev.result;
		}
		const result = getVisibleThreadNodes(all, filter, collapsed, cwd);
		this.visibleThreadsCache = { all, filter, cwd, collapsedKeys: Array.from(collapsed), result };
		return result;
	}

	setThreadFilter(next: ThreadFilter): void {
		const changed = this.s.threadFilter !== next;
		this.s.threadFilter = next;
		if (next !== "history") this.s.lastActiveThreadFilter = next;
		this.s.threadCursor = 0; this.s.selectedThreadPath = undefined; this.s.threadScroll = 0;
		if (changed) this.callbacks.onThreadUiStateChange?.();
	}

	syncThreadCursor(visible: readonly ThreadNode[]): number {
		if (visible.length === 0) { this.s.threadCursor = 0; return -1; }
		if (this.s.selectedThreadPath) {
			const idx = visible.findIndex((t) => t.sessionPath === this.s.selectedThreadPath);
			if (idx >= 0) { this.s.threadCursor = idx; return idx; }
		} else {
			const curIdx = visible.findIndex((t) => t.isCurrent);
			const pick = curIdx >= 0 ? curIdx : visible.findIndex((t) => t.kind !== "project");
			if (pick >= 0) { this.s.threadCursor = pick; this.s.selectedThreadPath = visible[pick]!.sessionPath; return pick; }
		}
		this.s.threadCursor = clampIndex(this.s.threadCursor, visible.length);
		this.s.selectedThreadPath = visible[this.s.threadCursor]?.sessionPath;
		return this.s.threadCursor;
	}

	moveThreadCursorTo(visible: readonly ThreadNode[], nextIdx: number): void {
		if (visible.length === 0) return;
		this.s.threadCursor = clampIndex(nextIdx, visible.length);
		this.s.selectedThreadPath = visible[this.s.threadCursor]?.sessionPath;
		this.s.outputScroll = 0; this.s.transcriptCursor = 0;
	}

	scrollThreadsViewport(deltaRows: number): void {
		const visible = this.getVisibleThreads();
		if (visible.length === 0) return;
		this.syncThreadCursor(visible);
		const bodyH = Math.max(1, this.s.lastThreadsViewportHeight);
		const maxScroll = Math.max(0, visible.length - bodyH);
		if (maxScroll === 0) { this.moveThreadCursorTo(visible, this.s.threadCursor + (deltaRows > 0 ? 1 : -1)); return; }
		this.s.threadScroll = Math.max(0, Math.min(maxScroll, this.s.threadScroll + deltaRows));
		if (this.s.threadCursor < this.s.threadScroll) this.moveThreadCursorTo(visible, this.s.threadScroll);
		else if (this.s.threadCursor >= this.s.threadScroll + bodyH) this.moveThreadCursorTo(visible, this.s.threadScroll + bodyH - 1);
	}

	getCurrentThreadNode(): ThreadNode | undefined { return this.getAllThreads().find((t) => t.isCurrent); }

	activateThreadNode(target: ThreadNode | undefined): void {
		if (!target) return;
		const current = this.getCurrentThreadNode();
		if (current && current.sessionPath !== target.sessionPath) this.s.lastVisitedThreadPath = current.sessionPath;
		if (target.isCurrent) { this.focusPane("output"); return; }
		if (this.callbacks.onActivateThread) this.callbacks.onActivateThread(target);
		else if (target.sessionPath && !target.isSynthetic) { this.callbacks.onSwitchFork?.(target.sessionPath); this.focusPane("output"); }
	}

	getFocusedPreviewThread(): ThreadNode | undefined {
		if (!this.isThreadsFocused() || !this.hasThreadTree()) return undefined;
		const visible = this.getVisibleThreads();
		const t = visible.length > 0 ? visible[this.syncThreadCursor(visible)] : undefined;
		return t && t.kind !== "project" && !t.isCurrent && !t.isSynthetic && t.sessionPath ? t : undefined;
	}

	notifyForkPreviewUpdated(): void {
		if (this.s.isDisposed) return;
		this.s.forkPreviewRev++;
		this.tui.requestRender();
	}

	private syncHoveredPreviewWatch(sessionPath: string | undefined, isWorking: boolean): void {
		const sig = isWorking && sessionPath ? `1:${sessionPath}` : "0";
		if (this.s.lastHoveredWatchSig === sig) return;
		this.s.lastHoveredWatchSig = sig;
		this.callbacks.onPreviewThreadTargetChanged?.(sessionPath, isWorking);
	}

	private getForkPreviewCache(cacheKey: string): TranscriptSectionCache {
		let cache = this.forkPreviewCaches.get(cacheKey);
		if (!cache) {
			cache = new TranscriptSectionCache();
			this.forkPreviewCaches.set(cacheKey, cache);
		}
		return cache;
	}

	private triggerAsyncForkPreviewLoad(key: string, sessionPath: string, modifiedMs: number): void {
		if (this.s.revalidatingPreviewKey === key) return;
		this.s.revalidatingPreviewKey = key;
		void this.callbacks.loadForkPreviewCheckpointsAsync?.(sessionPath, modifiedMs).then(() => {
			if (this.s.revalidatingPreviewKey === key) this.s.revalidatingPreviewKey = "";
			if (this.s.isDisposed) return;
			this.s.forkPreviewRev++;
			if (this.s.lastForkPreviewKey === key) this.tui.requestRender();
		});
	}

	private scheduleAsyncForkPreviewLoad(key: string, sessionPath: string, modifiedMs: number): void {
		if (this.s.pendingPreviewKey === key && this.s.previewDebounceTimer) return;
		if (this.s.previewDebounceTimer) { clearTimeout(this.s.previewDebounceTimer); this.s.previewDebounceTimer = undefined; }
		this.s.pendingPreviewKey = key;
		this.s.previewDebounceTimer = setTimeout(() => {
			this.s.previewDebounceTimer = undefined;
			if (this.s.isDisposed || this.s.lastForkPreviewKey !== key) return;
			this.triggerAsyncForkPreviewLoad(key, sessionPath, modifiedMs);
		}, 120);
		this.s.previewDebounceTimer.unref?.();
	}

	private resolvePreviewCheckpoints(key: string, sessionPath: string, modifiedMs: number): { checkpoints: readonly Checkpoint[]; loading: boolean } {
		if (this.callbacks.loadForkPreviewCheckpointsAsync) {
			const cached = this.callbacks.getCachedForkPreviewCheckpoints?.(sessionPath, modifiedMs);
			if (cached !== undefined) {
				if (this.s.previewDebounceTimer && this.s.pendingPreviewKey !== key) {
					clearTimeout(this.s.previewDebounceTimer);
					this.s.previewDebounceTimer = undefined;
					this.s.pendingPreviewKey = "";
				}
				return { checkpoints: cached, loading: false };
			}
			const stale = this.callbacks.getStaleCachedForkPreviewCheckpoints?.(sessionPath);
			if (stale !== undefined) {
				if (this.s.previewDebounceTimer) {
					clearTimeout(this.s.previewDebounceTimer);
					this.s.previewDebounceTimer = undefined;
					this.s.pendingPreviewKey = "";
				}
				this.triggerAsyncForkPreviewLoad(key, sessionPath, modifiedMs);
				return { checkpoints: stale, loading: false };
			}
			this.scheduleAsyncForkPreviewLoad(key, sessionPath, modifiedMs);
			return { checkpoints: [], loading: true };
		}
		return { checkpoints: this.callbacks.getForkPreviewCheckpoints?.(sessionPath, modifiedMs) ?? [], loading: false };
	}

	getActiveForkPreview(): { node: ForkTreeNode; checkpoints: readonly Checkpoint[]; loading?: boolean; cache?: TranscriptSectionCache } | undefined {
		const t = this.getFocusedPreviewThread();
		if (t) {
			const key = `thread:${t.sessionPath}:${t.modifiedMs}`;
			this.s.lastForkPreviewKey = key;
			this.syncHoveredPreviewWatch(t.sessionPath, t.status === "working");
			const resolved = this.resolvePreviewCheckpoints(key, t.sessionPath, t.modifiedMs);
			return {
				node: { path: t.sessionPath, id: t.id, name: t.name, explicitName: t.explicitName, parentSessionPath: t.parentSessionPath, createdMs: t.createdMs, modifiedMs: t.modifiedMs, messageCount: t.messageCount, firstMessage: t.summary ?? "", depth: t.depth, prefix: t.prefix, isCurrent: t.isCurrent, isSynthetic: t.isSynthetic },
				checkpoints: resolved.checkpoints,
				loading: resolved.loading,
				cache: this.getForkPreviewCache(`thread:${t.sessionPath}`),
			};
		}
		this.syncHoveredPreviewWatch(undefined, false);
		if (this.s.ckptFilter !== "forks") return undefined;
		const node = (this.callbacks.getForkTree?.() ?? [])[this.s.forkCursor];
		if (!node || node.isCurrent) return undefined;
		const key = `${node.path}:${node.modifiedMs}`;
		this.s.lastForkPreviewKey = key;
		if (node.isSynthetic || !node.path) return { node, checkpoints: [], loading: false, cache: this.getForkPreviewCache(`fork:${node.path}`) };
		const resolved = this.resolvePreviewCheckpoints(key, node.path, node.modifiedMs);
		return { node, checkpoints: resolved.checkpoints, loading: resolved.loading, cache: this.getForkPreviewCache(`fork:${node.path}`) };
	}

	syncCheckpointFromTranscriptScroll(): void {
		if ((this.s.ckptFilter === "forks" && this.getActiveForkPreview()) || !this.isTranscriptView() || this.s.transcriptAnchors.length === 0) return;
		const maxIdx = Math.max(0, this.s.lastOutputTotalLines - 1);
		if (maxIdx > 0 && this.s.transcriptCursor >= maxIdx) {
			const last = this.s.transcriptAnchors.at(-1);
			if (last) this.s.selectedCheckpointId = last.checkpointId;
			this.s.followLive = true;
			return;
		}
		const probe = Math.max(0, this.s.transcriptCursor);
		let matched = this.s.transcriptAnchors[0];
		for (const a of this.s.transcriptAnchors) { if (a.startLine <= probe) matched = a; else break; }
		if (matched) this.s.selectedCheckpointId = matched.checkpointId;
	}

	moveTranscriptCursor(delta: number): void {
		this.s.pendingJumpToCheckpointId = undefined;
		const maxIdx = Math.max(0, this.s.lastOutputTotalLines - 1);
		const vh = Math.max(1, this.s.lastOutputViewportHeight);
		this.s.transcriptCursor = Math.max(0, Math.min(maxIdx, this.s.transcriptCursor + delta));
		if (this.s.transcriptCursor < this.s.outputScroll) this.s.outputScroll = this.s.transcriptCursor;
		else if (this.s.transcriptCursor >= this.s.outputScroll + vh) this.s.outputScroll = this.s.transcriptCursor - vh + 1;
		this.s.outputScroll = Math.max(0, Math.min(this.s.lastOutputMaxScroll, this.s.outputScroll));
		this.s.followLive = this.s.transcriptCursor >= maxIdx && (this.s.lastOutputMaxScroll === 0 || this.s.outputScroll >= this.s.lastOutputMaxScroll);
		this.syncCheckpointFromTranscriptScroll();
	}

	scrollOutputBy(delta: number, moveCursor = false): void {
		this.s.pendingJumpToCheckpointId = undefined;
		const maxIdx = Math.max(0, this.s.lastOutputTotalLines - 1);
		const vh = Math.max(1, this.s.lastOutputViewportHeight);
		this.s.outputScroll = Math.max(0, Math.min(this.s.lastOutputMaxScroll, this.s.outputScroll + delta));
		if (this.hasOutputLineCursor()) {
			if (moveCursor) this.s.transcriptCursor = Math.max(0, Math.min(maxIdx, this.s.transcriptCursor + delta));
			this.s.transcriptCursor = Math.max(this.s.outputScroll, Math.min(Math.min(maxIdx, this.s.outputScroll + vh - 1), this.s.transcriptCursor));
			if (delta > 0 && this.s.outputScroll >= this.s.lastOutputMaxScroll) this.s.transcriptCursor = maxIdx;
			this.s.followLive = this.s.transcriptCursor >= maxIdx && (this.s.lastOutputMaxScroll === 0 || this.s.outputScroll >= this.s.lastOutputMaxScroll);
		} else {
			this.s.followLive = this.s.lastOutputMaxScroll === 0 || this.s.outputScroll >= this.s.lastOutputMaxScroll;
		}
		this.syncCheckpointFromTranscriptScroll();
	}

	getActiveDiffFiles(selectedCkpt: Checkpoint | undefined, meta: SessionMeta): FileDiffRecord[] {
		return this.s.diffScope === "checkpoint" && selectedCkpt ? getCheckpointDiffFiles(selectedCkpt, meta.cwd, meta.git) : getAllChangedFiles(this.checkpoints, meta.git, meta.cwd);
	}
	selectDiffFile(index: number): void {
		const files = this.getActiveDiffFiles(this.syncSelectedCheckpoint(), this.callbacks.getSessionMeta());
		if (files.length === 0) return;
		this.s.diffFileIdx = ((index % files.length) + files.length) % files.length;
		this.s.outputScroll = 0;
	}

	getContextSnapshot(overrideCheckpoint?: Checkpoint, forkPreview?: { node: ForkTreeNode; checkpoints: readonly Checkpoint[] }): ContextTreemapSnapshot {
		const activeFork = forkPreview ?? this.getActiveForkPreview();
		const targetCkpt = overrideCheckpoint ?? (activeFork ? activeFork.checkpoints.at(-1) : this.syncSelectedCheckpoint());
		const quotaSnaps = this.callbacks.getQuotaSnapshots?.();
		const quotaSig = quotaSnaps?.length ? quotaSnaps.map((q) => `${q.providerId}:${q.state}:${q.fetchedAt}`).join(",") : "";
		const cacheKey = activeFork ? `fork:${activeFork.node.path}:${targetCkpt?.id ?? "none"}|q:${quotaSig}` : `ckpt:${targetCkpt?.id ?? "live"}|q:${quotaSig}`;
		const now = Date.now();
		const existing = this.s.cachedContextSnapshot;
		const sameKey = existing !== undefined && this.s.cachedContextSnapshotKey === cacheKey;
		const throttledStreaming = Boolean(targetCkpt?.streaming) && sameKey && now - this.s.lastContextSnapshotAt < 500;
		if (throttledStreaming && existing) return existing;
		if (!sameKey || this.s.contextSnapshotDirty || !existing) {
			const next = this.callbacks.getContextSnapshot?.(targetCkpt, activeFork?.checkpoints) ?? buildContextTreemapSnapshot({
				targetCheckpoint: targetCkpt,
				checkpoints: activeFork?.checkpoints ?? this.checkpoints.getAll(),
				managedSkills: this.extensions.getSkills(),
				managedMcpServers: this.extensions.getMcpServers?.() ?? [],
				quotaSnapshots: quotaSnaps,
				cwd: this.callbacks.getSessionMeta().cwd,
			});
			this.s.cachedContextSnapshot = next;
			this.s.cachedContextSnapshotKey = cacheKey;
			this.s.contextSnapshotDirty = false;
			this.s.lastContextSnapshotAt = now;
			return next;
		}
		return existing;
	}

	syncContextItemsForInput(): void {
		const list = buildContextActiveItems(this.getContextSnapshot(), this.s.contextDrillPath, this.s.contextShowWindowFree).activeItems;
		this.s.lastContextItems = list;
		this.s.contextSelectedIdx = clampIndex(this.s.contextSelectedIdx, list.length);
	}

	drillIntoContextTile(index: number): void {
		if (this.s.lastContextItems.length === 0) this.syncContextItemsForInput();
		const target = this.s.lastContextItems[index];
		if (!target) return;
		if (target.id === PARENT_DIR_ITEM_ID) { this.zoomOutContextTreemap(); return; }
		if (target.children?.length) { this.s.contextDrillPath.push(target.id); this.s.contextSelectedIdx = 1; this.syncContextItemsForInput(); }
		else if (target.id.startsWith(CONTEXT_FILE_ITEM_PREFIX)) {
			this.showToast(`${target.id.slice(CONTEXT_FILE_ITEM_PREFIX.length) || target.label} · ${formatTokenCount(target.tokens)} tok${target.detail ? ` (${target.detail})` : ""}`, 2400);
		} else this.showToast(`${target.label}: ${formatTokenCount(target.tokens)} tokens (leaf item)`, 1800);
	}

	zoomOutContextTreemap(): void { if (this.s.contextDrillPath.length > 0) { this.s.contextDrillPath.pop(); this.s.contextSelectedIdx = 0; this.syncContextItemsForInput(); } }

	setOutputTab(tab: OutputTab): void {
		this.s.outputTab = tab;
		if (tab === "diff") this.s.diffSubFocus = "files";
		else if (tab === "context") this.s.contextSnapshotDirty = true;
		if ((tab === "transcript" || tab === "raw") && this.s.selectedCheckpointId) this.s.pendingJumpToCheckpointId = this.s.selectedCheckpointId;
		else { this.s.outputScroll = 0; this.s.transcriptCursor = 0; }
		this.callbacks.onOutputTabChange?.(tab);
	}

	resizeActivePanelWidth(delta: -1 | 1): void {
		const step = 0.04 * delta;
		const roundRatio = (val: number, lo: number, hi: number) => Math.round(Math.max(lo, Math.min(hi, val)) * 100) / 100;
		if (this.s.activeFocus === "output" && this.s.outputTab === "diff") {
			this.s.diffFilesWidthRatio = roundRatio(this.s.diffFilesWidthRatio + step, 0.18, 0.65);
			this.callbacks.onLayoutResize?.({ sidebarWidthRatio: this.s.sidebarWidthRatio, diffFilesWidthRatio: this.s.diffFilesWidthRatio });
			this.showToast(`Diff files width ${Math.round(this.s.diffFilesWidthRatio * 100)}%`, 1500);
		} else if (!this.s.zenMode) {
			const isThr = this.hasThreadTree() && this.s.activeFocus === "session";
			if (isThr) this.s.threadsWidthRatio = roundRatio(this.s.threadsWidthRatio + step, 0.14, 0.38);
			else this.s.sidebarWidthRatio = roundRatio(this.s.sidebarWidthRatio + step, 0.18, 0.62);
			this.callbacks.onLayoutResize?.({ sidebarWidthRatio: this.s.sidebarWidthRatio, threadsWidthRatio: this.s.threadsWidthRatio, diffFilesWidthRatio: this.s.diffFilesWidthRatio });
			this.showToast(`${isThr ? "Threads" : "Sidebar"} width ${Math.round((isThr ? this.s.threadsWidthRatio : this.s.sidebarWidthRatio) * 100)}%`, 1500);
		}
	}

	jumpCheckpointDelta(delta: -1 | 1): void {
		const list = this.checkpoints.getFiltered(this.s.ckptFilter);
		if (list.length === 0) return;
		const next = list[clampIndex(Math.max(0, list.findIndex((c) => c.id === this.s.selectedCheckpointId)) + delta, list.length)];
		if (next) this.selectCheckpointById(next.id);
	}

	getSkillScope(): SkillConfigScope { return this.extensions.getSkillScope?.() ?? "project"; }
	getSkillSort(): SkillSortMode { return this.extensions.getSkillSort?.() ?? "alpha"; }
	getMcpScope(): SkillConfigScope { return this.extensions.getMcpScope?.() ?? "global"; }
	toggleMcpScope(): void {
		const next: SkillConfigScope = this.getMcpScope() === "project" ? "global" : "project";
		this.extensions.setMcpScope?.(next);
		this.showToast(`MCP scope ${getGlyphs().arrowRight} ${next === "project" ? "Project (.pi/mcp.json)" : "Global (~/.pi/agent/mcp.json)"}`);
	}
	getSelectedMcpServer() {
		const target = this.getFilteredExtensions()[this.s.extCursor];
		return target ? (this.extensions.getMcpServers?.() ?? []).find((x) => x.name === target.id) : undefined;
	}
	toggleSkillScope(): void {
		const next: SkillConfigScope = this.getSkillScope() === "project" ? "global" : "project";
		this.extensions.setSkillScope?.(next);
		this.showToast(`Skills scope ${getGlyphs().arrowRight} ${next === "project" ? "Project (.pi/supi)" : "Global (~/.pi/agent/supi)"}`);
	}
	toggleSkillSort(): void {
		const next: SkillSortMode = this.getSkillSort() === "group" ? "alpha" : "group";
		this.extensions.setSkillSort?.(next);
		this.s.extCursor = 0; this.s.extScroll = 0; this.s.selectedSkillGroup = undefined;
		this.showToast(`Skills sort ${getGlyphs().arrowRight} ${next === "group" ? "By Group" : "Alphabetical (A-Z)"}`);
	}
	private persistCollapsedSkillGroups(): void { this.callbacks.onCollapsedSkillGroupsChange?.(this.getCollapsedSkillGroups()); }

	toggleSkillGroupCollapse(group: string, focusHeader = true): void {
		if (!group) return;
		if (this.s.collapsedSkillGroups.has(group)) this.s.collapsedSkillGroups.delete(group);
		else this.s.collapsedSkillGroups.add(group);
		if (focusHeader) this.s.selectedSkillGroup = group;
		this.persistCollapsedSkillGroups();
		this.tui.requestRender();
	}

	toggleAllSkillGroupsCollapse(items: readonly FilteredExtensionItem[]): void {
		const groups = Array.from(new Set(items.map((it) => it.group ?? "local")));
		if (groups.length === 0) return;
		if (groups.some((g) => !this.s.collapsedSkillGroups.has(g))) {
			for (const g of groups) this.s.collapsedSkillGroups.add(g);
			this.s.selectedSkillGroup = this.s.selectedSkillGroup ?? items[this.s.extCursor]?.group ?? groups[0];
			this.showToast(`Collapsed ${groups.length} skill ${groups.length === 1 ? "group" : "groups"}`, 1600);
		} else {
			for (const g of groups) this.s.collapsedSkillGroups.delete(g);
			this.showToast("Expanded all skill groups", 1600);
		}
		this.persistCollapsedSkillGroups();
		this.tui.requestRender();
	}

	moveExtensionsCursor(items: readonly FilteredExtensionItem[], delta: number, targetEdge?: "top" | "bottom"): void {
		if (this.s.extensionsTab === "skills" && this.getSkillSort() === "group") {
			const rows = buildSkillDisplayRows(items, "group", this.s.collapsedSkillGroups, this.s.extFilter.value);
			if (rows.length === 0) return;
			let curIdx = this.s.selectedSkillGroup !== undefined ? rows.findIndex((r) => r.kind === "header" && r.group === this.s.selectedSkillGroup) : -1;
			if (curIdx < 0) curIdx = rows.findIndex((r) => r.kind === "item" && r.itemIdx === this.s.extCursor);
			if (curIdx < 0 && items[this.s.extCursor]) curIdx = rows.findIndex((r) => r.kind === "header" && r.group === (items[this.s.extCursor]!.group ?? "local"));
			const nextRow = rows[targetEdge === "top" ? 0 : targetEdge === "bottom" ? rows.length - 1 : clampIndex(Math.max(0, curIdx) + delta, rows.length)]!;
			if (nextRow.kind === "header") this.s.selectedSkillGroup = nextRow.group;
			else { this.s.selectedSkillGroup = undefined; this.s.extCursor = nextRow.itemIdx; }
			return;
		}
		this.s.selectedSkillGroup = undefined;
		if (items.length === 0) return;
		this.s.extCursor = targetEdge === "top" ? 0 : targetEdge === "bottom" ? items.length - 1 : clampIndex(this.s.extCursor + delta, items.length);
	}

	notifyPrefixMutation(toastMessage: string, mutationReason: string): void {
		this.s.contextSnapshotDirty = true;
		this.callbacks.onPrefixMutated?.(mutationReason);
		const isWarm = Boolean((this.callbacks.getSessionMeta().cacheSummary ?? this.checkpoints.getCacheSummary())?.isWarm);
		this.showToast(isWarm ? `${toastMessage} · ! busts prompt cache` : toastMessage, isWarm ? 3500 : 2200);
	}

	toggleAllSkills(): void {
		const counts = this.extensions.getCounts();
		if (counts.totalSkills === 0) { this.showToast("No skills to toggle"); return; }
		const nextEnabled = !(counts.enabledSkills + (counts.modelDisabledSkills ?? 0) > 0);
		this.extensions.setAllSkills(nextEnabled);
		this.notifyPrefixMutation(`${nextEnabled ? "Enabled" : "Disabled"} all ${counts.totalSkills} skills (${this.getSkillScope() === "project" ? "Project" : "Global"})`, `${nextEnabled ? "enabled" : "disabled"} all skills`);
		this.tui.requestRender();
	}

	getFilteredExtensions(): FilteredExtensionItem[] {
		return getFilteredExtensions(this.extensions, this.s.extensionsTab, this.s.extFilter.value, this.getSkillSort());
	}

	toggleExtensionAt(index: number): void {
		const target = this.getFilteredExtensions()[index];
		if (!target) return;
		this.s.contextSnapshotDirty = true;
		if (this.s.extensionsTab === "skills") {
			const res = this.extensions.cycleSkill ? this.extensions.cycleSkill(target.id) : this.extensions.toggleSkill(target.id);
			this.notifyPrefixMutation(res.message, `toggled skill ${target.name}`);
		} else if (this.s.extensionsTab === "mcp") {
			const res = this.extensions.toggleMcpServer?.(target.id);
			if (res) this.notifyPrefixMutation(res.message, `toggled MCP server ${target.name}`);
		} else this.notifyPrefixMutation(this.extensions.togglePlugin(target.id).message, `toggled plugin ${target.name}`);
	}

	getQuickJumpMatches(): Checkpoint[] {
		const all = this.checkpoints.getFiltered("all");
		const q = this.s.quickJump.value.trim().toLowerCase();
		if (!q) return all.slice(0, 10);
		return all
			.map((c) => { const hit = fuzzyMatch(q, `${c.id} ${c.title} ${c.summary ?? ""} ${c.userPrompt}`.toLowerCase()); return hit.matches ? { c, score: hit.score } : null; })
			.filter((x): x is { c: Checkpoint; score: number } => x !== null)
			.sort((a, b) => a.score - b.score)
			.map((x) => x.c)
			.slice(0, 10);
	}

	getThreadPickerMatches(): ThreadNode[] {
		const all = this.getAllThreads().filter((n) => n.kind !== "project");
		const q = this.s.threadPicker.value.trim();
		if (!q) return [...all].sort((a, b) => (a.resolved !== b.resolved ? (a.resolved ? 1 : -1) : b.modifiedMs - a.modifiedMs));
		return all
			.map((node) => {
				const hit = fuzzyMatch(q, `${node.projectName ?? ""} ${node.name} ${node.kind} ${node.worktreeBranch ?? ""} ${node.model ?? ""} ${node.cwd} ${node.status} ${node.resolved ? "history resolved" : "active global"}`);
				return hit.matches ? { node, score: hit.score + (node.resolved ? 50 : 0) } : null;
			})
			.filter((x): x is { node: ThreadNode; score: number } => x !== null)
			.sort((a, b) => a.score - b.score)
			.map((x) => x.node);
	}

	moveForkCursor(delta: number): void {
		const forks = this.callbacks.getForkTree?.() ?? [];
		if (forks.length === 0) return;
		this.s.forkCursor = clampIndex(this.s.forkCursor + delta, forks.length);
		this.s.outputScroll = 0; this.s.transcriptCursor = 0;
	}

	scrollExtensionInspector(deltaRows: number): void {
		if (this.s.extensionsTab === "mcp") {
			const toolCount = this.getSelectedMcpServer()?.tools.length ?? 0;
			if (toolCount > 0) this.s.mcpToolCursor = clampIndex(this.s.mcpToolCursor + deltaRows, toolCount);
			return;
		}
		this.s.extInspectorScroll = Math.max(0, Math.min(this.s.lastExtInspectorMaxScroll, this.s.extInspectorScroll + deltaRows));
	}

	findCheckpointForToolToggle(checkpointId: string | undefined): Checkpoint | undefined {
		return checkpointId ? (this.s.lastPreviewCheckpoints?.find((c) => c.id === checkpointId) ?? this.checkpoints.getById(checkpointId)) : this.syncSelectedCheckpoint();
	}
	toggleToolExpandedById(checkpointId: string, toolIndex: number): boolean {
		const prevTool = this.s.lastPreviewCheckpoints?.find((c) => c.id === checkpointId)?.tools[toolIndex];
		if (prevTool) { prevTool.expanded = !prevTool.expanded; return true; }
		return this.checkpoints.toggleToolExpanded(checkpointId, toolIndex);
	}
	findToolHeaderLine(checkpointId: string, toolIndex: number): number {
		return this.s.lastTranscriptLines.findIndex((l) => l.checkpointId === checkpointId && l.toolIndex === toolIndex && l.toolToggleRow !== false);
	}
	findNearestToolLine(checkpointId: string, fromLine: number): number {
		let first = -1;
		for (let i = 0; i < this.s.lastTranscriptLines.length; i++) {
			const l = this.s.lastTranscriptLines[i]!;
			if (l.checkpointId !== checkpointId || l.toolIndex === undefined || l.toolToggleRow === false) continue;
			if (first < 0) first = i;
			if (i >= fromLine) return i;
		}
		return first;
	}

	handleInput(data: string): void { handleWorkspaceInput(this, data); }
	handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined { return handleWorkspaceMouse(this, event); }
	render(width: number): string[] { return renderWorkspace(this, width); }
}
