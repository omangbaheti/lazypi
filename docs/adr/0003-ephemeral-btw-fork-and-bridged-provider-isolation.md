# ADR 0003: Ephemeral `/btw` Session Forking & Bridged Provider Isolation

- **Status:** Accepted
- **Modules:** `extensions/lazypi/btw-session.ts`, `extensions/lazypi/btw-overlay.ts`

## Context
`/btw` lets users ask side questions about the current conversation—including while the main agent is mid-turn streaming—without polluting the main conversation history, writing temporary files to disk, or interrupting the active turn. Two failure modes arise: (1) forking mid-turn can capture an assistant `toolCall` without a matching `toolResult`, which strict LLM APIs reject; (2) bridged closed-loop CLI/ACP providers (such as `antigravity` and `claude-code`) own their own tool loops and session bindings, so spawning a nested no-extensions `AgentSession` stalls on missing tools or collides with the live session's process binding.

## Decisions
1. **In-memory read-only fork:**
   - Fork the parent session's active branch via `SessionManager.inMemory(...)` with a fresh ephemeral session ID so zero disk writes occur and the parent session is never mutated.
   - Materialize to a real Pi session JSONL file in `sessionDir` only when the user explicitly promotes the side-chat to a forked thread (`Alt+F`).
2. **Dangling `toolCall` sanitization:**
   - Strip assistant `toolCall` blocks lacking a matching `toolResult` in the forked branch while maintaining a valid `parentId` chain, ensuring mid-turn `/btw` forks never send invalid message sequences to strict APIs.
3. **Bridged CLI/ACP provider isolation:**
   - Detect bridged closed-loop providers (`antigravity`, `claude-code`) and route `/btw` turns through isolated `streamSimple(..., { cacheRetention: "none" })` instead of a nested `AgentSession`.
   - Because ephemeral bridged calls start a fresh conversation and forward only the latest user prompt + system prompt, embed the bounded conversation digest and prior `/btw` turns in `systemPrompt` and signal the bridge to run an isolated ephemeral turn without mutating live session bindings.
4. **Background streaming semantics:**
   - Pressing `Esc` or switching modals hides/minimizes the `/btw` overlay without aborting an active background stream.
   - Only explicit `Ctrl+C` (while streaming) or hard app teardown (`dispose`) aborts an in-flight `/btw` stream, and aborting `/btw` must never abort the main agent.

## Consequences
- Any new closed-loop bridged provider added to Pi must be recognized by the bridged-provider check in `btw-session.ts`.
- `/btw` state resets automatically when switching to a different parent session ID.
