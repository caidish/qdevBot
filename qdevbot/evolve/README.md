# qdevbot.evolve — Self-Evolving Module

Local-first evolver. MVP-1 ingests a `qdevbot-bench` seed directory, analyzes it,
triages impact, and writes a local `issue_draft.md` under an evolution run dir.
No GitHub, no sandbox, no coding agent yet (those are MVP 2–4).

## CLI

```bash
# analyze a specific bench seed dir → local draft
qdevbot-evolve analyze --run-dir ~/.qdevbot/bench/runs/<run>/tasks/<task>/seed-0

# analyze the most recent bench run
qdevbot-evolve analyze --latest
# (use --bench-runs-root <path> to override where --latest searches; default: ~/.qdevbot/bench/runs/)

# list / inspect evolution runs
qdevbot-evolve list
qdevbot-evolve show <run_id>
```

Runs are written to `~/.qdevbot/evolve/runs/<run_id>/` (`run.json`, `events.jsonl`,
`stages/*.json`, `issue_draft.md`). Override with `--out-root`.

## Pipeline (Workflow B)

`ingest → rank → analyze → draft`, wired by `orchestrator.run_workflow`, which
checkpoints `run.json` after each stage. The analysis core (tool distribution,
milestones, the 5 failure-pattern detectors) is absorbed from the
`evolve-qdevbot-issue` skill; that skill is now a thin shim over this module.

## Design

- Spec: `docs/superpowers/specs/2026-06-21-self-evolving-module-design.md`
- Plan: `docs/superpowers/plans/2026-06-21-evolve-mvp1-bench-to-issue-draft.md`
