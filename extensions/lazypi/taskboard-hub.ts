import type { Theme } from "@earendil-works/pi-coding-agent";
import { compositeTuiLine, isKeyRelease, matchesKey, truncateToWidth, type TuiMouseEvent, visibleWidth } from "@earendil-works/pi-tui";
import { PALETTE, dimBackdropScreen, paint, sanitizeTerminalLine, stripForcedBg } from "./ansi.ts";
import { BtwOverlayController, type BtwAskFn, type BtwContextSnapshotInput, type BtwCopyFn, type BtwMouseEvent, type BtwPromoteFn } from "./btw-overlay.ts";
import { DiffReviewController, type DiffReviewHitRegion, type DiffReviewKeyAction, type DiffReviewScopeInfo, type DiffReviewViewportResult, renderDiffReviewViewport } from "./diff-review.ts";
import type { OrgKanbanOptions } from "./org-kanban.ts";
import { OrgKanbanController } from "./org-kanban-view.ts";
import { type ApplicablePreset, InPlacePresetManager, type PresetSessionAdapter, formatActivePresetBadge, formatApplyPresetFeedback, parseApplyPresetCommand } from "./preset-apply.ts";
import { STREAM_WAVE_POSITIONS } from "./prompt-input.ts";
import { type ProviderQuotaSnapshot, formatCompactQuotaIndicator } from "./quota-tracker.ts";
import { QuotaModalController, type QuotaModalOptions } from "./quota-view.ts";
import { RemoteHerdrModalController, type RemoteHerdrModalCallbacks, type RemoteHitRegion, type RemoteHostSnapshot } from "./remote-herdr.ts";
import { getGlyphs } from "./terminal.ts";
import type { FileDiffRecord, PresetModelOption } from "./types.ts";
import { hitTestRegions } from "./ui-kit.ts";
import { ViewOverlayHost, ViewSwitcherModalController, ViewSwitcherRegistry, type ViewSwitcherHitRegion, createDefaultViewEntries, dispatchSlashCommand, parseSlashDispatch } from "./view-switcher.ts";
import { WorkflowsModalController, type WorkflowsModalOptions } from "./workflows-view.ts";

export type ActiveTaskboardModalKind = "view-switcher" | "org-kanban" | "btw" | "workflows" | "quota" | "remote";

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

interface ModalAdapter {
	isOpen: () => boolean;
	onKey: (data: string) => boolean | void;
	onMouse: (event: TuiMouseEvent, isLeft: boolean) => boolean;
	render: (w: number, h: number, xOffset: number, yOffset: number, spinnerFrame: number) => string[];
}

const ACTIVE_VIEW_MAP: Record<string, ActiveTaskboardModalKind> = { kanban: "org-kanban", btw: "btw", workflows: "workflows", quota: "quota", remote: "remote" };

export class TaskboardHub {
	private _viewSwitcherRegistry?: ViewSwitcherRegistry;
	private _viewSwitcherModal?: ViewSwitcherModalController;
	private _overlayHost?: ViewOverlayHost;
	private _diffReview?: DiffReviewController;
	private _orgKanban?: OrgKanbanController;
	private _btwOverlay?: BtwOverlayController;
	private _workflowsModal?: WorkflowsModalController;
	private _quotaModal?: QuotaModalController;
	private _remoteModal?: RemoteHerdrModalController;
	private _presetApplyManager?: InPlacePresetManager;

	private readonly deps: TaskboardHubDeps;
	private activeModal: ActiveTaskboardModalKind | null = null;
	private closingModals = false;
	private exitingDiffReview = false;
	private lastViewSwitcherHitRegions: ViewSwitcherHitRegion[] = [];
	private lastRemoteHitRegions: RemoteHitRegion[] = [];
	private lastDiffReviewHitRegions: DiffReviewHitRegion[] = [];
	private lastModalOffset = { x: 0, y: 0 };
	private readonly modals: Record<ActiveTaskboardModalKind, ModalAdapter>;

	constructor(deps: TaskboardHubDeps = {}) {
		this.deps = deps;
		if (deps.presetApplyManager) this._presetApplyManager = deps.presetApplyManager;
		this.modals = {
			"view-switcher": {
				isOpen: () => this._viewSwitcherModal?.isOpen ?? false,
				onKey: (data) => this.viewSwitcherModal.handleKey(data).closed,
				onMouse: (ev, isLeft) => {
					if (!isLeft) return false;
					const act = this.viewSwitcherModal.handleMouseClick(ev.x, ev.y, this.lastViewSwitcherHitRegions);
					if (this.activeModal === "view-switcher" && (act.closed || !this.viewSwitcherModal.isOpen)) this.clearActiveModal();
					return act.handled;
				},
				render: (w, h, xOffset, yOffset) => { const r = this.viewSwitcherModal.render(w, h, { xOffset, yOffset }); this.lastViewSwitcherHitRegions = r.hitRegions; return r.lines; },
			},
			"org-kanban": {
				isOpen: () => (this._orgKanban ? !this._orgKanban.closed : false),
				onKey: (data) => { this.orgKanban.handleKey(data); },
				onMouse: (ev, isLeft) => isLeft && this.orgKanban.handleClick(ev.x - this.lastModalOffset.x, ev.y - this.lastModalOffset.y),
				render: (w, h) => this.orgKanban.render(w, h).lines,
			},
			btw: {
				isOpen: () => this._btwOverlay?.isOpen() ?? false,
				onKey: (data) => { this.btwOverlay.handleKey(data); },
				onMouse: (ev, isLeft) => {
					const d = ev.wheelDelta ?? 0;
					const button: BtwMouseEvent["button"] | null = isLeft ? "left" : ev.type === "wheel" && d < 0 ? "wheel_up" : ev.type === "wheel" && d > 0 ? "wheel_down" : null;
					return button ? this.btwOverlay.handleMouse({ x: ev.x, y: ev.y, button }) : false;
				},
				render: (w, h, xOffset, yOffset, spinnerFrame) => this.btwOverlay.render(w, h, { xOffset, yOffset, spinnerFrame }),
			},
			workflows: {
				isOpen: () => true,
				onKey: (data) => { this.workflowsModal.handleKey(data); },
				onMouse: (ev, isLeft) => isLeft && this.workflowsModal.handleClick(ev.x, ev.y),
				render: (w, h, xOffset, yOffset) => this.workflowsModal.render(w, h, { xOffset, yOffset }),
			},
			quota: {
				isOpen: () => (this._quotaModal ? !this._quotaModal.isClosed() : false),
				onKey: (data) => { this.quotaModal.handleKey(data); },
				onMouse: (ev, isLeft) => isLeft && this.quotaModal.handleClick(ev.x, ev.y),
				render: (w, h, xOffset, yOffset) => this.quotaModal.render(w, h, { xOffset, yOffset }),
			},
			remote: {
				isOpen: () => this._remoteModal?.open ?? false,
				onKey: (data) => { this.remoteModal.handleKey(data); },
				onMouse: (ev, isLeft) => {
					if (!isLeft) return false;
					const action = hitTestRegions(this.lastRemoteHitRegions, ev.x - this.lastModalOffset.x, ev.y - this.lastModalOffset.y);
					return action ? this.remoteModal.handleHitAction(action) : false;
				},
				render: (w, h) => { const r = this.remoteModal.render(w, h); this.lastRemoteHitRegions = r.hitRegions; return r.lines; },
			},
		};
	}

	private onModalClose(kind: ActiveTaskboardModalKind, cb?: () => void): () => void {
		return () => { cb?.(); if (this.activeModal === kind) this.clearActiveModal(); this.deps.onRequestRender?.(); };
	}

	public get overlayHost(): ViewOverlayHost { return (this._overlayHost ??= new ViewOverlayHost()); }
	public get diffReview(): DiffReviewController { return (this._diffReview ??= new DiffReviewController(this.deps.getDiffFiles?.() ?? [])); }
	public get orgKanban(): OrgKanbanController {
		if (!this._orgKanban) { this._orgKanban = new OrgKanbanController(this.deps.orgKanbanOptions); this._orgKanban.closed = true; }
		return this._orgKanban;
	}
	public get btwOverlay(): BtwOverlayController {
		return (this._btwOverlay ??= new BtwOverlayController({
			askFn: this.deps.btwAskFn ?? (async () => "No side-chat handler configured."),
			copyFn: this.deps.btwCopyFn,
			promoteToForkFn: this.deps.btwPromoteToForkFn,
			getContextInput: this.deps.getBtwContext,
			onClear: this.deps.btwOnClear,
			onBackgroundComplete: (turn) => this.deps.showToast?.(turn.error ? `/btw failed: ${turn.error}` : "/btw ready — run /btw or click badge to view", turn.error ? "error" : "info"),
			onStateChange: () => { if (!this._btwOverlay?.isOpen() && this.activeModal === "btw") this.clearActiveModal(); this.deps.onRequestRender?.(); },
		}));
	}
	public get workflowsModal(): WorkflowsModalController {
		if (!this._workflowsModal) {
			const cb = this.deps.workflowsOptions?.callbacks ?? {};
			this._workflowsModal = new WorkflowsModalController({
				...this.deps.workflowsOptions,
				callbacks: {
					...cb,
					onOpenPresets: () => { cb.onOpenPresets ? cb.onOpenPresets() : void this.deps.onPresets?.(); this.deps.onRequestRender?.(); },
					onCreatePreset: (prefill, onCreated) => {
						if (cb.onCreatePreset) cb.onCreatePreset(prefill, onCreated);
						else if (this.deps.onCreatePreset) this.deps.onCreatePreset(prefill, onCreated);
						else void this.deps.onPresets?.(prefill || "new");
						this.deps.onRequestRender?.();
					},
					onClose: this.onModalClose("workflows", cb.onClose),
				},
			});
		}
		return this._workflowsModal;
	}
	public get quotaModal(): QuotaModalController { return (this._quotaModal ??= this.createQuotaModal()); }
	public set quotaModal(value: QuotaModalController) { this._quotaModal = value; }
	public get remoteModal(): RemoteHerdrModalController {
		const cb = this.deps.remoteCallbacks ?? {};
		return (this._remoteModal ??= new RemoteHerdrModalController({ ...cb, onClose: this.onModalClose("remote", cb.onClose) }));
	}
	public get presetApplyManager(): InPlacePresetManager { return (this._presetApplyManager ??= new InPlacePresetManager()); }
	public get viewSwitcherRegistry(): ViewSwitcherRegistry {
		if (!this._viewSwitcherRegistry) {
			const reg = new ViewSwitcherRegistry();
			reg.registerMany(createDefaultViewEntries({
				review: () => { this.toggleDiffReview(); },
				kanban: () => { this.openOrgKanban(); },
				btw: (args) => { this.openBtw(args); },
				handoff: this.deps.onHandoff ? async (args) => { await this.deps.onHandoff?.(args); } : undefined,
				workflows: (args) => { this.openWorkflows(args); },
				quota: () => { this.openQuota(); },
				applyPreset: async (args) => { await this.applyPresetByCommand(args); },
				remote: () => { this.openRemote(); },
				emacs: this.deps.onEmacs ? async (args) => { await this.deps.onEmacs?.(args); } : undefined,
				presets: this.deps.onPresets ? async (args) => { await this.deps.onPresets?.(args); } : undefined,
				isActive: (id) => id === "review" ? this.isDiffReviewActive() : id === "apply-preset" ? (this._presetApplyManager?.isActive() ?? false) : ACTIVE_VIEW_MAP[id] !== undefined && this.activeModal === ACTIVE_VIEW_MAP[id],
			}));
			this._viewSwitcherRegistry = reg;
		}
		return this._viewSwitcherRegistry;
	}
	public get viewSwitcherModal(): ViewSwitcherModalController { return (this._viewSwitcherModal ??= new ViewSwitcherModalController(this.viewSwitcherRegistry)); }

	private createQuotaModal(): QuotaModalController {
		const qOpts = this.deps.quotaOptions ?? {};
		return new QuotaModalController({ ...qOpts, snapshots: this.deps.getQuotaSnapshots?.() ?? qOpts.snapshots ?? [], onClose: this.onModalClose("quota", qOpts.onClose) });
	}

	private setActiveModal(kind: ActiveTaskboardModalKind, title: string): void {
		this.activeModal = kind;
		this.overlayHost.replaceOverlay({ id: kind, title, onClose: () => { if (!this.closingModals) this.closeAllModals(); } });
		this.deps.onRequestRender?.();
	}

	private clearActiveModal(): void { this.activeModal = null; this._overlayHost?.clearOverlays(); }

	public isAnyModalOpen(): boolean {
		if (this.activeModal && !this.modals[this.activeModal].isOpen()) this.clearActiveModal();
		return this.activeModal !== null;
	}
	public isDiffReviewActive(): boolean { return this._diffReview?.getState().active ?? false; }
	public isBtwStreaming(): boolean { return this._btwOverlay?.isStreaming() ?? false; }

	public openViewSwitcher(): void { this.closeAllModals(); this.viewSwitcherModal.open(); this.setActiveModal("view-switcher", "Views"); }
	public openOrgKanban(): void {
		this.closeAllModals();
		try { this.orgKanban.reload(); } catch (err) { this.orgKanban.statusMessage = `Error: ${err instanceof Error ? err.message : String(err)}`; }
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
		const wf = this.workflowsModal;
		if (lower === "templates" || lower === "tpl") wf.setActiveTab("templates");
		else if (lower === "runs" || lower === "loops") wf.setActiveTab(lower);
		else if (lower === "new" || lower === "create") wf.openNewWorkflowEditor();
		else if (lower === "edit" || lower.startsWith("edit ")) { if (!wf.openEditWorkflow(trimmed.slice(4).trim() || undefined)) wf.setActiveTab("templates"); }
		else if (lower === "inspect" || lower.startsWith("inspect ")) { if (!wf.openTemplateInspector(trimmed.slice(7).trim() || undefined)) wf.setActiveTab("templates"); }
		else if (trimmed.length > 0 && this.deps.onWorkflowsCommand) void this.deps.onWorkflowsCommand(trimmed);
		else if (wf.getRunsCount() === 0) wf.setActiveTab("templates");
		this.setActiveModal("workflows", "Workflows");
	}
	public openQuota(): void {
		this.closeAllModals();
		if (!this._quotaModal || this._quotaModal.isClosed()) this._quotaModal = this.createQuotaModal();
		const snapshots = this.deps.getQuotaSnapshots?.();
		if (snapshots) this._quotaModal.setSnapshots(snapshots);
		this.setActiveModal("quota", "Quota");
	}
	public openRemote(): void { this.closeAllModals(); this.remoteModal.openModal(this.deps.getRemoteSnapshots?.() ?? []); this.setActiveModal("remote", "Remote"); }

	private exitDiffReviewState(): void {
		this._diffReview?.setActive(false);
		this.exitingDiffReview = true;
		try { this._overlayHost?.clearOutputMode(); } finally { this.exitingDiffReview = false; }
		this.deps.onDiffReviewToggled?.(false);
	}

	public openDiffReview(files?: FileDiffRecord[], selectedFile?: number | string): boolean {
		const nextFiles = files ?? this.deps.getDiffFiles?.();
		const target = selectedFile ?? this.deps.getSelectedDiffFile?.();
		if (nextFiles) this.diffReview.setFiles(nextFiles, target);
		else if (target !== undefined) this.diffReview.selectFile(target);
		this.closeAllModals();
		this.diffReview.setActive(true);
		this.overlayHost.setOutputMode({
			id: "diff-review", title: "Review", badge: "Review",
			onExit: () => {
				if (this.exitingDiffReview) return;
				this.exitingDiffReview = true;
				try {
					if (this._diffReview?.getState().active) { this._diffReview.setActive(false); this.deps.onDiffReviewToggled?.(false); this.deps.onRequestRender?.(); }
				} finally { this.exitingDiffReview = false; }
			},
		});
		this.deps.onDiffReviewToggled?.(true);
		this.deps.onRequestRender?.();
		return true;
	}

	public toggleDiffReview(files?: FileDiffRecord[], selectedFile?: number | string): boolean {
		if (!this.isDiffReviewActive()) return this.openDiffReview(files, selectedFile);
		this.exitDiffReviewState();
		this.deps.onRequestRender?.();
		return false;
	}

	public async applyPresetByCommand(args?: string): Promise<boolean> {
		const trimmed = (args ?? "").trim();
		const cmd = parseApplyPresetCommand(trimmed.startsWith("/apply-preset") ? trimmed : trimmed ? `/apply-preset ${trimmed}` : "/apply-preset");
		if (!cmd) return false;
		const adapter = this.deps.getPresetAdapter?.();
		if (!adapter) { this.deps.onStatusMessage?.("Preset adapter is not available."); return true; }
		if (cmd.kind === "revert") { this.deps.onStatusMessage?.(formatApplyPresetFeedback(await this.presetApplyManager.revert(adapter))); this.deps.onRequestRender?.(); return true; }
		if (cmd.kind === "picker") { await this.deps.onPresets?.(); return true; }
		const target = (this.deps.getPresets?.() ?? []).find((p) => p.name.toLowerCase() === cmd.presetName.toLowerCase());
		if (!target) { this.deps.onStatusMessage?.(`Preset not found: ${cmd.presetName}`); return true; }
		const res = await this.presetApplyManager.apply(target, adapter, this.deps.getAvailableModels?.());
		if (res.ok && res.impact.cacheImpact !== "none") this.deps.onPresetPrefixMutated?.(`preset:${target.name}`);
		this.deps.onStatusMessage?.(formatApplyPresetFeedback(res));
		this.deps.onRequestRender?.();
		return true;
	}

	public closeAllModals(): void {
		if (this.closingModals) return;
		this.closingModals = true;
		try {
			if (this._viewSwitcherModal?.isOpen) this._viewSwitcherModal.close();
			if (this._btwOverlay?.isOpen()) this._btwOverlay.hide();
			if (this._quotaModal && !this._quotaModal.isClosed()) this._quotaModal.handleKey("\x1b");
			if (this._remoteModal?.open) this._remoteModal.closeModal();
			if (this._orgKanban) this._orgKanban.closed = true;
			this.clearActiveModal();
			this.deps.onRequestRender?.();
		} finally { this.closingModals = false; }
	}

	private submitDiffReviewBatch(prompt: string, commentIds: string[]): void {
		const submit = this.deps.onSubmitPrompt;
		if (!submit) return;
		const onError = (err: unknown) => {
			const msg = `Diff review submit failed: ${err instanceof Error ? err.message : String(err)}`;
			if (this.deps.showToast) this.deps.showToast(msg, "error"); else this.deps.onStatusMessage?.(msg);
			this.deps.onRequestRender?.();
		};
		try {
			const result = submit(prompt);
			if (result && typeof (result as PromiseLike<void>).then === "function") {
				void Promise.resolve(result).then(() => { this.diffReview.store.markSent(commentIds); this.deps.onRequestRender?.(); }, onError);
			} else this.diffReview.store.markSent(commentIds);
		} catch (err) { onError(err); }
	}

	private applyDiffReviewAction(action: DiffReviewKeyAction): void {
		if (action.type === "toggle_scope") this.diffReview.setFiles(this.deps.onToggleDiffScope?.(action.scope) ?? this.deps.getDiffFiles?.() ?? [], this.diffReview.getState().filePath);
		else if (action.type === "submit_batch") this.submitDiffReviewBatch(action.prompt, action.comments.map((c) => c.id));
		else if (action.type === "exit_review") this.exitDiffReviewState();
	}

	public async dispatchSlashCommand(input: string): Promise<boolean> {
		const parsed = parseSlashDispatch(input);
		if (!parsed) return false;
		if (parsed.command === "views") { this.openViewSwitcher(); return true; }
		return (await dispatchSlashCommand(input, this.viewSwitcherRegistry)).handled;
	}

	public handleKey(data: string): boolean {
		const modalOpen = this.isAnyModalOpen();
		if (isKeyRelease(data)) return modalOpen;
		if (modalOpen && this.activeModal) {
			const kind = this.activeModal;
			const closed = this.modals[kind].onKey(data);
			if (this.activeModal === kind && (closed || !this.modals[kind].isOpen())) this.clearActiveModal();
			this.deps.onRequestRender?.();
			return true;
		}
		if ((this.deps.isNavMode?.() ?? true) && (matchesKey(data, "ctrl+p") || data === "\x10")) { this.openViewSwitcher(); return true; }
		if (this.isDiffReviewActive()) {
			const action = this.diffReview.handleKey(data);
			this.applyDiffReviewAction(action);
			if (action.type !== "none") this.deps.onRequestRender?.();
			return true;
		}
		return false;
	}

	public handleMouse(event: TuiMouseEvent): boolean {
		if (this.isAnyModalOpen() && this.activeModal) {
			const kind = this.activeModal;
			const handled = this.modals[kind].onMouse(event, event.type === "press" && event.button === "left");
			if (this.activeModal === kind && !this.modals[kind].isOpen()) this.clearActiveModal();
			if (handled) this.deps.onRequestRender?.();
			return true;
		}
		if (this.isDiffReviewActive()) {
			if (event.type === "wheel") {
				const delta = event.wheelDelta ?? 0;
				const dr = this.diffReview;
				if (dr.getState().focus === "files") { if (delta < 0) dr.prevFile(); else if (delta > 0) dr.nextFile(); }
				else { if (delta < 0) dr.prevLine(); else if (delta > 0) dr.nextLine(); }
				this.deps.onRequestRender?.();
				return true;
			}
			if (event.type === "press" && event.button === "left") {
				for (let i = this.lastDiffReviewHitRegions.length - 1; i >= 0; i--) {
					const r = this.lastDiffReviewHitRegions[i]!;
					if (event.x >= r.x && event.x < r.x + r.width && event.y >= r.y && event.y < r.y + r.height) {
						this.applyDiffReviewAction(this.diffReview.handleHitAction(r));
						this.deps.onRequestRender?.();
						return true;
					}
				}
			}
			return true;
		}
		return false;
	}

	public dispose(): void { this._btwOverlay?.closeImmediate(); }

	public getBtwBackgroundBadge(spinnerFrame = 0): string {
		if (!this._btwOverlay || this._btwOverlay.isOpen()) return "";
		const g = getGlyphs();
		if (this._btwOverlay.isStreaming()) {
			const len = STREAM_WAVE_POSITIONS.length;
			const active = STREAM_WAVE_POSITIONS[((spinnerFrame % len) + len) % len]!;
			const wave = [0, 1, 2].map((i) => active.includes(i as never) ? paint(g.waveOn, PALETTE.accent, PALETTE.bold) : paint(g.waveOff, PALETTE.inkMuted)).join("");
			return `${wave} ${paint("/btw", PALETTE.accent, PALETTE.bold)}`;
		}
		return this._btwOverlay.hasUnreadBackgroundResult() ? paint(`${g.diamond} /btw ready`, PALETTE.success, PALETTE.bold) : "";
	}

	public compositeActiveModal(screen: string[], width: number, height: number, spinnerFrame = 0): void {
		if (!this.isAnyModalOpen() || !this.activeModal || width <= 0 || height <= 0 || screen.length === 0) return;
		const isBtw = this.activeModal === "btw";
		const boxW = Math.max(1, Math.min(width, Math.max(Math.min(width, 60), Math.floor(width * (isBtw ? 0.88 : 0.84)))));
		const boxH = Math.max(1, Math.min(height, Math.max(Math.min(height, 14), Math.floor(height * (isBtw ? 0.84 : 0.8)))));
		const xOffset = Math.max(0, Math.floor((width - boxW) / 2));
		const yOffset = Math.max(0, Math.floor((height - boxH) / 2));
		this.lastModalOffset = { x: xOffset, y: yOffset };
		const lines = this.modals[this.activeModal].render(boxW, boxH, xOffset, yOffset, spinnerFrame);
		dimBackdropScreen(screen);
		for (let i = 0; i < Math.min(lines.length, boxH); i++) {
			const row = yOffset + i;
			if (row >= 0 && row < screen.length) screen[row] = compositeTuiLine(screen[row]!, stripForcedBg(sanitizeTerminalLine(lines[i] ?? "")), xOffset, boxW, width);
		}
	}

	public renderDiffReview(files: FileDiffRecord[], width: number, height: number, startX: number, startY: number): DiffReviewViewportResult {
		this.diffReview.setFiles(files);
		const result = renderDiffReviewViewport({ controller: this.diffReview, width, height, xOffset: startX, yOffset: startY, focused: true, layout: "auto", theme: this.deps.getTheme?.(), scopeInfo: this.deps.getDiffScopeInfo?.() });
		this.lastDiffReviewHitRegions = result.hitRegions;
		return result;
	}

	public renderFullScreenDiffReview(files: FileDiffRecord[], width: number, height: number): string[] {
		const lines = this.renderDiffReview(files, width, height, 0, 0).lines.map((l) => sanitizeTerminalLine(l));
		while (lines.length < height) lines.push(" ".repeat(Math.max(0, width)));
		return lines.slice(0, height);
	}

	public getStatusBarExtras(maxWidth: number, opts?: { includeQuota?: boolean; includeBtw?: boolean; spinnerFrame?: number }): string {
		const budget = Math.max(0, Math.floor(maxWidth));
		if (budget === 0) return "";
		const clean = (s: string) => stripForcedBg(sanitizeTerminalLine(s)).trim();
		const parts: string[] = [];
		if (opts?.includeBtw !== false) { const btw = clean(this.getBtwBackgroundBadge(opts?.spinnerFrame ?? 0)); if (btw) parts.push(btw); }
		const view = clean(this._overlayHost?.formatActiveViewBadge() ?? "");
		if (view) parts.push(view);
		const preset = this._presetApplyManager ? clean(formatActivePresetBadge(this._presetApplyManager)) : "";
		if (preset) parts.push(preset);
		if (opts?.includeQuota !== false) {
			const snapshots = this.deps.getQuotaSnapshots?.() ?? [];
			if (snapshots.length > 0) { const q = clean(formatCompactQuotaIndicator(snapshots, Math.max(12, Math.floor(budget / 2)))); if (q) parts.push(q); }
		}
		if (parts.length === 0) return "";
		const joined = stripForcedBg(sanitizeTerminalLine(parts.join(" · ")));
		return visibleWidth(joined) <= budget ? joined : stripForcedBg(truncateToWidth(joined, budget, budget > 1 ? "…" : ""));
	}
}
