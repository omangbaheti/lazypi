import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { CheckpointStore, describeToolTarget, firstNonEmptyLine, lastNonEmptyLine, parseUnifiedDiff } from "../extensions/lazypi/checkpoints.ts";
import { readGitSummary } from "../extensions/lazypi/git.ts";
import { TranscriptMarkdownRenderer } from "../extensions/lazypi/markdown.ts";
import { highlightRawToolArgsCapped, highlightRawToolOutputCapped } from "../extensions/lazypi/raw-highlight.ts";
import { listWorkspaceThreadTree } from "../extensions/lazypi/threads.ts";
import { TranscriptSectionCache, type TranscriptLine } from "../extensions/lazypi/transcript-renderer.ts";
import { getSupiConfigPath, readSupiSkillStates, writeSupiSkillStatesBatch } from "../extensions/lazypi/supi-skills-store.ts";
import { cleanupDir, makeGitRepo, stripAnsi, withTempDir } from "./test-helpers.ts";

test("TranscriptMarkdownRenderer avoids middle-edit cache collisions and keeps completed LRU separate from streaming", () => {
	const renderer = new TranscriptMarkdownRenderer();
	const prefix = "A".repeat(80);
	const suffix = "Z".repeat(80);
	const doc1 = `${prefix}\n\nMIDDLE_ALPHA_123\n\n${suffix}`;
	const doc2 = `${prefix}\n\nMIDDLE_OMEGA_987\n\n${suffix}`;
	assert.equal(doc1.length, doc2.length);
	const out1 = renderer.render(doc1, 80, 2, false);
	const out2 = renderer.render(doc2, 80, 2, false);
	assert.ok(stripAnsi(out1.join("\n")).includes("MIDDLE_ALPHA_123"));
	assert.ok(stripAnsi(out2.join("\n")).includes("MIDDLE_OMEGA_987"));
	assert.notEqual(out1, out2);
	for (let i = 0; i < 120; i++) renderer.render(`Streaming chunk ${i} ${"x".repeat(i)}`, 80, 2, true);
	assert.equal(renderer.render(doc1, 80, 2, false), out1);
});

test("writeSupiSkillStatesBatch persists multiple skills atomically while preserving other sections", () =>
	withTempDir("lazypi-batch-", (root) => {
		const agentDir = join(root, "agent");
		const cwd = join(root, "repo");
		mkdirSync(join(cwd, ".pi", "supi"), { recursive: true });
		const projPath = getSupiConfigPath("project", { cwd, agentDir });
		writeFileSync(projPath, JSON.stringify({ customSection: { keep: 42 } }, null, 2));
		assert.equal(writeSupiSkillStatesBatch([["skill-a", "enabled"], ["skill-b", "model-disabled"], ["skill-c", "disabled"]], "project", { cwd, agentDir }), true);
		assert.deepEqual(JSON.parse(readFileSync(projPath, "utf8")).customSection, { keep: 42 });
		const loaded = readSupiSkillStates("project", { cwd, agentDir });
		assert.deepEqual([loaded.get("skill-a"), loaded.get("skill-b"), loaded.get("skill-c")], ["enabled", "model-disabled", "disabled"]);
	}));

test("readGitSummary handles large (>128KB) untracked files with bounded read", async () => {
	const dir = makeGitRepo({ "README.md": "# hi\n" });
	try {
		writeFileSync(join(dir, "huge.log"), `${"0123456789abcdef".repeat(4)}\n`.repeat(4000));
		const huge = (await readGitSummary(dir)).diffs?.find((d) => d.path === "huge.log");
		assert.ok(huge && huge.status === "?" && huge.lines.some((l) => l.text.includes("exceeds 128KB preview")));
	} finally {
		cleanupDir(dir);
	}
});

test("firstNonEmptyLine, lastNonEmptyLine, parseUnifiedDiff cap, and collectSessionDiffPaths work accurately", () => {
	assert.deepEqual([firstNonEmptyLine("\n  \n  hello world  \nsecond"), firstNonEmptyLine("   \n\t\n")], ["hello world", undefined]);
	assert.deepEqual([lastNonEmptyLine("first\n  final line  \n\n  "), lastNonEmptyLine("")], ["final line", undefined]);
	const parsed = parseUnifiedDiff("big.ts", ["@@ -1,1 +1,500 @@", ...Array.from({ length: 500 }, (_, i) => `+line ${i}`)].join("\n"));
	assert.ok(parsed.added === 500 && parsed.lines.length <= 401 && parsed.lines.at(-1)?.text.includes("more diff lines"));

	const store = new CheckpointStore();
	store.onUserPrompt("Edit files");
	for (const [id, p, o, n] of [["t1", "src/a.ts", "1", "2"], ["t2", "./src/a.ts", "2", "3"], ["t3", "src/b.ts", "x", "y"]] as const) {
		store.onToolStart(id, "edit", { path: p, oldText: o, newText: n });
		store.onToolEnd(id, "edit", { content: [{ type: "text", text: "ok" }] }, false);
	}
	store.onAgentEnd();
	const paths = new Set<string>();
	store.collectSessionDiffPaths(undefined, paths);
	assert.deepEqual([paths.size, store.getSessionDiffs().length], [2, 2]);
});

test("CheckpointStore version/revision monotonicity, describeToolTarget truncation, and capped raw highlight work correctly", () => {
	const store = new CheckpointStore();
	const r0 = store.getRevision();
	const ckpt = store.onUserPrompt("Run tools");
	const r1 = store.getRevision();
	assert.ok(r1 > r0 && typeof ckpt.version === "number" && ckpt.version > 0);
	const v1 = ckpt.version!;
	store.onToolStart("t1", "codemode", { code: `const a = 1;\n${"x".repeat(5000)}` });
	assert.ok(ckpt.version! > v1 && typeof ckpt.tools[0]!.version === "number");
	const target = describeToolTarget("codemode", { code: `  hello   world  \n${"z".repeat(4000)}` });
	assert.ok(target.trim().startsWith("hello world") && target.length <= 72);
	const bigOut = Array.from({ length: 200 }, (_, i) => `export const v${i} = ${i};`).join("\n");
	store.onToolEnd("t1", "codemode", { content: [{ type: "text", text: bigOut }] }, false);
	const capped = highlightRawToolOutputCapped(ckpt.tools[0]!, bigOut, 10);
	assert.equal(capped.lines.length, 10);
	assert.equal(capped.omittedRawLines, 190);
	const bigArgs = JSON.stringify(Object.fromEntries(Array.from({ length: 80 }, (_, i) => [`k${i}`, i])), null, 2);
	const cappedArgs = highlightRawToolArgsCapped(bigArgs, 12);
	assert.equal(cappedArgs.lines.length, 12);
	assert.ok(cappedArgs.omittedRawLines > 50);
});

test("TranscriptMarkdownRenderer block-split streaming renders code fences cleanly and TranscriptSectionCache updates on version bumps", () => {
	const md = new TranscriptMarkdownRenderer();
	const completedDoc = "Completed doc stay cached";
	const completedOut = md.render(completedDoc, 80, 2, false);
	const longCode = Array.from({ length: 50 }, (_, i) => `const n${i} = ${i};`).join("\n");
	const streamingDoc = `# Intro\n\n${"Paragraph body text for streaming test. ".repeat(15)}\n\n\`\`\`ts\n${longCode}`;
	const streamed = md.render(streamingDoc, 80, 2, true);
	assert.ok(stripAnsi(streamed.join("\n")).includes("const n49 = 49;"));
	assert.equal(md.render(completedDoc, 80, 2, false), completedOut);

	const store = new CheckpointStore();
	const cache = new TranscriptSectionCache();
	store.onUserPrompt("First turn");
	store.onAssistantEnd([{ type: "text", text: "First reply" }]);
	store.onAgentEnd();
	store.onUserPrompt("Second turn");
	store.onAssistantStart([{ type: "text", text: "Streaming alpha" }]);
	const out1: TranscriptLine[] = [];
	cache.buildFullTranscriptLines(store.getAll(), store.getLatest()!.id, 80, md, out1);
	assert.ok(stripAnsi(out1.map((l) => l.line).join("\n")).includes("Streaming alpha"));
	store.onAssistantUpdate([{ type: "text", text: "Streaming alpha beta" }], { type: "text_delta", delta: " beta" });
	const out2: TranscriptLine[] = [];
	cache.buildFullTranscriptLines(store.getAll(), store.getLatest()!.id, 80, md, out2);
	assert.ok(stripAnsi(out2.map((l) => l.line).join("\n")).includes("Streaming alpha beta"));
});

test("listWorkspaceThreadTree currentProjectOnly reuses cached cross-project sessions and synthesizes currentSessionFile from branch entries", async () =>
	withTempDir("lazypi-thr-opt-", async (root) => {
		const agentDir = join(root, "agent");
		const projADir = join(agentDir, "sessions", "--proj-a--");
		const projBDir = join(agentDir, "sessions", "--proj-b--");
		mkdirSync(projADir, { recursive: true });
		mkdirSync(projBDir, { recursive: true });
		const cwdA = join(root, "proj-a");
		const cwdB = join(root, "proj-b");
		mkdirSync(cwdA, { recursive: true });
		mkdirSync(cwdB, { recursive: true });
		const sessA = join(projADir, "2026-01-01T00-00-00-000Z_aaa.jsonl");
		const sessB = join(projBDir, "2026-01-01T00-00-00-000Z_bbb.jsonl");
		writeFileSync(sessA, `${JSON.stringify({ type: "session", version: 3, id: "aaa", timestamp: "2026-01-01T00:00:00.000Z", cwd: cwdA })}\n`);
		writeFileSync(sessB, `${JSON.stringify({ type: "session", version: 3, id: "bbb", timestamp: "2026-01-01T00:00:00.000Z", cwd: cwdB })}\n${JSON.stringify({ type: "message", id: "m1", timestamp: "2026-01-01T00:01:00.000Z", message: { role: "user", content: "Other project prompt" } })}\n`);
		const branchEntries = [{ type: "message", id: "m2", timestamp: "2026-01-01T00:02:00.000Z", message: { role: "user", content: "Live active prompt" } }];
		const full = await listWorkspaceThreadTree({ cwd: cwdA, sessionDir: projADir, agentDir, currentSessionFile: sessA, currentSessionId: "aaa", currentBranchEntries: branchEntries, deferIndexPersist: true });
		assert.ok(full.some((n) => n.sessionPath.endsWith("aaa.jsonl") && n.messageCount === 1));
		assert.ok(full.some((n) => n.sessionPath.endsWith("bbb.jsonl")));
		const fast = await listWorkspaceThreadTree({ cwd: cwdA, sessionDir: projADir, agentDir, currentSessionFile: sessA, currentSessionId: "aaa", currentBranchEntries: [...branchEntries, { type: "message", id: "m3", timestamp: "2026-01-01T00:03:00.000Z", message: { role: "assistant", content: "reply" } }], deferIndexPersist: true, currentProjectOnly: true });
		assert.ok(fast.some((n) => n.sessionPath.endsWith("aaa.jsonl") && n.messageCount === 2));
		assert.ok(fast.some((n) => n.sessionPath.endsWith("bbb.jsonl")));
	}));
