import assert from "node:assert/strict";
import test from "node:test";
import {
	CHECKPOINT_DIFF_ENTRY_TYPE,
	CHECKPOINT_ENTRY_TYPE,
	CheckpointStore,
	PIN_ENTRY_TYPE,
	resolveCheckpointForkEntryId,
	sanitizePersistedDiffs,
} from "../extensions/lazypi/checkpoints.ts";
import { getCheckpointDiffFiles } from "../extensions/lazypi/diff-view.ts";

test("reconstructs full checkpoints, diffs, tool calls, explicit titles, and pins from session replay", () => {
	const store = new CheckpointStore();
	const now = Date.now();
	store.loadFromSessionEntries([
		{
			type: "message",
			timestamp: now - 120_000,
			message: {
				role: "user",
				content: "Implement fuzzy slash commands for /neo",
			},
		},
		{
			type: "message",
			timestamp: now - 115_000,
			message: {
				role: "assistant",
				content: [
					{ type: "thinking", thinking: "Let us index commands and models cleanly." },
					{
						type: "toolCall",
						id: "tc1",
						name: "edit",
						arguments: {
							path: "extensions/lazypi/fuzzy-commands.ts",
							oldText: "return [];",
							newText: "return scored.slice(0, limit);\n// fuzzy",
						},
					},
					{
						type: "toolCall",
						id: "tc2",
						name: "checkpoint",
						arguments: {
							title: "Add fuzzy /model command completion",
							summary: "Typing /neo now resolves directly to /model gemini-4-neon.",
							pin: true,
						},
					},
					{ type: "text", text: "Implemented fuzzy command matching and verified." },
				],
				usage: { totalTokens: 1200, cost: { total: 0.02 } },
			},
		},
		{
			type: "message",
			timestamp: now - 110_000,
			message: {
				role: "toolResult",
				toolCallId: "tc1",
				isError: false,
				content: [{ type: "text", text: "Edited extensions/lazypi/fuzzy-commands.ts" }],
			},
		},
		{
			type: "custom",
			timestamp: now - 105_000,
			customType: CHECKPOINT_ENTRY_TYPE,
			data: {
				id: "c01",
				title: "Add fuzzy /model command completion",
				summary: "Typing /neo now resolves directly to /model gemini-4-neon.",
				pinned: true,
				createdAt: now - 115_000,
			},
		},
		{
			type: "message",
			timestamp: now - 60_000,
			message: {
				role: "user",
				content: "Explain how Zen mode collapses the sidebar",
			},
		},
		{
			type: "message",
			timestamp: now - 55_000,
			message: {
				role: "assistant",
				content: [{ type: "text", text: "Zen mode hides the overlay cleanly." }],
			},
		},
		{
			type: "custom",
			timestamp: now - 50_000,
			customType: PIN_ENTRY_TYPE,
			data: { id: "c02", pinned: true },
		},
	]);

	const all = store.getAll();
	assert.equal(all.length, 2);

	const c01 = store.getById("c01")!;
	assert.equal(c01.title, "Add fuzzy /model command completion");
	assert.equal(c01.explicitTitle, true);
	assert.equal(c01.pinned, true);
	assert.equal(c01.tools.length, 1); // checkpoint tool itself does not clutter tool list
	assert.equal(c01.diffs.length, 1);
	assert.equal(c01.diffs[0]!.added, 2);
	assert.equal(c01.diffs[0]!.removed, 1);
	assert.match(c01.thinkingText, /index commands/);

	const c02 = store.getById("c02")!;
	assert.equal(c02.pinned, true);
	assert.equal(store.getFiltered("code").length, 1);
	assert.equal(store.getFiltered("pinned").length, 2);
	assert.equal(store.getFiltered("all")[0]!.id, "c01"); // ascending order (c01 first)
});

test("live turn updates upgrade active checkpoint on explicit checkpoint tool call", () => {
	const store = new CheckpointStore();
	const turn = store.onUserPrompt("Build collapsible skills panel");
	assert.equal(turn.id, "c01");
	assert.equal(turn.streaming, true);

	store.onToolStart("t1", "write", {
		path: "extensions/lazypi/extensions-manager.ts",
		content: "export const ok = true;\nexport const count = 2;",
	});
	store.onToolEnd("t1", "write", { content: [{ type: "text", text: "Wrote file" }] }, false);

	const marked = store.recordExplicitCheckpoint("Build live skills & plugins manager", "Wired toggle persistence", true);
	assert.equal(marked.id, "c01"); // upgraded in-place, no duplicate spam
	assert.equal(marked.title, "Build live skills & plugins manager");
	assert.equal(marked.pinned, true);
	assert.equal(marked.diffs[0]!.added, 2);

	store.onAgentEnd();
	assert.equal(marked.streaming, false);
});

test("multi-step streaming accumulates assistant messages across tool calls and captures deltas & tool updates", () => {
	const store = new CheckpointStore();
	const ckpt = store.onUserPrompt("Fix streaming in lazypi");

	// Step 1: Thinking deltas stream before text arrives
	store.onAssistantStart([]);
	store.onAssistantUpdate([], { type: "thinking_delta", delta: "Checking " });
	store.onAssistantUpdate([], { type: "thinking_delta", delta: "message_update" });
	assert.equal(ckpt.livePhase, "thinking");
	assert.equal(ckpt.thinkingText, "Checking message_update");

	// Step 2: Assistant message #1 streams text + prepares toolCall
	store.onAssistantUpdate([{ type: "text", text: "Inspecting files first." }]);
	assert.equal(ckpt.livePhase, "text");
	assert.equal(ckpt.assistantText, "Inspecting files first.");
	store.onAssistantUpdate([
		{ type: "text", text: "Inspecting files first." },
		{ type: "toolCall", id: "tc-read", name: "read", arguments: { path: "index.ts" } },
	]);
	assert.equal(ckpt.livePhase, "tool");
	assert.equal(ckpt.tools.length, 1);
	assert.equal(ckpt.tools[0]!.target, "index.ts");
	store.onAssistantEnd([{ type: "text", text: "Inspecting files first." }]);

	// Step 3: Tool executes and streams partial output via tool_execution_update
	store.onToolStart("tc-read", "read", { path: "index.ts" });
	store.onToolUpdate("tc-read", "read", { content: [{ type: "text", text: "line 1\nline 2 streaming" }] });
	assert.match(ckpt.tools[0]!.summary, /line 2 streaming/);
	store.onToolEnd("tc-read", "read", { content: [{ type: "text", text: "full file" }] }, false);

	// Step 4: Assistant message #2 starts streaming token-by-token — MUST NOT wipe message #1!
	store.onAssistantStart([]);
	store.onAssistantUpdate([{ type: "text", text: "Fixed" }]);
	assert.ok(ckpt.assistantText.includes("Inspecting files first."), "message #1 must be preserved");
	assert.ok(ckpt.assistantText.includes("Fixed"), "message #2 streaming token must appear");

	store.onAssistantUpdate([{ type: "text", text: "Fixed the streaming bug!" }]);
	store.onAssistantEnd([{ type: "text", text: "Fixed the streaming bug!" }]);
	store.onAgentEnd();

	assert.equal(ckpt.streaming, false);
	assert.equal(ckpt.assistantText, "Inspecting files first.\n\nFixed the streaming bug!");
});


test("tracks checkpoint entry IDs and resolves fork target entry IDs per turn", () => {
	const entries = [
		{ id: "e1", type: "message", timestamp: 1000, message: { role: "user", content: "Turn 1" } },
		{ id: "e2", type: "message", timestamp: 2000, message: { role: "assistant", content: [{ type: "text", text: "Reply 1" }] } },
		{ id: "e3", type: "message", timestamp: 3000, message: { role: "user", content: "Turn 2" } },
		{ id: "e4", type: "message", timestamp: 4000, message: { role: "assistant", content: [{ type: "toolCall", id: "tc1", name: "read", arguments: { path: "a.ts" } }] } },
		{ id: "e5", type: "message", timestamp: 5000, message: { role: "toolResult", toolCallId: "tc1", content: [{ type: "text", text: "ok" }] } },
		{ id: "e6", type: "message", timestamp: 6000, message: { role: "assistant", content: [{ type: "text", text: "Reply 2" }] } },
	];
	const store = new CheckpointStore();
	store.loadFromSessionEntries(entries);
	assert.equal(store.getById("c01")?.firstEntryId, "e1");
	assert.equal(store.getById("c01")?.tailEntryId, "e2");
	assert.equal(store.getById("c02")?.firstEntryId, "e3");
	assert.equal(store.getById("c02")?.tailEntryId, "e6");
	assert.equal(resolveCheckpointForkEntryId(entries, 1), "e2");
	assert.equal(resolveCheckpointForkEntryId(entries, 2), "e6");
	assert.equal(resolveCheckpointForkEntryId(entries, 3), undefined);
});

test("codemode edit/write sub-calls populate per-checkpoint diffs and enrich truncated entries from git", () => {
	const store = new CheckpointStore();
	const ckpt = store.onUserPrompt("Edit files via codemode");
	store.onToolStart("cm1", "codemode", { code: "// batch edit" });
	store.onToolEnd(
		"cm1",
		"codemode",
		{
			content: [{ type: "text", text: "done" }],
			details: {
				calls: [
					{
						id: "cm1/1",
						name: "edit",
						args: JSON.stringify({
							path: "src/small.ts",
							edits: [{ oldText: "const a = 1;", newText: "const a = 2;" }],
						}),
						status: "ok",
					},
					{
						id: "cm1/2",
						name: "write",
						args: '{"path":"src/big.ts","content":"export const big = true;\n// truncated...',
						status: "ok",
					},
				],
			},
		},
		false,
	);

	assert.equal(ckpt.diffs.length, 2);
	assert.equal(ckpt.diffs[0]!.path, "src/small.ts");
	assert.equal(ckpt.diffs[0]!.added, 1);
	assert.equal(ckpt.diffs[0]!.removed, 1);
	assert.equal(ckpt.diffs[1]!.path, "src/big.ts");
	assert.equal(ckpt.diffs[1]!.status, "A");

	const resolved = getCheckpointDiffFiles(ckpt, "/repo", {
		branch: "main",
		dirty: true,
		added: 3,
		removed: 0,
		modifiedFiles: 1,
		diffs: [
			{
				path: "src/big.ts",
				status: "A",
				source: "git",
				added: 3,
				removed: 0,
				lines: [
					{ kind: "hunk", text: "@@ -0,0 +1,3 @@" },
					{ kind: "add", lineNo: 1, text: "+export const big = true;" },
				],
			},
		],
	});
	const big = resolved.find((d) => d.path === "src/big.ts");
	assert.ok(big);
	assert.equal(big!.added, 3);
	assert.ok(big!.lines.some((l) => l.text.includes("+export const big = true;")));
});

test("applyTurnDiffs replaces 0-line codemode stubs and persists/hydrates across session reloads even after commits", () => {
	const store = new CheckpointStore();
	const ckpt = store.onUserPrompt("Edit via codemode and commit");
	store.onToolStart("cm-9", "codemode", { code: "tools.edit(...)" });
	store.onToolEnd(
		"cm-9",
		"codemode",
		{
			content: [{ type: "text", text: "done" }],
			details: {
				calls: [
					{
						id: "cm-9/1",
						name: "edit",
						args: '{"path":"src/feature.ts","oldText":"...truncated',
						status: "ok",
					},
				],
			},
		},
		false,
	);
	assert.equal(ckpt.diffs[0]!.lines.length, 0, "Before snapshot apply, codemode stub has 0 lines");

	const applied = store.applyTurnDiffs(ckpt.id, [
		{
			path: "src/feature.ts",
			status: "M",
			source: "checkpoint",
			added: 1,
			removed: 1,
			lines: [
				{ kind: "hunk", text: "@@ -1,1 +1,1 @@" },
				{ kind: "del", lineNo: 1, text: "-export const v = 1;" },
				{ kind: "add", lineNo: 1, text: "+export const v = 2;" },
			],
		},
	]);
	assert.equal(applied, true);
	assert.equal(ckpt.diffs[0]!.lines.length, 3);

	// Simulate session reload after git commit (empty git summary!) with persisted custom entry
	const persisted = sanitizePersistedDiffs(ckpt.diffs);
	const reloaded = new CheckpointStore();
	reloaded.loadFromSessionEntries([
		{
			type: "message",
			id: "u1",
			timestamp: Date.now(),
			message: { role: "user", content: "Edit via codemode and commit" },
		},
		{
			type: "message",
			id: "a1",
			timestamp: Date.now(),
			message: { role: "assistant", content: [{ type: "text", text: "Done." }] },
		},
		{
			type: "custom",
			id: "d1",
			customType: CHECKPOINT_DIFF_ENTRY_TYPE,
			data: { checkpointId: "c01", diffs: persisted, capturedAt: Date.now() },
		},
	]);
	const hydrated = reloaded.getById("c01")!;
	const files = getCheckpointDiffFiles(hydrated, "/repo", {
		branch: "dev",
		dirty: false,
		added: 0,
		removed: 0,
		modifiedFiles: 0,
		diffs: [],
	});
	assert.equal(files.length, 1);
	assert.equal(files[0]!.path, "src/feature.ts");
	assert.ok(files[0]!.lines.some((l) => l.text.includes("+export const v = 2;")));
});
