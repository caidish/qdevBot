import { describe, it, expect } from "vitest";
import { canonicalizeArgs } from "../../src/hooks/doom-loop.js";

describe("canonicalizeArgs", () => {
  it("returns a stable string for identical args", () => {
    expect(canonicalizeArgs({ a: 1, b: 2 })).toBe(canonicalizeArgs({ a: 1, b: 2 }));
  });

  it("sorts top-level keys alphabetically", () => {
    expect(canonicalizeArgs({ b: 2, a: 1 })).toBe(canonicalizeArgs({ a: 1, b: 2 }));
  });

  it("sorts nested object keys recursively", () => {
    expect(canonicalizeArgs({ x: { b: 2, a: 1 } })).toBe(canonicalizeArgs({ x: { a: 1, b: 2 } }));
  });

  it("preserves array order (arrays are positional)", () => {
    expect(canonicalizeArgs([1, 2, 3])).not.toBe(canonicalizeArgs([3, 2, 1]));
  });

  it("handles null and undefined args as empty signature", () => {
    expect(canonicalizeArgs(null)).toBe("");
    expect(canonicalizeArgs(undefined)).toBe("");
  });

  it("handles primitives", () => {
    expect(canonicalizeArgs("x")).toBe('"x"');
    expect(canonicalizeArgs(42)).toBe("42");
  });

  it("handles unstringifiable input by returning empty string (never throws)", () => {
    const circ: any = {};
    circ.self = circ;
    expect(() => canonicalizeArgs(circ)).not.toThrow();
    expect(canonicalizeArgs(circ)).toBe("");
  });
});

import { extractSignatures, extractErrorMap } from "../../src/hooks/doom-loop.js";
import type { AgentMessage } from "@earendil-works/pi-agent-core";

function asstWithToolUse(id: string, name: string, args: unknown): AgentMessage {
  return {
    role: "assistant",
    content: [{ type: "toolCall", id, name, arguments: args } as any],
  } as unknown as AgentMessage;
}
function toolResult(id: string, text: string, isError = false): AgentMessage {
  return {
    role: "toolResult",
    toolCallId: id,
    toolName: "x",
    content: [{ type: "text", text }],
    isError,
  } as unknown as AgentMessage;
}

describe("extractSignatures", () => {
  it("returns empty array for an empty conversation", () => {
    expect(extractSignatures([])).toEqual([]);
  });

  it("extracts a single tool call", () => {
    const m = [asstWithToolUse("c1", "read", { path: "x" })];
    const sigs = extractSignatures(m);
    expect(sigs).toEqual([{ toolName: "read", canonicalArgs: '{"path":"x"}', callId: "c1" }]);
  });

  it("extracts multiple tool calls in chronological order", () => {
    const m = [
      asstWithToolUse("c1", "read", { path: "x" }),
      toolResult("c1", "ok"),
      asstWithToolUse("c2", "patch", { path: "x" }),
      toolResult("c2", "ok"),
    ];
    const sigs = extractSignatures(m);
    expect(sigs.map((s) => s.toolName)).toEqual(["read", "patch"]);
  });

  it("canonicalizes args so key order doesn't matter", () => {
    const m = [
      asstWithToolUse("c1", "read", { a: 1, b: 2 }),
      asstWithToolUse("c2", "read", { b: 2, a: 1 }),
    ];
    const sigs = extractSignatures(m);
    expect(sigs[0].canonicalArgs).toBe(sigs[1].canonicalArgs);
  });

  it("skips tool_use blocks with no resolvable name (defensive)", () => {
    const malformed = {
      role: "assistant",
      content: [{ type: "toolCall", id: "x", arguments: {} } as any],
    } as unknown as AgentMessage;
    expect(extractSignatures([malformed])).toEqual([]);
  });
});

describe("extractErrorMap", () => {
  it("returns empty map when no tool results present", () => {
    const m = [asstWithToolUse("c1", "read", {})];
    expect(extractErrorMap(m).size).toBe(0);
  });

  it("records is_error: true results", () => {
    const m = [
      asstWithToolUse("c1", "read", {}),
      toolResult("c1", "boom", true),
    ];
    expect(extractErrorMap(m).get("c1")).toBe(true);
  });

  it("records is_error: false results", () => {
    const m = [
      asstWithToolUse("c1", "read", {}),
      toolResult("c1", "ok", false),
    ];
    expect(extractErrorMap(m).get("c1")).toBe(false);
  });

  it("records structured ok:false JSON in content as error even when isError=false (Phase 1 convention)", () => {
    const errBody = JSON.stringify({
      ok: false,
      error: { code: "NO_MATCH", message: "old_string not found", hint: "check spelling" },
    });
    const m = [
      asstWithToolUse("c1", "patch", { file_path: "/tmp/x.txt", old_string: "Y", new_string: "Z" }),
      toolResult("c1", errBody, false),
    ];
    expect(extractErrorMap(m).get("c1")).toBe(true);
  });

  it("does NOT record {ok:false} without an error object as an error", () => {
    const m = [
      asstWithToolUse("c1", "patch", {}),
      toolResult("c1", JSON.stringify({ ok: false }), false),
    ];
    expect(extractErrorMap(m).get("c1")).toBe(false);
  });

  it("does NOT record opaque non-JSON content text as an error", () => {
    const m = [
      asstWithToolUse("c1", "bash", { command: "echo hello" }),
      toolResult("c1", "hello\n", false),
    ];
    expect(extractErrorMap(m).get("c1")).toBe(false);
  });

  it("records reflection-wrapped <tool_call_error> XML as error (Phase 2 wrap pattern)", () => {
    const wrapped = "<tool_call_error>\n  <cause><![CDATA[NO_MATCH]]></cause>\n  <reflection>reflect</reflection>\n</tool_call_error>";
    const m = [
      asstWithToolUse("c1", "patch", { file_path: "/tmp/x.txt", old_string: "Y", new_string: "Z" }),
      toolResult("c1", wrapped, false),
    ];
    expect(extractErrorMap(m).get("c1")).toBe(true);
  });
});

import { findRepeatingPattern, hasErrorMajority } from "../../src/hooks/doom-loop.js";

describe("findRepeatingPattern", () => {
  const T = 3;
  it("returns null for an empty sequence", () => {
    expect(findRepeatingPattern([], T)).toBeNull();
  });

  it("returns null for a single element below threshold", () => {
    expect(findRepeatingPattern(["A"], T)).toBeNull();
  });

  it("returns null for two consecutive identical (below threshold)", () => {
    expect(findRepeatingPattern(["A", "A"], T)).toBeNull();
  });

  it("detects three consecutive identical at length 1", () => {
    expect(findRepeatingPattern(["A", "A", "A"], T)).toEqual({ patternLength: 1, repetitions: 3 });
  });

  it("detects [A,B][A,B][A,B] at length 2", () => {
    expect(findRepeatingPattern(["A","B","A","B","A","B"], T)).toEqual({ patternLength: 2, repetitions: 3 });
  });

  it("detects [A,B,C]x3 at length 3", () => {
    expect(findRepeatingPattern(["A","B","C","A","B","C","A","B","C"], T)).toEqual({ patternLength: 3, repetitions: 3 });
  });

  it("returns null when the trailing partial pattern is incomplete", () => {
    expect(findRepeatingPattern(["A","B","C","A","B"], T)).toBeNull();
  });

  it("does not detect when most recent breaks the pattern", () => {
    expect(findRepeatingPattern(["A","A","B"], T)).toBeNull();
  });

  it("detects the [4,5]x3 suffix in a longer mixed history", () => {
    const seq = ["1","2","3","1","2","3","4","5","4","5","4","5"];
    expect(findRepeatingPattern(seq, T)).toEqual({ patternLength: 2, repetitions: 3 });
  });

  it("custom threshold of 2 fires earlier", () => {
    expect(findRepeatingPattern(["A","A"], 2)).toEqual({ patternLength: 1, repetitions: 2 });
  });

  it("prefers shorter patterns when both match (consecutive-identical takes precedence)", () => {
    // [A,A,A] is length-1 x3; do not return length-3 x1
    expect(findRepeatingPattern(["A","A","A"], T)?.patternLength).toBe(1);
  });
});

import type { Signature } from "../../src/hooks/doom-loop.js";

describe("hasErrorMajority", () => {
  function sigs(callIds: string[]): Signature[] {
    return callIds.map((id) => ({ toolName: "x", canonicalArgs: "{}", callId: id }));
  }

  it("returns true when all matched calls errored (1.0 ≥ 0.5)", () => {
    const errs = new Map([["c1", true], ["c2", true], ["c3", true]]);
    expect(hasErrorMajority(sigs(["c1","c2","c3"]), errs, 0.5)).toBe(true);
  });

  it("returns false when no matched calls errored (0.0 < 0.5)", () => {
    const errs = new Map([["c1", false], ["c2", false], ["c3", false]]);
    expect(hasErrorMajority(sigs(["c1","c2","c3"]), errs, 0.5)).toBe(false);
  });

  it("returns true at exactly the fraction (0.5 ≥ 0.5)", () => {
    const errs = new Map([["c1", true], ["c2", false], ["c3", true], ["c4", false]]);
    expect(hasErrorMajority(sigs(["c1","c2","c3","c4"]), errs, 0.5)).toBe(true);
  });

  it("returns false when below the fraction (0.5 < 0.66)", () => {
    const errs = new Map([["c1", true], ["c2", false], ["c3", true], ["c4", false]]);
    expect(hasErrorMajority(sigs(["c1","c2","c3","c4"]), errs, 0.66)).toBe(false);
  });

  it("treats unknown call IDs as non-error (no entry in map)", () => {
    const errs = new Map([["c1", true]]);
    expect(hasErrorMajority(sigs(["c1","c2"]), errs, 0.5)).toBe(true);
    expect(hasErrorMajority(sigs(["c1","c2","c3","c4"]), errs, 0.5)).toBe(false);
  });

  it("returns false on empty signature list (vacuously)", () => {
    expect(hasErrorMajority([], new Map(), 0.5)).toBe(false);
  });
});

import { createDoomLoopTransform } from "../../src/hooks/doom-loop.js";
import type { DoomLoopConfig } from "../../src/hooks/index.js";

const CFG: DoomLoopConfig = {
  enabled: true,
  threshold: 3,
  errorCorrelationRequired: true,
  errorMajorityFraction: 0.5,
  bridgeDegradedThreshold: 4,
};

interface FakeTrace {
  events: Array<{ pattern_length: number; repetitions: number; suppressed_by_guard: boolean }>;
  recordDoomLoop: (info: any) => void;
}
function fakeTrace(): FakeTrace {
  const events: any[] = [];
  return { events, recordDoomLoop: (i) => events.push(i) };
}

describe("createDoomLoopTransform", () => {
  it("disabled flag short-circuits to identity", async () => {
    const t = createDoomLoopTransform({ ...CFG, enabled: false }, undefined);
    const m: AgentMessage[] = [];
    expect(await t(m)).toBe(m);
  });

  it("returns input unchanged when no pattern", async () => {
    const t = createDoomLoopTransform(CFG, undefined);
    const m = [asstWithToolUse("c1", "read", { p: "x" })];
    expect((await t(m)).length).toBe(1);
  });

  it("appends a synthetic user message when 3 errored calls match", async () => {
    const t = createDoomLoopTransform(CFG, undefined);
    const m: AgentMessage[] = [];
    for (let i = 0; i < 3; i++) {
      m.push(asstWithToolUse(`c${i}`, "read", { p: "x" }));
      m.push(toolResult(`c${i}`, "boom", true));
    }
    const out = await t(m);
    expect(out.length).toBe(m.length + 1);
    const last = out[out.length - 1] as any;
    expect(last.role).toBe("user");
    const text = Array.isArray(last.content) ? last.content[0].text : last.content;
    expect(text).toContain("<system-reminder>");
    expect(text).toContain("repetitive loop");
  });

  it("suppresses detection when matched calls all succeeded (polling)", async () => {
    const trace = fakeTrace();
    const t = createDoomLoopTransform(CFG, trace);
    const m: AgentMessage[] = [];
    for (let i = 0; i < 3; i++) {
      m.push(asstWithToolUse(`c${i}`, "instrmcp", { call: "get_voltage" }));
      m.push(toolResult(`c${i}`, "1.5V", false));
    }
    const out = await t(m);
    expect(out.length).toBe(m.length); // no append
    expect(trace.events).toEqual([
      { pattern_length: 1, repetitions: 3, suppressed_by_guard: true },
    ]);
  });

  it("fires for all-success pattern when errorCorrelationRequired = false", async () => {
    const t = createDoomLoopTransform({ ...CFG, errorCorrelationRequired: false }, undefined);
    const m: AgentMessage[] = [];
    for (let i = 0; i < 3; i++) {
      m.push(asstWithToolUse(`c${i}`, "instrmcp", { call: "get_voltage" }));
      m.push(toolResult(`c${i}`, "1.5V", false));
    }
    const out = await t(m);
    expect(out.length).toBe(m.length + 1);
  });

  it("dedups: same loop on consecutive calls injects only once", async () => {
    const trace = fakeTrace();
    const t = createDoomLoopTransform(CFG, trace);
    const m: AgentMessage[] = [];
    for (let i = 0; i < 3; i++) {
      m.push(asstWithToolUse(`c${i}`, "read", { p: "x" }));
      m.push(toolResult(`c${i}`, "boom", true));
    }
    const out1 = await t([...m]);
    const out2 = await t([...m]);
    expect(out1.length - m.length).toBe(1);
    expect(out2.length - m.length).toBe(0); // no second injection
    expect(trace.events.length).toBe(1);
  });

  it("re-fires when the loop extends from 3 to 4 repetitions", async () => {
    const t = createDoomLoopTransform(CFG, undefined);
    const m: AgentMessage[] = [];
    for (let i = 0; i < 3; i++) {
      m.push(asstWithToolUse(`c${i}`, "read", { p: "x" }));
      m.push(toolResult(`c${i}`, "boom", true));
    }
    const out1 = await t([...m]);
    expect(out1.length - m.length).toBe(1);

    m.push(asstWithToolUse("c3", "read", { p: "x" }));
    m.push(toolResult("c3", "boom", true));
    const out2 = await t([...m]);
    expect(out2.length - m.length).toBe(1); // re-injected
  });

  it("does not crash when an internal helper throws (graceful degrade)", async () => {
    const t = createDoomLoopTransform(CFG, undefined);
    // Pass a malformed message that breaks message walking
    const broken = [{ role: "assistant" }] as unknown as AgentMessage[];
    expect(await t(broken)).toBe(broken);
  });

  it("dedups SUPPRESSED events too — polling pattern emits trace once across turns", async () => {
    const trace = fakeTrace();
    const t = createDoomLoopTransform(CFG, trace);
    const buildMessages = (n: number) => {
      const out: AgentMessage[] = [];
      for (let i = 0; i < n; i++) {
        out.push(asstWithToolUse(`c${i}`, "instrmcp", { call: "get_voltage" }));
        out.push(toolResult(`c${i}`, "1.5V", false));
      }
      return out;
    };
    await t(buildMessages(3));
    await t(buildMessages(3)); // identical polling — dedup
    await t(buildMessages(3));
    expect(trace.events.length).toBe(1);
  });

  it("re-emits suppressed event when polling extends", async () => {
    const trace = fakeTrace();
    const t = createDoomLoopTransform(CFG, trace);
    const buildMessages = (n: number) => {
      const out: AgentMessage[] = [];
      for (let i = 0; i < n; i++) {
        out.push(asstWithToolUse(`c${i}`, "instrmcp", { call: "get_voltage" }));
        out.push(toolResult(`c${i}`, "1.5V", false));
      }
      return out;
    };
    await t(buildMessages(3));
    await t(buildMessages(4)); // extended — should re-emit
    expect(trace.events.length).toBe(2);
    expect(trace.events[1].repetitions).toBe(4);
  });
});

// ═══════════════════════════════════════════════════════════════════
// Issue #9: Inspect-getsource introspection-tarpit detector
// ═══════════════════════════════════════════════════════════════════

import { findInspectGetsourceLoop } from "../../src/hooks/doom-loop.js";

describe("findInspectGetsourceLoop", () => {
  it("returns null when no signatures contain inspect.getsource", () => {
    expect(
      findInspectGetsourceLoop(
        [
          { toolName: "read", canonicalArgs: '{"path":"x"}', callId: "c1" },
          { toolName: "read", canonicalArgs: '{"path":"y"}', callId: "c2" },
        ],
        3,
      ),
    ).toBeNull();
  });

  it("returns null when fewer than threshold consecutive trailing calls match", () => {
    const sigs: Signature[] = [
      { toolName: "notebook_add_cell", canonicalArgs: '{"source":"inspect.getsource(A)"}', callId: "c1" },
      { toolName: "notebook_add_cell", canonicalArgs: '{"source":"inspect.getsource(B)"}', callId: "c2" },
    ];
    expect(findInspectGetsourceLoop(sigs, 3)).toBeNull();
  });

  it("detects 3 consecutive trailing inspect.getsource calls", () => {
    const sigs: Signature[] = [
      { toolName: "notebook_add_cell", canonicalArgs: '{"source":"inspect.getsource(A)"}', callId: "c1" },
      { toolName: "notebook_add_cell", canonicalArgs: '{"source":"inspect.getsource(B)"}', callId: "c2" },
      { toolName: "notebook_add_cell", canonicalArgs: '{"source":"inspect.getsource(C)"}', callId: "c3" },
    ];
    expect(findInspectGetsourceLoop(sigs, 3)).toEqual({ count: 3 });
  });

  it("counts more than 3 consecutive calls", () => {
    const sigs: Signature[] = Array.from({ length: 5 }, (_, i) => ({
      toolName: "notebook_add_cell",
      canonicalArgs: `{"source":"inspect.getsource(X${i})"}`,
      callId: `c${i}`,
    }));
    expect(findInspectGetsourceLoop(sigs, 3)).toEqual({ count: 5 });
  });

  it("only counts the trailing run, not earlier inspect calls", () => {
    const sigs: Signature[] = [
      { toolName: "notebook_add_cell", canonicalArgs: '{"source":"inspect.getsource(A)"}', callId: "c1" },
      { toolName: "notebook_add_cell", canonicalArgs: '{"source":"x.measure()"}', callId: "c2" }, // breaks chain
      { toolName: "notebook_add_cell", canonicalArgs: '{"source":"inspect.getsource(B)"}', callId: "c3" },
      { toolName: "notebook_add_cell", canonicalArgs: '{"source":"inspect.getsource(C)"}', callId: "c4" },
    ];
    expect(findInspectGetsourceLoop(sigs, 3)).toBeNull();
  });

  it("matches across different notebook tools (any tool with inspect.getsource in args)", () => {
    const sigs: Signature[] = [
      { toolName: "notebook_add_cell", canonicalArgs: '{"source":"inspect.getsource(A)"}', callId: "c1" },
      { toolName: "notebook_execute_active_cell", canonicalArgs: '{"timeout":5}', callId: "c2" },
      { toolName: "notebook_add_cell", canonicalArgs: '{"source":"inspect.getsource(B)"}', callId: "c3" },
      { toolName: "notebook_execute_active_cell", canonicalArgs: '{"timeout":5}', callId: "c4" },
      { toolName: "notebook_add_cell", canonicalArgs: '{"source":"inspect.getsource(C)"}', callId: "c5" },
    ];
    // Trailing run is "inspect / not / inspect / not / inspect" — only the last 1 trails the chain
    // but we count tool calls whose args contain inspect.getsource regardless of position,
    // measured from the most recent backwards while ANY of the last K calls contain it.
    // Spec for this test: detector counts consecutive matching from the end where matches >= threshold.
    // The chain breaks at execute_active_cell, so this should not fire.
    expect(findInspectGetsourceLoop(sigs, 3)).toBeNull();
  });
});

describe("createDoomLoopTransform — inspect-getsource branch", () => {
  it("appends a templates-pointer reminder when 3 trailing inspect.getsource calls land", async () => {
    const t = createDoomLoopTransform(CFG, undefined);
    const m: AgentMessage[] = [];
    for (let i = 0; i < 3; i++) {
      m.push(asstWithToolUse(`g${i}`, "notebook_add_cell", { source: `inspect.getsource(Sweep2D_${i})` }));
      // No tool result needed — detector reads only from assistant tool calls.
    }
    const out = await t(m);
    expect(out.length).toBe(m.length + 1);
    const last = out[out.length - 1] as any;
    expect(last.role).toBe("user");
    const text = Array.isArray(last.content) ? last.content[0].text : last.content;
    expect(text).toContain("inspect.getsource");
    expect(text).toContain("instrmcp");
    expect(text).toContain("resource_uri");
  });

  it("dedups: same trailing inspect run on consecutive turns injects only once", async () => {
    const t = createDoomLoopTransform(CFG, undefined);
    const m: AgentMessage[] = [];
    for (let i = 0; i < 3; i++) {
      m.push(asstWithToolUse(`g${i}`, "notebook_add_cell", { source: `inspect.getsource(X${i})` }));
    }
    const out1 = await t([...m]);
    const out2 = await t([...m]);
    expect(out1.length - m.length).toBe(1);
    expect(out2.length - m.length).toBe(0);
  });

  it("re-fires when the inspect chain extends from 3 to 4", async () => {
    const t = createDoomLoopTransform(CFG, undefined);
    const m: AgentMessage[] = [];
    for (let i = 0; i < 3; i++) {
      m.push(asstWithToolUse(`g${i}`, "notebook_add_cell", { source: `inspect.getsource(X${i})` }));
    }
    const out1 = await t([...m]);
    expect(out1.length - m.length).toBe(1);
    m.push(asstWithToolUse("g3", "notebook_add_cell", { source: "inspect.getsource(X3)" }));
    const out2 = await t([...m]);
    expect(out2.length - m.length).toBe(1);
  });

  it("does not fire when inspect calls are interleaved with other tools", async () => {
    const t = createDoomLoopTransform(CFG, undefined);
    const m: AgentMessage[] = [];
    m.push(asstWithToolUse("g0", "notebook_add_cell", { source: "inspect.getsource(A)" }));
    m.push(asstWithToolUse("g1", "qcodes_get_parameter_values", { instrument: "dac1" }));
    m.push(asstWithToolUse("g2", "notebook_add_cell", { source: "inspect.getsource(B)" }));
    m.push(asstWithToolUse("g3", "qcodes_get_parameter_values", { instrument: "dac1" }));
    m.push(asstWithToolUse("g4", "notebook_add_cell", { source: "inspect.getsource(C)" }));
    const out = await t(m);
    expect(out.length).toBe(m.length); // not enough trailing matches in a row
  });
});

import {
  extractResultTextMap,
  isNotebookBridgeCall,
  isBridgeDegradedResult,
  findNotebookBridgeDegraded,
} from "../../src/hooks/doom-loop.js";

// Helpers for notebook-bridge tests: qdevbot routes instrMCP via the `instrmcp`
// proxy, so the real tool name lives in args.tool.
function nbCall(id: string, tool: string): AgentMessage {
  return asstWithToolUse(id, "instrmcp", { tool, args: {} });
}
const TIMEOUT_RESULT = JSON.stringify({ success: false, error: "Timeout waiting for frontend response after 2.0s" });
const EXEC_TIMEOUT_RESULT = JSON.stringify({ status: "timeout", executed: true, has_output: false });
const STALE_RESULT = JSON.stringify({ cell_content: "x", is_stale: true, age_ms: 120000 });
const OK_RESULT = JSON.stringify({ success: true });

describe("isNotebookBridgeCall", () => {
  it("matches frontend-bridge notebook tools via the instrmcp proxy", () => {
    expect(isNotebookBridgeCall(extractSignatures([nbCall("c1", "notebook_add_cell")])[0])).toBe(true);
    expect(isNotebookBridgeCall(extractSignatures([nbCall("c1", "notebook_execute_active_cell")])[0])).toBe(true);
    expect(isNotebookBridgeCall(extractSignatures([nbCall("c1", "notebook_move_cursor")])[0])).toBe(true);
  });
  it("excludes kernel/server-side notebook tools that survive a dead bridge", () => {
    expect(isNotebookBridgeCall(extractSignatures([nbCall("c1", "notebook_list_variables")])[0])).toBe(false);
    expect(isNotebookBridgeCall(extractSignatures([nbCall("c1", "notebook_server_status")])[0])).toBe(false);
  });
  it("excludes non-instrmcp tools", () => {
    expect(isNotebookBridgeCall(extractSignatures([asstWithToolUse("c1", "bash", { cmd: "ls" })])[0])).toBe(false);
  });
});

describe("isBridgeDegradedResult", () => {
  it("flags frontend timeout, exec timeout, and stale snapshot", () => {
    expect(isBridgeDegradedResult(TIMEOUT_RESULT)).toBe(true);
    expect(isBridgeDegradedResult(EXEC_TIMEOUT_RESULT)).toBe(true);
    expect(isBridgeDegradedResult(STALE_RESULT)).toBe(true);
    expect(isBridgeDegradedResult("No active frontend connection for kernel abc")).toBe(true);
  });
  it("does not flag healthy results or empty text", () => {
    expect(isBridgeDegradedResult(OK_RESULT)).toBe(false);
    expect(isBridgeDegradedResult(JSON.stringify({ stale: false }))).toBe(false);
    expect(isBridgeDegradedResult("")).toBe(false);
  });
});

describe("findNotebookBridgeDegraded", () => {
  function build(pairs: Array<[string, string]>): AgentMessage[] {
    const m: AgentMessage[] = [];
    pairs.forEach(([tool, result], i) => {
      m.push(nbCall(`c${i}`, tool));
      m.push(toolResult(`c${i}`, result));
    });
    return m;
  }
  it("fires when >= threshold consecutive bridge calls are degraded", () => {
    const m = build([
      ["notebook_add_cell", TIMEOUT_RESULT],
      ["notebook_execute_active_cell", EXEC_TIMEOUT_RESULT],
      ["notebook_move_cursor", TIMEOUT_RESULT],
      ["notebook_read_active_cell", STALE_RESULT],
    ]);
    const r = findNotebookBridgeDegraded(extractSignatures(m), extractResultTextMap(m), 4);
    expect(r).toEqual({ count: 4 });
  });
  it("returns null below threshold", () => {
    const m = build([
      ["notebook_add_cell", TIMEOUT_RESULT],
      ["notebook_execute_active_cell", EXEC_TIMEOUT_RESULT],
    ]);
    expect(findNotebookBridgeDegraded(extractSignatures(m), extractResultTextMap(m), 4)).toBeNull();
  });
  it("only counts the trailing degraded run (a healthy result breaks it)", () => {
    const m = build([
      ["notebook_add_cell", TIMEOUT_RESULT],
      ["notebook_add_cell", OK_RESULT], // healthy: breaks the run
      ["notebook_execute_active_cell", EXEC_TIMEOUT_RESULT],
      ["notebook_move_cursor", TIMEOUT_RESULT],
      ["notebook_read_content", STALE_RESULT],
    ]);
    // trailing degraded run = 3 (< threshold 4)
    expect(findNotebookBridgeDegraded(extractSignatures(m), extractResultTextMap(m), 4)).toBeNull();
  });
  it("ignores interspersed non-bridge calls (counts bridge calls in order)", () => {
    const m: AgentMessage[] = [];
    const seq: Array<[string, string]> = [
      ["notebook_add_cell", TIMEOUT_RESULT],
      ["notebook_execute_active_cell", EXEC_TIMEOUT_RESULT],
      ["notebook_move_cursor", TIMEOUT_RESULT],
      ["notebook_read_content", TIMEOUT_RESULT],
    ];
    seq.forEach(([tool, result], i) => {
      m.push(nbCall(`c${i}`, tool));
      m.push(toolResult(`c${i}`, result));
      // interleave a healthy non-bridge qcodes read
      m.push(asstWithToolUse(`q${i}`, "instrmcp", { tool: "qcodes_get_parameter_values", args: {} }));
      m.push(toolResult(`q${i}`, "1.5V"));
    });
    const r = findNotebookBridgeDegraded(extractSignatures(m), extractResultTextMap(m), 4);
    expect(r).toEqual({ count: 4 });
  });
});

describe("createDoomLoopTransform — notebook bridge degraded", () => {
  it("injects the bridge reminder when the bridge is degraded", async () => {
    const t = createDoomLoopTransform(CFG, undefined);
    const m: AgentMessage[] = [];
    const tools = ["notebook_add_cell", "notebook_execute_active_cell", "notebook_move_cursor", "notebook_add_cell"];
    tools.forEach((tool, i) => {
      m.push(nbCall(`c${i}`, tool));
      m.push(toolResult(`c${i}`, i % 2 === 0 ? TIMEOUT_RESULT : EXEC_TIMEOUT_RESULT));
    });
    const out = await t(m);
    expect(out.length).toBe(m.length + 1);
    const last = out[out.length - 1] as any;
    expect(last.role).toBe("user");
    const text = Array.isArray(last.content) ? last.content[0].text : last.content;
    expect(text).toContain("notebook frontend bridge appears degraded");
    expect(text).toContain("qcodes_get_parameter_values");
  });
  it("points the agent at notebook_execute_code for bridge-free recovery first", async () => {
    const t = createDoomLoopTransform(CFG, undefined);
    const m: AgentMessage[] = [];
    const tools = ["notebook_add_cell", "notebook_execute_active_cell", "notebook_move_cursor", "notebook_add_cell"];
    tools.forEach((tool, i) => {
      m.push(nbCall(`c${i}`, tool));
      m.push(toolResult(`c${i}`, i % 2 === 0 ? TIMEOUT_RESULT : EXEC_TIMEOUT_RESULT));
    });
    const out = await t(m);
    const last = out[out.length - 1] as any;
    const text = Array.isArray(last.content) ? last.content[0].text : last.content;
    // recovery should run the measurement bridge-free before falling back to static data
    expect(text).toContain("notebook_execute_code");
  });
  it("does not re-fire for the same degraded count", async () => {
    const t = createDoomLoopTransform(CFG, undefined);
    const m: AgentMessage[] = [];
    const tools = ["notebook_add_cell", "notebook_execute_active_cell", "notebook_move_cursor", "notebook_read_content"];
    tools.forEach((tool, i) => {
      m.push(nbCall(`c${i}`, tool));
      m.push(toolResult(`c${i}`, TIMEOUT_RESULT));
    });
    const out1 = await t(m);
    expect(out1.length).toBe(m.length + 1); // fired
    const out2 = await t(m); // same messages -> same count -> no re-fire
    expect(out2.length).toBe(m.length);
  });
});
