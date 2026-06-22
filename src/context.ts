/**
 * Workspace context utilities.
 * Loads workspace markdown files, skills, and memory for use by prompt section builders.
 */

import { readFileSync, existsSync, readdirSync, statSync } from "fs";
import { join } from "path";
import { MemoryManager, type CategorizedMemory } from "./memory/index.js";

export interface ContextFile {
  name: string;
  content: string;
}

/**
 * All expected workspace files (core + on-demand).
 * Used by checkWorkspaceIntegrity() to verify workspace health.
 */
export const EXPECTED_WORKSPACE_FILES = [
  "SOUL.md",
  "AGENTS.md",
  "WORKFLOW.md",
  "TOOLS.md",
  "INSTRUMENTS.md",
  "SAFETY.md",
];

/**
 * Check workspace integrity: all expected files exist and are non-empty.
 */
export function checkWorkspaceIntegrity(workspaceDir: string): { healthy: boolean; missing: string[]; empty: string[] } {
  const missing: string[] = [];
  const empty: string[] = [];
  for (const name of EXPECTED_WORKSPACE_FILES) {
    const filePath = join(workspaceDir, name);
    if (!existsSync(filePath)) {
      missing.push(name);
    } else {
      const stat = statSync(filePath);
      if (stat.size === 0) empty.push(name);
    }
  }
  return { healthy: missing.length === 0 && empty.length === 0, missing, empty };
}

/**
 * Files available for on-demand reading by the agent (not loaded into prompt).
 */
const ON_DEMAND_FILES = new Set([
  "WORKFLOW.md",
  "TOOLS.md",
  "INSTRUMENTS.md",
  "SAFETY.md",
]);

/**
 * Priority order for loading workspace files into the system prompt.
 * Only core files are loaded eagerly; reference files are read on demand.
 */
const LOAD_ORDER = [
  "SOUL.md",
  "AGENTS.md",
];

/**
 * Load all markdown files from the workspace directory.
 */
export function loadWorkspaceContext(workspaceDir: string): ContextFile[] {
  if (!existsSync(workspaceDir)) {
    return [];
  }

  const files: ContextFile[] = [];
  const entries = readdirSync(workspaceDir);

  // Load ordered files first
  for (const name of LOAD_ORDER) {
    const filePath = join(workspaceDir, name);
    if (existsSync(filePath)) {
      files.push({
        name,
        content: readFileSync(filePath, "utf-8").trim(),
      });
    }
  }

  // Load any remaining .md files not in the ordered list
  for (const entry of entries) {
    if (
      entry.endsWith(".md") &&
      !LOAD_ORDER.includes(entry) &&
      !ON_DEMAND_FILES.has(entry) &&
      entry !== "MEMORY.md" // Legacy — memory is now in memory/ subdirectory
    ) {
      const filePath = join(workspaceDir, entry);
      if (statSync(filePath).isFile()) {
        files.push({
          name: entry,
          content: readFileSync(filePath, "utf-8").trim(),
        });
      }
    }
  }

  return files;
}

/**
 * Load skill files from workspace/skills/ subdirectories.
 * Each skill directory should contain a SKILL.md file.
 */
export function loadSkills(workspaceDir: string): ContextFile[] {
  const skillsDir = join(workspaceDir, "skills");
  if (!existsSync(skillsDir)) {
    return [];
  }

  const skills: ContextFile[] = [];
  const entries = readdirSync(skillsDir);

  for (const entry of entries) {
    const skillDir = join(skillsDir, entry);
    const skillPath = join(skillDir, "SKILL.md");
    if (existsSync(skillPath)) {
      const parts = [readFileSync(skillPath, "utf-8").trim()];
      for (const fileName of readdirSync(skillDir).filter((name) => name.endsWith(".md") && name !== "SKILL.md").sort()) {
        const filePath = join(skillDir, fileName);
        if (statSync(filePath).isFile()) {
          parts.push(readFileSync(filePath, "utf-8").trim());
        }
      }
      skills.push({
        name: `skill:${entry}`,
        content: parts.join("\n\n"),
      });
    }
  }

  return skills;
}

/**
 * Load categorized memory from the memory/ subdirectory.
 * Returns structured recent memories for system prompt inclusion.
 */
export function loadCategorizedMemory(workspaceDir: string): CategorizedMemory {
  const memoryDir = join(workspaceDir, "memory");
  const manager = new MemoryManager(memoryDir);
  return manager.loadRecentForPrompt();
}

/**
 * Load memory file if it exists (legacy — kept for backward compatibility).
 */
export function loadMemory(workspaceDir: string): string | null {
  const memoryPath = join(workspaceDir, "MEMORY.md");
  if (existsSync(memoryPath)) {
    return readFileSync(memoryPath, "utf-8").trim();
  }
  return null;
}
