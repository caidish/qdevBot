import type { Frame, Page } from "@playwright/test";
import { randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "node:net";
import { Type, type Context, type Model } from "@earendil-works/pi-ai";
import { stream } from "@earendil-works/pi-ai/compat";
import { describe, expect, it } from "vitest";
import {
  discoverNestedJupyterLabFrame,
  discoverPrimaryWorkbenchFrame,
  isJupyterLabFrameUrl,
  isQdevbotInternalWebviewUrl,
  PRIMARY_FRAME_SELECTOR,
  PRIMARY_MOUNT_SELECTOR,
  PRIMARY_ROOT_SELECTOR,
  WEBAPP_CONTENT_FRAME_SELECTOR,
} from "../../desktop-release/support/frame-discovery.js";
import { normalizePaidUpstreamUrl, startReleaseModelFixture } from "../../desktop-release/support/model-fixture.js";
import { terminalSafetyOperationsSince, type OperationLedgerEntry } from "../../desktop-release/support/native-faults.js";
import { scanBoundedCorpus } from "../../desktop-release/support/bounded-corpus-scan.js";
import { symlinksAllowed } from "../posix-support.js";

type FakeFrame = {
  url: () => string;
  title: () => Promise<string>;
  parentFrame: () => FakeFrame | null;
  isDetached: () => boolean;
  locator: (selector: string) => FakeLocator;
};

type FakeLocator = {
  count: () => Promise<number>;
  first: () => FakeLocator;
  locator: (selector: string) => FakeLocator;
  elementHandle: () => Promise<{ contentFrame: () => Promise<FakeFrame | null> } | null>;
};

function emptyLocator(): FakeLocator {
  return {
    count: async () => 0,
    first() { return this; },
    locator: () => emptyLocator(),
    elementHandle: async () => null,
  };
}

function fakeFrame(value: string, parent: FakeFrame | null, title = ""): FakeFrame {
  return {
    url: () => value,
    title: async () => title,
    parentFrame: () => parent,
    isDetached: () => false,
    locator: () => emptyLocator(),
  };
}

function primaryPage(main: FakeFrame, internal: FakeFrame, webview: FakeFrame, options: { roots?: number; slots?: number; frames?: number; contents?: number; inMonaco?: number; transientContentDetaches?: number } = {}): Page {
  let transientContentDetaches = options.transientContentDetaches ?? 0;
  internal.locator = (selector) => selector === WEBAPP_CONTENT_FRAME_SELECTOR ? {
    ...emptyLocator(),
    count: async () => {
      if (transientContentDetaches > 0) {
        transientContentDetaches -= 1;
        throw new Error("locator.count: Frame was detached");
      }
      return options.contents ?? 1;
    },
    elementHandle: async () => ({ contentFrame: async () => webview }),
  } : emptyLocator();
  const frameLocator: FakeLocator = {
    count: async () => options.frames ?? 1,
    first() { return this; },
    locator: () => emptyLocator(),
    elementHandle: async () => ({ contentFrame: async () => internal }),
  };
  const slotLocator: FakeLocator = {
    count: async () => options.slots ?? 1,
    first() { return this; },
    locator: (selector) => selector === PRIMARY_FRAME_SELECTOR ? frameLocator : emptyLocator(),
    elementHandle: async () => null,
  };
  const rootLocator: FakeLocator = {
    count: async () => options.roots ?? 1,
    first() { return this; },
    locator: (selector) => selector === PRIMARY_MOUNT_SELECTOR ? slotLocator : selector === PRIMARY_FRAME_SELECTOR ? frameLocator : emptyLocator(),
    elementHandle: async () => null,
  };
  return {
    mainFrame: () => main,
    locator: (selector: string) => selector === PRIMARY_ROOT_SELECTOR
      ? rootLocator
      : selector.includes(".monaco-workbench")
        ? { ...emptyLocator(), count: async () => options.inMonaco ?? 0 }
        : emptyLocator(),
  } as unknown as Page;
}

const FIXTURE_CRC32_TABLE = Uint32Array.from({ length: 256 }, (_, byte) => {
  let value = byte;
  for (let bit = 0; bit < 8; bit += 1) value = (value & 1) !== 0 ? (value >>> 1) ^ 0xedb88320 : value >>> 1;
  return value >>> 0;
});

function fixtureCrc32(bytes: Buffer): number {
  let value = 0xffffffff;
  for (const byte of bytes) value = FIXTURE_CRC32_TABLE[(value ^ byte) & 0xff] ^ (value >>> 8);
  return (value ^ 0xffffffff) >>> 0;
}

function storedZipFixture(
  name: string,
  payload: Buffer,
  options: { dataDescriptor?: boolean; localZip64?: boolean; redundantLocalZip64?: boolean } = {},
): { bytes: Buffer; centralOffset: number; descriptorOffset: number; extraOffset: number; payloadOffset: number } {
  const nameBytes = Buffer.from(name);
  const checksum = fixtureCrc32(payload);
  const flags = 0x800 | (options.dataDescriptor ? 0x8 : 0);
  const hasLocalZip64Extra = options.localZip64 || options.redundantLocalZip64;
  const extra = hasLocalZip64Extra ? Buffer.alloc(20) : Buffer.alloc(0);
  if (hasLocalZip64Extra) {
    extra.writeUInt16LE(0x0001, 0);
    extra.writeUInt16LE(16, 2);
    extra.writeBigUInt64LE(BigInt(payload.length), 4);
    extra.writeBigUInt64LE(BigInt(payload.length), 12);
  }
  const local = Buffer.alloc(30 + nameBytes.length + extra.length);
  local.writeUInt32LE(0x04034b50, 0);
  local.writeUInt16LE(hasLocalZip64Extra ? 45 : 20, 4);
  local.writeUInt16LE(flags, 6);
  local.writeUInt16LE(0, 8);
  local.writeUInt32LE(options.dataDescriptor ? 0 : checksum, 14);
  local.writeUInt32LE(options.localZip64 ? 0xffffffff : options.dataDescriptor ? 0 : payload.length, 18);
  local.writeUInt32LE(options.localZip64 ? 0xffffffff : options.dataDescriptor ? 0 : payload.length, 22);
  local.writeUInt16LE(nameBytes.length, 26);
  local.writeUInt16LE(extra.length, 28);
  nameBytes.copy(local, 30);
  extra.copy(local, 30 + nameBytes.length);

  const descriptor = options.dataDescriptor ? Buffer.alloc(options.localZip64 ? 24 : 16) : Buffer.alloc(0);
  if (options.dataDescriptor) {
    descriptor.writeUInt32LE(0x08074b50, 0);
    descriptor.writeUInt32LE(checksum, 4);
    if (options.localZip64) {
      descriptor.writeBigUInt64LE(BigInt(payload.length), 8);
      descriptor.writeBigUInt64LE(BigInt(payload.length), 16);
    } else {
      descriptor.writeUInt32LE(payload.length, 8);
      descriptor.writeUInt32LE(payload.length, 12);
    }
  }

  const descriptorOffset = local.length + payload.length;
  const centralOffset = descriptorOffset + descriptor.length;
  const central = Buffer.alloc(46 + nameBytes.length);
  central.writeUInt32LE(0x02014b50, 0);
  central.writeUInt16LE(20, 4);
  central.writeUInt16LE(20, 6);
  central.writeUInt16LE(flags, 8);
  central.writeUInt16LE(0, 10);
  central.writeUInt32LE(checksum, 16);
  central.writeUInt32LE(payload.length, 20);
  central.writeUInt32LE(payload.length, 24);
  central.writeUInt16LE(nameBytes.length, 28);
  nameBytes.copy(central, 46);

  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(1, 8);
  end.writeUInt16LE(1, 10);
  end.writeUInt32LE(central.length, 12);
  end.writeUInt32LE(centralOffset, 16);
  return {
    bytes: Buffer.concat([local, payload, descriptor, central, end]),
    centralOffset,
    descriptorOffset,
    extraOffset: 30 + nameBytes.length,
    payloadOffset: local.length,
  };
}

function writeTarText(header: Buffer, offset: number, length: number, value: string): void {
  Buffer.from(value).copy(header, offset, 0, length);
}

function writeTarOctal(header: Buffer, offset: number, length: number, value: number): void {
  writeTarText(header, offset, length, `${value.toString(8).padStart(length - 1, "0")}\0`);
}

function tarEntry(name: string, type: string, payload: Uint8Array = Buffer.alloc(0), linkName = ""): Buffer {
  const payloadBytes = Buffer.from(payload);
  const header = Buffer.alloc(512);
  writeTarText(header, 0, 100, name);
  writeTarOctal(header, 100, 8, 0o600);
  writeTarOctal(header, 108, 8, 0);
  writeTarOctal(header, 116, 8, 0);
  writeTarOctal(header, 124, 12, payloadBytes.length);
  writeTarOctal(header, 136, 12, 0);
  header.fill(0x20, 148, 156);
  header[156] = type.charCodeAt(0);
  writeTarText(header, 157, 100, linkName);
  writeTarText(header, 257, 6, "ustar\0");
  writeTarText(header, 263, 2, "00");
  let checksum = 0;
  for (const value of header) checksum += value;
  writeTarText(header, 148, 8, `${checksum.toString(8).padStart(6, "0")}\0 `);
  const padding = Buffer.alloc((512 - (payloadBytes.length % 512)) % 512);
  return Buffer.concat([header, payloadBytes, padding]);
}

function tarFixture(...entries: Buffer[]): Buffer {
  return Buffer.concat([...entries, Buffer.alloc(1024)]);
}

function paxRecord(key: string, value: string): Buffer {
  const body = ` ${key}=${value}\n`;
  let length = Buffer.byteLength(body) + 1;
  for (;;) {
    const next = Buffer.byteLength(body) + String(length).length;
    if (next === length) return Buffer.from(`${length}${body}`);
    length = next;
  }
}

describe("native Code OSS release support", () => {
  it("normalizes a host-only paid upstream to HTTPS and rejects unsafe bases", () => {
    expect(normalizePaidUpstreamUrl("api.example.test").href).toBe("https://api.example.test/v1");
    expect(normalizePaidUpstreamUrl("api.example.test/v1").href).toBe("https://api.example.test/v1");
    expect(normalizePaidUpstreamUrl("https://api.example.test/v1").href).toBe("https://api.example.test/v1");
    expect(() => normalizePaidUpstreamUrl("http://api.example.test/v1")).toThrow(/HTTPS/i);
    expect(() => normalizePaidUpstreamUrl("https://user:secret@api.example.test/v1")).toThrow(/credentials/i);
    expect(() => normalizePaidUpstreamUrl("https://api.example.test/v1?token=secret")).toThrow(/query/i);
  });

  it("launches a real packaged host without replacing extensions or inheriting credentials", () => {
    const fixtureSource = readFileSync(new URL("../../desktop-release/support/native-app.ts", import.meta.url), "utf8");
    expect(fixtureSource).toContain("--user-data-dir=");
    expect(fixtureSource).not.toContain("--extensions-dir");
    expect(fixtureSource).toContain("discoverPrimaryWorkbenchFrame(appWindow)");
    expect(fixtureSource).toContain("discoverNestedJupyterLabFrame(qdevbotWebview");
    expect(fixtureSource).toContain("API[_-]?KEY");
    expect(fixtureSource).toContain("PASS(?:WORD|PHRASE)");
    expect(fixtureSource).toContain("PRIVATE[_-]?KEY|PFX");
    expect(fixtureSource).toContain("INSTRMCP_PATH");
    expect(fixtureSource).toContain("HOME: releaseHome");
    expect(fixtureSource).toContain("const activation = spawn(executable");
    expect(fixtureSource).toContain('activation.once("spawn", resolveActivation)');
    expect(fixtureSource).toContain("activation.unref()");
    expect(fixtureSource).toContain('"--new-window"');
    expect(fixtureSource).toContain("if (app.process().exitCode !== null)");
    expect(fixtureSource).toContain("exited-app cleanup");
    expect(fixtureSource).toContain("!stillOwned && !processExists(supervisor.pid)");
    expect(fixtureSource).toContain("Refusing to escalate termination for an unverified PID");
  });

  it("distinguishes Playwright's exact zero-port launch flags from forbidden product debugging", () => {
    const boundarySource = readFileSync(new URL("../../desktop-release/security/package-boundaries.spec.ts", import.meta.url), "utf8");
    expect(boundarySource).toContain('.replace(/ --remote-debugging-port=0\\b/g, "")');
    expect(boundarySource).toContain("--inspect(?:-brk)?(?:=|\\s|$)");
    expect(boundarySource).toContain("--remote-debugging-port(?:=|\\s|$)");
  });

  it("counts Windows Electron application roots by ancestry rather than executable reuse", () => {
    const source = readFileSync(new URL("../../desktop-release/e2e/cold-deep-link.spec.ts", import.meta.url), "utf8");
    expect(source).toContain("const packagedPids = new Set(rows.map((row) => row.pid))");
    expect(source).toContain("!packagedPids.has(row.ppid)");
  });

  it("excludes only installer-generated pywin32 bytecode from RECORD launch evidence", () => {
    const source = readFileSync(new URL("../../../src/desktop/local-runtime-driver.ts", import.meta.url), "utf8");
    expect(source).toContain("item_path_folded = item_path.lower()");
    expect(source).toContain("('win32/', 'pythonwin/', 'pywin32_system32/')");
    expect(source).toContain("item_path.endswith('.pyc') and '__pycache__' in item_parts");
    expect(source).toContain("if generated_bytecode: continue");
    expect(source).toContain("pywin32 launch file is not hash-bound in RECORD: ' + item_path");
  });

  it("attests a continuous first-frame stream without treating an unchanged display as a missing frame", () => {
    const captureSource = readFileSync(new URL("../../desktop-release/support/native-first-frame.ts", import.meta.url), "utf8");
    const windowsCaptureSource = readFileSync(new URL("../../desktop-release/support/windows-native-first-frame.cs", import.meta.url), "utf8");
    const packagedSpec = readFileSync(new URL("../../desktop-release/package/primary-workbench.spec.ts", import.meta.url), "utf8");
    expect(captureSource).toContain('{ kind: "capture-stop"; unixMs: number; monotonicNs: number }');
    expect(captureSource).toContain('emit(["kind": "capture-stop"');
    expect(captureSource).toContain("window.frame.width >= 200");
    expect(captureSource).toContain("window.frame.height >= 200");
    expect(packagedSpec).toContain("capture.captureStoppedAtMonotonicNs");
    expect(packagedSpec).toContain('"webview-ui", "assets", "index.js"');
    expect(packagedSpec).not.toContain("maxInterFrameGapMs");
    expect(windowsCaptureSource).toContain("return stoppedAt - firstFrameAt >= minimumCaptureMs * 1000000L ? 0 : 69;");
    expect(windowsCaptureSource).not.toContain("lastFrameAt - firstFrameAt");
  });

  it("waits for the native picker's locale-independent enabled confirmation instead of racing filesystem navigation", () => {
    const dialogSource = readFileSync(new URL("../../desktop-release/support/macos-native-dialog.ts", import.meta.url), "utf8");
    const axSource = readFileSync(new URL("../../desktop-release/support/macos-ax-snapshot.swift", import.meta.url), "utf8");
    expect(dialogSource).toContain('pressEnabledDialogButtonByIdentifier(pid, "CancelButton")');
    expect(dialogSource).toContain('pressEnabledDialogButtonByIdentifier(pid, "OKButton")');
    expect(dialogSource).toContain("repeat with shortcutAttempt from 1 to 5");
    expect(dialogSource).not.toContain("key code 53");
    expect(dialogSource).not.toContain("delay 0.75");
    expect(axSource).toContain("kAXIdentifierAttribute");
    expect(axSource).toContain("walkNativeDialogButtons");
    expect(axSource).toContain('role == "AXWebArea"');
    expect(axSource).toContain('case "wait-press-enabled-dialog-button-id"');
  });

  it("keeps simulated control journeys aligned with the explicit read-only identity consent", () => {
    const tutorialSource = readFileSync(new URL("../../desktop-release/support/tutorial-journey.ts", import.meta.url), "utf8");
    const simulatedSpec = readFileSync(new URL("../../desktop-release/e2e/simulated-station.spec.ts", import.meta.url), "utf8");
    expect(tutorialSource).toContain("export async function startControlWithIdentityConsent");
    expect(tutorialSource).toContain('getByTestId("control-identity-consent").check()');
    expect(tutorialSource).toContain('getByTestId("switch-identity-consent").check()');
    expect(simulatedSpec.match(/startControlWithIdentityConsent/g)).toHaveLength(3);
    expect(simulatedSpec.match(/runTutorialToResult\(qdevbotWebview/g)).toHaveLength(3);
  });

  it("drives Command-W through the native macOS shortcut instead of a renderer key event", () => {
    const dialogSource = readFileSync(new URL("../../desktop-release/support/macos-native-dialog.ts", import.meta.url), "utf8");
    const closeJourneys = ["simulated-station", "deep-links", "background-notification"]
      .map((name) => readFileSync(new URL(`../../desktop-release/e2e/${name}.spec.ts`, import.meta.url), "utf8"))
      .join("\n");
    expect(dialogSource).toContain("export function closeQdevbotNativeWindow");
    expect(dialogSource).toContain("unix id of (first process whose frontmost is true)");
    expect(dialogSource).toContain('keystroke "w" using {command down}');
    expect(dialogSource).toContain('if (delivery !== "targeted")');
    expect(dialogSource).toContain("postCommandKeyToProcess(processId, 13)");
    expect(dialogSource).toContain("event.postToPid(processId)");
    expect(closeJourneys).not.toContain('keyboard.press("Meta+W")');
    expect(closeJourneys.match(/closeQdevbotNativeWindow/g)).toHaveLength(4);
  });

  it("recognizes only internal-webview and loopback JupyterLab URL families", () => {
    expect(isQdevbotInternalWebviewUrl("vscode-webview://abc/index.html?id=qdevbot")).toBe(true);
    expect(isQdevbotInternalWebviewUrl("file:///Applications/QDevBot.app/workbench.html")).toBe(false);
    expect(isJupyterLabFrameUrl("http://127.0.0.1:8888/lab/tree/control.ipynb?token=secret")).toBe(true);
    expect(isJupyterLabFrameUrl("https://localhost:8888/user/qdevbot/lab/tree/control.ipynb")).toBe(true);
    expect(isJupyterLabFrameUrl("http://localhost:8888/doc/tree/control.ipynb?token=secret")).toBe(true);
    expect(isJupyterLabFrameUrl("https://example.com/lab/tree/control.ipynb")).toBe(false);
    expect(isJupyterLabFrameUrl("http://localhost:8888/tree/control.ipynb")).toBe(false);
  });

  it("fails closed on ZIP CRC32 corruption and every local-versus-central identity mismatch", () => {
    const home = mkdtempSync(join(tmpdir(), "qdevbot-corpus-zip-test-"));
    try {
      const payload = Buffer.from("zip-integrity-sentinel");
      const fixture = storedZipFixture("diagnostics/result.txt", payload);
      const archive = join(home, "diagnostics.zip");
      writeFileSync(archive, fixture.bytes);
      const valid = scanBoundedCorpus(archive, [{ id: "sentinel", value: "zip-integrity-sentinel" }]);
      expect(valid.matches.filter(({ virtualPath }) => virtualPath.includes("!zip/"))).toHaveLength(1);

      const mutations: Array<{ label: string; expected: RegExp; mutate: (bytes: Buffer) => void }> = [
        {
          label: "payload CRC32",
          expected: /CRC32 mismatch/,
          mutate: (bytes) => { bytes[fixture.payloadOffset] ^= 0xff; },
        },
        {
          label: "local flags",
          expected: /local flags differ/,
          mutate: (bytes) => { bytes.writeUInt16LE(0, 6); },
        },
        {
          label: "local method",
          expected: /local method differs/,
          mutate: (bytes) => { bytes.writeUInt16LE(8, 8); },
        },
        {
          label: "local CRC32",
          expected: /local CRC32 differs/,
          mutate: (bytes) => { bytes.writeUInt32LE((bytes.readUInt32LE(14) ^ 1) >>> 0, 14); },
        },
        {
          label: "local compressed size",
          expected: /local sizes differ/,
          mutate: (bytes) => { bytes.writeUInt32LE(bytes.readUInt32LE(18) + 1, 18); },
        },
        {
          label: "local uncompressed size",
          expected: /local sizes differ/,
          mutate: (bytes) => { bytes.writeUInt32LE(bytes.readUInt32LE(22) + 1, 22); },
        },
        {
          label: "local name",
          expected: /local name differs/,
          mutate: (bytes) => { bytes[30] ^= 1; },
        },
        {
          label: "central CRC32",
          expected: /local CRC32 differs/,
          mutate: (bytes) => { bytes.writeUInt32LE((bytes.readUInt32LE(fixture.centralOffset + 16) ^ 1) >>> 0, fixture.centralOffset + 16); },
        },
      ];
      for (const mutation of mutations) {
        const damaged = Buffer.from(fixture.bytes);
        mutation.mutate(damaged);
        writeFileSync(archive, damaged);
        expect(
          () => scanBoundedCorpus(archive, [{ id: "sentinel", value: "zip-integrity-sentinel" }]),
          mutation.label,
        ).toThrow(mutation.expected);
      }
      const unaccounted = Buffer.concat([
        fixture.bytes.subarray(0, fixture.centralOffset),
        Buffer.from([0]),
        fixture.bytes.subarray(fixture.centralOffset),
      ]);
      unaccounted.writeUInt32LE(fixture.centralOffset + 1, unaccounted.length - 22 + 16);
      writeFileSync(archive, unaccounted);
      expect(() => scanBoundedCorpus(archive, [{ id: "sentinel", value: "zip-integrity-sentinel" }])).toThrow(/unaccounted bytes/);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("accepts exact local ZIP64 sizes and data descriptors while rejecting corrupted structural evidence", () => {
    const home = mkdtempSync(join(tmpdir(), "qdevbot-corpus-zip64-test-"));
    try {
      const payload = Buffer.from("zip64-descriptor-sentinel");
      const archive = join(home, "numpy-shape.npz");
      for (const options of [
        { localZip64: true },
        { redundantLocalZip64: true },
        { dataDescriptor: true },
        { dataDescriptor: true, localZip64: true },
      ]) {
        const fixture = storedZipFixture("A_real.npy", payload, options);
        writeFileSync(archive, fixture.bytes);
        const valid = scanBoundedCorpus(archive, [{ id: "sentinel", value: payload }]);
        expect(valid.matches.some(({ virtualPath }) => virtualPath.endsWith("!zip/A_real.npy"))).toBe(true);

        const damaged = Buffer.from(fixture.bytes);
        if (options.dataDescriptor) {
          damaged.writeUInt32LE((damaged.readUInt32LE(fixture.descriptorOffset + 4) ^ 1) >>> 0, fixture.descriptorOffset + 4);
          writeFileSync(archive, damaged);
          expect(() => scanBoundedCorpus(archive, [{ id: "sentinel", value: payload }]))
            .toThrow(/no single exact data descriptor/);
        } else {
          damaged.writeBigUInt64LE(BigInt(payload.length + 1), fixture.extraOffset + 4);
          writeFileSync(archive, damaged);
          expect(() => scanBoundedCorpus(archive, [{ id: "sentinel", value: payload }]))
            .toThrow(/(?:local sizes|ZIP64 sizes) differ/);
        }
      }
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("handles bounded PAX, GNU long names, and internal TAR hardlinks while rejecting links that could escape", () => {
    const home = mkdtempSync(join(tmpdir(), "qdevbot-corpus-tar-test-"));
    try {
      const sentinel = Buffer.from("tar-metadata-sentinel");
      const paxPath = `diagnostics/${"pax-segment/".repeat(10)}result.txt`;
      const paxArchive = join(home, "pax.tar");
      writeFileSync(paxArchive, tarFixture(
        tarEntry("PaxHeader/result.txt", "x", paxRecord("path", paxPath)),
        tarEntry("result.txt", "0", sentinel),
      ));
      const paxScan = scanBoundedCorpus(paxArchive, [{ id: "sentinel", value: sentinel }]);
      expect(paxScan.matches.some(({ virtualPath }) => virtualPath.endsWith(`!tar/${paxPath}`))).toBe(true);

      const gnuPath = `crash/${"gnu-segment/".repeat(10)}report.txt`;
      const gnuArchive = join(home, "gnu.tar");
      writeFileSync(gnuArchive, tarFixture(
        tarEntry("././@LongLink", "L", Buffer.from(`${gnuPath}\0`)),
        tarEntry("report.txt", "0", sentinel),
      ));
      const gnuScan = scanBoundedCorpus(gnuArchive, [{ id: "sentinel", value: sentinel }]);
      expect(gnuScan.matches.some(({ virtualPath }) => virtualPath.endsWith(`!tar/${gnuPath}`))).toBe(true);

      const hardlinkArchive = join(home, "internal-hardlink.tar");
      writeFileSync(hardlinkArchive, tarFixture(
        tarEntry("shared/GMT", "0", sentinel),
        tarEntry("GMT0", "1", Buffer.alloc(0), "shared/GMT"),
      ));
      const hardlinkScan = scanBoundedCorpus(hardlinkArchive, [{ id: "sentinel", value: sentinel }]);
      expect(hardlinkScan.matches.some(({ virtualPath }) => virtualPath.endsWith("!tar/shared/GMT"))).toBe(true);

      const danglingHardlink = join(home, "dangling-hardlink.tar");
      writeFileSync(danglingHardlink, tarFixture(tarEntry("GMT0", "1", Buffer.alloc(0), "missing/GMT")));
      expect(() => scanBoundedCorpus(danglingHardlink, [{ id: "absent", value: "never-present" }]))
        .toThrow(/does not reference one exact regular archive entry/);

      const symlinkArchive = join(home, "symlink.tar");
      writeFileSync(symlinkArchive, tarFixture(
        tarEntry("foo", "2", Buffer.alloc(0), "../outside-target"),
        tarEntry("foo/result.txt", "0", sentinel),
      ));
      const symlinkScan = scanBoundedCorpus(symlinkArchive, [{ id: "sentinel", value: sentinel }]);
      expect(symlinkScan.archiveSymlinks).toEqual([{
        physicalPath: realpathSync(symlinkArchive),
        virtualPath: "symlink.tar!tar/foo",
        target: "../outside-target",
        escaping: true,
      }]);
      expect(symlinkScan.matches.some(({ virtualPath }) => virtualPath.endsWith("!tar/foo/result.txt"))).toBe(true);

      const gnuLongLink = join(home, "GNU-long-link.tar");
      writeFileSync(gnuLongLink, tarFixture(tarEntry("GNU-long-link-entry", "K", Buffer.alloc(0), "outside-target")));
      expect(() => scanBoundedCorpus(gnuLongLink, [{ id: "absent", value: "never-present" }])).toThrow(/unsupported/);

      const malformedPax = join(home, "malformed-pax.tar");
      writeFileSync(malformedPax, tarFixture(tarEntry("PaxHeader/bad", "x", Buffer.from("99 path=short\n"))));
      expect(() => scanBoundedCorpus(malformedPax, [{ id: "absent", value: "never-present" }])).toThrow(/PAX record escapes/);

      const structuralPax = join(home, "structural-pax.tar");
      writeFileSync(structuralPax, tarFixture(
        tarEntry("PaxHeader/size", "x", paxRecord("size", "999999")),
        tarEntry("result.txt", "0", sentinel),
      ));
      expect(() => scanBoundedCorpus(structuralPax, [{ id: "absent", value: "never-present" }])).toThrow(/PAX structural attribute size/);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("records live platform IPC endpoints as non-persistent nodes without treating them as corpus bytes", async () => {
    // AF_UNIX addresses must fit even when the suite's isolated TMPDIR is deep.
    const home = mkdtempSync(process.platform === "win32"
      ? join(tmpdir(), "qdevbot-corpus-socket-test-")
      : "/tmp/qdb-corpus-");
    const socketPath = process.platform === "win32"
      ? `\\\\.\\pipe\\qdevbot-corpus-${randomUUID()}`
      : join(home, "runtime.sock");
    const server = createServer();
    try {
      await new Promise<void>((resolve, reject) => {
        server.once("error", reject);
        server.listen(socketPath, resolve);
      });
      writeFileSync(join(home, "result.txt"), "socket-corpus-sentinel");
      const scan = scanBoundedCorpus(home, [{ id: "sentinel", value: "socket-corpus-sentinel" }]);
      expect(scan.socketPaths).toEqual(process.platform === "win32" ? [] : ["runtime.sock"]);
      expect(scan.matches.map(({ virtualPath }) => virtualPath)).toEqual(["result.txt"]);
      expect(scan.filesScanned).toBe(1);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("canonicalizes physical symlink targets and identifies links that escape the scan root", () => {
    const home = mkdtempSync(join(tmpdir(), "qdevbot-corpus-symlink-test-"));
    const outside = mkdtempSync(join(tmpdir(), "qdevbot-corpus-symlink-outside-"));
    try {
      const internalTarget = join(home, "runtime.bin");
      const externalTarget = join(outside, "credential.txt");
      writeFileSync(internalTarget, "runtime-sentinel");
      writeFileSync(externalTarget, "outside-sentinel");
      // Unlike the fixtures that plant a link to prove the product refuses to
      // follow one, the links here are the subject: where the host grants no
      // symlink privilege there is nothing for the scanner to canonicalize, so
      // that half goes unexercised and the corpus half still has to hold.
      const linkable = symlinksAllowed(home);
      if (linkable) {
        symlinkSync(internalTarget, join(home, "managed"));
        symlinkSync(externalTarget, join(home, "escaping"));
      }
      const scan = scanBoundedCorpus(home, [{ id: "runtime", value: "runtime-sentinel" }]);
      expect(scan.symlinks.map(({ relativePath, target, escaping }) => ({ relativePath, target, escaping }))).toEqual(
        linkable
          ? [
            { relativePath: "escaping", target: realpathSync(externalTarget), escaping: true },
            { relativePath: "managed", target: realpathSync(internalTarget), escaping: false },
          ]
          : [],
      );
      expect(scan.matches.map(({ virtualPath }) => virtualPath)).toEqual(["runtime.bin"]);
    } finally {
      rmSync(home, { recursive: true, force: true });
      rmSync(outside, { recursive: true, force: true });
    }
  });

  it("discovers the internal webview only through body-root and mount-slot ancestry", async () => {
    const main = fakeFrame("file:///Applications/QDevBot.app/workbench.html", null, "QDevBot Desktop");
    const internal = fakeFrame("vscode-webview://qdevbot/index.html", main, "QDevBot Desktop");
    const webview = fakeFrame("vscode-webview://qdevbot/fake.html", internal, "QDevBot Desktop");
    await expect(discoverPrimaryWorkbenchFrame(primaryPage(main, internal, webview), { timeoutMs: 0 }))
      .resolves.toBe(webview as unknown as Frame);
  });

  it("retries discovery when recovery replaces an internal frame mid-query", async () => {
    const main = fakeFrame("file:///Applications/QDevBot.app/workbench.html", null, "QDevBot Desktop");
    const internal = fakeFrame("vscode-webview://qdevbot/index.html", main, "QDevBot Desktop");
    const webview = fakeFrame("vscode-webview://qdevbot/fake.html", internal, "QDevBot Desktop");
    await expect(discoverPrimaryWorkbenchFrame(primaryPage(main, internal, webview, { transientContentDetaches: 1 }), {
      timeoutMs: 100,
      pollIntervalMs: 0,
    })).resolves.toBe(webview as unknown as Frame);
  });

  it("fails closed on duplicate roots, slots, frames, or Monaco ownership", async () => {
    const main = fakeFrame("file:///Applications/QDevBot.app/workbench.html", null);
    const internal = fakeFrame("vscode-webview://qdevbot/index.html", main, "QDevBot Desktop");
    const webview = fakeFrame("vscode-webview://qdevbot/fake.html", internal, "QDevBot Desktop");
    await expect(discoverPrimaryWorkbenchFrame(primaryPage(main, internal, webview, { roots: 2 }), { timeoutMs: 0 })).rejects.toThrow("root, found 2");
    await expect(discoverPrimaryWorkbenchFrame(primaryPage(main, internal, webview, { slots: 2 }), { timeoutMs: 0 })).rejects.toThrow("mount slot, found 2");
    await expect(discoverPrimaryWorkbenchFrame(primaryPage(main, internal, webview, { frames: 2 }), { timeoutMs: 0 })).rejects.toThrow("iframe, found 2");
    await expect(discoverPrimaryWorkbenchFrame(primaryPage(main, internal, webview, { contents: 2 }), { timeoutMs: 0 })).rejects.toThrow("content frame, found 2");
    await expect(discoverPrimaryWorkbenchFrame(primaryPage(main, internal, webview, { inMonaco: 1 }), { timeoutMs: 0 })).rejects.toThrow("Monaco");
  });

  it("discovers JupyterLab only as the titled iframe directly nested in QDevBot", async () => {
    const main = fakeFrame("file:///Applications/QDevBot.app/workbench.html", null);
    const webview = fakeFrame("vscode-webview://qdevbot/index.html", main, "QDevBot Desktop");
    const jupyter = fakeFrame("http://127.0.0.1:8888/lab/tree/control.ipynb", webview);
    webview.locator = () => ({ ...emptyLocator(), count: async () => 1, elementHandle: async () => ({ contentFrame: async () => jupyter }) });
    await expect(discoverNestedJupyterLabFrame(webview as unknown as Frame, { timeoutMs: 0 })).resolves.toBe(jupyter as unknown as Frame);
    await expect(discoverNestedJupyterLabFrame(main as unknown as Frame, { timeoutMs: 0 })).rejects.toThrow("internal webview frame");
  });

  it("runs the deterministic model fixture through the public OpenAI-compatible boundary", async () => {
    const home = mkdtempSync(join(tmpdir(), "qdevbot-model-fixture-test-"));
    const fixture = await startReleaseModelFixture("deterministic", home);
    try {
      const config = JSON.parse(readFileSync(join(home, ".qdevbot", "config", "model.json"), "utf8"));
      const requestBody = JSON.stringify({
        model: "qdevbot-deterministic",
        reasoning_effort: "medium",
        stream: true,
        messages: [{
          role: "user",
          content: [{
            type: "input_text",
            text: [
              "QDevBot Desktop guided Tutorial run: 12345678-1234-1234-1234-123456789abc",
              "Use this Python source byte-for-byte as the content argument (preserve newlines and do not add time.sleep):",
              "```python",
              "# qdevbot-tutorial-run: 12345678-1234-1234-1234-123456789abc",
              "from pathlib import Path",
              "relative_path = 'data/exp/tutorial.csv'",
              "output = Path.cwd().parents[1] / relative_path",
              "output.write_bytes((chr(10).join(rows) + chr(10)).encode('utf-8'))",
              "```",
            ].join("\n"),
          }],
        }],
      });
      const request = () => fetch(`${config.providers.openai.baseUrl}/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: requestBody,
      });
      const recoveryResponse = await fetch(`${config.providers.openai.baseUrl}/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          model: "qdevbot-deterministic",
          reasoning_effort: "medium",
          stream: true,
          messages: [{
            role: "user",
            content: "QDevBot Desktop resumed this persistent Session.\nDo not replay an interrupted notebook cell, tool call, or hardware action.",
          }],
        }),
      });
      expect(recoveryResponse.ok).toBe(true);
      const recoveryText = await recoveryResponse.text();
      expect(recoveryText).toContain("I will not replay notebook cells, tool calls, or hardware actions.");
      expect(recoveryText).not.toContain('"tool_calls"');
      const response = await request();
      expect(response.ok).toBe(true);
      const responseText = await response.text();
      expect(responseText).toContain('"name":"todo_write"');
      const malformedResponse = await fetch(`${config.providers.openai.baseUrl}/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          model: "qdevbot-deterministic",
          reasoning_effort: "medium",
          stream: true,
          messages: [{ role: "user", content: "QDevBot Desktop guided Tutorial run: 12345678-1234-1234-1234-123456789abc" }],
        }),
      });
      expect(malformedResponse.status).toBe(502);
      const cellResponse = await request();
      expect(cellResponse.ok).toBe(true);
      const cellResponseText = await cellResponse.text();
      expect(cellResponseText).toContain("chr(10).join(rows) + chr(10)");
      expect(cellResponseText).toContain("write_bytes");
      expect(cellResponseText).toContain("Path.cwd().parents[1] / relative_path");
      expect(cellResponseText).not.toContain("time.sleep");
      expect(fixture.observation).toMatchObject({
        requestCount: 4,
        requestModels: ["qdevbot-deterministic", "qdevbot-deterministic", "qdevbot-deterministic", "qdevbot-deterministic"],
        requestEfforts: ["medium", "medium", "medium", "medium"],
        statuses: [200, 200, 502, 200],
      });
    } finally {
      await fixture.close();
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("streams deterministic todo_write through the real Pi SDK parser", async () => {
    const home = mkdtempSync(join(tmpdir(), "qdevbot-model-sdk-test-"));
    const fixture = await startReleaseModelFixture("deterministic", home);
    try {
      const config = JSON.parse(readFileSync(join(home, ".qdevbot", "config", "model.json"), "utf8"));
      const model: Model<"openai-completions"> = {
        id: "qdevbot-deterministic",
        name: "qdevbot-deterministic",
        api: "openai-completions",
        provider: "openai",
        baseUrl: config.providers.openai.baseUrl,
        reasoning: true,
        input: ["text"],
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        contextWindow: 200000,
        maxTokens: 32768,
      };
      const context: Context = {
        messages: [{
          role: "user",
          content: "QDevBot Desktop guided Tutorial run: 12345678-1234-1234-1234-123456789abc\nUse measurementId tutorial-12345678-1234-1234-1234-123456789abc. Save the CSV result at the Project-relative path data/exp/tutorial.csv.",
          timestamp: Date.now(),
        }],
        tools: [{
          name: "todo_write",
          description: "Publish the plan",
          parameters: Type.Object({
            todos: Type.Array(Type.Object({ content: Type.String(), status: Type.String() })),
          }),
        }],
      };
      const modelStream = stream(model, context, { apiKey: "qdevbot-local-fixture" });
      const events: string[] = [];
      for await (const event of modelStream) events.push(event.type);
      const result = await modelStream.result();
      expect(events).toEqual(["start", "toolcall_start", "toolcall_delta", "toolcall_end", "done"]);
      expect(result.stopReason).toBe("toolUse");
      expect(result.content).toContainEqual(expect.objectContaining({ type: "toolCall", name: "todo_write" }));
      expect(fixture.observation).toMatchObject({ requestCount: 1, statuses: [200] });
    } finally {
      await fixture.close();
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("keeps packaged fault injection on real OS/process and append-only ledger boundaries", () => {
    const faults = readFileSync(new URL("../../desktop-release/support/native-faults.ts", import.meta.url), "utf8");
    const notifications = readFileSync(new URL("../../desktop-release/support/macos-notification-center.ts", import.meta.url), "utf8");
    const notificationAccessibility = readFileSync(new URL("../../desktop-release/support/macos-notification-center.swift", import.meta.url), "utf8");
    expect(faults).toContain('execFileSync("/bin/ps"');
    expect(faults).toContain('process.kill(target.pid, "SIGKILL")');
    expect(faults).toContain("forcefullyCrashRenderer()");
    expect(faults).toContain('findFiles(home, "operations.jsonl")');
    expect(faults).not.toMatch(/qdevbot\._smoke|QDEVBOT_DEV_SMOKE|desktop\.state\.|test.?rpc|mock.?adapter/i);
    expect(notifications).toContain('["swiftc", "-O", helperSource');
    expect(notificationAccessibility).toContain("import ApplicationServices");
    expect(notificationAccessibility).toContain('withBundleIdentifier: "com.apple.notificationcenterui"');
    expect(notificationAccessibility).toContain("AXUIElementPerformAction");
    expect(`${notifications}\n${notificationAccessibility}`).not.toMatch(/new Notification|window\.postMessage|mock/i);
  });

  it("counts exactly terminal safety entries created after a ledger snapshot", () => {
    const entry = (ledgerEntryId: string, kind: string, phase: string): OperationLedgerEntry => ({
      ledgerEntryId,
      operationId: `operation-${ledgerEntryId}`,
      kind,
      phase,
      occurredAt: "2026-07-30T00:00:00.000Z",
    });
    const entries = [
      entry("old", "safety-finalization", "committed"),
      entry("before-send", "safety-finalization", "before-send"),
      entry("stop-terminal", "safety-finalization", "committed"),
      entry("estop-terminal", "emergency-stop", "failed"),
      entry("measurement", "measurement-run", "committed"),
    ];
    expect(terminalSafetyOperationsSince(entries, new Set(["old"]))).toEqual([
      entries[2],
      entries[3],
    ]);
  });
});
