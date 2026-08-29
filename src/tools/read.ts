/**
 * Read tool — reads file contents with line ranges, per-line truncation,
 * line numbering, full-file SHA-256, and visual content (image / PDF) detection.
 *
 * Replaces Pi-Agent's createReadTool entirely.
 */

import { Type, type Static } from "typebox";
import type { AgentTool, AgentToolResult } from "@earendil-works/pi-agent-core";
import { readFile, stat } from "node:fs/promises";
import { isAbsolute, resolve as resolvePath } from "node:path";
import { sha256, detectMime, isVisualMime } from "./internal/fingerprint.js";
import {
  resolveRange,
  truncateLineByCodepoints,
  formatNumberedLines,
} from "./internal/line-range.js";

export interface ReadToolConfig {
  maxFileBytes: number;
  maxLines: number;
  maxLineChars: number;
}

const DEFAULT_CONFIG: ReadToolConfig = {
  maxFileBytes: 10 * 1024 * 1024,
  maxLines: 2000,
  maxLineChars: 500,
};

export function createReadTool(
  cwd: string,
  configOverride?: Partial<ReadToolConfig>,
): AgentTool<any> {
  const config: ReadToolConfig = { ...DEFAULT_CONFIG, ...configOverride };

  const params = Type.Object({
    file_path: Type.String({ description: "Absolute or cwd-relative file path." }),
    start_line: Type.Optional(
      Type.Number({ description: "1-indexed inclusive start line." }),
    ),
    end_line: Type.Optional(
      Type.Number({ description: "1-indexed inclusive end line." }),
    ),
  });

  return {
    name: "read",
    label: "Read",
    description:
      "Read file contents. Supports text and visual files (image/PDF returned as base64). " +
      "For text, line numbers are always shown. Use start_line/end_line for large files. " +
      "Default cap is 2000 lines; larger files emit a next_range_hint.",
    parameters: params,
    async execute(_id: string, rawParams: unknown): Promise<AgentToolResult<unknown>> {
      const p = rawParams as Static<typeof params>;
      const absPath = isAbsolute(p.file_path) ? p.file_path : resolvePath(cwd, p.file_path);

      let st;
      try {
        st = await stat(absPath);
      } catch {
        return errorResult({
          code: "FILE_NOT_FOUND",
          message: `File not found: ${p.file_path}`,
        });
      }

      if (st.size > config.maxFileBytes) {
        return errorResult({
          code: "FILE_TOO_LARGE",
          message: `File ${p.file_path} is ${st.size} bytes; max ${config.maxFileBytes}`,
          hint: "Read a different file or raise tools.read.maxFileBytes",
        });
      }

      let buffer: Buffer;
      try {
        buffer = await readFile(absPath);
      } catch (e) {
        return errorResult({
          code: "READ_FAILED",
          message: e instanceof Error ? e.message : String(e),
        });
      }

      const hash = sha256(buffer);
      const mime = await detectMime(buffer.subarray(0, Math.min(4096, buffer.length)));

      if (isVisualMime(mime)) {
        return jsonResult({
          image: { base64: buffer.toString("base64"), mime: mime! },
          info: { hash, mime },
        });
      }

      let text: string;
      try {
        // Strict UTF-8 decode (TextDecoder with fatal: true).
        text = new TextDecoder("utf-8", { fatal: true }).decode(buffer);
      } catch (e) {
        return errorResult({
          code: "INVALID_UTF8",
          message: `File is not valid UTF-8: ${e instanceof Error ? e.message : String(e)}`,
        });
      }

      const lines = text.split("\n");
      // Trailing newline in file produces an empty final entry — drop only that.
      if (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();

      const total = lines.length;
      const [start, end] = resolveRange(p.start_line, p.end_line, total, config.maxLines);

      let truncatedLines = 0;
      const slice = lines.slice(start - 1, end).map((line) => {
        const truncated = truncateLineByCodepoints(line, config.maxLineChars);
        if (truncated !== line) truncatedLines++;
        return truncated;
      });

      const formatted = formatNumberedLines(slice, start);
      const nextRangeHint =
        end < total
          ? `showing ${start}–${end} of ${total}; read with start_line=${end + 1}`
          : undefined;

      return jsonResult({
        content: formatted,
        info: {
          start_line: start,
          end_line: end,
          total_lines: total,
          hash,
          mime: mime ?? "text/plain",
          truncated_lines: truncatedLines,
          next_range_hint: nextRangeHint,
        },
      });
    },
  };
}

function jsonResult(data: unknown): AgentToolResult<unknown> {
  return {
    content: [{ type: "text", text: JSON.stringify(data) }],
    details: {},
  };
}

function errorResult(error: {
  code: string;
  message: string;
  hint?: string;
}): AgentToolResult<unknown> {
  return jsonResult({ ok: false, error });
}
