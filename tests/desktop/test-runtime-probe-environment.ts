import { describe, expect, it } from "vitest";
import { isolatedExecutablePath, platformSystemEnvironment } from "../../src/desktop/platform-filesystem.js";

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
});
