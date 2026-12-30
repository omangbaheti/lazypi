# ADR 0004: Checkpoints, Side-Effect-Free Git Tree Snapshots & Diff Highlighting

- **Status:** Accepted
- **Modules:** `extensions/lazypi/git.ts`, `extensions/lazypi/checkpoints.ts`, `extensions/lazypi/diff-review.ts`, `extensions/lazypi/diff-view.ts`, `extensions/lazypi/raw-highlight.ts`, `extensions/lazypi/markdown.ts`, `extensions/lazypi/transcript-renderer.ts`

## Context
Users inspect per-turn file changes even when the agent runs `git commit` mid-turn (which clears `git diff HEAD`) or runs shell commands inside `codemode`. Naive git diffing misses committed edits or mutates the user's index, while naive diff syntax highlighting breaks multiline strings/comments across deleted and added lines, and naive markdown/transcript caching thrashes during token-by-token streaming.

## Decisions
1. **Side-effect-free Git tree snapshots:**
   - Capture working-tree snapshots (tracked + staged + unstaged + non-ignored untracked files) using a temporary `GIT_INDEX_FILE` copied from the real index for fast stat-cache reuse, never mutating `.git/index`, refs, stashes, or the working tree.
   - Diff pre-turn and post-turn tree SHAs to obtain authoritative per-turn diffs that survive mid-turn commits while preserving non-empty diffs for files edited outside the git repository.
   - Fast-path git status via a single `git status --porcelain --branch -uall` subprocess: if clean, skip spawning `rev-parse` and `git diff HEAD`; on unborn branches (0 commits), fall back to `--cached` + unstaged diff; cap untracked file reads at `MAX_UNTRACKED_BYTES` and scan the first 4KB for NUL bytes to skip binaries without OOM.
2. **Truthful line numbers & checkpoint chronology:**
   - Checkpoints are ordered chronologically ascending (`c01`, `c02`, ...) matching transcript order, and `resolveCheckpointForkEntryId` uses the exact turn grouping as `loadFromSessionEntries` so live and replayed sessions resolve identically.
   - Never fabricate `1..N` line numbers when a target file is missing or deleted; omit line numbers instead. Support Pi's display-oriented numbered edit diff format (`+143 code`, `-143 old`, ` ...`) alongside standard unified `@@` hunks.
   - Skip git `\ No newline at end of file` markers without incrementing hunk line numbers, and strip a single leading `+`/`-`/space sigil when already present so diff views never render `+ +` or `- -`.
   - Separate the 1-char diff sign before wrapping continuation lines so wrapped lines align cleanly beneath code.
3. **Coherent per-hunk dual-stream syntax highlighting & raw output unpacking:**
   - Syntax-highlight each hunk's OLD stream (`ctx + del`) and NEW stream (`ctx + add`) independently so multiline comments/strings never bleed across deleted and added lines or unrelated hunks.
   - Pair contiguous deletions and additions side-by-side for split diff rendering while padding pure additions/deletions on the opposite side.
   - Unpack `codemode` output envelopes and `==> text 1/N <==` multi-section outputs, strip trailing `[N more lines...]` metadata before language/JSON sniffing, and preserve predominantly pre-styled ANSI output unless inspecting a source file with a known language.
4. **Streaming-safe LRU caches:**
   - Hash rendered markdown/transcript content with a dual-32-bit FNV-1a hash so equal-length edits with identical edges never collide.
   - Maintain a true LRU cache for completed messages separate from a single-slot streaming cache so rapid streaming token updates never evict completed checkpoints.
   - Auto-close unclosed fenced code blocks while streaming so syntax highlighting renders live.
   - Count active diff files without cloning diff records or line arrays because non-diff tabs query counts on every frame.

## Consequences
- Git snapshot operations must always clean up temporary index files and never execute commands that mutate `.git/index`.
- Any changes to checkpoint turn grouping must keep live event updaters and JSONL replay strictly in sync.
