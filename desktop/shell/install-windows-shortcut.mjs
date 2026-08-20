/**
 * Registers the packaged Windows app with the Windows notification platform.
 *
 * Windows shows a desktop application's toasts only when the shell can map the
 * calling process back to an installed application, and the only mapping it
 * accepts is a Start Menu shortcut whose System.AppUserModel.ID equals the id
 * the process declares. The phase-one package is a plain directory with no
 * installer, so nothing ever creates that shortcut, and patch 0006 raises
 * notifications that Windows then discards. Neither side reports an error:
 * `Notification.isSupported()` is true, `show()` returns, and the toast is
 * simply never delivered. This step supplies the missing half.
 *
 * It is deliberately not part of the packager. Writing into a user's Start Menu
 * is not a build side effect, and a build that silently alters the desktop
 * environment cannot be reproduced or audited.
 */

import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { shellCacheDir } from "./integrity.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(HERE, "..", "..");

/** Resolved absolutely: PATH lookup would let any earlier entry answer for the shell. */
function powershellExecutable() {
  const root = process.env.SystemRoot ?? process.env.windir;
  if (!root) throw new Error("SystemRoot is not set; refusing to resolve powershell.exe from PATH.");
  const path = join(root, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  if (!existsSync(path)) throw new Error(`Windows PowerShell is missing: ${path}`);
  return path;
}

/**
 * The packaged product.json, not the source overlay: the id that matters is the
 * one the shipped binary declares to Electron, and a shortcut agreeing with the
 * source while disagreeing with the package would look correct and deliver
 * nothing.
 */
function readPackagedProduct(appPath) {
  const path = join(appPath, "resources", "app", "product.json");
  if (!existsSync(path)) throw new Error(`Packaged product.json is missing; package the app first: ${path}`);
  const product = JSON.parse(readFileSync(path, "utf8"));
  for (const field of ["win32AppUserModelId", "win32ShellNameShort", "nameLong"]) {
    if (typeof product[field] !== "string" || product[field].length === 0) {
      throw new Error(`Packaged product.json has no usable ${field}.`);
    }
  }
  return product;
}

/**
 * WScript.Shell can create a shortcut but cannot set System.AppUserModel.ID, so
 * the link has to be built through IShellLink and IPropertyStore directly. The
 * script reads the id back out of the saved file rather than trusting the write.
 */
function shortcutScript() {
  return String.raw`
param(
  [Parameter(Mandatory=$true)][string]$LinkPath,
  [Parameter(Mandatory=$true)][string]$Target,
  [Parameter(Mandatory=$true)][string]$WorkingDirectory,
  [Parameter(Mandatory=$true)][string]$Description,
  [Parameter(Mandatory=$true)][string]$Aumid,
  [Parameter(Mandatory=$false)][AllowEmptyString()][string]$Arguments = ''
)
$ErrorActionPreference = 'Stop'

Add-Type -Language CSharp @'
using System;
using System.Runtime.InteropServices;
using System.Text;

namespace QDevBotShortcut {
  [ComImport, Guid("00021401-0000-0000-C000-000000000046")]
  public class ShellLink { }

  [ComImport, InterfaceType(ComInterfaceType.InterfaceIsIUnknown),
   Guid("000214F9-0000-0000-C000-000000000046")]
  public interface IShellLinkW {
    void GetPath([Out, MarshalAs(UnmanagedType.LPWStr)] StringBuilder f, int cch, IntPtr fd, uint flags);
    void GetIDList(out IntPtr ppidl);
    void SetIDList(IntPtr pidl);
    void GetDescription([Out, MarshalAs(UnmanagedType.LPWStr)] StringBuilder n, int cch);
    void SetDescription([MarshalAs(UnmanagedType.LPWStr)] string n);
    void GetWorkingDirectory([Out, MarshalAs(UnmanagedType.LPWStr)] StringBuilder d, int cch);
    void SetWorkingDirectory([MarshalAs(UnmanagedType.LPWStr)] string d);
    void GetArguments([Out, MarshalAs(UnmanagedType.LPWStr)] StringBuilder a, int cch);
    void SetArguments([MarshalAs(UnmanagedType.LPWStr)] string a);
    void GetHotkey(out short k);
    void SetHotkey(short k);
    void GetShowCmd(out int c);
    void SetShowCmd(int c);
    void GetIconLocation([Out, MarshalAs(UnmanagedType.LPWStr)] StringBuilder p, int cch, out int i);
    void SetIconLocation([MarshalAs(UnmanagedType.LPWStr)] string p, int i);
    void SetRelativePath([MarshalAs(UnmanagedType.LPWStr)] string p, uint r);
    void Resolve(IntPtr hwnd, uint flags);
    void SetPath([MarshalAs(UnmanagedType.LPWStr)] string p);
  }

  [ComImport, InterfaceType(ComInterfaceType.InterfaceIsIUnknown),
   Guid("0000010b-0000-0000-C000-000000000046")]
  public interface IPersistFile {
    void GetClassID(out Guid id);
    [PreserveSig] int IsDirty();
    void Load([MarshalAs(UnmanagedType.LPWStr)] string f, uint mode);
    void Save([MarshalAs(UnmanagedType.LPWStr)] string f, [MarshalAs(UnmanagedType.Bool)] bool remember);
    void SaveCompleted([MarshalAs(UnmanagedType.LPWStr)] string f);
    void GetCurFile([Out, MarshalAs(UnmanagedType.LPWStr)] out string f);
  }

  [StructLayout(LayoutKind.Sequential)]
  public struct PropertyKey { public Guid fmtid; public uint pid; }

  [StructLayout(LayoutKind.Explicit)]
  public struct PropVariant {
    [FieldOffset(0)] public ushort vt;
    [FieldOffset(8)] public IntPtr p;
  }

  [ComImport, InterfaceType(ComInterfaceType.InterfaceIsIUnknown),
   Guid("886d8eeb-8cf2-4446-8d02-cdba1dbdcf99")]
  public interface IPropertyStore {
    void GetCount(out uint c);
    void GetAt(uint i, out PropertyKey k);
    void GetValue(ref PropertyKey k, out PropVariant v);
    void SetValue(ref PropertyKey k, ref PropVariant v);
    void Commit();
  }

  public static class Api {
    // System.AppUserModel.ID
    static PropertyKey AumidKey = new PropertyKey {
      fmtid = new Guid("9F4C2855-9F79-4B39-A8D0-E1D42DE1D5F3"), pid = 5 };
    const ushort VT_LPWSTR = 31;

    public static void Create(string linkPath, string target, string workDir,
                              string description, string aumid, string arguments) {
      var link = (IShellLinkW)new ShellLink();
      link.SetPath(target);
      link.SetArguments(arguments);
      link.SetWorkingDirectory(workDir);
      link.SetDescription(description);
      link.SetIconLocation(target, 0);

      var store = (IPropertyStore)link;
      var value = new PropVariant { vt = VT_LPWSTR, p = Marshal.StringToCoTaskMemUni(aumid) };
      try {
        store.SetValue(ref AumidKey, ref value);
        store.Commit();
      } finally { Marshal.FreeCoTaskMem(value.p); }

      ((IPersistFile)link).Save(linkPath, true);
    }

    public static string ReadAumid(string linkPath) {
      var link = (IShellLinkW)new ShellLink();
      ((IPersistFile)link).Load(linkPath, 0);
      PropVariant value;
      ((IPropertyStore)link).GetValue(ref AumidKey, out value);
      return value.vt == VT_LPWSTR ? Marshal.PtrToStringUni(value.p) : "";
    }

    public static string ReadTarget(string linkPath) {
      var link = (IShellLinkW)new ShellLink();
      ((IPersistFile)link).Load(linkPath, 0);
      var buffer = new StringBuilder(1024);
      link.GetPath(buffer, buffer.Capacity, IntPtr.Zero, 0);
      return buffer.ToString();
    }

    public static string ReadArguments(string linkPath) {
      var link = (IShellLinkW)new ShellLink();
      ((IPersistFile)link).Load(linkPath, 0);
      var buffer = new StringBuilder(1024);
      link.GetArguments(buffer, buffer.Capacity);
      return buffer.ToString();
    }
  }
}
'@

[QDevBotShortcut.Api]::Create($LinkPath, $Target, $WorkingDirectory, $Description, $Aumid, $Arguments)

# Report what the saved file actually contains, so the caller verifies the
# shortcut rather than the intent to write one.
[pscustomobject]@{
  linkPath  = $LinkPath
  aumid     = [QDevBotShortcut.Api]::ReadAumid($LinkPath)
  target    = [QDevBotShortcut.Api]::ReadTarget($LinkPath)
  arguments = [QDevBotShortcut.Api]::ReadArguments($LinkPath)
} | ConvertTo-Json -Compress
`;
}

/**
 * Asks Windows where these folders are instead of assembling them from APPDATA
 * or USERPROFILE. Both are routinely redirected — by OneDrive, by roaming
 * profiles, by group policy — and a shortcut written to the assembled path on
 * such a machine lands somewhere the user never looks while the tool reports
 * success.
 */
function shellFolders() {
  const stdout = execFileSync(powershellExecutable(), [
    "-NoProfile", "-NonInteractive", "-Command",
    "[pscustomobject]@{"
    + " programs = [Environment]::GetFolderPath('Programs');"
    + " desktop = [Environment]::GetFolderPath('Desktop') } | ConvertTo-Json -Compress",
  ], { encoding: "utf8" });
  const folders = JSON.parse(stdout.trim().split(/\r?\n/).at(-1));
  for (const name of ["programs", "desktop"]) {
    if (typeof folders[name] !== "string" || folders[name].length === 0) {
      throw new Error(`Windows did not report a ${name} folder.`);
    }
  }
  return folders;
}

export function installWindowsShortcut(options = {}) {
  if (process.platform !== "win32") {
    throw new Error(`This step registers a Windows Start Menu entry and only runs on win32 (this host: ${process.platform}).`);
  }

  const repoRoot = options.repoRoot ?? REPO_ROOT;
  const cacheDir = shellCacheDir(repoRoot, options.cacheDir);
  const arch = options.arch ?? process.arch;
  const appPath = options.appPath ?? join(cacheDir, `VSCode-win32-${arch}`);
  if (!existsSync(appPath)) {
    throw new Error(`Packaged Windows app is missing; run desktop:package:windows first: ${appPath}`);
  }

  const product = readPackagedProduct(appPath);
  const executable = join(appPath, `${product.nameLong}.exe`);
  if (!existsSync(executable)) throw new Error(`Packaged executable is missing: ${executable}`);

  const folders = shellFolders();
  const fileName = `${product.win32ShellNameShort}.lnk`;
  const everyLocation = [
    // The Start Menu entry keeps the plain launch an application icon is
    // expected to perform.
    { location: "start-menu", linkPath: join(folders.programs, fileName), arguments: "" },
    // The Desktop entry exists to glance at the project, and a bare launch adds
    // a second workbench window to the running instance every time it is
    // clicked. --reuse-window raises the existing window instead, and still
    // opens normally when nothing is running.
    { location: "desktop", linkPath: join(folders.desktop, fileName), arguments: "--reuse-window" },
  ];

  if (options.remove) {
    // Clears every location this tool can write rather than only the ones the
    // current flags name, so --remove cannot leave a stale copy behind that
    // still points at a package the user believes they uninstalled.
    return {
      removed: true,
      entries: everyLocation.map(({ location, linkPath }) => {
        const existed = existsSync(linkPath);
        if (existed) rmSync(linkPath);
        return { location, linkPath, existed };
      }),
    };
  }

  // The Start Menu entry is the one Windows maps toasts through, so it is
  // always written; the Desktop copy is convenience and stays opt-in.
  const wanted = everyLocation.filter(({ location }) => location === "start-menu" || options.desktop);

  const scriptDir = mkdtempSync(join(tmpdir(), "qdevbot-shortcut-"));
  const scriptPath = join(scriptDir, "install-shortcut.ps1");
  const entries = [];
  try {
    writeFileSync(scriptPath, shortcutScript(), "utf8");
    for (const { location, linkPath, arguments: shortcutArguments } of wanted) {
      const stdout = execFileSync(powershellExecutable(), [
        "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass",
        "-File", scriptPath,
        "-LinkPath", linkPath,
        "-Target", executable,
        "-WorkingDirectory", appPath,
        "-Description", product.nameLong,
        "-Aumid", product.win32AppUserModelId,
        "-Arguments", shortcutArguments,
      ], { encoding: "utf8" });
      const reported = JSON.parse(stdout.trim().split(/\r?\n/).at(-1));

      // A shortcut that exists but carries the wrong id is the failure this
      // whole step exists to prevent, and it is invisible from the desktop.
      if (reported.aumid !== product.win32AppUserModelId) {
        throw new Error(
          `The ${location} shortcut was written without the expected AppUserModelID:`
          + ` expected ${JSON.stringify(product.win32AppUserModelId)}, read back ${JSON.stringify(reported.aumid)}.`,
        );
      }
      if (resolve(reported.target) !== resolve(executable)) {
        throw new Error(
          `The ${location} shortcut points somewhere else: expected ${executable}, read back ${reported.target}.`,
        );
      }
      // A dropped argument changes what clicking the icon does while the
      // shortcut still looks correct, so it is verified like the rest.
      if ((reported.arguments ?? "") !== shortcutArguments) {
        throw new Error(
          `The ${location} shortcut did not keep its arguments:`
          + ` expected ${JSON.stringify(shortcutArguments)}, read back ${JSON.stringify(reported.arguments ?? "")}.`,
        );
      }
      entries.push({ location, linkPath, arguments: shortcutArguments });
    }
  } finally {
    rmSync(scriptDir, { recursive: true, force: true });
  }

  return {
    removed: false,
    entries,
    target: executable,
    appUserModelId: product.win32AppUserModelId,
  };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  try {
    const args = process.argv.slice(2);
    const known = new Set(["--remove", "--desktop"]);
    const unknown = args.find((argument) => !known.has(argument));
    if (unknown) throw new Error(`Unknown argument: ${unknown}`);

    const result = installWindowsShortcut({
      remove: args.includes("--remove"),
      desktop: args.includes("--desktop"),
    });
    if (result.removed) {
      for (const entry of result.entries) {
        console.log(`[install-windows-shortcut] ${entry.existed ? "removed" : "already absent"} (${entry.location}): ${entry.linkPath}`);
      }
    } else {
      for (const entry of result.entries) {
        const suffix = entry.arguments ? `  (${entry.arguments})` : "";
        console.log(`[install-windows-shortcut] ${entry.location}: ${entry.linkPath}${suffix}`);
      }
      console.log(`[install-windows-shortcut] target: ${result.target}`);
      console.log(`[install-windows-shortcut] aumid:  ${result.appUserModelId} (read back from every saved file)`);
    }
  } catch (error) {
    console.error(`[install-windows-shortcut] FAILED: ${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  }
}
