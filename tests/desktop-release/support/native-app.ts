import { existsSync, mkdirSync, readdirSync, statSync } from "node:fs";
import { basename, resolve } from "node:path";
import { _electron as electron, test as base, type ElectronApplication, type Frame, type Page } from "@playwright/test";
import { discoverCodeOssWebviewPanelFrame, discoverNestedJupyterLabFrame } from "./frame-discovery.js";
import { recordReleaseEvidence, type EvidenceObservation, type SurfaceObservation } from "./release-evidence.js";

type NativeFixtures = {
  appWindow: Page;
  qdevbotWebview: Frame;
  jupyterLabFrame: Frame;
  captureSurface: (surface: { requirementId: string; route: string; landmark: string }) => Promise<SurfaceObservation>;
  writeReleaseEvidence: (observation: EvidenceObservation) => Promise<void>;
};

type NativeWorkerFixtures = {
  nativeApp: ElectronApplication;
};

const RUNTIME_INJECTION_ENVIRONMENT = /^(?:NODE_OPTIONS|NODE_PATH|PYTHONPATH|PYTHONHOME|LD_PRELOAD|LD_LIBRARY_PATH|DYLD_INSERT_LIBRARIES|DYLD_LIBRARY_PATH|RUBYOPT|ELECTRON_RUN_AS_NODE)$/;

function requireEnv(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is required by the native release harness`);
  return value;
}

function packagedExecutable(): string {
  const explicit = process.env.QDEVBOT_DESKTOP_APP_EXECUTABLE;
  if (explicit) return resolve(explicit);
  const appPath = resolve(requireEnv("QDEVBOT_DESKTOP_APP_PATH"));
  if (!appPath.endsWith(".app")) return appPath;
  const macOSDirectory = resolve(appPath, "Contents/MacOS");
  const candidates = readdirSync(macOSDirectory)
    .map((name) => resolve(macOSDirectory, name))
    .filter((path) => statSync(path).isFile() && !/helper/i.test(basename(path)));
  if (candidates.length !== 1) throw new Error(`Expected one packaged app executable, found ${candidates.length}`);
  return candidates[0];
}

function rejectDevelopmentWindow(page: Page) {
  const url = page.url();
  if (/localhost|127\.0\.0\.1|vite|\/desktop\/webview\/(?:src|dist)/i.test(url)) {
    throw new Error(`Release test attached to a development/demo window: ${url}`);
  }
}

export const test = base.extend<NativeFixtures, NativeWorkerFixtures>({
  nativeApp: [async ({}, use) => {
    if (process.env.QDEVBOT_RELEASE_ISOLATED_MACHINE !== "1") {
      throw new Error("Native release tests require a disposable release account/VM (QDEVBOT_RELEASE_ISOLATED_MACHINE=1)");
    }
    const executablePath = packagedExecutable();
    if (!existsSync(executablePath)) throw new Error(`Packaged executable does not exist: ${executablePath}`);
    const gateDirectory = resolve(requireEnv("QDEVBOT_RELEASE_GATE_DIRECTORY"));
    const userDataDirectory = resolve(gateDirectory, "isolated-user-data");
    mkdirSync(userDataDirectory, { recursive: true });
    const appEnvironment = Object.fromEntries(
      Object.entries(process.env).filter(([name, value]) => value !== undefined
        && !/(?:API[_-]?KEY|TOKEN|SECRET|AUTHORIZATION|CREDENTIAL)/i.test(name)
        && !RUNTIME_INJECTION_ENVIRONMENT.test(name)),
    ) as Record<string, string>;
    const app = await electron.launch({
      executablePath,
      env: appEnvironment,
      args: [
        `--user-data-dir=${userDataDirectory}`,
        "--disable-updates",
      ],
    });
    await use(app);
    await app.close();
  }, { scope: "worker" }],
  appWindow: async ({ nativeApp }, use) => {
    const page = await nativeApp.firstWindow();
    rejectDevelopmentWindow(page);
    page.on("domcontentloaded", () => rejectDevelopmentWindow(page));
    await use(page);
  },
  qdevbotWebview: async ({ appWindow }, use) => {
    rejectDevelopmentWindow(appWindow);
    await use(await discoverCodeOssWebviewPanelFrame(appWindow));
  },
  jupyterLabFrame: async ({ qdevbotWebview }, use) => {
    await use(await discoverNestedJupyterLabFrame(qdevbotWebview));
  },
  captureSurface: async ({ nativeApp, appWindow, qdevbotWebview }, use, testInfo) => {
    await use(async (surface) => {
      rejectDevelopmentWindow(appWindow);
      const locator = qdevbotWebview.locator(surface.landmark);
      const locatorCount = await locator.count();
      const visible = locatorCount === 1 && await locator.isVisible();
      const appProcessId = nativeApp.process().pid;
      if (!appProcessId) throw new Error("Electron root process has no PID");
      return {
        ...surface,
        observedWindowUrl: qdevbotWebview.url(),
        locatorCount,
        visible,
        appProcessId,
        playwrightTestId: testInfo.testId,
        recordedAt: new Date().toISOString(),
      };
    });
  },
  writeReleaseEvidence: async ({ qdevbotWebview }, use) => {
    await use(async (observation) => {
      await qdevbotWebview.locator(observation.landmark).waitFor({ state: "visible" });
      recordReleaseEvidence(observation);
    });
  },
});

export { expect } from "@playwright/test";
