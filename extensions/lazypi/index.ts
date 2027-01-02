import { existsSync } from "node:fs";
import type { ExtensionAPI, ExtensionCommandContext, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { ASK_USER_BLOCKED_EVENT, ASK_USER_PROMPT_EVENT, AskUserQuestionTracker, describeAskUserTarget, isAskUserQuestionTool } from "./ask-user-question.ts";
import { CHECKPOINT_ENTRY_TYPE, CheckpointStore, PIN_ENTRY_TYPE, UI_ENTRY_TYPE, extractPlainMessageText, isAgentPingMessage, parseAgentPingMeta, resolveCheckpointForkEntryId } from "./checkpoints.ts";
import type { ExtensionsManager } from "./extensions-manager.ts";
import type { FuzzyCommandEngine } from "./fuzzy-commands.ts";
import { emptyGitSummary, readGitSummary } from "./git.ts";
import { configureHerdrForLazyPi, HerdrBridge } from "./herdr-bridge.ts";
import { type AutoCompactionWarningInfo, type HarnessCompactionDropOptions, type HarnessCompactionDropWarning, type HostState, createOverlayHost, detectHarnessCompactionDrop, formatAutoCompactionWarning, formatCwdLabel, getSm } from "./host-overlay.ts";
import { THINKING_LEVELS, createHostServices, createLazyOrgKanbanTool, maybeHasHandoffTrigger } from "./host-services.ts";
import { createThreadsController, detectSubagentContextFast } from "./host-threads.ts";
import { LiveStreamPublisher } from "./live-stream-preview.ts";
import { loadLazyPiConfig, saveLazyPiConfig } from "./persistence.ts";
import { PRESET_CONTEXT_MARKER, SubagentPresetStore, extractReferencedPresets, formatPresetContextBlock, toPresetModelOption } from "./presets-store.ts";
import type { SkillsModalOpenOptions } from "./skills-modal.ts";
import type { PromptSubmitEvent } from "./prompt-input.ts";
import { expandSkillTagMentions, formatPromptForDisplay, parseSkillTagMentions } from "./skill-tags.ts";
import { expandThreadTagMentions, parseThreadTagMentions } from "./thread-tags.ts";
import type { Checkpoint, ExtensionsTab, PersistedLazyPiConfig, SessionCheckpointEntry, SessionPinEntry, SessionUiStateEntry } from "./types.ts";
import type { LazyPiWorkspaceView } from "./workspace-view.ts";

export { type AutoCompactionWarningInfo, type HarnessCompactionDropOptions, type HarnessCompactionDropWarning, detectHarnessCompactionDrop, formatAutoCompactionWarning };

const TASKBOARD_COMMANDS: ReadonlyArray<[string, string]> = [
	["review", "Toggle LazyPi Diff Review mode"], ["kanban", "Open LazyPi Org-Mode Kanban board"],
	["btw", "Open LazyPi /btw side-chat overlay"], ["aside", "Alias for /btw side-chat overlay"],
	["handoff", "Distill context and spawn a clean sibling handoff session"],
	["quota", "Open LazyPi Provider Quota tracker"], ["apply-preset", "Apply a preset in-place to the current session (--revert to undo)"],
	["views", "Open LazyPi Taskboard View Switcher"],
];
const LAZYPI_SUBCOMMANDS: ReadonlyArray<[string, string]> = [
	["zen", "Toggle Zen mode (collapse sidebar to open-tui)"], ["context", "Inspect context usage treemap in [4] Output"],
	["raw", "View full untruncated raw transcript"], ["new", "Create a fresh parallel Pi thread (optional --worktree [name])"],
	["threads", "Focus [1] Threads tree (Active & History)"], ["herdr-setup", "Hide Herdr sidebar & configure unified LazyPi keybinds"],
	["fork", "Fork active checkpoint into a parallel Pi session"], ["forks", "Open Forks tree tab in [2] Checkpoints"],
	["checkpoints", "Focus [2] Checkpoints panel"], ["off", "Disable LazyPi overlay and show native Pi TUI"],
	["on", "Re-enable LazyPi overlay"], ["skills", "Focus Skills panel"], ["plugins", "Focus Plugins panel"],
	["presets", "Open Subagent Presets configuration modal"], ["mcp", "Focus MCP servers & tools panel"],
	["reload", "Refresh skills, plugins, and checkpoints"],
	...TASKBOARD_COMMANDS.filter(([n]) => n !== "aside"),
];
const TASKBOARD_CMD_RE = new RegExp(`^(${TASKBOARD_COMMANDS.map(([n]) => n).join("|")})(?:\\s+(.*))?$`, "i");

export default function lazypi(pi: ExtensionAPI): void {
	if (process.env.LAZYPI_DISABLE === "1" || process.env.LAZYPI_DISABLE === "true") return;

	let config: PersistedLazyPiConfig | undefined;
	const ensureConfig = (): PersistedLazyPiConfig => (config ??= loadLazyPiConfig());
	const persistConfig = (patch: Partial<PersistedLazyPiConfig>) => { config = { ...ensureConfig(), ...patch }; saveLazyPiConfig(config); };
	const appendUiEntry = (entry: SessionUiStateEntry) => { try { pi.appendEntry(UI_ENTRY_TYPE, entry); } catch {} };

	const subagentContext = detectSubagentContextFast();
	let fuzzyEngine: FuzzyCommandEngine | undefined;
	let WorkspaceViewCtor: typeof LazyPiWorkspaceView | undefined;
	let CustomEditorCtor: typeof import("@earendil-works/pi-coding-agent").CustomEditor | undefined;
	let autocompleteInstalled = false, editorHookInstalled = false, inputGuardInstalled = false;
	let pendingForkRequest: { checkpointId: string; entryId: string; name: string } | undefined;
	let pendingPresetsModalArg: string | undefined;
	let pendingSkillsModalOpts: SkillsModalOpenOptions | undefined;
	let shutdownGen = 0, gitRefreshSeq = 0, lastStreamRenderAt = 0, streamRenderIntervalMs = 50;
	let mountTimer: ReturnType<typeof setTimeout> | undefined, refreshImmediate: ReturnType<typeof setImmediate> | undefined;
	let gitRefreshTimer: ReturnType<typeof setTimeout> | undefined, streamRenderTimer: ReturnType<typeof setTimeout> | undefined;

	const getAvailableModelsRaw = (ctx?: ExtensionContext) => {
		const target = ctx ?? state.lastCtx;
		if (!target) return [];
		try { const a = target.modelRegistry.getAvailable(); return a.length > 0 ? a : target.modelRegistry.getAll(); } catch { return []; }
	};

	const state: HostState = {
		pi, checkpoints: new CheckpointStore(), askUser: new AskUserQuestionTracker(),
		herdrBridge: new HerdrBridge(), presetStore: new SubagentPresetStore({ cwd: process.cwd(), lazy: true }),
		overlayMounted: false, lastSubmenuCommand: "", zenMode: false, lazyPiEnabled: true,
		isStreaming: false, isShutDown: false, gitSummary: emptyGitSummary(), herdrSnapshot: null,
		requestRender: () => state.overlayTui?.requestRender(),
		flushStreamRender: () => {
			if (streamRenderTimer) { clearTimeout(streamRenderTimer); streamRenderTimer = undefined; }
			const t0 = Date.now();
			lastStreamRenderAt = t0;
			state.view?.onCheckpointsChanged();
			const dur = Date.now() - t0;
			streamRenderIntervalMs = dur > 25 ? Math.min(120, Math.max(50, dur * 2)) : 50;
		},
		scheduleStreamRender: () => {
			const elapsed = Date.now() - lastStreamRenderAt;
			if (elapsed >= streamRenderIntervalMs) { state.flushStreamRender(); return; }
			streamRenderTimer ??= setTimeout(() => {
				streamRenderTimer = undefined;
				const t0 = Date.now();
				lastStreamRenderAt = t0;
				state.view?.onCheckpointsChanged();
				const dur = Date.now() - t0;
				streamRenderIntervalMs = dur > 25 ? Math.min(120, Math.max(50, dur * 2)) : 50;
			}, streamRenderIntervalMs - elapsed);
		},
		updateZenStatusBar: (ctx) => { const t = ctx ?? state.lastCtx; if (t?.hasUI) t.ui.setStatus("lazypi", state.lazyPiEnabled ? undefined : "LazyPi off (Alt+L / /lazypi on)"); },
		refreshAll: (ctx) => refreshAll(ctx),
		refreshThreads: (ctx, opts) => threads.refreshThreads(ctx, opts),
		handlePromptSubmit: (ev) => handlePromptSubmit(ev),
		openPresetsPopup: (args, ctx) => openPresetsPopup(args, ctx),
		getAvailablePresetModels: () => getAvailableModelsRaw().map((m) => toPresetModelOption(m as unknown as Parameters<typeof toPresetModelOption>[0])),
		resolveFuzzyModel: async (query, ctx) => {
			const clean = query.trim().toLowerCase();
			if (!clean) return undefined;
			const models = getAvailableModelsRaw(ctx);
			const exact = models.find((m) => m.id.toLowerCase() === clean || `${m.provider}/${m.id}`.toLowerCase() === clean);
			if (exact) return exact;
			const { fuzzyMatch } = await import("@earendil-works/pi-tui");
			let best: { model: (typeof models)[number]; score: number } | undefined;
			for (const m of models) {
				const hit = fuzzyMatch(clean, `${m.id} ${m.provider}/${m.id} ${m.name ?? ""}`.toLowerCase());
				if (!hit.matches) continue;
				const score = hit.score + (m.id.toLowerCase().includes(clean) ? -80 : 0);
				if (!best || score < best.score) best = { model: m, score };
			}
			return best?.model;
		},
		notifyBoth: (msg, level = "info", ctx) => { state.view?.showToast(msg); (ctx ?? state.lastCtx)?.ui?.notify?.(msg, level); },
	};

	const overlay = createOverlayHost(state);
	const services = createHostServices(state);
	const threads = createThreadsController(state);
	const livePublisher = new LiveStreamPublisher();
	const publishLivePreview = (ctx?: ExtensionContext) => {
		const sessionPath = getSm(ctx ?? state.lastCtx)?.getSessionFile?.();
		const latest = state.checkpoints.getLatest();
		if (sessionPath && latest?.streaming) livePublisher.schedule(sessionPath, latest);
	};

	const ensureExtensions = async (): Promise<ExtensionsManager> => {
		if (!state.extensions) {
			const { ExtensionsManager } = await import("./extensions-manager.ts");
			state.extensions ??= new ExtensionsManager(pi, ensureConfig(), (p) => persistConfig({
				disabledSkills: p.disabledSkills, disabledPlugins: p.disabledPlugins, disabledMcpServers: p.disabledMcpServers,
				disabledMcpTools: p.disabledMcpTools, skillScope: p.skillScope, skillSort: p.skillSort, mcpScope: p.mcpScope,
			}));
		}
		return state.extensions;
	};

	const ensureFuzzyEngine = async (): Promise<FuzzyCommandEngine> => {
		if (!fuzzyEngine) {
			const { FuzzyCommandEngine } = await import("./fuzzy-commands.ts");
			fuzzyEngine ??= new FuzzyCommandEngine({
				getCommands: () => pi.getCommands().map((c) => ({ name: c.name, description: c.description, source: c.source })),
				getModels: () => getAvailableModelsRaw().map((m) => ({ provider: m.provider, id: m.id, name: m.name })),
				getCheckpoints: () => state.checkpoints.getAll(), getPresets: () => state.presetStore.getAll(),
				getSkills: () => state.extensions?.getSkills() ?? [], getThreads: () => threads.getThreadTree(),
				getAutoRecallThread: () => Boolean(ensureConfig().autoRecallThread),
				getCwd: () => state.lastCtx?.cwd ?? process.cwd(), onSuggestionsUpdated: () => state.view?.refreshPromptSuggestions(),
			});
		}
		return fuzzyEngine;
	};

	const ensureOverlayModules = async () => {
		const [wvMod, ctMod, piMod] = await Promise.all([
			WorkspaceViewCtor ? Promise.resolve(undefined) : import("./workspace-view.ts"),
			import("./context-treemap.ts"),
			CustomEditorCtor ? Promise.resolve(undefined) : import("@earendil-works/pi-coding-agent"),
			ensureExtensions(), ensureFuzzyEngine(), threads.ensureLoaded(),
		]);
		if (wvMod) WorkspaceViewCtor = wvMod.LazyPiWorkspaceView;
		if (ctMod) services.setContextSnapshotBuilder(ctMod.buildContextTreemapSnapshot);
		if (piMod) CustomEditorCtor = piMod.CustomEditor;
	};

	const refreshGitNow = async (ctx?: ExtensionContext) => {
		const target = ctx ?? state.lastCtx;
		if (!target || state.isShutDown) return;
		if (gitRefreshTimer) { clearTimeout(gitRefreshTimer); gitRefreshTimer = undefined; }
		const seq = ++gitRefreshSeq, gen = shutdownGen, nextGit = await readGitSummary(target.cwd);
		if (!state.isShutDown && gen === shutdownGen && seq === gitRefreshSeq) { state.gitSummary = nextGit; state.requestRender(); }
	};
	const scheduleGitRefresh = (ctx?: ExtensionContext, delayMs = 200) => {
		if (gitRefreshTimer) clearTimeout(gitRefreshTimer);
		gitRefreshTimer = setTimeout(() => { gitRefreshTimer = undefined; void refreshGitNow(ctx); }, delayMs);
	};

	const refreshAll = async (ctx?: ExtensionContext) => {
		const target = ctx ?? state.lastCtx;
		if (!target || state.isShutDown) return;
		const gen = shutdownGen;
		if (gitRefreshTimer) { clearTimeout(gitRefreshTimer); gitRefreshTimer = undefined; }
		state.presetStore.reload(target.cwd);
		const seq = ++gitRefreshSeq, ext = await ensureExtensions();
		if (state.isShutDown || gen !== shutdownGen) return;
		await Promise.all([
			ext.refresh(target),
			readGitSummary(target.cwd).then((g) => { if (!state.isShutDown && gen === shutdownGen && seq === gitRefreshSeq) state.gitSummary = g; }),
			threads.refreshForks(target), threads.refreshThreads(target),
		]);
		if (!state.isShutDown && gen === shutdownGen) state.requestRender();
	};

	const applyOverlayVisibility = () => {
		if (!state.overlayHandle) return;
		if (!state.lazyPiEnabled) { threads.stopThreadPolling(); overlay.disableMainScreenMouse(); state.overlayHandle.setHidden(true); state.requestRender(); return; }
		overlay.enableMainScreenMouse(); threads.startThreadPolling(); state.overlayHandle.setHidden(false);
		if (!overlay.getActiveSubmenu() && !overlay.hasOtherVisibleOverlay() && !state.askUser.isBlocked()) state.overlayHandle.focus();
		state.requestRender();
	};

	const setLazyPiEnabled = (enabled: boolean, ctx?: ExtensionContext) => {
		const target = ctx ?? state.lastCtx;
		state.lazyPiEnabled = enabled; persistConfig({ autoOpen: enabled }); state.updateZenStatusBar(target);
		if (!enabled) { applyOverlayVisibility(); target?.ui?.notify?.("LazyPi disabled — viewing Pi TUI (/lazypi on or Alt+L to re-enable)", "info"); return; }
		if (!state.overlayMounted && target) mountOverlay(target); else applyOverlayVisibility();
		if (target) void refreshAll(target);
	};

	const setZenMode = (nextZen: boolean, ctx?: ExtensionContext) => {
		const target = ctx ?? state.lastCtx;
		state.lazyPiEnabled = true; state.zenMode = nextZen;
		if (!subagentContext.isSubagent) persistConfig({ autoOpen: true, zenMode: nextZen });
		appendUiEntry({ zenMode: nextZen }); state.view?.setZenMode(nextZen);
		applyOverlayVisibility(); state.updateZenStatusBar(target);
		if (!nextZen && target) void refreshAll(target);
	};

	const expandSkillTags = async (raw: string, ctx?: ExtensionContext, notify?: (m: string) => void) => {
		if (parseSkillTagMentions(raw).length === 0) return { text: raw, changed: false };
		const ext = await ensureExtensions();
		if (ext.getSkills().length === 0 && ctx) try { await ext.refresh(ctx); } catch {}
		const res = expandSkillTagMentions(raw, ext.getSkills());
		if (notify) {
			if (res.failedSkills.length > 0) notify(`Could not read SKILL.md for ${res.failedSkills.map((f) => `@skill:${f.name}`).join(", ")}`);
			else if (res.unknownSkills.length > 0 && res.injectedSkills.length === 0) notify(`Unknown skill: ${res.unknownSkills.map((n) => `@skill:${n}`).join(", ")}`);
		}
		return res;
	};

	const expandThreadTags = async (raw: string, ctx?: ExtensionContext, notify?: (m: string) => void) => {
		if (parseThreadTagMentions(raw).length === 0) return { text: raw, changed: false };
		if (threads.getThreadTree().length === 0 && ctx) try { await threads.refreshThreads(ctx); } catch {}
		const res = expandThreadTagMentions(raw, threads.getThreadTree(), { autoRecall: Boolean(ensureConfig().autoRecallThread) });
		if (notify && res.unknownThreads.length > 0 && res.resolvedThreads.length === 0) notify(`Unknown thread: ${res.unknownThreads.map((n) => `@thread:${n}`).join(", ")}`);
		if (!res.changed) return { text: raw, changed: false };
		let finalText = res.text;
		if (res.shouldAttachRecall && !finalText.includes('<skill name="recall"')) {
			const rec = await expandSkillTags("@skill:recall", ctx);
			if (rec.changed) finalText = `${rec.text}\n\n${finalText}`; else notify?.("recall skill not found — attached <thread_ref> pointer only");
		}
		return { text: finalText, changed: true };
	};

	const submitViaEditorOrUser = (text: string) => {
		if (state.capturedEditor?.onSubmit) { state.capturedEditor.onSubmit(text); state.requestRender(); return; }
		pi.sendUserMessage(text, { expandPromptTemplates: true });
	};

	const resolveForkEntryId = (ctx: ExtensionContext, ckpt: Checkpoint): string | undefined =>
		(ckpt.tailEntryId && ctx.sessionManager.getEntry?.(ckpt.tailEntryId) ? ckpt.tailEntryId : undefined) ??
		resolveCheckpointForkEntryId(ctx.sessionManager.getBranch() as unknown as Array<Record<string, unknown>>, ckpt.index) ??
		ckpt.firstEntryId ?? ctx.sessionManager.getLeafId?.() ?? undefined;

	const executeForkWithCommandContext = async (ctx: ExtensionContext, entryId: string, forkName: string, checkpointId: string) => {
		const cmdCtx = ctx as Partial<ExtensionCommandContext>;
		if (typeof cmdCtx.fork !== "function") { state.view?.showToast("Fork requires an interactive Pi command context"); return; }
		const name = forkName.trim();
		try {
			const res = await cmdCtx.fork(entryId, {
				position: "at",
				withSession: async (nc) => {
					if (name) getSm(nc)?.appendSessionInfo?.(name);
					nc.ui?.notify?.(name ? `Forked ${checkpointId} → "${name}"` : `Forked ${checkpointId} to new session`, "info");
				},
			});
			if (res.cancelled) state.view?.showToast("Fork cancelled");
		} catch (err) { state.notifyBoth(`Fork failed: ${err instanceof Error ? err.message : String(err)}`, "error", ctx); }
	};

	const parseSkillsCommandArgs = (args?: string): SkillsModalOpenOptions => {
		const raw = (args ?? "").trim();
		if (!raw) return { tab: "add" };
		const lower = raw.toLowerCase();
		if (lower === "lock" || lower === "lockfile" || lower === "list") return { tab: "lockfile" };
		if (lower === "check" || lower === "update") return { tab: "lockfile", autoCheck: true };
		if (lower.startsWith("add ")) return { tab: "add", initialQuery: raw.slice(4).trim() };
		if (lower.startsWith("find ") || lower.startsWith("search ")) return { tab: "add", initialQuery: raw.replace(/^(?:find|search)\s+/i, "").trim() };
		return { tab: "add", initialQuery: raw };
	};

	const openSkillsPopup = async (args: string | undefined, ctx: ExtensionContext) => {
		await (await ensureExtensions()).refresh(ctx);
		if (!ctx.hasUI || ctx.mode !== "tui") {
			ctx.ui?.notify?.("Skills Manager requires interactive LazyPi TUI", "info");
			return;
		}
		await ensureOverlayModules();
		const opts = parseSkillsCommandArgs(args);
		if (!state.lazyPiEnabled || !state.overlayMounted) { pendingSkillsModalOpts = opts; setLazyPiEnabled(true, ctx); }
		if (state.view) { pendingSkillsModalOpts = undefined; state.view.openSkillsModal(opts); state.requestRender(); }
	};

	const openPresetsPopup = async (args: string | undefined, ctx: ExtensionContext) => {
		state.presetStore.reload(ctx.cwd);
		await (await ensureExtensions()).refresh(ctx);
		if (!ctx.hasUI || ctx.mode !== "tui") {
			const names = state.presetStore.getAll().map((p) => `@${p.name}`);
			ctx.ui?.notify?.(names.length > 0 ? `Subagent presets: ${names.join(", ")}` : "No subagent presets configured yet (open in TUI to edit).", "info");
			return;
		}
		await ensureOverlayModules();
		if (!state.lazyPiEnabled || !state.overlayMounted) { pendingPresetsModalArg = args ?? ""; setLazyPiEnabled(true, ctx); }
		if (state.view) { pendingPresetsModalArg = undefined; state.view.openPresetsModal(args); state.requestRender(); }
	};

	const dispatchTaskboardCommand = async (subName: string, subArgs: string, ctx: ExtensionContext) => {
		if (subName === "apply-preset") { await services.handleApplyPresetCommand(subArgs, ctx); return; }
		if (subName === "handoff") { await services.executeHandoff(subArgs ? `/handoff ${subArgs}` : "/handoff", ctx); return; }
		if (!ctx.hasUI) { ctx.ui?.notify?.(`/${subName} requires interactive LazyPi UI`, "info"); return; }
		await Promise.all([ensureOverlayModules(), services.prepareForSlash(subName)]);
		if (!state.overlayMounted) mountOverlay(ctx);
		setLazyPiEnabled(true, ctx);
		await state.view?.dispatchTaskboardSlash(subArgs ? `/${subName} ${subArgs}` : `/${subName}`);
	};

	const handlePromptSubmit = async (event: PromptSubmitEvent) => {
		const ctx = state.lastCtx, text = event.text.trim();
		if (!ctx || !text) return;
		if (/^\/btw(?:\s|$)/i.test(text)) { if (state.view) await state.view.dispatchTaskboardSlash(text); else ctx.ui?.notify?.("BTW overlay requires LazyPi UI", "info"); return; }
		if (maybeHasHandoffTrigger(text) && (await services.executeHandoff(text, ctx))) return;
		if (/^\/(?:apply-preset|preset-apply)(?:\s|$)/i.test(text)) { await services.handleApplyPresetCommand(text.replace(/^\/(?:apply-preset|preset-apply)\s*/i, "").trim(), ctx); return; }
		if (text.startsWith("/") && !/^\/(?:presets|skills|lazypi)(?:\s|$)/i.test(text) && state.view) {
			await services.prepareForSlash(text.slice(1).split(/\s+/)[0]?.toLowerCase() ?? "");
			if (await state.view.dispatchTaskboardSlash(text)) return;
		}
		if (/^\/presets(?:\s|$)/i.test(text)) { await openPresetsPopup(text.slice(8).trim(), ctx); return; }
		if (/^\/skills(?:\s|$)/i.test(text)) { await openSkillsPopup(text.slice(7).trim(), ctx); return; }
		if (/^\/lazypi(?:\s|$)/i.test(text)) {
			const sub = text.slice(7).trim();
			if (/^(?:fork(?:\s|$)|fork-pending$|switch-pending$)/i.test(sub)) { submitViaEditorOrUser(text); return; }
			await runLazyPiCommand(sub, ctx); return;
		}
		if (text.startsWith("/model ")) {
			const matched = await state.resolveFuzzyModel(text.slice(7).trim(), ctx);
			if (matched) { state.view?.showToast((await pi.setModel(matched)) ? `Model → ${matched.provider}/${matched.id}` : `No API key/auth for ${matched.provider}/${matched.id}`); return; }
		}
		if (text.startsWith("/thinking ")) {
			const lvl = text.slice(10).trim().toLowerCase();
			if ((THINKING_LEVELS as readonly string[]).includes(lvl)) { pi.setThinkingLevel(lvl as (typeof THINKING_LEVELS)[number]); state.view?.showToast(`Thinking → ${lvl}`); return; }
		}
		if (text.startsWith("!")) {
			const excl = text.startsWith("!!"), cmd = (excl ? text.slice(2) : text.slice(1)).trim();
			if (cmd) {
				if (overlay.hasActiveUserBash()) { state.view?.showToast("A bash command is already running (Ctrl+C to cancel)"); return; }
				overlay.resolveEditorContainer();
				if (!state.capturedEditor?.onSubmit) { state.view?.showToast("Shell command unavailable (Pi editor not attached)"); return; }
				const run = overlay.beginUserBash(cmd, excl, ctx, true);
				let errMsg: string | undefined;
				try { await Promise.resolve(state.capturedEditor.onSubmit(text)); } catch (err) { errMsg = err instanceof Error ? err.message : String(err); }
				finally {
					if (overlay.isActiveUserBash(run)) {
						overlay.syncActiveUserBashComponent(run);
						if (!errMsg && run.component?.status === "running") run.fromPromptSubmit = false;
						else overlay.finishUserBash(ctx, errMsg ? { errorMessage: errMsg } : undefined);
					}
				}
				return;
			}
		}
		if (text.startsWith("/")) {
			state.lastSubmenuCommand = text.split(/\s+/)[0] ?? text;
			overlay.resolveEditorContainer();
			if (state.capturedEditor?.onSubmit) { state.capturedEditor.onSubmit(text); state.requestRender(); return; }
		}
		const withCkpt = text.replace(/(^|\s)@(c\d{2,})(?=\s|$|[.,;:!?\)\]])/gi, (m, lead: string, id: string) => {
			const c = state.checkpoints.getById(id.toLowerCase());
			return c ? `${lead}[Checkpoint ${c.id}: ${c.title}${c.summary ? ` — ${c.summary}` : ""}]` : m;
		});
		const expanded = (await expandThreadTags((await expandSkillTags(withCkpt, ctx, (m) => state.view?.showToast(m))).text, ctx, (m) => state.view?.showToast(m))).text;
		if (state.isStreaming || event.mode === "followUp") {
			const presets = extractReferencedPresets(formatPromptForDisplay(expanded), state.presetStore.getAll());
			const ext = presets.length > 0 ? await ensureExtensions() : state.extensions;
			const finalPrompt = presets.length > 0 && !expanded.includes(PRESET_CONTEXT_MARKER)
				? `${expanded}\n\n${formatPresetContextBlock(presets, ext?.getMcpServers() ?? [], ext?.getSkills() ?? [])}` : expanded;
			pi.sendUserMessage(finalPrompt, { deliverAs: event.mode === "followUp" ? "followUp" : "steer" });
			state.view?.showToast(event.mode === "followUp" ? "Queued follow-up prompt" : "Sent steering message");
			return;
		}
		if (state.capturedEditor?.onSubmit) state.capturedEditor.onSubmit(expanded); else pi.sendUserMessage(expanded);
	};

	const mountOverlay = (ctx: ExtensionContext, restoredUi?: SessionUiStateEntry) => {
		if (!ctx.hasUI || ctx.mode !== "tui" || state.isShutDown) return;
		if (state.overlayMounted && state.overlayHandle) { applyOverlayVisibility(); return; }
		if (!WorkspaceViewCtor || !state.extensions || !fuzzyEngine) {
			void ensureOverlayModules().then(() => { if (!state.isShutDown && state.lazyPiEnabled) mountOverlay(ctx, restoredUi); });
			return;
		}
		state.overlayMounted = true;
		const cfg = ensureConfig(), WvCtor = WorkspaceViewCtor, ext = state.extensions, fz = fuzzyEngine;
		void ctx.ui.custom<void>(
			(tui, theme) => {
				state.overlayTui = tui;
				overlay.enableMainScreenMouse();
				state.view = new WvCtor({
					tui, theme, checkpoints: state.checkpoints, extensions: ext, fuzzy: fz, presets: state.presetStore,
					zenMode: state.zenMode, autoRecallThread: Boolean(cfg.autoRecallThread),
					subagentMode: subagentContext.isSubagent, subagentLabel: subagentContext.subagentId,
					extensionsCollapsed: restoredUi?.extensionsCollapsed ?? cfg.extensionsCollapsed,
					extensionsTab: restoredUi?.extensionsTab ?? cfg.extensionsTab, collapsedSkillGroups: cfg.collapsedSkillGroups,
					selectedCheckpointId: restoredUi?.selectedCheckpointId, outputTab: restoredUi?.outputTab,
					sidebarWidthRatio: restoredUi?.sidebarWidthRatio ?? cfg.sidebarWidthRatio,
					threadsWidthRatio: restoredUi?.threadsWidthRatio ?? cfg.threadsWidthRatio,
					diffFilesWidthRatio: restoredUi?.diffFilesWidthRatio ?? cfg.diffFilesWidthRatio,
					callbacks: {
						...threads.getWorkspaceCallbacks(),
						...services.getWorkspaceCallbacks(),
						onSubmitPrompt: (ev) => { void handlePromptSubmit(ev); },
						onToggleZen: () => setZenMode(!state.zenMode),
						onToggleAutoRecallThread: (e) => { persistConfig({ autoRecallThread: e }); fz.setAutoRecallThread(e); },
						onDisableLazyPi: () => setLazyPiEnabled(false),
						onToggleExtCollapse: (c) => { persistConfig({ extensionsCollapsed: c }); appendUiEntry({ extensionsCollapsed: c }); },
						onExtensionsTabChange: (t: ExtensionsTab) => { persistConfig({ extensionsTab: t }); appendUiEntry({ extensionsTab: t }); },
						onCollapsedSkillGroupsChange: (g) => persistConfig({ collapsedSkillGroups: g }),
						onOutputTabChange: (t) => { if (t === "diff") scheduleGitRefresh(undefined, 0); },
						onLayoutResize: (r) => { persistConfig(r); appendUiEntry(r); },
						onForkCheckpoint: (ckptId, name, opts) => {
							const c = state.lastCtx, ckpt = state.checkpoints.getById(ckptId);
							if (!c || !ckpt) { state.view?.showToast("No checkpoint available to fork"); return; }
							const entryId = resolveForkEntryId(c, ckpt);
							if (!entryId) { state.view?.showToast("Cannot fork before first persisted message"); return; }
							const src = getSm(c)?.getSessionFile?.();
							if (state.herdrBridge.isAvailable() && src && existsSync(src)) { void threads.executeParallelForkInHerdr(c, ckptId, entryId, name, Boolean(opts?.worktree)); return; }
							if (opts?.worktree) state.view?.showToast("Worktree parallel forks require Herdr (falling back to regular fork)");
							pendingForkRequest = { checkpointId: ckptId, entryId, name };
							submitViaEditorOrUser("/lazypi fork-pending");
						},
						onPinCheckpoint: (id, pinned) => { try { pi.appendEntry(PIN_ENTRY_TYPE, { id, pinned } satisfies SessionPinEntry); } catch {} },
						onRefreshAll: () => refreshAll(),
						onReloadSession: () => { state.capturedEditor?.onSubmit?.("/reload"); },
						onAbortStreaming: () => {
							if (state.isStreaming) state.lastCtx?.abort();
							else if (overlay.hasActiveUserBash()) (state.capturedEditor as unknown as { onEscape?: () => void } | undefined)?.onEscape?.();
						},
						onRequestExit: () => state.lastCtx?.shutdown(),
						getActiveSubmenu: overlay.getActiveSubmenu,
						getAvailableModels: state.getAvailablePresetModels,
						getAvailableTools: () => pi.getAllTools().map((t) => ({ name: t.name, description: t.description ?? "" })),
						getBottomOverlayHeight: overlay.getBottomOverlayHeight,
						onPrefixMutated: (r) => state.checkpoints.recordPrefixMutation(r),
						onSubmenuClosed: () => {
							state.lastSubmenuCommand = "";
							if (state.overlayHandle && !overlay.hasOtherVisibleOverlay() && !state.askUser.isBlocked()) state.overlayHandle.focus();
							void refreshAll();
						},
						getSessionMeta: () => {
							const c = state.lastCtx, u = c?.getContextUsage(), cwd = c?.cwd ?? process.cwd();
							const pct = u && typeof u.percent === "number" && Number.isFinite(u.percent) ? u.percent : undefined;
							return {
								cwd, cwdLabel: formatCwdLabel(cwd), modelProvider: c?.model?.provider, modelLabel: c?.model ? c.model.id : "no-model",
								thinkingLevel: pi.getThinkingLevel(), contextLabel: `ctx ${pct !== undefined ? `${Math.round(pct)}%` : "—"}`,
								contextPercent: pct, contextTokens: typeof u?.tokens === "number" ? u.tokens : undefined, contextWindow: typeof u?.contextWindow === "number" ? u.contextWindow : undefined,
								costLabel: `$${state.checkpoints.getTotalCostUsd().toFixed(2)}`, streaming: state.isStreaming || overlay.hasActiveUserBash(),
								agentStreaming: state.isStreaming, bashRunning: overlay.hasActiveUserBash(), awaitingUserAnswer: state.askUser.isBlocked(),
								askUserHeaders: state.askUser.getActiveHeaders(), askUserCount: state.askUser.getActivePrompts().length,
								cacheSummary: state.checkpoints.getCacheSummary(), git: state.gitSummary,
							};
						},
					},
				});
				if (pendingPresetsModalArg !== undefined) { const arg = pendingPresetsModalArg; pendingPresetsModalArg = undefined; state.view.openPresetsModal(arg); }
				if (pendingSkillsModalOpts !== undefined) { const opts = pendingSkillsModalOpts; pendingSkillsModalOpts = undefined; state.view.openSkillsModal(opts); }
				threads.syncUiFromThreadStore(ctx, false);
				return state.view;
			},
			{ overlay: true, overlayOptions: () => ({ width: "100%", maxHeight: "100%", row: 0, col: 0, margin: 0 }), onHandle: (h) => { state.overlayHandle = h; applyOverlayVisibility(); } },
		).finally(() => {
			threads.stopThreadPolling(); overlay.disableMainScreenMouse(); state.view?.dispose?.();
			state.overlayMounted = false; state.overlayHandle = state.overlayTui = state.view = undefined; overlay.resetEditorContainer();
		});
	};

	const runLazyPiCommand = async (rawArgs: string, ctx: ExtensionContext) => {
		const trimmed = rawArgs.trim(), arg = trimmed.toLowerCase();
		if (arg === "switch-pending") {
			const targetPath = threads.consumePendingSwitchPath();
			if (!targetPath) { state.view?.showToast("No pending fork switch"); return; }
			const cmdCtx = ctx as Partial<ExtensionCommandContext>;
			if (typeof cmdCtx.switchSession !== "function") { state.view?.showToast("Switching forks requires an interactive Pi command context"); return; }
			try {
				const res = await cmdCtx.switchSession(targetPath, { withSession: async (nc) => { const n = nc.sessionManager?.getSessionName?.(); nc.ui?.notify?.(n ? `Switched to fork "${n}"` : "Switched fork", "info"); } });
				if (res.cancelled) state.view?.showToast("Fork switch cancelled"); else state.view?.focusPane("output");
			} catch (err) { state.notifyBoth(`Switch failed: ${err instanceof Error ? err.message : String(err)}`, "error", ctx); }
			return;
		}
		if (arg === "new" || arg.startsWith("new ")) {
			const rest = trimmed.slice(3).trim(), isWt = /^(--worktree|-w)(?:\s|$)/i.test(rest), name = rest.replace(/^(--worktree|-w)\s*/i, "").trim();
			if (!name && state.overlayMounted && state.view) { setLazyPiEnabled(true, ctx); state.view.openNewThreadModal(isWt); return; }
			await threads.executeCreateFreshThread(ctx, name || (isWt ? "Worktree thread" : "New thread"), isWt); return;
		}
		const tb = trimmed.match(TASKBOARD_CMD_RE);
		if (tb) { await dispatchTaskboardCommand(tb[1]!.toLowerCase(), (tb[2] ?? "").trim(), ctx); return; }
		if (arg === "herdr-setup" || arg === "herdr") {
			const res = await configureHerdrForLazyPi();
			if (!res.ok) { state.notifyBoth(`Herdr setup failed: ${res.message || "unknown error"}`, "error", ctx); return; }
			const note = res.reloaded ? "reloaded Herdr config (sidebar_start_collapsed applies on next Herdr launch)" : "restart or run `herdr server reload-config`";
			state.notifyBoth(res.changed ? `Configured ${res.configPath} (hidden collapsed sidebar, borderless panes, prefix=ctrl+space) · ${note}` : `Herdr already configured for LazyPi (${res.configPath}) · ${note}`, "info", ctx);
			void threads.refreshThreads(ctx); return;
		}
		if (arg === "fork-pending") {
			const req = pendingForkRequest; pendingForkRequest = undefined;
			if (!req) { state.view?.showToast("No pending fork request"); return; }
			await executeForkWithCommandContext(ctx, req.entryId, req.name, req.checkpointId); return;
		}
		if (arg === "fork" || arg.startsWith("fork ")) {
			const rest = trimmed.slice(4).trim(), m = rest.match(/^(c\d{2,})(?:\s+(.*))?$/i);
			const ckpt = m ? state.checkpoints.getById(m[1]!.toLowerCase()) : (state.checkpoints.getById(state.view?.getSelectedCheckpointId()) ?? state.checkpoints.getLatest());
			if (!ckpt) { state.view?.showToast("No checkpoint available to fork"); return; }
			const explicit = m ? (m[2] ?? "").trim() : rest;
			if (!explicit && state.overlayMounted && state.view) { setLazyPiEnabled(true, ctx); state.view.openForkModal(ckpt.id); return; }
			const entryId = resolveForkEntryId(ctx, ckpt);
			if (!entryId) { state.view?.showToast("Cannot fork before first persisted message"); return; }
			const isWt = /^(--worktree|-w)(?:\s|$)/i.test(explicit), label = explicit.replace(/^(--worktree|-w)\s*/i, "").trim() || `Fork of ${ckpt.title}`;
			const src = getSm(ctx)?.getSessionFile?.();
			if (state.herdrBridge.isAvailable() && src && existsSync(src)) await threads.executeParallelForkInHerdr(ctx, ckpt.id, entryId, label, isWt);
			else await executeForkWithCommandContext(ctx, entryId, label, ckpt.id);
			return;
		}
		if (arg === "presets" || arg.startsWith("presets ")) { await openPresetsPopup(trimmed.slice(7).trim(), ctx); return; }
		if (arg === "off" || arg === "disable" || arg === "hide" || arg === "pi") { setLazyPiEnabled(false, ctx); return; }
		if (arg === "on" || arg === "enable" || arg === "show" || arg === "context" || arg === "ctx" || arg === "treemap" || arg === "raw") {
			if (ctx.hasUI && ctx.mode === "tui") await ensureOverlayModules();
			setLazyPiEnabled(true, ctx);
			if (arg === "raw" || arg === "context" || arg === "ctx" || arg === "treemap") state.view?.selectOutputTab(arg === "raw" ? "raw" : "context");
			return;
		}
		if (arg === "zen" || arg === "toggle") { setZenMode(!state.zenMode, ctx); return; }
		if (arg === "reload" || arg === "refresh") { await refreshAll(ctx); state.view?.showToast("Refreshed skills, plugins, git & checkpoints"); return; }
		if (ctx.hasUI && ctx.mode === "tui") await ensureOverlayModules();
		setZenMode(false, ctx);
		if (!state.overlayMounted) mountOverlay(ctx);
		if (arg === "threads") { state.view?.focusPane("session"); await threads.refreshThreads(ctx); }
		else if (arg === "forks") { state.view?.focusPane("checkpoints"); state.view?.selectCheckpointFilter("forks"); await threads.refreshForks(ctx); }
		else if (arg === "skills" || arg === "plugins" || arg === "mcp") state.view?.selectExtensionsTab(arg);
		else if (arg === "checkpoints") state.view?.focusPane("checkpoints");
		else await refreshAll(ctx);
	};

	const restoreSessionState = (ctx: ExtensionContext): SessionUiStateEntry | undefined => {
		overlay.clearActiveUserBash();
		const entries = ctx.sessionManager.getBranch() as unknown as Array<Record<string, unknown>>;
		state.checkpoints.loadFromSessionEntries(entries);
		let restoredUi: SessionUiStateEntry | undefined;
		for (const e of entries) if (e.type === "custom" && e.customType === UI_ENTRY_TYPE && e.data && typeof e.data === "object") restoredUi = { ...(restoredUi ?? {}), ...(e.data as SessionUiStateEntry) };
		return restoredUi;
	};

	pi.registerTool({
		name: "checkpoint", label: "Checkpoint",
		description: "Record a concise git-commit-style checkpoint for the user's LazyPi timeline so they can quickly jump to important milestones without scrolling through long output.",
		promptGuidelines: ["Call checkpoint(title, summary?, pin?) at meaningful milestones (after finishing a feature, fixing a bug, or settling a design) so the user can jump straight to key moments in LazyPi. Keep titles concise (<70 chars) like git commits and do not call it mid-step."],
		parameters: Type.Object({
			title: Type.String({ description: "Concise commit-style milestone title (e.g. 'Wire fuzzy /model autocomplete')" }),
			summary: Type.Optional(Type.String({ description: "Optional 1-2 sentence summary of the outcome or decision" })),
			pin: Type.Optional(Type.Boolean({ description: "Set true to star/pin this checkpoint as a key milestone" })),
		}),
		async execute(_id, params) {
			const ckpt = state.checkpoints.recordExplicitCheckpoint(params.title, params.summary, params.pin);
			const entry: SessionCheckpointEntry = { id: ckpt.id, title: ckpt.title, summary: ckpt.summary, pinned: ckpt.pinned, createdAt: ckpt.createdAt };
			try { pi.appendEntry(CHECKPOINT_ENTRY_TYPE, entry); } catch {}
			state.view?.onCheckpointsChanged(); state.updateZenStatusBar();
			return { content: [{ type: "text", text: `Checkpoint ${ckpt.id} recorded: ${ckpt.title}` }], details: entry };
		},
	});
	pi.registerTool(createLazyOrgKanbanTool(() => state.lastCtx?.cwd ?? process.cwd()) as unknown as Parameters<ExtensionAPI["registerTool"]>[0]);

	for (const [name, description] of TASKBOARD_COMMANDS) {
		const extra = name === "apply-preset" ? {
			getArgumentCompletions: (prefix: string) => {
				const c = prefix.trim().toLowerCase().replace(/^@/, "");
				const items = [
					...state.presetStore.getAll().map((p) => ({ value: p.name, label: p.name, description: `${p.model || "inherit"} (${p.thinking})` })),
					{ value: "--revert", label: "--revert", description: "Revert active applied preset to baseline" },
				].filter((it) => !c || it.value.toLowerCase().includes(c));
				return items.length > 0 ? items : null;
			},
		} : {};
		pi.registerCommand(name, { description, ...extra, handler: async (args, ctx) => { state.lastCtx = ctx; const a = (args ?? "").trim(); await runLazyPiCommand(a ? `${name} ${a}` : name, ctx); } });
	}
	pi.registerCommand("presets", { description: "Configure LazyPi subagent presets (@name) in a popup modal", handler: async (args, ctx) => { state.lastCtx = ctx; await openPresetsPopup(args, ctx); } });
	pi.registerCommand("skills", { description: "Add, search, update, or remove skills in LazyPi (npx skills)", handler: async (args, ctx) => { state.lastCtx = ctx; await openSkillsPopup(args, ctx); } });
	pi.registerCommand("lazypi", {
		description: "Open LazyPi TUI or run subcommand (on | off | zen | presets | context | raw | fork | forks | skills | plugins | mcp | checkpoints | reload)",
		getArgumentCompletions: (prefix) => {
			const c = prefix.trim().toLowerCase();
			const hits = LAZYPI_SUBCOMMANDS.filter(([n]) => !c || n.startsWith(c) || n.includes(c)).map(([n, d]) => ({ value: n, label: n, description: d }));
			return hits.length > 0 ? hits : null;
		},
		handler: async (args, ctx) => { state.lastCtx = ctx; await runLazyPiCommand(args, ctx); },
	});

	const toggleZenShortcut = async (ctx: ExtensionContext, awaitRefresh: boolean) => {
		state.lastCtx = ctx;
		if (!state.overlayMounted) {
			state.zenMode = false;
			if (ctx.hasUI && ctx.mode === "tui") await ensureOverlayModules();
			mountOverlay(ctx);
			if (awaitRefresh) await refreshAll(ctx); else void refreshAll(ctx);
			return;
		}
		setZenMode(!state.zenMode, ctx);
	};
	for (const [key, description, handler] of [
		["alt+l", "Toggle LazyPi overlay on/off (switch between LazyPi and native Pi TUI)", async (ctx: ExtensionContext) => { state.lastCtx = ctx; if (!state.lazyPiEnabled && ctx.hasUI && ctx.mode === "tui") await ensureOverlayModules(); setLazyPiEnabled(!state.lazyPiEnabled, ctx); }],
		["ctrl+\\", "Toggle LazyPi Zen Mode (collapse/expand full sidebar)", (ctx: ExtensionContext) => toggleZenShortcut(ctx, true)],
		["alt+z", "Toggle LazyPi Zen Mode (collapse/expand full sidebar)", (ctx: ExtensionContext) => toggleZenShortcut(ctx, false)],
	] as const) pi.registerShortcut(key, { description, handler });

	pi.on("session_start", async (_event, ctx) => {
		state.isShutDown = false; shutdownGen++;
		const nextSid = ctx.sessionManager?.getSessionId?.();
		services.resetBtwIfSessionChanged(nextSid);
		overlay.resetObservedContextBaseline(false, nextSid); overlay.observeInitialContext(ctx); overlay.primeSessionGitBaseline(ctx.cwd);
		state.lastCtx = ctx; config = loadLazyPiConfig(); state.presetStore.reload(ctx.cwd); threads.ensureArtifactWatcher(ctx);
		state.lazyPiEnabled = config.autoOpen;
		const restoredUi = restoreSessionState(ctx);
		state.zenMode = restoredUi?.zenMode ?? (subagentContext.isSubagent ? true : config.zenMode);
		if (ctx.hasUI && ctx.mode === "tui") await ensureOverlayModules();
		else await Promise.all([ensureExtensions(), threads.ensureLoaded(), ctx.hasUI ? ensureFuzzyEngine() : Promise.resolve()]);
		if (state.isShutDown) return;
		if (ctx.hasUI && !autocompleteInstalled && fuzzyEngine) { autocompleteInstalled = true; const fz = fuzzyEngine; ctx.ui.addAutocompleteProvider((cur) => fz.wrapPiAutocompleteProvider(cur)); }
		if (ctx.hasUI && ctx.mode === "tui" && !inputGuardInstalled) { inputGuardInstalled = true; ctx.ui.onTerminalInput?.(overlay.handleTerminalInput); }
		services.startDeferredPostMount(ctx);
		if (ctx.hasUI && ctx.mode === "tui") {
			if (mountTimer) clearTimeout(mountTimer);
			mountTimer = setTimeout(() => {
				mountTimer = undefined;
				if (state.isShutDown) return;
				if (!editorHookInstalled) {
					editorHookInstalled = true;
					const prev = ctx.ui.getEditorComponent();
					ctx.ui.setEditorComponent((tui, theme, kb) => { const inner = prev ? prev(tui, theme, kb) : new CustomEditorCtor!(tui, theme, kb); state.capturedEditor = inner; return inner; });
				}
				if (state.lazyPiEnabled) mountOverlay(ctx, restoredUi);
				applyOverlayVisibility(); state.updateZenStatusBar(ctx);
				if (refreshImmediate) clearImmediate(refreshImmediate);
				refreshImmediate = setImmediate(() => { refreshImmediate = undefined; if (!state.isShutDown) void refreshAll(ctx); });
			}, 0);
		} else void refreshAll(ctx);
		state.updateZenStatusBar(ctx);
	});

	pi.on("session_tree", async (_e, ctx) => {
		livePublisher.clear();
		state.lastCtx = ctx; overlay.resetObservedContextBaseline(false, ctx.sessionManager?.getSessionId?.());
		restoreSessionState(ctx); state.view?.onCheckpointsChanged(); await refreshAll(ctx);
	});

	const notifyCompact = (phase: "start" | "done" | "failed", info: AutoCompactionWarningInfo, ctx: ExtensionContext) => {
		const w = formatAutoCompactionWarning(phase, info);
		if (w) { state.view?.showToast(w.message, 8000, w.level); ctx.ui?.notify?.(w.message, w.level); }
	};
	pi.on("session_before_compact", async (ev, ctx) => { state.lastCtx = ctx; notifyCompact("start", { reason: ev.reason, tokensBefore: ev.preparation?.tokensBefore, willRetry: ev.willRetry }, ctx); });
	pi.on("session_compact", async (ev, ctx) => {
		state.lastCtx = ctx; overlay.resetObservedContextBaseline(true, ctx.sessionManager?.getSessionId?.());
		restoreSessionState(ctx); state.checkpoints.recordCompaction(); state.view?.onCheckpointsChanged();
		notifyCompact("done", { reason: ev.reason, tokensBefore: ev.compactionEntry?.tokensBefore, willRetry: ev.willRetry }, ctx);
		await refreshAll(ctx);
	});
	pi.on("session_compact_failed", async (ev, ctx) => { state.lastCtx = ctx; notifyCompact("failed", { reason: ev.reason, errorMessage: ev.errorMessage, aborted: ev.aborted, willRetry: ev.willRetry }, ctx); });

	pi.on("input", async (ev, ctx) => {
		if (ctx) state.lastCtx = ctx;
		if (!ev.text || ev.text.startsWith("/")) return { action: "continue" as const };
		if (maybeHasHandoffTrigger(ev.text) && (await services.executeHandoff(ev.text, ctx))) return { action: "handled" as const };
		const notify = !state.lazyPiEnabled && ctx?.hasUI ? (m: string) => ctx.ui.notify(m, "warning") : undefined;
		const sr = await expandSkillTags(ev.text, ctx, notify), tr = await expandThreadTags(sr.text, ctx, notify);
		return sr.changed || tr.changed ? { action: "transform" as const, text: tr.text, images: ev.images } : { action: "continue" as const };
	});

	pi.on("before_agent_start", async (ev, ctx) => {
		if (ctx) { state.lastCtx = ctx; state.presetStore.setCwd(ctx.cwd); }
		const ext = await ensureExtensions(), { appliedSystemPrompt, appliedOnSkills, appliedVisibleSkills } = services.getPresetOverrides();
		if (Array.isArray(ev.systemPromptOptions?.skills)) {
			let next = ext.applyPromptSkillStates(ev.systemPromptOptions.skills, ctx?.cwd);
			if (appliedOnSkills || appliedVisibleSkills) {
				const allowed = new Set([...(appliedOnSkills ?? []), ...(appliedVisibleSkills ?? [])]);
				if (allowed.size > 0) next = next.filter((sk) => allowed.has(sk.name));
			}
			ev.systemPromptOptions.skills = next;
		}
		ext.clearPendingChanges();
		const sysOverride = appliedSystemPrompt ? (ev.systemPrompt ? `${ev.systemPrompt}\n\n${appliedSystemPrompt}` : appliedSystemPrompt) : undefined;
		const prompt = "prompt" in ev && typeof ev.prompt === "string" ? ev.prompt : undefined;
		if (prompt && !prompt.includes(PRESET_CONTEXT_MARKER)) {
			const matched = extractReferencedPresets(formatPromptForDisplay(prompt), state.presetStore.getAll());
			if (matched.length > 0) {
				return {
					...(sysOverride ? { systemPrompt: sysOverride } : {}),
					message: {
						customType: "lazypi-subagent-presets", content: formatPresetContextBlock(matched, ext.getMcpServers(), ext.getSkills()), display: false,
						details: { presets: matched.map((p) => ({ name: p.name, model: p.model, thinking: p.thinking, skills: p.skills, visibleSkills: p.visibleSkills ?? [], tools: p.tools, mcpServers: p.mcpServers })) },
					},
				};
			}
		}
		if (sysOverride) return { systemPrompt: sysOverride };
	});

	pi.on("agent_start", async (_e, ctx) => {
		state.lastCtx = ctx; state.isStreaming = true;
		if (!overlay.hasActiveTurnGitBaseline()) {
			const latest = state.checkpoints.getLatest();
			if (latest?.streaming) overlay.bindTurnGitBaseline(latest.id, ctx.cwd); else overlay.primePendingTurnGitBaseline(ctx.cwd);
		}
		state.requestRender(); void threads.refreshThreads(ctx);
	});
	pi.on("agent_end", async (_e, ctx) => {
		state.lastCtx = ctx; state.isStreaming = false; state.askUser.clear(); state.checkpoints.onAgentEnd();
		livePublisher.clear(getSm(ctx)?.getSessionFile?.());
		overlay.checkHarnessContextCompactionDrop(ctx); state.flushStreamRender(); state.updateZenStatusBar(ctx);
		void overlay.finalizeTurnGitDiff(ctx); void refreshGitNow(ctx); void threads.refreshThreads(ctx);
	});
	pi.on("message_start", async (ev) => {
		const msg = ev.message as unknown as Record<string, unknown>;
		if (msg?.role === "user") {
			const ckpt = state.checkpoints.onUserPrompt(extractPlainMessageText(msg.content));
			overlay.bindTurnGitBaseline(ckpt.id, state.lastCtx?.cwd); state.view?.onNewTurnStarted(); state.updateZenStatusBar();
			publishLivePreview();
		} else if (msg?.role === "custom" && isAgentPingMessage(msg)) {
			const pingMeta = parseAgentPingMeta(msg);
			if (pingMeta) {
				const ckpt = state.checkpoints.onAgentPing({ ...pingMeta, createdAt: typeof msg.timestamp === "number" ? msg.timestamp : Date.now() });
				threads.onSubagentPing(msg, state.lastCtx);
				void overlay.captureAgentPingCheckpointDiff(ckpt.id, pingMeta.ping, state.lastCtx);
				state.view?.onNewTurnStarted(); state.updateZenStatusBar(); state.flushStreamRender();
			}
		} else if (msg?.role === "assistant") { state.checkpoints.onAssistantStart(msg.content); publishLivePreview(); state.flushStreamRender(); }
	});
	pi.on("message_update", async (ev) => {
		const msg = ev.message as unknown as Record<string, unknown>;
		if (msg?.role === "assistant") { state.checkpoints.onAssistantUpdate(msg.content, ev.assistantMessageEvent as unknown as Record<string, unknown> | undefined); publishLivePreview(); state.scheduleStreamRender(); }
	});
	pi.on("message_end", async (ev) => {
		const msg = ev.message as unknown as Record<string, unknown>;
		if (msg?.role !== "assistant") return;
		state.checkpoints.onAssistantEnd(msg.content, msg.usage as Record<string, unknown> | undefined, {
			stopReason: typeof msg.stopReason === "string" ? msg.stopReason : undefined,
			errorMessage: typeof msg.errorMessage === "string" ? msg.errorMessage : undefined,
			model: typeof msg.model === "string" ? msg.model : state.lastCtx?.model?.id,
			thinkingLevel: pi.getThinkingLevel(), timestamp: typeof msg.timestamp === "number" ? msg.timestamp : Date.now(),
		});
		publishLivePreview();
		const ct = state.checkpoints.getLastCacheTurnResult();
		if (ct?.isMiss && ct.breakEvent) state.view?.showToast(`! Cache miss (${Math.round(ct.hitRate * 100)}% hit) · ${ct.breakEvent.detail}`, 5000);
		state.flushStreamRender();
	});

	const unsubAskPrompt = pi.events?.on?.(ASK_USER_PROMPT_EVENT, (p) => { const pr = state.askUser.onPrompt(p); if (pr) { state.checkpoints.onAskUserPrompt(pr.toolCallId, describeAskUserTarget(undefined, pr)); state.flushStreamRender(); } });
	const unsubAskBlocked = pi.events?.on?.(ASK_USER_BLOCKED_EVENT, (p) => { if (!state.askUser.onBlocked(p) && state.overlayHandle && !overlay.getActiveSubmenu() && !overlay.hasOtherVisibleOverlay()) state.overlayHandle.focus(); state.requestRender(); });

	pi.on("tool_execution_start", async (ev) => {
		const args = (ev.args && typeof ev.args === "object" ? ev.args : {}) as Record<string, unknown>;
		if (isAskUserQuestionTool(ev.toolName)) state.askUser.onToolStart(ev.toolCallId, args);
		state.checkpoints.onToolStart(ev.toolCallId, ev.toolName, args, ev.parentToolCallId); publishLivePreview(); state.scheduleStreamRender();
		const l = ev.toolName.toLowerCase();
		if (l === "edit" || l === "write" || l === "bash" || l.includes("edit") || l.includes("write")) {
			overlay.markTurnModifyingTool();
		}
		if (l === "subagent" || l === "subagent_resume") {
			overlay.recordSubagentGitBaseline(ev.toolCallId, typeof args.name === "string" ? args.name : undefined, state.lastCtx?.cwd);
			threads.onSubagentToolStart(ev.toolCallId, ev.toolName, args, state.lastCtx);
		} else if (l === "codemode") {
			overlay.recordCodemodeGitBaseline(state.lastCtx?.cwd);
			threads.ensureArtifactWatcher(state.lastCtx);
		}
	});
	pi.on("tool_execution_update", async (ev) => { state.checkpoints.onToolUpdate(ev.toolCallId, ev.toolName, ev.partialResult, ev.parentToolCallId); publishLivePreview(); state.scheduleStreamRender(); });
	pi.on("tool_execution_end", async (ev, ctx) => {
		state.lastCtx = ctx;
		if (isAskUserQuestionTool(ev.toolName)) state.askUser.onToolEnd(ev.toolCallId);
		state.checkpoints.onToolEnd(ev.toolCallId, ev.toolName, ev.result, ev.isError, ev.parentToolCallId); publishLivePreview(ctx); state.scheduleStreamRender();
		const l = ev.toolName.toLowerCase();
		if (l === "edit" || l === "write" || l === "bash" || l.includes("edit") || l.includes("write")) {
			overlay.markTurnModifyingTool();
			overlay.scheduleLiveTurnDiff(ctx.cwd);
			scheduleGitRefresh(ctx, 200);
		} else if (l === "codemode") {
			overlay.scheduleLiveTurnDiff(ctx.cwd);
			scheduleGitRefresh(ctx, 200);
		}
		if (l === "subagent" || l === "subagent_resume") {
			const details = ev.result && typeof ev.result === "object" ? ((ev.result as Record<string, unknown>).details as Record<string, unknown> | undefined) : undefined;
			overlay.bindSubagentBaselineToSession(ev.toolCallId, details);
			threads.onSubagentToolEnd(ev.toolCallId, ev.toolName, ev.result, Boolean(ev.isError), ctx);
		} else if (l === "codemode") {
			void threads.refreshThreads(ctx, { currentProjectOnly: true });
		} else if (l === "subagent_cancel" || l === "subagent_stop") {
			void threads.refreshThreads(ctx);
		}
	});
	pi.on("user_bash", (ev, ctx) => { state.lastCtx = ctx; if (overlay.getActiveUserBash()?.command !== ev.command) overlay.beginUserBash(ev.command, ev.excludeFromContext, ctx, false); return undefined; });
	pi.on("model_select", async (_e, ctx) => { state.lastCtx = ctx; state.requestRender(); });
	pi.on("thinking_level_select", async (_e, ctx) => { state.lastCtx = ctx; state.requestRender(); });
	pi.on("ui_prompt_start", async () => { state.requestRender(); });
	pi.on("ui_prompt_end", async () => {
		if (state.overlayHandle && !overlay.getActiveSubmenu() && !overlay.hasOtherVisibleOverlay() && !state.askUser.isBlocked()) state.overlayHandle.focus();
		void refreshAll(); state.requestRender();
	});

	pi.on("session_shutdown", async () => {
		state.isShutDown = true; shutdownGen++; gitRefreshSeq++; livePublisher.clearSync();
		for (const t of [mountTimer, gitRefreshTimer, streamRenderTimer]) if (t) clearTimeout(t);
		if (refreshImmediate) clearImmediate(refreshImmediate);
		mountTimer = gitRefreshTimer = streamRenderTimer = refreshImmediate = undefined;
		await services.dispose(); threads.dispose(); overlay.dispose();
		unsubAskPrompt?.(); unsubAskBlocked?.(); state.askUser.clear(); state.view?.dispose?.();
		if (state.overlayHandle) { state.overlayHandle.hide(); state.overlayHandle = undefined; }
		state.capturedEditor = undefined; state.overlayMounted = false;
	});
}
