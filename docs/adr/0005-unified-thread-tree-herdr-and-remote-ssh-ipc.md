# ADR 0005: Unified Thread Tree, Herdr Leadership & Remote/Emacs IPC

- **Status:** Accepted
- **Modules:** `extensions/lazypi/threads.ts`, `extensions/lazypi/forks.ts`, `extensions/lazypi/herdr-bridge.ts`, `extensions/lazypi/remote-herdr.ts`, `extensions/lazypi/emacs-ipc.ts`, `emacs/lazypi.el`

## Context
LazyPi unifies Pi sessions, forked branches, delegated subagents, multi-pane Herdr splits, remote SSH Herdr hosts, and an optional Emacs companion into a single workspace experience. Large session files (>1MB) can stall TUI startup if read into strings, split panes would duplicate `[1] Threads` without coordination, and SSH/IPC integrations cross OS and security boundaries.

## Decisions
1. **Streaming JSONL scanning & thread-tree ownership:**
   - Stream large (`>512KB`) `.jsonl` session files in 256KB `Buffer` chunks using native `Buffer.includes()` pre-filtering so subagent links buried in the middle of multi-megabyte sessions are always discovered without allocating full-file strings; pair with a stat-validated disk index cache and periodic event-loop yields.
   - Group Git worktrees (`.worktrees/`, `.herdr/worktrees/`, `.herdr-worktrees/`, or `.git` gitdir pointers) back under their canonical repository root.
   - When a forked child session contains copied subagent tool-result entries from an ancestor, prefer the earliest-created parent session on equal `modifiedMs` so forks never steal their parent's subagents.
   - Keep the active thread's ancestor chain visible in Active view even if a parent was previously resolved, so parent-to-child hierarchy never breaks while inspecting a child.
   - Parallel fork creation (`createParallelForkSession`) and fresh thread creation write new Pi v3 session files directly to disk (updating `cwd` for worktrees and persisting `session_info`) without mutating the running Pi session.
2. **Deterministic Herdr `[1] Threads` tab leader & config sync:**
   - Elect one `[1] Threads` tab leader per Herdr tab so split panes share a single sidebar rather than duplicating `[1]`. Ignore plain shell panes; prefer non-subagent/shallowest panes (`main > fork > subagent`).
   - Connect to Herdr via the Unix socket path on Linux/macOS/WSL and via named pipe `\\.\pipe\<socketPath>` on Windows.
   - Spawn new Pi sessions in isolated 1-tab Herdr workspaces for instant in-place hotswapping, falling back to new tabs if `workspace.create` is unsupported.
   - Patch Herdr's `config.toml` idempotently to hide its collapsed outer sidebar and move its prefix from `ctrl+b` to `ctrl+space` only when no custom prefix is configured.
3. **Remote Herdr SSH security & interactivity:**
   - Parse `~/.ssh/config` while preserving each host's SSH config alias as `sshTarget` (skipping wildcard/negated `Host` patterns) so `ProxyJump`, `ProxyCommand`, and host-scoped SSH options remain effective.
   - Never pass `BatchMode=yes` on interactive `ssh -t` attach commands so passphrases and 2FA prompts work.
   - Transmit prompt text to remote hosts exclusively via stdin JSON payload—never shell-interpolated into command arguments.
4. **Emacs companion IPC:**
   - Serve bidirectional NDJSON JSON-RPC 2.0 over a per-session Unix domain socket registered under `~/.pi/agent/lazypi/ipc/*.json`, with `0o700` directory and `0o600` socket/registry permissions, atomic registry writes, and dead-PID stale session pruning.

## Consequences
- `threads.ts` changes must preserve buffer-chunked scanning and never regress to head/tail-only slicing.
- Remote SSH commands must keep prompt data strictly on stdin rather than argv.
