# qdevBot TODO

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

## Phase 12: instrMCP HTTP Connection (TDD)
- [ ] `src/mcp/http-transport.ts` - HttpMCPTransport class (Streamable HTTP + SSE)
- [ ] `src/mcp/http-transport.ts` - SSE response parsing (`event: message\ndata: {json}\n\n`)
- [ ] `src/mcp/http-transport.ts` - Session management (`Mcp-Session-Id` header)
- [ ] `src/config.ts` - `MCPServerConfig.url` field for HTTP mode
- [ ] `src/mcp/manager.ts` - Detect HTTP vs STDIO from config, use appropriate transport
- [ ] `src/agent.ts` - Wire HTTP transport when `url` field present in MCP config
- [ ] `~/.qdevbot/config.json` - Add `instrMCP` entry with URL
- [ ] End-to-end: `npx qdevbot -m "what instrmcp tool you can see?"` lists tools
- [ ] End-to-end: `npx qdevbot -m "what device is on my setup"` calls `qcodes_instrument_info`
- [ ] TypeScript compilation clean (`npx tsc` — 0 errors)
- [ ] All vitest tests pass (149+ existing + new)
- [ ] TDD test plan: `manual_test.md` (13 tests written, ready for implementation)

## Documentation
- [x] `ARCHITECTURE.md` - Full agent loop documentation (updated for direct construction, memory system, auto-recall)
- [x] `README.md` - Memory system section with auto-recall, updated project structure and test counts
