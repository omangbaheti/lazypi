import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
	CURRENT_SESSION_VERSION,
	SessionManager,
	type AgentSession,
	type AgentSessionEvent,
	type ExtensionContext,
	type FileEntry,
} from "@earendil-works/pi-coding-agent";
import {
	BtwEphemeralSessionManager,
	buildEphemeralForkEntries,
} from "../extensions/lazypi/btw-session.ts";
import { buildBtwContextSnapshot } from "../extensions/lazypi/btw-overlay.ts";

function makeModel(id = "claude-sonnet-4-6", provider = "anthropic") {
	return {
		id,
		name: id,
		api: "anthropic-messages",
		provider,
		baseUrl: "https://api.anthropic.com",
		reasoning: true,
		input: ["text"],
		cost: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 },
		contextWindow: 200_000,
		maxTokens: 8192,
	};
}

function makeParentSessionManager(cwd = "/tmp/lazypi-btw-test") {
	const entries: FileEntry[] = [
		{
			type: "session",
			version: CURRENT_SESSION_VERSION,
			id: "parent-session-1",
			timestamp: "2026-12-29T10:00:00.000Z",
			cwd,
		},
		{
			type: "message",
			id: "m1",
			parentId: null,
			timestamp: "2026-12-29T10:00:01.000Z",
			message: {
				role: "user",
				content: "We are refactoring workspace-view.ts",
				timestamp: 1000,
			},
		},
		{
			type: "message",
			id: "m2",
			parentId: "m1",
			timestamp: "2026-12-29T10:00:02.000Z",
			message: {
				role: "assistant",
				content: [{ type: "text", text: "Got it, let's inspect workspace-view.ts." }],
				api: "anthropic-messages",
				provider: "anthropic",
				model: "claude-sonnet-4-6",
				usage: {
					input: 20,
					output: 12,
					cacheRead: 0,
					cacheWrite: 0,
					totalTokens: 32,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
				},
				stopReason: "stop",
				timestamp: 2000,
			},
		},
	];
	return SessionManager.inMemory(cwd, undefined, entries);
}

test("buildEphemeralForkEntries forks parent branch in memory without mutating parent", () => {
	const parent = makeParentSessionManager("/tmp/repo-a");
	const parentEntriesBefore = parent.getEntries().length;
	const { header, entries } = buildEphemeralForkEntries(parent, "/tmp/repo-a", "btw-fork-1");

	assert.equal(header.id, "btw-fork-1");
	assert.equal(header.cwd, "/tmp/repo-a");
	assert.equal(entries.length, 3); // header + 2 branch messages

	const ephemeral = SessionManager.inMemory("/tmp/repo-a", undefined, entries);
	assert.equal(ephemeral.getSessionId(), "btw-fork-1");
	assert.equal(ephemeral.getSessionFile(), undefined, "ephemeral fork must never persist to disk");
	assert.equal(ephemeral.buildSessionContext().messages.length, 2);

	// Append a side-question turn to ephemeral session — parent must remain completely untouched
	ephemeral.appendMessage({
		role: "user",
		content: "Side question in ephemeral fork",
		timestamp: 3000,
	});
	assert.equal(ephemeral.buildSessionContext().messages.length, 3);
	assert.equal(parent.getEntries().length, parentEntriesBefore);
	assert.equal(parent.buildSessionContext().messages.length, 2);
});

test("BtwEphemeralSessionManager forks into an ephemeral AgentSession, streams deltas/status, handles abort & multi-turn reuse, and persists fork on promote", async () => {
	const parent = makeParentSessionManager(process.cwd());
	const model = makeModel();
	let createCalls = 0;
	let disposedCount = 0;
	let abortCount = 0;
	let capturedTools: string[] | undefined;
	let capturedSm: SessionManager | undefined;
	const promptedQuestions: string[] = [];

	const manager = new BtwEphemeralSessionManager({
		getThinkingLevel: () => "low",
		createSessionFn: (async (opts) => {
			createCalls++;
			capturedTools = opts?.tools;
			capturedSm = opts?.sessionManager;
			const listeners = new Set<(ev: AgentSessionEvent) => void>();

			const fakeSession = {
				sessionManager: opts!.sessionManager!,
				model: opts?.model,
				setModel: async (m: unknown) => {
					fakeSession.model = m as never;
				},
				subscribe: (fn: (ev: AgentSessionEvent) => void) => {
					listeners.add(fn);
					return () => listeners.delete(fn);
				},
				prompt: async (text: string) => {
					promptedQuestions.push(text);
					opts!.sessionManager!.appendMessage({
						role: "user",
						content: text,
						timestamp: Date.now(),
					});
					const emit = (ev: AgentSessionEvent) => {
						for (const l of listeners) l(ev);
					};
					emit({
						type: "tool_execution_start",
						toolCallId: "tc-1",
						toolName: "read",
						args: { path: "workspace-view.ts" },
					} as AgentSessionEvent);
					emit({
						type: "tool_execution_end",
						toolCallId: "tc-1",
						toolName: "read",
						result: { content: [], details: {} },
						isError: false,
					} as AgentSessionEvent);
					const reply = `Answer to: ${text}`;
					emit({
						type: "message_update",
						message: { role: "assistant", content: [] } as never,
						assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "Answer to: ", partial: {} as never },
					} as AgentSessionEvent);
					emit({
						type: "message_update",
						message: { role: "assistant", content: [] } as never,
						assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: text, partial: {} as never },
					} as AgentSessionEvent);
					const assistantMsg = {
						role: "assistant" as const,
						content: [{ type: "text" as const, text: reply }],
						api: model.api,
						provider: model.provider,
						model: model.id,
						usage: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, totalTokens: 15, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
						stopReason: "stop" as const,
						timestamp: Date.now(),
					};
					opts!.sessionManager!.appendMessage(assistantMsg);
					emit({
						type: "message_end",
						message: assistantMsg,
					} as AgentSessionEvent);
				},
				abort: async () => {
					abortCount++;
				},
				dispose: () => {
					disposedCount++;
				},
			} as unknown as AgentSession;

			return { session: fakeSession, extensionsResult: {} as never };
		}) as never,
	});

	const fakeCtx = {
		cwd: process.cwd(),
		model,
		sessionManager: parent,
		modelRegistry: { runtime: {} },
		getSystemPrompt: () => "Host system prompt",
	} as unknown as ExtensionContext;

	const deltas1: string[] = [];
	const statuses: Array<string | undefined> = [];
	const ac1 = new AbortController();
	const ans1 = await manager.ask(fakeCtx, {
		question: "Where is Ctrl+C handled?",
		contextSnapshot: buildBtwContextSnapshot({ sessionId: "parent-session-1" }),
		history: [],
		signal: ac1.signal,
		onDelta: (d) => deltas1.push(d),
		onStatus: (s) => statuses.push(s),
	});

	assert.equal(createCalls, 1);
	assert.deepEqual(capturedTools, ["read", "grep", "find", "ls"]);
	assert.equal(capturedSm?.getSessionFile(), undefined);
	assert.equal(ans1, "Answer to: Where is Ctrl+C handled?");
	assert.equal(deltas1.join(""), "Answer to: Where is Ctrl+C handled?");
	assert.ok(statuses.includes("Inspecting (read)..."), "tool status should be surfaced");
	assert.equal(parent.getEntries().length, 2, "parent session must remain unmutated");

	// Second turn should reuse the SAME forked ephemeral AgentSession
	const deltas2: string[] = [];
	const ans2 = await manager.ask(fakeCtx, {
		question: "And what about Esc?",
		contextSnapshot: buildBtwContextSnapshot({ sessionId: "parent-session-1" }),
		history: [],
		signal: new AbortController().signal,
		onDelta: (d) => deltas2.push(d),
	});
	assert.equal(createCalls, 1, "follow-up turn must reuse active ephemeral session");
	assert.equal(ans2, "Answer to: And what about Esc?");
	assert.deepEqual(promptedQuestions, ["Where is Ctrl+C handled?", "And what about Esc?"]);

	// Persist promoted fork to temp directory and verify SessionManager.open reads it cleanly
	const tmpDir = mkdtempSync(join(tmpdir(), "lazypi-btw-fork-"));
	try {
		const persisted = manager.persistForkedSession(tmpDir, "BTW: Ctrl+C check");
		assert.ok(persisted, "persistForkedSession should write a real session file");
		const opened = SessionManager.open(persisted.sessionFile, tmpDir);
		assert.equal(opened.getSessionName(), "BTW: Ctrl+C check");
		// 2 parent messages + 2 btw Q&A pairs (4 messages) = 6 messages
		assert.equal(opened.buildSessionContext().messages.length, 6);
	} finally {
		rmSync(tmpDir, { recursive: true, force: true });
	}

	// Reset disposes ephemeral session cleanly
	manager.reset();
	assert.equal(disposedCount, 1);
	assert.equal(manager.hasActiveSession(), false);
	assert.equal(abortCount, 0);
});

test("BtwEphemeralSessionManager falls back to ctx.modelRegistry.streamSimple with real forked context and surfaces errors", async () => {
	const parent = makeParentSessionManager(process.cwd());
	const model = makeModel();
	const capturedContexts: Array<{ systemPrompt?: string; messages: unknown[] }> = [];

	const fakeCtx = {
		cwd: process.cwd(),
		model,
		sessionManager: parent,
		getSystemPrompt: () => "Main system prompt",
		modelRegistry: {
			// No runtime property -> triggers streamSimple fallback
			streamSimple: (_m: unknown, context: { systemPrompt?: string; messages: unknown[] }) => {
				capturedContexts.push(context);
				return (async function* () {
					yield { type: "text_delta", delta: "Streamed " };
					yield { type: "text_delta", delta: "via ModelRegistry" };
				})();
			},
		},
	} as unknown as ExtensionContext;

	const manager = new BtwEphemeralSessionManager();
	const deltas: string[] = [];
	const answer = await manager.ask(fakeCtx, {
		question: "What file were we refactoring?",
		contextSnapshot: buildBtwContextSnapshot({ sessionId: "parent-session-1" }),
		history: [],
		signal: new AbortController().signal,
		onDelta: (d) => deltas.push(d),
	});

	assert.equal(answer, "Streamed via ModelRegistry");
	assert.equal(deltas.join(""), "Streamed via ModelRegistry");
	assert.equal(capturedContexts.length, 1);
	// Forked parent messages (2) + new user question (1) = 3 messages
	assert.equal(capturedContexts[0]!.messages.length, 3);
	assert.ok(capturedContexts[0]!.systemPrompt?.includes("Main system prompt"));
	assert.equal(parent.getEntries().length, 2, "parent session remains untouched");

	// Follow-up turn includes previous ephemeral turn (3 + 1 assistant + 1 new user = 5 messages)
	await manager.ask(fakeCtx, {
		question: "Follow-up?",
		contextSnapshot: buildBtwContextSnapshot({ sessionId: "parent-session-1" }),
		history: [],
		signal: new AbortController().signal,
		onDelta: () => {},
	});
	assert.equal(capturedContexts[1]!.messages.length, 5);

	// Provider error is surfaced rather than swallowed into an offline stub
	const errorCtx = {
		...fakeCtx,
		modelRegistry: {
			streamSimple: () =>
				(async function* () {
					yield { type: "error", error: { errorMessage: "Rate limit exceeded" } };
				})(),
		},
	} as unknown as ExtensionContext;

	await assert.rejects(
		() =>
			manager.ask(errorCtx, {
				question: "Trigger error",
				contextSnapshot: buildBtwContextSnapshot({ sessionId: "parent-session-1" }),
				history: [],
				signal: new AbortController().signal,
				onDelta: () => {},
			}),
		/Rate limit exceeded/,
	);
});

test("buildEphemeralForkEntries sanitizes dangling in-flight toolCall blocks without breaking parentId chain", () => {
	const cwd = "/tmp/repo-mid-turn";
	const entries: FileEntry[] = [
		{
			type: "session",
			version: CURRENT_SESSION_VERSION,
			id: "parent-mid-turn",
			timestamp: "2026-12-29T10:00:00.000Z",
			cwd,
		},
		{
			type: "message",
			id: "u1",
			parentId: null,
			timestamp: "2026-12-29T10:00:01.000Z",
			message: { role: "user", content: "Run build", timestamp: 1000 },
		},
		{
			type: "message",
			id: "a1",
			parentId: "u1",
			timestamp: "2026-12-29T10:00:02.000Z",
			message: {
				role: "assistant",
				content: [
					{ type: "text", text: "Let me check..." },
					{ type: "toolCall", id: "orphan-tc-1", name: "bash", arguments: { command: "npm test" } },
				],
				api: "anthropic-messages",
				provider: "anthropic",
				model: "claude-sonnet-4-6",
				usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
				stopReason: "toolUse",
				timestamp: 2000,
			},
		},
	];
	const parent = SessionManager.inMemory(cwd, undefined, entries);
	const forked = buildEphemeralForkEntries(parent, cwd, "btw-clean-fork");
	const sm = SessionManager.inMemory(cwd, undefined, forked.entries);
	const msgs = sm.buildSessionContext().messages;
	assert.equal(msgs.length, 2);
	const assistant = msgs[1] as { content: Array<{ type: string }> };
	assert.equal(assistant.content.some((b) => b.type === "toolCall"), false, "dangling toolCall must be stripped");
	assert.equal(assistant.content.some((b) => b.type === "text"), true, "text block should be preserved");
});

test("BtwEphemeralSessionManager routes bridged antigravity models with cacheRetention=none, context injection, and thinking_delta", async () => {
	const parent = makeParentSessionManager(process.cwd());
	const agyModel = {
		...makeModel("gemini-4-neon", "antigravity"),
		api: "agy-bridge",
		baseUrl: "agy-bridge://antigravity",
	};
	let capturedOpts: Record<string, unknown> | undefined;
	let capturedSystemPrompt = "";
	const thinkingChunks: string[] = [];
	const phases: Array<string | undefined> = [];

	const fakeCtx = {
		cwd: process.cwd(),
		model: agyModel,
		sessionManager: parent,
		getSystemPrompt: () => "Host prompt",
		modelRegistry: {
			runtime: {}, // Even when host runtime exists, bridged provider must use isolated ephemeral streamSimple
			streamSimple: (_m: unknown, ctxArg: { systemPrompt?: string }, opts: Record<string, unknown>) => {
				capturedSystemPrompt = ctxArg.systemPrompt ?? "";
				capturedOpts = opts;
				return (async function* () {
					yield { type: "thinking_delta", delta: "Analyzing context..." };
					yield { type: "text_delta", delta: "Concise answer" };
				})();
			},
		},
	} as unknown as ExtensionContext;

	const manager = new BtwEphemeralSessionManager();
	const ans = await manager.ask(fakeCtx, {
		question: "What are we refactoring?",
		contextSnapshot: buildBtwContextSnapshot({
			sessionId: "parent-session-1",
			messages: [{ role: "user", content: "We are refactoring workspace-view.ts" }],
		}),
		history: [],
		signal: new AbortController().signal,
		onDelta: () => {},
		onThinking: (d) => thinkingChunks.push(d),
		onPhase: (p) => phases.push(p),
	});

	assert.equal(ans, "Concise answer");
	assert.equal(capturedOpts?.cacheRetention, "none", "bridged provider must receive cacheRetention=none");
	assert.match(capturedSystemPrompt, /workspace-view\.ts/, "context snapshot must be injected into systemPrompt");
	assert.deepEqual(thinkingChunks, ["Analyzing context..."]);
	assert.ok(phases.includes("thinking") && phases.includes("text"));
});
