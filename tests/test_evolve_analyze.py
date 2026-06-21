from qdevbot.evolve.patterns import ToolCall
from qdevbot.evolve.stages.ingest import RunBundle
from qdevbot.evolve.stages.analyze import analyze


def _bundle(calls):
    return RunBundle(
        seed_dir="s", run_dir="r", run_id="run_x", task_id="QDB_1", seed=0,
        status="smoke_fail", reward=0, duration_seconds=120.0, exit_code=0,
        db_count=0, png_count=0, model="m", qdevbot_commit="abc",
        agent_start_t=0.0, agent_end_t=10.0, calls=calls,
    )


def test_analyze_produces_distribution_milestones_patterns():
    calls = [ToolCall(call_id=f"c{i}", name="instrmcp",
                      args_str='{"tool":"x","code":"inspect.getsource(foo)"}',
                      result_str="", is_error=False, duration_ms=10, t_start=float(i))
             for i in range(3)]
    out = analyze(_bundle(calls))
    assert out.tool_distribution[0]["count"] == 3
    assert "first_status" in out.milestones
    assert any(p["label"] == "api_exploration_tarpit" for p in out.patterns)


def test_analyze_clean_run_has_no_patterns():
    calls = [ToolCall(call_id="c1", name="bash", args_str="", result_str="ok",
                      is_error=False, duration_ms=5, t_start=1.0)]
    out = analyze(_bundle(calls))
    assert out.patterns == []
