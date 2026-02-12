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

    const headers: Record<string, string> = {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      ...this.options.headers,
    };

    // Include session ID if we have one (required after initialize)
    if (this.sessionId) {
      headers["Mcp-Session-Id"] = this.sessionId;
    }

    const response = await fetch(this.options.url, {
      method: "POST",
      headers,
      body: JSON.stringify(body),
    });

    // Capture session ID from response headers
    const newSessionId = response.headers.get("mcp-session-id");
    if (newSessionId) {
      this.sessionId = newSessionId;
    }

    if (!response.ok) {
      const errorText = await response.text();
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
