/**
 * Domain skills section (Full mode only).
 * Loads skill files from workspace/skills/ subdirectories.
 */

import { loadSkills } from "../../context.js";

export function buildSkillsSection(workspaceDir: string): string {
  const skills = loadSkills(workspaceDir);
  if (skills.length === 0) {
    return "";
  }

  const lines: string[] = ["## Domain Skills"];
  for (const skill of skills) {
    lines.push("");
    lines.push(`### ${skill.name}`);
    lines.push(skill.content);
  }

  return lines.join("\n");
}
