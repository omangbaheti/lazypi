import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { visibleWidth } from "@earendil-works/pi-tui";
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

function stripAnsi(s: string): string {
	return s.replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, "");
}

describe("ViewSwitcherRegistry", () => {
	it("registers, unregisters, lists, and queries default view entries", () => {
		const called: string[] = [];
		const registry = new ViewSwitcherRegistry().registerMany(
			createDefaultViewEntries({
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
			}),
		);

		assert.equal(registry.list().length, 10);
		assert.ok(registry.has("review"));
		assert.ok(registry.has("kanban"));
		assert.ok(registry.has("btw"));
		assert.ok(registry.has("handoff"));
		assert.ok(registry.has("workflows"));
		assert.ok(registry.has("quota"));
		assert.ok(registry.has("apply-preset"));
		assert.ok(registry.has("remote"));
		assert.ok(registry.has("emacs"));
		assert.ok(registry.has("presets"));

		assert.equal(registry.unregister("emacs"), true);
		assert.equal(registry.has("emacs"), false);
		assert.equal(registry.unregister("nonexistent"), false);
	});

	it("ranks MRU entries first when query is empty and boosts them on fuzzy matches", async () => {
		const registry = new ViewSwitcherRegistry().registerMany(createDefaultViewEntries());

		await registry.execute("quota");
		await registry.execute("kanban");

		const emptyResults = registry.query("");
		assert.equal(emptyResults[0]?.entry.id, "kanban");
		assert.equal(emptyResults[0]?.mruRank, 0);
		assert.equal(emptyResults[1]?.entry.id, "quota");
		assert.equal(emptyResults[1]?.mruRank, 1);

		// Fuzzy match against title, slashCommand, aliases, category, description
		const aliasMatch = registry.query("board");
		assert.equal(aliasMatch[0]?.entry.id, "kanban");

		const slashMatch = registry.query("/btw");
		assert.equal(slashMatch[0]?.entry.id, "btw");

		const descMatch = registry.query("hunk-by-hunk");
		assert.equal(descMatch[0]?.entry.id, "review");
		assert.equal(descMatch[0]?.matchedField, "description");
	});
});

describe("Slash command dispatcher", () => {
	it("parses /cmd args cleanly with whitespace handling", () => {
		assert.deepEqual(parseSlashDispatch("  /review   HEAD~1  "), {
			command: "review",
			rawCommand: "/review",
			args: "HEAD~1",
		});
		assert.deepEqual(parseSlashDispatch("/BTW what is this?"), {
			command: "btw",
			rawCommand: "/BTW",
			args: "what is this?",
		});
		assert.equal(parseSlashDispatch("plain text"), null);
		assert.equal(parseSlashDispatch("   /   "), null);
	});

	it("dispatches registered commands and aliases without interfering with unknown Pi commands", async () => {
		const calls: Array<{ id: string; args?: string }> = [];
		const registry = new ViewSwitcherRegistry().registerMany(
			createDefaultViewEntries({
				review: (args) => {
					calls.push({ id: "review", args });
				},
				kanban: (args) => {
					calls.push({ id: "kanban", args });
				},
			}),
		);

		const res1 = await dispatchSlashCommand("/review main..HEAD", registry);
		assert.equal(res1.handled, true);
		if (res1.handled) {
			assert.equal(res1.entry.id, "review");
			assert.equal(res1.args, "main..HEAD");
		}
		assert.deepEqual(calls[0], { id: "review", args: "main..HEAD" });

		// Alias dispatch
		const res2 = await dispatchSlashCommand("  /board  sprint-1 ", registry);
		assert.equal(res2.handled, true);
		if (res2.handled) {
			assert.equal(res2.entry.id, "kanban");
			assert.equal(res2.args, "sprint-1");
		}
		assert.deepEqual(calls[1], { id: "kanban", args: "sprint-1" });

		// Unknown Pi command must NOT be handled
		const res3 = await dispatchSlashCommand("/compact focus on tests", registry);
		assert.equal(res3.handled, false);
		assert.equal(calls.length, 2);

		// MRU updated by dispatch
		assert.equal(registry.getMruOrder()[0], "kanban");
		assert.equal(registry.getMruOrder()[1], "review");
	});
});

describe("ViewSwitcherModalController", () => {
	it("handles keyboard typing, navigation, Ctrl+U, Tab category cycle, Enter, and Esc", () => {
		const ran: string[] = [];
		const registry = new ViewSwitcherRegistry().registerMany(
			createDefaultViewEntries({
				review: () => {
					ran.push("review");
				},
				workflows: () => {
					ran.push("workflows");
				},
				btw: () => {
					ran.push("btw");
				},
			}),
		);
		const modal = new ViewSwitcherModalController(registry);
		modal.open();
		assert.equal(modal.isOpen, true);

		// Tab cycles category: all -> view -> mode -> command -> session -> tool -> all
		modal.handleKey("\t");
		assert.equal(modal.categoryFilter, "view");
		assert.ok(modal.getResults().every((r) => r.entry.category === "view"));

		modal.handleKey("\t");
		assert.equal(modal.categoryFilter, "mode");
		assert.ok(modal.getResults().every((r) => r.entry.category === "mode"));

		modal.handleKey("\t");
		assert.equal(modal.categoryFilter, "command");
		assert.ok(modal.getResults().every((r) => r.entry.category === "command"));

		modal.handleKey("\t");
		assert.equal(modal.categoryFilter, "session");
		assert.ok(modal.getResults().every((r) => r.entry.category === "session"));
		assert.ok(modal.getResults().some((r) => r.entry.id === "handoff"));

		modal.handleKey("\t");
		assert.equal(modal.categoryFilter, "tool");
		assert.ok(modal.getResults().every((r) => r.entry.category === "tool"));
		assert.ok(modal.getResults().some((r) => r.entry.id === "remote"));
		assert.ok(modal.getResults().some((r) => r.entry.id === "emacs"));

		modal.handleKey("\t");
		assert.equal(modal.categoryFilter, "all");

		// Shift+Tab cycles backward: all -> tool -> session -> ...
		modal.handleKey("\x1b[Z");
		assert.equal(modal.categoryFilter, "tool");
		modal.handleKey("\x1b[Z");
		assert.equal(modal.categoryFilter, "session");
		modal.setCategory("all");

		// Typing & Backspace
		modal.handleKey("b");
		modal.handleKey("t");
		modal.handleKey("w");
		assert.equal(modal.query, "btw");
		assert.equal(modal.getSelectedEntry()?.id, "btw");

		modal.handleKey("\x7f"); // Backspace
		assert.equal(modal.query, "bt");

		// Ctrl+U clears query
		modal.handleKey("\x15");
		assert.equal(modal.query, "");
		assert.equal(modal.cursor, 0);

		// Down / Ctrl+N and Up / Ctrl+P navigation
		modal.handleKey("\x1b[B"); // Down
		assert.equal(modal.selectedIndex, 1);
		modal.handleKey("\x0e"); // Ctrl+N
		assert.equal(modal.selectedIndex, 2);
		modal.handleKey("\x10"); // Ctrl+P
		assert.equal(modal.selectedIndex, 1);
		modal.handleKey("\x1b[A"); // Up
		assert.equal(modal.selectedIndex, 0);

		// Enter executes selected & closes
		const exec = modal.handleKey("\r");
		assert.equal(exec.handled, true);
		assert.equal(exec.closed, true);
		assert.equal(exec.executed?.id, "review");
		assert.equal(modal.isOpen, false);
		assert.deepEqual(ran, ["review"]);

		// Esc closes without executing
		modal.open();
		const esc = modal.handleKey("\x1b");
		assert.equal(esc.handled, true);
		assert.equal(esc.closed, true);
		assert.equal(esc.executed, undefined);
		assert.equal(modal.isOpen, false);
	});

	it("renders adaptive ANSI modal with zero forced RGB backgrounds and working mouse hitRegions", () => {
		const ran: string[] = [];
		const registry = new ViewSwitcherRegistry().registerMany(
			createDefaultViewEntries({
				kanban: () => {
					ran.push("kanban");
				},
				isActive: (id) => id === "review",
			}),
		);
		const modal = new ViewSwitcherModalController(registry);
		modal.open();

		const { lines, hitRegions } = modal.render(76, 14);
		assert.equal(lines.length, 14);

		// Zero forced RGB/256 backgrounds
		for (const line of lines) {
			assert.equal(line.includes("48;2;"), false, "must not contain forced RGB background");
			assert.equal(line.includes("48;5;"), false, "must not contain forced 256-color background");
		}

		// Click "Views" category pill
		const viewsPill = hitRegions.find(
			(r) => r.action.type === "select_category" && r.action.category === "view",
		);
		assert.ok(viewsPill, "should have clickable Views category pill");
		modal.handleMouseClick(viewsPill.x, viewsPill.y, hitRegions);
		assert.equal(modal.categoryFilter, "view");

		// Re-render and click the kanban row
		const rerender = modal.render(76, 14);
		const kanbanRow = rerender.hitRegions.find(
			(r) => r.action.type === "select_row" && r.action.entryId === "kanban",
		);
		assert.ok(kanbanRow, "should have clickable kanban row");
		const clickRes = modal.handleMouseClick(kanbanRow.x, kanbanRow.y, rerender.hitRegions);
		assert.equal(clickRes.executed?.id, "kanban");
		assert.equal(modal.isOpen, false);
		assert.deepEqual(ran, ["kanban"]);
	});
});

describe("ViewOverlayHost", () => {
	it("manages overlay stack and swappable [4] output mode with clean Esc unwinding", () => {
		const events: string[] = [];
		const host = new ViewOverlayHost();

		assert.equal(host.formatActiveViewBadge(), "");

		host.setOutputMode({
			id: "diff-review",
			title: "Diff Review",
			badge: "Review",
			onExit: () => events.push("exit:diff-review"),
		});
		assert.equal(host.isOutputModeActive("diff-review"), true);
		assert.ok(host.formatActiveViewBadge().includes("[4:Review]"));

		host.pushOverlay({
			id: "btw",
			title: "BTW",
			onClose: () => events.push("close:btw"),
		});
		host.pushOverlay({
			id: "presets",
			title: "Presets",
			onClose: () => events.push("close:presets"),
		});
		assert.equal(host.getOverlays().length, 2);
		assert.equal(host.getTopOverlay()?.id, "presets");

		const badge = formatActiveViewBadge(host);
		assert.ok(badge.includes("[4:Review]"));
		assert.ok(badge.includes("[Presets]"));

		// Esc 1: closes top overlay ("presets")
		const esc1 = host.handleEscape();
		assert.deepEqual(esc1, { consumed: true, closedType: "overlay", closedId: "presets" });
		assert.equal(host.getTopOverlay()?.id, "btw");

		// Esc 2: closes remaining overlay ("btw")
		const esc2 = host.handleEscape();
		assert.deepEqual(esc2, { consumed: true, closedType: "overlay", closedId: "btw" });
		assert.equal(host.hasOverlay(), false);

		// Esc 3: exits active [4] output mode back to normal tabs
		const esc3 = host.handleEscape();
		assert.deepEqual(esc3, { consumed: true, closedType: "output-mode", closedId: "diff-review" });
		assert.equal(host.isOutputModeActive(), false);
		assert.equal(host.formatActiveViewBadge(), "");

		// Esc 4: nothing left to unwind
		const esc4 = host.handleEscape();
		assert.deepEqual(esc4, { consumed: false, closedType: "none" });

		assert.deepEqual(events, ["close:presets", "close:btw", "exit:diff-review"]);
	});

	it("supports replaceOverlay and clearOverlays", () => {
		const closed: string[] = [];
		const host = new ViewOverlayHost();
		host.pushOverlay({ id: "a", title: "A", onClose: () => closed.push("a") });
		host.replaceOverlay({ id: "b", title: "B", onClose: () => closed.push("b") });
		assert.deepEqual(closed, ["a"]);
		assert.equal(host.getTopOverlay()?.id, "b");

		host.pushOverlay({ id: "c", title: "C", onClose: () => closed.push("c") });
		host.clearOverlays();
		assert.equal(host.hasOverlay(), false);
		assert.deepEqual(closed, ["a", "c", "b"]);
	});

	it("calls onClose when pushOverlay replaces an existing overlay with the same id and dispatches handleKey/renderTopOverlay", () => {
		const closed: string[] = [];
		const keys: string[] = [];
		const host = new ViewOverlayHost();

		assert.equal(host.handleKey("x"), false);
		assert.equal(host.renderTopOverlay(40, 10), null);

		host.pushOverlay({
			id: "same",
			title: "First",
			onClose: () => closed.push("first"),
		});
		host.pushOverlay({
			id: "same",
			title: "Second",
			handleKey: (data) => {
				keys.push(data);
				return data === "y";
			},
			render: () => ["line1", "\x1b[2Jclean"],
			onClose: () => closed.push("second"),
		});

		assert.deepEqual(closed, ["first"]);
		assert.equal(host.getOverlays().length, 1);
		assert.equal(host.handleKey("y"), true);
		assert.equal(host.handleKey("n"), false);
		assert.deepEqual(keys, ["y", "n"]);
		assert.deepEqual(host.renderTopOverlay(40, 10), ["line1", "clean"]);
	});
});

describe("ViewSwitcher review hardening", () => {
	it("uses real getGlyphs(), never renders literal 'undefined', and enforces strict viewport bounds including 24x6", () => {
		const glyphs = getGlyphs();
		const registry = new ViewSwitcherRegistry().registerMany(
			createDefaultViewEntries({
				review: () => {},
				isActive: (id) => id === "review",
			}),
		);
		const modal = new ViewSwitcherModalController(registry);
		modal.open();

		const std = modal.render(76, 14);
		assert.equal(std.lines.length, 14);
		const strippedStd = std.lines.map(stripAnsi).join("\n");
		assert.equal(strippedStd.includes("undefined"), false);
		assert.ok(strippedStd.includes(glyphs.promptChevron));
		assert.ok(strippedStd.includes(glyphs.diamond));
		for (const line of std.lines) {
			assert.ok(visibleWidth(line) <= 76, `line exceeded width 76: ${visibleWidth(line)}`);
		}

		// Narrow 24x6 viewport: strict upper bounds, no out-of-bounds pills
		const narrow = modal.render(24, 6);
		assert.equal(narrow.lines.length, 6);
		for (const line of narrow.lines) {
			assert.ok(visibleWidth(line) <= 24, `narrow line exceeded width 24: ${visibleWidth(line)}`);
		}
		for (const region of narrow.hitRegions) {
			assert.ok(region.x >= 0 && region.x + region.width <= 24);
			assert.ok(region.y >= 0 && region.y + region.height <= 6);
		}
	});

	it("handles query('/'), rejects ///review and //foo, prefers exact slashCommand over earlier alias, and does not swallow unwired commands", async () => {
		const calls: string[] = [];
		const registry = new ViewSwitcherRegistry();
		registry.registerMany([
			{
				id: "first",
				title: "First",
				slashCommand: "/first",
				aliases: ["target"],
				category: "command",
				description: "Has alias matching later exact command",
				run: () => {
					calls.push("first");
				},
			},
			{
				id: "second",
				title: "Second",
				slashCommand: "/target",
				category: "command",
				description: "Exact command",
				run: () => {
					calls.push("second");
				},
			},
			{
				id: "no-slash",
				title: "No Slash",
				category: "view",
				description: "Entry without slash command",
				run: () => {},
			},
		]);

		// query("/") returns all entries that have a slashCommand
		const slashResults = registry.query("/");
		assert.equal(slashResults.length, 2);
		assert.ok(slashResults.every((r) => Boolean(r.entry.slashCommand)));

		// Reject multi-slash inputs
		assert.equal(parseSlashDispatch("///review"), null);
		assert.equal(parseSlashDispatch("//foo"), null);
		const multiRes = await dispatchSlashCommand("///target", registry);
		assert.equal(multiRes.handled, false);

		// Exact slashCommand beats earlier alias
		assert.equal(registry.findBySlashCommand("target")?.id, "second");
		const exactRes = await dispatchSlashCommand("/target", registry);
		assert.equal(exactRes.handled, true);
		assert.deepEqual(calls, ["second"]);

		// Unwired default entries must NOT swallow Pi commands like /presets
		const partialRegistry = new ViewSwitcherRegistry().registerMany(
			createDefaultViewEntries({
				review: () => {
					calls.push("review");
				},
			}),
		);
		const unwiredRes = await dispatchSlashCommand("/presets", partialRegistry);
		assert.equal(unwiredRes.handled, false);
		const wiredRes = await dispatchSlashCommand("/review", partialRegistry);
		assert.equal(wiredRes.handled, true);
	});

	it("supports list scrolling, close-button click with offsets, key consumption while open, Delete/Ctrl+W, error safety, and CSI sanitization", async () => {
		let shouldThrow = true;
		const registry = new ViewSwitcherRegistry().registerMany([
			...createDefaultViewEntries({
				review: () => {
					if (shouldThrow) throw new Error("boom");
				},
				kanban: async () => {
					throw new Error("async boom");
				},
			}),
			{
				id: "csi-test",
				title: "Bad\x1b[2JTitle",
				slashCommand: "/bad\x1b[31;1m\x1b[2Jcmd",
				category: "tool",
				description: "Desc\x1b[H\x1b[2Jhere",
				run: () => {},
			},
		]);

		const modal = new ViewSwitcherModalController(registry);
		modal.open();

		// Unknown/non-actionable keys are consumed while open
		const unknownRes = modal.handleKey("\x1b[15~"); // F5
		assert.equal(unknownRes.handled, true);
		assert.equal(modal.isOpen, true);

		// Delete and Ctrl+W editing
		modal.handleKey("a");
		modal.handleKey("b");
		modal.handleKey(" ");
		modal.handleKey("c");
		modal.handleKey("d");
		modal.handleKey("\x1b[D"); // Left -> before 'd'
		modal.handleKey("\x1b[3~"); // Delete 'd'
		assert.equal(modal.query, "ab c");
		modal.handleKey("\x17"); // Ctrl+W deletes 'c'
		assert.equal(modal.query, "ab ");
		modal.handleKey("\x15"); // Ctrl+U clears

		// List scrolling on small height (height 7 -> listHeight 2)
		modal.render(60, 7);
		modal.handleKey("\x1b[B");
		modal.handleKey("\x1b[B");
		modal.handleKey("\x1b[B");
		assert.equal(modal.selectedIndex, 3);
		assert.ok(modal.scrollOffset > 0);

		// Close-button click with xOffset/yOffset
		const withOffset = modal.render(60, 10, { xOffset: 10, yOffset: 5 });
		const closeRegion = withOffset.hitRegions.find((r) => r.action.type === "close");
		assert.ok(closeRegion, "close button hit region should be emitted");
		assert.equal(closeRegion.y, 5);
		assert.ok(closeRegion.x >= 10);
		const closeClick = modal.handleMouseClick(closeRegion.x, closeRegion.y, withOffset.hitRegions);
		assert.equal(closeClick.closed, true);
		assert.equal(modal.isOpen, false);

		// Sync throw safety: does not crash and does not record MRU
		modal.open("review");
		const syncErrRes = modal.handleKey("\r");
		assert.equal(syncErrRes.handled, true);
		assert.equal(syncErrRes.closed, true);
		assert.ok(syncErrRes.error instanceof Error);
		assert.equal(registry.getMruOrder().includes("review"), false);

		// Async rejection safety: does not cause unhandled rejection
		modal.open("kanban");
		const asyncErrRes = modal.handleKey("\r");
		assert.equal(asyncErrRes.handled, true);
		assert.ok(asyncErrRes.promise);
		await asyncErrRes.promise;
		assert.equal(registry.getMruOrder().includes("kanban"), false);

		// CSI escape sanitization in modal render and formatActiveViewBadge
		modal.open("Bad");
		const csiRender = modal.render(80, 10);
		const joined = csiRender.lines.join("\n");
		assert.equal(joined.includes("\x1b[2J"), false);
		assert.equal(joined.includes("\x1b[H"), false);

		const host = new ViewOverlayHost();
		host.setOutputMode({ id: "m", title: "Mode", badge: "Rev\x1b[2Jiew" });
		host.pushOverlay({ id: "o", title: "Ov\x1b[Hlay" });
		const badge = host.formatActiveViewBadge();
		assert.equal(badge.includes("\x1b[2J"), false);
		assert.equal(badge.includes("\x1b[H"), false);
	});
});
