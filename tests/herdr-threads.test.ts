import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { SessionManager, type SessionInfo } from "@earendil-works/pi-coding-agent";
import { CheckpointStore } from "../extensions/lazypi/checkpoints.ts";
import { FuzzyCommandEngine } from "../extensions/lazypi/fuzzy-commands.ts";
import {
	HerdrBridge,
	isHerdrEnvironment,
	patchHerdrConfigToml,
	resolveHerdrConfigDir,
	resolveHerdrConfigPath,
	resolveHerdrSocketEndpoint,
	resolveHerdrSocketPath,
	shellQuotePosix,
	shellQuoteSessionPath,
	type HerdrRequestFn,
	type HerdrSnapshot,
} from "../extensions/lazypi/herdr-bridge.ts";
import {
	buildThreadTree,
	consumePendingThreadPrompt,
	countThreadAttention,
	createFreshThreadSession,
	createParallelForkSession,
	detectSubagentContext,
	extractSubagentLinksFromEntries,
	findAttentionThread,
	findNextThread,
	findParentThread,
	formatDisplayDir,
	fuzzyFindDirectories,
	getBulkResolvableChildThreads,
	getVisibleThreadNodes,
	listDirectoryCompletions,
	listWorkspaceThreadTree,
	loadThreadStore,
	markThreadResolved,
	markThreadUnresolved,
	normalizeCollapseKey,
	normalizeThreadPath,
	readThreadUiSync,
	resolveBaseDirectory,
	resolveProjectRoot,
	resolveSharedThreadsLeader,
	slugifyBranchName,
	writePendingThreadPrompt,
	writeThreadUiSync,
} from "../extensions/lazypi/threads.ts";
import type { Checkpoint, ThreadNode } from "../extensions/lazypi/types.ts";
import { LazyPiWorkspaceView } from "../extensions/lazypi/workspace-view.ts";

function stripAnsi(str: string): string {
	return str.replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, "").replace(/\x1b_pi:[^\x07]*\x07/g, "");
}

test("patchHerdrConfigToml hides sidebar, preserves theme/custom prefix, and is idempotent", () => {
	const initial = `[theme]
name = "tokyo-night"

[ui]
sidebar_width = 28
`;
	const first = patchHerdrConfigToml(initial);
	assert.equal(first.changed, true);
	assert.ok(first.nextToml.includes('name = "tokyo-night"'));
	assert.ok(first.nextToml.includes("sidebar_start_collapsed = true"));
	assert.ok(first.nextToml.includes('sidebar_collapsed_mode = "hidden"'));
	assert.ok(first.nextToml.includes("hide_tab_bar_when_single_tab = false"));
	assert.ok(first.nextToml.includes('pane_borders = "off"'));
	assert.ok(first.nextToml.includes("pane_outer_borders = false"));
	assert.ok(first.nextToml.includes('prefix = "ctrl+space"'));

	// Second pass must be a no-op
	const second = patchHerdrConfigToml(first.nextToml);
	assert.equal(second.changed, false);
	assert.equal(second.nextToml, first.nextToml);

	// Custom user prefix must not be clobbered
	const customPrefix = `[keys]
prefix = "ctrl+a"
`;
	const third = patchHerdrConfigToml(customPrefix);
	assert.ok(third.nextToml.includes('prefix = "ctrl+a"'));
	assert.ok(!third.nextToml.includes('prefix = "ctrl+space"'));
});

test("HerdrBridge gates availability on Herdr env and speaks protocol RPCs cleanly", async () => {
	const calls: Array<{ method: string; params: Record<string, unknown> }> = [];
	const mockRequest: HerdrRequestFn = async (method, params) => {
		calls.push({ method, params });
		if (method === "session.snapshot") {
			return {
				ok: true,
				result: {
					snapshot: {
						focused_workspace_id: "ws-1",
						focused_tab_id: "tab-1",
						focused_pane_id: "pane-1",
						workspaces: [{ workspace_id: "ws-1", name: "lazypi", cwd: "/repo" }],
						tabs: [{ tab_id: "tab-1", workspace_id: "ws-1", label: "main" }],
						panes: [{ pane_id: "pane-1", tab_id: "tab-1", workspace_id: "ws-1", cwd: "/repo" }],
						agents: [],
					},
				},
			};
		}
		if (method === "workspace.create") {
			return {
				ok: true,
				result: {
					workspace: { workspace_id: "ws-2", active_tab_id: "tab-ws-2" },
					root_pane: { pane_id: "pane-ws-2" },
				},
			};
		}
		if (method === "tab.create") {
			return {
				ok: true,
				result: { tab: { tab_id: "tab-2" }, root_pane: { pane_id: "pane-2" } },
			};
		}
		if (method === "worktree.create") {
			return {
				ok: true,
				result: {
					worktree: { path: "/repo/.worktrees/auth-fix" },
					workspace: { workspace_id: "ws-1" },
					tab: { tab_id: "tab-3" },
					root_pane: { pane_id: "pane-3" },
				},
			};
		}
		return { ok: true, result: {} };
	};

	const bridge = new HerdrBridge({
		socketPath: "/nonexistent/herdr.sock",
		requestFn: mockRequest,
		platform: "linux",
	});
	assert.equal(bridge.isAvailable({}), false);
	assert.equal(bridge.isAvailable({ TERM_PROGRAM: "herdr" }), true);

	const snap = await bridge.getSnapshot();
	assert.ok(snap);
	assert.equal(bridge.resolveCurrentWorkspaceId(snap, {}), "ws-1");

	const spawned = await bridge.spawnSessionInNewTab({
		workspaceId: "ws-1",
		cwd: "/repo",
		label: "Auth Fork",
		sessionPath: "/sessions/auth fork.jsonl",
		focus: false,
	});
	assert.equal(spawned.ok, true);
	assert.equal(spawned.paneId, "pane-2");
	const sendCall = calls.find((c) => c.method === "pane.send_text");
	assert.ok(sendCall);
	assert.equal(sendCall!.params.text, `pi --session ${shellQuotePosix("/sessions/auth fork.jsonl")}`);
	assert.ok(calls.some((c) => c.method === "pane.send_keys"));

	const wt = await bridge.createWorktree({
		workspaceId: "ws-1",
		cwd: "/repo",
		branch: "fork/auth-fix",
		label: "Auth Fix",
		focus: false,
	});
	assert.equal(wt.ok, true);
	assert.equal(wt.worktreePath, "/repo/.worktrees/auth-fix");
	assert.equal(wt.paneId, "pane-3");

	const wsSpawned = await bridge.spawnSessionInNewWorkspace({
		cwd: "/repo",
		label: "Subagent 1",
		sessionPath: "/sessions/sub-1.jsonl",
		focus: true,
	});
	assert.equal(wsSpawned.ok, true);
	assert.equal(wsSpawned.workspaceId, "ws-2");
	assert.equal(wsSpawned.paneId, "pane-ws-2");
	assert.equal(await bridge.focusThreadPane("pane-ws-2", "ws-2", "tab-ws-2"), true);
	assert.ok(calls.some((c) => c.method === "workspace.focus" && c.params.workspace_id === "ws-2"));

	assert.equal(await bridge.focusPane("pane-2"), true);
	assert.equal(await bridge.closePane("pane-2"), true);
});

test("threads.ts builds hierarchical main/fork/subagent tree with Herdr states, resolve/park, and Style B nav", () => {
	const mainPath = normalizeThreadPath("/sessions/main.jsonl");
	const forkPath = normalizeThreadPath("/sessions/fork-auth.jsonl");
	const sub1Path = normalizeThreadPath("/sessions/sub-research.jsonl");
	const sub2Path = normalizeThreadPath("/sessions/sub-audit.jsonl");

	const now = Date.now();
	const sessions: SessionInfo[] = [
		{
			id: "main-1",
			path: mainPath,
			cwd: "/repo",
			name: "Main thread",
			firstMessage: "Design Herdr integration",
			created: new Date(now - 60_000),
			modified: new Date(now - 1_000),
			messageCount: 10,
			allMessagesText: "",
		},
		{
			id: "fork-1",
			path: forkPath,
			cwd: "/repo/.worktrees/auth",
			parentSessionPath: mainPath,
			name: "Auth worktree",
			firstMessage: "Refactor OAuth flow",
			created: new Date(now - 40_000),
			modified: new Date(now - 500),
			messageCount: 4,
			allMessagesText: "",
		},
	];

	const parentEntries: Array<Record<string, unknown>> = [
		{
			type: "message",
			message: {
				role: "toolResult",
				toolName: "subagent",
				details: {
					name: "herdr-research-1",
					model: "claude-sonnet-5-5",
					sessionFile: sub1Path,
					exitCode: 0,
				},
				content: [{ type: "text", text: "Research completed cleanly" }],
			},
		},
		{
			type: "custom_message",
			customType: "subagent_result",
			details: {
				name: "herdr-audit-2",
				model: "gemini-4-neon",
				sessionFile: sub2Path,
				exitCode: 1,
				error: "timeout",
			},
			content: "Subagent error: timeout",
		},
	];

	const links = extractSubagentLinksFromEntries(mainPath, parentEntries);
	assert.equal(links.length, 2);
	assert.equal(links[0]!.name, "herdr-research-1");
	assert.equal(links[0]!.status, "done");
	assert.equal(links[1]!.name, "herdr-audit-2");
	assert.equal(links[1]!.status, "error");

	const snapshot: HerdrSnapshot = {
		focused_workspace_id: "ws-1",
		focused_tab_id: "tab-1",
		focused_pane_id: "pane-main",
		workspaces: [{ workspace_id: "ws-1", name: "lazypi", cwd: "/repo" }],
		tabs: [
			{ tab_id: "tab-1", workspace_id: "ws-1", label: "Main" },
			{ tab_id: "tab-2", workspace_id: "ws-1", label: "Auth" },
		],
		panes: [
			{
				pane_id: "pane-main",
				tab_id: "tab-1",
				workspace_id: "ws-1",
				cwd: "/repo",
				agent_status: "idle",
				agent_session: { value: mainPath },
			},
			{
				pane_id: "pane-fork",
				tab_id: "tab-2",
				workspace_id: "ws-1",
				cwd: "/repo/.worktrees/auth",
				agent_status: "blocked",
				agent_session: { value: forkPath },
			},
		],
		agents: [],
	};

	const tree = buildThreadTree({
		sessions,
		herdrSnapshot: snapshot,
		subagentLinks: links,
		currentSessionFile: mainPath,
		currentSessionId: "main-1",
		currentSessionName: "Main thread",
		currentCwd: "/repo",
		currentPaneId: "pane-main",
	});

	// Main root at depth 0, with fork + 2 auto-exited subagents nested underneath at depth 1
	assert.equal(tree.length, 4);
	assert.equal(tree[0]!.sessionPath, mainPath);
	assert.equal(tree[0]!.depth, 0);
	assert.equal(tree[0]!.isCurrent, true);
	const forkNode = tree.find((n) => n.sessionPath === forkPath)!;
	assert.equal(forkNode.kind, "fork");
	assert.equal(forkNode.depth, 1);
	assert.equal(forkNode.status, "blocked");
	assert.equal(forkNode.paneId, "pane-fork");

	const sub1 = tree.find((n) => n.sessionPath === sub1Path)!;
	assert.equal(sub1.kind, "subagent");
	assert.equal(sub1.depth, 1);
	assert.equal(sub1.status, "done");
	assert.equal(sub1.paneId, undefined); // lightweight auto-exited

	// Attention counts & Style B helpers
	const counts = countThreadAttention(tree);
	assert.equal(counts.blocked, 1);
	assert.equal(counts.done, 1);
	assert.equal(counts.active, 4);
	assert.equal(findAttentionThread(tree, mainPath)?.sessionPath, forkPath);
	assert.equal(findParentThread(tree, forkPath)?.sessionPath, mainPath);
	assert.equal(findNextThread(tree, mainPath, 1)?.sessionPath, tree[1]!.sessionPath);

	// Bulk-resolvable children under main includes done subagent (not blocked fork!)
	const bulk = getBulkResolvableChildThreads(tree, mainPath);
	assert.equal(bulk.some((n) => n.sessionPath === sub1Path), true);
	assert.equal(bulk.some((n) => n.sessionPath === forkPath), false);

	// Collapsing main hides children in Project view (and keeps project header + main in Global view)
	const collapsed = new Set([mainPath]);
	assert.equal(getVisibleThreadNodes(tree, "project", collapsed).length, 1);
	assert.equal(getVisibleThreadNodes(tree, "global", collapsed).length, 2);
	assert.equal(slugifyBranchName("Auth Flow / OAuth2 Fix!"), "fork/auth-flow-oauth2-fix");
	assert.equal(slugifyBranchName("Fresh Cleanup", "thread"), "thread/fresh-cleanup");
});

test("createParallelForkSession writes isolated branch without mutating source session and persists BOM-safe store", () => {
	const dir = mkdtempSync(join(tmpdir(), "lazypi-parallel-fork-"));
	try {
		const sessionDir = join(dir, "sessions");
		const storePath = join(dir, "lazypi-threads.json");
		const sm = SessionManager.create(dir, sessionDir);
		const u1 = sm.appendMessage({
			role: "user",
			content: [{ type: "text", text: "First prompt" }],
			timestamp: Date.now(),
		});
		const a1 = sm.appendMessage({
			role: "assistant",
			content: [{ type: "text", text: "First reply" }],
			api: "anthropic-messages",
			provider: "anthropic",
			model: "claude-sonnet-5-5",
			usage: { input: 10, output: 10, cacheRead: 0, cacheWrite: 0, totalTokens: 20, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
			stopReason: "stop",
			timestamp: Date.now(),
		});
		const sourceFile = sm.getSessionFile()!;
		const sourceBefore = readFileSync(sourceFile, "utf8");

		// Pre-seed store with UTF-8 BOM to ensure BOM-safe loading
		writeFileSync(storePath, "\uFEFF" + JSON.stringify({ version: 1, resolved: {}, metadata: {} }), "utf8");
		const store = loadThreadStore(storePath);

		const created = createParallelForkSession({
			sourceSessionFile: sourceFile,
			entryId: a1 || u1,
			name: "Parallel Worktree Auth",
			targetCwd: "/repo/.worktrees/auth",
			sessionDir,
			sourceCheckpointId: "c01",
			worktreeBranch: "fork/parallel-worktree-auth",
			worktreePath: "/repo/.worktrees/auth",
			store,
			storePath,
		});

		assert.equal(created.ok, true);
		assert.ok(created.sessionPath);
		assert.notEqual(created.sessionPath, sourceFile);
		// Original session file must be byte-for-byte untouched!
		assert.equal(readFileSync(sourceFile, "utf8"), sourceBefore);

		const newLines = readFileSync(created.sessionPath!, "utf8").trim().split("\n");
		const header = JSON.parse(newLines[0]!) as Record<string, unknown>;
		assert.equal(header.type, "session");
		assert.equal(header.cwd, "/repo/.worktrees/auth");
		assert.equal(header.parentSession, sourceFile);
		assert.ok(newLines.some((l) => l.includes("Parallel Worktree Auth")));

		// Resolve & unresolve persistence round-trip
		markThreadResolved(store, created.sessionPath!, { name: "Parallel Worktree Auth", kind: "fork" }, storePath);
		const reloaded1 = loadThreadStore(storePath);
		assert.ok(reloaded1.resolved[created.sessionPath!]);
		markThreadUnresolved(reloaded1, created.sessionPath!, storePath);
		const reloaded2 = loadThreadStore(storePath);
		assert.equal(reloaded2.resolved[created.sessionPath!], undefined);

		// Fresh parallel thread writes header + session_info directly to disk
		const fresh = createFreshThreadSession({
			name: "Clean Scratchpad",
			targetCwd: dir,
			sessionDir,
			store: reloaded2,
			storePath,
		});
		assert.equal(fresh.ok, true);
		assert.ok(fresh.sessionPath);
		const reopened = SessionManager.open(fresh.sessionPath!, sessionDir);
		assert.equal(reopened.getSessionName(), "Clean Scratchpad");
		assert.equal(reopened.getCwd(), dir);

		// Base directory helpers: ~ formatting, resolution, validation, and Tab completion
		const alphaDir = join(dir, "alpha-app");
		const alpineDir = join(dir, "alpine-cli");
		mkdirSync(alphaDir);
		mkdirSync(alpineDir);
		assert.equal(formatDisplayDir(alphaDir, dir), "~/alpha-app");
		assert.deepEqual(resolveBaseDirectory("~/alpha-app", dir, dir), { ok: true, path: alphaDir });
		assert.equal(resolveBaseDirectory("~/does-not-exist", dir, dir).ok, false);
		assert.deepEqual(listDirectoryCompletions("~/alp", dir, dir), ["~/alpha-app", "~/alpine-cli"]);
		const fuzzyHits = fuzzyFindDirectories("ap", dir, { home: dir });
		assert.ok(fuzzyHits.includes("~/alpha-app"));
		const fuzzyCli = fuzzyFindDirectories("cli", dir, { home: dir });
		assert.equal(fuzzyCli[0], "~/alpine-cli");

		// Thread UI handoff sync round-trip
		writeThreadUiSync(
			reloaded2,
			{
				lastVisitedPath: sourceFile,
				targetSessionPath: fresh.sessionPath,
				activeFocus: "session",
				threadFilter: "active",
				collapsedPaths: [sourceFile],
				sidebarWidthRatio: 0.28,
				zenMode: false,
				handedOffAt: 123456789,
			},
			storePath,
		);
		const readBackSync = readThreadUiSync(storePath);
		assert.equal(readBackSync?.lastVisitedPath, sourceFile);
		assert.equal(readBackSync?.targetSessionPath, fresh.sessionPath);
		assert.equal(readBackSync?.sidebarWidthRatio, 0.28);

		// Pending cross-pane prompt IPC round-trip (only target consumes once)
		writePendingThreadPrompt(
			reloaded2,
			{
				id: "p-1",
				targetSessionPath: fresh.sessionPath!,
				text: "follow up in fresh thread",
				mode: "prompt",
				createdAt: Date.now(),
			},
			storePath,
		);
		assert.equal(consumePendingThreadPrompt(sourceFile, storePath), undefined);
		const consumed = consumePendingThreadPrompt(fresh.sessionPath, storePath);
		assert.equal(consumed?.text, "follow up in fresh thread");
		assert.equal(consumePendingThreadPrompt(fresh.sessionPath, storePath), undefined);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("LazyPiWorkspaceView [1] Threads supports Style B Vim chords, Ctrl+T switcher, n/N forks, resolve/history, and keeps single g scroll", () => {
	const checkpoints = new CheckpointStore();
	checkpoints.onUserPrompt("Build unified Herdr thread tree");
	checkpoints.onAssistantEnd([
		{
			type: "text",
			text: Array.from({ length: 40 }, (_, i) => `Line ${i + 1} of detailed output`).join("\n"),
		},
	]);
	checkpoints.onAgentEnd();

	const threads: ThreadNode[] = [
		{
			sessionPath: "/s/main.jsonl",
			sessionId: "main",
			name: "Main thread",
			kind: "main",
			cwd: "/repo",
			depth: 0,
			isCurrent: true,
			status: "idle",
			paneId: "pane-main",
			resolved: false,
			messageCount: 12,
			modifiedMs: 3000,
			isLastSibling: true,
			ancestorHasNext: [],
		},
		{
			sessionPath: "/s/fork-wt.jsonl",
			sessionId: "fork-wt",
			parentSessionPath: "/s/main.jsonl",
			name: "Auth worktree",
			kind: "fork",
			cwd: "/repo/.worktrees/auth",
			worktreeBranch: "fork/auth",
			worktreePath: "/repo/.worktrees/auth",
			depth: 1,
			isCurrent: false,
			status: "blocked",
			paneId: "pane-fork",
			resolved: false,
			messageCount: 5,
			modifiedMs: 2500,
			isLastSibling: false,
			ancestorHasNext: [false],
		},
		{
			sessionPath: "/s/sub-1.jsonl",
			sessionId: "sub-1",
			parentSessionPath: "/s/main.jsonl",
			name: "herdr-research-1",
			kind: "subagent",
			cwd: "/repo",
			model: "claude-sonnet-5-5",
			depth: 1,
			isCurrent: false,
			status: "done",
			resolved: false,
			messageCount: 2,
			modifiedMs: 2000,
			isLastSibling: true,
			ancestorHasNext: [false],
		},
		{
			sessionPath: "/s/archived.jsonl",
			sessionId: "archived",
			parentSessionPath: "/s/main.jsonl",
			name: "Old spike",
			kind: "fork",
			cwd: "/repo",
			depth: 1,
			isCurrent: false,
			status: "parked",
			resolved: true,
			resolvedAtMs: 1500,
			messageCount: 3,
			modifiedMs: 1000,
			isLastSibling: true,
			ancestorHasNext: [false],
		},
	];

	const activated: ThreadNode[] = [];
	const resolved: ThreadNode[] = [];
	const unresolved: ThreadNode[] = [];
	const bulkParents: string[] = [];
	const forkSubmissions: Array<{ id: string; name: string; worktree?: boolean }> = [];
	const newThreads: Array<{ name: string; worktree?: boolean; cwd?: string }> = [];
	const mainPrompts: string[] = [];
	const threadPrompts: Array<{ sessionPath: string; text: string }> = [];

	const previewStore = new CheckpointStore();
	previewStore.onUserPrompt("Worktree preview prompt");
	previewStore.onAssistantEnd([{ type: "text", text: "Previewing worktree thread output in [4]!" }]);
	previewStore.onAgentEnd();
	const fakePreview: Checkpoint[] = [...previewStore.getAll()];

	const mockTui = {
		terminal: { columns: 140, rows: 36 },
		requestRender() {},
	} as any;
	const mockTheme = {
		fg: (_c: string, s: string) => s,
		bg: (_c: string, s: string) => s,
		bold: (s: string) => s,
	} as any;
	const extensions = {
		getSkills: () => [],
		getPlugins: () => [],
		getMcpServers: () => [],
		getMcpTotalToolCount: () => 0,
		getPendingChangeCount: () => 0,
		getEnabledSkillCount: () => 0,
		areAllSkillsDisabled: () => false,
		getSkillGroups: () => [],
		getCounts: () => ({
			enabledSkills: 0,
			totalSkills: 0,
			enabledPlugins: 0,
			totalPlugins: 0,
			enabledMcp: 0,
			totalMcp: 0,
		}),
	} as any;

	const view = new LazyPiWorkspaceView({
		tui: mockTui,
		theme: mockTheme,
		checkpoints,
		extensions,
		fuzzy: new FuzzyCommandEngine(),
		callbacks: {
			onSubmitPrompt(ev) {
				mainPrompts.push(ev.text);
			},
			onSubmitPromptToThread(node, ev) {
				threadPrompts.push({ sessionPath: node.sessionPath, text: ev.text });
			},
			onToggleZen() {},
			onToggleExtCollapse() {},
			onExtensionsTabChange() {},
			onPinCheckpoint() {},
			onRefreshAll: async () => {},
			onReloadSession() {},
			onAbortStreaming() {},
			onRequestExit() {},
			onCopyText: async () => true,
			getThreadTree: () => threads,
			getForkPreviewCheckpoints: () => fakePreview,
			onActivateThread: (node) => activated.push(node),
			onResolveThread: (node) => resolved.push(node),
			onUnresolveThread: (node) => unresolved.push(node),
			onBulkResolveThreads: (parent) => bulkParents.push(parent),
			onForkCheckpoint: (id, name, opts) =>
				forkSubmissions.push({ id, name, worktree: opts?.worktree }),
			onCreateThread: (name, opts) =>
				newThreads.push({ name, worktree: opts?.worktree, cwd: opts?.cwd }),
			getSessionMeta: () => ({
				cwd: "/repo",
				cwdLabel: "lazypi",
				modelLabel: "claude-opus-5-5",
				thinkingLevel: "high",
				contextLabel: "10k/1m",
				costLabel: "$0.01",
				streaming: false,
				awaitingUserAnswer: false,
				askUserHeaders: [],
				askUserCount: 0,
				git: {
					isRepo: true,
					branch: "main",
					staged: 0,
					unstaged: 0,
					untracked: 0,
					insertions: 0,
					deletions: 0,
					files: [],
				},
			}),
		},
	});

	// 1. Initial render (focused on [2] Checkpoints) auto-minimizes [1] Threads (still showing !1 badge) and [3] Extensions
	const minFrame = stripAnsi(view.render(140).join("\n"));
	assert.ok(minFrame.includes("[1]"));
	assert.ok(minFrame.includes("!1"));
	assert.equal(view.isThreadsMinimized(), true);
	assert.equal(view.isExtensionsEffectivelyCollapsed(), true);

	// Focusing [1] Threads auto-expands it to full [1] Global · Proj · Hist(1) tree
	view.handleInput("1");
	assert.equal(view.isThreadsMinimized(), false);
	const frame1 = stripAnsi(view.render(140).join("\n"));
	assert.ok(frame1.includes("[1] Global"));
	assert.ok(frame1.includes("Proj"));
	assert.ok(frame1.includes("Hist(1)"));
	assert.ok(frame1.includes("Auth worktree"));
	assert.ok(frame1.includes("herdr-research-1"));
	assert.ok(frame1.includes("!1"));

	// 2. Move down to Auth worktree -> live-previews in BOTH [2] Checkpoints & [4] Output
	view.handleInput("j");
	const previewFrame = stripAnsi(view.render(140).join("\n"));
	assert.ok(previewFrame.includes("Worktree preview prompt"), "[2] should preview highlighted thread checkpoints");
	assert.ok(previewFrame.includes("preview"), "[2] should display preview badge");
	assert.ok(previewFrame.includes("Previewing worktree thread output in [4]!"));

	// Export & apply uiSync handoff preserves lastVisitedPath so gl hops back cleanly
	const handoff = view.exportThreadUiSync("/s/fork-wt.jsonl");
	assert.equal(handoff.lastVisitedPath, "/s/main.jsonl");
	assert.equal(handoff.activeFocus, "output");
	const applied = view.applyThreadUiSync(
		{ ...handoff, lastVisitedPath: "/s/sub-1.jsonl", targetSessionPath: "/s/main.jsonl" },
		"/s/main.jsonl",
	);
	assert.equal(applied, true);
	view.handleInput("g");
	view.handleInput("l");
	assert.equal(activated.at(-1)?.sessionPath, "/s/sub-1.jsonl", "gl should hop to synced lastVisitedPath");

	// Re-select Auth worktree, enter prompt box (i) -> stays locked onto Auth worktree & sends input there!
	view.handleInput("1");
	view.handleInput("j");
	view.handleInput("i");
	const promptTargetFrame = stripAnsi(view.render(140).join("\n"));
	assert.ok(promptTargetFrame.includes("Previewing worktree thread output in [4]!"), "entering prompt must not snap back to active thread");
	assert.ok(promptTargetFrame.includes("Worktree preview prompt"), "[2] stays on focused thread while typing prompt");
	assert.ok(promptTargetFrame.includes("Auth worktree"), "prompt box displays target thread label");
	for (const ch of "ship oauth") view.handleInput(ch);
	view.handleInput("\r");
	assert.equal(mainPrompts.length, 0, "must NOT send prompt to active thread when another thread is focused in [1]");
	assert.deepEqual(threadPrompts, [{ sessionPath: "/s/fork-wt.jsonl", text: "ship oauth" }]);

	// Pressing Enter in [1] Threads still activates Auth worktree
	view.handleInput("\r");
	assert.equal(activated.at(-1)?.sessionPath, "/s/fork-wt.jsonl");

	// 3. x resolves highlighted thread; X bulk-resolves completed children
	view.handleInput("x");
	assert.equal(resolved.at(-1)?.sessionPath, "/s/fork-wt.jsonl");
	view.handleInput("X");
	assert.equal(bulkParents.at(-1), "/s/main.jsonl");

	// 4. H switches to History tab -> shows Old spike -> u restores it
	view.handleInput("H");
	const histFrame = stripAnsi(view.render(140).join("\n"));
	assert.ok(histFrame.includes("Old spike"));
	view.handleInput("u");
	assert.equal(unresolved.at(-1)?.sessionPath, "/s/archived.jsonl");
	view.handleInput("H"); // back to Active

	// 5. Style B Vim chords: gt, ga, gp, gl, gH
	view.handleInput("4"); // focus Output
	view.handleInput("g");
	view.handleInput("t");
	assert.equal(activated.at(-1)?.sessionPath, "/s/fork-wt.jsonl");

	view.handleInput("g");
	view.handleInput("a");
	assert.equal(activated.at(-1)?.sessionPath, "/s/fork-wt.jsonl");

	view.handleInput("g");
	view.handleInput("H");
	assert.equal(view.getThreadFilter(), "history");
	view.handleInput("g");
	view.handleInput("H");
	assert.equal(view.getThreadFilter(), "global");

	// 6. Single-key g still scrolls [4] Output to top immediately
	view.handleInput("4");
	view.handleInput("G"); // jump to bottom
	const bottomFrame = stripAnsi(view.render(140).join("\n"));
	assert.ok(bottomFrame.includes("Line 40 of detailed output"));
	view.handleInput("g"); // immediate scroll to top
	const topFrame = stripAnsi(view.render(140).join("\n"));
	assert.ok(topFrame.includes("Line 1 of detailed output"));

	// 7. Ctrl+T fuzzy Thread Switcher across Active + History (resolved -> unresolve & reopen, active -> activate)
	const unresolvedBefore = unresolved.length;
	view.handleInput("\x14"); // Ctrl+T
	const pickerRaw = view.render(140).join("\n");
	assert.ok(pickerRaw.includes("\x1b_pi:c\x07"), "search box should emit live cursor marker");
	const pickerFrame = stripAnsi(pickerRaw);
	assert.ok(pickerFrame.includes("Threads (Ctrl+T)"));
	assert.ok(!pickerFrame.includes("THREAD "));
	assert.ok(pickerFrame.includes("Old spike"));
	for (const ch of "spike") view.handleInput(ch);
	view.handleInput("\r");
	assert.equal(unresolved.length, unresolvedBefore + 1);
	assert.equal(unresolved.at(-1)?.sessionPath, "/s/archived.jsonl");

	view.handleInput("\x14"); // Ctrl+T on active auto-exited subagent
	for (const ch of "research") view.handleInput(ch);
	view.handleInput("\r");
	assert.equal(activated.at(-1)?.sessionPath, "/s/sub-1.jsonl");

	// 8. n/N in [2] Checkpoints open parallel fork & worktree fork modals (f/F no longer split)
	view.handleInput("2"); // focus Checkpoints
	view.handleInput("f");
	assert.equal(view.isForkModalOpen(), false, "f in Checkpoints must no longer open fork modal");
	view.handleInput("N");
	const wtModal = stripAnsi(view.render(140).join("\n"));
	assert.ok(wtModal.includes("Worktree Fork c01"));
	assert.equal(wtModal.includes("(N)"), false, "Fork modal title should omit redundant hotkey suffix");
	assert.ok(wtModal.includes("Worktree"));
	for (const ch of "wt-exp") view.handleInput(ch);
	view.handleInput("\r");
	assert.deepEqual(forkSubmissions.at(-1), { id: "c01", name: "wt-exp", worktree: true });

	// n opens regular parallel fork modal, Tab toggles it to worktree!
	view.handleInput("n");
	const regModal = stripAnsi(view.render(140).join("\n"));
	assert.ok(regModal.includes("Fork Checkpoint c01"));
	assert.equal(regModal.includes("(n)"), false, "Fork modal title should omit redundant hotkey suffix");
	assert.equal(regModal.includes("From"), false, "Fork modal should omit redundant From source row and separator");
	assert.equal(regModal.includes("Fork of"), false, "Fork modal should omit grey placeholder text beside Name");
	view.handleInput("\t");
	const toggledModal = stripAnsi(view.render(140).join("\n"));
	assert.ok(toggledModal.includes("Worktree Fork c01"));
	view.handleInput("\x1b"); // Esc

	// 9. n/N create fresh parallel threads with selectable base DIR & worktree MODE
	view.handleInput("1"); // focus [1] Threads
	view.handleInput("n");
	const newModal = stripAnsi(view.render(140).join("\n"));
	assert.ok(newModal.includes("New Thread"));
	assert.equal(newModal.includes("(n)"), false, "New Thread modal title should omit redundant hotkey suffix");
	assert.equal(newModal.includes("▶"), false, "New Thread modal should not show redundant ▶ arrow alongside accent highlight");
	assert.equal(newModal.includes("New thread"), false, "New Thread modal should omit grey placeholder text beside Name");
	assert.ok(newModal.includes("Dir"));
	assert.ok(newModal.includes("/repo"));
	assert.ok(newModal.includes("Same dir"));
	assert.ok(!newModal.includes("TYPE"));
	assert.ok(!newModal.includes("Keeps current thread alive"));
	for (const ch of "fresh-api") view.handleInput(ch);
	// Down arrow moves to DIR, Ctrl+U clears, type custom base dir
	view.handleInput("\x1b[B");
	view.handleInput("\x15");
	for (const ch of "~/other-repo") view.handleInput(ch);
	view.handleInput("\r");
	assert.deepEqual(newThreads.at(-1), { name: "fresh-api", worktree: undefined, cwd: "~/other-repo" });

	// Bare fuzzy query in DIR resolves directly to matching directory from dropdown on Enter
	view.handleInput("n");
	view.handleInput("\x1b[B"); // Down -> DIR
	view.handleInput("\x15"); // Ctrl+U -> clear
	for (const ch of "auth") view.handleInput(ch);
	const fuzzyModal = stripAnsi(view.render(140).join("\n"));
	assert.ok(fuzzyModal.includes("/repo/.worktrees/auth"));
	view.handleInput("\r");
	assert.deepEqual(newThreads.at(-1), {
		name: "New thread",
		worktree: undefined,
		cwd: "/repo/.worktrees/auth",
	});

	// N opens fresh worktree thread modal
	view.handleInput("N");
	const newWtModal = stripAnsi(view.render(140).join("\n"));
	assert.ok(newWtModal.includes("New Worktree Thread"));
	for (const ch of "wt-clean") view.handleInput(ch);
	view.handleInput("\r");
	assert.deepEqual(newThreads.at(-1), { name: "wt-clean", worktree: true, cwd: "/repo" });

	// f in [1] Threads must NOT open fork modal (n creates new thread in Threads, fork in Checkpoints)
	view.handleInput("1");
	view.handleInput("f");
	assert.equal(view.isForkModalOpen(), false, "f in Threads must not open fork modal");

	// gn from [4] Output opens New Thread modal globally
	view.handleInput("4");
	view.handleInput("g");
	view.handleInput("n");
	assert.ok(stripAnsi(view.render(140).join("\n")).includes("New Thread"));
	view.handleInput("\x1b");

	// Context-sensitive hotkey cheatsheet adapts to active pane with Title Case headings
	view.handleInput("1"); // [1] Threads
	view.handleInput("?");
	const threadsHelp = stripAnsi(view.render(140).join("\n"));
	assert.ok(threadsHelp.includes("Keybindings · [1] Threads"));
	assert.ok(!threadsHelp.includes("Current Pane · [1] Threads"));
	assert.ok(threadsHelp.includes("Thread Chords"));
	assert.ok(!threadsHelp.includes("PANES & VIM NAVIGATION"));
	view.handleInput("?");

	view.handleInput("3"); // [3] Extensions (Skills)
	view.handleInput("?");
	const skillsHelp = stripAnsi(view.render(140).join("\n"));
	assert.ok(skillsHelp.includes("Keybindings · [3] Skills"));
	assert.ok(!skillsHelp.includes("Current Pane · [3] Skills"));
	view.handleInput("?");
});

test("buildThreadTree always sorts roots and children by recency (newest first), uses real file mtime for live panes, and preserves cursor across reorders", () => {
	const dir = mkdtempSync(join(tmpdir(), "lazypi-thread-recency-"));
	try {
		const liveWorktreeFile = join(dir, "old-worktree.jsonl");
		writeFileSync(liveWorktreeFile, '{"type":"session"}\n', "utf8");
		// Stamp file mtime in the past (t = 1_500_000 ms) so it must NOT get a fake Date.now() recency boost
		const oldFileSec = 1_500;
		utimesSync(liveWorktreeFile, oldFileSec, oldFileSec);

		const makeSession = (
			id: string,
			path: string,
			name: string,
			createdMs: number,
			modifiedMs: number,
			parentSessionPath?: string,
		): SessionInfo => ({
			id,
			path,
			cwd: "/repo",
			name,
			firstMessage: name,
			created: new Date(createdMs),
			modified: new Date(modifiedMs),
			messageCount: 2,
			allMessagesText: "",
			parentSessionPath,
		});

		const currentOldPath = "/sessions/current-old.jsonl";
		const newestRootPath = "/sessions/newest-root.jsonl";
		const parentWithHotChildPath = "/sessions/parent-with-hot-child.jsonl";
		const hotChildPath = "/sessions/hot-child.jsonl";
		const warmChildBlockedPath = "/sessions/warm-child-blocked.jsonl";
		const resolvedChildPath = "/sessions/resolved-child.jsonl";
		const parentWithResolvedChildPath = "/sessions/parent-with-resolved-child.jsonl";

		const sessions: SessionInfo[] = [
			// Current thread is older than newest-root and parent-with-hot-child
			makeSession("cur", currentOldPath, "Current Old", 1000, 2_000_000),
			// Newest standalone root (no pane, not current)
			makeSession("newest", newestRootPath, "Newest Root", 2000, 4_000_000),
			// Parent itself is old (1_000_000), but has an active child modified at 5_000_000 -> lineage recency = 5_000_000
			makeSession("p-hot", parentWithHotChildPath, "Parent With Hot Child", 1000, 1_000_000),
			makeSession("c-warm", warmChildBlockedPath, "Warm Blocked Fork", 1200, 3_000_000, parentWithHotChildPath),
			makeSession("c-hot", hotChildPath, "Hot Done Fork", 1100, 5_000_000, parentWithHotChildPath),
			// Parent whose ONLY newer child is resolved -> resolved child should NOT pull parent up in Active view
			makeSession("p-res", parentWithResolvedChildPath, "Parent With Resolved Child", 1000, 1_200_000),
			makeSession("c-res", resolvedChildPath, "Resolved Very New Child", 1000, 9_000_000, parentWithResolvedChildPath),
		];

		const snapshot: HerdrSnapshot = {
			focused_workspace_id: "ws-1",
			focused_tab_id: "tab-1",
			focused_pane_id: "pane-cur",
			workspaces: [{ workspace_id: "ws-1", name: "lazypi", cwd: "/repo" }],
			tabs: [{ tab_id: "tab-1", workspace_id: "ws-1", label: "Main" }],
			panes: [
				{
					pane_id: "pane-cur",
					tab_id: "tab-1",
					workspace_id: "ws-1",
					cwd: "/repo",
					agent_status: "idle",
					agent_session: { value: currentOldPath },
				},
				{
					pane_id: "pane-warm",
					tab_id: "tab-1",
					workspace_id: "ws-1",
					cwd: "/repo",
					agent_status: "blocked",
					agent_session: { value: warmChildBlockedPath },
				},
				{
					pane_id: "pane-wt",
					tab_id: "tab-1",
					workspace_id: "ws-1",
					cwd: "/repo/.worktrees/old",
					agent_status: "idle",
					agent_session: { value: liveWorktreeFile },
				},
			],
			agents: [],
		};

		const persisted = {
			version: 1 as const,
			resolved: {
				[resolvedChildPath]: { resolvedAt: 9_500_000, name: "Resolved Very New Child" },
			},
			metadata: {
				[liveWorktreeFile]: { name: "Old Worktree Pane", kind: "main" as const },
			},
		};

		const tree = buildThreadTree({
			sessions,
			herdrSnapshot: snapshot,
			persisted,
			currentSessionFile: currentOldPath,
			currentSessionId: "cur",
			currentCwd: "/repo",
			currentPaneId: "pane-cur",
		});

		const projectVisible = getVisibleThreadNodes(tree, "project");
		assert.deepEqual(
			projectVisible.map((n) => n.name),
			[
				"Parent With Hot Child", // active subtree recency 5_000_000
				"Hot Done Fork", // child modifiedMs 5_000_000 (ahead of blocked child at 3_000_000!)
				"Warm Blocked Fork", // child modifiedMs 3_000_000
				"Newest Root", // modifiedMs 4_000_000 (ahead of older current thread!)
				"Current Old", // modifiedMs 2_000_000 (isCurrent stays in true recency slot!)
				"Old Worktree Pane", // real file mtime 1_500_000 (NOT fake Date.now()!)
				"Parent With Resolved Child", // modifiedMs 1_200_000 (resolved child at 9_000_000 ignored!)
			],
		);
		const globalVisible = getVisibleThreadNodes(tree, "global");
		assert.equal(globalVisible[0]!.kind, "project");
		assert.equal(globalVisible[0]!.name, "repo");
		assert.deepEqual(
			globalVisible.slice(1).map((n) => n.name),
			projectVisible.map((n) => n.name),
		);

		// All active roots are retained without artificial 12-root truncation
		const manySessions: SessionInfo[] = [
			makeSession("old-cur", "/sessions/old-cur.jsonl", "Old Current", 100, 100),
			...Array.from({ length: 14 }, (_, i) =>
				makeSession(
					`recent-${i}`,
					`/sessions/recent-${i}.jsonl`,
					`Recent ${i}`,
					1000 + i * 100,
					1000 + i * 100,
				),
			),
		];
		const manyTree = buildThreadTree({
			sessions: manySessions,
			currentSessionFile: "/sessions/old-cur.jsonl",
			currentSessionId: "old-cur",
			currentCwd: "/repo",
		});
		const manyProject = getVisibleThreadNodes(manyTree, "project");
		assert.equal(manyProject.length, 15, "must keep ALL active roots without 12-root cap");
		assert.equal(manyProject[0]!.name, "Recent 13", "newest thread must be first");
		assert.equal(manyProject[manyProject.length - 1]!.name, "Old Current", "older current stays at its true recency slot");
		const manyGlobal = getVisibleThreadNodes(manyTree, "global");
		assert.equal(manyGlobal.length, 16, "global view includes project header + all 15 threads");

		// Workspace view preserves user's selected thread cursor when background refreshes reorder [1] by recency
		let liveThreads: ThreadNode[] = [
			{
				id: "a",
				sessionPath: "/s/a.jsonl",
				kind: "main",
				name: "Thread A",
				status: "idle",
				resolved: false,
				cwd: "/repo",
				isCurrent: true,
				depth: 0,
				prefix: "",
				hasChildren: false,
				childCount: 0,
				messageCount: 2,
				createdMs: 1000,
				modifiedMs: 3000,
			},
			{
				id: "b",
				sessionPath: "/s/b.jsonl",
				kind: "main",
				name: "Thread B",
				status: "idle",
				resolved: false,
				cwd: "/repo",
				isCurrent: false,
				depth: 0,
				prefix: "",
				hasChildren: false,
				childCount: 0,
				messageCount: 2,
				createdMs: 900,
				modifiedMs: 2000,
			},
			{
				id: "c",
				sessionPath: "/s/c.jsonl",
				kind: "main",
				name: "Thread C",
				status: "idle",
				resolved: false,
				cwd: "/repo",
				isCurrent: false,
				depth: 0,
				prefix: "",
				hasChildren: false,
				childCount: 0,
				messageCount: 2,
				createdMs: 800,
				modifiedMs: 1000,
			},
		];
		const activated: ThreadNode[] = [];
		const view = new LazyPiWorkspaceView({
			tui: { terminal: { columns: 120, rows: 30 }, requestRender() {} } as any,
			checkpoints: new CheckpointStore(),
			extensions: {
				getSkills: () => [],
				getPlugins: () => [],
				getMcpServers: () => [],
				getMcpTotalToolCount: () => 0,
				getPendingChangeCount: () => 0,
				getEnabledSkillCount: () => 0,
				areAllSkillsDisabled: () => false,
				getSkillGroups: () => [],
				getCounts: () => ({
					enabledSkills: 0,
					totalSkills: 0,
					enabledPlugins: 0,
					totalPlugins: 0,
					enabledMcp: 0,
					totalMcp: 0,
				}),
			} as any,
			fuzzy: new FuzzyCommandEngine(),
			callbacks: {
				onSubmitPrompt() {},
				onToggleZen() {},
				onToggleExtCollapse() {},
				onExtensionsTabChange() {},
				onPinCheckpoint() {},
				onRefreshAll: async () => {},
				onReloadSession() {},
				onAbortStreaming() {},
				getThreadTree: () => liveThreads,
				onActivateThread: (n) => activated.push(n),
				getSessionMeta: () => ({
					cwd: "/repo",
					cwdLabel: "lazypi",
					modelLabel: "claude-opus-5-5",
					thinkingLevel: "high",
					contextLabel: "10k/1m",
					costLabel: "$0.01",
					streaming: false,
					git: {
						isRepo: true,
						branch: "main",
						staged: 0,
						unstaged: 0,
						untracked: 0,
						insertions: 0,
						deletions: 0,
						files: [],
					},
				}),
			},
		});

		view.handleInput("1"); // focus [1] Threads
		view.handleInput("j"); // select Thread B (index 1)
		view.render(120);

		// Simulate Thread C receiving new activity and jumping to index 0
		liveThreads = [
			{ ...liveThreads[2]!, modifiedMs: 5000 },
			liveThreads[0]!,
			liveThreads[1]!,
		];
		view.render(120);
		// Pressing Enter must still activate Thread B (not Thread A which slid into index 1!)
		view.handleInput("\r");
		assert.equal(activated.at(-1)?.sessionPath, "/s/b.jsonl");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("Recency sorting preserves multi-level tree connectors across resolved nodes and prevents forked children from stealing parent subagents", () => {
	const makeSession = (
		id: string,
		path: string,
		name: string,
		createdMs: number,
		modifiedMs: number,
		parentSessionPath?: string,
	): SessionInfo => ({
		id,
		path,
		cwd: "/repo",
		name,
		firstMessage: name,
		created: new Date(createdMs),
		modified: new Date(modifiedMs),
		messageCount: 2,
		allMessagesText: "",
		parentSessionPath,
	});

	const rootPath = "/s/root.jsonl";
	const childOldWithHotGrandPath = "/s/child-a.jsonl";
	const hotGrandPath = "/s/grand-hot.jsonl";
	const childMidPath = "/s/child-b.jsonl";
	const childResolvedLastPath = "/s/child-c-resolved.jsonl";
	const subagentPath = "/s/sub-original.jsonl";

	const resolvedParentPath = "/s/resolved-parent.jsonl";
	const orphanActiveChildPath = "/s/active-child-of-resolved.jsonl";

	const tree = buildThreadTree({
		sessions: [
			makeSession("root", rootPath, "Root", 100, 1000),
			makeSession("child-a", childOldWithHotGrandPath, "Branch A", 200, 1500, rootPath),
			makeSession("grand-hot", hotGrandPath, "Hot Grandchild", 300, 5000, childOldWithHotGrandPath),
			makeSession("child-b", childMidPath, "Branch B", 250, 3000, rootPath),
			makeSession("child-c", childResolvedLastPath, "Branch C Resolved", 260, 1100, rootPath),
			makeSession("sub", subagentPath, "Orig Subagent", 150, 1600),
			makeSession("res-parent", resolvedParentPath, "Resolved Parent", 100, 900),
			makeSession("act-child", orphanActiveChildPath, "Promoted Child", 120, 2000, resolvedParentPath),
		],
		// Both root (created 100) and later fork child-b (created 250) contain the copied subagent entry at modifiedMs=1600
		subagentLinks: [
			{
				parentSessionPath: childMidPath,
				sessionPath: subagentPath,
				name: "Orig Subagent",
				status: "done",
				createdMs: 150,
				modifiedMs: 1600,
			},
			{
				parentSessionPath: rootPath,
				sessionPath: subagentPath,
				name: "Orig Subagent",
				status: "done",
				createdMs: 150,
				modifiedMs: 1600,
			},
		],
		persisted: {
			version: 1,
			resolved: {
				[childResolvedLastPath]: { resolvedAt: 6000 },
				[resolvedParentPath]: { resolvedAt: 6100 },
			},
			metadata: {},
		},
		currentSessionFile: rootPath,
		currentSessionId: "root",
		currentCwd: "/repo",
	});

	const visibleProject = getVisibleThreadNodes(tree, "project");
	// Branch A rises above Branch B because its grandchild was active at 5000;
	// Orig Subagent stays under Root (NOT stolen by Branch B);
	// Resolved Branch C is excluded so Orig Subagent becomes the final child with `└─` (no dangling `├─`);
	// Active child of Resolved Parent promotes cleanly to depth 0 root (no orphaned `└─`).
	assert.deepEqual(
		visibleProject.map((n) => `${n.prefix}${n.name}`),
		[
			"Root",
			"├─Branch A",
			"│ └─Hot Grandchild",
			"├─Branch B",
			"└─Orig Subagent",
			"Promoted Child",
		],
	);
	assert.equal(visibleProject[0]!.hasChildren, true);
	assert.equal(visibleProject[0]!.childCount, 3, "Root childCount should only count unresolved active children");
	assert.equal(visibleProject[3]!.hasChildren, false, "Branch B must not steal Root's subagent");
	assert.equal(visibleProject[5]!.depth, 0, "active child of a resolved parent promotes cleanly to root");

	const visibleGlobal = getVisibleThreadNodes(tree, "global");
	assert.deepEqual(
		visibleGlobal.map((n) => `${n.prefix}${n.name}`),
		[
			"repo",
			"├─Root",
			"│ ├─Branch A",
			"│ │ └─Hot Grandchild",
			"│ ├─Branch B",
			"│ └─Orig Subagent",
			"└─Promoted Child",
		],
	);
	assert.equal(visibleProject[5]!.prefix, "");
});

test("Cross-project Global/Project/History tree, 3-column layout, full scrolling, and unified n keybinding", () => {
	const makeSession = (
		id: string,
		path: string,
		cwd: string,
		name: string,
		modifiedMs: number,
		parentSessionPath?: string,
	): SessionInfo => ({
		id,
		path,
		cwd,
		name,
		parentSessionPath,
		created: new Date(modifiedMs - 100),
		modified: new Date(modifiedMs),
		messageCount: 3,
		firstMessage: name,
		allMessagesText: name,
	});

	// Build 32 threads across 3 projects (including duplicate basenames + worktrees + nested child threads)
	const sessions: SessionInfo[] = [
		makeSession("cur-main", "/sessions/lazypi-main.jsonl", "/work/lazypi", "LazyPi main", 5000),
		makeSession("cur-fork", "/sessions/lazypi-fork.jsonl", "/work/lazypi/.worktrees/feat-x", "LazyPi child fork", 4900, "/sessions/lazypi-main.jsonl"),
		makeSession("cur-grand", "/sessions/lazypi-grand.jsonl", "/work/lazypi", "LazyPi grandchild", 4850, "/sessions/lazypi-fork.jsonl"),
		makeSession("app-a-1", "/sessions/work-app-1.jsonl", "/work/app", "Work app root", 4800),
		makeSession("app-a-child", "/sessions/work-app-child.jsonl", "/work/app", "Work app child", 4750, "/sessions/work-app-1.jsonl"),
		makeSession("app-b-1", "/sessions/personal-app-1.jsonl", "/personal/app", "Personal app root", 4700),
		...Array.from({ length: 26 }, (_, i) =>
			makeSession(
				`extra-${i}`,
				`/sessions/extra-${i}.jsonl`,
				i % 2 === 0 ? "/work/app" : "/work/lazypi",
				`Thread #${String(i + 1).padStart(2, "0")}`,
				4000 - i * 10,
			),
		),
	];

	const tree = buildThreadTree({
		sessions,
		currentSessionFile: "/sessions/lazypi-main.jsonl",
		currentSessionId: "cur-main",
		currentCwd: "/work/lazypi",
	});

	// No 12-root truncation: all 32 threads are preserved!
	assert.equal(tree.length, 32);

	// Global view groups by project -> thread -> child -> grandchild, current project first, disambiguates duplicate basenames
	const globalVis = getVisibleThreadNodes(tree, "global", undefined, "/work/lazypi");
	const projHeaders = globalVis.filter((n) => n.kind === "project");
	assert.deepEqual(
		projHeaders.map((p) => p.name),
		["lazypi", "work/app", "personal/app"],
	);
	assert.equal(globalVis[0]!.kind, "project");
	assert.equal(globalVis[0]!.name, "lazypi");
	assert.equal(globalVis[1]!.depth, 1);
	assert.equal(globalVis[1]!.name, "LazyPi main");
	assert.equal(globalVis[2]!.depth, 2);
	assert.equal(globalVis[2]!.name, "LazyPi child fork");
	assert.equal(globalVis[3]!.depth, 3);
	assert.equal(globalVis[3]!.name, "LazyPi grandchild");

	// Project view shows ONLY current project (/work/lazypi) without project header wrapper
	const projVis = getVisibleThreadNodes(tree, "project", undefined, "/work/lazypi");
	assert.equal(projVis.some((n) => n.kind === "project"), false);
	assert.equal(projVis.some((n) => n.name === "Work app root"), false);
	assert.equal(projVis.some((n) => n.name === "Personal app root"), false);
	assert.equal(projVis[0]!.name, "LazyPi main");
	assert.equal(projVis[0]!.depth, 0);
	assert.equal(projVis[1]!.name, "LazyPi child fork");
	assert.equal(projVis[1]!.depth, 1);
	assert.equal(projVis[2]!.name, "LazyPi grandchild");
	assert.equal(projVis[2]!.depth, 2);

	// Collapsing a project header hides all of its threads in Global view
	const collapsedProj = new Set([projHeaders[0]!.sessionPath]);
	const afterCollapse = getVisibleThreadNodes(tree, "global", collapsedProj, "/work/lazypi");
	assert.equal(afterCollapse[0]!.name, "lazypi");
	assert.equal(afterCollapse[1]!.name, "work/app");

	// Verify 3-column layout, full scrolling (keyboard + wheel), subtabs, and unified n binding in LazyPiWorkspaceView
	const checkpoints = new CheckpointStore();
	checkpoints.onUserPrompt("Checkpoint 1");
	checkpoints.onAssistantEnd([{ type: "text", text: "Output body" }]);
	checkpoints.onAgentEnd();
	checkpoints.onUserPrompt("Checkpoint 2");
	checkpoints.onAssistantEnd([{ type: "text", text: "Second output" }]);
	checkpoints.onAgentEnd();

	const createdThreads: Array<{ name: string; worktree?: boolean; cwd?: string }> = [];
	const createdForks: Array<{ id: string; name: string; worktree?: boolean }> = [];

	const view = new LazyPiWorkspaceView({
		tui: { terminal: { columns: 150, rows: 24 }, requestRender() {} } as any,
		checkpoints,
		extensions: {
			getSkills: () => [],
			getPlugins: () => [],
			getMcpServers: () => [],
			getMcpTotalToolCount: () => 0,
			getPendingChangeCount: () => 0,
			getEnabledSkillCount: () => 0,
			areAllSkillsDisabled: () => false,
			getSkillGroups: () => [],
			getCounts: () => ({
				enabledSkills: 0,
				totalSkills: 0,
				enabledPlugins: 0,
				totalPlugins: 0,
				enabledMcp: 0,
				totalMcp: 0,
			}),
		} as any,
		fuzzy: new FuzzyCommandEngine(),
		callbacks: {
			onSubmitPrompt() {},
			onToggleZen() {},
			onToggleExtCollapse() {},
			onExtensionsTabChange() {},
			onPinCheckpoint() {},
			onRefreshAll() {},
			onReloadSession() {},
			onAbortStreaming() {},
			getThreadTree: () => tree,
			onCreateThread: (name, opts) => createdThreads.push({ name, worktree: opts?.worktree, cwd: opts?.cwd }),
			onForkCheckpoint: (id, name, opts) => createdForks.push({ id, name, worktree: opts?.worktree }),
			getSessionMeta: () => ({
				cwd: "/work/lazypi",
				cwdLabel: "lazypi",
				modelLabel: "gemini-4-neon",
				thinkingLevel: "high",
				contextLabel: "10k/1m",
				costLabel: "$0.01",
				streaming: false,
				git: { branch: "main", dirty: false, added: 0, removed: 0, modifiedFiles: 0, diffs: [] },
			}),
		},
	});

	try {
		// 1. Auto-minimize when focused on [2] Checkpoints: [1] is a minimal borderless left strip, [3] is 1-line collapsed bar
		const minLines = view.render(150).map(stripAnsi);
		const minTop = minLines[0]!;
		assert.ok(minTop.startsWith(" [1] │ ╭─ [2]"), `expected borderless left strip [1] beside [2], got: ${minTop.slice(0, 24)}`);
		assert.ok(minLines[1]!.startsWith("  ▸  │ "), `expected caret row in borderless strip, got: ${minLines[1]!.slice(0, 12)}`);
		assert.ok(!minLines.join("\n").includes("╭─[1]╮"), "minimized [1] must be borderless (no cramped box frame)");
		assert.ok(!minLines.join("\n").includes("│ T "), "minimized [1] must not render vertical Thrd text");
		assert.equal(view.isThreadsMinimized(), true);
		assert.equal(view.isExtensionsEffectivelyCollapsed(), true);
		const minSkillsRow = minLines.find((l) => l.includes("[3]"));
		assert.ok(minSkillsRow && minSkillsRow.includes("▸ [3]"), "expected [3] auto-minimized to ▸ [3] bar when unfocused");
		assert.ok(minSkillsRow!.startsWith("     │ ╭─"), "borderless [1] divider should align cleanly beside collapsed [3] bar");
		// Clicking minimized [3] bar expands [3] and keeps [1] minimized
		const minSkillsY = minLines.findIndex((l) => l.includes("▸ [3]"));
		const minSkillsX = minSkillsRow!.indexOf("▸ [3]") + 2;
		view.handleMouse({
			type: "click",
			button: "left",
			x: minSkillsX,
			y: minSkillsY,
			screenX: minSkillsX,
			screenY: minSkillsY,
			width: 150,
			height: 24,
			shift: false,
			alt: false,
			ctrl: false,
		});
		assert.equal(view.isExtensionsEffectivelyCollapsed(), false, "clicking minimized [3] should focus and expand [3]");
		assert.equal(view.isThreadsMinimized(), true, "[1] must stay minimized while [3] is focused");

		// Clicking minimized [1] borderless strip expands [1] to full width and auto-minimizes [3]!
		view.handleMouse({
			type: "click",
			button: "left",
			x: 2,
			y: 2,
			screenX: 2,
			screenY: 2,
			width: 150,
			height: 24,
			shift: false,
			alt: false,
			ctrl: false,
		});
		assert.equal(view.isThreadsMinimized(), false, "clicking minimized [1] should expand [1]");
		assert.equal(view.isExtensionsEffectivelyCollapsed(), true, "[3] must auto-minimize when focus moves to [1]");

		// 3-column expanded layout: Row 0 contains [1] Threads on the left, [2] Checkpoints in the middle, [4] Transcript on the right!
		const frameLines = view.render(150).map(stripAnsi);
		const topRow = frameLines[0]!;
		const idx1 = topRow.indexOf("[1]");
		const idx2 = topRow.indexOf("[2]");
		const idx4 = topRow.indexOf("[4]");
		assert.ok(idx1 >= 0 && idx2 > idx1 && idx4 > idx2, `expected 3-column header [1] < [2] < [4] on row 0, got: ${topRow}`);
		// [3] collapsed bar aligns its left border ╭ with [2]'s left border ╭ in the middle column!
		const col2BorderX = topRow.indexOf("╭", idx1 + 1);
		const skillsRow = frameLines.find((l) => l.includes("[3]"));
		assert.ok(skillsRow, "expected [3] pane rendered in middle column");
		assert.equal(skillsRow!.indexOf("╭", col2BorderX - 1), col2BorderX, "[3] box must align horizontally with [2] in the middle column");
		// Scroll indicator appears on bottom border of [1] Threads when > viewport threads exist
		const threadsBottom = frameLines.find((l) => l.includes(`/${globalVis.length}`));
		assert.ok(threadsBottom && threadsBottom.includes("↓"), "expected ↓ scroll indicator for scrollable threads list");

		// 2. Keyboard & mouse wheel scrolling reaches the very bottom of all 35 rows!
		view.handleInput("J"); // page down
		const afterPageDown = stripAnsi(view.render(150).join("\n"));
		assert.ok(afterPageDown.includes("↕"), "expected ↕ scroll indicator in middle of threads list");

		view.handleInput("G"); // jump to very bottom (reaches Personal app root & last threads!)
		const atBottom = stripAnsi(view.render(150).join("\n"));
		assert.ok(atBottom.includes("personal/app") && atBottom.includes("Personal app root"), "scrolling must reach all projects & threads");
		assert.ok(atBottom.includes(`↑ ${globalVis.length}/${globalVis.length}`), "expected ↑ at bottom of threads list");

		// Mouse wheel up over left Threads column (x=5) scrolls back up!
		const wheelUp = view.handleMouse({
			type: "wheel",
			button: "none",
			wheelDelta: -1,
			x: 5,
			y: 5,
			screenX: 5,
			screenY: 5,
			width: 150,
			height: 24,
			shift: false,
			alt: false,
			ctrl: false,
		});
		assert.equal(wheelUp?.handled, true);
		const afterWheelUp = stripAnsi(view.render(150).join("\n"));
		assert.ok(!afterWheelUp.includes(`↑ ${globalVis.length}/${globalVis.length}`), "mouse wheel up over [1] Threads should scroll viewport up");

		// Clicking middle column [2] Checkpoints at x = idx2 + 2 focuses checkpoints!
		view.handleMouse({
			type: "click",
			button: "left",
			x: idx2 + 2,
			y: 2,
			screenX: idx2 + 2,
			screenY: 2,
			width: 150,
			height: 24,
			shift: false,
			alt: false,
			ctrl: false,
		});
		// Now in [2] Checkpoints: pressing 'n' opens Fork modal, pressing 'f' does nothing!
		view.handleInput("f");
		assert.equal(view.isForkModalOpen(), false);
		view.handleInput("n");
		assert.equal(view.isForkModalOpen(), true);
		assert.ok(stripAnsi(view.render(150).join("\n")).includes("Fork Checkpoint c02"));
		view.handleInput("\r");
		assert.equal(createdForks.length, 1);

		// 3. Subtab cycling in [1] Threads: Global -> Project -> History -> Global
		view.handleInput("1");
		assert.equal(view.getThreadFilter(), "global");
		view.handleInput("]");
		assert.equal(view.getThreadFilter(), "project");
		const projFrame = stripAnsi(view.render(150).join("\n"));
		assert.ok(!projFrame.includes("Personal app root"), "Project subtab must only show current project threads");
		view.handleInput("]");
		assert.equal(view.getThreadFilter(), "history");
		view.handleInput("]");
		assert.equal(view.getThreadFilter(), "global");

		// 4. In [1] Threads on another project header -> pressing 'n' opens New Thread modal prefilled with that project's dir!
		view.handleInput("G"); // jump to Personal app root (under /personal/app)
		view.handleInput("n");
		const crossProjModal = stripAnsi(view.render(150).join("\n"));
		assert.ok(crossProjModal.includes("New Thread"));
		assert.ok(crossProjModal.includes("/personal/app"), "n on another project thread should prefill that project's directory");
		view.handleInput("\x1b");
	} finally {
		view.dispose();
	}
});

test("History auto-categorizes resolved threads by project with independent collapse, tree connectors, and clean minimized [1] bar", () => {
	const now = Date.now();
	const sessions: SessionInfo[] = [
		{
			path: "/s/lazy-main.jsonl",
			id: "l-main",
			cwd: "/work/lazypi",
			name: "UI polish",
			created: new Date(now - 60_000),
			modified: new Date(now - 5_000),
			messageCount: 8,
			firstMessage: "UI polish",
		},
		{
			path: "/s/lazy-old.jsonl",
			id: "l-old",
			cwd: "/work/lazypi",
			name: "Old spike",
			created: new Date(now - 120_000),
			modified: new Date(now - 100_000),
			messageCount: 5,
			firstMessage: "Old spike",
		},
		{
			path: "/s/lazy-old-fork.jsonl",
			id: "l-old-fork",
			cwd: "/work/lazypi/.herdr-worktrees/lazypi-spike",
			parentSessionPath: "/s/lazy-old.jsonl",
			name: "Spike fork",
			created: new Date(now - 110_000),
			modified: new Date(now - 90_000),
			messageCount: 3,
			firstMessage: "Spike fork",
		},
		{
			path: "/s/work-app-old.jsonl",
			id: "w-app-old",
			cwd: "/work/app",
			name: "Work API cleanup",
			created: new Date(now - 90_000),
			modified: new Date(now - 80_000),
			messageCount: 4,
			firstMessage: "Work API cleanup",
		},
		{
			path: "/s/personal-app-old.jsonl",
			id: "p-app-old",
			cwd: "/personal/app",
			name: "Personal deploy",
			created: new Date(now - 85_000),
			modified: new Date(now - 70_000),
			messageCount: 2,
			firstMessage: "Personal deploy",
		},
	];

	const tree = buildThreadTree({
		sessions,
		persisted: {
			version: 1,
			resolved: {
				"/s/lazy-old.jsonl": { resolvedAt: now - 40_000 },
				"/s/lazy-old-fork.jsonl": { resolvedAt: now - 35_000 },
				"/s/work-app-old.jsonl": { resolvedAt: now - 20_000 },
				"/s/personal-app-old.jsonl": { resolvedAt: now - 10_000 },
			},
			metadata: {},
		},
		currentSessionFile: "/s/lazy-main.jsonl",
		currentSessionId: "l-main",
		currentSessionName: "UI polish",
		currentCwd: "/work/lazypi",
	});

	// 1. getVisibleThreadNodes("history") categorizes by project: current project first, then recency, disambiguating colliding basenames
	const histVis = getVisibleThreadNodes(tree, "history", undefined, "/work/lazypi");
	assert.deepEqual(
		histVis.map((n) => [n.kind, n.name, n.depth, n.prefix]),
		[
			["project", "lazypi", 0, ""],
			["main", "Old spike", 1, "└─"],
			["fork", "Spike fork", 2, "  └─"],
			["project", "personal/app", 0, ""],
			["main", "Personal deploy", 1, "└─"],
			["project", "work/app", 0, ""],
			["main", "Work API cleanup", 1, "└─"],
		],
	);
	const histLazypiKey = normalizeCollapseKey("history:project:/work/lazypi");
	assert.equal(histVis[0]!.sessionPath, histLazypiKey);
	assert.equal(histVis[0]!.childCount, 2);
	assert.equal(normalizeCollapseKey("history:project:/work/lazypi/"), histLazypiKey);

	// 2. Collapsing a history project does NOT collapse the same project in Global view
	const histCollapsed = new Set([histLazypiKey]);
	const histAfterCollapse = getVisibleThreadNodes(tree, "history", histCollapsed, "/work/lazypi");
	assert.equal(histAfterCollapse.some((n) => n.name === "Old spike"), false);
	assert.equal(histAfterCollapse.some((n) => n.name === "Personal deploy"), true);
	const globalUnchanged = getVisibleThreadNodes(tree, "global", histCollapsed, "/work/lazypi");
	assert.equal(globalUnchanged.some((n) => n.name === "UI polish"), true, "history collapse key must stay independent from Global");

	// 3. UI check: minimized [1] at tight width (82 cols) stays untruncated, and History tab shows project headers + collapses with Space/h/l
	const unresolved: ThreadNode[] = [];
	const checkpoints = new CheckpointStore();
	checkpoints.onUserPrompt("Verify history categorization");
	const view = new LazyPiWorkspaceView({
		tui: { requestRender() {}, terminal: { rows: 20, columns: 130 } } as any,
		checkpoints,
		extensions: {
			getSkills: () => [],
			getPlugins: () => [],
			getMcpServers: () => [],
			getSkillScope: () => "global",
			getMcpScope: () => "global",
			getSkillSort: () => "alpha",
			getMcpTotalToolCount: () => 0,
			getPendingChangeCount: () => 0,
			getEnabledSkillCount: () => 0,
			areAllSkillsDisabled: () => false,
			getSkillGroups: () => [],
			getCounts: () => ({
				enabledSkills: 2,
				totalSkills: 4,
				enabledPlugins: 1,
				totalPlugins: 1,
				enabledMcp: 0,
				totalMcp: 0,
			}),
		} as any,
		fuzzy: new FuzzyCommandEngine(),
		callbacks: {
			onSubmitPrompt() {},
			onToggleZen() {},
			onToggleExtCollapse() {},
			onExtensionsTabChange() {},
			onPinCheckpoint() {},
			onRefreshAll() {},
			onReloadSession() {},
			onAbortStreaming() {},
			getThreadTree: () => tree,
			onUnresolveThread: (node) => unresolved.push(node),
			getSessionMeta: () => ({
				cwd: "/work/lazypi",
				cwdLabel: "lazypi",
				modelLabel: "gemini-4-neon",
				thinkingLevel: "high",
				contextLabel: "10k/1m",
				costLabel: "$0.01",
				streaming: false,
				git: { branch: "main", dirty: false, added: 0, removed: 0, modifiedFiles: 0, diffs: [] },
			}),
		},
	});

	try {
		// Minimized [1] renders as clean borderless left strip with [1], caret, and active count
		const minFrame = view.render(130).map(stripAnsi);
		assert.ok(minFrame[0]!.startsWith(" [1] │ "), `expected borderless [1] strip on row 0, got: ${minFrame[0]!.slice(0, 12)}`);
		assert.ok(minFrame[1]!.startsWith("  ▸  │ "), `expected caret on row 1, got: ${minFrame[1]!.slice(0, 12)}`);
		assert.ok(minFrame[2]!.startsWith("  1  │ "), `expected active count on row 2, got: ${minFrame[2]!.slice(0, 12)}`);

		// Focus [1] and switch to History -> shows project headers and auto-selects first resolved thread
		view.handleInput("1");
		view.handleInput("H");
		const histFrame = stripAnsi(view.render(130).join("\n"));
		assert.ok(histFrame.includes("▾ lazypi"), "History should show current project header");
		assert.ok(histFrame.includes("▾ personal/app"), "History should show disambiguated other project header");
		assert.ok(histFrame.includes("▾ work/app"), "History should show second disambiguated project header");
		assert.ok(!histFrame.includes("[personal/app]"), "History rows should not duplicate inline [project] tag when grouped under headers");
		assert.ok(histFrame.includes("╰─ ● Old spike"), "History should render tree connector under project header");

		// Immediate 'u' restores the auto-selected first resolved thread (Old spike)
		view.handleInput("u");
		assert.equal(unresolved.at(-1)?.sessionPath, normalizeThreadPath("/s/lazy-old.jsonl"));

		// Move up ('k') to lazypi project header, collapse with 'h', verify children hide, expand with 'l'
		view.handleInput("k");
		view.handleInput("h");
		assert.equal(view.getThreadFilter(), "history", "h on expanded history project should collapse it instead of switching tabs");
		const collapsedFrame = stripAnsi(view.render(130).join("\n"));
		assert.ok(collapsedFrame.includes("▸ lazypi"), "collapsed history project should show ▸ caret");
		assert.ok(!collapsedFrame.includes("Old spike"), "collapsed history project should hide its resolved threads");
		view.handleInput("l");
		assert.equal(view.getThreadFilter(), "history", "l on collapsed history project should expand it");
		const expandedFrame = stripAnsi(view.render(130).join("\n"));
		assert.ok(expandedFrame.includes("Old spike"), "expanded history project should show its resolved threads again");
	} finally {
		view.dispose();
	}
});

test("Subagent Stream Mode and Tab-Leader Shared [1] declutter split panes and delegate [1]/gH to the tab leader", () => {
	// 1. detectSubagentContext reads PI_SUBAGENT_ID / PI_SUBAGENT_DEPTH cleanly
	assert.deepEqual(detectSubagentContext({}), { isSubagent: false, subagentId: undefined, depth: 0 });
	assert.deepEqual(detectSubagentContext({ PI_SUBAGENT_ID: "login-api", PI_SUBAGENT_DEPTH: "1" }), {
		isSubagent: true,
		subagentId: "login-api",
		depth: 1,
	});
	assert.deepEqual(detectSubagentContext({ PI_SUBAGENT_DEPTH: "2" }), {
		isSubagent: true,
		subagentId: undefined,
		depth: 2,
	});

	// 2. resolveSharedThreadsLeader deterministically elects one [1] leader per split tab (ignoring plain shell panes, preferring main > fork > subagent)
	const now = Date.now();
	const splitSnapshot: HerdrSnapshot = {
		focused_workspace_id: "ws-1",
		focused_tab_id: "tab-1",
		focused_pane_id: "pane-sub1",
		workspaces: [{ workspace_id: "ws-1", label: "lazypi" }],
		tabs: [
			{ tab_id: "tab-1", workspace_id: "ws-1", label: "Split", pane_count: 4 },
			{ tab_id: "tab-2", workspace_id: "ws-1", label: "Solo", pane_count: 1 },
		],
		panes: [
			// Plain shell pane (not Pi!) must never steal [1] leadership
			{ pane_id: "pane-shell", tab_id: "tab-1", workspace_id: "ws-1", cwd: "/work/lazypi" },
			{ pane_id: "pane-sub1", tab_id: "tab-1", workspace_id: "ws-1", cwd: "/work/lazypi", agent: "pi", agent_session: { value: "/s/sub1.jsonl" } },
			{ pane_id: "pane-main", tab_id: "tab-1", workspace_id: "ws-1", cwd: "/work/lazypi", agent: "pi", agent_session: { value: "/s/main.jsonl" } },
			{ pane_id: "pane-sub2", tab_id: "tab-1", workspace_id: "ws-1", cwd: "/work/lazypi", agent: "pi", agent_session: { value: "/s/sub2.jsonl" } },
			{ pane_id: "pane-solo", tab_id: "tab-2", workspace_id: "ws-1", cwd: "/work/lazypi", agent: "pi", agent_session: { value: "/s/solo.jsonl" } },
		],
		agents: [],
	};
	const nodes: ThreadNode[] = [
		{
			id: "main",
			sessionPath: "/s/main.jsonl",
			kind: "main",
			name: "Coordinator",
			status: "idle",
			resolved: false,
			cwd: "/work/lazypi",
			paneId: "pane-main",
			tabId: "tab-1",
			workspaceId: "ws-1",
			isCurrent: false,
			depth: 0,
			prefix: "",
			hasChildren: true,
			childCount: 2,
			messageCount: 5,
			createdMs: now - 50_000,
			modifiedMs: now - 1_000,
		},
		{
			id: "sub1",
			sessionPath: "/s/sub1.jsonl",
			parentSessionPath: "/s/main.jsonl",
			kind: "subagent",
			name: "login-api",
			status: "working",
			resolved: false,
			cwd: "/work/lazypi",
			paneId: "pane-sub1",
			tabId: "tab-1",
			workspaceId: "ws-1",
			isCurrent: true,
			depth: 1,
			prefix: "├─",
			hasChildren: false,
			childCount: 0,
			messageCount: 2,
			createdMs: now - 30_000,
			modifiedMs: now - 500,
		},
		{
			id: "sub2",
			sessionPath: "/s/sub2.jsonl",
			parentSessionPath: "/s/main.jsonl",
			kind: "subagent",
			name: "login-test",
			status: "done",
			resolved: false,
			cwd: "/work/lazypi",
			paneId: "pane-sub2",
			tabId: "tab-1",
			workspaceId: "ws-1",
			isCurrent: false,
			depth: 1,
			prefix: "└─",
			hasChildren: false,
			childCount: 0,
			messageCount: 3,
			createdMs: now - 25_000,
			modifiedMs: now - 200,
		},
	];

	// Even though pane-sub1 appears before pane-main in snapshot.panes, pane-main (kind="main") wins leadership!
	const mainLeader = resolveSharedThreadsLeader(splitSnapshot, "pane-main", nodes);
	assert.equal(mainLeader.isLeader, true);
	assert.equal(mainLeader.siblingPaneCount, 3);
	assert.equal(mainLeader.leaderPaneId, "pane-main");

	const sub1Leader = resolveSharedThreadsLeader(splitSnapshot, "pane-sub1", nodes);
	assert.equal(sub1Leader.isLeader, false);
	assert.equal(sub1Leader.siblingPaneCount, 3);
	assert.equal(sub1Leader.leaderPaneId, "pane-main");
	assert.equal(sub1Leader.leaderSessionPath, normalizeThreadPath("/s/main.jsonl"));

	// Solo pane in its own tab is its own leader
	const soloLeader = resolveSharedThreadsLeader(splitSnapshot, "pane-solo", nodes);
	assert.equal(soloLeader.isLeader, true);
	assert.equal(soloLeader.siblingPaneCount, 1);

	// Outside Herdr defaults to local leader
	assert.equal(resolveSharedThreadsLeader(null, undefined, nodes).isLeader, true);

	// 3. Subagent Stream Mode UI + Delegated [1]/gH handoff to tab leader + targetPaneId uiSync round-trip
	const checkpoints = new CheckpointStore();
	checkpoints.onUserPrompt("Implement login API");
	checkpoints.onAssistantEnd([{ type: "text", text: "Routes implemented." }]);
	const sharedFocusCalls: Array<{ filter?: string }> = [];
	let uiStateChanges = 0;

	const subView = new LazyPiWorkspaceView({
		tui: { requestRender() {}, terminal: { rows: 22, columns: 68 } } as any,
		checkpoints,
		subagentMode: true,
		subagentLabel: "login-api",
		extensions: {
			getSkills: () => [],
			getPlugins: () => [],
			getMcpServers: () => [],
			getSkillScope: () => "global",
			getMcpScope: () => "global",
			getSkillSort: () => "alpha",
			getMcpTotalToolCount: () => 0,
			getPendingChangeCount: () => 0,
			getEnabledSkillCount: () => 0,
			areAllSkillsDisabled: () => false,
			getSkillGroups: () => [],
			getCounts: () => ({
				enabledSkills: 4,
				totalSkills: 8,
				enabledPlugins: 2,
				totalPlugins: 2,
				enabledMcp: 1,
				totalMcp: 1,
			}),
		} as any,
		fuzzy: new FuzzyCommandEngine(),
		callbacks: {
			onSubmitPrompt() {},
			onToggleZen() {},
			onToggleExtCollapse() {},
			onExtensionsTabChange() {},
			onPinCheckpoint() {},
			onRefreshAll() {},
			onReloadSession() {},
			onAbortStreaming() {},
			getThreadTree: () => nodes,
			isThreadsDelegated: () => true,
			onFocusSharedThreads: (opts) => sharedFocusCalls.push({ filter: opts?.filter }),
			onThreadUiStateChange: () => uiStateChanges++,
			getSessionMeta: () => ({
				cwd: "/work/lazypi",
				cwdLabel: "lazypi",
				modelLabel: "gemini-4-neon",
				thinkingLevel: "high",
				contextLabel: "10k/1m",
				costLabel: "$0.01",
				streaming: true,
				git: { branch: "main", dirty: false, added: 0, removed: 0, modifiedFiles: 0, diffs: [] },
			}),
		},
	});

	try {
		// Auto-starts in Zen Subagent Stream Mode: clean header with ◆ login-api, compact status, NO [1]/[2]/[3]
		assert.equal(subView.isSubagentMode(), true);
		assert.equal(subView.isZenMode(), true);
		assert.equal(subView.isThreadsDelegated(), true);
		assert.equal(subView.isThreadsMinimized(), false);

		const streamFrame = stripAnsi(subView.render(68).join("\n"));
		assert.ok(streamFrame.includes("◆ login-api"), "Subagent Stream header must identify the subagent");
		assert.ok(streamFrame.includes("z Full"), "Subagent Stream status bar should offer z Full toggle");
		assert.ok(!streamFrame.includes("4/8s"), "Subagent Stream status bar should omit skills/plugins clutter");
		assert.ok(!streamFrame.includes("[1]"), "Subagent Stream view must not render [1]");
		assert.ok(!streamFrame.includes("[2]"), "Subagent Stream view must not render [2]");

		// Pressing '1' or 'gH' in delegated subagent pane delegates to the tab leader instead of opening local [1]
		subView.handleInput("1");
		assert.equal(sharedFocusCalls.length, 1);
		assert.equal(sharedFocusCalls[0]!.filter, undefined);
		assert.equal(subView.isZenMode(), true, "delegating 1 to leader must keep subagent in clean stream mode");

		subView.handleInput("g");
		subView.handleInput("H");
		assert.equal(sharedFocusCalls.length, 2);
		assert.equal(sharedFocusCalls[1]!.filter, "history");

		// Expanding subagent with z still suppresses [1] (both wide 2-col and narrow tabs!) because leader owns [1]
		subView.setZenMode(false);
		const expandedWide = stripAnsi(subView.render(100).join("\n"));
		assert.ok(expandedWide.startsWith("╭─ [2]"), "expanded delegated pane must start with [2] at row 0 without [1]");
		assert.ok(!expandedWide.includes(" [1] │"), "expanded delegated pane must never render [1] strip");
		const expandedNarrow = stripAnsi(subView.render(68).join("\n"));
		assert.ok(!expandedNarrow.includes("[1]Ses"), "narrow delegated pane must omit [1]Ses tab");
		assert.ok(expandedNarrow.includes("[2]Ckpt"), "narrow delegated pane still shows [2]Ckpt");
	} finally {
		subView.dispose();
	}

	// 4. Leader pane receiving targetPaneId uiSync expands [1] immediately (even out of Zen mode)
	const leaderView = new LazyPiWorkspaceView({
		tui: { requestRender() {}, terminal: { rows: 22, columns: 130 } } as any,
		checkpoints,
		zenMode: true,
		extensions: {
			getSkills: () => [],
			getPlugins: () => [],
			getMcpServers: () => [],
			getSkillScope: () => "global",
			getMcpScope: () => "global",
			getSkillSort: () => "alpha",
			getMcpTotalToolCount: () => 0,
			getPendingChangeCount: () => 0,
			getEnabledSkillCount: () => 0,
			areAllSkillsDisabled: () => false,
			getSkillGroups: () => [],
			getCounts: () => ({
				enabledSkills: 0,
				totalSkills: 0,
				enabledPlugins: 0,
				totalPlugins: 0,
				enabledMcp: 0,
				totalMcp: 0,
			}),
		} as any,
		fuzzy: new FuzzyCommandEngine(),
		callbacks: {
			onSubmitPrompt() {},
			onToggleZen() {},
			onToggleExtCollapse() {},
			onExtensionsTabChange() {},
			onPinCheckpoint() {},
			onRefreshAll() {},
			onReloadSession() {},
			onAbortStreaming() {},
			getThreadTree: () => nodes,
			isThreadsDelegated: () => false,
			onThreadUiStateChange: () => uiStateChanges++,
			getSessionMeta: () => ({
				cwd: "/work/lazypi",
				cwdLabel: "lazypi",
				modelLabel: "gemini-4-neon",
				thinkingLevel: "high",
				contextLabel: "10k/1m",
				costLabel: "$0.01",
				streaming: false,
				git: { branch: "main", dirty: false, added: 0, removed: 0, modifiedFiles: 0, diffs: [] },
			}),
		},
	});
	try {
		const matched = leaderView.applyThreadUiSync(
			{
				targetPaneId: "pane-main",
				activeFocus: "session",
				threadFilter: "history",
				zenMode: false,
				handedOffAt: Date.now(),
			},
			undefined,
			"pane-main",
		);
		assert.equal(matched, true);
		assert.equal(leaderView.isZenMode(), false, "leader must exit Zen when delegated 1 targets it");
		assert.equal(leaderView.isThreadsMinimized(), false, "leader must expand [1] immediately");
		assert.equal(leaderView.getThreadFilter(), "history");

		// Changing filter in [1] notifies onThreadUiStateChange so other workspaces stay synced
		const changesBefore = uiStateChanges;
		leaderView.handleInput("H");
		assert.ok(uiStateChanges > changesBefore, "changing [1] filter should emit onThreadUiStateChange");
	} finally {
		leaderView.dispose();
	}
});

test("UX audit fixes: single-Enter thread activation focuses Transcript, Rename Thread title, narrow [1]Thr, Kitty Shift+J/K, and muted History", () => {
	const checkpoints = new CheckpointStore();
	const extensions = {
		getSkills: () => [],
		getPlugins: () => [],
		getCounts: () => ({ enabledSkills: 0, totalSkills: 0, enabledPlugins: 0, totalPlugins: 0 }),
		getPendingChangeCount: () => 0,
	} as unknown as ExtensionsManager;

	const nodes: ThreadNode[] = Array.from({ length: 12 }, (_, i) => ({
		id: `t-${i}`,
		sessionPath: `/s/t-${i}.jsonl`,
		name: i === 0 ? "Current Thread" : `Thread ${i}`,
		projectRoot: "/work/lazypi",
		projectLabel: "lazypi",
		cwd: "/work/lazypi",
		kind: i === 0 ? "main" : "fork",
		status: i === 1 ? "blocked" : "idle",
		createdMs: 1000 + i,
		modifiedMs: 2000 - i,
		messageCount: i === 1 ? 0 : 2,
		depth: 0,
		prefix: "",
		hasChildren: false,
		childCount: 0,
		isCurrent: i === 0,
		resolved: i === 11,
	}));
	nodes[11]!.status = "done";

	const switchedForks: string[] = [];
	const view = new LazyPiWorkspaceView({
		tui: { requestRender() {}, terminal: { rows: 24, columns: 120 } } as unknown as TUI,
		checkpoints,
		extensions,
		fuzzyEngine: new FuzzyCommandEngine(),
		callbacks: {
			onSubmitPrompt() {},
			onToggleZen() {},
			onToggleExtCollapse() {},
			onExtensionsTabChange() {},
			onPinCheckpoint() {},
			onRefreshAll() {},
			onReloadSession() {},
			onAbortStreaming() {},
			onSwitchFork: (path) => switchedForks.push(path),
			getThreadTree: () => nodes,
			getSessionMeta: () => ({
				cwd: "/work/lazypi",
				cwdLabel: "lazypi",
				modelLabel: "gemini-4-neon",
				thinkingLevel: "high",
				contextLabel: "10k/1m",
				costLabel: "$0.01",
				streaming: false,
				git: { branch: "main", dirty: false, added: 0, removed: 0, modifiedFiles: 0, diffs: [] },
			}),
		},
	});
	try {
		// #16: Narrow mode tab shows [1]Thr when thread tree is active
		const narrowFrame = stripAnsi(view.render(64).join("\n"));
		assert.ok(narrowFrame.includes("[1]Thr"), "narrow tab should show [1]Thr when thread tree is active");

		// #16: Rename from [1] Threads says "Rename Thread (r)" and "Thread"
		view.focusPane("session");
		view.render(120);
		view.handleInput("g");
		view.handleInput("j"); // Current Thread (after project header)
		view.handleInput("j"); // Thread 1
		const previewFrame = stripAnsi(view.render(120).join("\n"));
		assert.ok(
			previewFrame.includes("No messages recorded in this thread yet."),
			"empty thread preview should say thread, not fork",
		);
		view.handleInput("r");
		const renameFrame = stripAnsi(view.render(120).join("\n"));
		assert.ok(renameFrame.includes("Rename Thread"), "thread rename modal must say Rename Thread");
		assert.equal(renameFrame.includes("Rename Thread (r)"), false, "title should omit redundant (r)");
		assert.equal(renameFrame.includes("▶ Name"), false, "single-input rename modal should omit redundant Name field label");
		view.handleInput("\x1b");

		// #12: Kitty CSI-u Shift+J (\x1b[74;2u) pages down in [1] Threads
		view.handleInput("\x1b[74;2u");
		view.handleInput("\x1b[75;2u"); // Shift+K pages back up
		// Return to Thread 1 (project header -> Current Thread -> Thread 1) and press Enter -> activates thread AND focuses output on the same Enter
		view.handleInput("g");
		view.handleInput("j");
		view.handleInput("j");
		view.handleInput("\r");
		assert.equal(switchedForks[0], "/s/t-1.jsonl");
		assert.equal(view.getActiveFocus(), "output", "Enter on another thread in [1] must focus output on the same Enter");

		// Herdr handoff with activeFocus: "output" lands target pane directly on Transcript with [1] minimized
		view.focusPane("session");
		const applied = view.applyThreadUiSync(
			{
				targetSessionPath: "/s/t-0.jsonl",
				activeFocus: "output",
				handedOffAt: Date.now(),
			},
			"/s/t-0.jsonl",
		);
		assert.equal(applied, true);
		assert.equal(view.getActiveFocus(), "output");
		assert.equal(view.isThreadsMinimized(), true);

		// #12: History resolved thread paints status muted instead of bright green
		view.focusPane("session");
		view.handleInput("H");
		view.handleInput("g"); // keep cursor on project header so Thread 11 renders unselected
		const rawHist = view.render(120).join("\n");
		const histLine = rawHist.split("\n").find((l) => stripAnsi(l).slice(0, 32).includes("Thread 11")) ?? "";
		assert.ok(stripAnsi(histLine).includes("hist"), "History row should show hist badge");
		assert.equal(histLine.includes("\x1b[32mhist"), false, "resolved History status must not paint bright green");

		// Child-to-parent handoff from a different-tab pane (even legacy activeFocus: "session") focuses output on 1 Enter,
		// while explicit sourceAction: "focus-threads" still opens [1] Threads!
		nodes[0]!.tabId = "tab-parent";
		nodes[1]!.tabId = "tab-child";
		view.focusPane("session");
		view.applyThreadUiSync(
			{
				lastVisitedPath: "/s/t-1.jsonl",
				targetSessionPath: "/s/t-0.jsonl",
				activeFocus: "session",
				handedOffAt: Date.now(),
			},
			"/s/t-0.jsonl",
		);
		assert.equal(
			view.getActiveFocus(),
			"output",
			"cross-tab child-to-parent handoff without focus-threads intent must focus output",
		);
		view.applyThreadUiSync(
			{
				lastVisitedPath: "/s/t-1.jsonl",
				targetSessionPath: "/s/t-0.jsonl",
				activeFocus: "session",
				sourceAction: "focus-threads",
				handedOffAt: Date.now() + 10,
			},
			"/s/t-0.jsonl",
		);
		assert.equal(
			view.getActiveFocus(),
			"session",
			"explicit focus-threads handoff must still open [1] Threads",
		);
	} finally {
		view.dispose();
	}
});

test("Herdr bridge resolves config paths, named-pipe endpoints, CRLF TOML, and session quoting across Linux and Windows", async () => {
	// 1. Config & socket paths on Linux (default + XDG + explicit override)
	assert.equal(
		resolveHerdrConfigDir({}, "linux", "/home/alice"),
		"/home/alice/.config/herdr",
	);
	assert.equal(
		resolveHerdrConfigPath({}, "linux", "/home/alice"),
		"/home/alice/.config/herdr/config.toml",
	);
	assert.equal(
		resolveHerdrConfigPath({ XDG_CONFIG_HOME: "/xdg/cfg" }, "linux", "/home/alice"),
		"/xdg/cfg/herdr/config.toml",
	);
	assert.equal(
		resolveHerdrConfigPath({ HERDR_CONFIG_PATH: "/custom/herdr.toml" }, "linux", "/home/alice"),
		"/custom/herdr.toml",
	);
	assert.equal(
		resolveHerdrSocketPath({}, "linux", "/home/alice"),
		"/home/alice/.config/herdr/herdr.sock",
	);
	assert.equal(
		resolveHerdrSocketEndpoint("/home/alice/.config/herdr/herdr.sock", "linux"),
		"/home/alice/.config/herdr/herdr.sock",
	);

	// 2. Config & socket paths + named pipe endpoint on Windows
	assert.equal(
		resolveHerdrConfigDir(
			{ APPDATA: "C:\\Users\\Alice\\AppData\\Roaming" },
			"win32",
			"C:\\Users\\Alice",
		),
		"C:\\Users\\Alice\\AppData\\Roaming\\herdr",
	);
	assert.equal(
		resolveHerdrConfigPath(
			{ APPDATA: "C:\\Users\\Alice\\AppData\\Roaming" },
			"win32",
			"C:\\Users\\Alice",
		),
		"C:\\Users\\Alice\\AppData\\Roaming\\herdr\\config.toml",
	);
	assert.equal(
		resolveHerdrConfigPath({}, "win32", "C:\\Users\\Alice"),
		"C:\\Users\\Alice\\AppData\\Roaming\\herdr\\config.toml",
	);
	assert.equal(
		resolveHerdrSocketPath(
			{ APPDATA: "C:\\Users\\Alice\\AppData\\Roaming" },
			"win32",
			"C:\\Users\\Alice",
		),
		"C:\\Users\\Alice\\AppData\\Roaming\\herdr\\herdr.sock",
	);
	assert.equal(
		resolveHerdrSocketEndpoint("C:\\Users\\Alice\\AppData\\Roaming\\herdr\\herdr.sock", "win32"),
		"\\\\.\\pipe\\C:\\Users\\Alice\\AppData\\Roaming\\herdr\\herdr.sock",
	);
	assert.equal(
		resolveHerdrSocketEndpoint(
			"\\\\.\\pipe\\C:\\Users\\Alice\\AppData\\Roaming\\herdr\\herdr.sock",
			"win32",
		),
		"\\\\.\\pipe\\C:\\Users\\Alice\\AppData\\Roaming\\herdr\\herdr.sock",
	);
	assert.equal(isHerdrEnvironment({ HERDR_ENV: "1" }), true);

	// 3. Cross-platform session path quoting (Linux POSIX single quotes vs Windows PowerShell/cmd-safe quoting)
	assert.equal(
		shellQuoteSessionPath("/home/alice/my sessions/a'b.jsonl", "linux"),
		"'/home/alice/my sessions/a'\\''b.jsonl'",
	);
	assert.equal(
		shellQuoteSessionPath("C:\\Users\\Alice\\.pi\\agent\\sessions\\abc.jsonl", "win32"),
		"C:\\Users\\Alice\\.pi\\agent\\sessions\\abc.jsonl",
	);
	assert.equal(
		shellQuoteSessionPath("C:\\Users\\Alice Smith\\.pi\\sessions\\abc.jsonl", "win32"),
		'"C:\\Users\\Alice Smith\\.pi\\sessions\\abc.jsonl"',
	);

	// 4. HerdrBridge with platform="win32" emits Windows-safe session spawn command
	const sentCommands: string[] = [];
	const winBridge = new HerdrBridge({
		socketPath: "\\\\.\\pipe\\C:\\Users\\Alice\\AppData\\Roaming\\herdr\\herdr.sock",
		platform: "win32",
		requestFn: async (method, params) => {
			if (method === "tab.create") {
				return { ok: true, result: { tab: { tab_id: "t1" }, root_pane: { pane_id: "p1" } } };
			}
			if (method === "pane.send_text") {
				sentCommands.push(String(params?.text ?? ""));
			}
			return { ok: true, result: {} };
		},
	});
	assert.equal(winBridge.isAvailable({ HERDR_ENV: "1" }), true);
	const spawned = await winBridge.spawnSessionInNewTab({
		cwd: "C:\\Users\\Alice\\repo",
		label: "Win Fork",
		sessionPath: "C:\\Users\\Alice\\.pi\\agent\\sessions\\s1.jsonl",
	});
	assert.equal(spawned.ok, true);
	assert.equal(sentCommands[0], "pi --session C:\\Users\\Alice\\.pi\\agent\\sessions\\s1.jsonl");

	// 5. patchHerdrConfigToml handles Windows UTF-8 BOM + CRLF without creating duplicate [ui] sections
	const winToml = "\uFEFFonboarding = false\r\n\r\n[ui]\r\nsidebar_width = 26\r\n";
	const patched = patchHerdrConfigToml(winToml);
	assert.equal(patched.changed, true);
	assert.equal((patched.nextToml.match(/^\[ui\]$/gm) ?? []).length, 1);
	assert.ok(patched.nextToml.includes("onboarding = false"));
	assert.ok(patched.nextToml.includes("sidebar_start_collapsed = true"));
	assert.ok(patched.nextToml.includes('sidebar_collapsed_mode = "hidden"'));
	assert.equal(patchHerdrConfigToml(patched.nextToml).changed, false);

	// 6. Windows worktree & home path helpers work alongside POSIX paths
	assert.equal(
		formatDisplayDir("C:\\Users\\Alice\\Repositories\\lazypi", "C:\\Users\\Alice"),
		"~/Repositories/lazypi",
	);
	assert.equal(formatDisplayDir("/home/alice/repo", "/home/alice"), "~/repo");
	const wtRoot = resolveProjectRoot("C:\\Users\\Alice\\repo\\.worktrees\\feat-x");
	assert.ok(
		wtRoot.endsWith("repo") && !wtRoot.includes(".worktrees"),
		`expected worktree root to strip .worktrees, got ${wtRoot}`,
	);
});

test("large parent session (>1MB) preserves subagent hierarchy identically from parent, another project, and subagent worktree (.herdr/worktrees/)", async () => {
	const tempAgentDir = mkdtempSync(join(tmpdir(), "lazypi-hierarchy-"));
	try {
		const projADir = join(tempAgentDir, "sessions", "--home-user-Projects-Alpha--");
		const projBDir = join(tempAgentDir, "sessions", "--home-user-Projects-Beta--");
		const wtSessionDir = join(
			tempAgentDir,
			"sessions",
			"--home-user-.herdr-worktrees-Alpha-feat-ui--",
		);
		mkdirSync(projADir, { recursive: true });
		mkdirSync(projBDir, { recursive: true });
		mkdirSync(wtSessionDir, { recursive: true });

		const parentFile = join(projADir, "2026-12-26T08-00-00-000Z_parent.jsonl");
		const subFile = join(wtSessionDir, "2026-12-26T08-05-00-000Z_sub-ui.jsonl");
		const otherFile = join(projBDir, "2026-12-27T10-00-00-000Z_beta.jsonl");

		const alphaCwd = "/home/user/Projects/Alpha";
		const betaCwd = "/home/user/Projects/Beta";
		const subWorktreeCwd = "/home/user/.herdr/worktrees/Alpha/feat-ui";

		// Build a >1.2MB parent session with the subagent toolResult + subagent_result buried in the MIDDLE
		// (well past the old 128KB head and well before the old 128KB tail!).
		const padChunk = "x".repeat(40_000);
		const parentLines: string[] = [
			JSON.stringify({
				type: "session",
				version: 3,
				id: "parent-id",
				timestamp: "2026-12-26T08:00:00.000Z",
				cwd: alphaCwd,
			}),
			JSON.stringify({
				type: "session_info",
				id: "si1",
				timestamp: "2026-12-26T08:00:01.000Z",
				name: "Alpha Coordinator",
			}),
			JSON.stringify({
				type: "message",
				id: "u1",
				timestamp: "2026-12-26T08:00:02.000Z",
				message: { role: "user", content: "Coordinate Alpha release" },
			}),
		];
		for (let i = 0; i < 16; i++) {
			parentLines.push(
				JSON.stringify({
					type: "message",
					id: `pad-head-${i}`,
					timestamp: "2026-12-26T08:01:00.000Z",
					message: { role: "assistant", content: [{ type: "text", text: padChunk }] },
				}),
			);
		}
		// Middle of file (~640KB offset): subagent launch + completion
		parentLines.push(
			JSON.stringify({
				type: "message",
				id: "tr-sub",
				timestamp: "2026-12-26T08:05:00.000Z",
				message: {
					role: "toolResult",
					toolCallId: "tc-sub-1",
					toolName: "subagent",
					details: {
						name: "alpha-ui-1",
						sessionFile: subFile,
						model: "gemini-4-neon",
						worktree: { branch: "feat-ui", path: subWorktreeCwd },
					},
					content: [{ type: "text", text: "Launched alpha-ui-1" }],
				},
			}),
			JSON.stringify({
				type: "custom_message",
				id: "cm-sub",
				customType: "subagent_result",
				timestamp: "2026-12-26T08:06:00.000Z",
				details: {
					name: "alpha-ui-1",
					sessionFile: subFile,
					exitCode: 0,
				},
				content: "Done",
			}),
		);
		for (let i = 0; i < 16; i++) {
			parentLines.push(
				JSON.stringify({
					type: "message",
					id: `pad-tail-${i}`,
					timestamp: "2026-12-26T08:10:00.000Z",
					message: { role: "assistant", content: [{ type: "text", text: padChunk }] },
				}),
			);
		}
		writeFileSync(parentFile, `${parentLines.join("\n")}\n`, "utf8");

		// Subagent session has NO parentSession header and lives in .herdr/worktrees/Alpha/feat-ui
		writeFileSync(
			subFile,
			[
				JSON.stringify({
					type: "session",
					version: 3,
					id: "sub-id",
					timestamp: "2026-12-26T08:05:01.000Z",
					cwd: subWorktreeCwd,
				}),
				JSON.stringify({
					type: "message",
					id: "su1",
					timestamp: "2026-12-26T08:05:02.000Z",
					message: { role: "user", content: "Build dashboard UI" },
				}),
			].join("\n") + "\n",
			"utf8",
		);

		writeFileSync(
			otherFile,
			[
				JSON.stringify({
					type: "session",
					version: 3,
					id: "beta-id",
					timestamp: "2026-12-27T10:00:00.000Z",
					cwd: betaCwd,
				}),
				JSON.stringify({
					type: "message",
					id: "bu1",
					timestamp: "2026-12-27T10:00:01.000Z",
					message: { role: "user", content: "Work on Beta" },
				}),
			].join("\n") + "\n",
			"utf8",
		);

		// Helper that verifies the exact parent -> child relationship under project "Alpha"
		const assertConsistentHierarchy = (tree: ThreadNode[], label: string, cwd: string) => {
			const parentNode = tree.find((n) => n.sessionPath === normalizeThreadPath(parentFile));
			const subNode = tree.find((n) => n.sessionPath === normalizeThreadPath(subFile));
			assert.ok(parentNode, `${label}: parent must exist`);
			assert.ok(subNode, `${label}: subagent must exist`);
			assert.equal(parentNode.kind, "main", `${label}: parent kind`);
			assert.equal(parentNode.depth, 0, `${label}: parent depth`);
			assert.equal(parentNode.childCount, 1, `${label}: parent must have 1 child`);
			assert.equal(subNode.kind, "subagent", `${label}: subagent kind must stay subagent`);
			assert.equal(subNode.name, "alpha-ui-1", `${label}: subagent keeps launched name`);
			assert.equal(subNode.depth, 1, `${label}: subagent depth must stay 1`);
			assert.equal(
				subNode.parentSessionPath,
				normalizeThreadPath(parentFile),
				`${label}: subagent parentSessionPath must point to parent`,
			);
			assert.equal(subNode.projectName, "Alpha", `${label}: subagent projectName must be Alpha`);

			const vis = getVisibleThreadNodes(tree, "global", undefined, cwd);
			const projHeaders = vis.filter((n) => n.kind === "project").map((n) => n.name);
			assert.equal(
				projHeaders.includes("feat-ui"),
				false,
				`${label}: deleted .herdr/worktrees subagent must never spawn fake project`,
			);
			const visSub = vis.find((n) => n.sessionPath === normalizeThreadPath(subFile));
			assert.equal(visSub?.depth, 2, `${label}: visible subagent sits at depth 2 under Alpha -> Parent`);
		};

		// Scenario 1: Viewed from the parent thread
		const fromParent = await listWorkspaceThreadTree({
			cwd: alphaCwd,
			agentDir: tempAgentDir,
			currentSessionFile: parentFile,
			includeAllProjects: true,
		});
		assertConsistentHierarchy(fromParent, "from parent", alphaCwd);

		// Scenario 2: Viewed from another project (Beta) — must NOT pass parent's branch entries!
		const fromOtherProject = await listWorkspaceThreadTree({
			cwd: betaCwd,
			agentDir: tempAgentDir,
			currentSessionFile: otherFile,
			includeAllProjects: true,
		});
		assertConsistentHierarchy(fromOtherProject, "from another project", betaCwd);

		// Scenario 3: Viewed from the subagent thread itself (inside .herdr/worktrees/Alpha/feat-ui)
		const fromSubagent = await listWorkspaceThreadTree({
			cwd: subWorktreeCwd,
			agentDir: tempAgentDir,
			currentSessionFile: subFile,
			includeAllProjects: true,
		});
		assertConsistentHierarchy(fromSubagent, "from subagent thread", subWorktreeCwd);

		// Scenario 4: Even if the parent was resolved, visiting the subagent keeps the parent visible above it
		const store = { version: 1 as const, resolved: {}, metadata: {} };
		markThreadResolved(store, parentFile, { name: "Alpha Coordinator", kind: "main" });
		markThreadResolved(store, subFile, {
			name: "alpha-ui-1",
			kind: "subagent",
			parentSessionPath: parentFile,
		});
		const fromResolvedSub = await listWorkspaceThreadTree({
			cwd: subWorktreeCwd,
			agentDir: tempAgentDir,
			currentSessionFile: subFile,
			includeAllProjects: true,
			persisted: store,
		});
		const visResolvedSub = getVisibleThreadNodes(fromResolvedSub, "global", undefined, subWorktreeCwd);
		const visParent = visResolvedSub.find((n) => n.sessionPath === normalizeThreadPath(parentFile));
		const visChild = visResolvedSub.find((n) => n.sessionPath === normalizeThreadPath(subFile));
		assert.ok(visParent, "resolved parent ancestor must remain visible when visiting its subagent");
		assert.equal(visChild?.depth, 2, "visited subagent stays nested under its resolved parent");

		// Verify disk session index cache was persisted
		const indexPath = join(tempAgentDir, ".lazy-cache", "lazypi-session-index-v1.json");
		const indexRaw = JSON.parse(readFileSync(indexPath, "utf8")) as {
			version: number;
			entries: Record<string, { subagentLinks: unknown[] }>;
		};
		assert.equal(indexRaw.version, 1);
		assert.equal(indexRaw.entries[normalizeThreadPath(parentFile)]?.subagentLinks.length, 1);

		// Verify resolveProjectRoot handles both .herdr/worktrees/<repo>/<branch> and .herdr-worktrees/<repo>/<branch>
		const known = new Set([normalizeThreadPath(alphaCwd)]);
		assert.equal(
			resolveProjectRoot("/home/user/.herdr/worktrees/Alpha/deleted-branch", known),
			normalizeThreadPath(alphaCwd),
		);
		assert.equal(
			resolveProjectRoot("/home/user/.herdr-worktrees/Alpha/deleted-branch", known),
			normalizeThreadPath(alphaCwd),
		);
	} finally {
		rmSync(tempAgentDir, { recursive: true, force: true });
	}
});

