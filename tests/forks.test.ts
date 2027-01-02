import assert from "node:assert/strict"; import test from "node:test"; import { SessionManager } from "@earendil-works/pi-coding-agent"; import { CheckpointStore } from "../extensions/lazypi/checkpoints.ts"; import { ExtensionsManager } from "../extensions/lazypi/extensions-manager.ts"; import { existsSync } from "node:fs"; import { buildForkTree, getCachedForkPreviewCheckpoints, getStaleCachedForkPreviewCheckpoints, loadForkPreviewCheckpoints, loadForkPreviewCheckpointsAsync, renameForkSession, setLivePreviewSnapshot } from "../extensions/lazypi/forks.ts"; import { LiveStreamPublisher, mergeLiveStreamCheckpoint, readLiveStreamSnapshotAsync, resolveLiveStreamPath } from "../extensions/lazypi/live-stream-preview.ts"; import { LazyPiWorkspaceView } from "../extensions/lazypi/workspace-view.ts"; import { stripAnsi, waitFor, withTempDir } from "./test-helpers.ts";

test("buildForkTree constructs parent/child/sibling tree with prefixes and filters unrelated singletons", () => {
	const t = (min: number) => new Date(1_700_000_000_000 + min * 60_000); const base = { cwd: "/repo", firstMessage: "Start project", allMessagesText: "" };
	const sessions = [
		{ ...base, path: "/sessions/root.jsonl", id: "s-root", name: "main-session", created: t(1), modified: t(10), messageCount: 6 },
		{ ...base, path: "/sessions/fork-a.jsonl", id: "s-a", name: "try-oauth", parentSessionPath: "/sessions/root.jsonl", created: t(2), modified: t(12), messageCount: 8 },
		{ ...base, path: "/sessions/fork-a1.jsonl", id: "s-a1", name: "pkce-experiment", parentSessionPath: "/sessions/fork-a.jsonl", created: t(3), modified: t(15), messageCount: 10 },
		{ ...base, path: "/sessions/fork-b.jsonl", id: "s-b", name: "try-jwt", parentSessionPath: "/sessions/root.jsonl", created: t(4), modified: t(11), messageCount: 7 },
		{ ...base, path: "/sessions/unrelated.jsonl", id: "s-other", name: "unrelated-chat", created: t(5), modified: t(20), messageCount: 2, firstMessage: "Hello" },
	];
	const ctx = { currentSessionFile: "/sessions/fork-a.jsonl", currentSessionId: "s-a" }; const tree = buildForkTree(sessions, ctx); assert.equal(tree.length, 4, "unrelated singleton should not clutter active fork tree");
	assert.deepEqual(tree.map((n) => n.prefix + n.name), ["main-session", "├─ try-oauth", "│ └─ pkce-experiment", "└─ try-jwt"]); assert.equal(tree[1]!.isCurrent, true); assert.equal(tree[0]!.isCurrent, false);
	const reordered = buildForkTree(sessions.map((s) => (s.id === "s-b" ? { ...s, modified: t(25) } : s)), ctx); assert.deepEqual(reordered.map((n) => n.prefix + n.name), ["main-session", "├─ try-jwt", "└─ try-oauth", "  └─ pkce-experiment"]);
});

test("loadForkPreviewCheckpoints and renameForkSession work on real Pi session files", async () => {
	await withTempDir("lazypi-forks-", async (dir) => {
		const sm = SessionManager.create("/repo", dir); sm.appendMessage({ role: "user", content: [{ type: "text", text: "Base prompt" }], timestamp: 1000 });
		const a1 = sm.appendMessage({
			role: "assistant",
			content: [{ type: "text", text: "Base reply" }],
			api: "anthropic-messages",
			provider: "anthropic",
			model: "claude",
			usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
			stopReason: "stop",
			timestamp: 2000,
		} as any);
		const forkPath = sm.createBranchedSession(a1); assert.ok(forkPath, "branched session file should be created"); const preview = loadForkPreviewCheckpoints(forkPath, 1234); assert.equal(preview.length, 1); assert.equal(preview[0]!.userPrompt, "Base prompt");
		assert.equal(preview[0]!.assistantText, "Base reply"); assert.equal(renameForkSession(forkPath, "renamed-fork"), true); assert.equal(SessionManager.open(forkPath).getSessionName(), "renamed-fork");
		const asyncPreview = await loadForkPreviewCheckpointsAsync(forkPath, 5678);
		assert.equal(asyncPreview.length, 1);
		assert.equal(asyncPreview[0]!.userPrompt, "Base prompt");
		assert.equal(asyncPreview[0]!.assistantText, "Base reply");
		assert.equal(getCachedForkPreviewCheckpoints(forkPath, 5678), asyncPreview);
	});
});

test("fast scrolling in Threads pane debounces async preview loads and preserves per-thread preview cache", async () => {
	await withTempDir("lazypi-thread-scroll-", async (dir) => {
		const paths: string[] = [];
		for (let i = 0; i < 4; i++) {
			const sm = SessionManager.create("/repo", dir);
			sm.appendMessage({ role: "user", content: [{ type: "text", text: `Prompt ${i}` }], timestamp: 1000 + i });
			sm.appendMessage({ role: "assistant", content: [{ type: "text", text: `Reply payload ${i}` }], api: "anthropic-messages", provider: "anthropic", model: "claude", usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } }, stopReason: "stop", timestamp: 2000 + i } as any);
			paths.push(sm.getSessionFile()!);
		}
		const threads = paths.map((p, idx) => ({
			id: `t-${idx}`, sessionPath: p, name: `thread-${idx}`, kind: "main" as const, status: "idle" as const,
			cwd: "/repo", projectRoot: "/repo", projectLabel: "repo", createdMs: 1000 + idx, modifiedMs: 2000 + idx,
			messageCount: 2, summary: `Prompt ${idx}`, depth: 0, prefix: "", isCurrent: idx === 0, hasChildren: false, childCount: 0,
		}));
		const loadedPaths: string[] = [];
		const tui = { terminal: { columns: 120, rows: 30 }, requestRender: () => {} } as any;
		const view = new LazyPiWorkspaceView({
			tui,
			checkpoints: new CheckpointStore(),
			extensions: new ExtensionsManager({ getAllTools: () => [], getActiveTools: () => [], getCommands: () => [] } as any, {}, () => {}),
			callbacks: {
				getSessionMeta: () => ({ cwd: "/repo", cwdLabel: "repo", modelLabel: "m", thinkingLevel: "low", contextLabel: "0%", costLabel: "$0", streaming: false, git: { branch: "dev", dirty: false, added: 0, removed: 0, modifiedFiles: 0, diffs: [] } }),
				getThreadTree: () => threads,
				getCachedForkPreviewCheckpoints: (p, ms) => getCachedForkPreviewCheckpoints(p, ms),
				getStaleCachedForkPreviewCheckpoints: (p) => getStaleCachedForkPreviewCheckpoints(p),
				loadForkPreviewCheckpointsAsync: async (p, ms) => { loadedPaths.push(p); return loadForkPreviewCheckpointsAsync(p, ms); },
				onRefreshAll: () => {}, onReloadSession: () => {}, onAbortStreaming: () => {},
			},
		});
		try {
			view.focusPane("session");
			view.render(120);
			view.handleInput("j"); view.render(120);
			view.handleInput("j"); view.render(120);
			view.handleInput("j");
			const loadingOut = stripAnsi(view.render(120).join("\n"));
			assert.ok(loadingOut.includes("Loading preview…"));
			assert.equal(loadedPaths.length, 0);
			await waitFor(() => loadedPaths.length === 1 && getCachedForkPreviewCheckpoints(paths[3]!, 2003) !== undefined, 1000);
			assert.deepEqual(loadedPaths, [paths[3]]);
			const settledOut = stripAnsi(view.render(120).join("\n"));
			assert.ok(settledOut.includes("Thread Preview") && settledOut.includes("Reply payload 3"));
			threads[3] = { ...threads[3]!, modifiedMs: 9999999999999, status: "working" as const };
			const revalidatingOut = stripAnsi(view.render(120).join("\n"));
			assert.ok(revalidatingOut.includes("Reply payload 3") && !revalidatingOut.includes("Loading preview…"));
		} finally {
			view.dispose();
		}
	});
});

test("LiveStreamPublisher streams token-by-token sidecar previews into hovered threads and cleans up on clear", async () => {
	await withTempDir("lazypi-live-stream-", async (dir) => {
		const sm = SessionManager.create("/repo", dir);
		sm.appendMessage({ role: "user", content: [{ type: "text", text: "Old turn" }], timestamp: 1000 });
		sm.appendMessage({ role: "assistant", content: [{ type: "text", text: "Old reply" }], api: "anthropic-messages", provider: "anthropic", model: "claude", usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } }, stopReason: "stop", timestamp: 2000 } as any);
		const sessionPath = sm.getSessionFile()!;
		const baseCkpts = await loadForkPreviewCheckpointsAsync(sessionPath, 2000);
		assert.equal(baseCkpts.length, 1);

		const writerStore = new CheckpointStore();
		writerStore.onUserPrompt("Live turn");
		writerStore.onAssistantStart([{ type: "text", text: "Hello" }]);
		const publisher = new LiveStreamPublisher({ enableInTests: true, intervalMs: 10 });
		publisher.schedule(sessionPath, writerStore.getLatest());
		await waitFor(() => existsSync(resolveLiveStreamPath(sessionPath)), 1000);

		const snap1 = await readLiveStreamSnapshotAsync(sessionPath);
		assert.ok(snap1 && snap1.checkpoint.assistantText === "Hello");
		assert.equal(await readLiveStreamSnapshotAsync(sessionPath, snap1!.updatedAt + 20_000), null);

		const merged1 = mergeLiveStreamCheckpoint(baseCkpts, snap1);
		assert.equal(merged1.length, 2);
		assert.equal(merged1[1]!.assistantText, "Hello");
		assert.equal(merged1[1]!.streaming, true);

		assert.equal(setLivePreviewSnapshot(sessionPath, snap1), true);
		const live1 = getCachedForkPreviewCheckpoints(sessionPath, 2000);
		assert.equal(live1?.at(-1)?.assistantText, "Hello");

		writerStore.onAssistantUpdate([{ type: "text", text: "Hello streaming world" }], { type: "text_delta", delta: " streaming world" });
		publisher.schedule(sessionPath, writerStore.getLatest());
		await waitFor(async () => (await readLiveStreamSnapshotAsync(sessionPath))?.checkpoint.assistantText === "Hello streaming world", 1000);
		const snap2 = await readLiveStreamSnapshotAsync(sessionPath);
		assert.equal(setLivePreviewSnapshot(sessionPath, snap2), true);
		const live2 = getCachedForkPreviewCheckpoints(sessionPath, 2000);
		assert.equal(live2?.at(-1)?.assistantText, "Hello streaming world");

		publisher.clearSync(sessionPath);
		assert.equal(existsSync(resolveLiveStreamPath(sessionPath)), false);
		assert.equal(setLivePreviewSnapshot(sessionPath, null), true);
		assert.equal(getCachedForkPreviewCheckpoints(sessionPath, 2000)?.length, 1);
	});
});
