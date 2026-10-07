/**
 * Webview-side mirror of the Desktop contract transport surface.
 *
 * Contract types are imported type-only from the backend-owned
 * src/desktop/contract.ts — they are erased at build time, so the webview
 * never depends on a transport or runtime detail of the backend. The schema
 * version literal is mirrored here and pinned by a unit test against the real
 * contract (tests/desktop-ui/test-transport-client.ts).
 */

import type {
  DesktopEvent,
  DesktopRequest,
  DesktopResponse,
} from "../../../../src/desktop/contract";

export const DESKTOP_SCHEMA_VERSION = "1.0.0" as const;

export interface DesktopConnectionIssue {
  code: "SUPERVISOR_DISCONNECTED" | "SUPERVISOR_RECONNECTED";
  detail?: string;
}

/**
 * A DesktopTransport carries typed envelopes in both directions. The webview
 * has exactly three implementations:
 *  - in-process (extension host wires the real DesktopAdapter),
 *  - mock (UI-only development and component tests),
 *  - (later) stdio/IPC if the adapter ships as a separate process.
 */
export interface DesktopTransport {
  /** Send a request; resolves with the matching typed response. */
  request(request: DesktopRequest): Promise<DesktopResponse>;
  /** Subscribe to asynchronous events. Returns an unsubscribe function. */
  onEvent(listener: (event: DesktopEvent) => void): () => void;
  /** Subscribe to trusted host/supervisor connection state changes. */
  onConnectionIssue?(listener: (issue: DesktopConnectionIssue) => void): () => void;
  /** Ask the trusted Code OSS host to focus its native Stop control. */
  focusNativeStop?(): void;
  /** Tear the transport down. */
  close?(): void;
}
