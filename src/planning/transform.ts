/**
 * pending-todos transform — transformContext stage that injects a reminder
 * block of active todos into the last user message. Hash-based dedup ensures
 * the block is re-injected only when the active set changes.
 */

import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { UserMessage } from "@earendil-works/pi-ai";
import type { TodoManager } from "./manager.js";

function buildReminderBlock(manager: TodoManager): string | null {
  const active = manager.getActive();
  if (active.length === 0) return null;
  const lines = active.map((t) => `- [${t.status}] ${t.content}`);
  return [
    "<pending-todos>",
    "Reminder: active todos remain. Continue them or mark cancelled if no longer relevant.",
    ...lines,
    "</pending-todos>",
  ].join("\n");
}

/**
 * Returns a transformContext stage that prepends a <pending-todos> block to
 * the last user message when:
 *   - config.enabled is true
 *   - the last message is a user message
 *   - active todos exist (pending or in_progress)
 *   - the active set hash differs from the last injected hash (dedup)
 */
export function createPendingTodosTransform(
  manager: TodoManager,
  config: { enabled: boolean } = { enabled: true },
): (messages: AgentMessage[]) => AgentMessage[] {
  return (messages: AgentMessage[]): AgentMessage[] => {
    if (!config.enabled) return messages;
    if (messages.length === 0) return messages;

    const last = messages[messages.length - 1] as unknown as Record<string, unknown>;
    if (last.role !== "user") return messages;

    const block = buildReminderBlock(manager);
    if (!block) return messages;

    const currentHash = manager.getActiveHash();
    if (manager.lastInjectedHash === currentHash) return messages;

    // Clone messages and augment the last user message
    const augmented = [...messages];
    const lastMsg = augmented[augmented.length - 1] as UserMessage;

    if (typeof lastMsg.content === "string") {
      augmented[augmented.length - 1] = {
        ...lastMsg,
        content: `${block}\n\n${lastMsg.content}`,
      };
    } else if (Array.isArray(lastMsg.content)) {
      augmented[augmented.length - 1] = {
        ...lastMsg,
        content: [
          { type: "text" as const, text: block },
          ...lastMsg.content,
        ],
      };
    }

    manager.markInjected(currentHash);
    return augmented;
  };
}
