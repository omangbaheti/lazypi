import assert from "node:assert/strict"; import { writeFileSync } from "node:fs"; import { join } from "node:path"; import test from "node:test";
import { TranscriptMarkdownRenderer } from "../extensions/lazypi/markdown.ts";
import { buildToolsLines, TranscriptSectionCache, type TranscriptLine } from "../extensions/lazypi/transcript-renderer.ts";
import { stripAnsi } from "./test-helpers.ts";
import {
	CHECKPOINT_DIFF_ENTRY_TYPE,
	CHECKPOINT_ENTRY_TYPE,
	CheckpointStore,
	PIN_ENTRY_TYPE,
	extractDiffsFromChildSessionFile,
	isAgentPingMessage,
	parseAgentPingMeta,
	resolveCheckpointForkEntryId,
	sanitizePersistedDiffs,
} from "../extensions/lazypi/checkpoints.ts";
import { withTempDir } from "./test-helpers.ts";
import { getCheckpointDiffFiles } from "../extensions/lazypi/diff-view.ts";

test("reconstructs full checkpoints, diffs, tool calls, explicit titles, and pins from session replay", () => {
	const store = new CheckpointStore(); const now = Date.now();
	store.loadFromSessionEntries([
		{ type: "message", timestamp: now - 120_000, message: { role: "user", content: "Implement fuzzy slash commands for /neo" } },
		{
			type: "message",
			timestamp: now - 115_000,
			message: {
				role: "assistant",
				content: [
					{ type: "thinking", thinking: "Let us index commands and models cleanly." },
					{ type: "toolCall", id: "tc1", name: "edit", arguments: { path: "extensions/lazypi/fuzzy-commands.ts", oldText: "return [];", newText: "return scored.slice(0, limit);\n// fuzzy" } },
					{ type: "toolCall", id: "tc2", name: "checkpoint", arguments: { title: "Add fuzzy /model command completion", summary: "Typing /neo now resolves directly to /model gemini-4-neon.", pin: true } },
					{ type: "text", text: "Implemented fuzzy command matching and verified." },
				],
				usage: { totalTokens: 1200, cost: { total: 0.02 } },
			},
		},
		{ type: "message", timestamp: now - 110_000, message: { role: "toolResult", toolCallId: "tc1", isError: false, content: [{ type: "text", text: "Edited extensions/lazypi/fuzzy-commands.ts" }] } },
		{ type: "custom", timestamp: now - 105_000, customType: CHECKPOINT_ENTRY_TYPE, data: { id: "c01", title: "Add fuzzy /model command completion", summary: "Typing /neo now resolves directly to /model gemini-4-neon.", pinned: true, createdAt: now - 115_000 } },
		{ type: "message", timestamp: now - 60_000, message: { role: "user", content: "Explain how Zen mode collapses the sidebar" } },
		{ type: "message", timestamp: now - 55_000, message: { role: "assistant", content: [{ type: "text", text: "Zen mode hides the overlay cleanly." }] } },
		{ type: "custom", timestamp: now - 50_000, customType: PIN_ENTRY_TYPE, data: { id: "c02", pinned: true } },
	]);
	assert.equal(store.getAll().length, 2); const c01 = store.getById("c01")!; assert.equal(c01.title, "Add fuzzy /model command completion"); assert.equal(c01.explicitTitle, true); assert.equal(c01.pinned, true); assert.equal(c01.tools.length, 1); assert.equal(c01.diffs.length, 1);
	assert.equal(c01.diffs[0]!.added, 2); assert.equal(c01.diffs[0]!.removed, 1); assert.match(c01.thinkingText, /index commands/); assert.equal(store.getById("c02")!.pinned, true); assert.equal(store.getFiltered("code").length, 1); assert.equal(store.getFiltered("pinned").length, 2); assert.equal(store.getFiltered("all")[0]!.id, "c01");
});

test("live turn updates upgrade active checkpoint on explicit checkpoint tool call", () => {
	const store = new CheckpointStore(); const turn = store.onUserPrompt("Build collapsible skills panel"); assert.equal(turn.id, "c01"); assert.equal(turn.streaming, true);
	store.onToolStart("t1", "write", { path: "extensions/lazypi/extensions-manager.ts", content: "export const ok = true;\nexport const count = 2;" }); store.onToolEnd("t1", "write", { content: [{ type: "text", text: "Wrote file" }] }, false);
	const marked = store.recordExplicitCheckpoint("Build live skills & plugins manager", "Wired toggle persistence", true); assert.equal(marked.id, "c01"); assert.equal(marked.title, "Build live skills & plugins manager"); assert.equal(marked.pinned, true); assert.equal(marked.diffs[0]!.added, 2);
	store.onAgentEnd(); assert.equal(marked.streaming, false);
});

test("multi-step streaming accumulates assistant messages across tool calls and captures deltas & tool updates", () => {
	const store = new CheckpointStore(); const ckpt = store.onUserPrompt("Fix streaming in lazypi"); store.onAssistantStart([]); store.onAssistantUpdate([], { type: "thinking_delta", delta: "Checking " }); store.onAssistantUpdate([], { type: "thinking_delta", delta: "message_update" });
	assert.equal(ckpt.livePhase, "thinking"); assert.equal(ckpt.thinkingText, "Checking message_update"); store.onAssistantUpdate([{ type: "text", text: "Inspecting files first." }]); assert.equal(ckpt.livePhase, "text"); assert.equal(ckpt.assistantText, "Inspecting files first.");
	store.onAssistantUpdate([{ type: "text", text: "Inspecting files first." }, { type: "toolCall", id: "tc-read", name: "read", arguments: { path: "index.ts" } }]); assert.equal(ckpt.livePhase, "tool"); assert.equal(ckpt.tools.length, 1); assert.equal(ckpt.tools[0]!.target, "index.ts");
	store.onAssistantEnd([{ type: "text", text: "Inspecting files first." }]); store.onToolStart("tc-read", "read", { path: "index.ts" }); store.onToolUpdate("tc-read", "read", { content: [{ type: "text", text: "line 1\nline 2 streaming" }] }); assert.match(ckpt.tools[0]!.summary, /line 2 streaming/);
	store.onToolEnd("tc-read", "read", { content: [{ type: "text", text: "full file" }] }, false); store.onAssistantStart([]); store.onAssistantUpdate([{ type: "text", text: "Fixed" }]); assert.ok(ckpt.assistantText.includes("Inspecting files first."), "message #1 must be preserved");
	assert.ok(ckpt.assistantText.includes("Fixed"), "message #2 streaming token must appear"); store.onAssistantUpdate([{ type: "text", text: "Fixed the streaming bug!" }]); store.onAssistantEnd([{ type: "text", text: "Fixed the streaming bug!" }]); store.onAgentEnd();
	assert.equal(ckpt.streaming, false); assert.equal(ckpt.assistantText, "Inspecting files first.\n\nFixed the streaming bug!");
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
	const store = new CheckpointStore(); store.loadFromSessionEntries(entries); assert.equal(store.getById("c01")?.firstEntryId, "e1"); assert.equal(store.getById("c01")?.tailEntryId, "e2"); assert.equal(store.getById("c02")?.firstEntryId, "e3"); assert.equal(store.getById("c02")?.tailEntryId, "e6");
	assert.equal(resolveCheckpointForkEntryId(entries, 1), "e2"); assert.equal(resolveCheckpointForkEntryId(entries, 2), "e6"); assert.equal(resolveCheckpointForkEntryId(entries, 3), undefined);
});

test("codemode edit/write sub-calls populate per-checkpoint diffs and enrich truncated entries from git", () => {
	const store = new CheckpointStore(); const ckpt = store.onUserPrompt("Edit files via codemode"); store.onToolStart("cm1", "codemode", { code: "// batch edit" });
	store.onToolEnd(
		"cm1",
		"codemode",
		{
			content: [{ type: "text", text: "done" }],
			details: {
				calls: [
					{ id: "cm1/1", name: "edit", args: JSON.stringify({ path: "src/small.ts", edits: [{ oldText: "const a = 1;", newText: "const a = 2;" }] }), status: "ok" },
					{ id: "cm1/2", name: "write", args: '{"path":"src/big.ts","content":"export const big = true;\n// truncated...', status: "ok" },
				],
			},
		},
		false,
	);
	assert.equal(ckpt.diffs.length, 2); assert.equal(ckpt.diffs[0]!.path, "src/small.ts"); assert.equal(ckpt.diffs[0]!.added, 1); assert.equal(ckpt.diffs[0]!.removed, 1); assert.equal(ckpt.diffs[1]!.path, "src/big.ts"); assert.equal(ckpt.diffs[1]!.status, "A");
	const resolved = getCheckpointDiffFiles(ckpt, "/repo", {
		branch: "main",
		dirty: true,
		added: 3,
		removed: 0,
		modifiedFiles: 1,
		diffs: [{ path: "src/big.ts", status: "A", source: "git", added: 3, removed: 0, lines: [{ kind: "hunk", text: "@@ -0,0 +1,3 @@" }, { kind: "add", lineNo: 1, text: "+export const big = true;" }] as any }],
	} as any);
	const big = resolved.find((d) => d.path === "src/big.ts"); assert.ok(big); assert.equal(big!.added, 3); assert.ok(big!.lines.some((l) => l.text.includes("+export const big = true;")));
});

test("applyTurnDiffs replaces 0-line codemode stubs and persists/hydrates across session reloads even after commits", () => {
	const store = new CheckpointStore(); const ckpt = store.onUserPrompt("Edit via codemode and commit"); store.onToolStart("cm-9", "codemode", { code: "tools.edit(...)" });
	store.onToolEnd("cm-9", "codemode", { content: [{ type: "text", text: "done" }], details: { calls: [{ id: "cm-9/1", name: "edit", args: '{"path":"src/feature.ts","oldText":"...truncated', status: "ok" }] } }, false); assert.equal(ckpt.diffs[0]!.lines.length, 0, "Before snapshot apply, codemode stub has 0 lines");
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
		} as any,
	]);
	assert.equal(applied, true); assert.equal(ckpt.diffs[0]!.lines.length, 3); const persisted = sanitizePersistedDiffs(ckpt.diffs); const reloaded = new CheckpointStore();
	reloaded.loadFromSessionEntries([
		{ type: "message", id: "u1", timestamp: Date.now(), message: { role: "user", content: "Edit via codemode and commit" } },
		{ type: "message", id: "a1", timestamp: Date.now(), message: { role: "assistant", content: [{ type: "text", text: "Done." }] } },
		{ type: "custom", id: "d1", customType: CHECKPOINT_DIFF_ENTRY_TYPE, data: { checkpointId: "c01", diffs: persisted, capturedAt: Date.now() } },
	] as any);
	const files = getCheckpointDiffFiles(reloaded.getById("c01")!, "/repo", { branch: "dev", dirty: false, added: 0, removed: 0, modifiedFiles: 0, diffs: [] } as any); assert.equal(files.length, 1); assert.equal(files[0]!.path, "src/feature.ts"); assert.ok(files[0]!.lines.some((l) => l.text.includes("+export const v = 2;")));
});

test("subagent and sibling completion pings create checkpoints with persisted snapshot diffs across reloads", () => {
	const subMsg = {
		role: "custom",
		customType: "subagent_result",
		display: true,
		content: 'Sub-agent "worker-1" completed (12s).\n<subagent_report from="worker-1" kind="result">All done.</subagent_report>',
		details: { name: "worker-1", exitCode: 0, sessionFile: "/tmp/worker-1.jsonl", worktree: { path: "/tmp/wt-1", branch: "feat/w1" } },
	};
	const sibMsg = {
		role: "custom",
		customType: "entwurf-complete",
		display: true,
		content: "Sibling review finished.",
		details: { name: "peer-reviewer" },
	};
	const helpMsg = {
		role: "custom",
		customType: "subagent_ping",
		display: true,
		content: 'Sub-agent "worker-2" needs help',
		details: { name: "worker-2" },
	};
	assert.equal(isAgentPingMessage(subMsg), true);
	assert.equal(isAgentPingMessage(sibMsg), true);
	assert.equal(isAgentPingMessage(helpMsg), true);
	assert.equal(isAgentPingMessage({ customType: "lazypi-subagent-presets", display: false, content: "hidden" }), false);

	const subMeta = parseAgentPingMeta(subMsg)!;
	assert.equal(subMeta.ping.kind, "subagent");
	assert.equal(subMeta.ping.status, "done");
	assert.equal(subMeta.ping.worktreePath, "/tmp/wt-1");
	assert.equal(subMeta.ping.worktreeBranch, "feat/w1");
	assert.equal(parseAgentPingMeta(sibMsg)!.ping.kind, "sibling");
	assert.equal(parseAgentPingMeta(helpMsg)!.ping.status, "ping");

	const store = new CheckpointStore();
	store.onUserPrompt("Launch worker-1");
	const pingCkpt = store.onAgentPing(subMeta);
	assert.equal(pingCkpt.id, "c02");
	assert.equal(pingCkpt.agentPing?.name, "worker-1");
	store.applyTurnDiffs(pingCkpt.id, [{
		path: "src/worker.ts", status: "A", source: "checkpoint", added: 2, removed: 0,
		lines: [{ kind: "hunk", text: "@@ -0,0 +1,2 @@" }, { kind: "add", lineNo: 1, text: "+export const w = 1;" }],
	} as any]);

	const reloaded = new CheckpointStore();
	reloaded.loadFromSessionEntries([
		{ type: "message", id: "u1", timestamp: 1000, message: { role: "user", content: "Launch worker-1" } },
		{ type: "custom_message", id: "m2", timestamp: 2000, customType: "subagent_result", display: true, content: subMsg.content, details: subMsg.details },
		{ type: "custom", id: "d2", timestamp: 2001, customType: CHECKPOINT_DIFF_ENTRY_TYPE, data: { checkpointId: "c02", diffs: sanitizePersistedDiffs(pingCkpt.diffs), capturedAt: 2001 } },
	] as any);
	assert.equal(reloaded.getAll().length, 2);
	const c2 = reloaded.getById("c02")!;
	assert.equal(c2.agentPing?.name, "worker-1");
	assert.equal(c2.agentPing?.status, "done");
	assert.equal(c2.diffs.length, 1);
	assert.equal(c2.diffs[0]!.path, "src/worker.ts");

	withTempDir("lazypi-child-session-diff-", (dir) => {
		const childJsonl = join(dir, "child.jsonl");
		const lines = [
			JSON.stringify({ type: "session", version: 3, id: "child-1", timestamp: "2026-12-30T01:00:00Z", cwd: dir }),
			JSON.stringify({ type: "message", id: "u1", timestamp: 1000, message: { role: "user", content: "edit file" } }),
			JSON.stringify({ type: "custom", id: "cd1", timestamp: 1100, customType: CHECKPOINT_DIFF_ENTRY_TYPE, data: { checkpointId: "c01", diffs: [{ path: "src/from-child.ts", status: "M", source: "checkpoint", added: 1, removed: 0, lines: [{ kind: "hunk", text: "@@ -1,0 +1,1 @@" }, { kind: "add", lineNo: 1, text: "+child change" }] }], capturedAt: 1100 } }),
		];
		writeFileSync(childJsonl, lines.join("\n") + "\n");
		const childDiffs = extractDiffsFromChildSessionFile(childJsonl, dir);
		assert.equal(childDiffs.length, 1);
		assert.equal(childDiffs[0]!.path, "src/from-child.ts");
	});
});

test("codemode child calls are extracted across live updates/reload and rendered as a tree in Transcript, Tools, and Raw", () => {
	const store = new CheckpointStore();
	const ckpt = store.onUserPrompt("Run batch tools");
	store.onToolStart("cm1", "codemode", { code: "await Promise.all([tools.read(...), tools.edit(...), tools.bash(...)])" });
	store.onToolUpdate("cm1", "codemode", {
		content: [],
		details: { calls: [{ id: "cm1/1", name: "read", args: JSON.stringify({ path: "src/a.ts" }), status: "running" }] },
	});
	assert.equal(ckpt.tools[0]!.children?.length, 1);
	assert.equal(ckpt.tools[0]!.children![0]!.status, "running");

	const finalDetails = {
		calls: [
			{ id: "cm1/1", name: "read", args: JSON.stringify({ path: "src/a.ts" }), status: "ok", durationMs: 42 },
			{ id: "cm1/2", name: "edit", args: '{"path":"src/b.ts","oldText":"...truncated', status: "ok", durationMs: 18 },
			{ id: "cm1/3", name: "bash", args: JSON.stringify({ command: "npm test" }), status: "error", durationMs: 127, error: "exit 1" },
		],
	};
	store.onToolEnd("cm1", "codemode", { content: [{ type: "text", text: "Script completed\nOutput:\nok" }], details: finalDetails }, false);
	store.onAgentEnd();
	assert.equal(ckpt.tools[0]!.children?.length, 3);
	assert.deepEqual(ckpt.tools[0]!.children!.map((c) => [c.name, c.target, c.status]), [
		["read", "src/a.ts", "ok"],
		["edit", "src/b.ts", "ok"],
		["bash", "npm test", "error"],
	]);

	const md = new TranscriptMarkdownRenderer();
	const cache = new TranscriptSectionCache();
	const trOut: TranscriptLine[] = [];
	cache.buildFullTranscriptLines(store.getAll(), ckpt.id, 90, md, trOut);
	const trPlain = stripAnsi(trOut.map((l) => l.line).join("\n"));
	assert.ok(trPlain.includes("3 calls · 1 err"));
	assert.ok(trPlain.includes("├─ read src/a.ts"));
	assert.ok(trPlain.includes("├─ edit src/b.ts"));
	assert.ok(trPlain.includes("└─ ✗ bash npm test"));

	store.toggleToolExpanded(ckpt.id, 0);
	const trExpOut: TranscriptLine[] = [];
	cache.buildFullTranscriptLines(store.getAll(), ckpt.id, 90, md, trExpOut);
	const trExpPlain = stripAnsi(trExpOut.map((l) => l.line).join("\n"));
	assert.ok(trExpPlain.includes("calls (3)") && trExpPlain.includes("├─ read src/a.ts") && trExpPlain.includes("└─ ✗ bash npm test"));

	const rawOut: TranscriptLine[] = [];
	cache.buildRawTranscriptLines(store.getAll(), ckpt.id, 90, md, rawOut);
	const rawPlain = stripAnsi(rawOut.map((l) => l.line).join("\n"));
	assert.ok(rawPlain.includes("calls (3):") && rawPlain.includes("├─") && rawPlain.includes("read src/a.ts"));

	const toolsOut: TranscriptLine[] = [];
	buildToolsLines(ckpt, 90, toolsOut);
	const toolsPlain = stripAnsi(toolsOut.map((l) => l.line).join("\n"));
	assert.ok(toolsPlain.includes("├─ read src/a.ts") && toolsPlain.includes("└─ ✗ bash npm test"));

	const reloaded = new CheckpointStore();
	reloaded.loadFromSessionEntries([
		{ type: "message", id: "u1", timestamp: 1000, message: { role: "user", content: "Run batch tools" } },
		{ type: "message", id: "a1", timestamp: 1001, message: { role: "assistant", content: [{ type: "toolCall", id: "cm1", name: "codemode", arguments: { code: "tools.read(...)" } }] } },
		{ type: "message", id: "r1", timestamp: 1002, message: { role: "toolResult", toolCallId: "cm1", toolName: "codemode", content: [{ type: "text", text: "ok" }], details: finalDetails } },
	]);
	assert.equal(reloaded.getLatest()!.tools[0]!.children?.length, 3);
});

test("nested tool_execution_* events under codemode do not duplicate as separate top-level tool calls or diffs", () => {
	const store = new CheckpointStore();
	const ckpt = store.onUserPrompt("Inspect and edit via codemode");
	store.onToolStart("cm-live", "codemode", { code: "Promise.all([...])" });
	store.onToolStart("cm-live/1", "read", { path: "src/a.ts" }, "cm-live");
	store.onToolStart("cm-live/2", "edit", { path: "src/b.ts", oldText: "a", newText: "b" }, "cm-live");
	store.onToolStart("cm-live/2/1", "bash", { command: "echo nested" }, "cm-live/2");
	assert.equal(ckpt.tools.length, 1);
	assert.equal(ckpt.tools[0]!.children?.length, 3);
	assert.equal(ckpt.timeline?.filter((e) => e.kind === "tool").length, 1);

	store.onToolUpdate("cm-live/1", "read", { content: [{ type: "text", text: "partial" }] }, "cm-live");
	store.onToolEnd("cm-live/1", "read", { content: [{ type: "text", text: "file body" }] }, false, "cm-live");
	store.onToolEnd("cm-live/2/1", "bash", { content: [{ type: "text", text: "nested" }] }, false, "cm-live/2");
	store.onToolEnd(
		"cm-live/2",
		"edit",
		{ content: [{ type: "text", text: "edited" }], details: { diff: "@@ -1,1 +1,1 @@\n-a\n+b" } },
		false,
		"cm-live",
	);
	assert.equal(ckpt.tools.length, 1);
	assert.equal(ckpt.diffs.length, 1);
	assert.equal(ckpt.diffs[0]!.added, 1);
	assert.equal(ckpt.diffs[0]!.removed, 1);

	store.onToolEnd(
		"cm-live",
		"codemode",
		{
			content: [{ type: "text", text: "Script completed\nOutput:\nok" }],
			details: {
				calls: [
					{ id: "cm-live/1", name: "read", args: '{"path":"src/a.ts"}', status: "ok", durationMs: 12 },
					{ id: "cm-live/2", name: "edit", args: '{"path":"src/b.ts","oldText":"a","newText":"b"}', status: "ok", durationMs: 25 },
				],
			},
		},
		false,
	);
	store.onAgentEnd();

	assert.equal(ckpt.tools.length, 1);
	assert.equal(ckpt.timeline?.filter((e) => e.kind === "tool").length, 1);
	assert.equal(ckpt.diffs.length, 1);
	assert.equal(ckpt.diffs[0]!.added, 1);
	assert.equal(ckpt.diffs[0]!.removed, 1);

	const md = new TranscriptMarkdownRenderer();
	const cache = new TranscriptSectionCache();
	const trOut: TranscriptLine[] = [];
	cache.buildFullTranscriptLines(store.getAll(), ckpt.id, 90, md, trOut);
	const trPlain = stripAnsi(trOut.map((l) => l.line).join("\n"));
	assert.equal((trPlain.match(/read src\/a\.ts/g) ?? []).length, 1);
	assert.equal((trPlain.match(/edit src\/b\.ts/g) ?? []).length, 1);
});
