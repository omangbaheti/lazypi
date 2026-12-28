import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { CheckpointStore } from "../extensions/lazypi/checkpoints.ts";
import { FuzzyCommandEngine } from "../extensions/lazypi/fuzzy-commands.ts";
import lazypi from "../extensions/lazypi/index.ts";
import { loadLazyPiConfig, saveLazyPiConfig } from "../extensions/lazypi/persistence.ts";
import { formatPromptForDisplay } from "../extensions/lazypi/skill-tags.ts";
import {
	buildThreadTagEntries,
	expandThreadTagMentions,
	parseThreadTagMentions,
	searchThreadTagSuggestions,
} from "../extensions/lazypi/thread-tags.ts";
import type { ThreadNode } from "../extensions/lazypi/types.ts";
import { LazyPiWorkspaceView } from "../extensions/lazypi/workspace-view.ts";

const stripAnsi = (s: string) => s.replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, "").replace(/\x1b_pi:[^\x07]*\x07/g, "");

function makeSampleThreads(): ThreadNode[] {
	const now = Date.now();
	return [
		{
			id: "proj-ai",
			sessionPath: "project:/work/AIAgent",
			kind: "project",
			name: "AIAgent",
			status: "idle",
			resolved: false,
			cwd: "/work/AIAgent",
			projectRoot: "/work/AIAgent",
			projectName: "AIAgent",
			isCurrent: false,
			depth: 0,
			prefix: "",
			hasChildren: true,
			childCount: 2,
			messageCount: 100,
			createdMs: now - 86_400_000 * 3,
			modifiedMs: now - 3_600_000,
			isSynthetic: true,
		},
		{
			id: "01a2b171-ed6d5",
			sessionPath: "/sessions/ai/openbot.jsonl",
			kind: "main",
			name: "OpenBot",
			explicitName: "OpenBot",
			status: "idle",
			resolved: false,
			cwd: "/work/AIAgent",
			projectRoot: "/work/AIAgent",
			projectName: "AIAgent",
			isCurrent: false,
			depth: 0,
			prefix: "",
			hasChildren: true,
			childCount: 1,
			messageCount: 596,
			createdMs: now - 86_400_000 * 2,
			modifiedMs: now - 3_600_000,
		},
		{
			id: "01a2b53a-9c6d",
			sessionPath: "/sessions/ai/dash-ui-2.jsonl",
			parentSessionPath: "/sessions/ai/openbot.jsonl",
			kind: "subagent",
			name: "dash-ui-2",
			explicitName: "dash-ui-2",
			status: "done",
			resolved: true,
			cwd: "/work/.herdr/worktrees/AIAgent/dash-ui",
			projectRoot: "/work/AIAgent",
			projectName: "AIAgent",
			worktreeBranch: "dash-ui",
			isCurrent: false,
			depth: 1,
			prefix: "└─",
			hasChildren: false,
			childCount: 0,
			messageCount: 42,
			createdMs: now - 86_400_000,
			modifiedMs: now - 7_200_000,
		},
		{
			id: "01a2b900-aaaa",
			sessionPath: "/sessions/lazypi/current.jsonl",
			kind: "main",
			name: "Current Session",
			status: "idle",
			resolved: false,
			cwd: "/work/lazypi",
			projectRoot: "/work/lazypi",
			projectName: "lazypi",
			isCurrent: true,
			depth: 0,
			prefix: "",
			hasChildren: false,
			childCount: 0,
			messageCount: 10,
			createdMs: now - 10_000,
			modifiedMs: now - 1_000,
		},
		{
			id: "01a2b800-bbbb",
			sessionPath: "/sessions/emacs/dotfiles-1.jsonl",
			kind: "main",
			name: "Emacs Config",
			status: "parked",
			resolved: true,
			cwd: "/work/emacs",
			projectRoot: "/work/emacs",
			projectName: "emacs",
			isCurrent: false,
			depth: 0,
			prefix: "",
			hasChildren: false,
			childCount: 0,
			messageCount: 24,
			createdMs: now - 86_400_000 * 5,
			modifiedMs: now - 86_400_000 * 2,
		},
		{
			id: "01a2b700-cccc",
			sessionPath: "/sessions/emacs/dotfiles-2.jsonl",
			kind: "main",
			name: "Emacs Config",
			status: "parked",
			resolved: true,
			cwd: "/work/emacs",
			projectRoot: "/work/emacs",
			projectName: "emacs",
			isCurrent: false,
			depth: 0,
			prefix: "",
			hasChildren: false,
			childCount: 0,
			messageCount: 12,
			createdMs: now - 86_400_000 * 8,
			modifiedMs: now - 86_400_000 * 6,
		},
	];
}

test("buildThreadTagEntries generates unique slugs, links direct children, and searchThreadTagSuggestions respects @recall mode", () => {
	const threads = makeSampleThreads();
	const entries = buildThreadTagEntries(threads);

	// Synthetic project header excluded
	assert.equal(entries.some((e) => e.node.kind === "project"), false);

	const openbot = entries.find((e) => e.node.name === "OpenBot");
	assert.ok(openbot);
	assert.equal(openbot.slug, "openbot");
	assert.equal(openbot.children.length, 1);
	assert.equal(openbot.children[0]!.name, "dash-ui-2");

	// Duplicate names ("Emacs Config") get deterministic unique slugs
	const emacsEntries = entries.filter((e) => e.baseSlug === "emacs-config");
	assert.equal(emacsEntries.length, 2);
	assert.notEqual(emacsEntries[0]!.slug, emacsEntries[1]!.slug);
	assert.ok(emacsEntries[0]!.slug.endsWith("-bbbb"));
	assert.ok(emacsEntries[1]!.slug.endsWith("-cccc"));

	// @thread: search excludes current thread and uses @thread: when autoRecall=false
	const threadHits = searchThreadTagSuggestions(threads, "thread:open", { autoRecall: false });
	assert.equal(threadHits.length, 1);
	assert.equal(threadHits[0]!.value, "@thread:openbot");
	assert.equal(threadHits[0]!.kind, "thread");
	assert.ok(threadHits[0]!.description.includes("[AIAgent]"));
	assert.ok(threadHits[0]!.description.includes("1 child"));

	// Same query with autoRecall=true emits @recall:openbot
	const autoRecallHits = searchThreadTagSuggestions(threads, "thread:open", { autoRecall: true });
	assert.equal(autoRecallHits[0]!.value, "@recall:openbot");
	assert.equal(autoRecallHits[0]!.kind, "recall");

	// Explicit @recall: always emits @recall: even when autoRecall=false
	const explicitRecallHits = searchThreadTagSuggestions(threads, "recall:emacs", { autoRecall: false });
	assert.equal(explicitRecallHits.length, 2);
	assert.ok(explicitRecallHits.every((h) => h.value.startsWith("@recall:emacs-config-") && h.kind === "recall"));
	assert.ok(explicitRecallHits.every((h) => h.description.includes("history")));

	// Current thread is omitted from suggestions
	const allHits = searchThreadTagSuggestions(threads, "thread:", { autoRecall: false });
	assert.equal(allHits.some((h) => h.value.includes("current-session")), false);
});

test("parseThreadTagMentions and expandThreadTagMentions produce compact <thread_ref> pointers and formatPromptForDisplay condenses cleanly", () => {
	const threads = makeSampleThreads();

	// 1. Plain @thread:openbot (autoRecall=false) -> pointer only, shouldAttachRecall=false
	const plainRes = expandThreadTagMentions("Check @thread:openbot and summarize", threads, {
		autoRecall: false,
		statSize: () => 2_400_000,
	});
	assert.equal(plainRes.changed, true);
	assert.equal(plainRes.shouldAttachRecall, false);
	assert.ok(plainRes.text.includes('<thread_ref tag="@thread:openbot"'));
	assert.ok(plainRes.text.includes('session_file="/sessions/ai/openbot.jsonl"'));
	assert.ok(plainRes.text.includes("Children (1):"));
	assert.ok(plainRes.text.includes("dash-ui-2 (subagent, history, worktree=dash-ui): /sessions/ai/dash-ui-2.jsonl"));
	assert.ok(plainRes.text.includes("parse it via a fast subagent or codemode script"));
	assert.equal(formatPromptForDisplay(plainRes.text), "@thread:openbot Check and summarize");

	// 2. Explicit @recall:openbot -> sets shouldAttachRecall=true and condenses without duplicating @skill:recall
	const recallRes = expandThreadTagMentions("@recall:openbot continue dashboard work", threads, {
		autoRecall: false,
		statSize: () => 12_000,
	});
	assert.equal(recallRes.changed, true);
	assert.equal(recallRes.shouldAttachRecall, true);
	assert.ok(recallRes.text.includes('<thread_ref tag="@recall:openbot"'));
	assert.ok(recallRes.text.includes("inspect this exact session_file directly"));

	// Simulate combined <skill name="recall"> + <skill name="other"> + <thread_ref tag="@recall:openbot">
	const combined =
		`<skill name="recall" location="/skills/recall/SKILL.md">\nRecall body\n</skill>\n\n` +
		`<skill name="other" location="/skills/other/SKILL.md">\nOther body\n</skill>\n\n` +
		recallRes.text;
	assert.equal(formatPromptForDisplay(combined), "@skill:other @recall:openbot continue dashboard work");

	// Re-parsing already-expanded text finds ZERO mentions (idempotent!)
	assert.equal(parseThreadTagMentions(combined).length, 0);
});

test("LazyPiWorkspaceView supports @thread: popup, Ctrl+R and click @recall toggle, and persists config", () => {
	const threads = makeSampleThreads();
	const checkpoints = new CheckpointStore();
	const toggleEvents: boolean[] = [];
	const fuzzy = new FuzzyCommandEngine({
		getCommands: () => [],
		getModels: () => [],
		getCheckpoints: () => checkpoints.getAll(),
		getThreads: () => threads,
		getAutoRecallThread: () => false,
	});
	const view = new LazyPiWorkspaceView({
		tui: { terminal: { columns: 120, rows: 32 }, requestRender: () => {} } as any,
		checkpoints,
		extensions: {
			getSkills: () => [],
			getPlugins: () => [],
			getPendingChangeCount: () => 0,
			getCounts: () => ({
				enabledSkills: 0,
				modelDisabledSkills: 0,
				totalSkills: 0,
				enabledPlugins: 0,
				totalPlugins: 0,
			}),
		} as any,
		fuzzy,
		autoRecallThread: false,
		callbacks: {
			onSubmitPrompt: () => {},
			onToggleZen: () => {},
			onToggleAutoRecallThread: (enabled) => toggleEvents.push(enabled),
			onToggleExtCollapse: () => {},
			onExtensionsTabChange: () => {},
			onPinCheckpoint: () => {},
			onRefreshAll: () => {},
			onReloadSession: () => {},
			onAbortStreaming: () => {},
			getSessionMeta: () => ({
				cwdLabel: "~/lazypi",
				modelLabel: "gemini-4-neon",
				thinkingLevel: "high",
				contextLabel: "ctx 10%",
				costLabel: "$0.01",
				streaming: false,
				git: { branch: "main", dirty: false, added: 0, removed: 0, modifiedFiles: 0, diffs: [] },
			}),
		},
	});

	try {
		view.handleInput("i");
		for (const ch of "@thread:open") view.handleInput(ch);

		const offLines = view.render(120).map(stripAnsi);
		const offPlain = offLines.join("\n");
		assert.ok(offPlain.includes("@ Thread"), "popup header should show @ Thread when recall is off");
		assert.ok(offPlain.includes("Ctrl+R @recall:off"), "popup header should show recall:off pill");
		assert.ok(offPlain.includes("@thread:openbot"), "suggestion should show @thread:openbot");

		// Press Ctrl+R () -> flips @recall ON and updates prompt prefix & suggestions live!
		view.handleInput("\x12");
		assert.equal(view.isAutoRecallThread(), true);
		assert.deepEqual(toggleEvents, [true]);
		assert.equal(view.prompt.getText(), "@recall:open");

		const onLines = view.render(120).map(stripAnsi);
		const onPlain = onLines.join("\n");
		assert.ok(onPlain.includes("@ Recall Thread"), "popup header should flip to @ Recall Thread");
		assert.ok(onPlain.includes("Ctrl+R @recall:ON"), "popup header should show recall:ON pill");
		assert.ok(onPlain.includes("@recall:openbot"), "suggestion should flip to @recall:openbot");

		// Click the Ctrl+R @recall:ON pill on the popup top border -> toggles back OFF
		const pillRowY = onLines.findIndex((l) => l.includes("Ctrl+R @recall:ON"));
		assert.ok(pillRowY >= 0);
		const pillX = onLines[pillRowY]!.indexOf("Ctrl+R @recall:ON");
		view.handleMouse({
			type: "click",
			button: "left",
			x: pillX + 2,
			y: pillRowY,
			screenX: pillX + 2,
			screenY: pillRowY,
			width: 120,
			height: 32,
			shift: false,
			alt: false,
			ctrl: false,
		});
		assert.equal(view.isAutoRecallThread(), false);
		assert.deepEqual(toggleEvents, [true, false]);
		assert.equal(view.prompt.getText(), "@thread:open");

		// Toggle ON again via Ctrl+R and accept with Tab -> inserts "@recall:openbot "
		view.handleInput("\x12");
		view.handleInput("\t");
		assert.equal(view.prompt.getText(), "@recall:openbot ");
	} finally {
		view.dispose();
	}

	// Config persistence round-trip for autoRecallThread
	const tempDir = mkdtempSync(join(tmpdir(), "lazypi-recall-cfg-"));
	try {
		const cfgPath = join(tempDir, "lazypi.json");
		const base = loadLazyPiConfig(cfgPath);
		saveLazyPiConfig({ ...base, autoRecallThread: true }, cfgPath);
		assert.equal(loadLazyPiConfig(cfgPath).autoRecallThread, true);
	} finally {
		rmSync(tempDir, { recursive: true, force: true });
	}
});

test("lazypi end-to-end expands @recall:<thread> with recall SKILL.md + <thread_ref> and keeps pi input hook idempotent", async () => {
	const tempRoot = mkdtempSync(join(tmpdir(), "lazypi-e2e-recall-"));
	const tempAgentDir = mkdtempSync(join(tmpdir(), "lazypi-e2e-agent-"));
	const prevAgentDir = process.env.PI_CODING_AGENT_DIR;
	process.env.PI_CODING_AGENT_DIR = tempAgentDir;

	try {
		// Create a project-local disabled/model-off recall skill
		const recallDir = join(tempRoot, ".pi", "skills", "recall");
		mkdirSync(recallDir, { recursive: true });
		writeFileSync(
			join(recallDir, "SKILL.md"),
			[
				"---",
				"name: recall",
				"description: Reconstruct prior thread context.",
				"disable-model-invocation: true",
				"---",
				"",
				"# Recall Skill Body",
				"Inspect the referenced session_file and return a tight brief.",
			].join("\n"),
			"utf8",
		);

		// Create an old session file under tempAgentDir/sessions
		const sessDir = join(tempAgentDir, "sessions", "--work-alpha--");
		mkdirSync(sessDir, { recursive: true });
		const oldSessFile = join(sessDir, "2026-12-20T10-00-00-000Z_alpha1.jsonl");
		writeFileSync(
			oldSessFile,
			[
				JSON.stringify({ type: "session", version: 3, id: "alpha1", timestamp: "2026-12-20T10:00:00.000Z", cwd: "/work/alpha" }),
				JSON.stringify({ type: "session_info", id: "si1", timestamp: "2026-12-20T10:00:01.000Z", name: "Auth Migration" }),
				JSON.stringify({ type: "message", id: "u1", timestamp: "2026-12-20T10:00:02.000Z", message: { role: "user", content: "Migrate auth tokens" } }),
			].join("\n") + "\n",
			"utf8",
		);

		const handlers = new Map<string, Array<(...args: any[]) => any>>();
		const editorSubmitted: string[] = [];
		const sentMessages: string[] = [];
		let mountedView: LazyPiWorkspaceView | undefined;

		const mockPi: any = {
			on(event: string, fn: (...args: any[]) => any) {
				const list = handlers.get(event) ?? [];
				list.push(fn);
				handlers.set(event, list);
				return () => {};
			},
			registerTool() {},
			registerCommand() {},
			registerShortcut() {},
			appendEntry() {},
			getCommands: () => [],
			getAllTools: () => [],
			getActiveTools: () => [],
			setActiveTools() {},
			getThinkingLevel: () => "medium",
			setThinkingLevel() {},
			setModel: async () => true,
			sendUserMessage(msg: string) {
				sentMessages.push(msg);
			},
		};

		lazypi(mockPi);

		const mockCtx: any = {
			hasUI: true,
			mode: "tui",
			cwd: tempRoot,
			model: { provider: "antigravity", id: "gemini-4-neon" },
			getContextUsage: () => ({ tokens: 1000, contextWindow: 100000, percent: 1 }),
			modelRegistry: { getAvailable: () => [], getAll: () => [] },
			sessionManager: { getBranch: () => [] },
			ui: {
				setStatus() {},
				notify() {},
				addAutocompleteProvider() {},
				getEditorComponent: () => undefined,
				setEditorComponent(factory: any) {
					const ed = factory({ requestRender() {}, terminal: { columns: 120, rows: 34 } }, {}, {});
					ed.onSubmit = (t: string) => editorSubmitted.push(t);
				},
				custom: async (factory: any) => {
					mountedView = factory(
						{ requestRender() {}, terminal: { columns: 120, rows: 34 } },
						{},
						{},
						() => {},
					);
				},
			},
		};

		for (const fn of handlers.get("session_start") ?? []) {
			await fn({}, mockCtx);
		}
		await new Promise((r) => setTimeout(r, 80));
		assert.ok(mountedView);

		// Submit @recall:auth-migration through overlay
		mountedView.handleInput("i");
		for (const ch of "@recall:auth-migration resume the token rotation") {
			mountedView.handleInput(ch);
		}
		mountedView.handleInput("\r");
		await new Promise((r) => setTimeout(r, 80));

		const submitted = editorSubmitted[0] ?? sentMessages[0] ?? "";
		assert.ok(submitted.includes('<skill name="recall"'), "must inject recall skill automatically");
		assert.ok(submitted.includes("# Recall Skill Body"), "must include recall SKILL.md body");
		assert.ok(submitted.includes('<thread_ref tag="@recall:auth-migration"'), "must inject <thread_ref> block");
		assert.ok(submitted.includes(`session_file="${oldSessFile}"`), "must point to exact .jsonl path");
		assert.ok(submitted.includes("resume the token rotation"), "must preserve user prompt text");

		// Passing the expanded prompt through Pi's input hook must be a no-op (no double expansion!)
		const inputHandler = handlers.get("input")?.[0]!;
		const noop = await inputHandler({ type: "input", text: submitted, source: "interactive" }, mockCtx);
		assert.equal(noop.action, "continue");

		// Native Pi editor input with @thread:auth-migration (autoRecall off) injects <thread_ref> only
		const nativePlain = await inputHandler(
			{ type: "input", text: "@thread:auth-migration what did we decide?", source: "interactive" },
			mockCtx,
		);
		assert.equal(nativePlain.action, "transform");
		assert.equal(nativePlain.text.includes('<skill name="recall"'), false);
		assert.ok(nativePlain.text.includes('<thread_ref tag="@thread:auth-migration"'));
	} finally {
		if (prevAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = prevAgentDir;
		rmSync(tempRoot, { recursive: true, force: true });
		rmSync(tempAgentDir, { recursive: true, force: true });
	}
});
