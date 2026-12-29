import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { visibleWidth } from "@earendil-works/pi-tui";
import {
	attachRemoteSession,
	buildAttachCommand,
	buildRemoteProbeCommand,
	buildRemoteSpawnScript,
	buildRemoteSteerScript,
	buildRemoteThreadNodes,
	buildSshBaseArgs,
	classifySshError,
	defaultExecFileFn,
	loadRemoteHosts,
	parseRemoteProbeOutput,
	parseSshConfigHosts,
	RemoteHerdrManager,
	RemoteHerdrModalController,
	saveRemoteHosts,
	spawnRemoteSession,
	steerRemoteSession,
	validateIdentityFile,
	validatePort,
	validateSshTarget,
	type ExecFileFn,
	type RemoteHostConfig,
	type RemoteHostSnapshot,
	type RemoteSessionInfo,
} from "../extensions/lazypi/remote-herdr.ts";
import { ASCII_GLYPHS } from "../extensions/lazypi/terminal.ts";

const execFileAsync = promisify(execFile);

function startMockHerdrSocket(
	socketPath: string,
	handler: (req: { id: string; method: string; params?: Record<string, unknown> }) => Record<string, unknown>,
): Promise<{ server: Server; requests: Array<{ id: string; method: string; params?: Record<string, unknown> }> }> {
	return new Promise((resolve, reject) => {
		const requests: Array<{ id: string; method: string; params?: Record<string, unknown> }> = [];
		const server = createServer((socket) => {
			let buf = "";
			socket.setEncoding("utf8");
			socket.on("data", (chunk: string) => {
				buf += chunk;
				let nl: number;
				while ((nl = buf.indexOf("\n")) >= 0) {
					const line = buf.slice(0, nl).trim();
					buf = buf.slice(nl + 1);
					if (!line) continue;
					const req = JSON.parse(line) as { id: string; method: string; params?: Record<string, unknown> };
					requests.push(req);
					const resp = handler(req);
					socket.write(`${JSON.stringify({ id: req.id, ...resp })}\n`);
				}
			});
		});
		server.on("error", reject);
		server.listen(socketPath, () => resolve({ server, requests }));
	});
}

test("parseSshConfigHosts preserves alias as sshTarget for ProxyJump and stores HostName/User metadata", () => {
	const raw = `
# Global defaults
Host *
    ServerAliveInterval 60

Host dev-box staging-* !prod-bad gpu-01
    HostName 10.0.0.42 # inline comment
    User alice
    Port 2222
    ProxyJump bastion
    IdentityFile "~/.ssh/id_ed25519"

Host bastion
    HostName=bastion.example.com
    User=ops
    Port=22
    IdentityFile=-oBadOption=1
`;
	const hosts = parseSshConfigHosts(raw);
	assert.equal(hosts.length, 3);
	assert.deepEqual(hosts[0], {
		id: "dev-box",
		label: "dev-box",
		sshTarget: "dev-box",
		hostName: "10.0.0.42",
		user: "alice",
		port: 2222,
		identityFile: "~/.ssh/id_ed25519",
		enabled: true,
	});
	assert.equal(hosts[1]?.id, "gpu-01");
	assert.equal(hosts[1]?.sshTarget, "gpu-01");
	assert.equal(hosts[1]?.hostName, "10.0.0.42");
	assert.deepEqual(hosts[2], {
		id: "bastion",
		label: "bastion",
		sshTarget: "bastion",
		hostName: "bastion.example.com",
		user: "ops",
		port: 22,
		enabled: true,
	});
});

test("loadRemoteHosts validates sshTarget/identityFile, skips invalid entries, and roundtrips", () => {
	const dir = mkdtempSync(join(tmpdir(), "lazypi-remote-"));
	try {
		const cfgPath = join(dir, "nested", "remote-hosts.json");
		assert.deepEqual(loadRemoteHosts(cfgPath), []);

		const hosts: RemoteHostConfig[] = [
			{
				id: "prod-1",
				label: "Prod Box",
				sshTarget: "deploy@10.1.2.3",
				port: 2200,
				identityFile: "/home/u/.ssh/prod_key",
				remoteSocketPath: "/tmp/herdr.sock",
				remoteSessionDir: "/home/deploy/.pi/agent/sessions",
				enabled: true,
				tags: ["gpu", "us-east"],
			},
		];
		saveRemoteHosts(hosts, cfgPath);
		const loaded = loadRemoteHosts(cfgPath);
		assert.deepEqual(loaded, hosts);

		// Invalid entries are skipped
		writeFileSync(
			cfgPath,
			JSON.stringify({
				version: 1,
				hosts: [
					{ id: "bad-target", label: "Bad", sshTarget: "-oProxyCommand=id" },
					{ id: "bad-key", label: "BadKey", sshTarget: "ok@host", identityFile: "-oBad=1" },
					{ id: "good", label: "Good", sshTarget: "ok@host" },
				],
			}),
			"utf8",
		);
		const filtered = loadRemoteHosts(cfgPath);
		assert.equal(filtered.length, 1);
		assert.equal(filtered[0]?.id, "good");

		writeFileSync(cfgPath, "{ not valid json", "utf8");
		assert.deepEqual(loadRemoteHosts(cfgPath), []);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("SSH argument validation rejects flag injection, whitespace, control chars, and invalid ports", () => {
	assert.throws(() => validateSshTarget("-oProxyCommand=id"), /must not start with '-'/);
	assert.throws(() => validateSshTarget("user@host rm -rf /"), /whitespace or control/);
	assert.throws(() => validateSshTarget("user@host\nwhoami"), /whitespace or control/);
	assert.throws(() => validateSshTarget("   "), /must not be empty/);
	assert.throws(() => validateIdentityFile("-oBad=1"), /must not start with '-'/);
	assert.throws(() => validatePort(0), /between 1 and 65535/);
	assert.throws(() => validatePort(70000), /between 1 and 65535/);

	const args = buildSshBaseArgs(
		{ id: "h1", label: "H1", sshTarget: "alice@10.0.0.5", port: 2222, identityFile: "/tmp/k" },
		{ connectTimeoutSec: 4, allocateTty: true },
	);
	assert.deepEqual(args, [
		"-o",
		"BatchMode=yes",
		"-o",
		"ConnectTimeout=4",
		"-o",
		"ServerAliveInterval=5",
		"-t",
		"-p",
		"2222",
		"-i",
		"/tmp/k",
		"--",
		"alice@10.0.0.5",
	]);
});

test("Real node execution of generated probe, spawn, and steer scripts against mock Unix socket Herdr server", async () => {
	const dir = mkdtempSync(join(tmpdir(), "lazypi-herdr-exec-"));
	const socketPath = join(dir, "herdr.sock");
	const sessionDir = join(dir, "sessions");
	const projectSlugDir = join(sessionDir, "--srv-my-app--");
	mkdirSync(projectSlugDir, { recursive: true });

	const nestedSessionFile = join(projectSlugDir, "2026-01-01_abc.jsonl");
	writeFileSync(
		nestedSessionFile,
		[
			JSON.stringify({ type: "session", id: "sess-nested-1", cwd: "/srv/my-app" }),
			JSON.stringify({ type: "session_info", name: "Nested API Session" }),
		].join("\n") + "\n",
		"utf8",
	);

	let failSteerSendKeys = false;
	const { server, requests } = await startMockHerdrSocket(socketPath, (req) => {
		if (req.method === "session.snapshot") {
			return {
				ok: true,
				result: {
					snapshot: {
						workspaces: [],
						tabs: [],
						panes: [],
						agents: [
							{
								pane_id: "pane-live-1",
								tab_id: "tab-1",
								workspace_id: "ws-1",
								cwd: "/srv/live",
								agent_status: "working",
								terminal_title_stripped: "Live Agent",
							},
						],
					},
				},
			};
		}
		if (req.method === "tab.create") {
			return { ok: true, result: { tab: { tab_id: "tab-new" }, root_pane: { pane_id: "pane-new" } } };
		}
		if (req.method === "worktree.create") {
			return {
				ok: true,
				result: {
					worktree: { path: "/srv/wt-feat" },
					tab: { tab_id: "tab-wt" },
					root_pane: { pane_id: "pane-wt" },
				},
			};
		}
		if (req.method === "pane.send_text") {
			return { ok: true, result: {} };
		}
		if (req.method === "pane.send_keys") {
			if (failSteerSendKeys) {
				return { ok: false, error: { message: "pane closed" } };
			}
			return { ok: true, result: {} };
		}
		return { ok: false, error: { message: `unknown method ${req.method}` } };
	});

	try {
		// 1. Execute generated probe command with real sh -c (exact command sent over SSH)
		const host: RemoteHostConfig = {
			id: "dev",
			label: "Dev",
			sshTarget: "dev",
			remoteSocketPath: socketPath,
			remoteSessionDir: sessionDir,
		};
		const probeCmd = buildRemoteProbeCommand(host);
		const probeRes = await execFileAsync("sh", ["-c", probeCmd], { timeout: 5000 });
		const sessions = parseRemoteProbeOutput("dev", probeRes.stdout, 1000);
		assert.ok(requests.some((r) => r.method === "session.snapshot"), "Probe must call session.snapshot");
		const live = sessions.find((s) => s.paneId === "pane-live-1");
		assert.ok(live, "Should discover live Herdr pane");
		assert.equal(live.status, "working");
		const nested = sessions.find((s) => s.id === "sess-nested-1");
		assert.ok(nested, "Should recursively discover nested session file");
		assert.equal(nested.name, "Nested API Session");
		assert.equal(nested.cwd, "/srv/my-app");

		// 2. Execute generated spawn script with real node (worktreeBranch + prompt)
		const spawnScript = buildRemoteSpawnScript();
		const spawnExec = await defaultExecFileFn("node", ["-e", spawnScript], {
			timeout: 5000,
			input: JSON.stringify({
				cwd: "/srv/my-app",
				label: "feat-x",
				prompt: "fix $(echo nope)",
				worktreeBranch: "feat/x",
				socketPath,
			}),
		});
		const spawnOut = JSON.parse(spawnExec.stdout) as { ok: boolean; paneId?: string; tabId?: string; cwd?: string };
		assert.equal(spawnOut.ok, true);
		assert.equal(spawnOut.paneId, "pane-wt");
		assert.equal(spawnOut.tabId, "tab-wt");
		assert.equal(spawnOut.cwd, "/srv/wt-feat");
		const sendTextReq = requests.find((r) => r.method === "pane.send_text" && r.params?.pane_id === "pane-wt");
		assert.ok(sendTextReq, "Spawn should launch pi via pane.send_text");
		assert.equal(sendTextReq.params?.text, "pi 'fix $(echo nope)'");

		// 3. Execute generated steer script with real node (success path)
		const steerScript = buildRemoteSteerScript();
		const steerExec = await defaultExecFileFn("node", ["-e", steerScript], {
			timeout: 5000,
			input: JSON.stringify({
				paneId: "pane-live-1",
				message: "run tests now",
				socketPath,
			}),
		});
		const steerOut = JSON.parse(steerExec.stdout) as { ok: boolean; deliveredTo?: string };
		assert.equal(steerOut.ok, true);
		assert.equal(steerOut.deliveredTo, "pane-live-1");

		// 4. Execute generated steer script when pane.send_keys returns ok: false
		failSteerSendKeys = true;
		const steerFailExec = await defaultExecFileFn("node", ["-e", steerScript], {
			timeout: 5000,
			input: JSON.stringify({
				paneId: "pane-live-1",
				message: "hello",
				socketPath,
			}),
		});
		const steerFailOut = JSON.parse(steerFailExec.stdout) as { ok: boolean; error?: string };
		assert.equal(steerFailOut.ok, false);
		assert.match(steerFailOut.error ?? "", /pane closed/);
	} finally {
		server.close();
		rmSync(dir, { recursive: true, force: true });
	}
});

test("parseRemoteProbeOutput merges Herdr panes and Pi session files gracefully", () => {
	const stdout = `some motd noise
{"panes":[{"pane_id":"p1","tab_id":"t1","workspace_id":"w1","cwd":"/srv/app","agent_status":"working","terminal_title_stripped":"api-server","agent_session":{"value":"/home/u/.pi/s1.jsonl"}}],"sessions":[{"id":"s1","name":"s1","cwd":"/srv/app","sessionFile":"/home/u/.pi/s1.jsonl","updatedAt":2000,"model":"claude-sonnet"},{"id":"s2","name":"worker","cwd":"/srv/worker","status":"idle","updatedAt":1500}]}
`;
	const sessions = parseRemoteProbeOutput("dev", stdout, 1000);
	assert.equal(sessions.length, 2);
	assert.equal(sessions[0]?.paneId, "p1");
	assert.equal(sessions[0]?.status, "working");
	assert.equal(sessions[0]?.model, "claude-sonnet");
	assert.equal(sessions[1]?.id, "s2");
	assert.deepEqual(parseRemoteProbeOutput("dev", "not json at all"), []);
});

test("RemoteHerdrManager deduplicates concurrent pollHost calls, prunes pollMeta, and handles backoff", async () => {
	let now = 10_000;
	let calls = 0;
	let releaseFirst!: () => void;
	const firstGate = new Promise<void>((r) => {
		releaseFirst = r;
	});

	const mockExec: ExecFileFn = async () => {
		calls++;
		if (calls === 1) {
			await firstGate;
			return {
				stdout: JSON.stringify({
					panes: [],
					sessions: [{ id: "s1", name: "api", cwd: "/app", status: "working", updatedAt: now }],
				}),
				stderr: "",
			};
		}
		const err = new Error("Permission denied (publickey)") as Error & { stderr?: string };
		err.stderr = "Permission denied (publickey)";
		throw err;
	};

	const manager = new RemoteHerdrManager({
		hosts: [{ id: "dev", label: "Dev", sshTarget: "dev", enabled: true }],
		execFileFn: mockExec,
		nowFn: () => now,
		baseBackoffMs: 5_000,
	});

	// Concurrent pollHost calls must deduplicate
	const p1 = manager.pollHost("dev");
	const p2 = manager.pollHost("dev");
	releaseFirst();
	await Promise.all([p1, p2]);
	assert.equal(calls, 1);
	assert.equal(manager.getSnapshot("dev")?.state, "online");

	// Failure triggers auth-error + backoff + stale-while-revalidate
	now += 1000;
	await manager.pollHost("dev");
	assert.equal(manager.getSnapshot("dev")?.state, "auth-error");
	assert.equal(manager.getSnapshot("dev")?.sessions.length, 1);
	assert.equal(manager.getHostBackoffState("dev").failures, 1);

	// Backoff skips non-forced poll
	await manager.pollHost("dev", false);
	assert.equal(calls, 2);

	// Removing host prunes pollMeta
	manager.setHosts([]);
	assert.deepEqual(manager.getHostBackoffState("dev"), { failures: 0, nextAllowedAt: 0 });
	assert.equal(classifySshError(new Error("Connection refused")).state, "offline");
	manager.dispose();
});

test("buildRemoteThreadNodes namespaces sessionPath as remote:// and respects ASCII glyphs", () => {
	const snapshots: RemoteHostSnapshot[] = [
		{
			host: { id: "gpu", label: "GPU Box", sshTarget: "gpu", enabled: true },
			state: "online",
			latencyMs: 18,
			fetchedAt: 5000,
			sessions: [
				{
					id: "s1",
					hostId: "gpu",
					name: "train",
					cwd: "/ml",
					status: "working",
					paneId: "p1",
					sessionFile: "/home/u/.pi/s1.jsonl",
					updatedAt: 5000,
				},
				{ id: "s2", hostId: "gpu", name: "eval", cwd: "/ml", status: "idle", paneId: "p2", updatedAt: 4900 },
			],
		},
		{
			host: { id: "ci", label: "CI Runner", sshTarget: "ci", enabled: true },
			state: "offline",
			fetchedAt: 5000,
			sessions: [],
			error: "Connection refused",
		},
	];

	const nodes = buildRemoteThreadNodes(snapshots, { glyphs: ASCII_GLYPHS });
	assert.equal(nodes.length, 4);
	assert.equal(nodes[0]?.isRemoteHostGroup, true);
	assert.equal(nodes[0]?.sessionPath, "remote://gpu");
	assert.match(nodes[0]?.name ?? "", /GPU Box 18ms \(2\)/);
	assert.equal(nodes[1]?.sessionPath, "remote://gpu//home/u/.pi/s1.jsonl");
	assert.equal(nodes[1]?.prefix, "|- ");
	assert.equal(nodes[2]?.sessionPath, "remote://gpu/s2");
	assert.equal(nodes[2]?.prefix, "\\- ");
	assert.equal(nodes[3]?.status, "parked");

	const collapsed = buildRemoteThreadNodes(snapshots, {
		collapsedHosts: new Set(["gpu"]),
		glyphs: ASCII_GLYPHS,
	});
	assert.equal(collapsed.length, 2);
});

test("attach, spawn, and steer workflows omit BatchMode on interactive attach and use HerdrBridge request/sendTextToPane", async () => {
	const host: RemoteHostConfig = { id: "dev", label: "Dev", sshTarget: "alice@10.0.0.5", port: 2222 };
	const session: RemoteSessionInfo = {
		id: "s1",
		hostId: "dev",
		name: "api",
		cwd: "/srv/my app",
		status: "idle",
		paneId: "pane-7",
		sessionFile: "/home/alice/.pi/s1.jsonl",
		updatedAt: 1000,
	};

	const attachCmd = buildAttachCommand(host, session);
	assert.equal(attachCmd.cmd, "ssh");
	assert.ok(attachCmd.args.includes("-t"));
	assert.ok(!attachCmd.args.includes("BatchMode=yes"), "Interactive attach must not pass BatchMode=yes");
	assert.ok(attachCmd.args.includes("--"));
	assert.ok(attachCmd.args.includes("alice@10.0.0.5"));

	const fallbackAttach = await attachRemoteSession(host, session);
	assert.equal(fallbackAttach.mode, "command");
	assert.equal(fallbackAttach.ok, true);

	let sentCmd = "";
	const tabAttach = await attachRemoteSession(host, session, {
		isAvailable: () => true,
		request: async (method) => {
			assert.equal(method, "tab.create");
			return { ok: true, result: { tab: { tab_id: "tab-9" }, root_pane: { pane_id: "pane-9" } } };
		},
		sendTextToPane: async (paneId, text, submit) => {
			assert.equal(paneId, "pane-9");
			assert.equal(submit, true);
			sentCmd = text;
			return true;
		},
	});
	assert.equal(tabAttach.mode, "herdr-tab");
	assert.equal(tabAttach.tabId, "tab-9");
	assert.equal(tabAttach.paneId, "pane-9");
	assert.ok(sentCmd.startsWith("ssh "));

	const calls: Array<{ cmd: string; args: string[]; input?: string }> = [];
	const mockExec: ExecFileFn = async (cmd, args, options) => {
		calls.push({ cmd, args, input: options?.input });
		return { stdout: JSON.stringify({ ok: true, paneId: "pane-7", tabId: "tab-1", deliveredTo: "pane-7" }), stderr: "" };
	};

	const spawnRes = await spawnRemoteSession(
		host,
		{ cwd: "/srv/my app", label: "feat", prompt: "hello $(rm -rf /)" },
		mockExec,
	);
	assert.equal(spawnRes.ok, true);
	assert.ok(!calls[0]!.args.join(" ").includes("$(rm -rf /)"));
	assert.equal(JSON.parse(calls[0]!.input!).prompt, "hello $(rm -rf /)");

	const dangerousPrompt = "fix bug; $(touch /tmp/pwned) && `id`";
	const steerRes = await steerRemoteSession(host, session, dangerousPrompt, mockExec);
	assert.equal(steerRes.ok, true);
	assert.ok(!calls[1]!.args.join(" ").includes("pwned"));
	assert.equal(JSON.parse(calls[1]!.input!).message, dangerousPrompt);
});

test("RemoteHerdrModalController handles raw/Kitty keys, strips forced RGB bg, honors narrow 16x4 bounds, and handles clicks", () => {
	const events: string[] = [];
	const controller = new RemoteHerdrModalController({
		onAttach: (host, session) => {
			events.push(`attach:${host.id}:${session.id}`);
		},
		onSteer: (host, session, msg) => {
			events.push(`steer:${host.id}:${session.id}:${msg}`);
		},
		onRefresh: () => {
			events.push("refresh");
		},
		onToggleHost: (hostId) => {
			events.push(`toggle:${hostId}`);
		},
		onClose: () => {
			events.push("close");
		},
	});

	const snapshots: RemoteHostSnapshot[] = [
		{
			host: { id: "dev", label: "\x1b[48;2;255;0;0mDev\x1b[0m", sshTarget: "u@dev", enabled: true },
			state: "online",
			latencyMs: 12,
			fetchedAt: 1000,
			sessions: [
				{
					id: "s1",
					hostId: "dev",
					name: "\x1b[48;2;0;255;0mbackend\x1b[0m",
					cwd: "/app",
					status: "working",
					paneId: "p1",
					updatedAt: 1000,
				},
			],
		},
	];

	controller.openModal(snapshots);
	assert.equal(controller.open, true);

	// Unknown key is consumed while open
	assert.equal(controller.handleKey("z"), true);

	// Raw terminal Down arrow (\x1b[B) and Enter (\r)
	assert.equal(controller.handleKey("\x1b[B"), true);
	assert.equal(controller.selectedIndex, 1);
	assert.equal(controller.handleKey("\r"), true);
	assert.deepEqual(events, ["attach:dev:s1"]);

	// Raw Up arrow (\x1b[A) back to host row 0
	assert.equal(controller.handleKey("\x1b[A"), true);
	assert.equal(controller.selectedIndex, 0);

	// Click hit action on session row
	const { lines, hitRegions } = controller.render(80, 12, ASCII_GLYPHS);
	assert.equal(lines.length, 12);
	assert.equal(hitRegions.length, 2);
	assert.equal(controller.handleHitAction(hitRegions[1]!.action), true);
	assert.equal(controller.selectedIndex, 1);
	assert.deepEqual(events, ["attach:dev:s1", "attach:dev:s1"]);

	// Forced RGB background must be stripped from all rendered lines
	for (const line of lines) {
		assert.ok(!line.includes("48;2;"), `Forced RGB bg leaked in line: ${JSON.stringify(line)}`);
	}

	// Narrow 16x4 viewport strictly honors width and height upper bounds
	const narrow = controller.render(16, 4, ASCII_GLYPHS);
	assert.ok(narrow.lines.length <= 4, `Expected <= 4 lines, got ${narrow.lines.length}`);
	for (const line of narrow.lines) {
		assert.ok(visibleWidth(line) <= 16, `Line exceeded width 16: ${visibleWidth(line)}`);
	}

	// Ultra-narrow 3x2 viewport also strictly honors bounds
	const tiny = controller.render(3, 2, ASCII_GLYPHS);
	assert.ok(tiny.lines.length <= 2);
	for (const line of tiny.lines) {
		assert.ok(visibleWidth(line) <= 3);
	}

	// Steer composer with raw \x7f backspace and \r enter
	controller.handleKey("s");
	for (const ch of "hi!") controller.handleKey(ch);
	controller.handleKey("\x7f");
	controller.handleKey("\r");
	assert.deepEqual(events, ["attach:dev:s1", "attach:dev:s1", "steer:dev:s1:hi"]);

	// Raw Escape (\x1b) closes modal
	controller.handleKey("\x1b");
	assert.equal(controller.open, false);
	assert.ok(events.includes("close"));
});
