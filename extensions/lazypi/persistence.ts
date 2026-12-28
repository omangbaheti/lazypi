import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { stripUtf8Bom } from "./terminal.ts";
import type { PersistedLazyPiConfig } from "./types.ts";

export const DEFAULT_LAZYPI_CONFIG: PersistedLazyPiConfig = {
	version: 1,
	autoOpen: true,
	zenMode: false,
	extensionsCollapsed: false,
	extensionsTab: "skills",
	disabledSkills: [],
	disabledPlugins: [],
};

export function resolveAgentDir(homeDir = homedir()): string {
	return process.env.PI_CODING_AGENT_DIR || join(homeDir, ".pi", "agent");
}

export function resolveConfigPath(agentDir = resolveAgentDir()): string {
	return join(agentDir, "lazypi.json");
}

export function loadLazyPiConfig(configPath = resolveConfigPath()): PersistedLazyPiConfig {
	if (!existsSync(configPath)) {
		return structuredClone(DEFAULT_LAZYPI_CONFIG);
	}
	try {
		const raw = JSON.parse(stripUtf8Bom(readFileSync(configPath, "utf8"))) as Partial<PersistedLazyPiConfig>;
		return {
			version: 1,
			autoOpen: typeof raw.autoOpen === "boolean" ? raw.autoOpen : DEFAULT_LAZYPI_CONFIG.autoOpen,
			zenMode: typeof raw.zenMode === "boolean" ? raw.zenMode : DEFAULT_LAZYPI_CONFIG.zenMode,
			extensionsCollapsed:
				typeof raw.extensionsCollapsed === "boolean"
					? raw.extensionsCollapsed
					: DEFAULT_LAZYPI_CONFIG.extensionsCollapsed,
			extensionsTab:
				raw.extensionsTab === "plugins" ||
				raw.extensionsTab === "skills" ||
				raw.extensionsTab === "mcp"
					? raw.extensionsTab
					: DEFAULT_LAZYPI_CONFIG.extensionsTab,
			skillScope:
				raw.skillScope === "global" || raw.skillScope === "project"
					? raw.skillScope
					: "project",
			mcpScope:
				raw.mcpScope === "global" || raw.mcpScope === "project"
					? raw.mcpScope
					: "global",
			autoRecallThread:
				typeof raw.autoRecallThread === "boolean" ? raw.autoRecallThread : undefined,
			skillSort:
				raw.skillSort === "alpha" || raw.skillSort === "group"
					? raw.skillSort
					: "group",
			collapsedSkillGroups: Array.isArray(raw.collapsedSkillGroups)
				? raw.collapsedSkillGroups.filter((v): v is string => typeof v === "string" && v.trim().length > 0)
				: undefined,
			skillGroups:
				raw.skillGroups && typeof raw.skillGroups === "object" && !Array.isArray(raw.skillGroups)
					? Object.fromEntries(
							Object.entries(raw.skillGroups).filter(
								(e): e is [string, string] => typeof e[1] === "string" && e[1].trim().length > 0,
							),
						)
					: undefined,
			sidebarWidthRatio:
				typeof raw.sidebarWidthRatio === "number" && Number.isFinite(raw.sidebarWidthRatio)
					? Math.max(0.18, Math.min(0.62, raw.sidebarWidthRatio))
					: undefined,
			threadsWidthRatio:
				typeof raw.threadsWidthRatio === "number" && Number.isFinite(raw.threadsWidthRatio)
					? Math.max(0.14, Math.min(0.38, raw.threadsWidthRatio))
					: undefined,
			diffFilesWidthRatio:
				typeof raw.diffFilesWidthRatio === "number" && Number.isFinite(raw.diffFilesWidthRatio)
					? Math.max(0.18, Math.min(0.65, raw.diffFilesWidthRatio))
					: undefined,
			disabledSkills: Array.isArray(raw.disabledSkills)
				? raw.disabledSkills.filter((v): v is string => typeof v === "string")
				: [],
			disabledPlugins: Array.isArray(raw.disabledPlugins)
				? raw.disabledPlugins.filter((v): v is string => typeof v === "string")
				: [],
			disabledMcpServers: Array.isArray(raw.disabledMcpServers)
				? raw.disabledMcpServers.filter((v): v is string => typeof v === "string")
				: [],
			disabledMcpTools: Array.isArray(raw.disabledMcpTools)
				? raw.disabledMcpTools.filter((v): v is string => typeof v === "string")
				: [],
		};
	} catch {
		return structuredClone(DEFAULT_LAZYPI_CONFIG);
	}
}

export function saveLazyPiConfig(
	config: PersistedLazyPiConfig,
	configPath = resolveConfigPath(),
): boolean {
	try {
		mkdirSync(dirname(configPath), { recursive: true });
		writeFileSync(configPath, `${JSON.stringify(config, null, 2)}\n`, "utf8");
		return true;
	} catch {
		return false;
	}
}
