import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { CheckpointStore } from "../extensions/lazypi/checkpoints.ts";

import { FuzzyCommandEngine } from "../extensions/lazypi/fuzzy-commands.ts";
import {
	classifySkillInput,
	extractTrailingJson,
	parseSkillsFindOutput,
	parseSkillsRepoListOutput,
	readSkillsLockfile,
	stripAnsiCodes,
	type SkillsCliClient,
} from "../extensions/lazypi/skills-cli.ts";
import { SkillsModalController } from "../extensions/lazypi/skills-modal.ts";
import { LazyPiWorkspaceView } from "../extensions/lazypi/workspace-view.ts";
import { makeSkill } from "./test-helpers.ts";

function flushAsync(): Promise<void> {
	return new Promise((r) => setTimeout(r, 10));
}

function makeFakeClient(overrides?: Partial<SkillsCliClient>): {
	client: SkillsCliClient;
	calls: {
		find: string[];
		listRepo: string[];
		add: Array<{ source: string; skills?: string[]; scope: string }>;
		remove: Array<{ names: string[]; scope: string }>;
		check: string[];
		update: Array<{ names?: string[]; scope: string }>;
		restore: string[];
	};
} {
	const calls = {
		find: [] as string[],
		listRepo: [] as string[],
		add: [] as Array<{ source: string; skills?: string[]; scope: string }>,
		remove: [] as Array<{ names: string[]; scope: string }>,
		check: [] as string[],
		update: [] as Array<{ names?: string[]; scope: string }>,
		restore: [] as string[],
	};
	const client: SkillsCliClient = {
		readLockfile(scope, projectCwd) {
			return {
				scope,
				scopeDir: scope === "user" ? "/home/test" : projectCwd,
				lockfilePath: scope === "user" ? "/home/test/skills-lock.json" : join(projectCwd, "skills-lock.json"),
				exists: true,
				entries: [
					{
						name: "impeccable",
						source: "pbakaus/impeccable",
						sourceType: "github",
						commit: "98b3a9d307d5e247",
						installed: true,
					},
					{
						name: "missing-skill",
						source: "owner/repo",
						sourceType: "github",
						commit: "1234567890abcdef",
						installed: false,
					},
				],
				unlockedLocal: ["custom-local"],
			};
		},
		async findSkills(query) {
			calls.find.push(query);
			return [
				{
					spec: "pbakaus/impeccable@impeccable",
					source: "pbakaus/impeccable",
					skillName: "impeccable",
					installs: "521.3K",
					url: "https://skills.sh/pbakaus/impeccable/impeccable",
				},
				{
					spec: "other/mirror-skills@impeccable",
					source: "other/mirror-skills",
					skillName: "impeccable",
					installs: "1.2K",
					url: "https://skills.sh/other/mirror-skills/impeccable",
				},
				{
					spec: "vercel-labs/agent-skills@vercel-react-best-practices",
					source: "vercel-labs/agent-skills",
					skillName: "vercel-react-best-practices",
					installs: "88.2K",
					url: "https://skills.sh/vercel-labs/agent-skills/vercel-react-best-practices",
				},
			];
		},
		async listRepoSkills(source) {
			calls.listRepo.push(source);
			return [
				{ name: "deploy-to-vercel", description: "Deploy apps to Vercel." },
				{ name: "web-design-guidelines", description: "Audit UI against web guidelines." },
			];
		},
		async addSkills(opts) {
			calls.add.push({ source: opts.source, skills: opts.skills, scope: opts.scope });
			return {
				ok: true,
				skills: opts.skills ?? [],
				summary: `Installed ${(opts.skills ?? []).join(", ")} (${opts.scope})`,
			};
		},
		async removeSkills(opts) {
			calls.remove.push({ names: opts.names, scope: opts.scope });
			return {
				ok: true,
				skills: opts.names,
				summary: `Removed ${opts.names.join(", ")}`,
			};
		},
		async checkSkills(scope) {
			calls.check.push(scope);
			return [
				{ name: "impeccable", scope, source: "pbakaus/impeccable", status: "update_available" },
			];
		},
		async updateSkills(opts) {
			calls.update.push({ names: opts.names, scope: opts.scope });
			return {
				ok: true,
				skills: opts.names && opts.names.length > 0 ? opts.names : ["impeccable"],
				summary: "Updated 1 skill",
			};
		},
		async restoreLockedSkills(scope) {
			calls.restore.push(scope);
			return {
				ok: true,
				skills: ["missing-skill"],
				summary: "Restored skills from lockfile",
			};
		},
		...overrides,
	};
	return { client, calls };
}

test("classifySkillInput routes keywords, GitHub specs, git URLs, and skills.sh URLs", () => {
	assert.deepEqual(classifySkillInput("   "), { kind: "empty" });
	assert.deepEqual(classifySkillInput("react performance"), { kind: "search", query: "react performance" });
	assert.deepEqual(classifySkillInput("vercel-labs/agent-skills"), {
		kind: "repo",
		source: "vercel-labs/agent-skills",
		explicitSkill: undefined,
	});
	assert.deepEqual(classifySkillInput("pbakaus/impeccable@impeccable"), {
		kind: "repo",
		source: "pbakaus/impeccable",
		explicitSkill: "impeccable",
	});
	assert.deepEqual(classifySkillInput("https://skills.sh/pbakaus/impeccable/impeccable"), {
		kind: "repo",
		source: "pbakaus/impeccable",
		explicitSkill: "impeccable",
	});
	assert.deepEqual(classifySkillInput("https://github.com/pbakaus/impeccable.git"), {
		kind: "repo",
		source: "https://github.com/pbakaus/impeccable.git",
	});
});

test("extractTrailingJson extracts JSON payload after ANSI status noise", () => {
	const noisy = `\x1b[32m●\x1b[0m pi Agent detected\nChecking 1 skill(s)…\n[\n  {\n    "name": "impeccable",\n    "status": "up_to_date"\n  }\n]\n`;
	const parsed = extractTrailingJson<Array<{ name: string; status: string }>>(noisy);
	assert.deepEqual(parsed, [{ name: "impeccable", status: "up_to_date" }]);
});

test("parseSkillsFindOutput parses skills.sh search output", () => {
	const sample = `Install with npx skills add <source>

pbakaus/impeccable@impeccable 521.3K installs
└ https://skills.sh/pbakaus/impeccable/impeccable

pbakaus/impeccable@teach-impeccable 50K installs
└ https://skills.sh/pbakaus/impeccable/teach-impeccable
`;
	const rows = parseSkillsFindOutput(sample);
	assert.equal(rows.length, 2);
	assert.deepEqual(rows[0], {
		spec: "pbakaus/impeccable@impeccable",
		source: "pbakaus/impeccable",
		skillName: "impeccable",
		installs: "521.3K",
		url: "https://skills.sh/pbakaus/impeccable/impeccable",
	});
});

test("parseSkillsRepoListOutput parses clack-formatted --list output", () => {
	const sample = `│
◇  Available Skills
│
│    deploy-to-vercel
│
│      Deploy applications and websites to Vercel.
│      Supports preview deployments.
│
│    web-design-guidelines
│
│      Review UI code for compliance.
│
└  Use --skill <name> to install specific skills
`;
	const rows = parseSkillsRepoListOutput(sample);
	assert.deepEqual(rows, [
		{ name: "deploy-to-vercel", description: "Deploy applications and websites to Vercel. Supports preview deployments." },
		{ name: "web-design-guidelines", description: "Review UI code for compliance." },
	]);
});

test("readSkillsLockfile detects installed, missing, and unlocked local skills", () => {
	const dir = mkdtempSync(join(tmpdir(), "lazypi-skills-lock-"));
	try {
		mkdirSync(join(dir, ".agents", "skills", "impeccable"), { recursive: true });
		writeFileSync(join(dir, ".agents", "skills", "impeccable", "SKILL.md"), "---\nname: impeccable\n---\n", "utf8");
		mkdirSync(join(dir, ".agents", "skills", "local-only"), { recursive: true });
		writeFileSync(join(dir, ".agents", "skills", "local-only", "SKILL.md"), "---\nname: local-only\n---\n", "utf8");
		writeFileSync(
			join(dir, "skills-lock.json"),
			JSON.stringify({
				version: 2,
				skills: {
					impeccable: { source: "pbakaus/impeccable", sourceType: "github", commit: "abcdef1234", skillPath: ".agents/skills/impeccable/SKILL.md" },
					"not-on-disk": { source: "org/repo", sourceType: "github", commit: "9999999999" },
				},
			}),
			"utf8",
		);
		const snap = readSkillsLockfile("project", dir);
		assert.equal(snap.exists, true);
		assert.equal(snap.entries.length, 2);
		assert.equal(snap.entries.find((e) => e.name === "impeccable")?.installed, true);
		assert.equal(snap.entries.find((e) => e.name === "not-on-disk")?.installed, false);
		assert.deepEqual(snap.unlockedLocal, ["local-only"]);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("SkillsModalController renders repo tree, directly installs repos, expands repo skills inline, and manages lockfile tree", async () => {
	const { client, calls } = makeFakeClient();
	let changedCount = 0;
	const modal = new SkillsModalController({
		client,
		getProjectCwd: () => "/tmp/proj",
		getInstalledSkillNames: () => new Set(["impeccable"]),
		onRequestRender: () => {},
		onSkillsChanged: () => { changedCount++; },
	});

	modal.open({ tab: "add", scope: "user" });
	assert.equal(modal.getViewMode(), "lockfile");
	assert.equal(modal.isTextInputFocused(), true);
	const initialScreen = Array.from({ length: 28 }, () => " ".repeat(108));
	modal.composite(initialScreen, 108, 28, true);
	const initialRendered = stripAnsiCodes(initialScreen.join("\n"));
	assert.ok(initialRendered.includes("▾ pbakaus/impeccable (1)"));
	modal.handleInput("\t");
	assert.equal(modal.isTextInputFocused(), false);
	assert.equal(modal.getTab(), "lockfile");
	modal.handleInput("/");
	assert.equal(modal.isTextInputFocused(), true);
	for (const ch of "react") modal.handleInput(ch);
	modal.handleInput("\r");
	await flushAsync();
	assert.deepEqual(calls.find, ["react"]);

	const addScreen = Array.from({ length: 28 }, () => " ".repeat(108));
	modal.composite(addScreen, 108, 28, true);
	const addRendered = stripAnsiCodes(addScreen.join("\n"));
	assert.ok(addRendered.includes("▾ pbakaus/impeccable"));
	assert.ok(addRendered.includes("└─ impeccable"));
	assert.ok(!addRendered.includes("[ ]"));
	assert.ok(addRendered.includes("▾ vercel-labs/agent-skills"));
	assert.ok(addRendered.includes("[+ repo]"));
	const pbakausLine = addRendered.split("\n").find((l) => l.includes("pbakaus/impeccable")) ?? "";
	const mirrorLine = addRendered.split("\n").find((l) => l.includes("other/mirror-skills")) ?? "";
	assert.ok(pbakausLine.includes("1/1 installed"));
	assert.ok(!mirrorLine.includes("installed"));

	modal.handleInput("\r");
	await flushAsync();
	assert.equal(calls.add.length, 0);
	const confirmScreen = Array.from({ length: 28 }, () => " ".repeat(108));
	modal.composite(confirmScreen, 108, 28, true);
	const confirmRendered = stripAnsiCodes(confirmScreen.join("\n"));
	assert.ok(confirmRendered.includes("Install Repository") && confirmRendered.includes("[y] Install") && confirmRendered.includes("[n] Cancel"));
	modal.handleInput("n");
	assert.equal(calls.add.length, 0);
	modal.handleInput("\r");
	modal.handleInput("y");
	await flushAsync();
	assert.equal(calls.add.length, 1);
	assert.deepEqual(calls.add[0], {
		source: "pbakaus/impeccable",
		skills: undefined,
		scope: "user",
	});
	assert.equal(changedCount, 1);

	modal.handleInput("/");
	modal.handleInput("\x15");
	for (const ch of "vercel-labs/agent-skills") modal.handleInput(ch);
	modal.handleInput("\r");
	await flushAsync();
	assert.deepEqual(calls.listRepo, ["vercel-labs/agent-skills"]);

	const expandedScreen = Array.from({ length: 28 }, () => " ".repeat(108));
	modal.composite(expandedScreen, 108, 28, true);
	const expandedRendered = stripAnsiCodes(expandedScreen.join("\n"));
	assert.ok(expandedRendered.includes("├─ deploy-to-vercel"));
	assert.ok(expandedRendered.includes("└─ web-design-guidelines"));

	modal.handleInput("j");
	modal.handleInput("\r");
	modal.handleInput("\r");
	await flushAsync();
	assert.equal(calls.add.length, 2);
	assert.deepEqual(calls.add[1], {
		source: "vercel-labs/agent-skills",
		skills: ["deploy-to-vercel"],
		scope: "user",
	});

	modal.handleInput("\t");
	const collapsedScreen = Array.from({ length: 28 }, () => " ".repeat(108));
	modal.composite(collapsedScreen, 108, 28, true);
	const collapsedRendered = stripAnsiCodes(collapsedScreen.join("\n"));
	assert.ok(collapsedRendered.includes("▸ vercel-labs/agent-skills"));
	assert.ok(!collapsedRendered.includes("├─ deploy-to-vercel"));
	modal.handleInput("\t");

	modal.handleInput("\r");
	modal.handleInput("y");
	await flushAsync();
	assert.equal(calls.add.length, 3);
	assert.deepEqual(calls.add[2], {
		source: "vercel-labs/agent-skills",
		skills: undefined,
		scope: "user",
	});

	modal.handleInput("\x1b");
	assert.equal(modal.getViewMode(), "lockfile");
	assert.equal(modal.getTab(), "lockfile");
	modal.handleInput("c");
	await flushAsync();
	assert.deepEqual(calls.check, ["user"]);

	const screen = Array.from({ length: 28 }, () => " ".repeat(108));
	modal.composite(screen, 108, 28, true);
	const rendered = stripAnsiCodes(screen.join("\n"));
	assert.ok(rendered.includes("Skills Manager"));
	assert.ok(rendered.includes("▾ owner/repo (1)"));
	assert.ok(rendered.includes("▾ pbakaus/impeccable (1)"));
	assert.ok(rendered.includes("└─ ↑ impeccable"));
	assert.ok(rendered.includes("missing"));

	modal.handleInput("j");
	modal.handleInput("j");
	modal.handleInput("u");
	await flushAsync();
	assert.deepEqual(calls.update[0], { names: ["impeccable"], scope: "user" });

	modal.handleInput("r");
	await flushAsync();
	assert.deepEqual(calls.restore, ["user"]);

	modal.handleInput("x");
	modal.handleInput("y");
	await flushAsync();
	assert.deepEqual(calls.remove[0], { names: ["impeccable"], scope: "user" });

	modal.handleInput("\x14");
	assert.equal(modal.getScope(), "project");
	modal.close();
	assert.equal(modal.isOpen(), false);
});

test("LazyPi [3] Skills hotkeys (+, L, U, x) open Skills Manager in the expected mode", async () => {
	const { client, calls } = makeFakeClient();
	const checkpoints = new CheckpointStore();
	const skillsList = [
		makeSkill({ name: "impeccable", description: "Design skill", filePath: "/home/test/.agents/skills/impeccable/SKILL.md", scope: "global", group: "impeccable" }),
	];
	const extensions = {
		getSkills: () => skillsList,
		getPlugins: () => [],
		getMcpServers: () => [],
		getSkillGroups: () => [],
		getSkillScope: () => "global",
		getSkillSort: () => "group",
		getPendingChangeCount: () => 0,
		getCounts: () => ({ enabledSkills: 1, totalSkills: 1, enabledPlugins: 0, totalPlugins: 0, enabledMcp: 0, totalMcp: 0 }),
		toggleSkill: () => ({ ok: true, enabled: true, message: "" }),
		togglePlugin: () => ({ ok: true, enabled: true, message: "" }),
		setAllSkills() {},
		setAllPlugins() {},
	} as never;
	const fuzzy = new FuzzyCommandEngine({
		getCommands: () => [],
		getSkills: () => skillsList,
		getCheckpoints: () => [],
		getModels: () => [],
	});
	const view = new LazyPiWorkspaceView({
		tui: { terminal: { columns: 120, rows: 32 }, requestRender() {} } as never,
		checkpoints,
		extensions,
		fuzzy,
		skillsCliClient: client,
		extensionsTab: "skills",
		callbacks: {
			onSubmitPrompt() {},
			onToggleZen() {},
			onToggleExtCollapse() {},
			onExtensionsTabChange() {},
			onPinCheckpoint() {},
			onRefreshAll() {},
			onReloadSession() {},
			onAbortStreaming() {},
			getSessionMeta: () => ({
				cwd: "/tmp/proj",
				cwdLabel: "proj",
				modelLabel: "test",
				thinkingLevel: "medium",
				contextLabel: "ctx 10%",
				costLabel: "$0.00",
				streaming: false,
				git: { branch: "main", dirty: false, added: 0, removed: 0, modifiedFiles: 0, diffs: [] },
			}),
		},
	});

	view.focusPane("extensions");
	view.handleInput("+");
	assert.equal(view.isSkillsModalOpen(), true);
	assert.equal(view.skillsModal.getTab(), "add");
	view.handleInput("\x1b");
	assert.equal(view.isSkillsModalOpen(), false);

	view.handleInput("L");
	assert.equal(view.isSkillsModalOpen(), true);
	assert.equal(view.skillsModal.getTab(), "lockfile");
	view.handleInput("\x1b");
	assert.equal(view.isSkillsModalOpen(), false);

	view.handleInput("U");
	await flushAsync();
	assert.equal(view.isSkillsModalOpen(), true);
	assert.equal(view.skillsModal.getTab(), "lockfile");
	assert.deepEqual(calls.check, ["user"]);
	view.handleInput("\x1b");

	view.handleInput("j");
	view.handleInput("x");
	assert.equal(view.isSkillsModalOpen(), true);
	const lines = view.render(110);
	const plain = stripAnsiCodes(lines.join("\n"));
	assert.ok(plain.includes('Remove "impeccable"'));
	view.handleInput("n");
	view.handleInput("\x1b");
	assert.equal(view.isSkillsModalOpen(), false);

	view.focusPane("extensions");
	assert.equal(view.getActiveFocus(), "extensions");
	view.handleInput("\x1b");
	assert.equal(view.getActiveFocus(), "prompt");

	view.focusPane("session");
	assert.equal(view.getActiveFocus(), "session");
	view.handleInput("\x1b");
	assert.equal(view.getActiveFocus(), "prompt");
	assert.equal(view.isThreadsFocused(), false);

	view.dispose();
});
