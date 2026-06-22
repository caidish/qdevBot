"""Label computation for evolution runs."""
from __future__ import annotations

import json
from pathlib import Path

BUCKET_LABELS: dict[str, str] = {
    "harness_defect": "harness",
    "qdevbot_defect": "bug",
    "flaky_env": "flaky-env",
    "task_data_issue": "task-data",
    "unknown": "needs-triage",
}

_DEFAULT_BUCKET_LABEL = "needs-triage"
_BASE_LABELS = ["evolving", "benchmark"]


def compute_labels(store, run) -> list[str]:
    """Return labels for a run: base labels + bucket label from rank.json.

    Falls back to 'needs-triage' if rank.json is missing or unreadable.
    De-duplicates while preserving order.
    """
    rank_path: Path = store.run_dir(run.run_id) / "stages" / "rank.json"
    bucket_label = _DEFAULT_BUCKET_LABEL
    try:
        data = json.loads(rank_path.read_text())
        primary_bucket = data.get("primary_bucket", "unknown")
        bucket_label = BUCKET_LABELS.get(primary_bucket, _DEFAULT_BUCKET_LABEL)
    except (FileNotFoundError, json.JSONDecodeError, OSError):
        pass

    seen: set[str] = set()
    result: list[str] = []
    for lbl in [*_BASE_LABELS, bucket_label]:
        if lbl not in seen:
            seen.add(lbl)
            result.append(lbl)
    return result
