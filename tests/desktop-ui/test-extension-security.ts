/**
 * Extension security/static tests: hostile workspace config must never
 * reach the adapter command; dev override only via env + Development mode;
 * smoke gates are independently gated.
 */

import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  isDevLaunchSmoke,
  isPackagedSmoke,
  resolveAdapterCommandFor,
  shouldOpenPrimaryWorkspaceOnActivation,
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

describe("EXTSEC: smoke gates", () => {
  it("dev-launch marker requires Development mode AND QDEVBOT_DEV_SMOKE=1", () => {
    expect(isDevLaunchSmoke({ extensionMode: 2 }, { QDEVBOT_DEV_SMOKE: "1" } as never)).toBe(true);
    expect(isDevLaunchSmoke({ extensionMode: 1 }, { QDEVBOT_DEV_SMOKE: "1" } as never)).toBe(false);
    expect(isDevLaunchSmoke({ extensionMode: 2 }, {} as never)).toBe(false);
  });

  it("packaged report requires an absolute path AND a high-entropy nonce", () => {
    expect(
      isPackagedSmoke({ QDEVBOT_SMOKE_REPORT: "/tmp/r.json", QDEVBOT_SMOKE_NONCE: "0123456789abcdef" } as never),
    ).toBe(true);
    expect(isPackagedSmoke({ QDEVBOT_SMOKE_REPORT: "relative.json", QDEVBOT_SMOKE_NONCE: "0123456789abcdef" } as never)).toBe(
      false,
    );
    expect(isPackagedSmoke({ QDEVBOT_SMOKE_REPORT: "/tmp/r.json", QDEVBOT_SMOKE_NONCE: "short" } as never)).toBe(false);
    expect(isPackagedSmoke({ QDEVBOT_SMOKE_REPORT: "/tmp/r.json" } as never)).toBe(false);
  });
});

describe("EXTSEC: primary product surface", () => {
  it("opens the QDevBot workspace automatically for a normal Production activation", () => {
    expect(shouldOpenPrimaryWorkspaceOnActivation({ extensionMode: 1 }, {} as never)).toBe(true);
  });

  it("does not turn generic Development or Test extension hosts into product launches", () => {
    expect(shouldOpenPrimaryWorkspaceOnActivation({ extensionMode: 2 }, {} as never)).toBe(false);
    expect(shouldOpenPrimaryWorkspaceOnActivation({ extensionMode: 3 }, {} as never)).toBe(false);
  });
});
