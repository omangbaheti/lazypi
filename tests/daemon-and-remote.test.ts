import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import test from "node:test";
import { DAEMON_PROTOCOL_VERSION, encodeNdjsonFrame, readDaemonMeta } from "../extensions/lazypi/daemon-protocol.ts";
import { LazyPiDaemonServer } from "../extensions/lazypi/daemon-server.ts";
import { HerdrBridge } from "../extensions/lazypi/herdr-bridge.ts";
import { buildLiveStreamSnapshot, resolveLiveStreamPath } from "../extensions/lazypi/live-stream-preview.ts";
import { QuotaTracker } from "../extensions/lazypi/quota-tracker.ts";
import { buildRemoteAttachCommand, buildSshTunnelArgs } from "../extensions/lazypi/remote-transport.ts";

class TestRpcClient {
	private socket: net.Socket;
	private buffer = Buffer.alloc(0);
	private nextId = 1;
	private pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();
	public notifications: Array<{ method: string; params?: Record<string, unknown> }> = [];

	private constructor(socket: net.Socket) {
		this.socket = socket;
		socket.on("data", (chunk: Buffer) => {
			this.buffer = Buffer.concat([this.buffer, chunk]);
			while (true) {
				const nl = this.buffer.indexOf(0x0a);
				if (nl === -1) break;
				const line = this.buffer.subarray(0, nl).toString("utf8").trim();
				this.buffer = this.buffer.subarray(nl + 1);
				if (!line) continue;
				const msg = JSON.parse(line) as { id?: number; result?: unknown; error?: { message?: string; code?: number }; method?: string; params?: Record<string, unknown> };
				if (typeof msg.id === "number" && this.pending.has(msg.id)) {
					const p = this.pending.get(msg.id)!;
					this.pending.delete(msg.id);
					if (msg.error) p.reject(new Error(msg.error.message || "RPC error"));
					else p.resolve(msg.result);
				} else if (typeof msg.method === "string") {
					this.notifications.push({ method: msg.method, params: msg.params });
				}
			}
		});
	}

	static connectUnix(socketPath: string): Promise<TestRpcClient> {
		return new Promise((resolve, reject) => {
			const sock = net.createConnection(socketPath);
			sock.once("connect", () => resolve(new TestRpcClient(sock)));
			sock.once("error", reject);
		});
	}

	static connectTcp(host: string, port: number): Promise<TestRpcClient> {
		return new Promise((resolve, reject) => {
			const sock = net.createConnection({ host, port });
			sock.once("connect", () => resolve(new TestRpcClient(sock)));
			sock.once("error", reject);
		});
	}

	request(method: string, params?: Record<string, unknown>): Promise<unknown> {
		const id = this.nextId++;
		return new Promise((resolve, reject) => {
			this.pending.set(id, { resolve, reject });
			this.socket.write(encodeNdjsonFrame({ jsonrpc: "2.0", id, method, params }));
		});
	}

	close(): void {
		try { this.socket.destroy(); } catch {}
	}
}

function createFakeSpawn(recorded: Array<{ cmd: string; args: string[] }>) {
	return ((cmd: string, args: string[] = []) => {
		recorded.push({ cmd, args });
		const proc = new EventEmitter() as EventEmitter & {
			stdin: PassThrough;
			stdout: PassThrough;
			stderr: PassThrough;
			pid: number;
			killed: boolean;
			kill: () => boolean;
			unref: () => void;
		};
		proc.stdin = new PassThrough();
		proc.stdout = new PassThrough();
		proc.stderr = new PassThrough();
		proc.pid = 42424;
		proc.killed = false;
		proc.kill = () => { proc.killed = true; proc.emit("exit", 0); return true; };
		proc.unref = () => {};
		return proc;
	}) as unknown as typeof import("node:child_process").spawn;
}

function writeSampleSession(agentDir: string, cwd: string, name: string): string {
	const slug = "--" + cwd.replace(/^\/+/, "").replace(/\//g, "-") + "--";
	const sessDir = join(agentDir, "sessions", slug);
	mkdirSync(sessDir, { recursive: true });
	const sp = join(sessDir, `2026-12-30T10-00-00-000Z_${name}.jsonl`);
	const lines = [
		JSON.stringify({ type: "session", version: 3, id: name, timestamp: "2026-12-30T10:00:00.000Z", cwd }),
		JSON.stringify({ type: "session_info", id: "si1", timestamp: "2026-12-30T10:00:01.000Z", name }),
		JSON.stringify({ type: "message", id: "m1", parentId: null, timestamp: "2026-12-30T10:00:02.000Z", message: { role: "user", content: "Fix the parser bug" } }),
		JSON.stringify({ type: "message", id: "m2", parentId: "m1", timestamp: "2026-12-30T10:00:03.000Z", message: { role: "assistant", content: [{ type: "text", text: "Fixed parser.ts cleanly." }] } }),
	];
	writeFileSync(sp, lines.join("\n") + "\n", "utf8");
	return sp;
}

test("LazyPiDaemonServer covers bootstrap, live subscriptions, kanban, diff comments, btw, and presets", async () => {
	const root = mkdtempSync(join(tmpdir(), "lazypi-daemon-test-"));
	const daemonDir = join(root, "daemon");
	const agentDir = join(root, "agent");
	const projectDir = join(root, "project");
	mkdirSync(projectDir, { recursive: true });
	mkdirSync(agentDir, { recursive: true });
	writeFileSync(join(projectDir, "tasks.org"), "* TODO [#A] Ship Emacs UI :emacs:\n* DONE Initial setup\n", "utf8");
	const sessionPath = writeSampleSession(agentDir, projectDir, "demo-thread");

	let herdrUp = false;
	const spawned: Array<{ cmd: string; args: string[] }> = [];
	const fakeHerdr = new HerdrBridge({
		requestFn: async (method) => {
			if (!herdrUp) return { ok: false, error: { code: "ECONNREFUSED", message: "Herdr offline" } };
			if (method === "session.snapshot") {
				return { ok: true, result: { snapshot: { workspaces: [], tabs: [], panes: [], agents: [] } } };
			}
			if (method === "tab.create") {
				return { ok: true, result: { tab: { tab_id: "t1" }, root_pane: { pane_id: "p1" } } };
			}
			return { ok: true, result: {} };
		},
	});
	const fakeSpawn = createFakeSpawn(spawned);
	const quotaTracker = new QuotaTracker({ adapters: [] });

	const server = new LazyPiDaemonServer({
		daemonDir,
		agentDir,
		cwd: projectDir,
		herdrBridge: fakeHerdr,
		quotaTracker,
		spawnFn: ((cmd: string, args?: string[]) => {
			if (cmd === "herdr") herdrUp = true;
			return fakeSpawn(cmd, args ?? []);
		}) as unknown as typeof import("node:child_process").spawn,
		btwExecutor: async ({ question }) => `Answer to: ${question}`,
	});

	const meta = await server.start();
	assert.equal(meta.version, DAEMON_PROTOCOL_VERSION);
	assert.equal(readDaemonMeta(daemonDir)?.pid, process.pid);

	const client = await TestRpcClient.connectUnix(server.getSocketPath());
	try {
		const ping = await client.request("daemon.ping") as { ok: boolean; pong: boolean };
		assert.equal(ping.ok, true);
		assert.equal(ping.pong, true);

		const reg = await client.request("client.register", { clientKind: "tui", name: "test-tui" }) as { ok: boolean };
		assert.equal(reg.ok, true);

		const herdrEnsured = await client.request("herdr.ensure", { cwd: projectDir }) as { ok: boolean; started: boolean; running: boolean };
		assert.equal(herdrEnsured.ok, true);
		assert.equal(herdrEnsured.started, true);
		assert.equal(herdrEnsured.running, true);

		const spawnedHerdr = await client.request("session.spawn", { cwd: projectDir, name: "From Emacs", preferHerdr: true }) as { ok: boolean; mode: string; sessionPath: string };
		assert.equal(spawnedHerdr.ok, true);
		assert.equal(spawnedHerdr.mode, "herdr");
		assert.ok(spawnedHerdr.sessionPath.endsWith(".jsonl"));

		herdrUp = false;
		const spawnedRpc = await client.request("session.spawn", { cwd: projectDir, name: "Headless RPC", preferHerdr: false }) as { ok: boolean; mode: string; pid: number };
		assert.equal(spawnedRpc.ok, true);
		assert.equal(spawnedRpc.mode, "pi-rpc");
		assert.equal(spawnedRpc.pid, 42424);

		const sub = await client.request("thread.subscribe", { sessionPath }) as { ok: boolean; checkpoints: Array<{ userPrompt: string }> };
		assert.equal(sub.ok, true);
		assert.equal(sub.checkpoints.length, 1);
		assert.equal(sub.checkpoints[0].userPrompt, "Fix the parser bug");

		const livePath = resolveLiveStreamPath(sessionPath);
		mkdirSync(join(livePath, ".."), { recursive: true });
		const snap = buildLiveStreamSnapshot(sessionPath, {
			id: "live-2",
			index: 2,
			title: "Live turn",
			explicitTitle: false,
			pinned: false,
			streaming: true,
			createdAt: Date.now(),
			userPrompt: "Stream now",
			assistantText: "Streaming token by token",
			thinkingText: "",
			tools: [],
			diffs: [],
			version: 1,
		});
		writeFileSync(livePath, JSON.stringify(snap), "utf8");
		await new Promise((r) => setTimeout(r, 450));
		assert.ok(client.notifications.some((n) => n.method === "thread.live" && n.params?.liveActive === true));

		const kb = await client.request("kanban.list", { cwd: projectDir }) as { columns: Array<{ name: string; cards: unknown[] }>; cards: unknown[] };
		assert.equal(kb.cards.length, 2);
		const todoCol = kb.columns.find((c) => c.name === "TODO");
		assert.ok(todoCol);
		assert.equal(todoCol.cards.length, 1);

		const createdCard = await client.request("kanban.create", { cwd: projectDir, title: "Wire remote devices", status: "TODO" }) as { card: { id: string } };
		assert.ok(createdCard.card.id);
		await client.request("kanban.move", { cwd: projectDir, cardId: createdCard.card.id, column: "DONE" });
		assert.ok(client.notifications.some((n) => n.method === "kanban.changed"));

		const addedComment = await client.request("diff.comments.add", {
			sessionPath,
			filePath: "extensions/lazypi/daemon-server.ts",
			hunkIndex: 0,
			hunkHeader: "@@ -1,3 +1,4 @@",
			startLine: 10,
			endLine: 12,
			body: "Check edge case",
		}) as { comment: { id: string }; pendingCount: number };
		assert.equal(addedComment.pendingCount, 1);

		const btwRes = await client.request("btw.ask", { sessionPath, cwd: projectDir, question: "How does daemon work?" }) as { turn: { answer: string } };
		assert.equal(btwRes.turn.answer, "Answer to: How does daemon work?");

		const treemap = await client.request("context.treemap", { sessionPath, cwd: projectDir }) as { snapshot: { usedTokens: number; contextWindow: number } };
		assert.ok(typeof treemap.snapshot.usedTokens === "number");
		assert.equal(treemap.snapshot.contextWindow, 200_000);

	} finally {
		client.close();
		await server.stop();
		rmSync(root, { recursive: true, force: true });
	}
});

test("RemoteDeviceManager proxies RPCs and live notifications between two daemons over TCP with auth token", async () => {
	const root = mkdtempSync(join(tmpdir(), "lazypi-remote-test-"));
	const localDir = join(root, "local-daemon");
	const remoteDir = join(root, "remote-daemon");
	const localAgent = join(root, "local-agent");
	const remoteAgent = join(root, "remote-agent");
	const remoteProject = join(root, "remote-project");
	mkdirSync(remoteProject, { recursive: true });
	mkdirSync(localAgent, { recursive: true });
	mkdirSync(remoteAgent, { recursive: true });
	writeFileSync(join(remoteProject, "tasks.org"), "* TODO Remote card\n", "utf8");
	const remoteSession = writeSampleSession(remoteAgent, remoteProject, "remote-session");

	const remoteServer = new LazyPiDaemonServer({
		daemonDir: remoteDir,
		agentDir: remoteAgent,
		cwd: remoteProject,
		tcpHost: "127.0.0.1",
		tcpPort: 0,
		authToken: "secret-token",
	});
	const localServer = new LazyPiDaemonServer({
		daemonDir: localDir,
		agentDir: localAgent,
		cwd: root,
	});

	await remoteServer.start();
	await localServer.start();
	const tcpPort = remoteServer.getTcpPort()!;
	assert.ok(tcpPort > 0);

	const unauthClient = await TestRpcClient.connectTcp("127.0.0.1", tcpPort);
	try {
		await assert.rejects(() => unauthClient.request("daemon.info"), /Authentication required/);
	} finally {
		unauthClient.close();
	}

	const client = await TestRpcClient.connectUnix(localServer.getSocketPath());
	try {
		await client.request("client.register", { clientKind: "tui" });
		await client.request("remote.hosts.add", {
			id: "dev-box",
			label: "Dev Box",
			transport: "tcp",
			tcpHost: "127.0.0.1",
			tcpPort,
			token: "secret-token",
		});
		const connRes = await client.request("remote.hosts.connect", { id: "dev-box" }) as { status: { state: string; latencyMs: number } };
		assert.equal(connRes.status.state, "connected");
		assert.ok(connRes.status.latencyMs >= 1);

		const remoteKb = await client.request("kanban.list", { hostId: "dev-box", cwd: remoteProject }) as { cards: Array<{ title: string }> };
		assert.equal(remoteKb.cards.length, 1);
		assert.equal(remoteKb.cards[0].title, "Remote card");

		const sub = await client.request("thread.subscribe", { hostId: "dev-box", sessionPath: remoteSession }) as { ok: boolean; checkpoints: unknown[] };
		assert.equal(sub.ok, true);
		assert.equal(sub.checkpoints.length, 1);

		const livePath = resolveLiveStreamPath(remoteSession);
		mkdirSync(join(livePath, ".."), { recursive: true });
		writeFileSync(livePath, JSON.stringify(buildLiveStreamSnapshot(remoteSession, {
			id: "r-live",
			index: 2,
			title: "Remote stream",
			explicitTitle: false,
			pinned: false,
			streaming: true,
			createdAt: Date.now(),
			userPrompt: "Run tests",
			assistantText: "Remote tokens streaming",
			thinkingText: "",
			tools: [],
			diffs: [],
			version: 1,
		})), "utf8");
		await new Promise((r) => setTimeout(r, 450));
		assert.ok(client.notifications.some((n) => n.method === "thread.live" && n.params?.hostId === "dev-box"));

		const tunnelArgs = buildSshTunnelArgs({ id: "box", label: "Box", transport: "ssh-tunnel", sshTarget: "user@dev-box" }, "/tmp/box.sock");
		assert.ok(tunnelArgs.includes("-N"));
		assert.ok(tunnelArgs.includes("-L"));
		const attachCmd = buildRemoteAttachCommand({ id: "box", label: "Box", transport: "ssh-tunnel", sshTarget: "user@dev-box" }, { session: "lazypi" });
		assert.ok(attachCmd.includes("herdr --remote"));
	} finally {
		client.close();
		await localServer.stop();
		await remoteServer.stop();
		rmSync(root, { recursive: true, force: true });
	}
});
