/**
 * WebviewRouter — deterministic message routing between the Desktop webview
 * and the DesktopChildBridge, plus host-side services the sandboxed webview
 * cannot perform (native directory picker). vscode-free and fully testable:
 * the activation glue injects real VS Code objects.
 */

import type { BridgeDiagnostics, DesktopTransportBridge } from "./child-bridge";

export interface WebviewLike {
  postMessage(message: unknown): Thenable<boolean> | boolean;
  onDidReceiveMessage(listener: (message: unknown) => void): void;
}

export interface WebviewRouterOptions {
  bridge: DesktopTransportBridge;
  webview: WebviewLike;
  pickDirectory?: (title: string) => Promise<string | undefined>;
  pickFile?: (title: string, filters?: Array<{ name: string; extensions: string[] }>) => Promise<string | undefined>;
}

type WebviewInbound =
  | { channel: "desktop-request"; request: Record<string, unknown> }
  | { channel: "webview-ready" }
  | { channel: "pick-directory"; title?: string; nonce: string }
  | { channel: "pick-file"; title?: string; filters?: Array<{ name: string; extensions: string[] }>; nonce: string };

export class WebviewRouter {
  private ready = false;
  private pendingDeepLink: unknown = null;

  constructor(private readonly options: WebviewRouterOptions) {
    options.webview.onDidReceiveMessage((message) => {
      void this.onWebviewMessage(message as WebviewInbound);
    });
    // Bridge events fan out to the webview.
    // (The bridge emits through its onEvent option at construction time.)
  }

  onBridgeEvent(event: Record<string, unknown>): void {
    this.post({ channel: "desktop-event", event });
  }

  onDeepLink(target: unknown): void {
    if (!this.ready) {
      this.pendingDeepLink = target;
      return;
    }
    this.post({ channel: "deep-link", target });
  }

  onBridgeDiagnostics(diagnostics: BridgeDiagnostics): void {
    this.post({ channel: "adapter-diagnostics", diagnostics });
  }

  private async onWebviewMessage(message: WebviewInbound): Promise<void> {
    if (!message || typeof message !== "object") return;
    if (message.channel === "webview-ready") {
      this.ready = true;
      if (this.pendingDeepLink !== null) {
        this.post({ channel: "deep-link", target: this.pendingDeepLink });
        this.pendingDeepLink = null;
      }
      return;
    }
    if (message.channel === "desktop-request") {
      try {
        const response = await this.options.bridge.request(message.request);
        this.post({ channel: "desktop-response", response });
      } catch (error) {
        const requestId = String((message.request as { requestId?: unknown }).requestId ?? "");
        this.post({
          channel: "desktop-response",
          response: {
            schemaVersion: (message.request as { schemaVersion?: unknown }).schemaVersion ?? null,
            requestId,
            sessionId: null,
            ok: false,
            error: {
              code: "HOST_TRANSPORT_FAILURE",
              message: error instanceof Error ? error.message : String(error),
              recoverable: true,
            },
          },
        });
      }
      return;
    }
    if (message.channel === "pick-directory" && this.options.pickDirectory) {
      const path = await this.options.pickDirectory(message.title ?? "Choose a Project directory");
      this.post({ channel: "pick-result", nonce: message.nonce, path: path ?? null, kind: "directory" });
      return;
    }
    if (message.channel === "pick-file" && this.options.pickFile) {
      // Only the host may touch the filesystem picker; the webview supplies
      // nothing but a title and extension filters. Cancel → null path.
      const path = await this.options.pickFile(message.title ?? "Choose a file", message.filters);
      this.post({ channel: "pick-result", nonce: message.nonce, path: path ?? null, kind: "file" });
    }
  }

  private post(message: unknown): void {
    void this.options.webview.postMessage(message);
  }
}
