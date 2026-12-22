import assert from "node:assert/strict";
import test from "node:test";
import {
	PromptCacheTracker,
	analyzeBranchCacheTelemetry,
	estimateTurnCacheSavingsUsd,
	formatIdleGap,
} from "../extensions/lazypi/cache-telemetry.ts";
import { CheckpointStore } from "../extensions/lazypi/checkpoints.ts";
import {
	buildContextTreemapSnapshot,
	renderContextTreemapViewport,
} from "../extensions/lazypi/context-treemap.ts";
import { FuzzyCommandEngine } from "../extensions/lazypi/fuzzy-commands.ts";
import { TranscriptMarkdownRenderer } from "../extensions/lazypi/markdown.ts";
import { TranscriptSectionCache } from "../extensions/lazypi/transcript-renderer.ts";
import { LazyPiWorkspaceView } from "../extensions/lazypi/workspace-view.ts";

function stripAnsi(s: string): string {
	return s.replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, "").replace(/\x1b_pi:[^\x07]*\x07/g, "");
}

test("PromptCacheTracker computes hit rate, USD savings, and diagnoses TTL, model, thinking, compaction, and prefix-mutation breaks", () => {
	const tracker = new PromptCacheTracker();
	const t0 = 1_700_000_000_000;

	// Turn 1: Cold start warms 20k prefix -> NOT flagged as an unexpected miss
	const r1 = tracker.recordTurn({
		usage: {
			input: 200,
			output: 300,
			cacheRead: 0,
			cacheWrite: 20_000,
			totalTokens: 20_500,
			cost: { input: 0.0006, output: 0.0045, cacheRead: 0, cacheWrite: 0.075, total: 0.0801 },
		},
		timestamp: t0,
		model: "claude-sonnet-5-5",
		thinkingLevel: "medium",
		checkpointId: "c01",
	});
	assert.equal(r1.recorded, true);
	assert.equal(r1.isMiss, false, "cold start must never trigger a mid-session cache miss");
	assert.equal(tracker.getSummary().breakCount, 0);

	// Turn 2: Warm cache hit (100k cached read at $0.30/1M vs $3.00/1M input => ~$0.27 saved)
	const r2 = tracker.recordTurn({
		usage: {
			input: 100,
			output: 200,
			cacheRead: 100_000,
			cacheWrite: 500,
			totalTokens: 100_800,
			cost: { input: 0.0003, output: 0.003, cacheRead: 0.03, cacheWrite: 0.001875, total: 0.035175 },
		},
		timestamp: t0 + 30_000,
		model: "claude-sonnet-5-5",
		thinkingLevel: "medium",
		checkpointId: "c02",
	});
	assert.equal(r2.isMiss, false);
	assert.ok(r2.hitRate > 0.98);
	assert.ok(Math.abs(r2.savingsUsd - 0.27) < 0.001, `expected ~$0.27 savings, got ${r2.savingsUsd}`);

	// Turn 3: 8-minute idle gap -> TTL expiry break
	const r3 = tracker.recordTurn({
		usage: { input: 150, output: 100, cacheRead: 1_000, cacheWrite: 22_000, totalTokens: 23_250 },
		timestamp: t0 + 30_000 + 8 * 60_000,
		model: "claude-sonnet-5-5",
		thinkingLevel: "medium",
		checkpointId: "c03",
	});
	assert.equal(r3.isMiss, true);
	assert.equal(r3.breakEvent?.reason, "ttl_expired");
	assert.ok(r3.breakEvent?.detail.includes("8m"));
	assert.equal(formatIdleGap(65 * 60_000), "1h5m");

	// Turn 4: Model switch -> model_switch break
	const r4 = tracker.recordTurn({
		usage: { input: 24_000, output: 100, cacheRead: 0, cacheWrite: 0, totalTokens: 24_100 },
		timestamp: t0 + 30_000 + 8 * 60_000 + 10_000,
		model: "gemini-4-neon",
		thinkingLevel: "medium",
		checkpointId: "c04",
	});
	assert.equal(r4.isMiss, true);
	assert.equal(r4.breakEvent?.reason, "model_switch");
	assert.ok(r4.breakEvent?.detail.includes("claude-sonnet-5-5 → gemini-4-neon"));

	// Turn 5: Re-warmed then skill prefix mutation -> prefix_mutated break
	tracker.recordTurn({
		usage: { input: 100, output: 100, cacheRead: 25_000, cacheWrite: 200, totalTokens: 25_400 },
		timestamp: t0 + 30_000 + 8 * 60_000 + 20_000,
		model: "gemini-4-neon",
		thinkingLevel: "medium",
		checkpointId: "c05",
	});
	tracker.recordPrefixMutation("toggled skill browser");
	assert.equal(tracker.getSummary().pendingPrefixBustReason, "toggled skill browser");
	const r6 = tracker.recordTurn({
		usage: { input: 150, output: 100, cacheRead: 500, cacheWrite: 26_000, totalTokens: 26_750 },
		timestamp: t0 + 30_000 + 8 * 60_000 + 30_000,
		model: "gemini-4-neon",
		thinkingLevel: "medium",
		checkpointId: "c06",
	});
	assert.equal(r6.isMiss, true);
	assert.equal(r6.breakEvent?.reason, "prefix_mutated");
	assert.ok(r6.breakEvent?.detail.includes("toggled skill browser"));
	assert.equal(tracker.getSummary().pendingPrefixBustReason, undefined);

	// Turn 7: Thinking switch -> thinking_switch break
	const r7 = tracker.recordTurn({
		usage: { input: 100, output: 100, cacheRead: 0, cacheWrite: 28_000, totalTokens: 28_200 },
		timestamp: t0 + 30_000 + 8 * 60_000 + 40_000,
		model: "gemini-4-neon",
		thinkingLevel: "high",
		checkpointId: "c07",
	});
	assert.equal(r7.isMiss, true);
	assert.equal(r7.breakEvent?.reason, "thinking_switch");

	// Turn 8: Compaction -> compaction break
	tracker.recordCompaction();
	const r8 = tracker.recordTurn({
		usage: { input: 100, output: 100, cacheRead: 0, cacheWrite: 10_000, totalTokens: 10_200 },
		timestamp: t0 + 30_000 + 8 * 60_000 + 50_000,
		model: "gemini-4-neon",
		thinkingLevel: "high",
		checkpointId: "c08",
	});
	assert.equal(r8.isMiss, true);
	assert.equal(r8.breakEvent?.reason, "compaction");
	assert.equal(tracker.getSummary().breakCount, 5);

	// Non-caching provider (always 0 cacheRead & 0 cacheWrite) must NEVER trigger false miss alerts
	const nonCaching = new PromptCacheTracker();
	for (let i = 0; i < 4; i++) {
		const res = nonCaching.recordTurn({
			usage: { input: 15_000, output: 500, cacheRead: 0, cacheWrite: 0, totalTokens: 15_500 },
			timestamp: t0 + i * 5000,
		});
		assert.equal(res.isMiss, false, "non-caching provider must not false-alarm");
	}

	// Fallback savings estimation via cacheWrite rate when input=0
	const fallbackSave = estimateTurnCacheSavingsUsd({
		input: 0,
		output: 50,
		cacheRead: 50_000,
		cacheWrite: 1_000,
		cost: { cacheRead: 0.015, cacheWrite: 0.00375 },
	});
	assert.ok(Math.abs(fallbackSave - 0.135) < 0.001);
});

test("[4] Context treemap, Transcript/Raw views, status bar badge, and skill/MCP prefix-bust warnings work end-to-end", () => {
	const now = Date.now();
	const checkpoints = new CheckpointStore();
	// Turn 1: cold start warming 25k prefix
	checkpoints.onUserPrompt("Initial exploration");
	checkpoints.onAssistantEnd(
		[{ type: "text", text: "Explored codebase." }],
		{
			input: 200,
			output: 200,
			cacheRead: 0,
			cacheWrite: 25_000,
			totalTokens: 25_400,
			cost: { input: 0.0006, cacheRead: 0, cacheWrite: 0.09375, total: 0.095 },
		},
		{ model: "claude-sonnet-5-5", thinkingLevel: "high", timestamp: now - 60_000 },
	);
	// Turn 2: warm hit
	checkpoints.onUserPrompt("Implement feature");
	checkpoints.onAssistantEnd(
		[{ type: "text", text: "Implemented." }],
		{
			input: 150,
			output: 300,
			cacheRead: 25_000,
			cacheWrite: 800,
			totalTokens: 26_250,
			cost: { input: 0.00045, cacheRead: 0.0075, cacheWrite: 0.003, total: 0.015 },
		},
		{ model: "claude-sonnet-5-5", thinkingLevel: "high", timestamp: now - 30_000 },
	);

	// Verify healthy status bar badge + prefix-bust toast warning on skill toggle while warm!
	const fakeSkills = [
		{
			name: "browser",
			description: "Browser automation",
			scope: "global" as const,
			source: "global",
			filePath: "/tmp/browser/SKILL.md",
			group: "local",
			groupColor: "",
			state: "enabled" as const,
			stateSource: "default" as const,
			sourceDefaultDisabled: false,
			enabled: true,
			canPersistToSettings: true,
		},
	];
	const view = new LazyPiWorkspaceView({
		tui: { requestRender() {}, terminal: { rows: 24, columns: 130 } } as any,
		checkpoints,
		extensions: {
			getSkills: () => fakeSkills,
			getPlugins: () => [],
			getMcpServers: () => [],
			getSkillScope: () => "global",
			getMcpScope: () => "global",
			getSkillSort: () => "alpha",
			getMcpTotalToolCount: () => 0,
			getPendingChangeCount: () => 0,
			getEnabledSkillCount: () => 1,
			areAllSkillsDisabled: () => false,
			getSkillGroups: () => [],
			cycleSkill: () => ({ ok: true, message: "browser → disabled" }),
			getCounts: () => ({
				enabledSkills: 1,
				totalSkills: 1,
				enabledPlugins: 0,
				totalPlugins: 0,
				enabledMcp: 0,
				totalMcp: 0,
			}),
		} as any,
		fuzzy: new FuzzyCommandEngine(),
		callbacks: {
			onSubmitPrompt() {},
			onToggleZen() {},
			onToggleExtCollapse() {},
			onExtensionsTabChange() {},
			onPinCheckpoint() {},
			onRefreshAll() {},
			onReloadSession() {},
			onAbortStreaming() {},
			onPrefixMutated: (reason) => checkpoints.recordPrefixMutation(reason),
			getContextSnapshot: (targetCkpt) =>
				buildContextTreemapSnapshot({
					contextUsage: { tokens: 26_250, contextWindow: 200_000, percent: 13 },
					targetCheckpoint: targetCkpt,
					checkpoints: checkpoints.getAll(),
					liveCacheSummary: checkpoints.getCacheSummary(),
				}),
			getSessionMeta: () => ({
				cwd: "/work/lazypi",
				cwdLabel: "lazypi",
				modelLabel: "claude-sonnet-5-5",
				thinkingLevel: "high",
				contextLabel: "ctx 13%",
				costLabel: "$0.11",
				streaming: false,
				cacheSummary: checkpoints.getCacheSummary(),
				git: { branch: "main", dirty: false, added: 0, removed: 0, modifiedFiles: 0, diffs: [] },
			}),
		},
	});

	try {
		const healthyFrame = stripAnsi(view.render(130).join("\n"));
		assert.ok(healthyFrame.includes("% cache"), "status strip should display cache hit % pill");

		// Focus [3] Skills and toggle skill while prompt cache is warm -> warns about prefix cache bust!
		view.handleInput("3");
		view.handleInput(" ");
		const warnFrame = stripAnsi(view.render(130).join("\n"));
		assert.ok(warnFrame.includes("busts prompt cache"), "toggling skill while warm must toast prefix-bust warning");
		assert.ok(warnFrame.includes("~cache bust"), "status strip should show ~cache bust badge until next turn");

		// Turn 3 hits a cache miss caused by that skill toggle
		checkpoints.onUserPrompt("Next prompt after skill toggle");
		checkpoints.onAssistantEnd(
			[{ type: "text", text: "Re-warmed." }],
			{
				input: 150,
				output: 120,
				cacheRead: 1_000,
				cacheWrite: 27_000,
				totalTokens: 28_270,
			},
			{ model: "claude-sonnet-5-5", thinkingLevel: "high", timestamp: now - 5_000 },
		);

		// Status bar shows !cache miss badge
		const missFrame = stripAnsi(view.render(130).join("\n"));
		assert.ok(missFrame.includes("!cache miss 4%"), `expected !cache miss 4% in status strip`);

		// [4] Context tab displays break diagnostics + cause + savings
		const ctxSnap = buildContextTreemapSnapshot({
			contextUsage: { tokens: 28_270, contextWindow: 200_000, percent: 14 },
			checkpoints: checkpoints.getAll(),
			liveCacheSummary: checkpoints.getCacheSummary(),
		});
		const ctxRendered = renderContextTreemapViewport({
			snapshot: ctxSnap,
			drillPath: [],
			selectedIndex: 0,
			showWindowFree: false,
			startX: 0,
			startY: 0,
			width: 96,
			height: 18,
			hitRegions: [],
		});
		const ctxText = stripAnsi(ctxRendered.lines.join("\n"));
		assert.ok(ctxText.includes("! Cache miss (4% hit · 1 break)"), `expected cache miss banner, got: ${ctxText}`);
		assert.ok(ctxText.includes("Cause: Prefix changed (toggled skill browser)"), `expected break cause line, got: ${ctxText}`);
		assert.ok(ctxText.includes("saved $0.07"), `expected savings in context banner, got: ${ctxText}`);

		// Transcript & Raw views display per-checkpoint cache miss & read/write stats
		const tr = new TranscriptSectionCache();
		const md = new TranscriptMarkdownRenderer();
		const trLines: Array<{ line: string }> = [];
		tr.buildFullTranscriptLines(checkpoints.getAll(), "c03", 96, md, trLines);
		const trPlain = stripAnsi(trLines.map((l) => l.line).join("\n"));
		assert.ok(trPlain.includes("!cache miss (prefix changed)"), "Transcript header should flag cache miss turn");

		const rawLines: Array<{ line: string }> = [];
		tr.buildRawTranscriptLines(checkpoints.getAll(), "c03", 96, md, rawLines);
		const rawPlain = stripAnsi(rawLines.map((l) => l.line).join("\n"));
		assert.ok(rawPlain.includes("cache: 96% hit"), "Raw usage line should show healthy turn hit%");
		assert.ok(rawPlain.includes("saved $0.07"), "Raw usage line should show per-turn cache savings");
		assert.ok(rawPlain.includes("Prefix changed (toggled skill browser)"), "Raw usage line should show cache break detail");
	} finally {
		view.dispose();
	}

	// Branch replay detects compaction + model_change causes directly from session entries
	const branchSummary = analyzeBranchCacheTelemetry([
		{ type: "message", message: { role: "user", content: "hi" }, timestamp: "2026-12-22T00:00:00Z" },
		{ type: "message", message: { role: "assistant", model: "claude-sonnet-5-5", usage: { input: 100, output: 50, cacheRead: 0, cacheWrite: 20_000 } }, timestamp: "2026-12-22T00:00:05Z" },
		{ type: "compaction", summary: "compacted" },
		{ type: "message", message: { role: "user", content: "next" }, timestamp: "2026-12-22T00:00:20Z" },
		{ type: "message", message: { role: "assistant", model: "claude-sonnet-5-5", usage: { input: 100, output: 50, cacheRead: 0, cacheWrite: 8_000 } }, timestamp: "2026-12-22T00:00:25Z" },
	]);
	assert.equal(branchSummary?.lastTurnMissed, true);
	assert.equal(branchSummary?.lastBreak?.reason, "compaction");
});
