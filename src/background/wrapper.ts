/**
 * Tool wrapping for background execution.
 * Wraps AgentTool and ToolDefinition so that on timeout or Ctrl+B signal,
 * the execute() resolves early with a synthetic "moved to background" result
 * while the real execution continues in the BackgroundTaskManager.
 */

import type { AgentTool, AgentToolResult, AgentToolUpdateCallback } from "@earendil-works/pi-agent-core";
import type { TSchema, Static } from "typebox";
import type { BackgroundTaskManager } from "./manager.js";
import type { BackgroundSignal } from "./signal.js";
import type { BackgroundTriggerReason } from "./types.js";

// ToolDefinition has a 5th `ctx` parameter; import the type without pulling in
// the full extension types (which vary between pi-coding-agent versions).
// We reference it structurally.
interface ToolDefinitionLike<TParams extends TSchema = TSchema, TDetails = unknown> {
  name: string;
  label: string;
  description: string;
  parameters: TParams;
  execute(
    toolCallId: string,
    params: Static<TParams>,
    signal: AbortSignal | undefined,
    onUpdate: AgentToolUpdateCallback<TDetails> | undefined,
    ctx: any,
  ): Promise<AgentToolResult<TDetails>>;
  renderCall?: unknown;
  renderResult?: unknown;
}

export interface WrapOptions {
  /** Auto-background timeout in milliseconds. 0 = disabled. */
  autoBackgroundMs: number;
  manager: BackgroundTaskManager;
  signal: BackgroundSignal;
}

/** Build the synthetic "moved to background" tool result. */
function backgroundResult<T>(taskId: string, toolName: string): AgentToolResult<T> {
  const message = [
    `Tool execution moved to background as task ${taskId}.`,
    `The ${toolName} tool is still running. Use check_background to monitor:`,
    `- check_background({ task_id: "${taskId}" }) — check status`,
    `- check_background({ task_id: "${taskId}", wait: true }) — wait for result`,
    `- check_background({ list: true }) — list all background tasks`,
  ].join("\n");

  return {
    content: [{ type: "text", text: JSON.stringify({ backgrounded: true, taskId, message }) }],
    details: {} as T,
  };
}

/** Convert an error into an AgentToolResult. */
function errorToResult<T>(err: unknown): AgentToolResult<T> {
  const message = err instanceof Error ? err.message : String(err);
  return {
    content: [{ type: "text", text: `Error: ${message}` }],
    details: {} as T,
  };
}

/**
 * Create a detached AbortController that is NOT linked to the parent signal.
 * Background tasks must survive session.abort() — the parent signal should
 * not propagate to detached executions.
 */
function createDetachedController(): AbortController {
  return new AbortController();
}

type RaceOutcome<T> =
  | { type: "completed"; result: AgentToolResult<T> }
  | { type: "background"; reason: BackgroundTriggerReason };

/**
 * Core race logic shared by both AgentTool and ToolDefinition wrappers.
 * Returns early if the real execution finishes before the timeout/signal.
 * Otherwise, moves execution to background and returns a synthetic result.
 *
 * @param disconnectParent — called when backgrounding to sever the link
 *   between the parent AbortSignal and the detached controller, so that
 *   session.abort() (Escape) does not kill the background task.
 */
async function raceExecution<T>(
  toolCallId: string,
  toolName: string,
  args: unknown,
  realExecution: Promise<AgentToolResult<T>>,
  opts: WrapOptions,
  disconnectParent?: () => void,
  detachedController?: AbortController,
): Promise<AgentToolResult<T>> {
  // Race: real execution vs timeout vs user signal
  const racers: Promise<RaceOutcome<T>>[] = [
    realExecution.then((result) => ({ type: "completed" as const, result })),
  ];

  // Auto-background timeout
  let timer: ReturnType<typeof setTimeout> | undefined;
  if (opts.autoBackgroundMs > 0) {
    racers.push(
      new Promise<RaceOutcome<T>>((resolve) => {
        timer = setTimeout(
          () => resolve({ type: "background", reason: "timeout" }),
          opts.autoBackgroundMs,
        );
      }),
    );
  }

  // User signal (Ctrl+B)
  let signalCleanup: (() => void) | undefined;
  racers.push(
    new Promise<RaceOutcome<T>>((resolve) => {
      signalCleanup = opts.signal.onBackground(toolCallId, () => {
        resolve({ type: "background", reason: "user" });
      });
    }),
  );

  try {
    const winner = await Promise.race(racers);

    // Clean up timer and signal regardless of outcome
    if (timer) clearTimeout(timer);
    opts.signal.cleanup(toolCallId);

    if (winner.type === "completed") {
      // Tool finished before timeout — zero overhead path
      return winner.result;
    }

    // Disconnect the detached controller from the parent signal so that
    // session.abort() (Escape) does NOT kill the background task.
    disconnectParent?.();

    // Move to background
    const task = opts.manager.create({
      toolCallId,
      toolName,
      args,
      triggerReason: winner.reason,
      abortExecution: () => detachedController?.abort(new Error("QDevBot graceful stop cancelled the detached background execution.")),
      executionSettled: realExecution.then(
        () => undefined,
        () => undefined,
      ),
    });

    // Let the real execution continue — capture result when done
    // CRITICAL: .catch() prevents unhandled promise rejection
    realExecution.then(
      (result) => opts.manager.complete(task.id, result),
      (err) => opts.manager.complete(task.id, errorToResult(err), true),
    );

    return backgroundResult(task.id, toolName);
  } catch (err) {
    // If the race itself errors (shouldn't normally happen), clean up
    if (timer) clearTimeout(timer);
    opts.signal.cleanup(toolCallId);
    throw err;
  }
}

/**
 * Wrap an AgentTool (base tool) for background execution.
 * AgentTool.execute signature: (toolCallId, params, signal?, onUpdate?)
 */
export function wrapToolForBackground<TParams extends TSchema = TSchema, TDetails = any>(
  tool: AgentTool<TParams, TDetails>,
  opts: WrapOptions,
): AgentTool<TParams, TDetails> {
  return {
    ...tool,
    execute: async (
      toolCallId: string,
      params: Static<TParams>,
      signal?: AbortSignal,
      onUpdate?: AgentToolUpdateCallback<TDetails>,
    ): Promise<AgentToolResult<TDetails>> => {
      // Use a detached controller so background tasks survive session.abort()
      const detached = createDetachedController();
      let disconnectParent: (() => void) | undefined;
      if (signal) {
        if (signal.aborted) {
          detached.abort(signal.reason);
        } else {
          const onAbort = () => detached.abort(signal.reason);
          signal.addEventListener("abort", onAbort, { once: true });
          disconnectParent = () => signal.removeEventListener("abort", onAbort);
        }
      }

      const realExecution = tool.execute(toolCallId, params, detached.signal, onUpdate);
      return raceExecution(toolCallId, tool.name, params, realExecution, opts, disconnectParent, detached);
    },
  };
}

/**
 * Wrap a ToolDefinition (custom tool) for background execution.
 * ToolDefinition.execute signature: (toolCallId, params, signal, onUpdate, ctx)
 */
export function wrapToolDefinitionForBackground<TParams extends TSchema = TSchema, TDetails = unknown>(
  tool: ToolDefinitionLike<TParams, TDetails>,
  opts: WrapOptions,
): ToolDefinitionLike<TParams, TDetails> {
  return {
    ...tool,
    execute: async (
      toolCallId: string,
      params: Static<TParams>,
      signal: AbortSignal | undefined,
      onUpdate: AgentToolUpdateCallback<TDetails> | undefined,
      ctx: any,
    ): Promise<AgentToolResult<TDetails>> => {
      // Use a detached controller so background tasks survive session.abort()
      const detached = createDetachedController();
      let disconnectParent: (() => void) | undefined;
      if (signal) {
        if (signal.aborted) {
          detached.abort(signal.reason);
        } else {
          const onAbort = () => detached.abort(signal.reason);
          signal.addEventListener("abort", onAbort, { once: true });
          disconnectParent = () => signal.removeEventListener("abort", onAbort);
        }
      }

      const realExecution = tool.execute(toolCallId, params, detached.signal, onUpdate, ctx);
      return raceExecution(toolCallId, tool.name, params, realExecution, opts, disconnectParent, detached);
    },
  };
}
