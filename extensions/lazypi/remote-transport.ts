import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, rmSync } from "node:fs";
import net from "node:net";
import { join } from "node:path";
import {
	DAEMON_MAX_FRAME_BYTES,
	DAEMON_PROTOCOL_VERSION,
	encodeNdjsonFrame,
	resolveDefaultDaemonDir,
	resolveDefaultRemoteDevicesPath,
	type DaemonRpcNotification,
	type RemoteDeviceConfig,
	type RemoteDeviceStatus,
} from "./daemon-protocol.ts";
import { readJsonFile, writeJsonAtomic } from "./fs-utils.ts";
import { shellQuotePosix } from "./herdr-bridge.ts";

export interface RemotePendingCall {
	resolve: (value: unknown) => void;
	reject: (err: Error) => void;
	timer: ReturnType<typeof setTimeout>;
}

export type RemoteNotificationListener = (hostId: string, notif: DaemonRpcNotification) => void;
export type RemoteStatusListener = (status: RemoteDeviceStatus) => void;

export interface RemoteManagerOptions {
	daemonDir?: string;
	configPath?: string;
	sshBin?: string;
	spawnFn?: typeof spawn;
	onNotification?: RemoteNotificationListener;
	onStatusChange?: RemoteStatusListener;
}

interface ActiveRemoteConn {
	config: RemoteDeviceConfig;
	state: RemoteDeviceStatus["state"];
	socket: net.Socket | null;
	tunnelProc: ChildProcess | null;
	localTunnelSock?: string;
	buffer: Buffer;
	nextId: number;
	pending: Map<number, RemotePendingCall>;
	connectedAt?: number;
	lastSeenAt?: number;
	latencyMs?: number;
	hostname?: string;
	threadCount?: number;
	runningCount?: number;
	error?: string;
	reconnectTimer?: ReturnType<typeof setTimeout>;
	reconnectAttempts: number;
	manualDisconnect: boolean;
}

function sanitizeDeviceId(raw: string): string {
	const cleaned = raw.trim().toLowerCase().replace(/[^a-z0-9._-]+/g, "-").replace(/^-+|-+$/g, "");
	return cleaned || "remote";
}

function normalizeDeviceConfig(input: Partial<RemoteDeviceConfig>): RemoteDeviceConfig {
	const id = sanitizeDeviceId(input.id || input.label || input.sshTarget || input.tcpHost || "remote");
	const transport = input.transport === "tcp" ? "tcp" : "ssh-tunnel";
	return {
		id,
		label: (input.label || id).trim(),
		transport,
		sshTarget: input.sshTarget?.trim() || undefined,
		sshPort: typeof input.sshPort === "number" && input.sshPort > 0 ? input.sshPort : undefined,
		identityFile: input.identityFile?.trim() || undefined,
		remoteSocketPath: input.remoteSocketPath?.trim() || "~/.pi/agent/lazypi/daemon.sock",
		tcpHost: input.tcpHost?.trim() || undefined,
		tcpPort: typeof input.tcpPort === "number" && input.tcpPort > 0 ? input.tcpPort : 48712,
		token: input.token?.trim() || undefined,
		enabled: input.enabled !== false,
		autoBootstrapDaemon: input.autoBootstrapDaemon !== false,
		tags: Array.isArray(input.tags) ? input.tags.map(String) : undefined,
	};
}

export function buildSshTunnelArgs(config: RemoteDeviceConfig, localTunnelSock: string): string[] {
	const remoteSock = config.remoteSocketPath || "~/.pi/agent/lazypi/daemon.sock";
	const args: string[] = [
		"-N",
		"-o", "BatchMode=yes",
		"-o", "ExitOnForwardFailure=yes",
		"-o", "ServerAliveInterval=15",
		"-o", "ServerAliveCountMax=3",
		"-o", "StreamLocalBindUnlink=yes",
		"-L", `${localTunnelSock}:${remoteSock}`,
	];
	if (config.sshPort) args.push("-p", String(config.sshPort));
	if (config.identityFile) args.push("-i", config.identityFile);
	args.push(config.sshTarget || "");
	return args;
}

export function buildRemoteAttachCommand(config: RemoteDeviceConfig, opts?: { session?: string; paneId?: string }): string {
	const target = config.sshTarget || config.tcpHost || config.label;
	if (config.sshTarget) {
		const sessionFlag = opts?.session ? ` --session ${shellQuotePosix(opts.session)}` : "";
		return `herdr --remote ${shellQuotePosix(config.sshTarget)}${sessionFlag}`;
	}
	return `ssh -t ${shellQuotePosix(target)}`;
}

export class RemoteDeviceManager {
	private readonly daemonDir: string;
	private readonly configPath: string;
	private readonly sshBin: string;
	private readonly spawnFn: typeof spawn;
	private readonly onNotification?: RemoteNotificationListener;
	private readonly onStatusChange?: RemoteStatusListener;
	private readonly devices = new Map<string, ActiveRemoteConn>();
	private stopped = false;

	constructor(options: RemoteManagerOptions = {}) {
		this.daemonDir = options.daemonDir ?? resolveDefaultDaemonDir();
		this.configPath = options.configPath ?? resolveDefaultRemoteDevicesPath(this.daemonDir);
		this.sshBin = options.sshBin ?? "ssh";
		this.spawnFn = options.spawnFn ?? spawn;
		this.onNotification = options.onNotification;
		this.onStatusChange = options.onStatusChange;
		this.loadConfig();
	}

	loadConfig(): RemoteDeviceConfig[] {
		const parsed = readJsonFile<{ devices?: RemoteDeviceConfig[] } | RemoteDeviceConfig[] | null>(this.configPath, null);
		const list = Array.isArray(parsed) ? parsed : Array.isArray(parsed?.devices) ? parsed.devices : [];
		for (const raw of list) {
			const cfg = normalizeDeviceConfig(raw);
			if (!this.devices.has(cfg.id)) {
				this.devices.set(cfg.id, this.createConnRecord(cfg));
			} else {
				const existing = this.devices.get(cfg.id)!;
				existing.config = cfg;
			}
		}
		return this.listConfigs();
	}

	saveConfig(): void {
		mkdirSync(this.daemonDir, { recursive: true, mode: 0o700 });
		writeJsonAtomic(this.configPath, { version: DAEMON_PROTOCOL_VERSION, devices: this.listConfigs() });
	}

	private createConnRecord(config: RemoteDeviceConfig): ActiveRemoteConn {
		return {
			config,
			state: "disconnected",
			socket: null,
			tunnelProc: null,
			buffer: Buffer.alloc(0),
			nextId: 1,
			pending: new Map(),
			reconnectAttempts: 0,
			manualDisconnect: false,
		};
	}

	listConfigs(): RemoteDeviceConfig[] {
		return Array.from(this.devices.values()).map((c) => ({ ...c.config }));
	}

	getStatuses(): RemoteDeviceStatus[] {
		return Array.from(this.devices.values()).map((c) => this.toStatus(c));
	}

	getStatus(hostId: string): RemoteDeviceStatus | undefined {
		const c = this.devices.get(hostId);
		return c ? this.toStatus(c) : undefined;
	}

	private toStatus(c: ActiveRemoteConn): RemoteDeviceStatus {
		return {
			host: { ...c.config },
			state: c.state,
			latencyMs: c.latencyMs,
			connectedAt: c.connectedAt,
			lastSeenAt: c.lastSeenAt,
			hostname: c.hostname,
			threadCount: c.threadCount,
			runningCount: c.runningCount,
			error: c.error,
		};
	}

	private emitStatus(c: ActiveRemoteConn): void {
		this.onStatusChange?.(this.toStatus(c));
	}

	addOrUpdateDevice(input: Partial<RemoteDeviceConfig>): RemoteDeviceConfig {
		const cfg = normalizeDeviceConfig(input);
		const existing = this.devices.get(cfg.id);
		if (existing) {
			existing.config = cfg;
			this.emitStatus(existing);
		} else {
			const rec = this.createConnRecord(cfg);
			this.devices.set(cfg.id, rec);
			this.emitStatus(rec);
		}
		this.saveConfig();
		return cfg;
	}

	async removeDevice(hostId: string): Promise<boolean> {
		const existing = this.devices.get(hostId);
		if (!existing) return false;
		await this.disconnect(hostId);
		this.devices.delete(hostId);
		this.saveConfig();
		return true;
	}

	async connect(hostId: string): Promise<RemoteDeviceStatus> {
		const conn = this.devices.get(hostId);
		if (!conn) throw new Error(`Unknown remote device: ${hostId}`);
		if (conn.state === "connected" && conn.socket && !conn.socket.destroyed) {
			return this.toStatus(conn);
		}
		conn.manualDisconnect = false;
		if (conn.reconnectTimer) {
			clearTimeout(conn.reconnectTimer);
			conn.reconnectTimer = undefined;
		}
		conn.state = "connecting";
		conn.error = undefined;
		this.emitStatus(conn);

		try {
			let socket: net.Socket;
			if (conn.config.transport === "tcp") {
				if (!conn.config.tcpHost || !conn.config.tcpPort) {
					throw new Error("TCP transport requires tcpHost and tcpPort");
				}
				socket = await this.openTcpSocket(conn.config.tcpHost, conn.config.tcpPort);
			} else {
				if (!conn.config.sshTarget) {
					throw new Error("SSH tunnel transport requires sshTarget");
				}
				socket = await this.openSshTunnelSocket(conn);
			}
			this.attachSocket(conn, socket);
			const started = Date.now();
			const reg = await this.request(hostId, "client.register", {
				clientKind: "remote-relay",
				name: `lazypi-relay:${hostId}`,
				token: conn.config.token,
			}, 8000) as { hostname?: string } | undefined;
			conn.latencyMs = Math.max(1, Date.now() - started);
			conn.connectedAt = Date.now();
			conn.lastSeenAt = conn.connectedAt;
			conn.hostname = typeof reg?.hostname === "string" ? reg.hostname : conn.config.label;
			conn.state = "connected";
			conn.reconnectAttempts = 0;
			conn.error = undefined;
			this.emitStatus(conn);
			try {
				await this.request(hostId, "threads.subscribe", {}, 4000);
			} catch {
			}
			return this.toStatus(conn);
		} catch (err) {
			this.cleanupConnResources(conn);
			conn.state = "error";
			conn.error = err instanceof Error ? err.message : String(err);
			this.emitStatus(conn);
			this.scheduleReconnect(conn);
			return this.toStatus(conn);
		}
	}

	async disconnect(hostId: string): Promise<void> {
		const conn = this.devices.get(hostId);
		if (!conn) return;
		conn.manualDisconnect = true;
		if (conn.reconnectTimer) {
			clearTimeout(conn.reconnectTimer);
			conn.reconnectTimer = undefined;
		}
		this.cleanupConnResources(conn);
		conn.state = "disconnected";
		conn.error = undefined;
		this.emitStatus(conn);
	}

	async stopAll(): Promise<void> {
		this.stopped = true;
		for (const hostId of Array.from(this.devices.keys())) {
			await this.disconnect(hostId);
		}
	}

	private openTcpSocket(host: string, port: number): Promise<net.Socket> {
		return new Promise((resolve, reject) => {
			const sock = net.createConnection({ host, port });
			const timer = setTimeout(() => {
				sock.destroy();
				reject(new Error(`TCP connect timeout to ${host}:${port}`));
			}, 8000);
			sock.once("connect", () => {
				clearTimeout(timer);
				resolve(sock);
			});
			sock.once("error", (err) => {
				clearTimeout(timer);
				reject(err);
			});
		});
	}

	private openUnixSocket(socketPath: string): Promise<net.Socket> {
		return new Promise((resolve, reject) => {
			const sock = net.createConnection(socketPath);
			const timer = setTimeout(() => {
				sock.destroy();
				reject(new Error(`Unix socket connect timeout: ${socketPath}`));
			}, 3000);
			sock.once("connect", () => {
				clearTimeout(timer);
				resolve(sock);
			});
			sock.once("error", (err) => {
				clearTimeout(timer);
				reject(err);
			});
		});
	}

	private async openSshTunnelSocket(conn: ActiveRemoteConn): Promise<net.Socket> {
		const tunnelsDir = join(this.daemonDir, "tunnels");
		mkdirSync(tunnelsDir, { recursive: true, mode: 0o700 });
		const localSock = join(tunnelsDir, `${conn.config.id}.sock`);
		try { rmSync(localSock, { force: true }); } catch {}
		conn.localTunnelSock = localSock;
		const args = buildSshTunnelArgs(conn.config, localSock);
		const proc = this.spawnFn(this.sshBin, args, { stdio: ["ignore", "ignore", "pipe"] });
		conn.tunnelProc = proc;
		let stderr = "";
		proc.stderr?.on("data", (chunk: Buffer) => {
			if (stderr.length < 1024) stderr += chunk.toString("utf8");
		});
		let exited = false;
		let exitCode: number | null = null;
		proc.once("exit", (code) => {
			exited = true;
			exitCode = code;
		});
		const deadline = Date.now() + 8000;
		while (Date.now() < deadline) {
			if (exited) {
				throw new Error(`SSH tunnel exited (${exitCode ?? "unknown"}): ${stderr.trim() || "failed"}`);
			}
			if (existsSync(localSock)) {
				try {
					return await this.openUnixSocket(localSock);
				} catch {
				}
			}
			await new Promise((r) => setTimeout(r, 120));
		}
		throw new Error(`Timed out waiting for SSH tunnel to ${conn.config.sshTarget}`);
	}

	private attachSocket(conn: ActiveRemoteConn, socket: net.Socket): void {
		conn.socket = socket;
		conn.buffer = Buffer.alloc(0);
		socket.on("data", (chunk: Buffer) => {
			conn.lastSeenAt = Date.now();
			conn.buffer = Buffer.concat([conn.buffer, chunk]);
			if (conn.buffer.length > DAEMON_MAX_FRAME_BYTES) {
				socket.destroy(new Error("Remote frame exceeds max size"));
				return;
			}
			while (true) {
				const nl = conn.buffer.indexOf(0x0a);
				if (nl === -1) break;
				const line = conn.buffer.subarray(0, nl).toString("utf8").trim();
				conn.buffer = conn.buffer.subarray(nl + 1);
				if (!line) continue;
				this.handleIncomingFrame(conn, line);
			}
		});
		socket.on("close", () => {
			if (conn.socket !== socket) return;
			this.cleanupConnResources(conn);
			if (!conn.manualDisconnect && !this.stopped) {
				conn.state = "disconnected";
				this.emitStatus(conn);
				this.scheduleReconnect(conn);
			}
		});
		socket.on("error", (err) => {
			conn.error = err.message;
		});
	}

	private handleIncomingFrame(conn: ActiveRemoteConn, line: string): void {
		let msg: Record<string, unknown>;
		try {
			msg = JSON.parse(line) as Record<string, unknown>;
		} catch {
			return;
		}
		if (typeof msg.id === "number" && conn.pending.has(msg.id)) {
			const pending = conn.pending.get(msg.id)!;
			conn.pending.delete(msg.id);
			clearTimeout(pending.timer);
			if (msg.error && typeof msg.error === "object") {
				const errObj = msg.error as { message?: string };
				pending.reject(new Error(errObj.message || "Remote RPC error"));
			} else {
				pending.resolve(msg.result);
			}
			return;
		}
		if (typeof msg.method === "string") {
			this.onNotification?.(conn.config.id, {
				jsonrpc: "2.0",
				method: msg.method,
				params: msg.params && typeof msg.params === "object" ? (msg.params as Record<string, unknown>) : undefined,
			});
		}
	}

	private cleanupConnResources(conn: ActiveRemoteConn): void {
		for (const [, p] of conn.pending) {
			clearTimeout(p.timer);
			p.reject(new Error("Remote connection closed"));
		}
		conn.pending.clear();
		if (conn.socket) {
			const s = conn.socket;
			conn.socket = null;
			try { s.destroy(); } catch {}
		}
		if (conn.tunnelProc) {
			const p = conn.tunnelProc;
			conn.tunnelProc = null;
			try { p.kill("SIGTERM"); } catch {}
		}
		if (conn.localTunnelSock) {
			try { rmSync(conn.localTunnelSock, { force: true }); } catch {}
			conn.localTunnelSock = undefined;
		}
	}

	private scheduleReconnect(conn: ActiveRemoteConn): void {
		if (this.stopped || conn.manualDisconnect || !conn.config.enabled) return;
		conn.reconnectAttempts += 1;
		const delay = Math.min(15_000, 1000 * Math.pow(2, Math.min(conn.reconnectAttempts - 1, 4)));
		conn.reconnectTimer = setTimeout(() => {
			conn.reconnectTimer = undefined;
			void this.connect(conn.config.id);
		}, delay);
		conn.reconnectTimer.unref?.();
	}

	request(hostId: string, method: string, params?: Record<string, unknown>, timeoutMs = 15_000): Promise<unknown> {
		const conn = this.devices.get(hostId);
		if (!conn || !conn.socket || conn.socket.destroyed) {
			return Promise.reject(new Error(`Remote device "${hostId}" is not connected`));
		}
		const id = conn.nextId++;
		return new Promise((resolve, reject) => {
			const timer = setTimeout(() => {
				conn.pending.delete(id);
				reject(new Error(`Remote RPC timeout (${method} @ ${hostId})`));
			}, timeoutMs);
			conn.pending.set(id, { resolve, reject, timer });
			const cleanParams = params ? { ...params } : undefined;
			if (cleanParams && "hostId" in cleanParams) delete cleanParams.hostId;
			conn.socket!.write(encodeNdjsonFrame({ jsonrpc: "2.0", id, method, params: cleanParams }));
		});
	}

	async collectRemoteThreads(cwd?: string): Promise<Array<{ hostId: string; label: string; nodes: unknown[] }>> {
		const out: Array<{ hostId: string; label: string; nodes: unknown[] }> = [];
		for (const conn of this.devices.values()) {
			if (conn.state !== "connected") continue;
			try {
				const res = await this.request(conn.config.id, "threads.list", { includeRemote: false, cwd }, 5000) as { nodes?: unknown[] };
				const nodes = Array.isArray(res?.nodes) ? res.nodes : [];
				conn.threadCount = nodes.length;
				conn.runningCount = nodes.filter((n) => (n as { status?: string })?.status === "running").length;
				out.push({ hostId: conn.config.id, label: conn.config.label, nodes });
			} catch {
			}
		}
		return out;
	}
}
