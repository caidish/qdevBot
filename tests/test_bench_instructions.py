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


def test_agent_memory_requires_data_grounded_computation(tmp_path: Path):
    task_dir = tmp_path / "task"
    (task_dir / ".data").mkdir(parents=True)
    (task_dir / ".data" / "task.json").write_text(json.dumps({
        "id": "QDB-Q8WXFE78J",
        "prompt": "The expected efficiency is xi ~ 0.06. Verify it.",
    }))
    out = tmp_path / "scratch"
    generate_instruction_files(task_dir, out)
    mem = (out / "agent_memory.md").read_text()
    assert "Treat that as setup, not as the answer" in mem
    assert "MUST execute at least one notebook cell" in mem
    assert "device's `_data`" in mem
    assert "`qcodes_get_parameter_values`" in mem

def test_agent_memory_uses_database_whitelist_and_verification_fallback(tmp_path: Path):
    task_dir = tmp_path / "task"
    (task_dir / ".data").mkdir(parents=True)
    (task_dir / ".data" / "task.json").write_text(json.dumps({
        "id": "QDB-M9YLYEVUV",
        "prompt": "Measure HS_gap versus temperature.",
    }))
    out = tmp_path / "scratch"
    generate_instruction_files(task_dir, out)

    mem = (out / "agent_memory.md").read_text()
    assert "/app/task/Databases/" in mem
    assert "Do NOT save directly into\n  `/app/artifacts/`" in mem
    assert "database_get_database_stats" in mem
    assert "Synthesize your scientific answer" in mem


def test_missing_task_json_raises(tmp_path: Path):
    import pytest
    with pytest.raises(FileNotFoundError):
        generate_instruction_files(tmp_path / "missing", tmp_path / "out")
