/**
 * Heartbeat instructions for long operations (Full mode only).
 */

export function buildHeartbeatSection(): string {
  return `## Heartbeat

During long-running operations (sweeps, analysis, data processing):
- Send periodic status updates every 30 seconds.
- Include what is currently happening and estimated progress.
- If a sweep is running, report current parameter values and any anomalies.
- If waiting for instrument response, indicate the wait state.`;
}
