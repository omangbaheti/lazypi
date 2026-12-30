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
import { assertNoForcedRgb, stripAnsi } from "./test-helpers.ts";

const makeCkpt = (id: string, index: number, title: string, userPrompt: string, assistantText: string, extra: Record<string, unknown> = {}) => ({
	id, index, title, explicitTitle: false, pinned: false, streaming: false,
	createdAt: index * 1000, userPrompt, assistantText, thinkingText: "", tools: [], diffs: [], ...extra,
});

const assertExactFrame = (lines: string[], width: number, height: number, label = "") => {
	assert.equal(lines.length, height, label);
	assertNoForcedRgb(lines, label);
	for (const line of lines) assert.equal(visibleWidth(line), width, `${label} width ${visibleWidth(line)} != ${width}`);
};

const renderFrame = (opts: Partial<Parameters<typeof renderContextTreemapViewport>[0]> & { snapshot: ReturnType<typeof buildContextTreemapSnapshot> }) => {
	const hitRegions: HitRegion[] = [];
	const res = renderContextTreemapViewport({
		drillPath: [], selectedIndex: 0, showWindowFree: true, startX: 0, startY: 0, width: 82, height: 18, hitRegions, ...opts,
	});
	return { ...res, hitRegions, plainLines: res.lines.map(stripAnsi), plain: res.lines.map(stripAnsi).join("\n") };
};

test("buildContextTreemapSnapshot attributes all categories, excludes pre-compaction/inactive/hidden, and supports checkpoint fallback", () => {
	const snap = buildContextTreemapSnapshot({
		contextUsage: { tokens: 24000, contextWindow: 200000, percent: 12 },
		systemPrompt: "Base system instructions ".repeat(120) + "<available_skills>\n  <skill><name>obscura</name><description>Browser</description></skill>\n</available_skills>",
		contextFiles: [{ path: "/repo/AGENTS.md", content: "Project rules ".repeat(100) }],
		systemPromptSkills: [
			{ name: "obscura", description: "Browser automation" },
			{ name: "how", description: "Code walkthrough" },
			{ name: "hidden-skill", description: "Should not count", disableModelInvocation: true },
		],
		managedSkills: [
			{ id: "s1", name: "obscura", path: "/a/obscura/SKILL.md", source: "user", group: "browser", groupColor: "\x1b[36m", enabled: true, state: "enabled", effectiveState: "enabled" },
			{ id: "s2", name: "how", path: "/a/how/SKILL.md", source: "user", group: "workflow", groupColor: "\x1b[32m", enabled: true, state: "enabled", effectiveState: "enabled" },
		],
		allTools: [
			{ name: "read", description: "Read file", promptGuidelines: ["Use read instead of cat."], parameters: { type: "object", properties: { path: { type: "string" } } } },
			{ name: "disabled_tool", description: "Huge disabled tool".repeat(200), parameters: { type: "object" } },
			{ name: "mcp__doop__create_frame", description: "Create canvas frame".repeat(20), parameters: { type: "object", properties: { html: { type: "string" } } } },
		],
		activeToolNames: ["read", "mcp__doop__create_frame"],
		branchEntries: [
			{ type: "message", message: { role: "user", content: "PRE_COMPACT_NOISE ".repeat(1000) } },
			{ type: "compaction", summary: "Compacted summary of earlier work. ".repeat(40) },
			{ type: "message", message: { role: "user", content: [{ type: "text", text: "Add a context usage view".repeat(10) }, { type: "image", mimeType: "image/png", data: "..." }] } },
			{ type: "message", message: { role: "assistant", content: [{ type: "thinking", thinking: "Planning ncdu bar layout ".repeat(60) }, { type: "text", text: "Here is the context usage view ".repeat(50) }, { type: "toolCall", name: "read", arguments: { path: "workspace-view.ts" } }] } },
			{ type: "message", message: { role: "toolResult", toolName: "read", content: [{ type: "text", text: "export class LazyPiWorkspaceView {}".repeat(180) }] } },
		],
		checkpoints: [],
	});

	assert.deepEqual([snap.contextWindow, snap.reportedTokens, snap.usedTokens, snap.freeTokens], [200000, 24000, 24000, 176000]);
	const byId = new Map(snap.categories.map((c) => [c.id, c]));
	for (const id of ["system", "skills", "tool-schemas", "tool-calls", "compaction", "images", "thinking", "assistant", "user", "overhead"]) {
		assert.ok(byId.has(id), `missing ${id}`);
	}
	assert.ok(byId.get("system")!.children!.some((c) => c.label === "AGENTS.md"));
	const skillGroups = byId.get("skills")!.children!.map((c) => c.label);
	assert.ok(skillGroups.includes("browser") && skillGroups.includes("workflow"));
	assert.ok(!JSON.stringify(byId.get("skills")).includes("hidden-skill"));
	const schemaJson = JSON.stringify(byId.get("tool-schemas"));
	assert.ok(schemaJson.includes("MCP: doop") && !schemaJson.includes("disabled_tool"));
	assert.equal(byId.get("tool-calls")!.children![0]!.label, "read");
	assert.ok(byId.get("user")!.tokens < 1000);

	const fallback = buildContextTreemapSnapshot({
		cwd: "/repo/app",
		checkpoints: [makeCkpt("c01", 1, "Edit main", "Update @README.md ".repeat(10), "Implemented bars ".repeat(40), {
			thinkingText: "Checking formatting ".repeat(30),
			tools: [{ id: "t1", name: "read", target: "/repo/app/src/main.ts", status: "ok", summary: "ok", output: "const a = 1;\n".repeat(80), startedAt: 1000, expanded: false }],
			diffs: [
				{ path: "src/main.ts", added: 3, removed: 1, lines: [{ kind: "add", text: "+const b = 2;" }] },
				{ path: "src/only-diff.ts", added: 2, removed: 0, lines: [{ kind: "add", text: "+export const ok = true;" }] },
			],
		})],
	});
	const fbIds = fallback.categories.map((c) => c.id);
	for (const id of ["assistant", "tool-calls", "thinking", "user"]) assert.ok(fbIds.includes(id));
	const fbFiles = new Map((fallback.filesInContext ?? []).map((f) => [f.path, f]));
	assert.deepEqual(fbFiles.get("src/main.ts")?.sources, ["read", "edit"]);
	assert.deepEqual(fbFiles.get("src/only-diff.ts")?.sources, ["edit"]);
	assert.deepEqual(fbFiles.get("README.md")?.sources, ["mention"]);
});

test("buildContextTreemapSnapshot slices history per checkpoint and attributes filesInContext without leaks", () => {
	const ckpts = [
		makeCkpt("c01", 1, "First prompt", "Initial question", "Short reply"),
		makeCkpt("c02", 2, "Read big file", "Read workspace-view.ts", "Read complete", { thinkingText: "Analyzing" }),
		makeCkpt("c03", 3, "Run tests", "Run npm test", "All passed", { thinkingText: "Verifying" }),
	];
	const base = {
		contextUsage: { tokens: 150000, contextWindow: 200000, percent: 75 },
		systemPrompt: "System ".repeat(300),
		checkpoints: ckpts,
		branchEntries: [
			{ id: "e1", type: "message", message: { role: "user", content: "Initial question" } },
			{ id: "e2", type: "message", message: { role: "assistant", usage: { totalTokens: 20000 }, content: [{ type: "text", text: "Short reply" }] } },
			{ id: "e3", type: "message", message: { role: "user", content: "Read workspace-view.ts" } },
			{ id: "e4", type: "message", message: { role: "assistant", usage: { totalTokens: 80000 }, content: [{ type: "toolCall", id: "t1", name: "read", arguments: { path: "workspace-view.ts" } }, { type: "text", text: "Read complete" }] } },
			{ id: "e5", type: "message", message: { role: "toolResult", toolCallId: "t1", toolName: "read", content: [{ type: "text", text: "code ".repeat(4000) }] } },
			{ id: "e6", type: "message", message: { role: "user", content: "Run npm test" } },
			{ id: "e7", type: "message", message: { role: "assistant", usage: { totalTokens: 150000 }, content: [{ type: "toolCall", id: "t2", name: "bash", arguments: { command: "npm test" } }, { type: "text", text: "All passed" }] } },
			{ id: "e8", type: "message", message: { role: "toolResult", toolCallId: "t2", toolName: "bash", content: [{ type: "text", text: "pass ".repeat(4000) }] } },
		],
	};
	const [s1, s2, s3] = ckpts.map((targetCheckpoint) => buildContextTreemapSnapshot({ ...base, targetCheckpoint }));
	assert.deepEqual([s1!.checkpointId, s1!.isLatestCheckpoint, s1!.usedTokens, s1!.freeTokens], ["c01", false, 20000, 180000]);
	assert.equal(s1!.categories.some((c) => c.id === "tool-calls"), false);
	assert.deepEqual([s2!.checkpointId, s2!.usedTokens, s2!.freeTokens], ["c02", 80000, 120000]);
	assert.ok(s2!.categories.some((c) => c.id === "tool-calls"));
	assert.equal(JSON.stringify(s2!.categories).includes('"bash"'), false);
	assert.deepEqual([s3!.checkpointId, s3!.isLatestCheckpoint, s3!.usedTokens, s3!.freeTokens], ["c03", true, 150000, 50000]);
	assert.ok(s1!.freeTokens > s2!.freeTokens && s2!.freeTokens > s3!.freeTokens);
	assert.equal((s1!.filesInContext ?? []).some((f) => f.path === "workspace-view.ts"), false);
	assert.equal((s2!.filesInContext ?? []).some((f) => f.path === "workspace-view.ts"), true);

	const attributed = buildContextTreemapSnapshot({
		cwd: "/repo/lazypi",
		contextUsage: { tokens: 30000, contextWindow: 200000, percent: 15 },
		systemPrompt: "System prompt ".repeat(40),
		contextFiles: [{ path: "/repo/lazypi/AGENTS.md", content: "Project rules ".repeat(120) }],
		branchEntries: [
			{ type: "message", message: { role: "assistant", content: [{ type: "toolCall", id: "old1", name: "read", arguments: { path: "old-pre-compaction.ts" } }] } },
			{ type: "message", message: { role: "toolResult", toolCallId: "old1", toolName: "read", content: [{ type: "text", text: "stale ".repeat(500) }] } },
			{ type: "compaction", summary: "Compacted earlier discussion." },
			{ type: "message", message: { role: "user", content: '<skill name="review" location="/skills/review/SKILL.md">' + "Checklist ".repeat(100) + '</skill>\n<file name="src/mentioned.ts">' + "export const x = 1;\n".repeat(40) + "</file>\nCheck @package.json and @c01 and @skill:foo and user@example.com" } },
			{
				type: "message",
				message: {
					role: "assistant",
					content: [
						{ type: "toolCall", id: "r1", name: "read", arguments: { path: "./extensions/lazypi/context-treemap.ts" } },
						{ type: "toolCall", id: "e1", name: "edit", arguments: { path: "/repo/lazypi/extensions/lazypi/context-treemap.ts", oldText: "a", newText: "b" } },
						{ type: "toolCall", name: "read", arguments: { path: "AGENTS.md" } },
						{ type: "toolCall", id: "cm1", name: "codemode", arguments: { code: 'await tools.read({ path: "src/alpha.ts", offset: 1 }); await tools.edit({ path: "src/beta.ts", edits: [{ oldText: "x", newText: "y" }] });' } },
						{ type: "toolCall", id: "w1", name: "write", arguments: { path: "src/created.ts", content: "export default 42;\n".repeat(30) } },
					],
				},
			},
			{ type: "message", message: { role: "toolResult", toolCallId: "r1", toolName: "read", content: [{ type: "text", text: "treemap ".repeat(600) }] } },
			{ type: "message", message: { role: "toolResult", toolCallId: "e1", toolName: "edit", content: [{ type: "text", text: "ok" }] } },
			{ type: "message", message: { role: "toolResult", toolName: "read", content: [{ type: "text", text: "rules ".repeat(200) }] } },
			{ type: "message", message: { role: "toolResult", toolCallId: "cm1", toolName: "codemode", content: [{ type: "text", text: "batch ".repeat(400) }] } },
			{ type: "message", message: { role: "toolResult", toolCallId: "w1", toolName: "write", content: [{ type: "text", text: "wrote file" }] } },
		],
		checkpoints: [],
	});
	const files = attributed.filesInContext ?? [];
	const byPath = new Map(files.map((f) => [f.path, f]));
	for (const excluded of ["old-pre-compaction.ts", "example.com", "c01"]) assert.equal(byPath.has(excluded), false);
	const ctFile = byPath.get("extensions/lazypi/context-treemap.ts")!;
	assert.ok(ctFile && ctFile.touches === 2 && ctFile.tokens > 1000);
	assert.equal(ctFile.rawPath, "/repo/lazypi/extensions/lazypi/context-treemap.ts");
	assert.deepEqual(ctFile.sources, ["read", "edit"]);
	assert.deepEqual(byPath.get("AGENTS.md")?.sources, ["context", "read"]);
	assert.equal(byPath.get("AGENTS.md")?.touches, 2);
	for (const [p, expected] of [
		["src/alpha.ts", ["read"]], ["src/beta.ts", ["edit"]], ["src/created.ts", ["write"]],
		["/skills/review/SKILL.md", ["skill"]], ["src/mentioned.ts", ["mention"]], ["package.json", ["mention"]],
	] as const) assert.deepEqual(byPath.get(p)?.sources, expected);
	for (let i = 1; i < files.length; i++) assert.ok(files[i - 1]!.tokens >= files[i]!.tokens);
	assert.equal(attributed.estimatedUsedTokens, attributed.categories.filter((c) => c.id !== "overhead").reduce((s, c) => s + c.tokens, 0));
});

test("renderContextTreemapViewport renders root, drill-down, Files in Context, and Provider Quota across viewports", () => {
	const snap = buildContextTreemapSnapshot({
		cwd: "/repo/lazypi",
		contextUsage: { tokens: 28000, contextWindow: 100000, percent: 28 },
		systemPrompt: "System instructions ".repeat(100),
		contextFiles: [{ path: "/repo/lazypi/AGENTS.md", content: "Rules ".repeat(120) }],
		branchEntries: [
			{ type: "message", message: { role: "user", content: "Inspect deeply nested file" } },
			{ type: "message", message: { role: "assistant", content: [{ type: "toolCall", id: "t1", name: "read", arguments: { path: "extensions/lazypi/deep/nested/workspace-view.ts" } }, { type: "toolCall", id: "t2", name: "edit", arguments: { path: "extensions/lazypi/deep/nested/workspace-view.ts", oldText: "a", newText: "b" } }] } },
			{ type: "message", message: { role: "toolResult", toolCallId: "t1", toolName: "read", content: [{ type: "text", text: "code ".repeat(900) }] } },
			{ type: "message", message: { role: "toolResult", toolCallId: "t2", toolName: "edit", content: [{ type: "text", text: "edited" }] } },
		],
		checkpoints: [],
	});

	const root = renderFrame({ snapshot: snap, startX: 1, startY: 1 });
	assertExactFrame(root.lines, 82, 18, "root");
	for (const s of ["Free Context", "Window (f)", "Tool Calls/"]) assert.ok(root.plain.includes(s));
	assert.match(root.plain, /[█▏░]/);
	assert.ok(root.hitRegions.some((h) => h.action.type === "toggle_context_window_mode"));
	assert.ok(root.hitRegions.some((h) => h.action.type === "select_context_tile"));

	const drilled = renderFrame({ snapshot: snap, drillPath: ["tool-calls"], selectedIndex: 1, height: 14 });
	assertExactFrame(drilled.lines, 82, 14, "drilled");
	assert.equal(drilled.activeItems[0]!.id, PARENT_DIR_ITEM_ID);
	for (const s of ["‹ Context › Tool Calls", "/..", "read"]) assert.ok(drilled.plain.includes(s));
	assert.equal(drilled.plain.includes("Files in Context"), false);
	assert.equal(drilled.activeItems.some((i) => i.id.startsWith(CONTEXT_FILE_ITEM_PREFIX)), false);
	assert.ok(drilled.hitRegions.some((h) => h.action.type === "context_zoom_out"));
	const resolved = resolveDrilledItems(snap, ["system"], true);
	assert.deepEqual(resolved.breadcrumbs, ["System Prompt"]);
	assert.ok(resolved.items.some((i) => i.label === "AGENTS.md"));

	const active = buildContextActiveItems(snap, [], true);
	assert.ok(active.fileStartIdx > 0 && active.activeItems[active.fileStartIdx]!.id.startsWith(CONTEXT_FILE_ITEM_PREFIX));
	for (const width of [48, 82, 110]) {
		const res = renderFrame({ snapshot: snap, selectedIndex: active.fileStartIdx, isFocused: false, width, height: 16 });
		assertExactFrame(res.lines, width, 16, `files w=${width}`);
		assert.equal(res.plain.includes("▌"), false);
		const hdr = res.plainLines.findIndex((l) => l.includes("Files in Context"));
		assert.ok(hdr > 0 && res.plainLines[hdr - 1]!.trim() === "");
		assert.ok(res.plain.includes("workspace-view.ts"));
		if (width >= 82) assert.ok(res.plain.includes("read·edit ×2") && res.plain.includes("/repo/lazypi/extensions/lazypi/deep/nested/workspace-view.ts"));
		assert.ok(res.hitRegions.some((h) => h.action.type === "select_context_tile" && h.action.index === active.fileStartIdx));
	}

	const baseInput = {
		contextUsage: { tokens: 12_000, contextWindow: 100_000, percent: 12 },
		systemPrompt: "You are a helpful coding assistant.",
		contextFiles: [{ path: "/repo/lazypi/README.md", content: "hello ".repeat(120) }],
		checkpoints: [],
	};
	const snapNoQuota = buildContextTreemapSnapshot(baseInput);
	assert.equal(snapNoQuota.quotaSnapshots, undefined);
	assert.equal(renderFrame({ snapshot: snapNoQuota, height: 22 }).plain.includes("Provider Quota"), false);

	const quotaSnapshots = [{
		providerId: "anthropic", label: "Anthropic", state: "live" as const, fetchedAt: Date.now(),
		windows: [{ id: "5h", label: "5h", remainingPercent: 72, resetsAt: Date.now() + 90 * 60_000, severity: "ok" as const }],
	}];
	const snapWithQuota = buildContextTreemapSnapshot({ ...baseInput, quotaSnapshots });
	assert.equal(snapWithQuota.quotaSnapshots?.length, 1);
	const withQuota = renderFrame({ snapshot: snapWithQuota, height: 22 });
	assertExactFrame(withQuota.lines, 82, 22, "quota");
	const qHdr = withQuota.plainLines.findIndex((l) => l.includes("Provider Quota"));
	assert.ok(qHdr > 0 && withQuota.plainLines[qHdr - 1]!.trim() === "");
	assert.ok(withQuota.plain.includes("Anthropic") && withQuota.plain.includes("72%"));

	const drillTarget = snapWithQuota.categories.find((c) => c.children && c.children.length > 0)!;
	assert.equal(renderFrame({ snapshot: snapWithQuota, drillPath: [drillTarget.id], height: 16 }).plain.includes("Provider Quota"), false);

	const emptyPlain = renderFrame({
		snapshot: buildContextTreemapSnapshot({ checkpoints: [], branchEntries: [], contextUsage: { tokens: 0, contextWindow: 200_000, percent: 0 }, quotaSnapshots }),
		height: 14,
	}).plain;
	for (const s of ["No context usage recorded yet", "Provider Quota", "Anthropic", "72%"]) assert.ok(emptyPlain.includes(s));

	const activeCount = buildContextActiveItems(snapWithQuota, [], true).activeItems.length;
	const shortBottom = renderFrame({ snapshot: snapWithQuota, selectedIndex: activeCount - 1, height: 12 }).plain;
	for (const s of ["Provider Quota", "Anthropic", "72%"]) assert.ok(shortBottom.includes(s));
});
