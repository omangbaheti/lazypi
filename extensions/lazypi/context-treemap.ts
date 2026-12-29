import { homedir } from "node:os";
import { basename, isAbsolute, resolve } from "node:path";
import { truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import { PALETTE, fillRow, padRight, paint, paintSelectedRow } from "./ansi.ts";
import { analyzeBranchCacheTelemetry, formatSavingsUsd } from "./cache-telemetry.ts";
import type { ProviderQuotaSnapshot } from "./quota-tracker.ts";
import { renderContextQuotaSection } from "./quota-view.ts";
import { GROUP_COLOR_PALETTE } from "./skill-groups.ts";
import { getGlyphs, normalizeLineEndings } from "./terminal.ts";
import type {
	Checkpoint,
	HitRegion,
	ManagedMcpServer,
	ManagedSkill,
	PromptCacheSummary,
} from "./types.ts";

export interface ContextTreemapItem {
	id: string;
	label: string;
	shortLabel?: string;
	tokens: number;
	color: string;
	detail?: string;
	children?: ContextTreemapItem[];
}

export type ContextFileSource = "context" | "read" | "edit" | "write" | "skill" | "mention";

export interface ContextFileEntry {
	path: string;
	rawPath: string;
	tokens: number;
	sources: ContextFileSource[];
	touches: number;
}

export interface ContextTreemapSnapshot {
	reportedTokens: number | null;
	contextWindow: number;
	estimatedUsedTokens: number;
	usedTokens: number;
	freeTokens: number;
	checkpointId?: string;
	checkpointIndex?: number;
	totalCheckpoints?: number;
	isLatestCheckpoint?: boolean;
	categories: ContextTreemapItem[];
	filesInContext?: ContextFileEntry[];
	cacheSummary?: PromptCacheSummary;
	quotaSnapshots?: readonly ProviderQuotaSnapshot[];
}

export interface ContextTreemapInput {
	contextUsage?: {
		tokens: number | null;
		contextWindow: number;
		percent: number | null;
	};
	targetCheckpoint?: Checkpoint;
	systemPrompt?: string;
	systemPromptSkills?: ReadonlyArray<{
		name: string;
		description?: string;
		filePath?: string;
		disableModelInvocation?: boolean;
	}>;
	contextFiles?: ReadonlyArray<{ path: string; content: string }>;
	allTools?: ReadonlyArray<{
		name: string;
		description?: string;
		parameters?: unknown;
		promptGuidelines?: readonly string[];
		sourceInfo?: { source?: string };
	}>;
	activeToolNames?: readonly string[];
	branchEntries?: readonly Record<string, unknown>[];
	checkpoints: readonly Checkpoint[];
	managedSkills?: readonly ManagedSkill[];
	managedMcpServers?: readonly ManagedMcpServer[];
	liveCacheSummary?: PromptCacheSummary;
	quotaSnapshots?: readonly ProviderQuotaSnapshot[];
	cwd?: string;
}

export interface TreemapRect {
	item: ContextTreemapItem;
	index: number;
	x: number;
	y: number;
	w: number;
	h: number;
	share: number;
}

const IMAGE_TOKENS_ESTIMATE = 1600;

export function estimateTextTokens(text: string | undefined): number {
	if (!text) return 0;
	return Math.ceil(text.length / 4);
}

export function formatTokenCount(tokens: number): string {
	const safe = Math.max(0, Math.round(tokens));
	if (safe >= 1_000_000) {
		const m = safe / 1_000_000;
		return m >= 10 ? `${Math.round(m)}M` : `${m.toFixed(1)}M`;
	}
	if (safe >= 1000) {
		const k = safe / 1000;
		return k >= 100 ? `${Math.round(k)}k` : `${k.toFixed(1)}k`;
	}
	return String(safe);
}

export function formatPercent(part: number, total: number): string {
	if (total <= 0 || part <= 0) return "0%";
	const pct = (part / total) * 100;
	if (pct < 1) return "<1%";
	if (pct < 10) return `${pct.toFixed(1)}%`;
	return `${Math.round(pct)}%`;
}

function cleanSourceGroupName(source: string | undefined): string {
	if (!source) return "Core tools";
	let s = source.trim();
	if (!s || s === "builtin" || s === "core") return "Core tools";
	if (s.startsWith("npm:")) s = s.slice(4);
	if (s.startsWith("git:")) s = s.slice(4);
	const atIdx = s.lastIndexOf("@");
	if (atIdx > 0) s = s.slice(0, atIdx);
	const tail = s.replace(/\.git$/, "").split("/").filter(Boolean).at(-1);
	return tail || s;
}

function colorForIndex(idx: number): string {
	return GROUP_COLOR_PALETTE[idx % GROUP_COLOR_PALETTE.length]!;
}

function sortDescByTokens(items: ContextTreemapItem[]): ContextTreemapItem[] {
	return items
		.filter((i) => i.tokens > 0)
		.sort((a, b) => b.tokens - a.tokens || a.label.localeCompare(b.label));
}

function estimateJsonTokens(value: unknown): number {
	if (value === undefined || value === null) return 0;
	if (typeof value === "string") return estimateTextTokens(value);
	try {
		return estimateTextTokens(JSON.stringify(value));
	} catch {
		return 0;
	}
}

/**
 * Builds an accurate hierarchical snapshot of everything occupying the current context window:
 * System Prompt, Skills Catalog, Tool Schemas, Tool Calls & Results, Assistant Messages,
 * User Prompts, Thinking Traces, Compaction Summaries, and Images/Media.
 */
const CONTEXT_FILE_SOURCE_ORDER: readonly ContextFileSource[] = [
	"context",
	"read",
	"edit",
	"write",
	"skill",
	"mention",
];

const READ_TOOL_NAMES = new Set([
	"read",
	"read_file",
	"view_file",
	"fs_read",
	"read_many_files",
	"open_file",
]);
const EDIT_TOOL_NAMES = new Set([
	"edit",
	"edit_file",
	"replace_file_content",
	"multi_replace_file_content",
	"multi_edit",
	"patch",
	"apply_patch",
	"str_replace",
	"str_replace_editor",
	"fs_edit",
]);
const WRITE_TOOL_NAMES = new Set([
	"write",
	"write_file",
	"create_file",
	"write_to_file",
	"fs_write",
	"save_file",
]);

const BARE_MENTION_EXT_RE =
	/\.(?:ts|tsx|mts|cts|js|jsx|mjs|cjs|json|jsonc|md|mdx|txt|py|rs|go|sh|bash|zsh|fish|yml|yaml|toml|css|scss|less|html|htm|xml|svg|sql|el|org|c|h|cc|cpp|hpp|java|kt|swift|rb|php|lua|zig|nix|env|lock|cfg|ini|conf|diff|patch|csv|tsv|png|jpg|jpeg|webp|gif|pdf)$/i;

function classifyFileTool(toolName: string): "read" | "edit" | "write" | "codemode" | undefined {
	const trimmed = toolName.trim();
	if (!trimmed) return undefined;
	const base = (trimmed.includes("__") ? trimmed.slice(trimmed.lastIndexOf("__") + 2) : trimmed).toLowerCase();
	if (base === "codemode") return "codemode";
	if (READ_TOOL_NAMES.has(base)) return "read";
	if (EDIT_TOOL_NAMES.has(base)) return "edit";
	if (WRITE_TOOL_NAMES.has(base)) return "write";
	return undefined;
}

function normalizeContextFilePath(
	rawInput: string,
	cwd?: string,
): { key: string; rawPath: string; displayPath: string } | undefined {
	let cleaned = rawInput.trim();
	if (!cleaned) return undefined;
	cleaned = cleaned.replace(/^["'`]+|["'`]+$/g, "").trim();
	if (cleaned.startsWith("@")) cleaned = cleaned.slice(1).trim();
	if (cleaned.startsWith("file://")) cleaned = cleaned.slice(7);
	if (!cleaned || /^[a-z][a-z0-9+.-]*:\/\//i.test(cleaned)) return undefined;
	if (cleaned.includes("*") || cleaned.includes("?") || cleaned.includes("\n") || cleaned.includes("\r")) {
		return undefined;
	}
	cleaned = cleaned.replace(/:\d+(?:-\d+)?$/, "");
	if (!cleaned || cleaned.endsWith("/") || cleaned === "." || cleaned === "..") return undefined;

	const home = homedir();
	const normHome = home ? resolve(home) : "";
	const expanded =
		cleaned.startsWith("~/") && normHome
			? resolve(normHome, cleaned.slice(2))
			: cleaned;

	const normCwd = cwd ? resolve(cwd) : undefined;
	let canonical: string;
	if (isAbsolute(expanded)) {
		canonical = resolve(expanded);
	} else if (normCwd) {
		canonical = resolve(normCwd, expanded);
	} else {
		canonical = expanded.replace(/^\.\//, "");
	}

	if (normCwd && canonical === normCwd) return undefined;

	let displayPath = canonical;
	if (normCwd && canonical.startsWith(`${normCwd}/`)) {
		displayPath = canonical.slice(normCwd.length + 1);
	} else if (normHome && canonical.startsWith(`${normHome}/`)) {
		displayPath = `~/${canonical.slice(normHome.length + 1)}`;
	} else {
		displayPath = canonical.replace(/^\.\//, "");
	}

	return { key: canonical, rawPath: canonical, displayPath };
}

function extractToolFilePaths(args: unknown): string[] {
	if (!args || typeof args !== "object") return [];
	const rec = args as Record<string, unknown>;
	const paths: string[] = [];
	const singleKeys = [
		"path",
		"file_path",
		"filePath",
		"Path",
		"target_file",
		"TargetFile",
		"file",
		"filename",
		"absolute_path",
	];
	for (const key of singleKeys) {
		const val = rec[key];
		if (typeof val === "string" && val.trim()) {
			paths.push(val.trim());
		}
	}
	for (const key of ["paths", "files", "file_paths"]) {
		const val = rec[key];
		if (Array.isArray(val)) {
			for (const item of val) {
				if (typeof item === "string" && item.trim()) paths.push(item.trim());
			}
		}
	}
	for (const key of ["patch", "input"]) {
		const val = rec[key];
		if (typeof val === "string" && val) {
			for (const m of val.matchAll(/^\*\*\*\s+(?:Update|Add|Delete)\s+File:\s*(.+)$/gm)) {
				if (m[1]?.trim()) paths.push(m[1].trim());
			}
			for (const m of val.matchAll(/^\+\+\+\s+b\/(.+)$/gm)) {
				if (m[1]?.trim()) paths.push(m[1].trim());
			}
		}
	}
	return paths;
}

function extractBalancedBraces(src: string, openIdx: number, maxLen = 4096): string {
	let depth = 0;
	let quote: string | null = null;
	let escaped = false;
	const end = Math.min(src.length, openIdx + maxLen);
	for (let i = openIdx; i < end; i++) {
		const ch = src[i]!;
		if (quote) {
			if (escaped) {
				escaped = false;
				continue;
			}
			if (ch === "\\") {
				escaped = true;
				continue;
			}
			if (ch === quote) quote = null;
			continue;
		}
		if (ch === '"' || ch === "'" || ch === "`") {
			quote = ch;
			continue;
		}
		if (ch === "{") depth++;
		else if (ch === "}") {
			depth--;
			if (depth === 0) return src.slice(openIdx + 1, i);
		}
	}
	return src.slice(openIdx + 1, end);
}

function extractCodemodeFileOps(code: string): Array<{ path: string; source: "read" | "edit" | "write" }> {
	if (!code) return [];
	const ops: Array<{ path: string; source: "read" | "edit" | "write" }> = [];
	const callRe = /\btools\.(read|read_file|view_file|edit|edit_file|write|write_file)\s*\(\s*\{/g;
	const pathPropRe =
		/(?:^|[,\s{])(?:path|file_path|filePath)\s*:\s*(?:"([^"\\\n]*)"|'([^'\\\n]*)'|`([^`$\\\n]*)`)/;
	for (const match of code.matchAll(callRe)) {
		const method = match[1]!;
		const kind = classifyFileTool(method);
		if (!kind || kind === "codemode") continue;
		const openBraceIdx = (match.index ?? 0) + match[0].length - 1;
		const body = extractBalancedBraces(code, openBraceIdx);
		const pm = pathPropRe.exec(body);
		const pathVal = (pm?.[1] ?? pm?.[2] ?? pm?.[3] ?? "").trim();
		if (pathVal) {
			ops.push({ path: pathVal, source: kind });
		}
	}
	return ops;
}

function extractMessageFileRefs(
	text: string,
): Array<{ path: string; source: "skill" | "mention"; tokens: number }> {
	if (!text) return [];
	const refs: Array<{ path: string; source: "skill" | "mention"; tokens: number }> = [];
	const explicitPaths = new Set<string>();

	let stripped = text.replace(
		/<skill\b[^>]*\blocation=(["'])([^"']+)\1[^>]*>[\s\S]*?<\/skill>/gi,
		(full, _q: string, loc: string) => {
			const p = loc.trim();
			if (p) {
				explicitPaths.add(p);
				refs.push({ path: p, source: "skill", tokens: estimateTextTokens(full) });
			}
			return " ";
		},
	);

	stripped = stripped.replace(
		/<file\b[^>]*\b(?:name|path)=(["'])([^"']+)\1[^>]*>[\s\S]*?<\/file>/gi,
		(full, _q: string, fileName: string) => {
			const p = fileName.trim();
			if (p) {
				explicitPaths.add(p);
				refs.push({ path: p, source: "mention", tokens: estimateTextTokens(full) });
			}
			return " ";
		},
	);

	const mentionRe =
		/(?:^|[\s(\[{"'])@((?:~\/|\.\.?\/|\/)?[A-Za-z0-9_.\-]+(?:\/[A-Za-z0-9_.\-]+)+|(?:~\/|\.\.?\/|\/)?[A-Za-z0-9_.\-]+\.[A-Za-z0-9_+\-]+)(?::\d+(?:-\d+)?)?(?=$|[\s)\]}"',;!?])/g;
	for (const m of stripped.matchAll(mentionRe)) {
		const candidate = (m[1] ?? "").trim();
		if (!candidate) continue;
		if (/^(?:skill|thread|recall|handoff):/i.test(candidate)) continue;
		if (/^c\d+$/i.test(candidate)) continue;
		if (!candidate.includes("/") && !BARE_MENTION_EXT_RE.test(candidate)) continue;
		if (explicitPaths.has(candidate)) continue;
		refs.push({ path: candidate, source: "mention", tokens: estimateTextTokens(`@${candidate}`) });
	}

	return refs;
}

function formatFileSourcesCompact(entry: ContextFileEntry): string {
	const tag = (s: ContextFileSource): string => {
		switch (s) {
			case "context": return "ctx";
			case "mention": return "@";
			default: return s;
		}
	};
	const base = entry.sources.map(tag).join("·");
	return entry.touches > 1 ? `${base} ×${entry.touches}` : base;
}

function formatFileSourcesVerbose(entry: ContextFileEntry): string {
	const label = (s: ContextFileSource): string => {
		switch (s) {
			case "context": return "system context";
			case "read": return "read";
			case "edit": return "edit";
			case "write": return "write";
			case "skill": return "injected skill";
			case "mention": return "@mention";
		}
	};
	const joined = entry.sources.map(label).join(" · ");
	const touchPart = entry.touches > 1 ? ` (${entry.touches}×)` : "";
	return `${joined}${touchPart}`;
}

function colorForFileSources(sources: readonly ContextFileSource[]): string {
	if (sources.includes("context")) return "\x1b[36m";
	if (sources.includes("skill")) return "\x1b[32m";
	if (sources.includes("edit") || sources.includes("write")) return "\x1b[33m";
	if (sources.includes("read")) return "\x1b[34m";
	return "\x1b[96m";
}

function truncatePathLeft(pathStr: string, maxWidth: number): string {
	if (maxWidth <= 0) return "";
	if (visibleWidth(pathStr) <= maxWidth) return pathStr;
	if (maxWidth <= 2) return truncateToWidth(pathStr, maxWidth, "…");
	const parts = pathStr.split("/");
	if (parts.length > 1) {
		let acc = parts[parts.length - 1]!;
		if (visibleWidth(`…/${acc}`) <= maxWidth) {
			for (let i = parts.length - 2; i >= 0; i--) {
				const nextAcc = `${parts[i]}/${acc}`;
				if (visibleWidth(`…/${nextAcc}`) <= maxWidth) {
					acc = nextAcc;
				} else {
					break;
				}
			}
			return `…/${acc}`;
		}
	}
	const tail = pathStr.slice(-(maxWidth - 1));
	return `…${tail}`;
}
export function buildContextTreemapSnapshot(
	input: ContextTreemapInput,
): ContextTreemapSnapshot {
	const categories: ContextTreemapItem[] = [];
	const fileBuckets = new Map<
		string,
		{
			rawPath: string;
			displayPath: string;
			tokens: number;
			sources: Set<ContextFileSource>;
			touches: number;
		}
	>();
	const recordFile = (
		rawPath: string,
		source: ContextFileSource,
		tokens: number,
		countTouch = true,
	): string | undefined => {
		const norm = normalizeContextFilePath(rawPath, input.cwd);
		if (!norm) return undefined;
		const existing = fileBuckets.get(norm.key);
		const safeTok = Math.max(0, Math.round(tokens));
		if (existing) {
			existing.sources.add(source);
			existing.tokens += safeTok;
			if (countTouch) existing.touches++;
		} else {
			fileBuckets.set(norm.key, {
				rawPath: norm.rawPath,
				displayPath: norm.displayPath,
				tokens: safeTok,
				sources: new Set([source]),
				touches: countTouch ? 1 : 0,
			});
		}
		return norm.key;
	};
	const recordMessageRefs = (text: string): void => {
		const refs = extractMessageFileRefs(text);
		if (refs.length === 0) return;
		const seenInMsg = new Set<string>();
		for (const ref of refs) {
			const norm = normalizeContextFilePath(ref.path, input.cwd);
			if (!norm) continue;
			const isFirst = !seenInMsg.has(norm.key);
			seenInMsg.add(norm.key);
			recordFile(ref.path, ref.source, ref.tokens, isFirst);
		}
	};

	// 1. System Prompt & Skills Catalog
	const rawSysPrompt = input.systemPrompt ?? "";
	const skillsBlockMatch = rawSysPrompt.match(/<skills>[\s\S]*?<\/skills>/);
	const skillsBlockText = skillsBlockMatch?.[0] ?? "";
	const sysWithoutSkills = skillsBlockText
		? rawSysPrompt.replace(skillsBlockText, "")
		: rawSysPrompt;

	// Build System Prompt children (Context files like AGENTS.md vs Base instructions)
	const sysChildren: ContextTreemapItem[] = [];
	let contextFilesTokens = 0;
	if (input.contextFiles && input.contextFiles.length > 0) {
		for (let i = 0; i < input.contextFiles.length; i++) {
			const cf = input.contextFiles[i]!;
			const tok = estimateTextTokens(cf.content);
			if (tok <= 0) continue;
			contextFilesTokens += tok;
			recordFile(cf.path, "context", tok, true);
			sysChildren.push({
				id: `sys:file:${i}`,
				label: basename(cf.path) || cf.path,
				tokens: tok,
				color: colorForIndex(i),
				detail: cf.path,
			});
		}
	}
	const rawSysTokens = estimateTextTokens(sysWithoutSkills);
	const baseInstructionsTokens = Math.max(0, rawSysTokens - contextFilesTokens);
	if (baseInstructionsTokens > 0) {
		sysChildren.push({
			id: "sys:base",
			label: "Core Prompt",
			tokens: baseInstructionsTokens,
			color: "\x1b[36m",
			detail: "Base rules, docs & environment instructions",
		});
	}
	const systemTotal = Math.max(rawSysTokens, baseInstructionsTokens + contextFilesTokens);
	if (systemTotal > 0) {
		categories.push({
			id: "system",
			label: "System Prompt",
			shortLabel: "System",
			tokens: systemTotal,
			color: "\x1b[36m",
			detail:
				input.contextFiles && input.contextFiles.length > 0
					? `Base + ${input.contextFiles.length} context file${input.contextFiles.length === 1 ? "" : "s"}`
					: "Base system instructions",
			children: sortDescByTokens(sysChildren),
		});
	}

	// 2. Skills Catalog (grouped by skill group when managedSkills are available!)
	const managedSkillByName = new Map<string, ManagedSkill>();
	for (const ms of input.managedSkills ?? []) {
		managedSkillByName.set(ms.name, ms);
	}
	const visibleSkills =
		input.systemPromptSkills && input.systemPromptSkills.length > 0
			? input.systemPromptSkills.filter((s) => !s.disableModelInvocation)
			: (input.managedSkills ?? []).filter((s) => s.state === "enabled");

	const skillGroupBuckets = new Map<
		string,
		{ tokens: number; color: string; children: ContextTreemapItem[] }
	>();
	let skillsEstimatedFromItems = 0;
	for (const sk of visibleSkills) {
		const xmlApproxChars =
			sk.name.length +
			(sk.description?.length ?? 0) +
			(sk.filePath?.length ?? 24) +
			64;
		const tok = Math.max(12, Math.ceil(xmlApproxChars / 4));
		skillsEstimatedFromItems += tok;
		const managed = managedSkillByName.get(sk.name);
		const grp = managed?.group ?? "skills";
		const grpColor = managed?.groupColor ?? "\x1b[32m";
		const bucket = skillGroupBuckets.get(grp) ?? {
			tokens: 0,
			color: grpColor,
			children: [],
		};
		bucket.tokens += tok;
		bucket.children.push({
			id: `skill:${sk.name}`,
			label: sk.name,
			tokens: tok,
			color: grpColor,
			detail: sk.description?.slice(0, 72) || grp,
		});
		skillGroupBuckets.set(grp, bucket);
	}

	const skillsBlockTokens = estimateTextTokens(skillsBlockText);
	const skillsTotal = skillsBlockTokens > 0 ? skillsBlockTokens : skillsEstimatedFromItems;
	if (skillsTotal > 0) {
		const scale =
			skillsEstimatedFromItems > 0 ? skillsTotal / skillsEstimatedFromItems : 1;
		const skillChildren: ContextTreemapItem[] = [];
		for (const [grpName, bucket] of skillGroupBuckets) {
			const scaledChildren = sortDescByTokens(
				bucket.children.map((c) => ({
					...c,
					tokens: Math.max(1, Math.round(c.tokens * scale)),
				})),
			);
			const grpTokens = scaledChildren.reduce((s, c) => s + c.tokens, 0);
			if (skillGroupBuckets.size === 1) {
				skillChildren.push(...scaledChildren);
			} else {
				skillChildren.push({
					id: `skill-group:${grpName}`,
					label: grpName,
					tokens: grpTokens,
					color: bucket.color,
					detail: `${scaledChildren.length} visible skill${scaledChildren.length === 1 ? "" : "s"}`,
					children: scaledChildren,
				});
			}
		}
		const totalManaged = input.managedSkills?.length ?? visibleSkills.length;
		categories.push({
			id: "skills",
			label: "Skills Catalog",
			shortLabel: "Skills",
			tokens: skillsTotal,
			color: "\x1b[32m",
			detail: `${visibleSkills.length} visible${totalManaged > visibleSkills.length ? ` / ${totalManaged} total` : ""}`,
			children: sortDescByTokens(skillChildren),
		});
	}

	// 3. Active Tool Schemas (sent in model tool declarations)
	const activeSet =
		input.activeToolNames && input.activeToolNames.length > 0
			? new Set(input.activeToolNames)
			: null;
	const schemaGroups = new Map<
		string,
		{ tokens: number; children: ContextTreemapItem[] }
	>();
	let activeToolCount = 0;
	for (const tool of input.allTools ?? []) {
		if (activeSet && !activeSet.has(tool.name)) continue;
		activeToolCount++;
		const guidelinesTokens = Array.isArray(tool.promptGuidelines)
			? estimateTextTokens(tool.promptGuidelines.join("\n"))
			: 0;
		const tok = Math.max(
			40,
			estimateTextTokens(tool.name) +
				estimateTextTokens(tool.description) +
				guidelinesTokens +
				estimateJsonTokens(tool.parameters),
		);
		let groupName: string;
		const mcpMatch = tool.name.match(/^mcp__([^_]+(?:_[^_]+)*?)__/);
		if (mcpMatch) {
			groupName = `MCP: ${mcpMatch[1]}`;
		} else {
			groupName = cleanSourceGroupName(tool.sourceInfo?.source);
		}
		const bucket = schemaGroups.get(groupName) ?? { tokens: 0, children: [] };
		bucket.tokens += tok;
		bucket.children.push({
			id: `schema:${tool.name}`,
			label: tool.name,
			tokens: tok,
			color: "\x1b[35m",
			detail: (tool.description ? normalizeLineEndings(tool.description).split("\n")[0] : "")?.slice(0, 72) || groupName,
		});
		schemaGroups.set(groupName, bucket);
	}
	// Also account for active MCP servers if allTools wasn't provided (e.g., partial mock)
	if (schemaGroups.size === 0 && input.managedMcpServers) {
		for (const srv of input.managedMcpServers) {
			if (!srv.enabled || srv.estimatedTokens <= 0) continue;
			const activeTools = srv.tools.filter((t) => t.enabled && t.active);
			if (activeTools.length === 0) continue;
			const tok = activeTools.reduce((s, t) => s + t.estimatedTokens, 0);
			activeToolCount += activeTools.length;
			schemaGroups.set(`MCP: ${srv.name}`, {
				tokens: tok,
				children: activeTools.map((t) => ({
					id: `schema:${t.fullName}`,
					label: t.name,
					tokens: t.estimatedTokens,
					color: "\x1b[35m",
					detail: t.description?.slice(0, 72),
				})),
			});
		}
	}
	const schemaGroupItems: ContextTreemapItem[] = [];
	let schemaIdx = 0;
	for (const [grpName, bucket] of schemaGroups) {
		const color = colorForIndex(schemaIdx++);
		const kids = sortDescByTokens(bucket.children.map((c) => ({ ...c, color })));
		schemaGroupItems.push({
			id: `schema-group:${grpName}`,
			label: grpName,
			tokens: bucket.tokens,
			color,
			detail: `${kids.length} active tool${kids.length === 1 ? "" : "s"}`,
			children: kids,
		});
	}
	const toolSchemasTotal = schemaGroupItems.reduce((s, g) => s + g.tokens, 0);
	if (toolSchemasTotal > 0) {
		categories.push({
			id: "tool-schemas",
			label: "Tool Schemas",
			shortLabel: "Schemas",
			tokens: toolSchemasTotal,
			color: "\x1b[35m",
			detail: `${activeToolCount} active tool${activeToolCount === 1 ? "" : "s"} in ${schemaGroupItems.length} group${schemaGroupItems.length === 1 ? "" : "s"}`,
			children: sortDescByTokens(schemaGroupItems),
		});
	}

	// 4. Active Conversation & Tool Calls/Results (post-last-compaction branch entries, or checkpoints fallback)
	const toolCallBuckets = new Map<
		string,
		{ calls: number; argTokens: number; resultTokens: number }
	>();
	const userItems: ContextTreemapItem[] = [];
	const assistantItems: ContextTreemapItem[] = [];
	const thinkingItems: ContextTreemapItem[] = [];
	let compactionTokens = 0;
	let imageCount = 0;

	const latestCkpt = (input.checkpoints ?? []).at(-1);
	const targetCkpt = input.targetCheckpoint;
	const isLatestCheckpoint =
		!targetCkpt || !latestCkpt || targetCkpt.id === latestCkpt.id;

	const sliceBranchToCheckpoint = (
		allEntries: readonly Record<string, unknown>[],
		ckpt: Checkpoint,
	): readonly Record<string, unknown>[] => {
		if (ckpt.tailEntryId) {
			const tailIdx = allEntries.findIndex((e) => e.id === ckpt.tailEntryId);
			if (tailIdx >= 0) {
				// Include any trailing toolResult entries immediately belonging to this turn
				let end = tailIdx + 1;
				while (end < allEntries.length) {
					const next = allEntries[end]!;
					if (
						next.type === "message" &&
						next.message &&
						typeof next.message === "object" &&
						(next.message as Record<string, unknown>).role === "user"
					) {
						break;
					}
					if (next.type === "compaction") break;
					end++;
				}
				return allEntries.slice(0, end);
			}
		}
		let turnIdx = 0;
		let endExclusive = 0;
		for (let i = 0; i < allEntries.length; i++) {
			const raw = allEntries[i]!;
			if (raw.type === "message" && raw.message && typeof raw.message === "object") {
				const role = (raw.message as Record<string, unknown>).role;
				if (role === "user" || role === "bashExecution") {
					turnIdx++;
					if (turnIdx > ckpt.index) break;
				} else if (role === "assistant" && turnIdx === 0) {
					turnIdx = 1;
				}
			}
			endExclusive = i + 1;
		}
		return allEntries.slice(0, endExclusive);
	};

	const extractUsageTokens = (msg: Record<string, unknown>): number | null => {
		const u = msg.usage;
		if (!u || typeof u !== "object") return null;
		const rec = u as Record<string, unknown>;
		if (
			typeof rec.totalTokens === "number" &&
			Number.isFinite(rec.totalTokens) &&
			rec.totalTokens > 0
		) {
			return Math.round(rec.totalTokens);
		}
		const sum =
			(typeof rec.input === "number" ? rec.input : 0) +
			(typeof rec.output === "number" ? rec.output : 0) +
			(typeof rec.cacheRead === "number" ? rec.cacheRead : 0) +
			(typeof rec.cacheWrite === "number" ? rec.cacheWrite : 0);
		return sum > 0 ? Math.round(sum) : null;
	};

	const entries =
		input.branchEntries && input.branchEntries.length > 0
			? !isLatestCheckpoint && targetCkpt
				? sliceBranchToCheckpoint(input.branchEntries, targetCkpt)
				: input.branchEntries
			: undefined;

	let historicalReportedTokens: number | null = null;

	if (entries && entries.length > 0) {
		// Find last compaction boundary (Pi sends compaction summary + entries after it)
		let startIdx = 0;
		for (let i = entries.length - 1; i >= 0; i--) {
			if (entries[i]?.type === "compaction") {
				startIdx = i;
				break;
			}
		}

		const toolNameByCallId = new Map<string, string>();
		type PendingFileCall = { ops: Array<{ path: string; source: "read" | "edit" | "write" }> };
		const pendingFileCallById = new Map<string, PendingFileCall>();
		const pendingFileCallsByTool = new Map<string, PendingFileCall[]>();
		let turnNum = 0;

		for (let i = startIdx; i < entries.length; i++) {
			const entry = entries[i]!;
			if (entry.type === "compaction") {
				const summary = typeof entry.summary === "string" ? entry.summary : "";
				compactionTokens += estimateTextTokens(summary);
				continue;
			}
			if (entry.type === "custom_message" && entry.excludeFromContext !== true) {
				if (typeof entry.content === "string") {
					recordMessageRefs(entry.content);
				} else if (Array.isArray(entry.content)) {
					for (const b of entry.content) {
						if (b && typeof b === "object" && (b as Record<string, unknown>).type === "text" && typeof (b as Record<string, unknown>).text === "string") {
							recordMessageRefs((b as Record<string, unknown>).text as string);
						}
					}
				}
				continue;
			}
			if (entry.type !== "message" || !entry.message || typeof entry.message !== "object") {
				continue;
			}
			const msg = entry.message as Record<string, unknown>;
			const role = msg.role;
			const content = msg.content;

			if (role === "bashExecution") {
				turnNum++;
				if (msg.excludeFromContext !== true) {
					const cmd = typeof msg.command === "string" ? msg.command : "";
					const out = typeof msg.output === "string" ? msg.output : "";
					const tok = estimateTextTokens(`Ran \`${cmd}\`\n${out}`);
					if (tok > 0) {
						userItems.push({
							id: `bash:${i}`,
							label: `!${cmd.slice(0, 32)}`,
							tokens: tok,
							color: "\x1b[96m",
							detail: `!${cmd}`,
						});
					}
				}
			} else if (role === "custom") {
				if (msg.excludeFromContext !== true) {
					if (typeof content === "string") {
						recordMessageRefs(content);
					} else if (Array.isArray(content)) {
						for (const b of content) {
							if (b && typeof b === "object" && (b as Record<string, unknown>).type === "text" && typeof (b as Record<string, unknown>).text === "string") {
								recordMessageRefs((b as Record<string, unknown>).text as string);
							}
						}
					}
				}
			} else if (role === "user") {
				turnNum++;
				let txtTok = 0;
				let preview = "";
				if (typeof content === "string") {
					txtTok = estimateTextTokens(content);
					recordMessageRefs(content);
					preview = content.replace(/\s+/g, " ").trim().slice(0, 44);
				} else if (Array.isArray(content)) {
					for (const b of content) {
						if (!b || typeof b !== "object") continue;
						const blk = b as Record<string, unknown>;
						if (blk.type === "text" && typeof blk.text === "string") {
							txtTok += estimateTextTokens(blk.text);
							recordMessageRefs(blk.text);
							if (!preview) preview = blk.text.replace(/\s+/g, " ").trim().slice(0, 44);
						} else if (blk.type === "image") {
							imageCount++;
						}
					}
				}
				if (txtTok > 0) {
					userItems.push({
						id: `user:${turnNum}`,
						label: `Turn ${turnNum}`,
						tokens: txtTok,
						color: "\x1b[96m",
						detail: preview || `User prompt #${turnNum}`,
					});
				}
			} else if (role === "assistant") {
				const uTok = extractUsageTokens(msg);
				if (uTok !== null) historicalReportedTokens = uTok;
				let textTok = 0;
				let thinkTok = 0;
				let textPreview = "";
				if (typeof content === "string") {
					textTok = estimateTextTokens(content);
					textPreview = content.replace(/\s+/g, " ").trim().slice(0, 44);
				} else if (Array.isArray(content)) {
					for (const b of content) {
						if (!b || typeof b !== "object") continue;
						const blk = b as Record<string, unknown>;
						if (blk.type === "text" && typeof blk.text === "string") {
							textTok += estimateTextTokens(blk.text);
							if (!textPreview) textPreview = blk.text.replace(/\s+/g, " ").trim().slice(0, 44);
						} else if (blk.type === "thinking" && typeof blk.thinking === "string") {
							thinkTok += estimateTextTokens(blk.thinking);
						} else if (blk.type === "toolCall" && typeof blk.name === "string") {
							const id = typeof blk.id === "string" ? blk.id : "";
							if (id) toolNameByCallId.set(id, blk.name);
							const argTok = Math.max(8, estimateJsonTokens(blk.arguments) + estimateTextTokens(blk.name));
							const bucket = toolCallBuckets.get(blk.name) ?? {
								calls: 0,
								argTokens: 0,
								resultTokens: 0,
							};
							bucket.calls++;
							bucket.argTokens += argTok;
							toolCallBuckets.set(blk.name, bucket);

							const fileKind = classifyFileTool(blk.name);
							if (fileKind) {
								let ops: Array<{ path: string; source: "read" | "edit" | "write" }> = [];
								if (fileKind === "codemode") {
									const argsObj = blk.arguments && typeof blk.arguments === "object" ? (blk.arguments as Record<string, unknown>) : undefined;
									const codeStr = typeof argsObj?.code === "string" ? argsObj.code : "";
									ops = extractCodemodeFileOps(codeStr);
								} else {
									ops = extractToolFilePaths(blk.arguments).map((p) => ({ path: p, source: fileKind }));
								}
								if (ops.length > 0) {
									const perOpArg = Math.max(1, Math.round(argTok / ops.length));
									for (const op of ops) {
										recordFile(op.path, op.source, perOpArg, true);
									}
									const pending: PendingFileCall = { ops };
									if (id) {
										pendingFileCallById.set(id, pending);
									} else {
										const q = pendingFileCallsByTool.get(blk.name) ?? [];
										q.push(pending);
										pendingFileCallsByTool.set(blk.name, q);
									}
								}
							}
						}
					}
				}
				const label = turnNum > 0 ? `Turn ${turnNum}` : `Reply ${assistantItems.length + 1}`;
				if (textTok > 0) {
					assistantItems.push({
						id: `asst:${i}`,
						label,
						tokens: textTok,
						color: "\x1b[34m",
						detail: textPreview || "Assistant response",
					});
				}
				if (thinkTok > 0) {
					thinkingItems.push({
						id: `think:${i}`,
						label,
						tokens: thinkTok,
						color: "\x1b[95m",
						detail: `Reasoning trace (${label})`,
					});
				}
			} else if (role === "toolResult") {
				const callId = typeof msg.toolCallId === "string" ? msg.toolCallId : "";
				const toolName =
					(typeof msg.toolName === "string" && msg.toolName) ||
					(callId ? toolNameByCallId.get(callId) : undefined) ||
					"tool";
				let resTok = 0;
				let resImgCount = 0;
				if (typeof content === "string") {
					resTok = estimateTextTokens(content);
				} else if (Array.isArray(content)) {
					for (const b of content) {
						if (!b || typeof b !== "object") continue;
						const blk = b as Record<string, unknown>;
						if (blk.type === "text" && typeof blk.text === "string") {
							resTok += estimateTextTokens(blk.text);
						} else if (blk.type === "image") {
							imageCount++;
							resImgCount++;
						}
					}
				}
				const bucket = toolCallBuckets.get(toolName) ?? {
					calls: 0,
					argTokens: 0,
					resultTokens: 0,
				};
				if (bucket.calls === 0) bucket.calls = 1;
				bucket.resultTokens += resTok;
				toolCallBuckets.set(toolName, bucket);

				let matchedPending: PendingFileCall | undefined;
				if (callId && pendingFileCallById.has(callId)) {
					matchedPending = pendingFileCallById.get(callId);
					pendingFileCallById.delete(callId);
				} else {
					const q = pendingFileCallsByTool.get(toolName);
					if (q && q.length > 0) matchedPending = q.shift();
				}
				if (matchedPending && matchedPending.ops.length > 0) {
					const totalResTok = resTok + resImgCount * IMAGE_TOKENS_ESTIMATE;
					if (totalResTok > 0) {
						const perOpRes = Math.round(totalResTok / matchedPending.ops.length);
						for (const op of matchedPending.ops) {
							recordFile(op.path, op.source, perOpRes, false);
						}
					}
				}
			}
		}
	} else {
		// Fallback from CheckpointStore when branchEntries aren't available
		const scopedCheckpoints =
			!isLatestCheckpoint && targetCkpt
				? input.checkpoints.filter((c) => c.index <= targetCkpt.index)
				: input.checkpoints;
		for (const ckpt of scopedCheckpoints) {
			if (ckpt.userPrompt) recordMessageRefs(ckpt.userPrompt);
			const uTok = estimateTextTokens(ckpt.userPrompt);
			if (uTok > 0) {
				userItems.push({
					id: `user:${ckpt.id}`,
					label: ckpt.id,
					tokens: uTok,
					color: "\x1b[96m",
					detail: ckpt.title,
				});
			}
			const aTok = estimateTextTokens(ckpt.assistantText);
			if (aTok > 0) {
				assistantItems.push({
					id: `asst:${ckpt.id}`,
					label: ckpt.id,
					tokens: aTok,
					color: "\x1b[34m",
					detail: ckpt.title,
				});
			}
			const tTok = estimateTextTokens(ckpt.thinkingText);
			if (tTok > 0) {
				thinkingItems.push({
					id: `think:${ckpt.id}`,
					label: ckpt.id,
					tokens: tTok,
					color: "\x1b[95m",
					detail: ckpt.title,
				});
			}
			for (const tool of ckpt.tools) {
				const argTok = Math.max(12, estimateTextTokens(tool.target) + estimateTextTokens(tool.name));
				const resTok = estimateTextTokens(tool.output);
				const bucket = toolCallBuckets.get(tool.name) ?? {
					calls: 0,
					argTokens: 0,
					resultTokens: 0,
				};
				bucket.calls++;
				bucket.argTokens += argTok;
				bucket.resultTokens += resTok;
				toolCallBuckets.set(tool.name, bucket);

				const fileKind = classifyFileTool(tool.name);
				if (fileKind) {
					let ops: Array<{ path: string; source: "read" | "edit" | "write" }> = [];
					if (fileKind === "codemode") {
						const codeStr = typeof tool.args?.code === "string" ? tool.args.code : "";
						ops = extractCodemodeFileOps(codeStr);
					} else {
						const argPaths = extractToolFilePaths(tool.args);
						const paths = argPaths.length > 0 ? argPaths : tool.target.trim() ? [tool.target.trim()] : [];
						ops = paths.map((p) => ({ path: p, source: fileKind }));
					}
					if (ops.length > 0) {
						const perOpTok = Math.max(1, Math.round((argTok + resTok) / ops.length));
						for (const op of ops) {
							recordFile(op.path, op.source, perOpTok, true);
						}
					}
				}
			}
			for (const diff of ckpt.diffs) {
				if (!diff.path) continue;
				const norm = normalizeContextFilePath(diff.path, input.cwd);
				if (!norm) continue;
				if (fileBuckets.has(norm.key)) {
					fileBuckets.get(norm.key)!.sources.add("edit");
				} else {
					const diffTok = estimateTextTokens(diff.lines.map((l) => l.text).join("\n"));
					recordFile(diff.path, "edit", Math.max(1, diffTok), true);
				}
			}
		}
	}

	// Build Tool Calls & Results category
	const toolCallItems: ContextTreemapItem[] = [];
	let tcIdx = 0;
	let totalCalls = 0;
	for (const [toolName, b] of toolCallBuckets) {
		const total = b.argTokens + b.resultTokens;
		if (total <= 0) continue;
		totalCalls += b.calls;
		toolCallItems.push({
			id: `toolcall:${toolName}`,
			label: toolName,
			tokens: total,
			color: colorForIndex(tcIdx++),
			detail: `${b.calls} call${b.calls === 1 ? "" : "s"} · args ${formatTokenCount(b.argTokens)} / out ${formatTokenCount(b.resultTokens)}`,
		});
	}
	const toolCallsTotal = toolCallItems.reduce((s, i) => s + i.tokens, 0);
	if (toolCallsTotal > 0) {
		categories.push({
			id: "tool-calls",
			label: "Tool Calls",
			shortLabel: "Tools",
			tokens: toolCallsTotal,
			color: "\x1b[33m",
			detail: `${totalCalls} call${totalCalls === 1 ? "" : "s"} across ${toolCallItems.length} tool${toolCallItems.length === 1 ? "" : "s"}`,
			children: sortDescByTokens(toolCallItems),
		});
	}

	const asstTotal = assistantItems.reduce((s, i) => s + i.tokens, 0);
	if (asstTotal > 0) {
		categories.push({
			id: "assistant",
			label: "Assistant",
			shortLabel: "Asst",
			tokens: asstTotal,
			color: "\x1b[34m",
			detail: `${assistantItems.length} message${assistantItems.length === 1 ? "" : "s"}`,
			children: sortDescByTokens(assistantItems),
		});
	}

	const userTotal = userItems.reduce((s, i) => s + i.tokens, 0);
	if (userTotal > 0) {
		categories.push({
			id: "user",
			label: "User Prompts",
			shortLabel: "User",
			tokens: userTotal,
			color: "\x1b[96m",
			detail: `${userItems.length} prompt${userItems.length === 1 ? "" : "s"}`,
			children: sortDescByTokens(userItems),
		});
	}

	const thinkTotal = thinkingItems.reduce((s, i) => s + i.tokens, 0);
	if (thinkTotal > 0) {
		categories.push({
			id: "thinking",
			label: "Thinking",
			shortLabel: "Think",
			tokens: thinkTotal,
			color: "\x1b[95m",
			detail: `${thinkingItems.length} reasoning block${thinkingItems.length === 1 ? "" : "s"}`,
			children: sortDescByTokens(thinkingItems),
		});
	}

	if (compactionTokens > 0) {
		categories.push({
			id: "compaction",
			label: "Compaction",
			shortLabel: "Compact",
			tokens: compactionTokens,
			color: "\x1b[93m",
			detail: "Compacted history summary",
		});
	}

	if (imageCount > 0) {
		categories.push({
			id: "images",
			label: "Images / Media",
			shortLabel: "Images",
			tokens: imageCount * IMAGE_TOKENS_ESTIMATE,
			color: "\x1b[91m",
			detail: `${imageCount} image${imageCount === 1 ? "" : "s"} (~${formatTokenCount(IMAGE_TOKENS_ESTIMATE)}/img)`,
		});
	}

	const estimatedUsedTokens = categories.reduce((s, c) => s + c.tokens, 0);
	const reportedTokens = isLatestCheckpoint
		? input.contextUsage && typeof input.contextUsage.tokens === "number"
			? Math.max(0, Math.round(input.contextUsage.tokens))
			: historicalReportedTokens
		: historicalReportedTokens;
	const contextWindow =
		input.contextUsage && typeof input.contextUsage.contextWindow === "number" && input.contextUsage.contextWindow > 0
			? Math.round(input.contextUsage.contextWindow)
			: 200_000;

	// If provider-reported token count significantly exceeds our char-based estimate (e.g. framing/cache/tokenizer delta),
	// surface the delta honestly as an Overhead block so proportions stay truthful.
	if (
		reportedTokens !== null &&
		reportedTokens > 0 &&
		estimatedUsedTokens > 0 &&
		reportedTokens > estimatedUsedTokens * 1.2
	) {
		const delta = reportedTokens - estimatedUsedTokens;
		categories.push({
			id: "overhead",
			label: "Framing / Other",
			shortLabel: "Other",
			tokens: delta,
			color: "\x1b[2m",
			detail: "Provider framing, hidden metadata & tokenizer variance",
		});
	}

	const sorted = sortDescByTokens(categories);
	const usedTokens = reportedTokens ?? estimatedUsedTokens;
	const freeTokens = Math.max(0, contextWindow - usedTokens);
	const activeCkpt = targetCkpt ?? latestCkpt;
	const branchCache = analyzeBranchCacheTelemetry(
		entries,
		isLatestCheckpoint ? { pendingPrefixBustReason: input.liveCacheSummary?.pendingPrefixBustReason } : undefined,
	);
	let cacheSummary: PromptCacheSummary | undefined;
	if (isLatestCheckpoint && input.liveCacheSummary && (input.liveCacheSummary.turnCount > 0 || input.liveCacheSummary.pendingPrefixBustReason)) {
		cacheSummary = input.liveCacheSummary;
	} else if (branchCache) {
		cacheSummary = branchCache;
	} else if (input.liveCacheSummary && (input.liveCacheSummary.turnCount > 0 || input.liveCacheSummary.pendingPrefixBustReason)) {
		cacheSummary = input.liveCacheSummary;
	}

	const filesInContext: ContextFileEntry[] = [...fileBuckets.values()]
		.map((b) => ({
			path: b.displayPath,
			rawPath: b.rawPath,
			tokens: b.tokens,
			sources: CONTEXT_FILE_SOURCE_ORDER.filter((s) => b.sources.has(s)),
			touches: Math.max(1, b.touches),
		}))
		.sort((a, b) => b.tokens - a.tokens || a.path.localeCompare(b.path));

	return {
		reportedTokens,
		contextWindow,
		estimatedUsedTokens,
		usedTokens,
		freeTokens,
		checkpointId: activeCkpt?.id,
		checkpointIndex: activeCkpt?.index,
		totalCheckpoints: input.checkpoints.length,
		isLatestCheckpoint,
		categories: sorted,
		filesInContext,
		...(cacheSummary ? { cacheSummary } : {}),
		...(input.quotaSnapshots ? { quotaSnapshots: input.quotaSnapshots } : {}),
	};
}

// ── ncdu-style Context Usage Bar Renderer ───────────────────────────────────

export const PARENT_DIR_ITEM_ID = "__parent__";
export const CONTEXT_FILE_ITEM_PREFIX = "file:";

export interface ContextTreemapRenderOptions {
	snapshot: ContextTreemapSnapshot;
	drillPath: readonly string[];
	selectedIndex: number;
	showWindowFree: boolean;
	isFocused?: boolean;
	startX: number;
	startY: number;
	width: number;
	height: number;
	hitRegions: HitRegion[];
}

export interface ContextTreemapRenderResult {
	lines: string[];
	activeItems: ContextTreemapItem[];
	clampedIndex: number;
	breadcrumbs: string[];
}

export function resolveDrilledItems(
	snapshot: ContextTreemapSnapshot,
	drillPath: readonly string[],
	_showWindowFree = true,
): { items: ContextTreemapItem[]; breadcrumbs: string[]; parentDetail?: string; parentTokens?: number } {
	let currentItems: ContextTreemapItem[] = [...snapshot.categories];
	const breadcrumbs: string[] = [];
	let parentDetail: string | undefined;
	let parentTokens: number | undefined;

	for (const id of drillPath) {
		const found = currentItems.find((i) => i.id === id);
		if (!found || !found.children || found.children.length === 0) break;
		breadcrumbs.push(found.label);
		parentDetail = found.detail;
		parentTokens = found.tokens;
		currentItems = found.children;
	}

	return { items: currentItems, breadcrumbs, parentDetail, parentTokens };
}

export interface ContextActiveItemsResult {
	activeItems: ContextTreemapItem[];
	rawCategoryItems: ContextTreemapItem[];
	fileStartIdx: number;
	breadcrumbs: string[];
	parentTokens?: number;
}

export function buildContextActiveItems(
	snapshot: ContextTreemapSnapshot,
	drillPath: readonly string[],
	showWindowFree = true,
): ContextActiveItemsResult {
	const { items: rawCategoryItems, breadcrumbs, parentTokens } = resolveDrilledItems(
		snapshot,
		drillPath,
		showWindowFree,
	);
	const isRoot = breadcrumbs.length === 0;
	const activeItems: ContextTreemapItem[] = [];
	if (!isRoot) {
		activeItems.push({
			id: PARENT_DIR_ITEM_ID,
			label: "..",
			tokens: 0,
			color: PALETTE.info,
			detail: "parent level",
		});
	}
	for (const item of rawCategoryItems) {
		if (item.tokens > 0) activeItems.push(item);
	}
	let fileStartIdx = -1;
	const files = snapshot.filesInContext ?? [];
	if (isRoot && files.length > 0) {
		fileStartIdx = activeItems.length;
		for (const file of files) {
			activeItems.push({
				id: `${CONTEXT_FILE_ITEM_PREFIX}${file.rawPath}`,
				label: file.path,
				tokens: file.tokens,
				color: colorForFileSources(file.sources),
				detail: formatFileSourcesCompact(file),
			});
		}
	}
	return { activeItems, rawCategoryItems, fileStartIdx, breadcrumbs, parentTokens };
}

function formatFixedPercent(part: number, total: number): string {
	if (total <= 0 || part <= 0) return " 0.0%";
	const pct = (part / total) * 100;
	if (pct >= 99.95) return " 100%";
	return `${pct.toFixed(1).padStart(4)}%`;
}

function renderNcduBar(ratio: number, barWidth: number, hasTokens: boolean): string {
	const clamped = Math.max(0, Math.min(1, ratio));
	const filled = Math.round(clamped * barWidth);
	if (filled > 0) {
		return `${"█".repeat(Math.min(barWidth, filled))}${"░".repeat(Math.max(0, barWidth - filled))}`;
	}
	if (hasTokens && barWidth >= 2) {
		return `${getGlyphs().barTiny}${"░".repeat(barWidth - 1)}`;
	}
	return "░".repeat(barWidth);
}

function renderNcduRow(options: {
	width: number;
	barWidth: number;
	tokens: number;
	denominator: number;
	label: string;
	isDir: boolean;
	detail?: string;
	color: string;
	selected: boolean;
	focused?: boolean;
	isFree?: boolean;
	isFile?: boolean;
}): string {
	const {
		width,
		barWidth,
		tokens,
		denominator,
		label,
		isDir,
		detail,
		color,
		selected,
		focused = true,
		isFree = false,
		isFile = false,
	} = options;

	const tokStr = formatTokenCount(tokens).padStart(6);
	const pctStr = formatFixedPercent(tokens, denominator);
	const share = denominator > 0 ? tokens / denominator : 0;
	const barRaw = renderNcduBar(share, barWidth, tokens > 0);
	const prefixPlain = `  ${tokStr} ${pctStr} [${barRaw}]  `;
	const prefixW = visibleWidth(prefixPlain);
	let displayLabel = isDir ? `${label}/` : label;
	let fittedDetail = "";
	if (isFile) {
		const showDetail = Boolean(detail) && width >= 54;
		const detailCap = showDetail ? Math.min(18, visibleWidth(detail!) + 3) : 1;
		const maxLabelW = Math.max(8, width - prefixW - detailCap);
		displayLabel = truncatePathLeft(displayLabel, maxLabelW);
		const availDetailW = width - prefixW - visibleWidth(displayLabel) - 3;
		if (showDetail && availDetailW >= 3) {
			fittedDetail = truncateToWidth(detail!, availDetailW, "…");
		}
	} else {
		const leftPlainCheck = `${prefixPlain}${displayLabel}`;
		const availDetailW = width - visibleWidth(leftPlainCheck) - 5;
		fittedDetail =
			detail && width >= 68 && availDetailW >= 8
				? truncateToWidth(detail, availDetailW, "…")
				: "";
	}
	const leftPlain = `${prefixPlain}${displayLabel}`;
	const rightRaw = fittedDetail ? `  ${fittedDetail} ` : " ";

	if (selected && focused) {
		return paintSelectedRow(fillRow(leftPlain, rightRaw, width));
	}

	const barPainted = isFree
		? paint(barRaw, PALETTE.inkMuted)
		: paint(barRaw, color);
	const bracketL = paint("[", PALETTE.border);
	const bracketR = paint("]", PALETTE.border);
	const labelPainted = selected
		? paint(displayLabel, PALETTE.accent, PALETTE.bold)
		: isFree
			? paint(displayLabel, PALETTE.inkMuted)
			: isDir
				? paint(displayLabel, color, PALETTE.bold)
				: paint(displayLabel, PALETTE.ink);
	const tokPainted = selected
		? paint(tokStr, PALETTE.accent, PALETTE.bold)
		: isFree
			? paint(tokStr, PALETTE.inkMuted)
			: paint(tokStr, PALETTE.ink, PALETTE.bold);
	const pctPainted = paint(pctStr, PALETTE.inkMuted);
	const lead = "  ";
	const left = `${lead}${tokPainted} ${pctPainted} ${bracketL}${barPainted}${bracketR}  ${labelPainted}`;
	const right = fittedDetail ? paint(rightRaw, PALETTE.inkMuted) : " ";
	return fillRow(left, right, width);
}

export function renderContextTreemapViewport(
	options: ContextTreemapRenderOptions,
): ContextTreemapRenderResult {
	const {
		snapshot,
		drillPath,
		showWindowFree,
		startX,
		startY,
		width,
		height,
		hitRegions,
	} = options;

	const {
		activeItems,
		rawCategoryItems: rawItems,
		fileStartIdx,
		breadcrumbs,
		parentTokens,
	} = buildContextActiveItems(snapshot, drillPath, showWindowFree);

	const out: string[] = [];
	const totalUsed = snapshot.usedTokens;
	const windowTok = snapshot.contextWindow;
	const freeTok = Math.max(0, windowTok - totalUsed);
	const usedPct = formatPercent(totalUsed, windowTok);
	const freePct = formatPercent(freeTok, windowTok);
	const isRoot = breadcrumbs.length === 0;

	const isFocused = options.isFocused ?? true;
	const ckptTag = snapshot.checkpointId
		? snapshot.isLatestCheckpoint === false
			? paint(`@${snapshot.checkpointId}`, PALETTE.accent, PALETTE.bold)
			: paint(`@${snapshot.checkpointId}`, PALETTE.info, PALETTE.bold)
		: "";

	// Row 0: Breadcrumb header + checkpoint + Used/Free summary + Window/Used toggle
	const crumbParts = [
		breadcrumbs.length > 0
			? paint("‹ Context", PALETTE.info, PALETTE.bold)
			: paint("Context", PALETTE.accent, PALETTE.bold),
		...breadcrumbs.map((b, idx) =>
			paint(
				b,
				idx === breadcrumbs.length - 1 ? PALETTE.accent : PALETTE.inkMuted,
				idx === breadcrumbs.length - 1 ? PALETTE.bold : "",
			),
		),
	];
	const crumbStr = crumbParts.join(paint(" › ", PALETTE.border));
	const usageCore =
		isRoot
			? `${formatTokenCount(totalUsed)}/${formatTokenCount(windowTok)} (${usedPct})`
			: `${formatTokenCount(parentTokens ?? totalUsed)} (${formatPercent(parentTokens ?? totalUsed, windowTok)} of window)`;
	const usageStr =
		isRoot && width >= 72
			? `${ckptTag ? `${ckptTag}  ` : ""}${paint(usageCore, PALETTE.ink)} ${paint(`· ${freePct} free`, PALETTE.inkMuted)}`
			: `${ckptTag ? `${ckptTag} ` : ""}${paint(usageCore, PALETTE.ink)}`;

	const modePillRaw = showWindowFree ? "Window (f)" : "Used (f)";
	const modePill = paint(modePillRaw, PALETTE.accent, PALETTE.bold);

	const headerLeft = ` ${crumbStr}  ${usageStr}`;
	const headerRight = `${modePill} `;
	out.push(fillRow(headerLeft, headerRight, width));

	if (breadcrumbs.length > 0) {
		hitRegions.push({
			x: startX + 1,
			y: startY,
			width: 9,
			height: 1,
			action: { type: "context_zoom_out" },
		});
	}
	const pillW = visibleWidth(modePill);
	hitRegions.push({
		x: Math.max(startX, startX + width - pillW - 1),
		y: startY,
		width: pillW,
		height: 1,
		action: { type: "toggle_context_window_mode" },
	});

	// Row 1: Subtle header divider
	if (height >= 4) {
		out.push(padRight(` ${paint("─".repeat(Math.max(4, width - 2)), PALETTE.border)}`, width));
	}

	const barWidth = Math.max(8, Math.min(24, Math.floor(width * 0.24)));

	// Pinned remaining Free Context bar at top of root view when in Window mode
	const showFreeHeaderRow = isRoot && showWindowFree && freeTok > 0 && height >= 6;
	if (showFreeHeaderRow) {
		const freeRowY = startY + out.length;
		out.push(
			renderNcduRow({
				width,
				barWidth,
				tokens: freeTok,
				denominator: windowTok,
				label: "Free Context",
				isDir: false,
				detail: "remaining",
				color: PALETTE.inkMuted,
				selected: false,
				isFree: true,
			}),
		);
		hitRegions.push({
			x: startX,
			y: freeRowY,
			width,
			height: 1,
			action: { type: "toggle_context_window_mode" },
		});
		out.push(padRight(` ${paint(getGlyphs().dashRule.repeat(Math.max(4, width - 2)), PALETTE.border)}`, width));
	}

	// activeItems is built above via buildContextActiveItems (categories + root Files in Context)

	// Prompt-cache telemetry & break diagnostics strip (when cache data or pending bust exists)
	const cs = snapshot.cacheSummary;
	if (isRoot && cs && height >= 8 && (cs.totalCacheRead > 0 || cs.totalCacheWrite > 0 || cs.lastTurnMissed || (cs.pendingPrefixBustReason && cs.isWarm))) {
		const hitPctNum = Math.round((cs.lastTurnMissed ? cs.lastHitRate : cs.hitRate) * 100);
		const hitColor =
			cs.lastTurnMissed || hitPctNum < 40
				? PALETTE.danger
				: hitPctNum < 75
					? PALETTE.accent
					: PALETTE.success;
		const readStr = formatTokenCount(cs.totalCacheRead);
		const writeStr = formatTokenCount(cs.totalCacheWrite);
		const savingsPart =
			cs.estimatedSavingsUsd > 0
				? ` · saved ${formatSavingsUsd(cs.estimatedSavingsUsd)}`
				: "";
		const breaksPart =
			cs.breakCount > 0
				? ` · ${cs.breakCount} ${cs.breakCount === 1 ? "break" : "breaks"}`
				: "";
		if (cs.lastTurnMissed && cs.lastBreak) {
			const head =
				` ${paint("! Cache miss", PALETTE.danger, PALETTE.bold)} ` +
				`${paint(`(${hitPctNum}% hit${breaksPart})`, PALETTE.danger)}` +
				`${paint(` · read ${readStr} · write ${writeStr}${savingsPart}`, PALETTE.inkMuted)}`;
			out.push(padRight(truncateToWidth(head, width, "…"), width));
			if (height >= 12) {
				const causeLine = `   ${paint("Cause:", PALETTE.accent, PALETTE.bold)} ${paint(cs.lastBreak.detail, PALETTE.ink)}`;
				out.push(padRight(truncateToWidth(causeLine, width, "…"), width));
			}
		} else if (cs.pendingPrefixBustReason && cs.isWarm) {
			const warnLine =
				` ${paint("! Prefix cache will re-warm next turn", PALETTE.accent, PALETTE.bold)} ` +
				`${paint(`· ${cs.pendingPrefixBustReason}`, PALETTE.inkMuted)}`;
			out.push(padRight(truncateToWidth(warnLine, width, "…"), width));
		} else {
			const cacheLine =
				` ${paint(`Cache ${hitPctNum}% hit`, hitColor, PALETTE.bold)}` +
				`${paint(` · read ${readStr} · write ${writeStr}${savingsPart}${breaksPart}`, PALETTE.inkMuted)}`;
			out.push(padRight(truncateToWidth(cacheLine, width, "…"), width));
			if (cs.lastBreak && height >= 13) {
				const lastBreakLine = `   ${paint("Last break:", PALETTE.inkMuted)} ${paint(`${cs.lastBreak.checkpointId ? `@${cs.lastBreak.checkpointId} · ` : ""}${cs.lastBreak.detail}`, PALETTE.inkMuted)}`;
				out.push(padRight(truncateToWidth(lastBreakLine, width, "…"), width));
			}
		}
	}

	if (activeItems.length === 0) {
		out.push(padRight("", width));
		out.push(
			padRight(
				paint("  No context usage recorded yet — send a prompt to see breakdown.", PALETTE.inkMuted),
				width,
			),
		);
		if (isRoot && snapshot.quotaSnapshots && snapshot.quotaSnapshots.length > 0) {
			const innerWidth = Math.max(0, width - 2);
			const quotaLines = renderContextQuotaSection(snapshot.quotaSnapshots, innerWidth);
			if (quotaLines.length > 0) {
				out.push(padRight("", width));
				for (const line of quotaLines) {
					if (out.length >= height) break;
					out.push(padRight(truncateToWidth(` ${line}`, width, "…"), width));
				}
			}
		}
		while (out.length < height) out.push(padRight("", width));
		return { lines: out.slice(0, height), activeItems: [], clampedIndex: 0, breadcrumbs };
	}

	const clampedIndex = Math.max(0, Math.min(options.selectedIndex, activeItems.length - 1));

	// Reserve bottom 3 rows for selected-item summary strip when space allows
	const showFooter = height >= 10;
	const footerHeight = showFooter ? 3 : 0;
	const listHeight = Math.max(1, height - out.length - footerHeight);

	// Denominator for bar & percentage scaling:
	// - Root + Window mode: full context window (so Free Context + Used categories share one scale!)
	// - Root + Used mode: total used tokens (zoomed in 100% on used items)
	// - Drilled in: sum of items in current level (just like ncdu inside a subdirectory)
	const levelSum = rawItems.reduce((s, i) => s + Math.max(0, i.tokens), 0);
	const denominator = isRoot
		? showWindowFree
			? Math.max(1, windowTok)
			: Math.max(1, levelSum)
		: Math.max(1, levelSum);

	const files = snapshot.filesInContext ?? [];
	const fileById = new Map<string, ContextFileEntry>();
	for (const f of files) fileById.set(`${CONTEXT_FILE_ITEM_PREFIX}${f.rawPath}`, f);

	type DisplayRow =
		| { kind: "item"; itemIndex: number }
		| { kind: "spacer" }
		| { kind: "section"; label: string; meta: string }
		| { kind: "quota"; line: string };
	const displayRows: DisplayRow[] = [];
	const catEnd = fileStartIdx >= 0 ? fileStartIdx : activeItems.length;
	for (let i = 0; i < catEnd; i++) {
		displayRows.push({ kind: "item", itemIndex: i });
	}
	if (fileStartIdx >= 0 && files.length > 0) {
		if (catEnd > 0) displayRows.push({ kind: "spacer" });
		const filesTotalTok = files.reduce((s, f) => s + Math.max(0, f.tokens), 0);
		const countStr = `${files.length} ${files.length === 1 ? "file" : "files"}`;
		const meta = filesTotalTok > 0 ? `${countStr} · ${formatTokenCount(filesTotalTok)} tok` : countStr;
		displayRows.push({ kind: "section", label: "Files in Context", meta });
		for (let i = fileStartIdx; i < activeItems.length; i++) {
			displayRows.push({ kind: "item", itemIndex: i });
		}
	}
	if (isRoot && snapshot.quotaSnapshots && snapshot.quotaSnapshots.length > 0) {
		const innerWidth = Math.max(0, width - 2);
		const quotaLines = renderContextQuotaSection(snapshot.quotaSnapshots, innerWidth);
		if (quotaLines.length > 0) {
			if (displayRows.length > 0) displayRows.push({ kind: "spacer" });
			for (const line of quotaLines) {
				displayRows.push({ kind: "quota", line: ` ${line}` });
			}
		}
	}

	// Scroll window keeping selected display row comfortably visible
	const selectedDisplayRow = Math.max(0, displayRows.findIndex((r) => r.kind === "item" && r.itemIndex === clampedIndex));
	let scrollTop = 0;
	if (displayRows.length > listHeight) {
		const half = Math.floor(listHeight / 2);
		scrollTop = Math.max(0, Math.min(displayRows.length - listHeight, selectedDisplayRow - half));
		if (clampedIndex === activeItems.length - 1 && selectedDisplayRow < displayRows.length - 1) {
			scrollTop = Math.min(selectedDisplayRow, Math.max(0, displayRows.length - listHeight));
		}
		if (scrollTop > 0 && displayRows[scrollTop - 1]?.kind === "section" && selectedDisplayRow === scrollTop) {
			scrollTop--;
		}
	}
	const visibleEnd = Math.min(displayRows.length, scrollTop + listHeight);

	for (let r = scrollTop; r < visibleEnd; r++) {
		const disp = displayRows[r]!;
		const rowY = startY + out.length;

		if (disp.kind === "spacer") {
			out.push(padRight("", width));
			continue;
		}

		if (disp.kind === "quota") {
			out.push(padRight(truncateToWidth(disp.line, width, "…"), width));
			continue;
		}

		if (disp.kind === "section") {
			const prefix = ` ${paint("──", PALETTE.border)} ${paint(disp.label, PALETTE.ink, PALETTE.bold)} ${paint(`(${disp.meta})`, PALETTE.inkMuted)} `;
			const rem = Math.max(0, width - visibleWidth(prefix) - 1);
			const rule = rem > 0 ? paint("─".repeat(rem), PALETTE.border) : "";
			out.push(padRight(truncateToWidth(`${prefix}${rule}`, width, "…"), width));
			continue;
		}

		const i = disp.itemIndex;
		const item = activeItems[i]!;
		const isSel = i === clampedIndex;

		if (item.id === PARENT_DIR_ITEM_ID) {
			const padPrefix = " ".repeat(6 + 1 + 5 + 1 + barWidth + 2 + 2);
			const row =
				isSel && isFocused
					? paintSelectedRow(fillRow(`  ${padPrefix}/..`, " Esc back ", width))
					: isSel
						? fillRow(
								`  ${padPrefix}${paint("/..", PALETTE.accent, PALETTE.bold)}`,
								paint(" Esc back ", PALETTE.inkMuted),
								width,
							)
						: fillRow(
								`  ${padPrefix}${paint("/..", PALETTE.info, PALETTE.bold)}`,
								paint(" Esc back ", PALETTE.inkMuted),
								width,
							);
			out.push(row);
			hitRegions.push({
				x: startX,
				y: rowY,
				width,
				height: 1,
				action: { type: "context_zoom_out" },
			});
			continue;
		}

		const isFile = item.id.startsWith(CONTEXT_FILE_ITEM_PREFIX);
		const isDir = !isFile && Boolean(item.children && item.children.length > 0);
		out.push(
			renderNcduRow({
				width,
				barWidth,
				tokens: item.tokens,
				denominator,
				label: item.label,
				isDir,
				isFile,
				detail: item.detail,
				color: item.color || PALETTE.info,
				selected: isSel,
				focused: isFocused,
			}),
		);
		hitRegions.push({
			x: startX,
			y: rowY,
			width,
			height: 1,
			action: {
				type: "select_context_tile",
				index: i,
				zoom: isSel,
			},
		});
	}

	// Pad empty rows above footer
	while (out.length < height - footerHeight) {
		out.push(padRight("", width));
	}

	// Bottom selected-item detail strip (3 compact rows)
	if (showFooter) {
		const sel = activeItems[clampedIndex];
		out.push(padRight(` ${paint("─".repeat(Math.max(4, width - 2)), PALETTE.border)}`, width));
		if (sel && sel.id === PARENT_DIR_ITEM_ID) {
			out.push(
				padRight(
					` ${paint("↑", PALETTE.info, PALETTE.bold)} ${paint("Parent level", PALETTE.ink, PALETTE.bold)}  ${paint("Press Enter or Esc to zoom back out", PALETTE.inkMuted)}`,
					width,
				),
			);
			out.push(padRight("", width));
		} else if (sel) {
			const fileEntry = fileById.get(sel.id);
			const canZoom = !fileEntry && Boolean(sel.children && sel.children.length > 0);
			const shareWin = formatPercent(sel.tokens, windowTok);
			const shareUsed = formatPercent(sel.tokens, Math.max(1, totalUsed));
			const rightRaw = fileEntry
				? `${formatFileSourcesVerbose(fileEntry)} `
				: canZoom
					? `Enter open (${sel.children!.length}) `
					: breadcrumbs.length > 0
						? "Esc back "
						: "";
			const statsPlain = `${formatTokenCount(sel.tokens)} tok (${shareWin} of window · ${shareUsed} of used)`;
			const maxFileLabelW = Math.max(12, width - 5 - visibleWidth(statsPlain) - visibleWidth(rightRaw) - 2);
			const summaryLabel = fileEntry
				? truncatePathLeft(fileEntry.path, maxFileLabelW)
				: sel.label;
			const leftSummary =
				` ${paint("●", sel.color, PALETTE.bold)} ${paint(summaryLabel, PALETTE.ink, PALETTE.bold)}  ` +
				`${paint(formatTokenCount(sel.tokens), sel.color, PALETTE.bold)} ${paint(`tok (${shareWin} of window · ${shareUsed} of used)`, PALETTE.inkMuted)}`;
			const rightSummary = fileEntry
				? paint(rightRaw, PALETTE.inkMuted)
				: canZoom
					? paint(rightRaw, PALETTE.accent)
					: rightRaw
						? paint(rightRaw, PALETTE.inkMuted)
						: "";
			out.push(fillRow(leftSummary, rightSummary, width));

			// Compact sub-preview or detail line
			if (fileEntry) {
				const detailLine = fileEntry.rawPath || formatFileSourcesVerbose(fileEntry);
				out.push(
					padRight(
						`   ${paint(truncatePathLeft(detailLine, Math.max(10, width - 4)), PALETTE.inkMuted)}`,
						width,
					),
				);
			} else if (sel.children && sel.children.length > 0) {
				const topPreview = sel.children
					.slice(0, 3)
					.map((c) => `${c.label} ${formatTokenCount(c.tokens)}`)
					.join(" · ");
				const more = sel.children.length > 3 ? ` · +${sel.children.length - 3} more` : "";
				out.push(
					padRight(
						`   ${paint(truncateToWidth(`${topPreview}${more}`, Math.max(10, width - 4), "…"), PALETTE.inkMuted)}`,
						width,
					),
				);
			} else if (sel.detail) {
				out.push(
					padRight(
						`   ${paint(truncateToWidth(sel.detail, Math.max(10, width - 4), "…"), PALETTE.inkMuted)}`,
						width,
					),
				);
			} else {
				out.push(padRight("", width));
			}
		}
	}

	while (out.length < height) out.push(padRight("", width));
	return {
		lines: out.slice(0, height),
		activeItems,
		clampedIndex,
		breadcrumbs,
	};
}
