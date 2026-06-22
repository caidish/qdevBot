/**
 * JSONL trace emitter for qdevBot session events.
 *
 * Append-only writer. One JSON object per line. Used by the benchmark
 * harness (and useful for any standalone `qdevbot -m` run) to record tool
 * calls, latencies, and message-level token usage for later analysis.
 *
 * Failure mode: if the file is not writable, the emitter logs a single
 * warning to stderr and becomes a no-op for the rest of the session. It
 * never throws — the agent should never crash because tracing failed.
 */
import { appendFileSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";

const MAX_RESULT_PREVIEW_BYTES = 64 * 1024;

export type TraceEvent =
  | { type: "agent_start"; model?: string; profile?: "measurement" | "coding" }
  | { type: "agent_end"; status?: string; total_tokens_in?: number; total_tokens_out?: number }
  | { type: "transcript"; role: string; content: string }
  | { type: "message_end"; role?: string; tokens_in?: number; tokens_out?: number; context_pct?: number }
  | { type: "tool_start"; name: string; args_bytes: number; call_id: string; args?: unknown }
  | { type: "tool_end"; call_id: string; ok: boolean; latency_ms: number; result_bytes: number; result_preview?: string }
  | { type: "doom_loop_detected"; pattern_length: number; repetitions: number; suppressed_by_guard: boolean }
  | { type: "reflection_injected"; tool_name: string; call_id: string }
  | { type: "tool_result_pruned"; count: number; bytes_freed: number }
  | { type: "delegate_start"; count: number; roles: string[]; max_concurrency: number }
  | { type: "delegate_end"; count: number; ok: number; partial: number; failed: number; total_tokens: number; latency_ms: number }
  | { type: "sem_search"; query: string; results: number; latency_ms: number }
  | { type: "workspace_reindex"; files_changed: number; sections_total: number; latency_ms: number };

export class TraceEmitter {
  private disabled = false;
  private startTimes = new Map<string, number>();

  constructor(private readonly path: string) {
    try {
      mkdirSync(dirname(path), { recursive: true });
    } catch {
      // Best-effort; appendFileSync will fail loudly if the dir is missing.
    }
  }

  emit(event: TraceEvent & { t?: number }): void {
    if (this.disabled) return;
    try {
      const line = JSON.stringify({ t: event.t ?? Date.now() / 1000, ...event });
      appendFileSync(this.path, line + "\n");
    } catch (err) {
      this.disabled = true;
      // Single warning, then silent.
      process.stderr.write(`[trace] disabled: ${(err as Error).message}\n`);
    }
  }

  recordToolStart(callId: string, name: string, args: unknown): void {
    this.startTimes.set(callId, Date.now());
    const argsBytes = byteLength(args);
    this.emit({ type: "tool_start", name, args_bytes: argsBytes, call_id: callId, args });
  }

  recordToolEnd(callId: string, _name: string, result: unknown, isError: boolean): void {
    const start = this.startTimes.get(callId) ?? Date.now();
    this.startTimes.delete(callId);
    this.emit({
      type: "tool_end",
      call_id: callId,
      ok: !isError,
      latency_ms: Date.now() - start,
      result_bytes: byteLength(result),
      result_preview: preview(result),
    });
  }

  recordDoomLoop(info: { pattern_length: number; repetitions: number; suppressed_by_guard: boolean }): void {
    this.emit({ type: "doom_loop_detected", ...info });
  }

  recordReflectionInjected(toolName: string, callId: string): void {
    this.emit({ type: "reflection_injected", tool_name: toolName, call_id: callId });
  }

  recordPruning(count: number, bytesFreed: number): void {
    this.emit({ type: "tool_result_pruned", count, bytes_freed: bytesFreed });
  }

  recordDelegateStart(count: number, roles: string[], maxConcurrency: number): void {
    this.emit({ type: "delegate_start", count, roles, max_concurrency: maxConcurrency });
  }

  recordDelegateEnd(info: { count: number; ok: number; partial: number; failed: number; total_tokens: number; latency_ms: number }): void {
    this.emit({ type: "delegate_end", ...info });
  }

  recordSemSearch(info: { query: string; results: number; latency_ms: number }): void {
    this.emit({ type: "sem_search", ...info });
  }

  recordWorkspaceReindex(info: { files_changed: number; sections_total: number; latency_ms: number }): void {
    this.emit({ type: "workspace_reindex", ...info });
  }
}

function byteLength(v: unknown): number {
  if (v === null || v === undefined) return 0;
  if (typeof v === "string") return Buffer.byteLength(v, "utf8");
  try {
    return Buffer.byteLength(JSON.stringify(v), "utf8");
  } catch {
    return 0;
  }
}

function preview(v: unknown): string {
  if (v === null || v === undefined) return "";
  let text: string;
  if (typeof v === "string") {
    text = v;
  } else {
    try {
      text = JSON.stringify(v);
    } catch {
      text = String(v);
    }
  }
  const bytes = Buffer.byteLength(text, "utf8");
  if (bytes <= MAX_RESULT_PREVIEW_BYTES) return text;
  const truncated = Buffer.from(text, "utf8").subarray(0, MAX_RESULT_PREVIEW_BYTES).toString("utf8");
  return `${truncated}... [truncated ${bytes - MAX_RESULT_PREVIEW_BYTES}B]`;
}
