import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { CheckpointStore } from "../extensions/lazypi/checkpoints.ts";
import { ExtensionsManager } from "../extensions/lazypi/extensions-manager.ts";
import { FuzzyCommandEngine } from "../extensions/lazypi/fuzzy-commands.ts";
import {
	getMcpConfigPath,
	readMcpConfigServers,
	writeMcpServerPatch,
	writeMcpToolExposureBatch,
} from "../extensions/lazypi/mcp-store.ts";
import { DEFAULT_LAZYPI_CONFIG } from "../extensions/lazypi/persistence.ts";
import { LazyPiWorkspaceView } from "../extensions/lazypi/workspace-view.ts";

function stripAnsi(str: string): string {
	return str.replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, "").replace(/\x1b_pi:[^\x07]*\x07/g, "");
}

test("mcp-store reads global + project overrides and writes patches without clobbering credentials", () => {
	const root = mkdtempSync(join(tmpdir(), "lazypi-mcp-store-"));
	const agentDir = join(root, "agent");
	const cwd = join(root, "project");
	mkdirSync(agentDir, { recursive: true });
	mkdirSync(cwd, { recursive: true });

	try {
		const globalPath = getMcpConfigPath("global", { cwd, agentDir });
		writeFileSync(
			globalPath,
			JSON.stringify(
				{
					autoEnableCodemode: true,
					mcpServers: {
						doop: {
							url: "https://doop.example/mcp",
							headers: { Authorization: "Bearer ${DOOP_TOKEN}" },
							enabled: false,
						},
						github: {
							command: "npx",
							args: ["-y", "@modelcontextprotocol/server-github"],
							exposure: "deferred",
							toolExposure: {
								search_code: "direct",
								"delete_*": "hidden",
							},
						},
					},
				},
				null,
				2,
			),
		);

		const initial = readMcpConfigServers({ cwd, agentDir });
		assert.equal(initial.length, 2);
		const doop = initial.find((s) => s.name === "doop")!;
		assert.equal(doop.enabled, false);
		assert.equal(doop.transport, "http");

		// Enable doop in global scope -> preserves headers & unrelated autoEnableCodemode
		assert.equal(writeMcpServerPatch("doop", { enabled: true }, "global", { cwd, agentDir }), true);
		const rawGlobal = JSON.parse(readFileSync(globalPath, "utf8"));
		assert.equal(rawGlobal.autoEnableCodemode, true);
		assert.deepEqual(rawGlobal.mcpServers.doop.headers, {
			Authorization: "Bearer ${DOOP_TOKEN}",
		});
		assert.equal(rawGlobal.mcpServers.doop.enabled, undefined);

		// Disable github in project scope -> writes clean override-only entry to .pi/mcp.json
		assert.equal(
			writeMcpServerPatch("github", { enabled: false }, "project", { cwd, agentDir }),
			true,
		);
		const projPath = getMcpConfigPath("project", { cwd, agentDir });
		const rawProj = JSON.parse(readFileSync(projPath, "utf8"));
		assert.deepEqual(rawProj.mcpServers.github, { enabled: false });

		// Tool exposure batch write on doop in global mcp.json
		assert.equal(
			writeMcpToolExposureBatch(
				"doop",
				[
					["create_frame", "direct"],
					["delete_frame", "hidden"],
				],
				"global",
				{ cwd, agentDir },
			),
			true,
		);

		const merged = readMcpConfigServers({ cwd, agentDir });
		assert.equal(merged.find((s) => s.name === "github")?.enabled, false);
		assert.equal(merged.find((s) => s.name === "doop")?.enabled, true);
		assert.deepEqual(merged.find((s) => s.name === "doop")?.toolExposure, {
			create_frame: "direct",
			delete_frame: "hidden",
		});
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("Panel [3] MCP toggles MCP servers & individual tools via keyboard and mouse, updating mcp.json and live active tools", async () => {
	const root = mkdtempSync(join(tmpdir(), "lazypi-mcp-ui-"));
	const agentDir = join(root, "agent");
	const cwd = join(root, "project");
	mkdirSync(agentDir, { recursive: true });
	mkdirSync(cwd, { recursive: true });

	const prevAgentDir = process.env.PI_CODING_AGENT_DIR;
	process.env.PI_CODING_AGENT_DIR = agentDir;

	try {
		const globalPath = getMcpConfigPath("global", { cwd, agentDir });
		writeFileSync(
			globalPath,
			JSON.stringify(
				{
					mcpServers: {
						doop: {
							url: "https://doop.example/mcp",
							exposure: "direct",
							description: "Collaborative design canvas",
						},
					},
				},
				null,
				2,
			),
		);

		let activeTools = ["read", "bash", "mcp__doop__create_frame", "mcp__doop__delete_frame"];
		const mockPi = {
			getAllTools: () => [
				{ name: "read", description: "Read file", exposure: "direct", parameters: {} },
				{ name: "bash", description: "Run shell", exposure: "direct", parameters: {} },
				{
					name: "mcp__doop__create_frame",
					description: "Create a canvas frame",
					exposure: "direct",
					parameters: {},
					annotations: { readOnlyHint: false },
				},
				{
					name: "mcp__doop__delete_frame",
					description: "Delete a canvas frame",
					exposure: "direct",
					parameters: {},
					annotations: { destructiveHint: true },
				},
			],
			getActiveTools: () => [...activeTools],
			setActiveTools: (next: string[]) => {
				activeTools = [...next];
			},
			getCommands: () => [],
			getMcpServers: () => [],
		};

		const manager = new ExtensionsManager(mockPi as any, structuredClone(DEFAULT_LAZYPI_CONFIG), () => {});
		await manager.refresh({ cwd } as any);

		assert.equal(manager.getMcpServers().length, 1);
		assert.equal(manager.getMcpServers()[0]!.tools.length, 2);

		const store = new CheckpointStore();
		const fuzzy = new FuzzyCommandEngine({
			getCommands: () => [],
			getModels: () => [],
			getCheckpoints: () => [],
		});

		const view = new LazyPiWorkspaceView({
			tui: { terminal: { columns: 132, rows: 34 }, requestRender: () => {} } as any,
			checkpoints: store,
			extensions: manager,
			fuzzy,
			extensionsCollapsed: false,
			extensionsTab: "skills",
			callbacks: {
				onSubmitPrompt: () => {},
				onToggleZen: () => {},
				onToggleExtCollapse: () => {},
				onExtensionsTabChange: () => {},
				onPinCheckpoint: () => {},
				onRefreshAll: () => {},
				onReloadSession: () => {},
				onAbortStreaming: () => {},
				getSessionMeta: () => ({
					cwd,
					cwdLabel: "~/project",
					modelLabel: "gemini-4-neon",
					thinkingLevel: "high",
					contextLabel: "ctx 10%",
					costLabel: "$0.00",
					streaming: false,
					git: { branch: "main", dirty: false, added: 0, removed: 0, modifiedFiles: 0, diffs: [] },
				}),
			},
		});

		try {
			// Focus [3] and switch Skills -> Plugins -> MCP with ']' twice
			view.focusPane("extensions");
			view.handleInput("]");
			assert.equal(view.getExtensionsTab(), "plugins");
			view.handleInput("]");
			assert.equal(view.getExtensionsTab(), "mcp");

			const mcpScreen = stripAnsi(view.render(132).join("\n"));
			assert.ok(mcpScreen.includes("[3] Skills - Plugins - MCP"), "Panel 3 should show MCP tab");
			assert.ok(mcpScreen.includes("doop"), "MCP server list should show doop");
			assert.ok(mcpScreen.includes("create_frame"), "MCP inspector should list doop's tools");
			assert.ok(mcpScreen.includes("delete_frame"), "MCP inspector should list delete_frame");

			// Enter focuses [4] MCP tools list; j selects delete_frame; Space disables delete_frame
			view.handleInput("\r");
			assert.equal(view.isExtInspectorFocused(), true);
			view.handleInput("j"); // move to delete_frame
			view.handleInput(" "); // toggle delete_frame off

			assert.equal(activeTools.includes("mcp__doop__delete_frame"), false, "delete_frame should be removed from live active tools");
			assert.equal(activeTools.includes("mcp__doop__create_frame"), true, "create_frame should stay active");

			const afterToolToggle = JSON.parse(readFileSync(globalPath, "utf8"));
			assert.equal(afterToolToggle.mcpServers.doop.toolExposure.delete_frame, "hidden");

			// Esc returns focus to [3] MCP servers list; Space disables whole doop server
			view.handleInput("\x1b");
			assert.equal(view.isExtInspectorFocused(), false);
			view.handleInput(" "); // toggle doop off

			assert.equal(activeTools.includes("mcp__doop__create_frame"), false, "disabling server should deactivate its tools");
			const afterServerToggle = JSON.parse(readFileSync(globalPath, "utf8"));
			assert.equal(afterServerToggle.mcpServers.doop.enabled, false);

			// Space again re-enables doop server -> restores create_frame while keeping delete_frame hidden!
			view.handleInput(" ");
			assert.equal(activeTools.includes("mcp__doop__create_frame"), true, "re-enabling server restores enabled direct tools");
			assert.equal(activeTools.includes("mcp__doop__delete_frame"), false, "hidden tool stays hidden");

			// Click directly on delete_frame row in [4] to re-enable it via mouse!
			const lines = view.render(132).map(stripAnsi);
			const delRow = lines.findIndex((l) => l.includes("delete_frame"));
			const delX = lines[delRow]!.indexOf("delete_frame");
			view.handleMouse({
				type: "click",
				button: "left",
				x: delX,
				y: delRow,
				screenX: delX,
				screenY: delRow,
				width: 132,
				height: 34,
				shift: false,
				alt: false,
				ctrl: false,
			});
			assert.equal(activeTools.includes("mcp__doop__delete_frame"), true, "clicking tool row in [4] should toggle it back on");
		} finally {
			view.dispose();
		}
	} finally {
		if (prevAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = prevAgentDir;
		rmSync(root, { recursive: true, force: true });
	}
});
