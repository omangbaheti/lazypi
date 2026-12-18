import type {
	AutocompleteItem,
	AutocompleteProvider,
	AutocompleteSuggestions,
} from "@earendil-works/pi-tui";
import { fuzzyMatch } from "@earendil-works/pi-tui";
import { WorkspaceFileIndex, extractAtTokenBeforeCursor } from "./file-search.ts";
import {
	isExplicitSkillTagQuery,
	mergeAtSuggestions,
	searchSkillTagSuggestions,
	shouldSearchSkillsForAtQuery,
} from "./skill-tags.ts";
import type { Checkpoint, FuzzyCommandSuggestion, ManagedSkill, SubagentPreset } from "./types.ts";

export interface ModelCandidate {
	provider: string;
	id: string;
	name?: string;
}

export interface CommandCandidate {
	name: string;
	description?: string;
	source?: string;
}

export interface FuzzyCommandSource {
	getCommands(): CommandCandidate[];
	getModels(): ModelCandidate[];
	getCheckpoints(): Checkpoint[];
	getPresets?: () => readonly SubagentPreset[];
	getSkills?: () => ManagedSkill[];
	getCwd?: () => string;
}

const BUILTIN_SLASH_COMMANDS: Array<{ name: string; description: string }> = [
	{ name: "model", description: "Switch active model" },
	{ name: "thinking", description: "Set thinking budget (off/minimal/low/medium/high/xhigh)" },
	{ name: "lazypi", description: "Open or control LazyPi TUI" },
	{ name: "lazypi zen", description: "Toggle Zen mode (collapse sidebar to open-tui)" },
	{ name: "lazypi raw", description: "View full untruncated raw transcript" },
	{ name: "lazypi new", description: "Create a fresh parallel Pi thread (optional --worktree [name])" },
	{ name: "lazypi threads", description: "Focus [1] Threads tree (Active & History)" },
	{ name: "lazypi herdr-setup", description: "Hide Herdr sidebar & configure unified LazyPi keybinds" },
	{ name: "lazypi fork", description: "Fork active checkpoint into a parallel Pi session" },
	{ name: "lazypi forks", description: "Open Forks tree tab in [2] Checkpoints" },
	{ name: "lazypi off", description: "Disable LazyPi overlay and show native Pi TUI" },
	{ name: "lazypi on", description: "Re-enable LazyPi overlay" },
	{ name: "lazypi skills", description: "Focus Skills panel" },
	{ name: "lazypi plugins", description: "Focus Plugins panel" },
	{ name: "presets", description: "Configure subagent presets (@name)" },
	{ name: "lazypi presets", description: "Open Subagent Presets configuration modal" },
	{ name: "lazypi mcp", description: "Focus MCP servers & tools panel" },
	{ name: "lazypi reload", description: "Refresh skills, plugins, and checkpoints" },
	{ name: "settings", description: "Open Pi settings" },
	{ name: "reload", description: "Reload extensions, skills, prompts, and MCP servers" },
	{ name: "compact", description: "Compact conversation context" },
	{ name: "new", description: "Start a new session" },
	{ name: "resume", description: "Resume a previous session" },
	{ name: "tree", description: "Open session branch tree" },
	{ name: "fork", description: "Fork conversation from an earlier message" },
	{ name: "clone", description: "Clone current session" },
	{ name: "copy", description: "Copy last assistant response" },
	{ name: "name", description: "Set session title" },
	{ name: "session", description: "Show session info" },
	{ name: "export", description: "Export session to HTML/JSON" },
	{ name: "mcp", description: "Inspect and manage MCP servers" },
	{ name: "hotkeys", description: "Show Pi keyboard shortcuts" },
	{ name: "changelog", description: "Show Pi changelog" },
	{ name: "quit", description: "Exit Pi" },
];

export const THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh"] as const;

const KIND_BIAS: Record<FuzzyCommandSuggestion["kind"], number> = {
	command: -10,
	model: -12,
	skill: -6,
	thinking: -4,
	prompt: -2,
	checkpoint: 0,
	preset: -8,
	dir: -2,
	file: 0,
};

interface IndexedEntry {
	value: string;
	label: string;
	description: string;
	kind: FuzzyCommandSuggestion["kind"];
	/** Pre-lowercased primary short key (e.g. model id or command name) for bonus scoring */
	primaryLower: string;
	/** Pre-lowercased display label */
	labelLower: string;
	/** Pre-lowercased full searchable string */
	searchLower: string;
}

function scoreTokens(tokens: readonly string[], entry: IndexedEntry): number | null {
	let totalScore = 0;
	const { primaryLower, labelLower, searchLower } = entry;

	for (let i = 0; i < tokens.length; i++) {
		const token = tokens[i]!;
		const primaryHit = fuzzyMatch(token, primaryLower);
		const labelHit = fuzzyMatch(token, labelLower);
		// Only match description on contiguous substring (prevents scattered noise like "neo" matching "cha[n]g[e]l[o]g")
		const descSubIdx = searchLower.indexOf(token);

		if (!primaryHit.matches && !labelHit.matches && descSubIdx < 0) {
			return null;
		}

		let best = Number.POSITIVE_INFINITY;
		if (primaryHit.matches) {
			best = Math.min(best, primaryHit.score - 40);
			// Strong bonus for contiguous substring inside primaryKey (e.g. "neo" in "gemini-4-neon")
			const idx = primaryLower.indexOf(token);
			if (idx >= 0) {
				best -= idx === 0 ? 120 : 80;
			}
		}
		if (labelHit.matches) {
			best = Math.min(best, labelHit.score - 20);
			const idx = labelLower.indexOf(token);
			if (idx >= 0) {
				best -= idx === 0 ? 90 : 50;
			}
		}
		if (descSubIdx >= 0) {
			best = Math.min(best, 40 + descSubIdx * 0.1);
		}
		totalScore += best;
	}

	// Slight tie-breaker preference: exact/short commands & direct models rank crisply
	return totalScore + KIND_BIAS[entry.kind] + entry.label.length * 0.05;
}

export class FuzzyCommandEngine {
	private readonly source: FuzzyCommandSource;
	private readonly fileIndex = new WorkspaceFileIndex();

	constructor(source: FuzzyCommandSource) {
		this.source = source;
	}

	invalidateFileIndex(): void {
		this.fileIndex.invalidate();
	}

	private buildEntries(): IndexedEntry[] {
		const entries: IndexedEntry[] = [];
		const seenValues = new Set<string>();

		const push = (
			value: string,
			label: string,
			description: string,
			kind: FuzzyCommandSuggestion["kind"],
			primaryKey: string,
			searchText: string,
		) => {
			if (seenValues.has(value)) return;
			seenValues.add(value);
			entries.push({
				value,
				label,
				description,
				kind,
				primaryLower: primaryKey.toLowerCase(),
				labelLower: label.toLowerCase(),
				searchLower: searchText.toLowerCase(),
			});
		};

		// 1. Built-in commands
		for (const cmd of BUILTIN_SLASH_COMMANDS) {
			push(
				`/${cmd.name}`,
				`/${cmd.name}`,
				cmd.description,
				"command",
				cmd.name,
				`${cmd.name} ${cmd.description}`,
			);
		}

		// 2. Dynamic Pi commands (extensions, prompts, skills)
		for (const cmd of this.source.getCommands()) {
			const cleanName = cmd.name.replace(/^\//, "");
			const isSkill = cleanName.startsWith("skill:");
			const kind: FuzzyCommandSuggestion["kind"] = isSkill
				? "skill"
				: cmd.source === "prompt"
					? "prompt"
					: "command";
			const shortKey = isSkill ? cleanName.slice("skill:".length) : cleanName;
			const cleanDesc = (cmd.description ?? (isSkill ? "skill" : "command"))
				.replace(/\s+/g, " ")
				.trim();
			push(
				`/${cleanName}`,
				`/${cleanName}`,
				cleanDesc,
				kind,
				shortKey,
				`${cleanName} ${shortKey} ${cleanDesc}`,
			);
		}

		// 3. Direct fuzzy /model <id> entries — so typing "/neo" surfaces "/model gemini-4-neon"
		const models = this.source.getModels();
		const idCounts = new Map<string, number>();
		for (const m of models) {
			idCounts.set(m.id, (idCounts.get(m.id) ?? 0) + 1);
		}
		for (const m of models) {
			const ambiguous = (idCounts.get(m.id) ?? 0) > 1;
			const modelArg = ambiguous ? `${m.provider}/${m.id}` : m.id;
			const value = `/model ${modelArg}`;
			const desc = m.name && m.name !== m.id ? `${m.provider} · ${m.name}` : m.provider;
			push(
				value,
				value,
				desc,
				"model",
				m.id,
				`model ${m.id} ${m.name ?? ""} ${m.provider}`,
			);
		}

		// 4. Direct /thinking <level> shortcuts
		for (const level of THINKING_LEVELS) {
			push(
				`/thinking ${level}`,
				`/thinking ${level}`,
				`Set thinking level to ${level}`,
				"thinking",
				`thinking ${level}`,
				`thinking ${level} reasoning`,
			);
		}

		return entries;
	}

	/**
	 * Fuzzy-search slash commands & parameterized shortcuts (models, skills, thinking).
	 * Input `rawInput` starts with `/`, e.g. `/neo` -> `/model gemini-4-neon`.
	 */
	searchSlash(rawInput: string, limit = 10): FuzzyCommandSuggestion[] {
		if (!rawInput.startsWith("/")) return [];
		const cleanQuery = rawInput.slice(1).trim().toLowerCase();
		const entries = this.buildEntries();

		if (!cleanQuery) {
			return entries.slice(0, limit).map((e, i) => ({
				value: e.value,
				label: e.label,
				description: e.description,
				kind: e.kind,
				score: i,
			}));
		}

		const tokens = cleanQuery.split(/[\s/:]+/).filter(Boolean);
		if (tokens.length === 0) {
			return entries.slice(0, limit).map((e, i) => ({
				value: e.value,
				label: e.label,
				description: e.description,
				kind: e.kind,
				score: i,
			}));
		}

		const scored: FuzzyCommandSuggestion[] = [];
		for (const entry of entries) {
			const score = scoreTokens(tokens, entry);
			if (score !== null) {
				scored.push({
					value: entry.value,
					label: entry.label,
					description: entry.description,
					kind: entry.kind,
					score,
				});
			}
		}

		scored.sort((a, b) => a.score - b.score || a.label.localeCompare(b.label));
		return scored.slice(0, limit);
	}

	/**
	 * Fuzzy-search `@c05` checkpoint references for attaching a checkpoint to a prompt.
	 */
	searchCheckpointRefs(query: string, limit = 8): FuzzyCommandSuggestion[] {
		const clean = query.trim().toLowerCase();
		const checkpoints = [...this.source.getCheckpoints()].reverse();
		const out: FuzzyCommandSuggestion[] = [];

		for (const ckpt of checkpoints) {
			const haystack = `${ckpt.id} ${ckpt.title} ${ckpt.summary ?? ""}`.toLowerCase();
			if (!clean) {
				out.push({
					value: `@${ckpt.id}`,
					label: `@${ckpt.id}`,
					description: ckpt.title,
					kind: "checkpoint",
					score: -ckpt.index,
				});
				continue;
			}
			const hit = fuzzyMatch(clean, haystack);
			if (hit.matches) {
				const idBonus = ckpt.id.toLowerCase().includes(clean) ? -80 : 0;
				out.push({
					value: `@${ckpt.id}`,
					label: `@${ckpt.id}`,
					description: ckpt.title,
					kind: "checkpoint",
					score: hit.score + idBonus,
				});
			}
		}

		out.sort((a, b) => a.score - b.score);
		return out.slice(0, limit);
	}

	/**
	 * Fuzzy-search workspace files and folders for `@path` tagging.
	 */
	searchFiles(
		rawQuery: string,
		options?: { isQuoted?: boolean; limit?: number },
	): FuzzyCommandSuggestion[] {
		const cwd = this.source.getCwd?.();
		if (!cwd) return [];
		return this.fileIndex.search(cwd, rawQuery, options);
	}

	/**
	 * Fuzzy-search configured subagent presets for `@<preset-name>` tagging.
	 * Matches preset name, model id/provider, thinking level, skills, tools, and MCP servers.
	 */
	searchPresets(rawQuery: string, limit = 10): FuzzyCommandSuggestion[] {
		const presets = this.source.getPresets?.() ?? [];
		if (presets.length === 0) return [];
		const clean = rawQuery.trim().toLowerCase();

		const describePreset = (p: SubagentPreset): string => {
			const modelDisp = p.model || "inherit";
			const extras: string[] = [];
			if (p.skills.length > 0) {
				extras.push(`${p.skills.length} skill${p.skills.length === 1 ? "" : "s"}`);
			}
			if (p.tools.length > 0) {
				extras.push(`${p.tools.length} tool${p.tools.length === 1 ? "" : "s"}`);
			}
			if (p.mcpServers.length > 0) {
				extras.push(`${p.mcpServers.length} mcp`);
			}
			return `${modelDisp} (${p.thinking})${extras.length > 0 ? ` · ${extras.join(", ")}` : ""}`;
		};

		if (!clean) {
			return presets.slice(0, limit).map((p, i) => ({
				value: `@${p.name}`,
				label: `@${p.name}`,
				description: describePreset(p),
				kind: "preset" as const,
				score: i,
			}));
		}

		const scored: FuzzyCommandSuggestion[] = [];
		for (const p of presets) {
			const nameLower = p.name.toLowerCase();
			const modelFull = p.model.toLowerCase();
			const slashIdx = modelFull.lastIndexOf("/");
			const modelShort = slashIdx >= 0 ? modelFull.slice(slashIdx + 1) : modelFull;

			let best: number | null = null;

			// 1. Score preset name (aligned with WorkspaceFileIndex score scale for fair interleaving)
			if (nameLower === clean) {
				best = -225;
			} else if (nameLower.startsWith(clean)) {
				best = -145 + (nameLower.length - clean.length) * 0.5;
			} else {
				const subIdx = nameLower.indexOf(clean);
				if (subIdx >= 0) {
					best = -95 + subIdx * 1.5;
				} else {
					const nameHit = fuzzyMatch(clean, nameLower);
					if (nameHit.matches) {
						best = nameHit.score - 35;
					}
				}
			}

			// 2. Score model id / provider/id (e.g. "@neon" finds a preset configured with gemini-4-neon)
			if (modelFull) {
				if (modelShort === clean || modelFull === clean) {
					best = Math.min(best ?? Infinity, -160);
				} else if (modelShort.startsWith(clean) || modelFull.startsWith(clean)) {
					best = Math.min(best ?? Infinity, -115 + Math.max(0, modelShort.length - clean.length) * 0.4);
				} else {
					const mIdx = modelFull.indexOf(clean);
					if (mIdx >= 0) {
						best = Math.min(best ?? Infinity, -75 + mIdx * 0.6);
					} else {
						const mHit = fuzzyMatch(clean, modelFull);
						if (mHit.matches) {
							best = Math.min(best ?? Infinity, mHit.score + 5);
						}
					}
				}
			}

			// 3. Score configured thinking, skills, tools, and MCP servers by contiguous substring
			const metaBag = [p.thinking, ...p.skills, ...p.tools, ...p.mcpServers]
				.join(" ")
				.toLowerCase();
			if (metaBag.includes(clean)) {
				best = Math.min(best ?? Infinity, -45);
			}

			if (best !== null) {
				scored.push({
					value: `@${p.name}`,
					label: `@${p.name}`,
					description: describePreset(p),
					kind: "preset",
					score: best,
				});
			}
		}

		scored.sort((a, b) => a.score - b.score || a.label.localeCompare(b.label));
		return scored.slice(0, limit);
	}

	/**
	 * Fuzzy-search ALL discovered skills (enabled, model-disabled, and disabled) for `@skill:<name>`.
	 */
	searchSkills(rawQuery: string, limit = 10): FuzzyCommandSuggestion[] {
		const skills = this.source.getSkills?.() ?? [];
		if (skills.length === 0) return [];
		return searchSkillTagSuggestions(skills, rawQuery, { limit });
	}

	/**
	 * Unified `@` reference fuzzy search combining subagent presets, on-the-fly skills,
	 * workspace files/folders, and `@c05` checkpoints.
	 */
	searchAtReferences(rawToken: string, limit = 10): FuzzyCommandSuggestion[] {
		const parsed = extractAtTokenBeforeCursor(rawToken);
		const query = parsed ? parsed.query : rawToken.replace(/^@"?/, "");
		const isQuoted = parsed ? parsed.isQuoted : rawToken.startsWith('@"');
		const cwd = this.source.getCwd?.();

		// Explicit "@skill:" or "@skill:<query>" targets skills exclusively
		if (!isQuoted && isExplicitSkillTagQuery(query)) {
			return this.searchSkills(query, limit);
		}

		const isPathScoped =
			isQuoted ||
			query.startsWith("./") ||
			query.startsWith("~/") ||
			query === "~" ||
			query.includes("/") ||
			query.includes("\\");

		// Path-scoped queries (@./, @~/, @extensions/, @"my folder/) target workspace files directly
		if (isPathScoped) {
			return cwd ? this.fileIndex.search(cwd, query, { isQuoted, limit }) : [];
		}

		const presetMatches = this.searchPresets(query, limit);
		const skills = this.source.getSkills?.() ?? [];
		const skillMatches =
			skills.length > 0 && shouldSearchSkillsForAtQuery(query)
				? searchSkillTagSuggestions(skills, query, { limit })
				: [];
		const fileMatches = cwd ? this.fileIndex.search(cwd, query, { isQuoted, limit }) : [];

		// Empty "@" -> surface subagent presets, skills, and top-level files/folders together
		if (!query) {
			if (presetMatches.length === 0 && skillMatches.length === 0 && fileMatches.length === 0) {
				return cwd ? [] : this.searchCheckpointRefs("", limit);
			}
			if (presetMatches.length === 0) {
				if (fileMatches.length === 0 && !cwd) {
					return mergeAtSuggestions({
						query: "",
						fileMatches: this.searchCheckpointRefs("", limit),
						skillMatches,
						limit,
					});
				}
				return mergeAtSuggestions({ query: "", fileMatches, skillMatches, limit });
			}
			if (skillMatches.length === 0) {
				if (fileMatches.length === 0) return presetMatches.slice(0, limit);
				const minFiles = Math.min(fileMatches.length, Math.max(2, Math.floor(limit / 2)));
				const presetCap = Math.min(presetMatches.length, Math.max(1, limit - minFiles));
				const chosenPresets = presetMatches.slice(0, presetCap);
				const remaining = Math.max(0, limit - chosenPresets.length);
				return [...chosenPresets, ...fileMatches.slice(0, remaining)];
			}
			if (fileMatches.length === 0) {
				const presetCap = Math.min(presetMatches.length, Math.max(1, Math.ceil(limit / 2)));
				const chosenPresets = presetMatches.slice(0, presetCap);
				const chosenSkills = skillMatches.slice(0, Math.max(0, limit - chosenPresets.length));
				return [...chosenPresets, ...chosenSkills];
			}

			// All three categories present: reserve room for files, presets, and skills
			const minFiles = Math.min(fileMatches.length, Math.max(2, Math.floor(limit * 0.45)));
			const nonFileBudget = Math.max(2, limit - minFiles);
			let presetCap = Math.min(presetMatches.length, Math.max(1, Math.ceil(nonFileBudget / 2)));
			let skillCap = Math.min(skillMatches.length, Math.max(1, nonFileBudget - presetCap));
			// Redistribute any unused non-file budget cleanly
			let slack = nonFileBudget - presetCap - skillCap;
			if (slack > 0 && presetMatches.length > presetCap) {
				const add = Math.min(slack, presetMatches.length - presetCap);
				presetCap += add;
				slack -= add;
			}
			if (slack > 0 && skillMatches.length > skillCap) {
				const add = Math.min(slack, skillMatches.length - skillCap);
				skillCap += add;
				slack -= add;
			}
			const chosenPresets = presetMatches.slice(0, presetCap);
			const chosenSkills = skillMatches.slice(0, skillCap);
			const fileCap = Math.max(0, limit - chosenPresets.length - chosenSkills.length);
			const chosenFiles = fileMatches.slice(0, fileCap);
			return [...chosenPresets, ...chosenFiles, ...chosenSkills].slice(0, limit);
		}

		// When query explicitly targets a checkpoint id like "@c01" / "@c02", surface checkpoints first
		if (/^c\d/i.test(query)) {
			const ckptMatches = this.searchCheckpointRefs(query, Math.min(4, limit));
			if (ckptMatches.length > 0) {
				const seen = new Set(ckptMatches.map((m) => m.value));
				const rest = [...presetMatches, ...skillMatches, ...fileMatches].sort(
					(a, b) => a.score - b.score || a.label.localeCompare(b.label),
				);
				const merged = [...ckptMatches];
				for (const item of rest) {
					if (!seen.has(item.value)) {
						seen.add(item.value);
						merged.push(item);
					}
				}
				return merged.slice(0, limit);
			}
		}

		// Interleave matching subagent presets, skills, and files/folders cleanly by fuzzy score
		if (presetMatches.length > 0 || skillMatches.length > 0 || fileMatches.length > 0) {
			const seen = new Set<string>();
			const combined: FuzzyCommandSuggestion[] = [];
			for (const item of [...presetMatches, ...skillMatches, ...fileMatches]) {
				if (seen.has(item.value)) continue;
				seen.add(item.value);
				combined.push(item);
			}
			combined.sort((a, b) => a.score - b.score || a.label.localeCompare(b.label));
			const top = combined.slice(0, limit);

			// Guarantee each matching category remains represented in top when room permits
			const bucketOf = (m: FuzzyCommandSuggestion): "preset" | "skill" | "file" =>
				m.kind === "preset" ? "preset" : m.kind === "skill" ? "skill" : "file";
			const required: Array<{ bucket: "preset" | "skill" | "file"; first: FuzzyCommandSuggestion }> = [];
			if (presetMatches.length > 0) required.push({ bucket: "preset", first: presetMatches[0]! });
			if (fileMatches.length > 0) required.push({ bucket: "file", first: fileMatches[0]! });
			if (skillMatches.length > 0) required.push({ bucket: "skill", first: skillMatches[0]! });

			for (const req of required) {
				if (top.length < required.length) break;
				if (top.some((m) => bucketOf(m) === req.bucket)) continue;
				// Replace the lowest-ranked item whose bucket appears more than once
				const counts = new Map<string, number>();
				for (const m of top) {
					const b = bucketOf(m);
					counts.set(b, (counts.get(b) ?? 0) + 1);
				}
				for (let idx = top.length - 1; idx >= 0; idx--) {
					const b = bucketOf(top[idx]!);
					if ((counts.get(b) ?? 0) > 1) {
						top[idx] = req.first;
						break;
					}
				}
			}
			return top;
		}

		// If nothing matched a bare non-path query, fall back to checkpoint keyword search
		return this.searchCheckpointRefs(query, limit);
	}

	/**
	 * Wrap Pi's built-in AutocompleteProvider so fuzzy `/neo` -> `/model gemini-4-neon`
	 * and `@c05` checkpoint refs also work inside Pi's native / pi-open-tui editor (Zen mode!).
	 */
	wrapPiAutocompleteProvider(current: AutocompleteProvider): AutocompleteProvider {
		return {
			triggerCharacters: Array.from(
				new Set([...(current.triggerCharacters ?? []), "/", "@"]),
			),
			getSuggestions: async (
				lines: string[],
				cursorLine: number,
				cursorCol: number,
				options: { signal: AbortSignal; force?: boolean },
			): Promise<AutocompleteSuggestions | null> => {
				const line = lines[cursorLine] ?? "";
				const beforeCursor = line.slice(0, cursorCol);

				// Fuzzy slash commands on line 0 when typing `/...`
				if (cursorLine === 0 && beforeCursor.startsWith("/")) {
					const hits = this.searchSlash(beforeCursor, 12);
					if (hits.length > 0) {
						return {
							prefix: beforeCursor,
							items: hits.map<AutocompleteItem>((h) => ({
								value: h.value,
								label: h.label,
								description: h.description,
							})),
						};
					}
				}

				// On-the-fly skill tags `@skill:<query>` inside Pi's native editor
				const skillMatch = beforeCursor.match(/(?:^|\s)(@skill:[^\s"]*)$/i);
				if (skillMatch) {
					const token = skillMatch[1] ?? "@skill:";
					const hits = this.searchSkills(token.slice(1), 10);
					if (hits.length > 0) {
						return {
							prefix: token,
							items: hits.map<AutocompleteItem>((h) => ({
								value: h.value,
								label: h.label,
								description: h.description,
							})),
						};
					}
				}

				// Checkpoint references `@c01` (let regular `@file` / `@components` pass through to Pi's file picker)
				const ckptMatch = beforeCursor.match(/(?:^|\s)(@c\d+[0-9a-zA-Z_-]*)$/);
				if (ckptMatch) {
					const token = ckptMatch[1] ?? "@";
					const hits = this.searchCheckpointRefs(token.slice(1), 8);
					if (hits.length > 0) {
						return {
							prefix: token,
							items: hits.map<AutocompleteItem>((h) => ({
								value: h.value,
								label: h.label,
								description: h.description,
							})),
						};
					}
				}

				// Surface configured subagent presets & skills alongside Pi's native @ file completions
				const atMatch = extractAtTokenBeforeCursor(beforeCursor);
				if (
					atMatch &&
					!atMatch.isQuoted &&
					!atMatch.query.includes("/") &&
					!atMatch.query.startsWith("./") &&
					!atMatch.query.startsWith("~/")
				) {
					const presetHits = this.searchPresets(atMatch.query, 4);
					const skillHits = shouldSearchSkillsForAtQuery(atMatch.query)
						? this.searchSkills(atMatch.query, 4)
						: [];
					if (presetHits.length > 0 || skillHits.length > 0) {
						const base = await current.getSuggestions(lines, cursorLine, cursorCol, options);
						const extraItems: AutocompleteItem[] = [
							...presetHits.map((h) => ({
								value: h.value,
								label: h.label,
								description: `[AGENT] ${h.description}`,
							})),
							...skillHits.map((h) => ({
								value: h.value,
								label: h.label,
								description: `[SKILL] ${h.description}`,
							})),
						];
						const baseItems = base?.items ?? [];
						const seen = new Set(extraItems.map((i) => i.value));
						const merged = [...extraItems, ...baseItems.filter((i) => !seen.has(i.value))];
						return {
							prefix: base?.prefix ?? atMatch.token,
							items: merged,
						};
					}
				}

				return current.getSuggestions(lines, cursorLine, cursorCol, options);
			},
			applyCompletion: (lines, cursorLine, cursorCol, item, prefix) => {
				const line = lines[cursorLine] ?? "";
				if (prefix.startsWith("/") && cursorLine === 0) {
					const nextLine = item.value + line.slice(cursorCol);
					const nextLines = [...lines];
					nextLines[cursorLine] = nextLine;
					return {
						lines: nextLines,
						cursorLine,
						cursorCol: item.value.length,
					};
				}
				if (/^@skill:/i.test(prefix) || item.value.startsWith("@skill:")) {
					const prefixStart = Math.max(0, cursorCol - prefix.length);
					const after = line.slice(cursorCol);
					const spacer = after.startsWith(" ") ? "" : " ";
					const inserted = `${item.value}${spacer}`;
					const nextLines = [...lines];
					nextLines[cursorLine] = line.slice(0, prefixStart) + inserted + after;
					return {
						lines: nextLines,
						cursorLine,
						cursorCol: prefixStart + inserted.length,
					};
				}
				return current.applyCompletion(lines, cursorLine, cursorCol, item, prefix);
			},
			shouldTriggerFileCompletion: (lines, cursorLine, cursorCol) =>
				current.shouldTriggerFileCompletion?.(lines, cursorLine, cursorCol) ?? true,
		};
	}
}
