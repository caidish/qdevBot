/**
 * The consent-page gate against a real InstrMCP server in a real kernel.
 *
 * The qdevbench Docker sidecar (docker/, qdevbench docker/sidecar-base) runs
 * the task notebook's init cell:
 *   %load_ext instrmcp.extensions
 *   %mcp_option add measureit database
 *   %mcp_dangerous
 *   %mcp_start <station.yaml>
 * and the agent container runs the CLI (`qdevbot -m`) against it. The kernel
 * here (tests/fixtures/instrmcp-kernel-server.py) is configured the same way,
 * except that the server takes a free port instead of 8123 and loads no
 * Station.
 */

import { spawn, spawnSync, type ChildProcessWithoutNullStreams } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { InstrMCPAdapter } from "../src/mcp/instrmcp-adapter.js";
import { CONSENT_PAGE_UNKNOWN_REFUSAL, createInstrMcpConsentPageGate } from "../src/mcp/consent-page-gate.js";
import { createInstrMCPProxyTool } from "../src/tools/instrmcp.js";
import { suitePython } from "./desktop/suite-python.js";

const KERNEL_SERVER = join(process.cwd(), "tests", "fixtures", "instrmcp-kernel-server.py");

type HelperEvent = Record<string, unknown> & { event: string };

interface KernelServer {
  root: string;
  child: ChildProcessWithoutNullStreams;
  /** Known as soon as the kernel runs, before the server is started. */
  kernelPid: number | null;
  port: number;
  instrmcp: string | null;
  next(event: string, timeoutMs: number): Promise<HelperEvent>;
}

const servers: KernelServer[] = [];

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

async function stopKernelServer(server: KernelServer): Promise<void> {
  const { child } = server;
  const running = () => child.exitCode === null && child.signalCode === null;
  if (running()) {
    // The helper shuts its kernel down when its stdin ends.
    const exited = new Promise<void>((resolve) => child.once("exit", () => resolve()));
    child.stdin.end();
    await Promise.race([exited, sleep(30_000)]);
  }
  if (running() && child.pid) {
    if (process.platform === "win32") {
      spawnSync("taskkill", ["/PID", String(child.pid), "/T", "/F"], { windowsHide: true, timeout: 30_000 });
    } else {
      child.kill("SIGKILL");
    }
  }
  if (server.kernelPid && alive(server.kernelPid)) {
    try { process.kill(server.kernelPid, "SIGKILL"); } catch { /* already gone */ }
  }
  for (let waited = 0; waited < 10_000 && ((child.pid && alive(child.pid)) || (server.kernelPid && alive(server.kernelPid))); waited += 100) {
    await sleep(100);
  }
  rmSync(server.root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
}

async function stopKernelServers(): Promise<void> {
  for (const server of servers.splice(0)) await stopKernelServer(server);
}

afterEach(stopKernelServers);

async function startKernelServer(mode: string): Promise<KernelServer> {
  const root = mkdtempSync(join(tmpdir(), `qdevbot-consent-gate-${mode}-`));
  const child = spawn(suitePython(), ["-B", KERNEL_SERVER, root, mode], { cwd: root, windowsHide: true, stdio: ["pipe", "pipe", "pipe"] });
  const events: HelperEvent[] = [];
  const waiters: Array<() => void> = [];
  let closed = false;
  let stderr = "";
  let buffered = "";
  const wake = () => { for (const waiter of waiters.splice(0)) waiter(); };
  const server: KernelServer = {
    root,
    child,
    kernelPid: null,
    port: 0,
    instrmcp: null,
    next: (event, timeoutMs) => new Promise<HelperEvent>((resolve, reject) => {
      let done = false;
      const timer = setTimeout(() => {
        done = true;
        reject(new Error(`No ${event} event from the InstrMCP kernel helper within ${timeoutMs} ms: ${stderr.slice(-2000)}`));
      }, timeoutMs);
      const check = (): void => {
        if (done) return;
        const index = events.findIndex((candidate) => candidate.event === event);
        if (index >= 0) {
          done = true;
          clearTimeout(timer);
          resolve(events.splice(index, 1)[0]!);
        } else if (closed) {
          done = true;
          clearTimeout(timer);
          reject(new Error(`The InstrMCP kernel helper exited (${String(child.exitCode)}) before ${event}: ${stderr.slice(-2000)}`));
        } else {
          waiters.push(check);
        }
      };
      check();
    }),
  };
  // Registered for cleanup before anything can fail.
  servers.push(server);
  child.on("error", (error) => { stderr += `${String(error)}\n`; });
  child.stderr.on("data", (chunk) => { stderr += String(chunk); });
  child.stdout.on("data", (chunk) => {
    buffered += String(chunk);
    for (let newline = buffered.indexOf("\n"); newline >= 0; newline = buffered.indexOf("\n")) {
      const line = buffered.slice(0, newline).trim();
      buffered = buffered.slice(newline + 1);
      if (!line.startsWith("{")) continue;
      const event = JSON.parse(line) as HelperEvent;
      if (event.event === "kernel" && typeof event.kernelPid === "number") server.kernelPid = event.kernelPid;
      events.push(event);
    }
    wake();
  });
  child.once("close", () => { closed = true; wake(); });
  const started = await server.next("started", 240_000);
  server.instrmcp = typeof started.instrmcp === "string" ? started.instrmcp : null;
  if (typeof started.port !== "number") {
    throw new Error(`InstrMCP server did not start: ${String(started.status)} ${String(started.output)}`);
  }
  server.port = started.port;
  console.info(`InstrMCP ${String(server.instrmcp)} in ${mode} mode on port ${server.port}`);
  return server;
}

function text(result: unknown): Record<string, unknown> {
  return JSON.parse((result as { content: Array<{ text: string }> }).content[0]!.text) as Record<string, unknown>;
}

const INCREMENT = "qdevbot_gate_counter = globals().get('qdevbot_gate_counter', 0) + 1\nprint('qdevbot gate counter', qdevbot_gate_counter)";

/** Runs code in the server's kernel, through the helper. */
async function kernelExec(server: KernelServer, code: string): Promise<HelperEvent> {
  server.child.stdin.write(`${JSON.stringify({ exec: code })}\n`);
  return server.next("exec", 90_000);
}

/** Consent requests InstrMCP has opened in the kernel; it opens one `mcp:capcall` comm per request. */
async function consentRequests(server: KernelServer): Promise<number> {
  const result = await kernelExec(server, [
    "qdevbot_comms = list(get_ipython().kernel.comm_manager.comms.values())",
    "print('QDEVBOT_CONSENT_REQUESTS', sum(1 for qdevbot_comm in qdevbot_comms if getattr(qdevbot_comm, 'target_name', None) == 'mcp:capcall'))",
  ].join("\n"));
  const count = /QDEVBOT_CONSENT_REQUESTS (\d+)/.exec(String(result.output))?.[1];
  if (count === undefined) throw new Error(`Could not count consent requests: ${JSON.stringify(result)}`);
  return Number(count);
}

/** A consent-gated call this server has: InstrMCP 2.3.x has no notebook_execute_code and runs the page's active cell instead. */
function consentGatedCall(server: KernelServer): [string, Record<string, unknown>] {
  return server.instrmcp?.startsWith("2.3.")
    ? ["notebook_execute_active_cell", { timeout: 5 }]
    : ["notebook_execute_code", { code: INCREMENT, timeout: 30 }];
}

describe.skipIf(process.env.QDEVBOT_REAL_RUNTIME_TEST !== "1")("consent-page gate against a real InstrMCP server", () => {
  it("sends consent-gated calls to a dangerous-mode server with no page attached exactly as before, as the Docker E2E sidecar is configured", async () => {
    const server = await startKernelServer("dangerous");
    // InstrMCP writes its logs under ~/.instrmcp; the helper's HOME is the test root.
    expect(existsSync(join(server.root, ".instrmcp", "logs"))).toBe(true);
    const url = `http://127.0.0.1:${server.port}/mcp`;
    // The adapter the CLI agent builds (the default gate), the Agent's instrmcp tool on it,
    // and the CLI adapter as it was before the gate existed.
    const adapter = new InstrMCPAdapter({ url });
    const before = new InstrMCPAdapter({ url }, { consentedCallGate: async () => null });
    try {
      await adapter.connect({ discoverInstruments: false });
      await before.connect({ discoverInstruments: false });
      expect(text(await adapter.call("notebook_server_status", {}))).toMatchObject({ status: "running", mode: "dangerous" });
      const read = async (toolName: string, args: Record<string, unknown>) => text(await adapter.call(toolName, args));
      expect(await createInstrMcpConsentPageGate(read)("notebook_execute_active_cell")).toBeNull();
      if (server.instrmcp?.startsWith("2.3.")) {
        // InstrMCP 2.3.x (the sidecar pins v2.3.6) has no notebook_execute_code; its
        // consent-gated tools act on the notebook page's active cell.
        for (const [toolName, args] of [["notebook_execute_active_cell", { timeout: 5 }], ["notebook_delete_cell", {}]] as const) {
          const now = text(await adapter.call(toolName, args));
          const old = text(await before.call(toolName, args));
          console.info(`${toolName} on InstrMCP ${server.instrmcp}: ${JSON.stringify(now)}`);
          expect(now, `${toolName}: ${JSON.stringify(now)} vs ${JSON.stringify(old)}`).toEqual(old);
          expect(JSON.stringify(now)).not.toContain("This call was not sent");
        }
      } else {
        const tool = createInstrMCPProxyTool(adapter);
        for (const expected of [1, 2]) {
          const result = await tool.execute("call", { tool: "notebook_execute_code", args: { code: INCREMENT, timeout: 30 } } as never, undefined, undefined, undefined as never);
          const payload = JSON.parse((result.content[0] as { text: string }).text) as Record<string, unknown>;
          expect(payload, JSON.stringify(payload)).toMatchObject({ success: true, status: "completed" });
          expect(String(payload.stdout)).toContain(`qdevbot gate counter ${expected}`);
        }
        const old = text(await before.call("notebook_execute_code", { code: INCREMENT, timeout: 30 }));
        expect(old).toMatchObject({ success: true, status: "completed" });
        expect(String(old.stdout)).toContain("qdevbot gate counter 3");
      }
    } finally {
      await adapter.disconnect().catch(() => undefined);
      await before.disconnect().catch(() => undefined);
    }
  });

  it("refuses at once on an unsafe-mode server with no page attached, instead of waiting for a dialog nobody sees", async () => {
    const server = await startKernelServer("unsafe");
    const url = `http://127.0.0.1:${server.port}/mcp`;
    const adapter = new InstrMCPAdapter({ url });
    const before = new InstrMCPAdapter({ url }, { consentedCallGate: async () => null });
    try {
      await adapter.connect({ discoverInstruments: false });
      await before.connect({ discoverInstruments: false });
      expect(text(await adapter.call("notebook_server_status", {}))).toMatchObject({ status: "running", mode: "unsafe" });
      const [toolName, args] = consentGatedCall(server);
      const began = Date.now();
      const outcome = await Promise.race([
        adapter.call(toolName, args).then(text),
        new Promise((resolve) => setTimeout(() => resolve("still waiting for a consent decision after 20 s"), 20_000)),
      ]);
      expect(outcome).toEqual({ success: false, error: CONSENT_PAGE_UNKNOWN_REFUSAL });
      expect(Date.now() - began).toBeLessThan(5_000);
      // The call never reached the server: it opened no consent request, and
      // (2.5.0, notebook_execute_code) its code did not run.
      expect(await consentRequests(server)).toBe(0);
      expect(text(await adapter.call("notebook_read_variable", { name: "qdevbot_gate_counter" })).error)
        .toMatch(/not found/);
      // Control: the same call sent without the gate does open one, and waits on it.
      const pending = before.call(toolName, args).then(text, (error: unknown) => String(error));
      const ungated = await Promise.race([pending, new Promise((resolve) => setTimeout(() => resolve("still waiting after 8 s"), 8_000))]);
      const open = await consentRequests(server);
      console.info(`D7 InstrMCP ${String(server.instrmcp)}: gated ${toolName} opened 0 consent requests; ungated -> ${JSON.stringify(ungated)}, consent requests open: ${open}`);
      expect(ungated).toBe("still waiting after 8 s");
      expect(open).toBe(1);
    } finally {
      await adapter.disconnect().catch(() => undefined);
      await before.disconnect().catch(() => undefined);
    }
  });

  // A mode switched on a running server without a restart (%mcp_restart):
  // InstrMCP keeps reporting, and enforcing, the mode the server was built with.
  it("refuses on an unsafe server switched to dangerous without a restart: it still reports unsafe and still asks for consent", async () => {
    const server = await startKernelServer("unsafe");
    const url = `http://127.0.0.1:${server.port}/mcp`;
    const adapter = new InstrMCPAdapter({ url });
    const before = new InstrMCPAdapter({ url }, { consentedCallGate: async () => null });
    try {
      await adapter.connect({ discoverInstruments: false });
      await before.connect({ discoverInstruments: false });
      const switched = await kernelExec(server, "%mcp_dangerous");
      const status = text(await adapter.call("notebook_server_status", {}));
      console.info(`D1 InstrMCP ${String(server.instrmcp)}: unsafe server, %mcp_dangerous without restart -> ${String(switched.status)}; notebook_server_status mode=${String(status.mode)}`);
      expect(switched.status).toBe("ok");
      expect(status).toMatchObject({ status: "running", mode: "unsafe" });

      const [toolName, args] = consentGatedCall(server);
      const began = Date.now();
      const outcome = await Promise.race([
        adapter.call(toolName, args).then(text),
        new Promise((resolve) => setTimeout(() => resolve("still waiting after 20 s"), 20_000)),
      ]);
      console.info(`D1 InstrMCP ${String(server.instrmcp)}: gated ${toolName} -> ${JSON.stringify(outcome)} after ${Date.now() - began} ms`);
      expect(outcome).toEqual({ success: false, error: CONSENT_PAGE_UNKNOWN_REFUSAL });
      expect(Date.now() - began).toBeLessThan(5_000);
      expect(await consentRequests(server)).toBe(0);

      // Sent without the gate, the same call opens a consent request that nobody can answer.
      const pending = before.call(toolName, args).then(text, (error: unknown) => String(error));
      const ungated = await Promise.race([pending, new Promise((resolve) => setTimeout(() => resolve("still waiting after 8 s"), 8_000))]);
      const open = await consentRequests(server);
      console.info(`D1 InstrMCP ${String(server.instrmcp)}: ungated ${toolName} -> ${JSON.stringify(ungated)}; consent requests open: ${open}`);
      expect(ungated).toBe("still waiting after 8 s");
      expect(open).toBe(1);
    } finally {
      await adapter.disconnect().catch(() => undefined);
      await before.disconnect().catch(() => undefined);
    }
  });

  it("sends on a dangerous server switched to unsafe without a restart: it still reports dangerous and still approves by itself", async () => {
    const server = await startKernelServer("dangerous");
    const adapter = new InstrMCPAdapter({ url: `http://127.0.0.1:${server.port}/mcp` });
    try {
      await adapter.connect({ discoverInstruments: false });
      const switched = await kernelExec(server, "%mcp_unsafe");
      const status = text(await adapter.call("notebook_server_status", {}));
      console.info(`D1 InstrMCP ${String(server.instrmcp)}: dangerous server, %mcp_unsafe without restart -> ${String(switched.status)}; notebook_server_status mode=${String(status.mode)}`);
      expect(switched.status).toBe("ok");
      expect(status).toMatchObject({ status: "running", mode: "dangerous" });

      const [toolName, args] = consentGatedCall(server);
      const outcome = text(await adapter.call(toolName, args));
      console.info(`D1 InstrMCP ${String(server.instrmcp)}: gated ${toolName} -> ${JSON.stringify(outcome)}`);
      expect(JSON.stringify(outcome)).not.toContain("This call was not sent");
      if (toolName === "notebook_execute_code") {
        expect(outcome).toMatchObject({ success: true, status: "completed" });
        expect(String(outcome.stdout)).toContain("qdevbot gate counter 1");
      } else {
        // The server's own answer: it approved, then found no page to run the active cell in.
        expect(String(outcome.error_message)).toMatch(/No active frontend connection/);
      }
      // Approved without asking anybody.
      expect(await consentRequests(server)).toBe(0);
    } finally {
      await adapter.disconnect().catch(() => undefined);
    }
  });

  it("leaves no process behind when the server fails to start", async () => {
    await expect(startKernelServer("no-such-mode")).rejects.toThrow(/InstrMCP server did not start/);
    const failed = servers.at(-1)!;
    const helperPid = failed.child.pid!;
    // The helper reported its kernel before it tried to start the server.
    expect(failed.kernelPid).toBeGreaterThan(0);
    expect(alive(failed.kernelPid!)).toBe(true);
    await stopKernelServers();
    expect(alive(helperPid)).toBe(false);
    expect(alive(failed.kernelPid!)).toBe(false);
    expect(existsSync(failed.root)).toBe(false);
  });
});
