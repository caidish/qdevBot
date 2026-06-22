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
