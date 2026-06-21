# Evolve MVP-1 — Bench Run → Local Issue Draft (Implementation Plan)

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Build the `qdevbot/evolve/` Python module's first slice — ingest a qdevbot-bench seed directory, analyze it, triage impact, and write a local `issue_draft.md` (no GitHub) under an evolution run directory, plus a `qdevbot-evolve` CLI.

**Architecture:** Stages + thin orchestrator (Approach A from the MVP-0 spec). Pure stage functions (`ingest → rank → analyze → draft`) wired by an `EvolutionRun` orchestrator that checkpoints `run.json` after each stage. The analysis core is *absorbed* from the existing `.claude/skills/evolve-qdevbot-issue/analyze_run.py`; the skill is re-pointed at the module as a thin shim in the final task. No sandbox, no coding-agent, no `gh` posting in MVP-1.

**Tech Stack:** Python ≥3.10, stdlib only (dataclasses, argparse, json, pathlib, re, subprocess, datetime). pytest for tests. No new dependencies.

**Spec:** `docs/superpowers/specs/2026-06-21-self-evolving-module-design.md`
**Absorbed source:** `.claude/skills/evolve-qdevbot-issue/analyze_run.py` (read it before Tasks 4, 5, 8).
**Pattern reference:** `qdevbot/bench/` (flat-module + dataclass + argparse-subcommand conventions); tests live in repo-root `tests/` and import `from qdevbot.evolve.<mod> import ...`.

## Global Constraints

- Python ≥ 3.10; **stdlib only** — no new third-party dependencies (matches `qdevbot/pyproject.toml` `dependencies = []`).
- Tests run from the repo root with `pytest.ini`'s `pythonpath = .`; import as `from qdevbot.evolve.<module> import <name>`.
- **Always activate conda env before running Python:** `source ~/miniforge3/etc/profile.d/conda.sh && conda activate instrMCPdev`. Use `python`, not `python3`.
- Run evolve tests with: `python -m pytest tests/test_evolve_*.py -q`.
- Evolution run directories default to `~/.qdevbot/evolve/runs/<run_id>/`; **all tests must pass an explicit `tmp_path` runs-root** — never write to the real home dir.
- `run_id` format: `evo_YYYY-MM-DD_HHMMSS_<workflow>` (e.g. `evo_2026-06-21_103500_bench_to_issue`).
- Match the surrounding Python style: `from __future__ import annotations`, dataclasses with `to_dict`/`from_dict`, module docstrings.
- Never mutate `main` and do not run `gh`/`git push` anywhere in this MVP. Commit locally per task (the executor decides branching).
- Commit after each task with a `feat(evolve):` / `test(evolve):` / `refactor(evolve):` prefix.

## File Structure

New module (light nesting per the spec; `stages/` is a subpackage):

```
qdevbot/evolve/
├── __init__.py          # facade: run_bench_to_issue(), re-exports
├── schema.py            # EvolutionRun, StageRecord (+ JSON round-trip)
├── store.py             # EvolutionStore, make_run_id(), utcnow_iso()
├── safety.py            # redact_secrets()
├── patterns.py          # ToolCall, categorize, tool_distribution, milestones, detect_patterns, PATTERN_FIX_MAP
├── orchestrator.py      # EvolutionContext, run_workflow()
├── workflows.py         # bench_to_issue_workflow(seed_dir)
├── cli.py               # qdevbot-evolve (analyze | list | show)
├── README.md            # module docs
└── stages/
    ├── __init__.py
    ├── ingest.py        # RunBundle, ingest_bench_run(), find_latest_seed_dir()
    ├── rank.py          # RankOutput, rank_failures()
    ├── analyze.py       # AnalyzeOutput, analyze()
    └── draft.py         # DraftOutput, default_title(), render_issue_draft()
```

Tests (repo-root `tests/`): `test_evolve_schema.py`, `test_evolve_store.py`, `test_evolve_safety.py`, `test_evolve_patterns.py`, `test_evolve_ingest.py`, `test_evolve_rank.py`, `test_evolve_analyze.py`, `test_evolve_draft.py`, `test_evolve_orchestrator.py`, `test_evolve_cli.py`.

Modified: `qdevbot/pyproject.toml` (add console script), `.claude/skills/evolve-qdevbot-issue/analyze_run.py` (shim), `manual_test.md`, `TODO.md`.

### Dependency graph (for subagent dispatch ordering)

```
T1 schema ─┬─> T2 store ──────────────┐
           └─> T9 orchestrator        │
T3 safety ───────────> T8 draft       │
T4 patterns ─┬─> T5 ingest ─┬─> T7 analyze ─┐
             │              ├─> T6 rank      ├─> T8 draft ─> T9 orchestrator+workflows ─> T10 cli+facade ─> T11 docs ─> T12 skill shim
             └──────────────┘                │
```
T1, T3, T4 are independent and may run in parallel first. Each task below names the **subagent** and the **context files** a fresh worker must read.

---

### Task 1: `schema.py` — EvolutionRun + StageRecord

**Subagent:** general-purpose. **Context to read:** `qdevbot/bench/manifest.py` (dataclass `to_dict`/`from_dict` + `Manifest.read` round-trip idiom), spec §"Component: schema".

**Files:**
- Create: `qdevbot/evolve/__init__.py` (empty placeholder for now)
- Create: `qdevbot/evolve/schema.py`
- Test: `tests/test_evolve_schema.py`

**Interfaces:**
- Produces: `StageRecord(name, status, started_at, finished_at=None, output_path=None, error=None)`; `EvolutionRun(run_id, workflow, input_kind, input_ref, repo_commit=None, layer=None, sandbox_path=None, branch=None, agent=None, status="pending", stages=[], artifacts=[], score_delta=None, issue_url=None, pr_url=None, started_at="", finished_at=None, note=None)` with `.to_dict()`, `.to_json()`, `EvolutionRun.from_dict(d)`, `EvolutionRun.from_json(text)`.

- [ ] **Step 1: Create the package placeholder**

```bash
mkdir -p qdevbot/evolve/stages
printf '"""qdevBot self-evolving module."""\n' > qdevbot/evolve/__init__.py
```

- [ ] **Step 2: Write the failing test** — `tests/test_evolve_schema.py`

```python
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
```

- [ ] **Step 3: Run it; verify it fails**

Run: `source ~/miniforge3/etc/profile.d/conda.sh && conda activate instrMCPdev && python -m pytest tests/test_evolve_schema.py -q`
Expected: FAIL — `ModuleNotFoundError: No module named 'qdevbot.evolve.schema'`.

- [ ] **Step 4: Implement** — `qdevbot/evolve/schema.py`

```python
"""Run-level dataclasses for the evolver. `run.json` is an EvolutionRun."""
from __future__ import annotations

import json
from dataclasses import asdict, dataclass, field
from typing import Optional


@dataclass
class StageRecord:
    name: str
    status: str                          # "ok" | "skipped" | "error" | "running"
    started_at: str
    finished_at: Optional[str] = None
    output_path: Optional[str] = None    # run-relative path to the stage checkpoint
    error: Optional[str] = None


@dataclass
class EvolutionRun:
    run_id: str
    workflow: str                        # "bench_to_issue" | "issue_to_pr"
    input_kind: str                      # "bench_run" | "github_issue"
    input_ref: str
    repo_commit: Optional[str] = None
    layer: Optional[str] = None          # "memory" | "tools" | "architecture"
    sandbox_path: Optional[str] = None
    branch: Optional[str] = None
    agent: Optional[str] = None
    status: str = "pending"
    stages: list[StageRecord] = field(default_factory=list)
    artifacts: list[str] = field(default_factory=list)
    score_delta: Optional[float] = None
    issue_url: Optional[str] = None
    pr_url: Optional[str] = None
    started_at: str = ""
    finished_at: Optional[str] = None
    note: Optional[str] = None

    def to_dict(self) -> dict:
        return asdict(self)

    def to_json(self) -> str:
        return json.dumps(self.to_dict(), indent=2)

    @classmethod
    def from_dict(cls, d: dict) -> "EvolutionRun":
        d = dict(d)
        d["stages"] = [StageRecord(**s) for s in d.get("stages", [])]
        return cls(**d)

    @classmethod
    def from_json(cls, text: str) -> "EvolutionRun":
        return cls.from_dict(json.loads(text))
```

- [ ] **Step 5: Run it; verify it passes**

Run: `python -m pytest tests/test_evolve_schema.py -q`
Expected: PASS (2 passed).

- [ ] **Step 6: Commit**

```bash
git add qdevbot/evolve/__init__.py qdevbot/evolve/schema.py tests/test_evolve_schema.py
git commit -m "feat(evolve): EvolutionRun + StageRecord schema with JSON round-trip"
```

---

### Task 2: `store.py` — EvolutionStore

**Subagent:** general-purpose. **Context to read:** `qdevbot/evolve/schema.py` (Task 1), `qdevbot/bench/manifest.py` (write/read idiom), spec §"Component: store" and §"Run-dir layout".

**Files:**
- Create: `qdevbot/evolve/store.py`
- Test: `tests/test_evolve_store.py`

**Interfaces:**
- Consumes: `EvolutionRun` from `qdevbot.evolve.schema`.
- Produces: `utcnow_iso() -> str`; `make_run_id(workflow: str, now: datetime | None = None) -> str`; class `EvolutionStore(runs_root: Path = DEFAULT_RUNS_ROOT)` with `run_dir(run_id) -> Path`, `create_run(*, workflow, input_kind, input_ref, repo_commit=None, run_id=None) -> EvolutionRun`, `checkpoint(run) -> None`, `write_stage(run, name, data: dict) -> str`, `write_text(run, rel_path, text) -> str`, `append_event(run, obj: dict) -> None`, `load_run(run_id) -> EvolutionRun`, `list_runs() -> list[EvolutionRun]`.

- [ ] **Step 1: Write the failing test** — `tests/test_evolve_store.py`

```python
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

    runs = store.list_runs()
    assert [r.run_id for r in runs] == ["evo_t3"]
```

- [ ] **Step 2: Run it; verify it fails**

Run: `python -m pytest tests/test_evolve_store.py -q`
Expected: FAIL — `ModuleNotFoundError: No module named 'qdevbot.evolve.store'`.

- [ ] **Step 3: Implement** — `qdevbot/evolve/store.py`

```python
"""Filesystem persistence for evolution runs (run dir + checkpoints + events)."""
from __future__ import annotations

import json
from datetime import datetime, timezone
from pathlib import Path
from typing import Optional

from .schema import EvolutionRun

DEFAULT_RUNS_ROOT = Path.home() / ".qdevbot" / "evolve" / "runs"


def utcnow_iso() -> str:
    return datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def make_run_id(workflow: str, now: Optional[datetime] = None) -> str:
    now = now or datetime.now(timezone.utc)
    return f"evo_{now.strftime('%Y-%m-%d_%H%M%S')}_{workflow}"


class EvolutionStore:
    def __init__(self, runs_root: Path = DEFAULT_RUNS_ROOT):
        self.runs_root = Path(runs_root)

    def run_dir(self, run_id: str) -> Path:
        return self.runs_root / run_id

    def create_run(self, *, workflow: str, input_kind: str, input_ref: str,
                   repo_commit: Optional[str] = None,
                   run_id: Optional[str] = None) -> EvolutionRun:
        rid = run_id or make_run_id(workflow)
        run = EvolutionRun(
            run_id=rid, workflow=workflow, input_kind=input_kind,
            input_ref=input_ref, repo_commit=repo_commit,
            status="running", started_at=utcnow_iso(),
        )
        (self.run_dir(rid) / "stages").mkdir(parents=True, exist_ok=True)
        self.checkpoint(run)
        self.append_event(run, {"event": "run_created", "t": run.started_at})
        return run

    def checkpoint(self, run: EvolutionRun) -> None:
        d = self.run_dir(run.run_id)
        d.mkdir(parents=True, exist_ok=True)
        (d / "run.json").write_text(run.to_json())

    def write_stage(self, run: EvolutionRun, name: str, data: dict) -> str:
        d = self.run_dir(run.run_id) / "stages"
        d.mkdir(parents=True, exist_ok=True)
        (d / f"{name}.json").write_text(json.dumps(data, indent=2, default=str))
        return f"stages/{name}.json"

    def write_text(self, run: EvolutionRun, rel_path: str, text: str) -> str:
        p = self.run_dir(run.run_id) / rel_path
        p.parent.mkdir(parents=True, exist_ok=True)
        p.write_text(text)
        return rel_path

    def append_event(self, run: EvolutionRun, obj: dict) -> None:
        p = self.run_dir(run.run_id) / "events.jsonl"
        p.parent.mkdir(parents=True, exist_ok=True)
        with p.open("a") as f:
            f.write(json.dumps(obj, default=str) + "\n")

    def load_run(self, run_id: str) -> EvolutionRun:
        return EvolutionRun.from_json((self.run_dir(run_id) / "run.json").read_text())

    def list_runs(self) -> list[EvolutionRun]:
        if not self.runs_root.exists():
            return []
        out: list[EvolutionRun] = []
        for d in sorted(self.runs_root.iterdir(), reverse=True):
            rj = d / "run.json"
            if rj.exists():
                try:
                    out.append(EvolutionRun.from_json(rj.read_text()))
                except Exception:
                    continue
        return out
```

- [ ] **Step 4: Run it; verify it passes**

Run: `python -m pytest tests/test_evolve_store.py -q`
Expected: PASS (4 passed).

- [ ] **Step 5: Commit**

```bash
git add qdevbot/evolve/store.py tests/test_evolve_store.py
git commit -m "feat(evolve): EvolutionStore run-dir persistence + checkpoints"
```

---

### Task 3: `safety.py` — secret redaction

**Subagent:** general-purpose. **Context to read:** spec §"Component: safety policy" (only the redaction bullet applies to MVP-1).

**Files:**
- Create: `qdevbot/evolve/safety.py`
- Test: `tests/test_evolve_safety.py`

**Interfaces:**
- Produces: `redact_secrets(text: str, extra_values: Optional[list[str]] = None) -> str` — replaces known token shapes and any non-empty `extra_values` with `[REDACTED]`.

- [ ] **Step 1: Write the failing test** — `tests/test_evolve_safety.py`

```python
from qdevbot.evolve.safety import redact_secrets


def test_redacts_known_token_shapes():
    text = ("key=sk-ant-api03-AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA "
            "gh=ghp_ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789 "
            "goog=AIzaSyAbCdEfGhIjKlMnOpQrStUvWxYz0123456")
    out = redact_secrets(text)
    assert "sk-ant-api03" not in out
    assert "ghp_ABCDEF" not in out
    assert "AIzaSy" not in out
    assert "[REDACTED]" in out


def test_redacts_extra_env_values():
    out = redact_secrets("token is hunter2-supersecret here",
                         extra_values=["hunter2-supersecret"])
    assert "hunter2-supersecret" not in out
    assert "[REDACTED]" in out


def test_leaves_ordinary_text_untouched():
    text = "task QDB_11I1RKMGG ran 5 MeasureIt sweeps in 599s"
    assert redact_secrets(text) == text


def test_ignores_empty_extra_values():
    # empty / whitespace extra values must not blank the whole string
    assert redact_secrets("hello world", extra_values=["", "  "]) == "hello world"
```

- [ ] **Step 2: Run it; verify it fails**

Run: `python -m pytest tests/test_evolve_safety.py -q`
Expected: FAIL — `ModuleNotFoundError: No module named 'qdevbot.evolve.safety'`.

- [ ] **Step 3: Implement** — `qdevbot/evolve/safety.py`

```python
"""Secret redaction applied before any evolver write or post."""
from __future__ import annotations

import re
from typing import Optional

_REDACTED = "[REDACTED]"

# Conservative token-shape patterns. Each must be specific enough not to match
# ordinary prose. Order does not matter; all are applied.
_TOKEN_PATTERNS = [
    re.compile(r"sk-ant-[A-Za-z0-9_-]{20,}"),        # Anthropic
    re.compile(r"sk-[A-Za-z0-9]{20,}"),              # OpenAI-style
    re.compile(r"ghp_[A-Za-z0-9]{20,}"),             # GitHub PAT
    re.compile(r"gho_[A-Za-z0-9]{20,}"),             # GitHub OAuth
    re.compile(r"AIza[A-Za-z0-9_-]{20,}"),           # Google API key
    re.compile(r"Bearer\s+[A-Za-z0-9._-]{20,}"),     # Bearer tokens
]


def redact_secrets(text: str, extra_values: Optional[list[str]] = None) -> str:
    """Replace known secret token shapes and any explicit `extra_values`."""
    out = text
    for value in (extra_values or []):
        v = value.strip()
        if v:
            out = out.replace(v, _REDACTED)
    for pat in _TOKEN_PATTERNS:
        out = pat.sub(_REDACTED, out)
    return out
```

- [ ] **Step 4: Run it; verify it passes**

Run: `python -m pytest tests/test_evolve_safety.py -q`
Expected: PASS (4 passed).

- [ ] **Step 5: Commit**

```bash
git add qdevbot/evolve/safety.py tests/test_evolve_safety.py
git commit -m "feat(evolve): redact_secrets() for safe drafts"
```

---

### Task 4: `patterns.py` — absorbed analysis core

**Subagent:** general-purpose. **Context to read:** `.claude/skills/evolve-qdevbot-issue/analyze_run.py` lines **32–69** (`ToolCall`), **231–301** (`categorize`, `tool_distribution`, `milestones`), **304–398** (`detect_patterns`), and `.claude/skills/evolve-qdevbot-issue/SKILL.md` (pattern→fix table). This task ports those functions, changing `milestones`/`detect_patterns` to take `(calls, agent_start_t)` instead of a `run` dict.

**Files:**
- Create: `qdevbot/evolve/patterns.py`
- Test: `tests/test_evolve_patterns.py`

**Interfaces:**
- Produces: `ToolCall(call_id, name, args_str, result_str, is_error, duration_ms, t_start=None, t_end=None)` with `.inner_op() -> str`; `categorize(call: ToolCall) -> str`; `tool_distribution(calls: list[ToolCall]) -> list[dict]`; `milestones(calls: list[ToolCall], agent_start_t: float) -> dict`; `detect_patterns(calls: list[ToolCall], agent_start_t: float) -> list[dict]`; `PATTERN_FIX_MAP: dict[str, str]`.

- [ ] **Step 1: Write the failing test** — `tests/test_evolve_patterns.py`

```python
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
```

- [ ] **Step 2: Run it; verify it fails**

Run: `python -m pytest tests/test_evolve_patterns.py -q`
Expected: FAIL — `ModuleNotFoundError: No module named 'qdevbot.evolve.patterns'`.

- [ ] **Step 3: Implement** — `qdevbot/evolve/patterns.py`

Port `ToolCall`, `categorize`, `tool_distribution` **verbatim** from `analyze_run.py`. Rewrite `milestones` and `detect_patterns` to take `(calls, agent_start_t)`. Add `PATTERN_FIX_MAP`.

```python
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
                        f"never called `instrmcp({{resources: true}})` or `mcp_get_resource`.",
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
                            "field, and the agent never called `{resources: true}`.",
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
                        f"t+{(safety_calls[-1].t_start or t0) - t0:.0f}s but never wrote a "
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
```

- [ ] **Step 4: Run it; verify it passes**

Run: `python -m pytest tests/test_evolve_patterns.py -q`
Expected: PASS (7 passed).

- [ ] **Step 5: Commit**

```bash
git add qdevbot/evolve/patterns.py tests/test_evolve_patterns.py
git commit -m "feat(evolve): absorb tool-call analysis + pattern detectors"
```

---

### Task 5: `stages/ingest.py` — RunBundle + ingest_bench_run + locator

**Subagent:** general-purpose. **Context to read:** `.claude/skills/evolve-qdevbot-issue/analyze_run.py` lines **72–225** (`load_run`, `_find_json_end`, `_regex_extract_tool_calls`) and **554–576** (`find_latest_seed_dir`); `qdevbot/bench/manifest.py` (run-dir/manifest shape); spec §"Run-dir layout". This task ports `load_run` into `ingest_bench_run`, returning a `RunBundle` dataclass instead of a dict.

**Files:**
- Create: `qdevbot/evolve/stages/__init__.py` (empty)
- Create: `qdevbot/evolve/stages/ingest.py`
- Test: `tests/test_evolve_ingest.py`

**Interfaces:**
- Consumes: `ToolCall` from `qdevbot.evolve.patterns`.
- Produces: `RunBundle` dataclass with fields `seed_dir, run_dir, run_id, task_id, seed, status, reward, duration_seconds, exit_code, db_count, png_count, model, qdevbot_commit, agent_start_t, agent_end_t, calls: list[ToolCall]` plus `.to_legacy_run_dict() -> dict` (the old analyze_run `run` dict minus `calls`); `ingest_bench_run(seed_dir: Path) -> RunBundle`; `find_latest_seed_dir(runs_root: Path) -> Path`.

- [ ] **Step 1: Write the failing test** — `tests/test_evolve_ingest.py`

```python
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
```

- [ ] **Step 2: Run it; verify it fails**

Run: `python -m pytest tests/test_evolve_ingest.py -q`
Expected: FAIL — `ModuleNotFoundError: No module named 'qdevbot.evolve.stages.ingest'`.

- [ ] **Step 3: Implement** — create empty `qdevbot/evolve/stages/__init__.py`, then `qdevbot/evolve/stages/ingest.py`

```bash
printf '' > qdevbot/evolve/stages/__init__.py
```

```python
"""Ingest stage: normalize a qdevbot-bench seed dir into a RunBundle."""
from __future__ import annotations

import json
import re
from dataclasses import dataclass, field
from pathlib import Path
from typing import Optional

from ..patterns import ToolCall


@dataclass
class RunBundle:
    seed_dir: str
    run_dir: str
    run_id: Optional[str]
    task_id: str
    seed: int
    status: Optional[str]
    reward: Optional[int]
    duration_seconds: Optional[float]
    exit_code: Optional[int]
    db_count: Optional[int]
    png_count: Optional[int]
    model: Optional[str]
    qdevbot_commit: Optional[str]
    agent_start_t: Optional[float]
    agent_end_t: Optional[float]
    calls: list[ToolCall] = field(default_factory=list)

    def to_legacy_run_dict(self) -> dict:
        """The dict shape analyze_run.py's --format json used (minus `calls`)."""
        return {
            "seed_dir": self.seed_dir, "run_dir": self.run_dir, "run_id": self.run_id,
            "task_id": self.task_id, "seed": self.seed, "status": self.status,
            "reward": self.reward, "duration_seconds": self.duration_seconds,
            "exit_code": self.exit_code, "db_count": self.db_count,
            "png_count": self.png_count, "model": self.model,
            "qdevbot_commit": self.qdevbot_commit,
            "agent_start_t": self.agent_start_t, "agent_end_t": self.agent_end_t,
        }


def _find_json_end(text: str) -> int:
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
    out = []
    pattern = re.compile(
        r'\{\s*"id":\s*"([^"]+)",\s*"name":\s*"([^"]+)",\s*"args":\s*"((?:[^"\\]|\\.)*)",'
        r'\s*"result":\s*"((?:[^"\\]|\\.)*)",\s*"isError":\s*(true|false),'
        r'\s*"duration_ms":\s*(\d+)\s*\}',
        re.DOTALL,
    )
    for m in pattern.finditer(log_text):
        out.append({
            "id": m.group(1), "name": m.group(2),
            "args": m.group(3).encode().decode("unicode_escape"),
            "result": m.group(4).encode().decode("unicode_escape"),
            "isError": m.group(5) == "true", "duration_ms": int(m.group(6)),
        })
    return out


def ingest_bench_run(seed_dir: Path) -> RunBundle:
    seed_dir = Path(seed_dir)
    artifacts = seed_dir / "artifacts"
    trace_path = seed_dir / "trace.jsonl"
    log_path = artifacts / "agent.log"
    if not trace_path.exists():
        raise FileNotFoundError(f"trace.jsonl missing at {trace_path}")
    if not log_path.exists():
        raise FileNotFoundError(f"artifacts/agent.log missing at {log_path}")

    run_dir = seed_dir.parent.parent.parent
    manifest_path = run_dir / "manifest.json"
    manifest = json.loads(manifest_path.read_text()) if manifest_path.exists() else {}
    task_id = seed_dir.parent.name
    seed = int(seed_dir.name.removeprefix("seed-")) if seed_dir.name.startswith("seed-") else 0
    row = next((r for r in manifest.get("tasks", [])
                if r.get("task_id") == task_id and r.get("seed") == seed), {})

    events = []
    for line in trace_path.read_text().splitlines():
        line = line.strip()
        if not line:
            continue
        try:
            events.append(json.loads(line))
        except json.JSONDecodeError:
            continue

    call_times: dict[str, dict[str, float]] = {}
    for e in events:
        cid = e.get("call_id")
        if not cid:
            continue
        if e.get("type") == "tool_start":
            call_times.setdefault(cid, {})["t_start"] = e["t"]
        elif e.get("type") == "tool_end":
            call_times.setdefault(cid, {})["t_end"] = e["t"]

    log_text = log_path.read_text()
    json_start = log_text.find('{\n  "status":')
    if json_start < 0:
        json_start = log_text.find("{\n    \"status\":")
    if json_start < 0:
        m = re.search(r'\{\s*"status"', log_text)
        json_start = m.start() if m else -1
    tool_calls_raw: list[dict] = []
    if json_start >= 0:
        snippet = log_text[json_start:]
        end_idx = _find_json_end(snippet)
        if end_idx > 0:
            try:
                payload = json.loads(snippet[:end_idx])
                tool_calls_raw = payload.get("tool_calls", []) or []
            except json.JSONDecodeError:
                tool_calls_raw = []
    if not tool_calls_raw:
        tool_calls_raw = _regex_extract_tool_calls(log_text)

    agent_start_t = next((e["t"] for e in events if e.get("type") == "agent_start"), None)
    agent_end_t = next((e["t"] for e in events if e.get("type") == "agent_end"), None)
    calls: list[ToolCall] = []
    for tc in tool_calls_raw:
        cid = tc.get("id", "")
        ct = call_times.get(cid, {})
        calls.append(ToolCall(
            call_id=cid, name=tc.get("name", ""),
            args_str=tc.get("args", ""), result_str=tc.get("result", ""),
            is_error=bool(tc.get("isError", False)),
            duration_ms=int(tc.get("duration_ms", 0)),
            t_start=ct.get("t_start"), t_end=ct.get("t_end"),
        ))

    return RunBundle(
        seed_dir=str(seed_dir), run_dir=str(run_dir), run_id=manifest.get("run_id"),
        task_id=task_id, seed=seed, status=row.get("status"), reward=row.get("reward"),
        duration_seconds=row.get("duration_seconds"), exit_code=row.get("exit_code"),
        db_count=row.get("db_count"), png_count=row.get("png_count"),
        model=manifest.get("model"), qdevbot_commit=manifest.get("qdevbot_commit"),
        agent_start_t=agent_start_t, agent_end_t=agent_end_t, calls=calls,
    )


def find_latest_seed_dir(runs_root: Path) -> Path:
    runs_root = Path(runs_root)
    if not runs_root.exists():
        raise FileNotFoundError(f"runs root not found: {runs_root}")
    runs = sorted([d for d in runs_root.iterdir() if d.is_dir()], reverse=True)
    for run in runs:
        tasks_dir = run / "tasks"
        if not tasks_dir.exists():
            continue
        for task in sorted(tasks_dir.iterdir()):
            for seed in sorted(task.iterdir()):
                if (seed / "artifacts" / "agent.log").exists():
                    return seed
    raise FileNotFoundError(f"no run under {runs_root} has artifacts/agent.log")
```

- [ ] **Step 4: Run it; verify it passes**

Run: `python -m pytest tests/test_evolve_ingest.py -q`
Expected: PASS (4 passed).

- [ ] **Step 5: Commit**

```bash
git add qdevbot/evolve/stages/__init__.py qdevbot/evolve/stages/ingest.py tests/test_evolve_ingest.py
git commit -m "feat(evolve): ingest stage normalizes bench run dir to RunBundle"
```

---

### Task 6: `stages/rank.py` — coarse impact triage

**Subagent:** general-purpose. **Context to read:** `qdevbot/evolve/stages/ingest.py` (`RunBundle` fields), spec §"Component: workflows" (rank = "order failures by impact" — runs **before** analyze, so it uses only bundle-level signals, not detected patterns).

**Files:**
- Create: `qdevbot/evolve/stages/rank.py`
- Test: `tests/test_evolve_rank.py`

**Interfaces:**
- Consumes: `RunBundle` from `qdevbot.evolve.stages.ingest`.
- Produces: `RankOutput(classifications: list[dict], primary_bucket: str)` (dataclass); `rank_failures(bundle: RunBundle) -> RankOutput`. Buckets: `harness_defect | qdevbot_defect | flaky_env | task_data_issue | unknown`. Each classification: `{bucket, reason, confidence}` where confidence ∈ `{high, medium, low}`.

- [ ] **Step 1: Write the failing test** — `tests/test_evolve_rank.py`

```python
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
```

- [ ] **Step 2: Run it; verify it fails**

Run: `python -m pytest tests/test_evolve_rank.py -q`
Expected: FAIL — `ModuleNotFoundError: No module named 'qdevbot.evolve.stages.rank'`.

- [ ] **Step 3: Implement** — `qdevbot/evolve/stages/rank.py`

```python
"""Rank stage: coarse impact triage from bundle-level signals only
(runs before deep pattern analysis)."""
from __future__ import annotations

from dataclasses import dataclass

from .ingest import RunBundle


@dataclass
class RankOutput:
    classifications: list[dict]   # [{bucket, reason, confidence}]
    primary_bucket: str


def rank_failures(bundle: RunBundle) -> RankOutput:
    status = bundle.status
    db = bundle.db_count or 0
    png = bundle.png_count or 0

    if status == "error":
        c = {"bucket": "flaky_env",
             "reason": f"run ended with status 'error' (exit {bundle.exit_code}); "
                       "no agent verdict — likely environment/sidecar failure",
             "confidence": "low"}
    elif status == "timeout":
        c = {"bucket": "qdevbot_defect",
             "reason": "run hit the wall-clock timeout — the agent was too slow to finish",
             "confidence": "medium"}
    elif status == "smoke_fail" and db == 0 and png == 0:
        c = {"bucket": "qdevbot_defect",
             "reason": "smoke_fail with zero .db and .png artifacts — the agent produced "
                       "no measurement output",
             "confidence": "medium"}
    elif status == "smoke_fail" and db > 0 and png == 0:
        c = {"bucket": "task_data_issue",
             "reason": f"smoke_fail with {db} .db but 0 .png — data was written but "
                       "plotting/expected artifact missing",
             "confidence": "low"}
    elif status == "smoke_fail":
        c = {"bucket": "qdevbot_defect",
             "reason": "smoke_fail despite producing artifacts — verdict criteria unmet",
             "confidence": "low"}
    else:  # smoke_pass or unknown
        c = {"bucket": "unknown",
             "reason": f"status '{status}' — no failure-level triage signal; "
                       "deeper analysis may still surface inefficiency",
             "confidence": "low"}

    return RankOutput(classifications=[c], primary_bucket=c["bucket"])
```

- [ ] **Step 4: Run it; verify it passes**

Run: `python -m pytest tests/test_evolve_rank.py -q`
Expected: PASS (5 passed).

- [ ] **Step 5: Commit**

```bash
git add qdevbot/evolve/stages/rank.py tests/test_evolve_rank.py
git commit -m "feat(evolve): rank stage coarse impact triage"
```

---

### Task 7: `stages/analyze.py` — deep analysis

**Subagent:** general-purpose. **Context to read:** `qdevbot/evolve/patterns.py` (Task 4), `qdevbot/evolve/stages/ingest.py` (`RunBundle`).

**Files:**
- Create: `qdevbot/evolve/stages/analyze.py`
- Test: `tests/test_evolve_analyze.py`

**Interfaces:**
- Consumes: `RunBundle` from `qdevbot.evolve.stages.ingest`; `tool_distribution`, `milestones`, `detect_patterns` from `qdevbot.evolve.patterns`.
- Produces: `AnalyzeOutput(tool_distribution: list[dict], milestones: dict, patterns: list[dict])` (dataclass); `analyze(bundle: RunBundle) -> AnalyzeOutput`.

- [ ] **Step 1: Write the failing test** — `tests/test_evolve_analyze.py`

```python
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
```

- [ ] **Step 2: Run it; verify it fails**

Run: `python -m pytest tests/test_evolve_analyze.py -q`
Expected: FAIL — `ModuleNotFoundError: No module named 'qdevbot.evolve.stages.analyze'`.

- [ ] **Step 3: Implement** — `qdevbot/evolve/stages/analyze.py`

```python
"""Analyze stage: tool distribution, milestones, and detected patterns."""
from __future__ import annotations

from dataclasses import dataclass

from ..patterns import detect_patterns, milestones, tool_distribution
from .ingest import RunBundle


@dataclass
class AnalyzeOutput:
    tool_distribution: list[dict]
    milestones: dict
    patterns: list[dict]


def analyze(bundle: RunBundle) -> AnalyzeOutput:
    t0 = bundle.agent_start_t or 0.0
    return AnalyzeOutput(
        tool_distribution=tool_distribution(bundle.calls),
        milestones=milestones(bundle.calls, t0),
        patterns=detect_patterns(bundle.calls, t0),
    )
```

- [ ] **Step 4: Run it; verify it passes**

Run: `python -m pytest tests/test_evolve_analyze.py -q`
Expected: PASS (2 passed).

- [ ] **Step 5: Commit**

```bash
git add qdevbot/evolve/stages/analyze.py tests/test_evolve_analyze.py
git commit -m "feat(evolve): analyze stage (distribution + milestones + patterns)"
```

---

### Task 8: `stages/draft.py` — issue draft renderer

**Subagent:** general-purpose. **Context to read:** `.claude/skills/evolve-qdevbot-issue/analyze_run.py` lines **404–513** (`render_markdown`, `default_title`) — port the Observation/Analyze/Recommendation body, **adding** the rank "Suspected impact" line and pattern→fix candidates. Also `qdevbot/evolve/stages/rank.py`, `analyze.py`, `qdevbot/evolve/patterns.py` (`PATTERN_FIX_MAP`), `qdevbot/evolve/safety.py`.

**Files:**
- Create: `qdevbot/evolve/stages/draft.py`
- Test: `tests/test_evolve_draft.py`

**Interfaces:**
- Consumes: `RunBundle` (ingest), `AnalyzeOutput` (analyze), `RankOutput` (rank), `PATTERN_FIX_MAP` (patterns), `redact_secrets` (safety).
- Produces: `DraftOutput(title: str, body: str)` (dataclass); `default_title(bundle: RunBundle) -> str`; `render_issue_draft(bundle, analyze_out, rank_out) -> DraftOutput`.

- [ ] **Step 1: Write the failing test** — `tests/test_evolve_draft.py`

```python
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
```

- [ ] **Step 2: Run it; verify it fails**

Run: `python -m pytest tests/test_evolve_draft.py -q`
Expected: FAIL — `ModuleNotFoundError: No module named 'qdevbot.evolve.stages.draft'`.

- [ ] **Step 3: Implement** — `qdevbot/evolve/stages/draft.py`

```python
"""Draft stage: render the Observation/Analyze/Recommendation issue body."""
from __future__ import annotations

from dataclasses import dataclass

from ..patterns import PATTERN_FIX_MAP
from ..safety import redact_secrets
from .analyze import AnalyzeOutput
from .ingest import RunBundle
from .rank import RankOutput

_MILESTONE_LABELS = {
    "first_status": "First `status` call",
    "first_search": "First `search` call",
    "first_describe": "First `describe` call",
    "first_resources": "First `resources`/`mcp_get_resource` call",
    "first_measureit_action": "First `measureit_*` action",
    "first_notebook_execute": "First `notebook_execute_active_cell`",
    "first_inspect_getsource": "First `inspect.getsource` cell",
    "first_real_sweep_attempt": "First `Sweep1D(`/`Sweep2D(` instantiation",
}


@dataclass
class DraftOutput:
    title: str
    body: str


def default_title(bundle: RunBundle) -> str:
    return (f"{bundle.task_id or '?'} ({bundle.status or '?'}, "
            f"{bundle.run_id or '?'}) — bench failure analysis")


def render_issue_draft(bundle: RunBundle, analyze_out: AnalyzeOutput,
                       rank_out: RankOutput) -> DraftOutput:
    dist = analyze_out.tool_distribution
    ms = analyze_out.milestones
    patterns = analyze_out.patterns
    lines: list[str] = []

    commit = (bundle.qdevbot_commit or "?")[:7]
    lines.append(f"> Auto-generated by the evolver from run `{bundle.run_id or '?'}` "
                 f"(commit `{commit}`).")
    lines.append("")
    lines.append("## Observation from benchmark")
    lines.append("")
    dur = bundle.duration_seconds
    head = (f"`{bundle.task_id}` (seed {bundle.seed}): **{bundle.status}**, "
            f"reward={bundle.reward}, {bundle.db_count} .db / {bundle.png_count} .png")
    lines.append(head + (f" in {dur:.0f}s." if dur is not None else "."))
    lines.append("")

    total = sum(d["count"] for d in dist) or 1
    lines.append(f"**Tool call distribution** (total: {total} calls):")
    lines.append("")
    lines.append("| Category | Count | % | Total ms | Mean ms |")
    lines.append("|---|---:|---:|---:|---:|")
    for d in dist:
        pct = round(d["count"] / total * 100, 1)
        lines.append(f"| {d['category']} | {d['count']} | {pct}% | "
                     f"{d['total_ms']} | {d['mean_ms']} |")
    lines.append("")

    lines.append("**Time-to-first-action (seconds since `agent_start`):**")
    lines.append("")
    lines.append("| Milestone | t (s) |")
    lines.append("|---|---:|")
    for k, label in _MILESTONE_LABELS.items():
        v = ms.get(k)
        lines.append(f"| {label} | {v if v is not None else '_never_'} |")
    lines.append("")
    lines.append(f"Run artifacts: `{bundle.seed_dir}/`")
    lines.append("")

    lines.append("## Analyze")
    lines.append("")
    primary = rank_out.primary_bucket
    reason = rank_out.classifications[0]["reason"] if rank_out.classifications else ""
    conf = rank_out.classifications[0]["confidence"] if rank_out.classifications else "low"
    lines.append(f"**Suspected impact:** `{primary}` ({conf}) — {reason}")
    lines.append("")
    if patterns:
        lines.append("Detected failure patterns:")
        lines.append("")
        for p in patterns:
            lines.append(f"- **{p['label']}** ({p['confidence']} confidence): {p['evidence']}")
        lines.append("")
    else:
        lines.append("No structured failure pattern detected by this analyzer. The run may "
                     "have succeeded, or the failure mode is novel. Inspect artifacts manually.")
        lines.append("")

    lines.append("## Recommendation")
    lines.append("")
    fired_labels = [p["label"] for p in patterns]
    fix_candidates = [(lbl, PATTERN_FIX_MAP[lbl]) for lbl in fired_labels
                      if lbl in PATTERN_FIX_MAP]
    if fix_candidates:
        lines.append("Candidate fix locations (from pattern→fix map — confirm before acting):")
        lines.append("")
        for lbl, loc in fix_candidates:
            lines.append(f"- `{lbl}` → {loc}")
        lines.append("")
    else:
        lines.append("_No pattern-mapped fix. Fill from manual analysis; see "
                     "`.claude/skills/evolve-qdevbot-issue/SKILL.md` for the "
                     "pattern→fix mapping table._")
        lines.append("")

    lines.append("<!-- evolve: detected_patterns=" + ",".join(fired_labels) + " -->")

    body = redact_secrets("\n".join(lines) + "\n")
    return DraftOutput(title=default_title(bundle), body=body)
```

- [ ] **Step 4: Run it; verify it passes**

Run: `python -m pytest tests/test_evolve_draft.py -q`
Expected: PASS (3 passed).

- [ ] **Step 5: Commit**

```bash
git add qdevbot/evolve/stages/draft.py tests/test_evolve_draft.py
git commit -m "feat(evolve): draft stage renders issue body with impact + fix candidates"
```

---

### Task 9: `orchestrator.py` + `workflows.py` — run the pipeline with checkpoints

**Subagent:** general-purpose. **Context to read:** `qdevbot/evolve/schema.py`, `store.py`, all four `stages/*.py`, spec §"Component: orchestrator" and §"Workflow B".

**Files:**
- Create: `qdevbot/evolve/orchestrator.py`
- Create: `qdevbot/evolve/workflows.py`
- Test: `tests/test_evolve_orchestrator.py`

**Interfaces:**
- Consumes: `EvolutionRun`, `StageRecord` (schema); `EvolutionStore`, `utcnow_iso` (store); the four stage functions.
- Produces: `EvolutionContext(run, store, config={}, scratch={})` (dataclass); `Stage = Callable[[EvolutionContext, Optional[dict]], dict]`; `run_workflow(ctx, stages: list[tuple[str, Stage]]) -> EvolutionRun`; `bench_to_issue_workflow(seed_dir: Path) -> list[tuple[str, Stage]]`.
- On success the `draft` stage sets `ctx.run.status = "issue_drafted"` and appends `"issue_draft.md"` to `ctx.run.artifacts`. On any stage exception, `run_workflow` records `StageRecord(status="error")`, sets `run.status="error"`, and returns (resumable).

- [ ] **Step 1: Write the failing test** — `tests/test_evolve_orchestrator.py`

```python
import json
from pathlib import Path

from qdevbot.evolve.store import EvolutionStore
from qdevbot.evolve.orchestrator import EvolutionContext, run_workflow, bench_to_issue_workflow


def _make_run(tmp_path: Path):
    seed_dir = tmp_path / "bench" / "run_x" / "tasks" / "QDB_1" / "seed-0"
    (seed_dir / "artifacts").mkdir(parents=True)
    trace = [
        {"t": 0.0, "type": "agent_start"},
        {"t": 1.0, "type": "tool_start", "name": "safety_check", "call_id": "c1"},
        {"t": 2.0, "type": "tool_end", "call_id": "c1", "ok": True, "latency_ms": 1000},
        {"t": 3.0, "type": "agent_end", "status": "completed"},
    ]
    (seed_dir / "trace.jsonl").write_text("\n".join(json.dumps(e) for e in trace) + "\n")
    log = {"status": "ok", "tool_calls": [
        {"id": "c1", "name": "safety_check", "args": "{}", "result": "ok",
         "isError": False, "duration_ms": 1000}]}
    (seed_dir / "artifacts" / "agent.log").write_text(json.dumps(log, indent=2))
    (tmp_path / "bench" / "run_x" / "manifest.json").write_text(json.dumps({
        "run_id": "run_x", "model": "m", "qdevbot_commit": "abc",
        "tasks": [{"task_id": "QDB_1", "seed": 0, "status": "smoke_fail", "reward": 0,
                   "duration_seconds": 100.0, "exit_code": 0, "db_count": 0, "png_count": 0}]}))
    return seed_dir


def test_bench_to_issue_end_to_end(tmp_path: Path):
    seed_dir = _make_run(tmp_path)
    store = EvolutionStore(runs_root=tmp_path / "evolve")
    run = store.create_run(workflow="bench_to_issue", input_kind="bench_run",
                           input_ref=str(seed_dir), run_id="evo_e2e")
    ctx = EvolutionContext(run=run, store=store)
    result = run_workflow(ctx, bench_to_issue_workflow(seed_dir))

    assert result.status == "issue_drafted"
    assert [s.name for s in result.stages] == ["ingest", "rank", "analyze", "draft"]
    assert all(s.status == "ok" for s in result.stages)
    draft = store.run_dir("evo_e2e") / "issue_draft.md"
    assert draft.exists()
    body = draft.read_text()
    assert "## Observation from benchmark" in body
    # closest_miss_no_action fires (safety_check, no sweep)
    assert "closest_miss_no_action" in body
    # every stage checkpoint written
    for name in ["ingest", "rank", "analyze", "draft"]:
        assert (store.run_dir("evo_e2e") / "stages" / f"{name}.json").exists()
    # reloaded run reflects terminal status
    assert store.load_run("evo_e2e").status == "issue_drafted"


def test_stage_error_is_recorded_and_resumable(tmp_path: Path):
    store = EvolutionStore(runs_root=tmp_path / "evolve")
    run = store.create_run(workflow="bench_to_issue", input_kind="bench_run",
                           input_ref="/missing/seed-0", run_id="evo_err")
    ctx = EvolutionContext(run=run, store=store)
    # ingest will FileNotFoundError on a non-existent seed dir
    result = run_workflow(ctx, bench_to_issue_workflow(Path("/missing/seed-0")))
    assert result.status == "error"
    assert result.stages[0].name == "ingest"
    assert result.stages[0].status == "error"
    assert "trace.jsonl missing" in (result.stages[0].error or "")
    assert store.load_run("evo_err").status == "error"
```

- [ ] **Step 2: Run it; verify it fails**

Run: `python -m pytest tests/test_evolve_orchestrator.py -q`
Expected: FAIL — `ModuleNotFoundError: No module named 'qdevbot.evolve.orchestrator'`.

- [ ] **Step 3: Implement** — `qdevbot/evolve/orchestrator.py`

```python
"""Thin orchestrator: run an ordered stage list, checkpointing after each."""
from __future__ import annotations

from dataclasses import dataclass, field
from typing import Callable, Optional

from .schema import EvolutionRun, StageRecord
from .store import EvolutionStore, utcnow_iso
from .workflows import bench_to_issue_workflow  # noqa: F401  (re-exported for callers)


@dataclass
class EvolutionContext:
    run: EvolutionRun
    store: EvolutionStore
    config: dict = field(default_factory=dict)
    scratch: dict = field(default_factory=dict)   # in-process stage hand-off


Stage = Callable[["EvolutionContext", Optional[dict]], dict]


def run_workflow(ctx: EvolutionContext, stages: list[tuple[str, Stage]]) -> EvolutionRun:
    prev: Optional[dict] = None
    for name, fn in stages:
        rec = StageRecord(name=name, status="running", started_at=utcnow_iso())
        try:
            data = fn(ctx, prev)
            rec.output_path = ctx.store.write_stage(ctx.run, name, data)
            rec.status = "ok"
            rec.finished_at = utcnow_iso()
            ctx.run.stages.append(rec)
            ctx.store.append_event(ctx.run, {"event": "stage_ok", "stage": name, "t": rec.finished_at})
            ctx.store.checkpoint(ctx.run)
            prev = data
        except Exception as e:  # record + stop; the run is resumable from here
            rec.status = "error"
            rec.error = str(e)
            rec.finished_at = utcnow_iso()
            ctx.run.stages.append(rec)
            ctx.run.status = "error"
            ctx.store.append_event(ctx.run, {"event": "stage_error", "stage": name,
                                             "error": str(e), "t": rec.finished_at})
            ctx.store.checkpoint(ctx.run)
            return ctx.run
    ctx.run.finished_at = utcnow_iso()
    ctx.store.checkpoint(ctx.run)
    return ctx.run
```

- [ ] **Step 4: Implement** — `qdevbot/evolve/workflows.py`

```python
"""Workflow definitions: ordered (name, stage_fn) lists for the orchestrator.

Stage fns share live objects through `ctx.scratch` (single-process MVP-1).
Durable cross-process resume — re-hydrating a RunBundle from checkpoints — is
deferred past MVP-1; a restarted run re-executes from `ingest`.
"""
from __future__ import annotations

from dataclasses import asdict
from pathlib import Path
from typing import TYPE_CHECKING, Optional

from .stages.analyze import analyze
from .stages.draft import render_issue_draft
from .stages.ingest import ingest_bench_run
from .stages.rank import rank_failures

if TYPE_CHECKING:
    from .orchestrator import EvolutionContext


def bench_to_issue_workflow(seed_dir: Path):
    seed_dir = Path(seed_dir)

    def _ingest(ctx: "EvolutionContext", prev: Optional[dict]) -> dict:
        bundle = ingest_bench_run(seed_dir)
        ctx.scratch["bundle"] = bundle
        return bundle.to_legacy_run_dict()

    def _rank(ctx: "EvolutionContext", prev: Optional[dict]) -> dict:
        out = rank_failures(ctx.scratch["bundle"])
        ctx.scratch["rank"] = out
        return asdict(out)

    def _analyze(ctx: "EvolutionContext", prev: Optional[dict]) -> dict:
        out = analyze(ctx.scratch["bundle"])
        ctx.scratch["analyze"] = out
        return asdict(out)

    def _draft(ctx: "EvolutionContext", prev: Optional[dict]) -> dict:
        d = render_issue_draft(ctx.scratch["bundle"], ctx.scratch["analyze"],
                               ctx.scratch["rank"])
        ctx.store.write_text(ctx.run, "issue_draft.md", d.body)
        if "issue_draft.md" not in ctx.run.artifacts:
            ctx.run.artifacts.append("issue_draft.md")
        ctx.run.status = "issue_drafted"
        return asdict(d)

    return [("ingest", _ingest), ("rank", _rank), ("analyze", _analyze), ("draft", _draft)]
```

- [ ] **Step 5: Run it; verify it passes**

Run: `python -m pytest tests/test_evolve_orchestrator.py -q`
Expected: PASS (2 passed).

- [ ] **Step 6: Commit**

```bash
git add qdevbot/evolve/orchestrator.py qdevbot/evolve/workflows.py tests/test_evolve_orchestrator.py
git commit -m "feat(evolve): orchestrator + bench_to_issue workflow with checkpoints"
```

---

### Task 10: `cli.py` + facade + console script

**Subagent:** general-purpose. **Context to read:** `qdevbot/bench/cli.py` (argparse-subcommand + `build_parser`/`main(argv)` idiom), `qdevbot/pyproject.toml` (`[project.scripts]`), all evolve modules.

**Files:**
- Create: `qdevbot/evolve/cli.py`
- Modify: `qdevbot/evolve/__init__.py` (facade)
- Modify: `qdevbot/pyproject.toml:18-19` (add console script)
- Test: `tests/test_evolve_cli.py`

**Interfaces:**
- Consumes: `EvolutionStore` (store), `EvolutionContext`, `run_workflow`, `bench_to_issue_workflow` (orchestrator), `find_latest_seed_dir` (ingest).
- Produces: `qdevbot/evolve/__init__.py` exports `run_bench_to_issue(seed_dir, store) -> EvolutionRun`; `qdevbot/evolve/cli.py` `build_parser()`, `main(argv=None) -> int` with subcommands `analyze` (`--run-dir <seed> | --latest`, `--bench-runs-root`, `--out-root`), `list` (`--out-root`), `show <run_id>` (`--out-root`).

- [ ] **Step 1: Write the failing test** — `tests/test_evolve_cli.py`

```python
import json
from pathlib import Path

from qdevbot.evolve.cli import main


def _make_bench_run(root: Path):
    seed_dir = root / "run_x" / "tasks" / "QDB_1" / "seed-0"
    (seed_dir / "artifacts").mkdir(parents=True)
    trace = [{"t": 0.0, "type": "agent_start"},
             {"t": 1.0, "type": "tool_start", "name": "bash", "call_id": "c1"},
             {"t": 2.0, "type": "tool_end", "call_id": "c1", "ok": True, "latency_ms": 1000},
             {"t": 3.0, "type": "agent_end", "status": "completed"}]
    (seed_dir / "trace.jsonl").write_text("\n".join(json.dumps(e) for e in trace) + "\n")
    (seed_dir / "artifacts" / "agent.log").write_text(json.dumps({
        "status": "ok", "tool_calls": [
            {"id": "c1", "name": "bash", "args": "{}", "result": "ok",
             "isError": False, "duration_ms": 1000}]}, indent=2))
    (root / "run_x" / "manifest.json").write_text(json.dumps({
        "run_id": "run_x", "model": "m", "qdevbot_commit": "abc",
        "tasks": [{"task_id": "QDB_1", "seed": 0, "status": "smoke_fail", "reward": 0,
                   "duration_seconds": 100.0, "exit_code": 0, "db_count": 0, "png_count": 0}]}))
    return seed_dir


def test_cli_analyze_writes_draft(tmp_path: Path, capsys):
    seed_dir = _make_bench_run(tmp_path / "bench")
    out_root = tmp_path / "evolve"
    rc = main(["analyze", "--run-dir", str(seed_dir), "--out-root", str(out_root)])
    assert rc == 0
    runs = list(out_root.iterdir())
    assert len(runs) == 1
    assert (runs[0] / "issue_draft.md").exists()
    printed = capsys.readouterr().out
    assert "issue_draft.md" in printed


def test_cli_analyze_latest(tmp_path: Path):
    _make_bench_run(tmp_path / "bench")
    out_root = tmp_path / "evolve"
    rc = main(["analyze", "--latest", "--bench-runs-root", str(tmp_path / "bench"),
               "--out-root", str(out_root)])
    assert rc == 0


def test_cli_list_and_show(tmp_path: Path, capsys):
    seed_dir = _make_bench_run(tmp_path / "bench")
    out_root = tmp_path / "evolve"
    main(["analyze", "--run-dir", str(seed_dir), "--out-root", str(out_root)])
    capsys.readouterr()  # clear

    assert main(["list", "--out-root", str(out_root)]) == 0
    list_out = capsys.readouterr().out
    assert "issue_drafted" in list_out
    run_id = next(out_root.iterdir()).name

    assert main(["show", run_id, "--out-root", str(out_root)]) == 0
    show_out = capsys.readouterr().out
    assert "QDB_1" in show_out


def test_cli_show_missing_returns_2(tmp_path: Path):
    assert main(["show", "nope", "--out-root", str(tmp_path / "evolve")]) == 2
```

- [ ] **Step 2: Run it; verify it fails**

Run: `python -m pytest tests/test_evolve_cli.py -q`
Expected: FAIL — `ModuleNotFoundError: No module named 'qdevbot.evolve.cli'`.

- [ ] **Step 3: Implement the facade** — replace `qdevbot/evolve/__init__.py`

```python
"""qdevBot self-evolving module.

MVP-1 surface: ingest a bench run dir → local issue_draft.md.
"""
from .orchestrator import EvolutionContext, run_workflow, bench_to_issue_workflow
from .schema import EvolutionRun, StageRecord
from .store import EvolutionStore


def run_bench_to_issue(seed_dir, store: EvolutionStore) -> EvolutionRun:
    """Convenience: create a run and execute the bench_to_issue workflow."""
    run = store.create_run(workflow="bench_to_issue", input_kind="bench_run",
                           input_ref=str(seed_dir))
    ctx = EvolutionContext(run=run, store=store)
    return run_workflow(ctx, bench_to_issue_workflow(seed_dir))


__all__ = [
    "EvolutionRun", "StageRecord", "EvolutionStore",
    "EvolutionContext", "run_workflow", "bench_to_issue_workflow",
    "run_bench_to_issue",
]
```

- [ ] **Step 4: Implement** — `qdevbot/evolve/cli.py`

```python
"""Command-line entrypoint for the evolver.

Subcommands:
  analyze   ingest a bench seed dir and write a local issue_draft.md
  list      list evolution runs
  show      print one run's summary + draft path
"""
from __future__ import annotations

import argparse
import sys
from pathlib import Path

from .store import EvolutionStore, DEFAULT_RUNS_ROOT
from .orchestrator import EvolutionContext, run_workflow, bench_to_issue_workflow
from .stages.ingest import find_latest_seed_dir

DEFAULT_BENCH_RUNS_ROOT = Path.home() / ".qdevbot" / "bench" / "runs"


def cmd_analyze(args) -> int:
    if args.run_dir:
        seed_dir = Path(args.run_dir)
    else:
        bench_root = Path(args.bench_runs_root) if args.bench_runs_root else DEFAULT_BENCH_RUNS_ROOT
        try:
            seed_dir = find_latest_seed_dir(bench_root)
        except FileNotFoundError as e:
            print(str(e), file=sys.stderr)
            return 2
    store = EvolutionStore(runs_root=Path(args.out_root) if args.out_root else DEFAULT_RUNS_ROOT)
    run = store.create_run(workflow="bench_to_issue", input_kind="bench_run",
                           input_ref=str(seed_dir))
    ctx = EvolutionContext(run=run, store=store)
    result = run_workflow(ctx, bench_to_issue_workflow(seed_dir))
    draft = store.run_dir(result.run_id) / "issue_draft.md"
    if result.status == "error":
        err = next((s.error for s in result.stages if s.status == "error"), "unknown")
        print(f"run {result.run_id} failed: {err}", file=sys.stderr)
        return 1
    print(f"{result.run_id}: {result.status}")
    print(f"draft: {draft}")
    return 0


def cmd_list(args) -> int:
    store = EvolutionStore(runs_root=Path(args.out_root) if args.out_root else DEFAULT_RUNS_ROOT)
    runs = store.list_runs()
    if not runs:
        print("(no evolution runs)")
        return 0
    for r in runs:
        print(f"{r.run_id}  {r.workflow}  {r.status}  {r.input_ref}")
    return 0


def cmd_show(args) -> int:
    store = EvolutionStore(runs_root=Path(args.out_root) if args.out_root else DEFAULT_RUNS_ROOT)
    if not (store.run_dir(args.run_id) / "run.json").exists():
        print(f"run not found: {args.run_id}", file=sys.stderr)
        return 2
    run = store.load_run(args.run_id)
    print(f"run_id:   {run.run_id}")
    print(f"workflow: {run.workflow}")
    print(f"status:   {run.status}")
    print(f"input:    {run.input_ref}")
    print(f"stages:   {', '.join(f'{s.name}={s.status}' for s in run.stages)}")
    draft = store.run_dir(run.run_id) / "issue_draft.md"
    if draft.exists():
        print(f"draft:    {draft}")
        print()
        print(draft.read_text())
    return 0


def build_parser() -> argparse.ArgumentParser:
    p = argparse.ArgumentParser(prog="qdevbot-evolve", description="qdevBot self-evolving module")
    sub = p.add_subparsers(dest="cmd", required=True)

    pa = sub.add_parser("analyze", help="bench seed dir → local issue draft")
    g = pa.add_mutually_exclusive_group(required=True)
    g.add_argument("--run-dir", help="absolute path to a bench seed-N dir")
    g.add_argument("--latest", action="store_true", help="use the most recent bench run")
    pa.add_argument("--bench-runs-root", dest="bench_runs_root",
                    help=f"bench runs root for --latest (default: {DEFAULT_BENCH_RUNS_ROOT})")
    pa.add_argument("--out-root", dest="out_root",
                    help=f"evolution runs root (default: {DEFAULT_RUNS_ROOT})")
    pa.set_defaults(func=cmd_analyze)

    pl = sub.add_parser("list", help="list evolution runs")
    pl.add_argument("--out-root", dest="out_root")
    pl.set_defaults(func=cmd_list)

    ps = sub.add_parser("show", help="show one evolution run")
    ps.add_argument("run_id")
    ps.add_argument("--out-root", dest="out_root")
    ps.set_defaults(func=cmd_show)

    return p


def main(argv: list[str] | None = None) -> int:
    args = build_parser().parse_args(argv)
    return args.func(args)


if __name__ == "__main__":
    sys.exit(main())
```

- [ ] **Step 5: Add the console script** — edit `qdevbot/pyproject.toml`

Find:
```toml
[project.scripts]
qdevbot-bench = "qdevbot.bench.cli:main"
```
Replace with:
```toml
[project.scripts]
qdevbot-bench = "qdevbot.bench.cli:main"
qdevbot-evolve = "qdevbot.evolve.cli:main"
```

- [ ] **Step 6: Run the tests; verify they pass**

Run: `python -m pytest tests/test_evolve_cli.py -q`
Expected: PASS (4 passed).

- [ ] **Step 7: Run the full evolve suite**

Run: `python -m pytest tests/test_evolve_*.py -q`
Expected: PASS (all evolve tests green: schema 2, store 4, safety 4, patterns 7, ingest 4, rank 5, analyze 2, draft 3, orchestrator 2, cli 4 = 37).

- [ ] **Step 8: Commit**

```bash
git add qdevbot/evolve/cli.py qdevbot/evolve/__init__.py qdevbot/pyproject.toml tests/test_evolve_cli.py
git commit -m "feat(evolve): qdevbot-evolve CLI (analyze/list/show) + facade"
```

---

### Task 11: Module README + manual test plan + TODO

**Subagent:** general-purpose. **Context to read:** `qdevbot/bench/README.md` (module-README tone), `manual_test.md` format convention (from `.claude/CLAUDE.md`), `TODO.md` MVP section.

**Files:**
- Create: `qdevbot/evolve/README.md`
- Modify: `manual_test.md` (replace contents with the MVP-1 plan)
- Modify: `TODO.md` (mark MVP-1 items)

- [ ] **Step 1: Write** `qdevbot/evolve/README.md`

```markdown
# qdevbot.evolve — Self-Evolving Module

Local-first evolver. MVP-1 ingests a `qdevbot-bench` seed directory, analyzes it,
triages impact, and writes a local `issue_draft.md` under an evolution run dir.
No GitHub, no sandbox, no coding agent yet (those are MVP 2–4).

## CLI

```bash
# analyze a specific bench seed dir → local draft
qdevbot-evolve analyze --run-dir ~/.qdevbot/bench/runs/<run>/tasks/<task>/seed-0

# analyze the most recent bench run
qdevbot-evolve analyze --latest

# list / inspect evolution runs
qdevbot-evolve list
qdevbot-evolve show <run_id>
```

Runs are written to `~/.qdevbot/evolve/runs/<run_id>/` (`run.json`, `events.jsonl`,
`stages/*.json`, `issue_draft.md`). Override with `--out-root`.

## Pipeline (Workflow B)

`ingest → rank → analyze → draft`, wired by `orchestrator.run_workflow`, which
checkpoints `run.json` after each stage. The analysis core (tool distribution,
milestones, the 5 failure-pattern detectors) is absorbed from the
`evolve-qdevbot-issue` skill; that skill is now a thin shim over this module.

## Design

- Spec: `docs/superpowers/specs/2026-06-21-self-evolving-module-design.md`
- Plan: `docs/superpowers/plans/2026-06-21-evolve-mvp1-bench-to-issue-draft.md`
```

- [ ] **Step 2: Replace** `manual_test.md` with the MVP-1 plan

```markdown
# Manual Test Plan — Evolve MVP-1 (bench → issue draft)

Activate env first: `source ~/miniforge3/etc/profile.d/conda.sh && conda activate instrMCPdev`.
Install once so the console script exists: `pip install -e qdevbot/`.

## Test 1: analyze a real bench seed dir
- **Precondition:** at least one `~/.qdevbot/bench/runs/<run>/tasks/<task>/seed-0/` with `trace.jsonl` + `artifacts/agent.log`.
- **Steps:** `qdevbot-evolve analyze --latest`
- **Expected:** prints `evo_..._bench_to_issue: issue_drafted` and a `draft:` path; the file exists and has Observation/Analyze/Recommendation sections and a "Suspected impact" line.
- [ ] Pass / Fail

## Test 2: draft content is faithful
- **Precondition:** Test 1 ran.
- **Steps:** open the printed `issue_draft.md`.
- **Expected:** tool-distribution table totals match the run; any fired pattern appears under Analyze with a pattern→fix candidate under Recommendation; no secret-shaped tokens in the body.
- [ ] Pass / Fail

## Test 3: list + show
- **Steps:** `qdevbot-evolve list` then `qdevbot-evolve show <run_id>`.
- **Expected:** the run appears with status `issue_drafted`; `show` prints the stage line `ingest=ok, rank=ok, analyze=ok, draft=ok` and the draft body.
- [ ] Pass / Fail

## Test 4: error path is recorded
- **Steps:** `qdevbot-evolve analyze --run-dir /tmp/does-not-exist/seed-0`
- **Expected:** exit code 1; stderr names the failure (`trace.jsonl missing`); `qdevbot-evolve show <run_id>` shows `status: error` with `ingest=error`.
- [ ] Pass / Fail

## Test 5: skill shim still works (regression)
- **Steps:** `python .claude/skills/evolve-qdevbot-issue/analyze_run.py --latest --format md`
- **Expected:** prints a valid issue body (Observation/Analyze/Recommendation); behavior matches pre-refactor.
- [ ] Pass / Fail
```

- [ ] **Step 3: Update** `TODO.md` — under "### MVP Milestones", change the MVP 1 line:

Find:
```
- [ ] MVP 1: benchmark-run analyzer ingests a run directory and produces a local filesystem issue draft with evidence.
```
Replace with:
```
- [x] MVP 1: benchmark-run analyzer ingests a run directory and produces a local filesystem issue draft with evidence. → `qdevbot/evolve/` (Workflow B: ingest→rank→analyze→draft); plan `docs/superpowers/plans/2026-06-21-evolve-mvp1-bench-to-issue-draft.md`.
```

Also under "### Workflow B — Benchmark Run to GitHub Issue", mark the first item:
Find:
```
- [ ] Ingest run directory, manifest, trace JSONL, grade reports, smoke results, and generated artifacts.
```
Replace with:
```
- [x] Ingest run directory, manifest, trace JSONL, grade reports, smoke results, and generated artifacts. (MVP-1: `qdevbot/evolve/stages/ingest.py`)
```

- [ ] **Step 4: Commit**

```bash
git add qdevbot/evolve/README.md manual_test.md TODO.md
git commit -m "docs(evolve): MVP-1 README, manual test plan, TODO updates"
```

---

### Task 12: Re-point the skill at the module (thin shim)

**Subagent:** general-purpose. **Context to read:** the current `.claude/skills/evolve-qdevbot-issue/analyze_run.py` (full), and the new `qdevbot/evolve/` public functions. This is a **behavior-preserving refactor**: the script keeps its CLI (`--latest/--run-dir/--format/--post/--review/--title/--label`) and its `create_issue`/`review_with_codex` logic, but sources ingestion + analysis + rendering from the module (deleting the duplicated function bodies). The emitted `--format md` body and `--format json` shape stay compatible.

**Files:**
- Modify: `.claude/skills/evolve-qdevbot-issue/analyze_run.py` (replace the data-ingestion, analysis, and rendering sections with imports; keep `create_issue`, `review_with_codex`, `default_title` re-export, and `main`).
- Test: `tests/test_evolve_skill_shim.py`

**Interfaces:**
- Consumes: `ingest_bench_run`, `find_latest_seed_dir`, `RunBundle` (ingest); `analyze` (analyze); `rank_failures` (rank); `render_issue_draft`, `default_title` (draft); from `qdevbot.evolve`.

- [ ] **Step 1: Write the failing test** — `tests/test_evolve_skill_shim.py`

```python
import importlib.util
import json
from pathlib import Path

SHIM = Path(__file__).resolve().parent.parent / ".claude" / "skills" / \
    "evolve-qdevbot-issue" / "analyze_run.py"


def _load_shim():
    spec = importlib.util.spec_from_file_location("evolve_shim", SHIM)
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


def _make_run(tmp_path: Path):
    seed_dir = tmp_path / "run_x" / "tasks" / "QDB_1" / "seed-0"
    (seed_dir / "artifacts").mkdir(parents=True)
    trace = [{"t": 0.0, "type": "agent_start"},
             {"t": 1.0, "type": "tool_start", "name": "bash", "call_id": "c1"},
             {"t": 2.0, "type": "tool_end", "call_id": "c1", "ok": True, "latency_ms": 1000},
             {"t": 3.0, "type": "agent_end", "status": "completed"}]
    (seed_dir / "trace.jsonl").write_text("\n".join(json.dumps(e) for e in trace) + "\n")
    (seed_dir / "artifacts" / "agent.log").write_text(json.dumps({
        "status": "ok", "tool_calls": [
            {"id": "c1", "name": "bash", "args": "{}", "result": "ok",
             "isError": False, "duration_ms": 1000}]}, indent=2))
    (tmp_path / "run_x" / "manifest.json").write_text(json.dumps({
        "run_id": "run_x", "model": "m", "qdevbot_commit": "abc",
        "tasks": [{"task_id": "QDB_1", "seed": 0, "status": "smoke_fail", "reward": 0,
                   "duration_seconds": 100.0, "exit_code": 0, "db_count": 0, "png_count": 0}]}))
    return seed_dir


def test_shim_md_output_has_sections(tmp_path: Path, capsys):
    mod = _load_shim()
    seed_dir = _make_run(tmp_path)
    rc = mod.main(["--run-dir", str(seed_dir), "--format", "md"])
    assert rc == 0
    out = capsys.readouterr().out
    assert "## Observation from benchmark" in out
    assert "## Analyze" in out
    assert "## Recommendation" in out


def test_shim_json_output_shape(tmp_path: Path, capsys):
    mod = _load_shim()
    seed_dir = _make_run(tmp_path)
    rc = mod.main(["--run-dir", str(seed_dir), "--format", "json"])
    assert rc == 0
    payload = json.loads(capsys.readouterr().out)
    assert set(payload) >= {"run", "tool_distribution", "milestones", "patterns", "title", "body"}
    assert payload["run"]["task_id"] == "QDB_1"
    assert "calls" not in payload["run"]
```

- [ ] **Step 2: Run it; verify it fails**

Run: `python -m pytest tests/test_evolve_skill_shim.py -q`
Expected: FAIL — current `main()` still works for `md` but the `json` shape uses the old `run` dict; this test pins the post-refactor contract. (If both happen to pass against the current script, proceed — Step 3 still removes the duplicated logic.)

- [ ] **Step 3: Refactor** `.claude/skills/evolve-qdevbot-issue/analyze_run.py` — replace the whole file

```python
#!/usr/bin/env python3
"""Analyze a qdevbot bench run and emit a structured failure report.

Thin shim over `qdevbot.evolve`: ingestion, analysis, and rendering live in the
module (`qdevbot/evolve/`). This script keeps the gh-posting + codex-review CLI.

Usage:
    python analyze_run.py --latest
    python analyze_run.py --run-dir <seed-dir> --format md
    python analyze_run.py --latest --post --yes
"""
from __future__ import annotations

import argparse
import json
import re
import subprocess
import sys
from pathlib import Path
from typing import Optional

# Make `qdevbot` importable when run as a standalone script from any cwd.
_REPO_ROOT = Path(__file__).resolve().parents[3]
if str(_REPO_ROOT) not in sys.path:
    sys.path.insert(0, str(_REPO_ROOT))

from qdevbot.evolve.stages.ingest import ingest_bench_run, find_latest_seed_dir
from qdevbot.evolve.stages.analyze import analyze
from qdevbot.evolve.stages.rank import rank_failures
from qdevbot.evolve.stages.draft import render_issue_draft, default_title

DEFAULT_RUNS_ROOT = Path.home() / ".qdevbot" / "bench" / "runs"


def create_issue(title: str, body: str, label: str = "evolving") -> str:
    proc = subprocess.run(
        ["gh", "issue", "create", "--label", label, "--title", title, "--body", body],
        capture_output=True, text=True, check=False,
    )
    if proc.returncode != 0:
        raise RuntimeError(f"gh issue create failed: {proc.stderr.strip() or proc.stdout.strip()}")
    return proc.stdout.strip()


def review_with_codex(body: str, *, model: str = "gpt-5.5",
                      reasoning: str = "high", timeout_sec: int = 1200) -> tuple[str, bool]:
    prompt_path = Path(__file__).resolve().parent / "review_prompt.md"
    if not prompt_path.exists():
        raise FileNotFoundError(f"review prompt missing at {prompt_path}")
    full_prompt = prompt_path.read_text() + "\n\n" + body
    cmd = ["codex", "exec", "--skip-git-repo-check", "-m", model,
           "--config", f"model_reasoning_effort={reasoning}", "--sandbox", "read-only", "-"]
    proc = subprocess.run(cmd, input=full_prompt, capture_output=True,
                          text=True, timeout=timeout_sec, check=False)
    review = proc.stdout.strip()
    if proc.returncode != 0:
        review = (review + f"\n\n[codex exited {proc.returncode}; stderr: "
                  + proc.stderr.strip()[-500:] + "]")
    m = re.search(r"=== VERDICT ===\s*\n\s*(PASS|FAIL)", review)
    return review, bool(m and m.group(1) == "PASS")


def main(argv: Optional[list[str]] = None) -> int:
    p = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    g = p.add_mutually_exclusive_group(required=True)
    g.add_argument("--run-dir", help="absolute path to a seed-N dir")
    g.add_argument("--latest", action="store_true",
                   help=f"use the most recent run under {DEFAULT_RUNS_ROOT}")
    p.add_argument("--runs-root", default=str(DEFAULT_RUNS_ROOT))
    p.add_argument("--format", choices=["json", "md"], default="json")
    p.add_argument("--post", action="store_true")
    p.add_argument("--yes", action="store_true")
    p.add_argument("--title")
    p.add_argument("--label", default="evolving")
    p.add_argument("--review", action="store_true")
    p.add_argument("--review-model", default="gpt-5.5")
    p.add_argument("--review-effort", default="high", choices=["xhigh", "high", "medium"])
    args = p.parse_args(argv)

    seed_dir = Path(args.run_dir) if args.run_dir else find_latest_seed_dir(Path(args.runs_root))
    bundle = ingest_bench_run(seed_dir)
    analyze_out = analyze(bundle)
    rank_out = rank_failures(bundle)
    draft = render_issue_draft(bundle, analyze_out, rank_out)
    body = draft.body
    title = args.title or default_title(bundle)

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
            sys.stderr.write("[review] codex timed out\n")
            return 2

    if args.format == "json":
        out = {
            "run": bundle.to_legacy_run_dict(),
            "tool_distribution": analyze_out.tool_distribution,
            "milestones": analyze_out.milestones,
            "patterns": analyze_out.patterns,
            "title": title,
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
        if args.review and not review_passed and not args.yes:
            sys.stderr.write("\n[post] review not PASS; refusing. Use --yes to override.\n")
            return 1
        if not args.yes:
            sys.stderr.write(f"\nAbout to create issue: {title!r} with label {args.label!r}.\n"
                             "Continue? [y/N] ")
            sys.stderr.flush()
            if sys.stdin.readline().strip().lower() not in {"y", "yes"}:
                sys.stderr.write("Aborted.\n")
                return 1
        url = create_issue(title, body, label=args.label)
        sys.stderr.write(f"\nCreated: {url}\n")

    return 0


if __name__ == "__main__":
    raise SystemExit(main())
```

- [ ] **Step 4: Run the shim tests; verify they pass**

Run: `python -m pytest tests/test_evolve_skill_shim.py -q`
Expected: PASS (2 passed).

- [ ] **Step 5: Full regression — entire Python suite**

Run: `python -m pytest tests/ -q`
Expected: PASS — all pre-existing bench tests plus the new evolve tests green, 0 failures.

- [ ] **Step 6: Commit**

```bash
git add .claude/skills/evolve-qdevbot-issue/analyze_run.py tests/test_evolve_skill_shim.py
git commit -m "refactor(evolve): re-point evolve-qdevbot-issue skill at qdevbot.evolve module"
```

---

## Self-Review

**1. Spec coverage (MVP-1 scope):**
- "ingest a run dir" → Task 5 (`ingest_bench_run`). ✓
- "rank failures by impact" → Task 6 (`rank_failures`, runs before analyze per spec order). ✓
- "analyze: tool distribution, milestones, pattern detectors" → Tasks 4 + 7. ✓
- "draft: Observation/Analyze/Recommendation → issue_draft.md, status issue_drafted" → Tasks 8 + 9. ✓
- "stages + thin orchestrator with per-stage run.json checkpointing" → Tasks 1, 2, 9. ✓
- "EvolutionRun run schema, run-dir layout" → Tasks 1, 2. ✓
- "absorb analyze_run.py; skill becomes a thin shim" → Tasks 4, 5, 8 (absorb) + Task 12 (shim). ✓
- "redact before any write" (safety) → Tasks 3 + 8. ✓
- CLI (local CLI first) → Task 10. ✓
- Deferred correctly (out of MVP-1 scope, no task — by design): `post`/GitHubGateway (MVP-2), `confirm` stage (later), sandbox/coding-agent/reproduce/fix/validate (MVP 3–4), Textual TUI (MVP-5), durable cross-process resume (noted in `workflows.py` docstring).

**2. Placeholder scan:** No "TBD"/"add error handling"/"similar to Task N". Every code step shows complete code; every test step shows real assertions. ✓

**3. Type consistency:**
- `RunBundle` fields (Task 5) are consumed identically in rank (Task 6), analyze (Task 7), draft (Task 8), workflows (Task 9), shim (Task 12). ✓
- `AnalyzeOutput(tool_distribution, milestones, patterns)` defined in Task 7, consumed by name in Task 8 + Task 12. ✓
- `RankOutput(classifications, primary_bucket)` defined Task 6, consumed Task 8. ✓
- `milestones(calls, agent_start_t)` / `detect_patterns(calls, agent_start_t)` signatures (Task 4) match all call sites (Task 7). ✓
- `EvolutionStore` method names (`create_run`, `checkpoint`, `write_stage`, `write_text`, `append_event`, `load_run`, `list_runs`, `run_dir`) consistent across Tasks 2, 9, 10. ✓
- `render_issue_draft(bundle, analyze_out, rank_out)` argument order consistent in Tasks 8, 9, 12. ✓

Plan is internally consistent and fully scoped to MVP-1.
