/**
 * E2E smoke — verifies the real-API harness can spawn a session and complete
 * one turn through the configured gateway. Gated behind QDEVBOT_E2E=1.
 */

import { it, expect } from "vitest";
import { describeE2E, withE2ESession } from "./support/harness.js";

describeE2E("E2E smoke", () => {
  it("completes a single real turn and produces assistant text", async () => {
    await withE2ESession(async ({ qbs }) => {
      await qbs.session.prompt("Reply with exactly: OK");
      const text = qbs.session.getLastAssistantText() ?? "";
      expect(text.length).toBeGreaterThan(0);
    });
  });
});
