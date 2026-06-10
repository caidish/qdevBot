/**
 * Post-write validation hook dispatcher. Looks up the file's extension in the
 * supplied hook map, shells out the configured command, captures result.
 *
 * No rollback: callers surface validation errors but keep the write.
 */

import { spawn, type ChildProcess } from "node:child_process";
import { extname } from "node:path";

export interface ValidationConfig {
  enabled: boolean;
  /** Map of extension (with dot, e.g. ".ts") -> command template. "{file}" is replaced with a shell-quoted absolute path. */
  hooks: Record<string, string>;
  timeoutMs: number;
}

export interface ValidationResult {
  ok: boolean;
  /** Empty when ok=true. When ok=false, holds the lines of stderr (or stdout if stderr empty). */
  errors?: string[];
  /** True when no hook was configured for this extension. */
  skipped?: boolean;
}

/**
 * Run the configured validation hook for `absPath`, if any.
 * Returns `{ ok: true, skipped: true }` when validation is disabled or no hook matches.
 */
export async function runValidation(
  absPath: string,
  config: ValidationConfig,
): Promise<ValidationResult> {
  if (!config.enabled) return { ok: true, skipped: true };
  const ext = extname(absPath);
  const template = config.hooks[ext];
  if (!template) return { ok: true, skipped: true };
  const command = template.replace(/\{file\}/g, shellQuote(absPath));
  return await execShell(command, config.timeoutMs);
}

function shellQuote(value: string): string {
  if (process.platform === "win32") {
    return `"${value.replace(/"/g, '\\"')}"`;
  }
  return `'${value.replace(/'/g, "'\\''")}'`;
}

function execShell(command: string, timeoutMs: number): Promise<ValidationResult> {
  return new Promise((resolve) => {
    const proc = spawn(command, { shell: true });
    let stdout = "";
    let stderr = "";
    proc.stdout.on("data", (d) => (stdout += d.toString()));
    proc.stderr.on("data", (d) => (stderr += d.toString()));
    const timer = setTimeout(() => {
      killProcessTree(proc, true);
      resolve({ ok: false, errors: [`validation timed out after ${timeoutMs}ms`] });
    }, timeoutMs);
    proc.on("close", (code) => {
      clearTimeout(timer);
      if (code === 0) {
        resolve({ ok: true });
        return;
      }
      const errOutput = stderr.trim() || stdout.trim() || `exited with code ${code}`;
      resolve({ ok: false, errors: errOutput.split("\n").slice(0, 50) });
    });
    proc.on("error", (err) => {
      clearTimeout(timer);
      resolve({ ok: false, errors: [`failed to spawn validator: ${err.message}`] });
    });
  });
}

function killProcessTree(proc: ChildProcess, force: boolean): void {
  if (!proc.pid) return;
  if (process.platform === "win32") {
    spawn("taskkill", [
      ...(force ? ["/F"] : []),
      "/T",
      "/PID",
      String(proc.pid),
    ], {
      stdio: "ignore",
      detached: true,
      windowsHide: true,
    });
    return;
  }
  proc.kill(force ? "SIGKILL" : "SIGTERM");
}
