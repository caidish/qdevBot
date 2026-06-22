import importlib.util
import json
from pathlib import Path

SHIM = Path(__file__).resolve().parent.parent / ".claude" / "skills" / \
    "evolve-qdevbot-issue" / "analyze_run.py"


def _load_shim():
    spec = importlib.util.spec_from_file_location("evolve_shim", SHIM)
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


def _make_run(tmp_path: Path):
    seed_dir = tmp_path / "run_x" / "tasks" / "QDB_1" / "seed-0"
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
    (tmp_path / "run_x" / "manifest.json").write_text(json.dumps({
        "run_id": "run_x", "model": "m", "qdevbot_commit": "abc",
        "tasks": [{"task_id": "QDB_1", "seed": 0, "status": "smoke_fail", "reward": 0,
                   "duration_seconds": 100.0, "exit_code": 0, "db_count": 0, "png_count": 0}]}))
    return seed_dir


def test_shim_md_output_has_sections(tmp_path: Path, capsys):
    mod = _load_shim()
    seed_dir = _make_run(tmp_path)
    rc = mod.main(["--run-dir", str(seed_dir), "--format", "md"])
    assert rc == 0
    out = capsys.readouterr().out
    assert "## Observation from benchmark" in out
    assert "## Analyze" in out
    assert "## Recommendation" in out


def test_shim_json_output_shape(tmp_path: Path, capsys):
    mod = _load_shim()
    seed_dir = _make_run(tmp_path)
    rc = mod.main(["--run-dir", str(seed_dir), "--format", "json"])
    assert rc == 0
    payload = json.loads(capsys.readouterr().out)
    assert set(payload) >= {"run", "tool_distribution", "milestones", "patterns", "title", "body"}
    assert payload["run"]["task_id"] == "QDB_1"
    assert "calls" not in payload["run"]
