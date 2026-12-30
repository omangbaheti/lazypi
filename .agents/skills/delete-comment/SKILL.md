---
name: delete-comment
description: Audit code comments in this repository, categorize each as Tautology, Stale, Excuse, or Decision Record, delete them (filing Excuses in tasks.org and moving Decision Records to docs/adr/), and tighten the ESLint comment ratchet. Use when asked to run /delete-comment, clean up comments, or lower .comment-ratchet.json.
---

# Delete Comment Audit & Ratchet Workflow

Repeat this process whenever auditing a file, directory, PR, or remaining entries in `.comment-ratchet.json`.

## 1. Scope & Inventory

Check current comment counts and any active ratchet ceilings:

```bash
npm run lint:comments:stats
cat .comment-ratchet.json
```

If the user supplied a path argument, limit the audit to that file or directory. Otherwise prioritize files listed in `.comment-ratchet.json`, or scan the whole codebase.

## 2. Categorize Every Comment in Context

Inspect every non-exempt comment alongside its surrounding implementation and classify it into exactly one category:

| Category | Definition | Required Action |
|---|---|---|
| **Tautology** | Repeats what is already obvious from the code, types, symbol names, or section structure (including banners and step-number narration). | Delete the comment. |
| **Stale** | References removed code, superseded behavior, dead ticket/item numbers, or outdated refactor notes. | Delete the comment. |
| **Excuse** | Rationalizes a hack, workaround, silent error swallow, timing race, brittle regex, or technical debt that should be fixed properly. | Delete the comment **and** file a `* TODO` card in `tasks.org` (Org-Kanban) with priority, tags, `:SOURCE:` property, and a concrete fix description. |
| **Decision Record** | Documents an important, non-obvious architectural, protocol, UX, platform, security, or invariant decision whose rationale would be lost if deleted. | Delete the comment **and** capture the context, decision, and consequences in `docs/adr/` (updating an existing domain ADR or adding the next numbered ADR and listing it in `docs/adr/README.md`). |

### Exempt Tooling Directives (Keep)
Do **not** delete required compiler/tool directives unless the underlying directive is itself dead:
- TypeScript / JS: `@ts-expect-error`, `@ts-ignore`, `@ts-nocheck`, `@ts-check`, `/// <reference ... />`, `eslint-disable*`, `eslint-enable*`, `globals`, `v8/c8/istanbul ignore`, shebangs (`#!`)
- Emacs Lisp: `lexical-binding` file header, `Author`/`Version`/`Package-Requires`/`Keywords`/`URL`/`License` metadata headers, `;;; Commentary:`, `;;; Code:`, `;;;###autoload`, `;;; <file> ends here`

## 3. Execute Actions

1. **Decision Records**: Add or update the relevant ADR in `docs/adr/` and ensure `docs/adr/README.md` stays indexed.
2. **Excuses**: Append actionable `* TODO [#A|#B|#C] ...` cards to `tasks.org` (group tightly related excuses in the same mechanism into one focused card instead of duplicating noise).
3. **Delete comments**: Remove all audited non-exempt comments cleanly without leaving double blank lines, trailing whitespace, or broken syntax.

## 4. Tighten the Ratchet & Verify

Run the ratchet updater and full verification inside `devenv`:

```bash
npm run lint:comments:ratchet
devenv shell -- npm run lint:comments
npm test
```

- `npm run lint:comments` runs ESLint (`lazypi/no-comments-ratchet` via `eslint.config.mjs`) on all TS/JS/MJS files and `scripts/ratchet-comments.mjs --check-elisp` on `emacs/*.el`.
- The ratchet never allows comment counts to rise and fails whenever counts drop until `npm run lint:comments:ratchet` lowers `.comment-ratchet.json`.
- If onboarding a brand-new legacy subtree incrementally, use `npm run lint:comments:init` once to snapshot its starting ceiling, then ratchet it down to zero in follow-up PRs.

## 5. Report

Summarize:
1. Counts by category (Tautology, Stale, Excuse, Decision Record, Exempt Directives).
2. ADRs created/updated under `docs/adr/`.
3. Excuse TODO cards filed in `tasks.org`.
4. Exact lines of code shed (before vs. after) and verification status (`lint:comments` + `npm test`).
