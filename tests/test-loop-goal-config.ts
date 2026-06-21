/**
 * P0-T1 — config resolution for loop / goal / recap modes.
 * Mirrors the resolve*Config + split/compose pattern already used for hooks
 * (see test-config.ts). Asserts sane defaults, partial-override merging that
 * preserves siblings, and lossless round-trip through split/compose.
 */

import { describe, it, expect } from "vitest";
import {
  resolveLoopConfig,
  resolveGoalConfig,
  resolveRecapConfig,
  splitOldConfig,
  composeConfig,
  type QdevBotConfig,
} from "../src/config.js";

const baseConfig: QdevBotConfig = {
  models: { providers: {} },
  agent: { defaultModel: "x/y", workspace: "/tmp/ws", thinkingLevel: "high" },
  mcp: {},
};

describe("loop config", () => {
  it("resolveLoopConfig returns sane defaults", () => {
    const r = resolveLoopConfig(baseConfig);
    expect(r.maxIterationsDefault).toBe(10);
    expect(r.hardCap).toBe(50);
  });

  it("merges partial overrides, preserving siblings", () => {
    const r = resolveLoopConfig({ ...baseConfig, loop: { maxIterationsDefault: 3 } });
    expect(r.maxIterationsDefault).toBe(3);
    expect(r.hardCap).toBe(50);
  });
});

describe("goal config", () => {
  it("resolveGoalConfig returns sane defaults (token/turn/wallClockMs + spawnCap)", () => {
    const r = resolveGoalConfig(baseConfig);
    expect(r.defaultBudget.turnBudget).toBe(25);
    expect(r.defaultBudget.tokenBudget).toBe(500_000);
    expect(r.defaultBudget.wallClockBudgetMs).toBe(1_800_000);
    expect(r.queue.spawnCap.maxEnqueuesPerRun).toBe(3);
    expect(r.queue.spawnCap.maxQueueLength).toBe(10);
  });

  it("merges nested partial overrides without dropping siblings", () => {
    const r = resolveGoalConfig({
      ...baseConfig,
      goal: {
        defaultBudget: { turnBudget: 2 },
        queue: { spawnCap: { maxQueueLength: 5 } },
      },
    });
    expect(r.defaultBudget.turnBudget).toBe(2);
    expect(r.defaultBudget.tokenBudget).toBe(500_000); // sibling preserved
    expect(r.queue.spawnCap.maxQueueLength).toBe(5);
    expect(r.queue.spawnCap.maxEnqueuesPerRun).toBe(3); // sibling preserved
  });
});

describe("recap config", () => {
  it("resolveRecapConfig returns sane defaults", () => {
    const r = resolveRecapConfig(baseConfig);
    expect(r.enabled).toBe(true);
    expect(r.maxChars).toBe(1500);
  });

  it("merges partial overrides, preserving siblings", () => {
    const r = resolveRecapConfig({ ...baseConfig, recap: { enabled: false } });
    expect(r.enabled).toBe(false);
    expect(r.maxChars).toBe(1500);
  });
});

describe("loop/goal/recap config split + compose round-trip", () => {
  it("round-trips losslessly", () => {
    const original: QdevBotConfig = {
      ...baseConfig,
      loop: { maxIterationsDefault: 7 },
      goal: {
        defaultBudget: { turnBudget: 9 },
        queue: { spawnCap: { maxEnqueuesPerRun: 1 } },
      },
      recap: { enabled: false, maxChars: 800 },
    };
    const s = splitOldConfig(original);
    const c = composeConfig(s.model, s.instrMcp, s.genericMcp, s.setting);
    expect(c.loop).toEqual({ maxIterationsDefault: 7 });
    expect(c.goal).toEqual({
      defaultBudget: { turnBudget: 9 },
      queue: { spawnCap: { maxEnqueuesPerRun: 1 } },
    });
    expect(c.recap).toEqual({ enabled: false, maxChars: 800 });
  });

  it("compose drops loop/goal/recap when absent in setting", () => {
    const c = composeConfig(
      { defaultModel: "x/y", thinkingLevel: "high", providers: {} },
      {},
      {},
      {},
    );
    expect(c.loop).toBeUndefined();
    expect(c.goal).toBeUndefined();
    expect(c.recap).toBeUndefined();
  });
});
