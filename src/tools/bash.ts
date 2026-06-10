/**
 * Bash tool wrapper.
 * Wraps Pi-Agent's createBashTool for shell command execution.
 */

import { existsSync } from "node:fs";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { join } from "node:path";
import { createBashTool as piCreateBashTool, type BashOperations } from "@mariozechner/pi-coding-agent";
import type { AgentTool } from "@mariozechner/pi-agent-core";

const EXIT_STDIO_GRACE_MS = 100;

export function createBashTool(cwd: string): AgentTool<any> {
  const usePowerShell = process.platform === "win32" && !hasBashOnWindows();
  if (usePowerShell) {
    return retagPowerShellFallback(piCreateBashTool(cwd, { operations: createPowerShellOperations() }));
  }
  return piCreateBashTool(cwd);
}

function hasBashOnWindows(): boolean {
  const candidates = [
    process.env.ProgramFiles ? join(process.env.ProgramFiles, "Git", "bin", "bash.exe") : null,
    process.env["ProgramFiles(x86)"] ? join(process.env["ProgramFiles(x86)"]!, "Git", "bin", "bash.exe") : null,
  ].filter((p): p is string => Boolean(p));
  if (candidates.some((p) => existsSync(p))) return true;

  try {
    const result = spawnSync("where", ["bash.exe"], { encoding: "utf-8", timeout: 5000 });
    return result.status === 0 && result.stdout.trim().length > 0;
  } catch {
    return false;
  }
}

function retagPowerShellFallback(tool: AgentTool<any>): AgentTool<any> {
  tool.description =
    "Execute a PowerShell command in the current working directory. This tool is named 'bash' for agent compatibility, but Git Bash was not found on this Windows host, so commands must use PowerShell/CMD-compatible syntax. Prefer dedicated file/search tools over POSIX commands like grep/find/rm -rf.";
  (tool as any).promptSnippet =
    "Execute PowerShell commands on Windows (tool name is bash for compatibility)";
  (tool as any).promptGuidelines = [
    "On native Windows without Git Bash, this tool runs PowerShell, not Bash.",
    "Prefer read, write, patch, fs_search, and find_files over POSIX shell commands for file work.",
  ];
  return tool;
}

function createPowerShellOperations(): BashOperations {
  return {
    exec: (command, cwd, { onData, signal, timeout, env }) => new Promise((resolve, reject) => {
      if (!existsSync(cwd)) {
        reject(new Error(`Working directory does not exist: ${cwd}\nCannot execute shell commands.`));
        return;
      }

      const shell = findPowerShell();
      const child = spawn(shell, [
        "-NoLogo",
        "-NoProfile",
        "-ExecutionPolicy",
        "Bypass",
        "-Command",
        command,
      ], {
        cwd,
        detached: true,
        env: env ?? process.env,
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
      });

      let timedOut = false;
      const kill = () => killProcessTree(child);
      const timeoutHandle = timeout && timeout > 0
        ? setTimeout(() => {
            timedOut = true;
            kill();
          }, timeout * 1000)
        : undefined;
      const onAbort = () => kill();

      child.stdout.on("data", onData);
      child.stderr.on("data", onData);
      if (signal) {
        if (signal.aborted) onAbort();
        else signal.addEventListener("abort", onAbort, { once: true });
      }

      waitForChildProcess(child)
        .then((code) => {
          if (timeoutHandle) clearTimeout(timeoutHandle);
          if (signal) signal.removeEventListener("abort", onAbort);
          if (signal?.aborted) {
            reject(new Error("aborted"));
            return;
          }
          if (timedOut) {
            reject(new Error(`timeout:${timeout}`));
            return;
          }
          resolve({ exitCode: code });
        })
        .catch((err) => {
          if (timeoutHandle) clearTimeout(timeoutHandle);
          if (signal) signal.removeEventListener("abort", onAbort);
          reject(err);
        });
    }),
  };
}

function findPowerShell(): string {
  const pwsh = spawnSync("where", ["pwsh.exe"], { encoding: "utf-8", timeout: 5000 });
  if (pwsh.status === 0 && pwsh.stdout.trim()) {
    return pwsh.stdout.trim().split(/\r?\n/)[0];
  }
  return "powershell.exe";
}

function killProcessTree(child: ChildProcess): void {
  if (!child.pid) return;
  try {
    spawn("taskkill", ["/F", "/T", "/PID", String(child.pid)], {
      stdio: "ignore",
      detached: true,
      windowsHide: true,
    });
  } catch {
    child.kill();
  }
}

function waitForChildProcess(child: ChildProcess): Promise<number | null> {
  return new Promise((resolve, reject) => {
    let settled = false;
    let exited = false;
    let exitCode: number | null = null;
    let postExitTimer: NodeJS.Timeout | undefined;
    let stdoutEnded = child.stdout === null;
    let stderrEnded = child.stderr === null;

    const cleanup = () => {
      if (postExitTimer) clearTimeout(postExitTimer);
      child.removeListener("error", onError);
      child.removeListener("exit", onExit);
      child.removeListener("close", onClose);
      child.stdout?.removeListener("end", onStdoutEnd);
      child.stderr?.removeListener("end", onStderrEnd);
    };

    const finalize = (code: number | null) => {
      if (settled) return;
      settled = true;
      cleanup();
      child.stdout?.destroy();
      child.stderr?.destroy();
      resolve(code);
    };

    const maybeFinalizeAfterExit = () => {
      if (exited && stdoutEnded && stderrEnded) finalize(exitCode);
    };

    const onStdoutEnd = () => {
      stdoutEnded = true;
      maybeFinalizeAfterExit();
    };
    const onStderrEnd = () => {
      stderrEnded = true;
      maybeFinalizeAfterExit();
    };
    const onError = (err: Error) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    };
    const onExit = (code: number | null) => {
      exited = true;
      exitCode = code;
      maybeFinalizeAfterExit();
      if (!settled) postExitTimer = setTimeout(() => finalize(code), EXIT_STDIO_GRACE_MS);
    };
    const onClose = (code: number | null) => finalize(code);

    child.stdout?.once("end", onStdoutEnd);
    child.stderr?.once("end", onStderrEnd);
    child.once("error", onError);
    child.once("exit", onExit);
    child.once("close", onClose);
  });
}
