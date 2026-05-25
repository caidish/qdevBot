---
name: agent-test
description: Use when manual testing is needed after implementation changes, when a test plan exists in manual_test.md, or when the user asks to run manual tests
---

# Agent Test — Automated Manual Test Execution

## Overview

Execute manual tests from `manual_test.md` on behalf of the user. The agent reads, runs, and reports results for every test case.

**Core principle:** Always save manual test plans as `manual_test.md` in the project root. Always execute every test — no skipping.

## When to Use

- After implementation changes that need manual verification
- When `manual_test.md` exists in the project root
- When the user asks to run or verify manual tests
- Before claiming a feature is complete, if manual tests are defined

**Do NOT use when:**
- All verification can be done via automated tests (`vitest`, `pytest`)
- No `manual_test.md` exists and user hasn't asked to create one

## manual_test.md Format

Every manual test plan MUST be saved as `manual_test.md` in the project root. Use this format:

```markdown
# Manual Test Plan

## Test: <descriptive test name>
- **Precondition**: <setup steps or state required>
- **Steps**:
  1. <action to perform>
  2. <next action>
- **Expected**: <what should happen>
- [ ] Pass / Fail
```

## Execution Procedure

### 1. Read

Read `manual_test.md` from the project root. If it does not exist, inform the user and stop.

### 2. Execute Each Test

For each test case, in order:

1. **Set up preconditions** — run setup commands, ensure environment is ready
2. **Execute steps** — run commands, invoke tools, perform actions exactly as described
3. **Verify expected results** — compare actual output against expected
4. **Record result** — mark `[x] Pass` or `[x] Fail`

### 3. Update manual_test.md

After ALL tests are executed, update `manual_test.md` in-place:
- Mark each test `[x] Pass` or `[x] Fail`
- Add `**Actual**:` line under failed tests with observed output
- Append a summary:

```markdown
## Results
- Passed: N / Total
- Failed: N / Total
- Date: YYYY-MM-DD
```

### 4. Archive on All-Pass

If **all** tests passed (0 failures), move `manual_test.md` to the `.arxiv/` folder in the project root:
1. Create `.arxiv/` if it does not exist
2. Move the file: `mv manual_test.md .arxiv/manual_test_<YYYY-MM-DD>.md` (use current date to avoid overwrites)

If any test failed, leave `manual_test.md` in place for re-runs.

### 5. Report

Print a concise summary. Highlight failures with details.

## Rules

- Execute tests **sequentially** in document order
- Run **every** test — never skip
- Do NOT modify test expectations — only fill in results
- If a test requires human-only interaction (e.g., visual inspection), mark `[ ] Skipped (requires human)`
- Use conda environment `instrMCPdev` for Python:
  ```bash
  source ~/miniforge3/etc/profile.d/conda.sh && conda activate instrMCPdev
  ```
- Use `python` not `python3`

## Common Mistakes

| Mistake | Fix |
|---------|-----|
| Skipping a test that "looks obvious" | Run it. Every test. No exceptions. |
| Modifying expected results to match actual | Never change expectations — report the failure |
| Forgetting to update manual_test.md | Always write results back to the file |
| Running tests out of order | Sequential execution only — preconditions may depend on prior tests |
