import assert from "node:assert/strict";
import test from "node:test";
import {
	CURRENT_SESSION_VERSION,
	SessionManager,
	type AgentSession,
	type AgentSessionEvent,
	type ExtensionContext,
	type FileEntry,
} from "@earendil-works/pi-coding-agent";
import { buildBtwContextSnapshot } from "../extensions/lazypi/btw-overlay.ts";
import { BtwEphemeralSessionManager, buildEphemeralForkEntries } from "../extensions/lazypi/btw-session.ts";
import { withTempDir } from "./test-helpers.ts";

const zeroUsage = {
	input: 10,
	output: 5,
	cacheRead: 0,
	cacheWrite: 0,
	totalTokens: 15,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

const makeModel = (id = "claude-sonnet-4-6", provider = "anthropic", extra: Record<string, unknown> = {}) => ({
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
	...extra,
});

const makeAssistantMsg = (content: Array<Record<string, unknown>>, stopReason: "stop" | "toolUse" = "stop", timestamp = 2000) => ({
	role: "assistant" as const,
	content,
	api: "anthropic-messages",
	provider: "anthropic",
	model: "claude-sonnet-4-6",
	usage: zeroUsage,
	stopReason,
	timestamp,
});

const makeParent = (cwd = "/tmp/lazypi-btw-test", assistantContent: Array<Record<string, unknown>> = [{ type: "text", text: "Got it, let's inspect workspace-view.ts." }], stopReason: "stop" | "toolUse" = "stop") => {
	const entries: FileEntry[] = [
		{ type: "session", version: CURRENT_SESSION_VERSION, id: "parent-session-1", timestamp: "2026-12-29T10:00:00.000Z", cwd },
		{ type: "message", id: "m1", parentId: null, timestamp: "2026-12-29T10:00:01.000Z", message: { role: "user", content: "We are refactoring workspace-view.ts", timestamp: 1000 } },
		{ type: "message", id: "m2", parentId: "m1", timestamp: "2026-12-29T10:00:02.000Z", message: makeAssistantMsg(assistantContent, stopReason) as never },
	];
	return SessionManager.inMemory(cwd, undefined, entries);
};

const askOpts = (question: string, extra: Record<string, unknown> = {}) => ({
	question,
	contextSnapshot: buildBtwContextSnapshot({ sessionId: "parent-session-1", ...(extra.snapshot as object) }),
	history: [],
	signal: new AbortController().signal,
	onDelta: () => {},
	...(extra.opts as object),
});

async function* streamFrom(events: Array<Record<string, unknown>>) {
	for (const ev of events) yield ev;
}

test("buildEphemeralForkEntries forks in memory without mutating parent and strips dangling toolCalls", () => {
	const cases = [
		{
			cwd: "/tmp/repo-a",
			id: "btw-fork-1",
			content: [{ type: "text", text: "ok" }],
			stopReason: "stop" as const,
			check: (parent: SessionManager, sm: SessionManager, before: number, header: { id: string; cwd: string }, entryLen: number) => {
				assert.equal(header.id, "btw-fork-1");
				assert.equal(header.cwd, "/tmp/repo-a");
				assert.equal(entryLen, 3);
				assert.equal(sm.getSessionId(), "btw-fork-1");
				assert.equal(sm.getSessionFile(), undefined, "ephemeral fork must never persist to disk");
				assert.equal(sm.buildSessionContext().messages.length, 2);
				sm.appendMessage({ role: "user", content: "Side question in ephemeral fork", timestamp: 3000 });
				assert.equal(sm.buildSessionContext().messages.length, 3);
				assert.equal(parent.getEntries().length, before);
				assert.equal(parent.buildSessionContext().messages.length, 2);
			},
		},
		{
			cwd: "/tmp/repo-mid-turn",
			id: "btw-clean-fork",
			content: [
				{ type: "text", text: "Let me check..." },
				{ type: "toolCall", id: "orphan-tc-1", name: "bash", arguments: { command: "npm test" } },
			],
			stopReason: "toolUse" as const,
			check: (_parent: SessionManager, sm: SessionManager) => {
				const msgs = sm.buildSessionContext().messages;
				assert.equal(msgs.length, 2);
				const assistant = msgs[1] as { content: Array<{ type: string }> };
				assert.equal(assistant.content.some((b) => b.type === "toolCall"), false, "dangling toolCall must be stripped");
				assert.equal(assistant.content.some((b) => b.type === "text"), true, "text block should be preserved");
			},
		},
	];
	for (const c of cases) {
		const parent = makeParent(c.cwd, c.content, c.stopReason);
		const before = parent.getEntries().length;
		const forked = buildEphemeralForkEntries(parent, c.cwd, c.id);
		c.check(parent, SessionManager.inMemory(c.cwd, undefined, forked.entries), before, forked.header, forked.entries.length);
	}
});

test("BtwEphemeralSessionManager forks AgentSession, streams/reuses/persists, and disposes", async () => {
	const parent = makeParent(process.cwd());
	const model = makeModel();
	let createCalls = 0;
	let disposedCount = 0;
	let abortCount = 0;
	let capturedTools: string[] | undefined;
	let capturedSm: SessionManager | undefined;
	const prompted: string[] = [];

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
				setModel: async (m: unknown) => { fakeSession.model = m as never; },
				subscribe: (fn: (ev: AgentSessionEvent) => void) => { listeners.add(fn); return () => listeners.delete(fn); },
				prompt: async (text: string) => {
					prompted.push(text);
					opts!.sessionManager!.appendMessage({ role: "user", content: text, timestamp: Date.now() });
					const emit = (ev: AgentSessionEvent) => { for (const l of listeners) l(ev); };
					emit({ type: "tool_execution_start", toolCallId: "tc-1", toolName: "read", args: { path: "workspace-view.ts" } } as AgentSessionEvent);
					emit({ type: "tool_execution_end", toolCallId: "tc-1", toolName: "read", result: { content: [], details: {} }, isError: false } as AgentSessionEvent);
					for (const delta of ["Answer to: ", text]) {
						emit({ type: "message_update", message: { role: "assistant", content: [] } as never, assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta, partial: {} as never } } as AgentSessionEvent);
					}
					const msg = makeAssistantMsg([{ type: "text", text: `Answer to: ${text}` }], "stop", Date.now());
					opts!.sessionManager!.appendMessage(msg as never);
					emit({ type: "message_end", message: msg } as AgentSessionEvent);
				},
				abort: async () => { abortCount++; },
				dispose: () => { disposedCount++; },
			} as unknown as AgentSession;
			return { session: fakeSession, extensionsResult: {} as never };
		}) as never,
	});

	const ctx = { cwd: process.cwd(), model, sessionManager: parent, modelRegistry: { runtime: {} }, getSystemPrompt: () => "Host system prompt" } as unknown as ExtensionContext;
	const deltas: string[] = [];
	const statuses: Array<string | undefined> = [];
	const ans1 = await manager.ask(ctx, askOpts("Where is Ctrl+C handled?", { opts: { onDelta: (d: string) => deltas.push(d), onStatus: (s: string | undefined) => statuses.push(s) } }));
	assert.equal(createCalls, 1);
	assert.deepEqual(capturedTools, ["read", "grep", "find", "ls"]);
	assert.equal(capturedSm?.getSessionFile(), undefined);
	assert.equal(ans1, "Answer to: Where is Ctrl+C handled?");
	assert.equal(deltas.join(""), ans1);
	assert.ok(statuses.includes("Inspecting (read)..."), "tool status should be surfaced");
	assert.equal(parent.getEntries().length, 2, "parent session must remain unmutated");

	const ans2 = await manager.ask(ctx, askOpts("And what about Esc?"));
	assert.equal(createCalls, 1, "follow-up turn must reuse active ephemeral session");
	assert.equal(ans2, "Answer to: And what about Esc?");
	assert.deepEqual(prompted, ["Where is Ctrl+C handled?", "And what about Esc?"]);

	await withTempDir("lazypi-btw-fork-", (tmpDir) => {
		const persisted = manager.persistForkedSession(tmpDir, "BTW: Ctrl+C check");
		assert.ok(persisted, "persistForkedSession should write a real session file");
		const opened = SessionManager.open(persisted.sessionFile, tmpDir);
		assert.equal(opened.getSessionName(), "BTW: Ctrl+C check");
		assert.equal(opened.buildSessionContext().messages.length, 6);
	});

	manager.reset();
	assert.equal(disposedCount, 1);
	assert.equal(manager.hasActiveSession(), false);
	assert.equal(abortCount, 0);
});

test("BtwEphemeralSessionManager falls back to streamSimple, surfaces errors, and routes bridged antigravity models", async () => {
	const parent = makeParent(process.cwd());
	const capturedContexts: Array<{ systemPrompt?: string; messages: unknown[] }> = [];
	const baseCtx = { cwd: process.cwd(), model: makeModel(), sessionManager: parent, getSystemPrompt: () => "Main system prompt" };
	const fallbackCtx = {
		...baseCtx,
		modelRegistry: {
			streamSimple: (_m: unknown, context: { systemPrompt?: string; messages: unknown[] }) => {
				capturedContexts.push(context);
				return streamFrom([{ type: "text_delta", delta: "Streamed " }, { type: "text_delta", delta: "via ModelRegistry" }]);
			},
		},
	} as unknown as ExtensionContext;

	const fallbackMgr = new BtwEphemeralSessionManager();
	const deltas: string[] = [];
	assert.equal(await fallbackMgr.ask(fallbackCtx, askOpts("What file were we refactoring?", { opts: { onDelta: (d: string) => deltas.push(d) } })), "Streamed via ModelRegistry");
	assert.equal(deltas.join(""), "Streamed via ModelRegistry");
	assert.equal(capturedContexts[0]!.messages.length, 3);
	assert.ok(capturedContexts[0]!.systemPrompt?.includes("Main system prompt"));
	assert.equal(parent.getEntries().length, 2, "parent session remains untouched");

	await fallbackMgr.ask(fallbackCtx, askOpts("Follow-up?"));
	assert.equal(capturedContexts[1]!.messages.length, 5);

	const errorCtx = { ...baseCtx, modelRegistry: { streamSimple: () => streamFrom([{ type: "error", error: { errorMessage: "Rate limit exceeded" } }]) } } as unknown as ExtensionContext;
	await assert.rejects(() => fallbackMgr.ask(errorCtx, askOpts("Trigger error")), /Rate limit exceeded/);

	let capturedOpts: Record<string, unknown> | undefined;
	let capturedSys = "";
	const thinking: string[] = [];
	const phases: Array<string | undefined> = [];
	const agyCtx = {
		...baseCtx,
		model: makeModel("gemini-4-neon", "antigravity", { api: "agy-bridge", baseUrl: "agy-bridge://antigravity" }),
		getSystemPrompt: () => "Host prompt",
		modelRegistry: {
			runtime: {},
			streamSimple: (_m: unknown, ctxArg: { systemPrompt?: string }, opts: Record<string, unknown>) => {
				capturedSys = ctxArg.systemPrompt ?? "";
				capturedOpts = opts;
				return streamFrom([{ type: "thinking_delta", delta: "Analyzing context..." }, { type: "text_delta", delta: "Concise answer" }]);
			},
		},
	} as unknown as ExtensionContext;

	const agyMgr = new BtwEphemeralSessionManager();
	const ans = await agyMgr.ask(agyCtx, askOpts("What are we refactoring?", {
		snapshot: { messages: [{ role: "user", content: "We are refactoring workspace-view.ts" }] },
		opts: { onThinking: (d: string) => thinking.push(d), onPhase: (p: string | undefined) => phases.push(p) },
	}));
	assert.equal(ans, "Concise answer");
	assert.equal(capturedOpts?.cacheRetention, "none", "bridged provider must receive cacheRetention=none");
	assert.match(capturedSys, /workspace-view\.ts/, "context snapshot must be injected into systemPrompt");
	assert.deepEqual(thinking, ["Analyzing context..."]);
	assert.ok(phases.includes("thinking") && phases.includes("text"));
});
