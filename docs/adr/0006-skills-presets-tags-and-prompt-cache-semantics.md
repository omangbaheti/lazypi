# ADR 0006: Skills, Presets, Tag Injection, Autocomplete & Cache Telemetry

- **Status:** Accepted
- **Modules:** `extensions/lazypi/supi-skills-store.ts`, `extensions/lazypi/extensions-manager.ts`, `extensions/lazypi/skill-groups.ts`, `extensions/lazypi/skill-tags.ts`, `extensions/lazypi/mcp-store.ts`, `extensions/lazypi/presets-store.ts`, `extensions/lazypi/preset-apply.ts`, `extensions/lazypi/thread-tags.ts`, `extensions/lazypi/handoff.ts`, `extensions/lazypi/fuzzy-commands.ts`, `extensions/lazypi/file-search.ts`, `extensions/lazypi/cache-telemetry.ts`, `extensions/lazypi/context-treemap.ts`, `extensions/lazypi/quota-tracker.ts`, `extensions/lazypi/workflows.ts`

## Context
LazyPi integrates Pi's skill system, SuPi config format, MCP configuration, subagent presets, inline prompt tags (`@skill:`, `@thread:`, `@recall:`, `@handoff`, `@<preset>`, `@c01`), fuzzy autocomplete, prompt-cache diagnostics, provider quota tracking, and DAG workflow orchestration. Several subtle precedence, idempotency, and UX contracts must remain consistent across modules.

## Decisions
1. **SuPi v2 skill states, groups & MCP precedence:**
   - Enforce SuPi v2 skill states live in `before_agent_start` (`enabled` = auto-invocation on, `model-disabled` = `disableModelInvocation: true` manual-only, `disabled` = excluded from prompt), with project overriding global and legacy v1 boolean map compatibility.
   - Persist SuPi and MCP config updates via atomic read-modify-write preserving all unrelated sections, credentials, headers, and line endings; project-scope edits to globally defined MCP servers write clean override-only entries.
   - Follow Pi's MCP tool exposure precedence: `exact tool name > first matching * pattern > server default exposure`, and normalize namespaces as `mcp__<server>`.
   - Resolve skill groups deterministically by priority: (1) `lazypi.json` `skillGroups` override, (2) SKILL.md frontmatter `group`/`category`/`pack`, (3) `.skill-lock.json` source repo, (4) Pi package name, (5) nested directory `skills/<group>/<skill>/SKILL.md`, (6) router pack discovery (`ask-<pack>`, `<pack>-root`), (7) project/domain fallback.
2. **Subagent presets & reversible in-place apply:**
   - Match `@earendil-works/pi-ai`'s sparse `thinkingLevelMap` semantics: standard levels (`off..high`) are supported unless explicitly `null`, while `xhigh`/`max` are opt-in when present; unknown/offline models expose all 7 levels; clamping walks downward to the nearest supported tier.
   - Keep directly injected `skills` (`on`) and catalog-only `visibleSkills` (`visible`) disjoint (`on` wins on overlap).
   - In-place preset application preserves the original pre-override baseline snapshot across multiple sequential applies so `--revert` always restores the session's initial state.
   - Strip already-injected `<skill>...</skill>` bodies before scanning prompts for `@<preset>` mentions so prose inside `SKILL.md` never triggers a preset.
3. **Inline tag parsing, injection & handoff budgeting:**
   - Ignore `@skill:`, `@thread:`, `@recall:`, `@handoff`, and `@<preset>` tokens inside fenced code blocks (including nested backtick/`~~~` fences), inline code spans, existing XML blocks (`<skill>`, `<thread_ref>`, `<handoff_context>`), emails, URLs, and filenames with extensions.
   - `@skill:<name>` injects Pi-native `<skill name="..." location="...">` blocks on the fly (including `model-disabled` and `disabled` skills) without mutating saved SuPi config; unknown/unreadable skills stay untouched and never throw.
   - `@thread:<slug>` / `@recall:<slug>` inject compact `<thread_ref>` pointer blocks rather than dumping raw JSONL into context; suppress duplicate `@skill:recall` condensation when `@recall:` already implies it.
   - Handoff distillation reconstructs the active `parentId` leaf branch (excluding abandoned `/branch` entries) and allocates token budget by priority: always keep Header + Next Goal + Last State + Open Issues first, then fill with Touched Files, Key Decisions, and User History.
4. **Fuzzy autocomplete scoping & non-starvation:**
   - Once the user has typed a complete known base command followed by whitespace (e.g. `/hunk `, `/mcp login `), scope completions exclusively to its sub-commands/arguments—never suggest the bare parent command, which would strip typed arguments on Enter.
   - In Pi's native editor, close the completion popup once an exact sub-command is already fully typed so Enter submits instead of re-accepting completion.
   - Balance bare `@` suggestions across files/folders, presets, and skills so one large category never starves the others; keep path-prefixed queries (`@./`, `@~/`, `@dir/`) file-scoped and `@c01` checkpoint-prioritized; only match descriptions on contiguous substrings to avoid noisy scattered hits.
5. **Prompt-cache telemetry, context scaling, quota routing & workflow DAGs:**
   - Estimate cache USD savings from the turn's uncached input rate first, falling back to standard 1.25x 5m cache-write and 0.1x cache-read multipliers; never false-alarm on cold starts or non-caching providers.
   - Scale `[4] Context` bars against the full context window in root Window mode, total used tokens in root Used mode, and child sum when drilled in; surface significant provider-reported vs char-estimated deltas honestly as an Overhead block.
   - Route active-session 5h quota lookup by harness/provider before model name (e.g. Claude running via Antigravity maps to `antigravity`'s 3P bucket, distinct from its Gemini bucket).
   - Validate workflow DAGs with Kahn's algorithm for acyclicity, require every `retryTargetNodeId` to be an ancestor (or self), isolate callback failures so sibling nodes and `Promise.race` never crash, and group loopback rails by target ancestor in the 2D graph canvas.

## Consequences
- Prompt tag parsers must remain idempotent across overlay submission and Pi's `input` hook so tags are never double-expanded.
- Any change to autocomplete ranking must preserve bare-`@` category non-starvation and argument-preservation on Enter.
