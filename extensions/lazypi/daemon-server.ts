import { execFile, spawn, type ChildProcess } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, rmSync, statSync, watch, type FSWatcher } from "node:fs";
import net from "node:net";
import { hostname as osHostname } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { promisify } from "node:util";
import { loadSkills } from "@earendil-works/pi-coding-agent";
import { buildContextTreemapSnapshot } from "./context-treemap.ts";
import {
	DAEMON_ERR_INTERNAL,
	DAEMON_ERR_INVALID_PARAMS,
	DAEMON_ERR_INVALID_REQUEST,
	DAEMON_ERR_METHOD_NOT_FOUND,
	DAEMON_ERR_PARSE,
	DAEMON_ERR_REMOTE_OFFLINE,
	DAEMON_ERR_UNAUTHORIZED,
	DAEMON_MAX_FRAME_BYTES,
	DAEMON_PROTOCOL_VERSION,
	buildRpcError,
	buildRpcNotification,
	buildRpcResult,
	encodeNdjsonFrame,
	isDaemonHostLocal,
	resolveDefaultDaemonDir,
	resolveDefaultDaemonMetaPath,
	resolveDefaultDaemonSocketPath,
	type DaemonClientRegistration,
	type DaemonMetaRecord,
	type DaemonRpcNotification,
	type RemoteDeviceConfig,
} from "./daemon-protocol.ts";
import { DiffReviewStore, formatReviewBatchPrompt, parseDiffHunks } from "./diff-review.ts";
import { loadForkPreviewCheckpointsAsync, renameForkSession } from "./forks.ts";
import { writeJsonAtomic } from "./fs-utils.ts";
import { parseMultiFileGitDiff, readGitSummary } from "./git.ts";
import { HerdrBridge, resolveHerdrSocketPath } from "./herdr-bridge.ts";
import { distillHandoffContext, formatHandoffSeedPrompt, searchHandoffSuggestions } from "./handoff.ts";
import { mergeLiveStreamCheckpoint, readLiveStreamSnapshotAsync, resolveLiveStreamDir, resolveLiveStreamPath } from "./live-stream-preview.ts";
import { cycleMcpExposure, readMcpConfigServers, writeMcpServerPatch } from "./mcp-store.ts";
import { createCard, listCards, loadKanbanBoard, moveCard, updateCard } from "./org-kanban.ts";
import { loadLazyPiConfig, resolveAgentDir, resolveConfigPath, saveLazyPiConfig } from "./persistence.ts";
import { analyzePresetApplyImpact } from "./preset-apply.ts";
import { SubagentPresetStore } from "./presets-store.ts";
import {
	QuotaTracker,
	formatResetCountdown,
	pickActiveFiveHourQuota,
	type ProviderQuotaSnapshot,
} from "./quota-tracker.ts";
import { RemoteDeviceManager, buildRemoteAttachCommand } from "./remote-transport.ts";
import {
	countThreadAttention,
	createFreshThreadSession,
	createParallelForkSession,
	listWorkspaceThreadTree,
	loadThreadStore,
	markThreadResolved,
	markThreadUnresolved,
	upsertThreadMetadata,
	writePendingThreadPrompt,
} from "./threads.ts";
import type { Checkpoint, FileDiffRecord, McpExposureMode, PresetThinkingLevel, SubagentPreset } from "./types.ts";

const execFileAsync = promisify(execFile);

export interface BtwTurnEntry {
	id: string;
	question: string;
	answer: string;
	createdAt: number;
	status: "done" | "error";
}

export interface LazyPiDaemonOptions {
	daemonDir?: string;
	socketPath?: string;
	tcpHost?: string;
	tcpPort?: number;
	authToken?: string;
	cwd?: string;
	agentDir?: string;
	herdrBridge?: HerdrBridge;
	quotaTracker?: QuotaTracker;
	remoteManager?: RemoteDeviceManager;
	piBin?: string;
	herdrBin?: string;
	spawnFn?: typeof spawn;
	btwExecutor?: (input: { sessionPath?: string; question: string; cwd: string; checkpoints: Checkpoint[] }) => Promise<string>;
}

interface DaemonClientConn {
	id: string;
	socket: net.Socket;
	transport: "unix" | "tcp";
	authenticated: boolean;
	registration?: DaemonClientRegistration;
	buffer: Buffer;
	queue: Promise<void>;
	subscribedThreads: boolean;
	subscribedSessions: Set<string>;
	subscribedRemoteSessions: Map<string, Set<string>>;
}

interface SessionWatcherState {
	sessionPath: string;
	clients: Set<string>;
	jsonlWatcher?: FSWatcher;
	liveWatcher?: FSWatcher;
	pollTimer?: ReturnType<typeof setInterval>;
	debounceTimer?: ReturnType<typeof setTimeout>;
	lastFileSize: number;
	lastMtimeMs: number;
	lastLiveSig: string;
}

interface ManagedPiRpcProcess {
	sessionPath: string;
	cwd: string;
	proc: ChildProcess;
	startedAt: number;
	pid?: number;
}

function sendUnixRpcOnce(socketPath: string, method: string, params: Record<string, unknown>, timeoutMs = 4000): Promise<unknown> {
	return new Promise((resolvePromise, reject) => {
		const sock = net.createConnection(socketPath);
		let buf = Buffer.alloc(0);
		let settled = false;
		const finish = (err: Error | null, res?: unknown) => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			try { sock.destroy(); } catch {}
			if (err) reject(err);
			else resolvePromise(res);
		};
		const timer = setTimeout(() => finish(new Error("IPC request timed out")), timeoutMs);
		sock.once("error", (err) => finish(err));
		sock.once("connect", () => {
			sock.write(encodeNdjsonFrame({ jsonrpc: "2.0", id: 1, method, params }));
		});
		sock.on("data", (chunk: Buffer) => {
			buf = Buffer.concat([buf, chunk]);
			const nl = buf.indexOf(0x0a);
			if (nl === -1) return;
			const line = buf.subarray(0, nl).toString("utf8").trim();
			try {
				const msg = JSON.parse(line) as { result?: unknown; error?: { message?: string } };
				if (msg.error) finish(new Error(msg.error.message || "IPC error"));
				else finish(null, msg.result);
			} catch (err) {
				finish(err instanceof Error ? err : new Error(String(err)));
			}
		});
	});
}

export class LazyPiDaemonServer {
	private readonly daemonDir: string;
	private readonly socketPath: string;
	private readonly metaPath: string;
	private readonly tcpHost?: string;
	private readonly tcpPort?: number;
	private readonly authToken?: string;
	private readonly defaultCwd: string;
	private readonly agentDir: string;
	private readonly herdrBridge: HerdrBridge;
	private readonly quotaTracker: QuotaTracker;
	private readonly remoteManager: RemoteDeviceManager;
	private readonly piBin: string;
	private readonly herdrBin: string;
	private readonly spawnFn: typeof spawn;
	private readonly btwExecutor?: LazyPiDaemonOptions["btwExecutor"];

	private unixServer: net.Server | null = null;
	private tcpServer: net.Server | null = null;
	private boundTcpPort?: number;
	private startedAt = 0;
	private clientSeq = 0;
	private readonly clients = new Map<string, DaemonClientConn>();
	private readonly sessionWatchers = new Map<string, SessionWatcherState>();
	private readonly managedPiProcs = new Map<string, ManagedPiRpcProcess>();
	private readonly reviewStores = new Map<string, DiffReviewStore>();
	private readonly btwHistory = new Map<string, BtwTurnEntry[]>();
	private readonly btwAbortControllers = new Map<string, AbortController>();
	private readonly appliedPresets = new Map<string, { name: string; appliedAt: number }>();
	private threadsPollTimer?: ReturnType<typeof setInterval>;
	private lastThreadsDigest = "";

	constructor(options: LazyPiDaemonOptions = {}) {
		this.daemonDir = options.daemonDir ?? resolveDefaultDaemonDir();
		this.socketPath = options.socketPath ?? resolveDefaultDaemonSocketPath(this.daemonDir);
		this.metaPath = resolveDefaultDaemonMetaPath(this.daemonDir);
		this.tcpHost = options.tcpHost;
		this.tcpPort = options.tcpPort;
		this.authToken = options.authToken?.trim() || undefined;
		this.defaultCwd = options.cwd ?? process.cwd();
		this.agentDir = options.agentDir ?? resolveAgentDir();
		this.herdrBridge = options.herdrBridge ?? new HerdrBridge();
		this.quotaTracker = options.quotaTracker ?? new QuotaTracker();
		this.piBin = options.piBin ?? "pi";
		this.herdrBin = options.herdrBin ?? "herdr";
		this.spawnFn = options.spawnFn ?? spawn;
		this.btwExecutor = options.btwExecutor;
		this.remoteManager = options.remoteManager ?? new RemoteDeviceManager({
			daemonDir: this.daemonDir,
			onNotification: (hostId, notif) => this.handleRemoteNotification(hostId, notif),
			onStatusChange: (status) => this.broadcastNotification("remote.status", { status }),
		});
	}

	getSocketPath(): string {
		return this.socketPath;
	}

	getTcpPort(): number | undefined {
		return this.boundTcpPort;
	}

	getRemoteManager(): RemoteDeviceManager {
		return this.remoteManager;
	}

	async start(): Promise<DaemonMetaRecord> {
		if (this.unixServer) return this.buildMeta();
		mkdirSync(dirname(this.socketPath), { recursive: true, mode: 0o700 });
		mkdirSync(this.daemonDir, { recursive: true, mode: 0o700 });
		try { rmSync(this.socketPath, { force: true }); } catch {}

		this.startedAt = Date.now();
		this.unixServer = net.createServer((sock) => this.handleConnection(sock, "unix"));
		await new Promise<void>((resolvePromise, reject) => {
			this.unixServer!.once("error", reject);
			this.unixServer!.listen(this.socketPath, () => {
				try { chmodSync(this.socketPath, 0o600); } catch {}
				resolvePromise();
			});
		});

		if (this.tcpHost || typeof this.tcpPort === "number") {
			this.tcpServer = net.createServer((sock) => this.handleConnection(sock, "tcp"));
			await new Promise<void>((resolvePromise, reject) => {
				this.tcpServer!.once("error", reject);
				this.tcpServer!.listen(this.tcpPort ?? 0, this.tcpHost ?? "127.0.0.1", () => {
					const addr = this.tcpServer!.address();
					if (addr && typeof addr === "object") this.boundTcpPort = addr.port;
					resolvePromise();
				});
			});
		}

		const meta = this.buildMeta();
		writeJsonAtomic(this.metaPath, meta);
		return meta;
	}

	async stop(): Promise<void> {
		if (this.threadsPollTimer) {
			clearInterval(this.threadsPollTimer);
			this.threadsPollTimer = undefined;
		}
		for (const watcher of this.sessionWatchers.values()) {
			this.closeSessionWatcher(watcher);
		}
		this.sessionWatchers.clear();
		for (const managed of this.managedPiProcs.values()) {
			try { managed.proc.kill("SIGTERM"); } catch {}
		}
		this.managedPiProcs.clear();
		await this.remoteManager.stopAll();
		for (const client of this.clients.values()) {
			try { client.socket.destroy(); } catch {}
		}
		this.clients.clear();
		if (this.unixServer) {
			const s = this.unixServer;
			this.unixServer = null;
			await new Promise<void>((r) => s.close(() => r()));
		}
		if (this.tcpServer) {
			const s = this.tcpServer;
			this.tcpServer = null;
			await new Promise<void>((r) => s.close(() => r()));
		}
		try { rmSync(this.socketPath, { force: true }); } catch {}
		try { rmSync(this.metaPath, { force: true }); } catch {}
	}

	private buildMeta(): DaemonMetaRecord {
		return {
			pid: process.pid,
			version: DAEMON_PROTOCOL_VERSION,
			socketPath: this.socketPath,
			tcpHost: this.tcpHost,
			tcpPort: this.boundTcpPort,
			hostname: osHostname(),
			cwd: this.defaultCwd,
			startedAt: this.startedAt,
			tokenRequired: Boolean(this.authToken),
		};
	}

	private handleConnection(socket: net.Socket, transport: "unix" | "tcp"): void {
		const id = `c-${++this.clientSeq}`;
		const conn: DaemonClientConn = {
			id,
			socket,
			transport,
			authenticated: transport === "unix" || !this.authToken,
			buffer: Buffer.alloc(0),
			queue: Promise.resolve(),
			subscribedThreads: false,
			subscribedSessions: new Set(),
			subscribedRemoteSessions: new Map(),
		};
		this.clients.set(id, conn);

		socket.on("data", (chunk: Buffer) => {
			conn.buffer = Buffer.concat([conn.buffer, chunk]);
			if (conn.buffer.length > DAEMON_MAX_FRAME_BYTES) {
				this.sendRaw(conn, buildRpcError(null, DAEMON_ERR_INVALID_REQUEST, "Frame exceeds max size"));
				socket.destroy();
				return;
			}
			while (true) {
				const nl = conn.buffer.indexOf(0x0a);
				if (nl === -1) break;
				const line = conn.buffer.subarray(0, nl).toString("utf8").trim();
				conn.buffer = conn.buffer.subarray(nl + 1);
				if (!line) continue;
				conn.queue = conn.queue.then(() => this.processLine(conn, line)).catch(() => {});
			}
		});

		socket.on("close", () => this.cleanupClient(conn));
		socket.on("error", () => {});
	}

	private cleanupClient(conn: DaemonClientConn): void {
		this.clients.delete(conn.id);
		for (const sessionPath of conn.subscribedSessions) {
			const watcher = this.sessionWatchers.get(sessionPath);
			if (!watcher) continue;
			watcher.clients.delete(conn.id);
			if (watcher.clients.size === 0) {
				this.closeSessionWatcher(watcher);
				this.sessionWatchers.delete(sessionPath);
			}
		}
		for (const [hostId, sessions] of conn.subscribedRemoteSessions) {
			for (const sessionPath of sessions) {
				void this.remoteManager.request(hostId, "thread.unsubscribe", { sessionPath }, 2000).catch(() => {});
			}
		}
		this.updateThreadsPollLoop();
	}

	private sendRaw(conn: DaemonClientConn, payload: unknown): void {
		if (conn.socket.destroyed) return;
		try {
			conn.socket.write(encodeNdjsonFrame(payload));
		} catch {}
	}

	private broadcastNotification(method: string, params: Record<string, unknown>, filter?: (c: DaemonClientConn) => boolean): void {
		const frame = encodeNdjsonFrame(buildRpcNotification(method, params));
		for (const c of this.clients.values()) {
			if (!c.authenticated || c.socket.destroyed) continue;
			if (filter && !filter(c)) continue;
			try { c.socket.write(frame); } catch {}
		}
	}

	private handleRemoteNotification(hostId: string, notif: DaemonRpcNotification): void {
		const params: Record<string, unknown> = { ...(notif.params ?? {}), hostId };
		if (notif.method === "threads.updated") {
			this.broadcastNotification("threads.updated", params, (c) => c.subscribedThreads);
			return;
		}
		if (notif.method === "thread.live" || notif.method === "thread.checkpointDelta") {
			const sp = typeof params.sessionPath === "string" ? params.sessionPath : "";
			this.broadcastNotification(notif.method, params, (c) => c.subscribedRemoteSessions.get(hostId)?.has(sp) === true);
			return;
		}
		this.broadcastNotification(notif.method, params);
	}

	private async processLine(conn: DaemonClientConn, line: string): Promise<void> {
		let parsed: Record<string, unknown>;
		try {
			parsed = JSON.parse(line) as Record<string, unknown>;
		} catch {
			this.sendRaw(conn, buildRpcError(null, DAEMON_ERR_PARSE, "Invalid JSON"));
			return;
		}
		if (!parsed || typeof parsed !== "object" || typeof parsed.method !== "string") {
			this.sendRaw(conn, buildRpcError((parsed?.id as string | number | null) ?? null, DAEMON_ERR_INVALID_REQUEST, "Missing method"));
			return;
		}
		const id = (typeof parsed.id === "string" || typeof parsed.id === "number" || parsed.id === null) ? parsed.id : undefined;
		const method = parsed.method;
		const params = (parsed.params && typeof parsed.params === "object") ? (parsed.params as Record<string, unknown>) : {};

		if (!conn.authenticated && method !== "client.register" && method !== "daemon.ping") {
			if (id !== undefined) this.sendRaw(conn, buildRpcError(id, DAEMON_ERR_UNAUTHORIZED, "Authentication required"));
			return;
		}

		try {
			const result = await this.dispatch(conn, method, params);
			if (id !== undefined) this.sendRaw(conn, buildRpcResult(id, result));
		} catch (err) {
			const msg = err instanceof Error ? err.message : String(err);
			const code = (err as { rpcCode?: number })?.rpcCode ?? DAEMON_ERR_INTERNAL;
			if (id !== undefined) this.sendRaw(conn, buildRpcError(id, code, msg));
		}
	}

	private rpcError(code: number, message: string): Error {
		const err = new Error(message) as Error & { rpcCode: number };
		err.rpcCode = code;
		return err;
	}

	private async dispatch(conn: DaemonClientConn, method: string, params: Record<string, unknown>): Promise<unknown> {
		const hostId = typeof params.hostId === "string" ? params.hostId.trim() : "";
		if (!isDaemonHostLocal(hostId) && !method.startsWith("remote.") && !method.startsWith("daemon.") && method !== "client.register" && method !== "threads.list") {
			return this.proxyToRemote(conn, hostId, method, params);
		}

		switch (method) {
			case "daemon.ping":
			case "ping":
				return { ok: true, pong: true, pid: process.pid, version: DAEMON_PROTOCOL_VERSION, hostname: osHostname(), time: Date.now() };
			case "client.register":
				return this.handleClientRegister(conn, params);
			case "daemon.info":
			case "session.info":
				return this.handleDaemonInfo();
			case "herdr.status":
				return this.handleHerdrStatus();
			case "herdr.snapshot":
				return { snapshot: await this.herdrBridge.getSnapshot() };
			case "herdr.ensure":
				return this.handleHerdrEnsure(params);
			case "session.spawn":
				return this.handleSessionSpawn(params);
			case "session.ensure":
				return this.handleSessionEnsure(params);
			case "threads.list":
				return this.handleThreadsList(params);
			case "threads.subscribe":
				conn.subscribedThreads = true;
				this.updateThreadsPollLoop();
				return { ok: true };
			case "threads.unsubscribe":
				conn.subscribedThreads = false;
				this.updateThreadsPollLoop();
				return { ok: true };
			case "thread.checkpoints":
				return this.handleThreadCheckpoints(params);
			case "thread.subscribe":
				return this.handleThreadSubscribe(conn, params);
			case "thread.unsubscribe":
				return this.handleThreadUnsubscribe(conn, params);
			case "thread.rename":
				return this.handleThreadRename(params);
			case "thread.resolve":
				return this.handleThreadResolve(params, true);
			case "thread.unresolve":
				return this.handleThreadResolve(params, false);
			case "thread.fork":
				return this.handleThreadFork(params);
			case "thread.prompt":
			case "prompt.send":
			case "prompt.insert":
				return this.handleThreadPrompt(method, params);
			case "thread.abort":
				return this.handleThreadAbort(params);
			case "diff.get":
				return this.handleDiffGet(params);
			case "diff.comments.list":
				return this.handleDiffCommentsList(params);
			case "diff.comments.add":
				return this.handleDiffCommentsAdd(params);
			case "diff.comments.update":
				return this.handleDiffCommentsUpdate(params);
			case "diff.comments.delete":
				return this.handleDiffCommentsDelete(params);
			case "diff.comments.clear":
				return this.handleDiffCommentsClear(params);
			case "diff.comments.submit":
				return this.handleDiffCommentsSubmit(params);
			case "kanban.list":
				return this.handleKanbanList(params);
			case "kanban.create":
				return this.handleKanbanCreate(params);
			case "kanban.move":
				return this.handleKanbanMove(params);
			case "kanban.update":
				return this.handleKanbanUpdate(params);
			case "btw.history":
				return { turns: this.btwHistory.get(this.sessionKey(params.sessionPath)) ?? [] };
			case "btw.clear":
				this.btwHistory.delete(this.sessionKey(params.sessionPath));
				return { ok: true };
			case "btw.abort":
				return this.handleBtwAbort(params);
			case "btw.ask":
				return this.handleBtwAsk(params);
			case "btw.promote":
				return this.handleBtwPromote(params);
			case "quota.status":
				return this.handleQuotaStatus(params);
			case "context.treemap":
				return this.handleContextTreemap(params);
			case "extensions.list":
				return this.handleExtensionsList(params);
			case "extensions.toggle":
				return this.handleExtensionsToggle(params);
			case "presets.list":
				return this.handlePresetsList(params);
			case "presets.save":
				return this.handlePresetsSave(params);
			case "presets.delete":
				return this.handlePresetsDelete(params);
			case "presets.applyImpact":
				return this.handlePresetsApplyImpact(params);
			case "presets.apply":
				return this.handlePresetsApply(params);
			case "presets.revert":
				return this.handlePresetsRevert(params);
			case "handoff.suggest":
				return this.handleHandoffSuggest(params);
			case "handoff.execute":
				return this.handleHandoffExecute(params);
			case "remote.hosts.list":
			case "remote.hosts.status":
				return { devices: this.remoteManager.getStatuses() };
			case "remote.hosts.add":
				return { device: this.remoteManager.addOrUpdateDevice(params as Partial<RemoteDeviceConfig>) };
			case "remote.hosts.remove":
				return { ok: await this.remoteManager.removeDevice(String(params.id ?? params.hostId ?? "")) };
			case "remote.hosts.connect":
				return { status: await this.remoteManager.connect(String(params.id ?? params.hostId ?? "")) };
			case "remote.hosts.disconnect":
				await this.remoteManager.disconnect(String(params.id ?? params.hostId ?? ""));
				return { ok: true };
			case "remote.attachCommand":
				return this.handleRemoteAttachCommand(params);
			default:
				throw this.rpcError(DAEMON_ERR_METHOD_NOT_FOUND, `Unknown daemon method: ${method}`);
		}
	}

	private async proxyToRemote(conn: DaemonClientConn, hostId: string, method: string, params: Record<string, unknown>): Promise<unknown> {
		const status = this.remoteManager.getStatus(hostId);
		if (!status || status.state !== "connected") {
			throw this.rpcError(DAEMON_ERR_REMOTE_OFFLINE, `Remote device "${hostId}" is offline`);
		}
		if (method === "thread.subscribe" && typeof params.sessionPath === "string") {
			let set = conn.subscribedRemoteSessions.get(hostId);
			if (!set) {
				set = new Set();
				conn.subscribedRemoteSessions.set(hostId, set);
			}
			set.add(params.sessionPath);
		} else if (method === "thread.unsubscribe" && typeof params.sessionPath === "string") {
			conn.subscribedRemoteSessions.get(hostId)?.delete(params.sessionPath);
		}
		return this.remoteManager.request(hostId, method, params, 15_000);
	}

	private handleClientRegister(conn: DaemonClientConn, params: Record<string, unknown>): Record<string, unknown> {
		if (this.authToken && conn.transport === "tcp") {
			const provided = typeof params.token === "string" ? params.token.trim() : "";
			if (provided !== this.authToken) {
				throw this.rpcError(DAEMON_ERR_UNAUTHORIZED, "Invalid daemon auth token");
			}
		}
		conn.authenticated = true;
		const kind = params.clientKind;
		const clientKind: DaemonClientRegistration["clientKind"] =
			kind === "tui" || kind === "cli" || kind === "remote-relay" ? kind : "tui";
		conn.registration = {
			clientKind,
			name: typeof params.name === "string" ? params.name : undefined,
			version: typeof params.version === "string" ? params.version : undefined,
			capabilities: Array.isArray(params.capabilities) ? params.capabilities.map(String) : undefined,
		};
		return {
			ok: true,
			clientId: conn.id,
			hostname: osHostname(),
			version: DAEMON_PROTOCOL_VERSION,
			socketPath: this.socketPath,
		};
	}

	private async handleDaemonInfo(): Promise<Record<string, unknown>> {
		const herdrSnap = await this.herdrBridge.getSnapshot().catch(() => null);
		return {
			...this.buildMeta(),
			clients: Array.from(this.clients.values()).map((c) => ({
				id: c.id,
				transport: c.transport,
				kind: c.registration?.clientKind ?? "unknown",
				name: c.registration?.name,
			})),
			herdr: {
				socketPath: resolveHerdrSocketPath(),
				running: herdrSnap !== null,
				paneCount: herdrSnap?.panes.length ?? 0,
				agentCount: herdrSnap?.agents.length ?? 0,
			},
			managedPiCount: this.managedPiProcs.size,
			remotes: this.remoteManager.getStatuses(),
		};
	}

	private async handleHerdrStatus(): Promise<Record<string, unknown>> {
		const socketPath = resolveHerdrSocketPath();
		const snapshot = await this.herdrBridge.getSnapshot().catch(() => null);
		return {
			available: snapshot !== null || existsSync(socketPath),
			running: snapshot !== null,
			socketPath,
			snapshot,
		};
	}

	private async handleHerdrEnsure(params: Record<string, unknown>): Promise<Record<string, unknown>> {
		const existing = await this.herdrBridge.getSnapshot().catch(() => null);
		if (existing) {
			return { ok: true, started: false, running: true, snapshot: existing };
		}
		const sessionName = typeof params.session === "string" && params.session.trim() ? params.session.trim() : "lazypi";
		const cwd = typeof params.cwd === "string" && params.cwd.trim() ? params.cwd.trim() : this.defaultCwd;
		try {
			const child = this.spawnFn(this.herdrBin, ["--session", sessionName, "--detach"], {
				cwd,
				detached: true,
				stdio: "ignore",
			});
			child.unref();
		} catch (err) {
			return { ok: false, started: false, running: false, error: err instanceof Error ? err.message : String(err) };
		}
		const deadline = Date.now() + 4500;
		while (Date.now() < deadline) {
			const snap = await this.herdrBridge.getSnapshot().catch(() => null);
			if (snap) return { ok: true, started: true, running: true, snapshot: snap };
			await new Promise((r) => setTimeout(r, 150));
		}
		return { ok: false, started: true, running: false, error: "Timed out waiting for Herdr daemon socket" };
	}

	private async handleSessionSpawn(params: Record<string, unknown>): Promise<Record<string, unknown>> {
		const cwd = resolve(typeof params.cwd === "string" && params.cwd.trim() ? params.cwd.trim() : this.defaultCwd);
		const name = typeof params.name === "string" && params.name.trim() ? params.name.trim() : "New thread";
		const prompt = typeof params.prompt === "string" && params.prompt.trim() ? params.prompt.trim() : undefined;
		const preferHerdr = params.preferHerdr !== false;
		const ensureHerdr = params.ensureHerdr !== false;

		let targetCwd = cwd;
		let worktreeBranch: string | undefined;
		let worktreePath: string | undefined;
		let herdrSnap = preferHerdr ? await this.herdrBridge.getSnapshot().catch(() => null) : null;
		if (preferHerdr && !herdrSnap && ensureHerdr) {
			const ensured = await this.handleHerdrEnsure({ cwd }) as { running?: boolean; snapshot?: unknown };
			if (ensured.running) herdrSnap = (ensured.snapshot as typeof herdrSnap) ?? null;
		}

		if (typeof params.worktree === "string" && params.worktree.trim() && herdrSnap) {
			worktreeBranch = params.worktree.trim();
			const wt = await this.herdrBridge.createWorktree({ cwd, branch: worktreeBranch, label: name });
			if (wt.ok && wt.worktreePath) {
				targetCwd = wt.worktreePath;
				worktreePath = wt.worktreePath;
			}
		}

		const slug = `--${targetCwd.replace(/^\/+/, "").replace(/\//g, "-")}--`;
		const defaultSessionDir = join(this.agentDir, "sessions", slug);
		const created = createFreshThreadSession({
			name,
			targetCwd,
			sessionDir: typeof params.sessionDir === "string" && params.sessionDir.trim() ? params.sessionDir : defaultSessionDir,
			worktreeBranch,
			worktreePath,
		});
		if (!created.ok || !created.sessionPath) {
			throw this.rpcError(DAEMON_ERR_INTERNAL, created.error || "Failed to allocate session");
		}
		const sessionPath = created.sessionPath;

		if (prompt) {
			writePendingThreadPrompt(loadThreadStore(), {
				id: `daemon-${Date.now()}`,
				targetSessionPath: sessionPath,
				text: prompt,
				mode: "prompt",
				createdAt: Date.now(),
			});
		}

		if (preferHerdr && herdrSnap) {
			const tab = await this.herdrBridge.spawnSessionInNewTab({
				cwd: targetCwd,
				sessionPath,
				label: created.name,
				focus: params.focus === true,
			});
			if (tab.ok) {
				this.broadcastNotification("threads.updated", { reason: "session.spawn", sessionPath }, (c) => c.subscribedThreads);
				return {
					ok: true,
					mode: "herdr",
					sessionPath,
					cwd: targetCwd,
					name: created.name,
					tabId: tab.tabId,
					paneId: tab.paneId,
				};
			}
		}

		const managed = this.spawnManagedPiRpc(sessionPath, targetCwd);
		if (prompt && managed.proc.stdin && !managed.proc.stdin.destroyed) {
			managed.proc.stdin.write(encodeNdjsonFrame({ type: "prompt", message: prompt }));
		}
		this.broadcastNotification("threads.updated", { reason: "session.spawn", sessionPath }, (c) => c.subscribedThreads);
		return {
			ok: true,
			mode: "pi-rpc",
			sessionPath,
			cwd: targetCwd,
			name: created.name,
			pid: managed.pid,
		};
	}

	private async handleSessionEnsure(params: Record<string, unknown>): Promise<Record<string, unknown>> {
		const cwd = resolve(typeof params.cwd === "string" && params.cwd.trim() ? params.cwd.trim() : this.defaultCwd);
		for (const managed of this.managedPiProcs.values()) {
			if (resolve(managed.cwd) === cwd && !managed.proc.killed) {
				return {
					ok: true,
					reused: true,
					mode: "pi-rpc",
					sessionPath: managed.sessionPath,
					cwd: managed.cwd,
					pid: managed.pid,
				};
			}
		}
		return this.handleSessionSpawn(params);
	}

	private spawnManagedPiRpc(sessionPath: string, cwd: string): ManagedPiRpcProcess {
		const existing = this.managedPiProcs.get(sessionPath);
		if (existing && !existing.proc.killed) return existing;
		const proc = this.spawnFn(this.piBin, ["--mode", "rpc", "--session", sessionPath], {
			cwd,
			stdio: ["pipe", "pipe", "pipe"],
		});
		const record: ManagedPiRpcProcess = {
			sessionPath,
			cwd,
			proc,
			startedAt: Date.now(),
			pid: proc.pid,
		};
		this.managedPiProcs.set(sessionPath, record);
		proc.once("exit", () => {
			if (this.managedPiProcs.get(sessionPath) === record) {
				this.managedPiProcs.delete(sessionPath);
			}
		});
		return record;
	}

	private async handleThreadsList(params: Record<string, unknown>): Promise<Record<string, unknown>> {
		const cwd = typeof params.cwd === "string" && params.cwd.trim() ? params.cwd.trim() : this.defaultCwd;
		const includeRemote = params.includeRemote !== false;
		const herdrSnapshot = await this.herdrBridge.getSnapshot().catch(() => null);
		const localNodes = await listWorkspaceThreadTree({
			cwd,
			agentDir: this.agentDir,
			herdrSnapshot,
			includeAllProjects: params.includeAllProjects !== false,
		});
		const taggedLocal = localNodes.map((n) => ({ ...n, hostId: "local", hostLabel: osHostname() }));
		const remoteGroups = includeRemote ? await this.remoteManager.collectRemoteThreads(cwd) : [];
		const remoteNodes: Array<Record<string, unknown>> = [];
		for (const group of remoteGroups) {
			for (const node of group.nodes) {
				if (node && typeof node === "object") {
					remoteNodes.push({ ...(node as Record<string, unknown>), hostId: group.hostId, hostLabel: group.label });
				}
			}
		}
		const attention = countThreadAttention(localNodes, cwd);
		return {
			hostname: osHostname(),
			cwd,
			attention,
			nodes: [...taggedLocal, ...remoteNodes],
			remotes: this.remoteManager.getStatuses(),
		};
	}

	private updateThreadsPollLoop(): void {
		const anySubscribed = Array.from(this.clients.values()).some((c) => c.subscribedThreads);
		if (anySubscribed && !this.threadsPollTimer) {
			this.threadsPollTimer = setInterval(() => {
				void this.pollThreadsDelta();
			}, 1500);
			this.threadsPollTimer.unref?.();
		} else if (!anySubscribed && this.threadsPollTimer) {
			clearInterval(this.threadsPollTimer);
			this.threadsPollTimer = undefined;
		}
	}

	private async pollThreadsDelta(): Promise<void> {
		try {
			const res = await this.handleThreadsList({ cwd: this.defaultCwd, includeRemote: true }) as { nodes: Array<{ sessionPath?: string; status?: string; modifiedMs?: number; hostId?: string }> };
			const digest = res.nodes.map((n) => `${n.hostId}:${n.sessionPath}:${n.status}:${n.modifiedMs}`).join("|");
			if (digest !== this.lastThreadsDigest) {
				this.lastThreadsDigest = digest;
				this.broadcastNotification("threads.updated", { ...res }, (c) => c.subscribedThreads);
			}
		} catch {}
	}

	private async handleThreadCheckpoints(params: Record<string, unknown>): Promise<Record<string, unknown>> {
		const sessionPath = String(params.sessionPath ?? "").trim();
		if (!sessionPath) throw this.rpcError(DAEMON_ERR_INVALID_PARAMS, "Missing sessionPath");
		const force = params.force === true;
		const base = await loadForkPreviewCheckpointsAsync(sessionPath, 0, force);
		const liveSnap = await readLiveStreamSnapshotAsync(sessionPath);
		const checkpoints = mergeLiveStreamCheckpoint(base, liveSnap);
		let fileSize = 0;
		let mtimeMs = 0;
		try {
			const st = statSync(sessionPath);
			fileSize = st.size;
			mtimeMs = st.mtimeMs;
		} catch {}
		return {
			sessionPath,
			checkpoints,
			liveActive: liveSnap !== null,
			fileSize,
			mtimeMs,
		};
	}

	private async handleThreadSubscribe(conn: DaemonClientConn, params: Record<string, unknown>): Promise<Record<string, unknown>> {
		const sessionPath = String(params.sessionPath ?? "").trim();
		if (!sessionPath) throw this.rpcError(DAEMON_ERR_INVALID_PARAMS, "Missing sessionPath");
		conn.subscribedSessions.add(sessionPath);
		let watcher = this.sessionWatchers.get(sessionPath);
		if (!watcher) {
			watcher = this.createSessionWatcher(sessionPath);
			this.sessionWatchers.set(sessionPath, watcher);
		}
		watcher.clients.add(conn.id);
		const initial = await this.handleThreadCheckpoints({ sessionPath, force: true });
		return { ok: true, ...initial };
	}

	private handleThreadUnsubscribe(conn: DaemonClientConn, params: Record<string, unknown>): Record<string, unknown> {
		const sessionPath = String(params.sessionPath ?? "").trim();
		conn.subscribedSessions.delete(sessionPath);
		const watcher = this.sessionWatchers.get(sessionPath);
		if (watcher) {
			watcher.clients.delete(conn.id);
			if (watcher.clients.size === 0) {
				this.closeSessionWatcher(watcher);
				this.sessionWatchers.delete(sessionPath);
			}
		}
		return { ok: true };
	}

	private createSessionWatcher(sessionPath: string): SessionWatcherState {
		let lastFileSize = 0;
		let lastMtimeMs = 0;
		try {
			const st = statSync(sessionPath);
			lastFileSize = st.size;
			lastMtimeMs = st.mtimeMs;
		} catch {}

		const state: SessionWatcherState = {
			sessionPath,
			clients: new Set(),
			lastFileSize,
			lastMtimeMs,
			lastLiveSig: "",
		};

		const trigger = () => {
			if (state.debounceTimer) return;
			state.debounceTimer = setTimeout(() => {
				state.debounceTimer = undefined;
				void this.checkSessionChanges(state);
			}, 110);
		};

		try {
			if (existsSync(sessionPath)) {
				state.jsonlWatcher = watch(sessionPath, { persistent: false }, trigger);
			}
		} catch {}
		try {
			const liveDir = resolveLiveStreamDir(sessionPath);
			if (existsSync(liveDir)) {
				state.liveWatcher = watch(liveDir, { persistent: false }, trigger);
			}
		} catch {}
		state.pollTimer = setInterval(() => {
			void this.checkSessionChanges(state);
		}, 350);
		state.pollTimer.unref?.();
		return state;
	}

	private closeSessionWatcher(state: SessionWatcherState): void {
		if (state.debounceTimer) clearTimeout(state.debounceTimer);
		if (state.pollTimer) clearInterval(state.pollTimer);
		try { state.jsonlWatcher?.close(); } catch {}
		try { state.liveWatcher?.close(); } catch {}
	}

	private async checkSessionChanges(state: SessionWatcherState): Promise<void> {
		if (state.clients.size === 0) return;
		const filter = (c: DaemonClientConn) => state.clients.has(c.id);
		const livePath = resolveLiveStreamPath(state.sessionPath);
		let liveSig = "";
		let liveSnap = null;
		if (existsSync(livePath)) {
			liveSnap = await readLiveStreamSnapshotAsync(state.sessionPath);
			if (liveSnap) {
				liveSig = `${liveSnap.updatedAt}:${liveSnap.version}:${liveSnap.checkpoint.assistantText.length}:${liveSnap.checkpoint.tools.length}`;
			}
		}
		if (liveSig !== state.lastLiveSig) {
			state.lastLiveSig = liveSig;
			this.broadcastNotification("thread.live", {
				sessionPath: state.sessionPath,
				liveActive: liveSnap !== null,
				snapshot: liveSnap,
			}, filter);
		}

		let size = 0;
		let mtimeMs = 0;
		try {
			const st = statSync(state.sessionPath);
			size = st.size;
			mtimeMs = st.mtimeMs;
		} catch {
			return;
		}
		if (size !== state.lastFileSize || mtimeMs !== state.lastMtimeMs) {
			const prevSize = state.lastFileSize;
			state.lastFileSize = size;
			state.lastMtimeMs = mtimeMs;
			const base = await loadForkPreviewCheckpointsAsync(state.sessionPath, mtimeMs, true);
			const checkpoints = mergeLiveStreamCheckpoint(base, liveSnap);
			this.broadcastNotification("thread.checkpointDelta", {
				sessionPath: state.sessionPath,
				fromOffset: prevSize,
				fileSize: size,
				mtimeMs,
				liveActive: liveSnap !== null,
				checkpoints,
			}, filter);
		}
	}

	private handleThreadRename(params: Record<string, unknown>): Record<string, unknown> {
		const sessionPath = String(params.sessionPath ?? "").trim();
		const name = String(params.name ?? "").trim();
		if (!sessionPath || !name) throw this.rpcError(DAEMON_ERR_INVALID_PARAMS, "sessionPath and name required");
		const renamed = renameForkSession(sessionPath, name);
		upsertThreadMetadata(loadThreadStore(), sessionPath, { name });
		this.broadcastNotification("threads.updated", { reason: "thread.rename", sessionPath, name }, (c) => c.subscribedThreads);
		return { ok: renamed, sessionPath, name };
	}

	private handleThreadResolve(params: Record<string, unknown>, resolved: boolean): Record<string, unknown> {
		const sessionPath = String(params.sessionPath ?? "").trim();
		if (!sessionPath) throw this.rpcError(DAEMON_ERR_INVALID_PARAMS, "sessionPath required");
		const store = loadThreadStore();
		if (resolved) markThreadResolved(store, sessionPath);
		else markThreadUnresolved(store, sessionPath);
		this.broadcastNotification("threads.updated", { reason: resolved ? "thread.resolve" : "thread.unresolve", sessionPath }, (c) => c.subscribedThreads);
		return { ok: true, sessionPath, resolved };
	}

	private async handleThreadFork(params: Record<string, unknown>): Promise<Record<string, unknown>> {
		const sessionPath = String(params.sessionPath ?? "").trim();
		if (!sessionPath) throw this.rpcError(DAEMON_ERR_INVALID_PARAMS, "sessionPath required");
		const cwd = typeof params.cwd === "string" && params.cwd.trim() ? params.cwd.trim() : this.defaultCwd;
		const forkSlug = `--${cwd.replace(/^\/+/, "").replace(/\//g, "-")}--`;
		const forked = createParallelForkSession({
			sourceSessionFile: sessionPath,
			entryId: typeof params.entryId === "string" ? params.entryId : undefined,
			name: typeof params.name === "string" && params.name.trim() ? params.name.trim() : "Forked session",
			targetCwd: cwd,
			sessionDir: typeof params.sessionDir === "string" && params.sessionDir.trim() ? params.sessionDir : join(this.agentDir, "sessions", forkSlug),
		});
		if (!forked.ok || !forked.sessionPath) {
			throw this.rpcError(DAEMON_ERR_INTERNAL, forked.error || "Failed to fork session");
		}
		let mode = "file";
		if (params.spawn !== false) {
			const snap = await this.herdrBridge.getSnapshot().catch(() => null);
			if (snap) {
				const tab = await this.herdrBridge.spawnSessionInNewTab({
					cwd,
					sessionPath: forked.sessionPath,
					label: forked.name || "fork",
					focus: false,
				});
				if (tab.ok) mode = "herdr";
			}
		}
		this.broadcastNotification("threads.updated", { reason: "thread.fork", sessionPath: forked.sessionPath }, (c) => c.subscribedThreads);
		return { mode, ...forked };
	}

	private async handleThreadPrompt(method: string, params: Record<string, unknown>): Promise<Record<string, unknown>> {
		const text = String(params.text ?? "").trim();
		if (!text) throw this.rpcError(DAEMON_ERR_INVALID_PARAMS, "Missing prompt text");
		const mode = method === "prompt.insert"
			? "insert"
			: params.mode === "steer" || params.mode === "followUp" || params.mode === "insert"
				? params.mode
				: "send";
		const sessionPath = typeof params.sessionPath === "string" ? params.sessionPath.trim() : "";
		const cwd = typeof params.cwd === "string" && params.cwd.trim() ? params.cwd.trim() : this.defaultCwd;

		if (sessionPath && this.managedPiProcs.has(sessionPath)) {
			const managed = this.managedPiProcs.get(sessionPath)!;
			if (managed.proc.stdin && !managed.proc.stdin.destroyed) {
				const rpcType = mode === "steer" ? "steer" : mode === "followUp" ? "follow_up" : "prompt";
				managed.proc.stdin.write(encodeNdjsonFrame({ type: rpcType, message: text }));
				return { ok: true, routedVia: "pi-rpc", sessionPath, mode };
			}
		}

		const herdrSnap = await this.herdrBridge.getSnapshot().catch(() => null);
		if (herdrSnap) {
			const pane = herdrSnap.panes.find((p) =>
				(sessionPath && p.agent_session?.value && sessionPath.includes(p.agent_session.value)) ||
				(p.cwd && resolve(p.cwd) === resolve(cwd) && p.agent),
			);
			if (pane) {
				const ok = await this.herdrBridge.sendTextToPane(pane.pane_id, text, mode !== "insert");
				if (ok) return { ok: true, routedVia: "herdr-pane", paneId: pane.pane_id, mode };
			}
		}

		if (params.autoSpawn !== false) {
			const spawned = await this.handleSessionSpawn({ cwd, prompt: text, preferHerdr: true, ensureHerdr: true });
			return { ...spawned, routedVia: "auto-spawn", mode };
		}

		if (sessionPath) {
			const pendingMode = mode === "steer" || mode === "followUp" ? mode : "prompt";
			writePendingThreadPrompt(loadThreadStore(), { id: `daemon-${Date.now()}`, targetSessionPath: sessionPath, text, mode: pendingMode, createdAt: Date.now() });
			return { ok: true, routedVia: "pending-store", sessionPath, mode };
		}

		throw this.rpcError(DAEMON_ERR_INVALID_PARAMS, "No active target session found");
	}

	private async handleThreadAbort(params: Record<string, unknown>): Promise<Record<string, unknown>> {
		const sessionPath = typeof params.sessionPath === "string" ? params.sessionPath.trim() : "";
		if (sessionPath && this.managedPiProcs.has(sessionPath)) {
			const managed = this.managedPiProcs.get(sessionPath)!;
			if (managed.proc.stdin && !managed.proc.stdin.destroyed) {
				managed.proc.stdin.write(encodeNdjsonFrame({ type: "abort" }));
				return { ok: true, routedVia: "pi-rpc" };
			}
		}
		const herdrSnap = await this.herdrBridge.getSnapshot().catch(() => null);
		if (herdrSnap) {
			const pane = herdrSnap.panes.find((p) =>
				sessionPath && p.agent_session?.value && sessionPath.includes(p.agent_session.value),
			) ?? herdrSnap.agents[0];
			if (pane) {
				await execFileAsync(this.herdrBin, ["pane", "send-keys", pane.pane_id, "Escape"], { timeout: 3000 }).catch(() => {});
				return { ok: true, routedVia: "herdr-pane", paneId: pane.pane_id };
			}
		}
		return { ok: false, error: "No active running session matched to abort" };
	}

	private async handleDiffGet(params: Record<string, unknown>): Promise<Record<string, unknown>> {
		const scope = typeof params.scope === "string" ? params.scope : "checkpoint";
		const cwd = typeof params.cwd === "string" && params.cwd.trim() ? params.cwd.trim() : this.defaultCwd;
		const sessionPath = typeof params.sessionPath === "string" ? params.sessionPath.trim() : "";
		const checkpointId = typeof params.checkpointId === "string" ? params.checkpointId.trim() : "";

		let files: FileDiffRecord[] = [];
		if ((scope === "checkpoint" || scope === "turn") && sessionPath) {
			const checkpoints = await loadForkPreviewCheckpointsAsync(sessionPath, 0, false);
			const chosen = checkpointId
				? checkpoints.find((c) => c.id === checkpointId)
				: checkpoints[checkpoints.length - 1];
			files = chosen?.diffs ?? [];
		} else {
			const gitArgs = scope === "staged"
				? ["diff", "--cached", "--no-color", "-U3"]
				: scope === "all"
					? ["diff", "HEAD", "--no-color", "-U3"]
					: ["diff", "--no-color", "-U3"];
			try {
				const { stdout } = await execFileAsync("git", gitArgs, { cwd, maxBuffer: 8 * 1024 * 1024, timeout: 6000 });
				files = parseMultiFileGitDiff(stdout);
			} catch {
				files = [];
			}
		}

		const gitSummary = await readGitSummary(cwd).catch(() => undefined);
		const parsed = files.map((file) => ({
			...file,
			hunks: parseDiffHunks(file),
		}));
		return { scope, cwd, sessionPath, checkpointId, gitSummary, files: parsed };
	}

	private getReviewStore(sessionPath: unknown): DiffReviewStore {
		const key = this.sessionKey(sessionPath);
		let store = this.reviewStores.get(key);
		if (!store) {
			store = new DiffReviewStore();
			this.reviewStores.set(key, store);
		}
		return store;
	}

	private handleDiffCommentsList(params: Record<string, unknown>): Record<string, unknown> {
		const store = this.getReviewStore(params.sessionPath);
		return {
			comments: store.getComments({
				filePath: typeof params.filePath === "string" ? params.filePath : undefined,
				hunkIndex: typeof params.hunkIndex === "number" ? params.hunkIndex : undefined,
				includeSent: params.includeSent === true,
			}),
			pendingCount: store.getPendingCount(),
		};
	}

	private handleDiffCommentsAdd(params: Record<string, unknown>): Record<string, unknown> {
		const store = this.getReviewStore(params.sessionPath);
		const filePath = String(params.filePath ?? "").trim();
		const body = String(params.body ?? "").trim();
		if (!filePath || !body) throw this.rpcError(DAEMON_ERR_INVALID_PARAMS, "filePath and body required");
		const startLine = typeof params.startLine === "number" ? params.startLine : typeof params.lineStart === "number" ? params.lineStart : 1;
		const endLine = typeof params.endLine === "number" ? params.endLine : typeof params.lineEnd === "number" ? params.lineEnd : startLine;
		const comment = store.addComment({
			filePath,
			hunkIndex: typeof params.hunkIndex === "number" ? params.hunkIndex : 0,
			hunkHeader: typeof params.hunkHeader === "string" ? params.hunkHeader : "",
			startLine,
			endLine,
			snippet: typeof params.snippet === "string" ? params.snippet : "",
			body,
		});
		return { comment, pendingCount: store.getPendingCount() };
	}

	private handleDiffCommentsUpdate(params: Record<string, unknown>): Record<string, unknown> {
		const store = this.getReviewStore(params.sessionPath);
		const updated = store.updateComment(String(params.id ?? ""), String(params.body ?? ""));
		return { comment: updated, ok: Boolean(updated) };
	}

	private handleDiffCommentsDelete(params: Record<string, unknown>): Record<string, unknown> {
		const store = this.getReviewStore(params.sessionPath);
		const ok = store.deleteComment(String(params.id ?? ""));
		return { ok, pendingCount: store.getPendingCount() };
	}

	private handleDiffCommentsClear(params: Record<string, unknown>): Record<string, unknown> {
		const store = this.getReviewStore(params.sessionPath);
		const cleared = store.clearPending();
		return { ok: true, cleared };
	}

	private async handleDiffCommentsSubmit(params: Record<string, unknown>): Promise<Record<string, unknown>> {
		const store = this.getReviewStore(params.sessionPath);
		const pending = store.getComments({ includeSent: false });
		if (pending.length === 0) return { ok: false, error: "No pending review comments" };
		const prompt = formatReviewBatchPrompt(pending, {
			intro: typeof params.scope === "string" ? `Review comments (${params.scope}):` : undefined,
		});
		const sent = await this.handleThreadPrompt("thread.prompt", {
			sessionPath: params.sessionPath,
			cwd: params.cwd,
			text: prompt,
			mode: params.mode ?? "send",
			autoSpawn: params.autoSpawn,
		});
		store.markSent(pending.map((c) => c.id));
		return { ok: true, count: pending.length, prompt, routed: sent };
	}

	private handleKanbanList(params: Record<string, unknown>): Record<string, unknown> {
		const cwd = typeof params.cwd === "string" && params.cwd.trim() ? params.cwd.trim() : this.defaultCwd;
		const board = loadKanbanBoard({ cwd });
		const cards = listCards(board, params as Record<string, unknown>);
		const byStatus = new Map<string, typeof cards>();
		for (const card of cards) {
			const list = byStatus.get(card.status) ?? [];
			list.push(card);
			byStatus.set(card.status, list);
		}
		const columns = board.columns.map((col) => ({
			...col,
			name: col.label || col.keyword,
			title: col.label || col.keyword,
			cards: byStatus.get(col.keyword) ?? [],
		}));
		return { cwd, columns, cards, files: board.files, warnings: board.warnings };
	}

	private handleKanbanCreate(params: Record<string, unknown>): Record<string, unknown> {
		const cwd = typeof params.cwd === "string" && params.cwd.trim() ? params.cwd.trim() : this.defaultCwd;
		const board = loadKanbanBoard({ cwd });
		const title = String(params.title ?? "").trim();
		if (!title) throw this.rpcError(DAEMON_ERR_INVALID_PARAMS, "title required");
		const card = createCard({
			filePath: typeof params.filePath === "string" && params.filePath ? params.filePath : (board.files[0] ?? join(cwd, "tasks.org")),
			title,
			status: typeof params.status === "string" ? params.status : undefined,
			priority: params.priority === "A" || params.priority === "B" || params.priority === "C" ? params.priority : undefined,
			tags: Array.isArray(params.tags) ? params.tags.map(String) : undefined,
			body: typeof params.body === "string" ? params.body : undefined,
		}, { cwd });
		this.broadcastNotification("kanban.changed", { filePath: card.filePath, cardId: card.id, action: "create" });
		return { card };
	}

	private handleKanbanMove(params: Record<string, unknown>): Record<string, unknown> {
		const cwd = typeof params.cwd === "string" && params.cwd.trim() ? params.cwd.trim() : this.defaultCwd;
		const cardId = String(params.cardId ?? params.id ?? "").trim();
		const target = String(params.status ?? params.column ?? "").trim();
		if (!cardId || !target) throw this.rpcError(DAEMON_ERR_INVALID_PARAMS, "cardId and column/status required");
		const card = moveCard(cardId, target, { cwd });
		this.broadcastNotification("kanban.changed", { filePath: card.filePath, cardId: card.id, action: "move" });
		return { card };
	}

	private handleKanbanUpdate(params: Record<string, unknown>): Record<string, unknown> {
		const cwd = typeof params.cwd === "string" && params.cwd.trim() ? params.cwd.trim() : this.defaultCwd;
		const cardId = String(params.cardId ?? params.id ?? "").trim();
		if (!cardId) throw this.rpcError(DAEMON_ERR_INVALID_PARAMS, "cardId required");
		const card = updateCard(cardId, {
			title: typeof params.title === "string" ? params.title : undefined,
			status: typeof params.status === "string" ? params.status : undefined,
			priority: params.priority === "A" || params.priority === "B" || params.priority === "C" || params.priority === null
				? params.priority
				: undefined,
			tags: Array.isArray(params.tags) ? params.tags.map(String) : undefined,
			body: typeof params.body === "string" ? params.body : undefined,
		}, { cwd });
		this.broadcastNotification("kanban.changed", { filePath: card.filePath, cardId: card.id, action: "update" });
		return { card };
	}

	private handleBtwAbort(params: Record<string, unknown>): Record<string, unknown> {
		const key = this.sessionKey(params.sessionPath);
		const ac = this.btwAbortControllers.get(key);
		if (ac) {
			ac.abort();
			this.btwAbortControllers.delete(key);
			return { ok: true, aborted: true };
		}
		return { ok: true, aborted: false };
	}

	private async handleBtwAsk(params: Record<string, unknown>): Promise<Record<string, unknown>> {
		const question = String(params.question ?? "").trim();
		if (!question) throw this.rpcError(DAEMON_ERR_INVALID_PARAMS, "question required");
		const sessionPath = typeof params.sessionPath === "string" ? params.sessionPath.trim() : "";
		const cwd = typeof params.cwd === "string" && params.cwd.trim() ? params.cwd.trim() : this.defaultCwd;
		const key = this.sessionKey(sessionPath);
		const checkpoints = sessionPath ? await loadForkPreviewCheckpointsAsync(sessionPath, 0, false).catch(() => []) : [];

		const ac = new AbortController();
		this.btwAbortControllers.set(key, ac);
		let answer = "";
		let status: "done" | "error" = "done";
		try {
			if (this.btwExecutor) {
				answer = await this.btwExecutor({ sessionPath: sessionPath || undefined, question, cwd, checkpoints });
			} else {
				const contextDigest = checkpoints
					.slice(-4)
					.map((c) => `Turn #${c.index}: ${c.userPrompt.slice(0, 180)}\nReply: ${c.assistantText.slice(0, 280)}`)
					.join("\n---\n");
				const prompt = contextDigest
					? `Answer this ephemeral side-question concisely without modifying files.\n\nRecent thread context:\n${contextDigest}\n\nQuestion:\n${question}`
					: `Answer this ephemeral side-question concisely without modifying files:\n${question}`;
				const { stdout } = await execFileAsync(this.piBin, ["-p", "--no-session", prompt], {
					cwd,
					timeout: 90_000,
					maxBuffer: 2 * 1024 * 1024,
					signal: ac.signal,
				});
				answer = stdout.trim();
			}
		} catch (err) {
			status = "error";
			answer = err instanceof Error ? err.message : String(err);
		} finally {
			this.btwAbortControllers.delete(key);
		}

		const turn: BtwTurnEntry = {
			id: `btw-${Date.now()}`,
			question,
			answer,
			createdAt: Date.now(),
			status,
		};
		const list = this.btwHistory.get(key) ?? [];
		list.push(turn);
		this.btwHistory.set(key, list);
		return { turn, turns: list };
	}

	private async handleBtwPromote(params: Record<string, unknown>): Promise<Record<string, unknown>> {
		const key = this.sessionKey(params.sessionPath);
		const turns = this.btwHistory.get(key) ?? [];
		if (turns.length === 0) return { ok: false, error: "No /btw turns to promote" };
		const cwd = typeof params.cwd === "string" && params.cwd.trim() ? params.cwd.trim() : this.defaultCwd;
		const seed = turns.map((t) => `Q: ${t.question}\nA: ${t.answer}`).join("\n\n");
		const name = `BTW: ${turns[0].question.slice(0, 48)}`;
		const spawned = await this.handleSessionSpawn({
			cwd,
			name,
			prompt: `Continue from this promoted /btw exploration:\n\n${seed}`,
			preferHerdr: params.preferHerdr !== false,
		});
		return { ok: true, ...spawned };
	}

	private async handleQuotaStatus(params: Record<string, unknown>): Promise<Record<string, unknown>> {
		if (params.refresh !== false) {
			await this.quotaTracker.refreshAll().catch(() => {});
		}
		const snapshots: ProviderQuotaSnapshot[] = this.quotaTracker.getSnapshots();
		const activeFiveHour = pickActiveFiveHourQuota(snapshots, {
			provider: typeof params.provider === "string" ? params.provider : undefined,
			modelId: typeof params.modelId === "string" ? params.modelId : undefined,
		});
		const enriched = snapshots.map((snap) => ({
			...snap,
			windows: snap.windows.map((w) => ({
				...w,
				resetCountdown: formatResetCountdown(w.resetsAt),
			})),
		}));
		return {
			snapshots: enriched,
			activeFiveHour: activeFiveHour
				? {
					...activeFiveHour,
					resetCountdown: formatResetCountdown(activeFiveHour.window.resetsAt),
				}
				: null,
		};
	}

	private async handleContextTreemap(params: Record<string, unknown>): Promise<Record<string, unknown>> {
		const sessionPath = typeof params.sessionPath === "string" ? params.sessionPath.trim() : "";
		const cwd = typeof params.cwd === "string" && params.cwd.trim() ? params.cwd.trim() : this.defaultCwd;
		const checkpoints = sessionPath ? await loadForkPreviewCheckpointsAsync(sessionPath, 0, false).catch(() => []) : [];
		const branchEntries: Array<Record<string, unknown>> = [];
		for (const ckpt of checkpoints) {
			if (ckpt.userPrompt) {
				branchEntries.push({ type: "message", message: { role: "user", content: ckpt.userPrompt } });
			}
			const parts: Array<Record<string, unknown>> = [];
			if (ckpt.thinkingText) parts.push({ type: "thinking", thinking: ckpt.thinkingText });
			if (ckpt.assistantText) parts.push({ type: "text", text: ckpt.assistantText });
			for (const t of ckpt.tools) {
				parts.push({ type: "toolCall", id: t.id, name: t.name, arguments: t.args ?? {} });
			}
			if (parts.length > 0) branchEntries.push({ type: "message", message: { role: "assistant", content: parts } });
			for (const t of ckpt.tools) {
				if (t.output) branchEntries.push({ type: "message", message: { role: "toolResult", toolName: t.name, content: t.output } });
			}
		}
		const skillsLoaded = loadSkills({ cwd, agentDir: this.agentDir, skillPaths: [], includeDefaults: true });
		const contextWindow = typeof params.contextWindow === "number" ? params.contextWindow : 200_000;
		const snapshot = buildContextTreemapSnapshot({
			checkpoints,
			branchEntries,
			systemPromptSkills: skillsLoaded.skills.map((s) => ({
				name: s.name,
				filePath: s.filePath,
				description: s.description,
			})),
			contextUsage: { tokens: null, contextWindow, percent: null },
		});
		return { sessionPath, cwd, snapshot };
	}

	private handleExtensionsList(params: Record<string, unknown>): Record<string, unknown> {
		const cwd = typeof params.cwd === "string" && params.cwd.trim() ? params.cwd.trim() : this.defaultCwd;
		const configPath = resolveConfigPath(this.agentDir);
		const config = loadLazyPiConfig(configPath);
		const disabledSkills = new Set(config.disabledSkills ?? []);
		const disabledPlugins = new Set(config.disabledPlugins ?? []);
		const skillsLoaded = loadSkills({ cwd, agentDir: this.agentDir, skillPaths: [], includeDefaults: true });
		const skills = skillsLoaded.skills.map((s) => ({
			name: s.name,
			description: s.description,
			filePath: s.filePath,
			enabled: !disabledSkills.has(s.name),
		}));
		const mcpServers = readMcpConfigServers({ cwd, agentDir: this.agentDir }).map((m) => ({
			name: m.name,
			scope: m.scope,
			exposure: m.exposure,
			enabled: m.enabled && m.exposure !== "hidden",
			transport: m.transport,
			endpoint: m.endpoint,
		}));
		const plugins = Array.from(disabledPlugins).map((id) => ({ id, enabled: false }));
		return {
			cwd,
			skills,
			plugins,
			mcpServers,
			counts: {
				skills: skills.length,
				enabledSkills: skills.filter((s) => s.enabled).length,
				mcpServers: mcpServers.length,
			},
		};
	}

	private handleExtensionsToggle(params: Record<string, unknown>): Record<string, unknown> {
		const kind = String(params.kind ?? "");
		const id = String(params.id ?? "").trim();
		const cwd = typeof params.cwd === "string" && params.cwd.trim() ? params.cwd.trim() : this.defaultCwd;
		if (!id) throw this.rpcError(DAEMON_ERR_INVALID_PARAMS, "id required");

		const configPath = resolveConfigPath(this.agentDir);
		if (kind === "skill") {
			const config = loadLazyPiConfig(configPath);
			const set = new Set(config.disabledSkills ?? []);
			if (set.has(id)) set.delete(id);
			else set.add(id);
			saveLazyPiConfig({ ...config, disabledSkills: Array.from(set) }, configPath);
			return { ok: true, kind, id, enabled: !set.has(id) };
		}
		if (kind === "plugin") {
			const config = loadLazyPiConfig(configPath);
			const set = new Set(config.disabledPlugins ?? []);
			if (set.has(id)) set.delete(id);
			else set.add(id);
			saveLazyPiConfig({ ...config, disabledPlugins: Array.from(set) }, configPath);
			return { ok: true, kind, id, enabled: !set.has(id) };
		}
		if (kind === "mcp") {
			const scope = params.scope === "project" ? "project" : "global";
			const servers = readMcpConfigServers({ cwd, agentDir: this.agentDir });
			const cur = servers.find((s) => s.name === id);
			const nextExposure: McpExposureMode =
				params.exposure === "codemode" || params.exposure === "deferred" || params.exposure === "direct" || params.exposure === "hidden"
					? params.exposure
					: cycleMcpExposure(cur?.exposure ?? "codemode");
			writeMcpServerPatch(id, { exposure: nextExposure, enabled: nextExposure !== "hidden" }, scope, { cwd, agentDir: this.agentDir });
			return { ok: true, kind, id, scope, exposure: nextExposure };
		}
		throw this.rpcError(DAEMON_ERR_INVALID_PARAMS, `Unsupported extension kind: ${kind}`);
	}

	private handlePresetsList(params: Record<string, unknown>): Record<string, unknown> {
		const cwd = typeof params.cwd === "string" && params.cwd.trim() ? params.cwd.trim() : this.defaultCwd;
		const store = new SubagentPresetStore({ cwd, agentDir: this.agentDir });
		const presets = store.reload(cwd);
		const sessionKey = this.sessionKey(params.sessionPath);
		return {
			cwd,
			presets,
			activePreset: this.appliedPresets.get(sessionKey) ?? null,
		};
	}

	private handlePresetsSave(params: Record<string, unknown>): Record<string, unknown> {
		const cwd = typeof params.cwd === "string" && params.cwd.trim() ? params.cwd.trim() : this.defaultCwd;
		const preset = params.preset as SubagentPreset | undefined;
		if (!preset || typeof preset.name !== "string") throw this.rpcError(DAEMON_ERR_INVALID_PARAMS, "preset with name required");
		const store = new SubagentPresetStore({ cwd, agentDir: this.agentDir });
		store.reload(cwd);
		const res = store.savePreset(preset, { scope: preset.scope === "project" ? "project" : "global" });
		if (!res.ok) throw this.rpcError(DAEMON_ERR_INVALID_PARAMS, res.error);
		return { ok: true, preset: res.preset };
	}

	private handlePresetsDelete(params: Record<string, unknown>): Record<string, unknown> {
		const cwd = typeof params.cwd === "string" && params.cwd.trim() ? params.cwd.trim() : this.defaultCwd;
		const name = String(params.name ?? "").trim();
		if (!name) throw this.rpcError(DAEMON_ERR_INVALID_PARAMS, "name required");
		const store = new SubagentPresetStore({ cwd, agentDir: this.agentDir });
		store.reload(cwd);
		const ok = store.deletePreset(name, params.scope === "project" ? "project" : params.scope === "global" ? "global" : undefined);
		return { ok, name };
	}

	private handlePresetsApplyImpact(params: Record<string, unknown>): Record<string, unknown> {
		const cwd = typeof params.cwd === "string" && params.cwd.trim() ? params.cwd.trim() : this.defaultCwd;
		const name = String(params.name ?? "").trim();
		const store = new SubagentPresetStore({ cwd, agentDir: this.agentDir });
		store.reload(cwd);
		const preset = store.getByName(name);
		if (!preset) throw this.rpcError(DAEMON_ERR_INVALID_PARAMS, `Unknown preset: ${name}`);
		const currentSkills = Array.isArray(params.currentSkills) ? params.currentSkills.map(String) : [];
		const impact = analyzePresetApplyImpact(
			{
				model: typeof params.currentModelId === "string" ? params.currentModelId : "",
				thinking: typeof params.currentThinking === "string" ? (params.currentThinking as PresetThinkingLevel) : "medium",
				skills: currentSkills,
				visibleSkills: currentSkills,
				tools: Array.isArray(params.currentTools) ? params.currentTools.map(String) : [],
				mcpServers: Array.isArray(params.currentMcp) ? params.currentMcp.map(String) : [],
			},
			preset,
		);
		return { preset, impact };
	}

	private handlePresetsApply(params: Record<string, unknown>): Record<string, unknown> {
		const cwd = typeof params.cwd === "string" && params.cwd.trim() ? params.cwd.trim() : this.defaultCwd;
		const name = String(params.name ?? "").trim();
		const store = new SubagentPresetStore({ cwd, agentDir: this.agentDir });
		store.reload(cwd);
		const preset = store.getByName(name);
		if (!preset) throw this.rpcError(DAEMON_ERR_INVALID_PARAMS, `Unknown preset: ${name}`);
		const key = this.sessionKey(params.sessionPath);
		this.appliedPresets.set(key, { name: preset.name, appliedAt: Date.now() });
		return { ok: true, applied: preset.name, preset };
	}

	private handlePresetsRevert(params: Record<string, unknown>): Record<string, unknown> {
		const key = this.sessionKey(params.sessionPath);
		const prev = this.appliedPresets.get(key);
		this.appliedPresets.delete(key);
		return { ok: true, reverted: prev?.name ?? null };
	}

	private async handleHandoffSuggest(params: Record<string, unknown>): Promise<Record<string, unknown>> {
		const sessionPath = typeof params.sessionPath === "string" ? params.sessionPath.trim() : "";
		const query = typeof params.query === "string" ? params.query : "";
		const checkpoints = sessionPath ? await loadForkPreviewCheckpointsAsync(sessionPath, 0, false).catch(() => []) : [];
		const suggestions = searchHandoffSuggestions(query, checkpoints);
		return { suggestions };
	}

	private async handleHandoffExecute(params: Record<string, unknown>): Promise<Record<string, unknown>> {
		const sessionPath = typeof params.sessionPath === "string" ? params.sessionPath.trim() : "";
		const goal = String(params.goal ?? "").trim();
		if (!goal) throw this.rpcError(DAEMON_ERR_INVALID_PARAMS, "goal required");
		const cwd = typeof params.cwd === "string" && params.cwd.trim() ? params.cwd.trim() : this.defaultCwd;
		const checkpoints = sessionPath ? await loadForkPreviewCheckpointsAsync(sessionPath, 0, false).catch(() => []) : [];
		const distilled = await distillHandoffContext({
			sessionFile: sessionPath || undefined,
			sessionId: sessionPath ? basename(sessionPath, ".jsonl") : "standalone",
			threadName: typeof params.threadName === "string" ? params.threadName : "Thread",
			cwd,
			checkpoints,
			userGoal: goal,
		});
		const seedPrompt = formatHandoffSeedPrompt(distilled);
		const spawned = await this.handleSessionSpawn({
			cwd,
			name: `Handoff: ${goal.slice(0, 40)}`,
			prompt: seedPrompt,
			preferHerdr: params.spawnInHerdr !== false,
		});
		return { ok: true, distilled, seedPrompt, spawned };
	}

	private handleRemoteAttachCommand(params: Record<string, unknown>): Record<string, unknown> {
		const hostId = String(params.id ?? params.hostId ?? "").trim();
		const status = this.remoteManager.getStatus(hostId);
		if (!status) throw this.rpcError(DAEMON_ERR_INVALID_PARAMS, `Unknown remote device: ${hostId}`);
		const command = buildRemoteAttachCommand(status.host, {
			session: typeof params.session === "string" ? params.session : undefined,
			paneId: typeof params.paneId === "string" ? params.paneId : undefined,
		});
		return { ok: true, hostId, command };
	}

	private sessionKey(sessionPath: unknown): string {
		const s = typeof sessionPath === "string" ? sessionPath.trim() : "";
		return s || "__default__";
	}
}
