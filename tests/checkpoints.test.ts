import assert from "node:assert/strict";
import test from "node:test";
import {
	CHECKPOINT_ENTRY_TYPE,
	CheckpointStore,
	PIN_ENTRY_TYPE,
} from "../extensions/lazypi/checkpoints.ts";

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
	assert.equal(store.getFiltered("all")[0]!.id, "c02"); // newest first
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
