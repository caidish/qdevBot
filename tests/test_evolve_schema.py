from qdevbot.evolve.schema import EvolutionRun, StageRecord


def test_evolution_run_json_roundtrip():
    run = EvolutionRun(
        run_id="evo_2026-06-21_103500_bench_to_issue",
        workflow="bench_to_issue",
        input_kind="bench_run",
        input_ref="/runs/run_x/tasks/QDB_1/seed-0",
        repo_commit="abc1234",
        status="running",
        started_at="2026-06-21T10:35:00Z",
    )
    run.stages.append(StageRecord(name="ingest", status="ok",
                                  started_at="2026-06-21T10:35:01Z",
                                  finished_at="2026-06-21T10:35:02Z",
                                  output_path="stages/ingest.json"))
    run.artifacts.append("issue_draft.md")

    restored = EvolutionRun.from_json(run.to_json())
    assert restored == run
    assert restored.stages[0].name == "ingest"
    assert restored.stages[0].output_path == "stages/ingest.json"


def test_evolution_run_defaults():
    run = EvolutionRun(run_id="r", workflow="bench_to_issue",
                       input_kind="bench_run", input_ref="x")
    assert run.status == "pending"
    assert run.stages == []
    assert run.artifacts == []
    assert run.issue_url is None
    assert run.triage_category is None


def test_evolution_run_triage_category_roundtrips():
    run = EvolutionRun(run_id="r", workflow="triage", input_kind="bench_run",
                       input_ref="x", triage_category="cat-1")
    restored = EvolutionRun.from_json(run.to_json())
    assert restored.triage_category == "cat-1"


def test_evolution_run_loads_without_triage_category():
    # A run.json written before this field existed must still load.
    d = {"run_id": "r", "workflow": "bench_to_issue",
         "input_kind": "bench_run", "input_ref": "x"}
    assert EvolutionRun.from_dict(d).triage_category is None
