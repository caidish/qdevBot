/**
 * AdapterHub — testable activation wiring between the stdio child bridge and
 * any number of webview routers. The previous routerRef-in-closure approach
 * silently dropped every child event (it was never assigned); this hub owns
 * the bridge sinks at construction time and fans out deterministically.
 * vscode-free: extension.ts injects VS Code objects at the edges.
 */

import type { BridgeDiagnostics, DesktopTransportBridge } from "./child-bridge";
import type { WebviewRouter } from "./webview-router";

export interface AdapterHubOptions {
  spawnBridge: (sinks: {
    onEvent: (event: Record<string, unknown>) => void;
    onDiagnostics: (diagnostics: BridgeDiagnostics) => void;
  }) => DesktopTransportBridge;
  /** Host-level diagnostics surface (e.g. showErrorMessage in the extension). */
  onHostDiagnostics?: (diagnostics: BridgeDiagnostics) => void;
  /** Optional tap on every adapter event (native notification mapping). */
  onAnyEvent?: (event: Record<string, unknown>) => void;
}

export class AdapterHub {
  readonly bridge: DesktopTransportBridge;
  private readonly routers = new Set<WebviewRouter>();

  constructor(options: AdapterHubOptions) {
    this.bridge = options.spawnBridge({
      onEvent: (event) => {
        for (const router of this.routers) router.onBridgeEvent(event);
        options.onAnyEvent?.(event);
      },
      onDiagnostics: (diagnostics) => {
        for (const router of this.routers) router.onBridgeDiagnostics(diagnostics);
        options.onHostDiagnostics?.(diagnostics);
      },
    });
  }

  /** Attach a webview router; returns a detach function. */
  attach(router: WebviewRouter): () => void {
    this.routers.add(router);
    return () => this.routers.delete(router);
  }

  get routerCount(): number {
    return this.routers.size;
  }

  /** Forward a deep-link target to every attached webview. */
  broadcastDeepLink(target: { projectId?: string | null; experimentId?: string | null; sessionId?: string | null }): void {
    for (const router of this.routers) router.onDeepLink(target);
  }

  async start(): Promise<void> {
    await this.bridge.start();
  }

  async dispose(): Promise<void> {
    this.routers.clear();
    await this.bridge.dispose();
  }
}

// ---------- activation marker (handshake-gated) ----------

export interface ActivationMarkerInfo {
  pid: number | undefined;
  schema: string;
  adapter: string;
}

/**
 * The success marker is only well-formed with a live adapter child PID; a
 * missing PID can never produce one.
 */
export function buildSuccessMarker(info: ActivationMarkerInfo): string {
  if (info.pid === undefined || info.pid === null) {
    throw new Error("adapter child PID is required for the activation marker.");
  }
  return `${new Date().toISOString()} qdevbot-desktop activated; handshake=ok; schema=${info.schema}; pid=${info.pid}; adapter=${info.adapter}\n`;
}

/**
 * Write the activation marker ONLY after the real schema handshake resolved.
 * A failed handshake (or a child that died during it) returns false and
 * leaves no success marker behind.
 */
export async function activateWithHandshake(options: {
  start: () => Promise<void>;
  getPid: () => number | undefined;
  schema: string;
  adapter: string;
  writeMarker: (content: string) => Promise<void> | void;
}): Promise<boolean> {
  try {
    await options.start();
  } catch {
    return false;
  }
  await options.writeMarker(
    buildSuccessMarker({ pid: options.getPid(), schema: options.schema, adapter: options.adapter }),
  );
  return true;
}
