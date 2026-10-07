# AGENTS.md

Behavioral guidelines to reduce common LLM coding mistakes. Merge with project-specific instructions as needed.

**Tradeoff:** These guidelines bias toward caution over speed. For trivial tasks, use judgment.

## 1. Think Before Coding

**Don't assume. Don't hide confusion. Surface tradeoffs.**

Before implementing:
- State your assumptions explicitly. If uncertain, ask.
- If multiple interpretations exist, present them - don't pick silently.
- If a simpler approach exists, say so. Push back when warranted.
- If something is unclear, stop. Name what's confusing. Ask.

## 2. Simplicity First

**Minimum code that solves the problem. Nothing speculative.**

- No features beyond what was asked.
- No abstractions for single-use code.
- No "flexibility" or "configurability" that wasn't requested.
- No error handling for impossible scenarios.
- If you write 200 lines and it could be 50, rewrite it.

Ask yourself: "Would a senior engineer say this is overcomplicated?" If yes, simplify.

## 3. Surgical Changes

**Touch only what you must. Clean up only your own mess.**

When editing existing code:
- Don't "improve" adjacent code, comments, or formatting.
- Don't refactor things that aren't broken.
- Match existing style, even if you'd do it differently.
- If you notice unrelated dead code, mention it - don't delete it.

When your changes create orphans:
- Remove imports/variables/functions that YOUR changes made unused.
- Don't remove pre-existing dead code unless asked.

The test: Every changed line should trace directly to the user's request.

## 4. Goal-Driven Execution

**Define success criteria. Loop until verified.**

Transform tasks into verifiable goals:
- "Add validation" → "Write tests for invalid inputs, then make them pass"
- "Fix the bug" → "Write a test that reproduces it, then make it pass"
- "Refactor X" → "Ensure tests pass before and after"

For multi-step tasks, state a brief plan:
```
1. [Step] → verify: [check]
2. [Step] → verify: [check]
3. [Step] → verify: [check]
```

Strong success criteria let you loop independently. Weak criteria ("make it work") require constant clarification.

---

**These guidelines are working if:** fewer unnecessary changes in diffs, fewer rewrites due to overcomplication, and clarifying questions come before implementation rather than after mistakes.

---

# qdevBot Development Instructions

## Overview
qdevBot is a quantum device measurement bot built on Pi-Agent SDK. It wraps Pi-Agent with physics-domain knowledge, instrument control via instrMCP (MCP), and qdevbench benchmark integration.

## Architecture
- **TypeScript** (main app): `src/agent.ts` constructs Pi's `Agent` and `AgentSession` directly; it does not use `createAgentSession()` (Pi packages are `@earendil-works/pi-*` 0.84.4).
- **Python** (`qdevbot/`): qdevbench wrapper, benchmark tooling in `qdevbot/bench/`, evolution workflows in `qdevbot/evolve/`, and the Docker E2E entry point `qdevbot/e2e.py`.
- **Workspace templates** (workspace/): Domain knowledge as markdown files

## Surfaces
- **Full CLI**: interactive TUI/plain mode, `-m` JSON mode, and `--mode rpc`.
- **Standalone CLI**: `--standalone` exposes only the `instrmcp`, `station_onboard`, and `safety_check` tools. `station_onboard` exists only in standalone mode.
- **Desktop**: `--mode desktop` and `--mode desktop-supervisor`.

## Key Paths
- `src/` - TypeScript source (agent, config, CLI, tools)
- `src/desktop/` - Desktop backend
- `desktop/{webview,extension,shell,runtime,native,windows}/` - Desktop frontend, extension, packaging, managed runtime, native host, and Windows tooling
- `tests/{desktop,desktop-ui,desktop-codeoss,desktop-release}/` - Desktop tests
- `tests/desktop/release-test-registry.json` - Release test registry
- `workspace/` - Default workspace template (copied to `~/.qdevbot/workspace/`)
- `qdevbot/` - Python package and qdevbench integration
- `~/.qdevbot/` - User state directory (created at runtime)

## Build & Test
```bash
npm run build                    # tsc plus the Windows sandbox host build
npx vitest run                   # excludes tests/desktop-release/**
npm run test:desktop:l0          # release gate; continue through l1 ... l7 as needed

# Windows local release gate (native Windows x64)
powershell -NoProfile -ExecutionPolicy Bypass -File .\desktop\windows\Invoke-LocalL3.ps1 -Level L3 -CacheRoot D:\qdevbot-cache
# Parameters include -Level, -CacheRoot, -PrepareOnly, and the -Refresh* switches.
# See desktop/windows/README.md. Run the gate through npm when using the npm wrapper,
# because it needs npm_execpath.

# Python (qdevbench wrapper and benchmark/evolution tooling)
source ~/miniforge3/etc/profile.d/conda.sh && conda activate instrMCPdev
cd qdevbot && pip install -e .
pytest tests/test_compat.py
```

The Python conda setup above is POSIX-only. Check out the repository with LF line endings (`.gitattributes`). `desktop:prepare` patches Code OSS before the relevant Desktop gates.

Managed Desktop runtime builds use `uv` and the pinned sources in `desktop/runtime/`: instrMCP 2.5.0 from `caidish/instrMCP` and qmeasure 1.2.7 from `nanophys/MeasureIt`. Set `QDEVBOT_INSTRMCP_SOURCE` and `QDEVBOT_QMEASURE_SOURCE` to override the default local source paths (`~/instrMCP` and `~/Tencent_Delivery/MeasureIt`); `UV` may select the uv executable.

## Manual Testing
- When manual testing is needed, always save the test plan as `manual_test.md` in the project root
- The `agent-test` skill auto-triggers to execute all tests in `manual_test.md`
- Format each test case with: Test name, Precondition, Steps, Expected, Pass/Fail checkbox

## Conventions
- ESM modules, strict TypeScript
- Follow Pi-Agent SDK patterns (see OpenClaw for reference)
- Workspace markdown files: < 200 lines each, imperative instructions

## Dev Subagents
Use `.claude/agents/` experts for domain knowledge:
- `instrmcp-expert` - instrMCP MCP tools and instrument control
- `measureit-expert` - MeasureIt sweep patterns and timing
- `qdevbench-expert` - Benchmark structure and evaluation

## Docker E2E (Phase 27)
- `docker/` + `benchmark/silver/QDB_11I1RKMGG/` — Docker harness that runs a silver qdevbench task against qdevBot + instrMCP sidecar. Entry point: `./docker/run.sh` → writes `docker/artifacts/reward.txt` (1 = smoke pass), plus `.db` / `.png` / `agent.log` / `result.json`.
- Python wrapper: `from qdevbot import run_e2e`. `run_e2e()` shells out to `docker/run.sh` and returns an `E2EResult` (reward, exit_code, duration_seconds, db_files, png_files, notebook, agent_log, result_json).
- A mounted `/host-config/model.json` may configure a provider credential with `apiKeyEnv`; this names the environment variable read at runtime and keeps the provider key out of the file. Never write that key to a file.
- Prereqs: `docker/.env` (copied from `.env.example`) and `qdevbench-sidecar-base:latest` built once from `~/Documents/GitHub/qdevbench/docker/sidecar-base/`.
- Setup details: `docker/README.md`. Design: `docs/superpowers/specs/2026-04-21-docker-e2e-benchmark-design.md`.

## Work Tracking
Open work is tracked as GitHub issues. `TODO.md` and `docs/desktop-reliability-portability-backlog.md` are historical records.
