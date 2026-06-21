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


def test_run_dir_rejects_path_traversal(tmp_path: Path):
    import pytest
    store = EvolutionStore(runs_root=tmp_path)
    for bad in ["../evil", "a/b", "..", "foo/../bar", "x\\y"]:
        with pytest.raises(ValueError):
            store.run_dir(bad)


def test_run_dir_accepts_normal_ids(tmp_path: Path):
    store = EvolutionStore(runs_root=tmp_path)
    assert store.run_dir("evo_2026-06-21_103500_bench_to_issue") == \
        tmp_path / "evo_2026-06-21_103500_bench_to_issue"


def test_auto_run_id_collision_creates_distinct_dirs(tmp_path: Path):
    # Two auto-generated runs that resolve to the same second must not collide.
    store = EvolutionStore(runs_root=tmp_path)
    rid = "evo_2026-06-21_103500_bench_to_issue"
    a = store.create_run(workflow="bench_to_issue", input_kind="bench_run",
                         input_ref="/x", run_id=rid)            # explicit, occupies the slot
    # now simulate the auto path landing on the same id by pre-creating, then auto-create twice
    b = store.create_run(workflow="bench_to_issue", input_kind="bench_run", input_ref="/y")
    c = store.create_run(workflow="bench_to_issue", input_kind="bench_run", input_ref="/z")
    ids = {a.run_id, b.run_id, c.run_id}
    assert len(ids) == 3                      # all distinct
    assert b.run_id != c.run_id


def test_write_stage_redacts_secrets(tmp_path: Path):
    store = EvolutionStore(runs_root=tmp_path)
    run = store.create_run(workflow="bench_to_issue", input_kind="bench_run",
                           input_ref="/x", run_id="evo_redact")
    store.write_stage(run, "analyze", {"evidence": "leaked ghp_ABCDEFGHIJKLMNOPQRSTUVWXYZ012345"})
    saved = (tmp_path / "evo_redact" / "stages" / "analyze.json").read_text()
    assert "ghp_ABCDEFGHIJKLMNOPQRSTUVWXYZ012345" not in saved
    assert "[REDACTED]" in saved
