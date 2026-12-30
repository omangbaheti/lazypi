import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import { sanitizeTerminalLine, stripForcedBg } from "./ansi.ts";
import { resolveAgentDir } from "./persistence.ts";

export type QuotaSeverity = "ok" | "warning" | "critical" | "exhausted" | "unknown";
export type ProviderQuotaState = "live" | "cached" | "unsupported" | "unauthenticated" | "error";

export interface QuotaWindow {
	id: string; label: string; remainingPercent: number | null; used?: number; limit?: number;
	unit?: string; resetsAt?: number; severity: QuotaSeverity;
}
export interface ModelQuotaBucket {
	modelId: string; label?: string; tier?: string; remainingPercent: number | null; resetsAt?: number; severity: QuotaSeverity;
}
export interface ProviderQuotaSnapshot {
	providerId: string; label: string; state: ProviderQuotaState; windows: QuotaWindow[];
	modelBuckets?: ModelQuotaBucket[]; fetchedAt: number; error?: string; source?: string;
}
export interface QuotaThresholds { warningPercent: number; criticalPercent: number; }

export const DEFAULT_QUOTA_THRESHOLDS: Readonly<QuotaThresholds> = { warningPercent: 25, criticalPercent: 10 };

export type FetchLike = (
	input: string,
	init?: { method?: string; headers?: Record<string, string>; signal?: AbortSignal },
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
	options?: { env?: NodeJS.ProcessEnv; timeout?: number; signal?: AbortSignal; maxBuffer?: number },
) => Promise<{ stdout: string; stderr?: string }>;

export interface QuotaAdapterDeps {
	fetchFn?: FetchLike; readFileFn?: ReadFileLike; execFileFn?: ExecFileLike; env?: NodeJS.ProcessEnv;
	nowFn?: () => number; homeDir?: string; timeoutMs?: number; thresholds?: Partial<QuotaThresholds>;
	observedStore?: Map<string, ProviderQuotaSnapshot>;
}
export interface QuotaProviderAdapter { readonly id: string; readonly label: string; fetchQuota(signal?: AbortSignal): Promise<ProviderQuotaSnapshot>; }
export interface QuotaWarning {
	providerId: string; providerLabel: string; windowId: string; windowLabel: string;
	severity: Exclude<QuotaSeverity, "ok" | "unknown">; remainingPercent: number; resetsAt?: number; message: string;
}

export type HeaderInput =
	| Headers
	| Record<string, string | number | readonly string[] | undefined>
	| Iterable<[string, string]>;

type Obj = Record<string, unknown>;
type BodyResult = { windows: QuotaWindow[]; modelBuckets?: ModelQuotaBucket[] };

const isObj = (v: unknown): v is Obj => v !== null && typeof v === "object";
const str = (v: unknown): string | undefined => (typeof v === "string" && v ? v : undefined);
const trimStr = (v: unknown): string | undefined => (typeof v === "string" && v.trim() ? v.trim() : undefined);
const posNum = (v: unknown, fb: number): number => (typeof v === "number" && Number.isFinite(v) && v > 0 ? v : fb);
const firstProp = (rec: Obj | null | undefined, keys: readonly string[]): unknown => {
	if (!rec) return undefined;
	for (const k of keys) if (rec[k] != null) return rec[k];
	return undefined;
};
const firstStr = (rec: Obj | null | undefined, keys: readonly string[]): string | undefined => {
	if (!rec) return undefined;
	for (const k of keys) if (typeof rec[k] === "string" && rec[k]) return rec[k];
	return undefined;
};
const objAt = (rec: Obj | null | undefined, keys: readonly string[]): Obj | undefined => {
	if (!rec) return undefined;
	for (const k of keys) if (isObj(rec[k])) return rec[k];
	return undefined;
};
const safeParseObj = (raw: string): Obj | null => {
	try {
		const parsed = JSON.parse(raw);
		return isObj(parsed) ? parsed : null;
	} catch {
		return null;
	}
};
const isAbortOrTimeout = (err: unknown): boolean =>
	isObj(err) && (err.name === "AbortError" || err.name === "TimeoutError" || /timeout|aborted/i.test(String(err.message ?? "")));
const errText = (err: unknown): string =>
	isAbortOrTimeout(err) ? "Request timed out" : err instanceof Error ? err.message : String(err);

const resolveThresholds = (t?: Partial<QuotaThresholds>): QuotaThresholds => ({
	warningPercent: typeof t?.warningPercent === "number" && Number.isFinite(t.warningPercent) ? t.warningPercent : DEFAULT_QUOTA_THRESHOLDS.warningPercent,
	criticalPercent: typeof t?.criticalPercent === "number" && Number.isFinite(t.criticalPercent) ? t.criticalPercent : DEFAULT_QUOTA_THRESHOLDS.criticalPercent,
});

export const clampPercent = (value: number): number =>
	Number.isFinite(value) ? Math.max(0, Math.min(100, Math.round(value * 10) / 10)) : 0;

export function classifyQuotaSeverity(remainingPercent: number | null | undefined, thresholds?: Partial<QuotaThresholds>): QuotaSeverity {
	if (remainingPercent == null || !Number.isFinite(remainingPercent)) return "unknown";
	const { warningPercent, criticalPercent } = resolveThresholds(thresholds);
	return remainingPercent <= 0 ? "exhausted" : remainingPercent <= criticalPercent ? "critical" : remainingPercent <= warningPercent ? "warning" : "ok";
}

export function formatResetCountdown(resetsAt: number | undefined, now = Date.now()): string {
	if (resetsAt == null || !Number.isFinite(resetsAt)) return "";
	const diffMs = resetsAt - now;
	if (diffMs <= 0) return "now";
	const minsTotal = Math.ceil(diffMs / 60_000);
	if (minsTotal < 60) return `${minsTotal}m`;
	const hrsTotal = Math.floor(minsTotal / 60);
	const mins = minsTotal % 60;
	if (hrsTotal < 24) return mins > 0 ? `${hrsTotal}h ${mins}m` : `${hrsTotal}h`;
	const days = Math.floor(hrsTotal / 24);
	const hrs = hrsTotal % 24;
	return hrs > 0 ? `${days}d ${hrs}h` : `${days}d`;
}

export function normalizeHeaders(headers: HeaderInput | undefined): Record<string, string> {
	const out: Record<string, string> = {};
	if (!headers) return out;
	if (typeof (headers as Headers).forEach === "function" && typeof (headers as Headers).get === "function") {
		(headers as Headers).forEach((v, k) => (out[k.toLowerCase()] = v));
		return out;
	}
	if (Symbol.iterator in Object(headers)) {
		for (const [k, v] of headers as Iterable<[string, string]>) if (typeof k === "string" && typeof v === "string") out[k.toLowerCase()] = v;
		return out;
	}
	for (const [k, v] of Object.entries(headers as Obj)) {
		if (v != null) out[k.toLowerCase()] = Array.isArray(v) ? String(v[0] ?? "") : String(v);
	}
	return out;
}

const DURATION_RE = /^(?:(\d+)d)?(?:(\d+)h)?(?:(\d+)m(?!s))?(?:(\d+(?:\.\d+)?)s)?(?:(\d+)ms)?$/i;

export function parseResetTimestamp(raw: unknown, now = Date.now()): number | undefined {
	if (raw == null) return undefined;
	if (typeof raw === "number" && Number.isFinite(raw)) {
		if (raw <= 0) return undefined;
		return raw < 10_000_000 ? now + raw * 1000 : raw < 1_000_000_000_000 ? raw * 1000 : raw;
	}
	if (typeof raw !== "string") return undefined;
	const trimmed = raw.trim();
	if (!trimmed) return undefined;
	if (/^\d+(\.\d+)?$/.test(trimmed)) return parseResetTimestamp(Number(trimmed), now);
	const m = trimmed.match(DURATION_RE);
	if (m && m[0].length > 0 && (m[1] || m[2] || m[3] || m[4] || m[5])) {
		const totalMs = ((((+m[1] || 0) * 24 + (+m[2] || 0)) * 60 + (+m[3] || 0)) * 60 + (+m[4] || 0)) * 1000 + (+m[5] || 0);
		if (totalMs >= 0) return now + totalMs;
	}
	const parsed = Date.parse(trimmed);
	return Number.isFinite(parsed) ? parsed : undefined;
}

async function safeReadJson(readFileFn: ReadFileLike, filePath: string): Promise<Obj | null> {
	try {
		return safeParseObj(await readFileFn(filePath, "utf8"));
	} catch {
		return null;
	}
}

const execFileAsync = promisify(execFile);
const defaultReadFile: ReadFileLike = (p, enc = "utf8") => readFile(p, enc);
const defaultFetch: FetchLike = (input, init) => fetch(input, init) as ReturnType<FetchLike>;
const defaultExecFile: ExecFileLike = async (file, args, options) => {
	const res = await execFileAsync(file, [...args], {
		env: options?.env,
		timeout: options?.timeout,
		signal: options?.signal,
		maxBuffer: options?.maxBuffer ?? 1024 * 1024,
		windowsHide: true,
	});
	return { stdout: String(res.stdout ?? ""), stderr: String(res.stderr ?? "") };
};

async function fetchWithTimeout(
	fetchFn: FetchLike,
	url: string,
	init: { method?: string; headers?: Record<string, string>; signal?: AbortSignal },
	timeoutMs: number,
): ReturnType<FetchLike> {
	const controller = new AbortController();
	const onAbort = () => controller.abort();
	if (init.signal) {
		if (init.signal.aborted) controller.abort();
		else init.signal.addEventListener("abort", onAbort, { once: true });
	}
	const timer = setTimeout(() => controller.abort(), Math.max(50, posNum(timeoutMs, 8000)));
	(timer as { unref?: () => void }).unref?.();
	try {
		return await fetchFn(url, { ...init, signal: controller.signal });
	} finally {
		clearTimeout(timer);
		init.signal?.removeEventListener("abort", onAbort);
	}
}

const resolveAuthPath = (home: string, env: Record<string, string | undefined>): string =>
	env !== process.env
		? join(env.PI_CODING_AGENT_DIR || join(home, ".pi", "agent"), "auth.json")
		: join(resolveAgentDir(home), "auth.json");

const numNonNeg = (raw: unknown): number | null => (typeof raw === "number" && Number.isFinite(raw) && raw >= 0 ? raw : null);
const remPct = (raw: unknown): number | null => {
	const n = numNonNeg(raw);
	return n === null ? null : clampPercent(n);
};
const remFrac = (raw: unknown): number | null => {
	const n = numNonNeg(raw);
	return n === null ? null : clampPercent(n * 100);
};
const usedPct = (raw: unknown): number | null => {
	const n = numNonNeg(raw);
	return n === null ? null : clampPercent(100 - n);
};
function usedFrac(raw: unknown): number | null {
	if (raw == null || (typeof raw === "string" && raw.trim() === "")) return null;
	const n = typeof raw === "number" ? raw : Number(raw);
	return !Number.isFinite(n) || n < 0 ? null : clampPercent(100 - (n <= 1 ? n * 100 : n));
}

const makeWin = (id: string, label: string, remainingPercent: number | null, resetsAt: number | undefined, thresholds?: Partial<QuotaThresholds>, extra?: { used?: number; limit?: number; unit?: string }): QuotaWindow =>
	({ id, label, remainingPercent, ...extra, resetsAt, severity: classifyQuotaSeverity(remainingPercent, thresholds) });
const makeBucket = (modelId: string, label: string, remainingPercent: number | null, resetsAt: number | undefined, thresholds?: Partial<QuotaThresholds>, tier?: string): ModelQuotaBucket =>
	({ modelId, label, tier, remainingPercent, resetsAt, severity: classifyQuotaSeverity(remainingPercent, thresholds) });

function makeSnap(
	providerId: string,
	label: string,
	state: ProviderQuotaState,
	fetchedAt: number,
	opts?: { windows?: QuotaWindow[]; modelBuckets?: ModelQuotaBucket[]; error?: string; source?: string },
): ProviderQuotaSnapshot {
	const snap: ProviderQuotaSnapshot = { providerId, label, state, windows: opts?.windows ?? [], fetchedAt };
	if (opts?.modelBuckets?.length) snap.modelBuckets = opts.modelBuckets;
	if (opts?.error !== undefined) snap.error = opts.error;
	if (opts?.source !== undefined) snap.source = opts.source;
	return snap;
}

function parseKeyedWindows(
	root: Obj,
	specs: ReadonlyArray<readonly [string, string, string]>,
	remOf: (rec: Obj) => number | null,
	resetKeys: readonly string[],
	now: number,
	thresholds?: Partial<QuotaThresholds>,
): QuotaWindow[] {
	const windows: QuotaWindow[] = [];
	for (const [key, id, label] of specs) {
		const rec = root[key];
		if (!isObj(rec)) continue;
		const rem = remOf(rec);
		if (rem != null) windows.push(makeWin(id, label, rem, parseResetTimestamp(firstProp(rec, resetKeys), now), thresholds));
	}
	return windows;
}

const UNIFIED_HEADER_SPECS: ReadonlyArray<readonly [string, string, string, string]> = [
	["5h", "5h", "anthropic-ratelimit-unified-5h-utilization", "anthropic-ratelimit-unified-5h-reset"],
	["weekly", "weekly", "anthropic-ratelimit-unified-7d-utilization", "anthropic-ratelimit-unified-7d-reset"],
];

const RATIO_HEADER_SPECS: ReadonlyArray<readonly [string, string, string, string, string, string]> = [
	["anthropic-requests", "requests", "anthropic-ratelimit-requests-remaining", "anthropic-ratelimit-requests-limit", "anthropic-ratelimit-requests-reset", "req"],
	["anthropic-tokens", "tokens", "anthropic-ratelimit-tokens-remaining", "anthropic-ratelimit-tokens-limit", "anthropic-ratelimit-tokens-reset", "tok"],
	["anthropic-input-tokens", "input tok", "anthropic-ratelimit-input-tokens-remaining", "anthropic-ratelimit-input-tokens-limit", "anthropic-ratelimit-input-tokens-reset", "tok"],
	["requests", "requests", "x-ratelimit-remaining-requests", "x-ratelimit-limit-requests", "x-ratelimit-reset-requests", "req"],
	["tokens", "tokens", "x-ratelimit-remaining-tokens", "x-ratelimit-limit-tokens", "x-ratelimit-reset-tokens", "tok"],
	["rate-limit", "session", "ratelimit-remaining", "ratelimit-limit", "ratelimit-reset", "req"],
	["x-rate-limit", "session", "x-ratelimit-remaining", "x-ratelimit-limit", "x-ratelimit-reset", "req"],
];

export function parseRateLimitHeaders(headers: HeaderInput | undefined, now = Date.now(), thresholds?: Partial<QuotaThresholds>): QuotaWindow[] {
	const h = normalizeHeaders(headers);
	const windows: QuotaWindow[] = [];
	for (const [id, label, utilKey, resetKey] of UNIFIED_HEADER_SPECS) {
		const rem = usedFrac(h[utilKey]);
		if (rem != null) windows.push(makeWin(id, label, rem, parseResetTimestamp(h[resetKey], now), thresholds));
	}
	for (const [id, label, remKey, limKey, resetKey, unit] of RATIO_HEADER_SPECS) {
		if (h[remKey] == null || h[limKey] == null) continue;
		const rem = Number(h[remKey]);
		const lim = Number(h[limKey]);
		if (!Number.isFinite(rem) || !Number.isFinite(lim) || lim <= 0) continue;
		windows.push(makeWin(id, label, clampPercent((rem / lim) * 100), parseResetTimestamp(h[resetKey], now), thresholds, { used: Math.max(0, lim - rem), limit: lim, unit }));
	}
	return windows;
}

const observedSnapshots = new Map<string, ProviderQuotaSnapshot>();

export function recordObservedRateLimit(
	providerId: string,
	headers: HeaderInput,
	opts?: { label?: string; now?: number; thresholds?: Partial<QuotaThresholds> },
): ProviderQuotaSnapshot | null {
	const now = opts?.now ?? Date.now();
	const windows = parseRateLimitHeaders(headers, now, opts?.thresholds);
	if (!windows.length) return null;
	const snapshot = makeSnap(providerId, opts?.label ?? providerId, "live", now, { windows, source: "response-headers" });
	observedSnapshots.set(providerId, snapshot);
	return snapshot;
}

export const getObservedRateLimitSnapshot = (providerId: string): ProviderQuotaSnapshot | undefined => observedSnapshots.get(providerId);
export const clearObservedRateLimits = (): void => { observedSnapshots.clear(); };

export function createGenericHeaderQuotaAdapter(providerId: string, label: string, deps: QuotaAdapterDeps = {}): QuotaProviderAdapter {
	const nowFn = deps.nowFn ?? Date.now;
	const store = deps.observedStore ?? observedSnapshots;
	return {
		id: providerId,
		label,
		async fetchQuota(): Promise<ProviderQuotaSnapshot> {
			const observed = store.get(providerId);
			return observed ? { ...observed, label: label || observed.label } : makeSnap(providerId, label, "unsupported", nowFn(), { source: "response-headers" });
		},
	};
}

const cachedOrSnap = (
	store: Map<string, ProviderQuotaSnapshot>,
	providerId: string,
	label: string,
	alias: string,
	now: number,
	state: ProviderQuotaState,
	source?: string,
): ProviderQuotaSnapshot => {
	const observed = store.get(providerId) ?? store.get(alias);
	return observed ? { ...observed, providerId, label } : makeSnap(providerId, label, state, now, { source });
};

const resolveCtx = (deps: QuotaAdapterDeps) => ({
	fetchFn: deps.fetchFn ?? defaultFetch,
	readFileFn: deps.readFileFn ?? defaultReadFile,
	execFileFn: deps.execFileFn ?? defaultExecFile,
	env: deps.env ?? process.env,
	nowFn: deps.nowFn ?? Date.now,
	home: deps.homeDir ?? homedir(),
	timeoutMs: deps.timeoutMs ?? 8000,
	thresholds: deps.thresholds,
	store: deps.observedStore ?? observedSnapshots,
});

async function fetchHttpUsageSnapshot(opts: {
	providerId: string; label: string; fetchFn: FetchLike; timeoutMs: number; endpoint: string;
	headers: Record<string, string>; signal?: AbortSignal; now: number; thresholds?: Partial<QuotaThresholds>;
	source: string; successSource?: string; headerFallback: boolean; parseBody: (data: Obj) => BodyResult;
}): Promise<ProviderQuotaSnapshot> {
	const { providerId, label, now, source, headerFallback, thresholds } = opts;
	try {
		const res = await fetchWithTimeout(opts.fetchFn, opts.endpoint, { method: "GET", headers: opts.headers, signal: opts.signal }, opts.timeoutMs);
		const hdrWins = headerFallback ? parseRateLimitHeaders(res.headers as HeaderInput, now, thresholds) : [];
		if (res.status === 401 || res.status === 403) return makeSnap(providerId, label, "unauthenticated", now, { windows: hdrWins, error: `HTTP ${res.status}`, source });
		if (res.status === 404 || res.status === 501) return makeSnap(providerId, label, hdrWins.length ? "live" : "unsupported", now, { windows: hdrWins, source });
		if (!res.ok) return makeSnap(providerId, label, "error", now, { windows: hdrWins, error: `HTTP ${res.status}`, source });
		const parsed = opts.parseBody((res.json ? await res.json() : {}) as Obj);
		const windows = parsed.windows.length ? parsed.windows : hdrWins;
		const live = windows.length > 0 || (parsed.modelBuckets?.length ?? 0) > 0;
		return makeSnap(providerId, label, live ? "live" : "unsupported", now, { windows, modelBuckets: parsed.modelBuckets, source: opts.successSource ?? source });
	} catch (err) {
		return makeSnap(providerId, label, "error", now, { error: errText(err), source });
	}
}

interface AuthResult { token: string; isOAuth: boolean; source: string; extraHeaders?: Record<string, string>; }
interface HttpAuthAdapterSpec {
	id: string; label: string; alias: string; extraCredPath?: (home: string) => string;
	extractAuth: (extra: Obj | null, piAuth: Obj | null, env: NodeJS.ProcessEnv) => AuthResult | null;
	requireOAuth?: boolean; endpoint: (env: NodeJS.ProcessEnv) => string; headers?: Record<string, string>;
	successSource?: string; parseBody: (data: Obj, now: number, thresholds?: Partial<QuotaThresholds>) => BodyResult;
}

function createHttpAuthAdapter(spec: HttpAuthAdapterSpec, deps: QuotaAdapterDeps = {}): QuotaProviderAdapter {
	const ctx = resolveCtx(deps);
	return {
		id: spec.id,
		label: spec.label,
		async fetchQuota(signal?: AbortSignal): Promise<ProviderQuotaSnapshot> {
			const now = ctx.nowFn();
			const [extra, piAuth] = await Promise.all([
				spec.extraCredPath ? safeReadJson(ctx.readFileFn, spec.extraCredPath(ctx.home)) : Promise.resolve(null),
				safeReadJson(ctx.readFileFn, resolveAuthPath(ctx.home, ctx.env)),
			]);
			const auth = spec.extractAuth(extra, piAuth, ctx.env);
			if (!auth) return cachedOrSnap(ctx.store, spec.id, spec.label, spec.alias, now, "unauthenticated");
			if (spec.requireOAuth && !auth.isOAuth) return cachedOrSnap(ctx.store, spec.id, spec.label, spec.alias, now, "unsupported", auth.source);
			return fetchHttpUsageSnapshot({
				providerId: spec.id,
				label: spec.label,
				fetchFn: ctx.fetchFn,
				timeoutMs: ctx.timeoutMs,
				endpoint: spec.endpoint(ctx.env),
				headers: { Authorization: `Bearer ${auth.token}`, Accept: "application/json", ...auth.extraHeaders, ...spec.headers },
				signal,
				now,
				thresholds: ctx.thresholds,
				source: auth.source,
				successSource: spec.successSource,
				headerFallback: true,
				parseBody: (data) => spec.parseBody(data, now, ctx.thresholds),
			});
		},
	};
}

const RESET_KEYS = ["resets_at", "reset_at", "resetsAt", "resetAt", "reset_after_seconds"] as const;
const CODEX_RESET_KEYS = ["reset_at", "resets_at", "resetsAt", "reset_after_seconds"] as const;
const AGY_RESET_KEYS = ["resetsAt", "resetTime", "reset_time", "reset_at"] as const;
const OPENCODE_RESET_KEYS = ["resetsAt", "resets_at", "reset_at", "resetTime", "reset_time", "resetInSec", "reset_in_sec", "reset_after_seconds"] as const;
const TOKEN_KEYS = ["access", "accessToken", "token"] as const;

const CLAUDE_SPEC: HttpAuthAdapterSpec = {
	id: "claude",
	label: "Claude",
	alias: "anthropic",
	requireOAuth: true,
	extraCredPath: (home) => join(home, ".claude", ".credentials.json"),
	endpoint: (env) => env.CLAUDE_USAGE_URL || "https://api.anthropic.com/api/oauth/usage",
	headers: { "anthropic-beta": "oauth-2025-04-20" },
	extractAuth(creds, piAuth, env) {
		if (env.CLAUDE_CODE_OAUTH_TOKEN) return { token: env.CLAUDE_CODE_OAUTH_TOKEN, isOAuth: true, source: "env:CLAUDE_CODE_OAUTH_TOKEN" };
		const oauthTok = firstStr(objAt(creds, ["claudeAiOauth"]), ["accessToken"]) ?? firstStr(creds, ["accessToken"]);
		if (oauthTok) return { token: oauthTok, isOAuth: true, source: "~/.claude/.credentials.json" };
		const entry = objAt(piAuth, ["anthropic", "claude", "claude-code"]);
		const access = firstStr(entry, TOKEN_KEYS);
		if (access) return { token: access, isOAuth: entry?.type === "oauth" || access.startsWith("sk-ant-oat"), source: "~/.pi/agent/auth.json" };
		return env.ANTHROPIC_API_KEY ? { token: env.ANTHROPIC_API_KEY, isOAuth: false, source: "env:ANTHROPIC_API_KEY" } : null;
	},
	parseBody(data, now, thresholds) {
		const remOf = (rec: Obj) => remPct(rec.remaining_percent) ?? usedPct(rec.utilization);
		const windows = parseKeyedWindows(data, [["five_hour", "5h", "5h"], ["seven_day", "weekly", "weekly"]], remOf, RESET_KEYS, now, thresholds);
		const modelBuckets: ModelQuotaBucket[] = [];
		const pushBucket = (modelId: string, label: string, rec: unknown, tier?: string) => {
			if (!isObj(rec)) return;
			const rem = remOf(rec);
			if (rem != null) modelBuckets.push(makeBucket(modelId, label, rem, parseResetTimestamp(firstProp(rec, RESET_KEYS), now), thresholds, tier));
		};
		pushBucket("claude-sonnet", "Sonnet (7d)", data.seven_day_sonnet, "sonnet");
		pushBucket("claude-opus", "Opus (7d)", data.seven_day_opus, "opus");
		for (const rec of Array.isArray(data.models) ? data.models : []) {
			if (!isObj(rec)) continue;
			const modelId = String(rec.model_id ?? rec.modelId ?? rec.id ?? "");
			if (modelId) pushBucket(modelId, typeof rec.label === "string" ? rec.label : modelId, rec, typeof rec.tier === "string" ? rec.tier : undefined);
		}
		return { windows, modelBuckets };
	},
};

const CODEX_SPEC: HttpAuthAdapterSpec = {
	id: "codex",
	label: "Codex",
	alias: "openai",
	requireOAuth: true,
	extraCredPath: (home) => join(home, ".codex", "auth.json"),
	endpoint: (env) => env.CODEX_USAGE_URL || "https://chatgpt.com/backend-api/wham/usage",
	extractAuth(codexAuth, piAuth, env) {
		if (codexAuth) {
			const tokens = objAt(codexAuth, ["tokens"]);
			const tok = firstStr(tokens, ["access_token"]);
			if (tok) {
				const acct = str(tokens?.account_id);
				return { token: tok, isOAuth: true, source: "~/.codex/auth.json", extraHeaders: acct ? { "ChatGPT-Account-Id": acct } : undefined };
			}
			const key = str(codexAuth.OPENAI_API_KEY);
			if (key) return { token: key, isOAuth: false, source: "~/.codex/auth.json" };
		}
		const entry = objAt(piAuth, ["openai-codex", "codex", "openai"]);
		const access = firstStr(entry, TOKEN_KEYS);
		if (access) {
			const acct = str(entry?.accountId);
			return { token: access, isOAuth: entry?.type === "oauth" || !access.startsWith("sk-"), source: "~/.pi/agent/auth.json", extraHeaders: acct ? { "ChatGPT-Account-Id": acct } : undefined };
		}
		return env.OPENAI_API_KEY ? { token: env.OPENAI_API_KEY, isOAuth: false, source: "env:OPENAI_API_KEY" } : null;
	},
	parseBody: (data, now, thresholds) => ({
		windows: parseKeyedWindows(
			isObj(data.rate_limit) ? data.rate_limit : data,
			[["primary_window", "5h", "5h"], ["secondary_window", "weekly", "weekly"]],
			(rec) => remPct(rec.remaining_percent) ?? usedPct(rec.used_percent),
			CODEX_RESET_KEYS,
			now,
			thresholds,
		),
	}),
};

const OPENCODE_GO_SPEC: HttpAuthAdapterSpec = {
	id: "opencode-go",
	label: "OpenCode Go",
	alias: "opencode",
	endpoint: (env) => env.OPENCODE_GO_USAGE_URL || "https://opencode.ai/zen/go/v1/usage",
	successSource: "opencode.ai/zen/go/v1/usage",
	extractAuth(_extra, piAuth, env) {
		if (env.OPENCODE_GO_API_KEY) return { token: env.OPENCODE_GO_API_KEY, isOAuth: true, source: "env:OPENCODE_GO_API_KEY" };
		if (env.OPENCODE_API_KEY) return { token: env.OPENCODE_API_KEY, isOAuth: true, source: "env:OPENCODE_API_KEY" };
		const raw = piAuth ? piAuth["opencode-go"] ?? piAuth.opencode : undefined;
		const tok = typeof raw === "string" ? raw : isObj(raw) ? firstStr(raw, ["key", "apiKey", ...TOKEN_KEYS]) : undefined;
		return tok ? { token: tok, isOAuth: true, source: "~/.pi/agent/auth.json" } : null;
	},
	parseBody: (data, now, thresholds) => ({
		windows: parseKeyedWindows(
			isObj(data.usage) ? data.usage : data,
			[["rolling", "5h", "5h"], ["weekly", "weekly", "weekly"], ["monthly", "monthly", "monthly"]],
			(rec) => {
				const rem =
					remPct(firstProp(rec, ["remainingPercent", "remaining_percent"])) ??
					remFrac(firstProp(rec, ["remainingFraction", "remaining_fraction"])) ??
					usedPct(firstProp(rec, ["percent", "utilization"]));
				return rem == null && typeof rec.status === "string" && rec.status.toLowerCase() === "exhausted" ? 0 : rem;
			},
			OPENCODE_RESET_KEYS,
			now,
			thresholds,
		),
	}),
};

export const createClaudeQuotaAdapter = (deps: QuotaAdapterDeps = {}): QuotaProviderAdapter => createHttpAuthAdapter(CLAUDE_SPEC, deps);
export const createCodexQuotaAdapter = (deps: QuotaAdapterDeps = {}): QuotaProviderAdapter => createHttpAuthAdapter(CODEX_SPEC, deps);
export const createOpenCodeGoQuotaAdapter = (deps: QuotaAdapterDeps = {}): QuotaProviderAdapter => createHttpAuthAdapter(OPENCODE_GO_SPEC, deps);

const windowSortRank = (id: string): number => {
	const l = id.toLowerCase();
	return l === "5h" || l.includes("5h") || l.includes("five hour") ? 0 : l === "daily" || l === "24h" || l === "day" ? 1 : l === "weekly" || l === "7d" || l.includes("week") ? 2 : 3;
};

const agyRem = (rec: Obj, qi?: Obj | null): number | null =>
	remPct(firstProp(rec, ["remainingPercent", "remaining_percent"])) ??
	remFrac(firstProp(rec, ["remainingFraction", "remaining_fraction"])) ??
	(qi ? remFrac(firstProp(qi, ["remainingFraction", "remaining_fraction"])) : null) ??
	usedPct(rec.utilization);

function parseAgyPayload(data: Obj, now: number, thresholds?: Partial<QuotaThresholds>): BodyResult {
	const windows: QuotaWindow[] = [];
	const modelBuckets: ModelQuotaBucket[] = [];
	const cmd = isObj(data.command) ? data.command : null;
	const root = cmd && isObj(cmd.data) ? cmd.data : data;

	for (const item of Array.isArray(root.windows) ? root.windows : []) {
		if (isObj(item)) windows.push(makeWin(String(item.id ?? item.label ?? `w-${windows.length}`), String(item.label ?? item.id ?? "session"), agyRem(item), parseResetTimestamp(firstProp(item, AGY_RESET_KEYS), now), thresholds));
	}

	const rawGroups = Array.isArray(root.groups) ? root.groups : [];
	if (rawGroups.length) {
		const agg = new Map<string, { remainingPercent: number | null; resetsAt?: number }>();
		for (const group of rawGroups) {
			if (!isObj(group)) continue;
			const groupName = trimStr(group.name) ?? "Antigravity";
			for (const b of Array.isArray(group.buckets) ? group.buckets : []) {
				if (!isObj(b)) continue;
				const winKey = trimStr(b.window) ?? trimStr(b.name) ?? String(b.id ?? "session");
				const rem = agyRem(b);
				const resetsAt = parseResetTimestamp(firstProp(b, AGY_RESET_KEYS), now);
				modelBuckets.push(makeBucket(String(b.id ?? `${groupName}-${winKey}`), `${groupName} (${winKey})`, rem, resetsAt, thresholds, winKey));
				const prev = agg.get(winKey);
				if (!prev || (rem != null && (prev.remainingPercent == null || rem < prev.remainingPercent || (rem === prev.remainingPercent && prev.resetsAt == null && resetsAt != null)))) {
					agg.set(winKey, { remainingPercent: rem, resetsAt });
				}
			}
		}
		if (!windows.length && agg.size) {
			for (const [id, v] of [...agg.entries()].sort(([a], [b]) => windowSortRank(a) - windowSortRank(b))) {
				windows.push(makeWin(id, id, v.remainingPercent, v.resetsAt, thresholds));
			}
		}
	}

	const rawBuckets = Array.isArray(root.modelBuckets) ? root.modelBuckets : Array.isArray(root.buckets) ? root.buckets : Array.isArray(root.models) ? root.models : [];
	for (const rec of rawBuckets) {
		if (!isObj(rec)) continue;
		const modelId = String(rec.modelId ?? rec.model_id ?? rec.id ?? rec.model ?? "");
		if (!modelId) continue;
		const qi = isObj(rec.quotaInfo) ? rec.quotaInfo : null;
		const resetsAt = parseResetTimestamp(firstProp(rec, AGY_RESET_KEYS) ?? firstProp(qi, ["resetTime", "reset_time"]), now);
		modelBuckets.push(makeBucket(modelId, typeof rec.label === "string" ? rec.label : modelId, agyRem(rec, qi), resetsAt, thresholds, typeof rec.tier === "string" ? rec.tier : undefined));
	}

	if (!windows.length && modelBuckets.length) {
		const valid = modelBuckets.filter((b) => b.remainingPercent != null);
		if (valid.length) {
			const lowest = lowestRem(valid);
			windows.push(makeWin("session", "session", lowest.remainingPercent, lowest.resetsAt, thresholds));
		}
	}
	return { windows, modelBuckets };
}

const isCliAuthError = (text: string): boolean => /not logged in|unauthenticated|agy login|sign in|unauthorized| 401 | 403 /i.test(text);

export function createAntigravityQuotaAdapter(deps: QuotaAdapterDeps = {}): QuotaProviderAdapter {
	const ctx = resolveCtx(deps);
	const snap = (state: ProviderQuotaState, now: number, opts?: { windows?: QuotaWindow[]; modelBuckets?: ModelQuotaBucket[]; error?: string; source?: string }) =>
		makeSnap("antigravity", "Antigravity", state, now, opts);

	return {
		id: "antigravity",
		label: "Antigravity",
		async fetchQuota(signal?: AbortSignal): Promise<ProviderQuotaSnapshot> {
			const now = ctx.nowFn();
			const endpoint = ctx.env.ANTIGRAVITY_QUOTA_URL || ctx.env.AGY_QUOTA_URL;
			const envToken = ctx.env.ANTIGRAVITY_TOKEN || ctx.env.AGY_TOKEN;

			if (!endpoint) {
				for (const localPath of [join(ctx.home, ".antigravity", "quota.json"), join(ctx.home, ".config", "antigravity", "quota.json")]) {
					const localData = await safeReadJson(ctx.readFileFn, localPath);
					const parsed = localData ? parseAgyPayload(localData, now, ctx.thresholds) : null;
					if (parsed && (parsed.windows.length || parsed.modelBuckets?.length)) return snap("live", now, { ...parsed, source: localPath });
				}
				if (deps.execFileFn || ctx.env.PATH || ctx.env.Path) {
					try {
						const { stdout, stderr } = await ctx.execFileFn(ctx.env.AGY_BIN || "agy", ["usage", "--json"], { env: ctx.env, timeout: ctx.timeoutMs, signal, maxBuffer: 1024 * 1024 });
						const parsed = stdout.trim() ? safeParseObj(stdout.trim()) : null;
						if (parsed) {
							const body = parseAgyPayload(parsed, now, ctx.thresholds);
							if (body.windows.length || body.modelBuckets?.length) return snap("live", now, { ...body, source: "agy usage --json" });
							const errMsg = typeof parsed.error === "string" ? parsed.error : typeof parsed.response === "string" ? parsed.response : "";
							if (isCliAuthError(`${typeof parsed.status === "string" ? parsed.status : ""} ${errMsg} ${stderr ?? ""}`)) {
								return snap("unauthenticated", now, { error: errMsg || "Not logged in", source: "agy usage --json" });
							}
						}
						if (stderr && isCliAuthError(stderr)) return snap("unauthenticated", now, { error: stderr.trim(), source: "agy usage --json" });
					} catch (err) {
						if (!(isObj(err) && err.code === "ENOENT")) {
							const stderrStr = isObj(err) && "stderr" in err ? String(err.stderr ?? "") : "";
							const stdoutStr = isObj(err) && "stdout" in err ? String(err.stdout ?? "") : "";
							const msg = err instanceof Error ? err.message : String(err);
							if (isCliAuthError(`${stderrStr} ${stdoutStr} ${msg}`)) return snap("unauthenticated", now, { error: stderrStr.trim() || msg, source: "agy usage --json" });
							return snap("error", now, { error: isAbortOrTimeout(err) ? "Request timed out" : stderrStr.trim() || msg, source: "agy usage --json" });
						}
					}
				}
			}

			const piAuth = await safeReadJson(ctx.readFileFn, resolveAuthPath(ctx.home, ctx.env));
			const token = envToken || firstStr(objAt(piAuth, ["antigravity", "agy", "google-antigravity"]), TOKEN_KEYS);
			if (!token && !endpoint) return snap("unauthenticated", now);
			if (!endpoint) return snap("unsupported", now, { source: "~/.pi/agent/auth.json" });

			const headers: Record<string, string> = { Accept: "application/json" };
			if (token) headers.Authorization = `Bearer ${token}`;
			return fetchHttpUsageSnapshot({
				providerId: "antigravity",
				label: "Antigravity",
				fetchFn: ctx.fetchFn,
				timeoutMs: ctx.timeoutMs,
				endpoint,
				headers,
				signal,
				now,
				thresholds: ctx.thresholds,
				source: endpoint,
				headerFallback: false,
				parseBody: (data) => parseAgyPayload(data, now, ctx.thresholds),
			});
		},
	};
}

const SHORT_LABELS: Record<string, string> = { antigravity: "AGY", "opencode-go": "Go", "opencode go": "Go", claude: "Claude", codex: "Codex" };
export function shortQuotaProviderLabel(providerId: string, label: string): string {
	const cleanLabel = stripForcedBg(sanitizeTerminalLine(label)).trim();
	const mapped = SHORT_LABELS[providerId.toLowerCase()] ?? SHORT_LABELS[cleanLabel.toLowerCase()];
	return mapped ?? (visibleWidth(cleanLabel) > 6 ? truncateToWidth(cleanLabel, 3, "") : cleanLabel);
}

const PROVIDER_MATCHERS: ReadonlyArray<{ id: string; provider: (p: string) => boolean; model: (m: string) => boolean }> = [
	{ id: "antigravity", provider: (p) => p.includes("antigravity") || p === "agy" || p.startsWith("agy-") || p.startsWith("agy/"), model: (m) => m.startsWith("antigravity/") || m.startsWith("agy/") || m.includes("gemini-4-") || m.includes("orchestrator") },
	{ id: "opencode-go", provider: (p) => p === "opencode-go" || p === "opencode_go" || p === "opencode", model: (m) => m.startsWith("opencode-go/") || m.startsWith("opencode/") },
	{ id: "claude", provider: (p) => p === "anthropic" || p === "claude" || p.startsWith("claude-"), model: (m) => m.includes("claude") || m.includes("opus") || m.includes("sonnet") || m.includes("haiku") },
	{ id: "codex", provider: (p) => p === "openai-codex" || p === "codex" || p === "openai" || p === "chatgpt", model: (m) => m.includes("codex") || m.startsWith("gpt-") || /^o[134](?:-|$)/.test(m) },
];

export function resolveQuotaProviderId(provider?: string, modelId?: string): string | undefined {
	const p = (provider ?? "").trim().toLowerCase();
	if (p) return PROVIDER_MATCHERS.find((x) => x.provider(p))?.id ?? p;
	const m = (modelId ?? "").trim().toLowerCase();
	return m ? PROVIDER_MATCHERS.find((x) => x.model(m))?.id : undefined;
}

export interface ActiveFiveHourQuotaSelection {
	snapshot: ProviderQuotaSnapshot;
	window: QuotaWindow;
	shortLabel: string;
}

const isLiveOrCached = (s: ProviderQuotaSnapshot): boolean => s.state === "live" || s.state === "cached";
const lowestRem = <T extends { remainingPercent: number | null }>(items: readonly T[]): T =>
	items.reduce((a, b) => ((a.remainingPercent ?? 100) <= (b.remainingPercent ?? 100) ? a : b));

export function pickActiveFiveHourQuota(
	snapshots: readonly ProviderQuotaSnapshot[],
	opts?: { provider?: string; modelId?: string },
): ActiveFiveHourQuotaSelection | null {
	const activeSnaps = snapshots.filter(
		(s) => isLiveOrCached(s) && (s.windows.some((w) => w.remainingPercent != null) || (s.modelBuckets?.some((b) => b.remainingPercent != null) ?? false)),
	);
	if (!activeSnaps.length) return null;

	const targetId = resolveQuotaProviderId(opts?.provider, opts?.modelId);
	const snap = targetId ? activeSnaps.find((s) => s.providerId.toLowerCase() === targetId) : activeSnaps[0];
	if (!snap) return null;

	const shortLabel = shortQuotaProviderLabel(snap.providerId, snap.label);
	const modelLower = (opts?.modelId ?? "").toLowerCase();
	if (snap.providerId === "antigravity" && snap.modelBuckets?.length && modelLower) {
		const re = /claude|opus|sonnet|haiku|gpt|codex| o[134] /.test(modelLower) ? /3p|claude|gpt/i : /gemini|orchestrator/.test(modelLower) ? /gemini/i : null;
		const matched = re
			? snap.modelBuckets.find(
					(b) =>
						b.remainingPercent != null &&
						((b.tier ?? "").toLowerCase() === "5h" || b.modelId.toLowerCase().includes("5h") || (b.label ?? "").toLowerCase().includes("5h")) &&
						re.test(`${b.modelId} ${b.label ?? ""}`),
				)
			: undefined;
		if (matched && matched.remainingPercent != null) {
			return { snapshot: snap, window: { id: "5h", label: "5h", remainingPercent: matched.remainingPercent, resetsAt: matched.resetsAt, severity: matched.severity }, shortLabel };
		}
	}

	const valid = snap.windows.filter((w) => w.remainingPercent != null);
	if (!valid.length) return null;
	const exactRe = /^(?:5h|five[- ]?hour|rolling)$/i;
	const win = valid.find((w) => exactRe.test(w.id) || exactRe.test(w.label)) ?? valid.find((w) => /5h|rolling|session/i.test(`${w.id} ${w.label}`)) ?? lowestRem(valid);
	return { snapshot: snap, window: win, shortLabel };
}

const WARNING_RANK: Record<QuotaWarning["severity"], number> = { exhausted: 0, critical: 1, warning: 2 };
const SEVERITY_TAG: Record<QuotaSeverity, string> = { exhausted: "!", critical: "!", warning: "~", ok: "", unknown: "" };

export function getQuotaWarnings(snapshots: readonly ProviderQuotaSnapshot[], thresholds?: Partial<QuotaThresholds>, now = Date.now()): QuotaWarning[] {
	const warnings: QuotaWarning[] = [];
	for (const snap of snapshots) {
		if (!isLiveOrCached(snap)) continue;
		for (const win of snap.windows) {
			if (win.remainingPercent == null) continue;
			const severity = classifyQuotaSeverity(win.remainingPercent, thresholds);
			if (severity !== "warning" && severity !== "critical" && severity !== "exhausted") continue;
			const reset = formatResetCountdown(win.resetsAt, now);
			const resetPart = reset ? `, resets in ${reset}` : "";
			const message = severity === "exhausted" ? `${snap.label} ${win.label} quota exhausted (0% left${resetPart})` : `${snap.label} ${win.label} quota ${severity} (${Math.round(win.remainingPercent)}% left${resetPart})`;
			warnings.push({ providerId: snap.providerId, providerLabel: snap.label, windowId: win.id, windowLabel: win.label, severity, remainingPercent: win.remainingPercent, resetsAt: win.resetsAt, message });
		}
	}
	return warnings.sort((a, b) => WARNING_RANK[a.severity] - WARNING_RANK[b.severity] || a.remainingPercent - b.remainingPercent);
}

export function formatCompactQuotaIndicator(snapshots: readonly ProviderQuotaSnapshot[], maxWidth = 60): string {
	if (!Number.isFinite(maxWidth) || maxWidth <= 0) return "";
	const safeMaxWidth = Math.floor(maxWidth);
	const parts: string[] = [];
	for (const snap of snapshots) {
		if (!isLiveOrCached(snap)) continue;
		const valid = snap.windows.filter((w) => w.remainingPercent != null);
		if (!valid.length) continue;
		const primary = lowestRem(valid);
		parts.push(`${shortQuotaProviderLabel(snap.providerId, snap.label)} ${stripForcedBg(sanitizeTerminalLine(primary.label)).trim()}:${Math.round(primary.remainingPercent ?? 0)}%${SEVERITY_TAG[primary.severity]}`);
	}
	if (!parts.length) return "";
	const joined = stripForcedBg(sanitizeTerminalLine(parts.join(" · ")));
	return visibleWidth(joined) <= safeMaxWidth ? joined : truncateToWidth(joined, safeMaxWidth, safeMaxWidth <= 1 ? "" : "…").replace(/\x1b\[0m/g, "");
}

export interface QuotaTrackerOptions {
	adapters?: QuotaProviderAdapter[]; thresholds?: Partial<QuotaThresholds>; timeoutMs?: number;
	baseBackoffMs?: number; maxBackoffMs?: number; nowFn?: () => number;
}
interface ProviderRuntimeState {
	inFlight: Promise<ProviderQuotaSnapshot> | null; controller: AbortController | null;
	consecutiveFailures: number; nextAllowedFetchAt: number;
}

const newRuntime = (): ProviderRuntimeState => ({ inFlight: null, controller: null, consecutiveFailures: 0, nextAllowedFetchAt: 0 });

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
		this.timeoutMs = posNum(options.timeoutMs, 8000);
		this.baseBackoffMs = posNum(options.baseBackoffMs, 5000);
		this.maxBackoffMs = posNum(options.maxBackoffMs, 300_000);
		this.nowFn = options.nowFn ?? Date.now;
		const shared: QuotaAdapterDeps = { thresholds: this.thresholds, timeoutMs: this.timeoutMs, nowFn: this.nowFn, observedStore: this.observedSnapshots };
		for (const adapter of options.adapters ?? [createClaudeQuotaAdapter(shared), createAntigravityQuotaAdapter(shared), createCodexQuotaAdapter(shared)]) {
			this.registerAdapter(adapter);
		}
	}

	registerAdapter(adapter: QuotaProviderAdapter): void {
		this.adapters.set(adapter.id, adapter);
		if (!this.runtime.has(adapter.id)) this.runtime.set(adapter.id, newRuntime());
	}

	getThresholds(): QuotaThresholds { return { ...this.thresholds }; }
	getSnapshot(providerId: string): ProviderQuotaSnapshot | undefined { return this.snapshots.get(providerId); }
	isPolling(): boolean { return this.polling; }

	getSnapshots(): ProviderQuotaSnapshot[] {
		const ordered: ProviderQuotaSnapshot[] = [];
		const seen = new Set<string>();
		for (const id of this.adapters.keys()) {
			const snap = this.snapshots.get(id);
			if (snap) { ordered.push(snap); seen.add(id); }
		}
		for (const [id, snap] of this.snapshots.entries()) if (!seen.has(id)) ordered.push(snap);
		return ordered;
	}

	onUpdate(listener: (snapshots: ProviderQuotaSnapshot[]) => void): () => void {
		this.listeners.add(listener);
		return () => { this.listeners.delete(listener); };
	}

	private emit(): void {
		const list = this.getSnapshots();
		for (const listener of this.listeners) {
			try { listener(list); } catch {}
		}
	}

	private recordFailure(providerId: string, rt: ProviderRuntimeState, error: string | undefined, fallback: ProviderQuotaSnapshot): ProviderQuotaSnapshot {
		rt.consecutiveFailures += 1;
		rt.nextAllowedFetchAt = this.nowFn() + Math.min(this.maxBackoffMs, this.baseBackoffMs * 2 ** (rt.consecutiveFailures - 1));
		const prev = this.snapshots.get(providerId);
		const next = prev && isLiveOrCached(prev) && prev.windows.length > 0 ? { ...prev, state: "cached" as const, error } : fallback;
		this.snapshots.set(providerId, next);
		this.emit();
		return next;
	}

	recordObservedRateLimit(providerId: string, headers: HeaderInput, label?: string): ProviderQuotaSnapshot | null {
		const now = this.nowFn();
		const windows = parseRateLimitHeaders(headers, now, this.thresholds);
		if (!windows.length) return null;
		const snap = makeSnap(providerId, label ?? this.adapters.get(providerId)?.label ?? providerId, "live", now, { windows, source: "response-headers" });
		this.observedSnapshots.set(providerId, snap);
		this.snapshots.set(providerId, snap);
		this.emit();
		return snap;
	}

	async refreshProvider(providerId: string, opts?: { force?: boolean }): Promise<ProviderQuotaSnapshot> {
		const adapter = this.adapters.get(providerId);
		const now = this.nowFn();
		if (!adapter) return makeSnap(providerId, providerId, "unsupported", now, { error: "Unknown provider" });

		const rt = this.runtime.get(providerId) ?? newRuntime();
		this.runtime.set(providerId, rt);
		if (rt.inFlight) return rt.inFlight;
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
				if (isStopped()) return this.snapshots.get(providerId) ?? fresh;
				if (fresh.state === "error") return this.recordFailure(providerId, rt, fresh.error, fresh);
				rt.consecutiveFailures = 0;
				rt.nextAllowedFetchAt = 0;
				this.snapshots.set(providerId, fresh);
				this.emit();
				return fresh;
			} catch (err) {
				if (isStopped()) return this.snapshots.get(providerId) ?? makeSnap(providerId, adapter.label, "unsupported", this.nowFn());
				const msg = errText(err);
				return this.recordFailure(providerId, rt, msg, makeSnap(providerId, adapter.label, "error", this.nowFn(), { error: msg }));
			} finally {
				clearTimeout(timer);
				if (rt.controller === controller) rt.controller = null;
				rt.inFlight = null;
			}
		})();
		rt.inFlight = run;
		return run;
	}

	async refreshAll(opts?: { force?: boolean }): Promise<ProviderQuotaSnapshot[]> {
		await Promise.all(Array.from(this.adapters.keys(), (id) => this.refreshProvider(id, opts)));
		return this.getSnapshots();
	}

	startPolling(intervalMs = 60_000): void {
		this.stopPolling();
		this.polling = true;
		void this.refreshAll();
		this.pollTimer = setInterval(() => { if (this.polling) void this.refreshAll(); }, Math.max(100, posNum(intervalMs, 60_000)));
		(this.pollTimer as { unref?: () => void }).unref?.();
	}

	stopPolling(): void {
		this.polling = false;
		if (this.pollTimer) { clearInterval(this.pollTimer); this.pollTimer = null; }
		for (const rt of this.runtime.values()) {
			if (rt.controller && !rt.controller.signal.aborted) rt.controller.abort("stopped");
			rt.controller = null;
		}
	}

	getBackoffInfo(providerId: string): { consecutiveFailures: number; nextAllowedFetchAt: number } {
		const rt = this.runtime.get(providerId);
		return { consecutiveFailures: rt?.consecutiveFailures ?? 0, nextAllowedFetchAt: rt?.nextAllowedFetchAt ?? 0 };
	}
}
