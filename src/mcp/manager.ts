/**
 * InstrMCPManager: MCP lifecycle management for instrMCP server.
 * Handles connect/disconnect, tool discovery, and tool call proxying.
 */

import { MCPTransport, type MCPTransportOptions } from "./transport.js";

interface MCPToolInfo {
  name: string;
  description?: string;
  inputSchema?: Record<string, unknown>;
}

/**
 * Manages the instrMCP MCP server connection lifecycle.
 */
export class InstrMCPManager {
  private transport: MCPTransport;
  private tools: MCPToolInfo[] = [];
  private connected = false;

  constructor(private options: MCPTransportOptions) {
    this.transport = new MCPTransport(options);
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

    // Discover available tools
    const result = (await this.transport.request("tools/list")) as {
      tools: MCPToolInfo[];
    };
    this.tools = result.tools || [];
    this.connected = true;
  }

  /**
   * Disconnect from the instrMCP server.
   */
  async disconnect(): Promise<void> {
    this.connected = false;
    this.tools = [];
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
   * Whether the manager is connected to instrMCP.
   */
  isConnected(): boolean {
    return this.connected && this.transport.isRunning;
  }
}
