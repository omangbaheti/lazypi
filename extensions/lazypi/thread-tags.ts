import { statSync } from "node:fs"; import { basename } from "node:path"; import { formatRelativeAge } from "./ansi.ts"; import { escapeXmlAttr, findIgnoredRanges, isOffsetInsideRanges, scoreFuzzyText, slugify, spliceOutSpans } from "./text-utils.ts"; import type { FuzzyCommandSuggestion, ThreadNode } from "./types.ts";

export const THREAD_TAG_PREFIX = "thread:"; export const RECALL_TAG_PREFIX = "recall:";

const LARGE_THREAD_BYTES = 40 * 1024; const MAX_LISTED_CHILDREN = 12;

export interface ThreadTagEntry {
	node: ThreadNode; slug: string; baseSlug: string; children: ThreadNode[];
}

export interface ThreadTagMention {
	raw: string; mode: "thread" | "recall"; ref: string; start: number; end: number;
}

export interface ResolvedThreadTag {
	entry: ThreadTagEntry; mode: "thread" | "recall"; tag: string; sizeBytes?: number;
}

export interface ExpandThreadTagsResult {
	text: string; remainingText: string; resolvedThreads: ResolvedThreadTag[]; unknownThreads: string[]; shouldAttachRecall: boolean; changed: boolean;
}

const THREAD_REF_BLOCK_RE = /<thread_ref\b([^>]*)>[\s\S]*?<\/thread_ref>/g; const THREAD_TAG_MENTION_RE = /(^|[\s(\[{])(@(thread|t|recall):([A-Za-z0-9][A-Za-z0-9_-]*(?:\.[A-Za-z0-9_-]+)*))(?=$|[\s.,;:!?)\]}])/gi;

export function isExplicitRecallTagQuery(query: string): boolean {
	return /^recall:/i.test(query);
}

export function isExplicitThreadTagQuery(query: string): boolean {
	return /^(?:thread|t|recall):/i.test(query);
}

export function shouldSearchThreadsForAtQuery(query: string): boolean {
	if (isExplicitThreadTagQuery(query)) return true; const lower = query.trim().toLowerCase(); if (lower === "thread" || lower === "threads" || lower === "recall") return true; return false;
}

export function slugifyThreadTag(rawName: string, fallbackId = "thread"): string {
	const cleaned = slugify(rawName.replace(/<[^>]+>/g, " "), 32); return cleaned && /^[a-z0-9]/.test(cleaned) ? cleaned : slugify(fallbackId, 16) || "thread";
}

function shortDisambiguator(node: ThreadNode): string {
	const stem = basename(node.sessionPath, ".jsonl"); const tailSource = (node.id || stem).replace(/[^a-zA-Z0-9]/g, "").toLowerCase(); if (tailSource.length >= 4) return tailSource.slice(-4); return tailSource || "1";
}

export function buildThreadTagEntries(nodes: readonly ThreadNode[]): ThreadTagEntry[] {
	const realNodes = nodes.filter((n) => n.kind !== "project" && !n.isSynthetic && Boolean(n.sessionPath)); if (realNodes.length === 0) return [];

	const childrenByParent = new Map<string, ThreadNode[]>(); for (const n of realNodes) {
		if (!n.parentSessionPath || n.parentSessionPath === n.sessionPath) continue; const bucket = childrenByParent.get(n.parentSessionPath) ?? []; bucket.push(n); childrenByParent.set(n.parentSessionPath, bucket);
	}
	for (const kids of childrenByParent.values()) {
		kids.sort((a, b) => b.modifiedMs - a.modifiedMs || a.name.localeCompare(b.name));
	}

	const ordered = [...realNodes].sort((a, b) => b.modifiedMs - a.modifiedMs || b.createdMs - a.createdMs || a.name.localeCompare(b.name));

	const baseSlugCounts = new Map<string, number>(); const rawEntries = ordered.map((node) => {
		const baseSlug = slugifyThreadTag(node.name, node.id); baseSlugCounts.set(baseSlug, (baseSlugCounts.get(baseSlug) ?? 0) + 1); return { node, baseSlug, children: childrenByParent.get(node.sessionPath) ?? [] };
	});

	const usedSlugs = new Set<string>(); return rawEntries.map((item) => {
		const needsDisambig = (baseSlugCounts.get(item.baseSlug) ?? 0) > 1; let slug = needsDisambig ? `${item.baseSlug}-${shortDisambiguator(item.node)}` : item.baseSlug; if (usedSlugs.has(slug)) {
			let n = 2; while (usedSlugs.has(`${slug}-${n}`)) n++; slug = `${slug}-${n}`;
		}
		usedSlugs.add(slug); return { node: item.node, slug, baseSlug: item.baseSlug, children: item.children };
	});
}

function formatThreadTagDescription(entry: ThreadTagEntry, now: number): string {
	const { node, children } = entry; const parts: string[] = []; if (node.projectName) parts.push(`[${node.projectName}]`); if (node.kind === "subagent") parts.push("sub"); else if (node.kind === "fork") parts.push("fork"); if (node.worktreeBranch) parts.push(node.worktreeBranch); if (children.length > 0) parts.push(`${children.length} ${children.length === 1 ? "child" : "kids"}`); if (node.resolved) parts.push("history"); if (node.messageCount > 0) parts.push(`${node.messageCount}m`); if (node.modifiedMs > 0) parts.push(formatRelativeAge(node.modifiedMs, now)); if (node.name && slugifyThreadTag(node.name) !== entry.baseSlug) {
		const cleanName = node.name.replace(/\s+/g, " ").trim(); if (cleanName) parts.push(cleanName.length > 28 ? `${cleanName.slice(0, 27)}…` : cleanName);
	}
	return parts.join(" · ") || "thread";
}

function scoreThreadEntry(entry: ThreadTagEntry, queryLower: string): number | null {
	const { node, slug } = entry; const slugLower = slug.toLowerCase(); const nameLower = node.name.toLowerCase(); const projLower = (node.projectName ?? "").toLowerCase(); const branchLower = (node.worktreeBranch ?? "").toLowerCase();

	let best: number | null = null;

	if (slugLower === queryLower || nameLower === queryLower) {
		best = -230;
	} else if (slugLower.startsWith(queryLower) || nameLower.startsWith(queryLower)) {
		best = -150 + Math.min(slugLower.length, nameLower.length) * 0.3;
	} else {
		const subIdx = nameLower.indexOf(queryLower); const slugIdx = slugLower.indexOf(queryLower); const hitIdx = subIdx >= 0 && slugIdx >= 0 ? Math.min(subIdx, slugIdx) : Math.max(subIdx, slugIdx); if (hitIdx >= 0) {
			best = -95 + hitIdx * 1.2;
		} else {
			const hitName = scoreFuzzyText(queryLower, nameLower); const hitSlug = scoreFuzzyText(queryLower, slugLower); if (hitName !== null) best = Math.min(best ?? Infinity, hitName - 70); if (hitSlug !== null) best = Math.min(best ?? Infinity, hitSlug - 75);
		}
	}

	if (projLower) {
		if (projLower === queryLower) best = Math.min(best ?? Infinity, -80); else if (projLower.startsWith(queryLower)) best = Math.min(best ?? Infinity, -60); else if (queryLower.length >= 2 && projLower.includes(queryLower)) {
			best = Math.min(best ?? Infinity, -40);
		}
	}

	if (branchLower && queryLower.length >= 2 && branchLower.includes(queryLower)) {
		best = Math.min(best ?? Infinity, -45);
	}

	if (best === null) return null; const kindPenalty = node.kind === "subagent" ? 8 : 0; return best + kindPenalty;
}

export function searchThreadTagSuggestions(
	nodes: readonly ThreadNode[],
	rawQuery: string,
	options?: { limit?: number; autoRecall?: boolean; now?: number },
): FuzzyCommandSuggestion[] {
	const limit = options?.limit ?? 10; const now = options?.now ?? Date.now(); const trimmed = rawQuery.replace(/^@/, "").trim(); const explicitRecall = isExplicitRecallTagQuery(trimmed) || trimmed.toLowerCase() === "recall"; const useRecall = explicitRecall || Boolean(options?.autoRecall); const prefix = useRecall ? `@${RECALL_TAG_PREFIX}` : `@${THREAD_TAG_PREFIX}`; const kind: FuzzyCommandSuggestion["kind"] = useRecall ? "recall" : "thread";

	const stripped = trimmed
		.replace(/^(?:thread|t|recall):/i, "")
		.replace(/^(?:threads?|recall)$/i, "")
		.trim()
		.toLowerCase();

	const entries = buildThreadTagEntries(nodes).filter((e) => !e.node.isCurrent); if (entries.length === 0) return [];

	if (!stripped) {
		const sorted = [...entries].sort((a, b) => {
			const aSub = a.node.kind === "subagent" ? 1 : 0; const bSub = b.node.kind === "subagent" ? 1 : 0; if (aSub !== bSub) return aSub - bSub; return b.node.modifiedMs - a.node.modifiedMs || a.slug.localeCompare(b.slug);
		}); return sorted
			.slice(0, limit)
			.map((entry, idx) => ({
				value: `${prefix}${entry.slug}`,
				label: `${prefix}${entry.slug}`,
				description: formatThreadTagDescription(entry, now),
				kind,
				score: -100 + idx,
			}));
	}

	const scored: Array<{ suggestion: FuzzyCommandSuggestion; modifiedMs: number }> = []; for (const entry of entries) {
		const score = scoreThreadEntry(entry, stripped); if (score === null) continue; scored.push({
			modifiedMs: entry.node.modifiedMs,
			suggestion: { value: `${prefix}${entry.slug}`, label: `${prefix}${entry.slug}`, description: formatThreadTagDescription(entry, now), kind, score },
		});
	}

	scored.sort((a, b) => a.suggestion.score - b.suggestion.score || b.modifiedMs - a.modifiedMs || a.suggestion.label.localeCompare(b.suggestion.label)); return scored.slice(0, limit).map((s) => s.suggestion);
}

export function parseThreadTagMentions(text: string): ThreadTagMention[] {
	if (!text || !text.includes("@")) return []; const skipRanges = findIgnoredRanges(text, ["skill", "thread_ref"]);

	const mentions: ThreadTagMention[] = []; THREAD_TAG_MENTION_RE.lastIndex = 0; let match: RegExpExecArray | null; while ((match = THREAD_TAG_MENTION_RE.exec(text)) !== null) {
		const lead = match[1] ?? ""; const raw = match[2] ?? ""; const tagKind = (match[3] ?? "").toLowerCase(); const ref = match[4] ?? ""; const start = match.index + lead.length; const end = start + raw.length; if (!raw || !ref || isOffsetInsideRanges(start, skipRanges)) continue; mentions.push({ raw, mode: tagKind === "recall" ? "recall" : "thread", ref, start, end });
	}
	return mentions;
}

function formatBytesCompact(bytes: number | undefined): string {
	if (bytes === undefined || !Number.isFinite(bytes) || bytes < 0) return "unknown"; if (bytes < 1024) return `${bytes}B`; if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)}KB`; return `${(bytes / (1024 * 1024)).toFixed(1)}MB`;
}

function formatIsoDate(ms: number | undefined): string {
	if (!ms || !Number.isFinite(ms)) return "unknown"; try {
		return new Date(ms).toISOString().slice(0, 10);
	} catch {
		return "unknown";
	}
}

function resolveThreadEntry(entries: readonly ThreadTagEntry[], ref: string): ThreadTagEntry | undefined {
	const lower = ref.toLowerCase(); const exact = entries.find((e) => e.slug.toLowerCase() === lower); if (exact) return exact; const byBase = entries.find((e) => e.baseSlug.toLowerCase() === lower); if (byBase) return byBase; const byId = entries.find(
		(e) => e.node.id.toLowerCase() === lower || e.node.id.toLowerCase().startsWith(lower) || basename(e.node.sessionPath, ".jsonl").toLowerCase() === lower,
	); if (byId) return byId; return undefined;
}

function formatThreadRefBlock(resolved: ResolvedThreadTag): string {
	const { entry, tag, sizeBytes } = resolved; const { node, children } = entry; const sizeLabel = formatBytesCompact(sizeBytes); const isLarge = (sizeBytes !== undefined && sizeBytes >= LARGE_THREAD_BYTES) || children.length > 2;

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
	]; const attrStr = attrs.map(([k, v]) => `${k}="${escapeXmlAttr(v)}"`).join(" ");

	const bodyLines: string[] = []; if (node.summary) {
		bodyLines.push(`Summary: ${node.summary.replace(/\s+/g, " ").trim()}`);
	}
	if (children.length > 0) {
		bodyLines.push(`Children (${children.length}):`); const shown = children.slice(0, MAX_LISTED_CHILDREN); for (const kid of shown) {
			const metaParts = [kid.kind, kid.resolved ? "history" : kid.status]; if (kid.worktreeBranch) metaParts.push(`worktree=${kid.worktreeBranch}`); bodyLines.push(`- ${kid.name} (${metaParts.join(", ")}): ${kid.sessionPath}`);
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

export function expandThreadTagMentions(
	text: string,
	nodes: readonly ThreadNode[],
	options?: { autoRecall?: boolean; statSize?: (filePath: string) => number | undefined },
): ExpandThreadTagsResult {
	const mentions = parseThreadTagMentions(text); if (mentions.length === 0) {
		return { text, remainingText: text, resolvedThreads: [], unknownThreads: [], shouldAttachRecall: false, changed: false };
	}

	const entries = buildThreadTagEntries(nodes); const statFn =
		options?.statSize ??
		((filePath: string): number | undefined => {
			try {
				return statSync(filePath).size;
			} catch {
				return undefined;
			}
		});

	const resolvedByPath = new Map<string, ResolvedThreadTag>(); const resolvedOrder: ResolvedThreadTag[] = []; const unknownThreads: string[] = []; const unknownSeen = new Set<string>(); const spansToStrip: Array<{ start: number; end: number }> = []; let shouldAttachRecall = false;

	for (const mention of mentions) {
		const entry = resolveThreadEntry(entries, mention.ref); if (!entry) {
			const key = mention.ref.toLowerCase(); if (!unknownSeen.has(key)) {
				unknownSeen.add(key); unknownThreads.push(mention.ref);
			}
			continue;
		}

		const effectiveMode: "thread" | "recall" = mention.mode === "recall" || options?.autoRecall ? "recall" : "thread"; if (effectiveMode === "recall") shouldAttachRecall = true;

		spansToStrip.push({ start: mention.start, end: mention.end }); const existing = resolvedByPath.get(entry.node.sessionPath); if (existing) {
			if (effectiveMode === "recall") {
				existing.mode = "recall"; existing.tag = `@${RECALL_TAG_PREFIX}${entry.slug}`;
			}
			continue;
		}
		const rec: ResolvedThreadTag = {
			entry,
			mode: effectiveMode,
			tag: `@${effectiveMode === "recall" ? RECALL_TAG_PREFIX : THREAD_TAG_PREFIX}${entry.slug}`,
			sizeBytes: statFn(entry.node.sessionPath),
		}; resolvedByPath.set(entry.node.sessionPath, rec); resolvedOrder.push(rec);
	}

	if (resolvedOrder.length === 0) {
		return { text, remainingText: text, resolvedThreads: [], unknownThreads, shouldAttachRecall: false, changed: false };
	}

	const remainingText = spliceOutSpans(text, spansToStrip).replace(/[ \t]+([,.;:!?])/g, "$1"); const blocksJoined = resolvedOrder.map((r) => formatThreadRefBlock(r)).join("\n\n"); const finalText = remainingText ? `${blocksJoined}\n\n${remainingText}` : blocksJoined;

	return { text: finalText, remainingText, resolvedThreads: resolvedOrder, unknownThreads, shouldAttachRecall, changed: true };
}

export function extractCondensedThreadRefs(prompt: string): { tags: string[]; hasRecallTag: boolean; stripped: string } {
	if (!prompt || !prompt.includes("<thread_ref")) {
		return { tags: [], hasRecallTag: false, stripped: prompt };
	}
	const tags: string[] = []; const seen = new Set<string>(); let hasRecallTag = false; THREAD_REF_BLOCK_RE.lastIndex = 0; const stripped = prompt.replace(THREAD_REF_BLOCK_RE, (_full, attrs: string) => {
		const tagMatch = /\btag="([^"]+)"/.exec(attrs); const nameMatch = /\bname="([^"]+)"/.exec(attrs); const tag = tagMatch?.[1]?.trim() || (nameMatch?.[1] ? `@${THREAD_TAG_PREFIX}${slugifyThreadTag(nameMatch[1])}` : "@thread"); if (tag.startsWith("@recall:")) hasRecallTag = true; if (!seen.has(tag)) {
			seen.add(tag); tags.push(tag);
		}
		return "";
	}); return { tags, hasRecallTag, stripped };
}
