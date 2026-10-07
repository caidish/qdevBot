# qdevBot TODO

> **Migration notice (2026-10-07):** Every still-open item in this file was migrated to GitHub issues: #93–#118, plus earlier issues for items that already had one. This file is now a historical record; new work goes to issues. The migration map is in the unified-main integration plan, section 9k.

## Open release work (authoritative)
- [x] Restore macOS fingerprinted Station validation for Conda and shared uv Python: link only relative libpython dylibs named by the verified Mach-O executable, preserving the prefix validator and executable identity checks. Regression coverage uses `QDEVBOT_TEST_CONDA_PYTHON` and exercises both interpreter families and their venvs; validation and the integration handoff are tracked in [#81](https://github.com/caidish/qdevBot/issues/81).
- [x] Complete the Mac native-chrome follow-up from #81: restore the hidden title bar's drag region, keep safety actions non-draggable, and show a visible disabled-action reason. Candidate `8b2938d` passes the complete L0–L3 Gate (1614 tests and 4 commands), the 26-patch behavior suite (13/13), full package build and ad-hoc signature verification; the user confirmed actual dragging and both hover tooltips in the new window. Evidence and the integration handoff are recorded in #81.
- [x] Repair macOS unified-main acceptance portability: preserve fingerprinted shared-Python loading, bound the Seatbelt Unix-socket oracle, use configured suite Python, repair copied-venv and frozen-file fixtures, and register Windows-only cases only on Windows. Full suite reruns and the remaining integration decision are tracked in [#81](https://github.com/caidish/qdevBot/issues/81); candidate-host staging is verified before the final full L0–L3 rerun.
- [x] Reject invalid declarative Station safe values before immutable revision commit: preserve reviewed QCoDeS Enum values, render them as Driver-owned choices, enforce numeric bounds in the UI and backend, preflight the entire safety plan before its first write, and make Reconcile fresh-read and compare every configured target instead of treating a successful health read as proof of safety. Safety locks now persist their owning Experiment; legacy locks are inferred only when the owner is unique. An invalid frozen plan can be reconciled through an explicit control-ready same-profile/runtime Station revision without rewriting or resuming the old Experiment. Targeted QDB-domain, zero-partial-write, all-target Reconcile, ownership, replacement-authority, and UI tests pass on 2026-08-25; final authorization/probe remains action-time operator work.
- [x] Reproduce and repair one-click Recover on the current signed development candidate, including total Supervisor loss. Reconnect/spawn the Supervisor, reopen only the Project, end its owned Jupyter with the lost lifecycle channel, preserve real Agent history when it exists, start a fresh control Session when a no-prompt Session only advertises a not-yet-created history path, and replay no prior work. Whole-Supervisor Desktop Use passed on 2026-08-15; the final post-Station-UX candidate was reverified through a real Jupyter loss, visible one-click recovery, same-Session reattachment, no write replay, and normal safety Stop.
- [x] Verify the current candidate's Measurement Dashboard through Desktop Use with a Station-owned Reading, 15/15 progress, time trace, 5x3 map, saved Experiment layout, Notebook evidence, Compact Flow, and normal safety Stop
- [x] Make an empty Measurement Dashboard immediately useful: derive a live progress card and up to two series cards from the newest published measurement without mutating the saved layout, and stop re-emitting unchanged measurement snapshots on every poll. Desktop Use verified 3/3 progress plus `dac1 readback (V)` and `tracking error (V)` plots on 2026-08-15; the audit recorded the unchanged completed snapshot exactly once.
- [x] Make installed-package Driver authorization review honest and operable: recheck the current package source without importing Driver code, show package/version/module, static result, controlled instruments and reviewed parameter paths, expose the full read-only source, hide hashes under technical details, and fail closed instead of white-screening on an old backend response. Desktop Use verified the real `qcodes 0.56.0` MockDAC/MockParabola revision on 2026-08-15 without authorizing it. `desktop:install-extension` now rebuilds the adapter, extension, and Webview before staging so a new UI cannot silently ship with stale backend code.
- [ ] Make the newly imported `~/instrMCP/config/station.yaml` revision control-ready by authorizing its exact installed QCoDeS driver revisions and running the isolated driver check; this waits for action-time operator confirmation
- [ ] From Home, create a completely new local-MockDAC Project and Experiment, run a natural-language real-Credential Agent experiment, verify Thinking/tool calls/Notebook/Compact Flow/Dashboard, then stop and reopen without repair
- [ ] Authorize and probe the exact QDB driver/provider revision, then create a completely new QDB Project and Experiment and complete the specified benchmark journey through Desktop Use
- [ ] Build one final distributable from the exact accepted source and repeat the simulation, local-MockDAC, and QDB Desktop Use journeys on that same artifact
- [ ] Complete clean-Mac and real-hardware acceptance with human operators; these external gates do not block finishing the software paths above

## Current Desktop release acceptance
- [x] Recover the simulated Tutorial end to end from an injected Agent/Kernel/InstrMCP failure without replay; Desktop Use completed on 2026-08-14
- [x] Bind every Recover action to its owning Project/Experiment, ignore late stale failure events, show explicit fresh-kernel/InstrMCP/Station/Agent progress and persistent retry errors, and finish the replacement control-frontend handshake. Every failed recovery request now rechecks authoritative ownership; if a success event wins the request/error race, the UI trusts only a fresh all-ready runtime status and never appends a false failure. Successful button requests report completion without depending on event timing, and stale clicks are never silent. Targeted race coverage and Desktop Computer Use reverified the dual-MockDAC path on 2026-08-14.
- [x] Keep live Station observability retrying through a prolonged outage with bounded backoff instead of permanently stopping after six failures; report the outage once, recover the existing control Session automatically, and never end/restart its Agent or kernel. Lifecycle regression suite passes 54/54 and the updated signed development candidate was relaunched safely on 2026-08-14.
- [x] Make ended-run recovery complete in one action: after safety reconciliation, a stale Recover pre-check, or the click-time race where control ends between `runtime.status` and `runtime.recover`, automatically start a fresh control segment with the exact failed Session's preserved Agent conversation and Notebook; if restart fails, keep the Session selected and the Recover error visible. Targeted recovery UI tests pass 30/30; current-candidate Desktop Use also completed sustained Simulation Jupyter disconnects, full Recover, real Agent readback, and normal safety Stop without replay on 2026-08-14.
- [x] Resume persistent Agent history with the currently configured credential/model instead of a stale recorded model
- [x] Treat later Tutorial plan/checklist updates as idempotent evidence and expose a continuation action after an interrupted run
- [x] Put new Station setup before unfinished drafts; show only the three most recent drafts until expanded
- [x] Present Station setup as two primary paths: existing `station.yaml`, or Driver/local VISA/serial/USB device
- [x] Resubscribe saved Dashboard Reading cards when live control becomes available and show numeric readbacks
- [x] Keep Dashboard parameter identity executable and human-readable: frozen Station inventory now preserves real QCoDeS paths for read requests while presenting label, alias, path, and unit in the picker. Desktop Use verified `Gate 1 Voltage · gate1 · ch01.voltage · [V]` reads `0.000`; removing the card sends an empty runtime subscription, and saved layouts/templates survive close/reopen.
- [x] Teach ordinary Desktop control Agents the exact live-Dashboard contract without making users supply internal IDs: accumulated `measurements`/`outputs` envelope, legal status/source enums, Experiment-owned output paths derived from `qdevbot_database_path`, time series and row-major maps. Targeted Agent tests pass 63/63; a fresh real `openai/gpt-5.6-sol` Desktop Use Session then published a 3x3 dual-DAC parabola scan on its first execution, rendered 9/9 progress, saved CSV/PNG, and stopped with verified 0 V readbacks on 2026-08-14.
- [x] Rename the optional no-instrument analysis action to “Analyze saved data” and explain that it is not a required post-experiment stage
- [x] Let operators stop a running analysis Session from that exact Session's menu; shut down only its analysis kernel and never route the action through control Experiment safety finalization. Current-candidate Desktop Use verified the visible `Stop analysis` action and `analysis stopped` result on 2026-08-14.
- [x] Keep the complete workbench reachable after native normal Stop. When focus is otherwise unclaimed, return it to the newly available `Start control` action without stealing focus from a Notebook or another active control. Focus regression and current-candidate Desktop Use both pass.
- [x] Make Dashboard sources Station/measurement pickers rather than user-authored source strings; keep 2D X/Y/value choices distinct and explain insufficient Station parameters
- [x] Add reversible pin/archive/recently-deleted management for Projects, Experiments, Sessions, and Stations; manage instruments through reviewed Station revisions rather than mutating frozen Experiment snapshots
- [x] Separate steady startup from update-time Supervisor replacement and profile the real path. On 2026-08-14, same-build Desktop Use showed the Workbench at 1.78 s and restored the Project at 2.11 s; direct reads measured `project.recent.list` at 10.19 ms and the 23,933-byte `desktop.state.get` response at 5.43 ms. A changed development candidate correctly performs one cold Supervisor replacement with visible `Starting…` progress. A Session with a live Jupyter document can take about 12 s for the full accessibility tree to settle, but the Workbench is already running; keep Notebook load optimization separate from control lifecycle and the unrelated authentication-provider timeout.
- [x] Treat unavailable Agent conversation history as a historical attachment state, not a current Agent failure: preserve Notebook/files/data/audit, remove the impossible Continue action and error toast, and avoid claiming data was lost when a zero-prompt Session never created a history file.
- [x] Keep large Experiment histories usable by showing the five most recent Sessions plus every pinned/selected Session, with an explicit reversible older-Session disclosure.
- [x] Show immediate control-start progress and reject duplicate starts
- [x] Accept canonical Python cache files only when derived from an attested runtime source
- [x] Replace stale Agent examples for nonexistent direct write tools, `time.sleep()`, and incorrect QCoDeS loading
- [x] Collapse Station maintenance evidence and hide completed import sources by default without deleting them
- [x] Treat same-profile promoted Stations as immutable revisions of one physical Station: always keep the newest revision current regardless of readiness, hide completed raw imports from Experiment choices, and expose older revisions only in a labeled disclosure. Targeted Welcome/New Experiment tests pass 55/55 and the rebuilt signed candidate was verified with Desktop Use on 2026-08-14.
- [x] Keep Jupyter child-frame shutdown from being misreported as a WebApp renderer crash
- [x] Refresh product-managed Agent workspace instructions on Desktop upgrades while preserving user memory, plans, and configuration
- [x] Make short bounded measurements execute directly instead of forcing planner delegation and todo ceremony
- [x] Replace an idle persistent supervisor when its attested build identity differs from the installed Desktop package
- [x] Give reviewed virtual Station providers and their control drivers one persisted, broker-fenced state source instead of trusting fixed provider readbacks
- [x] Package the exact source and rerun all three Desktop Use acceptance journeys on that one build (`aaeb4f44`; simulation, imported dual-MockDAC, and QDB Provider journeys passed on 2026-08-12)

## Phase 1: Subagent Configurations
- [x] Create `.claude/agents/instrmcp-expert.md`
- [x] Create `.claude/agents/measureit-expert.md`
- [x] Create `.claude/agents/qdevbench-expert.md`
- [x] Create `.claude/CLAUDE.md`

## Phase 2: Project Skeleton
- [x] Initialize npm project (`package.json`)
- [x] TypeScript config (`tsconfig.json`)
- [x] `.gitignore`
- [x] Directory structure
- [x] Workspace template files (SOUL.md, AGENTS.md, etc.)
- [x] Skills markdown files

## Phase 3: Pi-Agent SDK Embedding
- [x] `src/config.ts` - Config loading
- [x] `src/context.ts` - Workspace context loaders
- [x] `src/tools/` - Custom tools with baseToolsOverride
- [x] `src/prompts/` - Modular system prompt builder (Full/Sub modes)
- [x] `src/mcp/` - InstrMCPManager (STDIO JSON-RPC transport)
- [x] `src/events.ts` - Unified event subscription
- [x] `src/agent.ts` - Direct Agent + AgentSession construction
- [x] `src/cli.ts` - CLI entry point
- [x] `src/rpc.ts` - RPC mode for Python integration
- [x] `src/index.ts` - Public API exports

## Phase 4: qdevbench Integration
- [x] `qdevbot/pyproject.toml`
- [x] `qdevbot/compat.py` - PiAgentExecutor
- [x] `qdevbot/__init__.py`

## Phase 5: Testing & Verification
- [x] `tests/test-agent.ts` (21 tests)
- [x] `tests/test_compat.py`
- [x] Build verification (`npx tsc`) - 0 errors
- [ ] End-to-end test with instrMCP
- [ ] qdevbench benchmark run

## Phase 6: CLI Enhancements
- [x] `qdevbot uninstall` - Remove ~/.qdevbot/ with confirmation prompt

## Phase 7: Ink-based TUI
- [x] `src/tui/types.ts` - TUIState, MessageData, ToolExecution, SessionPhase, TUIAction
- [x] `src/tui/theme.ts` - Chalk color palette (mirrors Pi-Agent theme)
- [x] `src/tui/markdown.ts` - marked + marked-terminal rendering
- [x] `src/tui/reducer.ts` - useReducer state machine
- [x] `src/tui/components/MarkdownText.tsx` - ANSI markdown renderer
- [x] `src/tui/components/ThinkingIndicator.tsx` - Dim italic thinking display
- [x] `src/tui/components/ToolPanel.tsx` - Tool status with spinner/checkmark/duration
- [x] `src/tui/components/UserMessage.tsx` - Cyan user message
- [x] `src/tui/components/AssistantMessage.tsx` - Bordered assistant container
- [x] `src/tui/components/StatusBar.tsx` - Model, thinking, phase indicator
- [x] `src/tui/components/ErrorBanner.tsx` - Red error display
- [x] `src/tui/components/InputPrompt.tsx` - @inkjs/ui TextInput (replaced by InputBox)
- [x] `src/tui/components/InputBox.tsx` - Custom bordered input with cursor, arrow keys, history
- [x] `src/tui/hooks/useInputBuffer.ts` - Text editing state (insert, delete, cursor movement)
- [x] `src/tui/hooks/useCommandHistory.ts` - Command history with up/down navigation
- [x] `src/tui/components/MessageList.tsx` - Static history + live streaming
- [x] `src/tui/App.tsx` - Root component with useSession hook
- [x] `src/tui/render.ts` - Ink render() entry point
- [x] `src/events.ts` - Extended with thinking/tool update/message callbacks
- [x] `src/cli.ts` - TUI launch + --plain fallback
- [x] Build verification (0 TS errors, 68 tests pass)
- [x] `tests/test-tui.tsx` - E2E echo tests (47 tests: reducer, buffer, InputBox, components, rendering)

## Phase 8: Workspace Rebuild
- [x] Delete unused files (MEASUREIT.md, RESPONSE_FORMAT.md, skills/instruments/, skills/safety/)
- [x] Edit SOUL.md — replace Domain Expertise with Experimental Setup placeholder
- [x] Rewrite AGENTS.md — add Reference Files section with on-demand file table
- [x] Update `src/context.ts` — reduce LOAD_ORDER to core files, add ON_DEMAND_FILES exclusion
- [x] Update `src/prompts/sections/context.ts` — add {WORKSPACE_DIR} placeholder replacement
- [x] Update tests for new workspace structure

## Phase 9: TUI Polish
- [x] Fix markdown rendering — pass `{ async: false }` to `marked.parse()`, add `fixInlineMarkers()` post-processing for list items
- [x] Slash command registry — `src/tui/commands.ts` with `matchCommands()`, `isQuitCommand()`, `formatHelpText()`
- [x] Tab auto-completion in InputBox — prefix match + cycle-through on repeated Tab, dim completion hint
- [x] `/help` command — displays all available commands
- [x] `/clear` command — clears conversation history (CLEAR_MESSAGES reducer action)
- [x] StatusBar relocated below InputBox
- [x] Strict markdown tests + command registry tests (81 tests pass)
- [x] Slash command autocomplete dropdown — `CompletionList.tsx` with `matchCommandsWithInfo()`, live dropdown for 2+ matches, highlighted selection, up/down arrow navigation
- [x] `/memory` command — displays workspace MEMORY.md locally (not sent to model)
- [x] Removed `/quit` — `/exit` is the only exit command
- [x] Workspace exploration bar — `WorkspaceBar.tsx` with `Ctrl+W` toggle, file list dropdown, `open` to launch files (91 tests pass)
- [x] `/context` command — shows agent context: model, workspace files, skills, memory, active tools, MCP tools (94 tests pass)
- [x] Fix markdown rendering — replaced `marked-terminal` with Pi-Agent's `Markdown` class from `@mariozechner/pi-tui` (lexer + custom token renderer)
- [x] `/context` command — shows agent context: model, workspace files, skills, memory, active tools, MCP tools
- [x] Compact tool view — ToolPanel shows one-line `bash("echo test") (2.3s)` by default, `Ctrl+O` toggles expanded detail view (96 tests pass)
- [x] Persistent command history — `~/.qdevbot/history.json`, survives across sessions, 500 entry cap (101 tests pass)
- [x] Graceful agent-aware exit — first `/exit` asks agent if safe to exit, auto-exits on `**YES EXIT**`, second `/exit` or Escape force-exits (107 tests pass)

## Phase 10: Categorized Memory System
- [x] `src/memory/parser.ts` - Memory entry parser/serializer (## timestamp | tags format)
- [x] `src/memory/index.ts` - MemoryManager class (save, loadRecentForPrompt, search, reindex)
- [x] `src/tools/memory.ts` - memory_save and memory_search tool definitions
- [x] `src/tools/index.ts` - Register memory tools in createCustomTools()
- [x] `src/context.ts` - Add loadCategorizedMemory() for structured memory loading
- [x] `src/prompts/sections/memory.ts` - Categorized memory prompt with instructions
- [x] `src/config.ts` - Add getMemoryDir(), ensure memory/log dirs on init
- [x] `src/agent.ts` - Pass workspaceDir to createCustomTools()
- [x] `workspace/memory/` - Template directory with .gitkeep
- [x] `workspace/AGENTS.md` - Add memory reference file entry
- [x] Remove `workspace/MEMORY.md` (replaced by memory/ directory)
- [x] `better-sqlite3` dependency for FTS5 full-text search
- [x] `tests/test-memory.ts` - 23 tests for parser and MemoryManager
- [x] `tests/test-agent.ts` - Updated for 5 custom tools (was 3), memory tool tests
- [x] Build verification (0 errors, 134 tests pass)

## Dev Skills
- [x] `agent-test` skill — reads `manual_test.md`, executes manual tests on behalf of user, reports results
- [x] `CLAUDE.md` — added Manual Testing convention (always save as `manual_test.md`)

## Phase 11: Memory Auto-Recall
- [x] `src/memory/index.ts` - Add `reindexIfStale()` with time-based throttle (5s default)
- [x] `src/memory/auto-recall.ts` - `createAutoRecallTransform()` factory for `transformContext` hook
- [x] `src/memory/auto-recall.ts` - `sanitizeForSearch()` to strip FTS5-unsafe chars and stop words
- [x] `src/tools/index.ts` - `createCustomTools()` accepts explicit `MemoryManager` instance
- [x] `src/config.ts` - `AutoRecallConfig` interface, `resolveAutoRecallConfig()` helper
- [x] `src/agent.ts` - Wire `transformContext` into `new Agent()`, create shared `MemoryManager`
- [x] `src/prompts/sections/memory.ts` - Updated instructions: auto-recall behavior, `<recalled-memories>` block
- [x] `tests/test-agent.ts` - 12 new tests (auto-recall transform, config, extractLastUserText, sanitize)
- [x] `tests/test-memory.ts` - 2 new tests (reindex throttle, throttled search)
- [x] Build verification (0 errors, 149 tests pass)

## Phase 12: instrMCP HTTP Connection + Proxy Adapter
- [x] `src/mcp/types.ts` - IMCPTransport interface, MCPToolInfo, JSON-RPC types
- [x] `src/mcp/http-transport.ts` - HttpMCPTransport class (Streamable HTTP + SSE)
- [x] `src/mcp/http-transport.ts` - SSE response parsing (`event: message\ndata: {json}\n\n`)
- [x] `src/mcp/http-transport.ts` - Session management (`Mcp-Session-Id` header)
- [x] `src/config.ts` - `MCPServerConfig.url` + `headers` fields for HTTP mode
- [x] `src/mcp/manager.ts` - `createTransportFromConfig()` auto-detects HTTP vs STDIO
- [x] `src/mcp/tool-cache.ts` - ToolMetadataCache (save/load/search, disk persistence)
- [x] `src/mcp/instrmcp-adapter.ts` - InstrMCPAdapter (lazy connect, proxy operations)
- [x] `src/tools/instrmcp.ts` - Proxy tool `instrmcp` (status/search/describe/call)
- [x] `src/prompts/sections/mcp.ts` - Compact proxy instructions (~200 tokens)
- [x] `src/agent.ts` - Wire InstrMCPAdapter with lazy connection
- [x] `~/.qdevbot/config.json` - Added `instrMCP` entry with URL
- [x] TypeScript compilation clean (`npx tsc` — 0 errors)
- [x] All vitest tests pass (176 = 149 existing + 27 new)
- [x] Manual tests: 10/10 pass (HTTP transport, adapter, cache, graceful degradation)
- [ ] pi-mcp-adapter integration for generic MCP servers (Phase 12D)
- [x] instrMCP parameter screening (Phase 15)
- [ ] instrMCP database discovery (Phase 12E)

## Phase 13: Deep instrMCP Integration
- [x] `src/mcp/types.ts` — `ToolAnnotations`, `MCPResource` interfaces, annotations field on `MCPToolInfo`
- [x] `src/mcp/manager.ts` — Store annotations from `tools/list`; add `getAnnotations()`, `listResources()`, `readResource()`
- [x] `src/mcp/instrmcp-adapter.ts` — Add `getAnnotations()`, `listResources()`, `readResource()`
- [x] `src/agent.ts` — Eager connect with try/catch; pass `mcpAnnotations` to system prompt
- [x] `src/tui/commands.ts` — `/mcp` command with subcommands: status, tools, search, describe, resources, reconnect
- [x] `src/tui/App.tsx` — Handle `/mcp` command; add `Ctrl+I` toggle; render `InstrMCPBar`; pass `mcpStatus` to StatusBar
- [x] `src/tui/components/InstrMCPBar.tsx` — Toggleable instrMCP panel with tool browser and detail view
- [x] `src/tui/components/StatusBar.tsx` — MCP connection indicator (green/dim)
- [x] `src/prompts/types.ts` — Add `mcpAnnotations` to `PromptBuildContext`
- [x] `src/prompts/sections/mcp.ts` — Concise mode, resource operations, annotation-based tool safety
- [x] `src/tools/instrmcp.ts` — Add `resources` and `resource_uri` operations to proxy tool
- [x] `src/tui/reducer.ts` — Fix `segments` field in `newAssistantMessage()`
- [x] TypeScript compilation clean (`npx tsc` — 0 errors)
- [x] All vitest tests pass (191 = 176 existing + 15 new)
- [ ] Manual tests (see manual_test.md)

## Phase 14: TUI Turn-Based Rendering
- [x] `src/tui/types.ts` — `AssistantSegment` union type, `segments` field on `AssistantMessageData`
- [x] `src/tui/reducer.ts` — Segment-aware state transitions, dual-write segments + legacy arrays
- [x] `src/tui/components/AssistantMessage.tsx` — Non-streaming segment-based rendering (segments appear complete, not streamed)
- [x] `src/tui/markdown.ts` — Post-process: strip `###` from h3+ headings, replace `-` bullets with `•`
- [x] `tests/test-tui.tsx` — 234 tests total (segment ordering, rendering, markdown, interactive keybinding)
- [x] TypeScript compilation clean (`npx tsc` — 0 errors)
- [x] All vitest tests pass (234)
- [x] Manual tests pass (7/7, see manual_test.md TUI-Test 1–7)
- [ ] Remove legacy `textChunks`/`thinkingChunks`/`tools` fields (follow-up)

## Phase 15: instrMCP Parameter Screening
- [x] Fix Ctrl+I InstrMCPBar toggle — detect `key.tab` alongside `key.ctrl && input === "i"`
- [x] `src/mcp/param-filter.ts` — ParamFilterConfig types, load/save (via config.json), matchPattern, isParameterHidden, filterInstrumentInfo
- [x] `src/config.ts` — Add `paramFilter` field to QdevBotConfig (no separate file)
- [x] `src/mcp/instrmcp-adapter.ts` — Load param filter on init, intercept `qcodes_instrument_info` in `call()`, add getParamFilter/setParamFilter/reloadParamFilter
- [x] `src/tui/components/InstrMCPBar.tsx` — Tabbed UI: Tools (list + detail) + Params (instrument list + parameter toggles + pattern input), left/right arrows switch tabs
- [x] `src/tui/commands.ts` — Register `/instrmcp-config` command with `/params` alias
- [x] `src/tui/App.tsx` — `/params` opens InstrMCPBar in Params tab; removed separate ParamConfigPanel
- [x] `src/tools/instrmcp.ts` — Add param_config, param_hide, param_show proxy operations
- [x] TypeScript compilation clean (`npx tsc` — 0 errors)
- [x] All vitest tests pass (227 total)
- [ ] Manual tests (see manual_test.md)

### Phase 15 Redesign: Driver-Type Based Config
- [x] `src/mcp/param-filter.ts` — Rewrite: `drivers` key replaces `instruments`, add `filterInstrumentList()` for list responses, `filterInstrumentInfo()` takes `driverType` param
- [x] `src/config.ts` — Change `paramFilter.instruments` → `paramFilter.drivers` in QdevBotConfig
- [x] `src/mcp/instrmcp-adapter.ts` — Add `instrumentDriverMap`, `discoverInstruments()`, `getDriverType()`, `getInstrumentDriverMap()`; update `call()` for list vs detail filtering
- [x] `src/tools/instrmcp.ts` — `param_hide`/`param_show` use `DriverType.pattern` format (e.g., `MockDAC.*.smc`)
- [x] `src/tui/components/InstrMCPBar.tsx` — `parseInstrumentList()` handles `{instruments: [{name, type, all_parameters}]}` format; shows driver type in list
- [x] `tests/test-mcp.ts` — All param screening tests rewritten with real MCP response fixtures and driver-type config
- [x] TypeScript compilation clean (`npx tsc` — 0 errors)
- [x] All vitest tests pass (259 total — 17 new InstrMCPBar ink-testing-library tests, 2 flat array filter tests)
- [x] Manual tests pass (10/10, archived to .arxiv/manual_test_2026-02-12.md)

## Phase 16: Code Block Syntax Highlighting
- [x] `src/tui/markdown.ts` — Add `highlightCode` callback using cli-highlight with forced-color Chalk theme
- [x] `package.json` — Add `cli-highlight` dependency, remove unused `marked-terminal`
- [x] Delete `src/tui/declarations.d.ts` (only had `marked-terminal` declaration)
- [x] `tests/test-tui.tsx` — 12 syntax highlighting tests (Python, JSON, YAML, Bash, TS, aliases, fallbacks, mixed markdown)
- [x] TypeScript compilation clean (`npx tsc` — 0 errors)
- [x] All vitest tests pass (271 total — 259 existing + 12 new)

## Phase 17: Tool Disable Feature
- [x] `src/config.ts` — Add `disabledTools?: string[]` to QdevBotConfig
- [x] `src/mcp/instrmcp-adapter.ts` — Add `disabledTools` Set, `isToolDisabled()`, `toggleTool()`, `getDisabledTools()`, `searchAll()`; filter in `search()`, `call()`, `getToolNames()`
- [x] `src/tui/components/InstrMCPBar.tsx` — Detail view shows `[ENABLED]`/`[DISABLED]` badge with space toggle; list view shows `[disabled]` badge with dimmed name
- [x] `src/prompts/types.ts` — Add `disabledTools?: Set<string>` to PromptBuildContext
- [x] `src/prompts/sections/mcp.ts` — Filter disabled tools from safety classification
- [x] `src/prompts/index.ts` — Pass `disabledTools` to `buildMCPSection()`
- [x] `src/agent.ts` — Pass `disabledTools` from adapter to prompt context
- [x] `tests/test-mcp.ts` — 3 new tests (search excludes, call rejects, getToolNames excludes)
- [x] `tests/test-tui.tsx` — 4 new tests (ENABLED badge, DISABLED badge, space toggle, list badge)
- [x] TypeScript compilation clean (`npx tsc` — 0 errors)
- [x] All vitest tests pass (282 total — 271 existing + 11 new)

## Phase 18: Informative ToolPanel — Claude Code-Style Tool Summaries
- [x] `src/tui/components/ToolPanel.tsx` — Utility helpers (`basename`, `getPath`, `resultAsString`, `resultAsObject`, `truncate`)
- [x] `src/tui/components/ToolPanel.tsx` — `compactHeader()` with tool-type-specific formatting (Bash, Read, Edit, Write, instrMCP, MemorySave, MemorySearch, SafetyCheck, fallback)
- [x] `src/tui/components/ToolPanel.tsx` — `compactResultSummary()` with `⎿` prefix (line counts, output previews, diff stats, MCP results)
- [x] `src/tui/components/ToolPanel.tsx` — `resultAsString()` extracts text from AgentToolResult `content` array; `resultAsObject()` parses inner JSON
- [x] `src/tui/components/ToolPanel.tsx` — instrMCP summaries: status (connected/toolCount), search (result count), describe (schema), resources (count), resource_uri (lines), call (instruments/parameters/variables), param_config/hide/show
- [x] `src/tui/components/ToolPanel.tsx` — `editDiffPreview()` with colored +/- lines (max 3 per side)
- [x] `src/tui/components/ToolPanel.tsx` — Updated compact JSX (header + summary + diff) and expanded view using formatted header
- [x] `src/tui/types.ts` — Added `SystemMessageData` (role: "system") for slash command output
- [x] `src/tui/reducer.ts` — `SYSTEM_MESSAGE` creates system-role message (was user-role)
- [x] `src/tui/components/SystemMessage.tsx` — Renders slash command output with `MarkdownText`
- [x] `src/tui/components/MessageList.tsx` — Routes system messages to `SystemMessage` component
- [x] `tests/test-tui.tsx` — Updated existing tests + 16 new tests (instrMCP status/search/call/resources/describe/resource, AgentToolResult wrapper format)
- [x] TypeScript compilation clean (`npx tsc` — 0 errors)
- [x] All vitest tests pass (298 total — 282 existing + 16 new)

## Phase 19: Escape-to-Abort + Always-Visible InputBox + Message Queuing
- [x] `src/tui/App.tsx` — Add `phaseRef` for stale closure safety in `useInput`/`handleSubmit`
- [x] `src/tui/App.tsx` — Escape key aborts running agent (`session.abort()` + `AGENT_END` dispatch)
- [x] `src/tui/App.tsx` — Update `isInputDisabled` — allow input during streaming/tool_executing
- [x] `src/tui/App.tsx` — Message queuing via `session.steer()` when agent is running
- [x] `src/tui/components/InputBox.tsx` — Remove `if (disabled) return null` — InputBox always visible
- [x] `src/tui/components/InputBox.tsx` — Dim gray border + "Input paused" text when disabled
- [x] `tests/test-tui.tsx` — 3 reducer tests (abort partial stream, abort running tools, queue during streaming)
- [x] `tests/test-tui.tsx` — 7 interactive tests (stdin.write): Escape-to-abort during streaming, Escape no-op when ready, InputBox visible+active during streaming, InputBox dimmed when disabled, steer on submit during streaming, multiple queued steer messages
- [x] TypeScript compilation clean (`npx tsc` — 0 errors)
- [x] All vitest tests pass (304 total — 294 existing + 10 new)

## Phase 20: Interactive /context + Markdown Spacing Fix
- [x] `src/tui/markdown.ts` — Collapse 3+ consecutive newlines to 2 in `postProcess()` (fixes double blank lines)
- [x] `src/tui/types.ts` — Add `ContextSection` interface, `sections?` field on `SystemMessageData` and `SYSTEM_MESSAGE` action
- [x] `src/tui/reducer.ts` — Pass `sections` through `SYSTEM_MESSAGE` to state
- [x] `src/tui/commands.ts` — `buildContextSections()` with categorized memory (replaces legacy `loadMemory()`)
- [x] `src/tui/components/SystemMessage.tsx` — Structured compact/expanded section rendering (Ctrl+T toggle)
- [x] `src/tui/components/MessageList.tsx` — Forward `toolDetailExpanded` to `SystemMessage`
- [x] `src/tui/App.tsx` — `/context` dispatches `sections` alongside `text`
- [x] `tests/test-tui.tsx` — 21 new tests (reducer sections passthrough, buildContextSections, compact/expanded rendering, MessageList forwarding)
- [x] TypeScript compilation clean (`npx tsc` — 0 errors)
- [x] All vitest tests pass (325 total — 304 existing + 21 new)

## TUI Gutter Redesign — Consistent 2-char Left Indicator Column
- [x] `src/tui/components/AssistantMessage.tsx` — 2-column gutter layout (❯ in gutter, text on same line)
- [x] `src/tui/components/UserMessage.tsx` — 2-column gutter layout (> in gutter)
- [x] `src/tui/components/InputBox.tsx` — Remove paddingLeft, align with gutter
- [x] `src/tui/components/SystemMessage.tsx` — paddingLeft={2} for consistent alignment
- [x] `src/tui/components/ErrorBanner.tsx` — paddingLeft={2} for consistent alignment
- [x] `src/tui/components/StatusBar.tsx` — MCP dot (●) in gutter, removed trailing MCP text
- [x] `src/tui/components/InstrMCPBar.tsx` — Collapsed state uses 2-char gutter for dot
- [x] `UIdesign.md` — Updated layout overview with gutter design
- [x] TypeScript compilation clean (`npx tsc` — 0 errors)
- [x] All vitest tests pass (325 total)

## Workspace Indicator + Indicator Subarea Redesign
- [x] `src/context.ts` — `EXPECTED_WORKSPACE_FILES` constant + `checkWorkspaceIntegrity()` function
- [x] `src/tui/components/WorkspaceBar.tsx` — Collapsed state uses gutter dot with green/yellow integrity indicator
- [x] `UIdesign.md` — Restructured InputBox Area into User Input + Indicator subareas with design standard
- [x] `tests/test-agent.ts` — 3 new tests (healthy, missing file, empty file)
- [x] `tests/test-tui.tsx` — 1 new test (dot indicator in collapsed state)
- [x] TypeScript compilation clean (`npx tsc` — 0 errors)
- [x] All vitest tests pass (329 total — 325 existing + 4 new)

## StatusBar Animation + Response Completion Annotation
- [x] `src/tui/types.ts` — Add `startedAt?`, `completedAt?` fields to `AssistantMessageData`
- [x] `src/tui/reducer.ts` — Set `startedAt` in `newAssistantMessage()`, `completedAt` in `AGENT_END`
- [x] `src/tui/theme.ts` — Add `statusReady` (green), `statusActive` (yellow) color helpers
- [x] `src/tui/components/StatusBar.tsx` — Spinner, animated dots, phase-colored text (green ready, yellow active)
- [x] `src/tui/components/AssistantMessage.tsx` — Physics formula + duration footer on completed messages
- [x] `tests/test-tui.tsx` — 12 new tests (reducer timing, StatusBar phases, footer rendering, formatDuration)
- [x] `UIdesign.md` — Updated StatusBar section with phase colors and completion annotation
- [x] TypeScript compilation clean (`npx tsc` — 0 errors)
- [x] All vitest tests pass (343 total)

## Streaming Info Bar
- [x] `src/events.ts` — `onUsageUpdate` callback + extraction from `message_update` partial
- [x] `src/tui/types.ts` — `tokenUsage` state field, `USAGE_UPDATE` action
- [x] `src/tui/reducer.ts` — Handle `USAGE_UPDATE`, reset in `STREAM_START`/`AGENT_END`
- [x] `src/tui/components/StreamingBar.tsx` — Yellow streaming info bar (spinner + tokens + elapsed + thinking)
- [x] `src/tui/App.tsx` — Wire `StreamingBar`, dispatch `USAGE_UPDATE`, `isCurrentlyThinking` helper
- [x] `tests/test-tui.tsx` — 10 new tests (reducer: 3, component: 4, formatTokens: 3)
- [x] `UIdesign.md` — StreamingBar documentation
- [x] TypeScript compilation clean (`npx tsc` — 0 errors)
- [x] All vitest tests pass (353 total — 343 existing + 10 new)

## Phase 21: Background Tool Execution — Interleave Mode
- [x] `src/background/types.ts` — BackgroundTask, BackgroundTaskStatus, BackgroundTriggerReason, BackgroundEvent types
- [x] `src/background/manager.ts` — BackgroundTaskManager class (create, complete, cancel, events, drain, waitFor, dispose)
- [x] `src/background/signal.ts` — BackgroundSignal class (Ctrl+B communication from TUI to wrapper)
- [x] `src/background/wrapper.ts` — wrapToolForBackground (AgentTool) + wrapToolDefinitionForBackground (ToolDefinition)
- [x] `src/background/index.ts` — Re-exports
- [x] `src/tools/check-background.ts` — check_background tool (list, check, wait, wait_timeout)
- [x] `src/tools/index.ts` — BackgroundWrapConfig, wrap instrmcp/bash tools, add check_background
- [x] `src/agent.ts` — Create bgManager/bgSignal, pass bgConfig to tool factories, expose on QdevBotSession, dispose cleanup
- [x] `src/config.ts` — BackgroundConfig interface, `background?` config field, resolveBackgroundConfig()
- [x] `src/tui/types.ts` — `"backgrounded"` tool status, `backgroundTaskId`, `BackgroundTaskSummaryTUI`, BG_TASK_* actions
- [x] `src/tui/reducer.ts` — BG_TASK_CREATED/COMPLETED/CANCELLED, TOOL_END detects backgrounded, TOOL_UPDATE ignores backgrounded, extractBackgroundTaskId()
- [x] `src/tui/App.tsx` — Ctrl+B handler, bgManager event subscription, followUp on drain, cleanup
- [x] `src/tui/components/ToolPanel.tsx` — Backgrounded status icon (⇡), result summary with task ID
- [x] `src/tui/components/StatusBar.tsx` — `backgroundTaskCount` prop, cyan "N bg" indicator
- [x] `src/prompts/sections/tooling.ts` — Background execution instructions for agent prompt
- [x] `tests/test-background.ts` — 43 tests (manager, signal, wrapper, check_background, TUI reducer, config)
- [x] TypeScript compilation clean (`npx tsc` — 0 errors)
- [x] All vitest tests pass (396 total — 353 existing + 43 new)

## Phase 22: Conversation Compactification
- [x] `workspace/compaction/COMPACT.md` — User-editable compaction prompt with physics-domain sections
- [x] `src/compaction/index.ts` — CompactionConfig interface, DEFAULT_COMPACTION_CONFIG, resolveCompactionConfig()
- [x] `src/compaction/prompt-loader.ts` — loadCompactPrompt (workspace + profile), buildCompactInstructions
- [x] `src/compaction/tool-result-pruner.ts` — Reversible tool result compression (keeps recent N, never prunes safety_check)
- [x] `src/config.ts` — Add `compaction?` field to QdevBotConfig, re-export resolveCompactionConfig
- [x] `src/agent.ts` — Compose transformContext (pruner → auto-recall), disable SDK auto-compact, expose getContextUsage/compact on QdevBotSession
- [x] `src/tui/types.ts` — ContextUsageTUI, contextUsage/isCompacting state, CONTEXT_USAGE_UPDATE/COMPACTION_START/COMPACTION_END actions
- [x] `src/tui/reducer.ts` — Handle compaction actions, initialState with contextUsage/isCompacting
- [x] `src/tui/commands.ts` — `/compact` command in SLASH_COMMANDS registry
- [x] `src/tui/App.tsx` — `/compact [instructions]` handler, auto-compaction on agent_end, context usage tracking, input blocked during compaction
- [x] `src/tui/components/StatusBar.tsx` — Context usage indicator (green/yellow/red), compacting phase display
- [x] `tests/test-compaction.ts` — 28 tests (config resolution, prompt loader, tool result pruner, TUI reducer, workspace templates, command registry)
- [x] TypeScript compilation clean (`npx tsc` — 0 errors)
- [x] All vitest tests pass (455 total)

### Phase 22b: Compaction State File Generation & Auto-Loading
- [x] `workspace/compaction/COMPACT.md` — Add XML extraction tags (`<safety-boundaries>`, `<device-state>`, `<data-files>`)
- [x] `src/compaction/state-extractor.ts` — `extractStateFiles()` parses XML tags from summary, writes to workspace files
- [x] `src/compaction/state-loader.ts` — `createStateLoaderTransform()` reads state files, injects `<compaction-state>` block
- [x] `src/compaction/index.ts` — Export state-extractor and state-loader
- [x] `src/agent.ts` — Wire state loader in transformContext chain (pruner → state loader → auto-recall), call extractStateFiles after compact
- [x] `tests/test-compaction.ts` — 19 new tests (extractTag, extractStateFiles, loadStateBlock, createStateLoaderTransform)
- [x] TypeScript compilation clean (`npx tsc` — 0 errors)
- [x] All vitest tests pass (474 total)

## Phase 23: /model Command + StatusBar Slim-Down
- [x] `src/tui/components/StatusBar.tsx` — Remove `modelName` and `thinkingLevel` props; slim bar to `● qdevBot | <phase> | ctx: ...`
- [x] `src/tui/commands.ts` — Register `/model` command, add `ModelInfo` interface and `formatModelText()` helper
- [x] `src/tui/App.tsx` — Handle `/model` (show info), `/model <provider/id>` (switch model), `/model thinking <level>` (switch thinking); remove model/thinking from StatusBar props
- [x] `tests/test-tui.tsx` — Updated StatusBar tests, added 5 formatModelText tests
- [x] TypeScript compilation clean (`npx tsc` — 0 errors)
- [x] All vitest tests pass (484 total)

## Phase 24: Planning System
- [x] `src/planning/types.ts` — Plan, PlanTask, PlanStatus, PlanEvent types
- [x] `src/planning/manager.ts` — PlanManager class (enter/exit plan mode, plan file I/O, event-driven)
- [x] `src/planning/sandbox.ts` — Plan mode sandbox wrappers (write/edit restricted to plans dir, bash blocked)
- [x] `src/planning/index.ts` — Re-exports
- [x] `src/tools/plan.ts` — `enter_plan_mode` tool (agent-initiated, returns plan mode instructions)
- [x] `src/tools/plan.ts` — `exit_plan_mode` tool (approve or abandon plan)
- [x] `src/tools/index.ts` — Register plan tools in `createCustomTools()`, apply sandbox wrappers in `createBaseToolsOverride()`
- [x] `src/agent.ts` — Create PlanManager, expose on QdevBotSession, pass to tool factory
- [x] `tests/test-agent.ts` — 23 new tests (PlanManager lifecycle, sandbox enforcement, plan tools, integration)
- [x] `src/tui/types.ts` — `inPlanMode` state, `PLAN_MODE_ENTERED`/`PLAN_MODE_EXITED` actions
- [x] `src/tui/reducer.ts` — Handle plan mode actions
- [x] `src/tui/commands.ts` — `/plan` command registered in SLASH_COMMANDS
- [x] `src/tui/App.tsx` — `/plan <task>` enters plan mode AND prompts agent immediately; `/plan` toggles exit; PlanManager event subscription
- [x] `src/tui/components/StatusBar.tsx` — Yellow `plan` indicator when in plan mode
- [x] `src/prompts/sections/tooling.ts` — System prompt: plan tools listed, plan mode usage criteria
- [x] `src/tools/instrmcp.ts` — Plan mode gate: block call/param_hide/param_show during plan mode (read-only ops allowed)
- [x] `src/tools/index.ts` — Pass planManager to `createInstrMCPProxyTool()`
- [x] `src/tools/plan.ts` — Updated plan mode instructions to list allowed/blocked instrMCP operations
- [x] `tests/test-planning-e2e.ts` — 14 new instrMCP plan mode tests (read-only allowed, call/param_hide/param_show blocked, lift after exit)
- [x] `src/tools/instrmcp.ts` — Annotation-based plan mode gate: `isReadOnlyTool()` checks `readOnlyHint`/`destructiveHint`/`openWorldHint`, read-only tools allowed during plan mode, destructive/unknown blocked with reasons
- [x] `src/tools/plan.ts` — Updated plan mode instructions for annotation-aware tool access
- [x] `tests/test-planning-e2e.ts` — 15 new annotation tests (7 PLAN-MCP-ANN + 8 isReadOnlyTool unit tests)
- [x] TypeScript compilation clean (`npx tsc` — 0 errors)
- [x] All vitest tests pass (587 total)
- [x] `tests/test-tui.tsx` — 7 new ink-test e2e tests: PlanFlowHarness (enter+prompt, enter no args, regular prompts, exit with path, full flow, duplicate entry, approved status)
- [x] Manual tests for TUI plan mode flow — 8/8 pass (archived .arxiv/manual_test_2026-02-13b.md)
- [x] `src/planning/manager.ts` — `reenterPlanMode()` for revising an existing plan (reactivates, removes status marker)
- [x] `src/tui/App.tsx` — Plan exit menu: 1=clear context & execute, 2=execute, 3=revise (re-enter), 4=do nothing; useInput handler, input disabled during menu
- [x] `tests/test-tui.tsx` — 7 new ink-test exit menu tests: dismiss with 4, dismiss with Escape, execute, clear+execute, revise re-enters plan mode, status marker removed on revise, ignores non-1234 keys
- [ ] `src/planning/context-transform.ts` — transformContext hook to inject plan state during plan mode
- [ ] `workspace/planning/PLAN_PROMPT.md` — User-editable planning instructions (like COMPACT.md)

## Fix: instrMCP Call Result Unwrapping
- [x] `src/mcp/instrmcp-adapter.ts` — Export `unwrapMCPResult` (was module-private)
- [x] `src/tools/instrmcp.ts` — Unwrap MCP envelope in `call` handler before `textResult()` (fixes "content, isError" display)
- [x] `tests/test-mcp.ts` — Update disabled-tool test for single-wrap result format
- [x] `tests/test-tui.tsx` — Add MT-8 test verifying unwrapped call result shows data, not MCP envelope keys
- [x] TypeScript compilation clean (`npx tsc` — 0 errors)
- [x] All vitest tests pass (508 total)

## Phase 25: Split config.json into config/ Directory
- [x] `src/config.ts` — New types (ModelConfig, InstrMCPConfig, GenericMCPConfig, SettingConfig), config/ paths, loadJsonFile/saveJsonFile helpers
- [x] `src/config.ts` — Individual load/save (loadModelConfig, loadInstrMCPConfig, loadGenericMCPConfig, loadSettingConfig + save variants)
- [x] `src/config.ts` — Pure splitOldConfig/composeConfig functions for split ↔ composite conversion
- [x] `src/config.ts` — migrateConfigIfNeeded() auto-migration (legacy config.json → config/ dir, deletes old file)
- [x] `src/config.ts` — Rewritten loadConfig (migrate → load 4 files → compose), saveConfig (split → write 4 files)
- [x] `src/config.ts` — Rewritten initializeUserDir (migrate first, back up from config/ dir, write 4 files)
- [x] `src/config.ts` — isInitialized accepts config/ dir or legacy config.json
- [x] `src/mcp/param-filter.ts` — Use loadInstrMCPConfig/saveInstrMCPConfig (was loadConfig/saveConfig)
- [x] `src/mcp/instrmcp-adapter.ts` — Use loadInstrMCPConfig/saveInstrMCPConfig for disabledTools and toggleTool
- [x] `src/cli.ts` — Onboard messages reference config/model.json and config/instrmcp.json
- [x] `src/tui/commands.ts` — MCP error message references ~/.qdevbot/config/instrmcp.json
- [x] `src/index.ts` — Export new types and functions (getConfigDir, split/compose, individual loaders)
- [x] `tests/test-agent.ts` — 7 new tests (splitOldConfig field distribution, empty config, composeConfig round-trip, edge cases)
- [x] TypeScript compilation clean (`npx tsc` — 0 errors)
- [x] All vitest tests pass (524 total)

## Phase 26: Subagent System
- [x] `src/subagent/types.ts` — SubagentRole, RoleConfig, SubagentResult, SubagentRunOptions, SubagentConfig, MCPAccessMode
- [x] `src/subagent/role-registry.ts` — DEFAULT_ROLES for 4 roles (scout, worker, analyst, planner), resolveRoleConfig()
- [x] `src/subagent/transcript.ts` — TranscriptLogger class (event capture → markdown file, auto-cleanup)
- [x] `src/subagent/tool-factory.ts` — createSubagentTools(), read-only MCP proxy wrapper, role-scoped tool creation
- [x] `src/subagent/prompt-builder.ts` — buildSubagentPrompt(), buildTaskMessage(), {WORKSPACE_DIR} resolution
- [x] `src/subagent/runner.ts` — SubagentRunner (ephemeral Agent+Session, submit_result capture, transcript fallback, token budget enforcement, double-submit guard)
- [x] `src/subagent/index.ts` — Re-exports
- [x] `src/tools/submit-result.ts` — submit_result tool with callback pattern (subagent-only)
- [x] `src/tools/delegate.ts` — delegate tool (bg-wrappable via BackgroundTaskManager)
- [x] `src/tools/index.ts` — Register delegate tool, accept SubagentRunner, bg-wrap
- [x] `src/agent.ts` — Create SubagentRunner, pass to tool factory, expose on QdevBotSession, dispose
- [x] `src/config.ts` — SubagentConfig in SettingConfig, resolveSubagentConfig(), wired into splitOldConfig/composeConfig
- [x] `src/prompts/sections/tooling.ts` — Delegate tool usage guidance, conditional on hasDelegate
- [x] `src/prompts/types.ts` — hasDelegate flag in PromptBuildContext
- [x] `workspace/subagent/SCOUT.md` — Instrument exploration role instructions (77 lines)
- [x] `workspace/subagent/WORKER.md` — Safety-first measurement execution (97 lines)
- [x] `workspace/subagent/ANALYST.md` — Python data analysis and visualization (119 lines)
- [x] `workspace/subagent/PLANNER.md` — Measurement design and safety analysis (123 lines)
- [x] `src/tui/types.ts` — SUBAGENT_START/SUBAGENT_END actions, activeSubagents state
- [x] `src/tui/reducer.ts` — Handle subagent TUI actions (increment/decrement counter)
- [x] `src/tui/components/ToolPanel.tsx` — Delegate tool compact header + result summary rendering
- [x] `src/tui/components/StatusBar.tsx` — Magenta "N sub" indicator for active subagents
- [x] `src/tui/App.tsx` — Derive SUBAGENT_START/END from delegate tool callbacks
- [x] `tests/test-subagent.ts` — 60 unit tests (types, config, registry, transcript, submit_result, tool factory, prompt builder)
- [x] `tests/test-subagent-runner.ts` — 7 runner lifecycle tests
- [x] `tests/test-subagent-e2e.ts` — 24 E2E + TUI integration tests (delegate tool, reducer, ToolPanel, StatusBar)
- [x] TypeScript compilation clean (`npx tsc` — 0 errors)
- [x] All vitest tests pass (681 total — 587 existing + 94 new)

## Documentation
- [x] `ARCHITECTURE.md` - Full agent loop documentation (updated for direct construction, memory system, auto-recall)
- [x] `README.md` - Memory system section with auto-recall, updated project structure and test counts
- [x] `UIdesign.md` - TUI layout, components, color theme, keyboard shortcuts, state machine reference
- [x] `src/tui/App.tsx` - Dim gray separator lines between MessageList/InputBox and InputBox/StatusBar

## Phase 27: Docker E2E Benchmark
- [x] `docs/superpowers/specs/2026-04-21-docker-e2e-benchmark-design.md` — Design spec (agent-in-Docker parity with qdevbench)
- [x] `docs/superpowers/plans/2026-04-21-docker-e2e-benchmark.md` — 13-task implementation plan
- [x] `.dockerignore` — root ignore for agent image build
- [x] `docker/.gitignore` — ignore `.env`, `artifacts/*` except `.gitkeep`
- [x] `benchmark/silver/QDB_11I1RKMGG/` — imported verbatim from qdevbench/benchmark_silver
- [x] `benchmark/silver/QDB_11I1RKMGG/instruction.md` — agent-facing prompt extracted from task.json
- [x] `benchmark/silver/QDB_11I1RKMGG/agent_memory.md` — MeasureIt workflow hints
- [x] `docker/.env.example` — ANTHROPIC_API_KEY + optional QDEVBOT_MODEL template
- [x] `docker/agent/Dockerfile` — node:22-slim + qdevBot source + npm link
- [x] `docker/agent/entrypoint.sh` — env check → onboard → config → prompt → qdevbot → artifacts → reward
- [x] `docker/docker-compose.yml` — agent + instrmcp services, healthcheck gating, shared artifacts mount
- [x] `docker/run.sh` — .env + image sanity, invokes docker compose, prints reward
- [x] `docker/README.md` — prereqs, run, outputs, troubleshooting
- [x] `manual_test.md` — E2E smoke test plan
- [x] First end-to-end run: `reward.txt == 1`, 3 `.db` files (one with 5 MeasureIt runs) + 2 `.png` heatmaps, agent completed in 599s with model `custom-openai/gpt-5.4`

### Fix: smoke gate too strict — analysis-only tasks dropped before grading (issue #14)
- [x] Root cause: `docker/agent/entrypoint.sh` smoke gate required `exit==0 AND (db>0 OR png>0)`, so analysis-only tasks (e.g. `QDB_Q8WXFE78J`) whose qdevbench rubric grades a text answer were forced to `smoke_fail` → grader skipped them. Confirmed a qdevbot-harness bug, not a qdevbench/rubric bug (codex scores high on the same task with no `.db`/`.png`). Reproduced on `main`: agent did 39 tool calls / 430s, produced a 4.0/4-quality answer, but `db=0 png=0` → `smoke_fail`.
- [x] `docker/agent/extract_response.py` — stdlib-only parser recovering the agent's clean final answer from `agent.log` (5 unit tests, `tests/test_extract_response.py`)
- [x] `docker/agent/entrypoint.sh` — write `final_response.txt`, record `response_bytes`, relax gate to `exit==0 AND (db>0 OR png>0 OR response_bytes>=200)` (`QDEVBOT_MIN_RESPONSE_BYTES` override)
- [x] `docker/agent/Dockerfile` — ship `extract_response.py` into the agent image
- [x] `qdevbot/bench/retrieval.py` — grader feeds clean `final_response.txt` to the judge instead of raw `agent.log` (2 new tests)
- [x] Verified: `QDB_Q8WXFE78J` + `QDB_RT4DFPI8O` now `smoke_pass` and grade **4.0/4** (were `smoke_fail`/skipped). 248 Python tests pass. Sibling prompt-side issue #15 already fixed by merged PR #37.

## Phase 23: Planning System Redesign — Complete
- [x] `docs/superpowers/specs/2026-04-21-planning-system-redesign-design.md` — design spec
- [x] `docs/superpowers/plans/2026-04-21-planning-system-redesign.md` — 15-task implementation plan
- [x] `src/todos/` — TodoManager (content-keyed upsert, active-set hash, replaceAll for compaction restore)
- [x] `src/tools/todos.ts` — `todo_write` + `todo_read` tools
- [x] `src/todos/pending-reminder.ts` — `createPendingTodosTransform` (4th stage in transformContext)
- [x] `src/agent.ts` — TodoManager wired; transformContext chain is pruner → state-loader → auto-recall → pending-todos
- [x] `src/tools/plan.ts` — rewritten as immutable versioned writer (`{date}-{slug}-{version}.md`, refuses overwrite)
- [x] `src/subagent/role-registry.ts` + `tool-factory.ts` — planner gets exclusive `plan` tool; workspaceDir threaded through deps
- [x] `workspace/subagent/PLANNER.md` — rewritten to mandate `plan` tool + fixed structure (Objective / Implementation Plan / Verification / Risks / Alternative Approaches)
- [x] `src/compaction/state-extractor.ts` + `state-loader.ts` — `<todos>` XML block round-trip via `restoreTodosFromCompaction`
- [x] `workspace/compaction/COMPACT.md`, `WORKFLOW.md`, `TOOLS.md` — docs refreshed
- [x] `src/prompts/sections/tooling.ts` — stale `enter_plan_mode`/`exit_plan_mode` guidance replaced
- [x] `src/tools/instrmcp.ts` — legacy plan-mode readonly gate removed
- [x] `src/planning/` — **deleted** (PlanManager, sandbox wrappers, types — 2977 LOC removed)
- [x] `src/tui/` — `inPlanMode` + `PLAN_MODE_*` actions gone; `TODOS_UPDATED` + `{N} todos` StatusBar indicator added; `/plan` command removed
- [x] `tests/test-todo-manager.ts` (9), `test-todos-tool.ts` (3), `test-pending-reminder.ts` (5), `test-plan-tool.ts` (4), `test-todos-compaction-roundtrip.ts` (2), `test-planner-delegate-e2e.ts` (4) — 27 new tests
- [x] Legacy plan-mode tests deleted (test-planning-e2e.ts) or updated (subagent forbidden-tool lists)
- [x] `manual_test.md` — 8 manual tests for the new planning flow
- [x] TypeScript compilation clean (`npx tsc --noEmit` — 0 errors)
- [x] All vitest tests pass (678 total, 0 skipped, 0 failed)

## Phase 24: Planning Frontend & Standalone Module
- [x] TodoPanel above input + diff-only inline render + plan-file toast
- [x] ctrl+\ panel toggle
- [x] StatusBar `✓N ⏵N ○N` breakdown
- [x] src/planning/ self-contained module (12 files, flat)
- [x] createPlanningSystem facade
- [x] Spec: docs/superpowers/specs/2026-04-22-planning-frontend-design.md
- [x] Plan: docs/superpowers/plans/2026-04-22-planning-frontend-feature.md
- [x] `npx tsc --noEmit` clean
- [x] `npx vitest run` 725/725 pass (27 files)
- [x] JSON-mode smoke: `todo_write` returns `{before, after, change, noop}` shape
- [x] manual_test.md (6 real-LLM e2e cases)
- [ ] Manual tests 1–5 (interactive TUI, ctrl+\ toggle, plan toast, empty hide, compaction round-trip) — **needs user run**
- [ ] Docker E2E (Test 6) — **needs user run** (`./docker/run.sh`)

## Phase 25: Upgrade pi-* 0.52.9 → 0.69.0
- [x] Pin `@mariozechner/{pi-ai,pi-coding-agent,pi-agent-core,pi-tui}` at `^0.69.0` in package.json
- [x] Add `typebox ^1.1.24` as direct dep (v0.69 migrated from `@sinclair/typebox` 0.34 → `typebox` 1.x)
- [x] Replace `@sinclair/typebox` imports with `typebox` across `src/` and `tests/` (9 files)
- [x] Migrate `new AuthStorage(...)` → `AuthStorage.create(path)` / `AuthStorage.inMemory()` (src/agent.ts)
- [x] Migrate `new ModelRegistry(...)` → `ModelRegistry.create(auth, path)` / `ModelRegistry.inMemory(auth)` (src/agent.ts)
- [x] Fix `usage.tokens: number | null` null-coalesce (src/agent.ts, src/subagent/runner.ts)
- [x] `npx tsc` clean
- [x] `npx vitest run` 726/726 pass (27 files)
- [x] Smoke test: `node dist/cli.js -m "..."` returns correct response
- [x] Background wrapper audit for v0.58 parallel-tool execution — no changes needed (JS single-threaded `++counter` is atomic, 48 background tests green)

## Phase 28 — Systematic benchmark harness

- [x] Bootstrap qdevbot/bench/ package + console script
- [x] Manifest schema + resume_filter
- [x] JSONL trace parser + summary
- [x] Per-task instruction generator
- [x] Node JSONL trace emitter
- [x] Wire trace emitter into qdevbot -m JSON mode
- [x] Parameterize docker-compose.yml via env vars
- [x] docker/run_one.sh + back-compat run.sh shim
- [x] Single-task Python runner (run_one_task)
- [x] Batch runner with thread-pool slot allocation
- [x] Resume support (re-run only error/timeout/missing)
- [x] Grader adapter calling qdevbench LLMGrader
- [x] qdevbot-bench CLI (list/run/grade/report/init)
- [x] Documentation + manual test plan
- [x] First green batch + delete obsolete benchmark/silver instruction files

## Phase 1 — Tool ergonomics (2026-04-29)

ForgeCode-inspired file/search tool overhaul. Spec: `docs/superpowers/specs/2026-04-29-phase-1-tool-ergonomics-design.md`. Plan: `docs/superpowers/plans/2026-04-29-phase-1-tool-ergonomics.md`.

- [x] npm deps: `@vscode/ripgrep`, `fast-glob`, `file-type`, `ignore`
- [x] Internal helpers: `fingerprint.ts`, `line-range.ts`, `patch-match.ts`, `snapshots.ts`, `validate.ts`, `rg.ts` (all with TDD coverage where applicable)
- [x] `read.ts` rewrite: line ranges, SHA-256 hash, image/PDF base64, line truncation, `next_range_hint` (7 tests)
- [x] `patch.ts`: `createPatchTool` exact-match + whitespace-normalized fallback with byte-range back-mapping; `createMultiPatchTool` atomic per-file (12 tests)
- [x] `search.ts`: `fs_search` via @vscode/ripgrep (3 output modes, glob/type/context, sort-then-slice pagination) + `find_files` via fast-glob with `.gitignore` stack (11 tests)
- [x] `tools` config block + `resolveToolsConfig` (lab-control validation gate)
- [x] Register all four new custom tools; drop `edit` from baseToolsOverride; analyst subagent role gets file ergonomics; delete `src/tools/edit.ts`
- [x] Prompt: File Editing & Search section in `tooling.ts`; `patch` over `write` guidance in `tool-call.ts`
- [x] Manual test plan in `manual_test.md` (10 end-to-end agent flows)
- [x] Verification: 796/796 vitest pass, `tsc --noEmit` clean

## Phase 2 — Harness Behavior (2026-04-29)

- [x] Doom-loop detector (`src/hooks/doom-loop.ts`) — port of ForgeCode's pattern algorithm with physics-aware error-correlation guard. Fires only when a majority of matched calls produced errors.
- [x] Tool-error reflection wrapper (`src/hooks/reflection.ts`) — single-stage reflection prompt embedded in tool error results as XML. Mirrors Phase 21's wrapper shape for both AgentTool and ToolDefinition.
- [x] Coding profile (`--profile coding`, `src/prompts/sections/coding-profile.ts`) — opt-in prompt section combining Karpathy-style discipline with Forge-style tooling guidance. Lab-control still applies.
- [x] `HooksConfig` type and `resolveHooksConfig` helper (`src/hooks/index.ts`).
- [x] `Profile` type, CLI flag, config round-trip, `resolveToolsConfig` profile-driven default flip for `tools.patch.validation.enabled`.
- [x] `TraceEvent` extended with `agent_start.profile`, `doom_loop_detected`, `reflection_injected`.
- [x] Tests: ~67 unit + 6 integration + 6 manual.

Spec: `docs/superpowers/specs/2026-04-29-phase-2-harness-behavior-design.md`
Plan: `docs/superpowers/plans/2026-04-29-phase-2-harness-behavior.md`

## Phase 3 — Parallel Sub-agents & Frontmatter Roles (2026-04-30)

- [ ] Open `SubagentRole` type to `string`; retire `RoleConfig.promptFile`; add `RoleConfig.promptBody` and `SubagentConfig.maxConcurrency` (`src/subagent/types.ts`).
- [ ] `loadRoles()` reads `workspace/agents/*.md` YAML frontmatter via `gray-matter`; falls back to `KNOWN_DEFAULT_ROLES` for the 4 original roles; warnings on malformed/empty/schema-invalid (`src/subagent/role-registry.ts`).
- [ ] 6 role files in `workspace/agents/` (`scout`, `worker`, `analyst`, `planner` migrated verbatim; `qdev-research`, `qdev-measurement` new). Old `workspace/subagent/` directory deleted.
- [ ] `SubagentRunner` loads roles eagerly in constructor, exposes `getRoles()` (defensive copy); returns error result for unknown roles. `prompt-builder` consumes `roleConfig.promptBody` directly (no file I/O for role prompts).
- [ ] `runWithConcurrency<T,R>` bounded-concurrency helper (`src/subagent/internal/concurrency.ts`) — `PromiseSettledResult<R>[]` in input order.
- [ ] `DelegateOrchestrator` (`src/subagent/orchestrator.ts`) — partitions tasks by `mcpAccess`; readers run in bounded pool, writers strictly sequential; both tracks overlap on time axis. Per-child errors captured, never propagate. Output preserves input order.
- [ ] `delegate` tool rewritten to `{tasks:[...], maxConcurrency?}` always; description built dynamically from loaded role map; returns array of per-child summaries.
- [ ] `TraceEvent` extended with `delegate_start` (count, roles, max_concurrency) and `delegate_end` (count, ok, partial, failed, total_tokens, latency_ms).
- [ ] `agent.ts` constructs `DelegateOrchestrator` alongside `SubagentRunner`; `createCustomTools` takes `(orchestrator, roles)` instead of `(runner)`.
- [ ] Tests: 9 orchestrator unit + 5 concurrency + 3 delegate-tool + role-registry expansion + e2e migration. 927+ vitest pass.
- [ ] Manual test plan in `manual_test.md` (7 tests covering onboard, vitest, regression, parallel readers + telemetry, writer serialization, unknown role).

Spec: `docs/superpowers/specs/2026-04-30-phase-3-parallel-subagents-design.md`
Plan: `docs/superpowers/plans/2026-04-30-phase-3-parallel-subagents.md`

## Phase 4 — Retrieval (workspace indexing + sem_search) (2026-04-30)

- [x] Telemetry: `sem_search` and `workspace_reindex` `TraceEvent` variants + helpers (`src/telemetry/trace.ts`).
- [x] `enumerateScope(workspaceDir)` — walks top-level `*.md`, `agents/**/*.md`, `skills/**/*.md`; excludes `memory/`, `compaction/`, hidden, files >1 MB (`src/retrieval/scope.ts`).
- [x] `splitMarkdownSections(text, filePath)` — pure heading-based parser with code-fence safety, YAML frontmatter strip, preamble synthetic, no-headings fallback, nested children in parent (`src/retrieval/parser.ts`).
- [x] `WorkspaceIndexer` class — FTS5 (`porter unicode61`), per-file mtime tracking, BM25 ranking, `<mark>`/U+0001 snippet+highlight, LIKE fallback (escapes `\`/`%`/`_` with `ESCAPE '\'`) on FTS5 syntax error, atomic `reindex()`, telemetry-conditional emission (`src/retrieval/index.ts`).
- [x] `sem_search` tool — wraps `WorkspaceIndexer`; schema `{query, limit?(1–20, default 5)}`; envelope `{results:[{path, line, heading, snippet, matched_terms}], total}` (`src/tools/sem-search.ts`).
- [x] `createCustomTools` extended with `indexer: WorkspaceIndexer | null` parameter; conditional spread registers `sem_search` (`src/tools/index.ts`).
- [x] `agent.ts` constructs `WorkspaceIndexer` (graceful try/catch on missing dir), exposes `workspaceIndexer` and `getWorkspaceIndexer()` on `QdevBotSession`, closes on dispose.
- [x] CLI `qdevbot index` (rebuild) and `qdevbot index --status` subcommands (`src/cli.ts`).
- [x] Slash commands `/index` (status / rebuild / unknown subcommand) and `/search <query>` (inline retrieval, no LLM turn) — `formatIndexText` and `formatSearchText` in `src/tui/commands.ts`; branches in `src/tui/App.tsx`.
- [x] Workspace template integration: `sem_search` added to `customTools` for `scout`, `worker`, `analyst`, `qdev-research` (writers `planner`, `qdev-measurement` excluded). `TOOLS.md`, `AGENTS.md`, `SOUL.md` documentation updated.
- [x] Tests: 47 new vitest tests across 6 files (trace 2 + scope 8 + parser 11 + indexer 11 + sem-search 5 + cli-index 4 + slash-index-search 8). Full suite 976+ pass; 0 TS errors.
- [x] Manual test plan in `manual_test.md` (7 tests: cold start, first rebuild, edit + auto-refresh, file deletion, agent end-to-end, FTS5 syntax tolerance, index corruption recovery).

Spec: `docs/superpowers/specs/2026-04-30-phase-4-retrieval-design.md`
Plan: `docs/superpowers/plans/2026-04-30-phase-4-retrieval.md`

## Phase 5 — In-repo silver eval harness (2026-05-01)

Spec: `docs/superpowers/specs/2026-05-01-in-repo-silver-eval-harness-design.md`
Plan: `docs/superpowers/plans/2026-05-01-in-repo-silver-eval-harness.md`

- [x] Manifest schema: TaskRow.seed; task_root rename; drop qdevbench_root/qdevbench_commit; resume_filter keyed on (task_id, seed).
- [x] `.eval-meta.yaml` for QDB_11I1RKMGG.
- [x] CLI: drop `--qdevbench-root`, add `--task-root`, default `--seeds 3`.
- [x] Runner: iterate seeds × tasks, write to `seed-<n>/` subdirs.
- [x] `docker/run.sh` repointed at `<repo>/benchmark/silver/`.
- [x] Grader (interim): single-stage LLMGrader aliased as ExtractedGrader; expanded grade.json.
- [x] Retrieval module: `qdevbot/bench/retrieval.py` translates per-seed artifacts to qdevbench `summary/`.
- [x] Grader (final): switch to qdevbench's two-stage `ExtractedRunGrader.grade_run()`; map GradeReport → grade.json.
- [x] `baseline.py`: auto-discover most recent qualifying run.
- [x] `compare.py`: per-task aggregates + markdown rendering.
- [x] CLI: `qdevbot-bench compare`.
- [x] CLI: `qdevbot-bench checkpoint` (hill-climb entry point).
- [x] Docs: bench/README + docker/README updated.
- [ ] End-to-end smoke (manual): `qdevbot-bench checkpoint --seeds 1` against QDB_11I1RKMGG.
- [ ] PRD candidates filed against qdevbench as we hit them (see spec section).

## Phase 6 — Systematic silver benchmark (2026-05-02)

Spec: `docs/superpowers/specs/2026-05-02-systematic-silver-benchmark-design.md`
Plan: `docs/superpowers/plans/2026-05-02-systematic-silver-benchmark.md`

- [x] `.gitignore` blanket rule for `benchmark/silver/*/.data/*.csv` + small-CSV allowlist.
- [x] `qdevbot/bench/importer.py` + `import_silver()` library + 6 tests.
- [x] `qdevbot-bench import-silver` subcommand.
- [x] `qdevbot/bench/fetcher.py` + `fetch_data()`/`check_all()` + 5 tests.
- [x] `qdevbot-bench fetch-data` subcommand + `checkpoint` pre-flight.
- [x] Runner pre-flight: error early when required CSV missing (1 test).
- [x] `qdevbot/bench/cross_harness.py` loader + 4 tests.
- [x] `--cross-harness` flag on `checkpoint` + `report`; cross-harness columns in `compare.render_markdown`.
- [x] Bulk import: 49 tasks committed to `benchmark/silver/`; 10 heavy CSVs fetched (~130 MiB, gitignored).
- [x] `manual_test.md` covering import, fetch, gitignore, runner pre-flight, cross-harness column.
- [x] First systematic run: `run_2026-05-02_122343_silver`. 50 tasks × 1 seed × 4 parallel, 3.75 hr wall-time. **31 smoke_pass / 18 smoke_fail / 1 error**. **Mean qdevbot grade = mean cross-harness median = 2.94/4 (parity)** across 31 ok-graded tasks. 7 beat / 18 match / 6 under. Archived at `docs/superpowers/results/run_2026-05-02_122343_silver.md`.
- [x] Resumed 3-seed: 50 tasks × 3 seeds, 22.5 hr wall-time. **96/150 smoke pass (64%) · 46/50 tasks graded · mean 3.15/4 → rank #1** vs cross-harness (closest: codex/gpt-5.3-codex 3.01). All-50 mean (failed=0) lifted from 1.82 → 2.90. Archived at `docs/superpowers/results/run_2026-05-02_122343_silver_3seed.md`.
- [x] Filed evolving issue [#13](https://github.com/caidish/qdevBot/issues/13) (artifact-path mismatch) + qdevbench upstream [#7](https://github.com/caidish/qdevbench/issues/7) (QDB_TH78ND32U unsolvable as generated). Future analysis target: 4 tasks where 0/3 seeds smoke-passed.

## Phase 7 — Silver v2 import (2026-05-22)

Source of truth: `qdevbench-delivery_2/` (35 curated) + `qdevbench-delivery_2-extras/` (8 v2-fixed, pending agentic validation). 3 unfixable (`64EYC7J46`, `TH78ND32U`, `UINBXAR1N`) deliberately excluded; 4 "too-easy" upstream tasks (`2LXECTRRD`, `A33YL83AS`, `GERFV2OGT`, `HQKZU5K89`) dropped to match delivery_2 curation.

- [x] Full mirror of delivery_2 main 35 tasks into `benchmark/silver/`, preserving `.eval-meta.yaml`. Quietly refreshes device.py / spec.json / station.yaml / new `.data/*.csv` for "unchanged" tasks (delivery_2 regenerated several silently).
- [x] In-place v2 fixes verified: `NNZ2WEVP6` (V_b → V_g typo), `W2YJ34HTT` (point_index 0–27 prompt rewrite), `8J6JBIRI0` (score-4 symmetry requirement removed).
- [x] Added `8J6JBIRI0` (re-import; was removed in fb01194; rubric now fixed) with fresh `.eval-meta.yaml`.
- [x] Added 8 v2-fixed extras (`1Y32UGYAL`, `9BJXV4K4E`, `E1L30LQ8Z`, `K0GC0X6P9`, `L8W2J8GJ8`, `U3QRIWSCO`, `UENCRLJI6`, `VU4LQWH3Y`) with `.eval-meta.yaml` flagging Tier 3 science-compromise caveat on 5 of them.
- [x] Removed 4 orphans excluded by delivery_2.
- [x] Final corpus: 43 tasks (35 main + 8 extras). All have `.data/task.json`, `station.yaml`, `device.py`, `.eval-meta.yaml`.
- [x] Retargeted `qdevbot/bench/importer.py` at `qdevbench-delivery_2/benchmark_deliver/` (+ optional `-extras/`). New CLI flags `--delivery-root` and `--no-extras`. Force-mode now wipes stale dst files but preserves `.eval-meta.yaml`. 12 importer tests pass (added: extras default-on, `--no-extras`, dup main/extras, missing delivery-root, .DS_Store skip, force-wipes-stale). Required `pip install -e qdevbot/` from main repo (entry-point was pinned to a stale worktree).
- [ ] First v2 systematic run (43 tasks × 3 seeds) to fill the agentic-validation gap on the 8 extras.

## Workspace mirror-sync on onboard (2026-05-25)

`qdevbot onboard` used additive `cpSync` so legacy template paths (e.g. `subagent/`, `MEASUREIT.md`, `RESPONSE_FORMAT.md`, `skills/instruments/`, `skills/safety/`) survived refreshes forever in `~/.qdevbot/workspace/`. TDD-debug, 5 rounds of codex+gemini+subagent cross-review.

- [x] Extract pure `syncWorkspaceFromTemplate(templateDir, targetDir, preservePaths?)` in `src/config.ts` with `DEFAULT_WORKSPACE_PRESERVE_PATHS = [memory, plans, index.sqlite, compaction/{safety,device-state,data-file}.md]`.
- [x] Prune stale entries (post-order, `hasPreservedDescendant` guard, unlink stale symlinks).
- [x] Preserve user data from both deletion AND overwrite (`cpSync` filter skips preserved files that already exist in target).
- [x] Refuse to operate on missing `templateDir` or symlinked `targetDir` (incl. dangling).
- [x] Don't write THROUGH a preserved symlink (e.g. `target/memory -> /external/memory/`).
- [x] 13 vitest cases in `tests/test-onboard-cleanup.ts`; full suite 1014/1014 passing.
- [x] Confirmed live cleanup in `~/.qdevbot/workspace/`: 5 stale items removed, all user data preserved (`memory/`, `plans/`, `index.sqlite`, `memory/knowledge.md` unchanged mtime).

## Provider User-Agent / Cloudflare 403 fix (2026-06-04)

Cloudflare-fronted endpoints (first hit: `Deepseek` → `api1.gauge-forge.com`) block the OpenAI/Anthropic SDK User-Agents that pi-ai sends, returning an instant 403 that the agent swallowed into an empty `response`. Config-level `headers` don't help: the registry sets `Model.headers=undefined` and the main loop resolves only the API key, never `getApiKeyAndHeaders`.

- [x] `src/model-resolver.ts`: attach a default `User-Agent: qdevbot/0.1 (+pi-agent)` to the resolved Model (shared by parent + subagents; covers `openai-completions` and `anthropic-messages` since pi-ai providers read `Model.headers`).
- [x] `src/config.ts`: optional `ProviderConfig.headers` for per-provider override (wins over default).
- [x] Verified end-to-end via CLI: DeepSeek `openai-completions` → `"42"` (was empty); default anthropic model → `"42"` (no regression). 1013 tests pass (1 pre-existing env failure unrelated).
- [x] Writeup: `docs/troubleshooting/cloudflare-403-provider-user-agent.md`.

## Self-Evolving Module — Draft TODO (2026-06-21)

Goal: build a local-first evolver workflow that copies the current qdevBot into an isolated sandbox, lets coding agents such as Codex and Claude Code implement and test changes, and only promotes evidence-backed results through GitHub issues/branches/PRs.

### Decisions to Discuss First

- [x] Define the first MVP scope: start with benchmark-run → GitHub issue because it is simpler; add GitHub issue → fix PR after that path is stable.
- [x] Choose the orchestrator runtime: local CLI first; no GitHub Actions/workflow engine for MVP.
- [x] Choose the sandbox strategy: local git clone of the current repo into an isolated run directory.
- [x] Choose the coding-agent adapter boundary: shell out to Codex/Claude Code CLIs behind a shared runner interface.
- [x] Choose the persistent state store: filesystem-first run directories with JSON/JSONL metadata and captured artifacts.
- [x] Choose the frontend stack: standalone lightweight TUI, separate from the main qdevBot TUI.

### Mature References to Study

- [ ] Codex CLI: use non-interactive `codex exec` style shell-out, sandbox/approval controls, JSON/log capture where available.
- [ ] Claude Code CLI: use `claude -p`/print mode, output-format controls, allowed/disallowed tools, and permission mode settings.
- [ ] Aider: study Git-first CLI coding workflow, scripting mode, automatic commits, and repo-map ergonomics.
- [ ] SWE-agent / mini-SWE-agent: study benchmark-oriented issue fixing, per-run trajectories, reproducible environments, and evaluation harness design.
- [ ] OpenHands: study heavier web/runtime architecture only as a reference point; avoid adopting its full stack for MVP.
- [ ] GitHub CLI: use `gh issue create`, `gh pr create`, labels, comments, and artifact links as the first GitHub integration layer.

### Shared Evolver Core

- [ ] Define an `EvolutionRun` schema: input kind, repo commit, sandbox path, branch name, agent used, status, artifacts, score delta, issue/PR links.
- [ ] Define allowed evolution layers: tools, memory/workspace knowledge, and architecture/code; require each run to declare which layer it changes.
- [ ] Implement sandbox creation from current repo: clean local git clone, dependency install strategy, inherited config policy, and deterministic cleanup.
- [ ] Implement a common coding-agent runner interface: task prompt, workspace path, timeout, budget, environment, transcript capture, and exit status.
- [ ] Implement branch/PR gateway: create branch, commit sandbox diff, push, open PR, attach run artifacts, and never mutate `main` directly.
- [ ] Implement validation gates: reproduction evidence, `npx tsc --noEmit`, relevant vitest subset/full suite, benchmark delta when applicable, and reviewer summary.
- [ ] Implement artifact capture: traces, command logs, diffs, screenshots/plots, benchmark reports, rejected-run explanations, and final JSON result.
- [ ] Implement safety boundaries: secret redaction, command allowlist/denylist, max runtime, max cost, network policy, and sandbox teardown.

### Workflow A — GitHub Issue to Fix PR

Input: GitHub issue. Implement after Workflow B is stable.

- [ ] Fetch issue body, labels, comments, linked PRs, and current repo context.
- [ ] Classify issue type: real bug, feature request, harness bug, duplicate, unclear, or invalid.
- [ ] Build a reproduction plan before coding; record assumptions and expected failure signal.
- [ ] Run reproduction in sandbox; if it cannot be reproduced, produce a rejection report with commands and evidence.
- [ ] If reproduced, ask the coding agent to implement the minimum fix against the sandbox branch.
- [ ] Run targeted tests first, then broader validation; capture before/after evidence.
- [ ] Produce one of two terminal outputs:
  - [ ] `issue_absent`: issue does not exist / cannot be reproduced, with evidence.
  - [ ] `issue_fixed`: issue exists, reproduced by evidence X, fixed by diff Y, verified by evidence Z.
- [ ] Open a GitHub PR from the evolver branch with reproduction steps, fix summary, validation logs, and benchmark results if relevant.

### Workflow B — Benchmark Run to GitHub Issue

Input: qdevbot benchmark run or `qdevbot-bench` checkpoint output. This is the first implementation path.

- [x] Ingest run directory, manifest, trace JSONL, grade reports, smoke results, and generated artifacts. (MVP-1: `qdevbot/evolve/stages/ingest.py`)
- [ ] Rank failures by impact: harness defect, qdevBot defect, flaky environment, task/data issue, or unknown.
- [ ] Analyze agent traces for harness smells: missing artifacts, bad paths, timeout policy, grader mismatch, sidecar/instrMCP failure, flaky seed behavior.
- [ ] Confirm suspected harness bugs with a minimal reproduction command or reduced task case.
- [ ] Generate a GitHub issue with observed behavior, expected behavior, evidence, affected tasks/seeds, artifact links, and suggested fix direction.
- [ ] Add labels such as `evolving`, `benchmark`, `harness`, `bug`, or `needs-triage`.
- [ ] Reuse or extend the existing evolve-from-benchmark issue workflow where possible.

### Evolution Targets

- [ ] Tool evolution: identify missing/weak tools from traces, propose tool API changes, add tests, and measure benchmark impact.
- [ ] Memory evolution: extract stable lessons from successful/failed runs, update workspace memory/templates, and avoid leaking task-specific answers.
- [ ] Architecture evolution: propose code-level changes only when tool/memory updates are insufficient; require stronger tests and benchmark evidence.
- [ ] Add a policy that every evolution run states why its chosen layer is the smallest sufficient change.

### Visual Frontend

- [x] Build a standalone lightweight TUI dashboard showing active/completed evolutions, input type, agent, branch, status, score delta, issue/PR links, and elapsed time. (MVP-5: `qdevbot-evolve dashboard`, Textual app in `qdevbot/evolve/tui/`, optional `[tui]` extra)
- [x] Add a workflow detail view: timeline (stage list with durations), artifact viewer, run metadata. (MVP-5)
- [ ] Add TUI controls for starting an issue run, starting a benchmark-analysis run, cancelling a run, and retrying from a checkpoint.
- [ ] Add a diff/evidence viewer for PR-ready changes and rejected issues.
- [ ] Keep the first TUI intentionally small and separate from qdevBot; prioritize observability and run control over editing workflows.

### MVP Milestones

- [x] MVP 0: design doc with interfaces, run schema, safety policy, and frontend wireframe. → `docs/superpowers/specs/2026-06-21-self-evolving-module-design.md`
- [x] MVP 1: benchmark-run analyzer ingests a run directory and produces a local filesystem issue draft with evidence. → `qdevbot/evolve/` (Workflow B: ingest→rank→analyze→draft); plan `docs/superpowers/plans/2026-06-21-evolve-mvp1-bench-to-issue-draft.md`.
- [x] MVP 2: benchmark-run analyzer files a GitHub issue with labels and artifact links.
- [x] MVP 3: local git-clone sandbox + single-agent Codex issue reproducer can produce `issue_absent` or `issue_reproduced`. → `qdevbot/evolve/gateways/{sandbox,coding_agent}.py`, `classify.py`, `stages/reproduce.py`, CLI `reproduce` subcommand; 17 new tests, 172 total.
- [x] MVP 4: issue reproducer can implement a fix, run validation, create a branch, and draft a PR; support both Codex and Claude Code through the same shell-out runner interface. → `gateways/validation.py`, `stages/fix.py`, `ClaudeCodeRunner`, `GhCliGitHubGateway.create_pr`, CLI `fix` subcommand (layered gating: --run-agent/--validate/--open-pr); 17 new tests, 199 total.
- [x] MVP 5: standalone lightweight TUI for run status, artifacts, PRs, and benchmark deltas. → read-only Textual dashboard `qdevbot-evolve dashboard` (optional `[tui]` extra), `qdevbot/evolve/tui/{app,data}.py`; pure data layer covered by `tests/test_evolve_tui_{data,app}.py`. Interactive run controls + diff/evidence viewer (TODO lines above) remain out of scope for this read-only MVP.

### Workflow A — Apply / Promote (PR → main)  *(proposed)*

Closes the third workflow segment: `bench→issue` and `issue→PR` exist; **applying** a PR (decide + merge, gated) is currently 100% manual. Design: `docs/superpowers/specs/2026-06-22-evolve-gated-apply-design.md` (synthesized from the real 15-PR run #32–46). Motivated by concrete pain: no machine record of the merge decision, no re-validation against current `main`, no batch ordering for enabler PRs, and the most irreversible side-effect (merge to `main`) being the *least* gated.

- [ ] MVP 6a (apply core): `stages/apply.py::apply_pr` modeled on `post.py` (dry-run never touches gateway; `AlreadyMergedError` guard on new `run.merged_at`; `stages/apply.json` + event); `GitHubGateway.merge_pr`/`pr_checks`/`pr_view` (Protocol + `gh`-CLI + Fake); `cmd_apply` CLI with layered gating `--validate-head → --merge → --approve` (default dry-run, gateway built only in the side-effect branch). Adds `merged_at`/`merge_commit` to `EvolutionRun`; produces the already-anticipated `pr_merged` terminal state (`tui/data.py`).
- [ ] MVP 6a gates (fail-closed, first non-pass short-circuits): already-merged guard · PR exists+mergeable (`NEEDS_REBASE` stops, no auto force-push) · CI checks green (empty checks ⇒ `UNGRADABLE`, not green) · **re-validate against current `main`** (don't trust stale PR validation) · **diff self-certification guard** (a PR touching grader/smoke/`run_e2e`/CI paths can never self-certify) · layer/classification routing (`memory|tools|architecture`).
- [ ] MVP 6a benchmark gate is **optional/pluggable** and speaks only what `qdevbot.run_e2e` emits (binary smoke reward / flake / timeout) — there is no graded multi-seed grader in the evolve module; `UNGRADABLE` **blocks to a human, never passes**.
- [ ] MVP 6a enabler ordering: declare enabler→dependent edges; merge enablers first, then **re-dry-run dependents against post-enabler `main`** (e.g. a smoke-gate relaxation changes what dependents can even measure).
- [ ] MVP 6a SOP + safety: documented numbered batch-apply procedure; never mutate `main` directly without gates; recommend-revert note (`gh pr revert`) on post-merge breakage (MVP recommends, does not auto-revert); audit via `ApplyRecord`.
- [ ] MVP 6b (later, deferred): auto-rebase, unattended auto-merge of the lowest-risk class, auto-revert, and a graded multi-seed benchmark gate if/when a grader is wired into the evolve module.

## Grading judge (2026-06-26)

- [x] Switch the bench grader judge from `gpt-5.2`/CRS (`OPENAI_API_KEY`) to `openrouter/deepseek/deepseek-v4-pro` via OpenRouter (`OR_API_KEY`). `DEFAULT_JUDGE_MODEL` in `qdevbot/bench/cli.py` (used by `run --grade` / `grade` / `checkpoint`); `qdevbot/bench/grader.py` reads `OR_API_KEY` and exports `OPENROUTER_API_KEY` for litellm. `max_tokens` stays uncapped (deepseek is a reasoning model). Default judge also set in `~/.qdevbot/bench.json`.
- [x] Fix the "0/0/4 on identical input" grading bug: `qdevbot/bench/retrieval.py::_to_qdevbench_traces()` translates `tool_start`/`tool_end` into qdevbench's `tool_call`/`tool_result` schema so `ResultExtractor.extract_run` re-derives the real tool-call count (was 0 → judge scored real work "fabricated"; now 85, seed-0 grades 4.0 stable). Plus `grader.py::_repair_json_escapes()` strips ```json fences + repairs deepseek LaTeX escapes; `skip_analysis=True`. 250 tests pass.

## Agentic codex grader (2026-06-27) — issue #51

The single-shot deepseek judge is structurally blind (can't see the data) → unstable/lenient grades (`[4,4,2,4,0]` on 5 equivalent QDB_XUZ7TT87U seeds). Built a sandboxed agentic grader that loads the reference CSV and verifies claims.

- [x] `docker/grader/` sandbox: `Dockerfile` (`node:22-slim` + codex CLI `0.142.3` + python pandas/numpy), `config.toml` (physcai `crs` provider, `gpt-5.5`, reasoning `high`), `schema.json` (forces `{score, reasoning}`), `GRADE_PROMPT.md` (read rubric → verify against CSV → score), `grade.sh` (`codex exec --dangerously-bypass-approvals-and-sandbox`). Key read from mounted `~/.codex/auth.json`; never baked in.
- [x] `qdevbot/bench/codex_grader.py::grade_task_codex()` — stages task.json/response.txt/data/summary into a scratch dir, `docker run`s the grader, parses the verdict → canonical `grade.json` (+`grader_backend="codex"`). Self-contained (no `qdevbench` import). 8 new tests.
- [x] Wire `--grader {llm,codex}` into `grade`/`run`/`checkpoint` (`grade_run(grader_backend=...)`; `QDEVBOT_GRADER` env; coerces judge label to `codex/gpt-5.5-high`). 76 bench tests pass.
- [x] E2E on QDB_XUZ7TT87U: codex reads the CSV (cites derived values: +113 at z=0, zero-cross z≈0.011, min −200) and gives data-grounded, defensible grades — e.g. seed-4 (deepseek's indefensible 0) → 4 with evidence.
- [x] **Stability finding (honest):** single-shot codex is NOT more stable than deepseek — BOTH swing 4↔0 on the ambiguous seed-0 (deepseek determinism on identical input: seed-0 `[4,0]`, seed-4 `[3,4]`; codex: seed-0 `[4,0]`, seed-4 `[2,4]`). The swing is in the final rubric-band call, not the data analysis (codex computes the same trend every run). Real win: codex's data grounding makes every score auditable, and it enables self-consistency voting.
- [x] Self-consistency voting (`--grader-samples N`, `grade_task_codex(samples=...)`): N concurrent containers → **median** vote (`votes` recorded in grade.json). Validated samples=5 across all 5 seeds: voted `[2,4,0,4,4]` — 3/5 unanimous (seed-1/2/3), the other two majority-backed (seed-0 `[0,2,2,2,4]`→2, seed-4 `[2,2,4,4,4]`→4). Every median is majority-stable where single-shot swung, and each is data-grounded/defensible (vs deepseek's indefensible seed-4=0). 10 codex-grader tests; 260 total pass. Default `samples=1` (opt-in; 3–5 recommended for boundary tasks).

## Rubric variance audit (2026-06-27) — fix RUBRICS not the grader

User direction: the 4↔0 instability is a brittle-rubric symptom. Mark bad rubrics empirically by grading variance; don't change rubrics yet. (QDB_XUZ7TT87U: full credit hinges on a 0.2%-of-sweep +113 spike; the dominant-trend reading scores 0.)

- [x] Team report: `docs/reports/QDB_XUZ7TT87U_rubric_issue.{md,pdf}` + figure (the 2-panel evidence plot), pandoc+xelatex.
- [x] `qdevbot/bench/variance.py` + `qdevbot-bench variance <run_id> --repeats N [--grader llm|codex]`: grades each seed N× (concurrent across seeds), marks **severe** (a seed's regrades of one answer span ≥2 bands) / **moderate** (cross-seed range ≥2) / **ok**; writes `variance_report.{json,md}`. 6 new tests, 266 total pass. Validated on 3-task run (XUZ7TT87U severe; other two ok).
- [x] **Empirical marking complete:** 47-task × 3-seed fresh run `run_2026-06-27_152143_silver` (141/141), each seed graded 3× → `variance_report.{json,md}`. 9 flagged (2 within-seed severe, 7 cross-seed moderate).
- [x] **Combined marking** (`docs/reports/rubric_audit_combined.md`): Tier-1 confirmed by BOTH (XUZ7TT87U, 3S2OK4481, RT4DFPI8O, UENCRLJI6); Tier-2 static-only structural/factual defects (WJ3FWNJMS, 9BJXV4K4E, Q42UJRD0T, E1L30LQ8Z, L8W2J8GJ8, NNZ2WEVP6, RYXL625S2); Tier-3 empirical-only = grader-glitch/agent-variance (not rubric defects). Fix list = the 11 static-flagged.
- [x] **Static marking delivered** (`docs/reports/rubric_audit_static.{json,md}`): data-grounded audit of all 47 rubrics vs their data (Workflow, 66 agents, adversarial verify). **11 flagged** — severe: QDB_9BJXV4K4E, QDB_E1L30LQ8Z, QDB_Q42UJRD0T, QDB_UENCRLJI6, QDB_WJ3FWNJMS, QDB_XUZ7TT87U; brittle: QDB_3S2OK4481, QDB_L8W2J8GJ8, QDB_NNZ2WEVP6, QDB_RT4DFPI8O, QDB_RYXL625S2. (21 minor, 15 robust.) XUZ7TT87U flagged severe by both static + empirical.
- [x] **Fixed all 11 flagged rubrics** (data-faithful rewrites of `answer`/`rubrics`/`evaluation_criteria` in `benchmark/silver/*/.data/task.json`; fixer Workflow + adversarial verify; 2 latent char-array corruptions also repaired). Re-audit: **9 robust + 2 minor, 0 severe/brittle**. Empirical re-grade (Tier-1): zero-traps gone (XUZ7TT87U seed `[0,0,0]→[4,4,4]`), UENCRLJI6 moderate→minor; residual spread is honest agent variance. Reports: `docs/reports/rubric_audit_static_after.json`, `rubric_audit_combined.md` (Fix results), `rubric_fixes/`.
- [x] **Shipped `audit-rubric-brittleness` skill** (`.claude/skills/audit-rubric-brittleness/`): SKILL.md + criteria.md + reusable audit_workflow.js.
- [ ] PR the 11 rubric fixes upstream to qdevbench (currently in-repo only). Optionally fix the 9BJXV4K4E prompt's false qdac1_OTR directive.

## Notebook-bridge "stale state" root cause + fix (2026-06-29) — qdevBot#53 / instrMCP#29

Root-caused (systematic-debugging) and **confirmed by a faithful local reproduction** why the JupyterLab notebook bridge degrades mid-session (the `QDB_SUZ84YW9X` signature: `execute_active_cell` 30s-times-out → cell never runs → `add_cell` then times out at exactly 2.0s, permanent, while kernel/instruments stay reachable).

- [x] **Root cause (instrMCP):** two compounding defects in the browser extension `instrmcp/extensions/jupyterlab/src/index.ts` — (1) every `activeCellChanged` connects a NEW `sharedModel.changed` listener that is never disconnected (leak) → a growing storm of concurrent `sendSnapshot`/`comm.send`; (2) `handleCellExecution` runs `NotebookActions.run()` un-awaited inside the comm `onMsg`. Under the storm the JupyterLab kernel-message chain wedges. NOT a renderer crash (heartbeat stayed responsive), NOT the `_msgChain` await-deadlock first suspected.
- [x] **Repro harness** `/tmp/bridge_repro/repro.py` (real instrMCP v2.3.6 + JupyterLab 4.5.1 + headless Playwright + browser-console/heartbeat capture + MCP driver). Wedges at ~cycle 12; doubles as a regression test.
- [x] **instrMCP leak fix** (branch `fix/bridge-listener-leak`): disconnect the previous active cell's content listener before tracking the new one (single active listener at a time). Rebuilt labextension; **repro now runs 30/30 cycles clean** (snapshots bounded ~3/cycle vs growing 2→3→9; 30/30 executes complete) where the unpatched build wedged at 12.
- [x] **qdevBot#53 net:** doom-loop bridge circuit-breaker (`src/hooks/doom-loop.ts` `findNotebookBridgeDegraded` + reminder, `bridgeDegradedThreshold` config default 4) fires when ≥4 consecutive notebook-control calls return timeout/stale results → tells the agent to stop retrying and answer from readable data. Plus a fail-fast directive in `src/prompts/sections/mcp.ts`. 67 doom-loop tests (incl. new detector) + full suite **1121 pass**, tsc clean.
- [x] PRs: instrMCP#30 `fix/bridge-listener-leak` (leak fix, **MERGED** → launcher); qdevBot#55 (`#53` net); instrMCP#32 `fix/issue-29-bridge-independent-exec` (`notebook_execute_code`).
- [x] **Bridge-independent kernel-exec route** (instrMCP#32, e2e 8/8): `notebook_execute_code` runs code via a loopback `jupyter_client` ZMQ execute_request — the only route a `%gui qt` kernel services (asyncio-loop scheduling is dormant while idle; sync `run_cell` deadlocks). Proven: frontend killed → `add_cell` times out but `notebook_execute_code` still runs on the kernel. Harness `/tmp/bridge_repro/e2e_execute_code.py`.
- [x] **Frontend resilience** (instrMCP#33, repro 30/30 clean): serialize comm handlers (per-comm promise chain; `onMsg` non-blocking), `handleCellExecution` triggers `NotebookActions.run` without awaiting (long sweep can't hold the queue), + 15s keepalive that re-establishes a dropped comm (self-healing).
- [x] **Subset bench validation** (`run_2026-06-29_114955_silver`, fixed sidecar `:latest` w/ all 3 fixes baked): the 6 historically-wedging tasks (SUZ84YW9X, 4NG207WKC, W2YJ34HTT, HQKZU5K89, 5QH2WZRN9, GCL0BUDTE) ×3 → **18/18 smoke_pass, 0 error/timeout, 0/18 wedge-signature** (`scan_wedge.py`), vs 7 flagged seeds on these tasks in the prior unfixed run. `QDB_SUZ84YW9X` (prior wedge exemplar) clean on all 3 seeds (codex-graded 3.0/4 ×3, was 0/4 wedged). Smell-test pass (wedge is intermittent ~5%, so not proof).
- [x] **Released instrMCP v2.4.0** on `main` (5e8b323; fix code identical to the validated launcher build) + GH release + **closed instrMCP#29**.
- [ ] Persistence: bump `qdevbench/docker/sidecar-base/Dockerfile` `INSTRMCP_TAG` v2.3.6→v2.4.0 (qdevbench repo; surfaced — not done due to active paper WIP there).
- [x] qdevBot wrap-up: #56 merged (gitignore/importer escape+consolidate). Recovery hint wired (doom-loop reminder + `mcp.ts` now point at `notebook_execute_code` first; TDD +1 test) → **#55 merged** (0c74eab); **#53 closed**.

## Next evolve round (in flight, 2026-06-29)
Per user "proceed to evolve with next round of benchmarking." Documented the canonical bench procedure in `.claude/CLAUDE.md` + `qdevbot/bench/README.md` (dist/ rebuild, sidecar rebuild on instrMCP change, manifest-list `--provenance` fix, GITHUB_TOKEN, wedge-watch).
- [x] Codex grader image built + smoke-validated (QDB_SUZ84YW9X 3/3 = 3.0/4).
- [x] Full silver 47×3 `run_2026-06-29_134916_silver` (fixed sidecar) COMPLETE: **137/141 smoke_pass, 4 smoke_fail, 0 error/timeout, 0/141 wedge** (vs 7/141 unfixed — bridge fix validated at scale). Codex-graded **mean 3.438/4** (+0.06 vs 3.38 baseline).
- [x] **Root-cause triage tooling** (PR #58): `triage-bench-failure` skill (cat-1 harness-evolve / cat-2 config-faulty / cat-3 harness-weakness, Lens-A-first) + `qdevbot/evolve/triage.py` + `evolve triage-run`/`triage-record` CLI. Reviews ALL low-scorers, preps evidence, routes one-by-one (cat-1/3→evolving on qdevBot via the unchanged post path; cat-2→qdevbench upstream). 25 tests, suite 291 pass. Full skill-creator treatment = #57.
- [x] Review the 9 low-scorers (mean<3.0) via `triage-run` + `triage-bench-failure`, one-by-one. **DONE (2026-06-30/07-01).** Net escalations: **instrMCP#34** (real `resources/read` bug, 131/141 seeds) + **qdevBot#59** (L8W2J8GJ8: agent reads a ±0.5 noise floor as "oscillations" — noise-floor discrimination, `evolving/benchmark/bug`) + **qdevbench#20** (E1L30LQ8Z contested B-vs-1/B physics, later locally fixed periodicity-agnostic). WJ3FWNJMS = existing #54. The rest were **already-audited brittle rubrics** (8/9 flagged brittle pre-fix) or **agent-variance false-positives** (variance trio 6XMRWUKU5/RT4DFPI8O/UENCRLJI6 → robust on static re-audit) or **superseded** (5QH2WZRN9 cat-1: seed-0 = #19 numeric accuracy, seeds 1-2 = #59 rule 2). **Zero rubrics wrongly "fixed"; the codex gate + re-audit gate each caught a confident-but-wrong first-pass classification** (9BJXV4K4E, E1L30LQ8Z, the variance trio, and the L8+5QH over-bundle). Created repo label `benchmark` (module post path emits it; #54 predated the module). VU4LQWH3Y (9th) re-audited 2026-07-04 → minor/no-rewrite (uncalibrated-axes over-claim, folded into #59).
- [x] **Implement #59 + #54 → validate → merge (DONE 2026-07-04, PR #60 merged; #59+#54 closed).** Both = the over-/under-claim halves of one "calibrate claims to what the data establishes" discipline (workspace edits: AGENTS.md + numerical-extraction.md + analyst.md + SAFETY.md). Validation `run_2026-07-02_033245_silver` (47×3 codex, paused/resumed across a Docker disk-image relocation): **mean 3.504/4 vs 3.440 baseline (+0.064), smoke 140/141**; all 4 targeted tasks up (L8W2J8GJ8 [2,3,2]→[3,3,3], VU4LQWH3Y →[4,3,3], 5QH2WZRN9→3.0, WJ3FWNJMS→2.0). 3 regressions all non-edit-caused (SUZ84YW9X wedge recurrence, 1Y32UGYAL 1-seed variance, 9BJXV4K4E already-broken). Overcorrection risk did not materialize.

## QDevBot Desktop (2026-07-29, active)

- [x] Fix the dead Recover/Reconcile loop: while hardware state is unknown, show only the reviewed Station verification path; after successful reconciliation, clear the ended control frontend and recovery notice; reject late runtime-failure events that no longer belong to the active control Session. Reproduced with the reported failure order and covered by targeted Desktop UI/state tests (46/46, 2026-08-14).
- [x] Publish a versioned typed Desktop adapter protocol and standalone JSONL stdio server.
- [x] Reuse the real qdevbot Agent/harness for raw prompts, completion, guarded `/exit`, goal/queue/loop state, subagent/background status and persistent session references.
- [x] Add Project/Experiment/Session persistence, recent Projects, Station registry, dashboard layout, notebook/file summaries, audit store and operation ledger foundations.
- [x] Start a real Project-scoped JupyterLab server, analysis/control kernels and InstrMCP binding in the selected `instrMCPdev` environment; keep this a runtime smoke, not a release claim.
- [x] Replace the invented Station action DSL with the explicit QDevBot-owned Station Control Descriptor v1 spec; validate Station YAML against the selected QCoDeS 0.56.0 schema without executing user driver code.
- [x] Derive Station Assistant examples from the exact audited `instrMCP origin/main@7f5d854` Git object plus file hash and installed QCoDeS schema/hash; label bundled fallback explicitly, reject `drivers.yaml` as an unverified catalog and recursively block `initial_value` startup writes.
- [x] Make Station import/store fail closed: missing descriptor is importable but incomplete, invalid descriptor is rejected, arbitrary reflection/out-of-band claims are forbidden, and endpoint credentials are not persisted.
- [x] Implement low-risk VISA/USB/serial/explicit-user-TCP resource discovery directly in the main Driver Assistant; require a separate per-resource confirmation before the fixed VISA `*IDN?` identity query, clear evidence on rediscovery, discard late cross-discovery responses, and fail closed without inventing serial/TCP commands.
- [x] Establish the Station Driver Assistant safety foundation: durable content-addressed single-file driver staging/review, `-I -S -B` no-execution AST evidence with exact required/optional/variadic constructor semantics, and deterministic structured QCoDeS YAML generation with immutable driver-derived types and a strict capability-bound safe subset. This does not yet include preview tokens, Station revisions, promotion, connectivity, or real-hardware readiness.
- [x] Extend Station Assistant drafts to reviewed multi-driver attachment graphs with read-only v1 compatibility, attachment-owned immutable reviews, exact add/replace/detach CAS operations, same-revision capability snapshots, and fail-closed required init/address/port enforcement. Preview tokens, immutable Station revisions, promotion, isolated probes, and connectivity remain pending.
- [x] Add authoritative Station profile preview tokens and immutable content-addressed revisions: rebuild driver/runtime/QCoDeS evidence at preview and commit, pin the worker to in-process Python identity, separate functional identity from draft/readiness provenance, sign private token records and committed receipts with a host key, redact credential-bearing descriptors, and persist fixed self-contained driver bundles without executing candidate code. Promotion, isolated probes, and live connectivity remain pending.
- [x] Promote receipt-verified immutable Station revisions into the global Library only after exact selected-runtime and QCoDeS static revalidation, with deterministic idempotent publication, complete revision/runtime/driver lineage, fail-closed recovery and tamper checks, and no user-driver execution. Live connectivity and real-hardware readiness remain pending.
- [x] Implement the complete Station-owned Driver Assistant: device/SDK evidence, import/generation review, content-addressed revisions, isolated user-driver probe, parameter capability inventory, driver-specific read-only connectivity and explicit promotion/revalidation. Real-hardware acceptance remains a separate manual release gate.
  - [x] Add the safe first connectivity implementation for an exact-address reviewed VISA resource: exact promoted/execution-authorized Station + driver + source authority, unique matching instrument even when the driver revision is shared elsewhere, review-before-I/O, one-time confirmation, fixed `*IDN?`, operation ledger evidence, and explicit proof that driver import/settings/reset/network scans did not occur. Duplicate-address ambiguity remains fail closed.
  - [x] Complete reviewed driver-specific connectivity for non-VISA, vendor-specific VISA and installed-package/LabVIEW wrappers: require one immutable declared identity/status parameter, a current reviewed gettable capability, exact execution authorization and an observed driver probe; disclose that the exact driver constructor/getter executes, accept no caller command/method/parameter, consume one confirmation once, revalidate revision/runtime around the bounded subprocess, and record that QDevBot requested no setting, reset or network-scan operation.
  - [x] Run every reviewed driver in an exact-runtime macOS Seatbelt probe; record only static inspection plus an unauthenticated clean-exit observation (`trustedImportCompletion: false`), never grant readiness from arbitrary Python process exit, authenticate the complete evidence and Library authority with the revision-service key, and invalidate it on runtime, revision, source, binding, policy, worker, or artifact drift.
  - [x] Expose the runtime's existing exact-Session identity/status consent in the Desktop product: control start, control switch, and control resume default to denied, show the no-setting/reset/network-scan boundary, and send `confirmIdentityQueries: true` only after an explicit checkbox confirmation. The backend continues to issue and retain the nonce-bound receipt privately.
  - [x] Require all three independent gates before a custom Station becomes control-ready: resolved safety provider, exact-revision execution authorization, and a current authenticated observed driver probe. Keep authorization-only and probe-only Stations blocked, downgrade immediately on a later failed/stale probe, and require a fresh probe after authority drift without claiming trusted import completion.
  - [x] Resolve exact locally installed reviewed safety-provider packages during production Station draft validation and promotion without importing or executing their entrypoints; fail closed on missing, linked, permission-drifted, tuple-mismatched or hash-drifted packages while keeping authorization and probe gates independent.
  - [x] Add the public reviewed safety-provider package workflow: exact no-execution review, literal one-time confirmation, no-overwrite manifest-last installation, live revalidation/listing, and production Draft/Promotion consumption. Preserve failed publications and any foreign files as invalid rather than deleting or activating them.
  - [x] Wire reviewed safety providers into Desktop Settings: native directory browsing with typed fallback, full exact-hash review without token disclosure, explicit one-time confirmation, live three-state package status, refresh, expiry handling, and fail-closed retry semantics.
  - [x] Wire valid reviewed providers into Station Assistant preview: build a safe exact-revision control-descriptor starter, exclude invalid or inactive packages, link back to provider management, and revoke stale preview/commit evidence on every descriptor edit.
  - [x] Connect every imported local Library Station to one deterministic, adapter-owned resumable Assistant draft; preserve exact profile hash/readiness/instrument-driver inventory, open it immediately after import, and expose a durable Library “Continue setup” retry instead of leaving an incomplete Station as a dead end.
  - [x] Make that retry humane on a long Home screen: show immediate `Opening setup…` progress, then scroll to and focus the restored Station Assistant heading. Also close a stopped Home Project in place with immediate `Closing…` progress; active control still uses the explicit safety dialog.
  - [x] Move the structured Station model and control-descriptor candidate out of WebView preferences/memory into an adapter-owned, private, restart-safe independent CAS revision; bind preview tokens and immutable commit authority to its exact hash, reject caller-supplied profile bytes, restore it across UI restarts, and invalidate it on driver-graph drift.
  - [x] Migrate source-backed imported Station YAML into a backend-derived, hash-bound structured candidate; require an exact reviewed attachment for every source driver, preserve the full instrument/type inventory, reject unsupported QCoDeS load semantics, and revalidate Library bytes before preview and commit.
  - [x] Add a reviewed installed-package driver attachment for dotted QCoDeS distribution types; keep these imports explicitly blocked instead of shortening or guessing their type.
    - [x] Resolve the exact owning distribution and locally defined class without import, bind the selected Python plus version/METADATA/RECORD/installed-files/module hashes, and issue a short-lived one-shot review challenge with re-inspection CAS.
    - [x] Persist a distinct confirmed package-backed Draft attachment/revision with one-shot token, final Draft CAS, no executable source copy, immutable no-replace objects, restart recovery and tamper rejection.
    - [x] Bind exact package attachments into a discriminated import migration v2 without reusing source hashes; keep candidate creation explicitly waiting on package capability review.
    - [x] Add explicit package-mode capability observation and local-user review: derive constructor inputs only from the imported Station projection, execute the exact RECORD-backed module in the macOS sandbox, and bind signed evidence to Draft/revision/context, attachment, runtime and model before candidate creation.
    - [x] Revalidate package capability authority through preview/commit, promotion, isolated probe and runtime startup.
      - [x] Carry exact package authority, attachment confirmation and per-instrument capability reviews through revision-v2 preview, immutable commit and restart/tamper verification without copying package source.
      - [x] Extend exact-revision execution review/authorization receipts to package-backed revisions without copying installed source, binding the visible package tuple and all capability evidence.
      - [x] Extend promotion and Station Library persistence to package-backed revisions without copying installed source; preserve v2 execution authorization across restart and fail closed on package evidence drift.
      - [x] Extend the isolated macOS Seatbelt probe to exact installed-package modules with a v3 discriminated receipt, full Library authority/runtime invalidation, and no frozen source copy.
      - [x] Extend runtime startup to package-backed revisions with child-side Python/layout, distribution, METADATA, RECORD, installed-files and module re-attestation before and after import; reject preloaded modules and keep package dependencies in every runtime authority boundary.
  - [x] Expose installed-package import through the Station Assistant: review and confirm the exact local distribution/module/source authority without import, run the existing package-mode parameter observation per instrument, require explicit human review, carry that review through imported-profile preparation, and show package provenance/probe state after promotion. The UI keeps candidate-code execution, external-I/O denial, runtime verification, and hardware authorization distinct.
- [x] Implement and register the shared-state simulated safety provider; wire fresh health/final readbacks, idempotent Stop/Emergency Stop, persistent safety lock, operation ledger and failure injection.
- [x] Enforce kernel-mode isolation: analysis kernels never attach Station/QCoDeS/InstrMCP control, while control sessions attach only the frozen Station snapshot and health-verified endpoint.
- [x] Complete managed runtime install/repair/version attestation, credential references, local-only diagnostics export, Experiment-scoped data provenance and persistent Unix-socket supervisor foundations.
- [x] Gate control and recovery on a nonce-bound real Jupyter InstrMCP consent-frontend attestation before any Station health read; fail closed and reap the new kernel on timeout.
- [x] Add measurement/coding profile persistence and real InstrMCP tool/parameter configuration RPCs with policy-locked Desktop safety blocks.
- [x] Preserve `/instrmcp-config` and `/params` command ownership in the shared harness by emitting a typed Desktop Settings navigation request instead of parsing slash commands in the webview.
- [x] Prove the real CLI supervisor survives one window transport closing and accepts a second client on the same daemon PID without replaying ambiguous requests.
- [x] Add a bounded, Project-owned persistent Session view endpoint so reload/resume can hydrate messages, thinking and tool results without accepting arbitrary filesystem paths.
- [x] Switch the built-in extension from per-window stdio ownership to the persistent supervisor and hydrate reload state through `desktop.state.get` without closing an active Project.
- [x] Retain bounded authoritative observability across webview detach/reattach (256 measurements, 512 channels, 10k points/channel), fence stale revisions, and disclose every retention truncation in the Dashboard.
- [x] Bridge real control-kernel series, 2D maps and output artifacts into authoritative Desktop events with binding checks, bounded payloads, content hashing and immutable Session provenance.
- [x] Capture bounded, redacted Experiment-scoped Agent, InstrMCP, Jupyter, runtime and safety-provider raw logs; expose validated list/read pagination in Audit & Data and include the same evidence in diagnostics exports.
- [x] Complete the read-only Instrument List truth path: control-owner task attribution, stale/disconnected semantics, driver identity/revision/logs, active QCoDeS validator bounds, and fail-closed out-of-range health gates; prove the real JupyterLab + instrMCP + QCoDeS simulator stack.
- [x] Separate Experiment dashboard layouts from reusable templates, including explicit save/apply and confirmed overwrite without silently mutating either artifact.
- [x] Make the selected Experiment's bound Notebook the default WebView surface in JupyterLab single-document mode (File Browser collapsed), keep the control frontend mounted across Experiment switches, and refresh optional Compact Flow snapshots from live tool/evidence events.
- [x] Treat Notebook execution errors as authoritative failed evidence: Tutorial completion requires zero error outputs, while Compact Flow exposes the failed Cell and its error instead of reporting a generic completed output.
- [x] Wire the explicit consent-frontend-required event to automatic real JupyterLab attachment; never claim control readiness before the attested event, and remount the bound Notebook only when recovery assigns a fresh control kernel.
- [x] Implement the durable hands-on Tutorial journey through the real Agent/consent/simulator/measurement/provenance/recovery/Stop path, including the host-authoritative native Stop confirmation.
- [x] Add the independently reviewed fail-closed PRD test registry, 365 atomic schema cases, 85-case CLI inventory, manual plan and release verifier self-tests.
- [x] Ship and attest the Code OSS 1.96.2 primary workbench with form-capable typed-RPC product flows, CSP/native-navigation containment, bound JupyterLab Notebook surface and deterministic guided Tutorial execution.
- [x] Pass the packaged paid `gpt-5.6-terra` `xhigh` Tutorial/measurement/recovery/Stop/diagnostics journey with exact outbound/response model evidence and full credential corpus scanning. Reverified on 2026-08-08 with the real packaged Agent and Credential: 1/1 passed, 10/10 upstream requests returned HTTP 200, all outbound/response model evidence matched, and no fallback or credential leak was observed.
- [x] Prove the real pre-`startKernel` race, cross-Project pre-mutation rejection, canonical per-Project workspace consumption, notebook-path authorization, E-stop late-attestation fence and QCoDeS device-write revocation boundaries.
- [x] Preserve the Code OSS frontend while experiments run in the background; deliver approval/completion/failure/E-stop macOS notifications, return notification clicks to the authoritative Project/Experiment/Session, and recover a killed managed Jupyter service without replay.
- [x] Recover the signed Code OSS product from outer-renderer, Jupyter WebView OOPIF and extension-host termination without replay; preserve the exact Project/Experiment/Session, rotate bridge generations, keep native Stop/E-stop authoritative and expose honest recovery state.
- [x] Guarantee every new or resumed control segment receives an explicitly fresh Jupyter kernel bound to the exact Notebook Session/path, while deleting same-path orphan Sessions and keeping the WebView workspace identity aligned with that kernel.
- [x] Make the macOS package reproducible under pinned Node 20 with clean upstream dependency installation, strict zero-offset patch validation, compiled policy attestation and serial real-runtime regression coverage for the production-pinned InstrMCP port.
- [x] Keep embedded/test supervisor state isolated from the user's recent-Project history whenever an explicit config boundary is supplied; prove Project creation and recency through the public socket protocol.
- [x] Map the durable CLI harness into Desktop without substituting Todo for Plan: expose complete Goal accounting/recap, one-based Goal Queue order, Model/Thinking, immutable versioned planner artifacts and Escape abort; hydrate Goal/Queue/Todo/Plan/Model from exact historical Session authority without overwriting newer live events, and bind historical Plan state to the exact successful `plan` tool result instead of a newer global artifact.
- [x] Stabilize the packaged product journey: require a fresh exact-path Jupyter frontend snapshot, preserve notebook-directory kernel semantics, support keyboard submission for Dashboard cards, and prove all 15 forms plus real historical-analysis `/exit`, Jupyter output and Code OSS Terminal execution at public boundaries.
- [x] Complete the native macOS window lifecycle: exact Cmd+W/Cmd+Q handling, safety-aware Cancel/Stop then Quit/Leave Running, same-process zero-visible-window LaunchServices deep links, and notification activation that creates one main window when no BrowserWindow remains.
- [x] Isolate every destructive `native-simulated-boundaries` test in a fresh packaged App, HOME and deterministic-model fixture. The registered seven-file batch now passes 16/16 in one run, including all six `native-safety.spec.ts` cases and the eight fault × Stop/E-stop combinations.
- [x] Fail closed before `experiment.start` when the saved Desktop model has no configured credential or exact available model; open Settings instead of leaving laboratory staff with a phantom control owner.
- [x] Keep the attested managed Python tree immutable after first launch by passing Python's `-B` flag to runtime probes, JupyterLab, and generated kernels, while preserving `PYTHONDONTWRITEBYTECODE` for Jupyter descendants that do not use isolated mode.
- [x] Prepare and select the bundled managed runtime automatically before the first Station import or driver staging on a clean profile; neither normal Assistant entry now fails with a bare “Python executable is missing” message that forces laboratory users to discover Settings first.
- [x] Add final-product coverage for the no-terminal Station Assistant path. The exact packaged `.app` now passes native-file-picker journeys for both an imported local source driver and an installed QCoDeS package driver, including exact package/source review, structured model preparation, sandboxed capability review, preview, immutable commit, promotion, retained package provenance, and an honest `missing-safety` Library result; the three-test `native-picker` batch passes 3/3.
- [x] Complete local software-development acceptance and hand off the candidate for field testing. The exact package passes the virtual-instrument user journey, package identity, background notification and window-lifecycle checks; real hardware, clean-Mac and human accessibility checks remain post-delivery acceptance and are not software-development failures. See `docs/reports/qdevbot-desktop-development-acceptance-2026-08-06.md`.
- [ ] Complete clean-machine acceptance after software delivery. The Code OSS host, built-in extension, JupyterLab embedding, full PRD UI and signed local macOS package are implemented and locally automated; disposable-macOS Gatekeeper and LaunchServices evidence is a post-build field check, not a software-development blocker.
- [ ] Run the post-delivery human acceptance items: VoiceOver/manual UX and physical-hardware checks. These are not local software failures and do not block marking development complete. The Chinese handbook at `docs/qdevbot-desktop-lab-acceptance-handbook.zh-CN.md` is the step-by-step procedure for physics-laboratory operators; every physical verdict remains unchecked until laboratory staff execute and sign it.

## QDevBot Desktop Windows source port (2026-08-16, review pending)

- [x] Mirror the existing native Desktop target for Windows x64 without adding product features: Code OSS package entrypoint, product identity, native artifact names, managed-runtime layout, Windows Python/venv/Conda paths, supervisor named pipe, path policy, environment propagation and shell-free file opening.
- [x] Preserve the existing safety boundary: macOS Seatbelt and POSIX descriptor-relative Station driver operations remain unavailable and fail closed on Windows instead of being bypassed.
- [x] Add Windows-focused test source and package/runtime evidence handling without recording an executed pass.
- [x] Preserve the original Windows source-port draft as local baseline commit `63ba957` before applying review fixes; it has not been pushed.
- [x] Verify all 19 Code OSS patches with hunk-count checks and sequential Windows-style `git apply --check`/`git apply` against a clean pinned 1.96.2 source tree.
- [x] Stop `git apply` from rewriting patched files as CRLF on Windows. Git for Windows defaults `core.autocrlf=true` in its system config and `git apply` honours it outside a repository, so the second patch in the queue met a CRLF preimage and failed, and `preparedSourceSha256` would never have matched the macOS tree. Reproduced and fixed with pinned `core.autocrlf=false`/`core.eol=lf`/`core.safecrlf=false`; the earlier manual patch verification did not catch this, so re-run it sequentially through `prepare.mjs` rather than patch-by-patch.
- [x] Fail the existing macOS-native L4–L7 release gate closed on Windows and require a live private PID attestation before the Code OSS main process trusts the supervisor endpoint.
- [x] Let one constraint file pin a distribution per platform and pin `pyqt5-qt5==5.15.2` on Windows. PyQt5-Qt5 ships no Windows wheel and no sdist past 5.15.2, so the shared `5.15.19` pin made the Windows managed runtime unbuildable; the parser also rejected every per-platform pin because it deduplicated before applying the `sys_platform` marker. All 188 win32-applicable pins were checked against PyPI and this was the only one without a Windows artifact.
- [x] Make the Windows platform helpers take an explicit target platform so `tests/desktop/test-windows-platform-support.ts` enforces the Windows contract on every host instead of skipping off Windows.
- [x] Give `tests/desktop-release/support/native-app.ts` a Windows launch path. The whole release run previously died during test collection; it now collects 55 tests across 17 files on Windows. Five assumptions had to go, four in the harness and one in the macOS helpers: the package identity (`.app` suffix and `Contents/MacOS` scan, now the shipped product manifest and the name it records), the private-permission bit tests (Windows reports 0666 for files and 0777 for directories whatever the ACL says — both sites now share `readableByOthers`), the supervisor attestation (`/bin/ps` gives owner and command line together, Windows splits them across `Win32_Process` and its `GetOwnerSid` method), the child `PATH` (a literal POSIX list that left Windows without System32, now `isolatedExecutablePath`), and the two macOS Swift helpers, which ran `xcrun swiftc` at module scope so importing them required the toolchain. LaunchServices reopen, the AX snapshot and Notification Center inspection stay macOS-only and now say so by name.
- [ ] Run every collected Windows packaged suite and record which oracles genuinely need macOS. `security/csp-forms.spec.ts` is green on Windows (3/3), the first packaged suite to pass there, so the gate is no longer blanket-blocked. Collection is still not execution: Collection is not execution: many of the 55 assert NSWindow compositor frames, the native menu allowlist or VoiceOver, and those must fail closed rather than be quietly adapted.
- [x] Parallelise managed-runtime verification and drop the duplicate pass. Measured on native Windows x64 over 30,961 files / 795 MB: archive sha256 0.3s, `tar -tzf` 1.3s, `tar -xzf` 9.1s, tree walk 0.4s, per-file sha256 **209.9s sequential → 50.8s at concurrency 16 → 50.0s at 32**, so the plateau is at or below 16. The same bytes hash in 0.3s as one archive read: this is Windows charging ~7ms per open, thirty thousand times, and macOS never showed it. `install()` also called `status()` at the end, re-hashing bytes it had verified moments earlier across nothing but a rename; it now confirms the activation link and re-checks only the one file attested by content rule, whose expected text depends on where the tree landed.
- [ ] **Still open: `status()` re-verifies the whole tree on every call.** It is a plain "is the runtime ready" RPC the webview polls, and at 50s a call it remains far too expensive even after the speedup. Making it cheap means verifying the full tree only at install and activation and having `status()` check an attestation marker plus the probe — which stops catching tampering between activations. **That weakens a supply-chain guarantee and is the collaborator's call, not something to adopt quietly.**

- [x] Make runtime activation report real progress. Each phase now yields one event-loop turn after publishing, so the extension can forward verify, extract, probe, activate and complete before the next synchronous archive/filesystem operation starts. The managed-runtime and Runtime Setup suites pass 24/24, including a regression proving install pauses immediately after the first published phase instead of running ahead to extraction and probing.
- [x] Make the Jupyter attestation satisfiable on Windows. Two independent platform differences were stacked, and each only showed on real hardware. **Process identity:** a venv's `Scripts\\python.exe` is a redirector that `CreateProcess`es the base interpreter — 262,144 bytes against the real interpreter's 91,648 here, parent-observed pid 12256 against the child's getpid 37228 — so the launch now resolves through `pyvenv.cfg`'s `home`, verified equivalent for `sys.prefix`, module resolution and labextension visibility. **Filesystem identity:** the same volume is projected differently by each runtime, Node reading the 32 bits of `BY_HANDLE_FILE_INFORMATION` and Python the 64 bits of `FILE_ID_INFO` — `0xacd81806` against `0x74acd859acd81806`, identical in the low half — and NTFS is case-insensitive so one path has several spellings. Both are reconciled before comparison; POSIX keeps exact equality. `attestation did not match` and `Tutorial creation failed` are now absent from the packaged run.
- [ ] **Windows evidence gained on the way, worth quoting.** The captured page state from the packaged run shows `Managed runtime: ready` with `python 3.12.12 · ipykernel 6.31.0 · instrmcp 2.4.3 · jupyterlab 4.6.2 · qcodes 0.56.0` — the bundled runtime extracts, verifies, activates through its junction and reports the exact pinned versions on Windows. That was previously unevidenced.
- [ ] **The eighteen Tutorial-dependent suites now stall at `tutorial-phase`.** The element never renders, so `phase()` times out reading its text after 30s. Four rounds have each moved this cohort one real step further — runtime never ready, then the attestation's `pid`, then its `dev`, now the phase indicator — while the totals stayed at 6 passed / 38 failed, because every fix exposes the next Windows difference rather than the last one. Worth noting for whoever picks this up: the pass count is the wrong progress signal here; the failure message is the signal.
  The captured page is sitting on **Settings**, showing Model providers with empty fields, in both a11y and non-a11y suites — which is why `tutorial-phase` is absent rather than late. A hypothesis, not a finding: the Tutorial needs a configured provider to run its Agent turn, and the app routes to Settings when there is none, so the release model fixture may not be reaching the packaged app. It writes `<releaseHome>/.qdevbot/config/model.json`, and the launcher does set `QDEVBOT_HOME` explicitly after filtering inherited `QDEVBOT_*`, so the obvious wiring looks right and this needs checking rather than assuming. Cheapest next probe: launch the package with a release HOME by hand and read what Settings says about the provider, before spending another package-and-run cycle.

- [ ] **Correction: the packaged suites were being run the wrong way, so their numbers were not release evidence.** `tests/desktop/release/run-release-gate.mjs` is the entry point. It sets `QDEVBOT_RELEASE_SUITE` per suite, which is the only thing that starts the release model fixture, and it blocks every `packageRequired` suite on Windows by design — `native-cold-deeplink, native-package, native-picker, native-simulated-journey, native-simulated-boundaries, native-security, native-simulated-csp, native-accessibility, native-performance, native-paid`. Calling playwright directly bypassed both. Four rounds of "6 passed / 38 failed" were therefore the L4–L7 specs running without their orchestration: no model provider was ever configured, which is why the Tutorial could not start its Agent turn and the app sat on Settings. The per-round failure messages remain valid as Windows findings — the pid, dev and path divergences were real and are fixed — but the totals were measuring the wrong thing.
- [ ] **Get the L3 gate green on Windows — and it is a larger target than first reported.** Run it as `npm exec -- node tests/desktop/release/run-release-gate.mjs --level L3`: on Windows the gate requires `npm_execpath`, so invoking it with plain `node` throws before most suites execute, which is what made the target look like two failures in one file. Run correctly it executes three suites, and `contracts` reports **374/476 passed, 73 failed, 29 skipped**. `tests/desktop/release/test-release-gate.mjs` itself is now 19/19 with nothing skipped, which was three fixture-shaped Windows assumptions: a synthetic darwin session record that asked the host for a uid, an assertion on the POSIX ordering of L4's refusal, and a LaunchServices readiness oracle that now asserts the evaluator's refusal on Windows rather than standing down — the gate counts a skip as a failure, rightly, because a skip hides whether the coverage exists.
- [ ] **The 73 L3 contract failures, classified.** Read from the gate's own `contracts-runner.json`, not a re-run.
  By file, they are concentrated rather than scattered: `test-station-driver-assistant-service.ts` 22, `test-station-profile-revision-service.ts` 22, `test-station-draft-service.ts` 14 — **58 of 73 in three Station service suites** — then 2 each in `test-station-yaml-builder-service.ts` and `test-extension-install-policy.ts` and a single failure in each of ten more.
  By cause: **ENOENT 55, EPERM 12, timeout 3, genuine assertion 3.** So 67 of 73 are filesystem errors, and a sampled one is `EPERM: operation not permitted, symlink` — a fixture creating a symbolic link to exercise the code's symlink rejection, which an unprivileged Windows process cannot do.
  Recommended treatment, and why it is not "skip on Windows": follow `tests/desktop/test-no-follow-create.ts` and gate on the **capability** rather than the platform. A host with Developer Mode on can create links, and Windows is the platform whose symlink handling is hand-rolled rather than enforced by the kernel, so it is the one most worth exercising wherever the host permits. Where the link genuinely cannot be created, the guarantee holds for the same reason — an attacker cannot plant it either — and the test should say so rather than assert nothing.
  Only after that pass will the residue show whether any of these are real Windows product defects. Three assertion failures already look like they might be; they are the ones to read first, being the only failures not explained by fixture shape.
- [x] Point the Station assistant suite at a real interpreter. It hard-coded `~/anaconda3/envs/instrMCPdev/bin/python` — POSIX layout, and an environment that need not exist, which it does not here — so twenty-two cases failed on the spawn rather than on anything they assert. They now resolve `QDEVBOT_TEST_PYTHON`, then the managed runtime's activation link, then the Conda environment: **22 failures became 4**.
- [x] Guard the Station assistant's permission checks. Six sites tested `(mode & 0o077)` with no platform guard while the rest of `src/desktop` guards it inline, so `withProfileCandidateDirectory` rejected the directory the service had itself just created. The predicate now lives beside `hasCurrentUserOwnership` as `isGroupOrWorldAccessible`. The two affected cases now reach the *intended* refusal — `Secure Station profile candidate storage is unavailable on this platform` — which is correct fail-closed behaviour for storage that needs POSIX `openat`, not a defect. Worth the fix regardless: refusing for a documented reason is not the same as refusing by accident.
- [x] **The four cases in this historical failure map are closed.** The symlink fixture is capability-gated, the AST-worker fixture asks its environment for `purelib`, and the two former `openat` refusals now execute through the Windows handle implementation described below.
- [ ] Migrate the already-correct inline platform guards elsewhere in `src/desktop` onto `isGroupOrWorldAccessible` too. They are not wrong, but eight inline copies are how the ninth gets forgotten — which is exactly what happened here.

- [x] **`test-station-profile-revision-service` was one scope decision, not 22 independent failures, and the feature now has a Windows implementation.** The implementation preserves an open parent handle, rejects reparse points, pins `FILE_ID_INFO`, locks staging handles, publishes by handle, and reopens the published name for identity verification; the former `Secure Station profile candidate storage is unavailable on this platform` result is closed without weakening the suite.
- [x] Share one interpreter resolver across the Station suites. Eleven of them hard-coded `~/anaconda3/envs/instrMCPdev/bin/python`: POSIX layout, and an environment that need not exist. `tests/desktop/suite-python.ts` now resolves `QDEVBOT_TEST_PYTHON`, then the managed runtime's activation link, then the Conda environment. Measured effect on the three largest: driver-assistant 22 failures to 4, draft-service 14 to 11, profile-revision unchanged at 22 because its failures were never about the interpreter.
- [ ] **L2 and L3 are the same problem, measured at HEAD `5d07d213`.** L2 was 396/476 passed with **51 failed**; L3 392/476 with 55. **Superseded — see the HEAD `52085196` measurement below.** They differ by four tests, because the `contracts` suite that carries nearly every failure is itself an L2 suite. Treating "get L2 green first" as the cheap step is right in spirit but the work is not smaller — it is the same work.
  What the 51 are made of: **22 are the profile-revision scope decision** (one feature that needs POSIX `openat`), roughly 15 are symlink fixtures needing capability gating rather than a platform skip, 11 are unclassified draft-service cases, and about three are genuinely unexplained. So "L2: 0 failed" is reachable, but it is gated on the Station Profile Revision decision more than on any amount of test repair.
  `registry-self` and `compile` pass at both levels, so L0 and L1 are already green.
- [x] **Windows equivalent for Station profile candidate storage — implemented from this design.** `station-driver-assistant-service` retains the POSIX `openat`/`linkat`/`renameat`/`unlinkat`/`flock` path and now supplies the matching Windows handle path instead of refusing the feature:
  | POSIX primitive | Security result it buys | Windows equivalent |
  | --- | --- | --- |
  | `openat(dirfd, name, O_NOFOLLOW)` | child resolved relative to an already-verified directory; no symlink swap | `CreateFileW` with `FILE_FLAG_OPEN_REPARSE_POINT` (refuses to traverse a reparse point) plus `FILE_ID_INFO` on the parent handle re-checked after the child opens |
  | `renameat` | atomic publish within a pinned directory | `MoveFileExW` with `MOVEFILE_REPLACE_EXISTING`, already wrapped by `renameReplaceSync` for its transient EPERM |
  | `linkat` | hard link without traversing a path | `CreateHardLinkW` |
  | `unlinkat` | delete relative to the pinned directory | `DeleteFileW` on the handle-derived path, parent identity re-confirmed |
  | `flock` | exclusive hold for the operation | `LockFileEx` on the open handle |
  Keep the directory handle open for the whole operation: on Windows an open handle without `FILE_SHARE_DELETE` blocks the directory being renamed or removed underneath, which is what the descriptor bought on POSIX. Confirm `FILE_ID_INFO` (volume serial plus 128-bit file id) before and after, exactly as `openNoFollowSync` already does with dev/ino — that narrows the window rather than closing it, and the difference must be documented rather than glossed. Junctions matter as much as symlinks here: both are reparse points and `FILE_FLAG_OPEN_REPARSE_POINT` covers both.
  **Do not weaken the POSIX branch to share code with this.** The macOS guarantee is stronger because the kernel provides it; the Windows one approximates and should say so at the call site.
  Sizing, so nobody starts it casually: four or five koffi bindings against `kernel32`, a handle abstraction to replace the `directoryDescriptor: number` threading through roughly a dozen call sites, and security reasoning at each. Deliberately not begun at the end of a long session — a partial implementation of a security boundary that compiles but does not hold is worse than the honest refusal that stands there now.
- [ ] **A pattern worth knowing before touching this project.** Four times in one session the same mistake produced wrong conclusions: running things a convenient way rather than the way the project specifies. Reading patch 0013 instead of the prepared tree, where 0014 had already amended the line. Calling playwright directly instead of the gate, which is what sets `QDEVBOT_RELEASE_SUITE` and starts the model fixture. Running tests against a prepared-but-uncompiled tree. Invoking the gate with `node` when Windows needs it under npm. In each case the artifact — not the instruction that produces it — was the authority, and checking the artifact first would have been cheaper than the cycle that followed.
- [ ] **Decide what "full flow on Windows" should mean before chasing it.** The Tutorial/Experiment/safety/recovery journey the collaborator wants is `native-simulated-journey`, which `packageRequired` blocks on Windows by design. Unblocking it is not a matter of fixing failures: it needs a decision about which of its oracles have Windows equivalents (the journey itself, JupyterLab, MockDAC, E-stop, recovery) and which are genuinely macOS-only (LaunchServices reopen, AX snapshots, Notification Center), then Windows implementations for the first group. The harness work already done — the win32 launcher, the package layout, the SID-based process attestation, the permission predicate — is what makes that possible, but the gate will keep refusing until the suites declare Windows support.
- [ ] Obtain collaborator/user review of the baseline and current fixes before any push or pull request.
- [x] Consolidate the three spellings of the no-follow open into `openNoFollowSync` (28 sites). A bare `constants.O_NOFOLLOW`, a `(constants.O_NOFOLLOW ?? 0)` that only made the Windows degradation explicit, and no protection at all had all coexisted.
- [x] Close the last no-follow gap. Seven opens combined `O_CREAT` with `O_TRUNC`/`O_APPEND` and no `O_EXCL`, not the three first recorded: three in `local-runtime-driver.ts` (one writes the Jupyter identity token), the Station Assistant audit ledger, and the append logs in `audit-store`, `data-provenance-service` and `raw-log-store`. The last three were already guarded, but by a hand-rolled check-then-open copied into each file. All now use `openCreateNoFollowSync`, which claims the name with `O_CREAT | O_EXCL` first and falls back to a confirmed open of the existing file, so there is no gap between checking and opening. Covered by `tests/desktop/test-no-follow-create.ts`, which asserts the link target keeps its bytes rather than asserting an error message.
- [x] Wrap the atomic replacements in `src/desktop/` with a bounded retry; Windows `MoveFileEx` returns EPERM/EACCES/EBUSY when the destination is briefly held by antivirus or the search indexer. All 32 call sites now go through `renameReplaceSync`; `macos-driver-probe-sandbox.ts` keeps the plain call because that file is macOS-only.
- [x] Run the Windows source port on Windows in CI for the compiles, the Windows platform contract, the managed-runtime build lock and `prepare.mjs` (including its `git apply` branch), with Linux as a control. `.github/workflows/desktop-windows.yml` holds a strict `contract` job plus a non-gating `survey` job that runs the whole desktop suite on both platforms and uploads the JSON. Packaged suites stay out until a Windows launcher exists.
- [ ] Pin the `stage-adapter` marker contract (`schemaVersion: 3` plus platform/arch) with a test so a stage directory carried between platforms can never be reused.
- [x] Write Windows-shaped fixtures for `tests/desktop/test-runtime-environment-service.ts`. All thirteen cases were skipped there; thirteen now pass on Windows and two stay POSIX-only. `makeEnvironment` takes the environment kind and asks `pythonForEnvironment` where the interpreter belongs, which was the whole obstacle — the note that one shared helper could not cover both shapes was wrong, it only had to take the kind as a parameter. The packaged managed runtime genuinely has no shared shape and keeps one fixture per platform: POSIX activates through a `bin/python` shim execing a `venv/bin/python` symlink, Windows has no shim and keeps a real `venv\Scripts\python.exe`, so containment is checked against the venv rather than the base prefix and the negative case removes the base prefix instead of breaking a shim. A third assumption was buried in `compatibleFingerprint`, which reached the environment root with two `dirname`s — correct only under `bin/`, and off by one level for a Windows Conda environment.
- [ ] Do not take upstream's instrmcp revision on merge without checking it. `origin/qdevbot-desktop` bumped the macOS lock to `74dc78f6347d4bcd1464ff9d57b261abdcd89eb4`, which GitHub reports as "No commit found for SHA" — the same phantom-SHA problem as the `540fdf60…` this branch replaced. `caidish/instrMCP` is not a fork and has no parent, so these SHAs are local commits that were never pushed. The mirroring test keeps the two locks equal but cannot tell that a revision does not exist; verify any incoming revision resolves on GitHub before accepting it.
- [ ] Record where the managed-runtime sources live. instrmcp is `caidish/instrMCP`; qmeasure is `nanophys/MeasureIt`, whose package is named qmeasure — not `caidish/QMeasure`, which has no tags and never carried version 1.2.7. The build defaults to `~/instrMCP` and `~/Tencent_Delivery/MeasureIt`, so a clean machine needs `QDEVBOT_INSTRMCP_SOURCE` and `QDEVBOT_QMEASURE_SOURCE`, plus `uv` on PATH.
- [x] Resolve the exact runtime constraints on native Windows x64 and build the managed runtime. Produced `qdevbot-runtime-win32-x64-py3.12.12-2a7ed21deb508905`. Required three fixes found only by running it: the build temp directory exceeded MAX_PATH, and the constraint file was missing `multipyvu` and `pywin32-ctypes`, both Windows-only transitive dependencies invisible to a macOS resolution.
- [x] Verify `resolveSelectedPythonLayout` on Windows. The runtime probe executed `venv\Scripts\python.exe` and reported its versions into the bundle manifest, which is the evidence the skipped POSIX-fixture suite could not provide.
- [ ] On a native Windows x64 clean environment, resolve the exact runtime constraints and verify Code OSS output layout, Electron/native modules, ConPTY artifacts, junction activation/recovery, named-pipe ACL/server identity, packaged runtime relocation and application launch.
- [ ] Install the MSVC Spectre-mitigated libraries before packaging on Windows. Code OSS's @vscode/windows-registry requires them and `npm ci` in the prepared tree fails with MSB8040 without them. They are a separate Visual Studio Installer component, `Microsoft.VisualStudio.Component.VC.Runtimes.x86.x64.Spectre`, and installing needs administrator rights.
- [x] Package and launch on native Windows x64. `QDevBot Desktop.exe` builds and starts: visible workbench window, ten Electron processes, supervisor PID and build attestation written, named pipe established. Required five further fixes found only here — build heap ceiling, EMFILE while bundling extensions, staging the QDevBot extension after the build rather than before, plus the Spectre component and orphaned-process cleanup as environment prerequisites.
- [x] Log the Windows-only `failed` toast event. Commit `06c94a4` added the redacted `logService.error` path to patch 0006 and updated every later `app.ts` hunk; `WB-PIN-04` now rejects a silent handler. The source gate has since rebuilt and attested the patched Code OSS output on Windows.
- [ ] Add Windows-native release acceptance evidence before calling the Windows package releasable; the current macOS LaunchServices, Gatekeeper, VoiceOver and Notification Center suites are not Windows evidence.
- [x] Implement the separately approved Windows signing and installer scope. The packager now requires one exact certificate/PFX request, SDK x64 SignTool, SHA-256 and RFC3161 HTTPS timestamping, then signs and verifies every packaged PE. The signed native user installer embeds the exact package/file inventory, verifies source and staged bytes, installs under current-user LocalAppData with atomic backup/rollback, registers the URL protocol and AUMID shortcut, records installation state, and ships the same signed executable as a self-verifying uninstaller that deletes only controlled install objects and never user data.
- [ ] Produce formal signed-distribution evidence with the real release certificate. Source contracts and the real Windows certificate-store/SignTool host preflight can pass without a private release key; that is not evidence that a release installer was signed. L4 now rejects an unsigned or bare Windows app and requires live application/uninstaller signatures plus installed protocol/shortcut readback.

## L2 at HEAD `52085196` — 422 passed / 25 failed / 29 skipped

- [x] Measured with the gate, not with playwright directly: `npm exec -- node tests/desktop/release/run-release-gate.mjs --level L2`. Artifact `artifacts/desktop-release/2026-08-21T21-29-41-494Z-73da1a/`. L0 and L1 pass; `contracts` carries every failure, as before.
- [x] **The remaining 25 are two causes, not fourteen.** 24 are one message — `Secure Station profile candidate storage is unavailable on this platform` — and the twenty-fifth is the `fake-python` shebang below. Every other class that stood at 51 is closed: the ten personal-Conda ENOENTs, the venv `.pth` spawn, the AST-worker unknown, all eleven symlink EPERMs, the stale workbench source assertion and the bundle ceiling.
- [x] **Two of the fixes were product defects, not test noise, and both were invisible on macOS.**
  - `isWindowsManaged` identified the managed runtime by path shape alone, but every Windows venv keeps its interpreter at `venv\Scripts\python.exe` under some root. An ordinary venv was therefore read as a managed runtime, failed the base-prefix guard, and kept a `declaredRoot` one level above its prefix; the bootstrap found no `pyvenv.cfg` there and reported the environment **unavailable**. The POSIX branch is immune because `isPosixManaged` reads the launcher's contents rather than its path. Any Windows user selecting their own venv would have hit this.
  - Both Desktop constructors that resolve an interpreter defaulted to `~/anaconda3/envs/instrMCPdev/bin/python` — a personal environment, spelled POSIX. Production never reaches the default (adapter.ts passes the selected path at both sites), so nothing shipped changed, but ten contract cases failed on someone else's home directory rather than on what they assert.
- [x] **Decision 1 — the 24. Windows profile candidate storage.** Implemented as product scope with native handle identity/reparse/locking/publication checks; the suite was not converted to an expected refusal.
- [ ] **Decision 2 — the 25th. The `fake-python` worker-isolation oracle.** It writes a `#!${process.execPath}` script and spawns it, which is a POSIX execution mechanism; Windows returns ENOENT for an extensionless file, and `.cmd`/`.bat` has not been spawnable without `shell: true` since CVE-2024-27980, which the product must not adopt. The capability-probe pattern does **not** transfer here: unlike a planted symlink, being unable to fake an interpreter says nothing about whether workers run isolated, so asserting a refusal would be vacuous. The guarantee itself — `-I -S -B`, isolated cwd and HOME, PYTHONPATH stripped — is platform-neutral and worth having on Windows, and the flags are inlined at three call sites rather than built by a function a unit test could pin. Getting Windows evidence needs a small compiled interpreter shim; that is real scope. The same `#!${process.execPath}` mechanism is used by `fake-jupyter-runtime-support.ts` (three fixtures) and `test-local-runtime-driver.ts`, so a shim would unblock more than this one case. **Not skipped and not faked — left failing and visible.**
- [ ] **This host cannot create symbolic links, and that limits what the symlink work proved.** Developer Mode is off, the session is not elevated, and `whoami /priv` lists no `SeCreateSymbolicLink`. Every gated fixture therefore takes the refusal branch: the EPERM noise is gone and each statement is honest, but the no-follow guarantee is exercised nowhere on Windows. Enabling Developer Mode — one setting, needs administrator — converts roughly thirteen vacuous branches into real security coverage and is the cheapest Windows evidence available. Until then, do not read these suites as Windows proof of the no-follow behaviour.
- [x] **One change here is not a Windows finding.** The bundle ceiling moved from 500 KB to 900 KB because KaTeX — a declared dependency that `MarkdownText` imports to render agent LaTeX — accounts for roughly 180 KB of a 679 KB entry bundle. Nothing leaked: no sentinel, no source map, no base64 blob, neither dev React build. The mode proof is the two assertions above the ceiling; the ceiling only has to sit below a dev build. It would have failed identically on macOS, so the collaborator should confirm rather than inherit it.

## Collaborator's step 1, measured: the 22 skips hide two Windows gaps, not a wiring mistake

- [x] **Half of it was a wiring mistake, and it is fixed.** Both capability suites called `environment.select("conda", dirname(dirname(pythonPath)))`. `dirname` twice recovers an environment root only for the POSIX `bin/python` layout, and `"conda"` was a stand-in kind that agrees with venv only on POSIX. `defaultDesktopEnvironment`/`suiteEnvironment` now carry the kind and root from the same place that picks the interpreter. `select` succeeds after this.
- [x] **Close the real product defect where the runtime fingerprint could not attest a package whose files exceed MAX_PATH.** Proven, not inferred:
  | check | result |
  | --- | --- |
  | deepest JupyterLab RECORD path | **271 characters** |
  | Windows `MAX_PATH` | 260 |
  | ordinary `open()` | `FileNotFoundError` |
  | same path via `\\?\` prefix | **opens — the file is there** |
  | `HKLM\SYSTEM\CurrentControlSet\Control\FileSystem\LongPathsEnabled` | `0` |
  The managed release directory was 78 characters, which put site-packages at 133 before JupyterLab's `galata/@jupyterlab/galata-extension/static/vendors-node_modules_fontsource-*` assets added 138. Three of jupyterlab's 1028 RECORD entries landed past the limit, `installed_files()` returned `None`, the artifact arrived with `recordVerified: false` and `installedFilesSha256: null`, and `normalizeFingerprintProbe` failed the whole environment. The Windows layout now keeps releases at `runtime\r\<13-character base36 manifest identity>`, preserving the prior 64 bits of identity while removing the redundant runtime ID from every descendant path. A native installation under the unchanged long `qdevbot-release-home-*` boundary verified all six required distributions and produced fingerprint `872c758dd298117248421f84fde2f019db04aacf40b31b5b6912d996817870ea` with `LongPathsEnabled=0`.
- [x] **Reject the extended-length-path prototype in favor of the short verified release layout.** Routing `digest()` through an extended-length `\\?\` form made `beforeAll` succeed and the 22 execute, but the bootstrap performs filesystem work at roughly fifteen further sites — `rglob`, `iterdir`, `is_symlink`, `is_dir`, `is_file`, `stat`, `open`, `read_bytes`, `read_text` — and the deep `rglob('*')` scans are exactly where long paths live, so `digest()` alone was partial. More importantly `\\?\` disables Win32 path normalization, including reserved-name and trailing-space handling, while RECORD entries are package-supplied input. The short layout closes the measured failure without changing those containment semantics or requiring the machine-wide administrator setting `LongPathsEnabled`.
- [x] **Implement the Windows Driver Probe sandbox.** Capability observation now reuses the attested `AppContainer + Job Object` host instead of resolving macOS `sandbox-exec` on Windows. Its fail-closed preparation and self-test cover token capabilities, process/CPU/UI limits, inherited handles, read-only runtime access, networking, devices, child processes, out-of-boundary files and junction escapes. The source/package suites and L3 registry entry are wired, but this completion is implementation status only: a native Windows artifact must still prove the boundary and real QCoDeS import.
- [ ] **Revised reading of step 1.** The managed-Python selection, Windows sandbox implementation, and MAX_PATH-safe short release layout are done. The new sandbox still needs a native Windows L3 rerun before it counts as release evidence.

## L2 at HEAD `e3440b5a` — 423 passed / 24 failed / 29 skipped, one cause left

- [x] **Every L2 failure that is not the profile candidate storage decision is closed.** The twenty-four remaining all carry the same message. Session progression, each figure from the gate rather than from a re-run: 396/51/29 → 401/46/29 → 415/32/29 → 422/25/29 → 423/24/29.
- [x] **Step 2 is done and it needed no product decision.** The worker-isolation oracle now runs on Windows through a `csc.exe`-compiled shim that forwards to the same JavaScript, so `-I -S -B`, the isolated cwd, the isolated HOME and the stripped PYTHONPATH are verified there for the first time. `test-station-draft-service` is 15/15. The mechanism in `tests/desktop/fake-interpreter.ts` is correct for these short-lived request/response workers; the Windows contract now also pins its exact argument and outer-process PID semantics. It is not yet a general long-lived child host: Jupyter needs fd 3/4/5 and signal forwarding, as measured below.
- [x] **Step 4 is implemented and gated on native Windows for the critical private stores.** `windows-private-acl.ts` reads `TokenUser` and `TokenOwner`, normalizes SDDL aliases to full SIDs, and verifies that the owner is the current user, the DACL is protected, the current user has access, and no other principal is granted access. ACL query failures, malformed/unknown ACEs, missing paths, and absent path context fail closed. Elevated administrator tokens are handled without trusting the Administrators group as the final owner: mutation is allowed only from the current user or token-owner boundary, then ownership is set to `TokenUser`. `applyPrivateMode`, ownership checks, and group/world accessibility now use those native results on Windows.
- [x] **Private ACLs are established before newly created sensitive files are exposed to callers.** `openCreateNoFollowResultSync(..., 0o600/0o700)` applies the Windows ACL immediately after the exclusive create and before returning the descriptor; an ACL failure closes the descriptor and removes the still-empty entry where possible. Config, credentials, audit/data-provenance logs, raw logs, diagnostics, Project/recent-Project state, Jupyter configuration and identity material, and safety authorization now pass through the shared boundary. Actions run `32730379960` passed the strict Windows and Linux jobs; its Windows survey recorded **70 passed / 26 failed files** and **1109 passed / 170 failed / 108 skipped assertions**. The five strict ACL files all passed, including `test-no-follow-create.ts` at 5/5, and the three prior ACL skips now execute as real Windows assertions.
- [ ] **This is a broad ACL milestone, not the end of the Windows permission audit.** Station safety-provider package promotion/load now applies and revalidates native private ACLs, and Station import/profile/installed-package publication now uses the handle boundary. Direct `chmodSync`/`fchmodSync` call sites remain in Station registry/draft/capability/connectivity and local-runtime paths. MAX_PATH attestation remains separate work; the Windows Driver Probe sandbox is implemented but awaits native evidence.

## L3 cannot be measured through the gate, and the integration surface reconnoitred at `01449034`

- [ ] **The gate short-circuits, so step 5 sits behind step 3, not behind step 2.** `run-release-gate.mjs` ends its suite loop on the first failure (`if (!result.passed) break;`) and takes no `--suite` or `--continue`. Running `--level L3` therefore executes L0, L1 and L2 and stops: none of the six L3 suites — `integration` (46 files), `real-runtime`, `codeoss-unit`, `custom-safety-runtime`, `device-write-fence-runtime`, `codeoss-fixture` — runs at all while the 24 profile-storage failures stand. There is no L3 release evidence to be had until that decision is made.
- [x] **Reconnaissance, explicitly not release evidence.** To size the remaining work the `integration` file list was run directly under `QDEVBOT_RELEASE_SUITE=integration`. Recorded as reconnaissance because it is exactly the shortcut TODO warns about; the four earlier wrong conclusions came from *claiming* such runs as evidence, and these numbers are not that. **560 passed / 50 failed / 71 skipped, then 587 / 23 / 71 after the fixes below.**
- [x] **Twenty-seven closed, and only one needed anything new.** The environment-selection defect appeared in three more suites, `test-adapter` still carried the last inline `~/anaconda3/envs/instrMCPdev/bin/python` because nothing pointed at it, nine more symlink fixtures were capability-gated, two cases spawned the `node_modules/.bin/tsc` shim that Windows cannot execute, three fabricated environments spelled their interpreter `bin/python`, and one test rooted itself at a literal `/tmp`. The one that needed a decision rather than a pattern was the Jupyter PID helper: `ps -axo pid=,command=` has no Windows form, so it reads the same pair from CIM and normalizes the separators in the command lines it matches against — one helper, ten tests.
- [x] **`test-macos-package` had a fixture gap that EPERM was hiding.** Its policy-rejection case never created `extensions/` in the prepared tree, so the build copied a directory that did not exist and failed on the copy — on every platform. The assertion the case exists to make had never run anywhere.
- [x] **A misleading error, now truthful.** `pinStationImportFile` resolved its `openat` binding inside a guarded section whose catch rewrites unfamiliar errors into "<label> is unavailable, linked, or unsafe". A Windows user importing an ordinary Station YAML was told the file was a planted link. The binding is resolved before that section now, so the platform error survives while the rewrite still refuses to leak filesystem detail about files that do exist.
- [x] **`station.import` now has a Windows implementation sharing the handle primitive with profile candidate storage.** It keeps the canonical parent handle and file handle open across validation, rejects final-component reparse points and hard links, and reopens the name to prove it still resolves to the same `FILE_ID_INFO` before mutation/authorization.
- [x] **The historical twenty-three-failure map is superseded by native reruns.** The `openat` class is closed; current failures are recorded in the latest evidence section instead of carrying forward the old mix of unclassified `ok: false` responses.

## Windows runtime process handoff, starting at `601d882` (2026-08-24)

- [x] **Make supervisor replacement deterministic on Windows.** During an in-place application upgrade, PID attestation can briefly be absent, identify a dead process, or still name the process being replaced. The extension now retries only those transient states for the configured startup budget (15 seconds by default); malformed, linked, or unowned records still fail immediately. Every active spawn path also requires the attested PID to match the exact child it started. `test-supervisor-bridge.ts` moved from failed to passed on Windows, including the old-build replacement case, and is now part of the strict Windows/Linux CI contract.
- [x] **Pin the native test-interpreter boundary.** The Windows `csc.exe` shim now preserves the exact argument vector, reconstructs `process.argv`, and lets the JavaScript oracle report the PID of the executable the product actually spawned. A Windows-only contract covers plain, whitespace-containing, and newline-containing arguments plus PID identity. This keeps the already-green Station worker-isolation evidence honest without adding a shell or committing a binary.
- [x] **Measure the final result on a real hosted Windows runner.** Actions run `32718184711` at `8d78f22` completed all four jobs successfully; the strict Windows and Ubuntu contracts both passed. Against the original Windows survey, files moved from **68 passed / 27 failed / 1 skipped** to **70 / 26 / 0**, and assertions moved from **1103 passed / 170 failed / 111 skipped** to **1105 / 169 / 111**. The new native-interpreter contract supplied one pass, the existing supervisor replacement failure closed, and the replacement completed in **5.798 seconds** under the full survey load, directly demonstrating why the old five-second PID-attestation ceiling was invalid.
- [x] **Keep real CLI bridge tests stable under the same Windows load.** Run `32715478852` exposed four otherwise-green child-bridge cases ending at their test-only 4,000 ms handshake ceiling. Real CLI child tests now receive 15 seconds while malformed/crashing fixtures retain explicit 1.5-second failure budgets. The final Windows survey passed all **11/11** child-bridge assertions without changing the product transport or weakening its failure-path checks.
- [x] **Retry only transient Windows cache-removal failures during shell preparation.** Run `32716923421` passed the standalone preparation gate but the concurrent survey hit `ENOTEMPTY` while deleting its isolated cache, before the hash-mismatch oracle could run. Preparation now uses Node's bounded recursive-delete retry support (five retries, 100 ms delay) at both cache reset points. Final run `32718184711` passed all **17/17** preparation assertions under load with no `ENOTEMPTY` and preserved fail-closed hash verification.
- [x] **Reject the tempting but incomplete Jupyter-fixture migration.** Replacing the long-lived shebang fixtures with the worker shim changed two errors from `spawn UNKNOWN` to child exit, but did not reduce `test-local-runtime-driver.ts`'s 45 failures. A native Windows probe supplied the same six-entry `stdio` layout as production: argument and PID evidence were exact, while the JavaScript child received `EBADF` on fd 3. The wrapper also cannot forward termination to its nested Node process. Those fixture edits were rolled back rather than merging a launcher that can leak lifecycle ownership or pretend to test attestation.
- [ ] **Build a purpose-specific Windows Jupyter test host before claiming those lifecycle cases.** It must preserve one observable process identity, bridge attestation/acceptance/lifecycle channels 3/4/5 bidirectionally, forward termination and exit status, and prove cleanup after failure. This is test-infrastructure scope, not evidence that production Jupyter is broken: the packaged managed Python already completed its real Windows attestation. The wider release blockers remain the documented direct-`chmod` ACL migrations, handle-based no-follow/locking, MAX_PATH, a native rerun of the new Driver Probe sandbox, and formal installed/signed-distribution evidence; the critical private-store ACL boundary is now implemented and gated separately.

## Windows hardening evidence at HEAD `a6b71b1` (2026-08-26)

- [x] **The native Windows storage prerequisites are green on the final code HEAD.** Actions run `32867523055` passed the platform/private-storage contract **53/53**, installed-package immutable storage **22/22**, and safety-provider package storage **29/29**. The managed-runtime lock, Code OSS preparation contract, and supervisor lifecycle contract also passed. This independently repeats the earlier storage results after the runtime fixture fixes; it is not inferred from the informational survey.
- [ ] **L2 remains a hard NO-GO despite a 96.0% assertion pass rate.** The project-owned release gate ran **478 total / 459 passed / 19 failed / 0 pending**. All nineteen failures are the same missing Windows isolation boundary, `ENOENT: stat 'D:\usr\bin\sandbox-exec'`: three in `test-station-driver-capability-persistence.ts` and sixteen in `test-station-driver-capability-service.ts`. L0 and L1 passed. A percentage does not override the zero-failure security gate.
- [x] **The full Windows survey result is recorded from its uploaded JSON artifact, not estimated from the job conclusion.** It contains **1416 total / 1237 passed / 102 failed / 77 pending** assertions and **96 unique files / 80 passed / 16 failed**. Relative to the first native Windows survey (**1103 / 170 / 111**, **68 / 27 / 1 skipped files**), this branch has converted 134 assertions to passes, removed 68 failures and 34 pending results, with twelve fewer failed files. The total grew as native boundary tests were added, so these deltas are more informative than a raw percentage alone.
- [ ] **Runtime-environment coverage advanced, but its last case is not closed.** The file now executes **14 passed / 1 POSIX-only skipped / 1 failed** on Windows. The remaining real-worker case reaches package artifact validation and fails with `Runtime fingerprint package artifact evidence is invalid`; the earlier path-separator and editable-install fixture assumptions are closed. This is consistent with the separately proven RECORD/MAX_PATH attestation gap, but the survey JSON does not expose which artifact field failed, so exact attribution still needs an instrumented Windows rerun.
- [ ] **The remaining survey failures are clustered, not 102 independent product defects.** `test-local-runtime-driver.ts` accounts for 45; 25 assertions time out waiting for the fake-Jupyter spawn barrier; the Windows sandbox accounts for 19; runtime selection/setup accounts for roughly a dozen; adapter and capability responses then carry downstream failures. The two release-sized roots remain a true Windows capability sandbox and a purpose-built Windows Jupyter test host. Direct `chmodSync`/`fchmodSync` migrations, MAX_PATH-safe attestation, named-pipe object DACL/server identity, packaged Windows acceptance, and formal installed/signed-distribution evidence also remain open.
- [ ] **Release decision: NO-GO.** Source portability, first package/launch, native handle-backed Station storage, current-user-only ACLs for the critical stores, complete Python CI provisioning, and strict Windows source contracts are substantial completed work. They do not yet prove untrusted-driver isolation, long-lived Jupyter lifecycle ownership, Windows L3-L7 packaged behavior, installation, or signed distribution.

## Windows source gate continuation after `0562caf` (2026-08-28)

- [x] **Correct the false-green Code OSS host step.** Run `33104096013` did not build `out-build`: upstream `npm ci` failed because npm 10's bundled `node-gyp 10.1.0` does not recognize the hosted runner's Visual Studio 2026 installation, but PowerShell continued to extension staging and returned that last command's zero status. Windows Code OSS/native builds now run through pinned npm `11.19.1` and its bundled VS-2026-aware `node-gyp 12.4.0`; the multi-command step runs under Bash `set -euo pipefail`, and staging is followed by a second compiled-output attestation.
- [x] **Keep Code OSS extraction local under Git Bash.** Run `33143350218` reached the new fail-fast step but GNU tar interpreted the `D:` in its absolute `-f` archive path as a remote host. Extraction now runs inside the destination and passes only a relative, slash-normalized archive path, preserving the same pinned bytes without depending on whichever tar implementation wins the Windows `PATH`.
- [x] **Bridge the pinned Code OSS preinstall check to Visual Studio 2026.** Run `33143893418` completed extraction and the full dependency download, then Code OSS 1.96.2's own preinstall rejected the runner solely because its hard-coded allowlist ends at VS 2022. The install now resolves the real C++ workload with `vswhere` and exposes that existing directory through the legacy `vs2022_install` compatibility variable; pinned node-gyp 12 still performs the independent real compiler discovery for native builds.
- [x] **Close the Windows active-cell freshness phase-lock.** A stale `notebook_read_active_cell` call can trigger the Comm reply just after returning; the old 550 ms outer loop then always missed the 100 ms freshness window. The driver now performs bounded 25 ms re-reads without widening that security window, with a regression proving stale-first/fresh-second authorization.
- [x] **Remove the fake-Jupyter cold-start race without weakening attestation.** Windows may need more than two seconds to traverse the compiled interpreter host and validation launches under the full survey load. Filesystem-signal waits now allow 15 seconds only on Windows; all 21 corrupted child-attestation rollback cases still pass locally with the original POSIX deadline.
- [x] **Close the three failures exposed by run `33145057028`.** The Windows runtime fingerprint scan now has its bounded 120-second budget, only the large imported-Station migration oracle receives 300 seconds, and a stale-labelled active-cell response is accepted only when its exact frontend timestamp proves it was generated after the current liveness challenge. Replacement run `33233974364` passed integration 611/611, real runtime 240/240 and the device-write boundary; it later stopped at the separately documented extension-host identity failure.
- [ ] **Release decision remains NO-GO until the replacement source run is green.** Do not trigger signed packaged L4-L7 from this work until one exact SHA completes Windows strict L0-L3 with zero failures and zero pending results.

## Windows release hardening implemented locally (2026-08-29)

- [x] **Wire Driver Probe to the native Windows isolation boundary.** The platform factory selects the attested AppContainer/Job Object provider, registry validation accepts only its exact build/self-test evidence, and a Windows-native L3 suite covers source and installed-package probes. This has compiled and passed platform-neutral contract verification; it has not yet run on a native Windows artifact.
- [x] **Replace the brittle Code OSS extension-host command-line heuristic.** Windows fixture preparation now identifies a same-owner descendant only when its environment block contains the exact `VSCODE_ESM_ENTRYPOINT=vs/workbench/api/node/extensionHostProcess`; a focused regression distinguishes extension host, pty host, wrong owner and non-descendant processes.
- [x] **Make the L7 paid gate prerequisites and permission oracle deterministic.** The workflow requires and injects both `OPENAI_BASE_URL` and `OPENAI_API_KEY` only at the paid step. Windows validates the profile directory and auth file with native owner-only protected-DACL evidence instead of POSIX mode bits.
- [x] **Reduce the production dependency exposure without destabilizing the pinned shell.** `file-type`, `yaml`, npm and safe transitive resolutions are upgraded; local `npm audit --omit=dev` reports 0 critical, 2 high and 5 moderate findings. The remaining highs are Pi Agent and `extract-zip`; the latter has no newer npm release, while the current Pi Agent line remains affected. Code OSS/Electron major upgrades stay a separate migration because they invalidate the patch queue, prepared-source attestations and native acceptance anchors.
- [x] **Remove the integration phase-lock exposed by native run `33257394782`.** The strict Windows gate passed Python/QCoDeS provisioning, compilation and all pre-L3 contracts, then integration stopped at 610/611 because WEL-10 read the already-mounted Station path input before the asynchronous picker state update committed. The assertion now waits for that exact path; the full Welcome suite passes 26/26 locally. Fail-fast correctly prevented the later Driver Probe and Code OSS fixture suites from being misreported as executed.
- [x] **Give runtime-bound imported-Station authority operations their real Windows transport budget.** Native packaged evidence reached the QCoDeS package-driver commit for the first time, then `station.assistant.revision.commit` completed its source guard/runtime fingerprint work beyond the generic 30-second IPC deadline and left the UI with an ambiguous timed-out request. Import migration read/apply, profile preview, immutable commit, and promotion now receive the same bounded five-minute budget as other runtime-backed operations. The native oracle also follows the product's automatic package-capability migration into Preview instead of replaying obsolete manual step transitions.
- [ ] **Obtain a replacement native Windows L3 artifact for this exact source revision.** It must prove the new Driver Probe isolation/self-test, real QCoDeS import, environment-block extension-host discovery, and all existing L0-L3 suites with zero failures and zero pending results.
- [ ] **Obtain cumulative L4-L7 evidence from the same accepted revision.** This still requires an interactive `[self-hosted, Windows, X64, qdevbot-gui]` runner, installed-package identity and the L7 model endpoint/key. Authenticode remains optional in the standard workflow rather than a gate prerequisite. Until those artifacts exist, the release decision remains **NO-GO**.

## Windows strict L3 evidence at `c50eec2` (2026-09-09)

- [x] **Run `34338698539` closes the Playwright-browser cache failure and reaches the complete strict Windows source surface.** L0 registry passed 24/24, L1 compilation passed, L2 contracts passed 505/505, L3 integration passed 617/617, native Driver capability passed 2/2, native Driver Probe passed 43/43, Code OSS unit passed 19/19, real runtime passed 241/241, custom safety runtime passed 1/1, and device-write-fence runtime passed 5/5. The uploaded strict artifact is `windows-l3-34338698539` (`10102154956`).
- [ ] **Strict L3 is still NO-GO at that SHA.** `codeoss-fixture` passed 4 tests, failed `WB-FIX-STOCK-01`, and left 6 unexecuted under fail-fast because Electron also reported a `devtools:` Page and the oracle incorrectly treated every Page as a product window. The source repair now excludes only `devtools:` URLs; empty or malformed URLs remain subject to the full product-root, inert-Monaco and forbidden-argv checks. A replacement native artifact must prove all 11/11 before this item can close.
- [x] **Record the informational Windows survey from its JSON rather than its successful job conclusion.** Artifact `survey-windows-latest` (`10100573964`) contains 1478 total / 1445 passed / 1 failed / 32 pending assertions. Its only failure is the real device-write-fence cleanup racing JupyterLab's `File Changed` dialog; the cleanup now handles that dialog only in its own scope, chooses exact `Revert` rather than `Overwrite`, waits for the temporary marker cell to disappear, and restores selection to the first cell.
- [x] **Follow-up survey run `34348584837` supplied evidence for the second copy of that cleanup.** Its artifact `survey-windows-latest` (`10104338018`) again contains 1478 total / 1445 passed / 1 failed / 32 pending assertions, with the sole failure now at `ordinary-device-write-revocation-runtime.mts:134` behind the same JupyterLab dialog. The same scoped exact-`Revert` cleanup is now applied there. The concurrent strict job was cancelled after successful Code OSS preparation, while inside L3, because that SHA was already superseded; no strict verdict is claimed from the cancelled run.
- [x] **Windows survey run `34353125515` validates both notebook cleanup sites.** Its JSON contains 1478 total / 1446 passed / 0 failed / 32 pending assertions. Both fixtures now import one shared cleanup helper so later race repairs cannot drift, and the survey job derives its conclusion from that JSON while retaining unconditional artifact upload. The same run's Ubuntu survey JSON was 1459 total / 1332 passed / 44 failed / 83 pending because Linux lacks the required macOS or Windows native sandbox; the full survey is now Windows-only instead of permanently hiding those unsupported-platform failures, while the narrow Ubuntu contract control remains. The feature branch no longer has its own push trigger because PR 63 already triggers the same workflow; this removes one manually cancelled duplicate run per revision.
- [x] **Strict run `34353125515` exposed a separate Windows full-load timeout before L3.** L0 and compilation passed, then L2 contracts stopped at 504/505 because the real installed-QCoDeS source inspection took 30.403 seconds and hit its fixed 30-second `execFileSync` limit. The inspection performs the same antivirus-filtered distribution inventory class as the existing Windows runtime fingerprint scan, so it now receives 120 seconds only on Windows while Linux and macOS remain at 30 seconds; a platform-exact unit contract pins all three values. No L3 suite executed in that failed strict run.
- [x] **Validate the source repairs locally as far as this host permits.** `npm run build` passes, release-gate self-tests pass 25/25, the Windows packaged-workflow contract passes 11/11, and the Code OSS fixture collects all 11 tests. A full Linux L2 run reaches 484/506 with the patched source but cannot supply the macOS `sandbox-exec` or Windows AppContainer required by 19 capability tests; one further environment test correctly refuses this host's convenience venv because its `lib64` package root is a symbolic link. Neither limitation is native Windows evidence.
- [ ] **Rerun strict Windows L3 for the repaired SHA and require zero failure, zero skip, and zero unexecuted tests.** Only after that exact source artifact is green may the cumulative packaged workflow run L4, L5, L6 and L7 on `[self-hosted, Windows, X64, qdevbot-gui]`. Authenticode is optional in the current standard workflow; L7 specifically requires `OPENAI_BASE_URL` and `OPENAI_API_KEY`.
