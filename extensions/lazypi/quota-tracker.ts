import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import { sanitizeTerminalLine, stripForcedBg } from "./ansi.ts";
import { resolveAgentDir } from "./persistence.ts";

export type QuotaSeverity = "ok" | "warning" | "critical" | "exhausted" | "unknown";

export interface QuotaWindow {
	id: string;
	label: string;
	remainingPercent: number | null;
	used?: number;
	limit?: number;
	unit?: string;
	resetsAt?: number;
	severity: QuotaSeverity;
}

export interface ModelQuotaBucket {
	modelId: string;
	label?: string;
	tier?: string;
	remainingPercent: number | null;
	resetsAt?: number;
	severity: QuotaSeverity;
}

export type ProviderQuotaState = "live" | "cached" | "unsupported" | "unauthenticated" | "error";

export interface ProviderQuotaSnapshot {
	providerId: string;
	label: string;
	state: ProviderQuotaState;
	windows: QuotaWindow[];
	modelBuckets?: ModelQuotaBucket[];
	fetchedAt: number;
	error?: string;
	source?: string;
}

export interface QuotaThresholds {
	warningPercent: number;
	criticalPercent: number;
}

export const DEFAULT_QUOTA_THRESHOLDS: Readonly<QuotaThresholds> = {
	warningPercent: 25,
	criticalPercent: 10,
};

export type FetchLike = (
	input: string,
	init?: {
		method?: string;
		headers?: Record<string, string>;
		signal?: AbortSignal;
	},
) => Promise<{
	ok: boolean;
	status: number;
	headers?: Headers | Record<string, string | undefined>;
	json?: () => Promise<unknown>;
	text?: () => Promise<string>;
}>;

export type ReadFileLike = (path: string, encoding?: BufferEncoding) => Promise<string>;

export type ExecFileLike = (
	file: string,
	args: readonly string[],
	options?: {
		env?: NodeJS.ProcessEnv;
		timeout?: number;
		signal?: AbortSignal;
		maxBuffer?: number;
	},
) => Promise<{ stdout: string; stderr?: string }>;

export interface QuotaAdapterDeps {
	fetchFn?: FetchLike;
	readFileFn?: ReadFileLike;
	execFileFn?: ExecFileLike;
	env?: NodeJS.ProcessEnv;
	nowFn?: () => number;
	homeDir?: string;
	timeoutMs?: number;
	thresholds?: Partial<QuotaThresholds>;
	observedStore?: Map<string, ProviderQuotaSnapshot>;
}

export interface QuotaProviderAdapter {
	readonly id: string;
	readonly label: string;
	fetchQuota(signal?: AbortSignal): Promise<ProviderQuotaSnapshot>;
}

export interface QuotaWarning {
	providerId: string;
	providerLabel: string;
	windowId: string;
	windowLabel: string;
	severity: Exclude<QuotaSeverity, "ok" | "unknown">;
	remainingPercent: number;
	resetsAt?: number;
	message: string;
}

export type HeaderInput =
	| Headers
	| Record<string, string | number | readonly string[] | undefined>
	| Iterable<[string, string]>;

function resolveThresholds(thresholds?: Partial<QuotaThresholds>): QuotaThresholds {
	const warningPercent =
		typeof thresholds?.warningPercent === "number" && Number.isFinite(thresholds.warningPercent)
			? thresholds.warningPercent
			: DEFAULT_QUOTA_THRESHOLDS.warningPercent;
	const criticalPercent =
		typeof thresholds?.criticalPercent === "number" && Number.isFinite(thresholds.criticalPercent)
			? thresholds.criticalPercent
			: DEFAULT_QUOTA_THRESHOLDS.criticalPercent;
	return { warningPercent, criticalPercent };
}

export function clampPercent(value: number): number {
	if (!Number.isFinite(value)) return 0;
	return Math.max(0, Math.min(100, Math.round(value * 10) / 10));
}

export function classifyQuotaSeverity(
	remainingPercent: number | null | undefined,
	thresholds?: Partial<QuotaThresholds>,
): QuotaSeverity {
	if (remainingPercent == null || !Number.isFinite(remainingPercent)) {
		return "unknown";
	}
	const { warningPercent, criticalPercent } = resolveThresholds(thresholds);
	if (remainingPercent <= 0) return "exhausted";
	if (remainingPercent <= criticalPercent) return "critical";
	if (remainingPercent <= warningPercent) return "warning";
	return "ok";
}

export function formatResetCountdown(resetsAt: number | undefined, now = Date.now()): string {
	if (resetsAt == null || !Number.isFinite(resetsAt)) return "";
	const diffMs = resetsAt - now;
	if (diffMs <= 0) return "now";
	const totalMinutes = Math.ceil(diffMs / 60_000);
	if (totalMinutes < 60) {
		return `${totalMinutes}m`;
	}
	const totalHours = Math.floor(totalMinutes / 60);
	const mins = totalMinutes % 60;
	if (totalHours < 24) {
		return mins > 0 ? `${totalHours}h ${mins}m` : `${totalHours}h`;
	}
	const days = Math.floor(totalHours / 24);
	const hours = totalHours % 24;
	return hours > 0 ? `${days}d ${hours}h` : `${days}d`;
}

export function normalizeHeaders(headers: HeaderInput | undefined): Record<string, string> {
	const out: Record<string, string> = {};
	if (!headers) return out;
	if (typeof (headers as Headers).forEach === "function" && typeof (headers as Headers).get === "function") {
		(headers as Headers).forEach((value, key) => {
			out[key.toLowerCase()] = value;
		});
		return out;
	}
	if (Symbol.iterator in Object(headers)) {
		for (const [k, v] of headers as Iterable<[string, string]>) {
			if (typeof k === "string" && typeof v === "string") {
				out[k.toLowerCase()] = v;
			}
		}
		return out;
	}
	for (const [k, v] of Object.entries(headers as Record<string, unknown>)) {
		if (v == null) continue;
		if (Array.isArray(v)) {
			out[k.toLowerCase()] = String(v[0] ?? "");
		} else {
			out[k.toLowerCase()] = String(v);
		}
	}
	return out;
}

export function parseResetTimestamp(raw: unknown, now = Date.now()): number | undefined {
	if (raw == null) return undefined;
	if (typeof raw === "number" && Number.isFinite(raw)) {
		// Heuristic: epoch seconds (< 1e12) vs ms (>= 1e12) vs small relative seconds (< 1e7)
		if (raw <= 0) return undefined;
		if (raw < 10_000_000) return now + raw * 1000;
		if (raw < 1_000_000_000_000) return raw * 1000;
		return raw;
	}
	if (typeof raw !== "string") return undefined;
	const trimmed = raw.trim();
	if (!trimmed) return undefined;

	// Pure numeric string
	if (/^\d+(\.\d+)?$/.test(trimmed)) {
		return parseResetTimestamp(Number(trimmed), now);
	}

	// Duration strings like "2h14m30s", "45s", "150ms", "1d2h"
	const durMatch = trimmed.match(/^(?:(\d+)d)?(?:(\d+)h)?(?:(\d+)m(?!s))?(?:(\d+(?:\.\d+)?)s)?(?:(\d+)ms)?$/i);
	if (durMatch && durMatch[0].length > 0 && (durMatch[1] || durMatch[2] || durMatch[3] || durMatch[4] || durMatch[5])) {
		const days = Number(durMatch[1] ?? 0);
		const hours = Number(durMatch[2] ?? 0);
		const mins = Number(durMatch[3] ?? 0);
		const secs = Number(durMatch[4] ?? 0);
		const ms = Number(durMatch[5] ?? 0);
		const totalMs = (((days * 24 + hours) * 60 + mins) * 60 + secs) * 1000 + ms;
		if (totalMs >= 0) return now + totalMs;
	}

	const parsed = Date.parse(trimmed);
	if (Number.isFinite(parsed)) return parsed;
	return undefined;
}

async function safeReadJson(
	readFileFn: ReadFileLike,
	filePath: string,
): Promise<Record<string, unknown> | null> {
	try {
		const raw = await readFileFn(filePath, "utf8");
		const parsed = JSON.parse(raw);
		return parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : null;
	} catch {
		return null;
	}
}

function getDefaultReadFile(): ReadFileLike {
	return (filePath, encoding = "utf8") => readFile(filePath, encoding);
}

function getDefaultFetch(): FetchLike {
	return (input, init) => fetch(input, init) as ReturnType<FetchLike>;
}

const execFileAsync = promisify(execFile);

function getDefaultExecFile(): ExecFileLike {
	return async (file, args, options) => {
		const res = await execFileAsync(file, [...args], {
			env: options?.env,
			timeout: options?.timeout,
			signal: options?.signal,
			maxBuffer: options?.maxBuffer ?? 1024 * 1024,
			windowsHide: true,
		});
		return { stdout: String(res.stdout ?? ""), stderr: String(res.stderr ?? "") };
	};
}

function isAbortOrTimeoutError(err: unknown): boolean {
	if (!err || typeof err !== "object") return false;
	const name = (err as { name?: string }).name ?? "";
	const msg = (err as { message?: string }).message ?? "";
	return name === "AbortError" || name === "TimeoutError" || /timeout|aborted/i.test(msg);
}

async function fetchWithTimeout(
	fetchFn: FetchLike,
	url: string,
	init: { method?: string; headers?: Record<string, string>; signal?: AbortSignal },
	timeoutMs: number,
): ReturnType<FetchLike> {
	const controller = new AbortController();
	const onExternalAbort = () => controller.abort();
	if (init.signal) {
		if (init.signal.aborted) {
			controller.abort();
		} else {
			init.signal.addEventListener("abort", onExternalAbort, { once: true });
		}
	}
	const safeTimeout = Number.isFinite(timeoutMs) && timeoutMs > 0 ? Math.max(50, timeoutMs) : 8000;
	const timer = setTimeout(() => controller.abort(), safeTimeout);
	(timer as { unref?: () => void }).unref?.();
	try {
		return await fetchFn(url, { ...init, signal: controller.signal });
	} finally {
		clearTimeout(timer);
		if (init.signal) {
			init.signal.removeEventListener("abort", onExternalAbort);
		}
	}
}

function resolveAuthPath(home: string, env: Record<string, string | undefined>): string {
	if (env !== process.env) {
		const agentDir = env.PI_CODING_AGENT_DIR || join(home, ".pi", "agent");
		return join(agentDir, "auth.json");
	}
	return join(resolveAgentDir(home), "auth.json");
}

function parseRemainingPercent(raw: unknown): number | null {
	if (typeof raw !== "number" || !Number.isFinite(raw) || raw < 0) return null;
	return clampPercent(raw);
}

function parseRemainingFraction(raw: unknown): number | null {
	if (typeof raw !== "number" || !Number.isFinite(raw) || raw < 0) return null;
	return clampPercent(raw * 100);
}

function parsePercentUtilization(raw: unknown): number | null {
	if (typeof raw !== "number" || !Number.isFinite(raw) || raw < 0) return null;
	return clampPercent(100 - raw);
}

function parseFractionUtilization(raw: unknown): number | null {
	if (raw == null) return null;
	if (typeof raw === "string" && raw.trim() === "") return null;
	const n = typeof raw === "number" ? raw : Number(raw);
	if (!Number.isFinite(n) || n < 0) return null;
	const usedPct = n <= 1 ? n * 100 : n;
	return clampPercent(100 - usedPct);
}

/**
 * Parse standard Anthropic or OpenAI/generic rate-limit response headers into QuotaWindow[].
 */
export function parseRateLimitHeaders(
	headers: HeaderInput | undefined,
	now = Date.now(),
	thresholds?: Partial<QuotaThresholds>,
): QuotaWindow[] {
	const h = normalizeHeaders(headers);
	const windows: QuotaWindow[] = [];

	// 1. Anthropic unified headers (5h / 7d utilization, 0..1 fraction)
	const rem5h = parseFractionUtilization(h["anthropic-ratelimit-unified-5h-utilization"]);
	if (rem5h != null) {
		windows.push({
			id: "5h",
			label: "5h",
			remainingPercent: rem5h,
			resetsAt: parseResetTimestamp(h["anthropic-ratelimit-unified-5h-reset"], now),
			severity: classifyQuotaSeverity(rem5h, thresholds),
		});
	}
	const rem7d = parseFractionUtilization(h["anthropic-ratelimit-unified-7d-utilization"]);
	if (rem7d != null) {
		windows.push({
			id: "weekly",
			label: "weekly",
			remainingPercent: rem7d,
			resetsAt: parseResetTimestamp(h["anthropic-ratelimit-unified-7d-reset"], now),
			severity: classifyQuotaSeverity(rem7d, thresholds),
		});
	}

	// 2. Anthropic standard requests / tokens headers
	const addRatioWindow = (
		id: string,
		label: string,
		remKey: string,
		limitKey: string,
		resetKey: string,
		unit: string,
	) => {
		const remRaw = h[remKey];
		const limRaw = h[limitKey];
		if (remRaw == null || limRaw == null) return;
		const remaining = Number(remRaw);
		const limit = Number(limRaw);
		if (!Number.isFinite(remaining) || !Number.isFinite(limit) || limit <= 0) return;
		const remainingPercent = clampPercent((remaining / limit) * 100);
		windows.push({
			id,
			label,
			remainingPercent,
			used: Math.max(0, limit - remaining),
			limit,
			unit,
			resetsAt: parseResetTimestamp(h[resetKey], now),
			severity: classifyQuotaSeverity(remainingPercent, thresholds),
		});
	};

	addRatioWindow(
		"anthropic-requests",
		"requests",
		"anthropic-ratelimit-requests-remaining",
		"anthropic-ratelimit-requests-limit",
		"anthropic-ratelimit-requests-reset",
		"req",
	);
	addRatioWindow(
		"anthropic-tokens",
		"tokens",
		"anthropic-ratelimit-tokens-remaining",
		"anthropic-ratelimit-tokens-limit",
		"anthropic-ratelimit-tokens-reset",
		"tok",
	);
	addRatioWindow(
		"anthropic-input-tokens",
		"input tok",
		"anthropic-ratelimit-input-tokens-remaining",
		"anthropic-ratelimit-input-tokens-limit",
		"anthropic-ratelimit-input-tokens-reset",
		"tok",
	);

	// 3. OpenAI / Codex / Generic x-ratelimit-* headers
	addRatioWindow(
		"requests",
		"requests",
		"x-ratelimit-remaining-requests",
		"x-ratelimit-limit-requests",
		"x-ratelimit-reset-requests",
		"req",
	);
	addRatioWindow(
		"tokens",
		"tokens",
		"x-ratelimit-remaining-tokens",
		"x-ratelimit-limit-tokens",
		"x-ratelimit-reset-tokens",
		"tok",
	);

	// 4. Generic RFC / standard ratelimit-* headers
	addRatioWindow(
		"rate-limit",
		"session",
		"ratelimit-remaining",
		"ratelimit-limit",
		"ratelimit-reset",
		"req",
	);
	addRatioWindow(
		"x-rate-limit",
		"session",
		"x-ratelimit-remaining",
		"x-ratelimit-limit",
		"x-ratelimit-reset",
		"req",
	);

	return windows;
}

// ============================================================================
// Observed Rate-Limit Store (for Generic / Pi Provider Response Headers)
// ============================================================================

const observedSnapshots = new Map<string, ProviderQuotaSnapshot>();

export function recordObservedRateLimit(
	providerId: string,
	headers: HeaderInput,
	opts?: {
		label?: string;
		now?: number;
		thresholds?: Partial<QuotaThresholds>;
	},
): ProviderQuotaSnapshot | null {
	const now = opts?.now ?? Date.now();
	const windows = parseRateLimitHeaders(headers, now, opts?.thresholds);
	if (windows.length === 0) return null;
	const snapshot: ProviderQuotaSnapshot = {
		providerId,
		label: opts?.label ?? providerId,
		state: "live",
		windows,
		fetchedAt: now,
		source: "response-headers",
	};
	observedSnapshots.set(providerId, snapshot);
	return snapshot;
}

export function getObservedRateLimitSnapshot(providerId: string): ProviderQuotaSnapshot | undefined {
	return observedSnapshots.get(providerId);
}

export function clearObservedRateLimits(): void {
	observedSnapshots.clear();
}

export function createGenericHeaderQuotaAdapter(
	providerId: string,
	label: string,
	deps: QuotaAdapterDeps = {},
): QuotaProviderAdapter {
	const nowFn = deps.nowFn ?? Date.now;
	const store = deps.observedStore ?? observedSnapshots;
	return {
		id: providerId,
		label,
		async fetchQuota(): Promise<ProviderQuotaSnapshot> {
			const observed = store.get(providerId);
			if (observed) {
				return {
					...observed,
					label: label || observed.label,
				};
			}
			return {
				providerId,
				label,
				state: "unsupported",
				windows: [],
				fetchedAt: nowFn(),
				source: "response-headers",
			};
		},
	};
}

// ============================================================================
// Claude Quota Adapter
// ============================================================================

function extractClaudeToken(
	claudeCreds: Record<string, unknown> | null,
	piAuth: Record<string, unknown> | null,
	env: NodeJS.ProcessEnv,
): { token: string; isOAuth: boolean; source: string } | null {
	if (env.CLAUDE_CODE_OAUTH_TOKEN) {
		return { token: env.CLAUDE_CODE_OAUTH_TOKEN, isOAuth: true, source: "env:CLAUDE_CODE_OAUTH_TOKEN" };
	}
	if (claudeCreds) {
		const oauth = claudeCreds.claudeAiOauth as Record<string, unknown> | undefined;
		if (oauth && typeof oauth.accessToken === "string" && oauth.accessToken) {
			return { token: oauth.accessToken, isOAuth: true, source: "~/.claude/.credentials.json" };
		}
		if (typeof claudeCreds.accessToken === "string" && claudeCreds.accessToken) {
			return { token: claudeCreds.accessToken, isOAuth: true, source: "~/.claude/.credentials.json" };
		}
	}
	if (piAuth) {
		const anthropic = (piAuth.anthropic ?? piAuth.claude ?? piAuth["claude-code"]) as
			| Record<string, unknown>
			| undefined;
		if (anthropic) {
			const access = anthropic.access ?? anthropic.accessToken ?? anthropic.token;
			if (typeof access === "string" && access) {
				const isOAuth = anthropic.type === "oauth" || access.startsWith("sk-ant-oat");
				return { token: access, isOAuth, source: "~/.pi/agent/auth.json" };
			}
		}
	}
	if (env.ANTHROPIC_API_KEY) {
		return { token: env.ANTHROPIC_API_KEY, isOAuth: false, source: "env:ANTHROPIC_API_KEY" };
	}
	return null;
}

// Numeric utilization parsers are defined above (parsePercentUtilization vs parseFractionUtilization).

export function createClaudeQuotaAdapter(deps: QuotaAdapterDeps = {}): QuotaProviderAdapter {
	const fetchFn = deps.fetchFn ?? getDefaultFetch();
	const readFileFn = deps.readFileFn ?? getDefaultReadFile();
	const env = deps.env ?? process.env;
	const nowFn = deps.nowFn ?? Date.now;
	const home = deps.homeDir ?? homedir();
	const timeoutMs = deps.timeoutMs ?? 8000;
	const thresholds = deps.thresholds;
	const store = deps.observedStore ?? observedSnapshots;

	return {
		id: "claude",
		label: "Claude",
		async fetchQuota(signal?: AbortSignal): Promise<ProviderQuotaSnapshot> {
			const now = nowFn();
			const [claudeCreds, piAuth] = await Promise.all([
				safeReadJson(readFileFn, join(home, ".claude", ".credentials.json")),
				safeReadJson(readFileFn, resolveAuthPath(home, env)),
			]);

			const auth = extractClaudeToken(claudeCreds, piAuth, env);
			if (!auth) {
				const observed = store.get("claude") ?? store.get("anthropic");
				if (observed) return { ...observed, providerId: "claude", label: "Claude" };
				return {
					providerId: "claude",
					label: "Claude",
					state: "unauthenticated",
					windows: [],
					fetchedAt: now,
				};
			}

			if (!auth.isOAuth) {
				const observed = store.get("claude") ?? store.get("anthropic");
				if (observed) return { ...observed, providerId: "claude", label: "Claude" };
				return {
					providerId: "claude",
					label: "Claude",
					state: "unsupported",
					windows: [],
					fetchedAt: now,
					source: auth.source,
				};
			}

			const endpoint = env.CLAUDE_USAGE_URL || "https://api.anthropic.com/api/oauth/usage";
			try {
				const res = await fetchWithTimeout(
					fetchFn,
					endpoint,
					{
						method: "GET",
						headers: {
							Authorization: `Bearer ${auth.token}`,
							"anthropic-beta": "oauth-2025-04-20",
							Accept: "application/json",
						},
						signal,
					},
					timeoutMs,
				);

				const headerWindows = parseRateLimitHeaders(res.headers as HeaderInput, now, thresholds);

				if (res.status === 401 || res.status === 403) {
					return {
						providerId: "claude",
						label: "Claude",
						state: "unauthenticated",
						windows: headerWindows,
						fetchedAt: now,
						error: `HTTP ${res.status}`,
						source: auth.source,
					};
				}

				if (res.status === 404 || res.status === 501) {
					return {
						providerId: "claude",
						label: "Claude",
						state: headerWindows.length > 0 ? "live" : "unsupported",
						windows: headerWindows,
						fetchedAt: now,
						source: auth.source,
					};
				}

				if (!res.ok) {
					return {
						providerId: "claude",
						label: "Claude",
						state: "error",
						windows: headerWindows,
						fetchedAt: now,
						error: `HTTP ${res.status}`,
						source: auth.source,
					};
				}

				const data = (res.json ? await res.json() : {}) as Record<string, unknown>;
				const windows: QuotaWindow[] = [];
				const modelBuckets: ModelQuotaBucket[] = [];

				const addWindowFromObj = (id: string, label: string, obj: unknown) => {
					if (!obj || typeof obj !== "object") return;
					const rec = obj as Record<string, unknown>;
					const rem =
						parseRemainingPercent(rec.remaining_percent) ??
						parsePercentUtilization(rec.utilization);
					if (rem == null) return;
					windows.push({
						id,
						label,
						remainingPercent: rem,
						resetsAt: parseResetTimestamp(rec.resets_at ?? rec.reset_at ?? rec.resetsAt ?? rec.resetAt ?? rec.reset_after_seconds, now),
						severity: classifyQuotaSeverity(rem, thresholds),
					});
				};

				addWindowFromObj("5h", "5h", data.five_hour);
				addWindowFromObj("weekly", "weekly", data.seven_day);

				const addModelBucket = (modelId: string, label: string, obj: unknown, tier?: string) => {
					if (!obj || typeof obj !== "object") return;
					const rec = obj as Record<string, unknown>;
					const rem =
						parseRemainingPercent(rec.remaining_percent) ??
						parsePercentUtilization(rec.utilization);
					if (rem == null) return;
					modelBuckets.push({
						modelId,
						label,
						tier,
						remainingPercent: rem,
						resetsAt: parseResetTimestamp(rec.resets_at ?? rec.reset_at ?? rec.resetsAt ?? rec.resetAt ?? rec.reset_after_seconds, now),
						severity: classifyQuotaSeverity(rem, thresholds),
					});
				};

				addModelBucket("claude-sonnet", "Sonnet (7d)", data.seven_day_sonnet, "sonnet");
				addModelBucket("claude-opus", "Opus (7d)", data.seven_day_opus, "opus");

				if (Array.isArray(data.models)) {
					for (const item of data.models) {
						if (!item || typeof item !== "object") continue;
						const rec = item as Record<string, unknown>;
						const modelId = String(rec.model_id ?? rec.modelId ?? rec.id ?? "");
						if (!modelId) continue;
						addModelBucket(
							modelId,
							typeof rec.label === "string" ? rec.label : modelId,
							rec,
							typeof rec.tier === "string" ? rec.tier : undefined,
						);
					}
				}

				const finalWindows = windows.length > 0 ? windows : headerWindows;
				return {
					providerId: "claude",
					label: "Claude",
					state: finalWindows.length > 0 || modelBuckets.length > 0 ? "live" : "unsupported",
					windows: finalWindows,
					modelBuckets: modelBuckets.length > 0 ? modelBuckets : undefined,
					fetchedAt: now,
					source: auth.source,
				};
			} catch (err) {
				return {
					providerId: "claude",
					label: "Claude",
					state: "error",
					windows: [],
					fetchedAt: now,
					error: isAbortOrTimeoutError(err)
						? "Request timed out"
						: err instanceof Error
							? err.message
							: String(err),
					source: auth.source,
				};
			}
		},
	};
}

// ============================================================================
// Antigravity (AGY) Quota Adapter
// ============================================================================

function windowSortRank(id: string): number {
	const lower = id.toLowerCase();
	if (lower === "5h" || lower.includes("5h") || lower.includes("five hour")) return 0;
	if (lower === "daily" || lower === "24h" || lower === "day") return 1;
	if (lower === "weekly" || lower === "7d" || lower.includes("week")) return 2;
	return 3;
}

function parseAgyPayload(
	data: Record<string, unknown>,
	now: number,
	thresholds?: Partial<QuotaThresholds>,
): { windows: QuotaWindow[]; modelBuckets: ModelQuotaBucket[] } {
	const windows: QuotaWindow[] = [];
	const modelBuckets: ModelQuotaBucket[] = [];

	// Unwrap `agy usage --json` envelope (`{ status: "SUCCESS", command: { name: "usage", data: { groups: [...] } } }`)
	const cmd =
		data.command && typeof data.command === "object"
			? (data.command as Record<string, unknown>)
			: null;
	const root =
		cmd?.data && typeof cmd.data === "object"
			? (cmd.data as Record<string, unknown>)
			: data;

	const rawWindows = Array.isArray(root.windows) ? root.windows : [];
	for (const item of rawWindows) {
		if (!item || typeof item !== "object") continue;
		const rec = item as Record<string, unknown>;
		const rem =
			parseRemainingPercent(rec.remainingPercent ?? rec.remaining_percent) ??
			parseRemainingFraction(rec.remainingFraction ?? rec.remaining_fraction) ??
			parsePercentUtilization(rec.utilization);
		windows.push({
			id: String(rec.id ?? rec.label ?? `w-${windows.length}`),
			label: String(rec.label ?? rec.id ?? "session"),
			remainingPercent: rem,
			resetsAt: parseResetTimestamp(rec.resetsAt ?? rec.resetTime ?? rec.reset_time ?? rec.reset_at, now),
			severity: classifyQuotaSeverity(rem, thresholds),
		});
	}

	// Parse `agy usage --json` groups[].buckets[] structure
	const rawGroups = Array.isArray(root.groups) ? root.groups : [];
	if (rawGroups.length > 0) {
		const aggByWindow = new Map<string, { label: string; remainingPercent: number | null; resetsAt?: number }>();
		for (const groupItem of rawGroups) {
			if (!groupItem || typeof groupItem !== "object") continue;
			const group = groupItem as Record<string, unknown>;
			const groupName = typeof group.name === "string" && group.name.trim() ? group.name.trim() : "Antigravity";
			const groupBuckets = Array.isArray(group.buckets) ? group.buckets : [];
			for (const bItem of groupBuckets) {
				if (!bItem || typeof bItem !== "object") continue;
				const b = bItem as Record<string, unknown>;
				const winKey =
					typeof b.window === "string" && b.window.trim()
						? b.window.trim()
						: typeof b.name === "string" && b.name.trim()
							? b.name.trim()
							: String(b.id ?? "session");
				const modelId = String(b.id ?? `${groupName}-${winKey}`);
				const rem =
					parseRemainingPercent(b.remainingPercent ?? b.remaining_percent) ??
					parseRemainingFraction(b.remainingFraction ?? b.remaining_fraction) ??
					parsePercentUtilization(b.utilization);
				const resetsAt = parseResetTimestamp(b.resetsAt ?? b.resetTime ?? b.reset_time ?? b.reset_at, now);

				modelBuckets.push({
					modelId,
					label: `${groupName} (${winKey})`,
					tier: winKey,
					remainingPercent: rem,
					resetsAt,
					severity: classifyQuotaSeverity(rem, thresholds),
				});

				// Track tightest remaining % per window type across groups
				const prev = aggByWindow.get(winKey);
				if (!prev) {
					aggByWindow.set(winKey, { label: winKey, remainingPercent: rem, resetsAt });
				} else if (
					rem != null &&
					(prev.remainingPercent == null ||
						rem < prev.remainingPercent ||
						(rem === prev.remainingPercent && prev.resetsAt == null && resetsAt != null))
				) {
					aggByWindow.set(winKey, { label: winKey, remainingPercent: rem, resetsAt });
				}
			}
		}

		if (windows.length === 0 && aggByWindow.size > 0) {
			const sortedEntries = [...aggByWindow.entries()].sort(
				([a], [b]) => windowSortRank(a) - windowSortRank(b),
			);
			for (const [id, agg] of sortedEntries) {
				windows.push({
					id,
					label: agg.label,
					remainingPercent: agg.remainingPercent,
					resetsAt: agg.resetsAt,
					severity: classifyQuotaSeverity(agg.remainingPercent, thresholds),
				});
			}
		}
	}

	const rawBuckets = Array.isArray(root.modelBuckets)
		? root.modelBuckets
		: Array.isArray(root.buckets)
			? root.buckets
			: Array.isArray(root.models)
				? root.models
				: [];

	for (const item of rawBuckets) {
		if (!item || typeof item !== "object") continue;
		const rec = item as Record<string, unknown>;
		const modelId = String(rec.modelId ?? rec.model_id ?? rec.id ?? rec.model ?? "");
		if (!modelId) continue;
		const quotaInfo =
			rec.quotaInfo && typeof rec.quotaInfo === "object"
				? (rec.quotaInfo as Record<string, unknown>)
				: null;
		const rem =
			parseRemainingPercent(rec.remainingPercent ?? rec.remaining_percent) ??
			parseRemainingFraction(rec.remainingFraction ?? rec.remaining_fraction) ??
			(quotaInfo ? parseRemainingFraction(quotaInfo.remainingFraction ?? quotaInfo.remaining_fraction) : null) ??
			parsePercentUtilization(rec.utilization);
		const resetsAt = parseResetTimestamp(
			rec.resetsAt ??
				rec.resetTime ??
				rec.reset_time ??
				rec.reset_at ??
				(quotaInfo ? quotaInfo.resetTime ?? quotaInfo.reset_time : undefined),
			now,
		);
		modelBuckets.push({
			modelId,
			label: typeof rec.label === "string" ? rec.label : modelId,
			tier: typeof rec.tier === "string" ? rec.tier : undefined,
			remainingPercent: rem,
			resetsAt,
			severity: classifyQuotaSeverity(rem, thresholds),
		});
	}

	// If no top-level windows were provided, synthesize a summary window from the lowest model bucket
	if (windows.length === 0 && modelBuckets.length > 0) {
		const valid = modelBuckets.filter((b) => b.remainingPercent != null);
		if (valid.length > 0) {
			const lowest = valid.reduce((a, b) =>
				(a.remainingPercent ?? 100) <= (b.remainingPercent ?? 100) ? a : b,
			);
			windows.push({
				id: "session",
				label: "session",
				remainingPercent: lowest.remainingPercent,
				resetsAt: lowest.resetsAt,
				severity: classifyQuotaSeverity(lowest.remainingPercent, thresholds),
			});
		}
	}

	return { windows, modelBuckets };
}

function isEnoentError(err: unknown): boolean {
	if (!err || typeof err !== "object") return false;
	const code = (err as { code?: string }).code;
	return code === "ENOENT";
}

function isCliAuthError(text: string): boolean {
	return /not logged in|unauthenticated|agy login|sign in|unauthorized|401|403/i.test(text);
}

export function createAntigravityQuotaAdapter(deps: QuotaAdapterDeps = {}): QuotaProviderAdapter {
	const fetchFn = deps.fetchFn ?? getDefaultFetch();
	const readFileFn = deps.readFileFn ?? getDefaultReadFile();
	const execFileFn = deps.execFileFn ?? getDefaultExecFile();
	const env = deps.env ?? process.env;
	const nowFn = deps.nowFn ?? Date.now;
	const home = deps.homeDir ?? homedir();
	const timeoutMs = deps.timeoutMs ?? 8000;
	const thresholds = deps.thresholds;

	return {
		id: "antigravity",
		label: "Antigravity",
		async fetchQuota(signal?: AbortSignal): Promise<ProviderQuotaSnapshot> {
			const now = nowFn();
			const endpoint = env.ANTIGRAVITY_QUOTA_URL || env.AGY_QUOTA_URL;
			const envToken = env.ANTIGRAVITY_TOKEN || env.AGY_TOKEN;

			// 1. Try local quota state files first if no explicit remote endpoint is configured
			const localPaths = [
				join(home, ".antigravity", "quota.json"),
				join(home, ".config", "antigravity", "quota.json"),
			];

			if (!endpoint) {
				for (const localPath of localPaths) {
					const localData = await safeReadJson(readFileFn, localPath);
					if (localData) {
						const { windows, modelBuckets } = parseAgyPayload(localData, now, thresholds);
						if (windows.length > 0 || modelBuckets.length > 0) {
							return {
								providerId: "antigravity",
								label: "Antigravity",
								state: "live",
								windows,
								modelBuckets: modelBuckets.length > 0 ? modelBuckets : undefined,
								fetchedAt: now,
								source: localPath,
							};
						}
					}
				}

				// 2. Query installed `agy usage --json` CLI (when execFileFn is injected or PATH is present)
				const canRunAgyCli = Boolean(deps.execFileFn) || Boolean(env.PATH || env.Path);
				if (canRunAgyCli) {
					const agyBin = env.AGY_BIN || "agy";
					try {
						const { stdout, stderr } = await execFileFn(agyBin, ["usage", "--json"], {
							env,
							timeout: timeoutMs,
							signal,
							maxBuffer: 1024 * 1024,
						});
						const trimmed = stdout.trim();
						if (trimmed) {
							let parsed: Record<string, unknown> | null = null;
							try {
								const raw = JSON.parse(trimmed);
								if (raw && typeof raw === "object") parsed = raw as Record<string, unknown>;
							} catch {
								// non-JSON output handled below
							}
							if (parsed) {
								const { windows, modelBuckets } = parseAgyPayload(parsed, now, thresholds);
								if (windows.length > 0 || modelBuckets.length > 0) {
									return {
										providerId: "antigravity",
										label: "Antigravity",
										state: "live",
										windows,
										modelBuckets: modelBuckets.length > 0 ? modelBuckets : undefined,
										fetchedAt: now,
										source: "agy usage --json",
									};
								}
								const status = typeof parsed.status === "string" ? parsed.status : "";
								const errMsg =
									typeof parsed.error === "string"
										? parsed.error
										: typeof parsed.response === "string"
											? parsed.response
											: "";
								if (isCliAuthError(`${status} ${errMsg} ${stderr ?? ""}`)) {
									return {
										providerId: "antigravity",
										label: "Antigravity",
										state: "unauthenticated",
										windows: [],
										fetchedAt: now,
										error: errMsg || "Not logged in",
										source: "agy usage --json",
									};
								}
							}
						}
						if (stderr && isCliAuthError(stderr)) {
							return {
								providerId: "antigravity",
								label: "Antigravity",
								state: "unauthenticated",
								windows: [],
								fetchedAt: now,
								error: stderr.trim(),
								source: "agy usage --json",
							};
						}
					} catch (err) {
						if (!isEnoentError(err)) {
							const stderrStr =
								err && typeof err === "object" && "stderr" in err
									? String((err as { stderr?: unknown }).stderr ?? "")
									: "";
							const stdoutStr =
								err && typeof err === "object" && "stdout" in err
									? String((err as { stdout?: unknown }).stdout ?? "")
									: "";
							const msg = err instanceof Error ? err.message : String(err);
							if (isCliAuthError(`${stderrStr} ${stdoutStr} ${msg}`)) {
								return {
									providerId: "antigravity",
									label: "Antigravity",
									state: "unauthenticated",
									windows: [],
									fetchedAt: now,
									error: stderrStr.trim() || msg,
									source: "agy usage --json",
								};
							}
							return {
								providerId: "antigravity",
								label: "Antigravity",
								state: "error",
								windows: [],
								fetchedAt: now,
								error: isAbortOrTimeoutError(err) ? "Request timed out" : stderrStr.trim() || msg,
								source: "agy usage --json",
							};
						}
					}
				}
			}

			// 3. Check auth in env or agent dir auth.json
			const piAuth = await safeReadJson(readFileFn, resolveAuthPath(home, env));
			const agyAuth = (piAuth?.antigravity ?? piAuth?.agy ?? piAuth?.["google-antigravity"]) as
				| Record<string, unknown>
				| undefined;
			const token =
				envToken ||
				(typeof agyAuth?.access === "string" ? agyAuth.access : undefined) ||
				(typeof agyAuth?.accessToken === "string" ? agyAuth.accessToken : undefined) ||
				(typeof agyAuth?.token === "string" ? agyAuth.token : undefined);

			if (!token && !endpoint) {
				return {
					providerId: "antigravity",
					label: "Antigravity",
					state: "unauthenticated",
					windows: [],
					fetchedAt: now,
				};
			}

			if (!endpoint) {
				return {
					providerId: "antigravity",
					label: "Antigravity",
					state: "unsupported",
					windows: [],
					fetchedAt: now,
					source: "~/.pi/agent/auth.json",
				};
			}

			try {
				const headers: Record<string, string> = { Accept: "application/json" };
				if (token) headers.Authorization = `Bearer ${token}`;
				const res = await fetchWithTimeout(
					fetchFn,
					endpoint,
					{ method: "GET", headers, signal },
					timeoutMs,
				);
				if (res.status === 401 || res.status === 403) {
					return {
						providerId: "antigravity",
						label: "Antigravity",
						state: "unauthenticated",
						windows: [],
						fetchedAt: now,
						error: `HTTP ${res.status}`,
						source: endpoint,
					};
				}
				if (res.status === 404 || res.status === 501) {
					return {
						providerId: "antigravity",
						label: "Antigravity",
						state: "unsupported",
						windows: [],
						fetchedAt: now,
						source: endpoint,
					};
				}
				if (!res.ok) {
					return {
						providerId: "antigravity",
						label: "Antigravity",
						state: "error",
						windows: [],
						fetchedAt: now,
						error: `HTTP ${res.status}`,
						source: endpoint,
					};
				}
				const data = (res.json ? await res.json() : {}) as Record<string, unknown>;
				const { windows, modelBuckets } = parseAgyPayload(data, now, thresholds);
				return {
					providerId: "antigravity",
					label: "Antigravity",
					state: windows.length > 0 || modelBuckets.length > 0 ? "live" : "unsupported",
					windows,
					modelBuckets: modelBuckets.length > 0 ? modelBuckets : undefined,
					fetchedAt: now,
					source: endpoint,
				};
			} catch (err) {
				return {
					providerId: "antigravity",
					label: "Antigravity",
					state: "error",
					windows: [],
					fetchedAt: now,
					error: isAbortOrTimeoutError(err)
						? "Request timed out"
						: err instanceof Error
							? err.message
							: String(err),
					source: endpoint,
				};
			}
		},
	};
}

// ============================================================================
// Codex / OpenAI Quota Adapter
// ============================================================================

function extractCodexToken(
	codexAuth: Record<string, unknown> | null,
	piAuth: Record<string, unknown> | null,
	env: NodeJS.ProcessEnv,
): { token: string; isOAuth: boolean; accountId?: string; source: string } | null {
	if (codexAuth) {
		const tokens = codexAuth.tokens as Record<string, unknown> | undefined;
		if (tokens && typeof tokens.access_token === "string" && tokens.access_token) {
			return {
				token: tokens.access_token,
				isOAuth: true,
				accountId: typeof tokens.account_id === "string" ? tokens.account_id : undefined,
				source: "~/.codex/auth.json",
			};
		}
		if (typeof codexAuth.OPENAI_API_KEY === "string" && codexAuth.OPENAI_API_KEY) {
			return { token: codexAuth.OPENAI_API_KEY, isOAuth: false, source: "~/.codex/auth.json" };
		}
	}
	if (piAuth) {
		const codex = (piAuth["openai-codex"] ?? piAuth.codex ?? piAuth.openai) as
			| Record<string, unknown>
			| undefined;
		if (codex) {
			const access = codex.access ?? codex.accessToken ?? codex.token;
			if (typeof access === "string" && access) {
				return {
					token: access,
					isOAuth: codex.type === "oauth" || !access.startsWith("sk-"),
					accountId: typeof codex.accountId === "string" ? codex.accountId : undefined,
					source: "~/.pi/agent/auth.json",
				};
			}
		}
	}
	if (env.OPENAI_API_KEY) {
		return { token: env.OPENAI_API_KEY, isOAuth: false, source: "env:OPENAI_API_KEY" };
	}
	return null;
}

export function createCodexQuotaAdapter(deps: QuotaAdapterDeps = {}): QuotaProviderAdapter {
	const fetchFn = deps.fetchFn ?? getDefaultFetch();
	const readFileFn = deps.readFileFn ?? getDefaultReadFile();
	const env = deps.env ?? process.env;
	const nowFn = deps.nowFn ?? Date.now;
	const home = deps.homeDir ?? homedir();
	const timeoutMs = deps.timeoutMs ?? 8000;
	const thresholds = deps.thresholds;
	const store = deps.observedStore ?? observedSnapshots;

	return {
		id: "codex",
		label: "Codex",
		async fetchQuota(signal?: AbortSignal): Promise<ProviderQuotaSnapshot> {
			const now = nowFn();
			const [codexAuth, piAuth] = await Promise.all([
				safeReadJson(readFileFn, join(home, ".codex", "auth.json")),
				safeReadJson(readFileFn, resolveAuthPath(home, env)),
			]);

			const auth = extractCodexToken(codexAuth, piAuth, env);
			if (!auth) {
				const observed = store.get("codex") ?? store.get("openai");
				if (observed) return { ...observed, providerId: "codex", label: "Codex" };
				return {
					providerId: "codex",
					label: "Codex",
					state: "unauthenticated",
					windows: [],
					fetchedAt: now,
				};
			}

			if (!auth.isOAuth) {
				const observed = store.get("codex") ?? store.get("openai");
				if (observed) return { ...observed, providerId: "codex", label: "Codex" };
				return {
					providerId: "codex",
					label: "Codex",
					state: "unsupported",
					windows: [],
					fetchedAt: now,
					source: auth.source,
				};
			}

			const endpoint = env.CODEX_USAGE_URL || "https://chatgpt.com/backend-api/wham/usage";
			try {
				const headers: Record<string, string> = {
					Authorization: `Bearer ${auth.token}`,
					Accept: "application/json",
				};
				if (auth.accountId) {
					headers["ChatGPT-Account-Id"] = auth.accountId;
				}
				const res = await fetchWithTimeout(
					fetchFn,
					endpoint,
					{ method: "GET", headers, signal },
					timeoutMs,
				);
				const headerWindows = parseRateLimitHeaders(res.headers as HeaderInput, now, thresholds);

				if (res.status === 401 || res.status === 403) {
					return {
						providerId: "codex",
						label: "Codex",
						state: "unauthenticated",
						windows: headerWindows,
						fetchedAt: now,
						error: `HTTP ${res.status}`,
						source: auth.source,
					};
				}
				if (res.status === 404 || res.status === 501) {
					return {
						providerId: "codex",
						label: "Codex",
						state: headerWindows.length > 0 ? "live" : "unsupported",
						windows: headerWindows,
						fetchedAt: now,
						source: auth.source,
					};
				}
				if (!res.ok) {
					return {
						providerId: "codex",
						label: "Codex",
						state: "error",
						windows: headerWindows,
						fetchedAt: now,
						error: `HTTP ${res.status}`,
						source: auth.source,
					};
				}

				const data = (res.json ? await res.json() : {}) as Record<string, unknown>;
				const rateLimit = (data.rate_limit ?? data) as Record<string, unknown>;
				const windows: QuotaWindow[] = [];

				const addCodexWindow = (id: string, label: string, raw: unknown) => {
					if (!raw || typeof raw !== "object") return;
					const rec = raw as Record<string, unknown>;
					const rem =
						parseRemainingPercent(rec.remaining_percent) ??
						parsePercentUtilization(rec.used_percent);
					if (rem == null) return;
					const resetsAt = parseResetTimestamp(rec.reset_at ?? rec.resets_at ?? rec.resetsAt ?? rec.reset_after_seconds, now);
					windows.push({
						id,
						label,
						remainingPercent: rem,
						resetsAt,
						severity: classifyQuotaSeverity(rem, thresholds),
					});
				};

				addCodexWindow("5h", "5h", rateLimit.primary_window);
				addCodexWindow("weekly", "weekly", rateLimit.secondary_window);

				const finalWindows = windows.length > 0 ? windows : headerWindows;
				return {
					providerId: "codex",
					label: "Codex",
					state: finalWindows.length > 0 ? "live" : "unsupported",
					windows: finalWindows,
					fetchedAt: now,
					source: auth.source,
				};
			} catch (err) {
				return {
					providerId: "codex",
					label: "Codex",
					state: "error",
					windows: [],
					fetchedAt: now,
					error: isAbortOrTimeoutError(err)
						? "Request timed out"
						: err instanceof Error
							? err.message
							: String(err),
					source: auth.source,
				};
			}
		},
	};
}

// ============================================================================
// OpenCode Go Quota Adapter
// ============================================================================

function extractOpenCodeGoKey(
	piAuth: Record<string, unknown> | null,
	env: NodeJS.ProcessEnv,
): { token: string; source: string } | null {
	if (env.OPENCODE_GO_API_KEY) {
		return { token: env.OPENCODE_GO_API_KEY, source: "env:OPENCODE_GO_API_KEY" };
	}
	if (env.OPENCODE_API_KEY) {
		return { token: env.OPENCODE_API_KEY, source: "env:OPENCODE_API_KEY" };
	}
	if (piAuth) {
		const raw = piAuth["opencode-go"] ?? piAuth.opencode;
		if (typeof raw === "string" && raw) {
			return { token: raw, source: "~/.pi/agent/auth.json" };
		}
		if (raw && typeof raw === "object") {
			const rec = raw as Record<string, unknown>;
			const tok = rec.key ?? rec.apiKey ?? rec.access ?? rec.accessToken ?? rec.token;
			if (typeof tok === "string" && tok) {
				return { token: tok, source: "~/.pi/agent/auth.json" };
			}
		}
	}
	return null;
}

export function createOpenCodeGoQuotaAdapter(deps: QuotaAdapterDeps = {}): QuotaProviderAdapter {
	const fetchFn = deps.fetchFn ?? getDefaultFetch();
	const readFileFn = deps.readFileFn ?? getDefaultReadFile();
	const env = deps.env ?? process.env;
	const nowFn = deps.nowFn ?? Date.now;
	const home = deps.homeDir ?? homedir();
	const timeoutMs = deps.timeoutMs ?? 8000;
	const thresholds = deps.thresholds;
	const store = deps.observedStore ?? observedSnapshots;

	return {
		id: "opencode-go",
		label: "OpenCode Go",
		async fetchQuota(signal?: AbortSignal): Promise<ProviderQuotaSnapshot> {
			const now = nowFn();
			const piAuth = await safeReadJson(readFileFn, resolveAuthPath(home, env));
			const auth = extractOpenCodeGoKey(piAuth, env);
			if (!auth) {
				const observed = store.get("opencode-go") ?? store.get("opencode");
				if (observed) return { ...observed, providerId: "opencode-go", label: "OpenCode Go" };
				return {
					providerId: "opencode-go",
					label: "OpenCode Go",
					state: "unauthenticated",
					windows: [],
					fetchedAt: now,
				};
			}

			const endpoint = env.OPENCODE_GO_USAGE_URL || "https://opencode.ai/zen/go/v1/usage";
			try {
				const res = await fetchWithTimeout(
					fetchFn,
					endpoint,
					{
						method: "GET",
						headers: {
							Authorization: `Bearer ${auth.token}`,
							Accept: "application/json",
						},
						signal,
					},
					timeoutMs,
				);

				const headerWindows = parseRateLimitHeaders(res.headers as HeaderInput, now, thresholds);

				if (res.status === 401 || res.status === 403) {
					return {
						providerId: "opencode-go",
						label: "OpenCode Go",
						state: "unauthenticated",
						windows: headerWindows,
						fetchedAt: now,
						error: `HTTP ${res.status}`,
						source: auth.source,
					};
				}

				if (res.status === 404 || res.status === 501) {
					return {
						providerId: "opencode-go",
						label: "OpenCode Go",
						state: headerWindows.length > 0 ? "live" : "unsupported",
						windows: headerWindows,
						fetchedAt: now,
						source: auth.source,
					};
				}

				if (!res.ok) {
					return {
						providerId: "opencode-go",
						label: "OpenCode Go",
						state: "error",
						windows: headerWindows,
						fetchedAt: now,
						error: `HTTP ${res.status}`,
						source: auth.source,
					};
				}

				const data = (res.json ? await res.json() : {}) as Record<string, unknown>;
				const usageRoot =
					data.usage && typeof data.usage === "object"
						? (data.usage as Record<string, unknown>)
						: data;
				const windows: QuotaWindow[] = [];
				const specs: Array<[string, string, string]> = [
					["rolling", "5h", "5h"],
					["weekly", "weekly", "weekly"],
					["monthly", "monthly", "monthly"],
				];
				for (const [key, id, label] of specs) {
					const raw = usageRoot[key];
					if (!raw || typeof raw !== "object") continue;
					const rec = raw as Record<string, unknown>;
					let rem =
						parseRemainingPercent(rec.remainingPercent ?? rec.remaining_percent) ??
						parseRemainingFraction(rec.remainingFraction ?? rec.remaining_fraction) ??
						parsePercentUtilization(rec.percent ?? rec.utilization);
					if (rem == null && typeof rec.status === "string" && rec.status.toLowerCase() === "exhausted") {
						rem = 0;
					}
					if (rem == null) continue;
					windows.push({
						id,
						label,
						remainingPercent: rem,
						resetsAt: parseResetTimestamp(rec.resetsAt ?? rec.resets_at ?? rec.reset_at ?? rec.resetTime ?? rec.reset_time ?? rec.resetInSec ?? rec.reset_in_sec ?? rec.reset_after_seconds, now),
						severity: classifyQuotaSeverity(rem, thresholds),
					});
				}

				const finalWindows = windows.length > 0 ? windows : headerWindows;
				return {
					providerId: "opencode-go",
					label: "OpenCode Go",
					state: finalWindows.length > 0 ? "live" : "unsupported",
					windows: finalWindows,
					fetchedAt: now,
					source: "opencode.ai/zen/go/v1/usage",
				};
			} catch (err) {
				return {
					providerId: "opencode-go",
					label: "OpenCode Go",
					state: "error",
					windows: [],
					fetchedAt: now,
					error: isAbortOrTimeoutError(err)
						? "Request timed out"
						: err instanceof Error
							? err.message
							: String(err),
					source: auth.source,
				};
			}
		},
	};
}

// ============================================================================
// Active Harness/Provider Quota Selection & 5h Window Helpers
// ============================================================================

export function shortQuotaProviderLabel(providerId: string, label: string): string {
	const idLower = providerId.toLowerCase();
	const cleanLabel = stripForcedBg(sanitizeTerminalLine(label)).trim();
	const labelLower = cleanLabel.toLowerCase();
	if (idLower === "antigravity" || labelLower === "antigravity") return "AGY";
	if (idLower === "opencode-go" || labelLower === "opencode go" || labelLower === "opencode-go") return "Go";
	if (idLower === "claude" || labelLower === "claude") return "Claude";
	if (idLower === "codex" || labelLower === "codex") return "Codex";
	return visibleWidth(cleanLabel) > 6 ? truncateToWidth(cleanLabel, 3, "") : cleanLabel;
}

/**
 * Maps the active Pi harness/provider and model ID to the corresponding quota adapter providerId.
 * Harness/provider takes priority over model name (e.g. Claude running via Antigravity maps to "antigravity").
 */
export function resolveQuotaProviderId(
	provider?: string,
	modelId?: string,
): string | undefined {
	const p = (provider ?? "").trim().toLowerCase();
	const m = (modelId ?? "").trim().toLowerCase();

	if (p) {
		if (p.includes("antigravity") || p === "agy" || p.startsWith("agy-") || p.startsWith("agy/")) {
			return "antigravity";
		}
		if (p === "opencode-go" || p === "opencode_go" || p === "opencode") {
			return "opencode-go";
		}
		if (p === "anthropic" || p === "claude" || p.startsWith("claude-")) {
			return "claude";
		}
		if (p === "openai-codex" || p === "codex" || p === "openai" || p === "chatgpt") {
			return "codex";
		}
		return p;
	}

	if (m) {
		if (m.startsWith("antigravity/") || m.startsWith("agy/") || m.includes("gemini-4-") || m.includes("orchestrator")) {
			return "antigravity";
		}
		if (m.startsWith("opencode-go/") || m.startsWith("opencode/")) {
			return "opencode-go";
		}
		if (m.includes("claude") || m.includes("opus") || m.includes("sonnet") || m.includes("haiku")) {
			return "claude";
		}
		if (m.includes("codex") || m.startsWith("gpt-") || /^o[134](?:-|$)/.test(m)) {
			return "codex";
		}
	}
	return undefined;
}

export interface ActiveFiveHourQuotaSelection {
	snapshot: ProviderQuotaSnapshot;
	window: QuotaWindow;
	shortLabel: string;
}

/**
 * Selects the matching live/cached provider's 5-hour quota window for the active harness & model.
 * For Antigravity, distinguishes between the Gemini 5h bucket and the 3P (Claude/GPT) 5h bucket.
 */
export function pickActiveFiveHourQuota(
	snapshots: readonly ProviderQuotaSnapshot[],
	opts?: { provider?: string; modelId?: string },
): ActiveFiveHourQuotaSelection | null {
	const activeSnaps = snapshots.filter(
		(s) =>
			(s.state === "live" || s.state === "cached") &&
			(s.windows.some((w) => w.remainingPercent != null) ||
				(s.modelBuckets?.some((b) => b.remainingPercent != null) ?? false)),
	);
	if (activeSnaps.length === 0) return null;

	const targetProviderId = resolveQuotaProviderId(opts?.provider, opts?.modelId);
	let snap: ProviderQuotaSnapshot | undefined;
	if (targetProviderId) {
		snap = activeSnaps.find((s) => s.providerId.toLowerCase() === targetProviderId);
		if (!snap) return null;
	} else {
		snap = activeSnaps[0];
	}
	if (!snap) return null;

	// For Antigravity, pick the exact model group's 5h bucket (Gemini vs Claude/GPT) when available
	const modelLower = (opts?.modelId ?? "").toLowerCase();
	if (snap.providerId === "antigravity" && snap.modelBuckets && snap.modelBuckets.length > 0 && modelLower) {
		const isThirdParty = /claude|opus|sonnet|haiku|gpt|codex|o[134]/.test(modelLower);
		const isGemini = /gemini|orchestrator/.test(modelLower);
		const fiveHourBuckets = snap.modelBuckets.filter(
			(b) =>
				b.remainingPercent != null &&
				((b.tier ?? "").toLowerCase() === "5h" ||
					b.modelId.toLowerCase().includes("5h") ||
					(b.label ?? "").toLowerCase().includes("5h")),
		);
		let matchedBucket: ModelQuotaBucket | undefined;
		if (isThirdParty) {
			matchedBucket = fiveHourBuckets.find((b) =>
				/3p|claude|gpt/i.test(`${b.modelId} ${b.label ?? ""}`),
			);
		} else if (isGemini) {
			matchedBucket = fiveHourBuckets.find((b) =>
				/gemini/i.test(`${b.modelId} ${b.label ?? ""}`),
			);
		}
		if (matchedBucket && matchedBucket.remainingPercent != null) {
			return {
				snapshot: snap,
				window: {
					id: "5h",
					label: "5h",
					remainingPercent: matchedBucket.remainingPercent,
					resetsAt: matchedBucket.resetsAt,
					severity: matchedBucket.severity,
				},
				shortLabel: shortQuotaProviderLabel(snap.providerId, snap.label),
			};
		}
	}

	const validWindows = snap.windows.filter((w) => w.remainingPercent != null);
	if (validWindows.length === 0) return null;

	const fiveHourWin =
		validWindows.find((w) => /^(?:5h|five[- ]?hour|rolling)$/i.test(w.id) || /^(?:5h|five[- ]?hour|rolling)$/i.test(w.label)) ??
		validWindows.find((w) => /5h|rolling|session/i.test(`${w.id} ${w.label}`)) ??
		validWindows.reduce((a, b) =>
			(a.remainingPercent ?? 100) <= (b.remainingPercent ?? 100) ? a : b,
		);

	return {
		snapshot: snap,
		window: fiveHourWin,
		shortLabel: shortQuotaProviderLabel(snap.providerId, snap.label),
	};
}

// ============================================================================
// Warnings & Compact Status Bar Formatting
// ============================================================================

export function getQuotaWarnings(
	snapshots: readonly ProviderQuotaSnapshot[],
	thresholds?: Partial<QuotaThresholds>,
	now = Date.now(),
): QuotaWarning[] {
	const warnings: QuotaWarning[] = [];
	for (const snap of snapshots) {
		if (snap.state !== "live" && snap.state !== "cached") continue;
		for (const win of snap.windows) {
			if (win.remainingPercent == null) continue;
			const severity = classifyQuotaSeverity(win.remainingPercent, thresholds);
			if (severity === "warning" || severity === "critical" || severity === "exhausted") {
				const reset = formatResetCountdown(win.resetsAt, now);
				const resetPart = reset ? `, resets in ${reset}` : "";
				const pct = Math.round(win.remainingPercent);
				const msg =
					severity === "exhausted"
						? `${snap.label} ${win.label} quota exhausted (0% left${resetPart})`
						: `${snap.label} ${win.label} quota ${severity} (${pct}% left${resetPart})`;
				warnings.push({
					providerId: snap.providerId,
					providerLabel: snap.label,
					windowId: win.id,
					windowLabel: win.label,
					severity,
					remainingPercent: win.remainingPercent,
					resetsAt: win.resetsAt,
					message: msg,
				});
			}
		}
	}
	const rank: Record<QuotaWarning["severity"], number> = {
		exhausted: 0,
		critical: 1,
		warning: 2,
	};
	warnings.sort((a, b) => rank[a.severity] - rank[b.severity] || a.remainingPercent - b.remainingPercent);
	return warnings;
}

export function formatCompactQuotaIndicator(
	snapshots: readonly ProviderQuotaSnapshot[],
	maxWidth = 60,
): string {
	if (!Number.isFinite(maxWidth) || maxWidth <= 0) return "";
	const safeMaxWidth = Math.floor(maxWidth);
	const parts: string[] = [];
	for (const snap of snapshots) {
		if (snap.state !== "live" && snap.state !== "cached") continue;
		const validWindows = snap.windows.filter((w) => w.remainingPercent != null);
		if (validWindows.length === 0) continue;
		const primary = validWindows.reduce((a, b) =>
			(a.remainingPercent ?? 100) <= (b.remainingPercent ?? 100) ? a : b,
		);
		const pct = Math.round(primary.remainingPercent ?? 0);
		const tag =
			primary.severity === "exhausted"
				? "!"
				: primary.severity === "critical"
					? "!"
					: primary.severity === "warning"
						? "~"
						: "";
		const cleanWinLabel = stripForcedBg(sanitizeTerminalLine(primary.label)).trim();
		const shortName = shortQuotaProviderLabel(snap.providerId, snap.label);
		parts.push(`${shortName} ${cleanWinLabel}:${pct}%${tag}`);
	}
	if (parts.length === 0) return "";
	const safeJoined = stripForcedBg(sanitizeTerminalLine(parts.join(" · ")));
	if (visibleWidth(safeJoined) <= safeMaxWidth) return safeJoined;
	const clipped =
		safeMaxWidth <= 1
			? truncateToWidth(safeJoined, safeMaxWidth, "")
			: truncateToWidth(safeJoined, safeMaxWidth, "…");
	return clipped.replace(/\x1b\[0m/g, "");
}

// ============================================================================
// QuotaTracker (Non-blocking Poller + Backoff + Stale-While-Revalidate Cache)
// ============================================================================

export interface QuotaTrackerOptions {
	adapters?: QuotaProviderAdapter[];
	thresholds?: Partial<QuotaThresholds>;
	timeoutMs?: number;
	baseBackoffMs?: number;
	maxBackoffMs?: number;
	nowFn?: () => number;
}

interface ProviderRuntimeState {
	inFlight: Promise<ProviderQuotaSnapshot> | null;
	controller: AbortController | null;
	consecutiveFailures: number;
	nextAllowedFetchAt: number;
}

export class QuotaTracker {
	private readonly adapters = new Map<string, QuotaProviderAdapter>();
	private readonly snapshots = new Map<string, ProviderQuotaSnapshot>();
	private readonly observedSnapshots = new Map<string, ProviderQuotaSnapshot>();
	private readonly runtime = new Map<string, ProviderRuntimeState>();
	private readonly listeners = new Set<(snapshots: ProviderQuotaSnapshot[]) => void>();
	private readonly thresholds: QuotaThresholds;
	private readonly timeoutMs: number;
	private readonly baseBackoffMs: number;
	private readonly maxBackoffMs: number;
	private readonly nowFn: () => number;
	private pollTimer: ReturnType<typeof setInterval> | null = null;
	private polling = false;

	constructor(options: QuotaTrackerOptions = {}) {
		this.thresholds = resolveThresholds(options.thresholds);
		this.timeoutMs =
			typeof options.timeoutMs === "number" && Number.isFinite(options.timeoutMs) && options.timeoutMs > 0
				? options.timeoutMs
				: 8000;
		this.baseBackoffMs =
			typeof options.baseBackoffMs === "number" && Number.isFinite(options.baseBackoffMs) && options.baseBackoffMs > 0
				? options.baseBackoffMs
				: 5000;
		this.maxBackoffMs =
			typeof options.maxBackoffMs === "number" && Number.isFinite(options.maxBackoffMs) && options.maxBackoffMs > 0
				? options.maxBackoffMs
				: 300_000;
		this.nowFn = options.nowFn ?? Date.now;

		const initialAdapters = options.adapters ?? [
			createClaudeQuotaAdapter({
				thresholds: this.thresholds,
				timeoutMs: this.timeoutMs,
				nowFn: this.nowFn,
				observedStore: this.observedSnapshots,
			}),
			createAntigravityQuotaAdapter({
				thresholds: this.thresholds,
				timeoutMs: this.timeoutMs,
				nowFn: this.nowFn,
				observedStore: this.observedSnapshots,
			}),
			createCodexQuotaAdapter({
				thresholds: this.thresholds,
				timeoutMs: this.timeoutMs,
				nowFn: this.nowFn,
				observedStore: this.observedSnapshots,
			}),
		];
		for (const adapter of initialAdapters) {
			this.registerAdapter(adapter);
		}
	}

	registerAdapter(adapter: QuotaProviderAdapter): void {
		this.adapters.set(adapter.id, adapter);
		if (!this.runtime.has(adapter.id)) {
			this.runtime.set(adapter.id, {
				inFlight: null,
				controller: null,
				consecutiveFailures: 0,
				nextAllowedFetchAt: 0,
			});
		}
	}

	getThresholds(): QuotaThresholds {
		return { ...this.thresholds };
	}

	getSnapshots(): ProviderQuotaSnapshot[] {
		const ordered: ProviderQuotaSnapshot[] = [];
		const seen = new Set<string>();
		for (const id of this.adapters.keys()) {
			const snap = this.snapshots.get(id);
			if (snap) {
				ordered.push(snap);
				seen.add(id);
			}
		}
		for (const [id, snap] of this.snapshots.entries()) {
			if (!seen.has(id)) ordered.push(snap);
		}
		return ordered;
	}

	getSnapshot(providerId: string): ProviderQuotaSnapshot | undefined {
		return this.snapshots.get(providerId);
	}

	onUpdate(listener: (snapshots: ProviderQuotaSnapshot[]) => void): () => void {
		this.listeners.add(listener);
		return () => {
			this.listeners.delete(listener);
		};
	}

	private emit(): void {
		const list = this.getSnapshots();
		for (const listener of this.listeners) {
			try {
				listener(list);
			} catch {
				// isolate subscriber errors
			}
		}
	}

	recordObservedRateLimit(
		providerId: string,
		headers: HeaderInput,
		label?: string,
	): ProviderQuotaSnapshot | null {
		const now = this.nowFn();
		const windows = parseRateLimitHeaders(headers, now, this.thresholds);
		if (windows.length === 0) return null;
		const snap: ProviderQuotaSnapshot = {
			providerId,
			label: label ?? this.adapters.get(providerId)?.label ?? providerId,
			state: "live",
			windows,
			fetchedAt: now,
			source: "response-headers",
		};
		this.observedSnapshots.set(providerId, snap);
		this.snapshots.set(providerId, snap);
		this.emit();
		return snap;
	}

	async refreshProvider(providerId: string, opts?: { force?: boolean }): Promise<ProviderQuotaSnapshot> {
		const adapter = this.adapters.get(providerId);
		const now = this.nowFn();
		if (!adapter) {
			return {
				providerId,
				label: providerId,
				state: "unsupported",
				windows: [],
				fetchedAt: now,
				error: "Unknown provider",
			};
		}

		const rt = this.runtime.get(providerId) ?? {
			inFlight: null,
			controller: null,
			consecutiveFailures: 0,
			nextAllowedFetchAt: 0,
		};
		this.runtime.set(providerId, rt);

		// Concurrency guard: share in-flight promise
		if (rt.inFlight) {
			return rt.inFlight;
		}

		// Respect backoff unless forced
		if (!opts?.force && rt.nextAllowedFetchAt > now) {
			const existing = this.snapshots.get(providerId);
			if (existing) return existing;
		}

		const run = (async (): Promise<ProviderQuotaSnapshot> => {
			const controller = new AbortController();
			rt.controller = controller;
			const timer = setTimeout(() => controller.abort(), Math.max(50, this.timeoutMs));
			(timer as { unref?: () => void }).unref?.();
			const isStopped = () => controller.signal.aborted && controller.signal.reason === "stopped";
			try {
				const fresh = await adapter.fetchQuota(controller.signal);
				if (isStopped()) {
					return this.snapshots.get(providerId) ?? fresh;
				}
				if (fresh.state === "error") {
					rt.consecutiveFailures += 1;
					const backoff = Math.min(
						this.maxBackoffMs,
						this.baseBackoffMs * 2 ** (rt.consecutiveFailures - 1),
					);
					rt.nextAllowedFetchAt = this.nowFn() + backoff;

					// Stale-while-revalidate: preserve last live/cached snapshot if available
					const prev = this.snapshots.get(providerId);
					if (prev && (prev.state === "live" || prev.state === "cached") && prev.windows.length > 0) {
						const stale: ProviderQuotaSnapshot = {
							...prev,
							state: "cached",
							error: fresh.error,
						};
						this.snapshots.set(providerId, stale);
						this.emit();
						return stale;
					}
					this.snapshots.set(providerId, fresh);
					this.emit();
					return fresh;
				}

				rt.consecutiveFailures = 0;
				rt.nextAllowedFetchAt = 0;
				this.snapshots.set(providerId, fresh);
				this.emit();
				return fresh;
			} catch (err) {
				if (isStopped()) {
					return (
						this.snapshots.get(providerId) ?? {
							providerId,
							label: adapter.label,
							state: "unsupported",
							windows: [],
							fetchedAt: this.nowFn(),
						}
					);
				}
				rt.consecutiveFailures += 1;
				const backoff = Math.min(
					this.maxBackoffMs,
					this.baseBackoffMs * 2 ** (rt.consecutiveFailures - 1),
				);
				rt.nextAllowedFetchAt = this.nowFn() + backoff;
				const errorMsg = isAbortOrTimeoutError(err)
					? "Request timed out"
					: err instanceof Error
						? err.message
						: String(err);

				const prev = this.snapshots.get(providerId);
				if (prev && (prev.state === "live" || prev.state === "cached") && prev.windows.length > 0) {
					const stale: ProviderQuotaSnapshot = {
						...prev,
						state: "cached",
						error: errorMsg,
					};
					this.snapshots.set(providerId, stale);
					this.emit();
					return stale;
				}

				const failed: ProviderQuotaSnapshot = {
					providerId,
					label: adapter.label,
					state: "error",
					windows: [],
					fetchedAt: this.nowFn(),
					error: errorMsg,
				};
				this.snapshots.set(providerId, failed);
				this.emit();
				return failed;
			} finally {
				clearTimeout(timer);
				if (rt.controller === controller) {
					rt.controller = null;
				}
				rt.inFlight = null;
			}
		})();

		rt.inFlight = run;
		return run;
	}

	async refreshAll(opts?: { force?: boolean }): Promise<ProviderQuotaSnapshot[]> {
		const ids = Array.from(this.adapters.keys());
		await Promise.all(ids.map((id) => this.refreshProvider(id, opts)));
		return this.getSnapshots();
	}

	startPolling(intervalMs = 60_000): void {
		this.stopPolling();
		this.polling = true;
		// Fire initial non-blocking refresh
		void this.refreshAll();
		const safeInterval = Number.isFinite(intervalMs) && intervalMs > 0 ? Math.max(100, intervalMs) : 60_000;
		this.pollTimer = setInterval(() => {
			if (!this.polling) return;
			void this.refreshAll();
		}, safeInterval);
		if (typeof (this.pollTimer as { unref?: () => void }).unref === "function") {
			(this.pollTimer as { unref: () => void }).unref();
		}
	}

	stopPolling(): void {
		this.polling = false;
		if (this.pollTimer) {
			clearInterval(this.pollTimer);
			this.pollTimer = null;
		}
		for (const rt of this.runtime.values()) {
			if (rt.controller && !rt.controller.signal.aborted) {
				rt.controller.abort("stopped");
			}
			rt.controller = null;
		}
	}

	isPolling(): boolean {
		return this.polling;
	}

	getBackoffInfo(providerId: string): { consecutiveFailures: number; nextAllowedFetchAt: number } {
		const rt = this.runtime.get(providerId);
		return {
			consecutiveFailures: rt?.consecutiveFailures ?? 0,
			nextAllowedFetchAt: rt?.nextAllowedFetchAt ?? 0,
		};
	}
}
