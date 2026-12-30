import assert from "node:assert/strict"; import { spawnSync } from "node:child_process"; import { existsSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs"; import net from "node:net"; import { join } from "node:path"; import { describe, it } from "node:test";
import {
	discoverEmacsIpcSessions,
	EmacsIpcServer,
	type EmacsPromptPayloadEvent,
	formatEmacsContextPayload,
	JSONRPC_INVALID_PARAMS,
	JSONRPC_INVALID_REQUEST,
	JSONRPC_NOT_CONFIGURED,
	JSONRPC_PARSE_ERROR,
	pruneStaleSessions,
} from "../extensions/lazypi/emacs-ipc.ts";
import { cleanupDir, tempDir, withTempDir } from "./test-helpers.ts";

interface NdjsonClient {
	sendRaw(data: string): void; sendJson(obj: Record<string, unknown>): void; nextMessage(timeoutMs?: number): Promise<Record<string, unknown>>; close(): void;
}

async function connectClient(socketPath: string): Promise<NdjsonClient> {
	const socket = net.createConnection(socketPath);
	await new Promise<void>((resolve, reject) => {
		socket.once("connect", () => resolve()); socket.once("error", reject);
	});
	let buf = ""; const queue: Record<string, unknown>[] = []; const waiters: Array<(msg: Record<string, unknown>) => void> = [];
	socket.on("data", (chunk: Buffer) => {
		buf += chunk.toString("utf8");
		for (let idx = buf.indexOf("\n"); idx !== -1; idx = buf.indexOf("\n")) {
			const line = buf.slice(0, idx).trim(); buf = buf.slice(idx + 1); if (!line) continue; const msg = JSON.parse(line) as Record<string, unknown>; const waiter = waiters.shift(); if (waiter) waiter(msg);
			else queue.push(msg);
		}
	});
	return {
		sendRaw: (data) => void socket.write(data),
		sendJson: (obj) => void socket.write(JSON.stringify(obj) + "\n"),
		nextMessage: (timeoutMs = 2000) => {
			const queued = queue.shift(); if (queued) return Promise.resolve(queued);
			return new Promise((resolve, reject) => {
				let timer: ReturnType<typeof setTimeout>;
				const onMsg = (msg: Record<string, unknown>) => {
					clearTimeout(timer); resolve(msg);
				};
				timer = setTimeout(() => {
					const i = waiters.indexOf(onMsg); if (i >= 0) waiters.splice(i, 1); reject(new Error("Timed out waiting for NDJSON message"));
				}, timeoutMs);
				waiters.push(onMsg);
			});
		},
		close: () => void socket.destroy(),
	};
}

interface IpcCtx {
	ipcDir: string; server: EmacsIpcServer; client: NdjsonClient; connect(): Promise<NdjsonClient>;
}

async function withIpc<T>(
	opts: Record<string, unknown>,
	fn: (ctx: IpcCtx) => Promise<T>,
): Promise<T> {
	const ipcDir = tempDir("lp-ipc-"); const server = new EmacsIpcServer({ ipcDir, cwd: "/repo", ...opts } as any);
	try {
		await server.start(); const connect = () => connectClient(server.socketPath); const client = await connect();
		try {
			return await fn({ ipcDir, server, client, connect });
		} finally {
			client.close();
		}
	} finally {
		await server.stop(); cleanupDir(ipcDir);
	}
}


const errorCode = (msg: Record<string, unknown>) => (msg.error as Record<string, unknown> | undefined)?.code;

describe("EmacsIpcServer", () => {
	it("creates registry, sets 0600 permissions, prunes dead PIDs, and cleans up on stop()", async () => {
		await withTempDir("lp-ipc-", async (ipcDir) => {
			const deadJson = join(ipcDir, "999999-dead.json"); const deadSock = join(ipcDir, "999999-dead.sock"); writeFileSync(deadJson, JSON.stringify({ pid: 999999, sessionId: "dead", cwd: "/tmp", socketPath: deadSock })); writeFileSync(deadSock, "");
			const server = new EmacsIpcServer({
				ipcDir,
				sessionId: "sess/1:alpha",
				cwd: "/workspace/demo",
				threadName: "Alpha Thread",
				isPidAliveFn: (pid) => pid === process.pid,
			});
			await server.start();
			try {
				assert.equal(existsSync(deadJson), false); assert.equal(existsSync(deadSock), false); assert.equal(existsSync(server.socketPath), true); assert.equal(existsSync(server.registryPath), true); assert.equal(statSync(server.socketPath).mode & 0o777, 0o600);
				const sessions = discoverEmacsIpcSessions(ipcDir, (pid) => pid === process.pid); assert.equal(sessions.length, 1);
				assert.deepEqual(
					{ sessionId: sessions[0]?.sessionId, threadName: sessions[0]?.threadName, cwd: sessions[0]?.cwd },
					{ sessionId: "sess/1:alpha", threadName: "Alpha Thread", cwd: "/workspace/demo" },
				);
			} finally {
				await server.stop();
			}
			assert.equal(existsSync(server.socketPath), false); assert.equal(existsSync(server.registryPath), false);
		});
	});

	it("handles chunked & batched NDJSON framing, ping, session.info, and client.register", async () => {
		await withIpc({ sessionId: "framing-test", cwd: "/repo/app", threadName: "Main" }, async ({ client }) => {
			const pingLine = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }) + "\n"; client.sendRaw(pingLine.slice(0, 12)); await new Promise((r) => setImmediate(r)); client.sendRaw(pingLine.slice(12));
			assert.deepEqual(await client.nextMessage(), {
				jsonrpc: "2.0",
				id: 1,
				result: { ok: true, sessionId: "framing-test", cwd: "/repo/app", threadName: "Main" },
			});
			client.sendRaw(
				JSON.stringify({ jsonrpc: "2.0", id: 2, method: "session.info" }) +
					"\n" +
					JSON.stringify({ jsonrpc: "2.0", id: 3, method: "client.register", params: { emacsVersion: "29.4", frameName: "F1" } }) +
					"\n",
			);
			const resp2 = await client.nextMessage(); const resp3 = await client.nextMessage(); const byId = new Map([resp2, resp3].map((m) => [m.id, m])); assert.equal((byId.get(2)?.result as Record<string, unknown>)?.sessionId, "framing-test"); assert.equal((byId.get(3)?.result as Record<string, unknown>)?.ok, true);
		});
	});

	it("rejects malformed JSON, oversized/UTF-8 frames, invalid id/params, and ignores notifications", async () => {
		const notifications: EmacsPromptPayloadEvent[] = [];
		await withIpc(
			{ sessionId: "jsonrpc-compliance", maxFrameBytes: 128, onPromptPayload: (ev: EmacsPromptPayloadEvent) => void notifications.push(ev) },
			async ({ client, connect }) => {
				client.sendJson({ jsonrpc: "2.0", method: "prompt.insert", params: { mode: "text", text: "fire-and-forget" } }); client.sendJson({ jsonrpc: "2.0", id: 42, method: "ping" }); assert.equal((await client.nextMessage()).id, 42); assert.equal(notifications.length, 1);
				for (const badId of [{ bad: true }, true]) {
					client.sendJson({ jsonrpc: "2.0", id: badId, method: "ping" }); assert.equal(errorCode(await client.nextMessage()), JSONRPC_INVALID_REQUEST);
				}
				for (const params of [["not-an-object"], "not-an-object"]) {
					client.sendJson({ jsonrpc: "2.0", id: 50, method: "ping", params }); const badParams = await client.nextMessage(); assert.equal(badParams.id, 50); assert.equal(errorCode(badParams), JSONRPC_INVALID_PARAMS);
				}
				for (const raw of [
					"{not valid json\n",
					"x".repeat(200) + "\n",
					JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping", params: { t: "🚀".repeat(40) } }) + "\n",
				]) {
					if (!raw.startsWith("{")) assert.ok(Buffer.byteLength(raw, "utf8") > 128); const extra = await connect();
					try {
						extra.sendRaw(raw); const resp = await extra.nextMessage(); assert.equal(errorCode(resp), raw.includes("🚀") || raw.startsWith("x") ? JSONRPC_INVALID_REQUEST : JSONRPC_PARSE_ERROR);
					} finally {
						extra.close();
					}
				}
			},
		);
	});

	it("formats prompt.send and prompt.insert for buffer, region, diagnostics, and org", async () => {
		const received: EmacsPromptPayloadEvent[] = [];
		await withIpc({ sessionId: "prompt-test", onPromptPayload: (ev: EmacsPromptPayloadEvent) => void received.push(ev) }, async ({ client }) => {
			const cases = [
				{
					method: "prompt.send",
					params: { mode: "buffer", path: "src/app.ts", language: "ts", content: "export const x = 1;" },
					submit: true,
					pattern: /Buffer: `src\/app\.ts`/,
				},
				{
					method: "prompt.insert",
					params: { mode: "region", path: "src/app.ts", startLine: 10, endLine: 20, language: "ts", content: "return x + 1;" },
					submit: false,
					pattern: /Region: `src\/app\.ts` \(L10-L20\)/,
				},
				{
					method: "prompt.send",
					params: {
						mode: "diagnostics",
						path: "src/app.ts",
						diagnostics: [{ path: "src/app.ts", line: 12, col: 4, severity: "error", message: "Type mismatch", source: "tsc" }],
					},
					submit: true,
					pattern: /\[error\] src\/app\.ts:12:4 \(tsc\): Type mismatch/,
				},
				{
					method: "prompt.send",
					params: { mode: "org", path: "TODO.org", startLine: 5, content: "* TODO Implement IPC" },
					submit: true,
					pattern: /Org heading from `TODO\.org` \(L5\)/,
				},
			];
			for (let i = 0; i < cases.length; i++) {
				client.sendJson({ jsonrpc: "2.0", id: i + 1, method: cases[i]!.method, params: cases[i]!.params }); await client.nextMessage();
			}
			assert.equal(received.length, cases.length);
			for (let i = 0; i < cases.length; i++) {
				assert.equal(received[i]?.submit, cases[i]!.submit); assert.match(received[i]?.formattedText ?? "", cases[i]!.pattern);
			}
		});
		assert.equal(formatEmacsContextPayload({ mode: "text", text: "Hello LazyPi" }), "Hello LazyPi");
		const fenced = formatEmacsContextPayload({
			mode: "buffer",
			path: "README.md",
			language: "markdown",
			content: "Example:\n```ts\nconst x = 1;\n```",
		});
		assert.match(fenced, /````markdown\n/);
		assert.match(fenced, /\n````$/);
	});

	it("supports bidirectional jumpToLocation over socket and safe emacsclient fallback", async () => {
		const execCalls: Array<{ file: string; args: string[] }> = [];
		await withIpc(
			{
				sessionId: "jump-test",
				execFileFn: async (file: string, args: string[]) => {
					execCalls.push({ file, args }); return { stdout: "", stderr: "" };
				},
			},
			async ({ server, client }) => {
				assert.deepEqual(await server.jumpToLocation({ path: "/repo/a.ts", line: 42, col: 7 }), { ok: true, transport: "emacsclient" }); assert.deepEqual(execCalls, [{ file: "emacsclient", args: ["-n", "+42:7", "--", "/repo/a.ts"] }]);
				assert.equal((await server.jumpToLocation({ path: "/repo/a\x00.ts", line: 1 })).ok, false); assert.equal((await server.jumpToLocation({ path: "   ", line: 1 })).ok, false); client.sendJson({ jsonrpc: "2.0", id: 1, method: "ping" }); await client.nextMessage();
				assert.deepEqual(await server.jumpToLocation({ path: "/repo/x.ts", line: 5, col: 2 }), { ok: true, transport: "emacsclient" }); assert.equal(execCalls.length, 2); client.sendJson({ jsonrpc: "2.0", id: 2, method: "client.register", params: {} }); await client.nextMessage();
				assert.deepEqual(await server.jumpToLocation({ path: "/repo/b.ts", line: 9, col: 3 }), { ok: true, transport: "socket" });
				assert.deepEqual(await client.nextMessage(), {
					jsonrpc: "2.0",
					method: "emacs.jumpToLocation",
					params: { path: "/repo/b.ts", line: 9, col: 3 },
				});
			},
		);
	});

	it("delegates kanban.* RPCs and broadcasts notifyKanbanChanged", async () => {
		await withIpc({ sessionId: "kanban-unconf" }, async ({ client }) => {
			client.sendJson({ jsonrpc: "2.0", id: 1, method: "kanban.list" }); assert.equal(errorCode(await client.nextMessage()), JSONRPC_NOT_CONFIGURED);
		});
		const calls: Array<{ method: string; params: Record<string, unknown> }> = [];
		await withIpc(
			{
				sessionId: "kanban-ok",
				kanbanHandler: async (method: string, params: Record<string, unknown>) => {
					calls.push({ method, params }); return { ok: true, method, count: 2 };
				},
			},
			async ({ server, client }) => {
				client.sendJson({ jsonrpc: "2.0", id: 10, method: "kanban.move", params: { cardId: "c1", column: "DONE" } }); assert.deepEqual((await client.nextMessage()).result, { ok: true, method: "kanban.move", count: 2 }); assert.equal(calls.length, 1);
				assert.equal(server.notifyKanbanChanged({ filePath: "/repo/KANBAN.org", cardId: "c1" }).notifiedClients, 1);
				assert.deepEqual(await client.nextMessage(), {
					jsonrpc: "2.0",
					method: "emacs.kanbanChanged",
					params: { filePath: "/repo/KANBAN.org", cardId: "c1" },
				});
			},
		);
	});

	it("processes batched NDJSON lines sequentially per client", async () => {
		const order: string[] = []; let release: (() => void) | undefined;
		const gate = new Promise<void>((r) => {
			release = r;
		});
		await withIpc(
			{
				sessionId: "seq-order-test",
				onPromptPayload: async (ev: EmacsPromptPayloadEvent) => {
					order.push(`start:${ev.method}`);
					if (ev.method === "prompt.insert") await gate;
					order.push(`end:${ev.method}`);
				},
			},
			async ({ client }) => {
				client.sendRaw(
					JSON.stringify({ jsonrpc: "2.0", id: 1, method: "prompt.insert", params: { mode: "text", text: "first" } }) +
						"\n" +
						JSON.stringify({ jsonrpc: "2.0", id: 2, method: "prompt.send", params: { mode: "text", text: "second" } }) +
						"\n",
				);
				await new Promise((r) => setTimeout(r, 30)); assert.deepEqual(order, ["start:prompt.insert"]); release?.(); const r1 = await client.nextMessage(); const r2 = await client.nextMessage(); assert.deepEqual([r1.id, r2.id], [1, 2]);
				assert.deepEqual(order, ["start:prompt.insert", "end:prompt.insert", "start:prompt.send", "end:prompt.send"]);
			},
		);
	});

	it("pruneStaleSessions refuses to delete out-of-dir socketPath or non-.sock files", async () => {
		await withTempDir("lp-ipc-", async (ipcDir) => {
			await withTempDir("lp-ipc-out-", async (outsideDir) => {
				const outsideFile = join(outsideDir, "victim.sock"); const nonSockInDir = join(ipcDir, "keep.txt"); writeFileSync(outsideFile, "important"); writeFileSync(nonSockInDir, "keep");
				writeFileSync(join(ipcDir, "999991-evil.json"), JSON.stringify({ pid: 999991, sessionId: "evil", cwd: "/tmp", socketPath: outsideFile })); writeFileSync(join(ipcDir, "999992-nonsock.json"), JSON.stringify({ pid: 999992, sessionId: "nonsock", cwd: "/tmp", socketPath: nonSockInDir }));
				pruneStaleSessions(ipcDir, () => false); assert.equal(existsSync(outsideFile), true); assert.equal(existsSync(nonSockInDir), true);
			});
		});
	});

	it("keeps socketPath under 100 bytes for long sessionIds", async () => {
		await withTempDir("lp-ipc-", async (ipcDir) => {
			const server = new EmacsIpcServer({ ipcDir, sessionId: "a".repeat(200), cwd: "/repo" });
			assert.ok(
				Buffer.byteLength(server.socketPath, "utf8") < 100,
				`Expected socketPath < 100 bytes, got ${Buffer.byteLength(server.socketPath, "utf8")}`,
			);
			await server.start();
			try {
				assert.equal(existsSync(server.socketPath), true);
			} finally {
				await server.stop();
			}
		});
	});
});

function assertBalancedElisp(src: string): void {
	let depth = 0;
	for (let i = 0; i < src.length; i++) {
		const ch = src[i];
		if (ch === ";") {
			while (i < src.length && src[i] !== "\n") i++; continue;
		}
		if (ch === "\"") {
			i++;
			while (i < src.length && src[i] !== "\"") {
				if (src[i] === "\\") i++; i++;
			}
			continue;
		}
		if (ch === "?" && i + 1 < src.length) {
			i += src[i + 1] === "\\" ? 2 : 1; continue;
		}
		if (ch === "(") depth++;
		else if (ch === ")") {
			depth--;
			assert.ok(depth >= 0, `Unmatched closing parenthesis at offset ${i}`);
		}
	}
	assert.equal(depth, 0, `Unbalanced parentheses: remaining depth ${depth}`);
}

describe("emacs/lazypi.el structural checks", () => {
	it("has lexical-binding, balanced parens, provide, keymap, mode, and required commands", () => {
		const src = readFileSync(join(process.cwd(), "emacs", "lazypi.el"), "utf8"); assert.match(src, /lexical-binding: t/);
		assert.match(src, /\(provide 'lazypi\)/);
		assert.match(src, /\(defvar lazypi-command-map/); assert.match(src, /\(define-minor-mode lazypi-mode/);
		for (const cmd of [
			"lazypi-connect",
			"lazypi-disconnect",
			"lazypi-select-session",
			"lazypi-send-buffer",
			"lazypi-send-region",
			"lazypi-send-diagnostics",
			"lazypi-send-org-heading",
			"lazypi-kanban-list",
			"lazypi-kanban-move",
		]) {
			assert.match(src, new RegExp(`\\(defun ${cmd}\\b`));
		}
		assertBalancedElisp(src);
	});

	it("byte-compiles cleanly with emacs --batch when emacs is available", (t) => {
		const check = spawnSync("emacs", ["--version"], { encoding: "utf8" });
		if (check.error || check.status !== 0) {
			t.skip("emacs binary not available"); return;
		}
		const elPath = join(process.cwd(), "emacs", "lazypi.el");
		const elcPath = `${elPath}c`;
		try {
			const res = spawnSync("emacs", ["--batch", "--eval", "(setq byte-compile-error-on-warn t)", "-f", "batch-byte-compile", elPath], {
				encoding: "utf8",
			});
			assert.equal(res.status, 0, `emacs byte-compile failed:\n${res.stderr}\n${res.stdout}`);
		} finally {
			if (existsSync(elcPath)) rmSync(elcPath, { force: true });
		}
	});
});