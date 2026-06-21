"""Issue classification: heuristic label/keyword-based classifier."""
from __future__ import annotations


# Label-to-category mapping (exact matches after lowercasing)
_LABEL_MAP = {
    "bug": "bug",
    "feature": "feature",
    "enhancement": "feature",
    "harness": "harness",
    "duplicate": "duplicate",
    "invalid": "invalid",
}

# Keyword patterns: ordered list of (keywords, category)
# More-specific / domain categories come first so they win over generic ones.
_KEYWORD_PATTERNS = [
    (["harness", "grader", "sidecar", "docker"], "harness"),
    (["duplicate", "dupe"], "duplicate"),
    (["invalid", "wontfix"], "invalid"),
    (["reproduce", "error", "traceback", "crash", "fail"], "bug"),
    (["feature", "add support", "would be nice", "request"], "feature"),
]


def classify_issue(issue: dict) -> str:
    """Classify issue into one of: bug, feature, harness, duplicate, unclear, invalid.

    Heuristic: labels first, then keyword scan of title+body.
    """
    # 1. Label priority
    for label in issue.get("labels", []):
        normalized = label.lower() if isinstance(label, str) else ""
        if normalized in _LABEL_MAP:
            return _LABEL_MAP[normalized]

    # 2. Keyword scan
    text = (issue.get("title", "") + " " + issue.get("body", "")).lower()
    for keywords, category in _KEYWORD_PATTERNS:
        if any(kw in text for kw in keywords):
            return category

    return "unclear"
