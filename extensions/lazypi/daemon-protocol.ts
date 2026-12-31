import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { readJsonFile } from "./fs-utils.ts";
import { resolveAgentDir } from "./persistence.ts";

export const DAEMON_PROTOCOL_VERSION = 1;
export const DAEMON_MAX_FRAME_BYTES = 4 * 1024 * 1024;

export const DAEMON_ERR_PARSE = -32700;
export const DAEMON_ERR_INVALID_REQUEST = -32600;
export const DAEMON_ERR_METHOD_NOT_FOUND = -32601;
export const DAEMON_ERR_INVALID_PARAMS = -32602;
export const DAEMON_ERR_INTERNAL = -32603;
export const DAEMON_ERR_UNAUTHORIZED = -32001;
export const DAEMON_ERR_UNAVAILABLE = -32002;
export const DAEMON_ERR_REMOTE_OFFLINE = -32003;

export interface DaemonMetaRecord {
	pid: number;
	version: number;
	socketPath: string;
	tcpHost?: string;
	tcpPort?: number;
	hostname: string;
	cwd: string;
	startedAt: number;
	tokenRequired?: boolean;
}

export interface DaemonRpcRequest {
	jsonrpc: "2.0";
	id?: string | number | null;
	method: string;
	params?: Record<string, unknown>;
}

export interface DaemonRpcSuccess {
	jsonrpc: "2.0";
	id: string | number | null;
	result: unknown;
}

export interface DaemonRpcFailure {
	jsonrpc: "2.0";
	id: string | number | null;
	error: {
		code: number;
		message: string;
		data?: unknown;
	};
}

export interface DaemonRpcNotification {
	jsonrpc: "2.0";
	method: string;
	params?: Record<string, unknown>;
}

export type DaemonWireMessage = DaemonRpcRequest | DaemonRpcSuccess | DaemonRpcFailure | DaemonRpcNotification;

export type RemoteTransportKind = "tcp" | "ssh-tunnel";

export interface RemoteDeviceConfig {
	id: string;
	label: string;
	transport: RemoteTransportKind;
	sshTarget?: string;
	sshPort?: number;
	identityFile?: string;
	remoteSocketPath?: string;
	tcpHost?: string;
	tcpPort?: number;
	token?: string;
	enabled?: boolean;
	autoBootstrapDaemon?: boolean;
	tags?: string[];
}

export type RemoteConnectionState = "connected" | "connecting" | "disconnected" | "error";

export interface RemoteDeviceStatus {
	host: RemoteDeviceConfig;
	state: RemoteConnectionState;
	latencyMs?: number;
	connectedAt?: number;
	lastSeenAt?: number;
	hostname?: string;
	threadCount?: number;
	runningCount?: number;
	error?: string;
}

export interface DaemonClientRegistration {
	clientKind: "tui" | "cli" | "remote-relay";
	name?: string;
	version?: string;
	capabilities?: string[];
}

export function resolveDefaultDaemonDir(homeDir = homedir()): string {
	const override = process.env.LAZYPI_DAEMON_DIR?.trim();
	if (override) return override;
	return join(resolveAgentDir(homeDir), "lazypi");
}

export function resolveDefaultDaemonSocketPath(daemonDir = resolveDefaultDaemonDir()): string {
	const override = process.env.LAZYPI_DAEMON_SOCK?.trim();
	if (override) return override;
	return join(daemonDir, "daemon.sock");
}

export function resolveDefaultDaemonMetaPath(daemonDir = resolveDefaultDaemonDir()): string {
	return join(daemonDir, "daemon.json");
}

export function resolveDefaultRemoteDevicesPath(daemonDir = resolveDefaultDaemonDir()): string {
	return join(daemonDir, "remote-devices.json");
}

export function readDaemonMeta(daemonDir = resolveDefaultDaemonDir()): DaemonMetaRecord | null {
	const metaPath = resolveDefaultDaemonMetaPath(daemonDir);
	if (!existsSync(metaPath)) return null;
	const parsed = readJsonFile<Partial<DaemonMetaRecord> | null>(metaPath, null);
	if (!parsed || typeof parsed.pid !== "number" || typeof parsed.socketPath !== "string") return null;
	return {
		pid: parsed.pid,
		version: typeof parsed.version === "number" ? parsed.version : DAEMON_PROTOCOL_VERSION,
		socketPath: parsed.socketPath,
		tcpHost: typeof parsed.tcpHost === "string" ? parsed.tcpHost : undefined,
		tcpPort: typeof parsed.tcpPort === "number" ? parsed.tcpPort : undefined,
		hostname: typeof parsed.hostname === "string" ? parsed.hostname : "localhost",
		cwd: typeof parsed.cwd === "string" ? parsed.cwd : process.cwd(),
		startedAt: typeof parsed.startedAt === "number" ? parsed.startedAt : 0,
		tokenRequired: parsed.tokenRequired === true,
	};
}

export function encodeNdjsonFrame(payload: unknown): string {
	return JSON.stringify(payload) + "\n";
}

export function isDaemonHostLocal(hostId: unknown): boolean {
	return typeof hostId !== "string" || hostId.trim() === "" || hostId === "local";
}

export function buildRpcResult(id: string | number | null, result: unknown): DaemonRpcSuccess {
	return { jsonrpc: "2.0", id, result };
}

export function buildRpcError(
	id: string | number | null,
	code: number,
	message: string,
	data?: unknown,
): DaemonRpcFailure {
	return {
		jsonrpc: "2.0",
		id,
		error: data === undefined ? { code, message } : { code, message, data },
	};
}

export function buildRpcNotification(method: string, params?: Record<string, unknown>): DaemonRpcNotification {
	return params === undefined ? { jsonrpc: "2.0", method } : { jsonrpc: "2.0", method, params };
}
