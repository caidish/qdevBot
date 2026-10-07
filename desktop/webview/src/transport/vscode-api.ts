/**
 * Single VS Code webview API acquisition. In a real webview,
 * acquireVsCodeApi() THROWS when called twice — every module must share this
 * singleton. Returns null outside a host (dev server, jsdom).
 */

export interface VsCodeWebviewApi {
  postMessage(message: unknown): void;
  getState(): unknown;
  setState(state: unknown): unknown;
}

let cached: VsCodeWebviewApi | null | undefined;

/**
 * Null ONLY means "not running in a VS Code webview" (dev server, jsdom).
 * If the API exists but acquisition itself throws, that is a real host
 * failure — we rethrow loudly instead of silently degrading to a mock
 * transport, which would fake the product.
 */
export function getVsCodeApi(): VsCodeWebviewApi | null {
  if (cached !== undefined) return cached;
  const acquire = (globalThis as { acquireVsCodeApi?: () => VsCodeWebviewApi }).acquireVsCodeApi;
  if (typeof acquire !== "function") {
    cached = null;
    return cached;
  }
  cached = acquire(); // throws on real acquisition failure — intentionally uncaught
  return cached;
}

/** Test hook: reset the singleton between cases. */
export function __resetVsCodeApiForTests(): void {
  cached = undefined;
}
