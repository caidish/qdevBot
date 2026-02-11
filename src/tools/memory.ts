/**
 * Memory tools: memory_save and memory_search.
 * Agent saves memories explicitly (when user asks) and searches past memories.
 */

import { Type, type Static } from "@sinclair/typebox";
import type { AgentToolResult, AgentToolUpdateCallback } from "@mariozechner/pi-agent-core";
import type { ToolDefinition } from "@mariozechner/pi-coding-agent";
import { MemoryManager, type MemoryCategory } from "../memory/index.js";

/**
 * Create the memory_save tool.
 * Agent writes a memory entry when user explicitly asks to remember something.
 */
export function createMemorySaveTool(memoryManager: MemoryManager): ToolDefinition {
  const params = Type.Object({
    category: Type.Union(
      [
        Type.Literal("knowledge"),
        Type.Literal("procedures"),
        Type.Literal("preferences"),
        Type.Literal("log"),
      ],
      {
        description:
          "Memory category. 'knowledge' for factual info (device params, measurement results, configs). " +
          "'procedures' for learned workflows and how-tos. " +
          "'preferences' for user habits and conventions. " +
          "'log' for daily session observations.",
      }
    ),
    content: Type.String({
      description: "The memory content to save.",
    }),
    tags: Type.Optional(
      Type.Array(Type.String(), {
        description: "Optional tags for categorization and search (e.g., ['QPC1', 'pinch-off']).",
      })
    ),
  });

  return {
    name: "memory_save",
    label: "Memory Save",
    description:
      "Save a memory entry to persistent storage. Use this when the user explicitly asks you to " +
      "remember something, save information for later, or when recording important measurement " +
      "results and device parameters. Memories persist across sessions.",
    parameters: params,
    async execute(
      _toolCallId: string,
      p: Static<typeof params>,
    ): Promise<AgentToolResult<unknown>> {
      const category = p.category as MemoryCategory;
      const tags = p.tags || [];

      const filePath = memoryManager.save(category, p.content, tags);

      return {
        content: [
          {
            type: "text",
            text: JSON.stringify({
              status: "saved",
              category,
              tags,
              file: filePath,
            }),
          },
        ],
        details: {},
      };
    },
  } as ToolDefinition;
}

/**
 * Create the memory_search tool.
 * Agent searches past memories using FTS5 full-text search.
 */
export function createMemorySearchTool(memoryManager: MemoryManager): ToolDefinition {
  const params = Type.Object({
    query: Type.String({
      description: "Search query (keywords or phrases to find in memories).",
    }),
    category: Type.Optional(
      Type.Union(
        [
          Type.Literal("knowledge"),
          Type.Literal("procedures"),
          Type.Literal("preferences"),
          Type.Literal("log"),
        ],
        {
          description: "Optional: filter results to a specific memory category.",
        }
      )
    ),
    limit: Type.Optional(
      Type.Number({
        description: "Maximum number of results to return (default: 10).",
      })
    ),
  });

  return {
    name: "memory_search",
    label: "Memory Search",
    description:
      "Search past memories using full-text search. Use this to recall previously saved " +
      "information about devices, measurement results, procedures, or user preferences. " +
      "Returns matching entries ranked by relevance.",
    parameters: params,
    async execute(
      _toolCallId: string,
      p: Static<typeof params>,
    ): Promise<AgentToolResult<unknown>> {
      const category = p.category as MemoryCategory | undefined;
      const limit = p.limit || 10;

      const results = memoryManager.search(p.query, category, limit);

      if (results.length === 0) {
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify({
                status: "no_results",
                query: p.query,
                message: "No memories found matching the query.",
              }),
            },
          ],
          details: {},
        };
      }

      return {
        content: [
          {
            type: "text",
            text: JSON.stringify({
              status: "found",
              query: p.query,
              count: results.length,
              results: results.map((r) => ({
                category: r.category,
                timestamp: r.timestamp,
                tags: r.tags,
                content: r.content,
                file: r.file,
              })),
            }),
          },
        ],
        details: {},
      };
    },
  } as ToolDefinition;
}
