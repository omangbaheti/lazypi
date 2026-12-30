# ADR 0001: Terminal-Native ANSI, Cross-Terminal Glyphs & Key Decoding

- **Status:** Accepted
- **Modules:** `extensions/lazypi/ansi.ts`, `extensions/lazypi/terminal.ts`, `extensions/lazypi/key-match.ts`, `extensions/lazypi/prompt-input.ts`, `extensions/lazypi/raw-highlight.ts`, `extensions/lazypi/quota-view.ts`, `extensions/lazypi/skill-groups.ts`

## Context
LazyPi renders inside diverse terminal emulators (Alacritty, Ghostty, Kitty, WezTerm, iTerm2, Foot, tmux, Windows Terminal/ConPTY, and WSL) with arbitrary dark, light, or transparent user themes. Hardcoded RGB backgrounds clash with custom themes, non-SGR escape sequences corrupt box borders, Windows Terminal falls back to blurry/double-width Segoe UI Symbol or Emoji glyphs for several Unicode symbols, and modern keyboard protocols (Kitty CSI-u and xterm `modifyOtherKeys`) emit distinct sequences for shifted keys and key-release events.

## Decisions
1. **Adaptive terminal-native ANSI palette:**
   - Never paint hardcoded black or arbitrary RGB background slabs; inherit the terminal's default foreground/background and map semantic accents to standard ANSI color slots (including the 12-color skill-group palette).
   - Strip forced RGB/256 background sequences (standalone `48;2;...m`, `48;5;...m`, colon `48:2:...m`, and compound SGR) from external output while keeping foreground colors intact.
   - The only intentional background tints are Pi theme-derived subtle green/red diff rows (brightened on dark themes or richer on light themes for the hovered cursor row) and subtle blue tool-output blocks; both must re-apply background after any internal SGR reset and terminate with `\x1b[0m` so tints never bleed past the row or split-pane boundary.
   - Selected rows use inverse+bold and must re-apply inverse+bold after any embedded `\x1b[0m` (e.g. from `truncateToWidth`) so the bar never breaks mid-row.
   - Modal backdrops are desaturated and dimmed with `\x1b[2;90m`, stripping all colors, highlights, diff backgrounds, and cursor markers.
   - Sanitize external/terminal lines by stripping raw `\r`, dangerous C0 controls, and non-SGR CSI/OSC/APC/DCS/PM escapes while preserving valid SGR sequences and Pi's cursor marker (`\x1b_pi:c\x07`).
2. **Cross-terminal glyph sets & WSL paths:**
   - Keep Kitty, Alacritty, Ghostty, WezTerm, and iTerm2 output byte-identical to LazyPi's default Unicode theme.
   - Activate `WT_SAFE_GLYPHS` only when Windows Terminal is detected (including WSL with forwarded `WT_SESSION` / `WT_PROFILE_ID`), never inside Kitty/Alacritty/Ghostty/WezTerm/iTerm2 or remote SSH sessions unless forced. Every glyph in `WT_SAFE_GLYPHS` is chosen to render natively in 1 column across Cascadia Mono/Code, JetBrainsMono Nerd Font, Consolas, and Courier New without Segoe UI Symbol/Emoji fallback.
   - Normalize Windows drive paths (`C:\Users\...`) and WSL UNC paths (`\\wsl.localhost\...`, `\\wsl$\...`) to POSIX WSL paths on Linux/WSL while leaving native POSIX paths untouched.
3. **Keyboard protocol & Unicode input invariants:**
   - Ignore Kitty Keyboard Protocol key-release events (event type `:3`) across all controllers.
   - In `key-match.ts`, check `Shift+J` / `Shift+K` before lowercase `j` / `k` because Kitty `\x1b[106;2u` decodes printable text as `"j"`.
   - Accept only unmodified or Shift-only printable codepoints (excluding Ctrl/Alt/Super) from Kitty CSI-u, xterm `modifyOtherKeys`, and plain UTF-8.
   - Step cursor movement and deletion by full Unicode code points so surrogate pairs (e.g. emoji) are never split.
   - Handle stateful multi-chunk bracketed paste (`\x1b[200~...\x1b[201~`), normalizing CRLF/CR for ConPTY/WSL and stripping embedded escape/C0 sequences.
   - Support `Ctrl+Enter` alongside `Alt+Enter` for follow-up queueing because Windows Terminal intercepts `Alt+Enter` for fullscreen.
4. **Right-edge status-bar alignment:**
   - Place the 5-hour quota reset countdown beside the `5h` label (e.g. `AGY 5h (4h 23m) ███████░ 85%`) so the quota fill bar aligns column-for-column directly beneath the stacked Context fill bar at the right edge.

## Consequences
- Any new renderer or modal must run external text through `sanitizeTerminalLine` / `stripForcedBg` and avoid hardcoded background fills.
- Any key handler adding Vim/letter bindings must decode through the shared key helpers and ignore `:3` release events.
