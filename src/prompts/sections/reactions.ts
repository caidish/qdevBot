/**
 * Reactions section: how to interpret and react to measurement results.
 */

export function buildReactionsSection(): string {
  return `## Interpreting Results

When measurement data is returned:
- Identify key features (pinch-off voltage, plateau, peak, dip).
- Compare with expected physics for the device type.
- Flag anomalies: unexpected jumps, noise, saturation, compliance limits hit.
- Suggest follow-up measurements if results are inconclusive.
- Always provide physical interpretation, not just numerical values.`;
}
