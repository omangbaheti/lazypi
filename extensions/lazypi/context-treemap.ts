import { homedir } from "node:os";
import { basename, isAbsolute, resolve } from "node:path";
import { truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import { PALETTE, fillRow, padRight, paint, paintSelectedRow } from "./ansi.ts";
import { analyzeBranchCacheTelemetry, formatSavingsUsd } from "./cache-telemetry.ts";
import type { ProviderQuotaSnapshot } from "./quota-tracker.ts";
import { renderContextQuotaSection } from "./quota-view.ts";
import { GROUP_COLOR_PALETTE } from "./skill-groups.ts";
import { getGlyphs, normalizeLineEndings } from "./terminal.ts";
import type { Checkpoint, HitRegion, ManagedMcpServer, ManagedSkill, PromptCacheSummary } from "./types.ts";
import { HitRegistry, clampIndex, fitCell } from "./ui-kit.ts";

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
	contextUsage?: { tokens: number | null; contextWindow: number; percent: number | null };
	targetCheckpoint?: Checkpoint;
	systemPrompt?: string;
	systemPromptSkills?: ReadonlyArray<{ name: string; description?: string; filePath?: string; disableModelInvocation?: boolean }>;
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
export interface ContextActiveItemsResult {
	activeItems: ContextTreemapItem[];
	rawCategoryItems: ContextTreemapItem[];
	fileStartIdx: number;
	breadcrumbs: string[];
	parentTokens?: number;
}

export const PARENT_DIR_ITEM_ID = "__parent__";
export const CONTEXT_FILE_ITEM_PREFIX = "file:";

const IMAGE_TOKENS_ESTIMATE = 1600;
const SOURCE_ORDER: readonly ContextFileSource[] = ["context", "read", "edit", "write", "skill", "mention"];
const SOURCE_LABELS: Record<ContextFileSource, [string, string]> = {
	context: ["ctx", "system context"],
	read: ["read", "read"],
	edit: ["edit", "edit"],
	write: ["write", "write"],
	skill: ["skill", "injected skill"],
	mention: ["@", "@mention"],
};
const READ_TOOLS = new Set(["read", "read_file", "view_file", "fs_read", "read_many_files", "open_file"]);
const EDIT_TOOLS = new Set([
	"edit", "edit_file", "replace_file_content", "multi_replace_file_content",
	"multi_edit", "patch", "apply_patch", "str_replace", "str_replace_editor", "fs_edit",
]);
const WRITE_TOOLS = new Set(["write", "write_file", "create_file", "write_to_file", "fs_write", "save_file"]);
const BARE_MENTION_EXT_RE =
	/\.(?:ts|tsx|mts|cts|js|jsx|mjs|cjs|json|jsonc|md|mdx|txt|py|rs|go|sh|bash|zsh|fish|yml|yaml|toml|css|scss|less|html|htm|xml|svg|sql|el|org|c|h|cc|cpp|hpp|java|kt|swift|rb|php|lua|zig|nix|env|lock|cfg|ini|conf|diff|patch|csv|tsv|png|jpg|jpeg|webp|gif|pdf)$/i;
const MENTION_RE =
	/(?:^|[\s(\[{"'])@((?:~\/|\.\.?\/|\/)?[A-Za-z0-9_.\-]+(?:\/[A-Za-z0-9_.\-]+)+|(?:~\/|\.\.?\/|\/)?[A-Za-z0-9_.\-]+\.[A-Za-z0-9_+\-]+)(?::\d+(?:-\d+)?)?(?=$|[\s)\]}"',;!?])/g;
const SINGLE_PATH_KEYS = ["path", "file_path", "filePath", "Path", "target_file", "TargetFile", "file", "filename", "absolute_path"];

type FileOp = { path: string; source: "read" | "edit" | "write" };
type FileBucket = { rawPath: string; displayPath: string; tokens: number; sources: Set<ContextFileSource>; touches: number };
type ToolBucket = { calls: number; argTokens: number; resultTokens: number };

const plural = (n: number, one: string, many = `${one}s`): string => `${n} ${n === 1 ? one : many}`;
const colorForIndex = (idx: number): string => GROUP_COLOR_PALETTE[idx % GROUP_COLOR_PALETTE.length]!;
const sortDescByTokens = (items: ContextTreemapItem[]): ContextTreemapItem[] =>
	items.filter((i) => i.tokens > 0).sort((a, b) => b.tokens - a.tokens || a.label.localeCompare(b.label));
const sumTokens = (items: readonly { tokens: number }[]): number => items.reduce((s, i) => s + i.tokens, 0);
const previewLine = (text: string): string => text.replace(/\s+/g, " ").trim().slice(0, 44);
const getOrInit = <K, V>(map: Map<K, V>, key: K, init: () => V): V => {
	let v = map.get(key);
	if (v === undefined) { v = init(); map.set(key, v); }
	return v;
};

export const estimateTextTokens = (text: string | undefined): number => (text ? Math.ceil(text.length / 4) : 0);

export function formatTokenCount(tokens: number): string {
	const safe = Math.max(0, Math.round(tokens));
	if (safe >= 1_000_000) { const m = safe / 1_000_000; return m >= 10 ? `${Math.round(m)}M` : `${m.toFixed(1)}M`; }
	if (safe >= 1000) { const k = safe / 1000; return k >= 100 ? `${Math.round(k)}k` : `${k.toFixed(1)}k`; }
	return String(safe);
}

export function formatPercent(part: number, total: number): string {
	if (total <= 0 || part <= 0) return "0%";
	const pct = (part / total) * 100;
	return pct < 1 ? "<1%" : pct < 10 ? `${pct.toFixed(1)}%` : `${Math.round(pct)}%`;
}

function formatFixedPercent(part: number, total: number): string {
	if (total <= 0 || part <= 0) return " 0.0%";
	const pct = (part / total) * 100;
	return pct >= 99.95 ? " 100%" : `${pct.toFixed(1).padStart(4)}%`;
}

function estimateJsonTokens(value: unknown): number {
	if (value === undefined || value === null) return 0;
	if (typeof value === "string") return estimateTextTokens(value);
	try { return estimateTextTokens(JSON.stringify(value)); } catch { return 0; }
}

function cleanSourceGroupName(source: string | undefined): string {
	let s = source?.trim() ?? "";
	if (!s || s === "builtin" || s === "core") return "Core tools";
	s = s.replace(/^(?:npm|git):/, "");
	const atIdx = s.lastIndexOf("@");
	if (atIdx > 0) s = s.slice(0, atIdx);
	return s.replace(/\.git$/, "").split("/").filter(Boolean).at(-1) || s;
}

function classifyFileTool(toolName: string): "read" | "edit" | "write" | "codemode" | undefined {
	const trimmed = toolName.trim();
	if (!trimmed) return undefined;
	const base = (trimmed.includes("__") ? trimmed.slice(trimmed.lastIndexOf("__") + 2) : trimmed).toLowerCase();
	if (base === "codemode") return "codemode";
	return READ_TOOLS.has(base) ? "read" : EDIT_TOOLS.has(base) ? "edit" : WRITE_TOOLS.has(base) ? "write" : undefined;
}

function normalizeContextFilePath(
	rawInput: string,
	cwd?: string,
): { key: string; rawPath: string; displayPath: string } | undefined {
	let cleaned = rawInput.trim().replace(/^["'`]+|["'`]+$/g, "").trim();
	if (cleaned.startsWith("@")) cleaned = cleaned.slice(1).trim();
	if (cleaned.startsWith("file://")) cleaned = cleaned.slice(7);
	if (!cleaned || /^[a-z][a-z0-9+.-]*:\/\//i.test(cleaned) || /[*?\n\r]/.test(cleaned)) return undefined;
	cleaned = cleaned.replace(/:\d+(?:-\d+)?$/, "");
	if (!cleaned || cleaned.endsWith("/") || cleaned === "." || cleaned === "..") return undefined;

	const home = homedir();
	const normHome = home ? resolve(home) : "";
	const expanded = cleaned.startsWith("~/") && normHome ? resolve(normHome, cleaned.slice(2)) : cleaned;
	const normCwd = cwd ? resolve(cwd) : undefined;
	const canonical = isAbsolute(expanded) ? resolve(expanded) : normCwd ? resolve(normCwd, expanded) : expanded.replace(/^\.\//, "");
	if (normCwd && canonical === normCwd) return undefined;
	const displayPath = normCwd && canonical.startsWith(`${normCwd}/`)
		? canonical.slice(normCwd.length + 1)
		: normHome && canonical.startsWith(`${normHome}/`)
			? `~/${canonical.slice(normHome.length + 1)}`
			: canonical.replace(/^\.\//, "");
	return { key: canonical, rawPath: canonical, displayPath };
}

function extractToolFilePaths(args: unknown): string[] {
	if (!args || typeof args !== "object") return [];
	const rec = args as Record<string, unknown>;
	const paths: string[] = [];
	for (const key of SINGLE_PATH_KEYS) {
		const v = rec[key];
		if (typeof v === "string" && v.trim()) paths.push(v.trim());
	}
	for (const key of ["paths", "files", "file_paths"]) {
		const v = rec[key];
		if (Array.isArray(v)) for (const item of v) if (typeof item === "string" && item.trim()) paths.push(item.trim());
	}
	for (const key of ["patch", "input"]) {
		const v = rec[key];
		if (typeof v !== "string" || !v) continue;
		for (const m of v.matchAll(/^\*\*\*\s+(?:Update|Add|Delete)\s+File:\s*(.+)$/gm)) if (m[1]?.trim()) paths.push(m[1].trim());
		for (const m of v.matchAll(/^\+\+\+\s+b\/(.+)$/gm)) if (m[1]?.trim()) paths.push(m[1].trim());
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
			if (escaped) escaped = false;
			else if (ch === "\\") escaped = true;
			else if (ch === quote) quote = null;
			continue;
		}
		if (ch === '"' || ch === "'" || ch === "`") quote = ch;
		else if (ch === "{") depth++;
		else if (ch === "}" && --depth === 0) return src.slice(openIdx + 1, i);
	}
	return src.slice(openIdx + 1, end);
}

function extractCodemodeFileOps(code: string): FileOp[] {
	if (!code) return [];
	const ops: FileOp[] = [];
	const pathPropRe = /(?:^|[,\s{])(?:path|file_path|filePath)\s*:\s*(?:"([^"\\\n]*)"|'([^'\\\n]*)'|`([^`$\\\n]*)`)/;
	for (const m of code.matchAll(/\btools\.(read|read_file|view_file|edit|edit_file|write|write_file)\s*\(\s*\{/g)) {
		const kind = classifyFileTool(m[1]!);
		if (!kind || kind === "codemode") continue;
		const pm = pathPropRe.exec(extractBalancedBraces(code, (m.index ?? 0) + m[0].length - 1));
		const p = (pm?.[1] ?? pm?.[2] ?? pm?.[3] ?? "").trim();
		if (p) ops.push({ path: p, source: kind });
	}
	return ops;
}

function extractFileOps(toolName: string, args: unknown, fallbackTarget?: string): FileOp[] {
	const kind = classifyFileTool(toolName);
	if (!kind) return [];
	if (kind === "codemode") {
		const code = args && typeof args === "object" ? (args as Record<string, unknown>).code : undefined;
		return extractCodemodeFileOps(typeof code === "string" ? code : "");
	}
	const argPaths = extractToolFilePaths(args);
	const paths = argPaths.length ? argPaths : fallbackTarget?.trim() ? [fallbackTarget.trim()] : [];
	return paths.map((path) => ({ path, source: kind }));
}

function extractMessageFileRefs(text: string): Array<{ path: string; source: "skill" | "mention"; tokens: number }> {
	if (!text) return [];
	const refs: Array<{ path: string; source: "skill" | "mention"; tokens: number }> = [];
	const explicit = new Set<string>();
	const stripTag = (re: RegExp, source: "skill" | "mention", src: string) =>
		src.replace(re, (full, _q: string, loc: string) => {
			const p = loc.trim();
			if (p) { explicit.add(p); refs.push({ path: p, source, tokens: estimateTextTokens(full) }); }
			return " ";
		});
	let stripped = stripTag(/<skill\b[^>]*\blocation=(["'])([^"']+)\1[^>]*>[\s\S]*?<\/skill>/gi, "skill", text);
	stripped = stripTag(/<file\b[^>]*\b(?:name|path)=(["'])([^"']+)\1[^>]*>[\s\S]*?<\/file>/gi, "mention", stripped);
	for (const m of stripped.matchAll(MENTION_RE)) {
		const cand = (m[1] ?? "").trim();
		if (!cand || /^(?:skill|thread|recall|handoff):/i.test(cand) || /^c\d+$/i.test(cand)) continue;
		if ((!cand.includes("/") && !BARE_MENTION_EXT_RE.test(cand)) || explicit.has(cand)) continue;
		refs.push({ path: cand, source: "mention", tokens: estimateTextTokens(`@${cand}`) });
	}
	return refs;
}

function formatFileSources(entry: ContextFileEntry, verbose = false): string {
	const labels = entry.sources.map((s) => SOURCE_LABELS[s][verbose ? 1 : 0]).join(verbose ? " · " : "·");
	return entry.touches > 1 ? `${labels}${verbose ? ` (${entry.touches}×)` : ` ×${entry.touches}`}` : labels;
}

function colorForFileSources(sources: readonly ContextFileSource[]): string {
	if (sources.includes("context")) return "\x1b[36m";
	if (sources.includes("skill")) return "\x1b[32m";
	if (sources.includes("edit") || sources.includes("write")) return "\x1b[33m";
	return sources.includes("read") ? "\x1b[34m" : "\x1b[96m";
}

function truncatePathLeft(pathStr: string, maxWidth: number): string {
	if (maxWidth <= 0) return "";
	if (visibleWidth(pathStr) <= maxWidth) return pathStr;
	if (maxWidth <= 2) return truncateToWidth(pathStr, maxWidth, "…");
	const parts = pathStr.split("/");
	if (parts.length > 1) {
		let acc = parts[parts.length - 1]!;
		if (visibleWidth(`…/${acc}`) <= maxWidth) {
			for (let i = parts.length - 2; i >= 0 && visibleWidth(`…/${parts[i]}/${acc}`) <= maxWidth; i--) {
				acc = `${parts[i]}/${acc}`;
			}
			return `…/${acc}`;
		}
	}
	return `…${pathStr.slice(-(maxWidth - 1))}`;
}

function sliceBranchToCheckpoint(allEntries: readonly Record<string, unknown>[], ckpt: Checkpoint): readonly Record<string, unknown>[] {
	if (ckpt.tailEntryId) {
		const tailIdx = allEntries.findIndex((e) => e.id === ckpt.tailEntryId);
		if (tailIdx >= 0) {
			let end = tailIdx + 1;
			while (end < allEntries.length) {
				const next = allEntries[end]!;
				const role = next.type === "message" && next.message && typeof next.message === "object"
					? (next.message as Record<string, unknown>).role : undefined;
				if (role === "user" || next.type === "compaction") break;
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
			if (role === "user" || role === "bashExecution") { if (++turnIdx > ckpt.index) break; }
			else if (role === "assistant" && turnIdx === 0) turnIdx = 1;
		}
		endExclusive = i + 1;
	}
	return allEntries.slice(0, endExclusive);
}

function extractUsageTokens(msg: Record<string, unknown>): number | null {
	const u = msg.usage;
	if (!u || typeof u !== "object") return null;
	const rec = u as Record<string, unknown>;
	if (typeof rec.totalTokens === "number" && Number.isFinite(rec.totalTokens) && rec.totalTokens > 0) {
		return Math.round(rec.totalTokens);
	}
	const num = (v: unknown) => (typeof v === "number" ? v : 0);
	const sum = num(rec.input) + num(rec.output) + num(rec.cacheRead) + num(rec.cacheWrite);
	return sum > 0 ? Math.round(sum) : null;
}

function walkContentText(content: unknown, onText: (text: string) => void): void {
	if (typeof content === "string") onText(content);
	else if (Array.isArray(content)) {
		for (const b of content) {
			if (b && typeof b === "object" && (b as Record<string, unknown>).type === "text" && typeof (b as Record<string, unknown>).text === "string") {
				onText((b as Record<string, unknown>).text as string);
			}
		}
	}
}

interface SnapshotCacheSlot {
	refs: readonly unknown[];
	snapshot: ContextTreemapSnapshot;
}
let snapshotCache: SnapshotCacheSlot | undefined;

function buildCacheRefs(input: ContextTreemapInput): readonly unknown[] {
	const be = input.branchEntries;
	const ck = input.checkpoints;
	return [
		input.contextUsage?.tokens, input.contextUsage?.contextWindow, input.targetCheckpoint,
		input.systemPrompt, input.systemPromptSkills, input.contextFiles, input.allTools,
		input.activeToolNames, be, be?.length, be?.at(-1), ck, ck.length, ck.at(-1),
		input.managedSkills, input.managedMcpServers, input.liveCacheSummary, input.quotaSnapshots, input.cwd,
	];
}

export function buildContextTreemapSnapshot(input: ContextTreemapInput): ContextTreemapSnapshot {
	const refs = buildCacheRefs(input);
	if (snapshotCache && snapshotCache.refs.length === refs.length && refs.every((v, i) => v === snapshotCache!.refs[i])) {
		return snapshotCache.snapshot;
	}

	const categories: ContextTreemapItem[] = [];
	const fileBuckets = new Map<string, FileBucket>();
	const toolCallBuckets = new Map<string, ToolBucket>();

	const recordFile = (rawPath: string, source: ContextFileSource, tokens: number, countTouch = true): void => {
		const norm = normalizeContextFilePath(rawPath, input.cwd);
		if (!norm) return;
		const bucket = getOrInit(fileBuckets, norm.key, () => ({
			rawPath: norm.rawPath, displayPath: norm.displayPath, tokens: 0, sources: new Set(), touches: 0,
		}));
		bucket.sources.add(source);
		bucket.tokens += Math.max(0, Math.round(tokens));
		if (countTouch) bucket.touches++;
	};
	const recordMessageRefs = (text: string): void => {
		const seen = new Set<string>();
		for (const ref of extractMessageFileRefs(text)) {
			const norm = normalizeContextFilePath(ref.path, input.cwd);
			if (!norm) continue;
			recordFile(ref.path, ref.source, ref.tokens, !seen.has(norm.key));
			seen.add(norm.key);
		}
	};
	const bumpTool = (name: string, argTok: number, resTok: number, addCall: boolean): void => {
		const b = getOrInit(toolCallBuckets, name, () => ({ calls: 0, argTokens: 0, resultTokens: 0 }));
		if (addCall) b.calls++;
		else if (b.calls === 0) b.calls = 1;
		b.argTokens += argTok;
		b.resultTokens += resTok;
	};
	const pushCategory = (id: string, label: string, shortLabel: string, tokens: number, color: string, detail: string, children?: ContextTreemapItem[]) => {
		if (tokens > 0) categories.push({ id, label, shortLabel, tokens, color, detail, ...(children ? { children: sortDescByTokens(children) } : {}) });
	};

	const rawSys = input.systemPrompt ?? "";
	const skillsBlockText = rawSys.match(/<skills>[\s\S]*?<\/skills>/)?.[0] ?? "";
	const sysWithoutSkills = skillsBlockText ? rawSys.replace(skillsBlockText, "") : rawSys;
	const sysChildren: ContextTreemapItem[] = [];
	let contextFilesTokens = 0;
	(input.contextFiles ?? []).forEach((cf, i) => {
		const tok = estimateTextTokens(cf.content);
		if (tok <= 0) return;
		contextFilesTokens += tok;
		recordFile(cf.path, "context", tok, true);
		sysChildren.push({ id: `sys:file:${i}`, label: basename(cf.path) || cf.path, tokens: tok, color: colorForIndex(i), detail: cf.path });
	});
	const rawSysTokens = estimateTextTokens(sysWithoutSkills);
	const baseTokens = Math.max(0, rawSysTokens - contextFilesTokens);
	if (baseTokens > 0) {
		sysChildren.push({ id: "sys:base", label: "Core Prompt", tokens: baseTokens, color: "\x1b[36m", detail: "Base rules, docs & environment instructions" });
	}
	pushCategory(
		"system", "System Prompt", "System", Math.max(rawSysTokens, baseTokens + contextFilesTokens), "\x1b[36m",
		input.contextFiles?.length ? `Base + ${plural(input.contextFiles.length, "context file")}` : "Base system instructions",
		sysChildren,
	);

	const managedByName = new Map((input.managedSkills ?? []).map((ms) => [ms.name, ms]));
	const visibleSkills = input.systemPromptSkills?.length
		? input.systemPromptSkills.filter((s) => !s.disableModelInvocation)
		: (input.managedSkills ?? []).filter((s) => s.state === "enabled");
	const skillGroups = new Map<string, { color: string; children: ContextTreemapItem[] }>();
	let skillsEst = 0;
	for (const sk of visibleSkills) {
		const tok = Math.max(12, Math.ceil((sk.name.length + (sk.description?.length ?? 0) + (sk.filePath?.length ?? 24) + 64) / 4));
		skillsEst += tok;
		const managed = managedByName.get(sk.name);
		const grp = managed?.group ?? "skills";
		const color = managed?.groupColor ?? "\x1b[32m";
		getOrInit(skillGroups, grp, () => ({ color, children: [] })).children.push({
			id: `skill:${sk.name}`, label: sk.name, tokens: tok, color, detail: sk.description?.slice(0, 72) || grp,
		});
	}
	const skillsTotal = estimateTextTokens(skillsBlockText) || skillsEst;
	if (skillsTotal > 0) {
		const scale = skillsEst > 0 ? skillsTotal / skillsEst : 1;
		const skillChildren: ContextTreemapItem[] = [];
		for (const [grp, b] of skillGroups) {
			const scaled = sortDescByTokens(b.children.map((c) => ({ ...c, tokens: Math.max(1, Math.round(c.tokens * scale)) })));
			if (skillGroups.size === 1) skillChildren.push(...scaled);
			else skillChildren.push({ id: `skill-group:${grp}`, label: grp, tokens: sumTokens(scaled), color: b.color, detail: plural(scaled.length, "visible skill"), children: scaled });
		}
		const totalManaged = input.managedSkills?.length ?? visibleSkills.length;
		pushCategory("skills", "Skills Catalog", "Skills", skillsTotal, "\x1b[32m",
			`${visibleSkills.length} visible${totalManaged > visibleSkills.length ? ` / ${totalManaged} total` : ""}`, skillChildren);
	}

	const activeSet = input.activeToolNames?.length ? new Set(input.activeToolNames) : null;
	const schemaGroups = new Map<string, { tokens: number; children: ContextTreemapItem[] }>();
	let activeToolCount = 0;
	for (const tool of input.allTools ?? []) {
		if (activeSet && !activeSet.has(tool.name)) continue;
		activeToolCount++;
		const guidelines = Array.isArray(tool.promptGuidelines) ? estimateTextTokens(tool.promptGuidelines.join("\n")) : 0;
		const tok = Math.max(40, estimateTextTokens(tool.name) + estimateTextTokens(tool.description) + guidelines + estimateJsonTokens(tool.parameters));
		const mcpMatch = tool.name.match(/^mcp__([^_]+(?:_[^_]+)*?)__/);
		const grp = mcpMatch ? `MCP: ${mcpMatch[1]}` : cleanSourceGroupName(tool.sourceInfo?.source);
		const b = getOrInit(schemaGroups, grp, () => ({ tokens: 0, children: [] }));
		b.tokens += tok;
		b.children.push({
			id: `schema:${tool.name}`, label: tool.name, tokens: tok, color: "\x1b[35m",
			detail: (tool.description ? normalizeLineEndings(tool.description).split("\n")[0] : "")?.slice(0, 72) || grp,
		});
	}
	if (!schemaGroups.size && input.managedMcpServers) {
		for (const srv of input.managedMcpServers) {
			if (!srv.enabled || srv.estimatedTokens <= 0) continue;
			const active = srv.tools.filter((t) => t.enabled && t.active);
			if (!active.length) continue;
			activeToolCount += active.length;
			schemaGroups.set(`MCP: ${srv.name}`, {
				tokens: active.reduce((s, t) => s + t.estimatedTokens, 0),
				children: active.map((t) => ({ id: `schema:${t.fullName}`, label: t.name, tokens: t.estimatedTokens, color: "\x1b[35m", detail: t.description?.slice(0, 72) })),
			});
		}
	}
	const schemaItems = [...schemaGroups.entries()].map(([grp, b], idx) => {
		const color = colorForIndex(idx);
		const kids = sortDescByTokens(b.children.map((c) => ({ ...c, color })));
		return { id: `schema-group:${grp}`, label: grp, tokens: b.tokens, color, detail: plural(kids.length, "active tool"), children: kids };
	});
	pushCategory("tool-schemas", "Tool Schemas", "Schemas", sumTokens(schemaItems), "\x1b[35m",
		`${plural(activeToolCount, "active tool")} in ${plural(schemaItems.length, "group")}`, schemaItems);

	const userItems: ContextTreemapItem[] = [];
	const assistantItems: ContextTreemapItem[] = [];
	const thinkingItems: ContextTreemapItem[] = [];
	let compactionTokens = 0;
	let imageCount = 0;
	let historicalReportedTokens: number | null = null;
	const latestCkpt = (input.checkpoints ?? []).at(-1);
	const targetCkpt = input.targetCheckpoint;
	const isLatestCheckpoint = !targetCkpt || !latestCkpt || targetCkpt.id === latestCkpt.id;
	const entries = input.branchEntries?.length
		? (!isLatestCheckpoint && targetCkpt ? sliceBranchToCheckpoint(input.branchEntries, targetCkpt) : input.branchEntries)
		: undefined;

	if (entries?.length) {
		let startIdx = 0;
		for (let i = entries.length - 1; i >= 0; i--) if (entries[i]?.type === "compaction") { startIdx = i; break; }
		const toolNameByCallId = new Map<string, string>();
		const pendingById = new Map<string, FileOp[]>();
		const pendingByTool = new Map<string, FileOp[][]>();
		let turnNum = 0;
		for (let i = startIdx; i < entries.length; i++) {
			const entry = entries[i]!;
			if (entry.type === "compaction") {
				compactionTokens += estimateTextTokens(typeof entry.summary === "string" ? entry.summary : "");
				continue;
			}
			if (entry.type === "custom_message" && entry.excludeFromContext !== true) {
				walkContentText(entry.content, recordMessageRefs);
				continue;
			}
			if (entry.type !== "message" || !entry.message || typeof entry.message !== "object") continue;
			const msg = entry.message as Record<string, unknown>;
			const role = msg.role;
			const content = msg.content;
			if (role === "bashExecution") {
				turnNum++;
				if (msg.excludeFromContext !== true) {
					const cmd = typeof msg.command === "string" ? msg.command : "";
					const tok = estimateTextTokens(`Ran \`${cmd}\`\n${typeof msg.output === "string" ? msg.output : ""}`);
					if (tok > 0) userItems.push({ id: `bash:${i}`, label: `!${cmd.slice(0, 32)}`, tokens: tok, color: "\x1b[96m", detail: `!${cmd}` });
				}
			} else if (role === "custom") {
				if (msg.excludeFromContext !== true) walkContentText(content, recordMessageRefs);
			} else if (role === "user") {
				turnNum++;
				let tok = 0;
				let preview = "";
				walkContentText(content, (t) => { tok += estimateTextTokens(t); recordMessageRefs(t); if (!preview) preview = previewLine(t); });
				if (Array.isArray(content)) for (const b of content) if (b && typeof b === "object" && (b as Record<string, unknown>).type === "image") imageCount++;
				if (tok > 0) userItems.push({ id: `user:${turnNum}`, label: `Turn ${turnNum}`, tokens: tok, color: "\x1b[96m", detail: preview || `User prompt #${turnNum}` });
			} else if (role === "assistant") {
				const uTok = extractUsageTokens(msg);
				if (uTok !== null) historicalReportedTokens = uTok;
				let textTok = 0;
				let thinkTok = 0;
				let preview = "";
				if (typeof content === "string") { textTok = estimateTextTokens(content); preview = previewLine(content); }
				else if (Array.isArray(content)) {
					for (const b of content) {
						if (!b || typeof b !== "object") continue;
						const blk = b as Record<string, unknown>;
						if (blk.type === "text" && typeof blk.text === "string") { textTok += estimateTextTokens(blk.text); if (!preview) preview = previewLine(blk.text); }
						else if (blk.type === "thinking" && typeof blk.thinking === "string") thinkTok += estimateTextTokens(blk.thinking);
						else if (blk.type === "toolCall" && typeof blk.name === "string") {
							const id = typeof blk.id === "string" ? blk.id : "";
							if (id) toolNameByCallId.set(id, blk.name);
							const argTok = Math.max(8, estimateJsonTokens(blk.arguments) + estimateTextTokens(blk.name));
							bumpTool(blk.name, argTok, 0, true);
							const ops = extractFileOps(blk.name, blk.arguments);
							if (ops.length) {
								const perOp = Math.max(1, Math.round(argTok / ops.length));
								for (const op of ops) recordFile(op.path, op.source, perOp, true);
								if (id) pendingById.set(id, ops);
								else getOrInit(pendingByTool, blk.name, () => []).push(ops);
							}
						}
					}
				}
				const label = turnNum > 0 ? `Turn ${turnNum}` : `Reply ${assistantItems.length + 1}`;
				if (textTok > 0) assistantItems.push({ id: `asst:${i}`, label, tokens: textTok, color: "\x1b[34m", detail: preview || "Assistant response" });
				if (thinkTok > 0) thinkingItems.push({ id: `think:${i}`, label, tokens: thinkTok, color: "\x1b[95m", detail: `Reasoning trace (${label})` });
			} else if (role === "toolResult") {
				const callId = typeof msg.toolCallId === "string" ? msg.toolCallId : "";
				const toolName = (typeof msg.toolName === "string" && msg.toolName) || (callId ? toolNameByCallId.get(callId) : undefined) || "tool";
				let resTok = 0;
				let resImgs = 0;
				walkContentText(content, (t) => { resTok += estimateTextTokens(t); });
				if (Array.isArray(content)) for (const b of content) if (b && typeof b === "object" && (b as Record<string, unknown>).type === "image") { imageCount++; resImgs++; }
				bumpTool(toolName, 0, resTok, false);
				let matched: FileOp[] | undefined;
				if (callId && pendingById.has(callId)) { matched = pendingById.get(callId); pendingById.delete(callId); }
				else matched = pendingByTool.get(toolName)?.shift();
				const totalRes = resTok + resImgs * IMAGE_TOKENS_ESTIMATE;
				if (matched?.length && totalRes > 0) {
					const perOp = Math.round(totalRes / matched.length);
					for (const op of matched) recordFile(op.path, op.source, perOp, false);
				}
			}
		}
	} else {
		const scoped = !isLatestCheckpoint && targetCkpt ? input.checkpoints.filter((c) => c.index <= targetCkpt.index) : input.checkpoints;
		for (const ckpt of scoped) {
			if (ckpt.userPrompt) recordMessageRefs(ckpt.userPrompt);
			const push = (arr: ContextTreemapItem[], pfx: string, text: string | undefined, color: string) => {
				const tok = estimateTextTokens(text);
				if (tok > 0) arr.push({ id: `${pfx}:${ckpt.id}`, label: ckpt.id, tokens: tok, color, detail: ckpt.title });
			};
			push(userItems, "user", ckpt.userPrompt, "\x1b[96m");
			push(assistantItems, "asst", ckpt.assistantText, "\x1b[34m");
			push(thinkingItems, "think", ckpt.thinkingText, "\x1b[95m");
			for (const tool of ckpt.tools) {
				const argTok = Math.max(12, estimateTextTokens(tool.target) + estimateTextTokens(tool.name));
				const resTok = estimateTextTokens(tool.output);
				bumpTool(tool.name, argTok, resTok, true);
				const ops = extractFileOps(tool.name, tool.args, tool.target);
				if (ops.length) {
					const perOp = Math.max(1, Math.round((argTok + resTok) / ops.length));
					for (const op of ops) recordFile(op.path, op.source, perOp, true);
				}
			}
			for (const diff of ckpt.diffs) {
				if (!diff.path) continue;
				const norm = normalizeContextFilePath(diff.path, input.cwd);
				if (!norm) continue;
				const existing = fileBuckets.get(norm.key);
				if (existing) existing.sources.add("edit");
				else recordFile(diff.path, "edit", Math.max(1, estimateTextTokens(diff.lines.map((l) => l.text).join("\n"))), true);
			}
		}
	}

	let totalCalls = 0;
	const toolCallItems = [...toolCallBuckets.entries()].flatMap(([name, b], idx) => {
		const total = b.argTokens + b.resultTokens;
		if (total <= 0) return [];
		totalCalls += b.calls;
		return [{
			id: `toolcall:${name}`, label: name, tokens: total, color: colorForIndex(idx),
			detail: `${plural(b.calls, "call")} · args ${formatTokenCount(b.argTokens)} / out ${formatTokenCount(b.resultTokens)}`,
		}];
	});
	pushCategory("tool-calls", "Tool Calls", "Tools", sumTokens(toolCallItems), "\x1b[33m",
		`${plural(totalCalls, "call")} across ${plural(toolCallItems.length, "tool")}`, toolCallItems);
	pushCategory("assistant", "Assistant", "Asst", sumTokens(assistantItems), "\x1b[34m", plural(assistantItems.length, "message"), assistantItems);
	pushCategory("user", "User Prompts", "User", sumTokens(userItems), "\x1b[96m", plural(userItems.length, "prompt"), userItems);
	pushCategory("thinking", "Thinking", "Think", sumTokens(thinkingItems), "\x1b[95m", plural(thinkingItems.length, "reasoning block"), thinkingItems);
	pushCategory("compaction", "Compaction", "Compact", compactionTokens, "\x1b[93m", "Compacted history summary");
	pushCategory("images", "Images / Media", "Images", imageCount * IMAGE_TOKENS_ESTIMATE, "\x1b[91m",
		`${plural(imageCount, "image")} (~${formatTokenCount(IMAGE_TOKENS_ESTIMATE)}/img)`);

	const estimatedUsedTokens = sumTokens(categories);
	const reportedTokens = isLatestCheckpoint
		? (typeof input.contextUsage?.tokens === "number" ? Math.max(0, Math.round(input.contextUsage.tokens)) : historicalReportedTokens)
		: historicalReportedTokens;
	const contextWindow = typeof input.contextUsage?.contextWindow === "number" && input.contextUsage.contextWindow > 0
		? Math.round(input.contextUsage.contextWindow) : 200_000;
	if (reportedTokens !== null && reportedTokens > 0 && estimatedUsedTokens > 0 && reportedTokens > estimatedUsedTokens * 1.2) {
		pushCategory("overhead", "Framing / Other", "Other", reportedTokens - estimatedUsedTokens, "\x1b[2m", "Provider framing, hidden metadata & tokenizer variance");
	}

	const usedTokens = reportedTokens ?? estimatedUsedTokens;
	const activeCkpt = targetCkpt ?? latestCkpt;
	const live = input.liveCacheSummary && (input.liveCacheSummary.turnCount > 0 || input.liveCacheSummary.pendingPrefixBustReason)
		? input.liveCacheSummary : undefined;
	const branchCache = analyzeBranchCacheTelemetry(
		entries,
		isLatestCheckpoint ? { pendingPrefixBustReason: input.liveCacheSummary?.pendingPrefixBustReason } : undefined,
	);
	const cacheSummary = (isLatestCheckpoint ? live : undefined) ?? branchCache ?? live;
	const filesInContext: ContextFileEntry[] = [...fileBuckets.values()]
		.map((b) => ({ path: b.displayPath, rawPath: b.rawPath, tokens: b.tokens, sources: SOURCE_ORDER.filter((s) => b.sources.has(s)), touches: Math.max(1, b.touches) }))
		.sort((a, b) => b.tokens - a.tokens || a.path.localeCompare(b.path));

	const snapshot: ContextTreemapSnapshot = {
		reportedTokens, contextWindow, estimatedUsedTokens, usedTokens, freeTokens: Math.max(0, contextWindow - usedTokens),
		checkpointId: activeCkpt?.id, checkpointIndex: activeCkpt?.index, totalCheckpoints: input.checkpoints.length,
		isLatestCheckpoint, categories: sortDescByTokens(categories), filesInContext,
		...(cacheSummary ? { cacheSummary } : {}),
		...(input.quotaSnapshots ? { quotaSnapshots: input.quotaSnapshots } : {}),
	};
	snapshotCache = { refs, snapshot };
	return snapshot;
}

export function resolveDrilledItems(
	snapshot: ContextTreemapSnapshot,
	drillPath: readonly string[],
	_showWindowFree = true,
): { items: ContextTreemapItem[]; breadcrumbs: string[]; parentDetail?: string; parentTokens?: number } {
	let items: ContextTreemapItem[] = [...snapshot.categories];
	const breadcrumbs: string[] = [];
	let parentDetail: string | undefined;
	let parentTokens: number | undefined;
	for (const id of drillPath) {
		const found = items.find((i) => i.id === id);
		if (!found?.children?.length) break;
		breadcrumbs.push(found.label);
		parentDetail = found.detail;
		parentTokens = found.tokens;
		items = found.children;
	}
	return { items, breadcrumbs, parentDetail, parentTokens };
}

export function buildContextActiveItems(
	snapshot: ContextTreemapSnapshot,
	drillPath: readonly string[],
	showWindowFree = true,
): ContextActiveItemsResult {
	const { items: rawCategoryItems, breadcrumbs, parentTokens } = resolveDrilledItems(snapshot, drillPath, showWindowFree);
	const isRoot = breadcrumbs.length === 0;
	const activeItems: ContextTreemapItem[] = isRoot
		? []
		: [{ id: PARENT_DIR_ITEM_ID, label: "..", tokens: 0, color: PALETTE.info, detail: "parent level" }];
	for (const item of rawCategoryItems) if (item.tokens > 0) activeItems.push(item);
	const files = snapshot.filesInContext ?? [];
	let fileStartIdx = -1;
	if (isRoot && files.length) {
		fileStartIdx = activeItems.length;
		for (const file of files) {
			activeItems.push({
				id: `${CONTEXT_FILE_ITEM_PREFIX}${file.rawPath}`, label: file.path, tokens: file.tokens,
				color: colorForFileSources(file.sources), detail: formatFileSources(file),
			});
		}
	}
	return { activeItems, rawCategoryItems, fileStartIdx, breadcrumbs, parentTokens };
}

function renderNcduBar(ratio: number, barWidth: number, hasTokens: boolean): string {
	const filled = Math.round(Math.max(0, Math.min(1, ratio)) * barWidth);
	if (filled > 0) return `${"█".repeat(Math.min(barWidth, filled))}${"░".repeat(Math.max(0, barWidth - filled))}`;
	return hasTokens && barWidth >= 2 ? `${getGlyphs().barTiny}${"░".repeat(barWidth - 1)}` : "░".repeat(barWidth);
}

function renderNcduRow(opts: {
	width: number; barWidth: number; tokens: number; denominator: number; label: string;
	isDir: boolean; detail?: string; color: string; selected: boolean; focused?: boolean; isFree?: boolean; isFile?: boolean;
}): string {
	const { width, barWidth, tokens, denominator, label, isDir, detail, color, selected, focused = true, isFree = false, isFile = false } = opts;
	const tokStr = formatTokenCount(tokens).padStart(6);
	const pctStr = formatFixedPercent(tokens, denominator);
	const barRaw = renderNcduBar(denominator > 0 ? tokens / denominator : 0, barWidth, tokens > 0);
	const prefixPlain = `  ${tokStr} ${pctStr} ${barRaw}  `;
	const prefixW = visibleWidth(prefixPlain);
	let displayLabel = isDir ? `${label}/` : label;
	let fittedDetail = "";
	if (isFile) {
		const showDetail = Boolean(detail) && width >= 54;
		displayLabel = truncatePathLeft(displayLabel, Math.max(8, width - prefixW - (showDetail ? Math.min(18, visibleWidth(detail!) + 3) : 1)));
		const avail = width - prefixW - visibleWidth(displayLabel) - 3;
		if (showDetail && avail >= 3) fittedDetail = truncateToWidth(detail!, avail, "…");
	} else {
		const avail = width - visibleWidth(`${prefixPlain}${displayLabel}`) - 5;
		if (detail && width >= 68 && avail >= 8) fittedDetail = truncateToWidth(detail, avail, "…");
	}
	const rightRaw = fittedDetail ? `  ${fittedDetail} ` : " ";
	if (selected && focused) return paintSelectedRow(fillRow(`${prefixPlain}${displayLabel}`, rightRaw, width));
	const labelColor = selected ? PALETTE.accent : isFree ? PALETTE.inkMuted : isDir ? color : PALETTE.ink;
	const tokColor = selected ? PALETTE.accent : isFree ? PALETTE.inkMuted : PALETTE.ink;
	const left = `  ${paint(tokStr, tokColor, ...(selected || !isFree ? [PALETTE.bold] : []))} ${paint(pctStr, PALETTE.inkMuted)} ${paint(barRaw, isFree ? PALETTE.inkMuted : color)}  ${paint(displayLabel, labelColor, ...(selected || isDir ? [PALETTE.bold] : []))}`;
	return fillRow(left, fittedDetail ? paint(rightRaw, PALETTE.inkMuted) : " ", width);
}

export function renderContextTreemapViewport(options: ContextTreemapRenderOptions): ContextTreemapRenderResult {
	const { snapshot, drillPath, showWindowFree, startX, startY, width, height, hitRegions } = options;
	const hits = new HitRegistry<HitRegion["action"]>();
	const flushHits = () => { for (const r of hits.all()) hitRegions.push(r); };
	const { activeItems, rawCategoryItems: rawItems, fileStartIdx, breadcrumbs, parentTokens } =
		buildContextActiveItems(snapshot, drillPath, showWindowFree);

	const out: string[] = [];
	const totalUsed = snapshot.usedTokens;
	const windowTok = snapshot.contextWindow;
	const freeTok = Math.max(0, windowTok - totalUsed);
	const isRoot = breadcrumbs.length === 0;
	const isFocused = options.isFocused ?? true;
	const ckptTag = snapshot.checkpointId
		? paint(`@${snapshot.checkpointId}`, snapshot.isLatestCheckpoint === false ? PALETTE.accent : PALETTE.info, PALETTE.bold) : "";
	const crumbStr = breadcrumbs.length
		? [paint("‹ Context", PALETTE.info, PALETTE.bold), ...breadcrumbs.map((b, i) => paint(b, i === breadcrumbs.length - 1 ? PALETTE.accent : PALETTE.inkMuted, i === breadcrumbs.length - 1 ? PALETTE.bold : ""))].join(paint(" › ", PALETTE.border))
		: "";
	const usageCore = isRoot
		? `${formatTokenCount(totalUsed)}/${formatTokenCount(windowTok)} (${formatPercent(totalUsed, windowTok)})`
		: `${formatTokenCount(parentTokens ?? totalUsed)} (${formatPercent(parentTokens ?? totalUsed, windowTok)} of window)`;
	const usageStr = isRoot && width >= 72
		? `${ckptTag ? `${ckptTag}  ` : ""}${paint(usageCore, PALETTE.ink)} ${paint(`· ${formatPercent(freeTok, windowTok)} free`, PALETTE.inkMuted)}`
		: `${ckptTag ? `${ckptTag} ` : ""}${paint(usageCore, PALETTE.ink)}`;
	const modePill = paint(showWindowFree ? "Window (f)" : "Used (f)", PALETTE.accent, PALETTE.bold);
	out.push(fillRow(crumbStr ? ` ${crumbStr}  ${usageStr}` : ` ${usageStr}`, `${modePill} `, width));
	if (breadcrumbs.length) hits.add(startX + 1, startY, 9, 1, { type: "context_zoom_out" });
	const pillW = visibleWidth(modePill);
	hits.add(Math.max(startX, startX + width - pillW - 1), startY, pillW, 1, { type: "toggle_context_window_mode" });
	if (height >= 6) out.push(padRight("", width));

	const barWidth = Math.max(8, Math.min(24, Math.floor(width * 0.24)));
	if (isRoot && showWindowFree && freeTok > 0 && height >= 6) {
		hits.add(startX, startY + out.length, width, 1, { type: "toggle_context_window_mode" });
		out.push(renderNcduRow({ width, barWidth, tokens: freeTok, denominator: windowTok, label: "Free Context", isDir: false, detail: "remaining", color: PALETTE.inkMuted, selected: false, isFree: true }));
		out.push(padRight(` ${paint(getGlyphs().dashRule.repeat(Math.max(4, width - 2)), PALETTE.border)}`, width));
	}

	const cs = snapshot.cacheSummary;
	if (isRoot && cs && height >= 8 && (cs.totalCacheRead > 0 || cs.totalCacheWrite > 0 || cs.lastTurnMissed || (cs.pendingPrefixBustReason && cs.isWarm))) {
		const hitPct = Math.round((cs.lastTurnMissed ? cs.lastHitRate : cs.hitRate) * 100);
		const hitColor = cs.lastTurnMissed || hitPct < 40 ? PALETTE.danger : hitPct < 75 ? PALETTE.accent : PALETTE.success;
		const rwStats = ` · read ${formatTokenCount(cs.totalCacheRead)} · write ${formatTokenCount(cs.totalCacheWrite)}${cs.estimatedSavingsUsd > 0 ? ` · saved ${formatSavingsUsd(cs.estimatedSavingsUsd)}` : ""}`;
		const breaksPart = cs.breakCount > 0 ? ` · ${plural(cs.breakCount, "break")}` : "";
		if (cs.lastTurnMissed && cs.lastBreak) {
			out.push(fitCell(` ${paint("! Cache miss", PALETTE.danger, PALETTE.bold)} ${paint(`(${hitPct}% hit${breaksPart})`, PALETTE.danger)}${paint(rwStats, PALETTE.inkMuted)}`, width));
			if (height >= 12) out.push(fitCell(`   ${paint("Cause:", PALETTE.accent, PALETTE.bold)} ${paint(cs.lastBreak.detail, PALETTE.ink)}`, width));
		} else if (cs.pendingPrefixBustReason && cs.isWarm) {
			out.push(fitCell(` ${paint("! Prefix cache will re-warm next turn", PALETTE.accent, PALETTE.bold)} ${paint(`· ${cs.pendingPrefixBustReason}`, PALETTE.inkMuted)}`, width));
		} else {
			out.push(fitCell(` ${paint(`Cache ${hitPct}% hit`, hitColor, PALETTE.bold)}${paint(rwStats + breaksPart, PALETTE.inkMuted)}`, width));
			if (cs.lastBreak && height >= 13) {
				out.push(fitCell(`   ${paint("Last break:", PALETTE.inkMuted)} ${paint(`${cs.lastBreak.checkpointId ? `@${cs.lastBreak.checkpointId} · ` : ""}${cs.lastBreak.detail}`, PALETTE.inkMuted)}`, width));
			}
		}
	}

	const quotaLines = isRoot && snapshot.quotaSnapshots?.length ? renderContextQuotaSection(snapshot.quotaSnapshots, Math.max(0, width - 2)) : [];
	if (!activeItems.length) {
		out.push(padRight("", width), padRight(paint("  No context usage recorded yet — send a prompt to see breakdown.", PALETTE.inkMuted), width));
		if (quotaLines.length) {
			out.push(padRight("", width));
			for (const line of quotaLines) { if (out.length >= height) break; out.push(fitCell(` ${line}`, width)); }
		}
		while (out.length < height) out.push(padRight("", width));
		flushHits();
		return { lines: out.slice(0, height), activeItems: [], clampedIndex: 0, breadcrumbs };
	}

	const clampedIndex = clampIndex(options.selectedIndex, activeItems.length);
	const showFooter = height >= 10;
	const footerHeight = showFooter ? 3 : 0;
	const listHeight = Math.max(1, height - out.length - footerHeight);
	const denominator = Math.max(1, isRoot && showWindowFree ? windowTok : sumTokens(rawItems.map((i) => ({ tokens: Math.max(0, i.tokens) }))));
	const files = snapshot.filesInContext ?? [];
	const fileById = new Map(files.map((f) => [`${CONTEXT_FILE_ITEM_PREFIX}${f.rawPath}`, f]));

	type DisplayRow = { kind: "item"; itemIndex: number } | { kind: "spacer" } | { kind: "section"; label: string; meta: string } | { kind: "quota"; line: string };
	const displayRows: DisplayRow[] = [];
	const catEnd = fileStartIdx >= 0 ? fileStartIdx : activeItems.length;
	for (let i = 0; i < catEnd; i++) displayRows.push({ kind: "item", itemIndex: i });
	if (fileStartIdx >= 0 && files.length) {
		if (catEnd > 0) displayRows.push({ kind: "spacer" });
		const filesTok = files.reduce((s, f) => s + Math.max(0, f.tokens), 0);
		displayRows.push({ kind: "section", label: "Files in Context", meta: `${plural(files.length, "file")}${filesTok > 0 ? ` · ${formatTokenCount(filesTok)} tok` : ""}` });
		for (let i = fileStartIdx; i < activeItems.length; i++) displayRows.push({ kind: "item", itemIndex: i });
	}
	if (quotaLines.length) {
		if (displayRows.length) displayRows.push({ kind: "spacer" });
		for (const line of quotaLines) displayRows.push({ kind: "quota", line: ` ${line}` });
	}

	const selRow = Math.max(0, displayRows.findIndex((r) => r.kind === "item" && r.itemIndex === clampedIndex));
	let scrollTop = 0;
	if (displayRows.length > listHeight) {
		const maxTop = displayRows.length - listHeight;
		scrollTop = Math.max(0, Math.min(maxTop, selRow - Math.floor(listHeight / 2)));
		if (clampedIndex === activeItems.length - 1 && selRow < displayRows.length - 1) scrollTop = Math.min(selRow, maxTop);
		if (scrollTop > 0 && displayRows[scrollTop - 1]?.kind === "section" && selRow === scrollTop) scrollTop--;
	}

	for (let r = scrollTop; r < Math.min(displayRows.length, scrollTop + listHeight); r++) {
		const disp = displayRows[r]!;
		const rowY = startY + out.length;
		if (disp.kind === "spacer") { out.push(padRight("", width)); continue; }
		if (disp.kind === "quota") { out.push(fitCell(disp.line, width)); continue; }
		if (disp.kind === "section") {
			const prefix = ` ${paint("──", PALETTE.border)} ${paint(disp.label, PALETTE.ink, PALETTE.bold)} ${paint(`(${disp.meta})`, PALETTE.inkMuted)} `;
			const rem = Math.max(0, width - visibleWidth(prefix) - 1);
			out.push(fitCell(`${prefix}${rem > 0 ? paint("─".repeat(rem), PALETTE.border) : ""}`, width));
			continue;
		}
		const item = activeItems[disp.itemIndex]!;
		const isSel = disp.itemIndex === clampedIndex;
		if (item.id === PARENT_DIR_ITEM_ID) {
			const padPrefix = " ".repeat(17 + barWidth);
			out.push(isSel && isFocused
				? paintSelectedRow(fillRow(`  ${padPrefix}/..`, " Esc back ", width))
				: fillRow(`  ${padPrefix}${paint("/..", isSel ? PALETTE.accent : PALETTE.info, PALETTE.bold)}`, paint(" Esc back ", PALETTE.inkMuted), width));
			hits.add(startX, rowY, width, 1, { type: "context_zoom_out" });
			continue;
		}
		const isFile = item.id.startsWith(CONTEXT_FILE_ITEM_PREFIX);
		out.push(renderNcduRow({
			width, barWidth, tokens: item.tokens, denominator, label: item.label,
			isDir: !isFile && Boolean(item.children?.length), isFile, detail: item.detail,
			color: item.color || PALETTE.info, selected: isSel, focused: isFocused,
		}));
		hits.add(startX, rowY, width, 1, { type: "select_context_tile", index: disp.itemIndex, zoom: isSel });
	}

	while (out.length < height - footerHeight) out.push(padRight("", width));
	if (showFooter) {
		const sel = activeItems[clampedIndex];
		out.push(padRight(` ${paint("─".repeat(Math.max(4, width - 2)), PALETTE.border)}`, width));
		if (sel?.id === PARENT_DIR_ITEM_ID) {
			out.push(padRight(` ${paint("↑", PALETTE.info, PALETTE.bold)} ${paint("Parent level", PALETTE.ink, PALETTE.bold)}  ${paint("Press Enter or Esc to zoom back out", PALETTE.inkMuted)}`, width), padRight("", width));
		} else if (sel) {
			const fileEntry = fileById.get(sel.id);
			const canZoom = !fileEntry && Boolean(sel.children?.length);
			const shareWin = formatPercent(sel.tokens, windowTok);
			const shareUsed = formatPercent(sel.tokens, Math.max(1, totalUsed));
			const rightRaw = fileEntry ? `${formatFileSources(fileEntry, true)} ` : canZoom ? `Enter open (${sel.children!.length}) ` : breadcrumbs.length ? "Esc back " : "";
			const statsPlain = `${formatTokenCount(sel.tokens)} tok (${shareWin} of window · ${shareUsed} of used)`;
			const summaryLabel = fileEntry ? truncatePathLeft(fileEntry.path, Math.max(12, width - 7 - visibleWidth(statsPlain) - visibleWidth(rightRaw))) : sel.label;
			out.push(fillRow(
				` ${paint("●", sel.color, PALETTE.bold)} ${paint(summaryLabel, PALETTE.ink, PALETTE.bold)}  ${paint(formatTokenCount(sel.tokens), sel.color, PALETTE.bold)} ${paint(`tok (${shareWin} of window · ${shareUsed} of used)`, PALETTE.inkMuted)}`,
				rightRaw ? paint(rightRaw, canZoom ? PALETTE.accent : PALETTE.inkMuted) : "",
				width,
			));
			const subW = Math.max(10, width - 4);
			const subText = fileEntry
				? truncatePathLeft(fileEntry.rawPath || formatFileSources(fileEntry, true), subW)
				: sel.children?.length
					? truncateToWidth(`${sel.children.slice(0, 3).map((c) => `${c.label} ${formatTokenCount(c.tokens)}`).join(" · ")}${sel.children.length > 3 ? ` · +${sel.children.length - 3} more` : ""}`, subW, "…")
					: sel.detail ? truncateToWidth(sel.detail, subW, "…") : "";
			out.push(padRight(subText ? `   ${paint(subText, PALETTE.inkMuted)}` : "", width));
		}
	}

	while (out.length < height) out.push(padRight("", width));
	flushHits();
	return { lines: out.slice(0, height), activeItems, clampedIndex, breadcrumbs };
}
