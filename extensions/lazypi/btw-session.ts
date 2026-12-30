import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ThinkingLevel } from "@earendil-works/pi-agent-core";
import {
	type AgentSession,
	type AgentSessionEvent,
	CURRENT_SESSION_VERSION,
	DefaultResourceLoader,
	type ExtensionContext,
	type FileEntry,
	type ReadonlySessionManager,
	type SessionEntry,
	type SessionHeader,
	SessionManager,
	SettingsManager,
	convertToLlm,
	createAgentSession,
	getAgentDir,
} from "@earendil-works/pi-coding-agent";
import type { BtwAskParams } from "./btw-overlay.ts";

const BTW_EPHEMERAL_SYSTEM_APPEND = [
	"You are running inside an ephemeral /btw side-chat forked from the user's active Pi session.",
	"Answer the user's side-questions concisely using the forked conversation history and read-only tools when helpful.",
	"Do not assume you can edit files or run mutating shell commands in this side-chat.",
].join(" ");

const BTW_READ_ONLY_TOOLS = ["read", "grep", "find", "ls"];
const ABORT_SETTLE_TIMEOUT_MS = 2_500;
const BTW_HTTP_IDLE_TIMEOUT_MS = 60_000;

function cloneEntry<T>(entry: T): T {
	try {
		return structuredClone(entry);
	} catch {
		return JSON.parse(JSON.stringify(entry)) as T;
	}
}

function sleep(ms: number): Promise<void> {
	return new Promise((resolve) => {
		const timer = setTimeout(resolve, ms);
		timer.unref?.();
	});
}

function extractTextBlocks(content: unknown, sep: string): string {
	if (!Array.isArray(content)) return "";
	const parts: string[] = [];
	for (const block of content) {
		if (!block || typeof block !== "object") continue;
		const rec = block as { type?: unknown; text?: unknown };
		if (rec.type === "text" && typeof rec.text === "string") parts.push(rec.text);
	}
	return parts.join(sep);
}

export function extractAssistantText(content: unknown): string {
	return typeof content === "string" ? content : extractTextBlocks(content, "");
}

function extractToolResultText(result: unknown): string {
	if (typeof result === "string") return result;
	if (!result || typeof result !== "object") return "";
	const rec = result as { content?: unknown; text?: unknown };
	return typeof rec.text === "string" ? rec.text : extractTextBlocks(rec.content, "\n");
}

function extractToolTarget(toolName: string, args: unknown): string {
	if (!args || typeof args !== "object") return toolName;
	const rec = args as Record<string, unknown>;
	const candidate = rec.path ?? rec.file ?? rec.file_path ?? rec.pattern ?? rec.query ?? rec.command ?? rec.url;
	return typeof candidate === "string" && candidate.trim().length > 0 ? candidate.trim() : toolName;
}

function summarizeToolOutput(toolName: string, output: string, isError: boolean): string {
	if (isError) {
		const first = output.split(/\r?\n/).find((l) => l.trim().length > 0)?.trim();
		return first ? first.slice(0, 48) : "error";
	}
	const trimmed = output.replace(/\r\n?/g, "\n").replace(/\n+$/, "");
	if (!trimmed) return "done";
	const lines = trimmed.split("\n");
	const lower = toolName.toLowerCase();
	if (lower === "read" || lower === "read_file") return `${lines.length} ${lines.length === 1 ? "line" : "lines"}`;
	if (lower === "grep" || lower === "find" || lower === "ls") return `${lines.length} ${lines.length === 1 ? "match" : "matches"}`;
	return lines[0]!.trim().slice(0, 40) || "done";
}

export function isBridgedProviderModel(
	model: { api?: string; provider?: string; baseUrl?: string } | undefined,
): boolean {
	if (!model) return false;
	const api = (model.api ?? "").toLowerCase();
	const provider = (model.provider ?? "").toLowerCase();
	const baseUrl = (model.baseUrl ?? "").toLowerCase();
	return (
		api === "agy-bridge" ||
		provider === "antigravity" ||
		provider === "claude-code" ||
		baseUrl.startsWith("agy-bridge://")
	);
}

interface StreamPumpState {
	fullText: string;
	sawTextSinceLastTool: boolean;
	streamError?: string;
}

function pumpAssistantEvent(
	ev: { type?: string; delta?: string; error?: { errorMessage?: string } },
	params: Pick<BtwAskParams, "onDelta" | "onThinking" | "onPhase">,
	state: StreamPumpState,
	insertParagraphBreak = false,
): void {
	if (ev.type === "thinking_start") {
		params.onPhase?.("thinking");
	} else if (ev.type === "thinking_delta" && ev.delta) {
		params.onPhase?.("thinking");
		params.onThinking?.(ev.delta);
	} else if (ev.type === "text_start") {
		params.onPhase?.("text");
	} else if (ev.type === "text_delta" && ev.delta) {
		if (insertParagraphBreak && !state.sawTextSinceLastTool && state.fullText.length > 0 && !state.fullText.endsWith("\n")) {
			state.fullText += "\n\n";
			params.onDelta("\n\n");
		}
		state.sawTextSinceLastTool = true;
		state.fullText += ev.delta;
		params.onPhase?.("text");
		params.onDelta(ev.delta);
	} else if (ev.type === "error") {
		const errMsg = ev.error?.errorMessage;
		if (errMsg) state.streamError = errMsg;
	}
}

function sanitizeBranchEntriesForFork(branchEntries: readonly SessionEntry[]): SessionEntry[] {
	const resolvedToolCallIds = new Set<string>();
	for (const entry of branchEntries) {
		if (entry.type !== "message") continue;
		const msg = (entry as { message?: { role?: string; toolCallId?: unknown } }).message;
		if (msg?.role === "toolResult" && typeof msg.toolCallId === "string" && msg.toolCallId.length > 0) {
			resolvedToolCallIds.add(msg.toolCallId);
		}
	}

	const sanitized: SessionEntry[] = [];
	const droppedIds = new Map<string, string | null>();
	const resolveParentId = (parentId: string | null | undefined): string | null => {
		let cur: string | null = parentId ?? null;
		const seen = new Set<string>();
		while (cur && droppedIds.has(cur) && !seen.has(cur)) {
			seen.add(cur);
			cur = droppedIds.get(cur) ?? null;
		}
		return cur;
	};

	const isDangling = (block: { type?: unknown; id?: unknown }): boolean =>
		Boolean(block && block.type === "toolCall" && typeof block.id === "string" && !resolvedToolCallIds.has(block.id));

	for (const rawEntry of branchEntries) {
		const entry = cloneEntry(rawEntry) as SessionEntry & {
			id?: string;
			parentId?: string | null;
			message?: { role?: string; content?: unknown };
		};
		if (entry.parentId !== undefined) entry.parentId = resolveParentId(entry.parentId);
		if (entry.type === "message" && entry.message?.role === "assistant" && Array.isArray(entry.message.content)) {
			const blocks = entry.message.content as Array<{ type?: unknown; id?: unknown }>;
			if (blocks.some(isDangling)) {
				const filtered = blocks.filter((b) => !isDangling(b));
				if (filtered.length === 0) {
					if (entry.id) droppedIds.set(entry.id, entry.parentId ?? null);
					continue;
				}
				entry.message = { ...entry.message, content: filtered };
			}
		}
		sanitized.push(entry);
	}
	return sanitized;
}

function tryCall<T>(fn: (() => T) | undefined, fallback: T): T {
	try {
		return fn ? fn() : fallback;
	} catch {
		return fallback;
	}
}

export function buildEphemeralForkEntries(
	sourceSessionManager: Partial<ReadonlySessionManager> | undefined,
	cwd: string,
	ephemeralId = `btw-${randomUUID()}`,
): { header: SessionHeader; entries: FileEntry[] } {
	const sourceHeader = tryCall(sourceSessionManager?.getHeader?.bind(sourceSessionManager), null);
	const branchEntries = tryCall(sourceSessionManager?.getBranch?.bind(sourceSessionManager), []) as SessionEntry[];
	const sourceSessionFile = tryCall(sourceSessionManager?.getSessionFile?.bind(sourceSessionManager), undefined) ?? undefined;
	const header: SessionHeader = {
		type: "session",
		version: sourceHeader?.version ?? CURRENT_SESSION_VERSION,
		id: ephemeralId,
		timestamp: new Date().toISOString(),
		cwd,
		...(sourceSessionFile ? { parentSession: sourceSessionFile } : {}),
	};
	return { header, entries: [header, ...sanitizeBranchEntriesForFork(branchEntries)] };
}

export interface PersistedBtwForkResult {
	sessionFile: string;
	sessionId: string;
	name: string;
	entryCount: number;
}

export interface BtwEphemeralSessionManagerOptions {
	getThinkingLevel?: () => ThinkingLevel | undefined;
	createSessionFn?: typeof createAgentSession;
}

export class BtwEphemeralSessionManager {
	private activeSession: AgentSession | null = null;
	private fallbackSessionManager: SessionManager | null = null;
	private parentSessionId: string | undefined;
	private parentLeafId: string | null = null;
	private sessionDirty = false;
	private pendingAbortPromise: Promise<void> | null = null;
	private cachedSummaryKey = "";
	private cachedSummarySection = "";
	private readonly getThinkingLevel?: () => ThinkingLevel | undefined;
	private readonly createSessionFn: typeof createAgentSession;

	constructor(options: BtwEphemeralSessionManagerOptions = {}) {
		this.getThinkingLevel = options.getThinkingLevel;
		this.createSessionFn = options.createSessionFn ?? createAgentSession;
	}

	getParentSessionId(): string | undefined {
		return this.parentSessionId;
	}

	getForkLeafId(): string | null {
		return this.parentLeafId;
	}

	hasActiveSession(): boolean {
		return this.activeSession !== null || this.fallbackSessionManager !== null;
	}

	getEphemeralSessionManager(): SessionManager | null {
		return this.activeSession?.sessionManager ?? this.fallbackSessionManager;
	}

	reset(): void {
		if (this.activeSession) {
			try {
				this.activeSession.dispose();
			} catch {
			}
			this.activeSession = null;
		}
		this.fallbackSessionManager = null;
		this.parentSessionId = undefined;
		this.parentLeafId = null;
		this.sessionDirty = false;
		this.pendingAbortPromise = null;
		this.cachedSummaryKey = "";
		this.cachedSummarySection = "";
	}

	dispose(): void {
		this.reset();
	}

	private syncParentIdentity(ctx: ExtensionContext): { parentId: string; leafId: string | null; cwd: string } {
		const cwd = ctx.cwd ?? process.cwd();
		const parentId = tryCall(() => ctx.sessionManager?.getSessionId?.(), undefined) ?? "default";
		const leafId = tryCall(() => ctx.sessionManager?.getLeafId?.(), null) ?? null;
		if (this.parentSessionId !== undefined && this.parentSessionId !== parentId) {
			this.reset();
		}
		return { parentId, leafId, cwd };
	}

	private async createFreshAgentSession(
		ctx: ExtensionContext,
		ephemeralSm: SessionManager,
		cwd: string,
	): Promise<AgentSession> {
		const hostModelRuntime = (ctx.modelRegistry as unknown as { runtime?: unknown } | undefined)?.runtime;
		const settingsManager = SettingsManager.inMemory({
			retry: { enabled: true, maxRetries: 2, baseDelayMs: 1_000, maxAgentDelayMs: 5_000 },
			httpIdleTimeoutMs: BTW_HTTP_IDLE_TIMEOUT_MS,
		});
		const agentDir = getAgentDir();
		const resourceLoader = new DefaultResourceLoader({
			cwd,
			agentDir,
			settingsManager,
			noExtensions: true,
			noThemes: true,
			noPromptTemplates: true,
			noSkills: true,
			appendSystemPrompt: [BTW_EPHEMERAL_SYSTEM_APPEND],
		});
		await resourceLoader.reload();
		const thinkingLevel = this.getThinkingLevel?.();
		const { session } = await this.createSessionFn({
			cwd,
			agentDir,
			sessionManager: ephemeralSm,
			settingsManager,
			resourceLoader,
			...(hostModelRuntime ? { modelRuntime: hostModelRuntime as never } : {}),
			...(ctx.model ? { model: ctx.model } : {}),
			...(thinkingLevel ? { thinkingLevel } : {}),
			tools: BTW_READ_ONLY_TOOLS,
		});
		return session;
	}

	private async ensureForkedAgentSession(ctx: ExtensionContext): Promise<AgentSession | null> {
		const { parentId, leafId, cwd } = this.syncParentIdentity(ctx);
		if (this.createSessionFn === createAgentSession && isBridgedProviderModel(ctx.model)) return null;
		if (this.pendingAbortPromise) {
			await Promise.race([this.pendingAbortPromise, sleep(ABORT_SETTLE_TIMEOUT_MS)]);
			this.pendingAbortPromise = null;
		}
		if (this.activeSession && (this.sessionDirty || this.activeSession.isStreaming)) {
			const existingSm = this.activeSession.sessionManager;
			const preservedHeader = existingSm.getHeader();
			const preservedBranch = sanitizeBranchEntriesForFork(existingSm.getBranch() as SessionEntry[]);
			try {
				await Promise.race([this.activeSession.abort().catch(() => {}), sleep(500)]);
			} catch {
			}
			try {
				this.activeSession.dispose();
			} catch {
			}
			this.activeSession = null;
			this.sessionDirty = false;
			const rebuiltEntries: FileEntry[] = preservedHeader
				? [cloneEntry(preservedHeader), ...preservedBranch]
				: buildEphemeralForkEntries(ctx.sessionManager, cwd).entries;
			this.activeSession = await this.createFreshAgentSession(ctx, SessionManager.inMemory(cwd, undefined, rebuiltEntries), cwd);
			this.parentSessionId = parentId;
			this.parentLeafId = leafId;
			return this.activeSession;
		}
		if (this.activeSession) {
			if (
				ctx.model &&
				this.activeSession.model &&
				(this.activeSession.model.provider !== ctx.model.provider || this.activeSession.model.id !== ctx.model.id)
			) {
				try {
					await this.activeSession.setModel(ctx.model);
				} catch {
				}
			}
			return this.activeSession;
		}
		const hostModelRuntime = (ctx.modelRegistry as unknown as { runtime?: unknown } | undefined)?.runtime;
		if (!hostModelRuntime && this.createSessionFn === createAgentSession) return null;
		const { entries } = buildEphemeralForkEntries(ctx.sessionManager, cwd);
		this.activeSession = await this.createFreshAgentSession(ctx, SessionManager.inMemory(cwd, undefined, entries), cwd);
		this.parentSessionId = parentId;
		this.parentLeafId = leafId;
		this.sessionDirty = false;
		return this.activeSession;
	}

	async ask(ctx: ExtensionContext | undefined, params: BtwAskParams): Promise<string> {
		if (!ctx) throw new Error("No active Pi session context available.");
		if (!ctx.model) throw new Error("No active model selected in the current session.");
		let session: AgentSession | null = null;
		let sessionInitError: unknown;
		try {
			session = await this.ensureForkedAgentSession(ctx);
		} catch (err) {
			sessionInitError = err;
		}
		if (session) return await this.promptForkedAgentSession(session, params);
		if (typeof ctx.modelRegistry?.streamSimple === "function") return await this.streamViaModelRegistry(ctx, params);
		if (sessionInitError instanceof Error) throw sessionInitError;
		throw new Error("Model streaming is unavailable in the current Pi runtime.");
	}

	private async promptForkedAgentSession(session: AgentSession, params: BtwAskParams): Promise<string> {
		const { question, signal, onDelta, onToolStart, onToolUpdate, onToolEnd, onPhase, onStatus } = params;
		if (signal.aborted) return "";
		const state: StreamPumpState = { fullText: "", sawTextSinceLastTool: false };
		let lastAssistantText = "";
		const toolStartTimes = new Map<string, number>();

		const unsubscribe = session.subscribe((event: AgentSessionEvent) => {
			if (signal.aborted) return;
			if (event.type === "message_update") {
				pumpAssistantEvent(event.assistantMessageEvent, params, state, true);
			} else if (event.type === "tool_execution_start") {
				state.sawTextSinceLastTool = false;
				toolStartTimes.set(event.toolCallId, Date.now());
				onPhase?.("tool");
				onToolStart?.({
					id: event.toolCallId,
					name: event.toolName,
					target: extractToolTarget(event.toolName, event.args),
					args: event.args && typeof event.args === "object" ? (event.args as Record<string, unknown>) : undefined,
				});
				onStatus?.(`Inspecting (${event.toolName})...`);
			} else if (event.type === "tool_execution_update") {
				onToolUpdate?.({ id: event.toolCallId, output: extractToolResultText(event.partialResult) || undefined });
			} else if (event.type === "tool_execution_end") {
				const startedAt = toolStartTimes.get(event.toolCallId);
				toolStartTimes.delete(event.toolCallId);
				const output = extractToolResultText(event.result);
				onToolEnd?.({
					id: event.toolCallId,
					status: event.isError ? "error" : "ok",
					output,
					summary: summarizeToolOutput(event.toolName, output, Boolean(event.isError)),
					durationMs: startedAt !== undefined ? Math.max(0, Date.now() - startedAt) : undefined,
				});
				onStatus?.(undefined);
			} else if (event.type === "auto_retry_start") {
				onStatus?.(`Retrying (${event.attempt}/${event.maxAttempts})...`);
			} else if (event.type === "auto_retry_end") {
				onStatus?.(undefined);
				if (!event.success && event.finalError) state.streamError = event.finalError;
			} else if (event.type === "message_end") {
				const msg = event.message as { role?: string; content?: unknown; stopReason?: string; errorMessage?: string };
				if (msg?.role === "assistant") {
					if (msg.stopReason === "error") state.streamError = msg.errorMessage || "Model returned an error";
					const extracted = extractAssistantText(msg.content);
					if (extracted) lastAssistantText = extracted;
				}
			}
		});

		let resolveAbortGuard: (() => void) | undefined;
		const abortGuardPromise = new Promise<void>((resolve) => {
			resolveAbortGuard = resolve;
		});
		const onAbort = () => {
			const abortP = session.abort().catch(() => {});
			this.pendingAbortPromise = abortP;
			void Promise.race([abortP, sleep(ABORT_SETTLE_TIMEOUT_MS)]).then(() => {
				if (session.isStreaming) this.sessionDirty = true;
				resolveAbortGuard?.();
			});
		};
		signal.addEventListener("abort", onAbort, { once: true });

		try {
			const promptPromise = session.prompt(question, { expandPromptTemplates: false });
			await Promise.race([promptPromise, abortGuardPromise]);
			if (signal.aborted) void promptPromise.catch(() => {});
		} finally {
			signal.removeEventListener("abort", onAbort);
			unsubscribe();
			onStatus?.(undefined);
		}

		if (signal.aborted) return state.fullText;
		if (state.streamError) throw new Error(state.streamError);
		if (state.fullText.length === 0 && lastAssistantText.length > 0) {
			onDelta(lastAssistantText);
			return lastAssistantText;
		}
		return state.fullText;
	}

	private async streamViaModelRegistry(ctx: ExtensionContext, params: BtwAskParams): Promise<string> {
		const { question, contextSnapshot, history, signal, onDelta } = params;
		const model = ctx.model;
		if (!model) throw new Error("No active model selected in the current session.");

		const { parentId, leafId, cwd } = this.syncParentIdentity(ctx);
		if (!this.fallbackSessionManager) {
			this.fallbackSessionManager = SessionManager.inMemory(cwd, undefined, buildEphemeralForkEntries(ctx.sessionManager, cwd).entries);
			this.parentSessionId = parentId;
			this.parentLeafId = leafId;
		}

		const sm = this.fallbackSessionManager;
		sm.appendMessage({ role: "user", content: question, timestamp: Date.now() });
		const basePrompt = ctx.getSystemPrompt?.() ?? "";
		const bridged = isBridgedProviderModel(model);
		const promptSections = [basePrompt, BTW_EPHEMERAL_SYSTEM_APPEND].filter(Boolean);
		if (bridged) {
			const summary = contextSnapshot?.summaryText ?? "";
			if (summary) {
				if (summary !== this.cachedSummaryKey) {
					this.cachedSummaryKey = summary;
					this.cachedSummarySection = `Active Main Session Context (read-only snapshot):\n${summary}`;
				}
				promptSections.push(this.cachedSummarySection);
			}
			const priorTurns = history.filter((t) => t.question.trim() && (t.answer.trim() || t.error));
			if (priorTurns.length > 0) {
				const priorText = priorTurns
					.map((t, i) => `Turn ${i + 1}:\nUser: ${t.question}\nAssistant: ${t.answer.trim() || `[Error: ${t.error}]`}`)
					.join("\n\n");
				promptSections.push(`Prior /btw Side-Chat Turns:\n${priorText}`);
			}
		}

		const stream = ctx.modelRegistry.streamSimple(
			model,
			{ systemPrompt: promptSections.join("\n\n"), messages: convertToLlm(sm.buildSessionContext().messages) },
			(bridged ? { signal, cacheRetention: "none" } : { signal }) as never,
		);

		const state: StreamPumpState = { fullText: "", sawTextSinceLastTool: false };
		let finalMessage: unknown;
		for await (const ev of stream) {
			if (signal.aborted) break;
			if (ev.type === "done") finalMessage = ev.message;
			else if (ev.type === "error") throw new Error(ev.error?.errorMessage || "Model stream error");
			else pumpAssistantEvent(ev, params, state);
		}

		if (!signal.aborted) {
			if (finalMessage && typeof finalMessage === "object") {
				const extracted = extractAssistantText((finalMessage as { content?: unknown }).content);
				if (state.fullText.length === 0 && extracted.length > 0) {
					state.fullText = extracted;
					onDelta(extracted);
				}
				sm.appendMessage(finalMessage as never);
			} else if (state.fullText.length > 0) {
				sm.appendMessage({
					role: "assistant",
					content: [{ type: "text", text: state.fullText }],
					api: model.api,
					provider: model.provider,
					model: model.id,
					usage: {
						input: 0,
						output: 0,
						cacheRead: 0,
						cacheWrite: 0,
						totalTokens: 0,
						cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
					},
					stopReason: "stop",
					timestamp: Date.now(),
				});
			}
		}
		return state.fullText;
	}

	persistForkedSession(sessionDir: string, preferredName?: string): PersistedBtwForkResult | null {
		const sm = this.getEphemeralSessionManager();
		const header = sm?.getHeader();
		const entries = sm?.getEntries() ?? [];
		if (!sm || !header || entries.length === 0) return null;
		if (!existsSync(sessionDir)) mkdirSync(sessionDir, { recursive: true });
		const newId = randomUUID();
		const nowIso = new Date().toISOString();
		const sessionFile = join(sessionDir, `${nowIso.replace(/[:.]/g, "-")}_${newId}.jsonl`);
		const name = (preferredName?.trim() || "BTW Fork").slice(0, 80);
		const infoEntry: SessionEntry = {
			type: "session_info",
			id: `btw-info-${randomUUID().slice(0, 8)}`,
			parentId: sm.getLeafId(),
			timestamp: nowIso,
			name,
		};
		const lines = [JSON.stringify({ ...cloneEntry(header), id: newId, timestamp: nowIso }), ...entries.map((e) => JSON.stringify(e)), JSON.stringify(infoEntry)];
		writeFileSync(sessionFile, `${lines.join("\n")}\n`, "utf8");
		return { sessionFile, sessionId: newId, name, entryCount: entries.length + 1 };
	}
}
