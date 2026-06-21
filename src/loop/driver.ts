/**
 * ContinuationDriver (Spec 1) — the re-prompt loop above `session.prompt()`.
 *
 * P0 scaffolding stub. Implemented in P1.
 * See: docs/superpowers/specs/2026-06-22-loop-goal-mode-spec.html#loop-api
 */

import type { DriverRunOptions, DriverResult } from "./types.js";

export class ContinuationDriver {
  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  async run(_options: DriverRunOptions): Promise<DriverResult> {
    throw new Error("ContinuationDriver.run is not implemented yet (P1).");
  }
}
