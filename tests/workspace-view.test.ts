import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { visibleWidth } from "@earendil-works/pi-tui";
import { renderBoxPane } from "../extensions/lazypi/ansi.ts";
import { CheckpointStore } from "../extensions/lazypi/checkpoints.ts";
import { renderContextTreemapViewport } from "../extensions/lazypi/context-treemap.ts";
import { FuzzyCommandEngine } from "../extensions/lazypi/fuzzy-commands.ts";
import { PromptInput } from "../extensions/lazypi/prompt-input.ts";
import { DEFAULT_DIFF_CURSOR_BG } from "../extensions/lazypi/raw-highlight.ts";
import {
	LazyPiWorkspaceView,
	parseContextPercentFromMeta,
	renderContextFillBar,
} from "../extensions/lazypi/workspace-view.ts";
import type { ManagedPlugin, ManagedSkill } from "../extensions/lazypi/types.ts";

function stripAnsi(str: string): string {
	return str.replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, "").replace(/\x1b_pi:[^\x07]*\x07/g, "");
}

function makeHarness(cols = 140, rows = 36) {
	const checkpoints = new CheckpointStore();
	checkpoints.onUserPrompt("Initial lazygit TUI layout");
	checkpoints.onAssistantEnd([{ type: "text", text: "Built 4-pane grid with checkpoints." }]);
	checkpoints.recordExplicitCheckpoint("Scaffold 4-pane grid", "Created responsive layout", false);
	checkpoints.onAgentEnd();

	checkpoints.onUserPrompt("Add fuzzy /neo command matcher");
	checkpoints.onToolStart("t1", "edit", {
		path: "extensions/lazypi/fuzzy-commands.ts",
		oldText: "old",
		newText: "new1\nnew2",
	});
	checkpoints.onToolEnd("t1", "edit", { content: [{ type: "text", text: "ok" }] }, false);
	checkpoints.recordExplicitCheckpoint("Add fuzzy /model matcher", undefined, true);
	checkpoints.onAgentEnd();

	const skills: ManagedSkill[] = [
		{
			name: "diagnosing-bugs",
			description: "Diagnosis loop",
			scope: "global",
			source: "user",
			filePath: "/skills/diagnosing-bugs/SKILL.md",
			group: "matt",
			groupColor: "\x1b[36m",
			state: "enabled",
			stateSource: "default",
			sourceDefaultDisabled: false,
			enabled: true,
			canPersistToSettings: true,
		},
		{
			name: "unity-cli",
			description: "Unity CLI",
			scope: "global",
			source: "user",
			filePath: "/skills/unity-cli/SKILL.md",
			group: "local",
			groupColor: "\x1b[35m",
			state: "disabled",
			stateSource: "global",
			sourceDefaultDisabled: false,
			enabled: false,
			canPersistToSettings: true,
		},
	];
	const plugins: ManagedPlugin[] = [
		{
			id: "npm:pi-web-access",
			name: "pi-web-access",
			type: "npm",
			version: "0.48.0",
			scope: "user",
			description: "Web search and fetch tools",
			tools: ["web_search", "fetch_content"],
			estimatedTokens: 1200,
			enabled: true,
			isSelf: false,
			requiresReloadForUi: false,
		},
	];

	const fakeExtensions = {
		getSkills: () => skills,
		getPlugins: () => plugins,
		getPendingChangeCount: () => 0,
		getCounts: () => ({
			enabledSkills: skills.filter((s) => s.enabled).length,
			totalSkills: skills.length,
			enabledPlugins: plugins.filter((p) => p.enabled).length,
			totalPlugins: plugins.length,
		}),
		toggleSkill: (name: string) => {
			const s = skills.find((x) => x.name === name)!;
			s.enabled = !s.enabled;
			return { ok: true, enabled: s.enabled, message: `toggled ${name}` };
		},
		togglePlugin: (id: string) => {
			const p = plugins.find((x) => x.id === id)!;
			p.enabled = !p.enabled;
			return { ok: true, enabled: p.enabled, message: `toggled ${p.name}` };
		},
		setAllSkills: (v: boolean) => skills.forEach((s) => (s.enabled = v)),
		setAllPlugins: (v: boolean) => plugins.forEach((p) => (p.enabled = v)),
	};

	const fuzzy = new FuzzyCommandEngine({
		getCommands: () => [{ name: "lazypi", description: "LazyPi TUI" }],
		getModels: () => [{ provider: "antigravity", id: "gemini-4-neon", name: "Gemini 4 Neon" }],
		getCheckpoints: () => checkpoints.getAll(),
	});

	let zenToggles = 0;
	let refreshCalls = 0;
	let submitted: string[] = [];

	const fakeTui = {
		terminal: { columns: cols, rows },
		requestRender: () => {},
	} as unknown as Parameters<typeof LazyPiWorkspaceView.prototype.render> extends never
		? never
		: any;

	const view = new LazyPiWorkspaceView({
		tui: fakeTui,
		checkpoints,
		extensions: fakeExtensions as any,
		fuzzy,
		extensionsCollapsed: false,
		extensionsTab: "skills",
		callbacks: {
			onSubmitPrompt: (ev) => submitted.push(ev.text),
			onToggleZen: () => zenToggles++,
			onToggleExtCollapse: () => {},
			onExtensionsTabChange: () => {},
			onPinCheckpoint: () => {},
			onRefreshAll: () => {
				refreshCalls++;
			},
			onReloadSession: () => {},
			onAbortStreaming: () => {},
			getSessionMeta: () => ({
				cwdLabel: "~/Repositories/pi-frontend",
				modelLabel: "gemini-4-neon",
				thinkingLevel: "high",
				contextLabel: "ctx 38%",
				costLabel: "$0.14",
				streaming: false,
				git: { branch: "main", dirty: true, added: 42, removed: 4, modifiedFiles: 2 },
			}),
		},
	});

	return {
		view,
		checkpoints,
		skills,
		plugins,
		getZenToggles: () => zenToggles,
		getRefreshCalls: () => refreshCalls,
		getSubmitted: () => submitted,
	};
}

test("renders responsively across wide, medium, narrow, and short sizes with zero forced RGB backgrounds and NO yellow INSERT button", () => {
	for (const [cols, rows] of [
		[160, 42],
		[140, 36],
		[100, 28],
		[80, 24],
		[68, 22],
		[52, 16],
	] as const) {
		const { view } = makeHarness(cols, rows);
		const lines = view.render(cols);
		assert.equal(lines.length, rows, `height mismatch for ${cols}x${rows}`);
		for (let i = 0; i < lines.length; i++) {
			const w = visibleWidth(lines[i]!);
			assert.ok(w <= cols, `line ${i} overflowed ${cols} cols (got ${w})`);
			assert.equal(
				lines[i]!.includes("\x1b[48;2;"),
				false,
				`must not force RGB background colors (breaks custom terminal themes) at ${cols}x${rows}`,
			);
			assert.equal(
				lines[i]!.includes("\x1b[38;2;"),
				false,
				`must not force RGB foreground colors (breaks custom terminal themes) at ${cols}x${rows}`,
			);
		}

		// Narrow mode (<76 cols) shows clickable single-column pane switcher strip
		const fullPlain = stripAnsi(lines.join("\n"));
		if (cols < 76) {
			assert.ok(fullPlain.includes("[1]Ses"), `expected narrow tab bar at ${cols}x${rows}`);
			assert.ok(fullPlain.includes("[2]Ckpt"), `expected narrow ckpt tab at ${cols}x${rows}`);
		}

		// Enter prompt mode and confirm NO "INSERT" button badge appears!
		view.handleInput("i");
		const promptLines = view.render(cols);
		const plain = stripAnsi(promptLines.join("\n"));
		assert.equal(plain.includes("INSERT"), false, "yellow INSERT button must be removed");
	}
});

test("vim keys navigate checkpoints, collapse/uncollapse refreshes [3], and /neo submits /model gemini-4-neon", () => {
	const { view, getRefreshCalls, getZenToggles, getSubmitted } = makeHarness();
	view.render(140);

	// Initial selected checkpoint is newest (c02), with c01 above it in ascending order
	assert.equal(view.getSelectedCheckpointId(), "c02");
	view.handleInput("k"); // move up to older c01
	assert.equal(view.getSelectedCheckpointId(), "c01");
	view.handleInput("j"); // move down to newer c02
	assert.equal(view.getSelectedCheckpointId(), "c02");

	// b / Ctrl+B no longer toggles [3] Extensions; focus alone expands and collapses [3]
	assert.equal(view.isExtensionsEffectivelyCollapsed(), true);
	view.handleInput("b");
	view.handleInput("\x02");
	assert.equal(view.isExtensionsEffectivelyCollapsed(), true);
	assert.equal(getRefreshCalls(), 0);
	view.handleInput("3");
	assert.equal(view.isExtensionsEffectivelyCollapsed(), false);
	view.handleInput("2");
	assert.equal(view.isExtensionsEffectivelyCollapsed(), true);

	// Zen mode shortcut 'z'
	view.handleInput("z");
	assert.equal(getZenToggles(), 1);

	// Typing '/' opens fuzzy command prompt; typing 'neo' + Enter submits '/model gemini-4-neon'
	view.handleInput("/");
	view.handleInput("n");
	view.handleInput("e");
	view.handleInput("o");
	assert.equal(view.prompt.getSuggestions()[0]!.value, "/model gemini-4-neon");
	view.handleInput("\r");
	assert.equal(getSubmitted()[0], "/model gemini-4-neon");
});

test("mouse clicks toggle Zen, collapse [3], toggle skills, and scroll wheel scrubs checkpoints", () => {
	const { view, skills, getZenToggles } = makeHarness(140, 36);
	view.render(140);

	// Wheel up inside [2] Checkpoints moves from c02 -> c01 in ascending order
	assert.equal(view.getSelectedCheckpointId(), "c02");
	const wheelRes = view.handleMouse({
		type: "wheel",
		button: "none",
		x: 10,
		y: 10,
		screenX: 10,
		screenY: 10,
		width: 140,
		height: 36,
		shift: false,
		alt: false,
		ctrl: false,
		wheelDelta: -1,
	});
	assert.equal(wheelRes?.handled, true);
	assert.equal(view.getSelectedCheckpointId(), "c01");

	// Focus [3] Skills & Plugins and click ● on first skill in the left pane to toggle/cycle it
	view.focusPane("extensions");
	const lines = view.render(140);
	const skillRowY = lines.findIndex((l) => {
		const leftCol = stripAnsi(l).slice(0, 44);
		return leftCol.includes("●") && leftCol.includes("diagnosing-bugs");
	});
	assert.ok(skillRowY > 0, "should render diagnosing-bugs row");
	assert.equal(skills[0]!.enabled, true);

	view.handleMouse({
		type: "click",
		button: "left",
		x: 2,
		y: skillRowY,
		screenX: 2,
		screenY: skillRowY,
		width: 140,
		height: 36,
		shift: false,
		alt: false,
		ctrl: false,
	});
	assert.equal(skills[0]!.enabled, false);

	// Click z Zen button in status strip
	const zenRowY = lines.findIndex((l) => stripAnsi(l).includes("z Zen"));
	assert.ok(zenRowY >= 0, "should show clickable z Zen button");
	const zenX = stripAnsi(lines[zenRowY]!).indexOf("z Zen");
	view.handleMouse({
		type: "click",
		button: "left",
		x: zenX + 1,
		y: zenRowY,
		screenX: zenX + 1,
		screenY: zenRowY,
		width: 140,
		height: 36,
		shift: false,
		alt: false,
		ctrl: false,
	});
	assert.equal(getZenToggles(), 1);
});

test("panel [2] Checkpoints shows clean lazygit 1-line id + title rows without diff stats clutter", () => {
	const { view } = makeHarness(120, 28);
	const lines = view.render(120).map(stripAnsi);
	const ckptHeaderY = lines.findIndex((l) => l.includes("[2] Checkpoints"));
	assert.ok(ckptHeaderY >= 0, "should render [2] Checkpoints headline");
	// Ascending order: first row right under [2] header is c01, second row is c02 (1 line per checkpoint, no +2 -1 clutter!)
	const row1 = lines[ckptHeaderY + 1]!.slice(0, 36);
	const row2 = lines[ckptHeaderY + 2]!.slice(0, 36);
	assert.ok(row1.includes("c01") && row1.includes("Scaffold"), `expected clean c01 row, got: ${row1}`);
	assert.ok(row2.includes("c02") && row2.includes("Add fuzzy"), `expected clean c02 row, got: ${row2}`);
	assert.equal(row1.includes("+2"), false, "panel [2] must not clutter rows with diff stats");
});

test("handles Kitty CSI-u (Alacritty/Ghostty/Kitty) and modifyOtherKeys sequences", () => {
	const { view, getSubmitted, getZenToggles } = makeHarness(120, 32);
	view.render(120);

	// Kitty CSI-u 'k' (\x1b[107u) moves up c02 -> c01 in ascending order
	assert.equal(view.getSelectedCheckpointId(), "c02");
	view.handleInput("\x1b[107u");
	assert.equal(view.getSelectedCheckpointId(), "c01");

	// xterm modifyOtherKeys 'j' (\x1b[27;1;106~) moves down c01 -> c02
	view.handleInput("\x1b[27;1;106~");
	assert.equal(view.getSelectedCheckpointId(), "c02");

	// Kitty CSI-u '3' (\x1b[51u) focuses/expands [3], '2' (\x1b[50u) returns to [2]
	view.handleInput("\x1b[51u");
	assert.equal(view.isExtensionsEffectivelyCollapsed(), false);
	view.handleInput("\x1b[50u");
	assert.equal(view.isExtensionsEffectivelyCollapsed(), true);

	// Kitty CSI-u '/' + 'n','e','o' + Enter (\x1b[13u) submits /model gemini-4-neon
	view.handleInput("\x1b[47u");
	view.handleInput("\x1b[110u");
	view.handleInput("\x1b[101u");
	view.handleInput("\x1b[111u");
	view.handleInput("\x1b[13u");
	assert.equal(getSubmitted()[0], "/model gemini-4-neon");

	// Kitty CSI-u 'z' (\x1b[122u) triggers Zen mode
	view.handleInput("\x1b[122u");
	assert.equal(getZenToggles(), 1);
});

test("Zen mode collapses sidebar panels 1, 2, 3 into full-width open-tui layout inside LazyPi", () => {
	const { view } = makeHarness(120, 26);
	view.setZenMode(true);
	const lines = view.render(120);
	assert.equal(lines.length, 26);
	const plain = stripAnsi(lines.join("\n"));

	// Sidebar panels [1], [2], [3] are completely collapsed
	assert.equal(plain.includes("[1] Status"), false);
	assert.equal(plain.includes("[2] Checkpoints"), false);
	assert.equal(plain.includes("[3] Skills · Plugins"), false);
	// Slim Zen header, full-width transcript, prompt box, and z Sidebar are active
	assert.ok(plain.includes("π  Transcript"));
	assert.ok(plain.includes("z Sidebar"));
	assert.ok(plain.includes("❯"));
	assert.ok(plain.includes("Add fuzzy /model matcher"));
});

test("continuous transcript scrolling syncs active checkpoint bidirectionally", () => {
	const checkpoints = new CheckpointStore();
	for (let i = 1; i <= 4; i++) {
		checkpoints.onUserPrompt(`Prompt for checkpoint ${i}`);
		const longBody = Array.from({ length: 10 }, (_, k) => `Checkpoint ${i} line ${k + 1} content`).join("\n");
		checkpoints.onAssistantEnd([{ type: "text", text: longBody }]);
		checkpoints.recordExplicitCheckpoint(`Milestone ${i}`, undefined, false);
		checkpoints.onAgentEnd();
	}

	const fuzzy = new FuzzyCommandEngine({
		getCommands: () => [],
		getModels: () => [],
		getCheckpoints: () => checkpoints.getAll(),
	});
	const view = new LazyPiWorkspaceView({
		tui: { terminal: { columns: 120, rows: 24 }, requestRender() {} } as any,
		checkpoints,
		extensions: {
			getSkills: () => [],
			getPlugins: () => [],
			getPendingChangeCount: () => 0,
			getCounts: () => ({ enabledSkills: 0, totalSkills: 0, enabledPlugins: 0, totalPlugins: 0 }),
			toggleSkill: () => ({ ok: true, enabled: true, message: "" }),
			togglePlugin: () => ({ ok: true, enabled: true, message: "" }),
			setAllSkills() {},
			setAllPlugins() {},
		} as any,
		fuzzy,
		extensionsCollapsed: false,
		extensionsTab: "skills",
		callbacks: {
			onSubmitPrompt() {},
			onToggleZen() {},
			onToggleExtCollapse() {},
			onExtensionsTabChange() {},
			onPinCheckpoint() {},
			onRefreshAll() {},
			onReloadSession() {},
			onAbortStreaming() {},
			getSessionMeta: () => ({
				cwdLabel: "~/pi-frontend",
				modelLabel: "gemini-4-neon",
				thinkingLevel: "high",
				contextLabel: "ctx 30%",
				costLabel: "$0.05",
				streaming: false,
				git: { branch: "main", dirty: false, added: 0, removed: 0, modifiedFiles: 0 },
			}),
		},
	});

	// Initial render lands at latest checkpoint (c04)
	view.render(120);
	assert.equal(view.getSelectedCheckpointId(), "c04");
	const bottomScroll = view.getOutputScroll();
	assert.ok(bottomScroll > 0, "transcript should be scrollable across all 4 checkpoints");

	// Direction A: Focus [4] Output and press 'g' (scroll to top) -> checkpoint automatically syncs to c01!
	view.focusPane("output");
	view.handleInput("g");
	view.render(120);
	assert.equal(view.getOutputScroll(), 0);
	assert.equal(view.getSelectedCheckpointId(), "c01");

	// Scroll down into c02/c03 via Ctrl+D -> checkpoint tracks forward automatically!
	view.handleInput("\x04"); // Ctrl+D
	view.handleInput("\x04"); // Ctrl+D
	view.render(120);
	assert.notEqual(view.getSelectedCheckpointId(), "c01");

	// Direction B: Choose c03 from [2] Checkpoints -> transcript jumps straight to c03's anchor!
	view.focusPane("checkpoints");
	view.handleInput("G"); // c04 (newest at bottom in [2])
	view.render(120);
	const scrollAtC04 = view.getOutputScroll();
	view.handleInput("k"); // move up to c03
	view.render(120);
	assert.equal(view.getSelectedCheckpointId(), "c03");
	const scrollAtC03 = view.getOutputScroll();
	assert.ok(scrollAtC03 < scrollAtC04 && scrollAtC03 > 0, "selecting c03 must jump transcript to c03 anchor");
});

test("Diff tab defaults to the currently selected checkpoint and supports toggling to All changed files", () => {
	const checkpoints = new CheckpointStore();
	// c01 edited a file (already committed so not in git working tree)
	checkpoints.onUserPrompt("Edit committed.ts");
	checkpoints.onToolStart("t1", "edit", {
		path: "src/committed-earlier.ts",
		oldText: "old",
		newText: "new",
	});
	checkpoints.onToolEnd("t1", "edit", { content: [{ type: "text", text: "ok" }] }, false);
	checkpoints.onAgentEnd();

	// c02 has NO edits of its own (e.g. just ran tests / answered a question)
	checkpoints.onUserPrompt("Run tests");
	checkpoints.onAssistantEnd([{ type: "text", text: "All tests pass." }]);
	checkpoints.onAgentEnd();

	const gitDiffs = [
		{
			path: "src/alpha.ts",
			status: "M" as const,
			source: "git" as const,
			added: 3,
			removed: 1,
			lines: [
				{ kind: "hunk" as const, text: "@@ -1,2 +1,4 @@" },
				{ kind: "del" as const, lineNo: 1, text: "-const alpha = 1;" },
				{ kind: "add" as const, lineNo: 1, text: "+const alpha = 2;" },
			],
		},
		{
			path: "src/beta.ts",
			status: "A" as const,
			source: "git" as const,
			added: 5,
			removed: 0,
			lines: [
				{ kind: "hunk" as const, text: "@@ -0,0 +1,5 @@" },
				{ kind: "add" as const, lineNo: 1, text: "+export const beta = true;" },
			],
		},
		{
			path: "src/gamma-untracked.ts",
			status: "?" as const,
			source: "git" as const,
			added: 2,
			removed: 0,
			lines: [
				{ kind: "hunk" as const, text: "@@ untracked file src/gamma-untracked.ts @@" },
				{ kind: "add" as const, lineNo: 1, text: "+export const gamma = 42;" },
			],
		},
	];

	const fuzzy = new FuzzyCommandEngine({
		getCommands: () => [],
		getModels: () => [],
		getCheckpoints: () => checkpoints.getAll(),
	});
	const view = new LazyPiWorkspaceView({
		tui: { terminal: { columns: 130, rows: 30 }, requestRender() {} } as any,
		checkpoints,
		extensions: {
			getSkills: () => [],
			getPlugins: () => [],
			getPendingChangeCount: () => 0,
			getCounts: () => ({ enabledSkills: 0, totalSkills: 0, enabledPlugins: 0, totalPlugins: 0 }),
			toggleSkill: () => ({ ok: true, enabled: true, message: "" }),
			togglePlugin: () => ({ ok: true, enabled: true, message: "" }),
			setAllSkills() {},
			setAllPlugins() {},
		} as any,
		fuzzy,
		extensionsCollapsed: false,
		extensionsTab: "skills",
		outputTab: "diff",
		callbacks: {
			onSubmitPrompt() {},
			onToggleZen() {},
			onToggleExtCollapse() {},
			onExtensionsTabChange() {},
			onPinCheckpoint() {},
			onRefreshAll() {},
			onReloadSession() {},
			onAbortStreaming() {},
			getSessionMeta: () => ({
				cwd: "/repo",
				cwdLabel: "~/repo",
				modelLabel: "gemini-4-neon",
				thinkingLevel: "high",
				contextLabel: "ctx 12%",
				costLabel: "$0.01",
				streaming: false,
				git: {
					branch: "main",
					dirty: true,
					added: 10,
					removed: 1,
					modifiedFiles: 3,
					diffs: gitDiffs,
				},
			}),
		},
	});

	// Diff tab defaults to the currently selected checkpoint (c02 has 0 edits)!
	const c02Plain = stripAnsi(view.render(130).join("\n"));
	assert.ok(c02Plain.includes("c02 (0)"));
	assert.ok(c02Plain.includes("All changed (4)"));
	assert.ok(c02Plain.includes("No file changes recorded in c02"));

	// Selecting checkpoint c01 in [2] immediately shows ONLY c01's diff (src/committed-earlier.ts)!
	view.focusPane("checkpoints");
	view.handleInput("k"); // move up to c01 (ascending order: c01, c02)
	assert.equal(view.getSelectedCheckpointId(), "c01");
	const c01Plain = stripAnsi(view.render(130).join("\n"));
	assert.ok(c01Plain.includes("Diff(1)"), `Expected Diff(1) badge for c01, got:\n${c01Plain}`);
	assert.ok(c01Plain.includes("c01 (1)"));
	assert.ok(c01Plain.includes("src/committed-earlier.ts"));
	assert.equal(c01Plain.includes("src/alpha.ts"), false, "checkpoint scope must not mix unrelated git files");

	// Toggle scope with 's' in [4] -> shows ALL changed files (3 git + 1 session = 4)
	view.focusPane("output");
	view.handleInput("s");
	const plain = stripAnsi(view.render(130).join("\n"));
	assert.ok(plain.includes("Diff(4)"), `Expected Diff(4) tab badge in all scope, got:\n${plain}`);
	assert.ok(plain.includes("All changed (4)"));
	assert.ok(plain.includes("src/alpha.ts"));
	assert.ok(plain.includes("src/beta.ts"));
	assert.ok(plain.includes("src/gamma-untracked.ts"));
	assert.ok(plain.includes("src/committed-earlier.ts"));
	// Diff body shows ONLY the selected file (alpha.ts) individually — NOT beta or gamma diff content!
	assert.ok(plain.includes("+const alpha = 2;"));
	assert.equal(plain.includes("+export const beta = true;"), false);
	assert.equal(plain.includes("+export const gamma = 42;"), false);
	assert.equal(view.getDiffSubFocus(), "files");
	assert.ok(plain.includes("Files"));

	view.handleInput("j"); // move to beta.ts
	const betaPlain = stripAnsi(view.render(130).join("\n"));
	assert.equal(view.getOutputScroll(), 0, "switching file resets diff scroll to top of that file");
	assert.ok(betaPlain.includes("+export const beta = true;"));
	assert.equal(betaPlain.includes("+const alpha = 2;"), false);

	// Move to gamma-untracked.ts with j, then press Enter -> opens full-screen split Diff Review on gamma-untracked.ts!
	view.handleInput("j");
	const gammaPlain = stripAnsi(view.render(130).join("\n"));
	assert.ok(gammaPlain.includes("+export const gamma = 42;"));

	view.handleInput("\r"); // Enter -> full-screen split Diff Review on gamma-untracked.ts
	assert.equal(view.taskboardHub.isDiffReviewActive(), true);
	const reviewGamma = stripAnsi(view.render(130).join("\n"));
	assert.ok(reviewGamma.includes("src/gamma-untracked.ts"), "Review must open directly on the selected file");
	assert.equal(reviewGamma.includes("OLD (before)"), false, "Review must not render OLD (before) header");
	assert.ok(reviewGamma.includes(" ▎ ") || reviewGamma.includes(" │ ") || reviewGamma.includes(" | "), "Review must render side-by-side split diff divider");
	assert.equal(reviewGamma.includes("[2] Checkpoints"), false, "Review must take over the entire screen");
	assert.ok(reviewGamma.includes("export const gamma = 42;"));

	// Press Esc -> exits full-screen Review back to Diff files list, where k selects beta.ts and Enter opens beta.ts!
	view.handleInput("\x1b"); // Escape
	assert.equal(view.taskboardHub.isDiffReviewActive(), false);
	assert.equal(view.getDiffSubFocus(), "files");
	view.handleInput("k");
	const backBetaPlain = stripAnsi(view.render(130).join("\n"));
	assert.ok(backBetaPlain.includes("+export const beta = true;"));

	view.handleInput("\r"); // Enter on beta.ts opens Review on beta.ts (NOT stuck on gamma-untracked.ts!)
	assert.equal(view.taskboardHub.isDiffReviewActive(), true);
	const reviewBeta = stripAnsi(view.render(130).join("\n"));
	assert.ok(reviewBeta.includes("src/beta.ts"), "Re-entering Review on a different file must open that file");
	assert.equal(reviewBeta.includes("src/gamma-untracked.ts"), false);
	view.handleInput("\x1b");
	assert.equal(view.taskboardHub.isDiffReviewActive(), false);
});

test("Shift+[ and Shift+] resize outer sidebar and Diff split panels, and Shift+J/K scroll full pages including hold repeats", () => {
	const checkpoints = new CheckpointStore();
	for (let i = 1; i <= 5; i++) {
		checkpoints.onUserPrompt(`Prompt ${i}`);
		const body = Array.from({ length: 14 }, (_, k) => `Turn ${i} line ${k + 1}`).join("\n");
		checkpoints.onAssistantEnd([{ type: "text", text: body }]);
		checkpoints.onAgentEnd();
	}

	const resizeEvents: Array<{ sidebarWidthRatio: number; diffFilesWidthRatio: number }> = [];
	const view = new LazyPiWorkspaceView({
		tui: { terminal: { columns: 130, rows: 24 }, requestRender() {} } as any,
		checkpoints,
		extensions: {
			getSkills: () => [],
			getPlugins: () => [],
			getPendingChangeCount: () => 0,
			getCounts: () => ({ enabledSkills: 0, totalSkills: 0, enabledPlugins: 0, totalPlugins: 0 }),
			toggleSkill: () => ({ ok: true, enabled: true, message: "" }),
			togglePlugin: () => ({ ok: true, enabled: true, message: "" }),
			setAllSkills() {},
			setAllPlugins() {},
		} as any,
		fuzzy: new FuzzyCommandEngine({ getCommands: () => [], getModels: () => [], getCheckpoints: () => checkpoints.getAll() }),
		extensionsCollapsed: false,
		extensionsTab: "skills",
		callbacks: {
			onSubmitPrompt() {},
			onToggleZen() {},
			onToggleExtCollapse() {},
			onExtensionsTabChange() {},
			onLayoutResize(r) {
				resizeEvents.push(r);
			},
			onPinCheckpoint() {},
			onRefreshAll() {},
			onReloadSession() {},
			onAbortStreaming() {},
			getSessionMeta: () => ({
				cwd: "/repo",
				cwdLabel: "~/repo",
				modelLabel: "gemini-4-neon",
				thinkingLevel: "high",
				contextLabel: "ctx 12%",
				costLabel: "$0.01",
				streaming: false,
				git: {
					branch: "main",
					dirty: true,
					added: 5,
					removed: 1,
					modifiedFiles: 1,
					diffs: [
						{
							path: "a.ts",
							status: "M",
							source: "git",
							added: 5,
							removed: 1,
							lines: [{ kind: "add", lineNo: 1, text: "+line" }],
						},
					],
				},
			}),
		},
	});

	// 1. Shift+[ and Shift+] resize outer sidebar width
	view.focusPane("checkpoints");
	view.render(130);
	const initialSidebar = view.getSidebarWidthRatio();
	view.handleInput("}"); // Shift+] (legacy)
	assert.ok(view.getSidebarWidthRatio() > initialSidebar);
	view.handleInput("\x1b[91;2u"); // Shift+[ (Kitty CSI-u)
	assert.equal(view.getSidebarWidthRatio(), initialSidebar);
	assert.ok(resizeEvents.length >= 2);

	// 2. In [4] Diff: Shift+[ and Shift+] resize inner Diff file-list panel width
	view.focusPane("output");
	view.handleInput("]"); // Transcript -> Diff
	const initialDiffRatio = view.getDiffFilesWidthRatio();
	view.handleInput("\x1b[93;2u"); // Shift+] (Kitty CSI-u)
	assert.ok(view.getDiffFilesWidthRatio() > initialDiffRatio);
	view.handleInput("{"); // Shift+[
	assert.equal(view.getDiffFilesWidthRatio(), initialDiffRatio);

	// 3. Back in Transcript: Shift+J / Shift+K scroll full pages & support hold repeats (and ignore :3 release!)
	view.handleInput("["); // Diff -> Transcript
	view.render(130);
	view.handleInput("g"); // scroll to line 0
	view.render(130);
	assert.equal(view.getOutputScroll(), 0);

	// Single Shift+J via Kitty CSI-u (\x1b[106;2u) scrolls a full page
	view.handleInput("\x1b[106;2u");
	const afterOnePage = view.getOutputScroll();
	assert.ok(afterOnePage >= 10, `expected full page scroll >= 10, got ${afterOnePage}`);

	// Holding Shift+J (Kitty repeat :2 event) keeps scrolling another full page
	view.handleInput("\x1b[106:74;2:2u");
	const afterHoldRepeat = view.getOutputScroll();
	assert.ok(afterHoldRepeat > afterOnePage, "holding Shift+J (:2 repeat) must keep scrolling pages");

	// Key release (:3) MUST be ignored (no extra scroll!)
	view.handleInput("\x1b[106:74;2:3u");
	assert.equal(view.getOutputScroll(), afterHoldRepeat, "Kitty release :3 must not scroll");

	// Coalesced hold chunk ("KK") scrolls 2 full pages back up!
	view.handleInput("KK");
	assert.ok(view.getOutputScroll() < afterOnePage, "coalesced Shift+K hold must scroll multiple pages up");
});

test("[ and ] switch sub-tabs in the active panel and do NOT move checkpoints globally", () => {
	const checkpoints = new CheckpointStore();
	checkpoints.onUserPrompt("First prompt");
	checkpoints.onToolStart("t1", "edit", { path: "a.ts", oldText: "a", newText: "b" });
	checkpoints.onToolEnd("t1", "edit", { content: [{ type: "text", text: "ok" }] }, false);
	checkpoints.onAgentEnd();
	checkpoints.onUserPrompt("Second prompt");
	checkpoints.onAssistantEnd([{ type: "text", text: "Done" }]);
	checkpoints.onAgentEnd();

	const fuzzy = new FuzzyCommandEngine({
		getCommands: () => [],
		getModels: () => [],
		getCheckpoints: () => checkpoints.getAll(),
	});
	const view = new LazyPiWorkspaceView({
		tui: { terminal: { columns: 130, rows: 30 }, requestRender() {} } as any,
		checkpoints,
		extensions: {
			getSkills: () => [{ name: "s1", description: "Skill 1", scope: "global", source: "s", filePath: "/s", enabled: true, canPersistToSettings: false }],
			getPlugins: () => [{ id: "p1", name: "plug1", type: "npm", version: "1.0", scope: "user", description: "Plug", tools: [], estimatedTokens: 0, enabled: true, isSelf: false, requiresReloadForUi: false }],
			getPendingChangeCount: () => 0,
			getCounts: () => ({ enabledSkills: 1, totalSkills: 1, enabledPlugins: 1, totalPlugins: 1 }),
			toggleSkill: () => ({ ok: true, enabled: true, message: "" }),
			togglePlugin: () => ({ ok: true, enabled: true, message: "" }),
			setAllSkills() {},
			setAllPlugins() {},
		} as any,
		fuzzy,
		extensionsCollapsed: false,
		extensionsTab: "skills",
		callbacks: {
			onSubmitPrompt() {},
			onToggleZen() {},
			onToggleExtCollapse() {},
			onExtensionsTabChange() {},
			onPinCheckpoint() {},
			onRefreshAll() {},
			onReloadSession() {},
			onAbortStreaming() {},
			getSessionMeta: () => ({
				cwd: "/repo",
				cwdLabel: "~/repo",
				modelLabel: "gemini-4-neon",
				thinkingLevel: "high",
				contextLabel: "ctx 10%",
				costLabel: "$0.01",
				streaming: false,
				git: { branch: "main", dirty: false, added: 0, removed: 0, modifiedFiles: 0, diffs: [] },
			}),
		},
	});

	// In [4] Output: pressing ']' moves from Transcript -> Diff WITHOUT changing selected checkpoint c02!
	view.focusPane("output");
	view.render(130);
	assert.equal(view.getSelectedCheckpointId(), "c02");
	view.handleInput("]");
	const diffPlain = stripAnsi(view.render(130).join("\n"));
	assert.equal(view.getSelectedCheckpointId(), "c02", "']' must NOT change checkpoint from Output pane");
	assert.ok(diffPlain.includes("All changed (1)"), "']' should switch [4] Output from Transcript to Diff");

	// Pressing '[' moves back from Diff -> Transcript
	view.handleInput("[");
	const transPlain = stripAnsi(view.render(130).join("\n"));
	assert.ok(transPlain.includes("First prompt"), "'[' should switch [4] Output back to Transcript");

	// In [3] Skills - Plugins: ']' switches from Skills to Plugins
	view.focusPane("extensions");
	view.handleInput("]");
	const plugPlain = stripAnsi(view.render(130).join("\n"));
	assert.ok(plugPlain.includes("plug1"), "']' should switch [3] from Skills to Plugins");

	// In [2] Checkpoints: ']' switches sub-tab All -> Code (only c01 has diffs), while j/k moves checkpoints!
	view.focusPane("checkpoints");
	view.handleInput("]");
	view.render(130);
	assert.equal(view.getSelectedCheckpointId(), "c01", "']' in [2] should switch to Code sub-tab");
	view.handleInput("["); // back to Checkpoints (All)
	view.render(130);
	assert.equal(view.getSelectedCheckpointId(), "c01");
	view.handleInput("j"); // move down in [2] Checkpoints -> c02
	assert.equal(view.getSelectedCheckpointId(), "c02");
	view.handleInput("k"); // move up in [2] Checkpoints -> c01
	assert.equal(view.getSelectedCheckpointId(), "c01");
});

test("Transcript renders color-coded Pi markdown with zero forced RGB backgrounds, and [3] Skills cycles states, scopes, and color-coded groups/sorting", () => {
	const checkpoints = new CheckpointStore();
	checkpoints.onUserPrompt("Explain `highlightCode`");
	checkpoints.onAssistantEnd([
		{
			type: "text",
			text: "# Summary\n\nUse **bold** and `inlineCode` cleanly.\n\n```ts\nconst answer: number = 42;\n```\n\n- item one",
		},
	]);
	checkpoints.onAgentEnd();

	let skillScope: "project" | "global" = "project";
	let skillSort: "alpha" | "group" = "group";
	const skills: Array<{
		name: string;
		description: string;
		scope: "global";
		source: string;
		filePath: string;
		group: string;
		groupColor: string;
		state: "enabled" | "model-disabled" | "disabled";
		stateSource: "project" | "global" | "default";
		sourceDefaultDisabled: boolean;
		enabled: boolean;
		canPersistToSettings: boolean;
	}> = [
		{
			name: "zeta-ui",
			description: "UI polish",
			scope: "global",
			source: "auto",
			filePath: "/skills/zeta-ui/SKILL.md",
			group: "emil",
			groupColor: "\x1b[36m",
			state: "enabled",
			stateSource: "default",
			sourceDefaultDisabled: false,
			enabled: true,
			canPersistToSettings: true,
		},
		{
			name: "alpha-plan",
			description: "Planning",
			scope: "global",
			source: "auto",
			filePath: "/skills/alpha-plan/SKILL.md",
			group: "pstack",
			groupColor: "\x1b[35m",
			state: "model-disabled",
			stateSource: "global",
			sourceDefaultDisabled: true,
			enabled: true,
			canPersistToSettings: true,
		},
	];

	const view = new LazyPiWorkspaceView({
		tui: { terminal: { columns: 132, rows: 32 }, requestRender() {} } as any,
		checkpoints,
		extensions: {
			getSkills: () => skills,
			getPlugins: () => [],
			getSkillScope: () => skillScope,
			getSkillSort: () => skillSort,
			setSkillScope: (next: "project" | "global") => {
				skillScope = next;
			},
			setSkillSort: (next: "alpha" | "group") => {
				skillSort = next;
			},
			cycleSkill: (name: string) => {
				const s = skills.find((x) => x.name === name)!;
				s.state =
					s.state === "enabled"
						? "model-disabled"
						: s.state === "model-disabled"
							? "disabled"
							: "enabled";
				s.stateSource = skillScope;
				s.enabled = s.state !== "disabled";
				return { ok: true, enabled: s.enabled, state: s.state, message: `${name} -> ${s.state}` };
			},
			getPendingChangeCount: () => 0,
			getCounts: () => ({
				enabledSkills: skills.filter((s) => s.state === "enabled").length,
				totalSkills: skills.length,
				enabledPlugins: 0,
				totalPlugins: 0,
			}),
			toggleSkill: () => ({ ok: true, enabled: true, message: "" }),
			togglePlugin: () => ({ ok: true, enabled: true, message: "" }),
			setAllSkills() {},
			setAllPlugins() {},
		} as any,
		fuzzy: new FuzzyCommandEngine({ getCommands: () => [], getModels: () => [], getCheckpoints: () => checkpoints.getAll() }),
		extensionsCollapsed: false,
		extensionsTab: "skills",
		callbacks: {
			onSubmitPrompt() {},
			onToggleZen() {},
			onToggleExtCollapse() {},
			onExtensionsTabChange() {},
			onPinCheckpoint() {},
			onRefreshAll() {},
			onReloadSession() {},
			onAbortStreaming() {},
			getSessionMeta: () => ({
				cwd: "/repo",
				cwdLabel: "~/repo",
				modelLabel: "gemini-4-neon",
				thinkingLevel: "high",
				contextLabel: "ctx 10%",
				costLabel: "$0.01",
				streaming: false,
				git: { branch: "main", dirty: false, added: 0, removed: 0, modifiedFiles: 0, diffs: [] },
			}),
		},
	});

	// 1. Transcript has ANSI color-coded headings, inline code, and syntax-highlighted code blocks, with zero forced RGB bg!
	const rawTranscript = view.render(132).join("\n");
	assert.equal(rawTranscript.includes("\x1b[48;2;"), false, "no forced RGB backgrounds allowed");
	assert.ok(rawTranscript.includes("\x1b[33m") && rawTranscript.includes("Summary"), "heading should be color-coded");
	assert.ok(rawTranscript.includes("\x1b[35m") && rawTranscript.includes("inlineCode"), "inline code should be color-coded");
	assert.ok(rawTranscript.includes("const") && rawTranscript.includes("42"), "code block should render");

	// 2. Focus [3] Skills: grouped sort shows color-coded group headers ('emil', 'pstack')
	view.focusPane("extensions");
	const groupedRaw = view.render(132).join("\n");
	const groupedPlain = stripAnsi(groupedRaw);
	assert.ok(groupedPlain.includes("Project (t)"));
	assert.ok(groupedPlain.includes("Group (s)"));
	assert.ok(groupedPlain.includes("emil (1)"));
	assert.ok(groupedPlain.includes("pstack (1)"));
	assert.ok(groupedRaw.includes("\x1b[36m") && groupedRaw.includes("\x1b[35m"), "groups use distinct ANSI colors");

	// 3. Pressing Space cycles skill state: enabled -> model-disabled -> disabled -> enabled (Tab moves focus)!
	assert.equal(skills[0]!.state, "enabled"); // zeta-ui is first under 'emil' group!
	view.handleInput(" ");
	assert.equal(skills[0]!.state, "model-disabled");
	view.handleInput(" ");
	assert.equal(skills[0]!.state, "disabled");
	view.handleInput(" ");
	assert.equal(skills[0]!.state, "enabled");
	// Tab must NOT cycle skill state anymore — it cycles pane focus cleanly
	view.handleInput("\t");
	assert.equal(skills[0]!.state, "enabled");
	view.focusPane("extensions");

	// 4. 't' toggles Project <-> Global scope; 's' toggles Group <-> A-Z alphabetical sort!
	view.handleInput("t");
	assert.equal(skillScope, "global");
	view.handleInput("s");
	assert.equal(skillSort, "alpha");
	const alphaPlain = stripAnsi(view.render(132).join("\n"));
	assert.ok(alphaPlain.includes("Global (t)"));
	assert.ok(alphaPlain.includes("A-Z (s)"));
	// In alphabetical order, alpha-plan appears before zeta-ui!
	assert.ok(alphaPlain.indexOf("alpha-plan") < alphaPlain.indexOf("zeta-ui"));
});

test("Transcript displays live thinking preview, live unclosed code blocks, and auto-scrolls tail while streaming", () => {
	const checkpoints = new CheckpointStore();
	checkpoints.onUserPrompt("Previous completed turn");
	checkpoints.onAssistantEnd([
		{ type: "text", text: Array.from({ length: 20 }, (_, i) => `Old line ${i + 1}`).join("\n") },
	]);
	checkpoints.onAgentEnd();

	const view = new LazyPiWorkspaceView({
		tui: { terminal: { columns: 120, rows: 20 }, requestRender() {} } as any,
		checkpoints,
		extensions: {
			getSkills: () => [],
			getPlugins: () => [],
			getPendingChangeCount: () => 0,
			getCounts: () => ({ enabledSkills: 0, totalSkills: 0, enabledPlugins: 0, totalPlugins: 0 }),
			toggleSkill: () => ({ ok: true, enabled: true, message: "" }),
			togglePlugin: () => ({ ok: true, enabled: true, message: "" }),
			setAllSkills() {},
			setAllPlugins() {},
		} as any,
		fuzzy: new FuzzyCommandEngine({ getCommands: () => [], getModels: () => [], getCheckpoints: () => checkpoints.getAll() }),
		extensionsCollapsed: true,
		extensionsTab: "skills",
		callbacks: {
			onSubmitPrompt() {},
			onToggleZen() {},
			onToggleExtCollapse() {},
			onExtensionsTabChange() {},
			onPinCheckpoint() {},
			onRefreshAll() {},
			onReloadSession() {},
			onAbortStreaming() {},
			getSessionMeta: () => ({
				cwd: "/repo",
				cwdLabel: "~/repo",
				modelLabel: "gemini-4-neon",
				thinkingLevel: "high",
				contextLabel: "ctx 12%",
				costLabel: "$0.01",
				streaming: true,
				git: { branch: "main", dirty: false, added: 0, removed: 0, modifiedFiles: 0, diffs: [] },
			}),
		},
	});

	// Scroll to top of old turn first, then start a brand-new streaming turn
	view.render(120);
	view.focusPane("output");
	view.handleInput("g");
	view.render(120);
	assert.equal(view.getOutputScroll(), 0);

	// New turn starts -> onNewTurnStarted() snaps to live tail and shows live thinking tokens
	checkpoints.onUserPrompt("Stream live code");
	view.onNewTurnStarted();
	checkpoints.onAssistantStart([]);
	checkpoints.onAssistantUpdate([], { type: "thinking_delta", delta: "Planning the streaming fix" });
	view.onCheckpointsChanged();

	const thinkingPlain = stripAnsi(view.render(120).join("\n"));
	assert.ok(thinkingPlain.includes("◆ Thinking…"), "should show live thinking indicator");
	assert.ok(thinkingPlain.includes("Planning the streaming fix"), "should show live thinking snippet");
	assert.ok(view.getOutputScroll() > 0, "should auto-scroll to live tail on new turn");

	// Stream an unclosed TypeScript code block token-by-token -> auto-scrolls & renders cleanly
	const partialCode = "Here is the code:\n\n```ts\nconst streamedToken = 123;";
	checkpoints.onAssistantUpdate([{ type: "text", text: partialCode }]);
	view.onCheckpointsChanged();
	const codePlain = stripAnsi(view.render(120).join("\n"));
	assert.ok(codePlain.includes("streamedToken"), "should show live streamed code token");
	assert.ok(codePlain.includes("◆ Streaming…"), "should show live streaming indicator");
});

test("Pi submenus (/settings, /model, /supi-settings) render inside LazyPi modal and fire onSubmenuClosed cleanly", () => {
	const checkpoints = new CheckpointStore();
	let submenuOpen = true;
	let closedCount = 0;
	let forwardedMouse = false;

	const fakeSubmenu = {
		render: (w: number) => [
			"→ Auto-compact: enabled".slice(0, w),
			"  Theme: terminal-native".slice(0, w),
		],
		invalidate() {},
		handleMouse() {
			forwardedMouse = true;
			return { handled: true, render: true };
		},
	};

	const view = new LazyPiWorkspaceView({
		tui: { terminal: { columns: 120, rows: 24 }, requestRender() {} } as any,
		checkpoints,
		extensions: {
			getSkills: () => [],
			getPlugins: () => [],
			getPendingChangeCount: () => 0,
			getCounts: () => ({ enabledSkills: 0, totalSkills: 0, enabledPlugins: 0, totalPlugins: 0 }),
			toggleSkill: () => ({ ok: true, enabled: true, message: "" }),
			togglePlugin: () => ({ ok: true, enabled: true, message: "" }),
			setAllSkills() {},
			setAllPlugins() {},
		} as any,
		fuzzy: new FuzzyCommandEngine({ getCommands: () => [], getModels: () => [], getCheckpoints: () => [] }),
		extensionsCollapsed: true,
		extensionsTab: "skills",
		callbacks: {
			onSubmitPrompt() {},
			onToggleZen() {},
			onToggleExtCollapse() {},
			onExtensionsTabChange() {},
			onPinCheckpoint() {},
			onRefreshAll() {},
			onReloadSession() {},
			onAbortStreaming() {},
			getActiveSubmenu: () =>
				submenuOpen ? { component: fakeSubmenu, title: "/settings" } : undefined,
			onSubmenuClosed: () => {
				closedCount++;
			},
			getSessionMeta: () => ({
				cwd: "/repo",
				cwdLabel: "~/repo",
				modelLabel: "gemini-4-neon",
				thinkingLevel: "high",
				contextLabel: "ctx 10%",
				costLabel: "$0.00",
				streaming: false,
				git: { branch: "main", dirty: false, added: 0, removed: 0, modifiedFiles: 0, diffs: [] },
			}),
		},
	});

	// While submenu is open, it renders framed inside LazyPi on top of LazyPi's panels!
	const openPlain = stripAnsi(view.render(120).join("\n"));
	assert.ok(openPlain.includes("Pi · /settings"));
	assert.ok(openPlain.includes("Auto-compact: enabled"));
	assert.ok(openPlain.includes("[1] Status"), "LazyPi stays visible behind the submenu modal");

	// Mouse clicks inside modal forward to the submenu component
	view.handleMouse({
		type: "click",
		button: "left",
		x: 50,
		y: 12,
		screenX: 50,
		screenY: 12,
		width: 120,
		height: 24,
		shift: false,
		alt: false,
		ctrl: false,
	});
	assert.equal(forwardedMouse, true);

	// Closing the submenu removes modal and calls onSubmenuClosed once
	submenuOpen = false;
	const closedPlain = stripAnsi(view.render(120).join("\n"));
	assert.equal(closedPlain.includes("Pi · /settings"), false);
	assert.equal(closedCount, 1);
});

test("Skill inspector displays color-coded SKILL.md content below controls and scrolls with Shift+J/K", () => {
	const dir = mkdtempSync(join(tmpdir(), "lazypi-skill-preview-"));
	const skillPath = join(dir, "SKILL.md");
	const longBody = Array.from({ length: 30 }, (_, i) => `- Instruction step ${i + 1}`).join("\n");
	writeFileSync(
		skillPath,
		`---\nname: demo-skill\ndescription: Demo skill\n---\n\n# Demo Heading\n\nUse \`demoCmd\` carefully.\n\n${longBody}\n`,
	);

	try {
		const checkpoints = new CheckpointStore();
		const view = new LazyPiWorkspaceView({
			tui: { terminal: { columns: 132, rows: 28 }, requestRender() {} } as any,
			checkpoints,
			extensions: {
				getSkills: () => [
					{
						name: "demo-skill",
						description: "Demo skill",
						scope: "global",
						source: "auto",
						filePath: skillPath,
						group: "local",
						groupColor: "\x1b[36m",
						state: "enabled",
						stateSource: "default",
						sourceDefaultDisabled: false,
						enabled: true,
						canPersistToSettings: true,
					},
				],
				getPlugins: () => [],
				getSkillScope: () => "project",
				getSkillSort: () => "group",
				getPendingChangeCount: () => 0,
				getCounts: () => ({ enabledSkills: 1, totalSkills: 1, enabledPlugins: 0, totalPlugins: 0 }),
				toggleSkill: () => ({ ok: true, enabled: true, message: "" }),
				togglePlugin: () => ({ ok: true, enabled: true, message: "" }),
				setAllSkills() {},
				setAllPlugins() {},
			} as any,
			fuzzy: new FuzzyCommandEngine({ getCommands: () => [], getModels: () => [], getCheckpoints: () => [] }),
			extensionsCollapsed: false,
			extensionsTab: "skills",
			callbacks: {
				onSubmitPrompt() {},
				onToggleZen() {},
				onToggleExtCollapse() {},
				onExtensionsTabChange() {},
				onPinCheckpoint() {},
				onRefreshAll() {},
				onReloadSession() {},
				onAbortStreaming() {},
				getSessionMeta: () => ({
					cwd: "/repo",
					cwdLabel: "~/repo",
					modelLabel: "gemini-4-neon",
					thinkingLevel: "high",
					contextLabel: "ctx 10%",
					costLabel: "$0.00",
					streaming: false,
					git: { branch: "main", dirty: false, added: 0, removed: 0, modifiedFiles: 0, diffs: [] },
				}),
			},
		});

		view.focusPane("extensions");
		const initialRaw = view.render(132).join("\n");
		const initialPlain = stripAnsi(initialRaw);

		// Appears under metadata, strips frontmatter, and color-codes SKILL.md markdown
		const metaPos = initialPlain.indexOf("Path");
		const mdPos = initialPlain.lastIndexOf("SKILL.md");
		assert.ok(metaPos > 0 && mdPos > metaPos, "SKILL.md content must appear below skill metadata");
		assert.ok(initialPlain.includes("Demo Heading"));
		assert.ok(initialPlain.includes("demoCmd"));
		assert.equal(initialPlain.includes("name: demo-skill"), false, "YAML frontmatter should be stripped");
		assert.ok(initialPlain.includes("Enter read"));
		assert.equal(view.isExtInspectorFocused(), false);

		// Press Enter -> focuses [4] Skill reader; j/k scroll line-by-line, Esc brings focus back to [3]!
		view.handleInput("\r");
		assert.equal(view.isExtInspectorFocused(), true);
		const focusedPlain = stripAnsi(view.render(132).join("\n"));
		assert.ok(focusedPlain.includes("Esc back to [3]"));

		// Scroll down with j/k inside focused Skill panel
		view.handleInput("jjjjj");
		assert.equal(view.getExtInspectorScroll(), 5);
		view.handleInput("k");
		assert.equal(view.getExtInspectorScroll(), 4);

		// Shift+J scrolls full page to lower steps
		view.handleInput("J");
		const scrolledPlain = stripAnsi(view.render(132).join("\n"));
		assert.ok(scrolledPlain.includes("Instruction step 20") || scrolledPlain.includes("Instruction step 25"));

		// Esc returns focus cleanly back to [3] Skills!
		view.handleInput("\x1b");
		assert.equal(view.isExtInspectorFocused(), false);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});


test("Raw tab displays full untruncated prompts, thinking, tool args & outputs, and both Transcript and Raw have a movable cursor", () => {
	const checkpoints = new CheckpointStore();
	const longPrompt = Array.from({ length: 10 }, (_, i) => `Prompt line ${i + 1}`).join("\n");
	const longToolOut = Array.from({ length: 50 }, (_, i) => `Tool out line ${i + 1}`).join("\n");

	checkpoints.onUserPrompt(longPrompt);
	checkpoints.onAssistantUpdate([], { type: "thinking_delta", delta: "Deep reasoning step A\nDeep reasoning step B" });
	checkpoints.onAssistantEnd([], undefined);
	checkpoints.onToolStart("tc1", "bash", { command: "echo raw-arg-check", cwd: "/repo" });
	checkpoints.onToolEnd("tc1", "bash", { content: [{ type: "text", text: longToolOut }] }, false);
	checkpoints.onAssistantEnd([{ type: "text", text: "First turn assistant reply." }]);
	checkpoints.onAgentEnd();

	checkpoints.onUserPrompt("Second turn prompt");
	checkpoints.onAssistantEnd([{ type: "text", text: "Second turn reply." }]);
	checkpoints.onAgentEnd();

	let disableCalls = 0;
	const copied: string[] = [];
	const fuzzy = new FuzzyCommandEngine({
		getCommands: () => [],
		getModels: () => [],
		getCheckpoints: () => checkpoints.getAll(),
	});
	const view = new LazyPiWorkspaceView({
		tui: { terminal: { columns: 130, rows: 32 }, requestRender() {} } as any,
		checkpoints,
		extensions: {
			getSkills: () => [],
			getPlugins: () => [],
			getPendingChangeCount: () => 0,
			getCounts: () => ({ enabledSkills: 0, totalSkills: 0, enabledPlugins: 0, totalPlugins: 0 }),
		} as any,
		fuzzy,
		callbacks: {
			onSubmitPrompt() {},
			onToggleZen() {},
			onDisableLazyPi() {
				disableCalls++;
			},
			onToggleExtCollapse() {},
			onExtensionsTabChange() {},
			onPinCheckpoint() {},
			onRefreshAll() {},
			onReloadSession() {},
			onAbortStreaming() {},
			onCopyText(t) {
				copied.push(t);
			},
			getSessionMeta: () => ({
				cwdLabel: "~/repo",
				modelLabel: "gemini-4-neon",
				thinkingLevel: "high",
				contextLabel: "ctx 10%",
				costLabel: "$0.01",
				streaming: false,
				git: { branch: "main", dirty: false, added: 0, removed: 0, modifiedFiles: 0, diffs: [] },
			}),
		},
	});

	try {
		const cleanScreen = stripAnsi(view.render(130).join("\n"));
		assert.ok(cleanScreen.includes("Raw"), "5th tab Raw should be visible in [4]");
		assert.ok(cleanScreen.includes("Prompt line 6"));
		assert.equal(cleanScreen.includes("Prompt line 10"), false, "Clean Transcript truncates prompt after 6 lines");
		assert.equal(cleanScreen.includes("Deep reasoning step A"), false);

		view.focusPane("output");
		view.handleInput("g");
		const focusedTranscriptRaw = view.render(130).join("\n");
		assert.ok(
			focusedTranscriptRaw.includes(DEFAULT_DIFF_CURSOR_BG),
			"Focused Transcript should render review-style row highlight instead of arrow cursor",
		);
		assert.equal(view.getTranscriptCursor(), 0);
		assert.equal(view.getSelectedCheckpointId(), "c01");
		view.handleInput("j");
		view.handleInput("j");
		const movedScreen = stripAnsi(view.render(130).join("\n"));
		assert.equal(view.getTranscriptCursor(), 2);
		assert.ok(movedScreen.includes("L3/"), "bottom metadata should show L3/<total> cursor line");

		view.handleInput("r");
		assert.equal(view.getOutputTab(), "raw");
		view.handleInput("g");
		const rawTopAnsi = view.render(130).join("\n");
		const rawTop = stripAnsi(rawTopAnsi);
		assert.ok(
			rawTopAnsi.includes(DEFAULT_DIFF_CURSOR_BG),
			"Focused Raw view should render review-style row highlight instead of arrow cursor",
		);
		assert.ok(rawTop.includes("Prompt line 10"), "Raw view must show full untruncated user prompt");
		assert.ok(rawTop.includes("◆ Thinking") && rawTop.includes("Deep reasoning step B"));
		assert.ok(rawTop.includes("echo raw-arg-check"), "Raw view must show tool arguments");

		view.handleInput("J");
		view.handleInput("J");
		view.handleInput("J");
		const rawLower = stripAnsi(view.render(130).join("\n"));
		assert.ok(rawLower.includes("Tool out line 50"), "Raw view must show all 50 lines of tool output");
		assert.ok(view.getTranscriptCursor() > 0);

		view.handleInput("G");
		const rawBottom = stripAnsi(view.render(130).join("\n"));
		assert.equal(view.getSelectedCheckpointId(), "c02");
		assert.ok(rawBottom.includes("Second turn reply."));
		const bottomCursor = view.getTranscriptCursor();
		assert.ok(bottomCursor > 0);
		view.handleInput("k");
		view.render(130);
		assert.equal(view.getTranscriptCursor(), bottomCursor - 1, "k from last line must move cursor up by 1 and NOT snap back on render");
		view.handleInput("k");
		view.render(130);
		assert.equal(view.getTranscriptCursor(), bottomCursor - 2);
		view.handleInput("j");
		view.handleInput("j");
		view.render(130);
		assert.equal(view.getTranscriptCursor(), bottomCursor, "j back to last line restores bottom cursor");

		view.handleInput("g");
		view.render(130);
		view.handleInput("y");
		assert.equal(copied.length, 1);
		assert.ok(copied[0]!.includes("THINKING:") && copied[0]!.includes("Tool out line 50"));

		// Tools tab also supports movable cursor with review-style row highlight
		view.handleInput("r"); // back to transcript
		view.handleInput("]"); // diff
		view.handleInput("]"); // tools
		assert.equal(view.getOutputTab(), "tools");
		const toolsTopAnsi = view.render(130).join("\n");
		assert.ok(
			toolsTopAnsi.includes(DEFAULT_DIFF_CURSOR_BG),
			"Focused Tools tab should render review-style row highlight",
		);
		view.handleInput("j");
		assert.equal(view.getTranscriptCursor(), 1, "j in Tools tab should move line cursor");

		view.handleInput("Q");
		assert.equal(disableCalls, 1);
	} finally {
		view.dispose();
	}
});


test("pressing n in [2] Checkpoints opens fork name modal and submits onForkCheckpoint (f unbound)", () => {
	const checkpoints = new CheckpointStore();
	checkpoints.onUserPrompt("First checkpoint");
	checkpoints.onAssistantEnd([{ type: "text", text: "Done 1" }]);
	checkpoints.onAgentEnd();
	checkpoints.onUserPrompt("Second checkpoint");
	checkpoints.onAssistantEnd([{ type: "text", text: "Done 2" }]);
	checkpoints.onAgentEnd();

	const forks: Array<{ id: string; name: string }> = [];
	const fuzzy = new FuzzyCommandEngine({
		getCommands: () => [],
		getModels: () => [],
		getCheckpoints: () => checkpoints.getAll(),
	});
	const view = new LazyPiWorkspaceView({
		tui: { terminal: { columns: 120, rows: 30 }, requestRender() {} } as any,
		checkpoints,
		extensions: {
			getSkills: () => [],
			getPlugins: () => [],
			getPendingChangeCount: () => 0,
			getCounts: () => ({ enabledSkills: 0, totalSkills: 0, enabledPlugins: 0, totalPlugins: 0 }),
		} as any,
		fuzzy,
		callbacks: {
			onSubmitPrompt() {},
			onToggleZen() {},
			onToggleExtCollapse() {},
			onExtensionsTabChange() {},
			onPinCheckpoint() {},
			onForkCheckpoint(id, name) {
				forks.push({ id, name });
			},
			onRefreshAll() {},
			onReloadSession() {},
			onAbortStreaming() {},
			getSessionMeta: () => ({
				cwdLabel: "~/repo",
				modelLabel: "gemini-4-neon",
				thinkingLevel: "high",
				contextLabel: "ctx 10%",
				costLabel: "$0.01",
				streaming: false,
				git: { branch: "main", dirty: false, added: 0, removed: 0, modifiedFiles: 0, diffs: [] },
			}),
		},
	});

	try {
		view.focusPane("checkpoints");
		view.handleInput("k"); // select c01
		assert.equal(view.getSelectedCheckpointId(), "c01");

		// Press f -> does NOT open Fork modal (unified under n)
		view.handleInput("f");
		assert.equal(view.isForkModalOpen(), false);

		// Press n -> opens Fork modal
		view.handleInput("n");
		assert.equal(view.isForkModalOpen(), true);
		const modalPlain = stripAnsi(view.render(120).join("\n"));
		assert.ok(modalPlain.includes("Fork Checkpoint c01"));
		assert.ok(modalPlain.includes("Name") && !modalPlain.includes("From"));

		// Esc cancels without forking
		view.handleInput("\x1b");
		assert.equal(view.isForkModalOpen(), false);
		assert.equal(forks.length, 0);

		// Press n again, type custom conversation name, press Enter
		view.handleInput("n");
		for (const ch of "try-oauth") view.handleInput(ch);
		const typedPlain = stripAnsi(view.render(120).join("\n"));
		assert.ok(typedPlain.includes("try-oauth"));
		view.handleInput("\r");

		assert.equal(view.isForkModalOpen(), false);
		assert.deepEqual(forks, [{ id: "c01", name: "try-oauth" }]);
	} finally {
		view.dispose();
	}
});


test("Forks sub-tab in [2] renders fork tree, previews highlighted fork in [4], switches on Enter, and renames on r", () => {
	const checkpoints = new CheckpointStore();
	checkpoints.onUserPrompt("Current turn");
	checkpoints.onAssistantEnd([{ type: "text", text: "Current reply" }]);
	checkpoints.onAgentEnd();

	const forkCheckpoints = new CheckpointStore();
	forkCheckpoints.onUserPrompt("Alt fork prompt");
	forkCheckpoints.onAssistantEnd([{ type: "text", text: "Alt fork detailed reply" }]);
	forkCheckpoints.onAgentEnd();

	const forks = [
		{ path: "/s/root.jsonl", id: "root", name: "root-session", createdMs: 1000, modifiedMs: 2000, messageCount: 2, firstMessage: "Current turn", depth: 0, prefix: "", isCurrent: true },
		{ path: "/s/alt.jsonl", id: "alt", name: "alt-approach", explicitName: "alt-approach", parentSessionPath: "/s/root.jsonl", createdMs: 1500, modifiedMs: 3000, messageCount: 4, firstMessage: "Alt fork prompt", depth: 1, prefix: "└─ ", isCurrent: false },
	];

	const switched: string[] = [];
	const renamed: Array<{ path: string; name: string; isCurrent: boolean }> = [];
	const fuzzy = new FuzzyCommandEngine({ getCommands: () => [], getModels: () => [], getCheckpoints: () => checkpoints.getAll() });
	const view = new LazyPiWorkspaceView({
		tui: { terminal: { columns: 130, rows: 32 }, requestRender() {} } as any,
		checkpoints,
		extensions: { getSkills: () => [], getPlugins: () => [], getPendingChangeCount: () => 0, getCounts: () => ({ enabledSkills: 0, totalSkills: 0, enabledPlugins: 0, totalPlugins: 0 }) } as any,
		fuzzy,
		callbacks: {
			onSubmitPrompt() {},
			onToggleZen() {},
			onToggleExtCollapse() {},
			onExtensionsTabChange() {},
			onPinCheckpoint() {},
			getForkTree: () => forks,
			getForkPreviewCheckpoints: (p) => (p === "/s/alt.jsonl" ? forkCheckpoints.getAll() : []),
			onSwitchFork: (p) => switched.push(p),
			onRenameFork: (path, name, isCurrent) => renamed.push({ path, name, isCurrent }),
			onRefreshAll() {},
			onReloadSession() {},
			onAbortStreaming() {},
			getSessionMeta: () => ({ cwdLabel: "~/repo", modelLabel: "gemini-4-neon", thinkingLevel: "high", contextLabel: "ctx 10%", costLabel: "$0.01", streaming: false, git: { branch: "main", dirty: false, added: 0, removed: 0, modifiedFiles: 0, diffs: [] } }),
		},
	});

	try {
		view.focusPane("checkpoints");
		view.handleInput("[");
		assert.equal(view.getCheckpointFilter(), "forks");

		const initialPlain = stripAnsi(view.render(130).join("\n"));
		assert.ok(initialPlain.includes("Forks"), "Forks tab should appear in [2]");
		assert.ok(initialPlain.includes("root-session") && initialPlain.includes("alt-approach"));
		assert.ok(initialPlain.includes("Current reply"), "Current fork renders live checkpoints");

		view.handleInput("j");
		const previewPlain = stripAnsi(view.render(130).join("\n"));
		assert.equal(view.getForkCursor(), 1);
		assert.ok(previewPlain.includes("⑂ Fork Preview"));
		assert.ok(previewPlain.includes("Alt fork detailed reply"));

		view.handleInput("r");
		assert.equal(view.isForkModalOpen(), true);
		for (let i = 0; i < 12; i++) view.handleInput("\x7f");
		for (const ch of "oauth-v2") view.handleInput(ch);
		view.handleInput("\r");
		assert.equal(view.isForkModalOpen(), false);
		assert.deepEqual(renamed, [{ path: "/s/alt.jsonl", name: "oauth-v2", isCurrent: false }]);

		view.handleInput("\r");
		assert.deepEqual(switched, ["/s/alt.jsonl"]);
	} finally {
		view.dispose();
	}
});

test("Context treemap tab sits between Thinking and Raw in [4] and Zen, supports drill-down and Window toggle", () => {
	const checkpoints = new CheckpointStore();
	checkpoints.onUserPrompt("Initial short prompt");
	checkpoints.onAssistantEnd([{ type: "text", text: "Short reply." }]);
	checkpoints.onAgentEnd();

	checkpoints.onUserPrompt("Inspect context usage");
	checkpoints.onAssistantEnd([{ type: "text", text: "Checking where context tokens go." }]);
	checkpoints.onAgentEnd();

	const fuzzy = new FuzzyCommandEngine({
		getCommands: () => [],
		getModels: () => [],
		getCheckpoints: () => checkpoints.getAll(),
	});
	const view = new LazyPiWorkspaceView({
		tui: { terminal: { columns: 130, rows: 32 }, requestRender() {} } as any,
		checkpoints,
		extensions: {
			getSkills: () => [
				{
					id: "s1",
					name: "obscura",
					path: "/a/obscura/SKILL.md",
					source: "user",
					group: "browser",
					groupColor: "\x1b[36m",
					enabled: true,
					state: "enabled",
					effectiveState: "enabled",
				},
			],
			getPlugins: () => [],
			getMcpServers: () => [],
			getPendingChangeCount: () => 0,
			getCounts: () => ({ enabledSkills: 1, totalSkills: 1, enabledPlugins: 0, totalPlugins: 0 }),
		} as any,
		fuzzy,
		callbacks: {
			onSubmitPrompt() {},
			onToggleZen() {},
			onToggleExtCollapse() {},
			onExtensionsTabChange() {},
			onPinCheckpoint() {},
			onRefreshAll() {},
			onReloadSession() {},
			onAbortStreaming() {},
			getContextSnapshot: (targetCkpt) =>
				targetCkpt?.id === "c01"
					? {
							reportedTokens: 20000,
							contextWindow: 200000,
							estimatedUsedTokens: 20000,
							usedTokens: 20000,
							freeTokens: 180000,
							checkpointId: "c01",
							checkpointIndex: 1,
							totalCheckpoints: 2,
							isLatestCheckpoint: false,
							categories: [
								{
									id: "system",
									label: "System Prompt",
									shortLabel: "System",
									tokens: 14000,
									color: "\x1b[36m",
								},
								{
									id: "skills",
									label: "Skills Catalog",
									shortLabel: "Skills",
									tokens: 6000,
									color: "\x1b[32m",
								},
							],
						}
					: {
							reportedTokens: 120000,
							contextWindow: 200000,
							estimatedUsedTokens: 120000,
							usedTokens: 120000,
							freeTokens: 80000,
							checkpointId: "c02",
							checkpointIndex: 2,
							totalCheckpoints: 2,
							isLatestCheckpoint: true,
							categories: [
								{
									id: "tool-calls",
									label: "Tool Calls",
									shortLabel: "Tools",
									tokens: 80000,
									color: "\x1b[33m",
									detail: "1 tool · 1 call",
									children: [
										{
											id: "tool:read",
											label: "read",
											tokens: 80000,
											color: "\x1b[33m",
											detail: "1 call",
										},
									],
								},
								{
									id: "skills",
									label: "Skills Catalog",
									shortLabel: "Skills",
									tokens: 24000,
									color: "\x1b[32m",
									detail: "1 visible",
									children: [
										{
											id: "skill:obscura",
											label: "obscura",
											tokens: 24000,
											color: "\x1b[36m",
										},
									],
								},
								{
									id: "system",
									label: "System Prompt",
									shortLabel: "System",
									tokens: 16000,
									color: "\x1b[36m",
								},
							],
						},
			getSessionMeta: () => ({
				cwdLabel: "~/repo",
				modelLabel: "gemini-4-neon",
				thinkingLevel: "high",
				contextLabel: "ctx 8%",
				costLabel: "$0.01",
				streaming: false,
				git: { branch: "main", dirty: false, added: 0, removed: 0, modifiedFiles: 0, diffs: [] },
			}),
		},
	});

	try {
		// Verify tab placement directly between Thinking and Raw in [4]
		const normalPlain = stripAnsi(view.render(130).join("\n"));
		assert.ok(
			normalPlain.includes("Thinking · Context · Raw"),
			"Panel [4] must place Context directly between Thinking and Raw",
		);

		// Press c in [4] to jump to Context treemap
		view.focusPane("output");
		view.handleInput("c");
		assert.equal(view.getOutputTab(), "context");

		// Tab cycling: Thinking <-> Context <-> Raw
		view.handleInput("]");
		assert.equal(view.getOutputTab(), "raw");
		view.handleInput("[");
		assert.equal(view.getOutputTab(), "context");
		view.handleInput("[");
		assert.equal(view.getOutputTab(), "thinking");
		view.handleInput("]");
		assert.equal(view.getOutputTab(), "context");

		// Default view shows remaining Free Context alongside used categories for latest checkpoint (c02)
		assert.equal(view.isContextWindowMode(), true);
		const ctxScreen = view.render(130);
		const ctxPlain = stripAnsi(ctxScreen.join("\n"));
		assert.ok(ctxPlain.includes("@c02"));
		assert.ok(ctxPlain.includes("Tool Calls"));
		assert.ok(ctxPlain.includes("Free Context"));
		assert.ok(ctxPlain.includes("Window (f)"));
		assert.equal(
			ctxScreen.some((l) => /\x1b\[48;(2|5);/.test(l)),
			false,
			"Context treemap must not emit forced RGB/256 backgrounds",
		);

		// Stepping back to c01 in [2] Checkpoints dynamically updates the treemap (90% free, no Tool Calls)
		view.focusPane("checkpoints");
		view.handleInput("k");
		assert.equal(view.getSelectedCheckpointId(), "c01");
		const c01Plain = stripAnsi(view.render(130).join("\n"));
		assert.ok(c01Plain.includes("@c01"), "Treemap should reflect selected checkpoint c01");
		assert.ok(c01Plain.includes("90% free"), "c01 should show 90% free context");
		assert.ok(!c01Plain.includes("Tool Calls"), "c01 should not show c02 Tool Calls");

		// Step forward back to c02
		view.handleInput("j");
		assert.equal(view.getSelectedCheckpointId(), "c02");
		view.focusPane("output");
		view.render(130);

		// Drill into Tool Calls with Enter, then zoom back out with Esc
		view.handleInput("\r");
		assert.deepEqual(view.getContextDrillPath(), ["tool-calls"]);
		const drilledPlain = stripAnsi(view.render(130).join("\n"));
		assert.ok(drilledPlain.includes("‹ Context › Tool Calls"));
		assert.ok(drilledPlain.includes("read"));

		view.handleInput("\x1b");
		assert.deepEqual(view.getContextDrillPath(), []);

		// j/k selects next tile; f toggles to Used-only mode ([f Used])
		view.handleInput("j");
		assert.equal(view.getContextSelectedIndex(), 1);
		view.handleInput("f");
		assert.equal(view.isContextWindowMode(), false);
		const usedPlain = stripAnsi(view.render(130).join("\n"));
		assert.ok(usedPlain.includes("Used (f)"));
		assert.ok(!usedPlain.includes("Free Context"));

		// Verify Zen mode header also places Context between Thinking and Raw
		view.setZenMode(true);
		const zenPlain = stripAnsi(view.render(130).join("\n"));
		assert.ok(
			zenPlain.includes("Thinking · Context · Raw"),
			"Zen header must place Context directly between Thinking and Raw",
		);
	} finally {
		view.dispose();
	}
});

test("[3] Skills pane provides clickable All skills toggle row and Shift+A shortcut to turn all skills off and back on", () => {
	const { view, skills } = makeHarness(140, 36);
	try {
		view.focusPane("extensions");
		const initialLines = view.render(140);
		const toggleRowY = initialLines.findIndex((l) => {
			const leftCol = stripAnsi(l).slice(0, 48);
			return leftCol.includes("All skills") && leftCol.includes("Off (A)");
		});
		assert.ok(toggleRowY > 0, "should render clickable All skills Off (A) toggle row");
		assert.equal(skills.some((s) => s.enabled), true);

		// Clicking the toggle row disables all skills at once
		view.handleMouse({
			type: "click",
			button: "left",
			x: 6,
			y: toggleRowY,
			screenX: 6,
			screenY: toggleRowY,
			width: 140,
			height: 36,
			shift: false,
			alt: false,
			ctrl: false,
		});
		assert.equal(skills.every((s) => !s.enabled), true);

		const offLines = view.render(140);
		const offRowPlain = stripAnsi(offLines[toggleRowY]!).slice(0, 48);
		assert.ok(
			offRowPlain.includes("0/2") && offRowPlain.includes("On (A)"),
			`expected All skills (0/2) On (A) row after disabling all, got: ${offRowPlain}`,
		);

		// Clicking again re-enables all skills
		view.handleMouse({
			type: "click",
			button: "left",
			x: 6,
			y: toggleRowY,
			screenX: 6,
			screenY: toggleRowY,
			width: 140,
			height: 36,
			shift: false,
			alt: false,
			ctrl: false,
		});
		assert.equal(skills.every((s) => s.enabled), true);

		// Shift+A in [3] Skills toggles all skills off and back on
		view.handleInput("A");
		assert.equal(skills.every((s) => !s.enabled), true);
		view.handleInput("A");
		assert.equal(skills.every((s) => s.enabled), true);

		// Shift+A while inspecting a skill in [4] Skill also toggles all skills off
		view.handleInput("\r");
		view.handleInput("A");
		assert.equal(skills.every((s) => !s.enabled), true);
	} finally {
		view.dispose();
	}
});

test("UI audit regressions: arrowRight badge, border clipping, Context focus/100%/warn, Skills column stability, Help spacing, Fork modal click, and Extensions 'a' key", () => {
	// 1. Prompt targetThreadLabel renders crisp arrowRight (never "undefined") and keeps streaming wave on right
	const fuzzy = new FuzzyCommandEngine({
		getCommands: () => [],
		getModels: () => [],
		getCheckpoints: () => [],
	});
	const prompt = new PromptInput(fuzzy);
	const promptBox = prompt.renderPromptBox({
		width: 80,
		focused: true,
		streaming: true,
		streamingPhase: "thinking",
		spinnerFrame: 1,
		targetThreadLabel: "auth-worker",
	});
	const promptTop = stripAnsi(promptBox[0]!);
	assert.equal(promptTop.includes("undefined"), false, "prompt border must never render undefined glyph");
	assert.ok(promptTop.includes("→ auth-worker"), `expected → auth-worker, got: ${promptTop}`);
	assert.ok(promptTop.includes("thinking"), "streaming badge should stay visible on right when targeting thread");

	// 2. renderBoxPane never clips ╮ or ╯ or erases title when rightLabel / bottomRight are long
	const narrowBox = renderBoxPane({
		title: "Preset · MCP Servers",
		rightLabel: "Space toggle · Ctrl+A all · Enter apply · Esc back",
		bottomLeft: "Info",
		bottomRight: "Very long bottom right metadata string here",
		width: 44,
		height: 4,
		focused: true,
		lines: ["body"],
	});
	assert.equal(visibleWidth(narrowBox[0]!), 44);
	assert.equal(visibleWidth(narrowBox[3]!), 44);
	assert.ok(stripAnsi(narrowBox[0]!).endsWith("╮"), "top right corner ╮ must remain intact");
	assert.ok(stripAnsi(narrowBox[0]!).includes("Preset"), "title must survive long rightLabel");
	assert.ok(stripAnsi(narrowBox[3]!).endsWith("╯"), "bottom right corner ╯ must remain intact");

	// 3. Context treemap: historical checkpoint gets accent ANSI (\x1b[33m), 100% renders " 100%" (no "100.%"), and unfocused omits inverse highlight
	const ctxSnap = {
		reportedTokens: 1000,
		contextWindow: 1000,
		estimatedUsedTokens: 1000,
		usedTokens: 1000,
		freeTokens: 0,
		checkpointId: "c01",
		checkpointIndex: 1,
		totalCheckpoints: 3,
		isLatestCheckpoint: false,
		categories: [
			{
				id: "system",
				label: "System Prompt",
				tokens: 1000,
				color: "\x1b[36m",
			},
		],
	};
	const unfocusedCtx = renderContextTreemapViewport({
		snapshot: ctxSnap,
		drillPath: [],
		selectedIndex: 0,
		showWindowFree: true,
		isFocused: false,
		startX: 0,
		startY: 0,
		width: 80,
		height: 12,
		hitRegions: [],
	});
	const unfocusedRaw = unfocusedCtx.lines.join("\n");
	const unfocusedPlain = stripAnsi(unfocusedRaw);
	assert.ok(unfocusedRaw.includes("\x1b[33m\x1b[1m@c01"), "historical checkpoint must render in amber accent");
	assert.equal(unfocusedPlain.includes("100.%"), false, "100% must not render with stray decimal point");
	assert.ok(unfocusedPlain.includes(" 100%"), `expected ' 100%', got:\n${unfocusedPlain}`);
	assert.equal(unfocusedRaw.includes("\x1b[7m"), false, "unfocused Context viewport must not emit inverse highlight");
	assert.equal(unfocusedPlain.includes("▌"), false, "unfocused Context selected row should not show redundant ▌ marker");
	assert.ok(unfocusedRaw.includes("\x1b[33m\x1b[1m"), "unfocused Context selected row should stay highlighted with accent+bold");

	// 4. [3] auto-minimizes when unfocused, expands when focused with column stability between list & inspector focus, Help modal key spacing, Fork modal click-inside, and 'a' enable-all in [3]
	const { view, skills } = makeHarness(140, 36);
	try {
		view.focusPane("checkpoints");
		assert.equal(view.isExtensionsEffectivelyCollapsed(), true, "[3] should auto-minimize when unfocused");
		const skillName = skills[0]!.name;

		view.focusPane("extensions");
		assert.equal(view.isExtensionsEffectivelyCollapsed(), false, "[3] should expand when focused");
		const focusedLines = view.render(140).map(stripAnsi);
		const focusedRow = focusedLines.find((l) => l.slice(0, 44).includes(skillName))!;
		const focusedCol = focusedRow.indexOf(skillName);

		// Press Enter to move focus to right-side SKILL.md inspector (list stays expanded, unfocused)
		view.handleInput("\r");
		const inspectorFocusedLines = view.render(140).map(stripAnsi);
		const unfocusedRow = inspectorFocusedLines.find((l) => l.slice(0, 44).includes(skillName))!;
		const unfocusedCol = unfocusedRow.indexOf(skillName);
		assert.equal(focusedCol, unfocusedCol, "skill name column must not shift horizontally on focus change");
		view.handleInput("\x1b"); // Esc back to [3] list

		// Pressing 'n' disables all skills, then 'a' enables all skills without stealing focus to prompt
		view.handleInput("n");
		assert.equal(skills.every((s) => !s.enabled), true);
		view.handleInput("a");
		assert.equal(skills.every((s) => s.enabled), true, "'a' in [3] Extensions should enable all skills");

		// Help modal has clean gap between Shift+⏎ · Alt+Enter and Insert newline
		view.handleInput("?");
		const helpPlain = stripAnsi(view.render(140).join("\n"));
		assert.equal(helpPlain.includes("Alt+EnterInsert"), false, "Help key column must not collide into description");
		assert.equal(helpPlain.includes("Ctrl+EnterInsert"), false, "WT Help key column must not collide into description");
		view.handleInput("\x1b"); // close Help

		// Fork modal: clicking Worktree pill toggles mode without closing modal; clicking outside closes it
		view.focusPane("checkpoints");
		view.handleInput("n");
		assert.equal(view.isForkModalOpen(), true);
		assert.equal(view.isForkModalWorktree(), false);
		const forkLines = view.render(140).map(stripAnsi);
		const modeRowY = forkLines.findIndex((l) => l.includes("Same dir") && l.includes("Worktree"));
		assert.ok(modeRowY > 0, "Fork modal should render Same dir and Worktree pills");
		const wtX = forkLines[modeRowY]!.indexOf("Worktree") + 2;
		view.handleMouse({
			type: "click",
			button: "left",
			x: wtX,
			y: modeRowY,
			screenX: wtX,
			screenY: modeRowY,
			width: 140,
			height: 36,
			shift: false,
			alt: false,
			ctrl: false,
		});
		assert.equal(view.isForkModalOpen(), true, "clicking Worktree pill inside Fork modal must not close it");
		assert.equal(view.isForkModalWorktree(), true, "clicking Worktree pill should enable worktree mode");

		// Clicking outside the modal closes it cleanly
		view.handleMouse({
			type: "click",
			button: "left",
			x: 1,
			y: 1,
			screenX: 1,
			screenY: 1,
			width: 140,
			height: 36,
			shift: false,
			alt: false,
			ctrl: false,
		});
		assert.equal(view.isForkModalOpen(), false, "clicking outside Fork modal should close it");
	} finally {
		view.dispose();
	}
});

test("UX audit fixes: Zen focus, narrow [3] inspector, no b/Ctrl+B, status alerts, MCP scroll, Help wrap/wheel/header, cache hygiene, and [3] filter cursor", () => {
	const { view, getSubmitted } = makeHarness(140, 34);
	try {
		// #2: Zen mode prompt submit and Tab/Shift+Tab never focus invisible sidebar panes
		view.setZenMode(true);
		view.focusPane("prompt");
		view.handleInput("h");
		view.handleInput("i");
		// Ctrl+B in prompt now moves cursor left (Emacs backward-char) instead of toggling [3]
		view.handleInput("\x02");
		view.handleInput("X");
		view.handleInput("\r");
		assert.equal(getSubmitted()[0], "hXi", "Ctrl+B in prompt must move cursor left, not collapse [3]");
		assert.equal(view.getActiveFocus(), "output", "Zen submit must focus output, not hidden checkpoints");
		view.handleInput("\t");
		assert.equal(view.getActiveFocus(), "prompt", "Tab in Zen cycles output -> prompt");
		view.handleInput("\x1b");
		assert.equal(view.getActiveFocus(), "output", "Esc in Zen blurs prompt -> output");
		view.handleInput("\x1b[Z");
		assert.equal(view.getActiveFocus(), "prompt", "Shift+Tab in Zen cycles output -> prompt");
		view.handleInput("\x1b");
		assert.equal(view.getActiveFocus(), "output");
		view.setZenMode(false);

		// Removed b / Ctrl+B: no '· b' hint in [3] and no 'b / Ctrl+B' in Help
		view.focusPane("checkpoints");
		const widePlain = stripAnsi(view.render(120).join("\n"));
		assert.equal(widePlain.includes("· b"), false, "collapsed [3] must not advertise removed b shortcut");

		// #9 + Help duplicate header removal: no 'Current Pane ·', wraps cleanly at narrow width, clamps scroll, intercepts wheel
		view.focusPane("output");
		view.handleInput("?");
		const helpWide = stripAnsi(view.render(120).join("\n"));
		assert.ok(helpWide.includes("Keybindings · [4] Transcript"));
		assert.equal(helpWide.includes("Current Pane ·"), false, "Help modal must not duplicate pane title");
		assert.equal(helpWide.includes("b / Ctrl+B"), false, "Help modal must not list removed b / Ctrl+B");
		assert.ok(
			helpWide.includes("Transcript / Diff / Tools / Thinking") && helpWide.includes("Context / Raw)"),
			"Help [4] tab list must wrap intact and match actual OUTPUT_TABS order",
		);

		// Narrow Help wraps long descriptions instead of truncating and wheel scrolls Help without scrolling background
		const helpNarrow = stripAnsi(view.render(52).join("\n"));
		assert.ok(helpNarrow.includes("Keybindings · [4]"));
		const outScrollBefore = view.getOutputScroll();
		const wheelRes = view.handleMouse({
			type: "wheel",
			button: "none",
			x: 25,
			y: 10,
			screenX: 25,
			screenY: 10,
			width: 52,
			height: 20,
			shift: false,
			alt: false,
			ctrl: false,
			wheelDelta: 1,
		});
		assert.equal(wheelRes?.handled, true);
		assert.equal(view.getOutputScroll(), outScrollBefore, "wheel over Help modal must not scroll background output");
		view.handleInput("\x1b");

		// #3: Narrow (<76 cols) [3] Extensions Enter renders inspector full-width and Esc returns to list
		view.focusPane("extensions");
		view.render(64);
		view.handleInput("\r");
		assert.equal(view.isExtInspectorFocused(), true);
		const narrowInspector = stripAnsi(view.render(64).join("\n"));
		assert.ok(
			narrowInspector.includes("diagnosing-bugs") && narrowInspector.includes("SKILL.md"),
			"narrow mode Enter in [3] must render full-width inspector",
		);
		view.handleInput("\x1b");
		assert.equal(view.isExtInspectorFocused(), false);

		// #17: [3] '/' live filter shows typing distinction (Esc hint) while active and clears hint on Enter
		view.handleInput("/");
		view.handleInput("d");
		const filterTyping = stripAnsi(view.render(120).join("\n"));
		assert.ok(filterTyping.includes("· Esc"), "active [3] filter mode should show Esc hint");
		view.handleInput("\r");
		const filterApplied = stripAnsi(view.render(120).join("\n"));
		assert.equal(filterApplied.includes("· Esc"), false, "applied [3] filter should drop typing Esc hint");
		view.handleInput("\x1b");

		// #5: Status bar toast appears at front without being pushed off behind cwd; z Zen lives on bottom-most keybindings row
		view.showToast("Important alert toast");
		const narrowRows = view.render(54);
		const narrowStatus = stripAnsi(narrowRows.slice(-2)[0] ?? "");
		const narrowFooter = stripAnsi(narrowRows.slice(-1)[0] ?? "");
		assert.ok(narrowStatus.includes("Important alert"), "toast must stay visible on narrow status bar");
		assert.equal(narrowStatus.includes("z Zen"), false, "z Zen should no longer sit on the status strip");
		assert.ok(narrowFooter.includes("z Zen"), "z Zen hotkey must remain visible on the bottom-most keybindings row");
	} finally {
		view.dispose();
	}
});

test("UX audit fixes: cold Context hides false 0% cache, warm bust uses !, and MCP/skill overrides emit prefix mutations + MCP inspector wheel", () => {
	const checkpoints = new CheckpointStore();
	const mutations: string[] = [];
	const mcpTools = [
		{ name: "search_a", enabled: true },
		{ name: "search_b", enabled: true },
		{ name: "search_c", enabled: true },
	];
	const extensions = {
		getSkills: () => [
			{
				name: "my-skill",
				description: "Test skill",
				scope: "global" as const,
				enabled: true,
				state: "enabled" as const,
				stateSource: "project" as const,
			},
		],
		getPlugins: () => [],
		getMcpServers: () => [
			{
				name: "srv1",
				enabled: true,
				connected: true,
				exposure: "codemode" as const,
				tools: mcpTools,
			},
		],
		getCounts: () => ({
			enabledSkills: 1,
			totalSkills: 1,
			enabledPlugins: 0,
			totalPlugins: 0,
			enabledMcpServers: 1,
			totalMcpServers: 1,
		}),
		getPendingChangeCount: () => 0,
		toggleSkill: () => ({ ok: true, message: "Toggled skill" }),
		unsetSkillOverride: () => ({ ok: true, message: "Reset override" }),
		cycleMcpServerExposure: () => ({ ok: true, message: "Exposure -> direct" }),
		toggleMcpTool: () => ({ ok: true, message: "Toggled tool" }),
		setAllSkills: () => {},
		setAllPlugins: () => {},
	} as unknown as ExtensionsManager;

	let isWarm = false;
	const view = new LazyPiWorkspaceView({
		tui: { requestRender() {}, terminal: { rows: 32, columns: 120 } } as unknown as TUI,
		checkpoints,
		extensions,
		fuzzyEngine: new FuzzyCommandEngine(),
		callbacks: {
			onSubmitPrompt() {},
			onToggleZen() {},
			onToggleExtCollapse() {},
			onExtensionsTabChange() {},
			onPinCheckpoint() {},
			onRefreshAll() {},
			onReloadSession() {},
			onAbortStreaming() {},
			onPrefixMutated: (reason) => mutations.push(reason),
			getSessionMeta: () => ({
				cwd: "/tmp/proj",
				cwdLabel: "proj",
				modelLabel: "claude-sonnet",
				thinkingLevel: "medium",
				contextLabel: "1k/200k",
				costLabel: "$0.00",
				streaming: false,
				git: { branch: "main", dirty: false, added: 0, removed: 0, modifiedFiles: 0, diffs: [] },
				cacheSummary: {
					turnCount: isWarm ? 2 : 0,
					totalCacheRead: isWarm ? 5000 : 0,
					totalCacheWrite: isWarm ? 1000 : 0,
					totalInput: isWarm ? 6000 : 0,
					hitRate: isWarm ? 0.83 : 0,
					lastHitRate: isWarm ? 0.83 : 0,
					lastTurnMissed: false,
					breakCount: 0,
					estimatedSavingsUsd: 0,
					isWarm,
					pendingPrefixBustReason: "toggled skill",
				},
			}),
			getContextSnapshot: () => ({
				contextWindow: 200_000,
				usedTokens: 1000,
				categories: [{ id: "sys", label: "System", tokens: 1000, color: "\x1b[36m" }],
				cacheSummary: {
					turnCount: isWarm ? 2 : 0,
					totalCacheRead: isWarm ? 5000 : 0,
					totalCacheWrite: isWarm ? 1000 : 0,
					totalInput: isWarm ? 6000 : 0,
					hitRate: isWarm ? 0.83 : 0,
					lastHitRate: isWarm ? 0.83 : 0,
					lastTurnMissed: false,
					breakCount: 0,
					estimatedSavingsUsd: 0,
					isWarm,
					pendingPrefixBustReason: "toggled skill",
				},
			}),
		},
	});
	try {
		// #10 cold session: Context tab must NOT show false "Cache 0% hit"
		view.selectOutputTab("context");
		const coldCtx = stripAnsi(view.render(120).join("\n"));
		assert.equal(coldCtx.includes("Cache 0% hit"), false, "cold session must not show false Cache 0% hit");

		// #10 warm session: Context banner and toast use WT-safe '!' instead of '⚠'
		isWarm = true;
		view.onCheckpointsChanged();
		const warmCtx = stripAnsi(view.render(120).join("\n"));
		assert.ok(warmCtx.includes("! Prefix cache will re-warm next turn"));
		assert.equal(warmCtx.includes("⚠"), false, "must not emit ⚠ emoji");

		// #10 all 4 prefix-mutation paths: 'u' unset override, 'e' MCP exposure, Tab on MCP tool
		view.selectExtensionsTab("skills");
		view.handleInput("u");
		assert.ok(mutations.some((m) => m.includes("reset skill override")));
		const toastFrame = stripAnsi(view.render(120).join("\n"));
		assert.ok(toastFrame.includes("! busts prompt cache"));
		assert.equal(toastFrame.includes("⚠"), false);

		view.selectExtensionsTab("mcp");
		view.handleInput("e");
		assert.ok(mutations.some((m) => m.includes("changed MCP exposure")));

		// #8: MCP inspector Shift+J and wheel scroll mcpToolCursor, and Tab toggles MCP tool with prefix mutation
		view.render(120);
		view.handleInput("\r"); // focus MCP inspector
		view.handleInput("\t"); // toggle search_a
		assert.ok(mutations.some((m) => m.includes("toggled MCP tool srv1:search_a")));
		view.handleMouse({
			type: "wheel",
			button: "none",
			x: 90,
			y: 10,
			screenX: 90,
			screenY: 10,
			width: 120,
			height: 32,
			shift: false,
			alt: false,
			ctrl: false,
			wheelDelta: 1,
		});
		view.handleInput("\t"); // now on search_b!
		assert.ok(mutations.some((m) => m.includes("toggled MCP tool srv1:search_b")));
	} finally {
		view.dispose();
	}
});

test("UX audit items 1, 7, and 19: paintSelectedRow survives truncation, tab bars adapt cleanly without clipping, and QuickJump shows sel/total counter", () => {
	const { view, checkpoints } = makeHarness(90, 24);
	try {
		// Item #1: truncated selected checkpoint keeps inverse+bold active after ellipsis
		checkpoints.onUserPrompt("Aleksandra Wisniewska-Kowalska super long checkpoint title that definitely truncates");
		checkpoints.onAgentEnd();
		view.onCheckpointsChanged();
		view.focusPane("checkpoints");
		const rawLines = view.render(90);
		const selLine = rawLines.find((l) => l.includes("Aleksandra")) ?? "";
		const ellipIdx = selLine.indexOf("…");
		assert.ok(ellipIdx > 0, "long checkpoint title should truncate with ellipsis");
		const afterEllip = selLine.slice(ellipIdx);
		assert.ok(
			afterEllip.includes("\x1b[7m\x1b[1m"),
			"paintSelectedRow must re-apply inverse+bold after truncateToWidth reset",
		);

		// Item #7: 90x24 and 38x20 tab bars shorten cleanly without clipping tabs with '…'
		const top90 = stripAnsi(rawLines[0] ?? "");
		assert.equal(top90.includes("…"), false, `90-col pane headers must shorten instead of truncating: ${top90}`);

		const narrow38 = view.render(38);
		const top38 = stripAnsi(narrow38[0] ?? "");
		assert.equal(top38.includes("…"), false, `38-col narrow tab bar must fit without ellipsis: ${top38}`);
		assert.ok(top38.includes("[4]"), "38-col narrow tab bar must still expose [4]");

		// Item #7: Subagent Zen 60x24 fits all output tabs without truncating Raw
		view.setZenMode(true);
		const zen60 = stripAnsi(view.render(60)[0] ?? "");
		assert.equal(zen60.includes("…"), false, `60-col Zen tab bar must not clip tabs: ${zen60}`);
		view.setZenMode(false);

		// Item #19: QuickJump shows sel/total counter (1/3) instead of just total (3)
		const baseLines = view.render(90).map(stripAnsi);
		const statusRowY = baseLines.length - 1;
		const jumpX = baseLines[statusRowY]!.indexOf("jump");
		assert.ok(jumpX >= 0, "status bar should render jump button");
		view.handleMouse({
			type: "click",
			button: "left",
			x: jumpX,
			y: statusRowY,
			width: 90,
			height: 24,
			shift: false,
			alt: false,
			ctrl: false,
		});
		const qjFrame = stripAnsi(view.render(90).join("\n"));
		assert.ok(qjFrame.includes("1/3"), "QuickJump modal should show sel/total match counter");
		view.handleInput("\x1b");
	} finally {
		view.dispose();
	}
});

test("Transcript tab displays compact expandable tool calls (Space/Enter/e + mouse click), context fill bar replaces ctx %, and z Zen sits on bottom-most keybindings row", () => {
	const checkpoints = new CheckpointStore();
	checkpoints.onUserPrompt("Inspect and patch threads");
	checkpoints.onAssistantEnd([{ type: "text", text: "Checking thread scanner now." }]);
	checkpoints.onToolStart("tc1", "read", { path: "extensions/lazypi/threads.ts", offset: 1, limit: 80 });
	checkpoints.onToolEnd(
		"tc1",
		"read",
		{ content: [{ type: "text", text: "line 1\nline 2\nline 3\nSECRET_READ_LINE" }] },
		false,
	);
	checkpoints.onToolStart("tc2", "edit", {
		path: "extensions/lazypi/threads.ts",
		oldText: "OLD_SENTINEL",
		newText: "NEW_SENTINEL",
	});
	checkpoints.onToolEnd("tc2", "edit", { content: [{ type: "text", text: "Replaced text." }] }, false);
	checkpoints.onAssistantEnd([{ type: "text", text: "Patched successfully." }]);
	checkpoints.onAgentEnd();

	let zenToggles = 0;
	let ctxPct: number | undefined = 0;
	const view = new LazyPiWorkspaceView({
		tui: { terminal: { columns: 120, rows: 32 }, requestRender: () => {} } as any,
		checkpoints,
		extensions: {
			getSkills: () => [],
			getPlugins: () => [],
			getPendingChangeCount: () => 0,
			getCounts: () => ({
				enabledSkills: 2,
				modelDisabledSkills: 0,
				totalSkills: 2,
				enabledPlugins: 1,
				totalPlugins: 1,
			}),
		} as any,
		fuzzy: new FuzzyCommandEngine({
			getCommands: () => [],
			getModels: () => [],
			getCheckpoints: () => checkpoints.getAll(),
		}),
		callbacks: {
			onSubmitPrompt: () => {},
			onToggleZen: () => {
				zenToggles++;
			},
			onToggleExtCollapse: () => {},
			onExtensionsTabChange: () => {},
			onPinCheckpoint: () => {},
			onRefreshAll: () => {},
			onReloadSession: () => {},
			onAbortStreaming: () => {},
			getSessionMeta: () => ({
				cwdLabel: "~/Projects/lazypi",
				modelLabel: "gemini-4-neon",
				thinkingLevel: "high",
				contextLabel: ctxPct !== undefined ? `ctx ${ctxPct}%` : "ctx —",
				contextPercent: ctxPct,
				costLabel: "$0.02",
				streaming: false,
				git: { branch: "main", dirty: false, added: 0, removed: 0, modifiedFiles: 0, diffs: [] },
			}),
		},
	});

	try {
		// 1. Context fill bar at 0% shows empty bar (░░░░░░░░ 0%) and NEVER shows "ctx 0%"
		const frame0 = view.render(120).map(stripAnsi);
		const statusRow0 = frame0[frame0.length - 2]!;
		const footerRow0 = frame0[frame0.length - 1]!;
		assert.equal(statusRow0.includes("ctx 0%"), false, "status strip must not render raw 'ctx 0%'");
		assert.ok(statusRow0.includes("░░░░░░░░ 0%"), `expected empty context fill bar, got: ${statusRow0}`);
		assert.equal(statusRow0.includes("z Zen"), false, "z Zen must not appear on the status strip");
		assert.ok(footerRow0.includes("z Zen"), "z Zen must appear on the bottom-most keybindings row");
		assert.equal(
			(footerRow0.match(/\bz (?:Zen|zen)\b/g) ?? []).length,
			1,
			`z Zen should not be duplicated on bottom-most row: ${footerRow0}`,
		);

		// 2. Context fill bar scales with fill % (37% -> 3 filled cells, 90% -> 7 filled cells, 2% -> tiny sliver)
		assert.equal(parseContextPercentFromMeta({ contextLabel: "ctx 38%" }), 38);
		assert.equal(parseContextPercentFromMeta({ contextLabel: "50k/200k" }), 25);
		assert.equal(stripAnsi(renderContextFillBar(2, 8)), "▏░░░░░░░ 2%");
		assert.equal(stripAnsi(renderContextFillBar(50, 8)), "████░░░░ 50%");

		ctxPct = 50;
		const frame50 = view.render(120).map(stripAnsi);
		const statusRow50 = frame50[frame50.length - 2]!;
		assert.ok(statusRow50.includes("████░░░░ 50%"), `expected 50% context bar, got: ${statusRow50}`);

		// 3. Clicking z Zen on the bottom-most row toggles Zen mode
		const zenX = footerRow0.indexOf("z Zen");
		assert.ok(zenX >= 0);
		view.handleMouse({
			type: "click",
			button: "left",
			x: zenX + 1,
			y: frame0.length - 1,
			screenX: zenX + 1,
			screenY: frame0.length - 1,
			width: 120,
			height: 32,
			shift: false,
			alt: false,
			ctrl: false,
		});
		assert.equal(zenToggles, 1, "clicking z Zen on bottom-most row must fire onToggleZen");

		// 4. Clicking the context fill bar opens the Context tab
		const barX = statusRow50.indexOf("████░░░░");
		assert.ok(barX >= 0);
		view.handleMouse({
			type: "click",
			button: "left",
			x: barX + 1,
			y: frame50.length - 2,
			screenX: barX + 1,
			screenY: frame50.length - 2,
			width: 120,
			height: 32,
			shift: false,
			alt: false,
			ctrl: false,
		});
		assert.equal(view.getOutputTab(), "context", "clicking context fill bar should open Context tab");
		view.setOutputTab("transcript");

		// 5. Transcript shows compact collapsed tool calls (1 row each, NO full args/output)
		const collapsedLines = view.render(120).map(stripAnsi);
		const collapsedPlain = collapsedLines.join("\n");
		assert.ok(collapsedPlain.includes("▸ ✓ read"), "should show compact read tool row");
		assert.ok(collapsedPlain.includes("4 lines"), "read tool compact row should show line count");
		assert.ok(collapsedPlain.includes("▸ ✓ edit"), "should show compact edit tool row");
		assert.equal(collapsedPlain.includes("SECRET_READ_LINE"), false, "collapsed tool must hide full output");
		assert.equal(collapsedPlain.includes("OLD_SENTINEL"), false, "collapsed tool must hide full args");

		// 6. Click edit tool row to expand inline and show full args + output
		const editRowY = collapsedLines.findIndex((l) => l.includes("▸ ✓ edit"));
		assert.ok(editRowY >= 0, "edit tool row should be visible");
		const editX = collapsedLines[editRowY]!.indexOf("▸ ✓ edit");
		view.handleMouse({
			type: "click",
			button: "left",
			x: editX + 2,
			y: editRowY,
			screenX: editX + 2,
			screenY: editRowY,
			width: 120,
			height: 32,
			shift: false,
			alt: false,
			ctrl: false,
		});
		const expandedLines = view.render(120).map(stripAnsi);
		const expandedPlain = expandedLines.join("\n");
		assert.ok(expandedPlain.includes("▾ ✓ edit"), "clicked edit tool row should expand");
		assert.ok(expandedPlain.includes("OLD_SENTINEL") && expandedPlain.includes("NEW_SENTINEL"), "expanded tool shows full args");
		assert.ok(expandedPlain.includes("Replaced text."), "expanded tool shows full output");
		assert.equal(expandedPlain.includes("SECRET_READ_LINE"), false, "other tools remain compactly collapsed");

		// 7. Moving cursor onto an expanded body line and pressing Space collapses it cleanly
		view.focusPane("output");
		view.handleInput("j"); // move into ├─ args
		view.handleInput(" "); // Space collapses from inside body
		const recollapsedPlain = stripAnsi(view.render(120).join("\n"));
		assert.ok(recollapsedPlain.includes("▸ ✓ edit"), "Space inside expanded tool should collapse it");
		assert.equal(recollapsedPlain.includes("OLD_SENTINEL"), false);

		// 8. Pressing 'e' toggles all tool calls in active checkpoint open/closed
		view.handleInput("e");
		assert.equal(
			checkpoints.getById("c01")!.tools.every((t) => t.expanded),
			true,
			"'e' should expand all tool calls in the active checkpoint",
		);
		const allExpandedTop = stripAnsi(view.render(120).join("\n"));
		assert.ok(allExpandedTop.includes("SECRET_READ_LINE"), "first expanded tool output visible");
		view.handleInput("G"); // scroll down to verify second expanded tool as well
		const allExpandedBottom = stripAnsi(view.render(120).join("\n"));
		assert.ok(allExpandedBottom.includes("OLD_SENTINEL"), "second expanded tool args visible");
		view.handleInput("e");
		assert.equal(
			checkpoints.getById("c01")!.tools.every((t) => !t.expanded),
			true,
			"'e' again should collapse all tool calls",
		);
		const allCollapsedPlain = stripAnsi(view.render(120).join("\n"));
		assert.equal(allCollapsedPlain.includes("SECRET_READ_LINE"), false);
		assert.equal(allCollapsedPlain.includes("OLD_SENTINEL"), false);
	} finally {
		view.dispose();
	}
});

test("[3] Skills supports collapsing individual skill groups via c, Space/Enter on header, mouse click, C fold-all, and auto-expands during / filter", () => {
	const checkpoints = new CheckpointStore();
	const skills = [
		{
			name: "aws-s3",
			path: "/skills/aws-s3/SKILL.md",
			description: "Amazon S3 storage helper",
			source: "global" as const,
			enabled: true,
			state: "enabled" as const,
			stateSource: "default" as const,
			group: "aws",
			groupColor: "\x1b[36m",
			groupOrder: 0,
		},
		{
			name: "aws-iam",
			path: "/skills/aws-iam/SKILL.md",
			description: "Amazon IAM policy helper",
			source: "global" as const,
			enabled: false,
			state: "disabled" as const,
			stateSource: "global" as const,
			group: "aws",
			groupColor: "\x1b[36m",
			groupOrder: 0,
		},
		{
			name: "impeccable",
			path: "/skills/impeccable/SKILL.md",
			description: "Frontend design craft",
			source: "global" as const,
			enabled: true,
			state: "enabled" as const,
			stateSource: "default" as const,
			group: "design",
			groupColor: "\x1b[35m",
			groupOrder: 1,
		},
	];
	const persisted: string[][] = [];

	const view = new LazyPiWorkspaceView({
		tui: { terminal: { columns: 132, rows: 34 }, requestRender() {} } as any,
		checkpoints,
		extensions: {
			getSkills: () => skills,
			getPlugins: () => [],
			getMcpServers: () => [],
			getPendingChangeCount: () => 0,
			getCounts: () => ({
				enabledSkills: 2,
				modelDisabledSkills: 0,
				totalSkills: 3,
				enabledPlugins: 0,
				totalPlugins: 0,
				enabledMcp: 0,
				totalMcp: 0,
			}),
			getSkillScope: () => "global" as const,
			getSkillSort: () => "group" as const,
			getMcpScope: () => "global" as const,
			toggleSkill: () => ({ ok: true, enabled: true, message: "" }),
			cycleSkillState: () => ({ ok: true, state: "enabled" as const, message: "" }),
			clearSkillOverride: () => ({ ok: true, state: "enabled" as const, message: "" }),
			togglePlugin: () => ({ ok: true, enabled: true, message: "" }),
			setAllSkills() {},
			setAllPlugins() {},
		} as any,
		fuzzy: new FuzzyCommandEngine({ getCommands: () => [], getModels: () => [], getCheckpoints: () => [] }),
		extensionsCollapsed: false,
		extensionsTab: "skills",
		callbacks: {
			onSubmitPrompt() {},
			onToggleZen() {},
			onToggleExtCollapse() {},
			onExtensionsTabChange() {},
			onCollapsedSkillGroupsChange(groups) {
				persisted.push([...groups]);
			},
			onPinCheckpoint() {},
			onRefreshAll() {},
			onReloadSession() {},
			onAbortStreaming() {},
			getSessionMeta: () => ({
				cwd: "/repo",
				cwdLabel: "~/repo",
				modelLabel: "gemini-4-neon",
				thinkingLevel: "high",
				contextLabel: "ctx 10%",
				costLabel: "$0.01",
				streaming: false,
				git: { branch: "main", dirty: false, added: 0, removed: 0, modifiedFiles: 0, diffs: [] },
			}),
		},
	});

	try {
		view.focusPane("extensions");
		const initialPlain = stripAnsi(view.render(132).join("\n"));
		assert.ok(initialPlain.includes("▾ ● aws (2)"), "expanded aws group header should render with down caret");
		assert.ok(initialPlain.includes("aws-s3"), "aws skills visible initially");
		assert.ok(initialPlain.includes("aws-iam"), "second aws skill visible initially");
		assert.ok(initialPlain.includes("▾ ● design (1)"), "expanded design group header should render");
		assert.ok(initialPlain.includes("impeccable"), "design skill visible initially");

		// 1. Pressing 'c' on a skill collapses its group, focuses the header, hides children, shows group inspector, and persists
		view.handleInput("c");
		assert.equal(view.isSkillGroupCollapsed("aws"), true);
		assert.equal(view.getSelectedSkillGroup(), "aws");
		assert.deepEqual(persisted.at(-1), ["aws"]);
		const leftPaneText = () =>
			view
				.render(132)
				.map((line) => stripAnsi(line).slice(0, 42))
				.join("\n");
		const collapsedLines = view.render(132).map(stripAnsi);
		const collapsedLeft = collapsedLines.map((l) => l.slice(0, 42)).join("\n");
		const collapsedAll = collapsedLines.join("\n");
		assert.ok(collapsedLeft.includes("▸ ● aws (2)"), "collapsed aws header shows right caret");
		assert.equal(collapsedLeft.includes("aws-s3"), false, "collapsed group hides its skills from left pane");
		assert.ok(collapsedAll.includes("Skill Group · aws"), "right inspector renders group summary card");
		assert.ok(collapsedLeft.includes("impeccable"), "other groups stay expanded");

		// 2. Active '/' filter auto-expands collapsed groups temporarily so matches are visible
		view.handleInput("/");
		view.handleInput("s");
		view.handleInput("3");
		assert.ok(leftPaneText().includes("aws-s3"), "active / filter reveals matching skill inside collapsed group");
		view.handleInput("\x1b"); // Esc clears filter -> aws returns to collapsed state
		const afterEscLeft = leftPaneText();
		assert.ok(afterEscLeft.includes("▸ ● aws (2)"));
		assert.equal(afterEscLeft.includes("aws-s3"), false);

		// 3. Space on focused group header expands it back, and Enter toggles it collapsed/expanded too
		assert.equal(view.getSelectedSkillGroup(), "aws");
		view.handleInput(" ");
		assert.equal(view.isSkillGroupCollapsed("aws"), false);
		assert.deepEqual(persisted.at(-1), []);
		const expandedLeft = leftPaneText();
		assert.ok(expandedLeft.includes("▾ ● aws (2)"));
		assert.ok(expandedLeft.includes("aws-s3"));
		view.handleInput("\r");
		assert.equal(view.isSkillGroupCollapsed("aws"), true);
		view.handleInput("\r");
		assert.equal(view.isSkillGroupCollapsed("aws"), false);

		// 4. Clicking a group header row toggles collapse/expand via mouse
		const lines = view.render(132).map(stripAnsi);
		const designRowY = lines.findIndex((line) => line.includes("▾ ● design (1)"));
		assert.ok(designRowY >= 0, "design group header row should be rendered");
		const clickX = lines[designRowY]!.indexOf("design");
		view.handleMouse({
			type: "click",
			button: "left",
			x: clickX,
			y: designRowY,
			width: 132,
			height: 34,
			shift: false,
			alt: false,
			ctrl: false,
		});
		assert.equal(view.isSkillGroupCollapsed("design"), true);
		const afterClickLeft = leftPaneText();
		assert.ok(afterClickLeft.includes("▸ ● design (1)"));
		assert.equal(afterClickLeft.includes("impeccable"), false);

		// 4b. Mouse wheel up from design header moves onto aws-iam skill (navigating through display rows cleanly)
		view.handleMouse({
			type: "wheel",
			button: "none",
			x: clickX,
			y: designRowY,
			width: 132,
			height: 34,
			direction: "up",
			shift: false,
			alt: false,
			ctrl: false,
		});
		assert.equal(view.getSelectedSkillGroup(), undefined, "wheel up off design header lands on previous visible skill");

		// 5. Shift+C ('C') collapses all groups, and 'C' again expands all groups
		view.handleInput("C");
		assert.deepEqual(view.getCollapsedSkillGroups(), ["aws", "design"]);
		assert.deepEqual(persisted.at(-1), ["aws", "design"]);
		view.handleInput("C");
		assert.deepEqual(view.getCollapsedSkillGroups(), []);
		assert.deepEqual(persisted.at(-1), []);
	} finally {
		view.dispose();
	}
});

test("TaskboardHub integration: Ctrl+P opens View Switcher & Esc closes cleanly", () => {
	const { view } = makeHarness(120, 32);
	try {
		assert.equal(view.taskboardHub.isAnyModalOpen(), false);
		view.handleInput("\x10"); // Ctrl+P in NAV mode
		assert.equal(view.taskboardHub.isAnyModalOpen(), true);
		const frame = stripAnsi(view.render(120).join("\n"));
		assert.ok(
			frame.includes("Views") || frame.includes("Switch View") || frame.includes("View Switcher"),
			"Ctrl+P should composite View Switcher modal",
		);
		view.handleInput("\x1b"); // Esc
		assert.equal(view.taskboardHub.isAnyModalOpen(), false);

		// Ctrl+J opens QuickJump modal and toggles closed cleanly
		view.handleInput("\x0a"); // Ctrl+J in NAV mode
		const qjFrame = stripAnsi(view.render(120).join("\n"));
		assert.ok(qjFrame.includes("Jump to Checkpoint (Ctrl+J)"), "Ctrl+J should open QuickJump modal");
		view.handleInput("\x0a"); // Ctrl+J closes QuickJump
		const afterQj = stripAnsi(view.render(120).join("\n"));
		assert.equal(afterQj.includes("Jump to Checkpoint (Ctrl+J)"), false, "Ctrl+J should close QuickJump modal");
	} finally {
		view.dispose();
	}
});

test("TaskboardHub integration: Enter on a file in [4] Diff enters full-screen split Diff Review (R unbound), adds comment, and S submits", () => {
	const { view, getSubmitted } = makeHarness(132, 34);
	try {
		view.handleInput("4"); // focus output
		view.setOutputTab("diff");
		view.render(132);
		assert.equal(view.taskboardHub.isDiffReviewActive(), false);

		// Pressing R does NOT enter Diff Review anymore
		view.handleInput("R");
		assert.equal(view.taskboardHub.isDiffReviewActive(), false, "R must no longer enter Diff Review");

		// Pressing Enter on the selected file enters full-screen split Diff Review
		view.handleInput("\r");
		assert.equal(view.taskboardHub.isDiffReviewActive(), true);
		const reviewLines = view.render(132);
		assert.equal(reviewLines.length, 34, "Full-screen Diff Review must fill full terminal height");
		const reviewFrame = stripAnsi(reviewLines.join("\n"));
		assert.equal(reviewFrame.includes("OLD (before)"), false, "Full-screen review must not render OLD (before) header");
		assert.ok(reviewFrame.includes(" ▎ ") || reviewFrame.includes(" │ ") || reviewFrame.includes(" | "), "Full-screen review must render split diff divider");
		assert.equal(reviewFrame.includes("[2] Checkpoints"), false, "Full-screen review must take over the entire screen");

		// Add a comment on the current line and submit with S
		view.handleInput("c");
		for (const ch of "Fix edge case here") {
			view.handleInput(ch);
		}
		view.handleInput("\r"); // save comment
		view.handleInput("S"); // submit review via onSubmitPrompt

		const submitted = getSubmitted();
		assert.ok(submitted.length >= 1, "S in Diff Review should submit via onSubmitPrompt");
		const lastSubmitted = submitted.at(-1);
		const lastText = typeof lastSubmitted === "string" ? lastSubmitted : (lastSubmitted as any)?.text ?? "";
		assert.ok(
			lastText.includes("Fix edge case here"),
			"Submitted review prompt should include the added comment",
		);
	} finally {
		view.dispose();
	}
});

test("TaskboardHub integration: Org Kanban, /btw, Workflows, Quota, and Remote overlays render cleanly and consume keys until Esc", () => {
	const { view } = makeHarness(120, 32);
	try {
		const openers: Array<[string, () => void]> = [
			["org-kanban", () => view.openOrgKanban()],
			["btw", () => view.openBtwOverlay("Quick question")],
			["workflows", () => view.openWorkflowsModal()],
			["quota", () => view.openQuotaModal()],
			["remote", () => view.openRemoteModal()],
		];

		for (const [label, openFn] of openers) {
			openFn();
			assert.equal(view.taskboardHub.isAnyModalOpen(), true, `${label} should open modal`);
			const lines = view.render(120);
			assert.ok(lines.length > 0, `${label} should render non-empty frame`);

			// Key should be consumed by modal (not change active focus to prompt)
			view.handleInput("i");
			assert.notEqual(view.getActiveFocus(), "prompt", `${label} should consume keys while open`);

			// Esc closes modal cleanly (btw may need two Esc if input focused, or one Esc)
			view.handleInput("\x1b");
			if (view.taskboardHub.isAnyModalOpen()) {
				view.handleInput("\x1b");
			}
			assert.equal(view.taskboardHub.isAnyModalOpen(), false, `${label} should close on Esc`);
		}
	} finally {
		view.dispose();
	}
});

test("TaskboardHub integration: [4] Context shows quota section when getQuotaSnapshots is provided", () => {
	const checkpoints = new CheckpointStore();
	checkpoints.onUserPrompt("Check context quota");
	checkpoints.onAssistantEnd([{ type: "text", text: "Checking quota." }]);
	checkpoints.onAgentEnd();

	const fakeTui = {
		terminal: { columns: 132, rows: 34 },
		requestRender() {},
	} as any;
	const fakeExtensions = {
		getSkills: () => [],
		getPlugins: () => [],
		getMcpServers: () => [],
		getSkillGroups: () => [],
		getPendingChangeCount: () => 0,
		getCounts: () => ({
			skills: 0,
			plugins: 0,
			mcp: 0,
			total: 0,
			enabledSkills: 0,
			enabledPlugins: 0,
			enabledMcp: 0,
		}),
	} as any;

	const view = new LazyPiWorkspaceView({
		tui: fakeTui,
		checkpoints,
		extensions: fakeExtensions,
		fuzzy: new FuzzyCommandEngine([]),
		outputTab: "context",
		callbacks: {
			onSubmitPrompt() {},
			onToggleZen() {},
			onToggleExtCollapse() {},
			onExtensionsTabChange() {},
			onPinCheckpoint() {},
			onRefreshAll() {},
			onReloadSession() {},
			onAbortStreaming() {},
			getQuotaSnapshots: () => [
				{
					providerId: "anthropic",
					label: "Anthropic",
					state: "live",
					fetchedAt: Date.now(),
					windows: [
						{
							id: "5h",
							label: "5h window",
							remainingPercent: 58,
							severity: "ok",
							resetsAt: Date.now() + 3600_000,
						},
					],
				},
			],
			getSessionMeta: () => ({
				cwd: "/tmp",
				cwdLabel: "/tmp",
				modelLabel: "claude-sonnet-4",
				thinkingLevel: "low",
				contextLabel: "10k/200k",
				contextTokens: 10_000,
				contextWindow: 200_000,
				contextPercent: 5,
				costLabel: "$0.01",
				streaming: false,
				git: { branch: "main", dirty: false, ahead: 0, behind: 0, modifiedFiles: [] },
			}),
		},
	});

	try {
		const frame = stripAnsi(view.render(132).join("\n"));
		assert.ok(frame.includes("Provider Quota"), "[4] Context should display Provider Quota heading");
		assert.ok(frame.includes("Anthropic") && frame.includes("58%"), "[4] Context should display Anthropic 58% quota");
	} finally {
		view.dispose();
	}
});

test("TaskboardHub integration: Ctrl+C inside /btw cancels/dismisses /btw without aborting main agent or exiting Pi", async () => {
	let mainAborts = 0;
	let exitRequests = 0;
	let btwAborted = false;
	let resolveAsk: (() => void) | undefined;

	const checkpoints = new CheckpointStore();
	const fakeTui = {
		terminal: { columns: 120, rows: 32 },
		requestRender() {},
	} as any;
	const fakeExtensions = {
		getSkills: () => [],
		getPlugins: () => [],
		getMcpServers: () => [],
		getSkillGroups: () => [],
		getPendingChangeCount: () => 0,
		getCounts: () => ({
			skills: 0,
			plugins: 0,
			mcp: 0,
			total: 0,
			enabledSkills: 0,
			enabledPlugins: 0,
			enabledMcp: 0,
		}),
	} as any;

	const view = new LazyPiWorkspaceView({
		tui: fakeTui,
		checkpoints,
		extensions: fakeExtensions,
		fuzzy: new FuzzyCommandEngine([]),
		callbacks: {
			onSubmitPrompt() {},
			onToggleZen() {},
			onToggleExtCollapse() {},
			onExtensionsTabChange() {},
			onPinCheckpoint() {},
			onRefreshAll() {},
			onReloadSession() {},
			getSessionMeta: () => ({
				cwd: "/tmp",
				cwdLabel: "/tmp",
				modelLabel: "claude-sonnet-4",
				thinkingLevel: "low",
				contextLabel: "10k/200k",
				contextTokens: 10_000,
				contextWindow: 200_000,
				contextPercent: 5,
				costLabel: "$0.01",
				streaming: true,
				agentStreaming: true,
				git: { branch: "main", dirty: false, ahead: 0, behind: 0, modifiedFiles: [] },
			}),
			onAbortStreaming: () => {
				mainAborts++;
			},
			onRequestExit: () => {
				exitRequests++;
			},
			onBtwAsk: ({ signal }) =>
				new Promise<string>((resolve) => {
					resolveAsk = () => resolve("");
					signal.addEventListener("abort", () => {
						btwAborted = true;
						resolve("");
					});
				}),
		},
	});

	try {
		view.openBtwOverlay("long side question");
		assert.equal(view.taskboardHub.isAnyModalOpen(), true);
		assert.equal(view.taskboardHub.btwOverlay.isOpen(), true);
		assert.equal(view.taskboardHub.btwOverlay.isStreaming(), true);

		// First Ctrl+C cancels /btw stream without aborting main agent
		view.handleInput("\x03");
		assert.equal(btwAborted, true);
		assert.equal(mainAborts, 0, "Ctrl+C in /btw must not abort main agent");
		assert.equal(exitRequests, 0);
		assert.equal(view.taskboardHub.btwOverlay.isOpen(), true);

		// Second Ctrl+C dismisses idle /btw without exiting Pi
		view.handleInput("\x03");
		assert.equal(view.taskboardHub.isAnyModalOpen(), false);
		assert.equal(mainAborts, 0);
		assert.equal(exitRequests, 0);
	} finally {
		resolveAsk?.();
		view.dispose();
	}
});

test("Bottom bars stack amber Context bar on top and green provider-matched 5h Usage bar on bottom", () => {
	// Context fill bar is amber/yellow (<85%) and red (>=85%), NOT green
	const ctxMid = renderContextFillBar(35, 8);
	assert.ok(ctxMid.includes("\x1b[33m"), "Context bar below 85% should use amber/yellow (PALETTE.accent)");
	assert.equal(ctxMid.includes("\x1b[32m"), false, "Context bar should not use green");
	const ctxHigh = renderContextFillBar(90, 8);
	assert.ok(ctxHigh.includes("\x1b[31m"), "Context bar at >=85% should turn red (PALETTE.danger)");

	const checkpoints = new CheckpointStore();
	const fakeTui = {
		terminal: { columns: 140, rows: 32 },
		requestRender() {},
	} as any;
	const fakeExtensions = {
		getSkills: () => [],
		getPlugins: () => [],
		getMcpServers: () => [],
		getSkillGroups: () => [],
		getPendingChangeCount: () => 0,
		getCounts: () => ({
			totalSkills: 0,
			enabledSkills: 0,
			totalPlugins: 0,
			enabledPlugins: 0,
			totalMcpServers: 0,
			enabledMcpServers: 0,
		}),
	} as any;

	const view = new LazyPiWorkspaceView({
		tui: fakeTui,
		checkpoints,
		extensions: fakeExtensions,
		fuzzy: { search: () => [], getCommands: () => [] } as any,
		callbacks: {
			onSubmitPrompt: () => {},
			onAbort: () => {},
			onExitOverlay: () => {},
			onSwitchSession: () => {},
			onNewSession: () => {},
			onForkCheckpoint: () => {},
			onRenameSession: () => {},
			onCopyText: () => {},
			getQuotaSnapshots: () => [
				{
					providerId: "antigravity",
					label: "Antigravity",
					state: "live",
					fetchedAt: Date.now(),
					windows: [
						{ id: "5h", label: "5h", remainingPercent: 83, resetsAt: Date.now() + (4 * 60 + 23) * 60_000, severity: "ok" },
						{ id: "weekly", label: "weekly", remainingPercent: 88, severity: "ok" },
					],
				},
			],
			getSessionMeta: () => ({
				cwd: "/tmp",
				cwdLabel: "/tmp",
				modelProvider: "antigravity",
				modelLabel: "gemini-4-neon",
				thinkingLevel: "medium",
				contextLabel: "ctx 35%",
				contextPercent: 35,
				costLabel: "$0.10",
				streaming: false,
				git: { branch: "dev", dirty: false, ahead: 0, behind: 0, diffs: [] },
			}),
		},
	});

	try {
		const lines = view.render(140);
		const topStatusRow = lines[lines.length - 2]!;
		const bottomFooterRow = lines[lines.length - 1]!;

		const plainTop = stripAnsi(topStatusRow);
		const plainBottom = stripAnsi(bottomFooterRow);

		// Top row: amber Context bar (35%) right-aligned and NO 5h usage bar
		assert.ok(plainTop.includes("35%"), "Top status bar should render Context bar");
		assert.ok(topStatusRow.includes("\x1b[33m"), "Top status Context bar should be amber/yellow");
		assert.equal(plainTop.includes("AGY 5h"), false, "5h usage bar should be on bottom row, not top status row");

		// Bottom row: green 5h Usage bar with reset countdown right-aligned directly below Context
		assert.ok(
			/AGY 5h \(4h 2[23]m\) ███████░ 83% /.test(plainBottom),
			`Bottom row should render reset countdown beside 5h bar, got: ${plainBottom}`,
		);
		assert.ok(bottomFooterRow.includes("\x1b[32m"), "5h usage bar should use green (PALETTE.success)");
		assert.equal(plainBottom.includes("AGY 5h:83%"), false, "Bottom row must not duplicate plain-text quota");

		// Exact column-for-column vertical alignment of both block bars at the right edge!
		const topBarStart = plainTop.search(/[█░]/);
		const bottomBarStart = plainBottom.search(/[█░]/);
		assert.ok(topBarStart > 0 && bottomBarStart > 0);
		assert.equal(topBarStart, bottomBarStart, `Context bar (col ${topBarStart}) and Usage bar (col ${bottomBarStart}) must align at the exact same column`);
	} finally {
		view.dispose();
	}
});

