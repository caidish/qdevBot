# CLAUDE.md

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
- **TypeScript** (main app): Embeds Pi-Agent SDK via `createAgentSession()`
- **Python** (qdevbot/ package): Thin wrapper for qdevbench integration only
- **Workspace templates** (workspace/): Domain knowledge as markdown files

## Key Paths
- `src/` - TypeScript source (agent, config, CLI, tools)
- `workspace/` - Default workspace template (copied to `~/.qdevbot/workspace/`)
- `qdevbot/` - Python package for qdevbench compatibility
- `~/.qdevbot/` - User state directory (created at runtime)

## Build & Test
```bash
npm install
npx tsc
npx vitest run

# Python (qdevbench only)
source ~/miniforge3/etc/profile.d/conda.sh && conda activate instrMCPdev
cd qdevbot && pip install -e .
pytest tests/test_compat.py
```

## Manual Testing
- When manual testing is needed, always save the test plan as `manual_test.md` in the project root
- The `agent-test` skill auto-triggers to execute all tests in `manual_test.md`
- Format each test case with: Test name, Precondition, Steps, Expected, Pass/Fail checkbox

## Conventions
- ESM modules, strict TypeScript
- Follow Pi-Agent SDK patterns (see OpenClaw for reference)
- Workspace markdown files: < 200 lines each, imperative instructions
- Update TODO.md after major changes

## Dev Subagents
Use `.claude/agents/` experts for domain knowledge:
- `instrmcp-expert` - instrMCP MCP tools and instrument control
- `measureit-expert` - MeasureIt sweep patterns and timing
- `qdevbench-expert` - Benchmark structure and evaluation

## Docker E2E (Phase 27)
- `docker/` + `benchmark/silver/QDB_11I1RKMGG/` — Docker harness that runs a silver qdevbench task against qdevBot + instrMCP sidecar. Entry point: `./docker/run.sh` → writes `docker/artifacts/reward.txt` (1 = smoke pass), plus `.db` / `.png` / `agent.log` / `result.json`.
- Python wrapper: `from qdevbot import run_e2e`. `run_e2e()` shells out to `docker/run.sh` and returns an `E2EResult` (reward, exit_code, duration_seconds, db_files, png_files, notebook, agent_log, result_json).
- Prereqs: `docker/.env` (copied from `.env.example`) and `qdevbench-sidecar-base:latest` built once from `~/Documents/GitHub/qdevbench/docker/sidecar-base/`.
- Setup details: `docker/README.md`. Design: `docs/superpowers/specs/2026-04-21-docker-e2e-benchmark-design.md`.

## Benchmarking (qdevbot-bench)
Systematic eval against the in-repo silver/golden qdevbench suites, docker-per-(task,seed). Full reference: `qdevbot/bench/README.md`. Run in conda env `instrMCPdev`.

**Canonical evolve round** (full silver × 3 seeds, parallel, agentic codex grader):
```bash
docker build -f docker/grader/Dockerfile -t qdevbot-grader:latest .   # codex grader image, build once
npx tsc                                                               # REQUIRED — agent runs host-built dist/, not src/
export GITHUB_TOKEN=$(gh auth token)                                  # agent cold build needs it (@vscode/ripgrep)
caffeinate -i qdevbot-bench run --tier silver --seeds 3 --parallel 3 --grade --grader codex --timeout-sec 3600
```
Then evolve the low scorers with the `evolve-qdevbot-issue` skill. For harness A/B, use `qdevbot-bench checkpoint` (auto-compares to baseline).

**Non-obvious behavior (the traps that cost a session each):**
- **Agent code = host-built `dist/`**, bind-mounted at runtime (not baked into the image). Always `npx tsc` before a run or it silently tests stale code.
- **Sidecar bakes instrMCP** — `qdevbench-sidecar-base:latest` pins `INSTRMCP_TAG`. After ANY instrMCP change, rebuild the sidecar or the bench exercises the OLD instrMCP. Rebuild *plain* (BuildKit manifest-list images break run_one.sh's `docker image inspect` → error=18): `docker buildx build --provenance=false --sbom=false --load --build-arg INSTRMCP_TAG=<tag> -t qdevbench-sidecar-base:latest ~/Documents/GitHub/qdevbench/docker/sidecar-base/`.
- **Grading**: `--grader codex` (agentic gpt-5.5-high, *sees* the reference CSV, needs `~/.codex/auth.json` + the grader image) is the trustworthy judge; `--grader llm` (deepseek single-shot via `OR_API_KEY`) is fast but blind. Bump `--grader-samples 3-5` on rubric-boundary tasks.
- **Wedge / infra-fix validation**: run *without* `--grade`, then scan traces for the failure signature (e.g. `/tmp/bridge_repro/scan_wedge.py` for the notebook-bridge wedge). Quality grading is a separate concern from infra-fix validation.
- Long runs: `caffeinate -i` + detached; full 47×3 ≈ 11h. Watch disk — agent images accumulate per-run.
