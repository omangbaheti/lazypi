# LazyPi

LazyPi is a lazygit-inspired multi-pane TUI workbench extension for Pi that unifies thread navigation, turn-level checkpoints, diffs, context inspection, and skill/preset management.

## Language

### Conversation & Branching

**Thread**:
A single Pi conversation session tracked in LazyPi's `[1] Threads` tree, scoped to a project directory or global view.
_Avoid_: Chat, window, tab (when referring to a conversation)

**Checkpoint**:
A pseudo-commit milestone representing one user prompt and its corresponding assistant turn (including tool calls and file diffs), addressable as `c01`, `c02`, etc.
_Avoid_: Turn snapshot, commit (without qualifier)

**Fork**:
A new thread branched from a specific checkpoint of an existing thread, inheriting its conversation history up to that point (optionally in an isolated Git worktree).
_Avoid_: Clone, handoff

**Subagent**:
A child Pi session spawned by a parent thread to execute a delegated task, displayed nested under its parent thread.
_Avoid_: Worker tab, background thread

**Handoff**:
A fresh sibling thread seeded with a distilled summary of a prior thread or checkpoint rather than copying its full conversation history.
_Avoid_: Fork, copy, resume

### Workspace Surfaces

**Pane**:
One of LazyPi's primary layout regions (`[1] Threads`, `[2] Checkpoints`, `[3] Skills`, `[4] Output`).
_Avoid_: Panel, frame, split

**Sub-tab**:
A selectable view nested inside a Pane's header bar (for example `Transcript`, `Diff`, `Context` inside `[4]`, or `Skills`, `Plugins`, `MCP` inside `[3]`).
_Avoid_: Mode, page

**Zen Mode**:
A full-width layout state inside LazyPi that collapses sidebar panes `[1]`–`[3]` while keeping output and the prompt box active.
_Avoid_: Focus mode, distraction-free mode

### Configuration & Extensions

**Preset**:
A named, reusable bundle of model, thinking level, prompt instructions, 3-state skills, tools, and MCP servers stored at project or global scope.
_Avoid_: Profile, template, agent config

**Skill State**:
The visibility and injection level of a skill in a scope or preset: `Off` (hidden), `Visible` (discoverable in catalog), or `On` (directly injected).
_Avoid_: Enabled/disabled toggle
