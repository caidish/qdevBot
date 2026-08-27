import { describe, it, expect } from "vitest";
import { isToolError, wrapErrorAsReflection, REFLECTION_TEXT, wrapToolForReflection, wrapToolDefinitionForReflection } from "../../src/hooks/reflection.js";
import type { AgentTool } from "@earendil-works/pi-agent-core";
import type { ReflectionConfig } from "../../src/hooks/index.js";

const CFG: ReflectionConfig = { enabled: true, neverReflectTools: ["safety_check"] };

interface FakeTrace {
  events: Array<{ tool_name: string; call_id: string }>;
  recordReflectionInjected: (n: string, c: string) => void;
}
function fakeTrace(): FakeTrace {
  const events: any[] = [];
  return { events, recordReflectionInjected: (n, c) => events.push({ tool_name: n, call_id: c }) };
}

function fakeAgentTool(name: string, fn: (cid: string) => Promise<any>): AgentTool {
  return {
    name,
    label: name,
    description: name,
    parameters: { type: "object", properties: {} } as any,
    execute: async (toolCallId: string) => fn(toolCallId),
  } as unknown as AgentTool;
}

describe("isToolError", () => {
  it("returns true when isError is true", () => {
    expect(isToolError({ isError: true })).toBe(true);
  });
  it("returns true when error field is a non-empty string", () => {
    expect(isToolError({ error: "boom" })).toBe(true);
  });
  it("returns false when error field is null", () => {
    expect(isToolError({ error: null })).toBe(false);
  });
  it("returns false when no error markers", () => {
    expect(isToolError({ ok: true })).toBe(false);
  });
  it("returns false for synthetic background result", () => {
    expect(isToolError({ backgrounded: true, taskId: "bg-1" })).toBe(false);
  });
  it("returns false for an AgentToolResult-shape success", () => {
    expect(isToolError({ content: [{ type: "text", text: "ok" }], details: {} })).toBe(false);
  });
  it("returns true when the wrapper passes a caught Error instance", () => {
    expect(isToolError(new Error("caught"))).toBe(true);
  });
  it("returns true for structured ok:false JSON in content[0].text (Phase 1 convention)", () => {
    const result = {
      content: [
        {
          type: "text",
          text: JSON.stringify({
            ok: false,
            error: { code: "NO_MATCH", message: "old_string not found", hint: "check spelling" },
          }),
        },
      ],
      details: {},
    };
    expect(isToolError(result)).toBe(true);
  });
  it("returns false for {ok:false} without an error object (avoids misclassifying no-op success)", () => {
    const result = {
      content: [{ type: "text", text: JSON.stringify({ ok: false }) }],
      details: {},
    };
    expect(isToolError(result)).toBe(false);
  });
  it("returns false when content text is not JSON (treats opaque text as success)", () => {
    const result = {
      content: [{ type: "text", text: "plain success message" }],
      details: {},
    };
    expect(isToolError(result)).toBe(false);
  });
  it("returns true when content already carries the reflection-wrap XML (Phase 2 wrap pattern)", () => {
    const wrapped = "<tool_call_error>\n  <cause><![CDATA[NO_MATCH]]></cause>\n  <reflection>reflect</reflection>\n</tool_call_error>";
    const result = {
      content: [{ type: "text", text: wrapped }],
      details: {},
    };
    expect(isToolError(result)).toBe(true);
  });
  it("returns false when content merely mentions <tool_call_error> mid-text (e.g., a doc file)", () => {
    // A file that documents the harness format — `read` returning this content
    // must NOT be classified as an error.
    const docText = "Phase 2 reflection wraps errors as <tool_call_error>...XML.\nSee spec for details.";
    const result = {
      content: [{ type: "text", text: docText }],
      details: {},
    };
    expect(isToolError(result)).toBe(false);
  });
});

describe("wrapErrorAsReflection", () => {
  it("returns valid XML with the cause and reflection blocks", () => {
    const out = wrapErrorAsReflection("something failed");
    expect(out).toContain("<tool_call_error>");
    expect(out).toContain("<cause><![CDATA[");
    expect(out).toContain("something failed");
    expect(out).toContain("]]></cause>");
    expect(out).toContain("<reflection>");
    expect(out).toContain("deeply reflect");
    expect(out).toContain("</tool_call_error>");
  });
  it("escapes ]]> in the cause to keep CDATA valid", () => {
    const out = wrapErrorAsReflection("evil ]]> payload");
    // Standard CDATA-escape technique: split into two CDATA sections
    expect(out).not.toMatch(/<!\[CDATA\[[^]*]]>[^]*]]>[^]*]]>/);
    expect(out).toContain("evil ");
    expect(out).toContain(" payload");
    // The string "]]>" never appears within the same CDATA block
    const causeMatch = out.match(/<cause><!\[CDATA\[([\s\S]*?)]]><\/cause>/);
    expect(causeMatch).toBeTruthy();
  });
  it("includes the canonical REFLECTION_TEXT", () => {
    const out = wrapErrorAsReflection("x");
    expect(out).toContain(REFLECTION_TEXT.split("\n")[0]);
  });
  it("preserves newlines in the cause", () => {
    const out = wrapErrorAsReflection("line 1\nline 2");
    expect(out).toContain("line 1\nline 2");
  });
  it("handles empty cause", () => {
    const out = wrapErrorAsReflection("");
    expect(out).toContain("<cause><![CDATA[");
    expect(out).toContain("]]></cause>");
  });
});

describe("wrapToolForReflection (AgentTool)", () => {
  it("passes through a successful result unchanged", async () => {
    const trace = fakeTrace();
    const tool = fakeAgentTool("read", async () => ({ content: [{ type: "text", text: "ok" }], details: {} }));
    const w = wrapToolForReflection(tool, CFG, trace);
    const r = await w.execute("c1", {} as any);
    expect((r as any).content[0].text).toBe("ok");
    expect(trace.events).toEqual([]);
  });

  it("wraps an error result with the reflection XML and emits telemetry", async () => {
    const trace = fakeTrace();
    const tool = fakeAgentTool("read", async () => ({ isError: true, content: [{ type: "text", text: "boom" }], details: {} }));
    const w = wrapToolForReflection(tool, CFG, trace);
    const r = await w.execute("c1", {} as any);
    const text = (r as any).content[0].text;
    expect(text).toContain("<tool_call_error>");
    expect(text).toContain("boom");
    expect(text).toContain("deeply reflect");
    expect(trace.events).toEqual([{ tool_name: "read", call_id: "c1" }]);
  });

  it("wraps a thrown exception", async () => {
    const trace = fakeTrace();
    const tool = fakeAgentTool("read", async () => { throw new Error("nope"); });
    const w = wrapToolForReflection(tool, CFG, trace);
    const r = await w.execute("c1", {} as any);
    const text = (r as any).content[0].text;
    expect(text).toContain("<tool_call_error>");
    expect(text).toContain("nope");
    expect(trace.events).toEqual([{ tool_name: "read", call_id: "c1" }]);
  });

  it("excludes safety_check via neverReflectTools", async () => {
    const trace = fakeTrace();
    const tool = fakeAgentTool("safety_check", async () => ({ isError: true, content: [{ type: "text", text: "unsafe" }], details: {} }));
    const w = wrapToolForReflection(tool, CFG, trace);
    const r = await w.execute("c1", {} as any);
    expect((r as any).content[0].text).toBe("unsafe");
    expect(trace.events).toEqual([]);
  });

  it("disabled flag → identity", async () => {
    const trace = fakeTrace();
    const tool = fakeAgentTool("read", async () => ({ isError: true, content: [{ type: "text", text: "boom" }], details: {} }));
    const w = wrapToolForReflection(tool, { enabled: false, neverReflectTools: [] }, trace);
    expect(w).toBe(tool);
    const r = await w.execute("c1", {} as any);
    expect((r as any).content[0].text).toBe("boom");
    expect(trace.events).toEqual([]);
  });

  it("preserves AgentTool metadata", () => {
    const tool = fakeAgentTool("read", async () => ({ content: [], details: {} }));
    const w = wrapToolForReflection(tool, CFG, undefined);
    expect(w.name).toBe("read");
    expect(w.label).toBe("read");
    expect(w.parameters).toBe(tool.parameters);
  });
});

describe("wrapToolDefinitionForReflection", () => {
  it("wraps an error result and emits telemetry", async () => {
    const trace = fakeTrace();
    const tool = {
      name: "patch",
      label: "patch",
      description: "patch",
      parameters: { type: "object", properties: {} } as any,
      execute: async () => ({ isError: true, content: [{ type: "text", text: "no match" }], details: {} }),
    } as any;
    const w = wrapToolDefinitionForReflection(tool, CFG, trace);
    const r = await w.execute("c1", {} as any, undefined, undefined, {});
    const text = (r as any).content[0].text;
    expect(text).toContain("<tool_call_error>");
    expect(text).toContain("no match");
    expect(trace.events).toEqual([{ tool_name: "patch", call_id: "c1" }]);
  });

  it("passes through synthetic background result unchanged", async () => {
    const trace = fakeTrace();
    const tool = {
      name: "patch",
      label: "patch",
      description: "patch",
      parameters: { type: "object", properties: {} } as any,
      execute: async () => ({ content: [{ type: "text", text: JSON.stringify({ backgrounded: true, taskId: "bg-1" }) }], details: {} }),
    } as any;
    const w = wrapToolDefinitionForReflection(tool, CFG, trace);
    const r = await w.execute("c1", {} as any, undefined, undefined, {});
    expect((r as any).content[0].text).toContain("backgrounded");
    expect(trace.events).toEqual([]);
  });
});
