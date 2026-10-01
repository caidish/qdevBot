import { afterEach, describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { captureFrozenStationExecutionPayload, writeKernelSpec } from "../../src/desktop/local-runtime-driver.js";
import { resolveSelectedPythonLayout } from "../../src/desktop/runtime-environment-service.js";
import { DesktopProjectStore } from "../../src/desktop/project-store.js";
import { DesktopStationRegistry } from "../../src/desktop/station-registry.js";
import { simulatedStationControlDescriptor } from "../../src/desktop/simulated-station-provider.js";
import { suitePython } from "./suite-python.js";

/**
 * C-x.1: the control kernel proves for itself that it runs on the interpreter
 * the launcher chose — the executable the kernel spec names, and the
 * environment its launch context was probed from — and refuses otherwise.
 * The check is exercised with real interpreters: the chosen one passes, and
 * the same bootstrap run by a different interpreter (the venv's base Python)
 * or carrying a different expected hash is refused.
 */

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function runCheck(pythonPath: string, block: string): { status: number | null; stderr: string } {
  const result = spawnSync(pythonPath, ["-I", "-S", "-B", "-c", ["import hashlib, json, os, pathlib, sys", block].join("\n")], {
    encoding: "utf8",
    timeout: 30_000,
  });
  return { status: result.status, stderr: result.stderr };
}

describe.skipIf(!existsSync(suitePython()))("control kernel interpreter self-check (C-x.1)", () => {
  it("passes on the interpreter the launcher chose and refuses any other", () => {
    const root = mkdtempSync(join(tmpdir(), "qdevbot-cx1-interpreter-"));
    roots.push(root);
    const pythonPath = suitePython();
    const environmentRoot = resolveSelectedPythonLayout(pythonPath).prefixRealPath;
    const projectPath = join(root, "project");
    DesktopProjectStore.create(projectPath, "Interpreter self-check");
    const registry = new DesktopStationRegistry(join(root, "stations"));
    const station = registry.createSimulated(simulatedStationControlDescriptor(), "ready");
    const snapshot = registry.snapshot(projectPath, station.stationId, {
      interpreter: pythonPath,
      dependencies: [],
      endpoint: { url: "managed://instrmcp", transport: "stdio", local: true },
    });
    writeKernelSpec(
      join(root, "jupyter-path"),
      "qdevbot-interpreter-check",
      pythonPath,
      "control",
      [],
      snapshot,
      captureFrozenStationExecutionPayload(snapshot),
      "a".repeat(32),
      join(root, "status.json"),
      join(root, "qcodes.db"),
      join(root, "observability.json"),
      join(root, "consent.json"),
      {},
      environmentRoot,
    );
    const startup = readFileSync(join(root, "jupyter-path", "kernels", "qdevbot-interpreter-check", "qdevbot_startup.py"), "utf8");
    const start = startup.indexOf("__qdb_launch_interpreter = ");
    const end = startup.indexOf("__qdb_environment_root = ");
    expect(start, "the bootstrap carries the launcher's interpreter identity").toBeGreaterThan(0);
    expect(end).toBeGreaterThan(start);
    const block = startup.slice(start, end);

    expect(runCheck(pythonPath, block)).toEqual({ status: 0, stderr: "" });

    const baseInterpreter = spawnSync(pythonPath, ["-I", "-S", "-B", "-c", "import sys; print(sys._base_executable)"], {
      encoding: "utf8",
      timeout: 30_000,
    }).stdout.trim();
    expect(existsSync(baseInterpreter)).toBe(true);
    const foreign = runCheck(baseInterpreter, block);
    expect(foreign.status).not.toBe(0);
    expect(foreign.stderr).toMatch(/Control kernel Python (?:is not the interpreter the launcher chose|does not run in the environment its launch context came from)/);

    const tamperedBlock = block.replace(/(executableSha256\\?"\s*:\s*\\?")[a-f0-9]{64}/, `$1${"0".repeat(64)}`);
    expect(tamperedBlock).not.toBe(block);
    const tampered = runCheck(pythonPath, tamperedBlock);
    expect(tampered.status).not.toBe(0);
    expect(tampered.stderr).toContain("Control kernel Python is not the interpreter the launcher chose");
  });
});
