/**
 * VS Code webview transport: the webview UI's wire to the extension host,
 * which owns the real stdio child (qdevbot --mode desktop). Requests and
 * responses are paired by requestId; events fan out; host diagnostics are
 * surfaced as contract notification events so the store toasts them.
 */

import type {
  DesktopEvent,
  DesktopRequest,
  DesktopResponse,
} from "../../../../src/desktop/contract";
import {
  DESKTOP_SCHEMA_VERSION,
  type DesktopConnectionIssue,
  type DesktopTransport,
} from "./types";
import { getVsCodeApi } from "./vscode-api";
import type { DeepLinkTarget } from "../state/desktop-store";

export interface VsCodeTransport extends DesktopTransport {
  /** Native directory picker via the extension host (null when cancelled). */
  pickDirectory(title: string): Promise<string | null>;
  /** Native single-file picker via the extension host (null when cancelled). */
  pickFile(title: string, filters?: Array<{ name: string; extensions: string[] }>): Promise<string | null>;
  /** Deep-link targets pushed by host-native notification clicks. */
  onDeepLink(listener: (target: DeepLinkTarget) => void): void;
  /** Product navigation selected from the native application menu. */
  onNavigation(listener: (target: "home" | "stations" | "settings") => void): void;
  /** Focus the host-authoritative Stop control without activating it. */
  focusNativeStop(): void;
  /** Mirror protected navigation into the native window's accessible title. */
  setNativeNavigationState(state: NativeNavigationState): void;
  /** Host/supervisor connection state changes. */
  onConnectionIssue(listener: (issue: DesktopConnectionIssue) => void): () => void;
}

export type NativeNavigationState = "clear" | "invalid-link" | "not-found";

export function createVsCodeTransport(): VsCodeTransport {
  const api = getVsCodeApi();
  if (!api) throw new Error("VS Code webview API is unavailable outside the extension host.");
  const listeners = new Set<(event: DesktopEvent) => void>();
  const deepLinkListeners = new Set<(target: DeepLinkTarget) => void>();
  const navigationListeners = new Set<(target: "home" | "stations" | "settings") => void>();
  const connectionIssueListeners = new Set<(issue: DesktopConnectionIssue) => void>();
  const pending = new Map<string, (response: DesktopResponse) => void>();
  const pickPending = new Map<string, (path: string | null) => void>();
  let pickSeq = 0;
  let eventSeq = 0;

  window.addEventListener("message", (messageEvent) => {
    const message = messageEvent.data as
      | { channel: "desktop-response"; response: DesktopResponse }
      | { channel: "desktop-event"; event: DesktopEvent }
      | { channel: "adapter-diagnostics"; diagnostics: { phase: string; code?: string; detail?: string } }
      | { channel: "pick-result"; nonce: string; path: string | null }
      | { channel: "deep-link"; target: DeepLinkTarget }
      | { channel: "deep-link-safe-state" }
      | { channel: "native-navigation"; target: "home" | "stations" | "settings" };
    if (!message || typeof message !== "object" || !("channel" in message)) return;
    if (message.channel === "desktop-response") {
      const resolve = pending.get(message.response.requestId);
      if (resolve) {
        pending.delete(message.response.requestId);
        resolve(message.response);
      }
      return;
    }
    if (message.channel === "desktop-event") {
      for (const listener of listeners) listener(message.event);
      return;
    }
    if (message.channel === "adapter-diagnostics") {
      if (
        message.diagnostics.code === "SUPERVISOR_DISCONNECTED"
        || message.diagnostics.code === "SUPERVISOR_RECONNECTED"
      ) {
        for (const listener of connectionIssueListeners) listener({
          code: message.diagnostics.code,
          ...(message.diagnostics.detail ? { detail: message.diagnostics.detail } : {}),
        });
      }
      eventSeq += 1;
      const synthetic: DesktopEvent<"notification"> = {
        schemaVersion: DESKTOP_SCHEMA_VERSION,
        eventId: `host-diagnostics-${eventSeq}`,
        requestId: null,
        sessionId: null,
        projectId: null,
        experimentId: null,
        eventType: "notification",
        occurredAt: new Date().toISOString(),
        payload: {
          severity: "error",
          title: `Adapter ${message.diagnostics.phase} issue`,
          body: message.diagnostics.detail ?? "The desktop adapter reported a problem.",
        },
      };
      for (const listener of listeners) listener(synthetic);
      return;
    }
    if (message.channel === "pick-result") {
      const resolve = pickPending.get(message.nonce);
      if (resolve) {
        pickPending.delete(message.nonce);
        resolve(message.path);
      }
      return;
    }
    if (message.channel === "deep-link") {
      for (const listener of deepLinkListeners) listener(message.target);
      return;
    }
    if (message.channel === "deep-link-safe-state") {
      for (const listener of deepLinkListeners) listener({ safeState: "invalid-link" });
      return;
    }
    if (message.channel === "native-navigation") {
      for (const listener of navigationListeners) listener(message.target);
      return;
    }
  });
  api.postMessage({ channel: "webview-ready" });

  return {
    request(request: DesktopRequest): Promise<DesktopResponse> {
      return new Promise((resolvePromise) => {
        pending.set(request.requestId, resolvePromise as (response: DesktopResponse) => void);
        api.postMessage({ channel: "desktop-request", request });
      });
    },
    onEvent(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    pickDirectory(title: string): Promise<string | null> {
      pickSeq += 1;
      const nonce = `pick-${pickSeq}`;
      return new Promise((resolvePromise) => {
        pickPending.set(nonce, resolvePromise);
        api.postMessage({ channel: "pick-directory", title, nonce });
      });
    },
    pickFile(title: string, filters?: Array<{ name: string; extensions: string[] }>): Promise<string | null> {
      pickSeq += 1;
      const nonce = `pick-${pickSeq}`;
      return new Promise((resolvePromise) => {
        pickPending.set(nonce, resolvePromise);
        api.postMessage({ channel: "pick-file", title, filters, nonce });
      });
    },
    onDeepLink(listener) {
      deepLinkListeners.add(listener);
    },
    onNavigation(listener) {
      navigationListeners.add(listener);
    },
    onConnectionIssue(listener) {
      connectionIssueListeners.add(listener);
      return () => connectionIssueListeners.delete(listener);
    },
    focusNativeStop() {
      api.postMessage({ channel: "native-stop-focus" });
    },
    setNativeNavigationState(state) {
      api.postMessage({ channel: "native-navigation-state", state });
    },
  };
}

export function hasVsCodeApi(): boolean {
  return getVsCodeApi() !== null;
}
