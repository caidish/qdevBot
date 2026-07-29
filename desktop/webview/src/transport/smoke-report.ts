/**
 * Dev-smoke report collection. The host asks the webview for its REAL
 * viewport, document overflow, and Emergency Stop visibility — the answers
 * decide host-smoke pass/fail, so they are collected from the live DOM,
 * never assumed.
 */

export interface SmokeReport {
  nonce: string | null;
  innerWidth: number;
  innerHeight: number;
  document: { scrollWidth: number; clientWidth: number };
  landmarks: Record<string, { found: boolean; inViewport: boolean }>;
}

const LANDMARKS: Record<string, string> = {
  home: '[data-testid="nav-home"]',
  pmToggle: '[data-testid="pm-toggle"]',
  stopExperiment: '[data-testid="exp-stop"]',
  emergencyStop: '[data-testid="exp-estop"]',
  agentPane: '[data-testid="agent-pane"]',
  notebookEntry: '[data-testid="notebook-pane"]',
  narrowSwitcher: '[data-testid="narrow-switcher"]',
  projectManager: '[data-testid="project-manager"]',
};

function rectInViewport(rect: DOMRect, win: Window): boolean {
  return (
    rect.width > 0 &&
    rect.height > 0 &&
    rect.left >= 0 &&
    rect.right <= win.innerWidth &&
    rect.top >= 0 &&
    rect.bottom <= win.innerHeight
  );
}

export function collectSmokeReport(doc: Document, win: Window, nonce: string | null): SmokeReport {
  const landmarks: SmokeReport["landmarks"] = {};
  for (const [name, selector] of Object.entries(LANDMARKS)) {
    const element = doc.querySelector(selector);
    if (!element) {
      landmarks[name] = { found: false, inViewport: false };
      continue;
    }
    landmarks[name] = { found: true, inViewport: rectInViewport(element.getBoundingClientRect(), win) };
  }
  return {
    nonce,
    innerWidth: win.innerWidth,
    innerHeight: win.innerHeight,
    document: {
      scrollWidth: doc.documentElement.scrollWidth,
      clientWidth: doc.documentElement.clientWidth,
    },
    landmarks,
  };
}
