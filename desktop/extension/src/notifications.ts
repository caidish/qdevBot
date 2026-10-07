/**
 * Host-native notification mapping (vscode-free, fully testable).
 *
 * Policy:
 *  - Only these families produce native notifications: approval.pending,
 *    measurement completion/failure, runtime.failed / runtime.recovered,
 *    safety.locked. Everything else stays an in-app toast.
 *  - Focus rule: while the host window is focused, info-level events do NOT
 *    become native spam; warning/error always surface.
 *  - Secret-free: native text is fixed product copy plus validated numeric
 *    progress. Arbitrary adapter strings never leave the process.
 */

export interface NativeNotificationSpec {
  severity: "info" | "warning" | "error";
  title: string;
  body: string;
  deepLink?: { projectId?: string | null; experimentId?: string | null; sessionId?: string | null };
}

interface Envelope {
  eventType: string;
  projectId?: string | null;
  experimentId?: string | null;
  sessionId?: string | null;
  payload: unknown;
}

function finiteCount(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value >= 0
    ? Math.floor(value)
    : null;
}

function measurementBody(payload: Record<string, unknown>, verb: string): string {
  const completed = finiteCount(payload.completed);
  const total = finiteCount(payload.total);
  return completed !== null && total !== null
    ? `Measurement ${verb} at ${completed}/${total}.`
    : `Measurement ${verb}.`;
}

function deepLinkOf(event: Envelope): NativeNotificationSpec["deepLink"] {
  return { projectId: event.projectId ?? null, experimentId: event.experimentId ?? null, sessionId: event.sessionId ?? null };
}

export function mapDesktopEventToNotification(
  event: Envelope,
  _options: { windowFocused: boolean },
): NativeNotificationSpec | null {
  const payload = (event.payload ?? {}) as Record<string, unknown>;

  switch (event.eventType) {
    case "approval.pending":
      return {
        severity: "warning",
        title: "QDevBot: approval needed",
        body: "Open QDevBot to review the pending InstrMCP consent.",
        deepLink: deepLinkOf(event),
      };

    case "measurement.progress": {
      if (payload.status === "completed") {
        return {
          severity: "info",
          title: "QDevBot: measurement completed",
          body: measurementBody(payload, "finished"),
          deepLink: deepLinkOf(event),
        };
      }
      if (payload.status === "failed" || payload.status === "aborted") {
        return {
          severity: "error",
          title: payload.status === "aborted" ? "QDevBot: measurement aborted" : "QDevBot: measurement failed",
          body: measurementBody(payload, payload.status === "aborted" ? "stopped" : "failed"),
          deepLink: deepLinkOf(event),
        };
      }
      return null;
    }

    case "runtime.failed":
      return {
        severity: "error",
        title: "QDevBot: runtime failed",
        body: "A runtime component failed. Open QDevBot for details.",
        deepLink: deepLinkOf(event),
      };

    case "runtime.recovered":
      return {
        severity: "info",
        title: "QDevBot: runtime recovered",
        body: "The runtime recovered. Open QDevBot to verify station health.",
        deepLink: deepLinkOf(event),
      };

    case "safety.locked": {
      const count = Array.isArray(payload.failedInstruments) ? payload.failedInstruments.length : null;
      return {
        severity: "error",
        title: "QDevBot: safety lock — state unknown",
        body: count === null
          ? "Hardware writes are blocked because final state is unknown."
          : `Hardware writes are blocked; ${count} instrument${count === 1 ? "" : "s"} could not be verified.`,
        deepLink: deepLinkOf(event),
      };
    }

    case "notification":
      // Generic app notifications contain arbitrary text and remain in-app.
      // Dedicated typed events above cover native safety/lifecycle alerts.
      return null;

    default:
      return null;
  }
}

/** Focus policy gate: info-level events are suppressed while the window is focused. */
export function shouldNotifyNatively(spec: NativeNotificationSpec, options: { windowFocused: boolean }): boolean {
  if (spec.severity === "info" && options.windowFocused) return false;
  return true;
}
