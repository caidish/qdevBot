import { afterEach, describe, expect, it, vi } from "vitest";
import {
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { DesktopStationSafetyProviderAuthorizationService } from "../../src/desktop/station-safety-provider-authorization-service.js";
import type { DesktopStationSafetyProviderAuthority } from "../../src/desktop/station-safety-provider-registry.js";
import {
  expectPrivateMode,
  expectSymlinkPlantingRefused,
  makePrivateModeAccessibleToOthers,
  restorePrivateMode,
  symlinksAllowed,
} from "./posix-support.js";

const fsInterposition = vi.hoisted(() => ({
  afterRead: undefined as undefined | (() => void),
}));

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  return {
    ...actual,
    readFileSync: (...args: Parameters<typeof actual.readFileSync>) => {
      const result = (actual.readFileSync as (...values: unknown[]) => unknown)(...args);
      const afterRead = fsInterposition.afterRead;
      fsInterposition.afterRead = undefined;
      afterRead?.();
      return result;
    },
  };
});

const roots: string[] = [];
const sha = (value: string) => createHash("sha256").update(value).digest("hex");

function root(): string {
  const path = mkdtempSync(join(tmpdir(), "qdevbot-safety-auth-"));
  roots.push(path);
  return path;
}

function authority(overrides: Partial<DesktopStationSafetyProviderAuthority> = {}): DesktopStationSafetyProviderAuthority {
  return {
    schemaVersion: "qdevbot.station-safety-authority/1",
    stationId: "qdst_lab",
    stationRevisionId: "revision-a",
    snapshotId: "snapshot-a",
    manifestSha256: sha("manifest"),
    stationYamlSha256: sha("yaml"),
    controlDescriptorSha256: sha("descriptor"),
    runtimeFingerprintHash: sha("runtime"),
    endpointIdentitySha256: sha("endpoint"),
    credentialRef: "station-cred-11111111-1111-4111-8111-111111111111",
    providerId: "lab.safe-provider",
    providerRevision: sha("provider"),
    providerImplementationSha256: sha("implementation"),
    driverSourceSha256s: [sha("driver")],
    healthReadbacks: [{ instrument: "dac", parameter: "voltage" }],
    identityQueries: [{ instrument: "dac", parameter: "IDN" }],
    finalReadbacks: [{ instrument: "dac", parameter: "voltage" }],
    preserveStateSupported: false,
    ...overrides,
  };
}

afterEach(() => {
  fsInterposition.afterRead = undefined;
  for (const path of roots.splice(0)) rmSync(path, { recursive: true, force: true });
});

describe("DesktopStationSafetyProviderAuthorizationService", () => {
  it("keeps the MAC key in trusted QDevBot config outside the Project and rejects Project self-authorization after restart", () => {
    const sandbox = root();
    const projectPath = join(sandbox, "project");
    const configDirectory = join(sandbox, "trusted-config");
    mkdirSync(join(projectPath, ".qdevbot"), { recursive: true, mode: 0o700 });
    const exact = authority();
    const trusted = new DesktopStationSafetyProviderAuthorizationService({
      configDirectory,
      projectPath,
    });
    const issued = trusted.issue({
      authority: exact,
      manualEvidenceSha256: sha("physical-protocol-report"),
      confirmed: true,
      confirmedAt: "2026-07-30T00:00:00.000Z",
    });
    const expectedKeyPath = join(configDirectory, "station-safety", ".station-safety-host-key");
    const expectedRecordPath = join(
      projectPath,
      ".qdevbot",
      "station-safety-authorizations",
      "authorizations",
      `${issued.authorization.authoritySha256}.json`,
    );

    expectPrivateMode(join(configDirectory, "station-safety"), 0o700, false);
    expectPrivateMode(expectedKeyPath, 0o600, false);
    expectPrivateMode(expectedRecordPath, 0o600, false);
    expect(readFileSync(expectedRecordPath, "utf8")).not.toContain(readFileSync(expectedKeyPath, "utf8").trim());
    expect(() => new DesktopStationSafetyProviderAuthorizationService({
      configDirectory: join(projectPath, ".qdevbot", "attacker-config"),
      projectPath,
    })).toThrow(/trusted.*config.*outside.*Project|Project.*cannot.*(?:key|authoriz)/i);

    const attackerStorage = join(projectPath, ".qdevbot", "attacker-self-authorized");
    const attacker = new DesktopStationSafetyProviderAuthorizationService(attackerStorage);
    const forged = attacker.issue({
      authority: exact,
      manualEvidenceSha256: sha("forged-project-report"),
      confirmed: true,
      confirmedAt: "2026-07-30T00:00:01.000Z",
    });
    expect(trusted.verify(exact, forged.authorization, forged.receipt)).toBe(false);

    const restarted = new DesktopStationSafetyProviderAuthorizationService({
      configDirectory,
      projectPath,
    });
    expect(restarted.find(exact)).toEqual(issued);
    expect(restarted.verify(exact, issued.authorization, issued.receipt)).toBe(true);
    expectPrivateMode(expectedKeyPath, 0o600, false);
  });

  it("persists a private host-MAC receipt and verifies it after restart", () => {
    const storagePath = root();
    const first = new DesktopStationSafetyProviderAuthorizationService(storagePath);
    const exact = authority();
    const issued = first.issue({
      authority: exact,
      manualEvidenceSha256: sha("physical-protocol-report"),
      confirmed: true,
      confirmedAt: "2026-07-29T20:00:00.000Z",
    });

    expect(first.verify(exact, issued.authorization, issued.receipt)).toBe(true);
    const restarted = new DesktopStationSafetyProviderAuthorizationService(storagePath);
    expect(restarted.find(exact)).toEqual(issued);
    expect(restarted.find({
      ...exact,
      snapshotId: "snapshot-after-restart",
      manifestSha256: sha("new-snapshot-manifest"),
      runtimeFingerprintHash: sha("new-managed-runtime"),
      endpointIdentitySha256: sha("new-local-port"),
    })).toEqual(issued);
    expectPrivateMode(join(storagePath, ".station-safety-host-key"), 0o600, false);
    expectPrivateMode(join(storagePath, "authorizations", `${issued.authorization.authoritySha256}.json`), 0o600, false);
    expect(readFileSync(join(storagePath, "authorizations", `${issued.authorization.authoritySha256}.json`), "utf8"))
      .not.toContain("Bearer");
  });

  it("requires literal true confirmation and never persists rejected authorization", () => {
    const storagePath = root();
    const service = new DesktopStationSafetyProviderAuthorizationService(storagePath);
    for (const confirmed of [false, "true", 1, {}, null]) {
      expect(() => service.issue({
        authority: authority(),
        manualEvidenceSha256: sha("evidence"),
        confirmed: confirmed as true,
      })).toThrow(/literal true/i);
    }
    expect(service.find(authority())).toBeNull();
  });

  it("reuses acceptance across runtime snapshots but rejects cross-revision and record tampering", () => {
    const service = new DesktopStationSafetyProviderAuthorizationService(root());
    const exact = authority();
    const issued = service.issue({ authority: exact, manualEvidenceSha256: sha("evidence"), confirmed: true });
    expect(service.verify({ ...exact, stationRevisionId: "revision-b" }, issued.authorization, issued.receipt)).toBe(false);
    expect(service.verify({
      ...exact,
      snapshotId: "snapshot-b",
      manifestSha256: sha("manifest-b"),
      runtimeFingerprintHash: sha("runtime-b"),
      endpointIdentitySha256: sha("endpoint-b"),
    }, issued.authorization, issued.receipt)).toBe(true);
    expect(service.verify(exact, { ...issued.authorization, manualEvidenceSha256: sha("other") }, issued.receipt)).toBe(false);
    expect(service.verify(exact, issued.authorization, { ...issued.receipt, recordMac: sha("forged") })).toBe(false);
  });

  it("rejects cross-storage replay and unknown authorization or receipt fields", () => {
    const first = new DesktopStationSafetyProviderAuthorizationService(root());
    const second = new DesktopStationSafetyProviderAuthorizationService(root());
    const exact = authority();
    const issued = first.issue({ authority: exact, manualEvidenceSha256: sha("evidence"), confirmed: true });

    expect(second.verify(exact, issued.authorization, issued.receipt)).toBe(false);
    expect(first.verify(
      exact,
      { ...issued.authorization, unexpected: true } as typeof issued.authorization,
      issued.receipt,
    )).toBe(false);
    expect(first.verify(
      exact,
      issued.authorization,
      { ...issued.receipt, unexpected: true } as typeof issued.receipt,
    )).toBe(false);
  });

  it("fails closed on symlink, hardlink, weak-permission, and corrupt authorization records", () => {
    const storagePath = root();
    const service = new DesktopStationSafetyProviderAuthorizationService(storagePath);
    const exact = authority();
    const issued = service.issue({ authority: exact, manualEvidenceSha256: sha("evidence"), confirmed: true });
    const path = join(storagePath, "authorizations", `${issued.authorization.authoritySha256}.json`);
    const outside = join(storagePath, "outside.json");
    writeFileSync(outside, readFileSync(path));

    rmSync(path);
    if (symlinksAllowed(storagePath)) {
      symlinkSync(outside, path);
      expect(() => service.find(exact)).toThrow(/symbolic link/i);
      rmSync(path);
    } else {
      expectSymlinkPlantingRefused(outside, path);
    }

    linkSync(outside, path);
    expect(() => service.find(exact)).toThrow(/private regular file/i);

    rmSync(path);
    writeFileSync(path, readFileSync(outside), { mode: 0o600 });
    restorePrivateMode(path, 0o600);
    makePrivateModeAccessibleToOthers(path, 0o644);
    expect(() => service.find(exact)).toThrow(/permissions/i);

    restorePrivateMode(path, 0o600);
    writeFileSync(path, "{broken\n");
    expect(() => service.find(exact)).toThrow(/invalid/i);
  });

  it("requires current-user 0700 storage directories and exact 0600 records on every operation", () => {
    const storagePath = root();
    const service = new DesktopStationSafetyProviderAuthorizationService(storagePath);
    const exact = authority();
    const issued = service.issue({ authority: exact, manualEvidenceSha256: sha("evidence"), confirmed: true });
    const path = join(storagePath, "authorizations", `${issued.authorization.authoritySha256}.json`);

    makePrivateModeAccessibleToOthers(path, 0o400);
    expect(() => service.find(exact)).toThrow(/0600|permissions/i);

    restorePrivateMode(path, 0o600);
    makePrivateModeAccessibleToOthers(join(storagePath, "authorizations"), 0o750);
    expect(() => service.find(exact)).toThrow(/0700|private directory/i);
    expect(() => service.issue({
      authority: authority({ snapshotId: "snapshot-b" }),
      manualEvidenceSha256: sha("evidence-b"),
      confirmed: true,
    })).toThrow(/0700|private directory/i);
  });

  it("rejects an authorization path inode replacement after reading the opened descriptor", () => {
    const storagePath = root();
    const service = new DesktopStationSafetyProviderAuthorizationService(storagePath);
    const exact = authority();
    const issued = service.issue({ authority: exact, manualEvidenceSha256: sha("evidence"), confirmed: true });
    const path = join(storagePath, "authorizations", `${issued.authorization.authoritySha256}.json`);
    const displaced = join(storagePath, "displaced.json");
    const original = readFileSync(path, "utf8");
    fsInterposition.afterRead = () => {
      renameSync(path, displaced);
      writeFileSync(path, original, { encoding: "utf8", mode: 0o600 });
    };

    expect(() => service.find(exact)).toThrow(/changed/i);
  });
});
