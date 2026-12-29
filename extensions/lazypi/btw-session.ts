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

export function extractAssistantText(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	const parts: string[] = [];
	for (const block of content) {
		if (!block || typeof block !== "object") continue;
		const rec = block as { type?: unknown; text?: unknown };
		if (rec.type === "text" && typeof rec.text === "string") {
			parts.push(rec.text);
		}
	}
	return parts.join("");
}

function extractToolResultText(result: unknown): string {
	if (typeof result === "string") return result;
	if (!result || typeof result !== "object") return "";
	const rec = result as { content?: unknown; text?: unknown };
	if (typeof rec.text === "string") return rec.text;
	if (Array.isArray(rec.content)) {
		const parts: string[] = [];
		for (const item of rec.content) {
			if (!item || typeof item !== "object") continue;
			const block = item as { type?: unknown; text?: unknown };
			if (block.type === "text" && typeof block.text === "string") {
				parts.push(block.text);
			}
		}
		return parts.join("\n");
	}
	return "";
}

function extractToolTarget(toolName: string, args: unknown): string {
	if (!args || typeof args !== "object") return toolName;
	const rec = args as Record<string, unknown>;
	const candidate =
		rec.path ??
		rec.file ??
		rec.file_path ??
		rec.pattern ??
		rec.query ??
		rec.command ??
		rec.url;
	if (typeof candidate === "string" && candidate.trim().length > 0) {
		return candidate.trim();
	}
	return toolName;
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
	if (lower === "read" || lower === "read_file") {
		return `${lines.length} ${lines.length === 1 ? "line" : "lines"}`;
	}
	if (lower === "grep" || lower === "find" || lower === "ls") {
		return `${lines.length} ${lines.length === 1 ? "match" : "matches"}`;
	}
	return lines[0]!.trim().slice(0, 40) || "done";
}

/**
 * Detects bridged closed-loop CLI/ACP providers (e.g. antigravity / claude-code)
 * that manage their own tool loops and session bindings, where running a nested
 * no-extensions AgentSession with Pi tool round-trips causes missing-tool stalls
 * or collides with the live session's process binding.
 */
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

/**
 * Removes dangling assistant toolCall blocks that have no matching toolResult in
 * the forked branch (e.g. when /btw is opened while the main session is mid-turn),
 * preserving a valid parentId chain so strict LLM APIs never reject or hang on
 * orphaned tool_use blocks.
 */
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

	for (const rawEntry of branchEntries) {
		const entry = cloneEntry(rawEntry) as SessionEntry & {
			id?: string;
			parentId?: string | null;
			message?: { role?: string; content?: unknown };
		};
		if (entry.parentId !== undefined) {
			entry.parentId = resolveParentId(entry.parentId);
		}

		if (entry.type === "message" && entry.message?.role === "assistant" && Array.isArray(entry.message.content)) {
			const originalBlocks = entry.message.content as Array<{ type?: unknown; id?: unknown }>;
			let hasDangling = false;
			for (const block of originalBlocks) {
				if (block && block.type === "toolCall" && typeof block.id === "string" && !resolvedToolCallIds.has(block.id)) {
					hasDangling = true;
					break;
				}
			}
			if (hasDangling) {
				const filtered = originalBlocks.filter(
					(block) =>
						!(block && block.type === "toolCall" && typeof block.id === "string" && !resolvedToolCallIds.has(block.id)),
				);
				if (filtered.length === 0) {
					if (entry.id) {
						droppedIds.set(entry.id, entry.parentId ?? null);
					}
					continue;
				}
				entry.message = {
					...entry.message,
					content: filtered,
				};
			}
		}

		sanitized.push(entry);
	}

	return sanitized;
}

/**
 * Forks the active branch of the host session manager into a fresh,
 * non-persisted FileEntry list with a brand-new ephemeral session ID.
 * Never mutates the source session or touches disk.
 */
export function buildEphemeralForkEntries(
	sourceSessionManager: Partial<ReadonlySessionManager> | undefined,
	cwd: string,
	ephemeralId = `btw-${randomUUID()}`,
): { header: SessionHeader; entries: FileEntry[] } {
	let sourceHeader: SessionHeader | null = null;
	let branchEntries: SessionEntry[] = [];
	let sourceSessionFile: string | undefined;

	try {
		sourceHeader = sourceSessionManager?.getHeader?.() ?? null;
	} catch {
		sourceHeader = null;
	}
	try {
		branchEntries = (sourceSessionManager?.getBranch?.() ?? []) as SessionEntry[];
	} catch {
		branchEntries = [];
	}
	try {
		sourceSessionFile = sourceSessionManager?.getSessionFile?.() ?? undefined;
	} catch {
		sourceSessionFile = undefined;
	}

	const header: SessionHeader = {
		type: "session",
		version: sourceHeader?.version ?? CURRENT_SESSION_VERSION,
		id: ephemeralId,
		timestamp: new Date().toISOString(),
		cwd,
		...(sourceSessionFile ? { parentSession: sourceSessionFile } : {}),
	};

	const cleanBranch = sanitizeBranchEntriesForFork(branchEntries);
	const entries: FileEntry[] = [header, ...cleanBranch];

	return { header, entries };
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

/**
 * Owns an ephemeral, in-memory forked Pi AgentSession for the /btw overlay.
 *
 * - Forks the parent session's active branch via `SessionManager.inMemory(...)`
 *   so zero files are written to disk and the main session is never mutated.
 * - Sanitizes dangling in-flight toolCall entries from the parent branch so
 *   opening /btw mid-turn never triggers invalid-sequence API errors or stalls.
 * - Routes bridged CLI/ACP providers (antigravity / claude-code) through direct
 *   ephemeral `streamSimple(..., { cacheRetention: "none" })` with context digest
 *   so they never collide with live session bindings or missing-tool round-trips.
 * - Streams thinking deltas, tool calls, retries, and text deltas live.
 */
export class BtwEphemeralSessionManager {
	private activeSession: AgentSession | null = null;
	private fallbackSessionManager: SessionManager | null = null;
	private parentSessionId: string | undefined;
	private parentLeafId: string | null = null;
	private sessionDirty = false;
	private pendingAbortPromise: Promise<void> | null = null;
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
				// ignore disposal errors
			}
			this.activeSession = null;
		}
		this.fallbackSessionManager = null;
		this.parentSessionId = undefined;
		this.parentLeafId = null;
		this.sessionDirty = false;
		this.pendingAbortPromise = null;
	}

	dispose(): void {
		this.reset();
	}

	private syncParentIdentity(ctx: ExtensionContext): { parentId: string; leafId: string | null; cwd: string } {
		const cwd = ctx.cwd ?? process.cwd();
		let parentId = "default";
		let leafId: string | null = null;
		try {
			parentId = ctx.sessionManager?.getSessionId?.() ?? "default";
		} catch {
			// ignore
		}
		try {
			leafId = ctx.sessionManager?.getLeafId?.() ?? null;
		} catch {
			// ignore
		}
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
			retry: {
				enabled: true,
				maxRetries: 2,
				baseDelayMs: 1_000,
				maxAgentDelayMs: 5_000,
			},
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

		// Bridged CLI/ACP providers (e.g. antigravity, claude-code) run their own closed
		// tool loops and session bindings; use isolated ephemeral streamSimple instead of
		// a nested no-extensions AgentSession unless a custom test factory was injected.
		if (this.createSessionFn === createAgentSession && isBridgedProviderModel(ctx.model)) {
			return null;
		}

		if (this.pendingAbortPromise) {
			await Promise.race([this.pendingAbortPromise, sleep(ABORT_SETTLE_TIMEOUT_MS)]);
			this.pendingAbortPromise = null;
		}

		// If the active session was wedged by a slow/stuck abort, rebuild cleanly from its in-memory history
		if (this.activeSession && (this.sessionDirty || this.activeSession.isStreaming)) {
			const existingSm = this.activeSession.sessionManager;
			const preservedHeader = existingSm.getHeader();
			const preservedBranch = sanitizeBranchEntriesForFork(existingSm.getBranch() as SessionEntry[]);
			try {
				await Promise.race([this.activeSession.abort().catch(() => {}), sleep(500)]);
			} catch {
				// ignore
			}
			try {
				this.activeSession.dispose();
			} catch {
				// ignore
			}
			this.activeSession = null;
			this.sessionDirty = false;
			const rebuiltEntries: FileEntry[] = preservedHeader
				? [cloneEntry(preservedHeader), ...preservedBranch]
				: buildEphemeralForkEntries(ctx.sessionManager, cwd).entries;
			const rebuiltSm = SessionManager.inMemory(cwd, undefined, rebuiltEntries);
			this.activeSession = await this.createFreshAgentSession(ctx, rebuiltSm, cwd);
			this.parentSessionId = parentId;
			this.parentLeafId = leafId;
			return this.activeSession;
		}

		if (this.activeSession) {
			if (
				ctx.model &&
				this.activeSession.model &&
				(this.activeSession.model.provider !== ctx.model.provider ||
					this.activeSession.model.id !== ctx.model.id)
			) {
				try {
					await this.activeSession.setModel(ctx.model);
				} catch {
					// keep existing ephemeral model if setModel fails
				}
			}
			return this.activeSession;
		}

		// Access the live host ModelRuntime so extension-registered & OAuth providers work seamlessly.
		const hostModelRuntime = (ctx.modelRegistry as unknown as { runtime?: unknown } | undefined)?.runtime;
		if (!hostModelRuntime && this.createSessionFn === createAgentSession) {
			// Likely a unit-test mock without a live ModelRuntime; use streamSimple fallback instead.
			return null;
		}

		const { entries } = buildEphemeralForkEntries(ctx.sessionManager, cwd);
		const ephemeralSm = SessionManager.inMemory(cwd, undefined, entries);
		this.activeSession = await this.createFreshAgentSession(ctx, ephemeralSm, cwd);
		this.parentSessionId = parentId;
		this.parentLeafId = leafId;
		this.sessionDirty = false;
		return this.activeSession;
	}

	async ask(ctx: ExtensionContext | undefined, params: BtwAskParams): Promise<string> {
		if (!ctx) {
			throw new Error("No active Pi session context available.");
		}
		if (!ctx.model) {
			throw new Error("No active model selected in the current session.");
		}

		let session: AgentSession | null = null;
		let sessionInitError: unknown;
		try {
			session = await this.ensureForkedAgentSession(ctx);
		} catch (err) {
			sessionInitError = err;
			session = null;
		}

		if (session) {
			return await this.promptForkedAgentSession(session, params);
		}

		if (typeof ctx.modelRegistry?.streamSimple === "function") {
			return await this.streamViaModelRegistry(ctx, params);
		}

		if (sessionInitError instanceof Error) {
			throw sessionInitError;
		}
		throw new Error("Model streaming is unavailable in the current Pi runtime.");
	}

	private async promptForkedAgentSession(session: AgentSession, params: BtwAskParams): Promise<string> {
		const { question, signal, onDelta, onThinking, onToolStart, onToolUpdate, onToolEnd, onPhase, onStatus } =
			params;
		if (signal.aborted) {
			return "";
		}

		let fullText = "";
		let sawTextSinceLastTool = false;
		let lastAssistantText = "";
		let streamError: string | undefined;
		const toolStartTimes = new Map<string, number>();

		const unsubscribe = session.subscribe((event: AgentSessionEvent) => {
			if (signal.aborted) return;
			if (event.type === "message_update") {
				const sub = event.assistantMessageEvent;
				if (sub.type === "thinking_start") {
					onPhase?.("thinking");
				} else if (sub.type === "thinking_delta" && sub.delta) {
					onPhase?.("thinking");
					onThinking?.(sub.delta);
				} else if (sub.type === "text_start") {
					onPhase?.("text");
				} else if (sub.type === "text_delta" && sub.delta) {
					if (!sawTextSinceLastTool && fullText.length > 0 && !fullText.endsWith("\n")) {
						fullText += "\n\n";
						onDelta("\n\n");
					}
					sawTextSinceLastTool = true;
					fullText += sub.delta;
					onPhase?.("text");
					onDelta(sub.delta);
				} else if (sub.type === "error") {
					const errMsg = sub.error?.errorMessage;
					if (errMsg) streamError = errMsg;
				}
			} else if (event.type === "tool_execution_start") {
				sawTextSinceLastTool = false;
				toolStartTimes.set(event.toolCallId, Date.now());
				onPhase?.("tool");
				onToolStart?.({
					id: event.toolCallId,
					name: event.toolName,
					target: extractToolTarget(event.toolName, event.args),
					args:
						event.args && typeof event.args === "object"
							? (event.args as Record<string, unknown>)
							: undefined,
				});
				onStatus?.(`Inspecting (${event.toolName})...`);
			} else if (event.type === "tool_execution_update") {
				const partial = extractToolResultText(event.partialResult);
				onToolUpdate?.({
					id: event.toolCallId,
					output: partial || undefined,
				});
			} else if (event.type === "tool_execution_end") {
				const startedAt = toolStartTimes.get(event.toolCallId);
				toolStartTimes.delete(event.toolCallId);
				const durationMs = startedAt !== undefined ? Math.max(0, Date.now() - startedAt) : undefined;
				const output = extractToolResultText(event.result);
				onToolEnd?.({
					id: event.toolCallId,
					status: event.isError ? "error" : "ok",
					output,
					summary: summarizeToolOutput(event.toolName, output, Boolean(event.isError)),
					durationMs,
				});
				onStatus?.(undefined);
			} else if (event.type === "auto_retry_start") {
				onStatus?.(`Retrying (${event.attempt}/${event.maxAttempts})...`);
			} else if (event.type === "auto_retry_end") {
				onStatus?.(undefined);
				if (!event.success && event.finalError) {
					streamError = event.finalError;
				}
			} else if (event.type === "message_end") {
				const msg = event.message as {
					role?: string;
					content?: unknown;
					stopReason?: string;
					errorMessage?: string;
				};
				if (msg?.role === "assistant") {
					if (msg.stopReason === "error") {
						streamError = msg.errorMessage || "Model returned an error";
					}
					const extracted = extractAssistantText(msg.content);
					if (extracted) {
						lastAssistantText = extracted;
					}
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
			// Release caller if session.abort() takes too long so UI never hangs
			void Promise.race([abortP, sleep(ABORT_SETTLE_TIMEOUT_MS)]).then(() => {
				if (session.isStreaming) {
					this.sessionDirty = true;
				}
				resolveAbortGuard?.();
			});
		};
		signal.addEventListener("abort", onAbort, { once: true });

		try {
			const promptPromise = session.prompt(question, { expandPromptTemplates: false });
			await Promise.race([promptPromise, abortGuardPromise]);
			if (signal.aborted) {
				// Prevent unhandled rejection if promptPromise rejects after abort release
				void promptPromise.catch(() => {});
			}
		} finally {
			signal.removeEventListener("abort", onAbort);
			unsubscribe();
			onStatus?.(undefined);
		}

		if (signal.aborted) {
			return fullText;
		}
		if (streamError) {
			throw new Error(streamError);
		}
		if (fullText.length === 0 && lastAssistantText.length > 0) {
			onDelta(lastAssistantText);
			return lastAssistantText;
		}
		return fullText;
	}

	private async streamViaModelRegistry(ctx: ExtensionContext, params: BtwAskParams): Promise<string> {
		const { question, contextSnapshot, history, signal, onDelta, onThinking, onPhase } = params;
		const model = ctx.model;
		if (!model) {
			throw new Error("No active model selected in the current session.");
		}

		const { parentId, leafId, cwd } = this.syncParentIdentity(ctx);
		if (!this.fallbackSessionManager) {
			const { entries } = buildEphemeralForkEntries(ctx.sessionManager, cwd);
			this.fallbackSessionManager = SessionManager.inMemory(cwd, undefined, entries);
			this.parentSessionId = parentId;
			this.parentLeafId = leafId;
		}

		const sm = this.fallbackSessionManager;
		const userMessage = {
			role: "user" as const,
			content: question,
			timestamp: Date.now(),
		};
		sm.appendMessage(userMessage);

		const sessionContext = sm.buildSessionContext();
		const llmMessages = convertToLlm(sessionContext.messages);
		const basePrompt = ctx.getSystemPrompt?.() ?? "";
		const bridged = isBridgedProviderModel(model);

		// For bridged closed-loop providers (e.g. antigravity), ephemeral calls start
		// a fresh conversation and only forward the latest user prompt + system prompt,
		// so include the bounded conversation snapshot & prior /btw turns in systemPrompt.
		const promptSections: string[] = [];
		if (basePrompt) promptSections.push(basePrompt);
		promptSections.push(BTW_EPHEMERAL_SYSTEM_APPEND);
		if (bridged) {
			if (contextSnapshot?.summaryText) {
				promptSections.push(`Active Main Session Context (read-only snapshot):\n${contextSnapshot.summaryText}`);
			}
			const priorTurns = history.filter((t) => t.question.trim() && (t.answer.trim() || t.error));
			if (priorTurns.length > 0) {
				const priorText = priorTurns
					.map((t, i) => `Turn ${i + 1}:\nUser: ${t.question}\nAssistant: ${t.answer.trim() || `[Error: ${t.error}]`}`)
					.join("\n\n");
				promptSections.push(`Prior /btw Side-Chat Turns:\n${priorText}`);
			}
		}
		const systemPrompt = promptSections.join("\n\n");

		const streamOptions: Record<string, unknown> = { signal };
		if (bridged) {
			// Signal bridged providers (e.g. pi-antigravity-bridge) to run an isolated
			// ephemeral turn without mutating live session bindings or claiming parks.
			streamOptions.cacheRetention = "none";
		}

		const stream = ctx.modelRegistry.streamSimple(
			model,
			{
				systemPrompt,
				messages: llmMessages,
			},
			streamOptions as never,
		);

		let fullText = "";
		let finalMessage: unknown;
		for await (const ev of stream) {
			if (signal.aborted) break;
			if (ev.type === "thinking_start") {
				onPhase?.("thinking");
			} else if (ev.type === "thinking_delta" && ev.delta) {
				onPhase?.("thinking");
				onThinking?.(ev.delta);
			} else if (ev.type === "text_start") {
				onPhase?.("text");
			} else if (ev.type === "text_delta" && ev.delta) {
				fullText += ev.delta;
				onPhase?.("text");
				onDelta(ev.delta);
			} else if (ev.type === "done") {
				finalMessage = ev.message;
			} else if (ev.type === "error") {
				const errMsg = ev.error?.errorMessage || "Model stream error";
				throw new Error(errMsg);
			}
		}

		if (!signal.aborted) {
			if (finalMessage && typeof finalMessage === "object") {
				const msgObj = finalMessage as { content?: unknown };
				const extracted = extractAssistantText(msgObj.content);
				if (fullText.length === 0 && extracted.length > 0) {
					fullText = extracted;
					onDelta(extracted);
				}
				sm.appendMessage(finalMessage as never);
			} else if (fullText.length > 0) {
				sm.appendMessage({
					role: "assistant",
					content: [{ type: "text", text: fullText }],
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

		return fullText;
	}

	/**
	 * Materializes the current ephemeral forked session into a real persisted
	 * Pi session file in `sessionDir`, preserving the parent branch plus all
	 * /btw turns without touching the parent session.
	 */
	persistForkedSession(sessionDir: string, preferredName?: string): PersistedBtwForkResult | null {
		const sm = this.getEphemeralSessionManager();
		if (!sm) return null;

		const header = sm.getHeader();
		const entries = sm.getEntries();
		if (!header || entries.length === 0) return null;

		if (!existsSync(sessionDir)) {
			mkdirSync(sessionDir, { recursive: true });
		}

		const newId = randomUUID();
		const nowIso = new Date().toISOString();
		const fileStamp = nowIso.replace(/[:.]/g, "-");
		const sessionFile = join(sessionDir, `${fileStamp}_${newId}.jsonl`);
		const name = (preferredName?.trim() || "BTW Fork").slice(0, 80);

		const persistedHeader: SessionHeader = {
			...cloneEntry(header),
			id: newId,
			timestamp: nowIso,
		};

		const leafId = sm.getLeafId();
		const infoEntry: SessionEntry = {
			type: "session_info",
			id: `btw-info-${randomUUID().slice(0, 8)}`,
			parentId: leafId,
			timestamp: nowIso,
			name,
		};

		const lines = [
			JSON.stringify(persistedHeader),
			...entries.map((e) => JSON.stringify(e)),
			JSON.stringify(infoEntry),
		];
		writeFileSync(sessionFile, `${lines.join("\n")}\n`, "utf8");

		return {
			sessionFile,
			sessionId: newId,
			name,
			entryCount: entries.length + 1,
		};
	}
}
