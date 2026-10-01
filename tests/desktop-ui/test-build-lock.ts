import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import fs, { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  __testUtils,
  acquireDesktopBuildLock,
  processStartTime,
  withDesktopBuildLock,
} from "../../desktop/shell/build-lock.mjs";

const CONTENDER = fileURLToPath(new URL("./fixtures/build-lock-contender.mjs", import.meta.url));
const roots: string[] = [];
const children: ChildProcess[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  syncBuiltinESMExports();
  for (const child of children.splice(0)) {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill();
      await once(child, "exit");
    }
  }
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function cacheFixture() {
  const root = mkdtempSync(join(tmpdir(), "qdb-build-lock-"));
  roots.push(root);
  const cacheDir = join(root, "cache");
  return { root, cacheDir, lockPath: `${cacheDir}.build.lock` };
}

function writeLock(lockPath: string, record: Record<string, unknown>): void {
  writeFileSync(lockPath, `${JSON.stringify({
    schemaVersion: 1,
    nonce: "d".repeat(32),
    startedAt: new Date().toISOString(),
    ...record,
  })}\n`);
}

describe("desktop build lock ownership", () => {
  it("records the owner's PID, process start time and a random nonce beside (not inside) the cache", () => {
    const { cacheDir, lockPath } = cacheFixture();
    const lock = acquireDesktopBuildLock(cacheDir, "test");
    try {
      const record = JSON.parse(readFileSync(lockPath, "utf8"));
      expect(record.pid).toBe(process.pid);
      expect(record.nonce).toMatch(/^[a-f0-9]{32}$/);
      expect(record.processStartTime).toBe(processStartTime(process.pid));
      expect(existsSync(cacheDir), "taking the lock must not create the cache directory").toBe(false);
      expect(lock.owns()).toBe(true);
    } finally {
      lock.release();
    }
    expect(existsSync(lockPath)).toBe(false);
  });

  it("reclaims a lock whose PID is alive but belongs to a different process start (PID reuse)", () => {
    const { cacheDir, lockPath } = cacheFixture();
    writeLock(lockPath, { pid: process.pid, processStartTime: "1" });
    const lock = acquireDesktopBuildLock(cacheDir, "after-pid-reuse");
    try {
      expect(JSON.parse(readFileSync(lockPath, "utf8")).operation).toBe("after-pid-reuse");
    } finally {
      lock.release();
    }
  });

  it("never displaces a live owner identified by PID and start time, and reclaims it once that process is gone", async () => {
    const { cacheDir, lockPath } = cacheFixture();
    const owner = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
    children.push(owner);
    const ownerStart = processStartTime(owner.pid!);
    expect(ownerStart).toEqual(expect.any(String));
    writeLock(lockPath, { pid: owner.pid, processStartTime: ownerStart });

    expect(() => acquireDesktopBuildLock(cacheDir, "contender")).toThrow(/already running \(PID \d+/i);
    expect(JSON.parse(readFileSync(lockPath, "utf8")).pid).toBe(owner.pid);

    owner.kill();
    await once(owner, "exit");
    const lock = acquireDesktopBuildLock(cacheDir, "after-owner-exit");
    lock.release();
  });

  it("treats a live owner whose start time cannot be inspected as live and never reclaims it", async () => {
    const { cacheDir, lockPath } = cacheFixture();
    const owner = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
    children.push(owner);
    // The recorded start time would not match, so only "unknown means live" protects this owner.
    writeLock(lockPath, { pid: owner.pid, processStartTime: "1" });
    const before = readFileSync(lockPath, "utf8");
    const inspected: number[] = [];

    expect(() => acquireDesktopBuildLock(cacheDir, "contender", {
      inspectStartTime: (pid: number) => { inspected.push(pid); return undefined; },
    })).toThrow(/already running \(PID \d+/i);

    expect(inspected).toEqual([owner.pid]);
    expect(readFileSync(lockPath, "utf8")).toBe(before);
    owner.kill();
    await once(owner, "exit");
  });

  describe.runIf(process.platform === "win32")("Windows start-time probe", () => {
    const shadowGetProcessWithInaccessibleStartTime = [
      "function Get-Process { [CmdletBinding()] param([int]$Id)",
      "$o = [pscustomobject]@{ Id = $Id }",
      "$o | Add-Member -MemberType ScriptProperty -Name StartTime -Value { throw 'Access is denied' }",
      "$o }",
    ].join("\n");

    it("reports a confirmed live start time and a confirmed absence", () => {
      expect(__testUtils.probeWindowsStartTime(__testUtils.windowsStartTimeScript(process.pid))).toMatch(/^\d+$/);
      expect(__testUtils.probeWindowsStartTime(__testUtils.windowsStartTimeScript(2_147_483_647))).toBeNull();
    });

    it.each([
      ["StartTime is inaccessible and the CIM fallback reports an error and returns nothing", [
        shadowGetProcessWithInaccessibleStartTime,
        "function Get-CimInstance { [CmdletBinding()] param([Parameter(Position = 0)][string]$ClassName, [string]$Filter) Write-Error 'simulated WMI failure' }",
      ]],
      ["StartTime is inaccessible and the CIM fallback throws", [
        shadowGetProcessWithInaccessibleStartTime,
        "function Get-CimInstance { [CmdletBinding()] param([Parameter(Position = 0)][string]$ClassName, [string]$Filter) throw 'simulated WMI outage' }",
      ]],
      ["the process lookup fails for a reason other than not-found", [
        "function Get-Process { [CmdletBinding()] param([int]$Id) Write-Error -Message 'simulated access failure' -Category PermissionDenied }",
      ]],
    ])("answers unknown (never absent) when %s", (_label, preamble) => {
      const script = `${preamble.join("\n")}\n${__testUtils.windowsStartTimeScript(process.pid)}`;
      expect(__testUtils.probeWindowsStartTime(script)).toBeUndefined();
    });
  });

  it("does not let a contender that judged the lock stale remove a lock acquired after that judgement", () => {
    const { cacheDir, lockPath } = cacheFixture();
    writeLock(lockPath, { pid: 2_147_483_647 });
    let contender: { owns(): boolean; release(): void } | null = null;
    let contenderError: unknown = null;
    let injected = false;
    const realUnlink = fs.unlinkSync;
    // The classic race: A decides the lock is stale; before A's unlink lands,
    // B also recovers it and acquires. A's unlink must not remove B's lock.
    vi.spyOn(fs, "unlinkSync").mockImplementation((path: fs.PathLike) => {
      if (!injected && String(path) === lockPath) {
        injected = true;
        try {
          contender = acquireDesktopBuildLock(cacheDir, "contender-b");
        } catch (error) {
          contenderError = error;
        }
      }
      return realUnlink(path);
    });
    syncBuiltinESMExports();

    let first: { owns(): boolean; release(): void } | null = null;
    let firstError: unknown = null;
    try {
      first = acquireDesktopBuildLock(cacheDir, "contender-a");
    } catch (error) {
      firstError = error;
    }
    vi.restoreAllMocks();
    syncBuiltinESMExports();

    expect(injected).toBe(true);
    const holders = [first, contender].filter(Boolean) as Array<{ owns(): boolean; release(): void }>;
    expect(holders, `A: ${String(firstError)} B: ${String(contenderError)}`).toHaveLength(1);
    expect(holders[0].owns()).toBe(true);
    holders[0].release();
  });

  it("fails closed on a reclaim mutex abandoned by a dead process, naming the file and leaving everything in place", () => {
    const { cacheDir, lockPath } = cacheFixture();
    writeLock(lockPath, { pid: 2_147_483_647 });
    const mutexPath = `${lockPath}.reclaim`;
    writeFileSync(mutexPath, `${JSON.stringify({
      schemaVersion: 1,
      pid: 2_147_483_646,
      nonce: "e".repeat(32),
      startedAt: "2026-10-01T00:00:00.000Z",
      operation: "reclaim",
    })}\n`);
    const lockBefore = readFileSync(lockPath, "utf8");
    const mutexBefore = readFileSync(mutexPath, "utf8");

    let message = "";
    try {
      acquireDesktopBuildLock(cacheDir, "after-abandoned-recovery");
    } catch (error) {
      message = String((error as Error).message);
    }

    expect(message).toMatch(/recovery was abandoned/);
    expect(message).toContain(mutexPath);
    expect(message).toContain("PID 2147483646");
    expect(message).toMatch(/then delete .* and retry/);
    expect(readFileSync(lockPath, "utf8")).toBe(lockBefore);
    expect(readFileSync(mutexPath, "utf8")).toBe(mutexBefore);

    // The documented manual action clears it.
    rmSync(mutexPath);
    const lock = acquireDesktopBuildLock(cacheDir, "after-manual-cleanup");
    expect(lock.owns()).toBe(true);
    lock.release();
  });

  it("returns a working handle when the private record cannot be removed after the lock was published", () => {
    const { root, cacheDir, lockPath } = cacheFixture();
    const realUnlink = fs.unlinkSync;
    vi.spyOn(fs, "unlinkSync").mockImplementation((path: fs.PathLike) => {
      if (String(path).startsWith(`${lockPath}.`) && String(path).endsWith(".tmp")) {
        throw Object.assign(new Error(`EPERM: simulated scanner hold, unlink '${String(path)}'`), { code: "EPERM" });
      }
      return realUnlink(path);
    });
    syncBuiltinESMExports();
    let lock: ReturnType<typeof acquireDesktopBuildLock> | undefined;
    try {
      lock = acquireDesktopBuildLock(cacheDir, "published");
      expect(lock.owns()).toBe(true);
      expect(JSON.parse(readFileSync(lockPath, "utf8")).operation).toBe("published");
    } finally {
      lock?.release();
      vi.restoreAllMocks();
      syncBuiltinESMExports();
    }
    expect(existsSync(lockPath), "release must still remove the published lock").toBe(false);
    expect(readdirSync(root).filter((name) => name.endsWith(".tmp")).length).toBeLessThanOrEqual(1);
  });

  it("returns a working handle when the published lock's metadata cannot be read right after the link", () => {
    const { cacheDir, lockPath } = cacheFixture();
    const realLstat = fs.lstatSync;
    let armed = true;
    let refused = 0;
    vi.spyOn(fs, "lstatSync").mockImplementation(((path: fs.PathLike, options?: fs.StatSyncOptions) => {
      if (armed && String(path) === lockPath) {
        refused += 1;
        throw Object.assign(new Error(`EIO: simulated metadata failure, lstat '${String(path)}'`), { code: "EIO" });
      }
      return realLstat(path, options as never);
    }) as typeof fs.lstatSync);
    syncBuiltinESMExports();
    let lock: ReturnType<typeof acquireDesktopBuildLock> | undefined;
    let failure: unknown = null;
    try {
      lock = acquireDesktopBuildLock(cacheDir, "published");
    } catch (error) {
      failure = error;
    } finally {
      armed = false;
      vi.restoreAllMocks();
      syncBuiltinESMExports();
    }
    expect(failure, "publication must not report failure for a lock it now owns").toBeNull();
    expect(refused, "no metadata read of the published lock is needed").toBe(0);
    expect(lock!.owns()).toBe(true);
    lock!.release();
    expect(existsSync(lockPath)).toBe(false);
  });

  it("keeps ownership when a release fails, retries transient errors, and lets a later release succeed", () => {
    const { cacheDir, lockPath } = cacheFixture();
    const realUnlink = fs.unlinkSync;
    let failures = Number.POSITIVE_INFINITY;
    let attempts = 0;
    vi.spyOn(fs, "unlinkSync").mockImplementation((path: fs.PathLike) => {
      if (String(path) === lockPath && failures > 0) {
        attempts += 1;
        failures -= 1;
        throw Object.assign(new Error(`EBUSY: simulated scanner hold, unlink '${String(path)}'`), { code: "EBUSY" });
      }
      return realUnlink(path);
    });
    syncBuiltinESMExports();
    try {
      const lock = acquireDesktopBuildLock(cacheDir, "first");
      // A hold that outlasts the bounded retries: the release fails and says so.
      expect(() => lock.release()).toThrow(/could not be released \(EBUSY\) after \d+ attempt/);
      expect(attempts).toBeGreaterThan(1);
      expect(existsSync(lockPath)).toBe(true);
      expect(lock.owns(), "a failed release must not give up ownership").toBe(true);

      // The hold clears: the same handle's release now succeeds.
      failures = 0;
      lock.release();
      expect(existsSync(lockPath)).toBe(false);
      expect(lock.owns()).toBe(false);

      // A transient hold shorter than the bound is absorbed by one release.
      const second = acquireDesktopBuildLock(cacheDir, "second");
      failures = 2;
      attempts = 0;
      second.release();
      expect(attempts).toBe(2);
      expect(existsSync(lockPath)).toBe(false);

      // The surviving process can build again; it is not "already running".
      acquireDesktopBuildLock(cacheDir, "third").release();
    } finally {
      vi.restoreAllMocks();
      syncBuiltinESMExports();
    }
  });

  it("refuses a filesystem without hard links instead of publishing a record non-atomically", () => {
    const { root, cacheDir, lockPath } = cacheFixture();
    const realLink = fs.linkSync;
    vi.spyOn(fs, "linkSync").mockImplementation((existing: fs.PathLike, created: fs.PathLike) => {
      if (String(created) === lockPath) throw Object.assign(new Error("ENOTSUP: simulated filesystem without hard links"), { code: "ENOTSUP" });
      return realLink(existing, created);
    });
    syncBuiltinESMExports();
    try {
      expect(() => acquireDesktopBuildLock(cacheDir, "no-hard-links")).toThrow(/cannot be published atomically.*hard links/);
    } finally {
      vi.restoreAllMocks();
      syncBuiltinESMExports();
    }
    expect(existsSync(lockPath)).toBe(false);
    expect(readdirSync(root).filter((name) => name.endsWith(".tmp"))).toEqual([]);
  });

  it.each(["EPERM", "EACCES", "EBUSY"])("fails closed on a denied hard link (%s) and points at permissions and security software, not the filesystem", (code) => {
    const { root, cacheDir, lockPath } = cacheFixture();
    const realLink = fs.linkSync;
    vi.spyOn(fs, "linkSync").mockImplementation((existing: fs.PathLike, created: fs.PathLike) => {
      if (String(created) === lockPath) throw Object.assign(new Error(`${code}: simulated denial`), { code });
      return realLink(existing, created);
    });
    syncBuiltinESMExports();
    let message = "";
    try {
      acquireDesktopBuildLock(cacheDir, "denied");
    } catch (error) {
      message = String((error as Error).message);
    } finally {
      vi.restoreAllMocks();
      syncBuiltinESMExports();
    }
    expect(message).toContain(`(${code}: hard-link creation was denied)`);
    expect(message).toMatch(/permissions.*security software/);
    expect(message).not.toMatch(/does not support hard links|hard links unavailable/);
    expect(existsSync(lockPath)).toBe(false);
    expect(readdirSync(root).filter((name) => name.endsWith(".tmp"))).toEqual([]);
  });

  it("retries when the lock disappears between the exclusive create and the read (ENOENT is a retry)", () => {
    const { cacheDir, lockPath } = cacheFixture();
    writeLock(lockPath, { pid: process.pid });
    const realLstat = fs.lstatSync;
    let removed = false;
    vi.spyOn(fs, "lstatSync").mockImplementation(((path: fs.PathLike, options?: fs.StatSyncOptions) => {
      if (!removed && String(path) === lockPath) {
        removed = true;
        rmSync(lockPath);
      }
      return realLstat(path, options as never);
    }) as typeof fs.lstatSync);
    syncBuiltinESMExports();
    const lock = acquireDesktopBuildLock(cacheDir, "after-release");
    vi.restoreAllMocks();
    syncBuiltinESMExports();
    expect(removed).toBe(true);
    expect(lock.owns()).toBe(true);
    lock.release();
  });

  it("lets two processes race on a stale lock without both holding it", async () => {
    const { root, cacheDir, lockPath } = cacheFixture();
    writeLock(lockPath, { pid: 2_147_483_647 });
    const logPath = join(root, "holders.log");
    const racers = Array.from({ length: 4 }, () => {
      const child = spawn(process.execPath, [CONTENDER, cacheDir, logPath, "400"], { stdio: ["ignore", "ignore", "pipe"] });
      children.push(child);
      let stderr = "";
      child.stderr!.on("data", (chunk) => { stderr += chunk; });
      return once(child, "exit").then(([code]) => ({ code: code as number, stderr }));
    });
    const results = await Promise.all(racers);
    for (const result of results) expect([0, 2], result.stderr).toContain(result.code);
    const held = existsSync(logPath)
      ? readFileSync(logPath, "utf8").trim().split("\n").map((line) => JSON.parse(line) as { start: number; end: number })
      : [];
    expect(held.length).toBeGreaterThanOrEqual(1);
    expect(held.length).toBe(results.filter((result) => result.code === 0).length);
    const ordered = [...held].sort((left, right) => left.start - right.start);
    for (let index = 1; index < ordered.length; index += 1) {
      expect(ordered[index].start, "two contenders held the lock at the same time").toBeGreaterThanOrEqual(ordered[index - 1].end);
    }
    expect(existsSync(lockPath)).toBe(false);
  });

  it("accepts a held handle for nested work only when it owns the same cache lock", () => {
    const first = cacheFixture();
    const second = cacheFixture();
    const lock = acquireDesktopBuildLock(first.cacheDir, "outer");
    try {
      expect(withDesktopBuildLock(first.cacheDir, "inner", lock, () => "nested")).toBe("nested");
      expect(() => withDesktopBuildLock(second.cacheDir, "inner", lock, () => "wrong")).toThrow(/does not own/);
      expect(() => withDesktopBuildLock(first.cacheDir, "inner", null, () => "second")).toThrow(/already running/i);
    } finally {
      lock.release();
    }
    expect(() => withDesktopBuildLock(first.cacheDir, "inner", lock, () => "released")).toThrow(/does not own/);
  });
});
