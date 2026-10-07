/**
 * Audit detail redaction. The audit timeline shows structure, never secrets:
 * sensitive keys (tokens, credentials, headers, auth material) are masked in
 * place, and long values are truncated. Pure and fully testable.
 */

const SENSITIVE_KEY = /token|secret|password|credential|api[-_]?key|authorization|auth|header|cookie|bearer/i;
const SENSITIVE_VALUE = /(?:bearer\s+\S+|sk-[a-z0-9_-]{3,}|(?:api[-_]?key|token|secret|password|authorization|cookie|credential)\s*[:=]\s*\S+|https?:\/\/[^/\s:@]+:[^@\s/]+@)/i;
const MAX_VALUE_LENGTH = 240;
const MASK = "•••";

export function redactValue(key: string, value: unknown): unknown {
  if (SENSITIVE_KEY.test(key)) return MASK;
  if (value === null || value === undefined) return value;
  if (typeof value === "string") {
    if (SENSITIVE_VALUE.test(value)) return MASK;
    return value.length > MAX_VALUE_LENGTH ? `${value.slice(0, MAX_VALUE_LENGTH)}…` : value;
  }
  if (Array.isArray(value)) return value.map((item) => redactValue("", item));
  if (typeof value === "object") return redactDetails(value as Record<string, unknown>);
  return value;
}

export function redactDetails(details: Record<string, unknown> | undefined): Record<string, unknown> | undefined {
  if (!details) return details;
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(details)) {
    out[key] = redactValue(key, value);
  }
  return out;
}
