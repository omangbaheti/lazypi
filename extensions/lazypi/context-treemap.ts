import { basename } from "node:path";
import { truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import { PALETTE, fillRow, padRight, paint, paintSelectedRow } from "./ansi.ts";
import { analyzeBranchCacheTelemetry, formatSavingsUsd } from "./cache-telemetry.ts";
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
	cacheSummary?: PromptCacheSummary;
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
export function buildContextTreemapSnapshot(
	input: ContextTreemapInput,
): ContextTreemapSnapshot {
	const categories: ContextTreemapItem[] = [];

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

	const latestCkpt = input.checkpoints.at(-1);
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
		let turnNum = 0;

		for (let i = startIdx; i < entries.length; i++) {
			const entry = entries[i]!;
			if (entry.type === "compaction") {
				const summary = typeof entry.summary === "string" ? entry.summary : "";
				compactionTokens += estimateTextTokens(summary);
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
			} else if (role === "user") {
				turnNum++;
				let txtTok = 0;
				let preview = "";
				if (typeof content === "string") {
					txtTok = estimateTextTokens(content);
					preview = content.replace(/\s+/g, " ").trim().slice(0, 44);
				} else if (Array.isArray(content)) {
					for (const b of content) {
						if (!b || typeof b !== "object") continue;
						const blk = b as Record<string, unknown>;
						if (blk.type === "text" && typeof blk.text === "string") {
							txtTok += estimateTextTokens(blk.text);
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
			}
		}
	} else {
		// Fallback from CheckpointStore when branchEntries aren't available
		const scopedCheckpoints =
			!isLatestCheckpoint && targetCkpt
				? input.checkpoints.filter((c) => c.index <= targetCkpt.index)
				: input.checkpoints;
		for (const ckpt of scopedCheckpoints) {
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
		...(cacheSummary ? { cacheSummary } : {}),
	};
}

// ── ncdu-style Context Usage Bar Renderer ───────────────────────────────────

export const PARENT_DIR_ITEM_ID = "__parent__";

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
	} = options;

	const tokStr = formatTokenCount(tokens).padStart(6);
	const pctStr = formatFixedPercent(tokens, denominator);
	const share = denominator > 0 ? tokens / denominator : 0;
	const barRaw = renderNcduBar(share, barWidth, tokens > 0);
	const displayLabel = isDir ? `${label}/` : label;

	const leftPlain = `  ${tokStr} ${pctStr} [${barRaw}]  ${displayLabel}`;
	const availDetailW = width - visibleWidth(leftPlain) - 5;
	const fittedDetail =
		detail && width >= 68 && availDetailW >= 8
			? truncateToWidth(detail, availDetailW, "…")
			: "";
	const rightRaw = fittedDetail ? `  ${fittedDetail} ` : " ";

	if (selected && focused) {
		return paintSelectedRow(fillRow(leftPlain, rightRaw, width));
	}

	const barPainted = isFree
		? paint(barRaw, PALETTE.inkMuted)
		: paint(barRaw, color);
	const bracketL = paint("[", PALETTE.border);
	const bracketR = paint("]", PALETTE.border);
	const labelPainted = isFree
		? paint(displayLabel, PALETTE.inkMuted)
		: selected
			? paint(displayLabel, PALETTE.accent, PALETTE.bold)
			: isDir
				? paint(displayLabel, color, PALETTE.bold)
				: paint(displayLabel, PALETTE.ink);
	const tokPainted = isFree
		? paint(tokStr, PALETTE.inkMuted)
		: paint(tokStr, selected ? PALETTE.accent : PALETTE.ink, PALETTE.bold);
	const pctPainted = paint(pctStr, PALETTE.inkMuted);
	const lead = selected ? `${paint("▌", PALETTE.accent)} ` : "  ";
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

	const { items: rawItems, breadcrumbs, parentTokens } = resolveDrilledItems(
		snapshot,
		drillPath,
		showWindowFree,
	);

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

	// Build selectable ncdu item list (prepend classic /.. row when drilled in)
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
	for (const item of rawItems) {
		if (item.tokens > 0) activeItems.push(item);
	}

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

	// Scroll window keeping selected row comfortably visible
	let scrollTop = 0;
	if (activeItems.length > listHeight) {
		const half = Math.floor(listHeight / 2);
		scrollTop = Math.max(0, Math.min(activeItems.length - listHeight, clampedIndex - half));
	}
	const visibleEnd = Math.min(activeItems.length, scrollTop + listHeight);

	for (let i = scrollTop; i < visibleEnd; i++) {
		const item = activeItems[i]!;
		const isSel = i === clampedIndex;
		const rowY = startY + out.length;

		if (item.id === PARENT_DIR_ITEM_ID) {
			const padPrefix = " ".repeat(6 + 1 + 5 + 1 + barWidth + 2 + 2);
			const row =
				isSel && isFocused
					? paintSelectedRow(fillRow(`  ${padPrefix}/..`, " Esc back ", width))
					: isSel
						? fillRow(
								`${paint("▌", PALETTE.accent)} ${padPrefix}${paint("/..", PALETTE.accent, PALETTE.bold)}`,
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

		const isDir = Boolean(item.children && item.children.length > 0);
		out.push(
			renderNcduRow({
				width,
				barWidth,
				tokens: item.tokens,
				denominator,
				label: item.label,
				isDir,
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
			const canZoom = Boolean(sel.children && sel.children.length > 0);
			const shareWin = formatPercent(sel.tokens, windowTok);
			const shareUsed = formatPercent(sel.tokens, Math.max(1, totalUsed));
			const leftSummary =
				` ${paint("●", sel.color, PALETTE.bold)} ${paint(sel.label, PALETTE.ink, PALETTE.bold)}  ` +
				`${paint(formatTokenCount(sel.tokens), sel.color, PALETTE.bold)} ${paint(`tok (${shareWin} of window · ${shareUsed} of used)`, PALETTE.inkMuted)}`;
			const rightSummary = canZoom
				? paint(`Enter open (${sel.children!.length}) `, PALETTE.accent)
				: breadcrumbs.length > 0
					? paint("Esc back ", PALETTE.inkMuted)
					: "";
			out.push(fillRow(leftSummary, rightSummary, width));

			// Compact sub-preview or detail line
			if (sel.children && sel.children.length > 0) {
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
