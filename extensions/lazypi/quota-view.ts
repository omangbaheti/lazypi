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

export interface QuotaModalHitRegion {
	x: number;
	y: number;
	width: number;
	height: number;
	action:
		| { type: "select_provider"; providerId: string }
		| { type: "toggle_buckets"; providerId: string }
		| { type: "refresh" }
		| { type: "toggle_unsupported" }
		| { type: "close" };
}

export interface QuotaModalRenderOptions {
	xOffset?: number;
	yOffset?: number;
}

const ANSI_SGR_RE = /\[[0-9;?]*[ -/]*[@-~]/g;

function sanitizeText(value: string): string {
	return stripForcedBg(sanitizeTerminalLine(value));
}

function stripSgr(value: string): string {
	return value.replace(ANSI_SGR_RE, "");
}

function fitLine(line: string, width: number): string {
	if (width <= 0) return "";
	const safe = sanitizeText(line);
	if (visibleWidth(safe) <= width) {
		return padRight(safe, width);
	}
	const clipped = truncateToWidth(safe, width, width > 1 ? "…" : "");
	return padRight(sanitizeText(clipped), width);
}

function severityColor(severity: QuotaSeverity): string {
	switch (severity) {
		case "ok":
			return PALETTE.success;
		case "warning":
			return PALETTE.accent;
		case "critical":
		case "exhausted":
			return PALETTE.danger;
		default:
			return PALETTE.inkMuted;
	}
}

function severityBadge(severity: QuotaSeverity): string {
	switch (severity) {
		case "exhausted":
			return paint("[EXHAUSTED]", PALETTE.danger, PALETTE.bold);
		case "critical":
			return paint("[CRIT]", PALETTE.danger, PALETTE.bold);
		case "warning":
			return paint("[WARN]", PALETTE.accent, PALETTE.bold);
		default:
			return "";
	}
}

/**
 * Renders a quota remaining bar using the exact same block fill style as the Context bar
 * (`████████` / `░░░░░░░░` in Unicode, `#`/`-` in ASCII, with sub-cell tiny indicator).
 */
export function renderQuotaFillBar(
	remainingPercent: number | null,
	barWidth = 8,
	severity?: QuotaSeverity,
): string {
	const glyphs = getGlyphs();
	const isAscii = glyphs.waveOn === "#";
	const fillChar = isAscii ? "#" : "█";
	const emptyChar = isAscii ? "-" : "░";
	const tinyChar = glyphs.barTiny;
	const w = Math.max(1, barWidth);
	if (remainingPercent == null || !Number.isFinite(remainingPercent)) {
		return paint(emptyChar.repeat(w), PALETTE.border);
	}
	const clamped = Math.max(0, Math.min(100, remainingPercent));
	const sev = severity ?? classifyQuotaSeverity(clamped);
	const color = severityColor(sev);
	const filled = Math.round((clamped / 100) * w);
	if (filled > 0) {
		const n = Math.min(w, filled);
		return `${paint(fillChar.repeat(n), color)}${n < w ? paint(emptyChar.repeat(w - n), PALETTE.border) : ""}`;
	}
	if (clamped > 0 && w >= 2) {
		return `${paint(tinyChar, color)}${paint(emptyChar.repeat(w - 1), PALETTE.border)}`;
	}
	return paint(emptyChar.repeat(w), PALETTE.border);
}

function renderProgressBar(
	remainingPercent: number | null,
	barWidth: number,
	severity: QuotaSeverity,
): string {
	return renderQuotaFillBar(remainingPercent, barWidth, severity);
}

/**
 * Formats the active harness/provider's 5-hour quota bar for the bottom status bar
 * using the exact same block fill bar style as Context (e.g. `AGY 5h (4h 23m) ███████░ 85%`).
 * Placing the reset countdown beside the `5h` label preserves right-edge vertical alignment
 * with the stacked Context fill bar above it.
 */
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
	const picked = pickActiveFiveHourQuota(snapshots, {
		provider: opts?.provider,
		modelId: opts?.modelId,
	});
	if (!picked || picked.window.remainingPercent == null) return "";
	const barWidth = Math.max(4, opts?.barWidth ?? 8);
	const pct = Math.round(picked.window.remainingPercent);
	const pctStr = opts?.padPercent ? `${pct}%`.padEnd(4, " ") : `${pct}%`;
	const bar = renderQuotaFillBar(picked.window.remainingPercent, barWidth, picked.window.severity);
	const pctColor =
		picked.window.severity === "exhausted" || picked.window.severity === "critical"
			? PALETTE.danger
			: picked.window.severity === "warning"
				? PALETTE.accent
				: PALETTE.inkMuted;
	const winTag = sanitizeText(picked.window.label || "5h").trim() || "5h";
	const reset = opts?.showReset !== false ? formatResetCountdown(picked.window.resetsAt, opts?.now) : "";
	const winWithReset = reset ? `${winTag} (${reset})` : winTag;
	const prefix =
		opts?.showProvider === false
			? paint(winWithReset, PALETTE.inkMuted)
			: paint(`${picked.shortLabel} ${winWithReset}`, PALETTE.inkMuted);
	return stripForcedBg(sanitizeTerminalLine(`${prefix} ${bar} ${paint(pctStr, pctColor)}`));
}

function pickPrimaryWindow(snap: ProviderQuotaSnapshot): QuotaWindow | null {
	if (snap.windows.length === 0) return null;
	const valid = snap.windows.filter((w) => w.remainingPercent != null);
	if (valid.length === 0) return snap.windows[0] ?? null;
	return valid.reduce((a, b) =>
		(a.remainingPercent ?? 100) <= (b.remainingPercent ?? 100) ? a : b,
	);
}

function formatFallbackStatus(snap: ProviderQuotaSnapshot): string {
	switch (snap.state) {
		case "unauthenticated":
			return paint("unauthenticated", PALETTE.inkMuted);
		case "unsupported":
			return paint("unsupported", PALETTE.inkMuted);
		case "error": {
			const errText = snap.error ? sanitizeText(snap.error) : "";
			return paint(errText ? `error: ${errText}` : "error", PALETTE.danger);
		}
		default:
			return paint("no data", PALETTE.inkMuted);
	}
}

/**
 * Compact block suitable for [4] Context showing each provider's remaining bar, %,
 * reset countdown, warning badge, or concise fallback status.
 * Uses adaptive ANSI only (zero forced RGB backgrounds) and strictly respects width.
 */
export function renderContextQuotaSection(
	snapshots: readonly ProviderQuotaSnapshot[],
	width: number,
	opts?: { now?: number; thresholds?: Partial<QuotaThresholds> },
): string[] {
	if (!Number.isFinite(width) || width <= 0) return [];
	const safeW = Math.floor(width);
	const now = opts?.now ?? Date.now();
	const glyphs = getGlyphs();
	const lines: string[] = [];

	const header = paint(`${glyphs.diamond} Provider Quota`, PALETTE.info, PALETTE.bold);
	lines.push(fitLine(header, safeW));

	if (snapshots.length === 0) {
		lines.push(fitLine(paint("  No quota providers configured", PALETTE.inkMuted), safeW));
		return lines;
	}

	const barW = safeW >= 56 ? 10 : safeW >= 40 ? 8 : Math.max(2, Math.min(5, safeW - 6));
	const nameW = safeW >= 56 ? 12 : Math.max(2, Math.min(9, safeW - 4));

	for (const snap of snapshots) {
		const cleanLabel = sanitizeText(snap.label);
		const name = truncateToWidth(cleanLabel, nameW, nameW > 1 ? "…" : "");
		const paddedName = padRight(paint(name, PALETTE.bold), nameW);
		const primary = pickPrimaryWindow(snap);

		if ((snap.state === "live" || snap.state === "cached") && primary) {
			const bar = renderProgressBar(primary.remainingPercent, barW, primary.severity);
			const pctText =
				primary.remainingPercent != null
					? paint(`${Math.round(primary.remainingPercent)}%`, severityColor(primary.severity), PALETTE.bold)
					: paint("n/a", PALETTE.inkMuted);
			const winTag = paint(sanitizeText(primary.label), PALETTE.inkMuted);
			const reset = formatResetCountdown(primary.resetsAt, now);
			const resetText = reset ? paint(` ${glyphs.arrowRight} ${reset}`, PALETTE.inkMuted) : "";
			const staleTag = snap.state === "cached" ? paint(" (cached)", PALETTE.inkMuted) : "";
			const badge = severityBadge(primary.severity);
			const badgeText = badge ? ` ${badge}` : "";
			const row = `  ${paddedName} ${bar} ${pctText} ${winTag}${resetText}${staleTag}${badgeText}`;
			lines.push(fitLine(row, safeW));
		} else {
			const fallback = formatFallbackStatus(snap);
			const row = `  ${paddedName} ${fallback}`;
			lines.push(fitLine(row, safeW));
		}
	}

	return lines;
}

// ============================================================================
// QuotaModalController
// ============================================================================

export interface QuotaModalOptions {
	snapshots?: readonly ProviderQuotaSnapshot[];
	thresholds?: Partial<QuotaThresholds>;
	onRefresh?: () => void;
	onClose?: () => void;
	nowFn?: () => number;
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
	private hitRegions: QuotaModalHitRegion[] = [];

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
		if (this.showUnsupported) return this.snapshots;
		return this.snapshots.filter(
			(s) => s.state !== "unsupported" && s.state !== "unauthenticated",
		);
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
		return this.hitRegions;
	}

	private clampSelection(): void {
		const visible = this.getVisibleSnapshots();
		if (visible.length === 0) {
			this.selectedIndex = 0;
			this.scrollOffset = 0;
		} else {
			this.selectedIndex = Math.max(0, Math.min(this.selectedIndex, visible.length - 1));
		}
	}

	handleKey(key: string): boolean {
		if (this.closed) return false;
		if (isKeyRelease(key)) return true;

		const visible = this.getVisibleSnapshots();
		if (
			key === "Escape" ||
			matchesKey(key, "escape") ||
			matchesKey(key, "q") ||
			matchesKey(key, "shift+q") ||
			key === "q" ||
			key === "Q"
		) {
			this.closed = true;
			this.onClose?.();
			return true;
		}

		const scroll = getVerticalScrollCounts(key, key.length === 1 ? key : undefined);
		if (
			key === "ArrowDown" ||
			matchesKey(key, "down") ||
			matchesKey(key, "j") ||
			scroll.lowerJCount > 0
		) {
			if (visible.length > 0) {
				this.selectedIndex = (this.selectedIndex + 1) % visible.length;
			}
			return true;
		}

		if (
			key === "ArrowUp" ||
			matchesKey(key, "up") ||
			matchesKey(key, "k") ||
			scroll.lowerKCount > 0
		) {
			if (visible.length > 0) {
				this.selectedIndex = (this.selectedIndex - 1 + visible.length) % visible.length;
			}
			return true;
		}

		if (
			key === "Enter" ||
			matchesKey(key, "enter") ||
			matchesKey(key, "return") ||
			matchesKey(key, "space") ||
			key === "\r" ||
			key === "\n" ||
			key === " "
		) {
			const selected = visible[this.selectedIndex];
			if (selected && selected.modelBuckets && selected.modelBuckets.length > 0) {
				if (this.expandedProviders.has(selected.providerId)) {
					this.expandedProviders.delete(selected.providerId);
				} else {
					this.expandedProviders.add(selected.providerId);
				}
			}
			return true;
		}

		if (matchesKey(key, "r") || matchesKey(key, "shift+r") || key === "r" || key === "R") {
			this.onRefresh?.();
			return true;
		}

		if (matchesKey(key, "u") || matchesKey(key, "shift+u") || key === "u" || key === "U") {
			this.showUnsupported = !this.showUnsupported;
			this.clampSelection();
			return true;
		}

		// Consume unrecognized keys while modal is open so they never leak to workspace panes
		return true;
	}

	handleClick(x: number, y: number): boolean {
		for (const region of this.hitRegions) {
			if (
				x >= region.x &&
				x < region.x + region.width &&
				y >= region.y &&
				y < region.y + region.height
			) {
				const { action } = region;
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
				if (action.type === "select_provider" || action.type === "toggle_buckets") {
					const visible = this.getVisibleSnapshots();
					const idx = visible.findIndex((s) => s.providerId === action.providerId);
					if (idx >= 0) {
						this.selectedIndex = idx;
						const snap = visible[idx]!;
						if (snap.modelBuckets && snap.modelBuckets.length > 0) {
							if (this.expandedProviders.has(snap.providerId)) {
								this.expandedProviders.delete(snap.providerId);
							} else {
								this.expandedProviders.add(snap.providerId);
							}
						}
					}
					return true;
				}
			}
		}
		return false;
	}

	render(width: number, height: number, options?: QuotaModalRenderOptions): string[] {
		if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) {
			this.hitRegions = [];
			return [];
		}
		const safeW = Math.floor(width);
		const safeH = Math.floor(height);
		const xOffset = options?.xOffset ?? 0;
		const yOffset = options?.yOffset ?? 0;
		const innerW = Math.max(0, safeW - 2);
		const innerH = Math.max(0, safeH - 2);
		const now = this.nowFn();
		const glyphs = getGlyphs();
		this.hitRegions = [];

		const bodyRows: ModalBodyRow[] = [];
		const visible = this.getVisibleSnapshots();
		this.clampSelection();

		// 1. Warnings banner
		const warnings = getQuotaWarnings(this.snapshots, this.thresholds, now);
		if (warnings.length > 0 && innerW > 0) {
			const top = warnings[0]!;
			const more = warnings.length > 1 ? ` (+${warnings.length - 1} more)` : "";
			const color = top.severity === "warning" ? PALETTE.accent : PALETTE.danger;
			const safeMsg = sanitizeText(top.message);
			const banner = paint(`! ${safeMsg}${more}`, color, PALETTE.bold);
			bodyRows.push({ line: fitLine(banner, innerW) });
			bodyRows.push({ line: "" });
		}

		// 2. Provider list
		let selectedStart = 0;
		let selectedEnd = 0;

		if (visible.length === 0) {
			if (innerW > 0) {
				bodyRows.push({
					line: fitLine(
						paint(
							this.showUnsupported
								? "No providers available. Press r to refresh."
								: "No active providers. Press u to show unsupported.",
							PALETTE.inkMuted,
						),
						innerW,
					),
				});
			}
		} else if (innerW > 0) {
			const barW = innerW >= 80 ? 16 : innerW >= 54 ? 10 : Math.max(2, Math.min(6, innerW - 6));
			for (let i = 0; i < visible.length; i++) {
				const snap = visible[i]!;
				const isSelected = i === this.selectedIndex;
				const hasBuckets = Boolean(snap.modelBuckets && snap.modelBuckets.length > 0);
				const isExpanded = this.expandedProviders.has(snap.providerId);
				const caret = hasBuckets ? (isExpanded ? glyphs.caretDown : glyphs.caretRight) : " ";
				const age = formatRelativeAge(snap.fetchedAt, now);
				const stateTag =
					snap.state === "live"
						? paint("live", PALETTE.success)
						: snap.state === "cached"
							? paint("cached", PALETTE.accent)
							: formatFallbackStatus(snap);
				const cleanLabel = sanitizeText(snap.label);
				const headerLeft = `${caret} ${paint(cleanLabel, PALETTE.bold)} [${stateTag}]`;
				const headerRight = paint(`updated ${age}`, PALETTE.inkMuted);
				const gap = Math.max(1, innerW - visibleWidth(headerLeft) - visibleWidth(headerRight));
				const rawHeader = truncateToWidth(
					`${headerLeft}${" ".repeat(gap)}${headerRight}`,
					innerW,
					innerW > 1 ? "…" : "",
				);
				const fittedHeader = padRight(sanitizeText(rawHeader), innerW);
				const headerLine = isSelected ? sanitizeText(paintSelectedRow(fittedHeader)) : fittedHeader;

				const blockStart = bodyRows.length;
				bodyRows.push({
					line: headerLine,
					providerId: snap.providerId,
					hasBuckets,
					isProviderHeader: true,
				});

				// Windows
				if (snap.windows.length > 0) {
					for (const win of snap.windows) {
						const bar = renderProgressBar(win.remainingPercent, barW, win.severity);
						const pct =
							win.remainingPercent != null
								? paint(`${Math.round(win.remainingPercent)}%`, severityColor(win.severity), PALETTE.bold)
								: paint("n/a", PALETTE.inkMuted);
						const reset = formatResetCountdown(win.resetsAt, now);
						const resetStr = reset ? paint(` resets ${reset}`, PALETTE.inkMuted) : "";
						const safeUnit = win.unit ? sanitizeText(win.unit) : "";
						const usageStr =
							win.used != null && win.limit != null
								? paint(` (${win.used}/${win.limit}${safeUnit ? ` ${safeUnit}` : ""})`, PALETTE.inkMuted)
								: "";
						const badge = severityBadge(win.severity);
						const badgeStr = badge ? ` ${badge}` : "";
						const labelW = innerW >= 60 ? 10 : Math.max(2, Math.min(7, innerW - 6));
						const cleanWinLabel = sanitizeText(win.label);
						const winLabel = padRight(truncateToWidth(cleanWinLabel, labelW, labelW > 1 ? "…" : ""), labelW);
						const row = `   ${winLabel} ${bar} ${pct}${resetStr}${usageStr}${badgeStr}`;
						bodyRows.push({ line: fitLine(row, innerW) });
					}
				} else if (snap.state === "error" && snap.error) {
					bodyRows.push({
						line: fitLine(`   ${paint(sanitizeText(snap.error), PALETTE.danger)}`, innerW),
					});
				}

				// Expandable model/tier buckets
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

		// 3. Vertical scroll offset tracking so selected provider stays visible
		if (innerH <= 0 || bodyRows.length <= innerH) {
			this.scrollOffset = 0;
		} else {
			const maxOffset = Math.max(0, bodyRows.length - innerH);
			this.scrollOffset = Math.max(0, Math.min(this.scrollOffset, maxOffset));
			if (selectedStart < this.scrollOffset) {
				this.scrollOffset = selectedStart;
			} else if (selectedStart >= this.scrollOffset + innerH) {
				this.scrollOffset = Math.min(maxOffset, selectedStart - innerH + 1);
			} else if (
				selectedEnd >= this.scrollOffset + innerH &&
				selectedEnd - selectedStart + 1 <= innerH
			) {
				this.scrollOffset = Math.min(maxOffset, selectedEnd - innerH + 1);
			}
		}

		const visibleRows = innerH > 0 ? bodyRows.slice(this.scrollOffset, this.scrollOffset + innerH) : [];
		for (let i = 0; i < visibleRows.length; i++) {
			const row = visibleRows[i]!;
			if (row.isProviderHeader && row.providerId && innerW > 0) {
				this.hitRegions.push({
					x: xOffset + 1,
					y: yOffset + 1 + i,
					width: innerW,
					height: 1,
					action: row.hasBuckets
						? { type: "toggle_buckets", providerId: row.providerId }
						: { type: "select_provider", providerId: row.providerId },
				});
			}
		}

		const unsupportedLabel = `u ${this.showUnsupported ? "hide" : "show"} unsupported`;
		const bottomLeft = `j/k nav · Enter buckets · r refresh · ${unsupportedLabel} · q close`;
		const rightLabel = `${visible.length}/${this.snapshots.length} providers`;

		const renderedRaw = renderBoxPane({
			title: "Provider Quota & Headroom",
			rightLabel,
			bottomLeft,
			width: safeW,
			height: safeH,
			focused: true,
			lines: visibleRows.map((r) => r.line),
		});

		const rendered = renderedRaw
			.slice(0, safeH)
			.map((line) => {
				const safe = sanitizeText(line);
				return visibleWidth(safe) > safeW ? truncateToWidth(safe, safeW, "") : safe;
			});

		// Footer hit regions aligned to exact rendered bottom border columns
		if (safeH >= 2 && rendered.length === safeH) {
			const bottomPlain = stripSgr(rendered[safeH - 1]!);
			const footerActions: Array<{
				label: string;
				action: QuotaModalHitRegion["action"];
			}> = [
				{ label: "r refresh", action: { type: "refresh" } },
				{ label: unsupportedLabel, action: { type: "toggle_unsupported" } },
				{ label: "q close", action: { type: "close" } },
			];
			for (const item of footerActions) {
				const idx = bottomPlain.indexOf(item.label);
				if (idx < 0) continue;
				const col = visibleWidth(bottomPlain.slice(0, idx));
				const itemW = visibleWidth(item.label);
				if (col < safeW && col + itemW <= safeW) {
					this.hitRegions.push({
						x: xOffset + col,
						y: yOffset + safeH - 1,
						width: itemW,
						height: 1,
						action: item.action,
					});
				}
			}
		}

		return rendered;
	}

	private renderBucketRow(
		bucket: ModelQuotaBucket,
		innerW: number,
		barW: number,
		now: number,
	): string {
		const bar = renderProgressBar(bucket.remainingPercent, Math.max(2, barW - 2), bucket.severity);
		const pct =
			bucket.remainingPercent != null
				? paint(`${Math.round(bucket.remainingPercent)}%`, severityColor(bucket.severity))
				: paint("n/a", PALETTE.inkMuted);
		const tierStr = bucket.tier ? paint(` [${sanitizeText(bucket.tier)}]`, PALETTE.inkMuted) : "";
		const reset = formatResetCountdown(bucket.resetsAt, now);
		const resetStr = reset ? paint(` ${reset}`, PALETTE.inkMuted) : "";
		const name = sanitizeText(bucket.label ?? bucket.modelId);
		const row = `     · ${name}${tierStr} ${bar} ${pct}${resetStr}`;
		return fitLine(row, innerW);
	}
}
