import assert from "node:assert/strict";
import test from "node:test";
import { visibleWidth } from "@earendil-works/pi-tui";
import {
	CONTEXT_FILE_ITEM_PREFIX,
	PARENT_DIR_ITEM_ID,
	buildContextActiveItems,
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
	assert.ok(plain.includes("Window (f)"));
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

	// Earlier checkpoint must exclude files read in later checkpoints
	assert.equal((s1.filesInContext ?? []).some((f) => f.path === "workspace-view.ts"), false);
	assert.equal((s2.filesInContext ?? []).some((f) => f.path === "workspace-view.ts"), true);
});

test("buildContextTreemapSnapshot collects filesInContext from contextFiles, file tools, codemode, skills, and mentions without pre-compaction leaks or double counting", () => {
	const cwd = "/repo/lazypi";
	const snap = buildContextTreemapSnapshot({
		cwd,
		contextUsage: { tokens: 30000, contextWindow: 200000, percent: 15 },
		systemPrompt: "System prompt ".repeat(40),
		contextFiles: [
			{ path: "/repo/lazypi/AGENTS.md", content: "Project rules ".repeat(120) },
		],
		branchEntries: [
			// Pre-compaction file read — must NOT appear in filesInContext
			{
				type: "message",
				message: {
					role: "assistant",
					content: [
						{ type: "toolCall", id: "old1", name: "read", arguments: { path: "old-pre-compaction.ts" } },
					],
				},
			},
			{
				type: "message",
				message: {
					role: "toolResult",
					toolCallId: "old1",
					toolName: "read",
					content: [{ type: "text", text: "stale ".repeat(500) }],
				},
			},
			{ type: "compaction", summary: "Compacted earlier discussion." },
			// Post-compaction user prompt with injected <skill>, <file>, valid @mention, and non-file @ tokens
			{
				type: "message",
				message: {
					role: "user",
					content:
						'<skill name="review" location="/skills/review/SKILL.md">' +
						"Checklist ".repeat(100) +
						"</skill>\n" +
						'<file name="src/mentioned.ts">' +
						"export const x = 1;\n".repeat(40) +
						"</file>\n" +
						"Check @package.json and @c01 and @skill:foo and user@example.com",
				},
			},
			// Tool calls: relative & absolute paths for same file + missing callId FIFO + codemode nested braces
			{
				type: "message",
				message: {
					role: "assistant",
					content: [
						{ type: "toolCall", id: "r1", name: "read", arguments: { path: "./extensions/lazypi/context-treemap.ts" } },
						{ type: "toolCall", id: "e1", name: "edit", arguments: { path: "/repo/lazypi/extensions/lazypi/context-treemap.ts", oldText: "a", newText: "b" } },
						{ type: "toolCall", name: "read", arguments: { path: "AGENTS.md" } },
						{
							type: "toolCall",
							id: "cm1",
							name: "codemode",
							arguments: {
								code: 'await tools.read({ path: "src/alpha.ts", offset: 1 }); await tools.edit({ path: "src/beta.ts", edits: [{ oldText: "x", newText: "y" }] });',
							},
						},
						{ type: "toolCall", id: "w1", name: "write", arguments: { path: "src/created.ts", content: "export default 42;\n".repeat(30) } },
					],
				},
			},
			{
				type: "message",
				message: {
					role: "toolResult",
					toolCallId: "r1",
					toolName: "read",
					content: [{ type: "text", text: "treemap ".repeat(600) }],
				},
			},
			{
				type: "message",
				message: {
					role: "toolResult",
					toolCallId: "e1",
					toolName: "edit",
					content: [{ type: "text", text: "ok" }],
				},
			},
			// FIFO match without toolCallId for AGENTS.md read
			{
				type: "message",
				message: {
					role: "toolResult",
					toolName: "read",
					content: [{ type: "text", text: "rules ".repeat(200) }],
				},
			},
			{
				type: "message",
				message: {
					role: "toolResult",
					toolCallId: "cm1",
					toolName: "codemode",
					content: [{ type: "text", text: "batch ".repeat(400) }],
				},
			},
			{
				type: "message",
				message: {
					role: "toolResult",
					toolCallId: "w1",
					toolName: "write",
					content: [{ type: "text", text: "wrote file" }],
				},
			},
		],
		checkpoints: [],
	});

	const files = snap.filesInContext ?? [];
	const byPath = new Map(files.map((f) => [f.path, f]));

	assert.equal(byPath.has("old-pre-compaction.ts"), false, "pre-compaction file must be excluded");
	assert.equal(byPath.has("example.com"), false, "email domain must not be treated as a file");
	assert.equal(byPath.has("c01"), false, "checkpoint ref must not be treated as a file");

	// Deduplicated relative + absolute paths
	const ctFile = byPath.get("extensions/lazypi/context-treemap.ts");
	assert.ok(ctFile, 'context-treemap.ts should be in filesInContext');
	assert.equal(ctFile!.rawPath, "/repo/lazypi/extensions/lazypi/context-treemap.ts");
	assert.deepEqual(ctFile!.sources, ["read", "edit"]);
	assert.equal(ctFile!.touches, 2);
	assert.ok(ctFile!.tokens > 1000, 'read result tokens should attribute to file');

	// contextFiles + FIFO read toolResult merged into AGENTS.md
	const agents = byPath.get("AGENTS.md");
	assert.ok(agents, 'AGENTS.md should be present');
	assert.deepEqual(agents!.sources, ["context", "read"]);
	assert.equal(agents!.touches, 2);

	// codemode read + edit ops
	assert.deepEqual(byPath.get("src/alpha.ts")?.sources, ["read"]);
	assert.deepEqual(byPath.get("src/beta.ts")?.sources, ["edit"]);
	assert.deepEqual(byPath.get("src/created.ts")?.sources, ["write"]);
	assert.deepEqual(byPath.get("/skills/review/SKILL.md")?.sources, ["skill"]);
	assert.deepEqual(byPath.get("src/mentioned.ts")?.sources, ["mention"]);
	assert.deepEqual(byPath.get("package.json")?.sources, ["mention"]);

	// Sorted descending by tokens
	for (let i = 1; i < files.length; i++) {
		assert.ok(files[i - 1]!.tokens >= files[i]!.tokens, 'filesInContext must be sorted descending by tokens');
	}

	// Must NOT double-count file tokens into estimatedUsedTokens
	const catSumWithoutOverhead = snap.categories
		.filter((c) => c.id !== "overhead")
		.reduce((s, c) => s + c.tokens, 0);
	assert.equal(snap.estimatedUsedTokens, catSumWithoutOverhead);
});

test("buildContextTreemapSnapshot checkpoint fallback extracts files from tools and diffs", () => {
	const snap = buildContextTreemapSnapshot({
		cwd: "/repo/app",
		checkpoints: [
			{
				id: "c01",
				index: 1,
				title: "Edit main",
				explicitTitle: false,
				pinned: false,
				streaming: false,
				createdAt: 1000,
				userPrompt: "Update @README.md",
				assistantText: "Updated",
				thinkingText: "",
				tools: [
					{
						id: "t1",
						name: "read",
						target: "/repo/app/src/main.ts",
						status: "ok",
						summary: "read",
						output: "const a = 1;\n".repeat(80),
						startedAt: 1000,
						expanded: false,
					},
				],
				diffs: [
					{
						path: "src/main.ts",
						added: 3,
						removed: 1,
						lines: [{ kind: "add", text: "+const b = 2;" }],
					},
					{
						path: "src/only-diff.ts",
						added: 2,
						removed: 0,
						lines: [{ kind: "add", text: "+export const ok = true;" }],
					},
				],
			},
		],
	});
	const byPath = new Map((snap.filesInContext ?? []).map((f) => [f.path, f]));
	assert.deepEqual(byPath.get("src/main.ts")?.sources, ["read", "edit"]);
	assert.deepEqual(byPath.get("src/only-diff.ts")?.sources, ["edit"]);
	assert.deepEqual(byPath.get("README.md")?.sources, ["mention"]);
});

test("renderContextTreemapViewport renders selectable Files in Context section, keeps widths exact, and hides it when drilled in", () => {
	const snap = buildContextTreemapSnapshot({
		cwd: "/repo/lazypi",
		contextUsage: { tokens: 28000, contextWindow: 100000, percent: 28 },
		systemPrompt: "System instructions ".repeat(100),
		contextFiles: [{ path: "/repo/lazypi/AGENTS.md", content: "Rules ".repeat(120) }],
		branchEntries: [
			{ type: "message", message: { role: "user", content: "Inspect deeply nested file" } },
			{
				type: "message",
				message: {
					role: "assistant",
					content: [
						{ type: "toolCall", id: "t1", name: "read", arguments: { path: "extensions/lazypi/deep/nested/workspace-view.ts" } },
						{ type: "toolCall", id: "t2", name: "edit", arguments: { path: "extensions/lazypi/deep/nested/workspace-view.ts", oldText: "a", newText: "b" } },
					],
				},
			},
			{
				type: "message",
				message: {
					role: "toolResult",
					toolCallId: "t1",
					toolName: "read",
					content: [{ type: "text", text: "code ".repeat(900) }],
				},
			},
			{
				type: "message",
				message: {
					role: "toolResult",
					toolCallId: "t2",
					toolName: "edit",
					content: [{ type: "text", text: "edited" }],
				},
			},
		],
		checkpoints: [],
	});

	const active = buildContextActiveItems(snap, [], true);
	assert.ok(active.fileStartIdx > 0, 'fileStartIdx should follow root categories');
	assert.ok(active.activeItems[active.fileStartIdx]!.id.startsWith(CONTEXT_FILE_ITEM_PREFIX));

	// Render with first file selected across wide and narrow viewports
	for (const width of [48, 82, 110]) {
		const hits: HitRegion[] = [];
		const res = renderContextTreemapViewport({
			snapshot: snap,
			drillPath: [],
			selectedIndex: active.fileStartIdx,
			showWindowFree: true,
			isFocused: false,
			startX: 0,
			startY: 0,
			width,
			height: 16,
			hitRegions: hits,
		});
		assert.equal(res.lines.length, 16);
		for (const line of res.lines) {
			assert.equal(visibleWidth(line), width, `line width must match ${width}`);
			assert.equal(/\x1b\[48;(2|5);/.test(line), false, "no forced RGB/256 backgrounds");
			assert.equal(stripAnsi(line).includes("▌"), false, "no redundant selection bar");
		}
		const plainLines = res.lines.map(stripAnsi);
		const plain = plainLines.join("\n");
		const filesHeaderIdx = plainLines.findIndex((l) => l.includes("Files in Context"));
		assert.ok(filesHeaderIdx > 0, `Files in Context section missing at width ${width}`);
		assert.equal(plainLines[filesHeaderIdx - 1]!.trim(), "", `expected blank spacer row above Files in Context at width ${width}`);
		assert.ok(plain.includes("workspace-view.ts"), `selected filename missing at width ${width}`);
		if (width >= 82) {
			assert.ok(plain.includes("read·edit ×2"), "compact source badge should render");
			assert.ok(plain.includes("/repo/lazypi/extensions/lazypi/deep/nested/workspace-view.ts"), "footer should show full rawPath");
		}
		assert.ok(
			hits.some((h) => h.action.type === "select_context_tile" && h.action.index === active.fileStartIdx),
			'file row should register select_context_tile hit region',
		);
	}

	// Drilled-in view hides Files in Context section
	const drilled = renderContextTreemapViewport({
		snapshot: snap,
		drillPath: ["tool-calls"],
		selectedIndex: 1,
		showWindowFree: true,
		startX: 0,
		startY: 0,
		width: 82,
		height: 14,
		hitRegions: [],
	});
	assert.equal(stripAnsi(drilled.lines.join("\n")).includes("Files in Context"), false);
	assert.equal(drilled.activeItems.some((i) => i.id.startsWith(CONTEXT_FILE_ITEM_PREFIX)), false);
});

test("renderContextTreemapViewport renders Provider Quota section when quotaSnapshots provided and leaves omitted output unchanged", () => {
	const baseInput = {
		contextUsage: { tokens: 12_000, contextWindow: 100_000, percent: 12 },
		systemPrompt: "You are a helpful coding assistant.",
		contextFiles: [{ path: "/repo/lazypi/README.md", content: "hello ".repeat(120) }],
		checkpoints: [],
	};

	const snapWithoutQuota = buildContextTreemapSnapshot(baseInput);
	assert.equal(snapWithoutQuota.quotaSnapshots, undefined);
	const resWithout = renderContextTreemapViewport({
		snapshot: snapWithoutQuota,
		drillPath: [],
		selectedIndex: 0,
		showWindowFree: true,
		startX: 0,
		startY: 0,
		width: 82,
		height: 22,
		hitRegions: [],
	});
	const plainWithout = resWithout.lines.map(stripAnsi).join("\n");
	assert.equal(plainWithout.includes("Provider Quota"), false);

	const now = Date.now();
	const snapWithQuota = buildContextTreemapSnapshot({
		...baseInput,
		quotaSnapshots: [
			{
				providerId: "anthropic",
				label: "Anthropic",
				state: "live",
				fetchedAt: now,
				windows: [
					{
						id: "5h",
						label: "5h",
						remainingPercent: 72,
						resetsAt: now + 90 * 60_000,
						severity: "ok",
					},
				],
			},
		],
	});
	assert.equal(snapWithQuota.quotaSnapshots?.length, 1);

	const resWith = renderContextTreemapViewport({
		snapshot: snapWithQuota,
		drillPath: [],
		selectedIndex: 0,
		showWindowFree: true,
		startX: 0,
		startY: 0,
		width: 82,
		height: 22,
		hitRegions: [],
	});
	assert.equal(resWith.lines.length, 22);
	for (const line of resWith.lines) {
		assert.equal(visibleWidth(line), 82);
		assert.equal(/\x1b\[48;(2|5);/.test(line), false, "no forced RGB/256 backgrounds");
	}
	const plainWithLines = resWith.lines.map(stripAnsi);
	const plainWith = plainWithLines.join("\n");
	const quotaHeaderIdx = plainWithLines.findIndex((l) => l.includes("Provider Quota"));
	assert.ok(quotaHeaderIdx > 0, "Provider Quota section should render at root view");
	assert.equal(plainWithLines[quotaHeaderIdx - 1]!.trim(), "", "blank spacer row should precede Provider Quota");
	assert.ok(plainWith.includes("Anthropic") && plainWith.includes("72%"), "provider label and remaining % should render");

	// Drilled-in view hides Provider Quota section
	const drillTarget = snapWithQuota.categories.find((c) => c.children && c.children.length > 0);
	assert.ok(drillTarget, "expected at least one drillable category");
	const drilled = renderContextTreemapViewport({
		snapshot: snapWithQuota,
		drillPath: [drillTarget!.id],
		selectedIndex: 0,
		showWindowFree: true,
		startX: 0,
		startY: 0,
		width: 82,
		height: 16,
		hitRegions: [],
	});
	assert.equal(stripAnsi(drilled.lines.join("\n")).includes("Provider Quota"), false);

	// Empty session still renders Provider Quota below the muted hint when quotaSnapshots is present
	const emptyWithQuota = buildContextTreemapSnapshot({
		checkpoints: [],
		branchEntries: [],
		contextUsage: { tokens: 0, contextWindow: 200_000, percent: 0 },
		quotaSnapshots: snapWithQuota.quotaSnapshots,
	});
	const resEmptyWithQuota = renderContextTreemapViewport({
		snapshot: emptyWithQuota,
		drillPath: [],
		selectedIndex: 0,
		showWindowFree: true,
		startX: 0,
		startY: 0,
		width: 82,
		height: 14,
		hitRegions: [],
	});
	const emptyPlain = resEmptyWithQuota.lines.map(stripAnsi).join("\n");
	assert.ok(emptyPlain.includes("No context usage recorded yet"), "empty hint should still render");
	assert.ok(emptyPlain.includes("Provider Quota"), "Provider Quota should render on empty session");
	assert.ok(emptyPlain.includes("Anthropic") && emptyPlain.includes("72%"), "quota details should render on empty session");

	// Short viewport (height = 12): selecting last item scrolls so trailing quota rows are reachable
	const activeCount = buildContextActiveItems(snapWithQuota, [], true).activeItems.length;
	assert.ok(activeCount > 0);
	const resShortBottom = renderContextTreemapViewport({
		snapshot: snapWithQuota,
		drillPath: [],
		selectedIndex: activeCount - 1,
		showWindowFree: true,
		startX: 0,
		startY: 0,
		width: 82,
		height: 12,
		hitRegions: [],
	});
	const shortBottomPlain = resShortBottom.lines.map(stripAnsi).join("\n");
	assert.ok(shortBottomPlain.includes("Provider Quota"), "trailing Provider Quota header should be reachable on height=12");
	assert.ok(shortBottomPlain.includes("Anthropic") && shortBottomPlain.includes("72%"), "trailing quota row should be reachable on height=12");
});
