import { basename } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { Component, EditorComponent, OverlayHandle, TUI, TuiMouseEvent } from "@earendil-works/pi-tui";
import type { AskUserQuestionTracker } from "./ask-user-question.ts";
import { CHECKPOINT_DIFF_ENTRY_TYPE, type CheckpointStore, extractDiffsFromChildSessionFile, formatDurationCompact, sanitizePersistedDiffs } from "./checkpoints.ts";
import type { ExtensionsManager } from "./extensions-manager.ts";
import { captureAgentDiffSnapshot, captureHeadSha, captureTurnTreeSnapshot, diffTurnTreeSnapshots, type TurnGitSnapshot } from "./git.ts";
import type { HerdrBridge, HerdrSnapshot } from "./herdr-bridge.ts";
import { DISABLE_SGR_MOUSE, ENABLE_SGR_MOUSE, parseTerminalMouseSequences, TerminalMouseBridge } from "./mouse.ts";
import type { SubagentPresetStore } from "./presets-store.ts";
import type { PromptSubmitEvent } from "./prompt-input.ts";
import { getGlyphs } from "./terminal.ts";
import type { AgentPingRecord, GitSummary, PresetModelOption } from "./types.ts";
import type { LazyPiWorkspaceView } from "./workspace-view.ts";

export interface PiBashExecutionComponentLike {
	command: string; outputLines: string[]; status: string; exitCode?: number | null;
	truncationResult?: { truncated?: boolean }; fullOutputPath?: string; fullOutputError?: string;
}
export interface ActiveUserBashState {
	command: string; excludeFromContext: boolean; startedAt: number; branchLenBefore: number;
	existingComponents: Set<PiBashExecutionComponentLike>; component?: PiBashExecutionComponentLike;
	lastOutput: string; pollTimer?: ReturnType<typeof setInterval>; fromPromptSubmit: boolean;
}
export interface AutoCompactionWarningInfo {
	reason?: string; tokensBefore?: number; willRetry?: boolean; errorMessage?: string; aborted?: boolean;
}
export interface HarnessCompactionDropOptions {
	minPrevTokens?: number; minDropRatio?: number; minDropTokens?: number; provider?: string;
}
export interface HarnessCompactionDropWarning {
	prevTokens: number; nextTokens: number; droppedTokens: number; message: string; level: "warning";
}
export interface SessionManagerLike {
	getSessionDir?: () => string; getSessionFile?: () => string | undefined;
	getSessionId?: () => string | undefined; getSessionName?: () => string | undefined;
	getBranch?: () => Array<Record<string, unknown>>; appendSessionInfo?: (name: string) => string;
}
export const getSm = (ctx?: ExtensionContext): SessionManagerLike | undefined =>
	ctx?.sessionManager as unknown as SessionManagerLike | undefined;

export interface HostState {
	pi: ExtensionAPI; checkpoints: CheckpointStore; askUser: AskUserQuestionTracker;
	herdrBridge: HerdrBridge; presetStore: SubagentPresetStore; extensions?: ExtensionsManager;
	lastCtx?: ExtensionContext; overlayHandle?: OverlayHandle; overlayMounted: boolean;
	overlayTui?: TUI; view?: LazyPiWorkspaceView; capturedEditor?: EditorComponent;
	lastSubmenuCommand: string; zenMode: boolean; lazyPiEnabled: boolean; isStreaming: boolean;
	isShutDown: boolean; gitSummary: GitSummary; herdrSnapshot: HerdrSnapshot | null;
	requestRender: () => void; flushStreamRender: () => void; scheduleStreamRender: () => void;
	updateZenStatusBar: (ctx?: ExtensionContext) => void;
	refreshAll: (ctx?: ExtensionContext) => Promise<void>;
	refreshThreads: (ctx?: ExtensionContext, opts?: { currentProjectOnly?: boolean }) => Promise<void>;
	handlePromptSubmit: (event: PromptSubmitEvent) => Promise<void>;
	openPresetsPopup: (args: string | undefined, ctx: ExtensionContext) => Promise<void>;
	getAvailablePresetModels: () => PresetModelOption[];
	resolveFuzzyModel: (query: string, ctx: ExtensionContext) => Promise<ReturnType<ExtensionContext["modelRegistry"]["getAll"]>[number] | undefined>;
	notifyBoth: (msg: string, level?: "info" | "warning" | "error", ctx?: ExtensionContext) => void;
}

export function formatAutoCompactionWarning(
	phase: "start" | "done" | "failed",
	info: AutoCompactionWarningInfo,
): { message: string; level: "warning" | "error" } | null {
	if (info.reason !== "threshold" && info.reason !== "overflow") return null;
	if (phase === "failed" && info.aborted) return null;
	const reason = info.reason === "overflow" ? "context overflow" : "context threshold";
	const tok = typeof info.tokensBefore === "number" && Number.isFinite(info.tokensBefore) && info.tokensBefore > 0
		? ` · ${info.tokensBefore >= 1000 ? `${Math.round(info.tokensBefore / 1000)}k` : Math.round(info.tokensBefore)} tok` : "";
	if (phase === "start") return { level: "warning", message: `⚠ Auto-compacting (${reason}${tok})…` };
	if (phase === "failed") {
		const err = info.errorMessage?.trim();
		return { level: "error", message: `⚠ Auto-compaction failed (${reason})${err ? `: ${err.slice(0, 80)}` : ""}` };
	}
	return { level: "warning", message: `⚠ Auto-compaction occurred (${reason}${tok}${info.willRetry ? " · retrying turn" : ""}) — earlier context summarized` };
}

export function detectHarnessCompactionDrop(
	prevTokens: number | undefined,
	nextTokens: number | undefined,
	opts?: HarnessCompactionDropOptions,
): HarnessCompactionDropWarning | null {
	if (typeof prevTokens !== "number" || typeof nextTokens !== "number" || !Number.isFinite(prevTokens) || !Number.isFinite(nextTokens) || prevTokens <= 0 || nextTokens <= 0) return null;
	const dropped = prevTokens - nextTokens;
	if (prevTokens < (opts?.minPrevTokens ?? 50_000) || dropped < (opts?.minDropTokens ?? 25_000) || dropped / prevTokens < (opts?.minDropRatio ?? 0.35)) return null;
	const fmt = (n: number) => (n >= 1000 ? `${Math.round(n / 1000)}k` : `${Math.round(n)}`);
	const prov = opts?.provider?.trim();
	return {
		prevTokens, nextTokens, droppedTokens: dropped, level: "warning",
		message: `⚠ Harness auto-compaction detected (${prov ? `${prov}: ` : ""}${fmt(prevTokens)} → ${fmt(nextTokens)} tok) — earlier context likely summarized`,
	};
}

export function formatCwdLabel(cwd: string): string {
	const home = process.env.HOME;
	return home && cwd.startsWith(home) ? `~${cwd.slice(home.length) || "/"}` : basename(cwd) || cwd;
}

function walkTree(root: unknown, visit: (node: Record<string, unknown>) => boolean | void, seen = new Set<unknown>()): boolean {
	if (!root || typeof root !== "object" || seen.has(root)) return false;
	seen.add(root);
	const o = root as Record<string, unknown>;
	if (visit(o) === true) return true;
	if (Array.isArray(o.children)) for (const c of o.children) if (walkTree(c, visit, seen)) return true;
	if (Array.isArray(o.items)) for (const it of o.items) if (it && typeof it === "object" && "component" in it && walkTree((it as { component: unknown }).component, visit, seen)) return true;
	return Boolean(o.child && typeof o.child === "object" && walkTree(o.child, visit, seen));
}

const SUBMENU_TITLES: ReadonlyArray<[RegExp, string]> = [
	[/SettingsSelector/i, "/settings"], [/ModelSelector/i, "/model"], [/ScopedModels|ModelsSelector/i, "/scoped-models"],
	[/TreeSelector/i, "/tree"], [/SessionSelector/i, "/resume"], [/UserMessageSelector/i, "/fork"], [/LoginDialog|OAuth/i, "/login"],
];

function collectBashComponents(root: unknown): PiBashExecutionComponentLike[] {
	const out: PiBashExecutionComponentLike[] = [];
	walkTree(root, (v) => {
		if (typeof v.command === "string" && Array.isArray(v.outputLines) && typeof v.status === "string" && typeof v.appendOutput === "function" && typeof v.setComplete === "function") {
			out.push(v as unknown as PiBashExecutionComponentLike);
		}
	});
	return out;
}

const summarizeBash = (cmd: string, excl: boolean): string => {
	const c = cmd.replace(/\s+/g, " ").trim();
	return `${excl ? "!!" : "!"}${c.length > 44 ? `${c.slice(0, 41)}…` : c}`;
};

type TuiInternals = {
	mode?: string;
	renderedOverlayLayouts?: Array<{ entry?: { component: Component; hidden?: boolean }; row: number; col: number; width: number; height: number }>;
	overlayStack?: Array<{ component: unknown; hidden?: boolean }>;
	getFocusedComponent?: () => unknown;
};

export function createOverlayHost(s: HostState) {
	let editorContainer: { children: Component[] } | undefined;
	let mainScreenMouseEnabled = false, lastDockedH = 0, dockSyncScheduled = false;
	const mouseBridge = new TerminalMouseBridge();
	let activeUserBash: ActiveUserBashState | undefined;
	let lastObservedTokens: number | undefined, lastObservedSid: string | undefined, suppressNextDropWarn = false;
	let pendingGit: { cwd: string; promise: Promise<TurnGitSnapshot | null> } | undefined;
	let activeGit: { checkpointId: string; cwd: string; promise: Promise<TurnGitSnapshot | null> } | undefined;
	let liveDiffInFlight = false;
	let liveDiffDebounceTimer: ReturnType<typeof setTimeout> | undefined;
	let turnHadModifyingTool = false;
	let lastKnownGit: { cwd: string; snap: TurnGitSnapshot; headSha: string | null } | undefined;
	type BaselineEntry = { cwd: string; worktreePath?: string; promise: Promise<TurnGitSnapshot | null>; headShaPromise: Promise<string | null>; capturedAt: number };
	const subagentBaselines = new Map<string, BaselineEntry>();
	let lastCodemodeBaseline: BaselineEntry | undefined;
	const pendingPingDiffs = new Map<string, Promise<void>>();

	const isAltScreen = (tui: TUI | undefined): boolean => Boolean(tui && (tui as unknown as TuiInternals).mode === "fullscreen");
	const reapplyMouse = () => { if (mainScreenMouseEnabled && s.overlayTui && !isAltScreen(s.overlayTui)) try { s.overlayTui.terminal?.write?.(ENABLE_SGR_MOUSE); } catch {} };

	const disableMainScreenMouse = () => {
		if (!mainScreenMouseEnabled) return;
		mainScreenMouseEnabled = false;
		mouseBridge.reset();
		try { s.overlayTui?.terminal?.write?.(DISABLE_SGR_MOUSE); } catch {}
		process.off("exit", disableMainScreenMouse);
		process.off("SIGCONT", reapplyMouse);
	};

	const enableMainScreenMouse = () => {
		if (mainScreenMouseEnabled || !s.overlayTui || isAltScreen(s.overlayTui) || typeof s.overlayTui.terminal?.write !== "function") return;
		try {
			s.overlayTui.terminal.write(ENABLE_SGR_MOUSE);
			mainScreenMouseEnabled = true;
			process.off("exit", disableMainScreenMouse); process.on("exit", disableMainScreenMouse);
			process.off("SIGCONT", reapplyMouse); process.on("SIGCONT", reapplyMouse);
		} catch {}
	};

	const dispatchMouse = (ev: TuiMouseEvent): boolean => {
		if (!s.overlayTui || !s.view) return false;
		const layouts = (s.overlayTui as unknown as TuiInternals).renderedOverlayLayouts;
		if (Array.isArray(layouts)) {
			for (let i = layouts.length - 1; i >= 0; i--) {
				const l = layouts[i];
				if (!l?.entry || l.entry.hidden || ev.screenX < l.col || ev.screenX >= l.col + l.width || ev.screenY < l.row || ev.screenY >= l.row + l.height) continue;
				const res = l.entry.component.handleMouse?.({ ...ev, x: ev.screenX - l.col, y: ev.screenY - l.row, width: l.width, height: l.height });
				return res ? Boolean(res.render ?? (res.focus || ev.type === "click" || ev.type === "drag" || ev.type === "wheel")) : false;
			}
		}
		return Boolean(s.view.handleMouse(ev)?.render);
	};

	const resolveEditorContainer = () => {
		if (!editorContainer && s.overlayTui && s.capturedEditor) {
			walkTree(s.overlayTui, (o) => { if (Array.isArray(o.children) && o.children.includes(s.capturedEditor)) { editorContainer = o as { children: Component[] }; return true; } });
		}
		return editorContainer;
	};

	const hasOtherVisibleOverlay = (): boolean => {
		const stack = (s.overlayTui as unknown as TuiInternals | undefined)?.overlayStack;
		return Array.isArray(stack) && stack.some((e) => e.component !== s.view && !e.hidden);
	};

	const getActiveSubmenu = (): { component: Component; title: string } | undefined => {
		if (s.askUser.isBlocked() && hasOtherVisibleOverlay()) return undefined;
		const active = resolveEditorContainer()?.children.find((c) => c !== s.capturedEditor);
		if (!active) return undefined;
		const name = active.constructor?.name ?? "";
		return { component: active, title: SUBMENU_TITLES.find(([re]) => re.test(name))?.[1] ?? (s.lastSubmenuCommand || "Submenu") };
	};

	const measureBottomH = (): number => {
		const termH = s.overlayTui?.terminal?.rows ?? 0;
		const layouts = (s.overlayTui as unknown as TuiInternals | undefined)?.renderedOverlayLayouts;
		if (!hasOtherVisibleOverlay() || termH <= 0 || !Array.isArray(layouts)) return 0;
		let reserved = 0;
		for (const l of layouts) if (l?.entry && l.entry.component !== s.view && !l.entry.hidden && l.height > 0 && l.height < termH && l.row + l.height >= termH - 1) reserved = Math.max(reserved, l.height);
		return reserved;
	};

	const getBottomOverlayHeight = (): number => {
		const other = hasOtherVisibleOverlay(), height = other ? measureBottomH() : 0;
		lastDockedH = height;
		if ((other || height > 0) && !dockSyncScheduled) {
			dockSyncScheduled = true;
			queueMicrotask(() => { dockSyncScheduled = false; if (measureBottomH() !== lastDockedH) s.requestRender(); });
		}
		return height;
	};

	const handleTerminalInput = (data: string): { consume: true } | undefined => {
		if (s.overlayTui && s.view && s.overlayHandle && !s.overlayHandle.isHidden() && !isAltScreen(s.overlayTui)) {
			const parsed = parseTerminalMouseSequences(data);
			if (parsed.events.length > 0) {
				const cols = s.overlayTui.terminal?.columns ?? 120, rows = s.overlayTui.terminal?.rows ?? 36;
				let dirty = false;
				for (const raw of parsed.events) for (const ev of mouseBridge.translate(raw, cols, rows)) if (dispatchMouse(ev)) dirty = true;
				if (dirty) s.requestRender();
				return { consume: true };
			}
		}
		if (s.overlayHandle && !s.overlayHandle.isHidden() && !s.overlayHandle.isFocused() && !getActiveSubmenu() && !hasOtherVisibleOverlay() && !s.askUser.isBlocked()) {
			const focused = (s.overlayTui as unknown as TuiInternals | undefined)?.getFocusedComponent?.();
			if (!focused || focused === s.capturedEditor) s.overlayHandle.focus();
		}
		return undefined;
	};

	const getBranch = (ctx?: ExtensionContext): Array<Record<string, unknown>> => {
		try { return (getSm(ctx ?? s.lastCtx)?.getBranch?.() ?? []) as Array<Record<string, unknown>>; } catch { return []; }
	};

	const findNewBashEntry = (ctx: ExtensionContext | undefined, lenBefore: number, command: string) => {
		const branch = getBranch(ctx);
		let fallback: { entryId?: string; message: Record<string, unknown> } | undefined;
		for (let i = branch.length - 1; i >= Math.max(0, Math.min(lenBefore, branch.length)); i--) {
			const raw = branch[i];
			if (raw?.type !== "message" || !raw.message || typeof raw.message !== "object") continue;
			const msg = raw.message as Record<string, unknown>;
			if (msg.role !== "bashExecution") continue;
			const hit = { entryId: typeof raw.id === "string" ? raw.id : undefined, message: msg };
			if (msg.command === command) return hit;
			fallback ??= hit;
		}
		return fallback;
	};

	const clearBashTimer = () => { if (activeUserBash?.pollTimer) { clearInterval(activeUserBash.pollTimer); activeUserBash.pollTimer = undefined; } };

	const syncActiveUserBashComponent = (run: ActiveUserBashState): boolean => {
		if (!run.component && s.overlayTui) {
			const comps = collectBashComponents(s.overlayTui);
			for (let i = comps.length - 1; i >= 0; i--) if (!run.existingComponents.has(comps[i]!) && comps[i]!.command === run.command) { run.component = comps[i]; break; }
		}
		if (!run.component) return false;
		const nextOut = run.component.outputLines.join("\n");
		if (nextOut !== run.lastOutput) { run.lastOutput = nextOut; s.checkpoints.onUserBashUpdate(nextOut); s.scheduleStreamRender(); }
		return run.component.status !== "running";
	};

	const finishUserBash = (ctx?: ExtensionContext, override?: { errorMessage?: string; cancelled?: boolean }) => {
		const run = activeUserBash;
		if (!run) return;
		clearBashTimer();
		syncActiveUserBashComponent(run);
		activeUserBash = undefined;
		const targetCtx = ctx ?? s.lastCtx, hit = findNewBashEntry(targetCtx, run.branchLenBefore, run.command), msg = hit?.message, comp = run.component;
		const exitCode = typeof msg?.exitCode === "number" ? msg.exitCode : typeof comp?.exitCode === "number" ? comp.exitCode : undefined;
		const cancelled = override?.cancelled === true || msg?.cancelled === true || comp?.status === "cancelled";
		const ckpt = s.checkpoints.onUserBashEnd({
			output: typeof msg?.output === "string" ? msg.output : comp ? comp.outputLines.join("\n") : run.lastOutput || undefined,
			exitCode, cancelled,
			truncated: msg?.truncated === true || comp?.truncationResult?.truncated === true,
			fullOutputPath: typeof msg?.fullOutputPath === "string" ? msg.fullOutputPath : comp?.fullOutputPath,
			fullOutputError: typeof msg?.fullOutputError === "string" ? msg.fullOutputError : comp?.fullOutputError,
			errorMessage: override?.errorMessage ?? (comp?.status === "error" && exitCode === undefined ? "Bash command failed" : undefined),
			entryId: hit?.entryId,
		});
		s.flushStreamRender();
		s.updateZenStatusBar(targetCtx);
		const g = getGlyphs(), label = summarizeBash(run.command, run.excludeFromContext), dur = formatDurationCompact(ckpt?.userBash?.durationMs ?? Date.now() - run.startedAt);
		s.view?.showToast(cancelled ? `${g.cross} Cancelled ${label}` : ckpt?.userBash?.status === "error" ? `${g.cross} ${label}${exitCode !== undefined ? ` (exit ${exitCode})` : " (failed)"}` : `${g.check} ${label}${dur ? ` (${dur})` : ""}`);
		if (targetCtx && !s.isShutDown) void s.refreshAll(targetCtx);
	};

	const beginUserBash = (command: string, excludeFromContext: boolean, ctx: ExtensionContext | undefined, fromPromptSubmit: boolean): ActiveUserBashState => {
		clearBashTimer();
		const run: ActiveUserBashState = {
			command, excludeFromContext, startedAt: Date.now(), branchLenBefore: getBranch(ctx).length,
			existingComponents: new Set(s.overlayTui ? collectBashComponents(s.overlayTui) : []), lastOutput: "", fromPromptSubmit,
		};
		s.checkpoints.onUserBashStart(command, excludeFromContext);
		s.view?.onNewTurnStarted();
		activeUserBash = run;
		run.pollTimer = setInterval(() => {
			if (activeUserBash !== run) return;
			const done = syncActiveUserBashComponent(run);
			if (!run.fromPromptSubmit && (done || findNewBashEntry(ctx, run.branchLenBefore, run.command))) finishUserBash(ctx);
		}, 60);
		run.pollTimer.unref?.();
		s.view?.showToast(`Running ${summarizeBash(command, excludeFromContext)}…`, 2500);
		s.flushStreamRender();
		s.updateZenStatusBar(ctx);
		return run;
	};

	return {
		enableMainScreenMouse, disableMainScreenMouse, handleTerminalInput, resolveEditorContainer,
		resetEditorContainer: () => { editorContainer = undefined; },
		getActiveSubmenu, hasOtherVisibleOverlay, getBottomOverlayHeight,
		beginUserBash, finishUserBash, syncActiveUserBashComponent,
		clearActiveUserBash: () => { clearBashTimer(); activeUserBash = undefined; },
		isActiveUserBash: (run: ActiveUserBashState) => activeUserBash === run,
		getActiveUserBash: () => activeUserBash,
		hasActiveUserBash: () => Boolean(activeUserBash),
		resetObservedContextBaseline: (suppressNext = false, sessionId?: string) => {
			lastObservedTokens = undefined;
			if (sessionId !== undefined) lastObservedSid = sessionId;
			if (suppressNext) suppressNextDropWarn = true;
		},
		observeInitialContext: (ctx: ExtensionContext) => {
			const tok = ctx.getContextUsage?.()?.tokens;
			if (typeof tok === "number" && Number.isFinite(tok) && tok > 0) lastObservedTokens = tok;
		},
		checkHarnessContextCompactionDrop: (ctx: ExtensionContext) => {
			const sid = ctx.sessionManager?.getSessionId?.();
			if (sid && lastObservedSid && sid !== lastObservedSid) lastObservedTokens = undefined;
			const cur = ctx.getContextUsage?.()?.tokens;
			if (typeof cur !== "number" || !Number.isFinite(cur) || cur <= 0) return;
			if (!suppressNextDropWarn && lastObservedTokens !== undefined) {
				const drop = detectHarnessCompactionDrop(lastObservedTokens, cur, { provider: ctx.model?.provider });
				if (drop) { s.checkpoints.recordCompaction(); s.view?.showToast(drop.message, 8000, drop.level); ctx.ui?.notify?.(drop.message, drop.level); }
			}
			suppressNextDropWarn = false; lastObservedTokens = cur; if (sid) lastObservedSid = sid;
		},
		primePendingTurnGitBaseline: (cwd: string | undefined) => { if (cwd && !pendingGit) { turnHadModifyingTool = false; pendingGit = { cwd, promise: captureTurnTreeSnapshot(cwd) }; } },
		bindTurnGitBaseline: (ckptId: string, cwd: string | undefined) => {
			const targetCwd = cwd ?? pendingGit?.cwd;
			if (!targetCwd || activeGit?.checkpointId === ckptId) return;
			const promise = pendingGit?.cwd === targetCwd ? pendingGit.promise : captureTurnTreeSnapshot(targetCwd);
			pendingGit = undefined;
			turnHadModifyingTool = false;
			activeGit = { checkpointId: ckptId, cwd: targetCwd, promise };
		},
		hasActiveTurnGitBaseline: () => Boolean(activeGit),
		markTurnModifyingTool: () => { turnHadModifyingTool = true; },
		scheduleLiveTurnDiff: (cwd: string | undefined, delayMs = 450) => {
			if (!cwd || s.isShutDown) return;
			if (liveDiffDebounceTimer) clearTimeout(liveDiffDebounceTimer);
			liveDiffDebounceTimer = setTimeout(() => {
				liveDiffDebounceTimer = undefined;
				if (s.isShutDown) return;
				const b = activeGit;
				if (!b || liveDiffInFlight) return;
				turnHadModifyingTool = true;
				liveDiffInFlight = true;
				void (async () => {
					try {
						const pre = await b.promise;
						if (!pre || s.isShutDown) return;
						const diffs = await diffTurnTreeSnapshots(cwd, pre);
						if (diffs.length > 0 && !s.isShutDown) { s.checkpoints.applyTurnDiffs(b.checkpointId, diffs, cwd); s.flushStreamRender(); }
					} catch {} finally { liveDiffInFlight = false; }
				})();
			}, delayMs);
			liveDiffDebounceTimer.unref?.();
		},
		syncLiveTurnDiff: async (cwd: string | undefined) => {
			const b = activeGit;
			if (!b || !cwd || liveDiffInFlight || s.isShutDown) return;
			turnHadModifyingTool = true;
			liveDiffInFlight = true;
			try {
				const pre = await b.promise;
				if (!pre || s.isShutDown) return;
				const diffs = await diffTurnTreeSnapshots(cwd, pre);
				if (diffs.length > 0 && !s.isShutDown) { s.checkpoints.applyTurnDiffs(b.checkpointId, diffs, cwd); s.flushStreamRender(); }
			} catch {} finally { liveDiffInFlight = false; }
		},
		primeSessionGitBaseline: (cwd: string | undefined) => {
			if (!cwd) return;
			void Promise.all([captureTurnTreeSnapshot(cwd), captureHeadSha(cwd)]).then(([snap, headSha]) => {
				if (snap && !s.isShutDown) lastKnownGit = { cwd, snap, headSha };
			}).catch(() => {});
		},
		recordSubagentGitBaseline: (toolCallId: string, name: string | undefined, cwd: string | undefined) => {
			if (!cwd) return;
			const entry: BaselineEntry = { cwd, promise: captureTurnTreeSnapshot(cwd), headShaPromise: captureHeadSha(cwd), capturedAt: Date.now() };
			subagentBaselines.set(`call:${toolCallId}`, entry);
			if (name?.trim()) subagentBaselines.set(`name:${name.trim()}`, entry);
		},
		bindSubagentBaselineToSession: (toolCallId: string, details: Record<string, unknown> | undefined) => {
			const entry = subagentBaselines.get(`call:${toolCallId}`);
			subagentBaselines.delete(`call:${toolCallId}`);
			if (!entry || !details) return;
			const wt = details.worktree && typeof details.worktree === "object" ? (details.worktree as Record<string, unknown>) : undefined;
			const worktreePath = (typeof details.worktreePath === "string" && details.worktreePath.trim()) || (typeof wt?.path === "string" && wt.path.trim()) || undefined;
			if (worktreePath) entry.worktreePath = worktreePath;
			const sessionFile = typeof details.sessionFile === "string" && details.sessionFile.trim() ? details.sessionFile.trim() : undefined;
			const name = typeof details.name === "string" && details.name.trim() ? details.name.trim() : undefined;
			if (sessionFile) subagentBaselines.set(`session:${sessionFile}`, entry);
			if (name) subagentBaselines.set(`name:${name}`, entry);
		},
		recordCodemodeGitBaseline: (cwd: string | undefined) => {
			if (!cwd) return;
			const now = Date.now();
			if (!turnHadModifyingTool) {
				if (lastCodemodeBaseline?.cwd === cwd && now - lastCodemodeBaseline.capturedAt < 2000) return;
				if (activeGit?.cwd === cwd) {
					const headShaPromise = lastCodemodeBaseline?.cwd === cwd
						? lastCodemodeBaseline.headShaPromise
						: lastKnownGit?.cwd === cwd
							? Promise.resolve(lastKnownGit.headSha)
							: captureHeadSha(cwd);
					lastCodemodeBaseline = { cwd, promise: activeGit.promise, headShaPromise, capturedAt: now };
					return;
				}
			}
			lastCodemodeBaseline = { cwd, promise: captureTurnTreeSnapshot(cwd), headShaPromise: captureHeadSha(cwd), capturedAt: now };
		},
		captureAgentPingCheckpointDiff: async (ckptId: string, ping: AgentPingRecord, ctx: ExtensionContext | undefined) => {
			const parentCwd = ctx?.cwd ?? lastKnownGit?.cwd;
			if (!parentCwd || s.isShutDown) return;
			const sessionKey = ping.sessionPath ? `session:${ping.sessionPath}` : undefined;
			const nameKey = ping.name ? `name:${ping.name}` : undefined;
			const entry = (sessionKey ? subagentBaselines.get(sessionKey) : undefined)
				?? (nameKey ? subagentBaselines.get(nameKey) : undefined)
				?? lastCodemodeBaseline;
			const worktreePath = ping.worktreePath ?? entry?.worktreePath;
			const task = (async () => {
				try {
					const baselineSnap = entry ? await entry.promise : lastKnownGit?.snap ?? null;
					const parentHeadSha = entry ? await entry.headShaPromise : lastKnownGit?.headSha ?? null;
					if (s.isShutDown) return;
					const captured = await captureAgentDiffSnapshot({
						parentCwd, worktreePath,
						baseline: worktreePath ? null : baselineSnap,
						parentHeadSha,
					});
					if (s.isShutDown) return;
					let diffs = captured.diffs;
					if (diffs.length === 0 && ping.sessionPath) {
						diffs = extractDiffsFromChildSessionFile(ping.sessionPath, worktreePath ?? parentCwd);
					}
					if (diffs.length > 0) {
						s.checkpoints.applyTurnDiffs(ckptId, diffs, captured.cwd || parentCwd);
						const ckpt = s.checkpoints.getById(ckptId);
						if (ckpt && ckpt.diffs.length > 0) {
							try { s.pi.appendEntry(CHECKPOINT_DIFF_ENTRY_TYPE, { checkpointId: ckpt.id, diffs: sanitizePersistedDiffs(ckpt.diffs), capturedAt: Date.now() }); } catch {}
						}
						s.flushStreamRender();
					}
					if (!worktreePath && captured.endSnapshot) {
						const headSha = await captureHeadSha(parentCwd).catch(() => null);
						lastKnownGit = { cwd: parentCwd, snap: captured.endSnapshot, headSha };
						activeGit = { checkpointId: ckptId, cwd: parentCwd, promise: Promise.resolve(captured.endSnapshot) };
					}
				} catch {} finally {
					pendingPingDiffs.delete(ckptId);
				}
			})();
			pendingPingDiffs.set(ckptId, task);
			await task;
		},
		finalizeTurnGitDiff: async (ctx: ExtensionContext) => {
			if (liveDiffDebounceTimer) { clearTimeout(liveDiffDebounceTimer); liveDiffDebounceTimer = undefined; }
			const b = activeGit, p = pendingGit;
			activeGit = pendingGit = undefined;
			turnHadModifyingTool = false;
			const ckpt = (b ? s.checkpoints.getById(b.checkpointId) : undefined) ?? s.checkpoints.getLatest();
			if (!ckpt || s.isShutDown) return;
			const inflightPing = pendingPingDiffs.get(ckpt.id);
			if (inflightPing) { try { await inflightPing; } catch {} }
			if (s.isShutDown) return;
			const cwd = b?.cwd ?? p?.cwd ?? ctx.cwd;
			try {
				const pre = b?.promise || p?.promise ? await (b?.promise ?? p?.promise) : null;
				const post = cwd && !s.isShutDown ? await captureTurnTreeSnapshot(cwd) : null;
				if (post && cwd && !s.isShutDown) {
					const headSha = await captureHeadSha(cwd).catch(() => null);
					lastKnownGit = { cwd, snap: post, headSha };
				}
				if (pre && post && cwd && !s.isShutDown) { const diffs = await diffTurnTreeSnapshots(cwd, pre, post); if (diffs.length > 0) s.checkpoints.applyTurnDiffs(ckpt.id, diffs, cwd); }
				if (ckpt.diffs.length > 0 && !s.isShutDown) {
					try { s.pi.appendEntry(CHECKPOINT_DIFF_ENTRY_TYPE, { checkpointId: ckpt.id, diffs: sanitizePersistedDiffs(ckpt.diffs), capturedAt: Date.now() }); } catch {}
					s.flushStreamRender();
				}
			} catch {}
		},
		dispose: () => { if (liveDiffDebounceTimer) { clearTimeout(liveDiffDebounceTimer); liveDiffDebounceTimer = undefined; } clearBashTimer(); activeUserBash = undefined; disableMainScreenMouse(); editorContainer = undefined; },
	};
}
