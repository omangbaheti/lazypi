# LazyPi Taskboard

## Backlog

- [x] **1. Hunk-wise Diff Review & Batch Comment Submission**
  - Add a review-first mode to `[4] Diff` inspired by `hunk` (`modem-dev/hunk`): navigate hunk-by-hunk (`]` / `[` or `j`/`k`), attach inline comments/notes to specific hunks or line ranges, and track pending review comments per file/session.
  - Provide a single action to batch-send all collected review comments (with file paths, hunk headers/line ranges, and snippets) into the prompt/agent in one structured message, then clear or mark them sent.

- [x] **2. Org-Agenda-Backed Kanban Board (UI + Agent Tool)**
  - Render a Kanban board view backed directly by Org-mode / `org-agenda` files (mapping Org TODO states like `TODO` / `IN-PROGRESS` / `WAIT` / `DONE`, priorities, tags, and headings to columns/cards) so the filesystem remains the single source of truth.
  - Expose an agent tool (e.g. list/create/move/update/comment cards) so Pi can read, triage, and update project tasks on the board autonomously.

- [x] **3. Uncluttered View Switcher / Command Dispatcher**
  - Support adding rich views (Diff Review, Org Kanban, future tools) without crowding the existing 4-pane header/tab bars.
  - Explore & pick an ergonomic entry pattern:
    - Emacs-style `M-x` / `Ctrl+P` fuzzy command & view launcher
    - Dedicated `/` slash commands (e.g. `/review`, `/kanban`)
    - Full-screen transient/modal overlays or swappable "mode" workspaces in `[4]`

- [x] **4. `@handoff` Sibling Thread Spawning**
  - Add an `@handoff` trigger (complementing `@recall:` / `@thread:`) that distills the current thread (or selected checkpoint) into a concise handoff context and spins up a clean **sibling thread** seeded with that summary, avoiding context bloat while keeping continuity.

- [x] **5. Remote LazyPi Session Management over Herdr**
  - Discover, monitor, attach to, and manage LazyPi/Pi sessions running on remote machines (SSH/VPS hosts) through Herdr directly from `[1] Threads`.
  - Surface host/machine grouping, live session status, and cross-machine spawn/attach/steer workflows alongside local threads.

- [x] **6. Emacs Companion for LazyPi**
  - Build an Emacs companion package (`lazypi.el`) that connects Emacs to a running LazyPi session (similar in spirit to `opencode.nvim` / `sidekick.nvim`).
  - Support sending active buffer, region/line-range, and Flymake/Flycheck diagnostics into LazyPi prompts, jumping from LazyPi diffs/files straight into Emacs buffers, and integrating with Org-agenda / Kanban workflows.

- [x] **7. `/btw` Ephemeral Side-Question Overlay**
  - Add a `/btw <question>` command to ask quick side-questions using the current thread's context without polluting the main conversation history or breaking prompt-cache continuity.
  - Render the response in a lightweight dismissible overlay/sidecard (usable even while the main turn is streaming), with an option to copy, continue the side-chat, or promote it into a forked thread.

- [x] **8. Looping, Software Factory & Agent Topologies/Workflows**
  - Explore autonomous iteration loops (e.g. Ralph-style goal/verification loops with stop criteria, budget caps, and fresh-context handoffs between iterations) and end-to-end "software factory" pipelines (spec/plan → worktree implementation → automated test/verification → adversarial review → merge).
  - Explore configurable multi-agent topologies and workflow setups (coordinator/hub-and-spoke, staged pipelines/DAGs, parallel fan-out/fan-in, reviewer/builder pairs, and Org-Kanban-driven dispatch) with visibility and controls inside LazyPi.

- [x] **9. Apply Preset to Current Session In-Place**
  - Allow applying an existing preset directly to the active Pi session (switching model, thinking level, prompt/system instructions, and skill/tool configuration in-place) instead of always spinning up a new subagent/session.
  - Expose an "Apply to current session" action in the `/presets` modal (and via slash command/shortcut), with clear feedback on any prompt-cache impact or reversible overrides.

- [x] **10. Provider / Harness Usage & Quota Left Tracking (Claude, Antigravity/AGY, Codex, etc.)**
  - Surface remaining quota / rate-limit headroom ("usage left" — session/5h/weekly windows, reset countdowns, and per-model/tier buckets) across connected harnesses and providers such as Claude Code, Antigravity (AGY), Codex/OpenAI, and other authenticated Pi providers.
  - Display a compact indicator in the LazyPi status bar / `[4] Context` pane (plus a detailed breakdown view or modal) with non-blocking background polling, graceful fallback when a provider doesn't expose quota APIs, and warnings before hitting limits.
