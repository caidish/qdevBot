import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { NativeFrameCapture, NativeFrameObservation } from "./native-first-frame.js";
import { windowsFrameworkAssemblyPath } from "./windows-shell.js";

let compiledHelper: string | null = null;

// After the frames, the helper waits for one complete accessibility walk of the window that began after the
// last frame. Touching the webview's host nodes costs seconds each while the app is still busy; a complete
// walk measured 117 s on the Windows release host.
export const FINAL_ACCESSIBILITY_WALK_BUDGET_MS = 180_000;

function helperBinary(): string {
  if (compiledHelper) return compiledHelper;
  const systemRoot = process.env.SystemRoot ?? process.env.WINDIR;
  if (!systemRoot) throw new Error("SystemRoot is required for Windows compositor capture.");
  const compiler = [
    join(systemRoot, "Microsoft.NET", "Framework64", "v4.0.30319", "csc.exe"),
    join(systemRoot, "Microsoft.NET", "Framework", "v4.0.30319", "csc.exe"),
  ].find(existsSync);
  if (!compiler) throw new Error("The in-box x64 C# compiler is required for Windows compositor capture.");
  const directory = mkdtempSync(join(tmpdir(), "qdevbot-windows-first-frame-"));
  const executable = join(directory, "qdevbot-windows-first-frame.exe");
  const references = [
    "System.Drawing.dll",
    "System.Web.Extensions.dll",
    windowsFrameworkAssemblyPath("UIAutomationClient.dll"),
    windowsFrameworkAssemblyPath("UIAutomationTypes.dll"),
  ];
  execFileSync(compiler, [
    "/nologo", "/optimize+", "/target:exe", "/platform:x64",
    ...references.map((reference) => `/reference:${reference}`),
    `/out:${executable}`,
    fileURLToPath(new URL("./windows-native-first-frame.cs", import.meta.url)),
  ], { encoding: "utf8", stdio: "pipe", timeout: 60_000 });
  process.once("exit", () => rmSync(directory, { recursive: true, force: true }));
  compiledHelper = executable;
  return executable;
}

async function runHelper(args: string[], environment: Record<string, string>, timeoutMs: number): Promise<string> {
  const child = spawn(helperBinary(), args, { env: environment, stdio: ["ignore", "pipe", "pipe"] });
  let stdout = "";
  let stderr = "";
  child.stdout.setEncoding("utf8"); child.stderr.setEncoding("utf8");
  child.stdout.on("data", (chunk: string) => { stdout += chunk; });
  child.stderr.on("data", (chunk: string) => { stderr += chunk; });
  let timer: ReturnType<typeof setTimeout> | undefined;
  const exit = await Promise.race([
    new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolvePromise) => child.once("exit", (code, signal) => resolvePromise({ code, signal }))),
    new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => { child.kill("SIGKILL"); reject(new Error("Windows compositor capture exceeded its bounded runtime.")); }, timeoutMs);
    }),
  ]).finally(() => { if (timer) clearTimeout(timer); });
  if (exit.code !== 0) {
    const evidenceTail = stdout.trim().slice(-2_000);
    throw new Error(`Windows compositor capture failed (${String(exit.code ?? exit.signal)}): ${stderr.trim().slice(0, 2_000)}\nEvidence tail: ${evidenceTail}`);
  }
  return stdout;
}

export async function captureEarliestWindowsFrames(input: {
  executable: string;
  userData: string;
  environment: Record<string, string>;
  args?: string[];
  maxFrames?: number;
  timeoutMs?: number;
  minimumCaptureMs?: number;
  /** 0 skips the final accessibility walk. */
  finalAccessibilityWalkMs?: number;
}): Promise<NativeFrameCapture> {
  const timeoutMs = input.timeoutMs ?? 20_000;
  const finalWalkBudgetMs = input.finalAccessibilityWalkMs ?? FINAL_ACCESSIBILITY_WALK_BUDGET_MS;
  const output = await runHelper([
    String(input.maxFrames ?? 600), String(timeoutMs), String(input.minimumCaptureMs ?? 8_000), String(finalWalkBudgetMs),
    input.executable, `--user-data-dir=${input.userData}`, "--disable-updates", ...(input.args ?? []),
  ], input.environment, timeoutMs + 90_000 + finalWalkBudgetMs);
  const records = output.split(/\r?\n/).filter(Boolean).map((line, index) => {
    try { return JSON.parse(line) as Record<string, unknown>; }
    catch { throw new Error(`Windows compositor capture emitted invalid JSON at line ${index + 1}.`); }
  });
  const one = (kind: string) => {
    const rows = records.filter((record) => record.kind === kind);
    if (rows.length !== 1) throw new Error(`Windows compositor capture requires exactly one ${kind} record.`);
    return rows[0];
  };
  const started = one("capture-start");
  const prelaunch = one("prelaunch-frame");
  const launched = one("launched");
  const filtered = one("window-filter");
  const stopped = one("capture-stop");
  const finalWalk = finalWalkBudgetMs > 0 ? one("accessibility-final") : undefined;
  const frames = records.filter((record) => record.kind === "frame").map((record) => ({
    ordinal: record.ordinal,
    capturedAtUnixMs: record.capturedAtUnixMs,
    capturedAtMonotonicNs: record.capturedAtMonotonicNs,
    windowNumber: record.windowNumber,
    visualText: record.visualText,
    visualTextSampledAtMonotonicNs: record.visualTextSampledAtMonotonicNs,
    visualTextWalkStartedAtMonotonicNs: record.visualTextWalkStartedAtMonotonicNs,
    pixelVariance: record.pixelVariance,
    sampledColors: record.sampledColors,
    blank: record.blank,
    discoveredBy: record.captureMethod === "raised-dwm-bounds"
      ? "dwm-window-bounds-stream"
      : "dwm-printwindow-stream",
  })) as NativeFrameObservation[];
  if (frames.length === 0) throw new Error("Windows compositor capture observed zero exact target-window frames.");
  return {
    captureStartedAtUnixMs: started.unixMs as number,
    captureStartedAtMonotonicNs: started.monotonicNs as number,
    prelaunchCapturedAtUnixMs: prelaunch.unixMs as number,
    prelaunchCapturedAtMonotonicNs: prelaunch.monotonicNs as number,
    launchedAtUnixMs: launched.unixMs as number,
    launchedAtMonotonicNs: launched.monotonicNs as number,
    windowFilterAppliedAtUnixMs: filtered.unixMs as number,
    windowFilterAppliedAtMonotonicNs: filtered.monotonicNs as number,
    targetWindowNumber: filtered.windowNumber as number,
    captureStoppedAtUnixMs: stopped.unixMs as number,
    captureStoppedAtMonotonicNs: stopped.monotonicNs as number,
    targetPid: launched.pid as number,
    frames,
    finalAccessibilityWalk: finalWalk ? {
      startedAtMonotonicNs: finalWalk.walkStartedAtMonotonicNs as number,
      completedAtMonotonicNs: finalWalk.walkCompletedAtMonotonicNs as number,
      text: finalWalk.text as string,
    } : undefined,
  };
}
