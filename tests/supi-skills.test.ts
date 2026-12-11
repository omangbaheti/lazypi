import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { assignGroupColors, resolveSkillGroups } from "../extensions/lazypi/skill-groups.ts";
import {
	cycleSkillState,
	getSupiConfigPath,
	readSupiSkillStates,
	resolveEffectiveSkillState,
	writeSupiSkillState,
} from "../extensions/lazypi/supi-skills-store.ts";

test("SuPi v2 skill states cycle cleanly and persist independently for global and project scopes", () => {
	const root = mkdtempSync(join(tmpdir(), "lazypi-supi-"));
	const agentDir = join(root, "agent");
	const cwd = join(root, "my-project");
	mkdirSync(agentDir, { recursive: true });
	mkdirSync(cwd, { recursive: true });

	try {
		// Pre-seed another SuPi config section to ensure we never clobber it
		const globalPath = getSupiConfigPath("global", { cwd, agentDir });
		mkdirSync(join(agentDir, "supi"), { recursive: true });
		writeFileSync(globalPath, JSON.stringify({ lsp: { enabled: true } }, null, 2));

		// Verify 3-state cycle: enabled -> model-disabled -> disabled -> enabled
		assert.equal(cycleSkillState("enabled"), "model-disabled");
		assert.equal(cycleSkillState("model-disabled"), "disabled");
		assert.equal(cycleSkillState("disabled"), "enabled");

		// Write global override = model-disabled, project override = enabled
		assert.equal(writeSupiSkillState("ask-matt", "model-disabled", "global", { cwd, agentDir }), true);
		assert.equal(writeSupiSkillState("ask-matt", "enabled", "project", { cwd, agentDir }), true);
		assert.equal(writeSupiSkillState("noisy-skill", "disabled", "project", { cwd, agentDir }), true);

		// Existing unrelated global section preserved
		const rawGlobal = JSON.parse(readFileSync(globalPath, "utf8"));
		assert.deepEqual(rawGlobal.lsp, { enabled: true });
		assert.equal(rawGlobal.skills.$schemaVersion, 2);
		assert.equal(rawGlobal.skills["ask-matt"].modelInvocation, "disabled");

		// Reload both scopes from disk
		const globalStates = readSupiSkillStates("global", { cwd, agentDir });
		const projectStates = readSupiSkillStates("project", { cwd, agentDir });
		assert.equal(globalStates.get("ask-matt"), "model-disabled");
		assert.equal(projectStates.get("ask-matt"), "enabled");
		assert.equal(projectStates.get("noisy-skill"), "disabled");

		// Resolution: project overrides global; global overrides default
		const inProject = resolveEffectiveSkillState({
			name: "ask-matt",
			sourceDefaultDisabled: true,
			targetScope: "project",
			globalStates,
			projectStates,
		});
		assert.equal(inProject.state, "enabled");
		assert.equal(inProject.stateSource, "project");
		assert.equal(inProject.globalState, "model-disabled");

		const inGlobal = resolveEffectiveSkillState({
			name: "ask-matt",
			sourceDefaultDisabled: true,
			targetScope: "global",
			globalStates,
			projectStates,
		});
		assert.equal(inGlobal.state, "model-disabled");
		assert.equal(inGlobal.stateSource, "global");

		// Unset project override -> inherits global state cleanly
		writeSupiSkillState("ask-matt", undefined, "project", { cwd, agentDir });
		const reloadedProj = readSupiSkillStates("project", { cwd, agentDir });
		const inherited = resolveEffectiveSkillState({
			name: "ask-matt",
			sourceDefaultDisabled: false,
			targetScope: "project",
			globalStates,
			projectStates: reloadedProj,
		});
		assert.equal(inherited.state, "model-disabled");
		assert.equal(inherited.stateSource, "global");
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("resolveSkillGroups discovers extensible groups from frontmatter, lockfile, packages, and routers with distinct colors", () => {
	const root = mkdtempSync(join(tmpdir(), "lazypi-groups-"));
	const homeDir = join(root, "home");
	const cwd = join(root, "project");
	mkdirSync(join(homeDir, ".agents", "skills", "custom-fm"), { recursive: true });
	mkdirSync(join(homeDir, ".agents", "skills", "ask-acme"), { recursive: true });
	mkdirSync(join(homeDir, ".agents", "skills", "acme-lint"), { recursive: true });
	mkdirSync(join(cwd), { recursive: true });

	try {
		writeFileSync(
			join(homeDir, ".agents", ".skill-lock.json"),
			JSON.stringify({
				skills: {
					"brand-new-pack-skill": { source: "org/brand-new-pack" },
				},
			}),
		);
		writeFileSync(
			join(homeDir, ".agents", "skills", "custom-fm", "SKILL.md"),
			"---\nname: custom-fm\ngroup: my-team\n---\n# Custom",
		);
		writeFileSync(
			join(homeDir, ".agents", "skills", "ask-acme", "SKILL.md"),
			"---\nname: ask-acme\ndescription: A router over the skills in this repo.\n---\nUse `/acme-lint` for linting.",
		);
		writeFileSync(
			join(homeDir, ".agents", "skills", "acme-lint", "SKILL.md"),
			"---\nname: acme-lint\n---\n# Lint",
		);

		const resolved = resolveSkillGroups(
			[
				{
					name: "custom-fm",
					scope: "global",
					source: "auto",
					filePath: join(homeDir, ".agents", "skills", "custom-fm", "SKILL.md"),
				},
				{
					name: "brand-new-pack-skill",
					scope: "global",
					source: "auto",
					filePath: "",
				},
				{
					name: "pkg-skill",
					scope: "package",
					source: "npm:pi-herdr-agents",
					filePath: "",
				},
				{
					name: "ask-acme",
					scope: "global",
					source: "auto",
					filePath: join(homeDir, ".agents", "skills", "ask-acme", "SKILL.md"),
				},
				{
					name: "acme-lint",
					scope: "global",
					source: "auto",
					filePath: join(homeDir, ".agents", "skills", "acme-lint", "SKILL.md"),
				},
			],
			{ cwd, homeDir },
		);

		assert.equal(resolved.get("custom-fm")?.group, "my-team");
		assert.equal(resolved.get("brand-new-pack-skill")?.group, "brand-new-pack");
		assert.equal(resolved.get("pkg-skill")?.group, "pi-herdr-agents");
		assert.equal(resolved.get("ask-acme")?.group, "acme");
		assert.equal(resolved.get("acme-lint")?.group, "acme");

		// Every distinct group receives a distinct ANSI foreground color
		const distinctGroups = new Set([...resolved.values()].map((v) => v.group));
		const colors = assignGroupColors(distinctGroups);
		const distinctColors = new Set(colors.values());
		assert.equal(distinctColors.size, distinctGroups.size);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});
