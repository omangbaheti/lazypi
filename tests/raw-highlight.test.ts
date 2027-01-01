import assert from "node:assert/strict"; import test from "node:test"; import { renderBoxPane, sanitizeTerminalLine, stripForcedBg, wrapPlain } from "../extensions/lazypi/ansi.ts"; import { CheckpointStore } from "../extensions/lazypi/checkpoints.ts"; import { ExtensionsManager } from "../extensions/lazypi/extensions-manager.ts";
import { FuzzyCommandEngine } from "../extensions/lazypi/fuzzy-commands.ts"; import { TranscriptMarkdownRenderer } from "../extensions/lazypi/markdown.ts"; import { DEFAULT_TOOL_OUTPUT_BG, highlightRawToolArgs, highlightRawToolOutput } from "../extensions/lazypi/raw-highlight.ts";
import { buildToolsLines, TranscriptSectionCache, type TranscriptLine } from "../extensions/lazypi/transcript-renderer.ts"; import type { Checkpoint, ToolCallRecord } from "../extensions/lazypi/types.ts"; import { LazyPiWorkspaceView } from "../extensions/lazypi/workspace-view.ts";
import { noopCallbacks, stripAnsi } from "./test-helpers.ts";

function makeTool(overrides: Partial<ToolCallRecord>): ToolCallRecord {
	return { id: "t1", name: "bash", target: "echo hi", status: "ok", summary: "done", output: "", startedAt: Date.now(), expanded: false, ...overrides };
}

test("highlightRawToolArgs emits terminal-native ANSI colors for JSON keys, strings, numbers, and booleans", () => {
	const json = JSON.stringify({ path: "src/app.ts", limit: 25, active: true, empty: null }, null, 2); const joined = highlightRawToolArgs(json).join("\n");
	assert.ok(joined.includes("\x1b["), "expected ANSI color codes in JSON args"); assert.equal(joined.includes("\x1b[48;2;"), false, "must not emit forced RGB backgrounds"); assert.equal(stripAnsi(joined), json, "visible text must match input JSON verbatim");
});

test("highlightRawToolOutput syntax-highlights code, unified diffs, JSON, terminal diagnostics, and preserves existing ANSI", () => {
	const code = 'export const count = 42;\n// note\nconst label = "ok";'; const codeLines = highlightRawToolOutput(makeTool({ name: "read", target: "src/index.ts", args: { path: "src/index.ts" } }), code);
	assert.ok(codeLines.some((l) => l.includes("\x1b[")), "code output should have ANSI colors"); assert.equal(stripAnsi(codeLines.join("\n")), code); const diffLines = highlightRawToolOutput(makeTool({ name: "edit", target: "src/index.ts", args: { path: "src/index.ts" } }), "@@ -1,2 +1,2 @@\n-const a = 1;\n+const a = 2;");
	assert.ok(diffLines[0]!.includes("\x1b[36m"), "hunk header should be cyan"); assert.ok(diffLines[1]!.includes("\x1b[31m"), "deleted line should be red");
	assert.ok(diffLines[2]!.includes("\x1b[32m"), "added line should be green"); const ansiLines = highlightRawToolOutput(makeTool({ name: "bash" }), "\x1b[48;2;10;20;30m\x1b[32mPASS\x1b[0m suite");
	assert.ok(ansiLines[0]!.includes("\x1b[32m"), "existing foreground ANSI must be preserved"); assert.equal(ansiLines[0]!.includes("\x1b[48;2;"), false, "forced RGB background must be stripped"); const termLines = highlightRawToolOutput(makeTool({ name: "bash" }), "=== TEST ===\nsrc/foo.ts:12:4: boom\nError: failed\n✓ passed");
	assert.ok(termLines[0]!.includes("\x1b[36m"), "banner should be cyan"); assert.ok(termLines[1]!.includes("\x1b[36m") && termLines[1]!.includes("\x1b[33m"), "file:line should be colored"); assert.ok(termLines[2]!.includes("\x1b[31m"), "Error line should be red"); assert.ok(termLines[3]!.includes("\x1b[32m"), "pass line should be green");
});

test("highlightRawToolOutput consistently highlights codemode sections, bash file reads, truncated JSON, and mixed-ANSI source files", () => {
	const codemodeOut = [
		"Script completed",
		"Wall time 0.1 seconds",
		"Output:",
		"",
		"==> text 1/3 <==",
		"ansi.ts:",
		"export const RESET = \"\\x1b[0m\";",
		"export function paint(x: string) { return x; }",
		"==> text 2/3 <==",
		'{"ok": true, "count": 3}',
		"==> text 3/3 <==",
		"@@ -1,1 +1,1 @@",
		"-oldLine",
		"+newLine",
	].join("\n");
	const cmLines = highlightRawToolOutput(makeTool({ name: "codemode", args: { code: "text(1)" } }), codemodeOut); assert.ok((cmLines.find((l) => stripAnsi(l).includes("export function paint")) ?? "").includes("\x1b["), "codemode labeled TS section must be syntax-highlighted");
	assert.ok((cmLines.find((l) => stripAnsi(l).includes('"count": 3')) ?? "").includes("\x1b["), "codemode JSON section must be syntax-highlighted"); assert.ok((cmLines.find((l) => stripAnsi(l) === "+newLine") ?? "").includes("\x1b[32m"), "codemode diff section must be diff-highlighted");
	const truncJson = '{\n  "name": "lazypi",\n  "version": "0.1.0",\n[50 more lines in file. Use offset=5 to continue.]'; const tjLines = highlightRawToolOutput(makeTool({ name: "read", args: { path: "package.json" } }), truncJson); assert.ok(tjLines[1]!.includes("\x1b["), "truncated JSON keys/values should still be highlighted");
	const mixedLines = highlightRawToolOutput(
		makeTool({ name: "read", args: { path: "src/colors.ts" } }),
		['const RED = "\x1b[31m";', "export function hello(name: string): string {", "  const count = 42;", "  return name;", "}"].join("\n"),
	);
	assert.ok(mixedLines[1]!.includes("\x1b["), "TypeScript line after literal ANSI string must still be highlighted"); assert.ok(mixedLines[2]!.includes("\x1b["), "Numeric/const line must still be highlighted");
	const bashLines = highlightRawToolOutput(
		makeTool({ name: "bash", args: { command: "node -e ..." } }),
		["// check state", "const x = foo.bar();", "view.render(120);", "assert.equal(x, 1);", "return () => x;"].join("\n"),
	);
	assert.ok(bashLines[1]!.includes("\x1b["), "content-sniffed TS/JS snippet in bash output should be highlighted");
});

test("CRLF, bare CR, non-SGR escapes, and compound RGB backgrounds are sanitized cleanly", () => {
	assert.deepEqual(wrapPlain("line1\r\nline2\r\n", 40), ["line1", "line2", ""]); assert.equal(stripForcedBg("\x1b[1;32;48;2;10;20;30mOK\x1b[0m"), "\x1b[1;32mOK\x1b[0m"); assert.equal(stripForcedBg("\x1b[48:2:0:10:20:30;33mHI\x1b[0m"), "\x1b[33mHI\x1b[0m"); assert.equal(stripForcedBg("\x1b[40;32mBG16\x1b[0m"), "\x1b[32mBG16\x1b[0m"); assert.equal(stripForcedBg("\x1b[38;2;45;105;200;48;2;30;30;40mRGB\x1b[0m"), "\x1b[38;2;45;105;200mRGB\x1b[0m"); assert.equal(stripForcedBg("\x1b[38;5;42mFG256\x1b[0m"), "\x1b[38;5;42mFG256\x1b[0m");
	const outLines = highlightRawToolOutput(makeTool({ name: "bash", target: "curl" }), "10%\r50%\r\x1b[32m100%\x1b[0m\x1b[2J\x1b]0;title\x07\r\nnext\r\n");
	assert.equal(outLines[0]?.includes("\r"), false); assert.equal(outLines[0]?.includes("\x1b[2J"), false); assert.equal(outLines[0]?.includes("\x1b]0;"), false); assert.equal(stripAnsi(outLines[0] ?? ""), "100%"); assert.equal(stripAnsi(outLines[1] ?? ""), "next");
	assert.equal(sanitizeTerminalLine("abc\x1b[2J\x1b_pi:c\x07\x1b[33mdef\r"), "abc\x1b_pi:c\x07\x1b[33mdef"); const box = renderBoxPane({ title: "Test", width: 20, height: 3, focused: false, lines: ["hello\rworld"] }); assert.equal(box.join("\n").includes("\r"), false);
});

test("Raw tab preserves chronological timeline (initial 429 error stays above later tool calls, not stuck at bottom)", () => {
	const store = new CheckpointStore(); store.onUserPrompt("investigate terminal rendering"); store.onAssistantStart(); store.onAssistantEnd([], undefined, { stopReason: "error", errorMessage: '429: {"type":"server_error","message":"The inference service is overloaded."}' }); store.onAssistantStart();
	store.onAssistantUpdate([{ type: "thinking", thinking: "Scanning repo files" }]); store.onToolStart("tc1", "bash", { command: "ls -la" }); store.onToolEnd("tc1", "bash", { content: [{ type: "text", text: "README.md" }] }, false); store.onToolStart("tc2", "bash", { command: "sleep 10" }); store.onAssistantStart();
	store.onAssistantUpdate([{ type: "text", text: "All done scanning." }]); store.onAssistantEnd([{ type: "text", text: "All done scanning." }]); store.onAgentEnd(); const ckpt = store.getLatest()!;
	assert.equal(ckpt.tools[1]?.status, "cancelled", "orphaned running tool should become cancelled on agent_end"); assert.equal(ckpt.tools[1]?.summary, "interrupted");
	const view = new LazyPiWorkspaceView({
		tui: { requestRender() {}, terminal: { columns: 120, rows: 60 } } as any,
		checkpoints: store,
		extensions: { getSkills: () => [], getPlugins: () => [], getMcpServers: () => [], getPendingChangeCount: () => 0, getCounts: () => ({ enabledSkills: 0, modelDisabledSkills: 0, totalSkills: 0, enabledPlugins: 0, totalPlugins: 0, enabledMcp: 0, totalMcp: 0 }) } as any,
		fuzzy: new FuzzyCommandEngine({ getCommands: () => [], getModels: () => [], getCheckpoints: () => store.getAll() }),
		callbacks: { ...noopCallbacks(), getSessionMeta: () => ({ cwd: "/tmp/proj", cwdLabel: "~/proj", modelLabel: "gemini-4-neon", thinkingLevel: "high", contextLabel: "ctx 12%", costLabel: "$0.01", streaming: false, git: { branch: "main", dirty: false, added: 0, removed: 0, modifiedFiles: 0, diffs: [] } }) },
	} as any);
	try {
		view.handleInput("4"); view.handleInput("r"); view.handleInput("g"); const screen = stripAnsi(view.render(120).join("\n")); const errIdx = screen.indexOf("429:");
		const toolIdx = screen.indexOf("ls -la"); const finalIdx = screen.indexOf("All done scanning."); assert.ok(errIdx >= 0, "Raw tab should render 429 error"); assert.ok(toolIdx >= 0, "Raw tab should render bash tool call"); assert.ok(finalIdx >= 0, "Raw tab should render final assistant message");
		assert.ok(errIdx < toolIdx, "Initial 429 error must appear BEFORE later tool calls, not stuck at bottom"); assert.ok(toolIdx < finalIdx, "Final assistant message must appear AFTER tool calls");
	} finally {
		view.dispose();
	}
});

test("LazyPiWorkspaceView Raw tab renders ANSI colors for tool args and outputs without forced RGB backgrounds", () => {
	const checkpoints = new CheckpointStore(); checkpoints.onUserPrompt("inspect app"); checkpoints.onToolStart("tc1", "read", { path: "src/app.ts", limit: 10 });
	checkpoints.onToolEnd("tc1", "read", { content: [{ type: "text", text: 'export const x = 42;\nconst s = "hello";' }] }, false); checkpoints.onToolStart("tc2", "edit", { path: "src/app.ts" }); checkpoints.onToolEnd("tc2", "edit", { content: [{ type: "text", text: "@@ -1,1 +1,1 @@\n-old\n+new" }] }, false);
	checkpoints.onAssistantEnd([{ type: "text", text: "Updated `app.ts`." }]);
	const view = new LazyPiWorkspaceView({
		tui: { requestRender() {}, terminal: { columns: 130, rows: 42 } } as any,
		checkpoints,
		extensions: new ExtensionsManager(
			{ getCommands: () => [], getAllTools: () => [], getActiveTools: () => [], setActiveTools: () => {} } as any,
			{ version: 1, autoOpen: true, zenMode: false, extensionsCollapsed: false, extensionsTab: "skills", disabledSkills: [], disabledPlugins: [] } as any,
			() => {},
		),
		fuzzy: new FuzzyCommandEngine({ getCommands: () => [], getModels: () => [], getCheckpoints: () => checkpoints.getAll() }),
		outputTab: "raw",
		callbacks: {
			...noopCallbacks(),
			onToggleExtCollapse() {},
			onExtensionsTabChange() {},
			onPinCheckpoint() {},
			onRefreshAll() {},
			onReloadSession() {},
			onAbortStreaming() {},
			getSessionMeta: () => ({ cwd: process.cwd(), cwdLabel: "~/repo", modelLabel: "gemini-4-neon", thinkingLevel: "medium", contextLabel: "ctx 10%", costLabel: "$0.01", streaming: false, git: { branch: "main", dirty: false, added: 0, removed: 0, modifiedFiles: 0 } }),
		},
	} as any);
	try {
		const frame = view.render(130).join("\n"); assert.ok(frame.includes(DEFAULT_TOOL_OUTPUT_BG), "Raw tab tool outputs should have blue highlight tint"); assert.equal(frame.split(DEFAULT_TOOL_OUTPUT_BG).join("").includes("\x1b[48;2;"), false, "no unintended forced RGB backgrounds in Raw tab");
		assert.ok(frame.includes('\x1b[36m"path"') || frame.includes("\x1b[32m"), "JSON args should be ANSI colored"); assert.ok(frame.includes("\x1b[35mexport"), "read tool code output should be ANSI colored"); assert.ok(frame.includes("\x1b[31m-old") && frame.includes("\x1b[32m+new"), "edit diff output should be ANSI colored");
	} finally {
		view.dispose();
	}
});

test("Raw tab aligns tool left separator with Thinking, Transcript spaces consecutive tool calls, and all tool outputs use blue highlight", () => {
	const ckpt: Checkpoint = {
		id: "c01",
		index: 1,
		title: "Inspect",
		userPrompt: "Check files",
		assistantText: "Done checking.",
		thinkingText: "Checking two files first",
		createdAt: Date.now(),
		streaming: false,
		pinned: false,
		explicitTitle: false,
		timeline: [
			{ kind: "thinking", text: "Checking two files first" },
			{ kind: "tool", toolId: "t1" },
			{ kind: "tool", toolId: "t2" },
			{ kind: "assistant", text: "Done checking." },
		],
		tools: [
			{ id: "t1", name: "read", target: "a.ts", args: { path: "a.ts" }, status: "ok", summary: "ok", output: "export const a = 1;", expanded: false },
			{ id: "t2", name: "bash", target: "echo hi", args: { command: "echo hi" }, status: "ok", summary: "ok", output: "hello-from-bash", expanded: true },
		],
		diffs: [],
	};
	const cache = new TranscriptSectionCache(); const md = new TranscriptMarkdownRenderer(); const rawOut: TranscriptLine[] = []; cache.buildRawTranscriptLines([ckpt], "c01", 80, md, rawOut); const rawPlain = rawOut.map((l) => stripAnsi(l.line));
	for (const needle of ["Checking two files first", "args:", "output:", "export const a = 1;"]) {
		assert.equal(rawPlain.find((l) => l.includes(needle))!.indexOf("│"), 2, needle);
	}
	assert.equal(rawOut.find((l) => stripAnsi(l.line).includes("Checking two files first"))!.line.includes(DEFAULT_TOOL_OUTPUT_BG), false); assert.equal(rawOut.find((l) => stripAnsi(l.line).includes("export const a = 1;"))!.line.includes(DEFAULT_TOOL_OUTPUT_BG), true); const trOut: TranscriptLine[] = [];
	cache.buildFullTranscriptLines([ckpt], "c01", 80, md, trOut); const trPlain = trOut.map((l) => stripAnsi(l.line)); const t1Row = trPlain.findIndex((l) => l.includes("read") && l.includes("a.ts")); const t2Row = trPlain.findIndex((l) => l.includes("bash") && l.includes("echo hi"));
	assert.ok(t1Row >= 0 && t2Row > t1Row + 1, "consecutive tool calls in Transcript should have a blank spacer line between them"); assert.equal(trPlain[t1Row + 1]!.trim(), ""); assert.equal(trOut.find((l) => stripAnsi(l.line).includes("echo hi") && l.toolIndex === 1 && !l.toolToggleRow)!.line.includes(DEFAULT_TOOL_OUTPUT_BG), false);
	assert.equal(trOut.find((l) => stripAnsi(l.line).includes("hello-from-bash") && l.toolIndex === 1 && !l.toolToggleRow)!.line.includes(DEFAULT_TOOL_OUTPUT_BG), true); const toolsOut: TranscriptLine[] = []; buildToolsLines(ckpt, 80, toolsOut);
	assert.equal(toolsOut.find((l) => stripAnsi(l.line).includes("export const a = 1;"))!.line.includes(DEFAULT_TOOL_OUTPUT_BG), true);
});

test("TranscriptSectionCache reuses zero-copy Raw lines across checkpoint selection changes and Transcript/Raw switches", () => {
	const store = new CheckpointStore();
	store.onUserPrompt("First turn");
	store.onToolStart("t1", "bash", { command: "echo one" });
	store.onToolEnd("t1", "bash", { content: [{ type: "text", text: "line-one" }] }, false);
	store.onAssistantEnd([{ type: "text", text: "Reply 1" }]);
	store.onAgentEnd();
	store.onUserPrompt("Second turn");
	store.onAssistantEnd([{ type: "text", text: "Reply 2" }]);
	store.onAgentEnd();

	const ckpts = store.getAll();
	const cache = new TranscriptSectionCache();
	const md = new TranscriptMarkdownRenderer();
	const v1 = cache.getRawTranscriptView(ckpts, "c01", 80, md);
	const v2 = cache.getRawTranscriptView(ckpts, "c02", 80, md);
	assert.equal(v1.lines, v2.lines);
	const compact = cache.getFullTranscriptView(ckpts, "c02", 80, md);
	assert.notEqual(compact.lines, v1.lines);
	const v3 = cache.getRawTranscriptView(ckpts, "c02", 80, md);
	assert.equal(v3.lines, v1.lines);
});
