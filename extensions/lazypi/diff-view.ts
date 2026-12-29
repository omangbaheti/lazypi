import { PALETTE, fillRow, joinColumns, padRight, paint, paintSelectedRow, renderBoxPane } from "./ansi.ts";
import { getGlyphs } from "./terminal.ts";
import type { Theme } from "@earendil-works/pi-coding-agent";
import { truncateToWidth } from "@earendil-works/pi-tui";
import type { CheckpointStore } from "./checkpoints.ts";
import { normalizeDiffPath } from "./git.ts";
import type { PanelContentRect } from "./mouse.ts";
import { highlightDiffLinesForFile, resolveDiffHighlightBg } from "./raw-highlight.ts";
import { paintDiffStatus, wrapDiffLine } from "./transcript-renderer.ts";
import type { Checkpoint, DiffScope, FileDiffRecord, GitSummary, HitRegion } from "./types.ts";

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

export function getAllChangedFiles(
	checkpoints: CheckpointStore,
	git: GitSummary,
	cwd?: string,
): FileDiffRecord[] {
	const combined: FileDiffRecord[] = [];
	const seen = new Set<string>();

	for (const gd of git.diffs ?? []) {
		const key = normalizeDiffPath(gd.path, cwd);
		if (seen.has(key)) continue;
		seen.add(key);
		combined.push({
			...gd,
			path: key,
			source: gd.source ?? "git",
			status: gd.status ?? "M",
		});
	}

	for (const sd of checkpoints.getSessionDiffs(cwd)) {
		const key = normalizeDiffPath(sd.path, cwd);
		if (seen.has(key)) continue;
		seen.add(key);
		combined.push(sd);
	}

	return combined;
}

export function getCheckpointDiffFiles(
	selectedCkpt: Checkpoint | undefined,
	cwd?: string,
	git?: GitSummary,
): FileDiffRecord[] {
	if (!selectedCkpt) return [];
	let gitByPath: Map<string, FileDiffRecord> | undefined;
	return selectedCkpt.diffs.map((d) => {
		const key = normalizeDiffPath(d.path, cwd);
		if (d.lines.length === 0) {
			if (!gitByPath && git?.diffs) {
				gitByPath = new Map();
				for (const gd of git.diffs) {
					gitByPath.set(normalizeDiffPath(gd.path, cwd), gd);
				}
			}
			const gitMatch = gitByPath?.get(key);
			if (gitMatch) {
				return {
					...gitMatch,
					path: key,
					status: gitMatch.status ?? d.status ?? "M",
					source: "checkpoint",
					checkpointId: selectedCkpt.id,
				};
			}
			return {
				...d,
				path: key,
				status: d.status ?? "M",
				source: d.source ?? "checkpoint",
				checkpointId: selectedCkpt.id,
				lines: [
					{
						kind: "hunk",
						text: `@@ ${d.status === "A" ? "created" : "modified"} ${key} in ${selectedCkpt.id} @@`,
					},
				],
			};
		}
		return {
			...d,
			path: key,
			status: d.status ?? "M",
			source: d.source ?? "checkpoint",
			checkpointId: selectedCkpt.id,
		};
	});
}

/**
 * Counts active diff files without cloning diff records or line arrays.
 * Used by non-diff tabs (`Transcript`, `Tools`, `Thinking`, Zen header) on every frame.
 */
export function getActiveDiffCount(
	diffScope: DiffScope,
	checkpoints: CheckpointStore,
	selectedCkpt: Checkpoint | undefined,
	git: GitSummary,
	cwd?: string,
): number {
	if (diffScope === "checkpoint" && selectedCkpt) {
		return selectedCkpt.diffs.length;
	}
	const seen = new Set<string>();
	for (const gd of git.diffs ?? []) {
		seen.add(normalizeDiffPath(gd.path, cwd));
	}
	checkpoints.collectSessionDiffPaths(cwd, seen);
	return seen.size;
}

/**
 * Two-panel Diff viewport (lazygit style):
 * - Top: scope bar (All changed vs active checkpoint)
 * - Left panel: Changed Files list (j/k to choose file, Enter to focus right Diff panel)
 * - Right panel: Selected file's unified diff (formats ONLY the visible slice for 60fps scrolling!)
 * - Width split is resizable with Shift+[ and Shift+]!
 */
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
	const {
		startX,
		startY,
		width,
		height,
		allFiles,
		ckptFiles,
		selectedCkpt,
		state,
		hitRegions,
		panelRects,
	} = options;
	const effectiveScope: DiffScope =
		state.diffScope === "checkpoint" && selectedCkpt ? "checkpoint" : "all";
	const files = effectiveScope === "checkpoint" ? ckptFiles : allFiles;

	const out: string[] = [];

	// Row 0: Scope bar (selected checkpoint first, then All changed)
	const ckptRaw = selectedCkpt ? `${selectedCkpt.id} (${ckptFiles.length})` : undefined;
	const allRaw = `All changed (${allFiles.length})`;
	const sepRaw = " · ";
	const ckptStyled = ckptRaw
		? effectiveScope === "checkpoint"
			? paint(ckptRaw, PALETTE.accent, PALETTE.bold)
			: paint(ckptRaw, PALETTE.inkMuted)
		: "";
	const allStyled =
		effectiveScope === "all"
			? paint(allRaw, PALETTE.accent, PALETTE.bold)
			: paint(allRaw, PALETTE.inkMuted);

	let totalAdd = 0;
	let totalDel = 0;
	for (let i = 0; i < files.length; i++) {
		totalAdd += files[i]!.added;
		totalDel += files[i]!.removed;
	}
	const scopeLeft = ckptRaw
		? ` ${ckptStyled}${paint(sepRaw, PALETTE.border)}${allStyled}`
		: ` ${allStyled}`;
	const scopeRight =
		files.length > 0
			? `${paint(`+${totalAdd}`, PALETTE.success)} ${paint(`-${totalDel}`, PALETTE.danger)} `
			: "";

	out.push(fillRow(scopeLeft, scopeRight, width));
	if (ckptRaw) {
		hitRegions.push({
			x: startX + 1,
			y: startY,
			width: ckptRaw.length,
			height: 1,
			action: { type: "select_diff_scope", scope: "checkpoint" },
		});
		hitRegions.push({
			x: startX + 1 + ckptRaw.length + sepRaw.length,
			y: startY,
			width: allRaw.length,
			height: 1,
			action: { type: "select_diff_scope", scope: "all" },
		});
	} else {
		hitRegions.push({
			x: startX + 1,
			y: startY,
			width: allRaw.length,
			height: 1,
			action: { type: "select_diff_scope", scope: "all" },
		});
	}

	if (files.length === 0) {
		if (out.length < height) {
			out.push(padRight(` ${paint("─".repeat(Math.max(4, width - 2)), PALETTE.border)}`, width));
		}
		if (out.length < height) out.push(padRight("", width));
		if (out.length < height) {
			out.push(
				padRight(
					paint(
						effectiveScope === "checkpoint" && selectedCkpt
							? `  No file changes recorded in ${selectedCkpt.id}. Press s for all changed files (${allFiles.length}).`
							: "  Working tree clean — no changed files.",
						PALETTE.inkMuted,
					),
					width,
				),
			);
		}
		while (out.length < height) out.push(padRight("", width));
		return {
			lines: out.slice(0, height),
			diffFileIdx: state.diffFileIdx,
			diffListScroll: state.diffListScroll,
			outputScroll: 0,
			lastOutputMaxScroll: 0,
			lastOutputViewportHeight: Math.max(1, height - 1),
			diffListBounds: undefined,
		};
	}

	const diffFileIdx = Math.max(0, Math.min(state.diffFileIdx, files.length - 1));
	let diffListScroll = state.diffListScroll;
	const selectedFile = files[diffFileIdx]!;
	const selSt = selectedFile.status ?? "M";
	const filesFocused = state.isOutputFocused && state.diffSubFocus === "files";
	const diffFocused = state.isOutputFocused && state.diffSubFocus === "diff";

	const splitHeight = Math.max(3, height - 1);
	const splitStartY = startY + 1;

	// Side-by-side two-panel Diff layout when width >= 54
	if (width >= 54) {
		const filesW = Math.max(
			18,
			Math.min(width - 26, Math.round(width * state.diffFilesWidthRatio)),
		);
		const diffW = Math.max(20, width - filesW - 1);
		const filesInnerW = Math.max(6, filesW - 2);
		const diffInnerW = Math.max(10, diffW - 2);
		const visibleFileRows = Math.max(1, splitHeight - 2);
		const diffBodyHeight = Math.max(1, splitHeight - 2);

		if (diffFileIdx < diffListScroll) {
			diffListScroll = diffFileIdx;
		} else if (diffFileIdx >= diffListScroll + visibleFileRows) {
			diffListScroll = diffFileIdx - visibleFileRows + 1;
		}
		diffListScroll = Math.max(
			0,
			Math.min(diffListScroll, Math.max(0, files.length - visibleFileRows)),
		);

		const diffListBounds = {
			startX,
			endX: startX + filesW,
			startY: splitStartY,
			endY: splitStartY + splitHeight,
		};
		hitRegions.push({
			x: startX,
			y: splitStartY,
			width: filesW,
			height: splitHeight,
			action: { type: "focus_diff_subpane", subpane: "files" },
		});
		hitRegions.push({
			x: startX + filesW + 1,
			y: splitStartY,
			width: diffW,
			height: splitHeight,
			action: { type: "focus_diff_subpane", subpane: "diff" },
		});
		panelRects?.push(
			{
				id: "diff-files",
				x: startX + 1,
				y: splitStartY + 1,
				width: filesInnerW,
				height: visibleFileRows,
			},
			{
				id: "diff-content",
				x: startX + filesW + 2,
				y: splitStartY + 1,
				width: diffInnerW,
				height: diffBodyHeight,
			},
		);

		const fileLines: string[] = [];
		for (let i = 0; i < visibleFileRows; i++) {
			const fileIdx = diffListScroll + i;
			const f = files[fileIdx];
			if (!f) break;
			const isSel = fileIdx === diffFileIdx;
			const st = f.status ?? "M";
			const statStr = `+${f.added}/-${f.removed}`;
			const showStats = filesInnerW >= 44;

			if (isSel && filesFocused) {
				const leftText = ` ${st} ${f.path}`;
				const row = showStats
					? fillRow(leftText, `${statStr} `, filesInnerW)
					: padRight(truncateToWidth(leftText, filesInnerW, "…"), filesInnerW);
				fileLines.push(paintSelectedRow(row));
			} else if (isSel) {
				const leftStyled = ` ${paintDiffStatus(st)} ${paint(f.path, PALETTE.accent, PALETTE.bold)}`;
				const rightStyled = showStats
					? `${paint(`+${f.added}`, PALETTE.success)}/${paint(`-${f.removed}`, PALETTE.danger)} `
					: "";
				fileLines.push(
					showStats
						? fillRow(leftStyled, rightStyled, filesInnerW)
						: padRight(truncateToWidth(leftStyled, filesInnerW, "…"), filesInnerW),
				);
			} else {
				const leftStyled = ` ${paintDiffStatus(st)} ${paint(f.path, PALETTE.ink)}`;
				const rightStyled = showStats
					? `${paint(`+${f.added}`, PALETTE.success)}/${paint(`-${f.removed}`, PALETTE.danger)} `
					: "";
				fileLines.push(
					showStats
						? fillRow(leftStyled, rightStyled, filesInnerW)
						: padRight(truncateToWidth(leftStyled, filesInnerW, "…"), filesInnerW),
				);
			}

			hitRegions.push({
				x: startX + 1,
				y: splitStartY + 1 + i,
				width: filesInnerW,
				height: 1,
				action: { type: "select_diff_file", index: fileIdx },
			});
		}

		const leftBox = renderBoxPane({
			title: "Files",
			titleRich: paint("Files", filesFocused ? PALETTE.accent : PALETTE.ink, PALETTE.bold),
			bottomRight: paint(
				`${diffFileIdx + 1}/${files.length}`,
				filesFocused ? PALETTE.accent : PALETTE.inkMuted,
			),
			width: filesW,
			height: splitHeight,
			focused: filesFocused,
			lines: fileLines,
		});

		// Compute dynamic gutter width from real file line numbers & wrap overflowing lines
		let maxLineNo = 0;
		for (const dl of selectedFile.lines) {
			if (dl.lineNo !== undefined && dl.lineNo > maxLineNo) maxLineNo = dl.lineNo;
		}
		const gutterWidth = Math.max(4, String(maxLineNo).length);
		const highlightedBodies = highlightDiffLinesForFile(selectedFile.path, selectedFile.lines);
		const diffBg = resolveDiffHighlightBg(options.theme);
		const wrappedDiff: string[] = [];
		for (let i = 0; i < selectedFile.lines.length; i++) {
			wrappedDiff.push(...wrapDiffLine(selectedFile.lines[i]!, diffInnerW, gutterWidth, highlightedBodies[i], diffBg));
		}
		const maxScroll = Math.max(0, wrappedDiff.length - diffBodyHeight);
		const outputScroll = Math.max(0, Math.min(maxScroll, state.outputScroll));
		const visibleDiff = wrappedDiff.slice(outputScroll, outputScroll + diffBodyHeight);

		const scrollLabel =
			maxScroll > 0 ? `${Math.round((outputScroll / maxScroll) * 100)}%` : undefined;

		const rightBox = renderBoxPane({
			title: selectedFile.path,
			titleRich: `${paintDiffStatus(selSt)} ${paint(selectedFile.path, diffFocused ? PALETTE.accent : PALETTE.ink, PALETTE.bold)}`,
			rightRich: `${paint(`+${selectedFile.added}`, PALETTE.success)} ${paint(`-${selectedFile.removed}`, PALETTE.danger)}`,
			bottomRight: scrollLabel
				? paint(scrollLabel, diffFocused ? PALETTE.accent : PALETTE.inkMuted)
				: undefined,
			width: diffW,
			height: splitHeight,
			focused: diffFocused,
			lines: visibleDiff,
		});

		const joined = joinColumns(leftBox, rightBox, filesW, diffW, 1);
		out.push(...joined);
		while (out.length < height) out.push(padRight("", width));
		return {
			lines: out.slice(0, height),
			diffFileIdx,
			diffListScroll,
			outputScroll,
			lastOutputMaxScroll: maxScroll,
			lastOutputViewportHeight: diffBodyHeight,
			diffListBounds,
		};
	}

	// Ultra-narrow fallback (< 54 inner width): compact stacked file list + single-file diff
	const maxListRows = Math.max(1, Math.min(4, Math.floor((height - 2) * 0.35)));
	const visibleListRows = Math.min(files.length, maxListRows);
	if (diffFileIdx < diffListScroll) diffListScroll = diffFileIdx;
	else if (diffFileIdx >= diffListScroll + visibleListRows) {
		diffListScroll = diffFileIdx - visibleListRows + 1;
	}
	const diffListBounds = {
		startX,
		endX: startX + width,
		startY: splitStartY,
		endY: splitStartY + visibleListRows,
	};
	for (let i = 0; i < visibleListRows; i++) {
		const fileIdx = diffListScroll + i;
		const f = files[fileIdx]!;
		const isSel = fileIdx === diffFileIdx;
		const st = f.status ?? "M";
		if (isSel && filesFocused) {
			const raw = fillRow(` ${st} ${f.path}`, `+${f.added} -${f.removed} `, width);
			out.push(paintSelectedRow(raw));
		} else if (isSel) {
			out.push(
				fillRow(
					` ${paintDiffStatus(st)} ${paint(f.path, PALETTE.accent, PALETTE.bold)}`,
					`${paint(`+${f.added}`, PALETTE.success)} ${paint(`-${f.removed}`, PALETTE.danger)} `,
					width,
				),
			);
		} else {
			out.push(
				fillRow(
					` ${paintDiffStatus(st)} ${paint(f.path, PALETTE.ink)}`,
					`${paint(`+${f.added}`, PALETTE.success)} ${paint(`-${f.removed}`, PALETTE.danger)} `,
					width,
				),
			);
		}
		hitRegions.push({
			x: startX,
			y: splitStartY + i,
			width,
			height: 1,
			action: { type: "select_diff_file", index: fileIdx },
		});
	}
	if (out.length < height) {
		out.push(
			fillRow(
				` ${paint(getGlyphs().heavyRule, diffFocused ? PALETTE.accent : PALETTE.border)} ${paintDiffStatus(selSt)} ${paint(selectedFile.path, PALETTE.accent, PALETTE.bold)}`,
				`${paint(`${diffFileIdx + 1}/${files.length}`, PALETTE.inkMuted)} `,
				width,
			),
		);
	}
	const diffBodyHeight = Math.max(1, height - out.length);
	panelRects?.push({
		id: "diff-content",
		x: startX,
		y: startY + out.length,
		width,
		height: diffBodyHeight,
	});
	let maxLineNo = 0;
	for (const dl of selectedFile.lines) {
		if (dl.lineNo !== undefined && dl.lineNo > maxLineNo) maxLineNo = dl.lineNo;
	}
	const gutterWidth = Math.max(4, String(maxLineNo).length);
	const highlightedBodies = highlightDiffLinesForFile(selectedFile.path, selectedFile.lines);
	const diffBg = resolveDiffHighlightBg(options.theme);
	const wrappedDiff: string[] = [];
	for (let i = 0; i < selectedFile.lines.length; i++) {
		wrappedDiff.push(...wrapDiffLine(selectedFile.lines[i]!, width, gutterWidth, highlightedBodies[i], diffBg));
	}
	const maxScroll = Math.max(0, wrappedDiff.length - diffBodyHeight);
	const outputScroll = Math.max(0, Math.min(maxScroll, state.outputScroll));
	const visibleDiff = wrappedDiff.slice(outputScroll, outputScroll + diffBodyHeight);
	for (let i = 0; i < visibleDiff.length && out.length < height; i++) {
		out.push(visibleDiff[i]!);
	}
	while (out.length < height) out.push(padRight("", width));
	return {
		lines: out.slice(0, height),
		diffFileIdx,
		diffListScroll,
		outputScroll,
		lastOutputMaxScroll: maxScroll,
		lastOutputViewportHeight: diffBodyHeight,
		diffListBounds,
	};
}
