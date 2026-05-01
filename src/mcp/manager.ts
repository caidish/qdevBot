/**
 * InstrMCPManager: MCP lifecycle management for instrMCP server.
 * Handles connect/disconnect, tool discovery, and tool call proxying.
 * Supports both STDIO and HTTP transports via auto-detection.
 */

import type { IMCPTransport, MCPToolInfo, MCPResource, ToolAnnotations } from "./types.js";
import { MCPTransport } from "./transport.js";
import { HttpMCPTransport } from "./http-transport.js";
import type { MCPServerConfig } from "../config.js";

/**
 * Create the appropriate transport from config.
 * - url present → HttpMCPTransport
 * - command present → MCPTransport (STDIO)
 */
export function createTransportFromConfig(config: MCPServerConfig): IMCPTransport {
  if (config.url) {
    return new HttpMCPTransport({
      url: config.url,
      headers: config.headers,
    });
  }
  if (config.command) {
    return new MCPTransport({
      command: config.command,
      args: config.args || [],
      env: config.env,
    });
  }
  throw new Error("MCPServerConfig must have either 'url' (HTTP) or 'command' (STDIO)");
}

/**
 * Manages the instrMCP MCP server connection lifecycle.
 */
export class InstrMCPManager {
  private transport: IMCPTransport;
  private tools: MCPToolInfo[] = [];
  private resources: MCPResource[] = [];
  private annotations = new Map<string, ToolAnnotations>();
  private connected = false;

  constructor(config: MCPServerConfig) {
    this.transport = createTransportFromConfig(config);
  }

  /**
   * Start the instrMCP process and initialize the MCP protocol.
   */
  async connect(): Promise<void> {
    await this.transport.start();

    // MCP initialize handshake
    await this.transport.request("initialize", {
      protocolVersion: "2024-11-05",
      capabilities: {},
      clientInfo: { name: "qdevbot", version: "0.1.0" },
    });

    // Discover available tools (annotations included in response)
    const result = (await this.transport.request("tools/list")) as {
      tools: MCPToolInfo[];
    };
    this.tools = result.tools || [];

    // Store annotations indexed by tool name
    this.annotations.clear();
    for (const tool of this.tools) {
      if (tool.annotations) {
        this.annotations.set(tool.name, tool.annotations);
      }
    }

    // Discover resources alongside tools so the proxy's discovery surface
    // (status, search) can advertise templates as a first-class concept.
    // Servers that don't implement resources/list — treat as empty.
    try {
      const resResult = (await this.transport.request("resources/list")) as {
        resources?: MCPResource[];
      };
      this.resources = resResult.resources || [];
    } catch {
      this.resources = [];
    }

    this.connected = true;
  }

  /**
   * Disconnect from the instrMCP server.
   */
  async disconnect(): Promise<void> {
    this.connected = false;
    this.tools = [];
    this.resources = [];
    await this.transport.stop();
  }

  /**
   * Call an MCP tool by name.
   */
  async callTool(
    name: string,
    args: Record<string, unknown> = {}
  ): Promise<unknown> {
    if (!this.connected) {
      throw new Error("InstrMCPManager not connected");
    }
    return this.transport.request("tools/call", { name, arguments: args });
  }

  /**
   * Get the names of all discovered MCP tools.
   */
  getToolNames(): string[] {
    return this.tools.map((t) => t.name);
  }

  /**
   * Get full tool info for all discovered MCP tools.
   */
  getTools(): readonly MCPToolInfo[] {
    return this.tools;
  }

  /**
   * Get cached resources discovered at connect time.
   */
  getResources(): readonly MCPResource[] {
    return this.resources;
  }

  /**
   * Whether the manager is connected to instrMCP.
   */
  isConnected(): boolean {
    return this.connected && this.transport.isRunning;
  }

  /**
   * Get annotations map (tool name → annotations).
   */
  getAnnotations(): Map<string, ToolAnnotations> {
    return new Map(this.annotations);
  }

  /**
   * List available MCP resources.
   */
  async listResources(): Promise<MCPResource[]> {
    if (!this.connected) {
      throw new Error("InstrMCPManager not connected");
    }
    const result = (await this.transport.request("resources/list")) as {
      resources?: MCPResource[];
    };
    return result.resources || [];
  }

  /**
   * Read a specific MCP resource by URI.
   */
  async readResource(uri: string): Promise<string> {
    if (!this.connected) {
      throw new Error("InstrMCPManager not connected");
    }
    const result = (await this.transport.request("resources/read", { uri })) as {
      contents?: Array<{ text?: string }>;
    };
    return result.contents?.[0]?.text || "";
  }
}
