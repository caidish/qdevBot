import { spawn } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { readIsolatedSupervisorProcess } from "../desktop-release/support/native-app.js";
import { expectSymlinkPlantingRefused, symlinksAllowed } from "./posix-support.js";

const temporaryPaths: string[] = [];

function temporaryDirectory(prefix: string): string {
  const path = mkdtempSync(join(tmpdir(), prefix));
  temporaryPaths.push(path);
  return path;
}

function supervisorRuntime(home: string): string {
  const path = join(home, ".qdevbot", "runtime", "desktop-supervisor");
  mkdirSync(path, { recursive: true, mode: 0o700 });
  return path;
}

afterEach(() => {
  for (const path of temporaryPaths.splice(0)) rmSync(path, { recursive: true, force: true });
});

describe("packaged release supervisor teardown boundary", () => {
  it("refuses a supervisor runtime symlink that escapes the isolated HOME", () => {
    const home = temporaryDirectory("qdevbot-release-home-");
    const outside = temporaryDirectory("qdevbot-release-outside-");
    mkdirSync(join(home, ".qdevbot", "runtime"), { recursive: true, mode: 0o700 });
    const supervisorLink = join(home, ".qdevbot", "runtime", "desktop-supervisor");
    if (!symlinksAllowed(join(home, ".qdevbot", "runtime"))) {
      expectSymlinkPlantingRefused(outside, supervisorLink);
      return;
    }
    symlinkSync(outside, supervisorLink);

    expect(() => readIsolatedSupervisorProcess(home, join(home, "QDevBot Desktop.app"))).toThrow(/never a symlink/i);
  });

  it("refuses a symbolic-link PID attestation", () => {
    const home = temporaryDirectory("qdevbot-release-home-");
    const runtime = supervisorRuntime(home);
    const target = join(home, "outside.pid");
    writeFileSync(target, "1\n", { mode: 0o600 });
    const pidLink = join(runtime, "qdevbot-desktop.pid");
    if (!symlinksAllowed(runtime)) {
      expectSymlinkPlantingRefused(target, pidLink);
      return;
    }
    symlinkSync(target, pidLink);

    expect(() => readIsolatedSupervisorProcess(home, join(home, "QDevBot Desktop.app"))).toThrow(/private regular file/i);
  });

  it("refuses a live current-user PID whose command is not the packaged supervisor", async () => {
    const home = temporaryDirectory("qdevbot-release-home-");
    const runtime = supervisorRuntime(home);
    const app = join(home, "QDevBot Desktop.app");
    mkdirSync(app);
    const child = process.platform === "win32"
      ? spawn(process.execPath, ["-e", "setTimeout(() => {}, 30_000)"], { stdio: "ignore" })
      : spawn("/bin/sleep", ["30"], { stdio: "ignore" });
    await new Promise<void>((resolvePromise, rejectPromise) => {
      child.once("spawn", resolvePromise);
      child.once("error", rejectPromise);
    });
    try {
      writeFileSync(join(runtime, "qdevbot-desktop.pid"), `${child.pid}\n`, { mode: 0o600 });
      chmodSync(join(runtime, "qdevbot-desktop.pid"), 0o600);
      expect(() => readIsolatedSupervisorProcess(home, app)).toThrow(/not the packaged QDevBot Desktop supervisor/i);
    } finally {
      child.kill("SIGTERM");
    }
  });
});
