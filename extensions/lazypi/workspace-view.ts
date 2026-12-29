import type { Theme } from "@earendil-works/pi-coding-agent";
import {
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
	dimBackdropScreen,
	fillRow,
	formatRelativeAge,
	joinColumns,
	padRight,
	paint,
	paintSelectedRow,
	renderBoxPane,
} from "./ansi.ts";
import type { CheckpointStore } from "./checkpoints.ts";
import {
	CONTEXT_FILE_ITEM_PREFIX,
	type ContextTreemapItem,
	type ContextTreemapSnapshot,
	PARENT_DIR_ITEM_ID,
	buildContextActiveItems,
	buildContextTreemapSnapshot,
	formatPercent,
	formatTokenCount,
	renderContextTreemapViewport,
} from "./context-treemap.ts";
import {
	getActiveDiffCount,
	getAllChangedFiles,
	getCheckpointDiffFiles,
	renderDiffViewport,
} from "./diff-view.ts";
import type { ExtensionsManager } from "./extensions-manager.ts";
import {
	buildSkillDisplayRows,
	type FilteredExtensionItem,
	getFilteredExtensions,
	renderExtensionInspector,
	renderExtensionsPane,
} from "./extensions-pane.ts";
import type { FuzzyCommandEngine } from "./fuzzy-commands.ts";
import {
	CHECKPOINT_FILTERS,
	EXTENSIONS_TABS,
	OUTPUT_TABS,
	cycleItem,
	getResizeRepeats,
	getVerticalScrollCounts,
	isResizeGrowKey,
	isResizeShrinkKey,
} from "./key-match.ts";
import { TranscriptMarkdownRenderer } from "./markdown.ts";
import {
	type ActiveSubmenuBounds,
	compositeAutocompletePopup,
	compositeForkModal,
	compositeHelpModal,
	compositePiSubmenuModal,
	compositeQuickJumpModal,
	compositeThreadPickerModal,
} from "./modals.ts";
import type {
	BtwAskFn,
	BtwContextSnapshotInput,
	BtwCopyFn,
	BtwPromoteFn,
} from "./btw-overlay.ts";
import type { InPlacePresetManager, PresetSessionAdapter } from "./preset-apply.ts";
import { PresetsModalController, type PresetsModalDeps } from "./presets-modal.ts";
import type { ProviderQuotaSnapshot } from "./quota-tracker.ts";
import { formatActiveFiveHourQuotaBar } from "./quota-view.ts";
import { applyDiffRowBg, resolveDiffHighlightBg } from "./raw-highlight.ts";
import type {
	RemoteHerdrModalCallbacks,
	RemoteHostSnapshot,
} from "./remote-herdr.ts";
import type { WorkflowsModalOptions } from "./workflows-view.ts";
import { TaskboardHub } from "./taskboard-hub.ts";
import { SubagentPresetStore } from "./presets-store.ts";
import {
	type PanelContentRect,
	type PanelSelectionState,
	applyPanelSelectionHighlight,
	clampToPanelRect,
	extractPanelSelectionText,
	findPanelRectAt,
	getNormalizedSelection,
} from "./mouse.ts";
import {
	STREAM_WAVE_POSITIONS,
	extractBracketedPasteText,
	extractPrintableInput,
	findPrevWordBoundary,
	isKittyKeyRelease,
	prevCodePointIndex,
	PromptInput,
	type PromptSubmitEvent,
} from "./prompt-input.ts";
import { getGlyphs, isWindowsTerminal } from "./terminal.ts";
import {
	countThreadAttention,
	findAttentionThread,
	findNextThread,
	findParentThread,
	formatDisplayDir,
	fuzzyFindDirectories,
	getVisibleThreadNodes,
	normalizeCollapseKey,
	normalizeThreadFilter,
	normalizeThreadPath,
	resolveCurrentProjectRoot,
	type ThreadUiSyncState,
} from "./threads.ts";
import {
	type TranscriptAnchor,
	type TranscriptLine,
	TranscriptSectionCache,
	buildThinkingLines,
	buildToolsLines,
	formatRawCheckpointText,
} from "./transcript-renderer.ts";
import type {
	Checkpoint,
	CheckpointFilter,
	DiffScope,
	ExtensionsTab,
	FileDiffRecord,
	ForkTreeNode,
	GitSummary,
	HitRegion,
	InputFocus,
	OutputTab,
	PaneId,
	PresetModelOption,
	PromptCacheSummary,
	SkillConfigScope,
	SkillSortMode,
	ThreadFilter,
	ThreadNode,
} from "./types.ts";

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
	onLayoutResize?(ratios: {
		sidebarWidthRatio: number;
		threadsWidthRatio?: number;
		diffFilesWidthRatio: number;
	}): void;
	onPinCheckpoint(id: string, pinned: boolean): void;
	onForkCheckpoint?(checkpointId: string, name: string, options?: { worktree?: boolean }): void;
	onCreateThread?(name: string, options?: { worktree?: boolean; cwd?: string }): void;
	getForkTree?(): readonly ForkTreeNode[];
	getForkPreviewCheckpoints?(sessionPath: string, modifiedMs: number): readonly Checkpoint[];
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
	getContextSnapshot?(
		targetCheckpoint?: Checkpoint,
		forkCheckpoints?: readonly Checkpoint[],
	): ContextTreemapSnapshot;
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
	onJumpToEmacs?: (args?: string) => void | Promise<void>;
	onOpenEmacsStatus?: (args?: string) => void | Promise<void>;
	getQuotaSnapshots?: () => readonly ProviderQuotaSnapshot[];
	onRefreshQuota?: () => void | Promise<void>;
	getRemoteSnapshots?: () => RemoteHostSnapshot[];
	onRefreshRemote?: RemoteHerdrModalCallbacks["onRefresh"];
	onAttachRemote?: RemoteHerdrModalCallbacks["onAttach"];
	onSpawnRemote?: RemoteHerdrModalCallbacks["onSpawn"];
	onSteerRemote?: RemoteHerdrModalCallbacks["onSteer"];
	onToggleRemoteHost?: RemoteHerdrModalCallbacks["onToggleHost"];
	orgAgendaFiles?: string[];
	workflowsOptions?: WorkflowsModalOptions;
	onWorkflowsOpened?: () => void;
	onWorkflowsCommand?: (args: string) => void | Promise<void>;
	getSessionMeta(): {
		cwd?: string;
		cwdLabel: string;
		modelProvider?: string;
		modelLabel: string;
		thinkingLevel: string;
		contextLabel: string;
		contextPercent?: number;
		contextTokens?: number;
		contextWindow?: number;
		costLabel: string;
		streaming: boolean;
		agentStreaming?: boolean;
		bashRunning?: boolean;
		awaitingUserAnswer?: boolean;
		askUserHeaders?: string[];
		askUserCount?: number;
		cacheSummary?: PromptCacheSummary;
		git: GitSummary;
	};
}

type SessionMeta = ReturnType<WorkspaceCallbacks["getSessionMeta"]>;

function parseCompactUnitNumber(rawNum: string, unit: string): number {
	const base = Number.parseFloat(rawNum);
	if (!Number.isFinite(base)) return NaN;
	const u = unit.toLowerCase();
	if (u === "m") return base * 1_000_000;
	if (u === "k") return base * 1_000;
	return base;
}

/**
 * Resolves context fill percentage (0..100) from structured SessionMeta fields
 * or falls back cleanly to parsing `contextLabel` (e.g. `"ctx 38%"`, `"10k/1m"`).
 */
export function parseContextPercentFromMeta(meta: {
	contextPercent?: number;
	contextTokens?: number;
	contextWindow?: number;
	contextLabel?: string;
}): number | undefined {
	if (typeof meta.contextPercent === "number" && Number.isFinite(meta.contextPercent)) {
		return Math.max(0, Math.min(100, meta.contextPercent));
	}
	if (
		typeof meta.contextTokens === "number" &&
		typeof meta.contextWindow === "number" &&
		Number.isFinite(meta.contextTokens) &&
		Number.isFinite(meta.contextWindow) &&
		meta.contextWindow > 0
	) {
		return Math.max(0, Math.min(100, (meta.contextTokens / meta.contextWindow) * 100));
	}
	const label = meta.contextLabel?.trim() ?? "";
	if (!label) return undefined;
	const pctMatch = /(\d+(?:\.\d+)?)\s*%/.exec(label);
	if (pctMatch?.[1]) {
		const v = Number.parseFloat(pctMatch[1]);
		if (Number.isFinite(v)) return Math.max(0, Math.min(100, v));
	}
	const ratioMatch = /(\d+(?:\.\d+)?)\s*([km]?)\s*\/\s*(\d+(?:\.\d+)?)\s*([km]?)/i.exec(label);
	if (ratioMatch?.[1] && ratioMatch[3]) {
		const used = parseCompactUnitNumber(ratioMatch[1], ratioMatch[2] ?? "");
		const total = parseCompactUnitNumber(ratioMatch[3], ratioMatch[4] ?? "");
		if (Number.isFinite(used) && Number.isFinite(total) && total > 0) {
			return Math.max(0, Math.min(100, (used / total) * 100));
		}
	}
	return undefined;
}

/**
 * Renders a compact visual context fill bar (e.g. `██░░░░░░ 25%` or `░░░░░░░░ 0%`)
 * color-coded amber/yellow (<85%) and red (>=85%), adapting cleanly to Unicode / WT / ASCII.
 */
export function renderContextFillBar(
	percent: number | undefined,
	barWidth = 8,
	padPercent = false,
): string {
	const g = getGlyphs();
	const isAscii = g.waveOn === "#";
	const fillChar = isAscii ? "#" : "█";
	const emptyChar = isAscii ? "-" : "░";
	const tinyChar = g.barTiny;
	const w = Math.max(4, barWidth);

	if (percent === undefined || !Number.isFinite(percent)) {
		const dash = padPercent ? "—   " : "—";
		return `${paint(emptyChar.repeat(w), PALETTE.border)} ${paint(dash, PALETTE.inkMuted)}`;
	}
	const clamped = Math.max(0, Math.min(100, percent));
	const fillColor = clamped >= 85 ? PALETTE.danger : PALETTE.accent;
	const filledCells = Math.round((clamped / 100) * w);
	let bar: string;
	if (filledCells > 0) {
		const n = Math.min(w, filledCells);
		bar = `${paint(fillChar.repeat(n), fillColor)}${n < w ? paint(emptyChar.repeat(w - n), PALETTE.border) : ""}`;
	} else if (clamped > 0 && w >= 2) {
		bar = `${paint(tinyChar, fillColor)}${paint(emptyChar.repeat(w - 1), PALETTE.border)}`;
	} else {
		bar = paint(emptyChar.repeat(w), PALETTE.border);
	}
	const pctColor = clamped >= 85 ? PALETTE.danger : PALETTE.accent;
	const pctStr = padPercent ? `${Math.round(clamped)}%`.padEnd(4, " ") : `${Math.round(clamped)}%`;
	return `${bar} ${paint(pctStr, pctColor)}`;
}

const THREAD_FILTERS: readonly ThreadFilter[] = ["global", "project", "history"];

export class LazyPiWorkspaceView implements Component, Focusable {
	focused = true;

	private readonly tui: TUI;
	private readonly checkpoints: CheckpointStore;
	private readonly extensions: ExtensionsManager;
	private readonly fuzzy: FuzzyCommandEngine;
	private readonly callbacks: WorkspaceCallbacks;
	private readonly markdown: TranscriptMarkdownRenderer;
	private readonly transcriptCache = new TranscriptSectionCache();
	private readonly forkPreviewCache = new TranscriptSectionCache();
	private lastForkPreviewKey = "";
	readonly prompt: PromptInput;
	readonly presetsModal: PresetsModalController;
	readonly taskboardHub: TaskboardHub;

	private activeFocus: InputFocus = "checkpoints";
	private lastWorkspacePane: PaneId = "checkpoints";
	private zenMode: boolean;
	private autoRecallThread: boolean;
	private readonly subagentMode: boolean;
	private readonly subagentLabel: string | undefined;
	private ckptFilter: CheckpointFilter = "all";
	private selectedCheckpointId: string | undefined;
	private followLive = true;

	private extensionsCollapsed: boolean;
	private extensionsTab: ExtensionsTab;
	private extCursor = 0;
	private extScroll = 0;
	private collapsedSkillGroups: Set<string>;
	private selectedSkillGroup: string | undefined;
	private extFilterMode = false;
	private extFilterQuery = "";
	private extInspectorFocused = false;
	private extInspectorScroll = 0;
	private mcpToolCursor = 0;
	private lastExtInspectorMaxScroll = 0;
	private lastExtInspectorViewportHeight = 20;
	private lastExtInspectorSkillKey = "";
	private skillContentCache = new Map<string, string>();

	private outputTab: OutputTab = "transcript";
	private outputScroll = 0;
	private transcriptCursor = 0;
	private lastOutputMaxScroll = 0;
	private lastOutputTotalLines = 0;
	private lastOutputViewportHeight = 20;
	private transcriptAnchors: TranscriptAnchor[] = [];
	private lastTranscriptLines: TranscriptLine[] = [];
	private lastPreviewCheckpoints: readonly Checkpoint[] | undefined;
	private pendingJumpToCheckpointId: string | undefined;
	private diffScope: DiffScope = "checkpoint";
	private diffSubFocus: "files" | "diff" = "files";
	private diffFileIdx = 0;
	private diffListScroll = 0;
	private diffListBounds:
		| { startX: number; endX: number; startY: number; endY: number }
		| undefined;
	private sidebarWidthRatio: number;
	private threadsWidthRatio: number;
	private diffFilesWidthRatio: number;
	private ckptScroll = 0;
	private forkCursor = 0;
	private forkScroll = 0;

	private quickJumpOpen = false;
	private quickJumpQuery = "";
	private quickJumpIdx = 0;
	private forkModalOpen = false;
	private forkModalMode: "create" | "rename" | "new-thread" = "create";
	private forkModalCheckpointId: string | undefined;
	private forkRenameTargetPath: string | undefined;
	private forkRenameLabel: string | undefined;
	private forkRenameIsCurrent = false;
	private forkRenameIsThread = false;
	private forkModalWorktree = false;
	private forkNameInput = "";
	private forkDirInput = "";
	private forkModalField: "name" | "dir" | "mode" = "name";
	private forkDirMatches: string[] = [];
	private forkDirMatchIdx = 0;
	private threadFilter: ThreadFilter = "global";
	private lastActiveThreadFilter: "global" | "project" = "global";
	private threadCursor = 0;
	private threadScroll = 0;
	private lastThreadsViewportHeight = 10;
	private selectedThreadPath: string | undefined;
	private collapsedThreadPaths = new Set<string>();
	private lastVisitedThreadPath: string | undefined;
	private threadPickerOpen = false;
	private threadPickerQuery = "";
	private threadPickerIdx = 0;
	private preGState:
		| {
			at: number;
			focus: InputFocus;
			outputScroll: number;
			transcriptCursor: number;
			followLive: boolean;
			selectedCheckpointId: string | undefined;
			pendingJumpToCheckpointId: string | undefined;
			ckptScroll: number;
			forkCursor: number;
			forkScroll: number;
			threadCursor: number;
			threadScroll: number;
			selectedThreadPath: string | undefined;
			extCursor: number;
			extScroll: number;
			extInspectorScroll: number;
			mcpToolCursor: number;
			contextSelectedIdx: number;
			diffFileIdx: number;
			diffListScroll: number;
		}
		| undefined;
	private helpOpen = false;
	private helpScroll = 0;
	private lastHelpMaxScroll = 0;
	private wasSubmenuOpen = false;
	private dockedOverlayHeight = 0;
	private activeSubmenuModal: ActiveSubmenuBounds | undefined;

	private contextDrillPath: string[] = [];
	private contextSelectedIdx = 0;
	private contextShowWindowFree = true;
	private lastContextItems: ContextTreemapItem[] = [];
	private cachedContextSnapshot: ContextTreemapSnapshot | undefined;
	private cachedContextSnapshotKey = "";
	private contextSnapshotDirty = true;

	private toastMessage = "";
	private toastLevel: "info" | "warning" | "error" = "info";
	private toastUntil = 0;
	private toastTimer: ReturnType<typeof setTimeout> | undefined;
	private streamSpinnerFrame = 0;
	private streamAnimTimer: ReturnType<typeof setInterval> | undefined;
	private cursorBlinkVisible = true;
	private cursorBlinkTimer: ReturnType<typeof setInterval> | undefined;
	private lastCtrlCAt = 0;

	private hitRegions: HitRegion[] = [];
	private panelRects: PanelContentRect[] = [];
	private readonly theme?: Theme;
	private lastRenderedScreen: string[] = [];
	private panelSelection: PanelSelectionState | undefined;
	private layoutMeta = {
		width: 120,
		height: 36,
		narrow: false,
		leftWidth: 38,
		threadsWidth: 0,
		midStartX: 0,
		midWidth: 38,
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
		presets?: SubagentPresetStore;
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
	}) {
		this.tui = options.tui;
		this.theme = options.theme;
		this.checkpoints = options.checkpoints;
		this.extensions = options.extensions;
		this.fuzzy = options.fuzzy;
		this.callbacks = options.callbacks;
		this.markdown = new TranscriptMarkdownRenderer(options.theme);
		this.prompt = new PromptInput(options.fuzzy);
		const presetStore =
			options.presets ??
			new SubagentPresetStore({ cwd: options.callbacks.getSessionMeta().cwd ?? "" });
		this.presetsModal = new PresetsModalController({
			store: presetStore,
			markdown: this.markdown,
			skillContentCache: this.skillContentCache,
			getAvailableModels: () => this.callbacks.getAvailableModels?.() ?? [],
			getAvailableSkills: () =>
				this.extensions.getSkills().map((s) => ({
					name: s.name,
					description: s.description,
					filePath: s.filePath,
					group: s.group,
					groupColor: s.groupColor,
					enabled: s.enabled,
					state: s.state,
				})),
			getAvailableTools: () => this.callbacks.getAvailableTools?.() ?? [],
			getAvailableMcpServers: () =>
				this.extensions.getMcpServers().map((s) => ({
					name: s.name,
					description: s.description,
					enabled: s.enabled,
					connected: s.connected,
					tools: s.tools.map((t) => ({ name: t.name, fullName: t.fullName })),
				})),
			getCollapsedSkillGroups: () => this.collapsedSkillGroups,
			onCollapsedSkillGroupsChange: (groups) => {
				this.collapsedSkillGroups = new Set(groups);
				this.persistCollapsedSkillGroups();
			},
			onPresetsChanged: () => {
				this.prompt.refreshSuggestions();
			},
			showToast: (msg, level) => this.showToast(msg, 3500, level),
			getCurrentSessionState: this.callbacks.getCurrentSessionState,
			getAppliedPresetName: this.callbacks.getAppliedPresetName,
			onApplyPresetInPlace: this.callbacks.onApplyPresetInPlace,
			onRevertAppliedPreset: this.callbacks.onRevertAppliedPreset,
		});
		const initialCwd = options.callbacks.getSessionMeta().cwd ?? "";
		this.taskboardHub = new TaskboardHub({
			onRequestRender: () => this.tui.requestRender(),
			onSubmitPrompt: (promptText) => {
				this.callbacks.onSubmitPrompt({
					kind: "prompt",
					raw: promptText,
					text: promptText,
				});
			},
			onStatusMessage: (msg) => this.showToast(msg),
			onHandoff: this.callbacks.onHandoffTrigger
				? (args) => this.callbacks.onHandoffTrigger?.(args)
				: undefined,
			onEmacs:
				this.callbacks.onJumpToEmacs || this.callbacks.onOpenEmacsStatus
					? (args) =>
							args
								? this.callbacks.onJumpToEmacs?.(args)
								: (this.callbacks.onOpenEmacsStatus ?? this.callbacks.onJumpToEmacs)?.(args)
					: undefined,
			onPresets: (args) => this.openPresetsModal(args),
			onCreatePreset: (prefillName, onCreated) => this.openCreatePresetModal(prefillName, onCreated),
			isNavMode: () =>
				this.activeFocus !== "prompt" &&
				!this.presetsModal.isOpen() &&
				!this.forkModalOpen &&
				!this.threadPickerOpen &&
				!this.quickJumpOpen &&
				!this.helpOpen,
			getTheme: () => this.theme,
			isDiffFocused: () =>
				this.outputTab === "diff" && (this.activeFocus === "output" || this.zenMode),
			getDiffFiles: () => this.getActiveDiffFilesForReview(),
			getSelectedDiffFile: () => {
				const files = this.getActiveDiffFilesForReview();
				return files[this.diffFileIdx]?.path ?? this.diffFileIdx;
			},
			getDiffScopeInfo: () => {
				const meta = this.callbacks.getSessionMeta();
				const selectedCkpt = this.checkpoints.getById(this.selectedCheckpointId);
				const allFiles = getAllChangedFiles(this.checkpoints, meta.git, meta.cwd);
				const ckptFiles = getCheckpointDiffFiles(selectedCkpt, meta.cwd, meta.git);
				const effectiveScope: DiffScope =
					this.diffScope === "checkpoint" && selectedCkpt ? "checkpoint" : "all";
				return {
					scope: effectiveScope,
					checkpointLabel: selectedCkpt?.id,
					checkpointCount: ckptFiles.length,
					allCount: allFiles.length,
				};
			},
			onToggleDiffScope: (targetScope) => {
				const selectedCkpt = this.checkpoints.getById(this.selectedCheckpointId);
				if (targetScope) {
					this.diffScope = targetScope === "checkpoint" && !selectedCkpt ? "all" : targetScope;
				} else if (selectedCkpt) {
					this.diffScope = this.diffScope === "all" ? "checkpoint" : "all";
				} else {
					this.diffScope = "all";
				}
				this.diffFileIdx = 0;
				this.diffListScroll = 0;
				this.outputScroll = 0;
				return this.getActiveDiffFilesForReview();
			},
			getBtwContext: () =>
				this.callbacks.getBtwContext?.() ?? { cwd: this.callbacks.getSessionMeta().cwd },
			btwAskFn: this.callbacks.onBtwAsk,
			btwCopyFn:
				this.callbacks.onBtwCopy ??
				(this.callbacks.onCopyText
					? async (txt) => {
							await this.callbacks.onCopyText?.(txt);
						}
					: undefined),
			btwPromoteToForkFn: this.callbacks.onBtwPromote,
			btwOnClear: this.callbacks.onBtwClear,
			orgKanbanOptions: {
				cwd: initialCwd,
				files: this.callbacks.orgAgendaFiles,
			},
			workflowsOptions: this.callbacks.workflowsOptions,
			onWorkflowsOpened: this.callbacks.onWorkflowsOpened,
			onWorkflowsCommand: this.callbacks.onWorkflowsCommand,
			quotaOptions: {
				onRefresh: this.callbacks.onRefreshQuota
					? () => {
							void this.callbacks.onRefreshQuota?.();
						}
					: undefined,
			},
			getQuotaSnapshots: this.callbacks.getQuotaSnapshots,
			getRemoteSnapshots: this.callbacks.getRemoteSnapshots,
			remoteCallbacks: {
				onRefresh: this.callbacks.onRefreshRemote,
				onAttach: this.callbacks.onAttachRemote,
				onSpawn: this.callbacks.onSpawnRemote,
				onSteer: this.callbacks.onSteerRemote,
				onToggleHost: this.callbacks.onToggleRemoteHost,
			},
			presetApplyManager: this.callbacks.presetApplyManager,
			onPresetPrefixMutated: (reason) => this.callbacks.onPrefixMutated?.(reason),
			getPresetAdapter: this.callbacks.getPresetSessionAdapter,
			getPresets: () => presetStore.getAll(),
			getAvailableModels: () => this.callbacks.getAvailableModels?.() ?? [],
		});
		this.subagentMode = options.subagentMode ?? false;
		this.subagentLabel = options.subagentLabel?.trim() || undefined;
		this.zenMode = options.zenMode ?? this.subagentMode;
		this.autoRecallThread = options.autoRecallThread ?? options.fuzzy?.isAutoRecallEnabled?.() ?? false;
		if (this.zenMode) {
			this.activeFocus = "output";
			this.lastWorkspacePane = "output";
		}
		this.extensionsCollapsed = options.extensionsCollapsed ?? false;
		this.extensionsTab = options.extensionsTab ?? "skills";
		this.collapsedSkillGroups = new Set(options.collapsedSkillGroups ?? []);
		this.selectedCheckpointId = options.selectedCheckpointId;
		this.outputTab = options.outputTab ?? "transcript";
		this.sidebarWidthRatio =
			typeof options.sidebarWidthRatio === "number" && Number.isFinite(options.sidebarWidthRatio)
				? Math.max(0.18, Math.min(0.62, options.sidebarWidthRatio))
				: 0.3;
		this.threadsWidthRatio =
			typeof options.threadsWidthRatio === "number" && Number.isFinite(options.threadsWidthRatio)
				? Math.max(0.14, Math.min(0.38, options.threadsWidthRatio))
				: 0.23;
		this.diffFilesWidthRatio =
			typeof options.diffFilesWidthRatio === "number" &&
			Number.isFinite(options.diffFilesWidthRatio)
				? Math.max(0.18, Math.min(0.65, options.diffFilesWidthRatio))
				: 0.34;
		if (options.selectedCheckpointId) {
			this.pendingJumpToCheckpointId = options.selectedCheckpointId;
		}
	}

	invalidate(): void {
		this.transcriptCache.clear();
		this.contextSnapshotDirty = true;
	}

	dispose(): void {
		if (this.toastTimer) {
			clearTimeout(this.toastTimer);
			this.toastTimer = undefined;
		}
		if (this.streamAnimTimer) {
			clearInterval(this.streamAnimTimer);
			this.streamAnimTimer = undefined;
		}
		if (this.cursorBlinkTimer) {
			clearInterval(this.cursorBlinkTimer);
			this.cursorBlinkTimer = undefined;
		}
		this.taskboardHub.dispose();
		this.transcriptCache.clear();
		this.skillContentCache.clear();
	}

	private syncStreamAnimation(active: boolean): void {
		if (active) {
			if (!this.streamAnimTimer) {
				this.streamAnimTimer = setInterval(() => {
					this.streamSpinnerFrame =
						(this.streamSpinnerFrame + 1) % STREAM_WAVE_POSITIONS.length;
					this.tui.requestRender();
				}, 100);
				this.streamAnimTimer.unref?.();
			}
		} else if (this.streamAnimTimer) {
			clearInterval(this.streamAnimTimer);
			this.streamAnimTimer = undefined;
			this.streamSpinnerFrame = 0;
		}
	}

	private syncCursorBlink(active: boolean): void {
		if (active) {
			if (!this.cursorBlinkTimer) {
				this.cursorBlinkVisible = true;
				this.cursorBlinkTimer = setInterval(() => {
					this.cursorBlinkVisible = !this.cursorBlinkVisible;
					this.tui.requestRender();
				}, 530);
				this.cursorBlinkTimer.unref?.();
			}
		} else if (this.cursorBlinkTimer) {
			clearInterval(this.cursorBlinkTimer);
			this.cursorBlinkTimer = undefined;
			this.cursorBlinkVisible = true;
		}
	}

	private resetCursorBlink(): void {
		this.cursorBlinkVisible = true;
		if (this.cursorBlinkTimer) {
			clearInterval(this.cursorBlinkTimer);
			this.cursorBlinkTimer = undefined;
			this.syncCursorBlink(true);
		}
	}

	private copyTextWithToast(text: string): void {
		if (!text) return;
		const lineCount = text.split("\n").length;
		const summary =
			lineCount > 1
				? `Copied ${lineCount} lines (${text.length} chars)`
				: `Copied ${text.length} chars`;
		if (!this.callbacks.onCopyText) {
			this.showToast(summary, 2200);
			return;
		}
		void Promise.resolve(this.callbacks.onCopyText(text))
			.then((ok) => {
				this.showToast(ok === false ? "Clipboard unavailable" : summary, 2200);
			})
			.catch(() => {
				this.showToast("Clipboard unavailable", 2200);
			});
	}

	private yankActiveContent(): void {
		if (this.panelSelection) {
			const selected = extractPanelSelectionText(this.lastRenderedScreen, this.panelSelection);
			if (selected) {
				this.copyTextWithToast(selected);
				return;
			}
		}
		const ckpt = this.syncSelectedCheckpoint();
		if (this.outputTab === "diff") {
			const meta = this.callbacks.getSessionMeta();
			const files = this.getActiveDiffFiles(ckpt, meta);
			const file = files[this.diffFileIdx];
			if (file) {
				const text = file.lines.map((l) => l.text).join("\n").trim();
				if (text) {
					this.copyTextWithToast(text);
					return;
				}
			}
		} else if (this.outputTab === "context") {
			const snap = this.getContextSnapshot();
			const lines = [
				`Context: ${formatTokenCount(snap.usedTokens)} / ${formatTokenCount(snap.contextWindow)} (${formatPercent(snap.usedTokens, snap.contextWindow)})`,
				...snap.categories.map(
					(cat) =>
						`- ${cat.label}: ${formatTokenCount(cat.tokens)} (${formatPercent(cat.tokens, snap.usedTokens)})`,
				),
			];
			this.copyTextWithToast(lines.join("\n"));
			return;
		} else if (this.outputTab === "raw" && ckpt) {
			this.copyTextWithToast(formatRawCheckpointText(ckpt));
			return;
		} else if (this.outputTab === "thinking" && ckpt?.thinkingText) {
			this.copyTextWithToast(ckpt.thinkingText);
			return;
		} else if (ckpt?.userBash?.output) {
			this.copyTextWithToast(ckpt.userBash.output);
			return;
		} else if (ckpt?.assistantText) {
			this.copyTextWithToast(ckpt.assistantText);
			return;
		}
		this.showToast("Nothing to copy", 1500);
	}

	showToast(
		message: string,
		durationMs = 3500,
		level: "info" | "warning" | "error" = "info",
	): void {
		this.toastMessage = message;
		this.toastLevel = level;
		this.toastUntil = Date.now() + durationMs;
		if (this.toastTimer) {
			clearTimeout(this.toastTimer);
		}
		this.toastTimer = setTimeout(() => {
			this.toastTimer = undefined;
			if (Date.now() >= this.toastUntil) {
				this.toastMessage = "";
				this.toastLevel = "info";
				this.tui.requestRender();
			}
		}, durationMs + 20);
		this.toastTimer.unref?.();
		this.tui.requestRender();
	}

	getSelectedCheckpointId(): string | undefined {
		this.syncSelectedCheckpoint();
		return this.selectedCheckpointId;
	}

	getActiveFocus(): InputFocus {
		return this.activeFocus;
	}

	getOutputTab(): OutputTab {
		return this.outputTab;
	}

	getContextDrillPath(): readonly string[] {
		return this.contextDrillPath;
	}

	getContextSelectedIndex(): number {
		return this.contextSelectedIdx;
	}

	isContextWindowMode(): boolean {
		return this.contextShowWindowFree;
	}

	isForkModalOpen(): boolean {
		return this.forkModalOpen;
	}

	getCheckpointFilter(): CheckpointFilter {
		return this.ckptFilter;
	}

	getForkCursor(): number {
		return this.forkCursor;
	}

	selectCheckpointFilter(filter: CheckpointFilter): void {
		this.ckptFilter = filter;
		if (filter === "forks") {
			this.callbacks.onRefreshForks?.();
			const forks = this.callbacks.getForkTree?.() ?? [];
			const curIdx = forks.findIndex((f) => f.isCurrent);
			if (curIdx >= 0) this.forkCursor = curIdx;
			else this.forkCursor = Math.max(0, Math.min(this.forkCursor, Math.max(0, forks.length - 1)));
		} else {
			const nextFiltered = this.checkpoints.getFiltered(filter);
			if (nextFiltered[0]) this.selectCheckpointById(nextFiltered[0].id);
		}
		this.tui.requestRender();
	}

	openForkModal(checkpointId?: string, worktree = false): void {
		const target = checkpointId
			? this.checkpoints.getById(checkpointId)
			: this.syncSelectedCheckpoint();
		if (!target) {
			this.showToast("No checkpoint selected to fork");
			return;
		}
		this.forkModalMode = "create";
		this.forkModalWorktree = worktree;
		this.forkModalField = "name";
		this.forkModalCheckpointId = target.id;
		this.forkRenameTargetPath = undefined;
		this.forkRenameLabel = undefined;
		this.forkNameInput = "";
		this.forkDirInput = "";
		this.forkDirMatches = [];
		this.forkDirMatchIdx = 0;
		this.forkModalOpen = true;
		this.quickJumpOpen = false;
		this.threadPickerOpen = false;
		this.helpOpen = false;
		this.presetsModal.close();
		this.tui.requestRender();
	}

	private refreshForkDirMatches(): void {
		const fallbackCwd = this.callbacks.getSessionMeta().cwd || process.cwd();
		const extraDirs: string[] = [];
		for (const t of this.getAllThreads()) {
			if (t.cwd) extraDirs.push(t.cwd);
			if (t.worktreePath) extraDirs.push(t.worktreePath);
		}
		this.forkDirMatches = fuzzyFindDirectories(this.forkDirInput, fallbackCwd, {
			extraDirs,
			limit: 8,
		});
		this.forkDirMatchIdx = 0;
	}

	openNewThreadModal(worktree = false, explicitCwd?: string): void {
		const rawCwd = explicitCwd || this.callbacks.getSessionMeta().cwd || process.cwd();
		this.forkModalMode = "new-thread";
		this.forkModalWorktree = worktree;
		this.forkModalField = "name";
		this.forkModalCheckpointId = undefined;
		this.forkRenameTargetPath = undefined;
		this.forkRenameLabel = undefined;
		this.forkNameInput = "";
		this.forkDirInput = formatDisplayDir(rawCwd);
		this.refreshForkDirMatches();
		this.forkModalOpen = true;
		this.quickJumpOpen = false;
		this.threadPickerOpen = false;
		this.helpOpen = false;
		this.presetsModal.close();
		this.tui.requestRender();
	}

	getThreadFilter(): ThreadFilter {
		return this.threadFilter;
	}

	exportThreadUiSync(targetSessionPath?: string): ThreadUiSyncState {
		const cur = this.getCurrentThreadNode();
		return {
			lastVisitedPath: cur?.sessionPath,
			targetSessionPath: targetSessionPath ? normalizeThreadPath(targetSessionPath) : undefined,
			activeFocus: this.activeFocus === "session" ? "output" : this.activeFocus,
			threadFilter: this.threadFilter,
			collapsedPaths: Array.from(this.collapsedThreadPaths),
			sidebarWidthRatio: this.sidebarWidthRatio,
			threadsWidthRatio: this.threadsWidthRatio,
			zenMode: this.zenMode,
			handedOffAt: Date.now(),
		};
	}

	applyThreadUiSync(
		sync: ThreadUiSyncState,
		currentSessionPath?: string,
		currentPaneId?: string,
	): boolean {
		const curRaw = currentSessionPath || this.getCurrentThreadNode()?.sessionPath;
		const curNorm = normalizeThreadPath(curRaw) || curRaw;
		const targetNorm = normalizeThreadPath(sync.targetSessionPath) || sync.targetSessionPath;
		const lastVisitedNorm = normalizeThreadPath(sync.lastVisitedPath) || sync.lastVisitedPath;
		const curPane = currentPaneId?.trim();
		if (sync.lastVisitedPath && lastVisitedNorm !== curNorm) {
			this.lastVisitedThreadPath = sync.lastVisitedPath;
		}
		if (Array.isArray(sync.collapsedPaths)) {
			this.collapsedThreadPaths = new Set(
				sync.collapsedPaths.map((p) => normalizeCollapseKey(p)).filter(Boolean),
			);
		}
		if (sync.threadFilter) {
			this.threadFilter = normalizeThreadFilter(sync.threadFilter);
			if (this.threadFilter !== "history") this.lastActiveThreadFilter = this.threadFilter;
		}
		if (typeof sync.sidebarWidthRatio === "number" && Number.isFinite(sync.sidebarWidthRatio)) {
			this.sidebarWidthRatio = Math.max(0.16, Math.min(0.62, sync.sidebarWidthRatio));
		}
		if (typeof sync.threadsWidthRatio === "number" && Number.isFinite(sync.threadsWidthRatio)) {
			this.threadsWidthRatio = Math.max(0.14, Math.min(0.38, sync.threadsWidthRatio));
		}
		const fresh = Date.now() - sync.handedOffAt < 15_000;
		const matchesSession = Boolean(curNorm) && Boolean(targetNorm) && targetNorm === curNorm;
		const matchesPane = Boolean(curPane) && Boolean(sync.targetPaneId) && sync.targetPaneId === curPane;
		const isTargetedHere = fresh && (matchesSession || matchesPane);
		if (isTargetedHere) {
			let effectiveFocus = sync.activeFocus;
			if (effectiveFocus === "session" && sync.sourceAction !== "focus-threads") {
				const all = this.getAllThreads();
				const curNode = all.find(
					(n) => normalizeThreadPath(n.sessionPath) === curNorm || n.isCurrent,
				);
				const senderNode = lastVisitedNorm
					? all.find(
							(n) =>
								n.sessionPath === sync.lastVisitedPath ||
								normalizeThreadPath(n.sessionPath) === lastVisitedNorm,
						)
					: undefined;
				const fromSiblingInSameTab =
					Boolean(curNode?.tabId) &&
					Boolean(senderNode?.tabId) &&
					curNode!.tabId === senderNode!.tabId;
				if (sync.sourceAction === "activate" || (sync.lastVisitedPath && !fromSiblingInSameTab)) {
					effectiveFocus = "output";
				}
			}
			if (effectiveFocus === "session" && this.zenMode) {
				this.zenMode = false;
			}
			if (effectiveFocus && effectiveFocus !== "prompt") {
				this.activeFocus = effectiveFocus;
				this.lastWorkspacePane = effectiveFocus;
				if (effectiveFocus !== "extensions") this.extInspectorFocused = false;
			}
			const visible = this.getVisibleThreads();
			const selfIdx = visible.findIndex(
				(n) => normalizeThreadPath(n.sessionPath) === curNorm || n.isCurrent,
			);
			if (selfIdx >= 0) {
				this.threadCursor = selfIdx;
				this.selectedThreadPath = visible[selfIdx]?.sessionPath;
			}
		}
		this.tui.requestRender();
		return isTargetedHere;
	}

	isThreadPickerOpen(): boolean {
		return this.threadPickerOpen;
	}

	isForkModalWorktree(): boolean {
		return this.forkModalWorktree;
	}

	openPresetsModal(initialArg?: string): void {
		this.forkModalOpen = false;
		this.quickJumpOpen = false;
		this.helpOpen = false;
		this.presetsModal.open(initialArg);
		this.tui.requestRender();
	}

	openCreatePresetModal(prefillName?: string, onCreated?: (presetName: string) => void): void {
		this.forkModalOpen = false;
		this.quickJumpOpen = false;
		this.helpOpen = false;
		this.presetsModal.openForCreate(prefillName, {
			onSaved: (preset) => {
				this.taskboardHub.workflowsModal.setPresets(this.presets.getAll());
				onCreated?.(preset.name);
				this.tui.requestRender();
			},
			onCancel: () => {
				this.tui.requestRender();
			},
		});
		this.tui.requestRender();
	}

	isPresetsModalOpen(): boolean {
		return this.presetsModal.isOpen();
	}

	private closeLegacyModalsForTaskboard(): void {
		this.forkModalOpen = false;
		this.threadPickerOpen = false;
		this.quickJumpOpen = false;
		this.helpOpen = false;
		this.presetsModal.close();
	}

	private getActiveDiffFilesForReview(): FileDiffRecord[] {
		const meta = this.callbacks.getSessionMeta();
		const selectedCkpt = this.syncSelectedCheckpoint();
		if (this.diffScope === "checkpoint") {
			return getCheckpointDiffFiles(selectedCkpt, meta.cwd, meta.git);
		}
		return getAllChangedFiles(this.checkpoints, meta.git, meta.cwd);
	}

	openViewSwitcher(): void {
		this.closeLegacyModalsForTaskboard();
		this.taskboardHub.openViewSwitcher();
		this.tui.requestRender();
	}

	openQuickJump(): void {
		this.taskboardHub.closeAllModals();
		this.quickJumpOpen = true;
		this.quickJumpQuery = "";
		this.quickJumpIdx = 0;
		this.tui.requestRender();
	}

	openOrgKanban(): void {
		this.closeLegacyModalsForTaskboard();
		this.taskboardHub.openOrgKanban();
		this.tui.requestRender();
	}

	openBtwOverlay(question?: string): void {
		this.closeLegacyModalsForTaskboard();
		this.taskboardHub.openBtw(question);
		this.tui.requestRender();
	}

	openWorkflowsModal(args?: string): void {
		this.closeLegacyModalsForTaskboard();
		this.taskboardHub.openWorkflows(args);
		this.tui.requestRender();
	}

	openQuotaModal(): void {
		this.closeLegacyModalsForTaskboard();
		this.taskboardHub.openQuota();
		this.tui.requestRender();
	}

	openRemoteModal(): void {
		this.closeLegacyModalsForTaskboard();
		this.taskboardHub.openRemote();
		this.tui.requestRender();
	}

	openDiffReviewMode(selectedFile?: number | string): boolean {
		const files = this.getActiveDiffFilesForReview();
		if (files.length === 0) {
			this.showToast("No changed files to review");
			return false;
		}
		const target = selectedFile ?? files[this.diffFileIdx]?.path ?? this.diffFileIdx;
		this.closeLegacyModalsForTaskboard();
		const active = this.taskboardHub.openDiffReview(files, target);
		this.tui.requestRender();
		return active;
	}

	toggleDiffReviewMode(selectedFile?: number | string): boolean {
		const files = this.getActiveDiffFilesForReview();
		const target = selectedFile ?? files[this.diffFileIdx]?.path ?? this.diffFileIdx;
		const active = this.taskboardHub.toggleDiffReview(files, target);
		this.tui.requestRender();
		return active;
	}

	private syncDiffFileIndexFromReview(): void {
		const reviewedPath = this.taskboardHub.diffReview.getState().filePath;
		if (!reviewedPath) return;
		const files = this.getActiveDiffFilesForReview();
		const idx = files.findIndex((f) => f.path === reviewedPath);
		if (idx >= 0) {
			this.diffFileIdx = idx;
		}
	}

	dispatchTaskboardSlash(input: string): Promise<boolean> {
		return this.taskboardHub.dispatchSlashCommand(input);
	}

	openRenameForkModal(node: ForkTreeNode, isThread = false): void {
		if (node.isSynthetic || !node.path) {
			this.showToast("Save at least one message before renaming");
			return;
		}
		this.forkModalMode = "rename";
		this.forkModalCheckpointId = undefined;
		this.forkRenameTargetPath = node.path;
		this.forkRenameLabel = node.name;
		this.forkRenameIsCurrent = node.isCurrent;
		this.forkRenameIsThread = isThread;
		this.forkNameInput = node.explicitName ?? "";
		this.forkModalOpen = true;
		this.quickJumpOpen = false;
		this.helpOpen = false;
		this.presetsModal.close();
		this.tui.requestRender();
	}

	getTranscriptCursor(): number {
		return this.transcriptCursor;
	}

	selectOutputTab(tab: OutputTab): void {
		this.setOutputTab(tab);
		this.activeFocus = "output";
		this.lastWorkspacePane = "output";
		this.tui.requestRender();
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

	private isThreadsFocused(): boolean {
		return (
			this.activeFocus === "session" ||
			(this.activeFocus === "prompt" && this.lastWorkspacePane === "session")
		);
	}

	isSubagentMode(): boolean {
		return this.subagentMode;
	}

	isThreadsDelegated(): boolean {
		return Boolean(this.callbacks.isThreadsDelegated?.());
	}

	private isThreadsOwnedHere(): boolean {
		return this.hasThreadTree() && !this.isThreadsDelegated();
	}

	isThreadsMinimized(): boolean {
		return !this.zenMode && !this.layoutMeta.narrow && this.isThreadsOwnedHere() && !this.isThreadsFocused();
	}

	isExtensionsEffectivelyCollapsed(): boolean {
		return this.activeFocus !== "extensions";
	}

	isZenMode(): boolean {
		return this.zenMode;
	}

	isAutoRecallThread(): boolean {
		return this.autoRecallThread;
	}

	toggleAutoRecallThread(): boolean {
		const liveRecall = this.prompt.isRecallPopupActive();
		const next = !(liveRecall ?? this.autoRecallThread);
		this.autoRecallThread = next;
		this.fuzzy?.setAutoRecallThread?.(next);
		this.callbacks.onToggleAutoRecallThread?.(next);
		this.prompt.syncThreadRecallPrefix(next);
		this.showToast(
			next
				? "@recall ON — thread refs attach recall skill"
				: "@recall off — thread refs insert @thread: pointer only",
			2000,
		);
		return next;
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
		if (pane === "session" && this.isThreadsDelegated()) {
			this.callbacks.onFocusSharedThreads?.();
			return;
		}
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

	getCollapsedSkillGroups(): string[] {
		return Array.from(this.collapsedSkillGroups).sort();
	}

	isSkillGroupCollapsed(group: string): boolean {
		return this.collapsedSkillGroups.has(group);
	}

	getSelectedSkillGroup(): string | undefined {
		return this.selectedSkillGroup;
	}

	selectExtensionsTab(tab: ExtensionsTab): void {
		this.extensionsTab = tab;
		this.extCursor = 0;
		this.extScroll = 0;
		this.selectedSkillGroup = undefined;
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
		this.contextSnapshotDirty = true;
		const latest = this.checkpoints.getLatest();
		if (latest) {
			this.selectedCheckpointId = latest.id;
		}
		this.tui.requestRender();
	}

	refreshPromptSuggestions(): void {
		this.prompt.refreshSuggestions();
		this.tui.requestRender();
	}

	onCheckpointsChanged(): void {
		this.contextSnapshotDirty = true;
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

	private isTranscriptView(): boolean {
		return this.outputTab === "transcript" || this.outputTab === "raw";
	}

	private hasOutputLineCursor(): boolean {
		return (
			this.outputTab === "transcript" ||
			this.outputTab === "raw" ||
			this.outputTab === "tools" ||
			this.outputTab === "thinking"
		);
	}

	private selectCheckpointById(id: string): void {
		const ckpt = this.checkpoints.getById(id);
		if (!ckpt) return;
		this.selectedCheckpointId = ckpt.id;
		this.diffFileIdx = 0;
		this.diffListScroll = 0;
		const latest = this.checkpoints.getLatest();
		const isLatestStreaming = Boolean(latest?.id === ckpt.id && latest.streaming);
		const isTranscript = this.isTranscriptView();
		this.followLive =
			isLatestStreaming || (latest?.id === ckpt.id && !isTranscript);

		if (isTranscript) {
			if (isLatestStreaming) {
				this.pendingJumpToCheckpointId = undefined;
				this.outputScroll = this.lastOutputMaxScroll;
				this.transcriptCursor = Math.max(0, this.lastOutputTotalLines - 1);
			} else {
				this.pendingJumpToCheckpointId = ckpt.id;
				const anchor = this.transcriptAnchors.find((a) => a.checkpointId === ckpt.id);
				if (anchor) {
					this.outputScroll = anchor.startLine;
					this.transcriptCursor = anchor.startLine;
				}
			}
		} else {
			this.outputScroll = 0;
		}
	}

	private getAllThreads(): readonly ThreadNode[] {
		return this.callbacks.getThreadTree?.() ?? [];
	}

	private hasThreadTree(): boolean {
		return this.getAllThreads().length > 0;
	}

	private getVisibleThreads(): ThreadNode[] {
		return getVisibleThreadNodes(
			this.getAllThreads(),
			this.threadFilter,
			this.collapsedThreadPaths,
			this.callbacks.getSessionMeta().cwd,
		);
	}

	private setThreadFilter(next: ThreadFilter): void {
		const changed = this.threadFilter !== next;
		this.threadFilter = next;
		if (next !== "history") this.lastActiveThreadFilter = next;
		this.threadCursor = 0;
		this.selectedThreadPath = undefined;
		this.threadScroll = 0;
		if (changed) this.callbacks.onThreadUiStateChange?.();
	}

	private syncThreadCursor(visible: readonly ThreadNode[]): number {
		if (visible.length === 0) {
			this.threadCursor = 0;
			return -1;
		}
		if (this.selectedThreadPath) {
			const pinnedIdx = visible.findIndex((t) => t.sessionPath === this.selectedThreadPath);
			if (pinnedIdx >= 0) {
				this.threadCursor = pinnedIdx;
				return pinnedIdx;
			}
		} else {
			const currentIdx = visible.findIndex((t) => t.isCurrent);
			if (currentIdx >= 0) {
				this.threadCursor = currentIdx;
				this.selectedThreadPath = visible[currentIdx]!.sessionPath;
				return currentIdx;
			}
			const firstThreadIdx = visible.findIndex((t) => t.kind !== "project");
			if (firstThreadIdx >= 0) {
				this.threadCursor = firstThreadIdx;
				this.selectedThreadPath = visible[firstThreadIdx]!.sessionPath;
				return firstThreadIdx;
			}
		}
		this.threadCursor = Math.max(0, Math.min(visible.length - 1, this.threadCursor));
		this.selectedThreadPath = visible[this.threadCursor]?.sessionPath;
		return this.threadCursor;
	}

	private moveThreadCursorTo(visible: readonly ThreadNode[], nextIdx: number): void {
		if (visible.length === 0) return;
		this.threadCursor = Math.max(0, Math.min(visible.length - 1, nextIdx));
		this.selectedThreadPath = visible[this.threadCursor]?.sessionPath;
		this.outputScroll = 0;
		this.transcriptCursor = 0;
	}

	private scrollThreadsViewport(deltaRows: number): void {
		const visible = this.getVisibleThreads();
		if (visible.length === 0) return;
		this.syncThreadCursor(visible);
		const bodyH = Math.max(1, this.lastThreadsViewportHeight);
		const maxScroll = Math.max(0, visible.length - bodyH);
		if (maxScroll === 0) {
			this.moveThreadCursorTo(visible, this.threadCursor + (deltaRows > 0 ? 1 : -1));
			return;
		}
		this.threadScroll = Math.max(0, Math.min(maxScroll, this.threadScroll + deltaRows));
		if (this.threadCursor < this.threadScroll) {
			this.moveThreadCursorTo(visible, this.threadScroll);
		} else if (this.threadCursor >= this.threadScroll + bodyH) {
			this.moveThreadCursorTo(visible, this.threadScroll + bodyH - 1);
		}
	}

	private getCurrentThreadNode(): ThreadNode | undefined {
		return this.getAllThreads().find((t) => t.isCurrent);
	}

	private activateThreadNode(target: ThreadNode | undefined): void {
		if (!target) return;
		const current = this.getCurrentThreadNode();
		if (current && current.sessionPath !== target.sessionPath) {
			this.lastVisitedThreadPath = current.sessionPath;
		}
		if (target.isCurrent) {
			this.focusPane("output");
			return;
		}
		if (this.callbacks.onActivateThread) {
			this.callbacks.onActivateThread(target);
		} else if (target.sessionPath && !target.isSynthetic) {
			this.callbacks.onSwitchFork?.(target.sessionPath);
			this.focusPane("output");
		}
	}

	private getFocusedPreviewThread(): ThreadNode | undefined {
		const inThreadsContext =
			this.activeFocus === "session" ||
			(this.activeFocus === "prompt" && this.lastWorkspacePane === "session");
		if (!inThreadsContext || !this.hasThreadTree()) return undefined;
		const visible = this.getVisibleThreads();
		if (visible.length === 0) return undefined;
		const clamped = this.syncThreadCursor(visible);
		const t = visible[clamped];
		if (t && t.kind !== "project" && !t.isCurrent && !t.isSynthetic && t.sessionPath) return t;
		return undefined;
	}

	private getActiveForkPreview():
		| { node: ForkTreeNode; checkpoints: readonly Checkpoint[] }
		| undefined {
		// Preview highlighted non-current thread when browsing [1] Threads (and while typing in prompt for it)
		const t = this.getFocusedPreviewThread();
		if (t) {
				const key = `thread:${t.sessionPath}:${t.modifiedMs}`;
				if (this.lastForkPreviewKey !== key) {
					this.lastForkPreviewKey = key;
					this.forkPreviewCache.clear();
				}
				const checkpoints = this.callbacks.getForkPreviewCheckpoints?.(t.sessionPath, t.modifiedMs) ?? [];
				const asFork: ForkTreeNode = {
					path: t.sessionPath,
					id: t.id,
					name: t.name,
					explicitName: t.explicitName,
					parentSessionPath: t.parentSessionPath,
					createdMs: t.createdMs,
					modifiedMs: t.modifiedMs,
					messageCount: t.messageCount,
					firstMessage: t.summary ?? "",
					depth: t.depth,
					prefix: t.prefix,
					isCurrent: t.isCurrent,
					isSynthetic: t.isSynthetic,
				};
				return { node: asFork, checkpoints };
		}
		if (this.ckptFilter !== "forks") return undefined;
		const forks = this.callbacks.getForkTree?.() ?? [];
		const node = forks[this.forkCursor];
		if (!node || node.isCurrent) return undefined;
		const key = `${node.path}:${node.modifiedMs}`;
		if (this.lastForkPreviewKey !== key) {
			this.lastForkPreviewKey = key;
			this.forkPreviewCache.clear();
		}
		const checkpoints =
			node.isSynthetic || !node.path
				? []
				: (this.callbacks.getForkPreviewCheckpoints?.(node.path, node.modifiedMs) ?? []);
		return { node, checkpoints };
	}

	private syncCheckpointFromTranscriptScroll(): void {
		if (this.ckptFilter === "forks" && this.getActiveForkPreview()) return;
		if (!this.isTranscriptView() || this.transcriptAnchors.length === 0) return;
		const maxIdx = Math.max(0, this.lastOutputTotalLines - 1);
		if (maxIdx > 0 && this.transcriptCursor >= maxIdx) {
			const lastAnchor = this.transcriptAnchors.at(-1);
			if (lastAnchor) this.selectedCheckpointId = lastAnchor.checkpointId;
			this.followLive = true;
			return;
		}
		const probeLine = Math.max(0, this.transcriptCursor);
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

	private moveTranscriptCursor(delta: number): void {
		this.pendingJumpToCheckpointId = undefined;
		const maxIdx = Math.max(0, this.lastOutputTotalLines - 1);
		const vh = Math.max(1, this.lastOutputViewportHeight);
		this.transcriptCursor = Math.max(0, Math.min(maxIdx, this.transcriptCursor + delta));
		if (this.transcriptCursor < this.outputScroll) {
			this.outputScroll = this.transcriptCursor;
		} else if (this.transcriptCursor >= this.outputScroll + vh) {
			this.outputScroll = this.transcriptCursor - vh + 1;
		}
		this.outputScroll = Math.max(0, Math.min(this.lastOutputMaxScroll, this.outputScroll));
		this.followLive =
			this.transcriptCursor >= maxIdx &&
			(this.lastOutputMaxScroll === 0 || this.outputScroll >= this.lastOutputMaxScroll);
		this.syncCheckpointFromTranscriptScroll();
	}

	private scrollOutputBy(delta: number, moveCursor = false): void {
		this.pendingJumpToCheckpointId = undefined;
		const maxIdx = Math.max(0, this.lastOutputTotalLines - 1);
		const vh = Math.max(1, this.lastOutputViewportHeight);
		this.outputScroll = Math.max(
			0,
			Math.min(this.lastOutputMaxScroll, this.outputScroll + delta),
		);
		if (this.hasOutputLineCursor()) {
			if (moveCursor) {
				this.transcriptCursor = Math.max(0, Math.min(maxIdx, this.transcriptCursor + delta));
			}
			const viewEnd = Math.min(maxIdx, this.outputScroll + vh - 1);
			this.transcriptCursor = Math.max(this.outputScroll, Math.min(viewEnd, this.transcriptCursor));
			if (delta > 0 && this.outputScroll >= this.lastOutputMaxScroll) {
				this.transcriptCursor = maxIdx;
			}
			this.followLive =
				this.transcriptCursor >= maxIdx &&
				(this.lastOutputMaxScroll === 0 || this.outputScroll >= this.lastOutputMaxScroll);
		} else {
			this.followLive =
				this.lastOutputMaxScroll === 0 || this.outputScroll >= this.lastOutputMaxScroll;
		}
		this.syncCheckpointFromTranscriptScroll();
	}

	private getActiveDiffFiles(selectedCkpt: Checkpoint | undefined, meta: SessionMeta): FileDiffRecord[] {
		if (this.diffScope === "checkpoint" && selectedCkpt) {
			return getCheckpointDiffFiles(selectedCkpt, meta.cwd, meta.git);
		}
		return getAllChangedFiles(this.checkpoints, meta.git, meta.cwd);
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

	private getContextSnapshot(
		overrideCheckpoint?: Checkpoint,
		forkPreview?: { node: ForkTreeNode; checkpoints: readonly Checkpoint[] },
	): ContextTreemapSnapshot {
		const activeFork = forkPreview ?? this.getActiveForkPreview();
		const targetCkpt =
			overrideCheckpoint ??
			(activeFork ? activeFork.checkpoints.at(-1) : this.syncSelectedCheckpoint());
		const quotaSnaps = this.callbacks.getQuotaSnapshots?.();
		const quotaSig = quotaSnaps?.length
			? quotaSnaps.map((s) => `${s.providerId}:${s.state}:${s.fetchedAt}`).join(",")
			: "";
		const cacheKey = activeFork
			? `fork:${activeFork.node.path}:${targetCkpt?.id ?? "none"}|q:${quotaSig}`
			: `ckpt:${targetCkpt?.id ?? "live"}|q:${quotaSig}`;

		if (
			!this.cachedContextSnapshot ||
			this.contextSnapshotDirty ||
			this.cachedContextSnapshotKey !== cacheKey
		) {
			const forkList = activeFork ? activeFork.checkpoints : undefined;
			this.cachedContextSnapshot =
				this.callbacks.getContextSnapshot?.(targetCkpt, forkList) ??
				buildContextTreemapSnapshot({
					targetCheckpoint: targetCkpt,
					checkpoints: forkList ?? this.checkpoints.getAll(),
					managedSkills: this.extensions.getSkills(),
					managedMcpServers: this.extensions.getMcpServers?.() ?? [],
					quotaSnapshots: this.callbacks.getQuotaSnapshots?.(),
					cwd: this.callbacks.getSessionMeta().cwd,
				});
			this.cachedContextSnapshotKey = cacheKey;
			this.contextSnapshotDirty = false;
		}
		return this.cachedContextSnapshot;
	}

	private syncContextItemsForInput(): void {
		const snap = this.getContextSnapshot();
		const { activeItems: list } = buildContextActiveItems(
			snap,
			this.contextDrillPath,
			this.contextShowWindowFree,
		);
		this.lastContextItems = list;
		if (list.length === 0) {
			this.contextSelectedIdx = 0;
		} else {
			this.contextSelectedIdx = Math.max(0, Math.min(this.contextSelectedIdx, list.length - 1));
		}
	}

	private drillIntoContextTile(index: number): void {
		if (this.lastContextItems.length === 0) this.syncContextItemsForInput();
		const target = this.lastContextItems[index];
		if (!target) return;
		if (target.id === PARENT_DIR_ITEM_ID) {
			this.zoomOutContextTreemap();
			return;
		}
		if (target.children && target.children.length > 0) {
			this.contextDrillPath.push(target.id);
			// Select first actual child (index 1, right below /..) when available
			this.contextSelectedIdx = target.children.length > 0 ? 1 : 0;
			this.syncContextItemsForInput();
		} else if (target.id.startsWith(CONTEXT_FILE_ITEM_PREFIX)) {
			const rawPath = target.id.slice(CONTEXT_FILE_ITEM_PREFIX.length) || target.label;
			const srcSuffix = target.detail ? ` (${target.detail})` : "";
			this.showToast(`${rawPath} · ${formatTokenCount(target.tokens)} tok${srcSuffix}`, 2400);
		} else {
			this.showToast(`${target.label}: ${formatTokenCount(target.tokens)} tokens (leaf item)`, 1800);
		}
	}

	private zoomOutContextTreemap(): void {
		if (this.contextDrillPath.length > 0) {
			this.contextDrillPath.pop();
			this.contextSelectedIdx = 0;
			this.syncContextItemsForInput();
		}
	}

	private setOutputTab(tab: OutputTab): void {
		this.outputTab = tab;
		if (tab === "diff") {
			this.diffSubFocus = "files";
		} else if (tab === "context") {
			this.contextSnapshotDirty = true;
		}
		if ((tab === "transcript" || tab === "raw") && this.selectedCheckpointId) {
			this.pendingJumpToCheckpointId = this.selectedCheckpointId;
		} else {
			this.outputScroll = 0;
			this.transcriptCursor = 0;
		}
		this.callbacks.onOutputTabChange?.(tab);
	}

	private resizeActivePanelWidth(delta: -1 | 1): void {
		const step = 0.04 * delta;
		if (this.activeFocus === "output" && this.outputTab === "diff") {
			const next =
				Math.round(Math.max(0.18, Math.min(0.65, this.diffFilesWidthRatio + step)) * 100) / 100;
			this.diffFilesWidthRatio = next;
			this.callbacks.onLayoutResize?.({
				sidebarWidthRatio: this.sidebarWidthRatio,
				diffFilesWidthRatio: this.diffFilesWidthRatio,
			});
			this.showToast(`Diff files width ${Math.round(next * 100)}%`, 1500);
			return;
		}
		if (!this.zenMode && this.hasThreadTree() && this.activeFocus === "session") {
			const next =
				Math.round(Math.max(0.14, Math.min(0.38, this.threadsWidthRatio + step)) * 100) / 100;
			this.threadsWidthRatio = next;
			this.callbacks.onLayoutResize?.({
				sidebarWidthRatio: this.sidebarWidthRatio,
				threadsWidthRatio: this.threadsWidthRatio,
				diffFilesWidthRatio: this.diffFilesWidthRatio,
			});
			this.showToast(`Threads width ${Math.round(next * 100)}%`, 1500);
			return;
		}
		if (!this.zenMode) {
			const next =
				Math.round(Math.max(0.18, Math.min(0.62, this.sidebarWidthRatio + step)) * 100) / 100;
			this.sidebarWidthRatio = next;
			this.callbacks.onLayoutResize?.({
				sidebarWidthRatio: this.sidebarWidthRatio,
				threadsWidthRatio: this.threadsWidthRatio,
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

	private getMcpScope(): SkillConfigScope {
		return this.extensions.getMcpScope?.() ?? "global";
	}

	private toggleMcpScope(): void {
		const next: SkillConfigScope = this.getMcpScope() === "project" ? "global" : "project";
		this.extensions.setMcpScope?.(next);
		this.showToast(
			`MCP scope ${getGlyphs().arrowRight} ${next === "project" ? "Project (.pi/mcp.json)" : "Global (~/.pi/agent/mcp.json)"}`,
		);
	}

	private getSelectedMcpServer() {
		const items = this.getFilteredExtensions();
		const target = items[this.extCursor];
		if (!target) return undefined;
		return (this.extensions.getMcpServers?.() ?? []).find((s) => s.name === target.id);
	}

	private toggleSkillScope(): void {
		const next: SkillConfigScope = this.getSkillScope() === "project" ? "global" : "project";
		this.extensions.setSkillScope?.(next);
		this.showToast(
			`Skills scope ${getGlyphs().arrowRight} ${next === "project" ? "Project (.pi/supi)" : "Global (~/.pi/agent/supi)"}`,
		);
	}

	private toggleSkillSort(): void {
		const next: SkillSortMode = this.getSkillSort() === "group" ? "alpha" : "group";
		this.extensions.setSkillSort?.(next);
		this.extCursor = 0;
		this.extScroll = 0;
		this.selectedSkillGroup = undefined;
		this.showToast(`Skills sort ${getGlyphs().arrowRight} ${next === "group" ? "By Group" : "Alphabetical (A-Z)"}`);
	}

	private persistCollapsedSkillGroups(): void {
		this.callbacks.onCollapsedSkillGroupsChange?.(this.getCollapsedSkillGroups());
	}

	private toggleSkillGroupCollapse(group: string, focusHeader = true): void {
		if (!group) return;
		if (this.collapsedSkillGroups.has(group)) {
			this.collapsedSkillGroups.delete(group);
		} else {
			this.collapsedSkillGroups.add(group);
		}
		if (focusHeader) {
			this.selectedSkillGroup = group;
		}
		this.persistCollapsedSkillGroups();
		this.tui.requestRender();
	}

	private toggleAllSkillGroupsCollapse(items: readonly FilteredExtensionItem[]): void {
		const groups: string[] = [];
		const seen = new Set<string>();
		for (const it of items) {
			const g = it.group ?? "local";
			if (!seen.has(g)) {
				seen.add(g);
				groups.push(g);
			}
		}
		if (groups.length === 0) return;
		const anyExpanded = groups.some((g) => !this.collapsedSkillGroups.has(g));
		if (anyExpanded) {
			for (const g of groups) this.collapsedSkillGroups.add(g);
			const activeGroup =
				this.selectedSkillGroup ?? items[this.extCursor]?.group ?? groups[0];
			this.selectedSkillGroup = activeGroup;
			this.showToast(`Collapsed ${groups.length} skill ${groups.length === 1 ? "group" : "groups"}`, 1600);
		} else {
			for (const g of groups) this.collapsedSkillGroups.delete(g);
			this.showToast("Expanded all skill groups", 1600);
		}
		this.persistCollapsedSkillGroups();
		this.tui.requestRender();
	}

	private moveExtensionsCursor(
		items: readonly FilteredExtensionItem[],
		delta: number,
		targetEdge?: "top" | "bottom",
	): void {
		if (this.extensionsTab === "skills" && this.getSkillSort() === "group") {
			const rows = buildSkillDisplayRows(
				items,
				"group",
				this.collapsedSkillGroups,
				this.extFilterQuery,
			);
			if (rows.length === 0) return;
			let curIdx = -1;
			if (this.selectedSkillGroup !== undefined) {
				curIdx = rows.findIndex(
					(r) => r.kind === "header" && r.group === this.selectedSkillGroup,
				);
			}
			if (curIdx < 0) {
				curIdx = rows.findIndex((r) => r.kind === "item" && r.itemIdx === this.extCursor);
			}
			if (curIdx < 0 && items[this.extCursor]) {
				const parentGroup = items[this.extCursor]!.group ?? "local";
				curIdx = rows.findIndex((r) => r.kind === "header" && r.group === parentGroup);
			}
			if (curIdx < 0) curIdx = 0;
			const nextIdx =
				targetEdge === "top"
					? 0
					: targetEdge === "bottom"
						? rows.length - 1
						: Math.max(0, Math.min(rows.length - 1, curIdx + delta));
			const nextRow = rows[nextIdx]!;
			if (nextRow.kind === "header") {
				this.selectedSkillGroup = nextRow.group;
			} else {
				this.selectedSkillGroup = undefined;
				this.extCursor = nextRow.itemIdx;
			}
			return;
		}
		this.selectedSkillGroup = undefined;
		if (items.length === 0) return;
		if (targetEdge === "top") {
			this.extCursor = 0;
		} else if (targetEdge === "bottom") {
			this.extCursor = items.length - 1;
		} else {
			this.extCursor = Math.max(0, Math.min(items.length - 1, this.extCursor + delta));
		}
	}

	private notifyPrefixMutation(toastMessage: string, mutationReason: string): void {
		this.contextSnapshotDirty = true;
		this.callbacks.onPrefixMutated?.(mutationReason);
		const cs = this.callbacks.getSessionMeta().cacheSummary ?? this.checkpoints.getCacheSummary();
		const isWarm = Boolean(cs?.isWarm);
		this.showToast(
			isWarm ? `${toastMessage} · ! busts prompt cache` : toastMessage,
			isWarm ? 3500 : 2200,
		);
	}

	private toggleAllSkills(): void {
		const counts = this.extensions.getCounts();
		if (counts.totalSkills === 0) {
			this.showToast("No skills to toggle");
			return;
		}
		const anyActive = counts.enabledSkills + (counts.modelDisabledSkills ?? 0) > 0;
		const nextEnabled = !anyActive;
		this.extensions.setAllSkills(nextEnabled);
		const scopeLabel = this.getSkillScope() === "project" ? "Project" : "Global";
		this.notifyPrefixMutation(
			`${nextEnabled ? "Enabled" : "Disabled"} all ${counts.totalSkills} skills (${scopeLabel})`,
			`${nextEnabled ? "enabled" : "disabled"} all skills`,
		);
		this.tui.requestRender();
	}

	private getFilteredExtensions(): FilteredExtensionItem[] {
		return getFilteredExtensions(
			this.extensions,
			this.extensionsTab,
			this.extFilterQuery,
			this.getSkillSort(),
		);
	}

	private toggleExtensionAt(index: number): void {
		const items = this.getFilteredExtensions();
		const target = items[index];
		if (!target) return;
		this.contextSnapshotDirty = true;
		if (this.extensionsTab === "skills") {
			const res = this.extensions.cycleSkill
				? this.extensions.cycleSkill(target.id)
				: this.extensions.toggleSkill(target.id);
			this.notifyPrefixMutation(res.message, `toggled skill ${target.name}`);
		} else if (this.extensionsTab === "mcp") {
			const res = this.extensions.toggleMcpServer?.(target.id);
			if (res) this.notifyPrefixMutation(res.message, `toggled MCP server ${target.name}`);
		} else {
			const res = this.extensions.togglePlugin(target.id);
			this.notifyPrefixMutation(res.message, `toggled plugin ${target.name}`);
		}
	}

	private getQuickJumpMatches(): Checkpoint[] {
		const all = this.checkpoints.getFiltered("all");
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
		if (isKittyKeyRelease(data)) return;
		const ch = extractPrintableInput(data);

		if (matchesKey(data, "ctrl+\\") || matchesKey(data, "alt+z") || data === "\x1c") {
			this.callbacks.onToggleZen();
			return;
		}

		if (matchesKey(data, "ctrl+c")) {
			if (this.panelSelection && getNormalizedSelection(this.panelSelection)) {
				const selected = extractPanelSelectionText(this.lastRenderedScreen, this.panelSelection);
				this.panelSelection = undefined;
				if (selected) {
					this.copyTextWithToast(selected);
					return;
				}
			}
			if (this.taskboardHub.isAnyModalOpen()) {
				this.resetCursorBlink();
				this.taskboardHub.handleKey(data);
				this.tui.requestRender();
				return;
			}
			const meta = this.callbacks.getSessionMeta();
			if (meta.streaming) {
				this.callbacks.onAbortStreaming();
				this.showToast(
					meta.bashRunning && !meta.agentStreaming
						? "Cancelled bash command"
						: "Aborted active generation",
				);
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

		if (
			!this.taskboardHub.isAnyModalOpen() &&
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
				this.helpScroll = 0;
				this.tui.requestRender();
				return;
			}
			if (ch === "j" || matchesKey(data, "down")) {
				this.helpScroll = Math.min(this.lastHelpMaxScroll, this.helpScroll + 1);
				this.tui.requestRender();
				return;
			}
			if (ch === "k" || matchesKey(data, "up")) {
				this.helpScroll = Math.max(0, this.helpScroll - 1);
				this.tui.requestRender();
				return;
			}
			if (ch === "J" || matchesKey(data, "pageDown") || matchesKey(data, "ctrl+d")) {
				this.helpScroll = Math.min(this.lastHelpMaxScroll, this.helpScroll + 5);
				this.tui.requestRender();
				return;
			}
			if (ch === "K" || matchesKey(data, "pageUp") || matchesKey(data, "ctrl+u")) {
				this.helpScroll = Math.max(0, this.helpScroll - 5);
				this.tui.requestRender();
				return;
			}
			if (ch === "g") {
				this.helpScroll = 0;
				this.tui.requestRender();
				return;
			}
			if (ch === "G") {
				this.helpScroll = this.lastHelpMaxScroll;
				this.tui.requestRender();
				return;
			}
			return;
		}

		if (this.presetsModal.isOpen()) {
			this.resetCursorBlink();
			this.presetsModal.handleInput(data);
			this.tui.requestRender();
			return;
		}

		if (this.taskboardHub.isAnyModalOpen()) {
			this.resetCursorBlink();
			this.taskboardHub.handleKey(data);
			this.tui.requestRender();
			return;
		}

		if (this.taskboardHub.isDiffReviewActive()) {
			this.resetCursorBlink();
			this.taskboardHub.handleKey(data);
			if (!this.taskboardHub.isDiffReviewActive()) {
				this.syncDiffFileIndexFromReview();
			}
			this.tui.requestRender();
			return;
		}

		if (this.forkModalOpen) {
			this.resetCursorBlink();
			this.handleForkModalInput(data, ch);
			return;
		}

		if (this.threadPickerOpen) {
			this.resetCursorBlink();
			this.handleThreadPickerInput(data, ch);
			return;
		}

		if (this.quickJumpOpen) {
			this.resetCursorBlink();
			this.handleQuickJumpInput(data, ch);
			return;
		}

		if (this.activeFocus === "prompt") {
			const result = this.prompt.handleInput(data);
			if (result.action === "blur") {
				this.activeFocus = this.zenMode ? "output" : this.lastWorkspacePane;
			} else if (result.action === "toggle_recall") {
				this.toggleAutoRecallThread();
			} else if (result.action === "submit") {
				const targetThread = this.getFocusedPreviewThread();
				if (targetThread && this.callbacks.onSubmitPromptToThread) {
					this.activeFocus = "session";
					this.lastWorkspacePane = "session";
					this.callbacks.onSubmitPromptToThread(targetThread, result.event);
				} else {
					const nextFocus: PaneId = this.zenMode ? "output" : "checkpoints";
					this.activeFocus = nextFocus;
					this.lastWorkspacePane = nextFocus;
					this.followLive = true;
					this.callbacks.onSubmitPrompt(result.event);
				}
			}
			this.tui.requestRender();
			return;
		}

		if (this.activeFocus === "extensions" && this.extFilterMode) {
			const pasted = extractBracketedPasteText(data);
			if (pasted !== undefined) {
				const clean = pasted.replace(/\n+/g, " ");
				if (clean) {
					this.extFilterQuery += clean;
					this.extCursor = 0;
					this.selectedSkillGroup = undefined;
					this.tui.requestRender();
				}
				return;
			}
			if (matchesKey(data, "escape") || matchesKey(data, "enter")) {
				this.extFilterMode = false;
				if (matchesKey(data, "escape")) {
					this.extFilterQuery = "";
					this.extCursor = 0;
					this.selectedSkillGroup = undefined;
				}
				this.tui.requestRender();
				return;
			}
			if (matchesKey(data, "ctrl+backspace") || matchesKey(data, "ctrl+w") || data === "\x08" || data === "\x17") {
				const cut = findPrevWordBoundary(this.extFilterQuery, this.extFilterQuery.length);
				this.extFilterQuery = this.extFilterQuery.slice(0, cut);
				this.extCursor = 0;
				this.selectedSkillGroup = undefined;
				this.tui.requestRender();
				return;
			}
			if (matchesKey(data, "backspace") || data === "\x7f") {
				this.extFilterQuery = this.extFilterQuery.slice(0, prevCodePointIndex(this.extFilterQuery, this.extFilterQuery.length));
				this.extCursor = 0;
				this.selectedSkillGroup = undefined;
				this.tui.requestRender();
				return;
			}
			if (matchesKey(data, "ctrl+u")) {
				this.extFilterQuery = "";
				this.extCursor = 0;
				this.selectedSkillGroup = undefined;
				this.tui.requestRender();
				return;
			}
			if (ch !== undefined) {
				this.extFilterQuery += ch;
				this.extCursor = 0;
				this.selectedSkillGroup = undefined;
				this.tui.requestRender();
			}
			return;
		}

		// ── NAV Mode (Lazygit + Vim) ──────────────────────────────────────────
		// Style B Pure Vim thread-hop & thread-create chords (gt / gT / gp / gl / ga / gH / gn / gN)
		if (this.preGState) {
			const snap = this.preGState;
			this.preGState = undefined;
			if (
				Date.now() - snap.at <= 750 &&
				(ch === "t" ||
					ch === "T" ||
					ch === "p" ||
					ch === "l" ||
					ch === "a" ||
					ch === "H" ||
					ch === "n" ||
					ch === "N") &&
				this.hasThreadTree()
			) {
				this.restorePreGState(snap);
				this.handleStyleBThreadChord(ch);
				return;
			}
		}
		if (ch === "g" && this.hasThreadTree()) {
			this.capturePreGState();
		}
		if (ch === "?") {
			this.helpOpen = true;
			this.helpScroll = 0;
			this.tui.requestRender();
			return;
		}
		if (matchesKey(data, "ctrl+t")) {
			if (!this.hasThreadTree()) {
				this.showToast("No threads available");
				return;
			}
			this.threadPickerOpen = true;
			this.threadPickerQuery = "";
			this.threadPickerIdx = 0;
			this.tui.requestRender();
			return;
		}
		if (matchesKey(data, "ctrl+g") && this.hasThreadTree()) {
			this.handleStyleBThreadChord("a");
			return;
		}
		if (matchesKey(data, "ctrl+p")) {
			this.openViewSwitcher();
			return;
		}
		if (matchesKey(data, "ctrl+j")) {
			this.openQuickJump();
			return;
		}

		if (ch === "z" || ch === "q") {
			this.callbacks.onToggleZen();
			return;
		}
		if (ch === "Q" || matchesKey(data, "alt+l")) {
			this.callbacks.onDisableLazyPi?.();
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

		if (ch === "i" || ch === "o" || (ch === "a" && this.activeFocus !== "extensions")) {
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

		if (isResizeShrinkKey(data, ch)) {
			const repeats = getResizeRepeats(ch, true);
			for (let r = 0; r < repeats; r++) this.resizeActivePanelWidth(-1);
			return;
		}
		if (isResizeGrowKey(data, ch)) {
			const repeats = getResizeRepeats(ch, false);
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
					this.showToast(`${cur.id} ${pinned ? `pinned ${getGlyphs().star}` : "unpinned"}`);
				}
			}
			return;
		}
		if (ch === "y") {
			this.yankActiveContent();
			return;
		}
		if (matchesKey(data, "escape") && this.panelSelection) {
			this.panelSelection = undefined;
			this.tui.requestRender();
			return;
		}
		if (this.panelSelection) {
			this.panelSelection = undefined;
		}

		if (matchesKey(data, "tab")) {
			if (this.activeFocus === "extensions" && this.extensionsTab === "mcp") {
				if (this.extInspectorFocused) {
					const srv = this.getSelectedMcpServer();
					const tool = srv?.tools[this.mcpToolCursor];
					if (srv && tool) {
						const res = this.extensions.toggleMcpTool?.(srv.name, tool.name);
						if (res) {
							if ("ok" in res && !res.ok) this.showToast(res.message);
							else this.notifyPrefixMutation(res.message, `toggled MCP tool ${srv.name}:${tool.name}`);
						}
					}
				} else {
					this.toggleExtensionAt(this.extCursor);
				}
				this.tui.requestRender();
				return;
			}
			this.cycleFocusOrder(1);
			return;
		}
		if (matchesKey(data, "shift+tab")) {
			this.cycleFocusOrder(-1);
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
			if (this.hasThreadTree()) {
				this.handleThreadsKey(data, ch);
				return;
			}
			if (ch === "j" || matchesKey(data, "down")) {
				this.focusPane("checkpoints");
			} else if (ch === "l" || matchesKey(data, "right")) {
				this.focusPane("output");
			}
		}
	}

	private capturePreGState(): void {
		this.preGState = {
			at: Date.now(),
			focus: this.activeFocus,
			outputScroll: this.outputScroll,
			transcriptCursor: this.transcriptCursor,
			followLive: this.followLive,
			selectedCheckpointId: this.selectedCheckpointId,
			pendingJumpToCheckpointId: this.pendingJumpToCheckpointId,
			ckptScroll: this.ckptScroll,
			forkCursor: this.forkCursor,
			forkScroll: this.forkScroll,
			threadCursor: this.threadCursor,
			threadScroll: this.threadScroll,
			selectedThreadPath: this.selectedThreadPath,
			extCursor: this.extCursor,
			extScroll: this.extScroll,
			extInspectorScroll: this.extInspectorScroll,
			mcpToolCursor: this.mcpToolCursor,
			contextSelectedIdx: this.contextSelectedIdx,
			diffFileIdx: this.diffFileIdx,
			diffListScroll: this.diffListScroll,
		};
	}

	private restorePreGState(snap: NonNullable<LazyPiWorkspaceView["preGState"]>): void {
		this.outputScroll = snap.outputScroll;
		this.transcriptCursor = snap.transcriptCursor;
		this.followLive = snap.followLive;
		this.selectedCheckpointId = snap.selectedCheckpointId;
		this.pendingJumpToCheckpointId = snap.pendingJumpToCheckpointId;
		this.ckptScroll = snap.ckptScroll;
		this.forkCursor = snap.forkCursor;
		this.forkScroll = snap.forkScroll;
		this.threadCursor = snap.threadCursor;
		this.threadScroll = snap.threadScroll;
		this.selectedThreadPath = snap.selectedThreadPath;
		this.extCursor = snap.extCursor;
		this.extScroll = snap.extScroll;
		this.extInspectorScroll = snap.extInspectorScroll;
		this.mcpToolCursor = snap.mcpToolCursor;
		this.contextSelectedIdx = snap.contextSelectedIdx;
		this.diffFileIdx = snap.diffFileIdx;
		this.diffListScroll = snap.diffListScroll;
	}

	private handleStyleBThreadChord(
		key: "t" | "T" | "p" | "l" | "a" | "H" | "n" | "N",
	): void {
		if (key === "n" || key === "N") {
			this.openNewThreadModal(key === "N");
			return;
		}
		const all = this.getAllThreads();
		const current = this.getCurrentThreadNode();
		if (key === "H") {
			const nextFilter = this.threadFilter === "history" ? this.lastActiveThreadFilter : "history";
			if (this.isThreadsDelegated()) {
				this.callbacks.onFocusSharedThreads?.({ filter: nextFilter });
				return;
			}
			this.setThreadFilter(nextFilter);
			this.focusPane("session");
			this.tui.requestRender();
			return;
		}
		if (key === "t" || key === "T") {
			const visibleActive = getVisibleThreadNodes(
				all,
				this.lastActiveThreadFilter,
				this.collapsedThreadPaths,
				this.callbacks.getSessionMeta().cwd,
			);
			const target = findNextThread(visibleActive, current?.sessionPath, key === "t" ? 1 : -1);
			if (!target || target.isCurrent) {
				this.showToast("No other active thread");
				return;
			}
			this.activateThreadNode(target);
			return;
		}
		if (key === "p") {
			const parent = findParentThread(all, current?.sessionPath);
			if (!parent) {
				this.showToast("Already at root thread");
				return;
			}
			this.activateThreadNode(parent);
			return;
		}
		if (key === "l") {
			const last = this.lastVisitedThreadPath
				? all.find((n) => n.sessionPath === this.lastVisitedThreadPath)
				: undefined;
			if (!last || last.isCurrent) {
				this.showToast("No previous thread visited");
				return;
			}
			this.activateThreadNode(last);
			return;
		}
		if (key === "a") {
			const attn = findAttentionThread(all, current?.sessionPath);
			if (!attn) {
				this.showToast("No threads needing attention");
				return;
			}
			this.activateThreadNode(attn);
		}
	}

	private handleThreadsKey(data: string, ch: string | undefined): void {
		const visible = this.getVisibleThreads();
		if (visible.length > 0) this.syncThreadCursor(visible);
		const selected = visible[this.threadCursor];

		if (ch === "H") {
			this.setThreadFilter(this.threadFilter === "history" ? this.lastActiveThreadFilter : "history");
			this.tui.requestRender();
			return;
		}
		if (ch === "n" || ch === "N") {
			const preferredCwd =
				selected?.kind === "project"
					? selected.projectRoot || selected.cwd
					: selected?.projectRoot || undefined;
			this.openNewThreadModal(ch === "N", preferredCwd);
			return;
		}
		if (ch === "X") {
			const cur = this.getCurrentThreadNode();
			if (cur) {
				this.callbacks.onBulkResolveThreads?.(cur.sessionPath);
			}
			return;
		}
		if (ch === "h" || matchesKey(data, "left")) {
			if (
				selected &&
				selected.hasChildren &&
				!this.collapsedThreadPaths.has(selected.sessionPath)
			) {
				this.collapsedThreadPaths.add(selected.sessionPath);
				this.callbacks.onThreadUiStateChange?.();
				this.tui.requestRender();
				return;
			}
			this.setThreadFilter(cycleItem(THREAD_FILTERS, this.threadFilter, -1));
			this.tui.requestRender();
			return;
		}
		if (ch === "l" || matchesKey(data, "right")) {
			if (
				selected &&
				selected.hasChildren &&
				this.collapsedThreadPaths.has(selected.sessionPath)
			) {
				this.collapsedThreadPaths.delete(selected.sessionPath);
				this.callbacks.onThreadUiStateChange?.();
				this.tui.requestRender();
				return;
			}
			this.setThreadFilter(cycleItem(THREAD_FILTERS, this.threadFilter, 1));
			this.tui.requestRender();
			return;
		}
		if (visible.length === 0) return;

		const pageStep = Math.max(4, this.lastThreadsViewportHeight);
		const halfPage = Math.max(2, Math.floor(this.lastThreadsViewportHeight / 2));
		const { shiftJCount, shiftKCount, lowerJCount, lowerKCount } = getVerticalScrollCounts(
			data,
			ch,
		);

		if (shiftJCount > 0 || matchesKey(data, "pageDown")) {
			const pages = shiftJCount > 0 ? shiftJCount : 1;
			this.moveThreadCursorTo(visible, this.threadCursor + pageStep * pages);
			this.tui.requestRender();
			return;
		}
		if (shiftKCount > 0 || matchesKey(data, "pageUp")) {
			const pages = shiftKCount > 0 ? shiftKCount : 1;
			this.moveThreadCursorTo(visible, this.threadCursor - pageStep * pages);
			this.tui.requestRender();
			return;
		}
		if (lowerJCount > 0) {
			this.moveThreadCursorTo(visible, this.threadCursor + lowerJCount);
			this.tui.requestRender();
			return;
		}
		if (lowerKCount > 0) {
			this.moveThreadCursorTo(visible, this.threadCursor - lowerKCount);
			this.tui.requestRender();
			return;
		}
		if (matchesKey(data, "ctrl+d")) {
			this.moveThreadCursorTo(visible, this.threadCursor + halfPage);
			this.tui.requestRender();
			return;
		}
		if (matchesKey(data, "ctrl+u")) {
			this.moveThreadCursorTo(visible, this.threadCursor - halfPage);
			this.tui.requestRender();
			return;
		}
		if (ch === "g") {
			this.moveThreadCursorTo(visible, 0);
			this.threadScroll = 0;
			this.tui.requestRender();
			return;
		}
		if (ch === "G") {
			this.moveThreadCursorTo(visible, visible.length - 1);
			this.tui.requestRender();
			return;
		}
		if (!selected) return;
		if (ch === " " || matchesKey(data, "space")) {
			if (selected.hasChildren) {
				if (this.collapsedThreadPaths.has(selected.sessionPath)) {
					this.collapsedThreadPaths.delete(selected.sessionPath);
				} else {
					this.collapsedThreadPaths.add(selected.sessionPath);
				}
				this.callbacks.onThreadUiStateChange?.();
				this.tui.requestRender();
			}
			return;
		}
		if (matchesKey(data, "enter")) {
			if (selected.kind === "project") {
				if (this.collapsedThreadPaths.has(selected.sessionPath)) {
					this.collapsedThreadPaths.delete(selected.sessionPath);
				} else {
					this.collapsedThreadPaths.add(selected.sessionPath);
				}
				this.callbacks.onThreadUiStateChange?.();
				this.tui.requestRender();
				return;
			}
			if (selected.resolved) {
				this.callbacks.onUnresolveThread?.(selected);
			} else {
				this.activateThreadNode(selected);
			}
			return;
		}
		if (ch === "x" && this.threadFilter !== "history") {
			if (selected.kind === "project") {
				this.showToast("Select a thread to resolve");
				return;
			}
			if (selected.isCurrent) {
				this.showToast("Switch to another thread before resolving the active one");
				return;
			}
			this.callbacks.onResolveThread?.(selected);
			return;
		}
		if (ch === "u") {
			if (selected.kind === "project") {
				if (this.threadFilter === "history") {
					this.showToast("Select a thread to restore");
				}
				return;
			}
			if (selected.resolved) {
				this.callbacks.onUnresolveThread?.(selected);
				return;
			}
		}
		if (ch === "r" && selected.kind !== "project" && !selected.isSynthetic && selected.sessionPath) {
			this.openRenameForkModal({
				path: selected.sessionPath,
				id: selected.id,
				name: selected.name,
				explicitName: selected.explicitName,
				parentSessionPath: selected.parentSessionPath,
				createdMs: selected.createdMs,
				modifiedMs: selected.modifiedMs,
				messageCount: selected.messageCount,
				firstMessage: selected.summary ?? "",
				depth: selected.depth,
				prefix: selected.prefix,
				isCurrent: selected.isCurrent,
				isSynthetic: selected.isSynthetic,
			}, true);
		}
	}

	private cycleFocusOrder(delta: -1 | 1): void {
		const delegated = this.isThreadsDelegated();
		const order: readonly InputFocus[] = this.zenMode
			? ["output", "prompt"]
			: delegated
				? ["checkpoints", "extensions", "output", "prompt"]
				: ["session", "checkpoints", "extensions", "output", "prompt"];
		const next = cycleItem(order, this.activeFocus, delta);
		this.activeFocus = next;
		if (next !== "extensions") this.extInspectorFocused = false;
		if (next !== "prompt") this.lastWorkspacePane = next;
		this.tui.requestRender();
	}

	private cycleActivePaneTab(delta: -1 | 1): void {
		const pane = this.zenMode ? "output" : this.activeFocus;
		if (pane === "session" && this.hasThreadTree()) {
			this.setThreadFilter(cycleItem(THREAD_FILTERS, this.threadFilter, delta));
			this.tui.requestRender();
			return;
		}
		if (pane === "checkpoints") {
			this.selectCheckpointFilter(cycleItem(CHECKPOINT_FILTERS, this.ckptFilter, delta));
			return;
		}
		if (pane === "extensions") {
			const nextTab = cycleItem(EXTENSIONS_TABS, this.extensionsTab, delta);
			this.extInspectorFocused = false;
			this.selectExtensionsTab(nextTab);
			return;
		}
		if (pane === "output") {
			this.setOutputTab(cycleItem(OUTPUT_TABS, this.outputTab, delta));
		}
	}

	private moveForkCursor(delta: number): void {
		const forks = this.callbacks.getForkTree?.() ?? [];
		if (forks.length === 0) return;
		this.forkCursor = Math.max(0, Math.min(forks.length - 1, this.forkCursor + delta));
		this.outputScroll = 0;
		this.transcriptCursor = 0;
	}

	private handleCheckpointsKey(data: string, ch: string | undefined): void {
		if (ch === "h" || ch === "l" || matchesKey(data, "left") || matchesKey(data, "right")) {
			const delta = ch === "h" || matchesKey(data, "left") ? -1 : 1;
			this.selectCheckpointFilter(cycleItem(CHECKPOINT_FILTERS, this.ckptFilter, delta));
			return;
		}
		if (ch === "n" || ch === "N") {
			const cur = this.syncSelectedCheckpoint();
			if (!cur) {
				this.showToast("No checkpoint selected to fork");
				return;
			}
			this.openForkModal(cur.id, ch === "N");
			return;
		}

		if (this.ckptFilter === "forks") {
			const forks = this.callbacks.getForkTree?.() ?? [];
			if (ch === "j" || matchesKey(data, "down")) {
				this.moveForkCursor(1);
				this.tui.requestRender();
				return;
			}
			if (ch === "k" || matchesKey(data, "up")) {
				this.moveForkCursor(-1);
				this.tui.requestRender();
				return;
			}
			if (ch === "g") {
				this.forkCursor = 0;
				this.outputScroll = 0;
				this.transcriptCursor = 0;
				this.tui.requestRender();
				return;
			}
			if (ch === "G") {
				this.forkCursor = Math.max(0, forks.length - 1);
				this.outputScroll = 0;
				this.transcriptCursor = 0;
				this.tui.requestRender();
				return;
			}
			if (ch === "r") {
				const node = forks[this.forkCursor];
				if (node) this.openRenameForkModal(node);
				return;
			}
			if (matchesKey(data, "enter")) {
				const node = forks[this.forkCursor];
				if (!node || node.isSynthetic || !node.path) {
					this.showToast("No saved session file for this fork");
					return;
				}
				if (node.isCurrent) {
					this.showToast("Already on this session");
					return;
				}
				this.callbacks.onSwitchFork?.(node.path);
			}
			return;
		}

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
				if (ch === "G") this.followLive = true;
			}
			this.tui.requestRender();
			return;
		}
		if (matchesKey(data, "enter")) {
			this.focusPane("output");
		}
	}

	private scrollExtensionInspector(deltaRows: number): void {
		if (this.extensionsTab === "mcp") {
			const srv = this.getSelectedMcpServer();
			const toolCount = srv?.tools.length ?? 0;
			if (toolCount > 0) {
				this.mcpToolCursor = Math.max(0, Math.min(toolCount - 1, this.mcpToolCursor + deltaRows));
			}
			return;
		}
		this.extInspectorScroll = Math.max(
			0,
			Math.min(this.lastExtInspectorMaxScroll, this.extInspectorScroll + deltaRows),
		);
	}

	private handleExtensionsKey(data: string, ch: string | undefined): void {
		const { shiftJCount, shiftKCount, lowerJCount, lowerKCount } = getVerticalScrollCounts(
			data,
			ch,
		);
		if (shiftJCount > 0) {
			const page = Math.max(4, this.lastExtInspectorViewportHeight - 1);
			this.scrollExtensionInspector(page * shiftJCount);
			this.tui.requestRender();
			return;
		}
		if (shiftKCount > 0) {
			const page = Math.max(4, this.lastExtInspectorViewportHeight - 1);
			this.scrollExtensionInspector(-page * shiftKCount);
			this.tui.requestRender();
			return;
		}
		if (matchesKey(data, "ctrl+d") || matchesKey(data, "pageDown")) {
			const half = Math.max(4, Math.floor(this.lastExtInspectorViewportHeight / 2));
			this.scrollExtensionInspector(half);
			this.tui.requestRender();
			return;
		}
		if (matchesKey(data, "ctrl+u") || matchesKey(data, "pageUp")) {
			const half = Math.max(4, Math.floor(this.lastExtInspectorViewportHeight / 2));
			this.scrollExtensionInspector(-half);
			this.tui.requestRender();
			return;
		}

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
				if (this.selectedSkillGroup !== undefined && this.getSkillSort() === "group") {
					this.toggleSkillGroupCollapse(this.selectedSkillGroup, true);
				} else {
					this.toggleExtensionAt(this.extCursor);
				}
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
			if (ch === "A") {
				this.toggleAllSkills();
				return;
			}
			if (ch === "a") {
				this.extensions.setAllSkills(true);
				this.notifyPrefixMutation("Enabled all skills", "enabled all skills");
				return;
			}
			if (ch === "n") {
				this.extensions.setAllSkills(false);
				this.notifyPrefixMutation("Disabled all skills", "disabled all skills");
				return;
			}
			if (ch === "u") {
				const itemsNow = this.getFilteredExtensions();
				const target = itemsNow[this.extCursor];
				if (target && this.extensions.unsetSkillOverride) {
					const res = this.extensions.unsetSkillOverride(target.id);
					if (res.ok) this.notifyPrefixMutation(res.message, `reset skill override ${target.id}`);
					else this.showToast(res.message);
				}
				return;
			}
			return;
		}

		if (this.extensionsTab === "mcp" && this.extInspectorFocused) {
			const srv = this.getSelectedMcpServer();
			const tools = srv?.tools ?? [];
			if (matchesKey(data, "escape")) {
				this.extInspectorFocused = false;
				this.tui.requestRender();
				return;
			}
			if (lowerJCount > 0) {
				if (tools.length > 0) {
					this.mcpToolCursor = Math.min(tools.length - 1, this.mcpToolCursor + lowerJCount);
				}
				this.tui.requestRender();
				return;
			}
			if (lowerKCount > 0) {
				this.mcpToolCursor = Math.max(0, this.mcpToolCursor - lowerKCount);
				this.tui.requestRender();
				return;
			}
			if (ch === "g") {
				this.mcpToolCursor = 0;
				this.tui.requestRender();
				return;
			}
			if (ch === "G") {
				this.mcpToolCursor = Math.max(0, tools.length - 1);
				this.tui.requestRender();
				return;
			}
			if (ch === " " || matchesKey(data, "space") || matchesKey(data, "enter")) {
				const tool = tools[this.mcpToolCursor];
				if (srv && tool) {
					const res = this.extensions.toggleMcpTool?.(srv.name, tool.name);
					if (res) this.notifyPrefixMutation(res.message, `toggled MCP tool ${srv.name}/${tool.name}`);
				}
				this.tui.requestRender();
				return;
			}
			if (ch === "e") {
				const tool = tools[this.mcpToolCursor];
				if (srv && tool) {
					const res = this.extensions.cycleMcpToolExposure?.(srv.name, tool.name);
					if (res) this.notifyPrefixMutation(res.message, `changed MCP exposure ${srv.name}/${tool.name}`);
				}
				this.tui.requestRender();
				return;
			}
			if (ch === "t") {
				this.toggleMcpScope();
				return;
			}
			if (ch === "a" && srv) {
				this.extensions.setAllMcpTools?.(srv.name, true);
				this.notifyPrefixMutation(`Enabled all tools on ${srv.name}`, `enabled MCP tools on ${srv.name}`);
				return;
			}
			if (ch === "n" && srv) {
				this.extensions.setAllMcpTools?.(srv.name, false);
				this.notifyPrefixMutation(`Disabled all tools on ${srv.name}`, `disabled MCP tools on ${srv.name}`);
				return;
			}
			return;
		}

		const items = this.getFilteredExtensions();
		if (lowerJCount > 0) {
			this.moveExtensionsCursor(items, lowerJCount);
			this.tui.requestRender();
			return;
		}
		if (lowerKCount > 0) {
			this.moveExtensionsCursor(items, -lowerKCount);
			this.tui.requestRender();
			return;
		}
		if (ch === "g") {
			this.moveExtensionsCursor(items, 0, "top");
			this.tui.requestRender();
			return;
		}
		if (ch === "G") {
			this.moveExtensionsCursor(items, 0, "bottom");
			this.tui.requestRender();
			return;
		}
		if (ch === "h" || ch === "l" || matchesKey(data, "left") || matchesKey(data, "right")) {
			const delta: -1 | 1 = ch === "h" || matchesKey(data, "left") ? -1 : 1;
			const nextTab = cycleItem(EXTENSIONS_TABS, this.extensionsTab, delta);
			this.extInspectorFocused = false;
			this.selectExtensionsTab(nextTab);
			return;
		}
		if (matchesKey(data, "enter")) {
			if (
				this.extensionsTab === "skills" &&
				this.getSkillSort() === "group" &&
				this.selectedSkillGroup !== undefined
			) {
				this.toggleSkillGroupCollapse(this.selectedSkillGroup, true);
				return;
			}
			if (this.extensionsTab === "skills" || this.extensionsTab === "mcp") {
				this.extInspectorFocused = true;
				this.tui.requestRender();
				return;
			}
			this.toggleExtensionAt(this.extCursor);
			this.tui.requestRender();
			return;
		}
		if (ch === " " || matchesKey(data, "space")) {
			if (
				this.extensionsTab === "skills" &&
				this.getSkillSort() === "group" &&
				this.selectedSkillGroup !== undefined
			) {
				this.toggleSkillGroupCollapse(this.selectedSkillGroup, true);
				return;
			}
			this.toggleExtensionAt(this.extCursor);
			this.tui.requestRender();
			return;
		}
		if (this.extensionsTab === "skills") {
			if (ch === "c" && this.getSkillSort() === "group") {
				const targetGroup = this.selectedSkillGroup ?? items[this.extCursor]?.group ?? "local";
				if (items.length > 0) {
					this.toggleSkillGroupCollapse(targetGroup, true);
				}
				return;
			}
			if (ch === "C" && this.getSkillSort() === "group") {
				this.toggleAllSkillGroupsCollapse(items);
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
			if (ch === "A") {
				this.toggleAllSkills();
				return;
			}
			if (ch === "u") {
				if (this.selectedSkillGroup !== undefined) return;
				const target = items[this.extCursor];
				if (target && this.extensions.unsetSkillOverride) {
					const res = this.extensions.unsetSkillOverride(target.id);
					if (res.ok) this.notifyPrefixMutation(res.message, `reset skill override ${target.id}`);
					else this.showToast(res.message);
				}
				return;
			}
		}
		if (this.extensionsTab === "mcp") {
			if (ch === "t") {
				this.toggleMcpScope();
				return;
			}
			if (ch === "e") {
				const target = items[this.extCursor];
				if (target) {
					const res = this.extensions.cycleMcpServerExposure?.(target.id);
					if (res) {
						if ("ok" in res && !res.ok) this.showToast(res.message);
						else this.notifyPrefixMutation(res.message, `changed MCP exposure for ${target.id}`);
					}
				}
				return;
			}
		}
		if (ch === "a") {
			if (this.extensionsTab === "skills") this.extensions.setAllSkills(true);
			else if (this.extensionsTab === "mcp") this.extensions.setAllMcpServers?.(true);
			else this.extensions.setAllPlugins(true);
			this.notifyPrefixMutation(`Enabled all ${this.extensionsTab}`, `enabled all ${this.extensionsTab}`);
			return;
		}
		if (ch === "n") {
			if (this.extensionsTab === "skills") this.extensions.setAllSkills(false);
			else if (this.extensionsTab === "mcp") this.extensions.setAllMcpServers?.(false);
			else this.extensions.setAllPlugins(false);
			this.notifyPrefixMutation(`Disabled all ${this.extensionsTab}`, `disabled all ${this.extensionsTab}`);
		}
	}

	private handleOutputKey(data: string, ch: string | undefined): void {
		const { shiftJCount, shiftKCount, lowerJCount, lowerKCount } = getVerticalScrollCounts(
			data,
			ch,
		);
		const fullPageStep = Math.max(1, this.lastOutputViewportHeight - 1);

		if (this.outputTab === "context") {
			if (ch === "h" || ch === "l" || matchesKey(data, "left") || matchesKey(data, "right")) {
				const delta = ch === "h" || matchesKey(data, "left") ? -1 : 1;
				this.setOutputTab(cycleItem(OUTPUT_TABS, this.outputTab, delta));
				this.tui.requestRender();
				return;
			}
			if (ch === "c") {
				this.setOutputTab("transcript");
				this.tui.requestRender();
				return;
			}
			if (ch === "d") {
				this.setOutputTab("diff");
				this.tui.requestRender();
				return;
			}
			if (ch === "r") {
				this.setOutputTab("raw");
				this.tui.requestRender();
				return;
			}
			if (ch === "f") {
				this.contextShowWindowFree = !this.contextShowWindowFree;
				if (this.contextDrillPath.length === 0) {
					this.contextSelectedIdx = 0;
				}
				this.syncContextItemsForInput();
				this.tui.requestRender();
				return;
			}
			if (matchesKey(data, "escape") || matchesKey(data, "backspace")) {
				this.zoomOutContextTreemap();
				this.tui.requestRender();
				return;
			}
			if (matchesKey(data, "enter") || ch === " " || matchesKey(data, "space")) {
				this.drillIntoContextTile(this.contextSelectedIdx);
				this.tui.requestRender();
				return;
			}
			const itemCount = this.lastContextItems.length;
			if (itemCount > 0) {
				if (shiftJCount > 0 || matchesKey(data, "ctrl+d") || matchesKey(data, "pageDown")) {
					const step = Math.max(3, Math.floor(fullPageStep / 2)) * Math.max(1, shiftJCount);
					this.contextSelectedIdx = Math.min(itemCount - 1, this.contextSelectedIdx + step);
					this.tui.requestRender();
					return;
				}
				if (shiftKCount > 0 || matchesKey(data, "ctrl+u") || matchesKey(data, "pageUp")) {
					const step = Math.max(3, Math.floor(fullPageStep / 2)) * Math.max(1, shiftKCount);
					this.contextSelectedIdx = Math.max(0, this.contextSelectedIdx - step);
					this.tui.requestRender();
					return;
				}
				if (lowerJCount > 0) {
					this.contextSelectedIdx = Math.min(itemCount - 1, this.contextSelectedIdx + lowerJCount);
					this.tui.requestRender();
					return;
				}
				if (lowerKCount > 0) {
					this.contextSelectedIdx = Math.max(0, this.contextSelectedIdx - lowerKCount);
					this.tui.requestRender();
					return;
				}
				if (ch === "g") {
					this.contextSelectedIdx = 0;
					this.tui.requestRender();
					return;
				}
				if (ch === "G") {
					this.contextSelectedIdx = itemCount - 1;
					this.tui.requestRender();
					return;
				}
			}
			return;
		}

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
				const delta = ch === "h" || matchesKey(data, "left") ? -1 : 1;
				this.setOutputTab(cycleItem(OUTPUT_TABS, this.outputTab, delta));
				this.tui.requestRender();
				return;
			}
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
					const files = this.getActiveDiffFilesForReview();
					const selected = files[this.diffFileIdx];
					if (selected) {
						this.openDiffReviewMode(selected.path);
					} else {
						this.diffSubFocus = "diff";
						this.tui.requestRender();
					}
					return;
				}
				return;
			}

			if (matchesKey(data, "enter")) {
				const files = this.getActiveDiffFilesForReview();
				const selected = files[this.diffFileIdx];
				if (selected) {
					this.openDiffReviewMode(selected.path);
					return;
				}
			}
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

		// ── Transcript / Raw / Tools / Thinking navigation ────────────────────
		const hasCursor = this.hasOutputLineCursor();
		if (shiftJCount > 0) {
			this.scrollOutputBy(fullPageStep * shiftJCount, hasCursor);
			this.tui.requestRender();
			return;
		}
		if (shiftKCount > 0) {
			this.scrollOutputBy(-fullPageStep * shiftKCount, hasCursor);
			this.tui.requestRender();
			return;
		}
		if (lowerJCount > 0) {
			if (hasCursor) this.moveTranscriptCursor(lowerJCount);
			else this.scrollOutputBy(lowerJCount);
			this.tui.requestRender();
			return;
		}
		if (lowerKCount > 0) {
			if (hasCursor) this.moveTranscriptCursor(-lowerKCount);
			else this.scrollOutputBy(-lowerKCount);
			this.tui.requestRender();
			return;
		}
		if (matchesKey(data, "ctrl+d") || matchesKey(data, "pageDown")) {
			this.scrollOutputBy(
				Math.max(4, Math.floor(this.lastOutputViewportHeight / 2)),
				hasCursor,
			);
			this.tui.requestRender();
			return;
		}
		if (matchesKey(data, "ctrl+u") || matchesKey(data, "pageUp")) {
			this.scrollOutputBy(
				-Math.max(4, Math.floor(this.lastOutputViewportHeight / 2)),
				hasCursor,
			);
			this.tui.requestRender();
			return;
		}
		if (ch === "g") {
			this.pendingJumpToCheckpointId = undefined;
			this.outputScroll = 0;
			this.transcriptCursor = 0;
			this.followLive = false;
			this.syncCheckpointFromTranscriptScroll();
			this.tui.requestRender();
			return;
		}
		if (ch === "G") {
			this.pendingJumpToCheckpointId = undefined;
			this.outputScroll = this.lastOutputMaxScroll;
			this.transcriptCursor = Math.max(0, this.lastOutputTotalLines - 1);
			this.followLive = true;
			const latest = this.checkpoints.getLatest();
			if (latest) this.selectedCheckpointId = latest.id;
			this.tui.requestRender();
			return;
		}
		if (ch === "h" || ch === "l" || matchesKey(data, "left") || matchesKey(data, "right")) {
			const delta = ch === "h" || matchesKey(data, "left") ? -1 : 1;
			this.setOutputTab(cycleItem(OUTPUT_TABS, this.outputTab, delta));
			this.tui.requestRender();
			return;
		}
		if (ch === "c") {
			this.setOutputTab("context");
			this.tui.requestRender();
			return;
		}
		if (ch === "d") {
			this.setOutputTab("diff");
			this.tui.requestRender();
			return;
		}
		if (ch === "r") {
			this.setOutputTab(this.outputTab === "raw" ? "transcript" : "raw");
			this.tui.requestRender();
			return;
		}
		if (
			this.outputTab === "transcript" &&
			(ch === " " || matchesKey(data, "space") || matchesKey(data, "enter"))
		) {
			const curLine = this.lastTranscriptLines[this.transcriptCursor];
			if (curLine?.checkpointId && curLine.toolIndex !== undefined) {
				const ckptId = curLine.checkpointId;
				const toolIdx = curLine.toolIndex;
				const headerIdx = this.findToolHeaderLine(ckptId, toolIdx);
				if (this.toggleToolExpandedById(ckptId, toolIdx)) {
					this.followLive = false;
					if (headerIdx >= 0 && this.transcriptCursor > headerIdx) {
						this.transcriptCursor = headerIdx;
						if (this.transcriptCursor < this.outputScroll) {
							this.outputScroll = this.transcriptCursor;
						}
					}
					this.tui.requestRender();
				}
				return;
			}
			// If cursor is on a non-tool line inside a checkpoint that has tools, jump straight to its next tool row
			const activeId = curLine?.checkpointId ?? this.selectedCheckpointId;
			if (activeId) {
				const nextToolIdx = this.findNearestToolLine(activeId, this.transcriptCursor);
				if (nextToolIdx >= 0) {
					this.followLive = false;
					this.transcriptCursor = nextToolIdx;
					const vh = Math.max(1, this.lastOutputViewportHeight);
					if (this.transcriptCursor < this.outputScroll) {
						this.outputScroll = this.transcriptCursor;
					} else if (this.transcriptCursor >= this.outputScroll + vh) {
						this.outputScroll = Math.max(0, this.transcriptCursor - vh + 1);
					}
					this.tui.requestRender();
				}
			}
			return;
		}
		if (this.outputTab === "transcript" && ch === "e") {
			const curLine = this.lastTranscriptLines[this.transcriptCursor];
			const activeId = curLine?.checkpointId ?? this.selectedCheckpointId;
			const targetCkpt = this.findCheckpointForToolToggle(activeId);
			if (targetCkpt && targetCkpt.tools.length > 0 && !targetCkpt.userBash) {
				const anyCollapsed = targetCkpt.tools.some((t) => !t.expanded);
				for (const t of targetCkpt.tools) t.expanded = anyCollapsed;
				this.followLive = false;
				this.showToast(
					anyCollapsed
						? `Expanded ${targetCkpt.tools.length} tool ${targetCkpt.tools.length === 1 ? "call" : "calls"} in ${targetCkpt.id}`
						: `Collapsed tool calls in ${targetCkpt.id}`,
					1600,
				);
				this.tui.requestRender();
			}
			return;
		}
		if (
			this.outputTab === "tools" &&
			(ch === " " || matchesKey(data, "space") || matchesKey(data, "enter"))
		) {
			const cur = this.syncSelectedCheckpoint();
			if (cur && cur.tools.length > 0) {
				const anyCollapsed = cur.tools.some((t) => !t.expanded);
				for (const t of cur.tools) t.expanded = anyCollapsed;
				this.tui.requestRender();
			}
		}
	}

	private findCheckpointForToolToggle(checkpointId: string | undefined): Checkpoint | undefined {
		if (!checkpointId) return this.syncSelectedCheckpoint();
		if (this.lastPreviewCheckpoints) {
			const prev = this.lastPreviewCheckpoints.find((c) => c.id === checkpointId);
			if (prev) return prev;
		}
		return this.checkpoints.getById(checkpointId);
	}

	private toggleToolExpandedById(checkpointId: string, toolIndex: number): boolean {
		if (this.lastPreviewCheckpoints) {
			const prev = this.lastPreviewCheckpoints.find((c) => c.id === checkpointId);
			const tool = prev?.tools[toolIndex];
			if (tool) {
				tool.expanded = !tool.expanded;
				return true;
			}
		}
		return this.checkpoints.toggleToolExpanded(checkpointId, toolIndex);
	}

	private findToolHeaderLine(checkpointId: string, toolIndex: number): number {
		for (let i = 0; i < this.lastTranscriptLines.length; i++) {
			const line = this.lastTranscriptLines[i]!;
			if (
				line.checkpointId === checkpointId &&
				line.toolIndex === toolIndex &&
				line.toolToggleRow !== false
			) {
				return i;
			}
		}
		return -1;
	}

	private findNearestToolLine(checkpointId: string, fromLine: number): number {
		let firstInCkpt = -1;
		for (let i = 0; i < this.lastTranscriptLines.length; i++) {
			const line = this.lastTranscriptLines[i]!;
			if (line.checkpointId !== checkpointId || line.toolIndex === undefined || line.toolToggleRow === false) {
				continue;
			}
			if (firstInCkpt < 0) firstInCkpt = i;
			if (i >= fromLine) return i;
		}
		return firstInCkpt;
	}

	private handleForkModalInput(data: string, ch: string | undefined): void {
		if (matchesKey(data, "escape")) {
			this.forkModalOpen = false;
			this.forkNameInput = "";
			this.forkDirInput = "";
			this.forkModalField = "name";
			this.forkDirMatches = [];
			this.forkDirMatchIdx = 0;
			this.forkModalCheckpointId = undefined;
			this.forkRenameTargetPath = undefined;
			this.forkRenameLabel = undefined;
			this.tui.requestRender();
			return;
		}

		const fields: Array<"name" | "dir" | "mode"> =
			this.forkModalMode === "new-thread"
				? ["name", "dir", "mode"]
				: this.forkModalMode === "create"
					? ["name", "mode"]
					: ["name"];
		if (fields.length > 1) {
			if (matchesKey(data, "down") || matchesKey(data, "ctrl+n")) {
				if (
					this.forkModalMode === "new-thread" &&
					this.forkModalField === "dir" &&
					this.forkDirMatches.length > 0 &&
					this.forkDirMatchIdx < this.forkDirMatches.length - 1
				) {
					this.forkDirMatchIdx++;
					this.tui.requestRender();
					return;
				}
				const idx = fields.indexOf(this.forkModalField);
				this.forkModalField = fields[(idx + 1) % fields.length]!;
				if (this.forkModalField === "dir") this.refreshForkDirMatches();
				this.tui.requestRender();
				return;
			}
			if (matchesKey(data, "up") || matchesKey(data, "ctrl+p") || matchesKey(data, "shift+tab")) {
				if (
					!matchesKey(data, "shift+tab") &&
					this.forkModalMode === "new-thread" &&
					this.forkModalField === "dir" &&
					this.forkDirMatchIdx > 0
				) {
					this.forkDirMatchIdx--;
					this.tui.requestRender();
					return;
				}
				const idx = fields.indexOf(this.forkModalField);
				this.forkModalField = fields[(idx - 1 + fields.length) % fields.length]!;
				if (this.forkModalField === "dir") {
					this.refreshForkDirMatches();
					this.forkDirMatchIdx = Math.max(0, this.forkDirMatches.length - 1);
				}
				this.tui.requestRender();
				return;
			}
		}

		if (matchesKey(data, "tab")) {
			if (this.forkModalMode === "new-thread" && this.forkModalField === "dir") {
				const picked = this.forkDirMatches[this.forkDirMatchIdx];
				if (picked) {
					this.forkDirInput = picked;
					this.refreshForkDirMatches();
				}
				this.tui.requestRender();
				return;
			}
			if (this.forkModalMode === "create" || this.forkModalMode === "new-thread") {
				this.forkModalWorktree = !this.forkModalWorktree;
				this.tui.requestRender();
				return;
			}
		}

		if (
			this.forkModalField === "mode" &&
			(ch === " " ||
				ch === "h" ||
				ch === "l" ||
				matchesKey(data, "space") ||
				matchesKey(data, "left") ||
				matchesKey(data, "right"))
		) {
			this.forkModalWorktree = !this.forkModalWorktree;
			this.tui.requestRender();
			return;
		}

		if (matchesKey(data, "enter")) {
			const rawName = this.forkNameInput.trim();
			if (this.forkModalMode === "new-thread") {
				const useWorktree = this.forkModalWorktree;
				const finalName = rawName || (useWorktree ? "Worktree thread" : "New thread");
				let rawDir = this.forkDirInput.trim();
				const highlightedDir = this.forkDirMatches[this.forkDirMatchIdx];
				if (highlightedDir) {
					const looksLikePath =
						rawDir.startsWith("/") ||
						rawDir.startsWith("~") ||
						rawDir.startsWith(".") ||
						rawDir.includes("/");
					if (!rawDir || !looksLikePath || (this.forkModalField === "dir" && this.forkDirMatchIdx > 0)) {
						rawDir = highlightedDir;
					}
				}
				this.forkModalOpen = false;
				this.forkModalWorktree = false;
				this.forkModalField = "name";
				this.forkNameInput = "";
				this.forkDirInput = "";
				this.forkDirMatches = [];
				this.forkDirMatchIdx = 0;
				this.forkModalCheckpointId = undefined;
				const opts: { worktree?: boolean; cwd?: string } = {};
				if (useWorktree) opts.worktree = true;
				if (rawDir) opts.cwd = rawDir;
				this.callbacks.onCreateThread?.(finalName, Object.keys(opts).length > 0 ? opts : undefined);
				this.tui.requestRender();
				return;
			}
			if (this.forkModalMode === "rename") {
				const targetPath = this.forkRenameTargetPath;
				const isCurrent = this.forkRenameIsCurrent;
				const fallback = this.forkRenameLabel || "Renamed fork";
				this.forkModalOpen = false;
				this.forkNameInput = "";
				this.forkModalField = "name";
				this.forkRenameTargetPath = undefined;
				this.forkRenameLabel = undefined;
				if (targetPath && (rawName || fallback)) {
					this.callbacks.onRenameFork?.(targetPath, rawName || fallback, isCurrent);
				}
				this.tui.requestRender();
				return;
			}
			const ckpt = this.checkpoints.getById(this.forkModalCheckpointId) ?? this.syncSelectedCheckpoint();
			const finalName = rawName || (ckpt ? `Fork of ${ckpt.title}` : "Forked conversation");
			const useWorktree = this.forkModalWorktree;
			this.forkModalOpen = false;
			this.forkModalWorktree = false;
			this.forkModalField = "name";
			this.forkNameInput = "";
			this.forkModalCheckpointId = undefined;
			if (ckpt) {
				if (useWorktree) {
					this.callbacks.onForkCheckpoint?.(ckpt.id, finalName, { worktree: true });
				} else {
					this.callbacks.onForkCheckpoint?.(ckpt.id, finalName);
				}
			}
			this.tui.requestRender();
			return;
		}

		if (this.forkModalField === "mode") return;

		const editingDir = this.forkModalMode === "new-thread" && this.forkModalField === "dir";
		const getVal = () => (editingDir ? this.forkDirInput : this.forkNameInput);
		const setVal = (next: string) => {
			if (editingDir) {
				this.forkDirInput = next;
				this.refreshForkDirMatches();
			} else {
				this.forkNameInput = next;
			}
		};

		const pasted = extractBracketedPasteText(data);
		if (pasted !== undefined) {
			const clean = pasted.replace(/\n+/g, editingDir ? "" : " ").trim();
			if (clean) {
				setVal(getVal() + clean);
				this.tui.requestRender();
			}
			return;
		}
		if (matchesKey(data, "ctrl+backspace") || matchesKey(data, "ctrl+w") || data === "\x08" || data === "\x17") {
			const cur = getVal();
			const cut = findPrevWordBoundary(cur, cur.length);
			setVal(cur.slice(0, cut));
			this.tui.requestRender();
			return;
		}
		if (matchesKey(data, "backspace") || data === "\x7f") {
			const cur = getVal();
			setVal(cur.slice(0, prevCodePointIndex(cur, cur.length)));
			this.tui.requestRender();
			return;
		}
		if (matchesKey(data, "ctrl+u")) {
			setVal("");
			this.tui.requestRender();
			return;
		}
		if (ch !== undefined) {
			setVal(getVal() + ch);
			this.tui.requestRender();
		}
	}

	private getThreadPickerMatches(): ThreadNode[] {
		const all = this.getAllThreads().filter((n) => n.kind !== "project");
		const q = this.threadPickerQuery.trim();
		if (!q) {
			return [...all].sort((a, b) => {
				if (a.resolved !== b.resolved) return a.resolved ? 1 : -1;
				return b.modifiedMs - a.modifiedMs;
			});
		}
		const scored: Array<{ node: ThreadNode; score: number }> = [];
		for (const node of all) {
			const hay = `${node.projectName ?? ""} ${node.name} ${node.kind} ${node.worktreeBranch ?? ""} ${node.model ?? ""} ${node.cwd} ${node.status} ${node.resolved ? "history resolved" : "active global"}`;
			const hit = fuzzyMatch(q, hay);
			if (hit.matches) scored.push({ node, score: hit.score + (node.resolved ? 50 : 0) });
		}
		scored.sort((a, b) => a.score - b.score);
		return scored.map((s) => s.node);
	}

	private handleThreadPickerInput(data: string, ch: string | undefined): void {
		if (matchesKey(data, "escape") || matchesKey(data, "ctrl+t")) {
			this.threadPickerOpen = false;
			this.tui.requestRender();
			return;
		}
		const matches = this.getThreadPickerMatches();
		if (matchesKey(data, "down") || matchesKey(data, "ctrl+n")) {
			if (matches.length > 0) this.threadPickerIdx = (this.threadPickerIdx + 1) % matches.length;
			this.tui.requestRender();
			return;
		}
		if (matchesKey(data, "up") || matchesKey(data, "ctrl+p")) {
			if (matches.length > 0) {
				this.threadPickerIdx = (this.threadPickerIdx - 1 + matches.length) % matches.length;
			}
			this.tui.requestRender();
			return;
		}
		if (matchesKey(data, "enter")) {
			const hit = matches[this.threadPickerIdx];
			this.threadPickerOpen = false;
			if (hit) {
				if (hit.resolved) this.callbacks.onUnresolveThread?.(hit);
				else this.activateThreadNode(hit);
			}
			this.tui.requestRender();
			return;
		}
		const pasted = extractBracketedPasteText(data);
		if (pasted !== undefined) {
			const clean = pasted.replace(/\n+/g, " ");
			if (clean) {
				this.threadPickerQuery += clean;
				this.threadPickerIdx = 0;
				this.tui.requestRender();
			}
			return;
		}
		if (matchesKey(data, "ctrl+backspace") || matchesKey(data, "ctrl+w") || data === "\x08" || data === "\x17") {
			const cut = findPrevWordBoundary(this.threadPickerQuery, this.threadPickerQuery.length);
			this.threadPickerQuery = this.threadPickerQuery.slice(0, cut);
			this.threadPickerIdx = 0;
			this.tui.requestRender();
			return;
		}
		if (matchesKey(data, "backspace") || data === "\x7f") {
			this.threadPickerQuery = this.threadPickerQuery.slice(0, prevCodePointIndex(this.threadPickerQuery, this.threadPickerQuery.length));
			this.threadPickerIdx = 0;
			this.tui.requestRender();
			return;
		}
		if (matchesKey(data, "ctrl+u")) {
			this.threadPickerQuery = "";
			this.threadPickerIdx = 0;
			this.tui.requestRender();
			return;
		}
		if (ch !== undefined) {
			this.threadPickerQuery += ch;
			this.threadPickerIdx = 0;
			this.tui.requestRender();
		}
	}

	private handleQuickJumpInput(data: string, ch: string | undefined): void {
		if (matchesKey(data, "escape") || matchesKey(data, "ctrl+j")) {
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
		const pasted = extractBracketedPasteText(data);
		if (pasted !== undefined) {
			const clean = pasted.replace(/\n+/g, " ");
			if (clean) {
				this.quickJumpQuery += clean;
				this.quickJumpIdx = 0;
				this.tui.requestRender();
			}
			return;
		}
		if (matchesKey(data, "ctrl+backspace") || matchesKey(data, "ctrl+w") || data === "\x08" || data === "\x17") {
			const cut = findPrevWordBoundary(this.quickJumpQuery, this.quickJumpQuery.length);
			this.quickJumpQuery = this.quickJumpQuery.slice(0, cut);
			this.quickJumpIdx = 0;
			this.tui.requestRender();
			return;
		}
		if (matchesKey(data, "backspace") || data === "\x7f") {
			this.quickJumpQuery = this.quickJumpQuery.slice(0, prevCodePointIndex(this.quickJumpQuery, this.quickJumpQuery.length));
			this.quickJumpIdx = 0;
			this.tui.requestRender();
			return;
		}
		if (matchesKey(data, "ctrl+u")) {
			this.quickJumpQuery = "";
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

		if (this.presetsModal.isOpen()) {
			this.panelSelection = undefined;
			return this.presetsModal.handleMouse(event);
		}

		if (this.taskboardHub.isAnyModalOpen()) {
			this.panelSelection = undefined;
			const handled = this.taskboardHub.handleMouse(event);
			return { handled: true, render: handled };
		}

		if (this.taskboardHub.isDiffReviewActive()) {
			this.panelSelection = undefined;
			const handled = this.taskboardHub.handleMouse(event);
			if (!this.taskboardHub.isDiffReviewActive()) {
				this.syncDiffFileIndexFromReview();
			}
			return { handled: true, render: handled };
		}

		if (event.type === "wheel") {
			this.panelSelection = undefined;
			const delta = (event.wheelDelta ?? 0) > 0 ? 1 : -1;
			if (this.helpOpen) {
				this.helpScroll = Math.max(0, Math.min(this.lastHelpMaxScroll, this.helpScroll + delta * 3));
				return { handled: true, render: true };
			}
			if (this.threadPickerOpen) {
				const matches = this.getThreadPickerMatches();
				if (matches.length > 0) {
					this.threadPickerIdx = Math.max(0, Math.min(matches.length - 1, this.threadPickerIdx + delta));
				}
				return { handled: true, render: true };
			}
			if (this.quickJumpOpen) {
				const matches = this.getQuickJumpMatches();
				if (matches.length > 0) {
					this.quickJumpIdx = Math.max(0, Math.min(matches.length - 1, this.quickJumpIdx + delta));
				}
				return { handled: true, render: true };
			}
			if (this.forkModalOpen) {
				return { handled: true, render: false };
			}
			const wheelOverOutput = () => {
				if (this.outputTab === "context") {
					const count = this.lastContextItems.length;
					if (count > 0) {
						this.contextSelectedIdx = Math.max(
							0,
							Math.min(count - 1, this.contextSelectedIdx + delta),
						);
					}
					return;
				}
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
				if (pane === "session" && this.hasThreadTree()) {
					this.scrollThreadsViewport(delta * 3);
					return { handled: true, render: true };
				}
				if (pane === "checkpoints") {
					if (this.ckptFilter === "forks") this.moveForkCursor(delta > 0 ? 1 : -1);
					else this.jumpCheckpointDelta(delta > 0 ? 1 : -1);
					return { handled: true, render: true };
				}
				if (pane === "extensions") {
					if (this.extInspectorFocused) {
						this.scrollExtensionInspector(this.extensionsTab === "mcp" ? delta : delta * 3);
						return { handled: true, render: true };
					}
					const items = this.getFilteredExtensions();
					if (items.length > 0) {
						this.moveExtensionsCursor(items, delta);
					}
					return { handled: true, render: true };
				}
				wheelOverOutput();
				return { handled: true, render: true };
			}
			if (event.x >= this.layoutMeta.rightStartX) {
				if (this.activeFocus === "extensions" && !this.isExtensionsEffectivelyCollapsed()) {
					this.scrollExtensionInspector(this.extensionsTab === "mcp" ? delta : delta * 3);
					return { handled: true, render: true };
				}
				wheelOverOutput();
				return { handled: true, render: true };
			}
			if (
				this.layoutMeta.threadsWidth > 6 &&
				event.x < this.layoutMeta.threadsWidth &&
				this.hasThreadTree()
			) {
				this.scrollThreadsViewport(delta * 3);
				return { handled: true, render: true };
			}
			if (event.x >= this.layoutMeta.midStartX && event.x < this.layoutMeta.rightStartX) {
				if (event.y >= this.layoutMeta.ckptStartY && event.y < this.layoutMeta.ckptEndY) {
					if (this.ckptFilter === "forks") this.moveForkCursor(delta > 0 ? 1 : -1);
					else this.jumpCheckpointDelta(delta > 0 ? 1 : -1);
					return { handled: true, render: true };
				}
				if (
					!this.isExtensionsEffectivelyCollapsed() &&
					event.y >= this.layoutMeta.extStartY &&
					event.y < this.layoutMeta.extEndY
				) {
					const items = this.getFilteredExtensions();
					if (items.length > 0) {
						this.moveExtensionsCursor(items, delta);
					}
					return { handled: true, render: true };
				}
			}
			return { handled: true, render: false };
		}

		if (event.button !== "left") return undefined;

		if (event.type === "press") {
			const hadSel = Boolean(this.panelSelection && getNormalizedSelection(this.panelSelection));
			const rect = findPanelRectAt(this.panelRects, event.x, event.y);
			if (rect) {
				this.panelSelection = {
					rect,
					anchorX: event.x,
					anchorY: event.y,
					focusX: event.x,
					focusY: event.y,
					dragging: false,
				};
			} else {
				this.panelSelection = undefined;
			}
			return { handled: true, capture: true, render: hadSel };
		}

		if (event.type === "drag") {
			if (!this.panelSelection) {
				return { handled: true, render: false };
			}
			const clamped = clampToPanelRect(this.panelSelection.rect, event.x, event.y);
			this.panelSelection.focusX = clamped.x;
			this.panelSelection.focusY = clamped.y;
			this.panelSelection.dragging = true;
			return { handled: true, capture: true, render: true };
		}

		if (event.type === "release") {
			if (this.panelSelection?.dragging) {
				const clamped = clampToPanelRect(this.panelSelection.rect, event.x, event.y);
				this.panelSelection.focusX = clamped.x;
				this.panelSelection.focusY = clamped.y;
				this.panelSelection.dragging = false;
				const text = extractPanelSelectionText(this.lastRenderedScreen, this.panelSelection);
				if (text) {
					this.copyTextWithToast(text);
				} else {
					this.panelSelection = undefined;
				}
				return { handled: true, render: true };
			}
			const hadSel = Boolean(this.panelSelection && getNormalizedSelection(this.panelSelection));
			this.panelSelection = undefined;
			return { handled: true, render: hadSel };
		}

		if (event.type !== "click") {
			return undefined;
		}

		this.panelSelection = undefined;
		for (let i = this.hitRegions.length - 1; i >= 0; i--) {
			const r = this.hitRegions[i]!;
			if (
				event.x >= r.x &&
				event.x < r.x + r.width &&
				event.y >= r.y &&
				event.y < r.y + r.height
			) {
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
			case "disable_lazypi":
				this.callbacks.onDisableLazyPi?.();
				return;
			case "toggle_ext_collapse":
				this.focusPane("extensions");
				return;
			case "select_ckpt_filter": {
				this.focusPane("checkpoints");
				this.selectCheckpointFilter(action.filter);
				return;
			}
			case "select_ckpt":
				this.focusPane("checkpoints");
				this.selectCheckpointById(action.id);
				return;
			case "select_thread_filter":
				this.focusPane("session");
				this.setThreadFilter(action.filter);
				return;
			case "toggle_thread_collapse":
				this.focusPane("session");
				if (this.collapsedThreadPaths.has(action.sessionPath)) {
					this.collapsedThreadPaths.delete(action.sessionPath);
				} else {
					this.collapsedThreadPaths.add(action.sessionPath);
				}
				this.callbacks.onThreadUiStateChange?.();
				return;
			case "select_thread": {
				this.focusPane("session");
				const visible = this.getVisibleThreads();
				this.syncThreadCursor(visible);
				const idx = visible.findIndex((t) => t.sessionPath === action.sessionPath);
				if (idx < 0) return;
				const target = visible[idx]!;
				if (action.activate || this.threadCursor === idx) {
					this.threadCursor = idx;
					this.selectedThreadPath = target.sessionPath;
					if (target.kind === "project") {
						if (this.collapsedThreadPaths.has(target.sessionPath)) {
							this.collapsedThreadPaths.delete(target.sessionPath);
						} else {
							this.collapsedThreadPaths.add(target.sessionPath);
						}
						this.callbacks.onThreadUiStateChange?.();
						return;
					}
					if (target.resolved) this.callbacks.onUnresolveThread?.(target);
					else this.activateThreadNode(target);
					return;
				}
				this.threadCursor = idx;
				this.selectedThreadPath = target.sessionPath;
				this.outputScroll = 0;
				this.transcriptCursor = 0;
				return;
			}
			case "accept_thread_picker": {
				this.threadPickerOpen = false;
				const target = this.getAllThreads().find((t) => t.sessionPath === action.sessionPath);
				if (target) {
					if (target.resolved) this.callbacks.onUnresolveThread?.(target);
					else this.activateThreadNode(target);
				}
				return;
			}
			case "jump_attention_thread":
				this.handleStyleBThreadChord("a");
				return;
			case "select_fork": {
				this.focusPane("checkpoints");
				const forks = this.callbacks.getForkTree?.() ?? [];
				const target = forks[action.index];
				if (!target) return;
				if ((action.activate || this.forkCursor === action.index) && !target.isCurrent && !target.isSynthetic && target.path) {
					this.forkCursor = action.index;
					this.callbacks.onSwitchFork?.(target.path);
					return;
				}
				this.forkCursor = action.index;
				this.outputScroll = 0;
				this.transcriptCursor = 0;
				return;
			}
			case "select_ext_tab":
				this.selectExtensionsTab(action.tab);
				return;
			case "select_ext_row": {
				const wasOnHeader = this.selectedSkillGroup !== undefined;
				this.focusPane("extensions");
				this.extInspectorFocused = false;
				this.selectedSkillGroup = undefined;
				if (action.toggle || (!wasOnHeader && this.extCursor === action.index)) {
					this.extCursor = action.index;
					this.toggleExtensionAt(action.index);
				} else {
					this.extCursor = action.index;
				}
				return;
			}
			case "toggle_skill_group":
				this.focusPane("extensions");
				this.extInspectorFocused = false;
				this.toggleSkillGroupCollapse(action.group, true);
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
			case "toggle_all_skills":
				this.focusPane("extensions");
				this.toggleAllSkills();
				return;
			case "toggle_mcp_scope":
				this.focusPane("extensions");
				this.toggleMcpScope();
				return;
			case "select_mcp_tool": {
				this.focusPane("extensions");
				this.extInspectorFocused = true;
				this.mcpToolCursor = action.toolIndex;
				const srv = (this.extensions.getMcpServers?.() ?? []).find(
					(s) => s.name === action.serverName,
				);
				const tool = srv?.tools[action.toolIndex];
				if (srv && tool && action.toggle) {
					const res = this.extensions.toggleMcpTool?.(srv.name, tool.name);
					if (res) {
						if ("ok" in res && !res.ok) this.showToast(res.message);
						else this.notifyPrefixMutation(res.message, `toggled MCP tool ${srv.name}:${tool.name}`);
					}
				}
				return;
			}
			case "select_output_tab":
				this.focusPane("output");
				this.setOutputTab(action.tab);
				return;
			case "select_context_tile":
				this.focusPane("output");
				if (action.zoom && this.contextSelectedIdx === action.index) {
					this.drillIntoContextTile(action.index);
				} else {
					this.contextSelectedIdx = action.index;
				}
				return;
			case "toggle_context_window_mode":
				this.focusPane("output");
				this.contextShowWindowFree = !this.contextShowWindowFree;
				if (this.contextDrillPath.length === 0) {
					this.contextSelectedIdx = 0;
				}
				this.syncContextItemsForInput();
				return;
			case "context_zoom_out":
				this.focusPane("output");
				this.zoomOutContextTreemap();
				return;
			case "select_transcript_line": {
				this.focusPane("output");
				this.pendingJumpToCheckpointId = undefined;
				const maxIdx = Math.max(0, this.lastOutputTotalLines - 1);
				this.transcriptCursor = Math.max(0, Math.min(maxIdx, action.lineIndex));
				this.followLive =
					this.transcriptCursor >= maxIdx &&
					(this.lastOutputMaxScroll === 0 || this.outputScroll >= this.lastOutputMaxScroll);
				this.syncCheckpointFromTranscriptScroll();
				return;
			}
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
			case "toggle_tool": {
				const headerIdx =
					this.outputTab === "transcript"
						? this.findToolHeaderLine(action.checkpointId, action.toolIndex)
						: -1;
				this.toggleToolExpandedById(action.checkpointId, action.toolIndex);
				if (this.outputTab === "transcript") {
					this.focusPane("output");
					this.pendingJumpToCheckpointId = undefined;
					this.followLive = false;
					const targetLine =
						headerIdx >= 0 && action.lineIndex !== undefined && action.lineIndex > headerIdx
							? headerIdx
							: (action.lineIndex ?? headerIdx);
					if (targetLine >= 0) {
						const maxIdx = Math.max(0, this.lastOutputTotalLines - 1);
						this.transcriptCursor = Math.max(0, Math.min(maxIdx, targetLine));
						if (this.transcriptCursor < this.outputScroll) {
							this.outputScroll = this.transcriptCursor;
						}
					}
					this.syncCheckpointFromTranscriptScroll();
				}
				return;
			}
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
			case "toggle_autocomplete_recall":
				this.toggleAutoRecallThread();
				this.activeFocus = "prompt";
				return;
			case "accept_quickjump":
				this.ckptFilter = "all";
				this.selectCheckpointById(action.id);
				this.quickJumpOpen = false;
				this.focusPane("output");
				return;
			case "focus_fork_field":
				if (this.forkModalOpen && this.forkModalMode !== "rename") {
					this.forkModalField = action.field;
					this.resetCursorBlink();
				}
				return;
			case "set_fork_worktree":
				if (this.forkModalOpen && this.forkModalMode !== "rename") {
					this.forkModalField = "mode";
					this.forkModalWorktree = action.worktree;
					this.resetCursorBlink();
				}
				return;
			case "select_fork_dir":
				if (this.forkModalOpen && this.forkModalMode === "new-thread") {
					const chosen = this.forkDirMatches[action.index];
					if (chosen) {
						this.forkDirInput = chosen;
						this.forkDirMatchIdx = action.index;
						this.refreshForkDirMatches();
						this.forkModalField = "dir";
						this.resetCursorBlink();
					}
				}
				return;
			case "noop":
				return;
			case "close_modal":
				this.forkModalOpen = false;
				this.quickJumpOpen = false;
				this.threadPickerOpen = false;
				this.helpOpen = false;
				this.helpScroll = 0;
				this.presetsModal.close();
				return;
			case "open_help":
				this.helpOpen = true;
				this.helpScroll = 0;
				return;
			case "open_quickjump":
				this.openQuickJump();
				return;
			case "open_quota":
				this.openQuotaModal();
				return;
			case "open_btw":
				this.openBtwOverlay();
				return;
		}
	}

	// ── Lazygit-Style Rendering (Flush top panes, 1-line lists, calm spacing) ─

	render(width: number): string[] {
		const safeWidth = Math.max(36, width);
		const termHeight = Math.max(12, this.tui.terminal.rows || 36);
		this.hitRegions = [];
		this.panelRects = [];

		const meta = this.callbacks.getSessionMeta();
		const selectedCkpt = this.syncSelectedCheckpoint();
		const counts = this.extensions.getCounts();
		const latestCkpt = this.checkpoints.getLatest();
		const livePhase = latestCkpt?.streaming
			? latestCkpt.livePhase
			: meta.bashRunning
				? "bash"
				: undefined;
		const btwStreaming = this.taskboardHub.btwOverlay.isStreaming();
		this.syncStreamAnimation(Boolean((meta.streaming && !meta.awaitingUserAnswer) || btwStreaming));

		const narrow = safeWidth < 76;
		const rawDockHeight = Math.max(
			0,
			Math.floor(this.callbacks.getBottomOverlayHeight?.() ?? 0),
		);
		const dockedAboveOverlay = rawDockHeight > 0 && termHeight - rawDockHeight >= 7;
		this.dockedOverlayHeight = dockedAboveOverlay ? rawDockHeight : 0;

		const showStatusStrip = dockedAboveOverlay || termHeight >= 18;
		const statusHeight = showStatusStrip ? 1 : 0;
		const footerHeight = dockedAboveOverlay ? 0 : 1;
		const availableHeight = dockedAboveOverlay ? termHeight - rawDockHeight : termHeight;
		const maxPromptInnerLines = Math.max(
			1,
			Math.min(8, Math.floor((availableHeight - statusHeight - footerHeight) * 0.35)),
		);
		const promptHeight = dockedAboveOverlay
			? 0
			: this.prompt.measureBoxHeight(safeWidth, maxPromptInnerLines);
		const mainHeight = Math.max(5, availableHeight - promptHeight - statusHeight - footerHeight);

		let workspaceLines: string[];
		if (this.zenMode) {
			this.layoutMeta = {
				width: safeWidth,
				height: termHeight,
				narrow: false,
				leftWidth: 0,
				threadsWidth: 0,
				midStartX: 0,
				midWidth: 0,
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
				threadsWidth: safeWidth,
				midStartX: 0,
				midWidth: safeWidth,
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
		} else if (this.isThreadsOwnedHere()) {
			// 3-column layout: [1] Threads (auto-minimizes to borderless left strip when unfocused) | [2] Checkpoints + [3] Skills | [4] Output
			const threadsExpanded = this.isThreadsFocused();
			const maxThreadsW = Math.max(18, Math.floor(safeWidth * 0.38));
			const threadsWidth = threadsExpanded
				? Math.max(18, Math.min(maxThreadsW, Math.round(safeWidth * this.threadsWidthRatio)))
				: 6;
			const maxMidW = Math.max(20, safeWidth - threadsWidth - 26);
			const midWidth = Math.max(
				20,
				Math.min(
					maxMidW,
					Math.round(safeWidth * this.sidebarWidthRatio * (threadsExpanded ? 0.8 : 0.9)),
				),
			);
			const midStartX = threadsWidth + 1;
			const rightStartX = midStartX + midWidth + 1;
			const rightWidth = Math.max(20, safeWidth - rightStartX);

			this.layoutMeta = {
				width: safeWidth,
				height: termHeight,
				narrow: false,
				leftWidth: threadsWidth + 1 + midWidth,
				threadsWidth,
				midStartX,
				midWidth,
				mainStartY: 0,
				mainHeight,
				ckptStartY: 0,
				ckptEndY: 0,
				extStartY: 0,
				extEndY: 0,
				rightStartX,
			};

			// Compute filtered extensions at most once per frame (shared by [3] list & [4] inspector)
			const filteredExt = !this.isExtensionsEffectivelyCollapsed()
				? this.getFilteredExtensions()
				: undefined;

			const threadsLines = threadsExpanded
				? this.renderStatusPane(threadsWidth, mainHeight, 0, meta, selectedCkpt, counts)
				: this.renderMinimizedThreadsRail(threadsWidth, mainHeight, 0);
			const midLines = this.renderMiddleRail(
				midStartX,
				midWidth,
				mainHeight,
				selectedCkpt,
				counts,
				filteredExt,
			);
			const rightLines = this.renderRightRail(
				rightStartX,
				0,
				rightWidth,
				mainHeight,
				meta,
				selectedCkpt,
				false,
				filteredExt,
			);
			const leftCombined = joinColumns(threadsLines, midLines, threadsWidth, midWidth, 1);
			workspaceLines = joinColumns(leftCombined, rightLines, threadsWidth + 1 + midWidth, rightWidth, 1);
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
				threadsWidth: 0,
				midStartX: 0,
				midWidth: leftWidth,
				mainStartY: 0,
				mainHeight,
				ckptStartY: 0,
				ckptEndY: 0,
				extStartY: 0,
				extEndY: 0,
				rightStartX: leftWidth + 1,
			};

			// Compute filtered extensions at most once per frame (shared by [3] list & [4] inspector)
			const filteredExt = !this.isExtensionsEffectivelyCollapsed()
				? this.getFilteredExtensions()
				: undefined;

			const leftLines = this.renderLeftRail(
				leftWidth,
				mainHeight,
				meta,
				selectedCkpt,
				counts,
				filteredExt,
			);
			const rightLines = this.renderRightRail(
				leftWidth + 1,
				0,
				rightWidth,
				mainHeight,
				meta,
				selectedCkpt,
				false,
				filteredExt,
			);
			workspaceLines = joinColumns(leftLines, rightLines, leftWidth, rightWidth, 1);
		}

		const promptTargetThread = this.getFocusedPreviewThread();
		const promptStartY = mainHeight;
		const promptLines = dockedAboveOverlay
			? []
			: this.prompt.renderPromptBox({
					width: safeWidth,
					focused: this.activeFocus === "prompt",
					streaming: meta.streaming,
					streamingPhase: livePhase,
					awaitingUserAnswer: meta.awaitingUserAnswer,
					spinnerFrame: this.streamSpinnerFrame,
					maxInnerLines: maxPromptInnerLines,
					targetThreadLabel: promptTargetThread?.name,
				});
		if (!dockedAboveOverlay) {
			this.hitRegions.push({
				x: 0,
				y: promptStartY,
				width: safeWidth,
				height: promptLines.length,
				action: { type: "focus_prompt" },
			});
			this.panelRects.push({
				id: "prompt",
				x: 1,
				y: promptStartY + 1,
				width: Math.max(1, safeWidth - 2),
				height: Math.max(1, promptLines.length - 2),
			});
		}

		const bottomMetaLines: string[] = [];
		if (showStatusStrip) {
			const statusY = promptStartY + promptLines.length;
			const pendingExt = this.extensions.getPendingChangeCount();
			const pendingTag = pendingExt > 0 ? ` (${pendingExt} pending)` : "";
			const branchPart = meta.git.branch ? ` (${meta.git.branch})` : "";
			const cwdShort = meta.cwdLabel.split("/").filter(Boolean).at(-1) ?? meta.cwdLabel;
			const toastColor = this.toastLevel === "error" ? PALETTE.danger : PALETTE.accent;
			const toastText =
				this.toastMessage && Date.now() < this.toastUntil
					? paint(this.toastMessage, toastColor, PALETTE.bold)
					: "";
			const toast = toastText ? ` · ${toastText}` : "";
			const askHeaders =
				meta.askUserHeaders && meta.askUserHeaders.length > 0
					? ` (${meta.askUserHeaders.join(" · ")})`
					: "";
			const threadAttn = this.hasThreadTree() ? countThreadAttention(this.getAllThreads()) : undefined;
			const blockedTag =
				threadAttn && threadAttn.blocked > 0
					? paint(`!${threadAttn.blocked} blocked${threadAttn.firstBlockedName ? ` (${threadAttn.firstBlockedName})` : ""} · ga`, PALETTE.danger, PALETTE.bold)
					: "";
			const attnTag = threadAttn
				? blockedTag
					? ` ${blockedTag}`
					: threadAttn.working > 1 || (threadAttn.working > 0 && !meta.streaming)
						? ` ${paint(`● ${threadAttn.working} working · ^T`, PALETTE.accent)}`
						: threadAttn.done > 0
							? ` ${paint(`${threadAttn.done} done · ga`, PALETTE.success)}`
							: ""
				: "";
			const urgentAlert = meta.awaitingUserAnswer
				? paint(`● Awaiting answer${askHeaders}`, PALETTE.danger, PALETTE.bold)
				: blockedTag;
			const liveDot = meta.awaitingUserAnswer
				? ` ${paint(`● Awaiting answer${askHeaders}`, PALETTE.danger, PALETTE.bold)}`
				: attnTag;

			const dockedHeaders =
				meta.askUserHeaders && meta.askUserHeaders.length > 0
					? ` · ${meta.askUserHeaders.join(" · ")}`
					: "";
			const subagentCompact = this.subagentMode && this.zenMode && !dockedAboveOverlay;
			const subStatusDot = meta.awaitingUserAnswer
				? paint(`● Awaiting answer${askHeaders}`, PALETTE.danger, PALETTE.bold)
				: meta.streaming
					? paint("● Working", PALETTE.accent, PALETTE.bold)
					: paint(`${getGlyphs().check} Idle`, PALETTE.success);
			const leftMeta =
				dockedAboveOverlay && meta.awaitingUserAnswer
					? `${paint("● Awaiting answer", PALETTE.danger, PALETTE.bold)}${dockedHeaders ? paint(dockedHeaders, PALETTE.ink) : ""}${toast}`
					: subagentCompact
						? toastText
							? `${toastText} · ${subStatusDot}`
							: `${subStatusDot} ${paint(`· ${cwdShort}${branchPart}`, PALETTE.inkMuted)}`
						: toastText
							? toastText
							: urgentAlert
								? `${urgentAlert} ${paint(`· ${cwdShort}${branchPart}`, PALETTE.inkMuted)}`
								: safeWidth < 96
									? `${paint(`${cwdShort}${branchPart}${pendingTag}`, PALETTE.inkMuted)}${liveDot}`
									: `${paint(`${meta.cwdLabel}${branchPart}${pendingTag}`, PALETTE.inkMuted)}${liveDot}`;
			const dockedRight =
				`${paint("scroll above", PALETTE.inkMuted)}${paint(" · ", PALETTE.border)}` +
				`${paint("Ctrl+]", PALETTE.ink, PALETTE.bold)} ${paint("collapse", PALETTE.inkMuted)}${paint(" · ", PALETTE.border)}` +
				`${paint("Esc", PALETTE.ink, PALETTE.bold)} ${paint("cancel", PALETTE.inkMuted)}`;
			const cacheSummary = meta.cacheSummary ?? this.checkpoints.getCacheSummary();
			let cacheBadge = "";
			if (!dockedAboveOverlay && cacheSummary) {
				if (cacheSummary.lastTurnMissed) {
					const pct = Math.round(cacheSummary.lastHitRate * 100);
					cacheBadge = paint(`!cache miss ${pct}%`, PALETTE.danger, PALETTE.bold);
				} else if (cacheSummary.pendingPrefixBustReason && cacheSummary.isWarm) {
					cacheBadge = paint("~cache bust", PALETTE.accent, PALETTE.bold);
				} else if (
					cacheSummary.turnCount > 0 &&
					(cacheSummary.totalCacheRead > 0 || cacheSummary.totalCacheWrite > 0)
				) {
					const pct = Math.round(cacheSummary.hitRate * 100);
					const col = pct >= 75 ? PALETTE.success : pct >= 40 ? PALETTE.accent : PALETTE.danger;
					cacheBadge = paint(`${pct}% cache`, col);
				}
			}
			const ctxPercent = parseContextPercentFromMeta(meta);
			const sharedBarWidth = safeWidth < 76 ? 6 : 8;
			const ctxBar = renderContextFillBar(ctxPercent, sharedBarWidth, true);
			const ctxLabelled = `${paint("ctx", PALETTE.inkMuted)} ${ctxBar}`;
			const dotSep = paint(" · ", PALETTE.border);
			const cacheBeforeCtx = cacheBadge ? `${cacheBadge}${dotSep}` : "";
			const rightMeta = dockedAboveOverlay
				? dockedRight
				: safeWidth < 56
					? `${cacheBadge ? `${cacheBadge} ` : ""}${ctxBar}`
					: safeWidth < 76
						? `${cacheBeforeCtx}${ctxBar}`
						: safeWidth < 96
							? `${paint(meta.modelLabel, PALETTE.ink)}${dotSep}${cacheBeforeCtx}${ctxLabelled}`
							: `${paint(`${meta.modelLabel} (${meta.thinkingLevel})`, PALETTE.ink)}${dotSep}${paint(meta.costLabel, PALETTE.ink)}${dotSep}${cacheBeforeCtx}${ctxLabelled}`;
			if (!dockedAboveOverlay && visibleWidth(rightMeta) + 1 <= safeWidth) {
				const rightEndX = safeWidth - 1;
				// Rightmost: Context fill bar (clickable -> Context tab)
				const activeCtxToken = safeWidth >= 76 ? ctxLabelled : ctxBar;
				const barW = visibleWidth(activeCtxToken);
				const barX = rightEndX - barW;
				if (barX >= 0) {
					this.hitRegions.push({
						x: barX,
						y: statusY,
						width: barW,
						height: 1,
						action: { type: "select_output_tab", tab: "context" },
					});
				}
				// Immediately to the left of Context bar: cache badge (clickable -> Context tab)
				if (cacheBadge) {
					const sepW = safeWidth < 56 ? 1 : visibleWidth(dotSep);
					const badgeW = visibleWidth(cacheBadge);
					const badgeX = barX - sepW - badgeW;
					if (badgeX >= 0) {
						this.hitRegions.push({
							x: badgeX,
							y: statusY,
							width: badgeW,
							height: 1,
							action: { type: "select_output_tab", tab: "context" },
						});
					}
				}
			}
			bottomMetaLines.push(fillRow(` ${leftMeta}`, `${rightMeta} `, safeWidth));
		}

		const footerLines: string[] = [];
		if (!dockedAboveOverlay) {
			const footerY = promptStartY + promptLines.length + bottomMetaLines.length;
			const quotaSnapshots = this.callbacks.getQuotaSnapshots?.() ?? [];
			const sharedBarWidth = safeWidth < 76 ? 6 : 8;
			const footerQuotaBar =
				quotaSnapshots.length > 0 && safeWidth >= 68
					? formatActiveFiveHourQuotaBar(quotaSnapshots, {
							provider: meta.modelProvider,
							modelId: meta.modelLabel,
							barWidth: sharedBarWidth,
							padPercent: true,
							showReset: true,
						})
					: "";
			const footerQuotaBarCompact =
				quotaSnapshots.length > 0 && safeWidth >= 68
					? formatActiveFiveHourQuotaBar(quotaSnapshots, {
							provider: meta.modelProvider,
							modelId: meta.modelLabel,
							barWidth: sharedBarWidth,
							padPercent: true,
							showReset: false,
						})
					: "";
			const { left: navLeft, right: navRight } = this.buildNavInstructions(
				safeWidth,
				footerY,
				selectedCkpt?.id,
				footerQuotaBar,
				footerQuotaBarCompact,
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
			dimBackdropScreen(screen);
			this.activeSubmenuModal = compositePiSubmenuModal(
				screen,
				safeWidth,
				termHeight,
				activeSubmenu,
			);
		} else {
			this.activeSubmenuModal = undefined;
			if (this.wasSubmenuOpen) {
				this.wasSubmenuOpen = false;
				this.callbacks.onSubmenuClosed?.();
			}
			if (!dockedAboveOverlay) {
				if (this.activeFocus === "prompt" && this.prompt.hasSuggestions()) {
					compositeAutocompletePopup({
						screen,
						totalWidth: safeWidth,
						promptStartY,
						items: this.prompt.getSuggestions(),
						selIdx: this.prompt.getSelectedSuggestionIndex(),
						rawQuery: this.prompt.getSuggestionPrefix() || this.prompt.getText(),
						autoRecall: this.autoRecallThread,
						hitRegions: this.hitRegions,
					});
				}
				const hasBlinkingModalInput =
					this.presetsModal.isOpen() ||
					this.taskboardHub.isAnyModalOpen() ||
					(this.taskboardHub.isDiffReviewActive() && Boolean(this.taskboardHub.diffReview.getState().composer?.active)) ||
					this.threadPickerOpen ||
					this.forkModalOpen ||
					this.quickJumpOpen ||
					(this.activeFocus === "extensions" && this.extFilterMode);
				this.syncCursorBlink(hasBlinkingModalInput);
				if (this.presetsModal.isOpen()) {
					dimBackdropScreen(screen);
					this.presetsModal.composite(screen, safeWidth, termHeight, this.cursorBlinkVisible);
				} else if (this.taskboardHub.isAnyModalOpen()) {
					this.taskboardHub.compositeActiveModal(screen, safeWidth, termHeight, this.streamSpinnerFrame);
				} else if (this.taskboardHub.isDiffReviewActive()) {
					this.hitRegions = [];
					return this.taskboardHub.renderFullScreenDiffReview(
						this.getActiveDiffFilesForReview(),
						safeWidth,
						termHeight,
					);
				} else if (this.threadPickerOpen) {
					dimBackdropScreen(screen);
					compositeThreadPickerModal({
						screen,
						totalWidth: safeWidth,
						termHeight,
						matches: this.getThreadPickerMatches(),
						query: this.threadPickerQuery,
						selectedIdx: this.threadPickerIdx,
						cursorVisible: this.cursorBlinkVisible,
						hitRegions: this.hitRegions,
					});
				} else if (this.forkModalOpen) {
					dimBackdropScreen(screen);
					compositeForkModal({
						screen,
						totalWidth: safeWidth,
						termHeight,
						mode: this.forkModalMode,
						isThread: this.forkRenameIsThread,
						worktree: this.forkModalWorktree,
						checkpoint: this.checkpoints.getById(this.forkModalCheckpointId),
						targetLabel: this.forkRenameLabel,
						forkName: this.forkNameInput,
						baseDir: this.forkDirInput,
						activeField: this.forkModalField,
						dirMatches: this.forkDirMatches,
						dirMatchIdx: this.forkDirMatchIdx,
						cursorVisible: this.cursorBlinkVisible,
						hitRegions: this.hitRegions,
					});
				} else if (this.quickJumpOpen) {
					dimBackdropScreen(screen);
					compositeQuickJumpModal({
						screen,
						totalWidth: safeWidth,
						termHeight,
						matches: this.getQuickJumpMatches(),
						quickJumpQuery: this.quickJumpQuery,
						quickJumpIdx: this.quickJumpIdx,
						cursorVisible: this.cursorBlinkVisible,
						hitRegions: this.hitRegions,
					});
				} else if (this.helpOpen) {
					dimBackdropScreen(screen);
					const helpRes = compositeHelpModal(
						screen,
						safeWidth,
						termHeight,
						this.hitRegions,
						this.panelRects,
						this.helpScroll,
						{
							activeFocus: this.activeFocus,
							outputTab: this.outputTab,
							extensionsTab: this.extensionsTab,
							ckptFilter: this.ckptFilter,
							hasThreadTree: this.hasThreadTree(),
						},
					);
					this.lastHelpMaxScroll = helpRes.maxScroll;
					this.helpScroll = Math.min(this.helpScroll, helpRes.maxScroll);
				}
			}
		}

		const finalScreen = screen.slice(0, termHeight);
		this.lastRenderedScreen = finalScreen.slice();
		if (this.panelSelection) {
			applyPanelSelectionHighlight(finalScreen, this.panelSelection);
		}
		return finalScreen;
	}

	private renderZenWorkspace(
		width: number,
		height: number,
		meta: SessionMeta,
		selectedCkpt: Checkpoint | undefined,
	): string[] {
		const totalCkpts = this.checkpoints.getAll().length;
		const ckptTag = selectedCkpt
			? `${paint(selectedCkpt.id, PALETTE.accent, PALETTE.bold)}${paint(`/${totalCkpts}`, PALETTE.inkMuted)}`
			: paint("0 ckpts", PALETTE.inkMuted);

		const isDiffTab = this.outputTab === "diff";
		const allDiffFiles = isDiffTab
			? getAllChangedFiles(this.checkpoints, meta.git, meta.cwd)
			: undefined;
		const ckptDiffFiles = isDiffTab
			? getCheckpointDiffFiles(selectedCkpt, meta.cwd, meta.git)
			: undefined;
		const diffCount = isDiffTab
			? (this.diffScope === "checkpoint" && selectedCkpt ? ckptDiffFiles!.length : allDiffFiles!.length)
			: getActiveDiffCount(this.diffScope, this.checkpoints, selectedCkpt, meta.git, meta.cwd);

		const g = getGlyphs();
		let headerPrefix: string;
		if (this.subagentMode) {
			const curThread = this.getCurrentThreadNode();
			const rawName = this.subagentLabel || curThread?.name || "subagent";
			const maxBadgeW = Math.max(8, Math.min(22, Math.floor(width * 0.26)));
			const shortName = truncateToWidth(rawName, maxBadgeW, "…");
			const glyphColor = meta.awaitingUserAnswer
				? PALETTE.danger
				: meta.streaming
					? PALETTE.accent
					: PALETTE.info;
			headerPrefix = ` ${paint(g.diamond, glyphColor, PALETTE.bold)} ${paint(shortName, PALETTE.info, PALETTE.bold)}  `;
		} else {
			headerPrefix = ` ${paint("π", PALETTE.accent, PALETTE.bold)}  `;
		}
		const headerRight = `${ckptTag} `;
		const prefixW = visibleWidth(headerPrefix);
		const maxLeftW = Math.max(0, width - visibleWidth(headerRight) - 1);
		const availTabsW = Math.max(0, maxLeftW - prefixW);
		const diffWithCount = diffCount > 0 ? `Diff(${diffCount})` : "Diff";
		const zenTabCandidates: Array<{ sep: string; items: Array<[string, OutputTab]> }> = [
			{
				sep: " · ",
				items: [
					["Transcript", "transcript"],
					[diffWithCount, "diff"],
					["Tools", "tools"],
					["Thinking", "thinking"],
					["Context", "context"],
					["Raw", "raw"],
				],
			},
			{
				sep: " · ",
				items: [
					["Chat", "transcript"],
					[diffWithCount, "diff"],
					["Tools", "tools"],
					["Think", "thinking"],
					["Ctx", "context"],
					["Raw", "raw"],
				],
			},
			{
				sep: "·",
				items: [
					["Chat", "transcript"],
					[diffWithCount, "diff"],
					["Tools", "tools"],
					["Think", "thinking"],
					["Ctx", "context"],
					["Raw", "raw"],
				],
			},
			{
				sep: "·",
				items: [
					["Chat", "transcript"],
					["Diff", "diff"],
					["Tools", "tools"],
					["Think", "thinking"],
					["Ctx", "context"],
					["Raw", "raw"],
				],
			},
			{
				sep: "·",
				items: [
					["Chat", "transcript"],
					["Diff", "diff"],
					["Tool", "tools"],
					["Thk", "thinking"],
					["Ctx", "context"],
					["Raw", "raw"],
				],
			},
			{
				sep: "·",
				items: [
					["Ch", "transcript"],
					["Df", "diff"],
					["Tl", "tools"],
					["Th", "thinking"],
					["Cx", "context"],
					["Rw", "raw"],
				],
			},
		];
		const chosenZen =
			zenTabCandidates.find((c) => {
				const w = c.items.reduce((s, [lbl]) => s + lbl.length, 0) + c.sep.length * (c.items.length - 1);
				return w <= availTabsW;
			}) ?? zenTabCandidates[zenTabCandidates.length - 1]!;
		const tabSepRaw = chosenZen.sep;
		const tabLabels = chosenZen.items;
		const tabStr = tabLabels
			.map(([lbl, tab]) =>
				this.outputTab === tab
					? paint(lbl, PALETTE.accent, PALETTE.bold)
					: paint(lbl, PALETTE.inkMuted),
			)
			.join(paint(tabSepRaw, PALETTE.border));
		const headerLeft = `${headerPrefix}${tabStr}`;

		let tx = prefixW;
		for (const [lbl, tab] of tabLabels) {
			if (tx >= maxLeftW) break;
			const hitW = Math.min(lbl.length, maxLeftW - tx);
			if (hitW > 0) {
				this.hitRegions.push({
					x: tx,
					y: 0,
					width: hitW,
					height: 1,
					action: { type: "select_output_tab", tab },
				});
			}
			tx += lbl.length + tabSepRaw.length;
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
		this.panelRects.push({
			id: "output",
			x: 0,
			y: 2,
			width,
			height: bodyHeight,
		});

		const bodyLines = this.renderOutputContentViewport({
			startX: 0,
			startY: 2,
			width,
			height: bodyHeight,
			meta,
			selectedCkpt,
			precomputedDiffs: isDiffTab ? { allFiles: allDiffFiles!, ckptFiles: ckptDiffFiles! } : undefined,
		});

		return [headerLine, ruleLine, ...bodyLines];
	}

	private renderNarrowWorkspace(
		width: number,
		height: number,
		meta: SessionMeta,
		selectedCkpt: Checkpoint | undefined,
		counts: ReturnType<ExtensionsManager["getCounts"]>,
	): string[] {
		const delegated = this.isThreadsDelegated();
		const rawPane: PaneId =
			this.activeFocus === "prompt" ? this.lastWorkspacePane : this.activeFocus;
		const activePane: PaneId = delegated && rawPane === "session" ? "output" : rawPane;
		const allCkpts = this.checkpoints.getAll();

		const sesFull = this.hasThreadTree() ? "[1]Thr" : "[1]Ses";
		const outFull = selectedCkpt ? `[4]${selectedCkpt.id}` : "[4]Out";
		const narrowCandidates: Array<{ sep: string; tabs: Array<{ pane: PaneId; label: string }> }> = [
			{
				sep: " · ",
				tabs: [
					...(delegated ? [] : [{ pane: "session" as const, label: sesFull }]),
					{ pane: "checkpoints", label: `[2]Ckpt(${allCkpts.length})` },
					{ pane: "extensions", label: `[3]Ext(${counts.enabledSkills})` },
					{ pane: "output", label: outFull },
				],
			},
			{
				sep: "·",
				tabs: [
					...(delegated ? [] : [{ pane: "session" as const, label: sesFull }]),
					{ pane: "checkpoints", label: `[2]Ckpt(${allCkpts.length})` },
					{ pane: "extensions", label: `[3]Ext(${counts.enabledSkills})` },
					{ pane: "output", label: outFull },
				],
			},
			{
				sep: "·",
				tabs: [
					...(delegated ? [] : [{ pane: "session" as const, label: sesFull }]),
					{ pane: "checkpoints", label: "[2]Ckpt" },
					{ pane: "extensions", label: "[3]Ext" },
					{ pane: "output", label: outFull },
				],
			},
			{
				sep: "·",
				tabs: [
					...(delegated ? [] : [{ pane: "session" as const, label: this.hasThreadTree() ? "[1]T" : "[1]S" }]),
					{ pane: "checkpoints", label: "[2]C" },
					{ pane: "extensions", label: "[3]E" },
					{ pane: "output", label: "[4]O" },
				],
			},
		];
		const availNarrowW = Math.max(0, width - 2);
		const chosenNarrow =
			narrowCandidates.find((c) => {
				const w = c.tabs.reduce((s, t) => s + t.label.length, 0) + c.sep.length * Math.max(0, c.tabs.length - 1);
				return w <= availNarrowW;
			}) ?? narrowCandidates[narrowCandidates.length - 1]!;
		const tabs = chosenNarrow.tabs;
		const sepRaw = chosenNarrow.sep;
		const tabParts: string[] = [];
		let tx = 1;
		for (const t of tabs) {
			const isActive = activePane === t.pane;
			tabParts.push(
				isActive
					? paint(t.label, PALETTE.accent, PALETTE.bold)
					: paint(t.label, PALETTE.inkMuted),
			);
			if (tx < width) {
				const hitW = Math.min(t.label.length, width - tx);
				if (hitW > 0) {
					this.hitRegions.push({
						x: tx,
						y: 0,
						width: hitW,
						height: 1,
						action: { type: "focus_pane", pane: t.pane },
					});
				}
			}
			tx += t.label.length + sepRaw.length;
		}
		const tabBar = fillRow(` ${tabParts.join(paint(sepRaw, PALETTE.border))}`, "", width);

		const paneHeight = Math.max(4, height - 1);
		let paneLines: string[];
		if (activePane === "session") {
			paneLines = this.renderStatusPane(width, paneHeight, 1, meta, selectedCkpt, counts);
		} else if (activePane === "checkpoints") {
			paneLines = this.renderCheckpointsPane(width, paneHeight, 1, selectedCkpt);
		} else if (activePane === "extensions") {
			const extItems = this.getFilteredExtensions();
			paneLines = this.extInspectorFocused
				? this.renderRightRail(0, 1, width, paneHeight, meta, selectedCkpt, false, extItems)
				: this.renderExtensionsPaneBox(width, paneHeight, 1, counts, false, extItems);
		} else {
			paneLines = this.renderRightRail(0, 1, width, paneHeight, meta, selectedCkpt, true);
		}

		return [tabBar, ...paneLines.slice(0, paneHeight)];
	}

	private renderStatusPane(
		width: number,
		height: number,
		startY: number,
		meta: SessionMeta,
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
		if (height > 2) {
			this.panelRects.push({
				id: "session",
				x: 1,
				y: startY + 1,
				width: Math.max(1, width - 2),
				height: height - 2,
			});
		}
		if (this.hasThreadTree()) {
			return this.renderThreadsPane(width, height, startY);
		}
		const repoShort = meta.cwdLabel.split("/").filter(Boolean).at(-1) ?? meta.cwdLabel;
		const branch = meta.git.branch ? `${paint(meta.git.branch, PALETTE.info, PALETTE.bold)} ${getGlyphs().arrowRight} ` : "";
		const dirtyMark = meta.git.dirty ? paint(" *", PALETTE.accent) : "";
		const liveTag = meta.streaming ? paint(" ●", PALETTE.success) : "";

		const lines = [` ${branch}${paint(repoShort, PALETTE.ink)}${dirtyMark}${liveTag}`];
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

	private renderMinimizedThreadsRail(width: number, height: number, startY: number): string[] {
		this.hitRegions.push({
			x: 0,
			y: startY,
			width,
			height,
			action: { type: "focus_pane", pane: "session" },
		});
		const g = getGlyphs();
		const all = this.getAllThreads();
		const attn = countThreadAttention(all, this.callbacks.getSessionMeta().cwd);
		const contentW = Math.max(1, width - 1);
		const divider = paint("│", PALETTE.border);
		const blankCell = " ".repeat(contentW);

		const centerCell = (styled: string): string => {
			const w = visibleWidth(styled);
			if (w >= contentW) return padRight(truncateToWidth(styled, contentW, ""), contentW);
			const leftPad = Math.ceil((contentW - w) / 2);
			return `${" ".repeat(leftPad)}${styled}${" ".repeat(Math.max(0, contentW - leftPad - w))}`;
		};

		const caretColor =
			attn.blocked > 0 ? PALETTE.danger : attn.working > 0 ? PALETTE.accent : PALETTE.inkMuted;
		const cells: string[] = [
			centerCell(paint("[1]", PALETTE.ink, PALETTE.bold)),
			centerCell(paint(g.caretRight, caretColor)),
		];
		if (attn.blocked > 0) {
			cells.push(centerCell(paint(`!${attn.blocked}`, PALETTE.danger, PALETTE.bold)));
		} else if (attn.working > 0) {
			cells.push(centerCell(paint(`${attn.working}w`, PALETTE.accent, PALETTE.bold)));
		} else if (attn.done > 0) {
			cells.push(centerCell(paint(`${attn.done}${g.check}`, PALETTE.success)));
		}
		const cnt = attn.active > 999 ? "999+" : String(attn.active);
		cells.push(centerCell(paint(cnt, PALETTE.inkMuted)));

		const lines: string[] = [];
		for (let i = 0; i < height; i++) {
			const cell = cells[i] ?? blankCell;
			lines.push(`${cell}${divider}`);
		}
		return lines;
	}

	private renderThreadsPane(width: number, height: number, startY: number): string[] {
		const g = getGlyphs();
		const all = this.getAllThreads();
		const currentCwd = this.callbacks.getSessionMeta().cwd;
		const currentProjectRoot = resolveCurrentProjectRoot(all, currentCwd);
		const attn = countThreadAttention(all, currentCwd);
		const visible = this.getVisibleThreads();
		const isFocused =
			this.activeFocus === "session" ||
			(this.activeFocus === "prompt" && this.lastWorkspacePane === "session");
		const innerW = Math.max(8, width - 2);
		const bodyH = Math.max(1, height - 2);
		this.lastThreadsViewportHeight = bodyH;

		const rightRich =
			attn.blocked > 0
				? paint(`!${attn.blocked}`, PALETTE.danger, PALETTE.bold)
				: attn.working > 0
					? paint(`${attn.working}w`, PALETTE.accent)
					: undefined;

		const fullGlobal = `Global(${attn.active})`;
		const fullProject = `Project(${attn.projectActive})`;
		const fullHist = attn.resolved > 0 ? `Hist(${attn.resolved})` : "Hist";
		const rightW = rightRich ? visibleWidth(rightRich) + 2 : 0;
		const availTitleW = Math.max(0, innerW - rightW - 7);
		const candidates: Array<{ sep: string; items: Array<[string, ThreadFilter]> }> = [
			{
				sep: " · ",
				items: [
					[fullGlobal, "global"],
					[fullProject, "project"],
					[fullHist, "history"],
				],
			},
			{
				sep: " · ",
				items: [
					["Global", "global"],
					["Project", "project"],
					[fullHist, "history"],
				],
			},
			{
				sep: "·",
				items: [
					["Global", "global"],
					["Project", "project"],
					[fullHist, "history"],
				],
			},
			{
				sep: "·",
				items: [
					["Global", "global"],
					["Proj", "project"],
					[fullHist, "history"],
				],
			},
			{
				sep: "·",
				items: [
					["Glb", "global"],
					["Prj", "project"],
					[fullHist, "history"],
				],
			},
			{
				sep: "·",
				items: [
					["Glb", "global"],
					["Prj", "project"],
					["H", "history"],
				],
			},
			{
				sep: "·",
				items: [
					["G", "global"],
					["P", "project"],
					["H", "history"],
				],
			},
		];
		const chosen =
			candidates.find((c) => {
				const w = c.items.reduce((sum, [lbl]) => sum + lbl.length, 0) + c.sep.length * (c.items.length - 1);
				return w <= availTitleW;
			}) ?? candidates[candidates.length - 1]!;
		const sepRaw = chosen.sep;
		const tabItems = chosen.items;
		const titleRich =
			`${paint("[1]", isFocused ? PALETTE.accent : PALETTE.ink, PALETTE.bold)} ` +
			tabItems
				.map(([lbl, f]) =>
					this.threadFilter === f
						? paint(lbl, isFocused ? PALETTE.accent : PALETTE.ink, PALETTE.bold)
						: paint(lbl, PALETTE.inkMuted),
				)
				.join(paint(sepRaw, PALETTE.border));

		// Clickable Global / Project / Hist sub-tabs in top border (clamped to rendered title span)
		const maxTabEndX = Math.max(7, 7 + availTitleW);
		let tx = 7;
		for (const [lbl, f] of tabItems) {
			if (tx >= maxTabEndX) break;
			const hitW = Math.min(lbl.length, maxTabEndX - tx);
			if (hitW > 0) {
				this.hitRegions.push({
					x: tx,
					y: startY,
					width: hitW,
					height: 1,
					action: { type: "select_thread_filter", filter: f },
				});
			}
			tx += lbl.length + sepRaw.length;
		}

		if (visible.length === 0) {
			const emptyMsg =
				this.threadFilter === "history"
					? " No resolved threads (press x to resolve)"
					: this.threadFilter === "project"
						? " No threads in this project (press n)"
						: " No active threads";
			return renderBoxPane({
				title: "[1] Threads",
				titleRich,
				rightRich,
				width,
				height,
				collapsed: height <= 1,
				focused: isFocused,
				lines: [paint(emptyMsg, PALETTE.inkMuted)],
			});
		}

		this.syncThreadCursor(visible);
		if (this.threadCursor < this.threadScroll) this.threadScroll = this.threadCursor;
		if (this.threadCursor >= this.threadScroll + bodyH) {
			this.threadScroll = this.threadCursor - bodyH + 1;
		}
		this.threadScroll = Math.max(0, Math.min(this.threadScroll, Math.max(0, visible.length - bodyH)));

		const rows: string[] = [];
		const visibleCount = Math.min(bodyH, visible.length - this.threadScroll);
		for (let i = 0; i < visibleCount; i++) {
			const realIdx = this.threadScroll + i;
			const t = visible[realIdx]!;
			const isSel = realIdx === this.threadCursor;
			const isCollapsed = this.collapsedThreadPaths.has(t.sessionPath);
			const rowY = startY + 1 + i;

			if (t.kind === "project") {
				const isCurrentProj = Boolean(currentProjectRoot && t.projectRoot === currentProjectRoot);
				const caret = isCollapsed ? g.caretRight : g.caretDown;
				const rightTag =
					t.status === "blocked"
						? "!wait"
						: t.status === "working"
							? "run"
							: isCollapsed
								? `+${t.childCount}`
								: `(${t.childCount})`;
				const rightColor =
					t.status === "blocked"
						? PALETTE.danger
						: t.status === "working"
							? PALETTE.accent
							: PALETTE.inkMuted;
				if (isSel && isFocused) {
					const left = ` ${caret} ${t.name}`;
					const right = `${rightTag} `;
					rows.push(paintSelectedRow(fillRow(left, right, innerW)));
				} else {
					const lead = " ";
					const caretPainted = paint(caret, isCurrentProj ? PALETTE.accent : PALETTE.inkMuted);
					const namePainted = paint(
						t.name,
						isCurrentProj ? PALETTE.accent : PALETTE.info,
						PALETTE.bold,
					);
					const left = `${lead}${caretPainted} ${namePainted}`;
					const right = `${paint(rightTag, rightColor, t.status === "blocked" ? PALETTE.bold : "")} `;
					rows.push(fillRow(left, right, innerW));
				}

				this.hitRegions.push({
					x: 1,
					y: rowY,
					width: innerW,
					height: 1,
					action: { type: "select_thread", sessionPath: t.sessionPath, activate: false },
				});
				this.hitRegions.push({
					x: 1,
					y: rowY,
					width: 3,
					height: 1,
					action: { type: "toggle_thread_collapse", sessionPath: t.sessionPath },
				});
				continue;
			}

			const kindGlyph =
				t.kind === "main" ? "●" : t.kind === "fork" ? g.fork : g.diamond;
			const collapseTag = t.hasChildren && isCollapsed ? `+${t.childCount} ` : "";
			const wtTag = t.worktreeBranch ? ` · ${t.worktreeBranch}` : "";

			const statusRaw =
				t.resolved
					? "hist"
					: t.status === "blocked"
						? "!wait"
						: t.status === "working"
							? "run"
							: t.status === "error"
								? "err"
								: t.status === "cancelled"
									? "stop"
									: t.status;
			const statusColor = t.resolved
				? PALETTE.inkMuted
				: t.status === "blocked" || t.status === "error"
					? PALETTE.danger
					: t.status === "working"
						? PALETTE.accent
						: t.status === "done"
							? PALETTE.success
							: PALETTE.inkMuted;
			const treePre = t.prefix ? `${t.prefix.replace(/└/g, "╰")} ` : "";

			if (isSel && isFocused) {
				const left = ` ${treePre}${kindGlyph} ${collapseTag}${t.name}${wtTag}`;
				const right = `${statusRaw} `;
				rows.push(paintSelectedRow(fillRow(left, right, innerW)));
			} else {
				const lead = " ";
				const kindPainted = paint(
					kindGlyph,
					t.isCurrent
						? PALETTE.accent
						: t.resolved
							? PALETTE.inkMuted
							: t.kind === "fork"
								? PALETTE.info
								: PALETTE.success,
					t.isCurrent ? PALETTE.bold : "",
				);
				const namePainted = paint(
					t.name,
					t.isCurrent ? PALETTE.accent : t.resolved ? PALETTE.inkMuted : PALETTE.ink,
					t.isCurrent ? PALETTE.bold : "",
				);
				const left = `${lead}${paint(treePre, PALETTE.border)}${kindPainted} ${collapseTag ? paint(collapseTag, PALETTE.accent) : ""}${namePainted}${wtTag ? paint(wtTag, PALETTE.info) : ""}`;
				const right = `${paint(statusRaw, statusColor, !t.resolved && t.status === "blocked" ? PALETTE.bold : "")} `;
				rows.push(fillRow(left, right, innerW));
			}

			this.hitRegions.push({
				x: 1,
				y: rowY,
				width: innerW,
				height: 1,
				action: { type: "select_thread", sessionPath: t.sessionPath, activate: false },
			});
			if (t.hasChildren) {
				const foldW = Math.max(3, Math.min(innerW, 1 + visibleWidth(treePre) + 2 + collapseTag.length));
				this.hitRegions.push({
					x: 1,
					y: rowY,
					width: foldW,
					height: 1,
					action: { type: "toggle_thread_collapse", sessionPath: t.sessionPath },
				});
			}
		}

		const hasAbove = this.threadScroll > 0;
		const hasBelow = this.threadScroll + visibleCount < visible.length;
		const scrollArrows = hasAbove && hasBelow ? "↕ " : hasAbove ? "↑ " : hasBelow ? "↓ " : "";
		const bottomMeta = `${scrollArrows}${this.threadCursor + 1}/${visible.length}`;
		return renderBoxPane({
			title: "[1] Threads",
			titleRich,
			rightRich,
			bottomRight: paint(bottomMeta, isFocused ? PALETTE.accent : PALETTE.inkMuted),
			width,
			height,
			collapsed: height <= 1,
			focused: isFocused,
			lines: rows,
		});
	}

	private renderCheckpointsPane(
		width: number,
		height: number,
		startY: number,
		selectedCkpt: Checkpoint | undefined,
		startX = 0,
	): string[] {
		this.hitRegions.push({
			x: startX,
			y: startY,
			width,
			height,
			action: { type: "focus_pane", pane: "checkpoints" },
		});
		if (height > 2) {
			this.panelRects.push({
				id: "checkpoints",
				x: startX + 1,
				y: startY + 1,
				width: Math.max(1, width - 2),
				height: height - 2,
			});
		}
		const ckptInnerW = width - 2;
		const threadPreview = this.getFocusedPreviewThread()
			? this.getActiveForkPreview()
			: undefined;
		const isForksTab = !threadPreview && this.ckptFilter === "forks";
		const forks = isForksTab ? (this.callbacks.getForkTree?.() ?? []) : [];
		const filtered = threadPreview
			? [...threadPreview.checkpoints]
			: isForksTab
				? []
				: this.checkpoints.getFiltered(this.ckptFilter);
		if (isForksTab) {
			this.forkCursor = Math.max(0, Math.min(this.forkCursor, Math.max(0, forks.length - 1)));
		}
		const effectiveSelCkpt = threadPreview ? filtered.at(-1) : selectedCkpt;
		const activeIdx = isForksTab
			? this.forkCursor
			: Math.max(0, filtered.findIndex((c) => c.id === effectiveSelCkpt?.id));

		const isFocused = this.activeFocus === "checkpoints";
		const mkTab = (label: string, active: boolean) =>
			active
				? paint(label, isFocused ? PALETTE.accent : PALETTE.ink, PALETTE.bold)
				: paint(label, PALETTE.inkMuted);
		const prefix = "[2]";
		const previewTag = threadPreview ? paint("preview", PALETTE.accent) : undefined;
		const rightW = previewTag ? visibleWidth(previewTag) + 2 : 0;
		const availCkptTabsW = Math.max(0, width - 2 - rightW - 7);
		const ckptTabCandidates: Array<{ sep: string; items: Array<[string, CheckpointFilter]> }> = [
			{
				sep: " · ",
				items: [
					["Checkpoints", "all"],
					["Code", "code"],
					["Pin", "pinned"],
					["Forks", "forks"],
				],
			},
			{
				sep: "·",
				items: [
					["Checkpoints", "all"],
					["Code", "code"],
					["Pin", "pinned"],
					["Forks", "forks"],
				],
			},
			{
				sep: " · ",
				items: [
					["All", "all"],
					["Code", "code"],
					["Pin", "pinned"],
					["Forks", "forks"],
				],
			},
			{
				sep: "·",
				items: [
					["All", "all"],
					["Code", "code"],
					["Pin", "pinned"],
					["Forks", "forks"],
				],
			},
			{
				sep: "·",
				items: [
					["All", "all"],
					["Cd", "code"],
					["Pn", "pinned"],
					["Fk", "forks"],
				],
			},
			{
				sep: "·",
				items: [
					["A", "all"],
					["C", "code"],
					["P", "pinned"],
					["F", "forks"],
				],
			},
		];
		const chosenCkpt =
			ckptTabCandidates.find((c) => {
				const w = c.items.reduce((s, [lbl]) => s + lbl.length, 0) + c.sep.length * (c.items.length - 1);
				return w <= availCkptTabsW;
			}) ?? ckptTabCandidates[ckptTabCandidates.length - 1]!;
		const sepRaw = chosenCkpt.sep;
		const filterPairs = chosenCkpt.items;
		const sep = paint(sepRaw, PALETTE.border);
		const titleRich =
			`${paint(prefix, isFocused ? PALETTE.accent : PALETTE.ink, PALETTE.bold)} ` +
			filterPairs.map(([lbl, flt]) => mkTab(lbl, this.ckptFilter === flt)).join(sep);

		let tx = startX + 3 + prefix.length + 1;
		const maxCkptTabEndX = Math.max(tx, tx + availCkptTabsW);
		for (const [lbl, flt] of filterPairs) {
			if (tx >= maxCkptTabEndX) break;
			const hitW = Math.min(lbl.length, maxCkptTabEndX - tx);
			if (hitW > 0) {
				this.hitRegions.push({
					x: tx,
					y: startY,
					width: hitW,
					height: 1,
					action: { type: "select_ckpt_filter", filter: flt },
				});
			}
			tx += lbl.length + sepRaw.length;
		}

		const ckptBody: string[] = [];
		const visibleItems = Math.max(1, height - 2);
		const listLen = isForksTab ? forks.length : filtered.length;

		if (isForksTab) {
			if (activeIdx < this.forkScroll) this.forkScroll = activeIdx;
			if (activeIdx >= this.forkScroll + visibleItems) {
				this.forkScroll = activeIdx - visibleItems + 1;
			}
			this.forkScroll = Math.max(0, Math.min(this.forkScroll, Math.max(0, listLen - visibleItems)));
		} else {
			if (activeIdx < this.ckptScroll) this.ckptScroll = activeIdx;
			if (activeIdx >= this.ckptScroll + visibleItems) {
				this.ckptScroll = activeIdx - visibleItems + 1;
			}
			this.ckptScroll = Math.max(0, Math.min(this.ckptScroll, Math.max(0, listLen - visibleItems)));
		}

		if (isForksTab) {
			if (forks.length === 0) {
				ckptBody.push(paint(" No forks yet · press n on a checkpoint", PALETTE.inkMuted));
			} else {
				for (let i = 0; i < visibleItems; i++) {
					const realIdx = this.forkScroll + i;
					const node = forks[realIdx];
					if (!node) break;
					const isSel = realIdx === this.forkCursor;
					const activeDot = node.isCurrent ? "●" : " ";
					const age = formatRelativeAge(node.modifiedMs);
					const metaRight = ckptInnerW >= 28 ? `${node.messageCount}m · ${age}` : "";
					const forkPrefix = node.prefix.replace(/└/g, "╰");
					if (isSel && isFocused) {
						const left = ` ${activeDot} ${forkPrefix}${node.name}`;
						const row = metaRight ? fillRow(left, `${metaRight} `, ckptInnerW) : padRight(truncateToWidth(left, ckptInnerW, "…"), ckptInnerW);
						ckptBody.push(paintSelectedRow(row));
					} else if (isSel) {
						const dotColored = node.isCurrent ? paint("●", PALETTE.success, PALETTE.bold) : " ";
						const left = ` ${dotColored} ${paint(forkPrefix, PALETTE.border)}${paint(node.name, PALETTE.accent, PALETTE.bold)}`;
						ckptBody.push(metaRight ? fillRow(left, paint(`${metaRight} `, PALETTE.inkMuted), ckptInnerW) : padRight(truncateToWidth(left, ckptInnerW, "…"), ckptInnerW));
					} else {
						const dotColored = node.isCurrent ? paint("●", PALETTE.success, PALETTE.bold) : " ";
						const left = ` ${dotColored} ${paint(forkPrefix, PALETTE.border)}${paint(node.name, node.isCurrent ? PALETTE.ink : PALETTE.inkMuted)}`;
						ckptBody.push(metaRight ? fillRow(left, paint(`${metaRight} `, PALETTE.inkMuted), ckptInnerW) : padRight(truncateToWidth(left, ckptInnerW, "…"), ckptInnerW));
					}
					this.hitRegions.push({
						x: startX + 1,
						y: startY + 1 + i,
						width: ckptInnerW,
						height: 1,
						action: { type: "select_fork", index: realIdx, activate: false },
					});
				}
				if (forks.length === 1 && ckptBody.length < visibleItems) {
					ckptBody.push(paint(" Press n on a checkpoint to fork", PALETTE.inkMuted));
				}
			}
		} else if (filtered.length === 0) {
			ckptBody.push(paint(" No checkpoints yet", PALETTE.inkMuted));
		} else {
			const g = getGlyphs();
			for (let i = 0; i < visibleItems; i++) {
				const ckpt = filtered[this.ckptScroll + i];
				if (!ckpt) break;
				const isSel = ckpt.id === effectiveSelCkpt?.id;
				const bashMark = ckpt.userBash
					? ckpt.userBash.status === "ok"
						? g.check
						: ckpt.userBash.status === "error" || ckpt.userBash.status === "cancelled"
							? g.cross
							: g.diamond
					: undefined;
				const mark = ckpt.streaming ? g.diamond : ckpt.pinned ? g.star : (bashMark ?? " ");

				const colorMark = (): string => {
					if (ckpt.streaming) {
						return paint(g.diamond, ckpt.userBash ? PALETTE.info : PALETTE.success);
					}
					if (ckpt.pinned) return paint(g.star, PALETTE.accent);
					if (ckpt.userBash) {
						if (ckpt.userBash.status === "ok") return paint(g.check, PALETTE.success);
						if (ckpt.userBash.status === "error") return paint(g.cross, PALETTE.danger);
						return paint(g.cross, PALETTE.inkMuted);
					}
					return " ";
				};

				if (isSel && isFocused) {
					const rawLine = ` ${mark}${ckpt.id}  ${ckpt.title}`;
					const fitted = padRight(truncateToWidth(rawLine, ckptInnerW, "…"), ckptInnerW);
					ckptBody.push(paintSelectedRow(fitted));
				} else if (isSel) {
					const markColored = colorMark();
					const row = ` ${markColored}${paint(ckpt.id, PALETTE.accent, PALETTE.bold)}  ${paint(ckpt.title, PALETTE.ink, PALETTE.bold)}`;
					ckptBody.push(padRight(truncateToWidth(row, ckptInnerW, "…"), ckptInnerW));
				} else {
					const markColored = colorMark();
					const hashColor = ckpt.streaming ? PALETTE.success : PALETTE.info;
					const row = ` ${markColored}${paint(ckpt.id, hashColor)}  ${paint(ckpt.title, PALETTE.ink)}`;
					ckptBody.push(padRight(truncateToWidth(row, ckptInnerW, "…"), ckptInnerW));
				}

				this.hitRegions.push({
					x: startX + 1,
					y: startY + 1 + i,
					width: ckptInnerW,
					height: 1,
					action: { type: "select_ckpt", id: ckpt.id },
				});
			}
		}

		const counter = listLen > 0 ? `${activeIdx + 1}/${listLen}` : undefined;
		return renderBoxPane({
			title: "[2] Checkpoints",
			titleRich,
			rightRich: previewTag,
			bottomRight: counter
				? paint(counter, isFocused ? PALETTE.accent : PALETTE.inkMuted)
				: undefined,
			width,
			height,
			focused: isFocused,
			lines: ckptBody,
		});
	}

	private renderExtensionsPaneBox(
		width: number,
		height: number,
		startY: number,
		counts: ReturnType<ExtensionsManager["getCounts"]>,
		collapsible: boolean,
		extItems: readonly FilteredExtensionItem[],
		startX = 0,
	): string[] {
		const effectiveCollapsed = collapsible && this.isExtensionsEffectivelyCollapsed();
		if (!effectiveCollapsed && height > 2) {
			this.panelRects.push({
				id: "extensions",
				x: startX + 1,
				y: startY + 1,
				width: Math.max(1, width - 2),
				height: height - 2,
			});
		}
		const res = renderExtensionsPane({
			startX,
			width,
			height,
			startY,
			counts,
			collapsible,
			extensionsCollapsed: effectiveCollapsed,
			extensionsTab: this.extensionsTab,
			isFocused: this.activeFocus === "extensions" && !this.extInspectorFocused,
			extInspectorFocused: this.extInspectorFocused,
			extItems,
			extCursor: this.extCursor,
			extScroll: this.extScroll,
			extFilterMode: this.extFilterMode,
			extFilterQuery: this.extFilterQuery,
			cursorVisible: this.cursorBlinkVisible,
			scopeMode: this.getSkillScope(),
			sortMode: this.getSkillSort(),
			mcpScopeMode: this.getMcpScope(),
			collapsedSkillGroups: this.collapsedSkillGroups,
			selectedSkillGroup: this.selectedSkillGroup,
			hitRegions: this.hitRegions,
		});
		this.extCursor = res.extCursor;
		this.extScroll = res.extScroll;
		this.selectedSkillGroup = res.selectedSkillGroup;
		return res.lines;
	}

	private renderMiddleRail(
		startX: number,
		width: number,
		height: number,
		selectedCkpt: Checkpoint | undefined,
		counts: ReturnType<ExtensionsManager["getCounts"]>,
		filteredExt?: readonly FilteredExtensionItem[],
	): string[] {
		const extHeight = this.isExtensionsEffectivelyCollapsed()
			? 1
			: Math.max(6, Math.floor(height * 0.58));
		const ckptHeight = Math.max(4, height - extHeight);

		const yCkpt = 0;
		const yExt = yCkpt + ckptHeight;

		this.layoutMeta.ckptStartY = yCkpt;
		this.layoutMeta.ckptEndY = yExt;
		this.layoutMeta.extStartY = yExt;
		this.layoutMeta.extEndY = yExt + extHeight;

		const ckptLines = this.renderCheckpointsPane(width, ckptHeight, yCkpt, selectedCkpt, startX);
		const extLines = this.renderExtensionsPaneBox(
			width,
			extHeight,
			yExt,
			counts,
			true,
			filteredExt ?? [],
			startX,
		);

		return [...ckptLines, ...extLines];
	}

	private renderLeftRail(
		width: number,
		height: number,
		meta: SessionMeta,
		selectedCkpt: Checkpoint | undefined,
		counts: ReturnType<ExtensionsManager["getCounts"]>,
		filteredExt?: readonly FilteredExtensionItem[],
	): string[] {
		const delegated = this.isThreadsDelegated();
		const hasThreads = this.hasThreadTree();
		const statusHeight = delegated
			? 0
			: height < 12
				? 1
				: !hasThreads
					? this.activeFocus === "session"
						? 3
						: 1
					: 1;
		const remaining = Math.max(5, height - statusHeight);
		const extHeight = this.isExtensionsEffectivelyCollapsed()
			? 1
			: Math.max(6, Math.floor(remaining * 0.58));
		const ckptHeight = Math.max(4, remaining - extHeight);

		const yStatus = 0;
		const yCkpt = yStatus + statusHeight;
		const yExt = yCkpt + ckptHeight;

		this.layoutMeta.ckptStartY = yCkpt;
		this.layoutMeta.ckptEndY = yExt;
		this.layoutMeta.extStartY = yExt;
		this.layoutMeta.extEndY = yExt + extHeight;

		const statusLines =
			statusHeight > 0
				? this.renderStatusPane(
						width,
						statusHeight,
						yStatus,
						meta,
						selectedCkpt,
						counts,
					)
				: [];
		const ckptLines = this.renderCheckpointsPane(width, ckptHeight, yCkpt, selectedCkpt);
		const extLines = this.renderExtensionsPaneBox(
			width,
			extHeight,
			yExt,
			counts,
			true,
			filteredExt ?? [],
		);

		return [...statusLines, ...ckptLines, ...extLines];
	}

	private renderRightRail(
		startX: number,
		startY: number,
		width: number,
		height: number,
		meta: SessionMeta,
		selectedCkpt: Checkpoint | undefined,
		forceOutput = false,
		filteredExt?: readonly FilteredExtensionItem[],
	): string[] {
		if (!forceOutput && this.activeFocus === "extensions" && !this.isExtensionsEffectivelyCollapsed()) {
			this.hitRegions.push({
				x: startX,
				y: startY,
				width,
				height,
				action: { type: "focus_ext_inspector" },
			});
			if (height > 2) {
				this.panelRects.push({
					id: "ext-inspector",
					x: startX + 1,
					y: startY + 1,
					width: Math.max(1, width - 2),
					height: height - 2,
				});
			}
			const res = renderExtensionInspector({
				startX,
				startY,
				width,
				height,
				extensions: this.extensions,
				extensionsTab: this.extensionsTab,
				filteredItems: filteredExt ?? this.getFilteredExtensions(),
				extCursor: this.extCursor,
				extInspectorFocused: this.extInspectorFocused,
				extInspectorScroll: this.extInspectorScroll,
				lastExtInspectorSkillKey: this.lastExtInspectorSkillKey,
				mcpToolCursor: this.mcpToolCursor,
				activeScope: this.getSkillScope(),
				mcpScope: this.getMcpScope(),
				sortMode: this.getSkillSort(),
				selectedSkillGroup: this.selectedSkillGroup,
				collapsedSkillGroups: this.collapsedSkillGroups,
				markdown: this.markdown,
				skillContentCache: this.skillContentCache,
				hitRegions: this.hitRegions,
			});
			this.extInspectorScroll = res.extInspectorScroll;
			this.lastExtInspectorMaxScroll = res.lastExtInspectorMaxScroll;
			this.lastExtInspectorViewportHeight = res.lastExtInspectorViewportHeight;
			this.lastExtInspectorSkillKey = res.lastExtInspectorSkillKey;
			this.mcpToolCursor = res.mcpToolCursor;
			return res.lines;
		}

		this.hitRegions.push({
			x: startX,
			y: startY,
			width,
			height,
			action: { type: "focus_pane", pane: "output" },
		});
		if (height > 2) {
			this.panelRects.push({
				id: "output",
				x: startX + 1,
				y: startY + 1,
				width: Math.max(1, width - 2),
				height: height - 2,
			});
		}

		const innerW = width - 2;
		const isFocused = this.activeFocus === "output";
		const mkTab = (label: string, active: boolean) =>
			active
				? paint(label, isFocused ? PALETTE.accent : PALETTE.ink, PALETTE.bold)
				: paint(label, PALETTE.inkMuted);

		const forkPreview = this.getActiveForkPreview();
		const effectiveCkpt = forkPreview ? forkPreview.checkpoints.at(-1) : selectedCkpt;
		const isDiffTab = this.outputTab === "diff";
		const allDiffFiles = isDiffTab
			? getAllChangedFiles(this.checkpoints, meta.git, meta.cwd)
			: undefined;
		const ckptDiffFiles = isDiffTab
			? getCheckpointDiffFiles(effectiveCkpt, meta.cwd, meta.git)
			: undefined;
		const diffCount = isDiffTab
			? (this.diffScope === "checkpoint" && effectiveCkpt ? ckptDiffFiles!.length : allDiffFiles!.length)
			: getActiveDiffCount(this.diffScope, this.checkpoints, effectiveCkpt, meta.git, meta.cwd);

		const toolCount = effectiveCkpt?.tools.length ?? 0;
		const tDiffFull = diffCount > 0 ? `Diff(${diffCount})` : "Diff";
		const tToolsFull = toolCount > 0 ? `Tools(${toolCount})` : "Tools";
		const prefix = "[4]";
		const availOutTabsW = Math.max(0, innerW - 7);
		const outTabCandidates: Array<{ sep: string; items: Array<[string, OutputTab]> }> = [
			{
				sep: " · ",
				items: [
					["Transcript", "transcript"],
					[tDiffFull, "diff"],
					[tToolsFull, "tools"],
					["Thinking", "thinking"],
					["Context", "context"],
					["Raw", "raw"],
				],
			},
			{
				sep: " · ",
				items: [
					["Chat", "transcript"],
					[tDiffFull, "diff"],
					[tToolsFull, "tools"],
					["Think", "thinking"],
					["Ctx", "context"],
					["Raw", "raw"],
				],
			},
			{
				sep: "·",
				items: [
					["Chat", "transcript"],
					[tDiffFull, "diff"],
					[tToolsFull, "tools"],
					["Think", "thinking"],
					["Ctx", "context"],
					["Raw", "raw"],
				],
			},
			{
				sep: "·",
				items: [
					["Chat", "transcript"],
					["Diff", "diff"],
					["Tools", "tools"],
					["Think", "thinking"],
					["Ctx", "context"],
					["Raw", "raw"],
				],
			},
			{
				sep: "·",
				items: [
					["Chat", "transcript"],
					["Diff", "diff"],
					["Tool", "tools"],
					["Thk", "thinking"],
					["Ctx", "context"],
					["Raw", "raw"],
				],
			},
			{
				sep: "·",
				items: [
					["Ch", "transcript"],
					["Df", "diff"],
					["Tl", "tools"],
					["Th", "thinking"],
					["Cx", "context"],
					["Rw", "raw"],
				],
			},
		];
		const chosenOut =
			outTabCandidates.find((c) => {
				const w = c.items.reduce((s, [lbl]) => s + lbl.length, 0) + c.sep.length * (c.items.length - 1);
				return w <= availOutTabsW;
			}) ?? outTabCandidates[outTabCandidates.length - 1]!;
		const sepRaw = chosenOut.sep;
		const tabPairs = chosenOut.items;
		const sep = paint(sepRaw, PALETTE.border);
		const titleRich =
			`${paint(prefix, isFocused ? PALETTE.accent : PALETTE.ink, PALETTE.bold)} ` +
			tabPairs.map(([lbl, tab]) => mkTab(lbl, this.outputTab === tab)).join(sep);

		let tx = startX + 3 + prefix.length + 1;
		const maxOutTabEndX = Math.max(tx, tx + availOutTabsW);
		for (const [label, tab] of tabPairs) {
			if (tx >= maxOutTabEndX) break;
			const hitW = Math.min(label.length, maxOutTabEndX - tx);
			if (hitW > 0) {
				this.hitRegions.push({
					x: tx,
					y: startY,
					width: hitW,
					height: 1,
					action: { type: "select_output_tab", tab },
				});
			}
			tx += label.length + sepRaw.length;
		}

		const viewportHeight = Math.max(1, height - 2);
		const bodyLines = this.renderOutputContentViewport({
			startX: startX + 1,
			startY: startY + 1,
			width: innerW,
			height: viewportHeight,
			meta,
			selectedCkpt: effectiveCkpt,
			forkPreview,
			precomputedDiffs: isDiffTab ? { allFiles: allDiffFiles!, ckptFiles: ckptDiffFiles! } : undefined,
		});

		const isWideDiff = isDiffTab && innerW >= 54;
		const diffBottomTag =
			isDiffTab && !isWideDiff && diffCount > 0
				? `${this.diffFileIdx + 1}/${diffCount}`
				: undefined;
		const contextBottomTag =
			this.outputTab === "context" && this.lastContextItems.length > 0
				? `${this.contextSelectedIdx + 1}/${this.lastContextItems.length}`
				: undefined;
		const previewThreadForFooter = forkPreview ? this.getFocusedPreviewThread() : undefined;
		const previewFooterGlyph = previewThreadForFooter
			? previewThreadForFooter.kind === "main"
				? "●"
				: previewThreadForFooter.kind === "fork"
					? getGlyphs().fork
					: getGlyphs().diamond
			: getGlyphs().fork;
		const ckptLabel = forkPreview
			? `${previewFooterGlyph} ${forkPreview.node.name}`
			: (this.selectedCheckpointId ?? selectedCkpt?.id ?? "");
		const cursorBottomTag =
			this.hasOutputLineCursor() && this.lastOutputTotalLines > 0
				? `L${this.transcriptCursor + 1}/${this.lastOutputTotalLines}`
				: undefined;
		const baseMeta = [ckptLabel, cursorBottomTag].filter(Boolean).join(" · ");
		const bottomMeta =
			isWideDiff
				? undefined
				: contextBottomTag
					? contextBottomTag
					: !this.followLive && this.checkpoints.getLatest()?.streaming
						? "paused · G live"
						: diffBottomTag
							? this.lastOutputMaxScroll > 0
								? `${diffBottomTag} · ${Math.round((this.outputScroll / this.lastOutputMaxScroll) * 100)}%`
								: diffBottomTag
							: this.lastOutputMaxScroll > 0
								? `${baseMeta} · ${Math.round((this.outputScroll / this.lastOutputMaxScroll) * 100)}%`
								: baseMeta || undefined;

		return renderBoxPane({
			title: "[4] Output",
			titleRich,
			bottomRight: bottomMeta
				? paint(bottomMeta, isFocused ? PALETTE.accent : PALETTE.inkMuted)
				: undefined,
			width,
			height,
			focused: isFocused,
			lines: bodyLines,
		});
	}

	private renderOutputContentViewport(options: {
		startX: number;
		startY: number;
		width: number;
		height: number;
		meta: SessionMeta;
		selectedCkpt: Checkpoint | undefined;
		forkPreview?: { node: ForkTreeNode; checkpoints: readonly Checkpoint[] };
		precomputedDiffs?: {
			allFiles: readonly FileDiffRecord[];
			ckptFiles: readonly FileDiffRecord[];
		};
	}): string[] {
		const { startX, startY, width, height, meta, selectedCkpt, forkPreview, precomputedDiffs } = options;

		if (this.outputTab === "context") {
			this.transcriptAnchors = [];
			this.lastOutputViewportHeight = height;
			this.lastOutputMaxScroll = 0;
			this.lastOutputTotalLines = height;
			const snapshot = this.getContextSnapshot(selectedCkpt, forkPreview);
			const res = renderContextTreemapViewport({
				snapshot,
				drillPath: this.contextDrillPath,
				selectedIndex: this.contextSelectedIdx,
				showWindowFree: this.contextShowWindowFree,
				isFocused: this.zenMode || this.activeFocus === "output",
				startX,
				startY,
				width,
				height,
				hitRegions: this.hitRegions,
			});
			this.lastContextItems = res.activeItems;
			this.contextSelectedIdx = res.clampedIndex;
			if (res.breadcrumbs.length < this.contextDrillPath.length) {
				this.contextDrillPath = this.contextDrillPath.slice(0, res.breadcrumbs.length);
			}
			return res.lines;
		}

		if (this.outputTab === "diff") {
			this.transcriptAnchors = [];
			const allFiles =
				precomputedDiffs?.allFiles ??
				getAllChangedFiles(this.checkpoints, meta.git, meta.cwd);
			const ckptFiles =
				precomputedDiffs?.ckptFiles ?? getCheckpointDiffFiles(selectedCkpt, meta.cwd, meta.git);
			const res = renderDiffViewport({
				startX,
				startY,
				width,
				height,
				allFiles,
				ckptFiles,
				selectedCkpt,
				state: {
					diffScope: this.diffScope,
					diffSubFocus: this.diffSubFocus,
					diffFileIdx: this.diffFileIdx,
					diffListScroll: this.diffListScroll,
					outputScroll: this.outputScroll,
					diffFilesWidthRatio: this.diffFilesWidthRatio,
					isOutputFocused: this.activeFocus === "output",
				},
				hitRegions: this.hitRegions,
				panelRects: this.panelRects,
				theme: this.theme,
			});
			this.diffFileIdx = res.diffFileIdx;
			this.diffListScroll = res.diffListScroll;
			this.outputScroll = res.outputScroll;
			this.lastOutputMaxScroll = res.lastOutputMaxScroll;
			this.lastOutputViewportHeight = res.lastOutputViewportHeight;
			this.diffListBounds = res.diffListBounds;
			return res.lines;
		}

		this.diffListBounds = undefined;
		this.lastOutputViewportHeight = height;

		const rawContentLines: TranscriptLine[] = [];
		const allCheckpoints = forkPreview ? forkPreview.checkpoints : this.checkpoints.getAll();
		const activeCache = forkPreview ? this.forkPreviewCache : this.transcriptCache;
		const activeSelId = forkPreview ? selectedCkpt?.id : this.selectedCheckpointId;

		const previewThread = forkPreview ? this.getFocusedPreviewThread() : undefined;
		const isThreadPreview = Boolean(previewThread);
		if (forkPreview) {
			const g = getGlyphs();
			const previewGlyph = isThreadPreview
				? previewThread!.kind === "main"
					? "●"
					: previewThread!.kind === "fork"
						? g.fork
						: g.diamond
				: g.fork;
			const previewHeading = isThreadPreview ? "Thread Preview" : "Fork Preview";
			rawContentLines.push({
				line: `  ${paint(`${previewGlyph} ${previewHeading}`, PALETTE.accent, PALETTE.bold)}  ${paint("·", PALETTE.border)}  ${paint(forkPreview.node.name, PALETTE.ink, PALETTE.bold)} ${paint(`(${forkPreview.node.messageCount}m)`, PALETTE.inkMuted)}`,
			});
			rawContentLines.push({
				line: `  ${paint("─".repeat(Math.max(4, width - 4)), PALETTE.border)}`,
			});
		}

		if (allCheckpoints.length === 0 && forkPreview) {
			this.transcriptAnchors = [];
			rawContentLines.push(
				{ line: "" },
				{
					line: paint(
						isThreadPreview
							? "  No messages recorded in this thread yet."
							: "  No messages recorded in this fork yet.",
						PALETTE.inkMuted,
					),
				},
			);
		} else if (allCheckpoints.length === 0) {
			this.transcriptAnchors = [];
			const hintRow = (key: string, desc: string) =>
				`  ${paint(key.padEnd(10), PALETTE.ink, PALETTE.bold)}${paint(desc, PALETTE.inkMuted)}`;
			rawContentLines.push(
				{ line: "" },
				{ line: `  ${paint("LazyPi", PALETTE.accent, PALETTE.bold)} ${paint("— Keyboard-first workspace for Pi", PALETTE.inkMuted)}` },
				{ line: "" },
				{ line: hintRow("i", "Focus prompt box") },
				{ line: hintRow("/ · @", "Fuzzy commands, models, presets, skills & files") },
				{ line: hintRow("1–4 · j/k", "Switch panes · browse threads, checkpoints & output") },
				{ line: hintRow("z · ?", "Zen mode · keybindings") },
			);
		} else if (this.outputTab === "transcript") {
			this.transcriptAnchors = activeCache.buildFullTranscriptLines(
				allCheckpoints,
				activeSelId,
				width,
				this.markdown,
				rawContentLines,
			);
		} else if (this.outputTab === "raw") {
			this.transcriptAnchors = activeCache.buildRawTranscriptLines(
				allCheckpoints,
				activeSelId,
				width,
				this.markdown,
				rawContentLines,
			);
		} else if (selectedCkpt && this.outputTab === "tools") {
			this.transcriptAnchors = [];
			buildToolsLines(selectedCkpt, width, rawContentLines);
		} else if (selectedCkpt) {
			this.transcriptAnchors = [];
			buildThinkingLines(selectedCkpt, width, rawContentLines);
		}

		const isTranscript = this.isTranscriptView();
		const hasCursor = this.hasOutputLineCursor();
		this.lastTranscriptLines = this.outputTab === "transcript" ? rawContentLines : [];
		this.lastPreviewCheckpoints = forkPreview?.checkpoints;
		this.lastOutputTotalLines = allCheckpoints.length > 0 ? rawContentLines.length : 0;
		const maxLineIdx = Math.max(0, rawContentLines.length - 1);
		const maxScroll = Math.max(0, rawContentLines.length - height);
		this.lastOutputMaxScroll = maxScroll;

		if (isTranscript) {
			if (this.pendingJumpToCheckpointId) {
				const anchor = this.transcriptAnchors.find(
					(a) => a.checkpointId === this.pendingJumpToCheckpointId,
				);
				if (anchor) {
					this.outputScroll = Math.max(0, Math.min(maxScroll, anchor.startLine));
					this.transcriptCursor = Math.max(0, Math.min(maxLineIdx, anchor.startLine));
				}
				this.pendingJumpToCheckpointId = undefined;
			} else if (this.followLive) {
				this.outputScroll = maxScroll;
				this.transcriptCursor = maxLineIdx;
			} else {
				this.outputScroll = Math.max(0, Math.min(maxScroll, this.outputScroll));
				this.transcriptCursor = Math.max(0, Math.min(maxLineIdx, this.transcriptCursor));
			}
		} else if (this.outputTab === "thinking" && this.followLive && selectedCkpt?.streaming) {
			this.outputScroll = maxScroll;
			this.transcriptCursor = maxLineIdx;
		} else {
			this.outputScroll = Math.max(0, Math.min(maxScroll, this.outputScroll));
			if (hasCursor) {
				this.transcriptCursor = Math.max(0, Math.min(maxLineIdx, this.transcriptCursor));
			}
		}

		const cursorFocused = this.zenMode || this.activeFocus === "output";
		const out: string[] = [];
		for (let r = 0; r < height; r++) {
			const lineIdx = this.outputScroll + r;
			const entry = rawContentLines[lineIdx];
			const isCursorLine =
				hasCursor && allCheckpoints.length > 0 && entry !== undefined && lineIdx === this.transcriptCursor;
			const renderedLine = isCursorLine
				? this.applyOutputCursorHighlight(entry.line, width, cursorFocused)
				: padRight(entry?.line ?? "", width);
			out.push(renderedLine);
			if (entry?.toolIndex !== undefined && entry.toolToggleRow !== false) {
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
							lineIndex: lineIdx,
						},
					});
				}
			} else if (hasCursor && allCheckpoints.length > 0 && entry !== undefined) {
				this.hitRegions.push({
					x: startX,
					y: startY + r,
					width,
					height: 1,
					action: {
						type: "select_transcript_line",
						lineIndex: lineIdx,
					},
				});
			}
		}
		return out;
	}

	private applyOutputCursorHighlight(line: string, width: number, focused: boolean): string {
		const padded = padRight(line, width);
		if (!focused) return padded;
		const { cursorBg } = resolveDiffHighlightBg(this.theme);
		return applyDiffRowBg(padded, cursorBg);
	}

	private buildNavInstructions(
		width: number,
		rowY: number,
		activeCheckpointId?: string,
		quotaBar?: string,
		quotaBarCompact?: string,
	): { left: string; right: string } {
		const k = (cap: string, label: string, accent = false) =>
			`${paint(cap, accent ? PALETTE.accent : PALETTE.ink, PALETTE.bold)} ${paint(label, PALETTE.inkMuted)}`;
		const ckptRef = activeCheckpointId ? `@${activeCheckpointId}` : "@c01";

		let items: string[];
		if (this.activeFocus === "prompt") {
			const wt = isWindowsTerminal();
			items =
				width < 76
					? [k("Esc", "nav", true), k("Tab", "complete"), k("Enter", "send"), k("Ctrl+\\", "zen")]
					: [
							k("Esc", "nav", true),
							k("Tab", "complete"),
							k("Enter", "send"),
							wt ? k("Ctrl+J", "newline") : k("Alt+Enter", "queue"),
							k("/", "cmd"),
							k("@", `file / ${ckptRef}`),
							k("Ctrl+\\", "zen"),
						];
		} else if (this.activeFocus === "extensions") {
			items =
				this.extensionsTab === "skills"
					? this.extInspectorFocused
						? width < 76
							? [k("Esc", "skills", true), k("j/k", "scroll"), k("J/K", "page"), k("Space", "cycle")]
							: [
									k("Esc", "back to [3]", true),
									k("j/k", "scroll"),
									k("Shift+J/K", "page"),
									k("g/G", "top/end"),
									k("Space", "cycle state"),
									k("t", "scope"),
								]
						: this.selectedSkillGroup !== undefined && this.getSkillSort() === "group"
							? width < 76
								? [
										k("Space/Enter", "fold", true),
										k("C", "fold all"),
										k("s", "sort"),
										k("[/]", "tab"),
									]
								: [
										k("Space/Enter", "fold group", true),
										k("C", "fold all"),
										k("t", "scope"),
										k("s", "sort"),
										k("/", "filter"),
										k("[/]", "tab"),
									]
							: width < 76
								? [
										k("Space", "cycle", true),
										k("Enter", "read"),
										...(this.getSkillSort() === "group" ? [k("c/C", "fold")] : []),
										k("s", "sort"),
										k("[/]", "tab"),
									]
								: [
										k("Space", "cycle state", true),
										k("Enter", "read skill"),
										...(this.getSkillSort() === "group" ? [k("c/C", "fold")] : []),
										k("t", "scope"),
										k("s", "sort"),
										k("A", "all off/on"),
										k("u", "unset"),
										k("/", "filter"),
										k("[/]", "tab"),
									]
					: this.extensionsTab === "mcp"
						? this.extInspectorFocused
							? width < 76
								? [k("Esc", "servers", true), k("Space", "toggle"), k("e", "exp"), k("a/n", "all")]
								: [
										k("Esc", "back to [3]", true),
										k("j/k", "tool"),
										k("Space/Tab", "toggle tool"),
										k("e", "exposure"),
										k("a/n", "all/none"),
										k("t", "scope"),
									]
							: width < 76
								? [k("Space", "toggle", true), k("Enter", "tools"), k("e", "exp"), k("[/]", "tab")]
								: [
										k("Space/Tab", "toggle server", true),
										k("Enter", "manage tools"),
										k("e", "exposure"),
										k("t", "scope"),
										k("a/n", "all/none"),
										k("/", "filter"),
										k("[/]", "tab"),
									]
						: width < 76
							? [k("Space", "toggle", true), k("[/]", "tab")]
							: [
									k("Space", "toggle", true),
									k("a/n", "all/none"),
									k("[/]", "tab"),
									k("/", "filter"),
								];
		} else if (this.activeFocus === "session" && this.hasThreadTree()) {
			items =
				this.threadFilter === "history"
					? width < 76
						? [k("u/Enter", "reopen", true), k("Space", "fold"), k("H", this.lastActiveThreadFilter === "project" ? "project" : "global")]
						: [
								k("j/k", "scroll"),
								k("J/K", "page"),
								k("u/Enter", "reopen", true),
								k("[/]", "tab"),
								k("H", "back"),
								k("Ctrl+T", "picker"),
							]
					: width < 76
						? [k("Enter", "focus", true), k("n/N", "new"), k("Space", "fold"), k("x", "resolve")]
						: [
								k("Enter", "focus/fold", true),
								k("n/N", "new/wt"),
								k("J/K", "page"),
								k("Space", "fold"),
								k("x/X", "resolve"),
								k("[/]", "tab"),
								k("Ctrl+T", "picker"),
							];
		} else if (this.activeFocus === "checkpoints") {
			items =
				this.ckptFilter === "forks"
					? width < 76
						? [k("j/k", "preview"), k("Enter", "switch", true), k("r", "rename"), k("n/N", "fork")]
						: [
								k("j/k", "preview"),
								k("Enter", "switch", true),
								k("r", "rename"),
								k("n/N", "fork/wt"),
								k("[/]", "tab"),
							]
					: width < 76
						? [k("j/k", "move"), k("n/N", "fork/wt", true), k("m", "pin"), k("[/]", "filter")]
						: [
								k("i", "prompt", true),
								k("j/k", "select"),
								k("n/N", "fork/wt", true),
								k("m", "pin"),
								k("[/]", "filter"),
							];
		} else if (this.activeFocus === "output" && this.outputTab === "context") {
			items =
				width < 76
					? [
							k("j/k", "move"),
							k("Enter", "open", true),
							...(this.contextDrillPath.length > 0 ? [k("Esc", "back", true)] : []),
							k("f", this.contextShowWindowFree ? "used" : "window"),
							k("[/]", "tab"),
						]
					: [
							k("i", "prompt", true),
							k("j/k", "move"),
							k("Enter", "open"),
							...(this.contextDrillPath.length > 0 ? [k("Esc", "back", true)] : []),
							k("f", this.contextShowWindowFree ? "used view" : "window view"),
							k("[/]", "tab"),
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
							];
		} else if (this.zenMode) {
			items = this.subagentMode
				? width < 76
					? [
							k("i", "steer", true),
							k("[/]", "tab"),
							k("1", "threads"),
						]
					: [
							k("i", "steer", true),
							k("j/k", "scroll"),
							k("Shift+J/K", "page"),
							...(this.outputTab === "transcript" ? [k("Space", "tool")] : []),
							k("[/]", "tab"),
							k("1", "threads"),
							k("Ctrl+T", "picker"),
						]
				: width < 76
					? [
							k("i", "prompt", true),
							k("/", "cmd"),
							k("j/k", "cursor"),
							k("J/K", "page"),
						]
					: [
							k("i", "prompt", true),
							k("/", "cmd"),
							k("j/k", "cursor"),
							k("Shift+J/K", "page"),
							...(this.outputTab === "transcript" ? [k("Space", "tool")] : []),
							k("[/]", "tab"),
							k("r", "raw"),
						];
		} else {
			items =
				width < 76
					? [k("i", "prompt", true), k("/", "cmd"), k("1-4", "pane"), k("j/k", "move")]
					: [
							k("i", "prompt", true),
							k("/", "cmd"),
							k("1-4", "pane"),
							k("j/k", "move"),
							...(this.activeFocus === "output" && this.outputTab === "transcript"
								? [k("Space", "tool")]
								: []),
							k("[/]", "tab"),
							k("Q", "pi tui"),
						];
		}

		const sep = paint(" · ", PALETTE.border);
		const sepW = visibleWidth(sep);
		const baseLeft = items.join(sep);
		const zenBtn = paint(
			this.zenMode ? (this.subagentMode ? "z Full" : "z Sidebar") : "z Zen",
			PALETTE.accent,
			PALETTE.bold,
		);
		const jumpBtn = k("Ctrl+J", "jump");
		const helpBtn = k("?", "help");
		const btwBadge = this.taskboardHub.getBtwBackgroundBadge(this.streamSpinnerFrame);
		const showJump = width >= 64;
		const navRightBase = showJump
			? `${zenBtn}${sep}${jumpBtn}${sep}${helpBtn}`
			: `${zenBtn}${sep}${helpBtn}`;
		const showBtwBadge =
			Boolean(btwBadge) &&
			visibleWidth(baseLeft) + visibleWidth(btwBadge) + sepW + visibleWidth(navRightBase) + 4 <= width;
		const navRightCore = showBtwBadge ? `${btwBadge}${sep}${navRightBase}` : navRightBase;
		const fullQuotaBar = quotaBar?.trim() ?? "";
		const compactQuotaBar = quotaBarCompact?.trim() ?? "";
		const fitsQuota = (bar: string) =>
			Boolean(bar) &&
			visibleWidth(baseLeft) + visibleWidth(navRightCore) + visibleWidth(bar) + sepW + 4 <= width;
		const cleanQuotaBar = fitsQuota(fullQuotaBar)
			? fullQuotaBar
			: fitsQuota(compactQuotaBar)
				? compactQuotaBar
				: "";
		const showQuotaBar = Boolean(cleanQuotaBar);
		const right = showQuotaBar ? `${navRightCore}${sep}${cleanQuotaBar}` : navRightCore;

		const extrasBudget = Math.max(0, width - visibleWidth(baseLeft) - visibleWidth(right) - 6);
		const statusExtras =
			extrasBudget >= 10
				? this.taskboardHub.getStatusBarExtras(extrasBudget, {
						includeQuota: !showQuotaBar,
						includeBtw: !showBtwBadge,
						spinnerFrame: this.streamSpinnerFrame,
					})
				: "";
		const left = statusExtras ? `${baseLeft}${sep}${statusExtras}` : baseLeft;

		const rightEndX = width - 1;
		const rightW = visibleWidth(right);
		const rightStartX = Math.max(0, rightEndX - rightW);
		const zenW = visibleWidth(zenBtn);
		const helpW = visibleWidth(helpBtn);

		let cursorX = rightStartX;
		if (showBtwBadge) {
			const btwW = visibleWidth(btwBadge);
			this.hitRegions.push({
				x: cursorX,
				y: rowY,
				width: btwW,
				height: 1,
				action: { type: "open_btw" },
			});
			cursorX += btwW + sepW;
		}
		this.hitRegions.push({
			x: cursorX,
			y: rowY,
			width: zenW,
			height: 1,
			action: { type: "toggle_zen" },
		});
		cursorX += zenW + sepW;
		if (showJump) {
			const jumpW = visibleWidth(jumpBtn);
			this.hitRegions.push({
				x: cursorX,
				y: rowY,
				width: jumpW,
				height: 1,
				action: { type: "open_quickjump" },
			});
			cursorX += jumpW + sepW;
		}
		this.hitRegions.push({
			x: cursorX,
			y: rowY,
			width: helpW,
			height: 1,
			action: { type: "open_help" },
		});
		if (showQuotaBar) {
			const qBarW = visibleWidth(cleanQuotaBar);
			this.hitRegions.push({
				x: Math.max(0, rightEndX - qBarW),
				y: rowY,
				width: qBarW,
				height: 1,
				action: { type: "open_quota" },
			});
		}

		return { left, right };
	}
}
