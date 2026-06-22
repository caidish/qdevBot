"""Secret redaction applied before any evolver write or post."""
from __future__ import annotations

import os
import re
from typing import Optional

_REDACTED = "[REDACTED]"

# Conservative token-shape patterns. Each must be specific enough not to match
# ordinary prose. Order does not matter; all are applied. The `sk-` pattern
# includes `-`/`_` so it also catches modern OpenAI keys (sk-proj-…, sk-svcacct-…).
_TOKEN_PATTERNS = [
    re.compile(r"sk-[A-Za-z0-9_-]{20,}"),              # OpenAI (incl. sk-ant-, sk-proj-, sk-svcacct-)
    re.compile(r"ghp_[A-Za-z0-9]{20,}"),               # GitHub PAT
    re.compile(r"gho_[A-Za-z0-9]{20,}"),               # GitHub OAuth
    re.compile(r"AIza[A-Za-z0-9_-]{20,}"),             # Google API key
    re.compile(r"Bearer\s+[A-Za-z0-9._\-+/]{20,}={0,2}"),  # Bearer tokens (base64url + base64 padding)
]

# Env var name suffixes whose VALUES are treated as secrets to scrub.
_SENSITIVE_ENV_SUFFIXES = ("_API_KEY", "_TOKEN", "_SECRET", "_KEY")


def env_secret_values() -> list[str]:
    """Live values of env vars whose names look secret (defense beyond token shapes)."""
    out: list[str] = []
    for name, value in os.environ.items():
        if value and len(value) >= 8 and any(
            name.upper().endswith(suffix) for suffix in _SENSITIVE_ENV_SUFFIXES
        ):
            out.append(value)
    return out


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
