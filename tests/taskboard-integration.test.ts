import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import lazypi, {
	detectHarnessCompactionDrop,
	formatAutoCompactionWarning,
} from "../extensions/lazypi/index.ts";

function createMockHarness(cwd: string, sessionDir: string) {
	const handlers = new Map<string, Array<(...args: any[]) => any>>();
	const tools = new Map<string, any>();
	const commands = new Map<string, any>();
	const notifications: Array<{ msg: string; level?: string }> = [];
	let activeTools = ["read", "bash", "edit", "write", "checkpoint", "org_kanban"];
	let thinkingLevel = "high";
	let currentModel: any = { provider: "antigravity", id: "gemini-4-neon", name: "Gemini 4 Neon" };

	const mockPi: any = {
		on(event: string, fn: (...args: any[]) => any) {
			const list = handlers.get(event) ?? [];
			list.push(fn);
			handlers.set(event, list);
			return () => {};
		},
		registerTool(def: any) {
			tools.set(def.name, def);
		},
		registerCommand(name: string, opts: any) {
			commands.set(name, opts);
		},
		registerShortcut() {},
		appendEntry() {},
		getCommands() {
			return [];
		},
		getAllTools() {
			return Array.from(tools.values());
		},
		getActiveTools() {
			return activeTools;
		},
		setActiveTools(next: string[]) {
			activeTools = next;
		},
		getThinkingLevel() {
			return thinkingLevel;
		},
		setThinkingLevel(lvl: string) {
			thinkingLevel = lvl;
		},
		async setModel(m: any) {
			currentModel = m;
			return true;
		},
		sendUserMessage() {},
	};

	const sessionFile = join(sessionDir, "source-session.jsonl");
	writeFileSync(
		sessionFile,
		JSON.stringify({
			type: "session",
			id: "sess-src-1",
			timestamp: new Date().toISOString(),
			cwd,
		}) + "\n",
		"utf8",
	);

	const mockCtx: any = {
		hasUI: false,
		mode: "headless",
		cwd,
		get model() {
			return currentModel;
		},
		getContextUsage: () => ({ tokens: 10000, contextWindow: 200000, percent: 5 }),
		modelRegistry: {
			getAvailable: () => [
				{ provider: "antigravity", id: "gemini-4-neon", name: "Gemini 4 Neon" },
			],
			getAll: () => [
				{ provider: "antigravity", id: "gemini-4-neon", name: "Gemini 4 Neon" },
			],
		},
		sessionManager: {
			getSessionFile: () => sessionFile,
			getSessionId: () => "sess-src-1",
			getSessionName: () => "Main Thread",
			getSessionDir: () => sessionDir,
			getBranch: () => [
				{
					id: "u1",
					type: "message",
					timestamp: Date.now() - 5000,
					message: { role: "user", content: "Let's refactor the parser" },
				},
			],
		},
		ui: {
			notify(msg: string, level?: string) {
				notifications.push({ msg, level });
			},
			setStatus() {},
		},
	};

	lazypi(mockPi);
	return { handlers, tools, commands, notifications, mockPi, mockCtx };
}

test("taskboard integration: registers org_kanban tool, 10 slash commands, in-place preset, @handoff, and clean shutdown", async () => {
	const tempRoot = mkdtempSync(join(tmpdir(), "lazypi-tbint-"));
	const tempAgentDir = join(tempRoot, "agent");
	const tempProjectDir = join(tempRoot, "project");
	const tempSessionDir = join(tempRoot, "sessions");
	mkdirSync(tempAgentDir, { recursive: true });
	mkdirSync(tempProjectDir, { recursive: true });
	mkdirSync(tempSessionDir, { recursive: true });

	const prevAgentDir = process.env.PI_CODING_AGENT_DIR;
	process.env.PI_CODING_AGENT_DIR = tempAgentDir;

	try {
		// Seed a project preset for /apply-preset testing
		const piDir = join(tempProjectDir, ".pi", "lazypi");
		mkdirSync(piDir, { recursive: true });
		writeFileSync(
			join(piDir, "presets.json"),
			JSON.stringify(
				{
					version: 1,
					presets: [
						{
							name: "strict-reviewer",
							model: "",
							thinking: "high",
							systemPrompt: "STRICT_REVIEW_SYSTEM_PROMPT_MARKER",
							skills: ["code-review"],
							visibleSkills: ["find-skills"],
							tools: [],
							mcpServers: [],
						},
					],
				},
				null,
				2,
			),
			"utf8",
		);

		// Seed a temp .org file for org_kanban tool testing
		const orgFile = join(tempProjectDir, "tasks.org");
		writeFileSync(
			orgFile,
			"#+TODO: TODO IN-PROGRESS | DONE\n\n* TODO Existing task\n",
			"utf8",
		);

		const { handlers, tools, commands, notifications, mockCtx } = createMockHarness(
			tempProjectDir,
			tempSessionDir,
		);

		// 1. Verify all 10 new slash commands are registered
		const expectedCommands = [
			"review",
			"kanban",
			"btw",
			"handoff",
			"workflows",
			"quota",
			"apply-preset",
			"remote",
			"emacs",
			"views",
		];
		for (const cmd of expectedCommands) {
			assert.ok(commands.has(cmd), `slash command /${cmd} must be registered`);
		}

		// Start session (headless)
		for (const fn of handlers.get("session_start") ?? []) {
			await fn({}, mockCtx);
		}

		// 2. Verify org_kanban tool is registered and executes columns/create/list/move
		const kanbanTool = tools.get("org_kanban");
		assert.ok(kanbanTool, "org_kanban tool must be registered");

		const colsRes = await kanbanTool.execute("call-1", { action: "columns", file: orgFile }, undefined, undefined, mockCtx);
		assert.ok(JSON.stringify(colsRes).includes("IN-PROGRESS"), "columns should include IN-PROGRESS");

		const createRes = await kanbanTool.execute(
			"call-2",
			{ action: "create", file: orgFile, title: "Wire taskboard", column: "TODO" },
			undefined,
			undefined,
			mockCtx,
		);
		const createdText = createRes?.content?.[0]?.text ?? JSON.stringify(createRes);
		assert.ok(createdText.includes("Wire taskboard"), "create should return created card");

		const listRes = await kanbanTool.execute("call-3", { action: "list", file: orgFile }, undefined, undefined, mockCtx);
		const listText = listRes?.content?.[0]?.text ?? JSON.stringify(listRes);
		assert.ok(listText.includes("Wire taskboard"), "list should include newly created card");

		const idMatch = listText.match(/\bid["']?\s*[:=]\s*["']?([^"',\s}]+)/i) ?? createdText.match(/\bid["']?\s*[:=]\s*["']?([^"',\s}]+)/i);
		const cardId = createRes?.details?.card?.id ?? idMatch?.[1];
		assert.ok(cardId, "should resolve created card id for move");

		await kanbanTool.execute(
			"call-4",
			{ action: "move", cardId, status: "IN-PROGRESS" },
			undefined,
			undefined,
			mockCtx,
		);
		const orgContentAfterMove = readFileSync(orgFile, "utf8");
		assert.ok(
			orgContentAfterMove.includes("* IN-PROGRESS Wire taskboard"),
			"org file should reflect moved card",
		);

		// 3. Verify /apply-preset <name> injects systemPrompt in before_agent_start, and --revert removes it
		const applyPresetCmd = commands.get("apply-preset");
		await applyPresetCmd.handler("strict-reviewer", mockCtx);

		const beforeStartHandlers = handlers.get("before_agent_start") ?? [];
		assert.ok(beforeStartHandlers.length > 0, "before_agent_start handler must exist");

		let injectedPrompt: string | undefined;
		for (const fn of beforeStartHandlers) {
			const res = await fn({ prompt: "Review this PR", systemPrompt: "BASE_PROMPT" }, mockCtx);
			if (res?.systemPrompt) injectedPrompt = res.systemPrompt;
		}
		assert.ok(
			injectedPrompt?.includes("STRICT_REVIEW_SYSTEM_PROMPT_MARKER"),
			"before_agent_start must inject applied preset systemPrompt",
		);

		await applyPresetCmd.handler("--revert", mockCtx);
		let postRevertPrompt: string | undefined;
		for (const fn of beforeStartHandlers) {
			const res = await fn({ prompt: "Review this PR", systemPrompt: "BASE_PROMPT" }, mockCtx);
			if (res?.systemPrompt) postRevertPrompt = res.systemPrompt;
		}
		assert.equal(
			postRevertPrompt,
			undefined,
			"before_agent_start must stop injecting systemPrompt after --revert",
		);

		// 4. Verify @handoff input interception creates a real sibling JSONL file without forwarding raw @handoff
		const inputHandlers = handlers.get("input") ?? [];
		assert.ok(inputHandlers.length > 0, "input handler must exist");
		const beforeFiles = new Set(readdirSync(tempSessionDir));
		let inputResult: any;
		for (const fn of inputHandlers) {
			inputResult = await fn({ text: "@handoff focus on parser tests" }, mockCtx);
		}
		assert.equal(inputResult?.action, "handled", "@handoff must be handled without forwarding raw prompt");
		const afterFiles = readdirSync(tempSessionDir).filter((f) => !beforeFiles.has(f) && f.endsWith(".jsonl"));
		assert.ok(afterFiles.length >= 1, "@handoff must create a real sibling JSONL file");
		assert.ok(existsSync(join(tempSessionDir, afterFiles[0]!)));

		// 5. Verify auto-compaction warnings fire for threshold/overflow (and stay quiet on manual /compact)
		assert.equal(formatAutoCompactionWarning("done", { reason: "manual", tokensBefore: 50_000 }), null);
		assert.equal(formatAutoCompactionWarning("failed", { reason: "threshold", aborted: true }), null);

		const beforeNotifyCount = notifications.length;
		for (const fn of handlers.get("session_before_compact") ?? []) {
			await fn({ reason: "threshold", preparation: { tokensBefore: 182_000 }, willRetry: false }, mockCtx);
		}
		assert.equal(notifications.length, beforeNotifyCount + 1);
		assert.equal(notifications[notifications.length - 1]!.level, "warning");
		assert.ok(notifications[notifications.length - 1]!.msg.includes("Auto-compacting") && notifications[notifications.length - 1]!.msg.includes("182k tok"));

		for (const fn of handlers.get("session_compact") ?? []) {
			await fn({ reason: "overflow", compactionEntry: { tokensBefore: 195_000 }, willRetry: true }, mockCtx);
		}
		assert.equal(notifications.length, beforeNotifyCount + 2);
		assert.equal(notifications[notifications.length - 1]!.level, "warning");
		assert.ok(notifications[notifications.length - 1]!.msg.includes("Auto-compaction occurred") && notifications[notifications.length - 1]!.msg.includes("retrying turn"));

		// Manual /compact must NOT emit an auto-compaction warning
		for (const fn of handlers.get("session_compact") ?? []) {
			await fn({ reason: "manual", compactionEntry: { tokensBefore: 90_000 }, willRetry: false }, mockCtx);
		}
		assert.equal(notifications.length, beforeNotifyCount + 2);

		// Failed auto-compaction emits error notification
		for (const fn of handlers.get("session_compact_failed") ?? []) {
			await fn({ reason: "overflow", aborted: false, errorMessage: "network timeout", willRetry: false }, mockCtx);
		}
		assert.equal(notifications.length, beforeNotifyCount + 3);
		assert.equal(notifications[notifications.length - 1]!.level, "error");
		assert.ok(notifications[notifications.length - 1]!.msg.includes("Auto-compaction failed") && notifications[notifications.length - 1]!.msg.includes("network timeout"));

		// 6. Verify silent harness compaction context-drop heuristic (e.g. agy ACP truncation)
		assert.equal(detectHarnessCompactionDrop(30_000, 10_000), null, "Small sessions below 50k must not false-alarm");
		assert.equal(detectHarnessCompactionDrop(100_000, 85_000), null, "Small <35% fluctuations must not false-alarm");
		assert.equal(detectHarnessCompactionDrop(180_000, 0), null, "Zero/missing usage must not false-alarm");
		const dropCheck = detectHarnessCompactionDrop(185_000, 42_000, { provider: "antigravity" });
		assert.ok(dropCheck && dropCheck.message.includes("antigravity: 185k → 42k tok"));

		let simulatedTokens = 180_000;
		const prevGetUsage = mockCtx.getContextUsage;
		mockCtx.getContextUsage = () => ({ tokens: simulatedTokens, contextWindow: 200_000, percent: Math.round((simulatedTokens / 200_000) * 100) });

		// Establish baseline after prior session_compact suppression clears on turn 1
		const countBeforeDrop = notifications.length;
		for (const fn of handlers.get("agent_end") ?? []) await fn({}, mockCtx);
		assert.equal(notifications.length, countBeforeDrop, "First turn after session_compact must not double-warn");

		// Turn 2: silent harness compaction drops 180k -> 45k without session_compact!
		simulatedTokens = 45_000;
		for (const fn of handlers.get("agent_end") ?? []) await fn({}, mockCtx);
		assert.equal(notifications.length, countBeforeDrop + 1, "Sharp unannounced context drop must emit warning");
		assert.equal(notifications[notifications.length - 1]!.level, "warning");
		assert.ok(notifications[notifications.length - 1]!.msg.includes("Harness auto-compaction detected"));
		assert.ok(notifications[notifications.length - 1]!.msg.includes("180k → 45k tok"));

		// Turn 3 grows to 170k, then session_tree (rewind/branch) resets baseline -> Turn 4 at 40k must NOT false-alarm
		simulatedTokens = 170_000;
		for (const fn of handlers.get("agent_end") ?? []) await fn({}, mockCtx);
		for (const fn of handlers.get("session_tree") ?? []) await fn({}, mockCtx);
		simulatedTokens = 40_000;
		for (const fn of handlers.get("agent_end") ?? []) await fn({}, mockCtx);
		assert.equal(notifications.length, countBeforeDrop + 1, "session_tree rewind must reset baseline without false alarm");
		mockCtx.getContextUsage = prevGetUsage;

		// 7. Verify session_shutdown cleanly tears down without errors
		for (const fn of handlers.get("session_shutdown") ?? []) {
			await fn({}, mockCtx);
		}
	} finally {
		if (prevAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = prevAgentDir;
		rmSync(tempRoot, { recursive: true, force: true });
	}
});
