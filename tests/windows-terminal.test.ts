import assert from "node:assert/strict"; import test from "node:test"; import { CheckpointStore } from "../extensions/lazypi/checkpoints.ts"; import { ExtensionsManager } from "../extensions/lazypi/extensions-manager.ts"; import { FuzzyCommandEngine } from "../extensions/lazypi/fuzzy-commands.ts";
import { formatStreamingBadge } from "../extensions/lazypi/prompt-input.ts"; import { ASCII_GLYPHS, UNICODE_GLYPHS, WT_SAFE_GLYPHS, getGlyphs, isWindowsTerminal, normalizeWslPath } from "../extensions/lazypi/terminal.ts"; import { LazyPiWorkspaceView } from "../extensions/lazypi/workspace-view.ts";
import { noopCallbacks, stripAnsi, withProcessEnv } from "./test-helpers.ts";

const CLEAN_WT_ENV = {
	WT_SESSION: "wt-test",
	WT_PROFILE_ID: undefined,
	ALACRITTY_WINDOW_ID: undefined,
	ALACRITTY_SOCKET: undefined,
	ALACRITTY_LOG: undefined,
	KITTY_WINDOW_ID: undefined,
	GHOSTTY_RESOURCES_DIR: undefined,
	WEZTERM_EXECUTABLE: undefined,
	ITERM_SESSION_ID: undefined,
	SSH_CONNECTION: undefined,
	SSH_CLIENT: undefined,
	SSH_TTY: undefined,
	TMUX: undefined,
	LAZYPI_GLYPHS: undefined,
	LAZYPI_WT_COMPAT: undefined,
};

function makeView(checkpoints: CheckpointStore) {
	let disableCalls = 0;
	const view = new LazyPiWorkspaceView({
		tui: { terminal: { rows: 32, columns: 100 }, requestRender: () => {} } as any,
		checkpoints,
		extensions: new ExtensionsManager(
			{ getAllTools: () => [], getActiveTools: () => [], setActiveTools: () => {}, getCommands: () => [], registerTool: () => {} } as never,
			{ version: 1, autoOpen: true, zenMode: false, extensionsCollapsed: false, extensionsTab: "skills", disabledSkills: [], disabledPlugins: [] },
			() => {},
		),
		fuzzy: new FuzzyCommandEngine({ getCommands: () => [], getModels: () => [], getCheckpoints: () => checkpoints.getAll() }),
		initialZenMode: false,
		initialExtensionsCollapsed: false,
		initialExtensionsTab: "skills",
		callbacks: {
			...noopCallbacks(),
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
		},
	} as any);
	return { view, getDisableCalls: () => disableCalls };
}

test("terminal detection selects WT-safe glyphs in Windows Terminal while keeping Kitty & Alacritty intact", async () => {
	assert.equal(isWindowsTerminal({ WT_SESSION: "abc-123" }), true); assert.equal(isWindowsTerminal({ WT_PROFILE_ID: "{ef553133}" }), true); assert.equal(isWindowsTerminal({ WT_PROFILE_ID: "{ef553133}", KITTY_WINDOW_ID: "1" }), false);
	assert.equal(isWindowsTerminal({ WT_PROFILE_ID: "{ef553133}", ALACRITTY_WINDOW_ID: "42" }), false); assert.equal(isWindowsTerminal({ WT_SESSION: "abc", SSH_CONNECTION: "1 2 3 4" }), false); assert.equal(isWindowsTerminal({}), false); assert.equal(isWindowsTerminal({ LAZYPI_WT_COMPAT: "1" }), true);
	assert.equal(isWindowsTerminal({ WT_SESSION: "abc", LAZYPI_WT_COMPAT: "0" }), false); assert.deepEqual(getGlyphs({}), UNICODE_GLYPHS); assert.deepEqual(getGlyphs({ KITTY_WINDOW_ID: "1", WT_PROFILE_ID: "{x}" }), UNICODE_GLYPHS); assert.deepEqual(getGlyphs({ WT_SESSION: "abc" }), WT_SAFE_GLYPHS);
	assert.deepEqual(getGlyphs({ LAZYPI_GLYPHS: "ascii" }), ASCII_GLYPHS);

	await withProcessEnv(CLEAN_WT_ENV, () => {
		const wtBadge = stripAnsi(formatStreamingBadge("thinking", 0)); assert.ok(wtBadge.includes("■▫▫▫▫"), "WT thinking wave must use crisp ■/▫ glyphs"); assert.equal(wtBadge.includes("▰"), false, "WT thinking wave must not emit blurry ▰"); assert.equal(wtBadge.includes("▱"), false, "WT thinking wave must not emit blurry ▱");
	});
	await withProcessEnv({ ...CLEAN_WT_ENV, WT_SESSION: undefined }, () => {
		const kittyBadge = stripAnsi(formatStreamingBadge("thinking", 0)); assert.ok(kittyBadge.includes("▰▱▱▱▱"), "Kitty/Alacritty thinking wave stays unchanged");
	});
});

test("Modals and filters accept bracketed paste, WT Ctrl+Backspace, Alt+L disable, and scrollable Help on short terminals", () => {
	const store = new CheckpointStore(); store.onUserPrompt("alpha checkpoint"); const { view, getDisableCalls } = makeView(store); view.handleInput("\x10"); view.handleInput("\x1b[200~alpha beta\r\n\x1b[201~"); view.handleInput("\x08"); const qjScreen = stripAnsi(view.render(100).join("\n"));
	assert.ok(qjScreen.includes("alpha"), "quick-jump should retain first word after WT Ctrl+Backspace"); assert.equal(qjScreen.includes("beta"), false, "WT Ctrl+Backspace should delete trailing word in modal"); view.handleInput("\x1b");
	const shortTui = (view as unknown as { tui: { terminal: { rows: number; columns: number } } }).tui; shortTui.terminal.rows = 24; view.handleInput("?"); const helpTop = stripAnsi(view.render(90).join("\n"));
	assert.ok(helpTop.includes("j/k scroll"), "short terminal help modal should show scroll hint"); for (let i = 0; i < 20; i++) view.handleInput("j"); const helpBottom = stripAnsi(view.render(90).join("\n"));
	assert.ok(helpBottom.includes("Prompt & Fuzzy Commands"), "scrolling help modal reveals Title Case bottom section"); view.handleInput("?"); view.handleInput("\x1bl"); assert.equal(getDisableCalls(), 1, "Alt+L should disable LazyPi overlay"); view.dispose();
});

test("WSL path normalization converts Windows paths and passes through POSIX paths", () => {
	assert.equal(normalizeWslPath("C:\\Users\\Omang\\repo", "linux"), "/mnt/c/Users/Omang/repo"); assert.equal(normalizeWslPath("D:/Work/app", "linux"), "/mnt/d/Work/app"); assert.equal(normalizeWslPath("\\\\wsl.localhost\\NixOS\\home\\nixos\\proj", "linux"), "/home/nixos/proj");
	assert.equal(normalizeWslPath("/home/nixos/proj", "linux"), "/home/nixos/proj");
});
