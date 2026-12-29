import { CURSOR_MARKER, isKeyRelease, matchesKey, truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import {
	PALETTE,
	fillRow,
	joinColumns,
	padRight,
	paint,
	paintSelectedRow,
	renderBoxPane,
	renderInputText,
	sanitizeTerminalLine,
	stripForcedBg,
	wrapPlain,
} from "./ansi.ts";
import { getGlyphs } from "./terminal.ts";
import type { DiffHunkLine, FileDiffRecord } from "./types.ts";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface DiffReviewLine {
	kind: "ctx" | "add" | "del";
	text: string;
	oldLine?: number;
	newLine?: number;
	/** 0-based index within the parent hunk's lines array. */
	lineIndex: number;
}

export interface DiffHunkSection {
	hunkIndex: number;
	header: string;
	oldStart: number;
	oldCount: number;
	newStart: number;
	newCount: number;
	lines: DiffReviewLine[];
	additions: number;
	deletions: number;
}

export interface DiffReviewComment {
	id: string;
	filePath: string;
	hunkIndex: number;
	hunkHeader: string;
	startLine: number;
	endLine: number;
	snippet: string;
	body: string;
	createdAt: number;
	sent?: boolean;
}

export interface DiffReviewComposerState {
	active: boolean;
	mode: "create" | "edit";
	editingCommentId?: string;
	filePath: string;
	hunkIndex: number;
	hunkHeader: string;
	startLine: number;
	endLine: number;
	snippet: string;
	text: string;
	cursor: number;
}

export type DiffReviewFocus = "diff" | "files";

export interface DiffReviewState {
	active: boolean;
	focus: DiffReviewFocus;
	fileIndex: number;
	filePath: string | undefined;
	fileListScroll: number;
	hunkIndex: number;
	lineCursor: number;
	scrollOffset: number;
	visualMode: boolean;
	visualAnchorLine: number | undefined;
	composer: DiffReviewComposerState | undefined;
}

export interface SelectedLineRange {
	startIndex: number;
	endIndex: number;
	startLine: number;
	endLine: number;
	snippet: string;
}

export type DiffReviewKeyAction =
	| { type: "none" }
	| { type: "handled" }
	| { type: "exit_review" }
	| { type: "comment_saved"; comment: DiffReviewComment }
	| { type: "comment_deleted"; commentId: string }
	| { type: "submit_batch"; prompt: string; comments: DiffReviewComment[] };

export interface FormatReviewBatchOptions {
	includeSent?: boolean;
	intro?: string;
	maxSnippetLines?: number;
}

export interface DiffReviewHitRegion {
	x: number;
	y: number;
	width: number;
	height: number;
	action:
		| { type: "focus_files" }
		| { type: "focus_diff" }
		| { type: "select_file"; fileIndex: number }
		| { type: "select_hunk"; fileIndex: number; hunkIndex: number }
		| { type: "select_line"; lineIndex: number }
		| { type: "edit_comment"; commentId: string }
		| { type: "submit_batch" }
		| { type: "exit_review" };
}

export type DiffReviewLayoutMode = "auto" | "split" | "unified";

export interface SplitDiffRow {
	left?: DiffHunkLineWithNumbers;
	right?: DiffHunkLineWithNumbers;
	primaryLineIndex: number;
	lineIndices: number[];
}

export interface RenderDiffReviewViewportOptions {
	controller: DiffReviewController;
	width: number;
	height: number;
	focused?: boolean;
	xOffset?: number;
	yOffset?: number;
	layout?: DiffReviewLayoutMode;
	/** Show auto-collapsing left Files rail/sidebar (defaults to true when width >= 56). */
	showFilePanel?: boolean;
}

export interface DiffReviewViewportResult {
	lines: string[];
	hitRegions: DiffReviewHitRegion[];
	statusLine: string;
	pendingCount: number;
}

// ---------------------------------------------------------------------------
// Hunk Parsing
// ---------------------------------------------------------------------------

const HUNK_HEADER_RE = /^@@\s+-(\d+)(?:,(\d+))?\s+\+(\d+)(?:,(\d+))?\s+@@/;

export function parseHunkHeader(header: string): {
	oldStart: number;
	oldCount: number;
	newStart: number;
	newCount: number;
} {
	const m = HUNK_HEADER_RE.exec(header.trim());
	if (!m) {
		return { oldStart: 1, oldCount: 0, newStart: 1, newCount: 0 };
	}
	return {
		oldStart: Number.parseInt(m[1], 10),
		oldCount: m[2] !== undefined ? Number.parseInt(m[2], 10) : 1,
		newStart: Number.parseInt(m[3], 10),
		newCount: m[4] !== undefined ? Number.parseInt(m[4], 10) : 1,
	};
}

/**
 * Parses a FileDiffRecord (or raw DiffHunkLine[]) into structured DiffHunkSection objects
 * with computed oldLine / newLine numbers and addition/deletion counts.
 */
export function parseDiffHunks(input: FileDiffRecord | readonly DiffHunkLine[]): DiffHunkSection[] {
	const rawLines: readonly DiffHunkLine[] = Array.isArray(input) ? input : input.lines;
	if (!rawLines || rawLines.length === 0) return [];

	const sections: DiffHunkSection[] = [];
	let current: DiffHunkSection | undefined;
	let currentIsFallback = false;
	let curOld = 1;
	let curNew = 1;

	const startSection = (header: string, fallbackStart = 1, forceFallback = false) => {
		const hasStandardHeader = !forceFallback && HUNK_HEADER_RE.test(header.trim());
		const parsed = hasStandardHeader
			? parseHunkHeader(header)
			: { oldStart: fallbackStart, oldCount: 0, newStart: fallbackStart, newCount: 0 };
		currentIsFallback = !hasStandardHeader;
		curOld = parsed.oldStart;
		curNew = parsed.newStart;
		current = {
			hunkIndex: sections.length,
			header,
			oldStart: parsed.oldStart,
			oldCount: parsed.oldCount,
			newStart: parsed.newStart,
			newCount: parsed.newCount,
			lines: [],
			additions: 0,
			deletions: 0,
		};
		sections.push(current);
	};

	for (const line of rawLines) {
		if (line.kind === "hunk") {
			startSection(line.text);
			continue;
		}
		// Skip git "\ No newline at end of file" markers without incrementing line numbers
		if (line.text.trimStart().startsWith("\\ No newline at end of file")) {
			continue;
		}
		if (!current) {
			const start = line.lineNo && line.lineNo > 0 ? line.lineNo : 1;
			startSection(`@@ -${start} +${start} @@`, start, true);
		}
		const sec = current!;
		const lineIndex = sec.lines.length;
		if (line.kind === "ctx") {
			sec.lines.push({
				kind: "ctx",
				text: line.text,
				oldLine: curOld++,
				newLine: curNew++,
				lineIndex,
			});
			if (currentIsFallback) {
				sec.oldCount++;
				sec.newCount++;
			}
		} else if (line.kind === "del") {
			sec.lines.push({
				kind: "del",
				text: line.text,
				oldLine: curOld++,
				newLine: undefined,
				lineIndex,
			});
			sec.deletions++;
			if (currentIsFallback) {
				sec.oldCount++;
			}
		} else if (line.kind === "add") {
			sec.lines.push({
				kind: "add",
				text: line.text,
				oldLine: undefined,
				newLine: curNew++,
				lineIndex,
			});
			sec.additions++;
			if (currentIsFallback) {
				sec.newCount++;
			}
		}
	}

	return sections;
}

// ---------------------------------------------------------------------------
// DiffReviewStore (Comments + Persistence + Batch Formatting)
// ---------------------------------------------------------------------------

let nextCommentSeq = 1;

function generateCommentId(): string {
	return `rc_${Date.now().toString(36)}_${(nextCommentSeq++).toString(36)}`;
}

export class DiffReviewStore {
	private comments: DiffReviewComment[] = [];

	constructor(initialComments: readonly DiffReviewComment[] = []) {
		this.comments = initialComments.map((c) => ({ ...c }));
	}

	addComment(
		input: Omit<DiffReviewComment, "id" | "createdAt"> & { id?: string; createdAt?: number },
	): DiffReviewComment {
		const comment: DiffReviewComment = {
			id: input.id ?? generateCommentId(),
			filePath: input.filePath,
			hunkIndex: input.hunkIndex,
			hunkHeader: input.hunkHeader,
			startLine: input.startLine,
			endLine: input.endLine,
			snippet: input.snippet,
			body: input.body.trim(),
			createdAt: input.createdAt ?? Date.now(),
			sent: input.sent ?? false,
		};
		this.comments.push(comment);
		return { ...comment };
	}

	updateComment(id: string, body: string): DiffReviewComment | undefined {
		const target = this.comments.find((c) => c.id === id);
		if (!target) return undefined;
		target.body = body.trim();
		return { ...target };
	}

	deleteComment(id: string): boolean {
		const idx = this.comments.findIndex((c) => c.id === id);
		if (idx === -1) return false;
		this.comments.splice(idx, 1);
		return true;
	}

	getCommentById(id: string): DiffReviewComment | undefined {
		const c = this.comments.find((item) => item.id === id);
		return c ? { ...c } : undefined;
	}

	getComments(filter?: {
		filePath?: string;
		hunkIndex?: number;
		includeSent?: boolean;
	}): DiffReviewComment[] {
		const includeSent = filter?.includeSent ?? false;
		return this.comments
			.filter((c) => {
				if (!includeSent && c.sent) return false;
				if (filter?.filePath !== undefined && c.filePath !== filter.filePath) return false;
				if (filter?.hunkIndex !== undefined && c.hunkIndex !== filter.hunkIndex) return false;
				return true;
			})
			.map((c) => ({ ...c }));
	}

	getPendingCount(filePath?: string, hunkIndex?: number): number {
		return this.getComments({ filePath, hunkIndex, includeSent: false }).length;
	}

	markSent(ids?: readonly string[]): number {
		const idSet = ids ? new Set(ids) : undefined;
		let count = 0;
		for (const c of this.comments) {
			if (!c.sent && (!idSet || idSet.has(c.id))) {
				c.sent = true;
				count++;
			}
		}
		return count;
	}

	clearPending(ids?: readonly string[]): number {
		const idSet = ids ? new Set(ids) : undefined;
		const before = this.comments.length;
		this.comments = this.comments.filter((c) => {
			if (c.sent) return true;
			if (idSet && !idSet.has(c.id)) return true;
			return false;
		});
		return before - this.comments.length;
	}

	clearAll(): void {
		this.comments = [];
	}

	toJSON(): string {
		return serializeDiffReviewComments(this.comments);
	}

	static fromJSON(raw: string): DiffReviewStore {
		return new DiffReviewStore(deserializeDiffReviewComments(raw));
	}
}

export function serializeDiffReviewComments(comments: readonly DiffReviewComment[]): string {
	return JSON.stringify(
		{
			version: 1,
			comments: comments.map((c) => ({
				id: c.id,
				filePath: c.filePath,
				hunkIndex: c.hunkIndex,
				hunkHeader: c.hunkHeader,
				startLine: c.startLine,
				endLine: c.endLine,
				snippet: c.snippet,
				body: c.body,
				createdAt: c.createdAt,
				sent: Boolean(c.sent),
			})),
		},
		null,
		2,
	);
}

export function deserializeDiffReviewComments(raw: string): DiffReviewComment[] {
	try {
		const parsed = JSON.parse(raw) as unknown;
		const list = Array.isArray(parsed)
			? parsed
			: parsed && typeof parsed === "object" && Array.isArray((parsed as { comments?: unknown }).comments)
				? (parsed as { comments: unknown[] }).comments
				: [];
		const valid: DiffReviewComment[] = [];
		for (const item of list) {
			if (!item || typeof item !== "object") continue;
			const obj = item as Record<string, unknown>;
			if (
				typeof obj.id !== "string" ||
				typeof obj.filePath !== "string" ||
				typeof obj.hunkIndex !== "number" ||
				typeof obj.hunkHeader !== "string" ||
				typeof obj.startLine !== "number" ||
				typeof obj.endLine !== "number" ||
				typeof obj.snippet !== "string" ||
				typeof obj.body !== "string" ||
				typeof obj.createdAt !== "number"
			) {
				continue;
			}
			valid.push({
				id: obj.id,
				filePath: obj.filePath,
				hunkIndex: obj.hunkIndex,
				hunkHeader: obj.hunkHeader,
				startLine: obj.startLine,
				endLine: obj.endLine,
				snippet: obj.snippet,
				body: obj.body,
				createdAt: obj.createdAt,
				sent: Boolean(obj.sent),
			});
		}
		return valid;
	} catch {
		return [];
	}
}

export function formatReviewBatchPrompt(
	comments: readonly DiffReviewComment[],
	options: FormatReviewBatchOptions = {},
): string {
	const includeSent = options.includeSent ?? false;
	const maxSnippetLines = options.maxSnippetLines ?? 16;
	const active = comments.filter((c) => includeSent || !c.sent);
	if (active.length === 0) return "";

	const byFile = new Map<string, DiffReviewComment[]>();
	for (const c of active) {
		const list = byFile.get(c.filePath);
		if (list) list.push(c);
		else byFile.set(c.filePath, [c]);
	}

	const intro =
		options.intro ??
		`Please address the following ${active.length} diff review ${active.length === 1 ? "comment" : "comments"}:`;

	const blocks: string[] = [intro];

	for (const [filePath, fileComments] of byFile) {
		blocks.push(`### \`${filePath}\``);
		for (const c of fileComments) {
			const lineLabel = c.startLine === c.endLine ? `L${c.startLine}` : `L${c.startLine}-L${c.endLine}`;
			const headerLine = `**${lineLabel}** (\`${c.hunkHeader.trim()}\`)`;
			const snippetLines = c.snippet.split("\n");
			const clippedSnippet =
				snippetLines.length > maxSnippetLines
					? [...snippetLines.slice(0, maxSnippetLines), "..."].join("\n")
					: c.snippet;

			const parts = [headerLine];
			if (clippedSnippet.trim().length > 0) {
				let maxTicks = 2;
				for (const m of clippedSnippet.matchAll(/`+/g)) {
					if (m[0].length > maxTicks) maxTicks = m[0].length;
				}
				const fence = "`".repeat(maxTicks + 1);
				parts.push(`${fence}diff\n${clippedSnippet}\n${fence}`);
			}
			parts.push(c.body.trim());
			blocks.push(parts.join("\n"));
		}
	}

	return blocks.join("\n\n");
}

// ---------------------------------------------------------------------------
// DiffReviewController
// ---------------------------------------------------------------------------

export interface ParsedFileDiff {
	file: FileDiffRecord;
	hunks: DiffHunkSection[];
}

export class DiffReviewController {
	readonly store: DiffReviewStore;
	private parsedFiles: ParsedFileDiff[] = [];
	private state: DiffReviewState = {
		active: false,
		focus: "diff",
		fileIndex: 0,
		filePath: undefined,
		fileListScroll: 0,
		hunkIndex: 0,
		lineCursor: 0,
		scrollOffset: 0,
		visualMode: false,
		visualAnchorLine: undefined,
		composer: undefined,
	};

	constructor(files: readonly FileDiffRecord[] = [], store = new DiffReviewStore()) {
		this.store = store;
		this.setFiles(files);
	}

	setFiles(files: readonly FileDiffRecord[], preferredFile?: number | string): void {
		const prevPath = this.state.filePath;
		this.parsedFiles = files.map((file) => ({
			file,
			hunks: parseDiffHunks(file),
		}));

		if (this.parsedFiles.length === 0) {
			this.state.fileIndex = 0;
			this.state.filePath = undefined;
			this.state.hunkIndex = 0;
			this.state.lineCursor = 0;
			this.state.scrollOffset = 0;
			this.state.visualMode = false;
			this.state.visualAnchorLine = undefined;
			this.state.composer = undefined;
			return;
		}

		let nextIdx = -1;
		if (preferredFile !== undefined) {
			if (typeof preferredFile === "number" && Number.isFinite(preferredFile)) {
				nextIdx = Math.max(0, Math.min(Math.floor(preferredFile), this.parsedFiles.length - 1));
			} else if (typeof preferredFile === "string" && preferredFile.length > 0) {
				nextIdx = this.parsedFiles.findIndex((p) => p.file.path === preferredFile);
			}
		}
		if (nextIdx < 0 && prevPath) {
			nextIdx = this.parsedFiles.findIndex((p) => p.file.path === prevPath);
		}
		if (nextIdx < 0 || nextIdx >= this.parsedFiles.length) {
			const firstWithHunks = this.parsedFiles.findIndex((p) => p.hunks.length > 0);
			nextIdx = firstWithHunks >= 0 ? firstWithHunks : 0;
		}
		const fileChanged = this.parsedFiles[nextIdx].file.path !== prevPath;
		this.state.fileIndex = nextIdx;
		this.state.filePath = this.parsedFiles[nextIdx].file.path;
		const hunks = this.parsedFiles[nextIdx].hunks;
		this.state.hunkIndex =
			!fileChanged && hunks.length > 0 ? Math.max(0, Math.min(this.state.hunkIndex, hunks.length - 1)) : 0;
		const hunk = hunks[this.state.hunkIndex];
		this.state.lineCursor =
			!fileChanged && hunk && hunk.lines.length > 0
				? Math.max(0, Math.min(this.state.lineCursor, hunk.lines.length - 1))
				: 0;
		if (fileChanged || !hunk || hunk.lines.length === 0) {
			this.state.scrollOffset = 0;
			this.state.visualMode = false;
			this.state.visualAnchorLine = undefined;
		} else if (this.state.visualAnchorLine !== undefined) {
			this.state.visualAnchorLine = Math.max(
				0,
				Math.min(this.state.visualAnchorLine, hunk.lines.length - 1),
			);
		}

		if (this.state.composer) {
			const targetFile = this.parsedFiles.find((p) => p.file.path === this.state.composer!.filePath);
			if (!targetFile || this.state.composer.hunkIndex >= targetFile.hunks.length) {
				this.state.composer = undefined;
			}
		}
	}

	getFiles(): readonly ParsedFileDiff[] {
		return this.parsedFiles;
	}

	getState(): Readonly<DiffReviewState> {
		return {
			...this.state,
			composer: this.state.composer ? { ...this.state.composer } : undefined,
		};
	}

	getCurrentFile(): ParsedFileDiff | undefined {
		return this.parsedFiles[this.state.fileIndex];
	}

	getCurrentHunk(): DiffHunkSection | undefined {
		return this.getCurrentFile()?.hunks[this.state.hunkIndex];
	}

	setActive(active: boolean): void {
		this.state.active = active;
		this.state.focus = "diff";
		if (!active) {
			this.state.visualMode = false;
			this.state.visualAnchorLine = undefined;
			this.state.composer = undefined;
		}
	}

	setFocus(focus: DiffReviewFocus): void {
		this.state.focus = focus;
		if (focus === "files") {
			this.state.visualMode = false;
			this.state.visualAnchorLine = undefined;
		}
	}

	toggleActive(): boolean {
		this.setActive(!this.state.active);
		return this.state.active;
	}

	setScrollOffset(offset: number): void {
		this.state.scrollOffset = Math.max(0, Math.floor(offset));
	}

	setFileListScroll(offset: number): void {
		this.state.fileListScroll = Math.max(0, Math.floor(offset));
	}

	selectFile(indexOrPath: number | string): boolean {
		const idx =
			typeof indexOrPath === "number"
				? indexOrPath
				: this.parsedFiles.findIndex((p) => p.file.path === indexOrPath);
		if (idx < 0 || idx >= this.parsedFiles.length) return false;
		this.state.fileIndex = idx;
		this.state.filePath = this.parsedFiles[idx].file.path;
		this.state.hunkIndex = 0;
		this.state.lineCursor = 0;
		this.state.scrollOffset = 0;
		this.state.visualMode = false;
		this.state.visualAnchorLine = undefined;
		return true;
	}

	nextFile(): boolean {
		if (this.parsedFiles.length <= 1) return false;
		if (this.state.fileIndex + 1 >= this.parsedFiles.length) return false;
		return this.selectFile(this.state.fileIndex + 1);
	}

	prevFile(): boolean {
		if (this.parsedFiles.length <= 1) return false;
		if (this.state.fileIndex - 1 < 0) return false;
		return this.selectFile(this.state.fileIndex - 1);
	}

	selectHunk(fileIndex: number, hunkIndex: number): boolean {
		const pf = this.parsedFiles[fileIndex];
		if (!pf) return false;
		if (pf.hunks.length === 0) {
			this.state.fileIndex = fileIndex;
			this.state.filePath = pf.file.path;
			this.state.hunkIndex = 0;
			this.state.lineCursor = 0;
			this.state.scrollOffset = 0;
			return true;
		}
		const clampedHunk = Math.max(0, Math.min(hunkIndex, pf.hunks.length - 1));
		this.state.fileIndex = fileIndex;
		this.state.filePath = pf.file.path;
		this.state.hunkIndex = clampedHunk;
		this.state.lineCursor = 0;
		this.state.scrollOffset = 0;
		this.state.visualMode = false;
		this.state.visualAnchorLine = undefined;
		return true;
	}

	/** Steps to the next hunk within the current file, or the first hunk of the next file with hunks. */
	nextHunk(): boolean {
		const cur = this.getCurrentFile();
		if (cur && this.state.hunkIndex + 1 < cur.hunks.length) {
			return this.selectHunk(this.state.fileIndex, this.state.hunkIndex + 1);
		}
		for (let i = this.state.fileIndex + 1; i < this.parsedFiles.length; i++) {
			if (this.parsedFiles[i].hunks.length > 0) {
				return this.selectHunk(i, 0);
			}
		}
		return false;
	}

	/** Steps to the previous hunk within the current file, or the last hunk of the previous file with hunks. */
	prevHunk(): boolean {
		if (this.state.hunkIndex > 0) {
			return this.selectHunk(this.state.fileIndex, this.state.hunkIndex - 1);
		}
		for (let i = this.state.fileIndex - 1; i >= 0; i--) {
			const hunks = this.parsedFiles[i].hunks;
			if (hunks.length > 0) {
				return this.selectHunk(i, hunks.length - 1);
			}
		}
		return false;
	}

	nextLine(): boolean {
		const hunk = this.getCurrentHunk();
		if (!hunk || hunk.lines.length === 0) return false;
		if (this.state.lineCursor + 1 >= hunk.lines.length) return false;
		this.state.lineCursor++;
		return true;
	}

	prevLine(): boolean {
		if (this.state.lineCursor <= 0) return false;
		this.state.lineCursor--;
		return true;
	}

	toggleVisualSelection(): boolean {
		const hunk = this.getCurrentHunk();
		if (!hunk || hunk.lines.length === 0) {
			this.state.visualMode = false;
			this.state.visualAnchorLine = undefined;
			return false;
		}
		if (this.state.visualMode) {
			this.state.visualMode = false;
			this.state.visualAnchorLine = undefined;
		} else {
			this.state.visualMode = true;
			this.state.visualAnchorLine = this.state.lineCursor;
		}
		return this.state.visualMode;
	}

	getSelectedLineRange(): SelectedLineRange | undefined {
		const hunk = this.getCurrentHunk();
		if (!hunk || hunk.lines.length === 0) return undefined;

		let startIndex = 0;
		let endIndex = hunk.lines.length - 1;

		if (this.state.visualMode && this.state.visualAnchorLine !== undefined) {
			startIndex = Math.min(this.state.visualAnchorLine, this.state.lineCursor);
			endIndex = Math.max(this.state.visualAnchorLine, this.state.lineCursor);
		}

		const slice = hunk.lines.slice(startIndex, endIndex + 1);
		const newLines = slice.map((l) => l.newLine).filter((n): n is number => n !== undefined);
		const lineNumbers =
			newLines.length > 0
				? newLines
				: slice.map((l) => l.oldLine).filter((n): n is number => n !== undefined);
		const startLine = lineNumbers.length > 0 ? Math.min(...lineNumbers) : hunk.newStart;
		const endLine = lineNumbers.length > 0 ? Math.max(...lineNumbers) : startLine;

		const snippet = slice
			.map((l) => {
				const prefix = l.kind === "add" ? "+" : l.kind === "del" ? "-" : " ";
				return `${prefix}${stripLeadingDiffSigil(l.text, l.kind)}`;
			})
			.join("\n");

		return { startIndex, endIndex, startLine, endLine, snippet };
	}

	/** Jumps to the next hunk (wrapping around) that has at least one pending comment. */
	nextCommentedHunk(): boolean {
		return this.jumpCommentedHunk(1);
	}

	/** Jumps to the previous hunk (wrapping around) that has at least one pending comment. */
	prevCommentedHunk(): boolean {
		return this.jumpCommentedHunk(-1);
	}

	private jumpCommentedHunk(direction: 1 | -1): boolean {
		const targets: Array<{ fileIndex: number; hunkIndex: number }> = [];
		for (let fi = 0; fi < this.parsedFiles.length; fi++) {
			const pf = this.parsedFiles[fi];
			for (let hi = 0; hi < pf.hunks.length; hi++) {
				if (this.store.getPendingCount(pf.file.path, hi) > 0) {
					targets.push({ fileIndex: fi, hunkIndex: hi });
				}
			}
		}
		if (targets.length === 0) return false;

		const curKey = this.state.fileIndex * 1_000_000 + this.state.hunkIndex;
		if (direction === 1) {
			const next = targets.find((t) => t.fileIndex * 1_000_000 + t.hunkIndex > curKey) ?? targets[0];
			return this.selectHunk(next.fileIndex, next.hunkIndex);
		}
		for (let i = targets.length - 1; i >= 0; i--) {
			const t = targets[i];
			if (t.fileIndex * 1_000_000 + t.hunkIndex < curKey) {
				return this.selectHunk(t.fileIndex, t.hunkIndex);
			}
		}
		const last = targets[targets.length - 1];
		return this.selectHunk(last.fileIndex, last.hunkIndex);
	}

	// -----------------------------------------------------------------------
	// Inline Composer
	// -----------------------------------------------------------------------

	openComposer(): boolean {
		const pf = this.getCurrentFile();
		const hunk = this.getCurrentHunk();
		if (!pf || !hunk) return false;
		const range = this.getSelectedLineRange();
		const startLine = range?.startLine ?? hunk.newStart;
		const endLine = range?.endLine ?? startLine;
		const snippet = range?.snippet ?? "";

		this.state.composer = {
			active: true,
			mode: "create",
			filePath: pf.file.path,
			hunkIndex: hunk.hunkIndex,
			hunkHeader: hunk.header,
			startLine,
			endLine,
			snippet,
			text: "",
			cursor: 0,
		};
		return true;
	}

	openEditComposer(commentId?: string): boolean {
		const pf = this.getCurrentFile();
		const hunk = this.getCurrentHunk();
		if (!pf || !hunk) return false;

		let target: DiffReviewComment | undefined;
		if (commentId) {
			target = this.store.getCommentById(commentId);
		} else {
			const existing = this.store.getComments({ filePath: pf.file.path, hunkIndex: hunk.hunkIndex });
			target = existing[existing.length - 1];
		}
		if (!target) return false;

		this.state.composer = {
			active: true,
			mode: "edit",
			editingCommentId: target.id,
			filePath: target.filePath,
			hunkIndex: target.hunkIndex,
			hunkHeader: target.hunkHeader,
			startLine: target.startLine,
			endLine: target.endLine,
			snippet: target.snippet,
			text: target.body,
			cursor: target.body.length,
		};
		return true;
	}

	cancelComposer(): void {
		this.state.composer = undefined;
	}

	saveComposer(): DiffReviewComment | undefined {
		const c = this.state.composer;
		if (!c || !c.active) return undefined;
		const body = c.text.trim();
		this.state.composer = undefined;
		this.state.visualMode = false;
		this.state.visualAnchorLine = undefined;
		if (!body) return undefined;

		if (c.mode === "edit" && c.editingCommentId) {
			return this.store.updateComment(c.editingCommentId, body);
		}
		return this.store.addComment({
			filePath: c.filePath,
			hunkIndex: c.hunkIndex,
			hunkHeader: c.hunkHeader,
			startLine: c.startLine,
			endLine: c.endLine,
			snippet: c.snippet,
			body,
		});
	}

	deleteCurrentHunkComment(): string | undefined {
		const pf = this.getCurrentFile();
		const hunk = this.getCurrentHunk();
		if (!pf || !hunk) return undefined;
		const existing = this.store.getComments({ filePath: pf.file.path, hunkIndex: hunk.hunkIndex });
		const target = existing[existing.length - 1];
		if (!target) return undefined;
		return this.store.deleteComment(target.id) ? target.id : undefined;
	}

	/**
	 * Executes a click/hit-region action emitted by renderDiffReviewViewport().
	 */
	handleHitAction(region: DiffReviewHitRegion): DiffReviewKeyAction {
		const { action } = region;
		switch (action.type) {
			case "focus_files":
				this.setFocus("files");
				return { type: "handled" };
			case "focus_diff":
				this.setFocus("diff");
				return { type: "handled" };
			case "select_file":
				this.selectFile(action.fileIndex);
				this.setFocus("diff");
				return { type: "handled" };
			case "select_hunk":
				this.setFocus("diff");
				this.selectHunk(action.fileIndex, action.hunkIndex);
				return { type: "handled" };
			case "select_line": {
				const hunk = this.getCurrentHunk();
				if (hunk && hunk.lines.length > 0) {
					this.state.lineCursor = Math.max(0, Math.min(action.lineIndex, hunk.lines.length - 1));
				}
				return { type: "handled" };
			}
			case "edit_comment":
				this.openEditComposer(action.commentId);
				return { type: "handled" };
			case "submit_batch": {
				const pending = this.store.getComments({ includeSent: false });
				if (pending.length === 0) return { type: "handled" };
				const prompt = formatReviewBatchPrompt(pending);
				return { type: "submit_batch", prompt, comments: pending };
			}
			case "exit_review":
				this.setActive(false);
				return { type: "exit_review" };
		}
	}

	/**
	 * Handles raw terminal key input for both normal review navigation and the inline composer.
	 */
	handleKey(data: string): DiffReviewKeyAction {
		if (!data || isKeyRelease(data)) return { type: "none" };

		// 1. Composer input mode
		if (this.state.composer?.active) {
			return this.handleComposerKey(data);
		}

		// 2. Expanded Files side-panel navigation mode (auto-collapses back to diff on Enter/l/Right/Tab/Esc)
		if (this.state.focus === "files") {
			if (matchesKey(data, "q")) {
				this.setActive(false);
				return { type: "exit_review" };
			}
			if (
				matchesKey(data, "escape") ||
				matchesKey(data, "enter") ||
				matchesKey(data, "return") ||
				matchesKey(data, "l") ||
				matchesKey(data, "right") ||
				matchesKey(data, "tab") ||
				matchesKey(data, "f")
			) {
				this.setFocus("diff");
				return { type: "handled" };
			}
			if (matchesKey(data, "j") || matchesKey(data, "down")) {
				this.nextFile();
				return { type: "handled" };
			}
			if (matchesKey(data, "k") || matchesKey(data, "up")) {
				this.prevFile();
				return { type: "handled" };
			}
			if (matchesKey(data, "g")) {
				this.selectFile(0);
				return { type: "handled" };
			}
			if (matchesKey(data, "shift+g") || data === "G") {
				if (this.parsedFiles.length > 0) this.selectFile(this.parsedFiles.length - 1);
				return { type: "handled" };
			}
			if (matchesKey(data, "shift+s") || data === "S") {
				const pending = this.store.getComments({ includeSent: false });
				if (pending.length === 0) return { type: "handled" };
				const prompt = formatReviewBatchPrompt(pending);
				return { type: "submit_batch", prompt, comments: pending };
			}
			return { type: "handled" };
		}

		// 3. Normal diff review navigation mode
		if (matchesKey(data, "escape") || (matchesKey(data, "q") && !this.state.visualMode)) {
			if (this.state.visualMode) {
				this.state.visualMode = false;
				this.state.visualAnchorLine = undefined;
				return { type: "handled" };
			}
			this.setActive(false);
			return { type: "exit_review" };
		}

		if (
			matchesKey(data, "f") ||
			matchesKey(data, "h") ||
			matchesKey(data, "left") ||
			matchesKey(data, "tab") ||
			data === "1"
		) {
			if (this.parsedFiles.length > 0) {
				this.setFocus("files");
			}
			return { type: "handled" };
		}

		if (matchesKey(data, "shift+l") || data === "L" || matchesKey(data, "shift+right")) {
			this.nextFile();
			return { type: "handled" };
		}

		if (matchesKey(data, "shift+h") || data === "H" || matchesKey(data, "shift+left")) {
			this.prevFile();
			return { type: "handled" };
		}

		if (matchesKey(data, "v")) {
			this.toggleVisualSelection();
			return { type: "handled" };
		}

		if (matchesKey(data, "c") || matchesKey(data, "enter") || matchesKey(data, "return")) {
			this.openComposer();
			return { type: "handled" };
		}

		if (matchesKey(data, "e")) {
			this.openEditComposer();
			return { type: "handled" };
		}

		if (matchesKey(data, "d")) {
			const deletedId = this.deleteCurrentHunkComment();
			return deletedId ? { type: "comment_deleted", commentId: deletedId } : { type: "handled" };
		}

		if (matchesKey(data, "shift+s") || data === "S") {
			const pending = this.store.getComments({ includeSent: false });
			if (pending.length === 0) return { type: "handled" };
			const prompt = formatReviewBatchPrompt(pending);
			return { type: "submit_batch", prompt, comments: pending };
		}

		if (matchesKey(data, "n")) {
			this.nextCommentedHunk();
			return { type: "handled" };
		}

		if (matchesKey(data, "p")) {
			this.prevCommentedHunk();
			return { type: "handled" };
		}

		if (matchesKey(data, "]")) {
			this.nextHunk();
			return { type: "handled" };
		}

		if (matchesKey(data, "[")) {
			this.prevHunk();
			return { type: "handled" };
		}

		if (matchesKey(data, "j")) {
			if (this.state.visualMode) {
				this.nextLine();
			} else {
				this.nextHunk();
			}
			return { type: "handled" };
		}

		if (matchesKey(data, "k")) {
			if (this.state.visualMode) {
				this.prevLine();
			} else {
				this.prevHunk();
			}
			return { type: "handled" };
		}

		if (matchesKey(data, "down")) {
			this.nextLine();
			return { type: "handled" };
		}

		if (matchesKey(data, "up")) {
			this.prevLine();
			return { type: "handled" };
		}

		return { type: "none" };
	}

	private handleComposerKey(data: string): DiffReviewKeyAction {
		const c = this.state.composer!;

		if (matchesKey(data, "escape")) {
			this.cancelComposer();
			return { type: "handled" };
		}

		if (matchesKey(data, "enter") || matchesKey(data, "return")) {
			const saved = this.saveComposer();
			return saved ? { type: "comment_saved", comment: saved } : { type: "handled" };
		}

		if (matchesKey(data, "backspace")) {
			if (c.cursor > 0) {
				c.text = c.text.slice(0, c.cursor - 1) + c.text.slice(c.cursor);
				c.cursor--;
			}
			return { type: "handled" };
		}

		if (matchesKey(data, "delete")) {
			if (c.cursor < c.text.length) {
				c.text = c.text.slice(0, c.cursor) + c.text.slice(c.cursor + 1);
			}
			return { type: "handled" };
		}

		if (matchesKey(data, "left")) {
			if (c.cursor > 0) c.cursor--;
			return { type: "handled" };
		}

		if (matchesKey(data, "right")) {
			if (c.cursor < c.text.length) c.cursor++;
			return { type: "handled" };
		}

		if (matchesKey(data, "home") || matchesKey(data, "ctrl+a")) {
			c.cursor = 0;
			return { type: "handled" };
		}

		if (matchesKey(data, "end") || matchesKey(data, "ctrl+e")) {
			c.cursor = c.text.length;
			return { type: "handled" };
		}

		// Strip bracketed paste markers and reject/sanitize embedded escapes & C0 controls
		const unwrapped = data.replace(/\x1b\[200~/g, "").replace(/\x1b\[201~/g, "");
		const hadPasteMarkers = unwrapped !== data;
		if (!hadPasteMarkers && unwrapped.startsWith("\x1b")) {
			return { type: "handled" };
		}
		const safe = stripForcedBg(sanitizeTerminalLine(unwrapped)).replace(/[\x00-\x1f\x7f]/g, "");
		if (safe.length > 0) {
			c.text = c.text.slice(0, c.cursor) + safe + c.text.slice(c.cursor);
			c.cursor += safe.length;
		}

		return { type: "handled" };
	}
}

// ---------------------------------------------------------------------------
// TUI Viewport Renderer
// ---------------------------------------------------------------------------

function sanitizeUntrusted(text: string): string {
	return stripForcedBg(sanitizeTerminalLine(text));
}

/**
 * Strips a single leading unified-diff sigil (+ / - / space) if already present
 * (git.ts stores raw diff lines with their prefix attached) so we never render "+ +" or "- -".
 */
function stripLeadingDiffSigil(text: string, kind: "add" | "del" | "ctx"): string {
	if (kind === "add" && text.startsWith("+")) return text.slice(1);
	if (kind === "del" && text.startsWith("-")) return text.slice(1);
	if (kind === "ctx" && text.startsWith(" ")) return text.slice(1);
	return text;
}

function formatLineNumber(n: number | undefined, width: number): string {
	return n === undefined ? " ".repeat(width) : String(n).padStart(width, " ");
}

function renderComposerLines(
	composer: DiffReviewComposerState,
	innerWidth: number,
): string[] {
	const glyphs = getGlyphs();
	const rangeLabel =
		composer.startLine === composer.endLine
			? `L${composer.startLine}`
			: `L${composer.startLine}-L${composer.endLine}`;
	const title = composer.mode === "edit" ? `Edit comment (${rangeLabel})` : `New comment (${rangeLabel})`;
	const safeText = sanitizeUntrusted(composer.text);
	const cursor = Math.max(0, Math.min(composer.cursor, safeText.length));
	const boxWidth = Math.max(0, innerWidth);
	const contentWidth = Math.max(1, boxWidth - 2);

	let inputDisplay: string;
	if (safeText.length === 0) {
		inputDisplay = renderInputText("", "Type review comment...", true, true, PALETTE.ink);
	} else {
		const cursorChar = safeText[cursor] ?? " ";
		const cursorCharWidth = Math.max(1, visibleWidth(cursorChar));
		let winStart = 0;
		while (
			winStart < cursor &&
			visibleWidth(safeText.slice(winStart, cursor)) + cursorCharWidth > contentWidth
		) {
			winStart++;
		}
		let winEnd = cursor < safeText.length ? cursor + 1 : cursor;
		while (
			winEnd < safeText.length &&
			visibleWidth(safeText.slice(winStart, winEnd + 1)) <= contentWidth
		) {
			winEnd++;
		}
		const before = safeText.slice(winStart, cursor);
		const after = cursor < safeText.length ? safeText.slice(cursor + 1, winEnd) : "";
		inputDisplay = `${paint(before, PALETTE.ink)}${CURSOR_MARKER}${PALETTE.inverse}${cursorChar}${PALETTE.reset}${paint(after, PALETTE.ink)}`;
	}

	if (boxWidth < 3) {
		return [truncateToWidth(inputDisplay, boxWidth, "")];
	}

	const rendered = renderBoxPane({
		title: `${glyphs.pencil} ${title}`,
		bottomLeft: "[Enter] save · [Esc] cancel",
		width: boxWidth,
		height: 3,
		focused: true,
		borderColor: PALETTE.info,
		titleColor: PALETTE.info,
		lines: [truncateToWidth(inputDisplay, contentWidth, "")],
	});
	return rendered.map((l) => (visibleWidth(l) > boxWidth ? truncateToWidth(l, boxWidth, "") : l));
}

function addFooterHitRegions(
	hitRegions: DiffReviewHitRegion[],
	bottomLine: string | undefined,
	xOffset: number,
	bottomY: number,
	width: number,
	pendingCount: number,
): void {
	if (!bottomLine) return;
	const plainBottom = bottomLine.replace(/\x1b\[[0-9;]*[a-zA-Z]/g, "");
	const submitLabel = `[S] send all (${pendingCount})`;
	const submitIdx = plainBottom.indexOf(submitLabel);
	if (submitIdx >= 0 && submitIdx < width) {
		hitRegions.push({
			x: xOffset + submitIdx,
			y: bottomY,
			width: Math.min(submitLabel.length, width - submitIdx),
			height: 1,
			action: { type: "submit_batch" },
		});
	}
	const exitLabel = "[Esc] exit";
	const exitIdx = plainBottom.indexOf(exitLabel);
	if (exitIdx >= 0 && exitIdx < width) {
		hitRegions.push({
			x: xOffset + exitIdx,
			y: bottomY,
			width: Math.min(exitLabel.length, width - exitIdx),
			height: 1,
			action: { type: "exit_review" },
		});
	}
}

/**
 * Pairs contiguous deletions and additions within a hunk side-by-side for split diff rendering.
 * Context lines appear on both sides; pure deletions/additions pad the opposite side cleanly.
 */
export function buildSplitDiffRows(lines: readonly DiffHunkLineWithNumbers[]): SplitDiffRow[] {
	const rows: SplitDiffRow[] = [];
	let i = 0;
	while (i < lines.length) {
		const cur = lines[i]!;
		if (cur.kind !== "del" && cur.kind !== "add") {
			rows.push({
				left: cur,
				right: cur,
				primaryLineIndex: cur.lineIndex,
				lineIndices: [cur.lineIndex],
			});
			i++;
			continue;
		}
		const dels: DiffHunkLineWithNumbers[] = [];
		const adds: DiffHunkLineWithNumbers[] = [];
		while (i < lines.length && lines[i]!.kind === "del") {
			dels.push(lines[i]!);
			i++;
		}
		while (i < lines.length && lines[i]!.kind === "add") {
			adds.push(lines[i]!);
			i++;
		}
		const count = Math.max(dels.length, adds.length);
		for (let k = 0; k < count; k++) {
			const left = dels[k];
			const right = adds[k];
			const indices: number[] = [];
			if (left) indices.push(left.lineIndex);
			if (right) indices.push(right.lineIndex);
			rows.push({
				left,
				right,
				primaryLineIndex: right ? right.lineIndex : left!.lineIndex,
				lineIndices: indices,
			});
		}
	}
	return rows;
}

function paintFileStatus(status: FileDiffRecord["status"]): string {
	switch (status) {
		case "A":
		case "?":
			return paint(status, PALETTE.success, PALETTE.bold);
		case "D":
			return paint(status, PALETTE.danger, PALETTE.bold);
		case "R":
			return paint(status, PALETTE.info, PALETTE.bold);
		default:
			return paint(status, PALETTE.warning, PALETTE.bold);
	}
}

function formatCompactFilePath(filePath: string, maxWidth: number): string {
	if (maxWidth <= 0) return "";
	const safe = sanitizeUntrusted(filePath);
	if (visibleWidth(safe) <= maxWidth) return safe;
	const slash = safe.lastIndexOf("/");
	if (slash >= 0) {
		const base = safe.slice(slash + 1);
		if (visibleWidth(base) + 2 <= maxWidth) {
			return truncateToWidth(`…/${base}`, maxWidth, "…");
		}
		return truncateToWidth(base, maxWidth, "…");
	}
	return truncateToWidth(safe, maxWidth, "…");
}

function renderMinimizedFilesRail(
	controller: DiffReviewController,
	width: number,
	height: number,
	xOffset: number,
	yOffset: number,
	hitRegions: DiffReviewHitRegion[],
): string[] {
	hitRegions.push({
		x: xOffset,
		y: yOffset,
		width,
		height,
		action: { type: "focus_files" },
	});
	const glyphs = getGlyphs();
	const state = controller.getState();
	const totalFiles = controller.getFiles().length;
	const pendingCount = controller.store.getPendingCount();
	const contentW = Math.max(1, width - 1);
	const divider = paint("│", PALETTE.border);
	const blankCell = " ".repeat(contentW);

	const centerCell = (styled: string): string => {
		const w = visibleWidth(styled);
		if (w >= contentW) return padRight(truncateToWidth(styled, contentW, ""), contentW);
		const leftPad = Math.ceil((contentW - w) / 2);
		return `${" ".repeat(leftPad)}${styled}${" ".repeat(Math.max(0, contentW - leftPad - w))}`;
	};

	const caretColor = pendingCount > 0 ? PALETTE.accent : PALETTE.inkMuted;
	const cells: string[] = [
		centerCell(paint("[F]", PALETTE.ink, PALETTE.bold)),
		centerCell(paint(glyphs.caretRight, caretColor)),
		centerCell(paint(`${Math.min(totalFiles, state.fileIndex + 1)}/${totalFiles}`, PALETTE.inkMuted)),
	];
	if (pendingCount > 0) {
		cells.push(centerCell(paint(`${glyphs.pencil}${pendingCount}`, PALETTE.accent, PALETTE.bold)));
	}

	const lines: string[] = [];
	for (let i = 0; i < height; i++) {
		lines.push(`${cells[i] ?? blankCell}${divider}`);
	}
	return lines;
}

function renderExpandedFilesPanel(
	controller: DiffReviewController,
	width: number,
	height: number,
	xOffset: number,
	yOffset: number,
	hitRegions: DiffReviewHitRegion[],
): string[] {
	const glyphs = getGlyphs();
	const files = controller.getFiles();
	const state = controller.getState();
	const innerW = Math.max(0, width - 2);
	const innerH = Math.max(0, height - 2);

	let scroll = Math.max(0, Math.min(state.fileListScroll ?? 0, Math.max(0, files.length - innerH)));
	if (innerH > 0) {
		if (state.fileIndex < scroll) scroll = state.fileIndex;
		else if (state.fileIndex >= scroll + innerH) scroll = state.fileIndex - innerH + 1;
		scroll = Math.max(0, Math.min(scroll, Math.max(0, files.length - innerH)));
	}
	controller.setFileListScroll(scroll);

	const rows: string[] = [];
	const end = Math.min(files.length, scroll + innerH);
	for (let i = scroll; i < end; i++) {
		const pf = files[i]!;
		const isSel = i === state.fileIndex;
		const filePending = controller.store.getPendingCount(pf.file.path);
		const badgePlain = filePending > 0 ? ` ${glyphs.pencil}${filePending}` : "";
		const statsPlain =
			innerW >= 24 && (pf.file.added > 0 || pf.file.removed > 0)
				? ` +${pf.file.added}/-${pf.file.removed}`
				: "";
		const rightPlain = `${badgePlain}${statsPlain}`;
		const nameBudget = Math.max(1, innerW - 2 - visibleWidth(rightPlain));
		const shortName = formatCompactFilePath(pf.file.path, nameBudget);

		let rowText: string;
		if (isSel) {
			rowText = paintSelectedRow(
				padRight(truncateToWidth(`${pf.file.status} ${shortName}${rightPlain}`, innerW, ""), innerW),
			);
		} else {
			const statusStyled = paintFileStatus(pf.file.status);
			const badgeStyled = filePending > 0 ? paint(badgePlain, PALETTE.accent, PALETTE.bold) : "";
			const statsStyled = statsPlain ? paint(statsPlain, PALETTE.inkMuted) : "";
			const leftStyled = `${statusStyled} ${paint(shortName, PALETTE.ink)}`;
			rowText = fillRow(leftStyled, `${badgeStyled}${statsStyled}`, innerW);
		}
		rows.push(rowText);
		if (innerW > 0) {
			hitRegions.push({
				x: xOffset + 1,
				y: yOffset + 1 + (i - scroll),
				width: innerW,
				height: 1,
				action: { type: "select_file", fileIndex: i },
			});
		}
	}

	const rendered = renderBoxPane({
		title: `Files (${files.length})`,
		bottomLeft: width > 10 ? truncateToWidth("[Enter/l] review", width - 6, "…") : undefined,
		width,
		height,
		focused: true,
		lines: rows,
	});
	return rendered.slice(0, height).map((l) => (visibleWidth(l) > width ? truncateToWidth(l, width, "") : l));
}

export function renderDiffReviewViewport(
	options: RenderDiffReviewViewportOptions,
): DiffReviewViewportResult {
	const { controller, focused = true, xOffset = 0, yOffset = 0, layout = "auto" } = options;
	const totalWidth = Math.max(0, Math.floor(options.width));
	const height = Math.max(0, Math.floor(options.height));
	const glyphs = getGlyphs();

	const state = controller.getState();
	const allFiles = controller.getFiles();
	const currentFile = controller.getCurrentFile();
	const currentHunk = controller.getCurrentHunk();
	const pendingCount = controller.store.getPendingCount();
	const hitRegions: DiffReviewHitRegion[] = [];

	// Auto-collapsing left Files rail (matches [1] Threads: 6-col minimized rail when unfocused, expanded sidebar when focused)
	const enableFilePanel =
		options.showFilePanel !== false && allFiles.length > 0 && height >= 4 && totalWidth >= 56;
	const filesExpanded = enableFilePanel && state.focus === "files";
	const sideWidth = !enableFilePanel
		? 0
		: filesExpanded
			? Math.max(20, Math.min(34, Math.floor(totalWidth * 0.25), totalWidth - 28))
			: 6;
	const gap = enableFilePanel ? 1 : 0;
	const width = Math.max(0, totalWidth - sideWidth - gap);
	const diffXOffset = xOffset + sideWidth + gap;
	const innerWidth = Math.max(0, width - 2);
	const innerHeight = Math.max(0, height - 2);

	let sideLines: string[] | undefined;
	if (enableFilePanel) {
		sideLines = filesExpanded
			? renderExpandedFilesPanel(controller, sideWidth, height, xOffset, yOffset, hitRegions)
			: renderMinimizedFilesRail(controller, sideWidth, height, xOffset, yOffset, hitRegions);
		if (filesExpanded && width > 0) {
			// Clicking anywhere in the diff pane while Files sidebar is expanded auto-collapses it back to diff
			hitRegions.push({
				x: diffXOffset,
				y: yOffset,
				width,
				height,
				action: { type: "focus_diff" },
			});
		}
	}

	const composeFinal = (diffLines: string[]): string[] => {
		if (!sideLines) return diffLines;
		const joined = joinColumns(sideLines, diffLines, sideWidth, width, gap);
		return joined.slice(0, height).map((l) => (visibleWidth(l) > totalWidth ? truncateToWidth(l, totalWidth, "") : l));
	};

	const diffFocused = focused && !filesExpanded;
	const useSplit = layout === "split" || (layout === "auto" && innerWidth >= 72);
	const footerText = filesExpanded
		? `[j/k] file · [Enter/l/Tab] review · [Esc] back · [S] send all (${pendingCount}) · [q] exit`
		: innerWidth >= 88
			? `[f/h/Tab] files · [j/k] hunk · [↑/↓] line · [c] comment · [v] range · [S] send all (${pendingCount}) · [Esc] exit`
			: `[c] comment · [v] range · [d] del · [S] send all (${pendingCount}) · [Esc] exit`;

	if (width === 0 || height === 0) {
		const safePath = currentFile ? sanitizeUntrusted(currentFile.file.path) : "";
		const statusLine =
			currentFile && currentHunk
				? `${safePath} · Hunk ${currentHunk.hunkIndex + 1}/${currentFile.hunks.length} · ${pendingCount} pending`
				: `Diff Review · 0 hunks · ${pendingCount} pending`;
		return { lines: [], hitRegions, statusLine, pendingCount };
	}

	if (!currentFile || !currentHunk) {
		const emptyMsg = !currentFile ? "No changed files to review." : "No diff hunks in this file.";
		const statusLine = `Diff Review · 0 hunks · ${pendingCount} pending`;
		if (width < 2 || height < 2) {
			const lines = [truncateToWidth(paint(emptyMsg, PALETTE.inkMuted), width, "")].slice(0, height);
			return { lines, hitRegions, statusLine, pendingCount };
		}
		const rawLines = renderBoxPane({
			title: currentFile ? sanitizeUntrusted(currentFile.file.path) : "Diff Review",
			rightLabel: pendingCount > 0 ? `${pendingCount} pending` : undefined,
			bottomLeft: width > 6 ? truncateToWidth(footerText, width - 6, "…") : undefined,
			width,
			height,
			focused: diffFocused,
			lines: innerHeight > 0 ? [truncateToWidth(paint(emptyMsg, PALETTE.inkMuted), innerWidth, "")] : [],
		});
		const bounded = rawLines.slice(0, height).map((l) => (visibleWidth(l) > width ? truncateToWidth(l, width, "") : l));
		addFooterHitRegions(hitRegions, bounded[bounded.length - 1], diffXOffset, yOffset + bounded.length - 1, width, pendingCount);
		return { lines: composeFinal(bounded), hitRegions, statusLine, pendingCount };
	}

	const filePending = controller.store.getPendingCount(currentFile.file.path);
	const hunkComments = controller.store.getComments({
		filePath: currentFile.file.path,
		hunkIndex: currentHunk.hunkIndex,
	});

	const safeFilePath = sanitizeUntrusted(currentFile.file.path);
	const safeHunkHeader = sanitizeUntrusted(currentHunk.header);

	const hunkBadge = `Hunk ${currentHunk.hunkIndex + 1}/${currentFile.hunks.length}`;
	const fileBadge = `File ${state.fileIndex + 1}/${controller.getFiles().length}`;
	const pendingBadge = filePending > 0 ? ` · ${glyphs.pencil} ${filePending}` : "";
	const visualBadge = state.visualMode ? ` · VISUAL` : "";

	const title = safeFilePath;
	const rightLabel = `${hunkBadge} · ${fileBadge}${pendingBadge}${visualBadge}`;
	const statusLine = `${safeFilePath} · ${hunkBadge} · ${pendingCount} pending`;

	if (width < 2 || height < 2) {
		const lines = [truncateToWidth(statusLine, width, "")].slice(0, height);
		return { lines, hitRegions, statusLine, pendingCount };
	}

	const bodyRows: Array<{ text: string; action?: DiffReviewHitRegion["action"] }> = [];

	// 1. Hunk header line
	const stats = `${paint(`+${currentHunk.additions}`, PALETTE.success)} ${paint(`-${currentHunk.deletions}`, PALETTE.danger)}`;
	const headerAvail = Math.max(1, innerWidth - visibleWidth(stats) - 1);
	bodyRows.push({
		text: fillRow(
			paint(truncateToWidth(safeHunkHeader, headerAvail, "…"), PALETTE.info, PALETTE.bold),
			stats,
			innerWidth,
		),
		action: { type: "select_hunk", fileIndex: state.fileIndex, hunkIndex: currentHunk.hunkIndex },
	});

	// 2. Diff lines with old/new line numbers & visual range highlight
	const selStart =
		state.visualMode && state.visualAnchorLine !== undefined
			? Math.min(state.visualAnchorLine, state.lineCursor)
			: -1;
	const selEnd =
		state.visualMode && state.visualAnchorLine !== undefined
			? Math.max(state.visualAnchorLine, state.lineCursor)
			: -1;

	const maxLineNum = Math.max(
		currentHunk.oldStart + currentHunk.lines.length,
		currentHunk.newStart + currentHunk.lines.length,
		1,
	);
	const numW = Math.min(5, Math.max(2, String(maxLineNum).length));
	let cursorBodyRow = 1;

	if (useSplit) {
		const sepW = 3;
		const leftW = Math.max(6, Math.floor((innerWidth - sepW) / 2));
		const rightW = Math.max(6, innerWidth - sepW - leftW);
		const div = paint(` ${glyphs.leftBarThin} `, PALETTE.border);

		const sideGutterW = numW + 3; // "<num> <marker> "
		const leftCodeW = Math.max(1, leftW - sideGutterW);
		const rightCodeW = Math.max(1, rightW - sideGutterW);
		const splitRows = buildSplitDiffRows(currentHunk.lines);

		const formatSplitHalf = (
			line: DiffHunkLineWithNumbers | undefined,
			side: "left" | "right",
			halfW: number,
			codeW: number,
			isHighlightedRow: boolean,
		): string => {
			if (!line) {
				return isHighlightedRow ? " ".repeat(halfW) : padRight(paint("·".repeat(Math.min(2, halfW)), PALETTE.border), halfW);
			}
			const lineNo = side === "left" ? line.oldLine : line.newLine;
			const numStr = formatLineNumber(lineNo, numW);
			const marker = line.kind === "del" ? "-" : line.kind === "add" ? "+" : " ";
			const safeCode = sanitizeUntrusted(stripLeadingDiffSigil(line.text, line.kind));
			const clipped = truncateToWidth(safeCode, codeW, "…");
			if (isHighlightedRow) {
				return padRight(truncateToWidth(`${numStr} ${marker} ${clipped}`, halfW, ""), halfW);
			}
			const numStyled = paint(numStr, PALETTE.inkMuted);
			const codeColor =
				line.kind === "add" ? PALETTE.success : line.kind === "del" ? PALETTE.danger : PALETTE.ink;
			const markerStyled = line.kind === "ctx" ? " " : paint(marker, codeColor);
			const codeStyled = paint(clipped, codeColor);
			return padRight(truncateToWidth(`${numStyled} ${markerStyled} ${codeStyled}`, halfW, ""), halfW);
		};

		for (const row of splitRows) {
			const isSelected = selStart !== -1 && row.lineIndices.some((idx) => idx >= selStart && idx <= selEnd);
			const isCursor = row.lineIndices.includes(state.lineCursor);
			const isHighlighted = isSelected || isCursor;
			if (isCursor) cursorBodyRow = bodyRows.length;
			const leftHalf = formatSplitHalf(row.left, "left", leftW, leftCodeW, isHighlighted);
			const rightHalf = formatSplitHalf(row.right, "right", rightW, rightCodeW, isHighlighted);
			const combined = isHighlighted
				? paintSelectedRow(padRight(truncateToWidth(`${leftHalf} ${glyphs.leftBarThin} ${rightHalf}`, innerWidth, ""), innerWidth))
				: padRight(truncateToWidth(`${leftHalf}${div}${rightHalf}`, innerWidth, ""), innerWidth);
			bodyRows.push({
				text: combined,
				action: { type: "select_line", lineIndex: row.primaryLineIndex },
			});
		}
	} else {
		const compactGutter = innerWidth < 46;
		const gutterW = compactGutter ? numW + 3 : numW * 2 + 4;
		const codeW = Math.max(1, innerWidth - gutterW);

		for (const line of currentHunk.lines) {
			const isSelected = selStart !== -1 && line.lineIndex >= selStart && line.lineIndex <= selEnd;
			const isCursor = line.lineIndex === state.lineCursor;
			const isHighlighted = isSelected || isCursor;
			if (isCursor) cursorBodyRow = bodyRows.length;
			const prefix = line.kind === "add" ? "+" : line.kind === "del" ? "-" : " ";
			const nums = compactGutter
				? formatLineNumber(line.newLine ?? line.oldLine, numW)
				: `${formatLineNumber(line.oldLine, numW)} ${formatLineNumber(line.newLine, numW)}`;

			const safeLineText = sanitizeUntrusted(stripLeadingDiffSigil(line.text, line.kind));
			const clippedCode = truncateToWidth(safeLineText, codeW, "…");
			let rendered: string;
			if (isHighlighted) {
				rendered = paintSelectedRow(padRight(truncateToWidth(`${nums} ${prefix} ${clippedCode}`, innerWidth, ""), innerWidth));
			} else {
				const numStyled = paint(nums, PALETTE.inkMuted);
				const codeColor =
					line.kind === "add" ? PALETTE.success : line.kind === "del" ? PALETTE.danger : PALETTE.ink;
				const prefixStyled = line.kind === "ctx" ? " " : paint(prefix, codeColor);
				const codeStyled = paint(clippedCode, codeColor);
				rendered = padRight(truncateToWidth(`${numStyled} ${prefixStyled} ${codeStyled}`, innerWidth, ""), innerWidth);
			}

			bodyRows.push({
				text: rendered,
				action: { type: "select_line", lineIndex: line.lineIndex },
			});
		}
	}

	// 3. Inline rendered comment callouts beneath annotated hunk
	for (const comment of hunkComments) {
		const rangeLabel =
			comment.startLine === comment.endLine
				? `L${comment.startLine}`
				: `L${comment.startLine}-L${comment.endLine}`;
		const header = `${paint(glyphs.leftBarThin, PALETTE.accent)} ${paint(`${glyphs.pencil} ${rangeLabel}`, PALETTE.accent, PALETTE.bold)}`;
		bodyRows.push({
			text: padRight(truncateToWidth(header, innerWidth, "…"), innerWidth),
			action: { type: "edit_comment", commentId: comment.id },
		});

		const safeBody = sanitizeUntrusted(comment.body);
		const wrapped = wrapPlain(safeBody, Math.max(1, innerWidth - 3));
		for (const wl of wrapped) {
			bodyRows.push({
				text: padRight(
					truncateToWidth(`${paint(glyphs.leftBarThin, PALETTE.accent)} ${paint(wl, PALETTE.ink)}`, innerWidth, ""),
					innerWidth,
				),
			});
		}
	}

	// 4. Inline composer box when active
	if (state.composer?.active) {
		const composerLines = renderComposerLines(state.composer, innerWidth);
		for (const cl of composerLines) {
			bodyRows.push({ text: cl });
		}
	}

	// Compute scrollOffset to keep lineCursor (or active composer) visible inside innerHeight
	const maxScroll = Math.max(0, bodyRows.length - innerHeight);
	let scrollOffset = Math.max(0, Math.min(state.scrollOffset ?? 0, maxScroll));
	if (state.composer?.active) {
		scrollOffset = maxScroll;
	} else if (currentHunk.lines.length > 0 && innerHeight > 0) {
		if (cursorBodyRow < scrollOffset) {
			scrollOffset = cursorBodyRow;
		} else if (cursorBodyRow >= scrollOffset + innerHeight) {
			scrollOffset = cursorBodyRow - innerHeight + 1;
		}
		scrollOffset = Math.max(0, Math.min(scrollOffset, maxScroll));
	}
	controller.setScrollOffset(scrollOffset);

	const visibleRows = innerHeight > 0 ? bodyRows.slice(scrollOffset, scrollOffset + innerHeight) : [];
	for (let i = 0; i < visibleRows.length; i++) {
		const row = visibleRows[i]!;
		if (row.action && innerWidth > 0 && !filesExpanded) {
			hitRegions.push({
				x: diffXOffset + 1,
				y: yOffset + 1 + i,
				width: innerWidth,
				height: 1,
				action: row.action,
			});
		}
	}

	const rawLines = renderBoxPane({
		title,
		rightLabel,
		bottomLeft: width > 6 ? truncateToWidth(footerText, width - 6, "…") : undefined,
		width,
		height,
		focused: diffFocused,
		lines: visibleRows.map((r) => r.text),
	});

	// Ensure strict width/height guarantees
	const bounded = rawLines.slice(0, height).map((l) => {
		const w = visibleWidth(l);
		return w > width ? truncateToWidth(l, width, "") : l;
	});

	addFooterHitRegions(hitRegions, bounded[bounded.length - 1], diffXOffset, yOffset + bounded.length - 1, width, pendingCount);

	return {
		lines: composeFinal(bounded),
		hitRegions,
		statusLine,
		pendingCount,
	};
}
