import type { Frame, Page } from "@playwright/test";

export type FrameDiscoveryOptions = {
  timeoutMs?: number;
  pollIntervalMs?: number;
};

const DEFAULT_TIMEOUT_MS = 15_000;
const DEFAULT_POLL_INTERVAL_MS = 100;

export const PRIMARY_ROOT_SELECTOR = 'body > main#qdevbot-primary-workbench[data-qdevbot-primary-workbench="true"]';
export const PRIMARY_MOUNT_SELECTOR = ':scope > [data-qdevbot-webview-mount]';
export const PRIMARY_FRAME_SELECTOR = `${PRIMARY_MOUNT_SELECTOR} > iframe.webview`;
export const WEBAPP_CONTENT_FRAME_SELECTOR = "iframe#active-frame";

export function isQdevbotInternalWebviewUrl(value: string): boolean {
  try {
    return new URL(value).protocol === "vscode-webview:";
  } catch {
    return false;
  }
}

export function isJupyterLabFrameUrl(value: string): boolean {
  try {
    const url = new URL(value);
    const loopback = url.hostname === "localhost" || url.hostname === "127.0.0.1" || url.hostname === "[::1]" || url.hostname === "::1";
    const routeSegments = new Set(url.pathname.split("/").filter(Boolean));
    return loopback
      && (url.protocol === "http:" || url.protocol === "https:")
      && (routeSegments.has("lab") || routeSegments.has("doc"));
  } catch {
    return false;
  }
}

function timeout(options: FrameDiscoveryOptions): number {
  return options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
}

function pollInterval(options: FrameDiscoveryOptions): number {
  return options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
}

async function pause(milliseconds: number): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, milliseconds));
}

function isTransientFrameReplacement(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return /Frame was detached|Execution context was destroyed|Cannot find context with specified id/i.test(message);
}

/**
 * Discovers the single body-owned internal webview through DOM ancestry.
 * A vscode-webview URL alone is insufficient because stock editor/panel
 * webviews use the same scheme.
 */
export async function discoverPrimaryWorkbenchFrame(
  page: Page,
  options: FrameDiscoveryOptions = {},
): Promise<Frame> {
  const deadline = Date.now() + timeout(options);
  let diagnostic = "primary root absent";
  do {
    try {
      const roots = page.locator(PRIMARY_ROOT_SELECTOR);
      const rootCount = await roots.count();
      if (rootCount > 1) throw new Error(`Expected one body-direct QDevBot primary root, found ${rootCount}`);
      if (rootCount === 1) {
        const root = roots.first();
        const slots = root.locator(PRIMARY_MOUNT_SELECTOR);
        const slotCount = await slots.count();
        if (slotCount > 1) throw new Error(`Expected one QDevBot internal-webview mount slot, found ${slotCount}`);
        if (slotCount === 1) {
          const frames = root.locator(PRIMARY_FRAME_SELECTOR);
          const frameCount = await frames.count();
          if (frameCount > 1) throw new Error(`Expected one QDevBot internal webview iframe, found ${frameCount}`);
          if (frameCount === 1) {
            const handle = await frames.elementHandle();
            const internalFrame = await handle?.contentFrame();
            diagnostic = internalFrame?.url() ?? "iframe is unattached";
            if (internalFrame && !internalFrame.isDetached() && internalFrame.parentFrame() === page.mainFrame() && isQdevbotInternalWebviewUrl(internalFrame.url())) {
              const editorOwned = await page.locator('.monaco-workbench [data-qdevbot-primary-workbench], .monaco-workbench [data-qdevbot-webview-mount]').count();
              if (editorOwned !== 0) throw new Error("QDevBot primary host is nested inside the Monaco Workbench");
              const contents = internalFrame.locator(WEBAPP_CONTENT_FRAME_SELECTOR);
              const contentCount = await contents.count();
              if (contentCount > 1) throw new Error(`Expected one QDevBot WebApp content frame, found ${contentCount}`);
              if (contentCount === 1) {
                const webApp = await (await contents.elementHandle())?.contentFrame();
                diagnostic = webApp?.url() ?? "WebApp content iframe is unattached";
                if (webApp && !webApp.isDetached() && webApp.parentFrame() === internalFrame && isQdevbotInternalWebviewUrl(webApp.url())) {
                  return webApp;
                }
              } else diagnostic = `internal webview contains ${contentCount} active WebApp frames`;
            }
          } else diagnostic = `mount slot contains ${frameCount} direct internal webview iframes`;
        } else diagnostic = `primary root contains ${slotCount} mount slots`;
      }
    } catch (error) {
      if (!isTransientFrameReplacement(error) || Date.now() >= deadline) throw error;
      diagnostic = `frame replaced during discovery: ${error instanceof Error ? error.message : String(error)}`;
    }
    if (Date.now() >= deadline) break;
    await pause(Math.min(pollInterval(options), Math.max(0, deadline - Date.now())));
  } while (Date.now() <= deadline);
  try {
    const host = page.locator(PRIMARY_ROOT_SELECTOR);
    if (await host.count() === 1) {
      const state = await host.getAttribute("data-qdevbot-state");
      const bridge = await host.getAttribute("data-qdevbot-bridge-state");
      const safetyChrome = await host.locator("[data-qdevbot-safety-chrome]").count();
      const stockWorkbench = page.locator(".monaco-workbench");
      const stockCount = await stockWorkbench.count();
      const stockDisplay = stockCount === 1 ? await stockWorkbench.getAttribute("style") : null;
      const fatal = (await host.locator("[data-qdevbot-fatal]").allTextContents()).join(" ").trim().slice(0, 500);
      diagnostic += `; host state=${state ?? "unset"}; bridge state=${bridge ?? "unset"}; safety chrome=${safetyChrome}; stock workbench=${stockCount}; stock style=${stockDisplay ?? "unset"}${fatal ? `; fatal=${fatal}` : ""}`;
    }
  } catch {
    // Preserve the last structural diagnostic if the page closed at timeout.
  }
  throw new Error(`QDevBot body-level primary Workbench frame not found: ${diagnostic}`);
}

export async function discoverNestedJupyterLabFrame(
  qdevbotWebviewFrame: Frame,
  options: FrameDiscoveryOptions = {},
): Promise<Frame> {
  if (!isQdevbotInternalWebviewUrl(qdevbotWebviewFrame.url())) {
    throw new Error(`Expected a QDevBot internal webview frame, received ${qdevbotWebviewFrame.url()}`);
  }
  const deadline = Date.now() + timeout(options);
  let observedUrl = "unavailable";
  do {
    const iframe = qdevbotWebviewFrame.locator('iframe[data-testid="jupyter-iframe"]');
    const count = await iframe.count();
    if (count > 1) throw new Error(`Expected one nested JupyterLab iframe, found ${count}`);
    if (count === 1) {
      const element = await iframe.elementHandle();
      const frame = await element?.contentFrame();
      observedUrl = frame?.url() ?? "unattached";
      if (frame
        && frame.parentFrame() === qdevbotWebviewFrame
        && !frame.isDetached()
        && isJupyterLabFrameUrl(frame.url())) return frame;
    }
    if (Date.now() >= deadline) break;
    await pause(Math.min(pollInterval(options), Math.max(0, deadline - Date.now())));
  } while (Date.now() <= deadline);
  throw new Error(`Nested JupyterLab frame not found; observed iframe URL: ${observedUrl}`);
}
