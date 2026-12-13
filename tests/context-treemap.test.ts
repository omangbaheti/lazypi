import assert from "node:assert/strict";
import test from "node:test";
import { visibleWidth } from "@earendil-works/pi-tui";
import {
	PARENT_DIR_ITEM_ID,
	buildContextTreemapSnapshot,
	renderContextTreemapViewport,
	resolveDrilledItems,
} from "../extensions/lazypi/context-treemap.ts";
import type { HitRegion } from "../extensions/lazypi/types.ts";

function stripAnsi(text: string): string {
	return text.replace(/\x1b\[[0-9;?]*[a-zA-Z]/g, "");
}

test("buildContextTreemapSnapshot attributes system prompt, skills, tool schemas, post-compaction messages, images, and overhead", () => {
	const snap = buildContextTreemapSnapshot({
		contextUsage: { tokens: 24000, contextWindow: 200000, percent: 12 },
		systemPrompt:
			"Base system instructions ".repeat(120) +
			"<available_skills>\n  <skill><name>obscura</name><description>Browser</description></skill>\n</available_skills>",
		contextFiles: [{ path: "/repo/AGENTS.md", content: "Project rules ".repeat(100) }],
		systemPromptSkills: [
			{ name: "obscura", description: "Browser automation" },
			{ name: "how", description: "Code walkthrough" },
			{ name: "hidden-skill", description: "Should not count", disableModelInvocation: true },
		],
		managedSkills: [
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
			{
				id: "s2",
				name: "how",
				path: "/a/how/SKILL.md",
				source: "user",
				group: "workflow",
				groupColor: "\x1b[32m",
				enabled: true,
				state: "enabled",
				effectiveState: "enabled",
			},
		],
		allTools: [
			{
				name: "read",
				description: "Read file",
				promptGuidelines: ["Use read instead of cat."],
				parameters: { type: "object", properties: { path: { type: "string" } } },
			},
			{
				name: "disabled_tool",
				description: "Huge disabled tool".repeat(200),
				parameters: { type: "object" },
			},
			{
				name: "mcp__doop__create_frame",
				description: "Create canvas frame".repeat(20),
				parameters: { type: "object", properties: { html: { type: "string" } } },
			},
		],
		activeToolNames: ["read", "mcp__doop__create_frame"],
		branchEntries: [
			{
				type: "message",
				message: { role: "user", content: "PRE_COMPACT_NOISE ".repeat(1000) },
			},
			{
				type: "compaction",
				summary: "Compacted summary of earlier work. ".repeat(40),
			},
			{
				type: "message",
				message: {
					role: "user",
					content: [
						{ type: "text", text: "Add a context usage view".repeat(10) },
						{ type: "image", mimeType: "image/png", data: "..." },
					],
				},
			},
			{
				type: "message",
				message: {
					role: "assistant",
					content: [
						{ type: "thinking", thinking: "Planning ncdu bar layout ".repeat(60) },
						{ type: "text", text: "Here is the context usage view ".repeat(50) },
						{ type: "toolCall", name: "read", arguments: { path: "workspace-view.ts" } },
					],
				},
			},
			{
				type: "message",
				message: {
					role: "toolResult",
					toolName: "read",
					content: [{ type: "text", text: "export class LazyPiWorkspaceView {}".repeat(180) }],
				},
			},
		],
		checkpoints: [],
	});

	assert.equal(snap.contextWindow, 200000);
	assert.equal(snap.reportedTokens, 24000);
	assert.equal(snap.usedTokens, 24000);
	assert.equal(snap.freeTokens, 176000);

	const byId = new Map(snap.categories.map((c) => [c.id, c]));
	assert.ok(byId.has("system"), "System Prompt should be present");
	assert.ok(byId.get("system")!.children!.some((c) => c.label === "AGENTS.md"));
	assert.ok(byId.has("skills"), "Skills Catalog should be present");
	const skillGroups = byId.get("skills")!.children!.map((c) => c.label);
	assert.ok(skillGroups.includes("browser") && skillGroups.includes("workflow"));
	assert.ok(!JSON.stringify(byId.get("skills")).includes("hidden-skill"));

	assert.ok(byId.has("tool-schemas"), "Tool Schemas should be present");
	const schemaJson = JSON.stringify(byId.get("tool-schemas"));
	assert.ok(schemaJson.includes("MCP: doop"), "MCP tools should be grouped by server");
	assert.ok(!schemaJson.includes("disabled_tool"), "Inactive tools must be excluded");

	assert.ok(byId.has("tool-calls"), "Tool Calls should be present");
	assert.equal(byId.get("tool-calls")!.children![0]!.label, "read");
	assert.ok(byId.has("compaction"), "Compaction summary should be counted");
	assert.ok(byId.has("images"), "Images / Media should be counted");
	assert.ok(byId.has("thinking"), "Thinking should be counted");
	assert.ok(byId.has("assistant"), "Assistant should be counted");
	assert.ok(byId.has("user"), "User Prompts should be counted");
	assert.ok(byId.has("overhead"), "Overhead delta should appear when reported >> estimated");
	assert.ok(
		byId.get("user")!.tokens < 1000,
		"Pre-compaction messages must not leak into user token count",
	);
});

test("buildContextTreemapSnapshot falls back to checkpoints when branchEntries is missing", () => {
	const snap = buildContextTreemapSnapshot({
		checkpoints: [
			{
				id: "c01",
				index: 1,
				title: "Inspect context",
				explicitTitle: false,
				pinned: false,
				streaming: false,
				createdAt: Date.now(),
				userPrompt: "Inspect context ".repeat(20),
				assistantText: "Implemented bars ".repeat(40),
				thinkingText: "Checking formatting ".repeat(30),
				tools: [
					{
						id: "t1",
						name: "bash",
						target: "npm test",
						status: "ok",
						summary: "ok",
						output: "70 pass ".repeat(50),
						startedAt: Date.now(),
						expanded: false,
					},
				],
				diffs: [],
			},
		],
	});

	const ids = snap.categories.map((c) => c.id);
	assert.ok(ids.includes("assistant"));
	assert.ok(ids.includes("tool-calls"));
	assert.ok(ids.includes("thinking"));
	assert.ok(ids.includes("user"));
});

test("renderContextTreemapViewport renders ncdu-style bars with pinned Free Context, /.. drill-down, and zero forced RGB backgrounds", () => {
	const snap = buildContextTreemapSnapshot({
		contextUsage: { tokens: 32000, contextWindow: 100000, percent: 32 },
		systemPrompt: "System instructions ".repeat(150),
		contextFiles: [{ path: "/repo/AGENTS.md", content: "Rules ".repeat(80) }],
		branchEntries: [
			{ type: "message", message: { role: "user", content: "Hello ".repeat(50) } },
			{
				type: "message",
				message: {
					role: "assistant",
					content: [
						{ type: "text", text: "Response ".repeat(200) },
						{ type: "toolCall", id: "t1", name: "read", arguments: { path: "index.ts" } },
					],
				},
			},
			{
				type: "message",
				message: {
					role: "toolResult",
					toolCallId: "t1",
					toolName: "read",
					content: [{ type: "text", text: "code ".repeat(800) }],
				},
			},
		],
		checkpoints: [],
	});

	const hits: HitRegion[] = [];
	const root = renderContextTreemapViewport({
		snapshot: snap,
		drillPath: [],
		selectedIndex: 0,
		showWindowFree: true,
		startX: 1,
		startY: 1,
		width: 82,
		height: 18,
		hitRegions: hits,
	});

	assert.equal(root.lines.length, 18);
	for (const line of root.lines) {
		assert.equal(visibleWidth(line), 82);
		assert.equal(/\x1b\[48;(2|5);/.test(line), false, "Must never force RGB/256 background colors");
	}
	const plain = stripAnsi(root.lines.join("\n"));
	assert.ok(plain.includes("Free Context"), "Pinned Free Context bar should render in Window mode");
	assert.ok(plain.includes("[f Window]"));
	assert.ok(plain.includes("["), "ncdu bracketed bars should render");
	assert.ok(plain.includes("Tool Calls/"), "Drillable categories should have ncdu trailing slash");
	assert.ok(hits.some((h) => h.action.type === "toggle_context_window_mode"));
	assert.ok(hits.some((h) => h.action.type === "select_context_tile"));

	// Drilled-in view prepends classic /.. parent row
	const drilledHits: HitRegion[] = [];
	const drilled = renderContextTreemapViewport({
		snapshot: snap,
		drillPath: ["tool-calls"],
		selectedIndex: 1,
		showWindowFree: true,
		startX: 0,
		startY: 0,
		width: 82,
		height: 14,
		hitRegions: drilledHits,
	});
	assert.equal(drilled.activeItems[0]!.id, PARENT_DIR_ITEM_ID);
	const drilledPlain = stripAnsi(drilled.lines.join("\n"));
	assert.ok(drilledPlain.includes("‹ Context › Tool Calls"));
	assert.ok(drilledPlain.includes("/.."));
	assert.ok(drilledPlain.includes("read"));
	assert.ok(drilledHits.some((h) => h.action.type === "context_zoom_out"));
	for (const line of drilled.lines) {
		assert.equal(visibleWidth(line), 82);
	}

	// Verify resolveDrilledItems walks nested levels cleanly
	const resolved = resolveDrilledItems(snap, ["system"], true);
	assert.deepEqual(resolved.breadcrumbs, ["System Prompt"]);
	assert.ok(resolved.items.some((i) => i.label === "AGENTS.md"));
});

test("buildContextTreemapSnapshot slices history per checkpoint so free context shrinks as prompts accumulate", () => {
	const ckpts = [
		{
			id: "c01",
			index: 1,
			title: "First prompt",
			explicitTitle: false,
			pinned: false,
			streaming: false,
			createdAt: 1000,
			userPrompt: "Initial question",
			assistantText: "Short reply",
			thinkingText: "",
			tools: [],
			diffs: [],
		},
		{
			id: "c02",
			index: 2,
			title: "Read big file",
			explicitTitle: false,
			pinned: false,
			streaming: false,
			createdAt: 2000,
			userPrompt: "Read workspace-view.ts",
			assistantText: "Read complete",
			thinkingText: "Analyzing",
			tools: [],
			diffs: [],
		},
		{
			id: "c03",
			index: 3,
			title: "Run tests",
			explicitTitle: false,
			pinned: false,
			streaming: false,
			createdAt: 3000,
			userPrompt: "Run npm test",
			assistantText: "All passed",
			thinkingText: "Verifying",
			tools: [],
			diffs: [],
		},
	];

	const branchEntries = [
		{ id: "e1", type: "message", message: { role: "user", content: "Initial question" } },
		{
			id: "e2",
			type: "message",
			message: {
				role: "assistant",
				usage: { totalTokens: 20000 },
				content: [{ type: "text", text: "Short reply" }],
			},
		},
		{ id: "e3", type: "message", message: { role: "user", content: "Read workspace-view.ts" } },
		{
			id: "e4",
			type: "message",
			message: {
				role: "assistant",
				usage: { totalTokens: 80000 },
				content: [
					{ type: "toolCall", id: "t1", name: "read", arguments: { path: "workspace-view.ts" } },
					{ type: "text", text: "Read complete" },
				],
			},
		},
		{
			id: "e5",
			type: "message",
			message: {
				role: "toolResult",
				toolCallId: "t1",
				toolName: "read",
				content: [{ type: "text", text: "code ".repeat(4000) }],
			},
		},
		{ id: "e6", type: "message", message: { role: "user", content: "Run npm test" } },
		{
			id: "e7",
			type: "message",
			message: {
				role: "assistant",
				usage: { totalTokens: 150000 },
				content: [
					{ type: "toolCall", id: "t2", name: "bash", arguments: { command: "npm test" } },
					{ type: "text", text: "All passed" },
				],
			},
		},
		{
			id: "e8",
			type: "message",
			message: {
				role: "toolResult",
				toolCallId: "t2",
				toolName: "bash",
				content: [{ type: "text", text: "pass ".repeat(4000) }],
			},
		},
	];

	const base = {
		contextUsage: { tokens: 150000, contextWindow: 200000, percent: 75 },
		systemPrompt: "System ".repeat(300),
		branchEntries,
		checkpoints: ckpts,
	};

	const s1 = buildContextTreemapSnapshot({ ...base, targetCheckpoint: ckpts[0] });
	const s2 = buildContextTreemapSnapshot({ ...base, targetCheckpoint: ckpts[1] });
	const s3 = buildContextTreemapSnapshot({ ...base, targetCheckpoint: ckpts[2] });

	assert.equal(s1.checkpointId, "c01");
	assert.equal(s1.isLatestCheckpoint, false);
	assert.equal(s1.usedTokens, 20000);
	assert.equal(s1.freeTokens, 180000);
	assert.ok(!s1.categories.some((c) => c.id === "tool-calls"), "c01 has no tool calls yet");

	assert.equal(s2.checkpointId, "c02");
	assert.equal(s2.usedTokens, 80000);
	assert.equal(s2.freeTokens, 120000);
	assert.ok(s2.categories.some((c) => c.id === "tool-calls"), "c02 includes read tool call");
	assert.ok(
		!JSON.stringify(s2.categories).includes('"bash"'),
		"c02 must not include c03 bash tool call",
	);

	assert.equal(s3.checkpointId, "c03");
	assert.equal(s3.isLatestCheckpoint, true);
	assert.equal(s3.usedTokens, 150000);
	assert.equal(s3.freeTokens, 50000);
	assert.ok(s1.freeTokens > s2.freeTokens && s2.freeTokens > s3.freeTokens);
});
