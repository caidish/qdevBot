import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import {
  windowsAccessibilitySnapshot,
  windowsCurrentUserSid,
  windowsFrameworkAssemblyPath,
  windowsProcessPerformanceTable,
  windowsProcessSecurityInventory,
  windowsProcessTable,
} from "../desktop-release/support/windows-shell.js";
import { windowsNotificationCenterIsOpen } from "../desktop-release/support/windows-notification-center.js";

const roots: string[] = [];

function compile(source: string, references: string[]): string {
  const systemRoot = process.env.SystemRoot ?? process.env.WINDIR;
  if (!systemRoot) throw new Error("SystemRoot is required for the Windows helper compile contract.");
  const compiler = [
    join(systemRoot, "Microsoft.NET", "Framework64", "v4.0.30319", "csc.exe"),
    join(systemRoot, "Microsoft.NET", "Framework", "v4.0.30319", "csc.exe"),
  ].find(existsSync);
  if (!compiler) throw new Error("The in-box C# compiler is unavailable.");
  const root = mkdtempSync(join(tmpdir(), "qdevbot-windows-release-helper-test-"));
  roots.push(root);
  const output = join(root, "helper.exe");
  execFileSync(compiler, [
    "/nologo", "/optimize+", "/target:exe", "/platform:x64",
    ...references.map((reference) => `/reference:${reference.startsWith("UIAutomation")
      ? windowsFrameworkAssemblyPath(reference)
      : reference}`),
    `/out:${output}`,
    source,
  ], { encoding: "utf8", stdio: "pipe", timeout: 60_000 });
  return output;
}

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe("Windows packaged release evidence helpers", () => {
  it("runs packaged gates against the installer-owned application and manifest", () => {
    const source = readFileSync(new URL("../../.github/workflows/desktop-windows-packaged.yml", import.meta.url), "utf8");
    expect(source).toContain("$app = Join-Path $installRoot 'VSCode-win32-x64'");
    expect(source).toContain("$manifest = Join-Path $installRoot 'PACKAGE-windows-x64.json'");
    expect(source).not.toContain("QDEVBOT_DESKTOP_PACKAGE_MANIFEST=$PWD");
  });

  it("routes registered Windows dispatches into reusable packaged gates without job-wide secrets", () => {
    const packaged = readFileSync(new URL("../../.github/workflows/desktop-windows-packaged.yml", import.meta.url), "utf8");
    const registered = readFileSync(new URL("../../.github/workflows/desktop-windows.yml", import.meta.url), "utf8");
    expect(packaged).toContain("workflow_call:");
    expect(registered).toContain("uses: ./.github/workflows/desktop-windows-packaged.yml");
    expect(registered).toContain("secrets: inherit");

    const jobEnvironment = packaged.slice(packaged.indexOf("    env:"), packaged.indexOf("    steps:"));
    expect(jobEnvironment).not.toMatch(/OPENAI_API_KEY|PFX_PASSWORD|PFX_BASE64|TIMESTAMP_URL/);
    expect(packaged).toMatch(/name: Build managed runtime and signed installer[\s\S]*?QDEVBOT_AUTHENTICODE_PFX_PASSWORD:[\s\S]*?QDEVBOT_AUTHENTICODE_TIMESTAMP_URL:/);
    expect(packaged).toMatch(/name: Execute cumulative packaged release gate[\s\S]*?OPENAI_API_KEY:/);
  });

  it("compiles both native x64 evidence readers with only in-box framework assemblies", () => {
    const environmentSource = fileURLToPath(new URL("../desktop-release/support/windows-process-environment.cs", import.meta.url));
    const frameSource = fileURLToPath(new URL("../desktop-release/support/windows-native-first-frame.cs", import.meta.url));
    if (process.platform !== "win32") {
      expect(readFileSync(environmentSource, "utf8")).toContain("NtQueryInformationProcess");
      expect(readFileSync(frameSource, "utf8")).toContain("DwmFlush");
      expect(readFileSync(frameSource, "utf8")).toContain("PrintWindow");
      expect(readFileSync(new URL("../desktop-release/support/windows-native-first-frame.ts", import.meta.url), "utf8"))
        .toContain("windowsFrameworkAssemblyPath");
      expect(readFileSync(new URL("../desktop-release/support/windows-shell.ts", import.meta.url), "utf8"))
        .toContain("$snapshot = @($rows | ForEach-Object { $_ })");
      return;
    }
    expect(existsSync(compile(environmentSource, ["System.Web.Extensions.dll"]))).toBe(true);
    expect(existsSync(compile(frameSource, [
      "System.Drawing.dll", "System.Web.Extensions.dll", "UIAutomationClient.dll", "UIAutomationTypes.dll",
    ]))).toBe(true);
  });

  it("reads the real Windows process, environment, performance, accessibility, SID, and notification-host boundaries", () => {
    if (process.platform !== "win32") {
      const source = readFileSync(new URL("../desktop-release/support/windows-shell.ts", import.meta.url), "utf8");
      expect(source).toContain("Win32_PerfFormattedData_PerfProc_Process");
      expect(source).toContain("windowsProcessSecurityInventory");
      expect(source).toContain("$observerPid = [int]$PID");
      expect(source).toContain("const retryRows = rows.filter");
      expect(source).toContain("UIAutomationClient");
      return;
    }
    expect(windowsCurrentUserSid()).toMatch(/^S-1-/);
    expect(windowsProcessTable().some((row) => row.pid === process.pid)).toBe(true);
    expect(windowsProcessPerformanceTable().some((row) => row.pid === process.pid)).toBe(true);
    const security = windowsProcessSecurityInventory(process.pid);
    expect(security.some((row) => row.pid === process.pid
      && row.environment.split("\0").some((entry) => /^SystemRoot=/i.test(entry)))).toBe(true);
    expect(windowsAccessibilitySnapshot(process.pid)).toEqual([]);
    expect(typeof windowsNotificationCenterIsOpen()).toBe("boolean");
  });
});
