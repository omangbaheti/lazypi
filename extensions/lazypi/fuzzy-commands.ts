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
import { searchHandoffSuggestions } from "./handoff.ts";
import {
	isExplicitThreadTagQuery,
	searchThreadTagSuggestions,
	shouldSearchThreadsForAtQuery,
} from "./thread-tags.ts";
import type {
	Checkpoint,
	FuzzyCommandSuggestion,
	ManagedSkill,
	SubagentPreset,
	ThreadNode,
} from "./types.ts";

export interface ModelCandidate {
	provider: string;
	id: string;
	name?: string;
}

export type ArgumentCompletionsFn = (
	argumentPrefix: string,
) => AutocompleteItem[] | null | Promise<AutocompleteItem[] | null>;

export interface CommandCandidate {
	name: string;
	description?: string;
	source?: string;
	argumentHint?: string;
	getArgumentCompletions?: ArgumentCompletionsFn;
}

export interface FuzzyCommandSource {
	getCommands(): CommandCandidate[];
	getModels(): ModelCandidate[];
	getCheckpoints(): Checkpoint[];
	getPresets?: () => readonly SubagentPreset[];
	getSkills?: () => ManagedSkill[];
	getThreads?: () => readonly ThreadNode[];
	getAutoRecallThread?: () => boolean;
	getCwd?: () => string;
	/** Called when async sub-command discovery completes so an open popup can refresh */
	onSuggestionsUpdated?: () => void;
}

export const LAZYPI_SUBCOMMANDS: ReadonlyArray<{ name: string; description: string }> = [
	{ name: "zen", description: "Toggle Zen mode (collapse sidebar to open-tui)" },
	{ name: "context", description: "Inspect context usage treemap in [4] Output" },
	{ name: "raw", description: "View full untruncated raw transcript" },
	{ name: "new", description: "Create a fresh parallel Pi thread (optional --worktree [name])" },
	{ name: "threads", description: "Focus [1] Threads tree (Active & History)" },
	{ name: "herdr-setup", description: "Hide Herdr sidebar & configure unified LazyPi keybinds" },
	{ name: "fork", description: "Fork active checkpoint into a parallel Pi session" },
	{ name: "forks", description: "Open Forks tree tab in [2] Checkpoints" },
	{ name: "checkpoints", description: "Focus [2] Checkpoints panel" },
	{ name: "off", description: "Disable LazyPi overlay and show native Pi TUI" },
	{ name: "on", description: "Re-enable LazyPi overlay" },
	{ name: "skills", description: "Focus Skills panel" },
	{ name: "plugins", description: "Focus Plugins panel" },
	{ name: "presets", description: "Open Subagent Presets configuration modal" },
	{ name: "mcp", description: "Focus MCP servers & tools panel" },
	{ name: "reload", description: "Refresh skills, plugins, and checkpoints" },
	{ name: "review", description: "Open Review view for diffs and PR inspection" },
	{ name: "kanban", description: "Open Kanban taskboard view" },
	{ name: "btw", description: "Open side-question (btw) view" },
	{ name: "handoff", description: "Handoff current thread to a fresh sibling session" },
	{ name: "workflows", description: "Open Workflows view" },
	{ name: "quota", description: "Inspect model quota and usage limits" },
	{ name: "apply-preset", description: "Apply a subagent preset to the active session" },
	{ name: "remote", description: "Manage remote sessions and control" },
	{ name: "emacs", description: "Open Emacs integration and keybindings" },
	{ name: "views", description: "Switch or list LazyPi views" },
];

const BUILTIN_SLASH_COMMANDS: Array<{ name: string; description: string }> = [
	{ name: "model", description: "Switch active model" },
	{ name: "thinking", description: "Set thinking budget (off/minimal/low/medium/high/xhigh)" },
	{ name: "lazypi", description: "Open or control LazyPi TUI" },
	...LAZYPI_SUBCOMMANDS.map((sub) => ({
		name: `lazypi ${sub.name}`,
		description: sub.description,
	})),
	{ name: "presets", description: "Configure subagent presets (@name)" },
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
	thread: -4,
	recall: -5,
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
	trailingSpace?: boolean;
}

export interface ExtractedSubcommand {
	value: string;
	trailingSpace?: boolean;
}

const LITERAL_SUBCMD_TOKEN_RE = /^[a-z][a-z0-9_-]*$/i;
const PLACEHOLDER_WORDS = new Set([
	"alias",
	"arg",
	"args",
	"branch",
	"cmd",
	"command",
	"commit",
	"count",
	"desc",
	"description",
	"dir",
	"file",
	"id",
	"index",
	"key",
	"level",
	"message",
	"model",
	"n",
	"name",
	"number",
	"path",
	"pattern",
	"prompt",
	"provider",
	"query",
	"ref",
	"runid",
	"server",
	"target",
	"task",
	"text",
	"title",
	"url",
	"value",
]);

const PROSE_VERB_STOPWORDS = new Set([
	"a",
	"an",
	"and",
	"cycles",
	"for",
	"from",
	"in",
	"into",
	"is",
	"of",
	"on",
	"opens",
	"or",
	"runs",
	"sets",
	"shows",
	"takes",
	"the",
	"to",
	"toggles",
	"uses",
	"with",
]);

function splitTopLevelPipes(text: string): string[] {
	const parts: string[] = [];
	let depthSquare = 0;
	let depthAngle = 0;
	let depthParen = 0;
	let start = 0;
	for (let i = 0; i < text.length; i++) {
		const ch = text[i]!;
		if (ch === "[") depthSquare++;
		else if (ch === "]" && depthSquare > 0) depthSquare--;
		else if (ch === "<") depthAngle++;
		else if (ch === ">" && depthAngle > 0) depthAngle--;
		else if (ch === "(") depthParen++;
		else if (ch === ")" && depthParen > 0) depthParen--;
		else if (ch === "|" && depthSquare === 0 && depthAngle === 0 && depthParen === 0) {
			parts.push(text.slice(start, i).trim());
			start = i + 1;
		}
	}
	parts.push(text.slice(start).trim());
	return parts.filter(Boolean);
}

function extractBalancedGroup(
	text: string,
	openIdx: number,
	openChar: string,
	closeChar: string,
): { inner: string; endIdx: number } | null {
	if (text[openIdx] !== openChar) return null;
	let depth = 0;
	for (let i = openIdx; i < text.length; i++) {
		const ch = text[i]!;
		if (ch === openChar) depth++;
		else if (ch === closeChar) {
			depth--;
			if (depth === 0) {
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
	const out: ExtractedSubcommand[] = [];
	const seen = new Set<string>();
	const emit = (value: string, trailingSpace = false) => {
		const clean = value.trim();
		if (!clean || seen.has(clean)) return;
		seen.add(clean);
		out.push(trailingSpace ? { value: clean, trailingSpace: true } : { value: clean });
	};

	const segments = splitTopLevelPipes(spec);
	let activeHead: string | undefined;
	let activeHeadSawOn = false;

	for (const rawSeg of segments) {
		const seg = rawSeg.trim();
		if (!seg) continue;

		// Placeholder-only branch like "<alias>" or "[runId]"
		if (seg.startsWith("<") || seg.startsWith("[")) {
			activeHead = undefined;
			activeHeadSawOn = false;
			continue;
		}

		// Single literal token (either a standalone subcommand or another value for activeHead)
		if (!/\s/.test(seg)) {
			if (!LITERAL_SUBCMD_TOKEN_RE.test(seg)) {
				activeHead = undefined;
				activeHeadSawOn = false;
				continue;
			}
			if (activeHead) {
				const full = prefix ? `${prefix} ${activeHead} ${seg}` : `${activeHead} ${seg}`;
				emit(full);
				if (activeHeadSawOn && seg.toLowerCase() === "off") {
					activeHead = undefined;
					activeHeadSawOn = false;
				}
			} else {
				emit(prefix ? `${prefix} ${seg}` : seg);
			}
			continue;
		}

		// Multi-part segment: "<head> <rest>"
		const spaceIdx = seg.search(/\s/);
		const head = seg.slice(0, spaceIdx).trim();
		const rest = seg.slice(spaceIdx + 1).trim();
		if (!LITERAL_SUBCMD_TOKEN_RE.test(head)) {
			activeHead = undefined;
			activeHeadSawOn = false;
			continue;
		}

		const headWithPrefix = prefix ? `${prefix} ${head}` : head;

		// Nested bracket group: e.g. "tools [hide|show <name>|reset]" or "artifacts [open <n|name>]"
		if (rest.startsWith("[")) {
			activeHead = undefined;
			activeHeadSawOn = false;
			emit(headWithPrefix);
			const group = extractBalancedGroup(rest, 0, "[", "]");
			if (group) {
				for (const nested of parseUsagePipeSpec(group.inner, headWithPrefix)) {
					emit(nested.value, nested.trailingSpace);
				}
			}
			continue;
		}

		// Angle-bracket argument placeholder: e.g. "model <alias>" or "timeout <1-1440|off>"
		if (rest.startsWith("<")) {
			activeHead = undefined;
			activeHeadSawOn = false;
			emit(headWithPrefix, true);
			continue;
		}

		// Literal second token: e.g. "readonly on" (followed by "|off") or "engine stream-json" (followed by "|acp")
		const restFirst = rest.split(/\s+/)[0] ?? "";
		const restHasPlaceholder = rest.includes("<") || rest.includes("[");
		if (LITERAL_SUBCMD_TOKEN_RE.test(restFirst)) {
			if (restHasPlaceholder) {
				activeHead = undefined;
				activeHeadSawOn = false;
				emit(`${headWithPrefix} ${restFirst}`, true);
			} else {
				activeHead = head;
				activeHeadSawOn = restFirst.toLowerCase() === "on";
				emit(`${headWithPrefix} ${restFirst}`);
			}
		} else {
			activeHead = undefined;
			activeHeadSawOn = false;
			emit(headWithPrefix, true);
		}
	}

	return out;
}

/**
 * Fallback parser that extracts documented sub-commands from a command's description
 * when the command does not implement Pi's `getArgumentCompletions` hook.
 */
export function extractSubcommandsFromDescription(
	cmdName: string,
	description: string,
): ExtractedSubcommand[] {
	const cleanName = cmdName.replace(/^\//, "").trim();
	if (!cleanName || !description) return [];

	const out: ExtractedSubcommand[] = [];
	const seen = new Set<string>();
	const add = (item: ExtractedSubcommand) => {
		const key = item.value.toLowerCase();
		if (!item.value || seen.has(key)) return;
		seen.add(key);
		out.push(item);
	};

	const escapedName = escapeRegExp(cleanName);

	// Pattern A: "/<cmd> [a|b|c|...]" or "/<cmd> {a|b|c}" or "/<cmd> <a|b|c>"
	// (requires at least one top-level "|" so single optional args like "[runId]" are ignored)
	const bracketRe = new RegExp(`/${escapedName}\\s+([\\[{<])`, "gi");
	for (const match of description.matchAll(bracketRe)) {
		const openChar = match[1]!;
		const closeChar = openChar === "[" ? "]" : openChar === "{" ? "}" : ">";
		const openIdx = (match.index ?? 0) + match[0].length - 1;
		const group = extractBalancedGroup(description, openIdx, openChar, closeChar);
		if (group && group.inner.includes("|")) {
			const parsed = parseUsagePipeSpec(group.inner);
			// For angle-bracket choices like "<name|off>" vs "<start|stop|status>",
			// skip if any branch is a placeholder word like "name"/"id"
			if (
				openChar === "<" &&
				(parsed.length < 2 ||
					parsed.some((p) => PLACEHOLDER_WORDS.has(p.value.toLowerCase())))
			) {
				continue;
			}
			for (const item of parsed) {
				add(item);
			}
		}
	}
	if (out.length > 0) return out;

	// Pattern B: "subcommand(s) (a | b | c)" or "/<cmd> (a|b|c)" or "/<cmd> a|b|c"
	const parenListRe = new RegExp(
		`(?:subcommands?\\s*|/${escapedName}\\s+)\\(([^()]+\\|[^()]+)\\)`,
		"gi",
	);
	for (const match of description.matchAll(parenListRe)) {
		for (const item of parseUsagePipeSpec(match[1] ?? "")) {
			add(item);
		}
	}
	const inlinePipeRe = new RegExp(
		`/${escapedName}\\s+([a-z][a-z0-9_-]*(?:\\s*\\|\\s*[a-z][a-z0-9_-]*)+)`,
		"gi",
	);
	for (const match of description.matchAll(inlinePipeRe)) {
		for (const item of parseUsagePipeSpec(match[1] ?? "")) {
			add(item);
		}
	}
	if (out.length > 0) return out;

	// Pattern C: explicit examples like "list agents: /subagent list"
	const exampleRe = new RegExp(`/${escapedName}\\s+([a-z][a-z0-9_-]*)(?=[\\s,;.)]|$)`, "g");
	for (const match of description.matchAll(exampleRe)) {
		const token = match[1] ?? "";
		if (token && !PROSE_VERB_STOPWORDS.has(token.toLowerCase())) {
			add({ value: token });
		}
	}

	return out;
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
	private piProvider: AutocompleteProvider | undefined;
	private providerGeneration = 0;
	private piProviderCommands: CommandCandidate[] = [];
	private readonly providerSubcommandCache = new Map<string, AutocompleteItem[]>();
	private readonly providerDynamicCache = new Map<string, AutocompleteItem[]>();
	private readonly pendingDynamicProbes = new Set<string>();
	private readonly asyncArgCache = new Map<string, AutocompleteItem[]>();
	private readonly pendingAsyncArgFetches = new Set<string>();
	private autoRecallOverride: boolean | undefined;

	constructor(source: FuzzyCommandSource) {
		this.source = source;
	}

	invalidateFileIndex(): void {
		this.fileIndex.invalidate();
	}

	/**
	 * Sync command metadata (including `getArgumentCompletions`) discovered from Pi's
	 * underlying `CombinedAutocompleteProvider`.
	 */
	setPiProviderCommands(commands: readonly CommandCandidate[]): void {
		this.piProviderCommands = [...commands];
		this.asyncArgCache.clear();
		this.pendingAsyncArgFetches.clear();
	}

	/**
	 * Probe Pi's AutocompleteProvider through its public `getSuggestions` contract so
	 * all built-in and extension command sub-commands are discovered even when other
	 * extensions wrap `addAutocompleteProvider` before LazyPi (hiding `.commands`).
	 */
	private async probeProviderSubcommands(
		provider: AutocompleteProvider,
		gen: number,
	): Promise<void> {
		const ac = new AbortController();
		let changed = false;

		// 1. Discover every command registered in Pi's provider chain via "/"
		const discoveredNames = new Set<string>();
		const extraCommands: CommandCandidate[] = [];
		try {
			const rootRes = await provider.getSuggestions(["/"], 0, 1, { signal: ac.signal });
			if (gen !== this.providerGeneration) return;
			if (rootRes?.items && Array.isArray(rootRes.items)) {
				for (const item of rootRes.items) {
					const rawName = (item.value || item.label || "").replace(/^\//, "").trim();
					if (!rawName || rawName.includes(" ")) continue;
					const lower = rawName.toLowerCase();
					discoveredNames.add(lower);
					extraCommands.push({
						name: rawName,
						description: typeof item.description === "string" ? item.description : undefined,
					});
				}
			}
		} catch {
			// ignore provider probe failures
		}

		if (gen !== this.providerGeneration) return;
		if (extraCommands.length > 0) {
			const existingByLower = new Map(
				this.piProviderCommands.map((c) => [c.name.replace(/^\//, "").toLowerCase(), c]),
			);
			for (const cmd of extraCommands) {
				const key = cmd.name.toLowerCase();
				if (!existingByLower.has(key)) {
					this.piProviderCommands.push(cmd);
					existingByLower.set(key, cmd);
					changed = true;
				}
			}
		}

		// Also include commands from source.getCommands() and built-in base commands
		for (const cmd of this.source.getCommands()) {
			const clean = cmd.name.replace(/^\//, "").trim().toLowerCase();
			if (clean && !clean.includes(" ")) discoveredNames.add(clean);
		}
		for (const cmd of BUILTIN_SLASH_COMMANDS) {
			if (!cmd.name.includes(" ")) discoveredNames.add(cmd.name.toLowerCase());
		}

		// 2. Probe "/<cmd> " for every non-skill, non-model, non-thinking command in parallel
		const namesToProbe = [...discoveredNames].filter(
			(name) =>
				!name.startsWith("skill:") &&
				name !== "model" &&
				name !== "thinking",
		);

		await Promise.allSettled(
			namesToProbe.map(async (cmdName) => {
				const line = `/${cmdName} `;
				try {
					const res = await provider.getSuggestions([line], 0, line.length, {
						signal: ac.signal,
					});
					if (gen !== this.providerGeneration) return;
					if (res?.items && Array.isArray(res.items) && res.items.length > 0) {
						this.providerSubcommandCache.set(cmdName, res.items);
						changed = true;
					}
				} catch {
					// ignore individual command probe errors
				}
			}),
		);

		if (gen === this.providerGeneration && changed) {
			this.source.onSuggestionsUpdated?.();
		}
	}

	private triggerDynamicProviderProbe(cmdName: string, argRaw: string): void {
		const provider = this.piProvider;
		if (!provider) return;
		const key = `${cmdName.toLowerCase()}\0${argRaw}`;
		if (this.providerDynamicCache.has(key) || this.pendingDynamicProbes.has(key)) return;
		this.pendingDynamicProbes.add(key);
		const gen = this.providerGeneration;
		const line = `/${cmdName} ${argRaw}`;
		const ac = new AbortController();
		void Promise.resolve(provider.getSuggestions([line], 0, line.length, { signal: ac.signal }))
			.then((res) => {
				this.pendingDynamicProbes.delete(key);
				if (gen !== this.providerGeneration) return;
				const items = Array.isArray(res?.items) ? res.items : [];
				this.providerDynamicCache.set(key, items);
				if (items.length > 0) {
					this.source.onSuggestionsUpdated?.();
				}
			})
			.catch(() => {
				this.pendingDynamicProbes.delete(key);
			});
	}

	private readArgumentCompletionsSync(
		cmdName: string,
		fn: ArgumentCompletionsFn,
		argPrefix: string,
	): AutocompleteItem[] {
		const cacheKey = `${cmdName.toLowerCase()}\0${argPrefix}`;
		try {
			const res = fn(argPrefix);
			if (!res) return [];
			if (Array.isArray(res)) {
				return res;
			}
			if (typeof (res as Promise<AutocompleteItem[] | null>).then === "function") {
				if (!this.pendingAsyncArgFetches.has(cacheKey)) {
					this.pendingAsyncArgFetches.add(cacheKey);
					void Promise.resolve(res)
						.then((items) => {
							this.pendingAsyncArgFetches.delete(cacheKey);
							if (Array.isArray(items)) {
								this.asyncArgCache.set(cacheKey, items);
								if (items.length > 0) {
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
		} catch {
			// Ignore misbehaving extension completion providers
		}
		return [];
	}

	private buildIndex(): {
		entries: IndexedEntry[];
		baseCommandNames: Set<string>;
		commandLookup: Map<string, CommandCandidate>;
	} {
		const entries: IndexedEntry[] = [];
		const seenValues = new Set<string>();
		const baseCommandNames = new Set<string>();
		const commandsWithSubcommands = new Set<string>();

		const push = (
			value: string,
			label: string,
			description: string,
			kind: FuzzyCommandSuggestion["kind"],
			primaryKey: string,
			searchText: string,
			trailingSpace?: boolean,
		) => {
			if (seenValues.has(value)) return;
			seenValues.add(value);
			const body = value.startsWith("/") ? value.slice(1) : value;
			const spaceIdx = body.indexOf(" ");
			if (spaceIdx === -1) {
				baseCommandNames.add(body.toLowerCase());
			} else {
				const parent = body.slice(0, spaceIdx).toLowerCase();
				baseCommandNames.add(parent);
				commandsWithSubcommands.add(parent);
			}
			entries.push({
				value,
				label,
				description,
				kind,
				primaryLower: primaryKey.toLowerCase(),
				labelLower: label.toLowerCase(),
				searchLower: searchText.toLowerCase(),
				...(trailingSpace ? { trailingSpace: true } : {}),
			});
		};

		// 1. Built-in commands (including LazyPi sub-commands with rich descriptions)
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

		// 2. Merge Pi commands from both source.getCommands() and Pi's CombinedAutocompleteProvider
		//    so every built-in and extension command's getArgumentCompletions hook is available.
		const mergedCommands: CommandCandidate[] = [];
		const commandLookup = new Map<string, CommandCandidate>();
		const upsertCommand = (raw: CommandCandidate) => {
			const cleanName = raw.name.replace(/^\//, "").trim();
			if (!cleanName) return;
			const key = cleanName.toLowerCase();
			const existing = commandLookup.get(key);
			if (existing) {
				if (!existing.description && raw.description) existing.description = raw.description;
				if (!existing.source && raw.source) existing.source = raw.source;
				if (!existing.argumentHint && raw.argumentHint) existing.argumentHint = raw.argumentHint;
				if (!existing.getArgumentCompletions && raw.getArgumentCompletions) {
					existing.getArgumentCompletions = raw.getArgumentCompletions;
				}
				return;
			}
			const copy: CommandCandidate = {
				name: cleanName,
				description: raw.description,
				source: raw.source,
				argumentHint: raw.argumentHint,
				getArgumentCompletions: raw.getArgumentCompletions,
			};
			commandLookup.set(key, copy);
			mergedCommands.push(copy);
		};

		for (const cmd of this.source.getCommands()) {
			upsertCommand(cmd);
		}
		for (const cmd of this.piProviderCommands) {
			upsertCommand(cmd);
		}

		// 2b. Index dynamic commands + all of their sub-commands
		for (const cmd of mergedCommands) {
			const cleanName = cmd.name;
			const lowerName = cleanName.toLowerCase();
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

			// Skip specialized/non-subcommand categories (model & thinking are richly expanded below)
			if (isSkill || kind === "prompt" || lowerName === "model" || lowerName === "thinking") {
				continue;
			}

			// Source A (authoritative): command's getArgumentCompletions("") or probed provider completions
			let addedFromHook = false;
			const hookItems =
				typeof cmd.getArgumentCompletions === "function"
					? this.readArgumentCompletionsSync(cleanName, cmd.getArgumentCompletions, "")
					: (this.providerSubcommandCache.get(lowerName) ?? []);
			for (const item of hookItems) {
				const rawVal = item.value ?? "";
				const trimmedVal = rawVal.trim();
				if (!trimmedVal) continue;
				const fullValue = trimmedVal.startsWith(`/${cleanName} `)
					? trimmedVal
					: `/${cleanName} ${trimmedVal}`;
				const subDesc = (item.description ?? "").replace(/\s+/g, " ").trim() || cleanDesc;
				const labelText = (item.label ?? "").trim();
				push(
					fullValue,
					fullValue,
					subDesc,
					"command",
					`${cleanName} ${trimmedVal}`,
					`${cleanName} ${trimmedVal} ${labelText} ${subDesc}`,
					rawVal.endsWith(" "),
				);
				addedFromHook = true;
			}

			// Source B (fallback): documented sub-commands in argumentHint or description
			if (!addedFromHook && !commandsWithSubcommands.has(lowerName)) {
				const fallbackText = [
					cmd.argumentHint ? `/${cleanName} ${cmd.argumentHint}` : "",
					cleanDesc,
				]
					.filter(Boolean)
					.join(" ");
				if (fallbackText) {
					for (const sub of extractSubcommandsFromDescription(cleanName, fallbackText)) {
						const fullValue = `/${cleanName} ${sub.value}`;
						push(
							fullValue,
							fullValue,
							cleanDesc,
							"command",
							`${cleanName} ${sub.value}`,
							`${cleanName} ${sub.value} ${cleanDesc}`,
							sub.trailingSpace,
						);
					}
				}
			}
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

		return { entries, baseCommandNames, commandLookup };
	}

	/**
	 * Fuzzy-search slash commands, sub-commands, & parameterized shortcuts (models, skills, thinking).
	 * Input `rawInput` starts with `/`, e.g. `/neo` -> `/model gemini-4-neon`,
	 * `/hunk` -> `/hunk` + `/hunk config`, `/hunk ` -> `/hunk config`.
	 */
	searchSlash(rawInput: string, limit = 10): FuzzyCommandSuggestion[] {
		if (!rawInput.startsWith("/")) return [];
		const { entries, baseCommandNames, commandLookup } = this.buildIndex();
		const body = rawInput.slice(1);
		const cleanQuery = body.trim().toLowerCase();

		if (!cleanQuery) {
			return entries.slice(0, limit).map((e, i) => ({
				value: e.value,
				label: e.label,
				description: e.description,
				kind: e.kind,
				score: i,
				...(e.trailingSpace ? { trailingSpace: true } : {}),
			}));
		}

		// When the user has already typed a complete known base command followed by whitespace
		// (e.g. "/hunk ", "/hunk config", "/mcp login ", "/name my title"), scope completions
		// exclusively to that command's sub-commands/arguments — NEVER suggest the bare parent
		// command, which would strip the user's typed arguments on Enter!
		const firstSpaceIdx = body.search(/\s/);
		const firstToken = (firstSpaceIdx >= 0 ? body.slice(0, firstSpaceIdx) : body).toLowerCase();
		if (firstSpaceIdx >= 0 && firstToken.length > 0 && baseCommandNames.has(firstToken)) {
			const argRaw = body.slice(firstSpaceIdx + 1);
			const argTrimmed = argRaw.trim().toLowerCase();
			const parentPrefix = `/${firstToken} `;

			// Gather pre-indexed sub-commands for this command
			const candidates: IndexedEntry[] = entries.filter((e) =>
				e.value.toLowerCase().startsWith(parentPrefix),
			);
			const seenSubValues = new Set(candidates.map((c) => c.value.toLowerCase()));

			// Merge live dynamic completions for nested arguments (e.g. "/mcp login <server>")
			const cmdMeta = commandLookup.get(firstToken);
			if (firstToken !== "model" && firstToken !== "thinking") {
				const canonicalName = cmdMeta?.name ?? firstToken;
				const parentDesc = (cmdMeta?.description ?? "command").replace(/\s+/g, " ").trim();
				let liveItems: AutocompleteItem[] = [];
				if (cmdMeta && typeof cmdMeta.getArgumentCompletions === "function") {
					liveItems = this.readArgumentCompletionsSync(
						canonicalName,
						cmdMeta.getArgumentCompletions,
						argRaw,
					);
				} else if (this.piProvider) {
					const dynKey = `${firstToken}\0${argRaw}`;
					liveItems = this.providerDynamicCache.get(dynKey) ?? [];
					this.triggerDynamicProviderProbe(canonicalName, argRaw);
				}
				for (const item of liveItems) {
					const rawVal = item.value ?? "";
					const trimmedVal = rawVal.trim();
					if (!trimmedVal) continue;
					const fullValue = trimmedVal.toLowerCase().startsWith(parentPrefix)
						? trimmedVal
						: `/${canonicalName} ${trimmedVal}`;
					const key = fullValue.toLowerCase();
					if (seenSubValues.has(key)) continue;
					seenSubValues.add(key);
					const subDesc = (item.description ?? "").replace(/\s+/g, " ").trim() || parentDesc;
					const labelText = (item.label ?? "").trim();
					candidates.push({
						value: fullValue,
						label: fullValue,
						description: subDesc,
						kind: "command",
						primaryLower: `${canonicalName} ${trimmedVal}`.toLowerCase(),
						labelLower: fullValue.toLowerCase(),
						searchLower: `${canonicalName} ${trimmedVal} ${labelText} ${subDesc}`.toLowerCase(),
						...(rawVal.endsWith(" ") ? { trailingSpace: true } : {}),
					});
				}
			}

			if (!argTrimmed) {
				return candidates.slice(0, limit).map((e, i) => ({
					value: e.value,
					label: e.label,
					description: e.description,
					kind: e.kind,
					score: i,
					...(e.trailingSpace ? { trailingSpace: true } : {}),
				}));
			}

			const argTokens = argTrimmed.split(/[\s/:]+/).filter(Boolean);
			const exactFull = `/${firstToken} ${argTrimmed}`;
			const scored: FuzzyCommandSuggestion[] = [];
			for (const entry of candidates) {
				const argPart = entry.value.slice(parentPrefix.length).toLowerCase();
				const argScopedEntry: IndexedEntry = {
					...entry,
					primaryLower: argPart,
					labelLower: argPart,
				};
				const score = scoreTokens(argTokens, argScopedEntry);
				if (score !== null) {
					const exactBonus = entry.value.toLowerCase() === exactFull ? -500 : 0;
					// When user typed a trailing space after a subcommand (e.g. "/mcp login "),
					// prioritize deeper sub-completions over the subcommand itself
					const deeperBonus =
						argRaw.endsWith(" ") && entry.value.toLowerCase().startsWith(`${exactFull} `)
							? -600
							: 0;
					scored.push({
						value: entry.value,
						label: entry.label,
						description: entry.description,
						kind: entry.kind,
						score: score + exactBonus + deeperBonus,
						...(entry.trailingSpace ? { trailingSpace: true } : {}),
					});
				}
			}
			scored.sort((a, b) => a.score - b.score || a.label.localeCompare(b.label));
			return scored.slice(0, limit);
		}

		const tokens = cleanQuery.split(/[\s/:]+/).filter(Boolean);
		if (tokens.length === 0) {
			return entries.slice(0, limit).map((e, i) => ({
				value: e.value,
				label: e.label,
				description: e.description,
				kind: e.kind,
				score: i,
				...(e.trailingSpace ? { trailingSpace: true } : {}),
			}));
		}

		const exactSlash = `/${cleanQuery}`;
		const subcommandPrefix = `/${cleanQuery} `;
		const scored: FuzzyCommandSuggestion[] = [];
		for (const entry of entries) {
			const score = scoreTokens(tokens, entry);
			if (score !== null) {
				const valueLower = entry.value.toLowerCase();
				const exactBonus = valueLower === exactSlash ? -500 : 0;
				// Keep a command's sub-commands grouped right beneath the command itself
				const subGroupBonus = valueLower.startsWith(subcommandPrefix) ? -30 : 0;
				scored.push({
					value: entry.value,
					label: entry.label,
					description: entry.description,
					kind: entry.kind,
					score: score + exactBonus + subGroupBonus,
					...(entry.trailingSpace ? { trailingSpace: true } : {}),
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
	 * Fuzzy-search workspace threads (Active + History across projects) for `@thread:<slug>` / `@recall:<slug>`.
	 */
	setAutoRecallThread(enabled: boolean): void {
		this.autoRecallOverride = enabled;
	}

	isAutoRecallEnabled(): boolean {
		return this.autoRecallOverride ?? this.source?.getAutoRecallThread?.() ?? false;
	}

	searchThreads(rawQuery: string, limit = 10, autoRecallOverride?: boolean): FuzzyCommandSuggestion[] {
		const threads = this.source?.getThreads?.() ?? [];
		if (threads.length === 0) return [];
		const autoRecall = autoRecallOverride ?? this.isAutoRecallEnabled();
		return searchThreadTagSuggestions(threads, rawQuery, { limit, autoRecall });
	}

	/**
	 * Fuzzy-search `@handoff` and checkpoint-scoped `@handoff:<id>` triggers.
	 */
	searchHandoffs(rawQuery: string, limit = 10): FuzzyCommandSuggestion[] {
		const checkpoints = this.source?.getCheckpoints?.() ?? [];
		return searchHandoffSuggestions(rawQuery, checkpoints, { limit });
	}

	/**
	 * Unified `@` reference fuzzy search combining subagent presets, on-the-fly skills,
	 * prior threads (`@thread:` / `@recall:`), `@handoff`, workspace files/folders, and `@c05` checkpoints.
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

		// Explicit "@thread:", "@t:", or "@recall:" targets threads exclusively
		if (!isQuoted && isExplicitThreadTagQuery(query)) {
			return this.searchThreads(query, limit);
		}

		// Explicit "@handoff:" targets handoff checkpoint suggestions exclusively
		if (!isQuoted && /^handoff:/i.test(query)) {
			return this.searchHandoffs(query, limit);
		}

		// Bare "@thread" / "@recall" (before colon) surfaces matching threads right alongside skills
		if (!isQuoted && shouldSearchThreadsForAtQuery(query)) {
			const threadHits = this.searchThreads(query, Math.max(4, limit - 2));
			const skillHits = this.searchSkills(query, 3);
			if (threadHits.length > 0 || skillHits.length > 0) {
				return [...threadHits, ...skillHits].slice(0, limit);
			}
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

		const handoffMatches =
			query.length >= 2 ? this.searchHandoffs(query, limit) : [];

		// Interleave matching subagent presets, skills, handoffs, and files/folders cleanly by fuzzy score
		if (
			handoffMatches.length > 0 ||
			presetMatches.length > 0 ||
			skillMatches.length > 0 ||
			fileMatches.length > 0
		) {
			const seen = new Set<string>();
			const combined: FuzzyCommandSuggestion[] = [];
			for (const item of [...handoffMatches, ...presetMatches, ...skillMatches, ...fileMatches]) {
				if (seen.has(item.value)) continue;
				seen.add(item.value);
				combined.push(item);
			}
			combined.sort((a, b) => a.score - b.score || a.label.localeCompare(b.label));
			const top = combined.slice(0, limit);

			// Guarantee each matching category remains represented in top when room permits
			const bucketOf = (m: FuzzyCommandSuggestion): "handoff" | "preset" | "skill" | "file" => {
				if (m.value.startsWith("@handoff") || m.kind === "thread" || m.kind === "checkpoint") {
					return "handoff";
				}
				if (m.kind === "preset") return "preset";
				if (m.kind === "skill") return "skill";
				return "file";
			};
			const required: Array<{ bucket: "handoff" | "preset" | "skill" | "file"; first: FuzzyCommandSuggestion }> = [];
			if (handoffMatches.length > 0) required.push({ bucket: "handoff", first: handoffMatches[0]! });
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
		// Store reference to Pi's provider chain and invalidate prior probe caches (e.g. after /reload)
		this.piProvider = current;
		const gen = ++this.providerGeneration;
		this.providerSubcommandCache.clear();
		this.providerDynamicCache.clear();
		this.pendingDynamicProbes.clear();

		// Fast sync path when Pi's CombinedAutocompleteProvider is unwrapped
		const rawCommands = (current as unknown as { commands?: unknown }).commands;
		if (Array.isArray(rawCommands)) {
			const extracted: CommandCandidate[] = [];
			for (const entry of rawCommands) {
				if (!entry || typeof entry !== "object") continue;
				const rec = entry as Record<string, unknown>;
				const name =
					typeof rec.name === "string"
						? rec.name
						: typeof rec.value === "string"
							? rec.value
							: undefined;
				if (!name) continue;
				extracted.push({
					name,
					description: typeof rec.description === "string" ? rec.description : undefined,
					argumentHint: typeof rec.argumentHint === "string" ? rec.argumentHint : undefined,
					getArgumentCompletions:
						typeof rec.getArgumentCompletions === "function"
							? (rec.getArgumentCompletions as ArgumentCompletionsFn)
							: undefined,
				});
			}
			this.setPiProviderCommands(extracted);
		} else {
			this.setPiProviderCommands([]);
			// Wrapped provider path (e.g. when another extension like supi-skills wrapped
			// addAutocompleteProvider before LazyPi): probe via public getSuggestions()!
			void this.probeProviderSubcommands(current, gen);
		}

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
					const hits = this.searchSlash(beforeCursor, 32);
					if (hits.length > 0) {
						// In Pi's native editor, an open completion popup intercepts Enter;
						// close the popup once an exact sub-command is already fully typed.
						const trimmed = beforeCursor.trim().toLowerCase();
						if (
							beforeCursor.includes(" ") &&
							hits.length === 1 &&
							hits[0]!.value.toLowerCase() === trimmed &&
							!hits[0]!.trailingSpace
						) {
							return null;
						}
						return {
							prefix: beforeCursor,
							items: hits.map<AutocompleteItem>((h) => ({
								value: h.trailingSpace ? `${h.value} ` : h.value,
								label: h.label,
								description: h.description,
							})),
						};
					}
					return null;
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

				// On-the-fly thread / recall tags `@thread:<query>` / `@recall:<query>` inside Pi's native editor
				const threadMatch = beforeCursor.match(/(?:^|\s)(@(?:thread|t|recall):[^\s"]*)$/i);
				if (threadMatch) {
					const token = threadMatch[1] ?? "@thread:";
					const hits = this.searchThreads(token.slice(1), 10);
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

				// On-the-fly handoff tags `@handoff:<query>` inside Pi's native editor
				const handoffMatch = beforeCursor.match(/(?:^|\s)(@handoff:[^\s"]*)$/i);
				if (handoffMatch) {
					const token = handoffMatch[1] ?? "@handoff:";
					const hits = this.searchHandoffs(token.slice(1), 10);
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

				// Surface configured subagent presets, skills, & handoffs alongside Pi's native @ file completions
				const atMatch = extractAtTokenBeforeCursor(beforeCursor);
				if (
					atMatch &&
					!atMatch.isQuoted &&
					!atMatch.query.includes("/") &&
					!atMatch.query.startsWith("./") &&
					!atMatch.query.startsWith("~/")
				) {
					const handoffHits =
						atMatch.query.length >= 2 ? this.searchHandoffs(atMatch.query, 4) : [];
					const presetHits = this.searchPresets(atMatch.query, 4);
					const skillHits = shouldSearchSkillsForAtQuery(atMatch.query)
						? this.searchSkills(atMatch.query, 4)
						: [];
					if (handoffHits.length > 0 || presetHits.length > 0 || skillHits.length > 0) {
						const base = await current.getSuggestions(lines, cursorLine, cursorCol, options);
						const extraItems: AutocompleteItem[] = [
							...handoffHits.map((h) => ({
								value: h.value,
								label: h.label,
								description: `[HANDOFF] ${h.description}`,
							})),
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
				if (
					/^@(?:skill|thread|t|recall|handoff):/i.test(prefix) ||
					item.value.startsWith("@skill:") ||
					item.value.startsWith("@thread:") ||
					item.value.startsWith("@recall:") ||
					item.value === "@handoff" ||
					item.value.startsWith("@handoff:")
				) {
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
