import assert from "node:assert/strict";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import lazypi, { detectHarnessCompactionDrop, formatAutoCompactionWarning } from "../extensions/lazypi/index.ts";
import { withAgentDir, withTempDir } from "./test-helpers.ts";

function createMockHarness(cwd: string, sessionDir: string) {
	const handlers = new Map<string, Array<(...args: any[]) => any>>();
	const tools = new Map<string, any>();
	const commands = new Map<string, any>();
	const notifications: Array<{ msg: string; level?: string }> = [];
	const models = [{ provider: "antigravity", id: "gemini-4-neon", name: "Gemini 4 Neon" }];
	let activeTools = ["read", "bash", "edit", "write", "checkpoint", "org_kanban"];
	let thinkingLevel = "high";
	let currentModel: any = models[0];
	const emit = async (event: string, ...args: any[]) => {
		const out: any[] = [];
		for (const fn of handlers.get(event) ?? []) out.push(await fn(...args));
		return out;
	};
	const sessionFile = join(sessionDir, "source-session.jsonl");
	writeFileSync(sessionFile, JSON.stringify({ type: "session", id: "sess-src-1", timestamp: new Date().toISOString(), cwd }) + "\n", "utf8");
	lazypi({
		on: (e: string, fn: (...a: any[]) => any) => { handlers.set(e, [...(handlers.get(e) ?? []), fn]); return () => {}; },
		registerTool: (d: any) => tools.set(d.name, d),
		registerCommand: (n: string, o: any) => commands.set(n, o),
		registerShortcut() {}, appendEntry() {}, sendUserMessage() {},
		getCommands: () => [], getAllTools: () => Array.from(tools.values()),
		getActiveTools: () => activeTools, setActiveTools: (n: string[]) => { activeTools = n; },
		getThinkingLevel: () => thinkingLevel, setThinkingLevel: (l: string) => { thinkingLevel = l; },
		setModel: async (m: any) => { currentModel = m; return true; },
	} as any);
	const mockCtx: any = {
		hasUI: false, mode: "headless", cwd, get model() { return currentModel; },
		getContextUsage: () => ({ tokens: 10000, contextWindow: 200000, percent: 5 }),
		modelRegistry: { getAvailable: () => models, getAll: () => models },
		sessionManager: {
			getSessionFile: () => sessionFile, getSessionId: () => "sess-src-1",
			getSessionName: () => "Main Thread", getSessionDir: () => sessionDir,
			getBranch: () => [{ id: "u1", type: "message", timestamp: Date.now() - 5000, message: { role: "user", content: "Let's refactor the parser" } }],
		},
		ui: { notify: (msg: string, level?: string) => notifications.push({ msg, level }), setStatus() {} },
	};
	return { handlers, tools, commands, notifications, mockCtx, emit };
}

test("taskboard integration: registers org_kanban tool, 10 slash commands, in-place preset, @handoff, and clean shutdown", async () => {
	await withTempDir("lazypi-tbint-", async (tempRoot) => {
		const [tempAgentDir, tempProjectDir, tempSessionDir] = ["agent", "project", "sessions"].map((d) => join(tempRoot, d));
		for (const d of [tempAgentDir, tempProjectDir, tempSessionDir]) mkdirSync(d, { recursive: true });
		await withAgentDir(tempAgentDir, async () => {
			const piDir = join(tempProjectDir, ".pi", "lazypi");
			mkdirSync(piDir, { recursive: true });
			writeFileSync(join(piDir, "presets.json"), JSON.stringify({
				version: 1,
				presets: [{ name: "strict-reviewer", model: "", thinking: "high", systemPrompt: "STRICT_REVIEW_SYSTEM_PROMPT_MARKER", skills: ["code-review"], visibleSkills: ["find-skills"], tools: [], mcpServers: [] }],
			}, null, 2), "utf8");
			const orgFile = join(tempProjectDir, "tasks.org");
			writeFileSync(orgFile, "#+TODO: TODO IN-PROGRESS | DONE\n\n* TODO Existing task\n", "utf8");

			const { handlers, tools, commands, notifications, mockCtx, emit } = createMockHarness(tempProjectDir, tempSessionDir);
			for (const cmd of ["review", "kanban", "btw", "handoff", "workflows", "quota", "apply-preset", "remote", "emacs", "views"]) {
				assert.ok(commands.has(cmd), `slash command /${cmd} must be registered`);
			}
			await emit("session_start", {}, mockCtx);

			const kanbanTool = tools.get("org_kanban");
			assert.ok(kanbanTool);
			const textOf = (res: any) => res?.content?.[0]?.text ?? JSON.stringify(res);
			const exec = (id: string, args: Record<string, unknown>) => kanbanTool.execute(id, args, undefined, undefined, mockCtx);
			assert.ok(JSON.stringify(await exec("call-1", { action: "columns", file: orgFile })).includes("IN-PROGRESS"));
			const createRes = await exec("call-2", { action: "create", file: orgFile, title: "Wire taskboard", column: "TODO" });
			const createdText = textOf(createRes);
			const listText = textOf(await exec("call-3", { action: "list", file: orgFile }));
			assert.ok(createdText.includes("Wire taskboard") && listText.includes("Wire taskboard"));
			const cardId = createRes?.details?.card?.id ?? (listText.match(/\bid["']?\s*[:=]\s*["']?([^"',\s}]+)/i) ?? createdText.match(/\bid["']?\s*[:=]\s*["']?([^"',\s}]+)/i))?.[1];
			assert.ok(cardId);
			await exec("call-4", { action: "move", cardId, status: "IN-PROGRESS" });
			assert.ok(readFileSync(orgFile, "utf8").includes("* IN-PROGRESS Wire taskboard"));

			assert.ok((handlers.get("before_agent_start")?.length ?? 0) > 0);
			const injected = async () => (await emit("before_agent_start", { prompt: "Review this PR", systemPrompt: "BASE_PROMPT" }, mockCtx)).findLast((r) => r?.systemPrompt)?.systemPrompt;
			await commands.get("apply-preset").handler("strict-reviewer", mockCtx);
			assert.ok((await injected())?.includes("STRICT_REVIEW_SYSTEM_PROMPT_MARKER"));
			await commands.get("apply-preset").handler("--revert", mockCtx);
			assert.equal(await injected(), undefined);

			assert.ok((handlers.get("input")?.length ?? 0) > 0);
			const beforeFiles = new Set(readdirSync(tempSessionDir));
			assert.equal((await emit("input", { text: "@handoff focus on parser tests" }, mockCtx)).at(-1)?.action, "handled");
			const afterFiles = readdirSync(tempSessionDir).filter((f) => !beforeFiles.has(f) && f.endsWith(".jsonl"));
			assert.ok(afterFiles.length >= 1 && existsSync(join(tempSessionDir, afterFiles[0]!)));

			assert.equal(formatAutoCompactionWarning("done", { reason: "manual", tokensBefore: 50_000 }), null);
			assert.equal(formatAutoCompactionWarning("failed", { reason: "threshold", aborted: true }), null);
			const assertNotice = async (ev: string, payload: Record<string, unknown>, level: string, ...parts: string[]) => {
				const n = notifications.length;
				await emit(ev, payload, mockCtx);
				assert.equal(notifications.length, n + 1);
				assert.equal(notifications.at(-1)!.level, level);
				for (const p of parts) assert.ok(notifications.at(-1)!.msg.includes(p));
			};
			await assertNotice("session_before_compact", { reason: "threshold", preparation: { tokensBefore: 182_000 }, willRetry: false }, "warning", "Auto-compacting", "182k tok");
			await assertNotice("session_compact", { reason: "overflow", compactionEntry: { tokensBefore: 195_000 }, willRetry: true }, "warning", "Auto-compaction occurred", "retrying turn");
			const nManual = notifications.length;
			await emit("session_compact", { reason: "manual", compactionEntry: { tokensBefore: 90_000 }, willRetry: false }, mockCtx);
			assert.equal(notifications.length, nManual);
			await assertNotice("session_compact_failed", { reason: "overflow", aborted: false, errorMessage: "network timeout", willRetry: false }, "error", "Auto-compaction failed", "network timeout");

			for (const [prev, next] of [[30_000, 10_000], [100_000, 85_000], [180_000, 0]] as const) assert.equal(detectHarnessCompactionDrop(prev, next), null);
			assert.ok(detectHarnessCompactionDrop(185_000, 42_000, { provider: "antigravity" })?.message.includes("antigravity: 185k → 42k tok"));

			let simulatedTokens = 180_000;
			const prevGetUsage = mockCtx.getContextUsage;
			mockCtx.getContextUsage = () => ({ tokens: simulatedTokens, contextWindow: 200_000, percent: Math.round((simulatedTokens / 200_000) * 100) });
			const countBeforeDrop = notifications.length;
			await emit("agent_end", {}, mockCtx);
			assert.equal(notifications.length, countBeforeDrop);
			simulatedTokens = 45_000;
			await assertNotice("agent_end", {}, "warning", "Harness auto-compaction detected", "180k → 45k tok");
			simulatedTokens = 170_000;
			await emit("agent_end", {}, mockCtx);
			await emit("session_tree", {}, mockCtx);
			simulatedTokens = 40_000;
			await emit("agent_end", {}, mockCtx);
			assert.equal(notifications.length, countBeforeDrop + 1);
			mockCtx.getContextUsage = prevGetUsage;

			await emit("session_shutdown", {}, mockCtx);
		});
	});
});
