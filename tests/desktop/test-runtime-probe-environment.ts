import { describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, parse } from "node:path";
import { isolatedExecutablePath, platformSystemEnvironment } from "../../src/desktop/platform-filesystem.js";
import { windowsVenvBaseInterpreter } from "../../src/desktop/runtime-environment-service.js";
import { suitePython } from "./suite-python.js";

/**
 * The runtime probe and the Project server launch build their child
 * environment from these two helpers on every platform. On macOS/Linux they
 * must produce exactly what the Desktop line spelled out by hand
 * (`HOME` plus `<interpreter dir>:/usr/bin:/bin:/usr/sbin:/sbin`), so one code
 * path serves both platforms without changing POSIX behaviour.
 */
describe("runtime probe child environment", () => {
  const windowsEnvironment = {
    SystemRoot: "C:\\Windows",
    ComSpec: "C:\\Windows\\System32\\cmd.exe",
    PATHEXT: ".COM;.EXE",
    TEMP: "C:\\Temp",
    TMP: "C:\\Temp",
    USERPROFILE: "C:\\Users\\researcher",
    PATH: "C:\\Unrelated;C:\\Windows\\System32",
  };

  it("keeps the POSIX probe environment byte-identical to the Desktop line", () => {
    for (const platform of ["darwin", "linux"] as const) {
      expect(platformSystemEnvironment("/Users/researcher", windowsEnvironment, platform)).toEqual({});
      expect(isolatedExecutablePath("/opt/runtime/venv/bin/python", undefined, platform, windowsEnvironment))
        .toBe("/opt/runtime/venv/bin:/usr/bin:/bin:/usr/sbin:/sbin");
      expect(isolatedExecutablePath("/opt/runtime/venv/bin/python", "/opt/runtime/venv/bin", platform, windowsEnvironment))
        .toBe("/opt/runtime/venv/bin:/usr/bin:/bin:/usr/sbin:/sbin");
    }
  });

  it("gives the Windows probe its system variables and no POSIX search path", () => {
    expect(platformSystemEnvironment(undefined, windowsEnvironment, "win32")).toEqual({
      SystemRoot: "C:\\Windows",
      WINDIR: "C:\\Windows",
      ComSpec: "C:\\Windows\\System32\\cmd.exe",
      PATHEXT: ".COM;.EXE",
      TEMP: "C:\\Temp",
      TMP: "C:\\Temp",
      USERPROFILE: "C:\\Users\\researcher",
    });
    const path = isolatedExecutablePath("C:\\runtime\\venv\\Scripts\\python.exe", undefined, "win32", windowsEnvironment);
    expect(path).toBe("C:\\runtime\\venv\\Scripts;C:\\Windows;C:\\Windows\\System32");
    expect(path).not.toContain("/usr/bin");
    expect(path).not.toContain("C:\\Unrelated");
  });

  // CPython's platform.machine() asks WMI first on Windows and falls back to
  // these two variables when WMI does not answer in time.
  it("forwards the Windows processor architecture so Python can name the machine without WMI", () => {
    const environment = {
      ...windowsEnvironment,
      processor_architecture: "x86",
      PROCESSOR_ARCHITEW6432: "AMD64",
      PROCESSOR_IDENTIFIER: "not forwarded",
    };
    expect(platformSystemEnvironment(undefined, environment, "win32")).toEqual({
      SystemRoot: "C:\\Windows",
      WINDIR: "C:\\Windows",
      ComSpec: "C:\\Windows\\System32\\cmd.exe",
      PATHEXT: ".COM;.EXE",
      TEMP: "C:\\Temp",
      TMP: "C:\\Temp",
      USERPROFILE: "C:\\Users\\researcher",
      PROCESSOR_ARCHITECTURE: "x86",
      PROCESSOR_ARCHITEW6432: "AMD64",
    });
    for (const platform of ["darwin", "linux"] as const) {
      expect(platformSystemEnvironment(undefined, environment, platform)).toEqual({});
    }
  });

  it("preserves the Windows shared-data location without inheriting unrelated variables", () => {
    const root = mkdtempSync(join(tmpdir(), "qdevbot-shared-data-environment-"));
    try {
      const environment = { pRoGrAmDaTa: root, UNRELATED_TOKEN: "not-inherited" };
      expect(platformSystemEnvironment(undefined, environment, "win32")).toEqual({ ProgramData: root });
      expect(platformSystemEnvironment(undefined, environment, "darwin")).toEqual({});
      expect(platformSystemEnvironment(undefined, environment, "linux")).toEqual({});
      expect(platformSystemEnvironment(undefined, {}, "win32")).toEqual({});
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  // Opt-in hardware regression: this requires a Windows NVIDIA driver. Both the
  // failing control and the fixed launch use a SUBST drive backed by owned temp
  // storage, never a real drive root. No window is created by D3D11CreateDevice.
  it.skipIf(process.platform !== "win32" || process.env.QDEVBOT_TEST_NVIDIA_LOGS !== "1")(
    "keeps NVIDIA driver logs off the current drive root", () => {
      const subst = join(process.env.SystemRoot!, "System32", "subst.exe");
      const python = windowsVenvBaseInterpreter(suitePython()) ?? suitePython();
      const drive = [..."ZYXWVUTSRQPONMLKJIHGFED"].find((letter) => !existsSync(`${letter}:\\`));
      if (!drive) throw new Error("No free drive letter for the NVIDIA regression.");
      const physicalRoot = parse(tmpdir()).root;
      const rootBefore = readdirSync(physicalRoot).sort();
      const root = mkdtempSync(join(tmpdir(), "qdevbot-nvidia-logs-"));
      const mountedRoot = `${drive}:\\`;
      const script = [
        "import ctypes, json, os, sys",
        "assert os.getcwd().lower() == sys.argv[1].lower()",
        "assert not os.path.exists(os.path.join(os.getcwd(), 'NVIDIA Corporation'))",
        "device, context, level = ctypes.c_void_p(), ctypes.c_void_p(), ctypes.c_uint()",
        "result = ctypes.WinDLL('d3d11.dll').D3D11CreateDevice(None, 1, None, 0, None, 0, 7, ctypes.byref(device), ctypes.byref(level), ctypes.byref(context))",
        "assert result == 0, result",
        "print(json.dumps({'pid': os.getpid(), 'cwd': os.getcwd(), 'hresult': result}))",
      ].join("\n");
      try {
        for (const fixed of [false, true]) {
          const backing = join(root, fixed ? "fixed" : "control");
          const shared = join(backing, "shared-data");
          mkdirSync(shared, { recursive: true });
          writeFileSync(join(backing, "owned.txt"), backing);
          execFileSync(subst, [`${drive}:`, backing], { timeout: 5_000, windowsHide: true });
          try {
            // Prove the mapping before any child can write to its drive root.
            expect(readFileSync(join(mountedRoot, "owned.txt"), "utf8")).toBe(backing);
            const environment = platformSystemEnvironment(root, { ...process.env, ProgramData: shared });
            if (!fixed) delete environment.ProgramData;
            const output = execFileSync(python, ["-I", "-S", "-B", "-c", script, mountedRoot], {
              cwd: mountedRoot, env: environment, encoding: "utf8", timeout: 15_000, windowsHide: true,
            });
            expect(JSON.parse(output)).toMatchObject({ cwd: mountedRoot, hresult: 0 });
            expect(existsSync(join(backing, "NVIDIA Corporation", "umdlogs"))).toBe(!fixed);
            expect(existsSync(join(shared, "NVIDIA Corporation", "umdlogs"))).toBe(fixed);
          } finally {
            execFileSync(subst, [`${drive}:`, "/D"], { timeout: 5_000, windowsHide: true });
          }
        }
      } finally {
        rmSync(root, { recursive: true, force: true });
        expect(readdirSync(physicalRoot).sort()).toEqual(rootBefore);
      }
    }, 45_000,
  );
});
