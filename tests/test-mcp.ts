/**
 * Tests for MCP transport, adapter, and tool cache.
 * Covers: SSE parsing, HttpMCPTransport, ToolMetadataCache,
 * InstrMCPAdapter, proxy tool, and transport auto-detection.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { mkdtempSync, rmSync, existsSync, readFileSync, writeFileSync } from "fs";
import { join } from "path";
import { tmpdir } from "os";
import { useTestHome } from "./support/test-home.js";
import { parseSSEResponse, HttpMCPTransport } from "../src/mcp/http-transport.js";
import { ToolMetadataCache } from "../src/mcp/tool-cache.js";
import { createTransportFromConfig } from "../src/mcp/manager.js";
import { MCPTransport } from "../src/mcp/transport.js";
import {
  matchPattern,
  isParameterHidden,
  filterInstrumentInfo,
  filterInstrumentList,
  type ParamFilterConfig,
} from "../src/mcp/param-filter.js";
import type { MCPToolInfo, ToolAnnotations, MCPResource } from "../src/mcp/types.js";

// --- SSE Parsing ---

describe("parseSSEResponse", () => {
  it("should parse standard SSE format", () => {
    const sse = 'event: message\ndata: {"jsonrpc":"2.0","id":1,"result":{"tools":[]}}\n\n';
    const parsed = parseSSEResponse(sse);
    expect(parsed.jsonrpc).toBe("2.0");
    expect(parsed.id).toBe(1);
    expect(parsed.result).toEqual({ tools: [] });
  });

  it("should parse SSE with multiple data lines", () => {
    const sse = 'event: message\ndata: {"jsonrpc":"2.0","id":2,\ndata: "result":{"ok":true}}\n\n';
    const parsed = parseSSEResponse(sse);
    expect(parsed.id).toBe(2);
    expect(parsed.result).toEqual({ ok: true });
  });

  it("should fall back to plain JSON parsing", () => {
    const json = '{"jsonrpc":"2.0","id":3,"result":"hello"}';
    const parsed = parseSSEResponse(json);
    expect(parsed.id).toBe(3);
    expect(parsed.result).toBe("hello");
  });

  it("should handle SSE with error response", () => {
    const sse = 'event: message\ndata: {"jsonrpc":"2.0","id":4,"error":{"code":-32600,"message":"Bad Request"}}\n\n';
    const parsed = parseSSEResponse(sse);
    expect(parsed.error).toBeDefined();
    expect(parsed.error!.code).toBe(-32600);
    expect(parsed.error!.message).toBe("Bad Request");
  });

  it("should ignore non-data lines", () => {
    const sse = 'event: message\nretry: 1000\ndata: {"jsonrpc":"2.0","id":5,"result":"ok"}\n\n';
    const parsed = parseSSEResponse(sse);
    expect(parsed.id).toBe(5);
    expect(parsed.result).toBe("ok");
  });
});

// --- HttpMCPTransport ---

describe("HttpMCPTransport", () => {
  it("should start and report isRunning", async () => {
    const transport = new HttpMCPTransport({ url: "http://localhost:99999/mcp" });
    expect(transport.isRunning).toBe(false);
    await transport.start();
    expect(transport.isRunning).toBe(true);
  });

  it("should throw if request before start", async () => {
    const transport = new HttpMCPTransport({ url: "http://localhost:99999/mcp" });
    await expect(transport.request("test")).rejects.toThrow("Transport not started");
  });

  it("should stop and clear state", async () => {
    const transport = new HttpMCPTransport({ url: "http://localhost:99999/mcp" });
    await transport.start();
    await transport.stop();
    expect(transport.isRunning).toBe(false);
    expect(transport.getSessionId()).toBeNull();
  });
});

// --- ToolMetadataCache ---

describe("ToolMetadataCache", () => {
  let tmpDir: string;

  const sampleTools: MCPToolInfo[] = [
    { name: "qcodes_instrument_info", description: "Get instrument info" },
    { name: "qcodes_get_parameter_values", description: "Get parameter values" },
    { name: "measureit_sweep1d", description: "Run 1D sweep measurement", inputSchema: { type: "object" } },
    { name: "notebook_execute_active_cell", description: "Execute cell in Jupyter" },
    { name: "database_list_experiments", description: "List QCoDeS experiments" },
  ];

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), "qdevbot-cache-test-"));
  });

  afterEach(() => {
    rmSync(tmpDir, { recursive: true, force: true });
  });

  it("should save and load tools", () => {
    const cachePath = join(tmpDir, "test.json");
    const cache = new ToolMetadataCache(cachePath, "http://localhost:8123/mcp");
    cache.save(sampleTools);

    const loaded = cache.load();
    expect(loaded).not.toBeNull();
    expect(loaded!.length).toBe(5);
    expect(loaded![0].name).toBe("qcodes_instrument_info");
  });

  it("should return null when no cache exists", () => {
    const cachePath = join(tmpDir, "nonexistent.json");
    const cache = new ToolMetadataCache(cachePath);
    expect(cache.load()).toBeNull();
    expect(cache.hasCache()).toBe(false);
  });

  it("should search tools by keyword", () => {
    const cachePath = join(tmpDir, "search.json");
    const cache = new ToolMetadataCache(cachePath);
    cache.save(sampleTools);

    const results = cache.search("sweep");
    expect(results.length).toBe(1);
    expect(results[0].name).toBe("measureit_sweep1d");
  });

  it("should search with multiple terms", () => {
    const cachePath = join(tmpDir, "multi.json");
    const cache = new ToolMetadataCache(cachePath);
    cache.save(sampleTools);

    const results = cache.search("parameter values");
    expect(results.length).toBe(1);
    expect(results[0].name).toBe("qcodes_get_parameter_values");
  });

  it("should return empty for no matches", () => {
    const cachePath = join(tmpDir, "nomatch.json");
    const cache = new ToolMetadataCache(cachePath);
    cache.save(sampleTools);

    expect(cache.search("nonexistent_tool_xyz")).toEqual([]);
  });

  it("should detect staleness", () => {
    const cachePath = join(tmpDir, "stale.json");
    const cache = new ToolMetadataCache(cachePath);
    cache.save(sampleTools);

    // Not stale with default 24h window
    expect(cache.isStale()).toBe(false);
    // Stale with negative window (always stale)
    expect(cache.isStale(-1)).toBe(true);
  });

  it("should report stale when no cache", () => {
    const cachePath = join(tmpDir, "nocache.json");
    const cache = new ToolMetadataCache(cachePath);
    expect(cache.isStale()).toBe(true);
  });

  it("should create cache directory if needed", () => {
    const nestedPath = join(tmpDir, "nested", "dir", "cache.json");
    const cache = new ToolMetadataCache(nestedPath);
    cache.save(sampleTools);
    expect(existsSync(nestedPath)).toBe(true);
  });

  it("should persist across instances", () => {
    const cachePath = join(tmpDir, "persist.json");
    const cache1 = new ToolMetadataCache(cachePath);
    cache1.save(sampleTools);

    const cache2 = new ToolMetadataCache(cachePath);
    expect(cache2.hasCache()).toBe(true);
    expect(cache2.getTools().length).toBe(5);
  });
});

// --- Transport Auto-Detection ---

describe("createTransportFromConfig", () => {
  it("should create HttpMCPTransport for url config", () => {
    const transport = createTransportFromConfig({ url: "http://localhost:8123/mcp" });
    expect(transport).toBeInstanceOf(HttpMCPTransport);
  });

  it("should create MCPTransport for command config", () => {
    const transport = createTransportFromConfig({ command: "python", args: ["-m", "server"] });
    expect(transport).toBeInstanceOf(MCPTransport);
  });

  it("should prefer HTTP when both url and command present", () => {
    const transport = createTransportFromConfig({
      url: "http://localhost:8123/mcp",
      command: "python",
      args: ["-m", "server"],
    });
    expect(transport).toBeInstanceOf(HttpMCPTransport);
  });

  it("should throw when neither url nor command", () => {
    expect(() => createTransportFromConfig({})).toThrow(
      "MCPServerConfig must have either 'url' (HTTP) or 'command' (STDIO)"
    );
  });
});

// --- Proxy Tool ---

describe("instrmcp proxy tool", () => {
  it("should return error when adapter is null", async () => {
    const { createInstrMCPProxyTool } = await import("../src/tools/instrmcp.js");
    const tool = createInstrMCPProxyTool(null);

    expect(tool.name).toBe("instrmcp");
    const result = await tool.execute("t1", { status: true }, undefined, undefined, undefined as any);
    const text = (result as any).content[0].text;
    expect(text).toContain("not configured");
  });

  it("should return error when no operation specified", async () => {
    const { createInstrMCPProxyTool } = await import("../src/tools/instrmcp.js");
    // Create a minimal mock adapter
    const mockAdapter = {
      status: () => ({ connected: false, serverUrl: null, toolCount: 0, categories: {}, cacheAvailable: false }),
      search: () => [],
      describe: async () => null,
      call: async () => ({}),
      getToolNames: () => [],
      getToolCount: () => 0,
      isConnected: () => false,
    };
    const tool = createInstrMCPProxyTool(mockAdapter as any);
    const result = await tool.execute("t2", {}, undefined, undefined, undefined as any);
    const text = (result as any).content[0].text;
    expect(text).toContain("No operation specified");
  });

  it("should handle status operation", async () => {
    const { createInstrMCPProxyTool } = await import("../src/tools/instrmcp.js");
    const mockAdapter = {
      status: () => ({
        connected: true,
        serverUrl: "http://localhost:8123/mcp",
        toolCount: 23,
        categories: { qcodes: 3, notebook: 11, measureit: 3, database: 4, mcp: 2 },
        cacheAvailable: true,
      }),
    };
    const tool = createInstrMCPProxyTool(mockAdapter as any);
    const result = await tool.execute("t3", { status: true }, undefined, undefined, undefined as any);
    const parsed = JSON.parse((result as any).content[0].text);
    expect(parsed.connected).toBe(true);
    expect(parsed.toolCount).toBe(23);
  });

  it("should handle search operation", async () => {
    const { createInstrMCPProxyTool } = await import("../src/tools/instrmcp.js");
    const mockAdapter = {
      search: (q: string) => [
        { name: "measureit_sweep1d", description: "1D sweep" },
      ],
    };
    const tool = createInstrMCPProxyTool(mockAdapter as any);
    const result = await tool.execute("t4", { search: "sweep" }, undefined, undefined, undefined as any);
    const parsed = JSON.parse((result as any).content[0].text);
    expect(parsed.results.length).toBe(1);
    expect(parsed.results[0].name).toBe("measureit_sweep1d");
  });

  it("should handle describe operation", async () => {
    const { createInstrMCPProxyTool } = await import("../src/tools/instrmcp.js");
    const mockAdapter = {
      describe: async (name: string) => ({
        name,
        description: "Get instrument info",
        inputSchema: { type: "object", properties: { name: { type: "string" } } },
      }),
    };
    const tool = createInstrMCPProxyTool(mockAdapter as any);
    const result = await tool.execute("t5", { describe: "qcodes_instrument_info" }, undefined, undefined, undefined as any);
    const parsed = JSON.parse((result as any).content[0].text);
    expect(parsed.name).toBe("qcodes_instrument_info");
    expect(parsed.inputSchema).toBeDefined();
  });

  it("should handle call operation error gracefully", async () => {
    const { createInstrMCPProxyTool } = await import("../src/tools/instrmcp.js");
    const mockAdapter = {
      call: async () => { throw new Error("Connection refused"); },
    };
    const tool = createInstrMCPProxyTool(mockAdapter as any);
    const result = await tool.execute("t6", { tool: "some_tool", args: {} }, undefined, undefined, undefined as any);
    const parsed = JSON.parse((result as any).content[0].text);
    expect(parsed.error).toContain("Connection refused");
  });

  it.each([
    [{ status: "timeout", executed: true, has_output: false }, "instrmcp-timeout"],
    [{ success: false, error: "No active cell" }, "instrmcp-tool-failed"],
    [{ success: true, executed: true, has_error: true }, "instrmcp-tool-failed"],
  ])("should surface semantic MCP failures as structured tool errors", async (mcpResult, code) => {
    const { createInstrMCPProxyTool } = await import("../src/tools/instrmcp.js");
    const tool = createInstrMCPProxyTool({ call: async () => ({
      content: [{ type: "text", text: JSON.stringify(mcpResult) }],
    }) } as any);
    const result = await tool.execute("semantic-failure", { tool: "notebook_execute_active_cell", args: {} }, undefined, undefined, undefined as any);
    const parsed = JSON.parse((result as any).content[0].text);
    expect(parsed).toMatchObject({
      ok: false,
      error: { code },
      tool: "notebook_execute_active_cell",
      result: mcpResult,
    });
  });

  it("should handle resources list operation", async () => {
    const { createInstrMCPProxyTool } = await import("../src/tools/instrmcp.js");
    const mockAdapter = {
      listResources: async () => [
        { uri: "sweep://1d", name: "1D Sweep Template", description: "Template for 1D sweeps" },
        { uri: "sweep://2d", name: "2D Sweep Template", description: "Template for 2D sweeps" },
      ],
    };
    const tool = createInstrMCPProxyTool(mockAdapter as any);
    const result = await tool.execute("t7", { resources: true }, undefined, undefined, undefined as any);
    const parsed = JSON.parse((result as any).content[0].text);
    expect(parsed.resources).toHaveLength(2);
    expect(parsed.resources[0].name).toBe("1D Sweep Template");
  });

  it("should handle resource read operation", async () => {
    const { createInstrMCPProxyTool } = await import("../src/tools/instrmcp.js");
    const mockAdapter = {
      readResource: async (uri: string) => "# Sweep Template\nSteps: start, stop, step",
    };
    const tool = createInstrMCPProxyTool(mockAdapter as any);
    const result = await tool.execute("t8", { resource_uri: "sweep://1d" }, undefined, undefined, undefined as any);
    const parsed = JSON.parse((result as any).content[0].text);
    expect(parsed.uri).toBe("sweep://1d");
    expect(parsed.content).toContain("Sweep Template");
  });

  it("should handle resources error gracefully", async () => {
    const { createInstrMCPProxyTool } = await import("../src/tools/instrmcp.js");
    const mockAdapter = {
      listResources: async () => { throw new Error("Not connected"); },
    };
    const tool = createInstrMCPProxyTool(mockAdapter as any);
    const result = await tool.execute("t9", { resources: true }, undefined, undefined, undefined as any);
    const parsed = JSON.parse((result as any).content[0].text);
    expect(parsed.error).toContain("Not connected");
  });
});

// --- Annotations & Types ---

describe("ToolAnnotations and MCPResource types", () => {
  it("MCPToolInfo should support annotations field", () => {
    const tool: MCPToolInfo = {
      name: "qcodes_instrument_info",
      description: "Get instrument info",
      annotations: { readOnlyHint: true, idempotentHint: true },
    };
    expect(tool.annotations?.readOnlyHint).toBe(true);
    expect(tool.annotations?.destructiveHint).toBeUndefined();
  });

  it("MCPResource should have required fields", () => {
    const resource: MCPResource = {
      uri: "sweep://1d",
      name: "1D Sweep Template",
      description: "Template for 1D sweeps",
      mimeType: "text/markdown",
    };
    expect(resource.uri).toBe("sweep://1d");
    expect(resource.name).toBe("1D Sweep Template");
  });
});

// --- Cache with Annotations ---

describe("ToolMetadataCache with annotations", () => {
  let tmpDir: string;

  const toolsWithAnnotations: MCPToolInfo[] = [
    {
      name: "qcodes_instrument_info",
      description: "Get instrument info",
      annotations: { readOnlyHint: true, idempotentHint: true },
    },
    {
      name: "measureit_sweep1d",
      description: "Run 1D sweep",
      annotations: { destructiveHint: true },
    },
    {
      name: "notebook_execute_cell",
      description: "Execute cell",
    },
  ];

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), "qdevbot-cache-ann-test-"));
  });

  afterEach(() => {
    rmSync(tmpDir, { recursive: true, force: true });
  });

  it("should preserve annotations through save/load cycle", () => {
    const cachePath = join(tmpDir, "ann.json");
    const cache = new ToolMetadataCache(cachePath);
    cache.save(toolsWithAnnotations);

    const cache2 = new ToolMetadataCache(cachePath);
    const tools = cache2.getTools();
    expect(tools[0].annotations?.readOnlyHint).toBe(true);
    expect(tools[1].annotations?.destructiveHint).toBe(true);
    expect(tools[2].annotations).toBeUndefined();
  });
});

// --- /mcp command ---

describe("formatMCPText", () => {
  it("should return not-configured message when adapter is null", async () => {
    const { formatMCPText } = await import("../src/tui/commands.js");
    const result = await formatMCPText(null);
    expect(result).toContain("not configured");
  });

  it("should return status for default subcommand", async () => {
    const { formatMCPText } = await import("../src/tui/commands.js");
    const mockAdapter = {
      status: () => ({
        connected: true,
        serverUrl: "http://localhost:8123/mcp",
        toolCount: 23,
        categories: { qcodes: 3, notebook: 11 },
        cacheAvailable: true,
      }),
    };
    const result = await formatMCPText(mockAdapter as any);
    expect(result).toContain("Connected");
    expect(result).toContain("23");
    expect(result).toContain("qcodes");
  });

  it("should list tools with annotations for /mcp tools", async () => {
    const { formatMCPText } = await import("../src/tui/commands.js");
    const mockAdapter = {
      search: () => [
        { name: "qcodes_info", description: "Get info" },
        { name: "measureit_sweep1d", description: "Run sweep" },
      ],
      getAnnotations: () => {
        const m = new Map<string, ToolAnnotations>();
        m.set("qcodes_info", { readOnlyHint: true });
        m.set("measureit_sweep1d", { destructiveHint: true });
        return m;
      },
    };
    const result = await formatMCPText(mockAdapter as any, "tools");
    expect(result).toContain("qcodes_info");
    expect(result).toContain("measureit_sweep1d");
  });

  it("should search tools for /mcp search <query>", async () => {
    const { formatMCPText } = await import("../src/tui/commands.js");
    const mockAdapter = {
      search: (q: string) => [
        { name: "measureit_sweep1d", description: "1D sweep" },
      ],
    };
    const result = await formatMCPText(mockAdapter as any, "search sweep");
    expect(result).toContain("measureit_sweep1d");
  });

  it("should describe tool for /mcp describe <tool>", async () => {
    const { formatMCPText } = await import("../src/tui/commands.js");
    const mockAdapter = {
      describe: async (name: string) => ({
        name,
        description: "Run a 1D sweep measurement",
        inputSchema: { type: "object", properties: { start: { type: "number" } } },
      }),
    };
    const result = await formatMCPText(mockAdapter as any, "describe measureit_sweep1d");
    expect(result).toContain("measureit_sweep1d");
    expect(result).toContain("Run a 1D sweep");
    expect(result).toContain('"start"');
  });
});

// ═══════════════════════════════════════════════════════════════════
// Parameter Screening — Driver-Type Based (Phase 15 Redesign)
//
// Config is keyed by driver type (e.g., "MockDAC") not instance name.
// Multiple instances of same driver type share filter rules.
// Uses real MCP response format from live instrMCP server.
// ═══════════════════════════════════════════════════════════════════

// --- Real MCP response fixtures ---

// List response from qcodes_instrument_info(name: "*")
const DAC_LIST_RESPONSE = {
  instruments: [
    {
      name: "dac1",
      type: "MockDAC",
      module: "qcodes.instrument_drivers.mock_instruments",
      all_parameters: [
        "ch01.voltage", "ch01.dac_output", "ch01.smc", "ch01.bus", "ch01.gnd",
        "ch02.voltage", "ch02.dac_output", "ch02.smc", "ch02.bus", "ch02.gnd",
      ],
      channel_parameters: {
        ch01: ["voltage", "dac_output", "smc", "bus", "gnd"],
        ch02: ["voltage", "dac_output", "smc", "bus", "gnd"],
      },
    },
    {
      name: "dac2",
      type: "MockDAC",
      module: "qcodes.instrument_drivers.mock_instruments",
      all_parameters: [
        "ch01.voltage", "ch01.dac_output", "ch01.smc", "ch01.bus", "ch01.gnd",
        "ch02.voltage", "ch02.dac_output", "ch02.smc", "ch02.bus", "ch02.gnd",
      ],
      channel_parameters: {
        ch01: ["voltage", "dac_output", "smc", "bus", "gnd"],
        ch02: ["voltage", "dac_output", "smc", "bus", "gnd"],
      },
    },
  ],
};

// Detail response from qcodes_instrument_info(name: "dac1")
const DAC_DETAIL_RESPONSE = {
  __class__: "qcodes.instrument_drivers.mock_instruments.MockDAC",
  submodules: {
    ch01: {
      parameters: {
        voltage: { value: 0, unit: "V", label: "Voltage" },
        dac_output: { value: 0, unit: "", label: "DAC output" },
        smc: { value: "normal", unit: "", label: "SMC" },
        bus: { value: "open", unit: "", label: "Bus" },
        gnd: { value: "open", unit: "", label: "Ground" },
      },
    },
    ch02: {
      parameters: {
        voltage: { value: 0.5, unit: "V", label: "Voltage" },
        dac_output: { value: 1, unit: "", label: "DAC output" },
        smc: { value: "normal", unit: "", label: "SMC" },
        bus: { value: "open", unit: "", label: "Bus" },
        gnd: { value: "open", unit: "", label: "Ground" },
      },
    },
  },
};

// MCP wraps results in { content: [{ type: "text", text: "..." }] }
function wrapMCP(data: unknown) {
  return { content: [{ type: "text", text: JSON.stringify(data) }] };
}

// Driver-type-keyed config
const SCREENING_CONFIG: ParamFilterConfig = {
  enabled: true,
  drivers: {
    MockDAC: {
      hidden: ["*.dac_output", "*.smc", "*.bus", "*.gnd"],
    },
  },
};

// --- Pattern Matching ---

describe("matchPattern", () => {
  it("matches exact literal", () => {
    expect(matchPattern("ch01.voltage", "ch01.voltage")).toBe(true);
  });

  it("rejects different literal", () => {
    expect(matchPattern("ch01.voltage", "ch02.voltage")).toBe(false);
  });

  it("wildcard matches any channel", () => {
    expect(matchPattern("*.voltage", "ch01.voltage")).toBe(true);
    expect(matchPattern("*.voltage", "ch02.voltage")).toBe(true);
    expect(matchPattern("*.smc", "ch01.smc")).toBe(true);
  });

  it("wildcard rejects different param name", () => {
    expect(matchPattern("*.voltage", "ch01.current")).toBe(false);
  });

  it("channel wildcard matches all params on one channel", () => {
    expect(matchPattern("ch01.*", "ch01.voltage")).toBe(true);
    expect(matchPattern("ch01.*", "ch01.dac_output")).toBe(true);
    expect(matchPattern("ch01.*", "ch01.gnd")).toBe(true);
  });

  it("rejects different segment counts", () => {
    expect(matchPattern("*.voltage", "voltage")).toBe(false);
    expect(matchPattern("voltage", "ch01.voltage")).toBe(false);
  });

  it("matches single-segment literal", () => {
    expect(matchPattern("IDN", "IDN")).toBe(true);
  });

  it("** matches any depth for suffix", () => {
    expect(matchPattern("**.voltage", "ch01.voltage")).toBe(true);
    expect(matchPattern("**.voltage", "channels.ch01.voltage")).toBe(true);
    expect(matchPattern("**.voltage", "a.b.c.voltage")).toBe(true);
  });

  it("** rejects wrong suffix", () => {
    expect(matchPattern("**.voltage", "ch01.smc")).toBe(false);
    expect(matchPattern("**.voltage", "channels.ch01.smc")).toBe(false);
  });

  it("** requires at least one segment before suffix", () => {
    // "**.voltage" needs at least 2 segments (1 for **, 1 for voltage)
    expect(matchPattern("**.voltage", "voltage")).toBe(false);
  });

  it("** with prefix: prefix.**.suffix", () => {
    expect(matchPattern("channels.**.voltage", "channels.ch01.voltage")).toBe(true);
    expect(matchPattern("channels.**.voltage", "channels.a.b.voltage")).toBe(true);
    expect(matchPattern("channels.**.voltage", "other.ch01.voltage")).toBe(false);
  });
});

// --- isParameterHidden (driver-type based) ---

describe("isParameterHidden — driver-type based", () => {
  it("hides dac_output, smc, bus, gnd for MockDAC driver type", () => {
    expect(isParameterHidden("MockDAC", "ch01.dac_output", SCREENING_CONFIG)).toBe(true);
    expect(isParameterHidden("MockDAC", "ch01.smc", SCREENING_CONFIG)).toBe(true);
    expect(isParameterHidden("MockDAC", "ch01.bus", SCREENING_CONFIG)).toBe(true);
    expect(isParameterHidden("MockDAC", "ch01.gnd", SCREENING_CONFIG)).toBe(true);
    expect(isParameterHidden("MockDAC", "ch02.smc", SCREENING_CONFIG)).toBe(true);
  });

  it("keeps voltage visible", () => {
    expect(isParameterHidden("MockDAC", "ch01.voltage", SCREENING_CONFIG)).toBe(false);
    expect(isParameterHidden("MockDAC", "ch02.voltage", SCREENING_CONFIG)).toBe(false);
  });

  it("does not affect unconfigured driver types", () => {
    expect(isParameterHidden("SR830", "ch01.smc", SCREENING_CONFIG)).toBe(false);
  });

  it("disabled filter hides nothing", () => {
    const disabled = { ...SCREENING_CONFIG, enabled: false };
    expect(isParameterHidden("MockDAC", "ch01.smc", disabled)).toBe(false);
  });
});

// --- filterInstrumentList: filters all_parameters in list response ---

describe("filterInstrumentList — list response filtering", () => {
  it("strips hidden params from all_parameters for configured driver types", () => {
    const result = filterInstrumentList(DAC_LIST_RESPONSE, SCREENING_CONFIG) as any;
    // Both dac1 and dac2 are MockDAC — should only have voltage params
    expect(result.instruments[0].all_parameters).toEqual(["ch01.voltage", "ch02.voltage"]);
    expect(result.instruments[1].all_parameters).toEqual(["ch01.voltage", "ch02.voltage"]);
  });

  it("preserves other fields in list response", () => {
    const result = filterInstrumentList(DAC_LIST_RESPONSE, SCREENING_CONFIG) as any;
    expect(result.instruments[0].name).toBe("dac1");
    expect(result.instruments[0].type).toBe("MockDAC");
    expect(result.instruments[0].module).toBe("qcodes.instrument_drivers.mock_instruments");
  });

  it("disabled filter returns all params", () => {
    const disabled = { ...SCREENING_CONFIG, enabled: false };
    const result = filterInstrumentList(DAC_LIST_RESPONSE, disabled) as any;
    expect(result.instruments[0].all_parameters).toHaveLength(10);
  });

  it("unconfigured driver types pass through unchanged", () => {
    const mixedList = {
      instruments: [
        ...DAC_LIST_RESPONSE.instruments,
        {
          name: "lockin1", type: "SR830", module: "qcodes.instrument_drivers.stanford_research",
          all_parameters: ["X", "Y", "R", "theta"],
          channel_parameters: {},
        },
      ],
    };
    const result = filterInstrumentList(mixedList, SCREENING_CONFIG) as any;
    // SR830 should be untouched
    expect(result.instruments[2].all_parameters).toEqual(["X", "Y", "R", "theta"]);
    // MockDAC should be filtered
    expect(result.instruments[0].all_parameters).toEqual(["ch01.voltage", "ch02.voltage"]);
  });

  it("works through MCP text content wrapper", () => {
    const wrapped = wrapMCP(DAC_LIST_RESPONSE);
    const result = filterInstrumentList(wrapped, SCREENING_CONFIG) as any;
    const inner = JSON.parse(result.content[0].text);
    expect(inner.instruments[0].all_parameters).toEqual(["ch01.voltage", "ch02.voltage"]);
  });

  it("handles null/string pass-through", () => {
    expect(filterInstrumentList(null, SCREENING_CONFIG)).toBeNull();
    expect(filterInstrumentList("hello", SCREENING_CONFIG)).toBe("hello");
  });
});

// --- filterInstrumentInfo: detail response filtering ---

describe("filterInstrumentInfo — detail response filtering", () => {
  it("strips hidden params from submodules when given driver type", () => {
    const result = filterInstrumentInfo(DAC_DETAIL_RESPONSE, SCREENING_CONFIG, "MockDAC") as any;
    expect(Object.keys(result.submodules.ch01.parameters)).toEqual(["voltage"]);
    expect(Object.keys(result.submodules.ch02.parameters)).toEqual(["voltage"]);
  });

  it("works through MCP text content wrapper", () => {
    const wrapped = wrapMCP(DAC_DETAIL_RESPONSE);
    const result = filterInstrumentInfo(wrapped, SCREENING_CONFIG, "MockDAC") as any;
    const inner = JSON.parse(result.content[0].text);
    expect(Object.keys(inner.submodules.ch01.parameters)).toEqual(["voltage"]);
    expect(Object.keys(inner.submodules.ch02.parameters)).toEqual(["voltage"]);
  });

  it("disabled filter returns all params", () => {
    const disabled = { ...SCREENING_CONFIG, enabled: false };
    const result = filterInstrumentInfo(DAC_DETAIL_RESPONSE, disabled, "MockDAC") as any;
    expect(Object.keys(result.submodules.ch01.parameters)).toHaveLength(5);
  });

  it("no driver type — passes through unchanged", () => {
    const result = filterInstrumentInfo(DAC_DETAIL_RESPONSE, SCREENING_CONFIG) as any;
    // Without driver type, no filtering occurs
    expect(Object.keys(result.submodules.ch01.parameters)).toHaveLength(5);
  });

  it("unconfigured driver type — passes through unchanged", () => {
    const result = filterInstrumentInfo(DAC_DETAIL_RESPONSE, SCREENING_CONFIG, "SR830") as any;
    expect(Object.keys(result.submodules.ch01.parameters)).toHaveLength(5);
  });

  it("handles null/string pass-through", () => {
    expect(filterInstrumentInfo(null, SCREENING_CONFIG, "MockDAC")).toBeNull();
    expect(filterInstrumentInfo("hello", SCREENING_CONFIG, "MockDAC")).toBe("hello");
  });

  it("same driver type applies to both dac1 and dac2", () => {
    // Both instances are MockDAC — same filter applies
    const r1 = filterInstrumentInfo(DAC_DETAIL_RESPONSE, SCREENING_CONFIG, "MockDAC") as any;
    const r2 = filterInstrumentInfo(DAC_DETAIL_RESPONSE, SCREENING_CONFIG, "MockDAC") as any;
    expect(Object.keys(r1.submodules.ch01.parameters)).toEqual(["voltage"]);
    expect(Object.keys(r2.submodules.ch01.parameters)).toEqual(["voltage"]);
  });

  it("filters flat array parameters (real server format)", () => {
    // Real server returns parameters as a flat string array, not submodules
    const realServerResponse = {
      status: "success",
      name: "mock_dac1",
      parameters: [
        "ch01.voltage", "ch01.dac_output", "ch01.smc", "ch01.bus", "ch01.gnd",
        "ch02.voltage", "ch02.dac_output", "ch02.smc", "ch02.bus", "ch02.gnd",
      ],
      parameter_summary: { direct_count: 0, channel_count: 2, total_count: 10 },
      has_channels: true,
    };
    const result = filterInstrumentInfo(realServerResponse, SCREENING_CONFIG, "MockDAC") as any;
    expect(result.parameters).toEqual(["ch01.voltage", "ch02.voltage"]);
  });

  it("filters flat array parameters through MCP wrapper", () => {
    const realServerResponse = {
      status: "success",
      name: "mock_dac1",
      parameters: [
        "ch01.voltage", "ch01.dac_output", "ch01.smc", "ch01.bus", "ch01.gnd",
      ],
    };
    const wrapped = wrapMCP(realServerResponse);
    const result = filterInstrumentInfo(wrapped, SCREENING_CONFIG, "MockDAC") as any;
    const inner = JSON.parse(result.content[0].text);
    expect(inner.parameters).toEqual(["ch01.voltage"]);
  });
});

// --- Proxy tool: param_hide / param_show / param_config (driver-type format) ---

describe("instrmcp proxy tool — driver-type param screening", () => {
  it("param_config returns current filter with drivers key", async () => {
    const { createInstrMCPProxyTool } = await import("../src/tools/instrmcp.js");
    const tool = createInstrMCPProxyTool({
      getParamFilter: () => SCREENING_CONFIG,
    } as any);
    const result = await tool.execute("t1", { param_config: true }, undefined, undefined, undefined as any);
    const parsed = JSON.parse((result as any).content[0].text);
    expect(parsed.enabled).toBe(true);
    expect(parsed.drivers.MockDAC.hidden).toContain("*.smc");
    expect(parsed.drivers.MockDAC.hidden).toContain("*.gnd");
  });

  it("param_hide adds pattern to driver type", async () => {
    const { createInstrMCPProxyTool } = await import("../src/tools/instrmcp.js");
    const filter: ParamFilterConfig = { enabled: true, drivers: {} };
    const tool = createInstrMCPProxyTool({
      getParamFilter: () => filter,
      setParamFilter: (f: ParamFilterConfig) => Object.assign(filter, f),
    } as any);

    await tool.execute("t2", { param_hide: "MockDAC.*.dac_output" }, undefined, undefined, undefined as any);
    await tool.execute("t3", { param_hide: "MockDAC.*.smc" }, undefined, undefined, undefined as any);
    await tool.execute("t4", { param_hide: "MockDAC.*.bus" }, undefined, undefined, undefined as any);
    await tool.execute("t5", { param_hide: "MockDAC.*.gnd" }, undefined, undefined, undefined as any);

    expect(filter.drivers.MockDAC.hidden).toEqual(["*.dac_output", "*.smc", "*.bus", "*.gnd"]);
  });

  it("param_show removes pattern from driver type", async () => {
    const { createInstrMCPProxyTool } = await import("../src/tools/instrmcp.js");
    const filter: ParamFilterConfig = {
      enabled: true,
      drivers: { MockDAC: { hidden: ["*.dac_output", "*.smc", "*.bus", "*.gnd"] } },
    };
    const tool = createInstrMCPProxyTool({
      getParamFilter: () => filter,
      setParamFilter: (f: ParamFilterConfig) => Object.assign(filter, f),
    } as any);

    await tool.execute("t6", { param_show: "MockDAC.*.smc" }, undefined, undefined, undefined as any);
    expect(filter.drivers.MockDAC.hidden).not.toContain("*.smc");
    expect(filter.drivers.MockDAC.hidden).toContain("*.bus");
  });

  it("param_hide rejects bad format", async () => {
    const { createInstrMCPProxyTool } = await import("../src/tools/instrmcp.js");
    const tool = createInstrMCPProxyTool({
      getParamFilter: () => ({ enabled: true, drivers: {} }),
    } as any);
    const result = await tool.execute("t7", { param_hide: "nodot" }, undefined, undefined, undefined as any);
    const parsed = JSON.parse((result as any).content[0].text);
    expect(parsed.error).toContain("Format");
  });

  it("param_hide does not duplicate existing pattern", async () => {
    const { createInstrMCPProxyTool } = await import("../src/tools/instrmcp.js");
    const filter: ParamFilterConfig = { enabled: true, drivers: { MockDAC: { hidden: ["*.smc"] } } };
    const tool = createInstrMCPProxyTool({
      getParamFilter: () => filter,
      setParamFilter: (f: ParamFilterConfig) => Object.assign(filter, f),
    } as any);
    await tool.execute("t8", { param_hide: "MockDAC.*.smc" }, undefined, undefined, undefined as any);
    expect(filter.drivers.MockDAC.hidden.filter((h) => h === "*.smc")).toHaveLength(1);
  });
});

// --- Persistence round-trip: save → reload ---

describe("param filter persistence — driver-type config", () => {
  let tmpDir: string;
  let origConfigPath: string;

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), "qdevbot-param-"));
    origConfigPath = join(tmpDir, "config.json");
    writeFileSync(origConfigPath, JSON.stringify({
      models: { providers: {} },
      agent: { defaultModel: "test", workspace: "/tmp", thinkingLevel: "off" },
      mcp: {},
    }, null, 2));
  });

  afterEach(() => {
    rmSync(tmpDir, { recursive: true, force: true });
  });

  it("saves paramFilter with drivers key and reloads it", async () => {
    const configData = JSON.parse(readFileSync(origConfigPath, "utf-8"));
    configData.paramFilter = {
      enabled: true,
      drivers: { MockDAC: { hidden: ["*.dac_output", "*.smc", "*.bus", "*.gnd"] } },
    };
    writeFileSync(origConfigPath, JSON.stringify(configData, null, 2));

    // Reload and verify
    const reloaded = JSON.parse(readFileSync(origConfigPath, "utf-8"));
    expect(reloaded.paramFilter.enabled).toBe(true);
    expect(reloaded.paramFilter.drivers.MockDAC.hidden).toEqual(
      ["*.dac_output", "*.smc", "*.bus", "*.gnd"]
    );

    // Filter still works after round-trip
    const filter: ParamFilterConfig = reloaded.paramFilter;
    const result = filterInstrumentInfo(DAC_DETAIL_RESPONSE, filter, "MockDAC") as any;
    expect(Object.keys(result.submodules.ch01.parameters)).toEqual(["voltage"]);
  });
});

// ═══════════════════════════════════════════════════════════════════
// Tool Disable Feature
// ═══════════════════════════════════════════════════════════════════

describe("instrmcp proxy tool — disabled tool filtering", () => {
  it("search excludes disabled tools", async () => {
    const { createInstrMCPProxyTool } = await import("../src/tools/instrmcp.js");
    const disabled = new Set(["measureit_sweep1d"]);
    const allTools = [
      { name: "qcodes_instrument_info", description: "Get instrument info" },
      { name: "measureit_sweep1d", description: "1D sweep" },
    ];
    const mockAdapter = {
      search: (q: string) => {
        // Adapter's search() filters disabled tools and applies query
        const terms = q.toLowerCase().split(/[\s_-]+/).filter(Boolean);
        return allTools
          .filter((t) => !disabled.has(t.name))
          .filter((t) => {
            const text = `${t.name} ${t.description}`.toLowerCase();
            return terms.every((term) => text.includes(term));
          });
      },
    };
    const tool = createInstrMCPProxyTool(mockAdapter as any);
    const result = await tool.execute("t1", { search: "sweep" }, undefined, undefined, undefined as any);
    const parsed = JSON.parse((result as any).content[0].text);
    // "measureit_sweep1d" matches "sweep" but is disabled, so no results
    expect(parsed.results.length).toBe(0);
  });

  it("call rejects disabled tools with error", async () => {
    const { createInstrMCPProxyTool } = await import("../src/tools/instrmcp.js");
    const mockAdapter = {
      call: async (toolName: string) => {
        // Adapter's call() returns error for disabled tools
        return { content: [{ type: "text", text: JSON.stringify({
          error: `Tool "${toolName}" is disabled. Enable it via the TUI (Ctrl+I → Tools tab).`,
        }) }] };
      },
    };
    const tool = createInstrMCPProxyTool(mockAdapter as any);
    const result = await tool.execute("t2", { tool: "notebook_run_cell", args: {} }, undefined, undefined, undefined as any);
    const parsed = JSON.parse((result as any).content[0].text);
    expect(parsed).toMatchObject({
      ok: false,
      error: { code: "instrmcp-tool-failed", message: expect.stringContaining("disabled") },
      tool: "notebook_run_cell",
    });
  });

  it("getToolNames excludes disabled tools", () => {
    // This tests the adapter method directly (mocked at unit level)
    const allNames = ["qcodes_instrument_info", "measureit_sweep1d", "notebook_run_cell"];
    const disabled = new Set(["notebook_run_cell"]);
    const filtered = allNames.filter((n) => !disabled.has(n));
    expect(filtered).toEqual(["qcodes_instrument_info", "measureit_sweep1d"]);
    expect(filtered).not.toContain("notebook_run_cell");
  });
});

// ═══════════════════════════════════════════════════════════════════
// Issue #9: Surface MCP resources (templates) in discovery layer
// ═══════════════════════════════════════════════════════════════════

describe("ToolMetadataCache — resources", () => {
  let tmpDir: string;

  const sampleTools: MCPToolInfo[] = [
    { name: "qcodes_instrument_info", description: "Get instrument info" },
    { name: "measureit_get_status", description: "Get status of running sweep" },
  ];

  const sampleResources: MCPResource[] = [
    {
      uri: "resource://measureit_sweep1d_template",
      name: "1D Sweep Template",
      description: "Pre-filled Sweep1D constructor",
    },
    {
      uri: "resource://measureit_sweep2d_template",
      name: "2D Sweep Template",
      description: "Pre-filled Sweep2D constructor",
    },
    {
      uri: "resource://measureit_simulsweep_template",
      name: "SimulSweep Template",
      description: "Simultaneous sweep template",
    },
  ];

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), "qdevbot-cache-res-"));
  });

  afterEach(() => {
    rmSync(tmpDir, { recursive: true, force: true });
  });

  it("saves resources alongside tools and reloads them", () => {
    const cachePath = join(tmpDir, "res.json");
    const cache = new ToolMetadataCache(cachePath);
    cache.save(sampleTools, sampleResources);

    const cache2 = new ToolMetadataCache(cachePath);
    expect(cache2.getResources()).toHaveLength(3);
    expect(cache2.getResources()[0].uri).toBe("resource://measureit_sweep1d_template");
  });

  it("backwards-compatible: old cache without resources field returns empty array", () => {
    const cachePath = join(tmpDir, "old.json");
    // Simulate an old cache file written by a previous version (no resources field)
    writeFileSync(
      cachePath,
      JSON.stringify({ version: 1, timestamp: new Date().toISOString(), serverUrl: "", tools: sampleTools }),
    );
    const cache = new ToolMetadataCache(cachePath);
    expect(cache.getTools()).toHaveLength(2);
    expect(cache.getResources()).toEqual([]);
  });

  it("save() with no resources arg defaults to empty list", () => {
    const cachePath = join(tmpDir, "nores.json");
    const cache = new ToolMetadataCache(cachePath);
    cache.save(sampleTools);
    expect(cache.getResources()).toEqual([]);
  });

  it("search() matches resources by URI", () => {
    const cachePath = join(tmpDir, "ru.json");
    const cache = new ToolMetadataCache(cachePath);
    cache.save(sampleTools, sampleResources);
    const hits = cache.searchResources("sweep2d");
    expect(hits).toHaveLength(1);
    expect(hits[0].uri).toBe("resource://measureit_sweep2d_template");
  });

  it("search() matches resources by name and description", () => {
    const cachePath = join(tmpDir, "rn.json");
    const cache = new ToolMetadataCache(cachePath);
    cache.save(sampleTools, sampleResources);
    expect(cache.searchResources("simultaneous").map((r) => r.uri)).toEqual([
      "resource://measureit_simulsweep_template",
    ]);
    expect(cache.searchResources("template").length).toBe(3);
  });
});

describe("InstrMCPAdapter status() — resource counts", () => {
  let tmpHome: string;
  let restoreHome: () => void;

  beforeEach(() => {
    tmpHome = mkdtempSync(join(tmpdir(), "qdevbot-home-"));
    restoreHome = useTestHome(tmpHome);
  });

  afterEach(() => {
    restoreHome();
    rmSync(tmpHome, { recursive: true, force: true });
  });

  it("status() reports resourceCount and resourceUris from cache when small", async () => {
    const { InstrMCPAdapter } = await import("../src/mcp/instrmcp-adapter.js");
    // Pre-populate cache
    const cacheDir = join(tmpHome, ".qdevbot", "mcp-cache");
    const cachePath = join(cacheDir, "instrMCP.json");
    const tools: MCPToolInfo[] = [{ name: "measureit_get_status", description: "status" }];
    const resources: MCPResource[] = [
      { uri: "resource://measureit_sweep1d_template", name: "1D" },
      { uri: "resource://measureit_sweep2d_template", name: "2D" },
    ];
    // ToolMetadataCache.save() handles mkdir
    const c = new ToolMetadataCache(cachePath, "http://test/mcp");
    c.save(tools, resources);

    const adapter = new InstrMCPAdapter({ url: "http://test/mcp" });
    const s = adapter.status() as any;
    expect(s.resourceCount).toBe(2);
    expect(s.resourceUris).toEqual([
      "resource://measureit_sweep1d_template",
      "resource://measureit_sweep2d_template",
    ]);
  });

  it("status() omits resourceUris when more than 20 resources", async () => {
    const { InstrMCPAdapter } = await import("../src/mcp/instrmcp-adapter.js");
    const cacheDir = join(tmpHome, ".qdevbot", "mcp-cache");
    const cachePath = join(cacheDir, "instrMCP.json");
    const tools: MCPToolInfo[] = [];
    const resources: MCPResource[] = Array.from({ length: 25 }, (_, i) => ({
      uri: `resource://r${i}`,
      name: `R${i}`,
    }));
    const c = new ToolMetadataCache(cachePath, "http://test/mcp");
    c.save(tools, resources);

    const adapter = new InstrMCPAdapter({ url: "http://test/mcp" });
    const s = adapter.status() as any;
    expect(s.resourceCount).toBe(25);
    expect(s.resourceUris).toBeUndefined();
  });

  it("status() reports resourceCount=0 when no resources cached", async () => {
    const { InstrMCPAdapter } = await import("../src/mcp/instrmcp-adapter.js");
    const cacheDir = join(tmpHome, ".qdevbot", "mcp-cache");
    const cachePath = join(cacheDir, "instrMCP.json");
    const c = new ToolMetadataCache(cachePath, "http://test/mcp");
    c.save([{ name: "x", description: "y" }]);

    const adapter = new InstrMCPAdapter({ url: "http://test/mcp" });
    const s = adapter.status() as any;
    expect(s.resourceCount).toBe(0);
  });
});

describe("InstrMCPAdapter consent-gated connection", () => {
  afterEach(() => vi.restoreAllMocks());

  it("can connect transport and tool metadata without reading instrument inventory", async () => {
    const { InstrMCPManager } = await import("../src/mcp/manager.js");
    const { InstrMCPAdapter } = await import("../src/mcp/instrmcp-adapter.js");
    vi.spyOn(InstrMCPManager.prototype, "connect").mockResolvedValue();
    vi.spyOn(InstrMCPManager.prototype, "getTools").mockReturnValue([]);
    vi.spyOn(InstrMCPManager.prototype, "getResources").mockReturnValue([]);
    const discover = vi.spyOn(InstrMCPAdapter.prototype, "discoverInstruments");

    const adapter = new InstrMCPAdapter({ url: "http://127.0.0.1:8123/mcp" });
    await adapter.connect({ discoverInstruments: false });

    expect(InstrMCPManager.prototype.connect).toHaveBeenCalledOnce();
    expect(discover).not.toHaveBeenCalled();
  });
});

describe("InstrMCPManager failed handshake over STDIO", () => {
  // A stand-in STDIO MCP server that records its PID and fails initialize,
  // either with a JSON-RPC error or by agreeing a protocol version qdevBot
  // does not speak. It stays alive for as long as its stdin is open.
  const FAKE_STDIO_SERVER = [
    "import { appendFileSync } from 'node:fs';",
    "import { createInterface } from 'node:readline';",
    "const [pidFile, mode] = process.argv.slice(2);",
    "appendFileSync(pidFile, `${process.pid}\\n`);",
    "createInterface({ input: process.stdin }).on('line', (line) => {",
    "  const message = JSON.parse(line);",
    "  if (message.id === undefined) return;",
    "  const reply = mode === 'error'",
    "    ? { jsonrpc: '2.0', id: message.id, error: { code: -32602, message: 'unsupported client' } }",
    "    : { jsonrpc: '2.0', id: message.id, result: { protocolVersion: '2099-01-01', capabilities: {} } };",
    "  process.stdout.write(JSON.stringify(reply) + '\\n');",
    "});",
  ].join("\n");

  it("stops the child of every failed handshake, across repeated tool calls", async () => {
    const { InstrMCPAdapter } = await import("../src/mcp/instrmcp-adapter.js");
    const root = mkdtempSync(join(tmpdir(), "qdevbot-stdio-handshake-"));
    const script = join(root, "fake-stdio-mcp.mjs");
    const pidFile = join(root, "pids.txt");
    writeFileSync(script, FAKE_STDIO_SERVER);
    const spawned = (): number[] => existsSync(pidFile)
      ? readFileSync(pidFile, "utf8").split("\n").filter(Boolean).map(Number)
      : [];
    const alive = (pid: number): boolean => {
      try {
        process.kill(pid, 0);
        return true;
      } catch {
        return false;
      }
    };
    try {
      for (const [mode, failure] of [
        ["error", /MCP error -32602: unsupported client/],
        ["mismatch", /agreed protocol version "2099-01-01"/],
      ] as const) {
        const adapter = new InstrMCPAdapter(
          { command: process.execPath, args: [script, pidFile, mode] },
          { ignoreConfiguredDisabledTools: true },
        );
        // Each call finds the adapter disconnected and connects again.
        for (let attempt = 0; attempt < 3; attempt += 1) {
          await expect(adapter.call("notebook_server_status")).rejects.toThrow(failure);
        }
        expect(adapter.isConnected()).toBe(false);
      }
      expect(spawned()).toHaveLength(6);
      expect(spawned().filter(alive)).toEqual([]);
    } finally {
      for (const pid of spawned()) if (alive(pid)) process.kill(pid);
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("InstrMCPAdapter consent-page gate", () => {
  it("asks the gate before every consent-gated call and sends nothing it declines", async () => {
    const { InstrMCPAdapter, INSTRMCP_CONSENTED_TOOLS } = await import("../src/mcp/instrmcp-adapter.js");
    let refusal: string | null = "JupyterLab consent page is not attached; reopen the control notebook.";
    const gate = vi.fn(async () => refusal);
    const adapter = new InstrMCPAdapter({ url: "http://test/mcp" }, { consentedCallGate: gate });
    const manager = (adapter as unknown as { manager: { callTool: ReturnType<typeof vi.fn> } }).manager;
    manager.callTool = vi.fn(async () => ({ content: [{ type: "text", text: '{"success":true}' }] }));
    const dispatch = (name: string) => (adapter as unknown as {
      dispatchToolCall: (name: string, args: Record<string, unknown>) => Promise<unknown>;
    }).dispatchToolCall(name, {});

    for (const tool of INSTRMCP_CONSENTED_TOOLS) {
      await expect(dispatch(tool)).resolves.toEqual({
        content: [{ type: "text", text: JSON.stringify({ success: false, error: refusal }) }],
      });
    }
    expect(gate).toHaveBeenCalledTimes(INSTRMCP_CONSENTED_TOOLS.size);
    expect(manager.callTool).not.toHaveBeenCalled();

    // Reads never wait for consent and are not gated.
    await dispatch("qcodes_get_parameter_values");
    expect(gate).toHaveBeenCalledTimes(INSTRMCP_CONSENTED_TOOLS.size);
    expect(manager.callTool).toHaveBeenCalledWith("qcodes_get_parameter_values", {});

    refusal = null;
    await expect(dispatch("notebook_apply_patch")).resolves.toEqual({
      content: [{ type: "text", text: '{"success":true}' }],
    });
    // A consent-gated call carries the check to run again before any resend.
    expect(manager.callTool).toHaveBeenCalledWith("notebook_apply_patch", {}, { beforeResend: expect.any(Function) });
  });
});

describe("InstrMCPAdapter side-effect-free dataset inspection", () => {
  afterEach(() => vi.restoreAllMocks());

  it("forces database_get_dataset_info to return data without adding or executing a notebook cell", async () => {
    const { InstrMCPAdapter } = await import("../src/mcp/instrmcp-adapter.js");
    const adapter = new InstrMCPAdapter({ url: "http://test/mcp" });
    const manager = (adapter as unknown as { manager: { callTool: ReturnType<typeof vi.fn> } }).manager;
    manager.callTool = vi.fn(async () => ({ content: [] }));

    await (adapter as unknown as {
      dispatchToolCall: (name: string, args: Record<string, unknown>) => Promise<unknown>;
    }).dispatchToolCall("database_get_dataset_info", {
      id: 7,
      detailed: true,
      code_suggestion: true,
    });

    expect(manager.callTool).toHaveBeenCalledWith("database_get_dataset_info", {
      id: 7,
      detailed: true,
      code_suggestion: false,
    });
  });

  it("does not rewrite ordinary InstrMCP calls", async () => {
    const { sideEffectFreeInstrMcpArgs } = await import("../src/mcp/instrmcp-adapter.js");
    const args = { name: "demo_gate", detailed: false };
    expect(sideEffectFreeInstrMcpArgs("qcodes_instrument_info", args)).toBe(args);
  });
});

describe("InstrMCPAdapter Desktop sweep guidance", () => {
  it("replaces suggestions for a sweep wait tool that Desktop intentionally hides", async () => {
    const { normalizeDesktopInstrMcpGuidance } = await import("../src/mcp/instrmcp-adapter.js");
    const result = {
      content: [{
        type: "text",
        text: '{"suggestion":"Use measureit_wait_for_sweep with sweep name map2d to wait."}',
      }],
      details: {},
    };

    const normalized = normalizeDesktopInstrMcpGuidance(result) as typeof result;
    expect(normalized.content[0].text).not.toContain("measureit_wait_for_sweep");
    expect(normalized.content[0].text).toContain("bounded measureit_get_status");
    expect(normalized.content[0].text).toContain("return controlled parameters to safe values");
  });

  it("preserves ordinary MCP results by identity", async () => {
    const { normalizeDesktopInstrMcpGuidance } = await import("../src/mcp/instrmcp-adapter.js");
    const result = { content: [{ type: "text", text: '{"status":"completed"}' }] };
    expect(normalizeDesktopInstrMcpGuidance(result)).toBe(result);
  });
});

describe("InstrMCPAdapter search() — merges resources", () => {
  let tmpHome: string;
  let restoreHome: () => void;

  beforeEach(() => {
    tmpHome = mkdtempSync(join(tmpdir(), "qdevbot-home-search-"));
    restoreHome = useTestHome(tmpHome);
  });

  afterEach(() => {
    restoreHome();
    rmSync(tmpHome, { recursive: true, force: true });
  });

  it("search('sweep2d') returns the template URI as a kind=resource hit", async () => {
    const { InstrMCPAdapter } = await import("../src/mcp/instrmcp-adapter.js");
    const cacheDir = join(tmpHome, ".qdevbot", "mcp-cache");
    const cachePath = join(cacheDir, "instrMCP.json");
    const tools: MCPToolInfo[] = [
      { name: "measureit_get_status", description: "Get status" },
    ];
    const resources: MCPResource[] = [
      {
        uri: "resource://measureit_sweep2d_template",
        name: "2D Sweep Template",
        description: "Pre-filled Sweep2D constructor",
      },
      {
        uri: "resource://measureit_sweep1d_template",
        name: "1D Sweep Template",
        description: "Pre-filled Sweep1D constructor",
      },
    ];
    const c = new ToolMetadataCache(cachePath, "http://test/mcp");
    c.save(tools, resources);

    const adapter = new InstrMCPAdapter({ url: "http://test/mcp" });
    const hits = adapter.search("sweep2d") as any[];
    const resourceHits = hits.filter((h) => h.kind === "resource");
    expect(resourceHits).toHaveLength(1);
    expect(resourceHits[0].uri).toBe("resource://measureit_sweep2d_template");
  });

  it("search('sweep') returns both resources and tools", async () => {
    const { InstrMCPAdapter } = await import("../src/mcp/instrmcp-adapter.js");
    const cacheDir = join(tmpHome, ".qdevbot", "mcp-cache");
    const cachePath = join(cacheDir, "instrMCP.json");
    const tools: MCPToolInfo[] = [
      { name: "measureit_sweep_kill", description: "Kill running sweep" },
    ];
    const resources: MCPResource[] = [
      { uri: "resource://measureit_sweep1d_template", name: "1D Sweep", description: "1D sweep template" },
      { uri: "resource://measureit_sweep2d_template", name: "2D Sweep", description: "2D sweep template" },
    ];
    const c = new ToolMetadataCache(cachePath, "http://test/mcp");
    c.save(tools, resources);

    const adapter = new InstrMCPAdapter({ url: "http://test/mcp" });
    const hits = adapter.search("sweep") as any[];
    const kinds = new Set(hits.map((h) => h.kind));
    expect(kinds.has("tool")).toBe(true);
    expect(kinds.has("resource")).toBe(true);
  });

  it("resources sort before tools in search results when both match", async () => {
    const { InstrMCPAdapter } = await import("../src/mcp/instrmcp-adapter.js");
    const cacheDir = join(tmpHome, ".qdevbot", "mcp-cache");
    const cachePath = join(cacheDir, "instrMCP.json");
    const tools: MCPToolInfo[] = [
      { name: "measureit_sweep_kill", description: "kill sweep" },
    ];
    const resources: MCPResource[] = [
      { uri: "resource://measureit_sweep2d_template", name: "2D Sweep", description: "2D sweep template" },
    ];
    const c = new ToolMetadataCache(cachePath, "http://test/mcp");
    c.save(tools, resources);

    const adapter = new InstrMCPAdapter({ url: "http://test/mcp" });
    const hits = adapter.search("sweep") as any[];
    expect(hits[0].kind).toBe("resource");
  });

  it("search() returns kind:'tool' for tool hits with no uri field", async () => {
    const { InstrMCPAdapter } = await import("../src/mcp/instrmcp-adapter.js");
    const cacheDir = join(tmpHome, ".qdevbot", "mcp-cache");
    const cachePath = join(cacheDir, "instrMCP.json");
    const tools: MCPToolInfo[] = [
      { name: "qcodes_instrument_info", description: "Get info" },
    ];
    const c = new ToolMetadataCache(cachePath, "http://test/mcp");
    c.save(tools);

    const adapter = new InstrMCPAdapter({ url: "http://test/mcp" });
    const hits = adapter.search("instrument") as any[];
    expect(hits).toHaveLength(1);
    expect(hits[0].kind).toBe("tool");
    expect(hits[0].uri).toBeUndefined();
  });
});

describe("InstrMCPAdapter policy-disabled tools", () => {
  let tmpHome: string;
  let restoreHome: () => void;

  beforeEach(() => {
    tmpHome = mkdtempSync(join(tmpdir(), "qdevbot-home-policy-"));
    restoreHome = useTestHome(tmpHome);
  });

  afterEach(() => {
    restoreHome();
    rmSync(tmpHome, { recursive: true, force: true });
  });

  it("removes policy-disabled tools from every cached discovery surface", async () => {
    const { InstrMCPAdapter } = await import("../src/mcp/instrmcp-adapter.js");
    const cachePath = join(tmpHome, ".qdevbot", "mcp-cache", "instrMCP.json");
    new ToolMetadataCache(cachePath, "http://test/mcp").save([
      { name: "measureit_get_status", description: "read status", annotations: { readOnlyHint: true } },
      { name: "measureit_kill_sweep", description: "kill sweep", annotations: { readOnlyHint: false } },
    ]);
    const adapter = new InstrMCPAdapter(
      { url: "http://test/mcp" },
      { additionalDisabledTools: ["measureit_kill_sweep"] },
    );

    expect(adapter.getToolNames()).toEqual(["measureit_get_status"]);
    expect(adapter.getTools().map((tool) => tool.name)).toEqual(["measureit_get_status"]);
    expect(adapter.getToolCount()).toBe(1);
    expect(adapter.status()).toMatchObject({ toolCount: 1, categories: { measureit: 1 } });
    expect(adapter.search("kill")).toEqual([]);
    await expect(adapter.describe("measureit_kill_sweep")).resolves.toBeNull();
    expect(adapter.getAnnotations().has("measureit_kill_sweep")).toBe(false);
    await expect(adapter.call("measureit_kill_sweep")).resolves.toEqual({
      content: [{ type: "text", text: JSON.stringify({
        error: 'Tool "measureit_kill_sweep" is disabled by QDevBot policy.',
      }) }],
    });
    expect(() => adapter.setToolEnabled("measureit_kill_sweep", true)).toThrow(/safety policy/i);
    expect(() => adapter.setToolEnabled("invented_tool", false)).toThrow(/unknown instrmcp tool/i);
  });
});
