from qdevbot.evolve.patterns import ToolCall
from qdevbot.evolve.stages.ingest import RunBundle
from qdevbot.evolve.stages.analyze import analyze
from qdevbot.evolve.stages.rank import rank_failures
from qdevbot.evolve.stages.draft import render_issue_draft, default_title


def _bundle(calls, status="smoke_fail"):
    return RunBundle(
        seed_dir="/runs/run_x/tasks/QDB_1/seed-0", run_dir="/runs/run_x",
        run_id="run_x", task_id="QDB_1", seed=0, status=status, reward=0,
        duration_seconds=120.0, exit_code=0, db_count=0, png_count=0,
        model="m", qdevbot_commit="abc1234567", agent_start_t=0.0,
        agent_end_t=10.0, calls=calls,
    )


def test_default_title():
    b = _bundle([])
    assert default_title(b) == "QDB_1 (smoke_fail, run_x) — bench failure analysis"


def test_draft_has_three_sections_and_impact():
    calls = [ToolCall(call_id=f"c{i}", name="instrmcp",
                      args_str='{"tool":"x","code":"inspect.getsource(foo)"}',
                      result_str="", is_error=False, duration_ms=10, t_start=float(i))
             for i in range(3)]
    b = _bundle(calls)
    out = render_issue_draft(b, analyze(b), rank_failures(b))
    assert "## Observation from benchmark" in out.body
    assert "## Analyze" in out.body
    assert "## Recommendation" in out.body
    assert "Suspected impact" in out.body
    assert "api_exploration_tarpit" in out.body
    # pattern→fix candidate surfaced for the fired pattern
    assert "src/prompts/sections/mcp.ts" in out.body
    # machine-readable footer preserved (back-compat with the skill)
    assert "detected_patterns=api_exploration_tarpit" in out.body


def test_draft_redacts_secrets_in_body():
    calls = [ToolCall(call_id="c1", name="instrmcp",
                      args_str='{"describe":"sk-ant-api03-AAAAAAAAAAAAAAAAAAAAAAAAAAAA"}',
                      result_str="Tool 'sk-ant-api03-AAAAAAAAAAAAAAAAAAAAAAAAAAAA' not found",
                      is_error=False, duration_ms=10, t_start=1.0)]
    b = _bundle(calls)
    out = render_issue_draft(b, analyze(b), rank_failures(b))
    assert "sk-ant-api03" not in out.body


def test_draft_no_patterns_uses_placeholder_recommendation():
    b = _bundle([], status="smoke_fail")   # no calls → no patterns fire
    out = render_issue_draft(b, analyze(b), rank_failures(b))
    assert "No structured failure pattern detected" in out.body
    assert "_No pattern-mapped fix" in out.body
    assert "detected_patterns= -->" in out.body  # empty footer list
