import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import net from "node:net";
import { join } from "node:path";
import { afterEach, describe, it } from "node:test";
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

const tempDirs: string[] = [];
const activeServers: EmacsIpcServer[] = [];

function makeShortTempDir(): string {
	const dir = mkdtempSync(join("/tmp", "lp-ipc-"));
	tempDirs.push(dir);
	return dir;
}

afterEach(async () => {
	while (activeServers.length > 0) {
		const srv = activeServers.pop();
		if (srv) await srv.stop();
	}
	while (tempDirs.length > 0) {
		const dir = tempDirs.pop();
		if (dir) rmSync(dir, { recursive: true, force: true });
	}
});

interface NdjsonClient {
	socket: net.Socket;
	sendRaw(data: string): void;
	sendJson(obj: Record<string, unknown>): void;
	nextMessage(timeoutMs?: number): Promise<Record<string, unknown>>;
	close(): void;
}

async function connectClient(socketPath: string): Promise<NdjsonClient> {
	const socket = net.createConnection(socketPath);
	await new Promise<void>((resolve, reject) => {
		socket.once("connect", () => resolve());
		socket.once("error", reject);
	});

	let buf = "";
	const queue: Record<string, unknown>[] = [];
	const waiters: Array<(msg: Record<string, unknown>) => void> = [];

	socket.on("data", (chunk: Buffer) => {
		buf += chunk.toString("utf8");
		while (true) {
			const idx = buf.indexOf("\n");
			if (idx === -1) break;
			const line = buf.slice(0, idx).trim();
			buf = buf.slice(idx + 1);
			if (!line) continue;
			const msg = JSON.parse(line) as Record<string, unknown>;
			const waiter = waiters.shift();
			if (waiter) waiter(msg);
			else queue.push(msg);
		}
	});

	return {
		socket,
		sendRaw(data: string) {
			socket.write(data);
		},
		sendJson(obj: Record<string, unknown>) {
			socket.write(JSON.stringify(obj) + "\n");
		},
		nextMessage(timeoutMs = 2000) {
			if (queue.length > 0) {
				return Promise.resolve(queue.shift()!);
			}
			return new Promise((resolve, reject) => {
				const timer = setTimeout(() => {
					const i = waiters.indexOf(onMsg);
					if (i >= 0) waiters.splice(i, 1);
					reject(new Error("Timed out waiting for NDJSON message"));
				}, timeoutMs);
				const onMsg = (msg: Record<string, unknown>) => {
					clearTimeout(timer);
					resolve(msg);
				};
				waiters.push(onMsg);
			});
		},
		close() {
			socket.destroy();
		},
	};
}

describe("EmacsIpcServer", () => {
	it("creates registry, sets 0600 permissions, prunes dead PIDs, and cleans up on stop()", async () => {
		const ipcDir = makeShortTempDir();
		const deadJson = join(ipcDir, "999999-dead.json");
		const deadSock = join(ipcDir, "999999-dead.sock");
		writeFileSync(
			deadJson,
			JSON.stringify({ pid: 999999, sessionId: "dead", cwd: "/tmp", socketPath: deadSock }),
		);
		writeFileSync(deadSock, "");

		const server = new EmacsIpcServer({
			ipcDir,
			sessionId: "sess/1:alpha",
			cwd: "/workspace/demo",
			threadName: "Alpha Thread",
			isPidAliveFn: (pid) => pid === process.pid,
		});
		activeServers.push(server);
		await server.start();

		assert.equal(existsSync(deadJson), false);
		assert.equal(existsSync(deadSock), false);
		assert.equal(existsSync(server.socketPath), true);
		assert.equal(existsSync(server.registryPath), true);

		const sockMode = statSync(server.socketPath).mode & 0o777;
		assert.equal(sockMode, 0o600);

		const sessions = discoverEmacsIpcSessions(ipcDir, (pid) => pid === process.pid);
		assert.equal(sessions.length, 1);
		assert.equal(sessions[0]?.sessionId, "sess/1:alpha");
		assert.equal(sessions[0]?.threadName, "Alpha Thread");
		assert.equal(sessions[0]?.cwd, "/workspace/demo");

		await server.stop();
		assert.equal(existsSync(server.socketPath), false);
		assert.equal(existsSync(server.registryPath), false);
	});

	it("handles chunked & batched NDJSON framing, ping, session.info, and client.register", async () => {
		const ipcDir = makeShortTempDir();
		const server = new EmacsIpcServer({
			ipcDir,
			sessionId: "framing-test",
			cwd: "/repo/app",
			threadName: "Main",
		});
		activeServers.push(server);
		await server.start();

		const client = await connectClient(server.socketPath);
		try {
			const pingLine = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }) + "\n";
			client.sendRaw(pingLine.slice(0, 12));
			await new Promise((r) => setTimeout(r, 15));
			client.sendRaw(pingLine.slice(12));
			const pingResp = await client.nextMessage();
			assert.deepEqual(pingResp, {
				jsonrpc: "2.0",
				id: 1,
				result: { ok: true, sessionId: "framing-test", cwd: "/repo/app", threadName: "Main" },
			});

			const batch =
				JSON.stringify({ jsonrpc: "2.0", id: 2, method: "session.info" }) +
				"\n" +
				JSON.stringify({
					jsonrpc: "2.0",
					id: 3,
					method: "client.register",
					params: { emacsVersion: "29.4", frameName: "F1" },
				}) +
				"\n";
			client.sendRaw(batch);

			const resp2 = await client.nextMessage();
			const resp3 = await client.nextMessage();
			const byId = new Map([
				[resp2.id, resp2],
				[resp3.id, resp3],
			]);
			assert.equal((byId.get(2)?.result as Record<string, unknown>)?.sessionId, "framing-test");
			assert.equal((byId.get(3)?.result as Record<string, unknown>)?.ok, true);
		} finally {
			client.close();
		}
	});

	it("rejects malformed JSON with -32700 and oversized frames cleanly", async () => {
		const ipcDir = makeShortTempDir();
		const server = new EmacsIpcServer({
			ipcDir,
			sessionId: "hardened-test",
			cwd: "/repo",
			maxFrameBytes: 64,
		});
		activeServers.push(server);
		await server.start();

		const client = await connectClient(server.socketPath);
		try {
			client.sendRaw("{not valid json\n");
			const errResp = await client.nextMessage();
			assert.equal((errResp.error as Record<string, unknown>)?.code, JSONRPC_PARSE_ERROR);

			client.sendRaw("x".repeat(100) + "\n");
			const sizeResp = await client.nextMessage();
			assert.equal((sizeResp.error as Record<string, unknown>)?.code, JSONRPC_INVALID_REQUEST);
		} finally {
			client.close();
		}
	});

	it("formats prompt.send and prompt.insert for buffer, region, diagnostics, and org", async () => {
		const ipcDir = makeShortTempDir();
		const received: EmacsPromptPayloadEvent[] = [];
		const server = new EmacsIpcServer({
			ipcDir,
			sessionId: "prompt-test",
			cwd: "/repo",
			onPromptPayload: (ev) => {
				received.push(ev);
			},
		});
		activeServers.push(server);
		await server.start();

		const client = await connectClient(server.socketPath);
		try {
			client.sendJson({
				jsonrpc: "2.0",
				id: 1,
				method: "prompt.send",
				params: {
					mode: "buffer",
					path: "src/app.ts",
					language: "ts",
					content: "export const x = 1;",
				},
			});
			await client.nextMessage();

			client.sendJson({
				jsonrpc: "2.0",
				id: 2,
				method: "prompt.insert",
				params: {
					mode: "region",
					path: "src/app.ts",
					startLine: 10,
					endLine: 20,
					language: "ts",
					content: "return x + 1;",
				},
			});
			await client.nextMessage();

			client.sendJson({
				jsonrpc: "2.0",
				id: 3,
				method: "prompt.send",
				params: {
					mode: "diagnostics",
					path: "src/app.ts",
					diagnostics: [
						{ path: "src/app.ts", line: 12, col: 4, severity: "error", message: "Type mismatch", source: "tsc" },
					],
				},
			});
			await client.nextMessage();

			client.sendJson({
				jsonrpc: "2.0",
				id: 4,
				method: "prompt.send",
				params: {
					mode: "org",
					path: "TODO.org",
					startLine: 5,
					content: "* TODO Implement IPC",
				},
			});
			await client.nextMessage();

			assert.equal(received.length, 4);
			assert.equal(received[0]?.submit, true);
			assert.match(received[0]?.formattedText ?? "", /Buffer: \x60src\/app\.ts\x60/);
			assert.equal(received[1]?.submit, false);
			assert.match(received[1]?.formattedText ?? "", /Region: \x60src\/app\.ts\x60 \(L10-L20\)/);
			assert.match(received[2]?.formattedText ?? "", /\[error\] src\/app\.ts:12:4 \(tsc\): Type mismatch/);
			assert.match(received[3]?.formattedText ?? "", /Org heading from \x60TODO\.org\x60 \(L5\)/);

			const direct = formatEmacsContextPayload({ mode: "text", text: "Hello LazyPi" });
			assert.equal(direct, "Hello LazyPi");
		} finally {
			client.close();
		}
	});

	it("supports bidirectional jumpToLocation over socket and safe emacsclient fallback", async () => {
		const ipcDir = makeShortTempDir();
		const execCalls: Array<{ file: string; args: string[] }> = [];
		const server = new EmacsIpcServer({
			ipcDir,
			sessionId: "jump-test",
			cwd: "/repo",
			execFileFn: async (file, args) => {
				execCalls.push({ file, args });
				return { stdout: "", stderr: "" };
			},
		});
		activeServers.push(server);
		await server.start();

		const fallbackRes = await server.jumpToLocation({ path: "/repo/a.ts", line: 42, col: 7 });
		assert.deepEqual(fallbackRes, { ok: true, transport: "emacsclient" });
		assert.deepEqual(execCalls, [{ file: "emacsclient", args: ["-n", "+42:7", "--", "/repo/a.ts"] }]);

		const badRes = await server.jumpToLocation({ path: "/repo/a\x00.ts", line: 1 });
		assert.equal(badRes.ok, false);

		const client = await connectClient(server.socketPath);
		try {
			client.sendJson({ jsonrpc: "2.0", id: 1, method: "client.register", params: {} });
			await client.nextMessage();

			const liveRes = await server.jumpToLocation({ path: "/repo/b.ts", line: 9, col: 3 });
			assert.deepEqual(liveRes, { ok: true, transport: "socket" });
			const notif = await client.nextMessage();
			assert.deepEqual(notif, {
				jsonrpc: "2.0",
				method: "emacs.jumpToLocation",
				params: { path: "/repo/b.ts", line: 9, col: 3 },
			});
		} finally {
			client.close();
		}
	});

	it("delegates kanban.* RPCs and broadcasts notifyKanbanChanged", async () => {
		const ipcDir = makeShortTempDir();
		const unconfigured = new EmacsIpcServer({
			ipcDir,
			sessionId: "kanban-unconf",
			cwd: "/repo",
		});
		activeServers.push(unconfigured);
		await unconfigured.start();

		const c1 = await connectClient(unconfigured.socketPath);
		try {
			c1.sendJson({ jsonrpc: "2.0", id: 1, method: "kanban.list" });
			const errResp = await c1.nextMessage();
			assert.equal((errResp.error as Record<string, unknown>)?.code, JSONRPC_NOT_CONFIGURED);
		} finally {
			c1.close();
		}

		const ipcDir2 = makeShortTempDir();
		const calls: Array<{ method: string; params: Record<string, unknown> }> = [];
		const server = new EmacsIpcServer({
			ipcDir: ipcDir2,
			sessionId: "kanban-ok",
			cwd: "/repo",
			kanbanHandler: async (method, params) => {
				calls.push({ method, params });
				return { ok: true, method, count: 2 };
			},
		});
		activeServers.push(server);
		await server.start();

		const c2 = await connectClient(server.socketPath);
		try {
			c2.sendJson({ jsonrpc: "2.0", id: 10, method: "kanban.move", params: { cardId: "c1", column: "DONE" } });
			const resp = await c2.nextMessage();
			assert.deepEqual(resp.result, { ok: true, method: "kanban.move", count: 2 });
			assert.equal(calls.length, 1);

			const broadcast = server.notifyKanbanChanged({ filePath: "/repo/KANBAN.org", cardId: "c1" });
			assert.equal(broadcast.notifiedClients, 1);
			const notif = await c2.nextMessage();
			assert.deepEqual(notif, {
				jsonrpc: "2.0",
				method: "emacs.kanbanChanged",
				params: { filePath: "/repo/KANBAN.org", cardId: "c1" },
			});
		} finally {
			c2.close();
		}
	});

	it("rejects multi-byte UTF-8 frames exceeding maxFrameBytes by byte length", async () => {
		const ipcDir = makeShortTempDir();
		const server = new EmacsIpcServer({
			ipcDir,
			sessionId: "utf8-frame-test",
			cwd: "/repo",
			maxFrameBytes: 64,
		});
		activeServers.push(server);
		await server.start();

		const client = await connectClient(server.socketPath);
		try {
			// 20 emoji chars = 20 UTF-16 code units * 2 = 40 chars, but 80 UTF-8 bytes (> 64)
			const payload = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping", params: { t: "🚀".repeat(20) } });
			assert.ok(Buffer.byteLength(payload, "utf8") > 64);
			client.sendRaw(payload + "\n");
			const resp = await client.nextMessage();
			assert.equal((resp.error as Record<string, unknown>)?.code, JSONRPC_INVALID_REQUEST);
		} finally {
			client.close();
		}
	});

	it("handles JSON-RPC notifications without replying and rejects invalid id/params", async () => {
		const ipcDir = makeShortTempDir();
		const received: EmacsPromptPayloadEvent[] = [];
		const server = new EmacsIpcServer({
			ipcDir,
			sessionId: "jsonrpc-compliance",
			cwd: "/repo",
			onPromptPayload: (ev) => {
				received.push(ev);
			},
		});
		activeServers.push(server);
		await server.start();

		const client = await connectClient(server.socketPath);
		try {
			// Notification (no id) should not produce a reply
			client.sendJson({
				jsonrpc: "2.0",
				method: "prompt.insert",
				params: { mode: "text", text: "fire-and-forget" },
			});
			// Follow up with a real request; the first reply must be for id=42
			client.sendJson({ jsonrpc: "2.0", id: 42, method: "ping" });
			const pingResp = await client.nextMessage();
			assert.equal(pingResp.id, 42);
			assert.equal(received.length, 1);

			// Invalid id (object / array / boolean) => -32600
			client.sendJson({ jsonrpc: "2.0", id: { bad: true }, method: "ping" });
			const badIdObj = await client.nextMessage();
			assert.equal((badIdObj.error as Record<string, unknown>)?.code, JSONRPC_INVALID_REQUEST);

			client.sendJson({ jsonrpc: "2.0", id: true, method: "ping" });
			const badIdBool = await client.nextMessage();
			assert.equal((badIdBool.error as Record<string, unknown>)?.code, JSONRPC_INVALID_REQUEST);

			// Invalid params (array / string / number / boolean) => -32602
			client.sendJson({ jsonrpc: "2.0", id: 50, method: "ping", params: ["not-an-object"] });
			const badParamsArr = await client.nextMessage();
			assert.equal(badParamsArr.id, 50);
			assert.equal((badParamsArr.error as Record<string, unknown>)?.code, JSONRPC_INVALID_PARAMS);

			client.sendJson({ jsonrpc: "2.0", id: 51, method: "ping", params: "not-an-object" });
			const badParamsStr = await client.nextMessage();
			assert.equal(badParamsStr.id, 51);
			assert.equal((badParamsStr.error as Record<string, unknown>)?.code, JSONRPC_INVALID_PARAMS);
		} finally {
			client.close();
		}
	});

	it("processes batched NDJSON lines sequentially per client", async () => {
		const ipcDir = makeShortTempDir();
		const order: string[] = [];
		const server = new EmacsIpcServer({
			ipcDir,
			sessionId: "seq-order-test",
			cwd: "/repo",
			onPromptPayload: async (ev) => {
				order.push(`start:${ev.method}`);
				if (ev.method === "prompt.insert") {
					await new Promise((r) => setTimeout(r, 40));
				}
				order.push(`end:${ev.method}`);
			},
		});
		activeServers.push(server);
		await server.start();

		const client = await connectClient(server.socketPath);
		try {
			const batch =
				JSON.stringify({
					jsonrpc: "2.0",
					id: 1,
					method: "prompt.insert",
					params: { mode: "text", text: "first" },
				}) +
				"\n" +
				JSON.stringify({
					jsonrpc: "2.0",
					id: 2,
					method: "prompt.send",
					params: { mode: "text", text: "second" },
				}) +
				"\n";
			client.sendRaw(batch);

			const r1 = await client.nextMessage();
			const r2 = await client.nextMessage();
			assert.equal(r1.id, 1);
			assert.equal(r2.id, 2);
			assert.deepEqual(order, [
				"start:prompt.insert",
				"end:prompt.insert",
				"start:prompt.send",
				"end:prompt.send",
			]);
		} finally {
			client.close();
		}
	});

	it("pruneStaleSessions refuses to delete out-of-dir socketPath or non-.sock files", () => {
		const ipcDir = makeShortTempDir();
		const outsideDir = makeShortTempDir();
		const outsideFile = join(outsideDir, "victim.sock");
		const nonSockInDir = join(ipcDir, "keep.txt");
		writeFileSync(outsideFile, "important");
		writeFileSync(nonSockInDir, "keep");

		writeFileSync(
			join(ipcDir, "999991-evil.json"),
			JSON.stringify({ pid: 999991, sessionId: "evil", cwd: "/tmp", socketPath: outsideFile }),
		);
		writeFileSync(
			join(ipcDir, "999992-nonsock.json"),
			JSON.stringify({ pid: 999992, sessionId: "nonsock", cwd: "/tmp", socketPath: nonSockInDir }),
		);

		pruneStaleSessions(ipcDir, () => false);

		assert.equal(existsSync(outsideFile), true);
		assert.equal(existsSync(nonSockInDir), true);
	});

	it("keeps socketPath under 100 bytes for long sessionIds", async () => {
		const ipcDir = makeShortTempDir();
		const server = new EmacsIpcServer({
			ipcDir,
			sessionId: "a".repeat(200),
			cwd: "/repo",
		});
		activeServers.push(server);
		assert.ok(
			Buffer.byteLength(server.socketPath, "utf8") < 100,
			`Expected socketPath < 100 bytes, got ${Buffer.byteLength(server.socketPath, "utf8")}`,
		);
		await server.start();
		assert.equal(existsSync(server.socketPath), true);
	});

	it("uses dynamic backtick fences when content contains triple backticks", () => {
		const formatted = formatEmacsContextPayload({
			mode: "buffer",
			path: "README.md",
			language: "markdown",
			content: "Example:\n\`\`\`ts\nconst x = 1;\n\`\`\`",
		});
		assert.match(formatted, /\`\`\`\`markdown\n/);
		assert.match(formatted, /\n\`\`\`\`$/);
	});

	it("does not pick unregistered sockets for jumpToLocation and rejects whitespace paths", async () => {
		const ipcDir = makeShortTempDir();
		const execCalls: Array<{ file: string; args: string[] }> = [];
		const server = new EmacsIpcServer({
			ipcDir,
			sessionId: "unreg-jump",
			cwd: "/repo",
			execFileFn: async (file, args) => {
				execCalls.push({ file, args });
				return { stdout: "", stderr: "" };
			},
		});
		activeServers.push(server);
		await server.start();

		const probeClient = await connectClient(server.socketPath);
		try {
			// Ensure probe socket is connected, but never calls client.register
			probeClient.sendJson({ jsonrpc: "2.0", id: 1, method: "ping" });
			await probeClient.nextMessage();

			const wsRes = await server.jumpToLocation({ path: "   ", line: 1 });
			assert.equal(wsRes.ok, false);

			const res = await server.jumpToLocation({ path: "/repo/x.ts", line: 5, col: 2 });
			assert.deepEqual(res, { ok: true, transport: "emacsclient" });
			assert.equal(execCalls.length, 1);
		} finally {
			probeClient.close();
		}
	});
});

describe("emacs/lazypi.el structural checks", () => {
	it("has lexical-binding, balanced parens, provide, keymap, mode, and required commands", () => {
		const elPath = join(process.cwd(), "emacs", "lazypi.el");
		const src = readFileSync(elPath, "utf8");

		assert.match(src, /lexical-binding: t/);
		assert.match(src, /\(provide 'lazypi\)/);
		assert.match(src, /\(defvar lazypi-command-map/);
		assert.match(src, /\(define-minor-mode lazypi-mode/);

		const requiredCommands = [
			"lazypi-connect",
			"lazypi-disconnect",
			"lazypi-select-session",
			"lazypi-send-buffer",
			"lazypi-send-region",
			"lazypi-send-diagnostics",
			"lazypi-send-org-heading",
			"lazypi-kanban-list",
			"lazypi-kanban-move",
		];
		for (const cmd of requiredCommands) {
			assert.match(src, new RegExp(`\\(defun ${cmd}\\b`));
		}

		let depth = 0;
		let inString = false;
		let inComment = false;
		for (let i = 0; i < src.length; i++) {
			const ch = src[i];
			if (inComment) {
				if (ch === "\n") inComment = false;
				continue;
			}
			if (inString) {
				if (ch === "\\") {
					i++;
					continue;
				}
				if (ch === "\"") inString = false;
				continue;
			}
			if (ch === ";") {
				inComment = true;
				continue;
			}
			if (ch === "\"") {
				inString = true;
				continue;
			}
			if (ch === "?" && i + 1 < src.length) {
				i += src[i + 1] === "\\" ? 2 : 1;
				continue;
			}
			if (ch === "(") depth++;
			else if (ch === ")") depth--;
			assert.ok(depth >= 0, `Unmatched closing parenthesis at offset ${i}`);
		}
		assert.equal(depth, 0, `Unbalanced parentheses: remaining depth ${depth}`);
	});

	it("byte-compiles cleanly with emacs --batch when emacs is available", (t) => {
		const check = spawnSync("emacs", ["--version"], { encoding: "utf8" });
		if (check.error || check.status !== 0) {
			t.skip("emacs binary not available");
			return;
		}
		const elPath = join(process.cwd(), "emacs", "lazypi.el");
		const elcPath = `${elPath}c`;
		try {
			const res = spawnSync(
				"emacs",
				["--batch", "--eval", "(setq byte-compile-error-on-warn t)", "-f", "batch-byte-compile", elPath],
				{ encoding: "utf8" },
			);
			assert.equal(res.status, 0, `emacs byte-compile failed:\n${res.stderr}\n${res.stdout}`);
		} finally {
			if (existsSync(elcPath)) {
				rmSync(elcPath, { force: true });
			}
		}
	});
});
