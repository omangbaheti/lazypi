import { getGlyphs } from "./terminal.ts";
import type { CacheBreakReason, PromptCacheBreakEvent, PromptCacheSummary, PromptCacheUsage } from "./types.ts";

export const DEFAULT_CACHE_TTL_MS = 5 * 60 * 1000;
export const WARM_CACHE_MIN_TOKENS = 2_000;

export interface CacheTurnInput {
	usage?: PromptCacheUsage | Record<string, unknown> | null;
	timestamp?: number; model?: string; thinkingLevel?: string; checkpointId?: string;
	compactedBeforeTurn?: boolean; prefixMutationReason?: string;
}

export interface CacheTurnResult {
	recorded: boolean; input: number; output: number; cacheRead: number; cacheWrite: number;
	promptTokens: number; hitRate: number; savingsUsd: number; isMiss: boolean;
	breakEvent?: PromptCacheBreakEvent;
}

function numOrUndef(v: unknown): number | undefined { return typeof v === "number" && Number.isFinite(v) ? v : undefined; }

export function extractPromptCacheUsage(raw: unknown): PromptCacheUsage | undefined {
	if (!raw || typeof raw !== "object") return undefined;
	const u = raw as Record<string, unknown>;
	const num = (v: unknown): number => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : 0);
	const input = num(u.input); const output = num(u.output); const cacheRead = num(u.cacheRead); const cacheWrite = num(u.cacheWrite);
	const totalTokens = typeof u.totalTokens === "number" && Number.isFinite(u.totalTokens) && u.totalTokens >= 0 ? u.totalTokens : input + output + cacheRead + cacheWrite;
	if (input + cacheRead + cacheWrite === 0 && totalTokens === 0) return undefined;
	let cost: PromptCacheUsage["cost"];
	if (u.cost && typeof u.cost === "object") {
		const c = u.cost as Record<string, unknown>;
		cost = { input: numOrUndef(c.input), output: numOrUndef(c.output), cacheRead: numOrUndef(c.cacheRead), cacheWrite: numOrUndef(c.cacheWrite), total: numOrUndef(c.total) };
	}
	return { input, output, cacheRead, cacheWrite, totalTokens, cost };
}

export function estimateTurnCacheSavingsUsd(usage: PromptCacheUsage): number {
	if (usage.cacheRead <= 0) return 0;
	const c = usage.cost;
	if (!c) return 0;
	const cacheReadCost = typeof c.cacheRead === "number" && c.cacheRead >= 0 ? c.cacheRead : 0;
	let baseInputRate = 0;
	if (usage.input > 0 && typeof c.input === "number" && c.input > 0) baseInputRate = c.input / usage.input;
	else if (usage.cacheWrite > 0 && typeof c.cacheWrite === "number" && c.cacheWrite > 0) baseInputRate = c.cacheWrite / usage.cacheWrite / 1.25;
	else if (cacheReadCost > 0) baseInputRate = (cacheReadCost / usage.cacheRead) * 10;
	if (baseInputRate <= 0) return 0;
	return Math.max(0, usage.cacheRead * baseInputRate - cacheReadCost);
}

export function formatIdleGap(ms: number): string {
	const totalSec = Math.max(0, Math.round(ms / 1000));
	if (totalSec < 60) return `${totalSec}s`;
	const mins = Math.floor(totalSec / 60);
	if (mins < 60) return `${mins}m`;
	const hrs = Math.floor(mins / 60); const remMin = mins % 60;
	return remMin > 0 ? `${hrs}h${remMin}m` : `${hrs}h`;
}

const BREAK_REASON_LABELS: Record<CacheBreakReason, string> = {
	ttl_expired: "TTL expired", model_switch: "model switch", thinking_switch: "thinking switch",
	compaction: "compaction", prefix_mutated: "prefix changed", provider_eviction: "cache evicted", cold_start: "cold start",
};

export function formatCacheBreakLabel(reason: CacheBreakReason): string { return BREAK_REASON_LABELS[reason]; }

export function formatSavingsUsd(usd: number): string {
	if (!Number.isFinite(usd) || usd <= 0) return "$0.00";
	return usd < 0.01 ? `$${usd.toFixed(3)}` : `$${usd.toFixed(2)}`;
}

function formatCompactTok(tokens: number): string {
	const safe = Math.max(0, Math.round(tokens));
	if (safe >= 1_000_000) { const m = safe / 1_000_000; return m >= 10 ? `${Math.round(m)}M` : `${m.toFixed(1)}M`; }
	if (safe >= 1_000) { const k = safe / 1_000; return k >= 100 ? `${Math.round(k)}k` : `${k.toFixed(1)}k`; }
	return String(safe);
}

export function formatCacheReadWriteCompact(cacheRead: number, cacheWrite: number): string {
	const parts: string[] = [];
	if (cacheRead > 0) parts.push(`${formatCompactTok(cacheRead)} read`);
	if (cacheWrite > 0) parts.push(`${formatCompactTok(cacheWrite)} write`);
	return parts.join(", ") || "0 cached";
}

type BreakContext = {
	compacted: boolean; lastModel?: string; model?: string; lastThinking?: string;
	thinkingLevel?: string; mutationReason?: string; gapMs: number;
};

function pickBreakReason(ctx: BreakContext): { reason: CacheBreakReason; detail: string } {
	if (ctx.compacted) return { reason: "compaction", detail: "Session compacted (history prefix rebuilt)" };
	if (ctx.lastModel && ctx.model && ctx.lastModel !== ctx.model) {
		return { reason: "model_switch", detail: `Model switched (${ctx.lastModel} ${getGlyphs().arrowRight} ${ctx.model})` };
	}
	if (ctx.lastThinking && ctx.thinkingLevel && ctx.lastThinking !== ctx.thinkingLevel) {
		return { reason: "thinking_switch", detail: `Thinking changed (${ctx.lastThinking} ${getGlyphs().arrowRight} ${ctx.thinkingLevel})` };
	}
	if (ctx.mutationReason) return { reason: "prefix_mutated", detail: `Prefix changed (${ctx.mutationReason})` };
	if (ctx.gapMs >= DEFAULT_CACHE_TTL_MS) return { reason: "ttl_expired", detail: `Idle gap ${formatIdleGap(ctx.gapMs)} (>5m cache TTL)` };
	return { reason: "provider_eviction", detail: "Prefix invalidated or provider cache evicted" };
}

function emptyTurnResult(input: number, output: number): CacheTurnResult {
	return { recorded: false, input, output, cacheRead: 0, cacheWrite: 0, promptTokens: 0, hitRate: 0, savingsUsd: 0, isMiss: false };
}

export class PromptCacheTracker {
	private turnCount = 0;
	private totalInput = 0; private totalOutput = 0; private totalCacheRead = 0; private totalCacheWrite = 0;
	private estimatedSavingsUsd = 0; private lastHitRate = 0; private lastCacheRead = 0;
	private lastCacheWrite = 0; private lastInput = 0; private breakCount = 0;
	private lastTimestamp: number | undefined; private lastModel: string | undefined; private lastThinking: string | undefined;
	private lastBreak: PromptCacheBreakEvent | undefined; private pendingPrefixBustReason: string | undefined;
	private lastTurnMissed = false; private warmSeen = false; private pendingCompaction = false;

	reset(): void {
		this.turnCount = this.totalInput = this.totalOutput = this.totalCacheRead = this.totalCacheWrite = 0;
		this.estimatedSavingsUsd = this.lastHitRate = this.lastCacheRead = this.lastCacheWrite = this.lastInput = this.breakCount = 0;
		this.lastTimestamp = this.lastModel = this.lastThinking = undefined;
		this.lastBreak = undefined;
		this.lastTurnMissed = this.warmSeen = this.pendingCompaction = false;
		this.pendingPrefixBustReason = undefined;
	}

	recordPrefixMutation(reason: string): void {
		const clean = reason.trim();
		if (clean) this.pendingPrefixBustReason = clean;
	}

	recordCompaction(): void { this.pendingCompaction = true; }

	recordTurn(input: CacheTurnInput): CacheTurnResult {
		const usage = extractPromptCacheUsage(input.usage);
		if (!usage) return emptyTurnResult(0, 0);
		const promptTokens = usage.input + usage.cacheRead + usage.cacheWrite;
		if (promptTokens <= 0) return emptyTurnResult(usage.input, usage.output);
		const hitRate = usage.cacheRead / promptTokens;
		const savingsUsd = estimateTurnCacheSavingsUsd(usage);
		const nowMs = input.timestamp ?? Date.now();
		const warmPrevTokens = this.lastCacheRead + this.lastCacheWrite;
		const hadWarmPrev = this.turnCount > 0 && (this.warmSeen || warmPrevTokens >= WARM_CACHE_MIN_TOKENS);
		const compacted = Boolean(input.compactedBeforeTurn || this.pendingCompaction);
		const mutationReason = input.prefixMutationReason || this.pendingPrefixBustReason;
		const isMiss =
			hadWarmPrev &&
			hitRate < 0.5 &&
			(this.lastHitRate >= 0.65 ||
				(usage.cacheWrite >= WARM_CACHE_MIN_TOKENS && usage.cacheWrite > usage.cacheRead) ||
				(warmPrevTokens >= WARM_CACHE_MIN_TOKENS && usage.input >= WARM_CACHE_MIN_TOKENS && usage.input > usage.cacheRead));
		let breakEvent: PromptCacheBreakEvent | undefined;
		if (isMiss) {
			const gapMs = this.lastTimestamp !== undefined && nowMs > this.lastTimestamp ? nowMs - this.lastTimestamp : 0;
			const { reason, detail } = pickBreakReason({ compacted, lastModel: this.lastModel, model: input.model, lastThinking: this.lastThinking, thinkingLevel: input.thinkingLevel, mutationReason, gapMs });
			breakEvent = {
				checkpointId: input.checkpointId, turnIndex: this.turnCount + 1, timestamp: nowMs, hitRate,
				prevHitRate: this.turnCount > 0 ? this.lastHitRate : undefined,
				cacheRead: usage.cacheRead, cacheWrite: usage.cacheWrite, uncachedInput: usage.input, reason, detail,
			};
			this.breakCount++;
			this.lastBreak = breakEvent;
		}
		this.turnCount++;
		this.totalInput += usage.input; this.totalOutput += usage.output; this.totalCacheRead += usage.cacheRead; this.totalCacheWrite += usage.cacheWrite;
		this.estimatedSavingsUsd += savingsUsd; this.lastHitRate = hitRate; this.lastCacheRead = usage.cacheRead; this.lastCacheWrite = usage.cacheWrite; this.lastInput = usage.input;
		this.lastTimestamp = nowMs;
		if (input.model) this.lastModel = input.model;
		if (input.thinkingLevel) this.lastThinking = input.thinkingLevel;
		this.lastTurnMissed = isMiss;
		if (usage.cacheRead + usage.cacheWrite >= WARM_CACHE_MIN_TOKENS) this.warmSeen = true;
		this.pendingCompaction = false;
		this.pendingPrefixBustReason = undefined;
		return { recorded: true, input: usage.input, output: usage.output, cacheRead: usage.cacheRead, cacheWrite: usage.cacheWrite, promptTokens, hitRate, savingsUsd, isMiss, breakEvent };
	}

	getSummary(): PromptCacheSummary {
		const totalPrompt = this.totalInput + this.totalCacheRead + this.totalCacheWrite;
		return {
			turnCount: this.turnCount, totalInput: this.totalInput, totalOutput: this.totalOutput,
			totalCacheRead: this.totalCacheRead, totalCacheWrite: this.totalCacheWrite,
			hitRate: totalPrompt > 0 ? this.totalCacheRead / totalPrompt : 0,
			lastHitRate: this.lastHitRate, lastCacheRead: this.lastCacheRead, lastCacheWrite: this.lastCacheWrite, lastInput: this.lastInput,
			lastTimestamp: this.lastTimestamp, estimatedSavingsUsd: this.estimatedSavingsUsd, lastTurnMissed: this.lastTurnMissed,
			lastBreak: this.lastBreak, breakCount: this.breakCount,
			isWarm: this.warmSeen && (this.lastTimestamp === undefined || Date.now() - this.lastTimestamp < DEFAULT_CACHE_TTL_MS),
			pendingPrefixBustReason: this.pendingPrefixBustReason,
		};
	}
}

export function analyzeBranchCacheTelemetry(
	branchEntries: readonly Record<string, unknown>[] | undefined,
	liveOverlay?: { pendingPrefixBustReason?: string },
): PromptCacheSummary | undefined {
	if (!branchEntries || branchEntries.length === 0) return undefined;
	const tracker = new PromptCacheTracker();
	let activeModel: string | undefined;
	let activeThinking: string | undefined;
	let turnCounter = 0;
	for (const raw of branchEntries) {
		if (!raw || typeof raw !== "object") continue;
		const type = raw.type;
		if (type === "compaction") { tracker.recordCompaction(); continue; }
		if (type === "model_change") { const modelId = typeof raw.modelId === "string" ? raw.modelId : undefined; if (modelId) activeModel = modelId; continue; }
		if (type === "thinking_level_change") { const level = typeof raw.thinkingLevel === "string" ? raw.thinkingLevel : undefined; if (level) activeThinking = level; continue; }
		if (type !== "message" || !raw.message || typeof raw.message !== "object") continue;
		const msg = raw.message as Record<string, unknown>;
		if (msg.role === "user" || msg.role === "bashExecution") { turnCounter++; continue; }
		if (msg.role !== "assistant") continue;
		if (turnCounter === 0) turnCounter = 1;
		const model = typeof msg.model === "string" && msg.model ? msg.model : activeModel;
		if (model) activeModel = model;
		const ts = typeof msg.timestamp === "number" ? msg.timestamp : typeof raw.timestamp === "string" ? Date.parse(raw.timestamp) : undefined;
		tracker.recordTurn({ usage: msg.usage as PromptCacheUsage | undefined, timestamp: Number.isFinite(ts) ? ts : undefined, model, thinkingLevel: activeThinking, checkpointId: `c${String(turnCounter).padStart(2, "0")}` });
	}
	const summary = tracker.getSummary();
	if (summary.turnCount === 0 && !liveOverlay?.pendingPrefixBustReason) return undefined;
	if (liveOverlay?.pendingPrefixBustReason && !summary.pendingPrefixBustReason) summary.pendingPrefixBustReason = liveOverlay.pendingPrefixBustReason;
	return summary;
}
