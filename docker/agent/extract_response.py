#!/usr/bin/env python3
"""Recover the agent's final answer from a qdevbot agent.log.

The log interleaves entrypoint lines, ``[tool:start]`` lines, and the CLI's
final JSON envelope (``{ "status": ..., "response": "...", "tool_calls": [...] }``),
pretty-printed at column 0. This script returns the ``response`` value of the
last such envelope so the smoke gate can treat a substantial text answer as
evidence of work worth grading (issue #14). Prints nothing if none is found.

Standalone by design: the agent container has python3 but not the qdevbot
package, so this imports only the stdlib.
"""
from __future__ import annotations

import json
import sys


def extract_response(text: str) -> str:
    """Return the ``response`` field of the last JSON envelope in ``text``.

    Envelopes are pretty-printed JSON objects whose opening brace is alone on
    its own line at column 0. We decode from each such line with
    ``raw_decode`` so trailing non-JSON log lines after the envelope are
    ignored. Returns "" when no envelope carries a ``response`` key.
    """
    lines = text.splitlines(keepends=True)
    decoder = json.JSONDecoder()
    result = ""
    offset = 0
    for line in lines:
        if line.strip() == "{":
            try:
                obj, _ = decoder.raw_decode(text[offset:])
            except json.JSONDecodeError:
                obj = None
            if isinstance(obj, dict) and "response" in obj:
                result = str(obj["response"])
        offset += len(line)
    return result


if __name__ == "__main__":
    path = sys.argv[1] if len(sys.argv) > 1 else "/dev/stdin"
    with open(path, encoding="utf-8") as fh:
        sys.stdout.write(extract_response(fh.read()))
