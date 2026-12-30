import assert from "node:assert/strict";
import test from "node:test";
import { visibleWidth } from "@earendil-works/pi-tui";
import type { ApplicablePreset, PresetSessionAdapter, PresetSessionState } from "../extensions/lazypi/preset-apply.ts";
import type { ProviderQuotaSnapshot } from "../extensions/lazypi/quota-tracker.ts";
import type { RemoteHostSnapshot } from "../extensions/lazypi/remote-herdr.ts";
import { TaskboardHub } from "../extensions/lazypi/taskboard-hub.ts";
import type { FileDiffRecord } from "../extensions/lazypi/types.ts";
import { assertNoForcedRgb, assertViewportBounds, stripAnsi, waitFor } from "./test-helpers.ts";

const makeScreen = (w: number, h: number) => Array.from({ length: h }, () => " ".repeat(w));
const mouse = (overrides: Record<string, unknown>) => ({
	type: "press" as const, button: "left" as const, x: 0, y: 0, shift: false, alt: false, ctrl: false, ...overrides,
});
const sampleDiffFiles = (): FileDiffRecord[] => [{
	path: "src/app.ts", status: "M", added: 2, removed: 1,
	lines: [
		{ kind: "hunk", text: "@@ -10,3 +10,4 @@ function run()" },
		{ kind: "ctx", lineNo: 10, text: "const x = 1;" },
		{ kind: "del", lineNo: 11, text: "return x;" },
		{ kind: "add", lineNo: 11, text: "const y = x + 1;" },
		{ kind: "add", lineNo: 12, text: "return y;" },
	],
}];
const sampleQuotas = (): ProviderQuotaSnapshot[] => [{
	providerId: "claude", label: "Claude", state: "live", fetchedAt: Date.now(),
	windows: [{ id: "5h", label: "5h", remainingPercent: 42, severity: "ok", resetsAt: Date.now() + 3600_000 }],
}];
const sampleRemotes = (): RemoteHostSnapshot[] => [{
	host: { id: "devbox", label: "DevBox", sshTarget: "dev@example.com", enabled: true },
	state: "online", fetchedAt: Date.now(),
	sessions: [{ id: "sess-1", hostId: "devbox", name: "worker-1", status: "working", cwd: "/srv/app", updatedAt: Date.now() }],
}];
const fastPreset: ApplicablePreset = {
	name: "fast", model: "openai/gpt-4o-mini", thinking: "low", skills: ["core"], tools: ["read"], mcpServers: [],
};
const makeAdapter = (initial?: Partial<PresetSessionState>) => {
	const state: PresetSessionState = {
		model: initial?.model ?? "anthropic/claude-sonnet-4",
		thinking: initial?.thinking ?? "medium",
		skills: [...(initial?.skills ?? ["core"])],
		visibleSkills: [...(initial?.visibleSkills ?? ["core"])],
		tools: [...(initial?.tools ?? ["read", "edit"])],
		mcpServers: [...(initial?.mcpServers ?? [])],
	};
	const adapter: PresetSessionAdapter = {
		getCurrentState: () => ({ ...state, skills: [...state.skills], visibleSkills: [...state.visibleSkills], tools: [...state.tools], mcpServers: [...state.mcpServers] }),
		setModel: (model) => { state.model = model; },
		setThinking: (thinking) => { state.thinking = thinking; },
		setSkillConfig: ({ skills, visibleSkills }) => { state.skills = [...skills]; state.visibleSkills = [...visibleSkills]; },
		setTools: (tools) => { state.tools = [...tools]; },
		setMcpServers: (servers) => { state.mcpServers = [...servers]; },
	};
	return { adapter, state };
};

test("Ctrl+P View Switcher dispatches to Quota and slash commands/aliases route cleanly", async () => {
	const called: string[] = [];
	const { adapter, state } = makeAdapter();
	const messages: string[] = [];
	const hub = new TaskboardHub({
		onHandoff: (args) => { called.push(`handoff:${args ?? ""}`); },
		onEmacs: (args) => { called.push(`emacs:${args ?? ""}`); },
		getPresetAdapter: () => adapter,
		getPresets: () => [fastPreset],
		getQuotaSnapshots: sampleQuotas,
		getRemoteSnapshots: sampleRemotes,
		onStatusMessage: (m) => messages.push(m),
	});

	assert.equal(hub.isAnyModalOpen(), false);
	assert.equal(hub.handleKey("\x10"), true);
	assert.equal(hub.viewSwitcherModal.isOpen, true);
	for (const ch of "quota") assert.equal(hub.handleKey(ch), true);
	assert.equal(hub.handleKey("\r"), true);
	await waitFor(() => !hub.viewSwitcherModal.isOpen && !hub.quotaModal.isClosed());
	assert.equal(hub.isAnyModalOpen(), true);
	assert.equal(hub.handleKey("\x1b"), true);
	assert.equal(hub.isAnyModalOpen(), false);

	for (const cmd of ["/views", "/kanban", "/workflows", "/quota", "/remote", "/board", "/usage", "/wf"]) {
		assert.equal(await hub.dispatchSlashCommand(cmd), true, cmd);
		assert.equal(hub.isAnyModalOpen(), true, cmd);
		if (cmd === "/views") assert.equal(hub.viewSwitcherModal.isOpen, true);
		hub.closeAllModals();
		if (cmd === "/usage") assert.equal(hub.quotaModal.isClosed(), true);
	}
	assert.equal(await hub.dispatchSlashCommand("/aside hello"), true);
	assert.equal(hub.btwOverlay.isOpen(), true);
	hub.closeAllModals();

	assert.equal(await hub.dispatchSlashCommand("/review"), true);
	assert.equal(hub.isDiffReviewActive(), true);
	assert.equal(await hub.dispatchSlashCommand("/review"), true);
	assert.equal(hub.isDiffReviewActive(), false);

	assert.equal(await hub.dispatchSlashCommand("/handoff focus on tests"), true);
	assert.equal(await hub.dispatchSlashCommand("/emacs status"), true);
	assert.deepEqual(called, ["handoff:focus on tests", "emacs:status"]);
	for (const unknown of ["/foo bar", "/model", "plain text"]) {
		assert.equal(await hub.dispatchSlashCommand(unknown), false, unknown);
	}

	assert.equal(await hub.dispatchSlashCommand("/apply-preset fast"), true);
	assert.equal(hub.presetApplyManager.isActive(), true);
	assert.equal(state.model, "openai/gpt-4o-mini");
	assert.ok(messages.length >= 1);
	const extras = hub.getStatusBarExtras(60);
	assert.ok(visibleWidth(extras) <= 60);
	assert.match(extras, /fast/);
	assert.match(extras, /Claude/);
	assert.equal(await hub.dispatchSlashCommand("/apply-preset --revert"), true);
	assert.equal(hub.presetApplyManager.isActive(), false);
	assert.equal(state.model, "anthropic/claude-sonnet-4");

	const partialHub = new TaskboardHub({ getQuotaSnapshots: sampleQuotas, getPresetAdapter: () => adapter, getPresets: () => [fastPreset] });
	assert.equal(await partialHub.dispatchSlashCommand("/handoff"), false);
	assert.equal(await partialHub.dispatchSlashCommand("/preset-apply fast"), true);
	assert.equal(partialHub.presetApplyManager.isActive(), true);
});

test("Diff Review toggles, submits once (no double-submit), exits via mouse, and switches scopes", () => {
	const submitted: string[] = [];
	const files = sampleDiffFiles();
	const hub = new TaskboardHub({ getDiffFiles: () => files, onSubmitPrompt: (p) => { submitted.push(p); } });
	assert.equal(hub.toggleDiffReview(files), true);
	assert.equal(hub.isDiffReviewActive(), true);
	assert.equal(hub.overlayHost.isOutputModeActive("diff-review"), true);
	assert.equal(hub.diffReview.openComposer(), true);
	for (const k of ["F", "i", "x"]) hub.handleKey(k);
	assert.ok(hub.diffReview.saveComposer());
	assert.equal(hub.handleKey("S"), true);
	assert.equal(submitted.length, 1);
	assert.match(submitted[0]!, /src\/app\.ts/);
	assert.match(submitted[0]!, /Fix/);
	assert.equal(hub.handleKey("S"), true);
	assert.equal(submitted.length, 1);

	const rendered = hub.renderDiffReview(files, 80, 20, 2, 3);
	const exitHit = rendered.hitRegions.find((r) => r.action.type === "exit_review")!;
	assert.ok(exitHit);
	assert.equal(hub.handleMouse(mouse({ x: exitHit.x, y: exitHit.y })), true);
	assert.equal(hub.isDiffReviewActive(), false);

	const sharedFile: FileDiffRecord = {
		path: "src/shared.ts", status: "M", added: 1, removed: 0,
		lines: [{ kind: "hunk", text: "@@ -1,1 +1,2 @@" }, { kind: "ctx", text: " const a = 1;" }, { kind: "add", text: "+const b = 2;" }],
	};
	const allOnlyFile: FileDiffRecord = {
		path: "src/extra.ts", status: "A", added: 1, removed: 0,
		lines: [{ kind: "hunk", text: "@@ -0,0 +1,1 @@" }, { kind: "add", text: "+export const extra = true;" }],
	};
	let scope: "checkpoint" | "all" = "checkpoint";
	const getFiles = () => (scope === "checkpoint" ? [sharedFile] : [allOnlyFile, sharedFile]);
	const scopedHub = new TaskboardHub({
		getDiffFiles: getFiles,
		getDiffScopeInfo: () => ({ scope, checkpointLabel: "c02", checkpointCount: 1, allCount: 2 }),
		onToggleDiffScope: (target) => { scope = target ?? (scope === "checkpoint" ? "all" : "checkpoint"); return getFiles(); },
	});
	scopedHub.toggleDiffReview(getFiles(), "src/shared.ts");
	assert.ok(scopedHub.renderDiffReview(getFiles(), 110, 14, 0, 0).lines.join("\n").includes("c02 (1)"));
	assert.equal(scopedHub.handleKey("s"), true);
	assert.deepEqual([scope, scopedHub.diffReview.getFiles().length, scopedHub.diffReview.getState().filePath], ["all", 2, "src/shared.ts"]);
	const allRender = scopedHub.renderDiffReview(getFiles(), 110, 14, 0, 0);
	assert.ok(allRender.lines.join("\n").includes("All (2)"));
	const scopeHit = allRender.hitRegions.find((r) => r.action.type === "toggle_scope")!;
	assert.ok(scopeHit);
	assert.equal(scopedHub.handleMouse(mouse({ x: scopeHit.x, y: scopeHit.y })), true);
	assert.deepEqual([scope, scopedHub.diffReview.getFiles().length], ["checkpoint", 1]);
});

test("/btw streams, runs in background with badge & toast, dismisses on Esc, and handles wheel scroll", async () => {
	let receivedCtx = false;
	let finishStream: (() => void) | undefined;
	const toasts: string[] = [];
	const hub = new TaskboardHub({
		getBtwContext: () => ({ cwd: "/tmp/proj", messages: [{ role: "user", content: "Hello" }] }),
		showToast: (msg) => toasts.push(msg),
		btwAskFn: async ({ question, contextSnapshot, onDelta, signal }) => {
			receivedCtx = contextSnapshot.cwd === "/tmp/proj";
			if (question === "scroll test") return Array.from({ length: 40 }, (_, i) => `Line ${i + 1}`).join("\n");
			if (question === "slow background question") {
				onDelta("Part 1 ");
				await new Promise<void>((resolve) => { finishStream = () => { if (!signal.aborted) onDelta("Part 2"); resolve(); }; });
				return "Part 1 Part 2";
			}
			onDelta?.(`Answer to: ${question}`);
			return `Answer to: ${question}`;
		},
	});

	assert.equal(await hub.dispatchSlashCommand("/btw what is x?"), true);
	await waitFor(() => hub.btwOverlay.getState().turns.length === 1 && !hub.btwOverlay.isStreaming());
	assert.equal(receivedCtx, true);
	assert.match(hub.btwOverlay.getState().turns[0]!.answer, /Answer to: what is x\?/);
	assert.equal(hub.handleKey("\x1b"), true);
	assert.equal(hub.isAnyModalOpen(), false);

	hub.openBtw("slow background question");
	assert.equal(hub.btwOverlay.isStreaming(), true);
	assert.equal(hub.handleKey("\x1b"), true);
	assert.equal(hub.btwOverlay.isStreaming(), true);
	assert.match(stripAnsi(hub.getBtwBackgroundBadge(0)), /\/btw/);
	hub.openViewSwitcher();
	assert.equal(hub.btwOverlay.isStreaming(), true);
	hub.closeAllModals();
	finishStream?.();
	await waitFor(() => !hub.btwOverlay.isStreaming() && hub.btwOverlay.hasUnreadBackgroundResult());
	assert.match(stripAnsi(hub.getBtwBackgroundBadge(0)), /\/btw ready/);
	assert.ok(toasts.some((t) => t.includes("/btw ready")));
	assert.equal(hub.btwOverlay.getState().turns.at(-1)!.answer, "Part 1 Part 2");

	hub.openBtw("scroll test");
	await waitFor(() => !hub.btwOverlay.isStreaming());
	hub.btwOverlay.render(80, 14);
	assert.equal(hub.handleMouse(mouse({ type: "wheel", button: "none", wheelDelta: 1, x: 10, y: 5 })), true);
	const afterDown = hub.btwOverlay.getState().scrollOffset;
	assert.ok(afterDown > 0);
	assert.equal(hub.handleMouse(mouse({ type: "wheel", button: "none", wheelDelta: -1, x: 10, y: 5 })), true);
	assert.ok(hub.btwOverlay.getState().scrollOffset < afterDown);
	hub.closeAllModals();
});

test("compositeActiveModal stays bounded, dims backdrop, hit-tests mouse, and ViewOverlayHost unwinds cleanly", () => {
	const hub = new TaskboardHub({ getQuotaSnapshots: sampleQuotas, getRemoteSnapshots: sampleRemotes, getDiffFiles: sampleDiffFiles });
	for (const [name, open] of [
		["view-switcher", () => hub.openViewSwitcher()],
		["org-kanban", () => hub.openOrgKanban()],
		["btw", () => hub.openBtw()],
		["workflows", () => hub.openWorkflows()],
		["quota", () => hub.openQuota()],
		["remote", () => hub.openRemote()],
	] as const) {
		open();
		assert.equal(hub.isAnyModalOpen(), true, name);
		const screen = makeScreen(90, 28);
		hub.compositeActiveModal(screen, 90, 28);
		assertViewportBounds(screen, 90, 28, name);
		assertNoForcedRgb(screen, name);
		hub.closeAllModals();
	}

	hub.openViewSwitcher();
	const screen = makeScreen(90, 28);
	hub.compositeActiveModal(screen, 90, 28);
	const boxW = Math.floor(90 * 0.84);
	const boxH = Math.floor(28 * 0.8);
	assert.equal(hub.handleMouse(mouse({ x: Math.floor((90 - boxW) / 2) + boxW - 4, y: Math.floor((28 - boxH) / 2) })), true);
	assert.equal(hub.isAnyModalOpen(), false);

	hub.openQuota();
	const dimScreen = Array.from({ length: 24 }, () => `\x1b[32m\x1b[1m${"G".repeat(50)}\x1b[0m\x1b[31m${"R".repeat(50)}\x1b[0m`);
	hub.compositeActiveModal(dimScreen, 100, 24);
	assert.ok(dimScreen[0]!.startsWith("\x1b[2;90m"));
	assert.equal(dimScreen[0]!.includes("\x1b[32m") || dimScreen[0]!.includes("\x1b[31m"), false);
	for (const line of dimScreen) assert.equal(visibleWidth(line), 100);
	assertNoForcedRgb(dimScreen, "backdrop");
	hub.closeAllModals();

	hub.openQuota();
	const quotaExtras = hub.getStatusBarExtras(80);
	assert.match(quotaExtras, /\[Quota\]/);
	assert.doesNotMatch(quotaExtras, /\[\]/);
	assert.equal(hub.overlayHost.handleEscape().consumed, true);
	assert.deepEqual([hub.isAnyModalOpen(), hub.quotaModal.isClosed()], [false, true]);
	hub.toggleDiffReview();
	const reviewExtras = hub.getStatusBarExtras(80);
	assert.match(reviewExtras, /\[4:Review\]/);
	assert.doesNotMatch(reviewExtras, /\[4:\]/);
	assert.equal(hub.overlayHost.handleEscape().consumed, true);
	assert.equal(hub.isDiffReviewActive(), false);
});
