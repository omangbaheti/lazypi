import { homedir } from "node:os"; import { join } from "node:path"; import { readJsonFile, writeJsonAtomic } from "./fs-utils.ts"; import type { PersistedLazyPiConfig } from "./types.ts";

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

const freshDefaults = (): PersistedLazyPiConfig => ({ ...DEFAULT_LAZYPI_CONFIG, disabledSkills: [], disabledPlugins: [] }); const strings = (value: unknown): string[] => (Array.isArray(value) ? value.filter((v): v is string => typeof v === "string") : []); const ratio = (value: unknown, min: number, max: number): number | undefined =>
	typeof value === "number" && Number.isFinite(value) ? Math.max(min, Math.min(max, value)) : undefined;

export function loadLazyPiConfig(configPath = resolveConfigPath()): PersistedLazyPiConfig {
	const raw = readJsonFile<Partial<PersistedLazyPiConfig> | null>(configPath, null); if (!raw || typeof raw !== "object" || Array.isArray(raw)) return freshDefaults(); const collapsed = Array.isArray(raw.collapsedSkillGroups)
		? raw.collapsedSkillGroups.filter((v): v is string => typeof v === "string" && v.trim().length > 0)
		: undefined;
	const groups =
		raw.skillGroups && typeof raw.skillGroups === "object" && !Array.isArray(raw.skillGroups)
			? Object.fromEntries(Object.entries(raw.skillGroups).filter((e): e is [string, string] => typeof e[1] === "string" && e[1].trim().length > 0))
			: undefined;
	return {
		version: 1,
		autoOpen: typeof raw.autoOpen === "boolean" ? raw.autoOpen : true,
		zenMode: typeof raw.zenMode === "boolean" ? raw.zenMode : false,
		extensionsCollapsed: typeof raw.extensionsCollapsed === "boolean" ? raw.extensionsCollapsed : false,
		extensionsTab: ["plugins", "skills", "mcp"].includes(raw.extensionsTab ?? "") ? raw.extensionsTab! : "skills",
		skillScope: raw.skillScope === "global" || raw.skillScope === "project" ? raw.skillScope : "project",
		mcpScope: raw.mcpScope === "global" || raw.mcpScope === "project" ? raw.mcpScope : "global",
		autoRecallThread: typeof raw.autoRecallThread === "boolean" ? raw.autoRecallThread : undefined,
		skillSort: raw.skillSort === "alpha" || raw.skillSort === "group" ? raw.skillSort : "group",
		collapsedSkillGroups: collapsed,
		skillGroups: groups,
		sidebarWidthRatio: ratio(raw.sidebarWidthRatio, 0.18, 0.62),
		threadsWidthRatio: ratio(raw.threadsWidthRatio, 0.14, 0.38),
		diffFilesWidthRatio: ratio(raw.diffFilesWidthRatio, 0.18, 0.65),
		disabledSkills: strings(raw.disabledSkills),
		disabledPlugins: strings(raw.disabledPlugins),
		disabledMcpServers: strings(raw.disabledMcpServers),
		disabledMcpTools: strings(raw.disabledMcpTools),
	};
}

export function saveLazyPiConfig(config: PersistedLazyPiConfig, configPath = resolveConfigPath()): boolean {
	return writeJsonAtomic(configPath, config);
}
