/**
 * Consent-page gate outside the Desktop: CLI, STDIO and subagent clients
 * refuse a consent-gated InstrMCP call when nobody can see the consent
 * dialog (PM ruling 2026-10-03), and leave a server that never asks for
 * consent (safe or dangerous mode, e.g. the qdevbench Docker sidecar) alone.
 *
 * The stand-in servers answer `notebook_server_status` and
 * `notebook_read_variable("qdevbot_instrmcp_frontend")` the way InstrMCP
 * 2.5.0 does, and count every consent-gated call that reaches them.
 */

import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { InstrMCPAdapter, INSTRMCP_CONSENTED_TOOLS } from "../src/mcp/instrmcp-adapter.js";
import {
  CONSENT_GATE_READ_TIMEOUT_MS,
  CONSENT_PAGE_NOT_ATTACHED_REFUSAL,
  CONSENT_PAGE_UNKNOWN_REFUSAL,
  INSTRMCP_PAGE_LIVENESS_VARIABLE,
} from "../src/mcp/consent-page-gate.js";
import { createInstrMCPProxyTool } from "../src/tools/instrmcp.js";
import { createSubagentTools } from "../src/subagent/tool-factory.js";
import { KNOWN_DEFAULT_ROLES } from "../src/subagent/role-registry.js";
import { MemoryManager } from "../src/memory/index.js";
import { resolveToolsConfig } from "../src/config.js";
import { DEFAULT_HOOKS } from "../src/hooks/index.js";

type Mode = "unsafe" | "dangerous" | "safe" | "no-status-tool" | "status-error";
type Page = "attached" | "detached" | "absent";

/** What InstrMCP answers for one tool call, given its mode and toolbar page. */
function instrMcpAnswer(mode: Mode, page: Page, name: string, args: Record<string, unknown>):
  | { result: unknown; executed: boolean }
  | { error: { code: number; message: string } } {
  if (name === "notebook_server_status") {
    if (mode === "no-status-tool") return { error: { code: -32602, message: "Unknown tool: notebook_server_status" } };
    if (mode === "status-error") return { result: { error: "server status unavailable" }, executed: false };
    return { result: { status: "running", mode, enabled_options: ["measureit"] }, executed: false };
  }
  if (name === "notebook_read_variable" && args.name === INSTRMCP_PAGE_LIVENESS_VARIABLE) {
    if (page === "absent") {
      return { result: { error: `Variable '${INSTRMCP_PAGE_LIVENESS_VARIABLE}' not found in namespace` }, executed: false };
    }
    const connected = page === "attached";
    return {
      result: {
        type: "dict",
        repr_truncated: false,
        repr: `{'schemaVersion': 1, 'connected': ${connected ? "True" : "False"}, 'target': 'mcp:toolbar_control', 'connectedAt': '2026-10-03T00:00:00Z', 'connectionCount': ${connected ? 1 : 0}, 'nonce': None, 'package': {'name': 'instrmcp', 'version': '2.5.0'}}`,
      },
      executed: false,
    };
  }
  if (INSTRMCP_CONSENTED_TOOLS.has(name)) {
    // In safe mode InstrMCP does not register its consent-gated tools.
    if (mode === "safe") return { error: { code: -32602, message: `Unknown tool: ${name}` } };
    return { result: { success: true, status: "completed" }, executed: true };
  }
  return { result: { success: true }, executed: false };
}

class FakeInstrMcpHttpServer {
  mode: Mode = "unsafe";
  page: Page = "attached";
  /** Consent-gated calls that reached the server and ran. */
  executions: string[] = [];
  log: Array<{ rpc: string; status: number }> = [];
  /** The server restarts right after answering the next page-liveness read. */
  restartAfterNextPageRead = false;
  /** The page detaches when the client re-establishes its session. */
  detachOnReinitialize = false;
  /** A read the server never answers. */
  hang: "notebook_server_status" | "notebook_read_variable" | null = null;
  url = "";
  private sessions = new Set<string>();
  private nextSession = 1;
  private server: Server | null = null;

  async start(): Promise<void> {
    this.server = createServer((request, response) => void this.handle(request, response));
    await new Promise<void>((resolve) => this.server!.listen(0, "127.0.0.1", resolve));
    const address = this.server.address();
    if (!address || typeof address === "string") throw new Error("fake InstrMCP server did not bind");
    this.url = `http://127.0.0.1:${address.port}/mcp`;
  }

  async stop(): Promise<void> {
    const server = this.server;
    this.server = null;
    if (!server) return;
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }

  calls(from = 0): string[] {
    return this.log.slice(from).filter((entry) => entry.rpc.startsWith("tools/call:")).map((entry) => entry.rpc.slice("tools/call:".length));
  }

  private async handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(chunk as Buffer);
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}") as {
      id?: number;
      method?: string;
      params?: { name?: string; arguments?: Record<string, unknown> };
    };
    const rpc = request.method === "DELETE" ? "DELETE" : body.method === "tools/call" ? `tools/call:${body.params?.name}` : String(body.method);
    const reply = (status: number, payload?: unknown, headers: Record<string, string> = {}): void => {
      this.log.push({ rpc, status });
      response.writeHead(status, { "Content-Type": "application/json", ...headers });
      response.end(payload === undefined ? "" : JSON.stringify(payload));
    };
    if (request.method === "DELETE") return reply(200);
    if (body.method === "initialize") {
      if (this.nextSession > 1 && this.detachOnReinitialize) this.page = "detached";
      const session = `session-${this.nextSession++}`;
      this.sessions.add(session);
      return reply(200, { jsonrpc: "2.0", id: body.id, result: { protocolVersion: "2024-11-05", capabilities: {} } }, { "mcp-session-id": session });
    }
    if (!this.sessions.has(String(request.headers["mcp-session-id"]))) {
      return reply(404, { jsonrpc: "2.0", id: "server-error", error: { code: -32600, message: "Session not found" } });
    }
    if (body.id === undefined) return reply(202);
    if (body.method === "tools/list") {
      return reply(200, { jsonrpc: "2.0", id: body.id, result: { tools: [
        { name: "notebook_server_status" },
        { name: "notebook_read_variable" },
        { name: "qcodes_get_parameter_values" },
        ...[...INSTRMCP_CONSENTED_TOOLS].map((name) => ({ name })),
      ] } });
    }
    if (body.method === "resources/list") return reply(200, { jsonrpc: "2.0", id: body.id, result: { resources: [] } });
    if (body.method !== "tools/call") return reply(200, { jsonrpc: "2.0", id: body.id, result: {} });
    const name = body.params?.name ?? "";
    const args = body.params?.arguments ?? {};
    if (name === this.hang) {
      this.log.push({ rpc, status: 0 });
      return;
    }
    const answer = instrMcpAnswer(this.mode, this.page, name, args);
    if ("error" in answer) return reply(200, { jsonrpc: "2.0", id: body.id, error: answer.error });
    if (answer.executed) this.executions.push(name);
    if (name === "notebook_read_variable" && this.restartAfterNextPageRead) {
      this.restartAfterNextPageRead = false;
      this.sessions.clear();
    }
    reply(200, { jsonrpc: "2.0", id: body.id, result: { content: [{ type: "text", text: JSON.stringify(answer.result) }] } });
  }
}

function text(result: unknown): unknown {
  return JSON.parse((result as { content: Array<{ text: string }> }).content[0]!.text);
}

describe("consent-page gate for CLI, STDIO and subagent InstrMCP clients", () => {
  let server: FakeInstrMcpHttpServer;
  let adapter: InstrMCPAdapter;

  beforeEach(async () => {
    server = new FakeInstrMcpHttpServer();
    await server.start();
    // Built exactly as the CLI agent builds it (src/agent.ts): no gate passed.
    adapter = new InstrMCPAdapter({ url: server.url });
    await adapter.connect({ discoverInstruments: false });
  });

  afterEach(async () => {
    await adapter.disconnect().catch(() => undefined);
    await server.stop();
  });

  it("refuses a consent-gated call while the server reports its consent page detached, and sends nothing", async () => {
    server.page = "detached";
    const mark = server.log.length;
    for (const tool of INSTRMCP_CONSENTED_TOOLS) {
      expect(text(await adapter.call(tool, {}))).toEqual({ success: false, error: CONSENT_PAGE_NOT_ATTACHED_REFUSAL });
    }
    expect(server.executions).toEqual([]);
    // Each refused call read the server fresh: its mode, then the page.
    expect(server.calls(mark)).toEqual([...INSTRMCP_CONSENTED_TOOLS].flatMap(() => ["notebook_server_status", "notebook_read_variable"]));
  });

  it("sends the call when the consent page is attached", async () => {
    server.page = "attached";
    const mark = server.log.length;
    expect(text(await adapter.call("notebook_execute_code", { code: "dac.ch1(1)" }))).toEqual({ success: true, status: "completed" });
    expect(server.executions).toEqual(["notebook_execute_code"]);
    expect(server.calls(mark)).toEqual(["notebook_server_status", "notebook_read_variable", "notebook_execute_code"]);
  });

  it("refuses when the server cannot report its page or its mode, failing closed", async () => {
    // The usual cause on InstrMCP 2.5.0 is a page that never attached, not the version.
    expect(CONSENT_PAGE_UNKNOWN_REFUSAL).toContain("no page has attached since the server started");
    server.page = "absent";
    expect(text(await adapter.call("notebook_execute_code", { code: "dac.ch1(1)" })))
      .toEqual({ success: false, error: CONSENT_PAGE_UNKNOWN_REFUSAL });
    server.page = "attached";
    for (const mode of ["no-status-tool", "status-error"] as const) {
      server.mode = mode;
      expect(text(await adapter.call("notebook_execute_code", { code: "dac.ch1(1)" })))
        .toEqual({ success: false, error: CONSENT_PAGE_UNKNOWN_REFUSAL });
    }
    expect(server.executions).toEqual([]);
  });

  it("refuses when a read of the server does not answer within the gate's time limit", async () => {
    for (const hang of ["notebook_server_status", "notebook_read_variable"] as const) {
      server.hang = hang;
      const began = Date.now();
      const outcome = await Promise.race([
        adapter.call("notebook_execute_code", { code: "dac.ch1(1)" }).then(text),
        new Promise((resolve) => setTimeout(() => resolve(`still waiting for ${hang} after 20 s`), 20_000)),
      ]);
      expect(outcome).toEqual({ success: false, error: CONSENT_PAGE_UNKNOWN_REFUSAL });
      const elapsed = Date.now() - began;
      expect(elapsed).toBeGreaterThanOrEqual(CONSENT_GATE_READ_TIMEOUT_MS - 50);
      expect(elapsed).toBeLessThan(CONSENT_GATE_READ_TIMEOUT_MS + 5_000);
    }
    expect(server.executions).toEqual([]);
    expect(server.calls()).not.toContain("notebook_execute_code");
  }, 60_000);

  it("checks the page again before resending a call on a re-established session", async () => {
    // Attached at the first check; the server restarts before the send, and
    // the page detaches while the session is re-established.
    server.restartAfterNextPageRead = true;
    server.detachOnReinitialize = true;
    const mark = server.log.length;
    expect(text(await adapter.call("notebook_execute_code", { code: "dac.ch1(1)" })))
      .toEqual({ success: false, error: CONSENT_PAGE_NOT_ATTACHED_REFUSAL });
    expect(server.executions).toEqual([]);
    expect(server.log.slice(mark).map((entry) => `${entry.rpc} ${entry.status}`)).toEqual([
      "tools/call:notebook_server_status 200",
      "tools/call:notebook_read_variable 200",
      "tools/call:notebook_execute_code 404",
      "initialize 200",
      "notifications/initialized 202",
      "tools/list 200",
      "resources/list 200",
      "tools/call:notebook_server_status 200",
      "tools/call:notebook_read_variable 200",
    ]);
  });

  it("leaves a server that never asks for consent alone: dangerous mode runs, safe mode answers itself", async () => {
    // Dangerous mode approves every request itself, with or without a page
    // (the qdevbench Docker sidecar: InstrMCP v2.3.6 publishes no page state).
    server.mode = "dangerous";
    server.page = "absent";
    let mark = server.log.length;
    expect(text(await adapter.call("notebook_execute_code", { code: "dac.ch1(1)" }))).toEqual({ success: true, status: "completed" });
    expect(server.calls(mark)).toEqual(["notebook_server_status", "notebook_execute_code"]);
    expect(server.executions).toEqual(["notebook_execute_code"]);

    // Safe mode has no consent-gated tools; the server's own answer comes back.
    server.mode = "safe";
    mark = server.log.length;
    await expect(adapter.call("notebook_execute_code", { code: "dac.ch1(2)" })).rejects.toThrow(/Unknown tool: notebook_execute_code/);
    expect(server.calls(mark)).toEqual(["notebook_server_status", "notebook_execute_code"]);
    expect(server.executions).toEqual(["notebook_execute_code"]);
  });

  it("does not consult the server for calls that are not consent-gated", async () => {
    server.page = "detached";
    const mark = server.log.length;
    expect(text(await adapter.call("qcodes_get_parameter_values", { queries: "[]" }))).toEqual({ success: true });
    expect(server.calls(mark)).toEqual(["qcodes_get_parameter_values"]);
  });

  it("refuses through the Agent's instrmcp tool, the path the CLI agent uses", async () => {
    server.page = "detached";
    const tool = createInstrMCPProxyTool(adapter);
    const result = await tool.execute("call-1", { tool: "notebook_execute_code", args: { code: "dac.ch1(1)" } } as never, undefined, undefined, undefined as never);
    expect(JSON.parse((result.content[0] as { text: string }).text)).toMatchObject({
      ok: false,
      error: { code: "instrmcp-tool-failed", message: CONSENT_PAGE_NOT_ATTACHED_REFUSAL },
      tool: "notebook_execute_code",
    });
    expect(server.executions).toEqual([]);
  });

  it("refuses through an own-readwrite subagent's adapter", async () => {
    server.page = "detached";
    const workspaceDir = mkdtempSync(join(tmpdir(), "qdevbot-subagent-consent-gate-"));
    const memoryManager = new MemoryManager(join(workspaceDir, "memory"));
    const { customTools, ownAdapter } = await createSubagentTools(KNOWN_DEFAULT_ROLES.worker, {
      cwd: workspaceDir,
      parentAdapter: null,
      mcpConfig: { url: server.url },
      memoryManager,
      indexer: null,
      resultCallback: () => {},
      workspaceDir,
      toolsConfig: resolveToolsConfig({} as never),
      hooksConfig: DEFAULT_HOOKS,
    });
    try {
      expect(ownAdapter?.isConnected()).toBe(true);
      const tool = customTools.find((candidate) => candidate.name === "instrmcp")!;
      const result = await tool.execute("call-1", { tool: "notebook_execute_active_cell", args: {} } as never, undefined, undefined, undefined as never);
      // The subagent's tools are wrapped for reflection; the refusal is in the text.
      expect((result.content[0] as { text: string }).text).toContain(CONSENT_PAGE_NOT_ATTACHED_REFUSAL);
      expect(server.executions).toEqual([]);
    } finally {
      await ownAdapter?.disconnect().catch(() => undefined);
      memoryManager.close();
      rmSync(workspaceDir, { recursive: true, force: true });
    }
  });
});

describe("consent-page gate over STDIO", () => {
  // The same answers from a stand-in STDIO MCP server; consent-gated calls
  // that run are appended to a file.
  const FAKE_STDIO_SERVER = [
    "import { appendFileSync } from 'node:fs';",
    "import { createInterface } from 'node:readline';",
    "const [executionsFile, mode, page] = process.argv.slice(2);",
    `const consented = new Set(${JSON.stringify([...INSTRMCP_CONSENTED_TOOLS])});`,
    "const write = (message) => process.stdout.write(JSON.stringify(message) + '\\n');",
    "createInterface({ input: process.stdin }).on('line', (line) => {",
    "  const message = JSON.parse(line);",
    "  if (message.id === undefined) return;",
    "  const reply = (result) => write({ jsonrpc: '2.0', id: message.id, result });",
    "  const text = (value) => reply({ content: [{ type: 'text', text: JSON.stringify(value) }] });",
    "  if (message.method === 'initialize') return reply({ protocolVersion: '2024-11-05', capabilities: {} });",
    "  if (message.method === 'tools/list') return reply({ tools: [{ name: 'notebook_server_status' }, { name: 'notebook_read_variable' }, ...[...consented].map((name) => ({ name }))] });",
    "  if (message.method === 'resources/list') return reply({ resources: [] });",
    "  const name = message.params?.name;",
    "  if (name === 'notebook_server_status') return text({ status: 'running', mode, enabled_options: [] });",
    "  if (name === 'notebook_read_variable') return text({ type: 'dict', repr_truncated: false, repr: `{'schemaVersion': 1, 'connected': ${page === 'attached' ? 'True' : 'False'}, 'target': 'mcp:toolbar_control', 'connectionCount': ${page === 'attached' ? 1 : 0}, 'nonce': None}` });",
    "  if (consented.has(name)) { appendFileSync(executionsFile, name + '\\n'); return text({ success: true, status: 'completed' }); }",
    "  return text({ success: true });",
    "});",
  ].join("\n");

  it("refuses a detached page and sends an attached one, over a STDIO transport", async () => {
    const root = mkdtempSync(join(tmpdir(), "qdevbot-stdio-consent-gate-"));
    const script = join(root, "fake-stdio-instrmcp.mjs");
    const executionsFile = join(root, "executions.txt");
    writeFileSync(script, FAKE_STDIO_SERVER);
    const executions = (): string[] => existsSync(executionsFile) ? readFileSync(executionsFile, "utf8").split("\n").filter(Boolean) : [];
    const adapters: InstrMCPAdapter[] = [];
    try {
      const detached = new InstrMCPAdapter({ command: process.execPath, args: [script, executionsFile, "unsafe", "detached"] });
      adapters.push(detached);
      await detached.connect({ discoverInstruments: false });
      expect(text(await detached.call("notebook_execute_code", { code: "dac.ch1(1)" })))
        .toEqual({ success: false, error: CONSENT_PAGE_NOT_ATTACHED_REFUSAL });
      expect(executions()).toEqual([]);

      const attached = new InstrMCPAdapter({ command: process.execPath, args: [script, executionsFile, "unsafe", "attached"] });
      adapters.push(attached);
      await attached.connect({ discoverInstruments: false });
      expect(text(await attached.call("notebook_execute_code", { code: "dac.ch1(2)" })))
        .toEqual({ success: true, status: "completed" });
      expect(executions()).toEqual(["notebook_execute_code"]);
    } finally {
      for (const candidate of adapters) await candidate.disconnect().catch(() => undefined);
      rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
  });
});
