import type {
	AutocompleteItem,
	AutocompleteProvider,
	AutocompleteSuggestions,
} from "@earendil-works/pi-tui";
import { fuzzyMatch } from "@earendil-works/pi-tui";
import { WorkspaceFileIndex, extractAtTokenBeforeCursor } from "./file-search.ts";
import type { Checkpoint, FuzzyCommandSuggestion } from "./types.ts";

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
	getCwd?: () => string;
}

const BUILTIN_SLASH_COMMANDS: Array<{ name: string; description: string }> = [
	{ name: "model", description: "Switch active model" },
	{ name: "thinking", description: "Set thinking budget (off/minimal/low/medium/high/xhigh)" },
	{ name: "lazypi", description: "Open or control LazyPi TUI" },
	{ name: "lazypi zen", description: "Toggle Zen mode (collapse sidebar to open-tui)" },
	{ name: "lazypi raw", description: "View full untruncated raw transcript" },
	{ name: "lazypi fork", description: "Fork active checkpoint into a new Pi session" },
	{ name: "lazypi forks", description: "Open Forks tree tab in [2] Checkpoints" },
	{ name: "lazypi off", description: "Disable LazyPi overlay and show native Pi TUI" },
	{ name: "lazypi on", description: "Re-enable LazyPi overlay" },
	{ name: "lazypi skills", description: "Focus Skills panel" },
	{ name: "lazypi plugins", description: "Focus Plugins panel" },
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
	 * Unified `@` reference fuzzy search combining workspace files/folders and `@c05` checkpoints.
	 */
	searchAtReferences(rawToken: string, limit = 10): FuzzyCommandSuggestion[] {
		const parsed = extractAtTokenBeforeCursor(rawToken);
		const query = parsed ? parsed.query : rawToken.replace(/^@"?/, "");
		const isQuoted = parsed ? parsed.isQuoted : rawToken.startsWith('@"');
		const cwd = this.source.getCwd?.();

		if (!cwd) {
			return this.searchCheckpointRefs(query, limit);
		}

		const fileMatches = this.fileIndex.search(cwd, query, { isQuoted, limit });

		// When query explicitly targets a checkpoint id like "@c01" / "@c02", surface checkpoints first
		if (/^c\d/i.test(query)) {
			const ckptMatches = this.searchCheckpointRefs(query, Math.min(4, limit));
			if (ckptMatches.length > 0) {
				const seen = new Set(ckptMatches.map((m) => m.value));
				const merged = [...ckptMatches];
				for (const f of fileMatches) {
					if (!seen.has(f.value)) merged.push(f);
				}
				return merged.slice(0, limit);
			}
		}

		// If no files matched a bare non-path query, fall back to checkpoint keyword search
		if (fileMatches.length === 0 && query && !query.includes("/")) {
			return this.searchCheckpointRefs(query, limit);
		}

		return fileMatches;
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
				return current.applyCompletion(lines, cursorLine, cursorCol, item, prefix);
			},
			shouldTriggerFileCompletion: (lines, cursorLine, cursorCol) =>
				current.shouldTriggerFileCompletion?.(lines, cursorLine, cursorCol) ?? true,
		};
	}
}
