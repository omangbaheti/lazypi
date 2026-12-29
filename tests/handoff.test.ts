import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import {
	distillHandoffContext,
	formatHandoffSeedPrompt,
	HANDOFF_CUSTOM_ENTRY_TYPE,
	parseHandoffTrigger,
	searchHandoffSuggestions,
	spawnHandoffSibling,
} from "../extensions/lazypi/handoff.ts";
import type { Checkpoint } from "../extensions/lazypi/types.ts";

function makeTempDir(prefix = "lazypi-handoff-"): string {
	return mkdtempSync(join(tmpdir(), prefix));
}

function makeCheckpoint(overrides: Partial<Checkpoint> & { id: string; index: number }): Checkpoint {
	return {
		title: `Checkpoint ${overrides.id}`,
		explicitTitle: false,
		pinned: false,
		streaming: false,
		createdAt: Date.now(),
		userPrompt: `Prompt for ${overrides.id}`,
		assistantText: `Completed work for ${overrides.id}`,
		thinkingText: "",
		tools: [],
		diffs: [],
		...overrides,
	};
}

function writeSampleSessionJsonl(dir: string, options?: { bom?: boolean; parentSession?: string }): string {
	const file = join(dir, "source-session.jsonl");
	const header: Record<string, unknown> = {
		type: "session",
		version: 3,
		id: "sess-src-1",
		timestamp: "2026-12-29T00:00:00.000Z",
		cwd: "/work/app",
	};
	if (options?.parentSession) {
		header.parentSession = options.parentSession;
	}
	const lines = [
		header,
		{ type: "session_info", id: "e0", parentId: null, timestamp: "2026-12-29T00:00:01.000Z", name: "Auth Refactor" },
		{
			type: "message",
			id: "e1",
			parentId: "e0",
			message: { role: "user", content: "Refactor JWT verification middleware" },
		},
		{
			type: "message",
			id: "e2",
			parentId: "e1",
			message: {
				role: "assistant",
				content: [
					{ type: "text", text: "Updated src/auth/jwt.ts to validate issuer and audience." },
					{ type: "toolCall", name: "edit", arguments: { path: "src/auth/jwt.ts" } },
				],
			},
		},
		{
			type: "message",
			id: "e3",
			parentId: "e2",
			message: { role: "user", content: "Add refresh token rotation" },
		},
		{
			type: "message",
			id: "e4",
			parentId: "e3",
			message: {
				role: "assistant",
				content: [
					{ type: "text", text: "Implemented rotation in src/auth/refresh.ts." },
					{ type: "toolCall", name: "write", arguments: { path: "src/auth/refresh.ts" } },
				],
			},
		},
		{
			type: "message",
			id: "e5",
			parentId: "e4",
			message: {
				role: "toolResult",
				toolName: "bash",
				isError: true,
				content: "\x1b[31mFAIL\x1b[0m tests/refresh.test.ts: expired token test failed",
			},
		},
		{
			type: "message",
			id: "e6",
			parentId: "e5",
			message: { role: "user", content: "Post-c02 unrelated work" },
		},
		{
			type: "message",
			id: "e7",
			parentId: "e6",
			message: {
				role: "assistant",
				content: [{ type: "text", text: "Touched src/billing/invoice.ts in later checkpoint." }],
			},
		},
	];
	const payload = `${lines.map((l) => JSON.stringify(l)).join("\n")}\n`;
	writeFileSync(file, options?.bom ? `\uFEFF${payload}` : payload, "utf-8");
	return file;
}

test("parseHandoffTrigger parses @handoff, @handoff:<checkpointId>, /handoff, /handoff @c02, and trailing bare colon", () => {
	const r1 = parseHandoffTrigger("@handoff continue fixing refresh tests");
	assert.equal(r1.matched, true);
	assert.equal(r1.mode, "at");
	assert.equal(r1.checkpointId, undefined);
	assert.equal(r1.goalText, "continue fixing refresh tests");
	assert.equal(r1.cleanedPrompt, "continue fixing refresh tests");

	const r2 = parseHandoffTrigger("Please @handoff:C03 focus on edge cases");
	assert.equal(r2.matched, true);
	assert.equal(r2.mode, "at");
	assert.equal(r2.checkpointId, "c03");
	assert.equal(r2.goalText, "Please focus on edge cases");

	const r3 = parseHandoffTrigger("/handoff c02 implement rate limiting");
	assert.equal(r3.matched, true);
	assert.equal(r3.mode, "slash");
	assert.equal(r3.checkpointId, "c02");
	assert.equal(r3.goalText, "implement rate limiting");

	const r3b = parseHandoffTrigger("/handoff @c02 implement rate limiting");
	assert.equal(r3b.matched, true);
	assert.equal(r3b.mode, "slash");
	assert.equal(r3b.checkpointId, "c02");
	assert.equal(r3b.goalText, "implement rate limiting");

	const r4 = parseHandoffTrigger("/handoff write docs for API");
	assert.equal(r4.matched, true);
	assert.equal(r4.mode, "slash");
	assert.equal(r4.checkpointId, undefined);
	assert.equal(r4.goalText, "write docs for API");

	const bareColon = parseHandoffTrigger("@handoff: fix bug");
	assert.equal(bareColon.matched, true);
	assert.equal(bareColon.checkpointId, undefined);
	assert.equal(bareColon.goalText, "fix bug");
	assert.equal(bareColon.cleanedPrompt, "fix bug");
});

test("parseHandoffTrigger rejects emails, URLs, inline code, nested fences, XML blocks, and preserves multiline indentation", () => {
	assert.equal(parseHandoffTrigger("Contact foo@handoff.com for details").matched, false);
	assert.equal(parseHandoffTrigger("Visit @handoff.io for docs").matched, false);
	assert.equal(parseHandoffTrigger("See https://example.com/@handoff for info").matched, false);
	assert.equal(parseHandoffTrigger("Use `@handoff:c01` in your prompt").matched, false);
	assert.equal(parseHandoffTrigger("Use ``@handoff:c01`` in double backticks").matched, false);

	const nestedFence = parseHandoffTrigger(
		"````md\n```\n@handoff:c01 inside nested fence\n```\n````\nNormal text.",
	);
	assert.equal(nestedFence.matched, false);

	const xmlBlocks = parseHandoffTrigger(
		"<handoff_context>@handoff:c01</handoff_context>\n<thread_ref>@handoff</thread_ref>\n<skill>@handoff:c02</skill>",
	);
	assert.equal(xmlBlocks.matched, false);

	const afterFence = parseHandoffTrigger("```ts\n// @handoff:c01\n```\nNow @handoff:c02 real goal");
	assert.equal(afterFence.matched, true);
	assert.equal(afterFence.checkpointId, "c02");
	assert.ok(afterFence.goalText.includes("real goal"));

	// Multiline indentation preservation
	const multiline = "Fix this code:\n  function foo() {\n    return 1;\n  }\n@handoff:c01 please refactor";
	const res = parseHandoffTrigger(multiline);
	assert.equal(res.matched, true);
	assert.equal(res.checkpointId, "c01");
	assert.ok(res.cleanedPrompt.includes("  function foo() {\n    return 1;\n  }"));
	assert.ok(res.cleanedPrompt.endsWith("please refactor"));
});

test("searchHandoffSuggestions avoids spam and orders checkpoints newest-first", () => {
	const checkpoints = [
		makeCheckpoint({ id: "c01", index: 1, title: "JWT middleware refactor" }),
		makeCheckpoint({ id: "c02", index: 2, title: "Refresh token rotation" }),
		makeCheckpoint({ id: "c03", index: 3, title: "Rate limiter" }),
	];

	// Non-spam: empty or unrelated single letters must NOT match
	assert.equal(searchHandoffSuggestions("", checkpoints).length, 0);
	assert.equal(searchHandoffSuggestions("@", checkpoints).length, 0);
	assert.equal(searchHandoffSuggestions("@a", checkpoints).length, 0);
	assert.equal(searchHandoffSuggestions("@f", checkpoints).length, 0);
	assert.equal(searchHandoffSuggestions("@o", checkpoints).length, 0);
	assert.equal(searchHandoffSuggestions("@n", checkpoints).length, 0);
	assert.equal(searchHandoffSuggestions("@unrelated", checkpoints).length, 0);

	// Real prefix match: newest-first ordering after @handoff
	const s1 = searchHandoffSuggestions("@han", checkpoints);
	assert.equal(s1[0]?.value, "@handoff");
	assert.deepEqual(
		s1.slice(1).map((s) => s.value),
		["@handoff:c03", "@handoff:c02", "@handoff:c01"],
	);

	const s2 = searchHandoffSuggestions("@handoff:c02", checkpoints);
	assert.equal(s2.length, 1);
	assert.equal(s2[0]?.value, "@handoff:c02");
	assert.equal(s2[0]?.kind, "checkpoint");
});

test("distillHandoffContext maps real FileDiffRecord/ToolCallRecord fields, deduplicates errors, and strips ANSI", async () => {
	const dir = makeTempDir();
	try {
		const sessionFile = writeSampleSessionJsonl(dir, { bom: true });
		const checkpoints: Checkpoint[] = [
			makeCheckpoint({
				id: "c01",
				index: 1,
				title: "Refactor JWT middleware",
				tailEntryId: "e2",
				userPrompt: "Refactor JWT verification middleware",
				assistantText: "Updated src/auth/jwt.ts",
				diffs: [{ path: "src/auth/jwt.ts", status: "M", added: 24, removed: 8, lines: [] }],
			}),
			makeCheckpoint({
				id: "c02",
				index: 2,
				title: "Add refresh token rotation",
				// Intentionally omit tailEntryId to test live checkpoint fallback via resolveCheckpointForkEntryId
				userPrompt: "Add refresh token rotation",
				assistantText: "Implemented rotation in src/auth/refresh.ts",
				diffs: [{ path: "src/auth/refresh.ts", status: "A", added: 50, removed: 0, lines: [] }],
				tools: [
					{
						id: "t1",
						name: "bash",
						target: "npm test",
						status: "error",
						summary: "npm test failed",
						output: "\x1b[31mAssertionError: token expired\x1b[0m",
						startedAt: 1,
						expanded: false,
					},
					{
						id: "t2",
						name: "bash",
						target: "npm test",
						status: "error",
						summary: "npm test failed",
						output: "AssertionError: token expired",
						startedAt: 2,
						expanded: false,
					},
				],
			}),
			makeCheckpoint({
				id: "c03",
				index: 3,
				title: "Billing invoice changes",
				tailEntryId: "e7",
				userPrompt: "Post-c02 unrelated work",
				assistantText: "Touched src/billing/invoice.ts",
				diffs: [{ path: "src/billing/invoice.ts", status: "M", added: 10, removed: 2, lines: [] }],
			}),
		];

		const distilled = await distillHandoffContext({
			sessionFile,
			sessionId: "sess-src-1",
			threadName: "Auth Refactor",
			cwd: "/work/app",
			gitBranch: "feat/auth",
			checkpoints,
			checkpointId: "c02",
			userGoal: "Fix expired token test",
		});

		assert.equal(distilled.sourceCheckpointId, "c02");
		assert.equal(distilled.usedCustomSummarizer, false);

		const jwtFile = distilled.touchedFiles.find((f) => f.path === "src/auth/jwt.ts");
		assert.ok(jwtFile);
		assert.equal(jwtFile.additions, 24);
		assert.equal(jwtFile.deletions, 8);

		const refreshFile = distilled.touchedFiles.find((f) => f.path === "src/auth/refresh.ts");
		assert.ok(refreshFile);
		assert.equal(refreshFile.additions, 50);
		assert.equal(refreshFile.deletions, 0);

		assert.ok(!distilled.touchedFiles.some((f) => f.path === "src/billing/invoice.ts"));

		// ToolCallRecord error extracted, ANSI stripped, and duplicate collapsed
		const toolErrors = distilled.openIssues.filter((i) => i.includes("AssertionError: token expired"));
		assert.equal(toolErrors.length, 1);
		assert.ok(!toolErrors[0]!.includes("\x1b["));

		// JSONL toolResult error also extracted with ANSI stripped
		const jsonlErr = distilled.openIssues.find((i) => i.includes("expired token test failed"));
		assert.ok(jsonlErr);
		assert.ok(!jsonlErr.includes("\x1b["));

		assert.ok(!distilled.summary.includes("src/billing/invoice.ts"));
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("distillHandoffContext slices JSONL-only by c02, handles branched JSONL & bashExecution, and rejects nonexistent checkpointId", async () => {
	const dir = makeTempDir();
	try {
		// 1. JSONL-only c02 slicing (no checkpoints array passed)
		const sessionFile = writeSampleSessionJsonl(dir);
		const jsonlOnly = await distillHandoffContext({
			sessionFile,
			sessionId: "sess-src-1",
			threadName: "Auth Refactor",
			cwd: "/work/app",
			checkpointId: "c02",
			userGoal: "Continue from c02",
		});
		assert.equal(jsonlOnly.sourceCheckpointId, "c02");
		assert.ok(jsonlOnly.touchedFiles.some((f) => f.path === "src/auth/refresh.ts"));
		assert.ok(!jsonlOnly.summary.includes("src/billing/invoice.ts"));

		// 2. Nonexistent checkpointId throws instead of silently stamping bogus ID
		await assert.rejects(
			() =>
				distillHandoffContext({
					sessionFile,
					sessionId: "sess-src-1",
					threadName: "Auth Refactor",
					cwd: "/work/app",
					checkpointId: "c99",
					userGoal: "Should fail",
				}),
			/not found/i,
		);

		// 3. Branched JSONL: abandoned branch entries must not leak; bashExecution errors captured
		const branchedFile = join(dir, "branched.jsonl");
		const branchedLines = [
			{ type: "session", version: 3, id: "sess-br", timestamp: "2026-12-29T00:00:00.000Z", cwd: "/work/br" },
			{ type: "message", id: "b1", parentId: null, message: { role: "user", content: "Initial prompt" } },
			// Abandoned branch
			{
				type: "message",
				id: "b2-abandoned",
				parentId: "b1",
				message: {
					role: "assistant",
					content: [
						{ type: "text", text: "Abandoned secret work" },
						{ type: "toolCall", name: "write", arguments: { path: "src/abandoned.ts" } },
					],
				},
			},
			// Active branch forked from b1
			{
				type: "message",
				id: "b2-active",
				parentId: "b1",
				message: {
					role: "assistant",
					content: [
						{ type: "text", text: "Active branch work" },
						{ type: "toolCall", name: "edit_file", arguments: { path: "src/active.ts" } },
					],
				},
			},
			{
				type: "message",
				id: "b3-bash",
				parentId: "b2-active",
				message: {
					role: "bashExecution",
					command: "npm run typecheck",
					exitCode: 2,
					output: "\x1b[31mTS2322 type mismatch\x1b[0m",
				},
			},
		];
		writeFileSync(branchedFile, `${branchedLines.map((l) => JSON.stringify(l)).join("\n")}\n`, "utf-8");

		const branched = await distillHandoffContext({
			sessionFile: branchedFile,
			sessionId: "sess-br",
			threadName: "Branched Thread",
			cwd: "/work/br",
			userGoal: "Fix type error",
		});
		assert.ok(branched.touchedFiles.some((f) => f.path === "src/active.ts"));
		assert.ok(!branched.touchedFiles.some((f) => f.path === "src/abandoned.ts"));
		assert.ok(!branched.summary.includes("Abandoned secret work"));
		assert.ok(branched.openIssues.some((i) => i.includes("npm run typecheck") && i.includes("TS2322 type mismatch")));
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("distillHandoffContext prioritizes Header+Next Goal+Last State+Open Issues and validates maxChars", async () => {
	const checkpoints = Array.from({ length: 8 }, (_, idx) =>
		makeCheckpoint({
			id: `c${String(idx + 1).padStart(2, "0")}`,
			index: idx + 1,
			title: `Step ${idx + 1} ${"x".repeat(100)}`,
			userPrompt: `Prompt ${idx + 1} ${"y".repeat(100)}`,
			assistantText: idx === 7 ? "Final important last state" : `Intermediate ${idx}`,
		}),
	);

	// Tight budget should drop low-priority User History / Key Decisions while keeping Next Goal & Last State
	const prioritized = await distillHandoffContext({
		sessionId: "sess-prio",
		threadName: "Prio Thread",
		cwd: "/work/prio",
		checkpoints,
		maxChars: 350,
		userGoal: "CRITICAL_NEXT_GOAL",
	});
	assert.ok(prioritized.summary.length <= 350);
	assert.equal(prioritized.truncated, true);
	assert.ok(prioritized.summary.includes("CRITICAL_NEXT_GOAL"));
	assert.ok(prioritized.summary.includes("Final important last state"));

	// Explicit small cap respected (not forced to 120)
	const tiny = await distillHandoffContext({
		sessionId: "sess-tiny",
		threadName: "Tiny",
		cwd: "/work",
		checkpoints: checkpoints.slice(0, 1),
		maxChars: 50,
		userGoal: "Go",
	});
	assert.ok(tiny.summary.length <= 50);
	assert.equal(tiny.truncated, true);

	// NaN / non-positive maxChars falls back safely instead of returning empty string
	const nanCap = await distillHandoffContext({
		sessionId: "sess-nan",
		threadName: "NaN Cap",
		cwd: "/work",
		checkpoints: checkpoints.slice(0, 1),
		maxChars: Number.NaN,
		userGoal: "Still works",
	});
	assert.ok(nanCap.summary.includes("Still works"));

	// Custom summarizeFn + fallback
	const custom = await distillHandoffContext({
		sessionId: "sess-custom",
		threadName: "Custom Thread",
		cwd: "/work/custom",
		checkpoints: checkpoints.slice(0, 2),
		userGoal: "Ship it",
		summarizeFn: async (_raw, goal) => `Concise LLM summary for goal: ${goal}`,
	});
	assert.equal(custom.usedCustomSummarizer, true);
	assert.equal(custom.summary, "Concise LLM summary for goal: Ship it");

	const fallback = await distillHandoffContext({
		sessionId: "sess-fallback",
		threadName: "Fallback Thread",
		cwd: "/work/fallback",
		checkpoints: checkpoints.slice(0, 2),
		userGoal: "Recover cleanly",
		summarizeFn: async () => {
			throw new Error("LLM unavailable");
		},
	});
	assert.equal(fallback.usedCustomSummarizer, false);
	assert.ok(fallback.summary.includes("Recover cleanly"));
});

test("formatHandoffSeedPrompt escapes </handoff_context> and strips control chars in attributes", async () => {
	const distilled = await distillHandoffContext({
		sessionId: "sess-xml",
		threadName: 'Line1\nLine2 "quoted"',
		cwd: "/work/app",
		userGoal: "Continue safely",
		summarizeFn: () => "Summary containing </handoff_context> breakout attempt",
	});
	const seed = formatHandoffSeedPrompt(distilled);
	assert.ok(seed.includes('source_thread="Line1 Line2 &quot;quoted&quot;"'));
	// Only one real closing </handoff_context> tag should exist
	const closeMatches = seed.match(/<\/handoff_context>/gi) ?? [];
	assert.equal(closeMatches.length, 1);
	assert.ok(seed.includes("&lt;/handoff_context&gt;"));
});

test("spawnHandoffSibling seeds real Pi LLM context (SessionManager), inherits parentSession, sanitizes name, and handles errors", async () => {
	const dir = makeTempDir();
	try {
		const parentPath = join(dir, "parent-root.jsonl");
		const sourceSessionFile = writeSampleSessionJsonl(dir, { parentSession: parentPath });
		const sessionDir = join(dir, "sessions");
		let capturedSpawn: Record<string, unknown> | null = null;

		const result = await spawnHandoffSibling({
			sessionDir,
			sessionFile: sourceSessionFile,
			sessionId: "sess-src-1",
			threadName: "Auth Refactor",
			siblingName: "\x1b[32mAuth\x1b[0m\nSibling",
			cwd: "/work/app",
			gitBranch: "feat/auth",
			userGoal: "Finish refresh token tests",
			focus: true,
			spawnSession: async (opts) => {
				capturedSpawn = opts as unknown as Record<string, unknown>;
				return { ok: true, tabId: "tab-1", paneId: "pane-1" };
			},
		});

		assert.equal(result.spawned, true);
		assert.equal(result.siblingName, "Auth Sibling");
		assert.ok(capturedSpawn);
		assert.equal(capturedSpawn?.sessionPath, result.siblingSessionFile);

		const rawLines = readFileSync(result.siblingSessionFile, "utf-8")
			.trim()
			.split("\n")
			.map((l) => JSON.parse(l));
		assert.equal(rawLines.length, 4);
		assert.equal(rawLines[0].type, "session");
		assert.equal(rawLines[0].parentSession, parentPath);
		assert.equal(rawLines[1].type, "session_info");
		assert.equal(rawLines[2].type, "custom");
		assert.equal(rawLines[2].customType, HANDOFF_CUSTOM_ENTRY_TYPE);
		assert.equal(rawLines[3].type, "custom_message");
		assert.equal(rawLines[3].parentId, rawLines[2].id);
		assert.equal(rawLines[3].display, true);

		// Verify real Pi SessionManager builds non-empty LLM context with the handoff summary
		const sm = SessionManager.open(result.siblingSessionFile);
		const ctx = sm.buildSessionContext();
		assert.ok(ctx.messages.length >= 1, "expected seeded custom_message in SessionManager context");
		const ctxSerialized = JSON.stringify(ctx.messages);
		assert.ok(ctxSerialized.includes("Finish refresh token tests"));
		assert.ok(ctxSerialized.includes("Auth Refactor"));

		// Verify empty sessionDir throws
		await assert.rejects(
			() =>
				spawnHandoffSibling({
					sessionDir: "   ",
					sessionId: "sess-src-1",
					threadName: "Auth",
					cwd: "/work/app",
				}),
			/sessionDir/i,
		);

		// Verify spawnSession throw path is caught cleanly
		const failedSpawn = await spawnHandoffSibling({
			sessionDir,
			sessionId: "sess-src-1",
			threadName: "Auth",
			cwd: "/work/app",
			userGoal: "Test error path",
			spawnSession: async () => {
				throw new Error("tab creation failed");
			},
		});
		assert.equal(failedSpawn.spawned, false);
		assert.equal(failedSpawn.spawnError, "tab creation failed");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
