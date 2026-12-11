import assert from "node:assert/strict";
import test from "node:test";
import { FuzzyCommandEngine } from "../extensions/lazypi/fuzzy-commands.ts";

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
