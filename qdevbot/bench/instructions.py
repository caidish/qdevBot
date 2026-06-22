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
- Save measurement runs as `.db` files (qcodes Database) into
  `/app/task/Databases/`. The sidecar mirrors them into `/app/artifacts/`
  automatically, so smoke-pass detection still works and you can read them
  back via the `database_*` tools. Do NOT save directly into
  `/app/artifacts/`; database tools will refuse those paths.
- If a database verification step (`database_get_database_stats`,
  `database_list_experiments`) fails after a successful sweep, do NOT loop on
  it. Synthesize your scientific answer from the values you already observed
  during the sweep and submit.
- When producing 2D maps (e.g. `R_xx(E, ν)`), save the rendered figure as a
  `.png` into the artifacts directory.
- The instrMCP sidecar is reachable as the `instrmcp` MCP server. Use the
  `instrmcp` tool with operations `status`, `search`, `describe`, `call`.
- If a measurement returns non-finite or clearly spurious values, mask or
  exclude them in your interpretation; do not treat overflow as physical.
- The prompt may include background physics, expected magnitudes, instrument
  geometry, or implied conclusions as scenario context.
  Treat that as setup, not as the answer. Before writing your final response,
  you MUST execute at least one notebook cell that opens the actual data via
  the device's `_data` attribute, `qcodes_get_parameter_values` returning real
  arrays, or a fresh MeasureIt sweep, and compute the quantity the prompt asks
  about. If the prompt seems to already give you the answer, verify it from the
  data instead of repeating it.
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
