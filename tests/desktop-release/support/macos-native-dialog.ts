import { execFileSync } from "node:child_process";
import { realpathSync } from "node:fs";
import { basename, dirname } from "node:path";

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

export function cancelQdevbotNativePanel(pid: number | undefined): void {
  const script = `${waitForPanel}
on run argv
  set processId to (item 1 of argv) as integer
  set processRef to exactProcess(processId)
  waitForPanel(processId)
  tell application "System Events" to tell processRef to key code 53
end run
`;
  execFileSync("/usr/bin/osascript", ["-e", script, requirePid(pid)], { stdio: "pipe", timeout: 20_000 });
}

export function selectInQdevbotNativePanel(pid: number | undefined, path: string): void {
  const canonical = realpathSync(path);
  const script = `${waitForPanel}
on run argv
  set processId to (item 1 of argv) as integer
  set targetPath to item 2 of argv
  set processRef to exactProcess(processId)
  waitForPanel(processId)
  tell application "System Events"
    tell processRef
      keystroke "g" using {command down, shift down}
      delay 0.3
      keystroke targetPath
      key code 36
      delay 0.5
      key code 36
    end tell
  end tell
end run
`;
  execFileSync("/usr/bin/osascript", ["-e", script, requirePid(pid), canonical], { stdio: "pipe", timeout: 20_000 });
}

export function saveInQdevbotNativePanel(pid: number | undefined, path: string): void {
  const parent = realpathSync(dirname(path));
  const name = basename(path);
  const script = `${waitForPanel}
on run argv
  set processId to (item 1 of argv) as integer
  set targetDirectory to item 2 of argv
  set targetName to item 3 of argv
  set processRef to exactProcess(processId)
  waitForPanel(processId)
  tell application "System Events"
    tell processRef
      keystroke "g" using {command down, shift down}
      delay 0.3
      keystroke targetDirectory
      key code 36
      delay 0.5
      keystroke "a" using {command down}
      keystroke targetName
      key code 36
    end tell
  end tell
end run
`;
  execFileSync("/usr/bin/osascript", ["-e", script, requirePid(pid), parent, name], { stdio: "pipe", timeout: 20_000 });
}

const waitForAlert = `${exactProcess}
on waitForAlert(processId)
  set processRef to exactProcess(processId)
  tell application "System Events"
    tell processRef
      set frontmost to true
      repeat with attempt from 1 to 150
        if exists sheet 1 of window 1 then return sheet 1 of window 1
        if exists window 1 whose subrole is "AXDialog" then return first window whose subrole is "AXDialog"
        delay 0.1
      end repeat
      error "QDevBot native alert did not appear"
    end tell
  end tell
end waitForAlert
`;

export function qdevbotNativeAlertButtons(pid: number | undefined): string[] {
  const script = `${waitForAlert}
on run argv
  set processId to (item 1 of argv) as integer
  set alertRef to waitForAlert(processId)
  tell application "System Events"
    set labels to {}
    repeat with buttonRef in buttons of alertRef
      set end of labels to name of buttonRef as text
    end repeat
  end tell
  set AppleScript's text item delimiters to ASCII character 30
  return labels as text
end run
`;
  const output = execFileSync("/usr/bin/osascript", ["-e", script, requirePid(pid)], {
    encoding: "utf8",
    timeout: 20_000,
  }).trim();
  return output ? output.split(String.fromCharCode(30)) : [];
}

export function clickQdevbotNativeAlertButton(pid: number | undefined, label: string): void {
  const script = `${waitForAlert}
on run argv
  set processId to (item 1 of argv) as integer
  set buttonLabel to item 2 of argv
  set alertRef to waitForAlert(processId)
  tell application "System Events"
    if not (exists button buttonLabel of alertRef) then error "QDevBot native alert button is missing: " & buttonLabel
    click button buttonLabel of alertRef
  end tell
end run
`;
  execFileSync("/usr/bin/osascript", ["-e", script, requirePid(pid), label], { stdio: "pipe", timeout: 20_000 });
}

export type MacOsAxNode = { role: string; name: string; description: string; enabled: boolean };

export function qdevbotMacOsAxSnapshot(pid: number | undefined): MacOsAxNode[] {
  const script = `
on safeText(valueRef)
  try
    return valueRef as text
  on error
    return ""
  end try
end safeText
on run argv
  set processId to (item 1 of argv) as integer
  tell application "System Events"
    set matches to every process whose unix id is processId
    if (count of matches) is not 1 then error "Exact QDevBot packaged process is unavailable"
    tell item 1 of matches
      set frontmost to true
      set rows to {}
      repeat with elementRef in entire contents of window 1
        try
          set roleValue to my safeText(role of elementRef)
          set nameValue to my safeText(name of elementRef)
          set descriptionValue to my safeText(description of elementRef)
          set enabledValue to my safeText(enabled of elementRef)
          set end of rows to roleValue & (ASCII character 31) & nameValue & (ASCII character 31) & descriptionValue & (ASCII character 31) & enabledValue
        end try
      end repeat
    end tell
  end tell
  set AppleScript's text item delimiters to ASCII character 30
  return rows as text
end run
`;
  const output = execFileSync("/usr/bin/osascript", ["-e", script, requirePid(pid)], { encoding: "utf8", timeout: 30_000 }).trim();
  return output ? output.split(String.fromCharCode(30)).map((row) => {
    const [role = "", name = "", description = "", enabled = "false"] = row.split(String.fromCharCode(31));
    return { role, name, description, enabled: enabled === "true" };
  }) : [];
}
