import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { CheckpointStore } from "../extensions/lazypi/checkpoints.ts";
import { ExtensionsManager } from "../extensions/lazypi/extensions-manager.ts";
import { FuzzyCommandEngine } from "../extensions/lazypi/fuzzy-commands.ts";
import lazypi from "../extensions/lazypi/index.ts";
import { TranscriptMarkdownRenderer } from "../extensions/lazypi/markdown.ts";
import { PromptInput } from "../extensions/lazypi/prompt-input.ts";
import {
	expandSkillTagMentions,
	formatPromptForDisplay,
	formatSkillTagDescription,
	parseSkillTagMentions,
	searchSkillTagSuggestions,
	stripSkillFrontmatter,
} from "../extensions/lazypi/skill-tags.ts";
import { writeSupiSkillStatesBatch } from "../extensions/lazypi/supi-skills-store.ts";
import { TranscriptSectionCache, type TranscriptLine } from "../extensions/lazypi/transcript-renderer.ts";
import type { ManagedSkill } from "../extensions/lazypi/types.ts";
import { LazyPiWorkspaceView } from "../extensions/lazypi/workspace-view.ts";

const stripAnsi = (s: string) => s.replace(/\x1b\[[0-9;]*m/g, "");

function makeSkillFixtureDir(): { root: string; skills: ManagedSkill[] } {
	const root = mkdtempSync(join(tmpdir(), "lazypi-skill-tags-"));

	// Workspace files & folders
	mkdirSync(join(root, "extensions", "lazypi"), { recursive: true });
	writeFileSync(join(root, "package.json"), '{ "name": "demo" }\n', "utf8");
	writeFileSync(join(root, "README.md"), "# Demo\n", "utf8");
	writeFileSync(join(root, "extensions", "lazypi", "index.ts"), "export default () => {};\n", "utf8");

	// Skill 1: enabled
	const s1Dir = join(root, ".pi", "skills", "diagnosing-bugs");
	mkdirSync(s1Dir, { recursive: true });
	const s1Path = join(s1Dir, "SKILL.md");
	writeFileSync(
		s1Path,
		[
			"---",
			"name: diagnosing-bugs",
			"description: Systematic diagnosis loop for hard bugs.",
			"---",
			"",
			"# Diagnosing Bugs",
			"Reproduce first. Mentioning @skill:hidden-perf in docs must not re-expand.",
		].join("\n"),
		"utf8",
	);

	// Skill 2: model-disabled (hidden from model system prompt in lean setup)
	const s2Dir = join(root, ".pi", "skills", "hidden-perf");
	mkdirSync(s2Dir, { recursive: true });
	const s2Path = join(s2Dir, "SKILL.md");
	writeFileSync(
		s2Path,
		"\uFEFF---\r\nname: hidden-perf\r\ndescription: Measure flamegraphs and latency.\r\ndisable-model-invocation: true\r\n---\r\n\r\n# Perf Audit\r\nProfile before optimizing.\r\n",
		"utf8",
	);

	// Skill 3: fully disabled
	const s3Dir = join(root, ".pi", "skills", "off-review");
	mkdirSync(s3Dir, { recursive: true });
	const s3Path = join(s3Dir, "SKILL.md");
	writeFileSync(
		s3Path,
		[
			"---",
			"name: off-review",
			"description: Strict adversarial code review checklist.",
			"---",
			"",
			"# Code Review",
			"Check edge cases, races, and error paths.",
		].join("\n"),
		"utf8",
	);

	// Skill 4: missing/unreadable SKILL.md
	const s4Path = join(root, ".pi", "skills", "broken-skill", "SKILL.md");

	const skills: ManagedSkill[] = [
		{
			name: "diagnosing-bugs",
			description: "Systematic diagnosis loop for hard bugs.",
			scope: "project",
			source: "local",
			filePath: s1Path,
			group: "debugging",
			groupColor: "\x1b[36m",
			state: "enabled",
			stateSource: "default",
			sourceDefaultDisabled: false,
			enabled: true,
			canPersistToSettings: true,
		},
		{
			name: "hidden-perf",
			description: "Measure flamegraphs and latency.",
			scope: "project",
			source: "local",
			filePath: s2Path,
			group: "performance",
			groupColor: "\x1b[33m",
			state: "model-disabled",
			stateSource: "project",
			sourceDefaultDisabled: true,
			enabled: true,
			canPersistToSettings: true,
		},
		{
			name: "off-review",
			description: "Strict adversarial code review checklist.",
			scope: "global",
			source: "local",
			filePath: s3Path,
			group: "quality",
			groupColor: "\x1b[35m",
			state: "disabled",
			stateSource: "global",
			sourceDefaultDisabled: false,
			enabled: false,
			canPersistToSettings: true,
		},
		{
			name: "broken-skill",
			description: "Points to missing SKILL.md",
			scope: "global",
			source: "local",
			filePath: s4Path,
			group: "misc",
			groupColor: "\x1b[32m",
			state: "disabled",
			stateSource: "global",
			sourceDefaultDisabled: false,
			enabled: false,
			canPersistToSettings: true,
		},
	];

	return { root, skills };
}

test("parseSkillTagMentions extracts @skill:<name> in order and ignores emails, files, checkpoints, and skill XML", () => {
	const text = [
		"@skill:diagnosing-bugs @skill:hidden-perf, (@skill:off-review).",
		"Ignore email@skill:fake @extensions/lazypi/index.ts @c01 @skill: @skill:foo/bar",
		"@skill:diagnosing-bugs again",
		'<skill name="already" location="/tmp/SKILL.md">\nReferences are relative to /tmp.\n\n@skill:inside-xml\n</skill>',
	].join("\n");

	const mentions = parseSkillTagMentions(text);
	assert.deepEqual(
		mentions.map((m) => m.name),
		["diagnosing-bugs", "hidden-perf", "off-review", "diagnosing-bugs"],
	);
});

test("stripSkillFrontmatter strips YAML frontmatter, BOM, and CRLF while preserving body horizontal rules", () => {
	const withFm = "\uFEFF---\r\nname: demo\r\ndescription: test\r\n---\r\n\r\n# Title\r\n\r\nBody\r\n---\r\nFooter\r\n";
	assert.equal(stripSkillFrontmatter(withFm), "# Title\n\nBody\n---\nFooter");

	const withoutFm = "# Plain Markdown\n\n---\n\nSection 2\n";
	assert.equal(stripSkillFrontmatter(withoutFm), "# Plain Markdown\n\n---\n\nSection 2");
});

test("expandSkillTagMentions injects multiple skills (enabled, model-disabled, disabled) in order with deduplication and graceful fallbacks", () => {
	const { root, skills } = makeSkillFixtureDir();
	try {
		const raw =
			"@skill:hidden-perf @skill:off-review @skill:hidden-perf @skill:unknown-one @skill:broken-skill explain @extensions/lazypi/index.ts and @c01";
		const res = expandSkillTagMentions(raw, skills);

		assert.equal(res.changed, true);
		assert.deepEqual(
			res.injectedSkills.map((s) => s.name),
			["hidden-perf", "off-review"],
		);
		assert.deepEqual(res.unknownSkills, ["unknown-one"]);
		assert.equal(res.failedSkills.length, 1);
		assert.equal(res.failedSkills[0]!.name, "broken-skill");

		// Verify Pi-native <skill name="..." location="..."> formatting & ordering
		const perfIdx = res.text.indexOf('<skill name="hidden-perf"');
		const revIdx = res.text.indexOf('<skill name="off-review"');
		assert.ok(perfIdx >= 0 && revIdx > perfIdx, "skills must be injected in first-seen order");
		assert.equal(
			res.text.match(/<skill name="hidden-perf"/g)?.length,
			1,
			"repeated skill mention must be deduplicated",
		);
		assert.ok(
			res.text.includes(`References are relative to ${join(root, ".pi", "skills", "hidden-perf")}.`),
			"must include skill baseDir relative reference notice",
		);
		assert.ok(res.text.includes("# Perf Audit\nProfile before optimizing."));
		assert.ok(!res.text.includes("disable-model-invocation"), "frontmatter must be stripped");

		// Remaining text keeps unknown/unreadable skill tags, @file, and @c01 intact
		assert.equal(
			res.remainingText,
			"@skill:unknown-one @skill:broken-skill explain @extensions/lazypi/index.ts and @c01",
		);
		assert.ok(res.text.endsWith(res.remainingText));

		// Saved skill state objects must NEVER be mutated
		assert.equal(skills[1]!.state, "model-disabled");
		assert.equal(skills[2]!.state, "disabled");
		assert.equal(skills[2]!.enabled, false);

		// Idempotency: re-expanding already expanded text (including a skill whose body mentions @skill:hidden-perf)
		const docSkillRes = expandSkillTagMentions("@skill:diagnosing-bugs check bug", skills);
		assert.equal(docSkillRes.changed, true);
		assert.deepEqual(
			docSkillRes.injectedSkills.map((s) => s.name),
			["diagnosing-bugs"],
		);
		const secondPass = expandSkillTagMentions(docSkillRes.text, skills);
		assert.equal(secondPass.changed, false, "second pass must not re-expand @skill inside <skill> body");
		assert.equal(secondPass.text, docSkillRes.text);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("unified @ fuzzy search surfaces skills (including hidden/disabled) alongside files, supports @skill: filtering, and preserves path queries", () => {
	const { root, skills } = makeSkillFixtureDir();
	try {
		const engine = new FuzzyCommandEngine({
			getCommands: () => [],
			getModels: () => [],
			getCheckpoints: () => [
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
			],
			getSkills: () => skills,
			getCwd: () => root,
		});

		// 1. Bare "@" returns BOTH files/folders AND skills (never hiding files!)
		const bare = engine.searchAtReferences("@", 10);
		assert.ok(bare.some((s) => s.kind === "dir" && s.label === "@extensions/"), "bare @ must include dirs");
		assert.ok(bare.some((s) => s.kind === "file" && s.label === "@package.json"), "bare @ must include files");
		assert.ok(bare.some((s) => s.kind === "skill"), "bare @ must also surface skills");

		// 2. "@skill:" filters exclusively to skills including model-disabled and disabled
		const skillOnly = engine.searchAtReferences("@skill:", 10);
		assert.equal(skillOnly.length, skills.length);
		assert.ok(skillOnly.every((s) => s.kind === "skill" && s.value.startsWith("@skill:")));
		const perfItem = skillOnly.find((s) => s.value === "@skill:hidden-perf");
		const offItem = skillOnly.find((s) => s.value === "@skill:off-review");
		assert.ok(perfItem?.description.includes("model-off"), "model-disabled skill must show model-off badge");
		assert.ok(perfItem?.description.includes("performance"), "skill description must include group hint");
		assert.ok(offItem?.description.includes("off"), "disabled skill must show off badge");
		assert.equal(formatSkillTagDescription(skills[0]!).startsWith("debugging"), true);

		// 3. "@skill:<query>" fuzzy-matches name, group, and description
		const byName = engine.searchAtReferences("@skill:perf", 10);
		assert.equal(byName[0]!.value, "@skill:hidden-perf");

		const byGroup = searchSkillTagSuggestions(skills, "quality", { limit: 5 });
		assert.equal(byGroup[0]!.value, "@skill:off-review");

		const byDesc = searchSkillTagSuggestions(skills, "flamegraphs", { limit: 5 });
		assert.equal(byDesc[0]!.value, "@skill:hidden-perf");

		// 4. Bare "@<query>" fuzzy-matches across both skills and files
		const mixed = engine.searchAtReferences("@diag", 10);
		assert.equal(mixed[0]!.value, "@skill:diagnosing-bugs");

		const fileQuery = engine.searchAtReferences("@ext", 10);
		assert.equal(fileQuery[0]!.label, "@extensions/", "file/dir prefix match stays crisp");

		// 5. Path-prefixed queries stay strictly on filesystem entries
		const slashQuery = engine.searchAtReferences("@extensions/", 10);
		assert.ok(slashQuery.length > 0);
		assert.ok(slashQuery.every((s) => s.kind === "dir" || s.kind === "file"));

		const dotSlash = engine.searchAtReferences("@./", 10);
		assert.ok(dotSlash.every((s) => s.kind === "dir" || s.kind === "file"));

		// 6. Checkpoint query "@c01" still prioritizes checkpoints
		const ckpt = engine.searchAtReferences("@c01", 10);
		assert.equal(ckpt[0]!.value, "@c01");
		assert.equal(ckpt[0]!.kind, "checkpoint");
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("PromptInput chains multiple @skill:<name> selections with @file tagging and renders distinct [SKILL] popup entries", async () => {
	const { root, skills } = makeSkillFixtureDir();
	try {
		const engine = new FuzzyCommandEngine({
			getCommands: () => [],
			getModels: () => [],
			getCheckpoints: () => [],
			getSkills: () => skills,
			getCwd: () => root,
		});

		const prompt = new PromptInput(engine);

		// Select first skill via "@skill:perf" + Enter -> inserts "@skill:hidden-perf " without submitting
		prompt.setText("@skill:perf");
		assert.ok(prompt.hasSuggestions());
		assert.equal(prompt.getSuggestions()[0]!.value, "@skill:hidden-perf");
		const firstAccept = prompt.handleInput("\r");
		assert.equal(firstAccept.action, "handled");
		assert.equal(prompt.getText(), "@skill:hidden-perf ");
		assert.equal(prompt.hasSuggestions(), false);

		// Chain second (disabled) skill via "@off" + Tab -> inserts "@skill:off-review "
		for (const ch of "@off") prompt.handleInput(ch);
		assert.ok(prompt.hasSuggestions());
		assert.equal(prompt.getSuggestions()[0]!.value, "@skill:off-review");
		const secondAccept = prompt.handleInput("\t");
		assert.equal(secondAccept.action, "handled");
		assert.equal(prompt.getText(), "@skill:hidden-perf @skill:off-review ");

		// Add text + file tag + submit on Enter
		for (const ch of "explain @pkg") prompt.handleInput(ch);
		assert.ok(prompt.getSuggestions().some((s) => s.value === "@package.json"));
		const fileAccept = prompt.handleInput("\r");
		assert.equal(fileAccept.action, "handled");
		assert.equal(prompt.getText(), "@skill:hidden-perf @skill:off-review explain @package.json ");

		const submit = prompt.handleInput("\r");
		assert.equal(submit.action, "submit");
		if (submit.action === "submit") {
			assert.equal(submit.event.text, "@skill:hidden-perf @skill:off-review explain @package.json");
		}

		// Native Pi AutocompleteProvider wrapper also supports @skill: completion with trailing space
		const wrapped = engine.wrapPiAutocompleteProvider({
			triggerCharacters: ["@", "/"],
			getSuggestions: async () => null,
			applyCompletion: (lines, cl, cc) => ({ lines, cursorLine: cl, cursorCol: cc }),
		});
		const ac = new AbortController();
		const nativeSugg = await wrapped.getSuggestions(["check @skill:perf"], 0, 17, {
			signal: ac.signal,
		});
		assert.ok(nativeSugg && nativeSugg.items.length > 0);
		assert.equal(nativeSugg.items[0]!.value, "@skill:hidden-perf");
		const applied = wrapped.applyCompletion(
			["check @skill:perf"],
			0,
			17,
			nativeSugg.items[0]!,
			nativeSugg.prefix,
		);
		assert.equal(applied.lines[0], "check @skill:hidden-perf ");

		// WorkspaceView renders [SKILL], model-off, off, [DIR], and [FILE] in unified @ popup
		const view = new LazyPiWorkspaceView({
			tui: { requestRender() {}, terminal: { columns: 120, rows: 34 } } as any,
			checkpoints: new CheckpointStore(),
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
			fuzzy: engine,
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
		});

		view.handleInput("i");
		view.handleInput("@");
		const renderedBare = stripAnsi(view.render(120).join("\n"));
		assert.ok(renderedBare.includes("@ Reference"));
		assert.ok(renderedBare.includes("dir  "));
		assert.ok(renderedBare.includes("file "));
		assert.ok(renderedBare.includes("skill"));
		assert.ok(renderedBare.includes("@skill:"));

		for (const ch of "skill:") view.handleInput(ch);
		const renderedSkillOnly = stripAnsi(view.render(120).join("\n"));
		assert.ok(renderedSkillOnly.includes("@ Skill"));
		assert.ok(renderedSkillOnly.includes("model-off"));
		assert.ok(renderedSkillOnly.includes("off"));
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("checkpoints and transcript condense expanded <skill> blocks concisely while Raw tab keeps full payload", () => {
	const { root, skills } = makeSkillFixtureDir();
	try {
		const expanded = expandSkillTagMentions(
			"@skill:diagnosing-bugs @skill:hidden-perf fix the memory leak",
			skills,
		);
		assert.equal(
			formatPromptForDisplay(expanded.text),
			"@skill:diagnosing-bugs @skill:hidden-perf fix the memory leak",
		);

		const store = new CheckpointStore();
		const ckpt = store.onUserPrompt(expanded.text);
		assert.ok(
			ckpt.title.startsWith("@skill:diagnosing-bugs @skill:hidden-perf"),
			`expected concise checkpoint title, got: ${ckpt.title}`,
		);
		assert.equal(ckpt.title.includes("<skill"), false);

		const cache = new TranscriptSectionCache();
		const md = new TranscriptMarkdownRenderer();
		const transcriptLines: TranscriptLine[] = [];
		cache.buildFullTranscriptLines([ckpt], ckpt.id, 100, md, transcriptLines);
		const transcriptRendered = stripAnsi(transcriptLines.map((l) => l.line).join("\n"));
		assert.ok(transcriptRendered.includes("@skill:diagnosing-bugs @skill:hidden-perf fix the memory leak"));
		assert.equal(transcriptRendered.includes("References are relative to"), false);

		const rawLines: TranscriptLine[] = [];
		cache.buildRawTranscriptLines([ckpt], ckpt.id, 100, md, rawLines);
		const rawRendered = stripAnsi(rawLines.map((l) => l.line).join("\n"));
		assert.ok(rawRendered.includes('<skill name="diagnosing-bugs"'));
		assert.ok(rawRendered.includes('<skill name="hidden-perf"'));
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("lazypi end-to-end prompt submission & input hook inject multiple hidden/disabled skills without mutating SuPi config", async () => {
	const { root } = makeSkillFixtureDir();
	const tempAgentDir = mkdtempSync(join(tmpdir(), "lazypi-agent-skills-"));
	const prevAgentDir = process.env.PI_CODING_AGENT_DIR;
	process.env.PI_CODING_AGENT_DIR = tempAgentDir;

	try {
		// Configure lean SuPi project states: hidden-perf = model-disabled, off-review = disabled
		writeSupiSkillStatesBatch(
			[
				["hidden-perf", "model-disabled"],
				["off-review", "disabled"],
			],
			"project",
			{ cwd: root, agentDir: tempAgentDir },
		);
		const supiPath = join(root, ".pi", "supi", "config.json");
		const supiBefore = readFileSync(supiPath, "utf8");

		const handlers = new Map<string, Array<(...args: any[]) => any>>();
		const sentMessages: string[] = [];
		const editorSubmitted: string[] = [];
		let mountedView: LazyPiWorkspaceView | undefined;

		const mockPi: any = {
			on(event: string, fn: (...args: any[]) => any) {
				const list = handlers.get(event) ?? [];
				list.push(fn);
				handlers.set(event, list);
				return () => {};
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
					{
						id: "u1",
						type: "message",
						timestamp: Date.now() - 5000,
						message: { role: "user", content: "Initial baseline" },
					},
					{
						id: "a1",
						type: "message",
						timestamp: Date.now() - 4000,
						message: { role: "assistant", content: [{ type: "text", text: "Done" }] },
					},
				],
			},
			ui: {
				setStatus() {},
				notify() {},
				addAutocompleteProvider() {},
				getEditorComponent: () => undefined,
				setEditorComponent(factory: any) {
					const editor = factory(
						{ requestRender() {}, terminal: { columns: 120, rows: 34 } },
						{},
						{},
					);
					editor.onSubmit = (text: string) => {
						editorSubmitted.push(text);
					};
				},
				custom: async (factory: any) => {
					mountedView = factory(
						{ requestRender() {}, terminal: { columns: 120, rows: 34 } },
						{},
						{},
						() => {},
					);
				},
			},
		};

		for (const fn of handlers.get("session_start") ?? []) {
			await fn({}, mockCtx);
		}
		await new Promise((r) => setTimeout(r, 30));
		assert.ok(mountedView, "LazyPi workspace view should mount");

		// 1. Submit multi-skill prompt through LazyPi overlay (combining model-disabled + disabled + @c01 + @file)
		mountedView.handleInput("i");
		for (const ch of "@skill:hidden-perf @skill:off-review review @package.json from @c01") {
			mountedView.handleInput(ch);
		}
		// Dismiss any open suggestion menu on @c01 so Enter submits
		mountedView.handleInput("\x1b");
		mountedView.handleInput("\r");
		await new Promise((r) => setTimeout(r, 30));

		const submitted = editorSubmitted[0] ?? sentMessages[0] ?? "";
		assert.ok(submitted.includes('<skill name="hidden-perf"'), "overlay submit must inject model-disabled skill");
		assert.ok(submitted.includes('<skill name="off-review"'), "overlay submit must inject disabled skill");
		assert.ok(submitted.includes("review @package.json"), "overlay submit must preserve @file and user text");
		assert.ok(submitted.includes("[Checkpoint c01:"), "overlay submit must also expand @c01 checkpoint ref");

		// 2. Pi input hook: already-expanded prompt is a no-op (no double expansion!)
		const inputHandlers = handlers.get("input") ?? [];
		assert.ok(inputHandlers.length > 0, "lazypi must register Pi input handler");
		const noopRes = await inputHandlers[0]!({ type: "input", text: submitted, source: "interactive" }, mockCtx);
		assert.equal(noopRes.action, "continue");

		// 3. Pi input hook: native editor submission with multiple @skill: tags transforms cleanly
		const nativeRes = await inputHandlers[0]!(
			{
				type: "input",
				text: "@skill:diagnosing-bugs @skill:off-review debug crash",
				source: "interactive",
			},
			mockCtx,
		);
		assert.equal(nativeRes.action, "transform");
		assert.ok(nativeRes.text.includes('<skill name="diagnosing-bugs"'));
		assert.ok(nativeRes.text.includes('<skill name="off-review"'));
		assert.ok(nativeRes.text.endsWith("debug crash"));

		// 4. Slash commands pass through input hook untouched
		const slashRes = await inputHandlers[0]!(
			{ type: "input", text: "/skill:diagnosing-bugs hello", source: "interactive" },
			mockCtx,
		);
		assert.equal(slashRes.action, "continue");

		// 5. SuPi config on disk was NOT mutated by on-the-fly skill injection
		const supiAfter = readFileSync(supiPath, "utf8");
		assert.equal(supiAfter, supiBefore, "on-the-fly injection must never mutate saved SuPi config");

		for (const fn of handlers.get("session_shutdown") ?? []) {
			await fn({}, mockCtx);
		}
	} finally {
		if (prevAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = prevAgentDir;
		try {
			rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
		} catch {
			// Best-effort temp cleanup on Windows
		}
		try {
			rmSync(tempAgentDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
		} catch {
			// Best-effort temp cleanup on Windows if async background refresh briefly recreates sessions/
		}
	}
});
