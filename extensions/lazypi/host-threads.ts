import { existsSync, watch, type FSWatcher } from "node:fs";
import { basename, dirname } from "node:path";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { shellQuoteSessionPath } from "./herdr-bridge.ts";
import { getSm, type HostState } from "./host-overlay.ts";
import { parseWorkflowSessionPathFast } from "./host-services.ts";
import type { PromptSubmitEvent } from "./prompt-input.ts";
import type { PersistedThreadStore, SharedThreadsLeaderInfo, ThreadUiSyncState } from "./threads.ts";
import type { Checkpoint, ForkTreeNode, ThreadNode } from "./types.ts";
import type { ParsedWorkflowThreadTarget } from "./workflows-runtime.ts";
import type { WorkspaceCallbacks } from "./workspace-view.ts";

type ThreadsMod = typeof import("./threads.ts");
type ForksMod = typeof import("./forks.ts");

export function detectSubagentContextFast(env: NodeJS.ProcessEnv = process.env): { isSubagent: boolean; subagentId?: string; depth: number } {
	const subagentId = env.PI_SUBAGENT_ID?.trim() || undefined, raw = env.PI_SUBAGENT_DEPTH?.trim();
	const depth = raw !== undefined && /^\d+$/.test(raw) ? Number.parseInt(raw, 10) : 0;
	return { isSubagent: Boolean(subagentId) || depth > 0, subagentId, depth };
}

export function createThreadsController(
	s: HostState,
	wf: { ensure: () => Promise<unknown>; sync: () => void; dismiss: (t: ParsedWorkflowThreadTarget) => Promise<void>; extraNodes: (cwd: string) => ThreadNode[] },
) {
	let tm: ThreadsMod | undefined, fm: ForksMod | undefined;
	let storePath: string | undefined, store: PersistedThreadStore | undefined;
	let threadTree: ThreadNode[] = [], forkTree: ForkTreeNode[] = [];
	let threadRefreshSeq = 0, forkRefreshSeq = 0, lastAppliedUiSyncAt = 0;
	let sharedThreadsLeader: SharedThreadsLeaderInfo = { isLeader: true, siblingPaneCount: 1 };
	let pollTimer: ReturnType<typeof setInterval> | undefined, storeWatcher: FSWatcher | undefined;
	let pendingSwitchSessionPath: string | undefined;
	const consumedPrompts = new Set<string>();

	const ensureTm = async (): Promise<ThreadsMod> => {
		if (!tm) { tm = await import("./threads.ts"); storePath = tm.resolveThreadsStorePath(); store = tm.emptyThreadStore(); }
		return tm;
	};
	const ensureFm = async (): Promise<ForksMod> => (fm ??= await import("./forks.ts"));

	const triggerPendingSessionSwitch = (sessionPath: string) => {
		pendingSwitchSessionPath = sessionPath;
		if (s.capturedEditor?.onSubmit) { s.capturedEditor.onSubmit("/lazypi switch-pending"); return; }
		s.pi.sendUserMessage("/lazypi switch-pending", { expandPromptTemplates: true });
	};

	const stopThreadPolling = () => {
		if (pollTimer) { clearInterval(pollTimer); pollTimer = undefined; }
		if (storeWatcher) { try { storeWatcher.close(); } catch {} storeWatcher = undefined; }
	};

	const writeUiSync = (sync: Omit<ThreadUiSyncState, "handedOffAt">) => {
		if (!tm || !storePath) return;
		store = tm.loadThreadStore(storePath);
		lastAppliedUiSyncAt = Math.max(Date.now(), lastAppliedUiSyncAt + 1);
		tm.writeThreadUiSync(store, { ...sync, handedOffAt: lastAppliedUiSyncAt }, storePath);
	};

	const persistThreadUiHandoff = (
		targetSessionPath?: string,
		opts?: { targetPaneId?: string; preserveTargetZen?: boolean; activeFocus?: ThreadUiSyncState["activeFocus"]; sourceAction?: ThreadUiSyncState["sourceAction"]; threadFilter?: ThreadUiSyncState["threadFilter"]; zenMode?: boolean },
	) => {
		if (!s.view) return;
		const base = s.view.exportThreadUiSync(targetSessionPath);
		writeUiSync({
			...base, targetPaneId: opts?.targetPaneId,
			...(opts?.activeFocus ? { activeFocus: opts.activeFocus } : {}),
			...(opts?.sourceAction ? { sourceAction: opts.sourceAction } : {}),
			...(opts?.threadFilter ? { threadFilter: opts.threadFilter } : {}),
			zenMode: opts?.preserveTargetZen ? undefined : (opts?.zenMode ?? base.zenMode),
		});
	};

	const syncUiFromThreadStore = (ctx?: ExtensionContext, triggerRefresh = false) => {
		const target = ctx ?? s.lastCtx, curFile = getSm(target)?.getSessionFile?.();
		if (tm && storePath && curFile) {
			const pending = tm.consumePendingThreadPrompt(curFile, storePath);
			if (pending && !consumedPrompts.has(pending.id)) {
				consumedPrompts.add(pending.id);
				if (consumedPrompts.size > 64) { const first = consumedPrompts.values().next().value; if (first) consumedPrompts.delete(first); }
				void s.handlePromptSubmit({ text: pending.text, mode: pending.mode === "followUp" ? "followUp" : "send" });
			}
		}
		if (!s.view || !tm || !storePath) return;
		const sync = tm.readThreadUiSync(storePath);
		if (!sync || sync.handedOffAt <= lastAppliedUiSyncAt) return;
		lastAppliedUiSyncAt = sync.handedOffAt;
		const targeted = s.view.applyThreadUiSync(sync, curFile, process.env.HERDR_PANE_ID);
		if (targeted && typeof sync.zenMode === "boolean" && sync.zenMode !== s.zenMode) { s.zenMode = sync.zenMode; s.view.setZenMode(sync.zenMode); }
		if (targeted && triggerRefresh && !s.isShutDown) void refreshThreads(target);
	};

	const refreshForks = async (ctx?: ExtensionContext) => {
		const target = ctx ?? s.lastCtx;
		if (!target || s.isShutDown) return;
		const seq = ++forkRefreshSeq, mod = await ensureFm();
		if (s.isShutDown || seq !== forkRefreshSeq) return;
		const sm = getSm(target);
		const next = await mod.listForkTreeForSession({ cwd: target.cwd, sessionDir: sm?.getSessionDir?.(), currentSessionFile: sm?.getSessionFile?.(), currentSessionId: sm?.getSessionId?.(), currentSessionName: sm?.getSessionName?.() });
		if (!s.isShutDown && seq === forkRefreshSeq) { forkTree = next; s.requestRender(); }
	};

	const refreshThreads = async (ctx?: ExtensionContext) => {
		const target = ctx ?? s.lastCtx;
		if (!target || s.isShutDown) return;
		const seq = ++threadRefreshSeq, mod = await ensureTm();
		if (s.isShutDown || seq !== threadRefreshSeq) return;
		store = mod.loadThreadStore(storePath!);
		s.herdrSnapshot = s.herdrBridge.isAvailable() ? await s.herdrBridge.getSnapshot().catch(() => null) : null;
		if (s.isShutDown || seq !== threadRefreshSeq) return;
		const sm = getSm(target);
		let branchEntries: Array<Record<string, unknown>> = [];
		try { branchEntries = sm?.getBranch?.() ?? []; } catch {}
		const next = await mod.listWorkspaceThreadTree({
			cwd: target.cwd, sessionDir: sm?.getSessionDir?.(), currentSessionFile: sm?.getSessionFile?.(),
			currentSessionId: sm?.getSessionId?.(), currentSessionName: sm?.getSessionName?.(),
			currentBranchEntries: branchEntries, currentStreaming: s.isStreaming, currentBlocked: s.askUser.isBlocked(),
			currentPaneId: process.env.HERDR_PANE_ID, herdrSnapshot: s.herdrSnapshot, persisted: store,
		});
		if (!s.isShutDown && seq === threadRefreshSeq) {
			threadTree = next;
			sharedThreadsLeader = mod.resolveSharedThreadsLeader(s.herdrSnapshot, process.env.HERDR_PANE_ID, next);
			syncUiFromThreadStore(target, false);
			s.requestRender();
		}
	};

	const startThreadPolling = () => {
		if (!s.overlayMounted || !s.lazyPiEnabled || !s.herdrBridge.isAvailable() || s.isShutDown) return;
		if (!pollTimer) {
			pollTimer = setInterval(() => { if (!s.overlayMounted || !s.lazyPiEnabled || s.isShutDown) stopThreadPolling(); else void refreshThreads(); }, 2500);
			pollTimer.unref?.();
		}
		if (!storeWatcher && storePath) {
			try {
				const dir = dirname(storePath), file = basename(storePath);
				if (existsSync(dir)) {
					storeWatcher = watch(dir, (_ev, name) => { if (!name || String(name) === file) syncUiFromThreadStore(undefined, true); });
					(storeWatcher as unknown as { unref?: () => void }).unref?.();
				}
			} catch {}
		}
	};

	const openInHerdrOrSwitch = async (node: ThreadNode, target: ExtensionContext | undefined, mode: "activate" | "prompt") => {
		if (!s.herdrBridge.isAvailable()) { triggerPendingSessionSwitch(node.sessionPath); return; }
		if (node.paneId) {
			const focused = await s.herdrBridge.focusThreadPane(node.paneId, node.workspaceId, node.tabId);
			if (focused && mode === "activate") s.view?.focusPane("output");
			else if (!focused) s.view?.showToast(mode === "activate" ? `Could not focus Herdr pane for "${node.name}"` : `Could not focus "${node.name}" to deliver prompt`);
			return;
		}
		const sp = await s.herdrBridge.spawnSessionInNewWorkspace({
			workspaceId: s.herdrBridge.resolveCurrentWorkspaceId(s.herdrSnapshot),
			cwd: node.worktreePath || node.cwd || target?.cwd || process.cwd(), label: node.name, sessionPath: node.sessionPath, focus: true,
		});
		if (sp.ok) {
			if (mode === "activate") s.view?.focusPane("output");
			s.view?.showToast(mode === "activate" ? `Reopened "${node.name}" in Herdr` : `Sending prompt to "${node.name}"…`);
			void refreshThreads(target);
		} else s.view?.showToast(`${mode === "activate" ? "Reopen failed" : `Failed to open "${node.name}"`}: ${sp.error ?? "unknown error"}`);
	};

	const activateThread = async (node: ThreadNode, ctx?: ExtensionContext) => {
		const wfTarget = parseWorkflowSessionPathFast(node.sessionPath);
		if (wfTarget) {
			if (wfTarget.kind === "node" && node.paneId && s.herdrBridge.isAvailable() && (await s.herdrBridge.focusThreadPane(node.paneId, node.workspaceId, node.tabId))) { s.view?.showToast(`Focused Herdr pane for ${node.name}`); return; }
			await wf.ensure(); wf.sync();
			if (wfTarget.kind === "loop") { s.view?.taskboardHub.openWorkflows("loops"); s.view?.taskboardHub.workflowsModal.focusLoop(wfTarget.loopId, true); }
			else { s.view?.taskboardHub.openWorkflows("runs"); s.view?.taskboardHub.workflowsModal.focusRun(wfTarget.runId, wfTarget.kind === "node" ? wfTarget.nodeId : undefined, wfTarget.kind === "node"); }
			s.requestRender();
			return;
		}
		if (node.isCurrent) { s.view?.showToast("Already on current thread"); return; }
		if (!node.paneId && (node.isSynthetic || !node.sessionPath)) { s.view?.showToast(s.herdrBridge.isAvailable() ? "Subagent has no saved session file to reopen" : "Subagent has no saved session file"); return; }
		await ensureTm();
		if (s.herdrBridge.isAvailable()) persistThreadUiHandoff(node.sessionPath, { ...(node.paneId ? { targetPaneId: node.paneId, preserveTargetZen: node.kind === "subagent" } : {}), activeFocus: "output", sourceAction: "activate" });
		await openInHerdrOrSwitch(node, ctx ?? s.lastCtx, "activate");
	};

	const submitPromptToThread = async (node: ThreadNode, event: PromptSubmitEvent, ctx?: ExtensionContext) => {
		if (node.isCurrent) { void s.handlePromptSubmit(event); return; }
		if (node.isSynthetic || !node.sessionPath) { s.view?.showToast("Subagent has no saved session file"); return; }
		const mod = await ensureTm();
		store = mod.loadThreadStore(storePath!);
		if (node.resolved) mod.markThreadUnresolved(store, node.sessionPath, storePath!);
		mod.writePendingThreadPrompt(store, { id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`, targetSessionPath: node.sessionPath, text: event.text, mode: event.mode === "followUp" ? "followUp" : "prompt", createdAt: Date.now() }, storePath!);
		persistThreadUiHandoff(node.sessionPath, { targetPaneId: node.paneId, activeFocus: "output", sourceAction: "activate" });
		await openInHerdrOrSwitch(node, ctx ?? s.lastCtx, "prompt");
	};

	const resolvedMeta = (n: ThreadNode) => ({ name: n.name, kind: n.kind, parentSessionPath: n.parentSessionPath, worktreeBranch: n.worktreeBranch, worktreePath: n.worktreePath, summary: n.summary });

	const resolveThread = async (node: ThreadNode) => {
		const wfTarget = parseWorkflowSessionPathFast(node.sessionPath);
		if (wfTarget) { await wf.dismiss(wfTarget); s.view?.showToast(`Dismissed ${node.name}`); s.requestRender(); return; }
		const mod = await ensureTm();
		store = mod.loadThreadStore(storePath!);
		mod.markThreadResolved(store, node.sessionPath, resolvedMeta(node), storePath!);
		const parked = Boolean(node.paneId && !node.isCurrent && node.status !== "working" && node.status !== "blocked" && s.herdrBridge.isAvailable() && (await s.herdrBridge.closePane(node.paneId)));
		s.view?.showToast(parked ? `Resolved & parked "${node.name}" (H for history)` : `Resolved "${node.name}" (H for history)`);
		void refreshThreads();
	};

	const unresolveThread = async (node: ThreadNode) => {
		const mod = await ensureTm();
		store = mod.loadThreadStore(storePath!);
		mod.markThreadUnresolved(store, node.sessionPath, storePath!);
		s.view?.showToast(`Restored "${node.name}"`);
		await activateThread({ ...node, resolved: false });
		void refreshThreads();
	};

	const bulkResolveThreads = async (parentSessionPath: string) => {
		const mod = await ensureTm(), targets = mod.getBulkResolvableChildThreads(threadTree, parentSessionPath);
		if (targets.length === 0) { s.view?.showToast("No completed child threads to resolve"); return; }
		store = mod.loadThreadStore(storePath!);
		let parked = 0;
		for (const child of targets) {
			mod.markThreadResolved(store, child.sessionPath, resolvedMeta(child), storePath!);
			if (child.paneId && !child.isCurrent && s.herdrBridge.isAvailable() && (await s.herdrBridge.closePane(child.paneId))) parked++;
		}
		s.view?.showToast(`Resolved ${targets.length} completed child thread${targets.length === 1 ? "" : "s"}${parked > 0 ? ` (${parked} parked)` : ""} — H for history`);
		void refreshThreads();
	};

	const spawnHerdrSession = async (opts: {
		ctx: ExtensionContext; kind: "fork" | "fresh"; name: string; baseCwd: string; worktree: boolean; branchSeed: string; branchFallback?: string; focus: boolean; handoff: boolean;
		createSession: (targetCwd: string, branch?: string, worktreePath?: string) => { ok: boolean; sessionPath?: string; name: string; error?: string };
	}) => {
		const mod = await ensureTm(), wsId = s.herdrBridge.resolveCurrentWorkspaceId(s.herdrSnapshot);
		const wtLabel = opts.kind === "fork" ? "Worktree fork" : "New worktree thread", plainLabel = opts.kind === "fork" ? "Parallel fork" : "New thread";
		if (opts.worktree) {
			const branch = mod.slugifyBranchName(opts.branchSeed, opts.branchFallback);
			s.view?.showToast(`Creating worktree "${branch}"…`);
			const wt = await s.herdrBridge.createWorktree({ workspaceId: wsId, cwd: opts.baseCwd, branch, label: opts.name, focus: opts.focus });
			if (!wt.ok || !wt.worktreePath) { s.view?.showToast(`${wtLabel} failed: ${wt.error ?? "no worktree path"}`); return; }
			const created = opts.createSession(wt.worktreePath, branch, wt.worktreePath);
			if (!created.ok || !created.sessionPath) { s.view?.showToast(`${wtLabel} failed: ${created.error ?? "could not create session"}`); return; }
			if (opts.handoff) persistThreadUiHandoff(created.sessionPath, { activeFocus: "output", sourceAction: "activate" });
			const launched = wt.paneId
				? await s.herdrBridge.sendTextToPane(wt.paneId, `pi --session ${shellQuoteSessionPath(created.sessionPath)}`, true)
				: (await (opts.kind === "fork" ? s.herdrBridge.spawnSessionInNewTab : s.herdrBridge.spawnSessionInNewWorkspace).call(s.herdrBridge, { workspaceId: wt.workspaceId ?? wsId, cwd: wt.worktreePath, label: created.name, sessionPath: created.sessionPath, focus: opts.focus })).ok;
			s.view?.showToast(launched ? `${wtLabel} "${created.name}" [${branch}] started` : `${opts.kind === "fork" ? "Worktree fork" : "Worktree thread"} "${created.name}" saved (pane launch failed)`);
		} else {
			const created = opts.createSession(opts.baseCwd);
			if (!created.ok || !created.sessionPath) { s.view?.showToast(`${plainLabel} failed: ${created.error ?? "could not create session"}`); return; }
			if (opts.handoff) persistThreadUiHandoff(created.sessionPath, { activeFocus: "output", sourceAction: "activate" });
			const sp = await s.herdrBridge.spawnSessionInNewWorkspace({ workspaceId: wsId, cwd: opts.baseCwd, label: created.name, sessionPath: created.sessionPath, focus: opts.focus });
			s.view?.showToast(sp.ok ? `${plainLabel} "${created.name}" started in Herdr` : `${opts.kind === "fork" ? "Fork" : "Thread"} saved, but Herdr tab failed: ${sp.error ?? "unknown error"}`);
		}
		void refreshThreads(opts.ctx); void refreshForks(opts.ctx);
	};

	const executeParallelForkInHerdr = async (ctx: ExtensionContext, checkpointId: string, entryId: string, name: string, worktree: boolean) => {
		const sm = getSm(ctx), sourceSessionFile = sm?.getSessionFile?.();
		if (!sourceSessionFile) { s.view?.showToast("Current session is not persisted on disk yet"); return; }
		const mod = await ensureTm();
		store = mod.loadThreadStore(storePath!);
		await spawnHerdrSession({
			ctx, kind: "fork", name, baseCwd: ctx.cwd, worktree, branchSeed: name || checkpointId, focus: false, handoff: false,
			createSession: (targetCwd, worktreeBranch, worktreePath) => mod.createParallelForkSession({ sourceSessionFile, entryId, name, targetCwd, sessionDir: sm?.getSessionDir?.(), sourceCheckpointId: checkpointId, worktreeBranch, worktreePath, store: store!, storePath: storePath! }),
		});
	};

	const executeCreateFreshThread = async (ctx: ExtensionContext, name: string, worktree: boolean, rawBaseDir?: string) => {
		const mod = await ensureTm(), base = mod.resolveBaseDirectory(rawBaseDir, ctx.cwd);
		if (!base.ok) { s.view?.showToast(base.error ?? `Invalid base directory: ${rawBaseDir}`); return; }
		const sessionDir = base.path === ctx.cwd ? getSm(ctx)?.getSessionDir?.() : undefined;
		store = mod.loadThreadStore(storePath!);
		if (s.herdrBridge.isAvailable()) {
			await spawnHerdrSession({
				ctx, kind: "fresh", name, baseCwd: base.path, worktree, branchSeed: name, branchFallback: "thread", focus: true, handoff: true,
				createSession: (targetCwd, worktreeBranch, worktreePath) => mod.createFreshThreadSession({ name, targetCwd, sessionDir, worktreeBranch, worktreePath, store: store!, storePath: storePath! }),
			});
			return;
		}
		if (worktree) s.view?.showToast("Worktree parallel threads require Herdr (creating regular fresh thread)");
		const created = mod.createFreshThreadSession({ name, targetCwd: base.path, sessionDir, store, storePath: storePath! });
		if (!created.ok || !created.sessionPath) {
			if (s.capturedEditor?.onSubmit) s.capturedEditor.onSubmit("/new"); else s.view?.showToast(`New thread failed: ${created.error ?? "unknown error"}`);
			return;
		}
		triggerPendingSessionSwitch(created.sessionPath);
	};

	const getWorkspaceCallbacks = (): Partial<WorkspaceCallbacks> => ({
		onSubmitPromptToThread: (node, ev) => { void submitPromptToThread(node, ev); },
		onCreateThread: (name, opts) => { if (!s.lastCtx) s.view?.showToast("No active Pi context"); else void executeCreateFreshThread(s.lastCtx, name, Boolean(opts?.worktree), opts?.cwd); },
		getThreadTree: () => { const extra = wf.extraNodes(s.lastCtx?.cwd ?? process.cwd()); return extra.length === 0 ? threadTree : [...threadTree, ...extra]; },
		isThreadsDelegated: () => !sharedThreadsLeader.isLeader,
		onFocusSharedThreads: (opts) => {
			const l = sharedThreadsLeader;
			if (!l.isLeader && l.leaderPaneId && s.herdrBridge.isAvailable()) {
				persistThreadUiHandoff(l.leaderSessionPath, { targetPaneId: l.leaderPaneId, activeFocus: "session", sourceAction: "focus-threads", zenMode: false, threadFilter: opts?.filter });
				void s.herdrBridge.focusThreadPane(l.leaderPaneId, l.workspaceId, l.tabId);
				return;
			}
			s.view?.focusPane("session");
		},
		onThreadUiStateChange: () => {
			if (!s.view) return;
			const b = s.view.exportThreadUiSync(undefined);
			writeUiSync({ threadFilter: b.threadFilter, collapsedPaths: b.collapsedPaths, sidebarWidthRatio: b.sidebarWidthRatio, threadsWidthRatio: b.threadsWidthRatio });
		},
		onActivateThread: (n) => { void activateThread(n); },
		onResolveThread: (n) => { void resolveThread(n); },
		onUnresolveThread: (n) => { void unresolveThread(n); },
		onBulkResolveThreads: (p) => { void bulkResolveThreads(p); },
		getForkTree: () => forkTree,
		getForkPreviewCheckpoints: (p: string, ms: number): Checkpoint[] => (fm ? fm.loadForkPreviewCheckpoints(p, ms) : []),
		onRefreshForks: () => { void refreshForks(); },
		onSwitchFork: triggerPendingSessionSwitch,
		onRenameFork: (p, newName, isCurrent) => {
			let ok = false;
			if (isCurrent) { const sm = getSm(s.lastCtx); if (typeof sm?.appendSessionInfo === "function") { sm.appendSessionInfo(newName); ok = true; } }
			else if (fm) ok = fm.renameForkSession(p, newName);
			if (ok) { s.view?.showToast(`Renamed fork → "${newName}"`); void refreshForks(); void refreshThreads(); }
			else s.view?.showToast("Could not rename fork");
		},
	});

	return {
		ensureLoaded: async () => { await Promise.all([ensureTm(), ensureFm()]); },
		getThreadTree: () => threadTree,
		consumePendingSwitchPath: () => { const p = pendingSwitchSessionPath; pendingSwitchSessionPath = undefined; return p; },
		syncUiFromThreadStore, refreshThreads, refreshForks, startThreadPolling, stopThreadPolling,
		executeParallelForkInHerdr, executeCreateFreshThread, getWorkspaceCallbacks,
		dispose: () => { stopThreadPolling(); threadRefreshSeq++; forkRefreshSeq++; },
	};
}
