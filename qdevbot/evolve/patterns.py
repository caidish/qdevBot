"""Tool-call analysis + failure-pattern detection (absorbed from the
evolve-qdevbot-issue skill's analyze_run.py)."""
from __future__ import annotations

import json
import re
from dataclasses import dataclass, field
from typing import Callable, Optional


@dataclass
class ToolCall:
    """One tool call enriched from both trace.jsonl and agent.log."""
    call_id: str
    name: str
    args_str: str
    result_str: str
    is_error: bool
    duration_ms: int
    t_start: Optional[float] = None
    t_end: Optional[float] = None
    args: dict = field(default_factory=dict)

    def __post_init__(self):
        try:
            self.args = json.loads(self.args_str) if self.args_str else {}
        except json.JSONDecodeError:
            self.args = {}

    def inner_op(self) -> str:
        if self.name != "instrmcp":
            return self.name
        a = self.args
        if a.get("status"):
            return "instrmcp:status"
        if "search" in a:
            return "instrmcp:search"
        if "describe" in a:
            return "instrmcp:describe"
        if a.get("resources"):
            return "instrmcp:resources"
        if "resource_uri" in a:
            return "instrmcp:resource_uri"
        if "tool" in a:
            return f"instrmcp:call:{a['tool']}"
        return "instrmcp:?"


def categorize(call: ToolCall) -> str:
    op = call.inner_op()
    if op in {"instrmcp:status", "instrmcp:search", "instrmcp:describe"}:
        return "discovery"
    if op in {"instrmcp:resources", "instrmcp:resource_uri"}:
        return "resources"
    if op.startswith("instrmcp:call:notebook_") and ("execute" in op or "add_cell" in op
                                                     or "update" in op or "apply_patch" in op):
        return "notebook_write_execute"
    if op.startswith("instrmcp:call:notebook_"):
        return "notebook_read"
    if op.startswith("instrmcp:call:measureit_"):
        return "measureit_action"
    if op.startswith("instrmcp:call:qcodes_"):
        return "qcodes"
    if op.startswith("instrmcp:call:database_"):
        return "database"
    if op.startswith("instrmcp:call:mcp_"):
        return "resources"
    if op == "todo_write":
        return "planning"
    if op in {"bash", "read", "write", "patch", "find_files", "fs_search", "safety_check"}:
        return op
    return "other"


def tool_distribution(calls: list[ToolCall]) -> list[dict]:
    cats: dict[str, dict] = {}
    for c in calls:
        cat = categorize(c)
        d = cats.setdefault(cat, {"category": cat, "count": 0, "total_ms": 0})
        d["count"] += 1
        d["total_ms"] += c.duration_ms
    out = []
    for d in cats.values():
        d["mean_ms"] = round(d["total_ms"] / d["count"], 1) if d["count"] else 0
        out.append(d)
    out.sort(key=lambda x: -x["count"])
    return out


def milestones(calls: list[ToolCall], agent_start_t: float) -> dict:
    t0 = agent_start_t or 0.0

    def first_when(pred: Callable[[ToolCall], bool]) -> Optional[float]:
        for c in calls:
            if c.t_start is not None and pred(c):
                return round(c.t_start - t0, 1)
        return None

    return {
        "first_status": first_when(lambda c: c.inner_op() == "instrmcp:status"),
        "first_search": first_when(lambda c: c.inner_op() == "instrmcp:search"),
        "first_describe": first_when(lambda c: c.inner_op() == "instrmcp:describe"),
        "first_resources": first_when(
            lambda c: c.inner_op() in {"instrmcp:resources", "instrmcp:resource_uri"}
                       or c.inner_op() in {"instrmcp:call:mcp_get_resource",
                                           "instrmcp:call:mcp_list_resources"}),
        "first_measureit_action": first_when(
            lambda c: c.inner_op().startswith("instrmcp:call:measureit_")),
        "first_notebook_execute": first_when(
            lambda c: "notebook_execute" in c.inner_op()),
        "first_inspect_getsource": first_when(
            lambda c: "inspect.getsource" in c.args_str
                       or "inspect.getsource" in c.result_str[:500]),
        "first_real_sweep_attempt": first_when(
            lambda c: re.search(r"Sweep1D\s*\(|Sweep2D\s*\(|SimulSweep\s*\(", c.args_str)),
    }


def detect_patterns(calls: list[ToolCall], agent_start_t: float) -> list[dict]:
    """Return [{label, confidence, evidence, refs}] for each fired pattern."""
    t0 = agent_start_t or 0.0
    fired: list[dict] = []

    # 1. api_exploration_tarpit
    inspects = [c for c in calls if "inspect.getsource" in c.args_str]
    if len(inspects) >= 3:
        fired.append({
            "label": "api_exploration_tarpit",
            "confidence": "high",
            "evidence": f"{len(inspects)} `inspect.getsource` cell-additions detected. "
                        f"First at t+{(inspects[0].t_start or t0) - t0:.0f}s, "
                        f"last at t+{(inspects[-1].t_start or t0) - t0:.0f}s.",
            "refs": [c.call_id for c in inspects[:3]],
        })

    # 2. template_signal_ignored
    template_pat = re.compile(
        r"resource://[a-z0-9_]*?(template|example|snippet)|_template\b|_example\b",
        re.IGNORECASE)
    template_hits = [c for c in calls if template_pat.search(c.result_str)]
    fetched_resources = any(
        c.inner_op() in {"instrmcp:resources", "instrmcp:resource_uri",
                         "instrmcp:call:mcp_get_resource", "instrmcp:call:mcp_list_resources"}
        for c in calls)
    if template_hits and not fetched_resources:
        fired.append({
            "label": "template_signal_ignored",
            "confidence": "high",
            "evidence": f"Template URIs surfaced in {len(template_hits)} tool result(s) "
                        f"(first at t+{(template_hits[0].t_start or t0) - t0:.0f}s) but the agent "
                        f"never called `instrmcp({{resources: true}})` or `mcp_get_resource`. "
                        f"Templates were visible but unfetched.",
            "refs": [c.call_id for c in template_hits[:2]],
        })

    # 3. tool_name_guessing
    not_found_pat = re.compile(r"Tool '[^']+' not found", re.IGNORECASE)
    guesses = [c for c in calls if not_found_pat.search(c.result_str)]
    if guesses:
        names = []
        for g in guesses:
            m = re.search(r"'([^']+)' not found", g.result_str)
            if m:
                names.append(m.group(1))
        fired.append({
            "label": "tool_name_guessing",
            "confidence": "high" if len(guesses) >= 2 else "medium",
            "evidence": f"{len(guesses)} `describe` call(s) returned 'Tool not found' "
                        f"for guessed names: {names[:5]}.",
            "refs": [g.call_id for g in guesses[:3]],
        })

    # 4. discovery_starvation
    saw_resources_in_status = False
    for c in calls:
        if c.inner_op() == "instrmcp:status" and "resources" in c.result_str.lower():
            if re.search(r'"resources"\s*:\s*\d', c.result_str):
                saw_resources_in_status = True
                break
    if not saw_resources_in_status and not fetched_resources:
        if any(c.inner_op() == "instrmcp:status" for c in calls):
            fired.append({
                "label": "discovery_starvation",
                "confidence": "high",
                "evidence": "instrMCP `status` response did not surface a `resources` count "
                            "field, and the agent never called `{resources: true}`. The "
                            "templates path is invisible to a normal status→search→describe "
                            "discovery loop.",
                "refs": [],
            })

    # 5. closest_miss_no_action
    safety_calls = [c for c in calls if c.name == "safety_check"]
    sweep_attempts = [c for c in calls
                      if re.search(r"Sweep1D\s*\(|Sweep2D\s*\(|SimulSweep\s*\(", c.args_str)]
    if safety_calls and not sweep_attempts:
        fired.append({
            "label": "closest_miss_no_action",
            "confidence": "high",
            "evidence": f"Agent ran a `safety_check` at "
                        f"t+{(safety_calls[-1].t_start or t0) - t0:.0f}s (implies an action was "
                        f"being prepared) but never wrote a "
                        "`Sweep1D(`/`Sweep2D(`/`SimulSweep(` instantiation into any cell.",
            "refs": [safety_calls[-1].call_id],
        })

    return fired


# Pattern → suggested fix location (from SKILL.md's pattern→fix table).
PATTERN_FIX_MAP: dict[str, str] = {
    "api_exploration_tarpit": "src/prompts/sections/mcp.ts + src/hooks/doom-loop.ts",
    "template_signal_ignored": "src/mcp/instrmcp-adapter.ts (surface resources in status) + src/mcp/tool-cache.ts",
    "tool_name_guessing": "src/mcp/instrmcp-adapter.ts (fuzzy suggest) + src/hooks/reflection.ts",
    "discovery_starvation": "src/mcp/instrmcp-adapter.ts (status must surface resources count)",
    "closest_miss_no_action": "nudge after safety_check passes; or fix the upstream tarpit",
}
