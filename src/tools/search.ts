/**
 * fs_search and find_files tools.
 *
 * fs_search wraps ripgrep via @vscode/ripgrep. find_files wraps fast-glob with
 * optional .gitignore filtering.
 */

import { Type, type Static } from "typebox";
import type { AgentToolResult } from "@earendil-works/pi-agent-core";
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import { isAbsolute, resolve as resolvePath, relative, dirname, join as pathJoin } from "node:path";
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { runRipgrep, type RgMode } from "./internal/rg.js";
import fastGlob from "fast-glob";
import ignore from "ignore";

export interface SearchToolConfig {
  spawnTimeoutMs: number;
  defaultHeadLimit: number;
}

export function createFsSearchTool(
  cwd: string,
  config: SearchToolConfig,
): ToolDefinition {
  const params = Type.Object({
    pattern: Type.String({ description: "Regex pattern to search for." }),
    path: Type.Optional(
      Type.String({ description: "Search root (file or directory). Defaults to cwd." }),
    ),
    glob: Type.Optional(
      Type.String({ description: "Glob filter, e.g. '**/*.ts' or '!**/*.test.ts'." }),
    ),
    output_mode: Type.Optional(
      Type.Union(
        [Type.Literal("content"), Type.Literal("files_with_matches"), Type.Literal("count")],
        { description: "Output shape. Default 'content' (line-level evidence)." },
      ),
    ),
    case_insensitive: Type.Optional(Type.Boolean()),
    multiline: Type.Optional(
      Type.Boolean({ description: "Enable multiline regex; '.' matches newlines." }),
    ),
    context: Type.Optional(
      Type.Number({ description: "Lines of context before AND after each match (content mode only). Default 0." }),
    ),
    type: Type.Optional(
      Type.String({ description: "Ripgrep file type, e.g. 'ts', 'py', 'rust'." }),
    ),
    head_limit: Type.Optional(
      Type.Number({ description: "Max number of results returned. Default 50." }),
    ),
    offset: Type.Optional(
      Type.Number({ description: "Skip the first N results. Default 0." }),
    ),
  });

  return {
    name: "fs_search",
    label: "FS Search",
    description:
      "Search file contents with regex (ripgrep). Returns content with line numbers by default. " +
      "Modes: content (default), files_with_matches, count. Supports glob, type filter, " +
      "case-insensitive, multiline, context lines. .gitignore is respected.",
    parameters: params,
    async execute(_id: string, p: Static<typeof params>): Promise<AgentToolResult<unknown>> {
      const searchPath = p.path
        ? (isAbsolute(p.path) ? p.path : resolvePath(cwd, p.path))
        : cwd;
      const mode: RgMode = (p.output_mode ?? "content") as RgMode;
      const head = p.head_limit ?? config.defaultHeadLimit;
      const offset = p.offset ?? 0;

      const result = await runRipgrep({
        pattern: p.pattern,
        path: searchPath,
        mode,
        glob: p.glob,
        type: p.type,
        caseInsensitive: p.case_insensitive,
        multiline: p.multiline,
        context: p.context,
        // Fetch all results up to sane upper bound; sort+slice handles pagination.
        maxResults: 10_000,
        timeoutMs: config.spawnTimeoutMs,
      });

      if (!result.ok) {
        return jsonResult({
          matches: [],
          total: 0,
          truncated: result.truncated ?? false,
          error: result.error,
        });
      }

      // Sort by path for deterministic pagination across independent rg invocations.
      result.matches.sort((a, b) => a.path.localeCompare(b.path));
      const sliced = result.matches.slice(offset, offset + head);
      const total = result.matches.length + (result.truncated ? offset + head : 0);
      const truncated = result.truncated || result.matches.length > offset + head;

      // Convert absolute paths to cwd-relative for cleaner output.
      const normalized = sliced.map((m) => ({
        ...m,
        path: makeRelative(cwd, m.path),
      }));

      // Shape per output_mode.
      if (mode === "content") {
        return jsonResult({
          matches: normalized.map((m) => ({
            path: m.path,
            line_number: m.lineNumber,
            line: m.line,
            before_context: m.beforeContext?.length ? m.beforeContext : undefined,
            after_context: m.afterContext?.length ? m.afterContext : undefined,
          })),
          total,
          truncated,
        });
      }
      if (mode === "files_with_matches") {
        return jsonResult({
          matches: normalized.map((m) => ({ path: m.path })),
          total,
          truncated,
        });
      }
      // count
      return jsonResult({
        matches: normalized.map((m) => ({ path: m.path, count: m.count })),
        total,
        truncated,
      });
    },
  } as ToolDefinition;
}

function makeRelative(cwd: string, p: string): string {
  if (!isAbsolute(p)) return p;
  const rel = relative(cwd, p);
  return rel.startsWith("..") ? p : rel;
}

function jsonResult(data: unknown): AgentToolResult<unknown> {
  return { content: [{ type: "text", text: JSON.stringify(data) }], details: {} };
}

// ─── find_files ──────────────────────────────────────────────────────────────

export interface FindFilesToolConfig {
  defaultHeadLimit: number;
}

export function createFindFilesTool(
  cwd: string,
  config: FindFilesToolConfig,
): ToolDefinition {
  const params = Type.Object({
    pattern: Type.String({ description: "Glob pattern, e.g. '**/*.ts' or 'src/**/index.ts'." }),
    path: Type.Optional(
      Type.String({ description: "Search root. Defaults to cwd." }),
    ),
    respect_gitignore: Type.Optional(
      Type.Boolean({ description: "Filter results through .gitignore. Default true." }),
    ),
    head_limit: Type.Optional(
      Type.Number({ description: "Max number of files returned. Default 200." }),
    ),
  });

  return {
    name: "find_files",
    label: "Find Files",
    description:
      "List files matching a glob pattern. Honors .gitignore by default. " +
      "Use this for 'where are the X files?' rather than searching content.",
    parameters: params,
    async execute(_id: string, p: Static<typeof params>): Promise<AgentToolResult<unknown>> {
      const root = p.path
        ? (isAbsolute(p.path) ? p.path : resolvePath(cwd, p.path))
        : cwd;
      const head = p.head_limit ?? config.defaultHeadLimit;
      const respectGitignore = p.respect_gitignore !== false;

      let files: string[];
      try {
        files = await fastGlob(p.pattern, {
          cwd: root,
          onlyFiles: true,
          dot: false,
          followSymbolicLinks: false,
        });
      } catch (e: any) {
        return jsonResult({ files: [], truncated: false, error: e?.message ?? String(e) });
      }

      if (respectGitignore) {
        const ig = await loadGitignoreStack(root);
        files = files.filter((f) => !ig.ignores(f));
      }

      const truncated = files.length > head;
      const sliced = truncated ? files.slice(0, head) : files;
      return jsonResult({ files: sliced, truncated });
    },
  } as ToolDefinition;
}

/**
 * Load .gitignore / .git/info/exclude / .ignore from `root` upward to filesystem root.
 * Returns an `ignore` instance with all rules merged.
 */
async function loadGitignoreStack(root: string) {
  const ig = ignore();
  let dir = root;
  while (true) {
    for (const name of [".gitignore", ".ignore", pathJoin(".git", "info", "exclude")]) {
      const p = pathJoin(dir, name);
      if (existsSync(p)) {
        try {
          ig.add((await readFile(p, "utf-8")).split("\n"));
        } catch {
          // ignore unreadable files
        }
      }
    }
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return ig;
}
