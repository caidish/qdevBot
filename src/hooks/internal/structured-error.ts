/**
 * Detect tool-result error signals beyond Pi-Agent's SDK-level isError flag.
 *
 * Two patterns are recognized:
 *
 *   1. Phase 1's "structured error in content" convention. Tools like
 *      patch / multi_patch / fs_search / find_files report operation
 *      failures via a successful AgentToolResult with JSON shaped
 *      { ok: false, error: { code, message, hint? } } embedded in
 *      the result's text content. Pi-Agent reports
 *      ToolResultMessage.isError === false because the tool returned
 *      (didn't throw), so Phase 2's hooks would otherwise miss the failure.
 *
 *   2. Phase 2's reflection-wrap XML. The reflection wrapper rewrites
 *      error result content as `<tool_call_error>...</tool_call_error>`
 *      at execute time. By the time `extractErrorMap` walks toolResult
 *      messages in transformContext, the original JSON is gone — replaced
 *      by this XML. The doom-loop's error-correlation guard must still
 *      recognize these as errors.
 *
 * Returns true when ANY text block matches either pattern. The structured
 * JSON case requires both `ok === false` and a non-null object `error`
 * field, to avoid misclassifying a `{ ok: false }` no-op signal. Note that
 * arrays also satisfy `typeof === "object"`, so `{ ok: false, error: [] }`
 * also matches — intentional, mirroring the broader rule in `isToolError`
 * that any truthy non-empty `error` field signals failure.
 */
export function hasStructuredError(content: unknown): boolean {
  if (!Array.isArray(content)) return false;
  for (const block of content as Array<Record<string, unknown>>) {
    if (block.type !== "text" || typeof block.text !== "string") continue;
    const text = block.text;
    // Pattern 2: reflection-wrap XML (post-wrap form). `wrapErrorAsReflection`
    // always emits this at column 0, so we anchor to the start to avoid
    // false-positives on files whose content happens to mention the tag
    // (e.g., this repo's own design spec).
    if (text.trimStart().startsWith("<tool_call_error>")) return true;
    // Pattern 1: structured { ok: false, error: {...} } JSON (raw form)
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      continue;
    }
    if (parsed === null || typeof parsed !== "object") continue;
    const p = parsed as Record<string, unknown>;
    if (p.ok === false && p.error !== null && typeof p.error === "object") {
      return true;
    }
  }
  return false;
}
