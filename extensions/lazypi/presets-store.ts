import { existsSync, mkdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { resolveAgentDir } from "./persistence.ts";
import { stripSkillFrontmatter } from "./skill-tags.ts";
import { normalizeLineEndings, stripUtf8Bom } from "./terminal.ts";
import type {
	ManagedMcpServer,
	ManagedSkill,
	PresetConfigScope,
	PresetModelOption,
	PresetSkillState,
	PresetThinkingLevel,
	SubagentPreset,
} from "./types.ts";

export const ALL_THINKING_LEVELS: readonly PresetThinkingLevel[] = [
	"off",
	"minimal",
	"low",
	"medium",
	"high",
	"xhigh",
	"max",
] as const;

export const PRESET_NAME_RE = /^[a-z0-9][a-z0-9_-]{0,39}$/;
export const PRESET_CONTEXT_MARKER = "[LazyPi Subagent Presets Referenced]";

export function cyclePresetSkillState(state: PresetSkillState): PresetSkillState {
	if (state === "off") return "visible";
	if (state === "visible") return "on";
	return "off";
}

export function formatPresetSkillStateLabel(state: PresetSkillState): string {
	if (state === "on") return "On (injected)";
	if (state === "visible") return "Visible";
	return "Off";
}

interface PersistedPresetsFile {
	version: 1;
	presets: Array<{
		name: string;
		model: string;
		thinking: PresetThinkingLevel;
		skills: string[];
		visibleSkills?: string[];
		tools: string[];
		mcpServers: string[];
		systemPrompt?: string;
		updatedAt?: number;
	}>;
}

export function isPresetThinkingLevel(raw: unknown): raw is PresetThinkingLevel {
	return typeof raw === "string" && (ALL_THINKING_LEVELS as readonly string[]).includes(raw);
}

export function normalizePresetThinkingLevel(
	raw: unknown,
	fallback: PresetThinkingLevel = "medium",
): PresetThinkingLevel {
	if (typeof raw === "string") {
		const lower = raw.trim().toLowerCase();
		if (isPresetThinkingLevel(lower)) return lower;
	}
	return fallback;
}

/**
 * Inspect a Pi Model (or test mock) and return its supported thinking levels.
 * Returns all 7 levels when capabilities are unspecified/offline.
 */
export function extractModelSupportedThinkingLevels(model: {
	reasoning?: boolean;
	thinkingLevelMap?: Record<string, string | null | undefined>;
	supportedThinkingLevels?: readonly PresetThinkingLevel[];
} | null | undefined): PresetThinkingLevel[] {
	if (!model) return [...ALL_THINKING_LEVELS];
	if (Array.isArray(model.supportedThinkingLevels) && model.supportedThinkingLevels.length > 0) {
		const valid = model.supportedThinkingLevels.filter((lvl) => isPresetThinkingLevel(lvl));
		if (valid.length > 0) return valid;
	}
	if (model.reasoning === false) {
		return ["off"];
	}
	// Matches @earendil-works/pi-ai getSupportedThinkingLevels():
	// thinkingLevelMap is sparse — standard levels (off..high) are supported unless explicitly
	// disabled with null, while extended levels (xhigh, max) are opt-in when present.
	if (model.reasoning === true || (model.thinkingLevelMap && typeof model.thinkingLevelMap === "object")) {
		const supported = ALL_THINKING_LEVELS.filter((lvl) => {
			const mapped = model.thinkingLevelMap?.[lvl];
			if (mapped === null) return false;
			if (lvl === "xhigh" || lvl === "max") return mapped !== undefined && mapped !== "";
			return true;
		});
		if (supported.length > 0) return supported;
	}
	return [...ALL_THINKING_LEVELS];
}

/**
 * Clamp a thinking level to a model's supported thinking levels.
 * Walks downward to the nearest supported tier; falls back to the lowest supported tier.
 */
export function clampThinkingLevel(
	level: PresetThinkingLevel,
	supported?: readonly PresetThinkingLevel[],
): PresetThinkingLevel {
	if (!supported || supported.length === 0) return level;
	if (supported.includes(level)) return level;
	const targetIdx = ALL_THINKING_LEVELS.indexOf(level);
	for (let i = targetIdx - 1; i >= 0; i--) {
		const candidate = ALL_THINKING_LEVELS[i]!;
		if (supported.includes(candidate)) return candidate;
	}
	for (let i = targetIdx + 1; i < ALL_THINKING_LEVELS.length; i++) {
		const candidate = ALL_THINKING_LEVELS[i]!;
		if (supported.includes(candidate)) return candidate;
	}
	return supported[0]!;
}

/** Build a PresetModelOption from a Pi ModelRegistry entry. */
export function toPresetModelOption(model: {
	provider: string;
	id: string;
	name?: string;
	reasoning?: boolean;
	thinkingLevelMap?: Record<string, string | null | undefined>;
	supportedThinkingLevels?: readonly PresetThinkingLevel[];
}): PresetModelOption {
	return {
		provider: model.provider,
		id: model.id,
		fullId: `${model.provider}/${model.id}`,
		name: model.name,
		reasoning: model.reasoning,
		supportedThinkingLevels: extractModelSupportedThinkingLevels(model),
	};
}

export function normalizePresetSlug(raw: string): string {
	return raw.trim().toLowerCase();
}

export function validatePresetName(
	rawName: string,
	existingNames: readonly string[],
	originalName?: string,
): { ok: true; name: string } | { ok: false; error: string } {
	const trimmed = rawName.trim();
	if (!trimmed) {
		return { ok: false, error: "Name is required (e.g. reviewer, fast-scout)" };
	}
	const slug = trimmed.toLowerCase();
	if (trimmed !== slug) {
		return {
			ok: false,
			error: "Use lowercase letters, digits, '-' or '_' only (no uppercase)",
		};
	}
	if (!PRESET_NAME_RE.test(slug)) {
		return {
			ok: false,
			error: "Name must start with a-z/0-9 and use only a-z, 0-9, '-', '_' (max 40 chars)",
		};
	}
	const origLower = originalName?.trim().toLowerCase();
	for (const existing of existingNames) {
		const exLower = existing.trim().toLowerCase();
		if (exLower === slug && exLower !== origLower) {
			return { ok: false, error: `Preset "@${slug}" already exists` };
		}
	}
	return { ok: true, name: slug };
}

function sanitizeSystemPrompt(raw: unknown): string | undefined {
	if (typeof raw !== "string") return undefined;
	const normalized = normalizeLineEndings(raw);
	return normalized.trim().length > 0 ? normalized : undefined;
}

function sanitizeStringList(raw: unknown): string[] {
	if (!Array.isArray(raw)) return [];
	const seen = new Set<string>();
	const out: string[] = [];
	for (const item of raw) {
		if (typeof item !== "string") continue;
		const clean = item.trim();
		if (!clean || seen.has(clean)) continue;
		seen.add(clean);
		out.push(clean);
	}
	return out;
}

function sanitizeVisibleSkills(raw: unknown, injectedSkills: readonly string[]): string[] | undefined {
	const injected = new Set(injectedSkills);
	const cleaned = sanitizeStringList(raw).filter((name) => !injected.has(name));
	return cleaned.length > 0 ? cleaned : undefined;
}

export function resolveGlobalPresetsPath(agentDir = resolveAgentDir()): string {
	return join(agentDir, "lazypi-presets.json");
}

export function resolveProjectPresetsPath(cwd: string): string {
	return join(cwd, ".pi", "lazypi", "presets.json");
}

export function loadPresetsFile(
	filePath: string,
	scope: PresetConfigScope,
): SubagentPreset[] {
	if (!existsSync(filePath)) return [];
	try {
		const raw = JSON.parse(stripUtf8Bom(readFileSync(filePath, "utf8"))) as Partial<PersistedPresetsFile>;
		if (!raw || !Array.isArray(raw.presets)) return [];
		const seen = new Set<string>();
		const out: SubagentPreset[] = [];
		for (const entry of raw.presets) {
			if (!entry || typeof entry !== "object") continue;
			const rawName = typeof entry.name === "string" ? entry.name.trim().toLowerCase() : "";
			if (!rawName || !PRESET_NAME_RE.test(rawName) || seen.has(rawName)) continue;
			seen.add(rawName);
			const skills = sanitizeStringList(entry.skills);
			const visibleSkills = sanitizeVisibleSkills(entry.visibleSkills, skills);
			out.push({
				name: rawName,
				model: typeof entry.model === "string" ? entry.model.trim() : "",
				thinking: normalizePresetThinkingLevel(entry.thinking, "medium"),
				skills,
				...(visibleSkills ? { visibleSkills } : {}),
				tools: sanitizeStringList(entry.tools),
				mcpServers: sanitizeStringList(entry.mcpServers),
				systemPrompt: sanitizeSystemPrompt(entry.systemPrompt),
				scope,
				updatedAt: typeof entry.updatedAt === "number" ? entry.updatedAt : undefined,
			});
		}
		out.sort((a, b) => a.name.localeCompare(b.name));
		return out;
	} catch {
		return [];
	}
}

export function savePresetsFileAtomic(
	filePath: string,
	presets: readonly SubagentPreset[],
): boolean {
	const dir = dirname(filePath);
	const tmpPath = `${filePath}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
	try {
		mkdirSync(dir, { recursive: true });
		const payload: PersistedPresetsFile = {
			version: 1,
			presets: [...presets]
				.sort((a, b) => a.name.localeCompare(b.name))
				.map((p) => {
					const skills = sanitizeStringList(p.skills);
					const visibleSkills = sanitizeVisibleSkills(p.visibleSkills, skills);
					return {
						name: p.name,
						model: p.model.trim(),
						thinking: normalizePresetThinkingLevel(p.thinking, "medium"),
						skills,
						...(visibleSkills ? { visibleSkills } : {}),
						tools: sanitizeStringList(p.tools),
						mcpServers: sanitizeStringList(p.mcpServers),
						...(sanitizeSystemPrompt(p.systemPrompt) ? { systemPrompt: sanitizeSystemPrompt(p.systemPrompt) } : {}),
						updatedAt: p.updatedAt ?? Date.now(),
					};
				}),
		};
		writeFileSync(tmpPath, `${JSON.stringify(payload, null, 2)}\n`, "utf8");
		renameSync(tmpPath, filePath);
		return true;
	} catch {
		try {
			if (existsSync(tmpPath)) unlinkSync(tmpPath);
		} catch {
			// ignore cleanup failure
		}
		return false;
	}
}

export interface SubagentPresetStoreOptions {
	cwd?: string;
	agentDir?: string;
	defaultScope?: PresetConfigScope;
	/** Skip eager disk reads in constructor; loads lazily on first reload/access. */
	lazy?: boolean;
}

/**
 * Self-contained store for LazyPi subagent presets.
 * Loads global (~/.pi/agent/lazypi-presets.json) and project (.pi/lazypi/presets.json)
 * presets, with project presets overriding global presets of the same name.
 */
export class SubagentPresetStore {
	private cwd: string;
	private readonly agentDir?: string;
	private readonly defaultScope: PresetConfigScope;
	private globalPresets: SubagentPreset[] = [];
	private projectPresets: SubagentPreset[] = [];
	private mergedPresets: SubagentPreset[] = [];
	private loaded = false;
	private lastGlobalSig = "";
	private lastProjectSig = "";

	constructor(options: SubagentPresetStoreOptions = {}) {
		this.cwd = options.cwd ?? "";
		this.agentDir = options.agentDir;
		this.defaultScope = options.defaultScope ?? "project";
		if (!options.lazy) {
			this.reload();
		}
	}

	private fileSig(filePath: string | undefined): string {
		if (!filePath) return "none";
		try {
			const st = statSync(filePath);
			return `${filePath}:${st.mtimeMs}:${st.size}`;
		} catch {
			return `${filePath}:missing`;
		}
	}

	setCwd(cwd: string): void {
		if (cwd === this.cwd && this.loaded) return;
		this.cwd = cwd;
		this.reload();
	}

	getScopePaths(): { globalPath: string; projectPath?: string } {
		return {
			globalPath: resolveGlobalPresetsPath(this.agentDir),
			projectPath: this.cwd ? resolveProjectPresetsPath(this.cwd) : undefined,
		};
	}

	reload(nextCwd?: string): SubagentPreset[] {
		if (nextCwd !== undefined) {
			this.cwd = nextCwd;
		}
		const { globalPath, projectPath } = this.getScopePaths();
		const gSig = this.fileSig(globalPath);
		const pSig = this.fileSig(projectPath);
		if (this.loaded && gSig === this.lastGlobalSig && pSig === this.lastProjectSig) {
			return this.mergedPresets;
		}
		this.lastGlobalSig = gSig;
		this.lastProjectSig = pSig;
		this.loaded = true;
		this.globalPresets = loadPresetsFile(globalPath, "global");
		this.projectPresets = projectPath ? loadPresetsFile(projectPath, "project") : [];

		const byName = new Map<string, SubagentPreset>();
		for (const p of this.globalPresets) {
			byName.set(p.name, p);
		}
		for (const p of this.projectPresets) {
			byName.set(p.name, p);
		}
		this.mergedPresets = Array.from(byName.values()).sort((a, b) =>
			a.name.localeCompare(b.name),
		);
		return this.mergedPresets;
	}

	getAll(): readonly SubagentPreset[] {
		if (!this.loaded) this.reload();
		return this.mergedPresets;
	}

	getByName(name: string): SubagentPreset | undefined {
		if (!this.loaded) this.reload();
		const clean = name.trim().toLowerCase();
		if (!clean) return undefined;
		return this.mergedPresets.find((p) => p.name === clean);
	}

	savePreset(
		input: Omit<SubagentPreset, "updatedAt"> & { updatedAt?: number },
		options?: { originalName?: string; originalScope?: PresetConfigScope; scope?: PresetConfigScope },
	): { ok: true; preset: SubagentPreset } | { ok: false; error: string } {
		const requestedScope = options?.scope ?? input.scope ?? this.defaultScope;
		const targetScope: PresetConfigScope =
			requestedScope === "project" && !this.cwd ? "global" : requestedScope;

		const origName = options?.originalName?.trim().toLowerCase();
		const origScope = options?.originalScope ?? targetScope;

		// Validate name against all presets in the target scope (and overall so @name stays unambiguous)
		const targetList = targetScope === "project" ? this.projectPresets : this.globalPresets;
		const existingNames = targetList.map((p) => p.name);
		const nameCheck = validatePresetName(
			input.name,
			existingNames,
			origScope === targetScope ? origName : undefined,
		);
		if (!nameCheck.ok) {
			return nameCheck;
		}

		const cleanSkills = sanitizeStringList(input.skills);
		const cleanVisibleSkills = sanitizeVisibleSkills(input.visibleSkills, cleanSkills);
		const nextPreset: SubagentPreset = {
			name: nameCheck.name,
			model: (input.model ?? "").trim(),
			thinking: normalizePresetThinkingLevel(input.thinking, "medium"),
			skills: cleanSkills,
			...(cleanVisibleSkills ? { visibleSkills: cleanVisibleSkills } : {}),
			tools: sanitizeStringList(input.tools),
			mcpServers: sanitizeStringList(input.mcpServers),
			systemPrompt: sanitizeSystemPrompt(input.systemPrompt),
			scope: targetScope,
			updatedAt: input.updatedAt ?? Date.now(),
		};

		const paths = this.getScopePaths();
		const targetPath = targetScope === "project" ? paths.projectPath! : paths.globalPath;
		const nextTargetList = targetList.filter(
			(p) => p.name !== nextPreset.name && !(origScope === targetScope && origName && p.name === origName),
		);
		nextTargetList.push(nextPreset);

		if (!savePresetsFileAtomic(targetPath, nextTargetList)) {
			return { ok: false, error: `Failed to write presets file: ${targetPath}` };
		}

		// If moving a preset across scopes, remove the old copy from the original scope
		if (origName && origScope !== targetScope) {
			const prevPath = origScope === "project" ? paths.projectPath : paths.globalPath;
			const prevList = origScope === "project" ? this.projectPresets : this.globalPresets;
			if (prevPath && prevList.some((p) => p.name === origName)) {
				savePresetsFileAtomic(
					prevPath,
					prevList.filter((p) => p.name !== origName),
				);
			}
		}

		this.lastGlobalSig = "";
		this.lastProjectSig = "";
		this.reload();
		return { ok: true, preset: this.getByName(nextPreset.name) ?? nextPreset };
	}

	deletePreset(name: string, scope?: PresetConfigScope): boolean {
		if (!this.loaded) this.reload();
		const clean = name.trim().toLowerCase();
		if (!clean) return false;
		const existing = this.getByName(clean);
		const targetScope = scope ?? existing?.scope ?? this.defaultScope;
		const paths = this.getScopePaths();
		const targetPath = targetScope === "project" ? paths.projectPath : paths.globalPath;
		if (!targetPath) return false;
		const list = targetScope === "project" ? this.projectPresets : this.globalPresets;
		const filtered = list.filter((p) => p.name !== clean);
		if (filtered.length === list.length) return false;
		const ok = savePresetsFileAtomic(targetPath, filtered);
		if (ok) {
			this.lastGlobalSig = "";
			this.lastProjectSig = "";
			this.reload();
		}
		return ok;
	}
}

// Matches @<slug> at start or after whitespace/opening punctuation,
// ending at EOF, whitespace, closing punctuation, or sentence-ending period (NOT .ext or /path).
const PRESET_MENTION_RE =
	/(?:^|[\s(\[\"'\`])@([a-z0-9][a-z0-9_-]{0,39})(?=$|[\s,;:!?)\]\"'\`]|\.(?=$|\s|[,;:!?)\]\"'\`]))/gi;

/**
 * Extract saved subagent presets referenced via `@<preset-name>` in a user prompt.
 * Never matches emails (`user@name.com`), file paths (`@extensions/foo.ts`),
 * filenames with extensions (`@README.md`), or unknown tokens.
 */
export function extractReferencedPresets(
	text: string,
	presets: readonly SubagentPreset[],
): SubagentPreset[] {
	if (!text || presets.length === 0) return [];
	const byName = new Map<string, SubagentPreset>();
	for (const p of presets) {
		byName.set(p.name.toLowerCase(), p);
	}
	const matched: SubagentPreset[] = [];
	const seen = new Set<string>();
	PRESET_MENTION_RE.lastIndex = 0;
	let m: RegExpExecArray | null;
	while ((m = PRESET_MENTION_RE.exec(text)) !== null) {
		const slug = (m[1] ?? "").toLowerCase();
		if (!slug || seen.has(slug)) continue;
		const preset = byName.get(slug);
		if (preset) {
			seen.add(slug);
			matched.push(preset);
		}
	}
	return matched;
}

/**
 * Format a concise, structured specification block describing referenced subagent presets
 * so the coordinator agent immediately knows how to launch them via `subagent`.
 */
export type PresetSkillSource = Pick<ManagedSkill, "name" | "description" | "filePath"> & {
	content?: string;
};

export function formatPresetContextBlock(
	presets: readonly SubagentPreset[],
	mcpServers?: readonly ManagedMcpServer[],
	availableSkills?: readonly PresetSkillSource[],
): string {
	if (presets.length === 0) return "";
	const mcpByName = new Map<string, ManagedMcpServer>();
	if (mcpServers) {
		for (const s of mcpServers) {
			mcpByName.set(s.name, s);
		}
	}
	const skillByName = new Map<string, PresetSkillSource>();
	if (availableSkills) {
		for (const s of availableSkills) {
			skillByName.set(s.name.toLowerCase(), s);
		}
	}

	const lines: string[] = [
		PRESET_CONTEXT_MARKER,
		"The user referenced these configured subagent preset(s) via @<name>. When delegating to a referenced preset with the `subagent` tool, apply its settings:",
	];

	for (const p of presets) {
		const parts: string[] = [
			`model=${p.model || "inherit"}`,
			`thinking=${p.thinking}`,
		];
		if (p.skills.length > 0) {
			parts.push(`skills="${p.skills.join(", ")}"`);
		}
		const visibleSkills = p.visibleSkills ?? [];
		if (visibleSkills.length > 0) {
			parts.push(`visibleSkills="${visibleSkills.join(", ")}"`);
		}
		// Collect explicit tools + corresponding MCP server tools if any
		const mcpToolNames: string[] = [];
		const mcpNotes: string[] = [];
		for (const serverName of p.mcpServers) {
			const server = mcpByName.get(serverName);
			if (server && server.tools.length > 0) {
				const fullNames = server.tools.map((t) => t.fullName);
				mcpToolNames.push(...fullNames);
				mcpNotes.push(`${serverName} (${fullNames.join(", ")})`);
			} else {
				mcpNotes.push(serverName);
			}
		}
		if (p.tools.length > 0) {
			const combinedTools = Array.from(new Set([...p.tools, ...mcpToolNames]));
			parts.push(`tools="${combinedTools.join(", ")}"`);
		} else if (mcpToolNames.length > 0) {
			parts.push(`tools="unrestricted (+ mcp: ${mcpToolNames.join(", ")})"`);
		}
		if (mcpNotes.length > 0) {
			parts.push(`mcpServers=[${mcpNotes.join("; ")}]`);
		}
		lines.push(`- @${p.name}: ${parts.join(" | ")}`);
		const sysPrompt = sanitizeSystemPrompt(p.systemPrompt);
		if (sysPrompt) {
			lines.push(`  systemPrompt:`);
			for (const pline of sysPrompt.split("\n")) {
				lines.push(`    ${pline}`);
			}
		}
		if (visibleSkills.length > 0 && skillByName.size > 0) {
			lines.push(`  visibleSkills (available to read on demand):`);
			for (const name of visibleSkills) {
				const info = skillByName.get(name.toLowerCase());
				const desc = info?.description?.replace(/\s+/g, " ").trim();
				const loc = info?.filePath ? ` (${info.filePath})` : "";
				lines.push(`    - ${name}${desc ? `: ${desc}` : ""}${loc}`);
			}
		}
		if (p.skills.length > 0 && skillByName.size > 0) {
			const injectedBlocks: string[] = [];
			for (const name of p.skills) {
				const info = skillByName.get(name.toLowerCase());
				if (!info) continue;
				let rawBody: string | undefined = info.content;
				if (rawBody === undefined && info.filePath && existsSync(info.filePath)) {
					try {
						rawBody = readFileSync(info.filePath, "utf8");
					} catch {
						rawBody = undefined;
					}
				}
				if (!rawBody) continue;
				const body = stripSkillFrontmatter(rawBody).trim();
				if (!body) continue;
				const locAttr = info.filePath ? ` location="${info.filePath}"` : "";
				injectedBlocks.push(`<skill name="${info.name}"${locAttr}>\n${body}\n</skill>`);
			}
			if (injectedBlocks.length > 0) {
				lines.push(`  injectedSkills:`);
				for (const blk of injectedBlocks) {
					for (const bline of blk.split("\n")) {
						lines.push(`    ${bline}`);
					}
				}
			}
		}
	}

	return lines.join("\n");
}

/**
 * Append a preset context block to a prompt string when `@<preset-name>` mentions are present
 * (used for steering/follow-up messages that bypass `before_agent_start`).
 */
export function appendPresetContextToPrompt(
	prompt: string,
	presets: readonly SubagentPreset[],
	mcpServers?: readonly ManagedMcpServer[],
	availableSkills?: readonly PresetSkillSource[],
): { prompt: string; matched: SubagentPreset[] } {
	if (!prompt || prompt.includes(PRESET_CONTEXT_MARKER)) {
		return { prompt, matched: [] };
	}
	const matched = extractReferencedPresets(prompt, presets);
	if (matched.length === 0) {
		return { prompt, matched: [] };
	}
	const block = formatPresetContextBlock(matched, mcpServers, availableSkills);
	return {
		prompt: `${prompt}\n\n${block}`,
		matched,
	};
}
