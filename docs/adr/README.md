# Architecture Decision Records

This directory captures non-obvious architectural, protocol, UX, and platform invariants extracted from code comments across LazyPi. Rather than repeating rationale inline in source files, add or update an ADR whenever introducing a non-obvious constraint.

| ADR | Title | Primary Modules |
|---|---|---|
| [0001](0001-terminal-native-ansi-and-glyph-compatibility.md) | Terminal-Native ANSI, Cross-Terminal Glyphs & Key Decoding | `ansi.ts`, `terminal.ts`, `key-match.ts`, `prompt-input.ts`, `raw-highlight.ts`, `quota-view.ts`, `skill-groups.ts` |
| [0002](0002-main-screen-mouse-and-overlay-stacking.md) | Main-Screen SGR Mouse Tracking & Overlay Stacking | `mouse.ts`, `index.ts`, `ask-user-question.ts`, `modals.ts`, `btw-overlay.ts`, `view-switcher.ts`, `quota-view.ts`, `remote-herdr.ts` |
| [0003](0003-ephemeral-btw-fork-and-bridged-provider-isolation.md) | Ephemeral `/btw` Session Forking & Bridged Provider Isolation | `btw-session.ts`, `btw-overlay.ts` |
| [0004](0004-checkpoints-git-tree-snapshots-and-diff-rendering.md) | Checkpoints, Side-Effect-Free Git Tree Snapshots & Diff Highlighting | `git.ts`, `checkpoints.ts`, `diff-review.ts`, `diff-view.ts`, `raw-highlight.ts`, `markdown.ts`, `transcript-renderer.ts` |
| [0005](0005-unified-thread-tree-herdr-and-remote-ssh-ipc.md) | Unified Thread Tree, Herdr Leadership & Remote/Emacs IPC | `threads.ts`, `forks.ts`, `herdr-bridge.ts`, `remote-herdr.ts`, `emacs-ipc.ts`, `emacs/lazypi.el` |
| [0006](0006-skills-presets-tags-and-prompt-cache-semantics.md) | Skills, Presets, Tag Injection, Autocomplete & Cache Telemetry | `supi-skills-store.ts`, `extensions-manager.ts`, `skill-groups.ts`, `skill-tags.ts`, `mcp-store.ts`, `presets-store.ts`, `preset-apply.ts`, `thread-tags.ts`, `handoff.ts`, `fuzzy-commands.ts`, `file-search.ts`, `cache-telemetry.ts`, `context-treemap.ts`, `quota-tracker.ts`, `workflows.ts` |
| [0007](0007-lazy-startup-shared-primitives-and-bounded-caches.md) | Lazy Startup Loading, Shared Primitives & Byte-Bounded Caches | `index.ts`, `host-*.ts`, `workspace-*.ts`, `taskboard-hub.ts`, `fs-utils.ts`, `text-utils.ts`, `ui-kit.ts` |
