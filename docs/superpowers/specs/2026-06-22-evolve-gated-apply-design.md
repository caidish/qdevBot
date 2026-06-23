<!-- Generated 2026-06-22 from a real evolve-module run (bench→issue + issue→PR produced 15 fix PRs #32–46, applied manually) via a grounded design workflow (ground → 3 stance-diverse designs → adversarial critique → synthesis). -->

# Proposal: Gated PR Application ("apply"/"promote") for `qdevbot.evolve`

## Motivation

The evolve module today implements two of three workflow segments end-to-end:

- **bench → issue** (Workflow B): `ingest → rank → analyze → draft` produces an `issue_draft.md`, and `stages/post.py::post_issue` files it on GitHub behind a `--post` gate.
- **issue → PR** (Workflow A): `stages/reproduce.py` then `stages/fix.py::fix_issue` clones a sandbox, runs a coding agent, commits to `evolve/issue-<n>`, optionally validates (tsc/vitest/pytest), and optionally pushes + opens a PR behind layered `--run-agent / --validate / --open-pr` gates.

**The gap: `PR → main` (apply/promote) is entirely manual.** Once `fix` opens a PR, a human must read the artifacts, check CI, decide whether the benchmark actually improved, watch for merge conflicts, and click merge in the right order across a batch. Concrete pain points:

1. **No machine record of the promote decision.** `EvolutionRun` has `pr_url` but no `merged_at` / `merge_commit` — the run's lifecycle dead-ends at `pr_drafted`. `tui/data.py:162` already paints `"pr_merged"`/`"completed"` green, so the terminal state is *anticipated but never produced*.
2. **No enforced re-validation against current `main`.** A PR validated days ago against a stale base may no longer pass; nothing re-checks before merge.
3. **No ordering discipline for a batch.** Enabler PRs (e.g. a shared helper) must merge before dependents, and merging one PR can invalidate another's validation — done by hand today.
4. **The most irreversible side-effect is the *least* gated.** `issue` and `fix` are dry-run-by-default behind explicit flags; the merge to `main` has no equivalent guard at all.
5. **TODO commitments unmet.** "never mutate main directly" (TODO:701), "require validation gates before promote" (TODO:702), and "keep irreversible side-effects behind explicit gating" (TODO:704) all point at an apply stage that does not exist.

**Honest framing of the benchmark reality (governs the whole design).** There is **no graded multi-seed benchmark grader in the evolve module.** The only benchmark entrypoint is `qdevbot.run_e2e()` — a Docker harness returning a single integer `reward ∈ {0,1}` (smoke pass/fail) on a ~1500 s (25-min) timeout. There is no 0–4 graded score, no seed loop, no `bench.grade(pr, seeds=N)`. Any design that gates on "median Δ ≥ +0.5" or a "4.0 ceiling" is gating on infrastructure that does not exist. This proposal therefore makes the benchmark gate **optional and pluggable** and, when present, speaks only the language `run_e2e` actually emits: *smoke pass/fail, flake, timeout.* When no benchmark runner is wired, the benchmark verdict is `UNGRADABLE`, which **blocks to a human** — it is never silently treated as green.

## Design overview

Apply slots in as a fourth Workflow-A stage, mirroring `fix` exactly — the same shape the codebase already uses for every gated side-effect:

```
reproduce ──▶ fix ──▶ [PR drafted: run.pr_url set] ──▶ apply ──▶ [pr_merged]
                                                         ▲
                                                  NEW gated stage
```

Three additions, each a copy of an existing pattern — **no new top-level module, no speculative config surface**:

1. **New stage** `qdevbot/evolve/stages/apply.py::apply_pr(...)` — modeled line-for-line on `stages/post.py::post_issue`: dry-run NEVER touches the gateway; a single side-effect call; an `AlreadyMergedError` duplicate-guard on a new `run.merged_at`; post-then-persist that never loses the merge result; re-redaction at the external boundary; `stages/apply.json` + `"apply"` event written via the same `StageRecord`/`checkpoint` dance as `_write_fix_stage` (fix.py:357).
2. **New gateway method** on `gateways/github.py` — `merge_pr` (+ read-only `pr_checks` / `pr_view`) added to the `GitHubGateway` Protocol (github.py:13), implemented in `GhCliGitHubGateway` via `gh pr merge` / `gh pr checks`, and recorded in `FakeGitHubGateway`. It slots into the existing single-domain-gateway triple (Protocol + real `gh` shell + Fake), exactly like `create_pr`.
3. **New CLI subcommand** `cmd_apply` / `pap = sub.add_parser("apply", ...)` — modeled on `cmd_issue`: default **dry-run** prints the `gh pr merge` command via `shlex.join`; the gateway is constructed ONLY in the side-effect branch through the `_make_github_gateway()` seam (cli.py:29) so tests monkeypatch a `FakeGitHubGateway`. Gating flags are layered like `fix`'s (`--run-agent → --validate → --open-pr`): `--validate-head → --merge → --approve`, deps checked up front returning exit 2 on violation.

This is the smallest design that satisfies the safety contract; everything beyond the MVP gate set is explicitly deferred (see *MVP scope vs later*).

## The apply gates

Gates run in order; the **first** non-pass short-circuits and the stage records a typed verdict + recommendation. A verdict is one of `PASS · NEEDS_REBASE · CHECKS_RED · UNGRADABLE · REAL_REGRESSION · SELF_CERTIFYING · LAYER_HUMAN · ALREADY_MERGED`. Only `PASS` (plus, in MVP, an explicit human `--approve`) reaches `merge_pr`. **Fail-closed is the rule: absence of evidence is never treated as pass.**

| # | Gate | Pass condition | Fail handling |
|---|------|----------------|---------------|
| 0 | **Already-merged guard** | `run.merged_at` is empty (or `--force`) | `ALREADY_MERGED` → exit 3, no gateway call (mirrors `AlreadyPostedError` on `run.pr_url`). |
| 1 | **PR exists & is mergeable** | `run.pr_url` is set **and** persisted (verified against `pr_view`, not just the `FixOutput` dataclass); `pr_view.mergeable == MERGEABLE` | If `pr_url` missing → exit 2 (run never reached `pr_drafted`). If `CONFLICTING`/`BEHIND` → `NEEDS_REBASE`; **MVP does not auto-rebase** — it prints the rebase command and stops (no unattended force-push to a contributor branch). |
| 2 | **CI checks green (fail-closed on absent)** | `pr_checks` returns ≥1 check and **all** are `pass`/`SUCCESS` | Any `fail`/`pending` → `CHECKS_RED`. **Empty or all-`skipped` checks ⇒ `UNGRADABLE`, not green** — absence of CI is treated as not-green. |
| 3 | **Re-validate against current `main`** | A fresh `ValidationRunner.run(workspace, touched_files)` on a sandbox rebased onto current `main` is `.ok` (don't trust the PR's stale validation) | `.ok == False` → `CHECKS_RED` with the failing `GateResult`s. Reuses the existing `validation.py` pattern (tsc+vitest for `.ts`, pytest for `.py`). |
| 4 | **Benchmark verdict (optional/pluggable)** | If a `BenchVerdictRunner` is wired: base and head both produce a `run_e2e` reward and **head reward ≥ base reward** (no 0→0/1→0 smoke regression). If unwired or either run times out: `UNGRADABLE`. | True smoke regression (head=0, base=1, reproducible on one re-run to filter flake) → `REAL_REGRESSION`. `UNGRADABLE` (no runner / timeout / inconclusive flake) → **BLOCK-escalates-to-human, never PASS.** *Noise is spoken in the substrate's own terms — smoke flake/timeout — not invented scalar deltas.* |
| 5 | **Diff-content self-certification guard** | The PR diff touches **no gating file** (allowlist of grader/smoke/`run_e2e`/CI-config paths) | Touches a gating file → `SELF_CERTIFYING` → always human, regardless of gates 2–4. *A change that edits the grader must never self-certify through the gate it modifies.* |
| 6 | **Layer / classification risk routing** | `run.layer == "memory"` (lowest risk) **and** issue `classification` is benign | `run.layer == "architecture"` → `LAYER_HUMAN` (always human). `tools` → human + mandatory gate-3 re-validation. **Note:** `run.layer ∈ {memory, tools, architecture}` only — there is no `harness`/`workspace` layer; "harness" is an issue *classification* (classify.py), so harness-risk is keyed off `classification`, not `layer`. |
| 7 | **Human approval (MVP: always)** | `--approve` flag present | Absent → stage stops at "approved-pending" having printed the full evidence bundle + the `gh pr merge` command. **No unattended auto-merge ships in the MVP.** |

Re-validation (gate 3) and re-bench (gate 4) deliberately run against **current `main`**, not the PR's recorded base, so enabler merges that landed earlier in a batch are reflected.

## PR ordering & enabler dependencies

A batch is applied **enabler-first**. An *enabler* is a PR whose changes other PRs depend on (e.g. a shared helper, a workspace doc both consume). MVP keeps this human-declared and simple:

- `--after <run-id|pr>` (repeatable) records a dependency edge; `apply` refuses to merge a run whose declared predecessors are not yet `merged_at`-stamped (verdict `NEEDS_REBASE` with a "merge X first" recommendation).
- **Merging an enabler invalidates downstream cached evidence.** Because gates 3–4 always run against freshly-pulled `main`, a dependent PR's validation/bench is *recomputed* after its enabler lands — stale numbers are never trusted. This is the one cross-cutting safety property and it falls out of "re-validate vs current main" for free.
- **Topological auto-ordering (`apply-plan`) is deferred** to later — MVP uses explicit `--after` edges, consistent with "no speculative flexibility."

## New schema & gateways

### Schema (`schema.py`)

Add to `EvolutionRun` (schema.py:20), round-tripped by the existing `to_dict`/`from_dict`:

```python
merged_at: str = ""        # ISO timestamp; the already-merged guard (gate 0)
merge_commit: str = ""     # sha returned by gh pr merge
```

Terminal status string `"pr_merged"` (already green in `tui/data.py:162`). No `applied` bool, no `enabler`/`depends_on` schema fields in MVP — dependency edges live in the apply stage's CLI args / `stages/apply.json`, not the run schema (avoids the five-field expansion Design A over-built). `run.layer` is **not** extended in MVP; risk routing keys off the existing enum + issue `classification`.

### Gateway method (`gateways/github.py`) — match the Protocol+Real+Fake triple

```python
class GitHubGateway(Protocol):
    ...
    def pr_view(self, ref: str, cwd: str | None = None) -> dict: ...        # mergeable, base, headRef
    def pr_checks(self, ref: str, cwd: str | None = None) -> list[dict]: ... # [] = absent = not-green
    def merge_pr(self, ref: str, *, method: str = "squash",
                 delete_branch: bool = True, cwd: str | None = None) -> str: ...  # -> merge_commit
```

- `GhCliGitHubGateway` shells `gh pr view --json`, `gh pr checks`, `gh pr merge --squash --delete-branch` — `gh` is shelled **only here**, with the same `timeout` + `FileNotFoundError` handling as `create_pr` (github.py:77). `merge_pr` refuses if the PR's base is not `main`'s expected target, mirroring `create_pr`'s `branch==base` refusal.
- `FakeGitHubGateway` records `merge_pr`/`pr_checks`/`pr_view` calls, returns deterministic fake state (a fake merge SHA, scriptable checks), never shells out — enabling the same monkeypatch testing as today.

### Apply stage doubles

No `BenchmarkVerdictRunner` and no `GateRunner` Protocol are invented for MVP. Gate 3 reuses the existing `ValidationRunner` (+ `FakeValidationRunner`). Gate 4's benchmark is a **thin optional callable** `bench: Callable[..., int] | None = None` (defaults to `None ⇒ UNGRADABLE`); when wired it calls `qdevbot.run_e2e`. A `FakeBenchRunner` for tests is a one-line lambda returning a scripted reward — not a new Protocol surface.

### `ApplyOutput` dataclass (mirror `FixOutput`)

```python
@dataclass
class ApplyOutput:
    status: str            # planned | already_merged | needs_rebase | checks_red
                           # | ungradable | regression | self_certifying | layer_human
                           # | approved_pending | pr_merged | error
    verdict: str           # the typed gate verdict
    merge_commit: str = ""
    recommendation: str = ""   # e.g. "rebase onto main", "recommend revert PR #N"
    stage_path: str = ""       # stages/apply.json
```

## SOP: applying a batch of fix PRs

Runnable end-to-end; every write step is dry-run-inspectable first.

```bash
# 0. Identify the batch (runs that reached pr_drafted with a pr_url)
qdevbot-evolve list --status pr_drafted

# 1. DRY-RUN each PR: runs gates 0-6 read-only, prints the gh pr merge command, never merges.
qdevbot-evolve apply --run-id <RUN> --validate-head        # gate 3 re-validates vs main
#   inspect the printed verdict: PASS / NEEDS_REBASE / CHECKS_RED / UNGRADABLE /
#   REAL_REGRESSION / SELF_CERTIFYING / LAYER_HUMAN

# 2. Resolve NEEDS_REBASE by hand (no auto force-push):
git fetch origin && git rebase origin/main   # in the PR branch, then re-push manually

# 3. Order the batch: declare enabler edges so dependents wait.
qdevbot-evolve apply --run-id <DEPENDENT> --after <ENABLER_RUN> --validate-head   # still dry-run

# 4. Merge the enabler FIRST (deepest gates + explicit human approval):
qdevbot-evolve apply --run-id <ENABLER_RUN> --validate-head --merge --approve
#   gateway constructed only in this branch; merge_pr called once; run.merged_at stamped;
#   stages/apply.json + "apply" event written; status -> pr_merged.

# 5. Re-dry-run dependents — gates 3/4 now recompute against post-enabler main:
qdevbot-evolve apply --run-id <DEPENDENT> --validate-head        # must re-show PASS

# 6. Merge each PASS dependent, enabler-order, with approval:
qdevbot-evolve apply --run-id <DEPENDENT> --validate-head --merge --approve

# 7. Post-merge verification (recommended): re-validate + one smoke bench on fresh main.
git checkout main && git pull && <run validation; optionally qdevbot run_e2e>
#   If broken: apply prints a RECOMMEND-REVERT note with the gh pr revert command.
#   MVP recommends; it does NOT auto-revert.

# 8. Audit the batch:
qdevbot-evolve show --run-id <RUN>     # merged_at, merge_commit, verdict in stages/apply.json
```

## Safety, rollback, audit

- **Never mutate `main` directly** (TODO:701). The *only* write to `main` is `gh pr merge`, which goes through PR machinery — no `git push origin main`, ever. `merge_pr` refuses a non-`main`-targeting base.
- **Irreversible action behind the deepest gate** (TODO:704). Merge requires `--validate-head → --merge → --approve`, deps enforced at `cmd_apply` top (exit 2 on violation), gateway constructed only in the `--merge` branch.
- **Validation/checks-green required before promote** (TODO:702): gates 2 (CI, fail-closed on absent) + 3 (re-validate vs current `main`).
- **Fail-closed everywhere.** Absent CI = not-green. No benchmark runner = `UNGRADABLE` = human. Ungradable/inconclusive **never** encodes as PASS — it blocks and escalates.
- **No unattended auto-merge in MVP.** Even a fully-green PR stops at `approved_pending` without `--approve`.
- **Self-certification guard** (gate 5): a PR touching a grader/smoke/CI file is routed to a human regardless of how green its own gates look.
- **Rollback = revert-as-new-PR.** On post-merge breakage (step 7), apply prints a `gh pr revert` recommendation; MVP does **not** auto-revert (auto-revert is itself an unattended write). No history rewrite.
- **Audit trail.** `stages/apply.json` (verdict, gates, merge_commit) + an `"apply"` event in `events.jsonl` + `merged_at`/`merge_commit` on `run.json`, all redacted at the boundary via the store's existing `redact_secrets`, re-applied at the merge call like post.py's last line of defense.

## MVP scope vs later

**Ships first (minimal cut):**
- `stages/apply.py::apply_pr` with gates 0–7, modeled on `post_issue`.
- `merge_pr` / `pr_checks` / `pr_view` on the `GitHubGateway` triple.
- `cmd_apply` with layered `--validate-head → --merge → --approve`, plus `--run-id`/`--pr`, `--force`, repeatable `--after`. Dry-run default prints the `gh pr merge` command.
- `merged_at`/`merge_commit` schema fields + `"pr_merged"` status.
- Benchmark gate **pluggable, default `None ⇒ UNGRADABLE ⇒ human`** (apply ships *without* a real bench grader).
- Re-validate vs current `main` (gate 3), fail-closed CI (gate 2), self-certification guard (gate 5).

**Layered gating dependencies (mirrors `fix`):**
`--validate-head` (unlocks gate-3 re-validation) → `--merge` (constructs gateway, calls `apply_pr(dry_run=False)`) → `--approve` (the human gate). Each requires the previous; violation → exit 2.

**Deferred (explicitly out of MVP):**
- A real multi-seed graded benchmark runner (does not exist; would be net-new infra — base-vs-head over N≥3 × ~25-min Docker runs is 2.5+ hours/PR and emits only binary reward today).
- Unattended `--auto` merge of a "trivial-verifiable" class.
- `apply-plan` topological auto-ordering of a batch.
- Auto-rebase + force-push of `BEHIND` PRs.
- Auto-revert on post-merge failure (MVP recommends only).
- `--policy {strict,standard,...}` enums, `--approved-by` review introspection, extra exit codes — speculative config the codebase's "simplicity first" guideline warns against.
- Extending `run.layer` beyond `memory|tools|architecture`.

## Mapping to existing TODO items

| TODO (TODO.md "Self-Evolving Module") | How this proposal satisfies it |
|---|---|
| **701** "branch/PR gateway … never mutate main directly" | Apply merges *only* via `gh pr merge` through the PR; `merge_pr` refuses non-`main` base; no direct push to `main`. This is the governing safety principle. |
| **702** "validation gates: reproduction evidence, tsc/vitest, benchmark delta, reviewer summary" | Gate 3 re-runs tsc/vitest/pytest via `ValidationRunner`; gate 2 requires CI green; gate 4 carries the (optional) benchmark verdict; `stages/apply.json` is the reviewer summary. |
| **704** "safety boundaries … max runtime … most irreversible side effect" | Merge sits behind the deepest layered flag + explicit `--approve`, dry-run by default, gateway constructed only in the side-effect branch — consistent with `issue`/`fix`. |
| **719** "Open a GitHub PR from the evolver branch" (done by `fix.py`) | Apply is the natural terminal step *beyond* 719 — promoting the evidence-backed PR. |
| **675** module goal: results "only promoted through GitHub issues/branches/PRs" | Apply **is** the promote step, completing bench→issue→PR→**merged**. |
| `tui/data.py:162` `"pr_merged"`/`"completed"` already green | This stage finally *produces* the anticipated-but-unbuilt terminal status. |