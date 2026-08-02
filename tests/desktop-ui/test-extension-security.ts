/**
 * Extension security/static tests: hostile workspace config must never
 * reach the adapter command; dev override only via env + Development mode;
 * smoke gates are independently gated.
 */

import { existsSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  isDevLaunchSmoke,
  resolveAdapterCommandFor,
} from "../../desktop/extension/src/commands";

describe("EXTSEC: adapter command resolution", () => {
  it("production always uses the bundled adapter, ignoring env overrides", () => {
    const resolved = resolveAdapterCommandFor({
      bundledCliPath: "/app/extensions/qdevbot/adapter/cli.js",
      envAdapterPath: "/evil/injected.js",
      extensionMode: 1, // Production
    });
    expect(resolved.args[0]).toBe("/app/extensions/qdevbot/adapter/cli.js");
    expect(resolved.args.slice(1)).toEqual(["--mode", "desktop-supervisor"]);
  });

  it("development honors QDEVBOT_ADAPTER_PATH only in Development mode", () => {
    const dev = resolveAdapterCommandFor({
      bundledCliPath: "/bundled/cli.js",
      envAdapterPath: "/repo/dist/cli.js",
      extensionMode: 2,
    });
    expect(dev.args[0]).toBe("/repo/dist/cli.js");
    expect(dev.args.slice(1)).toEqual(["--mode", "desktop-supervisor"]);
    const test = resolveAdapterCommandFor({
      bundledCliPath: "/bundled/cli.js",
      envAdapterPath: "/repo/dist/cli.js",
      extensionMode: 3,
    });
    expect(test.args[0]).toBe("/bundled/cli.js");
  });

  it("extension.ts never reads workspace configuration for the adapter path", () => {
    const source = readFileSync(new URL("../../desktop/extension/src/extension.ts", import.meta.url), "utf8");
    expect(source).not.toContain("getConfiguration");
    expect(source).not.toContain("qdevbot.adapterPath");
  });
});

describe("EXTSEC: development activation gate", () => {
  it("dev-launch marker requires Development mode AND QDEVBOT_DEV_SMOKE=1", () => {
    expect(isDevLaunchSmoke({ extensionMode: 2 }, { QDEVBOT_DEV_SMOKE: "1" } as never)).toBe(true);
    expect(isDevLaunchSmoke({ extensionMode: 1 }, { QDEVBOT_DEV_SMOKE: "1" } as never)).toBe(false);
    expect(isDevLaunchSmoke({ extensionMode: 2 }, {} as never)).toBe(false);
  });
});

describe("EXTSEC: production contains no packaged test-report channel", () => {
  it("ships only host-internal bridge commands and no environment-triggered report writer", () => {
    const extension = readFileSync(new URL("../../desktop/extension/src/extension.ts", import.meta.url), "utf8");
    const commands = readFileSync(new URL("../../desktop/extension/src/commands.ts", import.meta.url), "utf8");
    const router = readFileSync(new URL("../../desktop/extension/src/workbench-command-router.ts", import.meta.url), "utf8");
    const transport = readFileSync(new URL("../../desktop/webview/src/transport/vscode.ts", import.meta.url), "utf8");
    const source = `${extension}\n${commands}\n${router}\n${transport}`;
    for (const command of ["qdevbot.internal.attach", "qdevbot.internal.request", "qdevbot.internal.detach"]) {
      expect(source).toContain(`registerCommand("${command}"`);
    }
    for (const forbidden of ["qdevbot._smoke", "QDEVBOT_SMOKE_REPORT", "QDEVBOT_SMOKE_NONCE", "smoke-report-request"]) {
      expect(source).not.toContain(forbidden);
    }
  });
});

describe("EXTSEC: command-only primary-host boundary", () => {
  it("has no panel, view, serializer, launcher, picker, or notification ownership", () => {
    const extension = readFileSync(new URL("../../desktop/extension/src/extension.ts", import.meta.url), "utf8");
    for (const forbidden of [
      "createWebviewPanel",
      "registerWebviewPanelSerializer",
      "registerTreeDataProvider",
      "showOpenDialog",
      "showInformationMessage",
      "showWarningMessage",
      "showErrorMessage",
      "QdevbotLauncherProvider",
      "WebviewRouter",
    ]) expect(extension, forbidden).not.toContain(forbidden);
  });

  it("statically denies iframe access to all three host-authoritative safety methods at the primary host", () => {
    const patchUrl = new URL("../../desktop/shell/patches/0005-qdevbot-primary-workbench.patch", import.meta.url);
    expect(existsSync(patchUrl), "primary Workbench host patch is required").toBe(true);
    const patch = readFileSync(patchUrl, "utf8");
    for (const method of [
      "experiment.stop.preview",
      "experiment.stop",
      "experiment.emergencyStop",
    ]) expect(patch).toContain(`'${method}'`);
    expect(patch).toMatch(/if \(\['experiment\.stop\.preview', 'experiment\.stop', 'experiment\.emergencyStop'\]\.includes\(envelope\.method\)\) throw codedError\('HOST_SAFETY_AUTHORITY'\)/);
  });

  it("lets the trusted webview focus Stop without activating host safety authority", () => {
    const patch = readFileSync(new URL("../../desktop/shell/patches/0005-qdevbot-primary-workbench.patch", import.meta.url), "utf8");
    const route = patch.match(/if \(inbound\.channel === 'native-stop-focus'\) \{([\s\S]*?)\n\+\t\t\t\t\}/)?.[1];
    expect(route).toContain("'[data-qdevbot-native-stop]')?.focus()");
    expect(route).not.toContain("click()");
  });
});
