/**
 * STDIO JSON-RPC transport for MCP servers.
 * Spawns a subprocess and communicates via MCP protocol over stdin/stdout.
 */

import { spawn, type ChildProcess } from "child_process";
import { createInterface, type Interface } from "readline";
import type { IMCPTransport, JSONRPCRequest, JSONRPCResponse } from "./types.js";

export interface MCPTransportOptions {
  command: string;
  args: string[];
  env?: Record<string, string>;
}

/**
 * STDIO-based MCP transport.
 * Manages a child process and provides request/response JSON-RPC communication.
 */
export class MCPTransport implements IMCPTransport {
  private process: ChildProcess | null = null;
  private readline: Interface | null = null;
  private nextId = 1;
  private pendingRequests = new Map<
    number,
    { resolve: (value: unknown) => void; reject: (err: Error) => void }
  >();

  constructor(private options: MCPTransportOptions) {}

  /**
   * Spawn the instrMCP subprocess and set up communication.
   */
  async start(): Promise<void> {
    const env = mergeEnv(process.env, this.options.env);

    this.process = spawn(this.options.command, this.options.args, {
      stdio: ["pipe", "pipe", "pipe"],
      env,
      shell: process.platform === "win32",
      windowsHide: true,
    });

    if (!this.process.stdout || !this.process.stdin) {
      throw new Error("Failed to open stdio streams on instrMCP process");
    }

    this.readline = createInterface({ input: this.process.stdout });
    this.readline.on("line", (line) => this.handleLine(line));

    this.process.on("error", (err) => {
      this.rejectAll(new Error(`instrMCP process error: ${err.message}`));
    });

    this.process.on("exit", (code) => {
      this.rejectAll(new Error(`instrMCP process exited with code ${code}`));
      this.process = null;
    });
  }

  /**
   * Send a JSON-RPC request and wait for the response.
   */
  async request(method: string, params?: Record<string, unknown>): Promise<unknown> {
    if (!this.process?.stdin) {
      throw new Error("Transport not started");
    }

    const id = this.nextId++;
    const req: JSONRPCRequest = { jsonrpc: "2.0", id, method };
    if (params !== undefined) {
      req.params = params;
    }

    return new Promise((resolve, reject) => {
      this.pendingRequests.set(id, { resolve, reject });
      this.process!.stdin!.write(JSON.stringify(req) + "\n");
    });
  }

  /**
   * Stop the subprocess.
   */
  async stop(): Promise<void> {
    this.rejectAll(new Error("Transport stopped"));
    this.readline?.close();
    this.readline = null;

    if (this.process) {
      killProcessTree(this.process, false);
      // Give it a moment, then force kill
      await new Promise<void>((resolve) => {
        const timer = setTimeout(() => {
          if (this.process) killProcessTree(this.process, true);
          resolve();
        }, 3000);
        this.process!.on("exit", () => {
          clearTimeout(timer);
          resolve();
        });
      });
      this.process = null;
    }
  }

  get isRunning(): boolean {
    return this.process !== null && this.process.exitCode === null;
  }

  private handleLine(line: string): void {
    let msg: JSONRPCResponse;
    try {
      msg = JSON.parse(line) as JSONRPCResponse;
    } catch {
      return; // Ignore non-JSON lines (e.g., stderr leaking to stdout)
    }

    if (msg.id === undefined) return; // Notification, not a response

    const pending = this.pendingRequests.get(msg.id);
    if (!pending) return;
    this.pendingRequests.delete(msg.id);

    if (msg.error) {
      pending.reject(
        new Error(`MCP error ${msg.error.code}: ${msg.error.message}`)
      );
    } else {
      pending.resolve(msg.result);
    }
  }

  private rejectAll(err: Error): void {
    for (const [, pending] of this.pendingRequests) {
      pending.reject(err);
    }
    this.pendingRequests.clear();
  }
}

function mergeEnv(
  base: NodeJS.ProcessEnv,
  overrides?: Record<string, string>,
): NodeJS.ProcessEnv {
  if (process.platform !== "win32" || !overrides) {
    return { ...base, ...overrides };
  }

  const out: NodeJS.ProcessEnv = { ...base };
  const keyMap = new Map(Object.keys(out).map((key) => [key.toLowerCase(), key]));
  for (const [key, value] of Object.entries(overrides)) {
    const existing = keyMap.get(key.toLowerCase());
    if (existing) {
      out[existing] = value;
    } else {
      out[key] = value;
      keyMap.set(key.toLowerCase(), key);
    }
  }
  return out;
}

function killProcessTree(child: ChildProcess, force: boolean): void {
  if (!child.pid) return;
  if (process.platform === "win32") {
    spawn("taskkill", [
      ...(force ? ["/F"] : []),
      "/T",
      "/PID",
      String(child.pid),
    ], {
      stdio: "ignore",
      detached: true,
      windowsHide: true,
    });
    return;
  }
  child.kill(force ? "SIGKILL" : "SIGTERM");
}
