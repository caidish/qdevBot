import { delimiter, win32 } from "node:path";
import { describe, expect, it } from "vitest";
import { desktopSupervisorEndpoint as serverEndpoint } from "../../src/desktop/supervisor-server.js";
import { pythonForEnvironment } from "../../src/desktop/runtime-environment-service.js";
import { desktopSupervisorEndpoint as bridgeEndpoint } from "../../desktop/extension/src/supervisor-bridge.js";
import { __nativeRuntime } from "../../desktop/shell/prepare-native.mjs";
import { packageWindows } from "../../desktop/shell/package-macos.mjs";
import { resolveOpenCommand } from "../../src/tui/workspace.js";
import { isolatedExecutablePath, platformSystemEnvironment } from "../../src/desktop/platform-filesystem.js";

describe("Windows Desktop platform boundaries", () => {
  it("uses one deterministic Windows named-pipe endpoint in the server and extension", () => {
    const runtimeDirectory = "C:\\Users\\tester\\.qdevbot\\runtime\\desktop-supervisor";
    const endpoint = serverEndpoint(runtimeDirectory, "win32");

    expect(endpoint).toMatch(/^\\\\\.\\pipe\\qdevbot-desktop-[a-f0-9]{24}$/);
    expect(bridgeEndpoint(runtimeDirectory, "win32")).toBe(endpoint);
  });

  it("resolves the existing Python environment layouts used on Windows", () => {
    const root = "C:\\QDevBot\\runtime";

    expect(pythonForEnvironment(root, "managed", "win32")).toBe(win32.join(root, "venv", "Scripts", "python.exe"));
    expect(pythonForEnvironment(root, "venv", "win32")).toBe(win32.join(root, "Scripts", "python.exe"));
    expect(pythonForEnvironment(root, "conda", "win32")).toBe(win32.join(root, "python.exe"));
  });

  // These take an explicit target platform and environment so the Windows
  // contract is enforced on every CI host, not only when the suite happens to
  // run on Windows.
  it("keeps the Windows system environment in isolated Python subprocesses", () => {
    const pythonPath = "C:\\QDevBot\\runtime\\venv\\Scripts\\python.exe";
    const environment = { SystemRoot: "C:\\Windows", PATHEXT: ".COM;.EXE;.BAT" };
    const entries = isolatedExecutablePath(pythonPath, undefined, "win32", environment).split(win32.delimiter);

    expect(entries[0]).toBe(win32.dirname(pythonPath));
    expect(entries).toContain("C:\\Windows\\System32");
    expect(platformSystemEnvironment(undefined, environment, "win32")).toMatchObject({
      SystemRoot: "C:\\Windows",
      WINDIR: "C:\\Windows",
      PATHEXT: ".COM;.EXE;.BAT",
    });
  });

  it("reads Windows environment variables case-insensitively", () => {
    expect(platformSystemEnvironment(undefined, {
      SYSTEMROOT: "C:\\Windows",
      COMSPEC: "C:\\Windows\\System32\\cmd.exe",
      UserProfile: "C:\\Users\\tester",
    }, "win32")).toMatchObject({
      SystemRoot: "C:\\Windows",
      ComSpec: "C:\\Windows\\System32\\cmd.exe",
      USERPROFILE: "C:\\Users\\tester",
    });
  });

  it("leaves the POSIX isolated PATH untouched", () => {
    expect(isolatedExecutablePath("/opt/qdevbot/venv/bin/python", undefined, "darwin"))
      .toBe("/opt/qdevbot/venv/bin:/usr/bin:/bin:/usr/sbin:/sbin");
    expect(platformSystemEnvironment(undefined, { SystemRoot: "C:\\Windows" }, "darwin")).toEqual({});
  });

  it.runIf(process.platform === "win32")("resolves the real Windows host system root", () => {
    const systemRoot = process.env.SystemRoot ?? process.env.WINDIR;

    expect(systemRoot).toBeTruthy();
    expect(isolatedExecutablePath("C:\\QDevBot\\runtime\\venv\\Scripts\\python.exe").split(delimiter))
      .toContain(win32.join(systemRoot!, "System32"));
    expect(platformSystemEnvironment()).toMatchObject({ SystemRoot: systemRoot, WINDIR: systemRoot });
  });

  it("expects Windows native executable names instead of macOS helper names", () => {
    const artifacts = __nativeRuntime.nativeArtifacts("win32");

    expect(artifacts).toContain("node_modules/@vscode/ripgrep/bin/rg.exe");
    expect(artifacts).toContain("node_modules/node-pty/build/Release/conpty.node");
    expect(artifacts).toContain("node_modules/node-pty/build/Release/winpty-agent.exe");
    expect(artifacts).toContain("node_modules/node-pty/build/Release/winpty.dll");
    expect(artifacts).not.toContain("node_modules/node-pty/build/Release/spawn-helper");
  });

  it("opens workspace documents without a shell command string", () => {
    expect(resolveOpenCommand("C:\\Notes\\paper.md", "win32")).toEqual({
      command: "explorer.exe",
      args: ["C:\\Notes\\paper.md"],
    });
  });

  it("keeps the Windows package entry host- and architecture-specific", () => {
    expect(() => packageWindows({ platform: "darwin", hostArch: "x64" })).toThrow(/requires Windows/i);
    expect(() => packageWindows({ platform: "win32", hostArch: "arm64" })).toThrow(/unsupported Windows architecture/i);
  });
});
