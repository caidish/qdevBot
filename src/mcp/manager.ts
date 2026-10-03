/**
 * InstrMCPManager: MCP lifecycle management for instrMCP server.
 * Handles connect/disconnect, tool discovery, and tool call proxying.
 * Supports both STDIO and HTTP transports via auto-detection.
 */

import type { IMCPTransport, MCPToolInfo, MCPResource, ToolAnnotations } from "./types.js";
import { MCPTransport } from "./transport.js";
import { HttpMCPTransport, McpSessionNotFoundError } from "./http-transport.js";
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
 * The one MCP protocol version this client implements.
 *
 * Moving to 2025-06-18 or later is more than changing this string: from that
 * version on, a Streamable HTTP client must send the `MCP-Protocol-Version`
 * header with the agreed version on every request after initialize, which
 * `HttpMCPTransport.post` does not do yet.
 */
export const MCP_PROTOCOL_VERSION = "2024-11-05";

/**
 * Manages the instrMCP MCP server connection lifecycle.
 */
export class InstrMCPManager {
  private transport: IMCPTransport;
  private tools: MCPToolInfo[] = [];
  private resources: MCPResource[] = [];
  private annotations = new Map<string, ToolAnnotations>();
  private connected = false;
  /** Increments on every completed handshake; tells a failed call whether a re-initialize already happened. */
  private sessionGeneration = 0;
  private sessionRecovery: Promise<void> | null = null;

  constructor(config: MCPServerConfig) {
    this.transport = createTransportFromConfig(config);
  }

  /**
   * Start the instrMCP process and initialize the MCP protocol.
   */
  async connect(): Promise<void> {
    await this.transport.start();
    try {
      await this.initializeSession();
    } catch (error) {
      // A failed handshake must not leave its STDIO child (or HTTP session)
      // behind: the next tool call starts a new one.
      await this.transport.stop().catch(() => {});
      throw error;
    }
    this.connected = true;
  }

  /**
   * MCP handshake, then everything this client derives from the session.
   *
   * After a re-initialize the server is a new InstrMCP instance (the
   * researcher may have changed its mode or options before restarting it),
   * so the tool list, annotations and resources are read again rather than
   * carried over. Nothing else is cached per session: consent decisions live
   * in the InstrMCP server (a restarted server starts with none), and
   * device-write authority belongs to the control kernel and its attested
   * frontend, not to the MCP session.
   */
  private async initializeSession(): Promise<void> {
    const initialized = (await this.transport.request("initialize", {
      protocolVersion: MCP_PROTOCOL_VERSION,
      capabilities: {},
      clientInfo: { name: "qdevbot", version: "0.1.0" },
    })) as { protocolVersion?: unknown } | null;
    // A server that cannot speak our version answers with another one; the
    // session is not completed on terms this client never implemented.
    const agreed = initialized?.protocolVersion;
    if (agreed !== MCP_PROTOCOL_VERSION) {
      // The transport now holds the refused session, and the server accepts
      // requests on it. Close it, so no later call can run on it.
      this.connected = false;
      await this.transport.stop().catch(() => {});
      throw new Error(
        `The MCP server agreed protocol version ${JSON.stringify(agreed)}, but qdevBot supports only ${MCP_PROTOCOL_VERSION}; the session was not completed.`,
      );
    }
    await this.transport.notify("notifications/initialized");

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
    this.sessionGeneration += 1;
  }

  /**
   * Send one request; if the server no longer has our session, re-establish
   * it once and send the request once more.
   *
   * The retry cannot run a tool twice: a session-not-found answer (HTTP 404 on
   * a request that carried the session id) is given before the server
   * dispatches the request, so the first attempt never ran. Every other
   * failure, including a connection that broke while the request was in
   * flight, may have run and is not retried. Bounded: one re-initialize per
   * failed call, shared with any other call that failed on the same restart;
   * if the server rejects the new session too, the call fails.
   *
   * `beforeResend` runs after the session is re-established and before the
   * request is sent again; if it throws, the request is not sent again.
   */
  private async request(
    method: string,
    params?: Record<string, unknown>,
    beforeResend?: () => Promise<void>,
  ): Promise<unknown> {
    const generation = this.sessionGeneration;
    try {
      return await this.transport.request(method, params);
    } catch (error) {
      if (!(error instanceof McpSessionNotFoundError)) throw error;
      if (generation === this.sessionGeneration) {
        this.sessionRecovery ??= this.initializeSession().finally(() => {
          this.sessionRecovery = null;
        });
        await this.sessionRecovery;
      }
    }
    await beforeResend?.();
    try {
      return await this.transport.request(method, params);
    } catch (error) {
      if (!(error instanceof McpSessionNotFoundError)) throw error;
      throw new Error(
        `${error.message} qdevBot re-established the session once and the server rejected it again, so the call was not retried again.`,
        { cause: error },
      );
    }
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
    args: Record<string, unknown> = {},
    options: { beforeResend?: () => Promise<void> } = {},
  ): Promise<unknown> {
    if (!this.connected) {
      throw new Error("InstrMCPManager not connected");
    }
    return this.request("tools/call", { name, arguments: args }, options.beforeResend);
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
    const result = (await this.request("resources/list")) as {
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
    const result = (await this.request("resources/read", { uri })) as {
      contents?: Array<{ text?: string }>;
    };
    return result.contents?.[0]?.text || "";
  }
}
