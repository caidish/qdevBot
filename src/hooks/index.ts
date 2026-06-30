/**
 * Phase 2 harness hooks: configuration types and helpers.
 *
 * Two hook-shaped behaviors live in this directory:
 *   - doom-loop.ts     transformContext stage that detects repeating tool-call
 *                      patterns and appends a synthetic reminder.
 *   - reflection.ts    tool-execute wrapper that augments error results with
 *                      a reflection prompt.
 *
 * Each behavior has its own enabled flag for lab-control safety.
 */

import type { QdevBotConfig } from "../config.js";

export interface DoomLoopConfig {
  enabled: boolean;
  /** Forge default; ≥ this many repetitions of any pattern length triggers detection. */
  threshold: number;
  /** When true, suppress detection unless a majority of matched calls produced errors. */
  errorCorrelationRequired: boolean;
  /** Fraction (0..1) of matched calls that must have errored when the guard is on. */
  errorMajorityFraction: number;
  /**
   * ≥ this many consecutive notebook-control calls (add_cell / execute_active_cell /
   * apply_patch / move_cursor / positioned reads) returning timeout/stale results
   * triggers the notebook-bridge-degraded reminder. Detects a dead JupyterLab
   * frontend bridge so the agent stops retrying it and answers from readable data.
   */
  bridgeDegradedThreshold: number;
}

export interface ReflectionConfig {
  enabled: boolean;
  /** Tools whose errors are NOT wrapped (e.g., safety_check whose output is already structured). */
  neverReflectTools: string[];
}

export interface HooksConfig {
  doomLoop: DoomLoopConfig;
  reflection: ReflectionConfig;
}

export const DEFAULT_HOOKS: HooksConfig = {
  doomLoop: {
    enabled: true,
    threshold: 3,
    errorCorrelationRequired: true,
    errorMajorityFraction: 0.5,
    bridgeDegradedThreshold: 4,
  },
  reflection: {
    enabled: true,
    neverReflectTools: ["safety_check"],
  },
};

/**
 * Materialize a HooksConfig from a (possibly partial) QdevBotConfig, layering
 * user overrides on top of DEFAULT_HOOKS.
 */
export function resolveHooksConfig(config: QdevBotConfig): HooksConfig {
  return {
    doomLoop: { ...DEFAULT_HOOKS.doomLoop, ...config.hooks?.doomLoop },
    reflection: {
      ...DEFAULT_HOOKS.reflection,
      ...config.hooks?.reflection,
      neverReflectTools:
        config.hooks?.reflection?.neverReflectTools ?? DEFAULT_HOOKS.reflection.neverReflectTools,
    },
  };
}
