/**
 * Tool result pruner for reversible context compression.
 * Replaces old, large tool results with compact placeholders
 * to reduce context growth during long measurement campaigns.
 */

import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { ToolResultPruningConfig } from "./index.js";

interface PrunerTraceSink {
  recordPruning(count: number, bytesFreed: number): void;
}

/**
 * Check if a message is a Pi-Agent tool result message.
 * Pi-Agent's transformContext sees role "toolResult" (camelCase), not the
 * Anthropic-wire "tool" — see src/hooks/doom-loop.ts for the same convention.
 */
function isToolResult(msg: unknown): msg is {
  role: "toolResult";
  toolCallId: string;
  toolName?: string;
  content: Array<{ type: string; text?: string }>;
  isError?: boolean;
} {
  const m = msg as unknown as Record<string, unknown>;
  return m?.role === "toolResult" && Array.isArray(m.content);
}

/**
 * Check if a message is an assistant message (comes after tool results).
 */
function isAssistantMessage(msg: unknown): boolean {
  return (msg as unknown as Record<string, unknown>)?.role === "assistant";
}

/**
 * Extract the tool name for a tool result. Prefers the toolName field that
 * Pi-Agent attaches directly to the toolResult; falls back to scanning the
 * preceding assistant message for a `toolCall` block with matching id.
 */
function findToolNameForResult(messages: AgentMessage[], toolResultIndex: number): string | undefined {
  const toolResult = messages[toolResultIndex] as unknown as Record<string, unknown>;
  if (typeof toolResult.toolName === "string" && toolResult.toolName) {
    return toolResult.toolName as string;
  }
  const callId = toolResult.toolCallId as string | undefined;
  if (!callId) return undefined;

  // Walk backwards to find the assistant message with this toolCall block
  for (let i = toolResultIndex - 1; i >= 0; i--) {
    const msg = messages[i] as unknown as Record<string, unknown>;
    if (msg.role !== "assistant") continue;
    const content = msg.content;
    if (!Array.isArray(content)) continue;
    for (const block of content as Array<Record<string, unknown>>) {
      if (block.type === "toolCall" && block.id === callId) {
        return block.name as string | undefined;
      }
    }
    break; // Only check the immediately preceding assistant message
  }
  return undefined;
}

/**
 * Calculate byte size of tool result content.
 */
function resultSizeBytes(msg: unknown): number {
  const m = msg as unknown as Record<string, unknown>;
  const content = m.content as Array<{ type: string; text?: string }> | undefined;
  if (!Array.isArray(content)) return 0;
  let size = 0;
  for (const block of content) {
    if (block.type === "text" && block.text) {
      size += new TextEncoder().encode(block.text).length;
    }
  }
  return size;
}

/**
 * Create a pruner function that replaces old large tool results with placeholders.
 *
 * Rules:
 * - Walk messages backwards; keep the N most recent tool results intact
 * - Only prune tool results that have a subsequent assistant message (not the last pending result)
 * - Never prune tools in neverPruneTools
 * - Only prune results above minResultSizeBytes
 * - Returns a new array (no mutation)
 */
export function createToolResultPruner(
  config: ToolResultPruningConfig,
  trace?: PrunerTraceSink,
): (messages: AgentMessage[]) => AgentMessage[] {
  if (!config.enabled) {
    return (messages) => messages;
  }

  const neverPrune = new Set(config.neverPruneTools);

  return (messages: AgentMessage[]): AgentMessage[] => {
    // Find indices of all tool result messages
    const toolResultIndices: number[] = [];
    for (let i = 0; i < messages.length; i++) {
      if (isToolResult(messages[i])) {
        toolResultIndices.push(i);
      }
    }

    if (toolResultIndices.length === 0) return messages;

    // Find which tool results are eligible for pruning:
    // - Must have a subsequent assistant message (not the last tool result in the conversation)
    // - Not in neverPruneTools
    // - Above minResultSizeBytes
    const eligibleForPrune: Set<number> = new Set();
    let kept = 0;

    // Walk backwards — keep the N most recent results
    for (let j = toolResultIndices.length - 1; j >= 0; j--) {
      const idx = toolResultIndices[j];

      // Check if there's a subsequent assistant message
      let hasSubsequentAssistant = false;
      for (let k = idx + 1; k < messages.length; k++) {
        if (isAssistantMessage(messages[k])) {
          hasSubsequentAssistant = true;
          break;
        }
      }
      if (!hasSubsequentAssistant) continue;

      // Check tool name
      const toolName = findToolNameForResult(messages, idx);
      if (toolName && neverPrune.has(toolName)) continue;

      // Check size
      if (resultSizeBytes(messages[idx]) < config.minResultSizeBytes) continue;

      // Keep recent N
      if (kept < config.keepRecentResults) {
        kept++;
        continue;
      }

      eligibleForPrune.add(idx);
    }

    if (eligibleForPrune.size === 0) return messages;

    // Build new array with pruned results
    const result: AgentMessage[] = [];
    let bytesFreed = 0;
    for (let i = 0; i < messages.length; i++) {
      if (eligibleForPrune.has(i)) {
        const original = messages[i] as unknown as Record<string, unknown>;
        const toolName = findToolNameForResult(messages, i) || "unknown";
        const originalSize = resultSizeBytes(messages[i]);
        const placeholder = `[Pruned: ${toolName} — ${originalSize} bytes]`;
        bytesFreed += originalSize - new TextEncoder().encode(placeholder).length;
        const prunedMsg = {
          ...original,
          content: [{ type: "text" as const, text: placeholder }],
        };
        result.push(prunedMsg as AgentMessage);
      } else {
        result.push(messages[i]);
      }
    }

    trace?.recordPruning(eligibleForPrune.size, bytesFreed);
    return result;
  };
}
