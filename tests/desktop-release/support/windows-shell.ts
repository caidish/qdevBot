import { execFileSync } from "node:child_process";
import { existsSync, lstatSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join, relative } from "node:path";
import { fileURLToPath } from "node:url";

export type WindowsProcessRow = {
  pid: number;
  ppid: number;
  sid: string;
  command: string;
  executable: string;
};

export type WindowsProcessSecurityRow = WindowsProcessRow & { environment: string };
export type WindowsProcessPerformanceRow = WindowsProcessRow & {
  cpu: number;
  workingSetBytes: number;
  privateBytes: number;
};
type WindowsProcessDetailRow = {
  pid: number;
  environment: string | null;
  error: string | null;
  sid: string;
  sidError: string | null;
};

let compiledEnvironmentReader: string | null = null;

function powershellExecutable(): string {
  const systemRoot = process.env.SystemRoot ?? process.env.WINDIR;
  if (!systemRoot) throw new Error("SystemRoot is required for Windows release evidence.");
  const executable = join(systemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  if (!existsSync(executable)) throw new Error(`Windows PowerShell is missing: ${executable}`);
  return executable;
}

export function runWindowsPowerShell(script: string, environment: Record<string, string> = {}, timeout = 30_000): string {
  if (process.platform !== "win32") throw new Error("Windows shell evidence requires a native Windows host.");
  return execFileSync(powershellExecutable(), [
    "-NoProfile",
    "-NonInteractive",
    "-ExecutionPolicy", "Bypass",
    "-Command", script,
  ], {
    encoding: "utf8",
    env: { ...process.env, ...environment },
    maxBuffer: 32 * 1024 * 1024,
    timeout,
  }).trim();
}

const frameworkAssemblyPaths = new Map<string, string>();

export function windowsFrameworkAssemblyPath(fileName: string): string {
  if (!/^[A-Za-z][A-Za-z0-9.]*\.dll$/.test(fileName)) {
    throw new Error(`Invalid Windows framework assembly name: ${fileName}`);
  }
  const cached = frameworkAssemblyPaths.get(fileName);
  if (cached) return cached;
  const simpleName = fileName.slice(0, -4);
  const path = runWindowsPowerShell([
    "$ErrorActionPreference = 'Stop'",
    "Add-Type -AssemblyName $env:QDEVBOT_FRAMEWORK_ASSEMBLY",
    "$matches = @([AppDomain]::CurrentDomain.GetAssemblies() | Where-Object { $_.GetName().Name -eq $env:QDEVBOT_FRAMEWORK_ASSEMBLY })",
    "if ($matches.Count -ne 1) { throw 'Framework assembly did not resolve to exactly one loaded identity.' }",
    "$matches[0].Location",
  ].join("\n"), { QDEVBOT_FRAMEWORK_ASSEMBLY: simpleName });
  if (!isAbsolute(path) || !existsSync(path)) {
    throw new Error(`Windows framework assembly resolved to an invalid path: ${fileName}`);
  }
  const info = lstatSync(path);
  const systemRootValue = process.env.SystemRoot ?? process.env.WINDIR;
  if (!systemRootValue || info.isSymbolicLink() || !info.isFile()) {
    throw new Error(`Windows framework assembly is not a regular system file: ${fileName}`);
  }
  const canonical = realpathSync(path);
  const systemRoot = realpathSync(systemRootValue);
  const fromSystemRoot = relative(systemRoot, canonical);
  if (fromSystemRoot === "" || fromSystemRoot.startsWith("..") || isAbsolute(fromSystemRoot)) {
    throw new Error(`Windows framework assembly escaped SystemRoot: ${fileName}`);
  }
  frameworkAssemblyPaths.set(fileName, canonical);
  return canonical;
}

function environmentReader(): string {
  if (process.platform !== "win32") throw new Error("Windows process environment evidence requires a native Windows host.");
  if (compiledEnvironmentReader) return compiledEnvironmentReader;
  const systemRoot = process.env.SystemRoot ?? process.env.WINDIR;
  if (!systemRoot) throw new Error("SystemRoot is required for the Windows process environment reader.");
  const compiler = [
    join(systemRoot, "Microsoft.NET", "Framework64", "v4.0.30319", "csc.exe"),
    join(systemRoot, "Microsoft.NET", "Framework", "v4.0.30319", "csc.exe"),
  ].find(existsSync);
  if (!compiler) throw new Error("The in-box C# compiler is required for Windows process evidence.");
  const directory = mkdtempSync(join(tmpdir(), "qdevbot-process-environment-"));
  const executable = join(directory, "qdevbot-process-environment.exe");
  execFileSync(compiler, [
    "/nologo", "/optimize+", "/target:exe", "/platform:x64",
    "/reference:System.Web.Extensions.dll",
    `/out:${executable}`,
    fileURLToPath(new URL("./windows-process-environment.cs", import.meta.url)),
  ], { stdio: "pipe", timeout: 60_000 });
  process.once("exit", () => rmSync(directory, { recursive: true, force: true }));
  compiledEnvironmentReader = executable;
  return executable;
}

export function windowsShellExecute(target: string): void {
  runWindowsPowerShell([
    "[Console]::OutputEncoding = [Text.Encoding]::UTF8",
    "$ErrorActionPreference = 'Stop'",
    "$start = New-Object Diagnostics.ProcessStartInfo",
    "$start.FileName = $env:QDEVBOT_SHELL_TARGET",
    "$start.UseShellExecute = $true",
    "$process = [Diagnostics.Process]::Start($start)",
    "if (-not $process) { throw 'ShellExecute did not return a process activation.' }",
  ].join("; "), { QDEVBOT_SHELL_TARGET: target });
}

function quoteWindowsArgument(value: string): string {
  if (value.length > 0 && !/[\s"]/.test(value)) return value;
  let output = '"';
  let backslashes = 0;
  for (const character of value) {
    if (character === "\\") {
      backslashes += 1;
    } else if (character === '"') {
      output += "\\".repeat(backslashes * 2 + 1) + '"';
      backslashes = 0;
    } else {
      output += "\\".repeat(backslashes) + character;
      backslashes = 0;
    }
  }
  return `${output}${"\\".repeat(backslashes * 2)}"`;
}

export function windowsShellExecuteApplication(executable: string, args: string[]): void {
  const argumentsLine = args.map(quoteWindowsArgument).join(" ");
  runWindowsPowerShell([
    "[Console]::OutputEncoding = [Text.Encoding]::UTF8",
    "$ErrorActionPreference = 'Stop'",
    "$start = New-Object Diagnostics.ProcessStartInfo",
    "$start.FileName = $env:QDEVBOT_SHELL_EXECUTABLE",
    "$start.Arguments = $env:QDEVBOT_SHELL_ARGUMENTS",
    "$start.UseShellExecute = $true",
    "$process = [Diagnostics.Process]::Start($start)",
    "if (-not $process) { throw 'ShellExecute did not return an application activation.' }",
  ].join("; "), {
    QDEVBOT_SHELL_EXECUTABLE: executable,
    QDEVBOT_SHELL_ARGUMENTS: argumentsLine,
  });
}

export function windowsProcessTable(): WindowsProcessRow[] {
  const output = runWindowsPowerShell([
    "[Console]::OutputEncoding = [Text.Encoding]::UTF8",
    "$ErrorActionPreference = 'Stop'",
    "$observerPid = [int]$PID",
    "$rows = foreach ($process in Get-CimInstance Win32_Process) {",
    "  if ([int]$process.ProcessId -eq $observerPid) { continue }",
    "  [pscustomobject]@{ pid = [int]$process.ProcessId; ppid = [int]$process.ParentProcessId; sid = ''; command = [string]$process.CommandLine; executable = [string]$process.ExecutablePath }",
    "}",
    "ConvertTo-Json -InputObject @($rows) -Compress -Depth 3",
  ].join("\n"), {}, 30_000);
  const parsed: unknown = JSON.parse(output || "[]");
  if (!Array.isArray(parsed)) throw new Error("Windows process inventory is not an array.");
  return parsed.map((row) => {
    if (!row || typeof row !== "object") throw new Error("Windows process inventory contains an invalid row.");
    const value = row as Record<string, unknown>;
    if (!Number.isSafeInteger(value.pid) || !Number.isSafeInteger(value.ppid)) throw new Error("Windows process inventory contains an invalid PID.");
    return {
      pid: value.pid as number,
      ppid: value.ppid as number,
      sid: typeof value.sid === "string" ? value.sid : "",
      command: typeof value.command === "string" ? value.command : "",
      executable: typeof value.executable === "string" ? value.executable : "",
    };
  });
}

function readWindowsProcessDetails(targets: WindowsProcessRow[]): Map<number, WindowsProcessDetailRow> {
  const output = execFileSync(environmentReader(), targets.map((row) => String(row.pid)), {
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
    timeout: 60_000,
  }).trim();
  const parsed: unknown = JSON.parse(output || "[]");
  if (!Array.isArray(parsed)) throw new Error("Windows process detail reader returned an invalid result.");
  const rows = new Map<number, WindowsProcessDetailRow>();
  for (const item of parsed) {
    if (!item || typeof item !== "object") throw new Error("Windows process detail reader returned an invalid row.");
    const value = item as Record<string, unknown>;
    if (!Number.isSafeInteger(value.pid)) throw new Error("Windows process detail reader returned an invalid PID.");
    rows.set(value.pid as number, {
      pid: value.pid as number,
      environment: typeof value.environment === "string" ? value.environment : null,
      error: typeof value.error === "string" ? value.error : null,
      sid: typeof value.sid === "string" ? value.sid : "",
      sidError: typeof value.sidError === "string" ? value.sidError : null,
    });
  }
  return rows;
}

export function windowsProcessOwnerSid(pid: number): string {
  if (!Number.isSafeInteger(pid) || pid <= 1) throw new Error(`Invalid Windows process identity: ${pid}`);
  const details = readWindowsProcessDetails([{ pid, ppid: 0, sid: "", command: "", executable: "" }]).get(pid);
  if (!details?.sid) throw new Error(`Could not read live Windows process ${pid} owner SID: ${details?.sidError ?? "missing evidence"}`);
  return details.sid;
}

export function windowsDescendantProcesses(rootPid: number): WindowsProcessRow[] {
  if (!Number.isSafeInteger(rootPid) || rootPid <= 1) throw new Error(`Invalid Windows process identity: ${rootPid}`);
  const rows = windowsProcessTable();
  const pids = new Set([rootPid]);
  for (;;) {
    const next = rows.filter((row) => pids.has(row.ppid) && !pids.has(row.pid));
    if (next.length === 0) break;
    for (const row of next) pids.add(row.pid);
  }
  const result = rows.filter((row) => pids.has(row.pid));
  if (!result.some((row) => row.pid === rootPid)) throw new Error(`Windows process ${rootPid} disappeared before it could be attested.`);
  return result;
}

export function windowsProcessSecurityInventory(rootPid: number): WindowsProcessSecurityRow[] {
  const rows = windowsDescendantProcesses(rootPid);
  const environments = new Map<number, WindowsProcessDetailRow>();
  const readEnvironments = (targets: WindowsProcessRow[]): void => {
    for (const [pid, evidence] of readWindowsProcessDetails(targets)) environments.set(pid, evidence);
  };
  const matchingLiveRows = (): Map<number, WindowsProcessRow> => {
    const current = new Map(windowsProcessTable().map((row) => [row.pid, row]));
    return new Map(rows.flatMap((row) => {
      const live = current.get(row.pid);
      if (!live || live.ppid !== row.ppid) return [];
      if (row.executable.toLowerCase() !== live.executable.toLowerCase()) return [];
      if (row.command !== live.command) return [];
      return [[row.pid, live] as const];
    }));
  };

  readEnvironments(rows);
  // A descendant can exit between the CIM snapshot and OpenProcess. Retry only
  // the same live process identity; a stable unreadable process still fails.
  const firstLive = matchingLiveRows();
  const retryRows = rows.filter((row) => {
    const environment = environments.get(row.pid)?.environment;
    return (environment === null || environment === undefined) && firstLive.has(row.pid);
  });
  if (retryRows.length > 0) readEnvironments(retryRows);

  const stillLive = matchingLiveRows();
  return rows.flatMap((row) => {
    const evidence = environments.get(row.pid);
    if (evidence?.environment !== null && evidence?.environment !== undefined) {
      if (!evidence.sid) {
        if (row.pid === rootPid) throw new Error(`Could not read live Windows process ${row.pid} owner SID: ${evidence.sidError ?? "missing evidence"}`);
        return [];
      }
      return [{ ...row, sid: evidence.sid, environment: evidence.environment }];
    }
    if (!stillLive.has(row.pid)) return [];
    if (row.pid !== rootPid) return [];
    throw new Error(`Could not read live Windows process ${row.pid} environment: ${evidence?.error ?? "missing evidence"}`);
  });
}

export function windowsProcessPerformanceTable(): WindowsProcessPerformanceRow[] {
  const output = runWindowsPowerShell([
    "[Console]::OutputEncoding = [Text.Encoding]::UTF8",
    "$ErrorActionPreference = 'Stop'",
    "$performance = @{}",
    "foreach ($item in Get-CimInstance Win32_PerfFormattedData_PerfProc_Process) { $performance[[int]$item.IDProcess] = $item }",
    "$rows = foreach ($process in Get-CimInstance Win32_Process) {",
    "  $sample = $performance[[int]$process.ProcessId]",
    "  [pscustomobject]@{ pid = [int]$process.ProcessId; ppid = [int]$process.ParentProcessId; sid = ''; command = [string]$process.CommandLine; executable = [string]$process.ExecutablePath; cpu = [double]$sample.PercentProcessorTime; workingSetBytes = [double]$sample.WorkingSet; privateBytes = [double]$sample.PrivateBytes }",
    "}",
    "ConvertTo-Json -InputObject @($rows) -Compress -Depth 3",
  ].join("\n"), {}, 60_000);
  const parsed: unknown = JSON.parse(output || "[]");
  if (!Array.isArray(parsed)) throw new Error("Windows performance inventory is not an array.");
  return parsed.map((row) => {
    if (!row || typeof row !== "object") throw new Error("Windows performance inventory contains an invalid row.");
    const value = row as Record<string, unknown>;
    for (const name of ["pid", "ppid", "cpu", "workingSetBytes", "privateBytes"] as const) {
      if (typeof value[name] !== "number" || !Number.isFinite(value[name]) || value[name] < 0) {
        throw new Error(`Windows performance inventory contains an invalid ${name}.`);
      }
    }
    return {
      pid: value.pid as number,
      ppid: value.ppid as number,
      sid: typeof value.sid === "string" ? value.sid : "",
      command: typeof value.command === "string" ? value.command : "",
      executable: typeof value.executable === "string" ? value.executable : "",
      cpu: value.cpu as number,
      workingSetBytes: value.workingSetBytes as number,
      privateBytes: value.privateBytes as number,
    };
  });
}

export function windowsCurrentUserSid(): string {
  const sid = runWindowsPowerShell("[Security.Principal.WindowsIdentity]::GetCurrent().User.Value");
  if (!/^S-1-(?:\d+-)+\d+$/.test(sid)) throw new Error("Windows did not report the current user SID.");
  return sid;
}

export function windowsWindowSnapshot(pid: number): { windowCount: number; text: string } {
  if (!Number.isSafeInteger(pid) || pid <= 1) throw new Error(`Invalid Windows process identity: ${pid}`);
  const output = runWindowsPowerShell(String.raw`
[Console]::OutputEncoding = [Text.Encoding]::UTF8
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName UIAutomationClient
Add-Type -AssemblyName UIAutomationTypes
$condition = New-Object Windows.Automation.PropertyCondition([Windows.Automation.AutomationElement]::ProcessIdProperty, [int]$env:QDEVBOT_WINDOW_PID)
$windows = [Windows.Automation.AutomationElement]::RootElement.FindAll([Windows.Automation.TreeScope]::Children, $condition)
$applicationWindows = @($windows | Where-Object {
  -not $_.Current.IsOffscreen -and -not [string]::IsNullOrWhiteSpace($_.Current.Name)
})
$labels = New-Object System.Collections.Generic.List[string]
foreach ($window in $applicationWindows) {
  foreach ($value in @($window.Current.Name, $window.Current.HelpText, $window.Current.AutomationId)) {
    if (-not [string]::IsNullOrWhiteSpace($value)) { $labels.Add($value) }
  }
  $nodes = $window.FindAll([Windows.Automation.TreeScope]::Descendants, [Windows.Automation.Condition]::TrueCondition)
  $limit = [Math]::Min($nodes.Count, 4000)
  for ($index = 0; $index -lt $limit; $index++) {
    $node = $nodes.Item($index)
    foreach ($value in @($node.Current.Name, $node.Current.HelpText, $node.Current.AutomationId)) {
      if (-not [string]::IsNullOrWhiteSpace($value)) { $labels.Add($value) }
    }
  }
}
[pscustomobject]@{ windowCount = $applicationWindows.Count; text = ($labels -join [Environment]::NewLine) } | ConvertTo-Json -Compress
`, { QDEVBOT_WINDOW_PID: String(pid) }, 30_000);
  const parsed = JSON.parse(output) as { windowCount?: unknown; text?: unknown };
  if (!Number.isSafeInteger(parsed.windowCount) || typeof parsed.text !== "string") {
    throw new Error("Windows UI Automation returned an invalid window snapshot.");
  }
  return { windowCount: parsed.windowCount as number, text: parsed.text };
}

export function closeWindowsProcessWindow(pid: number): void {
  if (!Number.isSafeInteger(pid) || pid <= 1) throw new Error(`Invalid Windows process identity: ${pid}`);
  runWindowsPowerShell(String.raw`
$ErrorActionPreference = 'Stop'
Add-Type @'
using System;
using System.Runtime.InteropServices;
public static class QDevBotWindowMessage {
  [DllImport("user32.dll", SetLastError=true)] public static extern bool PostMessage(IntPtr window, uint message, IntPtr wParam, IntPtr lParam);
}
'@
$process = Get-Process -Id ([int]$env:QDEVBOT_WINDOW_PID) -ErrorAction Stop
$window = $process.MainWindowHandle
if ($window -eq [IntPtr]::Zero) { throw 'The exact QDevBot process has no main window.' }
if (-not [QDevBotWindowMessage]::PostMessage($window, 0x0010, [IntPtr]::Zero, [IntPtr]::Zero)) { throw 'WM_CLOSE delivery failed.' }
`, { QDEVBOT_WINDOW_PID: String(pid) });
}

export function requestWindowsProcessQuit(pid: number): void {
  if (!Number.isSafeInteger(pid) || pid <= 1) throw new Error(`Invalid Windows process identity: ${pid}`);
  runWindowsPowerShell(String.raw`
$ErrorActionPreference = 'Stop'
Add-Type @'
using System;
using System.Runtime.InteropServices;
public static class QDevBotQuitShortcut {
  [StructLayout(LayoutKind.Sequential)] public struct INPUT { public uint type; public InputUnion U; }
  [StructLayout(LayoutKind.Explicit)] public struct InputUnion {
    [FieldOffset(0)] public MOUSEINPUT mouse;
    [FieldOffset(0)] public KEYBDINPUT keyboard;
    [FieldOffset(0)] public HARDWAREINPUT hardware;
  }
  [StructLayout(LayoutKind.Sequential)] public struct MOUSEINPUT { public int dx; public int dy; public uint mouseData; public uint flags; public uint time; public IntPtr extra; }
  [StructLayout(LayoutKind.Sequential)] public struct KEYBDINPUT { public ushort key; public ushort scan; public uint flags; public uint time; public IntPtr extra; }
  [StructLayout(LayoutKind.Sequential)] public struct HARDWAREINPUT { public uint message; public ushort low; public ushort high; }
  [DllImport("user32.dll", SetLastError=true)] private static extern uint SendInput(uint count, INPUT[] inputs, int size);
  [DllImport("user32.dll")] private static extern bool SetForegroundWindow(IntPtr window);
  [DllImport("user32.dll")] private static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] private static extern IntPtr GetAncestor(IntPtr window, uint flags);
  [DllImport("user32.dll")] private static extern uint GetWindowThreadProcessId(IntPtr window, out uint processId);
  [DllImport("user32.dll")] private static extern bool AttachThreadInput(uint source, uint target, bool attach);
  [DllImport("user32.dll")] private static extern bool BringWindowToTop(IntPtr window);
  [DllImport("user32.dll")] private static extern IntPtr SetFocus(IntPtr window);
  [DllImport("user32.dll")] private static extern bool ShowWindowAsync(IntPtr window, int command);
  [DllImport("kernel32.dll")] private static extern uint GetCurrentThreadId();
  private static bool OwnsForeground(IntPtr window) {
    IntPtr foreground = GetForegroundWindow();
    return foreground == window || (foreground != IntPtr.Zero && GetAncestor(foreground, 3) == window);
  }
  public static void Send(IntPtr window) {
    uint ignored;
    IntPtr foreground = GetForegroundWindow();
    uint foregroundThread = foreground == IntPtr.Zero ? 0 : GetWindowThreadProcessId(foreground, out ignored);
    uint targetThread = GetWindowThreadProcessId(window, out ignored);
    if (targetThread == 0) throw new System.ComponentModel.Win32Exception("Could not resolve the exact QDevBot window thread.");
    uint currentThread = GetCurrentThreadId();
    bool attachedTarget = targetThread != currentThread && AttachThreadInput(currentThread, targetThread, true);
    bool attachedForeground = foregroundThread != 0 && foregroundThread != currentThread && foregroundThread != targetThread && AttachThreadInput(currentThread, foregroundThread, true);
    try {
      ShowWindowAsync(window, 9);
      for (int attempt = 0; attempt < 20 && !OwnsForeground(window); attempt++) {
        BringWindowToTop(window);
        SetForegroundWindow(window);
        SetFocus(window);
        System.Threading.Thread.Sleep(50);
      }
      if (!OwnsForeground(window)) throw new System.ComponentModel.Win32Exception("Could not focus the exact QDevBot window.");
    } finally {
      if (attachedForeground) AttachThreadInput(currentThread, foregroundThread, false);
      if (attachedTarget) AttachThreadInput(currentThread, targetThread, false);
    }
    INPUT[] values = new INPUT[4];
    values[0].type = values[1].type = values[2].type = values[3].type = 1;
    values[0].U.keyboard.key = 0x11;
    values[1].U.keyboard.key = 0x51;
    values[2].U.keyboard.key = 0x51; values[2].U.keyboard.flags = 2;
    values[3].U.keyboard.key = 0x11; values[3].U.keyboard.flags = 2;
    if (SendInput((uint)values.Length, values, Marshal.SizeOf(typeof(INPUT))) != values.Length) {
      throw new System.ComponentModel.Win32Exception(Marshal.GetLastWin32Error(), "Ctrl+Q delivery failed");
    }
  }
}
'@
$process = Get-Process -Id ([int]$env:QDEVBOT_WINDOW_PID) -ErrorAction Stop
$window = $process.MainWindowHandle
if ($window -eq [IntPtr]::Zero) { throw 'The exact QDevBot process has no main window.' }
[QDevBotQuitShortcut]::Send($window)
`, { QDEVBOT_WINDOW_PID: String(pid) });
}

export type WindowsAutomationNode = {
  role: string;
  subrole: string;
  identifier: string;
  name: string;
  description: string;
  enabled: boolean;
};

function windowsAutomation(mode: string, pid: number, values: Record<string, string> = {}): unknown {
  if (!Number.isSafeInteger(pid) || pid <= 1) throw new Error(`Invalid Windows process identity: ${pid}`);
  const output = runWindowsPowerShell(String.raw`
[Console]::OutputEncoding = [Text.Encoding]::UTF8
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName UIAutomationClient
Add-Type -AssemblyName UIAutomationTypes
$pidValue = [int]$env:QDEVBOT_WINDOW_PID
$controlButton = [Windows.Automation.ControlType]::Button
$controlEdit = [Windows.Automation.ControlType]::Edit
$buttonCondition = New-Object Windows.Automation.PropertyCondition([Windows.Automation.AutomationElement]::ControlTypeProperty, $controlButton)

function CanonicalAlertLabel([string]$label) {
  if ([string]::IsNullOrWhiteSpace($label)) { return $null }
  switch -Regex ($label.Trim()) {
    '^Retry$' { return 'Retry' }
    '^重试(?:\(&?R\)|（&?R）)?$' { return 'Retry' }
    '^Diagnostics$' { return 'Diagnostics' }
    '^Quit$' { return 'Quit' }
    '^Cancel$' { return 'Cancel' }
    '^Leave Running$' { return 'Leave Running' }
    '^Stop then Quit$' { return 'Stop then Quit' }
    default { return $null }
  }
}

function ProcessOwnerSid($process, [int]$processId) {
  try {
    $owner = Invoke-CimMethod -InputObject $process -MethodName GetOwnerSid -ErrorAction Stop
    return [string]$owner.Sid
  } catch {
    $live = Get-CimInstance Win32_Process -Filter ("ProcessId=" + $processId) -ErrorAction Stop
    if ($null -eq $live) { return $null }
    throw
  }
}

function AttestedAutomationProcessIds {
  $main = @(Get-CimInstance Win32_Process -Filter ("ProcessId=" + $pidValue))
  if ($main.Count -ne 1 -or [string]::IsNullOrWhiteSpace([string]$main[0].ExecutablePath)) {
    throw 'The supplied QDevBot main process is unavailable or has no executable identity.'
  }
  $currentSid = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
  $mainOwnerSid = ProcessOwnerSid $main[0] $pidValue
  if ($null -eq $mainOwnerSid) { throw 'The supplied QDevBot main process exited during owner attestation.' }
  if ($mainOwnerSid -ne $currentSid) { throw 'The supplied QDevBot main process is not owned by the current user.' }
  $expectedExecutable = [IO.Path]::GetFullPath([string]$main[0].ExecutablePath)
  $escapedProcessName = ([string]$main[0].Name).Replace("'", "''")
  $rows = @(Get-CimInstance Win32_Process -Filter ("Name='" + $escapedProcessName + "'"))
  $allowed = New-Object 'System.Collections.Generic.HashSet[int]'
  [void]$allowed.Add($pidValue)
  do {
    $added = $false
    foreach ($process in $rows) {
      $candidatePid = [int]$process.ProcessId
      if ($allowed.Contains($candidatePid) -or -not $allowed.Contains([int]$process.ParentProcessId)) { continue }
      if ([string]::IsNullOrWhiteSpace([string]$process.ExecutablePath) -or
          -not [StringComparer]::OrdinalIgnoreCase.Equals([IO.Path]::GetFullPath([string]$process.ExecutablePath), $expectedExecutable)) { continue }
      $ownerSid = ProcessOwnerSid $process $candidatePid
      if ($null -eq $ownerSid) { continue }
      if ($ownerSid -ne $currentSid) { throw 'A QDevBot descendant process is not owned by the current user.' }
      [void]$allowed.Add($candidatePid)
      $added = $true
    }
  } while ($added)
  $allowed | ForEach-Object { [int]$_ }
}

$attestedProcessIds = [int[]]@(AttestedAutomationProcessIds)

function ProcessWindows {
  $result = New-Object 'System.Collections.Generic.List[Windows.Automation.AutomationElement]'
  $windows = [Windows.Automation.AutomationElement]::RootElement.FindAll(
    [Windows.Automation.TreeScope]::Children,
    [Windows.Automation.Condition]::TrueCondition
  )
  foreach ($window in $windows) {
    if ($attestedProcessIds -contains [int]$window.Current.ProcessId) { [void]$result.Add($window) }
  }
  return $result
}

function DialogWindow([int]$timeoutMs) {
  $deadline = [DateTime]::UtcNow.AddMilliseconds($timeoutMs)
  do {
    $windows = ProcessWindows
    foreach ($window in $windows) {
      $isModal = $false
      try {
        $windowPattern = $window.GetCurrentPattern([Windows.Automation.WindowPattern]::Pattern)
        $isModal = [bool]$windowPattern.Current.IsModal
      } catch {}
      if ($isModal) { return $window }
    }
    # A Code OSS webview provider can block descendant traversal. Check every
    # top-level window for the native modal before using the button fallback.
    foreach ($window in $windows) {
      $nodes = $window.FindAll([Windows.Automation.TreeScope]::Descendants, $buttonCondition)
      $alertLabels = New-Object System.Collections.Generic.List[string]
      foreach ($node in $nodes) {
        if ($node.Current.IsEnabled) {
          $canonicalLabel = CanonicalAlertLabel ([string]$node.Current.Name)
          if ($null -ne $canonicalLabel -and -not $alertLabels.Contains($canonicalLabel)) {
            [void]$alertLabels.Add($canonicalLabel)
          }
        }
      }
      if ($alertLabels.Count -ge 2) { return $window }
    }
    Start-Sleep -Milliseconds 100
  } while ([DateTime]::UtcNow -lt $deadline)
  throw 'The exact QDevBot native Windows dialog did not appear.'
}

function Descendants($root) {
  return $root.FindAll([Windows.Automation.TreeScope]::Descendants, [Windows.Automation.Condition]::TrueCondition)
}

function InvokeButton($dialog, [string]$automationId, [string]$labelPattern) {
  foreach ($node in $dialog.FindAll([Windows.Automation.TreeScope]::Descendants, $buttonCondition)) {
    if (-not $node.Current.IsEnabled) { continue }
    if (($automationId -and $node.Current.AutomationId -eq $automationId) -or ($labelPattern -and $node.Current.Name -match $labelPattern)) {
      $pattern = $node.GetCurrentPattern([Windows.Automation.InvokePattern]::Pattern)
      $pattern.Invoke()
      return
    }
  }
  throw 'The requested enabled Windows dialog button was not found.'
}

function InvokeAlertButton($dialog, [string]$canonicalLabel) {
  $requestedLabel = CanonicalAlertLabel $canonicalLabel
  if ($null -eq $requestedLabel) {
    throw 'The requested Windows alert label is unsupported.'
  }
  foreach ($node in $dialog.FindAll([Windows.Automation.TreeScope]::Descendants, $buttonCondition)) {
    if (-not $node.Current.IsEnabled) { continue }
    if ((CanonicalAlertLabel ([string]$node.Current.Name)) -eq $requestedLabel) {
      $pattern = $node.GetCurrentPattern([Windows.Automation.InvokePattern]::Pattern)
      $pattern.Invoke()
      return
    }
  }
  throw 'The requested enabled Windows alert button was not found.'
}

$mode = $env:QDEVBOT_UIA_MODE
if ($mode -eq 'safety-snapshot') {
  $rows = New-Object System.Collections.Generic.List[object]
  $stopNameCondition = New-Object Windows.Automation.PropertyCondition([Windows.Automation.AutomationElement]::NameProperty, 'Stop Experiment')
  $stopCondition = [Windows.Automation.AndCondition]::new([Windows.Automation.Condition[]]@($buttonCondition, $stopNameCondition))
  foreach ($window in (ProcessWindows)) {
    $node = $window.FindFirst([Windows.Automation.TreeScope]::Descendants, $stopCondition)
    if ($null -eq $node) { continue }
    for ($index = 0; $null -ne $node -and $index -lt 8; $index += 1) {
      $ariaRole = ''
      try { $ariaRole = [string]$node.GetCurrentPropertyValue([Windows.Automation.AutomationElement]::AriaRoleProperty, $true) } catch {}
      [void]$rows.Add([pscustomobject]@{
        role = $(if ([string]::IsNullOrWhiteSpace($ariaRole)) { [string]$node.Current.ControlType.ProgrammaticName } else { 'ARIA.' + $ariaRole })
        subrole = [string]$node.Current.ClassName
        identifier = [string]$node.Current.AutomationId
        name = [string]$node.Current.Name
        description = [string]$node.Current.HelpText
        enabled = [bool]$node.Current.IsEnabled
      })
      if ($node.Current.Name -eq 'Emergency Stop') { break }
      $node = [Windows.Automation.TreeWalker]::ControlViewWalker.GetNextSibling($node)
    }
    break
  }
  ConvertTo-Json -InputObject @($rows | ForEach-Object { $_ }) -Compress -Depth 3
  exit 0
}
if ($mode -eq 'snapshot') {
  $rows = New-Object System.Collections.Generic.List[object]
  $windows = ProcessWindows
  foreach ($window in $windows) {
    $all = New-Object System.Collections.Generic.List[object]
    [void]$all.Add($window)
    foreach ($node in (Descendants $window)) { [void]$all.Add($node) }
    foreach ($node in $all) {
      $ariaRole = ''
      try { $ariaRole = [string]$node.GetCurrentPropertyValue([Windows.Automation.AutomationElement]::AriaRoleProperty, $true) } catch {}
      [void]$rows.Add([pscustomobject]@{
        role = $(if ([string]::IsNullOrWhiteSpace($ariaRole)) { [string]$node.Current.ControlType.ProgrammaticName } else { 'ARIA.' + $ariaRole })
        subrole = [string]$node.Current.ClassName
        identifier = [string]$node.Current.AutomationId
        name = [string]$node.Current.Name
        description = [string]$node.Current.HelpText
        enabled = [bool]$node.Current.IsEnabled
      })
      if ($rows.Count -ge 5000) { break }
    }
    if ($rows.Count -ge 5000) { break }
  }
  $snapshot = @($rows | ForEach-Object { $_ })
  ConvertTo-Json -InputObject $snapshot -Compress -Depth 3
  exit 0
}

$dialog = DialogWindow 15000
if ($mode -eq 'cancel') {
  InvokeButton $dialog '2' '^(Cancel|取消)$'
  exit 0
}
if ($mode -eq 'select-path') {
  $edit = $null
  foreach ($node in (Descendants $dialog)) {
    if ($node.Current.ControlType -ne $controlEdit -or -not $node.Current.IsEnabled) { continue }
    if (@('1148', 'FileNameControlHost') -contains $node.Current.AutomationId -or $node.Current.Name -match 'File name|文件名|Folder|文件夹') {
      $edit = $node
      break
    }
  }
  if ($null -eq $edit) { throw 'The Windows file dialog filename field was not found.' }
  $value = $edit.GetCurrentPattern([Windows.Automation.ValuePattern]::Pattern)
  $value.SetValue($env:QDEVBOT_UIA_PATH)
  InvokeButton $dialog '1' '^(Open|Save|Select Folder|Select|打开|保存|选择文件夹|选择)$'
  exit 0
}
if ($mode -eq 'buttons') {
  $labels = New-Object System.Collections.Generic.List[string]
  foreach ($node in $dialog.FindAll([Windows.Automation.TreeScope]::Descendants, $buttonCondition)) {
    if ($node.Current.IsEnabled) {
      $canonicalLabel = CanonicalAlertLabel ([string]$node.Current.Name)
      if ($null -ne $canonicalLabel -and -not $labels.Contains($canonicalLabel)) {
        [void]$labels.Add($canonicalLabel)
      }
    }
  }
  ConvertTo-Json -InputObject @($labels | ForEach-Object { $_ }) -Compress
  exit 0
}
if ($mode -eq 'press-label') {
  InvokeAlertButton $dialog $env:QDEVBOT_UIA_LABEL
  exit 0
}
throw 'Unknown Windows UI Automation operation.'
`, {
    QDEVBOT_WINDOW_PID: String(pid),
    QDEVBOT_UIA_MODE: mode,
    ...values,
  }, mode === "snapshot" ? 90_000 : 60_000);
  return output ? JSON.parse(output) : null;
}

function windowsNativeFileDialog(mode: "cancel" | "select-path", pid: number, path?: string): void {
  if (!Number.isSafeInteger(pid) || pid <= 1) throw new Error(`Invalid Windows process identity: ${pid}`);
  runWindowsPowerShell(String.raw`
[Console]::OutputEncoding = [Text.Encoding]::UTF8
$ErrorActionPreference = 'Stop'
Add-Type @'
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using System.Text;

public static class QDevBotNativeFileDialog {
  private const uint ButtonClick = 0x00F5;
  private const uint SetText = 0x000C;
  private delegate bool EnumWindowProc(IntPtr window, IntPtr state);

  [DllImport("user32.dll")] private static extern bool EnumWindows(EnumWindowProc callback, IntPtr state);
  [DllImport("user32.dll")] private static extern bool EnumChildWindows(IntPtr parent, EnumWindowProc callback, IntPtr state);
  [DllImport("user32.dll")] private static extern uint GetWindowThreadProcessId(IntPtr window, out uint processId);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] private static extern int GetClassName(IntPtr window, StringBuilder value, int maximum);
  [DllImport("user32.dll")] private static extern int GetDlgCtrlID(IntPtr window);
  [DllImport("user32.dll")] private static extern bool IsWindow(IntPtr window);
  [DllImport("user32.dll")] private static extern bool IsWindowVisible(IntPtr window);
  [DllImport("user32.dll")] private static extern bool IsWindowEnabled(IntPtr window);
  [DllImport("user32.dll", SetLastError = true)] private static extern bool PostMessage(IntPtr window, uint message, IntPtr wParam, IntPtr lParam);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] private static extern IntPtr SendMessage(IntPtr window, uint message, IntPtr wParam, string value);

  private static string ClassName(IntPtr window) {
    var value = new StringBuilder(128);
    GetClassName(window, value, value.Capacity);
    return value.ToString();
  }

  private static IntPtr FindControl(IntPtr root, int id, string className) {
    var result = IntPtr.Zero;
    EnumWindowProc callback = delegate(IntPtr candidate, IntPtr unused) {
      if (GetDlgCtrlID(candidate) == id && ClassName(candidate) == className && IsWindowVisible(candidate) && IsWindowEnabled(candidate)) {
        result = candidate;
        return false;
      }
      return true;
    };
    EnumChildWindows(root, callback, IntPtr.Zero);
    return result;
  }

  private static bool OwnedBy(IntPtr window, int processId) {
    uint owner;
    GetWindowThreadProcessId(window, out owner);
    return owner == (uint)processId;
  }

  public static IntPtr[] Find(int[] processIds) {
    var allowed = new HashSet<uint>();
    foreach (var processId in processIds) {
      if (processId > 1) allowed.Add((uint)processId);
    }
    var matches = new List<IntPtr>();
    EnumWindowProc callback = delegate(IntPtr candidate, IntPtr unused) {
      uint owner;
      GetWindowThreadProcessId(candidate, out owner);
      if (allowed.Contains(owner) && ClassName(candidate) == "#32770" && IsWindowVisible(candidate)
          && FindControl(candidate, 1, "Button") != IntPtr.Zero && FindControl(candidate, 2, "Button") != IntPtr.Zero) {
        matches.Add(candidate);
      }
      return true;
    };
    EnumWindows(callback, IntPtr.Zero);
    return matches.ToArray();
  }

  public static int Owner(IntPtr dialog) {
    uint owner;
    GetWindowThreadProcessId(dialog, out owner);
    return (int)owner;
  }

  public static bool SetSelectedPath(IntPtr dialog, int processId, string path) {
    if (!OwnedBy(dialog, processId)) return false;
    var edit = FindControl(dialog, 1148, "Edit");
    if (edit == IntPtr.Zero) edit = FindControl(dialog, 1152, "Edit");
    return OwnedBy(dialog, processId) && edit != IntPtr.Zero && SendMessage(edit, SetText, IntPtr.Zero, path) != IntPtr.Zero;
  }

  public static bool Invoke(IntPtr dialog, int processId, int id) {
    if (!OwnedBy(dialog, processId)) return false;
    var button = FindControl(dialog, id, "Button");
    return OwnedBy(dialog, processId) && button != IntPtr.Zero && PostMessage(button, ButtonClick, IntPtr.Zero, IntPtr.Zero);
  }

  public static bool Exists(IntPtr dialog) { return IsWindow(dialog); }
}
'@

function AttestedPackageProcessIds {
  $mainPid = [int]$env:QDEVBOT_WINDOW_PID
  $rows = @(Get-CimInstance Win32_Process -Filter "Name='QDevBot Desktop.exe'")
  $main = @($rows | Where-Object { [int]$_.ProcessId -eq $mainPid })
  if ($main.Count -ne 1 -or [string]::IsNullOrWhiteSpace([string]$main[0].ExecutablePath)) {
    throw 'The supplied QDevBot main process is unavailable or has no executable identity.'
  }
  $currentSid = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
  function ProcessOwnerSid($process, [int]$processId) {
    try {
      $owner = Invoke-CimMethod -InputObject $process -MethodName GetOwnerSid -ErrorAction Stop
      return [string]$owner.Sid
    } catch {
      $live = Get-CimInstance Win32_Process -Filter ("ProcessId=" + $processId) -ErrorAction Stop
      if ($null -eq $live) { return $null }
      throw
    }
  }
  $mainOwnerSid = ProcessOwnerSid $main[0] $mainPid
  if ($null -eq $mainOwnerSid) { throw 'The supplied QDevBot main process exited during owner attestation.' }
  if ($mainOwnerSid -ne $currentSid) { throw 'The supplied QDevBot main process is not owned by the current user.' }
  $expectedExecutable = [IO.Path]::GetFullPath([string]$main[0].ExecutablePath)
  $allowed = New-Object 'System.Collections.Generic.HashSet[int]'
  [void]$allowed.Add($mainPid)
  do {
    $added = $false
    foreach ($process in $rows) {
      $candidatePid = [int]$process.ProcessId
      if ($allowed.Contains($candidatePid) -or -not $allowed.Contains([int]$process.ParentProcessId)) { continue }
      if ([string]::IsNullOrWhiteSpace([string]$process.ExecutablePath) -or
          -not [StringComparer]::OrdinalIgnoreCase.Equals([IO.Path]::GetFullPath([string]$process.ExecutablePath), $expectedExecutable)) { continue }
      $ownerSid = ProcessOwnerSid $process $candidatePid
      if ($null -eq $ownerSid) { continue }
      if ($ownerSid -ne $currentSid) { throw 'A QDevBot descendant process is not owned by the current user.' }
      [void]$allowed.Add($candidatePid)
      $added = $true
    }
  } while ($added)
  $allowed | ForEach-Object { [int]$_ }
}

$attestedPids = [int[]]@(AttestedPackageProcessIds)
$deadline = [DateTime]::UtcNow.AddSeconds(15)
do {
  $dialogs = @([QDevBotNativeFileDialog]::Find($attestedPids))
  if ($dialogs.Count -gt 1) { throw 'More than one exact QDevBot native file dialog was visible.' }
  if ($dialogs.Count -eq 1) { $dialog = $dialogs[0]; break }
  Start-Sleep -Milliseconds 50
} while ([DateTime]::UtcNow -lt $deadline)
if ($null -eq $dialog) { throw 'The exact QDevBot native Windows file dialog did not appear in the attested package process tree.' }
$dialogOwner = [QDevBotNativeFileDialog]::Owner($dialog)
$attestedPids = [int[]]@(AttestedPackageProcessIds)
if ($attestedPids -notcontains $dialogOwner) { throw 'The exact QDevBot native Windows file dialog changed process ownership.' }

if ($env:QDEVBOT_UIA_MODE -eq 'select-path' -and
    -not [QDevBotNativeFileDialog]::SetSelectedPath($dialog, $dialogOwner, $env:QDEVBOT_UIA_PATH)) {
  throw 'The exact QDevBot native Windows file dialog did not accept the selected path.'
}
$button = if ($env:QDEVBOT_UIA_MODE -eq 'cancel') { 2 } else { 1 }
if (-not [QDevBotNativeFileDialog]::Invoke($dialog, $dialogOwner, $button)) {
  throw 'The exact QDevBot native Windows file dialog button could not be invoked.'
}
$deadline = [DateTime]::UtcNow.AddSeconds(10)
while ([QDevBotNativeFileDialog]::Exists($dialog) -and [DateTime]::UtcNow -lt $deadline) {
  Start-Sleep -Milliseconds 50
}
if ([QDevBotNativeFileDialog]::Exists($dialog)) { throw 'The exact QDevBot native Windows file dialog did not close.' }
`, {
    QDEVBOT_WINDOW_PID: String(pid),
    QDEVBOT_UIA_MODE: mode,
    ...(path === undefined ? {} : { QDEVBOT_UIA_PATH: path }),
  }, 30_000);
}

export function cancelWindowsNativePanel(pid: number): void {
  windowsNativeFileDialog("cancel", pid);
}

export function selectWindowsNativePanelPath(pid: number, path: string): void {
  windowsNativeFileDialog("select-path", pid, path);
}

function windowsNativeAlertAutomation(mode: "buttons" | "press-label", pid: number, label?: string): unknown {
  if (!Number.isSafeInteger(pid) || pid <= 1) throw new Error(`Invalid Windows process identity: ${pid}`);
  const output = runWindowsPowerShell(String.raw`
[Console]::OutputEncoding = [Text.Encoding]::UTF8
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName UIAutomationClient
Add-Type -AssemblyName UIAutomationTypes
Add-Type @'
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using System.Text;

public static class QDevBotNativeAlertWindow {
  private delegate bool EnumWindowProc(IntPtr window, IntPtr state);
  [DllImport("user32.dll")] private static extern bool EnumWindows(EnumWindowProc callback, IntPtr state);
  [DllImport("user32.dll")] private static extern uint GetWindowThreadProcessId(IntPtr window, out uint processId);
  [DllImport("user32.dll")] private static extern IntPtr GetWindow(IntPtr window, uint command);
  [DllImport("user32.dll")] private static extern bool IsWindowVisible(IntPtr window);
  [DllImport("user32.dll")] private static extern IntPtr SendMessage(IntPtr window, uint message, IntPtr wParam, IntPtr lParam);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] private static extern int GetClassName(IntPtr window, StringBuilder text, int length);

  public static long[] Find(uint expectedPid) {
    var handles = new List<long>();
    EnumWindows((window, state) => {
      uint pid;
      GetWindowThreadProcessId(window, out pid);
      if (pid != expectedPid || !IsWindowVisible(window)) return true;
      var className = new StringBuilder(256);
      GetClassName(window, className, className.Capacity);
      if (className.ToString() != "#32770") return true;
      var owner = GetWindow(window, 4);
      uint ownerPid;
      GetWindowThreadProcessId(owner, out ownerPid);
      if (owner != IntPtr.Zero && ownerPid == expectedPid) handles.Add(window.ToInt64());
      return true;
    }, IntPtr.Zero);
    return handles.ToArray();
  }

  public static void Click(long dialogHandle, int buttonId) {
    const uint TaskDialogClickButton = 0x0400 + 102;
    SendMessage(new IntPtr(dialogHandle), TaskDialogClickButton, new IntPtr(buttonId), IntPtr.Zero);
  }
}
'@

function CanonicalAlertLabel([string]$label) {
  if ([string]::IsNullOrWhiteSpace($label)) { return $null }
  switch -Regex ($label.Trim()) {
    '^Retry$' { return 'Retry' }
    '^重试(?:\(&?R\)|（&?R）)?$' { return 'Retry' }
    '^Diagnostics$' { return 'Diagnostics' }
    '^Quit$' { return 'Quit' }
    '^Cancel$' { return 'Cancel' }
    '^Leave Running$' { return 'Leave Running' }
    '^Stop then Quit$' { return 'Stop then Quit' }
    default { return $null }
  }
}

if ([string]::IsNullOrWhiteSpace($env:QDEVBOT_EXPECTED_PACKAGE_EXECUTABLE)) {
  throw 'QDEVBOT_EXPECTED_PACKAGE_EXECUTABLE is required for native alert attestation.'
}
$process = Get-Process -Id ([int]$env:QDEVBOT_WINDOW_PID) -ErrorAction Stop
$actualExecutable = [IO.Path]::GetFullPath([string]$process.MainModule.FileName)
$expectedExecutable = [IO.Path]::GetFullPath($env:QDEVBOT_EXPECTED_PACKAGE_EXECUTABLE)
if (-not [StringComparer]::OrdinalIgnoreCase.Equals($actualExecutable, $expectedExecutable)) {
  throw 'The native alert owner is not the expected QDevBot package executable.'
}

$deadline = [DateTime]::UtcNow.AddSeconds(15)
$dialogHandle = 0L
do {
  $candidates = @([QDevBotNativeAlertWindow]::Find([uint32]$env:QDEVBOT_WINDOW_PID))
  if ($candidates.Count -gt 1) { throw 'Multiple owned QDevBot native alert windows are visible.' }
  if ($candidates.Count -eq 1) {
    $dialogHandle = [long]$candidates[0]
    break
  }
  Start-Sleep -Milliseconds 50
} while ([DateTime]::UtcNow -lt $deadline)
if ($dialogHandle -eq 0) { throw 'The exact owned QDevBot native alert window did not appear.' }

$dialog = [Windows.Automation.AutomationElement]::FromHandle([IntPtr]$dialogHandle)
$controls = $dialog.FindAll([Windows.Automation.TreeScope]::Descendants, [Windows.Automation.Condition]::TrueCondition)
if ($env:QDEVBOT_UIA_MODE -eq 'buttons') {
  $labels = New-Object System.Collections.Generic.List[string]
  foreach ($control in $controls) {
    if (-not $control.Current.IsEnabled) { continue }
    $canonicalLabel = CanonicalAlertLabel ([string]$control.Current.Name)
    if ($null -ne $canonicalLabel -and -not $labels.Contains($canonicalLabel)) { [void]$labels.Add($canonicalLabel) }
  }
  ConvertTo-Json -InputObject @($labels | ForEach-Object { $_ }) -Compress
  exit 0
}
if ($env:QDEVBOT_UIA_MODE -eq 'press-label') {
  $requestedLabel = CanonicalAlertLabel $env:QDEVBOT_UIA_LABEL
  if ($null -eq $requestedLabel) { throw 'The requested Windows alert label is unsupported.' }
  foreach ($control in $controls) {
    if (-not $control.Current.IsEnabled -or (CanonicalAlertLabel ([string]$control.Current.Name)) -ne $requestedLabel) { continue }
    $automationId = [string]$control.Current.AutomationId
    if ($automationId -notmatch '^CommandButton_(\d+)$') {
      throw 'The requested Windows alert control has an invalid TaskDialog button identity.'
    }
    [QDevBotNativeAlertWindow]::Click($dialogHandle, [int]$Matches[1])
    exit 0
  }
  throw 'The requested enabled Windows alert button was not found.'
}
throw 'Unknown Windows native alert operation.'
`, {
    QDEVBOT_WINDOW_PID: String(pid),
    QDEVBOT_UIA_MODE: mode,
    ...(label === undefined ? {} : { QDEVBOT_UIA_LABEL: label }),
  }, 25_000);
  return output ? JSON.parse(output) : null;
}

export function windowsNativeAlertButtons(pid: number): string[] {
  const result = windowsNativeAlertAutomation("buttons", pid);
  if (!Array.isArray(result) || result.some((value) => typeof value !== "string")) {
    throw new Error("Windows UI Automation returned invalid native alert buttons.");
  }
  return result as string[];
}

export function clickWindowsNativeAlertButton(pid: number, label: string): void {
  windowsNativeAlertAutomation("press-label", pid, label);
}

export function windowsAccessibilitySnapshot(pid: number): WindowsAutomationNode[] {
  const result = windowsAutomation("snapshot", pid);
  if (!Array.isArray(result)) throw new Error("Windows UI Automation returned an invalid accessibility snapshot.");
  return result as WindowsAutomationNode[];
}

export function windowsSafetyAccessibilitySnapshot(pid: number): WindowsAutomationNode[] {
  const result = windowsAutomation("safety-snapshot", pid);
  if (!Array.isArray(result)) throw new Error("Windows UI Automation returned an invalid safety accessibility snapshot.");
  return result as WindowsAutomationNode[];
}
