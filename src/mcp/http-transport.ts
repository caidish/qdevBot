/**
 * HTTP (Streamable HTTP + SSE) transport for MCP servers.
 * Connects to remote MCP servers via HTTP POST with SSE responses.
 */

import type { IMCPTransport, JSONRPCRequest, JSONRPCResponse } from "./types.js";

export interface HttpMCPTransportOptions {
  url: string;
  headers?: Record<string, string>;
}

/**
 * Parse SSE response text into JSON-RPC response.
 * Handles format: "event: message\ndata: {json}\n\n"
 */
export function parseSSEResponse(text: string): JSONRPCResponse {
  const lines = text.split("\n");
  const dataLines: string[] = [];

  for (const line of lines) {
    if (line.startsWith("data: ")) {
      dataLines.push(line.slice(6));
    }
  }

  if (dataLines.length === 0) {
    // Try parsing as plain JSON (non-SSE response)
    return JSON.parse(text) as JSONRPCResponse;
  }

  return JSON.parse(dataLines.join("")) as JSONRPCResponse;
}

/**
 * The server no longer has the session this request was sent with.
 *
 * MCP streamable HTTP: once a server has terminated a session it answers every
 * request carrying that session id with HTTP 404, and the client starts a new
 * session. InstrMCP does this after a restart from the control notebook
 * (`%mcp_restart`, the toolbar Restart, stop then `%mcp_start`): the new server
 * keeps the port but has no sessions. mcp 1.29.0 and 2.2.0 return this 404
 * ("Session not found") from their session lookup, before the request body is
 * parsed or dispatched, so the request was not processed.
 */
export class McpSessionNotFoundError extends Error {
  constructor(readonly url: string, detail: string) {
    super(`MCP server at ${url} no longer has this client's session (HTTP 404: ${detail}).`);
    this.name = "McpSessionNotFoundError";
  }
}

/**
 * HTTP-based MCP transport using Streamable HTTP with SSE responses.
 */
export class HttpMCPTransport implements IMCPTransport {
  private sessionId: string | null = null;
  private nextId = 1;
  private started = false;

  constructor(private options: HttpMCPTransportOptions) {}

  async start(): Promise<void> {
    // HTTP is stateless; mark as started.
    // Actual connection happens on first request (initialize).
    this.started = true;
  }

  async request(method: string, params?: Record<string, unknown>): Promise<unknown> {
    if (!this.started) {
      throw new Error("Transport not started");
    }

    const id = this.nextId++;
    const body: JSONRPCRequest = { jsonrpc: "2.0", id, method };
    if (params !== undefined) {
      body.params = params;
    }

    // A new session starts with an initialize request that carries no session
    // id; its response names the new session and replaces the old one.
    const initializing = method === "initialize";
    const sentSessionId = initializing ? null : this.sessionId;
    const response = await this.post(body, sentSessionId);

    // Capture session ID from response headers
    const newSessionId = response.headers.get("mcp-session-id");
    if (initializing || newSessionId) {
      this.sessionId = newSessionId;
    }

    if (!response.ok) {
      const errorText = await response.text();
      if (response.status === 404 && sentSessionId !== null) {
        throw new McpSessionNotFoundError(this.options.url, errorText);
      }
      throw new Error(
        `HTTP ${response.status}: ${errorText}`
      );
    }

    const responseText = await response.text();
    const contentType = response.headers.get("content-type") || "";

    let parsed: JSONRPCResponse;
    if (contentType.includes("text/event-stream")) {
      parsed = parseSSEResponse(responseText);
    } else {
      // Try SSE first (some servers return SSE without correct content-type),
      // then plain JSON
      try {
        parsed = parseSSEResponse(responseText);
      } catch {
        parsed = JSON.parse(responseText) as JSONRPCResponse;
      }
    }

    if (parsed.error) {
      throw new Error(
        `MCP error ${parsed.error.code}: ${parsed.error.message}`
      );
    }

    return parsed.result;
  }

  async notify(method: string, params?: Record<string, unknown>): Promise<void> {
    if (!this.started) {
      throw new Error("Transport not started");
    }
    const notification = { jsonrpc: "2.0", method, ...(params !== undefined ? { params } : {}) };
    const response = await this.post(notification, this.sessionId);
    const responseText = await response.text();
    if (!response.ok) {
      throw new Error(`HTTP ${response.status}: ${responseText}`);
    }
  }

  private async post(body: object, sessionId: string | null): Promise<Response> {
    const headers: Record<string, string> = {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      ...this.options.headers,
    };
    if (sessionId) {
      headers["Mcp-Session-Id"] = sessionId;
    }
    try {
      return await fetch(this.options.url, {
        method: "POST",
        headers,
        body: JSON.stringify(body),
      });
    } catch (error) {
      // fetch reports only "fetch failed"; the cause says what happened.
      const cause = (error as { cause?: { message?: unknown } }).cause;
      const detail = typeof cause?.message === "string"
        ? cause.message
        : error instanceof Error ? error.message : String(error);
      throw new Error(`MCP server at ${this.options.url} could not be reached: ${detail}`, { cause: error });
    }
  }

  async stop(): Promise<void> {
    // Send DELETE to close session if we have a session ID
    if (this.sessionId && this.started) {
      try {
        await fetch(this.options.url, {
          method: "DELETE",
          headers: {
            "Mcp-Session-Id": this.sessionId,
            ...this.options.headers,
          },
        });
      } catch {
        // Ignore errors during cleanup
      }
    }
    this.sessionId = null;
    this.started = false;
  }

  get isRunning(): boolean {
    return this.started;
  }

  /** Exposed for testing */
  getSessionId(): string | null {
    return this.sessionId;
  }
}
