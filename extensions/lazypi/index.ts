import { existsSync, watch, type FSWatcher } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import {
	copyToClipboard,
	CustomEditor,
	type ExtensionAPI,
	type ExtensionCommandContext,
	type ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import {
	fuzzyMatch,
	type Component,
	type EditorComponent,
	type OverlayHandle,
	type TUI,
	type TuiMouseEvent,
} from "@earendil-works/pi-tui";
import { Type } from "typebox";
import {
	ASK_USER_BLOCKED_EVENT,
	ASK_USER_PROMPT_EVENT,
	AskUserQuestionTracker,
	describeAskUserTarget,
	isAskUserQuestionTool,
} from "./ask-user-question.ts";
import {
	CHECKPOINT_DIFF_ENTRY_TYPE,
	CHECKPOINT_ENTRY_TYPE,
	CheckpointStore,
	PIN_ENTRY_TYPE,
	UI_ENTRY_TYPE,
	extractPlainMessageText,
	formatDurationCompact,
	resolveCheckpointForkEntryId,
	sanitizePersistedDiffs,
} from "./checkpoints.ts";
import { getGlyphs } from "./terminal.ts";
import { parseBtwCommand, type BtwContextSnapshotInput } from "./btw-overlay.ts";
import { BtwEphemeralSessionManager } from "./btw-session.ts";
import { EmacsIpcServer, type KanbanRpcHandler } from "./emacs-ipc.ts";
import { parseHandoffTrigger, spawnHandoffSibling } from "./handoff.ts";
import {
	commentCard,
	createCard,
	createOrgKanbanToolDefinition,
	listCards,
	loadKanbanBoard,
	moveCard,
	updateCard,
} from "./org-kanban.ts";
import {
	formatApplyPresetFeedback,
	InPlacePresetManager,
	parseApplyPresetCommand,
	type ApplicablePreset,
	type PresetSessionAdapter,
	type PresetSessionState,
} from "./preset-apply.ts";
import {
	createAntigravityQuotaAdapter,
	createClaudeQuotaAdapter,
	createCodexQuotaAdapter,
	createGenericHeaderQuotaAdapter,
	createOpenCodeGoQuotaAdapter,
	QuotaTracker,
} from "./quota-tracker.ts";
import {
	buildWorkflowThreadNodes,
	parseWorkflowThreadSessionPath,
	WorkflowRuntimeManager,
} from "./workflows-runtime.ts";
import {
	attachRemoteSession,
	buildRemoteThreadNodes,
	RemoteHerdrManager,
	spawnRemoteSession,
	steerRemoteSession,
} from "./remote-herdr.ts";
import { buildContextTreemapSnapshot } from "./context-treemap.ts";
import { ExtensionsManager } from "./extensions-manager.ts";
import { FuzzyCommandEngine, LAZYPI_SUBCOMMANDS, THINKING_LEVELS } from "./fuzzy-commands.ts";
import {
	listForkTreeForSession,
	loadForkPreviewCheckpoints,
	renameForkSession,
} from "./forks.ts";
import {
	captureTurnTreeSnapshot,
	diffTurnTreeSnapshots,
	emptyGitSummary,
	readGitSummary,
	type TurnGitSnapshot,
} from "./git.ts";
import {
	configureHerdrForLazyPi,
	HerdrBridge,
	shellQuoteSessionPath,
	type HerdrSnapshot,
} from "./herdr-bridge.ts";
import {
	DISABLE_SGR_MOUSE,
	ENABLE_SGR_MOUSE,
	parseTerminalMouseSequences,
	TerminalMouseBridge,
} from "./mouse.ts";
import { loadLazyPiConfig, saveLazyPiConfig } from "./persistence.ts";
import {
	PRESET_CONTEXT_MARKER,
	SubagentPresetStore,
	extractReferencedPresets,
	formatPresetContextBlock,
	toPresetModelOption,
} from "./presets-store.ts";
import type { PromptSubmitEvent } from "./prompt-input.ts";
import {
	expandSkillTagMentions,
	formatPromptForDisplay,
	parseSkillTagMentions,
} from "./skill-tags.ts";
import {
	expandThreadTagMentions,
	parseThreadTagMentions,
} from "./thread-tags.ts";
import {
	consumePendingThreadPrompt,
	createFreshThreadSession,
	createParallelForkSession,
	detectSubagentContext,
	emptyThreadStore,
	getBulkResolvableChildThreads,
	listWorkspaceThreadTree,
	loadThreadStore,
	markThreadResolved,
	markThreadUnresolved,
	readThreadUiSync,
	resolveBaseDirectory,
	resolveSharedThreadsLeader,
	resolveThreadsStorePath,
	slugifyBranchName,
	writePendingThreadPrompt,
	writeThreadUiSync,
	type PersistedThreadStore,
	type SharedThreadsLeaderInfo,
	type ThreadUiSyncState,
} from "./threads.ts";
import type {
	Checkpoint,
	ExtensionsTab,
	ForkTreeNode,
	GitSummary,
	PersistedLazyPiConfig,
	SessionCheckpointEntry,
	SessionPinEntry,
	SessionUiStateEntry,
	ThreadNode,
} from "./types.ts";
import { LazyPiWorkspaceView } from "./workspace-view.ts";

function findParentContainer(
	root: unknown,
	target: unknown,
	visited = new Set<unknown>(),
): { children: Component[] } | undefined {
	if (!root || typeof root !== "object" || visited.has(root)) return undefined;
	visited.add(root);
	const obj = root as Record<string, unknown>;
	if (Array.isArray(obj.children)) {
		if (obj.children.includes(target)) {
			return obj as { children: Component[] };
		}
		for (const child of obj.children) {
			const hit = findParentContainer(child, target, visited);
			if (hit) return hit;
		}
	}
	if (Array.isArray(obj.items)) {
		for (const item of obj.items) {
			if (item && typeof item === "object" && "component" in item) {
				const hit = findParentContainer(
					(item as { component: unknown }).component,
					target,
					visited,
				);
				if (hit) return hit;
			}
		}
	}
	if (obj.child && typeof obj.child === "object") {
		const hit = findParentContainer(obj.child, target, visited);
		if (hit) return hit;
	}
	return undefined;
}

function inferSubmenuTitle(component: Component, fallbackTitle: string): string {
	const ctorName = component.constructor?.name ?? "";
	if (/SettingsSelector/i.test(ctorName)) return "/settings";
	if (/ModelSelector/i.test(ctorName)) return "/model";
	if (/ScopedModels|ModelsSelector/i.test(ctorName)) return "/scoped-models";
	if (/TreeSelector/i.test(ctorName)) return "/tree";
	if (/SessionSelector/i.test(ctorName)) return "/resume";
	if (/UserMessageSelector/i.test(ctorName)) return "/fork";
	if (/LoginDialog|OAuth/i.test(ctorName)) return "/login";
	return fallbackTitle || "Submenu";
}

interface PiBashExecutionComponentLike {
	command: string;
	outputLines: string[];
	status: string;
	exitCode?: number | null;
	truncationResult?: { truncated?: boolean };
	fullOutputPath?: string;
	fullOutputError?: string;
}

function isBashExecutionComponent(value: unknown): value is PiBashExecutionComponentLike {
	if (!value || typeof value !== "object") return false;
	const obj = value as Record<string, unknown>;
	return (
		typeof obj.command === "string" &&
		Array.isArray(obj.outputLines) &&
		typeof obj.status === "string" &&
		typeof obj.appendOutput === "function" &&
		typeof obj.setComplete === "function"
	);
}

function collectBashExecutionComponents(
	root: unknown,
	out: PiBashExecutionComponentLike[] = [],
	visited = new Set<unknown>(),
): PiBashExecutionComponentLike[] {
	if (!root || typeof root !== "object" || visited.has(root)) return out;
	visited.add(root);
	if (isBashExecutionComponent(root)) {
		out.push(root);
	}
	const obj = root as Record<string, unknown>;
	if (Array.isArray(obj.children)) {
		for (const child of obj.children) {
			collectBashExecutionComponents(child, out, visited);
		}
	}
	if (Array.isArray(obj.items)) {
		for (const item of obj.items) {
			if (item && typeof item === "object" && "component" in item) {
				collectBashExecutionComponents((item as { component: unknown }).component, out, visited);
			}
		}
	}
	if (obj.child && typeof obj.child === "object") {
		collectBashExecutionComponents(obj.child, out, visited);
	}
	return out;
}

function summarizeBashCommandForToast(command: string, excludeFromContext: boolean): string {
	const prefix = excludeFromContext ? "!!" : "!";
	const compact = command.replace(/\s+/g, " ").trim();
	const short = compact.length > 44 ? `${compact.slice(0, 41)}…` : compact;
	return `${prefix}${short}`;
}

function formatCwdLabel(cwd: string): string {
	const home = process.env.HOME;
	if (home && cwd.startsWith(home)) {
		return `~${cwd.slice(home.length) || "/"}`;
	}
	return basename(cwd) || cwd;
}

export interface AutoCompactionWarningInfo {
	reason?: string;
	tokensBefore?: number;
	willRetry?: boolean;
	errorMessage?: string;
	aborted?: boolean;
}

/**
 * Formats a user-facing warning message for Pi auto-compaction lifecycle events
 * (`reason === "threshold" | "overflow"`). Returns null for manual `/compact`
 * or aborted compactions.
 */
export function formatAutoCompactionWarning(
	phase: "start" | "done" | "failed",
	info: AutoCompactionWarningInfo,
): { message: string; level: "warning" | "error" } | null {
	if (info.reason !== "threshold" && info.reason !== "overflow") return null;
	if (phase === "failed" && info.aborted) return null;

	const reasonLabel = info.reason === "overflow" ? "context overflow" : "context threshold";
	const tokPart =
		typeof info.tokensBefore === "number" && Number.isFinite(info.tokensBefore) && info.tokensBefore > 0
			? info.tokensBefore >= 1000
				? ` · ${Math.round(info.tokensBefore / 1000)}k tok`
				: ` · ${Math.round(info.tokensBefore)} tok`
			: "";
	const retryPart = info.willRetry ? " · retrying turn" : "";

	if (phase === "start") {
		return {
			level: "warning",
			message: `⚠ Auto-compacting (${reasonLabel}${tokPart})…`,
		};
	}
	if (phase === "failed") {
		const errDetail = info.errorMessage?.trim();
		const suffix = errDetail ? `: ${errDetail.slice(0, 80)}` : "";
		return {
			level: "error",
			message: `⚠ Auto-compaction failed (${reasonLabel})${suffix}`,
		};
	}
	return {
		level: "warning",
		message: `⚠ Auto-compaction occurred (${reasonLabel}${tokPart}${retryPart}) — earlier context summarized`,
	};
}

export interface HarnessCompactionDropOptions {
	minPrevTokens?: number;
	minDropRatio?: number;
	minDropTokens?: number;
	provider?: string;
}

export interface HarnessCompactionDropWarning {
	prevTokens: number;
	nextTokens: number;
	droppedTokens: number;
	message: string;
	level: "warning";
}

/**
 * Heuristic detector for silent harness/server-side auto-compaction (such as
 * `agy acp` internal context truncation where no `session_compact` event fires):
 * flags a sharp drop in occupied context tokens across consecutive turns on the
 * same session (default: >=50k previous tokens, >=35% drop, >=25k tokens dropped).
 */
export function detectHarnessCompactionDrop(
	prevTokens: number | undefined,
	nextTokens: number | undefined,
	opts?: HarnessCompactionDropOptions,
): HarnessCompactionDropWarning | null {
	if (
		typeof prevTokens !== "number" ||
		typeof nextTokens !== "number" ||
		!Number.isFinite(prevTokens) ||
		!Number.isFinite(nextTokens) ||
		prevTokens <= 0 ||
		nextTokens <= 0
	) {
		return null;
	}
	const minPrev = opts?.minPrevTokens ?? 50_000;
	const minRatio = opts?.minDropRatio ?? 0.35;
	const minDropped = opts?.minDropTokens ?? 25_000;
	if (prevTokens < minPrev) return null;
	const dropped = prevTokens - nextTokens;
	if (dropped < minDropped || dropped / prevTokens < minRatio) return null;

	const fmt = (n: number) => (n >= 1000 ? `${Math.round(n / 1000)}k` : `${Math.round(n)}`);
	const prov = opts?.provider?.trim();
	const scope = prov ? `${prov}: ${fmt(prevTokens)} → ${fmt(nextTokens)} tok` : `${fmt(prevTokens)} → ${fmt(nextTokens)} tok`;
	return {
		prevTokens,
		nextTokens,
		droppedTokens: dropped,
		level: "warning",
		message: `⚠ Harness auto-compaction detected (${scope}) — earlier context likely summarized`,
	};
}

export default function lazypi(pi: ExtensionAPI): void {
	if (process.env.LAZYPI_DISABLE === "1" || process.env.LAZYPI_DISABLE === "true") {
		return;
	}
	let config: PersistedLazyPiConfig = loadLazyPiConfig();
	const checkpoints = new CheckpointStore();
	const askUser = new AskUserQuestionTracker();
	const extensions = new ExtensionsManager(pi, config, (patch) => {
		config = {
			...config,
			disabledSkills: patch.disabledSkills,
			disabledPlugins: patch.disabledPlugins,
			disabledMcpServers: patch.disabledMcpServers,
			disabledMcpTools: patch.disabledMcpTools,
			skillScope: patch.skillScope,
			skillSort: patch.skillSort,
			mcpScope: patch.mcpScope,
		};
		saveLazyPiConfig(config);
	});

	let lastCtx: ExtensionContext | undefined;
	let overlayHandle: OverlayHandle | undefined;
	let overlayMounted = false;
	let overlayTui: TUI | undefined;
	let view: LazyPiWorkspaceView | undefined;
	let zenMode = config.zenMode;
	let lazyPiEnabled = config.autoOpen;
	let isStreaming = false;
	interface ActiveUserBashState {
		command: string;
		excludeFromContext: boolean;
		startedAt: number;
		branchLenBefore: number;
		existingComponents: Set<PiBashExecutionComponentLike>;
		component?: PiBashExecutionComponentLike;
		lastOutput: string;
		pollTimer?: ReturnType<typeof setInterval>;
		fromPromptSubmit: boolean;
	}
	let activeUserBash: ActiveUserBashState | undefined;
	let pendingForkRequest:
		| { checkpointId: string; entryId: string; name: string }
		| undefined;
	let pendingSwitchSessionPath: string | undefined;
	const herdrBridge = new HerdrBridge();

	// ── Taskboard Feature Managers (Org Kanban, Handoff, BTW, In-Place Presets, Emacs IPC, Quota, Remote Herdr) ──
	const inPlacePresetManager = new InPlacePresetManager();
	const btwSessionManager = new BtwEphemeralSessionManager({
		getThinkingLevel: () => pi.getThinkingLevel(),
	});
	let appliedSystemPrompt: string | undefined;
	let appliedOnSkills: string[] | undefined;
	let appliedVisibleSkills: string[] | undefined;

	const quotaTracker = new QuotaTracker({
		adapters: [
			createClaudeQuotaAdapter(),
			createAntigravityQuotaAdapter(),
			createOpenCodeGoQuotaAdapter(),
			createCodexQuotaAdapter(),
			createGenericHeaderQuotaAdapter(),
		],
		onUpdate: () => {
			overlayTui?.requestRender();
		},
	});

	const remoteManager = new RemoteHerdrManager({
		onUpdate: () => {
			overlayTui?.requestRender();
		},
	});

	const syncWorkflowsModal = () => {
		const modal = view?.taskboardHub.workflowsModal;
		if (!modal) return;
		modal.setTemplates(workflowRuntime.getTemplates());
		modal.setRuns(workflowRuntime.getRuns());
		modal.setLoops(workflowRuntime.getLoops());
		modal.setPresets(presetStore.getAll());
		overlayTui?.requestRender();
	};

	const workflowRuntime = new WorkflowRuntimeManager({
		getCwd: () => lastCtx?.cwd ?? process.cwd(),
		getDefaultGoal: () => {
			const all = checkpoints.getAll();
			const latest = all[all.length - 1];
			return latest?.promptText?.trim() || undefined;
		},
		getModel: () =>
			lastCtx?.model
				? { provider: lastCtx.model.provider, id: lastCtx.model.id }
				: undefined,
		getPresets: () => {
			presetStore.reload(lastCtx?.cwd ?? process.cwd());
			return presetStore.getAll();
		},
		getAvailableSkills: () => extensions.getSkills(),
		getAvailableMcpServers: () => extensions.getMcpServers(),
		herdr: {
			isAvailable: () => herdrBridge.isAvailable(),
			getWorkspaceId: () => herdrBridge.resolveCurrentWorkspaceId(herdrSnapshot),
			spawnCommandInNewTab: (opts) => herdrBridge.spawnCommandInNewTab(opts),
			closePane: (paneId) => herdrBridge.closePane(paneId),
			focusPane: (paneId, wsId, tabId) => herdrBridge.focusThreadPane(paneId, wsId, tabId),
		},
		onUpdate: () => {
			syncWorkflowsModal();
		},
		onStatusMessage: (msg) => {
			view?.showToast(msg);
		},
	});

	const handleWorkflowsCommand = (args: string) => {
		const trimmed = args.trim();
		const startMatch = trimmed.match(/^start\s+(\S+)(?:\s+(.*))?$/i);
		if (startMatch) {
			const query = startMatch[1]!;
			const goal = startMatch[2]?.trim() || undefined;
			workflowRuntime.reloadTemplates();
			const tpl = workflowRuntime.findTemplateByQuery(query);
			if (!tpl) {
				view?.showToast(`Unknown workflow template "${query}" — pick one from Templates`);
				view?.taskboardHub.workflowsModal.setActiveTab("templates");
				overlayTui?.requestRender();
				return;
			}
			workflowRuntime.startTemplate(tpl, goal);
			syncWorkflowsModal();
			view?.taskboardHub.workflowsModal.setActiveTab("runs");
			overlayTui?.requestRender();
			return;
		}
		const loopMatch = trimmed.match(/^loop\s+(.+)$/i);
		if (loopMatch) {
			const raw = loopMatch[1]!.trim();
			const pipeIdx = raw.indexOf("|");
			let goal = (pipeIdx >= 0 ? raw.slice(0, pipeIdx) : raw).trim();
			const verifyCommand = pipeIdx >= 0 ? raw.slice(pipeIdx + 1).trim() || undefined : undefined;
			let preset: string | undefined;
			const presetMatch = goal.match(/^@([a-z0-9][a-z0-9_-]{0,39})\s+(.+)$/i);
			if (presetMatch) {
				preset = presetMatch[1]!.toLowerCase();
				goal = presetMatch[2]!.trim();
			}
			if (goal) {
				workflowRuntime.startLoop({ goal, verifyCommand, preset, maxIterations: 5 });
				syncWorkflowsModal();
				view?.taskboardHub.workflowsModal.setActiveTab("loops");
				overlayTui?.requestRender();
			}
			return;
		}
		workflowRuntime.reloadTemplates();
		syncWorkflowsModal();
		const tpl = workflowRuntime.findTemplateByQuery(trimmed);
		if (tpl) {
			workflowRuntime.startTemplate(tpl);
			syncWorkflowsModal();
			view?.taskboardHub.workflowsModal.setActiveTab("runs");
			overlayTui?.requestRender();
		}
	};

	let emacsIpc: EmacsIpcServer | undefined;

	const getCurrentPresetSessionState = (): PresetSessionState => {
		const c = lastCtx;
		const modelStr = c?.model ? `${c.model.provider}/${c.model.id}` : undefined;
		return {
			model: modelStr,
			thinking: pi.getThinkingLevel() as PresetSessionState["thinking"],
			systemPrompt: appliedSystemPrompt,
			skills: appliedOnSkills ? [...appliedOnSkills] : [],
			visibleSkills: appliedVisibleSkills ? [...appliedVisibleSkills] : [],
			tools: [...pi.getActiveTools()],
			mcpServers: extensions
				.getMcpServers()
				.filter((m) => m.enabled)
				.map((m) => m.name),
		};
	};

	const presetSessionAdapter: PresetSessionAdapter = {
		getCurrentState: () => getCurrentPresetSessionState(),
		setModel: async (model: string) => {
			const c = lastCtx;
			if (!c) return;
			const matched = resolveFuzzyModel(model, c);
			if (matched) {
				await pi.setModel(matched);
			}
		},
		setThinking: (thinking) => {
			if ((THINKING_LEVELS as readonly string[]).includes(thinking)) {
				pi.setThinkingLevel(thinking as (typeof THINKING_LEVELS)[number]);
			}
		},
		setSystemPromptOverride: (systemPrompt) => {
			appliedSystemPrompt = systemPrompt;
		},
		setSkillConfig: ({ skills, visibleSkills }) => {
			appliedOnSkills = skills.length > 0 ? [...skills] : undefined;
			appliedVisibleSkills = visibleSkills.length > 0 ? [...visibleSkills] : undefined;
		},
		setTools: (tools) => {
			if (tools.length > 0) {
				pi.setActiveTools(tools);
			}
		},
	};

	const applyPresetInPlace = async (preset: ApplicablePreset) => {
		const res = await inPlacePresetManager.apply(preset, presetSessionAdapter, getAvailablePresetModels());
		if (res.ok && res.impact.cacheImpact !== "none") {
			checkpoints.recordPrefixMutation(`preset:${preset.name}`);
		}
		const msg = formatApplyPresetFeedback(res);
		view?.showToast(msg);
		lastCtx?.ui?.notify?.(msg, res.ok ? "info" : "warning");
		overlayTui?.requestRender();
		return { applied: res.ok, message: msg };
	};

	const revertAppliedPreset = async () => {
		const res = await inPlacePresetManager.revert(presetSessionAdapter);
		if (res.ok) {
			appliedSystemPrompt = undefined;
			appliedOnSkills = undefined;
			appliedVisibleSkills = undefined;
		}
		const msg = formatApplyPresetFeedback(res);
		view?.showToast(msg);
		lastCtx?.ui?.notify?.(msg, res.ok ? "info" : "warning");
		overlayTui?.requestRender();
		return { reverted: res.ok, message: msg };
	};

	const handleApplyPresetCommand = async (rawArgs: string, ctx: ExtensionContext) => {
		const cmdText = rawArgs.trim() ? `/apply-preset ${rawArgs.trim()}` : "/apply-preset";
		const parsed = parseApplyPresetCommand(cmdText);
		if (!parsed) {
			ctx.ui?.notify?.("Usage: /apply-preset <name> | /apply-preset --revert", "info");
			return;
		}
		if (parsed.kind === "revert") {
			await revertAppliedPreset();
			return;
		}
		if (parsed.kind === "picker") {
			if (ctx.hasUI) {
				await openPresetsPopup("", ctx);
			} else {
				const names = presetStore.getAll().map((p) => p.name).join(", ");
				ctx.ui?.notify?.(names ? `Presets: ${names}` : "No presets configured", "info");
			}
			return;
		}
		presetStore.reload(ctx.cwd);
		const target = presetStore
			.getAll()
			.find((p) => p.name.toLowerCase() === parsed.presetName.toLowerCase());
		if (!target) {
			const msg = `Preset not found: ${parsed.presetName}`;
			view?.showToast(msg);
			ctx.ui?.notify?.(msg, "warning");
			return;
		}
		await applyPresetInPlace(target);
	};

	const executeHandoff = async (rawInput: string, ctx: ExtensionContext) => {
		const trimmed = rawInput.trim();
		const match = parseHandoffTrigger(
			trimmed.startsWith("@handoff") || trimmed.startsWith("/handoff")
				? trimmed
				: `/handoff ${trimmed}`,
		);
		if (!match.matched) return false;
		const sm = ctx.sessionManager as unknown as {
			getSessionFile?: () => string | undefined;
			getSessionId?: () => string | undefined;
			getSessionName?: () => string | undefined;
			getSessionDir?: () => string | undefined;
		};
		const sessionFile = sm?.getSessionFile?.();
		const sessionId = sm?.getSessionId?.() ?? `session-${Date.now()}`;
		const threadName = sm?.getSessionName?.() ?? basename(ctx.cwd || process.cwd());
		const sessionDir =
			sm?.getSessionDir?.() ??
			(sessionFile ? dirname(sessionFile) : join(homedir(), ".pi", "agent", "sessions"));
		try {
			const res = await spawnHandoffSibling({
				sessionFile,
				sessionId,
				threadName,
				cwd: ctx.cwd ?? process.cwd(),
				gitBranch: gitSummary.branch,
				checkpoints: checkpoints.getAll(),
				checkpointId: match.checkpointId,
				userGoal: match.goalText || match.cleanedPrompt || undefined,
				sessionDir,
				spawnSession: herdrBridge.isAvailable()
					? async (opts) => {
							const ws = herdrBridge.resolveCurrentWorkspaceId(herdrSnapshot);
							const spawned = await herdrBridge.spawnSessionInNewTab({
								workspaceId: ws,
								cwd: opts.cwd,
								label: opts.label,
								sessionPath: opts.sessionPath,
								focus: opts.focus,
							});
							return {
								ok: spawned.ok,
								tabId: spawned.tabId,
								paneId: spawned.paneId,
								error: spawned.error,
							};
						}
					: undefined,
			});
			const msg = `Handoff created: ${res.siblingName} (${res.siblingSessionFile})`;
			view?.showToast(msg);
			ctx.ui?.notify?.(msg, "info");
			void refreshThreads(ctx);
			return true;
		} catch (err) {
			const msg = `Handoff failed: ${err instanceof Error ? err.message : String(err)}`;
			view?.showToast(msg);
			ctx.ui?.notify?.(msg, "error");
			return true;
		}
	};

	const buildBtwContextInput = (): BtwContextSnapshotInput => {
		const c = lastCtx;
		let branch: Array<Record<string, unknown>> = [];
		try {
			branch = (c?.sessionManager?.getBranch?.() ?? []) as unknown as Array<Record<string, unknown>>;
		} catch {
			// ignore
		}
		const messages = branch
			.filter((e) => e?.type === "message" && e.message && typeof e.message === "object")
			.map((e) => {
				const m = e.message as { role?: string; content?: unknown };
				return {
					role: m.role ?? "user",
					content: extractPlainMessageText(m.content),
				};
			});
		const sm = c?.sessionManager as unknown as {
			getSessionId?: () => string | undefined;
			getSessionName?: () => string | undefined;
		};
		return {
			sessionId: sm?.getSessionId?.(),
			threadName: sm?.getSessionName?.(),
			cwd: c?.cwd ?? process.cwd(),
			messages,
			checkpoints: checkpoints.getAll(),
		};
	};

	const ensureEmacsIpc = async (ctx: ExtensionContext) => {
		if (!ctx.hasUI) return;
		if (emacsIpc) return;
		const sm = ctx.sessionManager as unknown as {
			getSessionId?: () => string | undefined;
			getSessionName?: () => string | undefined;
		};
		const sessionId = sm?.getSessionId?.() ?? `lazypi-${process.pid}`;
		const kanbanHandler: KanbanRpcHandler = async (method, params = {}) => {
			const opts = { cwd: lastCtx?.cwd ?? process.cwd() };
			const board = loadKanbanBoard(opts);
			switch (method) {
				case "kanban.list":
					return { columns: board.columns, cards: listCards(board, params as Record<string, unknown>) };
				case "kanban.create": {
					const filePath = typeof params.filePath === "string" ? params.filePath : board.files[0] ?? join(opts.cwd, "tasks.org");
					const card = createCard({ filePath, title: String(params.title ?? ""), status: typeof params.status === "string" ? params.status : undefined, priority: typeof params.priority === "string" ? params.priority as "A" | "B" | "C" : undefined, tags: Array.isArray(params.tags) ? params.tags.map(String) : undefined, body: typeof params.body === "string" ? params.body : undefined }, opts);
					emacsIpc?.notifyKanbanChanged({ filePath: card.filePath, cardId: card.id });
					return { card };
				}
				case "kanban.move": {
					const cardId = String(params.cardId ?? params.id ?? "");
					const status = String(params.status ?? params.column ?? "");
					const card = moveCard(cardId, status, opts);
					emacsIpc?.notifyKanbanChanged({ filePath: card.filePath, cardId: card.id });
					return { card };
				}
				case "kanban.update": {
					const cardId = String(params.cardId ?? params.id ?? "");
					const card = updateCard(cardId, params as unknown as Parameters<typeof updateCard>[1], opts);
					emacsIpc?.notifyKanbanChanged({ filePath: card.filePath, cardId: card.id });
					return { card };
				}
			}
		};
		emacsIpc = new EmacsIpcServer({
			sessionId,
			cwd: ctx.cwd ?? process.cwd(),
			threadName: sm?.getSessionName?.(),
			onPromptPayload: async (ev) => {
				await handlePromptSubmit({ text: ev.formattedText, images: [] });
				return { ok: true };
			},
			kanbanHandler,
		});
		try {
			await emacsIpc.start();
		} catch {
			emacsIpc = undefined;
		}
	};
	const threadStorePath = resolveThreadsStorePath();
	let threadStore: PersistedThreadStore = emptyThreadStore();
	const subagentContext = detectSubagentContext();
	let threadTree: ThreadNode[] = [];
	let threadRefreshSeq = 0;
	let herdrSnapshot: HerdrSnapshot | null = null;
	let sharedThreadsLeader: SharedThreadsLeaderInfo = { isLeader: true, siblingPaneCount: 1 };
	let threadPollTimer: ReturnType<typeof setInterval> | undefined;
	let threadStoreWatcher: FSWatcher | undefined;
	let lastAppliedUiSyncAt = 0;
	const consumedPendingPromptIds = new Set<string>();
	let forkTree: ForkTreeNode[] = [];
	let forkRefreshSeq = 0;
	let gitSummary: GitSummary = emptyGitSummary();
	let lastObservedContextTokens: number | undefined;
	let lastObservedContextSessionId: string | undefined;
	let suppressNextContextDropWarning = false;

	const resetObservedContextBaseline = (suppressNext = false, sessionId?: string): void => {
		lastObservedContextTokens = undefined;
		if (sessionId !== undefined) lastObservedContextSessionId = sessionId;
		if (suppressNext) suppressNextContextDropWarning = true;
	};

	const checkHarnessContextCompactionDrop = (ctx: ExtensionContext): void => {
		const sid = ctx.sessionManager?.getSessionId?.();
		if (sid && lastObservedContextSessionId && sid !== lastObservedContextSessionId) {
			lastObservedContextTokens = undefined;
		}
		const curTokens = ctx.getContextUsage?.()?.tokens;
		if (typeof curTokens !== "number" || !Number.isFinite(curTokens) || curTokens <= 0) {
			return;
		}
		if (!suppressNextContextDropWarning && lastObservedContextTokens !== undefined) {
			const drop = detectHarnessCompactionDrop(lastObservedContextTokens, curTokens, {
				provider: ctx.model?.provider,
			});
			if (drop) {
				checkpoints.recordCompaction();
				view?.showToast(drop.message, 8000, drop.level);
				ctx.ui?.notify?.(drop.message, drop.level);
			}
		}
		suppressNextContextDropWarning = false;
		lastObservedContextTokens = curTokens;
		if (sid) lastObservedContextSessionId = sid;
	};

	let pendingTurnGitBaseline:
		| { cwd: string; promise: Promise<TurnGitSnapshot | null> }
		| undefined;
	let activeTurnGitBaseline:
		| {
				checkpointId: string;
				cwd: string;
				promise: Promise<TurnGitSnapshot | null>;
			}
		| undefined;
	let liveTurnDiffInFlight = false;

	const primePendingTurnGitBaseline = (cwd: string | undefined) => {
		if (!cwd) return;
		if (!pendingTurnGitBaseline) {
			pendingTurnGitBaseline = { cwd, promise: captureTurnTreeSnapshot(cwd) };
		}
	};

	const bindTurnGitBaseline = (ckptId: string, cwd: string | undefined) => {
		const targetCwd = cwd ?? pendingTurnGitBaseline?.cwd;
		if (!targetCwd) return;
		if (activeTurnGitBaseline && activeTurnGitBaseline.checkpointId === ckptId) return;
		const promise =
			pendingTurnGitBaseline && pendingTurnGitBaseline.cwd === targetCwd
				? pendingTurnGitBaseline.promise
				: captureTurnTreeSnapshot(targetCwd);
		pendingTurnGitBaseline = undefined;
		activeTurnGitBaseline = { checkpointId: ckptId, cwd: targetCwd, promise };
	};

	const syncLiveTurnDiff = async (cwd: string | undefined) => {
		const baseline = activeTurnGitBaseline;
		if (!baseline || !cwd || liveTurnDiffInFlight) return;
		liveTurnDiffInFlight = true;
		try {
			const pre = await baseline.promise;
			if (!pre) return;
			const turnDiffs = await diffTurnTreeSnapshots(cwd, pre);
			if (turnDiffs.length > 0) {
				checkpoints.applyTurnDiffs(baseline.checkpointId, turnDiffs, cwd);
				view?.onCheckpointsChanged();
				flushStreamRender();
			}
		} catch {
			// ignore
		} finally {
			liveTurnDiffInFlight = false;
		}
	};

	const finalizeTurnGitDiff = async (ctx: ExtensionContext) => {
		const baseline = activeTurnGitBaseline;
		const pending = pendingTurnGitBaseline;
		activeTurnGitBaseline = undefined;
		pendingTurnGitBaseline = undefined;
		const ckpt =
			(baseline ? checkpoints.getById(baseline.checkpointId) : undefined) ??
			checkpoints.getLatest();
		if (!ckpt) return;
		const cwd = baseline?.cwd ?? pending?.cwd ?? ctx.cwd;
		try {
			const snapPromise = baseline?.promise ?? pending?.promise;
			if (snapPromise && cwd) {
				const pre = await snapPromise;
				if (pre) {
					const turnDiffs = await diffTurnTreeSnapshots(cwd, pre);
					if (turnDiffs.length > 0) {
						checkpoints.applyTurnDiffs(ckpt.id, turnDiffs, cwd);
					}
				}
			}
			if (ckpt.diffs.length > 0) {
				const persisted = sanitizePersistedDiffs(ckpt.diffs);
				try {
					pi.appendEntry(CHECKPOINT_DIFF_ENTRY_TYPE, {
						checkpointId: ckpt.id,
						diffs: persisted,
						capturedAt: Date.now(),
					});
				} catch {
					// ignore persistence errors in mock/read-only contexts
				}
				view?.onCheckpointsChanged();
				flushStreamRender();
			}
		} catch {
			// ignore
		}
	};
	let capturedEditor: EditorComponent | undefined;
	let editorContainer: { children: Component[] } | undefined;
	let lastSubmenuCommand = "";
	let autocompleteInstalled = false;
	let editorHookInstalled = false;
	let inputGuardInstalled = false;
	let mainScreenMouseEnabled = false;
	const mouseBridge = new TerminalMouseBridge();

	const isAltScreenTui = (tui: TUI | undefined): boolean =>
		Boolean(tui && (tui as unknown as { mode?: string }).mode === "fullscreen");

	const reapplyMainScreenMouse = () => {
		if (!mainScreenMouseEnabled || !overlayTui || isAltScreenTui(overlayTui)) return;
		try {
			overlayTui.terminal?.write?.(ENABLE_SGR_MOUSE);
		} catch {
			// ignore
		}
	};

	const disableMainScreenMouse = () => {
		if (!mainScreenMouseEnabled) return;
		mainScreenMouseEnabled = false;
		mouseBridge.reset();
		try {
			overlayTui?.terminal?.write?.(DISABLE_SGR_MOUSE);
		} catch {
			// ignore write errors during shutdown
		}
		process.off("exit", disableMainScreenMouse);
		process.off("SIGCONT", reapplyMainScreenMouse);
	};

	const enableMainScreenMouse = () => {
		if (mainScreenMouseEnabled || !overlayTui || isAltScreenTui(overlayTui)) return;
		if (typeof overlayTui.terminal?.write !== "function") return;
		try {
			overlayTui.terminal.write(ENABLE_SGR_MOUSE);
			mainScreenMouseEnabled = true;
			process.off("exit", disableMainScreenMouse);
			process.on("exit", disableMainScreenMouse);
			process.off("SIGCONT", reapplyMainScreenMouse);
			process.on("SIGCONT", reapplyMainScreenMouse);
		} catch {
			// ignore
		}
	};

	const dispatchMainScreenMouseEvent = (event: TuiMouseEvent): boolean => {
		if (!overlayTui || !view) return false;
		const tuiAny = overlayTui as unknown as {
			renderedOverlayLayouts?: Array<{
				entry: { component: Component; hidden?: boolean };
				row: number;
				col: number;
				width: number;
				height: number;
			}>;
		};
		const layouts = tuiAny.renderedOverlayLayouts;
		if (Array.isArray(layouts)) {
			for (let i = layouts.length - 1; i >= 0; i--) {
				const layout = layouts[i];
				if (!layout?.entry || layout.entry.hidden) continue;
				if (
					event.screenX < layout.col ||
					event.screenX >= layout.col + layout.width ||
					event.screenY < layout.row ||
					event.screenY >= layout.row + layout.height
				) {
					continue;
				}
				const localEvent: TuiMouseEvent = {
					...event,
					x: event.screenX - layout.col,
					y: event.screenY - layout.row,
					width: layout.width,
					height: layout.height,
				};
				const res = layout.entry.component.handleMouse?.(localEvent);
				if (res) {
					return Boolean(res.render ?? (res.focus || event.type === "click" || event.type === "drag" || event.type === "wheel"));
				}
				return false;
			}
		}
		const res = view.handleMouse(event);
		return Boolean(res?.render);
	};

	const resolveEditorContainer = (): { children: Component[] } | undefined => {
		if (editorContainer) return editorContainer;
		if (!overlayTui || !capturedEditor) return undefined;
		editorContainer = findParentContainer(overlayTui, capturedEditor);
		return editorContainer;
	};

	const getActiveSubmenu = (): { component: Component; title: string } | undefined => {
		if (askUser.isBlocked() && hasOtherVisibleOverlay()) return undefined;
		const container = resolveEditorContainer();
		if (!container) return undefined;
		const active = container.children.find((c) => c !== capturedEditor);
		if (!active) return undefined;
		return {
			component: active,
			title: inferSubmenuTitle(active, lastSubmenuCommand),
		};
	};

	const hasOtherVisibleOverlay = (): boolean => {
		if (!overlayTui) return false;
		const tuiAny = overlayTui as unknown as {
			overlayStack?: Array<{ component: unknown; hidden?: boolean }>;
		};
		const stack = tuiAny.overlayStack;
		if (!Array.isArray(stack)) return false;
		return stack.some((entry) => entry.component !== view && !entry.hidden);
	};

	let lastDockedOverlayHeight = 0;
	let dockSyncScheduled = false;

	const measureBottomOverlayHeight = (): number => {
		if (!overlayTui || !hasOtherVisibleOverlay()) return 0;
		const termHeight = overlayTui.terminal?.rows ?? 0;
		if (termHeight <= 0) return 0;
		const tuiAny = overlayTui as unknown as {
			renderedOverlayLayouts?: Array<{
				entry: { component: unknown; hidden?: boolean };
				row: number;
				col: number;
				width: number;
				height: number;
			}>;
		};
		const layouts = tuiAny.renderedOverlayLayouts;
		if (!Array.isArray(layouts)) return 0;
		let reserved = 0;
		for (const layout of layouts) {
			if (!layout?.entry || layout.entry.component === view || layout.entry.hidden) continue;
			if (layout.height <= 0 || layout.height >= termHeight) continue;
			// Bottom-anchored overlays (e.g. rpiv-ask-user-question) sit flush at the bottom edge
			if (layout.row + layout.height >= termHeight - 1) {
				reserved = Math.max(reserved, layout.height);
			}
		}
		return reserved;
	};

	const getBottomOverlayHeight = (): number => {
		const otherOverlay = hasOtherVisibleOverlay();
		const height = otherOverlay ? measureBottomOverlayHeight() : 0;
		lastDockedOverlayHeight = height;
		if ((otherOverlay || height > 0) && !dockSyncScheduled) {
			dockSyncScheduled = true;
			queueMicrotask(() => {
				dockSyncScheduled = false;
				const nextHeight = measureBottomOverlayHeight();
				if (nextHeight !== lastDockedOverlayHeight) {
					overlayTui?.requestRender();
				}
			});
		}
		return height;
	};
	let mountTimer: ReturnType<typeof setTimeout> | undefined;
	let gitRefreshTimer: ReturnType<typeof setTimeout> | undefined;
	let gitRefreshSeq = 0;
	let streamRenderTimer: ReturnType<typeof setTimeout> | undefined;
	let lastStreamRenderAt = 0;

	const getBranchEntries = (ctx?: ExtensionContext): Array<Record<string, unknown>> => {
		try {
			return ((ctx ?? lastCtx)?.sessionManager?.getBranch?.() ?? []) as unknown as Array<
				Record<string, unknown>
			>;
		} catch {
			return [];
		}
	};

	const findNewBashExecutionEntry = (
		ctx: ExtensionContext | undefined,
		branchLenBefore: number,
		command: string,
	): { entryId?: string; message: Record<string, unknown> } | undefined => {
		const branch = getBranchEntries(ctx);
		const start = Math.max(0, Math.min(branchLenBefore, branch.length));
		let fallback: { entryId?: string; message: Record<string, unknown> } | undefined;
		for (let i = branch.length - 1; i >= start; i--) {
			const raw = branch[i];
			if (!raw || raw.type !== "message" || !raw.message || typeof raw.message !== "object") {
				continue;
			}
			const msg = raw.message as Record<string, unknown>;
			if (msg.role !== "bashExecution") continue;
			const hit = {
				entryId: typeof raw.id === "string" ? raw.id : undefined,
				message: msg,
			};
			if (msg.command === command) return hit;
			if (!fallback) fallback = hit;
		}
		return fallback;
	};

	const isActiveUserBash = (run: ActiveUserBashState): boolean => activeUserBash === run;

	const clearActiveUserBashTimer = () => {
		if (activeUserBash?.pollTimer) {
			clearInterval(activeUserBash.pollTimer);
			activeUserBash.pollTimer = undefined;
		}
	};

	const syncActiveUserBashComponent = (run: ActiveUserBashState): boolean => {
		if (!run.component && overlayTui) {
			const comps = collectBashExecutionComponents(overlayTui);
			for (let i = comps.length - 1; i >= 0; i--) {
				const c = comps[i]!;
				if (run.existingComponents.has(c)) continue;
				if (c.command === run.command) {
					run.component = c;
					break;
				}
			}
		}
		if (!run.component) return false;
		const nextOut = run.component.outputLines.join("\n");
		if (nextOut !== run.lastOutput) {
			run.lastOutput = nextOut;
			checkpoints.onUserBashUpdate(nextOut);
			scheduleStreamRender();
		}
		return run.component.status !== "running";
	};

	const finishUserBash = (
		ctx?: ExtensionContext,
		override?: { errorMessage?: string; cancelled?: boolean },
	) => {
		const run = activeUserBash;
		if (!run) return;
		clearActiveUserBashTimer();
		syncActiveUserBashComponent(run);
		activeUserBash = undefined;

		const targetCtx = ctx ?? lastCtx;
		const entryHit = findNewBashExecutionEntry(targetCtx, run.branchLenBefore, run.command);
		const msg = entryHit?.message;
		const comp = run.component;

		const output =
			typeof msg?.output === "string"
				? msg.output
				: comp
					? comp.outputLines.join("\n")
					: run.lastOutput || undefined;
		const exitCode =
			typeof msg?.exitCode === "number"
				? msg.exitCode
				: typeof comp?.exitCode === "number"
					? comp.exitCode
					: undefined;
		const cancelled =
			override?.cancelled === true ||
			msg?.cancelled === true ||
			comp?.status === "cancelled";
		const truncated =
			msg?.truncated === true || comp?.truncationResult?.truncated === true;
		const fullOutputPath =
			typeof msg?.fullOutputPath === "string"
				? msg.fullOutputPath
				: comp?.fullOutputPath;
		const fullOutputError =
			typeof msg?.fullOutputError === "string"
				? msg.fullOutputError
				: comp?.fullOutputError;
		const errorMessage =
			override?.errorMessage ??
			(comp?.status === "error" && exitCode === undefined ? "Bash command failed" : undefined);

		const ckpt = checkpoints.onUserBashEnd({
			output,
			exitCode,
			cancelled,
			truncated,
			fullOutputPath,
			fullOutputError,
			errorMessage,
			entryId: entryHit?.entryId,
		});

		flushStreamRender();
		updateZenStatusBar(targetCtx);

		const g = getGlyphs();
		const label = summarizeBashCommandForToast(run.command, run.excludeFromContext);
		const dur = formatDurationCompact(ckpt?.userBash?.durationMs ?? Date.now() - run.startedAt);
		if (cancelled) {
			view?.showToast(`${g.cross} Cancelled ${label}`);
		} else if (ckpt?.userBash?.status === "error") {
			const codeSuffix = exitCode !== undefined ? ` (exit ${exitCode})` : " (failed)";
			view?.showToast(`${g.cross} ${label}${codeSuffix}`);
		} else {
			view?.showToast(`${g.check} ${label}${dur ? ` (${dur})` : ""}`);
		}

		if (targetCtx) {
			void refreshAll(targetCtx);
		}
	};

	const beginUserBash = (
		command: string,
		excludeFromContext: boolean,
		ctx: ExtensionContext | undefined,
		fromPromptSubmit: boolean,
	): ActiveUserBashState => {
		clearActiveUserBashTimer();
		const existingComponents = new Set<PiBashExecutionComponentLike>(
			overlayTui ? collectBashExecutionComponents(overlayTui) : [],
		);
		const branchLenBefore = getBranchEntries(ctx).length;
		checkpoints.onUserBashStart(command, excludeFromContext);
		view?.onNewTurnStarted();

		const run: ActiveUserBashState = {
			command,
			excludeFromContext,
			startedAt: Date.now(),
			branchLenBefore,
			existingComponents,
			lastOutput: "",
			fromPromptSubmit,
		};
		activeUserBash = run;

		run.pollTimer = setInterval(() => {
			if (activeUserBash !== run) return;
			const compDone = syncActiveUserBashComponent(run);
			if (!run.fromPromptSubmit) {
				const entryHit = findNewBashExecutionEntry(ctx, run.branchLenBefore, run.command);
				if (compDone || entryHit) {
					finishUserBash(ctx);
				}
			}
		}, 60);
		run.pollTimer.unref?.();

		const label = summarizeBashCommandForToast(command, excludeFromContext);
		view?.showToast(`Running ${label}…`, 2500);
		flushStreamRender();
		updateZenStatusBar(ctx);
		return run;
	};

	const flushStreamRender = () => {
		if (streamRenderTimer) {
			clearTimeout(streamRenderTimer);
			streamRenderTimer = undefined;
		}
		lastStreamRenderAt = Date.now();
		view?.onCheckpointsChanged();
	};

	const scheduleStreamRender = () => {
		const now = Date.now();
		const elapsed = now - lastStreamRenderAt;
		// Render immediately on first token or if >=33ms (~30fps) since last frame
		if (elapsed >= 33) {
			flushStreamRender();
			return;
		}
		if (!streamRenderTimer) {
			streamRenderTimer = setTimeout(() => {
				streamRenderTimer = undefined;
				lastStreamRenderAt = Date.now();
				view?.onCheckpointsChanged();
			}, 33 - elapsed);
		}
	};

	const refreshGitNow = async (ctx?: ExtensionContext) => {
		const target = ctx ?? lastCtx;
		if (!target) return;
		if (gitRefreshTimer) {
			clearTimeout(gitRefreshTimer);
			gitRefreshTimer = undefined;
		}
		const seq = ++gitRefreshSeq;
		const nextGit = await readGitSummary(target.cwd);
		if (seq !== gitRefreshSeq) return;
		gitSummary = nextGit;
		overlayTui?.requestRender();
	};

	const scheduleGitRefresh = (ctx?: ExtensionContext, delayMs = 200) => {
		if (gitRefreshTimer) clearTimeout(gitRefreshTimer);
		gitRefreshTimer = setTimeout(() => {
			gitRefreshTimer = undefined;
			void refreshGitNow(ctx);
		}, delayMs);
	};

	const persistConfig = (patch: Partial<PersistedLazyPiConfig>) => {
		config = { ...config, ...patch };
		saveLazyPiConfig(config);
	};

	const appendUiEntry = (entry: SessionUiStateEntry) => {
		try {
			pi.appendEntry(UI_ENTRY_TYPE, entry);
		} catch {
			// ignore before session is active
		}
	};

	const presetStore = new SubagentPresetStore({ cwd: process.cwd(), lazy: true });
	let pendingPresetsModalArg: string | undefined;

	const getAvailablePresetModels = () => {
		if (!lastCtx) return [];
		try {
			const avail = lastCtx.modelRegistry.getAvailable();
			const list = avail.length > 0 ? avail : lastCtx.modelRegistry.getAll();
			return list.map((m) =>
				toPresetModelOption(m as unknown as Parameters<typeof toPresetModelOption>[0]),
			);
		} catch {
			return [];
		}
	};

	const fuzzyEngine = new FuzzyCommandEngine({
		getCommands: () =>
			pi.getCommands().map((c) => ({
				name: c.name,
				description: c.description,
				source: c.source,
			})),
		getModels: () => {
			if (!lastCtx) return [];
			try {
				const avail = lastCtx.modelRegistry.getAvailable();
				const list = avail.length > 0 ? avail : lastCtx.modelRegistry.getAll();
				return list.map((m) => ({
					provider: m.provider,
					id: m.id,
					name: m.name,
				}));
			} catch {
				return [];
			}
		},
		getCheckpoints: () => checkpoints.getAll(),
		getPresets: () => presetStore.getAll(),
		getSkills: () => extensions.getSkills(),
		getThreads: () => threadTree,
		getAutoRecallThread: () => Boolean(config.autoRecallThread),
		getCwd: () => lastCtx?.cwd ?? process.cwd(),
		onSuggestionsUpdated: () => {
			view?.refreshPromptSuggestions();
		},
	});

	const updateZenStatusBar = (ctx?: ExtensionContext) => {
		const target = ctx ?? lastCtx;
		if (!target || !target.hasUI) return;
		target.ui.setStatus(
			"lazypi",
			lazyPiEnabled ? undefined : "LazyPi off (Alt+L / /lazypi on)",
		);
	};

	const refreshForks = async (ctx?: ExtensionContext) => {
		const target = ctx ?? lastCtx;
		if (!target) return;
		const seq = ++forkRefreshSeq;
		const sm = target.sessionManager as unknown as {
			getSessionDir?: () => string;
			getSessionFile?: () => string | undefined;
			getSessionId?: () => string;
			getSessionName?: () => string | undefined;
		};
		const nextTree = await listForkTreeForSession({
			cwd: target.cwd,
			sessionDir: sm?.getSessionDir?.(),
			currentSessionFile: sm?.getSessionFile?.(),
			currentSessionId: sm?.getSessionId?.(),
			currentSessionName: sm?.getSessionName?.(),
		});
		if (seq === forkRefreshSeq) {
			forkTree = nextTree;
			overlayTui?.requestRender();
		}
	};

	const stopThreadPolling = () => {
		if (threadPollTimer) {
			clearInterval(threadPollTimer);
			threadPollTimer = undefined;
		}
		if (threadStoreWatcher) {
			try {
				threadStoreWatcher.close();
			} catch {
				// ignore close failure
			}
			threadStoreWatcher = undefined;
		}
	};

	const persistThreadUiHandoff = (
		targetSessionPath?: string,
		opts?: {
			targetPaneId?: string;
			preserveTargetZen?: boolean;
			activeFocus?: ThreadUiSyncState["activeFocus"];
			sourceAction?: ThreadUiSyncState["sourceAction"];
			threadFilter?: ThreadUiSyncState["threadFilter"];
			zenMode?: boolean;
		},
	) => {
		if (!view) return;
		threadStore = loadThreadStore(threadStorePath);
		const base = view.exportThreadUiSync(targetSessionPath);
		const handedOffAt = Math.max(Date.now(), lastAppliedUiSyncAt + 1);
		const sync: ThreadUiSyncState = {
			...base,
			targetPaneId: opts?.targetPaneId,
			...(opts?.activeFocus ? { activeFocus: opts.activeFocus } : {}),
			...(opts?.sourceAction ? { sourceAction: opts.sourceAction } : {}),
			...(opts?.threadFilter ? { threadFilter: opts.threadFilter } : {}),
			zenMode: opts?.preserveTargetZen ? undefined : (opts?.zenMode ?? base.zenMode),
			handedOffAt,
		};
		lastAppliedUiSyncAt = handedOffAt;
		writeThreadUiSync(threadStore, sync, threadStorePath);
	};

	const persistSharedThreadState = () => {
		if (!view) return;
		threadStore = loadThreadStore(threadStorePath);
		const base = view.exportThreadUiSync(undefined);
		const handedOffAt = Math.max(Date.now(), lastAppliedUiSyncAt + 1);
		const sync: ThreadUiSyncState = {
			threadFilter: base.threadFilter,
			collapsedPaths: base.collapsedPaths,
			sidebarWidthRatio: base.sidebarWidthRatio,
			threadsWidthRatio: base.threadsWidthRatio,
			handedOffAt,
		};
		lastAppliedUiSyncAt = handedOffAt;
		writeThreadUiSync(threadStore, sync, threadStorePath);
	};

	const deliverPendingPromptIfTargeted = (ctx?: ExtensionContext) => {
		const target = ctx ?? lastCtx;
		const sm = target?.sessionManager as unknown as {
			getSessionFile?: () => string | undefined;
		} | undefined;
		const curFile = sm?.getSessionFile?.();
		if (!curFile) return;
		const pending = consumePendingThreadPrompt(curFile, threadStorePath);
		if (!pending || consumedPendingPromptIds.has(pending.id)) return;
		consumedPendingPromptIds.add(pending.id);
		if (consumedPendingPromptIds.size > 64) {
			const first = consumedPendingPromptIds.values().next().value;
			if (first) consumedPendingPromptIds.delete(first);
		}
		void handlePromptSubmit({ text: pending.text, mode: pending.mode });
	};

	const syncUiFromThreadStore = (ctx?: ExtensionContext, triggerRefresh = false) => {
		const target = ctx ?? lastCtx;
		deliverPendingPromptIfTargeted(target);
		if (!view) return;
		const sync = readThreadUiSync(threadStorePath);
		if (!sync || sync.handedOffAt <= lastAppliedUiSyncAt) return;
		lastAppliedUiSyncAt = sync.handedOffAt;
		const sm = target?.sessionManager as unknown as {
			getSessionFile?: () => string | undefined;
		} | undefined;
		const curFile = sm?.getSessionFile?.();
		const targetedHere = view.applyThreadUiSync(sync, curFile, process.env.HERDR_PANE_ID);
		if (targetedHere && typeof sync.zenMode === "boolean" && sync.zenMode !== zenMode) {
			zenMode = sync.zenMode;
			view.setZenMode(zenMode);
		}
		if (targetedHere && triggerRefresh) {
			void refreshThreads(target);
		}
	};

	const refreshThreads = async (ctx?: ExtensionContext) => {
		const target = ctx ?? lastCtx;
		if (!target) return;
		const seq = ++threadRefreshSeq;
		threadStore = loadThreadStore(threadStorePath);
		if (herdrBridge.isAvailable()) {
			try {
				herdrSnapshot = await herdrBridge.getSnapshot();
			} catch {
				herdrSnapshot = null;
			}
		} else {
			herdrSnapshot = null;
		}
		const sm = target.sessionManager as unknown as {
			getSessionDir?: () => string;
			getSessionFile?: () => string | undefined;
			getSessionId?: () => string;
			getSessionName?: () => string | undefined;
			getBranch?: () => Array<Record<string, unknown>>;
		};
		let branchEntries: Array<Record<string, unknown>> = [];
		try {
			branchEntries = sm?.getBranch?.() ?? [];
		} catch {
			branchEntries = [];
		}
		const nextTree = await listWorkspaceThreadTree({
			cwd: target.cwd,
			sessionDir: sm?.getSessionDir?.(),
			currentSessionFile: sm?.getSessionFile?.(),
			currentSessionId: sm?.getSessionId?.(),
			currentSessionName: sm?.getSessionName?.(),
			currentBranchEntries: branchEntries,
			currentStreaming: isStreaming,
			currentBlocked: askUser.isBlocked(),
			currentPaneId: process.env.HERDR_PANE_ID,
			herdrSnapshot,
			persisted: threadStore,
		});
		if (seq === threadRefreshSeq) {
			threadTree = nextTree;
			sharedThreadsLeader = resolveSharedThreadsLeader(
				herdrSnapshot,
				process.env.HERDR_PANE_ID,
				nextTree,
			);
			syncUiFromThreadStore(target, false);
			overlayTui?.requestRender();
		}
	};

	const startThreadPolling = () => {
		if (!overlayMounted || !lazyPiEnabled || !herdrBridge.isAvailable()) return;
		if (!threadPollTimer) {
			threadPollTimer = setInterval(() => {
				if (!overlayMounted || !lazyPiEnabled) {
					stopThreadPolling();
					return;
				}
				void refreshThreads();
			}, 2500);
			threadPollTimer.unref?.();
		}
		if (!threadStoreWatcher) {
			try {
				const storeDir = dirname(threadStorePath);
				const storeFile = basename(threadStorePath);
				if (existsSync(storeDir)) {
					threadStoreWatcher = watch(storeDir, (_eventType, filename) => {
						if (filename && String(filename) !== storeFile) return;
						syncUiFromThreadStore(undefined, true);
					});
					(threadStoreWatcher as unknown as { unref?: () => void }).unref?.();
				}
			} catch {
				// ignore fs.watch unsupported errors; polling handles fallback
			}
		}
	};

	const activateThread = async (node: ThreadNode, ctx?: ExtensionContext) => {
		const target = ctx ?? lastCtx;
		const wfTarget = parseWorkflowThreadSessionPath(node.sessionPath);
		if (wfTarget) {
			if (wfTarget.kind === "node" && node.paneId && herdrBridge.isAvailable()) {
				const focused = await herdrBridge.focusThreadPane(
					node.paneId,
					node.workspaceId,
					node.tabId,
				);
				if (focused) {
					view?.showToast(`Focused Herdr pane for ${node.name}`);
					return;
				}
			}
			syncWorkflowsModal();
			if (wfTarget.kind === "loop") {
				view?.taskboardHub.openWorkflows("loops");
				view?.taskboardHub.workflowsModal.focusLoop(wfTarget.loopId, true);
			} else {
				view?.taskboardHub.openWorkflows("runs");
				view?.taskboardHub.workflowsModal.focusRun(
					wfTarget.runId,
					wfTarget.kind === "node" ? wfTarget.nodeId : undefined,
					wfTarget.kind === "node",
				);
			}
			overlayTui?.requestRender();
			return;
		}
		if (node.isCurrent) {
			view?.showToast("Already on current thread");
			return;
		}
		if (herdrBridge.isAvailable()) {
			if (node.paneId) {
				persistThreadUiHandoff(node.sessionPath, {
					targetPaneId: node.paneId,
					preserveTargetZen: node.kind === "subagent",
					activeFocus: "output",
					sourceAction: "activate",
				});
				const focused = await herdrBridge.focusThreadPane(
					node.paneId,
					node.workspaceId,
					node.tabId,
				);
				if (focused) {
					view?.focusPane("output");
				} else {
					view?.showToast(`Could not focus Herdr pane for "${node.name}"`);
				}
				return;
			}
			if (node.isSynthetic || !node.sessionPath) {
				view?.showToast("Subagent has no saved session file to reopen");
				return;
			}
			persistThreadUiHandoff(node.sessionPath, { activeFocus: "output", sourceAction: "activate" });
			const workspaceId = herdrBridge.resolveCurrentWorkspaceId(herdrSnapshot);
			const targetCwd = node.worktreePath || node.cwd || target?.cwd || process.cwd();
			const spawned = await herdrBridge.spawnSessionInNewWorkspace({
				workspaceId,
				cwd: targetCwd,
				label: node.name,
				sessionPath: node.sessionPath,
				focus: true,
			});
			if (spawned.ok) {
				view?.focusPane("output");
				view?.showToast(`Reopened "${node.name}" in Herdr`);
				void refreshThreads(target);
			} else {
				view?.showToast(`Reopen failed: ${spawned.error ?? "unknown error"}`);
			}
			return;
		}
		if (node.isSynthetic || !node.sessionPath) {
			view?.showToast("Subagent has no saved session file");
			return;
		}
		pendingSwitchSessionPath = node.sessionPath;
		if (capturedEditor?.onSubmit) {
			capturedEditor.onSubmit("/lazypi switch-pending");
			return;
		}
		pi.sendUserMessage("/lazypi switch-pending", { expandPromptTemplates: true });
	};

	const submitPromptToThread = async (
		node: ThreadNode,
		event: PromptSubmitEvent,
		ctx?: ExtensionContext,
	) => {
		const target = ctx ?? lastCtx;
		if (node.isCurrent) {
			void handlePromptSubmit(event);
			return;
		}
		if (node.isSynthetic || !node.sessionPath) {
			view?.showToast("Subagent has no saved session file");
			return;
		}
		threadStore = loadThreadStore(threadStorePath);
		if (node.resolved) {
			markThreadUnresolved(threadStore, node.sessionPath, threadStorePath);
		}
		const promptId = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
		writePendingThreadPrompt(
			threadStore,
			{
				id: promptId,
				targetSessionPath: node.sessionPath,
				text: event.text,
				mode: event.mode,
				createdAt: Date.now(),
			},
			threadStorePath,
		);
		persistThreadUiHandoff(node.sessionPath, {
			targetPaneId: node.paneId,
			activeFocus: "output",
			sourceAction: "activate",
		});

		if (herdrBridge.isAvailable()) {
			if (node.paneId) {
				const focused = await herdrBridge.focusThreadPane(
					node.paneId,
					node.workspaceId,
					node.tabId,
				);
				if (!focused) {
					view?.showToast(`Could not focus "${node.name}" to deliver prompt`);
				}
				return;
			}
			const workspaceId = herdrBridge.resolveCurrentWorkspaceId(herdrSnapshot);
			const targetCwd = node.worktreePath || node.cwd || target?.cwd || process.cwd();
			const spawned = await herdrBridge.spawnSessionInNewWorkspace({
				workspaceId,
				cwd: targetCwd,
				label: node.name,
				sessionPath: node.sessionPath,
				focus: true,
			});
			if (spawned.ok) {
				view?.showToast(`Sending prompt to "${node.name}"…`);
				void refreshThreads(target);
			} else {
				view?.showToast(`Failed to open "${node.name}": ${spawned.error ?? "unknown error"}`);
			}
			return;
		}

		// Standalone fallback outside Herdr: switch to target session (which will consume pendingPrompt on mount)
		pendingSwitchSessionPath = node.sessionPath;
		if (capturedEditor?.onSubmit) {
			capturedEditor.onSubmit("/lazypi switch-pending");
			return;
		}
		pi.sendUserMessage("/lazypi switch-pending", { expandPromptTemplates: true });
	};

	const resolveThread = async (node: ThreadNode) => {
		const wfTarget = parseWorkflowThreadSessionPath(node.sessionPath);
		if (wfTarget) {
			if (wfTarget.kind === "loop") {
				workflowRuntime.dismissLoop(wfTarget.loopId);
			} else {
				workflowRuntime.dismissRun(wfTarget.runId);
			}
			syncWorkflowsModal();
			view?.showToast(`Dismissed ${node.name}`);
			overlayTui?.requestRender();
			return;
		}
		threadStore = loadThreadStore(threadStorePath);
		markThreadResolved(
			threadStore,
			node.sessionPath,
			{
				name: node.name,
				kind: node.kind,
				parentSessionPath: node.parentSessionPath,
				worktreeBranch: node.worktreeBranch,
				worktreePath: node.worktreePath,
				summary: node.summary,
			},
			threadStorePath,
		);
		let parked = false;
		if (
			node.paneId &&
			!node.isCurrent &&
			node.status !== "working" &&
			node.status !== "blocked" &&
			herdrBridge.isAvailable()
		) {
			parked = await herdrBridge.closePane(node.paneId);
		}
		view?.showToast(
			parked
				? `Resolved & parked "${node.name}" (H for history)`
				: `Resolved "${node.name}" (H for history)`,
		);
		void refreshThreads();
	};

	const unresolveThread = async (node: ThreadNode) => {
		threadStore = loadThreadStore(threadStorePath);
		markThreadUnresolved(threadStore, node.sessionPath, threadStorePath);
		view?.showToast(`Restored "${node.name}"`);
		await activateThread({ ...node, resolved: false });
		void refreshThreads();
	};

	const bulkResolveThreads = async (parentSessionPath: string) => {
		const targets = getBulkResolvableChildThreads(threadTree, parentSessionPath);
		if (targets.length === 0) {
			view?.showToast("No completed child threads to resolve");
			return;
		}
		threadStore = loadThreadStore(threadStorePath);
		let parkedCount = 0;
		for (const child of targets) {
			markThreadResolved(
				threadStore,
				child.sessionPath,
				{
					name: child.name,
					kind: child.kind,
					parentSessionPath: child.parentSessionPath,
					worktreeBranch: child.worktreeBranch,
					worktreePath: child.worktreePath,
					summary: child.summary,
				},
				threadStorePath,
			);
			if (child.paneId && !child.isCurrent && herdrBridge.isAvailable()) {
				if (await herdrBridge.closePane(child.paneId)) parkedCount++;
			}
		}
		const suffix = parkedCount > 0 ? ` (${parkedCount} parked)` : "";
		view?.showToast(
			`Resolved ${targets.length} completed child thread${targets.length === 1 ? "" : "s"}${suffix} — H for history`,
		);
		void refreshThreads();
	};

	const executeParallelForkInHerdr = async (
		ctx: ExtensionContext,
		checkpointId: string,
		entryId: string,
		name: string,
		worktree: boolean,
	) => {
		const sm = ctx.sessionManager as unknown as {
			getSessionDir?: () => string;
			getSessionFile?: () => string | undefined;
		};
		const sourceSessionFile = sm?.getSessionFile?.();
		const sessionDir = sm?.getSessionDir?.();
		if (!sourceSessionFile) {
			view?.showToast("Current session is not persisted on disk yet");
			return;
		}
		threadStore = loadThreadStore(threadStorePath);
		const workspaceId = herdrBridge.resolveCurrentWorkspaceId(herdrSnapshot);

		if (worktree) {
			const branch = slugifyBranchName(name || checkpointId);
			view?.showToast(`Creating worktree "${branch}"…`);
			const wt = await herdrBridge.createWorktree({
				workspaceId,
				cwd: ctx.cwd,
				branch,
				label: name,
				focus: false,
			});
			if (!wt.ok || !wt.worktreePath) {
				view?.showToast(`Worktree fork failed: ${wt.error ?? "no worktree path"}`);
				return;
			}
			const created = createParallelForkSession({
				sourceSessionFile,
				entryId,
				name,
				targetCwd: wt.worktreePath,
				sessionDir,
				sourceCheckpointId: checkpointId,
				worktreeBranch: branch,
				worktreePath: wt.worktreePath,
				store: threadStore,
				storePath: threadStorePath,
			});
			if (!created.ok || !created.sessionPath) {
				view?.showToast(`Worktree fork failed: ${created.error ?? "could not create session"}`);
				return;
			}
			let launched = false;
			if (wt.paneId) {
				launched = await herdrBridge.sendTextToPane(
					wt.paneId,
					`pi --session ${shellQuoteSessionPath(created.sessionPath)}`,
					true,
				);
			} else {
				const spawned = await herdrBridge.spawnSessionInNewTab({
					workspaceId: wt.workspaceId ?? workspaceId,
					cwd: wt.worktreePath,
					label: created.name,
					sessionPath: created.sessionPath,
					focus: false,
				});
				launched = spawned.ok;
			}
			view?.showToast(
				launched
					? `Worktree fork "${created.name}" [${branch}] started`
					: `Worktree fork "${created.name}" saved (pane launch failed)`,
			);
			void refreshThreads(ctx);
			void refreshForks(ctx);
			return;
		}

		const created = createParallelForkSession({
			sourceSessionFile,
			entryId,
			name,
			targetCwd: ctx.cwd,
			sessionDir,
			sourceCheckpointId: checkpointId,
			store: threadStore,
			storePath: threadStorePath,
		});
		if (!created.ok || !created.sessionPath) {
			view?.showToast(`Parallel fork failed: ${created.error ?? "could not create session"}`);
			return;
		}
		const spawned = await herdrBridge.spawnSessionInNewWorkspace({
			workspaceId,
			cwd: ctx.cwd,
			label: created.name,
			sessionPath: created.sessionPath,
			focus: false,
		});
		if (spawned.ok) {
			view?.showToast(`Parallel fork "${created.name}" started in Herdr`);
		} else {
			view?.showToast(`Fork saved, but Herdr tab failed: ${spawned.error ?? "unknown error"}`);
		}
		void refreshThreads(ctx);
		void refreshForks(ctx);
	};

	const executeCreateFreshThread = async (
		ctx: ExtensionContext,
		name: string,
		worktree: boolean,
		rawBaseDir?: string,
	) => {
		const resolvedBase = resolveBaseDirectory(rawBaseDir, ctx.cwd);
		if (!resolvedBase.ok) {
			view?.showToast(resolvedBase.error ?? `Invalid base directory: ${rawBaseDir}`);
			return;
		}
		const baseDir = resolvedBase.path;
		const sm = ctx.sessionManager as unknown as {
			getSessionDir?: () => string;
		};
		const sameCwd = baseDir === ctx.cwd;
		const sessionDir = sameCwd ? sm?.getSessionDir?.() : undefined;
		threadStore = loadThreadStore(threadStorePath);

		if (herdrBridge.isAvailable()) {
			const workspaceId = herdrBridge.resolveCurrentWorkspaceId(herdrSnapshot);
			if (worktree) {
				const branch = slugifyBranchName(name, "thread");
				view?.showToast(`Creating worktree "${branch}"…`);
				const wt = await herdrBridge.createWorktree({
					workspaceId,
					cwd: baseDir,
					branch,
					label: name,
					focus: true,
				});
				if (!wt.ok || !wt.worktreePath) {
					view?.showToast(`New worktree thread failed: ${wt.error ?? "no worktree path"}`);
					return;
				}
				const created = createFreshThreadSession({
					name,
					targetCwd: wt.worktreePath,
					sessionDir,
					worktreeBranch: branch,
					worktreePath: wt.worktreePath,
					store: threadStore,
					storePath: threadStorePath,
				});
				if (!created.ok || !created.sessionPath) {
					view?.showToast(`New worktree thread failed: ${created.error ?? "could not create session"}`);
					return;
				}
				persistThreadUiHandoff(created.sessionPath, { activeFocus: "output", sourceAction: "activate" });
				let launched = false;
				if (wt.paneId) {
					launched = await herdrBridge.sendTextToPane(
						wt.paneId,
						`pi --session ${shellQuoteSessionPath(created.sessionPath)}`,
						true,
					);
				} else {
					const spawned = await herdrBridge.spawnSessionInNewWorkspace({
						workspaceId: wt.workspaceId ?? workspaceId,
						cwd: wt.worktreePath,
						label: created.name,
						sessionPath: created.sessionPath,
						focus: true,
					});
					launched = spawned.ok;
				}
				view?.showToast(
					launched
						? `New worktree thread "${created.name}" [${branch}] started`
						: `Worktree thread "${created.name}" saved (pane launch failed)`,
				);
				void refreshThreads(ctx);
				void refreshForks(ctx);
				return;
			}

			const created = createFreshThreadSession({
				name,
				targetCwd: baseDir,
				sessionDir,
				store: threadStore,
				storePath: threadStorePath,
			});
			if (!created.ok || !created.sessionPath) {
				view?.showToast(`New thread failed: ${created.error ?? "could not create session"}`);
				return;
			}
			persistThreadUiHandoff(created.sessionPath, { activeFocus: "output", sourceAction: "activate" });
			const spawned = await herdrBridge.spawnSessionInNewWorkspace({
				workspaceId,
				cwd: baseDir,
				label: created.name,
				sessionPath: created.sessionPath,
				focus: true,
			});
			if (spawned.ok) {
				view?.showToast(`New thread "${created.name}" started in Herdr`);
			} else {
				view?.showToast(`Thread saved, but Herdr tab failed: ${spawned.error ?? "unknown error"}`);
			}
			void refreshThreads(ctx);
			void refreshForks(ctx);
			return;
		}

		// Standalone fallback outside Herdr: create fresh session and switch to it
		if (worktree) {
			view?.showToast("Worktree parallel threads require Herdr (creating regular fresh thread)");
		}
		const created = createFreshThreadSession({
			name,
			targetCwd: baseDir,
			sessionDir,
			store: threadStore,
			storePath: threadStorePath,
		});
		if (!created.ok || !created.sessionPath) {
			if (capturedEditor?.onSubmit) {
				capturedEditor.onSubmit("/new");
			} else {
				view?.showToast(`New thread failed: ${created.error ?? "unknown error"}`);
			}
			return;
		}
		pendingSwitchSessionPath = created.sessionPath;
		if (capturedEditor?.onSubmit) {
			capturedEditor.onSubmit("/lazypi switch-pending");
			return;
		}
		pi.sendUserMessage("/lazypi switch-pending", { expandPromptTemplates: true });
	};

	const refreshAll = async (ctx?: ExtensionContext) => {
		const target = ctx ?? lastCtx;
		if (!target) return;
		if (gitRefreshTimer) {
			clearTimeout(gitRefreshTimer);
			gitRefreshTimer = undefined;
		}
		presetStore.reload(target.cwd);
		const seq = ++gitRefreshSeq;
		await Promise.all([
			extensions.refresh(target),
			readGitSummary(target.cwd).then((g) => {
				if (seq === gitRefreshSeq) {
					gitSummary = g;
				}
			}),
			refreshForks(target),
			refreshThreads(target),
		]);
		overlayTui?.requestRender();
	};

	const applyOverlayVisibility = () => {
		if (!overlayHandle) return;
		if (!lazyPiEnabled) {
			stopThreadPolling();
			disableMainScreenMouse();
			overlayHandle.setHidden(true);
			overlayTui?.requestRender();
			return;
		}
		// LazyPi stays visible while enabled (including in Zen mode and when Pi submenus open —
		// submenus render directly inside LazyPi's framed modal, and higher extension overlays
		// stack natively on top of LazyPi).
		enableMainScreenMouse();
		startThreadPolling();
		overlayHandle.setHidden(false);
		if (!getActiveSubmenu() && !hasOtherVisibleOverlay() && !askUser.isBlocked()) {
			overlayHandle.focus();
		}
		overlayTui?.requestRender();
	};

	const setLazyPiEnabled = (enabled: boolean, ctx?: ExtensionContext) => {
		const target = ctx ?? lastCtx;
		lazyPiEnabled = enabled;
		persistConfig({ autoOpen: enabled });
		updateZenStatusBar(target);
		if (!enabled) {
			applyOverlayVisibility();
			target?.ui?.notify?.("LazyPi disabled — viewing Pi TUI (/lazypi on or Alt+L to re-enable)", "info");
			return;
		}
		if (!overlayMounted && target) {
			mountOverlay(target);
			void refreshAll(target);
			return;
		}
		applyOverlayVisibility();
		if (target) {
			void refreshAll(target);
		}
	};

	const setZenMode = (nextZen: boolean, ctx?: ExtensionContext) => {
		const target = ctx ?? lastCtx;
		lazyPiEnabled = true;
		zenMode = nextZen;
		if (!subagentContext.isSubagent) {
			persistConfig({ autoOpen: true, zenMode });
		}
		appendUiEntry({ zenMode });
		view?.setZenMode(nextZen);
		applyOverlayVisibility();
		updateZenStatusBar(target);
		if (!nextZen && target) {
			// Refresh collapsed sidebar panels [1], [2], [3] immediately when expanding!
			void refreshAll(target);
		}
	};

	const expandCheckpointRefs = (raw: string): string => {
		return raw.replace(
			/(^|\s)@(c\d{2,})(?=\s|$|[.,;:!?\)\]])/gi,
			(match, lead: string, id: string) => {
				const ckpt = checkpoints.getById(id.toLowerCase());
				if (!ckpt) return match;
				const detail = ckpt.summary ? ` — ${ckpt.summary}` : "";
				return `${lead}[Checkpoint ${ckpt.id}: ${ckpt.title}${detail}]`;
			},
		);
	};

	const expandThreadTagsForPrompt = async (
		raw: string,
		ctx?: ExtensionContext,
		notify?: (msg: string) => void,
	) => {
		const mentions = parseThreadTagMentions(raw);
		if (mentions.length === 0) {
			return { text: raw, changed: false };
		}
		if (threadTree.length === 0 && ctx) {
			try {
				await refreshThreads(ctx);
			} catch {
				// Continue gracefully if thread refresh fails
			}
		}
		const res = expandThreadTagMentions(raw, threadTree, {
			autoRecall: Boolean(config.autoRecallThread),
		});
		if (notify && res.unknownThreads.length > 0 && res.resolvedThreads.length === 0) {
			const names = res.unknownThreads.map((n) => `@thread:${n}`).join(", ");
			notify(`Unknown thread: ${names}`);
		}
		if (!res.changed) {
			return { text: raw, changed: false };
		}
		let finalText = res.text;
		if (res.shouldAttachRecall && !finalText.includes('<skill name="recall"')) {
			const recallSkillRes = await expandSkillTagsForPrompt("@skill:recall", ctx);
			if (recallSkillRes.changed) {
				finalText = `${recallSkillRes.text}\n\n${finalText}`;
			} else if (notify) {
				notify("recall skill not found — attached <thread_ref> pointer only");
			}
		}
		return { text: finalText, changed: true };
	};

	const expandSkillTagsForPrompt = async (
		raw: string,
		ctx?: ExtensionContext,
		notify?: (msg: string) => void,
	) => {
		const mentions = parseSkillTagMentions(raw);
		if (mentions.length === 0) {
			return { text: raw, changed: false };
		}
		if (extensions.getSkills().length === 0 && ctx) {
			try {
				await extensions.refresh(ctx);
			} catch {
				// Continue gracefully if skill refresh fails
			}
		}
		const res = expandSkillTagMentions(raw, extensions.getSkills());
		if (notify) {
			if (res.failedSkills.length > 0) {
				const names = res.failedSkills.map((f) => `@skill:${f.name}`).join(", ");
				notify(`Could not read SKILL.md for ${names}`);
			} else if (res.unknownSkills.length > 0 && res.injectedSkills.length === 0) {
				const names = res.unknownSkills.map((n) => `@skill:${n}`).join(", ");
				notify(`Unknown skill: ${names}`);
			}
		}
		return res;
	};

	const resolveFuzzyModel = (query: string, ctx: ExtensionContext) => {
		const clean = query.trim().toLowerCase();
		if (!clean) return undefined;
		const avail = ctx.modelRegistry.getAvailable();
		const models = avail.length > 0 ? avail : ctx.modelRegistry.getAll();

		// Exact match on id or provider/id first
		const exact = models.find(
			(m) =>
				m.id.toLowerCase() === clean ||
				`${m.provider}/${m.id}`.toLowerCase() === clean,
		);
		if (exact) return exact;

		// Fuzzy best match
		let best: { model: (typeof models)[number]; score: number } | undefined;
		for (const m of models) {
			const hay = `${m.id} ${m.provider}/${m.id} ${m.name ?? ""}`.toLowerCase();
			const hit = fuzzyMatch(clean, hay);
			if (!hit.matches) continue;
			const subBonus = m.id.toLowerCase().includes(clean) ? -80 : 0;
			const score = hit.score + subBonus;
			if (!best || score < best.score) {
				best = { model: m, score };
			}
		}
		return best?.model;
	};

	const handlePromptSubmit = async (event: PromptSubmitEvent) => {
		const ctx = lastCtx;
		if (!ctx) return;
		const text = event.text.trim();
		if (!text) return;

		// 0. Intercept /btw immediately (even while streaming) without queueing or interrupting main turn
		const btwMatch = parseBtwCommand(text);
		if (btwMatch.matched) {
			if (view) {
				await view.dispatchTaskboardSlash(text);
			} else {
				ctx.ui?.notify?.("BTW overlay requires LazyPi UI", "info");
			}
			return;
		}

		// 0a. Intercept @handoff / /handoff triggers
		const handoffMatch = parseHandoffTrigger(text);
		if (handoffMatch.matched) {
			await executeHandoff(text, ctx);
			return;
		}

		// 0b. Intercept /apply-preset and alias /preset-apply
		if (
			text === "/apply-preset" ||
			text.startsWith("/apply-preset ") ||
			text === "/preset-apply" ||
			text.startsWith("/preset-apply ")
		) {
			const arg = text.replace(/^\/(?:apply-preset|preset-apply)\s*/i, "").trim();
			await handleApplyPresetCommand(arg, ctx);
			return;
		}

		// 0c. Route all Taskboard slash commands & aliases via WorkspaceView's ViewSwitcherRegistry
		if (text.startsWith("/") && !/^\/(?:presets|lazypi)(\s|$)/i.test(text) && view) {
			const dispatched = await view.dispatchTaskboardSlash(text);
			if (dispatched) return;
		}

		// 0d. Open Subagent Presets popup directly from LazyPi prompt box
		if (text === "/presets" || text.startsWith("/presets ")) {
			const arg = text.slice("/presets".length).trim();
			await openPresetsPopup(arg, ctx);
			return;
		}

		// 1. Handle /lazypi subcommands (route fork subcommands through Pi command context for ctx.fork)
		if (text === "/lazypi" || text.startsWith("/lazypi ")) {
			const sub = text.slice("/lazypi".length).trim();
			const subLower = sub.toLowerCase();
			if (
				subLower === "fork" ||
				subLower.startsWith("fork ") ||
				subLower === "fork-pending" ||
				subLower === "switch-pending"
			) {
				if (capturedEditor?.onSubmit) {
					capturedEditor.onSubmit(text);
					overlayTui?.requestRender();
					return;
				}
				pi.sendUserMessage(text, { expandPromptTemplates: true });
				return;
			}
			await runLazyPiCommand(sub, ctx);
			return;
		}

		// 2. Direct fuzzy /model <query> switch without leaving LazyPi!
		if (text.startsWith("/model ")) {
			const query = text.slice("/model ".length).trim();
			const matched = resolveFuzzyModel(query, ctx);
			if (matched) {
				const ok = await pi.setModel(matched);
				if (ok) {
					view?.showToast(`Model → ${matched.provider}/${matched.id}`);
				} else {
					view?.showToast(`No API key/auth for ${matched.provider}/${matched.id}`);
				}
				return;
			}
		}

		// 3. Direct /thinking <level>
		if (text.startsWith("/thinking ")) {
			const lvl = text.slice("/thinking ".length).trim().toLowerCase();
			if ((THINKING_LEVELS as readonly string[]).includes(lvl)) {
				pi.setThinkingLevel(lvl as (typeof THINKING_LEVELS)[number]);
				view?.showToast(`Thinking → ${lvl}`);
				return;
			}
		}

		// 4a. Direct shell commands (!cmd / !!cmd) via Pi's real editor.onSubmit,
		//     with live status, streaming output, completion indicator, and checkpoint tracking.
		if (text.startsWith("!")) {
			const excludeFromContext = text.startsWith("!!");
			const command = (excludeFromContext ? text.slice(2) : text.slice(1)).trim();
			if (command) {
				if (activeUserBash) {
					view?.showToast("A bash command is already running (Ctrl+C to cancel)");
					return;
				}
				resolveEditorContainer();
				if (!capturedEditor?.onSubmit) {
					view?.showToast("Shell command unavailable (Pi editor not attached)");
					return;
				}
				const run = beginUserBash(command, excludeFromContext, ctx, true);
				let submitError: string | undefined;
				try {
					await Promise.resolve(capturedEditor.onSubmit(text));
				} catch (err) {
					submitError = err instanceof Error ? err.message : String(err);
				} finally {
					if (isActiveUserBash(run)) {
						syncActiveUserBashComponent(run);
						if (!submitError && run.component?.status === "running") {
							run.fromPromptSubmit = false;
						} else {
							finishUserBash(ctx, submitError ? { errorMessage: submitError } : undefined);
						}
					}
				}
				return;
			}
		}

		// 4b. Built-in / extension slash commands via Pi's real editor.onSubmit
		//     Submenus (/settings, /model, /tree, /resume, /supi-settings, etc.) mount into
		//     Pi's editorContainer and render directly inside LazyPi's framed modal!
		if (text.startsWith("/")) {
			lastSubmenuCommand = text.split(/\s+/)[0] ?? text;
			resolveEditorContainer();
			if (capturedEditor?.onSubmit) {
				capturedEditor.onSubmit(text);
				overlayTui?.requestRender();
				return;
			}
		}

		// 5. Regular user message (expand @c05 checkpoint references cleanly;
		//    normal turns inject @<preset> context via before_agent_start, while
		//    mid-turn steer/followUp appends it directly; also expand @skill:<name> tags)
		const withCheckpoints = expandCheckpointRefs(text);
		const skillExpanded = await expandSkillTagsForPrompt(withCheckpoints, ctx, (msg) =>
			view?.showToast(msg),
		);
		const threadExpanded = await expandThreadTagsForPrompt(skillExpanded.text, ctx, (msg) =>
			view?.showToast(msg),
		);
		const expanded = threadExpanded.text;
		if (isStreaming || event.mode === "followUp") {
			const presetSource = formatPromptForDisplay(expanded);
			const matchedPresets = extractReferencedPresets(presetSource, presetStore.getAll());
			const finalPrompt =
				matchedPresets.length > 0 && !expanded.includes(PRESET_CONTEXT_MARKER)
					? `${expanded}\n\n${formatPresetContextBlock(matchedPresets, extensions.getMcpServers(), extensions.getSkills())}`
					: expanded;
			pi.sendUserMessage(finalPrompt, {
				deliverAs: event.mode === "followUp" ? "followUp" : "steer",
			});
			view?.showToast(
				event.mode === "followUp" ? "Queued follow-up prompt" : "Sent steering message",
			);
			return;
		}

		if (capturedEditor?.onSubmit) {
			capturedEditor.onSubmit(expanded);
		} else {
			pi.sendUserMessage(expanded);
		}
	};

	const mountOverlay = (ctx: ExtensionContext, restoredUi?: SessionUiStateEntry) => {
		if (!ctx.hasUI || ctx.mode !== "tui") return;
		if (overlayMounted && overlayHandle) {
			applyOverlayVisibility();
			return;
		}
		overlayMounted = true;

		void ctx.ui
			.custom<void>(
				(tui, theme, _keybindings, _done) => {
					overlayTui = tui;
					enableMainScreenMouse();
					view = new LazyPiWorkspaceView({
						tui,
						theme,
						checkpoints,
						extensions,
						fuzzy: fuzzyEngine,
						presets: presetStore,
						zenMode,
						autoRecallThread: Boolean(config.autoRecallThread),
						subagentMode: subagentContext.isSubagent,
						subagentLabel: subagentContext.subagentId,
						extensionsCollapsed:
							restoredUi?.extensionsCollapsed ?? config.extensionsCollapsed,
						extensionsTab: restoredUi?.extensionsTab ?? config.extensionsTab,
						collapsedSkillGroups: config.collapsedSkillGroups,
						selectedCheckpointId: restoredUi?.selectedCheckpointId,
						outputTab: restoredUi?.outputTab,
						sidebarWidthRatio:
							restoredUi?.sidebarWidthRatio ?? config.sidebarWidthRatio,
						threadsWidthRatio:
							restoredUi?.threadsWidthRatio ?? config.threadsWidthRatio,
						diffFilesWidthRatio:
							restoredUi?.diffFilesWidthRatio ?? config.diffFilesWidthRatio,
						callbacks: {
							onSubmitPrompt: (ev) => {
								void handlePromptSubmit(ev);
							},
							onSubmitPromptToThread: (node, ev) => {
								void submitPromptToThread(node, ev);
							},
							onToggleZen: () => {
								setZenMode(!zenMode);
							},
							onToggleAutoRecallThread: (enabled) => {
								persistConfig({ autoRecallThread: enabled });
								fuzzyEngine.setAutoRecallThread(enabled);
							},
							onDisableLazyPi: () => {
								setLazyPiEnabled(false);
							},
							onToggleExtCollapse: (collapsed) => {
								persistConfig({ extensionsCollapsed: collapsed });
								appendUiEntry({ extensionsCollapsed: collapsed });
							},
							onExtensionsTabChange: (tab: ExtensionsTab) => {
								persistConfig({ extensionsTab: tab });
								appendUiEntry({ extensionsTab: tab });
							},
							onCollapsedSkillGroupsChange: (groups: string[]) => {
								persistConfig({ collapsedSkillGroups: groups });
							},
							onOutputTabChange: (tab) => {
								if (tab === "diff") {
									scheduleGitRefresh(undefined, 0);
								}
							},
							onLayoutResize: (ratios) => {
								persistConfig(ratios);
								appendUiEntry(ratios);
							},
							onForkCheckpoint: (checkpointId, name, opts) => {
								const ctx = lastCtx;
								const ckpt = checkpoints.getById(checkpointId);
								if (!ctx || !ckpt) {
									view?.showToast("No checkpoint available to fork");
									return;
								}
								const entryId = resolveForkEntryId(ctx, ckpt);
								if (!entryId) {
									view?.showToast("Cannot fork before first persisted message");
									return;
								}
								const sm = ctx.sessionManager as unknown as {
									getSessionFile?: () => string | undefined;
								};
								const sourceFile = sm?.getSessionFile?.();
								if (herdrBridge.isAvailable() && sourceFile && existsSync(sourceFile)) {
									void executeParallelForkInHerdr(ctx, checkpointId, entryId, name, Boolean(opts?.worktree));
									return;
								}
								if (opts?.worktree) {
									view?.showToast("Worktree parallel forks require Herdr (falling back to regular fork)");
								}
								pendingForkRequest = { checkpointId, entryId, name };
								if (capturedEditor?.onSubmit) {
									capturedEditor.onSubmit("/lazypi fork-pending");
									return;
								}
								pi.sendUserMessage("/lazypi fork-pending", { expandPromptTemplates: true });
							},
							onCreateThread: (name, opts) => {
								const ctx = lastCtx;
								if (!ctx) {
									view?.showToast("No active Pi context");
									return;
								}
								void executeCreateFreshThread(ctx, name, Boolean(opts?.worktree), opts?.cwd);
							},
							getThreadTree: () => {
								const remoteSnaps = remoteManager.getSnapshots();
								const wfNodes = buildWorkflowThreadNodes(
									workflowRuntime.getRuns(),
									workflowRuntime.getLoops(),
									{ cwd: lastCtx?.cwd ?? process.cwd() },
								);
								if (remoteSnaps.length === 0 && wfNodes.length === 0) return threadTree;
								return [...threadTree, ...wfNodes, ...buildRemoteThreadNodes(remoteSnaps)];
							},
							isThreadsDelegated: () => !sharedThreadsLeader.isLeader,
							onFocusSharedThreads: (opts) => {
								const leader = sharedThreadsLeader;
								if (!leader.isLeader && leader.leaderPaneId && herdrBridge.isAvailable()) {
									persistThreadUiHandoff(leader.leaderSessionPath, {
										targetPaneId: leader.leaderPaneId,
										activeFocus: "session",
										sourceAction: "focus-threads",
										zenMode: false,
										threadFilter: opts?.filter,
									});
									void herdrBridge.focusThreadPane(
										leader.leaderPaneId,
										leader.workspaceId,
										leader.tabId,
									);
									return;
								}
								view?.focusPane("session");
							},
							onThreadUiStateChange: () => {
								persistSharedThreadState();
							},
							onActivateThread: (node) => {
								void activateThread(node);
							},
							onResolveThread: (node) => {
								void resolveThread(node);
							},
							onUnresolveThread: (node) => {
								void unresolveThread(node);
							},
							onBulkResolveThreads: (parentSessionPath) => {
								void bulkResolveThreads(parentSessionPath);
							},
							getForkTree: () => forkTree,
							getForkPreviewCheckpoints: (sessionPath, modifiedMs) =>
								loadForkPreviewCheckpoints(sessionPath, modifiedMs),
							onRefreshForks: () => {
								void refreshForks();
							},
							onSwitchFork: (sessionPath) => {
								pendingSwitchSessionPath = sessionPath;
								if (capturedEditor?.onSubmit) {
									capturedEditor.onSubmit("/lazypi switch-pending");
									return;
								}
								pi.sendUserMessage("/lazypi switch-pending", { expandPromptTemplates: true });
							},
							onRenameFork: (sessionPath, newName, isCurrent) => {
								let ok = false;
								if (isCurrent) {
									const sm = lastCtx?.sessionManager as unknown as {
										appendSessionInfo?: (name: string) => string;
									};
									if (typeof sm?.appendSessionInfo === "function") {
										sm.appendSessionInfo(newName);
										ok = true;
									}
								} else {
									ok = renameForkSession(sessionPath, newName);
								}
								if (ok) {
									view?.showToast(`Renamed fork → "${newName}"`);
									void refreshForks();
									void refreshThreads();
								} else {
									view?.showToast("Could not rename fork");
								}
							},
							onPinCheckpoint: (id, pinned) => {
								const payload: SessionPinEntry = { id, pinned };
								try {
									pi.appendEntry(PIN_ENTRY_TYPE, payload);
								} catch {
									// ignore
								}
							},
							onRefreshAll: () => refreshAll(),
							onReloadSession: () => {
								if (capturedEditor?.onSubmit) capturedEditor.onSubmit("/reload");
							},
							onAbortStreaming: () => {
								if (isStreaming) {
									lastCtx?.abort();
								} else if (activeUserBash) {
									(capturedEditor as unknown as { onEscape?: () => void } | undefined)?.onEscape?.();
								}
							},
							onRequestExit: () => {
								lastCtx?.shutdown();
							},
							onCopyText: async (text) => {
								await copyToClipboard(text);
								return true;
							},
							onApplyPresetInPlace: async (preset) => {
								return applyPresetInPlace(preset);
							},
							onRevertAppliedPreset: async () => {
								return revertAppliedPreset();
							},
							getCurrentSessionState: () => getCurrentPresetSessionState(),
							presetApplyManager: inPlacePresetManager,
							getAppliedPresetName: () => inPlacePresetManager.getActivePresetName() ?? undefined,
							getPresetSessionAdapter: () => presetSessionAdapter,
							onHandoffTrigger: async (args) => {
								if (lastCtx) await executeHandoff(args ? `/handoff ${args}` : "/handoff", lastCtx);
							},
							onBtwAsk: async (params) => {
								return await btwSessionManager.ask(lastCtx, params);
							},
							onBtwClear: () => {
								btwSessionManager.reset();
							},
							onBtwCopy: async (text) => {
								await copyToClipboard(text);
							},
							onBtwPromote: async ({ turns, seedPrompt }) => {
								if (!lastCtx) return;
								const sessionDir = lastCtx.sessionManager?.getSessionDir?.();
								const firstQ = turns[0]?.question?.trim();
								const preferredName = firstQ ? `BTW: ${firstQ.slice(0, 60)}` : "BTW Fork";
								if (sessionDir && btwSessionManager.hasActiveSession()) {
									const persisted = btwSessionManager.persistForkedSession(sessionDir, preferredName);
									if (persisted) {
										const msg = `Promoted /btw fork: ${persisted.name} (${persisted.sessionFile})`;
										view?.showToast(msg);
										lastCtx.ui?.notify?.(msg, "info");
										void refreshThreads(lastCtx);
										return;
									}
								}
								await executeHandoff(`/handoff ${seedPrompt}`, lastCtx);
							},
							getBtwContext: () => buildBtwContextInput(),
							onJumpToEmacs: async (locationOrArgs) => {
								if (!emacsIpc && lastCtx) await ensureEmacsIpc(lastCtx);
								let targetPath = "";
								let targetLine = 1;
								let targetCol: number | undefined;
								if (typeof locationOrArgs === "string") {
									const raw = locationOrArgs.trim();
									const m = /^(.*?)(?::(\d+)(?::(\d+))?)?$/.exec(raw);
									targetPath = (m?.[1] ?? raw).trim();
									if (m?.[2]) targetLine = Math.max(1, Number.parseInt(m[2], 10));
									if (m?.[3]) targetCol = Math.max(1, Number.parseInt(m[3], 10));
								} else if (locationOrArgs && typeof locationOrArgs === "object") {
									const loc = locationOrArgs as { path?: string; line?: number; col?: number };
									targetPath = (loc.path ?? "").trim();
									if (typeof loc.line === "number" && Number.isFinite(loc.line)) targetLine = Math.max(1, loc.line);
									if (typeof loc.col === "number" && Number.isFinite(loc.col)) targetCol = Math.max(1, loc.col);
								}
								if (emacsIpc && targetPath) {
									await emacsIpc.jumpToLocation({
										path: targetPath,
										line: targetLine,
										col: targetCol,
									});
								} else {
									view?.showToast(emacsIpc ? "Emacs IPC active" : "Emacs IPC not running");
								}
							},
							onOpenEmacsStatus: async () => {
								if (!emacsIpc && lastCtx) await ensureEmacsIpc(lastCtx);
								view?.showToast(emacsIpc ? "Emacs IPC active" : "Emacs IPC inactive");
							},
							getQuotaSnapshots: () => quotaTracker.getSnapshots(),
							onRefreshQuota: async () => {
								await quotaTracker.refreshAll(true);
								overlayTui?.requestRender();
							},
							workflowsOptions: {
								templates: workflowRuntime.reloadTemplates(),
								runs: workflowRuntime.getRuns(),
								loops: workflowRuntime.getLoops(),
								getPresets: () => presetStore.getAll(),
								getTemplateSource: (id) => workflowRuntime.getTemplateSource(id),
								callbacks: {
									onStartTemplate: (tpl, goal) => {
										workflowRuntime.startTemplate(tpl, goal);
										syncWorkflowsModal();
										view?.taskboardHub.workflowsModal.setActiveTab("runs");
										overlayTui?.requestRender();
									},
									onStartLoop: (input) => {
										workflowRuntime.startLoop(input);
										syncWorkflowsModal();
										view?.taskboardHub.workflowsModal.setActiveTab("loops");
										overlayTui?.requestRender();
									},
									onSaveTemplate: (def, originalId) => {
										const res = workflowRuntime.saveTemplate(def, originalId);
										if (res.ok) syncWorkflowsModal();
										return res;
									},
									onDeleteTemplate: (tpl) => {
										const res = workflowRuntime.deleteTemplate(tpl.id);
										syncWorkflowsModal();
										return res;
									},
									onPauseResumeRun: (run) => {
										workflowRuntime.pauseOrResumeRun(run.runId);
									},
									onCancelRun: (run) => {
										workflowRuntime.cancelRun(run.runId);
									},
									onRetryRun: (run) => {
										workflowRuntime.retryRun(run.runId);
										syncWorkflowsModal();
										view?.taskboardHub.workflowsModal.setActiveTab("runs");
										overlayTui?.requestRender();
									},
									onCancelLoop: (loop) => {
										workflowRuntime.cancelLoop(loop.config.id);
									},
									onFocusNodePane: (paneId, wsId, tabId) => {
										if (herdrBridge.isAvailable()) {
											void herdrBridge.focusThreadPane(paneId, wsId, tabId);
										}
									},
								},
							},
							onWorkflowsOpened: () => {
								presetStore.reload(lastCtx?.cwd ?? process.cwd());
								workflowRuntime.reloadTemplates();
								syncWorkflowsModal();
							},
							onWorkflowsCommand: (args) => {
								handleWorkflowsCommand(args);
							},
							getRemoteSnapshots: () => remoteManager.getSnapshots(),
							onRefreshRemote: async () => {
								await remoteManager.refreshAll(true);
								overlayTui?.requestRender();
							},
							onAttachRemote: async (host, session) => {
								await attachRemoteSession(host, session, herdrBridge);
							},
							onSpawnRemote: async (host, label) => {
								await spawnRemoteSession(host, { cwd: lastCtx?.cwd ?? process.cwd(), label: label?.trim() || host.label });
								await remoteManager.refreshAll(true);
							},
							onSteerRemote: async (host, session, message) => {
								await steerRemoteSession(host, session, message);
							},
							onToggleRemoteHost: (hostId) => {
								remoteManager.toggleHostEnabled(hostId, true);
								overlayTui?.requestRender();
							},
							getActiveSubmenu: () => getActiveSubmenu(),
							getAvailableModels: () => getAvailablePresetModels(),
							getAvailableTools: () =>
								pi.getAllTools().map((t) => ({
									name: t.name,
									description: t.description ?? "",
								})),
							getBottomOverlayHeight: () => getBottomOverlayHeight(),
							getContextSnapshot: (targetCheckpoint, forkCheckpoints) => {
								const c = lastCtx;
								let systemPrompt = "";
								try {
									systemPrompt = c?.getSystemPrompt?.() ?? "";
								} catch {
									// ignore
								}
								let promptOpts: ReturnType<NonNullable<ExtensionContext["getSystemPromptOptions"]>> | undefined;
								try {
									promptOpts = c?.getSystemPromptOptions?.();
								} catch {
									// ignore
								}
								let branchEntries: Array<Record<string, unknown>> | undefined;
								if (!forkCheckpoints) {
									try {
										branchEntries = c?.sessionManager.getBranch() as unknown as Array<Record<string, unknown>>;
									} catch {
										// ignore
									}
								}
								return buildContextTreemapSnapshot({
									contextUsage: c?.getContextUsage?.(),
									targetCheckpoint,
									systemPrompt,
									systemPromptSkills: promptOpts?.skills,
									contextFiles: promptOpts?.contextFiles,
									allTools: pi.getAllTools(),
									activeToolNames: pi.getActiveTools(),
									branchEntries,
									checkpoints: forkCheckpoints ?? checkpoints.getAll(),
									managedSkills: extensions.getSkills(),
									managedMcpServers: extensions.getMcpServers(),
									quotaSnapshots: quotaTracker.getSnapshots(),
									liveCacheSummary: forkCheckpoints ? undefined : checkpoints.getCacheSummary(),
									cwd: c?.cwd,
								});
							},
							onPrefixMutated: (reason) => {
								checkpoints.recordPrefixMutation(reason);
							},
							onSubmenuClosed: () => {
								lastSubmenuCommand = "";
								if (overlayHandle && !hasOtherVisibleOverlay() && !askUser.isBlocked()) {
									overlayHandle.focus();
								}
								void refreshAll();
							},
							getSessionMeta: () => {
								const c = lastCtx;
								const usage = c?.getContextUsage();
								const contextPercent =
									usage && typeof usage.percent === "number" && Number.isFinite(usage.percent)
										? usage.percent
										: undefined;
								const pct =
									contextPercent !== undefined ? `${Math.round(contextPercent)}%` : "—";
								const totalCost = checkpoints.getTotalCostUsd();
								return {
									cwd: c?.cwd ?? process.cwd(),
									cwdLabel: formatCwdLabel(c?.cwd ?? process.cwd()),
									modelProvider: c?.model?.provider,
									modelLabel: c?.model ? c.model.id : "no-model",
									thinkingLevel: pi.getThinkingLevel(),
									contextLabel: `ctx ${pct}`,
									contextPercent,
									contextTokens:
										usage && typeof usage.tokens === "number" ? usage.tokens : undefined,
									contextWindow:
										usage && typeof usage.contextWindow === "number"
											? usage.contextWindow
											: undefined,
									costLabel: `$${totalCost.toFixed(2)}`,
									streaming: isStreaming || Boolean(activeUserBash),
									agentStreaming: isStreaming,
									bashRunning: Boolean(activeUserBash),
									awaitingUserAnswer: askUser.isBlocked(),
									askUserHeaders: askUser.getActiveHeaders(),
									askUserCount: askUser.getActivePrompts().length,
									cacheSummary: checkpoints.getCacheSummary(),
									git: gitSummary,
								};
							},
						},
					});
					if (pendingPresetsModalArg !== undefined) {
						const arg = pendingPresetsModalArg;
						pendingPresetsModalArg = undefined;
						view.openPresetsModal(arg);
					}
					syncUiFromThreadStore(ctx, false);
					return view;
				},
				{
					overlay: true,
					overlayOptions: () => ({
						width: "100%",
						maxHeight: "100%",
						row: 0,
						col: 0,
						margin: 0,
					}),
					onHandle: (handle) => {
						overlayHandle = handle;
						applyOverlayVisibility();
					},
				},
			)
			.finally(() => {
				stopThreadPolling();
				disableMainScreenMouse();
				view?.dispose?.();
				overlayMounted = false;
				overlayHandle = undefined;
				overlayTui = undefined;
				editorContainer = undefined;
				view = undefined;
			});
	};

	const resolveForkEntryId = (ctx: ExtensionContext, ckpt: Checkpoint): string | undefined => {
		if (ckpt.tailEntryId && ctx.sessionManager.getEntry?.(ckpt.tailEntryId)) {
			return ckpt.tailEntryId;
		}
		const entries = ctx.sessionManager.getBranch() as unknown as Array<Record<string, unknown>>;
		return (
			resolveCheckpointForkEntryId(entries, ckpt.index) ??
			ckpt.firstEntryId ??
			ctx.sessionManager.getLeafId?.() ??
			undefined
		);
	};

	const executeForkWithCommandContext = async (
		ctx: ExtensionContext,
		entryId: string,
		forkName: string,
		checkpointId: string,
	) => {
		const cmdCtx = ctx as Partial<ExtensionCommandContext>;
		if (typeof cmdCtx.fork !== "function") {
			view?.showToast("Fork requires an interactive Pi command context");
			return;
		}
		const trimmedName = forkName.trim();
		try {
			const res = await cmdCtx.fork(entryId, {
				position: "at",
				withSession: async (newCtx) => {
					if (trimmedName) {
						const sm = newCtx.sessionManager as unknown as {
							appendSessionInfo?: (name: string) => string;
						};
						sm?.appendSessionInfo?.(trimmedName);
					}
					newCtx.ui?.notify?.(
						trimmedName
							? `Forked ${checkpointId} → "${trimmedName}"`
							: `Forked ${checkpointId} to new session`,
						"info",
					);
				},
			});
			if (res.cancelled) {
				view?.showToast("Fork cancelled");
			}
		} catch (err) {
			const msg = err instanceof Error ? err.message : String(err);
			view?.showToast(`Fork failed: ${msg}`);
			ctx.ui?.notify?.(`Fork failed: ${msg}`, "error");
		}
	};

	const runLazyPiCommand = async (rawArgs: string, ctx: ExtensionContext) => {
		const trimmedRaw = rawArgs.trim();
		const arg = trimmedRaw.toLowerCase();
		if (arg === "switch-pending") {
			const targetPath = pendingSwitchSessionPath;
			pendingSwitchSessionPath = undefined;
			if (!targetPath) {
				view?.showToast("No pending fork switch");
				return;
			}
			const cmdCtx = ctx as Partial<ExtensionCommandContext>;
			if (typeof cmdCtx.switchSession !== "function") {
				view?.showToast("Switching forks requires an interactive Pi command context");
				return;
			}
			try {
				const res = await cmdCtx.switchSession(targetPath, {
					withSession: async (newCtx) => {
						const name = newCtx.sessionManager?.getSessionName?.();
						newCtx.ui?.notify?.(
							name ? `Switched to fork "${name}"` : "Switched fork",
							"info",
						);
					},
				});
				if (res.cancelled) view?.showToast("Fork switch cancelled");
				else view?.focusPane("output");
			} catch (err) {
				const msg = err instanceof Error ? err.message : String(err);
				view?.showToast(`Switch failed: ${msg}`);
				ctx.ui?.notify?.(`Switch failed: ${msg}`, "error");
			}
			return;
		}
		if (arg === "new" || arg.startsWith("new ")) {
			const rest = trimmedRaw.slice("new".length).trim();
			const isWt = /^(--worktree|-w)/i.test(rest);
			const cleanName = rest.replace(/^(--worktree|-w)s*/i, "").trim();
			if (!cleanName && overlayMounted && view) {
				setLazyPiEnabled(true, ctx);
				view.openNewThreadModal(isWt);
				return;
			}
			await executeCreateFreshThread(
				ctx,
				cleanName || (isWt ? "Worktree thread" : "New thread"),
				isWt,
			);
			return;
		}
		const taskboardCmdMatch = trimmedRaw.match(
			/^(review|kanban|btw|aside|handoff|workflows|quota|apply-preset|remote|emacs|views)(?:\s+(.*))?$/i,
		);
		if (taskboardCmdMatch) {
			const subName = taskboardCmdMatch[1]!.toLowerCase();
			const subArgs = (taskboardCmdMatch[2] ?? "").trim();
			if (subName === "apply-preset") {
				await handleApplyPresetCommand(subArgs, ctx);
				return;
			}
			if (subName === "handoff") {
				await executeHandoff(subArgs ? `/handoff ${subArgs}` : "/handoff", ctx);
				return;
			}
			if (!ctx.hasUI) {
				ctx.ui?.notify?.(`/${subName} requires interactive LazyPi UI`, "info");
				return;
			}
			if (!overlayMounted) mountOverlay(ctx);
			setLazyPiEnabled(true, ctx);
			await view?.dispatchTaskboardSlash(subArgs ? `/${subName} ${subArgs}` : `/${subName}`);
			return;
		}
		if (arg === "threads") {
			setZenMode(false, ctx);
			if (!overlayMounted) mountOverlay(ctx);
			view?.focusPane("session");
			await refreshThreads(ctx);
			return;
		}
		if (arg === "herdr-setup" || arg === "herdr") {
			const res = await configureHerdrForLazyPi();
			if (!res.ok) {
				const msg = `Herdr setup failed: ${res.message || "unknown error"}`;
				view?.showToast(msg);
				ctx.ui?.notify?.(msg, "error");
				return;
			}
			const reloadNote = res.reloaded
				? "reloaded Herdr config (sidebar_start_collapsed applies on next Herdr launch)"
				: "restart or run `herdr server reload-config`";
			const msg = res.changed
				? `Configured ${res.configPath} (hidden collapsed sidebar, borderless panes, prefix=ctrl+space) · ${reloadNote}`
				: `Herdr already configured for LazyPi (${res.configPath}) · ${reloadNote}`;
			view?.showToast(msg);
			ctx.ui?.notify?.(msg, "info");
			void refreshThreads(ctx);
			return;
		}
		if (arg === "forks") {
			setZenMode(false, ctx);
			if (!overlayMounted) mountOverlay(ctx);
			view?.focusPane("checkpoints");
			view?.selectCheckpointFilter("forks");
			await refreshForks(ctx);
			return;
		}
		if (arg === "fork-pending") {
			const req = pendingForkRequest;
			pendingForkRequest = undefined;
			if (!req) {
				view?.showToast("No pending fork request");
				return;
			}
			await executeForkWithCommandContext(ctx, req.entryId, req.name, req.checkpointId);
			return;
		}
		if (arg === "fork" || arg.startsWith("fork ")) {
			const rest = trimmedRaw.slice("fork".length).trim();
			const ckptMatch = rest.match(/^(c\d{2,})(?:\s+(.*))?$/i);
			const targetCkpt = ckptMatch
				? checkpoints.getById(ckptMatch[1]!.toLowerCase())
				: (checkpoints.getById(view?.getSelectedCheckpointId()) ?? checkpoints.getLatest());
			if (!targetCkpt) {
				view?.showToast("No checkpoint available to fork");
				return;
			}
			const explicitName = ckptMatch ? (ckptMatch[2] ?? "").trim() : rest;
			if (!explicitName && overlayMounted && view) {
				setLazyPiEnabled(true, ctx);
				view.openForkModal(targetCkpt.id);
				return;
			}
			const entryId = resolveForkEntryId(ctx, targetCkpt);
			if (!entryId) {
				view?.showToast("Cannot fork before first persisted message");
				return;
			}
			const isWtFlag = /^(--worktree|-w)/i.test(explicitName);
			const cleanExplicit = explicitName.replace(/^(--worktree|-w)s*/i, "").trim();
			const forkLabel = cleanExplicit || `Fork of ${targetCkpt.title}`;
			const sm = ctx.sessionManager as unknown as {
				getSessionFile?: () => string | undefined;
			};
			const sourceFile = sm?.getSessionFile?.();
			if (herdrBridge.isAvailable() && sourceFile && existsSync(sourceFile)) {
				await executeParallelForkInHerdr(ctx, targetCkpt.id, entryId, forkLabel, isWtFlag);
				return;
			}
			await executeForkWithCommandContext(ctx, entryId, forkLabel, targetCkpt.id);
			return;
		}
		if (arg === "off" || arg === "disable" || arg === "hide" || arg === "pi") {
			setLazyPiEnabled(false, ctx);
			return;
		}
		if (arg === "on" || arg === "enable" || arg === "show") {
			setLazyPiEnabled(true, ctx);
			return;
		}
		if (arg === "context" || arg === "ctx" || arg === "treemap") {
			setLazyPiEnabled(true, ctx);
			view?.selectOutputTab("context");
			return;
		}
		if (arg === "raw") {
			setLazyPiEnabled(true, ctx);
			view?.selectOutputTab("raw");
			return;
		}
		if (arg === "zen" || arg === "toggle") {
			setZenMode(!zenMode, ctx);
			return;
		}
		if (arg === "skills") {
			setZenMode(false, ctx);
			if (!overlayMounted) mountOverlay(ctx);
			view?.selectExtensionsTab("skills");
			return;
		}
		if (arg === "plugins") {
			setZenMode(false, ctx);
			if (!overlayMounted) mountOverlay(ctx);
			view?.selectExtensionsTab("plugins");
			return;
		}
		if (arg === "presets" || arg.startsWith("presets ")) {
			await openPresetsPopup(trimmedRaw.slice("presets".length).trim(), ctx);
			return;
		}
		if (arg === "mcp") {
			setZenMode(false, ctx);
			if (!overlayMounted) mountOverlay(ctx);
			view?.selectExtensionsTab("mcp");
			return;
		}
		if (arg === "reload" || arg === "refresh") {
			await refreshAll(ctx);
			view?.showToast("Refreshed skills, plugins, git & checkpoints");
			return;
		}
		if (arg === "checkpoints") {
			setZenMode(false, ctx);
			if (!overlayMounted) mountOverlay(ctx);
			view?.focusPane("checkpoints");
			return;
		}
		// Default `/lazypi`: re-enable/un-zen LazyPi and refresh state!
		setZenMode(false, ctx);
		if (!overlayMounted) mountOverlay(ctx);
		await refreshAll(ctx);
	};

	const restoreSessionState = (ctx: ExtensionContext): SessionUiStateEntry | undefined => {
		clearActiveUserBashTimer();
		activeUserBash = undefined;
		const entries = ctx.sessionManager.getBranch() as unknown as Array<Record<string, unknown>>;
		checkpoints.loadFromSessionEntries(entries);

		let restoredUi: SessionUiStateEntry | undefined;
		for (const e of entries) {
			if (e.type === "custom" && e.customType === UI_ENTRY_TYPE && e.data && typeof e.data === "object") {
				restoredUi = { ...(restoredUi ?? {}), ...(e.data as SessionUiStateEntry) };
			}
		}
		return restoredUi;
	};

	// ── Register Lightweight Model Checkpoint Tool ────────────────────────────

	pi.registerTool({
		name: "checkpoint",
		label: "Checkpoint",
		description:
			"Record a concise git-commit-style checkpoint for the user's LazyPi timeline so they can quickly jump to important milestones without scrolling through long output.",
		promptGuidelines: [
			"Call checkpoint(title, summary?, pin?) at meaningful milestones (after finishing a feature, fixing a bug, or settling a design) so the user can jump straight to key moments in LazyPi. Keep titles concise (<70 chars) like git commits and do not call it mid-step.",
		],
		parameters: Type.Object({
			title: Type.String({
				description: "Concise commit-style milestone title (e.g. 'Wire fuzzy /model autocomplete')",
			}),
			summary: Type.Optional(
				Type.String({
					description: "Optional 1-2 sentence summary of the outcome or decision",
				}),
			),
			pin: Type.Optional(
				Type.Boolean({
					description: "Set true to star/pin this checkpoint as a key milestone",
				}),
			),
		}),
		async execute(_toolCallId, params) {
			const ckpt = checkpoints.recordExplicitCheckpoint(
				params.title,
				params.summary,
				params.pin,
			);
			const entry: SessionCheckpointEntry = {
				id: ckpt.id,
				title: ckpt.title,
				summary: ckpt.summary,
				pinned: ckpt.pinned,
				createdAt: ckpt.createdAt,
			};
			try {
				pi.appendEntry(CHECKPOINT_ENTRY_TYPE, entry);
			} catch {
				// ignore
			}
			view?.onCheckpointsChanged();
			updateZenStatusBar();
			return {
				content: [{ type: "text", text: `Checkpoint ${ckpt.id} recorded: ${ckpt.title}` }],
				details: entry,
			};
		},
	});

	const openPresetsPopup = async (args: string | undefined, ctx: ExtensionContext) => {
		presetStore.reload(ctx.cwd);
		await extensions.refresh(ctx);
		if (!ctx.hasUI || ctx.mode !== "tui") {
			const names = presetStore.getAll().map((p) => `@${p.name}`);
			ctx.ui?.notify?.(
				names.length > 0
					? `Subagent presets: ${names.join(", ")}`
					: "No subagent presets configured yet (open in TUI to edit).",
				"info",
			);
			return;
		}
		if (!lazyPiEnabled || !overlayMounted) {
			pendingPresetsModalArg = args ?? "";
			setLazyPiEnabled(true, ctx);
		}
		if (view) {
			pendingPresetsModalArg = undefined;
			view.openPresetsModal(args);
			overlayTui?.requestRender();
		}
	};

	// ── Register org_kanban Tool & Taskboard Slash Commands ──────────────────

	pi.registerTool(
		createOrgKanbanToolDefinition(() => ({ cwd: lastCtx?.cwd ?? process.cwd() })),
	);

	const taskboardCommands: Array<[string, string]> = [
		["review", "Toggle LazyPi Diff Review mode"],
		["kanban", "Open LazyPi Org-Mode Kanban board"],
		["btw", "Open LazyPi /btw side-chat overlay"],
		["aside", "Alias for /btw side-chat overlay"],
		["handoff", "Distill context and spawn a clean sibling handoff session"],
		["workflows", "Open LazyPi Workflows manager"],
		["quota", "Open LazyPi Provider Quota tracker"],
		["apply-preset", "Apply a preset in-place to the current session (--revert to undo)"],
		["remote", "Open LazyPi Remote Herdr hosts manager"],
		["emacs", "Emacs Companion IPC status & jump"],
		["views", "Open LazyPi Taskboard View Switcher"],
	];
	for (const [cmdName, cmdDesc] of taskboardCommands) {
		pi.registerCommand(cmdName, {
			description: cmdDesc,
			handler: async (args, ctx) => {
				lastCtx = ctx;
				const argStr = (args ?? "").trim();
				await runLazyPiCommand(argStr ? `${cmdName} ${argStr}` : cmdName, ctx);
			},
		});
	}

	// ── Register /lazypi & /presets Commands & Zen Shortcuts ─────────────────

	pi.registerCommand("presets", {
		description: "Configure LazyPi subagent presets (@name) in a popup modal",
		handler: async (args, ctx) => {
			lastCtx = ctx;
			await openPresetsPopup(args, ctx);
		},
	});

	pi.registerCommand("lazypi", {
		description: "Open LazyPi TUI or run subcommand (on | off | zen | presets | context | raw | fork | forks | skills | plugins | mcp | checkpoints | reload)",
		getArgumentCompletions: (prefix) => {
			const clean = prefix.trim().toLowerCase();
			const hits = LAZYPI_SUBCOMMANDS.filter(
				(s) => !clean || s.name.startsWith(clean) || s.name.includes(clean),
			).map((s) => ({
				value: s.name,
				label: s.name,
				description: s.description,
			}));
			return hits.length > 0 ? hits : null;
		},
		handler: async (args, ctx) => {
			lastCtx = ctx;
			await runLazyPiCommand(args, ctx);
		},
	});

	pi.registerShortcut("alt+l", {
		description: "Toggle LazyPi overlay on/off (switch between LazyPi and native Pi TUI)",
		handler: async (ctx) => {
			lastCtx = ctx;
			setLazyPiEnabled(!lazyPiEnabled, ctx);
		},
	});

	pi.registerShortcut("ctrl+\\", {
		description: "Toggle LazyPi Zen Mode (collapse/expand full sidebar)",
		handler: async (ctx) => {
			lastCtx = ctx;
			if (!overlayMounted) {
				zenMode = false;
				mountOverlay(ctx);
				await refreshAll(ctx);
				return;
			}
			setZenMode(!zenMode, ctx);
		},
	});

	pi.registerShortcut("alt+z", {
		description: "Toggle LazyPi Zen Mode (collapse/expand full sidebar)",
		handler: async (ctx) => {
			lastCtx = ctx;
			if (!overlayMounted) {
				zenMode = false;
				mountOverlay(ctx);
				void refreshAll(ctx);
				return;
			}
			setZenMode(!zenMode, ctx);
		},
	});

	// ── Lifecycle Events (Always active, even when collapsed / in Zen Mode!) ──

	pi.on("session_start", async (_event, ctx) => {
		const nextSid = ctx.sessionManager?.getSessionId?.();
		if (btwSessionManager.getParentSessionId() && nextSid && btwSessionManager.getParentSessionId() !== nextSid) {
			btwSessionManager.reset();
		}
		resetObservedContextBaseline(false, nextSid);
		const initialTokens = ctx.getContextUsage?.()?.tokens;
		if (typeof initialTokens === "number" && Number.isFinite(initialTokens) && initialTokens > 0) {
			lastObservedContextTokens = initialTokens;
		}
		lastCtx = ctx;
		config = loadLazyPiConfig();
		presetStore.reload(ctx.cwd);
		lazyPiEnabled = config.autoOpen;
		const restoredUi = restoreSessionState(ctx);
		zenMode = restoredUi?.zenMode ?? (subagentContext.isSubagent ? true : config.zenMode);

		// 1. Install fuzzy `/` command & `/model` autocomplete into Pi's editor (works in Zen mode too!)
		if (ctx.hasUI && !autocompleteInstalled) {
			autocompleteInstalled = true;
			ctx.ui.addAutocompleteProvider((current) =>
				fuzzyEngine.wrapPiAutocompleteProvider(current),
			);
		}

		// 2. Guard against focus theft by extensions (like pi-open-tui) calling setEditorComponent()
		//    while LazyPi's full-screen overlay is visible on top of the editor — WITHOUT ever
		//    stealing focus from an open Pi submenu (/settings, /model, etc.) or extension overlay!
		if (ctx.hasUI && ctx.mode === "tui" && !inputGuardInstalled) {
			inputGuardInstalled = true;
			ctx.ui.onTerminalInput?.((data) => {
				// In Pi's default regular (TuiMainScreen) mode, Pi does not enable or parse SGR mouse
				// sequences itself. LazyPi enables SGR mouse tracking while mounted and routes mouse
				// wheel, clicks, and panel-scoped drag-selections directly through handleMouse().
				if (
					overlayTui &&
					view &&
					overlayHandle &&
					!overlayHandle.isHidden() &&
					!isAltScreenTui(overlayTui)
				) {
					const parsed = parseTerminalMouseSequences(data);
					if (parsed.events.length > 0) {
						const cols = overlayTui.terminal?.columns ?? 120;
						const rows = overlayTui.terminal?.rows ?? 36;
						let needsRender = false;
						for (const raw of parsed.events) {
							for (const ev of mouseBridge.translate(raw, cols, rows)) {
								if (dispatchMainScreenMouseEvent(ev)) {
									needsRender = true;
								}
							}
						}
						if (needsRender) {
							overlayTui.requestRender();
						}
						return { consume: true };
					}
				}

				if (
					overlayHandle &&
					!overlayHandle.isHidden() &&
					!overlayHandle.isFocused() &&
					!getActiveSubmenu() &&
					!hasOtherVisibleOverlay() &&
					!askUser.isBlocked()
				) {
					const tuiAny = overlayTui as unknown as {
						getFocusedComponent?: () => unknown;
					};
					const focused = tuiAny?.getFocusedComponent?.();
					if (!focused || focused === capturedEditor) {
						overlayHandle.focus();
					}
				}
				return undefined;
			});
		}

		// 3. Defer editor capture & overlay mount by one tick so other extensions (e.g. pi-open-tui)
		//    finish installing their editor/header/footer first and cannot steal focus afterwards!
		//    Mount FIRST before kicking off background git/skills/thread refreshes so frame 1 paints
		//    immediately with zero startup stall.
		if (ctx.hasUI && ctx.mode === "tui" && !process.env.NODE_TEST_CONTEXT) {
			void ensureEmacsIpc(ctx);
			quotaTracker.startPolling();
			if (remoteManager.getHosts().some((h) => h.enabled !== false)) {
				remoteManager.startPolling();
			}
		}
		if (ctx.hasUI && ctx.mode === "tui") {
			if (mountTimer) clearTimeout(mountTimer);
			const finishMount = () => {
				mountTimer = undefined;
				if (!editorHookInstalled) {
					editorHookInstalled = true;
					const prevFactory = ctx.ui.getEditorComponent();
					ctx.ui.setEditorComponent((tui, theme, keybindings) => {
						const inner = prevFactory
							? prevFactory(tui, theme, keybindings)
							: new CustomEditor(tui, theme, keybindings);
						capturedEditor = inner;
						return inner;
					});
				}
				if (lazyPiEnabled) {
					mountOverlay(ctx, restoredUi);
				}
				applyOverlayVisibility();
				updateZenStatusBar(ctx);
				// Kick off background refresh after first overlay mount so frame 1 is never blocked
				setImmediate(() => {
					void refreshAll(ctx);
				});
			};
			mountTimer = setTimeout(finishMount, 0);
		} else {
			void refreshAll(ctx);
		}
		updateZenStatusBar(ctx);
	});

	pi.on("session_tree", async (_event, ctx) => {
		lastCtx = ctx;
		resetObservedContextBaseline(false, ctx.sessionManager?.getSessionId?.());
		restoreSessionState(ctx);
		view?.onCheckpointsChanged();
		await refreshAll(ctx);
	});

	pi.on("session_before_compact", async (event, ctx) => {
		lastCtx = ctx;
		const warn = formatAutoCompactionWarning("start", {
			reason: event.reason,
			tokensBefore: event.preparation?.tokensBefore,
			willRetry: event.willRetry,
		});
		if (warn) {
			view?.showToast(warn.message, 8000, warn.level);
			ctx.ui?.notify?.(warn.message, warn.level);
		}
	});

	pi.on("session_compact", async (event, ctx) => {
		lastCtx = ctx;
		resetObservedContextBaseline(true, ctx.sessionManager?.getSessionId?.());
		restoreSessionState(ctx);
		checkpoints.recordCompaction();
		view?.onCheckpointsChanged();
		const warn = formatAutoCompactionWarning("done", {
			reason: event.reason,
			tokensBefore: event.compactionEntry?.tokensBefore,
			willRetry: event.willRetry,
		});
		if (warn) {
			view?.showToast(warn.message, 8000, warn.level);
			ctx.ui?.notify?.(warn.message, warn.level);
		}
		await refreshAll(ctx);
	});

	pi.on("session_compact_failed", async (event, ctx) => {
		lastCtx = ctx;
		const warn = formatAutoCompactionWarning("failed", {
			reason: event.reason,
			errorMessage: event.errorMessage,
			aborted: event.aborted,
			willRetry: event.willRetry,
		});
		if (warn) {
			view?.showToast(warn.message, 8000, warn.level);
			ctx.ui?.notify?.(warn.message, warn.level);
		}
	});

	pi.on("input", async (event, ctx) => {
		if (ctx) lastCtx = ctx;
		if (!event.text) {
			return { action: "continue" as const };
		}
		if (!event.text.startsWith("/")) {
			const handoff = parseHandoffTrigger(event.text);
			if (handoff.matched) {
				await executeHandoff(event.text, ctx);
				return { action: "handled" as const };
			}
		}
		if (event.text.startsWith("/")) {
			return { action: "continue" as const };
		}
		const notify = !lazyPiEnabled && ctx?.hasUI ? (msg: string) => ctx.ui.notify(msg, "warning") : undefined;
		const skillRes = await expandSkillTagsForPrompt(event.text, ctx, notify);
		const threadRes = await expandThreadTagsForPrompt(skillRes.text, ctx, notify);
		if (skillRes.changed || threadRes.changed) {
			return { action: "transform" as const, text: threadRes.text, images: event.images };
		}
		return { action: "continue" as const };
	});

	pi.on("before_agent_start", async (event, ctx) => {
		if (ctx) {
			lastCtx = ctx;
			presetStore.setCwd(ctx.cwd);
		}
		// Live SuPi-compatible skill state enforcement (global <- project):
		// enabled -> model auto-invocation on; model-disabled -> manual /skill only; disabled -> removed
		if (Array.isArray(event.systemPromptOptions?.skills)) {
			let nextSkills = extensions.applyPromptSkillStates(
				event.systemPromptOptions.skills,
				ctx?.cwd,
			);
			if (appliedOnSkills || appliedVisibleSkills) {
				const allowed = new Set([...(appliedOnSkills ?? []), ...(appliedVisibleSkills ?? [])]);
				if (allowed.size > 0) {
					nextSkills = nextSkills.filter((s) => allowed.has(s.name));
				}
			}
			event.systemPromptOptions.skills = nextSkills;
		}
		extensions.clearPendingChanges();

		const systemPromptOverride = appliedSystemPrompt
			? event.systemPrompt
				? `${event.systemPrompt}\n\n${appliedSystemPrompt}`
				: appliedSystemPrompt
			: undefined;

		// Resolve @<preset-name> references in user prompts into a hidden structured preset context block
		// Strip injected <skill>...</skill> bodies before scanning so prose inside SKILL.md never triggers a preset
		const userPromptText =
			"prompt" in event && typeof event.prompt === "string" ? event.prompt : undefined;
		if (userPromptText && !userPromptText.includes(PRESET_CONTEXT_MARKER)) {
			const matchedPresets = extractReferencedPresets(
				formatPromptForDisplay(userPromptText),
				presetStore.getAll(),
			);
			if (matchedPresets.length > 0) {
				return {
					...(systemPromptOverride ? { systemPrompt: systemPromptOverride } : {}),
					message: {
						customType: "lazypi-subagent-presets",
						content: formatPresetContextBlock(matchedPresets, extensions.getMcpServers(), extensions.getSkills()),
						display: false,
						details: {
							presets: matchedPresets.map((p) => ({
								name: p.name,
								model: p.model,
								thinking: p.thinking,
								skills: p.skills,
								visibleSkills: p.visibleSkills ?? [],
								tools: p.tools,
								mcpServers: p.mcpServers,
							})),
						},
					},
				};
			}
		}
		if (systemPromptOverride) {
			return { systemPrompt: systemPromptOverride };
		}
	});

	pi.on("agent_start", async (_event, ctx) => {
		lastCtx = ctx;
		isStreaming = true;
		if (!activeTurnGitBaseline) {
			const latest = checkpoints.getLatest();
			if (latest?.streaming) {
				bindTurnGitBaseline(latest.id, ctx.cwd);
			} else {
				primePendingTurnGitBaseline(ctx.cwd);
			}
		}
		overlayTui?.requestRender();
		void refreshThreads(ctx);
	});

	pi.on("agent_end", async (_event, ctx) => {
		lastCtx = ctx;
		isStreaming = false;
		askUser.clear();
		checkpoints.onAgentEnd();
		checkHarnessContextCompactionDrop(ctx);
		flushStreamRender();
		updateZenStatusBar(ctx);
		void finalizeTurnGitDiff(ctx);
		void refreshGitNow(ctx);
		void refreshThreads(ctx);
	});

	pi.on("message_start", async (event) => {
		const msg = event.message as unknown as Record<string, unknown>;
		if (msg?.role === "user") {
			const ckpt = checkpoints.onUserPrompt(extractPlainMessageText(msg.content));
			bindTurnGitBaseline(ckpt.id, lastCtx?.cwd);
			view?.onNewTurnStarted();
			updateZenStatusBar();
		} else if (msg?.role === "assistant") {
			checkpoints.onAssistantStart(msg.content);
			flushStreamRender();
		}
	});

	pi.on("message_update", async (event) => {
		const msg = event.message as unknown as Record<string, unknown>;
		if (msg?.role === "assistant") {
			checkpoints.onAssistantUpdate(
				msg.content,
				event.assistantMessageEvent as unknown as Record<string, unknown> | undefined,
			);
			scheduleStreamRender();
		}
	});

	pi.on("message_end", async (event) => {
		const msg = event.message as unknown as Record<string, unknown>;
		if (msg?.role === "assistant") {
			checkpoints.onAssistantEnd(
				msg.content,
				msg.usage as Record<string, unknown> | undefined,
				{
					stopReason: typeof msg.stopReason === "string" ? msg.stopReason : undefined,
					errorMessage: typeof msg.errorMessage === "string" ? msg.errorMessage : undefined,
					model: typeof msg.model === "string" ? msg.model : lastCtx?.model?.id,
					thinkingLevel: pi.getThinkingLevel(),
					timestamp: typeof msg.timestamp === "number" ? msg.timestamp : Date.now(),
				},
			);
			const cacheTurn = checkpoints.getLastCacheTurnResult();
			if (cacheTurn?.isMiss && cacheTurn.breakEvent) {
				const pct = Math.round(cacheTurn.hitRate * 100);
				view?.showToast(`! Cache miss (${pct}% hit) · ${cacheTurn.breakEvent.detail}`, 5000);
			}
			flushStreamRender();
		}
	});

	// ── @juicesharp/rpiv-ask-user-question Event Bus Integration ────────────────

	const unsubAskPrompt = pi.events?.on?.(ASK_USER_PROMPT_EVENT, (payload) => {
		const prompt = askUser.onPrompt(payload);
		if (prompt) {
			checkpoints.onAskUserPrompt(
				prompt.toolCallId,
				describeAskUserTarget(undefined, prompt),
			);
			flushStreamRender();
		}
	});

	const unsubAskBlocked = pi.events?.on?.(ASK_USER_BLOCKED_EVENT, (payload) => {
		const blocked = askUser.onBlocked(payload);
		if (!blocked && overlayHandle && !getActiveSubmenu() && !hasOtherVisibleOverlay()) {
			overlayHandle.focus();
		}
		overlayTui?.requestRender();
	});

	pi.on("tool_execution_start", async (event) => {
		const args = (
			event.args && typeof event.args === "object"
				? (event.args as Record<string, unknown>)
				: {}
		) as Record<string, unknown>;
		if (isAskUserQuestionTool(event.toolName)) {
			askUser.onToolStart(event.toolCallId, args);
		}
		checkpoints.onToolStart(event.toolCallId, event.toolName, args);
		flushStreamRender();
	});

	pi.on("tool_execution_update", async (event) => {
		checkpoints.onToolUpdate(event.toolCallId, event.toolName, event.partialResult);
		scheduleStreamRender();
	});

	pi.on("tool_execution_end", async (event, ctx) => {
		lastCtx = ctx;
		if (isAskUserQuestionTool(event.toolName)) {
			askUser.onToolEnd(event.toolCallId);
		}
		checkpoints.onToolEnd(event.toolCallId, event.toolName, event.result, event.isError);
		flushStreamRender();
		const lower = event.toolName.toLowerCase();
		if (
			lower === "edit" ||
			lower === "write" ||
			lower === "bash" ||
			lower === "codemode" ||
			lower.includes("edit") ||
			lower.includes("write")
		) {
			void syncLiveTurnDiff(ctx.cwd);
			scheduleGitRefresh(ctx, 200);
		}
		if (
			lower === "subagent" ||
			lower === "subagent_resume" ||
			lower === "subagent_cancel" ||
			lower === "subagent_stop"
		) {
			void refreshThreads(ctx);
		}
	});

	// Observe direct `!` / `!!` shell commands without intercepting execution so
	// other extensions (e.g. SSH/remote bash) continue to handle user_bash unimpeded.
	pi.on("user_bash", (event, ctx) => {
		lastCtx = ctx;
		if (!activeUserBash || activeUserBash.command !== event.command) {
			beginUserBash(event.command, event.excludeFromContext, ctx, false);
		}
		return undefined;
	});

	pi.on("model_select", async (_event, ctx) => {
		lastCtx = ctx;
		overlayTui?.requestRender();
	});

	pi.on("thinking_level_select", async (_event, ctx) => {
		lastCtx = ctx;
		overlayTui?.requestRender();
	});

	// Keep LazyPi visible when extension prompts open: non-overlay prompts render inside LazyPi's
	// framed modal, while overlay prompts stack cleanly on top of LazyPi in pi-tui's overlayStack!
	pi.on("ui_prompt_start", async () => {
		overlayTui?.requestRender();
	});

	pi.on("ui_prompt_end", async () => {
		if (overlayHandle && !getActiveSubmenu() && !hasOtherVisibleOverlay() && !askUser.isBlocked()) {
			overlayHandle.focus();
		}
		void refreshAll();
		overlayTui?.requestRender();
	});

	pi.on("session_shutdown", async () => {
		workflowRuntime.dispose();
		btwSessionManager.dispose();
		stopThreadPolling();
		try {
			await emacsIpc?.stop();
		} catch {
			// ignore
		}
		emacsIpc = undefined;
		try {
			quotaTracker.stopPolling();
		} catch {
			// ignore
		}
		try {
			remoteManager.stopPolling();
		} catch {
			// ignore
		}
		clearActiveUserBashTimer();
		activeUserBash = undefined;
		disableMainScreenMouse();
		unsubAskPrompt?.();
		unsubAskBlocked?.();
		askUser.clear();
		view?.dispose?.();
		gitRefreshSeq++;
		if (mountTimer) {
			clearTimeout(mountTimer);
			mountTimer = undefined;
		}
		if (gitRefreshTimer) {
			clearTimeout(gitRefreshTimer);
			gitRefreshTimer = undefined;
		}
		if (streamRenderTimer) {
			clearTimeout(streamRenderTimer);
			streamRenderTimer = undefined;
		}
		if (overlayHandle) {
			overlayHandle.hide();
			overlayHandle = undefined;
		}
		editorContainer = undefined;
		capturedEditor = undefined;
		overlayMounted = false;
	});
}
