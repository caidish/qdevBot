import { execFileSync } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { ElectronApplication } from "@playwright/test";
import {
  cancelWindowsNativePanel,
  clickWindowsNativeAlertButton,
  closeWindowsProcessWindow,
  selectWindowsNativePanelPath,
  windowsAccessibilitySnapshot,
  windowsSafetyAccessibilitySnapshot,
  windowsNativeAlertButtons,
} from "./windows-shell.js";

const axHelperSource = fileURLToPath(new URL("./macos-ax-snapshot.swift", import.meta.url));
let compiledAxHelper: string | null = null;

/**
 * Builds the Swift helper on first use rather than on import.
 *
 * Compiling at module scope made importing this file require the macOS
 * toolchain, so every packaged suite that merely mentions it died while
 * Playwright was still collecting tests — on Windows the whole release run
 * failed with `spawnSync /usr/bin/xcrun ENOENT` before a single oracle could
 * say what it needed. Deferring the build keeps the import harmless and moves
 * the platform requirement to the moment the helper is actually used.
 */
function axHelperBinary(): string {
  if (process.platform !== "darwin") {
    throw new Error("The accessibility snapshot helper drives the macOS AX API and has no Windows equivalent.");
  }
  if (compiledAxHelper) return compiledAxHelper;
  const directory = mkdtempSync(join(tmpdir(), "qdevbot-macos-ax-"));
  const binary = join(directory, "qdevbot-macos-ax-snapshot");
  execFileSync("/usr/bin/xcrun", ["swiftc", "-O", axHelperSource, "-o", binary], {
    timeout: 120_000,
    stdio: "pipe",
  });
  process.once("exit", () => rmSync(directory, { recursive: true, force: true }));
  compiledAxHelper = binary;
  return binary;
}

function requirePid(pid: number | undefined): string {
  if (!Number.isSafeInteger(pid) || (pid ?? 0) <= 1) throw new Error(`Exact packaged application PID is unavailable: ${String(pid)}`);
  return String(pid);
}

const exactProcess = `
on exactProcess(processId)
  tell application "System Events"
    set matches to every process whose unix id is processId
    if (count of matches) is not 1 then error "Exact QDevBot packaged process is unavailable"
    return item 1 of matches
  end tell
end exactProcess
`;

const waitForPanel = `${exactProcess}
on waitForPanel(processId)
  set processRef to exactProcess(processId)
  tell application "System Events"
    tell processRef
      set frontmost to true
      repeat with attempt from 1 to 150
        if (exists sheet 1 of window 1) or (exists window 1 whose subrole is "AXDialog") then return
        delay 0.1
      end repeat
      error "QDevBot native open panel did not appear"
    end tell
  end tell
end waitForPanel
`;

const waitForPanelDismissal = `
on waitForPanelDismissal(processId)
  repeat with attempt from 1 to 150
    set processRef to exactProcess(processId)
    tell application "System Events"
      tell processRef
        if not (exists window 1) then return
        set hasSheet to exists sheet 1 of window 1
        set hasDialog to exists window 1 whose subrole is "AXDialog"
      end tell
    end tell
    if not hasSheet and not hasDialog then return
    delay 0.1
  end repeat
  error "QDevBot native panel did not dismiss"
end waitForPanelDismissal
`;

export function closeQdevbotNativeWindow(pid: number | undefined): void {
  if (process.platform === "win32") {
    closeWindowsProcessWindow(Number(requirePid(pid)));
    return;
  }
  const processId = requirePid(pid);
  const activationScript = `
ObjC.import("AppKit")

function run(argv) {
  const processId = Number(argv[0])
  const application = $.NSRunningApplication.runningApplicationWithProcessIdentifier(processId)
  if (!application) throw new Error("Exact QDevBot packaged process is unavailable")
  if (!application.activateWithOptions(3)) {
    throw new Error("Exact QDevBot process rejected AppKit activation")
  }
}
`;
  execFileSync("/usr/bin/osascript", ["-l", "JavaScript", "-e", activationScript, processId], { stdio: "pipe", timeout: 20_000 });
  const script = `${exactProcess}
on run argv
  set processId to (item 1 of argv) as integer
  set processRef to exactProcess(processId)
  tell application "System Events"
    set frontmost of processRef to true
    try
      tell window 1 of processRef to perform action "AXRaise"
    end try
    set exactFrontmost to false
    repeat with attempt from 1 to 50
      if (unix id of (first process whose frontmost is true)) is processId then
        set exactFrontmost to true
        exit repeat
      end if
      delay 0.1
    end repeat
    if not exactFrontmost then return "targeted"
    tell processRef to keystroke "w" using {command down}
    return "frontmost"
  end tell
end run
`;
  const delivery = execFileSync("/usr/bin/osascript", ["-e", script, processId], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    timeout: 20_000,
  }).trim();
  if (delivery === "frontmost") return;
  if (delivery !== "targeted") throw new Error(`Unexpected native close delivery: ${delivery}`);
  postCommandKeyToProcess(processId, 13);
}

function postCommandKeyToProcess(processId: string, virtualKey: number): void {
  const targetedCommandKey = `
import CoreGraphics
import Foundation

guard CommandLine.arguments.count == 3,
      let processId = Int32(CommandLine.arguments[1]),
      let virtualKey = UInt16(CommandLine.arguments[2]) else { exit(64) }
let source = CGEventSource(stateID: .combinedSessionState)
for keyDown in [true, false] {
  guard let event = CGEvent(keyboardEventSource: source, virtualKey: CGKeyCode(virtualKey), keyDown: keyDown) else { exit(65) }
  event.flags = .maskCommand
  event.postToPid(processId)
}
`;
  execFileSync("/usr/bin/swift", ["-e", targetedCommandKey, processId, String(virtualKey)], { stdio: "pipe", timeout: 30_000 });
}

export async function requestQdevbotNativeQuit(application: ElectronApplication, pid: number | undefined): Promise<void> {
  if (process.platform === "win32") {
    await application.evaluate(({ BrowserWindow, Menu }) => {
      const item = Menu.getApplicationMenu()?.getMenuItemById("qdevbot.quit");
      const window = BrowserWindow.getFocusedWindow();
      if (!item?.click || !item.enabled || !item.visible || !window) {
        throw new Error("Packaged Quit QDevBot Desktop menu command is unavailable");
      }
      item.click(item, window, { triggeredByAccelerator: false } as never);
    });
    return;
  }
  postCommandKeyToProcess(requirePid(pid), 12);
}

export function cancelQdevbotNativePanel(pid: number | undefined): void {
  if (process.platform === "win32") {
    cancelWindowsNativePanel(Number(requirePid(pid)));
    return;
  }
  pressEnabledDialogButtonByIdentifier(pid, "CancelButton");
  waitForQdevbotNativePanelDismissal(pid);
}

export function selectInQdevbotNativePanel(
  pid: number | undefined,
  path: string,
  options: { resolveSymlinks?: boolean } = {},
): void {
  const canonical = options.resolveSymlinks === false ? resolve(path) : realpathSync(path);
  if (process.platform === "win32") {
    selectWindowsNativePanelPath(Number(requirePid(pid)), canonical);
    return;
  }
  const script = `${waitForPanel}
on run argv
  set processId to (item 1 of argv) as integer
  set targetPath to item 2 of argv
  set processRef to exactProcess(processId)
  waitForPanel(processId)
  tell application "System Events"
    tell processRef
      set focusedElement to missing value
      repeat with shortcutAttempt from 1 to 5
        keystroke "g" using {command down, shift down}
        repeat with focusAttempt from 1 to 30
          set candidate to value of attribute "AXFocusedUIElement"
          try
            if value of attribute "AXIdentifier" of candidate is "PathTextField" then
              set focusedElement to candidate
              exit repeat
            end if
          end try
          delay 0.1
        end repeat
        if focusedElement is not missing value then exit repeat
      end repeat
      if focusedElement is missing value then error "Go to Folder path field did not appear"
      set value of focusedElement to targetPath
      key code 36
    end tell
  end tell
end run
`;
  try {
    execFileSync("/usr/bin/osascript", ["-e", script, requirePid(pid), canonical], { stdio: "pipe", timeout: 40_000 });
  } catch (error) {
    const snapshot = qdevbotMacOsAxSnapshot(pid)
      .filter((node) => node.identifier || /Dialog|Sheet|TextField|Button/.test(`${node.role} ${node.subrole}`))
      .slice(0, 200);
    throw new Error(`macOS path selection failed: ${String(error)}\nPanel accessibility snapshot: ${JSON.stringify(snapshot)}`);
  }
  pressEnabledDialogButtonByIdentifier(pid, "OKButton");
  waitForQdevbotNativePanelDismissal(pid);
}

function waitForQdevbotNativePanelDismissal(pid: number | undefined): void {
  const dismissalScript = `${exactProcess}${waitForPanelDismissal}
on run argv
  waitForPanelDismissal((item 1 of argv) as integer)
end run
`;
  execFileSync("/usr/bin/osascript", ["-e", dismissalScript, requirePid(pid)], { stdio: "pipe", timeout: 20_000 });
}

function pressEnabledDialogButtonByIdentifier(pid: number | undefined, identifier: string): void {
  execFileSync(axHelperBinary(), ["wait-press-enabled-dialog-button-id", requirePid(pid), identifier, "15000"], {
    stdio: "pipe",
    timeout: 20_000,
  });
}

export function qdevbotNativeAlertButtons(pid: number | undefined): string[] {
  if (process.platform === "win32") return windowsNativeAlertButtons(Number(requirePid(pid)));
  const deadline = Date.now() + 15_000;
  do {
    const output = execFileSync(axHelperBinary(), ["dialog-buttons", requirePid(pid)], {
      encoding: "utf8",
      timeout: 20_000,
    }).trim();
    const parsed: unknown = output ? JSON.parse(output) : [];
    if (!Array.isArray(parsed) || parsed.some((label) => typeof label !== "string")) {
      throw new Error("macOS AX helper returned invalid native dialog buttons.");
    }
    if (parsed.length > 0) return parsed as string[];
  } while (Date.now() < deadline);
  throw new Error("QDevBot native alert did not appear");
}

export function clickQdevbotNativeAlertButton(pid: number | undefined, label: string): void {
  if (process.platform === "win32") {
    clickWindowsNativeAlertButton(Number(requirePid(pid)), label);
    return;
  }
  execFileSync(axHelperBinary(), ["press-dialog-button", requirePid(pid), label], { stdio: "pipe", timeout: 20_000 });
}

export type MacOsAxNode = { role: string; subrole: string; identifier: string; name: string; description: string; enabled: boolean };

export function qdevbotMacOsAxSnapshot(pid: number | undefined): MacOsAxNode[] {
  if (process.platform === "win32") return windowsAccessibilitySnapshot(Number(requirePid(pid)));
  const output = execFileSync(axHelperBinary(), ["snapshot", requirePid(pid)], { encoding: "utf8", timeout: 30_000 }).trim();
  const parsed: unknown = output ? JSON.parse(output) : [];
  if (!Array.isArray(parsed)) throw new Error("macOS AX helper returned an invalid snapshot.");
  return parsed as MacOsAxNode[];
}

export function qdevbotNativeSafetyAxSnapshot(pid: number | undefined): MacOsAxNode[] {
  if (process.platform === "win32") return windowsSafetyAccessibilitySnapshot(Number(requirePid(pid)));
  return qdevbotMacOsAxSnapshot(pid);
}
