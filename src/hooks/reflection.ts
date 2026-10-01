/**
 * Tool-error reflection wrapper. Augments tool error results with a
 * reflection prompt embedded in XML, modeled on ForgeCode's pattern in
 * .ref_forgecode/crates/forge_domain/src/tools/result.rs.
 *
 * Single-stage: every tool error gets the reflection text. No attempt
 * counter. Configurable per-tool via neverReflectTools.
 */

export const REFLECTION_TEXT = `You must now deeply reflect on the error above:
1. Pinpoint exactly what was wrong with the tool call — was it the wrong tool,
   incorrect or missing parameters, or malformed structure?
2. Explain why that mistake happened. Did you misunderstand the tool's schema?
   Miss a required field? Misread the context?
3. Make the correct tool call as it should have been made.

Do NOT skip this reflection.`;

import { hasStructuredError } from "./internal/structured-error.js";

/**
 * A result is an error if any of:
 *   - it is an Error instance (thrown and caught by the wrapper)
 *   - it has isError === true
 *   - it has a truthy error field
 *   - its content carries a Phase-1-shaped { ok: false, error: {...} } JSON
 */
export function isToolError(result: unknown): boolean {
  if (result instanceof Error) return true;
  if (result === null || result === undefined) return false;
  if (typeof result !== "object") return false;
  const r = result as Record<string, unknown>;
  if (r.isError === true) return true;
  if (r.error !== null && r.error !== undefined && r.error !== false && r.error !== "") return true;
  if (hasStructuredError(r.content)) return true;
  return false;
}

/**
 * Build the reflection-wrapped XML body. Escapes any literal "]]>" in the
 * cause by splitting it across two CDATA sections so the XML stays valid.
 */
export function wrapErrorAsReflection(causeText: string): string {
  const safe = escapeCdata(causeText);
  return `<tool_call_error>
  <cause><![CDATA[${safe}]]></cause>
  <reflection>${REFLECTION_TEXT}</reflection>
</tool_call_error>`;
}

function escapeCdata(s: string): string {
  // Replace ]]> with ]]]]><![CDATA[> — each instance becomes two CDATA sections,
  // preserving the literal ]]> in the document.
  return s.split("]]>").join("]]]]><![CDATA[>");
}

// ---------------------------------------------------------------------------
// Wrappers
// ---------------------------------------------------------------------------

import type { AgentTool, AgentToolResult, AgentToolUpdateCallback } from "@earendil-works/pi-agent-core";
import type { TSchema, Static } from "typebox";
import type { ReflectionConfig } from "./index.js";

interface ReflectionTraceSink {
  recordReflectionInjected(toolName: string, callId: string): void;
}

interface ToolDefinitionLike<TParams extends TSchema = TSchema, TDetails = unknown> {
  name: string;
  label: string;
  description: string;
  parameters: TParams;
  execute(
    toolCallId: string,
    params: Static<TParams>,
    signal: AbortSignal | undefined,
    onUpdate: AgentToolUpdateCallback<TDetails> | undefined,
    ctx: any,
  ): Promise<AgentToolResult<TDetails>>;
  renderCall?: unknown;
  renderResult?: unknown;
}

/**
 * Build an AgentToolResult that contains the reflection-wrapped XML in its
 * single text-content block. Preserves the original result's `details`.
 */
function buildReflectedResult<T>(original: AgentToolResult<T> | unknown, causeText: string): AgentToolResult<T> {
  const details = (original as any)?.details ?? ({} as T);
  return {
    content: [{ type: "text", text: wrapErrorAsReflection(causeText) }],
    details: details as T,
  };
}

/**
 * Extract the original error text from a result for inclusion in the cause.
 * Order: Error.message → result.content text concatenation → JSON.stringify.
 */
function extractErrorText(result: unknown): string {
  if (result instanceof Error) return result.message;
  if (result && typeof result === "object") {
    const r = result as Record<string, unknown>;
    const content = r.content;
    if (Array.isArray(content)) {
      const parts = (content as Array<Record<string, unknown>>)
        .filter((b) => b.type === "text" && typeof b.text === "string")
        .map((b) => b.text as string);
      if (parts.length > 0) return parts.join("\n");
    }
    if (typeof r.error === "string") return r.error;
    try {
      return JSON.stringify(result);
    } catch {
      return String(result);
    }
  }
  return String(result);
}

/**
 * Wrap an AgentTool. On error, replaces the result content with the
 * reflection-wrapped XML and emits reflection_injected telemetry.
 * Catches thrown exceptions.
 */
export function wrapToolForReflection<TParams extends TSchema = TSchema, TDetails = any>(
  tool: AgentTool<TParams, TDetails>,
  config: ReflectionConfig,
  trace: ReflectionTraceSink | undefined,
): AgentTool<TParams, TDetails> {
  if (!config.enabled) return tool;
  if (config.neverReflectTools.includes(tool.name)) return tool;

  return {
    ...tool,
    execute: async (
      toolCallId: string,
      params: Static<TParams>,
      signal?: AbortSignal,
      onUpdate?: AgentToolUpdateCallback<TDetails>,
    ): Promise<AgentToolResult<TDetails>> => {
      let result: AgentToolResult<TDetails> | unknown;
      try {
        result = await tool.execute(toolCallId, params, signal, onUpdate);
      } catch (err) {
        result = err;
      }
      if (!isToolError(result)) {
        return result as AgentToolResult<TDetails>;
      }
      const cause = extractErrorText(result);
      trace?.recordReflectionInjected(tool.name, toolCallId);
      return buildReflectedResult<TDetails>(result, cause);
    },
  };
}

/**
 * Same as wrapToolForReflection but for ToolDefinition (5-param execute).
 */
export function wrapToolDefinitionForReflection<TParams extends TSchema = TSchema, TDetails = unknown>(
  tool: ToolDefinitionLike<TParams, TDetails>,
  config: ReflectionConfig,
  trace: ReflectionTraceSink | undefined,
): ToolDefinitionLike<TParams, TDetails> {
  if (!config.enabled) return tool;
  if (config.neverReflectTools.includes(tool.name)) return tool;

  return {
    ...tool,
    execute: async (
      toolCallId: string,
      params: Static<TParams>,
      signal: AbortSignal | undefined,
      onUpdate: AgentToolUpdateCallback<TDetails> | undefined,
      ctx: any,
    ): Promise<AgentToolResult<TDetails>> => {
      let result: AgentToolResult<TDetails> | unknown;
      try {
        result = await tool.execute(toolCallId, params, signal, onUpdate, ctx);
      } catch (err) {
        result = err;
      }
      if (!isToolError(result)) {
        return result as AgentToolResult<TDetails>;
      }
      const cause = extractErrorText(result);
      trace?.recordReflectionInjected(tool.name, toolCallId);
      return buildReflectedResult<TDetails>(result, cause);
    },
  };
}
