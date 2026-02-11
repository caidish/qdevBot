/**
 * Memory section (Full mode only).
 * Loads categorized recent memories from workspace/memory/ directory.
 */

import { loadCategorizedMemory } from "../../context.js";

export function buildMemorySection(workspaceDir: string): string {
  const mem = loadCategorizedMemory(workspaceDir);

  const parts: string[] = [];
  parts.push("## Memory");

  // Preferences (always load all)
  if (mem.preferences) {
    parts.push("### User Preferences");
    parts.push(mem.preferences);
  }

  // Knowledge (last 20 lines)
  if (mem.knowledge) {
    parts.push("### Knowledge (recent)");
    parts.push(mem.knowledge);
  }

  // Procedures (last 20 lines)
  if (mem.procedures) {
    parts.push("### Procedures (recent)");
    parts.push(mem.procedures);
  }

  // Daily logs
  if (mem.todayLog) {
    parts.push("### Today's Log");
    parts.push(mem.todayLog);
  }
  if (mem.yesterdayLog) {
    parts.push("### Yesterday's Log");
    parts.push(mem.yesterdayLog);
  }

  // Memory instructions for the agent
  parts.push("### Memory Instructions");
  parts.push(
    "Relevant memories are automatically recalled before each turn and injected into your context " +
    "as a `<recalled-memories>` block. You do NOT need to call `memory_search` for the current " +
    "query — it has already been searched. Use `memory_search` only when you need a different or " +
    "more specific search than what was auto-recalled.\n\n" +
    "You have two memory tools available:\n" +
    "- **memory_save**: Save information to persistent memory. Use ONLY when the user explicitly asks " +
    "you to remember something, save info for later, or record results. Categories:\n" +
    "  - `knowledge`: Device parameters, measurement results, instrument configurations\n" +
    "  - `procedures`: Learned workflows, recipes, step-by-step how-tos\n" +
    "  - `preferences`: User habits, preferred settings, communication conventions\n" +
    "  - `log`: Daily session observations and notes\n" +
    "- **memory_search**: Search past memories by keyword. Use when you need to recall previously " +
    "saved information not covered by auto-recall.\n\n" +
    "Do NOT save memories automatically. Only save when the user explicitly requests it."
  );

  // If there's no memory content at all (only instructions), still return the section
  return parts.join("\n\n");
}
