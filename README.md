# lazypi

A lazygit-inspired TUI frontend plugin for [Pi](https://pi.dev) with pseudo-commit checkpoints, continuous scrollable transcript sync, a collapsible live Skills & Plugins manager, in-plugin Zen Mode (collapses sidebar panels `[1]`, `[2]`, `[3]` into a clean `open-tui`-style layout), fuzzy `/` command & model completion, persistent session state, and vim + mouse controls.

## Features

- **Pseudo-commit Checkpoints (`[2] Checkpoints - Code - Pin`)**: Automatically turns each prompt/response turn into a clean lazygit-style 1-line checkpoint (`c01`, `c02`, ... + title) with `Checkpoints / Code / Pin` sub-tabs in the panel headline.
- **Color-Coded Transcript, Two-Panel Diff & `ncdu` Context Bars (`[4] Transcript - Diff - Tools - Thinking - Context - Raw`)**: The `Transcript` tab renders the full conversation continuously across all checkpoints using Pi's native Markdown & syntax-highlighting theme (adapting to your terminal theme with zero forced backgrounds), with `j`/`k` line scroll, `Shift+J`/`Shift+K` full-page scroll (with key-hold support), and bidirectional sync to `[2] Checkpoints`. The `Diff` tab splits into two side-by-side panels — a **Files** list on the left (`j`/`k` to pick a file, `Enter` to focus the diff) showing all git working-tree & session changes (`M`, `A`, `D`, `R`, `?`), and the selected file's **Diff** viewer on the right (`Esc` returns to Files, `s` toggles All vs Checkpoint scope). All panels are width-resizable via `Shift+[` and `Shift+]`. The `Context` tab renders clean `ncdu`-style proportional usage bars showing **remaining Free Context** alongside everything consuming context (System Prompt & `AGENTS.md`, Skills Catalog by group, active Tool & MCP Schemas, Tool Calls/Results, Assistant, User Prompts, Thinking traces, Compaction summaries, Images, and framing overhead). Scrubbing checkpoints in `[2]` updates the bars per checkpoint so you can watch the free context bar shrink as prompts and tool results accumulate — move with `j`/`k` or mouse wheel, press `Enter` to open a category (or `/..` / `Esc` to go back up), and press `f` to toggle **Full Window** (default, with Free Context) vs **Used-only** scale.
- **Lightweight LLM `checkpoint` Tool**: Registers a zero-friction `checkpoint(title, summary?, pin?)` tool so the model can stamp clean commit-style milestone titles without interrupting actual work.
- **SuPi-Compatible Scoped Skills, Plugins & MCP Manager (`[3] Skills - Plugins - MCP`)**: Persists skill states directly to SuPi v2 config files for **Project** (`.pi/supi/config.json`) and **Global** (`~/.pi/agent/supi/config.json`) scopes. Pressing `Space` cycles a skill through all states (`● Visible → ◐ Model-off → ○ Disabled → ● Visible`), `Enter` focuses the right-hand `SKILL.md` reader (`j`/`k` and `Shift+J`/`Shift+K` scroll, `Esc` returns to `[3]`), `t` switches Project/Global scope, `u` unsets an override back to inherit, and `s` switches between **Alphabetical (`A-Z`)** and **By Group (`Group`)** sorting. Extensible skill groups are auto-discovered (from `SKILL.md` frontmatter `group:`, `.skill-lock.json` repos, Pi packages, router skills, or nested folders) and each group is distinctly color-coded. Collapsing (`b`) frees space for checkpoints; uncollapsing refreshes automatically.
- **Zen Mode (`z` or `Ctrl+\`)**: Stays inside `lazypi` while collapsing sidebar panels `[1]`, `[2]`, and `[3]` into a full-width `open-tui`-style layout (compact header + full-width scrollable transcript/diff/tools/thinking + bottom prompt box). Pressing `z`, `Ctrl+\`, or `1`/`2`/`3` brings the sidebar back and refreshes all panels.
- **Subagent Presets (`/presets`) & Unified `@` Fuzzy Finder**: Configure reusable named subagent presets (model, model-aware thinking level, skills, tools, and MCP servers) in a centered keyboard+mouse popup modal stored in `.pi/lazypi/presets.json` or `~/.pi/agent/lazypi-presets.json`. Typing `@` in the prompt box fuzzy-searches **both subagent presets (`[AGENT]`) and workspace files/folders (`[DIR]`/`[FILE]`)** together; submitting `@<preset-name>` injects its structured preset specification automatically.
- **Fuzzy `/` Command & Model Finder**: Works in both LazyPi's persistent bottom prompt box and Pi's native/open-tui editor (via `addAutocompleteProvider`). Typing `/neo` immediately suggests `/model gemini-4-neon`; `/zen` suggests `/lazypi zen`; `/pre` suggests `/presets`; `/diag` suggests `/skill:diagnosing-bugs`; `@c05` attaches a checkpoint reference.
- **Full Session Persistence**: Reconstructs checkpoints, diffs, tool calls, thinking traces, pins, and layout state on `session_start` / resume (`pi -c`, `pi -r`, `/reload`), and saves preferences + skill/plugin toggles in `~/.pi/agent/lazypi.json`.
- **Terminal-Native & Vim + Mouse Ready**: Adapts to custom themes across Alacritty, Ghostty, Kitty, WezTerm, iTerm2, Foot, and tmux (full Kitty CSI-u + `modifyOtherKeys` support, zero forced RGB backgrounds), with full vim bindings (`1-4`, `j/k`, `Shift+J/K`, `[/]`, `Shift+[/]`, `g/G`, `m`, `b`, `z`, `i`, `Esc`, `Ctrl+P`, `?`) plus mouse clicks and scroll wheel support in Pi fullscreen mode (`tuiMode: "fullscreen"`).

## Installation

### Install via Git (Recommended)

Install globally with Pi's package manager:

```bash
pi install git:github.com/omangbaheti/lazypi
```

You can also use the full HTTPS URL or pin a specific branch, tag, or commit:

```bash
pi install https://github.com/omangbaheti/lazypi
pi install git:github.com/omangbaheti/lazypi@main
```

To install only for the current project (writes to `.pi/settings.json`):

```bash
pi install -l git:github.com/omangbaheti/lazypi
```

### Try Without Installing

Run `lazypi` for a single session without adding it to your settings:

```bash
pi -e git:github.com/omangbaheti/lazypi
```

### Declarative Configuration (`settings.json` / Home Manager)

Add `lazypi` to `packages` in `~/.pi/agent/settings.json` (enable `"tuiMode": "fullscreen"` for full mouse click and scroll-wheel support):

```json
{
  "tuiMode": "fullscreen",
  "packages": [
    "git:github.com/omangbaheti/lazypi"
  ]
}
```

### Update or Remove

```bash
pi update --extensions
pi remove git:github.com/omangbaheti/lazypi
```

### Local Clone (Development)

```bash
git clone https://github.com/omangbaheti/lazypi.git
pi -e ./lazypi
```

## Keybindings & Mouse

| Key / Mouse | Action |
| --- | --- |
| `1` `2` `3` `4` / click pane | Focus Session, Checkpoints, Skills & Plugins, or Output |
| `j` / `k` / scroll wheel | Navigate checkpoints in `[2]`, files in `Diff` left panel, cursor in `[3]`, or scroll output |
| `Shift+J` / `Shift+K` | Scroll full pages down / up in `Transcript` or `Diff` (hold to keep scrolling) |
| `[` / `]` / `h` / `l` / click tab | Switch sub-tabs in the active panel (`Checkpoints/Code/Pin`, `Skills/Plugins/MCP`, `Transcript/Diff/Tools/Thinking/Context/Raw`) |
| `c` / `Enter` / `Esc` / `f` (in `Context`) | `c` jumps to Context bars · `j`/`k` move · `Enter` open category · `Esc` back · `f` toggle Window vs Used scale |
| `Shift+[` / `Shift+]` (`{` / `}`) | Resize panel width (outer sidebar width, or Diff left/right split width) |
| `Enter` / `Esc` (in `Diff`) | `Enter` focuses the right diff viewer; `Esc` returns focus to the left file list (`s` toggles All vs Checkpoint) |
| `m` | Pin / unpin selected checkpoint (`★`) |
| `g` / `G` | Top / snap back to live streaming checkpoint |
| `b` / `Ctrl+B` / click `[3]` header | Collapse / expand `[3] Skills & Plugins` (auto-refreshes) |
| `z` / `Ctrl+\` / click `[z Sidebar]` | Toggle **Zen Mode** (collapses `[1]`, `[2]`, `[3]` into a full-width `open-tui`-style layout inside LazyPi) |
| `Space` / click `●` | In `[3] Skills`: cycle skill state (`● Visible → ◐ Model-off → ○ Disabled`). In `[3] Plugins` / `[3] MCP`: toggle live |
| `Enter` / `Esc` (in `[3] Skills`) | `Enter` focuses `[4] Skill` to read `SKILL.md` (`j`/`k` scroll); `Esc` brings focus back to `[3]` |
| `t` / `s` / `u` (in `[3] Skills`) | `t` switch Project/Global SuPi scope · `s` toggle Group/A-Z sort · `u` unset override |
| `/` | Fuzzy filter in `[3]`, or open fuzzy `/` command finder from NAV |
| `i` / click prompt / `Esc` | Focus persistent bottom prompt / return to NAV |
| `Ctrl+P` | Fuzzy Checkpoint Quick-Jump modal |
| `R` | Refresh skills, plugins, git stats, and checkpoints |
| `?` | Show keybindings overlay |

## Commands

- `/presets [name | new]` — Open the Subagent Presets popup modal to create, edit, or delete `@<name>` subagent presets
- `/lazypi` — Open LazyPi (exits Zen mode and refreshes)
- `/lazypi zen` — Toggle Zen mode
- `/lazypi context` — Jump directly to the Context usage bars tab
- `/lazypi skills` — Jump to Skills tab
- `/lazypi plugins` — Jump to Plugins tab
- `/lazypi checkpoints` — Focus Checkpoints rail
- `/lazypi reload` — Refresh skills, plugins, git status, and checkpoints

## Development

```bash
npm test
```
