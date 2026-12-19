import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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
	assert.ok(first.nextToml.includes("hide_tab_bar_when_single_tab = true"));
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
