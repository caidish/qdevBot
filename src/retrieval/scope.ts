/**
 * Enumerate workspace files that should be indexed by sem_search.
 *
 * Scope:
 *   - Top-level *.md
 *   - agents/**​/*.md
 *   - skills/**​/*.md
 *
 * Excludes memory/, compaction/, hidden files, files > 1 MB.
 */

import { readdirSync, statSync, existsSync } from "node:fs";
import { join } from "node:path";

export interface ScopeFile {
  absPath: string;
  relPath: string;  // relative to workspaceDir, forward slashes
  sizeBytes: number;
}

const MAX_FILE_BYTES = 1_048_576;  // 1 MB
const TOP_LEVEL_DIRS_TO_RECURSE = new Set(["agents", "skills"]);

export function enumerateScope(workspaceDir: string): ScopeFile[] {
  if (!existsSync(workspaceDir)) return [];
  const out: ScopeFile[] = [];

  // Top-level *.md
  for (const entry of readdirSync(workspaceDir, { withFileTypes: true })) {
    if (entry.name.startsWith(".")) continue;
    if (entry.isFile() && entry.name.endsWith(".md")) {
      pushIfWithinSize(workspaceDir, entry.name, out);
    } else if (entry.isDirectory() && TOP_LEVEL_DIRS_TO_RECURSE.has(entry.name)) {
      walkDir(workspaceDir, entry.name, out);
    }
    // Implicit exclusions: memory/, compaction/, anything else
  }

  return out;
}

function walkDir(workspaceDir: string, relDir: string, out: ScopeFile[]): void {
  const absDir = join(workspaceDir, relDir);
  if (!existsSync(absDir)) return;
  for (const entry of readdirSync(absDir, { withFileTypes: true })) {
    if (entry.name.startsWith(".")) continue;
    const childRel = `${relDir}/${entry.name}`;
    if (entry.isFile() && entry.name.endsWith(".md")) {
      pushIfWithinSize(workspaceDir, childRel, out);
    } else if (entry.isDirectory()) {
      walkDir(workspaceDir, childRel, out);
    }
  }
}

function pushIfWithinSize(workspaceDir: string, relPath: string, out: ScopeFile[]): void {
  const absPath = join(workspaceDir, relPath);
  let sizeBytes: number;
  try {
    sizeBytes = statSync(absPath).size;
  } catch {
    return;  // disappeared between readdir and stat
  }
  if (sizeBytes > MAX_FILE_BYTES) {
    console.warn(`[retrieval] skipping large file: ${relPath} (${sizeBytes}B)`);
    return;
  }
  out.push({ absPath, relPath, sizeBytes });
}
