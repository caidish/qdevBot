import { execFileSync, spawn } from "node:child_process";
import { createHmac } from "node:crypto";
import { once } from "node:events";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join, win32 } from "node:path";
import { createConnection, createServer } from "node:net";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { desktopSupervisorEndpoint as serverEndpoint } from "../../src/desktop/supervisor-server.js";
import { pythonForEnvironment, windowsVenvBaseInterpreter } from "../../src/desktop/runtime-environment-service.js";
import { desktopRuntimeDistributions } from "../../src/desktop/runtime-packages.js";
import { desktopSupervisorEndpoint as bridgeEndpoint } from "../../desktop/extension/src/supervisor-bridge.js";
import { __nativeRuntime } from "../../desktop/shell/prepare-native.mjs";
import { packageWindows } from "../../desktop/shell/package-macos.mjs";
import { resolveOpenCommand } from "../../src/tui/workspace.js";
import { applyPrivateMode, hasCurrentUserOwnership, isGroupOrWorldAccessible, isolatedExecutablePath, platformSystemEnvironment, windowsSystemExecutable } from "../../src/desktop/platform-filesystem.js";
import { parseWindowsPrivateAclSddl, windowsExtendedSecurityPath } from "../../src/desktop/windows-private-acl.js";
import { authenticateWindowsNamedPipeClient } from "../../src/desktop/windows-named-pipe-security.js";
import { writeFakeInterpreter } from "./fake-interpreter.js";

describe("Windows Desktop platform boundaries", () => {
  it("requires pywin32 only for the Windows control runtime", () => {
    expect(desktopRuntimeDistributions("win32")).toEqual([
      "ipykernel",
      "instrmcp",
      "jupyterlab",
      "qcodes",
      "qmeasure",
      "pywin32",
    ]);
    expect(desktopRuntimeDistributions("darwin")).not.toContain("pywin32");
  });

  it("uses one deterministic Windows named-pipe endpoint in the server and extension", () => {
    const runtimeDirectory = "C:\\Users\\tester\\.qdevbot\\runtime\\desktop-supervisor";
    const endpoint = serverEndpoint(runtimeDirectory, "win32");

    expect(endpoint).toMatch(/^\\\\\.\\pipe\\qdevbot-desktop-[a-f0-9]{24}$/);
    expect(bridgeEndpoint(runtimeDirectory, "win32")).toBe(endpoint);
  });

  it("requires possession of the private supervisor key before accepting Windows pipe protocol bytes", async () => {
    const key = Buffer.alloc(32, 0x5a);
    const nonce = "1".repeat(64);
    const mac = createHmac("sha256", key)
      .update(`qdevbot.named-pipe-auth/1\n${process.pid}\n${nonce}`)
      .digest("hex");
    let authentication!: Promise<void>;
    const server = createServer((socket) => {
      authentication = authenticateWindowsNamedPipeClient(socket, key);
    });
    await new Promise<void>((resolvePromise, rejectPromise) => {
      server.once("error", rejectPromise);
      server.listen(0, "127.0.0.1", resolvePromise);
    });
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Named-pipe authentication fixture did not bind.");
    const acceptedServerConnection = once(server, "connection");
    const client = createConnection(address.port, "127.0.0.1");
    await Promise.all([once(client, "connect"), acceptedServerConnection]);
    client.write(`${JSON.stringify({
      schemaVersion: "qdevbot.named-pipe-auth/1",
      serverPid: process.pid,
      nonce,
      mac,
    })}\n`);
    const [acknowledgement] = await once(client, "data") as [Buffer];
    await authentication;
    expect(JSON.parse(acknowledgement.toString("utf8"))).toEqual({
      schemaVersion: "qdevbot.named-pipe-auth/1",
      acceptedNonce: nonce,
    });
    client.destroy();
    const rejectedServerConnection = once(server, "connection");
    const rejectedClient = createConnection(address.port, "127.0.0.1");
    await Promise.all([once(rejectedClient, "connect"), rejectedServerConnection]);
    rejectedClient.write(`${JSON.stringify({
      schemaVersion: "qdevbot.named-pipe-auth/1",
      serverPid: process.pid,
      nonce,
      mac: "0".repeat(64),
    })}\n`);
    await expect(authentication).rejects.toThrow(/authentication failed/i);
    rejectedClient.destroy();
    await new Promise<void>((resolvePromise) => server.close(() => resolvePromise()));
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

  it.runIf(process.platform === "win32")("runs native test interpreters with exact arguments and child identity", async () => {
    const root = mkdtempSync(join(tmpdir(), "qdb-native-interpreter-"));
    try {
      const evidencePath = join(root, "evidence.json");
      const executable = writeFakeInterpreter(root, "fake-runtime", [
        "const fs = require('node:fs');",
        `fs.writeFileSync(${JSON.stringify(evidencePath)}, JSON.stringify({ args, argv: process.argv.slice(2), pid: process.pid }));`,
      ].join("\n"));
      const child = spawn(executable, ["plain", "two words", "line one\nline two"], { stdio: "ignore" });
      const childPid = child.pid;
      const [exitCode] = await once(child, "exit");

      expect(exitCode).toBe(0);
      expect(JSON.parse(readFileSync(evidencePath, "utf8"))).toEqual({
        args: ["plain", "two words", "line one\nline two"],
        argv: ["plain", "two words", "line one\nline two"],
        pid: childPid,
      });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it.runIf(process.platform === "win32")("forwards Jupyter fd 3/4/5 channels through the native test interpreter", async () => {
    const root = mkdtempSync(join(tmpdir(), "qdb-native-interpreter-fds-"));
    let child: ReturnType<typeof spawn> | undefined;
    try {
      const executable = writeFakeInterpreter(root, "fake-jupyter-runtime", [
        "const fs = require('node:fs');",
        "fs.writeFileSync(3, JSON.stringify({ outerPid: process.pid, innerPid: qdevbotInnerPid }) + '\\n');",
        "const accepted = fs.readFileSync(4, 'utf8');",
        "fs.writeFileSync(3, JSON.stringify({ accepted }) + '\\n');",
        "const lifecycle = fs.createReadStream(null, { fd: 5, autoClose: false });",
        "lifecycle.resume();",
        "lifecycle.on('end', () => process.exit(0));",
        "lifecycle.on('error', () => process.exit(2));",
      ].join("\n"));
      child = spawn(executable, [], { stdio: ["ignore", "ignore", "ignore", "pipe", "pipe", "pipe"] });
      const output = child.stdio[3]!;
      output.setEncoding("utf8");
      let buffered = "";
      const lines: string[] = [];
      const waiters: Array<(line: string) => void> = [];
      output.on("data", (chunk: string) => {
        buffered += chunk;
        for (let newline = buffered.indexOf("\n"); newline >= 0; newline = buffered.indexOf("\n")) {
          const line = buffered.slice(0, newline).trim();
          buffered = buffered.slice(newline + 1);
          const waiter = waiters.shift();
          if (waiter) waiter(line);
          else lines.push(line);
        }
      });
      const readLine = (): Promise<string> => lines.length > 0
        ? Promise.resolve(lines.shift()!)
        : new Promise((resolveLine) => waiters.push(resolveLine));

      const identity = JSON.parse(await readLine()) as { outerPid: number; innerPid: number };
      expect(identity.outerPid).toBe(child.pid);
      expect(identity.innerPid).not.toBe(child.pid);
      child.stdio[4]!.end("accepted\n");
      expect(JSON.parse(await readLine())).toEqual({ accepted: "accepted\n" });
      child.stdio[5]!.destroy();
      const [code] = await once(child, "exit");
      expect(code).toBe(0);
    } finally {
      if (child?.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
      rmSync(root, { recursive: true, force: true });
    }
  });

  it.runIf(process.platform === "win32")("keeps the fake Jupyter acceptance pipe flowing without changing its observed host identity", async () => {
    const root = mkdtempSync(join(tmpdir(), "qdb-native-interpreter-acceptance-"));
    let child: ReturnType<typeof spawn> | undefined;
    try {
      const executable = writeFakeInterpreter(root, "fake-jupyter-runtime", [
        "const fs = require('node:fs');",
        "fs.writeFileSync(3, JSON.stringify({ outerPid: process.pid, innerPid: qdevbotInnerPid }) + '\\n');",
        "const lifecycle = fs.createReadStream(null, { fd: 5, autoClose: false });",
        "lifecycle.resume();",
        "lifecycle.on('end', () => process.exit(0));",
        "lifecycle.on('error', () => process.exit(2));",
      ].join("\n"));
      child = spawn(executable, [], {
        env: {
          ...process.env,
          QDEVBOT_RUNTIME_ACCEPTANCE_FD: "4",
          QDEVBOT_RUNTIME_LIFECYCLE_FD: "5",
        },
        stdio: ["ignore", "ignore", "ignore", "pipe", "pipe", "pipe"],
      });
      const attestation = child.stdio[3]!;
      attestation.setEncoding("utf8");
      const [chunk] = await once(attestation, "data") as [string];
      const identity = JSON.parse(chunk.trim()) as { outerPid: number; innerPid: number };
      expect(identity.outerPid).toBe(child.pid);
      expect(identity.innerPid).not.toBe(child.pid);

      await new Promise<void>((resolveWrite, rejectWrite) => {
        const timeout = setTimeout(
          () => rejectWrite(new Error("Fake Jupyter acceptance write did not drain.")),
          2_000,
        );
        child!.stdio[4]!.end("accepted\n", "utf8", () => {
          clearTimeout(timeout);
          resolveWrite();
        });
      });
      child.stdio[5]!.destroy();
      const [code] = await once(child, "exit");
      expect(code).toBe(0);
    } finally {
      if (child?.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
      rmSync(root, { recursive: true, force: true });
    }
  });

  it.runIf(process.platform === "win32")("kills the inner test interpreter when the observed host is terminated", async () => {
    const root = mkdtempSync(join(tmpdir(), "qdb-native-interpreter-job-"));
    let child: ReturnType<typeof spawn> | undefined;
    try {
      const evidencePath = join(root, "pids.json");
      const executable = writeFakeInterpreter(root, "fake-jupyter-runtime", [
        "const fs = require('node:fs');",
        `fs.writeFileSync(${JSON.stringify(evidencePath)}, JSON.stringify({ outerPid: process.pid, innerPid: qdevbotInnerPid }));`,
        "setInterval(() => {}, 1000);",
      ].join("\n"));
      child = spawn(executable, [], { stdio: "ignore" });
      const deadline = Date.now() + 5_000;
      while (!existsSync(evidencePath) && Date.now() < deadline) {
        await new Promise<void>((resolveWait) => setTimeout(resolveWait, 25));
      }
      const evidence = JSON.parse(readFileSync(evidencePath, "utf8")) as { outerPid: number; innerPid: number };
      expect(evidence.outerPid).toBe(child.pid);
      expect(evidence.innerPid).not.toBe(child.pid);
      child.kill("SIGKILL");
      await once(child, "exit");
      const exitDeadline = Date.now() + 5_000;
      while (Date.now() < exitDeadline) {
        try {
          process.kill(evidence.innerPid, 0);
          await new Promise<void>((resolveWait) => setTimeout(resolveWait, 25));
        } catch {
          break;
        }
      }
      expect(() => process.kill(evidence.innerPid, 0)).toThrow();
    } finally {
      if (child?.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("classifies Windows DACL grants without trusting POSIX mode bits", () => {
    const sid = "S-1-5-21-100-200-300-400";
    expect(parseWindowsPrivateAclSddl(`O:${sid}D:P(A;;FA;;;${sid})`, sid)).toMatchObject({
      ownedByCurrentUser: true,
      grantsCurrentUser: true,
      grantsOtherPrincipals: false,
      daclProtected: true,
    });
    expect(parseWindowsPrivateAclSddl(`O:${sid}D:P(A;;FA;;;${sid})(A;;FR;;;WD)`, sid).grantsOtherPrincipals).toBe(true);
    expect(parseWindowsPrivateAclSddl(`O:${sid}D:P(D;;FA;;;WD)(A;;FA;;;${sid})`, sid).grantsOtherPrincipals).toBe(false);
    expect(parseWindowsPrivateAclSddl(`O:S-1-5-32-544D:P(A;;FA;;;${sid})`, sid).grantsOtherPrincipals).toBe(true);
    expect(parseWindowsPrivateAclSddl("O:S-1-5-32-544D:P(A;;FA;;;OW)", sid).grantsCurrentUser).toBe(false);
    expect(parseWindowsPrivateAclSddl("O:LAD:P(A;;FA;;;LA)", sid, (value) => value === "LA" ? sid : value)).toMatchObject({
      ownedByCurrentUser: true,
      grantsCurrentUser: true,
      grantsOtherPrincipals: false,
    });
    expect(parseWindowsPrivateAclSddl(`O:${sid}D:NO_ACCESS_CONTROL`, sid).grantsOtherPrincipals).toBe(true);
    expect(parseWindowsPrivateAclSddl(`O:${sid}D:P(Q;;FA;;;${sid})`, sid).grantsOtherPrincipals).toBe(true);
  });

  it("uses validated extended paths for Windows ACL operations", () => {
    expect(windowsExtendedSecurityPath("C:\\safe\\private\\record.json"))
      .toBe("\\\\?\\C:\\safe\\private\\record.json");
    expect(windowsExtendedSecurityPath("\\\\server\\share\\private\\record.json"))
      .toBe("\\\\?\\UNC\\server\\share\\private\\record.json");
    expect(() => windowsExtendedSecurityPath("C:\\safe\\record. ")).toThrow(/unsafe name/i);
    expect(() => windowsExtendedSecurityPath("C:\\safe\\NUL.json")).toThrow(/unsafe name/i);
    expect(() => windowsExtendedSecurityPath("\\root-relative\\record.json")).toThrow(/ordinary absolute path/i);
    expect(() => windowsExtendedSecurityPath("\\\\?\\C:\\unvalidated\\record.json")).toThrow(/ordinary absolute path/i);
    expect(() => windowsExtendedSecurityPath("\\\\.\\C:\\unvalidated\\record.json")).toThrow(/ordinary absolute path/i);
  });

  it.runIf(process.platform === "win32")("applies and reads a private ACL beyond MAX_PATH", () => {
    const root = mkdtempSync(join(tmpdir(), "qdb-long-acl-"));
    try {
      const directory = join(root, "a".repeat(110), "b".repeat(110));
      const path = join(directory, "private-record.json");
      mkdirSync(directory, { recursive: true });
      writeFileSync(path, "private\n");
      expect(path.length).toBeGreaterThan(260);

      applyPrivateMode(path, 0o600);
      expect(hasCurrentUserOwnership(lstatSync(path), path)).toBe(true);
      expect(isGroupOrWorldAccessible(lstatSync(path), path)).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it.runIf(process.platform === "win32")("applies, detects, and repairs current-user-only Windows ACLs", () => {
    const root = mkdtempSync(join(tmpdir(), "qdb-private-acl-"));
    try {
      applyPrivateMode(root, 0o700);
      const path = join(root, "private.json");
      writeFileSync(path, "private\n", { mode: 0o600 });
      applyPrivateMode(path, 0o600);

      expect(hasCurrentUserOwnership(lstatSync(root), root)).toBe(true);
      expect(isGroupOrWorldAccessible(lstatSync(root), root)).toBe(false);
      expect(hasCurrentUserOwnership(lstatSync(path), path)).toBe(true);
      expect(isGroupOrWorldAccessible(lstatSync(path), path)).toBe(false);

      execFileSync(windowsSystemExecutable("System32\\icacls.exe"), [path, "/grant", "*S-1-1-0:(R)"], { stdio: "ignore" });
      expect(isGroupOrWorldAccessible(lstatSync(path), path)).toBe(true);

      applyPrivateMode(path, 0o600);
      expect(isGroupOrWorldAccessible(lstatSync(path), path)).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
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
    expect(() => packageWindows({
      platform: "win32",
      hostArch: "x64",
      requireAuthenticode: true,
      authenticodeEnvironment: {},
    })).toThrow(/Authenticode signing requires/i);
    expect(() => packageWindows({
      platform: "win32",
      hostArch: "x64",
      authenticodeEnvironment: { QDEVBOT_REQUIRE_AUTHENTICODE: "yes" },
    })).toThrow(/must be 0 or 1/i);
    expect(() => packageWindows({
      platform: "win32",
      hostArch: "x64",
      authenticodeEnvironment: { QDEVBOT_REQUIRE_AUTHENTICODE: "1" },
    })).toThrow(/Authenticode signing requires/i);
  });

  // A Windows venv's Scripts\python.exe redirects to the base interpreter in a
  // separate process, so whatever spawns it does not hold the process that runs
  // Python. Anything identifying the interpreter — the Jupyter attestation
  // compares pids — has to resolve through pyvenv.cfg first.
  describe("Windows venv base interpreter", () => {
    let root: string;

    beforeEach(() => {
      root = mkdtempSync(join(tmpdir(), "qdb-venv-"));
      mkdirSync(join(root, "venv", "Scripts"), { recursive: true });
      mkdirSync(join(root, "python"), { recursive: true });
      writeFileSync(join(root, "venv", "Scripts", "python.exe"), "redirector\n");
      writeFileSync(join(root, "python", "python.exe"), "interpreter\n");
      writeFileSync(join(root, "venv", "pyvenv.cfg"), `home = ${join(root, "python")}\nversion_info = 3.12.12\n`);
    });

    afterEach(() => rmSync(root, { recursive: true, force: true }));

    const venvPython = () => join(root, "venv", "Scripts", "python.exe");

    it("resolves the interpreter pyvenv.cfg names", () => {
      expect(windowsVenvBaseInterpreter(venvPython(), "win32")).toBe(join(root, "python", "python.exe"));
    });

    it("leaves POSIX alone, where no redirector exists", () => {
      expect(windowsVenvBaseInterpreter(venvPython(), "darwin")).toBeNull();
    });

    it("declines anything that is not a venv interpreter", () => {
      // Conda keeps python.exe at the environment root, with no Scripts and no
      // pyvenv.cfg, and it is a real interpreter already.
      expect(windowsVenvBaseInterpreter(join(root, "python", "python.exe"), "win32")).toBeNull();
    });

    it("declines rather than guessing when the config or its target is missing", () => {
      rmSync(join(root, "venv", "pyvenv.cfg"));
      expect(windowsVenvBaseInterpreter(venvPython(), "win32")).toBeNull();
      writeFileSync(join(root, "venv", "pyvenv.cfg"), `home = ${join(root, "absent")}\n`);
      expect(windowsVenvBaseInterpreter(venvPython(), "win32")).toBeNull();
    });
  });
});
