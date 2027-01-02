import { truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import { PALETTE, dimBackdropScreen, fillRow, formatRelativeAge, joinColumns, padRight, paint, paintInactiveSelectedRow, paintSelectedRow, renderBoxPane, stripForcedBg } from "./ansi.ts";
import { renderContextTreemapViewport } from "./context-treemap.ts";
import { getActiveDiffCount, getAllChangedFiles, getCheckpointDiffFiles, renderDiffViewport } from "./diff-view.ts";
import type { ExtensionsManager } from "./extensions-manager.ts";
import { type FilteredExtensionItem, renderExtensionInspector, renderExtensionsPane } from "./extensions-pane.ts";
import { compositeAutocompletePopup, compositeForkModal, compositeHelpModal, compositePiSubmenuModal, compositeQuickJumpModal, compositeThreadPickerModal } from "./modals.ts";
import { applyPanelSelectionHighlight } from "./mouse.ts";
import { formatActiveFiveHourQuotaBar } from "./quota-view.ts";
import { applyDiffRowBg, resolveDiffHighlightBg } from "./raw-highlight.ts";
import { getGlyphs, isWindowsTerminal } from "./terminal.ts";
import { countThreadAttention, resolveCurrentProjectRoot } from "./threads.ts";
import { type TranscriptLine, buildThinkingLines, buildToolsLines } from "./transcript-renderer.ts";
import type { Checkpoint, CheckpointFilter, FileDiffRecord, ForkTreeNode, HitRegion, OutputTab, PaneId, ThreadFilter } from "./types.ts";
import { clampIndex, ensureScrollVisible, fitCell, renderCollapsibleGroupRow } from "./ui-kit.ts";
import { parseContextPercentFromMeta, renderContextFillBar, type SessionMeta, type WorkspaceHost } from "./workspace-view.ts";

type TabCandidate<T> = { sep: string; items: readonly [string, T][] };
const fitEllip = (text: string, width: number): string => padRight(truncateToWidth(text, width, "…"), width);

const objectRefIds = new WeakMap<object, number>();
let nextObjectRefId = 1;

function getArrayRefSig(arr: readonly unknown[] | undefined): string {
	if (!arr) return "0:0";
	let id = objectRefIds.get(arr);
	if (id === undefined) {
		id = nextObjectRefId++;
		objectRefIds.set(arr, id);
	}
	return `${id}:${arr.length}`;
}

function getCheckpointToolsExpandedSig(ckpt: Checkpoint | undefined): string {
	if (!ckpt || ckpt.tools.length === 0) return "";
	let sig = "";
	for (let i = 0; i < ckpt.tools.length; i++) sig += ckpt.tools[i]!.expanded ? "1" : "0";
	return sig;
}

function buildWorkspaceBodyCacheKey(
	v: WorkspaceHost,
	safeWidth: number,
	mainHeight: number,
	narrow: boolean,
	meta: SessionMeta,
	counts: ReturnType<ExtensionsManager["getCounts"]>,
	selectedCkpt: Checkpoint | undefined,
	latestCkpt: Checkpoint | undefined,
	dockedAboveOverlay: boolean,
): string {
	const s = v.s;
	const threads = v.callbacks.getThreadTree?.();
	const forks = v.callbacks.getForkTree?.();
	return [
		safeWidth, mainHeight, s.zenMode ? 1 : 0, narrow ? 1 : 0,
		s.activeFocus, s.lastWorkspacePane, s.outputTab, s.selectedCheckpointId ?? "",
		s.outputScroll, s.transcriptCursor, s.followLive ? 1 : 0, s.pendingJumpToCheckpointId ?? "",
		s.ckptFilter, s.ckptScroll, s.forkCursor, s.forkScroll,
		s.threadFilter, s.threadCursor, s.threadScroll, s.selectedThreadPath ?? "", Array.from(s.collapsedThreadPaths).sort().join(","), s.forkPreviewRev,
		s.extensionsTab, s.extensionsCollapsed ? 1 : 0, s.extCursor, s.extScroll, s.selectedSkillGroup ?? "", s.extInspectorFocused ? 1 : 0,
		s.extInspectorScroll, s.mcpToolCursor, Array.from(s.collapsedSkillGroups).sort().join(","),
		v.getSkillScope(), v.getSkillSort(), v.getMcpScope(),
		s.extFilterMode ? 1 : 0, s.extFilter.value, s.cursorBlinkVisible ? 1 : 0,
		s.diffScope, s.diffSubFocus, s.diffFileIdx, s.diffListScroll,
		s.contextDrillPath.join("/"), s.contextSelectedIdx, s.contextShowWindowFree ? 1 : 0,
		s.outputTab === "context" ? (s.contextSnapshotDirty ? 1 : 0) : 0,
		s.outputTab === "context" ? s.cachedContextSnapshotKey : "",
		s.sidebarWidthRatio, s.threadsWidthRatio, s.diffFilesWidthRatio,
		s.subagentMode ? 1 : 0, s.subagentLabel ?? "", v.isThreadsDelegated() ? 1 : 0, v.hasThreadTree() ? 1 : 0,
		meta.streaming ? 1 : 0, meta.awaitingUserAnswer ? 1 : 0, meta.bashRunning ? 1 : 0,
		meta.cwdLabel, meta.git.branch, meta.git.dirty ? 1 : 0, meta.git.modifiedFiles, meta.git.added, meta.git.removed,
		counts.enabledSkills, counts.modelDisabledSkills ?? 0, counts.totalSkills, counts.enabledPlugins, counts.totalPlugins, counts.enabledMcpServers, counts.totalMcpServers,
		v.checkpoints.getRevision(), v.checkpoints.getAll().length, selectedCkpt?.version ?? -1, latestCkpt?.version ?? -1,
		getCheckpointToolsExpandedSig(selectedCkpt), getCheckpointToolsExpandedSig(latestCkpt),
		getArrayRefSig(threads), getArrayRefSig(forks), dockedAboveOverlay ? 1 : 0,
	].join("|");
}

function fitTabBar<T>(opts: {
	candidates: readonly TabCandidate<T>[];
	availWidth: number;
	startX: number;
	rowY: number;
	maxEndX: number;
	activeValue: T;
	activeColor: string;
	v: WorkspaceHost;
	toAction: (val: T) => HitRegion["action"];
}): string {
	const chosen = opts.candidates.find((c) => c.items.reduce((s, [lbl]) => s + lbl.length, 0) + c.sep.length * Math.max(0, c.items.length - 1) <= opts.availWidth) ?? opts.candidates[opts.candidates.length - 1]!;
	let tx = opts.startX;
	for (const [lbl, val] of chosen.items) {
		if (tx >= opts.maxEndX) break;
		const hitW = Math.min(lbl.length, opts.maxEndX - tx);
		if (hitW > 0) opts.v.hitRegistry.add(tx, opts.rowY, hitW, 1, opts.toAction(val));
		tx += lbl.length + chosen.sep.length;
	}
	const isActiveFocused = opts.activeColor === PALETTE.focus;
	return chosen.items.map(([lbl, val]) => opts.activeValue === val ? paint(lbl, opts.activeColor, isActiveFocused ? PALETTE.bold : "") : paint(lbl, PALETTE.inkMuted)).join(paint(chosen.sep, PALETTE.border));
}

function buildOutputTabCandidates(diffCount: number, toolCount?: number): TabCandidate<OutputTab>[] {
	const d = diffCount > 0 ? `Diff(${diffCount})` : "Diff";
	const t = toolCount && toolCount > 0 ? `Tools(${toolCount})` : "Tools";
	const tabs: readonly OutputTab[] = ["transcript", "diff", "tools", "thinking", "context", "raw"];
	return ([
		[" · ", ["Transcript", d, t, "Thinking", "Context", "Raw"]],
		[" · ", ["Chat", d, t, "Think", "Ctx", "Raw"]],
		["·", ["Chat", d, t, "Think", "Ctx", "Raw"]],
		["·", ["Chat", "Diff", "Tools", "Think", "Ctx", "Raw"]],
		["·", ["Chat", "Diff", "Tool", "Thk", "Ctx", "Raw"]],
		["·", ["Ch", "Df", "Tl", "Th", "Cx", "Rw"]],
	] as Array<[string, string[]]>).map(([sep, labels]) => ({ sep, items: tabs.map((tab, i) => [labels[i]!, tab] as [string, OutputTab]) }));
}

function applyOutputCursorHighlight(v: WorkspaceHost, line: string, width: number, focused: boolean): string {
	const padded = padRight(line, width);
	return focused ? applyDiffRowBg(stripForcedBg(padded), resolveDiffHighlightBg(v.theme).cursorBg) : padded;
}

function renderStatusPane(v: WorkspaceHost, width: number, height: number, startY: number, meta: SessionMeta, selectedCkpt: Checkpoint | undefined, counts: ReturnType<ExtensionsManager["getCounts"]>): string[] {
	v.hitRegistry.add(0, startY, width, height, { type: "focus_pane", pane: "session" });
	if (height > 2) v.s.panelRects.push({ id: "session", x: 1, y: startY + 1, width: Math.max(1, width - 2), height: height - 2 });
	if (v.hasThreadTree()) return renderThreadsPane(v, width, height, startY);
	const repoShort = meta.cwdLabel.split("/").filter(Boolean).at(-1) ?? meta.cwdLabel;
	const branch = meta.git.branch ? `${paint(meta.git.branch, PALETTE.info, PALETTE.bold)} ${getGlyphs().arrowRight} ` : "";
	const lines = [` ${branch}${paint(repoShort, PALETTE.ink)}${meta.git.dirty ? paint(" *", PALETTE.accent) : ""}${meta.streaming ? paint(" ●", PALETTE.success) : ""}`];
	if (height >= 4) lines.push(` ${paint(selectedCkpt ? `${selectedCkpt.id}  ${selectedCkpt.title}` : "ready", PALETTE.inkMuted)}`);
	if (height >= 5) lines.push(` ${paint(`${counts.enabledSkills}/${counts.totalSkills} skills · ${counts.enabledPlugins}/${counts.totalPlugins} plugins`, PALETTE.inkMuted)}`);
	return renderBoxPane({ title: "[1] Status", width, height, collapsed: height <= 1, focused: v.s.activeFocus === "session", lines });
}

function renderMinimizedThreadsRail(v: WorkspaceHost, width: number, height: number, startY: number): string[] {
	v.hitRegistry.add(0, startY, width, height, { type: "focus_pane", pane: "session" });
	const g = getGlyphs();
	const { attn } = getCachedThreadStats(v.getAllThreads(), v.callbacks.getSessionMeta().cwd);
	const contentW = Math.max(1, width - 1);
	const divider = paint("│", PALETTE.border);
	const blankCell = " ".repeat(contentW);
	const centerCell = (styled: string): string => {
		const w = visibleWidth(styled);
		if (w >= contentW) return fitCell(styled, contentW);
		const leftPad = Math.ceil((contentW - w) / 2);
		return `${" ".repeat(leftPad)}${styled}${" ".repeat(Math.max(0, contentW - leftPad - w))}`;
	};
	const caretColor = attn.blocked > 0 ? PALETTE.danger : attn.working > 0 ? PALETTE.accent : PALETTE.inkMuted;
	const cells = [centerCell(paint("[1]", PALETTE.inkMuted)), centerCell(paint(g.caretRight, caretColor))];
	if (attn.blocked > 0) cells.push(centerCell(paint(`!${attn.blocked}`, PALETTE.danger, PALETTE.bold)));
	else if (attn.working > 0) cells.push(centerCell(paint(`${attn.working}w`, PALETTE.accent, PALETTE.bold)));
	else if (attn.done > 0) cells.push(centerCell(paint(`${attn.done}${g.check}`, PALETTE.success)));
	cells.push(centerCell(paint(attn.active > 999 ? "999+" : String(attn.active), PALETTE.inkMuted)));
	return Array.from({ length: height }, (_, i) => `${cells[i] ?? blankCell}${divider}`);
}

let cachedThreadStats: {
	all: readonly unknown[];
	cwd: string | undefined;
	projectRoot: string;
	attn: ReturnType<typeof countThreadAttention>;
} | undefined;

function getCachedThreadStats(all: ReturnType<WorkspaceHost["getAllThreads"]>, currentCwd: string | undefined) {
	if (cachedThreadStats && cachedThreadStats.all === all && cachedThreadStats.cwd === currentCwd) return cachedThreadStats;
	cachedThreadStats = {
		all,
		cwd: currentCwd,
		projectRoot: resolveCurrentProjectRoot(all, currentCwd),
		attn: countThreadAttention(all, currentCwd),
	};
	return cachedThreadStats;
}

function renderThreadsPane(v: WorkspaceHost, width: number, height: number, startY: number): string[] {
	const s = v.s;
	const g = getGlyphs();
	const all = v.getAllThreads();
	const currentCwd = v.callbacks.getSessionMeta().cwd;
	const { projectRoot: currentProjectRoot, attn } = getCachedThreadStats(all, currentCwd);
	const visible = v.getVisibleThreads();
	const isFocused = v.isThreadsFocused();
	const innerW = Math.max(8, width - 2);
	const bodyH = Math.max(1, height - 2);
	s.lastThreadsViewportHeight = bodyH;

	const rightRich = attn.blocked > 0 ? paint(`!${attn.blocked}`, PALETTE.danger, PALETTE.bold) : attn.working > 0 ? paint(`${attn.working}w`, PALETTE.accent) : undefined;
	const fullHist = attn.resolved > 0 ? `Hist(${attn.resolved})` : "Hist";
	const availTitleW = Math.max(0, innerW - (rightRich ? visibleWidth(rightRich) + 2 : 0) - 7);
	const tabStr = fitTabBar<ThreadFilter>({
		candidates: [
			{ sep: " · ", items: [[`Global(${attn.active})`, "global"], [`Project(${attn.projectActive})`, "project"], [fullHist, "history"]] },
			{ sep: " · ", items: [["Global", "global"], ["Project", "project"], [fullHist, "history"]] },
			{ sep: "·", items: [["Global", "global"], ["Project", "project"], [fullHist, "history"]] },
			{ sep: "·", items: [["Global", "global"], ["Proj", "project"], [fullHist, "history"]] },
			{ sep: "·", items: [["Glb", "global"], ["Prj", "project"], [fullHist, "history"]] },
			{ sep: "·", items: [["Glb", "global"], ["Prj", "project"], ["H", "history"]] },
			{ sep: "·", items: [["G", "global"], ["P", "project"], ["H", "history"]] },
		],
		availWidth: availTitleW, startX: 7, rowY: startY, maxEndX: Math.max(7, 7 + availTitleW),
		activeValue: s.threadFilter, activeColor: isFocused ? PALETTE.focus : PALETTE.ink, v,
		toAction: (filter) => ({ type: "select_thread_filter", filter }),
	});
	const titleRich = `${paint("[1]", isFocused ? PALETTE.focus : PALETTE.inkMuted, isFocused ? PALETTE.bold : "")} ${tabStr}`;

	if (visible.length === 0) {
		const emptyMsg = s.threadFilter === "history" ? " No resolved threads (press x to resolve)" : s.threadFilter === "project" ? " No threads in this project (press n)" : " No active threads";
		return renderBoxPane({ title: "[1] Threads", titleRich, rightRich, width, height, collapsed: height <= 1, focused: isFocused, lines: [paint(emptyMsg, PALETTE.inkMuted)] });
	}

	v.syncThreadCursor(visible);
	s.threadScroll = ensureScrollVisible(s.threadCursor, s.threadScroll, bodyH, visible.length);

	const rows: string[] = [];
	const visibleCount = Math.min(bodyH, visible.length - s.threadScroll);
	for (let i = 0; i < visibleCount; i++) {
		const realIdx = s.threadScroll + i;
		const t = visible[realIdx]!;
		const isSel = realIdx === s.threadCursor;
		const isCollapsed = s.collapsedThreadPaths.has(t.sessionPath);
		const rowY = startY + 1 + i;

		if (t.kind === "project") {
			const isCurProj = Boolean(currentProjectRoot && t.projectRoot === currentProjectRoot);
			const rightTag = t.status === "blocked" ? "!wait" : t.status === "working" ? "run" : isCollapsed ? `+${t.childCount}` : `(${t.childCount})`;
			const rightColor = t.status === "blocked" ? PALETTE.danger : t.status === "working" ? PALETTE.accent : PALETTE.inkMuted;
			rows.push(renderCollapsibleGroupRow({
				label: t.name,
				collapsed: isCollapsed,
				selected: isSel,
				focused: isFocused,
				labelColor: isCurProj ? PALETTE.focus : PALETTE.ink,
				rightPlain: `${rightTag} `,
				rightColor,
				width: innerW,
			}));
			v.hitRegistry.add(1, rowY, innerW, 1, { type: "select_thread", sessionPath: t.sessionPath, activate: false });
			v.hitRegistry.add(1, rowY, 3, 1, { type: "toggle_thread_collapse", sessionPath: t.sessionPath });
			continue;
		}

		const kindGlyph = t.kind === "main" ? "●" : t.kind === "fork" ? g.fork : g.diamond;
		const collapseTag = t.hasChildren && isCollapsed ? `+${t.childCount} ` : "";
		const wtTag = t.worktreeBranch ? ` · ${t.worktreeBranch}` : "";
		const statusRaw = t.resolved ? "hist" : t.status === "blocked" ? "!wait" : t.status === "working" ? "run" : t.status === "error" ? "err" : t.status === "cancelled" ? "stop" : t.status;
		const statusColor = t.resolved ? PALETTE.inkMuted : t.status === "blocked" || t.status === "error" ? PALETTE.danger : t.status === "working" ? PALETTE.accent : t.status === "done" ? PALETTE.success : PALETTE.inkMuted;
		const treePre = t.prefix ? `${t.prefix.replace(/└/g, "╰")} ` : "";
		if (isSel && isFocused) {
			rows.push(paintSelectedRow(fillRow(` ${treePre}${kindGlyph} ${collapseTag}${t.name}${wtTag}`, `${statusRaw} `, innerW)));
		} else {
			const kindPainted = paint(kindGlyph, t.isCurrent ? PALETTE.accent : t.resolved ? PALETTE.inkMuted : t.kind === "fork" ? PALETTE.info : PALETTE.success, t.isCurrent ? PALETTE.bold : "");
			const namePainted = paint(t.name, t.isCurrent ? PALETTE.accent : t.resolved ? PALETTE.inkMuted : PALETTE.ink, t.isCurrent ? PALETTE.bold : "");
			rows.push(fillRow(` ${paint(treePre, PALETTE.border)}${kindPainted} ${collapseTag ? paint(collapseTag, PALETTE.accent) : ""}${namePainted}${wtTag ? paint(wtTag, PALETTE.info) : ""}`, `${paint(statusRaw, statusColor, !t.resolved && t.status === "blocked" ? PALETTE.bold : "")} `, innerW));
		}
		v.hitRegistry.add(1, rowY, innerW, 1, { type: "select_thread", sessionPath: t.sessionPath, activate: false });
		if (t.hasChildren) v.hitRegistry.add(1, rowY, Math.max(3, Math.min(innerW, 1 + visibleWidth(treePre) + 2 + collapseTag.length)), 1, { type: "toggle_thread_collapse", sessionPath: t.sessionPath });
	}

	const hasAbove = s.threadScroll > 0;
	const hasBelow = s.threadScroll + visibleCount < visible.length;
	const scrollArrows = hasAbove && hasBelow ? "↕ " : hasAbove ? "↑ " : hasBelow ? "↓ " : "";
	return renderBoxPane({ title: "[1] Threads", titleRich, rightRich, bottomRight: paint(`${scrollArrows}${s.threadCursor + 1}/${visible.length}`, isFocused ? PALETTE.accent : PALETTE.inkMuted), width, height, collapsed: height <= 1, focused: isFocused, lines: rows });
}

function renderCheckpointsPane(v: WorkspaceHost, width: number, height: number, startY: number, selectedCkpt: Checkpoint | undefined, startX = 0): string[] {
	const s = v.s;
	v.hitRegistry.add(startX, startY, width, height, { type: "focus_pane", pane: "checkpoints" });
	if (height > 2) s.panelRects.push({ id: "checkpoints", x: startX + 1, y: startY + 1, width: Math.max(1, width - 2), height: height - 2 });

	const ckptInnerW = width - 2;
	const threadPreview = v.getFocusedPreviewThread() ? v.getActiveForkPreview() : undefined;
	const isForksTab = !threadPreview && s.ckptFilter === "forks";
	const forks = isForksTab ? (v.callbacks.getForkTree?.() ?? []) : [];
	const filtered = threadPreview ? [...threadPreview.checkpoints] : isForksTab ? [] : v.checkpoints.getFiltered(s.ckptFilter);
	if (isForksTab) s.forkCursor = clampIndex(s.forkCursor, forks.length);
	const effectiveSelCkpt = threadPreview ? filtered.at(-1) : selectedCkpt;
	const activeIdx = isForksTab ? s.forkCursor : Math.max(0, filtered.findIndex((c) => c.id === effectiveSelCkpt?.id));

	const isFocused = s.activeFocus === "checkpoints";
	const previewTag = threadPreview ? paint("preview", PALETTE.accent) : undefined;
	const availCkptTabsW = Math.max(0, width - 2 - (previewTag ? visibleWidth(previewTag) + 2 : 0) - 7);
	const tabStartX = startX + 7;
	const tabStr = fitTabBar<CheckpointFilter>({
		candidates: [
			{ sep: " · ", items: [["Checkpoints", "all"], ["Code", "code"], ["Pin", "pinned"], ["Forks", "forks"]] },
			{ sep: " · ", items: [["All", "all"], ["Code", "code"], ["Pin", "pinned"], ["Forks", "forks"]] },
			{ sep: "·", items: [["Checkpoints", "all"], ["Code", "code"], ["Pin", "pinned"], ["Forks", "forks"]] },
			{ sep: "·", items: [["All", "all"], ["Code", "code"], ["Pin", "pinned"], ["Forks", "forks"]] },
			{ sep: "·", items: [["All", "all"], ["Cd", "code"], ["Pn", "pinned"], ["Fk", "forks"]] },
			{ sep: "·", items: [["A", "all"], ["C", "code"], ["P", "pinned"], ["F", "forks"]] },
		],
		availWidth: availCkptTabsW, startX: tabStartX, rowY: startY, maxEndX: Math.max(tabStartX, tabStartX + availCkptTabsW),
		activeValue: s.ckptFilter, activeColor: isFocused ? PALETTE.focus : PALETTE.ink, v,
		toAction: (filter) => ({ type: "select_ckpt_filter", filter }),
	});
	const titleRich = `${paint("[2]", isFocused ? PALETTE.focus : PALETTE.inkMuted, isFocused ? PALETTE.bold : "")} ${tabStr}`;

	const ckptBody: string[] = [];
	const visibleItems = Math.max(1, height - 2);
	const listLen = isForksTab ? forks.length : filtered.length;
	if (isForksTab) s.forkScroll = ensureScrollVisible(activeIdx, s.forkScroll, visibleItems, listLen);
	else s.ckptScroll = ensureScrollVisible(activeIdx, s.ckptScroll, visibleItems, listLen);

	if (isForksTab) {
		if (forks.length === 0) ckptBody.push(paint(" No forks yet · press n on a checkpoint", PALETTE.inkMuted));
		else {
			for (let i = 0; i < visibleItems; i++) {
				const realIdx = s.forkScroll + i;
				const node = forks[realIdx];
				if (!node) break;
				const isSel = realIdx === s.forkCursor;
				const metaRight = ckptInnerW >= 28 ? `${node.messageCount}m · ${formatRelativeAge(node.modifiedMs)}` : "";
				const forkPrefix = node.prefix.replace(/└/g, "╰");
				if (isSel) {
					const left = ` ${node.isCurrent ? "●" : " "} ${forkPrefix}${node.name}`;
					const row = metaRight ? fillRow(left, `${metaRight} `, ckptInnerW) : fitEllip(left, ckptInnerW);
					ckptBody.push(isFocused ? paintSelectedRow(row) : paintInactiveSelectedRow(row));
				} else {
					const left = ` ${node.isCurrent ? paint("●", PALETTE.success) : " "} ${paint(forkPrefix, PALETTE.border)}${paint(node.name, node.isCurrent ? PALETTE.ink : PALETTE.inkMuted)}`;
					ckptBody.push(metaRight ? fillRow(left, paint(`${metaRight} `, PALETTE.inkMuted), ckptInnerW) : fitEllip(left, ckptInnerW));
				}
				v.hitRegistry.add(startX + 1, startY + 1 + i, ckptInnerW, 1, { type: "select_fork", index: realIdx, activate: false });
			}
			if (forks.length === 1 && ckptBody.length < visibleItems) ckptBody.push(paint(" Press n on a checkpoint to fork", PALETTE.inkMuted));
		}
	} else if (filtered.length === 0) {
		ckptBody.push(paint(" No checkpoints yet", PALETTE.inkMuted));
	} else {
		const g = getGlyphs();
		for (let i = 0; i < visibleItems; i++) {
			const ckpt = filtered[s.ckptScroll + i];
			if (!ckpt) break;
			const isSel = ckpt.id === effectiveSelCkpt?.id;
			const bashMark = ckpt.userBash ? (ckpt.userBash.status === "ok" ? g.check : ckpt.userBash.status === "error" || ckpt.userBash.status === "cancelled" ? g.cross : g.diamond) : undefined;
			const pingMark = ckpt.agentPing ? (ckpt.agentPing.status === "done" ? g.check : ckpt.agentPing.status === "error" || ckpt.agentPing.status === "cancelled" ? g.cross : g.diamond) : undefined;
			const mark = ckpt.streaming ? g.diamond : ckpt.pinned ? g.star : (bashMark ?? pingMark ?? " ");
			const colorMark = ckpt.streaming ? paint(g.diamond, ckpt.userBash || ckpt.agentPing ? PALETTE.info : PALETTE.success)
				: ckpt.pinned ? paint(g.star, PALETTE.accent)
				: ckpt.userBash ? paint(ckpt.userBash.status === "ok" ? g.check : g.cross, ckpt.userBash.status === "ok" ? PALETTE.success : ckpt.userBash.status === "error" ? PALETTE.danger : PALETTE.inkMuted)
				: ckpt.agentPing ? paint(pingMark!, ckpt.agentPing.status === "done" ? PALETTE.success : ckpt.agentPing.status === "error" ? PALETTE.danger : ckpt.agentPing.status === "ping" ? PALETTE.info : PALETTE.inkMuted)
				: " ";
			ckptBody.push(isSel
				? (isFocused ? paintSelectedRow : paintInactiveSelectedRow)(fitEllip(` ${mark}${ckpt.id}  ${ckpt.title}`, ckptInnerW))
				: fitEllip(` ${colorMark}${paint(ckpt.id, ckpt.streaming ? PALETTE.success : PALETTE.inkMuted)}  ${paint(ckpt.title, PALETTE.ink)}`, ckptInnerW));
			v.hitRegistry.add(startX + 1, startY + 1 + i, ckptInnerW, 1, { type: "select_ckpt", id: ckpt.id });
		}
	}

	return renderBoxPane({ title: "[2] Checkpoints", titleRich, rightRich: previewTag, bottomRight: listLen > 0 ? paint(`${activeIdx + 1}/${listLen}`, PALETTE.inkMuted) : undefined, width, height, focused: isFocused, lines: ckptBody });
}

function renderExtensionsPaneBox(v: WorkspaceHost, width: number, height: number, startY: number, counts: ReturnType<ExtensionsManager["getCounts"]>, collapsible: boolean, extItems: readonly FilteredExtensionItem[], startX = 0): string[] {
	const s = v.s;
	const effectiveCollapsed = collapsible && v.isExtensionsEffectivelyCollapsed();
	if (!effectiveCollapsed && height > 2) s.panelRects.push({ id: "extensions", x: startX + 1, y: startY + 1, width: Math.max(1, width - 2), height: height - 2 });
	const res = renderExtensionsPane({
		startX, width, height, startY, counts, collapsible,
		extensionsCollapsed: effectiveCollapsed, extensionsTab: s.extensionsTab,
		isFocused: s.activeFocus === "extensions" && !s.extInspectorFocused, extInspectorFocused: s.extInspectorFocused,
		extItems, extCursor: s.extCursor, extScroll: s.extScroll,
		extFilterMode: s.extFilterMode, extFilterQuery: s.extFilter.value, cursorVisible: s.cursorBlinkVisible,
		scopeMode: v.getSkillScope(), sortMode: v.getSkillSort(), mcpScopeMode: v.getMcpScope(),
		collapsedSkillGroups: s.collapsedSkillGroups, selectedSkillGroup: s.selectedSkillGroup, hitRegions: v.hitRegistry.all(),
	});
	s.extCursor = res.extCursor; s.extScroll = res.extScroll; s.selectedSkillGroup = res.selectedSkillGroup;
	return res.lines;
}

function renderSidebarColumn(v: WorkspaceHost, startX: number, width: number, height: number, meta: SessionMeta, selectedCkpt: Checkpoint | undefined, counts: ReturnType<ExtensionsManager["getCounts"]>, filteredExt: readonly FilteredExtensionItem[] | undefined, includeStatus: boolean): string[] {
	const s = v.s;
	const statusHeight = !includeStatus || v.isThreadsDelegated() ? 0 : !v.hasThreadTree() ? (s.activeFocus === "session" ? Math.min(3, Math.max(1, height - 9)) : 0) : 1;
	const remaining = Math.max(5, height - statusHeight);
	const extHeight = v.isExtensionsEffectivelyCollapsed() ? 1 : Math.max(6, Math.floor(remaining * 0.58));
	const ckptHeight = Math.max(4, remaining - extHeight);
	const yExt = statusHeight + ckptHeight;
	Object.assign(s.layoutMeta, { ckptStartY: statusHeight, ckptEndY: yExt, extStartY: yExt, extEndY: yExt + extHeight });
	return [
		...(statusHeight > 0 ? renderStatusPane(v, width, statusHeight, 0, meta, selectedCkpt, counts) : []),
		...renderCheckpointsPane(v, width, ckptHeight, statusHeight, selectedCkpt, startX),
		...renderExtensionsPaneBox(v, width, extHeight, yExt, counts, true, filteredExt ?? [], startX),
	];
}

const MAX_PREVIEW_CHECKPOINTS = 16;

function renderOutputContentViewport(v: WorkspaceHost, options: {
	startX: number; startY: number; width: number; height: number; meta: SessionMeta; selectedCkpt: Checkpoint | undefined;
	forkPreview?: { node: ForkTreeNode; checkpoints: readonly Checkpoint[]; loading?: boolean; cache?: WorkspaceHost["forkPreviewCache"] };
	precomputedDiffs?: { allFiles: readonly FileDiffRecord[]; ckptFiles: readonly FileDiffRecord[] };
}): string[] {
	const s = v.s;
	const { startX, startY, width, height, meta, selectedCkpt, forkPreview, precomputedDiffs } = options;

	if (s.outputTab === "context") {
		s.transcriptAnchors = []; s.lastOutputViewportHeight = height; s.lastOutputMaxScroll = 0; s.lastOutputTotalLines = height;
		const res = renderContextTreemapViewport({ snapshot: v.getContextSnapshot(selectedCkpt, forkPreview), drillPath: s.contextDrillPath, selectedIndex: s.contextSelectedIdx, showWindowFree: s.contextShowWindowFree, isFocused: s.zenMode || s.activeFocus === "output", startX, startY, width, height, hitRegions: v.hitRegistry.all() });
		s.lastContextItems = res.activeItems; s.contextSelectedIdx = res.clampedIndex;
		if (res.breadcrumbs.length < s.contextDrillPath.length) s.contextDrillPath = s.contextDrillPath.slice(0, res.breadcrumbs.length);
		return res.lines;
	}

	if (s.outputTab === "diff") {
		s.transcriptAnchors = [];
		const res = renderDiffViewport({
			startX, startY, width, height,
			allFiles: precomputedDiffs?.allFiles ?? getAllChangedFiles(v.checkpoints, meta.git, meta.cwd),
			ckptFiles: precomputedDiffs?.ckptFiles ?? getCheckpointDiffFiles(selectedCkpt, meta.cwd, meta.git),
			selectedCkpt,
			state: { diffScope: s.diffScope, diffSubFocus: s.diffSubFocus, diffFileIdx: s.diffFileIdx, diffListScroll: s.diffListScroll, outputScroll: s.outputScroll, diffFilesWidthRatio: s.diffFilesWidthRatio, isOutputFocused: s.activeFocus === "output" },
			hitRegions: v.hitRegistry.all(), panelRects: s.panelRects, theme: v.theme,
		});
		Object.assign(s, { diffFileIdx: res.diffFileIdx, diffListScroll: res.diffListScroll, outputScroll: res.outputScroll, lastOutputMaxScroll: res.lastOutputMaxScroll, lastOutputViewportHeight: res.lastOutputViewportHeight, diffListBounds: res.diffListBounds });
		return res.lines;
	}

	s.diffListBounds = undefined;
	s.lastOutputViewportHeight = height;
	let rawContentLines: readonly TranscriptLine[] = [];
	const mutableLines: TranscriptLine[] = [];
	const fullCheckpoints = forkPreview ? forkPreview.checkpoints : v.checkpoints.getAll();
	const omittedPreviewCount = forkPreview && !forkPreview.loading && (s.outputTab === "transcript" || s.outputTab === "raw") && fullCheckpoints.length > MAX_PREVIEW_CHECKPOINTS
		? fullCheckpoints.length - MAX_PREVIEW_CHECKPOINTS
		: 0;
	const allCheckpoints = omittedPreviewCount > 0 ? fullCheckpoints.slice(-MAX_PREVIEW_CHECKPOINTS) : fullCheckpoints;
	const activeCache = forkPreview ? (forkPreview.cache ?? v.forkPreviewCache) : v.transcriptCache;
	const activeSelId = forkPreview ? selectedCkpt?.id : s.selectedCheckpointId;
	const previewThread = forkPreview ? v.getFocusedPreviewThread() : undefined;

	if (forkPreview) {
		const g = getGlyphs();
		const previewGlyph = previewThread ? (previewThread.kind === "main" ? "●" : previewThread.kind === "fork" ? g.fork : g.diamond) : g.fork;
		mutableLines.push(
			{ line: `  ${paint(`${previewGlyph} ${previewThread ? "Thread Preview" : "Fork Preview"}`, PALETTE.inkMuted)}  ${paint("·", PALETTE.border)}  ${paint(forkPreview.node.name, PALETTE.ink, PALETTE.bold)} ${paint(`(${forkPreview.node.messageCount}m)`, PALETTE.inkMuted)}` },
			{ line: `  ${paint("─".repeat(Math.max(4, width - 4)), PALETTE.border)}` },
		);
		if (omittedPreviewCount > 0) {
			mutableLines.push({ line: `  ${paint(`… ${omittedPreviewCount} earlier checkpoints (press Enter to open full thread)`, PALETTE.inkMuted, PALETTE.italic)}` });
		}
	}

	if (forkPreview?.loading) {
		s.transcriptAnchors = [];
		const previewSummary = forkPreview.node.firstMessage.replace(/\s+/g, " ").trim();
		if (previewSummary) mutableLines.push({ line: "" }, { line: `  ${paint(truncateToWidth(previewSummary, Math.max(10, width - 4), "…"), PALETTE.ink)}` });
		mutableLines.push({ line: "" }, { line: paint("  Loading preview…", PALETTE.inkMuted, PALETTE.italic) });
		rawContentLines = mutableLines;
	} else if (allCheckpoints.length === 0 && forkPreview) {
		s.transcriptAnchors = [];
		mutableLines.push({ line: "" }, { line: paint(previewThread ? "  No messages recorded in this thread yet." : "  No messages recorded in this fork yet.", PALETTE.inkMuted) });
		rawContentLines = mutableLines;
	} else if (allCheckpoints.length === 0) {
		s.transcriptAnchors = [];
		const alerts: Array<{ severity: "error" | "warning"; text: string }> = [];
		if (s.toastMessage && Date.now() < s.toastUntil && s.toastLevel === "error") {
			alerts.push({ severity: "error", text: s.toastMessage });
		}
		if (v.hasThreadTree()) {
			for (const t of v.getAllThreads()) {
				if (t.resolved || t.kind === "project") continue;
				if (t.status === "error") alerts.push({ severity: "error", text: `Thread "${t.name}" errored` });
				else if (t.status === "blocked") alerts.push({ severity: "warning", text: `Thread "${t.name}" awaiting input` });
			}
		}
		for (const w of v.taskboardHub.getActiveQuotaWarnings()) {
			alerts.push({ severity: w.severity === "critical" ? "error" : "warning", text: w.message });
		}
		const pendingExt = v.extensions.getPendingChangeCount();
		if (pendingExt > 0) {
			alerts.push({ severity: "warning", text: `${pendingExt} extension ${pendingExt === 1 ? "change" : "changes"} pending /reload` });
		}
		if (alerts.length > 0) {
			mutableLines.push({ line: "" });
			for (const alert of alerts) {
				const color = alert.severity === "error" ? PALETTE.danger : PALETTE.accent;
				mutableLines.push({ line: `  ${paint("!", color, PALETTE.bold)} ${paint(truncateToWidth(alert.text, Math.max(10, width - 5), "…"), color)}` });
			}
		}
		rawContentLines = mutableLines;
	} else if (s.outputTab === "transcript") {
		if (mutableLines.length === 0) {
			const view = activeCache.getFullTranscriptView(allCheckpoints, activeSelId, width, v.markdown, v.theme);
			rawContentLines = view.lines;
			s.transcriptAnchors = view.anchors;
		} else {
			s.transcriptAnchors = activeCache.buildFullTranscriptLines(allCheckpoints, activeSelId, width, v.markdown, mutableLines, v.theme);
			rawContentLines = mutableLines;
		}
	} else if (s.outputTab === "raw") {
		if (mutableLines.length === 0) {
			const view = activeCache.getRawTranscriptView(allCheckpoints, activeSelId, width, v.markdown, v.theme);
			rawContentLines = view.lines;
			s.transcriptAnchors = view.anchors;
		} else {
			s.transcriptAnchors = activeCache.buildRawTranscriptLines(allCheckpoints, activeSelId, width, v.markdown, mutableLines, v.theme);
			rawContentLines = mutableLines;
		}
	} else if (selectedCkpt && s.outputTab === "tools") {
		s.transcriptAnchors = [];
		buildToolsLines(selectedCkpt, width, mutableLines, v.theme);
		rawContentLines = mutableLines;
	} else if (selectedCkpt) {
		s.transcriptAnchors = [];
		buildThinkingLines(selectedCkpt, width, mutableLines);
		rawContentLines = mutableLines;
	}

	const isTranscript = v.isTranscriptView();
	const hasCursor = v.hasOutputLineCursor();
	s.lastTranscriptLines = s.outputTab === "transcript" ? rawContentLines : [];
	s.lastPreviewCheckpoints = forkPreview?.checkpoints;
	s.lastOutputTotalLines = allCheckpoints.length > 0 ? rawContentLines.length : 0;
	const maxLineIdx = Math.max(0, rawContentLines.length - 1);
	const maxScroll = Math.max(0, rawContentLines.length - height);
	s.lastOutputMaxScroll = maxScroll;

	if (isTranscript && s.pendingJumpToCheckpointId) {
		const anchor = s.transcriptAnchors.find((a) => a.checkpointId === s.pendingJumpToCheckpointId);
		if (anchor) { s.outputScroll = Math.max(0, Math.min(maxScroll, anchor.startLine)); s.transcriptCursor = Math.max(0, Math.min(maxLineIdx, anchor.startLine)); }
		s.pendingJumpToCheckpointId = undefined;
	} else if ((isTranscript && s.followLive) || (s.outputTab === "thinking" && s.followLive && selectedCkpt?.streaming)) {
		s.outputScroll = maxScroll;
		s.transcriptCursor = maxLineIdx;
	} else {
		s.outputScroll = Math.max(0, Math.min(maxScroll, s.outputScroll));
		if (hasCursor) s.transcriptCursor = Math.max(0, Math.min(maxLineIdx, s.transcriptCursor));
	}

	const cursorFocused = s.zenMode || s.activeFocus === "output";
	const out: string[] = [];
	for (let r = 0; r < height; r++) {
		const lineIdx = s.outputScroll + r;
		const entry = rawContentLines[lineIdx];
		const isCursorLine = hasCursor && allCheckpoints.length > 0 && entry !== undefined && lineIdx === s.transcriptCursor;
		out.push(isCursorLine ? applyOutputCursorHighlight(v, entry.line, width, cursorFocused) : padRight(entry?.line ?? "", width));
		if (entry?.toolIndex !== undefined && entry.toolToggleRow !== false) {
			const ownerId = entry.checkpointId ?? selectedCkpt?.id;
			if (ownerId) v.hitRegistry.add(startX, startY + r, width, 1, { type: "toggle_tool", checkpointId: ownerId, toolIndex: entry.toolIndex, lineIndex: lineIdx });
		} else if (hasCursor && allCheckpoints.length > 0 && entry !== undefined) {
			v.hitRegistry.add(startX, startY + r, width, 1, { type: "select_transcript_line", lineIndex: lineIdx });
		}
	}
	return out;
}

function renderRightRail(v: WorkspaceHost, startX: number, startY: number, width: number, height: number, meta: SessionMeta, selectedCkpt: Checkpoint | undefined, forceOutput = false, filteredExt?: readonly FilteredExtensionItem[]): string[] {
	const s = v.s;
	if (!forceOutput && s.activeFocus === "extensions" && !v.isExtensionsEffectivelyCollapsed()) {
		v.hitRegistry.add(startX, startY, width, height, { type: "focus_ext_inspector" });
		if (height > 2) s.panelRects.push({ id: "ext-inspector", x: startX + 1, y: startY + 1, width: Math.max(1, width - 2), height: height - 2 });
		const res = renderExtensionInspector({
			startX, startY, width, height, extensions: v.extensions, extensionsTab: s.extensionsTab,
			filteredItems: filteredExt ?? v.getFilteredExtensions(), extCursor: s.extCursor, extInspectorFocused: s.extInspectorFocused,
			extInspectorScroll: s.extInspectorScroll, lastExtInspectorSkillKey: s.lastExtInspectorSkillKey, mcpToolCursor: s.mcpToolCursor,
			activeScope: v.getSkillScope(), mcpScope: v.getMcpScope(), sortMode: v.getSkillSort(),
			selectedSkillGroup: s.selectedSkillGroup, collapsedSkillGroups: s.collapsedSkillGroups,
			markdown: v.markdown, skillContentCache: s.skillContentCache, hitRegions: v.hitRegistry.all(),
		});
		Object.assign(s, { extInspectorScroll: res.extInspectorScroll, lastExtInspectorMaxScroll: res.lastExtInspectorMaxScroll, lastExtInspectorViewportHeight: res.lastExtInspectorViewportHeight, lastExtInspectorSkillKey: res.lastExtInspectorSkillKey, mcpToolCursor: res.mcpToolCursor });
		return res.lines;
	}

	v.hitRegistry.add(startX, startY, width, height, { type: "focus_pane", pane: "output" });
	if (height > 2) s.panelRects.push({ id: "output", x: startX + 1, y: startY + 1, width: Math.max(1, width - 2), height: height - 2 });

	const innerW = width - 2;
	const isFocused = s.activeFocus === "output";
	const forkPreview = v.getActiveForkPreview();
	const effectiveCkpt = forkPreview ? forkPreview.checkpoints.at(-1) : selectedCkpt;
	const isDiffTab = s.outputTab === "diff";
	const allDiffFiles = isDiffTab ? getAllChangedFiles(v.checkpoints, meta.git, meta.cwd) : undefined;
	const ckptDiffFiles = isDiffTab ? getCheckpointDiffFiles(effectiveCkpt, meta.cwd, meta.git) : undefined;
	const diffCount = isDiffTab ? (s.diffScope === "checkpoint" && effectiveCkpt ? ckptDiffFiles!.length : allDiffFiles!.length) : getActiveDiffCount(s.diffScope, v.checkpoints, effectiveCkpt, meta.git, meta.cwd);

	const availOutTabsW = Math.max(0, innerW - 7);
	const tabStartX = startX + 7;
	const tabStr = fitTabBar<OutputTab>({
		candidates: buildOutputTabCandidates(diffCount, effectiveCkpt?.tools.length ?? 0),
		availWidth: availOutTabsW, startX: tabStartX, rowY: startY, maxEndX: Math.max(tabStartX, tabStartX + availOutTabsW),
		activeValue: s.outputTab, activeColor: isFocused ? PALETTE.focus : PALETTE.ink, v,
		toAction: (tab) => ({ type: "select_output_tab", tab }),
	});
	const titleRich = `${paint("[4]", isFocused ? PALETTE.focus : PALETTE.inkMuted, isFocused ? PALETTE.bold : "")} ${tabStr}`;

	const bodyLines = renderOutputContentViewport(v, {
		startX: startX + 1, startY: startY + 1, width: innerW, height: Math.max(1, height - 2), meta, selectedCkpt: effectiveCkpt, forkPreview,
		precomputedDiffs: isDiffTab ? { allFiles: allDiffFiles!, ckptFiles: ckptDiffFiles! } : undefined,
	});

	const isWideDiff = isDiffTab && innerW >= 54;
	const diffBottomTag = isDiffTab && !isWideDiff && diffCount > 0 ? `${s.diffFileIdx + 1}/${diffCount}` : undefined;
	const contextBottomTag = s.outputTab === "context" && s.lastContextItems.length > 0 ? `${s.contextSelectedIdx + 1}/${s.lastContextItems.length}` : undefined;
	const previewThread = forkPreview ? v.getFocusedPreviewThread() : undefined;
	const previewGlyph = previewThread ? (previewThread.kind === "main" ? "●" : previewThread.kind === "fork" ? getGlyphs().fork : getGlyphs().diamond) : getGlyphs().fork;
	const ckptLabel = forkPreview ? `${previewGlyph} ${forkPreview.node.name}` : (s.selectedCheckpointId ?? selectedCkpt?.id ?? "");
	const cursorBottomTag = v.hasOutputLineCursor() && s.lastOutputTotalLines > 0 ? `L${s.transcriptCursor + 1}/${s.lastOutputTotalLines}` : undefined;
	const baseMeta = [ckptLabel, cursorBottomTag].filter(Boolean).join(" · ");
	const pctSuffix = s.lastOutputMaxScroll > 0 ? ` · ${Math.round((s.outputScroll / s.lastOutputMaxScroll) * 100)}%` : "";
	const bottomMeta = isWideDiff ? undefined
		: contextBottomTag ? contextBottomTag
		: !s.followLive && v.checkpoints.getLatest()?.streaming ? "paused · G live"
		: diffBottomTag ? `${diffBottomTag}${pctSuffix}`
		: s.lastOutputMaxScroll > 0 ? `${baseMeta}${pctSuffix}` : baseMeta || undefined;

	return renderBoxPane({ title: "[4] Output", titleRich, bottomRight: bottomMeta ? paint(bottomMeta, isFocused ? PALETTE.accent : PALETTE.inkMuted) : undefined, width, height, focused: isFocused, lines: bodyLines });
}

function renderZenWorkspace(v: WorkspaceHost, width: number, height: number, meta: SessionMeta, selectedCkpt: Checkpoint | undefined): string[] {
	const s = v.s;
	const ckptTag = selectedCkpt ? `${paint(selectedCkpt.id, PALETTE.accent, PALETTE.bold)}${paint(`/${v.checkpoints.getAll().length}`, PALETTE.inkMuted)}` : paint("0 ckpts", PALETTE.inkMuted);
	const isDiffTab = s.outputTab === "diff";
	const allDiffFiles = isDiffTab ? getAllChangedFiles(v.checkpoints, meta.git, meta.cwd) : undefined;
	const ckptDiffFiles = isDiffTab ? getCheckpointDiffFiles(selectedCkpt, meta.cwd, meta.git) : undefined;
	const diffCount = isDiffTab ? (s.diffScope === "checkpoint" && selectedCkpt ? ckptDiffFiles!.length : allDiffFiles!.length) : getActiveDiffCount(s.diffScope, v.checkpoints, selectedCkpt, meta.git, meta.cwd);

	const g = getGlyphs();
	const headerPrefix = s.subagentMode
		? ` ${paint(g.diamond, meta.awaitingUserAnswer ? PALETTE.danger : meta.streaming ? PALETTE.accent : PALETTE.info, PALETTE.bold)} ${paint(truncateToWidth(s.subagentLabel || v.getCurrentThreadNode()?.name || "subagent", Math.max(8, Math.min(22, Math.floor(width * 0.26))), "…"), PALETTE.info, PALETTE.bold)}  `
		: ` ${paint("π", PALETTE.accent, PALETTE.bold)}  `;
	const headerRight = `${ckptTag} `;
	const prefixW = visibleWidth(headerPrefix);
	const maxLeftW = Math.max(0, width - visibleWidth(headerRight) - 1);
	const tabStr = fitTabBar<OutputTab>({
		candidates: buildOutputTabCandidates(diffCount), availWidth: Math.max(0, maxLeftW - prefixW), startX: prefixW, rowY: 0, maxEndX: maxLeftW,
		activeValue: s.outputTab, activeColor: PALETTE.accent, v, toAction: (tab) => ({ type: "select_output_tab", tab }),
	});
	const bodyHeight = Math.max(1, height - 2);
	v.hitRegistry.add(0, 2, width, bodyHeight, { type: "focus_pane", pane: "output" });
	s.panelRects.push({ id: "output", x: 0, y: 2, width, height: bodyHeight });
	const bodyLines = renderOutputContentViewport(v, { startX: 0, startY: 2, width, height: bodyHeight, meta, selectedCkpt, precomputedDiffs: isDiffTab ? { allFiles: allDiffFiles!, ckptFiles: ckptDiffFiles! } : undefined });
	return [fillRow(`${headerPrefix}${tabStr}`, headerRight, width), paint("─".repeat(width), PALETTE.border), ...bodyLines];
}

function renderNarrowWorkspace(v: WorkspaceHost, width: number, height: number, meta: SessionMeta, selectedCkpt: Checkpoint | undefined, counts: ReturnType<ExtensionsManager["getCounts"]>): string[] {
	const s = v.s;
	const delegated = v.isThreadsDelegated();
	const rawPane: PaneId = s.activeFocus === "prompt" ? s.lastWorkspacePane : s.activeFocus;
	const activePane: PaneId = delegated && rawPane === "session" ? "output" : rawPane;
	const sesFull = v.hasThreadTree() ? "[1]Thr" : "[1]Ses";
	const outFull = selectedCkpt ? `[4]${selectedCkpt.id}` : "[4]Out";
	const mk = (sep: string, sLbl: string, cLbl: string, eLbl: string, oLbl: string): TabCandidate<PaneId> => ({
		sep, items: [...(delegated ? [] : [[sLbl, "session"] as [string, PaneId]]), [cLbl, "checkpoints"], [eLbl, "extensions"], [oLbl, "output"]],
	});
	const tabStr = fitTabBar<PaneId>({
		candidates: [
			mk(" · ", sesFull, `[2]Ckpt(${v.checkpoints.getAll().length})`, `[3]Ext(${counts.enabledSkills})`, outFull),
			mk("·", sesFull, `[2]Ckpt(${v.checkpoints.getAll().length})`, `[3]Ext(${counts.enabledSkills})`, outFull),
			mk("·", sesFull, "[2]Ckpt", "[3]Ext", outFull),
			mk("·", v.hasThreadTree() ? "[1]T" : "[1]S", "[2]C", "[3]E", "[4]O"),
		],
		availWidth: Math.max(0, width - 2), startX: 1, rowY: 0, maxEndX: width,
		activeValue: activePane, activeColor: PALETTE.accent, v, toAction: (pane) => ({ type: "focus_pane", pane }),
	});
	const paneHeight = Math.max(4, height - 1);
	const paneLines = activePane === "session" ? renderStatusPane(v, width, paneHeight, 1, meta, selectedCkpt, counts)
		: activePane === "checkpoints" ? renderCheckpointsPane(v, width, paneHeight, 1, selectedCkpt)
		: activePane === "extensions"
			? (s.extInspectorFocused ? renderRightRail(v, 0, 1, width, paneHeight, meta, selectedCkpt, false, v.getFilteredExtensions()) : renderExtensionsPaneBox(v, width, paneHeight, 1, counts, false, v.getFilteredExtensions()))
			: renderRightRail(v, 0, 1, width, paneHeight, meta, selectedCkpt, true);
	return [fillRow(` ${tabStr}`, "", width), ...paneLines.slice(0, paneHeight)];
}

function buildNavInstructions(v: WorkspaceHost, width: number, rowY: number, activeCheckpointId?: string, quotaBar?: string, getQuotaBarCompact?: () => string): { left: string; right: string } {
	const s = v.s;
	const k = (cap: string, label: string, accent = false) => `${paint(`[${cap}]`, accent ? PALETTE.focus : PALETTE.ink)} ${paint(label, PALETTE.inkMuted)}`;
	const ckptRef = activeCheckpointId ? `@${activeCheckpointId}` : "@c01";

	let specs: Array<[string, string]>;
	if (s.activeFocus === "prompt") {
		specs = [["/", "cmd"], ["@", ckptRef], isWindowsTerminal() ? ["Ctrl+J", "newline"] : ["Alt+Enter", "queue"]];
	} else if (s.activeFocus === "extensions") {
		specs = s.extensionsTab === "skills"
			? s.extInspectorFocused ? [["Space", "cycle"], ["t", "scope"]]
				: s.selectedSkillGroup !== undefined && v.getSkillSort() === "group" ? [["Space", "fold"], ["C", "fold all"], ["s", "sort"]]
				: [["Space", "cycle"], ["/", "filter"], ["t", "scope"], ["s", "sort"], ["+", "manage"]]
			: s.extensionsTab === "mcp"
				? s.extInspectorFocused ? [["Space", "toggle"], ["e", "mode"], ["t", "scope"]]
					: [["Space", "toggle"], ["/", "filter"], ["t", "scope"]]
				: [["Space", "toggle"], ["/", "filter"]];
	} else if (s.activeFocus === "session" && v.hasThreadTree()) {
		specs = s.threadFilter === "history"
			? [["u", "reopen"], ["H", s.lastActiveThreadFilter === "project" ? "project" : "global"]]
			: [["n/N", "new/wt"], ["Space", "fold"], ["x", "resolve"]];
	} else if (s.activeFocus === "checkpoints") {
		specs = s.ckptFilter === "forks"
			? [["n/N", "fork"], ["r", "rename"]]
			: [["i", "prompt"], ["n/N", "fork/wt"], ["m", "pin"]];
	} else if (s.activeFocus === "output" && s.outputTab === "context") {
		specs = [["f", s.contextShowWindowFree ? "used" : "window"]];
	} else if (s.activeFocus === "output" && s.outputTab === "diff") {
		specs = [["s", "scope"]];
	} else if (s.zenMode) {
		specs = [["i", s.subagentMode ? "steer" : "prompt"], ...(s.outputTab === "transcript" ? [["Space", "tool"] as [string, string]] : []), s.subagentMode ? ["1", "threads"] : ["/", "cmd"]];
	} else {
		specs = [["i", "prompt"], ...(s.activeFocus === "output" && s.outputTab === "transcript" ? [["Space", "tool"] as [string, string]] : []), ["/", "cmd"]];
	}

	const items = specs.map(([cap, lbl], idx) => k(cap, lbl, idx === 0));
	const sep = paint(" · ", PALETTE.border);
	const sepW = visibleWidth(sep);
	const fitItems = (budget: number): string => {
		let acc = "", accW = 0;
		for (let i = 0; i < items.length; i++) {
			const needed = visibleWidth(items[i]!) + (i === 0 ? 0 : sepW);
			if (accW + needed > budget) break;
			acc = i === 0 ? items[i]! : `${acc}${sep}${items[i]!}`;
			accW += needed;
		}
		return acc;
	};

	const rightBtns: Array<{ text: string; action: HitRegion["action"] }> = [
		{ text: paint(s.zenMode ? (s.subagentMode ? "[z] Full" : "[z] Sidebar") : "[z] Zen", PALETTE.accent, PALETTE.bold), action: { type: "toggle_zen" } },
		...(width >= 64 ? [{ text: k("Ctrl+J", "jump"), action: { type: "open_quickjump" as const } }] : []),
		{ text: k("?", "help"), action: { type: "open_help" } },
	];
	const minCoreLeftW = visibleWidth(fitItems(Math.min(width, width < 76 ? 18 : 28)));
	const btwBadge = v.taskboardHub.getBtwBackgroundBadge(s.streamSpinnerFrame);
	const showBtwBadge = Boolean(btwBadge) && minCoreLeftW + visibleWidth(btwBadge) + sepW + visibleWidth(rightBtns.map((b) => b.text).join(sep)) + 4 <= width;
	if (showBtwBadge) rightBtns.unshift({ text: btwBadge, action: { type: "open_btw" } });

	const navRightCoreW = visibleWidth(rightBtns.map((b) => b.text).join(sep));
	const fitsQuota = (bar: string) => Boolean(bar) && minCoreLeftW + navRightCoreW + visibleWidth(bar) + sepW + 4 <= width;
	const fullQuotaBar = quotaBar?.trim() ?? "";
	const cleanQuotaBar = fitsQuota(fullQuotaBar) ? fullQuotaBar : (() => { const c = getQuotaBarCompact?.().trim() ?? ""; return fitsQuota(c) ? c : ""; })();
	if (cleanQuotaBar) rightBtns.push({ text: cleanQuotaBar, action: { type: "open_quota" } });

	const right = rightBtns.map((b) => b.text).join(sep);
	const leftBudget = Math.max(0, width - visibleWidth(right) - 4);
	const baseLeft = fitItems(leftBudget);
	const extrasBudget = Math.max(0, leftBudget - visibleWidth(baseLeft) - sepW);
	const statusExtras = extrasBudget >= 10
		? v.taskboardHub.getStatusBarExtras(extrasBudget, { includeQuota: !cleanQuotaBar, includeBtw: !showBtwBadge, spinnerFrame: s.streamSpinnerFrame })
		: "";
	const left = statusExtras ? (baseLeft ? `${baseLeft}${sep}${statusExtras}` : statusExtras) : baseLeft;

	let cursorX = Math.max(0, width - 1 - visibleWidth(right));
	for (const btn of rightBtns) {
		const w = visibleWidth(btn.text);
		v.hitRegistry.add(cursorX, rowY, w, 1, btn.action);
		cursorX += w + sepW;
	}
	return { left, right };
}

function renderStatusStrip(v: WorkspaceHost, safeWidth: number, statusY: number, meta: SessionMeta, dockedAboveOverlay: boolean): string {
	const s = v.s;
	const pendingExt = v.extensions.getPendingChangeCount();
	const pendingTag = pendingExt > 0 ? ` (${pendingExt} pending)` : "";
	const branchPart = meta.git.branch ? ` (${meta.git.branch})` : "";
	const cwdShort = meta.cwdLabel.split("/").filter(Boolean).at(-1) ?? meta.cwdLabel;
	const toastText = s.toastMessage && Date.now() < s.toastUntil ? paint(s.toastMessage, s.toastLevel === "error" ? PALETTE.danger : PALETTE.accent, PALETTE.bold) : "";
	const askHeaders = meta.askUserHeaders?.length ? ` (${meta.askUserHeaders.join(" · ")})` : "";
	const threadAttn = v.hasThreadTree() ? countThreadAttention(v.getAllThreads()) : undefined;
	const blockedTag = threadAttn && threadAttn.blocked > 0 ? paint(`!${threadAttn.blocked} blocked${threadAttn.firstBlockedName ? ` (${threadAttn.firstBlockedName})` : ""} · ga`, PALETTE.danger, PALETTE.bold) : "";
	const attnTag = threadAttn
		? blockedTag ? ` ${blockedTag}`
		: threadAttn.working > 1 || (threadAttn.working > 0 && !meta.streaming) ? ` ${paint(`● ${threadAttn.working} working · ^T`, PALETTE.accent)}`
		: threadAttn.done > 0 ? ` ${paint(`${threadAttn.done} done · ga`, PALETTE.success)}` : "" : "";
	const urgentAlert = meta.awaitingUserAnswer ? paint(`● Awaiting answer${askHeaders}`, PALETTE.danger, PALETTE.bold) : blockedTag;
	const liveDot = meta.awaitingUserAnswer ? ` ${paint(`● Awaiting answer${askHeaders}`, PALETTE.danger, PALETTE.bold)}` : attnTag;
	const dockedHeaders = meta.askUserHeaders?.length ? ` · ${meta.askUserHeaders.join(" · ")}` : "";
	const subStatusDot = meta.awaitingUserAnswer ? paint(`● Awaiting answer${askHeaders}`, PALETTE.danger, PALETTE.bold) : meta.streaming ? paint("● Working", PALETTE.accent, PALETTE.bold) : paint(`${getGlyphs().check} Idle`, PALETTE.success);

	const leftMeta = dockedAboveOverlay && meta.awaitingUserAnswer
		? `${paint("● Awaiting answer", PALETTE.danger, PALETTE.bold)}${dockedHeaders ? paint(dockedHeaders, PALETTE.ink) : ""}${toastText ? ` · ${toastText}` : ""}`
		: s.subagentMode && s.zenMode && !dockedAboveOverlay
			? (toastText ? `${toastText} · ${subStatusDot}` : `${subStatusDot} ${paint(`· ${cwdShort}${branchPart}`, PALETTE.inkMuted)}`)
			: toastText || (urgentAlert ? `${urgentAlert} ${paint(`· ${cwdShort}${branchPart}`, PALETTE.inkMuted)}` : `${paint(`${safeWidth < 96 ? cwdShort : meta.cwdLabel}${branchPart}${pendingTag}`, PALETTE.inkMuted)}${liveDot}`);

	const dotSep = paint(" · ", PALETTE.border);
	const cacheSummary = meta.cacheSummary ?? v.checkpoints.getCacheSummary();
	let cacheBadge = "";
	if (!dockedAboveOverlay && cacheSummary) {
		if (cacheSummary.lastTurnMissed) cacheBadge = paint(`!cache miss ${Math.round(cacheSummary.lastHitRate * 100)}%`, PALETTE.danger, PALETTE.bold);
		else if (cacheSummary.pendingPrefixBustReason && cacheSummary.isWarm) cacheBadge = paint("~cache bust", PALETTE.accent, PALETTE.bold);
		else if (cacheSummary.turnCount > 0 && (cacheSummary.totalCacheRead > 0 || cacheSummary.totalCacheWrite > 0)) {
			const pct = Math.round(cacheSummary.hitRate * 100);
			cacheBadge = paint(`${pct}% cache`, pct >= 75 ? PALETTE.success : pct >= 40 ? PALETTE.accent : PALETTE.danger);
		}
	}
	const ctxBar = renderContextFillBar(parseContextPercentFromMeta(meta), safeWidth < 76 ? 6 : 8, true);
	const ctxLabelled = `${paint("ctx", PALETTE.inkMuted)} ${ctxBar}`;
	const cacheBeforeCtx = cacheBadge ? `${cacheBadge}${dotSep}` : "";
	const rightMeta = dockedAboveOverlay
		? `${paint("scroll above", PALETTE.inkMuted)}${dotSep}${paint("Ctrl+]", PALETTE.ink, PALETTE.bold)} ${paint("collapse", PALETTE.inkMuted)}${dotSep}${paint("Esc", PALETTE.ink, PALETTE.bold)} ${paint("cancel", PALETTE.inkMuted)}`
		: safeWidth < 56 ? `${cacheBadge ? `${cacheBadge} ` : ""}${ctxBar}`
		: safeWidth < 76 ? `${cacheBeforeCtx}${ctxBar}`
		: safeWidth < 96 ? `${paint(meta.modelLabel, PALETTE.ink)}${dotSep}${cacheBeforeCtx}${ctxLabelled}`
		: `${paint(`${meta.modelLabel} (${meta.thinkingLevel})`, PALETTE.ink)}${dotSep}${paint(meta.costLabel, PALETTE.ink)}${dotSep}${cacheBeforeCtx}${ctxLabelled}`;

	if (!dockedAboveOverlay && visibleWidth(rightMeta) + 1 <= safeWidth) {
		const barW = visibleWidth(safeWidth >= 76 ? ctxLabelled : ctxBar);
		const barX = safeWidth - 1 - barW;
		if (barX >= 0) v.hitRegistry.add(barX, statusY, barW, 1, { type: "select_output_tab", tab: "context" });
		if (cacheBadge) {
			const badgeW = visibleWidth(cacheBadge);
			const badgeX = barX - (safeWidth < 56 ? 1 : visibleWidth(dotSep)) - badgeW;
			if (badgeX >= 0) v.hitRegistry.add(badgeX, statusY, badgeW, 1, { type: "select_output_tab", tab: "context" });
		}
	}
	return fillRow(` ${leftMeta}`, `${rightMeta} `, safeWidth);
}

export function renderWorkspace(v: WorkspaceHost, width: number): string[] {
	const s = v.s;
	const safeWidth = Math.max(36, width);
	const termHeight = Math.max(12, v.tui.terminal.rows || 36);
	v.hitRegistry.clear();
	s.panelRects = [];

	const meta = v.callbacks.getSessionMeta();
	const rawDockHeight = Math.max(0, Math.floor(v.callbacks.getBottomOverlayHeight?.() ?? 0));
	const dockedAboveOverlay = rawDockHeight > 0 && termHeight - rawDockHeight >= 7;
	s.dockedOverlayHeight = dockedAboveOverlay ? rawDockHeight : 0;
	const activeSubmenu = dockedAboveOverlay ? undefined : v.callbacks.getActiveSubmenu?.();

	v.syncStreamAnimation(Boolean((meta.streaming && !meta.awaitingUserAnswer) || v.taskboardHub.isBtwStreaming()));

	if (!dockedAboveOverlay && !activeSubmenu && !v.isPresetsModalOpen() && !v.taskboardHub.isAnyModalOpen() && v.taskboardHub.isDiffReviewActive()) {
		s.activeSubmenuModal = undefined;
		if (s.wasSubmenuOpen) { s.wasSubmenuOpen = false; v.callbacks.onSubmenuClosed?.(); }
		v.syncCursorBlink(Boolean(v.taskboardHub.diffReview.getState().composer?.active));
		const out = v.taskboardHub.renderFullScreenDiffReview(v.getActiveDiffFilesForReview(), safeWidth, termHeight);
		s.lastRenderedScreen = out.slice();
		return out;
	}

	const selectedCkpt = v.syncSelectedCheckpoint();
	const counts = v.extensions.getCounts();
	const latestCkpt = v.checkpoints.getLatest();
	const livePhase = latestCkpt?.streaming ? latestCkpt.livePhase : meta.bashRunning ? "bash" : undefined;

	const narrow = safeWidth < 76;
	const showStatusStrip = dockedAboveOverlay || termHeight >= 18;
	const availableHeight = dockedAboveOverlay ? termHeight - rawDockHeight : termHeight;
	const maxPromptInnerLines = Math.max(1, Math.min(8, Math.floor((availableHeight - (showStatusStrip ? 1 : 0) - (dockedAboveOverlay ? 0 : 1)) * 0.35)));
	const hasLeftThreadsColumn = !s.zenMode && !narrow && v.isThreadsOwnedHere();
	const threadsExpanded = hasLeftThreadsColumn && v.isThreadsFocused();
	const leftThreadsWidth = hasLeftThreadsColumn
		? (threadsExpanded ? Math.max(18, Math.min(Math.max(18, Math.floor(safeWidth * 0.38)), Math.round(safeWidth * s.threadsWidthRatio))) : 6)
		: 0;
	const promptStartX = hasLeftThreadsColumn ? leftThreadsWidth + 1 : 0;
	const promptWidth = Math.max(24, safeWidth - promptStartX);
	const promptHeight = dockedAboveOverlay ? 0 : v.prompt.measureBoxHeight(promptWidth, maxPromptInnerLines, s.zenMode);
	const mainHeight = Math.max(5, availableHeight - promptHeight - (showStatusStrip ? 1 : 0) - (dockedAboveOverlay ? 0 : 1));
	const fullLeftHeight = mainHeight + promptHeight;

	const canUseBodyCache = !activeSubmenu
		&& !v.isPresetsModalOpen()
		&& !v.taskboardHub.isAnyModalOpen()
		&& !s.forkModalOpen
		&& !s.threadPickerOpen
		&& !s.quickJumpOpen
		&& !s.helpOpen;
	const preBodyKey = canUseBodyCache
		? `${buildWorkspaceBodyCacheKey(v, safeWidth, mainHeight, narrow, meta, counts, selectedCkpt, latestCkpt, dockedAboveOverlay)}|${promptStartX}|${promptHeight}`
		: "";

	let workspaceLines: string[];
	if (canUseBodyCache && s.bodyCache && s.bodyCache.key === preBodyKey
		&& s.bodyCache.selectedAssistantText === selectedCkpt?.assistantText
		&& s.bodyCache.selectedThinkingText === selectedCkpt?.thinkingText
		&& s.bodyCache.latestAssistantText === latestCkpt?.assistantText
		&& s.bodyCache.latestThinkingText === latestCkpt?.thinkingText) {
		const bc = s.bodyCache;
		workspaceLines = bc.lines;
		for (let i = 0; i < bc.hitRegions.length; i++) v.hitRegistry.push(bc.hitRegions[i]!);
		s.panelRects = bc.panelRects.slice();
		s.layoutMeta = { ...bc.layoutMeta, height: termHeight };
		s.lastOutputTotalLines = bc.lastOutputTotalLines;
		s.lastOutputMaxScroll = bc.lastOutputMaxScroll;
		s.lastOutputViewportHeight = bc.lastOutputViewportHeight;
		s.transcriptAnchors = bc.transcriptAnchors;
		s.lastTranscriptLines = bc.lastTranscriptLines;
		s.diffListBounds = bc.diffListBounds;
		s.lastContextItems = bc.lastContextItems;
		s.lastPreviewCheckpoints = bc.lastPreviewCheckpoints;
		s.lastThreadsViewportHeight = bc.lastThreadsViewportHeight;
		s.extCursor = bc.extCursor;
		s.extScroll = bc.extScroll;
		s.selectedSkillGroup = bc.selectedSkillGroup;
		s.extInspectorScroll = bc.extInspectorScroll;
		s.lastExtInspectorMaxScroll = bc.lastExtInspectorMaxScroll;
		s.lastExtInspectorViewportHeight = bc.lastExtInspectorViewportHeight;
		s.lastExtInspectorSkillKey = bc.lastExtInspectorSkillKey;
		s.mcpToolCursor = bc.mcpToolCursor;
		s.diffFileIdx = bc.diffFileIdx;
		s.diffListScroll = bc.diffListScroll;
		s.outputScroll = bc.outputScroll;
		s.transcriptCursor = bc.transcriptCursor;
		s.contextSelectedIdx = bc.contextSelectedIdx;
		s.ckptScroll = bc.ckptScroll;
		s.forkCursor = bc.forkCursor;
		s.forkScroll = bc.forkScroll;
		s.threadCursor = bc.threadCursor;
		s.threadScroll = bc.threadScroll;
	} else {
		s.layoutMeta = { width: safeWidth, height: termHeight, narrow: false, leftWidth: 0, threadsWidth: 0, midStartX: 0, midWidth: 0, mainStartY: 0, mainHeight, ckptStartY: 0, ckptEndY: 0, extStartY: 0, extEndY: 0, rightStartX: 0 };
		if (s.zenMode) {
			workspaceLines = renderZenWorkspace(v, safeWidth, mainHeight, meta, selectedCkpt);
		} else if (narrow) {
			Object.assign(s.layoutMeta, { narrow: true, leftWidth: safeWidth, threadsWidth: safeWidth, midWidth: safeWidth, ckptStartY: 1, ckptEndY: mainHeight, extStartY: 1, extEndY: mainHeight });
			workspaceLines = renderNarrowWorkspace(v, safeWidth, mainHeight, meta, selectedCkpt, counts);
		} else {
			const filteredExt = !v.isExtensionsEffectivelyCollapsed() ? v.getFilteredExtensions() : undefined;
			if (hasLeftThreadsColumn) {
				const threadsWidth = leftThreadsWidth;
				const midWidth = Math.max(20, Math.min(Math.max(20, safeWidth - threadsWidth - 26), Math.round(safeWidth * s.sidebarWidthRatio * (threadsExpanded ? 0.8 : 0.9))));
				const midStartX = threadsWidth + 1;
				const rightStartX = midStartX + midWidth + 1;
				const rightWidth = Math.max(20, safeWidth - rightStartX);
				Object.assign(s.layoutMeta, { leftWidth: threadsWidth + 1 + midWidth, threadsWidth, midStartX, midWidth, rightStartX });
				const threadsLines = threadsExpanded ? renderStatusPane(v, threadsWidth, fullLeftHeight, 0, meta, selectedCkpt, counts) : renderMinimizedThreadsRail(v, threadsWidth, fullLeftHeight, 0);
				const midLines = renderSidebarColumn(v, midStartX, midWidth, mainHeight, meta, selectedCkpt, counts, filteredExt, false);
				const rightLines = renderRightRail(v, rightStartX, 0, rightWidth, mainHeight, meta, selectedCkpt, false, filteredExt);
				const midRightLines = joinColumns(midLines, rightLines, midWidth, rightWidth, 1);
				workspaceLines = [
					...joinColumns(threadsLines.slice(0, mainHeight), midRightLines, threadsWidth, promptWidth, 1),
					...threadsLines.slice(mainHeight),
				];
			} else {
				const leftWidth = Math.max(20, Math.min(safeWidth - 26, Math.round(safeWidth * s.sidebarWidthRatio)));
				const rightWidth = Math.max(20, safeWidth - leftWidth - 1);
				Object.assign(s.layoutMeta, { leftWidth, midWidth: leftWidth, rightStartX: leftWidth + 1 });
				workspaceLines = joinColumns(
					renderSidebarColumn(v, 0, leftWidth, mainHeight, meta, selectedCkpt, counts, filteredExt, true),
					renderRightRail(v, leftWidth + 1, 0, rightWidth, mainHeight, meta, selectedCkpt, false, filteredExt),
					leftWidth, rightWidth, 1,
				);
			}
		}
		if (canUseBodyCache) {
			const postBodyKey = `${buildWorkspaceBodyCacheKey(v, safeWidth, mainHeight, narrow, meta, counts, selectedCkpt, latestCkpt, dockedAboveOverlay)}|${promptStartX}|${promptHeight}`;
			s.bodyCache = {
				key: postBodyKey,
				lines: workspaceLines,
				hitRegions: v.hitRegistry.all().slice(),
				panelRects: s.panelRects.slice(),
				layoutMeta: { ...s.layoutMeta },
				lastOutputTotalLines: s.lastOutputTotalLines,
				lastOutputMaxScroll: s.lastOutputMaxScroll,
				lastOutputViewportHeight: s.lastOutputViewportHeight,
				transcriptAnchors: s.transcriptAnchors,
				lastTranscriptLines: s.lastTranscriptLines,
				diffListBounds: s.diffListBounds,
				lastContextItems: s.lastContextItems,
				lastPreviewCheckpoints: s.lastPreviewCheckpoints,
				lastThreadsViewportHeight: s.lastThreadsViewportHeight,
				extCursor: s.extCursor,
				extScroll: s.extScroll,
				selectedSkillGroup: s.selectedSkillGroup,
				extInspectorScroll: s.extInspectorScroll,
				lastExtInspectorMaxScroll: s.lastExtInspectorMaxScroll,
				lastExtInspectorViewportHeight: s.lastExtInspectorViewportHeight,
				lastExtInspectorSkillKey: s.lastExtInspectorSkillKey,
				mcpToolCursor: s.mcpToolCursor,
				diffFileIdx: s.diffFileIdx,
				diffListScroll: s.diffListScroll,
				outputScroll: s.outputScroll,
				transcriptCursor: s.transcriptCursor,
				contextSelectedIdx: s.contextSelectedIdx,
				ckptScroll: s.ckptScroll,
				forkCursor: s.forkCursor,
				forkScroll: s.forkScroll,
				threadCursor: s.threadCursor,
				threadScroll: s.threadScroll,
				selectedAssistantText: selectedCkpt?.assistantText,
				selectedThinkingText: selectedCkpt?.thinkingText,
				latestAssistantText: latestCkpt?.assistantText,
				latestThinkingText: latestCkpt?.thinkingText,
			};
		}
	}

	const promptStartY = mainHeight;
	const promptLines = dockedAboveOverlay ? [] : v.prompt.renderPromptBox({
		width: promptWidth, focused: s.activeFocus === "prompt", streaming: meta.streaming, streamingPhase: livePhase,
		awaitingUserAnswer: meta.awaitingUserAnswer, spinnerFrame: s.streamSpinnerFrame, maxInnerLines: maxPromptInnerLines,
		targetThreadLabel: v.getFocusedPreviewThread()?.name, borderless: s.zenMode,
	});
	if (!dockedAboveOverlay) {
		v.hitRegistry.add(promptStartX, promptStartY, promptWidth, promptLines.length, { type: "focus_prompt" });
		s.panelRects.push({ id: "prompt", x: promptStartX + (s.zenMode ? 0 : 1), y: promptStartY + 1, width: s.zenMode ? promptWidth : Math.max(1, promptWidth - 2), height: Math.max(1, promptLines.length - (s.zenMode ? 1 : 2)) });
	}

	const bottomMetaLines = showStatusStrip ? [renderStatusStrip(v, safeWidth, promptStartY + promptLines.length, meta, dockedAboveOverlay)] : [];
	const footerLines: string[] = [];
	if (!dockedAboveOverlay) {
		const footerY = promptStartY + promptLines.length + bottomMetaLines.length;
		const quotaSnapshots = v.callbacks.getQuotaSnapshots?.() ?? [];
		const quotaOpts = { provider: meta.modelProvider, modelId: meta.modelLabel, barWidth: safeWidth < 76 ? 6 : 8, padPercent: true };
		const hasQuota = quotaSnapshots.length > 0 && safeWidth >= 68;
		const { left: navLeft, right: navRight } = buildNavInstructions(
			v, safeWidth, footerY, selectedCkpt?.id,
			hasQuota ? formatActiveFiveHourQuotaBar(quotaSnapshots, { ...quotaOpts, showReset: true }) : "",
			hasQuota ? () => formatActiveFiveHourQuotaBar(quotaSnapshots, { ...quotaOpts, showReset: false }) : undefined,
		);
		footerLines.push(fillRow(` ${navLeft}`, `${navRight} `, safeWidth));
	}

	const promptRows = hasLeftThreadsColumn && promptLines.length > 0
		? joinColumns(workspaceLines.slice(mainHeight, mainHeight + promptLines.length), promptLines, leftThreadsWidth, promptWidth, 1)
		: promptLines;
	const screen = [...workspaceLines.slice(0, mainHeight), ...promptRows, ...bottomMetaLines, ...footerLines];
	while (screen.length < termHeight) screen.push(padRight("", safeWidth));

	if (activeSubmenu) {
		s.wasSubmenuOpen = true;
		dimBackdropScreen(screen);
		s.activeSubmenuModal = compositePiSubmenuModal(screen, safeWidth, termHeight, activeSubmenu);
	} else {
		s.activeSubmenuModal = undefined;
		if (s.wasSubmenuOpen) { s.wasSubmenuOpen = false; v.callbacks.onSubmenuClosed?.(); }
		if (!dockedAboveOverlay) {
			if (s.activeFocus === "prompt" && v.prompt.hasSuggestions()) {
				compositeAutocompletePopup({
					screen, totalWidth: safeWidth, startCol: promptStartX, popupWidth: promptWidth, promptStartY, items: v.prompt.getSuggestions(),
					selIdx: v.prompt.getSelectedSuggestionIndex(), rawQuery: v.prompt.getSuggestionPrefix() || v.prompt.getText(),
					autoRecall: s.autoRecallThread, hitRegions: v.hitRegistry.all(),
				});
			}
			v.syncCursorBlink(v.isPresetsModalOpen() || (v.isSkillsModalOpen() && v.skillsModal.isTextInputFocused()) || v.taskboardHub.isAnyModalOpen() || s.threadPickerOpen || s.forkModalOpen || s.quickJumpOpen || (s.activeFocus === "extensions" && s.extFilterMode));
			if (v.isPresetsModalOpen()) {
				dimBackdropScreen(screen);
				v.presetsModal.composite(screen, safeWidth, termHeight, s.cursorBlinkVisible);
			} else if (v.isSkillsModalOpen()) {
				dimBackdropScreen(screen);
				v.skillsModal.composite(screen, safeWidth, termHeight, s.cursorBlinkVisible);
			} else if (v.taskboardHub.isAnyModalOpen()) {
				v.taskboardHub.compositeActiveModal(screen, safeWidth, termHeight, s.streamSpinnerFrame);
			} else if (s.threadPickerOpen || s.forkModalOpen || s.quickJumpOpen || s.helpOpen) {
				dimBackdropScreen(screen);
				if (s.threadPickerOpen) compositeThreadPickerModal({ screen, totalWidth: safeWidth, termHeight, matches: v.getThreadPickerMatches(), query: s.threadPicker.value, selectedIdx: s.threadPickerIdx, cursorVisible: s.cursorBlinkVisible, hitRegions: v.hitRegistry.all() });
				else if (s.forkModalOpen) compositeForkModal({ screen, totalWidth: safeWidth, termHeight, mode: s.forkModalMode, isThread: s.forkRenameIsThread, worktree: s.forkModalWorktree, checkpoint: v.checkpoints.getById(s.forkModalCheckpointId), targetLabel: s.forkRenameLabel, forkName: s.forkName.value, baseDir: s.forkDir.value, activeField: s.forkModalField, dirMatches: s.forkDirMatches, dirMatchIdx: s.forkDirMatchIdx, cursorVisible: s.cursorBlinkVisible, hitRegions: v.hitRegistry.all() });
				else if (s.quickJumpOpen) compositeQuickJumpModal({ screen, totalWidth: safeWidth, termHeight, matches: v.getQuickJumpMatches(), quickJumpQuery: s.quickJump.value, quickJumpIdx: s.quickJumpIdx, cursorVisible: s.cursorBlinkVisible, hitRegions: v.hitRegistry.all() });
				else if (s.helpOpen) {
					const helpRes = compositeHelpModal(screen, safeWidth, termHeight, v.hitRegistry.all(), s.panelRects, s.helpScroll, { activeFocus: s.activeFocus, outputTab: s.outputTab, extensionsTab: s.extensionsTab, ckptFilter: s.ckptFilter, hasThreadTree: v.hasThreadTree() });
					s.lastHelpMaxScroll = helpRes.maxScroll;
					s.helpScroll = Math.min(s.helpScroll, helpRes.maxScroll);
				}
			}
		}
	}

	const finalScreen = screen.slice(0, termHeight);
	s.lastRenderedScreen = finalScreen.slice();
	if (s.panelSelection) applyPanelSelectionHighlight(finalScreen, s.panelSelection);
	return finalScreen;
}
