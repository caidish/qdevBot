/**
 * In-process transport: wraps anything that can handle a DesktopRequest and
 * report DesktopEvents — most importantly the backend's real DesktopAdapter.
 * This is the transport the Desktop extension host wires to the adapter, and
 * the one the integration tests use to run the webview client against the
 * real backend with a fake Agent bridge.
 */

import type { DesktopEvent, DesktopRequest, DesktopResponse } from "../../../../src/desktop/contract";
import type { DesktopTransport } from "./types";

export interface InProcessEndpoint {
  handle(request: DesktopRequest): Promise<DesktopResponse>;
}

export interface InProcessTransport extends DesktopTransport {
  /** Host side: push an event emitted by the endpoint into the transport. */
  emitEvent(event: DesktopEvent): void;
}

export function createInProcessTransport(endpoint: InProcessEndpoint): InProcessTransport {
  const listeners = new Set<(event: DesktopEvent) => void>();
  return {
    request: (request) => endpoint.handle(request),
    onEvent(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    emitEvent(event) {
      for (const listener of listeners) listener(event);
    },
  };
}
