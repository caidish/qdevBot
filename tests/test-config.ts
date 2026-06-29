import { describe, it, expect } from "vitest";
import { splitOldConfig, composeConfig, type QdevBotConfig } from "../src/config.js";
import { resolveHooksConfig, DEFAULT_HOOKS } from "../src/hooks/index.js";

const baseConfig: QdevBotConfig = {
  models: { providers: {} },
  agent: { defaultModel: "x/y", workspace: "/tmp/ws", thinkingLevel: "high" },
  mcp: {},
};

describe("hooks config", () => {
  it("DEFAULT_HOOKS has the documented defaults", () => {
    expect(DEFAULT_HOOKS).toEqual({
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
    });
  });

  it("resolveHooksConfig returns defaults when hooks field missing", () => {
    expect(resolveHooksConfig(baseConfig)).toEqual(DEFAULT_HOOKS);
  });

  it("resolveHooksConfig merges partial doomLoop overrides", () => {
    const c = { ...baseConfig, hooks: { doomLoop: { threshold: 2 } } };
    const r = resolveHooksConfig(c);
    expect(r.doomLoop.threshold).toBe(2);
    expect(r.doomLoop.errorCorrelationRequired).toBe(true);
    expect(r.doomLoop.enabled).toBe(true);
  });

  it("resolveHooksConfig merges partial reflection overrides", () => {
    const c = { ...baseConfig, hooks: { reflection: { enabled: false } } };
    const r = resolveHooksConfig(c);
    expect(r.reflection.enabled).toBe(false);
    expect(r.reflection.neverReflectTools).toEqual(["safety_check"]);
  });

  it("splitOldConfig + composeConfig round-trips profile and hooks losslessly", () => {
    const original: QdevBotConfig = {
      ...baseConfig,
      profile: "coding",
      hooks: { doomLoop: { threshold: 2 }, reflection: { enabled: false } },
    };
    const split = splitOldConfig(original);
    const composed = composeConfig(split.model, split.instrMcp, split.genericMcp, split.setting);
    expect(composed.profile).toBe("coding");
    expect(composed.hooks).toEqual({
      doomLoop: { threshold: 2 },
      reflection: { enabled: false },
    });
  });

  it("composeConfig drops hooks/profile when absent in setting", () => {
    const c = composeConfig(
      { defaultModel: "x/y", thinkingLevel: "high", providers: {} },
      {},
      {},
      {},
    );
    expect(c.profile).toBeUndefined();
    expect(c.hooks).toBeUndefined();
  });
});
