/**
 * Compaction prompt loader.
 * Loads workspace/compaction/COMPACT.md and composes
 * final customInstructions for session.compact().
 */

import { readFileSync, existsSync } from "fs";
import { join } from "path";
import type { CompactionConfig } from "./index.js";

/** Hardcoded fallback when no workspace COMPACT.md exists. */
const FALLBACK_PROMPT = `When summarizing this conversation, preserve:
- Active instruments, device type, and station configuration
- ALL safety boundaries (voltage limits, current compliance, temperature thresholds)
- Current device state (gate voltages, bias conditions, operating point)
- Data file paths, QCoDeS run IDs, and database locations
- Measurement plan progress and next steps`;

/**
 * Load the compaction prompt from workspace/compaction/COMPACT.md.
 * Falls back to a hardcoded default if no file exists.
 */
export function loadCompactPrompt(workspaceDir: string): string {
  const compactPath = join(workspaceDir, "compaction", "COMPACT.md");

  if (existsSync(compactPath)) {
    return readFileSync(compactPath, "utf-8").trim();
  }

  return FALLBACK_PROMPT;
}

/**
 * Build the final customInstructions string for session.compact().
 * Composes: workspace prompt + optional user instructions.
 */
export function buildCompactInstructions(
  workspaceDir: string,
  _config: CompactionConfig,
  userInstructions?: string,
): string {
  let instructions = loadCompactPrompt(workspaceDir);

  if (userInstructions) {
    instructions += `\n\n## Additional User Instructions\n${userInstructions}`;
  }

  return instructions;
}
