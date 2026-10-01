import { afterEach, describe, expect, it, vi } from "vitest";
import { spawn, type ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LocalDesktopRuntimeDriver } from "../../src/desktop/local-runtime-driver.js";

/**
 * Stopping the Project server runs one bounded routine on every platform: wait
 * for the child's handles to close, signal (the whole process group on
 * macOS/Linux, the child itself on Windows), and report a child whose handles
 * never closed instead of leaving it behind silently.
 */

const roots: string[] = [];

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

/** A child whose only way to end is one of the signals in `endsOn`. */
function fakeChild(endsOn: readonly NodeJS.Signals[]): { child: ChildProcess; signals: string[] } {
  const emitter = new EventEmitter() as EventEmitter & {
    pid?: number;
    exitCode: number | null;
    signalCode: NodeJS.Signals | null;
    stdio: unknown[];
    kill(signal?: NodeJS.Signals): boolean;
  };
  const signals: string[] = [];
  emitter.pid = undefined;
  emitter.exitCode = null;
  emitter.signalCode = null;
  emitter.stdio = [];
  emitter.kill = (signal = "SIGTERM") => {
    signals.push(signal);
    if (endsOn.includes(signal)) {
      emitter.signalCode = signal;
      queueMicrotask(() => emitter.emit("close", null, signal));
    }
    return true;
  };
  return { child: emitter as unknown as ChildProcess, signals };
}

interface ShutdownInternals {
  child: ChildProcess | null;
}

function driverOwning(child: ChildProcess): { driver: LocalDesktopRuntimeDriver; internals: ShutdownInternals } {
  const root = mkdtempSync(join(tmpdir(), "qdevbot-runtime-shutdown-"));
  roots.push(root);
  const driver = new LocalDesktopRuntimeDriver({ pythonPath: join(root, "unused-python"), runtimeRoot: join(root, "runtime") });
  const internals = driver as unknown as ShutdownInternals;
  internals.child = child;
  return { driver, internals };
}

describe("Project server shutdown (P06)", () => {
  it("signals a child that does not close by itself and stops once its handles close", async () => {
    vi.useFakeTimers();
    const { child, signals } = fakeChild(["SIGTERM"]);
    const { driver, internals } = driverOwning(child);

    const stopping = driver.stopProjectServer();
    await vi.advanceTimersByTimeAsync(6_000);

    await expect(stopping).resolves.toBeUndefined();
    expect(signals).toEqual(["SIGTERM"]);
    expect(internals.child).toBeNull();
  });

  it("escalates to SIGKILL and reports a child whose handles never close", async () => {
    vi.useFakeTimers();
    const { child, signals } = fakeChild([]);
    const { driver, internals } = driverOwning(child);

    const stopping = driver.stopProjectServer();
    const outcome = expect(stopping).rejects.toThrow("JupyterLab process handles did not close during bounded shutdown.");
    await vi.advanceTimersByTimeAsync(13_000);
    await outcome;

    expect(signals).toEqual(["SIGTERM", "SIGKILL"]);
    expect(internals.child).toBeNull();
  });

  it.skipIf(process.platform === "win32")("ends a process that outlives the group leader on macOS/Linux", async () => {
    const root = mkdtempSync(join(tmpdir(), "qdevbot-runtime-shutdown-group-"));
    roots.push(root);
    const straggler = join(root, "straggler.pid");
    const leader = spawn("/bin/sh", ["-c", `sleep 60 & echo $! > ${JSON.stringify(straggler)}; exec sleep 60`], {
      detached: true,
      stdio: "ignore",
    });
    const deadline = Date.now() + 5_000;
    while (!(existsSync(straggler) && readFileSync(straggler, "utf8").trim()) && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    const stragglerPid = Number(readFileSync(straggler, "utf8").trim());
    const { driver } = driverOwning(leader);

    await expect(driver.stopProjectServer()).resolves.toBeUndefined();

    expect(() => process.kill(stragglerPid, 0)).toThrow();
    expect(() => process.kill(-leader.pid!, 0)).toThrow();
  }, 20_000);
});

interface CandidateInternals {
  terminateCandidateChild(child: ChildProcess): Promise<void>;
}

describe("rejected startup candidate rollback (P07)", () => {
  it("closes the lifecycle pipe first and sends no signal when the candidate then exits", async () => {
    vi.useFakeTimers();
    const { child, signals } = fakeChild([]);
    let pipeEnded = false;
    (child as unknown as { stdio: unknown[] }).stdio = [null, null, null, null, null, {
      destroyed: false,
      end: () => {
        pipeEnded = true;
        (child as unknown as { exitCode: number }).exitCode = 0;
        queueMicrotask(() => (child as unknown as EventEmitter).emit("close", 0, null));
      },
    }];
    const { driver } = driverOwning(child);

    const terminating = (driver as unknown as CandidateInternals).terminateCandidateChild(child);
    await vi.advanceTimersByTimeAsync(1_000);

    await expect(terminating).resolves.toBeUndefined();
    expect(pipeEnded).toBe(true);
    expect(signals).toEqual([]);
  });

  it("escalates and reports a candidate whose handles never close", async () => {
    vi.useFakeTimers();
    const { child, signals } = fakeChild([]);
    const { driver } = driverOwning(child);

    const terminating = (driver as unknown as CandidateInternals).terminateCandidateChild(child);
    const outcome = expect(terminating).rejects.toThrow("Rejected JupyterLab startup candidate did not close its process handles.");
    await vi.advanceTimersByTimeAsync(4_000);
    await outcome;

    expect(signals).toEqual(["SIGTERM", "SIGKILL"]);
  });
});
