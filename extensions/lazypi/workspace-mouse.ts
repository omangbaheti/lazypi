import { getOsc8LinkAtColumn, type TuiMouseEvent, type TuiMouseEventResult } from "@earendil-works/pi-tui";
import {
	clampToPanelRect,
	extractPanelSelectionText,
	findPanelRectAt,
	getNormalizedSelection,
} from "./mouse.ts";
import type { HitRegion, PaneId } from "./types.ts";
import { clampIndex } from "./ui-kit.ts";
import { handleStyleBThreadChord } from "./workspace-keys.ts";
import type { WorkspaceHost } from "./workspace-view.ts";

function wheelOutput(v: WorkspaceHost, delta: number, event: TuiMouseEvent): void {
	const s = v.s;
	if (s.outputTab === "context") {
		if (s.lastContextItems.length > 0) s.contextSelectedIdx = clampIndex(s.contextSelectedIdx + delta, s.lastContextItems.length);
		return;
	}
	const b = s.diffListBounds;
	if (s.outputTab === "diff" && b && event.x >= b.startX && event.x < b.endX && event.y >= b.startY && event.y < b.endY) {
		v.selectDiffFile(s.diffFileIdx + delta);
		return;
	}
	v.scrollOutputBy(delta * 3);
}

function wheelPane(v: WorkspaceHost, pane: PaneId, delta: number, event: TuiMouseEvent): void {
	const s = v.s;
	if (pane === "session" && v.hasThreadTree()) { v.scrollThreadsViewport(delta * 3); return; }
	if (pane === "checkpoints") {
		if (s.ckptFilter === "forks") v.moveForkCursor(delta > 0 ? 1 : -1);
		else v.jumpCheckpointDelta(delta > 0 ? 1 : -1);
		return;
	}
	if (pane === "extensions") {
		if (s.extInspectorFocused) { v.scrollExtensionInspector(s.extensionsTab === "mcp" ? delta : delta * 3); return; }
		const items = v.getFilteredExtensions();
		if (items.length > 0) v.moveExtensionsCursor(items, delta);
		return;
	}
	wheelOutput(v, delta, event);
}

export function handleWorkspaceMouse(v: WorkspaceHost, event: TuiMouseEvent): TuiMouseEventResult | undefined {
	const s = v.s;
	if (s.dockedOverlayHeight > 0 && event.y >= Math.max(0, s.layoutMeta.height - s.dockedOverlayHeight)) {
		return undefined;
	}
	if (s.activeSubmenuModal) {
		const m = s.activeSubmenuModal;
		const inside = event.x >= m.innerX && event.x < m.innerX + m.innerW && event.y >= m.innerY && event.y < m.innerY + m.innerH;
		if (inside && m.component.handleMouse) {
			return m.component.handleMouse({
				...event,
				x: event.x - m.innerX,
				y: event.y - m.innerY,
				width: m.innerW,
				height: m.innerH,
			}) ?? { handled: true, render: true };
		}
		return { handled: true, render: false };
	}
	if (v.isPresetsModalOpen()) { s.panelSelection = undefined; return v.presetsModal.handleMouse(event); }
	if (v.isSkillsModalOpen()) { s.panelSelection = undefined; return v.skillsModal.handleMouse(event); }
	if (v.taskboardHub.isAnyModalOpen()) { s.panelSelection = undefined; return { handled: true, render: v.taskboardHub.handleMouse(event) }; }
	if (v.taskboardHub.isDiffReviewActive()) {
		s.panelSelection = undefined;
		const handled = v.taskboardHub.handleMouse(event);
		if (!v.taskboardHub.isDiffReviewActive()) v.syncDiffFileIndexFromReview();
		return { handled: true, render: handled };
	}

	if (event.type === "wheel") {
		s.panelSelection = undefined;
		const delta = (event.wheelDelta ?? 0) > 0 ? 1 : -1;
		if (s.helpOpen) { s.helpScroll = Math.max(0, Math.min(s.lastHelpMaxScroll, s.helpScroll + delta * 3)); return { handled: true, render: true }; }
		if (s.threadPickerOpen) {
			const m = v.getThreadPickerMatches();
			if (m.length > 0) s.threadPickerIdx = clampIndex(s.threadPickerIdx + delta, m.length);
			return { handled: true, render: true };
		}
		if (s.quickJumpOpen) {
			const m = v.getQuickJumpMatches();
			if (m.length > 0) s.quickJumpIdx = clampIndex(s.quickJumpIdx + delta, m.length);
			return { handled: true, render: true };
		}
		if (s.forkModalOpen) return { handled: true, render: false };
		if (s.zenMode) { wheelOutput(v, delta, event); return { handled: true, render: true }; }
		if (s.layoutMeta.narrow) {
			wheelPane(v, s.activeFocus === "prompt" ? s.lastWorkspacePane : s.activeFocus, delta, event);
			return { handled: true, render: true };
		}
		const lm = s.layoutMeta;
		if (event.x >= lm.rightStartX) {
			if (s.activeFocus === "extensions" && !v.isExtensionsEffectivelyCollapsed()) {
				v.scrollExtensionInspector(s.extensionsTab === "mcp" ? delta : delta * 3);
			} else wheelOutput(v, delta, event);
			return { handled: true, render: true };
		}
		if (lm.threadsWidth > 6 && event.x < lm.threadsWidth && v.hasThreadTree()) {
			v.scrollThreadsViewport(delta * 3);
			return { handled: true, render: true };
		}
		if (event.x >= lm.midStartX && event.x < lm.rightStartX) {
			if (event.y >= lm.ckptStartY && event.y < lm.ckptEndY) {
				wheelPane(v, "checkpoints", delta, event);
				return { handled: true, render: true };
			}
			if (!v.isExtensionsEffectivelyCollapsed() && event.y >= lm.extStartY && event.y < lm.extEndY) {
				const items = v.getFilteredExtensions();
				if (items.length > 0) v.moveExtensionsCursor(items, delta);
				return { handled: true, render: true };
			}
		}
		return { handled: true, render: false };
	}

	if (event.button !== "left") return undefined;

	if (event.type === "press") {
		const hadSel = Boolean(s.panelSelection && getNormalizedSelection(s.panelSelection));
		const rect = findPanelRectAt(s.panelRects, event.x, event.y);
		s.panelSelection = rect
			? { rect, anchorX: event.x, anchorY: event.y, focusX: event.x, focusY: event.y, dragging: false }
			: undefined;
		return { handled: true, capture: true, render: hadSel };
	}
	if (event.type === "drag") {
		if (!s.panelSelection) return { handled: true, render: false };
		const clamped = clampToPanelRect(s.panelSelection.rect, event.x, event.y);
		s.panelSelection.focusX = clamped.x;
		s.panelSelection.focusY = clamped.y;
		s.panelSelection.dragging = true;
		return { handled: true, capture: true, render: true };
	}
	if (event.type === "release") {
		if (s.panelSelection?.dragging) {
			const clamped = clampToPanelRect(s.panelSelection.rect, event.x, event.y);
			s.panelSelection.focusX = clamped.x;
			s.panelSelection.focusY = clamped.y;
			s.panelSelection.dragging = false;
			const text = extractPanelSelectionText(s.lastRenderedScreen, s.panelSelection);
			if (text) v.copyTextWithToast(text);
			else s.panelSelection = undefined;
			return { handled: true, render: true };
		}
		const hadSel = Boolean(s.panelSelection && getNormalizedSelection(s.panelSelection));
		s.panelSelection = undefined;
		return { handled: true, render: hadSel };
	}
	if (event.type !== "click") return undefined;

	s.panelSelection = undefined;
	const clickedUrl = getOsc8LinkAtColumn(s.lastRenderedScreen[event.y] ?? "", event.x);
	if (clickedUrl && v.openLink(clickedUrl)) return { handled: true, render: true };
	const action = v.hitRegistry.hitTest(event.x, event.y);
	if (!action) return { handled: true, render: false };
	dispatchHitAction(v, action);
	return { handled: true, render: true };
}

export function dispatchHitAction(v: WorkspaceHost, action: HitRegion["action"]): void {
	const s = v.s;
	const toggleThreadPath = (sessionPath: string) => {
		if (s.collapsedThreadPaths.has(sessionPath)) s.collapsedThreadPaths.delete(sessionPath);
		else s.collapsedThreadPaths.add(sessionPath);
		v.callbacks.onThreadUiStateChange?.();
	};

	switch (action.type) {
		case "focus_pane":
			if (action.pane === "extensions") s.extInspectorFocused = false;
			v.focusPane(action.pane);
			return;
		case "focus_prompt": s.activeFocus = "prompt"; return;
		case "toggle_zen": v.callbacks.onToggleZen(); return;
		case "disable_lazypi": v.callbacks.onDisableLazyPi?.(); return;
		case "toggle_ext_collapse": v.focusPane("extensions"); return;
		case "select_ckpt_filter": v.focusPane("checkpoints"); v.selectCheckpointFilter(action.filter); return;
		case "select_ckpt": v.focusPane("checkpoints"); v.selectCheckpointById(action.id); return;
		case "select_thread_filter": v.focusPane("session"); v.setThreadFilter(action.filter); return;
		case "toggle_thread_collapse": v.focusPane("session"); toggleThreadPath(action.sessionPath); return;
		case "select_thread": {
			v.focusPane("session");
			const visible = v.getVisibleThreads();
			v.syncThreadCursor(visible);
			const idx = visible.findIndex((t) => t.sessionPath === action.sessionPath);
			if (idx < 0) return;
			const target = visible[idx]!;
			const activate = action.activate || s.threadCursor === idx;
			s.threadCursor = idx;
			s.selectedThreadPath = target.sessionPath;
			if (!activate) { s.outputScroll = 0; s.transcriptCursor = 0; return; }
			if (target.kind === "project") toggleThreadPath(target.sessionPath);
			else if (target.resolved) v.callbacks.onUnresolveThread?.(target);
			else v.activateThreadNode(target);
			return;
		}
		case "accept_thread_picker": {
			s.threadPickerOpen = false;
			const target = v.getAllThreads().find((t) => t.sessionPath === action.sessionPath);
			if (target) { if (target.resolved) v.callbacks.onUnresolveThread?.(target); else v.activateThreadNode(target); }
			return;
		}
		case "jump_attention_thread": handleStyleBThreadChord(v, "a"); return;
		case "select_fork": {
			v.focusPane("checkpoints");
			const target = (v.callbacks.getForkTree?.() ?? [])[action.index];
			if (!target) return;
			const activate = (action.activate || s.forkCursor === action.index) && !target.isCurrent && !target.isSynthetic && Boolean(target.path);
			s.forkCursor = action.index;
			if (activate) v.callbacks.onSwitchFork?.(target.path);
			else { s.outputScroll = 0; s.transcriptCursor = 0; }
			return;
		}
		case "select_ext_tab": v.selectExtensionsTab(action.tab); return;
		case "select_ext_row": {
			const wasOnHeader = s.selectedSkillGroup !== undefined;
			v.focusPane("extensions");
			s.extInspectorFocused = false;
			s.selectedSkillGroup = undefined;
			const shouldToggle = action.toggle || (!wasOnHeader && s.extCursor === action.index);
			s.extCursor = action.index;
			if (shouldToggle) v.toggleExtensionAt(action.index);
			return;
		}
		case "toggle_skill_group": v.focusPane("extensions"); s.extInspectorFocused = false; v.toggleSkillGroupCollapse(action.group, true); return;
		case "focus_ext_inspector": v.focusPane("extensions"); s.extInspectorFocused = true; return;
		case "toggle_skill_scope": v.focusPane("extensions"); v.toggleSkillScope(); return;
		case "toggle_skill_sort": v.focusPane("extensions"); v.toggleSkillSort(); return;
		case "toggle_all_skills": v.focusPane("extensions"); v.toggleAllSkills(); return;
		case "open_skills_modal": v.openSkillsModal({ tab: "add", scope: v.getSkillScope() === "project" ? "project" : "user" }); return;
		case "toggle_mcp_scope": v.focusPane("extensions"); v.toggleMcpScope(); return;
		case "select_mcp_tool": {
			v.focusPane("extensions");
			s.extInspectorFocused = true;
			s.mcpToolCursor = action.toolIndex;
			const srv = (v.extensions.getMcpServers?.() ?? []).find((x) => x.name === action.serverName);
			const tool = srv?.tools[action.toolIndex];
			const res = srv && tool && action.toggle ? v.extensions.toggleMcpTool?.(srv.name, tool.name) : undefined;
			if (res && srv && tool) {
				if ("ok" in res && !res.ok) v.showToast(res.message);
				else v.notifyPrefixMutation(res.message, `toggled MCP tool ${srv.name}:${tool.name}`);
			}
			return;
		}
		case "select_output_tab": v.focusPane("output"); v.setOutputTab(action.tab); return;
		case "select_context_tile":
			v.focusPane("output");
			if (action.zoom && s.contextSelectedIdx === action.index) v.drillIntoContextTile(action.index);
			else s.contextSelectedIdx = action.index;
			return;
		case "toggle_context_window_mode":
			v.focusPane("output");
			s.contextShowWindowFree = !s.contextShowWindowFree;
			if (s.contextDrillPath.length === 0) s.contextSelectedIdx = 0;
			v.syncContextItemsForInput();
			return;
		case "context_zoom_out": v.focusPane("output"); v.zoomOutContextTreemap(); return;
		case "select_transcript_line": {
			v.focusPane("output");
			s.pendingJumpToCheckpointId = undefined;
			const maxIdx = Math.max(0, s.lastOutputTotalLines - 1);
			s.transcriptCursor = clampIndex(action.lineIndex, s.lastOutputTotalLines);
			s.followLive = s.transcriptCursor >= maxIdx && (s.lastOutputMaxScroll === 0 || s.outputScroll >= s.lastOutputMaxScroll);
			v.syncCheckpointFromTranscriptScroll();
			return;
		}
		case "select_diff_scope":
			v.focusPane("output");
			s.diffScope = action.scope;
			s.diffFileIdx = 0;
			s.diffListScroll = 0;
			s.outputScroll = 0;
			s.diffSubFocus = "files";
			return;
		case "select_diff_file":
			v.focusPane("output");
			if (s.diffSubFocus === "files" && s.diffFileIdx === action.index) s.diffSubFocus = "diff";
			else { s.diffSubFocus = "files"; v.selectDiffFile(action.index); }
			return;
		case "focus_diff_subpane": v.focusPane("output"); s.diffSubFocus = action.subpane; return;
		case "toggle_tool": {
			const headerIdx = s.outputTab === "transcript" ? v.findToolHeaderLine(action.checkpointId, action.toolIndex) : -1;
			v.toggleToolExpandedById(action.checkpointId, action.toolIndex);
			if (s.outputTab === "transcript") {
				v.focusPane("output");
				s.pendingJumpToCheckpointId = undefined;
				s.followLive = false;
				const targetLine = headerIdx >= 0 && action.lineIndex !== undefined && action.lineIndex > headerIdx
					? headerIdx
					: (action.lineIndex ?? headerIdx);
				if (targetLine >= 0) {
					s.transcriptCursor = clampIndex(targetLine, s.lastOutputTotalLines);
					if (s.transcriptCursor < s.outputScroll) s.outputScroll = s.transcriptCursor;
				}
				v.syncCheckpointFromTranscriptScroll();
			}
			return;
		}
		case "jump_delta": v.jumpCheckpointDelta(action.delta); return;
		case "snap_live": { const latest = v.checkpoints.getLatest(); if (latest) v.selectCheckpointById(latest.id); s.followLive = true; return; }
		case "accept_autocomplete": v.prompt.acceptSuggestion(action.index); s.activeFocus = "prompt"; return;
		case "toggle_autocomplete_recall": v.toggleAutoRecallThread(); s.activeFocus = "prompt"; return;
		case "accept_quickjump": s.ckptFilter = "all"; v.selectCheckpointById(action.id); s.quickJumpOpen = false; v.focusPane("output"); return;
		case "focus_fork_field":
			if (s.forkModalOpen && s.forkModalMode !== "rename") { s.forkModalField = action.field; v.resetCursorBlink(); }
			return;
		case "set_fork_worktree":
			if (s.forkModalOpen && s.forkModalMode !== "rename") { s.forkModalField = "mode"; s.forkModalWorktree = action.worktree; v.resetCursorBlink(); }
			return;
		case "select_fork_dir":
			if (s.forkModalOpen && s.forkModalMode === "new-thread") {
				const chosen = s.forkDirMatches[action.index];
				if (chosen) {
					s.forkDir = { value: chosen, cursor: chosen.length, pasteBuffer: null };
					s.forkDirMatchIdx = action.index;
					v.refreshForkDirMatches();
					s.forkModalField = "dir";
					v.resetCursorBlink();
				}
			}
			return;
		case "noop": return;
		case "close_modal":
			s.forkModalOpen = false;
			s.quickJumpOpen = false;
			s.threadPickerOpen = false;
			s.helpOpen = false;
			s.helpScroll = 0;
			if (v.isPresetsModalOpen()) v.presetsModal.close();
			if (v.isSkillsModalOpen()) v.skillsModal.close();
			return;
		case "open_help": s.helpOpen = true; s.helpScroll = 0; return;
		case "open_quickjump": v.openQuickJump(); return;
		case "open_quota": v.openQuotaModal(); return;
		case "open_btw": v.openBtwOverlay(); return;
	}
}
