import assert from "node:assert/strict"; import { mkdirSync, readFileSync, writeFileSync } from "node:fs"; import { join } from "node:path"; import test from "node:test"; import { assignGroupColors, resolveSkillGroups } from "../extensions/lazypi/skill-groups.ts";
import {
	cycleSkillState,
	getSupiConfigPath,
	readSupiSkillStates,
	resolveEffectiveSkillState,
	writeSupiSkillState,
	writeSupiSkillStatesBatch,
} from "../extensions/lazypi/supi-skills-store.ts";
import { withTempDir } from "./test-helpers.ts";

test("SuPi v2 skill states cycle cleanly and persist independently for global and project scopes", async () => {
	await withTempDir("lazypi-supi-", (root) => {
		const agentDir = join(root, "agent"); const cwd = join(root, "my-project"); mkdirSync(agentDir, { recursive: true }); mkdirSync(cwd, { recursive: true }); const globalPath = getSupiConfigPath("global", { cwd, agentDir }); mkdirSync(join(agentDir, "supi"), { recursive: true });
		writeFileSync(globalPath, JSON.stringify({ lsp: { enabled: true } }, null, 2)); assert.equal(cycleSkillState("enabled"), "model-disabled"); assert.equal(cycleSkillState("model-disabled"), "disabled"); assert.equal(cycleSkillState("disabled"), "enabled");
		assert.equal(writeSupiSkillState("ask-matt", "model-disabled", "global", { cwd, agentDir }), true); assert.equal(writeSupiSkillState("ask-matt", "enabled", "project", { cwd, agentDir }), true); assert.equal(writeSupiSkillState("noisy-skill", "disabled", "project", { cwd, agentDir }), true);
		const rawGlobal = JSON.parse(readFileSync(globalPath, "utf8")); assert.deepEqual(rawGlobal.lsp, { enabled: true }); assert.equal(rawGlobal.skills.$schemaVersion, 2); assert.equal(rawGlobal.skills["ask-matt"].modelInvocation, "disabled");
		const globalStates = readSupiSkillStates("global", { cwd, agentDir }); const projectStates = readSupiSkillStates("project", { cwd, agentDir }); assert.equal(globalStates.get("ask-matt"), "model-disabled"); assert.equal(projectStates.get("ask-matt"), "enabled");
		assert.equal(projectStates.get("noisy-skill"), "disabled"); const inProject = resolveEffectiveSkillState({ name: "ask-matt", sourceDefaultDisabled: true, targetScope: "project", globalStates, projectStates }); assert.equal(inProject.state, "enabled");
		assert.equal(inProject.stateSource, "project"); assert.equal(inProject.globalState, "model-disabled"); const inGlobal = resolveEffectiveSkillState({ name: "ask-matt", sourceDefaultDisabled: true, targetScope: "global", globalStates, projectStates }); assert.equal(inGlobal.state, "model-disabled");
		assert.equal(inGlobal.stateSource, "global"); writeSupiSkillState("ask-matt", undefined, "project", { cwd, agentDir }); const reloadedProj = readSupiSkillStates("project", { cwd, agentDir });
		const inherited = resolveEffectiveSkillState({ name: "ask-matt", sourceDefaultDisabled: false, targetScope: "project", globalStates, projectStates: reloadedProj }); assert.equal(inherited.state, "model-disabled"); assert.equal(inherited.stateSource, "global");
	});
});

test("writeSupiSkillStatesBatch persists multiple skills atomically while preserving other sections and BOM", async () => {
	await withTempDir("lazypi-batch-", (root) => {
		const agentDir = join(root, "agent"); const cwd = join(root, "repo"); mkdirSync(join(cwd, ".pi", "supi"), { recursive: true }); const projPath = getSupiConfigPath("project", { cwd, agentDir }); writeFileSync(projPath, JSON.stringify({ customSection: { keep: 42 } }, null, 2));
		const ok = writeSupiSkillStatesBatch(
			[
				["skill-a", "enabled"],
				["skill-b", "model-disabled"],
				["skill-c", "disabled"],
			],
			"project",
			{ cwd, agentDir },
		);
		assert.equal(ok, true); const raw = JSON.parse(readFileSync(projPath, "utf8")); assert.deepEqual(raw.customSection, { keep: 42 }); const loaded = readSupiSkillStates("project", { cwd, agentDir }); assert.equal(loaded.get("skill-a"), "enabled");
		assert.equal(loaded.get("skill-b"), "model-disabled"); assert.equal(loaded.get("skill-c"), "disabled"); writeFileSync(projPath, "\uFEFF" + JSON.stringify(raw, null, 2), "utf8"); assert.equal(readSupiSkillStates("project", { cwd, agentDir }).get("skill-a"), "enabled");
		assert.equal(writeSupiSkillStatesBatch([["skill-b", "disabled"]], "project", { cwd, agentDir }), true); assert.deepEqual((JSON.parse(readFileSync(projPath, "utf8")) as Record<string, unknown>).customSection, { keep: 42 });
	});
});

test("resolveSkillGroups discovers extensible groups from frontmatter, lockfile, packages, and routers with distinct colors", async () => {
	await withTempDir("lazypi-groups-", (root) => {
		const homeDir = join(root, "home"); const cwd = join(root, "project"); mkdirSync(join(homeDir, ".agents", "skills", "custom-fm"), { recursive: true }); mkdirSync(join(homeDir, ".agents", "skills", "ask-acme"), { recursive: true });
		mkdirSync(join(homeDir, ".agents", "skills", "acme-lint"), { recursive: true }); mkdirSync(cwd, { recursive: true }); writeFileSync(join(homeDir, ".agents", ".skill-lock.json"), JSON.stringify({ skills: { "brand-new-pack-skill": { source: "org/brand-new-pack" } } }));
		writeFileSync(join(homeDir, ".agents", "skills", "custom-fm", "SKILL.md"), "---\nname: custom-fm\ngroup: my-team\n---\n# Custom");
		writeFileSync(join(homeDir, ".agents", "skills", "ask-acme", "SKILL.md"), "---\nname: ask-acme\ndescription: A router over the skills in this repo.\n---\nUse `/acme-lint` for linting.");
		writeFileSync(join(homeDir, ".agents", "skills", "acme-lint", "SKILL.md"), "---\nname: acme-lint\n---\n# Lint");
		const resolved = resolveSkillGroups(
			[
				{ name: "custom-fm", scope: "global", source: "auto", filePath: join(homeDir, ".agents", "skills", "custom-fm", "SKILL.md") },
				{ name: "brand-new-pack-skill", scope: "global", source: "auto", filePath: "" },
				{ name: "pkg-skill", scope: "package", source: "npm:pi-herdr-agents", filePath: "" },
				{ name: "ask-acme", scope: "global", source: "auto", filePath: join(homeDir, ".agents", "skills", "ask-acme", "SKILL.md") },
				{ name: "acme-lint", scope: "global", source: "auto", filePath: join(homeDir, ".agents", "skills", "acme-lint", "SKILL.md") },
			] as any,
			{ cwd, homeDir },
		);
		assert.equal(resolved.get("custom-fm")?.group, "my-team"); assert.equal(resolved.get("brand-new-pack-skill")?.group, "brand-new-pack"); assert.equal(resolved.get("pkg-skill")?.group, "pi-herdr-agents"); assert.equal(resolved.get("ask-acme")?.group, "acme");
		assert.equal(resolved.get("acme-lint")?.group, "acme"); const distinctGroups = new Set([...resolved.values()].map((v) => v.group)); assert.equal(new Set(assignGroupColors(distinctGroups).values()).size, distinctGroups.size);
	});
});

test("resolveSkillGroups reads ~/skills-lock.json and project skills-lock.json with owner/repo for generic repo names", async () => {
	await withTempDir("lazypi-v2-lock-", (root) => {
		const homeDir = join(root, "home"); const cwd = join(root, "project");
		mkdirSync(homeDir, { recursive: true }); mkdirSync(cwd, { recursive: true });
		writeFileSync(join(homeDir, "skills-lock.json"), JSON.stringify({
			version: 2,
			skills: {
				"design-taste-frontend": { source: "Leonxlnx/taste-skill", sourceType: "github" },
				"code-review": { source: "mattpocock/skills", sourceType: "github" },
			},
		}));
		writeFileSync(join(cwd, "skills-lock.json"), JSON.stringify({
			version: 2,
			skills: {
				"vercel-optimize": { source: "vercel-labs/agent-skills", sourceType: "github" },
			},
		}));
		const resolved = resolveSkillGroups(
			[
				{ name: "design-taste-frontend", scope: "global", source: "auto", filePath: "" },
				{ name: "code-review", scope: "global", source: "auto", filePath: "" },
				{ name: "vercel-optimize", scope: "project", source: "auto", filePath: "" },
			] as any,
			{ cwd, homeDir },
		);
		assert.equal(resolved.get("design-taste-frontend")?.group, "taste-skill");
		assert.equal(resolved.get("code-review")?.group, "mattpocock/skills");
		assert.equal(resolved.get("vercel-optimize")?.group, "vercel-labs/agent-skills");
	});
});
