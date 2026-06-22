import json
from pathlib import Path

from qdevbot.evolve.store import EvolutionStore
from qdevbot.evolve.orchestrator import EvolutionContext, run_workflow, bench_to_issue_workflow


def _make_run(tmp_path: Path):
    seed_dir = tmp_path / "bench" / "run_x" / "tasks" / "QDB_1" / "seed-0"
    (seed_dir / "artifacts").mkdir(parents=True)
    trace = [
        {"t": 0.0, "type": "agent_start"},
        {"t": 1.0, "type": "tool_start", "name": "safety_check", "call_id": "c1"},
        {"t": 2.0, "type": "tool_end", "call_id": "c1", "ok": True, "latency_ms": 1000},
        {"t": 3.0, "type": "agent_end", "status": "completed"},
    ]
    (seed_dir / "trace.jsonl").write_text("\n".join(json.dumps(e) for e in trace) + "\n")
    log = {"status": "ok", "tool_calls": [
        {"id": "c1", "name": "safety_check", "args": "{}", "result": "ok",
         "isError": False, "duration_ms": 1000}]}
    (seed_dir / "artifacts" / "agent.log").write_text(json.dumps(log, indent=2))
    (tmp_path / "bench" / "run_x" / "manifest.json").write_text(json.dumps({
        "run_id": "run_x", "model": "m", "qdevbot_commit": "abc",
        "tasks": [{"task_id": "QDB_1", "seed": 0, "status": "smoke_fail", "reward": 0,
                   "duration_seconds": 100.0, "exit_code": 0, "db_count": 0, "png_count": 0}]}))
    return seed_dir


def test_bench_to_issue_end_to_end(tmp_path: Path):
    seed_dir = _make_run(tmp_path)
    store = EvolutionStore(runs_root=tmp_path / "evolve")
    run = store.create_run(workflow="bench_to_issue", input_kind="bench_run",
                           input_ref=str(seed_dir), run_id="evo_e2e")
    ctx = EvolutionContext(run=run, store=store)
    result = run_workflow(ctx, bench_to_issue_workflow(seed_dir))

    assert result.status == "issue_drafted"
    assert [s.name for s in result.stages] == ["ingest", "rank", "analyze", "draft"]
    assert all(s.status == "ok" for s in result.stages)
    draft = store.run_dir("evo_e2e") / "issue_draft.md"
    assert draft.exists()
    body = draft.read_text()
    assert "## Observation from benchmark" in body
    # closest_miss_no_action fires (safety_check, no sweep)
    assert "closest_miss_no_action" in body
    # every stage checkpoint written
    for name in ["ingest", "rank", "analyze", "draft"]:
        assert (store.run_dir("evo_e2e") / "stages" / f"{name}.json").exists()
    # reloaded run reflects terminal status
    assert store.load_run("evo_e2e").status == "issue_drafted"


def test_stage_error_is_recorded_and_resumable(tmp_path: Path):
    store = EvolutionStore(runs_root=tmp_path / "evolve")
    run = store.create_run(workflow="bench_to_issue", input_kind="bench_run",
                           input_ref="/missing/seed-0", run_id="evo_err")
    ctx = EvolutionContext(run=run, store=store)
    # ingest will FileNotFoundError on a non-existent seed dir
    result = run_workflow(ctx, bench_to_issue_workflow(Path("/missing/seed-0")))
    assert result.status == "error"
    assert result.stages[0].name == "ingest"
    assert result.stages[0].status == "error"
    assert result.stages[0].error is not None
    assert "trace.jsonl missing" in result.stages[0].error
    assert store.load_run("evo_err").status == "error"
