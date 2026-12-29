import assert from "node:assert/strict";
import test from "node:test";
import { visibleWidth } from "@earendil-works/pi-tui";
import { TaskboardHub } from "../extensions/lazypi/taskboard-hub.ts";
import type { ApplicablePreset, PresetSessionAdapter, PresetSessionState } from "../extensions/lazypi/preset-apply.ts";
import type { ProviderQuotaSnapshot } from "../extensions/lazypi/quota-tracker.ts";
import type { RemoteHostSnapshot } from "../extensions/lazypi/remote-herdr.ts";
import type { FileDiffRecord } from "../extensions/lazypi/types.ts";

const FORCED_RGB_BG_RE = /\x1b\[48;2;/;

function makeScreen(width: number, height: number): string[] {
	return Array.from({ length: height }, () => " ".repeat(width));
}

function makeSampleDiffFiles(): FileDiffRecord[] {
	return [
		{
			path: "src/app.ts",
			status: "M",
			added: 2,
			removed: 1,
			lines: [
				{ kind: "hunk", text: "@@ -10,3 +10,4 @@ function run()" },
				{ kind: "ctx", lineNo: 10, text: "const x = 1;" },
				{ kind: "del", lineNo: 11, text: "return x;" },
				{ kind: "add", lineNo: 11, text: "const y = x + 1;" },
				{ kind: "add", lineNo: 12, text: "return y;" },
			],
		},
	];
}

function makeSampleQuotaSnapshots(): ProviderQuotaSnapshot[] {
	return [
		{
			providerId: "claude",
			label: "Claude",
			state: "live",
			fetchedAt: Date.now(),
			windows: [
				{
					id: "5h",
					label: "5h",
					remainingPercent: 42,
					severity: "ok",
					resetsAt: Date.now() + 3600_000,
				},
			],
		},
	];
}

function makeSampleRemoteSnapshots(): RemoteHostSnapshot[] {
	return [
		{
			host: {
				id: "devbox",
				label: "DevBox",
				sshTarget: "dev@example.com",
				enabled: true,
			},
			state: "online",
			fetchedAt: Date.now(),
			sessions: [
				{
					id: "sess-1",
					hostId: "devbox",
					name: "worker-1",
					status: "working",
					cwd: "/srv/app",
					updatedAt: Date.now(),
				},
			],
		},
	];
}

function makeMockPresetAdapter(initial?: Partial<PresetSessionState>): {
	adapter: PresetSessionAdapter;
	state: PresetSessionState;
} {
	const state: PresetSessionState = {
		model: initial?.model ?? "anthropic/claude-sonnet-4",
		thinking: initial?.thinking ?? "medium",
		skills: [...(initial?.skills ?? ["core"])],
		visibleSkills: [...(initial?.visibleSkills ?? ["core"])],
		tools: [...(initial?.tools ?? ["read", "edit"])],
		mcpServers: [...(initial?.mcpServers ?? [])],
	};

	const adapter: PresetSessionAdapter = {
		getCurrentState: () => ({
			...state,
			skills: [...state.skills],
			visibleSkills: [...state.visibleSkills],
			tools: [...state.tools],
			mcpServers: [...state.mcpServers],
		}),
		setModel: (model) => {
			state.model = model;
		},
		setThinking: (thinking) => {
			state.thinking = thinking;
		},
		setSkillConfig: ({ skills, visibleSkills }) => {
			state.skills = [...skills];
			state.visibleSkills = [...visibleSkills];
		},
		setTools: (tools) => {
			state.tools = [...tools];
		},
		setMcpServers: (servers) => {
			state.mcpServers = [...servers];
		},
	};

	return { adapter, state };
}

test("Ctrl+P opens View Switcher in NAV mode and fuzzy dispatches to Quota modal", async () => {
	const hub = new TaskboardHub({
		getQuotaSnapshots: makeSampleQuotaSnapshots,
	});

	assert.equal(hub.isAnyModalOpen(), false);
	assert.equal(hub.handleKey("\x10"), true);
	assert.equal(hub.isAnyModalOpen(), true);
	assert.equal(hub.viewSwitcherModal.isOpen, true);

	// Type "quota" and press Enter
	for (const ch of "quota") {
		assert.equal(hub.handleKey(ch), true);
	}
	assert.equal(hub.handleKey("\r"), true);
	await new Promise((r) => setTimeout(r, 10));

	assert.equal(hub.viewSwitcherModal.isOpen, false);
	assert.equal(hub.isAnyModalOpen(), true);
	assert.equal(hub.quotaModal.isClosed(), false);

	// Esc closes Quota modal
	assert.equal(hub.handleKey("\x1b"), true);
	assert.equal(hub.isAnyModalOpen(), false);
});

test("dispatchSlashCommand handles all Taskboard commands and does NOT swallow unknown commands", async () => {
	const called: string[] = [];
	const hub = new TaskboardHub({
		onHandoff: (args) => {
			called.push(`handoff:${args ?? ""}`);
		},
		onEmacs: (args) => {
			called.push(`emacs:${args ?? ""}`);
		},
		getQuotaSnapshots: makeSampleQuotaSnapshots,
		getRemoteSnapshots: makeSampleRemoteSnapshots,
	});

	assert.equal(await hub.dispatchSlashCommand("/views"), true);
	assert.equal(hub.viewSwitcherModal.isOpen, true);
	hub.closeAllModals();

	assert.equal(await hub.dispatchSlashCommand("/kanban"), true);
	assert.equal(hub.isAnyModalOpen(), true);
	hub.closeAllModals();

	assert.equal(await hub.dispatchSlashCommand("/workflows"), true);
	assert.equal(hub.isAnyModalOpen(), true);
	hub.closeAllModals();

	assert.equal(await hub.dispatchSlashCommand("/quota"), true);
	assert.equal(hub.isAnyModalOpen(), true);
	hub.closeAllModals();

	assert.equal(await hub.dispatchSlashCommand("/remote"), true);
	assert.equal(hub.isAnyModalOpen(), true);
	hub.closeAllModals();

	assert.equal(await hub.dispatchSlashCommand("/review"), true);
	assert.equal(hub.isDiffReviewActive(), true);
	assert.equal(await hub.dispatchSlashCommand("/review"), true);
	assert.equal(hub.isDiffReviewActive(), false);

	assert.equal(await hub.dispatchSlashCommand("/handoff focus on tests"), true);
	assert.equal(await hub.dispatchSlashCommand("/emacs status"), true);
	assert.deepEqual(called, ["handoff:focus on tests", "emacs:status"]);

	// Unknown Pi commands must NOT be swallowed
	assert.equal(await hub.dispatchSlashCommand("/foo bar"), false);
	assert.equal(await hub.dispatchSlashCommand("/model"), false);
	assert.equal(await hub.dispatchSlashCommand("plain text"), false);
});

test("Diff Review toggle, comment, and batch submit invokes onSubmitPrompt", async () => {
	const submitted: string[] = [];
	const files = makeSampleDiffFiles();
	const hub = new TaskboardHub({
		getDiffFiles: () => files,
		onSubmitPrompt: (prompt) => {
			submitted.push(prompt);
		},
	});

	assert.equal(hub.toggleDiffReview(files), true);
	assert.equal(hub.isDiffReviewActive(), true);
	assert.equal(hub.overlayHost.isOutputModeActive("diff-review"), true);

	// Open composer ('c'), type comment, save (Ctrl+S or Enter? Let's use controller API + key 'S')
	assert.equal(hub.diffReview.openComposer(), true);
	hub.handleKey("F");
	hub.handleKey("i");
	hub.handleKey("x");
	assert.ok(hub.diffReview.saveComposer());

	// Press 'S' to submit batch
	assert.equal(hub.handleKey("S"), true);
	assert.equal(submitted.length, 1);
	assert.match(submitted[0]!, /src\/app\.ts/);
	assert.match(submitted[0]!, /Fix/);

	// Render diff review viewport & click [Esc] exit hit region
	const rendered = hub.renderDiffReview(files, 80, 20, 2, 3);
	assert.ok(rendered.lines.length > 0);
	const exitHit = rendered.hitRegions.find((r) => r.action.type === "exit_review");
	assert.ok(exitHit, "expected exit_review hit region");
	assert.equal(
		hub.handleMouse({
			type: "press",
			button: "left",
			x: exitHit!.x,
			y: exitHit!.y,
			shift: false,
			alt: false,
			ctrl: false,
		}),
		true,
	);
	assert.equal(hub.isDiffReviewActive(), false);
});

test("/btw opens side chat, streams answer, and dismisses cleanly", async () => {
	let receivedCtx = false;
	const hub = new TaskboardHub({
		getBtwContext: () => ({
			cwd: "/tmp/proj",
			messages: [{ role: "user", content: "Hello" }],
		}),
		btwAskFn: async ({ question, contextSnapshot, onDelta }) => {
			receivedCtx = contextSnapshot.cwd === "/tmp/proj";
			onDelta?.(`Answer to: ${question}`);
			return `Answer to: ${question}`;
		},
	});

	assert.equal(await hub.dispatchSlashCommand("/btw what is x?"), true);
	assert.equal(hub.isAnyModalOpen(), true);
	assert.equal(hub.btwOverlay.isOpen(), true);

	await new Promise((r) => setTimeout(r, 20));
	assert.equal(receivedCtx, true);
	assert.equal(hub.btwOverlay.getState().turns.length, 1);
	assert.match(hub.btwOverlay.getState().turns[0]!.answer, /Answer to: what is x?/);

	// Esc hides modal cleanly
	assert.equal(hub.handleKey("\x1b"), true);
	assert.equal(hub.isAnyModalOpen(), false);
});

test("/btw keeps running in background after Esc or closeAllModals and exposes status bar badge & toast", async () => {
	let finishStream: (() => void) | undefined;
	const toasts: string[] = [];
	const hub = new TaskboardHub({
		showToast: (msg) => toasts.push(msg),
		btwAskFn: async ({ onDelta, signal }) => {
			onDelta("Part 1 ");
			await new Promise<void>((resolve) => {
				finishStream = () => {
					if (!signal.aborted) onDelta("Part 2");
					resolve();
				};
			});
			return "Part 1 Part 2";
		},
	});

	hub.openBtw("slow background question");
	assert.equal(hub.btwOverlay.isOpen(), true);
	assert.equal(hub.btwOverlay.isStreaming(), true);

	// Esc closes panel without aborting background stream
	assert.equal(hub.handleKey("\x1b"), true);
	assert.equal(hub.isAnyModalOpen(), false);
	assert.equal(hub.btwOverlay.isStreaming(), true);
	const strip = (s: string) => s.replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, "");
	assert.match(strip(hub.getBtwBackgroundBadge(0)), /\/btw/);

	// Switching to another modal (closeAllModals) also preserves background stream
	hub.openViewSwitcher();
	assert.equal(hub.btwOverlay.isStreaming(), true);
	hub.closeAllModals();

	// Complete in background -> toast fires and ready badge appears
	finishStream?.();
	await new Promise((r) => setTimeout(r, 10));
	assert.equal(hub.btwOverlay.isStreaming(), false);
	assert.equal(hub.btwOverlay.hasUnreadBackgroundResult(), true);
	assert.match(strip(hub.getBtwBackgroundBadge(0)), /\/btw ready/);
	assert.ok(toasts.some((t) => t.includes("/btw ready")));
	assert.equal(hub.btwOverlay.getState().turns[0]!.answer, "Part 1 Part 2");
});

test("/apply-preset applies and reverts preset and updates status bar badge", async () => {
	const { adapter, state } = makeMockPresetAdapter();
	const presets: ApplicablePreset[] = [
		{
			name: "fast",
			model: "openai/gpt-4o-mini",
			thinking: "low",
			skills: ["core"],
			tools: ["read"],
			mcpServers: [],
		},
	];
	const messages: string[] = [];
	const hub = new TaskboardHub({
		getPresetAdapter: () => adapter,
		getPresets: () => presets,
		getQuotaSnapshots: makeSampleQuotaSnapshots,
		onStatusMessage: (m) => messages.push(m),
	});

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
});

test("compositeActiveModal stays within bounds, strips forced RGB backgrounds, and supports mouse hit-testing", () => {
	const hub = new TaskboardHub({
		getQuotaSnapshots: makeSampleQuotaSnapshots,
		getRemoteSnapshots: makeSampleRemoteSnapshots,
	});

	const openers: Array<[string, () => void]> = [
		["view-switcher", () => hub.openViewSwitcher()],
		["org-kanban", () => hub.openOrgKanban()],
		["btw", () => hub.openBtw()],
		["workflows", () => hub.openWorkflows()],
		["quota", () => hub.openQuota()],
		["remote", () => hub.openRemote()],
	];

	for (const [name, open] of openers) {
		open();
		assert.equal(hub.isAnyModalOpen(), true, `${name} should be open`);
		const screen = makeScreen(90, 28);
		hub.compositeActiveModal(screen, 90, 28);
		assert.equal(screen.length, 28, `${name} screen height preserved`);
		for (const line of screen) {
			assert.equal(FORCED_RGB_BG_RE.test(line), false, `${name} must have zero forced RGB bg`);
			assert.ok(visibleWidth(line) <= 90, `${name} line width <= 90`);
		}
		hub.closeAllModals();
	}

	// Mouse hit-testing on View Switcher close button
	hub.openViewSwitcher();
	const screen = makeScreen(90, 28);
	hub.compositeActiveModal(screen, 90, 28);
	const boxW = Math.floor(90 * 0.84);
	const boxH = Math.floor(28 * 0.8);
	const xOffset = Math.floor((90 - boxW) / 2);
	const yOffset = Math.floor((28 - boxH) / 2);
	// Click near top-right "Esc" label on border row
	const clicked = hub.handleMouse({
		type: "press",
		button: "left",
		x: xOffset + boxW - 4,
		y: yOffset,
		shift: false,
		alt: false,
		ctrl: false,
	});
	assert.equal(clicked, true);
	assert.equal(hub.isAnyModalOpen(), false);
});

test("ViewOverlayHost badges render non-empty titles and handleEscape closes active modal without recursing", () => {
	const hub = new TaskboardHub({
		getQuotaSnapshots: makeSampleQuotaSnapshots,
		getDiffFiles: makeSampleDiffFiles,
	});

	hub.openQuota();
	const quotaExtras = hub.getStatusBarExtras(80);
	assert.match(quotaExtras, /\[Quota\]/);
	assert.doesNotMatch(quotaExtras, /\[\]/);

	const escRes = hub.overlayHost.handleEscape();
	assert.equal(escRes.consumed, true);
	assert.equal(hub.isAnyModalOpen(), false);
	assert.equal(hub.quotaModal.isClosed(), true);

	hub.toggleDiffReview();
	const reviewExtras = hub.getStatusBarExtras(80);
	assert.match(reviewExtras, /\[4:Review\]/);
	assert.doesNotMatch(reviewExtras, /\[4:\]/);

	const reviewEsc = hub.overlayHost.handleEscape();
	assert.equal(reviewEsc.consumed, true);
	assert.equal(hub.isDiffReviewActive(), false);
});

test("/btw handles wheel scrolling via TuiMouseEvent wheelDelta", async () => {
	const hub = new TaskboardHub({
		btwAskFn: async () => Array.from({ length: 40 }, (_, i) => `Line ${i + 1}`).join("\n"),
	});

	hub.openBtw("scroll test");
	await new Promise((r) => setTimeout(r, 20));
	hub.btwOverlay.render(80, 14);

	assert.equal(
		hub.handleMouse({
			type: "wheel",
			button: "none",
			wheelDelta: 1,
			x: 10,
			y: 5,
			shift: false,
			alt: false,
			ctrl: false,
		}),
		true,
	);
	const afterDown = hub.btwOverlay.getState().scrollOffset;
	assert.ok(afterDown > 0, `expected scrollOffset > 0 after wheelDelta > 0, got ${afterDown}`);

	assert.equal(
		hub.handleMouse({
			type: "wheel",
			button: "none",
			wheelDelta: -1,
			x: 10,
			y: 5,
			shift: false,
			alt: false,
			ctrl: false,
		}),
		true,
	);
	assert.ok(hub.btwOverlay.getState().scrollOffset < afterDown);
	hub.closeAllModals();
});

test("Diff Review S marks comments sent so pressing S twice does not double-submit", async () => {
	const submitted: string[] = [];
	const files = makeSampleDiffFiles();
	const hub = new TaskboardHub({
		getDiffFiles: () => files,
		onSubmitPrompt: (prompt) => {
			submitted.push(prompt);
		},
	});

	hub.toggleDiffReview(files);
	assert.equal(hub.diffReview.openComposer(), true);
	hub.handleKey("O");
	hub.handleKey("k");
	assert.ok(hub.diffReview.saveComposer());

	assert.equal(hub.handleKey("S"), true);
	assert.equal(submitted.length, 1);

	// Second press of S should NOT double-submit
	assert.equal(hub.handleKey("S"), true);
	assert.equal(submitted.length, 1);
});

test("dispatchSlashCommand supports viewSwitcherRegistry aliases and does not swallow unwired /handoff", async () => {
	const { adapter } = makeMockPresetAdapter();
	const presets: ApplicablePreset[] = [
		{
			name: "fast",
			model: "openai/gpt-4o-mini",
			thinking: "low",
			skills: ["core"],
			tools: ["read"],
			mcpServers: [],
		},
	];
	const hub = new TaskboardHub({
		getQuotaSnapshots: makeSampleQuotaSnapshots,
		getPresetAdapter: () => adapter,
		getPresets: () => presets,
	});

	// Unwired /handoff must NOT be swallowed
	assert.equal(await hub.dispatchSlashCommand("/handoff"), false);

	// Aliases via viewSwitcherRegistry
	assert.equal(await hub.dispatchSlashCommand("/board"), true);
	assert.equal(hub.isAnyModalOpen(), true);
	hub.closeAllModals();

	assert.equal(await hub.dispatchSlashCommand("/usage"), true);
	assert.equal(hub.isAnyModalOpen(), true);
	hub.closeAllModals();
	assert.equal(hub.quotaModal.isClosed(), true);

	assert.equal(await hub.dispatchSlashCommand("/aside hello"), true);
	assert.equal(hub.btwOverlay.isOpen(), true);
	hub.closeAllModals();

	assert.equal(await hub.dispatchSlashCommand("/wf"), true);
	assert.equal(hub.isAnyModalOpen(), true);
	hub.closeAllModals();

	assert.equal(await hub.dispatchSlashCommand("/preset-apply fast"), true);
	assert.equal(hub.presetApplyManager.isActive(), true);
});

test("Diff Review switches scopes via 's' and mouse click while preserving active file when present", () => {
	const sharedFile: FileDiffRecord = {
		path: "src/shared.ts",
		status: "M",
		added: 1,
		removed: 0,
		lines: [
			{ kind: "hunk", text: "@@ -1,1 +1,2 @@" },
			{ kind: "ctx", text: " const a = 1;" },
			{ kind: "add", text: "+const b = 2;" },
		],
	};
	const allOnlyFile: FileDiffRecord = {
		path: "src/extra.ts",
		status: "A",
		added: 1,
		removed: 0,
		lines: [
			{ kind: "hunk", text: "@@ -0,0 +1,1 @@" },
			{ kind: "add", text: "+export const extra = true;" },
		],
	};
	let scope: "checkpoint" | "all" = "checkpoint";
	const getFiles = () => (scope === "checkpoint" ? [sharedFile] : [allOnlyFile, sharedFile]);
	const hub = new TaskboardHub({
		getDiffFiles: getFiles,
		getDiffScopeInfo: () => ({
			scope,
			checkpointLabel: "c02",
			checkpointCount: 1,
			allCount: 2,
		}),
		onToggleDiffScope: (target) => {
			scope = target ?? (scope === "checkpoint" ? "all" : "checkpoint");
			return getFiles();
		},
	});

	hub.toggleDiffReview(getFiles(), "src/shared.ts");
	const ckptRender = hub.renderDiffReview(getFiles(), 110, 14, 0, 0);
	assert.ok(ckptRender.lines.join("\n").includes("c02 (1)"));
	assert.equal(hub.diffReview.getState().filePath, "src/shared.ts");

	// Press 's' to switch to "all" scope — keeps src/shared.ts active while loading all 2 files
	assert.equal(hub.handleKey("s"), true);
	assert.equal(scope, "all");
	assert.equal(hub.diffReview.getFiles().length, 2);
	assert.equal(hub.diffReview.getState().filePath, "src/shared.ts");

	const allRender = hub.renderDiffReview(getFiles(), 110, 14, 0, 0);
	assert.ok(allRender.lines.join("\n").includes("All (2)"));
	const scopeHit = allRender.hitRegions.find((r) => r.action.type === "toggle_scope");
	assert.ok(scopeHit, "Rendered Diff Review must include clickable toggle_scope hit region");

	// Clicking the scope badge switches back to checkpoint scope
	assert.equal(
		hub.handleMouse({
			type: "press",
			button: "left",
			x: scopeHit!.x,
			y: scopeHit!.y,
			shift: false,
			alt: false,
			ctrl: false,
		}),
		true,
	);
	assert.equal(scope, "checkpoint");
	assert.equal(hub.diffReview.getFiles().length, 1);
});

test("compositeActiveModal dims and desaturates the background workspace while keeping modal colors crisp", () => {
	const hub = new TaskboardHub({ getQuotaSnapshots: makeSampleQuotaSnapshots });
	hub.openQuota();
	const width = 100;
	const height = 24;
	const screen = Array.from({ length: height }, () =>
		`\x1b[32m\x1b[1m${"G".repeat(50)}\x1b[0m\x1b[31m${"R".repeat(50)}\x1b[0m`,
	);
	hub.compositeActiveModal(screen, width, height);

	// Top row (outside centered modal) must be desaturated & dimmed (\x1b[2;90m) with bright green/red stripped
	assert.ok(screen[0]!.startsWith("\x1b[2;90m"), "Backdrop row outside modal should be dimmed & desaturated");
	assert.equal(screen[0]!.includes("\x1b[32m"), false, "Backdrop row must strip bright green foreground");
	assert.equal(screen[0]!.includes("\x1b[31m"), false, "Backdrop row must strip bright red foreground");

	// Every row preserves exact width and emits zero forced RGB backgrounds
	for (const line of screen) {
		assert.equal(visibleWidth(line), width);
		assert.equal(FORCED_RGB_BG_RE.test(line), false);
	}
	hub.closeAllModals();
});

