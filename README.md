# lazypi

A lazygit-inspired TUI frontend plugin for [Pi](https://pi.dev) with pseudo-commit checkpoints, continuous scrollable transcript sync, a collapsible live Skills & Plugins manager, in-plugin Zen Mode (collapses sidebar panels `[1]`, `[2]`, `[3]` into a clean `open-tui`-style layout), fuzzy `/` command & model completion, persistent session state, and vim + mouse controls.

## Features

- **Pseudo-commit Checkpoints (`[2] Checkpoints - Code - Pin`)**: Automatically turns each prompt/response turn into a clean lazygit-style 1-line checkpoint (`c01`, `c02`, ... + title) with `Checkpoints / Code / Pin` sub-tabs in the panel headline.
- **Continuous Scrollable Transcript & Two-Panel Diff (`[4] Transcript - Diff - Tools - Thinking`)**: The `Transcript` tab renders the full conversation continuously across all checkpoints (`j`/`k` line scroll, `Shift+J`/`Shift+K` full-page scroll with key-hold support) with bidirectional sync to `[2] Checkpoints`. The `Diff` tab splits into two side-by-side panels — a **Files** list on the left (`j`/`k` to pick a file, `Enter` to focus the diff) and the selected file's **Diff** viewer on the right (`Esc` returns to the Files list, `s` toggles All vs Checkpoint scope). All panels are width-resizable via `Shift+[` and `Shift+]`.
- **Lightweight LLM `checkpoint` Tool**: Registers a zero-friction `checkpoint(title, summary?, pin?)` tool so the model can stamp clean commit-style milestone titles without interrupting actual work.
- **SuPi-Compatible Scoped Skills & Plugins Manager (`[3] Skills - Plugins`)**: Persists skill states directly to SuPi v2 config files for **Project** (`.pi/supi/config.json`) and **Global** (`~/.pi/agent/supi/config.json`) scopes. Pressing `Enter` cycles a skill through all states (`● Enabled → ◐ Model-off → ○ Disabled → ● Enabled`), `t` switches Project/Global scope, `u` unsets an override back to inherit, and `s` switches between **Alphabetical (`A-Z`)** and **By Group (`Group`)** sorting. Extensible skill groups are auto-discovered (from `SKILL.md` frontmatter `group:`, `.skill-lock.json` repos, Pi packages, router skills, or nested folders) and each group is distinctly color-coded. Collapsing (`b`) frees space for checkpoints; uncollapsing refreshes automatically.
- **Zen Mode (`z` or `Ctrl+\`)**: Stays inside `lazypi` while collapsing sidebar panels `[1]`, `[2]`, and `[3]` into a full-width `open-tui`-style layout (compact header + full-width scrollable transcript/diff/tools/thinking + bottom prompt box). Pressing `z`, `Ctrl+\`, or `1`/`2`/`3` brings the sidebar back and refreshes all panels.
- **Fuzzy `/` Command & Model Finder**: Works in both LazyPi's persistent bottom prompt box and Pi's native/open-tui editor (via `addAutocompleteProvider`). Typing `/neo` immediately suggests `/model gemini-4-neon`; `/zen` suggests `/lazypi zen`; `/diag` suggests `/skill:diagnosing-bugs`; `@c05` attaches a checkpoint reference.
- **Full Session Persistence**: Reconstructs checkpoints, diffs, tool calls, thinking traces, pins, and layout state on `session_start` / resume (`pi -c`, `pi -r`, `/reload`), and saves preferences + skill/plugin toggles in `~/.pi/agent/lazypi.json`.
- **Vim-First + Mouse Compatible**: Full vim bindings (`1-4`, `j/k`, `h/l`, `g/G`, `[/]`, `m`, `b`, `z`, `i`, `Esc`, `Ctrl+P`, `?`) plus mouse clicks and scroll wheel support in Pi fullscreen mode (`tuiMode: "fullscreen"`).

## Quick Start

Try `lazypi` immediately on any session:

```bash
pi -e /home/nyx/Repositories/pi-frontend
```

For full mouse click and scroll-wheel support, run Pi with `"tuiMode": "fullscreen"` in your Pi settings.

To load `lazypi` permanently, add `"/home/nyx/Repositories/pi-frontend"` to `packages` in `~/.pi/agent/settings.json` (or your Home Manager Pi configuration), or run:

```bash
pi install /home/nyx/Repositories/pi-frontend
```

## Keybindings & Mouse

| Key / Mouse | Action |
| --- | --- |
| `1` `2` `3` `4` / click pane | Focus Session, Checkpoints, Skills & Plugins, or Output |
| `j` / `k` / scroll wheel | Navigate checkpoints in `[2]`, files in `Diff` left panel, cursor in `[3]`, or scroll output |
| `Shift+J` / `Shift+K` | Scroll full pages down / up in `Transcript` or `Diff` (hold to keep scrolling) |
| `[` / `]` / `h` / `l` / click tab | Switch sub-tabs in the active panel (`Checkpoints/Code/Pin`, `Skills/Plugins`, `Transcript/Diff/Tools/Thinking`) |
| `Shift+[` / `Shift+]` (`{` / `}`) | Resize panel width (outer sidebar width, or Diff left/right split width) |
| `Enter` / `Esc` (in `Diff`) | `Enter` focuses the right diff viewer; `Esc` returns focus to the left file list (`s` toggles All vs Checkpoint) |
| `m` | Pin / unpin selected checkpoint (`★`) |
| `g` / `G` | Top / snap back to live streaming checkpoint |
| `b` / `Ctrl+B` / click `[3]` header | Collapse / expand `[3] Skills & Plugins` (auto-refreshes) |
| `z` / `Ctrl+\` / click `[z Sidebar]` | Toggle **Zen Mode** (collapses `[1]`, `[2]`, `[3]` into a full-width `open-tui`-style layout inside LazyPi) |
| `Enter` / `Space` / click `●` | In `[3] Skills`: cycle skill state (`Enabled → Model-off → Disabled`). In `[3] Plugins`: toggle live |
| `t` / `s` / `u` (in `[3] Skills`) | `t` switch Project/Global SuPi scope · `s` toggle Group/A-Z sort · `u` unset override |
| `/` | Fuzzy filter in `[3]`, or open fuzzy `/` command finder from NAV |
| `i` / click prompt / `Esc` | Focus persistent bottom prompt / return to NAV |
| `Ctrl+P` | Fuzzy Checkpoint Quick-Jump modal |
| `R` | Refresh skills, plugins, git stats, and checkpoints |
| `?` | Show keybindings overlay |

## Commands

- `/lazypi` — Open LazyPi (exits Zen mode and refreshes)
- `/lazypi zen` — Toggle Zen mode
- `/lazypi skills` — Jump to Skills tab
- `/lazypi plugins` — Jump to Plugins tab
- `/lazypi checkpoints` — Focus Checkpoints rail
- `/lazypi reload` — Refresh skills, plugins, git status, and checkpoints

## Development

```bash
npm test
```
