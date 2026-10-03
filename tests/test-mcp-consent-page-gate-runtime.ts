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
 * here is configured the same way, except that the server takes an
 * OS-assigned port instead of 8123 and loads no Station.
 */

import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { InstrMCPAdapter } from "../src/mcp/instrmcp-adapter.js";
import { CONSENT_PAGE_UNKNOWN_REFUSAL } from "../src/mcp/consent-page-gate.js";
import { createInstrMCPProxyTool } from "../src/tools/instrmcp.js";
import { suitePython } from "./desktop/suite-python.js";

const KERNEL_SERVER = [
  "import json, os, sys",
  "root, mode = sys.argv[1], sys.argv[2]",
  "for key, name in (('JUPYTER_RUNTIME_DIR', 'jupyter-runtime'), ('JUPYTER_DATA_DIR', 'jupyter-data'), ('JUPYTER_CONFIG_DIR', 'jupyter-config'), ('IPYTHONDIR', 'ipython'), ('MEASUREIT_HOME', 'measureit'), ('MPLCONFIGDIR', 'matplotlib')):",
  "    os.makedirs(os.path.join(root, name), exist_ok=True)",
  "    os.environ[key] = os.path.join(root, name)",
  "from jupyter_client.manager import start_new_kernel",
  "km, kc = start_new_kernel(kernel_name='python3', cwd=root)",
  "code = '\\n'.join([",
  "    '%load_ext instrmcp.extensions',",
  "    '%mcp_option add measureit database',",
  "    '%mcp_' + mode,",
  "    'from instrmcp.servers.jupyter_qcodes import jupyter_mcp_extension as qdevbot_extension',",
  "    \"qdevbot_extension._do_start_server(announce=False, host='127.0.0.1', port=0)\",",
  "    \"print('QDEVBOT_PORT', qdevbot_extension._server.port, flush=True)\",",
  "])",
  "output = []",
  "def hook(message):",
  "    if message['msg_type'] == 'stream':",
  "        output.append(message['content']['text'])",
  "    elif message['msg_type'] == 'error':",
  "        output.append('ERROR ' + message['content']['ename'] + ': ' + message['content']['evalue'] + '\\n')",
  "reply = kc.execute_interactive(code, timeout=180, output_hook=hook)",
  "text = ''.join(output)",
  "port = next((int(line.split()[1]) for line in text.splitlines() if line.startswith('QDEVBOT_PORT')), None)",
  "print(json.dumps({'port': port, 'kernelPid': getattr(km.provisioner, 'pid', None), 'status': reply['content']['status'], 'output': text[-2000:]}), flush=True)",
  "sys.stdin.readline()",
  "kc.stop_channels()",
  "km.shutdown_kernel(now=True)",
].join("\n");

type KernelServer = { port: number; kernelPid: number | null; child: ChildProcessWithoutNullStreams };

const roots: string[] = [];
const servers: KernelServer[] = [];

async function startKernelServer(mode: "dangerous" | "unsafe"): Promise<KernelServer> {
  const root = mkdtempSync(join(tmpdir(), `qdevbot-consent-gate-${mode}-`));
  roots.push(root);
  const helper = join(root, "kernel-server.py");
  writeFileSync(helper, KERNEL_SERVER);
  const child = spawn(suitePython(), ["-B", helper, root, mode], { cwd: root, windowsHide: true, stdio: ["pipe", "pipe", "pipe"] });
  let stdout = "";
  let stderr = "";
  child.stderr.on("data", (chunk) => { stderr += String(chunk); });
  const started = await new Promise<{ port: number | null; kernelPid: number | null; status: string; output: string }>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`InstrMCP kernel did not start: ${stderr.slice(-2000)}`)), 150_000);
    child.stdout.on("data", (chunk) => {
      stdout += String(chunk);
      const line = stdout.split("\n").find((candidate) => candidate.trim().startsWith("{\"port\""));
      if (line) {
        clearTimeout(timer);
        resolve(JSON.parse(line));
      }
    });
    child.once("exit", (code) => {
      clearTimeout(timer);
      reject(new Error(`InstrMCP kernel helper exited (${String(code)}): ${stderr.slice(-2000)}`));
    });
  });
  if (!started.port) throw new Error(`InstrMCP server did not start: ${started.status} ${started.output}`);
  const server = { port: started.port, kernelPid: started.kernelPid, child };
  servers.push(server);
  return server;
}

afterEach(async () => {
  for (const server of servers.splice(0)) {
    const exited = new Promise<void>((resolve) => server.child.once("exit", () => resolve()));
    server.child.stdin.end();
    await Promise.race([exited, new Promise((resolve) => setTimeout(resolve, 30_000))]);
    if (server.child.exitCode === null) server.child.kill();
    if (server.kernelPid) {
      try { process.kill(server.kernelPid); } catch { /* already gone */ }
    }
  }
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
});

function text(result: unknown): Record<string, unknown> {
  return JSON.parse((result as { content: Array<{ text: string }> }).content[0]!.text) as Record<string, unknown>;
}

const INCREMENT = "qdevbot_gate_counter = globals().get('qdevbot_gate_counter', 0) + 1\nprint('qdevbot gate counter', qdevbot_gate_counter)";

describe.skipIf(process.env.QDEVBOT_REAL_RUNTIME_TEST !== "1")("consent-page gate against a real InstrMCP server", () => {
  it("runs consent-gated calls on a dangerous-mode server with no page attached, as the Docker E2E sidecar is configured", async () => {
    const server = await startKernelServer("dangerous");
    // The adapter the CLI agent builds, and the Agent's instrmcp tool on it.
    const adapter = new InstrMCPAdapter({ url: `http://127.0.0.1:${server.port}/mcp` });
    try {
      await adapter.connect({ discoverInstruments: false });
      expect(text(await adapter.call("notebook_server_status", {}))).toMatchObject({ status: "running", mode: "dangerous" });
      const tool = createInstrMCPProxyTool(adapter);
      for (const expected of [1, 2]) {
        const result = await tool.execute("call", { tool: "notebook_execute_code", args: { code: INCREMENT, timeout: 30 } } as never, undefined, undefined, undefined as never);
        const payload = JSON.parse((result.content[0] as { text: string }).text) as Record<string, unknown>;
        expect(payload).toMatchObject({ success: true, status: "completed" });
        expect(String(payload.stdout)).toContain(`qdevbot gate counter ${expected}`);
      }
    } finally {
      await adapter.disconnect().catch(() => undefined);
    }
  });

  it("refuses at once on an unsafe-mode server with no page attached, instead of waiting for a dialog nobody sees", async () => {
    const server = await startKernelServer("unsafe");
    const adapter = new InstrMCPAdapter({ url: `http://127.0.0.1:${server.port}/mcp` });
    try {
      await adapter.connect({ discoverInstruments: false });
      expect(text(await adapter.call("notebook_server_status", {}))).toMatchObject({ status: "running", mode: "unsafe" });
      const began = Date.now();
      const outcome = await Promise.race([
        adapter.call("notebook_execute_code", { code: INCREMENT, timeout: 30 }).then(text),
        new Promise((resolve) => setTimeout(() => resolve("still waiting for a consent decision after 20 s"), 20_000)),
      ]);
      expect(outcome).toEqual({ success: false, error: CONSENT_PAGE_UNKNOWN_REFUSAL });
      expect(Date.now() - began).toBeLessThan(5_000);
      // Nothing ran in the kernel.
      expect(text(await adapter.call("notebook_read_variable", { name: "qdevbot_gate_counter" })).error)
        .toMatch(/not found/);
    } finally {
      await adapter.disconnect().catch(() => undefined);
    }
  });
});
