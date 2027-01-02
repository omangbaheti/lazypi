import assert from "node:assert/strict";
import { mkdirSync, readFileSync, utimesSync, writeFileSync } from "node:fs";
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
	discoverSubagentLinksFromArtifacts,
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
import { stripAnsi, withTempDir } from "./test-helpers.ts";

const makeSession = (id: string, path: string, name: string, modifiedMs: number, opts: Partial<SessionInfo> = {}): SessionInfo => ({
	id, path, cwd: opts.cwd ?? "/repo", name, firstMessage: name, allMessagesText: opts.allMessagesText ?? "",
	created: opts.created ?? new Date(modifiedMs - 100), modified: new Date(modifiedMs), messageCount: opts.messageCount ?? 2,
	parentSessionPath: opts.parentSessionPath,
});

const emptyExt = (counts: Record<string, number> = {}) => ({
	getSkills: () => [], getPlugins: () => [], getMcpServers: () => [], getSkillScope: () => "global",
	getMcpScope: () => "global", getSkillSort: () => "alpha", getMcpTotalToolCount: () => 0,
	getPendingChangeCount: () => 0, getEnabledSkillCount: () => 0, areAllSkillsDisabled: () => false,
	getSkillGroups: () => [],
	getCounts: () => ({ enabledSkills: 0, totalSkills: 0, enabledPlugins: 0, totalPlugins: 0, enabledMcp: 0, totalMcp: 0, ...counts }),
}) as any;

const makeThreadView = (opts: {
	cols?: number; rows?: number; checkpoints?: CheckpointStore; zenMode?: boolean;
	subagentMode?: boolean; subagentLabel?: string; extCounts?: Record<string, number>;
	callbacks?: Record<string, unknown>; meta?: Record<string, unknown>;
} = {}) => new LazyPiWorkspaceView({
	tui: { terminal: { columns: opts.cols ?? 140, rows: opts.rows ?? 36 }, requestRender() {} } as any,
	theme: { fg: (_c: string, s: string) => s, bg: (_c: string, s: string) => s, bold: (s: string) => s } as any,
	checkpoints: opts.checkpoints ?? new CheckpointStore(),
	extensions: emptyExt(opts.extCounts),
	fuzzy: new FuzzyCommandEngine(),
	zenMode: opts.zenMode,
	subagentMode: opts.subagentMode,
	subagentLabel: opts.subagentLabel,
	callbacks: {
		onSubmitPrompt() {}, onToggleZen() {}, onToggleExtCollapse() {}, onExtensionsTabChange() {},
		onPinCheckpoint() {}, onRefreshAll: async () => {}, onReloadSession() {}, onAbortStreaming() {},
		onRequestExit() {}, onCopyText: async () => true,
		getSessionMeta: () => ({
			cwd: "/repo", cwdLabel: "lazypi", modelLabel: "gemini-4-neon", thinkingLevel: "high",
			contextLabel: "10k/1m", costLabel: "$0.01", streaming: false,
			git: { isRepo: true, branch: "main", dirty: false, added: 0, removed: 0, modifiedFiles: 0, diffs: [] },
			...opts.meta,
		}),
		...opts.callbacks,
	} as any,
});

const typeKeys = (view: LazyPiWorkspaceView, seq: string | readonly string[]) => {
	for (const k of seq) view.handleInput(k);
};

const clickAt = (x: number, y: number, w = 150, h = 24) => ({
	type: "click" as const, button: "left" as const, x, y, screenX: x, screenY: y, width: w, height: h, shift: false, alt: false, ctrl: false,
});

test("patchHerdrConfigToml and HerdrBridge handle TOML patching, cross-platform paths/quoting, and RPCs", async () => {
	const first = patchHerdrConfigToml('[theme]\nname = "tokyo-night"\n\n[ui]\nsidebar_width = 28\n');
	assert.equal(first.changed, true);
	for (const s of ['name = "tokyo-night"', "sidebar_start_collapsed = true", 'sidebar_collapsed_mode = "hidden"', "hide_tab_bar_when_single_tab = false", 'pane_borders = "off"', "pane_outer_borders = false", 'prefix = "ctrl+space"']) {
		assert.ok(first.nextToml.includes(s), s);
	}
	assert.deepEqual(patchHerdrConfigToml(first.nextToml), { changed: false, nextToml: first.nextToml });
	const custom = patchHerdrConfigToml('[keys]\nprefix = "ctrl+a"\n');
	assert.ok(custom.nextToml.includes('prefix = "ctrl+a"') && !custom.nextToml.includes('prefix = "ctrl+space"'));

	const winPatched = patchHerdrConfigToml('\uFEFFonboarding = false\r\n\r\n[ui]\r\nsidebar_width = 26\r\n');
	assert.equal(winPatched.changed, true);
	assert.equal((winPatched.nextToml.match(/^\[ui\]$/gm) ?? []).length, 1);
	for (const s of ["onboarding = false", "sidebar_start_collapsed = true", 'sidebar_collapsed_mode = "hidden"']) assert.ok(winPatched.nextToml.includes(s));
	assert.equal(patchHerdrConfigToml(winPatched.nextToml).changed, false);

	const pathCases = [
		[resolveHerdrConfigDir({}, "linux", "/home/alice"), "/home/alice/.config/herdr"],
		[resolveHerdrConfigPath({}, "linux", "/home/alice"), "/home/alice/.config/herdr/config.toml"],
		[resolveHerdrConfigPath({ XDG_CONFIG_HOME: "/xdg/cfg" }, "linux", "/home/alice"), "/xdg/cfg/herdr/config.toml"],
		[resolveHerdrConfigPath({ HERDR_CONFIG_PATH: "/custom/herdr.toml" }, "linux", "/home/alice"), "/custom/herdr.toml"],
		[resolveHerdrSocketPath({}, "linux", "/home/alice"), "/home/alice/.config/herdr/herdr.sock"],
		[resolveHerdrSocketEndpoint("/home/alice/.config/herdr/herdr.sock", "linux"), "/home/alice/.config/herdr/herdr.sock"],
		[resolveHerdrConfigDir({ APPDATA: "C:\\Users\\Alice\\AppData\\Roaming" }, "win32", "C:\\Users\\Alice"), "C:\\Users\\Alice\\AppData\\Roaming\\herdr"],
		[resolveHerdrConfigPath({ APPDATA: "C:\\Users\\Alice\\AppData\\Roaming" }, "win32", "C:\\Users\\Alice"), "C:\\Users\\Alice\\AppData\\Roaming\\herdr\\config.toml"],
		[resolveHerdrConfigPath({}, "win32", "C:\\Users\\Alice"), "C:\\Users\\Alice\\AppData\\Roaming\\herdr\\config.toml"],
		[resolveHerdrSocketPath({ APPDATA: "C:\\Users\\Alice\\AppData\\Roaming" }, "win32", "C:\\Users\\Alice"), "C:\\Users\\Alice\\AppData\\Roaming\\herdr\\herdr.sock"],
		[resolveHerdrSocketEndpoint("C:\\Users\\Alice\\AppData\\Roaming\\herdr\\herdr.sock", "win32"), "\\\\.\\pipe\\C:\\Users\\Alice\\AppData\\Roaming\\herdr\\herdr.sock"],
		[resolveHerdrSocketEndpoint("\\\\.\\pipe\\C:\\Users\\Alice\\AppData\\Roaming\\herdr\\herdr.sock", "win32"), "\\\\.\\pipe\\C:\\Users\\Alice\\AppData\\Roaming\\herdr\\herdr.sock"],
		[shellQuoteSessionPath("/home/alice/my sessions/a'b.jsonl", "linux"), "'/home/alice/my sessions/a'\\''b.jsonl'"],
		[shellQuoteSessionPath("C:\\Users\\Alice\\.pi\\agent\\sessions\\abc.jsonl", "win32"), "C:\\Users\\Alice\\.pi\\agent\\sessions\\abc.jsonl"],
		[shellQuoteSessionPath("C:\\Users\\Alice Smith\\.pi\\sessions\\abc.jsonl", "win32"), '"C:\\Users\\Alice Smith\\.pi\\sessions\\abc.jsonl"'],
		[formatDisplayDir("C:\\Users\\Alice\\Repositories\\lazypi", "C:\\Users\\Alice"), "~/Repositories/lazypi"],
		[formatDisplayDir("/home/alice/repo", "/home/alice"), "~/repo"],
	] as const;
	for (const [actual, expected] of pathCases) assert.equal(actual, expected);
	assert.equal(isHerdrEnvironment({ HERDR_ENV: "1" }), true);
	const wtRoot = resolveProjectRoot("C:\\Users\\Alice\\repo\\.worktrees\\feat-x");
	assert.ok(wtRoot.endsWith("repo") && !wtRoot.includes(".worktrees"));

	const calls: Array<{ method: string; params: Record<string, unknown> }> = [];
	const mockRequest: HerdrRequestFn = async (method, params) => {
		calls.push({ method, params });
		if (method === "session.snapshot") return { ok: true, result: { snapshot: { focused_workspace_id: "ws-1", focused_tab_id: "tab-1", focused_pane_id: "pane-1", workspaces: [{ workspace_id: "ws-1", name: "lazypi", cwd: "/repo" }], tabs: [{ tab_id: "tab-1", workspace_id: "ws-1", label: "main" }], panes: [{ pane_id: "pane-1", tab_id: "tab-1", workspace_id: "ws-1", cwd: "/repo" }], agents: [] } } };
		if (method === "workspace.create") return { ok: true, result: { workspace: { workspace_id: "ws-2", active_tab_id: "tab-ws-2" }, root_pane: { pane_id: "pane-ws-2" } } };
		if (method === "tab.create") return { ok: true, result: { tab: { tab_id: "tab-2" }, root_pane: { pane_id: "pane-2" } } };
		if (method === "worktree.create") return { ok: true, result: { worktree: { path: "/repo/.worktrees/auth-fix" }, workspace: { workspace_id: "ws-1" }, tab: { tab_id: "tab-3" }, root_pane: { pane_id: "pane-3" } } };
		return { ok: true, result: {} };
	};
	const bridge = new HerdrBridge({ socketPath: "/nonexistent/herdr.sock", requestFn: mockRequest, platform: "linux" });
	assert.deepEqual([bridge.isAvailable({}), bridge.isAvailable({ TERM_PROGRAM: "herdr" })], [false, true]);
	assert.equal(bridge.resolveCurrentWorkspaceId((await bridge.getSnapshot())!, {}), "ws-1");
	const spawned = await bridge.spawnSessionInNewTab({ workspaceId: "ws-1", cwd: "/repo", label: "Auth Fork", sessionPath: "/sessions/auth fork.jsonl", focus: false });
	assert.deepEqual([spawned.ok, spawned.paneId], [true, "pane-2"]);
	assert.equal(calls.find((c) => c.method === "pane.send_text")?.params.text, `pi --session ${shellQuotePosix("/sessions/auth fork.jsonl")}`);
	assert.ok(calls.some((c) => c.method === "pane.send_keys"));
	const wt = await bridge.createWorktree({ workspaceId: "ws-1", cwd: "/repo", branch: "fork/auth-fix", label: "Auth Fix", focus: false });
	assert.deepEqual([wt.ok, wt.worktreePath, wt.paneId], [true, "/repo/.worktrees/auth-fix", "pane-3"]);
	const wsSpawn = await bridge.spawnSessionInNewWorkspace({ cwd: "/repo", label: "Subagent 1", sessionPath: "/sessions/sub-1.jsonl", focus: true });
	assert.deepEqual([wsSpawn.ok, wsSpawn.workspaceId, wsSpawn.paneId], [true, "ws-2", "pane-ws-2"]);
	assert.equal(await bridge.focusThreadPane("pane-ws-2", "ws-2", "tab-ws-2"), true);
	assert.ok(calls.some((c) => c.method === "workspace.focus" && c.params.workspace_id === "ws-2"));
	assert.deepEqual([await bridge.focusPane("pane-2"), await bridge.closePane("pane-2")], [true, true]);

	const winCmds: string[] = [];
	const winBridge = new HerdrBridge({
		socketPath: "\\\\.\\pipe\\C:\\Users\\Alice\\AppData\\Roaming\\herdr\\herdr.sock", platform: "win32",
		requestFn: async (method, params) => {
			if (method === "tab.create") return { ok: true, result: { tab: { tab_id: "t1" }, root_pane: { pane_id: "p1" } } };
			if (method === "pane.send_text") winCmds.push(String(params?.text ?? ""));
			return { ok: true, result: {} };
		},
	});
	assert.equal(winBridge.isAvailable({ HERDR_ENV: "1" }), true);
	assert.equal((await winBridge.spawnSessionInNewTab({ cwd: "C:\\Users\\Alice\\repo", label: "Win Fork", sessionPath: "C:\\Users\\Alice\\.pi\\agent\\sessions\\s1.jsonl" })).ok, true);
	assert.equal(winCmds[0], "pi --session C:\\Users\\Alice\\.pi\\agent\\sessions\\s1.jsonl");
});

test("buildThreadTree handles hierarchy, attention, recency sorting, multi-level connectors, and cross-project History", () =>
	withTempDir("lazypi-thread-recency-", (dir) => {
		const mainPath = normalizeThreadPath("/sessions/main.jsonl");
		const forkPath = normalizeThreadPath("/sessions/fork-auth.jsonl");
		const sub1Path = normalizeThreadPath("/sessions/sub-research.jsonl");
		const sub2Path = normalizeThreadPath("/sessions/sub-audit.jsonl");
		const now = Date.now();
		const links = extractSubagentLinksFromEntries(mainPath, [
			{ type: "message", message: { role: "toolResult", toolName: "subagent", details: { name: "herdr-research-1", model: "claude-sonnet-5-5", sessionFile: sub1Path, exitCode: 0 }, content: [{ type: "text", text: "ok" }] } },
			{ type: "custom_message", customType: "subagent_result", details: { name: "herdr-audit-2", model: "gemini-4-neon", sessionFile: sub2Path, exitCode: 1, error: "timeout" }, content: "timeout" },
		]);
		assert.deepEqual(links.map((l) => [l.name, l.status]), [["herdr-research-1", "done"], ["herdr-audit-2", "error"]]);

		const tree = buildThreadTree({
			sessions: [
				makeSession("main-1", mainPath, "Main thread", now - 1000, { messageCount: 10 }),
				makeSession("fork-1", forkPath, "Auth worktree", now - 500, { cwd: "/repo/.worktrees/auth", parentSessionPath: mainPath, messageCount: 4 }),
			],
			herdrSnapshot: {
				focused_workspace_id: "ws-1", focused_tab_id: "tab-1", focused_pane_id: "pane-main",
				workspaces: [{ workspace_id: "ws-1", name: "lazypi", cwd: "/repo" }],
				tabs: [{ tab_id: "tab-1", workspace_id: "ws-1", label: "Main" }, { tab_id: "tab-2", workspace_id: "ws-1", label: "Auth" }],
				panes: [
					{ pane_id: "pane-main", tab_id: "tab-1", workspace_id: "ws-1", cwd: "/repo", agent_status: "idle", agent_session: { value: mainPath } },
					{ pane_id: "pane-fork", tab_id: "tab-2", workspace_id: "ws-1", cwd: "/repo/.worktrees/auth", agent_status: "blocked", agent_session: { value: forkPath } },
				],
				agents: [],
			},
			subagentLinks: links, currentSessionFile: mainPath, currentSessionId: "main-1", currentSessionName: "Main thread", currentCwd: "/repo", currentPaneId: "pane-main",
		});
		assert.deepEqual([tree.length, tree[0]!.sessionPath, tree[0]!.depth, tree[0]!.isCurrent], [4, mainPath, 0, true]);
		const forkN = tree.find((n) => n.sessionPath === forkPath)!;
		const sub1N = tree.find((n) => n.sessionPath === sub1Path)!;
		assert.deepEqual([forkN.kind, forkN.depth, forkN.status, forkN.paneId], ["fork", 1, "blocked", "pane-fork"]);
		assert.deepEqual([sub1N.kind, sub1N.depth, sub1N.status, sub1N.paneId], ["subagent", 1, "done", undefined]);
		const counts = countThreadAttention(tree);
		assert.deepEqual([counts.blocked, counts.done, counts.active], [1, 1, 4]);
		assert.equal(findAttentionThread(tree, mainPath)?.sessionPath, forkPath);
		assert.equal(findParentThread(tree, forkPath)?.sessionPath, mainPath);
		assert.equal(findNextThread(tree, mainPath, 1)?.sessionPath, tree[1]!.sessionPath);
		const bulk = getBulkResolvableChildThreads(tree, mainPath);
		assert.ok(bulk.some((n) => n.sessionPath === sub1Path) && !bulk.some((n) => n.sessionPath === forkPath));
		assert.deepEqual([getVisibleThreadNodes(tree, "project", new Set([mainPath])).length, getVisibleThreadNodes(tree, "global", new Set([mainPath])).length], [1, 2]);
		assert.deepEqual([slugifyBranchName("Auth Flow / OAuth2 Fix!"), slugifyBranchName("Fresh Cleanup", "thread")], ["fork/auth-flow-oauth2-fix", "thread/fresh-cleanup"]);

		const liveWt = join(dir, "old-worktree.jsonl");
		writeFileSync(liveWt, '{"type":"session"}\n', "utf8");
		utimesSync(liveWt, 1_500, 1_500);
		const recTree = buildThreadTree({
			sessions: [
				makeSession("cur", "/sessions/current-old.jsonl", "Current Old", 2_000_000),
				makeSession("newest", "/sessions/newest-root.jsonl", "Newest Root", 4_000_000),
				makeSession("p-hot", "/sessions/parent-with-hot-child.jsonl", "Parent With Hot Child", 1_000_000),
				makeSession("c-warm", "/sessions/warm-child-blocked.jsonl", "Warm Blocked Fork", 3_000_000, { parentSessionPath: "/sessions/parent-with-hot-child.jsonl" }),
				makeSession("c-hot", "/sessions/hot-child.jsonl", "Hot Done Fork", 5_000_000, { parentSessionPath: "/sessions/parent-with-hot-child.jsonl" }),
				makeSession("p-res", "/sessions/parent-with-resolved-child.jsonl", "Parent With Resolved Child", 1_200_000),
				makeSession("c-res", "/sessions/resolved-child.jsonl", "Resolved Very New Child", 9_000_000, { parentSessionPath: "/sessions/parent-with-resolved-child.jsonl" }),
			],
			herdrSnapshot: {
				focused_workspace_id: "ws-1", focused_tab_id: "tab-1", focused_pane_id: "pane-cur",
				workspaces: [{ workspace_id: "ws-1", name: "lazypi", cwd: "/repo" }], tabs: [{ tab_id: "tab-1", workspace_id: "ws-1", label: "Main" }],
				panes: [
					{ pane_id: "pane-cur", tab_id: "tab-1", workspace_id: "ws-1", cwd: "/repo", agent_status: "idle", agent_session: { value: "/sessions/current-old.jsonl" } },
					{ pane_id: "pane-warm", tab_id: "tab-1", workspace_id: "ws-1", cwd: "/repo", agent_status: "blocked", agent_session: { value: "/sessions/warm-child-blocked.jsonl" } },
					{ pane_id: "pane-wt", tab_id: "tab-1", workspace_id: "ws-1", cwd: "/repo/.worktrees/old", agent_status: "idle", agent_session: { value: liveWt } },
				],
				agents: [],
			},
			persisted: { version: 1, resolved: { "/sessions/resolved-child.jsonl": { resolvedAt: 9_500_000, name: "Resolved Very New Child" } }, metadata: { [liveWt]: { name: "Old Worktree Pane", kind: "main" } } },
			currentSessionFile: "/sessions/current-old.jsonl", currentSessionId: "cur", currentCwd: "/repo", currentPaneId: "pane-cur",
		});
		const projNames = getVisibleThreadNodes(recTree, "project").map((n) => n.name);
		assert.deepEqual(projNames, ["Parent With Hot Child", "Hot Done Fork", "Warm Blocked Fork", "Newest Root", "Current Old", "Old Worktree Pane", "Parent With Resolved Child"]);
		const globRec = getVisibleThreadNodes(recTree, "global");
		assert.deepEqual([globRec[0]!.kind, globRec[0]!.name, globRec.slice(1).map((n) => n.name)], ["project", "repo", projNames]);

		const manyTree = buildThreadTree({
			sessions: [makeSession("old-cur", "/sessions/old-cur.jsonl", "Old Current", 100), ...Array.from({ length: 14 }, (_, i) => makeSession(`recent-${i}`, `/sessions/recent-${i}.jsonl`, `Recent ${i}`, 1000 + i * 100))],
			currentSessionFile: "/sessions/old-cur.jsonl", currentSessionId: "old-cur", currentCwd: "/repo",
		});
		const manyProj = getVisibleThreadNodes(manyTree, "project");
		assert.deepEqual([manyProj.length, manyProj[0]!.name, manyProj.at(-1)!.name, getVisibleThreadNodes(manyTree, "global").length], [15, "Recent 13", "Old Current", 16]);

		const connTree = buildThreadTree({
			sessions: [
				makeSession("root", "/s/root.jsonl", "Root", 1000),
				makeSession("child-a", "/s/child-a.jsonl", "Branch A", 1500, { parentSessionPath: "/s/root.jsonl" }),
				makeSession("grand-hot", "/s/grand-hot.jsonl", "Hot Grandchild", 5000, { parentSessionPath: "/s/child-a.jsonl" }),
				makeSession("child-b", "/s/child-b.jsonl", "Branch B", 3000, { parentSessionPath: "/s/root.jsonl" }),
				makeSession("child-c", "/s/child-c-resolved.jsonl", "Branch C Resolved", 1100, { parentSessionPath: "/s/root.jsonl" }),
				makeSession("sub", "/s/sub-original.jsonl", "Orig Subagent", 1600),
				makeSession("res-parent", "/s/resolved-parent.jsonl", "Resolved Parent", 900),
				makeSession("act-child", "/s/active-child-of-resolved.jsonl", "Promoted Child", 2000, { parentSessionPath: "/s/resolved-parent.jsonl" }),
			],
			subagentLinks: [
				{ parentSessionPath: "/s/child-b.jsonl", sessionPath: "/s/sub-original.jsonl", name: "Orig Subagent", status: "done", createdMs: 150, modifiedMs: 1600 },
				{ parentSessionPath: "/s/root.jsonl", sessionPath: "/s/sub-original.jsonl", name: "Orig Subagent", status: "done", createdMs: 150, modifiedMs: 1600 },
			],
			persisted: { version: 1, resolved: { "/s/child-c-resolved.jsonl": { resolvedAt: 6000 }, "/s/resolved-parent.jsonl": { resolvedAt: 6100 } }, metadata: {} },
			currentSessionFile: "/s/root.jsonl", currentSessionId: "root", currentCwd: "/repo",
		});
		const vp = getVisibleThreadNodes(connTree, "project");
		assert.deepEqual(vp.map((n) => `${n.prefix}${n.name}`), ["Root", "├─Branch A", "│ └─Hot Grandchild", "├─Branch B", "└─Orig Subagent", "Promoted Child"]);
		assert.deepEqual([vp[0]!.hasChildren, vp[0]!.childCount, vp[3]!.hasChildren, vp[5]!.depth, vp[5]!.prefix], [true, 3, false, 0, ""]);
		assert.deepEqual(getVisibleThreadNodes(connTree, "global").map((n) => `${n.prefix}${n.name}`), ["repo", "├─Root", "│ ├─Branch A", "│ │ └─Hot Grandchild", "│ ├─Branch B", "│ └─Orig Subagent", "└─Promoted Child"]);

		let liveThreads: ThreadNode[] = ["a", "b", "c"].map((k, i) => ({
			id: k, sessionPath: `/s/${k}.jsonl`, kind: "main" as const, name: `Thread ${k.toUpperCase()}`, status: "idle" as const,
			resolved: false, cwd: "/repo", isCurrent: i === 0, depth: 0, prefix: "", hasChildren: false, childCount: 0, messageCount: 2, createdMs: 1000 - i * 100, modifiedMs: 3000 - i * 1000,
		}));
		const activated: ThreadNode[] = [];
		const reorderView = makeThreadView({ cols: 120, rows: 30, callbacks: { getThreadTree: () => liveThreads, onActivateThread: (n: ThreadNode) => activated.push(n) } });
		typeKeys(reorderView, ["1", "j"]);
		reorderView.render(120);
		liveThreads = [{ ...liveThreads[2]!, modifiedMs: 5000 }, liveThreads[0]!, liveThreads[1]!];
		reorderView.render(120);
		reorderView.handleInput("\r");
		assert.equal(activated.at(-1)?.sessionPath, "/s/b.jsonl");
	}));

test("createParallelForkSession, fresh threads, dir completion, UI sync, pending prompts, and large >1MB hierarchy work cleanly", async () =>
	withTempDir("lazypi-parallel-fork-", async (dir) => {
		const sessionDir = join(dir, "sessions");
		const storePath = join(dir, "lazypi-threads.json");
		const sm = SessionManager.create(dir, sessionDir);
		const u1 = sm.appendMessage({ role: "user", content: [{ type: "text", text: "First prompt" }], timestamp: Date.now() });
		const a1 = sm.appendMessage({ role: "assistant", content: [{ type: "text", text: "First reply" }], api: "anthropic-messages", provider: "anthropic", model: "claude-sonnet-5-5", usage: { input: 10, output: 10, cacheRead: 0, cacheWrite: 0, totalTokens: 20, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } }, stopReason: "stop", timestamp: Date.now() });
		const sourceFile = sm.getSessionFile()!;
		const sourceBefore = readFileSync(sourceFile, "utf8");
		writeFileSync(storePath, "\uFEFF" + JSON.stringify({ version: 1, resolved: {}, metadata: {} }), "utf8");
		const store = loadThreadStore(storePath);

		const created = createParallelForkSession({ sourceSessionFile: sourceFile, entryId: a1 || u1, name: "Parallel Worktree Auth", targetCwd: "/repo/.worktrees/auth", sessionDir, sourceCheckpointId: "c01", worktreeBranch: "fork/parallel-worktree-auth", worktreePath: "/repo/.worktrees/auth", store, storePath });
		assert.ok(created.ok && created.sessionPath && created.sessionPath !== sourceFile && readFileSync(sourceFile, "utf8") === sourceBefore);
		const newLines = readFileSync(created.sessionPath!, "utf8").trim().split("\n");
		const hdr = JSON.parse(newLines[0]!) as Record<string, unknown>;
		assert.deepEqual([hdr.type, hdr.cwd, hdr.parentSession], ["session", "/repo/.worktrees/auth", sourceFile]);
		assert.ok(newLines.some((l) => l.includes("Parallel Worktree Auth")));

		markThreadResolved(store, created.sessionPath!, { name: "Parallel Worktree Auth", kind: "fork" }, storePath);
		const r1 = loadThreadStore(storePath);
		assert.ok(r1.resolved[created.sessionPath!]);
		markThreadUnresolved(r1, created.sessionPath!, storePath);
		const r2 = loadThreadStore(storePath);
		assert.equal(r2.resolved[created.sessionPath!], undefined);

		const fresh = createFreshThreadSession({ name: "Clean Scratchpad", targetCwd: dir, sessionDir, store: r2, storePath });
		assert.ok(fresh.ok && fresh.sessionPath);
		const reopened = SessionManager.open(fresh.sessionPath!, sessionDir);
		assert.deepEqual([reopened.getSessionName(), reopened.getCwd()], ["Clean Scratchpad", dir]);

		const alphaDir = join(dir, "alpha-app");
		const alpineDir = join(dir, "alpine-cli");
		mkdirSync(alphaDir);
		mkdirSync(alpineDir);
		assert.equal(formatDisplayDir(alphaDir, dir), "~/alpha-app");
		assert.deepEqual(resolveBaseDirectory("~/alpha-app", dir, dir), { ok: true, path: alphaDir });
		assert.equal(resolveBaseDirectory("~/does-not-exist", dir, dir).ok, false);
		assert.deepEqual(listDirectoryCompletions("~/alp", dir, dir), ["~/alpha-app", "~/alpine-cli"]);
		assert.ok(fuzzyFindDirectories("ap", dir, { home: dir }).includes("~/alpha-app"));
		assert.equal(fuzzyFindDirectories("cli", dir, { home: dir })[0], "~/alpine-cli");

		writeThreadUiSync(r2, { lastVisitedPath: sourceFile, targetSessionPath: fresh.sessionPath, activeFocus: "session", threadFilter: "active", collapsedPaths: [sourceFile], sidebarWidthRatio: 0.28, zenMode: false, handedOffAt: 123456789 }, storePath);
		const syncBack = readThreadUiSync(storePath);
		assert.deepEqual([syncBack?.lastVisitedPath, syncBack?.targetSessionPath, syncBack?.sidebarWidthRatio], [sourceFile, fresh.sessionPath, 0.28]);
		writePendingThreadPrompt(r2, { id: "p-1", targetSessionPath: fresh.sessionPath!, text: "follow up in fresh thread", mode: "prompt", createdAt: Date.now() }, storePath);
		assert.equal(consumePendingThreadPrompt(sourceFile, storePath), undefined);
		assert.equal(consumePendingThreadPrompt(fresh.sessionPath, storePath)?.text, "follow up in fresh thread");
		assert.equal(consumePendingThreadPrompt(fresh.sessionPath, storePath), undefined);

		const agentDir = join(dir, "agent-hier");
		const projADir = join(agentDir, "sessions", "--home-user-Projects-Alpha--");
		const projBDir = join(agentDir, "sessions", "--home-user-Projects-Beta--");
		const wtDir = join(agentDir, "sessions", "--home-user-.herdr-worktrees-Alpha-feat-ui--");
		for (const d of [projADir, projBDir, wtDir]) mkdirSync(d, { recursive: true });
		const parentFile = join(projADir, "2026-12-26T08-00-00-000Z_parent.jsonl");
		const subFile = join(wtDir, "2026-12-26T08-05-00-000Z_sub-ui.jsonl");
		const otherFile = join(projBDir, "2026-12-27T10-00-00-000Z_beta.jsonl");
		const alphaCwd = "/home/user/Projects/Alpha";
		const betaCwd = "/home/user/Projects/Beta";
		const subWtCwd = "/home/user/.herdr/worktrees/Alpha/feat-ui";
		const pad = "x".repeat(40_000);
		const pLines = [
			JSON.stringify({ type: "session", version: 3, id: "parent-id", timestamp: "2026-12-26T08:00:00.000Z", cwd: alphaCwd }),
			JSON.stringify({ type: "session_info", id: "si1", timestamp: "2026-12-26T08:00:01.000Z", name: "Alpha Coordinator" }),
			JSON.stringify({ type: "message", id: "u1", timestamp: "2026-12-26T08:00:02.000Z", message: { role: "user", content: "Coordinate Alpha release" } }),
			...Array.from({ length: 16 }, (_, i) => JSON.stringify({ type: "message", id: `pad-head-${i}`, timestamp: "2026-12-26T08:01:00.000Z", message: { role: "assistant", content: [{ type: "text", text: pad }] } })),
			JSON.stringify({ type: "message", id: "tr-sub", timestamp: "2026-12-26T08:05:00.000Z", message: { role: "toolResult", toolCallId: "tc-sub-1", toolName: "subagent", details: { name: "alpha-ui-1", sessionFile: subFile, model: "gemini-4-neon", worktree: { branch: "feat-ui", path: subWtCwd } }, content: [{ type: "text", text: "Launched alpha-ui-1" }] } }),
			JSON.stringify({ type: "custom_message", id: "cm-sub", customType: "subagent_result", timestamp: "2026-12-26T08:06:00.000Z", details: { name: "alpha-ui-1", sessionFile: subFile, exitCode: 0 }, content: "Done" }),
			...Array.from({ length: 16 }, (_, i) => JSON.stringify({ type: "message", id: `pad-tail-${i}`, timestamp: "2026-12-26T08:10:00.000Z", message: { role: "assistant", content: [{ type: "text", text: pad }] } })),
		];
		writeFileSync(parentFile, pLines.join("\n") + "\n", "utf8");
		writeFileSync(subFile, [JSON.stringify({ type: "session", version: 3, id: "sub-id", timestamp: "2026-12-26T08:05:01.000Z", cwd: subWtCwd }), JSON.stringify({ type: "message", id: "su1", timestamp: "2026-12-26T08:05:02.000Z", message: { role: "user", content: "Build dashboard UI" } })].join("\n") + "\n", "utf8");
		writeFileSync(otherFile, [JSON.stringify({ type: "session", version: 3, id: "beta-id", timestamp: "2026-12-27T10:00:00.000Z", cwd: betaCwd }), JSON.stringify({ type: "message", id: "bu1", timestamp: "2026-12-27T10:00:01.000Z", message: { role: "user", content: "Work on Beta" } })].join("\n") + "\n", "utf8");

		for (const [label, cwd, current] of [["from parent", alphaCwd, parentFile], ["from another project", betaCwd, otherFile], ["from subagent thread", subWtCwd, subFile]] as const) {
			const t = await listWorkspaceThreadTree({ cwd, agentDir, currentSessionFile: current, includeAllProjects: true });
			const pn = t.find((n) => n.sessionPath === normalizeThreadPath(parentFile))!;
			const sn = t.find((n) => n.sessionPath === normalizeThreadPath(subFile))!;
			assert.deepEqual([pn.kind, pn.depth, pn.childCount, sn.kind, sn.name, sn.depth, sn.parentSessionPath, sn.projectName], ["main", 0, 1, "subagent", "alpha-ui-1", 1, normalizeThreadPath(parentFile), "Alpha"], label);
			const vis = getVisibleThreadNodes(t, "global", undefined, cwd);
			assert.equal(vis.filter((n) => n.kind === "project").map((n) => n.name).includes("feat-ui"), false, label);
			assert.equal(vis.find((n) => n.sessionPath === normalizeThreadPath(subFile))?.depth, 2, label);
		}
		const hStore = { version: 1 as const, resolved: {}, metadata: {} };
		markThreadResolved(hStore, parentFile, { name: "Alpha Coordinator", kind: "main" });
		markThreadResolved(hStore, subFile, { name: "alpha-ui-1", kind: "subagent", parentSessionPath: parentFile });
		const resVis = getVisibleThreadNodes(await listWorkspaceThreadTree({ cwd: subWtCwd, agentDir, currentSessionFile: subFile, includeAllProjects: true, persisted: hStore }), "global", undefined, subWtCwd);
		assert.ok(resVis.find((n) => n.sessionPath === normalizeThreadPath(parentFile)) && resVis.find((n) => n.sessionPath === normalizeThreadPath(subFile))?.depth === 2);
		const idxRaw = JSON.parse(readFileSync(join(agentDir, ".lazy-cache", "lazypi-session-index-v1.json"), "utf8")) as { version: number; entries: Record<string, { subagentLinks: unknown[] }> };
		assert.deepEqual([idxRaw.version, idxRaw.entries[normalizeThreadPath(parentFile)]?.subagentLinks.length], [1, 1]);
		const known = new Set([normalizeThreadPath(alphaCwd)]);
		assert.equal(resolveProjectRoot("/home/user/.herdr/worktrees/Alpha/deleted-branch", known), normalizeThreadPath(alphaCwd));
		assert.equal(resolveProjectRoot("/home/user/.herdr-worktrees/Alpha/deleted-branch", known), normalizeThreadPath(alphaCwd));
	}));

test("LazyPiWorkspaceView [1] Threads supports Style B chords, Ctrl+T, n/N forks, 3-column scroll, History grouping, and UX fixes", () => {
	const ckpts = new CheckpointStore();
	ckpts.onUserPrompt("Build unified Herdr thread tree");
	ckpts.onAssistantEnd([{ type: "text", text: Array.from({ length: 40 }, (_, i) => `Line ${i + 1} of detailed output`).join("\n") }]);
	ckpts.onAgentEnd();
	const previewStore = new CheckpointStore();
	previewStore.onUserPrompt("Worktree preview prompt");
	previewStore.onAssistantEnd([{ type: "text", text: "Previewing worktree thread output in [4]!" }]);
	previewStore.onAgentEnd();
	const fakePreview: Checkpoint[] = [...previewStore.getAll()];
	const threads: ThreadNode[] = [
		{ sessionPath: "/s/main.jsonl", sessionId: "main", name: "Main thread", kind: "main", cwd: "/repo", depth: 0, isCurrent: true, status: "idle", paneId: "pane-main", resolved: false, messageCount: 12, modifiedMs: 3000, isLastSibling: true, ancestorHasNext: [] },
		{ sessionPath: "/s/fork-wt.jsonl", sessionId: "fork-wt", parentSessionPath: "/s/main.jsonl", name: "Auth worktree", kind: "fork", cwd: "/repo/.worktrees/auth", worktreeBranch: "fork/auth", worktreePath: "/repo/.worktrees/auth", depth: 1, isCurrent: false, status: "blocked", paneId: "pane-fork", resolved: false, messageCount: 5, modifiedMs: 2500, isLastSibling: false, ancestorHasNext: [false] },
		{ sessionPath: "/s/sub-1.jsonl", sessionId: "sub-1", parentSessionPath: "/s/main.jsonl", name: "herdr-research-1", kind: "subagent", cwd: "/repo", model: "claude-sonnet-5-5", depth: 1, isCurrent: false, status: "done", resolved: false, messageCount: 2, modifiedMs: 2000, isLastSibling: true, ancestorHasNext: [false] },
		{ sessionPath: "/s/archived.jsonl", sessionId: "archived", parentSessionPath: "/s/main.jsonl", name: "Old spike", kind: "fork", cwd: "/repo", depth: 1, isCurrent: false, status: "parked", resolved: true, resolvedAtMs: 1500, messageCount: 3, modifiedMs: 1000, isLastSibling: true, ancestorHasNext: [false] },
	];
	const activated: ThreadNode[] = [];
	const resolved: ThreadNode[] = [];
	const unresolved: ThreadNode[] = [];
	const bulkParents: string[] = [];
	const forks: Array<{ id: string; name: string; worktree?: boolean }> = [];
	const newThreads: Array<{ name: string; worktree?: boolean; cwd?: string }> = [];
	const mainPrompts: string[] = [];
	const threadPrompts: Array<{ sessionPath: string; text: string }> = [];
	const view = makeThreadView({
		checkpoints: ckpts,
		callbacks: {
			onSubmitPrompt: (ev: { text: string }) => mainPrompts.push(ev.text),
			onSubmitPromptToThread: (n: ThreadNode, ev: { text: string }) => threadPrompts.push({ sessionPath: n.sessionPath, text: ev.text }),
			getThreadTree: () => threads, getForkPreviewCheckpoints: () => fakePreview,
			onActivateThread: (n: ThreadNode) => activated.push(n), onResolveThread: (n: ThreadNode) => resolved.push(n),
			onUnresolveThread: (n: ThreadNode) => unresolved.push(n), onBulkResolveThreads: (p: string) => bulkParents.push(p),
			onForkCheckpoint: (id: string, name: string, o?: { worktree?: boolean }) => forks.push({ id, name, worktree: o?.worktree }),
			onCreateThread: (name: string, o?: { worktree?: boolean; cwd?: string }) => newThreads.push({ name, worktree: o?.worktree, cwd: o?.cwd }),
		},
	});
	const minFrame = stripAnsi(view.render(140).join("\n"));
	assert.ok(minFrame.includes("[1]") && minFrame.includes("!1") && view.isThreadsMinimized() && view.isExtensionsEffectivelyCollapsed());
	view.handleInput("1");
	const f1 = stripAnsi(view.render(140).join("\n"));
	for (const s of ["[1] Global", "Proj", "Hist(1)", "Auth worktree", "herdr-research-1", "!1"]) assert.ok(f1.includes(s), s);
	view.handleInput("j");
	const prev = stripAnsi(view.render(140).join("\n"));
	assert.ok(prev.includes("Worktree preview prompt") && prev.includes("preview") && prev.includes("Previewing worktree thread output in [4]!"));

	const handoff = view.exportThreadUiSync("/s/fork-wt.jsonl");
	assert.deepEqual([handoff.lastVisitedPath, handoff.activeFocus], ["/s/main.jsonl", "output"]);
	assert.equal(view.applyThreadUiSync({ ...handoff, lastVisitedPath: "/s/sub-1.jsonl", targetSessionPath: "/s/main.jsonl" }, "/s/main.jsonl"), true);
	typeKeys(view, ["g", "l"]);
	assert.equal(activated.at(-1)?.sessionPath, "/s/sub-1.jsonl");
	typeKeys(view, ["1", "j", "i"]);
	const pt = stripAnsi(view.render(140).join("\n"));
	assert.ok(pt.includes("Previewing worktree thread output in [4]!") && pt.includes("Worktree preview prompt") && pt.includes("Auth worktree"));
	typeKeys(view, "ship oauth");
	view.handleInput("\r");
	assert.deepEqual([mainPrompts.length, threadPrompts], [0, [{ sessionPath: "/s/fork-wt.jsonl", text: "ship oauth" }]]);
	typeKeys(view, ["\r", "x", "X", "H"]);
	assert.deepEqual([activated.at(-1)?.sessionPath, resolved.at(-1)?.sessionPath, bulkParents.at(-1)], ["/s/fork-wt.jsonl", "/s/fork-wt.jsonl", "/s/main.jsonl"]);
	assert.ok(stripAnsi(view.render(140).join("\n")).includes("Old spike"));
	typeKeys(view, ["u", "H", "4", "g", "t"]);
	assert.deepEqual([unresolved.at(-1)?.sessionPath, activated.at(-1)?.sessionPath], ["/s/archived.jsonl", "/s/fork-wt.jsonl"]);
	typeKeys(view, ["g", "a"]);
	assert.equal(activated.at(-1)?.sessionPath, "/s/fork-wt.jsonl");
	typeKeys(view, ["g", "H"]);
	assert.equal(view.getThreadFilter(), "history");
	typeKeys(view, ["g", "H"]);
	assert.equal(view.getThreadFilter(), "global");
	typeKeys(view, ["4", "G"]);
	assert.ok(stripAnsi(view.render(140).join("\n")).includes("Line 40 of detailed output"));
	view.handleInput("g");
	assert.ok(stripAnsi(view.render(140).join("\n")).includes("Line 1 of detailed output"));

	const unresBefore = unresolved.length;
	view.handleInput("\x14");
	const pickerRaw = view.render(140).join("\n");
	assert.ok(pickerRaw.includes("\x1b_pi:c\x07"));
	const pickerPlain = stripAnsi(pickerRaw);
	assert.ok(pickerPlain.includes("Threads (Ctrl+T)") && !pickerPlain.includes("THREAD ") && pickerPlain.includes("Old spike"));
	typeKeys(view, "spike");
	view.handleInput("\r");
	assert.deepEqual([unresolved.length, unresolved.at(-1)?.sessionPath], [unresBefore + 1, "/s/archived.jsonl"]);
	view.handleInput("\x14");
	typeKeys(view, "research");
	view.handleInput("\r");
	assert.equal(activated.at(-1)?.sessionPath, "/s/sub-1.jsonl");

	typeKeys(view, ["2", "f"]);
	assert.equal(view.isForkModalOpen(), false);
	view.handleInput("N");
	const wtM = stripAnsi(view.render(140).join("\n"));
	assert.ok(wtM.includes("Worktree Fork c01") && !wtM.includes("(N)") && wtM.includes("Worktree"));
	typeKeys(view, "wt-exp");
	view.handleInput("\r");
	assert.deepEqual(forks.at(-1), { id: "c01", name: "wt-exp", worktree: true });
	view.handleInput("n");
	const regM = stripAnsi(view.render(140).join("\n"));
	assert.ok(regM.includes("Fork Checkpoint c01") && !regM.includes("(n)") && !regM.includes("From") && !regM.includes("Fork of"));
	view.handleInput("\t");
	assert.ok(stripAnsi(view.render(140).join("\n")).includes("Worktree Fork c01"));
	typeKeys(view, ["\x1b", "1", "n"]);
	assert.ok(stripAnsi(view.render(140).join("\n")).includes("New Thread") && !stripAnsi(view.render(140).join("\n")).includes("(n)"));
	typeKeys(view, "fresh-api");
	typeKeys(view, ["\x1b[B", "\x15"]);
	typeKeys(view, "~/other-repo");
	view.handleInput("\r");
	assert.deepEqual(newThreads.at(-1), { name: "fresh-api", worktree: undefined, cwd: "~/other-repo" });
	typeKeys(view, ["n", "\x1b[B", "\x15"]);
	typeKeys(view, "auth");
	assert.ok(stripAnsi(view.render(140).join("\n")).includes("/repo/.worktrees/auth"));
	view.handleInput("\r");
	assert.deepEqual(newThreads.at(-1), { name: "New thread", worktree: undefined, cwd: "/repo/.worktrees/auth" });
	view.handleInput("N");
	assert.ok(stripAnsi(view.render(140).join("\n")).includes("New Worktree Thread"));
	typeKeys(view, "wt-clean");
	view.handleInput("\r");
	assert.deepEqual(newThreads.at(-1), { name: "wt-clean", worktree: true, cwd: "/repo" });
	typeKeys(view, ["1", "f"]);
	assert.equal(view.isForkModalOpen(), false);
	typeKeys(view, ["4", "g", "n"]);
	assert.ok(stripAnsi(view.render(140).join("\n")).includes("New Thread"));
	typeKeys(view, ["\x1b", "1", "?"]);
	const tHelp = stripAnsi(view.render(140).join("\n"));
	assert.ok(tHelp.includes("Keybindings · [1] Threads") && !tHelp.includes("Current Pane · [1] Threads") && tHelp.includes("Thread Chords") && !tHelp.includes("PANES & VIM NAVIGATION"));
	typeKeys(view, ["?", "3", "?"]);
	const sHelp = stripAnsi(view.render(140).join("\n"));
	assert.ok(sHelp.includes("Keybindings · [3] Skills") && !sHelp.includes("Current Pane · [3] Skills"));
	view.handleInput("?");

	const crossSessions: SessionInfo[] = [
		makeSession("cur-main", "/sessions/lazypi-main.jsonl", "LazyPi main", 5000, { cwd: "/work/lazypi" }),
		makeSession("cur-fork", "/sessions/lazypi-fork.jsonl", "LazyPi child fork", 4900, { cwd: "/work/lazypi/.worktrees/feat-x", parentSessionPath: "/sessions/lazypi-main.jsonl" }),
		makeSession("cur-grand", "/sessions/lazypi-grand.jsonl", "LazyPi grandchild", 4850, { cwd: "/work/lazypi", parentSessionPath: "/sessions/lazypi-fork.jsonl" }),
		makeSession("app-a-1", "/sessions/work-app-1.jsonl", "Work app root", 4800, { cwd: "/work/app" }),
		makeSession("app-a-child", "/sessions/work-app-child.jsonl", "Work app child", 4750, { cwd: "/work/app", parentSessionPath: "/sessions/work-app-1.jsonl" }),
		makeSession("app-b-1", "/sessions/personal-app-1.jsonl", "Personal app root", 4700, { cwd: "/personal/app" }),
		...Array.from({ length: 26 }, (_, i) => makeSession(`extra-${i}`, `/sessions/extra-${i}.jsonl`, `Thread #${String(i + 1).padStart(2, "0")}`, 4000 - i * 10, { cwd: i % 2 === 0 ? "/work/app" : "/work/lazypi" })),
	];
	const crossTree = buildThreadTree({ sessions: crossSessions, currentSessionFile: "/sessions/lazypi-main.jsonl", currentSessionId: "cur-main", currentCwd: "/work/lazypi" });
	const gVis = getVisibleThreadNodes(crossTree, "global", undefined, "/work/lazypi");
	const pHdrs = gVis.filter((n) => n.kind === "project");
	assert.deepEqual([crossTree.length, pHdrs.map((p) => p.name)], [32, ["lazypi", "work/app", "personal/app"]]);
	assert.deepEqual(gVis.slice(1, 4).map((n) => [n.depth, n.name]), [[1, "LazyPi main"], [2, "LazyPi child fork"], [3, "LazyPi grandchild"]]);
	const pVis = getVisibleThreadNodes(crossTree, "project", undefined, "/work/lazypi");
	assert.ok(!pVis.some((n) => n.kind === "project" || n.name === "Work app root" || n.name === "Personal app root"));
	assert.deepEqual(pVis.slice(0, 3).map((n) => [n.depth, n.name]), [[0, "LazyPi main"], [1, "LazyPi child fork"], [2, "LazyPi grandchild"]]);
	assert.deepEqual(getVisibleThreadNodes(crossTree, "global", new Set([pHdrs[0]!.sessionPath]), "/work/lazypi").slice(0, 2).map((n) => n.name), ["lazypi", "work/app"]);

	const ck2 = new CheckpointStore();
	ck2.onUserPrompt("Checkpoint 1");
	ck2.onAssistantEnd([{ type: "text", text: "Output body" }]);
	ck2.onAgentEnd();
	ck2.onUserPrompt("Checkpoint 2");
	ck2.onAssistantEnd([{ type: "text", text: "Second output" }]);
	ck2.onAgentEnd();
	const createdForks: Array<{ id: string; name: string; worktree?: boolean }> = [];
	const v3 = makeThreadView({ cols: 150, rows: 24, checkpoints: ck2, callbacks: { getThreadTree: () => crossTree, onForkCheckpoint: (id: string, name: string, o?: { worktree?: boolean }) => createdForks.push({ id, name, worktree: o?.worktree }) }, meta: { cwd: "/work/lazypi", git: { branch: "main", dirty: false, added: 0, removed: 0, modifiedFiles: 0, diffs: [] } } });
	try {
		const mLines = v3.render(150).map(stripAnsi);
		assert.ok(mLines[0]!.startsWith(" [1] │ ╭─ [2]") && mLines[1]!.startsWith("  ▸  │ ") && !mLines.join("\n").includes("╭─[1]╮") && !mLines.join("\n").includes("│ T "));
		const sY = mLines.findIndex((l) => l.includes("▸ [3]"));
		assert.ok(sY >= 0 && mLines[sY]!.startsWith("     │ ╭─"));
		v3.handleMouse(clickAt(mLines[sY]!.indexOf("▸ [3]") + 2, sY));
		v3.handleMouse(clickAt(2, 2));
		assert.ok(!v3.isThreadsMinimized() && v3.isExtensionsEffectivelyCollapsed());
		const fl = v3.render(150).map(stripAnsi);
		const [i1, i2, i4] = [fl[0]!.indexOf("[1]"), fl[0]!.indexOf("[2]"), fl[0]!.indexOf("[4]")];
		assert.ok(i1 >= 0 && i2 > i1 && i4 > i2);
		const col2X = fl[0]!.indexOf("╭", i1 + 1);
		assert.equal(fl.find((l) => l.includes("[3]"))!.indexOf("╭", col2X - 1), col2X);
		assert.ok(fl.find((l) => l.includes(`/${gVis.length}`))?.includes("↓"));
		v3.handleInput("J");
		assert.ok(stripAnsi(v3.render(150).join("\n")).includes("↕"));
		v3.handleInput("G");
		const bot = stripAnsi(v3.render(150).join("\n"));
		assert.ok(bot.includes("personal/app") && bot.includes("Personal app root") && bot.includes(`↑ ${gVis.length}/${gVis.length}`));
		assert.equal(v3.handleMouse({ type: "wheel", button: "none", wheelDelta: -1, x: 5, y: 5, screenX: 5, screenY: 5, width: 150, height: 24, shift: false, alt: false, ctrl: false })?.handled, true);
		assert.ok(!stripAnsi(v3.render(150).join("\n")).includes(`↑ ${gVis.length}/${gVis.length}`));
		v3.handleMouse(clickAt(i2 + 2, 2));
		typeKeys(v3, ["f"]);
		assert.equal(v3.isForkModalOpen(), false);
		v3.handleInput("n");
		assert.ok(v3.isForkModalOpen() && stripAnsi(v3.render(150).join("\n")).includes("Fork Checkpoint c02"));
		v3.handleInput("\r");
		assert.equal(createdForks.length, 1);
		typeKeys(v3, ["1", "]"]);
		assert.ok(v3.getThreadFilter() === "project" && !stripAnsi(v3.render(150).join("\n")).includes("Personal app root"));
		v3.handleInput("]");
		assert.equal(v3.getThreadFilter(), "history");
		v3.handleInput("]");
		assert.equal(v3.getThreadFilter(), "global");
		typeKeys(v3, ["G", "n"]);
		assert.ok(stripAnsi(v3.render(150).join("\n")).includes("New Thread") && stripAnsi(v3.render(150).join("\n")).includes("/personal/app"));
		v3.handleInput("\x1b");
	} finally { v3.dispose(); }

	const now = Date.now();
	const histTree = buildThreadTree({
		sessions: [
			makeSession("l-main", "/s/lazy-main.jsonl", "UI polish", now - 5_000, { cwd: "/work/lazypi", messageCount: 8 }),
			makeSession("l-old", "/s/lazy-old.jsonl", "Old spike", now - 100_000, { cwd: "/work/lazypi", messageCount: 5 }),
			makeSession("l-old-fork", "/s/lazy-old-fork.jsonl", "Spike fork", now - 90_000, { cwd: "/work/lazypi/.herdr-worktrees/lazypi-spike", parentSessionPath: "/s/lazy-old.jsonl", messageCount: 3 }),
			makeSession("w-app-old", "/s/work-app-old.jsonl", "Work API cleanup", now - 80_000, { cwd: "/work/app", messageCount: 4 }),
			makeSession("p-app-old", "/s/personal-app-old.jsonl", "Personal deploy", now - 70_000, { cwd: "/personal/app", messageCount: 2 }),
		],
		persisted: { version: 1, resolved: { "/s/lazy-old.jsonl": { resolvedAt: now - 40_000 }, "/s/lazy-old-fork.jsonl": { resolvedAt: now - 35_000 }, "/s/work-app-old.jsonl": { resolvedAt: now - 20_000 }, "/s/personal-app-old.jsonl": { resolvedAt: now - 10_000 } }, metadata: {} },
		currentSessionFile: "/s/lazy-main.jsonl", currentSessionId: "l-main", currentSessionName: "UI polish", currentCwd: "/work/lazypi",
	});
	const histVis = getVisibleThreadNodes(histTree, "history", undefined, "/work/lazypi");
	assert.deepEqual(histVis.map((n) => [n.kind, n.name, n.depth, n.prefix]), [["project", "lazypi", 0, ""], ["main", "Old spike", 1, "└─"], ["fork", "Spike fork", 2, "  └─"], ["project", "personal/app", 0, ""], ["main", "Personal deploy", 1, "└─"], ["project", "work/app", 0, ""], ["main", "Work API cleanup", 1, "└─"]]);
	const hKey = normalizeCollapseKey("history:project:/work/lazypi");
	assert.deepEqual([histVis[0]!.sessionPath, histVis[0]!.childCount, normalizeCollapseKey("history:project:/work/lazypi/")], [hKey, 2, hKey]);
	const hCol = getVisibleThreadNodes(histTree, "history", new Set([hKey]), "/work/lazypi");
	assert.ok(!hCol.some((n) => n.name === "Old spike") && hCol.some((n) => n.name === "Personal deploy"));
	assert.ok(getVisibleThreadNodes(histTree, "global", new Set([hKey]), "/work/lazypi").some((n) => n.name === "UI polish"));
	const histUnres: ThreadNode[] = [];
	const hView = makeThreadView({ cols: 130, rows: 20, extCounts: { enabledSkills: 2, totalSkills: 4, enabledPlugins: 1, totalPlugins: 1 }, callbacks: { getThreadTree: () => histTree, onUnresolveThread: (n: ThreadNode) => histUnres.push(n) }, meta: { cwd: "/work/lazypi", git: { branch: "main", dirty: false, added: 0, removed: 0, modifiedFiles: 0, diffs: [] } } });
	try {
		const hm = hView.render(130).map(stripAnsi);
		assert.ok(hm[0]!.startsWith(" [1] │ ") && hm[1]!.startsWith("  ▸  │ ") && hm[2]!.startsWith("  1  │ "));
		typeKeys(hView, ["1", "H"]);
		const hf = stripAnsi(hView.render(130).join("\n"));
		assert.ok(hf.includes("▾ lazypi") && hf.includes("▾ personal/app") && hf.includes("▾ work/app") && !hf.includes("[personal/app]") && hf.includes("╰─ ● Old spike"));
		hView.handleInput("u");
		assert.equal(histUnres.at(-1)?.sessionPath, normalizeThreadPath("/s/lazy-old.jsonl"));
		typeKeys(hView, ["k", "h"]);
		assert.ok(hView.getThreadFilter() === "history" && stripAnsi(hView.render(130).join("\n")).includes("▸ lazypi") && !stripAnsi(hView.render(130).join("\n")).includes("Old spike"));
		hView.handleInput("l");
		assert.ok(hView.getThreadFilter() === "history" && stripAnsi(hView.render(130).join("\n")).includes("Old spike"));
	} finally { hView.dispose(); }
});

test("Subagent Stream Mode, Tab-Leader Shared [1], and UX audit fixes work cleanly", () => {
	assert.deepEqual(detectSubagentContext({}), { isSubagent: false, subagentId: undefined, depth: 0 });
	assert.deepEqual(detectSubagentContext({ PI_SUBAGENT_ID: "login-api", PI_SUBAGENT_DEPTH: "1" }), { isSubagent: true, subagentId: "login-api", depth: 1 });
	assert.deepEqual(detectSubagentContext({ PI_SUBAGENT_DEPTH: "2" }), { isSubagent: true, subagentId: undefined, depth: 2 });
	const now = Date.now();
	const splitSnap: HerdrSnapshot = {
		focused_workspace_id: "ws-1", focused_tab_id: "tab-1", focused_pane_id: "pane-sub1",
		workspaces: [{ workspace_id: "ws-1", label: "lazypi" }],
		tabs: [{ tab_id: "tab-1", workspace_id: "ws-1", label: "Split", pane_count: 4 }, { tab_id: "tab-2", workspace_id: "ws-1", label: "Solo", pane_count: 1 }],
		panes: [
			{ pane_id: "pane-shell", tab_id: "tab-1", workspace_id: "ws-1", cwd: "/work/lazypi" },
			{ pane_id: "pane-sub1", tab_id: "tab-1", workspace_id: "ws-1", cwd: "/work/lazypi", agent: "pi", agent_session: { value: "/s/sub1.jsonl" } },
			{ pane_id: "pane-main", tab_id: "tab-1", workspace_id: "ws-1", cwd: "/work/lazypi", agent: "pi", agent_session: { value: "/s/main.jsonl" } },
			{ pane_id: "pane-sub2", tab_id: "tab-1", workspace_id: "ws-1", cwd: "/work/lazypi", agent: "pi", agent_session: { value: "/s/sub2.jsonl" } },
			{ pane_id: "pane-solo", tab_id: "tab-2", workspace_id: "ws-1", cwd: "/work/lazypi", agent: "pi", agent_session: { value: "/s/solo.jsonl" } },
		],
		agents: [],
	};
	const nodes: ThreadNode[] = [
		{ id: "main", sessionPath: "/s/main.jsonl", kind: "main", name: "Coordinator", status: "idle", resolved: false, cwd: "/work/lazypi", paneId: "pane-main", tabId: "tab-1", workspaceId: "ws-1", isCurrent: false, depth: 0, prefix: "", hasChildren: true, childCount: 2, messageCount: 5, createdMs: now - 50_000, modifiedMs: now - 1_000 },
		{ id: "sub1", sessionPath: "/s/sub1.jsonl", parentSessionPath: "/s/main.jsonl", kind: "subagent", name: "login-api", status: "working", resolved: false, cwd: "/work/lazypi", paneId: "pane-sub1", tabId: "tab-1", workspaceId: "ws-1", isCurrent: true, depth: 1, prefix: "├─", hasChildren: false, childCount: 0, messageCount: 2, createdMs: now - 30_000, modifiedMs: now - 500 },
		{ id: "sub2", sessionPath: "/s/sub2.jsonl", parentSessionPath: "/s/main.jsonl", kind: "subagent", name: "login-test", status: "done", resolved: false, cwd: "/work/lazypi", paneId: "pane-sub2", tabId: "tab-1", workspaceId: "ws-1", isCurrent: false, depth: 1, prefix: "└─", hasChildren: false, childCount: 0, messageCount: 3, createdMs: now - 25_000, modifiedMs: now - 200 },
	];
	const mainL = resolveSharedThreadsLeader(splitSnap, "pane-main", nodes);
	const sub1L = resolveSharedThreadsLeader(splitSnap, "pane-sub1", nodes);
	assert.deepEqual([mainL.isLeader, mainL.siblingPaneCount, mainL.leaderPaneId], [true, 3, "pane-main"]);
	assert.deepEqual([sub1L.isLeader, sub1L.siblingPaneCount, sub1L.leaderPaneId, sub1L.leaderSessionPath], [false, 3, "pane-main", normalizeThreadPath("/s/main.jsonl")]);
	assert.deepEqual([resolveSharedThreadsLeader(splitSnap, "pane-solo", nodes).isLeader, resolveSharedThreadsLeader(splitSnap, "pane-solo", nodes).siblingPaneCount, resolveSharedThreadsLeader(null, undefined, nodes).isLeader], [true, 1, true]);

	const ck = new CheckpointStore();
	ck.onUserPrompt("Implement login API");
	ck.onAssistantEnd([{ type: "text", text: "Routes implemented." }]);
	const sharedFocus: Array<{ filter?: string }> = [];
	let uiChanges = 0;
	const subV = makeThreadView({ cols: 68, rows: 22, checkpoints: ck, subagentMode: true, subagentLabel: "login-api", extCounts: { enabledSkills: 4, totalSkills: 8, enabledPlugins: 2, totalPlugins: 2 }, callbacks: { getThreadTree: () => nodes, isThreadsDelegated: () => true, onFocusSharedThreads: (o?: { filter?: string }) => sharedFocus.push({ filter: o?.filter }), onThreadUiStateChange: () => uiChanges++ }, meta: { streaming: true } });
	try {
		assert.ok(subV.isSubagentMode() && subV.isZenMode() && subV.isThreadsDelegated() && !subV.isThreadsMinimized());
		const sf = stripAnsi(subV.render(68).join("\n"));
		assert.ok(sf.includes("◆ login-api") && sf.includes("[z] Full") && !sf.includes("4/8s") && !sf.includes("[1]") && !sf.includes("[2]"));
		subV.handleInput("1");
		assert.ok(sharedFocus.length === 1 && sharedFocus[0]!.filter === undefined && subV.isZenMode());
		typeKeys(subV, ["g", "H"]);
		assert.ok(sharedFocus.length === 2 && sharedFocus[1]!.filter === "history");
		subV.setZenMode(false);
		const ew = stripAnsi(subV.render(100).join("\n"));
		assert.ok(ew.startsWith("╭─ [2]") && !ew.includes(" [1] │"));
		const en = stripAnsi(subV.render(68).join("\n"));
		assert.ok(!en.includes("[1]Ses") && en.includes("[2]Ckpt"));
	} finally { subV.dispose(); }

	const leadV = makeThreadView({ cols: 130, rows: 22, checkpoints: ck, zenMode: true, callbacks: { getThreadTree: () => nodes, isThreadsDelegated: () => false, onThreadUiStateChange: () => uiChanges++ } });
	try {
		assert.equal(leadV.applyThreadUiSync({ targetPaneId: "pane-main", activeFocus: "session", threadFilter: "history", zenMode: false, handedOffAt: Date.now() }, undefined, "pane-main"), true);
		assert.deepEqual([leadV.isZenMode(), leadV.isThreadsMinimized(), leadV.getThreadFilter()], [false, false, "history"]);
		const before = uiChanges;
		leadV.handleInput("H");
		assert.ok(uiChanges > before);
	} finally { leadV.dispose(); }

	const uxNodes: ThreadNode[] = Array.from({ length: 12 }, (_, i) => ({
		id: `t-${i}`, sessionPath: `/s/t-${i}.jsonl`, name: i === 0 ? "Current Thread" : `Thread ${i}`,
		projectRoot: "/work/lazypi", projectLabel: "lazypi", cwd: "/work/lazypi", kind: i === 0 ? "main" : "fork",
		status: i === 11 ? "done" : i === 1 ? "blocked" : "idle", createdMs: 1000 + i, modifiedMs: 2000 - i,
		messageCount: i === 1 ? 0 : 2, depth: 0, prefix: "", hasChildren: false, childCount: 0, isCurrent: i === 0, resolved: i === 11,
	}));
	const switched: string[] = [];
	const uxV = makeThreadView({ cols: 120, rows: 24, callbacks: { getThreadTree: () => uxNodes, onSwitchFork: (p: string) => switched.push(p) } });
	try {
		assert.ok(stripAnsi(uxV.render(64).join("\n")).includes("[1]Thr"));
		uxV.focusPane("session");
		uxV.render(120);
		typeKeys(uxV, ["g", "j", "j"]);
		assert.ok(stripAnsi(uxV.render(120).join("\n")).includes("No messages recorded in this thread yet."));
		uxV.handleInput("r");
		const rf = stripAnsi(uxV.render(120).join("\n"));
		assert.ok(rf.includes("Rename Thread") && !rf.includes("Rename Thread (r)") && !rf.includes("▶ Name"));
		typeKeys(uxV, ["\x1b", "\x1b[74;2u", "\x1b[75;2u", "g", "j", "j", "\r"]);
		assert.deepEqual([switched[0], uxV.getActiveFocus()], ["/s/t-1.jsonl", "output"]);
		uxV.focusPane("session");
		assert.equal(uxV.applyThreadUiSync({ targetSessionPath: "/s/t-0.jsonl", activeFocus: "output", handedOffAt: Date.now() }, "/s/t-0.jsonl"), true);
		assert.ok(uxV.getActiveFocus() === "output" && uxV.isThreadsMinimized());
		uxV.focusPane("session");
		typeKeys(uxV, ["H", "g"]);
		const histLine = uxV.render(120).find((l) => stripAnsi(l).slice(0, 32).includes("Thread 11")) ?? "";
		assert.ok(stripAnsi(histLine).includes("hist") && !histLine.includes("\x1b[32mhist"));
		uxNodes[0]!.tabId = "tab-parent";
		uxNodes[1]!.tabId = "tab-child";
		uxV.focusPane("session");
		uxV.applyThreadUiSync({ lastVisitedPath: "/s/t-1.jsonl", targetSessionPath: "/s/t-0.jsonl", activeFocus: "session", handedOffAt: Date.now() }, "/s/t-0.jsonl");
		assert.equal(uxV.getActiveFocus(), "output");
		uxV.applyThreadUiSync({ lastVisitedPath: "/s/t-1.jsonl", targetSessionPath: "/s/t-0.jsonl", activeFocus: "session", sourceAction: "focus-threads", handedOffAt: Date.now() + 10 }, "/s/t-0.jsonl");
		assert.equal(uxV.getActiveFocus(), "session");
	} finally { uxV.dispose(); }
});

test("subagents appear immediately under parent thread via Maestro launch scripts and liveSubagentLinks before completion", async () => {
	await withTempDir("lazypi-subagent-immediate-", async (dir) => {
		const sessionDir = join(dir, "sessions");
		mkdirSync(sessionDir, { recursive: true });
		const parentId = "parent-uuid-1234";
		const parentFile = join(sessionDir, `2026-12-30T01-00-00-000Z_${parentId}.jsonl`);
		const childId = "child-uuid-5678";
		const childFile = join(sessionDir, `2026-12-30T01-00-05-000Z_${childId}.jsonl`);
		writeFileSync(parentFile, JSON.stringify({ type: "session", version: 3, id: parentId, timestamp: "2026-12-30T01:00:00.000Z", cwd: dir }) + "\n");
		writeFileSync(childFile, JSON.stringify({ type: "session", version: 3, id: childId, timestamp: "2026-12-30T01:00:05.000Z", cwd: dir }) + "\n");

		const scriptsDir = join(sessionDir, "artifacts", parentId, "subagent-scripts");
		const actDir = join(sessionDir, "artifacts", parentId, "subagent-activity");
		mkdirSync(scriptsDir, { recursive: true });
		mkdirSync(actDir, { recursive: true });

		const scriptPath = join(scriptsDir, `worker-alpha-${childId}.sh`);
		writeFileSync(
			scriptPath,
			[
				"#!/bin/bash",
				"# Subagent launch script for worker-alpha",
				`# Generated: ${new Date().toISOString()}`,
				`# Session: ${childFile}`,
				`cd '${dir}' && PI_SUBAGENT_NAME='worker-alpha' PI_SUBAGENT_ID='${childId}' PI_SUBAGENT_SESSION='${childFile}' pi --model 'opencode-go/deepseek-v4.1-flash'`,
			].join("\n") + "\n",
		);
		writeFileSync(join(actDir, `${childId}.json`), JSON.stringify({ runningChildId: childId, phase: "running", agentActive: true, updatedAt: Date.now() }));

		const discovered = discoverSubagentLinksFromArtifacts([sessionDir], new Map([[parentId, normalizeThreadPath(parentFile)]]));
		assert.equal(discovered.length, 1);
		assert.equal(discovered[0]!.name, "worker-alpha");
		assert.equal(discovered[0]!.status, "working");
		assert.equal(discovered[0]!.live, true);
		assert.equal(discovered[0]!.model, "opencode-go/deepseek-v4.1-flash");

		const treeRunning = await listWorkspaceThreadTree({
			cwd: dir,
			sessionDir,
			includeAllProjects: false,
			currentSessionFile: parentFile,
			currentSessionId: parentId,
			liveSubagentLinks: [
				{ parentSessionPath: parentFile, sessionPath: "pending-subagent:call-1", name: "worker-alpha", status: "working", live: true, createdMs: Date.now(), modifiedMs: Date.now() },
				{ parentSessionPath: parentFile, sessionPath: "pending-subagent:call-2", name: "worker-beta", status: "working", live: true, createdMs: Date.now(), modifiedMs: Date.now() },
			],
		});
		const parentNode = treeRunning.find((n) => n.sessionPath === normalizeThreadPath(parentFile));
		const alphaNodes = treeRunning.filter((n) => n.name === "worker-alpha");
		const betaNode = treeRunning.find((n) => n.name === "worker-beta");
		assert.ok(parentNode);
		assert.equal(alphaNodes.length, 1);
		assert.equal(alphaNodes[0]!.depth, 1);
		assert.equal(alphaNodes[0]!.parentSessionPath, normalizeThreadPath(parentFile));
		assert.equal(alphaNodes[0]!.kind, "subagent");
		assert.equal(alphaNodes[0]!.status, "working");
		assert.ok(betaNode);
		assert.equal(betaNode!.depth, 1);
		assert.equal(betaNode!.parentSessionPath, normalizeThreadPath(parentFile));
		assert.equal(betaNode!.status, "working");
		assert.equal(betaNode!.isSynthetic, true);

		writeFileSync(join(actDir, `${childId}.json`), JSON.stringify({ runningChildId: childId, phase: "done", agentActive: false, updatedAt: Date.now() + 5000 }));
		const treeDone = await listWorkspaceThreadTree({
			cwd: dir,
			sessionDir,
			includeAllProjects: false,
			currentSessionFile: parentFile,
			currentSessionId: parentId,
		});
		const alphaDone = treeDone.find((n) => n.sessionPath === normalizeThreadPath(childFile));
		assert.ok(alphaDone);
		assert.equal(alphaDone!.depth, 1);
		assert.equal(alphaDone!.status, "done");
	});
});
