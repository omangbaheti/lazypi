import { matchesKey } from "@earendil-works/pi-tui";
import { extractFirstOsc8Link } from "./ansi.ts";
import {
	CHECKPOINT_FILTERS,
	EXTENSIONS_TABS,
	OUTPUT_TABS,
	cycleItem,
	getResizeRepeats,
	getVerticalScrollCounts,
	isResizeGrowKey,
	isResizeShrinkKey,
} from "./key-match.ts";
import { extractPanelSelectionText, getNormalizedSelection } from "./mouse.ts";
import { extractPrintableInput, isKittyKeyRelease } from "./prompt-input.ts";
import { getGlyphs } from "./terminal.ts";
import {
	findAttentionThread,
	findNextThread,
	findParentThread,
	getVisibleThreadNodes,
} from "./threads.ts";
import type { InputFocus, PaneId, ThreadFilter } from "./types.ts";
import { clampIndex, createTextFieldState, handleTextFieldKey, type TextFieldState } from "./ui-kit.ts";
import type { WorkspaceHost } from "./workspace-view.ts";

const THREAD_FILTERS: readonly ThreadFilter[] = ["global", "project", "history"];
const CHORD_KEYS = new Set(["t", "T", "p", "l", "a", "H", "n", "N"]);
const PRE_G_KEYS = [
	"outputScroll",
	"transcriptCursor",
	"followLive",
	"selectedCheckpointId",
	"pendingJumpToCheckpointId",
	"ckptScroll",
	"forkCursor",
	"forkScroll",
	"threadCursor",
	"threadScroll",
	"selectedThreadPath",
	"extCursor",
	"extScroll",
	"extInspectorScroll",
	"mcpToolCursor",
	"contextSelectedIdx",
	"diffFileIdx",
	"diffListScroll",
] as const;

type ChordKey = "t" | "T" | "p" | "l" | "a" | "H" | "n" | "N";

function capturePreGState(v: WorkspaceHost): void {
	const snap: Record<string, unknown> = { at: Date.now(), focus: v.s.activeFocus };
	for (const k of PRE_G_KEYS) snap[k] = v.s[k];
	v.s.preGState = snap as WorkspaceHost["s"]["preGState"];
}

function restorePreGState(v: WorkspaceHost, snap: NonNullable<WorkspaceHost["s"]["preGState"]>): void {
	for (const k of PRE_G_KEYS) {
		(v.s as Record<string, unknown>)[k] = snap[k];
	}
}

function getListNav(
	data: string,
	ch: string | undefined,
	pageStep: number,
	halfStep: number,
): { kind: "delta"; amount: number } | { kind: "edge"; edge: "top" | "bottom" } | null {
	const { shiftJCount, shiftKCount, lowerJCount, lowerKCount } = getVerticalScrollCounts(data, ch);
	if (shiftJCount > 0 || matchesKey(data, "pageDown")) return { kind: "delta", amount: pageStep * Math.max(1, shiftJCount) };
	if (shiftKCount > 0 || matchesKey(data, "pageUp")) return { kind: "delta", amount: -pageStep * Math.max(1, shiftKCount) };
	if (lowerJCount > 0) return { kind: "delta", amount: lowerJCount };
	if (lowerKCount > 0) return { kind: "delta", amount: -lowerKCount };
	if (matchesKey(data, "ctrl+d")) return { kind: "delta", amount: halfStep };
	if (matchesKey(data, "ctrl+u")) return { kind: "delta", amount: -halfStep };
	if (ch === "g") return { kind: "edge", edge: "top" };
	if (ch === "G") return { kind: "edge", edge: "bottom" };
	return null;
}

function cycleFocusOrder(v: WorkspaceHost, delta: -1 | 1): void {
	const showStatusInCycle = !v.isThreadsDelegated() && v.hasThreadTree();
	const order: readonly InputFocus[] = v.s.zenMode
		? ["output", "prompt"]
		: showStatusInCycle
			? ["session", "checkpoints", "extensions", "output", "prompt"]
			: ["checkpoints", "extensions", "output", "prompt"];
	const next = cycleItem(order, v.s.activeFocus, delta);
	v.s.activeFocus = next;
	if (next !== "extensions") v.s.extInspectorFocused = false;
	if (next !== "prompt") v.s.lastWorkspacePane = next;
	v.tui.requestRender();
}

function cycleActivePaneTab(v: WorkspaceHost, delta: -1 | 1): void {
	const pane = v.s.zenMode ? "output" : v.s.activeFocus;
	if (pane === "session" && v.hasThreadTree()) {
		v.setThreadFilter(cycleItem(THREAD_FILTERS, v.s.threadFilter, delta));
		v.tui.requestRender();
	} else if (pane === "checkpoints") {
		v.selectCheckpointFilter(cycleItem(CHECKPOINT_FILTERS, v.s.ckptFilter, delta));
	} else if (pane === "extensions") {
		v.s.extInspectorFocused = false;
		v.selectExtensionsTab(cycleItem(EXTENSIONS_TABS, v.s.extensionsTab, delta));
	} else if (pane === "output") {
		v.setOutputTab(cycleItem(OUTPUT_TABS, v.s.outputTab, delta));
	}
}

export function handleStyleBThreadChord(v: WorkspaceHost, key: ChordKey): void {
	if (key === "n" || key === "N") {
		v.openNewThreadModal(key === "N");
		return;
	}
	const all = v.getAllThreads();
	const current = v.getCurrentThreadNode();
	if (key === "H") {
		const nextFilter = v.s.threadFilter === "history" ? v.s.lastActiveThreadFilter : "history";
		if (v.isThreadsDelegated()) {
			v.callbacks.onFocusSharedThreads?.({ filter: nextFilter });
			return;
		}
		v.setThreadFilter(nextFilter);
		v.focusPane("session");
		v.tui.requestRender();
		return;
	}
	if (key === "t" || key === "T") {
		const visibleActive = getVisibleThreadNodes(
			all,
			v.s.lastActiveThreadFilter,
			v.s.collapsedThreadPaths,
			v.callbacks.getSessionMeta().cwd,
		);
		const target = findNextThread(visibleActive, current?.sessionPath, key === "t" ? 1 : -1);
		if (!target || target.isCurrent) { v.showToast("No other active thread"); return; }
		v.activateThreadNode(target);
		return;
	}
	const target =
		key === "p" ? findParentThread(all, current?.sessionPath)
		: key === "l" ? (v.s.lastVisitedThreadPath ? all.find((n) => n.sessionPath === v.s.lastVisitedThreadPath) : undefined)
		: findAttentionThread(all, current?.sessionPath);
	if (!target || (key === "l" && target.isCurrent)) {
		v.showToast(key === "p" ? "Already at root thread" : key === "l" ? "No previous thread visited" : "No threads needing attention");
		return;
	}
	v.activateThreadNode(target);
}

function handleThreadsKey(v: WorkspaceHost, data: string, ch: string | undefined): void {
	const s = v.s;
	const visible = v.getVisibleThreads();
	if (visible.length > 0) v.syncThreadCursor(visible);
	const selected = visible[s.threadCursor];

	if (ch === "H") {
		v.setThreadFilter(s.threadFilter === "history" ? s.lastActiveThreadFilter : "history");
		v.tui.requestRender();
		return;
	}
	if (ch === "n" || ch === "N") {
		const preferredCwd = selected?.kind === "project" ? selected.projectRoot || selected.cwd : selected?.projectRoot || undefined;
		v.openNewThreadModal(ch === "N", preferredCwd);
		return;
	}
	if (ch === "X") {
		const cur = v.getCurrentThreadNode();
		if (cur) v.callbacks.onBulkResolveThreads?.(cur.sessionPath);
		return;
	}
	const toggleCollapse = (path: string) => {
		if (s.collapsedThreadPaths.has(path)) s.collapsedThreadPaths.delete(path);
		else s.collapsedThreadPaths.add(path);
		v.callbacks.onThreadUiStateChange?.();
		v.tui.requestRender();
	};
	if (ch === "h" || matchesKey(data, "left")) {
		if (selected?.hasChildren && !s.collapsedThreadPaths.has(selected.sessionPath)) {
			toggleCollapse(selected.sessionPath);
			return;
		}
		v.setThreadFilter(cycleItem(THREAD_FILTERS, s.threadFilter, -1));
		v.tui.requestRender();
		return;
	}
	if (ch === "l" || matchesKey(data, "right")) {
		if (selected?.hasChildren && s.collapsedThreadPaths.has(selected.sessionPath)) {
			toggleCollapse(selected.sessionPath);
			return;
		}
		v.setThreadFilter(cycleItem(THREAD_FILTERS, s.threadFilter, 1));
		v.tui.requestRender();
		return;
	}
	if (visible.length === 0) return;

	const nav = getListNav(data, ch, Math.max(4, s.lastThreadsViewportHeight), Math.max(2, Math.floor(s.lastThreadsViewportHeight / 2)));
	if (nav) {
		if (nav.kind === "edge") {
			v.moveThreadCursorTo(visible, nav.edge === "top" ? 0 : visible.length - 1);
			if (nav.edge === "top") s.threadScroll = 0;
		} else {
			v.moveThreadCursorTo(visible, s.threadCursor + nav.amount);
		}
		v.tui.requestRender();
		return;
	}
	if (!selected) return;
	if (ch === " " || matchesKey(data, "space")) {
		if (selected.hasChildren) toggleCollapse(selected.sessionPath);
		return;
	}
	if (matchesKey(data, "enter")) {
		if (selected.kind === "project") { toggleCollapse(selected.sessionPath); return; }
		if (selected.resolved) v.callbacks.onUnresolveThread?.(selected);
		else v.activateThreadNode(selected);
		return;
	}
	if (ch === "x" && s.threadFilter !== "history") {
		if (selected.kind === "project") v.showToast("Select a thread to resolve");
		else if (selected.isCurrent) v.showToast("Switch to another thread before resolving the active one");
		else v.callbacks.onResolveThread?.(selected);
		return;
	}
	if (ch === "u") {
		if (selected.kind === "project") { if (s.threadFilter === "history") v.showToast("Select a thread to restore"); }
		else if (selected.resolved) v.callbacks.onUnresolveThread?.(selected);
		return;
	}
	if (ch === "r" && selected.kind !== "project" && !selected.isSynthetic && selected.sessionPath) {
		v.openRenameForkModal({
			path: selected.sessionPath,
			id: selected.id,
			name: selected.name,
			explicitName: selected.explicitName,
			parentSessionPath: selected.parentSessionPath,
			createdMs: selected.createdMs,
			modifiedMs: selected.modifiedMs,
			messageCount: selected.messageCount,
			firstMessage: selected.summary ?? "",
			depth: selected.depth,
			prefix: selected.prefix,
			isCurrent: selected.isCurrent,
			isSynthetic: selected.isSynthetic,
		}, true);
	}
}

function handleCheckpointsKey(v: WorkspaceHost, data: string, ch: string | undefined): void {
	const s = v.s;
	if (ch === "h" || ch === "l" || matchesKey(data, "left") || matchesKey(data, "right")) {
		v.selectCheckpointFilter(cycleItem(CHECKPOINT_FILTERS, s.ckptFilter, ch === "h" || matchesKey(data, "left") ? -1 : 1));
		return;
	}
	if (ch === "n" || ch === "N") {
		const cur = v.syncSelectedCheckpoint();
		if (!cur) v.showToast("No checkpoint selected to fork");
		else v.openForkModal(cur.id, ch === "N");
		return;
	}
	if (s.ckptFilter === "forks") {
		const forks = v.callbacks.getForkTree?.() ?? [];
		if (ch === "j" || matchesKey(data, "down")) { v.moveForkCursor(1); v.tui.requestRender(); return; }
		if (ch === "k" || matchesKey(data, "up")) { v.moveForkCursor(-1); v.tui.requestRender(); return; }
		if (ch === "g" || ch === "G") {
			s.forkCursor = ch === "g" ? 0 : Math.max(0, forks.length - 1);
			s.outputScroll = 0;
			s.transcriptCursor = 0;
			v.tui.requestRender();
			return;
		}
		if (ch === "r") { const node = forks[s.forkCursor]; if (node) v.openRenameForkModal(node); return; }
		if (matchesKey(data, "enter")) {
			const node = forks[s.forkCursor];
			if (!node || node.isSynthetic || !node.path) v.showToast("No saved session file for this fork");
			else if (node.isCurrent) v.showToast("Already on this session");
			else v.callbacks.onSwitchFork?.(node.path);
		}
		return;
	}
	if (ch === "j" || matchesKey(data, "down")) { v.jumpCheckpointDelta(1); v.tui.requestRender(); return; }
	if (ch === "k" || matchesKey(data, "up")) { v.jumpCheckpointDelta(-1); v.tui.requestRender(); return; }
	if (ch === "g" || ch === "G") {
		const list = v.checkpoints.getFiltered(s.ckptFilter);
		const target = ch === "g" ? list[0] : list.at(-1);
		if (target) {
			v.selectCheckpointById(target.id);
			if (ch === "G") s.followLive = true;
		}
		v.tui.requestRender();
		return;
	}
	if (matchesKey(data, "enter")) v.focusPane("output");
}

function handleExtensionsKey(v: WorkspaceHost, data: string, ch: string | undefined): void {
	const s = v.s;
	const { shiftJCount, shiftKCount, lowerJCount, lowerKCount } = getVerticalScrollCounts(data, ch);
	const page = Math.max(4, s.lastExtInspectorViewportHeight - 1);
	const half = Math.max(4, Math.floor(s.lastExtInspectorViewportHeight / 2));
	if (shiftJCount > 0) { v.scrollExtensionInspector(page * shiftJCount); v.tui.requestRender(); return; }
	if (shiftKCount > 0) { v.scrollExtensionInspector(-page * shiftKCount); v.tui.requestRender(); return; }
	if (matchesKey(data, "ctrl+d") || matchesKey(data, "pageDown")) { v.scrollExtensionInspector(half); v.tui.requestRender(); return; }
	if (matchesKey(data, "ctrl+u") || matchesKey(data, "pageUp")) { v.scrollExtensionInspector(-half); v.tui.requestRender(); return; }

	const resetSkillOverride = () => {
		const target = v.getFilteredExtensions()[s.extCursor];
		if (target && v.extensions.unsetSkillOverride) {
			const res = v.extensions.unsetSkillOverride(target.id);
			if (res.ok) v.notifyPrefixMutation(res.message, `reset skill override ${target.id}`);
			else v.showToast(res.message);
		}
	};

	if (s.extensionsTab === "skills" && s.extInspectorFocused) {
		if (matchesKey(data, "escape") || ch === "q") { s.extInspectorFocused = false; v.tui.requestRender(); return; }
		if (lowerJCount > 0) { s.extInspectorScroll = Math.min(s.lastExtInspectorMaxScroll, s.extInspectorScroll + lowerJCount); v.tui.requestRender(); return; }
		if (lowerKCount > 0) { s.extInspectorScroll = Math.max(0, s.extInspectorScroll - lowerKCount); v.tui.requestRender(); return; }
		if (ch === "g" || ch === "G") { s.extInspectorScroll = ch === "g" ? 0 : s.lastExtInspectorMaxScroll; v.tui.requestRender(); return; }
		if (ch === " " || matchesKey(data, "space")) {
			if (s.selectedSkillGroup !== undefined && v.getSkillSort() === "group") v.toggleSkillGroupCollapse(s.selectedSkillGroup, true);
			else v.toggleExtensionAt(s.extCursor);
			v.tui.requestRender();
			return;
		}
		if (ch === "t") v.toggleSkillScope();
		else if (ch === "s" || ch === "S") v.toggleSkillSort();
		else if (ch === "A") v.toggleAllSkills();
		else if (ch === "a" || ch === "n") {
			const enable = ch === "a";
			v.extensions.setAllSkills(enable);
			v.notifyPrefixMutation(`${enable ? "Enabled" : "Disabled"} all skills`, `${enable ? "enabled" : "disabled"} all skills`);
		} else if (ch === "u") resetSkillOverride();
		return;
	}

	if (s.extensionsTab === "mcp" && s.extInspectorFocused) {
		const srv = v.getSelectedMcpServer();
		const tools = srv?.tools ?? [];
		if (matchesKey(data, "escape") || ch === "q") { s.extInspectorFocused = false; v.tui.requestRender(); return; }
		if (lowerJCount > 0) { if (tools.length > 0) s.mcpToolCursor = Math.min(tools.length - 1, s.mcpToolCursor + lowerJCount); v.tui.requestRender(); return; }
		if (lowerKCount > 0) { s.mcpToolCursor = Math.max(0, s.mcpToolCursor - lowerKCount); v.tui.requestRender(); return; }
		if (ch === "g" || ch === "G") { s.mcpToolCursor = ch === "g" ? 0 : Math.max(0, tools.length - 1); v.tui.requestRender(); return; }
		if (ch === " " || matchesKey(data, "space") || matchesKey(data, "enter")) {
			const tool = tools[s.mcpToolCursor];
			const res = srv && tool ? v.extensions.toggleMcpTool?.(srv.name, tool.name) : undefined;
			if (res && srv && tool) v.notifyPrefixMutation(res.message, `toggled MCP tool ${srv.name}/${tool.name}`);
			v.tui.requestRender();
			return;
		}
		if (ch === "e") {
			const tool = tools[s.mcpToolCursor];
			const res = srv && tool ? v.extensions.cycleMcpToolExposure?.(srv.name, tool.name) : undefined;
			if (res && srv && tool) v.notifyPrefixMutation(res.message, `changed MCP exposure ${srv.name}/${tool.name}`);
			v.tui.requestRender();
			return;
		}
		if (ch === "t") v.toggleMcpScope();
		else if ((ch === "a" || ch === "n") && srv) {
			const enable = ch === "a";
			v.extensions.setAllMcpTools?.(srv.name, enable);
			v.notifyPrefixMutation(`${enable ? "Enabled" : "Disabled"} all tools on ${srv.name}`, `${enable ? "enabled" : "disabled"} MCP tools on ${srv.name}`);
		}
		return;
	}

	if (matchesKey(data, "escape")) { v.focusPane("prompt"); return; }
	const items = v.getFilteredExtensions();
	if (lowerJCount > 0) { v.moveExtensionsCursor(items, lowerJCount); v.tui.requestRender(); return; }
	if (lowerKCount > 0) { v.moveExtensionsCursor(items, -lowerKCount); v.tui.requestRender(); return; }
	if (ch === "g" || ch === "G") { v.moveExtensionsCursor(items, 0, ch === "g" ? "top" : "bottom"); v.tui.requestRender(); return; }
	if (ch === "h" || ch === "l" || matchesKey(data, "left") || matchesKey(data, "right")) {
		s.extInspectorFocused = false;
		v.selectExtensionsTab(cycleItem(EXTENSIONS_TABS, s.extensionsTab, ch === "h" || matchesKey(data, "left") ? -1 : 1));
		return;
	}
	const isGroupHeader = s.extensionsTab === "skills" && v.getSkillSort() === "group" && s.selectedSkillGroup !== undefined;
	if (matchesKey(data, "enter")) {
		if (isGroupHeader) { v.toggleSkillGroupCollapse(s.selectedSkillGroup!, true); return; }
		if (s.extensionsTab === "skills" || s.extensionsTab === "mcp") { s.extInspectorFocused = true; v.tui.requestRender(); return; }
		v.toggleExtensionAt(s.extCursor);
		v.tui.requestRender();
		return;
	}
	if (ch === " " || matchesKey(data, "space")) {
		if (isGroupHeader) { v.toggleSkillGroupCollapse(s.selectedSkillGroup!, true); return; }
		v.toggleExtensionAt(s.extCursor);
		v.tui.requestRender();
		return;
	}
	if (s.extensionsTab === "skills") {
		if (ch === "c" && v.getSkillSort() === "group") {
			if (items.length > 0) v.toggleSkillGroupCollapse(s.selectedSkillGroup ?? items[s.extCursor]?.group ?? "local", true);
			return;
		}
		if (ch === "C" && v.getSkillSort() === "group") { v.toggleAllSkillGroupsCollapse(items); return; }
		if (ch === "t") { v.toggleSkillScope(); return; }
		if (ch === "s" || ch === "S") { v.toggleSkillSort(); return; }
		if (ch === "A") { v.toggleAllSkills(); return; }
		if (ch === "u") { if (s.selectedSkillGroup === undefined) resetSkillOverride(); return; }
		if (ch === "+" || ch === "i") {
			v.openSkillsModal({ tab: "add", scope: v.getSkillScope() === "project" ? "project" : "user" });
			return;
		}
		if (ch === "L") {
			v.openSkillsModal({ tab: "lockfile", scope: v.getSkillScope() === "project" ? "project" : "user" });
			return;
		}
		if (ch === "U") {
			v.openSkillsModal({ tab: "lockfile", scope: v.getSkillScope() === "project" ? "project" : "user", autoCheck: true });
			return;
		}
		if ((ch === "x" || matchesKey(data, "delete")) && s.selectedSkillGroup === undefined) {
			const target = items[s.extCursor];
			if (target) {
				v.openSkillsModal({
					tab: "lockfile",
					scope: target.scope === "project" ? "project" : "user",
					confirmRemoveSkill: target.name,
				});
			}
			return;
		}
	}
	if (s.extensionsTab === "mcp") {
		if (ch === "t") { v.toggleMcpScope(); return; }
		if (ch === "e") {
			const target = items[s.extCursor];
			const res = target ? v.extensions.cycleMcpServerExposure?.(target.id) : undefined;
			if (res && target) {
				if ("ok" in res && !res.ok) v.showToast(res.message);
				else v.notifyPrefixMutation(res.message, `changed MCP exposure for ${target.id}`);
			}
			return;
		}
	}
	if (ch === "a" || ch === "n") {
		const enable = ch === "a";
		if (s.extensionsTab === "skills") v.extensions.setAllSkills(enable);
		else if (s.extensionsTab === "mcp") v.extensions.setAllMcpServers?.(enable);
		else v.extensions.setAllPlugins(enable);
		v.notifyPrefixMutation(`${enable ? "Enabled" : "Disabled"} all ${s.extensionsTab}`, `${enable ? "enabled" : "disabled"} all ${s.extensionsTab}`);
	}
}

function handleOutputKey(v: WorkspaceHost, data: string, ch: string | undefined): void {
	const s = v.s;
	const { shiftJCount, shiftKCount, lowerJCount, lowerKCount } = getVerticalScrollCounts(data, ch);
	const fullPage = Math.max(1, s.lastOutputViewportHeight - 1);
	const halfPage = Math.max(4, Math.floor(s.lastOutputViewportHeight / 2));
	const isHoriz = ch === "h" || ch === "l" || matchesKey(data, "left") || matchesKey(data, "right");
	if (isHoriz) {
		v.setOutputTab(cycleItem(OUTPUT_TABS, s.outputTab, ch === "h" || matchesKey(data, "left") ? -1 : 1));
		v.tui.requestRender();
		return;
	}

	if (s.outputTab === "context") {
		if (ch === "c") { v.setOutputTab("transcript"); v.tui.requestRender(); return; }
		if (ch === "d") { v.setOutputTab("diff"); v.tui.requestRender(); return; }
		if (ch === "r") { v.setOutputTab("raw"); v.tui.requestRender(); return; }
		if (ch === "f") {
			s.contextShowWindowFree = !s.contextShowWindowFree;
			if (s.contextDrillPath.length === 0) s.contextSelectedIdx = 0;
			v.syncContextItemsForInput();
			v.tui.requestRender();
			return;
		}
		if (matchesKey(data, "escape") || matchesKey(data, "backspace")) { v.zoomOutContextTreemap(); v.tui.requestRender(); return; }
		if (matchesKey(data, "enter") || ch === " " || matchesKey(data, "space")) { v.drillIntoContextTile(s.contextSelectedIdx); v.tui.requestRender(); return; }
		const n = s.lastContextItems.length;
		if (n > 0) {
			const step = Math.max(3, Math.floor(fullPage / 2));
			const nav = getListNav(data, ch, step, step);
			if (nav) {
				s.contextSelectedIdx = nav.kind === "edge" ? (nav.edge === "top" ? 0 : n - 1) : clampIndex(s.contextSelectedIdx + nav.amount, n);
				v.tui.requestRender();
			}
		}
		return;
	}

	if (s.outputTab === "diff") {
		if (ch === "s" || ch === "t") {
			s.diffScope = s.diffScope === "all" ? "checkpoint" : "all";
			s.diffFileIdx = 0;
			s.diffListScroll = 0;
			s.outputScroll = 0;
			s.diffSubFocus = "files";
			v.tui.requestRender();
			return;
		}
		if (ch === "n") { v.selectDiffFile(s.diffFileIdx + 1); v.tui.requestRender(); return; }
		if (ch === "p") { v.selectDiffFile(s.diffFileIdx - 1); v.tui.requestRender(); return; }
		if (ch === "d") { v.setOutputTab("transcript"); v.tui.requestRender(); return; }
		if (shiftJCount > 0) { v.scrollOutputBy(fullPage * shiftJCount); v.tui.requestRender(); return; }
		if (shiftKCount > 0) { v.scrollOutputBy(-fullPage * shiftKCount); v.tui.requestRender(); return; }
		if (matchesKey(data, "enter")) {
			const selected = v.getActiveDiffFilesForReview()[s.diffFileIdx];
			if (selected) v.openDiffReviewMode(selected.path);
			else if (s.diffSubFocus === "files") { s.diffSubFocus = "diff"; v.tui.requestRender(); }
			return;
		}
		if (s.diffSubFocus === "files") {
			if (lowerJCount > 0) { v.selectDiffFile(s.diffFileIdx + lowerJCount); v.tui.requestRender(); return; }
			if (lowerKCount > 0) { v.selectDiffFile(s.diffFileIdx - lowerKCount); v.tui.requestRender(); return; }
			if (ch === "g") { v.selectDiffFile(0); v.tui.requestRender(); return; }
			if (ch === "G") {
				const files = v.getActiveDiffFiles(v.syncSelectedCheckpoint(), v.callbacks.getSessionMeta());
				if (files.length > 0) v.selectDiffFile(files.length - 1);
				v.tui.requestRender();
			}
			return;
		}
		if (matchesKey(data, "escape")) { s.diffSubFocus = "files"; v.tui.requestRender(); return; }
		if (lowerJCount > 0) { v.scrollOutputBy(lowerJCount); v.tui.requestRender(); return; }
		if (lowerKCount > 0) { v.scrollOutputBy(-lowerKCount); v.tui.requestRender(); return; }
		if (matchesKey(data, "ctrl+d") || matchesKey(data, "pageDown")) { v.scrollOutputBy(halfPage); v.tui.requestRender(); return; }
		if (matchesKey(data, "ctrl+u") || matchesKey(data, "pageUp")) { v.scrollOutputBy(-halfPage); v.tui.requestRender(); return; }
		if (ch === "g" || ch === "G") { s.outputScroll = ch === "g" ? 0 : s.lastOutputMaxScroll; v.tui.requestRender(); }
		return;
	}

	const hasCursor = v.hasOutputLineCursor();
	if (shiftJCount > 0) { v.scrollOutputBy(fullPage * shiftJCount, hasCursor); v.tui.requestRender(); return; }
	if (shiftKCount > 0) { v.scrollOutputBy(-fullPage * shiftKCount, hasCursor); v.tui.requestRender(); return; }
	if (lowerJCount > 0) { if (hasCursor) v.moveTranscriptCursor(lowerJCount); else v.scrollOutputBy(lowerJCount); v.tui.requestRender(); return; }
	if (lowerKCount > 0) { if (hasCursor) v.moveTranscriptCursor(-lowerKCount); else v.scrollOutputBy(-lowerKCount); v.tui.requestRender(); return; }
	if (matchesKey(data, "ctrl+d") || matchesKey(data, "pageDown")) { v.scrollOutputBy(halfPage, hasCursor); v.tui.requestRender(); return; }
	if (matchesKey(data, "ctrl+u") || matchesKey(data, "pageUp")) { v.scrollOutputBy(-halfPage, hasCursor); v.tui.requestRender(); return; }
	if (ch === "g") {
		s.pendingJumpToCheckpointId = undefined;
		s.outputScroll = 0;
		s.transcriptCursor = 0;
		s.followLive = false;
		v.syncCheckpointFromTranscriptScroll();
		v.tui.requestRender();
		return;
	}
	if (ch === "G") {
		s.pendingJumpToCheckpointId = undefined;
		s.outputScroll = s.lastOutputMaxScroll;
		s.transcriptCursor = Math.max(0, s.lastOutputTotalLines - 1);
		s.followLive = true;
		const latest = v.checkpoints.getLatest();
		if (latest) s.selectedCheckpointId = latest.id;
		v.tui.requestRender();
		return;
	}
	if (ch === "c") { v.setOutputTab("context"); v.tui.requestRender(); return; }
	if (ch === "d") { v.setOutputTab("diff"); v.tui.requestRender(); return; }
	if (ch === "r") { v.setOutputTab(s.outputTab === "raw" ? "transcript" : "raw"); v.tui.requestRender(); return; }
	if (s.outputTab === "transcript" && (ch === " " || matchesKey(data, "space") || matchesKey(data, "enter"))) {
		const curLine = s.lastTranscriptLines[s.transcriptCursor];
		if (matchesKey(data, "enter") && curLine && curLine.toolIndex === undefined) {
			const url = extractFirstOsc8Link(curLine.line);
			if (url && v.openLink(url)) { v.tui.requestRender(); return; }
		}
		if (curLine?.checkpointId && curLine.toolIndex !== undefined) {
			const headerIdx = v.findToolHeaderLine(curLine.checkpointId, curLine.toolIndex);
			if (v.toggleToolExpandedById(curLine.checkpointId, curLine.toolIndex)) {
				s.followLive = false;
				if (headerIdx >= 0 && s.transcriptCursor > headerIdx) {
					s.transcriptCursor = headerIdx;
					if (s.transcriptCursor < s.outputScroll) s.outputScroll = s.transcriptCursor;
				}
				v.tui.requestRender();
			}
			return;
		}
		const activeId = curLine?.checkpointId ?? s.selectedCheckpointId;
		if (activeId) {
			const nextToolIdx = v.findNearestToolLine(activeId, s.transcriptCursor);
			if (nextToolIdx >= 0) {
				s.followLive = false;
				s.transcriptCursor = nextToolIdx;
				const vh = Math.max(1, s.lastOutputViewportHeight);
				if (s.transcriptCursor < s.outputScroll) s.outputScroll = s.transcriptCursor;
				else if (s.transcriptCursor >= s.outputScroll + vh) s.outputScroll = Math.max(0, s.transcriptCursor - vh + 1);
				v.tui.requestRender();
			}
		}
		return;
	}
	if (s.outputTab === "transcript" && ch === "e") {
		const targetCkpt = v.findCheckpointForToolToggle(s.lastTranscriptLines[s.transcriptCursor]?.checkpointId ?? s.selectedCheckpointId);
		if (targetCkpt && targetCkpt.tools.length > 0 && !targetCkpt.userBash) {
			const anyCollapsed = targetCkpt.tools.some((t) => !t.expanded);
			for (const t of targetCkpt.tools) t.expanded = anyCollapsed;
			s.followLive = false;
			v.showToast(
				anyCollapsed
					? `Expanded ${targetCkpt.tools.length} tool ${targetCkpt.tools.length === 1 ? "call" : "calls"} in ${targetCkpt.id}`
					: `Collapsed tool calls in ${targetCkpt.id}`,
				1600,
			);
			v.tui.requestRender();
		}
		return;
	}
	if (s.outputTab === "tools" && (ch === " " || matchesKey(data, "space") || matchesKey(data, "enter"))) {
		const cur = v.syncSelectedCheckpoint();
		if (cur && cur.tools.length > 0) {
			const anyCollapsed = cur.tools.some((t) => !t.expanded);
			for (const t of cur.tools) t.expanded = anyCollapsed;
			v.tui.requestRender();
		}
	}
}

function handleForkModalInput(v: WorkspaceHost, data: string, ch: string | undefined): void {
	const s = v.s;
	const resetForkModal = () => {
		s.forkModalOpen = false;
		s.forkModalWorktree = false;
		s.forkModalField = "name";
		s.forkName = createTextFieldState("");
		s.forkDir = createTextFieldState("");
		s.forkDirMatches = [];
		s.forkDirMatchIdx = 0;
		s.forkModalCheckpointId = undefined;
		s.forkRenameTargetPath = undefined;
		s.forkRenameLabel = undefined;
	};
	if (matchesKey(data, "escape")) { resetForkModal(); v.tui.requestRender(); return; }

	const fields: Array<"name" | "dir" | "mode"> =
		s.forkModalMode === "new-thread" ? ["name", "dir", "mode"]
		: s.forkModalMode === "create" ? ["name", "mode"] : ["name"];
	if (fields.length > 1) {
		if (matchesKey(data, "down") || matchesKey(data, "ctrl+n")) {
			if (s.forkModalMode === "new-thread" && s.forkModalField === "dir" && s.forkDirMatchIdx < s.forkDirMatches.length - 1) {
				s.forkDirMatchIdx++;
				v.tui.requestRender();
				return;
			}
			s.forkModalField = fields[(fields.indexOf(s.forkModalField) + 1) % fields.length]!;
			if (s.forkModalField === "dir") v.refreshForkDirMatches();
			v.tui.requestRender();
			return;
		}
		if (matchesKey(data, "up") || matchesKey(data, "ctrl+p") || matchesKey(data, "shift+tab")) {
			if (!matchesKey(data, "shift+tab") && s.forkModalMode === "new-thread" && s.forkModalField === "dir" && s.forkDirMatchIdx > 0) {
				s.forkDirMatchIdx--;
				v.tui.requestRender();
				return;
			}
			s.forkModalField = fields[(fields.indexOf(s.forkModalField) - 1 + fields.length) % fields.length]!;
			if (s.forkModalField === "dir") {
				v.refreshForkDirMatches();
				s.forkDirMatchIdx = Math.max(0, s.forkDirMatches.length - 1);
			}
			v.tui.requestRender();
			return;
		}
	}
	if (matchesKey(data, "tab")) {
		if (s.forkModalMode === "new-thread" && s.forkModalField === "dir") {
			const picked = s.forkDirMatches[s.forkDirMatchIdx];
			if (picked) { s.forkDir = createTextFieldState(picked); v.refreshForkDirMatches(); }
			v.tui.requestRender();
			return;
		}
		if (s.forkModalMode === "create" || s.forkModalMode === "new-thread") {
			s.forkModalWorktree = !s.forkModalWorktree;
			v.tui.requestRender();
			return;
		}
	}
	if (s.forkModalField === "mode" && (ch === " " || ch === "h" || ch === "l" || matchesKey(data, "space") || matchesKey(data, "left") || matchesKey(data, "right"))) {
		s.forkModalWorktree = !s.forkModalWorktree;
		v.tui.requestRender();
		return;
	}
	if (matchesKey(data, "enter")) {
		const rawName = s.forkName.value.trim();
		if (s.forkModalMode === "new-thread") {
			const useWorktree = s.forkModalWorktree;
			const finalName = rawName || (useWorktree ? "Worktree thread" : "New thread");
			let rawDir = s.forkDir.value.trim();
			const highlightedDir = s.forkDirMatches[s.forkDirMatchIdx];
			if (highlightedDir) {
				const looksLikePath = rawDir.startsWith("/") || rawDir.startsWith("~") || rawDir.startsWith(".") || rawDir.includes("/");
				if (!rawDir || !looksLikePath || (s.forkModalField === "dir" && s.forkDirMatchIdx > 0)) rawDir = highlightedDir;
			}
			resetForkModal();
			const opts: { worktree?: boolean; cwd?: string } = {};
			if (useWorktree) opts.worktree = true;
			if (rawDir) opts.cwd = rawDir;
			v.callbacks.onCreateThread?.(finalName, Object.keys(opts).length > 0 ? opts : undefined);
			v.tui.requestRender();
			return;
		}
		if (s.forkModalMode === "rename") {
			const targetPath = s.forkRenameTargetPath;
			const isCurrent = s.forkRenameIsCurrent;
			const fallback = s.forkRenameLabel || "Renamed fork";
			resetForkModal();
			if (targetPath && (rawName || fallback)) v.callbacks.onRenameFork?.(targetPath, rawName || fallback, isCurrent);
			v.tui.requestRender();
			return;
		}
		const ckpt = v.checkpoints.getById(s.forkModalCheckpointId) ?? v.syncSelectedCheckpoint();
		const finalName = rawName || (ckpt ? `Fork of ${ckpt.title}` : "Forked conversation");
		const useWorktree = s.forkModalWorktree;
		resetForkModal();
		if (ckpt) {
			if (useWorktree) v.callbacks.onForkCheckpoint?.(ckpt.id, finalName, { worktree: true });
			else v.callbacks.onForkCheckpoint?.(ckpt.id, finalName);
		}
		v.tui.requestRender();
		return;
	}
	if (s.forkModalField === "mode") return;
	const editingDir = s.forkModalMode === "new-thread" && s.forkModalField === "dir";
	const field = editingDir ? s.forkDir : s.forkName;
	const outcome = handleTextFieldKey(field, data);
	if (outcome !== "ignored") {
		if (editingDir && outcome === "edited") v.refreshForkDirMatches();
		v.tui.requestRender();
	}
}

function handleListPickerKey<T>(opts: {
	v: WorkspaceHost;
	data: string;
	closeKey: "ctrl+t" | "ctrl+j";
	allowCtrlPUp: boolean;
	field: TextFieldState;
	getIdx: () => number;
	setIdx: (idx: number) => void;
	matches: readonly T[];
	onClose: () => void;
	onAccept: (item: T | undefined) => void;
}): void {
	const { v, data, closeKey, allowCtrlPUp, field, getIdx, setIdx, matches, onClose, onAccept } = opts;
	if (matchesKey(data, "escape") || matchesKey(data, closeKey)) { onClose(); v.tui.requestRender(); return; }
	if (matchesKey(data, "down") || matchesKey(data, "ctrl+n")) {
		if (matches.length > 0) setIdx((getIdx() + 1) % matches.length);
		v.tui.requestRender();
		return;
	}
	if (matchesKey(data, "up") || (allowCtrlPUp && matchesKey(data, "ctrl+p"))) {
		if (matches.length > 0) setIdx((getIdx() - 1 + matches.length) % matches.length);
		v.tui.requestRender();
		return;
	}
	if (matchesKey(data, "enter")) { onAccept(matches[getIdx()]); v.tui.requestRender(); return; }
	const outcome = handleTextFieldKey(field, data);
	if (outcome !== "ignored") {
		if (outcome === "edited") setIdx(0);
		v.tui.requestRender();
	}
}

export function handleWorkspaceInput(v: WorkspaceHost, data: string): void {
	if (isKittyKeyRelease(data)) return;
	const s = v.s;
	const ch = extractPrintableInput(data);

	if (matchesKey(data, "ctrl+\\") || matchesKey(data, "alt+z") || data === "\x1c") {
		v.callbacks.onToggleZen();
		return;
	}

	if (matchesKey(data, "ctrl+c")) {
		if (s.panelSelection && getNormalizedSelection(s.panelSelection)) {
			const selected = extractPanelSelectionText(s.lastRenderedScreen, s.panelSelection);
			s.panelSelection = undefined;
			if (selected) { v.copyTextWithToast(selected); return; }
		}
		if (v.taskboardHub.isAnyModalOpen()) {
			v.resetCursorBlink();
			v.taskboardHub.handleKey(data);
			v.tui.requestRender();
			return;
		}
		const meta = v.callbacks.getSessionMeta();
		if (meta.streaming) {
			v.callbacks.onAbortStreaming();
			v.showToast(meta.bashRunning && !meta.agentStreaming ? "Cancelled bash command" : "Aborted active generation");
			return;
		}
		if (s.activeFocus === "prompt" && v.prompt.getText().length > 0) {
			v.prompt.clear();
			v.tui.requestRender();
			return;
		}
		const now = Date.now();
		if (now - s.lastCtrlCAt < 1800) { v.callbacks.onRequestExit?.(); return; }
		s.lastCtrlCAt = now;
		v.showToast("Press Ctrl+C again to exit Pi (or z for Zen mode)", 2000);
		return;
	}

	if (!v.taskboardHub.isAnyModalOpen() && s.activeFocus === "prompt" && matchesKey(data, "ctrl+d") && v.prompt.getText().length === 0 && !v.callbacks.getSessionMeta().streaming) {
		v.callbacks.onRequestExit?.();
		return;
	}

	if (s.helpOpen) {
		if (matchesKey(data, "escape") || ch === "?" || ch === "q" || matchesKey(data, "enter")) {
			s.helpOpen = false;
			s.helpScroll = 0;
			v.tui.requestRender();
			return;
		}
		const nav = getListNav(data, ch, 5, 5);
		if (nav) {
			s.helpScroll = nav.kind === "edge"
				? (nav.edge === "top" ? 0 : s.lastHelpMaxScroll)
				: Math.max(0, Math.min(s.lastHelpMaxScroll, s.helpScroll + nav.amount));
			v.tui.requestRender();
		}
		return;
	}

	if (v.isPresetsModalOpen()) { v.resetCursorBlink(); v.presetsModal.handleInput(data); v.tui.requestRender(); return; }
	if (v.isSkillsModalOpen()) { v.resetCursorBlink(); v.skillsModal.handleInput(data); v.tui.requestRender(); return; }
	if (v.taskboardHub.isAnyModalOpen()) { v.resetCursorBlink(); v.taskboardHub.handleKey(data); v.tui.requestRender(); return; }
	if (v.taskboardHub.isDiffReviewActive()) {
		v.resetCursorBlink();
		v.taskboardHub.handleKey(data);
		if (!v.taskboardHub.isDiffReviewActive()) v.syncDiffFileIndexFromReview();
		v.tui.requestRender();
		return;
	}
	if (s.forkModalOpen) { v.resetCursorBlink(); handleForkModalInput(v, data, ch); return; }
	if (s.threadPickerOpen) {
		v.resetCursorBlink();
		handleListPickerKey({
			v, data, closeKey: "ctrl+t", allowCtrlPUp: true, field: s.threadPicker,
			getIdx: () => s.threadPickerIdx, setIdx: (i) => { s.threadPickerIdx = i; },
			matches: v.getThreadPickerMatches(),
			onClose: () => { s.threadPickerOpen = false; },
			onAccept: (hit) => {
				s.threadPickerOpen = false;
				if (hit) { if (hit.resolved) v.callbacks.onUnresolveThread?.(hit); else v.activateThreadNode(hit); }
			},
		});
		return;
	}
	if (s.quickJumpOpen) {
		v.resetCursorBlink();
		handleListPickerKey({
			v, data, closeKey: "ctrl+j", allowCtrlPUp: false, field: s.quickJump,
			getIdx: () => s.quickJumpIdx, setIdx: (i) => { s.quickJumpIdx = i; },
			matches: v.getQuickJumpMatches(),
			onClose: () => { s.quickJumpOpen = false; },
			onAccept: (hit) => {
				if (hit) { s.ckptFilter = "all"; v.selectCheckpointById(hit.id); v.focusPane("output"); }
				s.quickJumpOpen = false;
			},
		});
		return;
	}

	if (s.activeFocus === "prompt") {
		const result = v.prompt.handleInput(data);
		if (result.action === "blur") s.activeFocus = s.zenMode ? "output" : s.lastWorkspacePane;
		else if (result.action === "toggle_recall") v.toggleAutoRecallThread();
		else if (result.action === "submit") {
			const targetThread = v.getFocusedPreviewThread();
			if (targetThread && v.callbacks.onSubmitPromptToThread) {
				s.activeFocus = "session";
				s.lastWorkspacePane = "session";
				v.callbacks.onSubmitPromptToThread(targetThread, result.event);
			} else {
				const nextFocus: PaneId = s.zenMode ? "output" : "checkpoints";
				s.activeFocus = nextFocus;
				s.lastWorkspacePane = nextFocus;
				s.followLive = true;
				v.callbacks.onSubmitPrompt(result.event);
			}
		}
		v.tui.requestRender();
		return;
	}

	if (s.activeFocus === "extensions" && s.extFilterMode) {
		if (matchesKey(data, "escape") || matchesKey(data, "enter")) {
			s.extFilterMode = false;
			if (matchesKey(data, "escape")) {
				s.extFilter = createTextFieldState("");
				s.extCursor = 0;
				s.selectedSkillGroup = undefined;
			}
			v.tui.requestRender();
			return;
		}
		const outcome = handleTextFieldKey(s.extFilter, data);
		if (outcome !== "ignored") {
			if (outcome === "edited") { s.extCursor = 0; s.selectedSkillGroup = undefined; }
			v.tui.requestRender();
		}
		return;
	}

	if (s.preGState) {
		const snap = s.preGState;
		s.preGState = undefined;
		if (Date.now() - snap.at <= 750 && ch && CHORD_KEYS.has(ch) && v.hasThreadTree()) {
			restorePreGState(v, snap);
			handleStyleBThreadChord(v, ch as ChordKey);
			return;
		}
	}
	if (ch === "g" && v.hasThreadTree()) capturePreGState(v);
	if (ch === "?") { s.helpOpen = true; s.helpScroll = 0; v.tui.requestRender(); return; }
	if (matchesKey(data, "ctrl+t")) {
		if (!v.hasThreadTree()) { v.showToast("No threads available"); return; }
		s.threadPickerOpen = true;
		s.threadPicker = createTextFieldState("");
		s.threadPickerIdx = 0;
		v.tui.requestRender();
		return;
	}
	if (matchesKey(data, "ctrl+g") && v.hasThreadTree()) { handleStyleBThreadChord(v, "a"); return; }
	if (matchesKey(data, "ctrl+p")) { v.openViewSwitcher(); return; }
	if (matchesKey(data, "ctrl+j")) { v.openQuickJump(); return; }
	if (ch === "z" || ch === "q") { v.callbacks.onToggleZen(); return; }
	if (ch === "Q" || matchesKey(data, "alt+l")) { v.callbacks.onDisableLazyPi?.(); return; }
	if (ch === "R") {
		void Promise.resolve(v.callbacks.onRefreshAll()).finally(() => { v.showToast("Refreshed skills, plugins, git & checkpoints"); });
		return;
	}
	const digitPane: Record<string, InputFocus> = { "1": "session", "2": "checkpoints", "3": "extensions", "4": "output" };
	if (ch && digitPane[ch]) { v.focusPane(digitPane[ch]!); return; }
	if (ch === "i" || ch === "o" || (ch === "a" && s.activeFocus !== "extensions")) {
		s.activeFocus = "prompt";
		v.tui.requestRender();
		return;
	}
	if (ch === "/") {
		if (s.activeFocus === "extensions") s.extFilterMode = true;
		else { s.activeFocus = "prompt"; v.prompt.setText("/"); }
		v.tui.requestRender();
		return;
	}
	if (isResizeShrinkKey(data, ch)) { for (let r = 0; r < getResizeRepeats(ch, true); r++) v.resizeActivePanelWidth(-1); return; }
	if (isResizeGrowKey(data, ch)) { for (let r = 0; r < getResizeRepeats(ch, false); r++) v.resizeActivePanelWidth(1); return; }
	if (ch === "[" || ch === "]") { cycleActivePaneTab(v, ch === "[" ? -1 : 1); v.tui.requestRender(); return; }
	if (ch === "m") {
		const cur = v.syncSelectedCheckpoint();
		const pinned = cur ? v.checkpoints.togglePin(cur.id) : undefined;
		if (cur && pinned !== undefined) {
			v.callbacks.onPinCheckpoint(cur.id, pinned);
			v.showToast(`${cur.id} ${pinned ? `pinned ${getGlyphs().star}` : "unpinned"}`);
		}
		return;
	}
	if (ch === "y") { v.yankActiveContent(); return; }
	if (matchesKey(data, "escape") && s.panelSelection) { s.panelSelection = undefined; v.tui.requestRender(); return; }
	if (s.panelSelection) s.panelSelection = undefined;

	if (matchesKey(data, "tab")) {
		if (s.activeFocus === "extensions" && s.extensionsTab === "mcp") {
			if (s.extInspectorFocused) {
				const srv = v.getSelectedMcpServer();
				const tool = srv?.tools[s.mcpToolCursor];
				const res = srv && tool ? v.extensions.toggleMcpTool?.(srv.name, tool.name) : undefined;
				if (res && srv && tool) {
					if ("ok" in res && !res.ok) v.showToast(res.message);
					else v.notifyPrefixMutation(res.message, `toggled MCP tool ${srv.name}:${tool.name}`);
				}
			} else v.toggleExtensionAt(s.extCursor);
			v.tui.requestRender();
			return;
		}
		cycleFocusOrder(v, 1);
		return;
	}
	if (matchesKey(data, "shift+tab")) { cycleFocusOrder(v, -1); return; }

	if (s.activeFocus === "checkpoints") handleCheckpointsKey(v, data, ch);
	else if (s.activeFocus === "extensions") handleExtensionsKey(v, data, ch);
	else if (s.activeFocus === "output") handleOutputKey(v, data, ch);
	else if (s.activeFocus === "session") {
		if (matchesKey(data, "escape")) { s.lastWorkspacePane = s.zenMode ? "output" : "checkpoints"; v.focusPane("prompt"); return; }
		if (v.hasThreadTree()) handleThreadsKey(v, data, ch);
		else if (ch === "j" || matchesKey(data, "down")) v.focusPane("checkpoints");
		else if (ch === "l" || matchesKey(data, "right")) v.focusPane("output");
	}
}
