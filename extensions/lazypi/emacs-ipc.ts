import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	renameSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import net from "node:net";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { promisify } from "node:util";
import { resolveAgentDir } from "./persistence.ts";

const execFileAsync = promisify(execFile);

export const DEFAULT_MAX_FRAME_BYTES = 1024 * 1024; // 1 MiB
export const JSONRPC_PARSE_ERROR = -32700;
export const JSONRPC_INVALID_REQUEST = -32600;
export const JSONRPC_METHOD_NOT_FOUND = -32601;
export const JSONRPC_INVALID_PARAMS = -32602;
export const JSONRPC_INTERNAL_ERROR = -32603;
export const JSONRPC_NOT_CONFIGURED = -32001;

export interface EmacsSessionRecord {
	pid: number;
	sessionId: string;
	threadName: string;
	cwd: string;
	socketPath: string;
	startedAt: number;
	updatedAt: number;
}

export interface EmacsDiagnosticItem {
	path: string;
	line: number;
	col?: number;
	severity: string;
	message: string;
	source?: string;
}

export type EmacsPromptMode = "buffer" | "region" | "diagnostics" | "org" | "text";

export interface EmacsPromptPayloadParams {
	mode: EmacsPromptMode;
	text?: string;
	path?: string;
	startLine?: number;
	endLine?: number;
	content?: string;
	language?: string;
	diagnostics?: EmacsDiagnosticItem[];
	submit?: boolean;
}

export interface EmacsPromptPayloadEvent {
	method: "prompt.send" | "prompt.insert";
	mode: EmacsPromptMode;
	formattedText: string;
	submit: boolean;
	raw: EmacsPromptPayloadParams;
}

export type KanbanRpcMethod =
	| "kanban.list"
	| "kanban.create"
	| "kanban.move"
	| "kanban.update";

export type KanbanRpcHandler = (
	method: KanbanRpcMethod,
	params: Record<string, unknown>,
) => Promise<unknown> | unknown;

export interface JumpToLocationParams {
	path: string;
	line: number;
	col?: number;
}

export interface JumpToLocationResult {
	ok: boolean;
	transport: "socket" | "emacsclient" | "none";
	error?: string;
}

export interface KanbanChangedParams {
	filePath: string;
	cardId?: string;
}

export type ExecFileFn = (
	file: string,
	args: string[],
) => Promise<{ stdout: string; stderr: string }>;

export interface EmacsIpcServerOptions {
	sessionId: string;
	cwd: string;
	threadName?: string;
	ipcDir?: string;
	pid?: number;
	maxFrameBytes?: number;
	onPromptPayload?: (event: EmacsPromptPayloadEvent) => Promise<unknown> | unknown;
	kanbanHandler?: KanbanRpcHandler;
	enableEmacsclientFallback?: boolean;
	emacsclientBin?: string;
	execFileFn?: ExecFileFn;
	isPidAliveFn?: (pid: number) => boolean;
}

interface JsonRpcRequest {
	jsonrpc: "2.0";
	id?: string | number | null;
	method: string;
	params?: Record<string, unknown>;
}

interface ConnectedClient {
	id: string;
	socket: net.Socket;
	registered: boolean;
	emacsVersion?: string;
	frameName?: string;
	registeredAt?: number;
	buffer: Buffer;
	queue: Promise<void>;
}

const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;

export function resolveDefaultIpcDir(homeDir = homedir()): string {
	return join(resolveAgentDir(homeDir), "lazypi", "ipc");
}

export function sanitizeSessionId(sessionId: string): string {
	const cleaned = sessionId.replace(/[^a-zA-Z0-9._-]+/g, "_").replace(/^_+|_+$/g, "");
	return (cleaned || "session").slice(0, 48);
}

export function isPidAlive(pid: number): boolean {
	if (!Number.isInteger(pid) || pid <= 0) return false;
	try {
		process.kill(pid, 0);
		return true;
	} catch (err) {
		const code = (err as NodeJS.ErrnoException)?.code;
		return code === "EPERM";
	}
}

export function pruneStaleSessions(
	ipcDir: string,
	isPidAliveFn: (pid: number) => boolean = isPidAlive,
): { removedRegistryFiles: string[]; removedSocketFiles: string[] } {
	const removedRegistryFiles: string[] = [];
	const removedSocketFiles: string[] = [];
	if (!existsSync(ipcDir)) {
		return { removedRegistryFiles, removedSocketFiles };
	}

	let entries: string[];
	try {
		entries = readdirSync(ipcDir);
	} catch {
		return { removedRegistryFiles, removedSocketFiles };
	}

	const liveSockets = new Set<string>();

	for (const entry of entries) {
		if (!entry.endsWith(".json")) continue;
		const fullPath = join(ipcDir, entry);
		let shouldRemove = false;
		let linkedSocketPath: string | undefined;

		try {
			const parsed = JSON.parse(readFileSync(fullPath, "utf8")) as Partial<EmacsSessionRecord>;
			const pid = typeof parsed.pid === "number" ? parsed.pid : NaN;
			linkedSocketPath = typeof parsed.socketPath === "string" ? parsed.socketPath : undefined;
			if (!isPidAliveFn(pid)) {
				shouldRemove = true;
			} else if (linkedSocketPath) {
				liveSockets.add(linkedSocketPath);
			}
		} catch {
			shouldRemove = true;
		}

		if (shouldRemove) {
			try {
				rmSync(fullPath, { force: true });
				removedRegistryFiles.push(fullPath);
			} catch {
				// Ignore cleanup race
			}
			if (
				linkedSocketPath &&
				dirname(resolve(linkedSocketPath)) === resolve(ipcDir) &&
				linkedSocketPath.endsWith(".sock") &&
				existsSync(linkedSocketPath)
			) {
				try {
					rmSync(linkedSocketPath, { force: true });
					removedSocketFiles.push(linkedSocketPath);
				} catch {
					// Ignore cleanup race
				}
			}
		}
	}

	for (const entry of entries) {
		if (!entry.endsWith(".sock")) continue;
		const fullPath = join(ipcDir, entry);
		if (liveSockets.has(fullPath)) continue;
		const match = /^(\d+)-/.exec(entry);
		const pid = match ? Number.parseInt(match[1] ?? "", 10) : NaN;
		if (!Number.isInteger(pid) || !isPidAliveFn(pid)) {
			try {
				rmSync(fullPath, { force: true });
				removedSocketFiles.push(fullPath);
			} catch {
				// Ignore cleanup race
			}
		}
	}

	return { removedRegistryFiles, removedSocketFiles };
}

export function discoverEmacsIpcSessions(
	ipcDir = resolveDefaultIpcDir(),
	isPidAliveFn: (pid: number) => boolean = isPidAlive,
): EmacsSessionRecord[] {
	if (!existsSync(ipcDir)) return [];
	let entries: string[];
	try {
		entries = readdirSync(ipcDir);
	} catch {
		return [];
	}

	const sessions: EmacsSessionRecord[] = [];
	for (const entry of entries) {
		if (!entry.endsWith(".json")) continue;
		const fullPath = join(ipcDir, entry);
		try {
			const parsed = JSON.parse(readFileSync(fullPath, "utf8")) as Partial<EmacsSessionRecord>;
			if (
				typeof parsed.pid === "number" &&
				typeof parsed.sessionId === "string" &&
				typeof parsed.cwd === "string" &&
				typeof parsed.socketPath === "string" &&
				isPidAliveFn(parsed.pid)
			) {
				sessions.push({
					pid: parsed.pid,
					sessionId: parsed.sessionId,
					threadName: typeof parsed.threadName === "string" ? parsed.threadName : parsed.sessionId,
					cwd: parsed.cwd,
					socketPath: parsed.socketPath,
					startedAt: typeof parsed.startedAt === "number" ? parsed.startedAt : 0,
					updatedAt: typeof parsed.updatedAt === "number" ? parsed.updatedAt : 0,
				});
			}
		} catch {
			// Skip unreadable or corrupt registry files
		}
	}

	sessions.sort((a, b) => b.updatedAt - a.updatedAt);
	return sessions;
}

function makeCodeFence(content: string): string {
	let maxRun = 2;
	const matches = content.match(/`+/g);
	if (matches) {
		for (const m of matches) {
			if (m.length > maxRun) maxRun = m.length;
		}
	}
	return "`".repeat(maxRun + 1);
}

function sanitizeDiagnostics(raw: unknown): EmacsDiagnosticItem[] {
	if (!Array.isArray(raw)) return [];
	const valid: EmacsDiagnosticItem[] = [];
	for (const entry of raw) {
		if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
		const d = entry as Record<string, unknown>;
		if (
			typeof d.path !== "string" ||
			typeof d.line !== "number" ||
			!Number.isFinite(d.line) ||
			typeof d.severity !== "string" ||
			typeof d.message !== "string"
		) {
			continue;
		}
		const item: EmacsDiagnosticItem = {
			path: d.path,
			line: d.line,
			severity: d.severity,
			message: d.message,
		};
		if (typeof d.col === "number" && Number.isFinite(d.col)) {
			item.col = d.col;
		}
		if (typeof d.source === "string" && d.source.length > 0) {
			item.source = d.source;
		}
		valid.push(item);
	}
	return valid;
}

export function formatEmacsContextPayload(params: EmacsPromptPayloadParams): string {
	const sections: string[] = [];
	const lang = (params.language ?? "").trim();
	const note = (params.text ?? "").trim();

	if (params.mode === "text") {
		if (note) sections.push(note);
		else if (params.content) sections.push(params.content.trim());
		return sections.join("\n\n");
	}

	if (params.mode === "buffer") {
		const header = params.path ? `Buffer: \`${params.path}\`` : "Buffer:";
		sections.push(header);
		if (note) sections.push(note);
		if (params.content !== undefined) {
			const fence = makeCodeFence(params.content);
			sections.push(`${fence}${lang}\n${params.content}\n${fence}`);
		}
		return sections.join("\n\n");
	}

	if (params.mode === "region") {
		const lineRange =
			typeof params.startLine === "number" && typeof params.endLine === "number"
				? ` (L${params.startLine}-L${params.endLine})`
				: typeof params.startLine === "number"
					? ` (L${params.startLine})`
					: "";
		const header = params.path ? `Region: \`${params.path}\`${lineRange}` : `Region${lineRange}:`;
		sections.push(header);
		if (note) sections.push(note);
		if (params.content !== undefined) {
			const fence = makeCodeFence(params.content);
			sections.push(`${fence}${lang}\n${params.content}\n${fence}`);
		}
		return sections.join("\n\n");
	}

	if (params.mode === "diagnostics") {
		const header = params.path ? `Diagnostics for \`${params.path}\`:` : "Diagnostics:";
		sections.push(header);
		if (note) sections.push(note);
		const items = sanitizeDiagnostics(params.diagnostics);
		if (items.length === 0) {
			sections.push("(no diagnostics)");
		} else {
			const lines = items.map((d) => {
				const loc = d.col !== undefined ? `${d.path}:${d.line}:${d.col}` : `${d.path}:${d.line}`;
				const src = d.source ? ` (${d.source})` : "";
				return `- [${d.severity}] ${loc}${src}: ${d.message}`;
			});
			sections.push(lines.join("\n"));
		}
		return sections.join("\n\n");
	}

	if (params.mode === "org") {
		const lineSuffix = typeof params.startLine === "number" ? ` (L${params.startLine})` : "";
		const header = params.path
			? `Org heading from \`${params.path}\`${lineSuffix}:`
			: `Org heading${lineSuffix}:`;
		sections.push(header);
		if (note) sections.push(note);
		if (params.content !== undefined) {
			const fence = makeCodeFence(params.content);
			sections.push(`${fence}${lang || "org"}\n${params.content}\n${fence}`);
		}
		return sections.join("\n\n");
	}

	return note || params.content || "";
}

function isSafePath(p: string): boolean {
	return p.trim().length > 0 && !CONTROL_CHAR_RE.test(p);
}

export class EmacsIpcServer {
	readonly ipcDir: string;
	readonly pid: number;
	readonly sessionId: string;
	readonly sanitizedSessionId: string;
	readonly socketPath: string;
	readonly registryPath: string;
	readonly maxFrameBytes: number;

	private cwd: string;
	private threadName: string;
	private startedAt = 0;
	private updatedAt = 0;
	private server: net.Server | null = null;
	private clients = new Map<string, ConnectedClient>();
	private clientSeq = 0;
	private readonly onPromptPayload?: (event: EmacsPromptPayloadEvent) => Promise<unknown> | unknown;
	private readonly kanbanHandler?: KanbanRpcHandler;
	private readonly enableEmacsclientFallback: boolean;
	private readonly emacsclientBin: string;
	private readonly execFileFn: ExecFileFn;
	private readonly isPidAliveFn: (pid: number) => boolean;

	constructor(options: EmacsIpcServerOptions) {
		this.ipcDir = options.ipcDir ?? resolveDefaultIpcDir();
		this.pid = options.pid ?? process.pid;
		this.sessionId = options.sessionId;
		let candidateId = sanitizeSessionId(options.sessionId);
		let candidateSocketPath = join(this.ipcDir, `${this.pid}-${candidateId}.sock`);
		const maxSocketBytes = 96;
		if (Buffer.byteLength(candidateSocketPath, "utf8") > maxSocketBytes) {
			const hash = createHash("sha256").update(options.sessionId).digest("hex").slice(0, 12);
			const overhead = Buffer.byteLength(join(this.ipcDir, `${this.pid}-.sock`), "utf8");
			const available = maxSocketBytes - overhead;
			if (available >= hash.length) {
				const prefixLen = Math.max(0, available - hash.length - 1);
				candidateId = prefixLen > 0 ? `${candidateId.slice(0, prefixLen)}-${hash}` : hash;
			} else {
				candidateId = hash.slice(0, Math.max(4, available));
			}
			candidateSocketPath = join(this.ipcDir, `${this.pid}-${candidateId}.sock`);
		}
		this.sanitizedSessionId = candidateId;
		this.cwd = options.cwd;
		this.threadName = options.threadName ?? options.sessionId;
		this.socketPath = candidateSocketPath;
		this.registryPath = join(this.ipcDir, `${this.pid}-${candidateId}.json`);
		this.maxFrameBytes = options.maxFrameBytes ?? DEFAULT_MAX_FRAME_BYTES;
		this.onPromptPayload = options.onPromptPayload;
		this.kanbanHandler = options.kanbanHandler;
		this.enableEmacsclientFallback = options.enableEmacsclientFallback ?? true;
		this.emacsclientBin = options.emacsclientBin ?? "emacsclient";
		this.execFileFn =
			options.execFileFn ??
			(async (file, args) => {
				const res = await execFileAsync(file, args, { timeout: 5000 });
				return { stdout: String(res.stdout ?? ""), stderr: String(res.stderr ?? "") };
			});
		this.isPidAliveFn = options.isPidAliveFn ?? isPidAlive;
	}

	getSessionRecord(): EmacsSessionRecord {
		return {
			pid: this.pid,
			sessionId: this.sessionId,
			threadName: this.threadName,
			cwd: this.cwd,
			socketPath: this.socketPath,
			startedAt: this.startedAt,
			updatedAt: this.updatedAt,
		};
	}

	getConnectedClientCount(): number {
		return this.clients.size;
	}

	updateMetadata(update: { cwd?: string; threadName?: string }): void {
		if (typeof update.cwd === "string" && update.cwd.length > 0) {
			this.cwd = update.cwd;
		}
		if (typeof update.threadName === "string" && update.threadName.length > 0) {
			this.threadName = update.threadName;
		}
		this.updatedAt = Date.now();
		if (this.server) {
			this.writeRegistryFile();
		}
	}

	async start(): Promise<void> {
		if (this.server) return;

		mkdirSync(this.ipcDir, { recursive: true, mode: 0o700 });
		try {
			chmodSync(this.ipcDir, 0o700);
		} catch {
			// Ignore chmod failures on unsupported filesystems
		}
		pruneStaleSessions(this.ipcDir, this.isPidAliveFn);

		if (existsSync(this.socketPath)) {
			rmSync(this.socketPath, { force: true });
		}

		this.startedAt = Date.now();
		this.updatedAt = this.startedAt;

		const server = net.createServer((socket) => {
			this.handleConnection(socket);
		});

		await new Promise<void>((resolve, reject) => {
			const onError = (err: Error) => {
				server.off("listening", onListening);
				reject(err);
			};
			const onListening = () => {
				server.off("error", onError);
				resolve();
			};
			server.once("error", onError);
			server.once("listening", onListening);
			server.listen(this.socketPath);
		});

		try {
			chmodSync(this.socketPath, 0o600);
		} catch {
			// Ignore chmod failures on unsupported filesystems
		}

		server.unref();
		this.server = server;
		this.writeRegistryFile();
	}

	async stop(): Promise<void> {
		const srv = this.server;
		this.server = null;

		for (const client of this.clients.values()) {
			try {
				client.socket.destroy();
			} catch {
				// Ignore
			}
		}
		this.clients.clear();

		if (srv) {
			await new Promise<void>((resolve) => {
				srv.close(() => resolve());
			});
		}

		try {
			rmSync(this.socketPath, { force: true });
		} catch {
			// Ignore
		}
		try {
			rmSync(this.registryPath, { force: true });
		} catch {
			// Ignore
		}
	}

	async jumpToLocation(params: JumpToLocationParams): Promise<JumpToLocationResult> {
		if (!params || typeof params.path !== "string" || !isSafePath(params.path)) {
			return { ok: false, transport: "none", error: "Invalid file path" };
		}
		if (!Number.isInteger(params.line) || params.line < 1) {
			return { ok: false, transport: "none", error: "Invalid line number" };
		}
		if (params.col !== undefined && (!Number.isInteger(params.col) || params.col < 1)) {
			return { ok: false, transport: "none", error: "Invalid column number" };
		}

		const targetClient = this.pickActiveEmacsClient();
		if (targetClient) {
			this.sendMessage(targetClient.socket, {
				jsonrpc: "2.0",
				method: "emacs.jumpToLocation",
				params: {
					path: params.path,
					line: params.line,
					...(params.col !== undefined ? { col: params.col } : {}),
				},
			});
			return { ok: true, transport: "socket" };
		}

		if (!this.enableEmacsclientFallback) {
			return { ok: false, transport: "none", error: "No connected Emacs client" };
		}

		const lineArg = params.col !== undefined ? `+${params.line}:${params.col}` : `+${params.line}`;
		try {
			await this.execFileFn(this.emacsclientBin, ["-n", lineArg, "--", params.path]);
			return { ok: true, transport: "emacsclient" };
		} catch (err) {
			return {
				ok: false,
				transport: "emacsclient",
				error: err instanceof Error ? err.message : String(err),
			};
		}
	}

	notifyKanbanChanged(params: KanbanChangedParams): { notifiedClients: number } {
		const payload = {
			jsonrpc: "2.0" as const,
			method: "emacs.kanbanChanged",
			params: {
				filePath: params.filePath,
				...(params.cardId !== undefined ? { cardId: params.cardId } : {}),
			},
		};
		let notifiedClients = 0;
		for (const client of this.clients.values()) {
			if (!client.socket.destroyed) {
				this.sendMessage(client.socket, payload);
				notifiedClients++;
			}
		}
		return { notifiedClients };
	}

	private writeRegistryFile(): void {
		const record = this.getSessionRecord();
		const tmpPath = `${this.registryPath}.tmp-${process.pid}-${Date.now()}`;
		writeFileSync(tmpPath, JSON.stringify(record, null, 2) + "\n", {
			encoding: "utf8",
			mode: 0o600,
		});
		try {
			chmodSync(tmpPath, 0o600);
		} catch {
			// Ignore
		}
		renameSync(tmpPath, this.registryPath);
	}

	private pickActiveEmacsClient(): ConnectedClient | undefined {
		for (const client of this.clients.values()) {
			if (client.socket.destroyed) continue;
			if (client.registered) return client;
		}
		return undefined;
	}

	private handleConnection(socket: net.Socket): void {
		const id = `client-${++this.clientSeq}`;
		const client: ConnectedClient = {
			id,
			socket,
			registered: false,
			buffer: Buffer.alloc(0),
			queue: Promise.resolve(),
		};
		this.clients.set(id, client);

		socket.on("data", (chunk: Buffer) => {
			this.handleSocketData(client, chunk);
		});

		const cleanup = () => {
			this.clients.delete(id);
		};
		socket.on("close", cleanup);
		socket.on("error", cleanup);
	}

	private handleSocketData(client: ConnectedClient, chunk: Buffer): void {
		client.buffer = client.buffer.length === 0 ? chunk : Buffer.concat([client.buffer, chunk]);

		while (true) {
			const newlineIdx = client.buffer.indexOf(0x0a); // '\n'
			if (newlineIdx === -1) {
				if (client.buffer.length > this.maxFrameBytes) {
					this.sendError(
						client.socket,
						null,
						JSONRPC_INVALID_REQUEST,
						`Frame exceeds maximum size of ${this.maxFrameBytes} bytes`,
					);
					client.buffer = Buffer.alloc(0);
					client.socket.end();
				}
				return;
			}

			if (newlineIdx > this.maxFrameBytes) {
				this.sendError(
					client.socket,
					null,
					JSONRPC_INVALID_REQUEST,
					`Frame exceeds maximum size of ${this.maxFrameBytes} bytes`,
				);
				client.buffer = Buffer.alloc(0);
				client.socket.end();
				return;
			}

			const lineBuf = client.buffer.subarray(0, newlineIdx);
			client.buffer = client.buffer.subarray(newlineIdx + 1);

			const line = lineBuf.toString("utf8").replace(/\r$/, "").trim();
			if (!line) continue;

			client.queue = client.queue
				.then(() => this.handleLine(client, line))
				.catch(() => {
					// Errors are handled inside handleLine
				});
		}
	}

	private async handleLine(client: ConnectedClient, line: string): Promise<void> {
		let parsed: unknown;
		try {
			parsed = JSON.parse(line);
		} catch {
			this.sendError(client.socket, null, JSONRPC_PARSE_ERROR, "Parse error: invalid JSON");
			return;
		}

		if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
			this.sendError(client.socket, null, JSONRPC_INVALID_REQUEST, "Invalid JSON-RPC request");
			return;
		}

		const req = parsed as Record<string, unknown>;
		const hasId = Object.prototype.hasOwnProperty.call(req, "id");
		let id: string | number | null | undefined;
		if (hasId) {
			const rawId = req.id;
			const isValidId =
				rawId === null ||
				typeof rawId === "string" ||
				(typeof rawId === "number" && Number.isFinite(rawId));
			if (!isValidId) {
				this.sendError(
					client.socket,
					null,
					JSONRPC_INVALID_REQUEST,
					"Invalid JSON-RPC 2.0 request id",
				);
				return;
			}
			id = rawId;
		}

		if (req.jsonrpc !== "2.0" || typeof req.method !== "string" || req.method.length === 0) {
			this.sendError(
				client.socket,
				id ?? null,
				JSONRPC_INVALID_REQUEST,
				"Invalid JSON-RPC 2.0 request",
			);
			return;
		}

		let params: Record<string, unknown> = {};
		if (req.params !== undefined) {
			if (req.params === null || typeof req.params !== "object" || Array.isArray(req.params)) {
				if (id !== undefined) {
					this.sendError(
						client.socket,
						id,
						JSONRPC_INVALID_PARAMS,
						"Invalid params: expected JSON object",
					);
				}
				return;
			}
			params = req.params as Record<string, unknown>;
		}

		try {
			const result = await this.dispatchMethod(client, req.method, params);
			if (id !== undefined) {
				this.sendResult(client.socket, id, result);
			}
		} catch (err) {
			if (err instanceof RpcError) {
				if (id !== undefined) {
					this.sendError(client.socket, id, err.code, err.message);
				}
				return;
			}
			const message = err instanceof Error ? err.message : String(err);
			if (id !== undefined) {
				this.sendError(client.socket, id, JSONRPC_INTERNAL_ERROR, message);
			}
		}
	}

	private async dispatchMethod(
		client: ConnectedClient,
		method: string,
		params: Record<string, unknown>,
	): Promise<unknown> {
		switch (method) {
			case "ping":
				return {
					ok: true,
					sessionId: this.sessionId,
					cwd: this.cwd,
					threadName: this.threadName,
				};

			case "session.info":
				return this.getSessionRecord();

			case "client.register": {
				client.registered = true;
				client.registeredAt = Date.now();
				if (typeof params.emacsVersion === "string") {
					client.emacsVersion = params.emacsVersion;
				}
				if (typeof params.frameName === "string") {
					client.frameName = params.frameName;
				}
				return {
					ok: true,
					clientId: client.id,
					registeredAt: client.registeredAt,
				};
			}

			case "prompt.send":
			case "prompt.insert": {
				const mode = params.mode;
				if (
					mode !== "buffer" &&
					mode !== "region" &&
					mode !== "diagnostics" &&
					mode !== "org" &&
					mode !== "text"
				) {
					throw new RpcError(
						JSONRPC_INVALID_PARAMS,
						"Invalid prompt mode; expected buffer, region, diagnostics, org, or text",
					);
				}
				const payloadParams: EmacsPromptPayloadParams = {
					mode,
					text: typeof params.text === "string" ? params.text : undefined,
					path: typeof params.path === "string" ? params.path : undefined,
					startLine: typeof params.startLine === "number" ? params.startLine : undefined,
					endLine: typeof params.endLine === "number" ? params.endLine : undefined,
					content: typeof params.content === "string" ? params.content : undefined,
					language: typeof params.language === "string" ? params.language : undefined,
					diagnostics:
						params.diagnostics !== undefined
							? (() => {
									if (!Array.isArray(params.diagnostics)) {
										throw new RpcError(
											JSONRPC_INVALID_PARAMS,
											"Invalid diagnostics: expected array",
										);
									}
									return sanitizeDiagnostics(params.diagnostics);
								})()
							: undefined,
					submit: typeof params.submit === "boolean" ? params.submit : undefined,
				};
				const formattedText = formatEmacsContextPayload(payloadParams);
				const submit =
					typeof payloadParams.submit === "boolean"
						? payloadParams.submit
						: method === "prompt.send";
				const event: EmacsPromptPayloadEvent = {
					method,
					mode,
					formattedText,
					submit,
					raw: payloadParams,
				};
				if (this.onPromptPayload) {
					await this.onPromptPayload(event);
				}
				return {
					ok: true,
					method,
					mode,
					submit,
					length: formattedText.length,
				};
			}

			case "kanban.list":
			case "kanban.create":
			case "kanban.move":
			case "kanban.update": {
				if (!this.kanbanHandler) {
					throw new RpcError(
						JSONRPC_NOT_CONFIGURED,
						`Kanban handler is not configured for ${method}`,
					);
				}
				return await this.kanbanHandler(method, params);
			}

			default:
				throw new RpcError(JSONRPC_METHOD_NOT_FOUND, `Method not found: ${method}`);
		}
	}

	private sendMessage(socket: net.Socket, payload: Record<string, unknown>): void {
		if (socket.destroyed) return;
		try {
			socket.write(JSON.stringify(payload) + "\n");
		} catch {
			// Ignore broken pipe
		}
	}

	private sendResult(socket: net.Socket, id: string | number | null, result: unknown): void {
		this.sendMessage(socket, { jsonrpc: "2.0", id, result });
	}

	private sendError(
		socket: net.Socket,
		id: string | number | null,
		code: number,
		message: string,
	): void {
		this.sendMessage(socket, {
			jsonrpc: "2.0",
			id,
			error: { code, message },
		});
	}
}

class RpcError extends Error {
	readonly code: number;
	constructor(code: number, message: string) {
		super(message);
		this.code = code;
	}
}
