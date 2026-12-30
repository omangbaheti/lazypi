import assert from "node:assert/strict"; import { mkdirSync, readFileSync, writeFileSync } from "node:fs"; import { join } from "node:path"; import test from "node:test"; import { CheckpointStore } from "../extensions/lazypi/checkpoints.ts";
import { ExtensionsManager } from "../extensions/lazypi/extensions-manager.ts"; import { FuzzyCommandEngine } from "../extensions/lazypi/fuzzy-commands.ts"; import { getMcpConfigPath, readMcpConfigServers, writeMcpServerPatch, writeMcpToolExposureBatch } from "../extensions/lazypi/mcp-store.ts";
import { DEFAULT_LAZYPI_CONFIG } from "../extensions/lazypi/persistence.ts"; import { LazyPiWorkspaceView } from "../extensions/lazypi/workspace-view.ts"; import { noopCallbacks, stripAnsi, withTempDir } from "./test-helpers.ts";

test("mcp-store reads global + project overrides, writes patches without clobbering credentials, and preserves CRLF", async () => {
	await withTempDir("lazypi-mcp-store-", (root) => {
		const agentDir = join(root, "agent"); const cwd = join(root, "project"); mkdirSync(agentDir, { recursive: true }); mkdirSync(cwd, { recursive: true }); const globalPath = getMcpConfigPath("global", { cwd, agentDir });
		writeFileSync(
			globalPath,
			JSON.stringify(
				{
					autoEnableCodemode: true,
					mcpServers: {
						doop: { url: "https://doop.example/mcp", headers: { Authorization: "Bearer ${DOOP_TOKEN}" }, enabled: false },
						github: {
							command: "npx",
							args: ["-y", "@modelcontextprotocol/server-github"],
							exposure: "deferred",
							toolExposure: { search_code: "direct", "delete_*": "hidden" },
						},
					},
				},
				null,
				2,
			),
		);
		const initial = readMcpConfigServers({ cwd, agentDir }); assert.equal(initial.length, 2); const doop = initial.find((s) => s.name === "doop")!; assert.equal(doop.enabled, false); assert.equal(doop.transport, "http");
		assert.equal(writeMcpServerPatch("doop", { enabled: true }, "global", { cwd, agentDir }), true); const rawGlobal = JSON.parse(readFileSync(globalPath, "utf8")); assert.equal(rawGlobal.autoEnableCodemode, true);
		assert.deepEqual(rawGlobal.mcpServers.doop.headers, { Authorization: "Bearer ${DOOP_TOKEN}" }); assert.equal(rawGlobal.mcpServers.doop.enabled, undefined); assert.equal(writeMcpServerPatch("github", { enabled: false }, "project", { cwd, agentDir }), true);
		const projPath = getMcpConfigPath("project", { cwd, agentDir }); assert.deepEqual(JSON.parse(readFileSync(projPath, "utf8")).mcpServers.github, { enabled: false });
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
		const merged = readMcpConfigServers({ cwd, agentDir }); assert.equal(merged.find((s) => s.name === "github")?.enabled, false); assert.equal(merged.find((s) => s.name === "doop")?.enabled, true); assert.deepEqual(merged.find((s) => s.name === "doop")?.toolExposure, { create_frame: "direct", delete_frame: "hidden" });

		const crlfDir = join(root, "crlf"); mkdirSync(join(crlfDir, ".pi"), { recursive: true }); const mcpPath = join(crlfDir, ".pi", "mcp.json"); writeFileSync(mcpPath, '{\r\n  "mcpServers": {\r\n    "demo": {\r\n      "command": "node",\r\n      "enabled": true\r\n    }\r\n  }\r\n}\r\n', "utf8");
		assert.equal(writeMcpServerPatch("demo", { enabled: false }, "project", { cwd: crlfDir }), true); assert.ok(readFileSync(mcpPath, "utf8").includes("\r\n"), "CRLF mcp.json must preserve CRLF line endings");
	});
});

test("Panel [3] MCP toggles MCP servers & individual tools via keyboard and mouse, updating mcp.json and live active tools", async () => {
	await withTempDir("lazypi-mcp-ui-", async (root) => {
		const agentDir = join(root, "agent"); const cwd = join(root, "project"); mkdirSync(agentDir, { recursive: true }); mkdirSync(cwd, { recursive: true }); process.env.PI_CODING_AGENT_DIR = agentDir;
		try {
			const globalPath = getMcpConfigPath("global", { cwd, agentDir }); writeFileSync(globalPath, JSON.stringify({ mcpServers: { doop: { url: "https://doop.example/mcp", exposure: "direct", description: "Collaborative design canvas" } } }, null, 2)); let activeTools = ["read", "bash", "mcp__doop__create_frame", "mcp__doop__delete_frame"];
			const mockPi = {
				getAllTools: () => [
					{ name: "read", description: "Read file", exposure: "direct", parameters: {} },
					{ name: "bash", description: "Run shell", exposure: "direct", parameters: {} },
					{ name: "mcp__doop__create_frame", description: "Create a canvas frame", exposure: "direct", parameters: {}, annotations: { readOnlyHint: false } },
					{ name: "mcp__doop__delete_frame", description: "Delete a canvas frame", exposure: "direct", parameters: {}, annotations: { destructiveHint: true } },
				],
				getActiveTools: () => [...activeTools],
				setActiveTools: (next: string[]) => {
					activeTools = [...next];
				},
				getCommands: () => [],
				getMcpServers: () => [],
			};
			const manager = new ExtensionsManager(mockPi as any, structuredClone(DEFAULT_LAZYPI_CONFIG), () => {}); await manager.refresh({ cwd } as any); assert.equal(manager.getMcpServers().length, 1); assert.equal(manager.getMcpServers()[0]!.tools.length, 2);
			const view = new LazyPiWorkspaceView({
				tui: { terminal: { columns: 132, rows: 34 }, requestRender: () => {} } as any,
				checkpoints: new CheckpointStore(),
				extensions: manager,
				fuzzy: new FuzzyCommandEngine({ getCommands: () => [], getModels: () => [], getCheckpoints: () => [] }),
				extensionsCollapsed: false,
				extensionsTab: "skills",
				callbacks: {
					...noopCallbacks(),
					onToggleExtCollapse() {},
					onExtensionsTabChange() {},
					onPinCheckpoint() {},
					onRefreshAll() {},
					onReloadSession() {},
					onAbortStreaming() {},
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
			} as any);
			try {
				view.focusPane("extensions"); view.handleInput("]"); assert.equal(view.getExtensionsTab(), "plugins"); view.handleInput("]"); assert.equal(view.getExtensionsTab(), "mcp"); const mcpScreen = stripAnsi(view.render(132).join("\n"));
				for (const frag of ["[3] Skills · Plugins · MCP", "doop", "create_frame", "delete_frame"]) {
					assert.ok(mcpScreen.includes(frag), `MCP panel should include ${frag}`);
				}
				view.handleInput("\r"); assert.equal(view.isExtInspectorFocused(), true); view.handleInput("j"); view.handleInput(" "); assert.equal(activeTools.includes("mcp__doop__delete_frame"), false, "delete_frame should be removed from live active tools");
				assert.equal(activeTools.includes("mcp__doop__create_frame"), true, "create_frame should stay active"); assert.equal(JSON.parse(readFileSync(globalPath, "utf8")).mcpServers.doop.toolExposure.delete_frame, "hidden"); view.handleInput("\x1b"); assert.equal(view.isExtInspectorFocused(), false);
				view.handleInput(" "); assert.equal(activeTools.includes("mcp__doop__create_frame"), false, "disabling server should deactivate its tools"); assert.equal(JSON.parse(readFileSync(globalPath, "utf8")).mcpServers.doop.enabled, false); view.handleInput(" ");
				assert.equal(activeTools.includes("mcp__doop__create_frame"), true, "re-enabling server restores enabled direct tools"); assert.equal(activeTools.includes("mcp__doop__delete_frame"), false, "hidden tool stays hidden"); const lines = view.render(132).map(stripAnsi);
				const delRow = lines.findIndex((l) => l.includes("delete_frame")); const delX = lines[delRow]!.indexOf("delete_frame"); view.handleMouse({ type: "click", button: "left", x: delX, y: delRow, screenX: delX, screenY: delRow, width: 132, height: 34, shift: false, alt: false, ctrl: false });
				assert.equal(activeTools.includes("mcp__doop__delete_frame"), true, "clicking tool row in [4] should toggle it back on");
			} finally {
				view.dispose();
			}
		} finally {
			delete process.env.PI_CODING_AGENT_DIR;
		}
	});
});
