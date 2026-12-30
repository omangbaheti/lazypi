import { execFile, spawn } from "node:child_process";
import { homedir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { isKeyRelease, matchesKey, truncateToWidth } from "@earendil-works/pi-tui";
import { PALETTE, paint, paintSelectedRow, renderBoxPane, renderInputText, sanitizeTerminalLine, stripForcedBg } from "./ansi.ts";
import { readJsonFile, writeJsonAtomic } from "./fs-utils.ts";
import { type HerdrBridge, requestHerdrSocket, resolveHerdrSocketPath, shellQuotePosix } from "./herdr-bridge.ts";
import { getGlyphs, type LazyPiGlyphs } from "./terminal.ts";
import type { ThreadNode, ThreadStatus } from "./types.ts";
import { clampIndex, compositeCenteredModal, createTextFieldState, ensureScrollVisible, fitCell, handleTextFieldKey, HitRegistry } from "./ui-kit.ts";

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

const DEFAULT_CONNECT_TIMEOUT_SEC = 5, DEFAULT_SERVER_ALIVE_INTERVAL = 5;
const DEFAULT_POLL_INTERVAL_MS = 15_000, DEFAULT_BASE_BACKOFF_MS = 5_000, DEFAULT_MAX_BACKOFF_MS = 120_000;
const DEFAULT_MAX_BUFFER = 2 * 1024 * 1024;
const UNSAFE_SSH_TARGET_RE = /[\x00-\x1f\x7f\s]/, UNSAFE_CTRL_RE = /[\x00-\x1f\x7f]/;
const cleanRemoteText = (text: string): string => stripForcedBg(sanitizeTerminalLine(text));
const str = (value: unknown): string | undefined => typeof value === "string" ? value : undefined;
const clean = (value: unknown): string | undefined => typeof value === "string" && value.trim() ? value.trim() : undefined;

export function resolveRemoteHostsConfigPath(overridePath?: string, home: string = homedir()): string {
	return overridePath?.trim() || join(home, ".pi", "agent", "lazypi", "remote-hosts.json");
}

export function validateSshTarget(sshTarget: string): string {
	const value = sshTarget.trim();
	if (!value) throw new Error("Invalid sshTarget: must not be empty");
	if (value.startsWith("-")) throw new Error(`Invalid sshTarget "${value}": must not start with '-'`);
	if (UNSAFE_SSH_TARGET_RE.test(value)) throw new Error(`Invalid sshTarget "${value}": contains whitespace or control characters`);
	return value;
}

export function validateIdentityFile(identityFile: string): string {
	const value = identityFile.trim();
	if (!value) throw new Error("Invalid identityFile: must not be empty");
	if (value.startsWith("-")) throw new Error(`Invalid identityFile "${value}": must not start with '-'`);
	if (UNSAFE_CTRL_RE.test(value)) throw new Error("Invalid identityFile: contains control characters");
	return value;
}

export function validatePort(port: number): number {
	if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error(`Invalid SSH port "${port}": must be an integer between 1 and 65535`);
	return port;
}

export function loadRemoteHosts(configPath?: string): RemoteHostConfig[] {
	const parsed = readJsonFile<unknown>(resolveRemoteHostsConfigPath(configPath), null);
	const list = Array.isArray(parsed) ? parsed : Array.isArray((parsed as { hosts?: unknown } | null)?.hosts) ?
		(parsed as { hosts: unknown[] }).hosts : [];
	const hosts: RemoteHostConfig[] = [];
	for (const item of list) {
		if (!item || typeof item !== "object") continue;
		const rec = item as Record<string, unknown>, id = clean(rec.id), rawTarget = clean(rec.sshTarget);
		if (!id || !rawTarget) continue;
		let host: RemoteHostConfig;
		try {
			host = { id, label: clean(rec.label) ?? id, sshTarget: validateSshTarget(rawTarget), enabled: typeof rec.enabled === "boolean" ? rec.enabled : true };
			const identity = clean(rec.identityFile);
			if (identity) host.identityFile = validateIdentityFile(identity);
		} catch { continue; }
		for (const key of ["hostName", "user", "remoteSocketPath", "remoteSessionDir"] as const) {
			const value = clean(rec[key]);
			if (value) host[key] = value;
		}
		if (typeof rec.port === "number" && Number.isInteger(rec.port) && rec.port >= 1 && rec.port <= 65535) host.port = rec.port;
		if (Array.isArray(rec.tags)) {
			const tags = rec.tags.filter((tag): tag is string => typeof tag === "string" && Boolean(tag.trim()));
			if (tags.length) host.tags = tags;
		}
		hosts.push(host);
	}
	return hosts;
}

export function saveRemoteHosts(hosts: RemoteHostConfig[], configPath?: string): void {
	writeJsonAtomic(resolveRemoteHostsConfigPath(configPath), { version: 1, hosts: hosts.map((h) => ({
		id: h.id, label: h.label, sshTarget: h.sshTarget,
		...(h.hostName ? { hostName: h.hostName } : {}), ...(h.user ? { user: h.user } : {}),
		...(h.port !== undefined ? { port: h.port } : {}), ...(h.identityFile ? { identityFile: h.identityFile } : {}),
		...(h.remoteSocketPath ? { remoteSocketPath: h.remoteSocketPath } : {}),
		...(h.remoteSessionDir ? { remoteSessionDir: h.remoteSessionDir } : {}),
		enabled: h.enabled ?? true, ...(h.tags?.length ? { tags: h.tags } : {}),
	})) });
}

const stripSshQuotes = (value: string): string => {
	const result = value.trim();
	return (result.startsWith('"') && result.endsWith('"')) || (result.startsWith("'") && result.endsWith("'")) ? result.slice(1, -1) : result;
};

function stripSshComment(line: string): string {
	let quote = "", output = "";
	for (const ch of line.trim()) {
		if (quote) { if (ch === quote) quote = ""; output += ch; }
		else if (ch === '"' || ch === "'") { quote = ch; output += ch; }
		else if (ch === "#") break;
		else output += ch;
	}
	return output.trim();
}

interface SshStanza { aliases: string[]; hostName?: string; user?: string; port?: number; identityFile?: string }

export function parseSshConfigHosts(rawConfig: string): RemoteHostConfig[] {
	const stanzas: SshStanza[] = [];
	let current: SshStanza | null = null;
	for (const rawLine of rawConfig.split(/\r?\n/)) {
		if (!rawLine.trim() || rawLine.trim().startsWith("#")) continue;
		const line = stripSshComment(rawLine), match = line.match(/^([A-Za-z][A-Za-z0-9]*)(?:\s*=\s*|\s+)(.+)$/);
		if (!match) continue;
		const key = match[1]!.toLowerCase(), value = match[2]!.trim();
		if (key === "host") {
			const aliases = value.split(/\s+/).map(stripSshQuotes).filter((a) => a && !/[*?]/.test(a) && !a.startsWith("!"));
			current = aliases.length ? { aliases } : null;
			if (current) stanzas.push(current);
			continue;
		}
		if (!current) continue;
		if (key === "hostname" && !current.hostName) current.hostName = stripSshQuotes(value);
		else if (key === "user" && !current.user) current.user = stripSshQuotes(value);
		else if (key === "port" && current.port === undefined) {
			const port = Number.parseInt(stripSshQuotes(value), 10);
			if (Number.isInteger(port) && port >= 1 && port <= 65535) current.port = port;
		} else if (key === "identityfile" && !current.identityFile) {
			try { current.identityFile = validateIdentityFile(stripSshQuotes(value)); } catch {}
		}
	}
	const seen = new Set<string>(), results: RemoteHostConfig[] = [];
	for (const stanza of stanzas) for (const alias of stanza.aliases) {
		if (seen.has(alias) || alias.startsWith("-") || UNSAFE_SSH_TARGET_RE.test(alias)) continue;
		seen.add(alias);
		results.push({ id: alias, label: alias, sshTarget: alias, enabled: true,
			...(stanza.hostName ? { hostName: stanza.hostName } : {}), ...(stanza.user ? { user: stanza.user } : {}),
			...(stanza.port !== undefined ? { port: stanza.port } : {}),
			...(stanza.identityFile ? { identityFile: stanza.identityFile } : {}) });
	}
	return results;
}

export function buildSshBaseArgs(host: RemoteHostConfig, options?: {
	connectTimeoutSec?: number; serverAliveInterval?: number; allocateTty?: boolean; batchMode?: boolean;
}): string[] {
	const target = validateSshTarget(host.sshTarget);
	const timeout = Math.max(1, Math.floor(options?.connectTimeoutSec ?? DEFAULT_CONNECT_TIMEOUT_SEC));
	const alive = Math.max(1, Math.floor(options?.serverAliveInterval ?? DEFAULT_SERVER_ALIVE_INTERVAL));
	const args = options?.batchMode === false ? [] : ["-o", "BatchMode=yes"];
	args.push("-o", `ConnectTimeout=${timeout}`, "-o", `ServerAliveInterval=${alive}`);
	if (options?.allocateTty) args.push("-t");
	if (host.port !== undefined) args.push("-p", String(validatePort(host.port)));
	if (host.identityFile) args.push("-i", validateIdentityFile(host.identityFile));
	args.push("--", target);
	return args;
}

export const defaultExecFileFn: ExecFileFn = async (cmd, args, options) => {
	const timeout = options?.timeout ?? 10_000, maxBuffer = options?.maxBuffer ?? DEFAULT_MAX_BUFFER;
	if (options?.input === undefined) {
		const result = await execFileAsync(cmd, args, { timeout, maxBuffer, encoding: "utf8" });
		return { stdout: String(result.stdout ?? ""), stderr: String(result.stderr ?? "") };
	}
	return new Promise((resolve, reject) => {
		const child = spawn(cmd, args, { stdio: ["pipe", "pipe", "pipe"] });
		let stdout = "", stderr = "", settled = false, killTimer: ReturnType<typeof setTimeout> | null = null;
		const fail = (error: Error) => { if (!settled) { settled = true; cleanup(); terminate(); reject(error); } };
		const terminate = () => {
			try { child.kill("SIGTERM"); } catch {}
			killTimer = setTimeout(() => { try { child.kill("SIGKILL"); } catch {} }, 500);
			killTimer.unref?.();
		};
		const cleanup = () => { clearTimeout(timer); if (killTimer) { clearTimeout(killTimer); killTimer = null; } };
		const timer = setTimeout(() => {
			const error = new Error(`Command timed out after ${timeout}ms`) as Error & { code?: string; killed?: boolean; stderr?: string };
			Object.assign(error, { code: "ETIMEDOUT", killed: true, stderr });
			fail(error);
		}, timeout);
		child.stdout.setEncoding("utf8"); child.stderr.setEncoding("utf8");
		for (const [name, stream] of [["stdout", child.stdout], ["stderr", child.stderr]] as const) stream.on("data", (chunk: string) => {
			if (settled) return;
			if ((name === "stdout" ? stdout : stderr).length + chunk.length > maxBuffer) {
				const error = new Error(`${name} maxBuffer (${maxBuffer}) exceeded`) as Error & { code?: string };
				error.code = "ERR_CHILD_PROCESS_STDIO_MAXBUFFER"; fail(error); return;
			}
			if (name === "stdout") stdout += chunk; else stderr += chunk;
		});
		child.on("error", (error) => { if (!settled) { settled = true; cleanup(); reject(error); } });
		child.on("close", (code) => {
			if (settled) return;
			settled = true; cleanup();
			if (code === 0) { resolve({ stdout, stderr }); return; }
			const error = new Error(stderr.trim() || `Command exited with code ${code}`) as Error & { code?: number | null; stdout?: string; stderr?: string };
			Object.assign(error, { code, stdout, stderr }); reject(error);
		});
		child.stdin.end(options.input, "utf8");
	});
};

const REMOTE_STATUS: Record<string, ThreadStatus> = {
	working: "working", running: "working", busy: "working", blocked: "blocked", waiting: "blocked",
	attention: "blocked", done: "done", completed: "done", error: "error", failed: "error",
	cancelled: "cancelled", canceled: "cancelled", parked: "parked",
};
const normalizeRemoteStatus = (raw?: string): ThreadStatus => REMOTE_STATUS[(raw ?? "").toLowerCase().trim()] ?? "idle";

export function buildRemoteProbeCommand(host: RemoteHostConfig): string {
	const socketExpr = host.remoteSocketPath ? JSON.stringify(host.remoteSocketPath) :
		"process.env.HERDR_SOCKET_PATH || path.join(os.homedir(), '.config', 'herdr', 'herdr.sock')";
	const sessionDirExpr = host.remoteSessionDir ? JSON.stringify(host.remoteSessionDir) : "path.join(os.homedir(), '.pi', 'agent', 'sessions')";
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

const field = (rec: Record<string, unknown>, ...keys: string[]): string | undefined => {
	for (const key of keys) if (typeof rec[key] === "string") return rec[key] as string;
	return undefined;
};

export function parseRemoteProbeOutput(hostId: string, stdout: string, now: number = Date.now()): RemoteSessionInfo[] {
	const trimmed = stdout.trim();
	if (!trimmed) return [];
	let parsed: unknown;
	try { parsed = JSON.parse(trimmed); } catch {
		const start = trimmed.indexOf("{"), end = trimmed.lastIndexOf("}");
		if (start < 0 || end <= start) return [];
		try { parsed = JSON.parse(trimmed.slice(start, end + 1)); } catch { return []; }
	}
	if (!parsed || typeof parsed !== "object") return [];
	const obj = parsed as { panes?: unknown[]; sessions?: unknown[] }, byKey = new Map<string, RemoteSessionInfo>();
	for (const item of Array.isArray(obj.panes) ? obj.panes : []) {
		if (!item || typeof item !== "object") continue;
		const p = item as Record<string, unknown>, paneId = field(p, "pane_id", "paneId");
		const agent = p.agent_session as Record<string, unknown> | undefined, sessionFile = field(p, "sessionFile") ?? str(agent?.value);
		const id = clean(p.id) || paneId || sessionFile || `pane-${byKey.size + 1}`;
		const name = clean(p.name) ?? clean(p.terminal_title_stripped) ?? clean(p.terminal_title) ?? id;
		const updatedAt = typeof p.updatedAt === "number" && Number.isFinite(p.updatedAt) ? p.updatedAt : now;
		byKey.set(sessionFile || id, { id, hostId, name, cwd: str(p.foreground_cwd) || str(p.cwd) || "~",
			status: normalizeRemoteStatus(field(p, "agent_status", "status")), paneId, tabId: field(p, "tab_id", "tabId"),
			workspaceId: field(p, "workspace_id", "workspaceId"), sessionFile, updatedAt, model: str(p.model) });
	}
	for (const item of Array.isArray(obj.sessions) ? obj.sessions : []) {
		if (!item || typeof item !== "object") continue;
		const s = item as Record<string, unknown>, id = clean(s.id), sessionFile = str(s.sessionFile), key = sessionFile || id;
		if (!key) continue;
		const existing = byKey.get(key);
		if (existing) {
			if (!existing.model && typeof s.model === "string") existing.model = s.model;
			if (typeof s.updatedAt === "number" && s.updatedAt > existing.updatedAt) existing.updatedAt = s.updatedAt;
			continue;
		}
		const updatedAt = typeof s.updatedAt === "number" && Number.isFinite(s.updatedAt) ? s.updatedAt : now;
		byKey.set(key, { id: id || key, hostId, name: clean(s.name) ?? (id || key), cwd: str(s.cwd) || "~",
			status: normalizeRemoteStatus(str(s.status)), paneId: str(s.paneId), tabId: str(s.tabId), workspaceId: str(s.workspaceId),
			sessionFile, updatedAt, model: str(s.model) });
	}
	return [...byKey.values()].sort((a, b) => b.updatedAt - a.updatedAt);
}

export function classifySshError(err: unknown): { state: Exclude<RemoteHostState, "online">; message: string } {
	const rec = (err && typeof err === "object" ? err : {}) as { message?: string; stderr?: string; code?: string | number; killed?: boolean };
	const combined = `${rec.stderr ?? ""} ${rec.message ?? ""}`.trim(), lower = combined.toLowerCase();
	if (["permission denied", "authentication failed", "host key verification failed", "publickey"].some((s) => lower.includes(s))) {
		return { state: "auth-error", message: combined || "SSH authentication failed" };
	}
	if (rec.code === "ETIMEDOUT" || rec.killed === true || lower.includes("timed out") || lower.includes("timeout")) {
		return { state: "timeout", message: combined || "SSH connection timed out" };
	}
	return { state: "offline", message: combined || "SSH host unreachable" };
}

export interface RemoteHerdrManagerOptions {
	hosts?: RemoteHostConfig[]; configPath?: string; execFileFn?: ExecFileFn; pollIntervalMs?: number;
	connectTimeoutSec?: number; baseBackoffMs?: number; maxBackoffMs?: number; nowFn?: () => number;
	onUpdate?: (snapshots: RemoteHostSnapshot[]) => void;
}
interface HostPollMeta { failures: number; nextAllowedAt: number }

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

	getHosts(): RemoteHostConfig[] { return this.hosts.map((h) => ({ ...h })); }

	setHosts(hosts: RemoteHostConfig[], persist = false): void {
		this.hosts = hosts.map((h) => ({ ...h }));
		const valid = new Set(this.hosts.map((h) => h.id));
		for (const map of [this.snapshots, this.pollMeta] as const) for (const id of map.keys()) if (!valid.has(id)) map.delete(id);
		if (persist) saveRemoteHosts(this.hosts, this.configPath);
	}

	toggleHostEnabled(hostId: string, persist = false): boolean {
		const host = this.hosts.find((h) => h.id === hostId);
		if (!host) return false;
		host.enabled = !(host.enabled ?? true);
		const snapshot = this.snapshots.get(hostId);
		if (snapshot) snapshot.host = { ...host };
		if (persist) saveRemoteHosts(this.hosts, this.configPath);
		this.onUpdate?.(this.getSnapshots());
		return true;
	}

	getSnapshot(hostId: string): RemoteHostSnapshot | undefined { return this.snapshots.get(hostId); }

	getSnapshots(): RemoteHostSnapshot[] {
		const now = this.nowFn();
		return this.hosts.map((host) => this.snapshots.get(host.id) ?? { host: { ...host }, state: "offline", fetchedAt: now, sessions: [] });
	}

	getHostBackoffState(hostId: string): HostPollMeta { return this.pollMeta.get(hostId) ?? { failures: 0, nextAllowedAt: 0 }; }

	async pollHost(hostId: string, force = false): Promise<RemoteHostSnapshot | undefined> {
		const host = this.hosts.find((h) => h.id === hostId);
		if (!host || host.enabled === false || this.inFlight.has(hostId)) return this.snapshots.get(hostId);
		const now = this.nowFn(), meta = this.getHostBackoffState(hostId), previous = this.snapshots.get(hostId);
		if (!force && meta.nextAllowedAt > now) return previous;
		this.inFlight.add(hostId);
		const startedAt = this.nowFn();
		try {
			const args = [...buildSshBaseArgs(host, { connectTimeoutSec: this.connectTimeoutSec }), buildRemoteProbeCommand(host)];
			const res = await this.execFileFn("ssh", args, { timeout: (this.connectTimeoutSec + 2) * 1000 });
			const fetchedAt = this.nowFn(), snapshot: RemoteHostSnapshot = { host: { ...host }, state: "online",
				latencyMs: Math.max(0, fetchedAt - startedAt), fetchedAt, sessions: parseRemoteProbeOutput(host.id, res.stdout, fetchedAt) };
			this.snapshots.set(hostId, snapshot); this.pollMeta.set(hostId, { failures: 0, nextAllowedAt: 0 });
			this.onUpdate?.(this.getSnapshots());
			return snapshot;
		} catch (err) {
			const fetchedAt = this.nowFn(), classified = classifySshError(err), failures = meta.failures + 1;
			this.pollMeta.set(hostId, { failures, nextAllowedAt: fetchedAt + Math.min(this.baseBackoffMs * 2 ** (failures - 1), this.maxBackoffMs) });
			const snapshot: RemoteHostSnapshot = { host: { ...host }, state: classified.state, latencyMs: previous?.latencyMs,
				fetchedAt, sessions: previous?.sessions ?? [], error: classified.message };
			this.snapshots.set(hostId, snapshot); this.onUpdate?.(this.getSnapshots()); return snapshot;
		} finally { this.inFlight.delete(hostId); }
	}

	async pollAll(force = false): Promise<RemoteHostSnapshot[]> {
		await Promise.allSettled(this.hosts.filter((h) => h.enabled !== false).map((h) => this.pollHost(h.id, force)));
		return this.getSnapshots();
	}

	startPolling(): void {
		if (this.timer) return;
		this.timer = setInterval(() => { void this.pollAll(false); }, this.pollIntervalMs);
		this.timer.unref?.();
	}

	stopPolling(): void { if (this.timer) { clearInterval(this.timer); this.timer = null; } }
	dispose(): void { this.stopPolling(); }
}

export function formatHostStateGlyph(state: RemoteHostState, glyphs: Readonly<LazyPiGlyphs> = getGlyphs()): string {
	return state === "online" ? glyphs.diamond : state === "auth-error" ? glyphs.cross : state === "timeout" ? glyphs.modelOff : glyphs.waveOff;
}

function mapHostStateToThreadStatus(snapshot: RemoteHostSnapshot): ThreadStatus {
	if (snapshot.state === "auth-error") return "error";
	if (snapshot.state === "offline" || snapshot.state === "timeout") return "parked";
	if (snapshot.sessions.some((s) => s.status === "blocked")) return "blocked";
	return snapshot.sessions.some((s) => s.status === "working") ? "working" : "idle";
}

const getTreeConnectors = (glyphs: Readonly<LazyPiGlyphs>) => glyphs.leftBarThin === "|" ? { branch: "|- ", last: "\\- " } : { branch: "├─ ", last: "└─ " };

export function buildRemoteThreadNodes(snapshots: RemoteHostSnapshot[], options?: {
	collapsedHosts?: ReadonlySet<string>; includeEmptyHosts?: boolean; glyphs?: Readonly<LazyPiGlyphs>;
}): RemoteThreadNode[] {
	const glyphs = options?.glyphs ?? getGlyphs(), connectors = getTreeConnectors(glyphs), nodes: RemoteThreadNode[] = [];
	for (const snapshot of snapshots) {
		if (options?.includeEmptyHosts === false && !snapshot.sessions.length) continue;
		const host = snapshot.host, hostPath = `remote://${host.id}`, latency = snapshot.state === "online" && snapshot.latencyMs !== undefined ? ` ${snapshot.latencyMs}ms` : "";
		const common = { resolved: false, projectName: host.label, isCurrent: false, hasChildren: false, childCount: 0,
			messageCount: 0, isSynthetic: true, remoteHostId: host.id, remoteHostLabel: host.label,
			remoteHostState: snapshot.state, remoteLatencyMs: snapshot.latencyMs };
		nodes.push({ ...common, id: `remote-host:${host.id}`, sessionPath: hostPath, kind: "project",
			name: `${formatHostStateGlyph(snapshot.state, glyphs)} ${host.label}${latency}${snapshot.state === "online" ? "" : ` [${snapshot.state}]`} (${snapshot.sessions.length})`,
			status: mapHostStateToThreadStatus(snapshot), cwd: host.sshTarget, depth: 0, prefix: "",
			hasChildren: snapshot.sessions.length > 0, childCount: snapshot.sessions.length,
			createdMs: snapshot.fetchedAt, modifiedMs: snapshot.fetchedAt, summary: snapshot.error, isRemoteHostGroup: true });
		if (options?.collapsedHosts?.has(host.id)) continue;
		for (let i = 0; i < snapshot.sessions.length; i++) {
			const session = snapshot.sessions[i]!;
			nodes.push({ ...common, id: `remote-session:${host.id}:${session.id}`,
				sessionPath: `remote://${host.id}/${session.sessionFile || session.id}`, parentSessionPath: hostPath,
				kind: "main", name: session.name, model: session.model, status: session.status, cwd: session.cwd,
				paneId: session.paneId, tabId: session.tabId, workspaceId: session.workspaceId, depth: 1,
				prefix: i === snapshot.sessions.length - 1 ? connectors.last : connectors.branch,
				createdMs: session.updatedAt, modifiedMs: session.updatedAt, remoteSession: session });
		}
	}
	return nodes;
}

export function buildAttachCommand(host: RemoteHostConfig, session: RemoteSessionInfo): RemoteAttachCommand {
	const args = buildSshBaseArgs(host, { allocateTty: true, batchMode: false });
	const remoteCmd = `cd ${shellQuotePosix(session.cwd || ".")} && pi${session.sessionFile ? ` --session ${shellQuotePosix(session.sessionFile)}` : ""}`;
	args.push(remoteCmd);
	return { cmd: "ssh", args, shellCommand: ["ssh", ...args.map(shellQuotePosix)].join(" ") };
}

export interface LocalHerdrTabOpener {
	isAvailable?: () => boolean;
	sendTextToPane?: (paneId: string, text: string, submit?: boolean) => Promise<boolean>;
	request?: (method: string, params?: Record<string, unknown>, timeoutMs?: number) =>
		Promise<{ ok: true; result: Record<string, unknown> } | { ok: false; error: { message: string } }>;
}

export async function attachRemoteSession(
	host: RemoteHostConfig, session: RemoteSessionInfo, herdrBridge?: HerdrBridge | LocalHerdrTabOpener,
): Promise<RemoteAttachResult> {
	const attach = buildAttachCommand(host, session), opener = herdrBridge as LocalHerdrTabOpener | undefined;
	if (opener && (opener.isAvailable ? opener.isAvailable() : true) && typeof opener.sendTextToPane === "function") {
		const request = typeof opener.request === "function" ? opener.request.bind(opener) :
			(method: string, params: Record<string, unknown> = {}, timeoutMs = 5000) => requestHerdrSocket(resolveHerdrSocketPath(), method, params, timeoutMs);
		const created = await request("tab.create", { label: `${host.label}: ${session.name}`, focus: true }, 5000);
		const base = { mode: "herdr-tab" as const, ...attach };
		if (!created.ok) return { ok: false, ...base, error: created.error.message };
		const tab = created.result.tab as { tab_id?: string } | undefined, root = created.result.root_pane as { pane_id?: string } | undefined;
		const paneId = root?.pane_id ?? str(created.result.pane_id), tabId = tab?.tab_id ?? str(created.result.tab_id);
		if (!paneId) return { ok: false, ...base, tabId, error: "Herdr tab.create did not return a pane_id" };
		const sent = await opener.sendTextToPane(paneId, attach.shellCommand, true);
		return { ok: sent, ...base, tabId, paneId, error: sent ? undefined : "Created Herdr tab but failed to launch SSH attach" };
	}
	return { ok: true, mode: "command", ...attach };
}

export function buildRemoteSpawnScript(): string {
	return [
		"const fs=require('fs'),os=require('os'),path=require('path'),net=require('net'),cp=require('child_process');",
		'function sq(s){return "\\x27"+String(s).replace(/\\x27/g,"\\x27\\\\\\x27\\x27")+"\\x27";}',
		"let raw='';process.stdin.setEncoding('utf8');process.stdin.on('data',(c)=>raw+=c);process.stdin.on('end',()=>{let req={};try{req=JSON.parse(raw||'{}');}catch(e){process.stdout.write(JSON.stringify({ok:false,error:'Invalid request JSON'}));return;}",
		"const sock=req.socketPath||process.env.HERDR_SOCKET_PATH||path.join(os.homedir(),'.config','herdr','herdr.sock');if(sock&&fs.existsSync(sock)){",
		"const c=net.createConnection(sock);let buf='';let step=0;let paneId,tabId,outCwd=req.cwd;let done=false;const finish=(obj)=>{if(done)return;done=true;clearTimeout(t);process.stdout.write(JSON.stringify(obj));try{c.end();}catch{}};",
		"const t=setTimeout(()=>{try{c.destroy();}catch{}finish({ok:false,error:'Remote Herdr socket timed out'});},10000);c.on('connect',()=>{",
		"if(req.worktreeBranch){c.write(JSON.stringify({id:'1',method:'worktree.create',params:{cwd:req.cwd,branch:req.worktreeBranch,label:req.label,focus:false,trust_repository:true}})+'\\n');}else{c.write(JSON.stringify({id:'1',method:'tab.create',params:{cwd:req.cwd,label:req.label,focus:false}})+'\\n');}});",
		"c.on('data',(d)=>{buf+=d.toString('utf8');let nl;while((nl=buf.indexOf('\\n'))>=0){const line=buf.slice(0,nl);buf=buf.slice(nl+1);if(!line.trim())continue;let msg;try{msg=JSON.parse(line);}catch(e){finish({ok:false,error:String(e)});return;}if(!msg.ok){finish({ok:false,error:(msg.error&&msg.error.message)||'Herdr RPC failed'});return;}",
		"if(step===0){step=1;const r=msg.result||{};paneId=(r.root_pane&&r.root_pane.pane_id)||r.pane_id;tabId=(r.tab&&r.tab.tab_id)||r.tab_id;outCwd=(r.worktree&&r.worktree.path)||r.path||req.cwd;if(!paneId){finish({ok:false,tabId,error:'Herdr did not return a pane_id'});return;}const launchCmd=req.prompt?('pi '+sq(req.prompt)):'pi';c.write(JSON.stringify({id:'2',method:'pane.send_text',params:{pane_id:paneId,text:launchCmd}})+'\\n');}else if(step===1){step=2;c.write(JSON.stringify({id:'3',method:'pane.send_keys',params:{pane_id:paneId,keys:['Enter']}})+'\\n');}else{finish({ok:true,paneId,tabId,cwd:outCwd});return;}}});c.on('error',(e)=>finish({ok:false,error:String(e)}));}else{",
		"const args=req.prompt?[String(req.prompt)]:[];const child=cp.spawn('pi',args,{cwd:req.cwd,detached:true,stdio:'ignore'});child.unref();process.stdout.write(JSON.stringify({ok:true,sessionId:'pid-'+child.pid,cwd:req.cwd}));}});",
	].join("");
}

async function remoteJson(sshArgs: string[], script: string, payload: string, timeout: number, execFileFn: ExecFileFn, cwd?: string): Promise<string> {
	const remoteCmd = `${cwd ? `cd ${shellQuotePosix(cwd)} && ` : ""}node -e ${shellQuotePosix(script)}`;
	const res = await execFileFn("ssh", [...sshArgs, remoteCmd], { timeout, input: payload });
	return res.stdout.trim() || "{}";
}

export async function spawnRemoteSession(
	host: RemoteHostConfig, options: RemoteSpawnOptions, execFileFn: ExecFileFn = defaultExecFileFn,
): Promise<RemoteSpawnResult> {
	const sshArgs = buildSshBaseArgs(host);
	try {
		const parsed = JSON.parse(await remoteJson(sshArgs, buildRemoteSpawnScript(), JSON.stringify({ cwd: options.cwd,
			label: options.label, prompt: options.prompt, worktreeBranch: options.worktreeBranch, socketPath: host.remoteSocketPath }),
			options.timeoutMs ?? 15_000, execFileFn, options.cwd)) as RemoteSpawnResult;
		return { ok: parsed.ok ?? false, sessionId: parsed.sessionId, paneId: parsed.paneId, tabId: parsed.tabId, cwd: parsed.cwd ?? options.cwd, error: parsed.error };
	} catch (err) { return { ok: false, error: err instanceof Error ? err.message : String(err) }; }
}

export function buildRemoteSteerScript(): string {
	return [
		"const fs=require('fs'),os=require('os'),path=require('path'),net=require('net');let raw='';process.stdin.setEncoding('utf8');process.stdin.on('data',(c)=>raw+=c);process.stdin.on('end',()=>{",
		"let req={};try{req=JSON.parse(raw||'{}');}catch(e){process.stdout.write(JSON.stringify({ok:false,error:'Invalid request JSON'}));return;}const sock=req.socketPath||process.env.HERDR_SOCKET_PATH||path.join(os.homedir(),'.config','herdr','herdr.sock');",
		"if(!req.paneId||!sock||!fs.existsSync(sock)){process.stdout.write(JSON.stringify({ok:false,error:'Remote Herdr pane unavailable'}));return;}const c=net.createConnection(sock);let step=0;let buf='';let done=false;",
		"const finish=(obj)=>{if(done)return;done=true;clearTimeout(t);process.stdout.write(JSON.stringify(obj));try{c.end();}catch{}};const t=setTimeout(()=>{try{c.destroy();}catch{}finish({ok:false,error:'Remote Herdr socket timed out'});},10000);",
		"c.on('connect',()=>{c.write(JSON.stringify({id:'1',method:'pane.send_text',params:{pane_id:req.paneId,text:req.message}})+'\\n');});",
		"c.on('data',(d)=>{buf+=d.toString('utf8');let nl;while((nl=buf.indexOf('\\n'))>=0){const line=buf.slice(0,nl);buf=buf.slice(nl+1);if(!line.trim())continue;let msg;try{msg=JSON.parse(line);}catch(e){finish({ok:false,error:String(e)});return;}if(!msg.ok){finish({ok:false,error:(msg.error&&msg.error.message)||'Herdr RPC failed'});return;}if(step===0){step=1;c.write(JSON.stringify({id:'2',method:'pane.send_keys',params:{pane_id:req.paneId,keys:['Enter']}})+'\\n');}else{finish({ok:true,deliveredTo:req.paneId});return;}}});c.on('error',(e)=>finish({ok:false,error:String(e)}));});",
	].join("");
}

export async function steerRemoteSession(
	host: RemoteHostConfig, session: RemoteSessionInfo, message: string, execFileFn: ExecFileFn = defaultExecFileFn,
): Promise<RemoteSteerResult> {
	if (!message.trim()) return { ok: false, error: "Steer message must not be empty" };
	const sshArgs = buildSshBaseArgs(host);
	try {
		const parsed = JSON.parse(await remoteJson(sshArgs, buildRemoteSteerScript(), JSON.stringify({ paneId: session.paneId,
			sessionId: session.id, sessionFile: session.sessionFile, message, socketPath: host.remoteSocketPath }), 15_000, execFileFn)) as RemoteSteerResult;
		return { ok: parsed.ok ?? false, deliveredTo: parsed.ok ? parsed.deliveredTo ?? session.paneId ?? session.id : undefined, error: parsed.error };
	} catch (err) { return { ok: false, error: err instanceof Error ? err.message : String(err) }; }
}

export type RemoteModalRow = { kind: "host"; snapshot: RemoteHostSnapshot } |
	{ kind: "session"; snapshot: RemoteHostSnapshot; session: RemoteSessionInfo };
export interface RemoteHerdrModalCallbacks {
	onAttach?: (host: RemoteHostConfig, session: RemoteSessionInfo) => void | Promise<void>;
	onSpawn?: (host: RemoteHostConfig, label: string) => void | Promise<void>;
	onSteer?: (host: RemoteHostConfig, session: RemoteSessionInfo, message: string) => void | Promise<void>;
	onRefresh?: () => void | Promise<void>; onToggleHost?: (hostId: string) => void; onClose?: () => void;
}

const isKey = (data: string, name: Parameters<typeof matchesKey>[1], ...raw: string[]): boolean =>
	raw.includes(data) || matchesKey(data, name);

export class RemoteHerdrModalController {
	open = false;
	mode: "browse" | "steer" | "spawn" = "browse";
	selectedIndex = 0;
	statusMessage = "";
	private snapshots: RemoteHostSnapshot[] = [];
	private readonly callbacks: RemoteHerdrModalCallbacks;
	private input = createTextFieldState();
	private readonly hits = new HitRegistry<RemoteHitRegion["action"]>();

	constructor(callbacks: RemoteHerdrModalCallbacks = {}) { this.callbacks = callbacks; }
	get inputBuffer(): string { return this.input.value; }
	set inputBuffer(value: string) { this.input = createTextFieldState(value); }

	openModal(snapshots: RemoteHostSnapshot[]): void {
		this.snapshots = snapshots; this.open = true; this.mode = "browse"; this.inputBuffer = ""; this.clampSelection();
	}

	closeModal(): void { this.open = false; this.mode = "browse"; this.inputBuffer = ""; this.callbacks.onClose?.(); }
	setSnapshots(snapshots: RemoteHostSnapshot[]): void { this.snapshots = snapshots; this.clampSelection(); }

	getRows(): RemoteModalRow[] {
		return this.snapshots.flatMap((snapshot) => [{ kind: "host", snapshot } as RemoteModalRow,
			...snapshot.sessions.map((session): RemoteModalRow => ({ kind: "session", snapshot, session }))]);
	}

	getSelectedRow(): RemoteModalRow | undefined { return this.getRows()[this.selectedIndex]; }
	private clampSelection(): void { this.selectedIndex = clampIndex(this.selectedIndex, this.getRows().length); }

	handleHitAction(action: RemoteHitRegion["action"]): boolean {
		if (!this.open) return false;
		const rows = this.getRows();
		if (action.type === "select_row") {
			if (action.index >= 0 && action.index < rows.length) this.selectedIndex = action.index;
			return true;
		}
		if (action.type === "attach_session") {
			const index = rows.findIndex((r) => r.kind === "session" && r.snapshot.host.id === action.hostId && r.session.id === action.sessionId);
			if (index >= 0) { this.selectedIndex = index; this.attach(rows[index]!); }
			return true;
		}
		return false;
	}

	private attach(row: RemoteModalRow): void {
		if (row.kind !== "session") return;
		this.statusMessage = `Attaching to ${cleanRemoteText(row.session.name)}...`;
		void this.callbacks.onAttach?.(row.snapshot.host, row.session);
	}

	handleKey(data: string): boolean {
		if (!this.open) return false;
		if (isKeyRelease(data)) return true;
		const esc = isKey(data, "escape", "Escape", "Esc"), enter = isKey(data, "enter", "Enter", "\r", "\n");
		if (this.mode !== "browse") {
			if (esc) { this.mode = "browse"; this.inputBuffer = ""; return true; }
			if (enter) {
				const value = this.inputBuffer.trim(), selected = this.getSelectedRow(), mode = this.mode;
				this.mode = "browse"; this.inputBuffer = "";
				if (value && selected) {
					if (mode === "steer" && selected.kind === "session") {
						this.statusMessage = `Steering ${cleanRemoteText(selected.session.name)}...`;
						void this.callbacks.onSteer?.(selected.snapshot.host, selected.session, value);
					} else if (mode === "spawn") {
						this.statusMessage = `Spawning on ${cleanRemoteText(selected.snapshot.host.label)}...`;
						void this.callbacks.onSpawn?.(selected.snapshot.host, value);
					}
				}
				return true;
			}
			handleTextFieldKey(this.input, data);
			return true;
		}
		const rows = this.getRows();
		if (esc || data === "q") { this.closeModal(); return true; }
		if (isKey(data, "down", "Down", "j")) { this.selectedIndex = clampIndex(this.selectedIndex + 1, rows.length); return true; }
		if (isKey(data, "up", "Up", "k")) { this.selectedIndex = clampIndex(this.selectedIndex - 1, rows.length); return true; }
		const selected = this.getSelectedRow();
		if (data === "r") { this.statusMessage = "Refreshing remote hosts..."; void this.callbacks.onRefresh?.(); }
		else if (data === "e" && selected) this.callbacks.onToggleHost?.(selected.snapshot.host.id);
		else if (data === "n" && selected) { this.mode = "spawn"; this.inputBuffer = ""; }
		else if (data === "s" && selected?.kind === "session") { this.mode = "steer"; this.inputBuffer = ""; }
		else if (enter || data === "a") { if (selected) this.attach(selected); }
		return true;
	}

	render(width: number, height: number, glyphs: Readonly<LazyPiGlyphs> = getGlyphs()): { lines: string[]; hitRegions: RemoteHitRegion[] } {
		const maxW = Math.max(1, Math.floor(width)), maxH = Math.max(1, Math.floor(height));
		this.hits.clear();
		if (maxW < 4 || maxH < 3) return { lines: Array.from({ length: maxH }, (_, i) =>
			cleanRemoteText(truncateToWidth(i === 0 ? "Remote" : "", maxW, ""))), hitRegions: [...this.hits.all()] };
		const innerWidth = maxW - 2, innerHeight = maxH - 2, connectors = getTreeConnectors(glyphs), body: string[] = [];
		const rows = this.getRows(), hasFooter = innerHeight >= 2, listHeight = hasFooter ? Math.max(1, innerHeight - 1) : innerHeight;
		const start = ensureScrollVisible(this.selectedIndex, this.selectedIndex - Math.floor(listHeight / 2), listHeight, rows.length);
		for (let offset = 0; offset < listHeight; offset++) {
			const index = start + offset, row = rows[index], y = 1 + offset;
			if (!row) {
				body.push(fitCell(index === 0 && !rows.length ? paint(" No remote hosts configured.", PALETTE.dim) : "", innerWidth));
				continue;
			}
			let content: string;
			if (row.kind === "host") {
				const { snapshot } = row, color = snapshot.state === "online" ? PALETTE.success : snapshot.state === "auth-error" ? PALETTE.danger : PALETTE.accent;
				const latency = snapshot.state === "online" && snapshot.latencyMs !== undefined ? ` ${snapshot.latencyMs}ms` : "";
				content = ` ${paint(formatHostStateGlyph(snapshot.state, glyphs), color)} ${paint(cleanRemoteText(snapshot.host.label), PALETTE.bold)} ${paint(cleanRemoteText(snapshot.host.sshTarget), PALETTE.dim)}${latency} (${snapshot.sessions.length})${snapshot.host.enabled === false ? " [disabled]" : ""}`;
				this.hits.add(1, y, innerWidth, 1, { type: "select_row", index });
			} else {
				const session = row.session, color = session.status === "working" ? PALETTE.info : session.status === "blocked" ? PALETTE.accent : session.status === "error" ? PALETTE.danger : PALETTE.dim;
				content = `   ${connectors.branch}${cleanRemoteText(session.name)} ${paint(`[${session.status}]`, color)} ${paint(cleanRemoteText(session.cwd), PALETTE.dim)}`;
				this.hits.add(1, y, innerWidth, 1, { type: "attach_session", hostId: row.snapshot.host.id, sessionId: session.id });
			}
			const padded = fitCell(cleanRemoteText(content), innerWidth);
			body.push(cleanRemoteText(index === this.selectedIndex ? paintSelectedRow(padded) : padded));
		}
		if (hasFooter) {
			let footer: string;
			if (this.mode !== "browse") {
				const steering = this.mode === "steer", input = renderInputText(cleanRemoteText(this.inputBuffer), steering ? "message..." : "session label...", true, true);
				footer = ` ${paint(steering ? "Steer >" : "Spawn >", steering ? PALETTE.accent : PALETTE.info, PALETTE.bold)} ${input}`;
			} else footer = ` ${paint(cleanRemoteText(this.statusMessage || "j/k nav  Enter/a attach  s steer  n spawn  e toggle  r refresh"), PALETTE.dim)}`;
			body.push(fitCell(footer, innerWidth));
		}
		const rendered = renderBoxPane({ title: "Remote Herdr Sessions", rightLabel: "[r]efresh [a]ttach [n]ew [s]teer [e]nable [Esc]",
			width: maxW, height: maxH, focused: true, titleColor: PALETTE.info, lines: body });
		const screen = Array.from({ length: maxH }, () => " ".repeat(maxW));
		return { lines: compositeCenteredModal(screen, rendered.slice(0, maxH), maxW, maxH).lines.map(cleanRemoteText), hitRegions: [...this.hits.all()] };
	}
}
