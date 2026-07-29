import { chmodSync, mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { DesktopRuntimeEnvironmentService } from "../../src/desktop/runtime-environment-service.js";

function makeEnvironment(root: string, name: string): string {
  const path = join(root, name);
  mkdirSync(join(path, "bin"), { recursive: true });
  writeFileSync(join(path, "bin", "python"), "#!/bin/sh\n", "utf8");
  chmodSync(join(path, "bin", "python"), 0o700);
  return path;
}

function compatibleProbe() {
  return {
    pythonVersion: "3.13.5",
    packages: {
      ipykernel: "6.30.0",
      instrmcp: "2.3.5",
      jupyterlab: "4.5.6",
      qcodes: "0.56.0",
    },
  };
}

describe("DesktopRuntimeEnvironmentService", () => {
  it("discovers managed, Conda, and venv candidates and reports exact compatibility", () => {
    const root = mkdtempSync(join(tmpdir(), "qdevbot-runtime-env-"));
    const conda = makeEnvironment(root, "conda-env");
    const venv = makeEnvironment(root, "venv");
    const service = new DesktopRuntimeEnvironmentService({
      configDirectory: join(root, "config"),
      managedEnvironmentPath: join(root, "managed-missing"),
      processEnvironment: { CONDA_PREFIX: conda, VIRTUAL_ENV: venv },
      condaEnvironmentRunner: () => [conda],
      probeRunner: compatibleProbe,
    });

    expect(service.list()).toEqual(expect.arrayContaining([
      expect.objectContaining({ kind: "conda", path: conda, status: "ready", versions: { qcodes: "0.56.0", instrmcp: "2.3.5", jupyterlab: "4.5.6", ipykernel: "6.30.0", python: "3.13.5" } }),
      expect.objectContaining({ kind: "venv", path: venv, status: "ready" }),
      expect.objectContaining({ kind: "managed", status: "missing", issues: ["Python executable is missing."] }),
    ]));
  });

  it("persists only a ready explicit selection with private permissions", () => {
    const root = mkdtempSync(join(tmpdir(), "qdevbot-runtime-env-"));
    const conda = makeEnvironment(root, "conda-env");
    const service = new DesktopRuntimeEnvironmentService({
      configDirectory: join(root, "config"),
      managedEnvironmentPath: join(root, "managed"),
      processEnvironment: {},
      condaEnvironmentRunner: () => [],
      probeRunner: compatibleProbe,
    });

    expect(service.select("conda", conda)).toMatchObject({ selected: true, status: "ready", path: conda });
    expect(statSync(service.selectionPath).mode & 0o777).toBe(0o600);
    expect(JSON.parse(readFileSync(service.selectionPath, "utf8"))).toEqual({
      schemaVersion: 1,
      selected: { kind: "conda", path: conda },
    });
    expect(service.getSelectedPythonPath()).toBe(join(conda, "bin", "python"));
  });

  it("blocks incompatible selection and surfaces all missing runtime packages", () => {
    const root = mkdtempSync(join(tmpdir(), "qdevbot-runtime-env-"));
    const venv = makeEnvironment(root, "venv");
    const service = new DesktopRuntimeEnvironmentService({
      configDirectory: join(root, "config"),
      managedEnvironmentPath: join(root, "managed"),
      processEnvironment: {},
      condaEnvironmentRunner: () => [],
      probeRunner: vi.fn(() => ({
        pythonVersion: "3.10.9",
        packages: { ipykernel: null, instrmcp: null, jupyterlab: "4.1.0", qcodes: null },
      })),
    });

    const probed = service.probe("venv", venv);
    expect(probed.status).toBe("incompatible");
    expect(probed.issues).toEqual(expect.arrayContaining([
      "ipykernel is not installed.",
      "instrmcp is not installed.",
      "qcodes is not installed.",
      "Python 3.11 or newer is required.",
      "JupyterLab 4.2 or newer is required.",
    ]));
    expect(() => service.select("venv", venv)).toThrow(/not ready/i);
  });

  it("fails closed on a corrupted persisted selection", () => {
    const root = mkdtempSync(join(tmpdir(), "qdevbot-runtime-env-"));
    const config = join(root, "config");
    mkdirSync(config);
    writeFileSync(join(config, "desktop-runtime.json"), JSON.stringify({ schemaVersion: 99, selected: { kind: "conda", path: "relative" } }), "utf8");
    const service = new DesktopRuntimeEnvironmentService({
      configDirectory: config,
      managedEnvironmentPath: join(root, "managed"),
      processEnvironment: {},
      condaEnvironmentRunner: () => [],
      probeRunner: compatibleProbe,
    });

    expect(() => service.getSelected()).toThrow(/selection is invalid/i);
  });
});
