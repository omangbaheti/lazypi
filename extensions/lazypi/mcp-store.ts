import { existsSync } from "node:fs"; import { join } from "node:path"; import { readJsonWithFormat, writeJsonAtomic } from "./fs-utils.ts"; import { resolveAgentDir } from "./persistence.ts"; import type { McpExposureMode, SkillConfigScope } from "./types.ts";

const OVERRIDE_ONLY_KEYS = new Set(["enabled", "exposure", "toolExposure"]); const RESOURCE_TOOL_NAMES = new Set(["list_mcp_resources", "list_mcp_resource_templates", "read_mcp_resource"]);

export interface McpPathsOptions {
	cwd: string; homeDir?: string; agentDir?: string;
}

export interface ParsedMcpServerEntry {
	name: string; transport: "stdio" | "http"; endpoint: string; description: string; scope: "global" | "project"; sourcePath: string; overridePath?: string; enabled: boolean; exposure: McpExposureMode; toolExposure: Record<string, McpExposureMode>;
}

export function getMcpConfigPath(scope: SkillConfigScope, options: McpPathsOptions): string {
	if (scope === "project") {
		return join(options.cwd, ".pi", "mcp.json");
	}
	const agentDir = options.agentDir ?? resolveAgentDir(options.homeDir); return join(agentDir, "mcp.json");
}

export function normalizeMcpNamespace(serverName: string): string {
	return serverName.replace(/[^a-zA-Z0-9_]/g, "_");
}

export function parseMcpToolFullName(fullName: string): { namespace: string; toolName: string } | undefined {
	if (!fullName.startsWith("mcp__")) return undefined; const rest = fullName.slice("mcp__".length); const sep = rest.indexOf("__"); if (sep <= 0 || sep + 2 >= rest.length) return undefined; return { namespace: rest.slice(0, sep), toolName: rest.slice(sep + 2) };
}

export function isMcpResourceToolName(name: string): boolean {
	return RESOURCE_TOOL_NAMES.has(name);
}

export function normalizeMcpExposure(raw: unknown, fallback: McpExposureMode = "codemode"): McpExposureMode {
	if (raw === "codemode" || raw === "codemode-deferred") return "codemode"; if (raw === "deferred" || raw === "direct" || raw === "hidden") return raw; return fallback;
}

export function cycleMcpExposure(current: McpExposureMode): McpExposureMode {
	if (current === "codemode") return "deferred"; if (current === "deferred") return "direct"; if (current === "direct") return "hidden"; return "codemode";
}

export function cycleMcpToolExposureOverride(current: McpExposureMode | undefined): McpExposureMode | undefined {
	if (current === undefined) return "direct"; if (current === "direct") return "codemode"; if (current === "codemode") return "deferred"; if (current === "deferred") return "hidden"; return undefined;
}

export function formatMcpExposureShort(exp: McpExposureMode): string {
	if (exp === "direct") return "dir"; if (exp === "deferred") return "def"; if (exp === "hidden") return "hid"; return "cm";
}

function matchesWildcardPattern(pattern: string, toolName: string): boolean {
	const escaped = pattern.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*"); return new RegExp(`^${escaped}$`).test(toolName);
}

export function resolveMcpToolExposure(
	toolName: string,
	serverExposure: McpExposureMode,
	toolExposure: Readonly<Record<string, McpExposureMode>>,
): { exposure: McpExposureMode; explicit?: McpExposureMode } {
	if (Object.prototype.hasOwnProperty.call(toolExposure, toolName)) {
		const exp = toolExposure[toolName]!; return { exposure: exp, explicit: exp };
	}
	for (const [pattern, exp] of Object.entries(toolExposure)) {
		if (pattern.includes("*") && matchesWildcardPattern(pattern, toolName)) {
			return { exposure: exp, explicit: exp };
		}
	}
	return { exposure: serverExposure };
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isOverrideOnlyEntry(value: Record<string, unknown>): boolean {
	return value.command === undefined && value.url === undefined && value.type === undefined && Object.keys(value).every((k) => OVERRIDE_ONLY_KEYS.has(k));
}

function parseToolExposureMap(raw: unknown): Record<string, McpExposureMode> {
	if (!isRecord(raw)) return {}; const out: Record<string, McpExposureMode> = {}; for (const [k, v] of Object.entries(raw)) {
		if (v === "codemode" || v === "codemode-deferred" || v === "deferred" || v === "direct" || v === "hidden") {
			out[k] = normalizeMcpExposure(v);
		}
	}
	return out;
}

function describeEndpoint(raw: Record<string, unknown>): { transport: "stdio" | "http"; endpoint: string } {
	if (typeof raw.url === "string" && raw.url.trim()) {
		return { transport: "http", endpoint: raw.url.trim() };
	}
	const cmd = typeof raw.command === "string" ? raw.command.trim() : ""; const args = Array.isArray(raw.args) ? raw.args.filter((a): a is string => typeof a === "string") : []; return { transport: "stdio", endpoint: [cmd, ...args].filter(Boolean).join(" ") || "(stdio)" };
}

export function readMcpConfigServers(options: McpPathsOptions): ParsedMcpServerEntry[] {
	const servers = new Map<string, ParsedMcpServerEntry>();

	const applyFile = (filePath: string, scope: "global" | "project") => {
		if (!existsSync(filePath)) return; const { data: root } = readJsonWithFormat(filePath); const map = root.mcpServers; if (!isRecord(map)) return;

		for (const [name, rawVal] of Object.entries(map)) {
			if (!isRecord(rawVal)) continue;

			if (scope === "project" && isOverrideOnlyEntry(rawVal)) {
				const base = servers.get(name); if (!base) continue; const nextEnabled = typeof rawVal.enabled === "boolean" ? rawVal.enabled : base.enabled; const nextExposure = rawVal.exposure !== undefined ? normalizeMcpExposure(rawVal.exposure, base.exposure) : base.exposure; const nextToolExposure = rawVal.toolExposure !== undefined ? { ...base.toolExposure, ...parseToolExposureMap(rawVal.toolExposure) } : base.toolExposure; servers.set(name, { ...base, overridePath: filePath, enabled: nextEnabled, exposure: nextExposure, toolExposure: nextToolExposure }); continue;
			}

			const { transport, endpoint } = describeEndpoint(rawVal); servers.set(name, {
				name,
				transport,
				endpoint,
				description: typeof rawVal.description === "string" ? rawVal.description.trim() : "",
				scope,
				sourcePath: filePath,
				enabled: rawVal.enabled !== false,
				exposure: normalizeMcpExposure(rawVal.exposure),
				toolExposure: parseToolExposureMap(rawVal.toolExposure),
			});
		}
	};

	applyFile(getMcpConfigPath("global", options), "global"); applyFile(getMcpConfigPath("project", options), "project");

	return Array.from(servers.values());
}

function editMcpConfigFile(filePath: string, mutate: (servers: Record<string, unknown>, root: Record<string, unknown>) => boolean): boolean {
	const { data: root, indent, eol } = readJsonWithFormat(filePath); const servers = isRecord(root.mcpServers) ? { ...root.mcpServers } : {}; const changed = mutate(servers, root); if (!changed) return false; return writeJsonAtomic(filePath, { ...root, mcpServers: servers }, { indent, eol });
}

export function writeMcpServerPatch(
	serverName: string,
	patch: { enabled?: boolean; exposure?: McpExposureMode },
	scope: SkillConfigScope,
	options: McpPathsOptions,
): boolean {
	const targetPath = getMcpConfigPath(scope, options); return editMcpConfigFile(targetPath, (servers) => {
		const existing = servers[serverName]; let entry: Record<string, unknown>; if (isRecord(existing)) {
			entry = { ...existing };
		} else if (scope === "project") {
			entry = {};
		} else {
			return false;
		}
		const keepDefaults = isOverrideOnlyEntry(entry);

		if (patch.enabled !== undefined) {
			if (patch.enabled && !keepDefaults) delete entry.enabled; else entry.enabled = patch.enabled;
		}
		if (patch.exposure !== undefined) {
			if (patch.exposure === "codemode" && !keepDefaults) delete entry.exposure; else entry.exposure = patch.exposure;
		}

		if (keepDefaults && Object.keys(entry).length === 0) {
			delete servers[serverName];
		} else {
			servers[serverName] = entry;
		}
		return true;
	});
}

export function writeMcpToolExposureBatch(
	serverName: string,
	updates: Iterable<readonly [string, McpExposureMode | undefined]>,
	scope: SkillConfigScope,
	options: McpPathsOptions,
): boolean {
	const targetPath = getMcpConfigPath(scope, options); return editMcpConfigFile(targetPath, (servers) => {
		const existing = servers[serverName]; let entry: Record<string, unknown>; if (isRecord(existing)) {
			entry = { ...existing };
		} else if (scope === "project") {
			entry = {};
		} else {
			return false;
		}
		const keepDefaults = isOverrideOnlyEntry(entry); const toolExp: Record<string, unknown> = isRecord(entry.toolExposure) ? { ...entry.toolExposure } : {};

		for (const [toolName, nextExp] of updates) {
			if (nextExp === undefined) {
				delete toolExp[toolName];
			} else {
				toolExp[toolName] = nextExp;
			}
		}

		if (Object.keys(toolExp).length === 0) {
			delete entry.toolExposure;
		} else {
			entry.toolExposure = toolExp;
		}

		if (keepDefaults && Object.keys(entry).length === 0) {
			delete servers[serverName];
		} else {
			servers[serverName] = entry;
		}
		return true;
	});
}
