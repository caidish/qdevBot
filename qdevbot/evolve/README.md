# qdevbot.evolve — Self-Evolving Module

Local-first evolver for qdevBot. Two workflows, one CLI:

- **Workflow B — bench run → GitHub issue.** Ingest a `qdevbot-bench` seed dir,
  analyze the trace, detect failure patterns, draft an issue, and (optionally) file it.
- **Workflow A — GitHub issue → fix PR.** Clone the repo into an isolated sandbox,
  reproduce an issue with a coding agent (Codex / Claude Code), implement the fix,
  run validation gates, and open a PR.

State lives under `~/.qdevbot/evolve/runs/<run_id>/` (`run.json`, `events.jsonl`,
`stages/*.json`, `issue_draft.md`, `sandbox/`, `transcripts/`). Override the root
with `--out-root` on any command. `main` is never mutated directly.

## Install

```bash
source ~/miniforge3/etc/profile.d/conda.sh && conda activate instrMCPdev
cd qdevbot && pip install -e ".[tui]"   # [tui] is optional, only needed for `dashboard`
qdevbot-evolve --help
```

If the `qdevbot-evolve` console script isn't on PATH (package not installed in the
active env), every command also works as a module:

```bash
python -m qdevbot.evolve.cli --help
```

## Commands

| Command | What it does |
|---------|--------------|
| `analyze` | bench seed dir → local `issue_draft.md` (Workflow B) |
| `list` | list evolution runs |
| `show <run_id>` | print one run's metadata + stages |
| `issue` | dry-run or post a drafted issue to GitHub |
| `reproduce` | clone sandbox + reproduce a GitHub issue (Workflow A, first half) |
| `fix` | reproduce → fix → validate → PR (Workflow A, second half) |
| `dashboard` | read-only Textual TUI over existing runs |

### Workflow B: bench run → issue

```bash
# analyze a specific bench seed dir → local draft
qdevbot-evolve analyze --run-dir ~/.qdevbot/bench/runs/<run>/tasks/<task>/seed-0

# analyze the most recent bench run (searches ~/.qdevbot/bench/runs/)
qdevbot-evolve analyze --latest
#   --bench-runs-root <path>   override where --latest searches

# inspect what was produced
qdevbot-evolve list
qdevbot-evolve show <run_id>

# review the issue WITHOUT posting (default = dry run: prints title, labels,
# the exact `gh` command, and a body preview)
qdevbot-evolve issue --run-id <run_id>

# actually file it (requires `gh` authenticated)
qdevbot-evolve issue --run-id <run_id> --post --label benchmark --label harness
#   --force   re-post even if this run was already posted
```

Pipeline: `ingest → rank → analyze → draft`, wired by `orchestrator.run_workflow`,
checkpointing `run.json` after each stage. The analysis core (tool distribution,
milestones, the 5 failure-pattern detectors) is shared with the
`evolve-qdevbot-issue` skill, which is now a thin shim over this module.

### Workflow B′: triage ALL low-scorers in a graded run

`analyze` handles one seed; `triage-run` reviews **every** low-scoring task in a graded
bench run and preps a per-task evidence bundle, so the agent can classify each one-by-one
with the `triage-bench-failure` skill before filing anything.

```bash
# enumerate low-scorers (per-task mean grade < threshold) + prep evidence each
qdevbot-evolve triage-run --bench-run-id <run_id> [--threshold 3.0]
#   → one `triage_pending` run per low-scorer, with stages/triage_evidence.json
#     (worst-seed grader feedback + per-seed scores + instruction + analyzer patterns)

# after applying the skill, record the verdict, then reuse the existing issue path
qdevbot-evolve triage-record --run-id <id> --category cat-1|cat-2|cat-3 --title "…" --body-file draft.md
qdevbot-evolve issue --run-id <id> [--post]   # cat-1/cat-3 only (evolving → qdevBot)
```

`triage.py` reuses `bench.compare._task_aggregate` for scoring and the existing
`ingest`/`analyze` stages for patterns; grade.json is read only in `triage.py`, never in
`ingest` (its no-grade contract). cat-1→`harness`, cat-3→`bug` labels (both keep
`evolving`+`benchmark`); **cat-2 routes to the qdevbench upstream** and is terminal here.

### Workflow A: issue → fix PR

Both `reproduce` and `fix` are **gated** — they do nothing irreversible unless you
opt in with flags. Without `--run-agent` they print a dry-run plan.

```bash
# reproduce: dry run prints classification + sandbox commands + repro prompt
qdevbot-evolve reproduce --issue 123
qdevbot-evolve reproduce --issue 123 --run-agent          # actually clone + run Codex
#   --repo <path>     repo to clone (default: this qdevBot checkout)
#   --commit <sha>    checkout a specific commit in the sandbox
#   --model <id>      model for the coding agent
#   --keep-sandbox    don't tear down the sandbox afterward
#   --issue-json <f>  load issue body from a JSON file (skips `gh issue view`)

# fix: layered gating — each flag requires the previous one
qdevbot-evolve fix --issue 123                            # dry-run plan only
qdevbot-evolve fix --issue 123 --run-agent                # implement fix in sandbox
qdevbot-evolve fix --issue 123 --run-agent --validate     # + run tsc/vitest gates
qdevbot-evolve fix --issue 123 --run-agent --validate --open-pr   # + open the PR
#   --agent codex|claude   coding-agent backend (default: codex)
#   --base <branch>        PR base branch (default: main)
#   (--validate/--open-pr require --run-agent; --open-pr requires --validate)
```

### Dashboard (TUI)

```bash
qdevbot-evolve dashboard          # requires the [tui] extra (textual>=8)
#   --out-root <path>   evolution runs root (default: ~/.qdevbot/evolve/runs/)
```

**The dashboard is read-only — it renders runs that already exist; it does not
create them.** If it's empty, you have no runs yet. Generate one first with
`analyze`/`reproduce`/`fix`, then relaunch. (See "Empty TUI?" below.)

## Empty TUI?

That's expected before any run exists. The dashboard reads
`~/.qdevbot/evolve/runs/` and shows one row per run. With no runs (or a missing
directory), there's nothing to display. To populate it:

```bash
# Option 1 — analyze a real bench run (needs a run under ~/.qdevbot/bench/runs/)
qdevbot-evolve analyze --latest

# Option 2 — no bench run handy? synthesize a minimal one, then analyze it:
python - <<'PY'
import json
from pathlib import Path
root = Path.home() / ".qdevbot" / "bench" / "runs" / "demo_run"
seed = root / "tasks" / "QDB_DEMO" / "seed-0"
(seed / "artifacts").mkdir(parents=True, exist_ok=True)
trace = [
    {"t": 100.0, "type": "agent_start", "model": "claude-opus-4-8"},
    {"t": 101.0, "type": "tool_start", "name": "instrmcp", "call_id": "c1"},
    {"t": 131.0, "type": "tool_end", "call_id": "c1", "ok": False, "latency_ms": 30000},
    {"t": 132.0, "type": "agent_end", "status": "error"},
]
(seed / "trace.jsonl").write_text("\n".join(json.dumps(e) for e in trace) + "\n")
agent_log = {"status": "error", "tool_calls": [
    {"id": "c1", "name": "instrmcp", "args": '{"status": true}',
     "result": "connection refused: sidecar not reachable",
     "isError": True, "duration_ms": 30000}]}
(seed / "artifacts" / "agent.log").write_text("[entrypoint] starting\n" + json.dumps(agent_log, indent=2) + "\n")
manifest = {"run_id": "demo_run", "model": "claude-opus-4-8", "qdevbot_commit": "demo",
            "tasks": [{"task_id": "QDB_DEMO", "seed": 0, "status": "smoke_fail",
                       "reward": 0, "duration_seconds": 132.0, "exit_code": 1,
                       "db_count": 0, "png_count": 0}]}
(root / "manifest.json").write_text(json.dumps(manifest))
print("wrote", seed)
PY
qdevbot-evolve analyze --latest
qdevbot-evolve dashboard          # now shows one run
```

## Testing

```bash
# from the repo root
source ~/miniforge3/etc/profile.d/conda.sh && conda activate instrMCPdev
python -m pytest tests/ -k evolve -q     # 168 evolve tests, all using Fake* gateways
```

Gateways (`github`, `sandbox`, `coding_agent`, `validation`) each ship a `Fake*`
double, so the full pipeline is tested without GitHub, real clones, or live agents.

## Status

| MVP | Scope | State |
|-----|-------|-------|
| 0 | Design doc, run schema, safety policy, TUI wireframe | done |
| 1 | Workflow B: bench run → local issue draft | done |
| 2 | Workflow B: file the issue to GitHub with labels/links | done |
| 3 | Workflow A: sandbox + Codex reproducer (`issue_absent` / `issue_reproduced`) | done |
| 4 | Workflow A: fix → validate → branch → PR; Codex **or** Claude Code | done |
| 5 | Read-only Textual dashboard | done |

## Design

- Spec: `docs/superpowers/specs/2026-06-21-self-evolving-module-design.md`
- Plan: `docs/superpowers/plans/2026-06-21-evolve-mvp1-bench-to-issue-draft.md`
- Roadmap / open items: `TODO.md` → "Self-Evolving Module"
