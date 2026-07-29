# QDevBot CLI/TUI → Desktop parity audit

Date: 2026-07-29

Sources audited directly:

- `src/cli.ts`
- `src/tui/App.tsx`
- `src/tui/commands.ts`
- `src/tui/mode-commands.ts`
- `src/loop/controller.ts`
- `src/goal/controller.ts`
- `src/background/manager.ts`
- `src/mcp/instrmcp-adapter.ts`
- `src/agent.ts`

The Desktop PRD is the product boundary, but not the inventory boundary. This
audit starts from the executable CLI/TUI surface and maps every behavior to a
Desktop implementation or an explicit, tested exclusion.

## Entry points and launch options

| CLI surface | Existing behavior | Desktop disposition | Gate |
|---|---|---|---|
| interactive TUI / `--plain` | Persistent Agent session and local commands | Replaced by Code OSS built-in extension, same Agent session implementation | real child adapter integration |
| `--mode json` / `-m` | One prompt, structured tool transcript and trace | Remains supported for automation; not duplicated in Desktop UI | existing CLI tests |
| `--mode rpc` | qdevbench JSON-RPC | Remains supported; Desktop must not regress it | full regression suite |
| `--mode desktop` | versioned JSONL adapter over stdio | Canonical extension-host boundary | child-process contract tests |
| `--model`, `--thinking` | per-launch model/effort override | Settings plus `initialize`/`experiment.start`, including `xhigh` | contract + paid E2E |
| `--cwd`, `--session` | working directory and persistent resume | Project path and Experiment Session resume | lifecycle recovery E2E |
| `--profile measurement\|coding` | prompt/tool profile selection | Contract, Session metadata, start and resume wiring preserve both profiles; ordinary UI currently defaults new Sessions to `measurement` and does not expose an explicit profile selector | add profile-choice interaction test if both profiles remain a user-facing Desktop requirement |
| `onboard` | creates/refreshes workspace; preserves config on refresh | First-launch wizard and managed runtime setup must call the same initialization functions | P1 open |
| `index [--status]` | rebuild/status for workspace index | `/index` parity is implemented; first-launch/background indexing progress still needs UI evidence | unit + UI test |
| `setup <run_dir>` | benchmark workspace setup | Automation-only; intentionally no Desktop control | regression only |
| `uninstall` | destructive removal with terminal confirmation | Intentionally absent from Desktop v1; app uninstall must not silently delete user state | packaging/manual |
| `help` | command/option documentation | `/help` uses the shared formatter | parity test |

## Slash commands

| Command | Exact CLI/TUI semantics | Desktop status | Remaining gate |
|---|---|---|---|
| `/help` | shared registry and keybinding help | shared formatter | snapshot equality |
| `/clear` | clears rendered messages, not persistent Agent context | emits `agent.view.clear`; UI consumer assigned to Code OSS goal | interaction test |
| `/memory` | reads workspace memory | shared formatter | parity fixture |
| `/context` | config, usage, workspace files, skills, categorized memory, tools, MCP | shared formatter; structured panels currently summarize only part | compare sections/values |
| `/compact [instructions]` | physics-aware compaction and usage refresh | same `bot.compact()` | success/failure/usage tests |
| `/mcp` | status/tools/search/describe/resources/reconnect | same formatter and live adapter | subcommand matrix |
| `/model` | inspect/switch model and thinking | same model registry/session methods | model-not-found and provider-default cases |
| `/instrmcp-config`, `/params` | opens tool enable/disable and per-driver parameter visibility UI | Desktop Settings calls `instrmcp.config.get`, `instrmcp.tool.setEnabled`, and `instrmcp.paramFilter.save` on the live Session binding; validation and audit stay in the Adapter | real child plus Settings interaction parity cases |
| `/index` | status/rebuild; unknown subcommand shows status | same indexer/formatter | exact-output tests |
| `/search` | local top-10 workspace retrieval, no model turn | same indexer/formatter | empty/no-result/result tests |
| `/loop [N] prompt` | continuation driver, live iteration, doom-loop stop, Esc abort | same controller; Desktop abort now owns an AbortSignal | abort/doom/hard-cap parity |
| `/goal ...` | start/status/pause/resume/cancel/skip/budget and queue add/remove/move/clear, auto-drain | same parser/controller/store | full subcommand table and persistence restart |
| `/exit`, legacy `/quit` | Agent asks whether critical work remains; second exit forces; approved exit only on `**YES EXIT**` | Desktop executor now preserves the same guard; host then runs Experiment stop lifecycle | approved/declined/forced + finalization E2E |

Completion is sourced from `SLASH_COMMANDS`, including the `/params` alias. Unknown
slash-like input remains an ordinary Agent prompt, matching the TUI.

## Streaming, state, and keyboard-equivalent behavior

| TUI behavior | Desktop mapping | Status |
|---|---|---|
| text/thinking/tool start/update/end/turn/usage | versioned Desktop event stream | implemented |
| prompt while a turn runs | `session.steer()` | implemented |
| Esc during ordinary turn | `abort` → Agent session abort | implemented |
| Esc during loop/goal | dedicated AbortSignal; goal parks paused | implemented; expand tests |
| Ctrl+T tool detail / Ctrl+E thinking detail | expandable UI cards | implemented in webview |
| Ctrl+W workspace | Project Manager / workspace view | implemented |
| Ctrl+P InstrMCP tools | Settings InstrMCP tool and parameter controls plus MCP status | implemented; executable CLI/Desktop parity evidence pending |
| Ctrl+B move current tool to background | Agent background signal | no direct Desktop RPC; PRD says status panels are display-only, so invoke through Agent flow unless PRD changes |
| Ctrl+G background panel, kill/attach | background state stream | status implemented; direct kill/attach intentionally not exposed under PRD's display-only rule |
| command history and cursor editing | native Code OSS input/editor behavior | Code OSS interaction test pending |
| auto-compaction threshold | Agent/session logic plus usage events | underlying logic preserved; Desktop notification evidence pending |
| background completion auto-notify/follow-up | Background manager/session behavior | underlying logic preserved; Desktop event/UI test pending |
| tool annotations and disabled-tool filtering | same InstrMCP adapter | underlying logic preserved; configuration UI missing |
| categorized memory, skills, hooks, prompt profile | same `createQdevBotSession()` | preserved by construction; add runtime attestation and representative hook/skill tests |
| todo, plan, goal, queue, subagents, MCP, model, context, memory, workspace | `harness.state` | implemented; field-by-field oracle test pending |

## Contract gaps discovered by this audit

1. Decide whether Desktop must expose an explicit profile selector. The typed
   contract, Session metadata, start and resume paths already preserve
   `measurement`/`coding`; new Sessions currently use the measurement default.
2. Add executable parity tests for every `/mcp` and `/goal queue` subcommand,
   loop/goal abort, declined/approved/forced exit, hook invocation, skill loading,
   auto-compaction, and background completion.
3. Add a CLI oracle suite: feed the same command sequence to the TUI executor and
   Desktop executor and compare controller calls, session calls, state and text.
4. Keep benchmark `setup`, destructive `uninstall`, and JSON/RPC presentation out
   of the Desktop UI, while running their existing regression tests before release.

This report is an implementation inventory, not completion evidence. A row is
release-complete only when its named gate is executable and green.
