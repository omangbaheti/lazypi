import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { CheckpointStore, firstNonEmptyLine, lastNonEmptyLine, parseUnifiedDiff } from "../extensions/lazypi/checkpoints.ts";
import { readGitSummary } from "../extensions/lazypi/git.ts";
import { TranscriptMarkdownRenderer } from "../extensions/lazypi/markdown.ts";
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
