import { isKeyRelease, matchesKey, truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import {
	PALETTE,
	formatRelativeAge,
	padRight,
	paint,
	paintSelectedRow,
	renderBoxPane,
	sanitizeTerminalLine,
	stripForcedBg,
} from "./ansi.ts";
import { getVerticalScrollCounts } from "./key-match.ts";
import {
	classifyQuotaSeverity,
	formatResetCountdown,
	getQuotaWarnings,
	pickActiveFiveHourQuota,
	type ModelQuotaBucket,
	type ProviderQuotaSnapshot,
	type QuotaSeverity,
	type QuotaThresholds,
	type QuotaWindow,
} from "./quota-tracker.ts";
import { getGlyphs } from "./terminal.ts";
import { HitRegistry, clampIndex, ensureScrollVisible, fitCell, type RectHitRegion } from "./ui-kit.ts";

export type QuotaModalHitAction =
	| { type: "select_provider"; providerId: string }
	| { type: "toggle_buckets"; providerId: string }
	| { type: "refresh" }
	| { type: "toggle_unsupported" }
	| { type: "close" };

export type QuotaModalHitRegion = RectHitRegion<QuotaModalHitAction>;

export interface QuotaModalRenderOptions {
	xOffset?: number;
	yOffset?: number;
}

export interface QuotaModalOptions {
	snapshots?: readonly ProviderQuotaSnapshot[];
	thresholds?: Partial<QuotaThresholds>;
	onRefresh?: () => void;
	onClose?: () => void;
	nowFn?: () => number;
}

const ANSI_SGR_RE = /\x1b\[[0-9;?]*[ -/]*[@-~]/g;
const sanitizeText = (v: string): string => stripForcedBg(sanitizeTerminalLine(v));
const fitLine = (line: string, width: number): string => (width <= 0 ? "" : fitCell(sanitizeText(line), width));

const SEVERITY_COLOR: Record<QuotaSeverity, string> = {
	ok: PALETTE.success,
	warning: PALETTE.accent,
	critical: PALETTE.danger,
	exhausted: PALETTE.danger,
	unknown: PALETTE.inkMuted,
};

const SEVERITY_BADGE: Partial<Record<QuotaSeverity, string>> = {
	exhausted: paint("[EXHAUSTED]", PALETTE.danger, PALETTE.bold),
	critical: paint("[CRIT]", PALETTE.danger, PALETTE.bold),
	warning: paint("[WARN]", PALETTE.accent, PALETTE.bold),
};

export function renderQuotaFillBar(
	remainingPercent: number | null,
	barWidth = 8,
	severity?: QuotaSeverity,
): string {
	const glyphs = getGlyphs();
	const isAscii = glyphs.waveOn === "#";
	const fillChar = isAscii ? "#" : "█";
	const emptyChar = isAscii ? "-" : "░";
	const w = Math.max(1, barWidth);
	if (remainingPercent == null || !Number.isFinite(remainingPercent)) {
		return paint(emptyChar.repeat(w), PALETTE.border);
	}
	const clamped = Math.max(0, Math.min(100, remainingPercent));
	const color = SEVERITY_COLOR[severity ?? classifyQuotaSeverity(clamped)] ?? PALETTE.inkMuted;
	const filled = Math.round((clamped / 100) * w);
	if (filled > 0) {
		const n = Math.min(w, filled);
		return `${paint(fillChar.repeat(n), color)}${n < w ? paint(emptyChar.repeat(w - n), PALETTE.border) : ""}`;
	}
	if (clamped > 0 && w >= 2) {
		return `${paint(glyphs.barTiny, color)}${paint(emptyChar.repeat(w - 1), PALETTE.border)}`;
	}
	return paint(emptyChar.repeat(w), PALETTE.border);
}

export function formatActiveFiveHourQuotaBar(
	snapshots: readonly ProviderQuotaSnapshot[],
	opts?: {
		provider?: string;
		modelId?: string;
		barWidth?: number;
		showProvider?: boolean;
		padPercent?: boolean;
		showReset?: boolean;
		now?: number;
	},
): string {
	const picked = pickActiveFiveHourQuota(snapshots, { provider: opts?.provider, modelId: opts?.modelId });
	if (!picked || picked.window.remainingPercent == null) return "";
	const pct = Math.round(picked.window.remainingPercent);
	const pctStr = opts?.padPercent ? `${pct}%`.padEnd(4, " ") : `${pct}%`;
	const bar = renderQuotaFillBar(picked.window.remainingPercent, Math.max(4, opts?.barWidth ?? 8), picked.window.severity);
	const pctColor =
		picked.window.severity === "exhausted" || picked.window.severity === "critical"
			? PALETTE.danger
			: picked.window.severity === "warning"
				? PALETTE.accent
				: PALETTE.inkMuted;
	const winTag = sanitizeText(picked.window.label || "5h").trim() || "5h";
	const reset = opts?.showReset !== false ? formatResetCountdown(picked.window.resetsAt, opts?.now) : "";
	const winWithReset = reset ? `${winTag} (${reset})` : winTag;
	const prefix = paint(opts?.showProvider === false ? winWithReset : `${picked.shortLabel} ${winWithReset}`, PALETTE.inkMuted);
	return stripForcedBg(sanitizeTerminalLine(`${prefix} ${bar} ${paint(pctStr, pctColor)}`));
}

function pickPrimaryWindow(snap: ProviderQuotaSnapshot): QuotaWindow | null {
	if (snap.windows.length === 0) return null;
	const valid = snap.windows.filter((w) => w.remainingPercent != null);
	if (valid.length === 0) return snap.windows[0] ?? null;
	return valid.reduce((a, b) => ((a.remainingPercent ?? 100) <= (b.remainingPercent ?? 100) ? a : b));
}

function formatFallbackStatus(snap: ProviderQuotaSnapshot): string {
	if (snap.state === "error") {
		const errText = snap.error ? sanitizeText(snap.error) : "";
		return paint(errText ? `error: ${errText}` : "error", PALETTE.danger);
	}
	return paint(snap.state === "unauthenticated" || snap.state === "unsupported" ? snap.state : "no data", PALETTE.inkMuted);
}

function formatPct(pct: number | null, severity: QuotaSeverity, bold = false): string {
	if (pct == null) return paint("n/a", PALETTE.inkMuted);
	const color = SEVERITY_COLOR[severity] ?? PALETTE.inkMuted;
	return bold ? paint(`${Math.round(pct)}%`, color, PALETTE.bold) : paint(`${Math.round(pct)}%`, color);
}

export function renderContextQuotaSection(
	snapshots: readonly ProviderQuotaSnapshot[],
	width: number,
	opts?: { now?: number; thresholds?: Partial<QuotaThresholds> },
): string[] {
	if (!Number.isFinite(width) || width <= 0) return [];
	const safeW = Math.floor(width);
	const now = opts?.now ?? Date.now();
	const glyphs = getGlyphs();
	const lines = [fitLine(paint(`${glyphs.diamond} Provider Quota`, PALETTE.info, PALETTE.bold), safeW)];
	if (snapshots.length === 0) {
		lines.push(fitLine(paint("  No quota providers configured", PALETTE.inkMuted), safeW));
		return lines;
	}
	const barW = safeW >= 56 ? 10 : safeW >= 40 ? 8 : Math.max(2, Math.min(5, safeW - 6));
	const nameW = safeW >= 56 ? 12 : Math.max(2, Math.min(9, safeW - 4));
	for (const snap of snapshots) {
		const name = truncateToWidth(sanitizeText(snap.label), nameW, nameW > 1 ? "…" : "");
		const paddedName = padRight(paint(name, PALETTE.bold), nameW);
		const primary = pickPrimaryWindow(snap);
		if ((snap.state === "live" || snap.state === "cached") && primary) {
			const bar = renderQuotaFillBar(primary.remainingPercent, barW, primary.severity);
			const reset = formatResetCountdown(primary.resetsAt, now);
			const badge = SEVERITY_BADGE[primary.severity] ?? "";
			const row = `  ${paddedName} ${bar} ${formatPct(primary.remainingPercent, primary.severity, true)} ${paint(sanitizeText(primary.label), PALETTE.inkMuted)}${reset ? paint(` ${glyphs.arrowRight} ${reset}`, PALETTE.inkMuted) : ""}${snap.state === "cached" ? paint(" (cached)", PALETTE.inkMuted) : ""}${badge ? ` ${badge}` : ""}`;
			lines.push(fitLine(row, safeW));
		} else {
			lines.push(fitLine(`  ${paddedName} ${formatFallbackStatus(snap)}`, safeW));
		}
	}
	return lines;
}

interface ModalBodyRow {
	line: string;
	providerId?: string;
	hasBuckets?: boolean;
	isProviderHeader?: boolean;
}

export class QuotaModalController {
	private snapshots: ProviderQuotaSnapshot[];
	private readonly thresholds?: Partial<QuotaThresholds>;
	private readonly onRefresh?: () => void;
	private readonly onClose?: () => void;
	private readonly nowFn: () => number;
	private selectedIndex = 0;
	private scrollOffset = 0;
	private expandedProviders = new Set<string>();
	private showUnsupported = true;
	private closed = false;
	private hits = new HitRegistry<QuotaModalHitAction>();

	constructor(options: QuotaModalOptions = {}) {
		this.snapshots = [...(options.snapshots ?? [])];
		this.thresholds = options.thresholds;
		this.onRefresh = options.onRefresh;
		this.onClose = options.onClose;
		this.nowFn = options.nowFn ?? Date.now;
	}

	setSnapshots(snapshots: readonly ProviderQuotaSnapshot[]): void {
		this.snapshots = [...snapshots];
		this.clampSelection();
	}

	getVisibleSnapshots(): ProviderQuotaSnapshot[] {
		return this.showUnsupported
			? this.snapshots
			: this.snapshots.filter((s) => s.state !== "unsupported" && s.state !== "unauthenticated");
	}

	getSelectedIndex(): number {
		return this.selectedIndex;
	}

	getScrollOffset(): number {
		return this.scrollOffset;
	}

	isExpanded(providerId: string): boolean {
		return this.expandedProviders.has(providerId);
	}

	isShowingUnsupported(): boolean {
		return this.showUnsupported;
	}

	isClosed(): boolean {
		return this.closed;
	}

	getHitRegions(): readonly QuotaModalHitRegion[] {
		return this.hits.all();
	}

	private clampSelection(): void {
		const len = this.getVisibleSnapshots().length;
		if (len === 0) {
			this.selectedIndex = 0;
			this.scrollOffset = 0;
		} else {
			this.selectedIndex = clampIndex(this.selectedIndex, len);
		}
	}

	private toggleExpand(snap: ProviderQuotaSnapshot | undefined): void {
		if (!snap?.modelBuckets?.length) return;
		if (!this.expandedProviders.delete(snap.providerId)) {
			this.expandedProviders.add(snap.providerId);
		}
	}

	handleKey(key: string): boolean {
		if (this.closed) return false;
		if (isKeyRelease(key)) return true;
		const visible = this.getVisibleSnapshots();
		if (key === "Escape" || key === "q" || key === "Q" || matchesKey(key, "escape") || matchesKey(key, "q") || matchesKey(key, "shift+q")) {
			this.closed = true;
			this.onClose?.();
			return true;
		}
		const scroll = getVerticalScrollCounts(key, key.length === 1 ? key : undefined);
		if (key === "ArrowDown" || matchesKey(key, "down") || matchesKey(key, "j") || scroll.lowerJCount > 0) {
			if (visible.length > 0) this.selectedIndex = (this.selectedIndex + 1) % visible.length;
			return true;
		}
		if (key === "ArrowUp" || matchesKey(key, "up") || matchesKey(key, "k") || scroll.lowerKCount > 0) {
			if (visible.length > 0) this.selectedIndex = (this.selectedIndex - 1 + visible.length) % visible.length;
			return true;
		}
		if (key === "Enter" || key === "\r" || key === "\n" || key === " " || matchesKey(key, "enter") || matchesKey(key, "return") || matchesKey(key, "space")) {
			this.toggleExpand(visible[this.selectedIndex]);
			return true;
		}
		if (key === "r" || key === "R" || matchesKey(key, "r") || matchesKey(key, "shift+r")) {
			this.onRefresh?.();
			return true;
		}
		if (key === "u" || key === "U" || matchesKey(key, "u") || matchesKey(key, "shift+u")) {
			this.showUnsupported = !this.showUnsupported;
			this.clampSelection();
			return true;
		}
		return true;
	}

	handleClick(x: number, y: number): boolean {
		const action = this.hits.hitTest(x, y);
		if (!action) return false;
		if (action.type === "close") {
			this.closed = true;
			this.onClose?.();
			return true;
		}
		if (action.type === "refresh") {
			this.onRefresh?.();
			return true;
		}
		if (action.type === "toggle_unsupported") {
			this.showUnsupported = !this.showUnsupported;
			this.clampSelection();
			return true;
		}
		const visible = this.getVisibleSnapshots();
		const idx = visible.findIndex((s) => s.providerId === action.providerId);
		if (idx >= 0) {
			this.selectedIndex = idx;
			this.toggleExpand(visible[idx]);
		}
		return true;
	}

	render(width: number, height: number, options?: QuotaModalRenderOptions): string[] {
		this.hits.clear();
		if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) return [];
		const safeW = Math.floor(width);
		const safeH = Math.floor(height);
		const xOffset = options?.xOffset ?? 0;
		const yOffset = options?.yOffset ?? 0;
		const innerW = Math.max(0, safeW - 2);
		const innerH = Math.max(0, safeH - 2);
		const now = this.nowFn();
		const glyphs = getGlyphs();
		const visible = this.getVisibleSnapshots();
		this.clampSelection();

		const bodyRows: ModalBodyRow[] = [];
		const warnings = getQuotaWarnings(this.snapshots, this.thresholds, now);
		if (warnings.length > 0 && innerW > 0) {
			const top = warnings[0]!;
			const more = warnings.length > 1 ? ` (+${warnings.length - 1} more)` : "";
			bodyRows.push({
				line: fitLine(paint(`! ${sanitizeText(top.message)}${more}`, top.severity === "warning" ? PALETTE.accent : PALETTE.danger, PALETTE.bold), innerW),
			});
			bodyRows.push({ line: "" });
		}

		let selectedStart = 0;
		let selectedEnd = 0;
		if (visible.length === 0 && innerW > 0) {
			bodyRows.push({
				line: fitLine(
					paint(this.showUnsupported ? "No providers available. Press r to refresh." : "No active providers. Press u to show unsupported.", PALETTE.inkMuted),
					innerW,
				),
			});
		} else if (innerW > 0) {
			const barW = innerW >= 80 ? 16 : innerW >= 54 ? 10 : Math.max(2, Math.min(6, innerW - 6));
			const labelW = innerW >= 60 ? 10 : Math.max(2, Math.min(7, innerW - 6));
			for (let i = 0; i < visible.length; i++) {
				const snap = visible[i]!;
				const isSelected = i === this.selectedIndex;
				const hasBuckets = Boolean(snap.modelBuckets?.length);
				const isExpanded = this.expandedProviders.has(snap.providerId);
				const caret = hasBuckets ? (isExpanded ? glyphs.caretDown : glyphs.caretRight) : " ";
				const stateTag =
					snap.state === "live"
						? paint("live", PALETTE.success)
						: snap.state === "cached"
							? paint("cached", PALETTE.accent)
							: formatFallbackStatus(snap);
				const left = `${caret} ${paint(sanitizeText(snap.label), PALETTE.bold)} [${stateTag}]`;
				const right = paint(`updated ${formatRelativeAge(snap.fetchedAt, now)}`, PALETTE.inkMuted);
				const gap = Math.max(1, innerW - visibleWidth(left) - visibleWidth(right));
				const fittedHeader = fitLine(`${left}${" ".repeat(gap)}${right}`, innerW);
				const blockStart = bodyRows.length;
				bodyRows.push({
					line: isSelected ? sanitizeText(paintSelectedRow(fittedHeader)) : fittedHeader,
					providerId: snap.providerId,
					hasBuckets,
					isProviderHeader: true,
				});
				if (snap.windows.length > 0) {
					for (const win of snap.windows) {
						const bar = renderQuotaFillBar(win.remainingPercent, barW, win.severity);
						const reset = formatResetCountdown(win.resetsAt, now);
						const usage =
							win.used != null && win.limit != null
								? paint(` (${win.used}/${win.limit}${win.unit ? ` ${sanitizeText(win.unit)}` : ""})`, PALETTE.inkMuted)
								: "";
						const badge = SEVERITY_BADGE[win.severity] ?? "";
						const winLabel = padRight(truncateToWidth(sanitizeText(win.label), labelW, labelW > 1 ? "…" : ""), labelW);
						bodyRows.push({
							line: fitLine(`   ${winLabel} ${bar} ${formatPct(win.remainingPercent, win.severity, true)}${reset ? paint(` resets ${reset}`, PALETTE.inkMuted) : ""}${usage}${badge ? ` ${badge}` : ""}`, innerW),
						});
					}
				} else if (snap.state === "error" && snap.error) {
					bodyRows.push({ line: fitLine(`   ${paint(sanitizeText(snap.error), PALETTE.danger)}`, innerW) });
				}
				if (hasBuckets && isExpanded && snap.modelBuckets) {
					for (const bucket of snap.modelBuckets) {
						bodyRows.push({ line: this.renderBucketRow(bucket, innerW, barW, now) });
					}
				}
				if (isSelected) {
					selectedStart = blockStart;
					selectedEnd = bodyRows.length - 1;
				}
			}
		}

		if (innerH <= 0 || bodyRows.length <= innerH) {
			this.scrollOffset = 0;
		} else {
			this.scrollOffset = ensureScrollVisible(selectedStart, this.scrollOffset, innerH, bodyRows.length);
			if (selectedEnd >= this.scrollOffset + innerH && selectedEnd - selectedStart + 1 <= innerH) {
				this.scrollOffset = Math.min(bodyRows.length - innerH, selectedEnd - innerH + 1);
			}
		}

		const visibleRows = innerH > 0 ? bodyRows.slice(this.scrollOffset, this.scrollOffset + innerH) : [];
		for (let i = 0; i < visibleRows.length; i++) {
			const row = visibleRows[i]!;
			if (row.isProviderHeader && row.providerId && innerW > 0) {
				this.hits.add(
					xOffset + 1,
					yOffset + 1 + i,
					innerW,
					1,
					row.hasBuckets ? { type: "toggle_buckets", providerId: row.providerId } : { type: "select_provider", providerId: row.providerId },
				);
			}
		}

		const unsupportedLabel = `u ${this.showUnsupported ? "hide" : "show"} unsupported`;
		const rendered = renderBoxPane({
			title: "Provider Quota & Headroom",
			rightLabel: `${visible.length}/${this.snapshots.length} providers`,
			bottomLeft: `j/k nav · Enter buckets · r refresh · ${unsupportedLabel} · q close`,
			width: safeW,
			height: safeH,
			focused: true,
			lines: visibleRows.map((r) => r.line),
		})
			.slice(0, safeH)
			.map((line) => {
				const safe = sanitizeText(line);
				return visibleWidth(safe) > safeW ? truncateToWidth(safe, safeW, "") : safe;
			});

		if (safeH >= 2 && rendered.length === safeH) {
			const bottomPlain = rendered[safeH - 1]!.replace(ANSI_SGR_RE, "");
			const footerActions: Array<[string, QuotaModalHitAction]> = [
				["r refresh", { type: "refresh" }],
				[unsupportedLabel, { type: "toggle_unsupported" }],
				["q close", { type: "close" }],
			];
			for (const [label, action] of footerActions) {
				const idx = bottomPlain.indexOf(label);
				if (idx < 0) continue;
				const col = visibleWidth(bottomPlain.slice(0, idx));
				const itemW = visibleWidth(label);
				if (col + itemW <= safeW) this.hits.add(xOffset + col, yOffset + safeH - 1, itemW, 1, action);
			}
		}
		return rendered;
	}

	private renderBucketRow(bucket: ModelQuotaBucket, innerW: number, barW: number, now: number): string {
		const bar = renderQuotaFillBar(bucket.remainingPercent, Math.max(2, barW - 2), bucket.severity);
		const tierStr = bucket.tier ? paint(` [${sanitizeText(bucket.tier)}]`, PALETTE.inkMuted) : "";
		const reset = formatResetCountdown(bucket.resetsAt, now);
		const name = sanitizeText(bucket.label ?? bucket.modelId);
		return fitLine(`     · ${name}${tierStr} ${bar} ${formatPct(bucket.remainingPercent, bucket.severity)}${reset ? paint(` ${reset}`, PALETTE.inkMuted) : ""}`, innerW);
	}
}
