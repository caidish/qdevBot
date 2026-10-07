/**
 * Typed client over a DesktopTransport.
 *
 * Builds contract envelopes, pairs responses to requests, unwraps typed
 * payloads, and routes events to subscribers. All UI code talks to this
 * client; nothing else in the webview knows the wire format.
 */

import type {
  DesktopEvent,
  DesktopEventPayloads,
  DesktopEventType,
  DesktopRequest,
  DesktopRequestMethod,
  DesktopRequestPayloads,
  DesktopResponse,
  DesktopResponsePayloads,
} from "../../../../src/desktop/contract";
import {
  DESKTOP_SCHEMA_VERSION,
  type DesktopConnectionIssue,
  type DesktopTransport,
} from "./types";

export class DesktopRequestError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly recoverable: boolean,
    readonly details?: unknown,
  ) {
    super(message);
    this.name = "DesktopRequestError";
  }
}

type EventListener = (event: DesktopEvent) => void;

/**
 * Desktop RPC is a JSON protocol. Browser objects can still contain optional
 * properties whose value is `undefined`; structured-clone preserves those
 * properties, while the trusted Code OSS bridge correctly rejects them as
 * non-JSON. Normalize once at the typed client boundary so every transport
 * observes the same wire payload that stdio JSON encoding would produce.
 */
function jsonWireValue<T>(value: T): T {
  const encoded = JSON.stringify(value);
  if (encoded === undefined) throw new Error("Desktop request payload is not JSON serializable.");
  return JSON.parse(encoded) as T;
}

export class DesktopClient {
  private requestSeq = 0;
  private readonly listeners = new Set<EventListener>();
  /**
   * Routing context for prompt/abort and other session-scoped requests.
   * Changed ONLY by an explicit setSessionContext call (user selection,
   * start/resume, or authoritative state reattach). Async events and
   * responses NEVER mutate it — a late event from another session cannot
   * redirect the next request.
   */
  private currentSessionId: string | null = null;

  constructor(private readonly transport: DesktopTransport) {
    this.transport.onEvent((event) => {
      for (const listener of this.listeners) listener(event);
    });
  }

  get sessionId(): string | null {
    return this.currentSessionId;
  }

  /** The ONLY way session routing changes. */
  setSessionContext(sessionId: string | null): void {
    this.currentSessionId = sessionId;
  }

  /** The transport, when it offers native pickers (host-only). */
  get transportWithPicker(): {
    pickDirectory(title: string): Promise<string | null>;
    pickFile?(title: string, filters?: Array<{ name: string; extensions: string[] }>): Promise<string | null>;
  } | null {
    const candidate = this.transport as Partial<{
      pickDirectory(title: string): Promise<string | null>;
      pickFile(title: string, filters?: Array<{ name: string; extensions: string[] }>): Promise<string | null>;
    }>;
    return typeof candidate.pickDirectory === "function"
      ? (candidate as {
          pickDirectory(title: string): Promise<string | null>;
          pickFile?(title: string, filters?: Array<{ name: string; extensions: string[] }>): Promise<string | null>;
        })
      : null;
  }

  /** Focuses the trusted host Stop control when this is the Code OSS webview. */
  focusNativeStop(): boolean {
    if (typeof this.transport.focusNativeStop !== "function") return false;
    this.transport.focusNativeStop();
    return true;
  }

  get hasNativeSafetyChrome(): boolean {
    return typeof this.transport.focusNativeStop === "function";
  }

  /** Call a contract method. Resolves with the typed payload; throws DesktopRequestError on an error envelope. */
  async call<M extends DesktopRequestMethod>(
    method: M,
    payload: DesktopRequestPayloads[M],
  ): Promise<DesktopResponsePayloads[M]> {
    this.requestSeq += 1;
    const request: DesktopRequest<M> = {
      schemaVersion: DESKTOP_SCHEMA_VERSION,
      requestId: `wv-${this.requestSeq}`,
      sessionId: this.currentSessionId,
      method,
      payload: jsonWireValue(payload),
    };
    const response = (await this.transport.request(request)) as DesktopResponse<M>;
    if (!response.ok || response.payload === undefined) {
      const error = response.error ?? {
        code: "EMPTY_RESPONSE",
        message: "The adapter returned no payload.",
        recoverable: true,
      };
      throw new DesktopRequestError(error.code, error.message, error.recoverable, error.details);
    }
    return response.payload;
  }

  /** Subscribe to one event family with a typed payload. */
  on<E extends DesktopEventType>(
    eventType: E,
    listener: (payload: DesktopEventPayloads[E], event: DesktopEvent<E>) => void,
  ): () => void {
    return this.onAny((event) => {
      if (event.eventType === eventType) {
        listener(event.payload as DesktopEventPayloads[E], event as DesktopEvent<E>);
      }
    });
  }

  /** Subscribe to every event. */
  onAny(listener: EventListener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /** Subscribe to host/supervisor transport changes when the real Desktop transport exposes them. */
  onConnectionIssue(listener: (issue: DesktopConnectionIssue) => void): () => void {
    return this.transport.onConnectionIssue?.(listener) ?? (() => {});
  }
}
