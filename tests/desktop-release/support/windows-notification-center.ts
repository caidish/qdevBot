import { runWindowsPowerShell } from "./windows-shell.js";

export type WindowsNotificationCard = {
  identity: string;
  label: string;
};

export type WindowsProtocolRegistration = {
  restore(): void;
};

const automationScript = String.raw`
[Console]::OutputEncoding = [Text.Encoding]::UTF8
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName UIAutomationClient
Add-Type -AssemblyName UIAutomationTypes
Add-Type @'
using System;
using System.Runtime.InteropServices;
public static class QDevBotNotificationKeys {
  [StructLayout(LayoutKind.Sequential)] public struct INPUT { public uint type; public InputUnion U; }
  [StructLayout(LayoutKind.Explicit)] public struct InputUnion {
    [FieldOffset(0)] public MOUSEINPUT mouse;
    [FieldOffset(0)] public KEYBDINPUT keyboard;
    [FieldOffset(0)] public HARDWAREINPUT hardware;
  }
  [StructLayout(LayoutKind.Sequential)] public struct MOUSEINPUT { public int dx; public int dy; public uint mouseData; public uint flags; public uint time; public IntPtr extra; }
  [StructLayout(LayoutKind.Sequential)] public struct KEYBDINPUT { public ushort key; public ushort scan; public uint flags; public uint time; public IntPtr extra; }
  [StructLayout(LayoutKind.Sequential)] public struct HARDWAREINPUT { public uint message; public ushort low; public ushort high; }
  [DllImport("user32.dll", SetLastError=true)] public static extern uint SendInput(uint count, INPUT[] inputs, int size);
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll", SetLastError=true)] public static extern bool SetCursorPos(int x, int y);
  [DllImport("user32.dll")] public static extern IntPtr SetThreadDpiAwarenessContext(IntPtr context);
  public static void Toggle() {
    ushort key = Environment.OSVersion.Version.Build >= 22000 ? (ushort)0x4E : (ushort)0x41;
    INPUT[] values = new INPUT[4];
    values[0].type = values[1].type = values[2].type = values[3].type = 1;
    values[0].U.keyboard.key = 0x5B;
    values[1].U.keyboard.key = key;
    values[2].U.keyboard.key = key; values[2].U.keyboard.flags = 2;
    values[3].U.keyboard.key = 0x5B; values[3].U.keyboard.flags = 2;
    if (SendInput((uint)values.Length, values, Marshal.SizeOf(typeof(INPUT))) != values.Length) {
      throw new System.ComponentModel.Win32Exception(Marshal.GetLastWin32Error(), "Notification Center hotkey delivery failed");
    }
  }
  public static void Click(int x, int y) {
    IntPtr previous = SetThreadDpiAwarenessContext(new IntPtr(-4));
    try {
      if (!SetCursorPos(x, y)) throw new System.ComponentModel.Win32Exception(Marshal.GetLastWin32Error(), "Notification pointer positioning failed");
      System.Threading.Thread.Sleep(150);
      INPUT[] values = new INPUT[2];
      values[0].type = values[1].type = 0;
      values[0].U.mouse.flags = 2;
      values[1].U.mouse.flags = 4;
      if (SendInput((uint)values.Length, values, Marshal.SizeOf(typeof(INPUT))) != values.Length) {
        throw new System.ComponentModel.Win32Exception(Marshal.GetLastWin32Error(), "Notification pointer activation failed");
      }
    } finally {
      if (previous != IntPtr.Zero) SetThreadDpiAwarenessContext(previous);
    }
  }
}
'@

$allCondition = [Windows.Automation.Condition]::TrueCondition
$descendants = [Windows.Automation.TreeScope]::Descendants
$buttonType = [Windows.Automation.ControlType]::Button
$notificationItemType = [Windows.Automation.ControlType]::ListItem

function NotificationRoot {
  # Windows 11 omits the Notification Center CoreWindow from RootElement's
  # tree, but exposes its complete UIA subtree when addressed by HWND.
  $handle = [QDevBotNotificationKeys]::GetForegroundWindow()
  if ($handle -eq [IntPtr]::Zero) { return $null }
  try {
    $candidate = [Windows.Automation.AutomationElement]::FromHandle($handle)
    $condition = New-Object Windows.Automation.PropertyCondition([Windows.Automation.AutomationElement]::AutomationIdProperty, 'NotificationCenterGrid')
    if ($null -ne $candidate.FindFirst($descendants, $condition)) { return $candidate }
  } catch {}
  return $null
}

function WaitForState([bool]$open, [int]$timeoutMs) {
  $deadline = [DateTime]::UtcNow.AddMilliseconds($timeoutMs)
  do {
    $present = $null -ne (NotificationRoot)
    if ($present -eq $open) { return }
    Start-Sleep -Milliseconds 50
  } while ([DateTime]::UtcNow -lt $deadline)
  throw 'Windows Notification Center did not reach the requested state.'
}

function OpenCenter {
  if ($null -ne (NotificationRoot)) { return }
  [QDevBotNotificationKeys]::Toggle()
  WaitForState $true 5000
}

function CloseCenter {
  if ($null -eq (NotificationRoot)) { return }
  [QDevBotNotificationKeys]::Toggle()
  WaitForState $false 5000
}

function ElementLabel($element) {
  $parts = New-Object System.Collections.Generic.List[string]
  foreach ($node in @($element) + @($element.FindAll($descendants, $allCondition))) {
    foreach ($value in @([string]$node.Current.Name, [string]$node.Current.HelpText)) {
      if (-not [string]::IsNullOrWhiteSpace($value) -and -not $parts.Contains($value.Trim())) { [void]$parts.Add($value.Trim()) }
    }
  }
  return ($parts -join ' ').Trim()
}

function DismissButton($element) {
  foreach ($node in $element.FindAll($descendants, $allCondition)) {
    if ($node.Current.ControlType -ne $buttonType -or -not $node.Current.IsEnabled) { continue }
    $identity = ([string]$node.Current.AutomationId) + ' ' + ([string]$node.Current.Name)
    if ($identity -match '(?i)Dismiss|Close|Remove|Clear') { return $node }
  }
  return $null
}

function NotificationCards {
  $center = NotificationRoot
  if ($null -eq $center) { return @() }
  $walker = [Windows.Automation.TreeWalker]::ControlViewWalker
  $byIdentity = @{}
  foreach ($node in $center.FindAll($descendants, $allCondition)) {
    $seed = (([string]$node.Current.Name) + ' ' + ([string]$node.Current.HelpText)).Trim()
    if ($seed -notmatch '(?i)QDevBot') { continue }
    $candidate = $node
    for ($depth = 0; $depth -lt 8; $depth++) {
      $dismiss = DismissButton $candidate
      if ($null -ne $dismiss) { break }
      $parent = $walker.GetParent($candidate)
      if ($null -eq $parent -or $parent -eq $center) { break }
      $candidate = $parent
    }
    $runtime = @($candidate.GetRuntimeId()) -join '-'
    $label = ElementLabel $candidate
    if ($candidate.Current.ControlType -eq $notificationItemType -and $runtime.Length -ge 8 -and $label -match '(?i)QDevBot' -and $null -ne (DismissButton $candidate)) {
      $byIdentity[$runtime] = [pscustomobject]@{ identity = $runtime; label = $label; element = $candidate }
    }
  }
  return @($byIdentity.Values)
}

function ExactCard([string]$identity, [string]$label) {
  $cards = @(NotificationCards)
  $identityMatches = @($cards | Where-Object { $_.identity -eq $identity -and $_.label -eq $label })
  if ($identityMatches.Count -eq 1) { return $identityMatches[0] }
  # UIA RuntimeIds can rotate while Notification Center animates a new card.
  # The full visible label remains exact, and ambiguity still fails closed.
  $labelMatches = @($cards | Where-Object { $_.label -eq $label })
  if ($labelMatches.Count -eq 1) { return $labelMatches[0] }
  throw 'QDevBot notification card identity is no longer present'
}

function InvokeElement($element) {
  $pattern = $null
  if ($element.TryGetCurrentPattern([Windows.Automation.InvokePattern]::Pattern, [ref]$pattern)) {
    ([Windows.Automation.InvokePattern]$pattern).Invoke(); return
  }
  if ($element.TryGetCurrentPattern([Windows.Automation.SelectionItemPattern]::Pattern, [ref]$pattern)) {
    ([Windows.Automation.SelectionItemPattern]$pattern).Select(); return
  }
  $element.SetFocus()
  Add-Type -AssemblyName System.Windows.Forms
  [System.Windows.Forms.SendKeys]::SendWait('{ENTER}')
}

function ActivateElement($element) {
  $pattern = $null
  if ($element.TryGetCurrentPattern([Windows.Automation.InvokePattern]::Pattern, [ref]$pattern)) {
    ([Windows.Automation.InvokePattern]$pattern).Invoke(); return
  }
  $contentCondition = New-Object Windows.Automation.PropertyCondition([Windows.Automation.AutomationElement]::AutomationIdProperty, 'Content')
  $content = $element.FindFirst($descendants, $contentCondition)
  if ($null -eq $content) { throw 'The exact QDevBot notification has no visible content body.' }
  $bounds = $content.Current.BoundingRectangle
  if ($bounds.Width -lt 1 -or $bounds.Height -lt 1 -or $element.Current.IsOffscreen) {
    throw 'The exact QDevBot notification is not visibly clickable.'
  }
  # Older notification hosts may omit InvokePattern. Click the exact Content
  # child so the group header cannot consume the activation.
  $x = [int][Math]::Round($bounds.Left + ($bounds.Width * 0.5))
  $y = [int][Math]::Round($bounds.Top + ($bounds.Height * 0.5))
  [QDevBotNotificationKeys]::Click($x, $y)
}

$mode = $env:QDEVBOT_NOTIFICATION_MODE
if ($mode -eq 'state') {
  [pscustomobject]@{ open = ($null -ne (NotificationRoot)) } | ConvertTo-Json -Compress
  exit 0
}
if ($mode -eq 'open') { OpenCenter; exit 0 }
if ($mode -eq 'close') { CloseCenter; exit 0 }
OpenCenter
if ($mode -eq 'list') {
  $rows = @(NotificationCards | ForEach-Object { [pscustomobject]@{ identity = $_.identity; label = $_.label } })
  ConvertTo-Json -InputObject @($rows) -Compress -Depth 3
  exit 0
}
$card = ExactCard $env:QDEVBOT_NOTIFICATION_ID $env:QDEVBOT_NOTIFICATION_LABEL
if ($mode -eq 'dismiss') {
  $button = DismissButton $card.element
  if ($null -eq $button) { throw 'The exact QDevBot notification has no dismiss action.' }
  InvokeElement $button
  exit 0
}
if ($mode -eq 'activate') {
  ActivateElement $card.element
  exit 0
}
throw 'Unknown Windows notification operation.'
`;

function runNotificationMode(mode: string, card?: WindowsNotificationCard): string {
  return runWindowsPowerShell(automationScript, {
    QDEVBOT_NOTIFICATION_MODE: mode,
    ...(card ? {
      QDEVBOT_NOTIFICATION_ID: card.identity,
      QDEVBOT_NOTIFICATION_LABEL: card.label,
    } : {}),
  }, 30_000);
}

export function windowsNotificationCenterIsOpen(): boolean {
  try {
    const value = JSON.parse(runNotificationMode("state")) as { open?: unknown };
    return value.open === true;
  } catch {
    return false;
  }
}

export function openWindowsNotificationCenter(): void {
  runNotificationMode("open");
}

export function closeWindowsNotificationCenter(): void {
  runNotificationMode("close");
}

export function readWindowsQdevbotNotificationCards(): WindowsNotificationCard[] {
  const value: unknown = JSON.parse(runNotificationMode("list") || "[]");
  if (!Array.isArray(value)) throw new Error("Windows Notification Center returned an invalid QDevBot card list.");
  return value.map((item) => {
    if (!item || typeof item !== "object") throw new Error("Windows Notification Center returned an invalid QDevBot card.");
    const card = item as Record<string, unknown>;
    if (typeof card.identity !== "string" || !/^[0-9-]{8,128}$/.test(card.identity)
      || typeof card.label !== "string" || !card.label.trim()) {
      throw new Error("Windows Notification Center returned an incomplete QDevBot card.");
    }
    return { identity: card.identity, label: card.label.trim() };
  });
}

export function dismissWindowsQdevbotNotification(card: WindowsNotificationCard): void {
  runNotificationMode("dismiss", card);
}

export function activateWindowsQdevbotNotification(card: WindowsNotificationCard): void {
  runNotificationMode("activate", card);
}

export function registerWindowsNotificationProtocolForTest(
  executable: string,
  userDataDirectory: string,
): WindowsProtocolRegistration {
  const evidence = JSON.parse(runWindowsPowerShell(String.raw`
$ErrorActionPreference = 'Stop'
$keyPath = 'Software\Classes\qdevbot-desktop\shell\open\command'
$key = [Microsoft.Win32.Registry]::CurrentUser.OpenSubKey($keyPath, $true)
if ($null -eq $key) { throw 'The installed QDevBot URL protocol registration is missing.' }
try {
  $prior = [string]$key.GetValue($null, $null, [Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames)
  if ($prior -notmatch '^"[^\"]+\\QDevBot Desktop\.exe" "--open-url" "--" "%1"$') {
    throw 'Refusing to replace a URL protocol registration not owned by the QDevBot installer.'
  }
  $executable = [IO.Path]::GetFullPath($env:QDEVBOT_PROTOCOL_EXECUTABLE)
  $userData = [IO.Path]::GetFullPath($env:QDEVBOT_PROTOCOL_USER_DATA)
  if (-not [IO.File]::Exists($executable) -or $executable.Contains('"') -or $userData.Contains('"')) {
    throw 'The test URL protocol target is invalid.'
  }
  $temporary = '"' + $executable + '" "--user-data-dir=' + $userData + '" "--disable-updates" "--open-url" "--" "%1"'
  $key.SetValue($null, $temporary, [Microsoft.Win32.RegistryValueKind]::String)
  if ([string]$key.GetValue($null) -ne $temporary) { throw 'The test URL protocol registration did not persist.' }
  [pscustomobject]@{ prior = $prior; temporary = $temporary } | ConvertTo-Json -Compress
} finally {
  $key.Dispose()
}
`, {
    QDEVBOT_PROTOCOL_EXECUTABLE: executable,
    QDEVBOT_PROTOCOL_USER_DATA: userDataDirectory,
  })) as { prior?: unknown; temporary?: unknown };
  if (typeof evidence.prior !== "string" || typeof evidence.temporary !== "string") {
    throw new Error("Windows returned invalid QDevBot URL protocol registration evidence.");
  }
  let restored = false;
  return {
    restore(): void {
      if (restored) return;
      runWindowsPowerShell(String.raw`
$ErrorActionPreference = 'Stop'
$keyPath = 'Software\Classes\qdevbot-desktop\shell\open\command'
$key = [Microsoft.Win32.Registry]::CurrentUser.OpenSubKey($keyPath, $true)
if ($null -eq $key) { throw 'The QDevBot URL protocol registration disappeared during the test.' }
try {
  if ([string]$key.GetValue($null) -ne $env:QDEVBOT_PROTOCOL_TEMPORARY) {
    throw 'Refusing to overwrite a QDevBot URL protocol registration changed by another process.'
  }
  $key.SetValue($null, $env:QDEVBOT_PROTOCOL_PRIOR, [Microsoft.Win32.RegistryValueKind]::String)
  if ([string]$key.GetValue($null) -ne $env:QDEVBOT_PROTOCOL_PRIOR) { throw 'The installed QDevBot URL protocol registration was not restored.' }
} finally {
  $key.Dispose()
}
`, {
        QDEVBOT_PROTOCOL_PRIOR: evidence.prior,
        QDEVBOT_PROTOCOL_TEMPORARY: evidence.temporary,
      });
      restored = true;
    },
  };
}
