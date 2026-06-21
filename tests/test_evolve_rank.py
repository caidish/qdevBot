from qdevbot.evolve.stages.ingest import RunBundle
from qdevbot.evolve.stages.rank import rank_failures


def _bundle(status, reward=0, db=0, png=0, exit_code=0):
    return RunBundle(
        seed_dir="s", run_dir="r", run_id="run_x", task_id="QDB_1", seed=0,
        status=status, reward=reward, duration_seconds=120.0, exit_code=exit_code,
        db_count=db, png_count=png, model="m", qdevbot_commit="abc",
        agent_start_t=0.0, agent_end_t=1.0, calls=[],
    )


def test_error_status_is_flaky_env_candidate():
    out = rank_failures(_bundle("error", exit_code=-1))
    assert out.primary_bucket == "flaky_env"
    assert out.classifications[0]["confidence"] == "low"


def test_timeout_is_qdevbot_defect():
    out = rank_failures(_bundle("timeout", exit_code=124))
    assert out.primary_bucket == "qdevbot_defect"


def test_smoke_fail_no_artifacts_is_qdevbot_defect_medium():
    out = rank_failures(_bundle("smoke_fail", db=0, png=0))
    assert out.primary_bucket == "qdevbot_defect"
    assert out.classifications[0]["confidence"] == "medium"


def test_smoke_fail_with_db_no_png_is_task_data_issue():
    out = rank_failures(_bundle("smoke_fail", db=2, png=0))
    assert out.primary_bucket == "task_data_issue"


def test_smoke_pass_is_unknown():
    out = rank_failures(_bundle("smoke_pass", reward=1, db=3, png=2))
    assert out.primary_bucket == "unknown"
