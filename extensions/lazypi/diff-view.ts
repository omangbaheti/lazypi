import type { Theme } from "@earendil-works/pi-coding-agent";
import { truncateToWidth } from "@earendil-works/pi-tui";
import { PALETTE, fillRow, padRight, paint, paintSelectedRow } from "./ansi.ts";
import type { CheckpointStore } from "./checkpoints.ts";
import { LruCache } from "./fs-utils.ts";
import { normalizeDiffPath } from "./git.ts";
import type { PanelContentRect } from "./mouse.ts";
import { highlightDiffLinesForFile, resolveDiffHighlightBg } from "./raw-highlight.ts";
import { getGlyphs } from "./terminal.ts";
import { paintDiffStatus, wrapDiffLine } from "./transcript-renderer.ts";
import type { Checkpoint, DiffHunkLine, DiffScope, FileDiffRecord, GitSummary, HitRegion } from "./types.ts";
import { clampIndex, ensureScrollVisible } from "./ui-kit.ts";

export interface DiffViewportState {
	diffScope: DiffScope;
	diffSubFocus: "files" | "diff";
	diffFileIdx: number;
	diffListScroll: number;
	outputScroll: number;
	diffFilesWidthRatio: number;
	isOutputFocused: boolean;
}

export interface DiffViewportResult {
	lines: string[];
	diffFileIdx: number;
	diffListScroll: number;
	outputScroll: number;
	lastOutputMaxScroll: number;
	lastOutputViewportHeight: number;
	diffListBounds: { startX: number; endX: number; startY: number; endY: number } | undefined;
}

const wrappedDiffCache = new LruCache<string, string[]>(16, 2 * 1024 * 1024, (lines) => {
	let bytes = 64;
	for (let i = 0; i < lines.length; i++) bytes += lines[i]!.length * 2 + 16;
	return bytes;
});

function hashDiffLines(lines: readonly DiffHunkLine[]): string {
	let h1 = 0x811c9dc5;
	let h2 = 0x9e3779b9;
	for (let i = 0; i < lines.length; i++) {
		const dl = lines[i]!;
		const k = dl.kind.charCodeAt(0) ^ ((dl.lineNo ?? -1) * 31);
		h1 = Math.imul(h1 ^ k, 0x01000193);
		h2 = Math.imul(h2 ^ (k + i), 0x01000193);
		for (let j = 0; j < dl.text.length; j++) {
			const c = dl.text.charCodeAt(j);
			h1 = Math.imul(h1 ^ c, 0x01000193);
			h2 = Math.imul(h2 ^ ((c << 5) ^ j), 0x01000193);
		}
	}
	return `${lines.length}:${(h1 >>> 0).toString(36)}:${(h2 >>> 0).toString(36)}`;
}

function getWrappedDiffLines(selectedFile: FileDiffRecord, width: number, theme?: Theme): string[] {
	const diffBg = resolveDiffHighlightBg(theme);
	const cacheKey = `${selectedFile.path}\0${width}\0${diffBg.addBg}\0${diffBg.delBg}\0${hashDiffLines(selectedFile.lines)}`;
	const cached = wrappedDiffCache.get(cacheKey);
	if (cached) return cached;

	let maxLineNo = 0;
	for (const dl of selectedFile.lines) if (dl.lineNo !== undefined && dl.lineNo > maxLineNo) maxLineNo = dl.lineNo;
	const gutterWidth = Math.max(4, String(maxLineNo).length);
	const highlighted = highlightDiffLinesForFile(selectedFile.path, selectedFile.lines);
	const wrapped: string[] = [];
	for (let i = 0; i < selectedFile.lines.length; i++) {
		wrapped.push(...wrapDiffLine(selectedFile.lines[i]!, width, gutterWidth, highlighted[i], diffBg));
	}
	wrappedDiffCache.set(cacheKey, wrapped);
	return wrapped;
}

function renderDiffFileRow(f: FileDiffRecord, isSel: boolean, filesFocused: boolean, rowW: number, showStats: boolean, slashSep: boolean): string {
	const st = f.status ?? "M";
	const sep = slashSep ? "/" : " ";
	const pathBudget = Math.max(4, rowW - 1);
	if (isSel && filesFocused) {
		const leftText = ` ${st} ${f.path}`;
		return paintSelectedRow(showStats ? fillRow(leftText, `+${f.added}${sep}-${f.removed} `, rowW) : padRight(truncateToWidth(leftText, pathBudget, "…"), rowW));
	}
	const leftStyled = ` ${paintDiffStatus(st)} ${paint(f.path, isSel ? PALETTE.accent : PALETTE.ink, isSel ? PALETTE.bold : "")}`;
	if (!showStats) return padRight(truncateToWidth(leftStyled, pathBudget, "…"), rowW);
	return fillRow(leftStyled, `${paint(`+${f.added}`, PALETTE.success)}${sep}${paint(`-${f.removed}`, PALETTE.danger)} `, rowW);
}

export function getAllChangedFiles(checkpoints: CheckpointStore, git: GitSummary, cwd?: string): FileDiffRecord[] {
	const combined: FileDiffRecord[] = [];
	const seen = new Set<string>();
	for (const gd of git.diffs ?? []) {
		const key = normalizeDiffPath(gd.path, cwd);
		if (!seen.has(key)) {
			seen.add(key);
			combined.push({ ...gd, path: key, source: gd.source ?? "git", status: gd.status ?? "M" });
		}
	}
	for (const sd of checkpoints.getSessionDiffs(cwd)) {
		const key = normalizeDiffPath(sd.path, cwd);
		if (!seen.has(key)) {
			seen.add(key);
			combined.push(sd);
		}
	}
	return combined;
}

export function getCheckpointDiffFiles(selectedCkpt: Checkpoint | undefined, cwd?: string, git?: GitSummary): FileDiffRecord[] {
	if (!selectedCkpt) return [];
	let gitByPath: Map<string, FileDiffRecord> | undefined;
	return selectedCkpt.diffs.map((d) => {
		const key = normalizeDiffPath(d.path, cwd);
		if (d.lines.length === 0) {
			if (!gitByPath && git?.diffs) gitByPath = new Map(git.diffs.map((gd) => [normalizeDiffPath(gd.path, cwd), gd]));
			const gitMatch = gitByPath?.get(key);
			if (gitMatch) {
				return { ...gitMatch, path: key, status: gitMatch.status ?? d.status ?? "M", source: "checkpoint", checkpointId: selectedCkpt.id };
			}
			return {
				...d, path: key, status: d.status ?? "M", source: d.source ?? "checkpoint", checkpointId: selectedCkpt.id,
				lines: [{ kind: "hunk", text: `@@ ${d.status === "A" ? "created" : "modified"} ${key} in ${selectedCkpt.id} @@` }],
			};
		}
		return { ...d, path: key, status: d.status ?? "M", source: d.source ?? "checkpoint", checkpointId: selectedCkpt.id };
	});
}

export function getActiveDiffCount(diffScope: DiffScope, checkpoints: CheckpointStore, selectedCkpt: Checkpoint | undefined, git: GitSummary, cwd?: string): number {
	if (diffScope === "checkpoint" && selectedCkpt) return selectedCkpt.diffs.length;
	const seen = new Set<string>();
	for (const gd of git.diffs ?? []) seen.add(normalizeDiffPath(gd.path, cwd));
	checkpoints.collectSessionDiffPaths(cwd, seen);
	return seen.size;
}

export function renderDiffViewport(options: {
	startX: number;
	startY: number;
	width: number;
	height: number;
	allFiles: readonly FileDiffRecord[];
	ckptFiles: readonly FileDiffRecord[];
	selectedCkpt: Checkpoint | undefined;
	state: DiffViewportState;
	hitRegions: HitRegion[];
	panelRects?: PanelContentRect[];
	theme?: Theme;
}): DiffViewportResult {
	const { startX, startY, width, height, allFiles, ckptFiles, selectedCkpt, state, hitRegions, panelRects, theme } = options;
	const effectiveScope: DiffScope = state.diffScope === "checkpoint" && selectedCkpt ? "checkpoint" : "all";
	const files = effectiveScope === "checkpoint" ? ckptFiles : allFiles;
	const out: string[] = [];

	const ckptRaw = selectedCkpt ? `${selectedCkpt.id} (${ckptFiles.length})` : undefined;
	const allRaw = `All changed (${allFiles.length})`;
	const sepRaw = " · ";
	let totalAdd = 0;
	let totalDel = 0;
	for (const f of files) {
		totalAdd += f.added;
		totalDel += f.removed;
	}
	const ckptStyled = ckptRaw ? paint(ckptRaw, effectiveScope === "checkpoint" ? PALETTE.accent : PALETTE.inkMuted, effectiveScope === "checkpoint" ? PALETTE.bold : "") : "";
	const allStyled = paint(allRaw, effectiveScope === "all" ? PALETTE.accent : PALETTE.inkMuted, effectiveScope === "all" ? PALETTE.bold : "");
	out.push(
		fillRow(
			ckptRaw ? ` ${ckptStyled}${paint(sepRaw, PALETTE.border)}${allStyled}` : ` ${allStyled}`,
			files.length > 1 ? `${paint(`+${totalAdd}`, PALETTE.success)} ${paint(`-${totalDel}`, PALETTE.danger)} ` : "",
			width,
		),
	);
	if (ckptRaw) {
		hitRegions.push(
			{ x: startX + 1, y: startY, width: ckptRaw.length, height: 1, action: { type: "select_diff_scope", scope: "checkpoint" } },
			{ x: startX + 1 + ckptRaw.length + sepRaw.length, y: startY, width: allRaw.length, height: 1, action: { type: "select_diff_scope", scope: "all" } },
		);
	} else {
		hitRegions.push({ x: startX + 1, y: startY, width: allRaw.length, height: 1, action: { type: "select_diff_scope", scope: "all" } });
	}

	if (files.length === 0) {
		const emptyMsg =
			effectiveScope === "checkpoint" && selectedCkpt
				? `  No file changes recorded in ${selectedCkpt.id}. Press s for all changed files (${allFiles.length}).`
				: "  Working tree clean — no changed files.";
		out.push(padRight(` ${paint("─".repeat(Math.max(4, width - 2)), PALETTE.border)}`, width), padRight("", width), padRight(paint(emptyMsg, PALETTE.inkMuted), width));
		while (out.length < height) out.push(padRight("", width));
		return {
			lines: out.slice(0, height), diffFileIdx: state.diffFileIdx, diffListScroll: state.diffListScroll,
			outputScroll: 0, lastOutputMaxScroll: 0, lastOutputViewportHeight: Math.max(1, height - 1), diffListBounds: undefined,
		};
	}

	const diffFileIdx = clampIndex(state.diffFileIdx, files.length);
	const selectedFile = files[diffFileIdx]!;
	const selSt = selectedFile.status ?? "M";
	const filesFocused = state.isOutputFocused && state.diffSubFocus === "files";
	const diffFocused = state.isOutputFocused && state.diffSubFocus === "diff";
	const splitHeight = Math.max(3, height - 1);
	const splitStartY = startY + 1;
	const wide = width >= 54;

	const filesW = wide ? Math.max(18, Math.min(width - 26, Math.round(width * state.diffFilesWidthRatio))) : width;
	const diffInnerW = wide ? Math.max(10, Math.max(20, width - filesW - 1)) : width;
	const filesInnerW = wide ? Math.max(6, filesW) : width;
	const visibleFileRows = wide ? Math.max(1, splitHeight - 1) : Math.min(files.length, Math.max(1, Math.min(4, Math.floor((height - 2) * 0.35))));
	const diffListScroll = ensureScrollVisible(diffFileIdx, state.diffListScroll, visibleFileRows, files.length);
	const diffListBounds = { startX, endX: startX + filesW, startY: splitStartY, endY: splitStartY + (wide ? splitHeight : visibleFileRows) };

	const fileRows: string[] = [];
	if (wide) {
		hitRegions.push(
			{ x: startX, y: splitStartY, width: filesW, height: splitHeight, action: { type: "focus_diff_subpane", subpane: "files" } },
			{ x: startX + filesW + 1, y: splitStartY, width: diffInnerW, height: splitHeight, action: { type: "focus_diff_subpane", subpane: "diff" } },
		);
		fileRows.push(fillRow(` ${paint("Files", filesFocused ? PALETTE.accent : PALETTE.inkMuted, PALETTE.bold)}`, `${paint(`${diffFileIdx + 1}/${files.length}`, filesFocused ? PALETTE.accent : PALETTE.inkMuted)} `, filesInnerW));
	}
	for (let i = 0; i < visibleFileRows; i++) {
		const fileIdx = diffListScroll + i;
		const f = files[fileIdx];
		if (!f) {
			if (wide) fileRows.push(padRight("", filesInnerW));
			continue;
		}
		fileRows.push(renderDiffFileRow(f, fileIdx === diffFileIdx, filesFocused, filesInnerW, wide ? filesInnerW >= 44 : true, wide));
		hitRegions.push({ x: startX, y: splitStartY + (wide ? 1 : 0) + i, width: filesInnerW, height: 1, action: { type: "select_diff_file", index: fileIdx } });
	}

	if (!wide) {
		out.push(...fileRows);
		if (out.length < height) {
			out.push(fillRow(` ${paint(getGlyphs().heavyRule, diffFocused ? PALETTE.accent : PALETTE.border)} ${paintDiffStatus(selSt)} ${paint(selectedFile.path, PALETTE.accent, PALETTE.bold)}`, `${paint(`${diffFileIdx + 1}/${files.length}`, PALETTE.inkMuted)} `, width));
		}
	}

	const diffBodyHeight = wide ? Math.max(1, splitHeight - 1) : Math.max(1, height - out.length);
	if (wide) {
		panelRects?.push(
			{ id: "diff-files", x: startX, y: splitStartY + 1, width: filesInnerW, height: visibleFileRows },
			{ id: "diff-content", x: startX + filesW + 1, y: splitStartY + 1, width: diffInnerW, height: diffBodyHeight },
		);
	} else {
		panelRects?.push({ id: "diff-content", x: startX, y: startY + out.length, width, height: diffBodyHeight });
	}

	const wrappedDiff = getWrappedDiffLines(selectedFile, diffInnerW, theme);
	const maxScroll = Math.max(0, wrappedDiff.length - diffBodyHeight);
	const outputScroll = Math.max(0, Math.min(maxScroll, state.outputScroll));
	const visibleDiff = wrappedDiff.slice(outputScroll, outputScroll + diffBodyHeight);

	if (wide) {
		const scrollLabel = maxScroll > 0 ? ` · ${Math.round((outputScroll / maxScroll) * 100)}%` : "";
		const diffHeader = fillRow(
			` ${paintDiffStatus(selSt)} ${paint(selectedFile.path, diffFocused ? PALETTE.accent : PALETTE.ink, PALETTE.bold)}`,
			`${paint(`+${selectedFile.added}`, PALETTE.success)} ${paint(`-${selectedFile.removed}`, PALETTE.danger)}${scrollLabel ? paint(scrollLabel, diffFocused ? PALETTE.accent : PALETTE.inkMuted) : ""} `,
			diffInnerW,
		);
		const divider = paint("│", PALETTE.border);
		for (let r = 0; r < splitHeight; r++) {
			const rightRow = r === 0 ? diffHeader : visibleDiff[r - 1] ?? "";
			out.push(`${padRight(fileRows[r] ?? "", filesInnerW)}${divider}${padRight(rightRow, diffInnerW)}`);
		}
	} else {
		for (let i = 0; i < visibleDiff.length && out.length < height; i++) out.push(visibleDiff[i]!);
	}

	while (out.length < height) out.push(padRight("", width));
	return { lines: out.slice(0, height), diffFileIdx, diffListScroll, outputScroll, lastOutputMaxScroll: maxScroll, lastOutputViewportHeight: diffBodyHeight, diffListBounds };
}
