/**
 * Tests for the compaction system.
 * Covers tool result pruning, prompt loading, config resolution,
 * and TUI reducer integration.
 */

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { resolve, dirname, join } from "path";
import { fileURLToPath } from "url";
import { mkdtempSync, rmSync, writeFileSync, mkdirSync, existsSync, readFileSync } from "fs";
import { tmpdir } from "os";
import type { AgentMessage } from "@earendil-works/pi-agent-core";

import {
  resolveCompactionConfig,
  DEFAULT_COMPACTION_CONFIG,
  DEFAULT_TOOL_RESULT_PRUNING,
  type CompactionConfig,
  type ToolResultPruningConfig,
} from "../src/compaction/index.js";
import { loadCompactPrompt, buildCompactInstructions } from "../src/compaction/prompt-loader.js";
import { createToolResultPruner } from "../src/compaction/tool-result-pruner.js";
import { extractStateFiles, extractTag } from "../src/compaction/state-extractor.js";
import { createStateLoaderTransform, loadStateBlock } from "../src/compaction/state-loader.js";
import { tuiReducer, initialState } from "../src/tui/reducer.js";
import type { TUIState, TUIAction } from "../src/tui/types.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const WORKSPACE_DIR = resolve(__dirname, "..", "workspace");

// ── Helpers ──
// All helpers emit Pi-Agent format (role: "toolResult", toolCallId, type:
// "toolCall") — production transformContext only ever sees this shape, not
// Anthropic wire format. Mirroring production avoids false-positive coverage.

/** Build a mock tool result message in Pi-Agent format. */
function toolResultMsg(toolCallId: string, text: string, toolName?: string): AgentMessage {
  return {
    role: "toolResult",
    toolCallId,
    toolName,
    content: [{ type: "text", text }],
    isError: false,
  } as unknown as AgentMessage;
}

/** Build a mock assistant message with a Pi-Agent toolCall block. */
function assistantWithToolUse(toolCallId: string, toolName: string, text?: string): AgentMessage {
  const content: Array<Record<string, unknown>> = [];
  if (text) {
    content.push({ type: "text", text });
  }
  content.push({ type: "toolCall", id: toolCallId, name: toolName, arguments: {} });
  return {
    role: "assistant",
    content,
  } as unknown as AgentMessage;
}

/** Build a mock assistant text message. */
function assistantTextMsg(text: string): AgentMessage {
  return {
    role: "assistant",
    content: [{ type: "text", text }],
  } as unknown as AgentMessage;
}

/** Build a mock user message. */
function userMsg(text: string): AgentMessage {
  return {
    role: "user",
    content: text,
  } as unknown as AgentMessage;
}

/** Generate a large string of the given byte size. */
function largeText(bytes: number): string {
  return "x".repeat(bytes);
}

// ── Config resolution ──

describe("resolveCompactionConfig", () => {
  it("returns full defaults when no partial provided", () => {
    const config = resolveCompactionConfig();
    expect(config).toEqual(DEFAULT_COMPACTION_CONFIG);
  });

  it("returns full defaults when undefined provided", () => {
    const config = resolveCompactionConfig(undefined);
    expect(config).toEqual(DEFAULT_COMPACTION_CONFIG);
  });

  it("merges partial top-level fields", () => {
    const config = resolveCompactionConfig({
      autoThreshold: 80,
    });
    expect(config.autoThreshold).toBe(80);
    expect(config.enabled).toBe(true); // default
    expect(config.warningThreshold).toBe(70); // default
    expect(config.toolResultPruning).toEqual(DEFAULT_TOOL_RESULT_PRUNING);
  });

  it("merges nested toolResultPruning", () => {
    const config = resolveCompactionConfig({
      toolResultPruning: {
        keepRecentResults: 5,
        neverPruneTools: ["safety_check", "memory_save"],
      },
    });
    expect(config.toolResultPruning.keepRecentResults).toBe(5);
    expect(config.toolResultPruning.neverPruneTools).toEqual(["safety_check", "memory_save"]);
    expect(config.toolResultPruning.enabled).toBe(true); // default
    expect(config.toolResultPruning.minResultSizeBytes).toBe(500); // default
  });

  it("respects enabled=false", () => {
    const config = resolveCompactionConfig({ enabled: false });
    expect(config.enabled).toBe(false);
  });
});

// ── Prompt loader ──

describe("loadCompactPrompt", () => {
  it("loads COMPACT.md from workspace template", () => {
    const prompt = loadCompactPrompt(WORKSPACE_DIR);
    expect(prompt).toContain("Compaction Instructions");
    expect(prompt).toContain("Safety Boundaries");
    expect(prompt).toContain("Device State");
    expect(prompt).toContain("Data Files");
  });

  it("falls back to hardcoded default when no file exists", () => {
    const nonexistentDir = join(tmpdir(), "nonexistent-qdevbot-workspace");
    const prompt = loadCompactPrompt(nonexistentDir);
    expect(prompt).toContain("safety boundaries");
    expect(prompt).toContain("gate voltages");
  });
});

describe("buildCompactInstructions", () => {
  it("builds instructions without user additions", () => {
    const config = resolveCompactionConfig();
    const instructions = buildCompactInstructions(WORKSPACE_DIR, config);
    expect(instructions).toContain("Compaction Instructions");
    expect(instructions).not.toContain("Additional User Instructions");
  });

  it("appends user instructions", () => {
    const config = resolveCompactionConfig();
    const instructions = buildCompactInstructions(WORKSPACE_DIR, config, "Focus on safety limits");
    expect(instructions).toContain("Compaction Instructions");
    expect(instructions).toContain("Additional User Instructions");
    expect(instructions).toContain("Focus on safety limits");
  });

});

// ── Tool result pruner ──

describe("createToolResultPruner", () => {
  const defaultConfig: ToolResultPruningConfig = {
    enabled: true,
    keepRecentResults: 2,
    minResultSizeBytes: 100,
    neverPruneTools: ["safety_check"],
  };

  it("returns identity function when disabled", () => {
    const pruner = createToolResultPruner({ ...defaultConfig, enabled: false });
    const messages = [userMsg("test")];
    expect(pruner(messages)).toBe(messages); // same reference
  });

  it("returns messages unchanged when no tool results", () => {
    const pruner = createToolResultPruner(defaultConfig);
    const messages = [userMsg("hello"), assistantTextMsg("world")];
    expect(pruner(messages)).toEqual(messages);
  });

  it("keeps recent N tool results intact", () => {
    const pruner = createToolResultPruner({ ...defaultConfig, keepRecentResults: 2 });
    const messages = [
      userMsg("start"),
      assistantWithToolUse("tc-1", "bash"),
      toolResultMsg("tc-1", largeText(200)),
      assistantWithToolUse("tc-2", "bash"),
      toolResultMsg("tc-2", largeText(200)),
      assistantWithToolUse("tc-3", "bash"),
      toolResultMsg("tc-3", largeText(200)),
      assistantTextMsg("done"),
    ];
    const pruned = pruner(messages);
    // tc-1 should be pruned (oldest, has subsequent assistant)
    const tc1Result = pruned[2] as unknown as { content: Array<{ type: string; text: string }> };
    expect(tc1Result.content[0].text).toContain("[Pruned: bash");
    expect(tc1Result.content[0].text).toContain("bytes]");
    // tc-2 and tc-3 should be intact (recent 2)
    const tc2Result = pruned[4] as unknown as { content: Array<{ type: string; text: string }> };
    expect(tc2Result.content[0].text).toBe(largeText(200));
    const tc3Result = pruned[6] as unknown as { content: Array<{ type: string; text: string }> };
    expect(tc3Result.content[0].text).toBe(largeText(200));
  });

  it("never prunes tools in neverPruneTools", () => {
    const pruner = createToolResultPruner({ ...defaultConfig, keepRecentResults: 0 });
    const messages = [
      userMsg("start"),
      assistantWithToolUse("tc-1", "safety_check"),
      toolResultMsg("tc-1", largeText(1000)),
      assistantTextMsg("safe"),
    ];
    const pruned = pruner(messages);
    const tc1Result = pruned[2] as unknown as { content: Array<{ type: string; text: string }> };
    // Should NOT be pruned — safety_check is in neverPruneTools
    expect(tc1Result.content[0].text).toBe(largeText(1000));
  });

  it("does not prune small results", () => {
    const pruner = createToolResultPruner({ ...defaultConfig, keepRecentResults: 0, minResultSizeBytes: 500 });
    const messages = [
      userMsg("start"),
      assistantWithToolUse("tc-1", "bash"),
      toolResultMsg("tc-1", "small result"), // < 500 bytes
      assistantTextMsg("done"),
    ];
    const pruned = pruner(messages);
    const tc1Result = pruned[2] as unknown as { content: Array<{ type: string; text: string }> };
    expect(tc1Result.content[0].text).toBe("small result");
  });

  it("does not prune the last tool result without subsequent assistant", () => {
    const pruner = createToolResultPruner({ ...defaultConfig, keepRecentResults: 0 });
    const messages = [
      userMsg("start"),
      assistantWithToolUse("tc-1", "bash"),
      toolResultMsg("tc-1", largeText(200)),
      // No subsequent assistant message
    ];
    const pruned = pruner(messages);
    const tc1Result = pruned[2] as unknown as { content: Array<{ type: string; text: string }> };
    expect(tc1Result.content[0].text).toBe(largeText(200));
  });

  it("pruned content is valid [{type:'text', text:'...'}]", () => {
    const pruner = createToolResultPruner({ ...defaultConfig, keepRecentResults: 0 });
    const messages = [
      userMsg("start"),
      assistantWithToolUse("tc-1", "instrmcp"),
      toolResultMsg("tc-1", largeText(500)),
      assistantTextMsg("done"),
    ];
    const pruned = pruner(messages);
    const tc1Result = pruned[2] as unknown as { content: Array<{ type: string; text: string }> };
    expect(tc1Result.content).toHaveLength(1);
    expect(tc1Result.content[0].type).toBe("text");
    expect(typeof tc1Result.content[0].text).toBe("string");
    expect(tc1Result.content[0].text).toMatch(/^\[Pruned: instrmcp — \d+ bytes\]$/);
  });

  it("does not mutate the original messages array", () => {
    const pruner = createToolResultPruner({ ...defaultConfig, keepRecentResults: 0 });
    const original = [
      userMsg("start"),
      assistantWithToolUse("tc-1", "bash"),
      toolResultMsg("tc-1", largeText(200)),
      assistantTextMsg("done"),
    ];
    const originalContent = (original[2] as unknown as { content: Array<{ text: string }> }).content[0].text;
    const pruned = pruner(original);
    // Original should be unchanged
    const afterContent = (original[2] as unknown as { content: Array<{ text: string }> }).content[0].text;
    expect(afterContent).toBe(originalContent);
    expect(pruned).not.toBe(original);
  });

  it("handles multiple prune-eligible results", () => {
    const pruner = createToolResultPruner({ ...defaultConfig, keepRecentResults: 1 });
    const messages = [
      userMsg("start"),
      assistantWithToolUse("tc-1", "bash"),
      toolResultMsg("tc-1", largeText(200)),
      assistantWithToolUse("tc-2", "instrmcp"),
      toolResultMsg("tc-2", largeText(300)),
      assistantWithToolUse("tc-3", "bash"),
      toolResultMsg("tc-3", largeText(400)),
      assistantTextMsg("done"),
    ];
    const pruned = pruner(messages);
    // tc-1 and tc-2 pruned, tc-3 kept (recent 1)
    const tc1 = (pruned[2] as unknown as { content: Array<{ text: string }> }).content[0].text;
    const tc2 = (pruned[4] as unknown as { content: Array<{ text: string }> }).content[0].text;
    const tc3 = (pruned[6] as unknown as { content: Array<{ text: string }> }).content[0].text;
    expect(tc1).toContain("[Pruned: bash");
    expect(tc2).toContain("[Pruned: instrmcp");
    expect(tc3).toBe(largeText(400));
  });

  // Local helpers that explicitly carry the Pi-Agent shape inline, so the
  // regression test below reads as a self-contained reproduction of the bug.
  function piAssistantWithToolCall(toolCallId: string, toolName: string): AgentMessage {
    return {
      role: "assistant",
      content: [
        { type: "toolCall", id: toolCallId, name: toolName, arguments: {} },
      ],
    } as unknown as AgentMessage;
  }

  function piToolResultMsg(
    toolCallId: string,
    toolName: string,
    text: string,
    isError = false,
  ): AgentMessage {
    return {
      role: "toolResult",
      toolCallId,
      toolName,
      content: [{ type: "text", text }],
      isError,
    } as unknown as AgentMessage;
  }

  it("prunes old large tool results in Pi-Agent message format", () => {
    const pruner = createToolResultPruner({
      enabled: true,
      keepRecentResults: 1,
      minResultSizeBytes: 100,
      neverPruneTools: ["safety_check"],
    });

    const bashOutput = largeText(256);
    const safetyOutput = largeText(300);
    const recentOutput = largeText(400);

    const messages = [
      userMsg("start"),
      piAssistantWithToolCall("tc-1", "bash"),
      piToolResultMsg("tc-1", "bash", bashOutput),
      piAssistantWithToolCall("tc-2", "safety_check"),
      piToolResultMsg("tc-2", "safety_check", safetyOutput),
      piAssistantWithToolCall("tc-3", "instrmcp"),
      piToolResultMsg("tc-3", "instrmcp", recentOutput),
      assistantTextMsg("done"),
    ];

    const pruned = pruner(messages);

    expect(pruned).not.toBe(messages);

    const tc1 = pruned[2] as unknown as {
      role: string;
      toolCallId: string;
      toolName: string;
      isError: boolean;
      content: Array<{ type: string; text: string }>;
    };
    expect(tc1).toMatchObject({
      role: "toolResult",
      toolCallId: "tc-1",
      toolName: "bash",
      isError: false,
    });
    expect(tc1.content[0].type).toBe("text");
    expect(tc1.content[0].text).toContain("[Pruned: bash");
    expect(tc1.content[0].text).toContain("256 bytes]");

    const tc2 = pruned[4] as unknown as { content: Array<{ text: string }> };
    expect(tc2.content[0].text).toBe(safetyOutput);

    const tc3 = pruned[6] as unknown as { content: Array<{ text: string }> };
    expect(tc3.content[0].text).toBe(recentOutput);
  });
});

// ── TUI Reducer: Compaction actions ──

describe("TUI reducer compaction actions", () => {
  it("CONTEXT_USAGE_UPDATE sets contextUsage", () => {
    const state = tuiReducer(initialState, {
      type: "CONTEXT_USAGE_UPDATE",
      tokens: 45000,
      contextWindow: 200000,
      percent: 22.5,
    });
    expect(state.contextUsage).toEqual({
      tokens: 45000,
      contextWindow: 200000,
      percent: 22.5,
    });
  });

  it("COMPACTION_START sets isCompacting true", () => {
    const state = tuiReducer(initialState, { type: "COMPACTION_START" });
    expect(state.isCompacting).toBe(true);
  });

  it("COMPACTION_END sets isCompacting false", () => {
    const compacting: TUIState = { ...initialState, isCompacting: true };
    const state = tuiReducer(compacting, { type: "COMPACTION_END" });
    expect(state.isCompacting).toBe(false);
  });

  it("COMPACTION_START then COMPACTION_END round-trips", () => {
    let state = tuiReducer(initialState, { type: "COMPACTION_START" });
    expect(state.isCompacting).toBe(true);
    state = tuiReducer(state, { type: "COMPACTION_END" });
    expect(state.isCompacting).toBe(false);
  });

  it("context usage persists across other actions", () => {
    let state = tuiReducer(initialState, {
      type: "CONTEXT_USAGE_UPDATE",
      tokens: 100000,
      contextWindow: 200000,
      percent: 50,
    });
    state = tuiReducer(state, { type: "STREAM_START" });
    expect(state.contextUsage).toEqual({
      tokens: 100000,
      contextWindow: 200000,
      percent: 50,
    });
  });

  it("initialState has null contextUsage and false isCompacting", () => {
    expect(initialState.contextUsage).toBeNull();
    expect(initialState.isCompacting).toBe(false);
  });
});

// ── Workspace template verification ──

describe("workspace compaction templates", () => {
  it("COMPACT.md exists in workspace template", () => {
    expect(existsSync(join(WORKSPACE_DIR, "compaction", "COMPACT.md"))).toBe(true);
  });

  it("COMPACT.md mentions critical safety section", () => {
    const content = readFileSync(join(WORKSPACE_DIR, "compaction", "COMPACT.md"), "utf-8");
    expect(content).toContain("NEVER omit safety boundaries");
    expect(content).toContain("CRITICAL");
  });
});

// ── Slash command registry ──

describe("/compact command registration", () => {
  it("is in SLASH_COMMANDS", async () => {
    const { SLASH_COMMANDS } = await import("../src/tui/commands.js");
    const compact = SLASH_COMMANDS.find((c) => c.name === "/compact");
    expect(compact).toBeDefined();
    expect(compact!.description).toContain("Compact");
  });

  it("matches prefix completion", async () => {
    const { matchCommands } = await import("../src/tui/commands.js");
    const matches = matchCommands("/comp");
    expect(matches).toContain("/compact");
  });
});

// ── State extractor ──

describe("extractTag", () => {
  it("extracts a single tag", () => {
    const summary = "before <safety-boundaries>V_g1 limit: -2V</safety-boundaries> after";
    expect(extractTag(summary, "safety-boundaries")).toBe("V_g1 limit: -2V");
  });

  it("returns null for missing tag", () => {
    expect(extractTag("no tags here", "safety-boundaries")).toBeNull();
  });

  it("extracts multiline content", () => {
    const summary = `<device-state>
V_g1 = -1.2 V
V_g2 = 0.5 V
Regime: pinch-off
</device-state>`;
    const result = extractTag(summary, "device-state");
    expect(result).toContain("V_g1 = -1.2 V");
    expect(result).toContain("Regime: pinch-off");
  });

  it("is case-insensitive", () => {
    const summary = "<Safety-Boundaries>limits here</Safety-Boundaries>";
    expect(extractTag(summary, "safety-boundaries")).toBe("limits here");
  });
});

describe("extractStateFiles", () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), "qdevbot-extract-"));
  });

  afterEach(() => {
    rmSync(tmpDir, { recursive: true, force: true });
  });

  it("extracts all 3 tags and writes files", () => {
    const summary = `Summary text.

<safety-boundaries>
- V_g1: -2V to 0V
- I_compliance: 1uA
</safety-boundaries>

<device-state>
V_g1 = -1.2 V
V_g2 = 0.5 V
</device-state>

<data-files>
Run #42: /data/exp1.db
Run #43: /data/exp2.db
</data-files>`;

    extractStateFiles(summary, tmpDir);

    const safety = readFileSync(join(tmpDir, "compaction", "safety.md"), "utf-8");
    expect(safety).toContain("V_g1: -2V to 0V");
    expect(safety).toContain("I_compliance: 1uA");

    const device = readFileSync(join(tmpDir, "compaction", "device-state.md"), "utf-8");
    expect(device).toContain("V_g1 = -1.2 V");

    const data = readFileSync(join(tmpDir, "compaction", "data-file.md"), "utf-8");
    expect(data).toContain("Run #42");
  });

  it("handles missing tags — writes only present ones", () => {
    const summary = `<safety-boundaries>limits only</safety-boundaries>`;

    extractStateFiles(summary, tmpDir);

    expect(existsSync(join(tmpDir, "compaction", "safety.md"))).toBe(true);
    expect(existsSync(join(tmpDir, "compaction", "device-state.md"))).toBe(false);
    expect(existsSync(join(tmpDir, "compaction", "data-file.md"))).toBe(false);
  });

  it("handles no tags — writes nothing", () => {
    extractStateFiles("Just a plain summary with no tags.", tmpDir);

    expect(existsSync(join(tmpDir, "compaction", "safety.md"))).toBe(false);
    expect(existsSync(join(tmpDir, "compaction", "device-state.md"))).toBe(false);
    expect(existsSync(join(tmpDir, "compaction", "data-file.md"))).toBe(false);
  });

  it("can suppress legacy workspace-global todos for session-scoped runtime state", () => {
    extractStateFiles("<todos>- [pending] must stay session-scoped</todos>", tmpDir, {
      includeLegacyTodos: false,
    });

    expect(existsSync(join(tmpDir, "compaction", "todos.md"))).toBe(false);
  });

  it("does not delete existing files when tag is absent", () => {
    // Pre-create a file
    mkdirSync(join(tmpDir, "compaction"), { recursive: true });
    writeFileSync(join(tmpDir, "compaction", "device-state.md"), "old state", "utf-8");

    // Extract with only safety tag
    extractStateFiles("<safety-boundaries>new limits</safety-boundaries>", tmpDir);

    // device-state.md should still have old content
    const device = readFileSync(join(tmpDir, "compaction", "device-state.md"), "utf-8");
    expect(device).toBe("old state");

    // safety.md should have new content
    const safety = readFileSync(join(tmpDir, "compaction", "safety.md"), "utf-8");
    expect(safety).toBe("new limits");
  });

  it("creates compaction directory if it doesn't exist", () => {
    const nested = join(tmpDir, "deep", "workspace");
    extractStateFiles("<data-files>run #1</data-files>", nested);
    expect(existsSync(join(nested, "compaction", "data-file.md"))).toBe(true);
  });
});

// ── State loader ──

describe("loadStateBlock", () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), "qdevbot-loader-"));
    mkdirSync(join(tmpDir, "compaction"), { recursive: true });
  });

  afterEach(() => {
    rmSync(tmpDir, { recursive: true, force: true });
  });

  it("returns null when no state files exist", () => {
    expect(loadStateBlock(tmpDir)).toBeNull();
  });

  it("loads existing files into compaction-state block", () => {
    writeFileSync(join(tmpDir, "compaction", "safety.md"), "V_g1: -2V", "utf-8");
    writeFileSync(join(tmpDir, "compaction", "device-state.md"), "V_g1 = -1.2V", "utf-8");

    const block = loadStateBlock(tmpDir);
    expect(block).toContain("<compaction-state>");
    expect(block).toContain("</compaction-state>");
    expect(block).toContain("## Safety Boundaries");
    expect(block).toContain("V_g1: -2V");
    expect(block).toContain("## Device State");
    expect(block).toContain("V_g1 = -1.2V");
  });

  it("skips empty files", () => {
    writeFileSync(join(tmpDir, "compaction", "safety.md"), "", "utf-8");
    writeFileSync(join(tmpDir, "compaction", "data-file.md"), "run #1", "utf-8");

    const block = loadStateBlock(tmpDir);
    expect(block).not.toContain("Safety Boundaries");
    expect(block).toContain("## Data Files");
    expect(block).toContain("run #1");
  });

  it("returns null when all files are empty", () => {
    writeFileSync(join(tmpDir, "compaction", "safety.md"), "", "utf-8");
    writeFileSync(join(tmpDir, "compaction", "device-state.md"), "  ", "utf-8");
    expect(loadStateBlock(tmpDir)).toBeNull();
  });
});

describe("createStateLoaderTransform", () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), "qdevbot-transform-"));
    mkdirSync(join(tmpDir, "compaction"), { recursive: true });
  });

  afterEach(() => {
    rmSync(tmpDir, { recursive: true, force: true });
  });

  it("passes through when no state files exist", () => {
    const transform = createStateLoaderTransform(tmpDir);
    const messages = [userMsg("hello")];
    const result = transform(messages);
    expect(result).toBe(messages); // same reference
  });

  it("passes through when last message is not user", () => {
    writeFileSync(join(tmpDir, "compaction", "safety.md"), "limits", "utf-8");
    const transform = createStateLoaderTransform(tmpDir);
    const messages = [userMsg("hello"), assistantTextMsg("world")];
    const result = transform(messages);
    expect(result).toBe(messages);
  });

  it("prepends compaction-state to string user content", () => {
    writeFileSync(join(tmpDir, "compaction", "safety.md"), "V_g1: -2V", "utf-8");
    const transform = createStateLoaderTransform(tmpDir);
    const messages = [userMsg("measure gate sweep")];
    const result = transform(messages);

    expect(result).not.toBe(messages); // new array
    const lastContent = (result[result.length - 1] as unknown as { content: string }).content;
    expect(lastContent).toContain("<compaction-state>");
    expect(lastContent).toContain("V_g1: -2V");
    expect(lastContent).toContain("measure gate sweep");
  });

  it("prepends compaction-state to array user content", () => {
    writeFileSync(join(tmpDir, "compaction", "device-state.md"), "V_g1 = -1.2V", "utf-8");
    const transform = createStateLoaderTransform(tmpDir);
    const arrayContentMsg: AgentMessage = {
      role: "user",
      content: [{ type: "text", text: "check device" }],
    } as unknown as AgentMessage;
    const messages = [arrayContentMsg];
    const result = transform(messages);

    const lastContent = (result[result.length - 1] as unknown as { content: Array<{ type: string; text: string }> }).content;
    expect(lastContent).toHaveLength(2);
    expect(lastContent[0].text).toContain("<compaction-state>");
    expect(lastContent[0].text).toContain("V_g1 = -1.2V");
    expect(lastContent[1].text).toBe("check device");
  });

  it("handles empty messages array", () => {
    writeFileSync(join(tmpDir, "compaction", "safety.md"), "limits", "utf-8");
    const transform = createStateLoaderTransform(tmpDir);
    expect(transform([])).toEqual([]);
  });

  it("does not mutate original messages", () => {
    writeFileSync(join(tmpDir, "compaction", "safety.md"), "limits", "utf-8");
    const transform = createStateLoaderTransform(tmpDir);
    const original = [userMsg("test")];
    const originalContent = (original[0] as unknown as { content: string }).content;
    transform(original);
    const afterContent = (original[0] as unknown as { content: string }).content;
    expect(afterContent).toBe(originalContent);
  });

  it("injects state into last user message only in multiturn conversation", () => {
    writeFileSync(join(tmpDir, "compaction", "safety.md"), "V_g1: -2V to 0V", "utf-8");
    writeFileSync(join(tmpDir, "compaction", "device-state.md"), "V_g1 = -1.2V", "utf-8");
    const transform = createStateLoaderTransform(tmpDir);
    const messages = [
      userMsg("turn 1"),
      assistantTextMsg("response 1"),
      userMsg("turn 2"),
      assistantTextMsg("response 2"),
      userMsg("turn 3 — measure gate sweep"),
    ];
    const result = transform(messages);

    // Earlier messages should be identical references
    expect(result[0]).toBe(messages[0]);
    expect(result[1]).toBe(messages[1]);
    expect(result[2]).toBe(messages[2]);
    expect(result[3]).toBe(messages[3]);

    // Last user message should have state block prepended
    const lastContent = (result[4] as unknown as { content: string }).content;
    expect(lastContent).toContain("<compaction-state>");
    expect(lastContent).toContain("V_g1: -2V to 0V");
    expect(lastContent).toContain("V_g1 = -1.2V");
    expect(lastContent).toContain("turn 3 — measure gate sweep");

    // First user message should NOT have state block
    const firstContent = (result[0] as unknown as { content: string }).content;
    expect(firstContent).toBe("turn 1");
  });
});

// ── End-to-end extract → load cycle ──

describe("extract → load round-trip", () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), "qdevbot-e2e-"));
  });

  afterEach(() => {
    rmSync(tmpDir, { recursive: true, force: true });
  });

  it("extracts state files then loads them into context", () => {
    const summary = `## Summary
The user measured a quantum dot device.

<safety-boundaries>
- V_g1: -2V to 0V [user-defined]
- V_g2: -1V to 1V [user-defined]
- I_compliance: 1uA [default]
</safety-boundaries>

<device-state>
V_g1 = -1.2 V
V_g2 = 0.5 V
Regime: Coulomb blockade
</device-state>

<data-files>
Run #42: ~/data/qcodes.db
Run #43: ~/data/qcodes.db
</data-files>`;

    // Step 1: Extract
    extractStateFiles(summary, tmpDir);

    // Step 2: Load
    const transform = createStateLoaderTransform(tmpDir);
    const messages = [userMsg("measure gate sweep")];
    const result = transform(messages);

    // Step 3: Verify
    const content = (result[0] as unknown as { content: string }).content;
    expect(content).toContain("<compaction-state>");
    expect(content).toContain("## Safety Boundaries");
    expect(content).toContain("V_g1: -2V to 0V");
    expect(content).toContain("## Device State");
    expect(content).toContain("Coulomb blockade");
    expect(content).toContain("## Data Files");
    expect(content).toContain("Run #42");
    expect(content).toContain("measure gate sweep");
  });
});

// ── Transform chain ordering ──

describe("transform chain: pruner → state-loader → auto-recall ordering", () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), "qdevbot-chain-"));
    mkdirSync(join(tmpDir, "compaction"), { recursive: true });
  });

  afterEach(() => {
    rmSync(tmpDir, { recursive: true, force: true });
  });

  it("prunes tool results and injects state in correct order", () => {
    // Set up state files
    writeFileSync(join(tmpDir, "compaction", "safety.md"), "V_g1: -2V to 0V", "utf-8");

    // Build the 3-phase chain (no real auto-recall — just pruner + state loader)
    const prunerConfig = {
      enabled: true,
      keepRecentResults: 0,
      minResultSizeBytes: 100,
      neverPruneTools: ["safety_check"],
    };
    const pruner = createToolResultPruner(prunerConfig);
    const stateLoader = createStateLoaderTransform(tmpDir);

    // Multiturn conversation with a large tool result
    const messages = [
      userMsg("start"),
      assistantWithToolUse("tc-1", "instrmcp"),
      toolResultMsg("tc-1", largeText(500)),
      assistantTextMsg("got the data"),
      userMsg("now measure gate sweep"),
    ];

    // Run chain: pruner → state loader
    const pruned = pruner(messages);
    const withState = stateLoader(pruned);

    // Verify pruning happened (old tool result replaced)
    const tc1Result = (pruned[2] as unknown as { content: Array<{ text: string }> }).content[0].text;
    expect(tc1Result).toContain("[Pruned: instrmcp");

    // Verify state injection in last user message
    const lastContent = (withState[4] as unknown as { content: string }).content;
    expect(lastContent).toContain("<compaction-state>");
    expect(lastContent).toContain("V_g1: -2V to 0V");
    expect(lastContent).toContain("now measure gate sweep");
  });
});

// ── Agent.ts integration verification ──

describe("agent.ts compaction state wiring", () => {
  it("compactSession calls extractStateFiles after session.compact()", () => {
    const agentSource = readFileSync(join(__dirname, "..", "src", "agent.ts"), "utf-8");

    // Verify extractStateFiles is imported
    expect(agentSource).toContain("extractStateFiles");

    // Verify compact helper calls extractStateFiles with result.summary
    expect(agentSource).toContain("const result = await session.compact(instructions)");
    expect(agentSource).toContain("extractStateFiles(result.summary, workspaceDir, { includeLegacyTodos: false })");
    expect(agentSource).not.toContain("planning.compaction.restore()");
  });

  it("transformContext chain runs doom-loop LAST so its synthetic reminder doesn't contaminate downstream transforms", () => {
    const agentSource = readFileSync(join(__dirname, "..", "src", "agent.ts"), "utf-8");

    // Verify the chain: pruner → stateLoader → autoRecall → pendingTodos → doomLoop.
    // (The active-goal reminder is injected at the continuation boundary by the
    // GoalController, not as a transformContext phase here.)
    expect(agentSource).toContain("const pruned = pruner(messages)");
    expect(agentSource).toContain("const withState = stateLoader(pruned)");
    expect(agentSource).toContain("const withMem = await autoRecall(withState, signal)");
    expect(agentSource).toContain("const withTodos = pendingTodos(withMem)");
    expect(agentSource).toContain("return await doomLoop(withTodos)");
  });

  it("createStateLoaderTransform is imported and instantiated", () => {
    const agentSource = readFileSync(join(__dirname, "..", "src", "agent.ts"), "utf-8");
    expect(agentSource).toContain("createStateLoaderTransform");
    expect(agentSource).toContain("const stateLoader = createStateLoaderTransform(workspaceDir)");
  });
});
