"""Tests for `qdevbot-evolve triage-run` + `triage-record` CLI subcommands."""
import json
from pathlib import Path

from qdevbot.evolve.cli import main
from qdevbot.evolve.store import EvolutionStore


def _make_graded_run(root: Path, spec: dict) -> Path:
    """Minimal full bench run (see test_evolve_triage._make_graded_run)."""
    run_dir = root / "run_g"
    rows = []
    for task_id, seeds in spec.items():
        for seed, status, score in seeds:
            seed_dir = run_dir / "tasks" / task_id / f"seed-{seed}"
            (seed_dir / "artifacts").mkdir(parents=True)
            trace = [{"t": 0.0, "type": "agent_start"},
                     {"t": 1.0, "type": "tool_start", "name": "instrmcp", "call_id": "c1",
                      "args": json.dumps({"tool": "notebook_add_cell"})},
                     {"t": 2.0, "type": "tool_end", "call_id": "c1", "ok": True, "latency_ms": 1000},
                     {"t": 3.0, "type": "agent_end", "status": "completed"}]
            (seed_dir / "trace.jsonl").write_text("\n".join(json.dumps(e) for e in trace) + "\n")
            (seed_dir / "artifacts" / "agent.log").write_text(json.dumps({
                "status": "ok", "tool_calls": [{"id": "c1", "name": "instrmcp",
                    "args": json.dumps({"tool": "notebook_add_cell"}),
                    "result": "ok", "isError": False, "duration_ms": 1000}]}, indent=2))
            (seed_dir / "instruction.md").write_text(f"Instruction for {task_id}.\n")
            grade = ({"status": "ok", "total_score": float(score), "max_score": 4.0,
                      "percentage": float(score) / 4 * 100,
                      "feedback": f"FEEDBACK[{task_id}/seed-{seed}]"}
                     if score is not None else {"status": "skipped", "reason": "x"})
            (seed_dir / "grade.json").write_text(json.dumps(grade, indent=2))
            rows.append({"task_id": task_id, "seed": seed, "status": status, "reward": 1,
                         "duration_seconds": 100.0, "exit_code": 0, "db_count": 1, "png_count": 0,
                         "trace_path": f"tasks/{task_id}/seed-{seed}/trace.jsonl", "grade": grade})
    manifest = {"run_id": "run_g", "tier": "silver", "task_root": "/x", "qdevbot_commit": "abc",
                "model": "m", "started_at": "2026-01-01T00:00:00Z", "finished_at": "2026-01-01T01:00:00Z",
                "parallel": 1, "seeds": 1, "note": None, "tasks": rows}
    (run_dir / "manifest.json").write_text(json.dumps(manifest, indent=2))
    return run_dir


def _triage_run_argv(bench_root, out_root):
    return ["triage-run", "--bench-run-id", "run_g", "--bench-runs-root", str(bench_root),
            "--out-root", str(out_root)]


def test_triage_run_creates_run_per_low_scorer(tmp_path: Path):
    bench_root = tmp_path / "bench"
    _make_graded_run(bench_root, {"QDB_LOW1": [(0, "smoke_pass", 1.0)],
                                  "QDB_LOW2": [(0, "smoke_pass", 2.0)],
                                  "QDB_HIGH": [(0, "smoke_pass", 3.5)]})
    out_root = tmp_path / "evolve"
    rc = main(_triage_run_argv(bench_root, out_root))
    assert rc == 0
    store = EvolutionStore(runs_root=out_root)
    triage = [store.load_run(p.name) for p in out_root.iterdir() if p.is_dir()]
    triage = [r for r in triage if r.workflow == "triage"]
    assert len(triage) == 2
    assert all(r.status == "triage_pending" for r in triage)
    assert {r.note for r in triage} == {"QDB_LOW1", "QDB_LOW2"}


def test_triage_run_writes_evidence(tmp_path: Path):
    bench_root = tmp_path / "bench"
    _make_graded_run(bench_root, {"QDB_X": [(0, "smoke_pass", 0.0)]})
    out_root = tmp_path / "evolve"
    main(_triage_run_argv(bench_root, out_root))
    store = EvolutionStore(runs_root=out_root)
    rid = [p.name for p in out_root.iterdir() if p.is_dir()][0]
    ev = json.loads((store.run_dir(rid) / "stages" / "triage_evidence.json").read_text())
    assert "FEEDBACK[QDB_X/seed-0]" in ev["worst_seed"]["feedback"]


def test_triage_run_prints_worklist(tmp_path: Path, capsys):
    bench_root = tmp_path / "bench"
    _make_graded_run(bench_root, {"QDB_LOW1": [(0, "smoke_pass", 1.0)]})
    out_root = tmp_path / "evolve"
    main(_triage_run_argv(bench_root, out_root))
    out = capsys.readouterr().out
    assert "QDB_LOW1" in out


def test_triage_run_does_not_construct_gateway(tmp_path: Path, monkeypatch):
    bench_root = tmp_path / "bench"
    _make_graded_run(bench_root, {"QDB_LOW1": [(0, "smoke_pass", 1.0)]})
    out_root = tmp_path / "evolve"
    seen = []
    import qdevbot.evolve.cli as cli_mod
    monkeypatch.setattr(cli_mod, "_make_github_gateway", lambda: seen.append(1))
    rc = main(_triage_run_argv(bench_root, out_root))
    assert rc == 0
    assert seen == []


def test_triage_run_excludes_high_scorers(tmp_path: Path):
    bench_root = tmp_path / "bench"
    _make_graded_run(bench_root, {"QDB_HIGH": [(0, "smoke_pass", 3.8)]})
    out_root = tmp_path / "evolve"
    main(_triage_run_argv(bench_root, out_root))
    dirs = [p for p in out_root.iterdir() if p.is_dir()] if out_root.exists() else []
    assert dirs == []


def test_triage_run_missing_bench_run_exits_2(tmp_path: Path):
    rc = main(["triage-run", "--bench-run-id", "nope",
               "--bench-runs-root", str(tmp_path / "bench"),
               "--out-root", str(tmp_path / "evolve")])
    assert rc == 2


# ----- triage-record -----

def test_triage_record_cat1_then_issue_dryrun_shows_labels(tmp_path: Path, capsys, monkeypatch):
    out_root = tmp_path / "evolve"
    store = EvolutionStore(runs_root=out_root)
    run = store.create_run(workflow="triage", input_kind="bench_run", input_ref="/x/seed-0")
    run.status = "triage_pending"
    store.checkpoint(run)
    body_file = tmp_path / "draft.md"
    body_file.write_text("## Triage: QDB_X\nbody\n")
    rc = main(["triage-record", "--run-id", run.run_id, "--category", "cat-1",
               "--title", "QDB_X: harness-evolve", "--body-file", str(body_file),
               "--out-root", str(out_root)])
    assert rc == 0
    reloaded = store.load_run(run.run_id)
    assert reloaded.triage_category == "cat-1"
    assert reloaded.status == "issue_drafted"
    # the recorded run is now postable through the unchanged `issue` path (dry-run)
    import qdevbot.evolve.cli as cli_mod
    from qdevbot.evolve.gateways.github import FakeGitHubGateway
    monkeypatch.setattr(cli_mod, "_make_github_gateway", lambda: FakeGitHubGateway())
    main(["issue", "--run-id", run.run_id, "--out-root", str(out_root)])
    out = capsys.readouterr().out
    assert "harness" in out and "evolving" in out


def test_triage_record_cat2_routes_upstream(tmp_path: Path):
    out_root = tmp_path / "evolve"
    store = EvolutionStore(runs_root=out_root)
    run = store.create_run(workflow="triage", input_kind="bench_run", input_ref="/x/seed-0")
    store.checkpoint(run)
    body_file = tmp_path / "u.md"
    body_file.write_text("upstream config-fix body\n")
    rc = main(["triage-record", "--run-id", run.run_id, "--category", "cat-2",
               "--title", "QDB_X: bad task config", "--body-file", str(body_file),
               "--out-root", str(out_root)])
    assert rc == 0
    assert store.load_run(run.run_id).status == "triage_routed_upstream"
    assert not (store.run_dir(run.run_id) / "issue_draft.md").exists()
