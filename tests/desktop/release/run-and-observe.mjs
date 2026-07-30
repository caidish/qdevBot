#!/usr/bin/env node

import { spawn, execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { resolve } from "node:path";

const separator = process.argv.indexOf("--");
if (separator !== 3 || process.argv.length < 5) {
  process.stderr.write("Usage: node run-and-observe.mjs <evidence.json> -- <command> [args...]\n");
  process.exit(2);
}
const evidencePath = resolve(process.argv[2]);
const [command, ...args] = process.argv.slice(separator + 1);
const child = spawn(command, args, { cwd: process.cwd(), env: process.env, stdio: ["ignore", "pipe", "pipe"] });
child.stdout.on("data", (chunk) => process.stdout.write(chunk));
child.stderr.on("data", (chunk) => process.stderr.write(chunk));

const samples = [];
const observedOwnedPids = new Set([child.pid]);
const expectedPackageExecutable = process.env.QDEVBOT_EXPECTED_PACKAGE_EXECUTABLE;
const observedPackageRootPids = new Set();
const observedPackageOwnedPids = new Set();
if (!expectedPackageExecutable) {
  process.stderr.write("QDEVBOT_EXPECTED_PACKAGE_EXECUTABLE is required for process observation\n");
  process.exit(2);
}
function sample() {
  let output;
  try {
    output = execFileSync("/bin/ps", ["-axo", "pid=,ppid=,uid=,command="], { encoding: "utf8", maxBuffer: 16 * 1024 * 1024 });
  } catch (error) {
    process.stderr.write(`process-tree sampling failed: ${error instanceof Error ? error.message : String(error)}\n`);
    return;
  }
  const all = output.split("\n").flatMap((line) => {
    const match = line.trim().match(/^(\d+)\s+(\d+)\s+(\d+)\s+([\s\S]+)$/);
    return match ? [{ pid: Number(match[1]), ppid: Number(match[2]), uid: Number(match[3]), command: match[4] }] : [];
  });
  const uid = typeof process.getuid === "function" ? process.getuid() : undefined;
  const descendants = new Set([...observedOwnedPids].filter((pid) => all.some((row) => row.pid === pid)));
  for (;;) {
    const next = all.filter((row) => descendants.has(row.ppid) && !descendants.has(row.pid));
    if (next.length === 0) break;
    for (const row of next) descendants.add(row.pid);
  }
  for (const pid of descendants) observedOwnedPids.add(pid);
  for (const row of all) {
    if (row.command === expectedPackageExecutable || row.command.startsWith(`${expectedPackageExecutable} `)) {
      observedPackageRootPids.add(row.pid);
      observedPackageOwnedPids.add(row.pid);
    }
  }
  const packageLineage = new Set([...observedPackageOwnedPids].filter((pid) => all.some((row) => row.pid === pid)));
  for (;;) {
    const next = all.filter((row) => packageLineage.has(row.ppid) && !packageLineage.has(row.pid));
    if (next.length === 0) break;
    for (const row of next) packageLineage.add(row.pid);
  }
  for (const pid of packageLineage) observedPackageOwnedPids.add(pid);
  samples.push({
    at: Date.now(),
    processes: all.filter((row) => descendants.has(row.pid) && (uid === undefined || row.uid === uid)).map((row) => ({
      ...row,
      packageOwned: observedPackageOwnedPids.has(row.pid),
      packageExecutableRoot: observedPackageRootPids.has(row.pid),
    })),
  });
}

sample();
const interval = setInterval(sample, 100);
const result = await new Promise((resolvePromise) => {
  child.once("error", (error) => resolvePromise({ error: error.message, status: null, signal: null }));
  child.once("exit", (status, signal) => resolvePromise({ error: null, status, signal }));
});
clearInterval(interval);
sample();
writeFileSync(evidencePath, `${JSON.stringify({
  schemaVersion: 1,
  observerPid: process.pid,
  childPid: child.pid,
  command: [command, ...args],
  expectedPackageExecutable,
  observedPackageRootPids: [...observedPackageRootPids],
  observedPackageOwnedPids: [...observedPackageOwnedPids],
  samples,
  result,
}, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
if (result.error) process.stderr.write(`${result.error}\n`);
if (result.signal) process.kill(process.pid, result.signal);
process.exit(result.status ?? 1);
