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
	patchHerdrConfigToml,
	shellQuotePosix,
	type HerdrRequestFn,
	type HerdrSnapshot,
} from "../extensions/lazypi/herdr-bridge.ts";
import {
	buildThreadTree,
	consumePendingThreadPrompt,
	countThreadAttention,
	createFreshThreadSession,
	createParallelForkSession,
	extractSubagentLinksFromEntries,
	findAttentionThread,
	findNextThread,
	findParentThread,
	formatDisplayDir,
	fuzzyFindDirectories,
	getBulkResolvableChildThreads,
	getVisibleThreadNodes,
	listDirectoryCompletions,
	loadThreadStore,
	markThreadResolved,
	markThreadUnresolved,
	readThreadUiSync,
	resolveBaseDirectory,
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

	const bridge = new HerdrBridge({ socketPath: "/nonexistent/herdr.sock", requestFn: mockRequest });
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
	const mainPath = "/sessions/main.jsonl";
	const forkPath = "/sessions/fork-auth.jsonl";
	const sub1Path = "/sessions/sub-research.jsonl";
	const sub2Path = "/sessions/sub-audit.jsonl";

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

	// Collapsing main hides children in Active view
	const collapsed = new Set([mainPath]);
	assert.equal(getVisibleThreadNodes(tree, "active", collapsed).length, 1);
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

	// 1. Initial render shows [1] Active(3) · Hist(1), tree children, and !1 blocked badge
	const frame1 = stripAnsi(view.render(140).join("\n"));
	assert.ok(frame1.includes("[1] Active(3)"));
	assert.ok(frame1.includes("Hist(1)"));
	assert.ok(frame1.includes("Auth worktree"));
	assert.ok(frame1.includes("herdr-research-1"));
	assert.ok(frame1.includes("!1"));

	// 2. Focus [1] Threads, move down to Auth worktree -> live-previews in BOTH [2] Checkpoints & [4] Output
	view.handleInput("1");
	view.handleInput("j");
	const previewFrame = stripAnsi(view.render(140).join("\n"));
	assert.ok(previewFrame.includes("Worktree preview prompt"), "[2] should preview highlighted thread checkpoints");
	assert.ok(previewFrame.includes("preview"), "[2] should display preview badge");
	assert.ok(previewFrame.includes("Previewing worktree thread output in [4]!"));

	// Export & apply uiSync handoff preserves lastVisitedPath so gl hops back cleanly
	const handoff = view.exportThreadUiSync("/s/fork-wt.jsonl");
	assert.equal(handoff.lastVisitedPath, "/s/main.jsonl");
	assert.equal(handoff.activeFocus, "session");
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
	assert.equal(view.getThreadFilter(), "active");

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

	// 8. f/F open parallel fork & worktree fork modals, Tab toggles mode, Enter submits
	view.handleInput("2"); // focus Checkpoints
	view.handleInput("F");
	const wtModal = stripAnsi(view.render(140).join("\n"));
	assert.ok(wtModal.includes("Worktree Fork c01 (F)"));
	assert.ok(wtModal.includes("Worktree"));
	for (const ch of "wt-exp") view.handleInput(ch);
	view.handleInput("\r");
	assert.deepEqual(forkSubmissions.at(-1), { id: "c01", name: "wt-exp", worktree: true });

	// f opens regular parallel fork modal, Tab toggles it to worktree!
	view.handleInput("f");
	const regModal = stripAnsi(view.render(140).join("\n"));
	assert.ok(regModal.includes("Fork Checkpoint c01 (f)"));
	view.handleInput("\t");
	const toggledModal = stripAnsi(view.render(140).join("\n"));
	assert.ok(toggledModal.includes("Worktree Fork c01 (F)"));
	view.handleInput("\x1b"); // Esc

	// 9. n/N create fresh parallel threads with selectable base DIR & worktree MODE
	view.handleInput("1"); // focus [1] Threads
	view.handleInput("n");
	const newModal = stripAnsi(view.render(140).join("\n"));
	assert.ok(newModal.includes("New Thread (n)"));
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
	assert.ok(newWtModal.includes("New Worktree Thread (N)"));
	for (const ch of "wt-clean") view.handleInput(ch);
	view.handleInput("\r");
	assert.deepEqual(newThreads.at(-1), { name: "wt-clean", worktree: true, cwd: "/repo" });

	// gn from [4] Output opens New Thread modal globally
	view.handleInput("4");
	view.handleInput("g");
	view.handleInput("n");
	assert.ok(stripAnsi(view.render(140).join("\n")).includes("New Thread (n)"));
	view.handleInput("\x1b");

	// gF from [4] Output opens Worktree Fork modal globally
	view.handleInput("g");
	view.handleInput("F");
	assert.ok(stripAnsi(view.render(140).join("\n")).includes("Worktree Fork c01 (F)"));
	view.handleInput("\x1b");

	// Context-sensitive hotkey cheatsheet adapts to active pane with Title Case headings
	view.handleInput("1"); // [1] Threads
	view.handleInput("?");
	const threadsHelp = stripAnsi(view.render(140).join("\n"));
	assert.ok(threadsHelp.includes("Keybindings · [1] Threads"));
	assert.ok(threadsHelp.includes("Current Pane · [1] Threads"));
	assert.ok(threadsHelp.includes("Thread Chords"));
	assert.ok(!threadsHelp.includes("PANES & VIM NAVIGATION"));
	view.handleInput("?");

	view.handleInput("3"); // [3] Extensions (Skills)
	view.handleInput("?");
	const skillsHelp = stripAnsi(view.render(140).join("\n"));
	assert.ok(skillsHelp.includes("Keybindings · [3] Skills"));
	assert.ok(skillsHelp.includes("Current Pane · [3] Skills"));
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

		const activeVisible = getVisibleThreadNodes(tree, "active");
		assert.deepEqual(
			activeVisible.map((n) => n.name),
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

		// When >12 active roots are newer than current, current thread is still retained at its true recency position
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
		const manyActive = getVisibleThreadNodes(manyTree, "active");
		assert.equal(manyActive.length, 13, "should keep 12 newest active roots plus older current root");
		assert.equal(manyActive[0]!.name, "Recent 13", "newest thread must be first");
		assert.equal(manyActive[manyActive.length - 1]!.name, "Old Current", "older current stays at its true recency slot");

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

	const visible = getVisibleThreadNodes(tree, "active");
	// Branch A rises above Branch B because its grandchild was active at 5000;
	// Orig Subagent stays under Root (NOT stolen by Branch B);
	// Resolved Branch C is excluded so Orig Subagent becomes the final child with `└─` (no dangling `├─`);
	// Active child of Resolved Parent promotes cleanly to depth 0 root (no orphaned `└─`).
	assert.deepEqual(
		visible.map((n) => `${n.prefix}${n.name}`),
		[
			"Root",
			"├─Branch A",
			"│ └─Hot Grandchild",
			"├─Branch B",
			"└─Orig Subagent",
			"Promoted Child",
		],
	);
	assert.equal(visible[0]!.hasChildren, true);
	assert.equal(visible[0]!.childCount, 3, "Root childCount should only count unresolved active children");
	assert.equal(visible[3]!.hasChildren, false, "Branch B must not steal Root's subagent");
	assert.equal(visible[5]!.depth, 0, "active child of a resolved parent promotes cleanly to root");
	assert.equal(visible[5]!.prefix, "");
});
