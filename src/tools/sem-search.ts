/**
 * sem_search tool: searches workspace knowledge files via WorkspaceIndexer.
 *
 * Returns ranked sections with path, line, heading, snippet, matched_terms.
 * Use for "how do I X" / "where is Y documented" queries against the workspace.
 * For regex over arbitrary code at cwd, use fs_search instead.
 */

import { Type, type Static } from "typebox";
import type { AgentToolResult } from "@earendil-works/pi-agent-core";
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import type { WorkspaceIndexer } from "../retrieval/index.js";

export function createSemSearchTool(indexer: WorkspaceIndexer): ToolDefinition {
  const params = Type.Object({
    query: Type.String({
      description: "Free-text query. FTS5 syntax allowed (AND, OR, \"phrase\", prefix*).",
    }),
    limit: Type.Optional(Type.Integer({
      minimum: 1,
      maximum: 20,
      description: "Max results. Default 5.",
    })),
  });

  return {
    name: "sem_search",
    label: "Workspace Search",
    description:
      "Search workspace knowledge files by content (BM25 ranking over markdown sections). " +
      "Indexes top-level `*.md`, `agents/**/*.md`, `skills/**/*.md` under ~/.qdevbot/workspace/. Returns ranked sections with " +
      "path, line, snippet, matched terms. Use for 'how do I X' / 'where is Y documented' " +
      "questions. For regex over arbitrary code, use fs_search instead.",
    parameters: params,
    async execute(_id: string, p: Static<typeof params>): Promise<AgentToolResult<unknown>> {
      const limit = p.limit ?? 5;
      const results = indexer.search(p.query, limit);
      const payload = {
        results: results.map((r) => ({
          path: r.filePath,
          line: r.startLine,
          heading: r.headingPath,
          snippet: r.snippet,
          matched_terms: r.matchedTerms,
        })),
        total: results.length,
      };
      return {
        content: [{ type: "text", text: JSON.stringify(payload) }],
        details: {},
      };
    },
  } as ToolDefinition;
}
