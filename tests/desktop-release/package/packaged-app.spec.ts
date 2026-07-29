import { createHash } from "node:crypto";
import { createReadStream, readFileSync, readdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { test, expect } from "../support/native-app.js";

async function sha256File(path: string): Promise<string> {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest("hex");
}

function sha256Bytes(value: Buffer): string {
  return createHash("sha256").update(value).digest("hex");
}

test("launches the branded package and exposes the primary QDevBot WebviewPanel", async ({ appWindow, qdevbotWebview }) => {
  await expect(appWindow).toHaveTitle(/QDevBot Desktop/);
  expect(qdevbotWebview.url()).toMatch(/^vscode-webview:/);
  await expect(qdevbotWebview.getByRole("heading", { name: "QDevBot Desktop", exact: true })).toHaveCount(1);
  await expect(qdevbotWebview.getByRole("navigation", { name: "Get started" })).toBeVisible();
  await expect(qdevbotWebview.getByTestId("boot-fatal")).toHaveCount(0);
  await expect(qdevbotWebview.getByTestId("recents-empty")).toBeVisible();
});

test("the package contains the exact pinned product, allowlisted built-ins, and managed runtime", async () => {
  const appPath = resolve(process.env.QDEVBOT_DESKTOP_APP_PATH!);
  const appRoot = join(appPath, "Contents", "Resources", "app");
  const product = JSON.parse(readFileSync(join(appRoot, "product.json"), "utf8"));
  const upstream = JSON.parse(readFileSync(resolve("desktop/shell/UPSTREAM.json"), "utf8"));
  const lockBytes = readFileSync(resolve("desktop/runtime/managed-runtime.lock.json"));
  const constraintsBytes = readFileSync(resolve("desktop/runtime/managed-runtime.constraints.txt"));
  const lock = JSON.parse(lockBytes.toString("utf8"));
  expect(sha256Bytes(constraintsBytes)).toBe(lock.constraintsSha256);
  expect(product).toMatchObject({ applicationName: "qdevbot-desktop", nameLong: "QDevBot Desktop", extensionsGallery: null });
  expect(product.commit).toBe(upstream.commit);
  expect(readdirSync(join(appRoot, "extensions")).sort()).toEqual(["qdevbot-desktop", "theme-defaults", "theme-seti"]);
  const runtime = JSON.parse(readFileSync(join(appPath, "Contents", "Resources", "qdevbot-runtime", "manifest.json"), "utf8"));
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
  const archivePath = join(appPath, "Contents", "Resources", "qdevbot-runtime", runtime.archive);
  expect(await sha256File(archivePath)).toBe(runtime.archiveSha256);
});

test("Welcome, Stations, and all Settings sections are reachable without synthetic routes", async ({ qdevbotWebview }) => {
  await qdevbotWebview.getByTestId("action-stations").click();
  await expect(qdevbotWebview.getByTestId("welcome-stations")).toBeVisible();
  await expect(qdevbotWebview.getByRole("button", { name: /Create with Assistant/i })).toBeVisible();
  await expect(qdevbotWebview.getByRole("button", { name: /Import Station/i })).toBeVisible();
  await expect(qdevbotWebview.getByRole("button", { name: /Simulated Station/i })).toBeVisible();
  await qdevbotWebview.getByTestId("open-settings").click();
  for (const id of ["settings-providers", "settings-runtime-setup", "settings-instrmcp", "settings-diagnostics"]) {
    await expect(qdevbotWebview.getByTestId(id), `${id} must be a real reachable settings surface`).toHaveCount(1);
  }
  await qdevbotWebview.getByTestId("settings-back").click();
  await expect(qdevbotWebview.getByRole("navigation", { name: "Get started" })).toBeVisible();
});
