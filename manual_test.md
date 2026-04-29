# Phase 1 — Tool Ergonomics Manual Tests

End-to-end agent flows validating the new patch / multi_patch / read / fs_search / find_files tools. The agent-test skill auto-triggers on this file.

## Setup

```bash
source ~/miniforge3/etc/profile.d/conda.sh && conda activate instrMCPdev
npm install
npx tsc
```

For each test, run: `npx qdevbot -m "<prompt>"` and check the response.

---

### Test 1 — `read` returns line numbers and hash
**Precondition:** repo has `package.json`.
**Prompt:** "Read the first 10 lines of package.json. Tell me the file's hash."
**Expected:** Agent calls `read` with `end_line: 10`. Output contains `"sha256:"` prefix and line numbers like `   1→{`.
**Pass/Fail:** [ ]

---

### Test 2 — `read` next_range_hint
**Precondition:** there's a file >2000 lines (e.g., `package-lock.json`).
**Prompt:** "Read package-lock.json without specifying a range. What does the next_range_hint say?"
**Expected:** Agent's response references `start_line=2001` (or similar continuation hint).
**Pass/Fail:** [ ]

---

### Test 3 — `patch` exact replacement and validation
**Precondition:** repo is clean.
**Prompt:** "In src/tools/read.ts find the literal string 'Read file contents' and change it to 'Read file contents with line ranges'. Then revert it with another patch."
**Expected:** Two successful patches; `git diff` returns empty after the second.
**Pass/Fail:** [ ]

---

### Test 4 — `patch` MULTIPLE_MATCHES error
**Prompt:** "In package.json find the string ':' and replace one occurrence with '!'. Don't use replace_all."
**Expected:** Agent gets `MULTIPLE_MATCHES` error with line numbers, recovers by adding more context or asking for clarification. Does not blindly retry.
**Pass/Fail:** [ ]

---

### Test 5 — `multi_patch` atomic abort
**Prompt:** "Use multi_patch on src/tools/index.ts to do TWO edits: (1) replace 'createReadTool' with 'createReadToolXYZ' and (2) replace 'doesNotExistAnywhere123' with 'foo'. Then check the file is unchanged."
**Expected:** Agent reports `NO_MATCH` from multi_patch, file unchanged (verifiable via git diff).
**Pass/Fail:** [ ]

---

### Test 6 — `fs_search` content mode
**Prompt:** "Use fs_search to find all places in src/ that import from '@mariozechner/pi-agent-core'. Show me the line numbers."
**Expected:** Agent uses `fs_search` (not bash grep), gets content matches with line numbers and the matched lines.
**Pass/Fail:** [ ]

---

### Test 7 — `fs_search` files_with_matches mode
**Prompt:** "Which test files mention 'SnapshotMap'? Use fs_search with files_with_matches mode."
**Expected:** Agent calls fs_search with `output_mode: 'files_with_matches'` and lists test files only.
**Pass/Fail:** [ ]

---

### Test 8 — `find_files` glob
**Prompt:** "List all .test.ts files under tests/."
**Expected:** Agent calls `find_files` with a glob pattern, returns `tests/...` paths only. node_modules excluded.
**Pass/Fail:** [ ]

---

### Test 9 — Whitespace-tolerant patch fallback
**Precondition:** create a temp file `/tmp/wstest.txt` with three lines:
```
function f() {
    return true;
}
```

**Prompt:** "Patch /tmp/wstest.txt — find 'return true;' (no leading whitespace) and replace with 'return false;'. Verify with read."
**Expected:** Patch succeeds via normalized fallback. Resulting file preserves the 4-space indentation: `    return false;`.
**Pass/Fail:** [ ]

---

### Test 10 — Validation hook fires
**Precondition:** repo has `tsc` available; we expect that breaking TS triggers validation failure.
**Prompt:** "Patch src/tools/read.ts: change `import { Type, type Static } from \"typebox\";` to `import { Type, type Static } from \"NONEXISTENT\";`. Then revert."
**Expected:** First patch reports `validation.ok: false` with errors. File still written. Revert succeeds with `validation.ok: true`.
**Pass/Fail:** [ ]
