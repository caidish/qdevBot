/**
 * ContinuationDriver (Spec 1) — the re-prompt loop above `session.prompt()`.
 *
 * qdevBot delegates its turn loop to Pi-Agent: `session.prompt(msg)` runs one
 * full turn (internally multi-step tool-use convergence). This driver sits
 * ABOVE it and calls it repeatedly until a stop predicate fires. Loop mode and
 * goal mode are two policies over this one driver.
 *
 * Loop body (per iteration):
 *   throwIfAborted → prompt(first | continuation) → await turn end → accounting
 *   → shouldContinue(ctx)?  no → stop(reason)
 *                            yes → iteration++ (re-check caps)
 *
 * Accounting + abort reuse qdevBot's proven SubagentRunner pattern: subscribe to
 * turn_end for token usage; `session.abort()` resolves the in-flight prompt()
 * normally, so the driver detects the abort and stops with `aborted`.
 *
 * See: docs/superpowers/specs/2026-06-22-loop-goal-mode-spec.html#loop-api
 */

import type { AgentSessionEvent } from "@earendil-works/pi-coding-agent";
import type {
  DriverRunOptions,
  DriverResult,
  DriverUsage,
  StopReason,
} from "./types.js";

export class ContinuationDriver {
  async run(options: DriverRunOptions): Promise<DriverResult> {
    const {
      session,
      signal,
      firstMessage,
      buildContinuation,
      shouldContinue,
      maxIterations,
      hardCap,
      onIteration,
      onInternalTurn,
      onAssistantTurn,
    } = options;

    const usage: DriverUsage = {
      turns: 0,
      inputTokens: 0,
      outputTokens: 0,
      totalTokens: 0,
      wallClockMs: 0,
    };
    const startedAt = Date.now();
    let iterations = 0;
    let lastText = "";
    let aborted = false;
    /** Set by onInternalTurn when a budget is exceeded mid-prompt. */
    let budgetStop: StopReason | null = null;

    const finish = (stopReason: StopReason): DriverResult => {
      usage.wallClockMs = Date.now() - startedAt;
      return { stopReason, iterations, usage: { ...usage }, lastText };
    };

    // External abort signal → abort the in-flight prompt (resolves normally).
    const onAbort = (): void => {
      aborted = true;
      void session.abort();
    };
    if (signal) {
      if (signal.aborted) return finish("aborted");
      signal.addEventListener("abort", onAbort, { once: true });
    }

    // Token accounting + mid-prompt budget enforcement from turn_end events
    // (one per internal Pi turn). A single prompt() runs many internal turns to
    // convergence, so budgets must be enforced here (not just between prompts).
    const unsubscribe = session.subscribe((event: AgentSessionEvent) => {
      if (event.type !== "turn_end") return;
      const u = (event.message as { usage?: { input?: number; output?: number; totalTokens?: number } })?.usage;
      if (u) {
        if (typeof u.input === "number") usage.inputTokens = u.input;
        if (typeof u.output === "number") usage.outputTokens += u.output;
        if (typeof u.totalTokens === "number") usage.totalTokens = u.totalTokens;
      }
      usage.wallClockMs = Date.now() - startedAt;
      if (onAssistantTurn) {
        const text = assistantTurnText(event.message);
        if (text) onAssistantTurn(text);
      }
      if (!budgetStop && onInternalTurn) {
        const reason = onInternalTurn({ ...usage });
        if (reason) {
          budgetStop = reason;
          void session.abort(); // resolves the in-flight prompt() normally
        }
      }
    });

    try {
      while (true) {
        // Whole-run safety ceiling (defense-in-depth), checked before prompting.
        if (iterations >= hardCap) return finish("hard_cap");
        if (signal?.aborted || aborted) return finish("aborted");

        const message =
          iterations === 0 ? firstMessage : buildContinuation(iterations);

        let promptError: unknown = null;
        try {
          await session.prompt(message);
        } catch (err) {
          promptError = err;
        }

        iterations++;
        usage.turns = iterations;
        usage.wallClockMs = Date.now() - startedAt;
        lastText = session.getLastAssistantText() ?? lastText;

        // Prefer the live context footprint for the token total when available.
        const ctx = session.getContextUsage();
        if (ctx && typeof ctx.tokens === "number") usage.totalTokens = ctx.tokens;

        onIteration?.({ iteration: iterations, usage: { ...usage }, lastText });

        // A mid-prompt budget stop is intentional — report it before abort.
        if (budgetStop) return finish(budgetStop);
        // abort() resolves prompt() normally — detect it after the turn.
        if (signal?.aborted || aborted) return finish("aborted");
        if (promptError) return finish("error");

        // Policy stop predicate (model_stop / blocked / budget / complete-drain…).
        const verdict = await shouldContinue({
          iteration: iterations,
          usage: { ...usage },
          lastText,
        });
        if (!verdict.continue) return finish(verdict.reason ?? "model_stop");

        // Policy iteration cap (e.g. /loop N).
        if (iterations >= maxIterations) return finish("max_iterations");
      }
    } finally {
      unsubscribe();
      if (signal) signal.removeEventListener("abort", onAbort);
    }
  }
}

/** Concatenate the text blocks of an assistant message (ignores thinking/tool blocks). */
function assistantTurnText(message: unknown): string {
  const content = (message as { content?: unknown })?.content;
  if (!Array.isArray(content)) return "";
  return content
    .filter((b): b is { type: string; text: string } =>
      typeof b === "object" && b !== null && (b as { type?: unknown }).type === "text",
    )
    .map((b) => b.text)
    .join("\n");
}
