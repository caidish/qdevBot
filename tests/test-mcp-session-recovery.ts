/**
 * Re-establishing the MCP session after the server is restarted.
 *
 * A researcher can restart InstrMCP's MCP server from the control notebook
 * (`%mcp_restart`, the toolbar Restart button, or stop then `%mcp_start`).
 * The replacement server keeps the port but has no record of qdevBot's
 * session, so it answers every request that carries the old session id with
 * HTTP 404 and the JSON-RPC error "Session not found", before the request is
 * dispatched (StreamableHTTPSessionManager in mcp 1.29.0 and 2.2.0). The fake server below
 * reproduces exactly that, and counts how often a side-effecting tool ran.
 */

import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { InstrMCPManager } from "../src/mcp/manager.js";
import { InstrMCPAdapter } from "../src/mcp/instrmcp-adapter.js";
import { DesktopDeviceWriteBroker } from "../src/desktop/device-write-broker.js";

interface LoggedRequest {
  rpc: string;
  sessionSent: string | null;
  status: number;
}

class FakeStreamableHttpServer {
  readonly log: LoggedRequest[] = [];
  /** Times the side-effecting tool actually ran. */
  incrementRuns = 0;
  tools = ["increment", "notebook_execute_code", "read_only"];
  /** Simulates a server that forgets every session it hands out. */
  forgetsSessions = false;
  /** Simulates a second restart right after the client's next handshake. */
  restartAfterNextHandshake = false;
  /** Next tools/call answers with this HTTP status instead of running. */
  failNextCallWithStatus: number | null = null;
  /** The protocol version the server agrees in its initialize result. */
  agreedProtocolVersion = "2024-11-05";
  private sessions = new Set<string>();
  private nextSession = 1;
  private server: Server | null = null;
  url = "";

  async start(): Promise<void> {
    this.server = createServer((request, response) => void this.handle(request, response));
    await new Promise<void>((resolve) => this.server!.listen(0, "127.0.0.1", resolve));
    const address = this.server.address();
    if (!address || typeof address === "string") throw new Error("fake MCP server did not bind");
    this.url = `http://127.0.0.1:${address.port}/mcp`;
  }

  /** The researcher restarted the server: same port, no sessions. */
  restart(): void {
    this.sessions.clear();
  }

  async stop(): Promise<void> {
    const server = this.server;
    this.server = null;
    if (!server) return;
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }

  count(rpc: string, from = 0): number {
    return this.log.slice(from).filter((entry) => entry.rpc === rpc).length;
  }

  private async handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(chunk as Buffer);
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}") as {
      id?: number;
      method: string;
      params?: { name?: string };
    };
    const sessionSent = (request.headers["mcp-session-id"] as string | undefined) ?? null;
    const rpc = request.method === "DELETE" ? "DELETE" : body.method === "tools/call" ? `tools/call:${body.params?.name}` : body.method;
    const reply = (status: number, payload?: unknown, headers: Record<string, string> = {}): void => {
      this.log.push({ rpc, sessionSent, status });
      response.writeHead(status, { "Content-Type": "application/json", ...headers });
      response.end(payload === undefined ? "" : JSON.stringify(payload));
    };

    if (request.method === "DELETE") {
      reply(200);
      return;
    }
    if (body.method === "initialize") {
      // A new session must start without an old session id attached.
      if (sessionSent !== null) {
        reply(400, { jsonrpc: "2.0", id: "server-error", error: { code: -32600, message: "initialize carried a session id" } });
        return;
      }
      const session = `session-${this.nextSession++}`;
      if (!this.forgetsSessions) this.sessions.add(session);
      reply(200, { jsonrpc: "2.0", id: body.id, result: { protocolVersion: this.agreedProtocolVersion, capabilities: {} } }, { "mcp-session-id": session });
      return;
    }
    if (sessionSent === null || !this.sessions.has(sessionSent)) {
      // mcp 1.29.0 and 2.2.0 answer this before the message is parsed or dispatched.
      reply(404, { jsonrpc: "2.0", id: "server-error", error: { code: -32600, message: "Session not found" } });
      return;
    }
    if (body.id === undefined) {
      reply(202);
      return;
    }
    switch (body.method) {
      case "tools/list":
        reply(200, { jsonrpc: "2.0", id: body.id, result: { tools: this.tools.map((name) => ({ name })) } });
        return;
      case "resources/list":
        reply(200, { jsonrpc: "2.0", id: body.id, result: { resources: [] } });
        if (this.restartAfterNextHandshake) {
          this.restartAfterNextHandshake = false;
          this.restart();
        }
        return;
      case "tools/call": {
        if (this.failNextCallWithStatus !== null) {
          const status = this.failNextCallWithStatus;
          this.failNextCallWithStatus = null;
          reply(status, { error: "server failure" });
          return;
        }
        if (body.params?.name === "jsonrpc_error") {
          reply(200, { jsonrpc: "2.0", id: body.id, error: { code: -32000, message: "tool failed" } });
          return;
        }
        if (body.params?.name === "increment" || body.params?.name === "notebook_execute_code") this.incrementRuns += 1;
        reply(200, {
          jsonrpc: "2.0",
          id: body.id,
          result: { content: [{ type: "text", text: JSON.stringify({ success: true, runs: this.incrementRuns }) }] },
        });
        return;
      }
      default:
        reply(200, { jsonrpc: "2.0", id: body.id, result: {} });
    }
  }
}

describe("MCP session re-establishment after a server restart", () => {
  let server: FakeStreamableHttpServer;
  let manager: InstrMCPManager;

  beforeEach(async () => {
    server = new FakeStreamableHttpServer();
    await server.start();
    manager = new InstrMCPManager({ url: server.url });
    await manager.connect();
  });

  afterEach(async () => {
    await manager.disconnect().catch(() => undefined);
    await server.stop();
  });

  it("sends the initialized notification as part of the handshake", () => {
    expect(server.log.map((entry) => entry.rpc)).toEqual([
      "initialize",
      "notifications/initialized",
      "tools/list",
      "resources/list",
    ]);
    expect(server.log.slice(1).every((entry) => entry.sessionSent === "session-1")).toBe(true);
  });

  it("re-initializes once and retries the failed call once; the tool runs exactly once", async () => {
    await manager.callTool("increment");
    expect(server.incrementRuns).toBe(1);

    server.restart();
    const mark = server.log.length;
    await expect(manager.callTool("increment")).resolves.toMatchObject({
      content: [{ type: "text", text: JSON.stringify({ success: true, runs: 2 }) }],
    });

    expect(server.incrementRuns).toBe(2);
    expect(server.log.slice(mark).map(({ rpc, sessionSent, status }) => [rpc, sessionSent, status])).toEqual([
      ["tools/call:increment", "session-1", 404],
      ["initialize", null, 200],
      ["notifications/initialized", "session-2", 202],
      ["tools/list", "session-2", 200],
      ["resources/list", "session-2", 200],
      ["tools/call:increment", "session-2", 200],
    ]);
  });

  it("recomputes the tool list from the replacement server instead of carrying the old one over", async () => {
    expect(manager.getToolNames()).toContain("notebook_execute_code");
    server.tools = ["increment", "read_only"];
    server.restart();

    await manager.callTool("read_only");

    expect(manager.getToolNames()).toEqual(["increment", "read_only"]);
  });

  it("gives up with a clear error when the server rejects the re-established session too", async () => {
    server.restart();
    server.restartAfterNextHandshake = true;
    const mark = server.log.length;

    await expect(manager.callTool("increment")).rejects.toThrow(
      /no longer has this client's session.*re-established the session once.*not retried again/,
    );

    expect(server.count("initialize", mark)).toBe(1);
    expect(server.count("tools/call:increment", mark)).toBe(2);
    expect(server.incrementRuns).toBe(0);
  });

  it("fails the call without a retry when re-initializing fails", async () => {
    server.forgetsSessions = true;
    server.restart();
    const mark = server.log.length;

    await expect(manager.callTool("increment")).rejects.toThrow();

    expect(server.count("initialize", mark)).toBe(1);
    expect(server.count("tools/call:increment", mark)).toBe(1);
    expect(server.incrementRuns).toBe(0);
  });

  it("does not retry other HTTP failures", async () => {
    server.failNextCallWithStatus = 500;
    const mark = server.log.length;

    await expect(manager.callTool("increment")).rejects.toThrow(/HTTP 500/);

    expect(server.count("tools/call:increment", mark)).toBe(1);
    expect(server.count("initialize", mark)).toBe(0);
  });

  it("does not retry a JSON-RPC error from the tool", async () => {
    const mark = server.log.length;

    await expect(manager.callTool("jsonrpc_error")).rejects.toThrow(/MCP error -32000: tool failed/);

    expect(server.count("tools/call:jsonrpc_error", mark)).toBe(1);
    expect(server.count("initialize", mark)).toBe(0);
  });

  it("does not retry when the server is gone, and names the endpoint", async () => {
    const url = server.url;
    await server.stop();

    await expect(manager.callTool("increment")).rejects.toThrow(
      new RegExp(`MCP server at ${url.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")} could not be reached`),
    );
  });

  it("refuses a session on a protocol version the server agreed but qdevBot does not speak", async () => {
    server.agreedProtocolVersion = "2025-06-18";
    const mark = server.log.length;
    const other = new InstrMCPManager({ url: server.url });

    await expect(other.connect()).rejects.toThrow(
      'The MCP server agreed protocol version "2025-06-18", but qdevBot supports only 2024-11-05; the session was not completed.',
    );

    expect(other.isConnected()).toBe(false);
    // The refused session is closed on the server, not left open.
    expect(server.log.slice(mark).map((entry) => [entry.rpc, entry.sessionSent])).toEqual([
      ["initialize", null],
      ["DELETE", "session-2"],
    ]);
    await other.disconnect();
  });

  it("does not run the call when the re-initialized session agrees another protocol version", async () => {
    server.restart();
    server.agreedProtocolVersion = "2025-06-18";
    const mark = server.log.length;

    await expect(manager.callTool("increment")).rejects.toThrow(/agreed protocol version "2025-06-18"/);

    // The refused session is closed, and the manager no longer counts as
    // connected: a later call is refused instead of running on that session.
    const second = await manager.callTool("increment").then(() => "ran on the refused session", (error) => String(error));
    expect(second).toBe("Error: InstrMCPManager not connected");
    expect(server.incrementRuns).toBe(0);
    expect(manager.isConnected()).toBe(false);
    expect(server.log.slice(mark).map((entry) => [entry.rpc, entry.sessionSent])).toEqual([
      ["tools/call:increment", "session-1"],
      ["initialize", null],
      ["DELETE", "session-2"],
    ]);
    expect(server.incrementRuns).toBe(0);
  });
  it("shares one re-initialize between calls that hit the same restart", async () => {
    server.restart();
    const mark = server.log.length;

    await Promise.all([manager.callTool("increment"), manager.callTool("increment")]);

    expect(server.incrementRuns).toBe(2);
    expect(server.count("initialize", mark)).toBe(1);
  });
});

describe("Agent tool calls through InstrMCPAdapter after a server restart", () => {
  let server: FakeStreamableHttpServer;
  let root: string;
  const savedHome = process.env.QDEVBOT_HOME;

  beforeEach(async () => {
    root = mkdtempSync(join(tmpdir(), "qdevbot-mcp-session-recovery-"));
    process.env.QDEVBOT_HOME = join(root, "home");
    server = new FakeStreamableHttpServer();
    await server.start();
  });

  afterEach(async () => {
    await server.stop();
    if (savedHome === undefined) delete process.env.QDEVBOT_HOME;
    else process.env.QDEVBOT_HOME = savedHome;
    rmSync(root, { recursive: true, force: true });
  });

  it("re-runs a device write once inside the same authorization lease and records one accepted write", async () => {
    const broker = new DesktopDeviceWriteBroker({ ledgerPath: join(root, "device-writes.jsonl") });
    await broker.bindRuntime({ kernelId: "kernel-1", mcpEndpoint: server.url });
    await broker.setNormalWritesAuthorized(true, { expectedEpoch: broker.getStatus().epoch, expectedKernelId: "kernel-1" });
    const adapter = new InstrMCPAdapter(
      { url: server.url },
      // A Desktop client: its own gate (here: page attached) and its write lease.
      { ignoreConfiguredDisabledTools: true, normalWriteLease: broker.acquireNormalWriteLease("instrmcp"), consentedCallGate: async () => null },
    );
    await adapter.connect({ discoverInstruments: false });
    const acceptedWrites = () => readFileSync(broker.ledgerPath, "utf8").split("\n").filter(Boolean)
      .map((line) => JSON.parse(line) as { kind: string; source: string })
      .filter((record) => record.kind === "normal-write-accepted" && record.source === "instrmcp-execute-code").length;

    server.restart();
    await adapter.callUnfiltered("notebook_execute_code", { code: "counter += 1" });

    expect(server.incrementRuns).toBe(1);
    expect(acceptedWrites()).toBe(1);
    await adapter.disconnect();
  });

  it("runs the consent gate again before resending a consent-gated call, and sends nothing when it refuses", async () => {
    const answers: Array<string | null> = [];
    const gateCalls: string[] = [];
    const adapter = new InstrMCPAdapter(
      { url: server.url },
      {
        ignoreConfiguredDisabledTools: true,
        consentedCallGate: async (toolName) => {
          gateCalls.push(toolName);
          return answers.shift() ?? null;
        },
      },
    );
    await adapter.connect({ discoverInstruments: false });

    // Allowed on the first check, refused on the check before the resend.
    answers.push(null, "consent page is not attached");
    server.restart();
    const mark = server.log.length;
    await expect(adapter.callUnfiltered("notebook_execute_code", { code: "counter += 1" })).resolves.toEqual({
      content: [{ type: "text", text: JSON.stringify({ success: false, error: "consent page is not attached" }) }],
    });
    expect(gateCalls).toEqual(["notebook_execute_code", "notebook_execute_code"]);
    expect(server.log.slice(mark).map((entry) => [entry.rpc, entry.status])).toEqual([
      ["tools/call:notebook_execute_code", 404],
      ["initialize", 200],
      ["notifications/initialized", 202],
      ["tools/list", 200],
      ["resources/list", 200],
    ]);
    expect(server.incrementRuns).toBe(0);

    // A call that is not consent-gated is resent without asking the gate.
    server.restart();
    await adapter.callUnfiltered("read_only");
    expect(gateCalls).toHaveLength(2);
    await adapter.disconnect();
  });

  it("grants nothing new: a suspended device-write authority still refuses before any request reaches the restarted server", async () => {
    const broker = new DesktopDeviceWriteBroker({ ledgerPath: join(root, "device-writes.jsonl") });
    await broker.bindRuntime({ kernelId: "kernel-1", mcpEndpoint: server.url });
    await broker.setNormalWritesAuthorized(true, { expectedEpoch: broker.getStatus().epoch, expectedKernelId: "kernel-1" });
    const adapter = new InstrMCPAdapter(
      { url: server.url },
      // A Desktop client: its own gate (here: page attached) and its write lease.
      { ignoreConfiguredDisabledTools: true, normalWriteLease: broker.acquireNormalWriteLease("instrmcp"), consentedCallGate: async () => null },
    );
    await adapter.connect({ discoverInstruments: false });
    await broker.setNormalWritesAuthorized(false);

    server.restart();
    const mark = server.log.length;
    await expect(adapter.callUnfiltered("notebook_execute_code", { code: "counter += 1" })).rejects.toThrow(/authori/i);

    expect(server.log.slice(mark)).toEqual([]);
    expect(server.incrementRuns).toBe(0);
    await adapter.disconnect();
  });
});
