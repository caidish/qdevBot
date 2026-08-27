/**
 * LoopController (Spec 1) — wires loop mode together: owns the end_loop signal
 * and tool, builds the bare-loop stop policy (end_loop + doom-loop), and runs
 * the ContinuationDriver.
 *
 * Two-phase construction resolves the chicken-and-egg between tools and session:
 * the controller is created BEFORE the AgentSession (so its `tools` can be
 * registered), then `attachSession()` is called once the session exists.
 *
 * See: docs/superpowers/specs/2026-06-22-loop-goal-mode-spec.html#loop
 */

import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { AgentSession, ToolDefinition } from "@earendil-works/pi-coding-agent";
import type { DoomLoopConfig } from "../hooks/index.js";
import type { LoopConfig } from "../config.js";
import {
  extractSignatures,
  extractErrorMap,
  findRepeatingPattern,
  hasErrorMajority,
} from "../hooks/doom-loop.js";
import { ContinuationDriver } from "./driver.js";
import { createEndLoopTool } from "./end-loop-tool.js";
import type {
  DriverResult,
  IterationStats,
  ShouldContinueContext,
  ShouldContinueResult,
} from "./types.js";

/** Static "continue" stand-in re-sent each loop iteration. */
export const LOOP_CONTINUATION_PROMPT =
  "Continue working on the task. Take the next concrete step. " +
  "When the task is fully complete and verified, call the end_loop tool to stop.";

/**
 * Standalone doom-loop detection for use as a driver stop signal. Mirrors the
 * transformContext detector's logic (repeating tool-call pattern at the suffix
 * + error-correlation guard) but returns a boolean instead of injecting a
 * reminder. A stuck agent thus parks instead of spinning to the iteration cap.
 */
export function detectDoomLoop(
  messages: AgentMessage[],
  config: DoomLoopConfig,
): boolean {
  if (!config.enabled) return false;
  const signatures = extractSignatures(messages);
  if (signatures.length === 0) return false;
  const sigKeys = signatures.map((s) => `${s.toolName} ${s.canonicalArgs}`);
  const detection = findRepeatingPattern(sigKeys, config.threshold);
  if (!detection) return false;
  if (config.errorCorrelationRequired) {
    const matchedCount = detection.patternLength * detection.repetitions;
    const matched = signatures.slice(signatures.length - matchedCount);
    const errorMap = extractErrorMap(messages);
    if (!hasErrorMajority(matched, errorMap, config.errorMajorityFraction)) {
      return false;
    }
  }
  return true;
}

export interface LoopShouldContinueDeps {
  session: AgentSession;
  hasEndLoopFired: () => boolean;
  doomLoop?: DoomLoopConfig;
}

/**
 * Build the bare-loop stop predicate: end_loop → model_stop; doom-loop → blocked
 * (parked); otherwise continue.
 */
export function buildLoopShouldContinue(
  deps: LoopShouldContinueDeps,
): (ctx: ShouldContinueContext) => ShouldContinueResult {
  return (_ctx) => {
    if (deps.hasEndLoopFired()) return { continue: false, reason: "model_stop" };
    if (deps.doomLoop && detectDoomLoop(deps.session.messages, deps.doomLoop)) {
      return { continue: false, reason: "blocked" };
    }
    return { continue: true };
  };
}

export interface RunLoopOptions {
  firstMessage: string;
  /** Iteration cap; defaults to loopConfig.maxIterationsDefault. */
  maxIterations?: number;
  signal?: AbortSignal;
  onIteration?: (stats: IterationStats) => void;
}

export interface LoopControllerDeps {
  loopConfig: LoopConfig;
  doomLoop?: DoomLoopConfig;
}

export class LoopController {
  /** Tools to register on the AgentSession (always registered; gated at runtime). */
  readonly tools: ToolDefinition[];
  private session: AgentSession | null = null;
  private endLoopFired = false;

  constructor(private readonly deps: LoopControllerDeps) {
    this.tools = [createEndLoopTool(() => { this.endLoopFired = true; })];
  }

  /** Attach the session once it has been constructed. */
  attachSession(session: AgentSession): void {
    this.session = session;
  }

  /** Whether end_loop fired during the current/last run. */
  get hasEndLoopFired(): boolean {
    return this.endLoopFired;
  }

  /** Run a bare `/loop` until end_loop, the iteration cap, abort, or hard cap. */
  async runLoop(opts: RunLoopOptions): Promise<DriverResult> {
    if (!this.session) {
      throw new Error("LoopController.runLoop: no session attached.");
    }
    const session = this.session;
    this.endLoopFired = false;
    const maxIterations =
      opts.maxIterations ?? this.deps.loopConfig.maxIterationsDefault;

    const driver = new ContinuationDriver();
    return driver.run({
      session,
      signal: opts.signal,
      firstMessage: opts.firstMessage,
      buildContinuation: () => LOOP_CONTINUATION_PROMPT,
      shouldContinue: buildLoopShouldContinue({
        session,
        hasEndLoopFired: () => this.endLoopFired,
        doomLoop: this.deps.doomLoop,
      }),
      maxIterations,
      hardCap: this.deps.loopConfig.hardCap,
      onIteration: opts.onIteration,
    });
  }
}
