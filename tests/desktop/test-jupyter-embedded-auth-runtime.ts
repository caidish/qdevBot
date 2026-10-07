import { createServer, type Server } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { chromium, type Browser } from "playwright";
import { DesktopProjectStore } from "../../src/desktop/project-store.js";
import { LocalDesktopRuntimeDriver } from "../../src/desktop/local-runtime-driver.js";

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

async function listenParent(): Promise<{ server: Server; origin: string }> {
  const server = createServer((_request, response) => {
    response.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    response.end("<!doctype html><html><body><iframe id='lab'></iframe></body></html>");
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "localhost", resolve);
  });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Test parent server did not bind a TCP port.");
  return { server, origin: `http://localhost:${address.port}` };
}

describe.skipIf(process.env.QDEVBOT_REAL_RUNTIME_TEST !== "1")("embedded Jupyter authentication", () => {
  it("authenticates a real kernel WebSocket from a cross-site iframe", async () => {
    const root = mkdtempSync(join(tmpdir(), "qdevbot-embedded-auth-"));
    roots.push(root);
    const projectPath = join(root, "project");
    const store = DesktopProjectStore.create(projectPath, "Embedded auth");
    const experiment = store.createExperiment({ name: "Analysis" });
    const parent = await listenParent();
    let browser: Browser | undefined;
    const driver = new LocalDesktopRuntimeDriver({
      pythonPath: join(homedir(), ".qdevbot", "runtime", "managed", "bin", "python"),
      runtimeRoot: join(root, "runtime"),
      parentOrigin: parent.origin,
      startTimeoutMs: 60_000,
    });

    try {
      const runtime = await driver.startProjectServer(projectPath);
      const kernel = await driver.startKernel(projectPath, experiment.experimentId, "analysis");
      browser = await chromium.launch({ headless: true });
      const page = await browser.newPage();
      await page.goto(parent.origin);
      const lab = new URL(runtime.url);
      lab.pathname = `/lab/tree/${experiment.mainNotebook.split("/").map(encodeURIComponent).join("/")}`;
      await page.locator("#lab").evaluate((frame, src) => {
        (frame as HTMLIFrameElement).src = src;
      }, lab.toString());
      const frame = page.frameLocator("#lab");
      await frame.locator("body").waitFor({ state: "attached", timeout: 30_000 });
      let bodyText = "";
      const idleDeadline = Date.now() + 30_000;
      while (Date.now() < idleDeadline) {
        bodyText = await frame.locator("body").innerText();
        if (bodyText.includes("Idle")) break;
        await page.waitForTimeout(250);
      }
      expect(bodyText).toContain("Analysis");
      expect(bodyText).toContain("Idle");
      expect(await page.context().cookies(runtime.url)).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            domain: "localhost",
            httpOnly: true,
            name: "qdevbot-login",
            sameSite: "None",
            secure: true,
          }),
        ]),
      );
      await driver.stopKernel(kernel.kernelId);
    } finally {
      await browser?.close();
      await driver.stopProjectServer().catch(() => {});
      await new Promise<void>((resolve) => parent.server.close(() => resolve()));
    }
  }, 90_000);
});
