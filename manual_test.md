# Manual Test Plan — Evolve MVP-1 (bench → issue draft)

Activate env first: `source ~/miniforge3/etc/profile.d/conda.sh && conda activate instrMCPdev`.
Install once so the console script exists: `pip install -e qdevbot/`.

## Test 1: analyze a real bench seed dir
- **Precondition:** at least one `~/.qdevbot/bench/runs/<run>/tasks/<task>/seed-0/` with `trace.jsonl` + `artifacts/agent.log`.
- **Steps:** `qdevbot-evolve analyze --latest`
- **Expected:** prints `evo_..._bench_to_issue: issue_drafted` and a `draft:` path; the file exists and has Observation/Analyze/Recommendation sections and a "Suspected impact" line.
- [ ] Pass / Fail

## Test 2: draft content is faithful
- **Precondition:** Test 1 ran.
- **Steps:** open the printed `issue_draft.md`.
- **Expected:** tool-distribution table totals match the run; any fired pattern appears under Analyze with a pattern→fix candidate under Recommendation; no secret-shaped tokens in the body.
- [ ] Pass / Fail

## Test 3: list + show
- **Steps:** `qdevbot-evolve list` then `qdevbot-evolve show <run_id>`.
- **Expected:** the run appears with status `issue_drafted`; `show` prints the stage line `ingest=ok, rank=ok, analyze=ok, draft=ok` and the draft body.
- [ ] Pass / Fail

## Test 4: error path is recorded
- **Steps:** `qdevbot-evolve analyze --run-dir /tmp/does-not-exist/seed-0`
- **Expected:** exit code 1; stderr names the failure (`trace.jsonl missing`); `qdevbot-evolve show <run_id>` shows `status: error` with `ingest=error`.
- [ ] Pass / Fail

## Test 5: skill shim still works (regression)
- **Steps:** `python .claude/skills/evolve-qdevbot-issue/analyze_run.py --latest --format md`
- **Expected:** prints a valid issue body (Observation/Analyze/Recommendation); behavior matches pre-refactor.
- [ ] Pass / Fail
