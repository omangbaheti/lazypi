import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { visibleWidth } from "@earendil-works/pi-tui";
import type { ManagedSkill, ThreadNode, ToolCallRecord } from "../extensions/lazypi/types.ts";
import type { SessionMeta, WorkspaceCallbacks } from "../extensions/lazypi/workspace-view.ts";

const FORCED_RGB_BG_RE = /\x1b\[(?:[0-9;]*;)?48(?:;|:)(?:2|5)(?:;|:)[0-9;:]*m/;
const ANSI_CSI_RE = /\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b_[^\x07]*\x07/g;

export function stripAnsi(text: string): string {
	return text.replace(ANSI_CSI_RE, "");
}

export function assertNoForcedRgb(lines: readonly string[], label = ""): void {
	for (let i = 0; i < lines.length; i++) {
		assert.equal(
			FORCED_RGB_BG_RE.test(lines[i]!),
			false,
			`${label ? label + " " : ""}row ${i} must not emit forced RGB/256 bg: ${JSON.stringify(lines[i])}`,
		);
	}
}

export function assertViewportBounds(
	lines: readonly string[],
	width: number,
	height?: number,
	label = "",
): void {
	if (height !== undefined) {
		assert.ok(
			lines.length <= height,
			`${label ? label + " " : ""}height ${lines.length} exceeds ${height}`,
		);
	}
	for (let i = 0; i < lines.length; i++) {
		const w = visibleWidth(lines[i]!);
		assert.ok(
			w <= width,
			`${label ? label + " " : ""}row ${i} visibleWidth ${w} exceeds ${width}`,
		);
	}
}

export function renderPlain(view: { render(w: number): string[] }, width: number): string {
	return view.render(width).map(stripAnsi).join("\n");
}

export function tempDir(prefix: string): string {
	return mkdtempSync(join(tmpdir(), prefix));
}

export function cleanupDir(dir: string): void {
	try {
		rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 40 });
	} catch {
	}
}

export async function withTempDir<T>(
	prefix: string,
	fn: (dir: string) => T | Promise<T>,
): Promise<T> {
	const dir = tempDir(prefix);
	try {
		return await fn(dir);
	} finally {
		cleanupDir(dir);
	}
}

export async function withProcessEnv<T>(
	overrides: Record<string, string | undefined>,
	fn: () => T | Promise<T>,
): Promise<T> {
	const prev = new Map<string, string | undefined>();
	for (const [k, v] of Object.entries(overrides)) {
		prev.set(k, process.env[k]);
		if (v === undefined) delete process.env[k];
		else process.env[k] = v;
	}
	try {
		return await fn();
	} finally {
		for (const [k, v] of prev.entries()) {
			if (v === undefined) delete process.env[k];
			else process.env[k] = v;
		}
	}
}

export async function withAgentDir<T>(
	dir: string,
	fn: () => T | Promise<T>,
): Promise<T> {
	return withProcessEnv({ PI_CODING_AGENT_DIR: dir }, fn);
}

export async function waitFor<T>(
	predicate: () => T | undefined | false | null,
	timeoutMs = 2000,
	intervalMs = 15,
): Promise<T> {
	const deadline = Date.now() + timeoutMs;
	while (true) {
		const res = predicate();
		if (res) return res;
		if (Date.now() >= deadline) {
			throw new Error(`waitFor timed out after ${timeoutMs}ms`);
		}
		await new Promise((r) => setTimeout(r, intervalMs));
	}
}

export function makeGitRepo(files: Record<string, string>, commitMessage = "init"): string {
	const dir = tempDir("lazypi-git-");
	const git = (...args: string[]) =>
		execFileSync("git", args, {
			cwd: dir,
			stdio: "pipe",
			env: {
				...process.env,
				GIT_AUTHOR_NAME: "Test",
				GIT_AUTHOR_EMAIL: "test@example.com",
				GIT_COMMITTER_NAME: "Test",
				GIT_COMMITTER_EMAIL: "test@example.com",
			},
		});
	git("init", "-q", "-b", "main");
	for (const [rel, content] of Object.entries(files)) {
		const full = join(dir, rel);
		mkdirSync(dirname(full), { recursive: true });
		writeFileSync(full, content, "utf8");
	}
	git("add", "-A");
	git("commit", "-q", "-m", commitMessage);
	return dir;
}

export function makeTool(overrides: Partial<ToolCallRecord> = {}): ToolCallRecord {
	return {
		id: "tc-1",
		name: "bash",
		argsSummary: "npm test",
		status: "ok",
		outputPreview: "ok",
		startedAt: 1_700_000_000_000,
		endedAt: 1_700_000_000_050,
		...overrides,
	};
}

export function makeSkill(overrides: Partial<ManagedSkill> = {}): ManagedSkill {
	const name = overrides.name ?? "demo-skill";
	return {
		name,
		description: `Skill ${name}`,
		scope: "global",
		source: "local",
		filePath: `/tmp/${name}/SKILL.md`,
		effectiveState: "enabled",
		group: "local",
		groupColor: "\x1b[36m",
		...overrides,
	};
}

export function makeThreadNode(overrides: Partial<ThreadNode> = {}): ThreadNode {
	const sessionPath = overrides.sessionPath ?? "/tmp/sessions/s1.jsonl";
	return {
		id: overrides.id ?? sessionPath,
		sessionId: overrides.sessionId ?? "s1",
		sessionPath,
		name: overrides.name ?? "Thread 1",
		cwd: overrides.cwd ?? "/work/lazypi",
		projectRoot: overrides.projectRoot ?? "/work/lazypi",
		projectLabel: overrides.projectLabel ?? "lazypi",
		kind: "main",
		status: "idle",
		depth: 0,
		isCurrent: false,
		resolved: false,
		createdMs: 1_000_000,
		modifiedMs: 2_000_000,
		messageCount: 2,
		...overrides,
	};
}

export function defaultSessionMeta(overrides: Partial<SessionMeta> = {}): SessionMeta {
	return {
		cwd: "/work/lazypi",
		branch: "main",
		model: "gemini-4-neon",
		thinking: "high",
		contextLabel: "10k/1m",
		contextTokens: 10_000,
		contextWindow: 1_000_000,
		isStreaming: false,
		...overrides,
	};
}

export function noopCallbacks(overrides: Partial<WorkspaceCallbacks> = {}): WorkspaceCallbacks {
	return {
		onSubmitPrompt: () => {},
		onAbort: () => {},
		onToggleZen: () => {},
		onDisableLazyPi: () => {},
		onRefresh: () => {},
		onRequestRender: () => {},
		getSessionMeta: () => defaultSessionMeta(),
		getGitSummary: () => ({ branch: "main", clean: true, diffs: [] }),
		...overrides,
	};
}
