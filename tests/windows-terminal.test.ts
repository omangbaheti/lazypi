import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { TUI } from "@earendil-works/pi-tui";
import { renderBoxPane, sanitizeTerminalLine, stripForcedBg, wrapPlain } from "../extensions/lazypi/ansi.ts";
import { CheckpointStore, parseUnifiedDiff } from "../extensions/lazypi/checkpoints.ts";
import { ExtensionsManager } from "../extensions/lazypi/extensions-manager.ts";
import { FuzzyCommandEngine } from "../extensions/lazypi/fuzzy-commands.ts";
import { parseMultiFileGitDiff } from "../extensions/lazypi/git.ts";
import { writeMcpServerPatch } from "../extensions/lazypi/mcp-store.ts";
import { loadLazyPiConfig } from "../extensions/lazypi/persistence.ts";
import {
	PromptInput,
	formatStreamingBadge,
	wrapPromptVisualLines,
} from "../extensions/lazypi/prompt-input.ts";
import { highlightRawToolOutput } from "../extensions/lazypi/raw-highlight.ts";
import { readSupiSkillStates, writeSupiSkillStatesBatch } from "../extensions/lazypi/supi-skills-store.ts";
import {
	ASCII_GLYPHS,
	UNICODE_GLYPHS,
	WT_SAFE_GLYPHS,
	getGlyphs,
	isWindowsTerminal,
	normalizeWslPath,
} from "../extensions/lazypi/terminal.ts";
import { wrapDiffLine } from "../extensions/lazypi/transcript-renderer.ts";
import type { ToolCallRecord } from "../extensions/lazypi/types.ts";
import { LazyPiWorkspaceView } from "../extensions/lazypi/workspace-view.ts";

const stripAnsi = (s: string) => s.replace(/\x1b\[[0-9;:]*m/g, "").replace(/\x1b_pi:c\x07/g, "");

function makeView(checkpoints: CheckpointStore, overrides?: Partial<ConstructorParameters<typeof LazyPiWorkspaceView>[0]["callbacks"]>) {
	let disableCalls = 0;
	const tui = {
		terminal: { rows: 32, columns: 100 },
		requestRender: () => {},
	} as unknown as TUI;
	const extensions = new ExtensionsManager(
		{
			getAllTools: () => [],
			getActiveTools: () => [],
			setActiveTools: () => {},
			getCommands: () => [],
			registerTool: () => {},
		} as never,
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
	);
	const fuzzy = new FuzzyCommandEngine({
		getCommands: () => [],
		getModels: () => [],
		getCheckpoints: () => checkpoints.getAll(),
	});
	const view = new LazyPiWorkspaceView({
		tui,
		checkpoints,
		extensions,
		fuzzy,
		initialZenMode: false,
		initialExtensionsCollapsed: false,
		initialExtensionsTab: "skills",
		callbacks: {
			onSubmitPrompt: () => {},
			onToggleZen: () => {},
			onDisableLazyPi: () => {
				disableCalls++;
			},
			onToggleExtensionsCollapsed: () => {},
			onSwitchExtensionsTab: () => {},
			onPinCheckpoint: () => {},
			onRefreshAll: () => {},
			onAbortStreaming: () => {},
			getSessionMeta: () => ({
				cwd: "/tmp/proj",
				cwdLabel: "~/proj",
				modelLabel: "gemini-4-neon",
				thinkingLevel: "high",
				contextLabel: "ctx 12%",
				costLabel: "$0.01",
				streaming: false,
				git: { branch: "main", dirtyFiles: 0, added: 0, removed: 0, files: [] },
			}),
			...overrides,
		},
	});
	return { view, getDisableCalls: () => disableCalls };
}

test("terminal detection selects WT-safe glyphs in Windows Terminal while keeping Kitty & Alacritty intact", () => {
	assert.equal(isWindowsTerminal({ WT_SESSION: "abc-123" }), true);
	assert.equal(isWindowsTerminal({ WT_PROFILE_ID: "{ef553133}" }), true);
	assert.equal(isWindowsTerminal({ WT_PROFILE_ID: "{ef553133}", KITTY_WINDOW_ID: "1" }), false);
	assert.equal(isWindowsTerminal({ WT_PROFILE_ID: "{ef553133}", ALACRITTY_WINDOW_ID: "42" }), false);
	assert.equal(isWindowsTerminal({ WT_SESSION: "abc", SSH_CONNECTION: "1 2 3 4" }), false);
	assert.equal(isWindowsTerminal({}), false);
	assert.equal(isWindowsTerminal({ LAZYPI_WT_COMPAT: "1" }), true);
	assert.equal(isWindowsTerminal({ WT_SESSION: "abc", LAZYPI_WT_COMPAT: "0" }), false);

	assert.deepEqual(getGlyphs({}), UNICODE_GLYPHS);
	assert.deepEqual(getGlyphs({ KITTY_WINDOW_ID: "1", WT_PROFILE_ID: "{x}" }), UNICODE_GLYPHS);
	assert.deepEqual(getGlyphs({ WT_SESSION: "abc" }), WT_SAFE_GLYPHS);
	assert.deepEqual(getGlyphs({ LAZYPI_GLYPHS: "ascii" }), ASCII_GLYPHS);

	const prevWt = process.env.WT_SESSION;
	try {
		process.env.WT_SESSION = "wt-test";
		const wtBadge = stripAnsi(formatStreamingBadge("thinking", 0));
		assert.ok(wtBadge.includes("■▫▫▫▫"), "WT thinking wave must use crisp ■/▫ glyphs");
		assert.equal(wtBadge.includes("▰"), false, "WT thinking wave must not emit blurry ▰");
		assert.equal(wtBadge.includes("▱"), false, "WT thinking wave must not emit blurry ▱");

		delete process.env.WT_SESSION;
		const kittyBadge = stripAnsi(formatStreamingBadge("thinking", 0));
		assert.ok(kittyBadge.includes("▰▱▱▱▱"), "Kitty/Alacritty thinking wave stays unchanged");
	} finally {
		if (prevWt === undefined) delete process.env.WT_SESSION;
		else process.env.WT_SESSION = prevWt;
	}
});

test("Raw tab preserves chronological timeline (initial 429 error stays above later tool calls, not stuck at bottom)", () => {
	const store = new CheckpointStore();
	store.onUserPrompt("investigate terminal rendering");
	// 1. First attempt fails with 429 before retry
	store.onAssistantStart();
	store.onAssistantEnd([], undefined, {
		stopReason: "error",
		errorMessage: '429: {"type":"server_error","message":"The inference service is overloaded."}',
	});
	// 2. Retry succeeds: thinking -> tool call -> final answer
	store.onAssistantStart();
	store.onAssistantUpdate([{ type: "thinking", thinking: "Scanning repo files" }]);
	store.onToolStart("tc1", "bash", { command: "ls -la" });
	store.onToolEnd("tc1", "bash", { content: [{ type: "text", text: "README.md" }] }, false);
	// Also simulate an orphaned running tool before agent end
	store.onToolStart("tc2", "bash", { command: "sleep 10" });
	store.onAssistantStart();
	store.onAssistantUpdate([{ type: "text", text: "All done scanning." }]);
	store.onAssistantEnd([{ type: "text", text: "All done scanning." }]);
	store.onAgentEnd();

	const ckpt = store.getLatest()!;
	assert.equal(ckpt.tools[1]?.status, "cancelled", "orphaned running tool should become cancelled on agent_end");
	assert.equal(ckpt.tools[1]?.summary, "interrupted");

	const { view } = makeView(store);
	(view as unknown as { tui: { terminal: { rows: number; columns: number } } }).tui.terminal.rows = 60;
	view.handleInput("4"); // focus [4] Output
	view.handleInput("r"); // switch to Raw tab
	view.handleInput("g"); // scroll [4] Output to top
	const screen = stripAnsi(view.render(120).join("\n"));

	const errIdx = screen.indexOf("429:");
	const toolIdx = screen.indexOf("ls -la");
	const finalIdx = screen.indexOf("All done scanning.");
	assert.ok(errIdx >= 0, "Raw tab should render 429 error");
	assert.ok(toolIdx >= 0, "Raw tab should render bash tool call");
	assert.ok(finalIdx >= 0, "Raw tab should render final assistant message");
	assert.ok(errIdx < toolIdx, "Initial 429 error must appear BEFORE later tool calls, not stuck at bottom");
	assert.ok(toolIdx < finalIdx, "Final assistant message must appear AFTER tool calls");
});

test("CRLF, bare CR, non-SGR escapes, and compound RGB backgrounds are sanitized cleanly", () => {
	// wrapPlain must not double lines on CRLF
	assert.deepEqual(wrapPlain("line1\r\nline2\r\n", 40), ["line1", "line2", ""]);

	// Diff parsing & wrapDiffLine must strip trailing \r
	const gitDiff = "diff --git a/a.ts b/a.ts\r\n@@ -1,1 +1,1 @@\r\n-old\r\n+new\r\n";
	const parsedGit = parseMultiFileGitDiff(gitDiff);
	assert.equal(parsedGit[0]?.lines.some((l) => l.text.includes("\r")), false);
	const parsedUni = parseUnifiedDiff("a.ts", "@@ -1,1 +1,1 @@\r\n-old\r\n+new\r\n");
	assert.equal(parsedUni.lines.some((l) => l.text.includes("\r")), false);
	const wrappedDiff = wrapDiffLine({ kind: "add", lineNo: 1, text: "+const x = 1;\r" }, 40);
	assert.equal(wrappedDiff[0]?.includes("\r"), false);

	// Compound SGR background stripping
	assert.equal(stripForcedBg("\x1b[1;32;48;2;10;20;30mOK\x1b[0m"), "\x1b[1;32mOK\x1b[0m");
	assert.equal(stripForcedBg("\x1b[48:2:0:10:20:30;33mHI\x1b[0m"), "\x1b[33mHI\x1b[0m");

	// Non-SGR escape & CR sanitization in raw tool output and renderBoxPane
	const tool: ToolCallRecord = {
		id: "t1",
		name: "bash",
		target: "curl",
		status: "ok",
		summary: "done",
		output: "",
		startedAt: 0,
		expanded: false,
	};
	const outLines = highlightRawToolOutput(
		tool,
		"10%\r50%\r\x1b[32m100%\x1b[0m\x1b[2J\x1b]0;title\x07\r\nnext\r\n",
	);
	assert.equal(outLines[0]?.includes("\r"), false);
	assert.equal(outLines[0]?.includes("\x1b[2J"), false);
	assert.equal(outLines[0]?.includes("\x1b]0;"), false);
	assert.equal(stripAnsi(outLines[0] ?? ""), "100%");
	assert.equal(stripAnsi(outLines[1] ?? ""), "next");

	assert.equal(sanitizeTerminalLine("abc\x1b[2J\x1b_pi:c\x07\x1b[33mdef\r"), "abc\x1b_pi:c\x07\x1b[33mdef");
	const box = renderBoxPane({ title: "Test", width: 20, height: 3, focused: false, lines: ["hello\rworld"] });
	assert.equal(box.join("\n").includes("\r"), false);
});

test("PromptInput supports ConPTY chunked bracketed paste, Ctrl+Enter follow-up, and surrogate-safe emoji editing", () => {
	const fuzzy = new FuzzyCommandEngine({
		getCommands: () => [],
		getModels: () => [],
		getCheckpoints: () => [],
	});
	const input = new PromptInput(fuzzy);

	// Multi-chunk bracketed paste with CRLF (typical ConPTY/WT split)
	assert.equal(input.handleInput("\x1b[200~first\r\n").action, "handled");
	assert.equal(input.handleInput("second\r\n").action, "handled");
	assert.equal(input.handleInput("third\x1b[201~").action, "handled");
	assert.equal(input.getText(), "first\nsecond\nthird");

	// Ctrl+Enter queues follow-up (non-reserved alternative to WT fullscreen Alt+Enter)
	const sub = input.handleInput("\x1b[13;5u");
	assert.equal(sub.action, "submit");
	if (sub.action === "submit") {
		assert.equal(sub.event.mode, "followUp");
		assert.equal(sub.event.text, "first\nsecond\nthird");
	}

	// Surrogate pair (emoji) navigation & backspace never split code units
	input.setText("hi 😀!");
	input.handleInput("\x1b[D"); // left over '!'
	input.handleInput("\x7f"); // backspace over '😀'
	assert.equal(input.getText(), "hi !");

	// Display-width wrapping for wide chars
	const wrapped = wrapPromptVisualLines("😀😀😀😀😀", 6);
	assert.ok(wrapped.length >= 2, "wide emoji line should wrap by display width, not code units");
});

test("Modals and filters accept bracketed paste, WT Ctrl+Backspace, Alt+L disable, and scrollable Help on short terminals", () => {
	const store = new CheckpointStore();
	store.onUserPrompt("alpha checkpoint");
	const { view, getDisableCalls } = makeView(store);

	// Quick-jump modal: bracketed paste + Ctrl+Backspace (\x08)
	view.handleInput("\x10"); // Ctrl+P
	view.handleInput("\x1b[200~alpha beta\r\n\x1b[201~");
	view.handleInput("\x08"); // WT Ctrl+Backspace deletes "beta"
	const qjScreen = stripAnsi(view.render(100).join("\n"));
	assert.ok(qjScreen.includes("alpha"), "quick-jump should retain first word after WT Ctrl+Backspace");
	assert.equal(qjScreen.includes("beta"), false, "WT Ctrl+Backspace should delete trailing word in modal");
	view.handleInput("\x1b"); // close quick-jump

	// Help modal on compact 24-row terminal scrolls to reveal bottom PROMPT section
	const shortTui = (view as unknown as { tui: { terminal: { rows: number; columns: number } } }).tui;
	shortTui.terminal.rows = 24;
	view.handleInput("?");
	const helpTop = stripAnsi(view.render(90).join("\n"));
	assert.ok(helpTop.includes("j/k scroll"), "short terminal help modal should show scroll hint");
	for (let i = 0; i < 20; i++) view.handleInput("j");
	const helpBottom = stripAnsi(view.render(90).join("\n"));
	assert.ok(helpBottom.includes("Prompt & Fuzzy Commands"), "scrolling help modal reveals Title Case bottom section");
	view.handleInput("?"); // close help

	// Alt+L disables LazyPi just like Q
	view.handleInput("\x1bl");
	assert.equal(getDisableCalls(), 1, "Alt+L should disable LazyPi overlay");
});

test("WSL path normalization, UTF-8 BOM config reading, and CRLF preservation in mcp.json", () => {
	assert.equal(normalizeWslPath("C:\\Users\\Omang\\repo", "linux"), "/mnt/c/Users/Omang/repo");
	assert.equal(normalizeWslPath("D:/Work/app", "linux"), "/mnt/d/Work/app");
	assert.equal(
		normalizeWslPath("\\\\wsl.localhost\\NixOS\\home\\nixos\\proj", "linux"),
		"/home/nixos/proj",
	);
	assert.equal(normalizeWslPath("/home/nixos/proj", "linux"), "/home/nixos/proj");

	const tmp = mkdtempSync(join(tmpdir(), "lazypi-wt-test-"));
	try {
		// 1. persistence.ts handles UTF-8 BOM
		const cfgPath = join(tmp, "lazypi.json");
		writeFileSync(cfgPath, "\uFEFF" + JSON.stringify({ zenMode: true }), "utf8");
		assert.equal(loadLazyPiConfig(cfgPath).zenMode, true);

		// 2. supi-skills-store.ts reads BOM config without wiping unrelated keys
		const supiDir = join(tmp, ".pi", "supi");
		writeSupiSkillStatesBatch([["skill-a", "enabled"]], "project", { cwd: tmp });
		const supiPath = join(supiDir, "config.json");
		const existing = JSON.parse(readFileSync(supiPath, "utf8")) as Record<string, unknown>;
		existing.customSection = { keepMe: true };
		writeFileSync(supiPath, "\uFEFF" + JSON.stringify(existing, null, 2), "utf8");
		const readBack = readSupiSkillStates("project", { cwd: tmp });
		assert.equal(readBack.get("skill-a"), "enabled");
		writeSupiSkillStatesBatch([["skill-b", "disabled"]], "project", { cwd: tmp });
		const afterWrite = JSON.parse(readFileSync(supiPath, "utf8")) as Record<string, unknown>;
		assert.deepEqual(afterWrite.customSection, { keepMe: true });

		// 3. mcp-store.ts preserves CRLF in Windows-edited mcp.json
		const mcpPath = join(tmp, ".pi", "mcp.json");
		writeFileSync(
			mcpPath,
			'{\r\n  "mcpServers": {\r\n    "demo": {\r\n      "command": "node",\r\n      "enabled": true\r\n    }\r\n  }\r\n}\r\n',
			"utf8",
		);
		const ok = writeMcpServerPatch("demo", { enabled: false }, "project", { cwd: tmp });
		assert.equal(ok, true);
		const writtenMcp = readFileSync(mcpPath, "utf8");
		assert.ok(writtenMcp.includes("\r\n"), "CRLF mcp.json must preserve CRLF line endings");
	} finally {
		rmSync(tmp, { recursive: true, force: true });
	}
});
