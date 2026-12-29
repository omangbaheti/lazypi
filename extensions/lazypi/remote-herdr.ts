import { execFile, spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import { isKeyRelease, matchesKey, truncateToWidth } from "@earendil-works/pi-tui";
import {
	PALETTE,
	padRight,
	paint,
	paintSelectedRow,
	renderBoxPane,
	renderInputText,
	sanitizeTerminalLine,
	stripForcedBg,
} from "./ansi.ts";
import {
	type HerdrBridge,
	requestHerdrSocket,
	resolveHerdrSocketPath,
	shellQuotePosix,
} from "./herdr-bridge.ts";
import { getGlyphs, type LazyPiGlyphs } from "./terminal.ts";
import type { ThreadNode, ThreadStatus } from "./types.ts";

const execFileAsync = promisify(execFile);

export interface RemoteHostConfig {
	id: string;
	label: string;
	sshTarget: string;
	hostName?: string;
	user?: string;
	port?: number;
	identityFile?: string;
	remoteSocketPath?: string;
	remoteSessionDir?: string;
	enabled?: boolean;
	tags?: string[];
}

export interface RemoteSessionInfo {
	id: string;
	hostId: string;
	name: string;
	cwd: string;
	status: ThreadStatus;
	paneId?: string;
	tabId?: string;
	workspaceId?: string;
	sessionFile?: string;
	updatedAt: number;
	model?: string;
}

export type RemoteHostState = "online" | "offline" | "auth-error" | "timeout";

export interface RemoteHostSnapshot {
	host: RemoteHostConfig;
	state: RemoteHostState;
	latencyMs?: number;
	fetchedAt: number;
	sessions: RemoteSessionInfo[];
	error?: string;
}

export interface ExecFileOptions {
	timeout?: number;
	maxBuffer?: number;
	input?: string;
}

export type ExecFileFn = (
	cmd: string,
	args: string[],
	options?: ExecFileOptions,
) => Promise<{ stdout: string; stderr: string }>;

export interface RemoteThreadNode extends ThreadNode {
	remoteHostId: string;
	remoteHostLabel: string;
	remoteHostState: RemoteHostState;
	remoteLatencyMs?: number;
	remoteSession?: RemoteSessionInfo;
	isRemoteHostGroup?: boolean;
}

export interface RemoteAttachCommand {
	cmd: string;
	args: string[];
	shellCommand: string;
}

export interface RemoteAttachResult {
	ok: boolean;
	mode: "herdr-tab" | "command";
	cmd: string;
	args: string[];
	shellCommand: string;
	tabId?: string;
	paneId?: string;
	error?: string;
}

export interface RemoteSpawnOptions {
	cwd: string;
	label: string;
	prompt?: string;
	worktreeBranch?: string;
	timeoutMs?: number;
}

export interface RemoteSpawnResult {
	ok: boolean;
	sessionId?: string;
	paneId?: string;
	tabId?: string;
	cwd?: string;
	error?: string;
}

export interface RemoteSteerResult {
	ok: boolean;
	deliveredTo?: string;
	error?: string;
}

export interface RemoteHitRegion {
	x: number;
	y: number;
	width: number;
	height: number;
	action:
		| { type: "select_row"; index: number }
		| { type: "attach_session"; hostId: string; sessionId: string };
}

const DEFAULT_CONNECT_TIMEOUT_SEC = 5;
const DEFAULT_SERVER_ALIVE_INTERVAL = 5;
const DEFAULT_POLL_INTERVAL_MS = 15_000;
const DEFAULT_BASE_BACKOFF_MS = 5_000;
const DEFAULT_MAX_BACKOFF_MS = 120_000;
const DEFAULT_MAX_BUFFER = 2 * 1024 * 1024;
const UNSAFE_SSH_TARGET_RE = /[\x00-\x1f\x7f\s]/;
const UNSAFE_CTRL_RE = /[\x00-\x1f\x7f]/;

function cleanRemoteText(text: string): string {
	return stripForcedBg(sanitizeTerminalLine(text));
}

export function resolveRemoteHostsConfigPath(
	overridePath?: string,
	home: string = homedir(),
): string {
	if (overridePath?.trim()) return overridePath.trim();
	return join(home, ".pi", "agent", "lazypi", "remote-hosts.json");
}

export function validateSshTarget(sshTarget: string): string {
	const trimmed = sshTarget.trim();
	if (!trimmed) {
		throw new Error("Invalid sshTarget: must not be empty");
	}
	if (trimmed.startsWith("-")) {
		throw new Error(`Invalid sshTarget "${trimmed}": must not start with '-'`);
	}
	if (UNSAFE_SSH_TARGET_RE.test(trimmed)) {
		throw new Error(`Invalid sshTarget "${trimmed}": contains whitespace or control characters`);
	}
	return trimmed;
}

export function validateIdentityFile(identityFile: string): string {
	const trimmed = identityFile.trim();
	if (!trimmed) {
		throw new Error("Invalid identityFile: must not be empty");
	}
	if (trimmed.startsWith("-")) {
		throw new Error(`Invalid identityFile "${trimmed}": must not start with '-'`);
	}
	if (UNSAFE_CTRL_RE.test(trimmed)) {
		throw new Error("Invalid identityFile: contains control characters");
	}
	return trimmed;
}

export function validatePort(port: number): number {
	if (!Number.isInteger(port) || port < 1 || port > 65535) {
		throw new Error(`Invalid SSH port "${port}": must be an integer between 1 and 65535`);
	}
	return port;
}

export function loadRemoteHosts(configPath?: string): RemoteHostConfig[] {
	const path = resolveRemoteHostsConfigPath(configPath);
	if (!existsSync(path)) return [];
	try {
		const raw = readFileSync(path, "utf8");
		const parsed = JSON.parse(raw) as unknown;
		const list = Array.isArray(parsed)
			? parsed
			: parsed && typeof parsed === "object" && Array.isArray((parsed as { hosts?: unknown }).hosts)
				? (parsed as { hosts: unknown[] }).hosts
				: [];
		const hosts: RemoteHostConfig[] = [];
		for (const item of list) {
			if (!item || typeof item !== "object") continue;
			const rec = item as Record<string, unknown>;
			if (typeof rec.id !== "string" || !rec.id.trim()) continue;
			if (typeof rec.sshTarget !== "string" || !rec.sshTarget.trim()) continue;

			let sshTarget: string;
			try {
				sshTarget = validateSshTarget(rec.sshTarget);
			} catch {
				continue;
			}

			let identityFile: string | undefined;
			if (typeof rec.identityFile === "string" && rec.identityFile.trim()) {
				try {
					identityFile = validateIdentityFile(rec.identityFile);
				} catch {
					continue;
				}
			}

			const host: RemoteHostConfig = {
				id: rec.id.trim(),
				label: typeof rec.label === "string" && rec.label.trim() ? rec.label.trim() : rec.id.trim(),
				sshTarget,
				enabled: typeof rec.enabled === "boolean" ? rec.enabled : true,
			};
			if (typeof rec.hostName === "string" && rec.hostName.trim()) {
				host.hostName = rec.hostName.trim();
			}
			if (typeof rec.user === "string" && rec.user.trim()) {
				host.user = rec.user.trim();
			}
			if (typeof rec.port === "number" && Number.isInteger(rec.port) && rec.port >= 1 && rec.port <= 65535) {
				host.port = rec.port;
			}
			if (identityFile) {
				host.identityFile = identityFile;
			}
			if (typeof rec.remoteSocketPath === "string" && rec.remoteSocketPath.trim()) {
				host.remoteSocketPath = rec.remoteSocketPath.trim();
			}
			if (typeof rec.remoteSessionDir === "string" && rec.remoteSessionDir.trim()) {
				host.remoteSessionDir = rec.remoteSessionDir.trim();
			}
			if (Array.isArray(rec.tags)) {
				const tags = rec.tags.filter((t): t is string => typeof t === "string" && t.trim().length > 0);
				if (tags.length > 0) host.tags = tags;
			}
			hosts.push(host);
		}
		return hosts;
	} catch {
		return [];
	}
}

export function saveRemoteHosts(hosts: RemoteHostConfig[], configPath?: string): void {
	const path = resolveRemoteHostsConfigPath(configPath);
	mkdirSync(dirname(path), { recursive: true });
	const payload = {
		version: 1,
		hosts: hosts.map((h) => ({
			id: h.id,
			label: h.label,
			sshTarget: h.sshTarget,
			...(h.hostName ? { hostName: h.hostName } : {}),
			...(h.user ? { user: h.user } : {}),
			...(h.port !== undefined ? { port: h.port } : {}),
			...(h.identityFile ? { identityFile: h.identityFile } : {}),
			...(h.remoteSocketPath ? { remoteSocketPath: h.remoteSocketPath } : {}),
			...(h.remoteSessionDir ? { remoteSessionDir: h.remoteSessionDir } : {}),
			enabled: h.enabled ?? true,
			...(h.tags && h.tags.length > 0 ? { tags: h.tags } : {}),
		})),
	};
	writeFileSync(path, `${JSON.stringify(payload, null, 2)}\n`, "utf8");
}

function stripSshQuotes(value: string): string {
	const trimmed = value.trim();
	if (
		(trimmed.startsWith('"') && trimmed.endsWith('"')) ||
		(trimmed.startsWith("'") && trimmed.endsWith("'"))
	) {
		return trimmed.slice(1, -1);
	}
	return trimmed;
}

/**
 * Parses an OpenSSH config file (~/.ssh/config) into RemoteHostConfig entries.
 * Preserves the SSH config alias as `sshTarget` so ProxyJump/ProxyCommand/other
 * host-scoped SSH options continue to apply, while storing HostName/User as metadata.
 * Skips wildcard/negated Host patterns (*, ?, !).
 */
export function parseSshConfigHosts(rawConfig: string): RemoteHostConfig[] {
	interface Stanza {
		aliases: string[];
		hostName?: string;
		user?: string;
		port?: number;
		identityFile?: string;
	}

	const stanzas: Stanza[] = [];
	let current: Stanza | null = null;

	for (const rawLine of rawConfig.split(/\r?\n/)) {
		const trimmed = rawLine.trim();
		if (!trimmed || trimmed.startsWith("#")) continue;

		// Strip trailing inline comments outside quotes
		let cleaned = "";
		let inQuote: string | null = null;
		for (let i = 0; i < trimmed.length; i++) {
			const ch = trimmed[i]!;
			if (inQuote) {
				if (ch === inQuote) inQuote = null;
				cleaned += ch;
			} else if (ch === '"' || ch === "'") {
				inQuote = ch;
				cleaned += ch;
			} else if (ch === "#") {
				break;
			} else {
				cleaned += ch;
			}
		}
		cleaned = cleaned.trim();
		if (!cleaned) continue;

		const match = cleaned.match(/^([A-Za-z][A-Za-z0-9]*)(?:\s*=\s*|\s+)(.+)$/);
		if (!match) continue;
		const key = match[1]!.toLowerCase();
		const value = match[2]!.trim();

		if (key === "host") {
			const aliases = value
				.split(/\s+/)
				.map(stripSshQuotes)
				.filter((a) => a.length > 0 && !a.includes("*") && !a.includes("?") && !a.startsWith("!"));
			if (aliases.length === 0) {
				current = null;
				continue;
			}
			current = { aliases };
			stanzas.push(current);
			continue;
		}

		if (!current) continue;

		if (key === "hostname" && !current.hostName) {
			current.hostName = stripSshQuotes(value);
		} else if (key === "user" && !current.user) {
			current.user = stripSshQuotes(value);
		} else if (key === "port" && current.port === undefined) {
			const parsedPort = Number.parseInt(stripSshQuotes(value), 10);
			if (Number.isInteger(parsedPort) && parsedPort >= 1 && parsedPort <= 65535) {
				current.port = parsedPort;
			}
		} else if (key === "identityfile" && !current.identityFile) {
			const candidate = stripSshQuotes(value);
			try {
				current.identityFile = validateIdentityFile(candidate);
			} catch {
				// Ignore invalid identityFile entries
			}
		}
	}

	const results: RemoteHostConfig[] = [];
	const seenIds = new Set<string>();

	for (const stanza of stanzas) {
		for (const alias of stanza.aliases) {
			if (seenIds.has(alias)) continue;
			if (alias.startsWith("-") || UNSAFE_SSH_TARGET_RE.test(alias)) continue;
			seenIds.add(alias);

			const config: RemoteHostConfig = {
				id: alias,
				label: alias,
				sshTarget: alias,
				enabled: true,
			};
			if (stanza.hostName) config.hostName = stanza.hostName;
			if (stanza.user) config.user = stanza.user;
			if (stanza.port !== undefined) config.port = stanza.port;
			if (stanza.identityFile) config.identityFile = stanza.identityFile;
			results.push(config);
		}
	}

	return results;
}

export function buildSshBaseArgs(
	host: RemoteHostConfig,
	options?: {
		connectTimeoutSec?: number;
		serverAliveInterval?: number;
		allocateTty?: boolean;
		batchMode?: boolean;
	},
): string[] {
	const target = validateSshTarget(host.sshTarget);
	const connectTimeoutSec = Math.max(1, Math.floor(options?.connectTimeoutSec ?? DEFAULT_CONNECT_TIMEOUT_SEC));
	const serverAliveInterval = Math.max(1, Math.floor(options?.serverAliveInterval ?? DEFAULT_SERVER_ALIVE_INTERVAL));
	const batchMode = options?.batchMode ?? true;

	const args: string[] = [];
	if (batchMode) {
		args.push("-o", "BatchMode=yes");
	}
	args.push(
		"-o",
		`ConnectTimeout=${connectTimeoutSec}`,
		"-o",
		`ServerAliveInterval=${serverAliveInterval}`,
	);

	if (options?.allocateTty) {
		args.push("-t");
	}
	if (host.port !== undefined) {
		const port = validatePort(host.port);
		args.push("-p", String(port));
	}
	if (host.identityFile) {
		const idFile = validateIdentityFile(host.identityFile);
		args.push("-i", idFile);
	}

	args.push("--", target);
	return args;
}

export const defaultExecFileFn: ExecFileFn = async (cmd, args, options) => {
	const timeout = options?.timeout ?? 10_000;
	const maxBuffer = options?.maxBuffer ?? DEFAULT_MAX_BUFFER;

	if (options?.input === undefined) {
		const res = await execFileAsync(cmd, args, { timeout, maxBuffer, encoding: "utf8" });
		return { stdout: String(res.stdout ?? ""), stderr: String(res.stderr ?? "") };
	}

	return await new Promise<{ stdout: string; stderr: string }>((resolve, reject) => {
		const child = spawn(cmd, args, { stdio: ["pipe", "pipe", "pipe"] });
		let stdout = "";
		let stderr = "";
		let settled = false;
		let killTimer: ReturnType<typeof setTimeout> | null = null;

		const terminateChild = () => {
			try {
				child.kill("SIGTERM");
			} catch {
				// ignore
			}
			killTimer = setTimeout(() => {
				try {
					child.kill("SIGKILL");
				} catch {
					// ignore
				}
			}, 500);
			if (typeof killTimer.unref === "function") killTimer.unref();
		};

		const cleanup = () => {
			clearTimeout(timer);
			if (killTimer) {
				clearTimeout(killTimer);
				killTimer = null;
			}
		};

		const timer = setTimeout(() => {
			if (settled) return;
			settled = true;
			terminateChild();
			const err = new Error(`Command timed out after ${timeout}ms`) as Error & {
				code?: string;
				killed?: boolean;
				stderr?: string;
			};
			err.code = "ETIMEDOUT";
			err.killed = true;
			err.stderr = stderr;
			reject(err);
		}, timeout);

		child.stdout.setEncoding("utf8");
		child.stderr.setEncoding("utf8");
		child.stdout.on("data", (chunk: string) => {
			if (settled) return;
			if (stdout.length + chunk.length > maxBuffer) {
				settled = true;
				cleanup();
				terminateChild();
				const err = new Error(`stdout maxBuffer (${maxBuffer}) exceeded`) as Error & { code?: string };
				err.code = "ERR_CHILD_PROCESS_STDIO_MAXBUFFER";
				reject(err);
				return;
			}
			stdout += chunk;
		});
		child.stderr.on("data", (chunk: string) => {
			if (settled) return;
			if (stderr.length + chunk.length > maxBuffer) {
				settled = true;
				cleanup();
				terminateChild();
				const err = new Error(`stderr maxBuffer (${maxBuffer}) exceeded`) as Error & { code?: string };
				err.code = "ERR_CHILD_PROCESS_STDIO_MAXBUFFER";
				reject(err);
				return;
			}
			stderr += chunk;
		});
		child.on("error", (err) => {
			if (settled) return;
			settled = true;
			cleanup();
			reject(err);
		});
		child.on("close", (code) => {
			if (settled) return;
			settled = true;
			cleanup();
			if (code === 0) {
				resolve({ stdout, stderr });
			} else {
				const err = new Error(stderr.trim() || `Command exited with code ${code}`) as Error & {
					code?: number | null;
					stdout?: string;
					stderr?: string;
				};
				err.code = code;
				err.stdout = stdout;
				err.stderr = stderr;
				reject(err);
			}
		});

		child.stdin.end(options.input, "utf8");
	});
};

function normalizeRemoteStatus(raw?: string): ThreadStatus {
	const value = (raw ?? "").toLowerCase().trim();
	if (value === "working" || value === "running" || value === "busy") return "working";
	if (value === "blocked" || value === "waiting" || value === "attention") return "blocked";
	if (value === "done" || value === "completed") return "done";
	if (value === "error" || value === "failed") return "error";
	if (value === "cancelled" || value === "canceled") return "cancelled";
	if (value === "parked") return "parked";
	return "idle";
}

export function buildRemoteProbeCommand(host: RemoteHostConfig): string {
	const socketExpr = host.remoteSocketPath
		? JSON.stringify(host.remoteSocketPath)
		: "process.env.HERDR_SOCKET_PATH || path.join(os.homedir(), '.config', 'herdr', 'herdr.sock')";
	const sessionDirExpr = host.remoteSessionDir
		? JSON.stringify(host.remoteSessionDir)
		: "path.join(os.homedir(), '.pi', 'agent', 'sessions')";

	const script = [
		"const fs=require('fs'),os=require('os'),path=require('path'),net=require('net');",
		`const sock=${socketExpr};const sdir=${sessionDirExpr};`,
		"function parseMeta(p,stem){let id=stem,name=stem,cwd=os.homedir();try{const fd=fs.openSync(p,'r');const buf=Buffer.alloc(8192);const n=fs.readSync(fd,buf,0,8192,0);fs.closeSync(fd);const lines=buf.toString('utf8',0,n).split('\\n');for(const ln of lines){const t=ln.trim();if(!t)continue;try{const j=JSON.parse(t);if(j.type==='session'){if(typeof j.id==='string'&&j.id)id=j.id;if(typeof j.cwd==='string'&&j.cwd)cwd=j.cwd;}else if(j.type==='session_info'){if(typeof j.name==='string'&&j.name)name=j.name;}}catch{}}}catch{}return{id,name,cwd};}",
		"function scanDir(dir,depth,out){try{for(const ent of fs.readdirSync(dir,{withFileTypes:true})){const p=path.join(dir,ent.name);if(ent.isDirectory()&&depth<2){scanDir(p,depth+1,out);}else if(ent.isFile()&&ent.name.endsWith('.jsonl')){const st=fs.statSync(p);const stem=ent.name.replace(/\\.jsonl$/,'');const meta=parseMeta(p,stem);out.push({id:meta.id,name:meta.name,cwd:meta.cwd,status:'idle',sessionFile:p,updatedAt:st.mtimeMs});}}}catch{}}",
		"function readSessions(){const out=[];if(fs.existsSync(sdir))scanDir(sdir,0,out);return out;}",
		"function queryHerdr(){return new Promise((res)=>{if(!sock||!fs.existsSync(sock))return res([]);const c=net.createConnection(sock);let buf='';let done=false;const finish=(v)=>{if(done)return;done=true;clearTimeout(t);try{c.destroy();}catch{}res(v);};const t=setTimeout(()=>finish([]),1500);c.on('connect',()=>{c.write(JSON.stringify({id:'1',method:'session.snapshot',params:{}})+'\\n');});c.on('data',(d)=>{buf+=d.toString('utf8');const nl=buf.indexOf('\\n');if(nl>=0){try{const msg=JSON.parse(buf.slice(0,nl));const snap=(msg&&msg.result&&msg.result.snapshot)||(msg&&msg.result)||{};const panes=(Array.isArray(snap.agents)&&snap.agents.length?snap.agents:snap.panes)||[];finish(panes);}catch{finish([]);}}});c.on('error',()=>finish([]));});}",
		"Promise.all([queryHerdr(),Promise.resolve(readSessions())]).then(([panes,sessions])=>{process.stdout.write(JSON.stringify({panes,sessions}));}).catch(()=>{process.stdout.write(JSON.stringify({panes:[],sessions:[]}));});",
	].join("");

	return `node -e ${shellQuotePosix(script)}`;
}

export function parseRemoteProbeOutput(
	hostId: string,
	stdout: string,
	now: number = Date.now(),
): RemoteSessionInfo[] {
	const trimmed = stdout.trim();
	if (!trimmed) return [];

	let parsed: unknown;
	try {
		parsed = JSON.parse(trimmed);
	} catch {
		const start = trimmed.indexOf("{");
		const end = trimmed.lastIndexOf("}");
		if (start < 0 || end <= start) return [];
		try {
			parsed = JSON.parse(trimmed.slice(start, end + 1));
		} catch {
			return [];
		}
	}

	if (!parsed || typeof parsed !== "object") return [];
	const obj = parsed as { panes?: unknown[]; sessions?: unknown[] };
	const byKey = new Map<string, RemoteSessionInfo>();

	if (Array.isArray(obj.panes)) {
		for (const item of obj.panes) {
			if (!item || typeof item !== "object") continue;
			const p = item as Record<string, unknown>;
			const paneId = typeof p.pane_id === "string" ? p.pane_id : typeof p.paneId === "string" ? p.paneId : undefined;
			const sessionRef = p.agent_session as Record<string, unknown> | undefined;
			const sessionFile =
				typeof p.sessionFile === "string"
					? p.sessionFile
					: typeof sessionRef?.value === "string"
						? sessionRef.value
						: undefined;
			const id =
				typeof p.id === "string" && p.id.trim()
					? p.id.trim()
					: paneId || sessionFile || `pane-${byKey.size + 1}`;
			const cwd =
				typeof p.foreground_cwd === "string" && p.foreground_cwd
					? p.foreground_cwd
					: typeof p.cwd === "string" && p.cwd
						? p.cwd
						: "~";
			const name =
				typeof p.name === "string" && p.name.trim()
					? p.name.trim()
					: typeof p.terminal_title_stripped === "string" && p.terminal_title_stripped.trim()
						? p.terminal_title_stripped.trim()
						: typeof p.terminal_title === "string" && p.terminal_title.trim()
							? p.terminal_title.trim()
							: id;
			const status = normalizeRemoteStatus(
				typeof p.agent_status === "string" ? p.agent_status : typeof p.status === "string" ? p.status : undefined,
			);
			const updatedAt = typeof p.updatedAt === "number" && Number.isFinite(p.updatedAt) ? p.updatedAt : now;
			const info: RemoteSessionInfo = {
				id,
				hostId,
				name,
				cwd,
				status,
				paneId,
				tabId: typeof p.tab_id === "string" ? p.tab_id : typeof p.tabId === "string" ? p.tabId : undefined,
				workspaceId:
					typeof p.workspace_id === "string"
						? p.workspace_id
						: typeof p.workspaceId === "string"
							? p.workspaceId
							: undefined,
				sessionFile,
				updatedAt,
				model: typeof p.model === "string" ? p.model : undefined,
			};
			byKey.set(sessionFile || id, info);
		}
	}

	if (Array.isArray(obj.sessions)) {
		for (const item of obj.sessions) {
			if (!item || typeof item !== "object") continue;
			const s = item as Record<string, unknown>;
			const id = typeof s.id === "string" && s.id.trim() ? s.id.trim() : undefined;
			const sessionFile = typeof s.sessionFile === "string" ? s.sessionFile : undefined;
			const key = sessionFile || id;
			if (!key) continue;
			const existing = byKey.get(key);
			if (existing) {
				if (!existing.model && typeof s.model === "string") existing.model = s.model;
				if (typeof s.updatedAt === "number" && s.updatedAt > existing.updatedAt) {
					existing.updatedAt = s.updatedAt;
				}
				continue;
			}
			byKey.set(key, {
				id: id || key,
				hostId,
				name: typeof s.name === "string" && s.name.trim() ? s.name.trim() : id || key,
				cwd: typeof s.cwd === "string" && s.cwd ? s.cwd : "~",
				status: normalizeRemoteStatus(typeof s.status === "string" ? s.status : undefined),
				paneId: typeof s.paneId === "string" ? s.paneId : undefined,
				tabId: typeof s.tabId === "string" ? s.tabId : undefined,
				workspaceId: typeof s.workspaceId === "string" ? s.workspaceId : undefined,
				sessionFile,
				updatedAt: typeof s.updatedAt === "number" && Number.isFinite(s.updatedAt) ? s.updatedAt : now,
				model: typeof s.model === "string" ? s.model : undefined,
			});
		}
	}

	return Array.from(byKey.values()).sort((a, b) => b.updatedAt - a.updatedAt);
}

export function classifySshError(err: unknown): { state: Exclude<RemoteHostState, "online">; message: string } {
	const rec = (err && typeof err === "object" ? err : {}) as {
		message?: string;
		stderr?: string;
		code?: string | number;
		killed?: boolean;
	};
	const combined = `${rec.stderr ?? ""} ${rec.message ?? ""}`.trim();
	const lower = combined.toLowerCase();

	if (
		lower.includes("permission denied") ||
		lower.includes("authentication failed") ||
		lower.includes("host key verification failed") ||
		lower.includes("publickey")
	) {
		return { state: "auth-error", message: combined || "SSH authentication failed" };
	}

	if (
		rec.code === "ETIMEDOUT" ||
		rec.killed === true ||
		lower.includes("timed out") ||
		lower.includes("timeout")
	) {
		return { state: "timeout", message: combined || "SSH connection timed out" };
	}

	return { state: "offline", message: combined || "SSH host unreachable" };
}

export interface RemoteHerdrManagerOptions {
	hosts?: RemoteHostConfig[];
	configPath?: string;
	execFileFn?: ExecFileFn;
	pollIntervalMs?: number;
	connectTimeoutSec?: number;
	baseBackoffMs?: number;
	maxBackoffMs?: number;
	nowFn?: () => number;
	onUpdate?: (snapshots: RemoteHostSnapshot[]) => void;
}

interface HostPollMeta {
	failures: number;
	nextAllowedAt: number;
}

export class RemoteHerdrManager {
	private hosts: RemoteHostConfig[];
	private readonly configPath?: string;
	private readonly execFileFn: ExecFileFn;
	private readonly pollIntervalMs: number;
	private readonly connectTimeoutSec: number;
	private readonly baseBackoffMs: number;
	private readonly maxBackoffMs: number;
	private readonly nowFn: () => number;
	private readonly onUpdate?: (snapshots: RemoteHostSnapshot[]) => void;

	private readonly snapshots = new Map<string, RemoteHostSnapshot>();
	private readonly inFlight = new Set<string>();
	private readonly pollMeta = new Map<string, HostPollMeta>();
	private timer: ReturnType<typeof setInterval> | null = null;

	constructor(options: RemoteHerdrManagerOptions = {}) {
		this.configPath = options.configPath;
		this.hosts = options.hosts ? options.hosts.map((h) => ({ ...h })) : loadRemoteHosts(options.configPath);
		this.execFileFn = options.execFileFn ?? defaultExecFileFn;
		this.pollIntervalMs = options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
		this.connectTimeoutSec = options.connectTimeoutSec ?? DEFAULT_CONNECT_TIMEOUT_SEC;
		this.baseBackoffMs = options.baseBackoffMs ?? DEFAULT_BASE_BACKOFF_MS;
		this.maxBackoffMs = options.maxBackoffMs ?? DEFAULT_MAX_BACKOFF_MS;
		this.nowFn = options.nowFn ?? (() => Date.now());
		this.onUpdate = options.onUpdate;
	}

	getHosts(): RemoteHostConfig[] {
		return this.hosts.map((h) => ({ ...h }));
	}

	setHosts(hosts: RemoteHostConfig[], persist = false): void {
		this.hosts = hosts.map((h) => ({ ...h }));
		const validIds = new Set(this.hosts.map((h) => h.id));
		for (const id of this.snapshots.keys()) {
			if (!validIds.has(id)) this.snapshots.delete(id);
		}
		for (const id of this.pollMeta.keys()) {
			if (!validIds.has(id)) this.pollMeta.delete(id);
		}
		if (persist) {
			saveRemoteHosts(this.hosts, this.configPath);
		}
	}

	toggleHostEnabled(hostId: string, persist = false): boolean {
		const host = this.hosts.find((h) => h.id === hostId);
		if (!host) return false;
		host.enabled = !(host.enabled ?? true);
		const snap = this.snapshots.get(hostId);
		if (snap) {
			snap.host = { ...host };
		}
		if (persist) {
			saveRemoteHosts(this.hosts, this.configPath);
		}
		this.onUpdate?.(this.getSnapshots());
		return true;
	}

	getSnapshot(hostId: string): RemoteHostSnapshot | undefined {
		return this.snapshots.get(hostId);
	}

	getSnapshots(): RemoteHostSnapshot[] {
		const now = this.nowFn();
		return this.hosts.map((host) => {
			const existing = this.snapshots.get(host.id);
			if (existing) return existing;
			return {
				host: { ...host },
				state: "offline",
				fetchedAt: now,
				sessions: [],
			};
		});
	}

	getHostBackoffState(hostId: string): { failures: number; nextAllowedAt: number } {
		return this.pollMeta.get(hostId) ?? { failures: 0, nextAllowedAt: 0 };
	}

	async pollHost(hostId: string, force = false): Promise<RemoteHostSnapshot | undefined> {
		const host = this.hosts.find((h) => h.id === hostId);
		if (!host) return undefined;
		if (host.enabled === false) {
			return this.snapshots.get(hostId);
		}

		// Per-host concurrency guard
		if (this.inFlight.has(hostId)) {
			return this.snapshots.get(hostId);
		}

		const now = this.nowFn();
		const meta = this.pollMeta.get(hostId) ?? { failures: 0, nextAllowedAt: 0 };
		if (!force && meta.nextAllowedAt > now) {
			return this.snapshots.get(hostId);
		}

		this.inFlight.add(hostId);
		const startedAt = this.nowFn();
		const previous = this.snapshots.get(hostId);

		try {
			const sshArgs = buildSshBaseArgs(host, { connectTimeoutSec: this.connectTimeoutSec });
			const probeCmd = buildRemoteProbeCommand(host);
			const res = await this.execFileFn("ssh", [...sshArgs, probeCmd], {
				timeout: (this.connectTimeoutSec + 2) * 1000,
			});
			const finishedAt = this.nowFn();
			const sessions = parseRemoteProbeOutput(host.id, res.stdout, finishedAt);
			const snapshot: RemoteHostSnapshot = {
				host: { ...host },
				state: "online",
				latencyMs: Math.max(0, finishedAt - startedAt),
				fetchedAt: finishedAt,
				sessions,
			};
			this.snapshots.set(host.id, snapshot);
			this.pollMeta.set(host.id, { failures: 0, nextAllowedAt: 0 });
			this.onUpdate?.(this.getSnapshots());
			return snapshot;
		} catch (err) {
			const finishedAt = this.nowFn();
			const classified = classifySshError(err);
			const failures = meta.failures + 1;
			const backoffMs = Math.min(this.baseBackoffMs * 2 ** (failures - 1), this.maxBackoffMs);
			this.pollMeta.set(host.id, {
				failures,
				nextAllowedAt: finishedAt + backoffMs,
			});
			// Stale-while-revalidate: keep previous sessions if any
			const snapshot: RemoteHostSnapshot = {
				host: { ...host },
				state: classified.state,
				latencyMs: previous?.latencyMs,
				fetchedAt: finishedAt,
				sessions: previous?.sessions ?? [],
				error: classified.message,
			};
			this.snapshots.set(host.id, snapshot);
			this.onUpdate?.(this.getSnapshots());
			return snapshot;
		} finally {
			this.inFlight.delete(hostId);
		}
	}

	async pollAll(force = false): Promise<RemoteHostSnapshot[]> {
		const enabledHosts = this.hosts.filter((h) => h.enabled !== false);
		await Promise.allSettled(enabledHosts.map((h) => this.pollHost(h.id, force)));
		return this.getSnapshots();
	}

	startPolling(): void {
		if (this.timer) return;
		this.timer = setInterval(() => {
			void this.pollAll(false);
		}, this.pollIntervalMs);
		if (typeof this.timer.unref === "function") {
			this.timer.unref();
		}
	}

	stopPolling(): void {
		if (!this.timer) return;
		clearInterval(this.timer);
		this.timer = null;
	}

	dispose(): void {
		this.stopPolling();
	}
}

export function formatHostStateGlyph(state: RemoteHostState, glyphs: Readonly<LazyPiGlyphs> = getGlyphs()): string {
	switch (state) {
		case "online":
			return glyphs.diamond;
		case "auth-error":
			return glyphs.cross;
		case "timeout":
			return glyphs.modelOff;
		case "offline":
		default:
			return glyphs.waveOff;
	}
}

function mapHostStateToThreadStatus(snapshot: RemoteHostSnapshot): ThreadStatus {
	if (snapshot.state === "auth-error") return "error";
	if (snapshot.state === "offline" || snapshot.state === "timeout") return "parked";
	if (snapshot.sessions.some((s) => s.status === "blocked")) return "blocked";
	if (snapshot.sessions.some((s) => s.status === "working")) return "working";
	return "idle";
}

function getTreeConnectors(glyphs: Readonly<LazyPiGlyphs>): { branch: string; last: string } {
	if (glyphs.leftBarThin === "|") {
		return { branch: "|- ", last: "\\- " };
	}
	return { branch: "├─ ", last: "└─ " };
}

export function buildRemoteThreadNodes(
	snapshots: RemoteHostSnapshot[],
	options?: {
		collapsedHosts?: ReadonlySet<string>;
		includeEmptyHosts?: boolean;
		glyphs?: Readonly<LazyPiGlyphs>;
	},
): RemoteThreadNode[] {
	const glyphs = options?.glyphs ?? getGlyphs();
	const connectors = getTreeConnectors(glyphs);
	const collapsedHosts = options?.collapsedHosts;
	const includeEmptyHosts = options?.includeEmptyHosts ?? true;
	const nodes: RemoteThreadNode[] = [];

	for (const snapshot of snapshots) {
		if (!includeEmptyHosts && snapshot.sessions.length === 0) continue;

		const host = snapshot.host;
		const isCollapsed = collapsedHosts?.has(host.id) ?? false;
		const stateGlyph = formatHostStateGlyph(snapshot.state, glyphs);
		const latencyText = snapshot.state === "online" && snapshot.latencyMs !== undefined ? ` ${snapshot.latencyMs}ms` : "";
		const stateSuffix = snapshot.state === "online" ? "" : ` [${snapshot.state}]`;
		const countText = `(${snapshot.sessions.length})`;
		const hostNodeId = `remote-host:${host.id}`;
		const hostSessionPath = `remote://${host.id}`;

		const hostNode: RemoteThreadNode = {
			id: hostNodeId,
			sessionPath: hostSessionPath,
			kind: "project",
			name: `${stateGlyph} ${host.label}${latencyText}${stateSuffix} ${countText}`,
			status: mapHostStateToThreadStatus(snapshot),
			resolved: false,
			cwd: host.sshTarget,
			projectName: host.label,
			isCurrent: false,
			depth: 0,
			prefix: "",
			hasChildren: snapshot.sessions.length > 0,
			childCount: snapshot.sessions.length,
			messageCount: 0,
			createdMs: snapshot.fetchedAt,
			modifiedMs: snapshot.fetchedAt,
			isSynthetic: true,
			summary: snapshot.error,
			remoteHostId: host.id,
			remoteHostLabel: host.label,
			remoteHostState: snapshot.state,
			remoteLatencyMs: snapshot.latencyMs,
			isRemoteHostGroup: true,
		};
		nodes.push(hostNode);

		if (isCollapsed) continue;

		for (let i = 0; i < snapshot.sessions.length; i++) {
			const session = snapshot.sessions[i]!;
			const isLast = i === snapshot.sessions.length - 1;
			const prefix = isLast ? connectors.last : connectors.branch;
			const nodeId = `remote-session:${host.id}:${session.id}`;
			const namespacedPath = `remote://${host.id}/${session.sessionFile || session.id}`;

			nodes.push({
				id: nodeId,
				sessionPath: namespacedPath,
				parentSessionPath: hostSessionPath,
				kind: "main",
				name: session.name,
				model: session.model,
				status: session.status,
				resolved: false,
				cwd: session.cwd,
				projectName: host.label,
				paneId: session.paneId,
				tabId: session.tabId,
				workspaceId: session.workspaceId,
				isCurrent: false,
				depth: 1,
				prefix,
				hasChildren: false,
				childCount: 0,
				messageCount: 0,
				createdMs: session.updatedAt,
				modifiedMs: session.updatedAt,
				isSynthetic: true,
				remoteHostId: host.id,
				remoteHostLabel: host.label,
				remoteHostState: snapshot.state,
				remoteLatencyMs: snapshot.latencyMs,
				remoteSession: session,
			});
		}
	}

	return nodes;
}

export function buildAttachCommand(
	host: RemoteHostConfig,
	session: RemoteSessionInfo,
): RemoteAttachCommand {
	// Interactive ssh -t must NOT pass BatchMode=yes so passphrase/2FA prompts work.
	const sshArgs = buildSshBaseArgs(host, { allocateTty: true, batchMode: false });
	let remoteCmd: string;
	if (session.sessionFile) {
		remoteCmd = `cd ${shellQuotePosix(session.cwd || ".")} && pi --session ${shellQuotePosix(session.sessionFile)}`;
	} else {
		remoteCmd = `cd ${shellQuotePosix(session.cwd || ".")} && pi`;
	}

	const args = [...sshArgs, remoteCmd];
	const shellCommand = ["ssh", ...args.map(shellQuotePosix)].join(" ");
	return { cmd: "ssh", args, shellCommand };
}

export interface LocalHerdrTabOpener {
	isAvailable?: () => boolean;
	sendTextToPane?: (paneId: string, text: string, submit?: boolean) => Promise<boolean>;
	request?: (
		method: string,
		params?: Record<string, unknown>,
		timeoutMs?: number,
	) => Promise<{ ok: true; result: Record<string, unknown> } | { ok: false; error: { message: string } }>;
}

export async function attachRemoteSession(
	host: RemoteHostConfig,
	session: RemoteSessionInfo,
	herdrBridge?: HerdrBridge | LocalHerdrTabOpener,
): Promise<RemoteAttachResult> {
	const attach = buildAttachCommand(host, session);
	const opener = herdrBridge as LocalHerdrTabOpener | undefined;

	if (opener && (opener.isAvailable ? opener.isAvailable() : true)) {
		const label = `${host.label}: ${session.name}`;
		const reqFn =
			typeof opener.request === "function"
				? opener.request.bind(opener)
				: (method: string, params: Record<string, unknown> = {}, timeoutMs = 5000) =>
						requestHerdrSocket(resolveHerdrSocketPath(), method, params, timeoutMs);

		if (typeof opener.sendTextToPane === "function") {
			const created = await reqFn("tab.create", { label, focus: true }, 5000);
			if (!created.ok) {
				return {
					ok: false,
					mode: "herdr-tab",
					cmd: attach.cmd,
					args: attach.args,
					shellCommand: attach.shellCommand,
					error: created.error.message,
				};
			}
			const tabObj = created.result.tab as { tab_id?: string } | undefined;
			const rootPane = created.result.root_pane as { pane_id?: string } | undefined;
			const paneId =
				rootPane?.pane_id ??
				(typeof created.result.pane_id === "string" ? created.result.pane_id : undefined);
			const tabId =
				tabObj?.tab_id ??
				(typeof created.result.tab_id === "string" ? created.result.tab_id : undefined);

			if (!paneId) {
				return {
					ok: false,
					mode: "herdr-tab",
					cmd: attach.cmd,
					args: attach.args,
					shellCommand: attach.shellCommand,
					tabId,
					error: "Herdr tab.create did not return a pane_id",
				};
			}

			const sent = await opener.sendTextToPane(paneId, attach.shellCommand, true);
			return {
				ok: sent,
				mode: "herdr-tab",
				cmd: attach.cmd,
				args: attach.args,
				shellCommand: attach.shellCommand,
				tabId,
				paneId,
				error: sent ? undefined : "Created Herdr tab but failed to launch SSH attach",
			};
		}
	}

	return {
		ok: true,
		mode: "command",
		cmd: attach.cmd,
		args: attach.args,
		shellCommand: attach.shellCommand,
	};
}

export function buildRemoteSpawnScript(): string {
	return [
		"const fs=require('fs'),os=require('os'),path=require('path'),net=require('net'),cp=require('child_process');",
		'function sq(s){return "\\x27"+String(s).replace(/\\x27/g,"\\x27\\\\\\x27\\x27")+"\\x27";}',
		"let raw='';process.stdin.setEncoding('utf8');process.stdin.on('data',(c)=>raw+=c);process.stdin.on('end',()=>{",
		"let req={};try{req=JSON.parse(raw||'{}');}catch(e){process.stdout.write(JSON.stringify({ok:false,error:'Invalid request JSON'}));return;}",
		"const sock=req.socketPath||process.env.HERDR_SOCKET_PATH||path.join(os.homedir(),'.config','herdr','herdr.sock');",
		"if(sock&&fs.existsSync(sock)){",
		"const c=net.createConnection(sock);let buf='';let step=0;let paneId,tabId,outCwd=req.cwd;let done=false;",
		"const finish=(obj)=>{if(done)return;done=true;clearTimeout(t);process.stdout.write(JSON.stringify(obj));try{c.end();}catch{}};",
		"const t=setTimeout(()=>{try{c.destroy();}catch{}finish({ok:false,error:'Remote Herdr socket timed out'});},10000);",
		"c.on('connect',()=>{",
		"if(req.worktreeBranch){c.write(JSON.stringify({id:'1',method:'worktree.create',params:{cwd:req.cwd,branch:req.worktreeBranch,label:req.label,focus:false,trust_repository:true}})+'\\n');}",
		"else{c.write(JSON.stringify({id:'1',method:'tab.create',params:{cwd:req.cwd,label:req.label,focus:false}})+'\\n');}",
		"});",
		"c.on('data',(d)=>{buf+=d.toString('utf8');let nl;while((nl=buf.indexOf('\\n'))>=0){const line=buf.slice(0,nl);buf=buf.slice(nl+1);if(!line.trim())continue;let msg;try{msg=JSON.parse(line);}catch(e){finish({ok:false,error:String(e)});return;}",
		"if(!msg.ok){finish({ok:false,error:(msg.error&&msg.error.message)||'Herdr RPC failed'});return;}",
		"if(step===0){step=1;const r=msg.result||{};paneId=(r.root_pane&&r.root_pane.pane_id)||r.pane_id;tabId=(r.tab&&r.tab.tab_id)||r.tab_id;outCwd=(r.worktree&&r.worktree.path)||r.path||req.cwd;if(!paneId){finish({ok:false,tabId,error:'Herdr did not return a pane_id'});return;}const launchCmd=req.prompt?('pi '+sq(req.prompt)):'pi';c.write(JSON.stringify({id:'2',method:'pane.send_text',params:{pane_id:paneId,text:launchCmd}})+'\\n');}",
		"else if(step===1){step=2;c.write(JSON.stringify({id:'3',method:'pane.send_keys',params:{pane_id:paneId,keys:['Enter']}})+'\\n');}",
		"else{finish({ok:true,paneId,tabId,cwd:outCwd});return;}}});",
		"c.on('error',(e)=>finish({ok:false,error:String(e)}));",
		"}else{",
		"const args=req.prompt?[String(req.prompt)]:[];",
		"const child=cp.spawn('pi',args,{cwd:req.cwd,detached:true,stdio:'ignore'});child.unref();",
		"process.stdout.write(JSON.stringify({ok:true,sessionId:'pid-'+child.pid,cwd:req.cwd}));",
		"}});",
	].join("");
}

export async function spawnRemoteSession(
	host: RemoteHostConfig,
	options: RemoteSpawnOptions,
	execFileFn: ExecFileFn = defaultExecFileFn,
): Promise<RemoteSpawnResult> {
	const sshArgs = buildSshBaseArgs(host);
	const payload = JSON.stringify({
		cwd: options.cwd,
		label: options.label,
		prompt: options.prompt,
		worktreeBranch: options.worktreeBranch,
		socketPath: host.remoteSocketPath,
	});

	const script = buildRemoteSpawnScript();
	const remoteCmd = `cd ${shellQuotePosix(options.cwd)} && node -e ${shellQuotePosix(script)}`;

	try {
		const res = await execFileFn("ssh", [...sshArgs, remoteCmd], {
			timeout: options.timeoutMs ?? 15_000,
			input: payload,
		});
		const parsed = JSON.parse(res.stdout.trim() || "{}") as RemoteSpawnResult;
		return {
			ok: parsed.ok ?? false,
			sessionId: parsed.sessionId,
			paneId: parsed.paneId,
			tabId: parsed.tabId,
			cwd: parsed.cwd ?? options.cwd,
			error: parsed.error,
		};
	} catch (err) {
		return {
			ok: false,
			error: err instanceof Error ? err.message : String(err),
		};
	}
}

export function buildRemoteSteerScript(): string {
	return [
		"const fs=require('fs'),os=require('os'),path=require('path'),net=require('net');",
		"let raw='';process.stdin.setEncoding('utf8');process.stdin.on('data',(c)=>raw+=c);process.stdin.on('end',()=>{",
		"let req={};try{req=JSON.parse(raw||'{}');}catch(e){process.stdout.write(JSON.stringify({ok:false,error:'Invalid request JSON'}));return;}",
		"const sock=req.socketPath||process.env.HERDR_SOCKET_PATH||path.join(os.homedir(),'.config','herdr','herdr.sock');",
		"if(!req.paneId||!sock||!fs.existsSync(sock)){process.stdout.write(JSON.stringify({ok:false,error:'Remote Herdr pane unavailable'}));return;}",
		"const c=net.createConnection(sock);let step=0;let buf='';let done=false;",
		"const finish=(obj)=>{if(done)return;done=true;clearTimeout(t);process.stdout.write(JSON.stringify(obj));try{c.end();}catch{}};",
		"const t=setTimeout(()=>{try{c.destroy();}catch{}finish({ok:false,error:'Remote Herdr socket timed out'});},10000);",
		"c.on('connect',()=>{c.write(JSON.stringify({id:'1',method:'pane.send_text',params:{pane_id:req.paneId,text:req.message}})+'\\n');});",
		"c.on('data',(d)=>{buf+=d.toString('utf8');let nl;while((nl=buf.indexOf('\\n'))>=0){const line=buf.slice(0,nl);buf=buf.slice(nl+1);if(!line.trim())continue;let msg;try{msg=JSON.parse(line);}catch(e){finish({ok:false,error:String(e)});return;}",
		"if(!msg.ok){finish({ok:false,error:(msg.error&&msg.error.message)||'Herdr RPC failed'});return;}",
		"if(step===0){step=1;c.write(JSON.stringify({id:'2',method:'pane.send_keys',params:{pane_id:req.paneId,keys:['Enter']}})+'\\n');}",
		"else{finish({ok:true,deliveredTo:req.paneId});return;}}});",
		"c.on('error',(e)=>finish({ok:false,error:String(e)}));",
		"});",
	].join("");
}

export async function steerRemoteSession(
	host: RemoteHostConfig,
	session: RemoteSessionInfo,
	message: string,
	execFileFn: ExecFileFn = defaultExecFileFn,
): Promise<RemoteSteerResult> {
	if (!message.trim()) {
		return { ok: false, error: "Steer message must not be empty" };
	}

	const sshArgs = buildSshBaseArgs(host);
	// Prompt text is transmitted exclusively via stdin JSON payload — never shell-interpolated.
	const payload = JSON.stringify({
		paneId: session.paneId,
		sessionId: session.id,
		sessionFile: session.sessionFile,
		message,
		socketPath: host.remoteSocketPath,
	});

	const script = buildRemoteSteerScript();
	const remoteCmd = `node -e ${shellQuotePosix(script)}`;

	try {
		const res = await execFileFn("ssh", [...sshArgs, remoteCmd], {
			timeout: 15_000,
			input: payload,
		});
		const parsed = JSON.parse(res.stdout.trim() || "{}") as RemoteSteerResult;
		return {
			ok: parsed.ok ?? false,
			deliveredTo: parsed.ok ? (parsed.deliveredTo ?? session.paneId ?? session.id) : undefined,
			error: parsed.error,
		};
	} catch (err) {
		return {
			ok: false,
			error: err instanceof Error ? err.message : String(err),
		};
	}
}

export type RemoteModalRow =
	| { kind: "host"; snapshot: RemoteHostSnapshot }
	| { kind: "session"; snapshot: RemoteHostSnapshot; session: RemoteSessionInfo };

export interface RemoteHerdrModalCallbacks {
	onAttach?: (host: RemoteHostConfig, session: RemoteSessionInfo) => void | Promise<void>;
	onSpawn?: (host: RemoteHostConfig, label: string) => void | Promise<void>;
	onSteer?: (host: RemoteHostConfig, session: RemoteSessionInfo, message: string) => void | Promise<void>;
	onRefresh?: () => void | Promise<void>;
	onToggleHost?: (hostId: string) => void;
	onClose?: () => void;
}

export class RemoteHerdrModalController {
	open = false;
	mode: "browse" | "steer" | "spawn" = "browse";
	selectedIndex = 0;
	inputBuffer = "";
	statusMessage = "";
	private snapshots: RemoteHostSnapshot[] = [];
	private readonly callbacks: RemoteHerdrModalCallbacks;

	constructor(callbacks: RemoteHerdrModalCallbacks = {}) {
		this.callbacks = callbacks;
	}

	openModal(snapshots: RemoteHostSnapshot[]): void {
		this.snapshots = snapshots;
		this.open = true;
		this.mode = "browse";
		this.inputBuffer = "";
		this.clampSelection();
	}

	closeModal(): void {
		this.open = false;
		this.mode = "browse";
		this.inputBuffer = "";
		this.callbacks.onClose?.();
	}

	setSnapshots(snapshots: RemoteHostSnapshot[]): void {
		this.snapshots = snapshots;
		this.clampSelection();
	}

	getRows(): RemoteModalRow[] {
		const rows: RemoteModalRow[] = [];
		for (const snapshot of this.snapshots) {
			rows.push({ kind: "host", snapshot });
			for (const session of snapshot.sessions) {
				rows.push({ kind: "session", snapshot, session });
			}
		}
		return rows;
	}

	getSelectedRow(): RemoteModalRow | undefined {
		const rows = this.getRows();
		return rows[this.selectedIndex];
	}

	private clampSelection(): void {
		const rows = this.getRows();
		if (rows.length === 0) {
			this.selectedIndex = 0;
		} else if (this.selectedIndex >= rows.length) {
			this.selectedIndex = rows.length - 1;
		} else if (this.selectedIndex < 0) {
			this.selectedIndex = 0;
		}
	}

	handleHitAction(action: RemoteHitRegion["action"]): boolean {
		if (!this.open) return false;
		const rows = this.getRows();
		if (action.type === "select_row") {
			if (action.index >= 0 && action.index < rows.length) {
				this.selectedIndex = action.index;
			}
			return true;
		}
		if (action.type === "attach_session") {
			const idx = rows.findIndex(
				(r) => r.kind === "session" && r.snapshot.host.id === action.hostId && r.session.id === action.sessionId,
			);
			if (idx >= 0) {
				this.selectedIndex = idx;
				const row = rows[idx]!;
				if (row.kind === "session") {
					this.statusMessage = `Attaching to ${cleanRemoteText(row.session.name)}...`;
					void this.callbacks.onAttach?.(row.snapshot.host, row.session);
				}
			}
			return true;
		}
		return false;
	}

	handleKey(data: string): boolean {
		if (!this.open) return false;
		if (isKeyRelease(data)) return true;

		const isEsc = data === "Escape" || data === "Esc" || matchesKey(data, "escape");
		const isEnter = data === "Enter" || data === "\r" || data === "\n" || matchesKey(data, "enter");
		const isBackspace = data === "Backspace" || data === "\x7f" || data === "\x08" || matchesKey(data, "backspace");
		const isDown = data === "Down" || data === "j" || matchesKey(data, "down");
		const isUp = data === "Up" || data === "k" || matchesKey(data, "up");

		if (this.mode === "steer" || this.mode === "spawn") {
			if (isEsc) {
				this.mode = "browse";
				this.inputBuffer = "";
				return true;
			}
			if (isEnter) {
				const value = this.inputBuffer.trim();
				const selected = this.getSelectedRow();
				const activeMode = this.mode;
				this.mode = "browse";
				this.inputBuffer = "";
				if (!value || !selected) return true;
				if (activeMode === "steer" && selected.kind === "session") {
					this.statusMessage = `Steering ${cleanRemoteText(selected.session.name)}...`;
					void this.callbacks.onSteer?.(selected.snapshot.host, selected.session, value);
				} else if (activeMode === "spawn") {
					this.statusMessage = `Spawning on ${cleanRemoteText(selected.snapshot.host.label)}...`;
					void this.callbacks.onSpawn?.(selected.snapshot.host, value);
				}
				return true;
			}
			if (isBackspace) {
				this.inputBuffer = this.inputBuffer.slice(0, -1);
				return true;
			}
			if (data.length === 1 && !UNSAFE_CTRL_RE.test(data)) {
				this.inputBuffer += data;
				return true;
			}
			return true;
		}

		const rows = this.getRows();
		if (isEsc || data === "q") {
			this.closeModal();
			return true;
		}
		if (isDown) {
			if (rows.length > 0) {
				this.selectedIndex = Math.min(rows.length - 1, this.selectedIndex + 1);
			}
			return true;
		}
		if (isUp) {
			if (rows.length > 0) {
				this.selectedIndex = Math.max(0, this.selectedIndex - 1);
			}
			return true;
		}
		if (data === "r") {
			this.statusMessage = "Refreshing remote hosts...";
			void this.callbacks.onRefresh?.();
			return true;
		}
		if (data === "e") {
			const selected = this.getSelectedRow();
			if (selected) {
				this.callbacks.onToggleHost?.(selected.snapshot.host.id);
			}
			return true;
		}
		if (data === "n") {
			const selected = this.getSelectedRow();
			if (selected) {
				this.mode = "spawn";
				this.inputBuffer = "";
			}
			return true;
		}
		if (data === "s") {
			const selected = this.getSelectedRow();
			if (selected?.kind === "session") {
				this.mode = "steer";
				this.inputBuffer = "";
			}
			return true;
		}
		if (isEnter || data === "a") {
			const selected = this.getSelectedRow();
			if (selected?.kind === "session") {
				this.statusMessage = `Attaching to ${cleanRemoteText(selected.session.name)}...`;
				void this.callbacks.onAttach?.(selected.snapshot.host, selected.session);
			}
			return true;
		}

		// Consume unknown keys while modal is open
		return true;
	}

	render(
		width: number,
		height: number,
		glyphs: Readonly<LazyPiGlyphs> = getGlyphs(),
	): { lines: string[]; hitRegions: RemoteHitRegion[] } {
		const maxW = Math.max(1, Math.floor(width));
		const maxH = Math.max(1, Math.floor(height));
		const hitRegions: RemoteHitRegion[] = [];

		// Strict upper-bound fallback for ultra-narrow/ultra-short viewports
		if (maxW < 4 || maxH < 3) {
			const lines: string[] = [];
			for (let i = 0; i < maxH; i++) {
				const raw = i === 0 ? "Remote" : "";
				lines.push(cleanRemoteText(truncateToWidth(raw, maxW, "")));
			}
			return { lines, hitRegions };
		}

		const innerWidth = maxW - 2;
		const innerHeight = maxH - 2;
		const connectors = getTreeConnectors(glyphs);
		const bodyLines: string[] = [];

		const rows = this.getRows();
		const hasFooter = innerHeight >= 2;
		const listHeight = hasFooter ? Math.max(1, innerHeight - 1) : innerHeight;
		const startIdx = Math.max(
			0,
			Math.min(this.selectedIndex - Math.floor(listHeight / 2), Math.max(0, rows.length - listHeight)),
		);

		for (let rowOffset = 0; rowOffset < listHeight; rowOffset++) {
			const idx = startIdx + rowOffset;
			const row = rows[idx];
			const y = 1 + rowOffset;

			if (!row) {
				const emptyText = idx === 0 && rows.length === 0 ? paint(" No remote hosts configured.", PALETTE.dim) : "";
				bodyLines.push(cleanRemoteText(padRight(emptyText, innerWidth)));
				continue;
			}

			let content: string;
			if (row.kind === "host") {
				const glyph = formatHostStateGlyph(row.snapshot.state, glyphs);
				const color =
					row.snapshot.state === "online"
						? PALETTE.success
						: row.snapshot.state === "auth-error"
							? PALETTE.danger
							: PALETTE.accent;
				const latency =
					row.snapshot.state === "online" && row.snapshot.latencyMs !== undefined
						? ` ${row.snapshot.latencyMs}ms`
						: "";
				const disabledTag = row.snapshot.host.enabled === false ? " [disabled]" : "";
				const safeLabel = cleanRemoteText(row.snapshot.host.label);
				const safeTarget = cleanRemoteText(row.snapshot.host.sshTarget);
				content = ` ${paint(glyph, color)} ${paint(safeLabel, PALETTE.bold)} ${paint(safeTarget, PALETTE.dim)}${latency} (${row.snapshot.sessions.length})${disabledTag}`;
				hitRegions.push({
					x: 1,
					y,
					width: innerWidth,
					height: 1,
					action: { type: "select_row", index: idx },
				});
			} else {
				const s = row.session;
				const statusColor =
					s.status === "working"
						? PALETTE.info
						: s.status === "blocked"
							? PALETTE.accent
							: s.status === "error"
								? PALETTE.danger
								: PALETTE.dim;
				const safeName = cleanRemoteText(s.name);
				const safeCwd = cleanRemoteText(s.cwd);
				content = `   ${connectors.branch}${safeName} ${paint(`[${s.status}]`, statusColor)} ${paint(safeCwd, PALETTE.dim)}`;
				hitRegions.push({
					x: 1,
					y,
					width: innerWidth,
					height: 1,
					action: { type: "attach_session", hostId: row.snapshot.host.id, sessionId: s.id },
				});
			}

			const padded = padRight(cleanRemoteText(content), innerWidth);
			const styled = idx === this.selectedIndex ? paintSelectedRow(padded) : padded;
			bodyLines.push(cleanRemoteText(styled));
		}

		if (hasFooter) {
			let footerText: string;
			if (this.mode === "steer") {
				const inputRendered = renderInputText(cleanRemoteText(this.inputBuffer), "message...", true, true);
				footerText = ` ${paint("Steer >", PALETTE.accent, PALETTE.bold)} ${inputRendered}`;
			} else if (this.mode === "spawn") {
				const inputRendered = renderInputText(cleanRemoteText(this.inputBuffer), "session label...", true, true);
				footerText = ` ${paint("Spawn >", PALETTE.info, PALETTE.bold)} ${inputRendered}`;
			} else {
				const safeStatus = cleanRemoteText(
					this.statusMessage || "j/k nav  Enter/a attach  s steer  n spawn  e toggle  r refresh",
				);
				footerText = ` ${paint(safeStatus, PALETTE.dim)}`;
			}
			bodyLines.push(cleanRemoteText(padRight(footerText, innerWidth)));
		}

		const rendered = renderBoxPane({
			title: "Remote Herdr Sessions",
			rightLabel: "[r]efresh [a]ttach [n]ew [s]teer [e]nable [Esc]",
			width: maxW,
			height: maxH,
			focused: true,
			titleColor: PALETTE.info,
			lines: bodyLines,
		});

		return {
			lines: rendered.slice(0, maxH).map((l) => cleanRemoteText(l)),
			hitRegions,
		};
	}
}
