import { statSync } from "node:fs";
import { basename } from "node:path";
import { fuzzyMatch } from "@earendil-works/pi-tui";
import { formatRelativeAge } from "./ansi.ts";
import type { FuzzyCommandSuggestion, ThreadNode } from "./types.ts";

export const THREAD_TAG_PREFIX = "thread:";
export const RECALL_TAG_PREFIX = "recall:";

const LARGE_THREAD_BYTES = 40 * 1024;
const MAX_LISTED_CHILDREN = 12;

export interface ThreadTagEntry {
	node: ThreadNode;
	/** Unique slug usable in `@thread:<slug>` / `@recall:<slug>`. */
	slug: string;
	/** Non-disambiguated base slug derived from the thread name. */
	baseSlug: string;
	/** Direct child threads (forks & subagents) sorted newest-first. */
	children: ThreadNode[];
}

export interface ThreadTagMention {
	/** Exact matched token including leading `@thread:` / `@t:` / `@recall:`. */
	raw: string;
	/** Whether this mention explicitly requested recall skill attachment. */
	mode: "thread" | "recall";
	/** Referenced slug or id after the colon. */
	ref: string;
	/** Start offset of the `@` character in the source text. */
	start: number;
	/** End offset (exclusive) of the mention in the source text. */
	end: number;
}

export interface ResolvedThreadTag {
	entry: ThreadTagEntry;
	mode: "thread" | "recall";
	tag: string;
	sizeBytes?: number;
}

export interface ExpandThreadTagsResult {
	/** Prompt text with resolved `@thread:` / `@recall:` mentions expanded into `<thread_ref>` blocks. */
	text: string;
	/** Remaining user prompt text after stripping resolved tags. */
	remainingText: string;
	/** Resolved threads in first-seen order (deduplicated). */
	resolvedThreads: ResolvedThreadTag[];
	/** Unmatched refs left intact in the prompt. */
	unknownThreads: string[];
	/** True when the `recall` skill should be attached (via `@recall:` or autoRecall toggle). */
	shouldAttachRecall: boolean;
	/** True when at least one `<thread_ref>` block was injected. */
	changed: boolean;
}

const SKIP_XML_BLOCK_RE =
	/<skill\s+name="[^"]+"\s+location="[^"]*">[\s\S]*?<\/skill>|<thread_ref\b[^>]*>[\s\S]*?<\/thread_ref>/g;
const THREAD_REF_BLOCK_RE = /<thread_ref\b([^>]*)>[\s\S]*?<\/thread_ref>/g;
const THREAD_TAG_MENTION_RE =
	/(^|[\s(\[{])(@(thread|t|recall):([A-Za-z0-9][A-Za-z0-9_-]*(?:\.[A-Za-z0-9_-]+)*))(?=$|[\s.,;:!?)\]}])/gi;

export function isExplicitRecallTagQuery(query: string): boolean {
	return /^recall:/i.test(query);
}

export function isExplicitThreadTagQuery(query: string): boolean {
	return /^(?:thread|t|recall):/i.test(query);
}

export function shouldSearchThreadsForAtQuery(query: string): boolean {
	if (isExplicitThreadTagQuery(query)) return true;
	const lower = query.trim().toLowerCase();
	if (lower === "thread" || lower === "threads" || lower === "recall") return true;
	return false;
}

/**
 * Converts a thread display name into a clean, compact tag slug safe for `@thread:<slug>`.
 */
export function slugifyThreadTag(rawName: string, fallbackId = "thread"): string {
	const cleaned = rawName
		.replace(/<[^>]+>/g, " ")
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, "-")
		.replace(/-+/g, "-")
		.replace(/^-+|-+$/g, "")
		.slice(0, 32)
		.replace(/-+$/, "");
	if (cleaned && /^[a-z0-9]/.test(cleaned)) return cleaned;
	const fb = fallbackId
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, "-")
		.replace(/^-+|-+$/g, "")
		.slice(0, 16);
	return fb || "thread";
}

function shortDisambiguator(node: ThreadNode): string {
	const stem = basename(node.sessionPath, ".jsonl");
	const tailSource = (node.id || stem).replace(/[^a-zA-Z0-9]/g, "").toLowerCase();
	if (tailSource.length >= 4) return tailSource.slice(-4);
	return tailSource || "1";
}

/**
 * Builds deterministic, collision-free `@thread:` tag entries from the workspace ThreadNode list.
 * Includes both Active and History threads across all projects (excluding synthetic project headers).
 */
export function buildThreadTagEntries(nodes: readonly ThreadNode[]): ThreadTagEntry[] {
	const realNodes = nodes.filter(
		(n) => n.kind !== "project" && !n.isSynthetic && Boolean(n.sessionPath),
	);
	if (realNodes.length === 0) return [];

	const childrenByParent = new Map<string, ThreadNode[]>();
	for (const n of realNodes) {
		if (!n.parentSessionPath || n.parentSessionPath === n.sessionPath) continue;
		const bucket = childrenByParent.get(n.parentSessionPath) ?? [];
		bucket.push(n);
		childrenByParent.set(n.parentSessionPath, bucket);
	}
	for (const kids of childrenByParent.values()) {
		kids.sort((a, b) => b.modifiedMs - a.modifiedMs || a.name.localeCompare(b.name));
	}

	// Sort newest-first so the most recent thread gets the cleanest slug on collisions when unique
	const ordered = [...realNodes].sort(
		(a, b) => b.modifiedMs - a.modifiedMs || b.createdMs - a.createdMs || a.name.localeCompare(b.name),
	);

	const baseSlugCounts = new Map<string, number>();
	const rawEntries = ordered.map((node) => {
		const baseSlug = slugifyThreadTag(node.name, node.id);
		baseSlugCounts.set(baseSlug, (baseSlugCounts.get(baseSlug) ?? 0) + 1);
		return {
			node,
			baseSlug,
			children: childrenByParent.get(node.sessionPath) ?? [],
		};
	});

	const usedSlugs = new Set<string>();
	return rawEntries.map((item) => {
		const needsDisambig = (baseSlugCounts.get(item.baseSlug) ?? 0) > 1;
		let slug = needsDisambig
			? `${item.baseSlug}-${shortDisambiguator(item.node)}`
			: item.baseSlug;
		if (usedSlugs.has(slug)) {
			let n = 2;
			while (usedSlugs.has(`${slug}-${n}`)) n++;
			slug = `${slug}-${n}`;
		}
		usedSlugs.add(slug);
		return {
			node: item.node,
			slug,
			baseSlug: item.baseSlug,
			children: item.children,
		};
	});
}

function formatThreadTagDescription(entry: ThreadTagEntry, now: number): string {
	const { node, children } = entry;
	const parts: string[] = [];
	if (node.projectName) parts.push(`[${node.projectName}]`);
	if (node.kind === "subagent") parts.push("sub");
	else if (node.kind === "fork") parts.push("fork");
	if (node.worktreeBranch) parts.push(node.worktreeBranch);
	if (children.length > 0) parts.push(`${children.length} ${children.length === 1 ? "child" : "kids"}`);
	if (node.resolved) parts.push("history");
	if (node.messageCount > 0) parts.push(`${node.messageCount}m`);
	if (node.modifiedMs > 0) parts.push(formatRelativeAge(node.modifiedMs, now));
	if (node.name && slugifyThreadTag(node.name) !== entry.baseSlug) {
		const cleanName = node.name.replace(/\s+/g, " ").trim();
		if (cleanName) parts.push(cleanName.length > 28 ? `${cleanName.slice(0, 27)}…` : cleanName);
	}
	return parts.join(" · ") || "thread";
}

function scoreThreadEntry(entry: ThreadTagEntry, queryLower: string): number | null {
	const { node, slug } = entry;
	const slugLower = slug.toLowerCase();
	const nameLower = node.name.toLowerCase();
	const projLower = (node.projectName ?? "").toLowerCase();
	const branchLower = (node.worktreeBranch ?? "").toLowerCase();

	let best: number | null = null;

	if (slugLower === queryLower || nameLower === queryLower) {
		best = -230;
	} else if (slugLower.startsWith(queryLower) || nameLower.startsWith(queryLower)) {
		best = -150 + Math.min(slugLower.length, nameLower.length) * 0.3;
	} else {
		const subIdx = nameLower.indexOf(queryLower);
		const slugIdx = slugLower.indexOf(queryLower);
		const hitIdx = subIdx >= 0 && slugIdx >= 0 ? Math.min(subIdx, slugIdx) : Math.max(subIdx, slugIdx);
		if (hitIdx >= 0) {
			best = -95 + hitIdx * 1.2;
		} else {
			const hitName = fuzzyMatch(queryLower, nameLower);
			const hitSlug = fuzzyMatch(queryLower, slugLower);
			if (hitName.matches) best = Math.min(best ?? Infinity, hitName.score - 30);
			if (hitSlug.matches) best = Math.min(best ?? Infinity, hitSlug.score - 35);
		}
	}

	if (projLower) {
		if (projLower === queryLower) best = Math.min(best ?? Infinity, -80);
		else if (projLower.startsWith(queryLower)) best = Math.min(best ?? Infinity, -60);
		else if (queryLower.length >= 2 && projLower.includes(queryLower)) {
			best = Math.min(best ?? Infinity, -40);
		}
	}

	if (branchLower && queryLower.length >= 2 && branchLower.includes(queryLower)) {
		best = Math.min(best ?? Infinity, -45);
	}

	if (best === null) return null;
	// Prefer main/fork threads slightly over individual subagents on close scores
	const kindPenalty = node.kind === "subagent" ? 8 : 0;
	return best + kindPenalty;
}

/**
 * Fuzzy-searches workspace threads (Active + History across projects) for `@thread:` / `@recall:`.
 * Emits `@recall:<slug>` when `rawQuery` uses `recall:` or `options.autoRecall` is enabled.
 */
export function searchThreadTagSuggestions(
	nodes: readonly ThreadNode[],
	rawQuery: string,
	options?: { limit?: number; autoRecall?: boolean; now?: number },
): FuzzyCommandSuggestion[] {
	const limit = options?.limit ?? 10;
	const now = options?.now ?? Date.now();
	const trimmed = rawQuery.replace(/^@/, "").trim();
	const explicitRecall = isExplicitRecallTagQuery(trimmed) || trimmed.toLowerCase() === "recall";
	const useRecall = explicitRecall || Boolean(options?.autoRecall);
	const prefix = useRecall ? `@${RECALL_TAG_PREFIX}` : `@${THREAD_TAG_PREFIX}`;
	const kind: FuzzyCommandSuggestion["kind"] = useRecall ? "recall" : "thread";

	const stripped = trimmed
		.replace(/^(?:thread|t|recall):/i, "")
		.replace(/^(?:threads?|recall)$/i, "")
		.trim()
		.toLowerCase();

	const entries = buildThreadTagEntries(nodes).filter((e) => !e.node.isCurrent);
	if (entries.length === 0) return [];

	if (!stripped) {
		// Recency order, prioritizing main/fork threads over individual subagents at top of list
		const sorted = [...entries].sort((a, b) => {
			const aSub = a.node.kind === "subagent" ? 1 : 0;
			const bSub = b.node.kind === "subagent" ? 1 : 0;
			if (aSub !== bSub) return aSub - bSub;
			return b.node.modifiedMs - a.node.modifiedMs || a.slug.localeCompare(b.slug);
		});
		return sorted.slice(0, limit).map((entry, idx) => ({
			value: `${prefix}${entry.slug}`,
			label: `${prefix}${entry.slug}`,
			description: formatThreadTagDescription(entry, now),
			kind,
			score: -100 + idx,
		}));
	}

	const scored: Array<{ suggestion: FuzzyCommandSuggestion; modifiedMs: number }> = [];
	for (const entry of entries) {
		const score = scoreThreadEntry(entry, stripped);
		if (score === null) continue;
		scored.push({
			modifiedMs: entry.node.modifiedMs,
			suggestion: {
				value: `${prefix}${entry.slug}`,
				label: `${prefix}${entry.slug}`,
				description: formatThreadTagDescription(entry, now),
				kind,
				score,
			},
		});
	}

	scored.sort(
		(a, b) =>
			a.suggestion.score - b.suggestion.score ||
			b.modifiedMs - a.modifiedMs ||
			a.suggestion.label.localeCompare(b.suggestion.label),
	);
	return scored.slice(0, limit).map((s) => s.suggestion);
}

/**
 * Parses all `@thread:<ref>`, `@t:<ref>`, and `@recall:<ref>` mentions in order,
 * ignoring any text inside already-expanded `<skill>` or `<thread_ref>` blocks.
 */
export function parseThreadTagMentions(text: string): ThreadTagMention[] {
	if (!text || !text.includes("@")) return [];
	const skipRanges: Array<{ start: number; end: number }> = [];
	SKIP_XML_BLOCK_RE.lastIndex = 0;
	let blockMatch: RegExpExecArray | null;
	while ((blockMatch = SKIP_XML_BLOCK_RE.exec(text)) !== null) {
		skipRanges.push({ start: blockMatch.index, end: blockMatch.index + blockMatch[0].length });
	}
	const inSkipped = (idx: number): boolean =>
		skipRanges.some((r) => idx >= r.start && idx < r.end);

	const mentions: ThreadTagMention[] = [];
	THREAD_TAG_MENTION_RE.lastIndex = 0;
	let match: RegExpExecArray | null;
	while ((match = THREAD_TAG_MENTION_RE.exec(text)) !== null) {
		const lead = match[1] ?? "";
		const raw = match[2] ?? "";
		const tagKind = (match[3] ?? "").toLowerCase();
		const ref = match[4] ?? "";
		const start = match.index + lead.length;
		const end = start + raw.length;
		if (!raw || !ref || inSkipped(start)) continue;
		mentions.push({
			raw,
			mode: tagKind === "recall" ? "recall" : "thread",
			ref,
			start,
			end,
		});
	}
	return mentions;
}

function escapeXmlAttr(value: string): string {
	return value
		.replace(/&/g, "&amp;")
		.replace(/"/g, "&quot;")
		.replace(/</g, "&lt;")
		.replace(/>/g, "&gt;");
}

function formatBytesCompact(bytes: number | undefined): string {
	if (bytes === undefined || !Number.isFinite(bytes) || bytes < 0) return "unknown";
	if (bytes < 1024) return `${bytes}B`;
	if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)}KB`;
	return `${(bytes / (1024 * 1024)).toFixed(1)}MB`;
}

function formatIsoDate(ms: number | undefined): string {
	if (!ms || !Number.isFinite(ms)) return "unknown";
	try {
		return new Date(ms).toISOString().slice(0, 10);
	} catch {
		return "unknown";
	}
}

function resolveThreadEntry(
	entries: readonly ThreadTagEntry[],
	ref: string,
): ThreadTagEntry | undefined {
	const lower = ref.toLowerCase();
	// 1. Exact disambiguated slug
	const exact = entries.find((e) => e.slug.toLowerCase() === lower);
	if (exact) return exact;
	// 2. Base slug (most recent entry comes first in buildThreadTagEntries)
	const byBase = entries.find((e) => e.baseSlug.toLowerCase() === lower);
	if (byBase) return byBase;
	// 3. Session id exact or prefix match
	const byId = entries.find(
		(e) =>
			e.node.id.toLowerCase() === lower ||
			e.node.id.toLowerCase().startsWith(lower) ||
			basename(e.node.sessionPath, ".jsonl").toLowerCase() === lower,
	);
	if (byId) return byId;
	return undefined;
}

function formatThreadRefBlock(resolved: ResolvedThreadTag): string {
	const { entry, tag, sizeBytes } = resolved;
	const { node, children } = entry;
	const sizeLabel = formatBytesCompact(sizeBytes);
	const isLarge =
		(sizeBytes !== undefined && sizeBytes >= LARGE_THREAD_BYTES) || children.length > 2;

	const attrs: Array<[string, string]> = [
		["tag", tag],
		["name", node.name.replace(/\s+/g, " ").trim() || entry.slug],
		["project", node.projectName || basename(node.cwd) || "project"],
		["kind", node.kind],
		["status", node.resolved ? "history" : node.status],
		["cwd", node.cwd],
		...(node.worktreeBranch ? ([["branch", node.worktreeBranch]] as Array<[string, string]>) : []),
		["messages", String(node.messageCount)],
		["size", sizeLabel],
		["modified", formatIsoDate(node.modifiedMs)],
		["session_file", node.sessionPath],
	];
	const attrStr = attrs.map(([k, v]) => `${k}="${escapeXmlAttr(v)}"`).join(" ");

	const bodyLines: string[] = [];
	if (node.summary) {
		bodyLines.push(`Summary: ${node.summary.replace(/\s+/g, " ").trim()}`);
	}
	if (children.length > 0) {
		bodyLines.push(`Children (${children.length}):`);
		const shown = children.slice(0, MAX_LISTED_CHILDREN);
		for (const kid of shown) {
			const metaParts = [kid.kind, kid.resolved ? "history" : kid.status];
			if (kid.worktreeBranch) metaParts.push(`worktree=${kid.worktreeBranch}`);
			bodyLines.push(`- ${kid.name} (${metaParts.join(", ")}): ${kid.sessionPath}`);
		}
		if (children.length > shown.length) {
			bodyLines.push(`… +${children.length - shown.length} more child threads`);
		}
	}
	bodyLines.push(
		isLarge
			? `Instructions: The user explicitly referenced this prior thread (cross-project read authorized). Skip corpus discovery and inspect this exact session_file directly. Because this transcript is large (${sizeLabel}${children.length > 0 ? `, ${children.length} children` : ""}), parse it via a fast subagent or codemode script and return only the tight recall capsule to the main thread.`
			: "Instructions: The user explicitly referenced this prior thread (cross-project read authorized). Skip corpus discovery and inspect this exact session_file directly (via codemode or read) to reconstruct prior context, decisions, and next steps.",
	);

	return `<thread_ref ${attrStr}>\n${bodyLines.join("\n")}\n</thread_ref>`;
}

function removeResolvedThreadSpans(
	text: string,
	spans: readonly { start: number; end: number }[],
): string {
	if (spans.length === 0) return text;
	const sorted = [...spans].sort((a, b) => a.start - b.start);
	let out = "";
	let pos = 0;
	for (const span of sorted) {
		if (span.start < pos) continue;
		out += text.slice(pos, span.start);
		pos = span.end;
	}
	out += text.slice(pos);

	const outLines = out.split("\n").map((line) =>
		line
			.replace(/[ \t]{2,}/g, " ")
			.replace(/[ \t]+([,.;:!?])/g, "$1")
			.replace(/^[ \t]+|[ \t]+$/g, ""),
	);
	let first = 0;
	while (first < outLines.length && outLines[first]!.trim() === "") first++;
	let last = outLines.length - 1;
	while (last >= first && outLines[last]!.trim() === "") last--;
	return outLines.slice(first, last + 1).join("\n");
}

/**
 * Expands resolvable `@thread:<slug>`, `@t:<slug>`, and `@recall:<slug>` mentions into
 * compact `<thread_ref>` pointer blocks (never dumping raw JSONL into the main context).
 */
export function expandThreadTagMentions(
	text: string,
	nodes: readonly ThreadNode[],
	options?: { autoRecall?: boolean; statSize?: (filePath: string) => number | undefined },
): ExpandThreadTagsResult {
	const mentions = parseThreadTagMentions(text);
	if (mentions.length === 0) {
		return {
			text,
			remainingText: text,
			resolvedThreads: [],
			unknownThreads: [],
			shouldAttachRecall: false,
			changed: false,
		};
	}

	const entries = buildThreadTagEntries(nodes);
	const statFn =
		options?.statSize ??
		((filePath: string): number | undefined => {
			try {
				return statSync(filePath).size;
			} catch {
				return undefined;
			}
		});

	const resolvedByPath = new Map<string, ResolvedThreadTag>();
	const resolvedOrder: ResolvedThreadTag[] = [];
	const unknownThreads: string[] = [];
	const unknownSeen = new Set<string>();
	const spansToStrip: Array<{ start: number; end: number }> = [];
	let shouldAttachRecall = false;

	for (const mention of mentions) {
		const entry = resolveThreadEntry(entries, mention.ref);
		if (!entry) {
			const key = mention.ref.toLowerCase();
			if (!unknownSeen.has(key)) {
				unknownSeen.add(key);
				unknownThreads.push(mention.ref);
			}
			continue;
		}

		const effectiveMode: "thread" | "recall" =
			mention.mode === "recall" || options?.autoRecall ? "recall" : "thread";
		if (effectiveMode === "recall") shouldAttachRecall = true;

		spansToStrip.push({ start: mention.start, end: mention.end });
		const existing = resolvedByPath.get(entry.node.sessionPath);
		if (existing) {
			if (effectiveMode === "recall") {
				existing.mode = "recall";
				existing.tag = `@${RECALL_TAG_PREFIX}${entry.slug}`;
			}
			continue;
		}
		const rec: ResolvedThreadTag = {
			entry,
			mode: effectiveMode,
			tag: `@${effectiveMode === "recall" ? RECALL_TAG_PREFIX : THREAD_TAG_PREFIX}${entry.slug}`,
			sizeBytes: statFn(entry.node.sessionPath),
		};
		resolvedByPath.set(entry.node.sessionPath, rec);
		resolvedOrder.push(rec);
	}

	if (resolvedOrder.length === 0) {
		return {
			text,
			remainingText: text,
			resolvedThreads: [],
			unknownThreads,
			shouldAttachRecall: false,
			changed: false,
		};
	}

	const remainingText = removeResolvedThreadSpans(text, spansToStrip);
	const blocksJoined = resolvedOrder.map((r) => formatThreadRefBlock(r)).join("\n\n");
	const finalText = remainingText ? `${blocksJoined}\n\n${remainingText}` : blocksJoined;

	return {
		text: finalText,
		remainingText,
		resolvedThreads: resolvedOrder,
		unknownThreads,
		shouldAttachRecall,
		changed: true,
	};
}

/**
 * Extracts condensed `@thread:<slug>` / `@recall:<slug>` tags from expanded `<thread_ref>` blocks
 * so checkpoint titles and Transcript prompts stay concise and readable.
 */
export function extractCondensedThreadRefs(prompt: string): {
	tags: string[];
	hasRecallTag: boolean;
	stripped: string;
} {
	if (!prompt || !prompt.includes("<thread_ref")) {
		return { tags: [], hasRecallTag: false, stripped: prompt };
	}
	const tags: string[] = [];
	const seen = new Set<string>();
	let hasRecallTag = false;
	THREAD_REF_BLOCK_RE.lastIndex = 0;
	const stripped = prompt.replace(THREAD_REF_BLOCK_RE, (_full, attrs: string) => {
		const tagMatch = /\btag="([^"]+)"/.exec(attrs);
		const nameMatch = /\bname="([^"]+)"/.exec(attrs);
		const tag =
			tagMatch?.[1]?.trim() ||
			(nameMatch?.[1] ? `@${THREAD_TAG_PREFIX}${slugifyThreadTag(nameMatch[1])}` : "@thread");
		if (tag.startsWith("@recall:")) hasRecallTag = true;
		if (!seen.has(tag)) {
			seen.add(tag);
			tags.push(tag);
		}
		return "";
	});
	return { tags, hasRecallTag, stripped };
}
