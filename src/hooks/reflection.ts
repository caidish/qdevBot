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

/**
 * A result is an error if any of:
 *   - it is an Error instance (thrown and caught by the wrapper)
 *   - it has isError === true
 *   - it has a truthy error field
 */
export function isToolError(result: unknown): boolean {
  if (result instanceof Error) return true;
  if (result === null || result === undefined) return false;
  if (typeof result !== "object") return false;
  const r = result as Record<string, unknown>;
  if (r.isError === true) return true;
  if (r.error !== null && r.error !== undefined && r.error !== false && r.error !== "") return true;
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
