import { execFile } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import net from "node:net";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import { normalizeWslPath, stripUtf8Bom } from "./terminal.ts";

const execFileAsync = promisify(execFile);

export interface HerdrAgentSessionRef {
	agent?: string;
	kind?: string;
	source?: string;
	value?: string;
}

export interface HerdrPaneSnapshot {
	pane_id: string;
	tab_id: string;
	workspace_id: string;
	terminal_id?: string;
	focused?: boolean;
	cwd?: string;
	foreground_cwd?: string;
	agent?: string;
	agent_status?: string;
	agent_session?: HerdrAgentSessionRef;
	terminal_title?: string;
	terminal_title_stripped?: string;
}

export interface HerdrTabSnapshot {
	tab_id: string;
	workspace_id: string;
	label?: string;
	number?: number;
	focused?: boolean;
	pane_count?: number;
	agent_status?: string;
}

export interface HerdrWorkspaceSnapshot {
	workspace_id: string;
	label?: string;
	number?: number;
	focused?: boolean;
	active_tab_id?: string;
	pane_count?: number;
	tab_count?: number;
	agent_status?: string;
}

export interface HerdrSnapshot {
	protocol?: number;
	version?: string;
	focused_workspace_id?: string;
	focused_tab_id?: string;
	focused_pane_id?: string;
	workspaces: HerdrWorkspaceSnapshot[];
	tabs: HerdrTabSnapshot[];
	panes: HerdrPaneSnapshot[];
	agents: HerdrPaneSnapshot[];
}

export type HerdrRpcReply<T = Record<string, unknown>> =
	| { ok: true; result: T }
	| { ok: false; error: { code: string; message: string } };

export type HerdrRequestFn = (
	method: string,
	params?: Record<string, unknown>,
	timeoutMs?: number,
) => Promise<HerdrRpcReply>;

const DEFAULT_TIMEOUT_MS = 2500;
const MAX_RESPONSE_BYTES = 2 * 1024 * 1024;

export function resolveHerdrSocketPath(env: NodeJS.ProcessEnv = process.env): string {
	if (env.HERDR_SOCKET_PATH?.trim()) {
		return env.HERDR_SOCKET_PATH.trim();
	}
	return join(homedir(), ".config", "herdr", "herdr.sock");
}

export function isHerdrEnvironment(env: NodeJS.ProcessEnv = process.env): boolean {
	return Boolean(
		env.TERM_PROGRAM === "herdr" ||
			env.HERDR_PANE_ID ||
			env.HERDR_WORKSPACE_ID ||
			env.HERDR_SOCKET_PATH,
	);
}

export function shellQuotePosix(arg: string): string {
	if (/^[a-zA-Z0-9_./:@%+=,-]+$/.test(arg)) return arg;
	return `'${arg.replace(/'/g, "'\\''")}'`;
}

export function requestHerdrSocket(
	socketPath: string,
	method: string,
	params: Record<string, unknown> = {},
	timeoutMs = DEFAULT_TIMEOUT_MS,
): Promise<HerdrRpcReply> {
	return new Promise((resolve) => {
		if (!socketPath || !existsSync(socketPath)) {
			resolve({ ok: false, error: { code: "no_socket", message: "Herdr socket not found" } });
			return;
		}
		let settled = false;
		let received = Buffer.alloc(0);
		const id = `lazypi:${process.pid}:${Date.now()}:${Math.random().toString(36).slice(2, 7)}`;
		const socket = net.connect(socketPath);

		const finish = (reply: HerdrRpcReply) => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			socket.destroy();
			resolve(reply);
		};

		const timer = setTimeout(() => {
			finish({ ok: false, error: { code: "timeout", message: `${method} timed out` } });
		}, timeoutMs);

		socket.on("connect", () => {
			socket.write(`${JSON.stringify({ id, method, params })}\n`);
		});
		socket.on("error", (err) => {
			finish({ ok: false, error: { code: "socket", message: err.message } });
		});
		socket.on("close", () => {
			finish({ ok: false, error: { code: "closed", message: `${method}: connection closed` } });
		});
		socket.on("data", (chunk) => {
			received = Buffer.concat([received, chunk]);
			if (received.length > MAX_RESPONSE_BYTES) {
				finish({ ok: false, error: { code: "too_large", message: "Herdr reply too large" } });
				return;
			}
			const nl = received.indexOf(10);
			if (nl < 0) return;
			const rawLine = received.subarray(0, nl).toString("utf8").trim();
			try {
				const parsed = JSON.parse(rawLine) as {
					result?: Record<string, unknown>;
					error?: { code?: string; message?: string };
				};
				if (parsed.error) {
					finish({
						ok: false,
						error: {
							code: parsed.error.code ?? "rpc_error",
							message: parsed.error.message ?? "Herdr RPC error",
						},
					});
					return;
				}
				finish({ ok: true, result: parsed.result ?? {} });
			} catch (err) {
				finish({
					ok: false,
					error: {
						code: "parse_error",
						message: err instanceof Error ? err.message : String(err),
					},
				});
			}
		});
	});
}

export interface SpawnSessionTabOptions {
	workspaceId?: string;
	cwd: string;
	label: string;
	sessionPath: string;
	focus?: boolean;
}

export interface SpawnWorktreeSessionOptions {
	workspaceId?: string;
	cwd: string;
	branch: string;
	label: string;
	sessionPath: string;
	focus?: boolean;
	base?: string;
}

export class HerdrBridge {
	private readonly socketPath: string;
	private readonly requestFn: HerdrRequestFn;
	private readonly hasCustomRequestFn: boolean;

	constructor(options?: { socketPath?: string; requestFn?: HerdrRequestFn }) {
		this.socketPath = options?.socketPath ?? resolveHerdrSocketPath();
		this.hasCustomRequestFn = Boolean(options?.requestFn);
		this.requestFn =
			options?.requestFn ??
			((method, params, timeoutMs) =>
				requestHerdrSocket(this.socketPath, method, params, timeoutMs));
	}

	isAvailable(env: NodeJS.ProcessEnv = process.env): boolean {
		if (!isHerdrEnvironment(env)) return false;
		return this.hasCustomRequestFn || existsSync(this.socketPath);
	}

	resolveCurrentWorkspaceId(
		snapshot?: HerdrSnapshot | null,
		env: NodeJS.ProcessEnv = process.env,
	): string | undefined {
		if (env.HERDR_WORKSPACE_ID?.trim()) return env.HERDR_WORKSPACE_ID.trim();
		if (env.HERDR_PANE_ID?.trim() && snapshot) {
			const pane = snapshot.panes.find((p) => p.pane_id === env.HERDR_PANE_ID?.trim());
			if (pane?.workspace_id) return pane.workspace_id;
		}
		return snapshot?.focused_workspace_id;
	}

	async getSnapshot(): Promise<HerdrSnapshot | null> {
		const res = await this.requestFn("session.snapshot", {});
		if (!res.ok) return null;
		const snap = (res.result as { snapshot?: HerdrSnapshot }).snapshot;
		if (!snap || typeof snap !== "object") return null;
		return {
			...snap,
			workspaces: Array.isArray(snap.workspaces) ? snap.workspaces : [],
			tabs: Array.isArray(snap.tabs) ? snap.tabs : [],
			panes: Array.isArray(snap.panes) ? snap.panes : [],
			agents: Array.isArray(snap.agents) ? snap.agents : [],
		};
	}

	async focusPane(paneId: string): Promise<boolean> {
		if (!paneId) return false;
		const res = await this.requestFn("pane.focus", { pane_id: paneId });
		return res.ok;
	}

	async focusTab(tabId: string): Promise<boolean> {
		if (!tabId) return false;
		const res = await this.requestFn("tab.focus", { tab_id: tabId });
		return res.ok;
	}

	async focusWorkspace(workspaceId: string): Promise<boolean> {
		if (!workspaceId) return false;
		const res = await this.requestFn("workspace.focus", { workspace_id: workspaceId });
		return res.ok;
	}

	async closePane(paneId: string): Promise<boolean> {
		if (!paneId) return false;
		const res = await this.requestFn("pane.close", { pane_id: paneId });
		return res.ok;
	}

	async closeWorkspace(workspaceId: string): Promise<boolean> {
		if (!workspaceId) return false;
		const res = await this.requestFn("workspace.close", { workspace_id: workspaceId });
		return res.ok;
	}

	/**
	 * Focus a live thread pane seamlessly across workspaces or tabs.
	 * Focuses the containing workspace first when known, then the pane (or tab fallback).
	 */
	async focusThreadPane(
		paneId?: string,
		workspaceId?: string,
		tabId?: string,
	): Promise<boolean> {
		if (workspaceId) {
			await this.focusWorkspace(workspaceId);
		}
		if (paneId && (await this.focusPane(paneId))) return true;
		if (tabId && (await this.focusTab(tabId))) return true;
		return Boolean(workspaceId);
	}

	async sendTextToPane(paneId: string, text: string, submit = true): Promise<boolean> {
		if (!paneId || !text) return false;
		const res = await this.requestFn("pane.send_text", { pane_id: paneId, text });
		if (!res.ok) return false;
		if (submit) {
			const enter = await this.requestFn("pane.send_keys", {
				pane_id: paneId,
				keys: ["Enter"],
			});
			return enter.ok;
		}
		return true;
	}

	async spawnSessionInNewTab(
		options: SpawnSessionTabOptions,
	): Promise<{ ok: boolean; tabId?: string; paneId?: string; error?: string }> {
		const params: Record<string, unknown> = {
			cwd: options.cwd,
			label: options.label,
			focus: options.focus ?? false,
		};
		if (options.workspaceId) params.workspace_id = options.workspaceId;

		const created = await this.requestFn("tab.create", params, 5000);
		if (!created.ok) {
			return { ok: false, error: created.error.message };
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
			return { ok: false, tabId, error: "Herdr tab.create did not return a pane_id" };
		}

		const cmd = `pi --session ${shellQuotePosix(options.sessionPath)}`;
		const sent = await this.sendTextToPane(paneId, cmd, true);
		if (!sent) {
			return { ok: false, tabId, paneId, error: "Created Herdr tab but failed to start Pi" };
		}
		return { ok: true, tabId, paneId };
	}

	/**
	 * Spawn a Pi session in its own 1-tab Herdr workspace so Herdr hides its tab bar
	 * (with `hide_tab_bar_when_single_tab = true`), making workspace focus switches feel
	 * like an instant, chrome-free in-place hotswap inside LazyPi.
	 * Falls back to `spawnSessionInNewTab` if `workspace.create` is unsupported or fails.
	 */
	async spawnSessionInNewWorkspace(
		options: SpawnSessionTabOptions,
	): Promise<{ ok: boolean; workspaceId?: string; tabId?: string; paneId?: string; error?: string }> {
		const params: Record<string, unknown> = {
			cwd: options.cwd,
			label: options.label,
			focus: options.focus ?? false,
		};
		const created = await this.requestFn("workspace.create", params, 5000);
		if (!created.ok) {
			return this.spawnSessionInNewTab(options);
		}
		const wsObj = created.result.workspace as { workspace_id?: string; active_tab_id?: string } | undefined;
		const tabObj = created.result.tab as { tab_id?: string } | undefined;
		const rootPane = created.result.root_pane as { pane_id?: string } | undefined;
		const workspaceId =
			wsObj?.workspace_id ??
			(typeof created.result.workspace_id === "string" ? created.result.workspace_id : undefined);
		const tabId =
			tabObj?.tab_id ??
			wsObj?.active_tab_id ??
			(typeof created.result.tab_id === "string" ? created.result.tab_id : undefined);
		const paneId =
			rootPane?.pane_id ??
			(typeof created.result.pane_id === "string" ? created.result.pane_id : undefined);

		if (!paneId) {
			return this.spawnSessionInNewTab(options);
		}

		const cmd = `pi --session ${shellQuotePosix(options.sessionPath)}`;
		const sent = await this.sendTextToPane(paneId, cmd, true);
		if (!sent) {
			return { ok: false, workspaceId, tabId, paneId, error: "Created Herdr workspace but failed to start Pi" };
		}
		return { ok: true, workspaceId, tabId, paneId };
	}

	async createWorktree(options: {
		workspaceId?: string;
		cwd: string;
		branch: string;
		label: string;
		focus?: boolean;
		base?: string;
	}): Promise<{
		ok: boolean;
		worktreePath?: string;
		workspaceId?: string;
		tabId?: string;
		paneId?: string;
		error?: string;
	}> {
		const params: Record<string, unknown> = {
			cwd: options.cwd,
			branch: options.branch,
			label: options.label,
			focus: options.focus ?? false,
			trust_repository: true,
		};
		if (options.workspaceId) params.workspace_id = options.workspaceId;
		if (options.base) params.base = options.base;

		const created = await this.requestFn("worktree.create", params, 15000);
		if (!created.ok) {
			return { ok: false, error: created.error.message };
		}
		const wt = created.result.worktree as { path?: string } | undefined;
		const ws = created.result.workspace as { workspace_id?: string } | undefined;
		const tab = created.result.tab as { tab_id?: string } | undefined;
		const rootPane = created.result.root_pane as { pane_id?: string } | undefined;
		const rawPath =
			wt?.path ??
			(typeof created.result.path === "string" ? created.result.path : undefined);
		return {
			ok: true,
			worktreePath: rawPath ? normalizeWslPath(rawPath) : undefined,
			workspaceId: ws?.workspace_id,
			tabId: tab?.tab_id,
			paneId: rootPane?.pane_id,
		};
	}
}

/**
 * Idempotently configures `~/.config/herdr/config.toml` for LazyPi's unified chrome:
 * - Hides Herdr's outer sidebar when collapsed (`sidebar_collapsed_mode = "hidden"`)
 *   and starts collapsed (`sidebar_start_collapsed = true`) so LazyPi owns the sidebar.
 * - Moves Herdr's prefix off `ctrl+b` to `ctrl+space` (only if no custom prefix is set)
 *   so `Ctrl+B` never collides with LazyPi's collapse-skills binding.
 */
export function patchHerdrConfigToml(rawToml: string): { nextToml: string; changed: boolean } {
	let content = stripUtf8Bom(rawToml);
	const original = content;

	const upsertInSection = (
		src: string,
		section: string,
		key: string,
		valueExpr: string,
		onlyIfMissing = false,
	): string => {
		const secHeader = `[${section}]`;
		const secRe = new RegExp(`^\\[${section.replace(/\./g, "\\.")}\\][ \\t]*$`, "m");
		const keyRe = new RegExp(`^[ \\t]*${key}[ \\t]*=.*$`, "m");
		const match = secRe.exec(src);
		if (!match) {
			const suffix = src.endsWith("\n") || src.length === 0 ? "" : "\n";
			return `${src}${suffix}\n${secHeader}\n${key} = ${valueExpr}\n`;
		}
		const secStart = match.index + match[0].length;
		const rest = src.slice(secStart);
		const nextSecMatch = /^\[[^\]]+\][ \t]*$/m.exec(rest);
		const secEnd = nextSecMatch ? secStart + nextSecMatch.index : src.length;
		const secBody = src.slice(secStart, secEnd);
		const existingKey = keyRe.exec(secBody);
		if (existingKey) {
			if (onlyIfMissing) return src;
			const nextBody = secBody.replace(keyRe, `${key} = ${valueExpr}`);
			return src.slice(0, secStart) + nextBody + src.slice(secEnd);
		}
		const insertAt = secStart;
		return `${src.slice(0, insertAt)}\n${key} = ${valueExpr}${src.slice(insertAt)}`;
	};

	content = upsertInSection(content, "ui", "sidebar_start_collapsed", "true", false);
	content = upsertInSection(content, "ui", "sidebar_collapsed_mode", '"hidden"', false);
	content = upsertInSection(content, "ui", "hide_tab_bar_when_single_tab", "true", false);
	content = upsertInSection(content, "ui", "pane_borders", '"off"', false);
	content = upsertInSection(content, "ui", "pane_outer_borders", "false", false);
	content = upsertInSection(content, "keys", "prefix", '"ctrl+space"', true);

	return { nextToml: content, changed: content !== original };
}

export async function configureHerdrForLazyPi(
	configPath = process.env.HERDR_CONFIG_PATH || join(homedir(), ".config", "herdr", "config.toml"),
): Promise<{ ok: boolean; configPath: string; changed: boolean; reloaded: boolean; message: string }> {
	try {
		const existing = existsSync(configPath) ? readFileSync(configPath, "utf8") : "";
		const { nextToml, changed } = patchHerdrConfigToml(existing);
		if (changed) {
			mkdirSync(dirname(configPath), { recursive: true });
			writeFileSync(configPath, nextToml, "utf8");
		}
		let reloaded = false;
		try {
			await execFileAsync("herdr", ["server", "reload-config"], { timeout: 3000 });
			reloaded = true;
		} catch {
			// Herdr server may not be running in headless/test environments
		}
		return {
			ok: true,
			configPath,
			changed,
			reloaded,
			message: changed
				? `Updated ${configPath}${reloaded ? " & reloaded Herdr" : ""}`
				: `Herdr config already tuned for LazyPi${reloaded ? " (reloaded)" : ""}`,
		};
	} catch (err) {
		return {
			ok: false,
			configPath,
			changed: false,
			reloaded: false,
			message: err instanceof Error ? err.message : String(err),
		};
	}
}
