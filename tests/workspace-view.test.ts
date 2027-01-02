import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { visibleWidth } from "@earendil-works/pi-tui";
import { renderBoxPane } from "../extensions/lazypi/ansi.ts";
import { CheckpointStore } from "../extensions/lazypi/checkpoints.ts";
import { renderContextTreemapViewport } from "../extensions/lazypi/context-treemap.ts";
import { FuzzyCommandEngine } from "../extensions/lazypi/fuzzy-commands.ts";
import { PromptInput } from "../extensions/lazypi/prompt-input.ts";
import { DEFAULT_DIFF_CURSOR_BG } from "../extensions/lazypi/raw-highlight.ts";
import type { ManagedPlugin, ManagedSkill } from "../extensions/lazypi/types.ts";
import { resetCapabilitiesCache, setCapabilities } from "@earendil-works/pi-tui";
import { sanitizeTerminalLine } from "../extensions/lazypi/ansi.ts";
import { LazyPiWorkspaceView, parseContextPercentFromMeta, renderContextFillBar } from "../extensions/lazypi/workspace-view.ts";
import { assertViewportBounds, stripAnsi, withTempDir , makeSkill } from "./test-helpers.ts";

const typeKeys = (view: LazyPiWorkspaceView, seq: string | readonly string[]) => {
	for (const k of seq) view.handleInput(k);
};
const mouseClick = (x: number, y: number, w = 140, h = 36) => ({
	type: "click" as const, button: "left" as const, x, y, screenX: x, screenY: y, width: w, height: h, shift: false, alt: false, ctrl: false,
});
const mouseWheel = (x: number, y: number, wheelDelta: number, w = 140, h = 36) => ({
	type: "wheel" as const, button: "none" as const, x, y, screenX: x, screenY: y, width: w, height: h, shift: false, alt: false, ctrl: false, wheelDelta,
});
const baseMeta = (overrides: Record<string, unknown> = {}) => ({
	cwd: "/repo", cwdLabel: "~/repo", modelLabel: "gemini-4-neon", thinkingLevel: "high",
	contextLabel: "ctx 10%", costLabel: "$0.01", streaming: false,
	git: { branch: "main", dirty: false, added: 0, removed: 0, modifiedFiles: 0, diffs: [] },
	...overrides,
});
const baseExt = (overrides: Record<string, unknown> = {}) => ({
	getSkills: () => [], getPlugins: () => [], getMcpServers: () => [], getSkillGroups: () => [],
	getPendingChangeCount: () => 0,
	getCounts: () => ({ enabledSkills: 0, totalSkills: 0, enabledPlugins: 0, totalPlugins: 0, enabledMcp: 0, totalMcp: 0 }),
	toggleSkill: () => ({ ok: true, enabled: true, message: "" }),
	togglePlugin: () => ({ ok: true, enabled: true, message: "" }),
	setAllSkills() {}, setAllPlugins() {},
	...overrides,
}) as any;

const makeView = (opts: {
	cols?: number; rows?: number; checkpoints?: CheckpointStore; extensions?: any;
	fuzzy?: FuzzyCommandEngine; extensionsCollapsed?: boolean; extensionsTab?: "skills" | "plugins" | "mcp";
	outputTab?: "transcript" | "diff" | "tools" | "thinking" | "context" | "raw";
	callbacks?: Record<string, unknown>; meta?: Record<string, unknown>;
} = {}) => {
	const checkpoints = opts.checkpoints ?? new CheckpointStore();
	const submitted: string[] = [];
	const view = new LazyPiWorkspaceView({
		tui: { terminal: { columns: opts.cols ?? 130, rows: opts.rows ?? 32 }, requestRender() {} } as any,
		checkpoints,
		extensions: opts.extensions ?? baseExt(),
		fuzzy: opts.fuzzy ?? new FuzzyCommandEngine({ getCommands: () => [], getModels: () => [], getCheckpoints: () => checkpoints.getAll() }),
		extensionsCollapsed: opts.extensionsCollapsed ?? false,
		extensionsTab: opts.extensionsTab ?? "skills",
		outputTab: opts.outputTab,
		callbacks: {
			onSubmitPrompt: (ev: { text: string }) => submitted.push(ev.text),
			onToggleZen() {}, onToggleExtCollapse() {}, onExtensionsTabChange() {}, onPinCheckpoint() {},
			onRefreshAll() {}, onReloadSession() {}, onAbortStreaming() {},
			getSessionMeta: () => baseMeta(opts.meta),
			...opts.callbacks,
		} as any,
	});
	return { view, checkpoints, submitted };
};

function makeHarness(cols = 140, rows = 36, extraCallbacks: Record<string, unknown> = {}, extraMeta: Record<string, unknown> = {}) {
	const checkpoints = new CheckpointStore();
	checkpoints.onUserPrompt("Initial lazygit TUI layout");
	checkpoints.onAssistantEnd([{ type: "text", text: "Built 4-pane grid with checkpoints." }]);
	checkpoints.recordExplicitCheckpoint("Scaffold 4-pane grid", "Created responsive layout", false);
	checkpoints.onAgentEnd();
	checkpoints.onUserPrompt("Add fuzzy /neo command matcher");
	checkpoints.onToolStart("t1", "edit", { path: "extensions/lazypi/fuzzy-commands.ts", oldText: "old", newText: "new1\nnew2" });
	checkpoints.onToolEnd("t1", "edit", { content: [{ type: "text", text: "ok" }] }, false);
	checkpoints.recordExplicitCheckpoint("Add fuzzy /model matcher", undefined, true);
	checkpoints.onAgentEnd();

	const skills: ManagedSkill[] = [
		{ name: "diagnosing-bugs", description: "Diagnosis loop", scope: "global", source: "user", filePath: "/skills/diagnosing-bugs/SKILL.md", group: "matt", groupColor: "\x1b[36m", state: "enabled", stateSource: "default", sourceDefaultDisabled: false, enabled: true, canPersistToSettings: true },
		{ name: "unity-cli", description: "Unity CLI", scope: "global", source: "user", filePath: "/skills/unity-cli/SKILL.md", group: "local", groupColor: "\x1b[35m", state: "disabled", stateSource: "global", sourceDefaultDisabled: false, enabled: false, canPersistToSettings: true },
	];
	const plugins: ManagedPlugin[] = [{ id: "npm:pi-web-access", name: "pi-web-access", type: "npm", version: "0.48.0", scope: "user", description: "Web search and fetch tools", tools: ["web_search", "fetch_content"], estimatedTokens: 1200, enabled: true, isSelf: false, requiresReloadForUi: false }];
	const extensions = baseExt({
		getSkills: () => skills, getPlugins: () => plugins,
		getCounts: () => ({ enabledSkills: skills.filter((s) => s.enabled).length, totalSkills: skills.length, enabledPlugins: plugins.filter((p) => p.enabled).length, totalPlugins: plugins.length }),
		toggleSkill: (name: string) => { const s = skills.find((x) => x.name === name)!; s.enabled = !s.enabled; return { ok: true, enabled: s.enabled, message: `toggled ${name}` }; },
		togglePlugin: (id: string) => { const p = plugins.find((x) => x.id === id)!; p.enabled = !p.enabled; return { ok: true, enabled: p.enabled, message: `toggled ${p.name}` }; },
		setAllSkills: (v: boolean) => skills.forEach((s) => { s.enabled = v; }),
		setAllPlugins: (v: boolean) => plugins.forEach((p) => { p.enabled = p.enabled && v; }),
	});
	const fuzzy = new FuzzyCommandEngine({
		getCommands: () => [{ name: "lazypi", description: "LazyPi TUI" }],
		getModels: () => [{ provider: "antigravity", id: "gemini-4-neon", name: "Gemini 4 Neon" }],
		getCheckpoints: () => checkpoints.getAll(),
	});
	let zenToggles = 0;
	let refreshCalls = 0;
	const { view, submitted } = makeView({
		cols, rows, checkpoints, extensions, fuzzy,
		callbacks: { onToggleZen: () => zenToggles++, onRefreshAll: () => refreshCalls++, ...extraCallbacks },
		meta: { cwdLabel: "~/Repositories/pi-frontend", contextLabel: "ctx 38%", costLabel: "$0.14", git: { branch: "main", dirty: true, added: 42, removed: 4, modifiedFiles: 2 }, ...extraMeta },
	});
	return { view, checkpoints, skills, plugins, getZenToggles: () => zenToggles, getRefreshCalls: () => refreshCalls, getSubmitted: () => submitted };
}

test("responsive sizing, vim/Kitty/mouse controls, Zen mode, and clean [2] Checkpoints", () => {
	for (const [cols, rows] of [[160, 42], [140, 36], [100, 28], [80, 24], [68, 22], [52, 16]] as const) {
		const { view } = makeHarness(cols, rows);
		const lines = view.render(cols);
		assert.equal(lines.length, rows);
		assertViewportBounds(lines, cols, rows, `${cols}x${rows}`);
		for (const l of lines) assert.equal(l.includes("\x1b[48;2;") || l.includes("\x1b[38;2;"), false);
		const plain = stripAnsi(lines.join("\n"));
		if (cols < 76) assert.ok(plain.includes("[1]Ses") && plain.includes("[2]Ckpt"));
		view.handleInput("i");
		assert.equal(stripAnsi(view.render(cols).join("\n")).includes("INSERT"), false);
	}

	const h = makeHarness();
	h.view.render(140);
	assert.equal(h.view.getSelectedCheckpointId(), "c02");
	h.view.handleInput("k");
	assert.equal(h.view.getSelectedCheckpointId(), "c01");
	h.view.handleInput("j");
	assert.equal(h.view.getSelectedCheckpointId(), "c02");
	assert.equal(h.view.isExtensionsEffectivelyCollapsed(), true);
	typeKeys(h.view, ["b", "\x02"]);
	assert.ok(h.view.isExtensionsEffectivelyCollapsed() && h.getRefreshCalls() === 0);
	h.view.handleInput("3");
	assert.equal(h.view.isExtensionsEffectivelyCollapsed(), false);
	h.view.handleInput("2");
	assert.equal(h.view.isExtensionsEffectivelyCollapsed(), true);
	h.view.handleInput("z");
	assert.equal(h.getZenToggles(), 1);
	typeKeys(h.view, "/neo");
	assert.equal(h.view.prompt.getSuggestions()[0]!.value, "/model gemini-4-neon");
	h.view.handleInput("\r");
	assert.equal(h.getSubmitted()[0], "/model gemini-4-neon");

	const hm = makeHarness(140, 36);
	hm.view.render(140);
	assert.equal(hm.view.handleMouse(mouseWheel(10, 10, -1))?.handled, true);
	assert.equal(hm.view.getSelectedCheckpointId(), "c01");
	hm.view.focusPane("extensions");
	const mLines = hm.view.render(140);
	const skillY = mLines.findIndex((l) => { const c = stripAnsi(l).slice(0, 44); return c.includes("●") && c.includes("diagnosing-bugs"); });
	assert.ok(skillY > 0 && hm.skills[0]!.enabled);
	hm.view.handleMouse(mouseClick(2, skillY));
	assert.equal(hm.skills[0]!.enabled, false);
	const zenY = mLines.findIndex((l) => stripAnsi(l).includes("[z] Zen"));
	hm.view.handleMouse(mouseClick(stripAnsi(mLines[zenY]!).indexOf("[z] Zen") + 1, zenY));
	assert.equal(hm.getZenToggles(), 1);

	const cLines = makeHarness(120, 28).view.render(120).map(stripAnsi);
	const hdrY = cLines.findIndex((l) => l.includes("[2] ") && l.includes("Code") && l.includes("Pin"));
	assert.ok(hdrY >= 0);
	const r1 = cLines[hdrY + 1]!.slice(0, 36);
	const r2 = cLines[hdrY + 2]!.slice(0, 36);
	assert.ok(r1.includes("c01") && r1.includes("Scaffold") && !r1.includes("+2") && r2.includes("c02") && r2.includes("Add fuzzy"));

	const hk = makeHarness(120, 32);
	hk.view.render(120);
	hk.view.handleInput("\x1b[107u");
	assert.equal(hk.view.getSelectedCheckpointId(), "c01");
	hk.view.handleInput("\x1b[27;1;106~");
	assert.equal(hk.view.getSelectedCheckpointId(), "c02");
	hk.view.handleInput("\x1b[51u");
	assert.equal(hk.view.isExtensionsEffectivelyCollapsed(), false);
	hk.view.handleInput("\x1b[50u");
	assert.equal(hk.view.isExtensionsEffectivelyCollapsed(), true);
	typeKeys(hk.view, ["\x1b[47u", "\x1b[110u", "\x1b[101u", "\x1b[111u", "\x1b[13u"]);
	assert.equal(hk.getSubmitted()[0], "/model gemini-4-neon");
	hk.view.handleInput("\x1b[122u");
	assert.equal(hk.getZenToggles(), 1);

	const hz = makeHarness(120, 26);
	hz.view.setZenMode(true);
	const zLines = hz.view.render(120);
	const zPlain = stripAnsi(zLines.join("\n"));
	assert.equal(zLines.length, 26);
	for (const hidden of ["[1] Status", "[2] Checkpoints", "[3] Skills · Plugins"]) assert.equal(zPlain.includes(hidden), false);
	for (const shown of ["π  Transcript", "[z] Sidebar", "❯", "Add fuzzy /model matcher"]) assert.ok(zPlain.includes(shown));
});

test("scrolling, Diff scope/review entry, panel resize, Shift+J/K hold repeats, and [ ] sub-tab routing", () => {
	const ckScroll = new CheckpointStore();
	for (let i = 1; i <= 4; i++) {
		ckScroll.onUserPrompt(`Prompt for checkpoint ${i}`);
		ckScroll.onAssistantEnd([{ type: "text", text: Array.from({ length: 10 }, (_, k) => `Checkpoint ${i} line ${k + 1} content`).join("\n") }]);
		ckScroll.recordExplicitCheckpoint(`Milestone ${i}`, undefined, false);
		ckScroll.onAgentEnd();
	}
	const sv = makeView({ cols: 120, rows: 24, checkpoints: ckScroll }).view;
	sv.render(120);
	assert.ok(sv.getSelectedCheckpointId() === "c04" && sv.getOutputScroll() > 0);
	sv.focusPane("output");
	sv.handleInput("g");
	sv.render(120);
	assert.deepEqual([sv.getOutputScroll(), sv.getSelectedCheckpointId()], [0, "c01"]);
	typeKeys(sv, ["\x04", "\x04"]);
	sv.render(120);
	assert.notEqual(sv.getSelectedCheckpointId(), "c01");
	sv.focusPane("checkpoints");
	sv.handleInput("G");
	sv.render(120);
	const sc4 = sv.getOutputScroll();
	sv.handleInput("k");
	sv.render(120);
	assert.ok(sv.getSelectedCheckpointId() === "c03" && sv.getOutputScroll() < sc4 && sv.getOutputScroll() > 0);

	const ckDiff = new CheckpointStore();
	ckDiff.onUserPrompt("Edit committed.ts");
	ckDiff.onToolStart("t1", "edit", { path: "src/committed-earlier.ts", oldText: "old", newText: "new" });
	ckDiff.onToolEnd("t1", "edit", { content: [{ type: "text", text: "ok" }] }, false);
	ckDiff.onAgentEnd();
	ckDiff.onUserPrompt("Run tests");
	ckDiff.onAssistantEnd([{ type: "text", text: "All tests pass." }]);
	ckDiff.onAgentEnd();
	const gitDiffs = [
		{ path: "src/alpha.ts", status: "M" as const, source: "git" as const, added: 3, removed: 1, lines: [{ kind: "hunk" as const, text: "@@ -1,2 +1,4 @@" }, { kind: "del" as const, lineNo: 1, text: "-const alpha = 1;" }, { kind: "add" as const, lineNo: 1, text: "+const alpha = 2;" }] },
		{ path: "src/beta.ts", status: "A" as const, source: "git" as const, added: 5, removed: 0, lines: [{ kind: "hunk" as const, text: "@@ -0,0 +1,5 @@" }, { kind: "add" as const, lineNo: 1, text: "+export const beta = true;" }] },
		{ path: "src/gamma-untracked.ts", status: "?" as const, source: "git" as const, added: 2, removed: 0, lines: [{ kind: "hunk" as const, text: "@@ untracked file src/gamma-untracked.ts @@" }, { kind: "add" as const, lineNo: 1, text: "+export const gamma = 42;" }] },
	];
	const dv = makeView({ cols: 130, rows: 30, checkpoints: ckDiff, outputTab: "diff", meta: { git: { branch: "main", dirty: true, added: 10, removed: 1, modifiedFiles: 3, diffs: gitDiffs } } }).view;
	const c02P = stripAnsi(dv.render(130).join("\n"));
	assert.ok(c02P.includes("c02 (0)") && c02P.includes("All changed (4)") && c02P.includes("No file changes recorded in c02"));
	dv.focusPane("checkpoints");
	dv.handleInput("k");
	const c01P = stripAnsi(dv.render(130).join("\n"));
	assert.ok(dv.getSelectedCheckpointId() === "c01" && c01P.includes("Diff(1)") && c01P.includes("c01 (1)") && c01P.includes("src/committed-earlier.ts") && !c01P.includes("src/alpha.ts"));
	dv.focusPane("output");
	dv.handleInput("s");
	const allP = stripAnsi(dv.render(130).join("\n"));
	assert.ok(allP.includes("Diff(4)") && allP.includes("All changed (4)") && allP.includes("src/alpha.ts") && allP.includes("src/beta.ts") && allP.includes("src/gamma-untracked.ts") && allP.includes("+const alpha = 2;") && !allP.includes("+export const beta = true;") && dv.getDiffSubFocus() === "files");
	dv.handleInput("j");
	assert.ok(dv.getOutputScroll() === 0 && stripAnsi(dv.render(130).join("\n")).includes("+export const beta = true;"));
	dv.handleInput("j");
	assert.ok(stripAnsi(dv.render(130).join("\n")).includes("+export const gamma = 42;"));
	dv.handleInput("\r");
	const revGamma = stripAnsi(dv.render(130).join("\n"));
	assert.ok(dv.taskboardHub.isDiffReviewActive() && revGamma.includes("src/gamma-untracked.ts") && !revGamma.includes("OLD (before)") && !revGamma.includes("[2] Checkpoints") && revGamma.includes("export const gamma = 42;"));
	assert.ok(revGamma.includes(" ▎ ") || revGamma.includes(" │ ") || revGamma.includes(" | "));
	typeKeys(dv, ["\x1b", "k"]);
	assert.ok(!dv.taskboardHub.isDiffReviewActive() && dv.getDiffSubFocus() === "files" && stripAnsi(dv.render(130).join("\n")).includes("+export const beta = true;"));
	dv.handleInput("\r");
	assert.ok(stripAnsi(dv.render(130).join("\n")).includes("src/beta.ts") && !stripAnsi(dv.render(130).join("\n")).includes("src/gamma-untracked.ts"));
	dv.handleInput("\x1b");

	const ckRes = new CheckpointStore();
	for (let i = 1; i <= 5; i++) {
		ckRes.onUserPrompt(`Prompt ${i}`);
		ckRes.onAssistantEnd([{ type: "text", text: Array.from({ length: 14 }, (_, k) => `Turn ${i} line ${k + 1}`).join("\n") }]);
		ckRes.onAgentEnd();
	}
	const resizes: Array<{ sidebarWidthRatio: number; diffFilesWidthRatio: number }> = [];
	const rv = makeView({
		cols: 130, rows: 24, checkpoints: ckRes,
		callbacks: { onLayoutResize: (r: { sidebarWidthRatio: number; diffFilesWidthRatio: number }) => resizes.push(r) },
		meta: { git: { branch: "main", dirty: true, added: 5, removed: 1, modifiedFiles: 1, diffs: [{ path: "a.ts", status: "M", source: "git", added: 5, removed: 1, lines: [{ kind: "add", lineNo: 1, text: "+line" }] }] } },
	}).view;
	rv.focusPane("checkpoints");
	rv.render(130);
	const sb0 = rv.getSidebarWidthRatio();
	rv.handleInput("}");
	assert.ok(rv.getSidebarWidthRatio() > sb0);
	rv.handleInput("\x1b[91;2u");
	assert.ok(rv.getSidebarWidthRatio() === sb0 && resizes.length >= 2);
	rv.focusPane("output");
	rv.handleInput("]");
	const df0 = rv.getDiffFilesWidthRatio();
	rv.handleInput("\x1b[93;2u");
	assert.ok(rv.getDiffFilesWidthRatio() > df0);
	rv.handleInput("{");
	assert.equal(rv.getDiffFilesWidthRatio(), df0);
	typeKeys(rv, ["[", "g"]);
	rv.render(130);
	rv.handleInput("\x1b[106;2u");
	const p1 = rv.getOutputScroll();
	assert.ok(p1 >= 10);
	rv.handleInput("\x1b[106:74;2:2u");
	const p2 = rv.getOutputScroll();
	assert.ok(p2 > p1);
	rv.handleInput("\x1b[106:74;2:3u");
	assert.equal(rv.getOutputScroll(), p2);
	rv.handleInput("KK");
	assert.ok(rv.getOutputScroll() < p1);

	const ckTab = new CheckpointStore();
	ckTab.onUserPrompt("First prompt");
	ckTab.onToolStart("t1", "edit", { path: "a.ts", oldText: "a", newText: "b" });
	ckTab.onToolEnd("t1", "edit", { content: [{ type: "text", text: "ok" }] }, false);
	ckTab.onAgentEnd();
	ckTab.onUserPrompt("Second prompt");
	ckTab.onAssistantEnd([{ type: "text", text: "Done" }]);
	ckTab.onAgentEnd();
	const tv = makeView({
		cols: 130, rows: 30, checkpoints: ckTab,
		extensions: baseExt({
			getSkills: () => [{ name: "s1", description: "Skill 1", scope: "global", source: "s", filePath: "/s", enabled: true, canPersistToSettings: false }],
			getPlugins: () => [{ id: "p1", name: "plug1", type: "npm", version: "1.0", scope: "user", description: "Plug", tools: [], estimatedTokens: 0, enabled: true, isSelf: false, requiresReloadForUi: false }],
			getCounts: () => ({ enabledSkills: 1, totalSkills: 1, enabledPlugins: 1, totalPlugins: 1 }),
		}),
	}).view;
	tv.focusPane("output");
	tv.render(130);
	tv.handleInput("]");
	assert.ok(tv.getSelectedCheckpointId() === "c02" && stripAnsi(tv.render(130).join("\n")).includes("All changed (1)"));
	tv.handleInput("[");
	assert.ok(stripAnsi(tv.render(130).join("\n")).includes("First prompt"));
	tv.focusPane("extensions");
	tv.handleInput("]");
	assert.ok(stripAnsi(tv.render(130).join("\n")).includes("plug1"));
	tv.focusPane("checkpoints");
	tv.handleInput("]");
	tv.render(130);
	assert.equal(tv.getSelectedCheckpointId(), "c01");
	tv.handleInput("[");
	tv.render(130);
	assert.equal(tv.getSelectedCheckpointId(), "c01");
	tv.handleInput("j");
	assert.equal(tv.getSelectedCheckpointId(), "c02");
	tv.handleInput("k");
	assert.equal(tv.getSelectedCheckpointId(), "c01");
});

test("Transcript markdown/streaming/Raw/cursor/compact tools, Skills cycling/inspector/collapse, and Pi submenus", async () =>
	withTempDir("lazypi-skill-preview-", (dir) => {
		const ckMd = new CheckpointStore();
		ckMd.onUserPrompt("Explain `highlightCode`");
		ckMd.onAssistantEnd([{ type: "text", text: "# Summary\n\nUse **bold** and `inlineCode` cleanly.\n\n```ts\nconst answer: number = 42;\n```\n\n- item one" }]);
		ckMd.onAgentEnd();
		let skillScope: "project" | "global" = "project";
		let skillSort: "alpha" | "group" = "group";
		const mdSkills = [
			{ name: "zeta-ui", description: "UI polish", scope: "global", source: "auto", filePath: "/skills/zeta-ui/SKILL.md", group: "emil", groupColor: "\x1b[36m", state: "enabled" as const, stateSource: "default", sourceDefaultDisabled: false, enabled: true, canPersistToSettings: true },
			{ name: "alpha-plan", description: "Planning", scope: "global", source: "auto", filePath: "/skills/alpha-plan/SKILL.md", group: "pstack", groupColor: "\x1b[35m", state: "model-disabled" as const, stateSource: "global", sourceDefaultDisabled: true, enabled: true, canPersistToSettings: true },
		];
		const mv = makeView({
			cols: 132, rows: 32, checkpoints: ckMd,
			extensions: baseExt({
				getSkills: () => mdSkills, getSkillScope: () => skillScope, getSkillSort: () => skillSort,
				setSkillScope: (n: "project" | "global") => { skillScope = n; }, setSkillSort: (n: "alpha" | "group") => { skillSort = n; },
				cycleSkill: (name: string) => {
					const s = mdSkills.find((x) => x.name === name)!;
					s.state = (s.state === "enabled" ? "model-disabled" : s.state === "model-disabled" ? "disabled" : "enabled") as never;
					s.stateSource = skillScope; s.enabled = s.state !== "disabled";
					return { ok: true, enabled: s.enabled, state: s.state, message: `${name} -> ${s.state}` };
				},
				getCounts: () => ({ enabledSkills: 2, totalSkills: 2, enabledPlugins: 0, totalPlugins: 0 }),
			}),
		}).view;
		const rawTr = mv.render(132).join("\n");
		assert.ok(!rawTr.includes("\x1b[48;2;") && rawTr.includes("\x1b[33m") && rawTr.includes("Summary") && rawTr.includes("\x1b[35m") && rawTr.includes("inlineCode") && rawTr.includes("const") && rawTr.includes("42"));
		mv.focusPane("extensions");
		const grpRaw = mv.render(132).join("\n");
		const grpPlain = stripAnsi(grpRaw);
		assert.ok(grpPlain.includes("[t] Project") && grpPlain.includes("[S]ort: Group") && grpPlain.includes("emil (1)") && grpPlain.includes("pstack (1)"));
		for (const expected of ["model-disabled", "disabled", "enabled"] as const) { mv.handleInput(" "); assert.equal(mdSkills[0]!.state, expected); }
		mv.handleInput("\t");
		assert.equal(mdSkills[0]!.state, "enabled");
		mv.focusPane("extensions");
		typeKeys(mv, ["t", "s"]);
		const alphaP = stripAnsi(mv.render(132).join("\n"));
		assert.ok(skillScope === "global" && skillSort === "alpha" && alphaP.includes("[t] Global") && alphaP.includes("[S]ort: A-Z") && alphaP.indexOf("alpha-plan") < alphaP.indexOf("zeta-ui"));

		const ckLive = new CheckpointStore();
		ckLive.onUserPrompt("Previous completed turn");
		ckLive.onAssistantEnd([{ type: "text", text: Array.from({ length: 20 }, (_, i) => `Old line ${i + 1}`).join("\n") }]);
		ckLive.onAgentEnd();
		const lv = makeView({ cols: 120, rows: 20, checkpoints: ckLive, extensionsCollapsed: true, meta: { streaming: true } }).view;
		lv.render(120);
		lv.focusPane("output");
		lv.handleInput("g");
		lv.render(120);
		ckLive.onUserPrompt("Stream live code");
		lv.onNewTurnStarted();
		ckLive.onAssistantStart([]);
		ckLive.onAssistantUpdate([], { type: "thinking_delta", delta: "Planning the streaming fix" });
		lv.onCheckpointsChanged();
		const thP = stripAnsi(lv.render(120).join("\n"));
		assert.ok(thP.includes("◆ Thinking…") && thP.includes("Planning the streaming fix") && lv.getOutputScroll() > 0);
		ckLive.onAssistantUpdate([{ type: "text", text: "Here is the code:\n\n```ts\nconst streamedToken = 123;" }]);
		lv.onCheckpointsChanged();
		const cdP = stripAnsi(lv.render(120).join("\n"));
		assert.ok(cdP.includes("streamedToken") && cdP.includes("◆ Streaming…"));

		let subOpen = true;
		let subClosed = 0;
		let subMouse = false;
		const smv = makeView({
			cols: 120, rows: 24, extensionsCollapsed: true,
			callbacks: {
				getActiveSubmenu: () => subOpen ? { title: "/settings", component: { render: (w: number) => ["→ Auto-compact: enabled".slice(0, w), "  Theme: terminal-native".slice(0, w)], invalidate() {}, handleMouse: () => { subMouse = true; return { handled: true, render: true }; } } } : undefined,
				onSubmenuClosed: () => subClosed++,
			},
		}).view;
		const subP = stripAnsi(smv.render(120).join("\n"));
		assert.ok(subP.includes("Pi · /settings") && subP.includes("Auto-compact: enabled") && subP.includes("[2] ") && subP.includes("[4] "));
		smv.handleMouse(mouseClick(50, 12, 120, 24));
		assert.equal(subMouse, true);
		subOpen = false;
		assert.ok(!stripAnsi(smv.render(120).join("\n")).includes("Pi · /settings") && subClosed === 1);

		const skillPath = join(dir, "SKILL.md");
		writeFileSync(skillPath, `---\nname: demo-skill\ndescription: Demo skill\n---\n\n# Demo Heading\n\nUse \`demoCmd\` carefully.\n\n${Array.from({ length: 30 }, (_, i) => `- Instruction step ${i + 1}`).join("\n")}\n`);
		const siv = makeView({
			cols: 132, rows: 28,
			extensions: baseExt({
				getSkills: () => [{ name: "demo-skill", description: "Demo skill", scope: "global", source: "auto", filePath: skillPath, group: "local", groupColor: "\x1b[36m", state: "enabled", stateSource: "default", sourceDefaultDisabled: false, enabled: true, canPersistToSettings: true }],
				getSkillScope: () => "project", getSkillSort: () => "group",
				getCounts: () => ({ enabledSkills: 1, totalSkills: 1, enabledPlugins: 0, totalPlugins: 0 }),
			}),
		}).view;
		try {
			siv.focusPane("extensions");
			assert.ok(stripAnsi(siv.render(132).join("\n")).includes("SKILL.md") && !siv.isExtInspectorFocused());
			siv.handleInput("\r");
			assert.ok(siv.isExtInspectorFocused());
			typeKeys(siv, "jjjjjk");
			assert.equal(siv.getExtInspectorScroll(), 4);
			siv.handleInput("J");
			const scP = stripAnsi(siv.render(132).join("\n"));
			assert.ok(scP.includes("Instruction step 20") || scP.includes("Instruction step 25"));
			siv.handleInput("\x1b");
			assert.equal(siv.isExtInspectorFocused(), false);
		} finally { siv.dispose(); }

		const ckRaw = new CheckpointStore();
		ckRaw.onUserPrompt(Array.from({ length: 10 }, (_, i) => `Prompt line ${i + 1}`).join("\n"));
		ckRaw.onAssistantUpdate([], { type: "thinking_delta", delta: "Deep reasoning step A\nDeep reasoning step B" });
		ckRaw.onAssistantEnd([], undefined);
		ckRaw.onToolStart("tc1", "bash", { command: "echo raw-arg-check", cwd: "/repo" });
		ckRaw.onToolEnd("tc1", "bash", { content: [{ type: "text", text: Array.from({ length: 50 }, (_, i) => `Tool out line ${i + 1}`).join("\n") }] }, false);
		ckRaw.onAssistantEnd([{ type: "text", text: "First turn assistant reply." }]);
		ckRaw.onAgentEnd();
		ckRaw.onUserPrompt("Second turn prompt");
		ckRaw.onAssistantEnd([{ type: "text", text: "Second turn reply." }]);
		ckRaw.onAgentEnd();
		let disables = 0;
		const copied: string[] = [];
		const rav = makeView({ cols: 130, rows: 32, checkpoints: ckRaw, callbacks: { onDisableLazyPi: () => disables++, onCopyText: (t: string) => copied.push(t) } }).view;
		try {
			const cleanP = stripAnsi(rav.render(130).join("\n"));
			assert.ok(cleanP.includes("Raw") && cleanP.includes("Prompt line 6") && !cleanP.includes("Prompt line 10") && !cleanP.includes("Deep reasoning step A"));
			rav.focusPane("output");
			rav.handleInput("g");
			assert.ok(rav.render(130).join("\n").includes(DEFAULT_DIFF_CURSOR_BG) && rav.getTranscriptCursor() === 0 && rav.getSelectedCheckpointId() === "c01");
			typeKeys(rav, "jj");
			assert.ok(rav.getTranscriptCursor() === 2 && stripAnsi(rav.render(130).join("\n")).includes("L3/"));
			typeKeys(rav, "rg");
			const rtRaw = rav.render(130).join("\n");
			const rtP = stripAnsi(rtRaw);
			assert.ok(rav.getOutputTab() === "raw" && rtRaw.includes(DEFAULT_DIFF_CURSOR_BG) && rtP.includes("Prompt line 10") && rtP.includes("◆ Thinking") && rtP.includes("Deep reasoning step B") && rtP.includes("echo raw-arg-check"));
			typeKeys(rav, "JJJ");
			assert.ok(stripAnsi(rav.render(130).join("\n")).includes("Tool out line 50") && rav.getTranscriptCursor() > 0);
			rav.handleInput("G");
			assert.ok(rav.getSelectedCheckpointId() === "c02" && stripAnsi(rav.render(130).join("\n")).includes("Second turn reply."));
			const bc = rav.getTranscriptCursor();
			assert.ok(bc > 0);
			typeKeys(rav, "k"); rav.render(130); assert.equal(rav.getTranscriptCursor(), bc - 1);
			typeKeys(rav, "k"); rav.render(130); assert.equal(rav.getTranscriptCursor(), bc - 2);
			typeKeys(rav, "jj"); rav.render(130); assert.equal(rav.getTranscriptCursor(), bc);
			rav.handleInput("g"); rav.render(130); rav.handleInput("y");
			assert.ok(copied.length === 1 && copied[0]!.includes("THINKING:") && copied[0]!.includes("Tool out line 50"));
			typeKeys(rav, "r]]");
			assert.ok(rav.getOutputTab() === "tools" && rav.render(130).join("\n").includes(DEFAULT_DIFF_CURSOR_BG));
			rav.handleInput("j");
			assert.equal(rav.getTranscriptCursor(), 1);
			rav.handleInput("Q");
			assert.equal(disables, 1);
		} finally { rav.dispose(); }

		const ckComp = new CheckpointStore();
		ckComp.onUserPrompt("Audit codebase");
		ckComp.onToolStart("t1", "bash", { command: "npm test" });
		ckComp.onToolEnd("t1", "bash", { content: [{ type: "text", text: "all 42 tests passed" }] }, false);
		ckComp.onToolStart("t2", "edit", { path: "src/app.ts", oldText: "const oldVal = 1;", newText: "const newVal = 2;" });
		ckComp.onToolEnd("t2", "edit", { content: [{ type: "text", text: "edited" }] }, false);
		ckComp.onAssistantEnd([{ type: "text", text: "Audit complete and all checks pass." }]);
		ckComp.onAgentEnd();
		const cv = makeView({ cols: 130, rows: 36, checkpoints: ckComp }).view;
		try {
			const tp = stripAnsi(cv.render(130).join("\n"));
			assert.ok(tp.includes("Audit complete and all checks pass.") && tp.includes("▸ bash") && tp.includes("▸ edit") && !tp.includes("@@ edit src/app.ts") && !tp.includes("const newVal = 2;") && tp.includes("all 42 tests passed"));
			ckComp.toggleToolExpanded("c01", 1);
			const ep = stripAnsi(cv.render(130).join("\n"));
			assert.ok(ep.includes("▾ edit") && ep.includes("const newVal = 2;"));
			ckComp.toggleToolExpanded("c01", 1);
			typeKeys(cv, "4]");
			assert.ok(stripAnsi(cv.render(130).join("\n")).includes("src/app.ts") && stripAnsi(cv.render(130).join("\n")).includes("const newVal = 2;"));
			cv.handleInput("]");
			const tlp = stripAnsi(cv.render(130).join("\n"));
			assert.ok(tlp.includes("bash") && tlp.includes("npm test") && tlp.includes("edit") && tlp.includes("src/app.ts"));
		} finally { cv.dispose(); }
	}));

test("Fork modal/sub-tab, Context treemap integration, QuickJump scroll & cache invalidation, and All-skills/group collapse", () => {
	const ckF = new CheckpointStore();
	ckF.onUserPrompt("First checkpoint"); ckF.onAssistantEnd([{ type: "text", text: "Done 1" }]); ckF.onAgentEnd();
	ckF.onUserPrompt("Second checkpoint"); ckF.onAssistantEnd([{ type: "text", text: "Done 2" }]); ckF.onAgentEnd();
	const forks: Array<{ id: string; name: string }> = [];
	const fv = makeView({ cols: 120, rows: 30, checkpoints: ckF, callbacks: { onForkCheckpoint: (id: string, name: string) => forks.push({ id, name }) } }).view;
	try {
		fv.focusPane("checkpoints");
		fv.handleInput("k");
		fv.handleInput("f");
		assert.ok(fv.getSelectedCheckpointId() === "c01" && !fv.isForkModalOpen());
		fv.handleInput("n");
		const mp = stripAnsi(fv.render(120).join("\n"));
		assert.ok(fv.isForkModalOpen() && mp.includes("Fork Checkpoint c01") && mp.includes("Name") && !mp.includes("From"));
		fv.handleInput("\x1b");
		assert.ok(!fv.isForkModalOpen() && forks.length === 0);
		fv.handleInput("n");
		typeKeys(fv, "try-oauth");
		assert.ok(stripAnsi(fv.render(120).join("\n")).includes("try-oauth"));
		fv.handleInput("\r");
		assert.deepEqual(forks, [{ id: "c01", name: "try-oauth" }]);
	} finally { fv.dispose(); }

	const fck = new CheckpointStore();
	fck.onUserPrompt("Alt fork prompt"); fck.onAssistantEnd([{ type: "text", text: "Alt fork detailed reply" }]); fck.onAgentEnd();
	const renamed: Array<{ path: string; name: string; isCurrent: boolean }> = [];
	const switched: string[] = [];
	const ftv = makeView({
		cols: 130, rows: 32, checkpoints: ckF,
		callbacks: {
			getForkTree: () => [
				{ path: "/s/root.jsonl", id: "root", name: "root-session", createdMs: 1000, modifiedMs: 2000, messageCount: 2, depth: 0, isCurrent: true, prefix: "" },
				{ path: "/s/alt.jsonl", id: "alt", name: "alt-approach", createdMs: 1100, modifiedMs: 2100, messageCount: 2, depth: 1, isCurrent: false, prefix: "└─" },
			],
			getForkPreviewCheckpoints: (p: string) => (p === "/s/alt.jsonl" ? fck.getAll() : []),
			onSwitchFork: (p: string) => switched.push(p),
			onRenameFork: (path: string, name: string, isCurrent: boolean) => renamed.push({ path, name, isCurrent }),
		},
	}).view;
	try {
		ftv.focusPane("checkpoints");
		ftv.handleInput("[");
		const ip = stripAnsi(ftv.render(130).join("\n"));
		assert.ok(ftv.getCheckpointFilter() === "forks" && ip.includes("Forks") && ip.includes("root-session") && ip.includes("alt-approach") && ip.includes("Done 2"));
		ftv.handleInput("j");
		const pp = stripAnsi(ftv.render(130).join("\n"));
		assert.ok(ftv.getForkCursor() === 1 && pp.includes("⑂ Fork Preview") && pp.includes("Alt fork detailed reply"));
		ftv.handleInput("r");
		assert.equal(ftv.isForkModalOpen(), true);
		for (let i = 0; i < 12; i++) ftv.handleInput("\x7f");
		typeKeys(ftv, "oauth-v2");
		ftv.handleInput("\r");
		assert.deepEqual(renamed, [{ path: "/s/alt.jsonl", name: "oauth-v2", isCurrent: false }]);
		ftv.handleInput("\r");
		assert.deepEqual(switched, ["/s/alt.jsonl"]);
	} finally { ftv.dispose(); }

	const ckCtx = new CheckpointStore();
	ckCtx.onUserPrompt("Initial short prompt"); ckCtx.onAssistantEnd([{ type: "text", text: "Short reply." }]); ckCtx.onAgentEnd();
	ckCtx.onUserPrompt("Read big file"); ckCtx.onAssistantEnd([{ type: "text", text: "Read complete." }]); ckCtx.onAgentEnd();
	const ctv = makeView({
		cols: 130, rows: 32, checkpoints: ckCtx,
		extensions: baseExt({ getSkills: () => [{ id: "s1", name: "obscura", path: "/a/obscura/SKILL.md", source: "user", group: "browser", groupColor: "\x1b[36m", enabled: true, state: "enabled", effectiveState: "enabled" }], getCounts: () => ({ enabledSkills: 1, totalSkills: 1, enabledPlugins: 0, totalPlugins: 0 }) }),
		callbacks: {
			getContextSnapshot: (t?: { id: string }) => t?.id === "c01"
				? { reportedTokens: 20000, contextWindow: 200000, estimatedUsedTokens: 20000, usedTokens: 20000, freeTokens: 180000, checkpointId: "c01", checkpointIndex: 1, totalCheckpoints: 2, isLatestCheckpoint: false, categories: [{ id: "system", label: "System Prompt", shortLabel: "System", tokens: 14000, color: "\x1b[36m" }, { id: "skills", label: "Skills Catalog", shortLabel: "Skills", tokens: 6000, color: "\x1b[32m" }] }
				: { reportedTokens: 120000, contextWindow: 200000, estimatedUsedTokens: 120000, usedTokens: 120000, freeTokens: 80000, checkpointId: "c02", checkpointIndex: 2, totalCheckpoints: 2, isLatestCheckpoint: true, categories: [{ id: "tool-calls", label: "Tool Calls", shortLabel: "Tools", tokens: 80000, color: "\x1b[33m", detail: "1 tool · 1 call", children: [{ id: "tool:read", label: "read", tokens: 80000, color: "\x1b[33m", detail: "1 call" }] }, { id: "skills", label: "Skills Catalog", shortLabel: "Skills", tokens: 24000, color: "\x1b[32m", detail: "1 visible", children: [{ id: "skill:obscura", label: "obscura", tokens: 24000, color: "\x1b[36m" }] }, { id: "system", label: "System Prompt", shortLabel: "System", tokens: 16000, color: "\x1b[36m" }] },
		},
	}).view;
	try {
		assert.ok(stripAnsi(ctv.render(130).join("\n")).includes("Thinking · Context · Raw"));
		ctv.focusPane("output");
		for (const [k, tab] of [["c", "context"], ["]", "raw"], ["[", "context"], ["[", "thinking"], ["]", "context"]] as const) { ctv.handleInput(k); assert.equal(ctv.getOutputTab(), tab); }
		const cRaw = ctv.render(130);
		const cP = stripAnsi(cRaw.join("\n"));
		assert.ok(ctv.isContextWindowMode() && cP.includes("@c02") && cP.includes("Tool Calls") && cP.includes("Free Context") && cP.includes("Window (f)") && !cRaw.some((l) => /\x1b\[48;(2|5);/.test(l)));
		ctv.focusPane("checkpoints"); ctv.handleInput("k");
		const c1P = stripAnsi(ctv.render(130).join("\n"));
		assert.ok(ctv.getSelectedCheckpointId() === "c01" && c1P.includes("@c01") && c1P.includes("90% free") && !c1P.includes("Tool Calls"));
		ctv.handleInput("j"); ctv.focusPane("output"); ctv.render(130); ctv.handleInput("\r");
		assert.ok(ctv.getContextDrillPath()[0] === "tool-calls" && stripAnsi(ctv.render(130).join("\n")).includes("‹ Context › Tool Calls") && stripAnsi(ctv.render(130).join("\n")).includes("read"));
		ctv.handleInput("\x1b"); assert.deepEqual(ctv.getContextDrillPath(), []);
		ctv.handleInput("j");
		assert.equal(ctv.getContextSelectedIndex(), 1);
		ctv.handleInput("f");
		assert.equal(ctv.isContextWindowMode(), false);
		const usedP = stripAnsi(ctv.render(130).join("\n"));
		assert.ok(usedP.includes("Used (f)"));
		assert.equal(usedP.includes("Free Context"), false);
		ctv.setZenMode(true);
		assert.ok(stripAnsi(ctv.render(130).join("\n")).includes("Thinking · Context · Raw"));
	} finally { ctv.dispose(); }

	const ckQj = new CheckpointStore();
	for (let i = 1; i <= 10; i++) { ckQj.onUserPrompt(`Task number ${i}`); ckQj.onAssistantEnd([{ type: "text", text: `Body AAA_${i}_ZZZ` }]); ckQj.onAgentEnd(); }
	const qv = makeView({ cols: 100, rows: 12, checkpoints: ckQj }).view;
	try {
		assert.ok(stripAnsi(qv.render(100).join("\n")).includes("Body AAA_10_ZZZ"));
		ckQj.getById("c10")!.assistantText = "Body BBB_10_ZZZ";
		assert.ok(stripAnsi(qv.render(100).join("\n")).includes("Body BBB_10_ZZZ"));
		qv.handleInput("\x10");
		for (let i = 0; i < 9; i++) qv.handleInput("\x1b[B");
		const mRaw = qv.render(100).join("\n");
		assert.ok(mRaw.includes("\x1b[7m") && stripAnsi(mRaw).includes("c10"));
	} finally { qv.dispose(); }

	const ah = makeHarness(140, 36);
	try {
		ah.view.focusPane("extensions");
		const iLines = ah.view.render(140);
		const tY = iLines.findIndex((l) => { const c = stripAnsi(l).slice(0, 48); return c.includes("[A]ll skills") && c.includes("Off"); });
		assert.ok(tY > 0 && ah.skills.some((s) => s.enabled));
		ah.view.handleMouse(mouseClick(6, tY));
		assert.equal(ah.skills.every((s) => !s.enabled), true);
		const offR = stripAnsi(ah.view.render(140)[tY]!).slice(0, 48);
		assert.ok(offR.includes("0/2") && offR.includes("On"));
		ah.view.handleMouse(mouseClick(6, tY));
		assert.equal(ah.skills.every((s) => s.enabled), true);
		ah.view.handleInput("A"); assert.equal(ah.skills.every((s) => !s.enabled), true);
		ah.view.handleInput("A"); assert.equal(ah.skills.every((s) => s.enabled), true);
		typeKeys(ah.view, ["\r", "A"]); assert.equal(ah.skills.every((s) => !s.enabled), true);
	} finally { ah.view.dispose(); }

	const persisted: string[][] = [];
	const gSkills = [
		{ name: "aws-s3", path: "/skills/aws-s3/SKILL.md", description: "S3", source: "global" as const, enabled: true, state: "enabled" as const, stateSource: "default" as const, group: "aws", groupColor: "\x1b[36m", groupOrder: 0 },
		{ name: "aws-iam", path: "/skills/aws-iam/SKILL.md", description: "IAM", source: "global" as const, enabled: false, state: "disabled" as const, stateSource: "global" as const, group: "aws", groupColor: "\x1b[36m", groupOrder: 0 },
		{ name: "impeccable", path: "/skills/impeccable/SKILL.md", description: "Design", source: "global" as const, enabled: true, state: "enabled" as const, stateSource: "default" as const, group: "design", groupColor: "\x1b[35m", groupOrder: 1 },
	];
	const gv = makeView({
		cols: 132, rows: 34,
		extensions: baseExt({ getSkills: () => gSkills, getSkillScope: () => "global", getSkillSort: () => "group", getMcpScope: () => "global", cycleSkillState: () => ({ ok: true, state: "enabled", message: "" }), clearSkillOverride: () => ({ ok: true, state: "enabled", message: "" }), getCounts: () => ({ enabledSkills: 2, totalSkills: 3, enabledPlugins: 0, totalPlugins: 0 }) }),
		callbacks: { onCollapsedSkillGroupsChange: (g: string[]) => persisted.push([...g]) },
	}).view;
	try {
		const left = () => gv.render(132).map((l) => stripAnsi(l).slice(0, 42)).join("\n");
		gv.focusPane("extensions");
		const ip = stripAnsi(gv.render(132).join("\n"));
		assert.ok(ip.includes("▾ aws (2)") && !ip.includes("▾ ● aws") && ip.includes("   ● aws-s3") && ip.includes("   ○ aws-iam") && ip.includes("▾ design (1)") && ip.includes("   ● impeccable"));
		gv.handleInput("c");
		assert.deepEqual([gv.isSkillGroupCollapsed("aws"), gv.getSelectedSkillGroup(), persisted.at(-1)], [true, "aws", ["aws"]]);
		assert.ok(left().includes("▸ aws (2)") && !left().includes("aws-s3") && left().includes("impeccable") && stripAnsi(gv.render(132).join("\n")).includes("Skill Group · aws"));
		typeKeys(gv, "/s3");
		assert.ok(left().includes("aws-s3"));
		gv.handleInput("\x1b");
		assert.ok(left().includes("▸ aws (2)") && !left().includes("aws-s3"));
		gv.handleInput(" ");
		assert.deepEqual([gv.isSkillGroupCollapsed("aws"), persisted.at(-1)], [false, []]);
		assert.ok(left().includes("▾ aws (2)") && left().includes("aws-s3"));
		gv.handleInput("\r"); assert.equal(gv.isSkillGroupCollapsed("aws"), true);
		gv.handleInput("\r"); assert.equal(gv.isSkillGroupCollapsed("aws"), false);
		const gl = gv.render(132).map(stripAnsi);
		const dY = gl.findIndex((l) => l.includes("▾ design (1)"));
		const dX = gl[dY]!.indexOf("design");
		gv.handleMouse(mouseClick(dX, dY, 132, 34));
		assert.ok(gv.isSkillGroupCollapsed("design") && left().includes("▸ design (1)") && !left().includes("impeccable"));
		gv.handleMouse(mouseWheel(dX, dY, -1, 132, 34));
		assert.equal(gv.getSelectedSkillGroup(), undefined);
		gv.handleInput("C"); assert.deepEqual([gv.getCollapsedSkillGroups(), persisted.at(-1)], [["aws", "design"], ["aws", "design"]]);
		gv.handleInput("C"); assert.deepEqual([gv.getCollapsedSkillGroups(), persisted.at(-1)], [[], []]);
	} finally { gv.dispose(); }
});

test("UI/UX audit regressions, compact tool interaction, context fill bars, TaskboardHub routing, and distilled UI", async () => {
	const pTop = stripAnsi(new PromptInput(new FuzzyCommandEngine({ getCommands: () => [], getModels: () => [], getCheckpoints: () => [] })).renderPromptBox({ width: 80, focused: true, streaming: true, streamingPhase: "thinking", spinnerFrame: 1, targetThreadLabel: "auth-worker" })[0]!);
	assert.ok(!pTop.includes("undefined") && pTop.includes("→ auth-worker") && pTop.includes("thinking"));

	const nb = renderBoxPane({ title: "Preset · MCP Servers", rightLabel: "Space toggle · Ctrl+A all · Enter apply · Esc back", bottomLeft: "Info", bottomRight: "Very long bottom right metadata string here", width: 44, height: 4, focused: true, lines: ["body"] });
	assert.ok(visibleWidth(nb[0]!) === 44 && visibleWidth(nb[3]!) === 44 && stripAnsi(nb[0]!).endsWith("╮") && stripAnsi(nb[0]!).includes("Preset") && stripAnsi(nb[3]!).endsWith("╯"));

	const unCtx = renderContextTreemapViewport({ snapshot: { reportedTokens: 1000, contextWindow: 1000, estimatedUsedTokens: 1000, usedTokens: 1000, freeTokens: 0, checkpointId: "c01", checkpointIndex: 1, totalCheckpoints: 3, isLatestCheckpoint: false, categories: [{ id: "system", label: "System Prompt", tokens: 1000, color: "\x1b[36m" }] }, drillPath: [], selectedIndex: 0, showWindowFree: true, isFocused: false, startX: 0, startY: 0, width: 80, height: 12, hitRegions: [] });
	const unRaw = unCtx.lines.join("\n");
	const unP = stripAnsi(unRaw);
	assert.ok(unRaw.includes("\x1b[33m\x1b[1m@c01") && !unP.includes("100.%") && unP.includes(" 100%") && !unRaw.includes("\x1b[7m") && !unP.includes("▌") && unRaw.includes("\x1b[33m\x1b[1m"));

	const h = makeHarness(140, 36);
	try {
		h.view.focusPane("checkpoints");
		assert.equal(h.view.isExtensionsEffectivelyCollapsed(), true);
		const sn = h.skills[0]!.name;
		h.view.focusPane("extensions");
		const fCol = h.view.render(140).map(stripAnsi).find((l) => l.slice(0, 44).includes(sn))!.indexOf(sn);
		h.view.handleInput("\r");
		assert.equal(h.view.render(140).map(stripAnsi).find((l) => l.slice(0, 44).includes(sn))!.indexOf(sn), fCol);
		typeKeys(h.view, ["\x1b", "n"]); assert.equal(h.skills.every((s) => !s.enabled), true);
		h.view.handleInput("a"); assert.equal(h.skills.every((s) => s.enabled), true);
		h.view.handleInput("?");
		const hp = stripAnsi(h.view.render(140).join("\n"));
		assert.ok(!hp.includes("Alt+EnterInsert") && !hp.includes("Ctrl+EnterInsert"));
		h.view.handleInput("\x1b");
		h.view.focusPane("checkpoints"); h.view.handleInput("n");
		const fLines = h.view.render(140).map(stripAnsi);
		const mY = fLines.findIndex((l) => l.includes("Same dir") && l.includes("Worktree"));
		h.view.handleMouse(mouseClick(fLines[mY]!.indexOf("Worktree") + 2, mY));
		assert.ok(h.view.isForkModalOpen() && h.view.isForkModalWorktree());
		h.view.handleMouse(mouseClick(1, 1));
		assert.equal(h.view.isForkModalOpen(), false);

		h.view.setZenMode(true); h.view.focusPane("prompt");
		typeKeys(h.view, ["h", "i", "\x02", "X", "\r"]);
		assert.ok(h.getSubmitted()[0] === "hXi" && h.view.getActiveFocus() === "output");
		h.view.handleInput("\t"); assert.equal(h.view.getActiveFocus(), "prompt");
		h.view.handleInput("\x1b"); assert.equal(h.view.getActiveFocus(), "output");
		h.view.handleInput("\x1b[Z"); assert.equal(h.view.getActiveFocus(), "prompt");
		h.view.handleInput("\x1b"); assert.equal(h.view.getActiveFocus(), "output");
		h.view.setZenMode(false);
		h.view.focusPane("checkpoints");
		assert.equal(stripAnsi(h.view.render(120).join("\n")).includes("· b"), false);
		h.view.focusPane("output"); h.view.handleInput("?");
		const hw = stripAnsi(h.view.render(120).join("\n"));
		assert.ok(hw.includes("Keybindings · [4] Transcript") && !hw.includes("Current Pane ·") && !hw.includes("b / Ctrl+B") && hw.includes("Transcript / Diff / Tools / Thinking") && hw.includes("Context / Raw)"));
		assert.ok(stripAnsi(h.view.render(52).join("\n")).includes("Keybindings · [4]"));
		const os0 = h.view.getOutputScroll();
		assert.ok(h.view.handleMouse(mouseWheel(25, 10, 1, 52, 20))?.handled && h.view.getOutputScroll() === os0);
		h.view.handleInput("\x1b");
		h.view.focusPane("extensions"); h.view.render(64); h.view.handleInput("\r");
		const ni = stripAnsi(h.view.render(64).join("\n"));
		assert.ok(h.view.isExtInspectorFocused() && ni.includes("diagnosing-bugs") && ni.includes("SKILL.md"));
		typeKeys(h.view, ["\x1b", "/", "d"]);
		assert.ok(stripAnsi(h.view.render(120).join("\n")).includes("/ d"));
		h.view.handleInput("\r");
		h.view.handleInput("\x1b");
		h.view.showToast("Important alert toast");
		const nr = h.view.render(54).map(stripAnsi);
		assert.ok(nr.at(-2)!.includes("Important alert") && !nr.at(-2)!.includes("[z] Zen") && nr.at(-1)!.includes("[z] Zen"));
	} finally { h.view.dispose(); }

	const mutations: string[] = [];
	let isWarm = false;
	const cacheMeta = () => ({ turnCount: isWarm ? 2 : 0, totalCacheRead: isWarm ? 5000 : 0, totalCacheWrite: isWarm ? 1000 : 0, totalInput: isWarm ? 6000 : 0, hitRate: isWarm ? 0.83 : 0, lastHitRate: isWarm ? 0.83 : 0, lastTurnMissed: false, breakCount: 0, estimatedSavingsUsd: 0, isWarm, pendingPrefixBustReason: "toggled skill" });
	const cv = makeView({
		cols: 120, rows: 32,
		extensions: baseExt({
			getSkills: () => [{ name: "my-skill", description: "Test", scope: "global", enabled: true, state: "enabled", stateSource: "project" }],
			getMcpServers: () => [{ name: "srv1", enabled: true, connected: true, exposure: "codemode", tools: ["search_a", "search_b", "search_c"].map((name) => ({ name, enabled: true })) }],
			getCounts: () => ({ enabledSkills: 1, totalSkills: 1, enabledPlugins: 0, totalPlugins: 0, enabledMcpServers: 1, totalMcpServers: 1 }),
			toggleSkill: () => ({ ok: true, message: "Toggled" }), unsetSkillOverride: () => ({ ok: true, message: "Reset" }),
			cycleMcpServerExposure: () => ({ ok: true, message: "Exposure" }), toggleMcpTool: () => ({ ok: true, message: "Tool" }),
		}),
		callbacks: { onPrefixMutated: (r: string) => mutations.push(r), getSessionMeta: () => baseMeta({ cwd: "/tmp/proj", cwdLabel: "proj", modelLabel: "claude-sonnet", thinkingLevel: "medium", contextLabel: "1k/200k", costLabel: "$0.00", cacheSummary: cacheMeta() }), getContextSnapshot: () => ({ contextWindow: 200_000, usedTokens: 1000, categories: [{ id: "sys", label: "System", tokens: 1000, color: "\x1b[36m" }], cacheSummary: cacheMeta() }) },
	}).view;
	try {
		cv.selectOutputTab("context");
		assert.equal(stripAnsi(cv.render(120).join("\n")).includes("Cache 0% hit"), false);
		isWarm = true; cv.onCheckpointsChanged();
		const wc = stripAnsi(cv.render(120).join("\n"));
		assert.ok(wc.includes("! Prefix cache will re-warm next turn") && !wc.includes("⚠"));
		cv.selectExtensionsTab("skills"); cv.handleInput("u");
		assert.ok(mutations.some((m) => m.includes("reset skill override")) && stripAnsi(cv.render(120).join("\n")).includes("! busts prompt cache") && !stripAnsi(cv.render(120).join("\n")).includes("⚠"));
		cv.selectExtensionsTab("mcp"); cv.handleInput("e");
		assert.ok(mutations.some((m) => m.includes("changed MCP exposure")));
		cv.render(120); typeKeys(cv, ["\r", "\t"]);
		assert.ok(mutations.some((m) => m.includes("toggled MCP tool srv1:search_a")));
		cv.handleMouse(mouseWheel(90, 10, 1, 120, 32));
		cv.handleInput("\t");
		assert.ok(mutations.some((m) => m.includes("toggled MCP tool srv1:search_b")));
	} finally { cv.dispose(); }

	const ph = makeHarness(90, 24);
	try {
		ph.checkpoints.onUserPrompt("Aleksandra Wisniewska-Kowalska super long checkpoint title that definitely truncates");
		ph.checkpoints.onAgentEnd();
		ph.view.onCheckpointsChanged();
		ph.view.focusPane("checkpoints");
		const rl = ph.view.render(90);
		const sel = rl.find((l) => l.includes("Aleksandra")) ?? "";
		assert.ok(sel.indexOf("…") > 0 && sel.slice(sel.indexOf("…")).includes("\x1b[7m"));
		ph.view.focusPane("output");
		const unfocusedSel = ph.view.render(90).find((l) => l.includes("Aleksandra")) ?? "";
		assert.ok(unfocusedSel.includes("\x1b[2m\x1b[7m"));
		ph.view.focusPane("checkpoints");
		assert.equal(stripAnsi(rl[0] ?? "").includes("…"), false);
		const t38 = stripAnsi(ph.view.render(38)[0] ?? "");
		assert.ok(!t38.includes("…") && t38.includes("[4]"));
		ph.view.setZenMode(true);
		assert.equal(stripAnsi(ph.view.render(60)[0] ?? "").includes("…"), false);
		ph.view.setZenMode(false);
		const bl = ph.view.render(90).map(stripAnsi);
		ph.view.handleMouse(mouseClick(bl.at(-1)!.indexOf("jump"), bl.length - 1, 90, 24));
		assert.ok(stripAnsi(ph.view.render(90).join("\n")).includes("1/3"));
		ph.view.handleInput("\x1b");
	} finally { ph.view.dispose(); }

	const ckT = new CheckpointStore();
	ckT.onUserPrompt("Inspect and patch threads");
	ckT.onAssistantEnd([{ type: "text", text: "Checking thread scanner now." }]);
	ckT.onToolStart("tc1", "read", { path: "extensions/lazypi/threads.ts", offset: 1, limit: 80 });
	ckT.onToolEnd("tc1", "read", { content: [{ type: "text", text: "line 1\nline 2\nline 3\nSECRET_READ_LINE" }] }, false);
	ckT.onToolStart("tc2", "edit", { path: "extensions/lazypi/threads.ts", oldText: "OLD_SENTINEL", newText: "NEW_SENTINEL" });
	ckT.onToolEnd("tc2", "edit", { content: [{ type: "text", text: "Replaced text." }] }, false);
	ckT.onAssistantEnd([{ type: "text", text: "Patched successfully." }]);
	ckT.onAgentEnd();
	let zt = 0;
	let ctxPct = 0;
	const tv = makeView({ cols: 120, rows: 32, checkpoints: ckT, callbacks: { onToggleZen: () => zt++ }, meta: { contextLabel: "ctx 0%", get contextPercent() { return ctxPct; } } }).view;
	try {
		const f0 = tv.render(120).map(stripAnsi);
		assert.ok(!f0.at(-2)!.includes("ctx 0%") && f0.at(-2)!.includes("░░░░░░░░ 0%") && !f0.at(-2)!.includes("[z] Zen") && (f0.at(-1)!.match(/\[z\] (?:Zen|zen)\b/g) ?? []).length === 1);
		assert.deepEqual([parseContextPercentFromMeta({ contextLabel: "ctx 38%" }), parseContextPercentFromMeta({ contextLabel: "50k/200k" }), stripAnsi(renderContextFillBar(2, 8)), stripAnsi(renderContextFillBar(50, 8))], [38, 25, "▏░░░░░░░ 2%", "████░░░░ 50%"]);
		ctxPct = 50;
		const f50 = tv.render(120).map(stripAnsi);
		assert.ok(f50.at(-2)!.includes("████░░░░ 50%"));
		tv.handleMouse(mouseClick(f0.at(-1)!.indexOf("[z] Zen") + 1, f0.length - 1, 120, 32));
		assert.equal(zt, 1);
		tv.handleMouse(mouseClick(f50.at(-2)!.indexOf("████░░░░") + 1, f50.length - 2, 120, 32));
		assert.equal(tv.getOutputTab(), "context");
		tv.setOutputTab("transcript");
		const cl = tv.render(120).map(stripAnsi);
		const cp = cl.join("\n");
		assert.ok(cp.includes("▸ read") && cp.includes("4 lines") && cp.includes("▸ edit") && !cp.includes("SECRET_READ_LINE") && !cp.includes("OLD_SENTINEL"));
		const eY = cl.findIndex((l) => l.includes("▸ edit"));
		tv.handleMouse(mouseClick(cl[eY]!.indexOf("▸ edit") + 2, eY, 120, 32));
		const ep = stripAnsi(tv.render(120).join("\n"));
		assert.ok(ep.includes("▾ edit") && ep.includes("OLD_SENTINEL") && ep.includes("NEW_SENTINEL") && ep.includes("Replaced text."));
		tv.handleInput("e");
		assert.ok(ckT.getById("c01")!.tools.every((t) => t.expanded) && stripAnsi(tv.render(120).join("\n")).includes("SECRET_READ_LINE"));
		tv.handleInput("G"); assert.ok(stripAnsi(tv.render(120).join("\n")).includes("OLD_SENTINEL"));
		tv.handleInput("e");
		assert.ok(ckT.getById("c01")!.tools.every((t) => !t.expanded) && !stripAnsi(tv.render(120).join("\n")).includes("SECRET_READ_LINE") && !stripAnsi(tv.render(120).join("\n")).includes("OLD_SENTINEL"));
	} finally { tv.dispose(); }

	const th = makeHarness(132, 34);
	try {
		th.view.handleInput("\x10");
		assert.ok(th.view.taskboardHub.isAnyModalOpen() && /Views|Switch View|View Switcher/.test(stripAnsi(th.view.render(132).join("\n"))));
		th.view.handleInput("\x1b"); assert.equal(th.view.taskboardHub.isAnyModalOpen(), false);
		th.view.handleInput("\x0a"); assert.ok(stripAnsi(th.view.render(132).join("\n")).includes("Jump to Checkpoint (Ctrl+J)"));
		th.view.handleInput("\x0a"); assert.equal(stripAnsi(th.view.render(132).join("\n")).includes("Jump to Checkpoint (Ctrl+J)"), false);
		typeKeys(th.view, ["4"]); th.view.setOutputTab("diff"); th.view.render(132);
		th.view.handleInput("R"); assert.equal(th.view.taskboardHub.isDiffReviewActive(), false);
		th.view.handleInput("\r");
		const rev = th.view.render(132);
		assert.ok(th.view.taskboardHub.isDiffReviewActive() && rev.length === 34 && !stripAnsi(rev.join("\n")).includes("OLD (before)") && !stripAnsi(rev.join("\n")).includes("[2] Checkpoints"));
		typeKeys(th.view, ["c", ..."Fix edge case here", "\r", "S"]);
		assert.ok(th.getSubmitted().at(-1)?.includes("Fix edge case here"));
		th.view.handleInput("\x1b");
		for (const open of [() => th.view.openOrgKanban(), () => th.view.openBtwOverlay("Quick question"), () => th.view.openQuotaModal()]) {
			open();
			assert.ok(th.view.taskboardHub.isAnyModalOpen() && th.view.render(132).length > 0);
			th.view.handleInput("i"); assert.notEqual(th.view.getActiveFocus(), "prompt");
			th.view.handleInput("\x1b"); if (th.view.taskboardHub.isAnyModalOpen()) th.view.handleInput("\x1b");
			assert.equal(th.view.taskboardHub.isAnyModalOpen(), false);
		}
	} finally { th.view.dispose(); }

	const qSnap = [{ providerId: "antigravity", label: "Antigravity", state: "live" as const, fetchedAt: Date.now(), windows: [{ id: "5h", label: "5h", remainingPercent: 83, resetsAt: Date.now() + (4 * 60 + 23) * 60_000, severity: "ok" as const }, { id: "weekly", label: "weekly", remainingPercent: 88, severity: "ok" as const }] }];
	assert.ok(renderContextFillBar(35, 8).includes("\x1b[33m") && !renderContextFillBar(35, 8).includes("\x1b[32m") && renderContextFillBar(90, 8).includes("\x1b[31m"));
	const bv = makeView({ cols: 140, rows: 32, outputTab: "context", callbacks: { getQuotaSnapshots: () => qSnap }, meta: { modelProvider: "antigravity", contextLabel: "ctx 35%", contextPercent: 35 } }).view;
	try {
		assert.ok(stripAnsi(bv.render(140).join("\n")).includes("Provider Quota") && stripAnsi(bv.render(140).join("\n")).includes("83%"));
		const bl = bv.render(140);
		const [topS, botF] = [bl.at(-2)!, bl.at(-1)!];
		const [pTopS, pBotF] = [stripAnsi(topS), stripAnsi(botF)];
		assert.ok(pTopS.includes("35%") && topS.includes("\x1b[33m") && !pTopS.includes("AGY 5h"));
		assert.ok(/AGY 5h \(4h 2[23]m\) ███████░ 83% /.test(pBotF) && botF.includes("\x1b[32m") && !pBotF.includes("AGY 5h:83%"));
		assert.equal(pTopS.search(/[█░]/), pBotF.search(/[█░]/));
	} finally { bv.dispose(); }

	let aborts = 0; let exits = 0; let btwAborted = false; let resolveAsk: (() => void) | undefined;
	const bcv = makeView({
		cols: 120, rows: 32, meta: { streaming: true, agentStreaming: true },
		callbacks: {
			onAbortStreaming: () => aborts++, onRequestExit: () => exits++,
			onBtwAsk: ({ signal }: { signal: AbortSignal }) => new Promise<string>((r) => { resolveAsk = () => r(""); signal.addEventListener("abort", () => { btwAborted = true; r(""); }); }),
		},
	}).view;
	try {
		bcv.openBtwOverlay("long side question");
		assert.ok(bcv.taskboardHub.btwOverlay.isOpen() && bcv.taskboardHub.btwOverlay.isStreaming());
		bcv.handleInput("\x03");
		assert.ok(btwAborted && aborts === 0 && exits === 0 && bcv.taskboardHub.btwOverlay.isOpen());
		bcv.handleInput("\x03");
		assert.ok(!bcv.taskboardHub.isAnyModalOpen() && aborts === 0 && exits === 0);
	} finally { resolveAsk?.(); bcv.dispose(); }

	const dh = makeHarness(120, 26);
	dh.checkpoints.onUserPrompt("Run check");
	dh.checkpoints.onToolStart("ok1", "read", { path: "a.ts" }); dh.checkpoints.onToolEnd("ok1", "read", { content: [{ type: "text", text: "hi" }] }, false);
	dh.checkpoints.onToolStart("err1", "bash", { command: "false" }); dh.checkpoints.onToolEnd("err1", "bash", { content: [{ type: "text", text: "boom" }] }, true);
	dh.checkpoints.onAssistantEnd([{ type: "text", text: "Done." }]); dh.checkpoints.onAgentEnd();
	try {
		assert.equal(stripAnsi(dh.view.render(120).join("\n")).includes("[1] Status"), false);
		dh.view.handleInput("1"); assert.ok(stripAnsi(dh.view.render(120).join("\n")).includes("[1] Status"));
		dh.view.focusPane("output");
		const dl = dh.view.render(120).map(stripAnsi);
		const rIdx = dl.findIndex((l) => l.includes("▸ read a.ts"));
		assert.ok(rIdx >= 0 && dl.findIndex((l) => l.includes("▸ ✗ bash false")) === rIdx + 1);
		dh.view.setOutputTab("diff"); dh.view.handleInput("s");
		const dfp = stripAnsi(dh.view.render(120).join("\n"));
		assert.ok(dfp.includes("Files") && !dfp.includes("╭─ Files"));
		dh.view.setZenMode(true);
		dh.view.handleInput("i");
		dh.view.handleInput("h");
		const zl = dh.view.render(120).map(stripAnsi);
		const pIdx = zl.findIndex((l) => l.trim() === "h");
		assert.ok(pIdx > 0 && !zl[pIdx - 1]!.includes("╭") && !zl[pIdx]!.startsWith("│") && !zl[pIdx]!.includes("❯"));
		dh.view.handleInput("\x7f");
		dh.view.handleInput("\x1b");
		dh.view.setZenMode(false); dh.view.focusPane("extensions");
		for (const w of [70, 100, 120]) assert.equal(stripAnsi(dh.view.render(w).at(-1)!).includes("…"), false, `w=${w}`);
	} finally { dh.view.dispose(); }
});

test("Skills tab navigates across collapsed and expanded skill groups with j/k without stale bodyCache resets", () => {
	const groupedSkills = [
		makeSkill({ name: "alpha", description: "A", group: "design", enabled: true, state: "enabled" }),
		makeSkill({ name: "beta", description: "B", group: "design", enabled: true, state: "enabled" }),
		makeSkill({ name: "gamma", description: "G", group: "ops", enabled: true, state: "enabled" }),
		makeSkill({ name: "delta", description: "D", group: "workflow", enabled: true, state: "enabled" }),
	];
	const { view } = makeView({
		cols: 120,
		rows: 26,
		extensions: baseExt({
			getSkills: () => groupedSkills,
			getSkillSort: () => "group",
			getCounts: () => ({ enabledSkills: 4, modelDisabledSkills: 0, totalSkills: 4, enabledPlugins: 0, totalPlugins: 0, enabledMcpServers: 0, totalMcpServers: 0 }),
		}),
	});
	try {
		view.focusPane("extensions");
		view.render(120);
		view.handleInput("C");
		const r0 = view.render(120).join("\n");
		assert.equal((view as any).s.selectedSkillGroup, "design");

		view.handleInput("j");
		const r1 = view.render(120).join("\n");
		assert.equal((view as any).s.selectedSkillGroup, "ops");
		assert.notEqual(r1, r0);

		view.handleInput("j");
		const r2 = view.render(120).join("\n");
		assert.equal((view as any).s.selectedSkillGroup, "workflow");
		assert.notEqual(r2, r1);

		view.handleInput("k");
		view.render(120);
		assert.equal((view as any).s.selectedSkillGroup, "ops");

		view.handleInput("C");
		view.render(120);
		view.handleInput("g");
		view.render(120);
		assert.equal((view as any).s.selectedSkillGroup, "design");
		view.handleInput("j");
		view.render(120);
		assert.equal((view as any).s.selectedSkillGroup, undefined);
		assert.equal((view as any).s.extCursor, 0);
		view.handleInput("j");
		view.render(120);
		assert.equal((view as any).s.extCursor, 1);
		view.handleInput("j");
		view.render(120);
		assert.equal((view as any).s.selectedSkillGroup, "ops");
	} finally {
		view.dispose();
	}
});

test("prompt box aligns with left edge of Checkpoints panel when Threads column is shown", () => {
	const threads = [
		{
			id: "t1", sessionPath: "/tmp/t1.jsonl", name: "main-thread", kind: "main" as const, status: "idle" as const,
			cwd: "/repo", projectRoot: "/repo", projectLabel: "repo", createdMs: 1000, modifiedMs: 2000,
			messageCount: 2, summary: "hi", depth: 0, prefix: "", isCurrent: true, hasChildren: false, childCount: 0,
		},
	];
	const { view } = makeView({
		cols: 120,
		rows: 26,
		callbacks: { getThreadTree: () => threads },
	});
	try {
		view.focusPane("checkpoints");
		const collapsedLines = view.render(120).map(stripAnsi);
		const ckptCol = collapsedLines[0]!.indexOf("╭─ [2]");
		assert.ok(ckptCol > 0);
		const promptTopY = collapsedLines.length - 5;
		assert.equal(collapsedLines[promptTopY]!.indexOf("╭"), ckptCol);
		assert.equal(collapsedLines[promptTopY]![ckptCol - 2], "│");

		view.focusPane("session");
		const expandedLines = view.render(120).map(stripAnsi);
		const expCkptCol = expandedLines[0]!.indexOf("╭─ [2]");
		assert.ok(expCkptCol >= 18);
		assert.equal(expandedLines[promptTopY]!.indexOf("╭", expCkptCol), expCkptCol);
		assert.equal(expandedLines[promptTopY + 2]![0], "╰");
	} finally {
		view.dispose();
	}
});

test("empty chat pane omits starter cheat sheet and displays active warnings and errors", () => {
	const emptyCk = new CheckpointStore();
	const { view } = makeView({
		cols: 120,
		rows: 24,
		checkpoints: emptyCk,
		extensions: baseExt({ getPendingChangeCount: () => 2 }),
	});
	try {
		const quiet = stripAnsi(view.render(120).join("\n"));
		assert.equal(quiet.includes("Keyboard-first workspace for Pi"), false);
		assert.ok(quiet.includes("2 extension changes pending /reload"));
		view.showToast("MCP server failed to connect", 5000, "error");
		const withErr = stripAnsi(view.render(120).join("\n"));
		assert.ok(withErr.includes("MCP server failed to connect"));
	} finally {
		view.dispose();
	}
});

test("transcript hides redundant file:// target URLs, preserves safe OSC 8 links, and opens links on click or Enter", () => {
	assert.equal(
		sanitizeTerminalLine("\x1b]8;;file:///tmp/a.ts\x1b\\a.ts\x1b]8;;\x1b\\\x1b]0;evil\x07\x1b]8;;javascript:alert(1)\x07x\x1b]8;;\x07"),
		"\x1b]8;;file:///tmp/a.ts\x1b\\a.ts\x1b]8;;\x1b\\x\x1b]8;;\x1b\\",
	);
	setCapabilities({ images: null, trueColor: true, hyperlinks: true });
	const opened: string[] = [];
	const ck = new CheckpointStore();
	ck.onUserPrompt("Inspect overlay");
	ck.onAssistantEnd([{ type: "text", text: "See [btw-overlay.ts](file:///home/fern/Projects/lazypi/extensions/lazypi/btw-overlay.ts#L10) and [docs](https://example.com)." }]);
	ck.onAgentEnd();
	const { view } = makeView({
		cols: 120,
		rows: 24,
		checkpoints: ck,
		callbacks: { onOpenUrl: (u: string) => { opened.push(u); return true; } },
	});
	try {
		const lines = view.render(120);
		const plain = lines.map(stripAnsi).join("\n");
		assert.ok(plain.includes("btw-overlay.ts"));
		assert.equal(plain.includes("file:///home/fern"), false);
		const linkY = lines.findIndex((l) => stripAnsi(l).includes("btw-overlay.ts"));
		assert.ok(linkY >= 0);
		assert.ok(lines[linkY]!.includes("\x1b]8;;file:///home/fern/Projects/lazypi/extensions/lazypi/btw-overlay.ts#L10"));
		const linkX = stripAnsi(lines[linkY]!).indexOf("btw-overlay.ts") + 2;
		view.handleMouse(mouseClick(linkX, linkY, 120, 24));
		assert.deepEqual(opened, ["file:///home/fern/Projects/lazypi/extensions/lazypi/btw-overlay.ts#L10"]);
	} finally {
		view.dispose();
		resetCapabilitiesCache();
	}
});
