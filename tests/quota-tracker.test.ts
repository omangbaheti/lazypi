import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import { visibleWidth } from "@earendil-works/pi-tui";
import {
	QuotaTracker,
	classifyQuotaSeverity,
	clearObservedRateLimits,
	createAntigravityQuotaAdapter,
	createClaudeQuotaAdapter,
	createCodexQuotaAdapter,
	createGenericHeaderQuotaAdapter,
	createOpenCodeGoQuotaAdapter,
	formatCompactQuotaIndicator,
	formatResetCountdown,
	getQuotaWarnings,
	parseRateLimitHeaders,
	parseResetTimestamp,
	pickActiveFiveHourQuota,
	recordObservedRateLimit,
	resolveQuotaProviderId,
	type ProviderQuotaSnapshot,
	type QuotaProviderAdapter,
} from "../extensions/lazypi/quota-tracker.ts";
import {
	formatActiveFiveHourQuotaBar,
	QuotaModalController,
	renderContextQuotaSection,
	renderQuotaFillBar,
} from "../extensions/lazypi/quota-view.ts";

const FORCED_BG_RE = /\x1b\[[0-9;]*48[;:](?:2|5)[;:]/;

function stripAnsi(text: string): string {
	return text.replace(/\x1b\[[0-9;:]*m/g, "");
}

function makeReadFile(files: Record<string, string>) {
	return async (path: string): Promise<string> => {
		if (path in files) return files[path]!;
		throw Object.assign(new Error(`ENOENT: ${path}`), { code: "ENOENT" });
	};
}

afterEach(() => {
	clearObservedRateLimits();
});

describe("QuotaTracker core helpers", () => {
	it("classifies quota severity with default and custom thresholds", () => {
		assert.equal(classifyQuotaSeverity(null), "unknown");
		assert.equal(classifyQuotaSeverity(undefined), "unknown");
		assert.equal(classifyQuotaSeverity(0), "exhausted");
		assert.equal(classifyQuotaSeverity(-5), "exhausted");
		assert.equal(classifyQuotaSeverity(10), "critical");
		assert.equal(classifyQuotaSeverity(10.1), "warning");
		assert.equal(classifyQuotaSeverity(25), "warning");
		assert.equal(classifyQuotaSeverity(26), "ok");
		assert.equal(classifyQuotaSeverity(100), "ok");

		assert.equal(classifyQuotaSeverity(18, { warningPercent: 30, criticalPercent: 20 }), "critical");
		assert.equal(classifyQuotaSeverity(28, { warningPercent: 30, criticalPercent: 20 }), "warning");
		assert.equal(classifyQuotaSeverity(35, { warningPercent: 30, criticalPercent: 20 }), "ok");
	});

	it("formats reset countdowns cleanly", () => {
		const now = 1_700_000_000_000;
		assert.equal(formatResetCountdown(undefined, now), "");
		assert.equal(formatResetCountdown(now - 1000, now), "now");
		assert.equal(formatResetCountdown(now, now), "now");
		assert.equal(formatResetCountdown(now + 45 * 60_000, now), "45m");
		assert.equal(formatResetCountdown(now + (2 * 60 + 14) * 60_000, now), "2h 14m");
		assert.equal(formatResetCountdown(now + (3 * 24 + 2) * 3_600_000, now), "3d 2h");
	});

	it("generates actionable pre-limit warnings sorted by severity", () => {
		const now = 1_700_000_000_000;
		const snapshots: ProviderQuotaSnapshot[] = [
			{
				providerId: "claude",
				label: "Claude",
				state: "live",
				fetchedAt: now,
				windows: [
					{
						id: "5h",
						label: "5h",
						remainingPercent: 8,
						resetsAt: now + 72 * 60_000,
						severity: "critical",
					},
					{
						id: "weekly",
						label: "weekly",
						remainingPercent: 22,
						resetsAt: now + 50 * 3_600_000,
						severity: "warning",
					},
				],
			},
			{
				providerId: "codex",
				label: "Codex",
				state: "live",
				fetchedAt: now,
				windows: [
					{
						id: "5h",
						label: "5h",
						remainingPercent: 0,
						resetsAt: now + 30 * 60_000,
						severity: "exhausted",
					},
				],
			},
			{
				providerId: "other",
				label: "Other",
				state: "unauthenticated",
				fetchedAt: now,
				windows: [],
			},
		];

		const warnings = getQuotaWarnings(snapshots, undefined, now);
		assert.equal(warnings.length, 3);
		assert.equal(warnings[0]!.severity, "exhausted");
		assert.match(warnings[0]!.message, /Codex 5h quota exhausted/);
		assert.equal(warnings[1]!.severity, "critical");
		assert.match(warnings[1]!.message, /Claude 5h quota critical \(8% left, resets in 1h 12m\)/);
		assert.equal(warnings[2]!.severity, "warning");
		assert.match(warnings[2]!.message, /Claude weekly quota warning/);
	});

	it("formats compact status bar indicator within maxWidth", () => {
		const now = 1_700_000_000_000;
		const snapshots: ProviderQuotaSnapshot[] = [
			{
				providerId: "claude",
				label: "Claude",
				state: "live",
				fetchedAt: now,
				windows: [
					{ id: "5h", label: "5h", remainingPercent: 18, severity: "warning" },
					{ id: "weekly", label: "weekly", remainingPercent: 70, severity: "ok" },
				],
			},
			{
				providerId: "codex",
				label: "Codex",
				state: "live",
				fetchedAt: now,
				windows: [{ id: "5h", label: "5h", remainingPercent: 5, severity: "critical" }],
			},
		];
		const full = formatCompactQuotaIndicator(snapshots, 80);
		assert.match(full, /Claude 5h:18%~/);
		assert.match(full, /Codex 5h:5%!/);

		const truncated = formatCompactQuotaIndicator(snapshots, 16);
		assert.ok(truncated.length <= 16);
		assert.ok(truncated.endsWith("…"));
	});
});

describe("Provider adapters", () => {
	const now = 1_700_000_000_000;

	it("Claude adapter parses live OAuth 5h/weekly/model buckets", async () => {
		const adapter = createClaudeQuotaAdapter({
			homeDir: "/fakehome",
			nowFn: () => now,
			env: {},
			readFileFn: makeReadFile({
				"/fakehome/.claude/.credentials.json": JSON.stringify({
					claudeAiOauth: { accessToken: "sk-ant-oat-test" },
				}),
			}),
			fetchFn: async () => ({
				ok: true,
				status: 200,
				json: async () => ({
					five_hour: { utilization: 35, resets_at: new Date(now + 90 * 60_000).toISOString() },
					seven_day: { utilization: 82, resets_at: new Date(now + 48 * 3_600_000).toISOString() },
					seven_day_sonnet: { utilization: 40, resets_at: new Date(now + 48 * 3_600_000).toISOString() },
					seven_day_opus: { utilization: 92, resets_at: new Date(now + 48 * 3_600_000).toISOString() },
				}),
			}),
		});

		const snap = await adapter.fetchQuota();
		assert.equal(snap.state, "live");
		assert.equal(snap.windows.length, 2);
		assert.equal(snap.windows[0]!.id, "5h");
		assert.equal(snap.windows[0]!.remainingPercent, 65);
		assert.equal(snap.windows[0]!.severity, "ok");
		assert.equal(snap.windows[1]!.id, "weekly");
		assert.equal(snap.windows[1]!.remainingPercent, 18);
		assert.equal(snap.windows[1]!.severity, "warning");
		assert.equal(snap.modelBuckets?.length, 2);
		assert.equal(snap.modelBuckets?.[1]!.remainingPercent, 8);
		assert.equal(snap.modelBuckets?.[1]!.severity, "critical");
	});

	it("Claude adapter parses anthropic-ratelimit-* headers, unauthenticated, unsupported, and timeout", async () => {
		const headerWins = parseRateLimitHeaders(
			{
				"anthropic-ratelimit-requests-remaining": "15",
				"anthropic-ratelimit-requests-limit": "100",
				"anthropic-ratelimit-requests-reset": "2023-11-14T22:30:00Z",
				"anthropic-ratelimit-unified-5h-utilization": "0.95",
			},
			now,
		);
		assert.ok(headerWins.some((w) => w.id === "5h" && w.remainingPercent === 5 && w.severity === "critical"));
		assert.ok(headerWins.some((w) => w.id === "anthropic-requests" && w.remainingPercent === 15));

		const unauth = createClaudeQuotaAdapter({
			homeDir: "/empty",
			nowFn: () => now,
			env: {},
			readFileFn: makeReadFile({}),
		});
		assert.equal((await unauth.fetchQuota()).state, "unauthenticated");

		const unsupported = createClaudeQuotaAdapter({
			homeDir: "/empty",
			nowFn: () => now,
			env: { ANTHROPIC_API_KEY: "sk-ant-api-key" },
			readFileFn: makeReadFile({}),
		});
		assert.equal((await unsupported.fetchQuota()).state, "unsupported");

		const timedOut = createClaudeQuotaAdapter({
			homeDir: "/fakehome",
			nowFn: () => now,
			env: { CLAUDE_CODE_OAUTH_TOKEN: "tok" },
			readFileFn: makeReadFile({}),
			timeoutMs: 50,
			fetchFn: async (_url, init) =>
				new Promise((_resolve, reject) => {
					init?.signal?.addEventListener("abort", () => {
						const err = new Error("Aborted");
						err.name = "AbortError";
						reject(err);
					});
				}),
		});
		const errSnap = await timedOut.fetchQuota();
		assert.equal(errSnap.state, "error");
		assert.match(errSnap.error ?? "", /timed out/i);
	});

	it("Antigravity adapter parses local quota buckets and degrades gracefully", async () => {
		const adapter = createAntigravityQuotaAdapter({
			homeDir: "/fakehome",
			nowFn: () => now,
			env: {},
			readFileFn: makeReadFile({
				"/fakehome/.antigravity/quota.json": JSON.stringify({
					models: [
						{ modelId: "gemini-neon", label: "Gemini Neon", tier: "pro", remainingFraction: 0.72, resetTime: now + 3_600_000 },
						{ modelId: "claude-opus", label: "Claude Opus", tier: "ultra", remainingPercent: 9, resetsAt: now + 7_200_000 },
						{ modelId: "gemini-flash", label: "Flash", tier: "fast", remainingFraction: 0.95, resetTime: now + 1_800_000 },
					],
				}),
			}),
		});

		const snap = await adapter.fetchQuota();
		assert.equal(snap.state, "live");
		assert.equal(snap.modelBuckets?.length, 3);
		assert.equal(snap.windows.length, 1);
		assert.equal(snap.windows[0]!.remainingPercent, 9);
		assert.equal(snap.windows[0]!.severity, "critical");

		const unauth = createAntigravityQuotaAdapter({
			homeDir: "/empty",
			nowFn: () => now,
			env: {},
			readFileFn: makeReadFile({}),
		});
		assert.equal((await unauth.fetchQuota()).state, "unauthenticated");

		const unsupported = createAntigravityQuotaAdapter({
			homeDir: "/fakehome",
			nowFn: () => now,
			env: { ANTIGRAVITY_TOKEN: "tok" },
			readFileFn: makeReadFile({}),
		});
		assert.equal((await unsupported.fetchQuota()).state, "unsupported");
	});

	it("Antigravity adapter queries `agy usage --json` and parses groups/buckets cleanly", async () => {
		const cliPayload = {
			conversation_id: "",
			status: "SUCCESS",
			command: {
				name: "usage",
				data: {
					groups: [
						{
							name: "Gemini Models",
							buckets: [
								{
									id: "gemini-weekly",
									name: "Weekly Limit Remaining",
									window: "weekly",
									remaining_fraction: 0.885,
									reset_time: "2027-01-01T08:40:43Z",
								},
								{
									id: "gemini-5h",
									name: "Five Hour Limit Remaining",
									window: "5h",
									remaining_fraction: 0.855,
									reset_time: "2026-12-29T20:32:38Z",
								},
							],
						},
						{
							name: "Claude and GPT models",
							buckets: [
								{ id: "3p-weekly", name: "Weekly Limit Remaining", window: "weekly", remaining_fraction: 1 },
								{ id: "3p-5h", name: "Five Hour Limit Remaining", window: "5h", remaining_fraction: 1 },
							],
						},
					],
				},
			},
		};

		let calledBin = "";
		let calledArgs: readonly string[] = [];
		const cliAdapter = createAntigravityQuotaAdapter({
			homeDir: "/empty",
			nowFn: () => now,
			env: {},
			readFileFn: makeReadFile({}),
			execFileFn: async (file, args) => {
				calledBin = file;
				calledArgs = args;
				return { stdout: JSON.stringify(cliPayload) };
			},
		});

		const snap = await cliAdapter.fetchQuota();
		assert.equal(calledBin, "agy");
		assert.deepEqual(calledArgs, ["usage", "--json"]);
		assert.equal(snap.state, "live");
		assert.equal(snap.source, "agy usage --json");
		assert.equal(snap.windows.length, 2);
		assert.equal(snap.windows[0]!.id, "5h");
		assert.equal(snap.windows[0]!.remainingPercent, 85.5);
		assert.equal(snap.windows[0]!.resetsAt, Date.parse("2026-12-29T20:32:38Z"));
		assert.equal(snap.windows[1]!.id, "weekly");
		assert.equal(snap.windows[1]!.remainingPercent, 88.5);
		assert.equal(snap.modelBuckets?.length, 4);
		assert.equal(formatCompactQuotaIndicator([snap], 40), "AGY 5h:86%");

		// ENOENT falls through gracefully to unauthenticated
		const missingCli = createAntigravityQuotaAdapter({
			homeDir: "/empty",
			nowFn: () => now,
			env: {},
			readFileFn: makeReadFile({}),
			execFileFn: async () => {
				const err = new Error("spawn agy ENOENT") as NodeJS.ErrnoException;
				err.code = "ENOENT";
				throw err;
			},
		});
		assert.equal((await missingCli.fetchQuota()).state, "unauthenticated");

		// Auth error maps to unauthenticated
		const authErrCli = createAntigravityQuotaAdapter({
			homeDir: "/empty",
			nowFn: () => now,
			env: {},
			readFileFn: makeReadFile({}),
			execFileFn: async () => {
				throw Object.assign(new Error("Command failed"), { stderr: "Error: not logged in, run agy login" });
			},
		});
		assert.equal((await authErrCli.fetchQuota()).state, "unauthenticated");

		// Timeout maps to error
		const timeoutCli = createAntigravityQuotaAdapter({
			homeDir: "/empty",
			nowFn: () => now,
			env: {},
			readFileFn: makeReadFile({}),
			execFileFn: async () => {
				const err = new Error("The operation was aborted");
				err.name = "AbortError";
				throw err;
			},
		});
		const timedOut = await timeoutCli.fetchQuota();
		assert.equal(timedOut.state, "error");
		assert.match(timedOut.error ?? "", /timed out/i);
	});

	it("Codex adapter parses primary/secondary windows, headers, and errors", async () => {
		const adapter = createCodexQuotaAdapter({
			homeDir: "/fakehome",
			nowFn: () => now,
			env: {},
			readFileFn: makeReadFile({
				"/fakehome/.codex/auth.json": JSON.stringify({
					tokens: { access_token: "oauth-token", account_id: "acct-1" },
				}),
			}),
			fetchFn: async () => ({
				ok: true,
				status: 200,
				json: async () => ({
					rate_limit: {
						primary_window: { used_percent: 25, reset_after_seconds: 3600 },
						secondary_window: { used_percent: 80, reset_at: Math.floor((now + 86_400_000) / 1000) },
					},
				}),
			}),
		});

		const snap = await adapter.fetchQuota();
		assert.equal(snap.state, "live");
		assert.equal(snap.windows.length, 2);
		assert.equal(snap.windows[0]!.label, "5h");
		assert.equal(snap.windows[0]!.remainingPercent, 75);
		assert.equal(snap.windows[1]!.label, "weekly");
		assert.equal(snap.windows[1]!.remainingPercent, 20);
		assert.equal(snap.windows[1]!.severity, "warning");

		const netErr = createCodexQuotaAdapter({
			homeDir: "/fakehome",
			nowFn: () => now,
			env: {},
			readFileFn: makeReadFile({
				"/fakehome/.codex/auth.json": JSON.stringify({ tokens: { access_token: "oauth-token" } }),
			}),
			fetchFn: async () => {
				throw new Error("ECONNRESET");
			},
		});
		const failed = await netErr.fetchQuota();
		assert.equal(failed.state, "error");
		assert.match(failed.error ?? "", /ECONNRESET/);
	});

	it("Generic header adapter captures observed rate limits from Pi responses", async () => {
		const adapter = createGenericHeaderQuotaAdapter("openrouter", "OpenRouter", { nowFn: () => now });
		assert.equal((await adapter.fetchQuota()).state, "unsupported");

		const recorded = recordObservedRateLimit(
			"openrouter",
			{
				"x-ratelimit-remaining-requests": "12",
				"x-ratelimit-limit-requests": "100",
				"x-ratelimit-reset-requests": "30m",
			},
			{ label: "OpenRouter", now },
		);
		assert.ok(recorded);
		assert.equal(recorded.state, "live");
		assert.equal(recorded.windows[0]!.remainingPercent, 12);
		assert.equal(recorded.windows[0]!.severity, "warning");

		const fetched = await adapter.fetchQuota();
		assert.equal(fetched.state, "live");
		assert.equal(fetched.windows[0]!.remainingPercent, 12);
	});
});

describe("QuotaTracker polling, concurrency guard, backoff & cache", () => {
	it("deduplicates concurrent refreshes, backs off on error, and preserves stale cache", async () => {
		let clock = 1_700_000_000_000;
		let calls = 0;
		let shouldFail = false;

		const adapter: QuotaProviderAdapter = {
			id: "mock",
			label: "Mock",
			async fetchQuota() {
				calls += 1;
				await new Promise((r) => setTimeout(r, 15));
				if (shouldFail) {
					return {
						providerId: "mock",
						label: "Mock",
						state: "error",
						windows: [],
						fetchedAt: clock,
						error: "boom",
					};
				}
				return {
					providerId: "mock",
					label: "Mock",
					state: "live",
					windows: [{ id: "5h", label: "5h", remainingPercent: 60, severity: "ok" }],
					fetchedAt: clock,
				};
			},
		};

		const tracker = new QuotaTracker({
			adapters: [adapter],
			baseBackoffMs: 5000,
			nowFn: () => clock,
		});

		let updates = 0;
		const unsub = tracker.onUpdate(() => {
			updates += 1;
		});

		// Concurrent refreshes share a single in-flight call
		const [r1, r2] = await Promise.all([
			tracker.refreshProvider("mock"),
			tracker.refreshProvider("mock"),
		]);
		assert.equal(calls, 1);
		assert.equal(r1.state, "live");
		assert.equal(r2.state, "live");
		assert.equal(updates, 1);

		// Subsequent failure triggers backoff and preserves stale cache
		shouldFail = true;
		const stale = await tracker.refreshProvider("mock");
		assert.equal(calls, 2);
		assert.equal(stale.state, "cached");
		assert.equal(stale.windows[0]!.remainingPercent, 60);
		assert.equal(tracker.getBackoffInfo("mock").consecutiveFailures, 1);

		// Calling again before backoff expires skips fetch
		const skipped = await tracker.refreshProvider("mock");
		assert.equal(calls, 2);
		assert.equal(skipped.state, "cached");

		// Advancing clock past backoff allows retry and recovers to live
		clock += 6000;
		shouldFail = false;
		const recovered = await tracker.refreshProvider("mock");
		assert.equal(calls, 3);
		assert.equal(recovered.state, "live");
		assert.equal(tracker.getBackoffInfo("mock").consecutiveFailures, 0);

		tracker.startPolling(500);
		assert.equal(tracker.isPolling(), true);
		tracker.stopPolling();
		assert.equal(tracker.isPolling(), false);
		unsub();
	});
});

describe("Quota views (Context section & Modal)", () => {
	const now = 1_700_000_000_000;
	const sampleSnapshots: ProviderQuotaSnapshot[] = [
		{
			providerId: "claude",
			label: "Claude",
			state: "live",
			fetchedAt: now - 30_000,
			windows: [
				{ id: "5h", label: "5h", remainingPercent: 18, resetsAt: now + 90 * 60_000, severity: "warning" },
				{ id: "weekly", label: "weekly", remainingPercent: 64, resetsAt: now + 72 * 3_600_000, severity: "ok" },
			],
			modelBuckets: [
				{ modelId: "claude-sonnet", label: "Sonnet", tier: "sonnet", remainingPercent: 70, severity: "ok" },
				{ modelId: "claude-opus", label: "Opus", tier: "opus", remainingPercent: 8, severity: "critical" },
			],
		},
		{
			providerId: "antigravity",
			label: "Antigravity",
			state: "live",
			fetchedAt: now - 10_000,
			windows: [{ id: "session", label: "session", remainingPercent: 82, resetsAt: now + 45 * 60_000, severity: "ok" }],
			modelBuckets: [
				{ modelId: "gemini-neon", label: "Gemini Neon", tier: "pro", remainingPercent: 82, severity: "ok" },
			],
		},
		{
			providerId: "codex",
			label: "Codex",
			state: "unauthenticated",
			fetchedAt: now - 5_000,
			windows: [],
		},
	];

	it("renders [4] Context quota section width-safely with zero forced RGB backgrounds", () => {
		for (const width of [42, 80]) {
			const lines = renderContextQuotaSection(sampleSnapshots, width, { now });
			assert.ok(lines.length >= 4);
			for (const line of lines) {
				assert.ok(visibleWidth(line) <= width, `line exceeded width ${width}: ${visibleWidth(line)}`);
				assert.equal(FORCED_BG_RE.test(line), false, "must not contain forced RGB/256 background");
			}
			const plain = stripAnsi(lines.join("\n"));
			assert.match(plain, /Provider Quota/);
			assert.match(plain, /Claude/);
			assert.match(plain, /18%/);
			assert.match(plain, /unauthenticated/);
		}
	});

	it("QuotaModalController handles navigation, bucket toggle, refresh, filter, mouse & narrow/wide render", () => {
		let refreshed = 0;
		let closed = 0;
		const modal = new QuotaModalController({
			snapshots: sampleSnapshots,
			onRefresh: () => {
				refreshed += 1;
			},
			onClose: () => {
				closed += 1;
			},
			nowFn: () => now,
		});

		// Narrow 50-col and wide 120-col rendering with zero forced RGB backgrounds
		for (const [w, h] of [
			[50, 18],
			[120, 24],
		] as const) {
			const lines = modal.render(w, h);
			assert.equal(lines.length, h);
			for (const line of lines) {
				assert.ok(visibleWidth(line) <= w, `modal line exceeded ${w}: ${visibleWidth(line)}`);
				assert.equal(FORCED_BG_RE.test(line), false, "modal must not contain forced RGB/256 background");
			}
		}

		// Expand buckets on Claude (index 0)
		assert.equal(modal.isExpanded("claude"), false);
		modal.handleKey("Enter");
		assert.equal(modal.isExpanded("claude"), true);
		const expandedPlain = stripAnsi(modal.render(100, 24).join("\n"));
		assert.match(expandedPlain, /Sonnet/);
		assert.match(expandedPlain, /Opus/);

		// Navigate with j/k
		modal.handleKey("j");
		assert.equal(modal.getSelectedIndex(), 1);
		modal.handleKey("k");
		assert.equal(modal.getSelectedIndex(), 0);

		// Toggle unsupported with u
		assert.equal(modal.getVisibleSnapshots().length, 3);
		modal.handleKey("u");
		assert.equal(modal.isShowingUnsupported(), false);
		assert.equal(modal.getVisibleSnapshots().length, 2);

		// Refresh with r
		modal.handleKey("r");
		assert.equal(refreshed, 1);

		// Mouse hit region click on Antigravity toggles its buckets
		modal.render(100, 24);
		const agyRegion = modal
			.getHitRegions()
			.find((r) => r.action.type === "toggle_buckets" && r.action.providerId === "antigravity");
		assert.ok(agyRegion);
		assert.equal(modal.handleClick(agyRegion.x + 1, agyRegion.y), true);
		assert.equal(modal.isExpanded("antigravity"), true);

		// Close with q
		modal.handleKey("q");
		assert.equal(modal.isClosed(), true);
		assert.equal(closed, 1);
	});
});

describe("Code review regression fixes", () => {
	it("sanitizes CSI/OSC and forced RGB injection across all 3 rendered outputs", () => {
		const now = 1_700_000_000_000;
		const malicious = "\x1b[2J\x1b[H\x1b[48;2;255;0;0mEvil";
		const snaps: ProviderQuotaSnapshot[] = [
			{
				providerId: "evil",
				label: malicious,
				state: "live",
				fetchedAt: now,
				windows: [
					{
						id: "5h",
						label: `5h${malicious}`,
						remainingPercent: 8,
						severity: "critical",
					},
				],
				modelBuckets: [
					{
						modelId: `mod-${malicious}`,
						label: `Model${malicious}`,
						tier: `tier${malicious}`,
						remainingPercent: 12,
						severity: "warning",
					},
				],
			},
			{
				providerId: "errp",
				label: "Err",
				state: "error",
				error: `boom ${malicious}`,
				fetchedAt: now,
				windows: [],
			},
		];

		// 1. formatCompactQuotaIndicator
		const compact = formatCompactQuotaIndicator(snaps, 80);
		assert.equal(compact.includes("\x1b[2J"), false);
		assert.equal(compact.includes("\x1b[H"), false);
		assert.equal(FORCED_BG_RE.test(compact), false);

		// 2. renderContextQuotaSection
		const ctxLines = renderContextQuotaSection(snaps, 60, { now });
		for (const line of ctxLines) {
			assert.equal(line.includes("\x1b[2J"), false);
			assert.equal(line.includes("\x1b[H"), false);
			assert.equal(FORCED_BG_RE.test(line), false);
		}

		// 3. QuotaModalController.render (with buckets expanded)
		const modal = new QuotaModalController({ snapshots: snaps, nowFn: () => now });
		modal.handleKey("Enter");
		const modalLines = modal.render(80, 20);
		for (const line of modalLines) {
			assert.equal(line.includes("\x1b[2J"), false);
			assert.equal(line.includes("\x1b[H"), false);
			assert.equal(FORCED_BG_RE.test(line), false);
		}
	});

	it("strictly enforces narrow viewport bounds (< 12 cols and 16x6 modal)", () => {
		const now = 1_700_000_000_000;
		const snaps: ProviderQuotaSnapshot[] = [
			{
				providerId: "claude",
				label: "Claude",
				state: "live",
				fetchedAt: now,
				windows: [{ id: "5h", label: "5h", remainingPercent: 55, severity: "ok" }],
			},
		];

		const narrowCtx = renderContextQuotaSection(snaps, 10, { now });
		assert.ok(narrowCtx.length > 0);
		for (const line of narrowCtx) {
			assert.ok(visibleWidth(line) <= 10, `expected <= 10 cols, got ${visibleWidth(line)}`);
		}

		const modal = new QuotaModalController({ snapshots: snaps, nowFn: () => now });
		const narrowModal = modal.render(16, 6);
		assert.ok(narrowModal.length <= 6, `expected <= 6 rows, got ${narrowModal.length}`);
		for (const line of narrowModal) {
			assert.ok(visibleWidth(line) <= 16, `expected <= 16 cols, got ${visibleWidth(line)}`);
		}
	});

	it("aligns footer hitRegions to exact rendered substrings including toggle_unsupported and offsets", () => {
		const now = 1_700_000_000_000;
		const snaps: ProviderQuotaSnapshot[] = [
			{
				providerId: "claude",
				label: "Claude",
				state: "live",
				fetchedAt: now,
				windows: [{ id: "5h", label: "5h", remainingPercent: 80, severity: "ok" }],
			},
			{
				providerId: "other",
				label: "Other",
				state: "unsupported",
				fetchedAt: now,
				windows: [],
			},
		];
		const modal = new QuotaModalController({ snapshots: snaps, nowFn: () => now });
		const lines = modal.render(100, 12, { xOffset: 4, yOffset: 2 });
		const bottomPlain = stripAnsi(lines[lines.length - 1]!);

		const regions = modal.getHitRegions();
		const refreshRegion = regions.find((r) => r.action.type === "refresh");
		const toggleRegion = regions.find((r) => r.action.type === "toggle_unsupported");
		const closeRegion = regions.find((r) => r.action.type === "close");

		assert.ok(refreshRegion);
		assert.ok(toggleRegion);
		assert.ok(closeRegion);

		assert.equal(refreshRegion.y, 2 + 11);
		assert.equal(bottomPlain.slice(refreshRegion.x - 4, refreshRegion.x - 4 + refreshRegion.width), "r refresh");
		assert.equal(
			bottomPlain.slice(toggleRegion.x - 4, toggleRegion.x - 4 + toggleRegion.width),
			"u hide unsupported",
		);
		assert.equal(bottomPlain.slice(closeRegion.x - 4, closeRegion.x - 4 + closeRegion.width), "q close");

		// Clicking toggle_unsupported toggles filter
		assert.equal(modal.handleClick(toggleRegion.x + 1, toggleRegion.y), true);
		assert.equal(modal.isShowingUnsupported(), false);
	});

	it("scrolls modal vertically and aligns post-scroll provider hitRegions", () => {
		const now = 1_700_000_000_000;
		const snaps: ProviderQuotaSnapshot[] = Array.from({ length: 6 }, (_, i) => ({
			providerId: `p-${i}`,
			label: `Provider ${i}`,
			state: "live",
			fetchedAt: now,
			windows: [{ id: "5h", label: "5h", remainingPercent: 90 - i * 10, severity: "ok" }],
		}));
		const modal = new QuotaModalController({ snapshots: snaps, nowFn: () => now });
		// Height 8 => innerH = 6, while 6 providers * 2 rows = 12 rows
		modal.render(80, 8);
		assert.equal(modal.getScrollOffset(), 0);

		// Move selection down to the last provider (index 5)
		for (let i = 0; i < 5; i++) modal.handleKey("j");
		assert.equal(modal.getSelectedIndex(), 5);
		const scrolledLines = modal.render(80, 8);
		assert.ok(modal.getScrollOffset() > 0);
		assert.match(stripAnsi(scrolledLines.join("\n")), /Provider 5/);

		// Provider 5 hitRegion must be within visible body rows [1..6]
		const p5Region = modal
			.getHitRegions()
			.find((r) => r.action.type === "select_provider" && r.action.providerId === "p-5");
		assert.ok(p5Region);
		assert.ok(p5Region.y >= 1 && p5Region.y <= 6);
		assert.match(stripAnsi(scrolledLines[p5Region.y]!), /Provider 5/);
	});

	it("handles Kitty CSI-u keys, ignores key release, and consumes unrecognized keys while open", () => {
		const now = 1_700_000_000_000;
		let refreshed = 0;
		const snaps: ProviderQuotaSnapshot[] = [
			{
				providerId: "p1",
				label: "P1",
				state: "live",
				fetchedAt: now,
				windows: [{ id: "5h", label: "5h", remainingPercent: 80, severity: "ok" }],
			},
			{
				providerId: "p2",
				label: "P2",
				state: "live",
				fetchedAt: now,
				windows: [{ id: "5h", label: "5h", remainingPercent: 70, severity: "ok" }],
			},
		];
		const modal = new QuotaModalController({
			snapshots: snaps,
			onRefresh: () => {
				refreshed += 1;
			},
			nowFn: () => now,
		});

		// Kitty CSI-u 'j' (106)
		assert.equal(modal.handleKey("\x1b[106u"), true);
		assert.equal(modal.getSelectedIndex(), 1);
		// Key release event for 'j' must be consumed without moving again
		assert.equal(modal.handleKey("\x1b[106;1:3u"), true);
		assert.equal(modal.getSelectedIndex(), 1);
		// Kitty CSI-u 'k' (107)
		assert.equal(modal.handleKey("\x1b[107u"), true);
		assert.equal(modal.getSelectedIndex(), 0);
		// Kitty CSI-u 'r' (114)
		assert.equal(modal.handleKey("\x1b[114u"), true);
		assert.equal(refreshed, 1);
		// Unrecognized key consumed while modal is open
		assert.equal(modal.handleKey("z"), true);
		assert.equal(modal.isClosed(), false);
		// Kitty CSI-u Escape (27)
		assert.equal(modal.handleKey("\x1b[27u"), true);
		assert.equal(modal.isClosed(), true);
	});

	it("parses Claude utilization: 1 as 99% remaining and NaN/missing remainingFraction as null (unknown)", async () => {
		const now = 1_700_000_000_000;
		const claudeAdapter = createClaudeQuotaAdapter({
			homeDir: "/fake/home",
			env: {},
			nowFn: () => now,
			readFileFn: async (p) => {
				if (p.endsWith(".credentials.json")) {
					return JSON.stringify({ claudeAiOauth: { accessToken: "tok" } });
				}
				throw new Error("ENOENT");
			},
			fetchFn: async () => ({
				ok: true,
				status: 200,
				headers: new Headers(),
				async json() {
					return {
						five_hour: { utilization: 1 },
						seven_day: { utilization: Number.NaN },
					};
				},
			}),
		});
		const claudeSnap = await claudeAdapter.fetchQuota();
		assert.equal(claudeSnap.state, "live");
		assert.equal(claudeSnap.windows.length, 1);
		assert.equal(claudeSnap.windows[0]?.id, "5h");
		assert.equal(claudeSnap.windows[0]?.remainingPercent, 99);
		assert.equal(claudeSnap.windows[0]?.severity, "ok");

		// Antigravity missing/NaN remainingFraction => null ("unknown"), never 0 ("exhausted")
		const agyAdapter = createAntigravityQuotaAdapter({
			homeDir: "/fake/home",
			env: {},
			nowFn: () => now,
			readFileFn: async (p) => {
				if (p === "/fake/home/.antigravity/quota.json") {
					return JSON.stringify({
						models: [
							{ modelId: "m-missing", quotaInfo: {} },
							{ modelId: "m-nan", remainingFraction: Number.NaN },
						],
					});
				}
				throw new Error("ENOENT");
			},
		});
		const agySnap = await agyAdapter.fetchQuota();
		assert.equal(agySnap.modelBuckets?.length, 2);
		assert.equal(agySnap.modelBuckets?.[0]?.remainingPercent, null);
		assert.equal(agySnap.modelBuckets?.[0]?.severity, "unknown");
		assert.equal(agySnap.modelBuckets?.[1]?.remainingPercent, null);
		assert.equal(agySnap.modelBuckets?.[1]?.severity, "unknown");
	});

	it("respects PI_CODING_AGENT_DIR when reading auth.json", async () => {
		const now = 1_700_000_000_000;
		const readPaths: string[] = [];
		const claudeAdapter = createClaudeQuotaAdapter({
			homeDir: "/fake/home",
			env: { PI_CODING_AGENT_DIR: "/custom/agent-dir" },
			nowFn: () => now,
			readFileFn: async (p) => {
				readPaths.push(p);
				if (p === "/custom/agent-dir/auth.json") {
					return JSON.stringify({ anthropic: { type: "oauth", access: "tok" } });
				}
				throw new Error("ENOENT");
			},
			fetchFn: async () => ({
				ok: true,
				status: 200,
				headers: new Headers(),
				async json() {
					return { five_hour: { utilization: 10 } };
				},
			}),
		});
		const snap = await claudeAdapter.fetchQuota();
		assert.equal(snap.state, "live");
		assert.ok(readPaths.includes("/custom/agent-dir/auth.json"));
	});

	it("aborts in-flight fetches on stopPolling() without mutating state or emitting", async () => {
		const now = 1_700_000_000_000;
		let aborted = false;
		let emitted = 0;
		const adapter: QuotaProviderAdapter = {
			id: "slow",
			label: "Slow",
			fetchQuota(signal) {
				return new Promise((resolve, reject) => {
					signal?.addEventListener("abort", () => {
						aborted = true;
						const err = new Error("Aborted");
						err.name = "AbortError";
						reject(err);
					});
				});
			},
		};
		const tracker = new QuotaTracker({ adapters: [adapter], nowFn: () => now });
		tracker.onUpdate(() => {
			emitted += 1;
		});
		tracker.startPolling(60_000);
		await new Promise((r) => setTimeout(r, 10));
		tracker.stopPolling();
		await new Promise((r) => setTimeout(r, 10));
		assert.equal(aborted, true);
		assert.equal(emitted, 0);
		assert.equal(tracker.getSnapshot("slow"), undefined);
	});

	it("isolates observed rate limits across separate QuotaTracker instances", () => {
		const t1 = new QuotaTracker({ adapters: [] });
		const t2 = new QuotaTracker({ adapters: [] });
		t1.recordObservedRateLimit("custom", { "x-ratelimit-remaining-requests": "50", "x-ratelimit-limit-requests": "100" });
		assert.ok(t1.getSnapshot("custom"));
		assert.equal(t2.getSnapshot("custom"), undefined);
	});

	it("parses 0s duration as now and maps Antigravity compact short label to AGY", () => {
		const now = 1_700_000_000_000;
		assert.equal(parseResetTimestamp("0s", now), now);
		const compact = formatCompactQuotaIndicator(
			[
				{
					providerId: "antigravity",
					label: "Antigravity",
					state: "live",
					fetchedAt: now,
					windows: [{ id: "models", label: "models", remainingPercent: 85, severity: "ok" }],
				},
			],
			60,
		);
		assert.match(compact, /^AGY models:85%$/);
	});

	it("OpenCode Go adapter fetches live rolling/weekly/monthly usage from opencode.ai/zen/go/v1/usage", async () => {
		const now = 1_700_000_000_000;
		let authHeader = "";
		const adapter = createOpenCodeGoQuotaAdapter({
			homeDir: "/fakehome",
			nowFn: () => now,
			env: {},
			readFileFn: makeReadFile({
				"/fakehome/.pi/agent/auth.json": JSON.stringify({
					"opencode-go": { type: "api_key", key: "oc-secret-key" },
				}),
			}),
			fetchFn: async (url, init) => {
				assert.equal(url, "https://opencode.ai/zen/go/v1/usage");
				authHeader = init?.headers?.Authorization ?? "";
				return {
					ok: true,
					status: 200,
					json: async () => ({
						usage: {
							rolling: { status: "ok", percent: 28, resetsAt: "2026-12-29T22:40:35.140Z" },
							weekly: { status: "ok", percent: 15, resetsAt: "2027-01-04T00:00:00.000Z" },
							monthly: { status: "ok", percent: 12, resetsAt: "2027-01-02T14:39:55.000Z" },
						},
					}),
				};
			},
		});

		const snap = await adapter.fetchQuota();
		assert.equal(authHeader, "Bearer oc-secret-key");
		assert.equal(snap.state, "live");
		assert.equal(snap.providerId, "opencode-go");
		assert.equal(snap.windows.length, 3);
		assert.equal(snap.windows[0]!.id, "5h");
		assert.equal(snap.windows[0]!.remainingPercent, 72);
		assert.equal(snap.windows[1]!.id, "weekly");
		assert.equal(snap.windows[1]!.remainingPercent, 85);
		assert.equal(snap.windows[2]!.id, "monthly");
		assert.equal(snap.windows[2]!.remainingPercent, 88);
		assert.equal(formatCompactQuotaIndicator([snap], 40), "Go 5h:72%");

		const unauth = createOpenCodeGoQuotaAdapter({
			homeDir: "/empty",
			nowFn: () => now,
			env: {},
			readFileFn: makeReadFile({}),
		});
		assert.equal((await unauth.fetchQuota()).state, "unauthenticated");
	});

	it("renders context-style █/░ fill bars and picks the active harness/provider 5h bar for the bottom status bar", () => {
		const now = 1_700_000_000_000;
		const snapshots: ProviderQuotaSnapshot[] = [
			{
				providerId: "claude",
				label: "Claude",
				state: "live",
				fetchedAt: now,
				windows: [
					{ id: "5h", label: "5h", remainingPercent: 60, severity: "ok" },
					{ id: "weekly", label: "weekly", remainingPercent: 80, severity: "ok" },
				],
			},
			{
				providerId: "antigravity",
				label: "Antigravity",
				state: "live",
				fetchedAt: now,
				windows: [
					{ id: "5h", label: "5h", remainingPercent: 85, severity: "ok" },
					{ id: "weekly", label: "weekly", remainingPercent: 89, severity: "ok" },
				],
				modelBuckets: [
					{ modelId: "gemini-5h", label: "Gemini Models (5h)", tier: "5h", remainingPercent: 85, severity: "ok" },
					{ modelId: "3p-5h", label: "Claude and GPT models (5h)", tier: "5h", remainingPercent: 100, severity: "ok" },
				],
			},
			{
				providerId: "opencode-go",
				label: "OpenCode Go",
				state: "live",
				fetchedAt: now,
				windows: [{ id: "5h", label: "5h", remainingPercent: 100, severity: "ok" }],
			},
			{
				providerId: "codex",
				label: "Codex",
				state: "live",
				fetchedAt: now,
				windows: [{ id: "5h", label: "5h", remainingPercent: 20, severity: "warning" }],
			},
		];

		// Quota bar uses the exact same block fill style as Context (█/░) with zero forced RGB bg
		const bar = renderQuotaFillBar(50, 8, "ok");
		assert.equal(stripAnsi(bar), "████░░░░");
		assert.equal(FORCED_BG_RE.test(bar), false);

		const ctxSection = renderContextQuotaSection(snapshots, 80, { now });
		assert.ok(ctxSection.some((l) => stripAnsi(l).includes("█")), "[4] Context quota section should use █/░ fill bars");

		// Harness/provider resolution routes each active session to its matching 5h bar
		assert.equal(resolveQuotaProviderId("antigravity", "claude-opus-5-5-high"), "antigravity");
		assert.equal(resolveQuotaProviderId("opencode-go", "glm-5"), "opencode-go");
		assert.equal(resolveQuotaProviderId("anthropic", "claude-sonnet-4-5"), "claude");
		assert.equal(resolveQuotaProviderId("openai-codex", "gpt-5-codex"), "codex");

		// Antigravity Gemini vs Antigravity Claude/GPT picks the exact group's 5h bucket!
		const agyGemini = formatActiveFiveHourQuotaBar(snapshots, { provider: "antigravity", modelId: "gemini-4-neon", barWidth: 8 });
		assert.equal(stripAnsi(agyGemini), "AGY 5h ███████░ 85%");
		assert.equal(FORCED_BG_RE.test(agyGemini), false);

		const agyClaude = formatActiveFiveHourQuotaBar(snapshots, { provider: "antigravity", modelId: "claude-opus-5-5-high", barWidth: 8 });
		assert.equal(stripAnsi(agyClaude), "AGY 5h ████████ 100%");

		const ocGo = formatActiveFiveHourQuotaBar(snapshots, { provider: "opencode-go", modelId: "glm-5", barWidth: 8 });
		assert.equal(stripAnsi(ocGo), "Go 5h ████████ 100%");

		const claudeDirect = formatActiveFiveHourQuotaBar(snapshots, { provider: "anthropic", modelId: "claude-sonnet-4-5", barWidth: 8 });
		assert.equal(stripAnsi(claudeDirect), "Claude 5h █████░░░ 60%");

		const codexDirect = formatActiveFiveHourQuotaBar(snapshots, { provider: "openai-codex", modelId: "gpt-5-codex", barWidth: 8 });
		assert.equal(stripAnsi(codexDirect), "Codex 5h ██░░░░░░ 20%");

		// Unmatched provider returns empty rather than mislabeling another provider as active
		assert.equal(pickActiveFiveHourQuota(snapshots, { provider: "ollama", modelId: "llama3" }), null);
	});

	it("formatActiveFiveHourQuotaBar displays hours/minutes left beside 5h for all providers and supports showReset: false", () => {
		const now = Date.UTC(2026, 11, 29, 16, 0, 0);
		const snapshots: ProviderQuotaSnapshot[] = [
			{
				providerId: "antigravity",
				label: "Antigravity",
				state: "live",
				fetchedAt: now,
				windows: [
					{ id: "5h", label: "5h", remainingPercent: 85, resetsAt: now + (4 * 60 + 23) * 60_000, severity: "ok" },
				],
				modelBuckets: [
					{ modelId: "gemini-5h", label: "Gemini Models (5h)", tier: "5h", remainingPercent: 85, resetsAt: now + (4 * 60 + 23) * 60_000, severity: "ok" },
					{ modelId: "3p-5h", label: "Claude and GPT models (5h)", tier: "5h", remainingPercent: 100, severity: "ok" },
				],
			},
			{
				providerId: "claude",
				label: "Claude",
				state: "live",
				fetchedAt: now,
				windows: [
					{ id: "5h", label: "5h", remainingPercent: 60, resetsAt: now + (3 * 60 + 15) * 60_000, severity: "ok" },
				],
			},
			{
				providerId: "codex",
				label: "Codex",
				state: "live",
				fetchedAt: now,
				windows: [
					{ id: "5h", label: "5h", remainingPercent: 20, resetsAt: now + 2 * 60 * 60_000, severity: "warning" },
				],
			},
			{
				providerId: "opencode-go",
				label: "OpenCode Go",
				state: "live",
				fetchedAt: now,
				windows: [
					{ id: "5h", label: "5h", remainingPercent: 90, resetsAt: now + 45 * 60_000, severity: "ok" },
				],
			},
		];

		assert.equal(
			stripAnsi(formatActiveFiveHourQuotaBar(snapshots, { provider: "antigravity", modelId: "gemini-4-neon", barWidth: 8, now })),
			"AGY 5h (4h 23m) ███████░ 85%",
		);
		// Bucket without resetsAt (100% unused) omits empty parens cleanly
		assert.equal(
			stripAnsi(formatActiveFiveHourQuotaBar(snapshots, { provider: "antigravity", modelId: "claude-opus-5-5-high", barWidth: 8, now })),
			"AGY 5h ████████ 100%",
		);
		assert.equal(
			stripAnsi(formatActiveFiveHourQuotaBar(snapshots, { provider: "anthropic", modelId: "claude-sonnet-4-5", barWidth: 8, now })),
			"Claude 5h (3h 15m) █████░░░ 60%",
		);
		assert.equal(
			stripAnsi(formatActiveFiveHourQuotaBar(snapshots, { provider: "openai-codex", modelId: "gpt-5-codex", barWidth: 8, now })),
			"Codex 5h (2h) ██░░░░░░ 20%",
		);
		assert.equal(
			stripAnsi(formatActiveFiveHourQuotaBar(snapshots, { provider: "opencode-go", modelId: "glm-5", barWidth: 8, now })),
			"Go 5h (45m) ███████░ 90%",
		);
		// showReset: false produces compact bar without countdown
		assert.equal(
			stripAnsi(formatActiveFiveHourQuotaBar(snapshots, { provider: "anthropic", modelId: "claude-sonnet-4-5", barWidth: 8, showReset: false, now })),
			"Claude 5h █████░░░ 60%",
		);
	});
});
