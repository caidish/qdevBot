/**
 * Shared harness for real-API E2E (Tier T1).
 *
 * These tests spawn a REAL qdevBot session and call the configured model
 * (provider from ~/.qdevbot/config/model.json). They are gated behind
 * QDEVBOT_E2E=1 so keyless / offline CI skips them.
 *
 * Excluded from vitest collection via vitest.config.ts (tests/e2e/support/**).
 */

import { mkdtempSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { describe } from "vitest";
import { createQdevBotSession, type QdevBotSession } from "../../../src/agent.js";

/** True when real-API E2E are enabled. */
export const E2E_ENABLED = process.env.QDEVBOT_E2E === "1";

/** Use in place of `describe` so the suite is skipped unless QDEVBOT_E2E=1. */
export const describeE2E = E2E_ENABLED ? describe : describe.skip;

export interface E2EContext {
  qbs: QdevBotSession;
  /** Temp working directory the agent's file tools operate in. */
  cwd: string;
}

/**
 * Create a real ephemeral qdevBot session in a fresh temp cwd, run `fn`, then
 * dispose and clean up. Ephemeral mode still loads the real model config, so
 * live API calls go through the configured gateway provider.
 */
export async function withE2ESession(
  fn: (ctx: E2EContext) => Promise<void>,
  opts: { sessionId?: string; cwd?: string } = {},
): Promise<void> {
  const cwd = opts.cwd ?? mkdtempSync(join(tmpdir(), "qdevbot-e2e-"));
  const qbs = await createQdevBotSession({
    cwd,
    ephemeral: true,
    profile: "coding",
    sessionId: opts.sessionId,
  });
  try {
    await fn({ qbs, cwd });
  } finally {
    try {
      await qbs.dispose();
    } catch {
      /* ignore dispose errors */
    }
    if (!opts.cwd) rmSync(cwd, { recursive: true, force: true });
  }
}
