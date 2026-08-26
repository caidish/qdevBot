import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  attestWindowsAuthenticodeHost,
  authenticodeIsConfigured,
  readAuthenticodeRequest,
  signWindowsApplication,
} from "../../desktop/shell/windows-authenticode.mjs";

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe("Windows Authenticode release signing", () => {
  it("accepts one exact store certificate and a credential-free RFC3161 endpoint", () => {
    const request = readAuthenticodeRequest({
      QDEVBOT_AUTHENTICODE_THUMBPRINT: ` ${"a".repeat(20)} ${"b".repeat(20)} `,
      QDEVBOT_AUTHENTICODE_TIMESTAMP_URL: "https://timestamp.example.test/rfc3161",
    });

    expect(request).toEqual({
      timestampUrl: "https://timestamp.example.test/rfc3161",
      thumbprint: `${"A".repeat(20)}${"B".repeat(20)}`,
      pfxPath: null,
      pfxPassword: null,
    });
    expect(authenticodeIsConfigured({ QDEVBOT_AUTHENTICODE_THUMBPRINT: "A".repeat(40) })).toBe(true);
    expect(authenticodeIsConfigured({})).toBe(false);
  });

  it("accepts a bounded PFX only with a separate password", () => {
    const root = mkdtempSync(join(tmpdir(), "qdevbot-authenticode-test-"));
    roots.push(root);
    const pfx = join(root, "release.pfx");
    writeFileSync(pfx, "fixture certificate bytes");

    expect(readAuthenticodeRequest({
      QDEVBOT_AUTHENTICODE_PFX: pfx,
      QDEVBOT_AUTHENTICODE_PFX_PASSWORD: "fixture-only-password",
    })).toMatchObject({
      timestampUrl: "https://timestamp.digicert.com/",
      pfxPath: pfx,
      pfxPassword: "fixture-only-password",
      thumbprint: null,
    });
    expect(() => readAuthenticodeRequest({ QDEVBOT_AUTHENTICODE_PFX: pfx }))
      .toThrow(/PFX_PASSWORD is required/);
  });

  it("fails closed on missing, ambiguous, malformed, or insecure signing inputs", () => {
    expect(() => readAuthenticodeRequest({})).toThrow(/requires.*THUMBPRINT.*PFX/i);
    expect(() => readAuthenticodeRequest({
      QDEVBOT_AUTHENTICODE_THUMBPRINT: "A".repeat(40),
      QDEVBOT_AUTHENTICODE_PFX: "C:\\release.pfx",
    })).toThrow(/either.*never both/i);
    expect(() => readAuthenticodeRequest({ QDEVBOT_AUTHENTICODE_THUMBPRINT: "A".repeat(39) }))
      .toThrow(/exact SHA-1/);
    expect(() => readAuthenticodeRequest({
      QDEVBOT_AUTHENTICODE_THUMBPRINT: "A".repeat(40),
      QDEVBOT_AUTHENTICODE_TIMESTAMP_URL: "http://timestamp.example.test",
    })).toThrow(/credential-free HTTPS/);
    expect(() => readAuthenticodeRequest({
      QDEVBOT_AUTHENTICODE_THUMBPRINT: "A".repeat(40),
      QDEVBOT_AUTHENTICODE_TIMESTAMP_URL: "https://user:pass@timestamp.example.test/#unsafe",
    })).toThrow(/credential-free HTTPS/);
    expect(() => signWindowsApplication("C:\\QDevBot", { platform: "darwin" }))
      .toThrow(/requires Windows/);
  });

  it.runIf(process.platform === "win32")("attests the real Windows certificate store and SDK SignTool", () => {
    expect(attestWindowsAuthenticodeHost()).toMatchObject({
      schemaVersion: 1,
      status: "available",
      certificateStore: "CurrentUser/My",
      powershellSha256: expect.stringMatching(/^[a-f0-9]{64}$/),
      signtoolSha256: expect.stringMatching(/^[a-f0-9]{64}$/),
    });
  });
});
