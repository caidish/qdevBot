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


def test_instruction_includes_structured_output_contract(tmp_path: Path):
    task_dir = tmp_path / "task"
    (task_dir / ".data").mkdir(parents=True)
    (task_dir / ".data" / "task.json").write_text(json.dumps({
        "id": "QDB-Q8WXFE78J",
        "prompt": "Analyze angular dependence.",
    }))
    out = tmp_path / "scratch"
    generate_instruction_files(task_dir, out)

    instr = (out / "instruction.md").read_text()
    assert "Start your final answer with a fenced JSON block" in instr
    assert '"summary"' in instr
    assert '"measurements"' in instr
    assert '"results"' in instr
    assert '"scope_notes"' in instr
    assert '"n_measured_points"' in instr
