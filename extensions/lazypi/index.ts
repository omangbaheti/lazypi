import { basename } from "node:path";
import {
	CustomEditor,
	type ExtensionAPI,
	type ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import {
	fuzzyMatch,
	type Component,
	type EditorComponent,
	type OverlayHandle,
	type TUI,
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
	CHECKPOINT_ENTRY_TYPE,
	CheckpointStore,
	PIN_ENTRY_TYPE,
	UI_ENTRY_TYPE,
} from "./checkpoints.ts";
import { ExtensionsManager } from "./extensions-manager.ts";
import { FuzzyCommandEngine } from "./fuzzy-commands.ts";
import { emptyGitSummary, readGitSummary } from "./git.ts";
import { loadLazyPiConfig, saveLazyPiConfig } from "./persistence.ts";
import type { PromptSubmitEvent } from "./prompt-input.ts";
import type {
	ExtensionsTab,
	GitSummary,
	PersistedLazyPiConfig,
	SessionCheckpointEntry,
	SessionPinEntry,
	SessionUiStateEntry,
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

function formatCwdLabel(cwd: string): string {
	const home = process.env.HOME;
	if (home && cwd.startsWith(home)) {
		return `~${cwd.slice(home.length) || "/"}`;
	}
	return basename(cwd) || cwd;
}

export default function lazypi(pi: ExtensionAPI): void {
	let config: PersistedLazyPiConfig = loadLazyPiConfig();
	const checkpoints = new CheckpointStore();
	const askUser = new AskUserQuestionTracker();
	const extensions = new ExtensionsManager(pi, config, (patch) => {
		config = {
			...config,
			disabledSkills: patch.disabledSkills,
			disabledPlugins: patch.disabledPlugins,
			skillScope: patch.skillScope,
			skillSort: patch.skillSort,
		};
		saveLazyPiConfig(config);
	});

	let lastCtx: ExtensionContext | undefined;
	let overlayHandle: OverlayHandle | undefined;
	let overlayMounted = false;
	let overlayTui: TUI | undefined;
	let view: LazyPiWorkspaceView | undefined;
	let zenMode = config.zenMode;
	let isStreaming = false;
	let gitSummary: GitSummary = emptyGitSummary();
	let capturedEditor: EditorComponent | undefined;
	let editorContainer: { children: Component[] } | undefined;
	let lastSubmenuCommand = "";
	let autocompleteInstalled = false;
	let editorHookInstalled = false;
	let inputGuardInstalled = false;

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
		const height = measureBottomOverlayHeight();
		lastDockedOverlayHeight = height;
		if ((hasOtherVisibleOverlay() || height > 0) && !dockSyncScheduled) {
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
	let streamRenderTimer: ReturnType<typeof setTimeout> | undefined;
	let lastStreamRenderAt = 0;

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
		gitSummary = await readGitSummary(target.cwd);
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
	});

	const updateZenStatusBar = (ctx?: ExtensionContext) => {
		const target = ctx ?? lastCtx;
		if (!target || !target.hasUI) return;
		target.ui.setStatus("lazypi", undefined);
	};

	const refreshAll = async (ctx?: ExtensionContext) => {
		const target = ctx ?? lastCtx;
		if (!target) return;
		await Promise.all([
			extensions.refresh(target),
			readGitSummary(target.cwd).then((g) => {
				gitSummary = g;
			}),
		]);
		overlayTui?.requestRender();
	};

	const applyOverlayVisibility = () => {
		if (!overlayHandle) return;
		// LazyPi stays visible at all times (including in Zen mode and when Pi submenus open —
		// submenus render directly inside LazyPi's framed modal, and higher extension overlays
		// stack natively on top of LazyPi).
		overlayHandle.setHidden(false);
		if (!getActiveSubmenu() && !hasOtherVisibleOverlay() && !askUser.isBlocked()) {
			overlayHandle.focus();
		}
		overlayTui?.requestRender();
	};

	const setZenMode = (nextZen: boolean, ctx?: ExtensionContext) => {
		const target = ctx ?? lastCtx;
		zenMode = nextZen;
		persistConfig({ zenMode });
		appendUiEntry({ zenMode });
		view?.setZenMode(nextZen);
		applyOverlayVisibility();
		if (!nextZen && target) {
			// Refresh collapsed sidebar panels [1], [2], [3] immediately when expanding!
			void refreshAll(target);
		}
	};

	const expandCheckpointRefs = (raw: string): string => {
		return raw.replace(/@(c\d{2,})/gi, (match, id: string) => {
			const ckpt = checkpoints.getById(id.toLowerCase());
			if (!ckpt) return match;
			const detail = ckpt.summary ? ` — ${ckpt.summary}` : "";
			return `[Checkpoint ${ckpt.id}: ${ckpt.title}${detail}]`;
		});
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

		// 1. Handle /lazypi subcommands directly
		if (text === "/lazypi" || text.startsWith("/lazypi ")) {
			await runLazyPiCommand(text.slice("/lazypi".length).trim(), ctx);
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
			const allowed = ["off", "minimal", "low", "medium", "high", "xhigh"] as const;
			if ((allowed as readonly string[]).includes(lvl)) {
				pi.setThinkingLevel(lvl as (typeof allowed)[number]);
				view?.showToast(`Thinking → ${lvl}`);
				return;
			}
		}

		// 4. Built-in / extension slash commands via Pi's real editor.onSubmit
		//    Submenus (/settings, /model, /tree, /resume, /supi-settings, etc.) mount into
		//    Pi's editorContainer and render directly inside LazyPi's framed modal!
		if (text.startsWith("/") || text.startsWith("!")) {
			lastSubmenuCommand = text.split(/\s+/)[0] ?? text;
			resolveEditorContainer();
			if (capturedEditor?.onSubmit) {
				capturedEditor.onSubmit(text);
				overlayTui?.requestRender();
				return;
			}
		}

		// 5. Regular user message (expand @c05 checkpoint references cleanly)
		const expanded = expandCheckpointRefs(text);
		if (isStreaming || event.mode === "followUp") {
			pi.sendUserMessage(expanded, {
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
					view = new LazyPiWorkspaceView({
						tui,
						theme,
						checkpoints,
						extensions,
						fuzzy: fuzzyEngine,
						zenMode,
						extensionsCollapsed:
							restoredUi?.extensionsCollapsed ?? config.extensionsCollapsed,
						extensionsTab: restoredUi?.extensionsTab ?? config.extensionsTab,
						selectedCheckpointId: restoredUi?.selectedCheckpointId,
						outputTab: restoredUi?.outputTab,
						sidebarWidthRatio:
							restoredUi?.sidebarWidthRatio ?? config.sidebarWidthRatio,
						diffFilesWidthRatio:
							restoredUi?.diffFilesWidthRatio ?? config.diffFilesWidthRatio,
						callbacks: {
							onSubmitPrompt: (ev) => {
								void handlePromptSubmit(ev);
							},
							onToggleZen: () => {
								setZenMode(!zenMode);
							},
							onToggleExtCollapse: (collapsed) => {
								persistConfig({ extensionsCollapsed: collapsed });
								appendUiEntry({ extensionsCollapsed: collapsed });
							},
							onExtensionsTabChange: (tab: ExtensionsTab) => {
								persistConfig({ extensionsTab: tab });
								appendUiEntry({ extensionsTab: tab });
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
								lastCtx?.abort();
							},
							onRequestExit: () => {
								lastCtx?.shutdown();
							},
							getActiveSubmenu: () => getActiveSubmenu(),
							getBottomOverlayHeight: () => getBottomOverlayHeight(),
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
								const pct =
									usage && typeof usage.percent === "number"
										? `${Math.round(usage.percent)}%`
										: "—";
								const totalCost = checkpoints
									.getAll()
									.reduce((acc, item) => acc + (item.costUsd ?? 0), 0);
								return {
									cwd: c?.cwd ?? process.cwd(),
									cwdLabel: formatCwdLabel(c?.cwd ?? process.cwd()),
									modelLabel: c?.model ? c.model.id : "no-model",
									thinkingLevel: pi.getThinkingLevel(),
									contextLabel: `ctx ${pct}`,
									costLabel: `$${totalCost.toFixed(2)}`,
									streaming: isStreaming,
									awaitingUserAnswer: askUser.isBlocked(),
									askUserHeaders: askUser.getActiveHeaders(),
									askUserCount: askUser.getActivePrompts().length,
									git: gitSummary,
								};
							},
						},
					});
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
				overlayMounted = false;
				overlayHandle = undefined;
				overlayTui = undefined;
				view = undefined;
			});
	};

	const runLazyPiCommand = async (rawArgs: string, ctx: ExtensionContext) => {
		const arg = rawArgs.trim().toLowerCase();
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
		// Default `/lazypi`: open/un-zen LazyPi and refresh state!
		setZenMode(false, ctx);
		if (!overlayMounted) mountOverlay(ctx);
		await refreshAll(ctx);
	};

	const restoreSessionState = (ctx: ExtensionContext): SessionUiStateEntry | undefined => {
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

	// ── Register /lazypi Command & Ctrl+\ Zen Shortcut ────────────────────────

	pi.registerCommand("lazypi", {
		description: "Open LazyPi TUI or run subcommand (zen | skills | plugins | checkpoints | reload)",
		handler: async (args, ctx) => {
			lastCtx = ctx;
			await runLazyPiCommand(args, ctx);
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
		lastCtx = ctx;
		config = loadLazyPiConfig();
		const restoredUi = restoreSessionState(ctx);
		zenMode = restoredUi?.zenMode ?? config.zenMode;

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
			ctx.ui.onTerminalInput?.(() => {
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

		// 3. Refresh skills, plugins, and git status asynchronously so startup never stalls
		void refreshAll(ctx);

		// 4. Defer editor capture & overlay mount by one tick so other extensions (e.g. pi-open-tui)
		//    finish installing their editor/header/footer first and cannot steal focus afterwards!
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
				if (config.autoOpen) {
					mountOverlay(ctx, restoredUi);
				}
				applyOverlayVisibility();
				updateZenStatusBar(ctx);
			};
			mountTimer = setTimeout(finishMount, 0);
		}
		updateZenStatusBar(ctx);
	});

	pi.on("session_tree", async (_event, ctx) => {
		lastCtx = ctx;
		restoreSessionState(ctx);
		view?.onCheckpointsChanged();
		await refreshAll(ctx);
	});

	pi.on("session_compact", async (_event, ctx) => {
		lastCtx = ctx;
		restoreSessionState(ctx);
		view?.onCheckpointsChanged();
		await refreshAll(ctx);
	});

	pi.on("before_agent_start", async (event) => {
		// Live SuPi-compatible skill state enforcement (global <- project):
		// enabled -> model auto-invocation on; model-disabled -> manual /skill only; disabled -> removed
		if (Array.isArray(event.systemPromptOptions?.skills)) {
			event.systemPromptOptions.skills = extensions.applyPromptSkillStates(
				event.systemPromptOptions.skills,
			);
		}
		extensions.clearPendingChanges();
	});

	pi.on("agent_start", async (_event, ctx) => {
		lastCtx = ctx;
		isStreaming = true;
		overlayTui?.requestRender();
	});

	pi.on("agent_end", async (_event, ctx) => {
		lastCtx = ctx;
		isStreaming = false;
		askUser.clear();
		checkpoints.onAgentEnd();
		flushStreamRender();
		updateZenStatusBar(ctx);
		void readGitSummary(ctx.cwd).then((g) => {
			gitSummary = g;
			overlayTui?.requestRender();
		});
	});

	pi.on("message_start", async (event) => {
		const msg = event.message as unknown as Record<string, unknown>;
		if (msg?.role === "user") {
			const content = msg.content;
			const text =
				typeof content === "string"
					? content
					: Array.isArray(content)
						? content
								.map((b) =>
									b && typeof b === "object" && (b as { type?: string }).type === "text"
										? String((b as { text?: string }).text ?? "")
										: "",
								)
								.join("\n")
						: "";
			checkpoints.onUserPrompt(text);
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
				msg.usage as { totalTokens?: number; cost?: { total?: number } } | undefined,
				{
					stopReason: typeof msg.stopReason === "string" ? msg.stopReason : undefined,
					errorMessage: typeof msg.errorMessage === "string" ? msg.errorMessage : undefined,
				},
			);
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
			scheduleGitRefresh(ctx, 200);
		}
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
		unsubAskPrompt?.();
		unsubAskBlocked?.();
		askUser.clear();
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
		overlayMounted = false;
	});
}
