"""Tests for qdevbot.evolve.triage (low-scorer enumeration + evidence prep)."""
import json
from pathlib import Path


def _make_graded_run(root: Path, spec: dict) -> Path:
    """Build a full bench run dir. spec: {task_id: [(seed, status, score|None), ...]}.

    Writes a valid manifest.json (Manifest.read-able) plus per-seed
    trace.jsonl / artifacts/agent.log / grade.json / instruction.md.
    """
    run_dir = root / "run_g"
    rows = []
    for task_id, seeds in spec.items():
        for seed, status, score in seeds:
            seed_dir = run_dir / "tasks" / task_id / f"seed-{seed}"
            (seed_dir / "artifacts").mkdir(parents=True)
            trace = [
                {"t": 0.0, "type": "agent_start"},
                {"t": 1.0, "type": "tool_start", "name": "instrmcp", "call_id": "c1",
                 "args": json.dumps({"tool": "notebook_add_cell"})},
                {"t": 2.0, "type": "tool_end", "call_id": "c1", "ok": True, "latency_ms": 1000},
                {"t": 3.0, "type": "agent_end", "status": "completed"},
            ]
            (seed_dir / "trace.jsonl").write_text(
                "\n".join(json.dumps(e) for e in trace) + "\n")
            (seed_dir / "artifacts" / "agent.log").write_text(json.dumps({
                "status": "ok",
                "tool_calls": [{"id": "c1", "name": "instrmcp",
                                "args": json.dumps({"tool": "notebook_add_cell"}),
                                "result": "ok", "isError": False, "duration_ms": 1000}],
            }, indent=2))
            (seed_dir / "instruction.md").write_text(
                f"Instruction for {task_id}: run the gate scan and analyze.\n")
            if score is None:
                grade = {"status": "skipped", "reason": "no artifact"}
            else:
                grade = {"status": "ok", "total_score": float(score), "max_score": 4.0,
                         "percentage": float(score) / 4 * 100,
                         "feedback": f"FEEDBACK[{task_id}/seed-{seed}]: the data shows the trend"}
            (seed_dir / "grade.json").write_text(json.dumps(grade, indent=2))
            rows.append({
                "task_id": task_id, "seed": seed, "status": status, "reward": 1,
                "duration_seconds": 100.0, "exit_code": 0, "db_count": 1, "png_count": 0,
                "trace_path": f"tasks/{task_id}/seed-{seed}/trace.jsonl", "grade": grade,
            })
    manifest = {
        "run_id": "run_g", "tier": "silver", "task_root": "/x",
        "qdevbot_commit": "abc", "model": "m", "started_at": "2026-01-01T00:00:00Z",
        "finished_at": "2026-01-01T01:00:00Z", "parallel": 1, "seeds": 3,
        "note": None, "tasks": rows,
    }
    (run_dir / "manifest.json").write_text(json.dumps(manifest, indent=2))
    return run_dir


# ----- Unit 1: select_low_scorers -----

def test_select_low_scorers_filters_by_threshold(tmp_path: Path):
    from qdevbot.evolve.triage import select_low_scorers
    run_dir = _make_graded_run(tmp_path, {
        "QDB_LOW": [(0, "smoke_pass", 1.0), (1, "smoke_pass", 1.0)],
        "QDB_HIGH": [(0, "smoke_pass", 3.5), (1, "smoke_pass", 3.5)],
    })
    low = select_low_scorers(run_dir, threshold=3.0)
    assert [ls.task_id for ls in low] == ["QDB_LOW"]
    assert low[0].mean == 1.0


def test_select_low_scorers_sorted_worst_first(tmp_path: Path):
    from qdevbot.evolve.triage import select_low_scorers
    run_dir = _make_graded_run(tmp_path, {
        "QDB_A": [(0, "smoke_pass", 2.0)],
        "QDB_B": [(0, "smoke_pass", 0.0)],
        "QDB_C": [(0, "smoke_pass", 2.5)],
    })
    low = select_low_scorers(run_dir, threshold=3.0)
    assert [ls.task_id for ls in low] == ["QDB_B", "QDB_A", "QDB_C"]


def test_select_low_scorers_picks_worst_seed(tmp_path: Path):
    from qdevbot.evolve.triage import select_low_scorers
    run_dir = _make_graded_run(tmp_path, {
        "QDB_X": [(0, "smoke_pass", 2.0), (1, "smoke_pass", 0.0)],
    })
    low = select_low_scorers(run_dir, threshold=3.0)
    assert low[0].worst_seed_dir.endswith("seed-1")


def test_select_low_scorers_skips_ungraded(tmp_path: Path):
    from qdevbot.evolve.triage import select_low_scorers
    run_dir = _make_graded_run(tmp_path, {
        "QDB_NOGRADE": [(0, "smoke_fail", None), (1, "smoke_fail", None)],
    })
    assert select_low_scorers(run_dir, threshold=3.0) == []


def test_select_low_scorers_threshold_is_strict(tmp_path: Path):
    from qdevbot.evolve.triage import select_low_scorers
    run_dir = _make_graded_run(tmp_path, {
        "QDB_EXACT": [(0, "smoke_pass", 3.0)],
    })
    assert select_low_scorers(run_dir, threshold=3.0) == []


# ----- Unit 2: triage_evidence -----

def test_triage_evidence_includes_grade_feedback(tmp_path: Path):
    from qdevbot.evolve.triage import select_low_scorers, triage_evidence
    run_dir = _make_graded_run(tmp_path, {
        "QDB_X": [(0, "smoke_pass", 2.0), (1, "smoke_pass", 0.0)],
    })
    ev = triage_evidence(select_low_scorers(run_dir, threshold=3.0)[0])
    assert "FEEDBACK[QDB_X/seed-1]" in ev["worst_seed"]["feedback"]
    assert ev["task_id"] == "QDB_X"


def test_triage_evidence_includes_analyzer_and_instruction(tmp_path: Path):
    from qdevbot.evolve.triage import select_low_scorers, triage_evidence
    run_dir = _make_graded_run(tmp_path, {
        "QDB_X": [(0, "smoke_pass", 1.0)],
    })
    ev = triage_evidence(select_low_scorers(run_dir, threshold=3.0)[0])
    assert ev["analyzer"]["tool_distribution"]  # non-empty for a run with tool calls
    assert "gate scan" in ev["instruction_excerpt"]


def test_triage_evidence_tolerates_missing_agent_log(tmp_path: Path):
    from qdevbot.evolve.triage import select_low_scorers, triage_evidence
    run_dir = _make_graded_run(tmp_path, {
        "QDB_X": [(0, "smoke_pass", 1.0)],
    })
    low = select_low_scorers(run_dir, threshold=3.0)[0]
    (Path(low.worst_seed_dir) / "artifacts" / "agent.log").unlink()
    ev = triage_evidence(low)  # must not raise
    assert "error" in ev["analyzer"]
    # grade + instruction still populated despite the missing log
    assert ev["worst_seed"]["feedback"]
    assert ev["instruction_excerpt"]


# ----- Unit 3: prepare_triage_runs -----

def test_prepare_triage_runs_one_per_low_scorer(tmp_path: Path):
    from qdevbot.evolve.triage import prepare_triage_runs
    from qdevbot.evolve.store import EvolutionStore
    run_dir = _make_graded_run(tmp_path, {
        "QDB_LOW1": [(0, "smoke_pass", 1.0)],
        "QDB_LOW2": [(0, "smoke_pass", 2.0)],
        "QDB_HIGH": [(0, "smoke_pass", 3.5)],
    })
    store = EvolutionStore(runs_root=tmp_path / "evolve")
    runs = prepare_triage_runs(run_dir, store, threshold=3.0)
    assert len(runs) == 2
    assert {r.note for r in runs} == {"QDB_LOW1", "QDB_LOW2"}
    for r in runs:
        assert r.workflow == "triage"
        assert r.status == "triage_pending"
        assert (store.run_dir(r.run_id) / "stages" / "triage_evidence.json").exists()


def test_prepare_triage_runs_evidence_has_feedback(tmp_path: Path):
    from qdevbot.evolve.triage import prepare_triage_runs
    from qdevbot.evolve.store import EvolutionStore
    run_dir = _make_graded_run(tmp_path, {"QDB_X": [(0, "smoke_pass", 0.0)]})
    store = EvolutionStore(runs_root=tmp_path / "evolve")
    runs = prepare_triage_runs(run_dir, store, threshold=3.0)
    ev = json.loads((store.run_dir(runs[0].run_id) / "stages" / "triage_evidence.json").read_text())
    assert "FEEDBACK[QDB_X/seed-0]" in ev["worst_seed"]["feedback"]


# ----- Unit 4: record_triage (feeds the UNCHANGED post path) -----

def _new_triage_run(tmp_path: Path):
    from qdevbot.evolve.store import EvolutionStore
    store = EvolutionStore(runs_root=tmp_path / "evolve")
    run = store.create_run(workflow="triage", input_kind="bench_run", input_ref="/x/seed-0")
    run.status = "triage_pending"
    store.checkpoint(run)
    return store, run


def test_record_triage_cat1_makes_run_postable(tmp_path: Path):
    from qdevbot.evolve.triage import record_triage
    from qdevbot.evolve.stages.post import post_issue
    from qdevbot.evolve.gateways.github import FakeGitHubGateway
    store, run = _new_triage_run(tmp_path)
    body = "## Triage: QDB_X\nharness could do better\n"
    record_triage(store, run, category="cat-1", title="QDB_X: harness-evolve", body=body)
    assert run.triage_category == "cat-1"
    assert run.status == "issue_drafted"
    gw = FakeGitHubGateway()
    out = post_issue(store, run, gw, dry_run=False)
    assert out.posted
    assert {"evolving", "benchmark", "harness"}.issubset(set(out.labels))
    assert gw.calls[0]["body"] == body
    assert gw.calls[0]["title"] == "QDB_X: harness-evolve"


def test_record_triage_cat3_labels_bug(tmp_path: Path):
    from qdevbot.evolve.triage import record_triage
    from qdevbot.evolve.stages.post import post_issue
    from qdevbot.evolve.gateways.github import FakeGitHubGateway
    store, run = _new_triage_run(tmp_path)
    record_triage(store, run, category="cat-3", title="QDB_X: harness bug", body="b\n")
    out = post_issue(store, run, FakeGitHubGateway(), dry_run=False)
    assert "bug" in out.labels and "evolving" in out.labels


def test_record_triage_cat2_routes_upstream_no_draft(tmp_path: Path):
    from qdevbot.evolve.triage import record_triage
    store, run = _new_triage_run(tmp_path)
    record_triage(store, run, category="cat-2", title="QDB_X: bad task config",
                  body="upstream body\n")
    assert run.triage_category == "cat-2"
    assert run.status == "triage_routed_upstream"
    assert not (store.run_dir(run.run_id) / "issue_draft.md").exists()
    # category persists across reload
    assert store.load_run(run.run_id).triage_category == "cat-2"
