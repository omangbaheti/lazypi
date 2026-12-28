import { closeSync, existsSync, mkdirSync, openSync, readFileSync, readSync, renameSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import {
	DefaultPackageManager,
	type ExtensionAPI,
	type ExtensionContext,
	getAgentDir,
	loadSkills,
	SettingsManager,
} from "@earendil-works/pi-coding-agent";
import {
	cycleMcpExposure,
	cycleMcpToolExposureOverride,
	isMcpResourceToolName,
	normalizeMcpExposure,
	normalizeMcpNamespace,
	parseMcpToolFullName,
	readMcpConfigServers,
	resolveMcpToolExposure,
	writeMcpServerPatch,
	writeMcpToolExposureBatch,
} from "./mcp-store.ts";
import { resolveSkillGroups } from "./skill-groups.ts";
import { normalizeWslPath, stripUtf8Bom } from "./terminal.ts";
import {
	cycleSkillState,
	formatSkillStateLabel,
	readSupiSkillStates,
	resolveEffectiveSkillState,
	writeSupiSkillState,
	writeSupiSkillStatesBatch,
} from "./supi-skills-store.ts";
import type {
	ManagedMcpServer,
	ManagedMcpTool,
	ManagedPlugin,
	ManagedSkill,
	McpExposureMode,
	PersistedLazyPiConfig,
	SkillConfigScope,
	SkillInvocationState,
	SkillSortMode,
} from "./types.ts";

function parsePackageSource(raw: string): {
	name: string;
	type: ManagedPlugin["type"];
	version?: string;
} {
	if (raw.startsWith("npm:")) {
		const rest = raw.slice(4);
		const atIdx = rest.lastIndexOf("@");
		return {
			type: "npm",
			name: atIdx > 0 ? rest.slice(0, atIdx) : rest,
			version: atIdx > 0 ? rest.slice(atIdx + 1) : undefined,
		};
	}
	if (raw.startsWith("git:") || /^(https?|ssh|git):\/\//.test(raw)) {
		let url = raw.startsWith("git:") ? raw.slice(4) : raw;
		const atIdx = url.lastIndexOf("@");
		const ver = atIdx > 0 ? url.slice(atIdx + 1) : undefined;
		if (ver) url = url.slice(0, atIdx);
		const name =
			url
				.split("/")
				.pop()
				?.replace(/\.git$/, "") ?? url;
		return { type: "git", name, version: ver };
	}
	const normLocal = normalizeWslPath(raw).replace(/[\\/]+$/, "");
	return {
		type: "local",
		name: basename(normLocal) || raw,
	};
}

function resolvePackageMetadata(
	source: string,
	agentDir: string,
	installedPath?: string,
): { version: string; description: string } {
	const parsed = parsePackageSource(source);
	const candidates: string[] = [];
	if (installedPath) candidates.push(join(normalizeWslPath(installedPath), "package.json"));
	if (parsed.type === "npm") {
		candidates.push(join(agentDir, "npm", "node_modules", parsed.name, "package.json"));
	}
	if (parsed.type === "local") {
		candidates.push(join(normalizeWslPath(source), "package.json"));
	}

	for (const pkgPath of candidates) {
		if (!existsSync(pkgPath)) continue;
		try {
			const pkg = JSON.parse(stripUtf8Bom(readFileSync(pkgPath, "utf8"))) as {
				version?: string;
				description?: string;
			};
			return {
				version: pkg.version ?? parsed.version ?? "local",
				description: pkg.description ?? "",
			};
		} catch {
			// continue
		}
	}
	return { version: parsed.version ?? "installed", description: "" };
}

function normalizePluginMatchKey(raw: string): string {
	const parsed = parsePackageSource(raw);
	return parsed.name.toLowerCase();
}

interface CachedSkillFrontmatter {
	mtimeMs: number;
	size: number;
	skills: Array<{
		name: string;
		description: string;
		filePath: string;
		disableModelInvocation: boolean;
	}>;
}

interface DiskSkillsIndexFile {
	version: 1;
	entries: Record<string, CachedSkillFrontmatter>;
}

const skillFileCache = new Map<string, CachedSkillFrontmatter>();
const loadedSkillIndexDirs = new Set<string>();
const toolTokenEstimateCache = new WeakMap<object, number>();
const SKILLS_INDEX_VERSION = 1;

function resolveSkillsIndexPath(agentDir: string): string {
	return join(agentDir, ".lazy-cache", "lazypi-skills-index-v1.json");
}

function ensureSkillsIndexLoaded(agentDir: string): void {
	if (!agentDir || loadedSkillIndexDirs.has(agentDir)) return;
	loadedSkillIndexDirs.add(agentDir);
	const indexPath = resolveSkillsIndexPath(agentDir);
	if (!existsSync(indexPath)) return;
	try {
		const raw = JSON.parse(stripUtf8Bom(readFileSync(indexPath, "utf8"))) as Partial<DiskSkillsIndexFile>;
		if (raw?.version !== SKILLS_INDEX_VERSION || !raw.entries || typeof raw.entries !== "object") {
			return;
		}
		for (const [k, v] of Object.entries(raw.entries)) {
			if (
				!v ||
				typeof v.mtimeMs !== "number" ||
				typeof v.size !== "number" ||
				!Array.isArray(v.skills)
			) {
				continue;
			}
			if (!skillFileCache.has(k)) skillFileCache.set(k, v);
		}
	} catch {
		// ignore corrupt cache
	}
}

function persistSkillsIndex(agentDir: string): void {
	if (!agentDir) return;
	const indexPath = resolveSkillsIndexPath(agentDir);
	const entries: Record<string, CachedSkillFrontmatter> = {};
	for (const [k, v] of skillFileCache.entries()) {
		entries[k] = v;
	}
	try {
		mkdirSync(dirname(indexPath), { recursive: true });
		const tmpPath = `${indexPath}.${process.pid}.${Date.now()}.tmp`;
		writeFileSync(
			tmpPath,
			JSON.stringify({ version: SKILLS_INDEX_VERSION, entries } satisfies DiskSkillsIndexFile),
			"utf8",
		);
		renameSync(tmpPath, indexPath);
	} catch {
		// ignore write errors
	}
}

function parseSimpleYamlScalar(raw: string): string | null {
	const trimmed = raw.trim();
	if (!trimmed) return "";
	if (trimmed === "|" || trimmed === ">" || trimmed === "|-" || trimmed === ">-") return null;
	if (
		(trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2) ||
		(trimmed.startsWith("'") && trimmed.endsWith("'") && trimmed.length >= 2)
	) {
		const quote = trimmed[0]!;
		const inner = trimmed.slice(1, -1);
		if (quote === "'") return inner.replace(/''/g, "'");
		try {
			return JSON.parse(trimmed) as string;
		} catch {
			return inner;
		}
	}
	return trimmed;
}

function tryReadSkillFrontmatterFast(
	filePath: string,
): { name: string; description: string; filePath: string; disableModelInvocation: boolean } | null {
	try {
		const fd = openSync(filePath, "r");
		let head = "";
		try {
			const buf = Buffer.allocUnsafe(4096);
			const n = readSync(fd, buf, 0, buf.length, 0);
			head = stripUtf8Bom(buf.subarray(0, n).toString("utf8"));
		} finally {
			closeSync(fd);
		}
		const normalized = head.replace(/\r\n?/g, "\n");
		if (!normalized.startsWith("---\n")) return null;
		const endIdx = normalized.indexOf("\n---", 4);
		if (endIdx < 0) return null;
		const fmLines = normalized.slice(4, endIdx).split("\n");

		let name = "";
		let description = "";
		let disableModelInvocation = false;
		let currentKey = "";
		let blockScalarMode: "fold" | "literal" | null = null;
		let blockLines: string[] = [];

		const flushBlockScalar = () => {
			if (!blockScalarMode || !currentKey) {
				blockScalarMode = null;
				blockLines = [];
				return;
			}
			const joined =
				blockScalarMode === "fold"
					? blockLines.map((l) => l.trim()).filter(Boolean).join(" ").trim()
					: blockLines.map((l) => l.trimEnd()).join("\n").trim();
			if (currentKey === "name") name = joined;
			else if (currentKey === "description") description = joined;
			blockScalarMode = null;
			blockLines = [];
		};

		for (let i = 0; i < fmLines.length; i++) {
			const line = fmLines[i]!;
			if (!line.trim()) {
				if (blockScalarMode === "literal") blockLines.push("");
				continue;
			}
			if (/^[ \t]/.test(line)) {
				if (blockScalarMode) {
					blockLines.push(line);
					continue;
				}
				if (currentKey === "name" || currentKey === "description") {
					// Plain folded continuation line (e.g. `description:\n  text...`)
					blockScalarMode = "fold";
					blockLines.push(line);
				}
				continue;
			}
			flushBlockScalar();
			if (line.trimStart().startsWith("#")) continue;
			const colon = line.indexOf(":");
			if (colon <= 0) {
				currentKey = "";
				continue;
			}
			const key = line.slice(0, colon).trim();
			currentKey = key;
			const valRaw = line.slice(colon + 1);
			const valTrim = valRaw.trim();
			if (key === "name" || key === "description") {
				if (valTrim === ">" || valTrim === ">-" || valTrim === ">+") {
					blockScalarMode = "fold";
					blockLines = [];
				} else if (valTrim === "|" || valTrim === "|-" || valTrim === "|+") {
					blockScalarMode = "literal";
					blockLines = [];
				} else if (valTrim === "") {
					// May be followed by indented continuation lines
					blockScalarMode = "fold";
					blockLines = [];
				} else {
					const parsed = parseSimpleYamlScalar(valRaw);
					if (parsed === null) return null;
					if (key === "name") name = parsed.trim();
					else description = parsed.trim();
				}
			} else if (key === "disable-model-invocation" || key === "disableModelInvocation") {
				const parsed = parseSimpleYamlScalar(valRaw);
				if (parsed === null) return null;
				disableModelInvocation = parsed.toLowerCase() === "true";
			}
		}
		flushBlockScalar();
		if (!name) return null;
		return {
			name,
			description: description || "Pi skill",
			filePath,
			disableModelInvocation,
		};
	} catch {
		return null;
	}
}

function loadSkillFileCached(
	filePath: string,
	cwd: string,
	agentDir: string,
): { skills: CachedSkillFrontmatter["skills"]; cacheHit: boolean } {
	let st: ReturnType<typeof statSync>;
	try {
		st = statSync(filePath);
	} catch {
		return { skills: [], cacheHit: true };
	}
	if (!st.isFile()) {
		const loaded = loadSkills({ cwd, agentDir, skillPaths: [filePath], includeDefaults: false });
		return {
			skills: loaded.skills.map((s) => ({
				name: s.name,
				description: s.description || "Pi skill",
				filePath: s.filePath,
				disableModelInvocation: Boolean(s.disableModelInvocation),
			})),
			cacheHit: true,
		};
	}
	const cached = skillFileCache.get(filePath);
	if (cached && cached.mtimeMs === st.mtimeMs && cached.size === st.size) {
		return { skills: cached.skills, cacheHit: true };
	}

	const fast = tryReadSkillFrontmatterFast(filePath);
	let parsedSkills: CachedSkillFrontmatter["skills"];
	if (fast) {
		parsedSkills = [fast];
	} else {
		const loaded = loadSkills({ cwd, agentDir, skillPaths: [filePath], includeDefaults: false });
		parsedSkills = loaded.skills.map((s) => ({
			name: s.name,
			description: s.description || "Pi skill",
			filePath: s.filePath,
			disableModelInvocation: Boolean(s.disableModelInvocation),
		}));
	}
	skillFileCache.set(filePath, {
		mtimeMs: st.mtimeMs,
		size: st.size,
		skills: parsedSkills,
	});
	return { skills: parsedSkills, cacheHit: false };
}

function estimateToolTokens(tool: { description?: string; parameters?: unknown }): number {
	const cached = toolTokenEstimateCache.get(tool);
	if (cached !== undefined) return cached;
	const approxChars =
		(tool.description?.length ?? 0) + JSON.stringify(tool.parameters ?? {}).length;
	const tokens = Math.max(80, Math.round(approxChars / 4));
	toolTokenEstimateCache.set(tool, tokens);
	return tokens;
}

export interface ExtensionsPersistPatch {
	disabledSkills: string[];
	disabledPlugins: string[];
	disabledMcpServers: string[];
	disabledMcpTools: string[];
	skillScope: SkillConfigScope;
	skillSort: SkillSortMode;
	mcpScope: SkillConfigScope;
}

export class ExtensionsManager {
	private skills: ManagedSkill[] = [];
	private plugins: ManagedPlugin[] = [];
	private mcpServers: ManagedMcpServer[] = [];
	private disabledSkills: Set<string>;
	private disabledPlugins: Set<string>;
	private disabledMcpServers: Set<string>;
	private disabledMcpTools: Set<string>;
	private skillScope: SkillConfigScope;
	private skillSort: SkillSortMode;
	private mcpScope: SkillConfigScope;
	private customSkillGroups: Record<string, string>;
	private lastCwd: string = process.cwd();
	private lastAgentDir: string = getAgentDir();
	private globalSkillStates = new Map<string, SkillInvocationState>();
	private projectSkillStates = new Map<string, SkillInvocationState>();
	private pendingChanges = 0;
	private baselineTools: string[] | null = null;
	private inFlightRefresh: { key: string; promise: Promise<void> } | null = null;
	private readonly pi: ExtensionAPI;
	private readonly onPersist: (patch: ExtensionsPersistPatch) => void;

	constructor(
		pi: ExtensionAPI,
		config: PersistedLazyPiConfig,
		onPersist: (patch: ExtensionsPersistPatch) => void,
	) {
		this.pi = pi;
		this.disabledSkills = new Set(config.disabledSkills);
		this.disabledPlugins = new Set(config.disabledPlugins);
		this.disabledMcpServers = new Set(config.disabledMcpServers ?? []);
		this.disabledMcpTools = new Set(config.disabledMcpTools ?? []);
		this.skillScope = config.skillScope ?? "project";
		this.skillSort = config.skillSort ?? "group";
		this.mcpScope = config.mcpScope ?? "global";
		this.customSkillGroups = { ...(config.skillGroups ?? {}) };
		this.onPersist = onPersist;
	}

	getSkills(): ManagedSkill[] {
		return this.skills;
	}

	getPlugins(): ManagedPlugin[] {
		return this.plugins;
	}

	getMcpServers(): ManagedMcpServer[] {
		return this.mcpServers;
	}

	getSkillScope(): SkillConfigScope {
		return this.skillScope;
	}

	getSkillSort(): SkillSortMode {
		return this.skillSort;
	}

	getMcpScope(): SkillConfigScope {
		return this.mcpScope;
	}

	setSkillScope(scope: SkillConfigScope): void {
		if (this.skillScope === scope) return;
		this.skillScope = scope;
		this.reapplySkillStates();
		this.persist();
	}

	setSkillSort(sort: SkillSortMode): void {
		if (this.skillSort === sort) return;
		this.skillSort = sort;
		this.sortSkillsInPlace();
		this.persist();
	}

	setMcpScope(scope: SkillConfigScope): void {
		if (this.mcpScope === scope) return;
		this.mcpScope = scope;
		this.persist();
	}

	getDisabledSkillNames(): ReadonlySet<string> {
		const out = new Set<string>();
		for (const s of this.skills) {
			if (s.state === "disabled") out.add(s.name);
		}
		for (const legacy of this.disabledSkills) out.add(legacy);
		return out;
	}

	getDisabledPluginIds(): ReadonlySet<string> {
		return this.disabledPlugins;
	}

	getPendingChangeCount(): number {
		return this.pendingChanges;
	}

	clearPendingChanges(): void {
		this.pendingChanges = 0;
	}

	getCounts(): {
		enabledSkills: number;
		modelDisabledSkills: number;
		totalSkills: number;
		enabledPlugins: number;
		totalPlugins: number;
		enabledMcpServers: number;
		totalMcpServers: number;
		enabledMcpTools: number;
		totalMcpTools: number;
	} {
		let enabledSkills = 0;
		let modelDisabledSkills = 0;
		for (const s of this.skills) {
			if (s.state === "enabled") enabledSkills++;
			else if (s.state === "model-disabled") modelDisabledSkills++;
		}
		let enabledPlugins = 0;
		for (const p of this.plugins) {
			if (p.enabled) enabledPlugins++;
		}
		let enabledMcpServers = 0;
		let enabledMcpTools = 0;
		let totalMcpTools = 0;
		for (const srv of this.mcpServers) {
			if (srv.enabled) enabledMcpServers++;
			for (const t of srv.tools) {
				totalMcpTools++;
				if (srv.enabled && t.enabled) enabledMcpTools++;
			}
		}
		return {
			enabledSkills,
			modelDisabledSkills,
			totalSkills: this.skills.length,
			enabledPlugins,
			totalPlugins: this.plugins.length,
			enabledMcpServers,
			totalMcpServers: this.mcpServers.length,
			enabledMcpTools,
			totalMcpTools,
		};
	}

	/**
	 * Applies live SuPi-compatible skill states to Pi's `before_agent_start` systemPromptOptions.skills:
	 * - "disabled"       -> excluded completely from prompt
	 * - "model-disabled" -> disableModelInvocation = true (manual /skill:name only)
	 * - "enabled"        -> disableModelInvocation = false (model auto-invocation enabled)
	 */
	applyPromptSkillStates<
		T extends { name: string; disableModelInvocation?: boolean },
	>(skills: readonly T[], cwd = this.lastCwd): T[] {
		const globalStates = readSupiSkillStates("global", {
			cwd,
			agentDir: this.lastAgentDir,
		});
		const projectStates = readSupiSkillStates("project", {
			cwd,
			agentDir: this.lastAgentDir,
		});
		const result: T[] = [];
		for (const skill of skills) {
			const resolved = resolveEffectiveSkillState({
				name: skill.name,
				sourceDefaultDisabled: Boolean(skill.disableModelInvocation),
				targetScope: "project",
				globalStates,
				projectStates,
				legacyDisabled: this.disabledSkills,
			});
			if (resolved.state === "disabled") continue;
			result.push({
				...skill,
				disableModelInvocation: resolved.state === "model-disabled",
			});
		}
		return result;
	}

	/**
	 * Discovers all skills and plugins using Pi's DefaultPackageManager + SettingsManager + loadSkills,
	 * loads SuPi v2 global & project skill settings, and resolves extensible color-coded skill groups.
	 * Deduplicates concurrent in-flight refreshes for the same (cwd, agentDir).
	 */
	async refresh(ctx: ExtensionContext): Promise<void> {
		const agentDir = getAgentDir();
		const cwd = ctx.cwd;
		const key = `${cwd}\0${agentDir}`;
		if (this.inFlightRefresh && this.inFlightRefresh.key === key) {
			return this.inFlightRefresh.promise;
		}
		const promise = this.runRefresh(cwd, agentDir).finally(() => {
			if (this.inFlightRefresh?.promise === promise) {
				this.inFlightRefresh = null;
			}
		});
		this.inFlightRefresh = { key, promise };
		return promise;
	}

	private async runRefresh(cwd: string, agentDir: string): Promise<void> {
		this.lastCwd = cwd;
		this.lastAgentDir = agentDir;

		this.globalSkillStates = readSupiSkillStates("global", { cwd, agentDir });
		this.projectSkillStates = readSupiSkillStates("project", { cwd, agentDir });

		const rawSkills = new Map<
			string,
			{
				name: string;
				description: string;
				scope: ManagedSkill["scope"];
				source: string;
				filePath: string;
				sourceDefaultDisabled: boolean;
				loadedByPi: boolean;
				canPersistToSettings: boolean;
			}
		>();
		const pluginsMap = new Map<string, ManagedPlugin>();

		// 1. Discover tools per package/extension source from Pi runtime
		const toolsByKey = new Map<string, { names: string[]; tokens: number }>();
		const allTools = this.pi.getAllTools();
		for (const tool of allTools) {
			const src = tool.sourceInfo?.source ?? "";
			if (!src) continue;
			const key = normalizePluginMatchKey(src);
			const bucket = toolsByKey.get(key) ?? { names: [], tokens: 0 };
			bucket.names.push(tool.name);
			bucket.tokens += estimateToolTokens(tool);
			toolsByKey.set(key, bucket);
		}

		// 2. Discover configured packages & resolved skill paths via DefaultPackageManager
		ensureSkillsIndexLoaded(agentDir);
		let skillsIndexDirty = false;
		try {
			const settingsManager = SettingsManager.create(cwd, agentDir);
			const pkgManager = new DefaultPackageManager({
				cwd,
				agentDir,
				settingsManager,
				commandOutput: "capture",
			});

			const configured = pkgManager.listConfiguredPackages();
			for (const entry of configured) {
				const parsed = parsePackageSource(entry.source);
				const meta = resolvePackageMetadata(entry.source, agentDir, entry.installedPath);
				const key = normalizePluginMatchKey(entry.source);
				const toolBucket = toolsByKey.get(key);
				const lowerName = parsed.name.toLowerCase();
				const lowerSource = entry.source.toLowerCase();
				const isSelf =
					lowerName === "lazypi" ||
					lowerSource.includes("lazypi") ||
					lowerSource.includes("pi-frontend");
				const id = entry.source;
				const enabled = isSelf
					? true
					: !this.disabledPlugins.has(id) && !this.disabledPlugins.has(parsed.name);

				pluginsMap.set(id, {
					id,
					name: parsed.name,
					type: parsed.type,
					version: meta.version,
					scope: entry.scope,
					description:
						meta.description || `Pi ${parsed.type} package (${entry.scope} scope)`,
					tools: toolBucket?.names ?? [],
					estimatedTokens: toolBucket?.tokens ?? 0,
					enabled,
					isSelf,
					requiresReloadForUi: (toolBucket?.names.length ?? 0) === 0,
				});
			}

			const resolved = await pkgManager.resolve(async () => "skip");
			let batchStart = Date.now();
			for (const res of resolved.skills) {
				const loaded = loadSkillFileCached(res.path, cwd, agentDir);
				if (!loaded.cacheHit) {
					skillsIndexDirty = true;
					if (Date.now() - batchStart >= 12) {
						await new Promise<void>((r) => setImmediate(r));
						batchStart = Date.now();
					}
				}
				for (const skill of loaded.skills) {
					if (rawSkills.has(skill.name)) continue;
					const scope: ManagedSkill["scope"] =
						res.metadata.origin === "package"
							? "package"
							: res.metadata.scope === "project"
								? "project"
								: "global";
					rawSkills.set(skill.name, {
						name: skill.name,
						description: skill.description || "Pi skill",
						scope,
						source: res.metadata.source,
						filePath: skill.filePath,
						sourceDefaultDisabled: Boolean(skill.disableModelInvocation),
						loadedByPi: res.enabled,
						canPersistToSettings: true,
					});
				}
			}
			if (skillsIndexDirty) {
				persistSkillsIndex(agentDir);
			}
		} catch {
			// Fallback gracefully if settings/package manager throws
		}

		// 3. Also load default skills (e.g. ~/.agents/skills, ~/.pi/agent/skills, .pi/skills)
		try {
			const defaultLoaded = loadSkills({
				cwd,
				agentDir,
				skillPaths: [],
				includeDefaults: true,
			});
			for (const skill of defaultLoaded.skills) {
				if (rawSkills.has(skill.name)) continue;
				const scope: ManagedSkill["scope"] =
					skill.sourceInfo.scope === "project" ? "project" : "global";
				rawSkills.set(skill.name, {
					name: skill.name,
					description: skill.description || "Pi skill",
					scope,
					source: skill.sourceInfo.source,
					filePath: skill.filePath,
					sourceDefaultDisabled: Boolean(skill.disableModelInvocation),
					loadedByPi: true,
					canPersistToSettings: true,
				});
			}
		} catch {
			// ignore
		}

		// 4. Merge any runtime /skill:* commands registered by extensions
		for (const cmd of this.pi.getCommands()) {
			const clean = cmd.name.replace(/^\//, "");
			if (!clean.startsWith("skill:")) continue;
			const skillName = clean.slice("skill:".length);
			if (rawSkills.has(skillName)) continue;
			rawSkills.set(skillName, {
				name: skillName,
				description: cmd.description ?? "Runtime Pi skill",
				scope: "runtime",
				source: cmd.sourceInfo?.source ?? "runtime",
				filePath: cmd.sourceInfo?.path ?? "",
				sourceDefaultDisabled: false,
				loadedByPi: true,
				canPersistToSettings: false,
			});
		}

		// 5. Resolve extensible color-coded groups across all discovered skills
		const candidates = Array.from(rawSkills.values());
		const groupMap = resolveSkillGroups(candidates, {
			cwd,
			customGroups: this.customSkillGroups,
		});

		this.skills = candidates.map((item) => {
			const grp = groupMap.get(item.name) ?? { group: "local", color: "\x1b[36m" };
			const effective = resolveEffectiveSkillState({
				name: item.name,
				sourceDefaultDisabled: item.sourceDefaultDisabled,
				targetScope: this.skillScope,
				globalStates: this.globalSkillStates,
				projectStates: this.projectSkillStates,
				legacyDisabled: this.disabledSkills,
			});
			const finalState: SkillInvocationState = !item.loadedByPi
				? "disabled"
				: effective.state;
			return {
				name: item.name,
				description: item.description,
				scope: item.scope,
				source: item.source,
				filePath: item.filePath,
				group: grp.group,
				groupColor: grp.color,
				state: finalState,
				stateSource: effective.stateSource,
				sourceDefaultDisabled: item.sourceDefaultDisabled,
				globalState: effective.globalState,
				projectState: effective.projectState,
				enabled: finalState !== "disabled",
				canPersistToSettings: item.canPersistToSettings,
			};
		});

		this.sortSkillsInPlace();
		this.plugins = Array.from(pluginsMap.values()).sort((a, b) =>
			a.name.localeCompare(b.name),
		);
		this.mcpServers = this.discoverMcpServers(cwd, agentDir, allTools);

		this.applyPluginToolFilters();
	}

	private discoverMcpServers(
		cwd: string,
		agentDir: string,
		allTools: ReturnType<ExtensionAPI["getAllTools"]>,
	): ManagedMcpServer[] {
		const activeSet = new Set(this.pi.getActiveTools());
		const serverMap = new Map<
			string,
			{
				server: ManagedMcpServer;
				toolExposure: Record<string, McpExposureMode>;
			}
		>();
		const nameByNamespace = new Map<string, string>();

		// 1. Configured MCP servers from ~/.pi/agent/mcp.json & <cwd>/.pi/mcp.json
		for (const cfg of readMcpConfigServers({ cwd, agentDir })) {
			const ns = normalizeMcpNamespace(cfg.name);
			nameByNamespace.set(ns, cfg.name);
			serverMap.set(cfg.name, {
				server: {
					name: cfg.name,
					transport: cfg.transport,
					endpoint: cfg.endpoint,
					description: cfg.description,
					scope: cfg.scope,
					sourcePath: cfg.sourcePath,
					overridePath: cfg.overridePath,
					enabled: cfg.enabled,
					exposure: cfg.exposure,
					connected: false,
					tools: [],
					estimatedTokens: 0,
				},
				toolExposure: cfg.toolExposure,
			});
		}

		// 2. Extension-registered MCP servers via pi.getMcpServers()
		try {
			const registered =
				(this.pi as unknown as {
					getMcpServers?: () => Array<{
						name: string;
						config?: {
							url?: string;
							command?: string;
							args?: string[];
							description?: string;
							enabled?: boolean;
							exposure?: string;
							toolExposure?: Record<string, string>;
						};
					}>;
				}).getMcpServers?.() ?? [];
			for (const reg of registered) {
				if (!reg?.name || serverMap.has(reg.name)) continue;
				const cfg = reg.config ?? {};
				const transport: ManagedMcpServer["transport"] = cfg.url ? "http" : "stdio";
				const endpoint = cfg.url
					? cfg.url
					: [cfg.command ?? "", ...(cfg.args ?? [])].filter(Boolean).join(" ") || "(extension)";
				const ns = normalizeMcpNamespace(reg.name);
				nameByNamespace.set(ns, reg.name);
				const toolExp: Record<string, McpExposureMode> = {};
				if (cfg.toolExposure && typeof cfg.toolExposure === "object") {
					for (const [k, v] of Object.entries(cfg.toolExposure)) {
						toolExp[k] = normalizeMcpExposure(v);
					}
				}
				const enabled =
					cfg.enabled !== false && !this.disabledMcpServers.has(reg.name);
				serverMap.set(reg.name, {
					server: {
						name: reg.name,
						transport,
						endpoint,
						description: cfg.description ?? "Registered by Pi extension",
						scope: "extension",
						enabled,
						exposure: normalizeMcpExposure(cfg.exposure),
						connected: false,
						tools: [],
						estimatedTokens: 0,
					},
					toolExposure: toolExp,
				});
			}
		} catch {
			// ignore if host doesn't expose getMcpServers
		}

		// 3. Attach live runtime MCP tools from pi.getAllTools()
		const seenToolsByServer = new Map<string, Set<string>>();
		for (const tool of allTools) {
			const parsed = parseMcpToolFullName(tool.name);
			let serverName: string | undefined;
			let shortName: string | undefined;

			if (parsed) {
				serverName = nameByNamespace.get(parsed.namespace) ?? parsed.namespace;
				shortName = parsed.toolName;
				if (!serverMap.has(serverName)) {
					nameByNamespace.set(parsed.namespace, serverName);
					serverMap.set(serverName, {
						server: {
							name: serverName,
							transport: "runtime",
							endpoint: tool.sourceInfo?.source ?? "runtime MCP",
							description: "Runtime MCP server",
							scope: "runtime",
							enabled: !this.disabledMcpServers.has(serverName),
							exposure: normalizeMcpExposure(tool.exposure),
							connected: true,
							tools: [],
							estimatedTokens: 0,
						},
						toolExposure: {},
					});
				}
			} else if (isMcpResourceToolName(tool.name)) {
				serverName = "mcp-resources";
				shortName = tool.name;
				if (!serverMap.has(serverName)) {
					serverMap.set(serverName, {
						server: {
							name: serverName,
							transport: "runtime",
							endpoint: "Pi built-in MCP resource tools",
							description: "MCP resources listing & reading tools",
							scope: "runtime",
							enabled: !this.disabledMcpServers.has(serverName),
							exposure: normalizeMcpExposure(tool.exposure),
							connected: true,
							tools: [],
							estimatedTokens: 0,
						},
						toolExposure: {},
					});
				}
			}

			if (!serverName || !shortName) continue;
			const entry = serverMap.get(serverName)!;
			entry.server.connected = true;

			const resolved = resolveMcpToolExposure(
				shortName,
				entry.server.exposure,
				entry.toolExposure,
			);
			const runtimeExp = normalizeMcpExposure(tool.exposure, resolved.exposure);
			const effectiveExp = resolved.explicit ?? runtimeExp;
			const isDisabled =
				effectiveExp === "hidden" || this.disabledMcpTools.has(tool.name);
			const approxChars =
				(tool.description?.length ?? 0) + JSON.stringify(tool.parameters ?? {}).length;
			const tokens = Math.max(60, Math.round(approxChars / 4));
			const annotations = (tool as { annotations?: { readOnlyHint?: boolean; destructiveHint?: boolean } }).annotations;

			const rec: ManagedMcpTool = {
				name: shortName,
				fullName: tool.name,
				serverName,
				description: tool.description || "MCP tool",
				enabled: !isDisabled,
				exposure: isDisabled ? "hidden" : effectiveExp,
				explicitExposure: resolved.explicit,
				active: activeSet.has(tool.name),
				estimatedTokens: tokens,
				readOnly: annotations?.readOnlyHint,
				destructive: annotations?.destructiveHint,
			};
			entry.server.tools.push(rec);
			entry.server.estimatedTokens += tokens;

			let seen = seenToolsByServer.get(serverName);
			if (!seen) {
				seen = new Set<string>();
				seenToolsByServer.set(serverName, seen);
			}
			seen.add(shortName);
		}

		// 4. Include configured toolExposure overrides even when the server is currently disconnected/disabled
		for (const [serverName, entry] of serverMap) {
			const seen = seenToolsByServer.get(serverName);
			const ns = normalizeMcpNamespace(serverName);
			for (const [toolPattern, exp] of Object.entries(entry.toolExposure)) {
				if (seen?.has(toolPattern)) continue;
				const fullName = `mcp__${ns}__${toolPattern.replace(/[^a-zA-Z0-9_*]/g, "_")}`;
				entry.server.tools.push({
					name: toolPattern,
					fullName,
					serverName,
					description: "Configured toolExposure override (connect server to load schema)",
					enabled: exp !== "hidden",
					exposure: exp,
					explicitExposure: exp,
					active: false,
					estimatedTokens: 0,
				});
			}
			entry.server.tools.sort((a, b) => a.name.localeCompare(b.name));
		}

		return Array.from(serverMap.values())
			.map((v) => v.server)
			.sort((a, b) => a.name.localeCompare(b.name));
	}

	private reapplySkillStates(): void {
		for (const s of this.skills) {
			const effective = resolveEffectiveSkillState({
				name: s.name,
				sourceDefaultDisabled: s.sourceDefaultDisabled,
				targetScope: this.skillScope,
				globalStates: this.globalSkillStates,
				projectStates: this.projectSkillStates,
				legacyDisabled: this.disabledSkills,
			});
			s.state = effective.state;
			s.stateSource = effective.stateSource;
			s.globalState = effective.globalState;
			s.projectState = effective.projectState;
			s.enabled = effective.state !== "disabled";
		}
	}

	private sortSkillsInPlace(): void {
		if (this.skillSort === "group") {
			this.skills.sort((a, b) => {
				const g = a.group.localeCompare(b.group);
				if (g !== 0) return g;
				return a.name.localeCompare(b.name);
			});
		} else {
			this.skills.sort((a, b) => a.name.localeCompare(b.name));
		}
	}

	/**
	 * Immediately applies disabled plugin tool filters to Pi's active tools list.
	 */
	applyPluginToolFilters(): void {
		const activeNow = this.pi.getActiveTools();
		if (this.baselineTools === null && activeNow.length > 0) {
			this.baselineTools = [...activeNow];
		}
		const base = this.baselineTools ?? activeNow;
		if (base.length === 0) return;

		const blockedTools = new Set<string>();
		for (const plugin of this.plugins) {
			if (!plugin.enabled && !plugin.isSelf) {
				for (const t of plugin.tools) blockedTools.add(t);
			}
		}
		for (const server of this.mcpServers) {
			for (const t of server.tools) {
				if (!server.enabled || !t.enabled || t.exposure === "hidden") {
					blockedTools.add(t.fullName);
				}
			}
		}
		for (const disabledTool of this.disabledMcpTools) {
			blockedTools.add(disabledTool);
		}

		const nextTools = base.filter((t) => !blockedTools.has(t));
		const included = new Set(nextTools);
		for (const plugin of this.plugins) {
			if (plugin.enabled) {
				for (const t of plugin.tools) {
					if (!included.has(t) && !blockedTools.has(t)) {
						included.add(t);
						nextTools.push(t);
					}
				}
			}
		}
		for (const server of this.mcpServers) {
			if (server.enabled) {
				for (const t of server.tools) {
					if (
						t.enabled &&
						t.exposure === "direct" &&
						!included.has(t.fullName) &&
						!blockedTools.has(t.fullName)
					) {
						included.add(t.fullName);
						nextTools.push(t.fullName);
					}
				}
			}
		}

		try {
			this.pi.setActiveTools(nextTools);
		} catch {
			// ignore if tool list cannot be mutated before session init
		}
		const activeAfter = new Set(nextTools);
		for (const server of this.mcpServers) {
			for (const t of server.tools) {
				t.active = activeAfter.has(t.fullName);
			}
		}
	}

	/**
	 * Cycles a skill through all SuPi states in the active scope (`project` or `global`):
	 * Visible -> Model-off -> Disabled -> Visible
	 * Persists immediately to SuPi's `config.json` (`<cwd>/.pi/supi/config.json` or `~/.pi/agent/supi/config.json`).
	 */
	cycleSkill(name: string): {
		ok: boolean;
		enabled: boolean;
		state: SkillInvocationState;
		message: string;
	} {
		const skill = this.skills.find((s) => s.name === name);
		if (!skill) {
			return {
				ok: false,
				enabled: false,
				state: "disabled",
				message: `Skill "${name}" not found`,
			};
		}

		const nextState = cycleSkillState(skill.state);
		const targetMap =
			this.skillScope === "project" ? this.projectSkillStates : this.globalSkillStates;
		targetMap.set(skill.name, nextState);

		if (nextState === "disabled") {
			if (this.skillScope === "global") this.disabledSkills.add(skill.name);
		} else {
			this.disabledSkills.delete(skill.name);
		}

		const saved = writeSupiSkillState(skill.name, nextState, this.skillScope, {
			cwd: this.lastCwd,
			agentDir: this.lastAgentDir,
		});

		this.reapplySkillStates();
		this.pendingChanges++;
		this.persist();

		const scopeTag = this.skillScope === "project" ? "project" : "global";
		const label = formatSkillStateLabel(nextState);
		return {
			ok: true,
			enabled: nextState !== "disabled",
			state: nextState,
			message: `${skill.name} → ${label} (${scopeTag}${saved ? ", saved" : ""})`,
		};
	}

	/** Removes the explicit override for a skill in the active scope (reverts to inherited global/default). */
	unsetSkillOverride(name: string): { ok: boolean; message: string } {
		const skill = this.skills.find((s) => s.name === name);
		if (!skill) return { ok: false, message: `Skill "${name}" not found` };

		const targetMap =
			this.skillScope === "project" ? this.projectSkillStates : this.globalSkillStates;
		targetMap.delete(skill.name);
		if (this.skillScope === "global") this.disabledSkills.delete(skill.name);

		writeSupiSkillState(skill.name, undefined, this.skillScope, {
			cwd: this.lastCwd,
			agentDir: this.lastAgentDir,
		});
		this.reapplySkillStates();
		this.pendingChanges++;
		this.persist();
		return {
			ok: true,
			message: `${skill.name} → inherit (${formatSkillStateLabel(skill.state)} from ${skill.stateSource})`,
		};
	}

	/** Backwards-compatible alias that cycles the skill's SuPi state. */
	toggleSkill(name: string): { ok: boolean; enabled: boolean; message: string } {
		return this.cycleSkill(name);
	}

	togglePlugin(id: string): { ok: boolean; enabled: boolean; message: string } {
		const plugin = this.plugins.find((p) => p.id === id || p.name === id);
		if (!plugin) {
			return { ok: false, enabled: false, message: `Plugin "${id}" not found` };
		}
		if (plugin.isSelf) {
			return {
				ok: false,
				enabled: true,
				message: "lazypi cannot disable itself (press z for Zen mode)",
			};
		}

		plugin.enabled = !plugin.enabled;
		if (plugin.enabled) {
			this.disabledPlugins.delete(plugin.id);
			this.disabledPlugins.delete(plugin.name);
		} else {
			this.disabledPlugins.add(plugin.id);
		}
		this.pendingChanges++;
		this.applyPluginToolFilters();
		this.persist();

		const suffix =
			plugin.tools.length > 0
				? `${plugin.tools.length} tool(s) updated live`
				: "saved (UI-only plugin; run /reload to apply)";
		return {
			ok: true,
			enabled: plugin.enabled,
			message: `${plugin.name} ${plugin.enabled ? "enabled" : "disabled"} — ${suffix}`,
		};
	}

	setAllSkills(enabled: boolean): void {
		const targetState: SkillInvocationState = enabled ? "enabled" : "disabled";
		const targetMap =
			this.skillScope === "project" ? this.projectSkillStates : this.globalSkillStates;
		const updates: Array<readonly [string, SkillInvocationState]> = [];
		for (const s of this.skills) {
			targetMap.set(s.name, targetState);
			if (this.skillScope === "global") {
				if (enabled) this.disabledSkills.delete(s.name);
				else this.disabledSkills.add(s.name);
			}
			updates.push([s.name, targetState]);
		}
		if (updates.length > 0) {
			writeSupiSkillStatesBatch(updates, this.skillScope, {
				cwd: this.lastCwd,
				agentDir: this.lastAgentDir,
			});
		}
		this.reapplySkillStates();
		this.pendingChanges++;
		this.persist();
	}

	setAllPlugins(enabled: boolean): void {
		for (const p of this.plugins) {
			if (p.isSelf) continue;
			p.enabled = enabled;
			if (enabled) {
				this.disabledPlugins.delete(p.id);
				this.disabledPlugins.delete(p.name);
			} else {
				this.disabledPlugins.add(p.id);
			}
		}
		this.pendingChanges++;
		this.applyPluginToolFilters();
		this.persist();
	}

	private resolveMcpWriteScope(server: ManagedMcpServer): SkillConfigScope | undefined {
		if (server.scope === "project") return "project";
		if (server.scope === "global") return this.mcpScope;
		return undefined;
	}

	toggleMcpServer(name: string): { ok: boolean; enabled: boolean; message: string } {
		const server = this.mcpServers.find((s) => s.name === name);
		if (!server) {
			return { ok: false, enabled: false, message: `MCP server "${name}" not found` };
		}

		server.enabled = !server.enabled;
		if (server.enabled) {
			this.disabledMcpServers.delete(server.name);
		} else {
			this.disabledMcpServers.add(server.name);
		}

		const writeScope = this.resolveMcpWriteScope(server);
		const saved = writeScope
			? writeMcpServerPatch(server.name, { enabled: server.enabled }, writeScope, {
					cwd: this.lastCwd,
					agentDir: this.lastAgentDir,
				})
			: false;

		this.pendingChanges++;
		this.applyPluginToolFilters();
		this.persist();

		const suffix = saved
			? `saved (${writeScope} mcp.json · /reload to ${server.enabled ? "connect" : "disconnect"})`
			: "updated live";
		return {
			ok: true,
			enabled: server.enabled,
			message: `MCP ${server.name} ${server.enabled ? "enabled" : "disabled"} — ${suffix}`,
		};
	}

	cycleMcpServerExposure(name: string): {
		ok: boolean;
		exposure: McpExposureMode;
		message: string;
	} {
		const server = this.mcpServers.find((s) => s.name === name);
		if (!server) {
			return { ok: false, exposure: "hidden", message: `MCP server "${name}" not found` };
		}

		const nextExp = cycleMcpExposure(server.exposure);
		server.exposure = nextExp;
		for (const t of server.tools) {
			if (t.explicitExposure === undefined) {
				t.exposure = nextExp;
				t.enabled = nextExp !== "hidden" && !this.disabledMcpTools.has(t.fullName);
			}
		}

		const writeScope = this.resolveMcpWriteScope(server);
		const saved = writeScope
			? writeMcpServerPatch(server.name, { exposure: nextExp }, writeScope, {
					cwd: this.lastCwd,
					agentDir: this.lastAgentDir,
				})
			: false;

		this.pendingChanges++;
		this.applyPluginToolFilters();
		this.persist();

		return {
			ok: true,
			exposure: nextExp,
			message: `MCP ${server.name} exposure → ${nextExp}${saved ? ` (${writeScope} mcp.json)` : ""}`,
		};
	}

	toggleMcpTool(
		serverName: string,
		toolName: string,
	): { ok: boolean; enabled: boolean; message: string } {
		const server = this.mcpServers.find((s) => s.name === serverName);
		const tool = server?.tools.find((t) => t.name === toolName || t.fullName === toolName);
		if (!server || !tool) {
			return { ok: false, enabled: false, message: `MCP tool "${toolName}" not found` };
		}

		const nextEnabled = !tool.enabled;
		let nextOverride: McpExposureMode | undefined;
		if (!nextEnabled) {
			nextOverride = "hidden";
			tool.enabled = false;
			tool.explicitExposure = "hidden";
			tool.exposure = "hidden";
			this.disabledMcpTools.add(tool.fullName);
		} else {
			this.disabledMcpTools.delete(tool.fullName);
			nextOverride = server.exposure === "hidden" ? "direct" : undefined;
			tool.explicitExposure = nextOverride;
			tool.exposure = nextOverride ?? server.exposure;
			tool.enabled = true;
		}

		const writeScope = this.resolveMcpWriteScope(server);
		const saved = writeScope
			? writeMcpToolExposureBatch(server.name, [[tool.name, nextOverride]], writeScope, {
					cwd: this.lastCwd,
					agentDir: this.lastAgentDir,
				})
			: false;

		this.pendingChanges++;
		this.applyPluginToolFilters();
		this.persist();

		return {
			ok: true,
			enabled: tool.enabled,
			message: `${tool.name} ${tool.enabled ? `enabled (${tool.exposure})` : "disabled"}${saved ? ` · ${writeScope} mcp.json` : ""}`,
		};
	}

	cycleMcpToolExposure(
		serverName: string,
		toolName: string,
	): { ok: boolean; exposure: McpExposureMode; message: string } {
		const server = this.mcpServers.find((s) => s.name === serverName);
		const tool = server?.tools.find((t) => t.name === toolName || t.fullName === toolName);
		if (!server || !tool) {
			return { ok: false, exposure: "hidden", message: `MCP tool "${toolName}" not found` };
		}

		const nextOverride = cycleMcpToolExposureOverride(tool.explicitExposure);
		tool.explicitExposure = nextOverride;
		tool.exposure = nextOverride ?? server.exposure;
		tool.enabled = tool.exposure !== "hidden";
		if (tool.enabled) this.disabledMcpTools.delete(tool.fullName);
		else this.disabledMcpTools.add(tool.fullName);

		const writeScope = this.resolveMcpWriteScope(server);
		const saved = writeScope
			? writeMcpToolExposureBatch(server.name, [[tool.name, nextOverride]], writeScope, {
					cwd: this.lastCwd,
					agentDir: this.lastAgentDir,
				})
			: false;

		this.pendingChanges++;
		this.applyPluginToolFilters();
		this.persist();

		const label = nextOverride ?? `inherit (${server.exposure})`;
		return {
			ok: true,
			exposure: tool.exposure,
			message: `${tool.name} → ${label}${saved ? ` · ${writeScope} mcp.json` : ""}`,
		};
	}

	setAllMcpServers(enabled: boolean): void {
		for (const server of this.mcpServers) {
			server.enabled = enabled;
			if (enabled) this.disabledMcpServers.delete(server.name);
			else this.disabledMcpServers.add(server.name);
			const writeScope = this.resolveMcpWriteScope(server);
			if (writeScope) {
				writeMcpServerPatch(server.name, { enabled }, writeScope, {
					cwd: this.lastCwd,
					agentDir: this.lastAgentDir,
				});
			}
		}
		this.pendingChanges++;
		this.applyPluginToolFilters();
		this.persist();
	}

	setAllMcpTools(serverName: string, enabled: boolean): void {
		const server = this.mcpServers.find((s) => s.name === serverName);
		if (!server) return;
		const updates: Array<readonly [string, McpExposureMode | undefined]> = [];
		for (const tool of server.tools) {
			if (!enabled) {
				tool.enabled = false;
				tool.explicitExposure = "hidden";
				tool.exposure = "hidden";
				this.disabledMcpTools.add(tool.fullName);
				updates.push([tool.name, "hidden"]);
			} else {
				this.disabledMcpTools.delete(tool.fullName);
				const nextOverride = server.exposure === "hidden" ? "direct" : undefined;
				tool.explicitExposure = nextOverride;
				tool.exposure = nextOverride ?? server.exposure;
				tool.enabled = true;
				updates.push([tool.name, nextOverride]);
			}
		}
		const writeScope = this.resolveMcpWriteScope(server);
		if (writeScope && updates.length > 0) {
			writeMcpToolExposureBatch(server.name, updates, writeScope, {
				cwd: this.lastCwd,
				agentDir: this.lastAgentDir,
			});
		}
		this.pendingChanges++;
		this.applyPluginToolFilters();
		this.persist();
	}

	private persist(): void {
		this.onPersist({
			disabledSkills: Array.from(this.disabledSkills),
			disabledPlugins: Array.from(this.disabledPlugins),
			disabledMcpServers: Array.from(this.disabledMcpServers),
			disabledMcpTools: Array.from(this.disabledMcpTools),
			skillScope: this.skillScope,
			skillSort: this.skillSort,
			mcpScope: this.mcpScope,
		});
	}
}
