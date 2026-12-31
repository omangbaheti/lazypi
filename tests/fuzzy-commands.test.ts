import assert from "node:assert/strict"; import { writeFileSync } from "node:fs"; import { join } from "node:path"; import test from "node:test"; import { extractSubcommandsFromDescription, FuzzyCommandEngine } from "../extensions/lazypi/fuzzy-commands.ts";
import { compositeAutocompletePopup } from "../extensions/lazypi/modals.ts"; import { PromptInput } from "../extensions/lazypi/prompt-input.ts"; import { stripAnsi, waitFor, withTempDir } from "./test-helpers.ts";

const COMMANDS = [
	{ name: "lazypi", description: "Open LazyPi TUI", source: "extension" },
	{ name: "plugins", description: "Manage Pi plugins", source: "extension" },
	{ name: "skill:diagnosing-bugs", description: "Diagnosis loop for hard bugs", source: "skill" },
	{ name: "skill:codebase-design", description: "Deep module design vocabulary", source: "skill" },
];
const MODELS = [
	{ provider: "antigravity", id: "gemini-4-neon", name: "Gemini 4 Neon" },
	{ provider: "antigravity", id: "gemini-4-carbon", name: "Gemini 4 Carbon" },
	{ provider: "antigravity", id: "claude-opus-5-5", name: "Claude Opus 5.5" },
	{ provider: "antigravity", id: "gemini-pro-orchestrator-neon", name: "Gemini Pro Orchestrator Neon" },
];
const CHECKPOINT_WORDS = ["Scaffold lazygit pane grid", "Wire fuzzy slash-command finder"];

function makeCheckpoints(count: number, words = CHECKPOINT_WORDS) {
	return Array.from({ length: count }, (_, i) => ({
		id: `c0${i + 1}`,
		index: i + 1,
		title: words[i % words.length]!,
		explicitTitle: true,
		pinned: i === 1,
		streaming: false,
		createdAt: Date.now() - (count - i) * 1000,
		userPrompt: `prompt ${i + 1}`,
		assistantText: "done",
		thinkingText: "",
		tools: [],
		diffs: [],
	}));
}

function makeEngine(overrides: {
	commands?: typeof COMMANDS; models?: typeof MODELS; checkpoints?: ReturnType<typeof makeCheckpoints>; onSuggestionsUpdated?: () => void; getCwd?: () => string;
} = {}) {
	return new FuzzyCommandEngine({
		getCommands: () => (overrides.commands ?? COMMANDS) as any,
		getModels: () => (overrides.models ?? MODELS) as any,
		getCheckpoints: () => (overrides.checkpoints ?? makeCheckpoints(2)) as any,
		onSuggestionsUpdated: overrides.onSuggestionsUpdated,
		getCwd: overrides.getCwd,
	} as any);
}

const dummyProvider = {
	getSuggestions: async () => null,
	applyCompletion: (lines: string[], cursorLine: number, cursorCol: number) => ({ lines, cursorLine, cursorCol }),
};

test("slash ranking, checkpoint refs, and wrapped native-editor completions", async () => {
	const engine = makeEngine();
	const cases: Array<{ query: string; value: string; kind?: string }> = [
		{ query: "/neo", value: "/model gemini-4-neon", kind: "model" },
		{ query: "/mod opus", value: "/model claude-opus-5-5" },
		{ query: "/zen", value: "/lazypi zen" },
		{ query: "/diag", value: "/skill:diagnosing-bugs", kind: "skill" },
	];
	for (const c of cases) {
		const results = engine.searchSlash(c.query);
		assert.ok(results.length > 0, `expected fuzzy matches for ${c.query}`);
		assert.equal(results[0]!.value, c.value, c.query); if (c.kind) assert.equal(results[0]!.kind, c.kind, c.query);
	}
	assert.equal(engine.searchCheckpointRefs("c02")[0]!.value, "@c02"); assert.equal(engine.searchCheckpointRefs("fuzzy")[0]!.value, "@c02");

	const wrapped = engine.wrapPiAutocompleteProvider(dummyProvider); const res = await wrapped.getSuggestions(["/neo"], 0, 4, { signal: new AbortController().signal }); assert.ok(res); assert.equal(res.prefix, "/neo"); assert.equal(res.items[0]!.value, "/model gemini-4-neon");
	const applied = wrapped.applyCompletion(["/neo"], 0, 4, res.items[0]!, res.prefix); assert.equal(applied.lines[0], "/model gemini-4-neon"); assert.equal(applied.cursorCol, "/model gemini-4-neon".length);
});

test("@handoff at-references and wrapped-provider behaviour", async () => {
	const engine = makeEngine(); const hanHits = engine.searchAtReferences("@han", 10);
	for (const expected of ["@handoff", "@handoff:c02", "@handoff:c01"]) {
		assert.ok(hanHits.some((h) => h.value === expected), `expected ${expected} for @han`);
	}
	const fullHits = engine.searchAtReferences("@handoff", 10); assert.equal(fullHits[0]?.value, "@handoff"); assert.ok(fullHits.some((h) => h.value === "@handoff:c02")); const cpHits = engine.searchAtReferences("@handoff:c", 10);
	assert.ok(cpHits.length >= 2, "expected checkpoint-scoped handoff suggestions"); assert.ok(cpHits.every((h) => h.value.startsWith("@handoff:c")), "expected only @handoff:<id> suggestions for @handoff:c"); assert.equal(cpHits[0]?.value, "@handoff:c02");
	for (const query of ["@a", "@foo"]) {
		assert.ok(!engine.searchAtReferences(query, 10).some((h) => h.value.startsWith("@handoff")), `expected ${query} not to include @handoff`);
	}

	const wrapped = engine.wrapPiAutocompleteProvider(dummyProvider); const signal = new AbortController().signal; const hanRes = await wrapped.getSuggestions(["continue @han"], 0, "continue @han".length, { signal }); assert.ok(hanRes); assert.equal(hanRes.prefix, "@han");
	assert.ok(hanRes.items.some((i) => i.value === "@handoff")); assert.ok(hanRes.items.some((i) => i.value === "@handoff:c01"));
	assert.equal(
		wrapped.applyCompletion(["continue @han"], 0, "continue @han".length, hanRes.items.find((i) => i.value === "@handoff")!, hanRes.prefix).lines[0],
		"continue @handoff ",
	);
	const cpRes = await wrapped.getSuggestions(["continue @handoff:c0"], 0, "continue @handoff:c0".length, { signal }); assert.ok(cpRes); assert.equal(cpRes.prefix, "@handoff:c0"); assert.ok(cpRes.items.some((i) => i.value === "@handoff:c01")); assert.ok(cpRes.items.every((i) => i.value.startsWith("@handoff:c")));
	assert.equal(
		wrapped.applyCompletion(["continue @handoff:c0"], 0, "continue @handoff:c0".length, cpRes.items.find((i) => i.value === "@handoff:c01")!, cpRes.prefix).lines[0],
		"continue @handoff:c01 ",
	);
});

test("bucketOf diversity preserves real file matches alongside @handoff suggestions", async () => {
	await withTempDir("lazypi-handoff-bucket-", (tmpDir) => {
		writeFileSync(join(tmpDir, "handler.ts"), "export const x = 1;\n", "utf8"); const engine = makeEngine({ commands: [], models: [], checkpoints: makeCheckpoints(6), getCwd: () => tmpDir }); const hits = engine.searchAtReferences("@han", 4); assert.ok(hits.some((h) => h.value === "@handoff"), "expected @handoff to remain in top results");
		assert.ok(
			hits.some((h) => h.value === "@handler.ts" && h.kind === "file"),
			"expected real file @handler.ts not to be starved by @handoff suggestions",
		);
	});
});

test("compositeAutocompletePopup preserves full skill names at narrow widths", () => {
	const longDesc =
		"Build an animation from scratch, making the decisions in the order that determines whether it feels right — should it animate at all, what purpose, which tool, spring vs easing, and frame budget checks across browsers.\nSecond line.";
	const items = ["/skill:animate-expo", "/skill:animation-performance"].map((value, i) => ({
		value,
		label: value,
		description: longDesc,
		kind: "skill" as const,
		score: i === 0 ? -10 : -5,
	}));
	const screen = Array.from({ length: 16 }, () => " ".repeat(90)); compositeAutocompletePopup({ screen, totalWidth: 90, promptStartY: 12, items, selIdx: 0, rawQuery: "/anim", hitRegions: [] }); const plain = stripAnsi(screen.join("\n"));
	for (const name of ["/skill:animate-expo", "/skill:animation-performance"]) {
		assert.ok(plain.includes(`skill  ${name}`), `expected full skill name ${name}, got:\n${plain}`);
	}
	assert.ok(plain.includes("…"), "long description should be truncated cleanly on the right");
});

const subcommandProviders = [
	{
		name: "hunk",
		description: "Configure Hunk review shortcuts and feedback delivery",
		getArgumentCompletions: (prefix: string) =>
			"config".startsWith(prefix) ? [{ value: "config", label: "config", description: "Configure Hunk" }] : null,
	},
	{
		name: "tps",
		description: "TPS meter display",
		getArgumentCompletions: (prefix: string) => {
			const clean = prefix.trim().toLowerCase(); const hits = ["footer", "right", "status", "widget", "off"].filter((m) => m.startsWith(clean) && m !== clean).map((m) => ({ value: m, label: m })); return hits.length > 0 ? hits : null;
		},
	},
	{
		name: "mcp",
		description: "Inspect and manage MCP servers",
		getArgumentCompletions: (prefix: string) => {
			const [action, server] = prefix.trimStart().split(/\s+/);
			if (server === undefined) {
				return ["login", "logout", "reconnect"].filter((a) => a.startsWith(action ?? "")).map((a) => ({ value: `${a} `, label: a }));
			}
			if (action === "login") {
				return ["github", "linear"].filter((s) => s.startsWith(server)).map((s) => ({ value: `login ${s}`, label: s, description: "OAuth server" }));
			}
			return null;
		},
	},
];

test("indexes provider sub-commands into the fuzzyfinder", () => {
	const engine = makeEngine({
		commands: subcommandProviders.map((p) => ({ name: p.name, description: p.description, source: "extension" })) as any,
		models: [],
		checkpoints: [],
	});
	engine.wrapPiAutocompleteProvider({ commands: subcommandProviders, ...dummyProvider });

	const hunkHits = engine.searchSlash("/hunk", 20); assert.equal(hunkHits[0]!.value, "/hunk"); assert.ok(hunkHits.some((h) => h.value === "/hunk config"), "expected /hunk config sub-command"); assert.deepEqual(engine.searchSlash("/hunk ", 20).map((h) => h.value), ["/hunk config"]);
	const tpsHits = engine.searchSlash("/tps", 20); assert.equal(tpsHits[0]!.value, "/tps");
	for (const mode of ["footer", "right", "status", "widget", "off"]) {
		assert.ok(tpsHits.some((h) => h.value === `/tps ${mode}`), `expected /tps ${mode} in fuzzyfinder`);
	}
	const mcpNested = engine.searchSlash("/mcp login ", 20);
	assert.ok(mcpNested.some((h) => h.value === "/mcp login github"), `expected /mcp login github, got ${mcpNested.map((h) => h.value).join(", ")}`);
	assert.ok(mcpNested.some((h) => h.value === "/mcp login linear"));
});

test("PromptInput submits sub-commands with args, completes partial sub-commands, and chains Tab", () => {
	const engine = makeEngine({
		commands: [
			{ name: "hunk", description: "Configure Hunk review shortcuts and feedback delivery", source: "extension" },
			{ name: "mcp", description: "Inspect and manage MCP servers", source: "extension" },
		] as any,
		models: [],
		checkpoints: [],
	});
	const providerEngine = makeEngine({
		commands: [
			{ name: "hunk", description: "Configure Hunk review shortcuts and feedback delivery", source: "extension" },
			{ name: "mcp", description: "Inspect and manage MCP servers", source: "extension" },
		] as any,
		models: [],
		checkpoints: [],
	});
	providerEngine.wrapPiAutocompleteProvider({ commands: subcommandProviders, ...dummyProvider });

	const type = (prompt: PromptInput, s: string) => {
		for (const ch of s) prompt.handleInput(ch);
	};
	const prompt = new PromptInput(providerEngine);
	for (const cmd of ["/hunk config", "/name session title", "/compact context focus", "/lazypi new my-feature"]) {
		type(prompt, cmd); const res = prompt.handleInput("\r"); assert.equal(res.action, "submit"); assert.equal(res.event.text, cmd);
	}
	type(prompt, "/hunk c"); const r1 = prompt.handleInput("\r"); assert.equal(r1.action, "submit"); assert.equal(r1.event.text, "/hunk config"); type(prompt, "/mcp logi"); prompt.handleInput("\t"); assert.equal(prompt.getText(), "/mcp login ");
	assert.ok(prompt.getSuggestions().some((s) => s.value === "/mcp login github"), "expected nested /mcp login github completion immediately after Tab");

	const plainPrompt = new PromptInput(engine); type(plainPrompt, "/hunk config"); const r2 = plainPrompt.handleInput("\r"); assert.equal(r2.action, "submit"); assert.equal(r2.event.text, "/hunk config");
});

test("extractSubcommandsFromDescription extracts documented sub-commands cleanly without junk", () => {
	const agyDesc =
		"Antigravity provider: doctor (health + settings), settings picker, clear sessions. Usage: /agy [doctor|auth|auth-manual|engine stream-json|acp|mode plan|accept-edits|readonly on|off|model <alias>|thinking low|medium|high|xhigh|agent <name|off>|subagents|quota|artifacts [open <n|name>]|tools [hide|show <name>|reset]|patch-cleanup|clear]";
	const agySubs = extractSubcommandsFromDescription("agy", agyDesc).map((s) => s.value);
	for (const expected of [
		"doctor",
		"auth",
		"auth-manual",
		"engine stream-json",
		"engine acp",
		"mode plan",
		"mode accept-edits",
		"readonly on",
		"readonly off",
		"model",
		"thinking low",
		"thinking xhigh",
		"agent",
		"subagents",
		"quota",
		"artifacts",
		"artifacts open",
		"tools",
		"tools hide",
		"tools show",
		"tools reset",
		"patch-cleanup",
		"clear",
	]) {
		assert.ok(agySubs.includes(expected), `expected /agy sub-command "${expected}", got: ${agySubs.join(", ")}`);
	}
	assert.ok(!agySubs.includes("off"), "should not emit bare 'off' as top-level sub-command"); assert.ok(!agySubs.some((s) => s.includes("<") || s.includes("[")), "should not emit placeholders");
	const cases: Array<[string, string, string[]]> = [
		["agy-stop", "Stop a run. Usage: /agy-stop [runId]", []],
		["subagent", "Spawn a subagent: /subagent <agent> <task>; list agents: /subagent list", ["list"]],
		["deploy", "Usage: /deploy <staging|prod|rollback>", ["staging", "prod", "rollback"]],
		["cache", "Usage: /cache {status|clear|warm}", ["status", "clear", "warm"]],
		["agent", "Usage: /agent <name|off>", []],
	];
	for (const [name, desc, expected] of cases) {
		assert.deepEqual(extractSubcommandsFromDescription(name, desc).map((s) => s.value), expected, name);
	}
});

test("discovers sub-commands via public getSuggestions() even when another extension wraps Pi's provider", async () => {
	let updateCount = 0;
	const engine = makeEngine({
		commands: [{ name: "hunk", description: "Configure Hunk review shortcuts and feedback delivery", source: "extension" }] as any,
		models: [],
		checkpoints: [],
		onSuggestionsUpdated: () => {
			updateCount++;
		},
	});
	const opaqueWrappedProvider = {
		async getSuggestions(lines: string[], cursorLine: number, cursorCol: number) {
			const before = (lines[cursorLine] ?? "").slice(0, cursorCol);
			if (before === "/") {
				return {
					prefix: "/",
					items: [
						{ value: "hunk", label: "hunk", description: "Configure Hunk review shortcuts" },
						{ value: "brand-new", label: "brand-new", description: "Brand new plugin" },
					],
				};
			}
			if (before === "/hunk ") {
				return { prefix: "", items: [{ value: "config", label: "config", description: "Configure Hunk" }] };
			}
			if (before === "/brand-new ") {
				return {
					prefix: "",
					items: [
						{ value: "start", label: "start", description: "Start service" },
						{ value: "status ", label: "status", description: "Inspect status" },
					],
				};
			}
			if (before === "/brand-new status ") {
				return { prefix: "status ", items: [{ value: "status verbose", label: "verbose", description: "Verbose status" }] };
			}
			return null;
		},
		applyCompletion: dummyProvider.applyCompletion,
	};
	engine.wrapPiAutocompleteProvider(opaqueWrappedProvider); await waitFor(() => updateCount >= 1); const hunkHits = engine.searchSlash("/hunk", 20); assert.equal(hunkHits[0]!.value, "/hunk"); assert.ok(hunkHits.some((h) => h.value === "/hunk config"), "expected /hunk config through wrapper");
	const newHits = engine.searchSlash("/brand-new", 20); assert.ok(newHits.some((h) => h.value === "/brand-new start")); assert.ok(newHits.some((h) => h.value === "/brand-new status")); engine.searchSlash("/brand-new status ", 20);
	const nestedHits = await waitFor(() => {
		const hits = engine.searchSlash("/brand-new status ", 20); return hits.some((h) => h.value === "/brand-new status verbose") ? hits : undefined;
	});
	assert.ok(nestedHits.some((h) => h.value === "/brand-new status verbose"));
});

test("all new LAZYPI_SUBCOMMANDS appear when typing /lazypi <subcmd>", () => {
	const newSubcommands = ["review", "kanban", "btw", "handoff", "quota", "apply-preset", "views"]; const engine = makeEngine();
	for (const sub of newSubcommands) {
		assert.ok(engine.searchSlash(`/lazypi ${sub}`, 20).some((r) => r.value === `/lazypi ${sub}`), `expected /lazypi ${sub} to appear in slash suggestions`);
	}
});

test("top-level taskboard slash commands are discoverable when registered in source.getCommands()", () => {
	const topLevelCommands = ["review", "kanban", "btw", "handoff", "quota", "apply-preset", "views"];
	const engine = makeEngine({
		commands: topLevelCommands.map((name) => ({ name, description: `Open ${name}`, source: "extension" })) as any,
		models: [],
		checkpoints: [],
	});
	for (const name of topLevelCommands) {
		assert.ok(engine.searchSlash(`/${name}`, 20).some((r) => r.value === `/${name}`), `expected /${name} to be discoverable`);
	}
});

test("/apply-preset, @preset:, and /skill:<name> subcommands appear in command selector", async () => {
	await withTempDir("lazypi-fuzzy-preset-skill-", (root) => {
		const skillPath = join(root, "SKILL.md");
		writeFileSync(
			skillPath,
			[
				"---",
				"name: impeccable",
				"description: Frontend polish toolkit",
				"---",
				"## Commands",
				"| Command | Description |",
				"|---------|-------------|",
				"| `quieter` | Tone down loud designs |",
				"| `distill` | Strip unnecessary complexity |",
			].join("\n"),
			"utf8",
		);
		const presets = [
			{ name: "fast", model: "antigravity/gemini-4-carbon", thinking: "low", skills: [], visibleSkills: [], tools: [], mcpServers: [], scope: "global" },
			{ name: "deep-review", model: "antigravity/claude-opus-5-5", thinking: "high", skills: ["impeccable"], visibleSkills: [], tools: ["read"], mcpServers: ["doop"], scope: "project" },
		];
		const skills = [
			{ name: "impeccable", description: "Frontend polish toolkit", filePath: skillPath, state: "enabled", enabled: true },
		];
		const engine = new FuzzyCommandEngine({
			getCommands: () => [
				{ name: "apply-preset", description: "Apply preset", source: "extension" },
				{ name: "skill:impeccable", description: "Frontend polish toolkit", source: "skill" },
			] as any,
			getModels: () => [],
			getCheckpoints: () => [],
			getPresets: () => presets as any,
			getSkills: () => skills as any,
		} as any);

		const applyAll = engine.searchSlash("/apply-preset ", 20);
		assert.ok(applyAll.some((r) => r.value === "/apply-preset fast"));
		assert.ok(applyAll.some((r) => r.value === "/apply-preset deep-review"));
		assert.ok(applyAll.some((r) => r.value === "/apply-preset --revert"));

		const applyFast = engine.searchSlash("/apply-preset fa", 10);
		assert.equal(applyFast[0]!.value, "/apply-preset fast");

		const atPreset = engine.searchAtReferences("@preset:deep", 10);
		assert.equal(atPreset[0]!.value, "@deep-review");

		const skillPrefix = engine.searchSlash("/skill:impec", 20);
		assert.equal(skillPrefix[0]!.value, "/skill:impeccable");
		assert.ok(skillPrefix.some((r) => r.value === "/skill:impeccable quieter"));
		assert.ok(skillPrefix.some((r) => r.value === "/skill:impeccable distill"));

		const skillRoot = engine.searchSlash("/skill:", 20);
		assert.equal(skillRoot[0]!.value, "/skill:impeccable");

		const skillAll = engine.searchSlash("/skill:impeccable", 20);
		assert.equal(skillAll[0]!.value, "/skill:impeccable");
		assert.ok(skillAll.some((r) => r.value === "/skill:impeccable quieter"));
		assert.ok(skillAll.some((r) => r.value === "/skill:impeccable distill"));

		const skillSub = engine.searchSlash("/skill:impeccable qui", 10);
		assert.equal(skillSub[0]!.value, "/skill:impeccable quieter");

		const skillsOnlyEngine = new FuzzyCommandEngine({
			getCommands: () => [],
			getModels: () => [],
			getCheckpoints: () => [],
			getSkills: () => skills as any,
		} as any);
		const fromSkillsOnly = skillsOnlyEngine.searchSlash("/skill:impec", 10);
		assert.equal(fromSkillsOnly[0]!.value, "/skill:impeccable");
	});
});
