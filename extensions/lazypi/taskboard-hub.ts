import type { Theme } from "@earendil-works/pi-coding-agent";
import {
	compositeTuiLine,
	isKeyRelease,
	matchesKey,
	truncateToWidth,
	type TuiMouseEvent,
	visibleWidth,
} from "@earendil-works/pi-tui";
import { PALETTE, dimBackdropScreen, paint, sanitizeTerminalLine, stripForcedBg } from "./ansi.ts";
import { STREAM_WAVE_POSITIONS } from "./prompt-input.ts";
import { getGlyphs } from "./terminal.ts";
import {
	BtwOverlayController,
	type BtwAskFn,
	type BtwContextSnapshotInput,
	type BtwCopyFn,
	type BtwMouseEvent,
	type BtwPromoteFn,
} from "./btw-overlay.ts";
import {
	DiffReviewController,
	type DiffReviewHitRegion,
	type DiffReviewScopeInfo,
	type DiffReviewViewportResult,
	renderDiffReviewViewport,
} from "./diff-review.ts";
import { type OrgKanbanOptions } from "./org-kanban.ts";
import { OrgKanbanController } from "./org-kanban-view.ts";
import {
	type ApplicablePreset,
	InPlacePresetManager,
	type PresetSessionAdapter,
	formatActivePresetBadge,
	formatApplyPresetFeedback,
	parseApplyPresetCommand,
} from "./preset-apply.ts";
import {
	type ProviderQuotaSnapshot,
	formatCompactQuotaIndicator,
} from "./quota-tracker.ts";
import { QuotaModalController, type QuotaModalOptions } from "./quota-view.ts";
import {
	RemoteHerdrModalController,
	type RemoteHerdrModalCallbacks,
	type RemoteHitRegion,
	type RemoteHostSnapshot,
} from "./remote-herdr.ts";
import type { FileDiffRecord, PresetModelOption } from "./types.ts";
import {
	ViewOverlayHost,
	ViewSwitcherModalController,
	ViewSwitcherRegistry,
	type ViewSwitcherHitRegion,
	createDefaultViewEntries,
	dispatchSlashCommand,
	parseSlashDispatch,
} from "./view-switcher.ts";
import {
	WorkflowsModalController,
	type WorkflowsModalOptions,
} from "./workflows-view.ts";

export type ActiveTaskboardModalKind =
	| "view-switcher"
	| "org-kanban"
	| "btw"
	| "workflows"
	| "quota"
	| "remote";

export interface TaskboardHubDeps {
	onRequestRender?: () => void;
	onSubmitPrompt?: (prompt: string) => void | Promise<void>;
	onStatusMessage?: (message: string) => void;
	showToast?: (message: string, level?: "info" | "warning" | "error") => void;
	onHandoff?: (args?: string) => void | Promise<void>;
	onEmacs?: (args?: string) => void | Promise<void>;
	onPresets?: (args?: string) => void | Promise<void>;
	onCreatePreset?: (prefillName?: string, onCreated?: (presetName: string) => void) => void;
	onDiffReviewToggled?: (active: boolean) => void;
	isNavMode?: () => boolean;
	isDiffFocused?: () => boolean;
	getTheme?: () => Theme | undefined;
	getDiffFiles?: () => FileDiffRecord[];
	getSelectedDiffFile?: () => number | string | undefined;
	getDiffScopeInfo?: () => DiffReviewScopeInfo | undefined;
	onToggleDiffScope?: (targetScope?: "checkpoint" | "all") => FileDiffRecord[] | void;
	getBtwContext?: () => BtwContextSnapshotInput;
	btwAskFn?: BtwAskFn;
	btwCopyFn?: BtwCopyFn;
	btwPromoteToForkFn?: BtwPromoteFn;
	btwOnClear?: () => void;
	orgKanbanOptions?: OrgKanbanOptions;
	workflowsOptions?: WorkflowsModalOptions;
	onWorkflowsOpened?: () => void;
	onWorkflowsCommand?: (args: string) => void | Promise<void>;
	quotaOptions?: QuotaModalOptions;
	getQuotaSnapshots?: () => readonly ProviderQuotaSnapshot[];
	remoteCallbacks?: RemoteHerdrModalCallbacks;
	getRemoteSnapshots?: () => RemoteHostSnapshot[];
	presetApplyManager?: InPlacePresetManager;
	onPresetPrefixMutated?: (reason: string) => void;
	getPresetAdapter?: () => PresetSessionAdapter | undefined;
	getPresets?: () => readonly ApplicablePreset[];
	getAvailableModels?: () => readonly PresetModelOption[];
}

export class TaskboardHub {
	public readonly viewSwitcherRegistry: ViewSwitcherRegistry;
	public readonly viewSwitcherModal: ViewSwitcherModalController;
	public readonly overlayHost: ViewOverlayHost;
	public readonly diffReview: DiffReviewController;
	public readonly orgKanban: OrgKanbanController;
	public readonly btwOverlay: BtwOverlayController;
	public readonly workflowsModal: WorkflowsModalController;
	public quotaModal: QuotaModalController;
	public readonly remoteModal: RemoteHerdrModalController;
	public readonly presetApplyManager: InPlacePresetManager;

	private readonly deps: TaskboardHubDeps;
	private activeModal: ActiveTaskboardModalKind | null = null;
	private closingModals = false;
	private exitingDiffReview = false;
	private lastViewSwitcherHitRegions: ViewSwitcherHitRegion[] = [];
	private lastRemoteHitRegions: RemoteHitRegion[] = [];
	private lastDiffReviewHitRegions: DiffReviewHitRegion[] = [];
	private lastModalOffset = { x: 0, y: 0 };

	constructor(deps: TaskboardHubDeps = {}) {
		this.deps = deps;
		this.overlayHost = new ViewOverlayHost();
		this.diffReview = new DiffReviewController(deps.getDiffFiles?.() ?? []);
		this.orgKanban = new OrgKanbanController(deps.orgKanbanOptions);
		this.orgKanban.closed = true;

		this.btwOverlay = new BtwOverlayController({
			askFn:
				deps.btwAskFn ??
				(async () => "No side-chat handler configured."),
			copyFn: deps.btwCopyFn,
			promoteToForkFn: deps.btwPromoteToForkFn,
			getContextInput: deps.getBtwContext,
			onClear: deps.btwOnClear,
			onBackgroundComplete: (turn) => {
				if (turn.error) {
					this.deps.showToast?.(`/btw failed: ${turn.error}`, "error");
				} else {
					this.deps.showToast?.("/btw ready — run /btw or click badge to view", "info");
				}
			},
			onStateChange: () => {
				if (!this.btwOverlay.isOpen() && this.activeModal === "btw") {
					this.clearActiveModal();
				}
				this.deps.onRequestRender?.();
			},
		});

		const wfCallbacks = deps.workflowsOptions?.callbacks ?? {};
		this.workflowsModal = new WorkflowsModalController({
			...deps.workflowsOptions,
			callbacks: {
				...wfCallbacks,
				onOpenPresets: () => {
					if (wfCallbacks.onOpenPresets) {
						wfCallbacks.onOpenPresets();
					} else {
						void this.deps.onPresets?.();
					}
					this.deps.onRequestRender?.();
				},
				onCreatePreset: (prefillName, onCreated) => {
					if (wfCallbacks.onCreatePreset) {
						wfCallbacks.onCreatePreset(prefillName, onCreated);
					} else if (this.deps.onCreatePreset) {
						this.deps.onCreatePreset(prefillName, onCreated);
					} else {
						void this.deps.onPresets?.(prefillName || "new");
					}
					this.deps.onRequestRender?.();
				},
				onClose: () => {
					wfCallbacks.onClose?.();
					if (this.activeModal === "workflows") {
						this.clearActiveModal();
					}
					this.deps.onRequestRender?.();
				},
			},
		});

		this.quotaModal = this.createQuotaModal();

		const remCallbacks = deps.remoteCallbacks ?? {};
		this.remoteModal = new RemoteHerdrModalController({
			...remCallbacks,
			onClose: () => {
				remCallbacks.onClose?.();
				if (this.activeModal === "remote") {
					this.clearActiveModal();
				}
				this.deps.onRequestRender?.();
			},
		});

		this.presetApplyManager = deps.presetApplyManager ?? new InPlacePresetManager();

		this.viewSwitcherRegistry = new ViewSwitcherRegistry();
		this.viewSwitcherRegistry.registerMany(
			createDefaultViewEntries({
				review: () => {
					this.toggleDiffReview();
				},
				kanban: () => {
					this.openOrgKanban();
				},
				btw: (args) => {
					this.openBtw(args);
				},
				handoff: this.deps.onHandoff
					? async (args) => {
							await this.deps.onHandoff?.(args);
						}
					: undefined,
				workflows: (args) => {
					this.openWorkflows(args);
				},
				quota: () => {
					this.openQuota();
				},
				applyPreset: async (args) => {
					await this.applyPresetByCommand(args);
				},
				remote: () => {
					this.openRemote();
				},
				emacs: this.deps.onEmacs
					? async (args) => {
							await this.deps.onEmacs?.(args);
						}
					: undefined,
				presets: this.deps.onPresets
					? async (args) => {
							await this.deps.onPresets?.(args);
						}
					: undefined,
				isActive: (id) => {
					if (id === "review") return this.isDiffReviewActive();
					if (id === "kanban") return this.activeModal === "org-kanban";
					if (id === "btw") return this.activeModal === "btw";
					if (id === "workflows") return this.activeModal === "workflows";
					if (id === "quota") return this.activeModal === "quota";
					if (id === "remote") return this.activeModal === "remote";
					if (id === "apply-preset") return this.presetApplyManager.isActive();
					return false;
				},
			}),
		);
		this.viewSwitcherModal = new ViewSwitcherModalController(this.viewSwitcherRegistry);
	}

	private createQuotaModal(): QuotaModalController {
		const qOpts = this.deps.quotaOptions ?? {};
		return new QuotaModalController({
			...qOpts,
			snapshots: this.deps.getQuotaSnapshots?.() ?? qOpts.snapshots ?? [],
			onClose: () => {
				qOpts.onClose?.();
				if (this.activeModal === "quota") {
					this.clearActiveModal();
				}
				this.deps.onRequestRender?.();
			},
		});
	}

	private setActiveModal(kind: ActiveTaskboardModalKind, title: string): void {
		this.activeModal = kind;
		this.overlayHost.replaceOverlay({
			id: kind,
			title,
			onClose: () => {
				if (this.closingModals) return;
				this.closeAllModals();
			},
		});
		this.deps.onRequestRender?.();
	}

	private clearActiveModal(): void {
		this.activeModal = null;
		this.overlayHost.clearOverlays();
	}

	private syncModalOpenState(): void {
		if (this.activeModal === "view-switcher" && !this.viewSwitcherModal.isOpen) {
			this.clearActiveModal();
		} else if (this.activeModal === "btw" && !this.btwOverlay.isOpen()) {
			this.clearActiveModal();
		} else if (this.activeModal === "org-kanban" && this.orgKanban.closed) {
			this.clearActiveModal();
		} else if (this.activeModal === "quota" && this.quotaModal.isClosed()) {
			this.clearActiveModal();
		} else if (this.activeModal === "remote" && !this.remoteModal.open) {
			this.clearActiveModal();
		}
	}

	public isAnyModalOpen(): boolean {
		this.syncModalOpenState();
		return this.activeModal !== null;
	}

	public isDiffReviewActive(): boolean {
		return this.diffReview.getState().active;
	}

	public openViewSwitcher(): void {
		this.closeAllModals();
		this.viewSwitcherModal.open();
		this.setActiveModal("view-switcher", "Views");
	}

	public openOrgKanban(): void {
		this.closeAllModals();
		try {
			this.orgKanban.reload();
		} catch (err) {
			this.orgKanban.statusMessage = `Error: ${err instanceof Error ? err.message : String(err)}`;
		}
		this.orgKanban.closed = false;
		this.setActiveModal("org-kanban", "Kanban");
	}

	public openBtw(question?: string): void {
		this.closeAllModals();
		const ctx = this.deps.getBtwContext?.();
		this.setActiveModal("btw", "BTW");
		void this.btwOverlay.open(question, ctx);
	}

	public openWorkflows(args?: string): void {
		this.closeAllModals();
		this.deps.onWorkflowsOpened?.();
		const trimmed = (args ?? "").trim();
		const lower = trimmed.toLowerCase();
		if (lower === "templates" || lower === "tpl") {
			this.workflowsModal.setActiveTab("templates");
		} else if (lower === "runs") {
			this.workflowsModal.setActiveTab("runs");
		} else if (lower === "loops") {
			this.workflowsModal.setActiveTab("loops");
		} else if (lower === "new" || lower === "create") {
			this.workflowsModal.openNewWorkflowEditor();
		} else if (lower === "edit" || lower.startsWith("edit ")) {
			const query = trimmed.slice(4).trim();
			if (!this.workflowsModal.openEditWorkflow(query || undefined)) {
				this.workflowsModal.setActiveTab("templates");
			}
		} else if (lower === "inspect" || lower.startsWith("inspect ")) {
			const query = trimmed.slice(7).trim();
			if (!this.workflowsModal.openTemplateInspector(query || undefined)) {
				this.workflowsModal.setActiveTab("templates");
			}
		} else if (trimmed.length > 0 && this.deps.onWorkflowsCommand) {
			void this.deps.onWorkflowsCommand(trimmed);
		} else if (this.workflowsModal.getRunsCount() === 0) {
			this.workflowsModal.setActiveTab("templates");
		}
		this.setActiveModal("workflows", "Workflows");
	}

	public openQuota(): void {
		this.closeAllModals();
		if (this.quotaModal.isClosed()) {
			this.quotaModal = this.createQuotaModal();
		}
		const snapshots = this.deps.getQuotaSnapshots?.();
		if (snapshots) {
			this.quotaModal.setSnapshots(snapshots);
		}
		this.setActiveModal("quota", "Quota");
	}

	public openRemote(): void {
		this.closeAllModals();
		const snapshots = this.deps.getRemoteSnapshots?.() ?? [];
		this.remoteModal.openModal(snapshots);
		this.setActiveModal("remote", "Remote");
	}

	public openDiffReview(files?: FileDiffRecord[], selectedFile?: number | string): boolean {
		const nextFiles = files ?? this.deps.getDiffFiles?.();
		const target = selectedFile ?? this.deps.getSelectedDiffFile?.();
		if (nextFiles) {
			this.diffReview.setFiles(nextFiles, target);
		} else if (target !== undefined) {
			this.diffReview.selectFile(target);
		}
		this.closeAllModals();
		this.diffReview.setActive(true);
		this.overlayHost.setOutputMode({
			id: "diff-review",
			title: "Review",
			badge: "Review",
			onExit: () => {
				if (this.exitingDiffReview) return;
				this.exitingDiffReview = true;
				try {
					if (this.diffReview.getState().active) {
						this.diffReview.setActive(false);
						this.deps.onDiffReviewToggled?.(false);
						this.deps.onRequestRender?.();
					}
				} finally {
					this.exitingDiffReview = false;
				}
			},
		});
		this.deps.onDiffReviewToggled?.(true);
		this.deps.onRequestRender?.();
		return true;
	}

	public toggleDiffReview(files?: FileDiffRecord[], selectedFile?: number | string): boolean {
		if (this.diffReview.getState().active) {
			this.diffReview.setActive(false);
			this.exitingDiffReview = true;
			try {
				this.overlayHost.clearOutputMode();
			} finally {
				this.exitingDiffReview = false;
			}
			this.deps.onDiffReviewToggled?.(false);
			this.deps.onRequestRender?.();
			return false;
		}
		return this.openDiffReview(files, selectedFile);
	}

	public async applyPresetByCommand(args?: string): Promise<boolean> {
		const trimmed = (args ?? "").trim();
		const raw = trimmed.startsWith("/apply-preset")
			? trimmed
			: trimmed
				? `/apply-preset ${trimmed}`
				: "/apply-preset";
		const cmd = parseApplyPresetCommand(raw);
		if (!cmd) return false;

		const adapter = this.deps.getPresetAdapter?.();
		if (!adapter) {
			this.deps.onStatusMessage?.("Preset adapter is not available.");
			return true;
		}

		if (cmd.kind === "revert") {
			const res = await this.presetApplyManager.revert(adapter);
			this.deps.onStatusMessage?.(formatApplyPresetFeedback(res));
			this.deps.onRequestRender?.();
			return true;
		}

		if (cmd.kind === "picker") {
			await this.deps.onPresets?.();
			return true;
		}

		const presets = this.deps.getPresets?.() ?? [];
		const target = presets.find(
			(p) => p.name.toLowerCase() === cmd.presetName.toLowerCase(),
		);
		if (!target) {
			this.deps.onStatusMessage?.(`Preset not found: ${cmd.presetName}`);
			return true;
		}

		const models = this.deps.getAvailableModels?.();
		const res = await this.presetApplyManager.apply(target, adapter, models);
		if (res.ok && res.impact.cacheImpact !== "none") {
			this.deps.onPresetPrefixMutated?.(`preset:${target.name}`);
		}
		this.deps.onStatusMessage?.(formatApplyPresetFeedback(res));
		this.deps.onRequestRender?.();
		return true;
	}

	public closeAllModals(): void {
		if (this.closingModals) return;
		this.closingModals = true;
		try {
			if (this.viewSwitcherModal.isOpen) {
				this.viewSwitcherModal.close();
			}
			if (this.btwOverlay.isOpen()) {
				this.btwOverlay.hide();
			}
			if (!this.quotaModal.isClosed()) {
				this.quotaModal.handleKey("\x1b");
			}
			if (this.remoteModal.open) {
				this.remoteModal.closeModal();
			}
			this.orgKanban.closed = true;
			this.clearActiveModal();
			this.deps.onRequestRender?.();
		} finally {
			this.closingModals = false;
		}
	}

	private submitDiffReviewBatch(prompt: string, commentIds: string[]): void {
		const submit = this.deps.onSubmitPrompt;
		if (!submit) return;
		const onError = (err: unknown) => {
			const msg = `Diff review submit failed: ${err instanceof Error ? err.message : String(err)}`;
			if (this.deps.showToast) {
				this.deps.showToast(msg, "error");
			} else {
				this.deps.onStatusMessage?.(msg);
			}
			this.deps.onRequestRender?.();
		};
		try {
			const result = submit(prompt);
			if (result && typeof (result as PromiseLike<void>).then === "function") {
				void Promise.resolve(result).then(() => {
					this.diffReview.store.markSent(commentIds);
					this.deps.onRequestRender?.();
				}, onError);
			} else {
				this.diffReview.store.markSent(commentIds);
			}
		} catch (err) {
			onError(err);
		}
	}

	public async dispatchSlashCommand(input: string): Promise<boolean> {
		const parsed = parseSlashDispatch(input);
		if (!parsed) return false;

		if (parsed.command === "views") {
			this.openViewSwitcher();
			return true;
		}

		const res = await dispatchSlashCommand(input, this.viewSwitcherRegistry);
		return res.handled;
	}

	public handleKey(data: string): boolean {
		const modalOpen = this.isAnyModalOpen();
		if (isKeyRelease(data)) {
			return modalOpen;
		}

		if (modalOpen) {
			switch (this.activeModal) {
				case "view-switcher": {
					const action = this.viewSwitcherModal.handleKey(data);
					if (this.activeModal === "view-switcher" && (action.closed || !this.viewSwitcherModal.isOpen)) {
						this.clearActiveModal();
					}
					this.deps.onRequestRender?.();
					return true;
				}
				case "org-kanban": {
					this.orgKanban.handleKey(data);
					if (this.orgKanban.closed) {
						this.clearActiveModal();
					}
					this.deps.onRequestRender?.();
					return true;
				}
				case "btw": {
					this.btwOverlay.handleKey(data);
					if (!this.btwOverlay.isOpen()) {
						this.clearActiveModal();
					}
					this.deps.onRequestRender?.();
					return true;
				}
				case "workflows": {
					this.workflowsModal.handleKey(data);
					this.deps.onRequestRender?.();
					return true;
				}
				case "quota": {
					this.quotaModal.handleKey(data);
					if (this.quotaModal.isClosed()) {
						this.clearActiveModal();
					}
					this.deps.onRequestRender?.();
					return true;
				}
				case "remote": {
					this.remoteModal.handleKey(data);
					if (!this.remoteModal.open) {
						this.clearActiveModal();
					}
					this.deps.onRequestRender?.();
					return true;
				}
			}
		}

		// NAV mode shortcut: Ctrl+P opens View Switcher
		if (
			(this.deps.isNavMode?.() ?? true) &&
			(matchesKey(data, "ctrl+p") || data === "\x10")
		) {
			this.openViewSwitcher();
			return true;
		}

		// Full-screen Diff Review mode key routing (consumes all keys while active)
		if (this.isDiffReviewActive()) {
			const action = this.diffReview.handleKey(data);
			if (action.type === "toggle_scope") {
				const prevFile = this.diffReview.getState().filePath;
				const nextFiles =
					this.deps.onToggleDiffScope?.(action.scope) ?? this.deps.getDiffFiles?.() ?? [];
				this.diffReview.setFiles(nextFiles, prevFile);
				this.deps.onRequestRender?.();
				return true;
			}
			if (action.type === "submit_batch") {
				this.submitDiffReviewBatch(
					action.prompt,
					action.comments.map((c) => c.id),
				);
				this.deps.onRequestRender?.();
				return true;
			}
			if (action.type === "exit_review") {
				this.diffReview.setActive(false);
				this.exitingDiffReview = true;
				try {
					this.overlayHost.clearOutputMode();
				} finally {
					this.exitingDiffReview = false;
				}
				this.deps.onDiffReviewToggled?.(false);
				this.deps.onRequestRender?.();
				return true;
			}
			if (action.type !== "none") {
				this.deps.onRequestRender?.();
			}
			return true;
		}

		return false;
	}

	public handleMouse(event: TuiMouseEvent): boolean {
		if (this.isAnyModalOpen()) {
			const isLeftClick = event.type === "press" && event.button === "left";
			switch (this.activeModal) {
				case "view-switcher": {
					if (!isLeftClick) return true;
					const action = this.viewSwitcherModal.handleMouseClick(
						event.x,
						event.y,
						this.lastViewSwitcherHitRegions,
					);
					if (this.activeModal === "view-switcher" && (action.closed || !this.viewSwitcherModal.isOpen)) {
						this.clearActiveModal();
					}
					if (action.handled) {
						this.deps.onRequestRender?.();
					}
					return true;
				}
				case "btw": {
					let button: BtwMouseEvent["button"] | null = null;
					if (isLeftClick) button = "left";
					else if (event.type === "wheel") {
						const delta = event.wheelDelta ?? 0;
						if (delta < 0) button = "wheel_up";
						else if (delta > 0) button = "wheel_down";
					}
					if (!button) return true;
					const handled = this.btwOverlay.handleMouse({
						x: event.x,
						y: event.y,
						button,
					});
					if (!this.btwOverlay.isOpen()) {
						this.clearActiveModal();
					}
					if (handled) {
						this.deps.onRequestRender?.();
					}
					return true;
				}
				case "org-kanban": {
					if (!isLeftClick) return true;
					const localX = event.x - this.lastModalOffset.x;
					const localY = event.y - this.lastModalOffset.y;
					const handled = this.orgKanban.handleClick(localX, localY);
					if (handled) {
						this.deps.onRequestRender?.();
					}
					return true;
				}
				case "workflows": {
					if (!isLeftClick) return true;
					const handled = this.workflowsModal.handleClick(event.x, event.y);
					if (handled) {
						this.deps.onRequestRender?.();
					}
					return true;
				}
				case "quota": {
					if (!isLeftClick) return true;
					const handled = this.quotaModal.handleClick(event.x, event.y);
					if (this.quotaModal.isClosed()) {
						this.clearActiveModal();
					}
					if (handled) {
						this.deps.onRequestRender?.();
					}
					return true;
				}
				case "remote": {
					if (!isLeftClick) return true;
					const localX = event.x - this.lastModalOffset.x;
					const localY = event.y - this.lastModalOffset.y;
					for (let i = this.lastRemoteHitRegions.length - 1; i >= 0; i--) {
						const r = this.lastRemoteHitRegions[i]!;
						if (
							localX >= r.x &&
							localX < r.x + r.width &&
							localY >= r.y &&
							localY < r.y + r.height
						) {
							const handled = this.remoteModal.handleHitAction(r.action);
							if (!this.remoteModal.open) {
								this.clearActiveModal();
							}
							if (handled) {
								this.deps.onRequestRender?.();
							}
							return true;
						}
					}
					return true;
				}
			}
		}

		// Full-screen Diff Review mouse handling when active (consumes all events)
		if (this.isDiffReviewActive()) {
			if (event.type === "wheel") {
				const delta = event.wheelDelta ?? 0;
				if (this.diffReview.getState().focus === "files") {
					if (delta < 0) this.diffReview.prevFile();
					else if (delta > 0) this.diffReview.nextFile();
				} else {
					if (delta < 0) this.diffReview.prevLine();
					else if (delta > 0) this.diffReview.nextLine();
				}
				this.deps.onRequestRender?.();
				return true;
			}
			if (event.type === "press" && event.button === "left") {
				for (let i = this.lastDiffReviewHitRegions.length - 1; i >= 0; i--) {
					const r = this.lastDiffReviewHitRegions[i]!;
					if (
						event.x >= r.x &&
						event.x < r.x + r.width &&
						event.y >= r.y &&
						event.y < r.y + r.height
					) {
						const action = this.diffReview.handleHitAction(r);
						if (action.type === "toggle_scope") {
							const prevFile = this.diffReview.getState().filePath;
							const nextFiles =
								this.deps.onToggleDiffScope?.(action.scope) ?? this.deps.getDiffFiles?.() ?? [];
							this.diffReview.setFiles(nextFiles, prevFile);
						} else if (action.type === "submit_batch") {
							this.submitDiffReviewBatch(
								action.prompt,
								action.comments.map((c) => c.id),
							);
						} else if (action.type === "exit_review") {
							this.diffReview.setActive(false);
							this.exitingDiffReview = true;
							try {
								this.overlayHost.clearOutputMode();
							} finally {
								this.exitingDiffReview = false;
							}
							this.deps.onDiffReviewToggled?.(false);
						}
						this.deps.onRequestRender?.();
						return true;
					}
				}
			}
			return true;
		}

		return false;
	}

	public dispose(): void {
		this.btwOverlay.closeImmediate();
	}

	public getBtwBackgroundBadge(spinnerFrame = 0): string {
		if (this.btwOverlay.isOpen()) return "";
		const g = getGlyphs();
		if (this.btwOverlay.isStreaming()) {
			const safeIdx =
				((spinnerFrame % STREAM_WAVE_POSITIONS.length) + STREAM_WAVE_POSITIONS.length) %
				STREAM_WAVE_POSITIONS.length;
			const active = STREAM_WAVE_POSITIONS[safeIdx]!;
			let wave = "";
			for (let i = 0; i < 3; i++) {
				wave += active.includes(i as never)
					? paint(g.waveOn, PALETTE.accent, PALETTE.bold)
					: paint(g.waveOff, PALETTE.inkMuted);
			}
			return `${wave} ${paint("/btw", PALETTE.accent, PALETTE.bold)}`;
		}
		if (this.btwOverlay.hasUnreadBackgroundResult()) {
			return paint(`${g.diamond} /btw ready`, PALETTE.success, PALETTE.bold);
		}
		return "";
	}

	public compositeActiveModal(screen: string[], width: number, height: number, spinnerFrame = 0): void {
		if (!this.isAnyModalOpen() || width <= 0 || height <= 0 || screen.length === 0) {
			return;
		}

		const wRatio = this.activeModal === "btw" ? 0.88 : 0.84;
		const hRatio = this.activeModal === "btw" ? 0.84 : 0.8;
		const boxW = Math.max(1, Math.min(width, Math.max(Math.min(width, 60), Math.floor(width * wRatio))));
		const boxH = Math.max(1, Math.min(height, Math.max(Math.min(height, 14), Math.floor(height * hRatio))));
		const xOffset = Math.max(0, Math.floor((width - boxW) / 2));
		const yOffset = Math.max(0, Math.floor((height - boxH) / 2));
		this.lastModalOffset = { x: xOffset, y: yOffset };

		let lines: string[] = [];
		switch (this.activeModal) {
			case "view-switcher": {
				const res = this.viewSwitcherModal.render(boxW, boxH, { xOffset, yOffset });
				lines = res.lines;
				this.lastViewSwitcherHitRegions = res.hitRegions;
				break;
			}
			case "org-kanban": {
				const res = this.orgKanban.render(boxW, boxH);
				lines = res.lines;
				break;
			}
			case "btw": {
				lines = this.btwOverlay.render(boxW, boxH, { xOffset, yOffset, spinnerFrame });
				break;
			}
			case "workflows": {
				lines = this.workflowsModal.render(boxW, boxH, { xOffset, yOffset });
				break;
			}
			case "quota": {
				lines = this.quotaModal.render(boxW, boxH, { xOffset, yOffset });
				break;
			}
			case "remote": {
				const res = this.remoteModal.render(boxW, boxH);
				lines = res.lines;
				this.lastRemoteHitRegions = res.hitRegions;
				break;
			}
		}

		dimBackdropScreen(screen);
		const maxRows = Math.min(lines.length, boxH);
		for (let i = 0; i < maxRows; i++) {
			const row = yOffset + i;
			if (row >= 0 && row < screen.length) {
				const safeLine = stripForcedBg(sanitizeTerminalLine(lines[i] ?? ""));
				screen[row] = compositeTuiLine(screen[row]!, safeLine, xOffset, boxW, width);
			}
		}
	}

	public renderDiffReview(
		files: FileDiffRecord[],
		width: number,
		height: number,
		startX: number,
		startY: number,
	): DiffReviewViewportResult {
		this.diffReview.setFiles(files);
		const result = renderDiffReviewViewport({
			controller: this.diffReview,
			width,
			height,
			xOffset: startX,
			yOffset: startY,
			focused: true,
			layout: "auto",
			theme: this.deps.getTheme?.(),
			scopeInfo: this.deps.getDiffScopeInfo?.(),
		});
		this.lastDiffReviewHitRegions = result.hitRegions;
		return result;
	}

	public renderFullScreenDiffReview(
		files: FileDiffRecord[],
		width: number,
		height: number,
	): string[] {
		const res = this.renderDiffReview(files, width, height, 0, 0);
		const lines = res.lines.map((l) => sanitizeTerminalLine(l));
		while (lines.length < height) {
			lines.push(" ".repeat(Math.max(0, width)));
		}
		return lines.slice(0, height);
	}

	public getStatusBarExtras(
		maxWidth: number,
		opts?: { includeQuota?: boolean; includeBtw?: boolean; spinnerFrame?: number },
	): string {
		const budget = Math.max(0, Math.floor(maxWidth));
		if (budget === 0) return "";

		const parts: string[] = [];
		if (opts?.includeBtw !== false) {
			const btwBadge = stripForcedBg(
				sanitizeTerminalLine(this.getBtwBackgroundBadge(opts?.spinnerFrame ?? 0)),
			).trim();
			if (btwBadge) parts.push(btwBadge);
		}
		const viewBadge = stripForcedBg(sanitizeTerminalLine(this.overlayHost.formatActiveViewBadge())).trim();
		if (viewBadge) parts.push(viewBadge);

		const presetBadge = stripForcedBg(
			sanitizeTerminalLine(formatActivePresetBadge(this.presetApplyManager)),
		).trim();
		if (presetBadge) parts.push(presetBadge);

		if (opts?.includeQuota !== false) {
			const quotaSnapshots = this.deps.getQuotaSnapshots?.() ?? [];
			if (quotaSnapshots.length > 0) {
				const quotaText = stripForcedBg(
					sanitizeTerminalLine(
						formatCompactQuotaIndicator(quotaSnapshots, Math.max(12, Math.floor(budget / 2))),
					),
				).trim();
				if (quotaText) parts.push(quotaText);
			}
		}

		if (parts.length === 0) return "";
		const joined = stripForcedBg(sanitizeTerminalLine(parts.join(" · ")));
		if (visibleWidth(joined) <= budget) return joined;
		return stripForcedBg(
			truncateToWidth(joined, budget, budget > 1 ? "…" : ""),
		);
	}
}
