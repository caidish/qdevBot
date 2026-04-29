# Systematic Benchmark Harness Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Turn the Phase 27 single-task Docker smoke harness into a Python-driven batch runner with per-run JSONL telemetry, parallel execution, and decoupled rubric grading via qdevbench's existing `LLMGrader`.

**Architecture:** Python orchestrator under `qdevbot/bench/` shells out to a parameterized `docker/run_one.sh`, which composes the existing two-container topology (qdevBot agent + `qdevbench-sidecar-base` instrMCP). The agent emits a JSONL trace file mounted from the per-run host directory. Grading is a separate command that imports `qdevbench.grading.llm_grader.LLMGrader` and writes `grade.json` per task. All batch state lives under `~/.qdevbot/bench/runs/<run-id>/`.

**Tech Stack:** Python 3.10+ (orchestrator, grader, manifest), TypeScript (trace emitter on the Node side), Docker Compose v2, pytest, vitest.

**Spec:** `docs/superpowers/specs/2026-04-26-systematic-benchmark-harness-design.md`

---

## File structure

**New files:**
- `qdevbot/bench/__init__.py` — package marker, re-exports
- `qdevbot/bench/manifest.py` — `Manifest`, `TaskRow`, `Summary` dataclasses; JSON I/O; resume-skip filter
- `qdevbot/bench/traces.py` — JSONL parser, per-trace summary helper
- `qdevbot/bench/instructions.py` — generate `instruction.md` + `agent_memory.md` from `task.json`
- `qdevbot/bench/runner.py` — slot allocation, single-task runner, batch runner with thread pool
- `qdevbot/bench/grader.py` — adapter calling qdevbench's `LLMGrader`, writes `grade.json` and merges into manifest
- `qdevbot/bench/cli.py` — argparse subcommands (`run`, `grade`, `list`, `report`, `init`); `qdevbot-bench` console script entrypoint
- `qdevbot/bench/README.md` — CLI reference, manifest schema, trace schema
- `tests/test_bench_manifest.py`, `tests/test_bench_traces.py`, `tests/test_bench_instructions.py`, `tests/test_bench_runner.py`, `tests/test_bench_grader.py` — pytest unit tests
- `src/telemetry/trace.ts` — TypeScript trace emitter (subscribes to session events, writes JSONL)
- `src/telemetry/trace.test.ts` — vitest test
- `docker/run_one.sh` — parameterized single-task runner (refactor of `run.sh`)
- `manual_test.md` — integration/manual test plan (replaces or extends Phase 27's)

**Modified files:**
- `qdevbot/pyproject.toml` — add `qdevbot-bench` console script entry, optional `bench` dep on `qdevbench` package
- `qdevbot/__init__.py` — re-export `run_batch`, `grade_run` from `qdevbot.bench`
- `docker/docker-compose.yml` — replace hardcoded `./artifacts:` with env-var `${COMPOSE_ARTIFACTS_DIR}`, add `${COMPOSE_TASK_DIR}`, `${COMPOSE_TRACE_FILE}`; remove project-name hardcoding
- `docker/agent/entrypoint.sh` — set `QDEVBOT_TRACE_FILE=/trace.jsonl` if `/trace.jsonl` mount present; pass through to `qdevbot -m`
- `docker/run.sh` — becomes a thin wrapper that calls `run_one.sh` with the canonical Phase 27 task path (back-compat)
- `src/cli.ts` — wire trace emitter alongside existing `subscribeToSession` calls in JSON mode
- `src/index.ts` — re-export trace emitter for testability
- `docker/README.md` — add Phase 28 batch section
- `TODO.md` — Phase 28 entry on completion

**Files to delete (after first green batch run):**
- `benchmark/silver/QDB_11I1RKMGG/instruction.md` and `agent_memory.md` — generated per run instead
- (Eventually the whole `benchmark/silver/` tree once the new path is verified — flagged in Task 16, not done by this plan.)

---

## Task 1: Bootstrap `qdevbot/bench/` package

**Files:**
- Create: `qdevbot/bench/__init__.py`
- Modify: `qdevbot/__init__.py`
- Modify: `qdevbot/pyproject.toml`

- [ ] **Step 1: Create the package marker**

Write `qdevbot/bench/__init__.py`:

```python
"""Systematic benchmark harness for qdevBot.

Public surface:
    run_batch(...)   — orchestrate a batch of qdevbench tasks in Docker
    grade_run(...)   — run qdevbench's LLM grader over a completed batch
"""

__all__ = ["run_batch", "grade_run"]
```

(Imports for `run_batch` and `grade_run` will be added in later tasks; leave as `__all__` only for now to keep `python -c "import qdevbot.bench"` from failing.)

- [ ] **Step 2: Wire console script in pyproject.toml**

Edit `qdevbot/pyproject.toml`. Replace the `[project.optional-dependencies]` block with:

```toml
[project.optional-dependencies]
bench = ["qdevbench"]
dev = ["pytest", "pytest-asyncio"]

[project.scripts]
qdevbot-bench = "qdevbot.bench.cli:main"
```

`qdevbot.bench.cli:main` doesn't exist yet — that's fine, the script is only invoked after install.

- [ ] **Step 3: Verify import works**

Run: `source ~/miniforge3/etc/profile.d/conda.sh && conda activate instrMCPdev && cd /Users/caijiaqi/Documents/GitHub/qdevBot && pip install -e qdevbot && python -c "import qdevbot.bench; print(qdevbot.bench.__all__)"`

Expected: `['run_batch', 'grade_run']`

- [ ] **Step 4: Commit**

```bash
git add qdevbot/bench/__init__.py qdevbot/__init__.py qdevbot/pyproject.toml
git commit -m "feat(bench): bootstrap qdevbot.bench package + console script"
```

---

## Task 2: Manifest module

**Files:**
- Create: `qdevbot/bench/manifest.py`
- Test: `tests/test_bench_manifest.py`

- [ ] **Step 1: Write the failing test**

Create `tests/test_bench_manifest.py`:

```python
"""Tests for qdevbot.bench.manifest."""
from __future__ import annotations
import json
from pathlib import Path

from qdevbot.bench.manifest import Manifest, TaskRow, Summary


def test_taskrow_roundtrip():
    row = TaskRow(
        task_id="QDB_11I1RKMGG",
        status="smoke_pass",
        reward=1,
        duration_seconds=599.0,
        exit_code=0,
        db_count=3,
        png_count=2,
        trace_path="tasks/QDB_11I1RKMGG/trace.jsonl",
        grade=None,
    )
    d = row.to_dict()
    assert d["task_id"] == "QDB_11I1RKMGG"
    assert d["status"] == "smoke_pass"
    assert TaskRow.from_dict(d) == row


def test_manifest_summary_counts():
    rows = [
        TaskRow(task_id="A", status="smoke_pass", reward=1, duration_seconds=1.0, exit_code=0, db_count=1, png_count=1, trace_path=None, grade=None),
        TaskRow(task_id="B", status="smoke_fail", reward=0, duration_seconds=2.0, exit_code=1, db_count=0, png_count=0, trace_path=None, grade=None),
        TaskRow(task_id="C", status="error", reward=0, duration_seconds=0.0, exit_code=-1, db_count=0, png_count=0, trace_path=None, grade=None),
        TaskRow(task_id="D", status="timeout", reward=0, duration_seconds=900.0, exit_code=124, db_count=0, png_count=0, trace_path=None, grade=None),
    ]
    summary = Summary.from_rows(rows)
    assert summary.total == 4
    assert summary.smoke_pass == 1
    assert summary.smoke_fail == 1
    assert summary.error == 1
    assert summary.timeout == 1


def test_manifest_write_read_roundtrip(tmp_path: Path):
    m = Manifest(
        run_id="run_x",
        tier="silver",
        qdevbench_root="/q",
        qdevbench_commit="abc",
        qdevbot_commit="def",
        model="m",
        started_at="2026-04-26T00:00:00Z",
        finished_at=None,
        parallel=1,
        tasks=[],
    )
    path = tmp_path / "manifest.json"
    m.write(path)
    loaded = Manifest.read(path)
    assert loaded.run_id == "run_x"
    assert loaded.tier == "silver"
    assert loaded.tasks == []


def test_resume_filter_skips_completed_tasks():
    """Resume re-runs only error/timeout tasks (or tasks missing from manifest)."""
    from qdevbot.bench.manifest import resume_filter

    existing_rows = [
        TaskRow(task_id="A", status="smoke_pass", reward=1, duration_seconds=1.0, exit_code=0, db_count=1, png_count=0, trace_path=None, grade=None),
        TaskRow(task_id="B", status="smoke_fail", reward=0, duration_seconds=1.0, exit_code=1, db_count=0, png_count=0, trace_path=None, grade=None),
        TaskRow(task_id="C", status="error", reward=0, duration_seconds=0.0, exit_code=-1, db_count=0, png_count=0, trace_path=None, grade=None),
        TaskRow(task_id="D", status="timeout", reward=0, duration_seconds=900.0, exit_code=124, db_count=0, png_count=0, trace_path=None, grade=None),
    ]
    requested = ["A", "B", "C", "D", "E"]
    to_run = resume_filter(requested, existing_rows)
    # A and B are kept as-is; C, D, and missing E are re-run.
    assert to_run == ["C", "D", "E"]
```

- [ ] **Step 2: Run test to verify it fails**

Run: `source ~/miniforge3/etc/profile.d/conda.sh && conda activate instrMCPdev && cd /Users/caijiaqi/Documents/GitHub/qdevBot && pytest tests/test_bench_manifest.py -v`

Expected: FAIL with `ImportError: cannot import name 'Manifest' from 'qdevbot.bench.manifest'` (module doesn't exist).

- [ ] **Step 3: Write the implementation**

Create `qdevbot/bench/manifest.py`:

```python
"""Manifest schema for one batch run.

A manifest is a JSON document that lives at <run-dir>/manifest.json. It
records every task in the batch (status, reward, paths) plus batch-level
metadata. Used by the orchestrator to write progress and by the grader and
report commands to read it back.
"""
from __future__ import annotations

import json
from dataclasses import asdict, dataclass, field
from pathlib import Path
from typing import Iterable, Literal, Optional

TaskStatus = Literal["smoke_pass", "smoke_fail", "error", "timeout"]


@dataclass
class TaskRow:
    task_id: str
    status: TaskStatus
    reward: int
    duration_seconds: float
    exit_code: int
    db_count: int
    png_count: int
    trace_path: Optional[str]            # relative to run dir, or None if missing
    grade: Optional[dict]                # populated by `bench grade`

    def to_dict(self) -> dict:
        return asdict(self)

    @classmethod
    def from_dict(cls, d: dict) -> "TaskRow":
        return cls(**d)


@dataclass
class Summary:
    total: int
    smoke_pass: int
    smoke_fail: int
    error: int
    timeout: int

    @classmethod
    def from_rows(cls, rows: Iterable[TaskRow]) -> "Summary":
        rows = list(rows)
        return cls(
            total=len(rows),
            smoke_pass=sum(1 for r in rows if r.status == "smoke_pass"),
            smoke_fail=sum(1 for r in rows if r.status == "smoke_fail"),
            error=sum(1 for r in rows if r.status == "error"),
            timeout=sum(1 for r in rows if r.status == "timeout"),
        )


@dataclass
class Manifest:
    run_id: str
    tier: str                            # "silver" | "golden"
    qdevbench_root: str
    qdevbench_commit: Optional[str]
    qdevbot_commit: Optional[str]
    model: str
    started_at: str                      # ISO8601 UTC
    finished_at: Optional[str]
    parallel: int
    tasks: list[TaskRow] = field(default_factory=list)

    def to_dict(self) -> dict:
        d = asdict(self)
        d["tasks"] = [r.to_dict() for r in self.tasks]
        d["summary"] = Summary.from_rows(self.tasks).__dict__
        return d

    def write(self, path: Path) -> None:
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(json.dumps(self.to_dict(), indent=2))

    @classmethod
    def read(cls, path: Path) -> "Manifest":
        d = json.loads(path.read_text())
        d.pop("summary", None)           # derived; never stored as truth
        d["tasks"] = [TaskRow.from_dict(r) for r in d.get("tasks", [])]
        return cls(**d)

    def upsert(self, row: TaskRow) -> None:
        """Replace any existing row with the same task_id; otherwise append."""
        for i, existing in enumerate(self.tasks):
            if existing.task_id == row.task_id:
                self.tasks[i] = row
                return
        self.tasks.append(row)


def resume_filter(requested: list[str], existing: list[TaskRow]) -> list[str]:
    """Return the subset of `requested` that should be re-run.

    Per the spec: smoke_pass and smoke_fail are kept as-is; error and timeout
    are re-run; tasks not in the manifest at all are run for the first time.
    """
    keep_status = {"smoke_pass", "smoke_fail"}
    done = {r.task_id for r in existing if r.status in keep_status}
    return [t for t in requested if t not in done]
```

- [ ] **Step 4: Run tests to verify they pass**

Run: `pytest tests/test_bench_manifest.py -v`

Expected: 4 passed.

- [ ] **Step 5: Commit**

```bash
git add qdevbot/bench/manifest.py tests/test_bench_manifest.py
git commit -m "feat(bench): manifest schema + resume filter"
```

---

## Task 3: Trace JSONL parser

**Files:**
- Create: `qdevbot/bench/traces.py`
- Test: `tests/test_bench_traces.py`

- [ ] **Step 1: Write the failing test**

Create `tests/test_bench_traces.py`:

```python
from pathlib import Path
import json

from qdevbot.bench.traces import parse_trace, summarize_trace


def test_parse_trace_handles_well_formed(tmp_path: Path):
    p = tmp_path / "trace.jsonl"
    events = [
        {"t": 1.0, "type": "agent_start", "model": "m"},
        {"t": 2.0, "type": "tool_start", "name": "instrmcp", "args_bytes": 10, "call_id": "c1"},
        {"t": 5.0, "type": "tool_end", "call_id": "c1", "ok": True, "latency_ms": 3000, "result_bytes": 200},
        {"t": 6.0, "type": "agent_end", "status": "completed"},
    ]
    p.write_text("\n".join(json.dumps(e) for e in events) + "\n")
    parsed = parse_trace(p)
    assert len(parsed) == 4
    assert parsed[0]["type"] == "agent_start"


def test_parse_trace_tolerates_malformed_lines(tmp_path: Path):
    p = tmp_path / "trace.jsonl"
    p.write_text(
        '{"t": 1.0, "type": "agent_start"}\n'
        'this is not json\n'
        '{"t": 2.0, "type": "agent_end"}\n'
    )
    parsed = parse_trace(p)
    assert len(parsed) == 2
    assert [e["type"] for e in parsed] == ["agent_start", "agent_end"]


def test_summarize_trace_counts_tools_and_durations(tmp_path: Path):
    p = tmp_path / "trace.jsonl"
    events = [
        {"t": 0.0, "type": "agent_start", "model": "m"},
        {"t": 1.0, "type": "tool_start", "name": "bash", "args_bytes": 5, "call_id": "c1"},
        {"t": 2.0, "type": "tool_end", "call_id": "c1", "ok": True, "latency_ms": 1000, "result_bytes": 50},
        {"t": 3.0, "type": "tool_start", "name": "instrmcp", "args_bytes": 5, "call_id": "c2"},
        {"t": 6.0, "type": "tool_end", "call_id": "c2", "ok": False, "latency_ms": 3000, "result_bytes": 0},
        {"t": 6.5, "type": "agent_end", "status": "completed"},
    ]
    p.write_text("\n".join(json.dumps(e) for e in events) + "\n")
    s = summarize_trace(parse_trace(p))
    assert s["total_tool_calls"] == 2
    assert s["tool_errors"] == 1
    assert s["tool_calls_by_name"] == {"bash": 1, "instrmcp": 1}
    assert s["total_tool_latency_ms"] == 4000


def test_parse_trace_missing_file_returns_empty():
    assert parse_trace(Path("/nonexistent/path.jsonl")) == []
```

- [ ] **Step 2: Run test to verify it fails**

Run: `pytest tests/test_bench_traces.py -v`

Expected: FAIL with `ImportError`.

- [ ] **Step 3: Write the implementation**

Create `qdevbot/bench/traces.py`:

```python
"""JSONL trace file helpers.

Trace events are emitted by the qdevBot Node process when QDEVBOT_TRACE_FILE
is set (or when the default `~/.qdevbot/traces/<id>.jsonl` is writable). One
JSON object per line. Unknown event types are tolerated — consumers should
treat the type field as a discriminator, not an exhaustive enum.
"""
from __future__ import annotations

import json
from collections import Counter
from pathlib import Path
from typing import Any


def parse_trace(path: Path) -> list[dict[str, Any]]:
    """Parse a JSONL trace file. Tolerates malformed lines and missing files."""
    if not Path(path).exists():
        return []
    out: list[dict[str, Any]] = []
    for line in Path(path).read_text().splitlines():
        line = line.strip()
        if not line:
            continue
        try:
            out.append(json.loads(line))
        except json.JSONDecodeError:
            continue
    return out


def summarize_trace(events: list[dict[str, Any]]) -> dict[str, Any]:
    """Compute roll-up stats over a parsed trace."""
    tool_starts = [e for e in events if e.get("type") == "tool_start"]
    tool_ends = [e for e in events if e.get("type") == "tool_end"]
    by_name = Counter(e.get("name", "?") for e in tool_starts)
    return {
        "total_tool_calls": len(tool_starts),
        "tool_errors": sum(1 for e in tool_ends if not e.get("ok", True)),
        "tool_calls_by_name": dict(by_name),
        "total_tool_latency_ms": sum(int(e.get("latency_ms", 0)) for e in tool_ends),
    }
```

- [ ] **Step 4: Run tests to verify they pass**

Run: `pytest tests/test_bench_traces.py -v`

Expected: 4 passed.

- [ ] **Step 5: Commit**

```bash
git add qdevbot/bench/traces.py tests/test_bench_traces.py
git commit -m "feat(bench): JSONL trace parser + summary"
```

---

## Task 4: Per-task instruction generator

**Files:**
- Create: `qdevbot/bench/instructions.py`
- Test: `tests/test_bench_instructions.py`

- [ ] **Step 1: Write the failing test**

Create `tests/test_bench_instructions.py`:

```python
from pathlib import Path
import json

from qdevbot.bench.instructions import generate_instruction_files


def test_generates_both_files_from_task_json(tmp_path: Path):
    task_dir = tmp_path / "task"
    (task_dir / ".data").mkdir(parents=True)
    (task_dir / ".data" / "task.json").write_text(json.dumps({
        "id": "QDB-11I1RKMGG",
        "prompt": "### Measurement context\nDo a sweep.",
        "prompt_title": "A test sweep",
    }))
    out = tmp_path / "scratch"
    generate_instruction_files(task_dir, out)
    instr = (out / "instruction.md").read_text()
    mem = (out / "agent_memory.md").read_text()
    assert "### Measurement context" in instr
    assert "Do a sweep." in instr
    assert "QDB-11I1RKMGG" in mem            # task id appears in memory hints
    assert "MeasureIt" in mem                # canonical workflow hint present
    assert ".db" in mem                      # save-as-db hint present


def test_missing_task_json_raises(tmp_path: Path):
    import pytest
    with pytest.raises(FileNotFoundError):
        generate_instruction_files(tmp_path / "missing", tmp_path / "out")
```

- [ ] **Step 2: Run test to verify it fails**

Run: `pytest tests/test_bench_instructions.py -v`

Expected: FAIL with ImportError.

- [ ] **Step 3: Write the implementation**

Create `qdevbot/bench/instructions.py`:

```python
"""Generate per-task instruction.md and agent_memory.md from task.json.

The previous Phase 27 harness committed these files alongside the task data.
This module synthesizes them at runtime so we don't have to maintain a copy
per task.
"""
from __future__ import annotations

import json
from pathlib import Path

# Canonical workflow hints — match the Phase 27 agent_memory.md tone.
_AGENT_MEMORY_TEMPLATE = """\
# Workflow hints for {task_id}

- Use MeasureIt for all sweeps; do not read CSV data files directly.
- Save measurement runs as `.db` files (qcodes Database) into the artifacts
  directory.
- When producing 2D maps (e.g. `R_xx(E, ν)`), save the rendered figure as a
  `.png` into the artifacts directory.
- The instrMCP sidecar is reachable as the `instrmcp` MCP server. Use the
  `instrmcp` tool with operations `status`, `search`, `describe`, `call`.
- If a measurement returns non-finite or clearly spurious values, mask or
  exclude them in your interpretation; do not treat overflow as physical.
"""


def generate_instruction_files(task_dir: Path, out_dir: Path) -> tuple[Path, Path]:
    """Write instruction.md and agent_memory.md to out_dir.

    Returns:
        (instruction_path, agent_memory_path)
    """
    task_dir = Path(task_dir)
    out_dir = Path(out_dir)
    task_json_path = task_dir / ".data" / "task.json"
    if not task_json_path.exists():
        raise FileNotFoundError(f"task.json not found at {task_json_path}")

    task = json.loads(task_json_path.read_text())
    task_id = task.get("id", task_dir.name)
    prompt = task.get("prompt", "")

    out_dir.mkdir(parents=True, exist_ok=True)
    instr_path = out_dir / "instruction.md"
    mem_path = out_dir / "agent_memory.md"

    instr_path.write_text(prompt)
    mem_path.write_text(_AGENT_MEMORY_TEMPLATE.format(task_id=task_id))
    return instr_path, mem_path
```

- [ ] **Step 4: Run tests to verify they pass**

Run: `pytest tests/test_bench_instructions.py -v`

Expected: 2 passed.

- [ ] **Step 5: Commit**

```bash
git add qdevbot/bench/instructions.py tests/test_bench_instructions.py
git commit -m "feat(bench): per-task instruction.md/agent_memory.md generator"
```

---

## Task 5: Node trace emitter module

**Files:**
- Create: `src/telemetry/trace.ts`
- Create: `src/telemetry/trace.test.ts`
- Modify: `src/index.ts`

- [ ] **Step 1: Write the failing vitest test**

Create `src/telemetry/trace.test.ts`:

```typescript
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { TraceEmitter } from "./trace.js";

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "trace-test-"));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe("TraceEmitter", () => {
  it("writes well-formed JSONL", () => {
    const path = join(dir, "trace.jsonl");
    const emitter = new TraceEmitter(path);
    emitter.emit({ type: "agent_start", model: "m" });
    emitter.emit({ type: "tool_start", name: "bash", args_bytes: 5, call_id: "c1" });
    emitter.emit({ type: "tool_end", call_id: "c1", ok: true, latency_ms: 100, result_bytes: 20 });
    emitter.emit({ type: "agent_end", status: "completed" });
    const lines = readFileSync(path, "utf8").trim().split("\n");
    expect(lines).toHaveLength(4);
    for (const l of lines) {
      const obj = JSON.parse(l);
      expect(typeof obj.type).toBe("string");
      expect(typeof obj.t).toBe("number");
    }
  });

  it("noops gracefully when path is unwritable", () => {
    // /unwritable does not exist and root is not writable in tests — should
    // log a warning but not throw.
    const emitter = new TraceEmitter("/proc/1/cannot/write/here.jsonl");
    expect(() => emitter.emit({ type: "agent_start" })).not.toThrow();
    expect(() => emitter.emit({ type: "agent_end", status: "completed" })).not.toThrow();
  });

  it("computes args_bytes/result_bytes consistently", () => {
    const path = join(dir, "trace.jsonl");
    const emitter = new TraceEmitter(path);
    emitter.recordToolStart("c1", "bash", { cmd: "ls" });
    emitter.recordToolEnd("c1", "bash", "stdout output", false);
    const lines = readFileSync(path, "utf8").trim().split("\n").map((l) => JSON.parse(l));
    expect(lines[0].name).toBe("bash");
    expect(lines[0].args_bytes).toBeGreaterThan(0);
    expect(lines[1].ok).toBe(true);
    expect(lines[1].result_bytes).toBe("stdout output".length);
    expect(typeof lines[1].latency_ms).toBe("number");
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `cd /Users/caijiaqi/Documents/GitHub/qdevBot && npx vitest run src/telemetry/trace.test.ts`

Expected: FAIL with module-not-found.

- [ ] **Step 3: Write the implementation**

Create `src/telemetry/trace.ts`:

```typescript
/**
 * JSONL trace emitter for qdevBot session events.
 *
 * Append-only writer. One JSON object per line. Used by the benchmark
 * harness (and useful for any standalone `qdevbot -m` run) to record tool
 * calls, latencies, and message-level token usage for later analysis.
 *
 * Failure mode: if the file is not writable, the emitter logs a single
 * warning to stderr and becomes a no-op for the rest of the session. It
 * never throws — the agent should never crash because tracing failed.
 */
import { appendFileSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";

export type TraceEvent =
  | { type: "agent_start"; model?: string }
  | { type: "agent_end"; status?: string; total_tokens_in?: number; total_tokens_out?: number }
  | { type: "message_end"; role?: string; tokens_in?: number; tokens_out?: number; context_pct?: number }
  | { type: "tool_start"; name: string; args_bytes: number; call_id: string }
  | { type: "tool_end"; call_id: string; ok: boolean; latency_ms: number; result_bytes: number };

export class TraceEmitter {
  private disabled = false;
  private startTimes = new Map<string, number>();

  constructor(private readonly path: string) {
    try {
      mkdirSync(dirname(path), { recursive: true });
    } catch {
      // Best-effort; appendFileSync will fail loudly if the dir is missing.
    }
  }

  emit(event: TraceEvent & { t?: number }): void {
    if (this.disabled) return;
    const line = JSON.stringify({ t: event.t ?? Date.now() / 1000, ...event });
    try {
      appendFileSync(this.path, line + "\n");
    } catch (err) {
      this.disabled = true;
      // Single warning, then silent.
      process.stderr.write(`[trace] disabled: ${(err as Error).message}\n`);
    }
  }

  recordToolStart(callId: string, name: string, args: unknown): void {
    this.startTimes.set(callId, Date.now());
    const argsBytes = byteLength(args);
    this.emit({ type: "tool_start", name, args_bytes: argsBytes, call_id: callId });
  }

  recordToolEnd(callId: string, _name: string, result: unknown, isError: boolean): void {
    const start = this.startTimes.get(callId) ?? Date.now();
    this.startTimes.delete(callId);
    this.emit({
      type: "tool_end",
      call_id: callId,
      ok: !isError,
      latency_ms: Date.now() - start,
      result_bytes: byteLength(result),
    });
  }
}

function byteLength(v: unknown): number {
  if (v === null || v === undefined) return 0;
  if (typeof v === "string") return Buffer.byteLength(v, "utf8");
  try {
    return Buffer.byteLength(JSON.stringify(v), "utf8");
  } catch {
    return 0;
  }
}
```

- [ ] **Step 4: Re-export from index**

Edit `src/index.ts` and add at the end (or near existing telemetry-style exports):

```typescript
export { TraceEmitter, type TraceEvent } from "./telemetry/trace.js";
```

- [ ] **Step 5: Verify TypeScript compiles**

Run: `npx tsc`

Expected: no errors.

- [ ] **Step 6: Run tests to verify they pass**

Run: `npx vitest run src/telemetry/trace.test.ts`

Expected: 3 passed.

- [ ] **Step 7: Commit**

```bash
git add src/telemetry/trace.ts src/telemetry/trace.test.ts src/index.ts
git commit -m "feat(telemetry): JSONL trace emitter"
```

---

## Task 6: Wire trace emitter into JSON-mode CLI

**Files:**
- Modify: `src/cli.ts`

- [ ] **Step 1: Read the current JSON-mode subscribe block**

Run: `grep -n "subscribeToSession" /Users/caijiaqi/Documents/GitHub/qdevBot/src/cli.ts`

You'll see two call sites (around lines 223 and 302). The JSON-mode one is the first (line ~223) — confirm by reading the surrounding 10–20 lines. The trace emitter must be activated alongside it.

- [ ] **Step 2: Add the trace emitter to JSON mode**

In `src/cli.ts`, near the top imports, add:

```typescript
import { TraceEmitter } from "./telemetry/trace.js";
import { homedir } from "node:os";
import { join } from "node:path";
```

Then, immediately before the JSON-mode `subscribeToSession(...)` call (line ~223), construct the emitter and emit `agent_start`:

```typescript
const tracePath =
  process.env.QDEVBOT_TRACE_FILE ??
  join(homedir(), ".qdevbot", "traces", `run_${Date.now()}.jsonl`);
const trace = new TraceEmitter(tracePath);
trace.emit({ type: "agent_start", model: args.model });
```

Then extend the existing `subscribeToSession(botSession.session, { ... })` callbacks object with trace hooks. Add these handlers (alongside whatever is already passed):

```typescript
onToolStartWithId: (toolCallId, toolName, toolArgs) => {
  trace.recordToolStart(toolCallId, toolName, toolArgs);
},
onToolEndWithId: (toolCallId, _toolName, result, isError) => {
  trace.recordToolEnd(toolCallId, _toolName, result, isError);
},
onAgentEnd: () => {
  trace.emit({ type: "agent_end", status: "completed" });
},
```

If any of those callbacks are already defined in that block (e.g., onAgentEnd), wrap the existing handler so both fire — do NOT replace it.

- [ ] **Step 3: Verify TypeScript compiles**

Run: `npx tsc`

Expected: no errors.

- [ ] **Step 4: Smoke-test trace emission**

Run a quick smoke test (no docker required — this just verifies the emitter wires up at all):

```bash
QDEVBOT_TRACE_FILE=/tmp/trace-smoke.jsonl npx qdevbot -m "say hi" 2>&1 | tail -5
head -5 /tmp/trace-smoke.jsonl
```

Expected: at least an `agent_start` event in `/tmp/trace-smoke.jsonl`. If the model call fails (e.g., no network), that's OK — the file should still contain `agent_start`.

- [ ] **Step 5: Commit**

```bash
git add src/cli.ts
git commit -m "feat(telemetry): emit JSONL trace from qdevbot -m JSON mode"
```

---

## Task 7: Parameterize docker-compose.yml

**Files:**
- Modify: `docker/docker-compose.yml`
- Modify: `docker/agent/entrypoint.sh`

- [ ] **Step 1: Read the current compose file**

Run: `cat /Users/caijiaqi/Documents/GitHub/qdevBot/docker/docker-compose.yml`

Note every place `./artifacts`, `./benchmark/silver/QDB_11I1RKMGG`, hardcoded service names, or hardcoded mount paths appear. These all need to come from env vars.

- [ ] **Step 2: Replace hardcoded paths with env vars**

Edit `docker/docker-compose.yml`. The substitutions to make:

| Old (hardcoded) | New (env-var) |
|---|---|
| `./artifacts:/app/artifacts` | `${COMPOSE_ARTIFACTS_DIR}:/app/artifacts` (sidecar) |
| `./artifacts:/artifacts` | `${COMPOSE_ARTIFACTS_DIR}:/artifacts` (sidecar AND agent) |
| `./../benchmark/silver/QDB_11I1RKMGG:/app/task` | `${COMPOSE_TASK_DIR}:/app/task` (sidecar) |
| `./../benchmark/silver/QDB_11I1RKMGG:/task` | `${COMPOSE_TASK_DIR}:/task` (agent) |
| (new) | Add to agent service: `${COMPOSE_INSTRUCTIONS_DIR}:/instructions:ro` |
| (new) | Add to agent service: `${COMPOSE_TRACE_FILE}:/trace.jsonl` |

Also add this env on the agent service:

```yaml
environment:
  - QDEVBOT_TRACE_FILE=/trace.jsonl
  - QDEVBOT_TIMEOUT_SEC=${QDEVBOT_TIMEOUT_SEC:-900}
```

(Keep the other existing env entries.)

- [ ] **Step 3: Update entrypoint.sh to read instructions from /instructions**

Edit `docker/agent/entrypoint.sh`. Currently the prompt is read from `$TASK_DIR/instruction.md` (which lived inside the committed task dir). Change the prompt-assembly block (the part starting with `# 4. Prompt assembly.`) to:

```bash
# 4. Prompt assembly.
INSTR_DIR="${INSTRUCTIONS_DIR:-/instructions}"
if [[ ! -f "$INSTR_DIR/instruction.md" ]]; then
  fail "missing $INSTR_DIR/instruction.md"
fi
PROMPT="$(cat "$INSTR_DIR/instruction.md")"
if [[ -f "$INSTR_DIR/agent_memory.md" ]]; then
  PROMPT="$PROMPT

---

$(cat "$INSTR_DIR/agent_memory.md")"
fi
PROMPT_BYTES="${#PROMPT}"
log "Prompt assembled ($PROMPT_BYTES bytes) from $INSTR_DIR"
```

Also update the `result.json` block to read the task id from an env var instead of hardcoding `QDB_11I1RKMGG`:

```bash
cat > "$RESULT_FILE" <<JSON
{
  "task_id": "${TASK_ID:-unknown}",
  "exit_code": $EXIT_CODE,
  "duration_seconds": $DURATION,
  "prompt_bytes": $PROMPT_BYTES,
  "db_count": $DB_COUNT,
  "png_count": $PNG_COUNT,
  "model": "${QDEVBOT_MODEL:-default}"
}
JSON
```

- [ ] **Step 4: Pass TASK_ID through compose**

Add to the `agent` service `environment:` block in `docker-compose.yml`:

```yaml
- TASK_ID=${TASK_ID}
```

- [ ] **Step 5: Smoke-test compose (no run yet, just validation)**

Run from `docker/`:

```bash
cd /Users/caijiaqi/Documents/GitHub/qdevBot/docker && \
  COMPOSE_ARTIFACTS_DIR=/tmp/x \
  COMPOSE_TASK_DIR=/tmp/x \
  COMPOSE_INSTRUCTIONS_DIR=/tmp/x \
  COMPOSE_TRACE_FILE=/tmp/x/trace.jsonl \
  TASK_ID=QDB_TEST \
  docker compose --env-file .env config > /tmp/compose-resolved.yml
```

Expected: exit 0, `/tmp/compose-resolved.yml` shows resolved volumes pointing at `/tmp/x`. (No actual containers started.)

- [ ] **Step 6: Commit**

```bash
git add docker/docker-compose.yml docker/agent/entrypoint.sh
git commit -m "feat(docker): parameterize compose mounts via env vars"
```

---

## Task 8: Create `docker/run_one.sh` and back-compat `run.sh`

**Files:**
- Create: `docker/run_one.sh`
- Modify: `docker/run.sh`

- [ ] **Step 1: Write `run_one.sh`**

Create `docker/run_one.sh`:

```bash
#!/usr/bin/env bash
# Run a single qdevbench task in Docker (agent + instrmcp sidecar).
#
# Required flags:
#   --task-dir          absolute path to a qdevbench task dir (contains .data/task.json)
#   --task-id           short id (e.g. QDB_11I1RKMGG) for naming + result.json
#   --instructions-dir  absolute path to dir containing instruction.md + agent_memory.md
#   --artifacts-dir     absolute path; will receive .db / .png / agent.log / result.json
#   --trace-file        absolute path to write the JSONL trace (will be touched if absent)
#   --project           docker compose project name (must be unique per parallel slot)
#
# Optional:
#   --timeout-sec       per-task timeout in seconds (default 900)
#
# Exit code: 0 on smoke success (reward=1), 1 otherwise.

set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$HERE"

TASK_DIR=""
TASK_ID=""
INSTR_DIR=""
ARTIFACTS_DIR=""
TRACE_FILE=""
PROJECT=""
TIMEOUT_SEC="${QDEVBOT_TIMEOUT_SEC:-900}"

while [[ $# -gt 0 ]]; do
  case "$1" in
    --task-dir) TASK_DIR="$2"; shift 2 ;;
    --task-id) TASK_ID="$2"; shift 2 ;;
    --instructions-dir) INSTR_DIR="$2"; shift 2 ;;
    --artifacts-dir) ARTIFACTS_DIR="$2"; shift 2 ;;
    --trace-file) TRACE_FILE="$2"; shift 2 ;;
    --project) PROJECT="$2"; shift 2 ;;
    --timeout-sec) TIMEOUT_SEC="$2"; shift 2 ;;
    *) echo "unknown arg: $1" >&2; exit 2 ;;
  esac
done

for v in TASK_DIR TASK_ID INSTR_DIR ARTIFACTS_DIR TRACE_FILE PROJECT; do
  if [[ -z "${!v}" ]]; then echo "ERROR: --$(echo $v | tr '[:upper:]_' '[:lower:]-') is required" >&2; exit 2; fi
done

if [[ ! -f .env ]]; then
  echo "ERROR: $HERE/.env not found. cp .env.example .env && \$EDITOR .env" >&2
  exit 2
fi

if ! docker image inspect qdevbench-sidecar-base:latest >/dev/null 2>&1; then
  echo "ERROR: qdevbench-sidecar-base:latest not built. See docker/README.md." >&2
  exit 2
fi

mkdir -p "$ARTIFACTS_DIR"
mkdir -p "$(dirname "$TRACE_FILE")"
: > "$TRACE_FILE"   # truncate / create
rm -f "$ARTIFACTS_DIR/reward.txt" "$ARTIFACTS_DIR/result.json" "$ARTIFACTS_DIR/agent.log"

# Always tear down on exit, even on crash.
cleanup() {
  docker compose -p "$PROJECT" --env-file .env down -v >/dev/null 2>&1 || true
}
trap cleanup EXIT

export COMPOSE_ARTIFACTS_DIR="$ARTIFACTS_DIR"
export COMPOSE_TASK_DIR="$TASK_DIR"
export COMPOSE_INSTRUCTIONS_DIR="$INSTR_DIR"
export COMPOSE_TRACE_FILE="$TRACE_FILE"
export TASK_ID="$TASK_ID"
export QDEVBOT_TIMEOUT_SEC="$TIMEOUT_SEC"

echo "[run_one.sh] project=$PROJECT task=$TASK_ID timeout=${TIMEOUT_SEC}s"
docker compose -p "$PROJECT" --env-file .env up --build --abort-on-container-exit
EXIT=$?

if [[ -f "$ARTIFACTS_DIR/reward.txt" ]]; then
  REWARD="$(cat "$ARTIFACTS_DIR/reward.txt")"
  echo "[run_one.sh] reward=$REWARD"
else
  echo "[run_one.sh] no reward.txt produced"
fi

exit $EXIT
```

Make it executable:

```bash
chmod +x /Users/caijiaqi/Documents/GitHub/qdevBot/docker/run_one.sh
```

- [ ] **Step 2: Replace `run.sh` with a thin back-compat shim**

Overwrite `docker/run.sh`:

```bash
#!/usr/bin/env bash
# Backwards-compatible Phase 27 smoke entrypoint.
# Delegates to run_one.sh with the canonical QDB_11I1RKMGG task path.

set -euo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

TASK_ID="QDB_11I1RKMGG"
QDEVBENCH_ROOT="${QDEVBENCH_ROOT:-$HOME/Documents/GitHub/qdevbench}"
TASK_DIR="$QDEVBENCH_ROOT/benchmark_silver/$TASK_ID"

if [[ ! -d "$TASK_DIR" ]]; then
  echo "ERROR: task dir not found: $TASK_DIR" >&2
  echo "Set QDEVBENCH_ROOT to your qdevbench checkout." >&2
  exit 2
fi

# Generate instructions into the historical artifacts/ subtree so existing
# users still get a familiar layout.
ARTIFACTS_DIR="$HERE/artifacts"
INSTR_DIR="$ARTIFACTS_DIR/instructions"
TRACE_FILE="$ARTIFACTS_DIR/trace.jsonl"
mkdir -p "$INSTR_DIR"

python -c "
from pathlib import Path
from qdevbot.bench.instructions import generate_instruction_files
generate_instruction_files(Path('$TASK_DIR'), Path('$INSTR_DIR'))
" || { echo "ERROR: failed to generate instruction files. Is the qdevbot package installed (pip install -e qdevbot)?" >&2; exit 2; }

exec "$HERE/run_one.sh" \
  --task-dir       "$TASK_DIR" \
  --task-id        "$TASK_ID" \
  --instructions-dir "$INSTR_DIR" \
  --artifacts-dir  "$ARTIFACTS_DIR" \
  --trace-file     "$TRACE_FILE" \
  --project        "qdevbot-phase27-smoke"
```

- [ ] **Step 3: Verify run.sh still works (smoke run, ~10 min)**

Run: `cd /Users/caijiaqi/Documents/GitHub/qdevBot/docker && ./run.sh`

Expected: exit 0, `artifacts/reward.txt` == 1, `artifacts/trace.jsonl` non-empty, `artifacts/` contains at least one `.db` or `.png`.

If this fails, fix before proceeding — every later task assumes the docker layer works.

- [ ] **Step 4: Commit**

```bash
git add docker/run_one.sh docker/run.sh
git commit -m "feat(docker): parameterized run_one.sh + back-compat run.sh shim"
```

---

## Task 9: Single-task runner (Python)

**Files:**
- Create: `qdevbot/bench/runner.py` (initial, single-task only)
- Test: `tests/test_bench_runner.py`

- [ ] **Step 1: Write the failing test**

Create `tests/test_bench_runner.py`:

```python
"""Unit tests for qdevbot.bench.runner — no real docker calls."""
from __future__ import annotations
from pathlib import Path
from unittest.mock import patch
import json

from qdevbot.bench.runner import (
    compose_project_name,
    run_one_task,
    RunOneResult,
)


def test_compose_project_name_is_unique_per_slot():
    a = compose_project_name("run_2026-04-26_120000_silver", 0)
    b = compose_project_name("run_2026-04-26_120000_silver", 1)
    assert a != b
    assert a.startswith("qdevbot-bench-")
    # Compose project names must be lowercase + restricted charset.
    assert a.islower()
    assert all(c.isalnum() or c in "-_" for c in a)


def test_run_one_task_reads_reward_and_result(tmp_path: Path):
    """run_one_task should shell out to run_one.sh and parse the artifact dir."""
    task_dir = tmp_path / "task"
    (task_dir / ".data").mkdir(parents=True)
    (task_dir / ".data" / "task.json").write_text(json.dumps({
        "id": "QDB_TEST",
        "prompt": "do the thing",
    }))

    run_dir = tmp_path / "run"
    run_dir.mkdir()

    def fake_subprocess_run(cmd, **kwargs):
        # Simulate run_one.sh: write reward + result to the artifacts dir
        # whose path we can extract from the --artifacts-dir flag.
        i = cmd.index("--artifacts-dir")
        adir = Path(cmd[i + 1])
        adir.mkdir(parents=True, exist_ok=True)
        (adir / "reward.txt").write_text("1\n")
        (adir / "result.json").write_text(json.dumps({
            "task_id": "QDB_TEST",
            "exit_code": 0,
            "duration_seconds": 12.5,
            "prompt_bytes": 100,
            "db_count": 1,
            "png_count": 1,
            "model": "m",
        }))
        (adir / "agent.log").write_text("...")
        # touch trace
        i = cmd.index("--trace-file")
        Path(cmd[i + 1]).parent.mkdir(parents=True, exist_ok=True)
        Path(cmd[i + 1]).write_text('{"type": "agent_start"}\n')

        class R:
            returncode = 0
        return R()

    with patch("qdevbot.bench.runner.subprocess.run", side_effect=fake_subprocess_run):
        result = run_one_task(
            task_dir=task_dir,
            task_id="QDB_TEST",
            run_dir=run_dir,
            slot_id=0,
            run_id="run_x",
            timeout_sec=900,
        )
    assert isinstance(result, RunOneResult)
    assert result.row.task_id == "QDB_TEST"
    assert result.row.status == "smoke_pass"
    assert result.row.reward == 1
    assert result.row.duration_seconds == 12.5
    assert result.row.db_count == 1
    assert result.row.trace_path == "tasks/QDB_TEST/trace.jsonl"


def test_run_one_task_records_error_on_subprocess_failure(tmp_path: Path):
    task_dir = tmp_path / "task"
    (task_dir / ".data").mkdir(parents=True)
    (task_dir / ".data" / "task.json").write_text(json.dumps({"id": "Q", "prompt": "x"}))
    run_dir = tmp_path / "run"
    run_dir.mkdir()

    def boom(cmd, **kwargs):
        class R:
            returncode = 2
        return R()

    with patch("qdevbot.bench.runner.subprocess.run", side_effect=boom):
        result = run_one_task(
            task_dir=task_dir, task_id="Q", run_dir=run_dir,
            slot_id=0, run_id="run_x", timeout_sec=900,
        )
    assert result.row.status == "error"
    assert result.row.reward == 0
```

- [ ] **Step 2: Run test to verify it fails**

Run: `pytest tests/test_bench_runner.py -v`

Expected: FAIL with ImportError.

- [ ] **Step 3: Write `qdevbot/bench/runner.py`**

Create `qdevbot/bench/runner.py`:

```python
"""Single-task and batch runners for the benchmark harness.

The single-task runner shells out to docker/run_one.sh. The batch runner
(added in a later task) wraps this in a thread pool with slot allocation.
"""
from __future__ import annotations

import json
import re
import subprocess
from dataclasses import dataclass
from pathlib import Path

from .instructions import generate_instruction_files
from .manifest import TaskRow

REPO_ROOT = Path(__file__).resolve().parent.parent.parent
RUN_ONE_SH = REPO_ROOT / "docker" / "run_one.sh"


def compose_project_name(run_id: str, slot_id: int) -> str:
    """Compose project names: lowercase, [a-z0-9_-]+."""
    sanitized = re.sub(r"[^a-z0-9_-]", "-", run_id.lower())
    return f"qdevbot-bench-{sanitized}-s{slot_id}"


@dataclass
class RunOneResult:
    row: TaskRow
    artifacts_dir: Path
    trace_path: Path


def _classify(reward_path: Path, returncode: int) -> str:
    """Map (returncode, reward) to a TaskStatus."""
    if returncode == 124:                           # timeout(1) sentinel
        return "timeout"
    if not reward_path.exists():
        return "error"
    reward = reward_path.read_text().strip()
    if reward == "1":
        return "smoke_pass"
    if reward == "0":
        return "smoke_fail"
    return "error"


def run_one_task(
    *,
    task_dir: Path,
    task_id: str,
    run_dir: Path,
    slot_id: int,
    run_id: str,
    timeout_sec: int,
) -> RunOneResult:
    """Run a single task end-to-end. Caller is responsible for writing the
    resulting TaskRow into the manifest.
    """
    task_run_dir = run_dir / "tasks" / task_id
    artifacts_dir = task_run_dir / "artifacts"
    instructions_dir = task_run_dir
    trace_file = task_run_dir / "trace.jsonl"

    artifacts_dir.mkdir(parents=True, exist_ok=True)
    generate_instruction_files(task_dir, instructions_dir)

    project = compose_project_name(run_id, slot_id)

    cmd = [
        "bash", str(RUN_ONE_SH),
        "--task-dir", str(task_dir),
        "--task-id", task_id,
        "--instructions-dir", str(instructions_dir),
        "--artifacts-dir", str(artifacts_dir),
        "--trace-file", str(trace_file),
        "--project", project,
        "--timeout-sec", str(timeout_sec),
    ]
    proc = subprocess.run(cmd, check=False)

    reward_path = artifacts_dir / "reward.txt"
    result_path = artifacts_dir / "result.json"
    status = _classify(reward_path, proc.returncode)

    result_data: dict = {}
    if result_path.exists():
        try:
            result_data = json.loads(result_path.read_text())
        except json.JSONDecodeError:
            result_data = {}

    reward = int(reward_path.read_text().strip()) if reward_path.exists() else 0

    row = TaskRow(
        task_id=task_id,
        status=status,
        reward=reward,
        duration_seconds=float(result_data.get("duration_seconds", 0.0)),
        exit_code=int(result_data.get("exit_code", proc.returncode)),
        db_count=int(result_data.get("db_count", 0)),
        png_count=int(result_data.get("png_count", 0)),
        trace_path=str(trace_file.relative_to(run_dir)) if trace_file.exists() else None,
        grade=None,
    )
    return RunOneResult(row=row, artifacts_dir=artifacts_dir, trace_path=trace_file)
```

- [ ] **Step 4: Run tests**

Run: `pytest tests/test_bench_runner.py -v`

Expected: 3 passed.

- [ ] **Step 5: Commit**

```bash
git add qdevbot/bench/runner.py tests/test_bench_runner.py
git commit -m "feat(bench): single-task runner that shells run_one.sh"
```

---

## Task 10: Batch runner (sequential + parallel)

**Files:**
- Modify: `qdevbot/bench/runner.py`
- Modify: `tests/test_bench_runner.py`

- [ ] **Step 1: Add the failing test for `run_batch`**

Append to `tests/test_bench_runner.py`:

```python
def test_run_batch_writes_manifest_and_processes_all_tasks(tmp_path: Path):
    """run_batch should call run_one_task for each task and persist a manifest."""
    from qdevbot.bench.runner import run_batch

    qdb_root = tmp_path / "qdevbench"
    bench_silver = qdb_root / "benchmark_silver"
    for tid in ["A", "B"]:
        td = bench_silver / tid
        (td / ".data").mkdir(parents=True)
        (td / ".data" / "task.json").write_text(json.dumps({"id": tid, "prompt": "p"}))

    run_root = tmp_path / "runs"

    def fake_run_one(*, task_dir, task_id, run_dir, slot_id, run_id, timeout_sec):
        from qdevbot.bench.manifest import TaskRow
        return RunOneResult(
            row=TaskRow(
                task_id=task_id, status="smoke_pass", reward=1,
                duration_seconds=10.0, exit_code=0,
                db_count=1, png_count=1, trace_path=None, grade=None,
            ),
            artifacts_dir=run_dir / "tasks" / task_id / "artifacts",
            trace_path=run_dir / "tasks" / task_id / "trace.jsonl",
        )

    with patch("qdevbot.bench.runner.run_one_task", side_effect=fake_run_one):
        manifest = run_batch(
            task_ids=["A", "B"],
            tier="silver",
            qdevbench_root=qdb_root,
            runs_root=run_root,
            model="m",
            parallel=1,
            timeout_sec=900,
        )

    assert len(manifest.tasks) == 2
    assert {t.task_id for t in manifest.tasks} == {"A", "B"}
    assert all(t.status == "smoke_pass" for t in manifest.tasks)
    # manifest.json should be on disk
    manifest_path = run_root / manifest.run_id / "manifest.json"
    assert manifest_path.exists()


def test_run_batch_parallel_uses_distinct_slots(tmp_path: Path):
    """Parallel slots must get distinct slot IDs (and therefore distinct
    compose project names)."""
    from qdevbot.bench.runner import run_batch
    qdb_root = tmp_path / "qdevbench"
    bench_silver = qdb_root / "benchmark_silver"
    for tid in ["A", "B", "C", "D"]:
        td = bench_silver / tid
        (td / ".data").mkdir(parents=True)
        (td / ".data" / "task.json").write_text(json.dumps({"id": tid, "prompt": "p"}))

    seen_slots = set()

    def capture_slots(*, task_id, slot_id, **kw):
        from qdevbot.bench.manifest import TaskRow
        seen_slots.add(slot_id)
        return RunOneResult(
            row=TaskRow(
                task_id=task_id, status="smoke_pass", reward=1,
                duration_seconds=1.0, exit_code=0,
                db_count=0, png_count=0, trace_path=None, grade=None,
            ),
            artifacts_dir=tmp_path,
            trace_path=tmp_path / "t",
        )

    with patch("qdevbot.bench.runner.run_one_task", side_effect=capture_slots):
        run_batch(
            task_ids=["A", "B", "C", "D"],
            tier="silver",
            qdevbench_root=qdb_root,
            runs_root=tmp_path / "runs",
            model="m",
            parallel=2,
            timeout_sec=900,
        )
    # With parallel=2, slot IDs used must be exactly {0, 1}.
    assert seen_slots == {0, 1}
```

- [ ] **Step 2: Run tests to verify they fail**

Run: `pytest tests/test_bench_runner.py -v`

Expected: 2 failures with `ImportError: cannot import name 'run_batch'`.

- [ ] **Step 3: Append `run_batch` to `qdevbot/bench/runner.py`**

Add these imports near the top:

```python
import os
import threading
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timezone
from queue import Queue

from .manifest import Manifest
```

Append:

```python
def _run_id(tier: str) -> str:
    return f"run_{datetime.now(timezone.utc).strftime('%Y-%m-%d_%H%M%S')}_{tier}"


def _git_commit(path: Path) -> str | None:
    try:
        out = subprocess.check_output(
            ["git", "-C", str(path), "rev-parse", "HEAD"],
            stderr=subprocess.DEVNULL,
        )
        return out.decode().strip()
    except (subprocess.CalledProcessError, FileNotFoundError):
        return None


def run_batch(
    *,
    task_ids: list[str],
    tier: str,
    qdevbench_root: Path,
    runs_root: Path,
    model: str,
    parallel: int = 1,
    timeout_sec: int = 900,
    run_id: str | None = None,
) -> Manifest:
    """Run a batch of tasks. Returns the final on-disk Manifest.

    Tasks are dispatched to a thread pool of size `parallel`. Each task is
    assigned to a free slot_id in [0, parallel). Slot IDs are reused as
    workers complete their tasks.
    """
    qdevbench_root = Path(qdevbench_root)
    runs_root = Path(runs_root)
    bench_dir = qdevbench_root / f"benchmark_{tier}"

    # Resolve every task dir up-front; fail fast on missing tasks.
    task_dirs: dict[str, Path] = {}
    for tid in task_ids:
        td = bench_dir / tid
        if not (td / ".data" / "task.json").exists():
            raise FileNotFoundError(f"Task not found: {td}")
        task_dirs[tid] = td

    rid = run_id or _run_id(tier)
    run_dir = runs_root / rid
    run_dir.mkdir(parents=True, exist_ok=True)

    manifest = Manifest(
        run_id=rid,
        tier=tier,
        qdevbench_root=str(qdevbench_root),
        qdevbench_commit=_git_commit(qdevbench_root),
        qdevbot_commit=_git_commit(REPO_ROOT),
        model=model,
        started_at=datetime.now(timezone.utc).isoformat().replace("+00:00", "Z"),
        finished_at=None,
        parallel=parallel,
        tasks=[],
    )
    manifest_path = run_dir / "manifest.json"
    manifest.write(manifest_path)
    lock = threading.Lock()

    # Slot pool: a queue of slot IDs, workers acquire/release.
    slot_q: Queue[int] = Queue()
    for i in range(parallel):
        slot_q.put(i)

    def worker(tid: str) -> TaskRow:
        slot_id = slot_q.get()
        try:
            res = run_one_task(
                task_dir=task_dirs[tid],
                task_id=tid,
                run_dir=run_dir,
                slot_id=slot_id,
                run_id=rid,
                timeout_sec=timeout_sec,
            )
            row = res.row
        except Exception as exc:           # never let one task kill the batch
            row = TaskRow(
                task_id=tid, status="error", reward=0,
                duration_seconds=0.0, exit_code=-1,
                db_count=0, png_count=0,
                trace_path=None, grade=None,
            )
            (run_dir / "batch.log").open("a").write(
                f"[{tid}] orchestrator error: {exc!r}\n"
            )
        finally:
            slot_q.put(slot_id)
        with lock:
            manifest.upsert(row)
            manifest.write(manifest_path)
        return row

    with ThreadPoolExecutor(max_workers=max(1, parallel)) as pool:
        for _ in pool.map(worker, task_ids):
            pass

    manifest.finished_at = datetime.now(timezone.utc).isoformat().replace("+00:00", "Z")
    manifest.write(manifest_path)
    return manifest
```

- [ ] **Step 4: Run tests**

Run: `pytest tests/test_bench_runner.py -v`

Expected: all 5 passed (3 from Task 9 + 2 new).

- [ ] **Step 5: Commit**

```bash
git add qdevbot/bench/runner.py tests/test_bench_runner.py
git commit -m "feat(bench): batch runner with thread-pool slot allocation"
```

---

## Task 11: Resume support

**Files:**
- Modify: `qdevbot/bench/runner.py`
- Modify: `tests/test_bench_runner.py`

- [ ] **Step 1: Write the failing test**

Append to `tests/test_bench_runner.py`:

```python
def test_run_batch_resume_skips_completed(tmp_path: Path):
    from qdevbot.bench.runner import run_batch
    from qdevbot.bench.manifest import Manifest, TaskRow

    qdb_root = tmp_path / "qdevbench"
    bench_silver = qdb_root / "benchmark_silver"
    for tid in ["A", "B", "C"]:
        td = bench_silver / tid
        (td / ".data").mkdir(parents=True)
        (td / ".data" / "task.json").write_text(json.dumps({"id": tid, "prompt": "p"}))

    runs_root = tmp_path / "runs"
    rid = "run_existing"
    rd = runs_root / rid
    rd.mkdir(parents=True)
    pre = Manifest(
        run_id=rid, tier="silver", qdevbench_root=str(qdb_root),
        qdevbench_commit=None, qdevbot_commit=None, model="m",
        started_at="2026-04-26T00:00:00Z", finished_at=None, parallel=1,
        tasks=[
            TaskRow(task_id="A", status="smoke_pass", reward=1,
                    duration_seconds=1.0, exit_code=0, db_count=1, png_count=0,
                    trace_path=None, grade=None),
        ],
    )
    pre.write(rd / "manifest.json")

    called_with: list[str] = []
    def fake_run_one(*, task_id, **kw):
        called_with.append(task_id)
        return RunOneResult(
            row=TaskRow(task_id=task_id, status="smoke_pass", reward=1,
                        duration_seconds=1.0, exit_code=0, db_count=0, png_count=0,
                        trace_path=None, grade=None),
            artifacts_dir=tmp_path, trace_path=tmp_path / "t",
        )

    with patch("qdevbot.bench.runner.run_one_task", side_effect=fake_run_one):
        m = run_batch(
            task_ids=["A", "B", "C"], tier="silver",
            qdevbench_root=qdb_root, runs_root=runs_root,
            model="m", parallel=1, timeout_sec=900,
            run_id=rid, resume=True,
        )

    # A was already smoke_pass; only B and C should re-run.
    assert sorted(called_with) == ["B", "C"]
    # All three rows must end up in the final manifest.
    assert {t.task_id for t in m.tasks} == {"A", "B", "C"}
```

- [ ] **Step 2: Run test to verify it fails**

Run: `pytest tests/test_bench_runner.py::test_run_batch_resume_skips_completed -v`

Expected: TypeError or unexpected-kwarg `resume`.

- [ ] **Step 3: Add `resume` to `run_batch`**

Edit `qdevbot/bench/runner.py`. Change the `run_batch` signature to add `resume: bool = False`. Then, after building `task_dirs` and before creating the new manifest, add:

```python
    rid = run_id or _run_id(tier)
    run_dir = runs_root / rid
    run_dir.mkdir(parents=True, exist_ok=True)
    manifest_path = run_dir / "manifest.json"

    if resume and manifest_path.exists():
        manifest = Manifest.read(manifest_path)
        from .manifest import resume_filter
        runnable = resume_filter(task_ids, manifest.tasks)
    else:
        manifest = Manifest(
            run_id=rid,
            tier=tier,
            qdevbench_root=str(qdevbench_root),
            qdevbench_commit=_git_commit(qdevbench_root),
            qdevbot_commit=_git_commit(REPO_ROOT),
            model=model,
            started_at=datetime.now(timezone.utc).isoformat().replace("+00:00", "Z"),
            finished_at=None,
            parallel=parallel,
            tasks=[],
        )
        runnable = list(task_ids)

    manifest.write(manifest_path)
```

Then change the `pool.map(worker, task_ids)` line to `pool.map(worker, runnable)`. Delete the old `manifest = Manifest(...)` and `manifest.write` lines that came right before — they're now inside the if/else above.

- [ ] **Step 4: Run all runner tests**

Run: `pytest tests/test_bench_runner.py -v`

Expected: 6 passed.

- [ ] **Step 5: Commit**

```bash
git add qdevbot/bench/runner.py tests/test_bench_runner.py
git commit -m "feat(bench): resume support — re-run only error/timeout/missing tasks"
```

---

## Task 12: Grader adapter

**Files:**
- Create: `qdevbot/bench/grader.py`
- Test: `tests/test_bench_grader.py`

- [ ] **Step 1: Write the failing test**

Create `tests/test_bench_grader.py`:

```python
from __future__ import annotations
from pathlib import Path
from unittest.mock import MagicMock, patch
import json

from qdevbot.bench.grader import grade_task, grade_run
from qdevbot.bench.manifest import Manifest, TaskRow


def _make_task_dir(tmp_path: Path, tid: str) -> Path:
    td = tmp_path / tid
    (td / ".data").mkdir(parents=True)
    (td / ".data" / "task.json").write_text(json.dumps({
        "id": tid,
        "prompt": "p",
        "answer": "the answer",
        "evaluation_criteria": "ec",
        "rubrics": "the rubric markdown",
    }))
    return td


def test_grade_task_calls_qdevbench_and_writes_grade_json(tmp_path: Path):
    task_dir = _make_task_dir(tmp_path, "QDB_X")
    run_task_dir = tmp_path / "runtask"
    (run_task_dir / "artifacts").mkdir(parents=True)
    (run_task_dir / "agent.log").write_text("agent output transcript")

    fake_grader_instance = MagicMock()
    fake_result = MagicMock()
    fake_result.total_score = 3.0
    fake_result.max_score = 4.0
    fake_result.percentage = 75.0
    fake_result.criteria_scores = {}
    fake_result.overall_feedback = "ok"
    fake_result.strengths = []
    fake_result.suggestions = []
    fake_result.error = None
    fake_grader_instance.grade_response.return_value = fake_result

    with patch("qdevbot.bench.grader.LLMGrader", return_value=fake_grader_instance):
        grade = grade_task(task_dir=task_dir, run_task_dir=run_task_dir, judge_model="gpt-5.2")

    assert grade["status"] == "ok"
    assert grade["total_score"] == 3.0
    assert grade["max_score"] == 4.0
    assert grade["percentage"] == 75.0
    assert grade["judge_model"] == "gpt-5.2"
    assert (run_task_dir / "grade.json").exists()


def test_grade_task_records_error_on_grader_exception(tmp_path: Path):
    task_dir = _make_task_dir(tmp_path, "QDB_Y")
    run_task_dir = tmp_path / "runtask"
    (run_task_dir / "artifacts").mkdir(parents=True)
    (run_task_dir / "agent.log").write_text("transcript")

    fake_grader_instance = MagicMock()
    fake_grader_instance.grade_response.side_effect = RuntimeError("judge unavailable")

    with patch("qdevbot.bench.grader.LLMGrader", return_value=fake_grader_instance):
        grade = grade_task(task_dir=task_dir, run_task_dir=run_task_dir, judge_model="x")

    assert grade["status"] == "error"
    assert "judge unavailable" in grade["error"]


def test_grade_run_skips_error_status_tasks(tmp_path: Path):
    qdb_root = tmp_path / "qdevbench"
    bench_silver = qdb_root / "benchmark_silver"
    for tid in ["A", "B"]:
        _make_task_dir(bench_silver, tid)

    run_dir = tmp_path / "run"
    (run_dir / "tasks" / "A" / "artifacts").mkdir(parents=True)
    (run_dir / "tasks" / "A" / "agent.log").write_text("ok")
    (run_dir / "tasks" / "B").mkdir(parents=True)

    m = Manifest(
        run_id="run_x", tier="silver", qdevbench_root=str(qdb_root),
        qdevbench_commit=None, qdevbot_commit=None, model="m",
        started_at="2026-04-26T00:00:00Z", finished_at=None, parallel=1,
        tasks=[
            TaskRow(task_id="A", status="smoke_pass", reward=1, duration_seconds=1.0,
                    exit_code=0, db_count=1, png_count=0, trace_path=None, grade=None),
            TaskRow(task_id="B", status="error", reward=0, duration_seconds=0.0,
                    exit_code=-1, db_count=0, png_count=0, trace_path=None, grade=None),
        ],
    )
    m.write(run_dir / "manifest.json")

    fake_grader_instance = MagicMock()
    fake_result = MagicMock(total_score=4.0, max_score=4.0, percentage=100.0,
                           criteria_scores={}, overall_feedback="", strengths=[],
                           suggestions=[], error=None)
    fake_grader_instance.grade_response.return_value = fake_result

    with patch("qdevbot.bench.grader.LLMGrader", return_value=fake_grader_instance):
        m2 = grade_run(run_dir=run_dir, judge_model="x")

    a = next(t for t in m2.tasks if t.task_id == "A")
    b = next(t for t in m2.tasks if t.task_id == "B")
    assert a.grade is not None and a.grade["status"] == "ok"
    assert b.grade is not None and b.grade["status"] == "skipped"
```

- [ ] **Step 2: Run test to verify it fails**

Run: `pytest tests/test_bench_grader.py -v`

Expected: ImportError.

- [ ] **Step 3: Write the implementation**

Create `qdevbot/bench/grader.py`:

```python
"""Grading adapter — calls qdevbench's LLMGrader and writes grade.json.

Inputs (per task):
  - task.json       — rubric + reference answer (from qdevbench checkout)
  - agent.log       — transcript captured during the run
  - artifacts/      — .db, .png, .ipynb the agent produced

Output (per task):
  - grade.json      — { status, total_score, max_score, percentage, ... }

The qdevbench LLMGrader expects two file paths: a `response_path` (JSON
containing the agent response) and a `benchmark_path` (the task.json with
rubric). We synthesize the response file from agent.log + artifacts.
"""
from __future__ import annotations

import json
import os
from datetime import datetime, timezone
from pathlib import Path

from qdevbench.grading.llm_grader import LLMGrader  # type: ignore[import-not-found]

from .manifest import Manifest


def _utc_iso() -> str:
    return datetime.now(timezone.utc).isoformat().replace("+00:00", "Z")


def _build_response_payload(run_task_dir: Path) -> dict:
    """Synthesize the JSON the grader will read as the agent response."""
    log_path = run_task_dir / "agent.log"
    artifacts = run_task_dir / "artifacts"
    transcript = log_path.read_text() if log_path.exists() else ""
    artifact_files = []
    if artifacts.exists():
        for p in sorted(artifacts.iterdir()):
            artifact_files.append({"name": p.name, "size": p.stat().st_size})
    return {
        "transcript": transcript,
        "artifacts": artifact_files,
    }


def grade_task(*, task_dir: Path, run_task_dir: Path, judge_model: str) -> dict:
    """Grade one task. Always writes grade.json (success or error). Never raises."""
    task_dir = Path(task_dir)
    run_task_dir = Path(run_task_dir)
    benchmark_path = task_dir / ".data" / "task.json"

    # Write a synthetic response.json that the qdevbench grader will read.
    response_path = run_task_dir / "response.json"
    response_path.parent.mkdir(parents=True, exist_ok=True)
    response_path.write_text(json.dumps(_build_response_payload(run_task_dir)))

    grade_path = run_task_dir / "grade.json"
    try:
        grader = LLMGrader(api_key=os.getenv("OPENAI_API_KEY"), model=judge_model)
        result = grader.grade_response(
            response_path=response_path,
            benchmark_path=benchmark_path,
            model=judge_model,
        )
        grade = {
            "status": "ok",
            "total_score": float(result.total_score),
            "max_score": float(result.max_score),
            "percentage": float(result.percentage),
            "feedback": getattr(result, "overall_feedback", ""),
            "judge_model": judge_model,
            "graded_at": _utc_iso(),
        }
    except Exception as exc:                         # judge unreachable, etc.
        grade = {
            "status": "error",
            "error": f"{type(exc).__name__}: {exc}",
            "judge_model": judge_model,
            "graded_at": _utc_iso(),
        }

    grade_path.write_text(json.dumps(grade, indent=2))
    return grade


def grade_run(
    *,
    run_dir: Path,
    judge_model: str,
    only: list[str] | None = None,
) -> Manifest:
    """Grade every task in a completed run. Returns the updated Manifest.

    Tasks with status `error` or `timeout` are skipped. Re-runs are
    idempotent: any prior grade.json is overwritten.
    """
    run_dir = Path(run_dir)
    manifest = Manifest.read(run_dir / "manifest.json")
    qdb_bench = Path(manifest.qdevbench_root) / f"benchmark_{manifest.tier}"

    for row in manifest.tasks:
        if only and row.task_id not in only:
            continue
        run_task_dir = run_dir / "tasks" / row.task_id
        if row.status in ("error", "timeout"):
            grade = {
                "status": "skipped",
                "reason": f"run did not complete (status={row.status})",
                "graded_at": _utc_iso(),
            }
            (run_task_dir / "grade.json").write_text(json.dumps(grade, indent=2))
        else:
            grade = grade_task(
                task_dir=qdb_bench / row.task_id,
                run_task_dir=run_task_dir,
                judge_model=judge_model,
            )
        row.grade = grade

    manifest.write(run_dir / "manifest.json")
    return manifest
```

- [ ] **Step 4: Run tests**

Run: `pytest tests/test_bench_grader.py -v`

Expected: 3 passed.

- [ ] **Step 5: Commit**

```bash
git add qdevbot/bench/grader.py tests/test_bench_grader.py
git commit -m "feat(bench): grader adapter calling qdevbench LLMGrader"
```

---

## Task 13: CLI (`qdevbot-bench` console script)

**Files:**
- Create: `qdevbot/bench/cli.py`
- Modify: `qdevbot/bench/__init__.py`

- [ ] **Step 1: Write `cli.py`**

Create `qdevbot/bench/cli.py`:

```python
"""Command-line entrypoints for the benchmark harness.

Subcommands:
  list        list available tasks for a tier
  run         run a batch (sequential or parallel)
  grade       grade a completed run
  report      print a markdown summary of a run
  init        write default ~/.qdevbot/bench.json
"""
from __future__ import annotations

import argparse
import json
import os
import sys
from pathlib import Path

from .manifest import Manifest
from .runner import run_batch
from .grader import grade_run

DEFAULT_QDEVBENCH_ROOT = Path.home() / "Documents" / "GitHub" / "qdevbench"
DEFAULT_RUNS_ROOT = Path.home() / ".qdevbot" / "bench" / "runs"
DEFAULT_BENCH_JSON = Path.home() / ".qdevbot" / "bench.json"


def _load_defaults() -> dict:
    if DEFAULT_BENCH_JSON.exists():
        try:
            return json.loads(DEFAULT_BENCH_JSON.read_text())
        except json.JSONDecodeError:
            return {}
    return {}


def _resolve(args, defaults: dict, key: str, env_key: str | None, fallback):
    """CLI flag > bench.json > env var > hardcoded fallback."""
    val = getattr(args, key, None)
    if val is not None:
        return val
    if key in defaults:
        return defaults[key]
    if env_key and os.getenv(env_key):
        return os.getenv(env_key)
    return fallback


def _resolve_qdevbench_root(args, defaults) -> Path:
    return Path(_resolve(args, defaults, "qdevbench_root", "QDEVBENCH_ROOT", DEFAULT_QDEVBENCH_ROOT))


def _list_tasks(bench_dir: Path) -> list[str]:
    if not bench_dir.exists():
        return []
    out = []
    for d in sorted(bench_dir.iterdir()):
        if d.is_dir() and d.name.startswith("QDB_"):
            if (d / ".data" / "task.json").exists():
                out.append(d.name)
    return out


def cmd_list(args, defaults) -> int:
    qdb_root = _resolve_qdevbench_root(args, defaults)
    bench_dir = qdb_root / f"benchmark_{args.tier}"
    tasks = _list_tasks(bench_dir)
    if not tasks:
        print(f"No tasks found in {bench_dir}", file=sys.stderr)
        return 2
    for t in tasks:
        print(t)
    return 0


def _select_tasks(args, defaults) -> list[str]:
    qdb_root = _resolve_qdevbench_root(args, defaults)
    available = _list_tasks(qdb_root / f"benchmark_{args.tier}")
    if args.tasks_file:
        ids = [l.strip() for l in Path(args.tasks_file).read_text().splitlines() if l.strip()]
    elif args.tasks:
        ids = [t.strip() for t in args.tasks.split(",") if t.strip()]
    else:
        ids = available
    if args.limit:
        ids = ids[: args.limit]
    missing = [t for t in ids if t not in available]
    if missing:
        print(f"Unknown tasks for tier {args.tier}: {missing}", file=sys.stderr)
        sys.exit(2)
    return ids


def cmd_run(args, defaults) -> int:
    qdb_root = _resolve_qdevbench_root(args, defaults)
    runs_root = Path(_resolve(args, defaults, "runs_root", None, DEFAULT_RUNS_ROOT))
    parallel = int(_resolve(args, defaults, "parallel", None, 1))
    timeout_sec = int(_resolve(args, defaults, "timeout_sec", None, 900))
    model = _resolve(args, defaults, "model", "QDEVBOT_MODEL", "default")
    judge_model = _resolve(args, defaults, "judge_model", "QDEVBOT_JUDGE_MODEL", model)

    task_ids = _select_tasks(args, defaults)
    print(f"[bench] running {len(task_ids)} tasks (tier={args.tier}, parallel={parallel})")

    manifest = run_batch(
        task_ids=task_ids,
        tier=args.tier,
        qdevbench_root=qdb_root,
        runs_root=runs_root,
        model=model,
        parallel=parallel,
        timeout_sec=timeout_sec,
        run_id=args.resume,
        resume=bool(args.resume),
    )
    print(f"[bench] run_id={manifest.run_id}")
    s = manifest.to_dict()["summary"]
    print(f"[bench] summary: total={s['total']} smoke_pass={s['smoke_pass']} "
          f"smoke_fail={s['smoke_fail']} error={s['error']} timeout={s['timeout']}")

    if args.grade:
        print("[bench] grading…")
        grade_run(run_dir=runs_root / manifest.run_id, judge_model=judge_model)

    return 0


def cmd_grade(args, defaults) -> int:
    runs_root = Path(_resolve(args, defaults, "runs_root", None, DEFAULT_RUNS_ROOT))
    judge_model = _resolve(args, defaults, "judge_model", "QDEVBOT_JUDGE_MODEL", "gpt-5.2")
    only = [args.task] if args.task else None
    m = grade_run(run_dir=runs_root / args.run_id, judge_model=judge_model, only=only)
    n_ok = sum(1 for t in m.tasks if t.grade and t.grade.get("status") == "ok")
    print(f"[bench] graded {n_ok}/{len(m.tasks)} successfully")
    return 0


def cmd_report(args, defaults) -> int:
    runs_root = Path(_resolve(args, defaults, "runs_root", None, DEFAULT_RUNS_ROOT))
    manifest = Manifest.read(runs_root / args.run_id / "manifest.json")
    print(f"# Run {manifest.run_id}\n")
    print(f"- tier: `{manifest.tier}`")
    print(f"- model: `{manifest.model}`")
    print(f"- parallel: {manifest.parallel}")
    print(f"- started: {manifest.started_at}")
    print(f"- finished: {manifest.finished_at}\n")
    print("| task | status | reward | grade | duration |")
    print("|---|---|---|---|---|")
    for t in manifest.tasks:
        g = "—"
        if t.grade and t.grade.get("status") == "ok":
            g = f"{t.grade['total_score']:.1f}/{t.grade['max_score']:.1f}"
        elif t.grade and t.grade.get("status") in ("error", "skipped"):
            g = t.grade["status"]
        print(f"| {t.task_id} | {t.status} | {t.reward} | {g} | {t.duration_seconds:.0f}s |")
    return 0


def cmd_init(args, defaults) -> int:
    DEFAULT_BENCH_JSON.parent.mkdir(parents=True, exist_ok=True)
    if DEFAULT_BENCH_JSON.exists():
        print(f"{DEFAULT_BENCH_JSON} exists; not overwriting")
        return 0
    DEFAULT_BENCH_JSON.write_text(json.dumps({
        "qdevbench_root": str(DEFAULT_QDEVBENCH_ROOT),
        "judge_model": "gpt-5.2",
        "parallel": 1,
        "timeout_sec": 900,
    }, indent=2))
    print(f"wrote {DEFAULT_BENCH_JSON}")
    return 0


def build_parser() -> argparse.ArgumentParser:
    p = argparse.ArgumentParser(prog="qdevbot-bench", description="qdevBot benchmark harness")
    sub = p.add_subparsers(dest="cmd", required=True)

    common = argparse.ArgumentParser(add_help=False)
    common.add_argument("--qdevbench-root", dest="qdevbench_root")
    common.add_argument("--runs-root", dest="runs_root")

    pl = sub.add_parser("list", parents=[common])
    pl.add_argument("--tier", choices=["silver", "golden"], required=True)
    pl.set_defaults(func=cmd_list)

    pr = sub.add_parser("run", parents=[common])
    pr.add_argument("--tier", choices=["silver", "golden"], required=True)
    pr.add_argument("--tasks", help="comma-separated task ids")
    pr.add_argument("--tasks-file", help="newline-delimited task ids")
    pr.add_argument("--limit", type=int)
    pr.add_argument("--parallel", type=int)
    pr.add_argument("--timeout-sec", dest="timeout_sec", type=int)
    pr.add_argument("--model")
    pr.add_argument("--judge-model", dest="judge_model")
    pr.add_argument("--grade", action="store_true", help="run grader after batch")
    pr.add_argument("--resume", help="run-id of an existing run to resume")
    pr.set_defaults(func=cmd_run)

    pg = sub.add_parser("grade", parents=[common])
    pg.add_argument("run_id")
    pg.add_argument("--task", help="grade only this task id")
    pg.add_argument("--judge-model", dest="judge_model")
    pg.set_defaults(func=cmd_grade)

    pp = sub.add_parser("report", parents=[common])
    pp.add_argument("run_id")
    pp.set_defaults(func=cmd_report)

    pi = sub.add_parser("init")
    pi.set_defaults(func=cmd_init)

    return p


def main(argv: list[str] | None = None) -> int:
    args = build_parser().parse_args(argv)
    defaults = _load_defaults()
    return args.func(args, defaults)


if __name__ == "__main__":
    sys.exit(main())
```

- [ ] **Step 2: Update package `__init__.py`**

Edit `qdevbot/bench/__init__.py`:

```python
"""Systematic benchmark harness for qdevBot.

Public surface:
    run_batch(...)   — orchestrate a batch of qdevbench tasks in Docker
    grade_run(...)   — run qdevbench's LLM grader over a completed batch
"""
from .runner import run_batch
from .grader import grade_run

__all__ = ["run_batch", "grade_run"]
```

Also re-export from `qdevbot/__init__.py` if there's an existing public surface (read it first, only add if convention is to re-export).

- [ ] **Step 3: Reinstall and verify the console script**

Run: `pip install -e qdevbot && qdevbot-bench --help`

Expected: argparse help text listing the five subcommands.

- [ ] **Step 4: Verify `list` works against the real qdevbench checkout**

Run: `qdevbot-bench list --tier silver | head -5`

Expected: at least 5 `QDB_...` ids printed.

- [ ] **Step 5: Commit**

```bash
git add qdevbot/bench/cli.py qdevbot/bench/__init__.py
git commit -m "feat(bench): qdevbot-bench CLI (list/run/grade/report/init)"
```

---

## Task 14: Documentation + manual test plan

**Files:**
- Create: `qdevbot/bench/README.md`
- Create or modify: `manual_test.md`
- Modify: `docker/README.md`
- Modify: `TODO.md`

- [ ] **Step 1: Write the bench README**

Create `qdevbot/bench/README.md`:

```markdown
# qdevbot-bench — systematic benchmark harness

Runs qdevBot against the qdevbench task suites (silver/golden) reproducibly,
with per-run telemetry and decoupled grading.

## Prerequisites

- `qdevbench-sidecar-base:latest` Docker image (built once from the qdevbench
  repo: `docker build -t qdevbench-sidecar-base:latest ~/Documents/GitHub/qdevbench/docker/sidecar-base/`)
- `docker/.env` (copy from `.env.example`, set `ANTHROPIC_API_KEY` /
  `QDEVBOT_MODEL` as needed)
- `OPENAI_API_KEY` exported in your shell when grading (used by qdevbench's
  judge LLM, not by the agent run)
- Local checkout of qdevbench at `~/Documents/GitHub/qdevbench` (or set
  `QDEVBENCH_ROOT`)
- `pip install -e qdevbot` from the qdevBot repo root

## Quick start

```bash
qdevbot-bench init                                          # write defaults
qdevbot-bench list --tier silver                            # show available tasks
qdevbot-bench run --tier silver --tasks QDB_11I1RKMGG       # one task
qdevbot-bench run --tier silver --limit 5 --parallel 2      # five tasks, 2 at a time
qdevbot-bench grade run_2026-04-26_154212_silver            # grade a completed run
qdevbot-bench report run_2026-04-26_154212_silver           # markdown summary
```

## Run output layout

```
~/.qdevbot/bench/runs/<run-id>/
├── manifest.json
├── batch.log
└── tasks/<task-id>/
    ├── instruction.md
    ├── agent_memory.md
    ├── reward.txt
    ├── result.json
    ├── agent.log
    ├── trace.jsonl
    ├── grade.json     (after `bench grade`)
    └── artifacts/     (.db, .png, .ipynb)
```

## Manifest schema

See `qdevbot/bench/manifest.py`. Stable fields:
- `run_id`, `tier`, `model`, `parallel`, `started_at`, `finished_at`
- `qdevbench_root`, `qdevbench_commit`, `qdevbot_commit`
- `tasks: [TaskRow]` where each row has
  `task_id`, `status` (smoke_pass / smoke_fail / error / timeout),
  `reward`, `duration_seconds`, `exit_code`, `db_count`, `png_count`,
  `trace_path`, `grade`.

## Trace schema

JSONL, one event per line. v1 vocabulary: `agent_start`, `agent_end`,
`message_end`, `tool_start`, `tool_end`. Unknown event types are tolerated
by the parser. See `qdevbot/bench/traces.py`.

## Resume

`qdevbot-bench run --tier silver --resume <run-id>` re-runs only tasks
with status `error` or `timeout` (or tasks not yet present in the manifest).
`smoke_pass` and `smoke_fail` rows are kept as-is.

## Configuration precedence

CLI flag > `~/.qdevbot/bench.json` > env vars (`QDEVBENCH_ROOT`,
`QDEVBOT_MODEL`, `QDEVBOT_JUDGE_MODEL`) > built-in defaults.
```

- [ ] **Step 2: Append a Phase 28 section to `docker/README.md`**

Read the current README first, then append a section that points users at
`qdevbot-bench` for batch use, while keeping the existing single-task smoke
instructions intact. (Don't restructure the existing content.)

- [ ] **Step 3: Write the manual test plan**

Create or overwrite `manual_test.md`:

```markdown
# Manual tests — Phase 28 systematic benchmark harness

## Test 1: Phase 27 smoke still passes via run.sh shim
- Precondition: `docker/.env` set, sidecar image present, qdevbench checkout at default path.
- Steps:
  1. `cd docker && ./run.sh`
- Expected: `artifacts/reward.txt` == 1, `artifacts/trace.jsonl` non-empty,
  at least one `.db` or `.png` in `artifacts/`.
- Pass: [ ]

## Test 2: Single-task run via qdevbot-bench
- Precondition: `pip install -e qdevbot` done, prereqs from Test 1.
- Steps:
  1. `qdevbot-bench run --tier silver --tasks QDB_11I1RKMGG`
- Expected: a new `~/.qdevbot/bench/runs/<run-id>/` directory; manifest
  reports `smoke_pass`; `tasks/QDB_11I1RKMGG/trace.jsonl` is non-empty;
  artifacts present.
- Pass: [ ]

## Test 3: Two-task --parallel 2 run
- Precondition: enough RAM for two sidecars (~6 GB headroom).
- Steps:
  1. `qdevbot-bench run --tier silver --tasks QDB_11I1RKMGG,QDB_2LXECTRRD --parallel 2`
  2. While running: `docker compose ls` — expect TWO distinct project names
     starting with `qdevbot-bench-…-s0` and `…-s1`.
- Expected: both tasks complete, no port conflicts, both manifest rows
  populated, both compose projects gone after the run finishes.
- Pass: [ ]

## Test 4: Grading is idempotent
- Precondition: completed run from Test 2 or 3, `OPENAI_API_KEY` exported.
- Steps:
  1. `qdevbot-bench grade <run-id>`
  2. Note the `total_score` of one task.
  3. `qdevbot-bench grade <run-id>` again.
- Expected: second invocation overwrites `grade.json`; manifest row
  `grade.graded_at` is updated.
- Pass: [ ]

## Test 5: --resume re-runs only error/timeout tasks
- Precondition: a manifest with at least one `smoke_pass` and one
  artificially-set `error` row. (To set up: complete a small batch, then
  hand-edit manifest.json to flip one row's status to "error" before
  invoking resume.)
- Steps:
  1. `qdevbot-bench run --tier silver --tasks <id1>,<id2> --resume <run-id>`
- Expected: only the `error` task is re-run; the `smoke_pass` row is kept.
- Pass: [ ]

## Test 6: report renders correctly
- Steps:
  1. `qdevbot-bench report <run-id>`
- Expected: markdown table with one row per task, including grade column.
- Pass: [ ]
```

- [ ] **Step 4: Add Phase 28 entry to TODO.md**

Read the current `TODO.md` first; append a new section under whatever pattern
the file uses (e.g. `## Phase 28 — Systematic benchmark harness` followed by
checkboxed line items mirroring this plan's tasks). Do not modify Phase 27.

- [ ] **Step 5: Commit**

```bash
git add qdevbot/bench/README.md docker/README.md manual_test.md TODO.md
git commit -m "docs(bench): README + manual test plan + TODO entry for Phase 28"
```

---

## Task 15: First green batch + delete obsolete benchmark/ copies

**Files:**
- Delete: `benchmark/silver/QDB_11I1RKMGG/instruction.md`
- Delete: `benchmark/silver/QDB_11I1RKMGG/agent_memory.md`

- [ ] **Step 1: Run a real two-task batch**

Run: `qdevbot-bench run --tier silver --tasks QDB_11I1RKMGG,QDB_2LXECTRRD --parallel 2 --grade`

Expected: both tasks finish, run dir contains manifest with both rows, both
have `grade != null`. This is the integration test that exercises every
component end-to-end. Budget: ~15 min (parallel) including build.

If anything fails, fix in place — do not delete the back-compat copies until
this is green.

- [ ] **Step 2: Delete the now-obsolete committed instruction files**

```bash
git rm benchmark/silver/QDB_11I1RKMGG/instruction.md
git rm benchmark/silver/QDB_11I1RKMGG/agent_memory.md
```

(Do NOT delete the rest of `benchmark/silver/QDB_11I1RKMGG/` yet — `run.sh`'s
back-compat shim still relies on the qdevbench checkout, which is the same
data, but the directory under our repo also serves as a reference. Keep it
for now; a follow-up issue can decide whether to delete the whole tree once
muscle memory shifts.)

- [ ] **Step 3: Re-run `./docker/run.sh` to confirm back-compat still works**

Run: `cd docker && ./run.sh`

Expected: reward=1.

- [ ] **Step 4: Mark TODO entries done**

Edit `TODO.md` to flip the Phase 28 task entries to `[x]`.

- [ ] **Step 5: Commit**

```bash
git add benchmark/silver/QDB_11I1RKMGG TODO.md
git commit -m "chore(bench): drop obsolete committed instruction files; mark Phase 28 done"
```

---

## Self-review notes

Plan covers all spec sections:
- Architecture (3 layers): Tasks 5–6 (Node trace), 7–8 (Docker), 1–4, 9–13 (Python orchestrator + grader).
- Run lifecycle: Tasks 9–11.
- Directory layout / manifest / trace schema: Tasks 2, 3, 14.
- Parallel slot isolation: Tasks 7 (compose env vars), 9 (compose project name), 10 (slot pool).
- Grading subsystem: Task 12.
- Configuration precedence: Task 13 (`_resolve` helper).
- Error handling: Tasks 9 (`_classify`), 10 (worker try/except), 12 (grader try/except).
- Testing: Tasks 2, 3, 4, 5, 9, 10, 11, 12 (unit); Task 14 (`manual_test.md`); Task 15 (real batch).
- Documentation: Task 14.
- Removed/superseded files: Task 8 (run.sh shim), Task 15 (delete instruction files).
