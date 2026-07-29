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
import { DESKTOP_SCHEMA_VERSION, type DesktopTransport } from "./types";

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

export class DesktopClient {
  private requestSeq = 0;
  private readonly listeners = new Set<EventListener>();
  /** sessionId observed on the most recent envelope; carried onto requests. */
  private currentSessionId: string | null = null;

  constructor(private readonly transport: DesktopTransport) {
    this.transport.onEvent((event) => {
      if (event.sessionId) this.currentSessionId = event.sessionId;
      for (const listener of this.listeners) listener(event);
    });
  }

  get sessionId(): string | null {
    return this.currentSessionId;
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
      payload,
    };
    const response = (await this.transport.request(request)) as DesktopResponse<M>;
    if (response.sessionId) this.currentSessionId = response.sessionId;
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
}
