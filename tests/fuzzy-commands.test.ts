import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
	FuzzyCommandEngine,
	extractSubcommandsFromDescription,
} from "../extensions/lazypi/fuzzy-commands.ts";
import { compositeAutocompletePopup } from "../extensions/lazypi/modals.ts";
import { PromptInput } from "../extensions/lazypi/prompt-input.ts";

function makeEngine() {
	return new FuzzyCommandEngine({
		getCommands: () => [
			{ name: "lazypi", description: "Open LazyPi TUI", source: "extension" },
			{ name: "plugins", description: "Manage Pi plugins", source: "extension" },
			{
				name: "skill:diagnosing-bugs",
				description: "Diagnosis loop for hard bugs",
				source: "skill",
			},
			{
				name: "skill:codebase-design",
				description: "Deep module design vocabulary",
				source: "skill",
			},
		],
		getModels: () => [
			{ provider: "antigravity", id: "gemini-4-neon", name: "Gemini 4 Neon" },
			{ provider: "antigravity", id: "gemini-4-carbon", name: "Gemini 4 Carbon" },
			{ provider: "antigravity", id: "claude-opus-5-5", name: "Claude Opus 5.5" },
			{
				provider: "antigravity",
				id: "gemini-pro-orchestrator-neon",
				name: "Gemini Pro Orchestrator Neon",
			},
		],
		getCheckpoints: () => [
			{
				id: "c01",
				index: 1,
				title: "Scaffold lazygit pane grid",
				explicitTitle: true,
				pinned: false,
				streaming: false,
				createdAt: Date.now() - 60_000,
				userPrompt: "scaffold grid",
				assistantText: "done",
				thinkingText: "",
				tools: [],
				diffs: [],
			},
			{
				id: "c02",
				index: 2,
				title: "Wire fuzzy slash-command finder",
				explicitTitle: true,
				pinned: true,
				streaming: false,
				createdAt: Date.now(),
				userPrompt: "add fuzzy /neo",
				assistantText: "done",
				thinkingText: "",
				tools: [],
				diffs: [],
			},
		],
	});
}

test("typing /neo ranks /model gemini-4-neon first", () => {
	const engine = makeEngine();
	const results = engine.searchSlash("/neo");
	assert.ok(results.length > 0, "expected fuzzy matches for /neo");
	assert.equal(results[0]!.value, "/model gemini-4-neon");
	assert.equal(results[0]!.kind, "model");
});

test("typing /mod opus matches /model claude-opus-5-5", () => {
	const engine = makeEngine();
	const results = engine.searchSlash("/mod opus");
	assert.ok(results.length > 0);
	assert.equal(results[0]!.value, "/model claude-opus-5-5");
});

test("typing /zen surfaces /lazypi zen", () => {
	const engine = makeEngine();
	const results = engine.searchSlash("/zen");
	assert.ok(results.some((r) => r.value === "/lazypi zen"));
	assert.equal(results[0]!.value, "/lazypi zen");
});

test("typing /diag surfaces /skill:diagnosing-bugs", () => {
	const engine = makeEngine();
	const results = engine.searchSlash("/diag");
	assert.ok(results.length > 0);
	assert.equal(results[0]!.value, "/skill:diagnosing-bugs");
	assert.equal(results[0]!.kind, "skill");
});

test("checkpoint reference search matches @c02 and keywords", () => {
	const engine = makeEngine();
	const byId = engine.searchCheckpointRefs("c02");
	assert.equal(byId[0]!.value, "@c02");
	const byWord = engine.searchCheckpointRefs("fuzzy");
	assert.equal(byWord[0]!.value, "@c02");
});

test("wrapPiAutocompleteProvider returns /model gemini-4-neon for /neo in native editor", async () => {
	const engine = makeEngine();
	const dummyCurrent = {
		getSuggestions: async () => null,
		applyCompletion: (lines: string[], cursorLine: number, cursorCol: number) => ({
			lines,
			cursorLine,
			cursorCol,
		}),
	};
	const wrapped = engine.wrapPiAutocompleteProvider(dummyCurrent);
	const ac = new AbortController();
	const res = await wrapped.getSuggestions(["/neo"], 0, 4, { signal: ac.signal });
	assert.ok(res);
	assert.equal(res.prefix, "/neo");
	assert.equal(res.items[0]!.value, "/model gemini-4-neon");

	const applied = wrapped.applyCompletion(["/neo"], 0, 4, res.items[0]!, res.prefix);
	assert.equal(applied.lines[0], "/model gemini-4-neon");
	assert.equal(applied.cursorCol, "/model gemini-4-neon".length);
});

test("compositeAutocompletePopup always preserves full skill names even when descriptions exceed viewport width", () => {
	const stripAnsi = (s: string) => s.replace(/\x1b\[[0-9;]*m/g, "");
	const longDesc =
		"Build an animation from scratch, making the decisions in the order that determines whether it feels right — should it animate at all, what purpose, which tool, spring vs easing, and frame budget checks across browsers.\nSecond line.";
	const items = [
		{
			value: "/skill:animate-expo",
			label: "/skill:animate-expo",
			description: longDesc,
			kind: "skill" as const,
			score: -10,
		},
		{
			value: "/skill:animation-performance",
			label: "/skill:animation-performance",
			description: longDesc,
			kind: "skill" as const,
			score: -5,
		},
	];
	const screen = Array.from({ length: 16 }, () => " ".repeat(90));
	compositeAutocompletePopup({
		screen,
		totalWidth: 90,
		promptStartY: 12,
		items,
		selIdx: 0,
		rawQuery: "/anim",
		hitRegions: [],
	});
	const plain = stripAnsi(screen.join("\n"));
	assert.ok(plain.includes("skill  /skill:animate-expo"), `expected full selected skill name, got:\n${plain}`);
	assert.ok(plain.includes("skill  /skill:animation-performance"), `expected full unselected skill name, got:\n${plain}`);
	assert.ok(plain.includes("…"), "long description should be truncated cleanly on the right");
});

test("indexes command sub-commands from Pi provider getArgumentCompletions and shows them in fuzzyfinder", () => {
	const engine = new FuzzyCommandEngine({
		getCommands: () => [
			{ name: "hunk", description: "Configure Hunk review shortcuts and feedback delivery", source: "extension" },
			{ name: "tps", description: "TPS meter display", source: "extension" },
		],
		getModels: () => [],
		getCheckpoints: () => [],
	});

	// Simulate Pi's CombinedAutocompleteProvider passing commands with getArgumentCompletions
	const fakePiProvider = {
		commands: [
			{
				name: "hunk",
				description: "Configure Hunk review shortcuts and feedback delivery",
				getArgumentCompletions: (prefix: string) =>
					"config".startsWith(prefix)
						? [{ value: "config", label: "config", description: "Configure Hunk" }]
						: null,
			},
			{
				name: "tps",
				description: "TPS meter display",
				getArgumentCompletions: (prefix: string) => {
					const modes = ["footer", "right", "status", "widget", "off"];
					const clean = prefix.trim().toLowerCase();
					const hits = modes
						.filter((m) => m.startsWith(clean) && m !== clean)
						.map((m) => ({ value: m, label: m }));
					return hits.length > 0 ? hits : null;
				},
			},
			{
				name: "mcp",
				description: "Inspect and manage MCP servers",
				getArgumentCompletions: (prefix: string) => {
					const [action, server] = prefix.trimStart().split(/\s+/);
					if (server === undefined) {
						return ["login", "logout", "reconnect"]
							.filter((a) => a.startsWith(action ?? ""))
							.map((a) => ({ value: `${a} `, label: a }));
					}
					if (action === "login") {
						return ["github", "linear"]
							.filter((s) => s.startsWith(server))
							.map((s) => ({ value: `login ${s}`, label: s, description: "OAuth server" }));
					}
					return null;
				},
			},
		],
		getSuggestions: async () => null,
		applyCompletion: (lines: string[], cursorLine: number, cursorCol: number) => ({
			lines,
			cursorLine,
			cursorCol,
		}),
	};
	engine.wrapPiAutocompleteProvider(fakePiProvider);

	// Typing /hunk shows both /hunk and /hunk config
	const hunkHits = engine.searchSlash("/hunk", 20);
	assert.equal(hunkHits[0]!.value, "/hunk");
	assert.ok(hunkHits.some((h) => h.value === "/hunk config"), "expected /hunk config sub-command");

	// Typing "/hunk " scopes exclusively to /hunk sub-commands (not bare /hunk)
	const hunkSpaceHits = engine.searchSlash("/hunk ", 20);
	assert.deepEqual(
		hunkSpaceHits.map((h) => h.value),
		["/hunk config"],
	);

	// Typing /tps shows /tps + all 5 sub-commands
	const tpsHits = engine.searchSlash("/tps", 20);
	assert.equal(tpsHits[0]!.value, "/tps");
	for (const mode of ["footer", "right", "status", "widget", "off"]) {
		assert.ok(
			tpsHits.some((h) => h.value === `/tps ${mode}`),
			`expected /tps ${mode} in fuzzyfinder`,
		);
	}

	// Typing "/mcp login " dynamically surfaces nested 2nd-level completions
	const mcpNested = engine.searchSlash("/mcp login ", 20);
	assert.ok(
		mcpNested.some((h) => h.value === "/mcp login github"),
		`expected /mcp login github, got ${mcpNested.map((h) => h.value).join(", ")}`,
	);
	assert.ok(mcpNested.some((h) => h.value === "/mcp login linear"));
});

test("PromptInput submits /hunk config and commands with free-form args without stripping arguments", () => {
	// Even WITHOUT getArgumentCompletions (where /hunk matches "config" via its description),
	// pressing Enter on "/hunk config" must NEVER strip "config" and submit bare "/hunk"!
	const engine = new FuzzyCommandEngine({
		getCommands: () => [
			{
				name: "hunk",
				description: "Configure Hunk review shortcuts and feedback delivery",
				source: "extension",
			},
		],
		getModels: () => [],
		getCheckpoints: () => [],
	});

	const prompt = new PromptInput(engine);
	for (const ch of "/hunk config") {
		prompt.handleInput(ch);
	}
	const res = prompt.handleInput("\r");
	assert.equal(res.action, "submit");
	assert.equal(res.event.text, "/hunk config");

	// Free-form arguments whose words appear in the command's description (e.g. "/name session" or "/compact context")
	for (const cmd of ["/name session title", "/compact context focus", "/lazypi new my-feature"]) {
		for (const ch of cmd) {
			prompt.handleInput(ch);
		}
		const r = prompt.handleInput("\r");
		assert.equal(r.action, "submit");
		assert.equal(r.event.text, cmd);
	}
});

test("PromptInput completes partial sub-commands on Enter and chains Tab on trailing-space sub-commands", () => {
	const engine = new FuzzyCommandEngine({
		getCommands: () => [
			{
				name: "hunk",
				description: "Configure Hunk review shortcuts and feedback delivery",
				source: "extension",
				getArgumentCompletions: (prefix) =>
					"config".startsWith(prefix)
						? [{ value: "config", label: "config", description: "Configure Hunk" }]
						: null,
			},
			{
				name: "mcp",
				description: "Inspect and manage MCP servers",
				source: "extension",
				getArgumentCompletions: (prefix) => {
					const [action, server] = prefix.trimStart().split(/\s+/);
					if (server === undefined) {
						return ["login", "logout"]
							.filter((a) => a.startsWith(action ?? ""))
							.map((a) => ({ value: `${a} `, label: a }));
					}
					if (action === "login") {
						return [{ value: "login github", label: "github", description: "OAuth" }];
					}
					return null;
				},
			},
		],
		getModels: () => [],
		getCheckpoints: () => [],
	});

	// Partial sub-command "/hunk c" + Enter submits "/hunk config"
	const prompt = new PromptInput(engine);
	for (const ch of "/hunk c") {
		prompt.handleInput(ch);
	}
	const r1 = prompt.handleInput("\r");
	assert.equal(r1.action, "submit");
	assert.equal(r1.event.text, "/hunk config");

	// Exact sub-command "/hunk config" + Enter submits "/hunk config"
	for (const ch of "/hunk config") {
		prompt.handleInput(ch);
	}
	const r2 = prompt.handleInput("\r");
	assert.equal(r2.action, "submit");
	assert.equal(r2.event.text, "/hunk config");

	// Tab on "/mcp lo" selects "/mcp login " and immediately refreshes nested server completions
	for (const ch of "/mcp logi") {
		prompt.handleInput(ch);
	}
	prompt.handleInput("\t");
	assert.equal(prompt.getText(), "/mcp login ");
	assert.ok(
		prompt.getSuggestions().some((s) => s.value === "/mcp login github"),
		"expected nested /mcp login github completion immediately after Tab",
	);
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
	// Never emit raw placeholders or orphaned values like bare "off" or "<alias>"
	assert.ok(!agySubs.includes("off"), "should not emit bare 'off' as top-level sub-command");
	assert.ok(!agySubs.some((s) => s.includes("<") || s.includes("[")), "should not emit placeholders");

	// Single optional arg without pipes should NOT be treated as a sub-command
	assert.deepEqual(
		extractSubcommandsFromDescription("agy-stop", "Stop a run. Usage: /agy-stop [runId]"),
		[],
	);

	// Explicit example sub-command
	assert.deepEqual(
		extractSubcommandsFromDescription(
			"subagent",
			"Spawn a subagent: /subagent <agent> <task>; list agents: /subagent list",
		).map((s) => s.value),
		["list"],
	);

	// Angle-bracket and curly-brace literal choice lists
	assert.deepEqual(
		extractSubcommandsFromDescription("deploy", "Usage: /deploy <staging|prod|rollback>").map(
			(s) => s.value,
		),
		["staging", "prod", "rollback"],
	);
	assert.deepEqual(
		extractSubcommandsFromDescription("cache", "Usage: /cache {status|clear|warm}").map(
			(s) => s.value,
		),
		["status", "clear", "warm"],
	);
	// Placeholder-mixed angle brackets like "<name|off>" should be ignored
	assert.deepEqual(
		extractSubcommandsFromDescription("agent", "Usage: /agent <name|off>"),
		[],
	);
});

test("discovers sub-commands via public getSuggestions() even when another extension wraps Pi's provider", async () => {
	let updateCount = 0;
	const engine = new FuzzyCommandEngine({
		getCommands: () => [
			{ name: "hunk", description: "Configure Hunk review shortcuts and feedback delivery", source: "extension" },
		],
		getModels: () => [],
		getCheckpoints: () => [],
		onSuggestionsUpdated: () => {
			updateCount++;
		},
	});

	// Simulate another extension (like supi-skills) wrapping CombinedAutocompleteProvider
	// in an opaque object literal that does NOT expose .commands!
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
				return {
					prefix: "",
					items: [{ value: "config", label: "config", description: "Configure Hunk" }],
				};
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
				return {
					prefix: "status ",
					items: [{ value: "status verbose", label: "verbose", description: "Verbose status" }],
				};
			}
			return null;
		},
		applyCompletion: (lines: string[], cursorLine: number, cursorCol: number) => ({
			lines,
			cursorLine,
			cursorCol,
		}),
	};

	engine.wrapPiAutocompleteProvider(opaqueWrappedProvider);
	// Let microtask probes settle
	await new Promise((r) => setTimeout(r, 20));

	assert.ok(updateCount >= 1, "expected onSuggestionsUpdated after async probe");

	// /hunk now shows BOTH /hunk and /hunk config even through opaque wrapper!
	const hunkHits = engine.searchSlash("/hunk", 20);
	assert.equal(hunkHits[0]!.value, "/hunk");
	assert.ok(hunkHits.some((h) => h.value === "/hunk config"), "expected /hunk config through wrapper");

	// Brand new plugin discovered purely from provider "/" + "/brand-new "
	const newHits = engine.searchSlash("/brand-new", 20);
	assert.ok(newHits.some((h) => h.value === "/brand-new start"));
	assert.ok(newHits.some((h) => h.value === "/brand-new status"));

	// Nested dynamic completion probed live on "/brand-new status "
	engine.searchSlash("/brand-new status ", 20);
	await new Promise((r) => setTimeout(r, 20));
	const nestedHits = engine.searchSlash("/brand-new status ", 20);
	assert.ok(nestedHits.some((h) => h.value === "/brand-new status verbose"));
});

test("all new LAZYPI_SUBCOMMANDS appear when typing /lazypi <subcmd>", () => {
	const engine = makeEngine();
	const newSubcommands = [
		"review",
		"kanban",
		"btw",
		"handoff",
		"workflows",
		"quota",
		"apply-preset",
		"remote",
		"emacs",
		"views",
	];
	for (const sub of newSubcommands) {
		const results = engine.searchSlash(`/lazypi ${sub}`, 20);
		assert.ok(
			results.some((r) => r.value === `/lazypi ${sub}`),
			`expected /lazypi ${sub} to appear in slash suggestions`,
		);
	}
});

test("top-level taskboard slash commands are discoverable when registered in source.getCommands()", () => {
	const topLevelCommands = [
		"review",
		"kanban",
		"btw",
		"handoff",
		"workflows",
		"quota",
		"apply-preset",
		"remote",
		"emacs",
		"views",
	];
	const engine = new FuzzyCommandEngine({
		getCommands: () =>
			topLevelCommands.map((name) => ({
				name,
				description: `Open ${name}`,
				source: "extension",
			})),
		getModels: () => [],
		getCheckpoints: () => [],
	});
	for (const name of topLevelCommands) {
		const results = engine.searchSlash(`/${name}`, 20);
		assert.ok(
			results.some((r) => r.value === `/${name}`),
			`expected /${name} to be discoverable`,
		);
	}
});

test("@han, @handoff, and @handoff:c return @handoff and checkpoint-scoped suggestions", () => {
	const engine = makeEngine();

	const hanHits = engine.searchAtReferences("@han", 10);
	assert.ok(hanHits.some((h) => h.value === "@handoff"), "expected @handoff for @han");
	assert.ok(hanHits.some((h) => h.value === "@handoff:c02"), "expected @handoff:c02 for @han");
	assert.ok(hanHits.some((h) => h.value === "@handoff:c01"), "expected @handoff:c01 for @han");

	const fullHits = engine.searchAtReferences("@handoff", 10);
	assert.equal(fullHits[0]?.value, "@handoff");
	assert.ok(fullHits.some((h) => h.value === "@handoff:c02"));

	const cpHits = engine.searchAtReferences("@handoff:c", 10);
	assert.ok(cpHits.length >= 2, "expected checkpoint-scoped handoff suggestions");
	assert.ok(
		cpHits.every((h) => h.value.startsWith("@handoff:c")),
		"expected only @handoff:<id> suggestions for @handoff:c",
	);
	assert.equal(cpHits[0]?.value, "@handoff:c02");
});

test("@a and @foo do NOT pollute results with @handoff", () => {
	const engine = makeEngine();

	const aHits = engine.searchAtReferences("@a", 10);
	assert.ok(
		!aHits.some((h) => h.value.startsWith("@handoff")),
		"expected @a not to include @handoff",
	);

	const fooHits = engine.searchAtReferences("@foo", 10);
	assert.ok(
		!fooHits.some((h) => h.value.startsWith("@handoff")),
		"expected @foo not to include @handoff",
	);
});

test("wrapPiAutocompleteProvider returns @handoff and @handoff:c01 for @han and @handoff:c0", async () => {
	const engine = makeEngine();
	const dummyCurrent = {
		getSuggestions: async () => null,
		applyCompletion: (lines: string[], cursorLine: number, cursorCol: number) => ({
			lines,
			cursorLine,
			cursorCol,
		}),
	};
	const wrapped = engine.wrapPiAutocompleteProvider(dummyCurrent);
	const ac = new AbortController();

	const hanRes = await wrapped.getSuggestions(["continue @han"], 0, "continue @han".length, {
		signal: ac.signal,
	});
	assert.ok(hanRes, "expected suggestions for @han");
	assert.equal(hanRes.prefix, "@han");
	assert.ok(
		hanRes.items.some((i) => i.value === "@handoff"),
		"expected @handoff for @han in wrapped provider",
	);
	assert.ok(
		hanRes.items.some((i) => i.value === "@handoff:c01"),
		"expected @handoff:c01 for @han in wrapped provider",
	);

	const appliedHan = wrapped.applyCompletion(
		["continue @han"],
		0,
		"continue @han".length,
		hanRes.items.find((i) => i.value === "@handoff")!,
		hanRes.prefix,
	);
	assert.equal(appliedHan.lines[0], "continue @handoff ");

	const cpRes = await wrapped.getSuggestions(
		["continue @handoff:c0"],
		0,
		"continue @handoff:c0".length,
		{ signal: ac.signal },
	);
	assert.ok(cpRes, "expected suggestions for @handoff:c0");
	assert.equal(cpRes.prefix, "@handoff:c0");
	assert.ok(
		cpRes.items.some((i) => i.value === "@handoff:c01"),
		"expected @handoff:c01 for @handoff:c0 in wrapped provider",
	);
	assert.ok(
		cpRes.items.every((i) => i.value.startsWith("@handoff:c")),
		"expected only checkpoint-scoped handoff items for @handoff:c0",
	);

	const appliedCp = wrapped.applyCompletion(
		["continue @handoff:c0"],
		0,
		"continue @handoff:c0".length,
		cpRes.items.find((i) => i.value === "@handoff:c01")!,
		cpRes.prefix,
	);
	assert.equal(appliedCp.lines[0], "continue @handoff:c01 ");
});

test("bucketOf diversity preserves real file matches alongside @handoff suggestions", () => {
	const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "lazypi-handoff-bucket-"));
	try {
		fs.writeFileSync(path.join(tmpDir, "handler.ts"), "export const x = 1;\n", "utf8");
		const checkpoints = Array.from({ length: 6 }, (_, i) => ({
			id: `c0${i + 1}`,
			index: i + 1,
			title: `Checkpoint ${i + 1}`,
			explicitTitle: true,
			pinned: false,
			streaming: false,
			createdAt: Date.now() + i * 1000,
			userPrompt: `prompt ${i + 1}`,
			assistantText: "done",
			thinkingText: "",
			tools: [],
			diffs: [],
		}));
		const engine = new FuzzyCommandEngine({
			getCommands: () => [],
			getModels: () => [],
			getCheckpoints: () => checkpoints,
			getCwd: () => tmpDir,
		});

		const hits = engine.searchAtReferences("@han", 4);
		assert.ok(
			hits.some((h) => h.value === "@handoff"),
			"expected @handoff to remain in top results",
		);
		assert.ok(
			hits.some((h) => h.value === "@handler.ts" && h.kind === "file"),
			"expected real file @handler.ts not to be starved by @handoff suggestions",
		);
	} finally {
		fs.rmSync(tmpDir, { recursive: true, force: true });
	}
});
