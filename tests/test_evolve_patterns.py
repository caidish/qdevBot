from qdevbot.evolve.patterns import (
    ToolCall, categorize, tool_distribution, milestones,
    detect_patterns, PATTERN_FIX_MAP,
)


def _call(name, args="", result="", t_start=None, dur=0, cid="c"):
    return ToolCall(call_id=cid, name=name, args_str=args, result_str=result,
                    is_error=False, duration_ms=dur, t_start=t_start)


def test_inner_op_decodes_instrmcp_proxy():
    assert _call("instrmcp", args='{"status": true}').inner_op() == "instrmcp:status"
    assert _call("instrmcp", args='{"search": "dac"}').inner_op() == "instrmcp:search"
    assert _call("instrmcp", args='{"tool": "measureit_sweep1d"}').inner_op() == \
        "instrmcp:call:measureit_sweep1d"


def test_categorize_buckets():
    assert categorize(_call("instrmcp", args='{"status": true}')) == "discovery"
    assert categorize(_call("instrmcp", args='{"tool": "measureit_sweep1d"}')) == "measureit_action"
    assert categorize(_call("bash")) == "bash"


def test_tool_distribution_sorted_by_count():
    calls = [_call("bash", dur=100), _call("bash", dur=300),
             _call("instrmcp", args='{"status": true}', dur=50)]
    dist = tool_distribution(calls)
    assert dist[0]["category"] == "bash"
    assert dist[0]["count"] == 2
    assert dist[0]["total_ms"] == 400
    assert dist[0]["mean_ms"] == 200.0


def test_milestones_seconds_since_agent_start():
    calls = [_call("instrmcp", args='{"status": true}', t_start=12.0)]
    ms = milestones(calls, agent_start_t=10.0)
    assert ms["first_status"] == 2.0
    assert ms["first_search"] is None


def test_detect_api_exploration_tarpit():
    calls = [_call("instrmcp", args='{"tool":"x","code":"inspect.getsource(foo)"}',
                   t_start=float(i), cid=f"c{i}") for i in range(3)]
    pats = detect_patterns(calls, agent_start_t=0.0)
    labels = {p["label"] for p in pats}
    assert "api_exploration_tarpit" in labels


def test_detect_tool_name_guessing():
    calls = [_call("instrmcp", args='{"describe":"foo"}',
                   result="Tool 'foo' not found", cid="c1"),
             _call("instrmcp", args='{"describe":"bar"}',
                   result="Tool 'bar' not found", cid="c2")]
    pats = detect_patterns(calls, agent_start_t=0.0)
    p = next(p for p in pats if p["label"] == "tool_name_guessing")
    assert p["confidence"] == "high"


def test_pattern_fix_map_covers_all_detectors():
    for label in ["api_exploration_tarpit", "template_signal_ignored",
                  "tool_name_guessing", "discovery_starvation",
                  "closest_miss_no_action"]:
        assert label in PATTERN_FIX_MAP
