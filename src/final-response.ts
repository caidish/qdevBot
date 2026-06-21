export const ANALYTICAL_CONCLUSION_PROMPT =
  'Write the analytical conclusion now. Include a "Conclusion" section with explicit claims tied to the task rubric criteria. Do not only list tool calls, sweep status, or artifact paths.';

const MIN_ANALYTICAL_RESPONSE_CHARS = 120;

const STATUS_MARKER_RE =
  /\b(done|finished|complete|completed|ran|executed|performed|measured|swept|sweep|saved|wrote|created|generated|exported|plotted|plot|artifact|artifacts|database|db|png|log|trace|notebook|tool|instrmcp|qcodes|measureit)\b/i;

const ANALYTICAL_CLAIM_RE =
  /\b(conclusion|conclude|indicates|suggests|shows|demonstrates|consistent|therefore|because|identified|observed|estimated|threshold|pinch[- ]?off|transition|peak|dip|minimum|maximum|slope|period|hysteresis|noise floor|decreases|increases|monotonic|plateau|coulomb|diamond|landau|filling|mobility)\b/i;

function statusOnly(text: string): boolean {
  const parts = text
    .split(/(?:[.!?]\s+|\n+)/)
    .map((part) => part.replace(/^[-*]\s*/, "").trim())
    .filter(Boolean);

  return parts.length > 0
    && parts.every((part) => STATUS_MARKER_RE.test(part))
    && !ANALYTICAL_CLAIM_RE.test(text);
}

export function needsAnalyticalConclusion(text: string): boolean {
  const trimmed = text.replace(/\s+/g, " ").trim();
  if (!trimmed) return true;
  if (trimmed.length < MIN_ANALYTICAL_RESPONSE_CHARS) return true;
  return statusOnly(text);
}
