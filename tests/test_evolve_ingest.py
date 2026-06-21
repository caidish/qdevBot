import json
from pathlib import Path

import pytest

from qdevbot.evolve.stages.ingest import ingest_bench_run, find_latest_seed_dir


def _make_run(tmp_path: Path, task="QDB_1", seed=0):
    seed_dir = tmp_path / "run_x" / "tasks" / task / f"seed-{seed}"
    (seed_dir / "artifacts").mkdir(parents=True)
    trace = [
        {"t": 100.0, "type": "agent_start", "model": "m"},
        {"t": 101.0, "type": "tool_start", "name": "instrmcp", "call_id": "c1"},
        {"t": 103.0, "type": "tool_end", "call_id": "c1", "ok": True, "latency_ms": 2000},
        {"t": 110.0, "type": "agent_end", "status": "completed"},
    ]
    (seed_dir / "trace.jsonl").write_text("\n".join(json.dumps(e) for e in trace) + "\n")
    agent_log = {
        "status": "ok",
        "tool_calls": [
            {"id": "c1", "name": "instrmcp", "args": '{"status": true}',
             "result": '{"connected": true}', "isError": False, "duration_ms": 2000},
        ],
    }
    (seed_dir / "artifacts" / "agent.log").write_text(
        "[entrypoint] starting\n" + json.dumps(agent_log, indent=2) + "\n")
    manifest = {
        "run_id": "run_x", "model": "gpt-x", "qdevbot_commit": "abc1234",
        "tasks": [{"task_id": task, "seed": seed, "status": "smoke_fail",
                   "reward": 0, "duration_seconds": 120.0, "exit_code": 0,
                   "db_count": 0, "png_count": 0}],
    }
    (tmp_path / "run_x" / "manifest.json").write_text(json.dumps(manifest))
    return seed_dir


def test_ingest_joins_trace_and_log(tmp_path: Path):
    seed_dir = _make_run(tmp_path)
    bundle = ingest_bench_run(seed_dir)
    assert bundle.task_id == "QDB_1"
    assert bundle.seed == 0
    assert bundle.status == "smoke_fail"
    assert bundle.qdevbot_commit == "abc1234"
    assert bundle.agent_start_t == 100.0
    assert len(bundle.calls) == 1
    c = bundle.calls[0]
    assert c.call_id == "c1" and c.name == "instrmcp"
    assert c.t_start == 101.0 and c.t_end == 103.0
    assert c.inner_op() == "instrmcp:status"


def test_ingest_missing_trace_raises(tmp_path: Path):
    seed_dir = tmp_path / "empty" / "tasks" / "QDB_1" / "seed-0"
    seed_dir.mkdir(parents=True)
    with pytest.raises(FileNotFoundError):
        ingest_bench_run(seed_dir)


def test_ingest_missing_agent_log_raises(tmp_path: Path):
    seed_dir = tmp_path / "run_y" / "tasks" / "QDB_1" / "seed-0"
    (seed_dir / "artifacts").mkdir(parents=True)
    (seed_dir / "trace.jsonl").write_text('{"t": 0.0, "type": "agent_start"}\n')
    # trace.jsonl present, artifacts/agent.log absent
    with pytest.raises(FileNotFoundError):
        ingest_bench_run(seed_dir)


def test_legacy_run_dict_shape(tmp_path: Path):
    bundle = ingest_bench_run(_make_run(tmp_path))
    d = bundle.to_legacy_run_dict()
    assert d["task_id"] == "QDB_1"
    assert "calls" not in d
    assert d["qdevbot_commit"] == "abc1234"


def test_find_latest_seed_dir(tmp_path: Path):
    _make_run(tmp_path)
    found = find_latest_seed_dir(tmp_path)
    assert found.name == "seed-0"
