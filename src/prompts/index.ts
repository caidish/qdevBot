/**
 * System prompt builder for qdevBot.
 * Assembles sections by mode (Full or Sub).
 */

import { PromptMode, type PromptBuildContext } from "./types.js";
import { buildToolingSection } from "./sections/tooling.js";
import { buildToolCallSection } from "./sections/tool-call.js";
import { buildMCPSection } from "./sections/mcp.js";
import { buildSkillsSection } from "./sections/skills.js";
import { buildMemorySection } from "./sections/memory.js";
import { buildHeartbeatSection } from "./sections/heartbeat.js";
import { buildReactionsSection } from "./sections/reactions.js";
import { buildContextSection } from "./sections/context.js";
import { buildSilentSection } from "./sections/silent.js";
import { buildCodingProfileSection } from "./sections/coding-profile.js";

export { buildStandaloneSystemPrompt } from "./standalone.js";

/**
 * Build the complete qdevBot system prompt.
 *
 * Full mode includes all sections.
 * Sub mode excludes: skills, memory, heartbeats.
 */
export function buildQdevBotSystemPrompt(ctx: PromptBuildContext): string {
  const sections: string[] = [];

  // 1. Tooling (available tools list)
  sections.push(buildToolingSection(ctx));

  // 2. Tool call instructions
  sections.push(buildToolCallSection());

  // 3. MCP instructions
  sections.push(buildMCPSection(
    ctx.mcpToolNames,
    ctx.mcpAnnotations,
    ctx.disabledTools,
    ctx.mcpToolSchemas,
    ctx.mcpInstrumentInventory,
    ctx.desktopObservability,
  ));

  // 3.5. Coding profile (only when profile === "coding")
  const codingProfile = buildCodingProfileSection(ctx.profile);
  if (codingProfile) sections.push(codingProfile);

  // 4. Skills (Full mode only)
  if (ctx.mode === PromptMode.Full) {
    const skills = buildSkillsSection(ctx.workspaceDir);
    if (skills) sections.push(skills);
  }

  // 5. Memory recall (Full mode only)
  if (ctx.mode === PromptMode.Full) {
    const memory = buildMemorySection(ctx.workspaceDir);
    if (memory) sections.push(memory);
  }

  // 6. Heartbeats (Full mode only)
  if (ctx.mode === PromptMode.Full) {
    sections.push(buildHeartbeatSection());
  }

  // 7. Reactions
  sections.push(buildReactionsSection());

  // 8. Project context (workspace markdown files)
  const context = buildContextSection(ctx.workspaceDir);
  if (context) sections.push(context);

  // 9. Silent replies
  sections.push(buildSilentSection());

  return sections.join("\n\n---\n\n");
}

export { PromptMode, type PromptBuildContext } from "./types.js";
