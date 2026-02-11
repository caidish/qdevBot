/**
 * Project context section: loads workspace markdown files (SOUL.md, AGENTS.md, etc.).
 */

import { loadWorkspaceContext } from "../../context.js";

export function buildContextSection(workspaceDir: string): string {
  const files = loadWorkspaceContext(workspaceDir);
  if (files.length === 0) {
    return "";
  }

  const sections: string[] = [];
  for (const file of files) {
    const content = file.content.replace(/\{WORKSPACE_DIR\}/g, workspaceDir);
    sections.push(`<!-- ${file.name} -->\n${content}`);
  }

  return sections.join("\n\n---\n\n");
}
