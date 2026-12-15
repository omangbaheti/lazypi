import assert from "node:assert/strict";
import test from "node:test";
const stripAnsi = (s: string) => s.replace(/\x1b\[[0-9;]*m/g, "");
import { CheckpointStore } from "../extensions/lazypi/checkpoints.ts";
import { ExtensionsManager } from "../extensions/lazypi/extensions-manager.ts";
import { FuzzyCommandEngine } from "../extensions/lazypi/fuzzy-commands.ts";
import {
	highlightRawToolArgs,
	highlightRawToolOutput,
} from "../extensions/lazypi/raw-highlight.ts";
import type { ToolCallRecord } from "../extensions/lazypi/types.ts";
import { LazyPiWorkspaceView } from "../extensions/lazypi/workspace-view.ts";

function makeTool(overrides: Partial<ToolCallRecord>): ToolCallRecord {
	return {
		id: "t1",
		name: "bash",
		target: "echo hi",
		status: "ok",
		summary: "done",
		output: "",
		startedAt: Date.now(),
		expanded: false,
		...overrides,
	};
}

test("highlightRawToolArgs emits terminal-native ANSI colors for JSON keys, strings, numbers, and booleans", () => {
	const json = JSON.stringify({ path: "src/app.ts", limit: 25, active: true, empty: null }, null, 2);
	const lines = highlightRawToolArgs(json);
	const joined = lines.join("\n");
	assert.ok(joined.includes("\x1b["), "expected ANSI color codes in JSON args");
	assert.equal(joined.includes("\x1b[48;2;"), false, "must not emit forced RGB backgrounds");
	assert.equal(stripAnsi(joined), json, "visible text must match input JSON verbatim");
});

test("highlightRawToolOutput syntax-highlights code, unified diffs, JSON, terminal diagnostics, and preserves existing ANSI", () => {
	// 1. Code from read tool
	const codeLines = highlightRawToolOutput(
		makeTool({ name: "read", target: "src/index.ts", args: { path: "src/index.ts" } }),
		'export const count = 42;\n// note\nconst label = "ok";',
	);
	assert.ok(codeLines.some((l) => l.includes("\x1b[")), "code output should have ANSI colors");
	assert.equal(stripAnsi(codeLines.join("\n")), 'export const count = 42;\n// note\nconst label = "ok";');

	// 2. Unified diff from edit tool
	const diffLines = highlightRawToolOutput(
		makeTool({ name: "edit", target: "src/index.ts", args: { path: "src/index.ts" } }),
		"@@ -1,2 +1,2 @@\n-const a = 1;\n+const a = 2;",
	);
	assert.ok(diffLines[0]!.includes("\x1b[36m"), "hunk header should be cyan");
	assert.ok(diffLines[1]!.includes("\x1b[31m"), "deleted line should be red");
	assert.ok(diffLines[2]!.includes("\x1b[32m"), "added line should be green");

	// 3. Preserves existing ANSI while stripping forced RGB backgrounds
	const ansiLines = highlightRawToolOutput(
		makeTool({ name: "bash" }),
		"\x1b[48;2;10;20;30m\x1b[32mPASS\x1b[0m suite",
	);
	assert.ok(ansiLines[0]!.includes("\x1b[32m"), "existing foreground ANSI must be preserved");
	assert.equal(ansiLines[0]!.includes("\x1b[48;2;"), false, "forced RGB background must be stripped");

	// 4. Generic terminal diagnostics
	const termLines = highlightRawToolOutput(
		makeTool({ name: "bash" }),
		"=== TEST ===\nsrc/foo.ts:12:4: boom\nError: failed\n✓ passed",
	);
	assert.ok(termLines[0]!.includes("\x1b[36m"), "banner should be cyan");
	assert.ok(termLines[1]!.includes("\x1b[36m") && termLines[1]!.includes("\x1b[33m"), "file:line should be colored");
	assert.ok(termLines[2]!.includes("\x1b[31m"), "Error line should be red");
	assert.ok(termLines[3]!.includes("\x1b[32m"), "pass line should be green");
});

test("highlightRawToolOutput consistently highlights codemode sections, bash file reads, truncated JSON, and mixed-ANSI source files", () => {
	// 1. Codemode multi-section output with JSON + labeled TypeScript + diff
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
		"{\"ok\": true, \"count\": 3}",
		"==> text 3/3 <==",
		"@@ -1,1 +1,1 @@",
		"-oldLine",
		"+newLine",
	].join("\n");
	const cmLines = highlightRawToolOutput(makeTool({ name: "codemode", args: { code: "text(1)" } }), codemodeOut);
	const tsLine = cmLines.find((l) => stripAnsi(l).includes("export function paint")) ?? "";
	const jsonLine = cmLines.find((l) => stripAnsi(l).includes('"count": 3')) ?? "";
	const addLine = cmLines.find((l) => stripAnsi(l) === "+newLine") ?? "";
	assert.ok(tsLine.includes("\x1b["), "codemode labeled TS section must be syntax-highlighted");
	assert.ok(jsonLine.includes("\x1b["), "codemode JSON section must be syntax-highlighted");
	assert.ok(addLine.includes("\x1b[32m"), "codemode diff section must be diff-highlighted");

	// 2. Truncated JSON read output with trailing [N more lines...] footer
	const truncJson = '{\n  "name": "lazypi",\n  "version": "0.1.0",\n[50 more lines in file. Use offset=5 to continue.]';
	const tjLines = highlightRawToolOutput(makeTool({ name: "read", args: { path: "package.json" } }), truncJson);
	assert.ok(tjLines[1]!.includes("\x1b["), "truncated JSON keys/values should still be highlighted");

	// 3. Source file containing a literal ANSI escape string must NOT disable syntax highlighting for the rest of the file
	const mixedSrc = [
		'const RED = "\x1b[31m";',
		"export function hello(name: string): string {",
		"  const count = 42;",
		"  return name;",
		"}",
	].join("\n");
	const mixedLines = highlightRawToolOutput(makeTool({ name: "read", args: { path: "src/colors.ts" } }), mixedSrc);
	assert.ok(mixedLines[1]!.includes("\x1b["), "TypeScript line after literal ANSI string must still be highlighted");
	assert.ok(mixedLines[2]!.includes("\x1b["), "Numeric/const line must still be highlighted");

	// 4. Bash reading a mid-file snippet with no args.path (content sniffing)
	const bashOut = [
		"// check state",
		"const x = foo.bar();",
		"view.render(120);",
		"assert.equal(x, 1);",
		"return () => x;",
	].join("\n");
	const bashLines = highlightRawToolOutput(makeTool({ name: "bash", args: { command: "node -e ..." } }), bashOut);
	assert.ok(bashLines[1]!.includes("\x1b["), "content-sniffed TS/JS snippet in bash output should be highlighted");
});

test("LazyPiWorkspaceView Raw tab renders ANSI colors for tool args and outputs without forced RGB backgrounds", () => {
	const checkpoints = new CheckpointStore();
	checkpoints.onUserPrompt("inspect app");
	checkpoints.onToolStart("tc1", "read", { path: "src/app.ts", limit: 10 });
	checkpoints.onToolEnd(
		"tc1",
		"read",
		{ content: [{ type: "text", text: 'export const x = 42;\nconst s = "hello";' }] },
		false,
	);
	checkpoints.onToolStart("tc2", "edit", { path: "src/app.ts" });
	checkpoints.onToolEnd(
		"tc2",
		"edit",
		{ content: [{ type: "text", text: "@@ -1,1 +1,1 @@\n-old\n+new" }] },
		false,
	);
	checkpoints.onAssistantEnd([{ type: "text", text: "Updated `app.ts`." }]);

	const view = new LazyPiWorkspaceView({
		tui: { requestRender() {}, terminal: { columns: 130, rows: 42 } } as any,
		checkpoints,
		extensions: new ExtensionsManager(
			{ getCommands: () => [], getAllTools: () => [], getActiveTools: () => [], setActiveTools: () => {} } as any,
			{
				version: 1,
				autoOpen: true,
				zenMode: false,
				extensionsCollapsed: false,
				extensionsTab: "skills",
				disabledSkills: [],
				disabledPlugins: [],
			},
			() => {},
		),
		fuzzy: new FuzzyCommandEngine({
			getCommands: () => [],
			getModels: () => [],
			getCheckpoints: () => checkpoints.getAll(),
		}),
		outputTab: "raw",
		callbacks: {
			onSubmitPrompt: () => {},
			onToggleZen: () => {},
			onToggleExtCollapse: () => {},
			onExtensionsTabChange: () => {},
			onPinCheckpoint: () => {},
			onRefreshAll: () => {},
			onReloadSession: () => {},
			onAbortStreaming: () => {},
			getSessionMeta: () => ({
				cwd: process.cwd(),
				cwdLabel: "~/repo",
				modelLabel: "gemini-4-neon",
				thinkingLevel: "medium",
				contextLabel: "ctx 10%",
				costLabel: "$0.01",
				streaming: false,
				git: { branch: "main", dirty: false, added: 0, removed: 0, modifiedFiles: 0 },
			}),
		},
	});

	const frame = view.render(130).join("\n");
	assert.equal(frame.includes("\x1b[48;2;"), false, "no forced RGB backgrounds in Raw tab");
	// JSON key & string colors in args
	assert.ok(frame.includes('\x1b[36m"path"') || frame.includes("\x1b[32m"), "JSON args should be ANSI colored");
	// Code & diff ANSI colors in output
	assert.ok(frame.includes("\x1b[35mexport"), "read tool code output should be ANSI colored");
	assert.ok(frame.includes("\x1b[31m-old") && frame.includes("\x1b[32m+new"), "edit diff output should be ANSI colored");
});
