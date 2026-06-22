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
