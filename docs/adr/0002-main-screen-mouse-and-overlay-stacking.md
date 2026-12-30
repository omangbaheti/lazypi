# ADR 0002: Main-Screen SGR Mouse Tracking & Overlay Stacking

- **Status:** Accepted
- **Modules:** `extensions/lazypi/mouse.ts`, `extensions/lazypi/index.ts`, `extensions/lazypi/ask-user-question.ts`, `extensions/lazypi/modals.ts`, `extensions/lazypi/btw-overlay.ts`, `extensions/lazypi/view-switcher.ts`, `extensions/lazypi/quota-view.ts`, `extensions/lazypi/remote-herdr.ts`, `extensions/lazypi/org-kanban-view.ts`

## Context
In Pi's default `TuiMainScreen` mode, Pi does not enable or parse SGR mouse reporting on its own. Additionally, LazyPi runs as a full-screen overlay inside Pi alongside built-in submenus (`/settings`, `/model`, `/tree`, `/resume`), other extension overlays (such as `@juicesharp/rpiv-ask-user-question`), and native shell execution (`!` / `!!`).

## Decisions
1. **Main-screen SGR mouse lifecycle:**
   - Enable SGR button-motion mouse tracking (`ENABLE_SGR_MOUSE`) only while LazyPi is mounted in non-fullscreen (`TuiMainScreen`) mode, and always write `DISABLE_SGR_MOUSE` on unmount, `session_shutdown`, and process `exit`; re-apply on `SIGCONT`.
   - Parse coalesced SGR (`\x1b[<btn;x;yM/m`) and legacy X10 (`\x1b[M...`) sequences in `TerminalMouseBridge`, translating them to `TuiMouseEvent` semantics matching `TuiAltScreen` (press, drag, release, synthesized click only when press & release share a cell, wheel).
2. **Panel-scoped drag selection:**
   - Drag text selection is clamped strictly to `sel.rect` so dragging across a pane never copies vertical box borders (`│`) or adjacent panel text.
   - Highlight active selections directly on rendered lines with terminal-native reverse video (`\x1b[7m...\x1b[27m`) and trim trailing blank rows from dragging into empty bottom padding.
3. **Overlay stacking, modal key isolation & hit-region priority:**
   - LazyPi stays mounted while enabled (including Zen mode and when Pi submenus open): Pi submenus mount into `editorContainer` and render inside LazyPi's framed modal, while higher extension overlays stack natively above LazyPi in `pi-tui`'s `overlayStack`.
   - Bottom-anchored extension overlays (such as `rpiv-ask-user-question`) reserve bottom rows and pass through clicks in that region while wheel events above the overlay still scroll LazyPi.
   - Integrate `@juicesharp/rpiv-ask-user-question` solely via its stable `rpiv:*` event bus contract and tool schema/result envelope with zero hard runtime package dependency.
   - Open modals consume all unrecognized/non-actionable keys so nothing leaks to underlying workspace panes.
   - Register base pane hit regions before interactive row/button regions and check later-added (more specific) hit regions first so specific controls always win.
   - `renderBoxPane` places `rightRich` as ` ${rightRich} ╮`, so hit-region X coordinates for right-border controls compute from `width - 2 - visibleWidth(rightRich)` and are emitted only when the label actually renders.
4. **Non-intercepting `user_bash` observation:**
   - Observe `!` / `!!` shell commands without returning an intercept result so other extensions (e.g. remote/SSH bash) continue to handle `user_bash` unimpeded.

## Consequences
- Failing to disable SGR mouse reporting on shutdown leaves the user's terminal emitting raw escape codes on mouse movement.
- Adding new overlays must preserve modal key isolation and never steal focus while an extension overlay or `ask-user-question` prompt is active.
