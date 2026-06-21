import json
from pathlib import Path

from qdevbot.evolve.store import EvolutionStore, make_run_id


def test_make_run_id_format():
    from datetime import datetime, timezone
    rid = make_run_id("bench_to_issue", datetime(2026, 6, 21, 10, 35, 0, tzinfo=timezone.utc))
    assert rid == "evo_2026-06-21_103500_bench_to_issue"


def test_create_run_writes_run_json(tmp_path: Path):
    store = EvolutionStore(runs_root=tmp_path)
    run = store.create_run(workflow="bench_to_issue", input_kind="bench_run",
                           input_ref="/x/seed-0", repo_commit="abc1234",
                           run_id="evo_t_bench_to_issue")
    rj = tmp_path / "evo_t_bench_to_issue" / "run.json"
    assert rj.exists()
    assert (tmp_path / "evo_t_bench_to_issue" / "stages").is_dir()
    assert run.status == "running"
    assert run.started_at != ""


def test_write_stage_and_checkpoint_and_reload(tmp_path: Path):
    store = EvolutionStore(runs_root=tmp_path)
    run = store.create_run(workflow="bench_to_issue", input_kind="bench_run",
                           input_ref="/x", run_id="evo_t2")
    path = store.write_stage(run, "ingest", {"task_id": "QDB_1", "calls": 12})
    assert path == "stages/ingest.json"
    saved = json.loads((tmp_path / "evo_t2" / "stages" / "ingest.json").read_text())
    assert saved["task_id"] == "QDB_1"

    run.status = "issue_drafted"
    store.checkpoint(run)
    reloaded = store.load_run("evo_t2")
    assert reloaded.status == "issue_drafted"


def test_write_text_and_events_and_list(tmp_path: Path):
    store = EvolutionStore(runs_root=tmp_path)
    run = store.create_run(workflow="bench_to_issue", input_kind="bench_run",
                           input_ref="/x", run_id="evo_t3")
    store.write_text(run, "issue_draft.md", "# draft\n")
    assert (tmp_path / "evo_t3" / "issue_draft.md").read_text() == "# draft\n"
    store.append_event(run, {"event": "stage_ok", "stage": "ingest"})
    lines = (tmp_path / "evo_t3" / "events.jsonl").read_text().splitlines()
    assert any(json.loads(l).get("event") == "stage_ok" for l in lines)

    store.create_run(workflow="bench_to_issue", input_kind="bench_run",
                     input_ref="/x", run_id="evo_t3b")
    runs = store.list_runs()
    assert [r.run_id for r in runs] == ["evo_t3b", "evo_t3"]
