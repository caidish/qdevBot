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

_STRUCTURED_OUTPUT_CONTRACT = """\
## Final response format

Start your final answer with a fenced JSON block and no prose before it:

```json
{
  "summary": "...",
  "measurements": [
    {
      "name": "...",
      "experiment_id": "...",
      "source": "...",
      "n_points": 0,
      "columns": ["..."],
      "units": {"observable": "..."}
    }
  ],
  "results": {
    "task_family": "transport|rmcd|arpes|spectroscopy|imaging|other",
    "observable": "...",
    "units": "...",
    "n_measured_points": 0
  },
  "scope_notes": ["..."]
}
```

Put task-specific numeric fields directly in `results` (for example slopes,
signs, onset temperatures, peak positions, sign counts, zero crossings, or
fit parameters). If a required value is unavailable, use `null` and explain why
in `scope_notes`; do not replace the JSON with qualitative prose.
"""


def with_structured_output_contract(prompt: str) -> str:
    """Append the benchmark final-answer contract to a task prompt."""
    return prompt.rstrip() + "\n\n---\n\n" + _STRUCTURED_OUTPUT_CONTRACT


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

    instr_path.write_text(with_structured_output_contract(prompt))
    mem_path.write_text(_AGENT_MEMORY_TEMPLATE.format(task_id=task_id))
    return instr_path, mem_path
