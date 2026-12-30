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

function cloneEntry<T>(entry: T): T {
	try {
		return structuredClone(entry);
	} catch {
		return JSON.parse(JSON.stringify(entry)) as T;
	}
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

	const entries: FileEntry[] = [
		header,
		...branchEntries.map((entry) => cloneEntry(entry)),
	];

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
 * - Reuses the host `ModelRuntime` so all configured providers (Anthropic, OpenAI,
 *   Gemini, Antigravity, Claude Code, OAuth, custom providers) work natively.
 * - Keeps the ephemeral session alive across multi-turn follow-ups until cleared,
 *   switched to another main session, or disposed.
 * - Falls back to direct `ctx.modelRegistry.streamSimple(...)` against the in-memory
 *   forked session context if `createAgentSession` is unavailable.
 */
export class BtwEphemeralSessionManager {
	private activeSession: AgentSession | null = null;
	private fallbackSessionManager: SessionManager | null = null;
	private parentSessionId: string | undefined;
	private parentLeafId: string | null = null;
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

	private async ensureForkedAgentSession(ctx: ExtensionContext): Promise<AgentSession | null> {
		const { parentId, leafId, cwd } = this.syncParentIdentity(ctx);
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
		const settingsManager = SettingsManager.inMemory();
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

		this.activeSession = session;
		this.parentSessionId = parentId;
		this.parentLeafId = leafId;
		return session;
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
		const { question, signal, onDelta, onStatus } = params;
		if (signal.aborted) {
			return "";
		}

		let fullText = "";
		let sawTextSinceLastTool = false;
		let lastAssistantText = "";
		let streamError: string | undefined;

		const unsubscribe = session.subscribe((event: AgentSessionEvent) => {
			if (signal.aborted) return;
			if (event.type === "message_update") {
				const sub = event.assistantMessageEvent;
				if (sub.type === "text_delta" && sub.delta) {
					if (!sawTextSinceLastTool && fullText.length > 0 && !fullText.endsWith("\n")) {
						fullText += "\n\n";
						onDelta("\n\n");
					}
					sawTextSinceLastTool = true;
					fullText += sub.delta;
					onDelta(sub.delta);
				} else if (sub.type === "error") {
					const errMsg = sub.error?.errorMessage;
					if (errMsg) streamError = errMsg;
				}
			} else if (event.type === "tool_execution_start") {
				sawTextSinceLastTool = false;
				onStatus?.(`Inspecting (${event.toolName})...`);
			} else if (event.type === "tool_execution_end") {
				onStatus?.(undefined);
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

		const onAbort = () => {
			void session.abort().catch(() => {});
		};
		signal.addEventListener("abort", onAbort, { once: true });

		try {
			await session.prompt(question, { expandPromptTemplates: false });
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
		const { question, signal, onDelta } = params;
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
		const systemPrompt = basePrompt
			? `${basePrompt}\n\n${BTW_EPHEMERAL_SYSTEM_APPEND}`
			: BTW_EPHEMERAL_SYSTEM_APPEND;

		const stream = ctx.modelRegistry.streamSimple(
			model,
			{
				systemPrompt,
				messages: llmMessages,
			},
			{ signal },
		);

		let fullText = "";
		let finalMessage: unknown;
		for await (const ev of stream) {
			if (signal.aborted) break;
			if (ev.type === "text_delta" && ev.delta) {
				fullText += ev.delta;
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
