import { existsSync, readFileSync } from "node:fs";
import { basename, join } from "node:path";
import {
	DefaultPackageManager,
	type ExtensionAPI,
	type ExtensionContext,
	getAgentDir,
	loadSkills,
	SettingsManager,
} from "@earendil-works/pi-coding-agent";
import { resolveSkillGroups } from "./skill-groups.ts";
import {
	cycleSkillState,
	formatSkillStateLabel,
	readSupiSkillStates,
	resolveEffectiveSkillState,
	writeSupiSkillState,
	writeSupiSkillStatesBatch,
} from "./supi-skills-store.ts";
import type {
	ManagedPlugin,
	ManagedSkill,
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
	return {
		type: "local",
		name: basename(raw.replace(/\/+$/, "")) || raw,
	};
}

function resolvePackageMetadata(
	source: string,
	agentDir: string,
	installedPath?: string,
): { version: string; description: string } {
	const parsed = parsePackageSource(source);
	const candidates: string[] = [];
	if (installedPath) candidates.push(join(installedPath, "package.json"));
	if (parsed.type === "npm") {
		candidates.push(join(agentDir, "npm", "node_modules", parsed.name, "package.json"));
	}
	if (parsed.type === "local") {
		candidates.push(join(source, "package.json"));
	}

	for (const pkgPath of candidates) {
		if (!existsSync(pkgPath)) continue;
		try {
			const pkg = JSON.parse(readFileSync(pkgPath, "utf8")) as {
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

export interface ExtensionsPersistPatch {
	disabledSkills: string[];
	disabledPlugins: string[];
	skillScope: SkillConfigScope;
	skillSort: SkillSortMode;
}

export class ExtensionsManager {
	private skills: ManagedSkill[] = [];
	private plugins: ManagedPlugin[] = [];
	private disabledSkills: Set<string>;
	private disabledPlugins: Set<string>;
	private skillScope: SkillConfigScope;
	private skillSort: SkillSortMode;
	private customSkillGroups: Record<string, string>;
	private lastCwd: string = process.cwd();
	private lastAgentDir: string = getAgentDir();
	private globalSkillStates = new Map<string, SkillInvocationState>();
	private projectSkillStates = new Map<string, SkillInvocationState>();
	private pendingChanges = 0;
	private baselineTools: string[] | null = null;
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
		this.skillScope = config.skillScope ?? "project";
		this.skillSort = config.skillSort ?? "group";
		this.customSkillGroups = { ...(config.skillGroups ?? {}) };
		this.onPersist = onPersist;
	}

	getSkills(): ManagedSkill[] {
		return this.skills;
	}

	getPlugins(): ManagedPlugin[] {
		return this.plugins;
	}

	getSkillScope(): SkillConfigScope {
		return this.skillScope;
	}

	getSkillSort(): SkillSortMode {
		return this.skillSort;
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
		return {
			enabledSkills,
			modelDisabledSkills,
			totalSkills: this.skills.length,
			enabledPlugins,
			totalPlugins: this.plugins.length,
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
	 */
	async refresh(ctx: ExtensionContext): Promise<void> {
		const agentDir = getAgentDir();
		const cwd = ctx.cwd;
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
			const approxChars =
				(tool.description?.length ?? 0) + JSON.stringify(tool.parameters ?? {}).length;
			bucket.tokens += Math.max(80, Math.round(approxChars / 4));
			toolsByKey.set(key, bucket);
		}

		// 2. Discover configured packages & resolved skill paths via DefaultPackageManager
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
				const isSelf =
					parsed.name === "lazypi" ||
					entry.source.includes("lazypi") ||
					entry.source.includes("pi-frontend");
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
			for (const res of resolved.skills) {
				const loaded = loadSkills({
					cwd,
					agentDir,
					skillPaths: [res.path],
					includeDefaults: false,
				});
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

		this.applyPluginToolFilters();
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

		try {
			this.pi.setActiveTools(nextTools);
		} catch {
			// ignore if tool list cannot be mutated before session init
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

	private persist(): void {
		this.onPersist({
			disabledSkills: Array.from(this.disabledSkills),
			disabledPlugins: Array.from(this.disabledPlugins),
			skillScope: this.skillScope,
			skillSort: this.skillSort,
		});
	}
}
