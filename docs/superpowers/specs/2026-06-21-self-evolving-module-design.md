# Self-Evolving Module — Design Spec

- **Status:** Draft (MVP-0 architecture)
- **Date:** 2026-06-21
- **Builds on:** `qdevbot/bench/` (Phase 28 / Phases 5–7), `.claude/skills/evolve-qdevbot-issue/`, `src/planning/` (standalone-module pattern), the `AI-skill` codex/claude/gemini shell-out skills.
- **Scope of this doc:** MVP-0 only — the module-wide architecture, the `EvolutionRun` run schema, the safety policy, and the frontend wireframe. Each later MVP gets its own focused spec → plan → implementation cycle.

## Goal

Build a local-first **evolver** that turns evidence from qdevBot's own benchmark runs (and, later, GitHub issues) into reviewable improvements. It copies the current repo into an isolated sandbox, lets coding agents (Codex, Claude Code) implement and validate changes, and only promotes evidence-backed results through GitHub issues, branches, and PRs. It never mutates `main` directly.

## Non-goals

- No GitHub Actions / hosted workflow engine for the MVP — local CLI only.
- No web UI — a standalone terminal dashboard only.
- No automatic merging — the human reviews every PR.
- This doc does not implement any MVP; it is the architecture the implementation specs will reference.

## Decisions made during brainstorming

| Question | Choice |
| --- | --- |
| First deliverable | MVP-0 architecture doc only (this file); MVP-1 gets its own spec next |
| Runtime / placement | Python, in `qdevbot/evolve/`; TUI via Textual/Rich |
| Existing analyzer | **Absorb** `analyze_run.py` into the module as a library; the skill becomes a thin CLI shim |
| Core architecture | Stages + thin orchestrator with per-stage run-dir checkpointing; sandbox / coding-agent / gh-git as injected gateways |
| First workflow | Workflow B (bench-run → GitHub issue) |
| Orchestrator runtime | Local CLI first; no GitHub Actions |
| Sandbox strategy | Local `git clone` of the current repo into an isolated run dir |
| Coding-agent boundary | Shell out to Codex / Claude Code CLIs behind one `CodingAgentRunner` interface; Codex first |
| State store | Filesystem-first run dirs with JSON / JSONL metadata + captured artifacts |
| Frontend | Standalone lightweight TUI, separate from the main qdevBot Ink TUI |

## Architecture overview

The evolver core is a set of small, independently-testable **stage** functions wired by a thin **orchestrator** that persists state to a run directory *after each stage*. A workflow is just an ordered list of stages; the per-stage checkpoint makes any run resumable from its last good stage (which is also what the TUI's "retry from checkpoint" control needs). External effects — sandboxing, coding agents, GitHub — are **injected gateways**, so unit tests run with fakes and never touch real `git`, `gh`, or `codex`.

This mirrors the existing `qdevbot/bench/` decomposition (runner / manifest / grader / compare) and the `createPlanningSystem()` facade idea in `src/planning/`.

### Module layout

`qdevbot/evolve/` uses light nesting — a deliberate, mild departure from `bench/`'s flatness, justified by ~20 files falling into three clear groups (stages, gateways, tui):

```
qdevbot/evolve/
├── __init__.py         # facade: create_evolver(), public exports
├── schema.py           # EvolutionRun, StageRecord, StageOutput dataclasses + JSON (de)serialize
├── store.py            # EvolutionStore: run-dir creation, checkpoint I/O, events.jsonl append
├── orchestrator.py     # runs an ordered stage list, checkpoints after each, resume
├── patterns.py         # absorbed pattern library (5 detectors + pattern→fix map)
├── safety.py           # redaction, command allow/denylist, runtime/cost caps, network policy
├── cli.py              # qdevbot-evolve CLI (analyze, issue, reproduce, fix, list, show)
├── stages/
│   ├── __init__.py
│   ├── ingest.py       # normalize a bench run dir → RunBundle
│   ├── rank.py         # rank failures by impact
│   ├── analyze.py      # absorbed analyzer: tool distribution, milestones, pattern detection
│   ├── confirm.py      # minimal-repro confirmation for suspected harness bugs
│   ├── draft.py        # issue/PR body (Observation / Analyze / Recommendation)
│   ├── reproduce.py    # Workflow A: reproduce in sandbox → issue_absent | issue_reproduced
│   ├── fix.py          # Workflow A: coding-agent implements the minimum fix
│   └── validate.py     # tsc / vitest / bench-delta / review gates
├── gateways/
│   ├── __init__.py
│   ├── coding_agent.py # CodingAgentRunner protocol + CodexRunner, ClaudeCodeRunner
│   ├── sandbox.py      # Sandbox: git clone, deps, teardown
│   └── github.py       # GitHubGateway: gh issue/pr create, labels, comments
├── tui/
│   ├── __init__.py
│   ├── app.py          # EvolveDashboard Textual App
│   ├── widgets.py      # run list, detail pane, diff/evidence viewer
│   └── state.py        # poll/refresh the run store
└── README.md
```

The existing `analyze_run.py` is refactored so its logic lives in `patterns.py` + `stages/analyze.py` + `stages/draft.py`; `.claude/skills/evolve-qdevbot-issue/analyze_run.py` becomes a thin CLI shim that imports the module (one source of truth for the pattern library going forward).

## Component: schema (`schema.py`)

The `EvolutionRun` is the canonical run record. `run.json` is rewritten after every stage and *is* the checkpoint (mirrors how `bench/manifest.py` rewrites `manifest.json` after each task).

```python
@dataclass
class EvolutionRun:
    run_id: str            # evo_YYYY-MM-DD_HHMMSS_<workflow>
    workflow: str          # "bench_to_issue" | "issue_to_pr"
    input_kind: str        # "bench_run" | "github_issue"
    input_ref: str         # bench run-dir path, or issue number / URL
    repo_commit: str | None # qdevBot HEAD at run start
    layer: str | None      # "memory" | "tools" | "architecture" (declared evolution layer)
    sandbox_path: str | None # local clone dir (Workflow A only)
    branch: str | None     # evolver branch name; never "main"
    agent: str | None      # "codex" | "claude-code"
    status: str            # see status enum below
    stages: list[StageRecord]
    artifacts: list[str]   # run-relative paths to captured evidence
    score_delta: float | None # benchmark mean delta when applicable
    issue_url: str | None
    pr_url: str | None
    started_at: str        # ISO8601 Z
    finished_at: str | None
    note: str | None

@dataclass
class StageRecord:
    name: str              # "ingest" | "rank" | "analyze" | ...
    status: str            # "ok" | "skipped" | "error"
    started_at: str
    finished_at: str | None
    output_path: str | None # run-relative path to this stage's JSON checkpoint
    error: str | None
```

**Status enum:** `pending` · `running` · `issue_drafted` · `issue_posted` · `issue_absent` · `issue_reproduced` · `issue_fixed` · `pr_drafted` · `rejected` · `error`. The three non-success terminals are distinct: `issue_absent` is the Workflow-A result "reproduced as not-present, with evidence"; `rejected` is a clean refusal to proceed (malformed input, policy violation, gate that can't be satisfied) with a report and no GitHub side effects; `error` is an unexpected exception (the run is resumable from the failed stage).

### Run-dir layout

`~/.qdevbot/evolve/runs/<run_id>/`:

```
evo_2026-06-21_103500_bench_to_issue/
├── run.json            # EvolutionRun (checkpoint, rewritten per stage)
├── events.jsonl        # append-only stage/event log
├── stages/             # ingest.json, rank.json, analyze.json, confirm.json, draft.json
├── issue_draft.md      # MVP-1 terminal output (local, no GitHub)
├── sandbox/            # Workflow A: git clone of the repo
├── transcripts/        # coding-agent logs (codex / claude)
└── artifacts/          # trace excerpts, diffs, validation logs, bench reports
```

## Component: store (`store.py`)

`EvolutionStore` owns the run directory. Responsibilities: create a run dir from a fresh `EvolutionRun`; write a stage's `StageOutput` JSON to `stages/<name>.json`; rewrite `run.json` after each stage; append a line to `events.jsonl`; load an existing run for resume; list all runs (for the TUI and `cli list`). No business logic — pure persistence.

## Component: orchestrator (`orchestrator.py`)

The orchestrator runs an ordered list of stages for a workflow. Each stage:

```python
def stage(ctx: EvolutionContext, prev: StageOutput | None) -> StageOutput
# ctx = { run, store, gateways, config, safety }
```

A stage reads the prior checkpoint (`prev`) and the run dir, does its work, and returns a `StageOutput` the orchestrator persists. On exception, the orchestrator records `StageRecord(status="error")`, sets the run `status="error"`, and stops — the run is resumable from that stage. **Resume** = load `run.json`, find the last `ok` stage, continue from the next one. Cost/runtime caps are enforced between stages (orchestrator aborts on breach).

## Component: workflows

A workflow is an ordered stage list. The orchestrator is workflow-agnostic.

### Workflow B — `bench_to_issue` (first path; MVP 1–2)

```
ingest → rank → analyze → confirm(optional) → draft → [post]
```

- **ingest** — normalize a bench run dir (`manifest.json`, `trace.jsonl`, `grade.json`, `artifacts/`) into a `RunBundle`.
- **rank** — order failures by impact: harness defect / qdevBot defect / flaky env / task-data issue / unknown.
- **analyze** — the absorbed analyzer: tool distribution, milestones, the 5 pattern detectors.
- **confirm** — optional minimal-repro command for a suspected *harness* bug.
- **draft** — build issue title + `Observation` / `Analyze` / `Recommendation` body; write `issue_draft.md`. **MVP-1 terminal: `issue_drafted`.**
- **post** — `gh issue create` with labels `evolving` / `benchmark` / `harness` + artifact links. **MVP-2 terminal: `issue_posted`.**

### Workflow A — `issue_to_pr` (later; MVP 3–4)

```
fetch_issue → classify → reproduce → [reject → issue_absent]
                                   └→ fix → validate → open_pr
```

- **fetch_issue / classify** — pull issue body, labels, comments, linked PRs; classify type (real bug / feature / harness bug / duplicate / unclear / invalid).
- **reproduce** — run reproduction in the sandbox. **MVP-3 terminal: `issue_absent` (rejection report with commands + evidence) or `issue_reproduced`** (Codex only).
- **fix → validate → open_pr** — coding agent implements the minimum fix on the sandbox branch; validation gates run; gateway opens a PR. **MVP-4 terminal: `issue_fixed` + `pr_drafted`** (Codex **or** Claude Code via the same runner).

## Component: gateways

All injected so unit tests use fakes; no real `git` / `gh` / `codex` in unit tests.

### `CodingAgentRunner` (the shared shell-out boundary, Codex first)

```python
class CodingAgentRunner(Protocol):
    name: str
    def run(self, task: "AgentTask") -> "AgentRunResult": ...

@dataclass
class AgentTask:
    prompt: str
    workspace: Path            # sandbox dir
    allowed_tools: list[str] | None
    timeout_sec: int
    budget_usd: float | None
    env: dict[str, str]

@dataclass
class AgentRunResult:
    exit_code: int
    transcript_path: Path
    diff: str | None           # git diff produced in workspace
    status: str                # "ok" | "timeout" | "error"
```

- **CodexRunner** — `codex exec` non-interactive; sandbox/approval flags; JSON/log capture.
- **ClaudeCodeRunner** — `claude -p` print mode; `--output-format`, `--allowed-tools` / `--disallowed-tools`, permission mode.

Both follow the conventions already used by the `AI-skill` codex/claude/gemini skills.

### `Sandbox`

```python
class Sandbox:
    def create(self, repo_root: Path, commit: str | None) -> Path   # git clone --local into run dir
    def install_deps(self, mode: str) -> None                       # "npm+pip" | "skip" | "reuse"
    def teardown(self, keep: bool) -> None
```

### `GitHubGateway`

```python
class GitHubGateway:
    def create_issue(self, title: str, body: str, labels: list[str]) -> str   # gh issue create
    def create_pr(self, branch: str, title: str, body: str, labels: list[str]) -> str
    def comment(self, target: str, body: str) -> None
```

## Component: validation gates (`stages/validate.py`)

For Workflow A fixes; ordered cheap→expensive, short-circuit on the first failure:

1. **Reproduction evidence** captured (the before-fix failure signal exists).
2. **`npx tsc --noEmit`** clean.
3. **Targeted vitest subset** (touched files) → then the fuller suite.
4. **`qdevbot-bench` delta** when the change plausibly affects scores.
5. **Codex review** of the diff (reuses `review_prompt.md`).

A run reaches `issue_fixed` / `pr_drafted` only if gates 1–3 (+5) pass; the bench delta (gate 4) is attached to the PR when run.

## Component: safety policy (`safety.py`)

- **Secret redaction** — scrub API keys/tokens (regex + live env-value match) from transcripts *and* issue/PR bodies before any write or post.
- **Command allow/denylist** — deny `git push --force`, writes outside the sandbox, `rm -rf` outside the run dir; allow `npm` / `pytest` / `tsc` / non-destructive `git` / `gh` (read + create only).
- **Caps** — `max_runtime_sec` + `max_cost_usd` per run, passed to the runner; orchestrator aborts on breach.
- **Never mutate `main`** — the gateway refuses push/PR to the default branch; all work happens on `evolve/*` branches.
- **Deterministic teardown** — sandbox removed on success unless `--keep`; always removed on rejection.

## Component: evolution-target policy

Every run declares `layer ∈ {memory, tools, architecture}` and records a one-line justification that it is the *smallest sufficient change*. Preference order **memory < tools < architecture**. Architecture changes require gates 3 + 4 (fuller suite + bench delta). Enforced as a required field plus an orchestrator check that records the justification in the run.

## Component: standalone TUI (`tui/`)

A Textual app, separate from qdevBot's Ink TUI. Read-mostly — observability and run control, not editing. It polls the run store (`run.json` per dir).

```
┌─ qdevBot Evolver ──────────────────────────────── 3 runs · 1 active ─┐
│ ID                    WORKFLOW        INPUT        AGENT  STATUS    Δ  │
│ ▸ evo_..103500_b2i    bench→issue     run_..silver  —     drafted   ·  │
│   evo_..094210_i2pr   issue→PR        #42          codex  fixed   +0.3 │
│   evo_..081500_b2i    bench→issue     run_..silver  —     posted    ·  │
├─ detail: evo_..094210_i2pr  (issue #42) ─────────────────────────────┤
│ timeline   ✓fetch ✓classify ✓reproduce ✓fix ✓validate ⏵open_pr       │
│ repro      reproduced: tsc error in src/mcp/adapter.ts:88            │
│ validate   tsc ✓  vitest 12/12 ✓  bench Δ +0.31  codex-review ✓      │
│ artifacts  diff.patch · validation.log · compare.md                  │
├──────────────────────────────────────────────────────────────────────┤
│ [i] issue run  [b] bench-analysis  [c] cancel  [r] retry  [d] diff   │
└──────────────────────────────────────────────────────────────────────┘
```

Run list (id, workflow, input, agent, status, score Δ, issue/PR, elapsed) + detail pane (stage timeline, reproduction result, coding iterations, validation commands, benchmark comparison, artifacts) + a diff/evidence viewer. Controls: start an issue run, start a bench-analysis run, cancel a run, retry from a checkpoint.

## Data flow (Workflow B, MVP 1)

```
bench run dir ──► ingest ──► RunBundle
                    │
                    ▼
                  rank ──► ranked failures (impact buckets)
                    │
                    ▼
                 analyze ──► tool distribution + milestones + patterns
                    │
                    ▼
                 confirm? ──► minimal-repro result (optional)
                    │
                    ▼
                  draft ──► issue_draft.md   (status: issue_drafted)
                    │
                    ▼ (MVP 2)
                  post  ──► gh issue + labels + artifact links (status: issue_posted)
```

`run.json` is rewritten after each box; `events.jsonl` gets one line per box.

## Failure handling

| Mode | Where caught | What happens |
| --- | --- | --- |
| Stage raises | orchestrator | `StageRecord(error)`, run `status="error"`, resumable from that stage |
| Cost/runtime cap breached | orchestrator (between stages) | run aborted, status `error`, partial artifacts kept |
| Bench run dir malformed | `ingest` | rejection with the missing-file list; no GitHub side effects |
| Issue cannot be reproduced | `reproduce` | `issue_absent` rejection report (commands + evidence) |
| Validation gate fails | `validate` | run stops before `open_pr`; failing gate + log captured |
| Coding agent times out | gateway → `fix`/`reproduce` | `AgentRunResult(status="timeout")`; stage records it, run resumable |
| `gh`/`git` push to `main` attempted | `GitHubGateway` / `safety` | refused; run errors with a clear message |
| Secret detected in body/transcript | `safety` redaction | redacted before any write/post |

## Test plan

- **Unit:** schema round-trip; `EvolutionStore` checkpoint + resume; each stage against fixture run dirs; the ported pattern detectors (parity with `analyze_run.py`); safety redaction + denylist; gateway fakes (Codex/Claude/gh/sandbox).
- **Integration:** Workflow B end-to-end on a fixture bench run → `issue_draft.md`; orchestrator resume after an injected stage failure.
- **Manual** (`manual_test.md`): real bench run → draft → (MVP 2) posted issue; later MVP-3 Codex reproduce.

## MVP sequencing

| MVP | Deliverable |
| --- | --- |
| 0 | This design doc (interfaces, run schema, safety policy, frontend wireframe) |
| 1 | Bench-run analyzer ingests a run dir → local `issue_draft.md` with evidence |
| 2 | Files a GitHub issue with labels + artifact links |
| 3 | Local git-clone sandbox + single-agent Codex reproducer → `issue_absent` / `issue_reproduced` |
| 4 | Reproducer implements a fix, validates, branches, drafts a PR; Codex **and** Claude Code via the same runner |
| 5 | Standalone Textual dashboard for run status, artifacts, PRs, bench deltas |

Each of MVP 1–5 gets its own spec → plan → implementation cycle referencing this architecture.

## Open questions for follow-up (deferred past MVP-0)

- Sandbox dependency strategy default (`npm+pip` fresh install vs `reuse` a warm cache) — measure install time before fixing the default.
- Whether the evolver should *produce* bench runs (call `qdevbot-bench`) for score deltas inline, or always consume pre-existing run dirs — decide in the MVP-4 spec when gate 4 lands.
- Concurrency: one evolution run at a time vs a small pool — defer until the TUI (MVP 5) needs it.
