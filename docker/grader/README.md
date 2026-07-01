# docker/grader — sandboxed agentic grader

An alternative grading backend that runs an **agentic** judge (codex /
`gpt-5.5-high`) inside a Docker sandbox. Unlike the default single-shot LLM
judge, this grader is handed the **reference measurement data** and can run
python to *verify* the agent's physics claims before scoring — closing the
structural blind spot behind the unstable deepseek grades on QDB_XUZ7TT87U
(issue #51).

## How it works

```
host (qdevbot/bench/codex_grader.py)            docker (qdevbot-grader:latest)
─────────────────────────────────────          ──────────────────────────────
_prepare_grade_dir()                            grade.sh:
  task.json     (rubric + reference answer)  →    codex exec
  response.txt  (the agent answer to grade)  →      --dangerously-bypass-approvals-and-sandbox
  data/         (reference CSVs)             →      -C /grade  -m gpt-5.5
  summary/      (execution trace, optional)  →      --output-schema schema.json
  out/                                       →      -o out/last_message.json
docker run -v <dir>:/grade                        (codex reads task.json + response.txt,
            -v ~/.codex/auth.json:ro               loads data/*.csv with pandas, applies
_parse_codex_verdict(out/last_message.json)        the rubric, writes {score, reasoning})
  → grade.json  (canonical schema)
```

The container reads the model API key from the host's `~/.codex/auth.json`
(mounted read-only into `CODEX_HOME`); **no key is baked into the image** and
the host wrapper never handles it. `config.toml` points codex at the same
physcai relay the agent uses (`crs` provider, `wire_api="responses"`).

## Files

- `Dockerfile` — `node:22-slim` + codex CLI (pinned) + python3/numpy/pandas.
- `config.toml` — codex provider config (physcai `crs`, model `gpt-5.5`, reasoning `high`).
- `schema.json` — JSON Schema forcing codex's final message to `{score, reasoning}`.
- `GRADE_PROMPT.md` — the grading instructions (read the rubric, verify against the CSV, score).
- `grade.sh` — entrypoint; runs `codex exec` over `/grade`, captures the verdict.

## Build & use

```bash
docker build -f docker/grader/Dockerfile -t qdevbot-grader:latest .
qdevbot-bench grade <run-id> --grader codex
```

Per-grade env knobs (set on the host; the wrapper forwards model/effort):
`QDEVBOT_GRADER_MODEL` (default `gpt-5.5`), `QDEVBOT_GRADER_EFFORT` (default
`high`), `QDEVBOT_GRADER_TIMEOUT_SEC` (default 600). One grade ≈ 3–4 min at
`gpt-5.5` high.
