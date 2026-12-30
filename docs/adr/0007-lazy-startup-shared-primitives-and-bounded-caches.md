# ADR 0007: Lazy Startup Loading, Shared Primitives & Byte-Bounded Caches

- **Status:** Accepted
- **Modules:** `extensions/lazypi/index.ts`, `extensions/lazypi/host-overlay.ts`, `extensions/lazypi/host-services.ts`, `extensions/lazypi/host-threads.ts`, `extensions/lazypi/taskboard-hub.ts`, `extensions/lazypi/workspace-view.ts`, `extensions/lazypi/workspace-keys.ts`, `extensions/lazypi/workspace-mouse.ts`, `extensions/lazypi/workspace-render.ts`, `extensions/lazypi/fs-utils.ts`, `extensions/lazypi/text-utils.ts`, `extensions/lazypi/ui-kit.ts`

## Context
Eagerly importing all 49 value modules from `index.ts` and eagerly instantiating all 8 modal controllers in `TaskboardHub` added >1.1s cold-start latency and ~175 MB RSS / ~58 MB heap before the user opened a single modal. Separately, unbounded caches (`highlightBlockCache` keyed by raw 200 KB strings, deep-copied checkpoint snapshots in `TranscriptSectionCache`, unbounded `fastSessionScanCache` / `fallbackSkillCache`) could consume 160–250 MB of peak RAM in long sessions, and duplicating file I/O, text/range parsing, and modal input loops across views bloated maintenance overhead.

## Decisions
1. **Dynamic lazy loading & on-demand controller instantiation:**
   - Keep `index.ts` a thin entry point that uses type-only imports and dynamic `await import(...)` loaders inside `host-services.ts` and `host-threads.ts` for on-demand subsystems (`workflows`, `workflows-runtime`, `org-kanban`, `emacs-ipc`, `handoff`, `quota-tracker`, `remote-herdr`, `preset-apply`, `btw-session`, `context-treemap`, `threads`, `forks`, `workspace-view`).
   - Instantiate modal controllers in `TaskboardHub` and `PresetsModalController` in `LazyPiWorkspaceView` lazily on first open/access via guarded getters rather than in constructors; never read Org files or compute diff files at startup.
   - Track background `refreshAll` work with a monotonic generation token and cancel timers/`setImmediate` hooks during `session_shutdown` so no background writes outlive shutdown.
2. **Cohesive module splits & shared foundation primitives:**
   - Split `LazyPiWorkspaceView` into a facade (`workspace-view.ts`) plus `workspace-keys.ts`, `workspace-mouse.ts`, and `workspace-render.ts`; split host wiring into `index.ts`, `host-overlay.ts`, `host-services.ts`, and `host-threads.ts`.
   - Centralize atomic/BOM/CRLF/JSON file I/O and byte-bounded `LruCache` in `fs-utils.ts`; YAML frontmatter, XML escaping, FNV-1a hashing, ignored-range scanning, span splicing, slugification, and fuzzy scoring in `text-utils.ts`; Kitty-safe `TextFieldState`/`handleTextFieldKey`, `HitRegistry`, `ensureScrollVisible`, ASCII-fast-path `fitCell`, and `compositeCenteredModal` in `ui-kit.ts`.
   - Keep all TypeScript modules Node v24 strip-only compatible (no `enum` or constructor parameter properties).
3. **Byte-bounded caches & per-frame CPU guards:**
   - Key render caches by compact hashes (`hashDualFnv1a`) rather than raw source strings, and enforce explicit entry + byte budgets via `LruCache` (`raw-highlight.ts` 64 entries / 4 MB, `markdown.ts` 80 / 4 MB, `transcript-renderer.ts` 64 / 6 MB with zero-allocation `fingerprintCheckpoint`, `diff-view.ts` 16 / 2 MB, `extensions-pane.ts` 32 / 2 MB, `presets-modal.ts` 32 / 256 KB cleared on close, `threads.ts` 2,000 entries, `diff-review.ts` 32-entry highlight & split-row memoization, `context-treemap.ts` 1-slot reference memoization).
   - Short-circuit `renderWorkspace()` before rendering workspace rails whenever full-screen Diff Review is active; avoid per-read `structuredClone` in `persistence.ts` and per-emit deep clones in `IterationLoopRunner.getState()`.

## Consequences
- New optional views, overlays, or background services must be loaded lazily via `host-services.ts` / `TaskboardHub` getters rather than added as eager top-level value imports in `index.ts`.
- Any new in-memory cache storing rendered lines, file contents, or session records must use `LruCache` with explicit entry and/or byte caps and never retain raw large source buffers as map keys.
