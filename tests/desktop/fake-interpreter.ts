import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";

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

function shimSource(nodePath: string, scriptPath: string): string {
  return `using System;
using System.Diagnostics;
using System.IO;
using System.Text;

static class QdevbotFakeInterpreter {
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
    string argumentFile = Path.Combine(Path.GetTempPath(), "qdevbot-fake-argv-" + Guid.NewGuid().ToString("N") + ".json");
    StringBuilder payload = new StringBuilder("[");
    for (int index = 0; index < arguments.Length; index++) {
      if (index > 0) payload.Append(',');
      payload.Append(Json(arguments[index]));
    }
    File.WriteAllText(argumentFile, payload.Append(']').ToString(), new UTF8Encoding(false));
    ProcessStartInfo start = new ProcessStartInfo(@"${nodePath}", "\\"" + @"${scriptPath}" + "\\" \\"" + argumentFile + "\\"");
    start.UseShellExecute = false;
    start.EnvironmentVariables["QDEVBOT_FAKE_INTERPRETER_PID"] = Process.GetCurrentProcess().Id.ToString();
    Process child = Process.Start(start);
    child.WaitForExit();
    try { File.Delete(argumentFile); } catch (IOException) { } catch (UnauthorizedAccessException) { }
    return child.ExitCode;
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
  if (!existsSync(CSC)) throw new Error(`A fake interpreter needs the .NET Framework compiler at ${CSC}.`);
  writeFileSync(scriptPath, [
    `const args = JSON.parse(require("node:fs").readFileSync(process.argv[2], "utf8"));`,
    `const shimPid = Number(process.env.QDEVBOT_FAKE_INTERPRETER_PID);`,
    `if (Number.isSafeInteger(shimPid) && shimPid > 0) Object.defineProperty(process, "pid", { value: shimPid });`,
    `process.argv = [process.execPath, __filename, ...args];`,
    body,
  ].join("\n"), "utf8");
  writeFileSync(sourcePath, shimSource(process.execPath, scriptPath), "utf8");
  execFileSync(CSC, ["/nologo", "/optimize+", "/target:exe", `/out:${executablePath}`, sourcePath], { stdio: "pipe" });
  return executablePath;
}
