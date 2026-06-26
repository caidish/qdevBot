/**
 * Recap (Spec 2, net-new vs kimi-code) — the agent emits a <recap> (State/Done/
 * Next) at the top of each continuation turn for in-context self-orientation
 * (no re-injection — it stays in conversation history and the agent re-reads
 * its own latest recap next turn). The driver captures it via extractTag into
 * `lastRecap`, purely for display + progress observability (TUI panel · RPC
 * goal.recap.updated event · bench/evolve log).
 *
 * Reuses src/compaction/state-extractor.ts `extractTag` — no new parser.
 * See: docs/superpowers/specs/2026-06-22-loop-goal-mode-spec.html#goal-recap
 */

import { extractTag } from "../compaction/state-extractor.js";

/** Prompt fragment asking the agent to emit a fresh <recap> first. */
export const RECAP_INSTRUCTION =
  "First, emit a fresh <recap> block to re-orient yourself, then do the work:\n" +
  "<recap>\n" +
  "State: <where the task stands now — 1-2 sentences>\n" +
  "Done: <what is accomplished so far — 2-5 short bullets>\n" +
  "Next: <the single concrete next action>\n" +
  "</recap>";

/** Extract the inner content of the latest <recap> block, or null if absent. */
export function extractRecap(text: string): string | null {
  return extractTag(text, "recap");
}

/**
 * Capture step: if `text` contains a <recap>, return its content (truncated to
 * `maxChars`); otherwise return `prev` unchanged — a missing block keeps the
 * prior captured value (graceful degradation).
 */
export function captureRecap(
  text: string,
  prev: string | null,
  maxChars: number,
): string | null {
  const found = extractTag(text, "recap");
  if (found === null) return prev;
  return found.length > maxChars ? found.slice(0, maxChars) : found;
}
