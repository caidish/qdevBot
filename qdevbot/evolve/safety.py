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
