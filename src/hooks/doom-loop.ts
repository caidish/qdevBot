/**
 * Doom-loop detector: a transformContext stage that identifies repeating
 * tool-call patterns and appends a synthetic reminder when the model is
 * stuck. Port of ForgeCode's algorithm with one physics-aware addition:
 * an error-correlation guard that suppresses detection when matched
 * calls were successful (legitimate polling).
 */

/**
 * Produce a stable JSON string for tool-call args, sorting object keys
 * recursively so that key-order differences do not produce different
 * signatures. Returns an empty string for null/undefined or input that
 * cannot be stringified (e.g., circular references).
 */
export function canonicalizeArgs(args: unknown): string {
  if (args === null || args === undefined) return "";
  try {
    return JSON.stringify(sortKeys(args));
  } catch {
    return "";
  }
}

function sortKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortKeys);
  if (value !== null && typeof value === "object") {
    const obj = value as Record<string, unknown>;
    const out: Record<string, unknown> = {};
    for (const k of Object.keys(obj).sort()) {
      out[k] = sortKeys(obj[k]);
    }
    return out;
  }
  return value;
}

import type { AgentMessage } from "@mariozechner/pi-agent-core";

export interface Signature {
  toolName: string;
  canonicalArgs: string;
  callId: string;
}

/**
 * Walk the conversation in chronological order. For each assistant
 * tool_use block, emit a Signature. Skips malformed entries that
 * lack a tool name.
 */
export function extractSignatures(messages: AgentMessage[]): Signature[] {
  const out: Signature[] = [];
  for (const msg of messages) {
    const m = msg as unknown as Record<string, unknown>;
    if (m.role !== "assistant") continue;
    const content = m.content;
    if (!Array.isArray(content)) continue;
    for (const block of content as Array<Record<string, unknown>>) {
      if (block.type !== "tool_use") continue;
      const toolName = block.name as string | undefined;
      const callId = block.id as string | undefined;
      if (!toolName || !callId) continue;
      out.push({
        toolName,
        canonicalArgs: canonicalizeArgs(block.input),
        callId,
      });
    }
  }
  return out;
}

/**
 * Build a Map<callId, isError> from tool-role messages so detection can
 * look up the outcome of each call referenced in a candidate pattern.
 */
export function extractErrorMap(messages: AgentMessage[]): Map<string, boolean> {
  const map = new Map<string, boolean>();
  for (const msg of messages) {
    const m = msg as unknown as Record<string, unknown>;
    if (m.role !== "tool") continue;
    const callId = m.tool_use_id as string | undefined;
    if (!callId) continue;
    const isError = Boolean(m.is_error);
    map.set(callId, isError);
  }
  return map;
}
