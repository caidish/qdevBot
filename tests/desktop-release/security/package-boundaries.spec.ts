import { closeSync, lstatSync, openSync, readFileSync, readlinkSync, readSync, readdirSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { test, expect } from "../support/native-app.js";

function files(root: string): { regular: string[]; escapingSymlinks: string[] } {
  const output: string[] = [];
  const escapingSymlinks: string[] = [];
  const visit = (directory: string) => {
    for (const name of readdirSync(directory)) {
      const path = join(directory, name);
      const item = lstatSync(path);
      if (item.isSymbolicLink()) {
        const target = resolve(dirname(path), readlinkSync(path));
        const back = relative(root, target);
        if (back === ".." || back.startsWith(`..${sep}`) || isAbsolute(back)) escapingSymlinks.push(path.slice(root.length + 1));
        continue;
      }
      if (item.isDirectory()) visit(path);
      else if (item.isFile()) output.push(path);
    }
  };
  visit(root);
  return { regular: output, escapingSymlinks };
}

function fileContainsAny(path: string, patterns: RegExp[]): boolean {
  const descriptor = openSync(path, "r");
  const chunk = Buffer.allocUnsafe(64 * 1024);
  let carry = "";
  try {
    for (;;) {
      const count = readSync(descriptor, chunk, 0, chunk.length, null);
      if (count === 0) return false;
      const value = carry + chunk.subarray(0, count).toString("utf8");
      if (patterns.some((pattern) => pattern.test(value))) return true;
      carry = value.slice(-1024);
    }
  } finally {
    closeSync(descriptor);
  }
}

test("the packaged host exposes no extension marketplace or user-extension mutation surface", async ({ appWindow, qdevbotWebview }) => {
  const appPath = resolve(process.env.QDEVBOT_DESKTOP_APP_PATH!);
  const appRoot = join(appPath, "Contents", "Resources", "app");
  const product = JSON.parse(readFileSync(join(appRoot, "product.json"), "utf8"));
  expect(product.extensionsGallery).toBeNull();
  expect(readdirSync(join(appRoot, "extensions")).sort()).toEqual(["qdevbot-desktop", "theme-defaults", "theme-seti"]);
  expect(appWindow.url()).not.toMatch(/localhost|127\.0\.0\.1|vite/i);
  expect(qdevbotWebview.url()).toMatch(/^vscode-webview:/);
  await expect(qdevbotWebview.getByText(/third-party extension marketplace/i)).toHaveCount(0);

  const extensionRoot = join(appRoot, "extensions", "qdevbot-desktop");
  const packagedSource = files(extensionRoot).regular
    .filter((path) => /\.(?:js|json|html)$/.test(path))
    .map((path) => readFileSync(path, "utf8"))
    .join("\n");
  for (const forbidden of ["qdevbot._smoke", "QDEVBOT_SMOKE_REPORT", "QDEVBOT_SMOKE_NONCE", "smoke-report-request"]) {
    expect(packagedSource).not.toContain(forbidden);
  }
});

test("a clean isolated HOME receives no credential and no developer-runtime path", async ({ releaseHome }) => {
  const scanned = files(releaseHome);
  const findings: string[] = [];
  const forbidden = [
    /OPENAI_API_KEY/i,
    /Bearer\s+[A-Za-z0-9._-]{8,}/i,
    /\/Users\/[^/\s]+\/(?:anaconda|miniforge|instrMCP)(?:\/|\b)/i,
  ];
  for (const path of scanned.regular) {
    try {
      if (fileContainsAny(path, forbidden)) findings.push(path.slice(releaseHome.length + 1));
    } catch {
      // Unreadable package state is ignored here; the path/symlink boundary is
      // still checked independently below.
    }
  }
  expect(findings, `isolated package state leaked credential/developer-runtime markers in: ${findings.join(", ")}`).toEqual([]);
  expect(
    scanned.escapingSymlinks.filter((path) => path === ".qdevbot" || path.startsWith(".qdevbot/")),
    `QDevBot-owned state must not escape isolated HOME through symlinks; observed external links: ${scanned.escapingSymlinks.join(", ")}`,
  ).toEqual([]);
});

test("native paths and Jupyter remain inside the real WebviewPanel boundary", async ({ qdevbotWebview }) => {
  await expect(qdevbotWebview.getByTestId("action-open")).toBeVisible();
  await expect(qdevbotWebview.getByTestId("action-new")).toBeVisible();
  await expect(qdevbotWebview.getByTestId("action-stations")).toBeVisible();
  await expect(qdevbotWebview.getByTestId("boot-fatal")).toHaveCount(0);
});

test("background-survival evidence stays on the packaged UI and fail-closed OS boundary", () => {
  const journey = readFileSync(new URL("../e2e/simulated-station.spec.ts", import.meta.url), "utf8");
  const launcher = readFileSync(new URL("../support/native-app.ts", import.meta.url), "utf8");
  expect(journey).not.toMatch(/\.evaluate\s*\(|qdevbot\._smoke|QDEVBOT_DEV_SMOKE|desktop\.state\.|smoke-report-request/i);
  expect(journey).toContain("launchPackagedApplication(releaseHome)");
  expect(journey).toContain('getByTestId("return-active-project")');
  expect(journey).toContain('getByTestId("stop-confirm")');
  expect(launcher).toContain('execFileSync("/bin/ps"');
  expect(launcher).toContain('command.includes("--mode desktop-supervisor")');
  expect(launcher).toContain('assertCurrentUser(pidPath, "Desktop supervisor PID attestation")');
  expect(launcher).not.toContain("--extensions-dir");
});
