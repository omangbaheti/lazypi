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
	QuotaModalController,
	formatActiveFiveHourQuotaBar,
	renderContextQuotaSection,
	renderQuotaFillBar,
} from "../extensions/lazypi/quota-view.ts";
import { assertViewportBounds, stripAnsi, waitFor } from "./test-helpers.ts";

const FORCED_BG_RE = /\x1b\[[0-9;]*48[;:](?:2|5)[;:]/;
const NOW = 1_700_000_000_000;
const makeReadFile = (files: Record<string, string>) => async (path: string): Promise<string> => {
	if (path in files) return files[path]!;
	throw Object.assign(new Error(`ENOENT: ${path}`), { code: "ENOENT" });
};
const assertNoForcedBg = (lines: readonly string[] | string) => {
	for (const l of typeof lines === "string" ? [lines] : lines) assert.equal(FORCED_BG_RE.test(l), false, l);
};
const sampleSnapshots: ProviderQuotaSnapshot[] = [
	{
		providerId: "claude", label: "Claude", state: "live", fetchedAt: NOW - 30_000,
		windows: [
			{ id: "5h", label: "5h", remainingPercent: 18, resetsAt: NOW + 90 * 60_000, severity: "warning" },
			{ id: "weekly", label: "weekly", remainingPercent: 64, resetsAt: NOW + 72 * 3_600_000, severity: "ok" },
		],
		modelBuckets: [
			{ modelId: "claude-sonnet", label: "Sonnet", tier: "sonnet", remainingPercent: 70, severity: "ok" },
			{ modelId: "claude-opus", label: "Opus", tier: "opus", remainingPercent: 8, severity: "critical" },
		],
	},
	{
		providerId: "antigravity", label: "Antigravity", state: "live", fetchedAt: NOW - 10_000,
		windows: [{ id: "session", label: "session", remainingPercent: 82, resetsAt: NOW + 45 * 60_000, severity: "ok" }],
		modelBuckets: [{ modelId: "gemini-neon", label: "Gemini Neon", tier: "pro", remainingPercent: 82, severity: "ok" }],
	},
	{ providerId: "codex", label: "Codex", state: "unauthenticated", fetchedAt: NOW - 5_000, windows: [] },
];

afterEach(() => { clearObservedRateLimits(); });

describe("QuotaTracker core helpers", () => {
	it("classifies severity, formats countdowns/warnings/indicators, and parses 0s reset", () => {
		for (const [val, expected, cfg] of [
			[null, "unknown"], [undefined, "unknown"], [0, "exhausted"], [-5, "exhausted"],
			[10, "critical"], [10.1, "warning"], [25, "warning"], [26, "ok"], [100, "ok"],
			[18, "critical", { warningPercent: 30, criticalPercent: 20 }],
			[28, "warning", { warningPercent: 30, criticalPercent: 20 }],
			[35, "ok", { warningPercent: 30, criticalPercent: 20 }],
		] as const) assert.equal(classifyQuotaSeverity(val, cfg), expected);

		for (const [ts, expected] of [
			[undefined, ""], [NOW - 1000, "now"], [NOW, "now"],
			[NOW + 45 * 60_000, "45m"], [NOW + (2 * 60 + 14) * 60_000, "2h 14m"], [NOW + (3 * 24 + 2) * 3_600_000, "3d 2h"],
		] as const) assert.equal(formatResetCountdown(ts, NOW), expected);
		assert.equal(parseResetTimestamp("0s", NOW), NOW);

		const snaps: ProviderQuotaSnapshot[] = [
			{
				providerId: "claude", label: "Claude", state: "live", fetchedAt: NOW,
				windows: [
					{ id: "5h", label: "5h", remainingPercent: 8, resetsAt: NOW + 72 * 60_000, severity: "critical" },
					{ id: "weekly", label: "weekly", remainingPercent: 22, resetsAt: NOW + 50 * 3_600_000, severity: "warning" },
				],
			},
			{ providerId: "codex", label: "Codex", state: "live", fetchedAt: NOW, windows: [{ id: "5h", label: "5h", remainingPercent: 0, resetsAt: NOW + 30 * 60_000, severity: "exhausted" }] },
			{ providerId: "other", label: "Other", state: "unauthenticated", fetchedAt: NOW, windows: [] },
		];
		const warnings = getQuotaWarnings(snaps, undefined, NOW);
		assert.equal(warnings.length, 3);
		assert.equal(warnings[0]!.severity, "exhausted");
		assert.match(warnings[0]!.message, /Codex 5h quota exhausted/);
		assert.equal(warnings[1]!.severity, "critical");
		assert.match(warnings[1]!.message, /Claude 5h quota critical \(8% left, resets in 1h 12m\)/);
		assert.equal(warnings[2]!.severity, "warning");
		assert.match(warnings[2]!.message, /Claude weekly quota warning/);

		const indicatorSnaps: ProviderQuotaSnapshot[] = [
			{ providerId: "claude", label: "Claude", state: "live", fetchedAt: NOW, windows: [{ id: "5h", label: "5h", remainingPercent: 18, severity: "warning" }, { id: "weekly", label: "weekly", remainingPercent: 70, severity: "ok" }] },
			{ providerId: "codex", label: "Codex", state: "live", fetchedAt: NOW, windows: [{ id: "5h", label: "5h", remainingPercent: 5, severity: "critical" }] },
		];
		const full = formatCompactQuotaIndicator(indicatorSnaps, 80);
		assert.match(full, /Claude 5h:18%~/);
		assert.match(full, /Codex 5h:5%!/);
		const truncated = formatCompactQuotaIndicator(indicatorSnaps, 16);
		assert.ok(truncated.length <= 16 && truncated.endsWith("…"));
		assert.match(formatCompactQuotaIndicator([{ providerId: "antigravity", label: "Antigravity", state: "live", fetchedAt: NOW, windows: [{ id: "models", label: "models", remainingPercent: 85, severity: "ok" }] }], 60), /^AGY models:85%$/);
	});
});

describe("Provider adapters", () => {
	it("Claude adapter parses OAuth, headers, utilization edge cases, PI_CODING_AGENT_DIR, unauth/unsupported/timeout", async () => {
		const live = await createClaudeQuotaAdapter({
			homeDir: "/fakehome", nowFn: () => NOW, env: {},
			readFileFn: makeReadFile({ "/fakehome/.claude/.credentials.json": JSON.stringify({ claudeAiOauth: { accessToken: "sk-ant-oat-test" } }) }),
			fetchFn: async () => ({
				ok: true, status: 200,
				json: async () => ({
					five_hour: { utilization: 35, resets_at: new Date(NOW + 90 * 60_000).toISOString() },
					seven_day: { utilization: 82, resets_at: new Date(NOW + 48 * 3_600_000).toISOString() },
					seven_day_sonnet: { utilization: 40, resets_at: new Date(NOW + 48 * 3_600_000).toISOString() },
					seven_day_opus: { utilization: 92, resets_at: new Date(NOW + 48 * 3_600_000).toISOString() },
				}),
			}),
		}).fetchQuota();
		assert.deepEqual([live.state, live.windows.length, live.windows[0]!.id, live.windows[0]!.remainingPercent, live.windows[0]!.severity], ["live", 2, "5h", 65, "ok"]);
		assert.deepEqual([live.windows[1]!.id, live.windows[1]!.remainingPercent, live.windows[1]!.severity], ["weekly", 18, "warning"]);
		assert.deepEqual([live.modelBuckets?.length, live.modelBuckets?.[1]!.remainingPercent, live.modelBuckets?.[1]!.severity], [2, 8, "critical"]);

		const headerWins = parseRateLimitHeaders({
			"anthropic-ratelimit-requests-remaining": "15", "anthropic-ratelimit-requests-limit": "100",
			"anthropic-ratelimit-requests-reset": "2023-11-14T22:30:00Z", "anthropic-ratelimit-unified-5h-utilization": "0.95",
		}, NOW);
		assert.ok(headerWins.some((w) => w.id === "5h" && w.remainingPercent === 5 && w.severity === "critical"));
		assert.ok(headerWins.some((w) => w.id === "anthropic-requests" && w.remainingPercent === 15));

		assert.equal((await createClaudeQuotaAdapter({ homeDir: "/empty", nowFn: () => NOW, env: {}, readFileFn: makeReadFile({}) }).fetchQuota()).state, "unauthenticated");
		assert.equal((await createClaudeQuotaAdapter({ homeDir: "/empty", nowFn: () => NOW, env: { ANTHROPIC_API_KEY: "sk-ant-api-key" }, readFileFn: makeReadFile({}) }).fetchQuota()).state, "unsupported");

		const errSnap = await createClaudeQuotaAdapter({
			homeDir: "/fakehome", nowFn: () => NOW, env: { CLAUDE_CODE_OAUTH_TOKEN: "tok" }, readFileFn: makeReadFile({}), timeoutMs: 50,
			fetchFn: async (_url, init) => new Promise((_r, rej) => { init?.signal?.addEventListener("abort", () => rej(Object.assign(new Error("Aborted"), { name: "AbortError" }))); }),
		}).fetchQuota();
		assert.equal(errSnap.state, "error");
		assert.match(errSnap.error ?? "", /timed out/i);

		const edgeSnap = await createClaudeQuotaAdapter({
			homeDir: "/fake/home", env: {}, nowFn: () => NOW,
			readFileFn: makeReadFile({ "/fake/home/.claude/.credentials.json": JSON.stringify({ claudeAiOauth: { accessToken: "tok" } }) }),
			fetchFn: async () => ({ ok: true, status: 200, headers: new Headers(), json: async () => ({ five_hour: { utilization: 1 }, seven_day: { utilization: Number.NaN } }) }),
		}).fetchQuota();
		assert.deepEqual([edgeSnap.state, edgeSnap.windows.length, edgeSnap.windows[0]?.id, edgeSnap.windows[0]?.remainingPercent, edgeSnap.windows[0]?.severity], ["live", 1, "5h", 99, "ok"]);

		const readPaths: string[] = [];
		const customSnap = await createClaudeQuotaAdapter({
			homeDir: "/fake/home", env: { PI_CODING_AGENT_DIR: "/custom/agent-dir" }, nowFn: () => NOW,
			readFileFn: async (p) => { readPaths.push(p); if (p === "/custom/agent-dir/auth.json") return JSON.stringify({ anthropic: { type: "oauth", access: "tok" } }); throw new Error("ENOENT"); },
			fetchFn: async () => ({ ok: true, status: 200, headers: new Headers(), json: async () => ({ five_hour: { utilization: 10 } }) }),
		}).fetchQuota();
		assert.equal(customSnap.state, "live");
		assert.ok(readPaths.includes("/custom/agent-dir/auth.json"));
	});

	it("Antigravity, Codex, OpenCode Go, and Generic header adapters parse payloads and degrade cleanly", async () => {
		const agyLocal = await createAntigravityQuotaAdapter({
			homeDir: "/fakehome", nowFn: () => NOW, env: {},
			readFileFn: makeReadFile({ "/fakehome/.antigravity/quota.json": JSON.stringify({ models: [
				{ modelId: "gemini-neon", label: "Gemini Neon", tier: "pro", remainingFraction: 0.72, resetTime: NOW + 3_600_000 },
				{ modelId: "claude-opus", label: "Claude Opus", tier: "ultra", remainingPercent: 9, resetsAt: NOW + 7_200_000 },
				{ modelId: "gemini-flash", label: "Flash", tier: "fast", remainingFraction: 0.95, resetTime: NOW + 1_800_000 },
			] }) }),
		}).fetchQuota();
		assert.deepEqual([agyLocal.state, agyLocal.modelBuckets?.length, agyLocal.windows.length, agyLocal.windows[0]!.remainingPercent, agyLocal.windows[0]!.severity], ["live", 3, 1, 9, "critical"]);
		assert.equal((await createAntigravityQuotaAdapter({ homeDir: "/empty", nowFn: () => NOW, env: {}, readFileFn: makeReadFile({}) }).fetchQuota()).state, "unauthenticated");
		assert.equal((await createAntigravityQuotaAdapter({ homeDir: "/fakehome", nowFn: () => NOW, env: { ANTIGRAVITY_TOKEN: "tok" }, readFileFn: makeReadFile({}) }).fetchQuota()).state, "unsupported");

		const agyNan = await createAntigravityQuotaAdapter({
			homeDir: "/fake/home", env: {}, nowFn: () => NOW,
			readFileFn: makeReadFile({ "/fake/home/.antigravity/quota.json": JSON.stringify({ models: [{ modelId: "m-missing", quotaInfo: {} }, { modelId: "m-nan", remainingFraction: Number.NaN }] }) }),
		}).fetchQuota();
		assert.deepEqual(agyNan.modelBuckets?.map((b) => [b.remainingPercent, b.severity]), [[null, "unknown"], [null, "unknown"]]);

		const cliPayload = {
			conversation_id: "", status: "SUCCESS",
			command: { name: "usage", data: { groups: [
				{ name: "Gemini Models", buckets: [
					{ id: "gemini-weekly", name: "Weekly Limit Remaining", window: "weekly", remaining_fraction: 0.885, reset_time: "2027-01-01T08:40:43Z" },
					{ id: "gemini-5h", name: "Five Hour Limit Remaining", window: "5h", remaining_fraction: 0.855, reset_time: "2026-12-29T20:32:38Z" },
				] },
				{ name: "Claude and GPT models", buckets: [
					{ id: "3p-weekly", name: "Weekly Limit Remaining", window: "weekly", remaining_fraction: 1 },
					{ id: "3p-5h", name: "Five Hour Limit Remaining", window: "5h", remaining_fraction: 1 },
				] },
			] } },
		};
		let calledBin = "";
		let calledArgs: readonly string[] = [];
		const cliSnap = await createAntigravityQuotaAdapter({
			homeDir: "/empty", nowFn: () => NOW, env: {}, readFileFn: makeReadFile({}),
			execFileFn: async (file, args) => { calledBin = file; calledArgs = args; return { stdout: JSON.stringify(cliPayload) }; },
		}).fetchQuota();
		assert.deepEqual([calledBin, calledArgs, cliSnap.state, cliSnap.source, cliSnap.windows.length, cliSnap.windows[0]!.id, cliSnap.windows[0]!.remainingPercent, cliSnap.windows[0]!.resetsAt, cliSnap.windows[1]!.id, cliSnap.windows[1]!.remainingPercent, cliSnap.modelBuckets?.length], ["agy", ["usage", "--json"], "live", "agy usage --json", 2, "5h", 85.5, Date.parse("2026-12-29T20:32:38Z"), "weekly", 88.5, 4]);
		assert.equal(formatCompactQuotaIndicator([cliSnap], 40), "AGY 5h:86%");

		for (const [throwErr, expectedState, errRe] of [
			[Object.assign(new Error("spawn agy ENOENT"), { code: "ENOENT" }), "unauthenticated", undefined],
			[Object.assign(new Error("Command failed"), { stderr: "Error: not logged in, run agy login" }), "unauthenticated", undefined],
			[Object.assign(new Error("The operation was aborted"), { name: "AbortError" }), "error", /timed out/i],
		] as const) {
			const s = await createAntigravityQuotaAdapter({ homeDir: "/empty", nowFn: () => NOW, env: {}, readFileFn: makeReadFile({}), execFileFn: async () => { throw throwErr; } }).fetchQuota();
			assert.equal(s.state, expectedState);
			if (errRe) assert.match(s.error ?? "", errRe);
		}

		const codexFiles = { "/fakehome/.codex/auth.json": JSON.stringify({ tokens: { access_token: "oauth-token", account_id: "acct-1" } }) };
		const codexLive = await createCodexQuotaAdapter({
			homeDir: "/fakehome", nowFn: () => NOW, env: {}, readFileFn: makeReadFile(codexFiles),
			fetchFn: async () => ({ ok: true, status: 200, json: async () => ({ rate_limit: { primary_window: { used_percent: 25, reset_after_seconds: 3600 }, secondary_window: { used_percent: 80, reset_at: Math.floor((NOW + 86_400_000) / 1000) } } }) }),
		}).fetchQuota();
		assert.deepEqual([codexLive.state, codexLive.windows.length, codexLive.windows[0]!.label, codexLive.windows[0]!.remainingPercent, codexLive.windows[1]!.label, codexLive.windows[1]!.remainingPercent, codexLive.windows[1]!.severity], ["live", 2, "5h", 75, "weekly", 20, "warning"]);
		const codexErr = await createCodexQuotaAdapter({ homeDir: "/fakehome", nowFn: () => NOW, env: {}, readFileFn: makeReadFile(codexFiles), fetchFn: async () => { throw new Error("ECONNRESET"); } }).fetchQuota();
		assert.equal(codexErr.state, "error");
		assert.match(codexErr.error ?? "", /ECONNRESET/);

		let authHeader = "";
		const goLive = await createOpenCodeGoQuotaAdapter({
			homeDir: "/fakehome", nowFn: () => NOW, env: {},
			readFileFn: makeReadFile({ "/fakehome/.pi/agent/auth.json": JSON.stringify({ "opencode-go": { type: "api_key", key: "oc-secret-key" } }) }),
			fetchFn: async (url, init) => {
				assert.equal(url, "https://opencode.ai/zen/go/v1/usage");
				authHeader = init?.headers?.Authorization ?? "";
				return { ok: true, status: 200, json: async () => ({ usage: { rolling: { status: "ok", percent: 28, resetsAt: "2026-12-29T22:40:35.140Z" }, weekly: { status: "ok", percent: 15, resetsAt: "2027-01-04T00:00:00.000Z" }, monthly: { status: "ok", percent: 12, resetsAt: "2027-01-02T14:39:55.000Z" } } }) };
			},
		}).fetchQuota();
		assert.deepEqual([authHeader, goLive.state, goLive.providerId, goLive.windows.map((w) => [w.id, w.remainingPercent])], ["Bearer oc-secret-key", "live", "opencode-go", [["5h", 72], ["weekly", 85], ["monthly", 88]]]);
		assert.equal(formatCompactQuotaIndicator([goLive], 40), "Go 5h:72%");
		assert.equal((await createOpenCodeGoQuotaAdapter({ homeDir: "/empty", nowFn: () => NOW, env: {}, readFileFn: makeReadFile({}) }).fetchQuota()).state, "unauthenticated");

		const gen = createGenericHeaderQuotaAdapter("openrouter", "OpenRouter", { nowFn: () => NOW });
		assert.equal((await gen.fetchQuota()).state, "unsupported");
		const rec = recordObservedRateLimit("openrouter", { "x-ratelimit-remaining-requests": "12", "x-ratelimit-limit-requests": "100", "x-ratelimit-reset-requests": "30m" }, { label: "OpenRouter", now: NOW })!;
		assert.deepEqual([rec.state, rec.windows[0]!.remainingPercent, rec.windows[0]!.severity], ["live", 12, "warning"]);
		const fetched = await gen.fetchQuota();
		assert.deepEqual([fetched.state, fetched.windows[0]!.remainingPercent], ["live", 12]);
	});
});

describe("QuotaTracker polling, backoff, cache, abort & isolation", () => {
	it("deduplicates concurrent refreshes, backs off, aborts on stopPolling, and isolates instances", async () => {
		let clock = NOW;
		let calls = 0;
		let shouldFail = false;
		let releaseFetch: (() => void) | undefined;
		const adapter: QuotaProviderAdapter = {
			id: "mock", label: "Mock",
			async fetchQuota() {
				calls += 1;
				await new Promise<void>((r) => { releaseFetch = r; });
				if (shouldFail) return { providerId: "mock", label: "Mock", state: "error", windows: [], fetchedAt: clock, error: "boom" };
				return { providerId: "mock", label: "Mock", state: "live", windows: [{ id: "5h", label: "5h", remainingPercent: 60, severity: "ok" }], fetchedAt: clock };
			},
		};
		const tracker = new QuotaTracker({ adapters: [adapter], baseBackoffMs: 5000, nowFn: () => clock });
		let updates = 0;
		const unsub = tracker.onUpdate(() => { updates += 1; });

		const p1 = tracker.refreshProvider("mock");
		const p2 = tracker.refreshProvider("mock");
		await waitFor(() => calls === 1 && releaseFetch !== undefined);
		releaseFetch!();
		const [r1, r2] = await Promise.all([p1, p2]);
		assert.deepEqual([calls, r1.state, r2.state, updates], [1, "live", "live", 1]);

		shouldFail = true;
		const stalePromise = tracker.refreshProvider("mock");
		await waitFor(() => calls === 2);
		releaseFetch!();
		const stale = await stalePromise;
		assert.deepEqual([calls, stale.state, stale.windows[0]!.remainingPercent, tracker.getBackoffInfo("mock").consecutiveFailures], [2, "cached", 60, 1]);
		assert.equal((await tracker.refreshProvider("mock")).state, "cached");
		assert.equal(calls, 2);

		clock += 6000;
		shouldFail = false;
		const recPromise = tracker.refreshProvider("mock");
		await waitFor(() => calls === 3);
		releaseFetch!();
		const recovered = await recPromise;
		assert.deepEqual([calls, recovered.state, tracker.getBackoffInfo("mock").consecutiveFailures], [3, "live", 0]);
		tracker.startPolling(500);
		assert.equal(tracker.isPolling(), true);
		tracker.stopPolling();
		assert.equal(tracker.isPolling(), false);
		unsub();

		let aborted = false;
		let emitted = 0;
		let started = false;
		const slow = new QuotaTracker({
			adapters: [{
				id: "slow", label: "Slow",
				fetchQuota: (signal) => new Promise((_r, rej) => {
					started = true;
					signal?.addEventListener("abort", () => { aborted = true; rej(Object.assign(new Error("Aborted"), { name: "AbortError" })); });
				}),
			}],
			nowFn: () => NOW,
		});
		slow.onUpdate(() => { emitted += 1; });
		slow.startPolling(60_000);
		await waitFor(() => started);
		slow.stopPolling();
		await waitFor(() => aborted);
		assert.deepEqual([emitted, slow.getSnapshot("slow")], [0, undefined]);

		const t1 = new QuotaTracker({ adapters: [] });
		const t2 = new QuotaTracker({ adapters: [] });
		t1.recordObservedRateLimit("custom", { "x-ratelimit-remaining-requests": "50", "x-ratelimit-limit-requests": "100" });
		assert.ok(t1.getSnapshot("custom"));
		assert.equal(t2.getSnapshot("custom"), undefined);
	});
});

describe("Quota views & regression fixes", () => {
	it("renders Context section & modal with bounds, hitRegions, scrolling, Kitty keys, and CSI sanitization", () => {
		for (const width of [42, 80, 10]) {
			const lines = renderContextQuotaSection(sampleSnapshots, width, { now: NOW });
			assert.ok(lines.length >= (width === 10 ? 1 : 4));
			assertViewportBounds(lines, width, undefined, `ctx ${width}`);
			assertNoForcedBg(lines);
			if (width >= 42) {
				const plain = stripAnsi(lines.join("\n"));
				for (const re of [/Provider Quota/, /Claude/, /18%/, /unauthenticated/]) assert.match(plain, re);
			}
		}

		let refreshed = 0;
		let closed = 0;
		const modal = new QuotaModalController({ snapshots: sampleSnapshots, onRefresh: () => { refreshed += 1; }, onClose: () => { closed += 1; }, nowFn: () => NOW });
		for (const [w, h] of [[50, 18], [120, 24], [16, 6]] as const) {
			const lines = modal.render(w, h);
			assertViewportBounds(lines, w, h, `modal ${w}x${h}`);
			if (w >= 50) { assert.equal(lines.length, h); assertNoForcedBg(lines); }
		}
		assert.equal(modal.isExpanded("claude"), false);
		modal.handleKey("Enter");
		assert.equal(modal.isExpanded("claude"), true);
		const expandedPlain = stripAnsi(modal.render(100, 24).join("\n"));
		assert.ok(/Sonnet/.test(expandedPlain) && /Opus/.test(expandedPlain));
		modal.handleKey("j");
		assert.equal(modal.getSelectedIndex(), 1);
		modal.handleKey("k");
		assert.equal(modal.getSelectedIndex(), 0);
		assert.equal(modal.getVisibleSnapshots().length, 3);
		modal.handleKey("u");
		assert.deepEqual([modal.isShowingUnsupported(), modal.getVisibleSnapshots().length], [false, 2]);
		modal.handleKey("r");
		assert.equal(refreshed, 1);
		modal.render(100, 24);
		const agyRegion = modal.getHitRegions().find((r) => r.action.type === "toggle_buckets" && r.action.providerId === "antigravity")!;
		assert.equal(modal.handleClick(agyRegion.x + 1, agyRegion.y), true);
		assert.equal(modal.isExpanded("antigravity"), true);
		modal.handleKey("q");
		assert.deepEqual([modal.isClosed(), closed], [true, 1]);

		const mal = "\x1b[2J\x1b[H\x1b[48;2;255;0;0mEvil";
		const malSnaps: ProviderQuotaSnapshot[] = [
			{ providerId: "evil", label: mal, state: "live", fetchedAt: NOW, windows: [{ id: "5h", label: `5h${mal}`, remainingPercent: 8, severity: "critical" }], modelBuckets: [{ modelId: `mod-${mal}`, label: `Model${mal}`, tier: `tier${mal}`, remainingPercent: 12, severity: "warning" }] },
			{ providerId: "errp", label: "Err", state: "error", error: `boom ${mal}`, fetchedAt: NOW, windows: [] },
		];
		const malModal = new QuotaModalController({ snapshots: malSnaps, nowFn: () => NOW });
		malModal.handleKey("Enter");
		for (const out of [formatCompactQuotaIndicator(malSnaps, 80), ...renderContextQuotaSection(malSnaps, 60, { now: NOW }), ...malModal.render(80, 20)]) {
			assert.equal(out.includes("\x1b[2J") || out.includes("\x1b[H"), false);
			assertNoForcedBg(out);
		}

		const footerSnaps: ProviderQuotaSnapshot[] = [
			{ providerId: "claude", label: "Claude", state: "live", fetchedAt: NOW, windows: [{ id: "5h", label: "5h", remainingPercent: 80, severity: "ok" }] },
			{ providerId: "other", label: "Other", state: "unsupported", fetchedAt: NOW, windows: [] },
		];
		const fModal = new QuotaModalController({ snapshots: footerSnaps, nowFn: () => NOW });
		const fLines = fModal.render(100, 12, { xOffset: 4, yOffset: 2 });
		const bottomPlain = stripAnsi(fLines.at(-1)!);
		for (const [type, label] of [["refresh", "r refresh"], ["toggle_unsupported", "u hide unsupported"], ["close", "q close"]] as const) {
			const r = fModal.getHitRegions().find((h) => h.action.type === type)!;
			assert.equal(r.y, 13);
			assert.equal(bottomPlain.slice(r.x - 4, r.x - 4 + r.width), label);
		}
		const toggleR = fModal.getHitRegions().find((h) => h.action.type === "toggle_unsupported")!;
		assert.equal(fModal.handleClick(toggleR.x + 1, toggleR.y), true);
		assert.equal(fModal.isShowingUnsupported(), false);

		const scrollSnaps: ProviderQuotaSnapshot[] = Array.from({ length: 6 }, (_, i) => ({
			providerId: `p-${i}`, label: `Provider ${i}`, state: "live", fetchedAt: NOW, windows: [{ id: "5h", label: "5h", remainingPercent: 90 - i * 10, severity: "ok" }],
		}));
		const sModal = new QuotaModalController({ snapshots: scrollSnaps, nowFn: () => NOW });
		sModal.render(80, 8);
		assert.equal(sModal.getScrollOffset(), 0);
		for (let i = 0; i < 5; i++) sModal.handleKey("j");
		const scrolled = sModal.render(80, 8);
		assert.ok(sModal.getSelectedIndex() === 5 && sModal.getScrollOffset() > 0 && /Provider 5/.test(stripAnsi(scrolled.join("\n"))));
		const p5 = sModal.getHitRegions().find((r) => r.action.type === "select_provider" && r.action.providerId === "p-5")!;
		assert.ok(p5.y >= 1 && p5.y <= 6 && /Provider 5/.test(stripAnsi(scrolled[p5.y]!)));

		let kRef = 0;
		const kModal = new QuotaModalController({ snapshots: scrollSnaps.slice(0, 2), onRefresh: () => { kRef += 1; }, nowFn: () => NOW });
		for (const [key, idx, ref, closedState] of [["\x1b[106u", 1, 0, false], ["\x1b[106;1:3u", 1, 0, false], ["\x1b[107u", 0, 0, false], ["\x1b[114u", 0, 1, false], ["z", 0, 1, false], ["\x1b[27u", 0, 1, true]] as const) {
			assert.equal(kModal.handleKey(key), true);
			assert.deepEqual([kModal.getSelectedIndex(), kRef, kModal.isClosed()], [idx, ref, closedState]);
		}
	});

	it("renders fill bars, resolves providers, and formats active 5h quota bar with reset countdowns", () => {
		const now = Date.UTC(2026, 11, 29, 16, 0, 0);
		const snapshots: ProviderQuotaSnapshot[] = [
			{
				providerId: "antigravity", label: "Antigravity", state: "live", fetchedAt: now,
				windows: [{ id: "5h", label: "5h", remainingPercent: 85, resetsAt: now + (4 * 60 + 23) * 60_000, severity: "ok" }, { id: "weekly", label: "weekly", remainingPercent: 89, severity: "ok" }],
				modelBuckets: [
					{ modelId: "gemini-5h", label: "Gemini Models (5h)", tier: "5h", remainingPercent: 85, resetsAt: now + (4 * 60 + 23) * 60_000, severity: "ok" },
					{ modelId: "3p-5h", label: "Claude and GPT models (5h)", tier: "5h", remainingPercent: 100, severity: "ok" },
				],
			},
			{ providerId: "claude", label: "Claude", state: "live", fetchedAt: now, windows: [{ id: "5h", label: "5h", remainingPercent: 60, resetsAt: now + (3 * 60 + 15) * 60_000, severity: "ok" }, { id: "weekly", label: "weekly", remainingPercent: 80, severity: "ok" }] },
			{ providerId: "codex", label: "Codex", state: "live", fetchedAt: now, windows: [{ id: "5h", label: "5h", remainingPercent: 20, resetsAt: now + 2 * 60 * 60_000, severity: "warning" }] },
			{ providerId: "opencode-go", label: "OpenCode Go", state: "live", fetchedAt: now, windows: [{ id: "5h", label: "5h", remainingPercent: 90, resetsAt: now + 45 * 60_000, severity: "ok" }] },
		];

		const bar = renderQuotaFillBar(50, 8, "ok");
		assert.equal(stripAnsi(bar), "████░░░░");
		assertNoForcedBg(bar);
		assert.ok(renderContextQuotaSection(snapshots, 80, { now }).some((l) => stripAnsi(l).includes("█")));
		for (const [prov, model, expected] of [
			["antigravity", "claude-opus-5-5-high", "antigravity"], ["opencode-go", "glm-5", "opencode-go"],
			["anthropic", "claude-sonnet-4-5", "claude"], ["openai-codex", "gpt-5-codex", "codex"],
		] as const) assert.equal(resolveQuotaProviderId(prov, model), expected);

		for (const [opts, expected] of [
			[{ provider: "antigravity", modelId: "gemini-4-neon", barWidth: 8, now }, "AGY 5h (4h 23m) ███████░ 85%"],
			[{ provider: "antigravity", modelId: "claude-opus-5-5-high", barWidth: 8, now }, "AGY 5h ████████ 100%"],
			[{ provider: "anthropic", modelId: "claude-sonnet-4-5", barWidth: 8, now }, "Claude 5h (3h 15m) █████░░░ 60%"],
			[{ provider: "openai-codex", modelId: "gpt-5-codex", barWidth: 8, now }, "Codex 5h (2h) ██░░░░░░ 20%"],
			[{ provider: "opencode-go", modelId: "glm-5", barWidth: 8, now }, "Go 5h (45m) ███████░ 90%"],
			[{ provider: "anthropic", modelId: "claude-sonnet-4-5", barWidth: 8, showReset: false, now }, "Claude 5h █████░░░ 60%"],
			[{ provider: "antigravity", modelId: "gemini-4-neon", barWidth: 8, showReset: false, now }, "AGY 5h ███████░ 85%"],
			[{ provider: "opencode-go", modelId: "glm-5", barWidth: 8, showReset: false, now }, "Go 5h ███████░ 90%"],
			[{ provider: "openai-codex", modelId: "gpt-5-codex", barWidth: 8, showReset: false, now }, "Codex 5h ██░░░░░░ 20%"],
		] as const) {
			const rendered = formatActiveFiveHourQuotaBar(snapshots, opts);
			assert.equal(stripAnsi(rendered), expected);
			assertNoForcedBg(rendered);
		}
		assert.equal(pickActiveFiveHourQuota(snapshots, { provider: "ollama", modelId: "llama3" }), null);
	});
});
