import type { AutocompleteItem, AutocompleteProvider, AutocompleteSuggestions } from "@earendil-works/pi-tui"; import { LruCache } from "./fs-utils.ts"; import { WorkspaceFileIndex, extractAtTokenBeforeCursor } from "./file-search.ts"; import { scoreFuzzyText } from "./text-utils.ts"; import { getSkillSubcommands, isExplicitSkillTagQuery, mergeAtSuggestions, searchSkillTagSuggestions, shouldSearchSkillsForAtQuery } from "./skill-tags.ts"; import { searchHandoffSuggestions } from "./handoff.ts"; import { isExplicitThreadTagQuery, searchThreadTagSuggestions, shouldSearchThreadsForAtQuery } from "./thread-tags.ts"; import type { Checkpoint, FuzzyCommandSuggestion, ManagedSkill, SubagentPreset, ThreadNode } from "./types.ts";

export interface ModelCandidate {
	provider: string; id: string; name?: string;
}

export type ArgumentCompletionsFn = (argumentPrefix: string) => AutocompleteItem[] | null | Promise<AutocompleteItem[] | null>;

export interface CommandCandidate {
	name: string; description?: string; source?: string; argumentHint?: string; getArgumentCompletions?: ArgumentCompletionsFn;
}

export interface FuzzyCommandSource {
	getCommands(): CommandCandidate[]; getModels(): ModelCandidate[]; getCheckpoints(): Checkpoint[]; getPresets?: () => readonly SubagentPreset[]; getSkills?: () => ManagedSkill[]; getThreads?: () => readonly ThreadNode[]; getAutoRecallThread?: () => boolean; getCwd?: () => string; onSuggestionsUpdated?: () => void;
}

export const LAZYPI_SUBCOMMANDS: ReadonlyArray<{ name: string; description: string }> = [
	{ name: "zen", description: "Toggle Zen mode (collapse sidebar to open-tui)" }, { name: "context", description: "Inspect context usage treemap in [4] Output" }, { name: "raw", description: "View full untruncated raw transcript" }, { name: "new", description: "Create a fresh parallel Pi thread (optional --worktree [name])" }, { name: "threads", description: "Focus [1] Threads tree (Active & History)" }, { name: "herdr-setup", description: "Hide Herdr sidebar & configure unified LazyPi keybinds" }, { name: "fork", description: "Fork active checkpoint into a parallel Pi session" }, { name: "forks", description: "Open Forks tree tab in [2] Checkpoints" }, { name: "checkpoints", description: "Focus [2] Checkpoints panel" }, { name: "off", description: "Disable LazyPi overlay and show native Pi TUI" }, { name: "on", description: "Re-enable LazyPi overlay" }, { name: "skills", description: "Focus Skills panel" }, { name: "plugins", description: "Focus Plugins panel" }, { name: "presets", description: "Open Subagent Presets configuration modal" }, { name: "mcp", description: "Focus MCP servers & tools panel" }, { name: "reload", description: "Refresh skills, plugins, and checkpoints" }, { name: "review", description: "Open Review view for diffs and PR inspection" }, { name: "kanban", description: "Open Kanban taskboard view" }, { name: "btw", description: "Open side-question (btw) view" }, { name: "handoff", description: "Handoff current thread to a fresh sibling session" }, { name: "quota", description: "Inspect model quota and usage limits" }, { name: "apply-preset", description: "Apply a subagent preset to the active session" }, { name: "views", description: "Switch or list LazyPi views" },
];

const BUILTIN_SLASH_COMMANDS: Array<{ name: string; description: string }> = [
	{ name: "model", description: "Switch active model" }, { name: "thinking", description: "Set thinking budget (off/minimal/low/medium/high/xhigh)" }, { name: "lazypi", description: "Open or control LazyPi TUI" }, ...LAZYPI_SUBCOMMANDS.map((sub) => ({ name: `lazypi ${sub.name}`, description: sub.description })), { name: "presets", description: "Configure subagent presets (@name)" }, { name: "skills", description: "Add, search, update, or remove skills (npx skills)" }, { name: "settings", description: "Open Pi settings" }, { name: "reload", description: "Reload extensions, skills, prompts, and MCP servers" }, { name: "compact", description: "Compact conversation context" }, { name: "new", description: "Start a new session" }, { name: "resume", description: "Resume a previous session" }, { name: "tree", description: "Open session branch tree" }, { name: "fork", description: "Fork conversation from an earlier message" }, { name: "clone", description: "Clone current session" }, { name: "copy", description: "Copy last assistant response" }, { name: "name", description: "Set session title" }, { name: "session", description: "Show session info" }, { name: "export", description: "Export session to HTML/JSON" }, { name: "mcp", description: "Inspect and manage MCP servers" }, { name: "hotkeys", description: "Show Pi keyboard shortcuts" }, { name: "changelog", description: "Show Pi changelog" }, { name: "quit", description: "Exit Pi" },
];

export const THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh"] as const;

const KIND_BIAS: Record<FuzzyCommandSuggestion["kind"], number> = {
	command: -10, model: -12, skill: -6, thinking: -4, prompt: -2, checkpoint: 0, preset: -8, thread: -4, recall: -5, dir: -2, file: 0,
};

interface IndexedEntry {
	value: string; label: string; description: string; kind: FuzzyCommandSuggestion["kind"]; primaryLower: string; labelLower: string; searchLower: string; trailingSpace?: boolean;
}

export interface ExtractedSubcommand {
	value: string; trailingSpace?: boolean;
}

const LITERAL_SUBCMD_TOKEN_RE = /^[a-z][a-z0-9_-]*$/i; const PLACEHOLDER_WORDS = new Set([
	"alias", "arg", "args", "branch", "cmd", "command", "commit", "count", "desc", "description", "dir", "file", "id", "index", "key", "level", "message", "model", "n", "name", "number", "path", "pattern", "prompt", "provider", "query", "ref", "runid", "server", "target", "task", "text", "title", "url", "value",
]);

const PROSE_VERB_STOPWORDS = new Set([
	"a", "an", "and", "cycles", "for", "from", "in", "into", "is", "of", "on", "opens", "or", "runs", "sets", "shows", "takes", "the", "to", "toggles", "uses", "with",
]);

function splitTopLevelPipes(text: string): string[] {
	const parts: string[] = []; let depthSquare = 0; let depthAngle = 0; let depthParen = 0; let start = 0; for (let i = 0; i < text.length; i++) {
		const ch = text[i]!; if (ch === "[") depthSquare++; else if (ch === "]" && depthSquare > 0) depthSquare--; else if (ch === "<") depthAngle++; else if (ch === ">" && depthAngle > 0) depthAngle--; else if (ch === "(") depthParen++; else if (ch === ")" && depthParen > 0) depthParen--; else if (ch === "|" && depthSquare === 0 && depthAngle === 0 && depthParen === 0) {
			parts.push(text.slice(start, i).trim()); start = i + 1;
		}
	}
	parts.push(text.slice(start).trim()); return parts.filter(Boolean);
}

function extractBalancedGroup(text: string, openIdx: number, openChar: string, closeChar: string): { inner: string; endIdx: number } | null {
	if (text[openIdx] !== openChar) return null; let depth = 0; for (let i = openIdx; i < text.length; i++) {
		const ch = text[i]!; if (ch === openChar) depth++; else if (ch === closeChar) {
			depth--; if (depth === 0) {
				return { inner: text.slice(openIdx + 1, i), endIdx: i };
			}
		}
	}
	return null;
}

function escapeRegExp(str: string): string {
	return str.replace(/[.*+?^$()|[\]\\]/g, "\\$&");
}

function parseUsagePipeSpec(spec: string, prefix = ""): ExtractedSubcommand[] {
	const out: ExtractedSubcommand[] = []; const seen = new Set<string>(); const emit = (value: string, trailingSpace = false) => {
		const clean = value.trim(); if (!clean || seen.has(clean)) return; seen.add(clean); out.push(trailingSpace ? { value: clean, trailingSpace: true } : { value: clean });
	};

	const segments = splitTopLevelPipes(spec); let activeHead: string | undefined; let activeHeadSawOn = false;

	for (const rawSeg of segments) {
		const seg = rawSeg.trim(); if (!seg) continue;

		if (seg.startsWith("<") || seg.startsWith("[")) {
			activeHead = undefined; activeHeadSawOn = false; continue;
		}

		if (!/\s/.test(seg)) {
			if (!LITERAL_SUBCMD_TOKEN_RE.test(seg)) {
				activeHead = undefined; activeHeadSawOn = false; continue;
			}
			if (activeHead) {
				const full = prefix ? `${prefix} ${activeHead} ${seg}` : `${activeHead} ${seg}`; emit(full); if (activeHeadSawOn && seg.toLowerCase() === "off") {
					activeHead = undefined; activeHeadSawOn = false;
				}
			} else {
				emit(prefix ? `${prefix} ${seg}` : seg);
			}
			continue;
		}

		const spaceIdx = seg.search(/\s/); const head = seg.slice(0, spaceIdx).trim(); const rest = seg.slice(spaceIdx + 1).trim(); if (!LITERAL_SUBCMD_TOKEN_RE.test(head)) {
			activeHead = undefined; activeHeadSawOn = false; continue;
		}

		const headWithPrefix = prefix ? `${prefix} ${head}` : head;

		if (rest.startsWith("[")) {
			activeHead = undefined; activeHeadSawOn = false; emit(headWithPrefix); const group = extractBalancedGroup(rest, 0, "[", "]"); if (group) {
				for (const nested of parseUsagePipeSpec(group.inner, headWithPrefix)) {
					emit(nested.value, nested.trailingSpace);
				}
			}
			continue;
		}

		if (rest.startsWith("<")) {
			activeHead = undefined; activeHeadSawOn = false; emit(headWithPrefix, true); continue;
		}

		const restFirst = rest.split(/\s+/)[0] ?? ""; const restHasPlaceholder = rest.includes("<") || rest.includes("["); if (LITERAL_SUBCMD_TOKEN_RE.test(restFirst)) {
			if (restHasPlaceholder) {
				activeHead = undefined; activeHeadSawOn = false; emit(`${headWithPrefix} ${restFirst}`, true);
			} else {
				activeHead = head; activeHeadSawOn = restFirst.toLowerCase() === "on"; emit(`${headWithPrefix} ${restFirst}`);
			}
		} else {
			activeHead = undefined; activeHeadSawOn = false; emit(headWithPrefix, true);
		}
	}

	return out;
}

export function extractSubcommandsFromDescription(cmdName: string, description: string): ExtractedSubcommand[] {
	const cleanName = cmdName.replace(/^\//, "").trim(); if (!cleanName || !description) return [];

	const out: ExtractedSubcommand[] = []; const seen = new Set<string>(); const add = (item: ExtractedSubcommand) => {
		const key = item.value.toLowerCase(); if (!item.value || seen.has(key)) return; seen.add(key); out.push(item);
	};

	const escapedName = escapeRegExp(cleanName);

	const bracketRe = new RegExp(`/${escapedName}\\s+([\\[{<])`, "gi"); for (const match of description.matchAll(bracketRe)) {
		const openChar = match[1]!; const closeChar = openChar === "[" ? "]" : openChar === "{" ? "}" : ">"; const openIdx = (match.index ?? 0) + match[0].length - 1; const group = extractBalancedGroup(description, openIdx, openChar, closeChar); if (group && group.inner.includes("|")) {
			const parsed = parseUsagePipeSpec(group.inner); if (openChar === "<" && (parsed.length < 2 || parsed.some((p) => PLACEHOLDER_WORDS.has(p.value.toLowerCase())))) {
				continue;
			}
			for (const item of parsed) {
				add(item);
			}
		}
	}
	if (out.length > 0) return out;

	const parenListRe = new RegExp(`(?:subcommands?\\s*|/${escapedName}\\s+)\\(([^()]+\\|[^()]+)\\)`, "gi"); for (const match of description.matchAll(parenListRe)) {
		for (const item of parseUsagePipeSpec(match[1] ?? "")) {
			add(item);
		}
	}
	const inlinePipeRe = new RegExp(`/${escapedName}\\s+([a-z][a-z0-9_-]*(?:\\s*\\|\\s*[a-z][a-z0-9_-]*)+)`, "gi"); for (const match of description.matchAll(inlinePipeRe)) {
		for (const item of parseUsagePipeSpec(match[1] ?? "")) {
			add(item);
		}
	}
	if (out.length > 0) return out;

	const exampleRe = new RegExp(`/${escapedName}\\s+([a-z][a-z0-9_-]*)(?=[\\s,;.)]|$)`, "g"); for (const match of description.matchAll(exampleRe)) {
		const token = match[1] ?? ""; if (token && !PROSE_VERB_STOPWORDS.has(token.toLowerCase())) {
			add({ value: token });
		}
	}

	return out;
}

function rawFuzzyScore(query: string, target: string): number | null {
	const score = scoreFuzzyText(query, target); return score === null ? null : score >= 40 ? score - 40 : score;
}

function scoreTokens(tokens: readonly string[], entry: IndexedEntry): number | null {
	let total = 0; for (const token of tokens) {
		const primary = rawFuzzyScore(token, entry.primaryLower); const label = rawFuzzyScore(token, entry.labelLower); const descIdx = entry.searchLower.indexOf(token); if (primary === null && label === null && descIdx < 0) return null; let best = Infinity; if (primary !== null) {
			best = Math.min(best, primary - 40); const idx = entry.primaryLower.indexOf(token); if (idx >= 0) best -= idx === 0 ? 120 : 80;
		}
		if (label !== null) {
			best = Math.min(best, label - 20); const idx = entry.labelLower.indexOf(token); if (idx >= 0) best -= idx === 0 ? 90 : 50;
		}
		if (descIdx >= 0) best = Math.min(best, 40 + descIdx * 0.1); total += best;
	}
	return total + KIND_BIAS[entry.kind] + entry.label.length * 0.05;
}

export class FuzzyCommandEngine {
	private readonly source: FuzzyCommandSource; private readonly fileIndex = new WorkspaceFileIndex(); private piProvider: AutocompleteProvider | undefined; private providerGeneration = 0; private piProviderCommands: CommandCandidate[] = []; private readonly providerSubcommandCache = new LruCache<string, AutocompleteItem[]>(200); private readonly providerDynamicCache = new LruCache<string, AutocompleteItem[]>(200); private readonly pendingDynamicProbes = new Set<string>(); private readonly asyncArgCache = new LruCache<string, AutocompleteItem[]>(200); private readonly pendingAsyncArgFetches = new Set<string>(); private autoRecallOverride: boolean | undefined;

	constructor(source: FuzzyCommandSource) {
		this.source = source;
	}

	invalidateFileIndex(): void {
		this.fileIndex.invalidate();
	}

	setPiProviderCommands(commands: readonly CommandCandidate[]): void {
		this.piProviderCommands = [...commands]; this.asyncArgCache.clear(); this.pendingAsyncArgFetches.clear();
	}

	private async probeProviderSubcommands(provider: AutocompleteProvider, gen: number): Promise<void> {
		const ac = new AbortController(); let changed = false;

		const discoveredNames = new Set<string>(); const extraCommands: CommandCandidate[] = []; try {
			const rootRes = await provider.getSuggestions(["/"], 0, 1, { signal: ac.signal }); if (gen !== this.providerGeneration) return; if (rootRes?.items && Array.isArray(rootRes.items)) {
				for (const item of rootRes.items) {
					const rawName = (item.value || item.label || "").replace(/^\//, "").trim(); if (!rawName || rawName.includes(" ")) continue; const lower = rawName.toLowerCase(); discoveredNames.add(lower); extraCommands.push({ name: rawName, description: typeof item.description === "string" ? item.description : undefined });
				}
			}
		} catch {}

		if (gen !== this.providerGeneration) return; if (extraCommands.length > 0) {
			const existingByLower = new Map(this.piProviderCommands.map((c) => [c.name.replace(/^\//, "").toLowerCase(), c])); for (const cmd of extraCommands) {
				const key = cmd.name.toLowerCase(); if (!existingByLower.has(key)) {
					this.piProviderCommands.push(cmd); existingByLower.set(key, cmd); changed = true;
				}
			}
		}

		for (const cmd of this.source.getCommands()) {
			const clean = cmd.name.replace(/^\//, "").trim().toLowerCase(); if (clean && !clean.includes(" ")) discoveredNames.add(clean);
		}
		for (const cmd of BUILTIN_SLASH_COMMANDS) {
			if (!cmd.name.includes(" ")) discoveredNames.add(cmd.name.toLowerCase());
		}

		const namesToProbe = [...discoveredNames].filter((name) => !name.startsWith("skill:") && name !== "model" && name !== "thinking");

		await Promise.allSettled(
			namesToProbe.map(async (cmdName) => {
				const line = `/${cmdName} `; try {
					const res = await provider.getSuggestions([line], 0, line.length, { signal: ac.signal }); if (gen !== this.providerGeneration) return; if (res?.items && Array.isArray(res.items) && res.items.length > 0) {
						this.providerSubcommandCache.set(cmdName, res.items); changed = true;
					}
				} catch {}
			}),
		);

		if (gen === this.providerGeneration && changed) {
			this.source.onSuggestionsUpdated?.();
		}
	}

	private triggerDynamicProviderProbe(cmdName: string, argRaw: string): void {
		const provider = this.piProvider; if (!provider) return; const key = `${cmdName.toLowerCase()}\0${argRaw}`; if (this.providerDynamicCache.has(key) || this.pendingDynamicProbes.has(key)) return; this.pendingDynamicProbes.add(key); const gen = this.providerGeneration; const line = `/${cmdName} ${argRaw}`; const ac = new AbortController(); void Promise.resolve(provider.getSuggestions([line], 0, line.length, { signal: ac.signal }))
			.then((res) => {
				this.pendingDynamicProbes.delete(key); if (gen !== this.providerGeneration) return; const items = Array.isArray(res?.items) ? res.items : []; this.providerDynamicCache.set(key, items); if (items.length > 0) {
					this.source.onSuggestionsUpdated?.();
				}
			})
			.catch(() => {
				this.pendingDynamicProbes.delete(key);
			});
	}

	private readArgumentCompletionsSync(cmdName: string, fn: ArgumentCompletionsFn, argPrefix: string): AutocompleteItem[] {
		const cacheKey = `${cmdName.toLowerCase()}\0${argPrefix}`; try {
			const res = fn(argPrefix); if (!res) return []; if (Array.isArray(res)) {
				return res;
			}
			if (typeof (res as Promise<AutocompleteItem[] | null>).then === "function") {
				if (!this.pendingAsyncArgFetches.has(cacheKey)) {
					this.pendingAsyncArgFetches.add(cacheKey); void Promise.resolve(res)
						.then((items) => {
							this.pendingAsyncArgFetches.delete(cacheKey); if (Array.isArray(items)) {
								this.asyncArgCache.set(cacheKey, items); if (items.length > 0) {
									this.source.onSuggestionsUpdated?.();
								}
							}
						})
						.catch(() => {
							this.pendingAsyncArgFetches.delete(cacheKey);
						});
				}
				return this.asyncArgCache.get(cacheKey) ?? [];
			}
		} catch {}
		return [];
	}

	private buildIndex(): { entries: IndexedEntry[]; baseCommandNames: Set<string>; commandLookup: Map<string, CommandCandidate> } {
		const entries: IndexedEntry[] = []; const seenValues = new Set<string>(); const baseCommandNames = new Set<string>(); const commandsWithSubcommands = new Set<string>();

		const push = (
			value: string, label: string, description: string, kind: FuzzyCommandSuggestion["kind"], primaryKey: string, searchText: string, trailingSpace?: boolean,
		) => {
			if (seenValues.has(value)) return; seenValues.add(value); const body = value.startsWith("/") ? value.slice(1) : value; const spaceIdx = body.indexOf(" "); if (spaceIdx === -1) {
				baseCommandNames.add(body.toLowerCase());
			} else {
				const parent = body.slice(0, spaceIdx).toLowerCase(); baseCommandNames.add(parent); commandsWithSubcommands.add(parent);
			}
			entries.push({
				value, label, description, kind, primaryLower: primaryKey.toLowerCase(), labelLower: label.toLowerCase(), searchLower: searchText.toLowerCase(), ...(trailingSpace ? { trailingSpace: true } : {}),
			});
		};

		for (const cmd of BUILTIN_SLASH_COMMANDS) {
			push(`/${cmd.name}`, `/${cmd.name}`, cmd.description, "command", cmd.name, `${cmd.name} ${cmd.description}`);
		}

		const mergedCommands: CommandCandidate[] = []; const commandLookup = new Map<string, CommandCandidate>(); const upsertCommand = (raw: CommandCandidate) => {
			const cleanName = raw.name.replace(/^\//, "").trim(); if (!cleanName) return; const key = cleanName.toLowerCase(); const existing = commandLookup.get(key); if (existing) {
				if (!existing.description && raw.description) existing.description = raw.description; if (!existing.source && raw.source) existing.source = raw.source; if (!existing.argumentHint && raw.argumentHint) existing.argumentHint = raw.argumentHint; if (!existing.getArgumentCompletions && raw.getArgumentCompletions) {
					existing.getArgumentCompletions = raw.getArgumentCompletions;
				}
				return;
			}
			const copy: CommandCandidate = {
				name: cleanName, description: raw.description, source: raw.source, argumentHint: raw.argumentHint, getArgumentCompletions: raw.getArgumentCompletions,
			}; commandLookup.set(key, copy); mergedCommands.push(copy);
		};

		for (const cmd of this.source.getCommands()) {
			upsertCommand(cmd);
		}
		for (const cmd of this.piProviderCommands) {
			upsertCommand(cmd);
		}

		for (const cmd of mergedCommands) {
			const cleanName = cmd.name; const lowerName = cleanName.toLowerCase(); const isSkill = cleanName.startsWith("skill:"); const kind: FuzzyCommandSuggestion["kind"] = isSkill ? "skill" : cmd.source === "prompt" ? "prompt" : "command"; const shortKey = isSkill ? cleanName.slice("skill:".length) : cleanName; const cleanDesc = (cmd.description ?? (isSkill ? "skill" : "command")).replace(/\s+/g, " ").trim(); push(`/${cleanName}`, `/${cleanName}`, cleanDesc, kind, shortKey, `${cleanName} ${shortKey} ${cleanDesc}`);

			if (isSkill || kind === "prompt" || lowerName === "model" || lowerName === "thinking") {
				continue;
			}

			let addedFromHook = false; const hookItems =
				typeof cmd.getArgumentCompletions === "function"
					? this.readArgumentCompletionsSync(cleanName, cmd.getArgumentCompletions, "")
					: (this.providerSubcommandCache.get(lowerName) ?? []);
			for (const item of hookItems) {
				const rawVal = item.value ?? ""; const trimmedVal = rawVal.trim(); if (!trimmedVal) continue; const fullValue = trimmedVal.startsWith(`/${cleanName} `) ? trimmedVal : `/${cleanName} ${trimmedVal}`; const subDesc = (item.description ?? "").replace(/\s+/g, " ").trim() || cleanDesc; const labelText = (item.label ?? "").trim(); push(fullValue, fullValue, subDesc, "command", `${cleanName} ${trimmedVal}`, `${cleanName} ${trimmedVal} ${labelText} ${subDesc}`, rawVal.endsWith(" ")); addedFromHook = true;
			}

			if (!addedFromHook && !commandsWithSubcommands.has(lowerName)) {
				const fallbackText = [cmd.argumentHint ? `/${cleanName} ${cmd.argumentHint}` : "", cleanDesc].filter(Boolean).join(" "); if (fallbackText) {
					for (const sub of extractSubcommandsFromDescription(cleanName, fallbackText)) {
						const fullValue = `/${cleanName} ${sub.value}`; push(fullValue, fullValue, cleanDesc, "command", `${cleanName} ${sub.value}`, `${cleanName} ${sub.value} ${cleanDesc}`, sub.trailingSpace);
					}
				}
			}
		}

		const models = this.source.getModels(); const idCounts = new Map<string, number>(); for (const m of models) {
			idCounts.set(m.id, (idCounts.get(m.id) ?? 0) + 1);
		}
		for (const m of models) {
			const ambiguous = (idCounts.get(m.id) ?? 0) > 1; const modelArg = ambiguous ? `${m.provider}/${m.id}` : m.id; const value = `/model ${modelArg}`; const desc = m.name && m.name !== m.id ? `${m.provider} · ${m.name}` : m.provider; push(value, value, desc, "model", m.id, `model ${m.id} ${m.name ?? ""} ${m.provider}`);
		}

		for (const level of THINKING_LEVELS) {
			push(`/thinking ${level}`, `/thinking ${level}`, `Set thinking level to ${level}`, "thinking", `thinking ${level}`, `thinking ${level} reasoning`);
		}

		const presets = this.source.getPresets?.() ?? [];
		for (const preset of presets) {
			const desc = `Apply preset in-place · ${this.describePreset(preset)}`;
			push(`/apply-preset ${preset.name}`, `/apply-preset ${preset.name}`, desc, "preset", `apply-preset ${preset.name}`, `apply-preset preset-apply ${preset.name} ${preset.model} ${preset.thinking} ${preset.skills.join(" ")}`);
		}
		push("/apply-preset --revert", "/apply-preset --revert", "Revert active applied preset to original session state", "preset", "apply-preset --revert", "apply-preset revert restore baseline preset");

		const skills = this.source.getSkills?.() ?? [];
		for (const skill of skills) {
			const baseValue = `/skill:${skill.name}`;
			const baseDesc = (skill.description ?? "skill").replace(/\s+/g, " ").trim() || "skill";
			push(baseValue, baseValue, baseDesc, "skill", skill.name, `skill:${skill.name} ${skill.name} ${baseDesc}`);
			const subs = getSkillSubcommands(skill);
			for (const sub of subs) {
				const fullValue = `/skill:${skill.name} ${sub.name}`;
				push(fullValue, fullValue, `${skill.name} › ${sub.description}`, "skill", `${skill.name} ${sub.name}`, `skill:${skill.name} ${skill.name} ${sub.name} ${sub.description}`);
			}
		}

		return { entries, baseCommandNames, commandLookup };
	}

	searchSlash(rawInput: string, limit = 10): FuzzyCommandSuggestion[] {
		if (!rawInput.startsWith("/")) return []; const { entries, baseCommandNames, commandLookup } = this.buildIndex(); const body = rawInput.slice(1); const cleanQuery = body.trim().toLowerCase();

		if (!cleanQuery) {
			return entries
				.slice(0, limit)
				.map((e, i) => ({
					value: e.value, label: e.label, description: e.description, kind: e.kind, score: i, ...(e.trailingSpace ? { trailingSpace: true } : {}),
				}));
		}

		const firstSpaceIdx = body.search(/\s/); const firstToken = (firstSpaceIdx >= 0 ? body.slice(0, firstSpaceIdx) : body).toLowerCase(); if (firstSpaceIdx >= 0 && firstToken.length > 0 && baseCommandNames.has(firstToken)) {
			const argRaw = body.slice(firstSpaceIdx + 1); const argTrimmed = argRaw.trim().toLowerCase(); const parentPrefix = `/${firstToken} `;

			const candidates: IndexedEntry[] = entries.filter((e) => e.value.toLowerCase().startsWith(parentPrefix)); const seenSubValues = new Set(candidates.map((c) => c.value.toLowerCase()));

			const cmdMeta = commandLookup.get(firstToken); if (firstToken !== "model" && firstToken !== "thinking") {
				const canonicalName = cmdMeta?.name ?? firstToken; const parentDesc = (cmdMeta?.description ?? "command").replace(/\s+/g, " ").trim(); let liveItems: AutocompleteItem[] = []; if (cmdMeta && typeof cmdMeta.getArgumentCompletions === "function") {
					liveItems = this.readArgumentCompletionsSync(canonicalName, cmdMeta.getArgumentCompletions, argRaw);
				} else if (this.piProvider) {
					const dynKey = `${firstToken}\0${argRaw}`; liveItems = this.providerDynamicCache.get(dynKey) ?? []; this.triggerDynamicProviderProbe(canonicalName, argRaw);
				}
				for (const item of liveItems) {
					const rawVal = item.value ?? ""; const trimmedVal = rawVal.trim(); if (!trimmedVal) continue; const fullValue = trimmedVal.toLowerCase().startsWith(parentPrefix) ? trimmedVal : `/${canonicalName} ${trimmedVal}`; const key = fullValue.toLowerCase(); if (seenSubValues.has(key)) continue; seenSubValues.add(key); const subDesc = (item.description ?? "").replace(/\s+/g, " ").trim() || parentDesc; const labelText = (item.label ?? "").trim(); candidates.push({
						value: fullValue, label: fullValue, description: subDesc, kind: "command", primaryLower: `${canonicalName} ${trimmedVal}`.toLowerCase(), labelLower: fullValue.toLowerCase(), searchLower: `${canonicalName} ${trimmedVal} ${labelText} ${subDesc}`.toLowerCase(), ...(rawVal.endsWith(" ") ? { trailingSpace: true } : {}),
					});
				}
			}

			if (!argTrimmed) {
				return candidates
					.slice(0, limit)
					.map((e, i) => ({
						value: e.value, label: e.label, description: e.description, kind: e.kind, score: i, ...(e.trailingSpace ? { trailingSpace: true } : {}),
					}));
			}

			const argTokens = argTrimmed.split(/[\s/:]+/).filter(Boolean); const exactFull = `/${firstToken} ${argTrimmed}`; const scored: FuzzyCommandSuggestion[] = []; for (const entry of candidates) {
				const argPart = entry.value.slice(parentPrefix.length).toLowerCase(); const argScopedEntry: IndexedEntry = { ...entry, primaryLower: argPart, labelLower: argPart }; const score = scoreTokens(argTokens, argScopedEntry); if (score !== null) {
					const exactBonus = entry.value.toLowerCase() === exactFull ? -500 : 0; const deeperBonus = argRaw.endsWith(" ") && entry.value.toLowerCase().startsWith(`${exactFull} `) ? -600 : 0; scored.push({
						value: entry.value, label: entry.label, description: entry.description, kind: entry.kind, score: score + exactBonus + deeperBonus, ...(entry.trailingSpace ? { trailingSpace: true } : {}),
					});
				}
			}
			scored.sort((a, b) => a.score - b.score || a.label.localeCompare(b.label)); return scored.slice(0, limit);
		}

		const tokens = cleanQuery.split(/[\s/:]+/).filter(Boolean); if (tokens.length === 0) {
			return entries
				.slice(0, limit)
				.map((e, i) => ({
					value: e.value, label: e.label, description: e.description, kind: e.kind, score: i, ...(e.trailingSpace ? { trailingSpace: true } : {}),
				}));
		}

		const exactSlash = `/${cleanQuery}`; const subcommandPrefix = `/${cleanQuery} `; const scored: FuzzyCommandSuggestion[] = []; for (const entry of entries) {
			const score = scoreTokens(tokens, entry); if (score !== null) {
				const valueLower = entry.value.toLowerCase(); const exactBonus = valueLower === exactSlash ? -500 : 0; const subGroupBonus = valueLower.startsWith(subcommandPrefix) ? -30 : 0; const nsPrefixBonus = cleanQuery.includes(":") && valueLower.startsWith(exactSlash) ? -250 : 0; const baseSkillBonus = entry.kind === "skill" && !valueLower.includes(" ") ? -50 : 0; scored.push({
					value: entry.value, label: entry.label, description: entry.description, kind: entry.kind, score: score + exactBonus + subGroupBonus + nsPrefixBonus + baseSkillBonus, ...(entry.trailingSpace ? { trailingSpace: true } : {}),
				});
			}
		}

		scored.sort((a, b) => a.score - b.score || a.label.localeCompare(b.label)); return scored.slice(0, limit);
	}

	searchCheckpointRefs(query: string, limit = 8): FuzzyCommandSuggestion[] {
		const clean = query.trim().toLowerCase(); const checkpoints = [...this.source.getCheckpoints()].reverse(); const out: FuzzyCommandSuggestion[] = [];

		for (const ckpt of checkpoints) {
			const haystack = `${ckpt.id} ${ckpt.title} ${ckpt.summary ?? ""}`.toLowerCase(); if (!clean) {
				out.push({ value: `@${ckpt.id}`, label: `@${ckpt.id}`, description: ckpt.title, kind: "checkpoint", score: -ckpt.index }); continue;
			}
			const hit = rawFuzzyScore(clean, haystack); if (hit !== null) {
				const idBonus = ckpt.id.toLowerCase().includes(clean) ? -80 : 0; out.push({ value: `@${ckpt.id}`, label: `@${ckpt.id}`, description: ckpt.title, kind: "checkpoint", score: hit + idBonus });
			}
		}

		out.sort((a, b) => a.score - b.score); return out.slice(0, limit);
	}

	searchFiles(rawQuery: string, options?: { isQuoted?: boolean; limit?: number }): FuzzyCommandSuggestion[] {
		const cwd = this.source.getCwd?.(); if (!cwd) return []; return this.fileIndex.search(cwd, rawQuery, options);
	}

	private describePreset(p: SubagentPreset): string {
		const modelDisp = p.model || "inherit"; const extras: string[] = []; if (p.skills.length > 0) {
			extras.push(`${p.skills.length} skill${p.skills.length === 1 ? "" : "s"}`);
		}
		if (p.tools.length > 0) {
			extras.push(`${p.tools.length} tool${p.tools.length === 1 ? "" : "s"}`);
		}
		if (p.mcpServers.length > 0) {
			extras.push(`${p.mcpServers.length} mcp`);
		}
		return `${modelDisp} (${p.thinking})${extras.length > 0 ? ` · ${extras.join(", ")}` : ""}`;
	}

	searchPresets(rawQuery: string, limit = 10): FuzzyCommandSuggestion[] {
		const presets = this.source.getPresets?.() ?? []; if (presets.length === 0) return []; const clean = rawQuery.trim().toLowerCase();

		if (!clean) {
			return presets
				.slice(0, limit)
				.map((p, i) => ({ value: `@${p.name}`, label: `@${p.name}`, description: this.describePreset(p), kind: "preset" as const, score: i }));
		}

		const scored: FuzzyCommandSuggestion[] = []; for (const p of presets) {
			const nameLower = p.name.toLowerCase(); const modelFull = p.model.toLowerCase(); const slashIdx = modelFull.lastIndexOf("/"); const modelShort = slashIdx >= 0 ? modelFull.slice(slashIdx + 1) : modelFull;

			const nameScore = rawFuzzyScore(clean, nameLower); let best: number | null = null; if (nameLower === clean) best = -225; else if (nameLower.startsWith(clean)) best = -145 + (nameLower.length - clean.length) * 0.5; else if (nameLower.includes(clean)) best = -95 + nameLower.indexOf(clean) * 1.5; else if (nameScore !== null) best = nameScore - 35;

			if (modelFull) {
				if (modelShort === clean || modelFull === clean) {
					best = Math.min(best ?? Infinity, -160);
				} else if (modelShort.startsWith(clean) || modelFull.startsWith(clean)) {
					best = Math.min(best ?? Infinity, -115 + Math.max(0, modelShort.length - clean.length) * 0.4);
				} else {
					const mIdx = modelFull.indexOf(clean); if (mIdx >= 0) {
						best = Math.min(best ?? Infinity, -75 + mIdx * 0.6);
					} else {
						const mHit = rawFuzzyScore(clean, modelFull); if (mHit !== null) best = Math.min(best ?? Infinity, mHit + 5);
					}
				}
			}

			const metaBag = [p.thinking, ...p.skills, ...p.tools, ...p.mcpServers].join(" ").toLowerCase(); if (metaBag.includes(clean)) {
				best = Math.min(best ?? Infinity, -45);
			}

			if (best !== null) {
				scored.push({ value: `@${p.name}`, label: `@${p.name}`, description: this.describePreset(p), kind: "preset", score: best });
			}
		}

		scored.sort((a, b) => a.score - b.score || a.label.localeCompare(b.label)); return scored.slice(0, limit);
	}

	searchSkills(rawQuery: string, limit = 10): FuzzyCommandSuggestion[] {
		const skills = this.source.getSkills?.() ?? []; if (skills.length === 0) return []; return searchSkillTagSuggestions(skills, rawQuery, { limit });
	}

	setAutoRecallThread(enabled: boolean): void {
		this.autoRecallOverride = enabled;
	}

	isAutoRecallEnabled(): boolean {
		return this.autoRecallOverride ?? this.source?.getAutoRecallThread?.() ?? false;
	}

	searchThreads(rawQuery: string, limit = 10, autoRecallOverride?: boolean): FuzzyCommandSuggestion[] {
		const threads = this.source?.getThreads?.() ?? []; if (threads.length === 0) return []; const autoRecall = autoRecallOverride ?? this.isAutoRecallEnabled(); return searchThreadTagSuggestions(threads, rawQuery, { limit, autoRecall });
	}

	searchHandoffs(rawQuery: string, limit = 10): FuzzyCommandSuggestion[] {
		const checkpoints = this.source?.getCheckpoints?.() ?? []; return searchHandoffSuggestions(rawQuery, checkpoints, { limit });
	}

	searchAtReferences(rawToken: string, limit = 10): FuzzyCommandSuggestion[] {
		const parsed = extractAtTokenBeforeCursor(rawToken); const query = parsed ? parsed.query : rawToken.replace(/^@"?/, ""); const isQuoted = parsed ? parsed.isQuoted : rawToken.startsWith('@"'); const cwd = this.source.getCwd?.();

		if (!isQuoted && isExplicitSkillTagQuery(query)) {
			return this.searchSkills(query, limit);
		}

		if (!isQuoted && isExplicitThreadTagQuery(query)) {
			return this.searchThreads(query, limit);
		}

		if (!isQuoted && /^preset:/i.test(query)) {
			return this.searchPresets(query.slice("preset:".length), limit);
		}

		if (!isQuoted && /^handoff:/i.test(query)) {
			return this.searchHandoffs(query, limit);
		}

		if (!isQuoted && shouldSearchThreadsForAtQuery(query)) {
			const threadHits = this.searchThreads(query, Math.max(4, limit - 2)); const skillHits = this.searchSkills(query, 3); if (threadHits.length > 0 || skillHits.length > 0) {
				return [...threadHits, ...skillHits].slice(0, limit);
			}
		}

		const isPathScoped = isQuoted || query.startsWith("./") || query.startsWith("~/") || query === "~" || query.includes("/") || query.includes("\\");

		if (isPathScoped) {
			return cwd ? this.fileIndex.search(cwd, query, { isQuoted, limit }) : [];
		}

		const presetMatches = this.searchPresets(query, limit); const skills = this.source.getSkills?.() ?? []; const skillMatches = skills.length > 0 && shouldSearchSkillsForAtQuery(query) ? searchSkillTagSuggestions(skills, query, { limit }) : []; const fileMatches = cwd ? this.fileIndex.search(cwd, query, { isQuoted, limit }) : [];

		if (!query) {
			if (presetMatches.length === 0 && skillMatches.length === 0 && fileMatches.length === 0) {
				return cwd ? [] : this.searchCheckpointRefs("", limit);
			}
			if (presetMatches.length === 0) {
				if (fileMatches.length === 0 && !cwd) {
					return mergeAtSuggestions({ query: "", fileMatches: this.searchCheckpointRefs("", limit), skillMatches, limit });
				}
				return mergeAtSuggestions({ query: "", fileMatches, skillMatches, limit });
			}
			if (skillMatches.length === 0) {
				if (fileMatches.length === 0) return presetMatches.slice(0, limit); const minFiles = Math.min(fileMatches.length, Math.max(2, Math.floor(limit / 2))); const presetCap = Math.min(presetMatches.length, Math.max(1, limit - minFiles)); const chosenPresets = presetMatches.slice(0, presetCap); const remaining = Math.max(0, limit - chosenPresets.length); return [...chosenPresets, ...fileMatches.slice(0, remaining)];
			}
			if (fileMatches.length === 0) {
				const presetCap = Math.min(presetMatches.length, Math.max(1, Math.ceil(limit / 2))); const chosenPresets = presetMatches.slice(0, presetCap); const chosenSkills = skillMatches.slice(0, Math.max(0, limit - chosenPresets.length)); return [...chosenPresets, ...chosenSkills];
			}

			const minFiles = Math.min(fileMatches.length, Math.max(2, Math.floor(limit * 0.45))); const nonFileBudget = Math.max(2, limit - minFiles); let presetCap = Math.min(presetMatches.length, Math.max(1, Math.ceil(nonFileBudget / 2))); let skillCap = Math.min(skillMatches.length, Math.max(1, nonFileBudget - presetCap)); let slack = nonFileBudget - presetCap - skillCap; if (slack > 0 && presetMatches.length > presetCap) {
				const add = Math.min(slack, presetMatches.length - presetCap); presetCap += add; slack -= add;
			}
			if (slack > 0 && skillMatches.length > skillCap) {
				const add = Math.min(slack, skillMatches.length - skillCap); skillCap += add; slack -= add;
			}
			const chosenPresets = presetMatches.slice(0, presetCap); const chosenSkills = skillMatches.slice(0, skillCap); const fileCap = Math.max(0, limit - chosenPresets.length - chosenSkills.length); const chosenFiles = fileMatches.slice(0, fileCap); return [...chosenPresets, ...chosenFiles, ...chosenSkills].slice(0, limit);
		}

		if (/^c\d/i.test(query)) {
			const ckptMatches = this.searchCheckpointRefs(query, Math.min(4, limit)); if (ckptMatches.length > 0) {
				const seen = new Set(ckptMatches.map((m) => m.value)); const rest = [...presetMatches, ...skillMatches, ...fileMatches].sort((a, b) => a.score - b.score || a.label.localeCompare(b.label)); const merged = [...ckptMatches]; for (const item of rest) {
					if (!seen.has(item.value)) {
						seen.add(item.value); merged.push(item);
					}
				}
				return merged.slice(0, limit);
			}
		}

		const handoffMatches = query.length >= 2 ? this.searchHandoffs(query, limit) : [];

		if (handoffMatches.length > 0 || presetMatches.length > 0 || skillMatches.length > 0 || fileMatches.length > 0) {
			const seen = new Set<string>(); const combined: FuzzyCommandSuggestion[] = []; for (const item of [...handoffMatches, ...presetMatches, ...skillMatches, ...fileMatches]) {
				if (seen.has(item.value)) continue; seen.add(item.value); combined.push(item);
			}
			combined.sort((a, b) => a.score - b.score || a.label.localeCompare(b.label)); const top = combined.slice(0, limit);

			const bucketOf = (m: FuzzyCommandSuggestion): "handoff" | "preset" | "skill" | "file" => {
				if (m.value.startsWith("@handoff") || m.kind === "thread" || m.kind === "checkpoint") {
					return "handoff";
				}
				if (m.kind === "preset") return "preset"; if (m.kind === "skill") return "skill"; return "file";
			}; const required: Array<{ bucket: "handoff" | "preset" | "skill" | "file"; first: FuzzyCommandSuggestion }> = []; if (handoffMatches.length > 0) required.push({ bucket: "handoff", first: handoffMatches[0]! }); if (presetMatches.length > 0) required.push({ bucket: "preset", first: presetMatches[0]! }); if (fileMatches.length > 0) required.push({ bucket: "file", first: fileMatches[0]! }); if (skillMatches.length > 0) required.push({ bucket: "skill", first: skillMatches[0]! });

			for (const req of required) {
				if (top.length < required.length) break; if (top.some((m) => bucketOf(m) === req.bucket)) continue; const counts = new Map<string, number>(); for (const m of top) {
					const b = bucketOf(m); counts.set(b, (counts.get(b) ?? 0) + 1);
				}
				for (let idx = top.length - 1; idx >= 0; idx--) {
					const b = bucketOf(top[idx]!); if ((counts.get(b) ?? 0) > 1) {
						top[idx] = req.first; break;
					}
				}
			}
			return top;
		}

		return this.searchCheckpointRefs(query, limit);
	}

	wrapPiAutocompleteProvider(current: AutocompleteProvider): AutocompleteProvider {
		this.piProvider = current; const gen = ++this.providerGeneration; this.providerSubcommandCache.clear(); this.providerDynamicCache.clear(); this.pendingDynamicProbes.clear();

		const rawCommands = (current as unknown as { commands?: unknown }).commands; if (Array.isArray(rawCommands)) {
			const extracted: CommandCandidate[] = []; for (const entry of rawCommands) {
				if (!entry || typeof entry !== "object") continue; const rec = entry as Record<string, unknown>; const name = typeof rec.name === "string" ? rec.name : typeof rec.value === "string" ? rec.value : undefined; if (!name) continue; extracted.push({
					name, description: typeof rec.description === "string" ? rec.description : undefined, argumentHint: typeof rec.argumentHint === "string" ? rec.argumentHint : undefined, getArgumentCompletions: typeof rec.getArgumentCompletions === "function" ? (rec.getArgumentCompletions as ArgumentCompletionsFn) : undefined,
				});
			}
			this.setPiProviderCommands(extracted);
		} else {
			this.setPiProviderCommands([]); void this.probeProviderSubcommands(current, gen);
		}

		return {
			triggerCharacters: Array.from(new Set([...(current.triggerCharacters ?? []), "/", "@"])), getSuggestions: async (
				lines: string[], cursorLine: number, cursorCol: number, options: { signal: AbortSignal; force?: boolean },
			): Promise<AutocompleteSuggestions | null> => {
				const line = lines[cursorLine] ?? ""; const beforeCursor = line.slice(0, cursorCol);

				if (cursorLine === 0 && beforeCursor.startsWith("/")) {
					const hits = this.searchSlash(beforeCursor, 32); if (hits.length > 0) {
						const trimmed = beforeCursor.trim().toLowerCase(); if (beforeCursor.includes(" ") && hits.length === 1 && hits[0]!.value.toLowerCase() === trimmed && !hits[0]!.trailingSpace) {
							return null;
						}
						return {
							prefix: beforeCursor, items: hits.map<AutocompleteItem>((h) => ({ value: h.trailingSpace ? `${h.value} ` : h.value, label: h.label, description: h.description })),
						};
					}
					return null;
				}

				const skillMatch = beforeCursor.match(/(?:^|\s)(@skill:[^\s"]*)$/i); if (skillMatch) {
					const token = skillMatch[1] ?? "@skill:"; const hits = this.searchSkills(token.slice(1), 10); if (hits.length > 0) {
						return { prefix: token, items: hits.map<AutocompleteItem>((h) => ({ value: h.value, label: h.label, description: h.description })) };
					}
				}

				const threadMatch = beforeCursor.match(/(?:^|\s)(@(?:thread|t|recall):[^\s"]*)$/i); if (threadMatch) {
					const token = threadMatch[1] ?? "@thread:"; const hits = this.searchThreads(token.slice(1), 10); if (hits.length > 0) {
						return { prefix: token, items: hits.map<AutocompleteItem>((h) => ({ value: h.value, label: h.label, description: h.description })) };
					}
				}

				const handoffMatch = beforeCursor.match(/(?:^|\s)(@handoff:[^\s"]*)$/i); if (handoffMatch) {
					const token = handoffMatch[1] ?? "@handoff:"; const hits = this.searchHandoffs(token.slice(1), 10); if (hits.length > 0) {
						return { prefix: token, items: hits.map<AutocompleteItem>((h) => ({ value: h.value, label: h.label, description: h.description })) };
					}
				}

				const ckptMatch = beforeCursor.match(/(?:^|\s)(@c\d+[0-9a-zA-Z_-]*)$/); if (ckptMatch) {
					const token = ckptMatch[1] ?? "@"; const hits = this.searchCheckpointRefs(token.slice(1), 8); if (hits.length > 0) {
						return { prefix: token, items: hits.map<AutocompleteItem>((h) => ({ value: h.value, label: h.label, description: h.description })) };
					}
				}

				const atMatch = extractAtTokenBeforeCursor(beforeCursor); if (atMatch && !atMatch.isQuoted && !atMatch.query.includes("/") && !atMatch.query.startsWith("./") && !atMatch.query.startsWith("~/")) {
					const handoffHits = atMatch.query.length >= 2 ? this.searchHandoffs(atMatch.query, 4) : []; const presetHits = this.searchPresets(atMatch.query, 4); const skillHits = shouldSearchSkillsForAtQuery(atMatch.query) ? this.searchSkills(atMatch.query, 4) : []; if (handoffHits.length > 0 || presetHits.length > 0 || skillHits.length > 0) {
						const base = await current.getSuggestions(lines, cursorLine, cursorCol, options); const extraItems: AutocompleteItem[] = [
							...handoffHits.map((h) => ({ value: h.value, label: h.label, description: `[HANDOFF] ${h.description}` })), ...presetHits.map((h) => ({ value: h.value, label: h.label, description: `[AGENT] ${h.description}` })), ...skillHits.map((h) => ({ value: h.value, label: h.label, description: `[SKILL] ${h.description}` })),
						]; const baseItems = base?.items ?? []; const seen = new Set(extraItems.map((i) => i.value)); const merged = [...extraItems, ...baseItems.filter((i) => !seen.has(i.value))]; return { prefix: base?.prefix ?? atMatch.token, items: merged };
					}
				}

				return current.getSuggestions(lines, cursorLine, cursorCol, options);
			}, applyCompletion: (lines, cursorLine, cursorCol, item, prefix) => {
				const line = lines[cursorLine] ?? ""; if (prefix.startsWith("/") && cursorLine === 0) {
					const nextLine = item.value + line.slice(cursorCol); const nextLines = [...lines]; nextLines[cursorLine] = nextLine; return { lines: nextLines, cursorLine, cursorCol: item.value.length };
				}
				if (
					/^@(?:skill|thread|t|recall|handoff):/i.test(prefix) ||
					item.value.startsWith("@skill:") ||
					item.value.startsWith("@thread:") ||
					item.value.startsWith("@recall:") ||
					item.value === "@handoff" ||
					item.value.startsWith("@handoff:")
				) {
					const prefixStart = Math.max(0, cursorCol - prefix.length); const after = line.slice(cursorCol); const spacer = after.startsWith(" ") ? "" : " "; const inserted = `${item.value}${spacer}`; const nextLines = [...lines]; nextLines[cursorLine] = line.slice(0, prefixStart) + inserted + after; return { lines: nextLines, cursorLine, cursorCol: prefixStart + inserted.length };
				}
				return current.applyCompletion(lines, cursorLine, cursorCol, item, prefix);
			}, shouldTriggerFileCompletion: (lines, cursorLine, cursorCol) => current.shouldTriggerFileCompletion?.(lines, cursorLine, cursorCol) ?? true,
		};
	}
}
