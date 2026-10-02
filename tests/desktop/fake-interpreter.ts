import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve, basename } from "node:path";

/**
 * A fake interpreter a suite can hand to production code and then observe.
 *
 * On POSIX the fixture is a shebang script: `#!<node>` makes any file
 * executable, so the observation code is simply JavaScript. Windows has no
 * shebang — `CreateProcess` needs a PE image, an extensionless file returns
 * ENOENT, and `.cmd`/`.bat` has not been spawnable without `shell: true` since
 * CVE-2024-27980, which production must not adopt to satisfy a test.
 *
 * So Windows gets a PE that forwards to the same JavaScript. It is compiled at
 * fixture time by `csc.exe`, the .NET Framework compiler that ships with
 * Windows, rather than assembled from launcher bytes scavenged out of some
 * installed package's console script. Nothing is committed as a binary.
 *
 * The shim hands the arguments over as JSON rather than rebuilding a command
 * line. `-c <code>` carries newlines and quotes, and re-quoting it is exactly
 * the kind of lossy step that would make the suite assert the shim's escaping
 * instead of the product's argument list. .NET parses the incoming command
 * line with `CommandLineToArgvW`, which is the algorithm Node quotes for, so
 * the array the shim writes is the array the product passed.
 */
const CSC = "C:\\Windows\\Microsoft.NET\\Framework64\\v4.0.30319\\csc.exe";
let cachedWindowsShim: Buffer | undefined;
const fakeInterpreterArgvDirectories = new Set<string>();

/** Remove argv siblings left when a fake host is terminated before its finally block. */
export function cleanupFakeInterpreterArtifacts(): void {
  for (const directory of fakeInterpreterArgvDirectories) {
    try { rmSync(directory, { recursive: true, force: true }); } catch { /* guard reports an open holder */ }
  }
  fakeInterpreterArgvDirectories.clear();
}

interface FakeWindowsInterpreterDiscovery {
  prefix: string;
  scripts: string;
  pythonVersion: string;
  paths: string[];
  external: string[];
  pywin32: {
    basePath: string;
    recordPath: string;
    recordSha256: string;
    files: Array<{ path: string; size: number; sha256Base64Url: string }>;
  };
}

/** Give Windows fake interpreters the same hash-bound launch layout that the
 * production driver requires from a real pywin32 installation. */
function writeFakeWindowsPywin32Layout(directory: string): FakeWindowsInterpreterDiscovery {
  const files = new Map<string, string>([
    ["win32/lib/pywin32_bootstrap.py", "# verified fake pywin32 bootstrap\n"],
    ["Pythonwin/pythonwin.py", "# verified fake Pythonwin module\n"],
    ["pywin32_system32/pywintypes312.dll", "verified fake pywintypes\n"],
    ["pywin32_system32/pythoncom312.dll", "verified fake pythoncom\n"],
    [
      "pywin32.pth",
      "# .pth file for the PyWin32 extensions\nwin32\nwin32\\lib\nPythonwin\nimport pywin32_bootstrap\n",
    ],
  ]);
  for (const [relativePath, bytes] of files) {
    const path = join(directory, ...relativePath.split("/"));
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, bytes, "utf8");
  }
  const evidenceFiles = [...files].map(([relativePath]) => {
    const bytes = readFileSync(join(directory, ...relativePath.split("/")));
    return {
      // The official wheel records this directory in lowercase even though
      // Windows enumerates the installed directory as `Pythonwin`.
      path: relativePath.replace(/^Pythonwin\//, "pythonwin/"),
      size: bytes.length,
      sha256Base64Url: createHash("sha256").update(bytes).digest("base64url"),
    };
  });
  const recordPath = join(directory, "pywin32-311.dist-info", "RECORD");
  mkdirSync(dirname(recordPath), { recursive: true });
  writeFileSync(recordPath, `${evidenceFiles.map((file) => (
    `${file.path},sha256=${file.sha256Base64Url},${file.size}`
  )).join("\n")}\npywin32-311.dist-info/RECORD,,\n`, "utf8");
  const basePath = realpathSync(directory);
  return {
    prefix: basePath,
    scripts: basePath,
    pythonVersion: "3.12.12",
    paths: [basePath],
    external: [],
    pywin32: {
      basePath,
      recordPath: resolve(recordPath),
      recordSha256: createHash("sha256").update(readFileSync(recordPath)).digest("hex"),
      files: evidenceFiles,
    },
  };
}

function shimSource(nodePath: string): string {
  return `using System;
using System.ComponentModel;
using System.Diagnostics;
using System.IO;
using System.Reflection;
using System.Runtime.InteropServices;
using System.Text;

static class QdevbotFakeInterpreter {
  const uint CREATE_SUSPENDED = 0x00000004;
  const uint CREATE_NO_WINDOW = 0x08000000;
  const int JobObjectExtendedLimitInformation = 9;
  const uint JobObjectLimitKillOnJobClose = 0x00002000;
  const uint WaitObject0 = 0;

  [StructLayout(LayoutKind.Sequential)]
  struct STARTUPINFO {
    public int cb;
    public IntPtr lpReserved;
    public IntPtr lpDesktop;
    public IntPtr lpTitle;
    public int dwX;
    public int dwY;
    public int dwXSize;
    public int dwYSize;
    public int dwXCountChars;
    public int dwYCountChars;
    public int dwFillAttribute;
    public int dwFlags;
    public short wShowWindow;
    public short cbReserved2;
    public IntPtr lpReserved2;
    public IntPtr hStdInput;
    public IntPtr hStdOutput;
    public IntPtr hStdError;
  }

  [StructLayout(LayoutKind.Sequential)]
  struct PROCESS_INFORMATION {
    public IntPtr hProcess;
    public IntPtr hThread;
    public int dwProcessId;
    public int dwThreadId;
  }

  [StructLayout(LayoutKind.Sequential)]
  struct JOBOBJECT_BASIC_LIMIT_INFORMATION {
    public long PerProcessUserTimeLimit;
    public long PerJobUserTimeLimit;
    public uint LimitFlags;
    public UIntPtr MinimumWorkingSetSize;
    public UIntPtr MaximumWorkingSetSize;
    public uint ActiveProcessLimit;
    public UIntPtr Affinity;
    public uint PriorityClass;
    public uint SchedulingClass;
  }

  [StructLayout(LayoutKind.Sequential)]
  struct IO_COUNTERS {
    public ulong ReadOperationCount;
    public ulong WriteOperationCount;
    public ulong OtherOperationCount;
    public ulong ReadTransferCount;
    public ulong WriteTransferCount;
    public ulong OtherTransferCount;
  }

  [StructLayout(LayoutKind.Sequential)]
  struct JOBOBJECT_EXTENDED_LIMIT_INFORMATION {
    public JOBOBJECT_BASIC_LIMIT_INFORMATION BasicLimitInformation;
    public IO_COUNTERS IoInfo;
    public UIntPtr ProcessMemoryLimit;
    public UIntPtr JobMemoryLimit;
    public UIntPtr PeakProcessMemoryUsed;
    public UIntPtr PeakJobMemoryUsed;
  }

  [DllImport("kernel32.dll", CharSet = CharSet.Unicode)]
  static extern void GetStartupInfoW(out STARTUPINFO startup);

  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  static extern bool CreateProcessW(string applicationName, StringBuilder commandLine,
    IntPtr processAttributes, IntPtr threadAttributes, bool inheritHandles, uint creationFlags,
    IntPtr environment, string currentDirectory, ref STARTUPINFO startup, out PROCESS_INFORMATION process);

  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  static extern IntPtr CreateJobObjectW(IntPtr attributes, string name);

  [DllImport("kernel32.dll", SetLastError = true)]
  static extern bool SetInformationJobObject(IntPtr job, int informationClass, IntPtr information, uint length);

  [DllImport("kernel32.dll", SetLastError = true)]
  static extern bool AssignProcessToJobObject(IntPtr job, IntPtr process);

  [DllImport("kernel32.dll", SetLastError = true)]
  static extern bool TerminateProcess(IntPtr process, uint exitCode);

  [DllImport("kernel32.dll", SetLastError = true)]
  static extern uint ResumeThread(IntPtr thread);

  [DllImport("kernel32.dll", SetLastError = true)]
  static extern uint WaitForSingleObject(IntPtr handle, uint milliseconds);

  [DllImport("kernel32.dll", SetLastError = true)]
  static extern bool GetExitCodeProcess(IntPtr process, out uint exitCode);

  [DllImport("kernel32.dll", SetLastError = true)]
  static extern bool CloseHandle(IntPtr handle);

  static void Require(bool result, string operation) {
    if (!result) throw new Win32Exception(Marshal.GetLastWin32Error(), operation + " failed");
  }

  static string Json(string value) {
    StringBuilder text = new StringBuilder("\\"");
    foreach (char item in value) {
      if (item == '"' || item == '\\\\') text.Append('\\\\').Append(item);
      else if (item < 0x20) text.Append("\\\\u").Append(((int)item).ToString("x4"));
      else text.Append(item);
    }
    return text.Append('"').ToString();
  }

  static int Main(string[] arguments) {
    // Keep the handoff outside the fake Python environment. The owning test's
    // temp root contains both the environment directory and this sibling.
    string environmentDirectory = Path.GetDirectoryName(Assembly.GetExecutingAssembly().Location);
    string argumentDirectory = Path.Combine(Path.GetDirectoryName(environmentDirectory), Path.GetFileName(environmentDirectory) + ".argv");
    Directory.CreateDirectory(argumentDirectory);
    string argumentFile = Path.Combine(argumentDirectory, "qdevbot-fake-argv-" + Guid.NewGuid().ToString("N") + ".json");
    IntPtr job = IntPtr.Zero;
    IntPtr limitsPointer = IntPtr.Zero;
    PROCESS_INFORMATION child = new PROCESS_INFORMATION();
    bool childExited = false;
    try {
      StringBuilder payload = new StringBuilder("[");
      for (int index = 0; index < arguments.Length; index++) {
        if (index > 0) payload.Append(',');
        payload.Append(Json(arguments[index]));
      }
      File.WriteAllText(argumentFile, payload.Append(']').ToString(), new UTF8Encoding(false));
      Environment.SetEnvironmentVariable("QDEVBOT_FAKE_INTERPRETER_PID", Process.GetCurrentProcess().Id.ToString());

      job = CreateJobObjectW(IntPtr.Zero, null);
      if (job == IntPtr.Zero) throw new Win32Exception(Marshal.GetLastWin32Error(), "CreateJobObjectW failed");
      JOBOBJECT_EXTENDED_LIMIT_INFORMATION limits = new JOBOBJECT_EXTENDED_LIMIT_INFORMATION();
      limits.BasicLimitInformation.LimitFlags = JobObjectLimitKillOnJobClose;
      limitsPointer = Marshal.AllocHGlobal(Marshal.SizeOf(typeof(JOBOBJECT_EXTENDED_LIMIT_INFORMATION)));
      Marshal.StructureToPtr(limits, limitsPointer, false);
      Require(SetInformationJobObject(job, JobObjectExtendedLimitInformation, limitsPointer,
        (uint)Marshal.SizeOf(typeof(JOBOBJECT_EXTENDED_LIMIT_INFORMATION))), "SetInformationJobObject");
      STARTUPINFO startup;
      GetStartupInfoW(out startup);
      startup.cb = Marshal.SizeOf(typeof(STARTUPINFO));
      string scriptPath = Path.ChangeExtension(Assembly.GetExecutingAssembly().Location, ".js");
      StringBuilder commandLine = new StringBuilder("\\"" + @"${nodePath}" + "\\" \\"" + scriptPath + "\\" \\"" + argumentFile + "\\"");
      Require(CreateProcessW(@"${nodePath}", commandLine, IntPtr.Zero, IntPtr.Zero, true,
        CREATE_SUSPENDED | CREATE_NO_WINDOW, IntPtr.Zero, Environment.CurrentDirectory, ref startup, out child), "CreateProcessW");
      Require(AssignProcessToJobObject(job, child.hProcess), "AssignProcessToJobObject");
      if (ResumeThread(child.hThread) == UInt32.MaxValue) throw new Win32Exception(Marshal.GetLastWin32Error(), "ResumeThread failed");
      if (WaitForSingleObject(child.hProcess, UInt32.MaxValue) != WaitObject0) {
        throw new Win32Exception(Marshal.GetLastWin32Error(), "WaitForSingleObject failed");
      }
      childExited = true;
      uint exitCode;
      Require(GetExitCodeProcess(child.hProcess, out exitCode), "GetExitCodeProcess");
      return unchecked((int)exitCode);
    } catch (Exception error) {
      Console.Error.WriteLine("qdevbot fake interpreter host failed: " + error.Message);
      return 125;
    } finally {
      if (child.hProcess != IntPtr.Zero && !childExited) {
        TerminateProcess(child.hProcess, 125);
        WaitForSingleObject(child.hProcess, 5000);
      }
      if (child.hThread != IntPtr.Zero) CloseHandle(child.hThread);
      if (child.hProcess != IntPtr.Zero) CloseHandle(child.hProcess);
      if (limitsPointer != IntPtr.Zero) Marshal.FreeHGlobal(limitsPointer);
      if (job != IntPtr.Zero) CloseHandle(job);
      try { File.Delete(argumentFile); } catch (IOException) { } catch (UnauthorizedAccessException) { }
      try { Directory.Delete(argumentDirectory); } catch (IOException) { } catch (UnauthorizedAccessException) { }
    }
  }
}
`;
}

/**
 * Write `body` as a fake interpreter at `directory/name` and return the path to
 * spawn. `body` reads its arguments from `args` — the shim's JSON on Windows,
 * `process.argv` on POSIX — and is otherwise ordinary Node.
 */
export function writeFakeInterpreter(directory: string, name: string, body: string): string {
  if (process.platform !== "win32") {
    const path = join(directory, name);
    writeFileSync(path, `#!${process.execPath}\nconst args = process.argv.slice(2);\n${body}`, { encoding: "utf8", mode: 0o700 });
    chmodSync(path, 0o700);
    return path;
  }
  const scriptPath = join(directory, `${name}.js`);
  const sourcePath = join(directory, `${name}.cs`);
  const executablePath = join(directory, `${name}.exe`);
  fakeInterpreterArgvDirectories.add(join(dirname(directory), `${basename(directory)}.argv`));
  const discovery = writeFakeWindowsPywin32Layout(directory);
  if (!existsSync(CSC)) throw new Error(`A fake interpreter needs the .NET Framework compiler at ${CSC}.`);
  writeFileSync(scriptPath, [
    `const args = JSON.parse(require("node:fs").readFileSync(process.argv[2], "utf8"));`,
    `const __qdevbotFakeDiscovery = Object.freeze(${JSON.stringify(discovery)});`,
    `const qdevbotInnerPid = process.pid;`,
    `const shimPid = Number(process.env.QDEVBOT_FAKE_INTERPRETER_PID);`,
    `if (Number.isSafeInteger(shimPid) && shimPid > 0) Object.defineProperty(process, "pid", { value: shimPid });`,
    `process.argv = [process.execPath, __filename, ...args];`,
    // A Windows anonymous-pipe write does not complete until the child reads
    // from it. The fake Jupyter bodies emit attestation synchronously, so keep
    // their runtime-acceptance channel flowing just as the real Python launcher
    // does. Other fake interpreters, including the explicit fd-forwarding
    // contract, do not set this protocol variable and retain direct fd control.
    `const qdevbotAcceptanceFd = Number(process.env.QDEVBOT_RUNTIME_ACCEPTANCE_FD);`,
    `const qdevbotAcceptanceChannel = process.platform === "win32" && Number.isInteger(qdevbotAcceptanceFd) ? require("node:fs").createReadStream(null, { fd: qdevbotAcceptanceFd, autoClose: false }) : null;`,
    `qdevbotAcceptanceChannel?.on("error", () => {});`,
    `qdevbotAcceptanceChannel?.resume();`,
    body,
  ].join("\n"), "utf8");
  writeFileSync(sourcePath, shimSource(process.execPath), "utf8");
  if (cachedWindowsShim) {
    writeFileSync(executablePath, cachedWindowsShim);
  } else {
    execFileSync(CSC, ["/nologo", "/optimize+", "/target:exe", `/out:${executablePath}`, sourcePath], { stdio: "pipe" });
    cachedWindowsShim = readFileSync(executablePath);
  }
  return executablePath;
}
