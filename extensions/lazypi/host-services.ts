import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import type { BtwAskParams, BtwContextSnapshotInput, BtwPromoteParams } from "./btw-overlay.ts";
import type { BtwEphemeralSessionManager } from "./btw-session.ts";
import { extractPlainMessageText } from "./checkpoints.ts";
import type { ContextTreemapSnapshot } from "./context-treemap.ts";
import type { EmacsIpcServer, KanbanRpcHandler } from "./emacs-ipc.ts";
import { getSm, type HostState } from "./host-overlay.ts";
import type { ApplicablePreset, InPlacePresetManager, PresetSessionAdapter, PresetSessionState } from "./preset-apply.ts";
import type { ProviderQuotaSnapshot, QuotaTracker } from "./quota-tracker.ts";
import type { RemoteHerdrManager, RemoteHostConfig, RemoteHostSnapshot, RemoteSessionInfo } from "./remote-herdr.ts";
import type { Checkpoint, ThreadNode } from "./types.ts";
import type { ParsedWorkflowThreadTarget, WorkflowRuntimeManager } from "./workflows-runtime.ts";
import type { WorkspaceCallbacks } from "./workspace-view.ts";

export const THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh"] as const;

export function parseWorkflowSessionPathFast(sessionPath: string): ParsedWorkflowThreadTarget | null {
	if (!sessionPath.startsWith("workflow://")) return null;
	const node = sessionPath.match(/^workflow:\/\/run\/([^/]+)\/node\/([^/]+)$/);
	if (node) return { kind: "node", runId: decodeURIComponent(node[1]!), nodeId: decodeURIComponent(node[2]!) };
	const run = sessionPath.match(/^workflow:\/\/run\/([^/]+)$/);
	if (run) return { kind: "run", runId: decodeURIComponent(run[1]!) };
	const loop = sessionPath.match(/^workflow:\/\/loop\/([^/]+)$/);
	return loop ? { kind: "loop", loopId: decodeURIComponent(loop[1]!) } : null;
}

export const maybeHasHandoffTrigger = (text: string): boolean => /[/@]handoff/i.test(text);

export const createLazyOrgKanbanTool = (getCwd: () => string) => ({
	name: "org_kanban", label: "Org Kanban",
	description: "Inspect and manage Org-mode / org-agenda backed Kanban cards directly on disk (lossless write-back).",
	parameters: Type.Object({
		action: Type.Union([Type.Literal("list"), Type.Literal("create"), Type.Literal("move"), Type.Literal("update"), Type.Literal("comment"), Type.Literal("columns")]),
		cardId: Type.Optional(Type.String({ description: "Card ID for move/update/comment" })),
		filePath: Type.Optional(Type.String({ description: "Target .org file path for create or list filter" })),
		title: Type.Optional(Type.String({ description: "Card title for create/update" })),
		status: Type.Optional(Type.String({ description: "TODO keyword / column status" })),
		priority: Type.Optional(Type.Union([Type.Literal("A"), Type.Literal("B"), Type.Literal("C"), Type.Null()])),
		tags: Type.Optional(Type.Array(Type.String())), body: Type.Optional(Type.String({ description: "Card body text" })),
		level: Type.Optional(Type.Number({ description: "Heading level (default 1)" })),
		comment: Type.Optional(Type.String({ description: "Comment text for comment action" })),
		author: Type.Optional(Type.String({ description: "Optional comment author" })),
		tag: Type.Optional(Type.String({ description: "Filter by tag in list action" })),
		query: Type.Optional(Type.String({ description: "Search query in list action" })),
	}),
	async execute(toolCallId: string, params: Record<string, unknown>) {
		const { createOrgKanbanToolDefinition } = await import("./org-kanban.ts");
		return createOrgKanbanToolDefinition(() => ({ cwd: getCwd() })).execute(toolCallId, params);
	},
});

function hasEnabledRemoteHostsOnDisk(): boolean {
	const cfgPath = join(homedir(), ".pi", "agent", "lazypi", "remote-hosts.json");
	if (!existsSync(cfgPath)) return false;
	try {
		const p = JSON.parse(readFileSync(cfgPath, "utf8")) as unknown;
		const list = Array.isArray(p) ? p : Array.isArray((p as { hosts?: unknown } | null)?.hosts) ? (p as { hosts: unknown[] }).hosts : [];
		return list.some((h) => h && typeof h === "object" && (h as { enabled?: unknown }).enabled !== false);
	} catch { return false; }
}

type BuildCtxFn = typeof import("./context-treemap.ts").buildContextTreemapSnapshot;
type BuildWfNodesFn = typeof import("./workflows-runtime.ts").buildWorkflowThreadNodes;
type BuildRemoteNodesFn = typeof import("./remote-herdr.ts").buildRemoteThreadNodes;

export function createHostServices(s: HostState) {
	let inPlacePresetManager: InPlacePresetManager | undefined;
	let btwSessionManager: BtwEphemeralSessionManager | undefined;
	let quotaTracker: QuotaTracker | undefined;
	let remoteManager: RemoteHerdrManager | undefined;
	let workflowRuntime: WorkflowRuntimeManager | undefined;
	let emacsIpc: EmacsIpcServer | undefined;
	let buildContextSnapshotFn: BuildCtxFn | undefined;
	let buildWorkflowNodesFn: BuildWfNodesFn | undefined;
	let buildRemoteNodesFn: BuildRemoteNodesFn | undefined;
	let deferredImmediate: ReturnType<typeof setImmediate> | undefined;
	let appliedSystemPrompt: string | undefined, appliedOnSkills: string[] | undefined, appliedVisibleSkills: string[] | undefined;

	const getCurrentPresetSessionState = (): PresetSessionState => ({
		model: s.lastCtx?.model ? `${s.lastCtx.model.provider}/${s.lastCtx.model.id}` : "",
		thinking: s.pi.getThinkingLevel() as PresetSessionState["thinking"],
		systemPrompt: appliedSystemPrompt,
		skills: appliedOnSkills ? [...appliedOnSkills] : [],
		visibleSkills: appliedVisibleSkills ? [...appliedVisibleSkills] : [],
		tools: [...s.pi.getActiveTools()],
		mcpServers: (s.extensions?.getMcpServers() ?? []).filter((m) => m.enabled).map((m) => m.name),
	});

	const presetSessionAdapter: PresetSessionAdapter = {
		getCurrentState: getCurrentPresetSessionState,
		setModel: async (m) => { if (s.lastCtx) { const hit = await s.resolveFuzzyModel(m, s.lastCtx); if (hit) await s.pi.setModel(hit); } },
		setThinking: (t) => { if ((THINKING_LEVELS as readonly string[]).includes(t)) s.pi.setThinkingLevel(t as (typeof THINKING_LEVELS)[number]); },
		setSystemPromptOverride: (p) => { appliedSystemPrompt = p; },
		setSkillConfig: ({ skills, visibleSkills }) => { appliedOnSkills = skills.length > 0 ? [...skills] : undefined; appliedVisibleSkills = visibleSkills.length > 0 ? [...visibleSkills] : undefined; },
		setTools: (tools) => { if (tools.length > 0) s.pi.setActiveTools(tools); },
	};

	const ensurePreset = async () => {
		const mod = await import("./preset-apply.ts");
		inPlacePresetManager ??= s.view?.taskboardHub.presetApplyManager ?? new mod.InPlacePresetManager();
		return { mod, manager: inPlacePresetManager };
	};

	const applyPresetInPlace = async (preset: ApplicablePreset) => {
		const { mod, manager } = await ensurePreset();
		const res = await manager.apply(preset, presetSessionAdapter, s.getAvailablePresetModels());
		if (res.ok && res.impact.cacheImpact !== "none") s.checkpoints.recordPrefixMutation(`preset:${preset.name}`);
		const msg = mod.formatApplyPresetFeedback(res);
		s.notifyBoth(msg, res.ok ? "info" : "warning"); s.requestRender();
		return { applied: res.ok, message: msg };
	};

	const revertAppliedPreset = async () => {
		const { mod, manager } = await ensurePreset();
		const res = await manager.revert(presetSessionAdapter);
		if (res.ok) appliedSystemPrompt = appliedOnSkills = appliedVisibleSkills = undefined;
		const msg = mod.formatApplyPresetFeedback(res);
		s.notifyBoth(msg, res.ok ? "info" : "warning"); s.requestRender();
		return { reverted: res.ok, message: msg };
	};

	const handleApplyPresetCommand = async (rawArgs: string, ctx: ExtensionContext) => {
		const { parseApplyPresetCommand } = await import("./preset-apply.ts");
		const parsed = parseApplyPresetCommand(rawArgs.trim() ? `/apply-preset ${rawArgs.trim()}` : "/apply-preset");
		if (!parsed) { ctx.ui?.notify?.("Usage: /apply-preset <name> | /apply-preset --revert", "info"); return; }
		if (parsed.kind === "revert") { await revertAppliedPreset(); return; }
		if (parsed.kind === "picker") {
			if (ctx.hasUI) await s.openPresetsPopup("", ctx);
			else { const names = s.presetStore.getAll().map((p) => p.name).join(", "); ctx.ui?.notify?.(names ? `Presets: ${names}` : "No presets configured", "info"); }
			return;
		}
		s.presetStore.reload(ctx.cwd);
		const target = s.presetStore.getAll().find((p) => p.name.toLowerCase() === parsed.presetName.toLowerCase());
		if (!target) { s.notifyBoth(`Preset not found: ${parsed.presetName}`, "warning", ctx); return; }
		await applyPresetInPlace(target);
	};

	const executeHandoff = async (rawInput: string, ctx: ExtensionContext): Promise<boolean> => {
		const trimmed = rawInput.trim();
		const { parseHandoffTrigger, spawnHandoffSibling } = await import("./handoff.ts");
		const match = parseHandoffTrigger(trimmed.startsWith("@handoff") || trimmed.startsWith("/handoff") ? trimmed : `/handoff ${trimmed}`);
		if (!match.matched) return false;
		const sm = getSm(ctx), sessionFile = sm?.getSessionFile?.();
		try {
			const res = await spawnHandoffSibling({
				sessionFile, sessionId: sm?.getSessionId?.() ?? `session-${Date.now()}`,
				threadName: sm?.getSessionName?.() ?? basename(ctx.cwd || process.cwd()),
				cwd: ctx.cwd ?? process.cwd(), gitBranch: s.gitSummary.branch, checkpoints: s.checkpoints.getAll(),
				checkpointId: match.checkpointId, userGoal: match.goalText || match.cleanedPrompt || undefined,
				sessionDir: sm?.getSessionDir?.() ?? (sessionFile ? dirname(sessionFile) : join(homedir(), ".pi", "agent", "sessions")),
				spawnSession: s.herdrBridge.isAvailable() ? async (opts) => {
					const sp = await s.herdrBridge.spawnSessionInNewTab({ workspaceId: s.herdrBridge.resolveCurrentWorkspaceId(s.herdrSnapshot), cwd: opts.cwd, label: opts.label, sessionPath: opts.sessionPath, focus: opts.focus });
					return { ok: sp.ok, tabId: sp.tabId, paneId: sp.paneId, error: sp.error };
				} : undefined,
			});
			s.notifyBoth(`Handoff created: ${res.siblingName} (${res.siblingSessionFile})`, "info", ctx);
			if (!s.isShutDown) void s.refreshThreads(ctx);
		} catch (err) { s.notifyBoth(`Handoff failed: ${err instanceof Error ? err.message : String(err)}`, "error", ctx); }
		return true;
	};

	const ensureBtw = async (): Promise<BtwEphemeralSessionManager> => {
		if (!btwSessionManager) {
			const { BtwEphemeralSessionManager } = await import("./btw-session.ts");
			btwSessionManager ??= new BtwEphemeralSessionManager({ getThinkingLevel: () => s.pi.getThinkingLevel() });
		}
		return btwSessionManager;
	};

	const syncWorkflowsModal = () => {
		const modal = s.view?.taskboardHub.workflowsModal;
		if (!modal || !workflowRuntime) return;
		modal.setTemplates(workflowRuntime.getTemplates()); modal.setRuns(workflowRuntime.getRuns());
		modal.setLoops(workflowRuntime.getLoops()); modal.setPresets(s.presetStore.getAll());
		s.requestRender();
	};
	const syncWfTab = (tab: "templates" | "runs" | "loops") => { syncWorkflowsModal(); s.view?.taskboardHub.workflowsModal.setActiveTab(tab); s.requestRender(); };

	const ensureWorkflowRuntime = async (): Promise<WorkflowRuntimeManager> => {
		if (!workflowRuntime) {
			const mod = await import("./workflows-runtime.ts");
			buildWorkflowNodesFn = mod.buildWorkflowThreadNodes;
			workflowRuntime ??= new mod.WorkflowRuntimeManager({
				getCwd: () => s.lastCtx?.cwd ?? process.cwd(),
				getDefaultGoal: () => { const latest = s.checkpoints.getAll().at(-1) as { promptText?: string; userPrompt?: string } | undefined; return (latest?.promptText ?? latest?.userPrompt)?.trim() || undefined; },
				getModel: () => (s.lastCtx?.model ? { provider: s.lastCtx.model.provider, id: s.lastCtx.model.id } : undefined),
				getPresets: () => { s.presetStore.reload(s.lastCtx?.cwd ?? process.cwd()); return s.presetStore.getAll(); },
				getAvailableSkills: () => s.extensions?.getSkills() ?? [],
				getAvailableMcpServers: () => s.extensions?.getMcpServers() ?? [],
				herdr: {
					isAvailable: () => s.herdrBridge.isAvailable(),
					getWorkspaceId: () => s.herdrBridge.resolveCurrentWorkspaceId(s.herdrSnapshot),
					spawnCommandInNewTab: (o) => s.herdrBridge.spawnCommandInNewTab(o),
					closePane: (p) => s.herdrBridge.closePane(p),
					focusPane: (p, w, t) => s.herdrBridge.focusThreadPane(p, w, t),
				},
				onUpdate: syncWorkflowsModal,
				onStatusMessage: (msg) => s.view?.showToast(msg),
			});
		}
		return workflowRuntime;
	};

	const handleWorkflowsCommand = async (args: string) => {
		const rt = await ensureWorkflowRuntime(), trimmed = args.trim();
		const startM = trimmed.match(/^start\s+(\S+)(?:\s+(.*))?$/i);
		if (startM) {
			rt.reloadTemplates();
			const tpl = rt.findTemplateByQuery(startM[1]!);
			if (!tpl) { s.view?.showToast(`Unknown workflow template "${startM[1]}" — pick one from Templates`); s.view?.taskboardHub.workflowsModal.setActiveTab("templates"); s.requestRender(); return; }
			rt.startTemplate(tpl, startM[2]?.trim() || undefined); syncWfTab("runs"); return;
		}
		const loopM = trimmed.match(/^loop\s+(.+)$/i);
		if (loopM) {
			const raw = loopM[1]!.trim(), pipe = raw.indexOf("|");
			let goal = (pipe >= 0 ? raw.slice(0, pipe) : raw).trim();
			const verifyCommand = pipe >= 0 ? raw.slice(pipe + 1).trim() || undefined : undefined;
			const pm = goal.match(/^@([a-z0-9][a-z0-9_-]{0,39})\s+(.+)$/i);
			if (pm) goal = pm[2]!.trim();
			if (goal) { rt.startLoop({ goal, verifyCommand, preset: pm?.[1]?.toLowerCase(), maxIterations: 5 }); syncWfTab("loops"); }
			return;
		}
		rt.reloadTemplates(); syncWorkflowsModal();
		const tpl = rt.findTemplateByQuery(trimmed);
		if (tpl) { rt.startTemplate(tpl); syncWfTab("runs"); }
	};

	const ensureQuota = async (): Promise<QuotaTracker> => {
		if (!quotaTracker) {
			const m = await import("./quota-tracker.ts");
			const qt = new m.QuotaTracker({
				adapters: [m.createClaudeQuotaAdapter(), m.createAntigravityQuotaAdapter(), m.createOpenCodeGoQuotaAdapter(), m.createCodexQuotaAdapter(), m.createGenericHeaderQuotaAdapter("generic", "Generic")],
			});
			qt.onUpdate(() => s.requestRender());
			quotaTracker ??= qt;
		}
		return quotaTracker;
	};

	const ensureRemote = async () => {
		const mod = await import("./remote-herdr.ts");
		buildRemoteNodesFn = mod.buildRemoteThreadNodes;
		remoteManager ??= new mod.RemoteHerdrManager({ onUpdate: s.requestRender });
		return { mod, manager: remoteManager };
	};

	const ensureEmacsIpc = async (ctx: ExtensionContext) => {
		if (!ctx.hasUI || emacsIpc || s.isShutDown) return;
		const { EmacsIpcServer } = await import("./emacs-ipc.ts");
		if (emacsIpc || s.isShutDown) return;
		const sm = getSm(ctx);
		const kanbanHandler: KanbanRpcHandler = async (method, p = {}) => {
			const ok = await import("./org-kanban.ts"), opts = { cwd: s.lastCtx?.cwd ?? process.cwd() }, board = ok.loadKanbanBoard(opts);
			if (method === "kanban.list") return { columns: board.columns, cards: ok.listCards(board, p as Record<string, unknown>) };
			const cardId = String(p.cardId ?? p.id ?? "");
			const card = method === "kanban.create"
				? ok.createCard({
						filePath: typeof p.filePath === "string" ? p.filePath : board.files[0] ?? join(opts.cwd, "tasks.org"),
						title: String(p.title ?? ""), status: typeof p.status === "string" ? p.status : undefined,
						priority: typeof p.priority === "string" ? (p.priority as "A" | "B" | "C") : undefined,
						tags: Array.isArray(p.tags) ? p.tags.map(String) : undefined, body: typeof p.body === "string" ? p.body : undefined,
					}, opts)
				: method === "kanban.move" ? ok.moveCard(cardId, String(p.status ?? p.column ?? ""), opts)
					: method === "kanban.update" ? ok.updateCard(cardId, p as unknown as Parameters<typeof ok.updateCard>[1], opts) : undefined;
			if (card) { emacsIpc?.notifyKanbanChanged({ filePath: card.filePath, cardId: card.id }); return { card }; }
		};
		const server = new EmacsIpcServer({
			sessionId: sm?.getSessionId?.() ?? `lazypi-${process.pid}`, cwd: ctx.cwd ?? process.cwd(), threadName: sm?.getSessionName?.(),
			onPromptPayload: async (ev) => { await s.handlePromptSubmit({ text: ev.formattedText, mode: "send" }); return { ok: true }; },
			kanbanHandler,
		});
		try { await server.start(); if (s.isShutDown) await server.stop(); else emacsIpc = server; } catch {}
	};

	const copyToClipboard = async (text: string) => { const { copyToClipboard: copy } = await import("@earendil-works/pi-coding-agent"); await copy(text); };

	const getWorkspaceCallbacks = (): Partial<WorkspaceCallbacks> => ({
		onCopyText: async (text) => { await copyToClipboard(text); return true; },
		onApplyPresetInPlace: applyPresetInPlace,
		onRevertAppliedPreset: revertAppliedPreset,
		getCurrentSessionState: getCurrentPresetSessionState,
		presetApplyManager: inPlacePresetManager,
		getAppliedPresetName: () => (inPlacePresetManager ?? s.view?.taskboardHub.presetApplyManager)?.getActivePresetName() ?? undefined,
		getPresetSessionAdapter: () => presetSessionAdapter,
		onHandoffTrigger: async (a) => { if (s.lastCtx) await executeHandoff(a ? `/handoff ${a}` : "/handoff", s.lastCtx); },
		onBtwAsk: async (params: BtwAskParams) => (await ensureBtw()).ask(s.lastCtx, params),
		onBtwClear: () => { btwSessionManager?.reset(); },
		onBtwCopy: copyToClipboard,
		onBtwPromote: async ({ turns, seedPrompt }: BtwPromoteParams) => {
			if (!s.lastCtx) return;
			const dir = s.lastCtx.sessionManager?.getSessionDir?.(), q = turns[0]?.question?.trim();
			const persisted = dir && btwSessionManager?.hasActiveSession() ? btwSessionManager.persistForkedSession(dir, q ? `BTW: ${q.slice(0, 60)}` : "BTW Fork") : undefined;
			if (persisted) { s.notifyBoth(`Promoted /btw fork: ${persisted.name} (${persisted.sessionFile})`, "info", s.lastCtx); if (!s.isShutDown) void s.refreshThreads(s.lastCtx); return; }
			await executeHandoff(`/handoff ${seedPrompt}`, s.lastCtx);
		},
		getBtwContext: (): BtwContextSnapshotInput => {
			const sm = getSm(s.lastCtx);
			let branch: Array<Record<string, unknown>> = [];
			try { branch = (sm?.getBranch?.() ?? []) as Array<Record<string, unknown>>; } catch {}
			return {
				sessionId: sm?.getSessionId?.(), threadName: sm?.getSessionName?.(), cwd: s.lastCtx?.cwd ?? process.cwd(),
				messages: branch.filter((e) => e?.type === "message" && e.message && typeof e.message === "object").map((e) => { const m = e.message as { role?: string; content?: unknown }; return { role: m.role ?? "user", content: extractPlainMessageText(m.content) }; }),
				checkpoints: s.checkpoints.getAll(),
			};
		},
		onJumpToEmacs: async (loc: unknown) => {
			if (!emacsIpc && s.lastCtx) await ensureEmacsIpc(s.lastCtx);
			let targetPath = "", line = 1, col: number | undefined;
			if (typeof loc === "string") {
				const m = /^(.*?)(?::(\d+)(?::(\d+))?)?$/.exec(loc.trim());
				targetPath = (m?.[1] ?? loc).trim();
				if (m?.[2]) line = Math.max(1, Number.parseInt(m[2], 10));
				if (m?.[3]) col = Math.max(1, Number.parseInt(m[3], 10));
			} else if (loc && typeof loc === "object") {
				const o = loc as { path?: string; line?: number; col?: number };
				targetPath = (o.path ?? "").trim();
				if (typeof o.line === "number" && Number.isFinite(o.line)) line = Math.max(1, o.line);
				if (typeof o.col === "number" && Number.isFinite(o.col)) col = Math.max(1, o.col);
			}
			if (emacsIpc && targetPath) await emacsIpc.jumpToLocation({ path: targetPath, line, col });
			else s.view?.showToast(emacsIpc ? "Emacs IPC active" : "Emacs IPC not running");
		},
		onOpenEmacsStatus: async () => { if (!emacsIpc && s.lastCtx) await ensureEmacsIpc(s.lastCtx); s.view?.showToast(emacsIpc ? "Emacs IPC active" : "Emacs IPC inactive"); },
		getQuotaSnapshots: (): readonly ProviderQuotaSnapshot[] => quotaTracker?.getSnapshots() ?? [],
		onRefreshQuota: async () => { await (await ensureQuota()).refreshAll({ force: true }); s.requestRender(); },
		workflowsOptions: {
			templates: workflowRuntime?.reloadTemplates() ?? [], runs: workflowRuntime?.getRuns() ?? [], loops: workflowRuntime?.getLoops() ?? [],
			getPresets: () => s.presetStore.getAll(),
			getTemplateSource: (id) => workflowRuntime?.getTemplateSource(id) ?? "custom",
			callbacks: {
				onStartTemplate: (tpl, goal) => { void ensureWorkflowRuntime().then((rt) => { rt.startTemplate(tpl, goal); syncWfTab("runs"); }); },
				onStartLoop: (input) => { void ensureWorkflowRuntime().then((rt) => { rt.startLoop(input); syncWfTab("loops"); }); },
				onSaveTemplate: (def, orig) => { if (!workflowRuntime) return { ok: false, error: "Workflow runtime not initialized" }; const r = workflowRuntime.saveTemplate(def, orig); if (r.ok) syncWorkflowsModal(); return r; },
				onDeleteTemplate: (tpl) => { if (!workflowRuntime) return { ok: false, error: "Workflow runtime not initialized" }; const r = workflowRuntime.deleteTemplate(tpl.id); syncWorkflowsModal(); return r; },
				onPauseResumeRun: (run) => { workflowRuntime?.pauseOrResumeRun(run.runId); },
				onCancelRun: (run) => { workflowRuntime?.cancelRun(run.runId); },
				onRetryRun: (run) => { void ensureWorkflowRuntime().then((rt) => { rt.retryRun(run.runId); syncWfTab("runs"); }); },
				onCancelLoop: (loop) => { workflowRuntime?.cancelLoop(loop.config.id); },
				onFocusNodePane: (p, w, t) => { if (s.herdrBridge.isAvailable()) void s.herdrBridge.focusThreadPane(p, w, t); },
			},
		},
		onWorkflowsOpened: () => {
			s.presetStore.reload(s.lastCtx?.cwd ?? process.cwd());
			if (workflowRuntime) { workflowRuntime.reloadTemplates(); syncWorkflowsModal(); }
			else void ensureWorkflowRuntime().then((rt) => { if (!s.isShutDown) { rt.reloadTemplates(); syncWorkflowsModal(); } });
		},
		onWorkflowsCommand: (a) => { void handleWorkflowsCommand(a); },
		getRemoteSnapshots: (): RemoteHostSnapshot[] => remoteManager?.getSnapshots() ?? [],
		onRefreshRemote: async () => { await (await ensureRemote()).manager.pollAll(true); s.requestRender(); },
		onAttachRemote: async (h: RemoteHostConfig, ses: RemoteSessionInfo) => { await (await ensureRemote()).mod.attachRemoteSession(h, ses, s.herdrBridge); },
		onSpawnRemote: async (h: RemoteHostConfig, label?: string) => { const { mod, manager } = await ensureRemote(); await mod.spawnRemoteSession(h, { cwd: s.lastCtx?.cwd ?? process.cwd(), label: label?.trim() || h.label }); await manager.pollAll(true); },
		onSteerRemote: async (h: RemoteHostConfig, ses: RemoteSessionInfo, msg: string) => { await (await ensureRemote()).mod.steerRemoteSession(h, ses, msg); },
		onToggleRemoteHost: (id: string) => {
			if (remoteManager) { remoteManager.toggleHostEnabled(id, true); s.requestRender(); }
			else void ensureRemote().then(({ manager }) => { manager.toggleHostEnabled(id, true); s.requestRender(); });
		},
		getContextSnapshot: (targetCheckpoint?: Checkpoint, forkCheckpoints?: readonly Checkpoint[]): ContextTreemapSnapshot => {
			const c = s.lastCtx;
			let systemPrompt = "", promptOpts: { skills?: unknown[]; contextFiles?: unknown[] } | undefined, branchEntries: Array<Record<string, unknown>> | undefined;
			try { systemPrompt = c?.getSystemPrompt?.() ?? ""; } catch {}
			try { promptOpts = (c as unknown as { getSystemPromptOptions?: () => { skills?: unknown[]; contextFiles?: unknown[] } } | undefined)?.getSystemPromptOptions?.(); } catch {}
			if (!forkCheckpoints) try { branchEntries = c?.sessionManager.getBranch() as unknown as Array<Record<string, unknown>>; } catch {}
			return buildContextSnapshotFn!({
				contextUsage: c?.getContextUsage?.(), targetCheckpoint, systemPrompt, systemPromptSkills: promptOpts?.skills as Parameters<BuildCtxFn>[0]["systemPromptSkills"], contextFiles: promptOpts?.contextFiles as Parameters<BuildCtxFn>[0]["contextFiles"],
				allTools: s.pi.getAllTools(), activeToolNames: s.pi.getActiveTools(), branchEntries, checkpoints: forkCheckpoints ?? s.checkpoints.getAll(),
				managedSkills: s.extensions?.getSkills() ?? [], managedMcpServers: s.extensions?.getMcpServers() ?? [],
				quotaSnapshots: quotaTracker?.getSnapshots() ?? [], liveCacheSummary: forkCheckpoints ? undefined : s.checkpoints.getCacheSummary(), cwd: c?.cwd,
			});
		},
	});

	return {
		getPresetOverrides: () => ({ appliedSystemPrompt, appliedOnSkills, appliedVisibleSkills }),
		handleApplyPresetCommand, executeHandoff, ensureWorkflowRuntime, syncWorkflowsModal,
		resetBtwIfSessionChanged: (sid?: string) => { if (btwSessionManager?.getParentSessionId() && sid && btwSessionManager.getParentSessionId() !== sid) btwSessionManager.reset(); },
		dismissWorkflowThread: async (t: ParsedWorkflowThreadTarget) => { const rt = await ensureWorkflowRuntime(); if (t.kind === "loop") rt.dismissLoop(t.loopId); else rt.dismissRun(t.runId); syncWorkflowsModal(); },
		setContextSnapshotBuilder: (fn: BuildCtxFn) => { buildContextSnapshotFn = fn; },
		getWorkspaceCallbacks,
		getExtraThreadNodes: (cwd: string): ThreadNode[] => {
			const rem = remoteManager?.getSnapshots() ?? [];
			const wf = workflowRuntime && buildWorkflowNodesFn ? buildWorkflowNodesFn(workflowRuntime.getRuns(), workflowRuntime.getLoops(), { cwd }) : [];
			return rem.length === 0 && wf.length === 0 ? [] : [...wf, ...(rem.length > 0 && buildRemoteNodesFn ? buildRemoteNodesFn(rem) : [])];
		},
		prepareForSlash: async (cmd: string) => {
			if (cmd === "workflows") await ensureWorkflowRuntime();
			else if (cmd === "quota") await ensureQuota();
			else if (cmd === "remote") await ensureRemote();
		},
		startDeferredPostMount: (ctx: ExtensionContext) => {
			if (!ctx.hasUI || ctx.mode !== "tui" || process.env.NODE_TEST_CONTEXT) return;
			if (deferredImmediate) clearImmediate(deferredImmediate);
			deferredImmediate = setImmediate(() => {
				deferredImmediate = undefined;
				if (s.isShutDown) return;
				void ensureEmacsIpc(ctx);
				void ensureQuota().then((qt) => { if (!s.isShutDown) qt.startPolling(); });
				if (hasEnabledRemoteHostsOnDisk()) void ensureRemote().then(({ manager }) => { if (!s.isShutDown && manager.getHosts().some((h) => h.enabled !== false)) manager.startPolling(); });
			});
		},
		dispose: async () => {
			if (deferredImmediate) { clearImmediate(deferredImmediate); deferredImmediate = undefined; }
			workflowRuntime?.dispose(); btwSessionManager?.dispose();
			try { await emacsIpc?.stop(); } catch {}
			emacsIpc = undefined;
			try { quotaTracker?.stopPolling(); } catch {}
			try { remoteManager?.stopPolling(); } catch {}
		},
	};
}
