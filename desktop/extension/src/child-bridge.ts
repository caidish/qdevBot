/**
 * DesktopChildBridge — the extension host's side of the stdio boundary.
 *
 * Spawns `qdevbot --mode desktop` as a separate child process (NEVER an
 * in-process import of the adapter), performs a protocol handshake, routes
 * DesktopRequests/DesktopResponses by requestId, fans out DesktopEvents,
 * captures crash diagnostics (exit code/signal + stderr tail), and reaps the
 * child precisely on dispose (SIGTERM → grace → SIGKILL → await exit).
 *
 * This module is vscode-free so it is fully testable in Node.
 */

import { spawn, type ChildProcess } from "node:child_process";
import { createInterface } from "node:readline";

export interface BridgeDiagnostics {
  phase: "spawn" | "handshake" | "running" | "shutdown";
  code?: "SUPERVISOR_DISCONNECTED" | "SUPERVISOR_RECONNECTED";
  exitCode: number | null;
  exitSignal: NodeJS.Signals | null;
  stderrTail: string[];
  detail?: string;
}

/** Transport-neutral boundary used by the extension host and webview router. */
export interface DesktopTransportBridge {
  readonly pid: number | undefined;
  readonly isRunning: boolean;
  start(): Promise<void>;
  request(request: Record<string, unknown>, timeoutMs?: number): Promise<Record<string, unknown>>;
  dispose(): Promise<void>;
}

export interface DesktopChildBridgeOptions {
  command: string;
  args: string[];
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  expectedSchemaVersion: string;
  handshakeTimeoutMs?: number;
  requestTimeoutMs?: number;
  killGraceMs?: number;
  onEvent: (message: Record<string, unknown>) => void;
  onDiagnostics: (diagnostics: BridgeDiagnostics) => void;
}

interface PendingRequest {
  resolve: (response: Record<string, unknown>) => void;
  reject: (error: Error) => void;
}

const STDERR_TAIL_LINES = 40;

/** Long-running methods cannot share the interactive 30s deadline. Prompt
 * resolves only after the full Agent turn, and runtime/control operations
 * include external processes and verified hardware finalization. */
export function desktopRequestTimeout(request: Record<string, unknown>): number {
  switch (request.method) {
    case "prompt":
      return 6 * 60 * 60_000;
    case "runtime.managed.install":
      return 30 * 60_000;
    case "runtime.managed.status":
    case "runtime.environment.list":
    case "runtime.environment.probe":
    case "runtime.environment.select":
    case "runtime.environment.fingerprint":
    case "initialize":
    case "project.create":
    case "project.open":
    case "tutorial.create":
      return 5 * 60_000;
    case "experiment.start":
    case "session.resume":
    case "experiment.stop":
    case "experiment.emergencyStop":
    case "runtime.recover":
      return 10 * 60_000;
    case "station.health":
    case "station.resource.discover":
      return 5 * 60_000;
    case "station.assistant.import.migration.get":
    case "station.assistant.import.migration.apply":
    case "station.assistant.profile.preview":
    case "station.assistant.revision.commit":
    case "station.revision.promote":
      // Imported Station authority is re-derived from immutable source and the
      // selected runtime. Windows distribution fingerprints can exceed the
      // interactive deadline while still making steady, bounded progress.
      return 5 * 60_000;
    case "station.assistant.driver.capability.inspect":
    case "station.assistant.driver.package.capability.inspect":
      // The sandbox itself remains capped at 30s. Leave transport headroom for
      // worker teardown, signed inventory persistence, audit, and IPC delivery.
      return 2 * 60_000;
    default:
      return 30_000;
  }
}

export class DesktopChildBridge implements DesktopTransportBridge {
  private child: ChildProcess | null = null;
  private readonly pending = new Map<string, PendingRequest>();
  private readonly stderrTail: string[] = [];
  private exited: { code: number | null; signal: NodeJS.Signals | null } | null = null;
  private disposed = false;

  constructor(private readonly options: DesktopChildBridgeOptions) {}

  get pid(): number | undefined {
    return this.child?.pid;
  }

  get isRunning(): boolean {
    return this.child !== null && this.exited === null;
  }

  /** Spawn the child and verify the protocol handshake. */
  async start(): Promise<void> {
    if (this.child) throw new Error("DesktopChildBridge is already started.");
    this.child = spawn(this.options.command, this.options.args, {
      cwd: this.options.cwd,
      stdio: ["pipe", "pipe", "pipe"],
      env: this.options.env ?? process.env,
    });

    this.child.on("error", (error) => {
      this.report("spawn", error.message);
    });
    this.child.stderr?.on("data", (chunk: Buffer) => {
      for (const line of chunk.toString("utf8").split("\n")) {
        if (!line.trim()) continue;
        this.stderrTail.push(line);
        if (this.stderrTail.length > STDERR_TAIL_LINES) this.stderrTail.shift();
      }
    });
    this.child.on("exit", (code, signal) => {
      this.exited = { code, signal };
      const error = new Error(
        `qdevbot desktop adapter exited (code ${code ?? "null"}, signal ${signal ?? "null"}).`,
      );
      for (const pending of this.pending.values()) pending.reject(error);
      this.pending.clear();
      if (this.disposed) {
        // Expected SIGTERM/SIGKILL during a deliberate dispose — never a crash.
        this.report("shutdown", `expected exit during dispose (code ${code ?? "null"}, signal ${signal ?? "null"})`);
      } else {
        this.report("running", error.message);
      }
    });

    const lines = createInterface({ input: this.child.stdout!, crlfDelay: Infinity, terminal: false });
    lines.on("line", (line) => this.dispatch(line));

    await this.handshake();
  }

  /**
   * Version handshake: the child must answer a harmless request with a
   * matching schemaVersion inside the timeout. Anything else — garbage on
   * stdout, an early exit, silence — is a diagnostics report, not a guess.
   */
  private async handshake(): Promise<void> {
    const timeoutMs = this.options.handshakeTimeoutMs ?? 5000;
    const probe = {
      schemaVersion: this.options.expectedSchemaVersion,
      requestId: "__handshake__",
      sessionId: null,
      method: "project.recent.list",
      payload: {},
    };
    let timer: ReturnType<typeof setTimeout> | null = null;
    try {
      const response = await Promise.race([
        this.request(probe as Record<string, unknown> as never, timeoutMs),
        new Promise<never>((_resolve, reject) => {
          timer = setTimeout(() => reject(new Error("handshake timed out")), timeoutMs);
        }),
      ]);
      if (response.schemaVersion !== this.options.expectedSchemaVersion) {
        throw new Error(
          `schema mismatch: host expects ${this.options.expectedSchemaVersion}, child answered ${String(response.schemaVersion)}`,
        );
      }
    } catch (error) {
      this.report("handshake", error instanceof Error ? error.message : String(error));
      await this.dispose();
      throw error;
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  /** Send a request envelope; resolves with the paired response envelope. */
  request(request: Record<string, unknown>, timeoutMs?: number): Promise<Record<string, unknown>> {
    const requestId = String((request as { requestId?: unknown }).requestId ?? "");
    if (!requestId) {
      return Promise.reject(new Error("Desktop request requires a non-empty requestId."));
    }
    if (this.pending.has(requestId)) {
      return Promise.reject(new Error(`Duplicate in-flight requestId: ${requestId}`));
    }
    if (!this.child?.stdin || this.exited || this.disposed) {
      return Promise.reject(new Error("Desktop child is not running."));
    }
    const effectiveTimeout = timeoutMs ?? this.options.requestTimeoutMs ?? desktopRequestTimeout(request);
    return new Promise((resolvePromise, rejectPromise) => {
      const timer = setTimeout(() => {
        this.pending.delete(requestId);
        this.report("running", `request ${requestId} timed out after ${effectiveTimeout} ms`);
        rejectPromise(new Error(`Desktop request ${requestId} timed out after ${effectiveTimeout} ms.`));
      }, effectiveTimeout);
      this.pending.set(requestId, {
        resolve: (response) => {
          clearTimeout(timer);
          resolvePromise(response);
        },
        reject: (error) => {
          clearTimeout(timer);
          rejectPromise(error);
        },
      });
      try {
        const accepted = this.child!.stdin!.write(`${JSON.stringify(request)}\n`, (error) => {
          if (error) {
            this.failPending(requestId, error);
          }
        });
        if (!accepted) {
          this.child!.stdin!.once("error", (error) => this.failPending(requestId, error));
        }
      } catch (error) {
        this.failPending(requestId, error instanceof Error ? error : new Error(String(error)));
      }
    });
  }

  private failPending(requestId: string, error: Error): void {
    const pending = this.pending.get(requestId);
    if (!pending) return;
    this.pending.delete(requestId);
    this.report("running", `stdin write failed for ${requestId}: ${error.message}`);
    pending.reject(error);
  }

  private dispatch(line: string): void {
    const trimmed = line.trim();
    if (!trimmed) return;
    let message: Record<string, unknown>;
    try {
      message = JSON.parse(trimmed) as Record<string, unknown>;
    } catch {
      this.report("running", `non-protocol output on stdout: ${trimmed.slice(0, 200)}`);
      return;
    }
    if (typeof message.eventType === "string") {
      this.options.onEvent(message);
      return;
    }
    if (typeof message.ok === "boolean" && typeof message.requestId === "string") {
      const pending = this.pending.get(message.requestId);
      if (pending) {
        this.pending.delete(message.requestId);
        pending.resolve(message);
      }
      return;
    }
    this.report("running", `unrecognized protocol message: ${trimmed.slice(0, 200)}`);
  }

  /**
   * Precise reaping: close stdin, SIGTERM, wait for exit within the grace
   * window, escalate to SIGKILL, then always await the exit event so no
   * zombie or orphan survives.
   */
  async dispose(): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;
    const child = this.child;
    // Reject everything in flight first: callers must never hang on a
    // closing transport.
    const closing = new Error("Desktop child bridge is closing.");
    for (const pending of this.pending.values()) pending.reject(closing);
    this.pending.clear();
    if (!child) return;

    const waitForExit = new Promise<void>((resolvePromise) => {
      if (this.exited) return resolvePromise();
      child.once("exit", () => resolvePromise());
    });

    try {
      child.stdin?.end();
    } catch {
      /* stdin may already be closed */
    }
    if (!this.exited) child.kill("SIGTERM");
    const graceMs = this.options.killGraceMs ?? 1500;
    const grace = new Promise<void>((resolvePromise) => setTimeout(resolvePromise, graceMs));
    await Promise.race([waitForExit, grace]);
    if (!this.exited) {
      child.kill("SIGKILL");
      await waitForExit;
    }
    this.child = null;
    this.report("shutdown");
  }

  private report(phase: BridgeDiagnostics["phase"], detail?: string): void {
    this.options.onDiagnostics({
      phase,
      exitCode: this.exited?.code ?? null,
      exitSignal: this.exited?.signal ?? null,
      stderrTail: [...this.stderrTail],
      detail,
    });
  }
}
