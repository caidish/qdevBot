# qdevBot TUI Design Reference

## 1. Layout Overview

The TUI uses three vertically stacked areas separated by dim gray horizontal rules, with a consistent **2-character left gutter** as an indicator column. All content aligns at column 2.

```
> test                            ← user (cyan > in gutter)
❯ Hello! I'm qdevBot...          ← assistant (blue ❯ in gutter, text on SAME line)
  • Instrument control            ← continuation (blank gutter, text at col 2)
  ✓ Bash(echo hi) (0.3s)         ← tool (blank gutter, icon+header at col 2)
    ⎿  output                    ← tool sub-line (col 4)
  Here is more text.              ← assistant text continuation (col 2)
──────────────────────────────    ← separator
> _                               ← input (cyan > in gutter)
──────────────────────────────    ← separator
● Workspace  ctrl+w              ← workspace indicator (green/yellow ●)
● instrMCP   ctrl+i              ← instrMCP indicator (green/red ●)
──────────────────────────────    ← separator
● qdevBot | model | ready        ← status bar (instrMCP dot in gutter)
```

The 2-char gutter uses a `<Box width={2} flexShrink={0}>` column paired with a `<Box flexGrow={1}>` content column. Each component places its indicator character (`>`, `❯`, `●`) in the gutter, ensuring vertical alignment across all message types.

Separator lines are dim/darkGray `─` characters spanning the full terminal width from column 0.

## 2. MessageList Area

The top area renders a scrolling conversation. Message types:

### UserMessage
- 2-column gutter layout: cyan `>` in the gutter column, user text in the content column.
- Component: `UserMessage` (`src/tui/components/UserMessage.tsx`).

### AssistantMessage
- 2-column gutter layout: blue `❯` in the gutter column, all segments in the content column.
- Text appears on the **same line** as `❯`, not on a separate line below it.
- Segments rendered in chronological order: thinking → text → tool → text → ...
- **Non-streaming**: segments appear only when complete (buffered while active). The active (last) segment shows a placeholder (`...`) while being buffered.
- When streaming starts with no segments yet, shows `...` placeholder in the content column.
- Component: `AssistantMessage` (`src/tui/components/AssistantMessage.tsx`).

### SystemMessage
- Markdown output from slash commands (`/help`, `/memory`, `/mcp`).
- For `/context`: structured section view with compact/expanded toggle via Ctrl+T.
- Compact view: title + summary per section. Expanded view: adds detail lines.
- Component: `SystemMessage` (`src/tui/components/SystemMessage.tsx`).

### ErrorBanner
- Red error text, shown between MessageList and InputBox when `state.error` is set.
- Format: `Error: <message>` in red bold + red text.
- Component: `ErrorBanner` (`src/tui/components/ErrorBanner.tsx`).

### StreamingBar
- Yellow info bar showing live streaming metrics, positioned between MessageList/ErrorBanner and the first separator (above InputBox).
- **Visibility**: Only visible when `phase === "streaming"` or `phase === "tool_executing"`. Returns `null` when idle (`ready`, `initializing`, etc.).
- **Layout**: `<Box paddingLeft={2}>` to align with the 2-char gutter content column.
- **Content**: `<Spinner /> <Text color="yellow">{parts}</Text>` where parts are pipe-separated:
  - Token counts: `in: X / out: X` (formatted via `formatTokens()`: <1k raw, 1k–10k one decimal, 10k+ rounded)
  - Elapsed time: `X.Xs` (updated every 100ms via `useState`/`useEffect` timer)
  - Thinking indicator: `thinking...` (shown when last segment is a thinking segment)
- **Data source**: `state.tokenUsage` populated by `USAGE_UPDATE` action, which extracts `usage.input`/`usage.output` from `AssistantMessageEvent.partial` in `message_update` events.
- **Reset**: `tokenUsage` resets to `null` on `STREAM_START` and `AGENT_END`.
- Component: `StreamingBar` (`src/tui/components/StreamingBar.tsx`).

### ToolPanel
- **Compact** (default): one-liner with status icon + header + duration.
  - Running: spinner + `Bash(echo hi)`.
  - Completed: green `✓` + `Bash(echo hi) (0.3s)`.
  - Error: red `✗` + header in red.
  - Second line with `⎿` prefix shows result summary.
  - Edit tools show a diff preview (added/removed lines).
- **Expanded** (Ctrl+T): full args + result output.
- Running tools show `(ctrl+t to toggle detail)` hint.
- Component: `ToolPanel` (`src/tui/components/ToolPanel.tsx`).

### ThinkingIndicator
- Active: spinner + "thinking" in dim italic.
- Complete: collapsed dim "thinking" label with expandable chunks.

## 3. InputBox Area

The middle area has two subareas: the user input line and the indicator subarea.

### 3a. User Input Subarea

A single-line prompt where the user types.

- **Prefix**: cyan bold `> ` when active; gray `> ` when disabled.
- **Cursor**: inverse character at cursor position. When at end of input, inverse space.
- **Placeholder**: dimmed `Type your message...` when empty (or `Type /exit to force quit, or wait for agent...` during exit-pending).
- **Disabled state**: dimmed `> ...` when in instrMCP mode, workspace mode, or initializing.
- **Tab completion**: prefix match for slash commands. Single match: auto-complete. Two or more: dropdown list appears (CompletionList component).
- **Command history**: up/down arrows navigate history, persisted to `~/.qdevbot/history.json`.
- **Message queuing**: submitting while agent is running calls `session.steer()` — the message appears in chat immediately.
- **Margin**: `marginTop={0}`, no paddingLeft (the `> ` prefix provides the 2-char gutter alignment).
- Component: `InputBox` (`src/tui/components/InputBox.tsx`).

### 3b. Indicator Subarea

One line per subsystem indicator, each using the standard 2-char gutter layout:

```
● Workspace  ctrl+w              ← green if all files exist/non-empty, yellow otherwise
● instrMCP   ctrl+i              ← green if connected, red if disconnected
```

**Design standard** — any new subsystem indicator must follow this pattern:
- **Collapsed state**: `<Box width={2} flexShrink={0}>` gutter with colored `●`, label + shortcut in `<Box flexGrow={1}>` content column.
- **Expanded state**: bordered panel replaces the indicator line (e.g., file browser, tool browser).
- **Consistent shortcut**: `ctrl+<key>` toggle (e.g., `ctrl+w` for Workspace, `ctrl+i` for instrMCP).
- **Color semantics**: green `●` = healthy/connected, red `●` = disconnected/error, yellow `●` = degraded/warning.

Components:
- `WorkspaceBar` (`src/tui/components/WorkspaceBar.tsx`) — green `●` when all 6 expected workspace files exist and are non-empty, yellow `●` otherwise.
- `InstrMCPBar` (`src/tui/components/InstrMCPBar.tsx`) — green `●` when instrMCP connected, red `●` when disconnected. `null` when not configured.

## 4. StatusBar Area

The bottom area is a single info line:

```
● qdevBot | model-name | thinking: level | ready          ← green "ready"
● qdevBot | model-name | ⠋ responding.                    ← yellow Spinner + animated dots
● qdevBot | model-name | ⠋ running tool...                ← yellow Spinner
● qdevBot | model-name | starting...                      ← dim (unchanged)
```

- 2-column gutter layout: MCP status dot (`●`) in the gutter column, status text in the content column.
- **MCP dot**: green `●` when connected, red `●` when disconnected, blank when not configured.
- **qdevBot**: blue bold label (always shown).
- **Model name**: dim text (e.g., `anthropic/claude-sonnet-4-5`).
- **Thinking level**: magenta, shown only when not "off" (e.g., `thinking: high`).
- **Phase colors**:
  - `ready` — green text (`theme.statusReady`)
  - `streaming` — yellow text with Spinner + animated dots cycling `. → .. → ...` every 500ms (`theme.statusActive`)
  - `tool_executing` — yellow text with Spinner (`theme.statusActive`)
  - `starting...` / `error` / `disconnected` — dim text (`theme.statusPhase`, unchanged)
- Segments separated by dim `|` characters.
- Component: `StatusBar` (`src/tui/components/StatusBar.tsx`).

### Completion Annotation

After each completed assistant response, a grey footer line appears below the message:

```
❯ Here is the response...
  * ψ = Σcₙφₙ for 3.2s
```

- Shows a deterministic physics formula (picked by message ID hash) + response duration.
- Only appears when `!isStreaming && startedAt && completedAt` are set.
- Rendered as `<Text dimColor>` in `AssistantMessage`.
- Duration formatted: `<1s → "0.Xs"`, `<60s → "X.Xs"`, `≥60s → "Xm Xs"`.

## 5. Overlay Panels

These panels overlay or replace the main view when activated.

### WorkspaceBar (Ctrl+W)
- File browser for the workspace directory (`~/.qdevbot/workspace/`).
- Toggled by Ctrl+W.
- While active, InputBox is disabled.
- Component: `WorkspaceBar` (`src/tui/components/WorkspaceBar.tsx`).

### InstrMCPBar (Ctrl+I / Tab)
- Tabbed panel with two tabs: **Tools** and **Params**.
- Toggled by Ctrl+I, or Tab when InputBox is not active.
- While active, InputBox is disabled.

**Tools tab**:
- Navigable list of instrMCP tools (up/down arrows).
- Enter opens detail view with full schema.
- Space toggles enable/disable in detail view.
- Shows annotation badges (read-only, destructive).
- Disabled tools shown in dim with `[disabled]` badge.

**Params tab**:
- Three sub-pages: instruments → parameters → pattern input.
- Instrument list: shows `name (driverType)` with `visible/total` param counts.
- Parameter list: checkboxes for show/hide, space toggles individual, `a` toggles all, `p` opens pattern input.
- Pattern input: glob patterns (e.g., `*.voltage`, `ch01.*`).
- `s` saves config changes, `[unsaved]` badge shown when dirty.

- Component: `InstrMCPBar` (`src/tui/components/InstrMCPBar.tsx`).

## 6. Color Theme

Defined in `src/tui/theme.ts` using chalk:

| Element              | Color                | Usage                             |
|----------------------|----------------------|-----------------------------------|
| `primary`            | blue                 | Assistant `❯` mark                |
| `primaryBold`        | blue bold            | —                                 |
| `text`               | white                | Default text                      |
| `textDim`            | dim                  | Placeholder, model name           |
| `textBold`           | bold                 | —                                 |
| `userPrefix`         | cyan bold            | `> ` prompt prefix                |
| `userText`           | cyan                 | User message text                 |
| `assistantBorder`    | blue                 | —                                 |
| `assistantText`      | white                | Assistant response text            |
| `thinking`           | dim italic           | Thinking text                     |
| `thinkingBorder`     | gray                 | —                                 |
| `toolRunning`        | yellow               | Running tool state                |
| `toolSuccess`        | green                | Completed tool `✓`                |
| `toolError`          | red                  | Failed tool `✗`                   |
| `toolName`           | yellow bold          | Tool header line                  |
| `toolArgs`           | dim                  | Tool arguments (expanded)         |
| `toolDuration`       | dim                  | Duration suffix                   |
| `statusModel`        | blue bold            | "qdevBot" label                   |
| `statusPhase`        | dim                  | Phase label (init/error/disposed) |
| `statusReady`        | green                | "ready" phase label               |
| `statusActive`       | yellow               | "responding" / "running tool"     |
| `statusThinking`     | magenta              | Thinking level indicator          |
| `error`              | red bold             | "Error:" prefix                   |
| `errorText`          | red                  | Error message body                |
| `prompt`             | green bold            | (reserved)                        |
| `separator`          | dim                  | `|` dividers in StatusBar         |
| `muted`              | gray                 | Result summaries, hints           |

## 7. Keyboard Shortcuts

| Key               | Context              | Action                                                        |
|-------------------|----------------------|---------------------------------------------------------------|
| `Enter`           | InputBox             | Submit prompt (or select from completion dropdown)            |
| `Enter`           | Running agent        | Queue message via `session.steer()`                           |
| `Escape`          | Global               | Abort running agent (streaming/tool_executing → ready)        |
| `Escape`          | Exit-pending         | Force exit immediately                                        |
| `Escape`          | Dropdown visible     | Dismiss completion dropdown                                   |
| `Tab`             | InputBox (slash cmd) | Cycle through slash command completions                       |
| `Tab`             | InputBox inactive    | Toggle InstrMCPBar                                            |
| `Ctrl+T`          | Global               | Toggle tool detail expanded/collapsed                         |
| `Ctrl+W`          | Global               | Toggle workspace file browser                                 |
| `Ctrl+I`          | Global               | Toggle InstrMCP panel                                         |
| `Up / Down`       | InputBox             | Command history navigation (or dropdown navigation)           |
| `Left / Right`    | InputBox             | Cursor movement                                               |
| `Ctrl+A`          | InputBox             | Move cursor to start (home)                                   |
| `Ctrl+E`          | InputBox             | Move cursor to end                                            |
| `Ctrl+D`          | InputBox             | Delete character forward                                      |
| `Backspace`       | InputBox             | Delete character backward                                     |

## 8. State Machine

Session phases and transitions managed by the TUI reducer (`src/tui/reducer.ts`):

```
                    SESSION_READY
  initializing ──────────────────────► ready
                                         │
                          USER_PROMPT +  │
                          session.prompt │
                                         ▼
                    TEXT_DELTA /      ┌─────────┐
                    THINKING_DELTA   │streaming │◄──────────────┐
                                     └────┬─────┘              │
                                          │                    │
                                   TOOL_START          all tools done
                                          │             + new text
                                          ▼                    │
                                   ┌──────────────┐           │
                                   │tool_executing │───────────┘
                                   └──────┬───────┘
                                          │
                              AGENT_END   │   AGENT_END
                      ┌───────────────────┘       │
                      ▼                           ▼
                    ready                       ready

                    any ──── SESSION_ERROR ────► error
```

**Phase definitions** (`src/tui/types.ts`):
- `initializing` — app started, session not yet ready.
- `ready` — idle, waiting for user input.
- `streaming` — receiving text/thinking deltas from the model.
- `tool_executing` — one or more tools currently running.
- `error` — session error occurred.
- `disposed` — session terminated.

**Transition triggers**:
- `SESSION_READY` → sets `ready`, stores model name and thinking level.
- `TEXT_DELTA` / `THINKING_DELTA` → sets `streaming`, creates assistant message if needed.
- `TOOL_START` → sets `tool_executing`, appends tool segment.
- `TOOL_END` → returns to `streaming` if no tools still running.
- `AGENT_END` → sets `ready`, finalizes assistant message into history.
- `SESSION_ERROR` → sets `error` with error message.
