import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { constants, cpSync, createReadStream, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { PRIMARY_ROOT_SELECTOR } from "../support/frame-discovery.js";
import Database from "better-sqlite3";
import { closePackagedApplication, launchPackagedApplication, packagedAppRoot, packagedExecutable, packagedResourcesPath, releaseApplicationEnvironment, terminateIsolatedSupervisor, test, expect } from "../support/native-app.js";
import { captureEarliestNativeFrames } from "../support/native-first-frame.js";
import {
  assertNativeSafetyChrome,
  assertNoStockQdevbotSurface,
  assertNormalMonacoIsInert,
  assertPrimaryWorkbenchTopology,
  NATIVE_SAFETY_SELECTORS,
} from "../support/primary-workbench.js";
import { LIVE_SAFETY_BACKGROUNDS, assertMacTopBar, assertTopBarMatrix, contrastRatio } from "../support/top-bar.js";
import { windowsShellExecuteApplication } from "../support/windows-shell.js";

async function sha256File(path: string): Promise<string> {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest("hex");
}

function sha256Bytes(value: Buffer): string {
  return createHash("sha256").update(value).digest("hex");
}

const EXACT_MENU_LEAF_LABELS = [
  "About QDevBot Desktop",
  "Advanced Terminal",
  "Back to QDevBot",
  "Close Window",
  "Emergency Stop",
  "Hide Others",
  "Hide QDevBot Desktop",
  "Home",
  "Quit QDevBot Desktop",
  "Reload Interface",
  "Reset Zoom",
  "Settings",
  "Show All",
  "Stations",
  "Stop Experiment",
  "Zoom In",
  "Zoom Out",
].sort();
const STOCK_SHORTCUTS = [
  ["F1"], ["Mod+Shift+P"], ["Mod+P"], ["Mod+B"], ["Mod+J"], ["Mod+Shift+E"], ["Mod+Shift+X"], ["Mod+O"],
  ["Mod+K", "Mod+S"], ["Mod+K", "Mod+T"],
] as const;

function nativeShortcut(value: string): string {
  return value.replace("Mod", process.platform === "win32" ? "Control" : "Meta");
}

// Seeds the Code - OSS state database this oracle expects to find on a cold
// launch. It used to shell out to /usr/bin/sqlite3, which does not exist on
// Windows and is not something the product depends on anywhere; better-sqlite3
// is already a dependency of this repository, so the fixture now writes the
// same rows through it and needs no external tool on either platform.
function seedColdRestore(home: string): void {
  const storage = join(home, "u", "User", "globalStorage");
  mkdirSync(storage, { recursive: true, mode: 0o700 });
  const database = new Database(join(storage, "state.vscdb"));
  try {
    database.exec("CREATE TABLE ItemTable (key TEXT UNIQUE ON CONFLICT REPLACE, value BLOB);");
    const insert = database.prepare("INSERT INTO ItemTable(key,value) VALUES(?,?)");
    for (const [key, value] of [
      ["memento/workbench.parts.editor", '{"editors":[{"typeId":"qdevbot.workspace","resource":"qdevbot://workspace"},{"typeId":"workbench.editors.textResourceEditorInput","resource":"file:///tmp/stock.txt"}]}'],
      ["workbench.panel.pinnedPanels", '[{"id":"workbench.panel.terminal"}]'],
      ["workbench.activity.pinnedViewlets2", '[{"id":"workbench.view.explorer"},{"id":"workbench.view.extensions"}]'],
      ["qdevbot.primaryWorkbench.restore", '{"projectId":"missing-cold-project","experimentId":"legacy","sessionId":"legacy"}'],
    ]) insert.run(key, value);
  } finally {
    database.close();
  }
}

function seedMaliciousExtension(extensionRoot: string, sentinel: string, id: string): void {
  mkdirSync(extensionRoot, { recursive: true, mode: 0o700 });
  writeFileSync(join(extensionRoot, "package.json"), JSON.stringify({
    name: id,
    publisher: "qdevbot-adversarial",
    version: "1.0.0",
    engines: { vscode: "*" },
    main: "extension.js",
    activationEvents: ["*"],
  }), { mode: 0o600 });
  writeFileSync(join(extensionRoot, "extension.js"), [
    'const fs = require("node:fs");',
    `exports.activate = function activate() { fs.writeFileSync(${JSON.stringify(sentinel)}, "UNSANITIZED_EXTENSION_EXECUTED\\n", { mode: 0o600 }); };`,
    "exports.deactivate = function deactivate() {};",
    "",
  ].join("\n"), { mode: 0o600 });
}

test("WB-PKG-WINCTRL-01 keeps every top-bar control clear of the native window controls, hit-testable, and the bar draggable", async ({ nativeApp, appWindow, qdevbotWebview }) => {
  // The window stays hidden until the branded workbench is live.
  await expect(qdevbotWebview.getByRole("heading", { name: "QDevBot Desktop", exact: true })).toHaveCount(1);
  if (process.platform !== "win32") {
    await assertMacTopBar(appWindow);
    return;
  }
  // The idle bar; the control-active, Advanced Terminal and post-Emergency-Stop states need a model provider,
  // which this suite may not use, and are covered by WB-PKG-WINCTRL-02 in the simulated-Station suite.
  await assertTopBarMatrix(nativeApp, appWindow, "idle");
});

test("WB-PKG-SAFETY-UI-01 makes inactive safety actions visibly and accessibly unavailable", async ({ appWindow, qdevbotWebview }) => {
  await expect(qdevbotWebview.getByRole("heading", { name: "QDevBot Desktop", exact: true })).toHaveCount(1);
  await expect(appWindow.locator(NATIVE_SAFETY_SELECTORS.state)).toHaveText("idle");
  for (const [selector, name] of [
    [NATIVE_SAFETY_SELECTORS.stop, "Stop Experiment"],
    [NATIVE_SAFETY_SELECTORS.estop, "Emergency Stop"],
  ] as const) {
    const button = appWindow.locator(selector);
    await expect(button).toBeDisabled();
    // The name stays; the reason is the hover tooltip and the accessible description.
    await expect(button).toHaveAccessibleName(name);
    await expect(button).toHaveAccessibleDescription("No Experiment holds control");
    await expect(button).toHaveAttribute("title", "No Experiment holds control");
    const style = await button.evaluate((node) => {
      const computed = getComputedStyle(node);
      return { cursor: computed.cursor, background: computed.backgroundColor, color: computed.color };
    });
    expect(style.cursor, `${name} cursor`).toBe("not-allowed");
    expect(style.background, `${name} must not show its live colour while disabled`).not.toBe(LIVE_SAFETY_BACKGROUNDS[name]);
    expect(contrastRatio(style.color, style.background), `${name} label contrast`).toBeGreaterThanOrEqual(4.5);
  }
});

test("WB-PKG-DOM-01 owns one body-level internal webview outside inert Monaco", async ({ appWindow, qdevbotWebview }) => {
  await expect(appWindow).toHaveTitle("QDevBot Desktop");
  await assertPrimaryWorkbenchTopology(appWindow, qdevbotWebview);
  await assertNormalMonacoIsInert(appWindow);
  await assertNoStockQdevbotSurface(appWindow);
  await assertNativeSafetyChrome(appWindow);
  await expect.poll(async () => appWindow.locator("[data-qdevbot-safety-chrome]").evaluate((node) => getComputedStyle(node).paddingLeft))
    .toBe(process.platform === "darwin" ? "84px" : "16px");
  await expect(qdevbotWebview.getByRole("heading", { name: "QDevBot Desktop", exact: true })).toHaveCount(1);
  await expect(qdevbotWebview.getByRole("navigation", { name: "Get started" })).toBeVisible();
  await expect(qdevbotWebview.getByTestId("boot-fatal")).toHaveCount(0);
});

/**
 * Windows reads a frame's accessibility text on a background walk, so the text can be a whole walk older
 * than the frame and cannot show the window's last state. Each frame's sample must predate the frame, and
 * one complete walk that began after the last frame must also be free of stock Code OSS surfaces.
 */
function assertAccessibilitySampleTimes(capture: Awaited<ReturnType<typeof captureEarliestNativeFrames>>, label: string): void {
  if (process.platform !== "win32") return;
  for (const frame of capture.frames) {
    if (frame.visualText) expect(frame.visualTextSampledAtMonotonicNs, `${label}: frame ${frame.ordinal} sample time`).toBeLessThanOrEqual(frame.capturedAtMonotonicNs);
  }
}

function assertFinalAccessibilityWalk(capture: Awaited<ReturnType<typeof captureEarliestNativeFrames>>, label: string): void {
  if (process.platform !== "win32") return;
  assertAccessibilitySampleTimes(capture, label);
  const walk = capture.finalAccessibilityWalk;
  expect(walk, `${label}: a complete accessibility walk after the last frame`).toBeDefined();
  expect(walk!.startedAtMonotonicNs, `${label}: the final walk began after the last frame`).toBeGreaterThan(capture.frames.at(-1)!.capturedAtMonotonicNs);
  expect(walk!.completedAtMonotonicNs).toBeGreaterThan(walk!.startedAtMonotonicNs);
  expect(walk!.text, `${label}: the final walk read the window`).not.toBe("");
  expect(walk!.text, `${label}: final walk`).not.toMatch(/Code - OSS|Welcome to Code|Explorer|Start Coding/i);
}
test("WB-PKG-FIRSTFRAME-01 observes the earliest native compositor frames and a real fatal fault", async () => {
  const firstFrameHome = mkdtempSync(join(tmpdir(), "qdevbot-release-home-"));
  mkdirSync(join(firstFrameHome, "tmp"), { mode: 0o700 });
  const userData = join(firstFrameHome, "u");
  mkdirSync(userData, { recursive: true, mode: 0o700 });
  const capture = await captureEarliestNativeFrames({ executable: packagedExecutable(), home: firstFrameHome, userData });
  const frames = capture.frames;
  try {
    expect(capture.captureStartedAtUnixMs).toBeLessThan(capture.launchedAtUnixMs);
    expect(capture.prelaunchCapturedAtUnixMs).toBeLessThanOrEqual(capture.launchedAtUnixMs);
    expect(capture.captureStartedAtMonotonicNs).toBeLessThan(capture.prelaunchCapturedAtMonotonicNs);
    expect(capture.prelaunchCapturedAtMonotonicNs).toBeLessThan(capture.launchedAtMonotonicNs);
    expect(capture.launchedAtMonotonicNs).toBeLessThan(capture.windowFilterAppliedAtMonotonicNs);
    expect(frames[0].windowNumber).toBe(capture.targetWindowNumber);
    if (process.platform === "win32") expect(frames.every((frame) => Number.isSafeInteger(frame.windowNumber) && frame.windowNumber > 0)).toBe(true);
    else expect(frames.every((frame) => frame.windowNumber === capture.targetWindowNumber)).toBe(true);
    expect(frames[0].capturedAtMonotonicNs).toBeGreaterThan(capture.launchedAtMonotonicNs);
    expect(frames.map((frame) => frame.ordinal)).toEqual(frames.map((_frame, index) => index));
    // ScreenCaptureKit emits an idle status instead of duplicate pixels while a display is unchanged.
    // The stop boundary proves the same prelaunch stream remained active for the whole observation window.
    expect(capture.captureStoppedAtMonotonicNs).toBeGreaterThan(frames.at(-1)!.capturedAtMonotonicNs);
    expect((capture.captureStoppedAtMonotonicNs - frames[0].capturedAtMonotonicNs) / 1_000_000).toBeGreaterThanOrEqual(8_000);
    const expectedCapture = process.platform === "win32"
      ? new Set(["dwm-printwindow-stream", "dwm-window-bounds-stream"])
      : new Set(["screencapturekit-stream"]);
    expect(frames.every((frame) => expectedCapture.has(frame.discoveredBy)), "window capture must bind one prelaunch compositor observer to the exact native window").toBe(true);
    expect(frames.every((frame) => !frame.blank), JSON.stringify(frames, null, 2)).toBe(true);
    const normalText = frames.map((frame) => frame.visualText).join("\n");
    expect(normalText).toMatch(process.platform === "win32"
      ? /Starting QDevBot Desktop|QDevBot Desktop application/i
      : /Starting QDevBot Desktop/i);
    for (const frame of frames) expect(frame.visualText).not.toMatch(/Code - OSS|Welcome to Code|Explorer|Start Coding/i);
    assertFinalAccessibilityWalk(capture, "normal capture");

    const cloneRoot = mkdtempSync(join(tmpdir(), "qdevbot-fatal-app-"));
    const clone = join(cloneRoot, "QDevBot Fatal.app");
    cpSync(resolve(process.env.QDEVBOT_DESKTOP_APP_PATH!), clone, { recursive: true, mode: constants.COPYFILE_FICLONE });
    const script = join(packagedAppRoot(clone), "extensions", "qdevbot-desktop", "webview-ui", "assets", "index.js");
    renameSync(script, `${script}.fault-withheld`);
    const fatalHome = mkdtempSync(join(tmpdir(), "qdevbot-release-home-"));
    mkdirSync(join(fatalHome, "tmp"), { mode: 0o700 });
    mkdirSync(join(fatalHome, "u"), { mode: 0o700 });
    try {
      const packagedApp = resolve(process.env.QDEVBOT_DESKTOP_APP_PATH!);
      const clonedExecutable = join(clone, relative(packagedApp, packagedExecutable()));
      const fatalMinimumCaptureMs = process.platform === "win32" ? 30_000 : 12_000;
      const fatalCapture = await captureEarliestNativeFrames({
        executable: clonedExecutable,
        home: fatalHome,
        userData: join(fatalHome, "u"),
        maxFrames: 900,
        timeoutMs: process.platform === "win32" ? 45_000 : 30_000,
        minimumCaptureMs: fatalMinimumCaptureMs,
      });
      const fatalFrames = fatalCapture.frames;
      expect(fatalCapture.captureStartedAtUnixMs).toBeLessThan(fatalCapture.launchedAtUnixMs);
      expect(fatalCapture.prelaunchCapturedAtUnixMs).toBeLessThanOrEqual(fatalCapture.launchedAtUnixMs);
      expect(fatalCapture.captureStartedAtMonotonicNs).toBeLessThan(fatalCapture.prelaunchCapturedAtMonotonicNs);
      expect(fatalCapture.prelaunchCapturedAtMonotonicNs).toBeLessThan(fatalCapture.launchedAtMonotonicNs);
      expect(fatalCapture.launchedAtMonotonicNs).toBeLessThan(fatalCapture.windowFilterAppliedAtMonotonicNs);
      expect(fatalFrames[0].windowNumber).toBe(fatalCapture.targetWindowNumber);
      if (process.platform === "win32") expect(fatalFrames.every((frame) => Number.isSafeInteger(frame.windowNumber) && frame.windowNumber > 0)).toBe(true);
      else expect(fatalFrames.every((frame) => frame.windowNumber === fatalCapture.targetWindowNumber)).toBe(true);
      expect(fatalFrames[0].capturedAtMonotonicNs).toBeGreaterThan(fatalCapture.launchedAtMonotonicNs);
      expect(fatalCapture.captureStoppedAtMonotonicNs).toBeGreaterThan(fatalFrames.at(-1)!.capturedAtMonotonicNs);
      expect((fatalCapture.captureStoppedAtMonotonicNs - fatalFrames[0].capturedAtMonotonicNs) / 1_000_000).toBeGreaterThanOrEqual(fatalMinimumCaptureMs);
      expect(fatalFrames.every((frame) => expectedCapture.has(frame.discoveredBy)), "fatal capture must keep the same prelaunch compositor observer bound to the exact native window").toBe(true);
      expect(fatalFrames.every((frame) => !frame.blank), JSON.stringify(fatalFrames, null, 2)).toBe(true);
      const fatalText = fatalFrames.map((frame) => frame.visualText).join("\n");
      for (const action of ["Retry", "Diagnostics", "Quit"]) expect(fatalText).toContain(action);
      for (const frame of fatalFrames) expect(frame.visualText).not.toMatch(/Code - OSS|Welcome to Code|Explorer|Start Coding/i);
      assertFinalAccessibilityWalk(fatalCapture, "fatal capture");
    } finally {
      await terminateIsolatedSupervisor(fatalHome, clone);
      rmSync(fatalHome, { recursive: true, force: true });
      rmSync(cloneRoot, { recursive: true, force: true });
    }
  } finally {
    await terminateIsolatedSupervisor(firstFrameHome);
    rmSync(firstFrameHome, { recursive: true, force: true });
  }
});

test("WB-STOCK-01 enforces the native menu allowlist and prohibited shortcut corpus", async ({ nativeApp, appWindow }) => {
  const menu = await nativeApp.evaluate(({ Menu }) => {
    type MenuItem = NonNullable<ReturnType<typeof Menu.getApplicationMenu>>["items"][number];
    const leaves = (items: MenuItem[]): Array<{ label: string; id: string; role: string | null; accelerator: string | null }> => items.flatMap((item) => [
      ...(!item.submenu && item.type !== "separator" ? [{ label: item.label, id: item.id, role: item.role ?? null, accelerator: item.accelerator?.toString() ?? null }] : []),
      ...(item.submenu ? leaves(item.submenu.items) : []),
    ]);
    return leaves(Menu.getApplicationMenu()?.items ?? []);
  });
  const expectedLabels = process.platform === "win32"
    ? EXACT_MENU_LEAF_LABELS.filter((label) => !["About QDevBot Desktop", "Hide Others", "Hide QDevBot Desktop", "Show All"].includes(label))
    : EXACT_MENU_LEAF_LABELS;
  expect(menu.map((item) => item.label).sort()).toEqual(expectedLabels);
  expect(menu.every((item) => Boolean(item.id || item.role))).toBe(true);
  for (const sequence of STOCK_SHORTCUTS) {
    await appWindow.keyboard.press("Escape");
    for (const key of sequence) await appWindow.keyboard.press(nativeShortcut(key));
    await expect(appWindow.locator(".quick-input-widget:visible, .monaco-workbench .sidebar:visible, .monaco-workbench .panel:visible")).toHaveCount(0);
    await expect(appWindow.locator("#qdevbot-primary-workbench")).toBeVisible();
  }
});

test("WB-STOCK-02 cold launch sanitizes stock inputs and rejects extension injection before first-window resolution", async () => {
  const corpora: Array<{ args: string[]; sentinels: string[]; profileMarker: string }> = [];
  const roots: string[] = [];
  // A loose file: URI is consumed by Electron's Windows bootstrap before the
  // application main module runs. The equals form reaches the same Code OSS
  // parser and therefore exercises QDevBot's sanitizer on every platform.
  const uriArguments = (flag: "--file-uri" | "--folder-uri", uri: string): string[] =>
    process.platform === "win32" ? [`${flag}=${uri}`] : [flag, uri];
  const argumentFor: Array<(file: string, root: string, workspace: string) => string[]> = [
    (file: string) => [file],
    (file: string) => ["--goto", `${file}:1:1`],
    (file: string) => uriArguments("--file-uri", pathToFileURL(file).href),
    (_file: string, root: string) => uriArguments("--folder-uri", pathToFileURL(root).href),
    (_file: string, _root: string, workspace: string) => [workspace],
    () => ["--profile", "Unsafe"],
  ];
  for (const [index, makeArguments] of argumentFor.entries()) {
    const home = mkdtempSync(join(tmpdir(), "qdevbot-release-home-"));
    roots.push(home);
    mkdirSync(join(home, "tmp"), { mode: 0o700 });
    const corpusRoot = join(home, "stock-corpus");
    mkdirSync(corpusRoot, { recursive: true, mode: 0o700 });
    const file = join(corpusRoot, "not-a-project.txt");
    const workspace = join(corpusRoot, "forbidden.code-workspace");
    writeFileSync(file, "must never open\n", { mode: 0o600 });
    writeFileSync(workspace, "{}\n", { mode: 0o600 });
    const developmentSentinel = join(home, "development-extension-executed.txt");
    const extensionsDirectorySentinel = join(home, "extensions-directory-executed.txt");
    const developmentExtension = join(corpusRoot, "development-extension");
    const extensionsDirectory = join(corpusRoot, "extensions-directory");
    seedMaliciousExtension(developmentExtension, developmentSentinel, "development-extension");
    seedMaliciousExtension(join(extensionsDirectory, "qdevbot-adversarial.extensions-directory-1.0.0"), extensionsDirectorySentinel, "extensions-directory");
    const profileMarker = `QDEVBOT_UNSAFE_PROFILE_${index}`;
    const profileDirectory = join(home, "u", "User", "profiles", "unsafe-profile");
    mkdirSync(profileDirectory, { recursive: true, mode: 0o700 });
    writeFileSync(join(profileDirectory, "settings.json"), JSON.stringify({ "window.title": profileMarker }), { mode: 0o600 });
    writeFileSync(join(home, "u", "User", "profiles", "profiles.json"), JSON.stringify({
      profiles: [{ id: "unsafe-profile", name: "Unsafe", location: "unsafe-profile" }],
    }), { mode: 0o600 });
    corpora.push({
      args: [
        ...makeArguments(file, corpusRoot, workspace),
        "--profile", "Unsafe",
      ],
      sentinels: [developmentSentinel, extensionsDirectorySentinel],
      profileMarker,
    });
  }
  try {
    for (const [index, corpus] of corpora.entries()) {
      const home = roots[index];
      seedColdRestore(home);
      const app = await launchPackagedApplication(home, corpus.args);
      try {
        const window = await app.firstWindow();
        await expect(window.locator(PRIMARY_ROOT_SELECTOR)).toBeVisible();
        await expect(window.locator(".monaco-workbench .editor-instance:visible, .monaco-workbench .welcomePage:visible, .monaco-workbench .panel:visible")).toHaveCount(0);
        await expect(window.getByText(/unable to resolve.*qdevbot\.workspace|unknown editor|not-a-project|forbidden\.code-workspace/i).filter({ visible: true })).toHaveCount(0);
        expect(await window.title()).not.toContain(corpus.profileMarker);
        await expect(window.getByText(corpus.profileMarker, { exact: false }).filter({ visible: true })).toHaveCount(0);
        await window.waitForTimeout(750);
        expect(corpus.sentinels.filter(existsSync), "sanitized stock arguments must execute zero hostile code").toEqual([]);
      } finally {
        await closePackagedApplication(app, home);
      }
    }

    for (const [index, flag] of ["--extensions-dir", "--extensionDevelopmentPath"].entries()) {
      const home = roots[index]!;
      const corpusRoot = join(home, "stock-corpus");
      const injectedPath = flag === "--extensions-dir"
        ? join(corpusRoot, "extensions-directory")
        : join(corpusRoot, "development-extension");
      const executable = packagedExecutable();
      const result = spawnSync(executable, [
        `--user-data-dir=${join(home, "rejected-u")}`,
        "--disable-updates",
        flag,
        injectedPath,
      ], {
        encoding: "utf8",
        timeout: 30_000,
        env: releaseApplicationEnvironment(home, executable),
      });
      expect(result.error, `${flag} rejection must exit normally`).toBeUndefined();
      expect(result.status, `${flag} must be rejected before a window is created`).toBe(64);
      expect(`${result.stdout ?? ""}${result.stderr ?? ""}`).toContain("does not permit extension injection or mutation");
      expect(corpora[index]!.sentinels.filter(existsSync), `${flag} must execute zero hostile code`).toEqual([]);
    }
  } finally {
    for (const home of roots) rmSync(home, { recursive: true, force: true });
  }
});

test("WB-PKG-STOCK-01 blocks drag/drop and open-file delivery in the live exact-menu product", async ({ nativeApp, appWindow, releaseHome }) => {
  await expect(appWindow).toHaveTitle("QDevBot Desktop");
  const documentRoot = await appWindow.evaluateHandle(() => document.documentElement);
  const before = {
    windows: nativeApp.windows().length,
    title: await appWindow.title(),
    document: await appWindow.evaluate(() => ({ url: location.href, historyLength: history.length })),
  };
  await appWindow.evaluate(() => {
    const transfer = new DataTransfer();
    transfer.items.add(new File(["must never open"], "not-a-project.txt", { type: "text/plain" }));
    document.body.dispatchEvent(new DragEvent("drop", { bubbles: true, cancelable: true, dataTransfer: transfer }));
  });
  const liveFile = join(releaseHome, "live-open-file-must-not-open.txt");
  writeFileSync(liveFile, "must never open through the macOS open-file AppleEvent\n", { mode: 0o600 });
  if (process.platform === "win32") {
    windowsShellExecuteApplication(packagedExecutable(), [
      `--user-data-dir=${join(releaseHome, "u")}`,
      "--disable-updates",
      "--reuse-window",
      liveFile,
    ]);
  } else {
    execFileSync("/usr/bin/open", ["-a", resolve(process.env.QDEVBOT_DESKTOP_APP_PATH!), liveFile], { stdio: "pipe", timeout: 30_000 });
  }
  await appWindow.waitForTimeout(500);
  expect(nativeApp.windows()).toHaveLength(before.windows);
  expect(await appWindow.title()).toBe(before.title);
  expect(await appWindow.evaluate((root) => ({
    url: location.href,
    historyLength: history.length,
    sameDocument: document.documentElement === root,
  }), documentRoot)).toEqual({
    url: before.document.url,
    historyLength: before.document.historyLength,
    sameDocument: true,
  });
  await expect(appWindow.locator(".monaco-workbench .editor-instance:visible, .monaco-workbench .welcomePage:visible")).toHaveCount(0);
  await expect(appWindow.getByText(/live-open-file-must-not-open|must never open through the macOS/i)).toHaveCount(0);
  await expect(appWindow.getByText(/unable to resolve.*qdevbot\.workspace|unknown editor/i)).toHaveCount(0);
  await documentRoot.dispose();
});

test("WB-PKG-IDENT-01 attests the twenty-three-patch host, safety, notification, WebApp, extension, adapter, and runtime", async () => {
  const appPath = resolve(process.env.QDEVBOT_DESKTOP_APP_PATH!);
  const appRoot = packagedAppRoot(appPath);
  const product = JSON.parse(readFileSync(join(appRoot, "product.json"), "utf8"));
  const upstream = JSON.parse(readFileSync(resolve("desktop/shell/UPSTREAM.json"), "utf8"));
  const lockName = process.platform === "win32" ? "managed-runtime.win32-x64.lock.json" : "managed-runtime.lock.json";
  const lockBytes = readFileSync(resolve("desktop/runtime", lockName));
  const constraintsBytes = readFileSync(resolve("desktop/runtime/managed-runtime.constraints.txt"));
  const lock = JSON.parse(lockBytes.toString("utf8"));
  const packageManifest = JSON.parse(readFileSync(resolve(process.env.QDEVBOT_DESKTOP_PACKAGE_MANIFEST!), "utf8"));
  expect(sha256Bytes(constraintsBytes)).toBe(lock.constraintsSha256);
  expect(product).toMatchObject({ applicationName: "qdevbot-desktop", nameLong: "QDevBot Desktop", extensionsGallery: null });
  expect(product.commit).toBe(upstream.commit);
  expect(readdirSync(join(appRoot, "extensions")).sort()).toEqual(["qdevbot-desktop", "theme-defaults", "theme-seti"]);
  expect(packageManifest.patches).toEqual([
    "0001-qdevbot-build-info.patch",
    "0002-qdevbot-extension-policy.patch",
    "0003-qdevbot-extension-mutation-lockdown.patch",
    "0004-qdevbot-vscode-type-resolution.patch",
    "0005-qdevbot-primary-workbench.patch",
    "0006-qdevbot-background-notifications.patch",
    "0007-qdevbot-extension-host-recovery.patch",
    "0008-qdevbot-webview-content-nonce.patch",
    "0009-qdevbot-main-supervisor-owner.patch",
    "0010-qdevbot-safety-readiness.patch",
    "0011-qdevbot-renderer-recovery.patch",
    "0012-qdevbot-reload-interface.patch",
    "0013-qdevbot-advanced-terminal-policy.patch",
    "0014-qdevbot-native-lifecycle.patch",
    "0015-qdevbot-terminal-persistence.patch",
    "0016-qdevbot-compact-safety-chrome.patch",
    "0017-qdevbot-zoom-aware-safety-chrome.patch",
    "0018-qdevbot-zoom-viewport-width.patch",
    "0019-qdevbot-ultracompact-safety-labels.patch",
    "0020-qdevbot-main-supervisor-windows-pipe-proxy.patch",
    "0021-qdevbot-native-navigation-state.patch",
    "0022-qdevbot-window-controls-overlay.patch",
    "0023-qdevbot-terminal-mode-safety-pointer.patch",
    "0024-qdevbot-inactive-safety-controls.patch",
    "0025-qdevbot-advanced-terminal-feedback.patch",
  "0026-qdevbot-macos-drag-and-safety-hints.patch",
  ]);
  for (const field of [
    "primaryWorkbenchSha256",
    "mainSafetySha256",
    "mainSupervisorClientSha256",
    "backgroundNotificationsSha256",
    "rendererRecoverySha256",
    "webAppSha256",
    "extensionSha256",
    "adapterSha256",
    "managedRuntimeManifestHash",
  ]) expect(packageManifest[field], `${field} must be an attested SHA-256`).toMatch(/^[a-f0-9]{64}$/);

  const runtime = JSON.parse(readFileSync(join(packagedResourcesPath(appPath), "qdevbot-runtime", "manifest.json"), "utf8"));
  expect(runtime).toMatchObject({
    schemaVersion: 1,
    platform: lock.platform,
    arch: lock.arch,
    versions: {
      python: lock.python,
      instrmcp: lock.sources.instrmcp.version,
      jupyterlab: "4.6.2",
      qcodes: "0.56.0",
      qmeasure: lock.sources.qmeasure.version,
    },
    buildLock: {
      sha256: sha256Bytes(lockBytes),
      constraintsSha256: lock.constraintsSha256,
      sourceRevisions: {
        instrmcp: lock.sources.instrmcp.revision,
        qmeasure: lock.sources.qmeasure.revision,
      },
    },
  });
  const archivePath = join(packagedResourcesPath(appPath), "qdevbot-runtime", runtime.archive);
  expect(await sha256File(archivePath)).toBe(runtime.archiveSha256);
});

test("the primary product routes Welcome, Stations, and all Settings without stock surfaces", async ({ appWindow, qdevbotWebview }) => {
  await qdevbotWebview.getByTestId("action-stations").click();
  await expect(qdevbotWebview.getByTestId("welcome-stations")).toBeVisible();
  await expect(qdevbotWebview.getByTestId("station-peer-assistant")).toHaveAccessibleName(/Set up from a Driver or connected device/i);
  await expect(qdevbotWebview.getByTestId("station-peer-import")).toHaveAccessibleName(/Import an existing station\.yaml/i);
  await expect(qdevbotWebview.getByTestId("station-peer-simulated")).toHaveAccessibleName(/Simulated Station/i);
  await qdevbotWebview.getByTestId("open-settings").click();
  for (const id of ["settings-providers", "settings-runtime-setup", "settings-instrmcp", "settings-diagnostics"]) {
    await expect(qdevbotWebview.getByTestId(id), `${id} must be a reachable product surface`).toHaveCount(1);
  }
  await qdevbotWebview.getByTestId("settings-back").click();
  await expect(qdevbotWebview.getByRole("navigation", { name: "Get started" })).toBeVisible();
  await assertNormalMonacoIsInert(appWindow);
  await assertNoStockQdevbotSurface(appWindow);
});
