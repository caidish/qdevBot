/**
 * InstrMCPAdapter: Token-efficient proxy adapter for instrMCP.
 * Inspired by pi-mcp-adapter — single proxy tool with on-demand discovery.
 * Supports lazy connection, metadata caching, and search/describe/call operations.
 */

import { join } from "path";
import { qdevbotHome } from "../qdevbot-home.js";
import { InstrMCPManager } from "./manager.js";
import { ToolMetadataCache } from "./tool-cache.js";
import { createInstrMcpConsentPageGate } from "./consent-page-gate.js";
import {
  loadParamFilter,
  saveParamFilter,
  filterInstrumentInfo,
  filterInstrumentList,
  isParameterHidden,
  type ParamFilterConfig,
} from "./param-filter.js";
import type { MCPToolInfo, MCPResource, ToolAnnotations, InstrumentInventoryEntry } from "./types.js";
import { loadInstrMCPConfig, saveInstrMCPConfig, type MCPServerConfig } from "../config.js";
import type {
  DesktopDeviceWriteBroker,
  DesktopDeviceWriteLease,
} from "../desktop/device-write-broker.js";

export interface AdapterStatus {
  connected: boolean;
  serverUrl: string | null;
  toolCount: number;
  categories: Record<string, number>;
  cacheAvailable: boolean;
  /** Number of MCP resources (templates, examples) advertised by the server. */
  resourceCount: number;
  /** All resource URIs when resourceCount <= 20; omitted otherwise. */
  resourceUris?: string[];
}

export interface ToolSearchResult {
  name: string;
  description: string;
  /** "tool" for MCP tools, "resource" for advertised resources (templates). */
  kind: "tool" | "resource";
  /** Resource URI — present only when kind === "resource". */
  uri?: string;
}

const STATUS_RESOURCE_URIS_MAX = 20;

export interface ToolDescription {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

export interface InstrMCPAdapterOptions {
  /** Tools hidden from every Agent-facing discovery and call surface. */
  additionalDisabledTools?: Iterable<string>;
  /** Lifecycle probes must inspect the real server, independent of user filters. */
  ignoreConfiguredDisabledTools?: boolean;
  /** Project-scoped device-write epoch used by every hardware-capable call. */
  deviceWriteBroker?: DesktopDeviceWriteBroker;
  /** A caller-issued lease permits composition without silently minting one. */
  normalWriteLease?: DesktopDeviceWriteLease;
  /**
   * Consulted before every send of a consent-gated call, resends included.
   * A returned message declines the call without sending it; null lets it
   * proceed. The Desktop passes its nonce-bound gate; every other client
   * gets the gate on InstrMCP's own consent-page report
   * (createInstrMcpConsentPageGate). There is no way to have none.
   */
  consentedCallGate?: (toolName: string) => Promise<string | null>;
}

/** The consent gate declined a resend; the call was not sent again. */
class ConsentedCallRefused extends Error {}

/** InstrMCP tools that wait for the researcher's JupyterLab consent decision. */
export const INSTRMCP_CONSENTED_TOOLS: ReadonlySet<string> = new Set([
  "notebook_execute_code",
  "notebook_execute_cell",
  "notebook_execute_active_cell",
  "notebook_apply_patch",
  "notebook_delete_cell",
]);

/**
 * MeasureIt currently exposes these hardware-mutating operations without the
 * InstrMCP consent manager. Desktop Agents must not see them until upstream
 * wraps them in the same consent flow as notebook execution/editing tools.
 */
export const DESKTOP_AGENT_BLOCKED_INSTRMCP_TOOLS = [
  "measureit_kill_sweep",
  "measureit_wait_for_sweep",
] as const;

const cacheDir = (): string => join(qdevbotHome(), "mcp-cache");

/**
 * Token-efficient adapter for instrMCP server.
 * Provides proxy operations: status, search, describe, call.
 */
export class InstrMCPAdapter {
  private manager: InstrMCPManager;
  private cache: ToolMetadataCache;
  private config: MCPServerConfig;
  private paramFilter: ParamFilterConfig;
  private disabledTools: Set<string>;
  private readonly mandatoryDisabledTools: Set<string>;
  private instrumentDriverMap: Map<string, string> = new Map(); // "dac1" → "MockDAC"
  private instrumentInventory: InstrumentInventoryEntry[] = [];
  private discoveryPromise: Promise<void> | null = null;
  private readonly normalWriteLease?: DesktopDeviceWriteLease;
  private readonly consentedCallGate: (toolName: string) => Promise<string | null>;

  constructor(config: MCPServerConfig, options: InstrMCPAdapterOptions = {}) {
    this.config = config;
    this.manager = new InstrMCPManager(config);
    const cachePath = join(cacheDir(), "instrMCP.json");
    this.cache = new ToolMetadataCache(cachePath, config.url || "stdio");
    this.paramFilter = loadParamFilter();
    const configuredDisabledTools = options.ignoreConfiguredDisabledTools
      ? []
      : loadInstrMCPConfig().disabledTools || [];
    this.mandatoryDisabledTools = new Set(options.additionalDisabledTools ?? []);
    this.disabledTools = new Set([
      ...configuredDisabledTools,
      ...this.mandatoryDisabledTools,
    ]);
    this.normalWriteLease = options.normalWriteLease
      ?? options.deviceWriteBroker?.acquireNormalWriteLease("instrmcp");
    this.consentedCallGate = options.consentedCallGate ?? createInstrMcpConsentPageGate(
      async (toolName, args) => unwrapMCPResult(await this.manager.callTool(toolName, args)),
    );
  }

  /**
   * Explicitly connect to the instrMCP server.
   */
  async connect(options: { discoverInstruments?: boolean } = {}): Promise<void> {
    await this.manager.connect();
    // Update cache with fresh tool + resource metadata so search/status
    // remain useful when offline.
    const tools = this.manager.getTools();
    const resources = this.manager.getResources();
    this.cache.save([...tools], [...resources]);
    if (options.discoverInstruments === false) {
      this.discoveryPromise = null;
      return;
    }
    // Discover instruments at startup so the system prompt can include station context.
    this.discoveryPromise = this.discoverInstruments().catch(() => {});
    await this.discoveryPromise;
  }

  /**
   * Discover instruments and build instanceName → driverType map.
   */
  async discoverInstruments(): Promise<void> {
    const result = await this.manager.callTool("qcodes_instrument_info", { name: "*" });
    const data = unwrapMCPResult(result);
    if (data && typeof data === "object" && Array.isArray((data as any).instruments)) {
      this.instrumentDriverMap.clear();
      for (const instr of (data as any).instruments) {
        if (instr.name && instr.type) {
          this.instrumentDriverMap.set(instr.name, instr.type);
        }
      }
      const inventoryData = this.paramFilter.enabled ? filterInstrumentList(data, this.paramFilter) : data;
      this.instrumentInventory = extractInstrumentInventory(inventoryData);
    }
  }

  /**
   * Connect if not already connected (lazy connection).
   */
  async ensureConnected(): Promise<void> {
    if (!this.manager.isConnected()) {
      await this.connect();
    }
  }

  /**
   * Disconnect from the instrMCP server.
   */
  async disconnect(): Promise<void> {
    await this.manager.disconnect();
  }

  /**
   * Get adapter status. Works without connection (uses cache).
   */
  status(): AdapterStatus {
    const tools = (this.manager.isConnected()
      ? [...this.manager.getTools()]
      : this.cache.getTools()).filter((tool) => !this.disabledTools.has(tool.name));
    const resources = this.manager.isConnected()
      ? [...this.manager.getResources()]
      : this.cache.getResources();

    const categories: Record<string, number> = {};
    for (const tool of tools) {
      const prefix = tool.name.split("_")[0];
      categories[prefix] = (categories[prefix] || 0) + 1;
    }

    const out: AdapterStatus = {
      connected: this.manager.isConnected(),
      serverUrl: this.config.url || null,
      toolCount: tools.length,
      categories,
      cacheAvailable: this.cache.hasCache(),
      resourceCount: resources.length,
    };
    if (resources.length > 0 && resources.length <= STATUS_RESOURCE_URIS_MAX) {
      out.resourceUris = resources.map((r) => r.uri);
    }
    return out;
  }

  /**
   * Search tools and resources by keyword. Works from cache (no connection needed).
   * Resources sort before tools in the result list — templates are usually what
   * the agent should reach for first.
   */
  search(query: string): ToolSearchResult[] {
    // Prefer live tools if connected, otherwise use cache
    const tools = this.manager.isConnected()
      ? [...this.manager.getTools()]
      : this.cache.getTools();
    const resources = this.manager.isConnected()
      ? [...this.manager.getResources()]
      : this.cache.getResources();

    if (tools.length === 0 && resources.length === 0) {
      return [];
    }

    const terms = query.toLowerCase().split(/[\s_-]+/).filter(Boolean);
    const matchAll = (text: string): boolean =>
      terms.every((term) => text.includes(term));

    const resourceHits: ToolSearchResult[] = resources
      .filter((r) => matchAll(`${r.uri} ${r.name} ${r.description || ""}`.toLowerCase()))
      .map((r) => ({
        name: r.name || r.uri,
        description: r.description || "",
        kind: "resource" as const,
        uri: r.uri,
      }));

    const toolHits: ToolSearchResult[] = tools
      .filter((tool) => {
        if (this.disabledTools.has(tool.name)) return false;
        const text = `${tool.name} ${tool.description || ""}`.toLowerCase();
        return matchAll(text);
      })
      .map((tool) => ({
        name: tool.name,
        description: tool.description || "",
        kind: "tool" as const,
      }));

    return [...resourceHits, ...toolHits];
  }

  /**
   * Get full description and schema for a tool.
   * Works from cache if available, connects if not.
   */
  async describe(toolName: string): Promise<ToolDescription | null> {
    if (this.disabledTools.has(toolName)) return null;
    // Try cache first
    const cachedTools = this.cache.getTools();
    let tool = cachedTools.find((t) => t.name === toolName);

    // If not in cache, try connecting
    if (!tool) {
      await this.ensureConnected();
      const liveTools = this.manager.getTools();
      tool = liveTools.find((t) => t.name === toolName);
    }

    if (!tool) return null;

    return {
      name: tool.name,
      description: tool.description || "",
      inputSchema: tool.inputSchema || {},
    };
  }

  /**
   * Call an MCP tool. Connects lazily if needed.
   * Applies parameter filter to qcodes_instrument_info results.
   */
  async call(toolName: string, args: Record<string, unknown> = {}): Promise<unknown> {
    if (this.disabledTools.has(toolName)) {
      return { content: [{ type: "text", text: JSON.stringify({
        error: `Tool "${toolName}" is disabled by QDevBot policy.`,
      }) }] };
    }
    await this.ensureConnected();
    const result = await this.dispatchToolCall(toolName, args);

    if (this.paramFilter.enabled) {
      // Ensure driver map is populated before filtering
      if (this.discoveryPromise) {
        await this.discoveryPromise;
      }

      if (toolName === "qcodes_instrument_info") {
        if (args.name === "*") {
          return filterInstrumentList(result, this.paramFilter);
        } else {
          const driverType = this.instrumentDriverMap.get(args.name as string);
          if (driverType) {
            return filterInstrumentInfo(result, this.paramFilter, driverType);
          }
        }
      }

      // Block qcodes_get_parameter_info for hidden parameters
      if (toolName === "qcodes_get_parameter_info" || toolName === "qcodes_get_parameter_values") {
        const instrName = args.instrument as string | undefined;
        const paramName = args.parameter as string | undefined;
        if (instrName && paramName) {
          const driverType = this.instrumentDriverMap.get(instrName);
          if (driverType && isParameterHidden(driverType, paramName, this.paramFilter)) {
            return { content: [{ type: "text", text: JSON.stringify({
              error: `Parameter "${paramName}" is hidden by parameter filter for ${driverType}`,
            }) }] };
          }
        }
      }
    }
    return result;
  }

  /**
   * Call an MCP tool without applying parameter filter.
   * Used by TUI to show all parameters (including hidden ones) for configuration.
   */
  async callUnfiltered(toolName: string, args: Record<string, unknown> = {}): Promise<unknown> {
    await this.ensureConnected();
    return this.dispatchToolCall(toolName, args);
  }

  private async dispatchToolCall(toolName: string, args: Record<string, unknown>): Promise<unknown> {
    const gate = INSTRMCP_CONSENTED_TOOLS.has(toolName) ? this.consentedCallGate : null;
    const refused = (refusal: string) => ({
      content: [{ type: "text", text: JSON.stringify({ success: false, error: refusal }) }],
    });
    if (gate) {
      const refusal = await gate(toolName);
      if (refusal !== null) return refused(refusal);
    }
    // A consent-gated call is checked before every send: also before the
    // resend on a session re-established after a server restart, because
    // the page may have detached in between.
    const beforeResend = gate
      ? async () => {
        const refusal = await gate(toolName);
        if (refusal !== null) throw new ConsentedCallRefused(refusal);
      }
      : undefined;
    const safeArgs = sideEffectFreeInstrMcpArgs(toolName, args);
    const source = instrMcpDeviceWriteSource(toolName);
    const send = () => beforeResend
      ? this.manager.callTool(toolName, safeArgs, { beforeResend })
      : this.manager.callTool(toolName, safeArgs);
    try {
      const result = !source || !this.normalWriteLease
        ? await send()
        : await this.normalWriteLease.dispatch(send, source);
      return normalizeDesktopInstrMcpGuidance(result);
    } catch (error) {
      if (error instanceof ConsentedCallRefused) return refused(error.message);
      throw error;
    }
  }

  /**
   * Get tool names (from cache or live).
   */
  getToolNames(): string[] {
    const names = this.manager.isConnected()
      ? this.manager.getToolNames()
      : this.cache.getTools().map((t) => t.name);
    return names.filter((n) => !this.disabledTools.has(n));
  }

  /**
   * Get discovered tool metadata (from cache or live).
   */
  getTools(): MCPToolInfo[] {
    const tools = this.manager.isConnected()
      ? [...this.manager.getTools()]
      : this.cache.getTools();
    return tools.filter((t) => !this.disabledTools.has(t.name));
  }

  /**
   * Get tool count (from cache or live).
   */
  getToolCount(): number {
    return this.getTools().length;
  }

  /**
   * Whether the adapter is connected.
   */
  isConnected(): boolean {
    return this.manager.isConnected();
  }

  /**
   * Get tool annotations map (tool name → annotations).
   * Returns live annotations if connected, otherwise extracts from cache.
   */
  getAnnotations(): Map<string, ToolAnnotations> {
    if (this.manager.isConnected()) {
      return new Map(
        [...this.manager.getAnnotations()].filter(([name]) => !this.disabledTools.has(name)),
      );
    }
    // Build from cache
    const map = new Map<string, ToolAnnotations>();
    for (const tool of this.cache.getTools()) {
      if (tool.annotations && !this.disabledTools.has(tool.name)) {
        map.set(tool.name, tool.annotations);
      }
    }
    return map;
  }

  /**
   * List available MCP resources. Requires connection.
   */
  async listResources(): Promise<MCPResource[]> {
    await this.ensureConnected();
    return this.manager.listResources();
  }

  /**
   * Read a specific MCP resource by URI. Requires connection.
   */
  async readResource(uri: string): Promise<string> {
    await this.ensureConnected();
    return this.manager.readResource(uri);
  }

  /**
   * Get the current parameter filter config.
   */
  getParamFilter(): ParamFilterConfig {
    return this.paramFilter;
  }

  /**
   * Set and persist the parameter filter config.
   */
  setParamFilter(config: ParamFilterConfig): void {
    this.paramFilter = config;
    saveParamFilter(config);
  }

  /**
   * Reload parameter filter from disk.
   */
  reloadParamFilter(): void {
    this.paramFilter = loadParamFilter();
  }

  /**
   * Get the instrument → driver type map.
   */
  getInstrumentDriverMap(): Map<string, string> {
    return this.instrumentDriverMap;
  }

  /**
   * Get compact station inventory discovered at startup.
   */
  getInstrumentInventory(): InstrumentInventoryEntry[] {
    return this.instrumentInventory;
  }

  /**
   * Lookup driver type for an instance name.
   */
  getDriverType(instanceName: string): string | undefined {
    return this.instrumentDriverMap.get(instanceName);
  }

  /**
   * Search tools including disabled ones (for TUI display).
   * Resources are intentionally excluded — the TUI panel is the tools tab.
   */
  searchAll(query: string): ToolSearchResult[] {
    const tools = this.manager.isConnected()
      ? [...this.manager.getTools()]
      : this.cache.getTools();

    if (tools.length === 0) return [];

    const terms = query.toLowerCase().split(/[\s_-]+/).filter(Boolean);
    return tools
      .filter((tool) => {
        const text = `${tool.name} ${tool.description || ""}`.toLowerCase();
        return terms.every((term) => text.includes(term));
      })
      .map((tool) => ({
        name: tool.name,
        description: tool.description || "",
        kind: "tool" as const,
      }));
  }

  /**
   * Check if a tool is disabled.
   */
  isToolDisabled(toolName: string): boolean {
    return this.disabledTools.has(toolName);
  }

  /**
   * Toggle a tool's disabled state. Returns true if tool is now disabled.
   * Persists to config immediately.
   */
  toggleTool(toolName: string): boolean {
    if (this.mandatoryDisabledTools.has(toolName)) {
      throw new Error(`Tool is disabled by Desktop safety policy and cannot be enabled: ${toolName}.`);
    }
    if (this.disabledTools.has(toolName)) {
      this.disabledTools.delete(toolName);
    } else {
      this.disabledTools.add(toolName);
    }
    const instrConfig = loadInstrMCPConfig();
    instrConfig.disabledTools = [...this.disabledTools]
      .filter((name) => !this.mandatoryDisabledTools.has(name));
    saveInstrMCPConfig(instrConfig);
    return this.disabledTools.has(toolName);
  }

  /** Set a known tool to an explicit state without toggle races. */
  setToolEnabled(toolName: string, enabled: boolean): boolean {
    if (!this.searchAll("").some((tool) => tool.name === toolName)) {
      throw new Error(`Unknown InstrMCP tool: ${toolName}.`);
    }
    const currentlyEnabled = !this.disabledTools.has(toolName);
    if (currentlyEnabled === enabled) return enabled;
    this.toggleTool(toolName);
    return enabled;
  }

  /**
   * Get list of disabled tool names.
   */
  getDisabledTools(): string[] {
    return [...this.disabledTools];
  }
}

/**
 * InstrMCP exposes dataset inspection as read-only, but its default
 * code_suggestion=true path adds and executes a Jupyter cell in unsafe mode.
 * Keep inspection side-effect free; notebook changes must use the explicit
 * notebook_add_cell + notebook_execute_active_cell consent path instead.
 */
export function sideEffectFreeInstrMcpArgs(
  toolName: string,
  args: Record<string, unknown>,
): Record<string, unknown> {
  if (toolName !== "database_get_dataset_info") return args;
  return { ...args, code_suggestion: false };
}

const DESKTOP_SWEEP_WAIT_GUIDANCE =
  "Use bounded measureit_get_status calls with detailed=true. If progress and elapsed time remain at zero after two checks, stop the stalled sweep and return controlled parameters to safe values.";

/** Keep upstream guidance aligned with the smaller, consent-safe Desktop tool surface. */
export function normalizeDesktopInstrMcpGuidance(result: unknown): unknown {
  if (!result || typeof result !== "object") return result;
  const obj = result as Record<string, unknown>;
  if (!Array.isArray(obj.content)) return result;

  let changed = false;
  const content = obj.content.map((item) => {
    if (!item || typeof item !== "object") return item;
    const block = item as Record<string, unknown>;
    if (block.type !== "text" || typeof block.text !== "string" || !block.text.includes("measureit_wait_for_sweep")) {
      return item;
    }
    changed = true;
    return {
      ...block,
      text: block.text.replace(
        /Use measureit_wait_for_sweep[^\n"]*/g,
        DESKTOP_SWEEP_WAIT_GUIDANCE,
      ),
    };
  });

  return changed ? { ...obj, content } : result;
}

/**
 * Unwrap MCP text content wrapper to get the inner JSON object.
 */
export function unwrapMCPResult(result: unknown): unknown {
  if (!result || typeof result !== "object") return result;
  const obj = result as Record<string, unknown>;
  if (Array.isArray(obj.content)) {
    for (const item of obj.content as Array<Record<string, unknown>>) {
      if (item.type === "text" && typeof item.text === "string") {
        try { return JSON.parse(item.text as string); } catch { return item.text; }
      }
    }
  }
  return result;
}

function extractInstrumentInventory(data: unknown): InstrumentInventoryEntry[] {
  if (!data || typeof data !== "object") return [];
  const instruments = (data as { instruments?: unknown }).instruments;
  if (!Array.isArray(instruments)) return [];

  return instruments.flatMap((instr) => {
    if (!instr || typeof instr !== "object") return [];
    const obj = instr as Record<string, unknown>;
    if (typeof obj.name !== "string") return [];
    return [{
      name: obj.name,
      type: typeof obj.type === "string" ? obj.type : undefined,
      parameters: extractParameterNames(obj),
    }];
  });
}

function extractParameterNames(instr: Record<string, unknown>): string[] {
  if (Array.isArray(instr.all_parameters)) {
    return instr.all_parameters.filter((p): p is string => typeof p === "string");
  }
  if (Array.isArray(instr.parameters)) {
    return instr.parameters.filter((p): p is string => typeof p === "string");
  }
  if (instr.parameters && typeof instr.parameters === "object") {
    return Object.keys(instr.parameters as Record<string, unknown>);
  }
  return [];
}

function instrMcpDeviceWriteSource(toolName: string): string | null {
  if (toolName === "notebook_execute_active_cell") return "instrmcp-active-cell";
  if (toolName === "notebook_execute_code" || toolName === "notebook_execute_cell") {
    return "instrmcp-execute-code";
  }
  return null;
}
