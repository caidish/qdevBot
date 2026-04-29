import { describe, it, expect } from "vitest";
import { buildQdevBotSystemPrompt, PromptMode } from "../../src/prompts/index.js";
import { resolveHooksConfig, resolveToolsConfig } from "../../src/config.js";
import { wrapToolForReflection } from "../../src/hooks/reflection.js";
import { wrapToolForBackground } from "../../src/background/wrapper.js";
import { TraceEmitter } from "../../src/telemetry/trace.js";
import { mkdtempSync, readFileSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BackgroundTaskManager } from "../../src/background/manager.js";
import { BackgroundSignal } from "../../src/background/signal.js";

describe("Phase 2 wiring", () => {
  it("buildQdevBotSystemPrompt with profile=coding includes coding section", () => {
    const out = buildQdevBotSystemPrompt({
      mode: PromptMode.Sub,
      workspaceDir: "/tmp/x",
      activeTools: ["read", "bash", "write"],
      mcpToolNames: [],
      profile: "coding",
    } as any);
    expect(out).toContain("## Coding profile");
    expect(out).toContain("Verify, don't assume");
  });

  it("buildQdevBotSystemPrompt with profile=measurement omits coding section", () => {
    const out = buildQdevBotSystemPrompt({
      mode: PromptMode.Sub,
      workspaceDir: "/tmp/x",
      activeTools: ["read", "bash", "write"],
      mcpToolNames: [],
      profile: "measurement",
    } as any);
    expect(out).not.toContain("## Coding profile");
  });

  it("background wrapper output is not treated as error by reflection wrapper", async () => {
    // Build a synthetic background-style result
    const innerTool = {
      name: "fake",
      label: "fake",
      description: "fake",
      parameters: { type: "object", properties: {} } as any,
      execute: async () => ({
        content: [{ type: "text", text: JSON.stringify({ backgrounded: true, taskId: "bg-1" }) }],
        details: {},
      }),
    } as any;

    const cfg = resolveHooksConfig({
      models: { providers: {} },
      agent: { defaultModel: "x/y", workspace: "/tmp/ws", thinkingLevel: "high" },
      mcp: {},
    });
    const reflected = wrapToolForReflection(innerTool, cfg.reflection, undefined);
    const r = await reflected.execute("c1", {} as any);
    const text = (r as any).content[0].text;
    expect(text).toContain("backgrounded");
    expect(text).not.toContain("<tool_call_error>");
  });

  it("a thrown exception is wrapped by reflection (after passing background)", async () => {
    const inner = {
      name: "fake",
      label: "fake",
      description: "fake",
      parameters: { type: "object", properties: {} } as any,
      execute: async () => { throw new Error("integration-boom"); },
    } as any;

    const mgr = new BackgroundTaskManager();
    const sig = new BackgroundSignal();
    const bgWrapped = wrapToolForBackground(inner, {
      autoBackgroundMs: 0, // disable timeout so the throw passes through
      manager: mgr,
      signal: sig,
    });
    const cfg = resolveHooksConfig({
      models: { providers: {} },
      agent: { defaultModel: "x/y", workspace: "/tmp/ws", thinkingLevel: "high" },
      mcp: {},
    });
    const reflected = wrapToolForReflection(bgWrapped, cfg.reflection, undefined);
    const r = await reflected.execute("c1", {} as any);
    const text = (r as any).content[0].text;
    expect(text).toContain("<tool_call_error>");
    expect(text).toContain("integration-boom");
    mgr.dispose();
    sig.dispose();
  });

  it("TraceEmitter agent_start carries profile field through to disk", () => {
    const dir = mkdtempSync(join(tmpdir(), "trace-int-"));
    const path = join(dir, "trace.jsonl");
    const t = new TraceEmitter(path);
    t.emit({ type: "agent_start", model: "test/x", profile: "coding" });
    expect(existsSync(path)).toBe(true);
    const obj = JSON.parse(readFileSync(path, "utf-8").trim());
    expect(obj.type).toBe("agent_start");
    expect(obj.profile).toBe("coding");
    rmSync(dir, { recursive: true, force: true });
  });

  it("resolveToolsConfig + resolveHooksConfig produce a complete set of defaults", () => {
    const cfg = {
      models: { providers: {} },
      agent: { defaultModel: "x/y", workspace: "/tmp/ws", thinkingLevel: "high" as const },
      mcp: {},
    };
    const tools = resolveToolsConfig(cfg);
    const hooks = resolveHooksConfig(cfg);
    expect(tools.patch.validation.enabled).toBe(true); // legacy default
    expect(hooks.doomLoop.threshold).toBe(3);
    expect(hooks.reflection.neverReflectTools).toContain("safety_check");
  });
});
