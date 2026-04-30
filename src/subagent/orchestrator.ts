/**
 * DelegateOrchestrator — fan out N subagent tasks with role-aware concurrency.
 *
 * Policy:
 *   • Tasks whose role has mcpAccess === "own-readwrite" run strictly sequentially (writers).
 *   • All other tasks run with bounded concurrency in a shared reader pool.
 *   • Readers and writers may overlap on the time axis; writers are only serial among themselves.
 *   • Per-child failures (throws, unknown roles) are captured as error results; never propagate.
 *   • Output array preserves input order.
 */

import type { SubagentRunner } from "./runner.js";
import type { RoleConfig, SubagentResult, SubagentRunOptions } from "./types.js";
import type { TraceEmitter } from "../telemetry/trace.js";
import { runWithConcurrency } from "./internal/concurrency.js";

const DEFAULT_CAP = 4;
const MAX_CAP = 8;

export interface OrchestrationOptions {
  /** Cap for read-role concurrency (clamped to [1, MAX_CAP]). Default 4. */
  maxConcurrency?: number;
}

export interface OrchestrationContext {
  roles: Map<string, RoleConfig>;
}

export class DelegateOrchestrator {
  constructor(
    private runner: SubagentRunner,
    private trace?: Pick<TraceEmitter, "recordDelegateStart" | "recordDelegateEnd">,
  ) {}

  async runMany(
    tasks: SubagentRunOptions[],
    ctx: OrchestrationContext,
    opts: OrchestrationOptions = {},
  ): Promise<SubagentResult[]> {
    if (tasks.length === 0) return [];

    const cap = clampCap(opts.maxConcurrency);
    const startedAt = Date.now();
    this.trace?.recordDelegateStart(tasks.length, tasks.map(t => t.role), cap);

    // Per-input-index slot in the final results array
    const results: (SubagentResult | undefined)[] = new Array(tasks.length);

    // Partition: { idx, task } pairs
    const writers: { idx: number; task: SubagentRunOptions }[] = [];
    const readers: { idx: number; task: SubagentRunOptions }[] = [];

    for (let i = 0; i < tasks.length; i++) {
      const task = tasks[i];
      const role = ctx.roles.get(task.role);
      if (!role) {
        results[i] = unknownRoleResult(task, ctx.roles);
        continue;
      }
      if (role.mcpAccess === "own-readwrite") writers.push({ idx: i, task });
      else readers.push({ idx: i, task });
    }

    // Run readers (bounded pool) and writers (sequential) concurrently with each other.
    const readerWork = runWithConcurrency(
      readers,
      async (entry) => {
        try {
          return await this.runner.run(entry.task);
        } catch (err) {
          return runtimeErrorResult(entry.task, err);
        }
      },
      cap,
    ).then((settled) => {
      // settled[i] corresponds to readers[i] — runWithConcurrency preserves input order
      for (let i = 0; i < settled.length; i++) {
        const r = settled[i];
        const idx = readers[i].idx;
        // worker never throws (we catch above), so all entries are fulfilled
        results[idx] = r.status === "fulfilled" ? r.value : runtimeErrorResult(readers[i].task, r.reason);
      }
    });

    const writerWork = (async () => {
      for (const entry of writers) {
        try {
          results[entry.idx] = await this.runner.run(entry.task);
        } catch (err) {
          results[entry.idx] = runtimeErrorResult(entry.task, err);
        }
      }
    })();

    await Promise.all([readerWork, writerWork]);

    const finalResults = results.map((r, i) => r ?? runtimeErrorResult(tasks[i], new Error("orchestrator: missing slot")));

    const ok = finalResults.filter(r => r.status === "completed").length;
    const partial = finalResults.filter(r => r.status === "partial").length;
    const failed = finalResults.length - ok - partial;
    const total_tokens = finalResults.reduce((sum, r) => sum + (r.tokenUsage?.totalTokens ?? 0), 0);
    this.trace?.recordDelegateEnd({
      count: finalResults.length,
      ok,
      partial,
      failed,
      total_tokens,
      latency_ms: Date.now() - startedAt,
    });

    return finalResults;
  }
}

function clampCap(requested: number | undefined): number {
  const c = requested ?? DEFAULT_CAP;
  if (!Number.isFinite(c)) return DEFAULT_CAP;
  return Math.max(1, Math.min(MAX_CAP, Math.floor(c)));
}

function unknownRoleResult(task: SubagentRunOptions, roles: Map<string, RoleConfig>): SubagentResult {
  return {
    role: task.role,
    task: task.task,
    status: "error",
    findings: [],
    warnings: [],
    dataPaths: [],
    tokenUsage: { inputTokens: 0, outputTokens: 0, totalTokens: 0, turns: 0 },
    transcriptPath: "",
    errorMessage: `Unknown role: ${task.role}. Loaded roles: ${[...roles.keys()].join(", ")}`,
  };
}

function runtimeErrorResult(task: SubagentRunOptions, err: unknown): SubagentResult {
  const msg = err instanceof Error ? err.message : String(err);
  return {
    role: task.role,
    task: task.task,
    status: "error",
    findings: [],
    warnings: [],
    dataPaths: [],
    tokenUsage: { inputTokens: 0, outputTokens: 0, totalTokens: 0, turns: 0 },
    transcriptPath: "",
    errorMessage: msg,
  };
}
