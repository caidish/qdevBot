import { afterEach, describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, relative } from "node:path";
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
 * The check is exercised with real interpreters: the chosen one passes, also
 * when its path is spelled through 8.3 short names or a directory link, and
 * a different interpreter or a different expected hash is refused.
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

/** The interpreter-check block of a control bootstrap written for `pythonPath`. */
function interpreterCheckBlock(pythonPath: string): string {
  const root = mkdtempSync(join(tmpdir(), "qdevbot-cx1-interpreter-"));
  roots.push(root);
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
  return startup.slice(start, end);
}

function sameRealFile(left: string, right: string): boolean {
  const normalize = (path: string) => {
    const real = realpathSync.native(path);
    return process.platform === "win32" ? real.toLowerCase() : real;
  };
  return normalize(left) === normalize(right);
}

/**
 * A real interpreter other than `pythonPath` to prove the refusal with: the
 * base interpreter behind a venv. Where the base is the same executable file
 * there is no second interpreter to use: a Python that is not a venv (Conda,
 * a plain install), and a venv whose python is a symlink to its base (the
 * usual POSIX layout).
 */
function foreignInterpreter(pythonPath: string): { path: string } | { skip: string } {
  const base = spawnSync(pythonPath, ["-I", "-S", "-B", "-c", "import sys; print(getattr(sys, '_base_executable', sys.executable))"], {
    encoding: "utf8",
    timeout: 30_000,
  }).stdout.trim();
  if (!base || !existsSync(base)) return { skip: "the suite Python reports no existing base interpreter" };
  if (sameRealFile(base, pythonPath)) {
    return {
      skip: "the suite Python's base interpreter is the same executable file (a non-venv Python such as Conda, "
        + "or a venv whose python is a symlink to its base), so there is no second interpreter here; "
        + "refusal of a different interpreter or environment is not exercised in this configuration",
    };
  }
  return { path: base };
}

/** The same file spelled with Windows 8.3 short names, or null where the volume keeps none. */
function shortPathSpelling(pythonPath: string): string | null {
  if (process.platform !== "win32") return null;
  const result = spawnSync(pythonPath, ["-I", "-S", "-B", "-c", [
    "import ctypes, sys",
    "buffer = ctypes.create_unicode_buffer(32768)",
    "length = ctypes.windll.kernel32.GetShortPathNameW(sys.argv[1], buffer, 32768)",
    "print(buffer.value if 0 < length < 32768 else '')",
  ].join("\n"), pythonPath], { encoding: "utf8", timeout: 30_000 });
  const spelled = result.stdout.trim();
  return spelled && spelled.toLowerCase() !== pythonPath.toLowerCase() ? spelled : null;
}

const suite = suitePython();

describe.skipIf(!existsSync(suite))("control kernel interpreter self-check (C-x.1)", () => {
  it("passes on the interpreter the launcher chose", () => {
    expect(runCheck(suite, interpreterCheckBlock(suite))).toEqual({ status: 0, stderr: "" });
  });

  it("refuses a different interpreter", (context) => {
    const foreign = foreignInterpreter(suite);
    if ("skip" in foreign) {
      context.skip(foreign.skip);
      return;
    }
    const result = runCheck(foreign.path, interpreterCheckBlock(suite));
    expect(result.status).not.toBe(0);
    expect(result.stderr).toMatch(/Control kernel Python (?:is not the interpreter the launcher chose|does not run in the environment its launch context came from)/);
  });

  it("refuses the chosen interpreter when the recorded hash differs", () => {
    const block = interpreterCheckBlock(suite);
    const tamperedBlock = block.replace(/(executableSha256\\?"\s*:\s*\\?")[a-f0-9]{64}/, `$1${"0".repeat(64)}`);
    expect(tamperedBlock).not.toBe(block);
    const tampered = runCheck(suite, tamperedBlock);
    expect(tampered.status).not.toBe(0);
    expect(tampered.stderr).toContain("Control kernel Python is not the interpreter the launcher chose");
  });

  it("accepts the chosen interpreter spelled with 8.3 short names, and refuses a different one when a second interpreter exists", (context) => {
    const short = shortPathSpelling(suite);
    if (!short) {
      context.skip("8.3 short names exist only on Windows volumes that generate them");
      return;
    }
    const block = interpreterCheckBlock(short);
    expect(runCheck(short, block)).toEqual({ status: 0, stderr: "" });
    expect(runCheck(suite, block)).toEqual({ status: 0, stderr: "" });
    const foreign = foreignInterpreter(suite);
    if ("path" in foreign) {
      const result = runCheck(foreign.path, block);
      expect(result.status).not.toBe(0);
      expect(result.stderr).toMatch(/Control kernel Python (?:is not the interpreter the launcher chose|does not run in the environment its launch context came from)/);
    }
  });

  it("accepts the chosen interpreter reached through a directory link, and refuses a different one when a second interpreter exists", () => {
    const environmentRoot = resolveSelectedPythonLayout(suite).declaredRootRealPath;
    const link = join(mkdtempSync(join(tmpdir(), "qdevbot-cx1-link-")), "linked-environment");
    roots.push(join(link, ".."));
    symlinkSync(environmentRoot, link, process.platform === "win32" ? "junction" : "dir");
    // Keep the selected invocation file itself: a venv's python is often a
    // symlink to its base interpreter outside the environment, so resolving it
    // would point the linked path at the base interpreter instead.
    const invocation = join(realpathSync(dirname(suite)), basename(suite));
    const linked = join(link, relative(environmentRoot, invocation));
    expect(existsSync(linked)).toBe(true);
    const block = interpreterCheckBlock(linked);
    expect(runCheck(linked, block)).toEqual({ status: 0, stderr: "" });
    expect(runCheck(suite, block)).toEqual({ status: 0, stderr: "" });
    const foreign = foreignInterpreter(suite);
    if ("path" in foreign) {
      const result = runCheck(foreign.path, block);
      expect(result.status).not.toBe(0);
      expect(result.stderr).toMatch(/Control kernel Python (?:is not the interpreter the launcher chose|does not run in the environment its launch context came from)/);
    }
  });
});
