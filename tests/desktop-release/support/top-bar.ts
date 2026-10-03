import type { ElectronApplication, Page } from "@playwright/test";
import { expect } from "./native-app.js";

// Window widths in DIP and zoom factors the QDevBot top bar must hold at: the app's minimum width (windows.ts
// asks for 320; the workbench then enforces Code OSS's 400), a narrow and a default width, at 100/125/200%.
export const TOP_BAR_WIDTHS = [320, 480, 1024] as const;
export const TOP_BAR_ZOOMS = [1, 1.25, 2] as const;

export type TopBarProbe = {
  marked: string | null;
  barRegion: string;
  barPaddingLeft: number;
  viewport: { width: number; height: number };
  area: { x: number; y: number; width: number; height: number } | null;
  controls: Array<{
    name: string;
    left: number;
    top: number;
    right: number;
    bottom: number;
    region: string;
    hitsItself: boolean;
    flexShrink: string;
    labelClipped: boolean;
    disabled: boolean;
    cursor: string;
    background: string;
    labelColor: string;
  }>;
};

/** Geometry, app regions and hit testing of every control and status chip in the QDevBot top bar. */
export async function probeTopBar(page: Page): Promise<TopBarProbe> {
  return page.evaluate(() => {
    const bar = document.querySelector<HTMLElement>("[data-qdevbot-safety-chrome]");
    if (!bar) throw new Error("QDevBot top bar is missing");
    const overlay = (navigator as Navigator & { windowControlsOverlay?: { visible: boolean; getTitlebarAreaRect(): DOMRect } }).windowControlsOverlay;
    const area = overlay?.visible ? overlay.getTitlebarAreaRect() : null;
    const controls = [...bar.querySelectorAll<HTMLElement>("button, [role='status']")].filter((control) => control.getClientRects().length > 0);
    return {
      marked: bar.getAttribute("data-qdevbot-window-controls"),
      barRegion: getComputedStyle(bar).getPropertyValue("-webkit-app-region"),
      barPaddingLeft: parseFloat(getComputedStyle(bar).paddingLeft),
      viewport: { width: innerWidth, height: innerHeight },
      area: area ? { x: area.x, y: area.y, width: area.width, height: area.height } : null,
      controls: controls.map((control) => {
        const rect = control.getBoundingClientRect();
        const hit = document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2);
        const style = getComputedStyle(control);
        // scrollWidth and clientWidth are whole pixels, so a label ellipsized by a fraction of a pixel (which
        // already drops characters) passes their comparison; compare the text's own width with the content box.
        const range = document.createRange();
        range.selectNodeContents(control);
        const contentBoxWidth = rect.width - ["paddingLeft", "paddingRight", "borderLeftWidth", "borderRightWidth"]
          .reduce((sum, property) => sum + parseFloat(style[property as "paddingLeft"]), 0);
        const ellipsized = style.textOverflow === "ellipsis" && range.getBoundingClientRect().width > contentBoxWidth + 0.05;
        return {
          name: control.getAttribute("aria-label") ?? control.getAttribute("role") ?? control.tagName,
          left: rect.left,
          top: rect.top,
          right: rect.right,
          bottom: rect.bottom,
          region: style.getPropertyValue("-webkit-app-region"),
          hitsItself: hit !== null && (hit === control || control.contains(hit)),
          flexShrink: style.flexShrink,
          labelClipped: control.scrollWidth > control.clientWidth + 1 || ellipsized,
          disabled: (control as HTMLButtonElement).disabled === true,
          cursor: style.cursor,
          background: style.backgroundColor,
          // Compact tiers draw the label as ::after text; it inherits the button's colour unless it sets one.
          labelColor: getComputedStyle(control, "::after").content !== "none" ? getComputedStyle(control, "::after").color : style.color,
        };
      }),
    };
  });
}

/** The live colours of Stop and Emergency Stop (patch 0005); a disabled one must not show them. */
export const LIVE_SAFETY_BACKGROUNDS: Record<string, string> = {
  "Stop Experiment": "rgb(39, 52, 73)",
  "Emergency Stop": "rgb(180, 35, 24)",
};

/** WCAG contrast ratio of two computed `rgb(...)` colours (alpha ignored). */
export function contrastRatio(foreground: string, background: string): number {
  const luminance = (color: string): number => {
    const channels = /rgba?\(\s*([\d.]+)[,\s]+([\d.]+)[,\s]+([\d.]+)/.exec(color);
    if (!channels) throw new Error(`not an rgb() colour: ${color}`);
    const [r, g, b] = channels.slice(1, 4).map((part) => {
      const channel = Number(part) / 255;
      return channel <= 0.03928 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;
    });
    return 0.2126 * r + 0.7152 * g + 0.0722 * b;
  };
  const [light, dark] = [luminance(foreground), luminance(background)].sort((a, b) => b - a);
  return (light + 0.05) / (dark + 0.05);
}

/**
 * A disabled Stop or Emergency Stop must look inactive (not its live colour, not-allowed cursor) and stay
 * legible; an enabled one keeps its live colour.
 */
export function safetyActionStyleViolations(control: TopBarProbe["controls"][number]): string[] {
  const live = LIVE_SAFETY_BACKGROUNDS[control.name];
  if (!live) return [];
  const violations: string[] = [];
  if (control.disabled) {
    if (control.cursor !== "not-allowed") violations.push(`${control.name}: disabled but cursor ${control.cursor}`);
    if (control.background === live) violations.push(`${control.name}: disabled but shows its live colour ${live}`);
    const ratio = contrastRatio(control.labelColor, control.background);
    if (ratio < 4.5) violations.push(`${control.name}: disabled label contrast ${ratio.toFixed(2)} below 4.5`);
  } else {
    if (control.background !== live) violations.push(`${control.name}: enabled but background ${control.background}, not ${live}`);
    if (control.cursor === "not-allowed") violations.push(`${control.name}: enabled but cursor not-allowed`);
  }
  return violations;
}

/**
 * On Windows the native minimize/maximize/close buttons are drawn over the window's top right, outside the
 * area `getTitlebarAreaRect()` reports. Every control must sit beside them (inside that area's width) or
 * below them, stay inside the viewport, be a no-drag hole in the bar's drag region, and be the element hit
 * at its centre. Stop and Emergency Stop never shrink.
 */
export function topBarViolations(probe: TopBarProbe, options: { statusReadable?: boolean } = {}): string[] {
  const violations: string[] = [];
  if (probe.marked !== "overlay") violations.push(`the bar is not marked as hosting the window controls (${String(probe.marked)})`);
  if (probe.barRegion !== "drag") violations.push(`the bar's app region is ${probe.barRegion}, not drag`);
  const area = probe.area;
  if (!area || area.width <= 0) return [...violations, `no window controls overlay geometry (${JSON.stringify(area)})`];
  const names = probe.controls.map((control) => control.name);
  for (const required of ["status", "Stop Experiment", "Emergency Stop"]) if (!names.includes(required)) violations.push(`${required} is not shown`);
  for (const control of probe.controls) {
    const where = `${control.name} [${Math.round(control.left)},${Math.round(control.top)} - ${Math.round(control.right)},${Math.round(control.bottom)}]`;
    if (control.region !== "no-drag") violations.push(`${where}: app region ${control.region}, not no-drag`);
    if (!control.hitsItself) violations.push(`${where}: elementFromPoint at its centre is another element`);
    if (control.left < -0.5 || control.right > probe.viewport.width + 0.5 || control.bottom > probe.viewport.height + 0.5) {
      violations.push(`${where}: outside the ${probe.viewport.width}x${probe.viewport.height} viewport`);
    }
    const besideWindowControls = control.left >= area.x - 0.5 && control.right <= area.x + area.width + 0.5;
    const belowWindowControls = control.top >= area.y + area.height - 0.5;
    if (!besideWindowControls && !belowWindowControls) {
      violations.push(`${where}: under the native window controls (title bar area x ${Math.round(area.x)}-${Math.round(area.x + area.width)}, height ${Math.round(area.height)})`);
    }
  }
  for (const safety of probe.controls.filter((control) => control.name === "Stop Experiment" || control.name === "Emergency Stop")) {
    if (safety.flexShrink !== "0") violations.push(`${safety.name}: can shrink (flex-shrink ${safety.flexShrink})`);
    if (safety.labelClipped) violations.push(`${safety.name}: label clipped`);
    violations.push(...safetyActionStyleViolations(safety));
  }
  // With room to spare, the safety status is never the text that gives way.
  if (options.statusReadable && probe.controls.some((control) => control.name === "status" && control.labelClipped)) {
    violations.push("status: text clipped although the window has its default width");
  }
  return violations;
}

/** Resizes the content to `width` DIP (or the window's minimum, which Code OSS raises to 400) and returns the width it took. */
export async function setTopBarGeometry(nativeApp: ElectronApplication, page: Page, width: number, zoom: number): Promise<number> {
  const actual = await nativeApp.evaluate(({ BrowserWindow }, input) => {
    const window = BrowserWindow.getAllWindows().find((candidate) => !candidate.isDestroyed() && candidate.isVisible());
    if (!window) throw new Error("No visible QDevBot window to resize");
    window.webContents.setZoomFactor(input.zoom);
    window.setContentSize(input.width, 760);
    return window.getContentSize()[0];
  }, { width, zoom });
  expect(actual, `content width for a ${width} DIP request`).toBeGreaterThanOrEqual(width);
  expect(actual, `content width for a ${width} DIP request`).toBeLessThanOrEqual(Math.max(width, 400));
  await expect.poll(async () => Math.abs(await page.evaluate(() => innerWidth) - actual / zoom), {
    message: `viewport for ${actual} DIP at ${zoom * 100}%`,
  }).toBeLessThanOrEqual(1);
  await page.evaluate(() => new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
  return actual;
}

/** Windows: every width x zoom sample is checked (soft) so one run lists every sample that fails. */
export async function assertTopBarMatrix(nativeApp: ElectronApplication, page: Page, state: string): Promise<void> {
  for (const zoom of TOP_BAR_ZOOMS) {
    for (const width of TOP_BAR_WIDTHS) {
      const actual = await setTopBarGeometry(nativeApp, page, width, zoom);
      const statusReadable = width >= 1024 && zoom === 1;
      expect.soft(topBarViolations(await probeTopBar(page), { statusReadable }), `${state}, ${actual} DIP (requested ${width}) at ${zoom * 100}%`).toEqual([]);
    }
  }
  await setTopBarGeometry(nativeApp, page, 1024, 1);
}

/** macOS draws its traffic lights on the left, inside the bar's 84px inset, and the bar is no drag region. */
export async function assertMacTopBar(page: Page): Promise<void> {
  const probe = await probeTopBar(page);
  expect(probe.marked).toBeNull();
  expect(probe.barRegion).not.toBe("drag");
  expect(probe.barPaddingLeft).toBe(84);
  for (const control of probe.controls) {
    expect(control.hitsItself, `${control.name}: elementFromPoint at its centre`).toBe(true);
    expect(control.left, `${control.name}: right of the traffic lights`).toBeGreaterThanOrEqual(84 - 0.5);
    expect(control.right, `${control.name}: inside the viewport`).toBeLessThanOrEqual(probe.viewport.width + 0.5);
    expect(safetyActionStyleViolations(control), `${control.name}: inactive/live look`).toEqual([]);
  }
}
