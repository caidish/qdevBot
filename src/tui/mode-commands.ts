/**
 * Pure parsers + formatter for the loop/goal TUI slash commands. Kept separate
 * from App.tsx so the parsing is unit-testable.
 *
 *   /loop [N] <prompt>
 *   /goal [start] <objective> [--turn-budget N]
 *   /goal status | pause | resume | cancel | skip
 *   /goal budget [--turn-budget N] [--token-budget N] [--wall-clock-ms N]
 *   /goal queue add <objective> | list | rm <id> | mv <id> up|down | clear
 */

import type { GoalState, PendingGoal } from "../goal/store.js";

export interface LoopCommand {
  maxIterations?: number;
  message: string;
}

/** Parse `/loop [N] <prompt>`. Returns null if not a /loop command. */
export function parseLoopCommand(text: string): LoopCommand | null {
  if (text !== "/loop" && !text.startsWith("/loop ")) return null;
  const rest = text.slice("/loop".length).trim();
  const m = rest.match(/^(\d+)\s+([\s\S]+)$/);
  if (m) return { maxIterations: parseInt(m[1], 10), message: m[2].trim() };
  return { message: rest };
}

export type GoalCommand =
  | { kind: "start"; objective: string; turnBudget?: number }
  | { kind: "status" }
  | { kind: "pause" }
  | { kind: "resume" }
  | { kind: "cancel" }
  | { kind: "skip" }
  | { kind: "budget"; request: string }
  | { kind: "queue-add"; objective: string }
  | { kind: "queue-list" }
  | { kind: "queue-remove"; id: string }
  | { kind: "queue-move"; id: string; direction: "up" | "down" }
  | { kind: "queue-clear" };

function extractFlag(text: string, flag: string): { value?: number; rest: string } {
  const re = new RegExp(`${flag}\\s+(\\d+)`);
  const m = text.match(re);
  if (!m) return { rest: text };
  return { value: parseInt(m[1], 10), rest: text.replace(re, "").trim() };
}

/** Parse a `/goal …` command. Returns null if not a /goal command. */
export function parseGoalCommand(text: string): GoalCommand | null {
  if (text !== "/goal" && !text.startsWith("/goal ")) return null;
  const rest = text.slice("/goal".length).trim();

  if (rest === "" || rest === "status") return { kind: "status" };
  if (rest === "pause") return { kind: "pause" };
  if (rest === "resume") return { kind: "resume" };
  if (rest === "cancel") return { kind: "cancel" };
  if (rest === "skip") return { kind: "skip" };

  if (rest === "budget" || rest.startsWith("budget ")) {
    // Free-form: the model parses the units (2B tokens, 30h, …). We just capture
    // the raw request after "budget" and hand it to buildBudgetParsePrompt.
    return { kind: "budget", request: rest.slice("budget".length).trim() };
  }

  if (rest === "queue" || rest.startsWith("queue ")) {
    const q = rest.slice("queue".length).trim();
    if (q === "" || q === "list") return { kind: "queue-list" };
    if (q.startsWith("add ")) return { kind: "queue-add", objective: q.slice(4).trim() };
    if (q.startsWith("rm ")) return { kind: "queue-remove", id: q.slice(3).trim() };
    if (q.startsWith("mv ")) {
      const parts = q.slice(3).trim().split(/\s+/);
      const direction = parts[1] === "down" ? "down" : "up";
      return { kind: "queue-move", id: parts[0], direction };
    }
    if (q === "clear") return { kind: "queue-clear" };
    return { kind: "queue-list" };
  }

  // `/goal start <objective>` or bare `/goal <objective>` → start.
  const body = rest.startsWith("start") ? rest.slice("start".length).trim() : rest;
  const { value: turnBudget, rest: objective } = extractFlag(body, "--turn-budget");
  return { kind: "start", objective, turnBudget };
}

/** Command reference shown at the bottom of the goal status box (like `/model`). */
export const GOAL_USAGE_LINES: string[] = [
  "### Commands",
  "- `/goal <objective>` — start a goal (alias `/goal start <objective> [--turn-budget N]`)",
  "- `/goal status` — show this box",
  "- `/goal pause` | `resume` | `cancel` | `skip` — lifecycle",
  "- `/goal budget <free text>` — set budgets, any units (e.g. `100 turns, 2B tokens, 30h`)",
  "- `/goal queue [list | add <objective> | rm <id> | mv <id> up|down | clear]` — manage queue",
];

/**
 * Build the instruction that turns a free-form `/goal budget <request>` into a
 * set_goal_budget tool call. The model converts human units to base units; we
 * only enumerate the conversions and tell it to touch a single tool.
 */
export function buildBudgetParsePrompt(request: string): string {
  return (
    `Set the CURRENT goal's budget from this request: "${request}". ` +
    "Call the set_goal_budget tool exactly once with integer values in base units — " +
    "turnBudget = number of continuation turns (a plain count), " +
    "tokenBudget = raw token count (500k → 500000, 1.5M → 1500000, 2B → 2000000000), " +
    "wallClockBudgetMs = milliseconds (90s → 90000, 30m → 1800000, 30h → 108000000). " +
    "Include ONLY the axes named in the request; omit the rest. Do nothing else and do " +
    "not call any other tool."
  );
}

/** Render the goal/queue/recap status box (markdown for SYSTEM_MESSAGE). */
export function formatGoalStatus(view: { active: GoalState | null; queue: PendingGoal[] }): string {
  const lines: string[] = ["## Goal"];
  const a = view.active;
  if (!a) {
    lines.push("", "_No active goal._");
  } else {
    const b = a.budgetLimits;
    const turn = `turn ${a.turnsUsed}${typeof b.turnBudget === "number" ? `/${b.turnBudget}` : ""}`;
    const tok = `tokens ${a.tokensUsed}${typeof b.tokenBudget === "number" ? `/${b.tokenBudget}` : ""}`;
    lines.push("");
    lines.push(`**Status:** ${a.status}`);
    lines.push(`**Objective:** ${a.objective}`);
    lines.push(`**Progress:** ${turn}, ${tok}`);
    if (a.terminalReason) lines.push(`**Reason:** ${a.terminalReason}`);
    if (a.lastRecap) lines.push("", "**Recap:**", a.lastRecap);
  }
  lines.push("", `### Queue (${view.queue.length})`);
  if (view.queue.length === 0) {
    lines.push("_empty_");
  } else {
    view.queue.forEach((p, i) => {
      const marker = i === 0 ? " _(next)_" : "";
      lines.push(`${i + 1}. \`${p.id}\` ${p.objective}${marker}`);
    });
  }
  lines.push("", ...GOAL_USAGE_LINES);
  return lines.join("\n");
}
