/**
 * Workspace file listing for the workspace exploration bar.
 * Scans ~/.qdevbot/workspace/ and returns entries for display.
 */

import { existsSync, readFileSync, readdirSync, statSync } from "fs";
import { join, relative } from "path";
import { spawn } from "child_process";
import { getWorkspaceDir } from "../config.js";

export interface WorkspaceFile {
  /** Display name (relative path from workspace root) */
  name: string;
  /** Absolute path for opening */
  path: string;
  /** First heading or first non-empty line from the file */
  description: string;
}

/**
 * Extract a short description from a markdown file.
 * Uses the first `# heading` line, or the first non-empty line.
 */
function extractDescription(filePath: string): string {
  try {
    const content = readFileSync(filePath, "utf-8");
    const lines = content.split("\n");
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      // Strip markdown heading markers
      const heading = trimmed.match(/^#+\s+(.*)/);
      if (heading) return heading[1];
      return trimmed.slice(0, 60);
    }
  } catch {
    // ignore read errors
  }
  return "";
}

/**
 * Recursively collect all .md files from a directory.
 */
function collectMarkdownFiles(dir: string, base: string): WorkspaceFile[] {
  const files: WorkspaceFile[] = [];
  if (!existsSync(dir)) return files;

  for (const entry of readdirSync(dir)) {
    const fullPath = join(dir, entry);
    const stat = statSync(fullPath);
    if (stat.isDirectory()) {
      files.push(...collectMarkdownFiles(fullPath, base));
    } else if (entry.endsWith(".md")) {
      files.push({
        name: relative(base, fullPath),
        path: fullPath,
        description: extractDescription(fullPath),
      });
    }
  }
  return files;
}

/**
 * List all workspace files for the exploration bar.
 */
export function listWorkspaceFiles(): WorkspaceFile[] {
  const wsDir = getWorkspaceDir();
  return collectMarkdownFiles(wsDir, wsDir);
}

/**
 * Open a file with the system default application.
 */
export function openFile(filePath: string): void {
  const platform = process.platform;
  const command = platform === "win32" ? "powershell.exe"
    : platform === "darwin" ? "open"
      : "xdg-open";
  const args = platform === "win32"
    ? [
        "-NoLogo",
        "-NoProfile",
        "-ExecutionPolicy",
        "Bypass",
        "-Command",
        "Start-Process -LiteralPath $args[0]",
        filePath,
      ]
    : [filePath];

  const child = spawn(command, args, {
    detached: true,
    stdio: "ignore",
    windowsHide: true,
  });
  child.unref();
}
