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
