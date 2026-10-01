import { afterEach, describe, expect, it } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LocalDesktopRuntimeDriver } from "../../src/desktop/local-runtime-driver.js";
import { writeFakeInterpreter } from "./fake-interpreter.js";

/**
 * The runtime probe is per interpreter (S02) and returns one object carrying
 * the isolated launch context, the Windows DLL directories, the environment
 * root and the scripts directory (S03). These fakes answer the probe with
 * their own directory as the environment and record every probe invocation.
 */

interface KernelRuntimeShape {
  importPaths: string[];
  windowsDllDirectories: string[];
  environmentRoot: string;
  scriptsPath: string;
}

interface ProbeInternals {
  getKernelRuntime(pythonPath: string, dependencies?: readonly string[]): KernelRuntimeShape;
}

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function writeProbeAnsweringInterpreter(directory: string, ledgerPath: string): string {
  mkdirSync(directory, { recursive: true });
  return writeFakeInterpreter(directory, "fake-python", [
    "const fs = require('node:fs');",
    "const code = args[args.indexOf('-c') + 1] ?? '';",
    "if (!code.includes('pywin32_evidence')) process.exit(3);",
    `fs.appendFileSync(${JSON.stringify(ledgerPath)}, __dirname + '\\n');`,
    "process.stdout.write(JSON.stringify(typeof __qdevbotFakeDiscovery === 'undefined'",
    "  ? { prefix: __dirname, scripts: __dirname, pythonVersion: '3.12.12', paths: [__dirname], external: [] }",
    "  : __qdevbotFakeDiscovery) + '\\n');",
  ].join("\n"));
}

function probeCount(ledgerPath: string): number {
  return existsSync(ledgerPath) ? readFileSync(ledgerPath, "utf8").split("\n").filter(Boolean).length : 0;
}

function probeDriver(root: string, pythonPath: string): ProbeInternals {
  return new LocalDesktopRuntimeDriver({ pythonPath, runtimeRoot: join(root, "runtime") }) as unknown as ProbeInternals;
}

describe("per-interpreter kernel runtime probe", () => {
  it("keeps each interpreter's launch context, DLL directories and environment root apart", () => {
    const root = mkdtempSync(join(tmpdir(), "qdevbot-kernel-runtime-two-"));
    roots.push(root);
    const ledgerPath = join(root, "probes.log");
    const first = writeProbeAnsweringInterpreter(join(root, "first-env"), ledgerPath);
    const second = writeProbeAnsweringInterpreter(join(root, "second-env"), ledgerPath);
    const driver = probeDriver(root, first);

    const firstRuntime = driver.getKernelRuntime(first);
    const secondRuntime = driver.getKernelRuntime(second);
    const firstRoot = realpathSync(join(root, "first-env"));
    const secondRoot = realpathSync(join(root, "second-env"));

    expect(firstRuntime.environmentRoot).toBe(firstRoot);
    expect(secondRuntime.environmentRoot).toBe(secondRoot);
    expect(firstRuntime.scriptsPath).toBe(firstRoot);
    expect(firstRuntime.importPaths).toContain(firstRoot);
    expect(firstRuntime.importPaths).not.toContain(secondRoot);
    expect(secondRuntime.importPaths).toContain(secondRoot);
    if (process.platform === "win32") {
      expect(firstRuntime.windowsDllDirectories).toEqual([join(firstRoot, "pywin32_system32")]);
      expect(secondRuntime.windowsDllDirectories).toEqual([join(secondRoot, "pywin32_system32")]);
      expect(firstRuntime.importPaths).toEqual(expect.arrayContaining([
        join(firstRoot, "win32"),
        join(firstRoot, "win32", "lib"),
        join(firstRoot, "Pythonwin"),
      ]));
    } else {
      expect(firstRuntime.windowsDllDirectories).toEqual([]);
    }
  });

  it("reuses a probe on POSIX but re-probes every launch on Windows", () => {
    const root = mkdtempSync(join(tmpdir(), "qdevbot-kernel-runtime-cache-"));
    roots.push(root);
    const ledgerPath = join(root, "probes.log");
    const python = writeProbeAnsweringInterpreter(join(root, "env"), ledgerPath);
    const driver = probeDriver(root, python);

    const first = driver.getKernelRuntime(python);
    first.importPaths.push("mutated by the caller");
    const second = driver.getKernelRuntime(python);

    expect(second.importPaths).not.toContain("mutated by the caller");
    expect(probeCount(ledgerPath)).toBe(process.platform === "win32" ? 2 : 1);
  });

  it("refuses an interpreter path whose environment root changed after validation", () => {
    const root = mkdtempSync(join(tmpdir(), "qdevbot-kernel-runtime-root-change-"));
    roots.push(root);
    const ledgerPath = join(root, "probes.log");
    writeProbeAnsweringInterpreter(join(root, "release-a"), ledgerPath);
    writeProbeAnsweringInterpreter(join(root, "release-b"), ledgerPath);
    const activation = join(root, "active");
    const linkType = process.platform === "win32" ? "junction" : "dir";
    symlinkSync(join(root, "release-a"), activation, linkType);
    const python = join(activation, process.platform === "win32" ? "fake-python.exe" : "fake-python");
    const driver = probeDriver(root, python);

    expect(driver.getKernelRuntime(python).environmentRoot).toBe(realpathSync(join(root, "release-a")));
    unlinkSync(activation);
    symlinkSync(join(root, "release-b"), activation, linkType);

    expect(() => driver.getKernelRuntime(python)).toThrow(
      "Managed Desktop Python environment root changed after validation. Close and reopen the Project.",
    );
    expect(probeCount(ledgerPath)).toBe(2);
  });
});
