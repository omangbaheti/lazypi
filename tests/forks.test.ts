import assert from "node:assert/strict"; import test from "node:test"; import { SessionManager } from "@earendil-works/pi-coding-agent"; import { buildForkTree, loadForkPreviewCheckpoints, renameForkSession } from "../extensions/lazypi/forks.ts"; import { withTempDir } from "./test-helpers.ts";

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
	await withTempDir("lazypi-forks-", (dir) => {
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
	});
});
