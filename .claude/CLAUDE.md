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
