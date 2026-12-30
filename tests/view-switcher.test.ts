import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { getGlyphs } from "../extensions/lazypi/terminal.ts";
import {
	ViewOverlayHost,
	ViewSwitcherModalController,
	ViewSwitcherRegistry,
	createDefaultViewEntries,
	dispatchSlashCommand,
	formatActiveViewBadge,
	parseSlashDispatch,
} from "../extensions/lazypi/view-switcher.ts";
import { assertNoForcedRgb, assertViewportBounds, stripAnsi } from "./test-helpers.ts";

const makeDefaultRegistry = (handlers: Parameters<typeof createDefaultViewEntries>[0] = {}) =>
	new ViewSwitcherRegistry().registerMany(createDefaultViewEntries(handlers));

describe("ViewSwitcherRegistry", () => {
	it("registers, unregisters, lists, and ranks MRU/fuzzy entries", async () => {
		const ids = ["review", "kanban", "btw", "handoff", "workflows", "quota", "apply-preset", "remote", "emacs", "presets"] as const;
		const called: string[] = [];
		const registry = makeDefaultRegistry({
			review: () => called.push("review"),
			kanban: () => called.push("kanban"),
			btw: () => called.push("btw"),
			handoff: () => called.push("handoff"),
			workflows: () => called.push("workflows"),
			quota: () => called.push("quota"),
			applyPreset: () => called.push("apply-preset"),
			remote: () => called.push("remote"),
			emacs: () => called.push("emacs"),
			presets: () => called.push("presets"),
		});
		assert.equal(registry.list().length, 10);
		for (const id of ids) assert.ok(registry.has(id));
		assert.equal(registry.unregister("emacs"), true);
		assert.equal(registry.has("emacs"), false);
		assert.equal(registry.unregister("nonexistent"), false);

		await registry.execute("quota");
		await registry.execute("kanban");
		const empty = registry.query("");
		assert.deepEqual([empty[0]?.entry.id, empty[0]?.mruRank, empty[1]?.entry.id, empty[1]?.mruRank], ["kanban", 0, "quota", 1]);
		assert.equal(registry.query("board")[0]?.entry.id, "kanban");
		assert.equal(registry.query("/btw")[0]?.entry.id, "btw");
		const desc = registry.query("hunk-by-hunk")[0];
		assert.equal(desc?.entry.id, "review");
		assert.equal(desc?.matchedField, "description");
	});
});

describe("Slash command dispatcher", () => {
	it("parses commands, dispatches registered/aliases, prefers exact over alias, and ignores unknown/malformed", async () => {
		const parseCases = [
			["  /review   HEAD~1  ", { command: "review", rawCommand: "/review", args: "HEAD~1" }],
			["/BTW what is this?", { command: "btw", rawCommand: "/BTW", args: "what is this?" }],
			["plain text", null],
			["   /   ", null],
			["///review", null],
			["//foo", null],
		] as const;
		for (const [input, expected] of parseCases) assert.deepEqual(parseSlashDispatch(input), expected);

		const calls: Array<{ id: string; args?: string }> = [];
		const registry = makeDefaultRegistry({
			review: (args) => { calls.push({ id: "review", args }); },
			kanban: (args) => { calls.push({ id: "kanban", args }); },
		});
		const r1 = await dispatchSlashCommand("/review main..HEAD", registry);
		assert.equal(r1.handled, true);
		if (r1.handled) assert.deepEqual([r1.entry.id, r1.args], ["review", "main..HEAD"]);
		const r2 = await dispatchSlashCommand("  /board  sprint-1 ", registry);
		assert.equal(r2.handled, true);
		if (r2.handled) assert.deepEqual([r2.entry.id, r2.args], ["kanban", "sprint-1"]);
		assert.deepEqual(calls, [{ id: "review", args: "main..HEAD" }, { id: "kanban", args: "sprint-1" }]);
		assert.equal((await dispatchSlashCommand("/compact focus on tests", registry)).handled, false);
		assert.equal((await dispatchSlashCommand("/presets", registry)).handled, false);
		assert.deepEqual(registry.getMruOrder().slice(0, 2), ["kanban", "review"]);

		const clashCalls: string[] = [];
		const clashReg = new ViewSwitcherRegistry().registerMany([
			{ id: "first", title: "First", slashCommand: "/first", aliases: ["target"], category: "command", description: "alias", run: () => { clashCalls.push("first"); } },
			{ id: "second", title: "Second", slashCommand: "/target", category: "command", description: "exact", run: () => { clashCalls.push("second"); } },
			{ id: "no-slash", title: "No Slash", category: "view", description: "none", run: () => {} },
		]);
		const slashOnly = clashReg.query("/");
		assert.equal(slashOnly.length, 2);
		assert.ok(slashOnly.every((r) => Boolean(r.entry.slashCommand)));
		assert.equal((await dispatchSlashCommand("///target", clashReg)).handled, false);
		assert.equal(clashReg.findBySlashCommand("target")?.id, "second");
		assert.equal((await dispatchSlashCommand("/target", clashReg)).handled, true);
		assert.deepEqual(clashCalls, ["second"]);
	});
});

describe("ViewSwitcherModalController", () => {
	it("cycles categories, edits query, navigates, executes, closes, and supports mouse hitRegions", () => {
		const ran: string[] = [];
		const registry = makeDefaultRegistry({
			review: () => { ran.push("review"); },
			workflows: () => { ran.push("workflows"); },
			btw: () => { ran.push("btw"); },
			kanban: () => { ran.push("kanban"); },
			isActive: (id) => id === "review",
		});
		const modal = new ViewSwitcherModalController(registry);
		modal.open();
		assert.equal(modal.isOpen, true);

		for (const [cat, expectedId] of [
			["view", undefined],
			["mode", undefined],
			["command", undefined],
			["session", "handoff"],
			["tool", "remote"],
			["all", undefined],
		] as const) {
			modal.handleKey("\t");
			assert.equal(modal.categoryFilter, cat);
			if (cat !== "all") assert.ok(modal.getResults().every((r) => r.entry.category === cat));
			if (expectedId) assert.ok(modal.getResults().some((r) => r.entry.id === expectedId));
			if (cat === "tool") assert.ok(modal.getResults().some((r) => r.entry.id === "emacs"));
		}

		modal.handleKey("\x1b[Z");
		assert.equal(modal.categoryFilter, "tool");
		modal.handleKey("\x1b[Z");
		assert.equal(modal.categoryFilter, "session");
		modal.setCategory("all");

		for (const ch of "btw") modal.handleKey(ch);
		assert.equal(modal.query, "btw");
		assert.equal(modal.getSelectedEntry()?.id, "btw");
		modal.handleKey("\x7f");
		assert.equal(modal.query, "bt");
		modal.handleKey("\x15");
		assert.equal(modal.query, "");
		assert.equal(modal.cursor, 0);

		for (const [key, idx] of [["\x1b[B", 1], ["\x0e", 2], ["\x10", 1], ["\x1b[A", 0]] as const) {
			modal.handleKey(key);
			assert.equal(modal.selectedIndex, idx);
		}
		const exec = modal.handleKey("\r");
		assert.deepEqual([exec.handled, exec.closed, exec.executed?.id, modal.isOpen], [true, true, "review", false]);
		assert.deepEqual(ran, ["review"]);

		modal.open();
		const esc = modal.handleKey("\x1b");
		assert.deepEqual([esc.handled, esc.closed, esc.executed, modal.isOpen], [true, true, undefined, false]);

		modal.open();
		const { lines, hitRegions } = modal.render(76, 14);
		assert.equal(lines.length, 14);
		assertNoForcedRgb(lines);
		const viewsPill = hitRegions.find((r) => r.action.type === "select_category" && r.action.category === "view");
		assert.ok(viewsPill);
		modal.handleMouseClick(viewsPill.x, viewsPill.y, hitRegions);
		assert.equal(modal.categoryFilter, "view");
		const rerender = modal.render(76, 14);
		const kanbanRow = rerender.hitRegions.find((r) => r.action.type === "select_row" && r.action.entryId === "kanban");
		assert.ok(kanbanRow);
		assert.equal(modal.handleMouseClick(kanbanRow.x, kanbanRow.y, rerender.hitRegions).executed?.id, "kanban");
		assert.equal(modal.isOpen, false);
		assert.deepEqual(ran, ["review", "kanban"]);
	});

	it("enforces glyphs/bounds, scrolling, offsets, key consumption, error safety, and CSI sanitization", async () => {
		const glyphs = getGlyphs();
		const registry = new ViewSwitcherRegistry().registerMany([
			...createDefaultViewEntries({
				review: () => { throw new Error("boom"); },
				kanban: async () => { throw new Error("async boom"); },
				isActive: (id) => id === "review",
			}),
			{ id: "csi-test", title: "Bad\x1b[2JTitle", slashCommand: "/bad\x1b[31;1m\x1b[2Jcmd", category: "tool", description: "Desc\x1b[H\x1b[2Jhere", run: () => {} },
		]);
		const modal = new ViewSwitcherModalController(registry);
		modal.open();

		for (const [w, h] of [[76, 14], [24, 6]] as const) {
			const res = modal.render(w, h);
			assert.equal(res.lines.length, h);
			assertViewportBounds(res.lines, w, h, `modal ${w}x${h}`);
			if (w === 76) {
				const plain = res.lines.map(stripAnsi).join("\n");
				assert.equal(plain.includes("undefined"), false);
				assert.ok(plain.includes(glyphs.promptChevron) && plain.includes(glyphs.diamond));
			} else {
				for (const r of res.hitRegions) {
					assert.ok(r.x >= 0 && r.x + r.width <= w);
					assert.ok(r.y >= 0 && r.y + r.height <= h);
				}
			}
		}

		assert.equal(modal.handleKey("\x1b[15~").handled, true);
		assert.equal(modal.isOpen, true);
		for (const k of ["a", "b", " ", "c", "d", "\x1b[D", "\x1b[3~"]) modal.handleKey(k);
		assert.equal(modal.query, "ab c");
		modal.handleKey("\x17");
		assert.equal(modal.query, "ab ");
		modal.handleKey("\x15");

		modal.render(60, 7);
		for (let i = 0; i < 3; i++) modal.handleKey("\x1b[B");
		assert.equal(modal.selectedIndex, 3);
		assert.ok(modal.scrollOffset > 0);

		const withOffset = modal.render(60, 10, { xOffset: 10, yOffset: 5 });
		const closeRegion = withOffset.hitRegions.find((r) => r.action.type === "close");
		assert.ok(closeRegion && closeRegion.y === 5 && closeRegion.x >= 10);
		assert.equal(modal.handleMouseClick(closeRegion.x, closeRegion.y, withOffset.hitRegions).closed, true);
		assert.equal(modal.isOpen, false);

		modal.open("review");
		const syncErr = modal.handleKey("\r");
		assert.ok(syncErr.handled && syncErr.closed && syncErr.error instanceof Error);
		assert.equal(registry.getMruOrder().includes("review"), false);

		modal.open("kanban");
		const asyncErr = modal.handleKey("\r");
		assert.ok(asyncErr.handled && asyncErr.promise);
		await asyncErr.promise;
		assert.equal(registry.getMruOrder().includes("kanban"), false);

		modal.open("Bad");
		const joined = modal.render(80, 10).lines.join("\n");
		assert.equal(joined.includes("\x1b[2J") || joined.includes("\x1b[H"), false);
	});
});

describe("ViewOverlayHost", () => {
	it("manages overlay stack, output mode, replace/clear, same-id close, dispatch, and badge sanitization", () => {
		const events: string[] = [];
		const host = new ViewOverlayHost();
		assert.equal(host.formatActiveViewBadge(), "");
		assert.equal(host.handleKey("x"), false);
		assert.equal(host.renderTopOverlay(40, 10), null);

		host.setOutputMode({ id: "diff-review", title: "Diff Review", badge: "Review", onExit: () => events.push("exit:diff-review") });
		assert.equal(host.isOutputModeActive("diff-review"), true);
		assert.ok(host.formatActiveViewBadge().includes("[4:Review]"));

		host.pushOverlay({ id: "btw", title: "BTW", onClose: () => events.push("close:btw") });
		host.pushOverlay({ id: "presets", title: "Presets", onClose: () => events.push("close:presets") });
		assert.equal(host.getOverlays().length, 2);
		assert.equal(host.getTopOverlay()?.id, "presets");
		const badge = formatActiveViewBadge(host);
		assert.ok(badge.includes("[4:Review]") && badge.includes("[Presets]"));

		assert.deepEqual(host.handleEscape(), { consumed: true, closedType: "overlay", closedId: "presets" });
		assert.equal(host.getTopOverlay()?.id, "btw");
		assert.deepEqual(host.handleEscape(), { consumed: true, closedType: "overlay", closedId: "btw" });
		assert.equal(host.hasOverlay(), false);
		assert.deepEqual(host.handleEscape(), { consumed: true, closedType: "output-mode", closedId: "diff-review" });
		assert.equal(host.isOutputModeActive(), false);
		assert.equal(host.formatActiveViewBadge(), "");
		assert.deepEqual(host.handleEscape(), { consumed: false, closedType: "none" });
		assert.deepEqual(events, ["close:presets", "close:btw", "exit:diff-review"]);

		const closed: string[] = [];
		const keys: string[] = [];
		host.pushOverlay({ id: "a", title: "A", onClose: () => closed.push("a") });
		host.replaceOverlay({ id: "b", title: "B", onClose: () => closed.push("b") });
		assert.deepEqual(closed, ["a"]);
		assert.equal(host.getTopOverlay()?.id, "b");
		host.pushOverlay({ id: "c", title: "C", onClose: () => closed.push("c") });
		host.clearOverlays();
		assert.equal(host.hasOverlay(), false);
		assert.deepEqual(closed, ["a", "c", "b"]);

		const sameClosed: string[] = [];
		host.pushOverlay({ id: "same", title: "First", onClose: () => sameClosed.push("first") });
		host.pushOverlay({
			id: "same",
			title: "Second",
			handleKey: (d) => { keys.push(d); return d === "y"; },
			render: () => ["line1", "\x1b[2Jclean"],
			onClose: () => sameClosed.push("second"),
		});
		assert.deepEqual(sameClosed, ["first"]);
		assert.equal(host.getOverlays().length, 1);
		assert.deepEqual([host.handleKey("y"), host.handleKey("n")], [true, false]);
		assert.deepEqual(keys, ["y", "n"]);
		assert.deepEqual(host.renderTopOverlay(40, 10), ["line1", "clean"]);

		host.setOutputMode({ id: "m", title: "Mode", badge: "Rev\x1b[2Jiew" });
		host.pushOverlay({ id: "o", title: "Ov\x1b[Hlay" });
		const cleanBadge = host.formatActiveViewBadge();
		assert.equal(cleanBadge.includes("\x1b[2J") || cleanBadge.includes("\x1b[H"), false);
	});
});
