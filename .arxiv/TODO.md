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

## Documentation
- [x] `ARCHITECTURE.md` - Full agent loop documentation (updated for direct construction)
