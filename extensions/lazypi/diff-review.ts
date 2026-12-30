import type { Theme } from "@earendil-works/pi-coding-agent";
import { CURSOR_MARKER, isKeyRelease, matchesKey, truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import {
	PALETTE, fillRow, joinColumns, padRight, paint, paintSelectedRow,
	renderBoxPane, renderInputText, sanitizeTerminalLine, stripForcedBg, wrapPlain,
} from "./ansi.ts";
import { LruCache } from "./fs-utils.ts";
import { applyDiffRowBg, highlightDiffLinesForFile, resolveDiffHighlightBg } from "./raw-highlight.ts";
import { getGlyphs } from "./terminal.ts";
import type { DiffHunkLine, FileDiffRecord } from "./types.ts";
import { HitRegistry, clampIndex, ensureScrollVisible, handleTextFieldKey, type TextFieldState } from "./ui-kit.ts";

const HIGHLIGHT_CACHE = new LruCache<string, Array<string | undefined>>(32);
const SPLIT_ROWS_CACHE = new LruCache<string, SplitDiffRow[]>(32);
const HUNK_HEADER_RE = /^@@\s+-(\d+)(?:,(\d+))?\s+\+(\d+)(?:,(\d+))?\s+@@/;
const ANSI_RE = /\x1b\[[0-9;]*[a-zA-Z]/g;
const REQUIRED_COMMENT_FIELDS: ReadonlyArray<readonly [keyof DiffReviewComment, "string" | "number"]> = [
	["id", "string"], ["filePath", "string"], ["hunkIndex", "number"], ["hunkHeader", "string"],
	["startLine", "number"], ["endLine", "number"], ["snippet", "string"], ["body", "string"], ["createdAt", "number"],
];

export interface DiffReviewLine {
	kind: "ctx" | "add" | "del";
	text: string;
	oldLine?: number;
	newLine?: number;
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
	anchorLineIndex?: number;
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
	anchorLineIndex?: number;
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
export interface DiffReviewScopeInfo {
	scope: "checkpoint" | "all";
	checkpointLabel?: string;
	checkpointCount?: number;
	allCount?: number;
}
export type DiffReviewKeyAction =
	| { type: "none" }
	| { type: "handled" }
	| { type: "exit_review" }
	| { type: "toggle_scope"; scope?: "checkpoint" | "all" }
	| { type: "comment_saved"; comment: DiffReviewComment }
	| { type: "comment_deleted"; commentId: string }
	| { type: "submit_batch"; prompt: string; comments: DiffReviewComment[] };
export interface FormatReviewBatchOptions {
	includeSent?: boolean;
	intro?: string;
	maxSnippetLines?: number;
}
export type DiffReviewHitAction =
	| { type: "focus_files" }
	| { type: "focus_diff" }
	| { type: "select_file"; fileIndex: number }
	| { type: "select_hunk"; fileIndex: number; hunkIndex: number }
	| { type: "select_line"; lineIndex: number }
	| { type: "edit_comment"; commentId: string }
	| { type: "toggle_scope"; scope?: "checkpoint" | "all" }
	| { type: "submit_batch" }
	| { type: "exit_review" };
export interface DiffReviewHitRegion {
	x: number;
	y: number;
	width: number;
	height: number;
	action: DiffReviewHitAction;
}
export type DiffReviewLayoutMode = "auto" | "split" | "unified";
export interface SplitDiffRow {
	left?: DiffReviewLine;
	right?: DiffReviewLine;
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
	showFilePanel?: boolean;
	theme?: Theme;
	scopeInfo?: DiffReviewScopeInfo;
}
export interface DiffReviewViewportResult {
	lines: string[];
	hitRegions: DiffReviewHitRegion[];
	statusLine: string;
	pendingCount: number;
}
export interface ParsedFileDiff {
	file: FileDiffRecord;
	hunks: DiffHunkSection[];
}

const sanitize = (text: string): string => stripForcedBg(sanitizeTerminalLine(text));
const padClip = (text: string, width: number): string => padRight(truncateToWidth(text, width, ""), width);
const clipBox = (lines: string[], width: number, height: number): string[] =>
	lines.slice(0, height).map((l) => (visibleWidth(l) > width ? truncateToWidth(l, width, "") : l));
const fmtLineNo = (n: number | undefined, width: number): string =>
	n === undefined ? " ".repeat(width) : String(n).padStart(width, " ");
const isValidAnchor = (v: unknown): v is number => typeof v === "number" && Number.isInteger(v) && v >= 0;
const matchAny = (data: string, keys: readonly string[]): boolean => keys.some((k) => matchesKey(data, k));
const stripSigil = (text: string, kind: "add" | "del" | "ctx"): string => {
	const sigil = kind === "add" ? "+" : kind === "del" ? "-" : " ";
	return text.startsWith(sigil) ? text.slice(1) : text;
};
const hunkCacheKey = (filePath: string, h: DiffHunkSection): string =>
	`${filePath}\0${h.header}\0${h.lines.length}\0${h.lines[0]?.text ?? ""}\0${h.lines[h.lines.length - 1]?.text ?? ""}`;

function cloneComment(c: DiffReviewComment, sent = Boolean(c.sent)): DiffReviewComment {
	return {
		id: c.id, filePath: c.filePath, hunkIndex: c.hunkIndex, hunkHeader: c.hunkHeader,
		startLine: c.startLine, endLine: c.endLine,
		...(isValidAnchor(c.anchorLineIndex) ? { anchorLineIndex: c.anchorLineIndex } : {}),
		snippet: c.snippet, body: c.body, createdAt: c.createdAt, sent,
	};
}

export function parseHunkHeader(header: string): { oldStart: number; oldCount: number; newStart: number; newCount: number } {
	const m = HUNK_HEADER_RE.exec(header.trim());
	if (!m) return { oldStart: 1, oldCount: 0, newStart: 1, newCount: 0 };
	return {
		oldStart: Number.parseInt(m[1], 10),
		oldCount: m[2] !== undefined ? Number.parseInt(m[2], 10) : 1,
		newStart: Number.parseInt(m[3], 10),
		newCount: m[4] !== undefined ? Number.parseInt(m[4], 10) : 1,
	};
}

export function parseDiffHunks(input: FileDiffRecord | readonly DiffHunkLine[]): DiffHunkSection[] {
	const rawLines: readonly DiffHunkLine[] = Array.isArray(input) ? input : input.lines;
	if (!rawLines?.length) return [];
	const sections: DiffHunkSection[] = [];
	let current: DiffHunkSection | undefined;
	let fallback = false;
	let curOld = 1;
	let curNew = 1;
	const start = (header: string, base = 1, forceFallback = false) => {
		const std = !forceFallback && HUNK_HEADER_RE.test(header.trim());
		const parsed = std ? parseHunkHeader(header) : { oldStart: base, oldCount: 0, newStart: base, newCount: 0 };
		fallback = !std;
		curOld = parsed.oldStart;
		curNew = parsed.newStart;
		current = { hunkIndex: sections.length, header, ...parsed, lines: [], additions: 0, deletions: 0 };
		sections.push(current);
	};
	for (const line of rawLines) {
		if (line.kind === "hunk") { start(line.text); continue; }
		if (line.text.trimStart().startsWith("\\ No newline at end of file")) continue;
		if (!current) {
			const base = line.lineNo && line.lineNo > 0 ? line.lineNo : 1;
			start(`@@ -${base} +${base} @@`, base, true);
		}
		if (line.kind !== "ctx" && line.kind !== "del" && line.kind !== "add") continue;
		const oldLine = line.kind === "add" ? undefined : curOld++;
		const newLine = line.kind === "del" ? undefined : curNew++;
		current!.lines.push({ kind: line.kind, text: line.text, oldLine, newLine, lineIndex: current!.lines.length });
		if (line.kind === "add") current!.additions++;
		else if (line.kind === "del") current!.deletions++;
		if (fallback) {
			if (oldLine !== undefined) current!.oldCount++;
			if (newLine !== undefined) current!.newCount++;
		}
	}
	return sections;
}

let nextCommentSeq = 1;
const generateCommentId = (): string => `rc_${Date.now().toString(36)}_${(nextCommentSeq++).toString(36)}`;

export class DiffReviewStore {
	private comments: DiffReviewComment[];

	constructor(initialComments: readonly DiffReviewComment[] = []) {
		this.comments = initialComments.map((c) => ({ ...c }));
	}
	addComment(input: Omit<DiffReviewComment, "id" | "createdAt"> & { id?: string; createdAt?: number }): DiffReviewComment {
		const comment = cloneComment(
			{ ...input, id: input.id ?? generateCommentId(), body: input.body.trim(), createdAt: input.createdAt ?? Date.now() },
			input.sent ?? false,
		);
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
	getComments(filter?: { filePath?: string; hunkIndex?: number; includeSent?: boolean }): DiffReviewComment[] {
		const includeSent = filter?.includeSent ?? false;
		return this.comments
			.filter(
				(c) =>
					(includeSent || !c.sent) &&
					(filter?.filePath === undefined || c.filePath === filter.filePath) &&
					(filter?.hunkIndex === undefined || c.hunkIndex === filter.hunkIndex),
			)
			.map((c) => ({ ...c }));
	}
	getPendingCount(filePath?: string, hunkIndex?: number): number {
		return this.getComments({ filePath, hunkIndex, includeSent: false }).length;
	}
	markSent(ids?: readonly string[]): number {
		const idSet = ids ? new Set(ids) : undefined;
		let count = 0;
		for (const c of this.comments) {
			if (!c.sent && (!idSet || idSet.has(c.id))) { c.sent = true; count++; }
		}
		return count;
	}
	clearPending(ids?: readonly string[]): number {
		const idSet = ids ? new Set(ids) : undefined;
		const before = this.comments.length;
		this.comments = this.comments.filter((c) => c.sent || (idSet !== undefined && !idSet.has(c.id)));
		return before - this.comments.length;
	}
	clearAll(): void { this.comments = []; }
	toJSON(): string { return serializeDiffReviewComments(this.comments); }
	static fromJSON(raw: string): DiffReviewStore { return new DiffReviewStore(deserializeDiffReviewComments(raw)); }
}

export function serializeDiffReviewComments(comments: readonly DiffReviewComment[]): string {
	return JSON.stringify({ version: 1, comments: comments.map((c) => cloneComment(c, Boolean(c.sent))) }, null, 2);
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
			if (REQUIRED_COMMENT_FIELDS.some(([k, t]) => typeof obj[k] !== t)) continue;
			valid.push(cloneComment(obj as unknown as DiffReviewComment, Boolean(obj.sent)));
		}
		return valid;
	} catch {
		return [];
	}
}

export function formatReviewBatchPrompt(comments: readonly DiffReviewComment[], options: FormatReviewBatchOptions = {}): string {
	const includeSent = options.includeSent ?? false;
	const maxLines = options.maxSnippetLines ?? 16;
	const active = comments.filter((c) => includeSent || !c.sent);
	if (!active.length) return "";
	const byFile = new Map<string, DiffReviewComment[]>();
	for (const c of active) (byFile.get(c.filePath) ?? byFile.set(c.filePath, []).get(c.filePath)!).push(c);
	const blocks: string[] = [
		options.intro ?? `Please address the following ${active.length} diff review ${active.length === 1 ? "comment" : "comments"}:`,
	];
	for (const [filePath, fileComments] of byFile) {
		blocks.push(`### \`${filePath}\``);
		for (const c of fileComments) {
			const range = c.startLine === c.endLine ? `L${c.startLine}` : `L${c.startLine}-L${c.endLine}`;
			const lines = c.snippet.split("\n");
			const clipped = lines.length > maxLines ? [...lines.slice(0, maxLines), "..."].join("\n") : c.snippet;
			const parts = [`**${range}** (\`${c.hunkHeader.trim()}\`)`];
			if (clipped.trim()) {
				const maxTicks = [...clipped.matchAll(/`+/g)].reduce((m, r) => Math.max(m, r[0].length), 2);
				const fence = "`".repeat(maxTicks + 1);
				parts.push(`${fence}diff\n${clipped}\n${fence}`);
			}
			parts.push(c.body.trim());
			blocks.push(parts.join("\n"));
		}
	}
	return blocks.join("\n\n");
}

const DIFF_KEY_BINDINGS: ReadonlyArray<readonly [readonly string[], (c: DiffReviewController) => void, string?]> = [
	[["shift+l", "shift+right"], (c) => c.nextFile(), "L"],
	[["shift+h", "shift+left"], (c) => c.prevFile(), "H"],
	[["v"], (c) => c.toggleVisualSelection()],
	[["c", "enter", "return"], (c) => c.openComposer()],
	[["e"], (c) => c.openEditComposer()],
	[["n"], (c) => c.nextCommentedHunk()],
	[["p"], (c) => c.prevCommentedHunk()],
	[["]"], (c) => c.nextHunk()],
	[["["], (c) => c.prevHunk()],
	[["j", "down"], (c) => c.nextLine()],
	[["k", "up"], (c) => c.prevLine()],
];

export class DiffReviewController {
	readonly store: DiffReviewStore;
	private parsedFiles: ParsedFileDiff[] = [];
	private state: DiffReviewState = {
		active: false, focus: "diff", fileIndex: 0, filePath: undefined, fileListScroll: 0,
		hunkIndex: 0, lineCursor: 0, scrollOffset: 0, visualMode: false, visualAnchorLine: undefined, composer: undefined,
	};

	constructor(files: readonly FileDiffRecord[] = [], store = new DiffReviewStore()) {
		this.store = store;
		this.setFiles(files);
	}
	private clearVisual(): void { this.state.visualMode = false; this.state.visualAnchorLine = undefined; }
	private resetAt(fileIndex: number, hunkIndex = 0): void {
		Object.assign(this.state, {
			fileIndex, filePath: this.parsedFiles[fileIndex]!.file.path, hunkIndex,
			lineCursor: 0, scrollOffset: 0, visualMode: false, visualAnchorLine: undefined,
		});
	}
	private submitBatch(): DiffReviewKeyAction {
		const pending = this.store.getComments({ includeSent: false });
		return pending.length ? { type: "submit_batch", prompt: formatReviewBatchPrompt(pending), comments: pending } : { type: "handled" };
	}
	private latestHunkComment(): DiffReviewComment | undefined {
		const pf = this.getCurrentFile();
		const hunk = this.getCurrentHunk();
		if (!pf || !hunk) return undefined;
		const list = this.store.getComments({ filePath: pf.file.path, hunkIndex: hunk.hunkIndex });
		return list[list.length - 1];
	}
	setFiles(files: readonly FileDiffRecord[], preferredFile?: number | string): void {
		const prevPath = this.state.filePath;
		this.parsedFiles = files.map((file) => ({ file, hunks: parseDiffHunks(file) }));
		if (!this.parsedFiles.length) {
			Object.assign(this.state, {
				fileIndex: 0, filePath: undefined, hunkIndex: 0, lineCursor: 0,
				scrollOffset: 0, visualMode: false, visualAnchorLine: undefined, composer: undefined,
			});
			return;
		}
		let nextIdx = typeof preferredFile === "number" && Number.isFinite(preferredFile)
			? clampIndex(Math.floor(preferredFile), this.parsedFiles.length)
			: typeof preferredFile === "string" && preferredFile
				? this.parsedFiles.findIndex((p) => p.file.path === preferredFile)
				: -1;
		if (nextIdx < 0 && prevPath) nextIdx = this.parsedFiles.findIndex((p) => p.file.path === prevPath);
		if (nextIdx < 0 || nextIdx >= this.parsedFiles.length) {
			nextIdx = Math.max(0, this.parsedFiles.findIndex((p) => p.hunks.length > 0));
		}
		const pf = this.parsedFiles[nextIdx]!;
		const changed = pf.file.path !== prevPath;
		this.state.fileIndex = nextIdx;
		this.state.filePath = pf.file.path;
		this.state.hunkIndex = changed ? 0 : clampIndex(this.state.hunkIndex, pf.hunks.length);
		const hunk = pf.hunks[this.state.hunkIndex];
		this.state.lineCursor = !changed && hunk ? clampIndex(this.state.lineCursor, hunk.lines.length) : 0;
		if (changed || !hunk?.lines.length) { this.state.scrollOffset = 0; this.clearVisual(); }
		else if (this.state.visualAnchorLine !== undefined) this.state.visualAnchorLine = clampIndex(this.state.visualAnchorLine, hunk.lines.length);
		if (this.state.composer) {
			const tf = this.parsedFiles.find((p) => p.file.path === this.state.composer!.filePath);
			if (!tf || this.state.composer.hunkIndex >= tf.hunks.length) this.state.composer = undefined;
		}
	}
	getFiles(): readonly ParsedFileDiff[] { return this.parsedFiles; }
	getState(): Readonly<DiffReviewState> {
		return { ...this.state, composer: this.state.composer ? { ...this.state.composer } : undefined };
	}
	getCurrentFile(): ParsedFileDiff | undefined { return this.parsedFiles[this.state.fileIndex]; }
	getCurrentHunk(): DiffHunkSection | undefined { return this.getCurrentFile()?.hunks[this.state.hunkIndex]; }
	setActive(active: boolean): void {
		this.state.active = active;
		this.state.focus = "diff";
		if (!active) { this.clearVisual(); this.state.composer = undefined; }
	}
	setFocus(focus: DiffReviewFocus): void {
		this.state.focus = focus;
		if (focus === "files") this.clearVisual();
	}
	toggleActive(): boolean { this.setActive(!this.state.active); return this.state.active; }
	setScrollOffset(offset: number): void { this.state.scrollOffset = Math.max(0, Math.floor(offset)); }
	setFileListScroll(offset: number): void { this.state.fileListScroll = Math.max(0, Math.floor(offset)); }
	selectFile(indexOrPath: number | string): boolean {
		const idx = typeof indexOrPath === "number" ? indexOrPath : this.parsedFiles.findIndex((p) => p.file.path === indexOrPath);
		if (idx < 0 || idx >= this.parsedFiles.length) return false;
		this.resetAt(idx, 0);
		return true;
	}
	nextFile(): boolean { return this.selectFile(this.state.fileIndex + 1); }
	prevFile(): boolean { return this.selectFile(this.state.fileIndex - 1); }
	selectHunk(fileIndex: number, hunkIndex: number): boolean {
		const pf = this.parsedFiles[fileIndex];
		if (!pf) return false;
		this.resetAt(fileIndex, clampIndex(hunkIndex, pf.hunks.length));
		return true;
	}
	nextHunk(): boolean {
		const cur = this.getCurrentFile();
		if (cur && this.state.hunkIndex + 1 < cur.hunks.length) return this.selectHunk(this.state.fileIndex, this.state.hunkIndex + 1);
		for (let i = this.state.fileIndex + 1; i < this.parsedFiles.length; i++) {
			if (this.parsedFiles[i]!.hunks.length > 0) return this.selectHunk(i, 0);
		}
		return false;
	}
	prevHunk(): boolean {
		if (this.state.hunkIndex > 0) return this.selectHunk(this.state.fileIndex, this.state.hunkIndex - 1);
		for (let i = this.state.fileIndex - 1; i >= 0; i--) {
			const hunks = this.parsedFiles[i]!.hunks;
			if (hunks.length > 0) return this.selectHunk(i, hunks.length - 1);
		}
		return false;
	}
	nextLine(): boolean {
		const hunk = this.getCurrentHunk();
		if (!hunk || this.state.lineCursor + 1 >= hunk.lines.length) return false;
		this.state.lineCursor++;
		return true;
	}
	prevLine(): boolean {
		if (this.state.lineCursor <= 0) return false;
		this.state.lineCursor--;
		return true;
	}
	toggleVisualSelection(): boolean {
		if (!this.getCurrentHunk()?.lines.length || this.state.visualMode) { this.clearVisual(); return false; }
		this.state.visualMode = true;
		this.state.visualAnchorLine = this.state.lineCursor;
		return true;
	}
	getSelectedLineRange(): SelectedLineRange | undefined {
		const hunk = this.getCurrentHunk();
		if (!hunk?.lines.length) return undefined;
		const vis = this.state.visualMode && this.state.visualAnchorLine !== undefined;
		const startIndex = vis ? Math.min(this.state.visualAnchorLine!, this.state.lineCursor) : 0;
		const endIndex = vis ? Math.max(this.state.visualAnchorLine!, this.state.lineCursor) : hunk.lines.length - 1;
		const slice = hunk.lines.slice(startIndex, endIndex + 1);
		const newLines = slice.map((l) => l.newLine).filter((n): n is number => n !== undefined);
		const nums = newLines.length ? newLines : slice.map((l) => l.oldLine).filter((n): n is number => n !== undefined);
		const startLine = nums.length ? Math.min(...nums) : hunk.newStart;
		const snippet = slice.map((l) => `${l.kind === "add" ? "+" : l.kind === "del" ? "-" : " "}${stripSigil(l.text, l.kind)}`).join("\n");
		return { startIndex, endIndex, startLine, endLine: nums.length ? Math.max(...nums) : startLine, snippet };
	}
	nextCommentedHunk(): boolean { return this.jumpCommentedHunk(1); }
	prevCommentedHunk(): boolean { return this.jumpCommentedHunk(-1); }
	private jumpCommentedHunk(dir: 1 | -1): boolean {
		const targets = this.parsedFiles.flatMap((pf, fi) =>
			pf.hunks.flatMap((_, hi) => (this.store.getPendingCount(pf.file.path, hi) > 0 ? [{ fi, hi, key: fi * 1_000_000 + hi }] : [])),
		);
		if (!targets.length) return false;
		const cur = this.state.fileIndex * 1_000_000 + this.state.hunkIndex;
		const pick = dir === 1
			? (targets.find((t) => t.key > cur) ?? targets[0]!)
			: ([...targets].reverse().find((t) => t.key < cur) ?? targets[targets.length - 1]!);
		return this.selectHunk(pick.fi, pick.hi);
	}
	openComposer(): boolean {
		const pf = this.getCurrentFile();
		const hunk = this.getCurrentHunk();
		if (!pf || !hunk) return false;
		const range = this.getSelectedLineRange();
		const rawAnchor = this.state.visualMode && this.state.visualAnchorLine !== undefined
			? Math.max(this.state.visualAnchorLine, this.state.lineCursor)
			: this.state.lineCursor;
		this.state.composer = {
			active: true, mode: "create", filePath: pf.file.path, hunkIndex: hunk.hunkIndex, hunkHeader: hunk.header,
			startLine: range?.startLine ?? hunk.newStart, endLine: range?.endLine ?? range?.startLine ?? hunk.newStart,
			anchorLineIndex: hunk.lines.length ? clampIndex(rawAnchor, hunk.lines.length) : undefined,
			snippet: range?.snippet ?? "", text: "", cursor: 0,
		};
		return true;
	}
	openEditComposer(commentId?: string): boolean {
		if (!this.getCurrentFile() || !this.getCurrentHunk()) return false;
		const t = commentId ? this.store.getCommentById(commentId) : this.latestHunkComment();
		if (!t) return false;
		this.state.composer = {
			active: true, mode: "edit", editingCommentId: t.id, filePath: t.filePath, hunkIndex: t.hunkIndex,
			hunkHeader: t.hunkHeader, startLine: t.startLine, endLine: t.endLine, anchorLineIndex: t.anchorLineIndex,
			snippet: t.snippet, text: t.body, cursor: t.body.length,
		};
		return true;
	}
	cancelComposer(): void { this.state.composer = undefined; }
	saveComposer(): DiffReviewComment | undefined {
		const c = this.state.composer;
		if (!c?.active) return undefined;
		const body = c.text.trim();
		this.state.composer = undefined;
		this.clearVisual();
		if (!body) return undefined;
		if (c.mode === "edit" && c.editingCommentId) return this.store.updateComment(c.editingCommentId, body);
		return this.store.addComment({
			filePath: c.filePath, hunkIndex: c.hunkIndex, hunkHeader: c.hunkHeader,
			startLine: c.startLine, endLine: c.endLine, anchorLineIndex: c.anchorLineIndex, snippet: c.snippet, body,
		});
	}
	deleteCurrentHunkComment(): string | undefined {
		const target = this.latestHunkComment();
		return target && this.store.deleteComment(target.id) ? target.id : undefined;
	}
	handleHitAction(region: DiffReviewHitRegion): DiffReviewKeyAction {
		const a = region.action;
		if (a.type === "focus_files") this.setFocus("files");
		else if (a.type === "focus_diff") this.setFocus("diff");
		else if (a.type === "select_file") { this.selectFile(a.fileIndex); this.setFocus("diff"); }
		else if (a.type === "select_hunk") { this.setFocus("diff"); this.selectHunk(a.fileIndex, a.hunkIndex); }
		else if (a.type === "select_line") {
			const hunk = this.getCurrentHunk();
			if (hunk?.lines.length) this.state.lineCursor = clampIndex(a.lineIndex, hunk.lines.length);
		} else if (a.type === "edit_comment") this.openEditComposer(a.commentId);
		else if (a.type === "toggle_scope") return { type: "toggle_scope", scope: a.scope };
		else if (a.type === "submit_batch") return this.submitBatch();
		else if (a.type === "exit_review") { this.setActive(false); return { type: "exit_review" }; }
		return { type: "handled" };
	}
	handleKey(data: string): DiffReviewKeyAction {
		if (!data || isKeyRelease(data)) return { type: "none" };
		if (this.state.composer?.active) return this.handleComposerKey(data);
		if (matchesKey(data, "shift+s") || data === "S") return this.submitBatch();
		if (matchesKey(data, "s") && data !== "S") return { type: "toggle_scope" };
		if (this.state.focus === "files") {
			if (matchesKey(data, "q")) { this.setActive(false); return { type: "exit_review" }; }
			if (matchAny(data, ["escape", "enter", "return", "l", "right", "tab", "f"])) this.setFocus("diff");
			else if (matchAny(data, ["j", "down"])) this.nextFile();
			else if (matchAny(data, ["k", "up"])) this.prevFile();
			else if (matchesKey(data, "g")) this.selectFile(0);
			else if ((matchesKey(data, "shift+g") || data === "G") && this.parsedFiles.length) this.selectFile(this.parsedFiles.length - 1);
			return { type: "handled" };
		}
		if (matchesKey(data, "escape") || (matchesKey(data, "q") && !this.state.visualMode)) {
			if (this.state.visualMode) { this.clearVisual(); return { type: "handled" }; }
			this.setActive(false);
			return { type: "exit_review" };
		}
		if (matchAny(data, ["f", "h", "left", "tab"]) || data === "1") {
			if (this.parsedFiles.length) this.setFocus("files");
			return { type: "handled" };
		}
		if (matchesKey(data, "d")) {
			const deletedId = this.deleteCurrentHunkComment();
			return deletedId ? { type: "comment_deleted", commentId: deletedId } : { type: "handled" };
		}
		for (const [keys, run, raw] of DIFF_KEY_BINDINGS) {
			if (matchAny(data, keys) || (raw !== undefined && data === raw)) { run(this); return { type: "handled" }; }
		}
		return { type: "none" };
	}
	private handleComposerKey(data: string): DiffReviewKeyAction {
		const c = this.state.composer!;
		if (matchesKey(data, "escape")) { this.cancelComposer(); return { type: "handled" }; }
		if (matchAny(data, ["enter", "return"])) {
			const saved = this.saveComposer();
			return saved ? { type: "comment_saved", comment: saved } : { type: "handled" };
		}
		if (data.includes("\x1b[200~")) {
			const safe = sanitize(data.replace(/\x1b\[20[01]~/g, "")).replace(/[\x00-\x1f\x7f]/g, "");
			if (safe) { c.text = c.text.slice(0, c.cursor) + safe + c.text.slice(c.cursor); c.cursor += safe.length; }
			return { type: "handled" };
		}
		const field: TextFieldState = { value: c.text, cursor: c.cursor, pasteBuffer: null };
		if (handleTextFieldKey(field, data, { multiline: false }) !== "ignored") { c.text = field.value; c.cursor = field.cursor; }
		return { type: "handled" };
	}
}

function renderComposerLines(composer: DiffReviewComposerState, innerWidth: number, includeVerticalMargin = true): string[] {
	const safeText = sanitize(composer.text);
	const cursor = clampIndex(composer.cursor, safeText.length + 1);
	const marginX = innerWidth >= 32 ? 2 : innerWidth >= 14 ? 1 : 0;
	const boxWidth = Math.max(0, innerWidth - marginX * 2);
	const innerPadX = boxWidth >= 12 ? 1 : 0;
	const contentWidth = Math.max(1, boxWidth - 2 - innerPadX * 2);
	let display: string;
	if (!safeText.length) {
		display = renderInputText("", "Type review comment...", true, true, PALETTE.ink);
	} else {
		const ch = safeText[cursor] ?? " ";
		const chW = Math.max(1, visibleWidth(ch));
		let start = 0;
		while (start < cursor && visibleWidth(safeText.slice(start, cursor)) + chW > contentWidth) start++;
		let end = cursor < safeText.length ? cursor + 1 : cursor;
		while (end < safeText.length && visibleWidth(safeText.slice(start, end + 1)) <= contentWidth) end++;
		display = `${paint(safeText.slice(start, cursor), PALETTE.ink)}${CURSOR_MARKER}${PALETTE.inverse}${ch}${PALETTE.reset}${paint(cursor < safeText.length ? safeText.slice(cursor + 1, end) : "", PALETTE.ink)}`;
	}
	if (boxWidth < 3) return [truncateToWidth(display, innerWidth, "")];
	const rendered = renderBoxPane({
		title: `${getGlyphs().pencil} ${composer.mode === "edit" ? "Edit comment" : "New comment"}`,
		width: boxWidth, height: 3, focused: true, borderColor: PALETTE.info, titleColor: PALETTE.info,
		lines: [`${" ".repeat(innerPadX)}${truncateToWidth(display, contentWidth, "")}`],
	});
	const margin = " ".repeat(marginX);
	const boxed = rendered.map((l) => padRight(`${margin}${visibleWidth(l) > boxWidth ? truncateToWidth(l, boxWidth, "") : l}${margin}`, innerWidth));
	return includeVerticalMargin ? [" ".repeat(innerWidth), ...boxed, " ".repeat(innerWidth)] : boxed;
}

function addLabelHitRegions(
	hits: HitRegistry<DiffReviewHitAction>,
	line: string | undefined,
	xOffset: number,
	y: number,
	width: number,
	targets: ReadonlyArray<readonly [string | undefined, DiffReviewHitAction]>,
): void {
	if (!line) return;
	const plain = line.replace(ANSI_RE, "");
	for (const [label, action] of targets) {
		const idx = label ? plain.indexOf(label) : -1;
		if (label && idx >= 0 && idx < width) hits.add(xOffset + idx, y, Math.min(label.length, width - idx), 1, action);
	}
}

export function buildSplitDiffRows(lines: readonly DiffReviewLine[]): SplitDiffRow[] {
	const rows: SplitDiffRow[] = [];
	for (let i = 0; i < lines.length; ) {
		const cur = lines[i]!;
		if (cur.kind !== "del" && cur.kind !== "add") {
			rows.push({ left: cur, right: cur, primaryLineIndex: cur.lineIndex, lineIndices: [cur.lineIndex] });
			i++;
			continue;
		}
		const dels: DiffReviewLine[] = [];
		const adds: DiffReviewLine[] = [];
		while (i < lines.length && lines[i]!.kind === "del") dels.push(lines[i++]!);
		while (i < lines.length && lines[i]!.kind === "add") adds.push(lines[i++]!);
		for (let k = 0; k < Math.max(dels.length, adds.length); k++) {
			const left = dels[k];
			const right = adds[k];
			const lineIndices = [left?.lineIndex, right?.lineIndex].filter((v): v is number => v !== undefined);
			rows.push({ left, right, primaryLineIndex: right ? right.lineIndex : left!.lineIndex, lineIndices });
		}
	}
	return rows;
}

function formatCompactFilePath(filePath: string, maxWidth: number): string {
	if (maxWidth <= 0) return "";
	const safe = sanitize(filePath);
	if (visibleWidth(safe) <= maxWidth) return safe;
	const slash = safe.lastIndexOf("/");
	if (slash < 0) return truncateToWidth(safe, maxWidth, "…");
	const base = safe.slice(slash + 1);
	return truncateToWidth(visibleWidth(base) + 2 <= maxWidth ? `…/${base}` : base, maxWidth, "…");
}

function formatDiffLineCell(
	line: DiffReviewLine,
	numStr: string,
	cellW: number,
	codeW: number,
	hlCode: string | undefined,
	hl: boolean,
	bg: ReturnType<typeof resolveDiffHighlightBg>,
): string {
	const isAdd = line.kind === "add";
	const isDel = line.kind === "del";
	const color = isAdd ? PALETTE.success : isDel ? PALETTE.danger : PALETTE.ink;
	const emph = hlCode !== undefined || hl;
	const numColor = line.kind !== "ctx" ? (emph ? color : PALETTE.inkMuted) : hl ? PALETTE.ink : PALETTE.inkMuted;
	const numStyled = hl ? paint(numStr, numColor, PALETTE.bold) : paint(numStr, numColor);
	const marker = isAdd ? paint("+", color, ...(emph ? [PALETTE.bold] : [])) : isDel ? paint("-", color, ...(emph ? [PALETTE.bold] : [])) : " ";
	const code = hlCode !== undefined
		? `${truncateToWidth(hlCode, codeW, "…")}\x1b[0m`
		: paint(truncateToWidth(sanitize(stripSigil(line.text, line.kind)), codeW, "…"), color);
	const padded = padClip(`${numStyled} ${marker} ${code}`, cellW);
	const rowBg = isAdd ? (hl ? bg.addCursorBg : bg.addBg) : isDel ? (hl ? bg.delCursorBg : bg.delBg) : (hl ? bg.cursorBg : undefined);
	return rowBg ? applyDiffRowBg(padded, rowBg) : padded;
}

function renderFilesSidePanel(
	controller: DiffReviewController,
	expanded: boolean,
	width: number,
	height: number,
	xOffset: number,
	yOffset: number,
	hits: HitRegistry<DiffReviewHitAction>,
): string[] {
	const glyphs = getGlyphs();
	const files = controller.getFiles();
	const state = controller.getState();
	if (!expanded) {
		hits.add(xOffset, yOffset, width, height, { type: "focus_files" });
		const pending = controller.store.getPendingCount();
		const cw = Math.max(1, width - 1);
		const div = paint("│", PALETTE.border);
		const center = (s: string) => {
			const w = visibleWidth(s);
			if (w >= cw) return padClip(s, cw);
			const left = Math.ceil((cw - w) / 2);
			return `${" ".repeat(left)}${s}${" ".repeat(Math.max(0, cw - left - w))}`;
		};
		const cells = [
			center(paint("[F]", PALETTE.ink, PALETTE.bold)),
			center(paint(glyphs.caretRight, pending > 0 ? PALETTE.accent : PALETTE.inkMuted)),
			center(paint(`${Math.min(files.length, state.fileIndex + 1)}/${files.length}`, PALETTE.inkMuted)),
			...(pending > 0 ? [center(paint(`${glyphs.pencil}${pending}`, PALETTE.accent, PALETTE.bold))] : []),
		];
		return Array.from({ length: height }, (_, i) => `${cells[i] ?? " ".repeat(cw)}${div}`);
	}
	const innerW = Math.max(0, width - 2);
	const innerH = Math.max(0, height - 2);
	const scroll = innerH > 0 ? ensureScrollVisible(state.fileIndex, state.fileListScroll ?? 0, innerH, files.length) : 0;
	controller.setFileListScroll(scroll);
	const rows: string[] = [];
	for (let i = scroll; i < Math.min(files.length, scroll + innerH); i++) {
		const pf = files[i]!;
		const pending = controller.store.getPendingCount(pf.file.path);
		const badge = pending > 0 ? ` ${glyphs.pencil}${pending}` : "";
		const stats = innerW >= 24 && (pf.file.added > 0 || pf.file.removed > 0) ? ` +${pf.file.added}/-${pf.file.removed}` : "";
		const name = formatCompactFilePath(pf.file.path, Math.max(1, innerW - 2 - visibleWidth(badge + stats)));
		const stColor = pf.file.status === "A" || pf.file.status === "?" ? PALETTE.success : pf.file.status === "D" ? PALETTE.danger : pf.file.status === "R" ? PALETTE.info : PALETTE.warning;
		rows.push(
			i === state.fileIndex
				? paintSelectedRow(padClip(`${pf.file.status} ${name}${badge}${stats}`, innerW))
				: fillRow(`${paint(pf.file.status, stColor, PALETTE.bold)} ${paint(name, PALETTE.ink)}`, `${pending > 0 ? paint(badge, PALETTE.accent, PALETTE.bold) : ""}${stats ? paint(stats, PALETTE.inkMuted) : ""}`, innerW),
		);
		hits.add(xOffset + 1, yOffset + 1 + (i - scroll), innerW, 1, { type: "select_file", fileIndex: i });
	}
	return clipBox(
		renderBoxPane({
			title: `Files (${files.length})`,
			bottomLeft: width > 10 ? truncateToWidth("[Enter/l] review", width - 6, "…") : undefined,
			width, height, focused: true, lines: rows,
		}),
		width,
		height,
	);
}

function buildHunkBody(
	controller: DiffReviewController,
	currentFile: ParsedFileDiff,
	currentHunk: DiffHunkSection,
	innerWidth: number,
	innerHeight: number,
	layout: DiffReviewLayoutMode,
	theme: Theme | undefined,
): { rows: Array<{ text: string; action?: DiffReviewHitAction }>; scrollOffset: number } {
	const glyphs = getGlyphs();
	const state = controller.getState();
	const rows: Array<{ text: string; action?: DiffReviewHitAction }> = [];
	const stats = `${paint(`+${currentHunk.additions}`, PALETTE.success)} ${paint(`-${currentHunk.deletions}`, PALETTE.danger)}`;
	rows.push({
		text: fillRow(paint(truncateToWidth(sanitize(currentHunk.header), Math.max(1, innerWidth - visibleWidth(stats) - 1), "…"), PALETTE.info, PALETTE.bold), stats, innerWidth),
		action: { type: "select_hunk", fileIndex: state.fileIndex, hunkIndex: currentHunk.hunkIndex },
	});
	const vis = state.visualMode && state.visualAnchorLine !== undefined;
	const selStart = vis ? Math.min(state.visualAnchorLine!, state.lineCursor) : -1;
	const selEnd = vis ? Math.max(state.visualAnchorLine!, state.lineCursor) : -1;
	const numW = Math.min(5, Math.max(2, String(Math.max(currentHunk.oldStart + currentHunk.lines.length, currentHunk.newStart + currentHunk.lines.length, 1)).length));
	let cursorRow = 1;
	let composerStart = -1;
	let composerEnd = -1;
	let composerDone = false;
	const renderedIds = new Set<string>();
	const emitComment = (c: DiffReviewComment) => {
		if (renderedIds.has(c.id)) return;
		renderedIds.add(c.id);
		const range = c.startLine === c.endLine ? `L${c.startLine}` : `L${c.startLine}-L${c.endLine}`;
		rows.push({
			text: padRight(truncateToWidth(`${paint(glyphs.leftBarThin, PALETTE.accent)} ${paint(`${glyphs.pencil} ${range}`, PALETTE.accent, PALETTE.bold)}`, innerWidth, "…"), innerWidth),
			action: { type: "edit_comment", commentId: c.id },
		});
		for (const wl of wrapPlain(sanitize(c.body), Math.max(1, innerWidth - 3))) {
			rows.push({ text: padClip(`${paint(glyphs.leftBarThin, PALETTE.accent)} ${paint(wl, PALETTE.ink)}`, innerWidth) });
		}
	};
	const emitComposer = () => {
		if (!state.composer?.active || composerDone) return;
		composerDone = true;
		composerStart = rows.length;
		for (const cl of renderComposerLines(state.composer, innerWidth, innerHeight >= 7)) rows.push({ text: cl });
		composerEnd = rows.length - 1;
	};
	const resolveAnchor = (t: { anchorLineIndex?: number; endLine: number }): number => {
		if (isValidAnchor(t.anchorLineIndex) && t.anchorLineIndex < currentHunk.lines.length) return t.anchorLineIndex;
		for (let i = currentHunk.lines.length - 1; i >= 0; i--) {
			const l = currentHunk.lines[i]!;
			if (l.newLine === t.endLine || l.oldLine === t.endLine) return l.lineIndex;
		}
		return currentHunk.lines.length ? currentHunk.lines[currentHunk.lines.length - 1]!.lineIndex : -1;
	};
	const hunkComments = controller.store.getComments({ filePath: currentFile.file.path, hunkIndex: currentHunk.hunkIndex });
	const editingId = state.composer?.active && state.composer.mode === "edit" ? state.composer.editingCommentId : undefined;
	const byAnchor = new Map<number, DiffReviewComment[]>();
	const unanchored: DiffReviewComment[] = [];
	for (const c of hunkComments) {
		if (editingId && c.id === editingId) { renderedIds.add(c.id); continue; }
		const idx = resolveAnchor(c);
		if (idx >= 0) (byAnchor.get(idx) ?? byAnchor.set(idx, []).get(idx)!).push(c);
		else unanchored.push(c);
	}
	const composerAnchor = state.composer?.active && currentHunk.lines.length
		? state.composer.mode === "edit"
			? resolveAnchor(state.composer)
			: state.composer.anchorLineIndex !== undefined
				? clampIndex(state.composer.anchorLineIndex, currentHunk.lines.length)
				: (selEnd !== -1 ? selEnd : state.lineCursor)
		: -1;
	const cacheKey = hunkCacheKey(currentFile.file.path, currentHunk);
	let hlLines = HIGHLIGHT_CACHE.get(cacheKey);
	if (!hlLines) {
		hlLines = highlightDiffLinesForFile(currentFile.file.path, currentHunk.lines);
		HIGHLIGHT_CACHE.set(cacheKey, hlLines);
	}
	const diffBg = resolveDiffHighlightBg(theme);
	const emitExtras = (indices: readonly number[]) => {
		for (const idx of indices) byAnchor.get(idx)?.forEach(emitComment);
		if (composerAnchor >= 0 && indices.includes(composerAnchor)) emitComposer();
	};
	if (layout === "split" || (layout === "auto" && innerWidth >= 72)) {
		const leftW = Math.max(6, Math.floor((innerWidth - 3) / 2));
		const rightW = Math.max(6, innerWidth - 3 - leftW);
		const div = paint(` ${glyphs.leftBarThin} `, PALETTE.border);
		const cursorDiv = applyDiffRowBg(paint(` ${glyphs.leftBarThin} `, PALETTE.accent, PALETTE.bold), diffBg.cursorBg);
		let splitRows = SPLIT_ROWS_CACHE.get(cacheKey);
		if (!splitRows) {
			splitRows = buildSplitDiffRows(currentHunk.lines);
			SPLIT_ROWS_CACHE.set(cacheKey, splitRows);
		}
		const half = (line: DiffReviewLine | undefined, side: "left" | "right", w: number, hl: boolean) => {
			if (!line) {
				const empty = padRight(paint("·".repeat(Math.min(2, w)), PALETTE.border), w);
				return hl ? applyDiffRowBg(empty, diffBg.cursorBg) : empty;
			}
			return formatDiffLineCell(line, fmtLineNo(side === "left" ? line.oldLine : line.newLine, numW), w, Math.max(1, w - numW - 3), hlLines![line.lineIndex], hl, diffBg);
		};
		for (const row of splitRows) {
			const isCursor = row.lineIndices.includes(state.lineCursor);
			const hl = isCursor || (selStart !== -1 && row.lineIndices.some((idx) => idx >= selStart && idx <= selEnd));
			if (isCursor) cursorRow = rows.length;
			rows.push({
				text: padClip(`${half(row.left, "left", leftW, hl)}${hl ? cursorDiv : div}${half(row.right, "right", rightW, hl)}`, innerWidth),
				action: { type: "select_line", lineIndex: row.primaryLineIndex },
			});
			emitExtras(row.lineIndices);
		}
	} else {
		const compact = innerWidth < 46;
		const codeW = Math.max(1, innerWidth - (compact ? numW + 3 : numW * 2 + 4));
		for (const line of currentHunk.lines) {
			const isCursor = line.lineIndex === state.lineCursor;
			const hl = isCursor || (selStart !== -1 && line.lineIndex >= selStart && line.lineIndex <= selEnd);
			if (isCursor) cursorRow = rows.length;
			const nums = compact ? fmtLineNo(line.newLine ?? line.oldLine, numW) : `${fmtLineNo(line.oldLine, numW)} ${fmtLineNo(line.newLine, numW)}`;
			rows.push({
				text: formatDiffLineCell(line, nums, innerWidth, codeW, hlLines[line.lineIndex], hl, diffBg),
				action: { type: "select_line", lineIndex: line.lineIndex },
			});
			emitExtras([line.lineIndex]);
		}
	}
	unanchored.forEach(emitComment);
	hunkComments.forEach(emitComment);
	emitComposer();
	const maxScroll = Math.max(0, rows.length - innerHeight);
	let scrollOffset = Math.max(0, Math.min(state.scrollOffset ?? 0, maxScroll));
	if (state.composer?.active && composerStart >= 0 && innerHeight > 0) {
		if (composerEnd >= scrollOffset + innerHeight) scrollOffset = composerEnd - innerHeight + 1;
		scrollOffset = Math.max(0, Math.min(Math.min(cursorRow, composerStart) < scrollOffset ? Math.min(cursorRow, composerStart) : scrollOffset, maxScroll));
	} else if (state.composer?.active) {
		scrollOffset = maxScroll;
	} else if (currentHunk.lines.length && innerHeight > 0) {
		scrollOffset = ensureScrollVisible(cursorRow, scrollOffset, innerHeight, rows.length);
	}
	return { rows, scrollOffset };
}

export function renderDiffReviewViewport(options: RenderDiffReviewViewportOptions): DiffReviewViewportResult {
	const { controller, focused = true, xOffset = 0, yOffset = 0, layout = "auto" } = options;
	const totalWidth = Math.max(0, Math.floor(options.width));
	const height = Math.max(0, Math.floor(options.height));
	const state = controller.getState();
	const allFiles = controller.getFiles();
	const currentFile = controller.getCurrentFile();
	const currentHunk = controller.getCurrentHunk();
	const pendingCount = controller.store.getPendingCount();
	const hits = new HitRegistry<DiffReviewHitAction>();
	const enableFilePanel = options.showFilePanel !== false && allFiles.length > 0 && height >= 4 && totalWidth >= 56;
	const filesExpanded = enableFilePanel && state.focus === "files";
	const sideWidth = !enableFilePanel ? 0 : filesExpanded ? Math.max(20, Math.min(34, Math.floor(totalWidth * 0.25), totalWidth - 28)) : 6;
	const gap = enableFilePanel ? 1 : 0;
	const width = Math.max(0, totalWidth - sideWidth - gap);
	const diffX = xOffset + sideWidth + gap;
	const innerW = Math.max(0, width - 2);
	const innerH = Math.max(0, height - 2);
	const sideLines = enableFilePanel ? renderFilesSidePanel(controller, filesExpanded, sideWidth, height, xOffset, yOffset, hits) : undefined;
	if (filesExpanded) hits.add(diffX, yOffset, width, height, { type: "focus_diff" });

	const scopeBadge = !options.scopeInfo ? undefined
		: options.scopeInfo.scope === "checkpoint" && options.scopeInfo.checkpointLabel
			? `${sanitize(options.scopeInfo.checkpointLabel)} (${options.scopeInfo.checkpointCount ?? allFiles.length})`
			: `All (${options.scopeInfo.allCount ?? allFiles.length})`;
	const scopeHint = options.scopeInfo ? " · [s] scope" : "";
	const footer = filesExpanded
		? `[j/k] file${scopeHint} · [Enter/l/Tab] review · [Esc] back · [S] send all (${pendingCount}) · [q] exit`
		: innerW >= 88
			? `[f/h/Tab] files${scopeHint} · [j/k] line · [[/]] hunk · [c] comment · [v] range · [S] send all (${pendingCount}) · [Esc] exit`
			: `[c] comment${scopeHint} · [v] range · [d] del · [S] send all (${pendingCount}) · [Esc] exit`;
	const safePath = currentFile ? sanitize(currentFile.file.path) : "";
	const statusLine = currentFile && currentHunk
		? `${safePath} · Hunk ${currentHunk.hunkIndex + 1}/${currentFile.hunks.length} · ${pendingCount} pending`
		: `Diff Review · 0 hunks · ${pendingCount} pending`;
	if (!width || !height) return { lines: [], hitRegions: hits.all(), statusLine, pendingCount };
	if (width < 2 || height < 2) {
		const fallback = currentFile && currentHunk ? statusLine : paint(!currentFile ? (options.scopeInfo ? "No changed files in this scope. Press [s] to switch scope." : "No changed files to review.") : "No diff hunks in this file.", PALETTE.inkMuted);
		return { lines: [truncateToWidth(fallback, width, "")].slice(0, height), hitRegions: hits.all(), statusLine, pendingCount };
	}

	let title = currentFile ? safePath : "Diff Review";
	let rightLabel: string | undefined;
	let boxLines: string[];
	if (!currentFile || !currentHunk) {
		const msg = !currentFile
			? (options.scopeInfo ? "No changed files in this scope. Press [s] to switch scope." : "No changed files to review.")
			: "No diff hunks in this file.";
		rightLabel = [scopeBadge, pendingCount > 0 ? `${pendingCount} pending` : undefined].filter(Boolean).join(" · ") || undefined;
		boxLines = innerH > 0 ? [truncateToWidth(paint(msg, PALETTE.inkMuted), innerW, "")] : [];
	} else {
		const filePending = controller.store.getPendingCount(currentFile.file.path);
		rightLabel = `${scopeBadge ? `${scopeBadge} · ` : ""}Hunk ${currentHunk.hunkIndex + 1}/${currentFile.hunks.length} · File ${state.fileIndex + 1}/${allFiles.length}${filePending > 0 ? ` · ${getGlyphs().pencil} ${filePending}` : ""}${state.visualMode ? " · VISUAL" : ""}`;
		const { rows, scrollOffset } = buildHunkBody(controller, currentFile, currentHunk, innerW, innerH, layout, options.theme);
		controller.setScrollOffset(scrollOffset);
		const visible = innerH > 0 ? rows.slice(scrollOffset, scrollOffset + innerH) : [];
		if (!filesExpanded) visible.forEach((r, i) => { if (r.action) hits.add(diffX + 1, yOffset + 1 + i, innerW, 1, r.action); });
		boxLines = visible.map((r) => r.text);
	}
	const bounded = clipBox(
		renderBoxPane({
			title, rightLabel, bottomLeft: width > 6 ? truncateToWidth(footer, width - 6, "…") : undefined,
			width, height, focused: focused && !filesExpanded, lines: boxLines,
		}),
		width,
		height,
	);
	addLabelHitRegions(hits, bounded[0], diffX, yOffset, width, [[scopeBadge, { type: "toggle_scope" }]]);
	addLabelHitRegions(hits, bounded[bounded.length - 1], diffX, yOffset + bounded.length - 1, width, [
		["[s] scope", { type: "toggle_scope" }],
		[`[S] send all (${pendingCount})`, { type: "submit_batch" }],
		["[Esc] exit", { type: "exit_review" }],
	]);
	const lines = sideLines ? clipBox(joinColumns(sideLines, bounded, sideWidth, width, gap), totalWidth, height) : bounded;
	return { lines, hitRegions: hits.all(), statusLine, pendingCount };
}
