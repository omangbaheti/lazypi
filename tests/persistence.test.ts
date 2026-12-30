import assert from "node:assert/strict"; import { writeFileSync } from "node:fs"; import { join } from "node:path"; import test from "node:test"; import { DEFAULT_LAZYPI_CONFIG, loadLazyPiConfig, saveLazyPiConfig } from "../extensions/lazypi/persistence.ts"; import { withTempDir } from "./test-helpers.ts";

test("saveLazyPiConfig and loadLazyPiConfig round-trip cleanly, tolerate BOM, and recover from corrupt JSON", async () => {
	await withTempDir("lazypi-test-", (dir) => {
		const path = join(dir, "lazypi.json"); assert.deepEqual(loadLazyPiConfig(path), DEFAULT_LAZYPI_CONFIG);
		const saved = saveLazyPiConfig(
			{
				version: 1,
				autoOpen: true,
				zenMode: true,
				extensionsCollapsed: true,
				extensionsTab: "plugins",
				disabledSkills: ["unity-cli", "tdd-local"],
				disabledPlugins: ["npm:pi-open-tui"],
				collapsedSkillGroups: ["aws", "design"],
			},
			path,
		);
		assert.equal(saved, true); const reloaded = loadLazyPiConfig(path); assert.equal(reloaded.zenMode, true); assert.equal(reloaded.extensionsCollapsed, true); assert.equal(reloaded.extensionsTab, "plugins"); assert.deepEqual(reloaded.disabledSkills, ["unity-cli", "tdd-local"]);
		assert.deepEqual(reloaded.disabledPlugins, ["npm:pi-open-tui"]); assert.deepEqual(reloaded.collapsedSkillGroups, ["aws", "design"]); writeFileSync(path, "\uFEFF" + JSON.stringify({ zenMode: true }), "utf8"); assert.equal(loadLazyPiConfig(path).zenMode, true);
		writeFileSync(path, "{ not valid json", "utf8"); assert.deepEqual(loadLazyPiConfig(path), DEFAULT_LAZYPI_CONFIG);
	});
});
