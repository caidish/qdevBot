import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestProject } from "vitest/node";
import setupFilesystemGuard, { snapshotState } from "./filesystem-guard.js";

const TEMP_KEYS = ["TEMP", "TMP", "TMPDIR", "QDEVBOT_TEST_TEMP_ROOT", "QDEVBOT_TEST_HOME_ROOT"] as const;
// Node may populate this cache on child-process exit, outside test lifecycle hooks.
// No test artifacts outside the framework-owned homes are exempt from the guard.
const TOOL_CACHES = new Set(["node-compile-cache"]);
const RUN_MARKER = ".qdevbot-vitest-run.json";

type RunMarker = { pid: number; startedAt: string };

function processExists(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== "ESRCH";
  }
}

export function staleRunRoots(parent = tmpdir()): string[] {
  return readdirSync(parent, { withFileTypes: true })
    .filter(entry => entry.isDirectory() && entry.name.startsWith("qdevbot-vitest-"))
    .map(entry => join(parent, entry.name))
    .filter(root => {
      try {
        const marker = JSON.parse(readFileSync(join(root, RUN_MARKER), "utf8")) as RunMarker;
        return !processExists(marker.pid);
      } catch {
        return false;
      }
    });
}
export function runTeardownChecks(dispose: () => void, verifyFilesystem: () => void): void {
  const failures: unknown[] = [];
  try { dispose(); } catch (error) { failures.push(error); }
  try { verifyFilesystem(); } catch (error) { failures.push(error); }
  if (failures.length === 1) throw failures[0];
  if (failures.length > 1) throw new AggregateError(failures, "Multiple test teardown checks failed");
}

function possibleHolders(root: string): string {
  try {
    if (process.platform === "win32") {
      return execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command",
        "$root=$env:QDEVBOT_TEMP_GUARD_TARGET; Get-CimInstance Win32_Process | Where-Object { $_.ProcessId -ne $PID -and $_.CommandLine -and $_.CommandLine.Contains($root) } | Select-Object ProcessId,ParentProcessId,CreationDate,Name,CommandLine | ConvertTo-Json -Depth 3",
      ], { encoding: "utf8", windowsHide: true, timeout: 5_000,
        env: { ...process.env, QDEVBOT_TEMP_GUARD_TARGET: root } }).trim() || "No matching process command lines.";
    }
    return execFileSync("lsof", ["+D", root], { encoding: "utf8", timeout: 5_000 }).trim();
  } catch (error) {
    return `Holder lookup unavailable: ${String(error)}`;
  }
}

export function createRunTempRoot(parent = tmpdir()): { root: string; dispose: () => void } {
  const root = mkdtempSync(join(parent, "qdevbot-vitest-"));
  writeFileSync(join(root, RUN_MARKER), JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString() }) + "\n", "utf8");
  return { root, dispose: () => {
    const problems: string[] = [];
    try {
      for (const entry of readdirSync(root, { withFileTypes: true })) {
        if (entry.name === RUN_MARKER) continue;
        if (entry.isDirectory() && TOOL_CACHES.has(entry.name)) continue;
        for (const path of snapshotState(join(root, entry.name)).keys()) {
          problems.push(path === "." ? entry.name : `${entry.name}/${path}`);
        }
      }
    } catch (error) {
      problems.push(`Unable to inspect run temp root: ${String(error)}`);
    }
    try {
      // Bounded retries only. Never touch siblings or the parent temp directory.
      rmSync(root, { recursive: true, force: true, maxRetries: 2, retryDelay: 100 });
    } catch (error) {
      problems.push(`Cleanup failed: ${String(error)}\nPossible holders (not killed):\n${possibleHolders(root)}`);
    }
    if (problems.length) throw new Error(`Test temp guard found leftovers in ${root}:\n${problems.sort().join("\n")}`);
  } };
}

export default function setup(project: TestProject): () => void {
  for (const root of staleRunRoots()) {
    console.warn(`[test temp guard] stale run root from a hard-killed process: ${root} (remove it manually after confirming it is not in use)`);
  }
  const verifyFilesystem = setupFilesystemGuard();
  const owned = createRunTempRoot();
  const homes = join(owned.root, "test-homes");
  mkdirSync(homes);
  const previous = TEMP_KEYS.map(key => [key, process.env[key]] as const);
  const previousConfig = project.config.env;
  project.config.env = { ...previousConfig };
  for (const key of TEMP_KEYS) {
    const value = key === "QDEVBOT_TEST_HOME_ROOT" ? homes : owned.root;
    process.env[key] = value;
    // Explicit worker configuration also covers thread pools, whose environment
    // can otherwise be captured before global setup runs.
    project.config.env[key] = value;
  }
  console.log(`[test temp guard] run root ${owned.root}`);
  return () => {
    let teardownError: unknown;
    try {
      try {
        // All-skipped files run setupFiles but not afterAll. Reclaim only the
        // dedicated framework home directory; ordinary test temp dirs still fail.
        rmSync(homes, { recursive: true, force: true, maxRetries: 2, retryDelay: 100 });
      } finally {
        owned.dispose();
      }
      console.log("[test temp guard] no test residue; run root removed");
    } catch (error) {
      // A global teardown error alone does not guarantee a nonzero Vitest exit.
      process.exitCode = 1;
      teardownError = error;
    } finally {
      for (const [key, value] of previous) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      project.config.env = previousConfig;
      // Vitest stops running separate global teardowns after the first throw.
      // Keep the existing real-home/drive-root audit active even on a temp leak.
      try { verifyFilesystem(); } catch (error) {
        process.exitCode = 1;
        teardownError = teardownError === undefined
          ? error
          : new AggregateError([teardownError, error], "Multiple test teardown checks failed");
      }
    }
    if (teardownError !== undefined) throw teardownError;
  };
}
