import json
from pathlib import Path

from qdevbot.evolve.cli import main


def _make_bench_run(root: Path):
    seed_dir = root / "run_x" / "tasks" / "QDB_1" / "seed-0"
    (seed_dir / "artifacts").mkdir(parents=True)
    trace = [{"t": 0.0, "type": "agent_start"},
             {"t": 1.0, "type": "tool_start", "name": "bash", "call_id": "c1"},
             {"t": 2.0, "type": "tool_end", "call_id": "c1", "ok": True, "latency_ms": 1000},
             {"t": 3.0, "type": "agent_end", "status": "completed"}]
    (seed_dir / "trace.jsonl").write_text("\n".join(json.dumps(e) for e in trace) + "\n")
    (seed_dir / "artifacts" / "agent.log").write_text(json.dumps({
        "status": "ok", "tool_calls": [
            {"id": "c1", "name": "bash", "args": "{}", "result": "ok",
             "isError": False, "duration_ms": 1000}]}, indent=2))
    (root / "run_x" / "manifest.json").write_text(json.dumps({
        "run_id": "run_x", "model": "m", "qdevbot_commit": "abc",
        "tasks": [{"task_id": "QDB_1", "seed": 0, "status": "smoke_fail", "reward": 0,
                   "duration_seconds": 100.0, "exit_code": 0, "db_count": 0, "png_count": 0}]}))
    return seed_dir


def test_cli_analyze_writes_draft(tmp_path: Path, capsys):
    seed_dir = _make_bench_run(tmp_path / "bench")
    out_root = tmp_path / "evolve"
    rc = main(["analyze", "--run-dir", str(seed_dir), "--out-root", str(out_root)])
    assert rc == 0
    runs = list(out_root.iterdir())
    assert len(runs) == 1
    assert (runs[0] / "issue_draft.md").exists()
    printed = capsys.readouterr().out
    assert "issue_draft.md" in printed


def test_cli_analyze_latest(tmp_path: Path):
    _make_bench_run(tmp_path / "bench")
    out_root = tmp_path / "evolve"
    rc = main(["analyze", "--latest", "--bench-runs-root", str(tmp_path / "bench"),
               "--out-root", str(out_root)])
    assert rc == 0
    runs = list(out_root.iterdir())
    assert len(runs) == 1
    assert (runs[0] / "issue_draft.md").exists()


def test_cli_list_and_show(tmp_path: Path, capsys):
    seed_dir = _make_bench_run(tmp_path / "bench")
    out_root = tmp_path / "evolve"
    main(["analyze", "--run-dir", str(seed_dir), "--out-root", str(out_root)])
    capsys.readouterr()  # clear

    assert main(["list", "--out-root", str(out_root)]) == 0
    list_out = capsys.readouterr().out
    assert "issue_drafted" in list_out
    run_id = next(out_root.iterdir()).name

    assert main(["show", run_id, "--out-root", str(out_root)]) == 0
    show_out = capsys.readouterr().out
    assert "QDB_1" in show_out


def test_cli_show_missing_returns_2(tmp_path: Path):
    assert main(["show", "nope", "--out-root", str(tmp_path / "evolve")]) == 2
