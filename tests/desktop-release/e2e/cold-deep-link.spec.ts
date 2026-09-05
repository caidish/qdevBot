import { execFileSync } from "node:child_process";
import { realpathSync } from "node:fs";
import { resolve } from "node:path";
import { test, expect } from "@playwright/test";
// The release verifier is intentionally plain ESM and has no declaration output.
// @ts-expect-error verified runner-owned ESM helper
import { verifyDisposableGuiSession } from "../../desktop/release/disposable-session.mjs";
import { packagedExecutable } from "../support/native-app.js";
import {
  windowsCurrentUserSid,
  windowsProcessOwnerSid,
  windowsProcessTable,
  windowsShellExecute,
  windowsWindowSnapshot,
} from "../support/windows-shell.js";

const LSREGISTER = "/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister";
const COLD_URL = "qdevbot-desktop://open?projectId=missing-cold-project&experimentId=missing-cold-experiment&sessionId=missing-cold-session";

type ProcessRow = { pid: number; ppid: number; owner: string; command: string };

function processTable(): ProcessRow[] {
  if (process.platform === "win32") {
    return windowsProcessTable().map((row) => ({ pid: row.pid, ppid: row.ppid, owner: row.sid, command: row.command }));
  }
  const output = execFileSync("/bin/ps", ["-axo", "pid=,ppid=,uid=,command="], { encoding: "utf8", maxBuffer: 16 * 1024 * 1024 });
  return output.split("\n").flatMap((line) => {
    const match = line.trim().match(/^(\d+)\s+(\d+)\s+(\d+)\s+([\s\S]+)$/);
    return match ? [{ pid: Number(match[1]), ppid: Number(match[2]), owner: match[3], command: match[4] }] : [];
  });
}

function packagedProcesses(executable: string): ProcessRow[] {
  const owner = process.platform === "win32" ? windowsCurrentUserSid() : String(process.getuid!());
  const normalizedExecutable = executable.toLowerCase();
  const candidates = processTable().filter((row) => (process.platform === "win32"
    ? row.command.toLowerCase() === normalizedExecutable
      || row.command.toLowerCase() === `"${normalizedExecutable}"`
      || row.command.toLowerCase().startsWith(`${normalizedExecutable} `)
      || row.command.toLowerCase().startsWith(`"${normalizedExecutable}" `)
    : row.command === executable || row.command.startsWith(`${executable} `)));
  if (process.platform !== "win32") return candidates.filter((row) => row.owner === owner);
  return candidates.filter((row) => {
    try {
      return windowsProcessOwnerSid(row.pid) === owner;
    } catch {
      return false;
    }
  });
}

function applicationRoots(executable: string): ProcessRow[] {
  const rows = packagedProcesses(executable);
  const packagedPids = new Set(rows.map((row) => row.pid));
  return rows.filter((row) => !packagedPids.has(row.ppid) && !row.command.includes("--mode desktop-supervisor"));
}

function axWindowSnapshot(pid: number): { windowCount: number; text: string } {
  if (process.platform === "win32") return windowsWindowSnapshot(pid);
  const script = `
on run argv
  set processId to (item 1 of argv) as integer
  tell application "System Events"
    set matches to every process whose unix id is processId
    if (count of matches) is not 1 then return "0" & (ASCII character 31)
    tell item 1 of matches
      set windowCount to count of windows
      set labels to {}
      if windowCount is 1 then
        repeat with elementRef in entire contents of window 1
          try
            set valueText to name of elementRef as text
            if valueText is not "" then set end of labels to valueText
          end try
          try
            set valueText to description of elementRef as text
            if valueText is not "" then set end of labels to valueText
          end try
        end repeat
      end if
    end tell
  end tell
  set AppleScript's text item delimiters to ASCII character 30
  return (windowCount as text) & (ASCII character 31) & (labels as text)
end run`;
  const output = execFileSync("/usr/bin/osascript", ["-e", script, String(pid)], { encoding: "utf8", timeout: 10_000 }).trim();
  const [rawCount, text = ""] = output.split(String.fromCharCode(31));
  return { windowCount: Number(rawCount), text: text.split(String.fromCharCode(30)).filter(Boolean).join("\n") };
}

async function waitFor<T>(read: () => T | null, timeoutMs: number, label: string): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = read();
    if (value !== null) return value;
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 100));
  }
  throw new Error(`Timed out waiting for ${label}`);
}

async function stopDisposablePackage(executable: string): Promise<void> {
  for (const row of packagedProcesses(executable)) process.kill(row.pid, "SIGTERM");
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline && packagedProcesses(executable).length > 0) {
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 100));
  }
  for (const row of packagedProcesses(executable)) {
    const stillExact = processTable().find((candidate) => candidate.pid === row.pid && candidate.owner === row.owner && candidate.command === row.command);
    if (stillExact) process.kill(stillExact.pid, "SIGKILL");
  }
}

test("WB-PKG-DEEP-01 cold installed URL opens the exact package once in a clean GUI session", async ({}, testInfo) => {
  const executable = packagedExecutable();
  const disposable = verifyDisposableGuiSession({
    attestationPath: process.env.QDEVBOT_DISPOSABLE_SESSION_ATTESTATION,
    executable,
  });
  expect(disposable.initialPackageProcessPids).toEqual([]);
  expect(disposable.initialPackageWindowCount).toBe(0);
  expect(packagedProcesses(executable)).toEqual([]);

  const appPath = realpathSync(resolve(process.env.QDEVBOT_DESKTOP_APP_PATH!));
  if (process.platform !== "win32") execFileSync(LSREGISTER, ["-f", appPath], { stdio: "pipe", timeout: 30_000 });
  const invokedAtUnixMs = Date.now();
  try {
    // This exact invocation is the oracle: URL only, no `-a`, process wrapper,
    // in-process handler, or direct executable launch.
    if (process.platform === "win32") windowsShellExecute(COLD_URL);
    else execFileSync("/usr/bin/open", [COLD_URL], { stdio: "pipe", timeout: 30_000 });
    const root = await waitFor(() => {
      const roots = applicationRoots(executable);
      if (roots.length > 1) throw new Error(`cold URL launched ${roots.length} packaged application roots`);
      return roots[0] ?? null;
    }, 30_000, "one OS-activated packaged application process");
    const snapshot = await waitFor(() => {
      const value = axWindowSnapshot(root.pid);
      if (value.windowCount > 1) throw new Error(`cold URL opened ${value.windowCount} QDevBot windows`);
      return value.windowCount === 1
        && /QDevBot Desktop/i.test(value.text)
        && /not found|unavailable|could not be opened|unable to open|safe state/i.test(value.text)
        ? value
        : null;
    }, 60_000, "one branded QDevBot cold-launch window in the safe not-found state");

    expect(applicationRoots(executable)).toHaveLength(1);
    expect(snapshot.windowCount).toBe(1);
    expect(snapshot.text).toMatch(/not found|unavailable|could not be opened|unable to open|safe state/i);
    expect(snapshot.text).not.toMatch(/Code - OSS|Welcome to Code|Explorer|Command Palette/i);
    expect(snapshot.text).not.toContain("missing-cold-project");
    expect(snapshot.text).not.toContain("missing-cold-experiment");
    expect(snapshot.text).not.toContain("missing-cold-session");
    await testInfo.attach("cold-native-url-evidence.json", {
      body: Buffer.from(`${JSON.stringify({
        disposableSession: disposable,
        executable,
        invokedCommand: process.platform === "win32" ? ["ShellExecute", COLD_URL] : ["/usr/bin/open", COLD_URL],
        invokedAtUnixMs,
        observedApplicationPid: root.pid,
        observedWindowCount: snapshot.windowCount,
        brandedSafeStateObserved: true,
      }, null, 2)}\n`),
      contentType: "application/json",
    });
  } finally {
    await stopDisposablePackage(executable);
  }
  expect(packagedProcesses(executable)).toEqual([]);
});
