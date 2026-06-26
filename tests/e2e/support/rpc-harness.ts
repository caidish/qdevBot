/**
 * In-process JSON-RPC client for driving startRPCServer over PassThrough streams.
 * Exercises the real RPC protocol (readline parse → dispatch → send) against the
 * real controllers + model — no child process. Excluded from vitest collection.
 */

import { PassThrough } from "stream";
import { createInterface, type Interface } from "readline";
import { mkdtempSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { startRPCServer } from "../../../src/rpc.js";

interface RpcEvent {
  method: string;
  params: Record<string, unknown>;
}

export class RpcClient {
  private readonly toServer = new PassThrough();
  private readonly fromServer = new PassThrough();
  private readonly events: RpcEvent[] = [];
  private readonly pending = new Map<number, { resolve: (v: any) => void; reject: (e: Error) => void }>();
  private nextId = 1;
  private rl?: Interface;
  readonly cwd: string;

  constructor() {
    this.cwd = mkdtempSync(join(tmpdir(), "qdevbot-rpc-e2e-"));
  }

  async start(): Promise<void> {
    void startRPCServer({ input: this.toServer, output: this.fromServer, exit: () => {} });
    this.rl = createInterface({ input: this.fromServer });
    this.rl.on("line", (line: string) => {
      if (!line.trim()) return;
      const msg = JSON.parse(line);
      if (msg.id !== undefined && this.pending.has(msg.id)) {
        const p = this.pending.get(msg.id)!;
        this.pending.delete(msg.id);
        if (msg.error) p.reject(new Error(msg.error.message));
        else p.resolve(msg.result);
      } else if (msg.method) {
        this.events.push({ method: msg.method, params: msg.params });
      }
    });
  }

  call<T = any>(method: string, params?: Record<string, unknown>): Promise<T> {
    const id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.toServer.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
    });
  }

  eventsByMethod(method: string): RpcEvent[] {
    return this.events.filter((e) => e.method === method);
  }

  async dispose(): Promise<void> {
    this.rl?.close();
    rmSync(this.cwd, { recursive: true, force: true });
  }
}

/** Run `fn` with a started + initialized RpcClient, then clean up. */
export async function withRpc(fn: (c: RpcClient) => Promise<void>): Promise<void> {
  const c = new RpcClient();
  await c.start();
  await c.call("initialize", { cwd: c.cwd });
  try {
    await fn(c);
  } finally {
    await c.dispose();
  }
}
