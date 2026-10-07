/**
 * patch and multi_patch tools. Replaces Pi-Agent's edit.
 *
 * Behavior:
 *  - Exact match first.
 *  - If exact = 0 matches, fall back to whitespace/EOL-normalized match
 *    with byte-range back-mapping (preserves original indentation on splice).
 *  - replace_all=true uses exact-match-only and replaces every occurrence.
 *  - On any match failure, returns a structured error and does not write.
 *  - On success: snapshots the original (per session), writes the file,
 *    runs the post-write validation hook, returns content_hash + validation.
 */

import { Type, type Static } from "typebox";
import type { AgentToolResult } from "@earendil-works/pi-agent-core";
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import { readFile, writeFile } from "node:fs/promises";
import { isAbsolute, resolve as resolvePath } from "node:path";
import {
  findExactMatches,
  findNormalizedMatch,
  applyMatch,
  replaceAllExact,
} from "./internal/patch-match.js";
import { sha256 } from "./internal/fingerprint.js";
import { SnapshotMap } from "./internal/snapshots.js";
import { runValidation, type ValidationConfig } from "./internal/validate.js";

export function createPatchTool(
  cwd: string,
  snapshots: SnapshotMap,
  validation: ValidationConfig,
): ToolDefinition {
  const params = Type.Object({
    file_path: Type.String({ description: "Absolute or cwd-relative file path." }),
    old_string: Type.String({ description: "Exact text to find. Matched literally first; if not found, falls back to whitespace/EOL-normalized matching." }),
    new_string: Type.String({ description: "Replacement text. May be empty to delete old_string." }),
    replace_all: Type.Optional(
      Type.Boolean({ description: "Replace every exact occurrence of old_string. Default false." }),
    ),
  });

  return {
    name: "patch",
    label: "Patch",
    description:
      "Edit a file by replacing old_string with new_string. " +
      "Uses exact match first, then falls back to whitespace-tolerant matching. " +
      "Errors if old_string is ambiguous (set replace_all=true to replace all). " +
      "Runs post-write validation hooks for known languages.",
    parameters: params,
    async execute(_id: string, p: Static<typeof params>): Promise<AgentToolResult<unknown>> {
      const absPath = isAbsolute(p.file_path) ? p.file_path : resolvePath(cwd, p.file_path);
      return await runPatch(absPath, [p], snapshots, validation);
    },
  } as ToolDefinition;
}

/** Internal: shared driver used by both patch and multi_patch. */
export async function runPatch(
  absPath: string,
  edits: Array<{ old_string: string; new_string: string; replace_all?: boolean }>,
  snapshots: SnapshotMap,
  validation: ValidationConfig,
): Promise<AgentToolResult<unknown>> {
  let original: string;
  try {
    original = await readFile(absPath, "utf-8");
  } catch (e: any) {
    if (e?.code === "ENOENT") {
      return jsonResult({
        ok: false,
        error: { code: "FILE_NOT_FOUND", message: `File not found: ${absPath}` },
      });
    }
    return jsonResult({
      ok: false,
      error: { code: "READ_FAILED", message: e?.message ?? String(e) },
    });
  }

  let current = original;
  let totalEdits = 0;

  for (const edit of edits) {
    if (edit.replace_all) {
      const { result, count } = replaceAllExact(current, edit.old_string, edit.new_string);
      if (count === 0) {
        return jsonResult({
          ok: false,
          error: {
            code: "NO_MATCH",
            message: `old_string not found in ${absPath}`,
          },
        });
      }
      current = result;
      totalEdits += count;
      continue;
    }

    const exact = findExactMatches(current, edit.old_string);
    if (exact.length === 1) {
      current = applyMatch(current, exact[0], edit.new_string);
      totalEdits += 1;
      continue;
    }
    if (exact.length > 1) {
      return jsonResult({
        ok: false,
        error: {
          code: "MULTIPLE_MATCHES",
          message: `old_string matches ${exact.length} locations`,
          hint: "Set replace_all=true or add more context to disambiguate.",
          locations: exact.map((m) => m.line),
        },
      });
    }
    const normalized = findNormalizedMatch(current, edit.old_string);
    if (!normalized) {
      return jsonResult({
        ok: false,
        error: {
          code: "NO_MATCH",
          message: `old_string not found in ${absPath} (exact and normalized search both empty or ambiguous)`,
          hint: "Check that the snippet appears verbatim or matches a single block ignoring whitespace differences.",
        },
      });
    }
    current = applyMatch(current, normalized, edit.new_string);
    totalEdits += 1;
  }

  // Snapshot original (only stores the FIRST seen version per file per session).
  snapshots.store(absPath, original);

  try {
    await writeFile(absPath, current, "utf-8");
  } catch (e: any) {
    return jsonResult({
      ok: false,
      error: { code: "WRITE_FAILED", message: e?.message ?? String(e) },
    });
  }

  const validationResult = await runValidation(absPath, validation);

  return jsonResult({
    ok: true,
    file_path: absPath,
    edits_applied: totalEdits,
    content_hash: sha256(current),
    validation: validationResult,
  });
}

function jsonResult(data: unknown): AgentToolResult<unknown> {
  return { content: [{ type: "text", text: JSON.stringify(data) }], details: {} };
}

export function createMultiPatchTool(
  cwd: string,
  snapshots: SnapshotMap,
  validation: ValidationConfig,
): ToolDefinition {
  const editSchema = Type.Object({
    old_string: Type.String(),
    new_string: Type.String(),
    replace_all: Type.Optional(Type.Boolean()),
  });
  const params = Type.Object({
    file_path: Type.String({ description: "Absolute or cwd-relative file path. All edits apply to this single file." }),
    edits: Type.Array(editSchema, {
      description: "List of edits applied in order. If any edit fails, none are written.",
      minItems: 1,
    }),
  });

  return {
    name: "multi_patch",
    label: "Multi-Patch",
    description:
      "Apply multiple edits atomically to a single file. Each edit's old_string is searched in " +
      "the post-previous-edit content. If any edit fails to match, none are written.",
    parameters: params,
    async execute(_id: string, p: Static<typeof params>): Promise<AgentToolResult<unknown>> {
      const absPath = isAbsolute(p.file_path) ? p.file_path : resolvePath(cwd, p.file_path);
      if (!p.edits || p.edits.length === 0) {
        return { content: [{ type: "text", text: JSON.stringify({
          ok: false,
          error: { code: "NO_OP", message: "edits[] must contain at least one edit." },
        }) }], details: {} };
      }
      return await runPatch(absPath, p.edits, snapshots, validation);
    },
  } as ToolDefinition;
}
