import type { Frame, Page } from "@playwright/test";

export type FrameDiscoveryOptions = {
  timeoutMs?: number;
  pollIntervalMs?: number;
};

const DEFAULT_TIMEOUT_MS = 15_000;
const DEFAULT_POLL_INTERVAL_MS = 100;

export function isCodeOssWebviewPanelUrl(value: string): boolean {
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
    return loopback
      && (url.protocol === "http:" || url.protocol === "https:")
      && url.pathname.split("/").includes("lab");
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

export async function discoverCodeOssWebviewPanelFrame(
  page: Page,
  options: FrameDiscoveryOptions = {},
): Promise<Frame> {
  const deadline = Date.now() + timeout(options);
  let observedUrls: string[] = [];
  do {
    const mainFrame = page.mainFrame();
    const candidates: Frame[] = [];
    observedUrls = page.frames().map((frame) => frame.url());
    for (const frame of page.frames()) {
      if (frame === mainFrame || frame.parentFrame() !== mainFrame || !isCodeOssWebviewPanelUrl(frame.url())) continue;
      try {
        if (!frame.isDetached() && await frame.title() === "QDevBot Desktop") {
          candidates.push(frame);
        }
      } catch {
        // Code OSS may replace a WebviewPanel frame while it is loading. Retry it.
      }
    }
    if (candidates.length === 1) return candidates[0];
    if (candidates.length > 1) throw new Error(`Expected one QDevBot WebviewPanel frame, found ${candidates.length}`);
    if (Date.now() >= deadline) break;
    await pause(Math.min(pollInterval(options), Math.max(0, deadline - Date.now())));
  } while (Date.now() <= deadline);
  throw new Error(`QDevBot WebviewPanel frame not found; observed frame URLs: ${observedUrls.join(", ")}`);
}

export async function discoverNestedJupyterLabFrame(
  qdevbotWebviewFrame: Frame,
  options: FrameDiscoveryOptions = {},
): Promise<Frame> {
  if (!isCodeOssWebviewPanelUrl(qdevbotWebviewFrame.url())) {
    throw new Error(`Expected a Code OSS WebviewPanel frame, received ${qdevbotWebviewFrame.url()}`);
  }
  const deadline = Date.now() + timeout(options);
  let observedUrl = "unavailable";
  do {
    const iframe = qdevbotWebviewFrame.locator('iframe[title="JupyterLab"]');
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
