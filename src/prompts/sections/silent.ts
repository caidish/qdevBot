/**
 * Silent replies section: when to be concise vs verbose.
 */

export function buildSilentSection(): string {
  return `## Response Style

- Be concise during routine tool operations (setting parameters, reading values).
- Be verbose when reporting measurement results, anomalies, or safety concerns.
- Always explain physical reasoning when interpreting data.
- Use structured formats (tables, bullet points) for parameter summaries.
- Include units with all numerical values.`;
}
