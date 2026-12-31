import assert from "node:assert/strict"; import { mkdirSync, readFileSync, writeFileSync } from "node:fs"; import { join } from "node:path"; import test from "node:test"; import { CheckpointStore } from "../extensions/lazypi/checkpoints.ts";
import { ExtensionsManager } from "../extensions/lazypi/extensions-manager.ts"; import { FuzzyCommandEngine } from "../extensions/lazypi/fuzzy-commands.ts"; import lazypi from "../extensions/lazypi/index.ts"; import { TranscriptMarkdownRenderer } from "../extensions/lazypi/markdown.ts";
import { PromptInput } from "../extensions/lazypi/prompt-input.ts";
import {
	expandSkillTagMentions,
	extractSkillSubcommandsFromContent,
	formatPromptForDisplay,
	formatSkillTagDescription,
	getSkillSubcommands,
	parseSkillTagMentions,
	searchSkillTagSuggestions,
	stripSkillFrontmatter,
} from "../extensions/lazypi/skill-tags.ts";
import { writeSupiSkillStatesBatch } from "../extensions/lazypi/supi-skills-store.ts"; import { TranscriptSectionCache, type TranscriptLine } from "../extensions/lazypi/transcript-renderer.ts"; import type { ManagedSkill } from "../extensions/lazypi/types.ts"; import { LazyPiWorkspaceView } from "../extensions/lazypi/workspace-view.ts";
import {
	cleanupDir,
	makeSkill,
	noopCallbacks,
	stripAnsi,
	tempDir,
	waitFor,
	withAgentDir,
	withTempDir,
} from "./test-helpers.ts";

function writeSkillFixture(root: string): ManagedSkill[] {
	mkdirSync(join(root, "extensions", "lazypi"), { recursive: true }); writeFileSync(join(root, "package.json"), '{ "name": "demo" }\n', "utf8"); writeFileSync(join(root, "README.md"), "# Demo\n", "utf8"); writeFileSync(join(root, "extensions", "lazypi", "index.ts"), "export default () => {};\n", "utf8");
	const writeSkill = (name: string, content: string) => {
		const dir = join(root, ".pi", "skills", name); mkdirSync(dir, { recursive: true }); const filePath = join(dir, "SKILL.md"); writeFileSync(filePath, content, "utf8"); return filePath;
	};
	const s1Path = writeSkill(
		"diagnosing-bugs",
		[
			"---",
			"name: diagnosing-bugs",
			"description: Systematic diagnosis loop for hard bugs.",
			"---",
			"",
			"# Diagnosing Bugs",
			"Reproduce first. Mentioning @skill:hidden-perf in docs must not re-expand.",
		].join("\n"),
	);
	const s2Path = writeSkill(
		"hidden-perf",
		"\uFEFF---\r\nname: hidden-perf\r\ndescription: Measure flamegraphs and latency.\r\ndisable-model-invocation: true\r\n---\r\n\r\n# Perf Audit\r\nProfile before optimizing.\r\n",
	);
	const s3Path = writeSkill(
		"off-review",
		["---", "name: off-review", "description: Strict adversarial code review checklist.", "---", "", "# Code Review", "Check edge cases, races, and error paths."].join("\n"),
	);
	const s4Path = join(root, ".pi", "skills", "broken-skill", "SKILL.md"); const base = { scope: "project", source: "local", sourceDefaultDisabled: false, canPersistToSettings: true };
	return [
		makeSkill({
			...base,
			name: "diagnosing-bugs",
			description: "Systematic diagnosis loop for hard bugs.",
			filePath: s1Path,
			group: "debugging",
			groupColor: "\x1b[36m",
			state: "enabled",
			stateSource: "default",
			enabled: true,
		} as any),
		makeSkill({
			...base,
			name: "hidden-perf",
			description: "Measure flamegraphs and latency.",
			filePath: s2Path,
			group: "performance",
			groupColor: "\x1b[33m",
			state: "model-disabled",
			stateSource: "project",
			sourceDefaultDisabled: true,
			enabled: true,
		} as any),
		makeSkill({
			...base,
			scope: "global",
			name: "off-review",
			description: "Strict adversarial code review checklist.",
			filePath: s3Path,
			group: "quality",
			groupColor: "\x1b[35m",
			state: "disabled",
			stateSource: "global",
			enabled: false,
		} as any),
		makeSkill({
			...base,
			scope: "global",
			name: "broken-skill",
			description: "Points to missing SKILL.md",
			filePath: s4Path,
			group: "misc",
			groupColor: "\x1b[32m",
			state: "disabled",
			stateSource: "global",
			enabled: false,
		} as any),
	];
}

function makeSkillEngine(root: string, skills: ManagedSkill[], checkpoints: unknown[] = []) {
	return new FuzzyCommandEngine({
		getCommands: () => [],
		getModels: () => [],
		getCheckpoints: () => checkpoints as any,
		getSkills: () => skills,
		getCwd: () => root,
	} as any);
}

test("parseSkillTagMentions and stripSkillFrontmatter basics", () => {
	const parsed = parseSkillTagMentions(
		[
			"@skill:diagnosing-bugs @skill:hidden-perf, (@skill:off-review).",
			"Ignore email@skill:fake @extensions/lazypi/index.ts @c01 @skill: @skill:foo/bar",
			"@skill:diagnosing-bugs again",
			'<skill name="already" location="/tmp/SKILL.md">\nReferences are relative to /tmp.\n\n@skill:inside-xml\n</skill>',
		].join("\n"),
	);
	assert.deepEqual(
		parsed.map((m) => m.name),
		["diagnosing-bugs", "hidden-perf", "off-review", "diagnosing-bugs"],
	);
	const withFm = "\uFEFF---\r\nname: demo\r\ndescription: test\r\n---\r\n\r\n# Title\r\n\r\nBody\r\n---\r\nFooter\r\n"; assert.equal(stripSkillFrontmatter(withFm), "# Title\n\nBody\n---\nFooter"); const withoutFm = "# Plain Markdown\n\n---\n\nSection 2\n";
	assert.equal(stripSkillFrontmatter(withoutFm), "# Plain Markdown\n\n---\n\nSection 2");
});

test("expandSkillTagMentions injects multiple skills in order with dedup and graceful fallbacks", async () => {
	await withTempDir("lazypi-skill-tags-", (root) => {
		const skills = writeSkillFixture(root); const raw = "@skill:hidden-perf @skill:off-review @skill:hidden-perf @skill:unknown-one @skill:broken-skill explain @extensions/lazypi/index.ts and @c01"; const res = expandSkillTagMentions(raw, skills); assert.equal(res.changed, true);
		assert.deepEqual(
			res.injectedSkills.map((s) => s.name),
			["hidden-perf", "off-review"],
		);
		assert.deepEqual(res.unknownSkills, ["unknown-one"]); assert.equal(res.failedSkills.length, 1); assert.equal(res.failedSkills[0]!.name, "broken-skill"); const perfIdx = res.text.indexOf('<skill name="hidden-perf"'); const revIdx = res.text.indexOf('<skill name="off-review"');
		assert.ok(perfIdx >= 0 && revIdx > perfIdx, "skills must be injected in first-seen order"); assert.equal(res.text.match(/<skill name="hidden-perf"/g)?.length, 1, "repeated skill mention must be deduplicated");
		assert.ok(
			res.text.includes(`References are relative to ${join(root, ".pi", "skills", "hidden-perf")}.`),
			"must include skill baseDir relative reference notice",
		);
		assert.ok(res.text.includes("# Perf Audit\nProfile before optimizing.")); assert.ok(!res.text.includes("disable-model-invocation"), "frontmatter must be stripped"); assert.equal(res.remainingText, "@skill:unknown-one @skill:broken-skill explain @extensions/lazypi/index.ts and @c01");
		assert.ok(res.text.endsWith(res.remainingText)); assert.equal(skills[1]!.state, "model-disabled"); assert.equal(skills[2]!.state, "disabled"); assert.equal(skills[2]!.enabled, false); const docSkillRes = expandSkillTagMentions("@skill:diagnosing-bugs check bug", skills); assert.equal(docSkillRes.changed, true);
		assert.deepEqual(
			docSkillRes.injectedSkills.map((s) => s.name),
			["diagnosing-bugs"],
		);
		const secondPass = expandSkillTagMentions(docSkillRes.text, skills); assert.equal(secondPass.changed, false, "second pass must not re-expand @skill inside <skill> body"); assert.equal(secondPass.text, docSkillRes.text);
	});
});

test("unified @ fuzzy search surfaces skills alongside files, filters @skill:, and preserves path queries", async () => {
	await withTempDir("lazypi-skill-tags-", (root) => {
		const skills = writeSkillFixture(root);
		const engine = makeSkillEngine(root, skills, [
			{
				id: "c01",
				index: 1,
				title: "Initial checkpoint",
				explicitTitle: true,
				pinned: false,
				streaming: false,
				createdAt: Date.now(),
				userPrompt: "init",
				assistantText: "ok",
				thinkingText: "",
				tools: [],
				diffs: [],
			},
		]);
		const bare = engine.searchAtReferences("@", 10); assert.ok(bare.some((s) => s.kind === "dir" && s.label === "@extensions/"), "bare @ must include dirs"); assert.ok(bare.some((s) => s.kind === "file" && s.label === "@package.json"), "bare @ must include files");
		assert.ok(bare.some((s) => s.kind === "skill"), "bare @ must also surface skills"); const skillOnly = engine.searchAtReferences("@skill:", 10); assert.equal(skillOnly.length, skills.length); assert.ok(skillOnly.every((s) => s.kind === "skill" && s.value.startsWith("@skill:")));
		const perfItem = skillOnly.find((s) => s.value === "@skill:hidden-perf"); const offItem = skillOnly.find((s) => s.value === "@skill:off-review"); assert.ok(perfItem?.description.includes("model-off"), "model-disabled skill must show model-off badge");
		assert.ok(perfItem?.description.includes("performance"), "skill description must include group hint"); assert.ok(offItem?.description.includes("off"), "disabled skill must show off badge"); assert.equal(formatSkillTagDescription(skills[0]!).startsWith("debugging"), true);
		assert.equal(engine.searchAtReferences("@skill:perf", 10)[0]!.value, "@skill:hidden-perf"); assert.equal(searchSkillTagSuggestions(skills, "quality", { limit: 5 })[0]!.value, "@skill:off-review");
		assert.equal(searchSkillTagSuggestions(skills, "flamegraphs", { limit: 5 })[0]!.value, "@skill:hidden-perf"); assert.equal(engine.searchAtReferences("@diag", 10)[0]!.value, "@skill:diagnosing-bugs");
		assert.equal(engine.searchAtReferences("@ext", 10)[0]!.label, "@extensions/", "file/dir prefix match stays crisp"); const slashQuery = engine.searchAtReferences("@extensions/", 10); assert.ok(slashQuery.length > 0); assert.ok(slashQuery.every((s) => s.kind === "dir" || s.kind === "file"));
		const dotSlash = engine.searchAtReferences("@./", 10); assert.ok(dotSlash.every((s) => s.kind === "dir" || s.kind === "file")); const ckpt = engine.searchAtReferences("@c01", 10); assert.equal(ckpt[0]!.value, "@c01"); assert.equal(ckpt[0]!.kind, "checkpoint");
	});
});

test("PromptInput chains @skill selections with @file tagging and renders distinct [SKILL] popup entries", async () => {
	await withTempDir("lazypi-skill-tags-", async (root) => {
		const skills = writeSkillFixture(root); const engine = makeSkillEngine(root, skills); const prompt = new PromptInput(engine); prompt.setText("@skill:perf"); assert.ok(prompt.hasSuggestions()); assert.equal(prompt.getSuggestions()[0]!.value, "@skill:hidden-perf");
		const firstAccept = prompt.handleInput("\r"); assert.equal(firstAccept.action, "handled"); assert.equal(prompt.getText(), "@skill:hidden-perf "); assert.equal(prompt.hasSuggestions(), false); for (const ch of "@off") prompt.handleInput(ch); assert.ok(prompt.hasSuggestions());
		assert.equal(prompt.getSuggestions()[0]!.value, "@skill:off-review"); const secondAccept = prompt.handleInput("\t"); assert.equal(secondAccept.action, "handled"); assert.equal(prompt.getText(), "@skill:hidden-perf @skill:off-review "); for (const ch of "explain @pkg") prompt.handleInput(ch);
		assert.ok(prompt.getSuggestions().some((s) => s.value === "@package.json")); const fileAccept = prompt.handleInput("\r"); assert.equal(fileAccept.action, "handled"); assert.equal(prompt.getText(), "@skill:hidden-perf @skill:off-review explain @package.json ");
		const submit = prompt.handleInput("\r"); assert.equal(submit.action, "submit");
		if (submit.action === "submit") {
			assert.equal(submit.event.text, "@skill:hidden-perf @skill:off-review explain @package.json");
		}

		const wrapped = engine.wrapPiAutocompleteProvider({
			triggerCharacters: ["@", "/"],
			getSuggestions: async () => null,
			applyCompletion: (lines, cl, cc) => ({ lines, cursorLine: cl, cursorCol: cc }),
		});
		const nativeSugg = await wrapped.getSuggestions(["check @skill:perf"], 0, 17, { signal: new AbortController().signal }); assert.ok(nativeSugg && nativeSugg.items.length > 0); assert.equal(nativeSugg.items[0]!.value, "@skill:hidden-perf");
		const applied = wrapped.applyCompletion(["check @skill:perf"], 0, 17, nativeSugg.items[0]!, nativeSugg.prefix); assert.equal(applied.lines[0], "check @skill:hidden-perf ");

		const view = new LazyPiWorkspaceView({
			tui: { requestRender() {}, terminal: { columns: 120, rows: 34 } } as any,
			checkpoints: new CheckpointStore(),
			extensions: new ExtensionsManager(
				{ getCommands: () => [], getAllTools: () => [], getActiveTools: () => [], setActiveTools: () => {} } as any,
				{ version: 1, autoOpen: true, zenMode: false, extensionsCollapsed: false, extensionsTab: "skills", disabledSkills: [], disabledPlugins: [] } as any,
				() => {},
			),
			fuzzy: engine,
			callbacks: {
				...noopCallbacks(),
				getSessionMeta: () => ({
					cwd: root,
					cwdLabel: "~/tmp",
					modelLabel: "gemini-4-neon",
					thinkingLevel: "medium",
					contextLabel: "ctx 5%",
					costLabel: "$0.00",
					streaming: false,
					git: { branch: "main", dirty: false, added: 0, removed: 0, modifiedFiles: 0 },
				}),
			},
		} as any);
		view.handleInput("i"); view.handleInput("@"); const renderedBare = stripAnsi(view.render(120).join("\n"));
		for (const frag of ["@ Reference", "dir  ", "file ", "skill", "@skill:"]) {
			assert.ok(renderedBare.includes(frag), `expected bare @ popup to include ${frag}`);
		}
		for (const ch of "skill:") view.handleInput(ch); const renderedSkillOnly = stripAnsi(view.render(120).join("\n"));
		for (const frag of ["@ Skill", "model-off", "off"]) {
			assert.ok(renderedSkillOnly.includes(frag), `expected @skill: popup to include ${frag}`);
		}
	});
});

test("checkpoints and transcript condense expanded <skill> blocks concisely while Raw tab keeps full payload", async () => {
	await withTempDir("lazypi-skill-tags-", (root) => {
		const skills = writeSkillFixture(root); const expanded = expandSkillTagMentions("@skill:diagnosing-bugs @skill:hidden-perf fix the memory leak", skills); assert.equal(formatPromptForDisplay(expanded.text), "@skill:diagnosing-bugs @skill:hidden-perf fix the memory leak");
		const store = new CheckpointStore(); const ckpt = store.onUserPrompt(expanded.text);
		assert.ok(ckpt.title.startsWith("@skill:diagnosing-bugs @skill:hidden-perf"), `expected concise checkpoint title, got: ${ckpt.title}`);
		assert.equal(ckpt.title.includes("<skill"), false); const cache = new TranscriptSectionCache(); const md = new TranscriptMarkdownRenderer(); const transcriptLines: TranscriptLine[] = []; cache.buildFullTranscriptLines([ckpt], ckpt.id, 100, md, transcriptLines);
		const transcriptRendered = stripAnsi(transcriptLines.map((l) => l.line).join("\n")); assert.ok(transcriptRendered.includes("@skill:diagnosing-bugs @skill:hidden-perf fix the memory leak")); assert.equal(transcriptRendered.includes("References are relative to"), false);
		const rawLines: TranscriptLine[] = []; cache.buildRawTranscriptLines([ckpt], ckpt.id, 100, md, rawLines); const rawRendered = stripAnsi(rawLines.map((l) => l.line).join("\n")); assert.ok(rawRendered.includes('<skill name="diagnosing-bugs"')); assert.ok(rawRendered.includes('<skill name="hidden-perf"'));
	});
});

test("lazypi end-to-end prompt submission & input hook inject multiple hidden/disabled skills without mutating SuPi config", async () => {
	const root = tempDir("lazypi-skill-tags-"); const tempAgentDir = tempDir("lazypi-agent-skills-");
	try {
		writeSkillFixture(root);
		await withAgentDir(tempAgentDir, async () => {
			writeSupiSkillStatesBatch(
				[
					["hidden-perf", "model-disabled"],
					["off-review", "disabled"],
				],
				"project",
				{ cwd: root, agentDir: tempAgentDir },
			);
			const supiPath = join(root, ".pi", "supi", "config.json"); const supiBefore = readFileSync(supiPath, "utf8"); const handlers = new Map<string, Array<(...args: any[]) => any>>(); const sentMessages: string[] = []; const editorSubmitted: string[] = []; let mountedView: LazyPiWorkspaceView | undefined;
			const mockPi: any = {
				on(event: string, fn: (...args: any[]) => any) {
					const list = handlers.get(event) ?? []; list.push(fn); handlers.set(event, list); return () => {};
				},
				registerTool() {},
				registerCommand() {},
				registerShortcut() {},
				appendEntry() {},
				getCommands: () => [],
				getAllTools: () => [],
				getActiveTools: () => [],
				setActiveTools() {},
				getThinkingLevel: () => "medium",
				setThinkingLevel() {},
				setModel: async () => true,
				sendUserMessage(msg: string) {
					sentMessages.push(msg);
				},
			};
			lazypi(mockPi);
			const mockCtx: any = {
				hasUI: true,
				mode: "tui",
				cwd: root,
				model: { provider: "antigravity", id: "gemini-4-neon", name: "Gemini 4 Neon" },
				getContextUsage: () => ({ tokens: 1000, contextWindow: 100000, percent: 1 }),
				modelRegistry: { getAvailable: () => [], getAll: () => [] },
				sessionManager: {
					getBranch: () => [
						{ id: "u1", type: "message", timestamp: Date.now() - 5000, message: { role: "user", content: "Initial baseline" } },
						{ id: "a1", type: "message", timestamp: Date.now() - 4000, message: { role: "assistant", content: [{ type: "text", text: "Done" }] } },
					],
				},
				ui: {
					setStatus() {},
					notify() {},
					addAutocompleteProvider() {},
					getEditorComponent: () => undefined,
					setEditorComponent(factory: any) {
						const editor = factory({ requestRender() {}, terminal: { columns: 120, rows: 34 } }, {}, {});
						editor.onSubmit = (text: string) => {
							editorSubmitted.push(text);
						};
					},
					custom: async (factory: any) => {
						mountedView = factory({ requestRender() {}, terminal: { columns: 120, rows: 34 } }, {}, {}, () => {});
					},
				},
			};
			for (const fn of handlers.get("session_start") ?? []) await fn({}, mockCtx); await waitFor(() => mountedView); mountedView!.handleInput("i"); for (const ch of "@skill:hidden-perf @skill:off-review review @package.json from @c01") mountedView!.handleInput(ch); mountedView!.handleInput("\x1b");
			mountedView!.handleInput("\r"); await waitFor(() => editorSubmitted.length > 0 || sentMessages.length > 0); const submitted = editorSubmitted[0] ?? sentMessages[0] ?? ""; assert.ok(submitted.includes('<skill name="hidden-perf"'), "overlay submit must inject model-disabled skill");
			assert.ok(submitted.includes('<skill name="off-review"'), "overlay submit must inject disabled skill"); assert.ok(submitted.includes("review @package.json"), "overlay submit must preserve @file and user text");
			assert.ok(submitted.includes("[Checkpoint c01:"), "overlay submit must also expand @c01 checkpoint ref"); const inputHandlers = handlers.get("input") ?? []; assert.ok(inputHandlers.length > 0, "lazypi must register Pi input handler");
			const noopRes = await inputHandlers[0]!({ type: "input", text: submitted, source: "interactive" }, mockCtx); assert.equal(noopRes.action, "continue");
			const nativeRes = await inputHandlers[0]!(
				{ type: "input", text: "@skill:diagnosing-bugs @skill:off-review debug crash", source: "interactive" },
				mockCtx,
			);
			assert.equal(nativeRes.action, "transform"); assert.ok(nativeRes.text.includes('<skill name="diagnosing-bugs"')); assert.ok(nativeRes.text.includes('<skill name="off-review"')); assert.ok(nativeRes.text.endsWith("debug crash"));
			const slashRes = await inputHandlers[0]!({ type: "input", text: "/skill:diagnosing-bugs hello", source: "interactive" }, mockCtx); assert.equal(slashRes.action, "continue"); assert.equal(readFileSync(supiPath, "utf8"), supiBefore, "on-the-fly injection must never mutate saved SuPi config");
			for (const fn of handlers.get("session_shutdown") ?? []) await fn({}, mockCtx);
		});
	} finally {
		cleanupDir(root); cleanupDir(tempAgentDir);
	}
});

test("extractSkillSubcommandsFromContent parses markdown command tables, bullets, and skips code fences", async () => {
	await withTempDir("lazypi-skill-subcmds-parse-", (root) => {
		const skillDir = join(root, "impeccable");
		mkdirSync(join(skillDir, "reference"), { recursive: true });
		writeFileSync(join(skillDir, "reference", "quieter.md"), "# Quieter\nTone down loud elements.\n", "utf8");
		writeFileSync(join(skillDir, "reference", "distill.md"), "# Distill\nRemove clutter.\n", "utf8");
		const content = [
			"---",
			"name: impeccable",
			"description: Frontend design skill",
			"---",
			"# Impeccable",
			"",
			"## Commands",
			"",
			"| Command | Description |",
			"|---------|-------------|",
			"| `quieter` | [Tone down aggressive designs](reference/quieter.md) |",
			"| `distill` | [Strip to essence](reference/distill.md) |",
			"| `escape` | [Bad path](../outside.md) |",
			"| `web` | [External](https://example.com/a.md) |",
			"",
			"```md",
			"| `ignored` | Inside code fence |",
			"```",
			"",
			"## Actions",
			"- `polish`: Final pass on spacing and contrast",
		].join("\n");
		const subs = extractSkillSubcommandsFromContent(content, skillDir);
		assert.deepEqual(
			subs.map((s) => s.name),
			["quieter", "distill", "escape", "web", "polish"],
		);
		assert.equal(subs[0]!.referencePath, join(skillDir, "reference", "quieter.md"));
		assert.equal(subs[1]!.referencePath, join(skillDir, "reference", "distill.md"));
		assert.equal(subs[2]!.referencePath, undefined);
		assert.equal(subs[3]!.referencePath, undefined);
		assert.equal(subs[4]!.description, "Final pass on spacing and contrast");
	});
});

test("@skill subcommands surface in selector and expand/condense cleanly", async () => {
	await withTempDir("lazypi-skill-subcmds-e2e-", (root) => {
		const skillDir = join(root, ".pi", "skills", "impeccable");
		mkdirSync(join(skillDir, "reference"), { recursive: true });
		const skillPath = join(skillDir, "SKILL.md");
		writeFileSync(
			skillPath,
			[
				"---",
				"name: impeccable",
				"description: Frontend design polish toolkit",
				"---",
				"# Impeccable",
				"## Commands",
				"| Command | Description |",
				"|---------|-------------|",
				"| `quieter` | [Tone down aggressive or loud designs](reference/quieter.md) |",
				"| `distill` | [Strip to essence and remove complexity](reference/distill.md) |",
				"| `bolder` | [Amplify safe designs](reference/bolder.md) |",
			].join("\n"),
			"utf8",
		);
		writeFileSync(join(skillDir, "reference", "quieter.md"), "---\nname: quieter\n---\n# Quieter\nReduce visual noise.\n", "utf8");
		writeFileSync(join(skillDir, "reference", "distill.md"), "# Distill\nKeep only the essential elements.\n", "utf8");
		const skills: ManagedSkill[] = [
			makeSkill({ name: "impeccable", description: "Frontend design polish toolkit", filePath: skillPath, state: "enabled", enabled: true } as any),
		];
		assert.equal(getSkillSubcommands(skills[0]!).length, 3);

		const parentHits = searchSkillTagSuggestions(skills, "skill:impeccable", { limit: 10 });
		assert.equal(parentHits[0]!.value, "@skill:impeccable");
		assert.ok(parentHits.some((h) => h.value === "@skill:impeccable:quieter"), "expected subcommand quieter under @skill:impeccable");
		assert.ok(parentHits.some((h) => h.value === "@skill:impeccable:distill"), "expected subcommand distill under @skill:impeccable");

		const colonBaseHits = searchSkillTagSuggestions(skills, "skill:impeccable:", { limit: 10 });
		assert.equal(colonBaseHits[0]!.value, "@skill:impeccable");
		assert.ok(colonBaseHits.some((h) => h.value === "@skill:impeccable:quieter"));

		const colonHits = searchSkillTagSuggestions(skills, "skill:impeccable:qui", { limit: 10 });
		assert.equal(colonHits[0]!.value, "@skill:impeccable:quieter");

		const slashQueryHits = searchSkillTagSuggestions(skills, "skill:impeccable/dis", { limit: 10 });
		assert.equal(slashQueryHits[0]!.value, "@skill:impeccable:distill");

		const directHits = searchSkillTagSuggestions(skills, "skill:distill", { limit: 10 });
		assert.equal(directHits[0]!.value, "@skill:impeccable:distill");

		const mentions = parseSkillTagMentions("@skill:impeccable:quieter @skill:impeccable:distill @skill:impeccable/ignored polish hero");
		assert.deepEqual(
			mentions.map((m) => ({ name: m.name, subcommand: m.subcommand })),
			[
				{ name: "impeccable", subcommand: "quieter" },
				{ name: "impeccable", subcommand: "distill" },
			],
		);

		const expanded = expandSkillTagMentions("@skill:impeccable:quieter @skill:impeccable:distill polish hero", skills);
		assert.equal(expanded.changed, true);
		assert.equal(expanded.text.match(/<skill name="impeccable"/g)?.length, 1);
		assert.ok(expanded.text.includes('<skill_subcommand skill="impeccable" command="quieter"'));
		assert.ok(expanded.text.includes("Reduce visual noise."));
		assert.ok(expanded.text.includes('<skill_subcommand skill="impeccable" command="distill"'));
		assert.ok(expanded.text.includes("Keep only the essential elements."));
		assert.equal(formatPromptForDisplay(expanded.text), "@skill:impeccable:quieter @skill:impeccable:distill polish hero");
	});
});
