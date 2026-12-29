import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { visibleWidth } from "@earendil-works/pi-tui";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
	commentCard,
	createCard,
	createOrgKanbanToolDefinition,
	listCards,
	loadKanbanBoard,
	moveCard,
	updateCard,
} from "../extensions/lazypi/org-kanban.ts";
import { OrgKanbanController } from "../extensions/lazypi/org-kanban-view.ts";

function stripAnsi(str: string): string {
	return str.replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, "").replace(/\x1b_pi:[^\x07]*\x07/g, "");
}

function makeTempDir(): string {
	return mkdtempSync(join(tmpdir(), "lazypi-org-kanban-"));
}

test("discovers org files via explicit paths, LAZYPI_ORG_AGENDA_FILES, and cwd fallback", () => {
	const dir = makeTempDir();
	try {
		const orgDir = join(dir, "org");
		mkdirSync(orgDir, { recursive: true });
		const f1 = join(dir, "tasks.org");
		const f2 = join(orgDir, "sprint.org");
		writeFileSync(f1, "* TODO First task\n", "utf8");
		writeFileSync(f2, "* IN-PROGRESS Second task\n", "utf8");

		// Fallback scan in cwd
		const fallbackBoard = loadKanbanBoard({ cwd: dir, env: {} });
		assert.equal(fallbackBoard.files.length, 2);
		assert.equal(fallbackBoard.cards.length, 2);

		// Env var discovery
		const envBoard = loadKanbanBoard({
			cwd: dir,
			env: { LAZYPI_ORG_AGENDA_FILES: `${f1}:${orgDir}` },
		});
		assert.equal(envBoard.files.length, 2);
		assert.equal(envBoard.cards.length, 2);

		// Explicit file list
		const explicitBoard = loadKanbanBoard({ cwd: dir, files: [f2], env: {} });
		assert.deepEqual(explicitBoard.files, [f2]);
		assert.equal(explicitBoard.cards.length, 1);
		assert.equal(explicitBoard.cards[0].title, "Second task");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("parses Org headings, priorities, tags, SCHEDULED/DEADLINE, :PROPERTIES: drawer, and custom #+TODO: sequences", () => {
	const dir = makeTempDir();
	try {
		const file = join(dir, "board.org");
		writeFileSync(
			file,
			[
				"#+TITLE: Sprint Board",
				"#+TODO: BACKLOG(b) DOING(p) REVIEW(r) | SHIPPED(s) DROPPED(x)",
				"# A top-level comment that must remain intact",
				"",
				"* Notes (not a TODO heading)",
				"Just plain notes here.",
				"",
				"** DOING [#A] Build lossless Org parser :backend:org:",
				"SCHEDULED: <2026-12-29 Tue> DEADLINE: <2026-12-31 Thu>",
				":PROPERTIES:",
				":ID: card-parser-1",
				":OWNER: alice",
				":END:",
				"Initial design notes.",
				"- Keep drawers untouched",
				"",
				"* SHIPPED [#C] Bootstrap repo :infra:",
				"All set.",
				"",
			].join("\n"),
			"utf8",
		);

		const board = loadKanbanBoard({ cwd: dir, files: [file] });
		assert.deepEqual(
			board.columns.map((c) => [c.keyword, c.isDone]),
			[
				["BACKLOG", false],
				["DOING", false],
				["REVIEW", false],
				["SHIPPED", true],
				["DROPPED", true],
			],
		);

		assert.equal(board.cards.length, 2);
		const c1 = board.cards[0];
		assert.equal(c1.id, "card-parser-1");
		assert.equal(c1.level, 2);
		assert.equal(c1.status, "DOING");
		assert.equal(c1.priority, "A");
		assert.equal(c1.title, "Build lossless Org parser");
		assert.deepEqual(c1.tags, ["backend", "org"]);
		assert.equal(c1.scheduled, "<2026-12-29 Tue>");
		assert.equal(c1.deadline, "<2026-12-31 Thu>");
		assert.equal(c1.properties.OWNER, "alice");
		assert.match(c1.body, /Initial design notes\./);
		assert.match(c1.body, /- Keep drawers untouched/);

		const filtered = listCards(board, { tag: "backend", priority: "A", query: "lossless" });
		assert.equal(filtered.length, 1);
		assert.equal(filtered[0].id, "card-parser-1");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("lossless round-trip write-back for moveCard, updateCard, commentCard, and createCard", () => {
	const dir = makeTempDir();
	try {
		const file = join(dir, "tasks.org");
		const initial = [
			"#+TITLE: My Tasks",
			"# Important comment",
			"",
			"* General Info",
			"Unrelated section text.",
			"",
			"* TODO [#B] Implement kanban :ui:tui:",
			"SCHEDULED: <2026-12-29 Tue>",
			":PROPERTIES:",
			":ID: task-1",
			":CUSTOM_PROP: keep-me",
			":END:",
			"Body line 1.",
			"",
			"* WAIT Waiting on review :ops:",
			"Waiting notes.",
			"",
		].join("\n");
		writeFileSync(file, initial, "utf8");

		const opts = { cwd: dir, files: [file] };

		// Move in-place
		const moved = moveCard("task-1", "IN-PROGRESS", opts);
		assert.equal(moved.status, "IN-PROGRESS");
		let disk = readFileSync(file, "utf8");
		assert.match(disk, /^\* IN-PROGRESS \[#B\] Implement kanban :ui:tui:$/m);
		assert.match(disk, /^# Important comment$/m);
		assert.match(disk, /^Unrelated section text\.$/m);
		assert.match(disk, /^:CUSTOM_PROP: keep-me$/m);

		// Update title, priority, tags, body while preserving drawer & planning line
		const updated = updateCard(
			"task-1",
			{
				title: "Implement Org Kanban",
				priority: "A",
				tags: ["ui", "org"],
				body: "Updated body line.",
			},
			opts,
		);
		assert.equal(updated.title, "Implement Org Kanban");
		assert.equal(updated.priority, "A");
		assert.deepEqual(updated.tags, ["ui", "org"]);
		assert.equal(updated.body, "Updated body line.");
		disk = readFileSync(file, "utf8");
		assert.match(disk, /^SCHEDULED: <2026-12-29 Tue>$/m);
		assert.match(disk, /^:CUSTOM_PROP: keep-me$/m);
		assert.match(disk, /^\* WAIT Waiting on review :ops:$/m);

		// Comment appends timestamped note
		const commented = commentCard("task-1", "Verified atomic writes", "agent", opts);
		assert.match(commented.body, /- \[\d{4}-\d{2}-\d{2} \d{2}:\d{2}\] \(agent\): Verified atomic writes/);

		// Create appends new heading without disturbing existing content
		const created = createCard(
			{
				filePath: file,
				title: "Ship release",
				status: "TODO",
				priority: "C",
				tags: ["release"],
				body: "Tag v1.0",
			},
			opts,
		);
		assert.equal(created.status, "TODO");
		assert.equal(created.priority, "C");
		assert.equal(created.title, "Ship release");
		disk = readFileSync(file, "utf8");
		assert.match(disk, /^\* TODO \[#C\] Ship release :release:$/m);
		assert.match(disk, /^Tag v1\.0$/m);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("org_kanban Pi agent tool supports all actions and rejects path traversal", async () => {
	const dir = makeTempDir();
	try {
		const file = join(dir, "tasks.org");
		writeFileSync(file, "* TODO Initial card :seed:\n", "utf8");

		const tool = createOrgKanbanToolDefinition(() => ({ cwd: dir, files: [file] }));
		assert.equal(tool.name, "org_kanban");

		const colsRes = await tool.execute("tc-1", { action: "columns" });
		assert.match(colsRes.content[0].text, /TODO/);
		assert.equal(colsRes.details.columns.length, 4);

		const createRes = await tool.execute("tc-2", {
			action: "create",
			filePath: file,
			title: "Tool created card",
			priority: "A",
			tags: ["agent"],
			body: "Created via tool",
		});
		const createdId = createRes.details.card.id;
		assert.ok(createdId);

		const moveRes = await tool.execute("tc-3", {
			action: "move",
			cardId: createdId,
			status: "IN-PROGRESS",
		});
		assert.equal(moveRes.details.card.status, "IN-PROGRESS");

		const updateRes = await tool.execute("tc-4", {
			action: "update",
			cardId: createdId,
			title: "Tool updated card",
		});
		assert.equal(updateRes.details.card.title, "Tool updated card");

		const commentRes = await tool.execute("tc-5", {
			action: "comment",
			cardId: createdId,
			comment: "Progress update",
			author: "pi",
		});
		assert.match(commentRes.details.card.body, /Progress update/);

		const listRes = await tool.execute("tc-6", {
			action: "list",
			status: "IN-PROGRESS",
			tag: "agent",
		});
		assert.equal(listRes.details.count, 1);
		assert.match(listRes.content[0].text, /Tool updated card/);

		// Path traversal rejection
		await assert.rejects(
			() =>
				tool.execute("tc-7", {
					action: "create",
					filePath: "../../outside.org",
					title: "Should fail",
				}),
			/Path outside allowed roots/,
		);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("OrgKanbanController handles navigation, move, priority, add, comment, filter, mouse, and responsive render", () => {
	const dir = makeTempDir();
	try {
		const file = join(dir, "tasks.org");
		writeFileSync(
			file,
			[
				"* TODO Alpha task :core:",
				"Alpha body details.",
				"* TODO Beta task :docs:",
				"* DONE Gamma task",
				"",
			].join("\n"),
			"utf8",
		);

		const ctrl = new OrgKanbanController({ cwd: dir, files: [file] });
		assert.equal(ctrl.getSelectedCard()?.title, "Alpha task");

		// j/k card navigation
		ctrl.handleKey("j");
		assert.equal(ctrl.getSelectedCard()?.title, "Beta task");
		ctrl.handleKey("k");
		assert.equal(ctrl.getSelectedCard()?.title, "Alpha task");

		// L moves card to IN-PROGRESS and persists to disk
		ctrl.handleKey("L");
		assert.equal(ctrl.selectedColumnIndex, 1);
		assert.equal(ctrl.getSelectedCard()?.status, "IN-PROGRESS");
		assert.match(readFileSync(file, "utf8"), /^\* IN-PROGRESS Alpha task :core:$/m);

		// p cycles priority
		ctrl.handleKey("p");
		assert.equal(ctrl.getSelectedCard()?.priority, "A");

		// Enter toggles detail drawer
		ctrl.handleKey("Enter");
		assert.equal(ctrl.detailOpen, true);

		// Wide render (140 cols) and narrow render (60 cols) without forced RGB backgrounds
		const wide = ctrl.render(140, 24);
		assert.ok(wide.lines.length <= 24);
		assert.ok(wide.hitRegions.length > 0);
		for (const line of wide.lines) {
			assert.equal(/\x1b\[48;2;/.test(line), false, "No forced RGB backgrounds allowed");
		}
		assert.match(stripAnsi(wide.lines.join("\n")), /Alpha body details\./);

		// Mouse click selects card in another column
		const doneCardHit = wide.hitRegions.find(
			(r) => r.action.type === "select_card" && r.action.columnIndex === 3,
		);
		assert.ok(doneCardHit);
		assert.equal(ctrl.handleClick(doneCardHit.x, doneCardHit.y), true);
		assert.equal(ctrl.selectedColumnIndex, 3);
		assert.equal(ctrl.getSelectedCard()?.title, "Gamma task");

		const narrow = ctrl.render(60, 20);
		assert.ok(narrow.lines.length <= 20);
		for (const line of narrow.lines) {
			assert.equal(/\x1b\[48;2;/.test(line), false, "No forced RGB backgrounds allowed");
		}

		// Fuzzy filter '/'
		ctrl.handleKey("/");
		for (const ch of "Beta") ctrl.handleKey(ch);
		ctrl.handleKey("Enter");
		assert.equal(ctrl.filterQuery, "Beta");
		assert.equal(ctrl.getVisibleCards(0).length, 1);
		assert.equal(ctrl.getVisibleCards(0)[0].title, "Beta task");

		// Clear filter and close
		ctrl.handleKey("Escape"); // closes detail
		assert.equal(ctrl.detailOpen, false);
		ctrl.handleKey("Escape"); // clears filter
		assert.equal(ctrl.filterQuery, "");
		ctrl.handleKey("q");
		assert.equal(ctrl.closed, true);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("UTF-8 BOM + CRLF round-trip, CLOSED + :PROPERTIES: + :LOGBOOK: preservation, and #+BEGIN_SRC block ignored", () => {
	const dir = makeTempDir();
	try {
		const file = join(dir, "bom.org");
		const initial =
			"\uFEFF" +
			[
				"* TODO [#A] First BOM task :alpha:",
				"CLOSED: [2026-12-28 Mon 10:00] SCHEDULED: <2026-12-29 Tue>",
				":PROPERTIES:",
				":ID: bom-1",
				":OWNER: bob",
				":END:",
				":LOGBOOK:",
				"- State \"TODO\" from \"WAIT\" [2026-12-28 Mon 09:00]",
				":END:",
				"Original body.",
				"#+BEGIN_SRC markdown",
				"* TODO Fake heading inside source block",
				"#+END_SRC",
				"",
				"* WAIT Second task",
				"Second body.",
				"",
			].join("\r\n");
		writeFileSync(file, initial, "utf8");

		const opts = { cwd: dir, files: [file] };
		const board = loadKanbanBoard(opts);
		assert.equal(board.cards.length, 2, "Heading inside #+BEGIN_SRC must be ignored");
		assert.equal(board.cards[0].id, "bom-1");
		assert.equal(board.cards[0].closed, "[2026-12-28 Mon 10:00]");
		assert.equal(board.cards[0].scheduled, "<2026-12-29 Tue>");

		// updateCard({ body }) must preserve BOM, CRLF, CLOSED:, :PROPERTIES:, :LOGBOOK:, and trailing blank separator
		const updated = updateCard("bom-1", { body: "Replaced body.", priority: null }, opts);
		assert.equal(updated.priority, undefined);
		assert.equal(updated.body, "Replaced body.");

		const disk = readFileSync(file, "utf8");
		assert.ok(disk.startsWith("\uFEFF* TODO First BOM task :alpha:\r\n"), "UTF-8 BOM and CRLF preserved");
		assert.ok(disk.includes("CLOSED: [2026-12-28 Mon 10:00] SCHEDULED: <2026-12-29 Tue>\r\n"));
		assert.ok(disk.includes(":OWNER: bob\r\n"));
		assert.ok(disk.includes(":LOGBOOK:\r\n- State \"TODO\" from \"WAIT\" [2026-12-28 Mon 09:00]\r\n:END:\r\n"));
		assert.ok(disk.includes("Replaced body.\r\n\r\n* WAIT Second task\r\n"), "Trailing blank separator preserved");

		// Multiline comment must indent continuation lines so fake headings cannot be injected
		const commented = commentCard("bom-1", "Line 1\n* TODO Injected heading", "bot\nfake", opts);
		assert.match(commented.body, /\(bot fake\): Line 1\n  \* TODO Injected heading/);
		const boardAfter = loadKanbanBoard(opts);
		assert.equal(boardAfter.cards.length, 2, "Multiline comment must not inject a new Org card");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("rejects symlink traversal, non-.org files, and invalid statuses without mutating disk", async () => {
	const dir = makeTempDir();
	const outsideDir = makeTempDir();
	try {
		const file = join(dir, "tasks.org");
		const initial = "* TODO Existing task\n";
		writeFileSync(file, initial, "utf8");

		const outsideOrg = join(outsideDir, "secret.org");
		writeFileSync(outsideOrg, "* TODO Secret\n", "utf8");
		const escapeLink = join(dir, "escape.org");
		symlinkSync(outsideOrg, escapeLink);

		const opts = { cwd: dir, files: [file] };

		// Symlink traversal rejected
		assert.throws(
			() => createCard({ filePath: escapeLink, title: "Escape" }, opts),
			/Path outside allowed roots/,
		);

		// Non-.org files rejected
		assert.throws(
			() => createCard({ filePath: join(dir, "package.json"), title: "Bad" }, opts),
			/Only \.org files are allowed/,
		);
		assert.throws(
			() => createCard({ filePath: join(dir, ".env"), title: "Bad" }, opts),
			/Only \.org files are allowed/,
		);

		// Invalid status rejected BEFORE writing to disk
		assert.throws(
			() => createCard({ filePath: file, title: "Bad status", status: "BOGUS" }, opts),
			/Invalid status/,
		);
		assert.equal(readFileSync(file, "utf8"), initial, "Disk must not be mutated on invalid createCard status");

		const cardId = loadKanbanBoard(opts).cards[0].id;
		assert.throws(() => moveCard(cardId, "BOGUS", opts), /Invalid status/);
		assert.equal(readFileSync(file, "utf8"), initial, "Disk must not be mutated on invalid moveCard status");

		assert.throws(() => updateCard(cardId, { status: "BOGUS" }, opts), /Invalid status/);
		assert.equal(readFileSync(file, "utf8"), initial, "Disk must not be mutated on invalid updateCard status");

		// Tool supports priority: null clearing
		const tool = createOrgKanbanToolDefinition(() => opts);
		await tool.execute("tc-p1", { action: "update", cardId, priority: "A" });
		assert.equal(loadKanbanBoard(opts).cards[0].priority, "A");
		const clearRes = await tool.execute("tc-p2", { action: "update", cardId, priority: null });
		assert.equal(clearRes.content[0].type, "text");
		assert.equal(clearRes.details.card.priority, undefined);
	} finally {
		rmSync(dir, { recursive: true, force: true });
		rmSync(outsideDir, { recursive: true, force: true });
	}
});

test("renders all 4 columns side-by-side, enforces width/height bounds (20x8), sanitizes CSI/RGB, and handles Kitty CSI-u + narrow tabs", () => {
	const dir = makeTempDir();
	try {
		const file = join(dir, "tasks.org");
		writeFileSync(
			file,
			[
				"* TODO \x1b[48;2;255;0;0m\x1b[2JMalicious title :core:",
				"* IN-PROGRESS Working item",
				"* WAIT Blocked item",
				"* DONE Shipped item",
				"",
			].join("\n"),
			"utf8",
		);

		const ctrl = new OrgKanbanController({ cwd: dir, files: [file] });

		// Wide render: all 4 columns side-by-side with exact labels and visibleWidth <= width
		const wide = ctrl.render(120, 20);
		assert.ok(wide.lines.length <= 20);
		for (const line of wide.lines) {
			assert.ok(visibleWidth(line) <= 120, `Line exceeded width 120: ${visibleWidth(line)}`);
			assert.equal(/\x1b\[48;2;/.test(line), false, "Forced RGB background must be stripped");
			assert.equal(/\x1b\[2J/.test(line), false, "Non-SGR CSI escape must be stripped");
		}
		const colHeaderLine = wide.lines.map(stripAnsi).find((l) => l.includes("TODO") && l.includes("DONE"));
		assert.ok(colHeaderLine, "All 4 columns must render side-by-side on the same header row");
		assert.ok(colHeaderLine.includes("TODO"));
		assert.ok(colHeaderLine.includes("IN-PROGRESS"));
		assert.ok(colHeaderLine.includes("WAIT"));
		assert.ok(colHeaderLine.includes("DONE"));

		// Ultra-narrow 20x8 render must strictly obey width <= 20 and height <= 8
		const tiny = ctrl.render(20, 8);
		assert.ok(tiny.lines.length <= 8, `Expected <= 8 lines, got ${tiny.lines.length}`);
		for (const line of tiny.lines) {
			assert.ok(visibleWidth(line) <= 20, `Line exceeded width 20: ${visibleWidth(line)}`);
		}

		// Narrow mode (60x16) emits clickable hitRegions for column tabs
		const narrow = ctrl.render(60, 16);
		const tabHits = narrow.hitRegions.filter((r) => r.action.type === "select_column" && r.height === 1);
		assert.ok(tabHits.length >= 4, "Narrow mode must emit clickable tab hitRegions for columns");
		const doneTab = tabHits.find((r) => r.action.type === "select_column" && r.action.columnIndex === 3);
		assert.ok(doneTab);
		assert.equal(ctrl.handleClick(doneTab.x, doneTab.y), true);
		assert.equal(ctrl.selectedColumnIndex, 3);

		// Kitty CSI-u navigation & key-release filtering
		assert.equal(ctrl.handleKey("\x1b[104;1:3u"), false, "Key release event must be ignored");
		assert.equal(ctrl.selectedColumnIndex, 3);
		assert.equal(ctrl.handleKey("\x1b[104u"), true, "Kitty CSI-u 'h' moves left");
		assert.equal(ctrl.selectedColumnIndex, 2);

		// Input mode consumes unknown keys and supports bracketed paste
		ctrl.handleKey("/");
		assert.equal(ctrl.inputMode, "filter");
		assert.equal(ctrl.handleKey("\x1b[15~"), true, "Unknown escape key must be consumed in input mode");
		assert.equal(ctrl.handleKey("\x1b[200~Blocked\x1b[201~"), true, "Bracketed paste supported");
		assert.equal(ctrl.inputBuffer, "Blocked");
		assert.equal(ctrl.filterQuery, "Blocked");
		ctrl.handleKey("Escape");
		assert.equal(ctrl.inputMode, "none");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
