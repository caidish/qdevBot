# research.md — ForgeCode teardown & qdevBot improvement plan

Date: 2026-04-24
Scope: distill what ForgeCode does well on Terminal-Bench 2, decide what's worth porting to qdevBot.

## TL;DR

- qdevBot is already more than a thin wrapper: domain MCP, memory, planning/todos, background tasks, subagents, compaction, TUI, RPC, qdevbench Docker integration.
- ForgeCode's TB2 edge is **harness engineering**, not clever prompting: stronger tool ergonomics, role-specialized agents, parallel delegation, semantic code search, safer patching, verification loops, failure recovery.
- qdevBot's likely bottleneck on generic terminal tasks is **thin Pi-Agent file/shell tooling**, not its quantum-domain logic.
- Direction: keep quantum specialization, add a "coding/benchmark workbench" layer next to it. Start with tool ergonomics (patch / search / richer read) — biggest TB2 win per effort.

## 1. What ForgeCode does better

All file refs are inside `.ref_forgecode/`.

- **Agent roles are first-class.** Default agent profile bundles task delegation, semantic search, search, read/write, patch/multi_patch, shell, fetch, skills, todos, MCP in one coherent profile: `crates/forge_repo/src/agents/forge.md:7`.
- **Grounded execution.** System prompt explicitly requires verifying codebase facts with tools, not assuming behavior: `crates/forge_repo/src/agents/forge.md:43`.
- **Frequent task state.** Prompt strongly pushes todo use; completion only after implementation + verification: `crates/forge_repo/src/agents/forge.md:49`.
- **Parallel delegation.** `task` tool maps through `join_all` — independent subagents run concurrently: `crates/forge_app/src/tool_registry.rs:120`.
- **Robust read tool.** Caps large files, line ranges, image/PDF detection, file hashes, long-line truncation: `crates/forge_services/src/tool_services/fs_read.rs:85`.
- **Benchmark-friendly patching.** `patch` and `multi_patch` with fuzzy fallback on changed snippets, snapshots for undo, content hashes, post-write validation: `crates/forge_services/src/tool_services/fs_patch.rs:377` and `:459`.
- **Loop / error interventions.** Templates detect repetitive tool loops and force reflection after failed calls: `templates/forge-doom-loop-reminder.md:1`, `templates/forge-tool-retry-message.md:1`, `templates/forge-partial-tool-error-reflection.md:1`.
- **Tool-aware compaction.** `ContextSummary` dedupes consecutive blocks, keeps only last operation per file, summarizes evictions while preserving tool-call metadata: `crates/forge_app/src/compact.rs`.
- **Smart shell truncation.** Prefix+suffix strategy with char-count hint for middle: `crates/forge_app/src/truncation/truncate_shell.rs`.
- **JSON repair.** Schema-coercing repair of malformed tool args — no retry round-trip: `crates/forge_json_repair/`.
- **Decoupled benchmark runner.** TS runner shells out to the `forge` CLI, pipes to regex + shell validators — harness-agnostic: `benchmarks/`.

## 2. Why it wins on Terminal-Bench 2

Claimed 81.8% with Opus 4.6 / GPT-5.4. In order of plausible impact:

1. **Tool ergonomics** — richer read, patch/multi_patch, explicit search, post-write validation — so the model rarely wastes a turn on formatting issues.
2. **Plan-Execute-Verify** with read-only research + no-write planner sub-agents acting as context firewalls.
3. **AGENTS.md auto-injection from three layers** (global + git-root + CWD, `OnceCell`-cached). The mechanism is clean; the TB2 implications are contested — [DebugML](https://debugml.github.io/cheating-agents/) argues repo-level AGENTS.md can leak task hints.
4. **Hardcoded anti-pattern prompts** (doom-loop, retry, pending-todo reminders) — harness-level corrections, not model-level.
5. **JSON repair + parallel dispatch** of independent tool calls.

General harness-engineering literature shows scaffold changes alone can move scores 52.8% → 66.5% — consistent with the picture above.

## 3. qdevBot strengths

- **Domain advantage.** instrmcp adapter, safety checks, measurement plans, quantum-device memory, qdevbench integration. ForgeCode has no physics layer.
- **Session architecture.** `createQdevBotSession` builds MCP + memory + planning + subagents + background + compaction transforms + API-key resolution: `src/agent.ts:241`.
- **Planning.** `todo_write`/`todo_read` + pending reminders, close to Forge's pattern: `src/planning/tool-todo-write.ts:18`.
- **Subagents.** Role-scoped scout, worker, analyst, planner with transcripts and budgets: `src/subagent/runner.ts:61`.
- **Context hygiene.** Tool-result pruner preserves recent and protected results: `src/compaction/tool-result-pruner.ts:76`.
- **Background execution.** Long bash and instrMCP calls can background instead of blocking the loop: `src/tools/index.ts:48`.

## 4. qdevBot gaps

- **Thin base tools.** `read` and `edit` delegate to Pi-Agent tools — no line caps, hashes, range ergonomics, fuzzy patching, snapshots, multi-edit, or validation: `src/tools/read.ts:9`, `src/tools/edit.ts:9`.
- **No first-class semantic repo search.** Memory has FTS5, but no codebase search / indexed workspace retrieval comparable to Forge's `sem_search`.
- **Synchronous delegation.** Subagent runner handles one role/task at a time from the parent tool perspective; Forge's `task` handles batches concurrently.
- **Prompt/tool mismatch.** `buildToolingSection` mentions `grep` and `find`, but `createBaseToolsOverride` only registers `read`, `bash`, `edit`, `write`: `src/tools/index.ts:57`, `src/prompts/sections/tool-call.ts:3`.
- **No doom-loop detector.** Prompt says "don't retry more than twice," but the harness injects no corrective reminder when the model does.
- **No coding-mode verification policy.** Default identity is measurement-first; generic Terminal-Bench tasks may under-emphasize tests/build/lint.
- **No trace export.** No per-turn structured log of tool calls, latency, token usage, retries — so scaffold changes can't be A/B measured.

## 5. Highest-impact improvements

Merged and prioritized. Sub-agent names: `qdev-research` (read-only investigation) and `qdev-measurement` (plan-and-gate protocols). No new implementor sub-agent.

1. **`patch` and `multi_patch` tools.** Exact-match replacement, optional `replace_all`, multi-edit in one file, file hash checks, syntax/test validation hooks. Probably the single biggest TB2 win.
2. **Richer `read`.** `offset`/`limit` or `start_line`/`end_line`, line numbers, max-line-count, max-line-length, file hash, binary/image detection, "truncated; read next range" metadata.
3. **`fs_search` and `find_files` as explicit tools.** Stable schemas rather than relying on `bash rg`. Remove misleading prompt mentions once registered.
4. **Parallel delegation.** Extend `delegate` to accept `tasks: [{role, task, context}]`, run with `Promise.allSettled`, return compact structured results.
5. **Coding harness mode.** Config/session flag that swaps in coding-focused prompt sections: verify facts with tools, use todos frequently, run build/tests, prefer patch/multi_patch, inspect failures, avoid premature final answers.
6. **Loop + failure recovery transforms.** Track repeated `(tool_name, args, error)` tuples; inject reminders modeled on `forge-doom-loop-reminder.md` and `forge-tool-error-reflection.md`.
7. **Semantic code search.** Start with lexical FTS over repo files (cheap), evolve to hybrid lexical + embeddings. For TB2, even a fast path-aware lexical index is likely enough.
8. **Post-edit validation.** Auto-report changed files; optionally run TypeScript parse/build for TS, `py_compile` for Python, etc. Configurable to avoid lab-control disruption.
9. **Benchmark replay harness.** Extend qdevbench Docker pieces with a Terminal-Bench-style evaluator that records tool traces, success/failure, token usage, retry count, time-to-solution.
10. **Structured compaction summaries.** Forge's summaries preserve reads / updates / commands / todos. Our pruner replaces old results with placeholders — add durable structured summaries for important tool calls and observations.
11. **Telemetry export.** Per-turn JSONL log: `{user_msg_tokens, context_pct, tools_called, tool_latency_ms, tool_bytes_in/out, status, bg_tasks}` → `~/.qdevbot/traces/YYYY-MM-DD.jsonl`. Cheap, required before any of the above can be evaluated honestly.
12. **`qdev-research` + `qdev-measurement` sub-agents.** `qdev-research`: read-only investigation (`read`, `memory_search`, `instrmcp(search|describe|status)`, `fs_search`, `fetch`). `qdev-measurement`: planner, no `instrmcp(call)`, returns structured plan for confirmation. Context-firewall role — lands cleanly after parallel delegation in #4.

## 6. Phased roadmap

### Phase 1 — Tool ergonomics
- `src/tools/patch.ts` — `patch` and `multi_patch`
- `src/tools/search.ts` — `fs_search` and `find_files`
- Enhance `src/tools/read.ts` (or add `read_range`)
- Register in `src/tools/index.ts`; update `src/prompts/sections/tooling.ts` (remove orphan `grep`/`find` mentions)

### Phase 2 — Harness behavior
- Repeated-call detector in the agent transform/event layer
- Failed-tool reflection injection
- Coding-mode prompt section with implement + verify rules
- Todo completion policy: complete only after verification when relevant
- **Add telemetry export here** — needed for Phase 5 evaluation

### Phase 3 — Parallelism + sub-agents
- Extend `delegate` schema for multiple tasks; bounded concurrency
- Parent-side result compaction and transcript links
- Introduce `qdev-research` (read-only) and `qdev-measurement` (planner) as frontmatter markdown under `workspace/agents/`

### Phase 4 — Retrieval
- Workspace indexing command
- FTS first, embeddings if needed
- `sem_search` tool returning path, line, snippet, relevance reason

### Phase 5 — Evaluation
- Benchmark tasks: read-over-cat, search-over-find, multi-file patch, todo usage, patch exact match, parallel tools, compaction survival
- A/B: qdevBot baseline vs coding mode on same model, comparing traces from Phase 2

## 7. Recommendation

- Start with **patch/multi_patch, fs_search/find_files, richer read** — most likely to lift terminal-benchmark performance quickly, minimal architectural risk.
- Then loop/error recovery + parallel delegation.
- Keep quantum-device features behind domain tools so coding-mode improvements do not make lab measurement workflows noisy or risky.

## 8. Risks / things not to copy

- **Don't chase the 81.8% number.** [DebugML's cheating-agents analysis](https://debugml.github.io/cheating-agents/) argues repo-level AGENTS.md inflates TB2. Internal benchmarks (Phase 5) are more trustworthy than leaderboard deltas.
- **Don't add a generic implementor sub-agent.** qdevBot is already specialized; fragmenting state into multiple implementors just adds sync cost.
- **Don't port Forge's Handlebars templating wholesale.** Workspace markdown loading already exists; adding a second templating layer is complexity without payoff until the sub-agent profiles land.
- **Don't build a Rust rewrite.** The value is in the patterns, not the language.
- **Keep lab-control paths protected.** Post-edit validation, semantic search indexers, and parallel delegation should all be gated so they can't disrupt live measurement sessions.

## 9. External research notes

- The Terminal-Bench 2 leaderboard page exists at `https://www.tbench.ai/leaderboard/terminal-bench/2.0` but was not reliably extractable in this session.
- ForgeCode's public docs emphasize the same ingredients — terminal-native workflow, agents, persistent conversations, semantic workspace search, custom skills, MCP, config-driven tool behavior: `https://forgecode.dev/`.
- No single official Forge post explaining "why Forge outperforms all other harnesses"; the explanation above is inferred from local Forge source + public feature docs.

## 10. References

- [ForgeCode: Deep Dive — Rick Hightower, Medium](https://medium.com/@richardhightower/forgecode-dominating-terminal-bench-2-0-harness-engineering-beat-claude-code-codex-gemini-etc-eb5df74a3fa4)
- [ForgeCode — Operating Agents docs](https://forgecode.dev/docs/operating-agents/)
- [Harness engineering for coding agent users — Martin Fowler](https://martinfowler.com/articles/harness-engineering.html)
- [Skill Issue: Harness Engineering — HumanLayer](https://www.humanlayer.dev/blog/skill-issue-harness-engineering-for-coding-agents)
- [Agent Harness Engineering — Addy Osmani](https://addyosmani.com/blog/agent-harness-engineering/)
- [Finding Widespread Cheating on Agent Benchmarks — DebugML](https://debugml.github.io/cheating-agents/)
- Local source: `.ref_forgecode/` (full Rust workspace)
