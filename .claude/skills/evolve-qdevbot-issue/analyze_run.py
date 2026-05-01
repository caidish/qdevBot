#!/usr/bin/env python3
"""Analyze a qdevbot bench run and emit a structured failure report.

Usage:
    python analyze_run.py --latest                   # most recent run, seed-0 of first task
    python analyze_run.py --run-dir <seed-dir>       # specific (run, task, seed)
    python analyze_run.py --latest --format md       # markdown body for `gh issue create`
    python analyze_run.py --latest --post            # create the issue (asks confirmation)
    python analyze_run.py --latest --post --yes      # create without confirmation

Joins trace.jsonl (timestamps + call_ids) with artifacts/agent.log (full args + results)
to produce metrics + detected failure patterns. The skill (SKILL.md) wraps this script
and provides the recommendation prose by mapping detected patterns to known fixes.
"""
from __future__ import annotations

import argparse
import json
import re
import subprocess
import sys
from dataclasses import dataclass, field, asdict
from pathlib import Path
from typing import Any, Optional

DEFAULT_RUNS_ROOT = Path.home() / ".qdevbot" / "bench" / "runs"


# ---------------------------- data ingestion ----------------------------


@dataclass
class ToolCall:
    """One tool call enriched from both trace.jsonl and agent.log."""
    call_id: str
    name: str
    args_str: str            # raw JSON string (may be truncated in log)
    result_str: str          # raw JSON string (may be truncated)
    is_error: bool
    duration_ms: int
    t_start: Optional[float] = None
    t_end: Optional[float] = None
    args: dict = field(default_factory=dict)        # parsed best-effort

    def __post_init__(self):
        try:
            self.args = json.loads(self.args_str) if self.args_str else {}
        except json.JSONDecodeError:
            self.args = {}

    def inner_op(self) -> str:
        """For the `instrmcp` proxy, return the inner operation name; else self.name."""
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
            inner = a["tool"]
            return f"instrmcp:call:{inner}"
        return "instrmcp:?"


def load_run(seed_dir: Path) -> dict:
    """Load manifest row + trace events + agent.log tool_calls into one dict."""
    seed_dir = Path(seed_dir)
    artifacts = seed_dir / "artifacts"
    trace_path = seed_dir / "trace.jsonl"
    log_path = artifacts / "agent.log"
    if not trace_path.exists():
        raise FileNotFoundError(f"trace.jsonl missing at {trace_path}")
    if not log_path.exists():
        raise FileNotFoundError(f"artifacts/agent.log missing at {log_path}")

    # find run dir + task_id + seed by walking up
    run_dir = seed_dir.parent.parent.parent  # seed-N → task_id → tasks → run_dir
    manifest_path = run_dir / "manifest.json"
    manifest = json.loads(manifest_path.read_text()) if manifest_path.exists() else {}
    task_id = seed_dir.parent.name
    seed = int(seed_dir.name.removeprefix("seed-")) if seed_dir.name.startswith("seed-") else 0
    row = next((r for r in manifest.get("tasks", [])
                if r.get("task_id") == task_id and r.get("seed") == seed), {})

    # trace events: timestamps + call_ids
    events = []
    for line in trace_path.read_text().splitlines():
        line = line.strip()
        if not line:
            continue
        try:
            events.append(json.loads(line))
        except json.JSONDecodeError:
            continue

    # join: build call_id → (t_start, t_end)
    call_times: dict[str, dict[str, float]] = {}
    for e in events:
        cid = e.get("call_id")
        if not cid:
            continue
        if e.get("type") == "tool_start":
            call_times.setdefault(cid, {})["t_start"] = e["t"]
        elif e.get("type") == "tool_end":
            call_times.setdefault(cid, {})["t_end"] = e["t"]

    # agent.log: extract the JSON object containing tool_calls
    log_text = log_path.read_text()
    # find the first "{" after the [entrypoint] preamble; greedy until end-of-tool_calls
    json_start = log_text.find('{\n  "status":')
    if json_start < 0:
        json_start = log_text.find("{\n    \"status\":")
    if json_start < 0:
        # fallback: locate the first '{' followed by '"status"'
        m = re.search(r'\{\s*"status"', log_text)
        json_start = m.start() if m else -1
    tool_calls_raw: list[dict] = []
    if json_start >= 0:
        # naive but works: find the matching "tool_calls" array and parse each element
        # Try to parse the whole top-level JSON; the log may contain trailing entrypoint lines
        snippet = log_text[json_start:]
        # locate end of the JSON object by tracking braces (strings excluded)
        end_idx = _find_json_end(snippet)
        if end_idx > 0:
            try:
                payload = json.loads(snippet[:end_idx])
                tool_calls_raw = payload.get("tool_calls", []) or []
            except json.JSONDecodeError:
                # parser failure — still try regex fallback below
                tool_calls_raw = []
    if not tool_calls_raw:
        # regex fallback: extract individual tool_call objects
        tool_calls_raw = _regex_extract_tool_calls(log_text)

    calls: list[ToolCall] = []
    agent_start_t = next((e["t"] for e in events if e.get("type") == "agent_start"), None)
    agent_end_t = next((e["t"] for e in events if e.get("type") == "agent_end"), None)
    for tc in tool_calls_raw:
        cid = tc.get("id", "")
        ct = call_times.get(cid, {})
        calls.append(ToolCall(
            call_id=cid,
            name=tc.get("name", ""),
            args_str=tc.get("args", ""),
            result_str=tc.get("result", ""),
            is_error=bool(tc.get("isError", False)),
            duration_ms=int(tc.get("duration_ms", 0)),
            t_start=ct.get("t_start"),
            t_end=ct.get("t_end"),
        ))

    return {
        "seed_dir": str(seed_dir),
        "run_dir": str(run_dir),
        "run_id": manifest.get("run_id"),
        "task_id": task_id,
        "seed": seed,
        "status": row.get("status"),
        "reward": row.get("reward"),
        "duration_seconds": row.get("duration_seconds"),
        "exit_code": row.get("exit_code"),
        "db_count": row.get("db_count"),
        "png_count": row.get("png_count"),
        "model": manifest.get("model"),
        "qdevbot_commit": manifest.get("qdevbot_commit"),
        "agent_start_t": agent_start_t,
        "agent_end_t": agent_end_t,
        "calls": calls,
    }


def _find_json_end(text: str) -> int:
    """Return index just past the matching closing brace of the JSON object starting at 0."""
    depth = 0
    in_str = False
    esc = False
    for i, ch in enumerate(text):
        if esc:
            esc = False
            continue
        if ch == "\\" and in_str:
            esc = True
            continue
        if ch == '"':
            in_str = not in_str
            continue
        if in_str:
            continue
        if ch == "{":
            depth += 1
        elif ch == "}":
            depth -= 1
            if depth == 0:
                return i + 1
    return -1


def _regex_extract_tool_calls(log_text: str) -> list[dict]:
    """Best-effort: pull out each {id, name, args, result, isError, duration_ms} block."""
    out = []
    # capture each tool_call object (greedy match between balanced braces is hard with regex;
    # this works for the qdevbot log format which is pretty-printed)
    pattern = re.compile(
        r'\{\s*"id":\s*"([^"]+)",\s*"name":\s*"([^"]+)",\s*"args":\s*"((?:[^"\\]|\\.)*)",'
        r'\s*"result":\s*"((?:[^"\\]|\\.)*)",\s*"isError":\s*(true|false),'
        r'\s*"duration_ms":\s*(\d+)\s*\}',
        re.DOTALL,
    )
    for m in pattern.finditer(log_text):
        out.append({
            "id": m.group(1),
            "name": m.group(2),
            "args": m.group(3).encode().decode("unicode_escape"),
            "result": m.group(4).encode().decode("unicode_escape"),
            "isError": m.group(5) == "true",
            "duration_ms": int(m.group(6)),
        })
    return out


# ---------------------------- analysis ----------------------------


def categorize(call: ToolCall) -> str:
    """Group calls into a small set of categories."""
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
        return "resources"          # mcp_list_resources / mcp_get_resource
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


def milestones(run: dict) -> dict:
    calls = run["calls"]
    t0 = run.get("agent_start_t") or 0.0

    def first_when(pred) -> Optional[float]:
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
            lambda c: re.search(r"Sweep1D\s*\(|Sweep2D\s*\(|SimulSweep\s*\(",
                                c.args_str)),
    }


def detect_patterns(run: dict) -> list[dict]:
    """Return a list of {label, evidence, confidence, refs} for each fired pattern."""
    calls = run["calls"]
    t0 = run.get("agent_start_t") or 0.0
    fired: list[dict] = []

    # ---- 1. api_exploration_tarpit
    inspects = [c for c in calls if "inspect.getsource" in c.args_str]
    if len(inspects) >= 3:
        fired.append({
            "label": "api_exploration_tarpit",
            "confidence": "high",
            "evidence": f"{len(inspects)} `inspect.getsource` cell-additions detected. "
                        f"First at t+{(inspects[0].t_start - t0):.0f}s, "
                        f"last at t+{(inspects[-1].t_start - t0):.0f}s.",
            "refs": [c.call_id for c in inspects[:3]],
        })

    # ---- 2. template_signal_ignored
    template_pat = re.compile(
        r"resource://[a-z0-9_]*?(template|example|snippet)|_template\b|_example\b",
        re.IGNORECASE)
    template_hits: list[ToolCall] = []
    for c in calls:
        if template_pat.search(c.result_str):
            template_hits.append(c)
    fetched_resources = any(
        c.inner_op() in {"instrmcp:resources", "instrmcp:resource_uri",
                         "instrmcp:call:mcp_get_resource", "instrmcp:call:mcp_list_resources"}
        for c in calls)
    if template_hits and not fetched_resources:
        fired.append({
            "label": "template_signal_ignored",
            "confidence": "high",
            "evidence": f"Template URIs surfaced in {len(template_hits)} tool result(s) "
                        f"(first at t+{(template_hits[0].t_start - t0):.0f}s) but the agent "
                        f"never called `instrmcp({{resources: true}})` or "
                        f"`mcp_get_resource`. Templates were visible but unfetched.",
            "refs": [c.call_id for c in template_hits[:2]],
        })

    # ---- 3. tool_name_guessing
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

    # ---- 4. discovery_starvation
    saw_resources_in_status = False
    for c in calls:
        if c.inner_op() == "instrmcp:status" and "resources" in c.result_str.lower():
            # check that "resources" appears as a first-class field, not just tool name
            if re.search(r'"resources"\s*:\s*\d', c.result_str):
                saw_resources_in_status = True
                break
    if not saw_resources_in_status and not fetched_resources:
        # only flag if a status call was made (so we know the surface is the issue)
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

    # ---- 5. closest_miss_no_action
    safety_calls = [c for c in calls if c.name == "safety_check"]
    sweep_attempts = [c for c in calls
                      if re.search(r"Sweep1D\s*\(|Sweep2D\s*\(|SimulSweep\s*\(",
                                   c.args_str)]
    if safety_calls and not sweep_attempts:
        fired.append({
            "label": "closest_miss_no_action",
            "confidence": "high",
            "evidence": f"Agent ran a `safety_check` at t+{(safety_calls[-1].t_start - t0):.0f}s "
                        "(implies an action was being prepared) but never wrote a "
                        "`Sweep1D(`/`Sweep2D(`/`SimulSweep(` instantiation into any cell.",
            "refs": [safety_calls[-1].call_id],
        })

    return fired


# ---------------------------- rendering ----------------------------


def render_markdown(run: dict, dist: list[dict], ms: dict, patterns: list[dict]) -> str:
    """Produce a body for `gh issue create`, in the obs/analyze/recommendation schema."""
    lines: list[str] = []
    rid = run.get("run_id") or "?"
    tid = run.get("task_id") or "?"
    sd = run.get("seed", 0)
    status = run.get("status") or "?"
    rew = run.get("reward")
    dur = run.get("duration_seconds")
    db = run.get("db_count")
    png = run.get("png_count")
    commit = (run.get("qdevbot_commit") or "?")[:7]

    lines.append(f"> Auto-generated by `evolve-qdevbot-issue` skill from run "
                 f"`{rid}` (commit `{commit}`).")
    lines.append("")
    lines.append("## Observation from benchmark")
    lines.append("")
    lines.append(f"`{tid}` (seed {sd}): **{status}**, reward={rew}, "
                 f"{db} .db / {png} .png in {dur:.0f}s." if dur is not None
                 else f"`{tid}` (seed {sd}): **{status}**, reward={rew}, "
                      f"{db} .db / {png} .png.")
    lines.append("")

    # Tool distribution
    total = sum(d["count"] for d in dist) or 1
    lines.append("**Tool call distribution** (total: %d calls):" % total)
    lines.append("")
    lines.append("| Category | Count | % | Total ms | Mean ms |")
    lines.append("|---|---:|---:|---:|---:|")
    for d in dist:
        pct = round(d["count"] / total * 100, 1)
        lines.append(f"| {d['category']} | {d['count']} | {pct}% | "
                     f"{d['total_ms']} | {d['mean_ms']} |")
    lines.append("")

    # Milestones
    lines.append("**Time-to-first-action (seconds since `agent_start`):**")
    lines.append("")
    lines.append("| Milestone | t (s) |")
    lines.append("|---|---:|")
    pretty = {
        "first_status": "First `status` call",
        "first_search": "First `search` call",
        "first_describe": "First `describe` call",
        "first_resources": "First `resources`/`mcp_get_resource` call",
        "first_measureit_action": "First `measureit_*` action",
        "first_notebook_execute": "First `notebook_execute_active_cell`",
        "first_inspect_getsource": "First `inspect.getsource` cell",
        "first_real_sweep_attempt": "First `Sweep1D(`/`Sweep2D(` instantiation",
    }
    for k, label in pretty.items():
        v = ms.get(k)
        lines.append(f"| {label} | {v if v is not None else '_never_'} |")
    lines.append("")

    lines.append(f"Run artifacts: `{run['seed_dir']}/`")
    lines.append("")

    # Analyze
    lines.append("## Analyze")
    lines.append("")
    if patterns:
        lines.append("Detected failure patterns:")
        lines.append("")
        for p in patterns:
            lines.append(f"- **{p['label']}** ({p['confidence']} confidence): {p['evidence']}")
        lines.append("")
    else:
        lines.append("No structured failure pattern detected by this analyzer. The run may "
                     "have succeeded, or the failure mode is novel and not yet pattern-matched. "
                     "Inspect the run artifacts manually.")
        lines.append("")

    # Recommendation — placeholder; the skill instructs Claude to fill this with
    # judgment-driven prose drawing from the patterns above + the FIX_TEMPLATES table.
    lines.append("## Recommendation")
    lines.append("")
    lines.append("_To be filled by the skill operator. See "
                 "`.claude/skills/evolve-qdevbot-issue/SKILL.md` for the "
                 "pattern→fix mapping table._")
    lines.append("")

    # Machine-readable footer for the skill to consume
    fired_labels = [p["label"] for p in patterns]
    lines.append("<!-- evolve-qdevbot-issue: detected_patterns=" +
                 ",".join(fired_labels) + " -->")

    return "\n".join(lines) + "\n"


# ---------------------------- gh issue creation ----------------------------


def create_issue(title: str, body: str, label: str = "evolving") -> str:
    """Run `gh issue create` and return the issue URL on success."""
    proc = subprocess.run(
        ["gh", "issue", "create", "--label", label, "--title", title, "--body", body],
        capture_output=True, text=True, check=False,
    )
    if proc.returncode != 0:
        raise RuntimeError(f"gh issue create failed: {proc.stderr.strip() or proc.stdout.strip()}")
    return proc.stdout.strip()


def default_title(run: dict) -> str:
    tid = run.get("task_id") or "?"
    status = run.get("status") or "?"
    rid = run.get("run_id") or "?"
    return f"{tid} ({status}, {rid}) — bench failure analysis"


# ---------------------------- self-review via codex ----------------------------


def review_with_codex(body: str, *, model: str = "gpt-5.5",
                      reasoning: str = "high", timeout_sec: int = 1200) -> tuple[str, bool]:
    """Pipe the draft body + review prompt to codex and capture the review.

    Returns (review_text, passed). `passed` is True iff the review's VERDICT
    section contains the literal token "PASS" (and not "FAIL"). Any other
    state — FAIL, partial output, codex error — is treated as not-passed so
    the operator must decide.
    """
    prompt_path = Path(__file__).resolve().parent / "review_prompt.md"
    if not prompt_path.exists():
        raise FileNotFoundError(f"review prompt missing at {prompt_path}")
    full_prompt = prompt_path.read_text() + "\n\n" + body
    cmd = [
        "codex", "exec", "--skip-git-repo-check",
        "-m", model,
        "--config", f"model_reasoning_effort={reasoning}",
        "--sandbox", "read-only",
        "-",
    ]
    proc = subprocess.run(cmd, input=full_prompt, capture_output=True,
                          text=True, timeout=timeout_sec, check=False)
    review = proc.stdout.strip()
    if proc.returncode != 0:
        review = (review + f"\n\n[codex exited {proc.returncode}; stderr: "
                  + proc.stderr.strip()[-500:] + "]")
    # parse VERDICT
    m = re.search(r"=== VERDICT ===\s*\n\s*(PASS|FAIL)", review)
    passed = bool(m and m.group(1) == "PASS")
    return review, passed


# ---------------------------- locator ----------------------------


def find_latest_seed_dir(runs_root: Path) -> Path:
    """Most recent run that actually has an agent.log to analyze.

    Empty runs (failed before the agent wrote anything) are skipped so the
    script doesn't crash on them — the user almost always means "the most
    recent useful run".
    """
    runs_root = Path(runs_root)
    if not runs_root.exists():
        raise SystemExit(f"runs root not found: {runs_root}")
    runs = sorted([d for d in runs_root.iterdir() if d.is_dir()], reverse=True)
    if not runs:
        raise SystemExit(f"no runs in {runs_root}")
    for run in runs:
        tasks_dir = run / "tasks"
        if not tasks_dir.exists():
            continue
        for task in sorted(tasks_dir.iterdir()):
            for seed in sorted(task.iterdir()):
                if (seed / "artifacts" / "agent.log").exists():
                    return seed
    raise SystemExit(f"no run under {runs_root} has artifacts/agent.log; "
                     "pass --run-dir explicitly")


# ---------------------------- main ----------------------------


def main(argv: Optional[list[str]] = None) -> int:
    p = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    g = p.add_mutually_exclusive_group(required=True)
    g.add_argument("--run-dir", help="absolute path to a seed-N dir")
    g.add_argument("--latest", action="store_true",
                   help=f"use the most recent run under {DEFAULT_RUNS_ROOT}")
    p.add_argument("--runs-root", default=str(DEFAULT_RUNS_ROOT),
                   help=f"override runs root (default: {DEFAULT_RUNS_ROOT})")
    p.add_argument("--format", choices=["json", "md"], default="json")
    p.add_argument("--post", action="store_true",
                   help="create a GitHub issue with the rendered body")
    p.add_argument("--yes", action="store_true",
                   help="skip the interactive confirmation when --post is set")
    p.add_argument("--title", help="issue title (default: auto-derived from run)")
    p.add_argument("--label", default="evolving", help="issue label (default: evolving)")
    p.add_argument("--review", action="store_true",
                   help="run the codex (gpt-5.5) self-review on the body before "
                        "posting; gates --post on PASS unless --yes is set")
    p.add_argument("--review-model", default="gpt-5.5",
                   help="model for --review (default: gpt-5.5)")
    p.add_argument("--review-effort", default="high",
                   choices=["xhigh", "high", "medium"],
                   help="reasoning effort for --review. high (default) takes ~5–8 min "
                        "with multi-file verification; xhigh routinely times out at "
                        "20 min on this prompt size; medium is fast but shallower.")
    args = p.parse_args(argv)

    seed_dir = Path(args.run_dir) if args.run_dir else find_latest_seed_dir(Path(args.runs_root))
    run = load_run(seed_dir)
    dist = tool_distribution(run["calls"])
    ms = milestones(run)
    patterns = detect_patterns(run)

    body = render_markdown(run, dist, ms, patterns)

    review_text: Optional[str] = None
    review_passed: Optional[bool] = None
    if args.review:
        sys.stderr.write(f"\n[review] running codex {args.review_model} ({args.review_effort})...\n")
        sys.stderr.flush()
        try:
            review_text, review_passed = review_with_codex(
                body, model=args.review_model, reasoning=args.review_effort)
        except FileNotFoundError as e:
            sys.stderr.write(f"[review] {e}\n")
            return 2
        except subprocess.TimeoutExpired:
            sys.stderr.write("[review] codex timed out (20 min)\n")
            return 2

    if args.format == "json":
        out = {
            "run": {k: v for k, v in run.items() if k != "calls"},
            "tool_distribution": dist,
            "milestones": ms,
            "patterns": patterns,
            "title": args.title or default_title(run),
            "body": body,
        }
        if args.review:
            out["review"] = {"text": review_text, "passed": review_passed}
        print(json.dumps(out, indent=2, default=str))
    else:
        sys.stdout.write(body)

    if args.review:
        sys.stderr.write("\n=== codex review ===\n" + (review_text or "") + "\n")
        sys.stderr.flush()

    if args.post:
        title = args.title or default_title(run)
        if args.review and not review_passed and not args.yes:
            sys.stderr.write("\n[post] review verdict was not PASS; refusing to post. "
                             "Use --yes to override after addressing the issues.\n")
            return 1
        if not args.yes:
            sys.stderr.write(f"\nAbout to create issue: {title!r} with label {args.label!r}.\n"
                             "Continue? [y/N] ")
            sys.stderr.flush()
            ans = sys.stdin.readline().strip().lower()
            if ans not in {"y", "yes"}:
                sys.stderr.write("Aborted.\n")
                return 1
        url = create_issue(title, body, label=args.label)
        sys.stderr.write(f"\nCreated: {url}\n")

    return 0


if __name__ == "__main__":
    raise SystemExit(main())
