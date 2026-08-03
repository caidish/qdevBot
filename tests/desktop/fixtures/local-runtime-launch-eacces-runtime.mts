import { createHash } from "node:crypto";
import { channel } from "node:diagnostics_channel";
import type { ChildProcess } from "node:child_process";
import {
  existsSync,
  lstatSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  renameSync,
  rmSync,
} from "node:fs";
import { join } from "node:path";
import { LocalDesktopRuntimeDriver } from "../../../src/desktop/local-runtime-driver.js";

interface ProbeArguments {
  projectA: string;
  projectB: string;
  runtimeRoot: string;
  runtimeA: string;
  pythonPath: string;
  parkedExecutablePath: string;
  requestLedgerPath: string;
}

function manifest(root: string): Array<Record<string, unknown>> {
  if (!existsSync(root)) return [];
  const evidence: Array<Record<string, unknown>> = [];
  const visit = (path: string, relativePath: string): void => {
    const stat = lstatSync(path);
    const type = stat.isDirectory()
      ? "directory"
      : stat.isFile()
        ? "file"
        : stat.isSymbolicLink()
          ? "symlink"
          : "other";
    evidence.push({
      path: relativePath,
      type,
      mode: stat.mode,
      permissions: stat.mode & 0o777,
      dev: stat.dev,
      inode: stat.ino,
      nlink: stat.nlink,
      uid: stat.uid,
      gid: stat.gid,
      size: stat.size,
      mtimeMs: stat.mtimeMs,
      ctimeMs: stat.ctimeMs,
      birthtimeMs: stat.birthtimeMs,
      ...(stat.isFile()
        ? {
            bytes: readFileSync(path).toString("base64"),
            sha256: createHash("sha256").update(readFileSync(path)).digest("hex"),
          }
        : {}),
      ...(stat.isSymbolicLink() ? { target: readlinkSync(path) } : {}),
    });
    if (!stat.isDirectory()) return;
    for (const entry of readdirSync(path).sort()) {
      visit(join(path, entry), relativePath === "." ? entry : join(relativePath, entry));
    }
  };
  visit(root, ".");
  return evidence;
}

function errorChain(error: unknown): Array<Record<string, unknown>> {
  const chain: Array<Record<string, unknown>> = [];
  let current = error;
  for (let depth = 0; depth < 8 && current !== null && typeof current === "object"; depth += 1) {
    const record = current as Record<string, unknown>;
    chain.push({
      name: typeof record.name === "string" ? record.name : undefined,
      message: typeof record.message === "string" ? record.message : String(current),
      code: typeof record.code === "string" ? record.code : undefined,
      errno: typeof record.errno === "number" ? record.errno : undefined,
      syscall: typeof record.syscall === "string" ? record.syscall : undefined,
      path: typeof record.path === "string" ? record.path : undefined,
      spawnargs: Array.isArray(record.spawnargs) && record.spawnargs.every((argument) => typeof argument === "string")
        ? record.spawnargs
        : undefined,
    });
    current = record.cause;
  }
  if (chain.length === 0) chain.push({ message: String(error) });
  return chain;
}

function ledgerEntryCount(path: string): number {
  if (!existsSync(path)) return 0;
  return readFileSync(path, "utf8").trim().split("\n").filter(Boolean).length;
}

async function outcome<T>(promise: Promise<T>): Promise<
  | { status: "fulfilled"; value: T }
  | { status: "rejected"; errorChain: Array<Record<string, unknown>> }
> {
  return promise.then(
    (value) => ({ status: "fulfilled", value }),
    (error: unknown) => ({ status: "rejected", errorChain: errorChain(error) }),
  );
}

function causeChainContains(error: unknown, target: unknown): boolean {
  let current = error;
  for (let depth = 0; depth < 8 && current !== null && typeof current === "object"; depth += 1) {
    if (current === target) return true;
    current = (current as Record<string, unknown>).cause;
  }
  return false;
}

async function outcomeWithDiagnosticChildren<T>(factory: () => Promise<T>): Promise<{
  result: Awaited<ReturnType<typeof outcome<T>>>;
  diagnosticChildren: Array<Record<string, unknown>>;
}> {
  const children: ChildProcess[] = [];
  const nativeErrors = new Map<ChildProcess, unknown>();
  let rejectionError: unknown;
  const childProcessChannel = channel("child_process");
  const subscriber = (message: unknown): void => {
    const child = (message as { process?: unknown } | null)?.process;
    if (!child || typeof child !== "object" || typeof (child as { once?: unknown }).once !== "function") return;
    const exactChild = child as ChildProcess;
    children.push(exactChild);
    exactChild.once("error", (error: unknown) => { nativeErrors.set(exactChild, error); });
  };
  childProcessChannel.subscribe(subscriber);
  try {
    const result = await factory().then(
      (value) => ({ status: "fulfilled" as const, value }),
      (error: unknown) => {
        rejectionError = error;
        return { status: "rejected" as const, errorChain: errorChain(error) };
      },
    );
    await new Promise<void>((resolveTurn) => setImmediate(resolveTurn));
    return {
      result,
      diagnosticChildren: children.map((child) => {
        const nativeError = nativeErrors.get(child);
        return {
          spawnfile: child.spawnfile,
          spawnargs: child.spawnargs,
          pid: child.pid,
          nativeError: nativeError === undefined ? null : errorChain(nativeError)[0],
          rejectionContainsExactNativeError: nativeError !== undefined && causeChainContains(rejectionError, nativeError),
        };
      }),
    };
  } finally {
    childProcessChannel.unsubscribe(subscriber);
  }
}

async function main(): Promise<void> {
  const args = JSON.parse(process.argv[2] ?? "null") as ProbeArguments;
  const driver = new LocalDesktopRuntimeDriver({
    runtimeRoot: args.runtimeRoot,
    pythonPath: args.pythonPath,
    startTimeoutMs: 2_000,
  });
  let report: Record<string, unknown> | undefined;
  try {
    let firstOutcome: Awaited<ReturnType<typeof outcome>> | undefined;
    let firstStartDiagnosticChildren: Array<Record<string, unknown>> = [];
    try {
      const firstStart = await outcomeWithDiagnosticChildren(() => driver.startProjectServer(args.projectA));
      firstOutcome = firstStart.result;
      firstStartDiagnosticChildren = firstStart.diagnosticChildren;
    } finally {
      if (existsSync(args.parkedExecutablePath)) {
        if (existsSync(args.pythonPath)) rmSync(args.pythonPath);
        renameSync(args.parkedExecutablePath, args.pythonPath);
      }
    }
    let brokerAfterFailure: Record<string, unknown>;
    try {
      brokerAfterFailure = {
        available: true,
        ledgerPath: driver.getDeviceWriteBroker().ledgerPath,
      };
    } catch (error) {
      brokerAfterFailure = { available: false, errorChain: errorChain(error) };
    }
    const requestCountBefore = ledgerEntryCount(args.requestLedgerPath);
    const kernelProbeOutcome = await outcome(
      driver.startKernel(args.projectA, "post-failure-probe", "analysis"),
    );
    const rollback = {
      firstOutcome,
      firstStartDiagnosticChildren,
      brokerAfterFailure,
      kernelProbe: {
        requestCountBefore,
        outcome: kernelProbeOutcome,
        requestCountAfter: ledgerEntryCount(args.requestLedgerPath),
      },
      projectAManifest: manifest(args.projectA),
      runtimeAManifest: manifest(args.runtimeA),
    };

    const recoveryStart = await outcomeWithDiagnosticChildren(() => driver.startProjectServer(args.projectB));
    const recoveredOutcome = recoveryStart.result;
    let recoveryBroker: Record<string, unknown>;
    try {
      recoveryBroker = {
        available: true,
        ledgerPath: driver.getDeviceWriteBroker().ledgerPath,
      };
    } catch (error) {
      recoveryBroker = { available: false, errorChain: errorChain(error) };
    }
    report = {
      rollback,
      recovery: {
        recoveredOutcome,
        recoveryBroker,
        recoveryStartDiagnosticChildren: recoveryStart.diagnosticChildren,
      },
    };
  } finally {
    await driver.stopProjectServer();
  }
  process.stdout.write(`${JSON.stringify(report)}\n`);
}

await main();
