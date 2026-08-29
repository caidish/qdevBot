/**
 * Auto-recall: automatically search memory before each LLM turn
 * and inject relevant results into the context via transformContext.
 */

import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { UserMessage } from "@earendil-works/pi-ai";
import type { MemoryManager, SearchResult } from "./index.js";
import type { AutoRecallConfig } from "../config.js";

/**
 * Sanitize a natural-language string for use as an FTS5 query.
 * Removes punctuation, strips common stop words, and joins with spaces (implicit AND).
 */
export function sanitizeForSearch(text: string): string {
  // Remove punctuation except alphanumerics and spaces
  const cleaned = text.replace(/[^\p{L}\p{N}\s]/gu, " ");
  // Split into words, remove short words and common stop words
  const stopWords = new Set([
    "a", "an", "the", "is", "are", "was", "were", "be", "been",
    "do", "does", "did", "have", "has", "had", "will", "would",
    "should", "could", "can", "may", "might", "shall", "must",
    "to", "of", "in", "for", "on", "at", "by", "with", "from",
    "and", "or", "not", "but", "if", "it", "its", "that", "this",
    "what", "which", "who", "whom", "how", "when", "where", "why",
    "i", "me", "my", "we", "us", "you", "your", "he", "she",
  ]);
  const words = cleaned
    .split(/\s+/)
    .filter((w) => w.length > 1 && !stopWords.has(w.toLowerCase()));
  return words.join(" ");
}

/**
 * Format search results into a <recalled-memories> block.
 */
export function formatRecalledMemories(results: SearchResult[]): string {
  const lines = results.map((r) => {
    const tagStr = r.tags.length > 0 ? `, tags: ${r.tags.join(", ")}` : "";
    return `[${r.category}] ${r.content} (${r.timestamp}${tagStr})`;
  });
  return `<recalled-memories>\n${lines.join("\n")}\n</recalled-memories>`;
}

/**
 * Extract text from the last user message, if the last message is a user message.
 * Returns null if the last message is not a user message or has no text.
 */
export function extractLastUserText(messages: AgentMessage[]): string | null {
  if (messages.length === 0) return null;

  const last = messages[messages.length - 1] as unknown as Record<string, unknown>;
  if (last.role !== "user") return null;

  const content = last.content;
  if (typeof content === "string") return content;

  // content is (TextContent | ImageContent)[]
  if (Array.isArray(content)) {
    const textParts = (content as Array<{ type: string; text?: string }>)
      .filter((c) => c.type === "text" && c.text)
      .map((c) => c.text!);
    return textParts.length > 0 ? textParts.join(" ") : null;
  }

  return null;
}

/**
 * Create a transformContext callback that auto-recalls memories.
 *
 * On each turn where the last message is a user message:
 * 1. Extract user text
 * 2. Search memory via FTS5
 * 3. If results found, clone messages and prepend <recalled-memories> to the last user message
 */
export function createAutoRecallTransform(
  memoryManager: MemoryManager,
  config: AutoRecallConfig,
): (messages: AgentMessage[], signal?: AbortSignal) => Promise<AgentMessage[]> {
  if (!config.enabled) {
    return async (messages) => messages;
  }

  return async (messages: AgentMessage[]) => {
    const userText = extractLastUserText(messages);
    if (!userText) return messages;

    const query = sanitizeForSearch(userText);
    if (!query) return messages;

    let results: SearchResult[];
    try {
      results = memoryManager.search(query, undefined, config.limit);
    } catch {
      // If search fails (e.g., no memory files yet), skip silently
      return messages;
    }

    if (results.length === 0) return messages;

    // Clone messages array and augment the last user message
    const augmented = [...messages];
    const lastMsg = augmented[augmented.length - 1] as UserMessage;

    const recalledBlock = formatRecalledMemories(results);

    // Clone the user message with augmented content
    if (typeof lastMsg.content === "string") {
      augmented[augmented.length - 1] = {
        ...lastMsg,
        content: `${recalledBlock}\n\n${lastMsg.content}`,
      };
    } else if (Array.isArray(lastMsg.content)) {
      // Prepend a text block with recalled memories
      augmented[augmented.length - 1] = {
        ...lastMsg,
        content: [
          { type: "text" as const, text: recalledBlock },
          ...lastMsg.content,
        ],
      };
    }

    return augmented;
  };
}
