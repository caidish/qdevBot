import { afterEach, describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import type { DesktopStationControlDescriptorV1 } from "../../src/desktop/contract.js";
import { DesktopStationDraftService, type DesktopStationReferencePolicy } from "../../src/desktop/station-draft-service.js";
import {
  BUNDLED_INSTRMCP_REF,
  BUNDLED_INSTRMCP_REVISION,
  BUNDLED_INSTRMCP_STATION_SHA256,
  BUNDLED_INSTRMCP_STATION_YAML,
} from "../../src/desktop/instrmcp-station-reference.js";

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function git(repositoryPath: string, ...args: string[]): string {
  return execFileSync("git", ["-C", repositoryPath, ...args], { encoding: "utf8" }).trim();
}

function createReferenceRepository(): {
  repositoryPath: string;
  policy: DesktopStationReferencePolicy;
} {
  const repositoryPath = mkdtempSync(join(tmpdir(), "qdevbot-instrmcp-reference-"));
  roots.push(repositoryPath);
  mkdirSync(join(repositoryPath, "config"), { recursive: true });
  writeFileSync(join(repositoryPath, "config", "station.yaml"), BUNDLED_INSTRMCP_STATION_YAML, "utf8");
  execFileSync("git", ["init", "-q", repositoryPath]);
  git(repositoryPath, "config", "user.name", "QDevBot Test");
  git(repositoryPath, "config", "user.email", "qdevbot@example.invalid");
  git(repositoryPath, "add", "config/station.yaml");
  git(repositoryPath, "commit", "-q", "-m", "audited station reference");
  const revision = git(repositoryPath, "rev-parse", "HEAD");
  git(repositoryPath, "update-ref", "refs/remotes/origin/main", revision);
  return {
    repositoryPath,
    policy: {
      repositoryRef: "origin/main",
      revision,
      stationExamplePath: "config/station.yaml",
      stationExampleHash: createHash("sha256").update(BUNDLED_INSTRMCP_STATION_YAML).digest("hex"),
      bundledYaml: BUNDLED_INSTRMCP_STATION_YAML,
    },
  };
}

const stationYaml = [
  "instruments:",
  "  source:",
  "    type: qcodes.instrument_drivers.mock_instruments.DummyInstrument",
  "    init:",
  "      gates: [voltage]",
  "",
].join("\n");

const descriptor: DesktopStationControlDescriptorV1 = {
  schemaVersion: "qdevbot.station-control/1",
  health: { readbacks: [{ instrument: "source", parameter: "voltage" }], identityQueries: [] },
  safetyProvider: {
    providerId: "test.reviewed-provider",
    providerRevision: "b".repeat(64),
    abortSummary: "Abort the test source",
    finalizationSummary: "Return the test source to its reviewed safe state",
    finalReadbacks: [{ instrument: "source", parameter: "voltage" }],
    preserveStateSupported: false,
  },
};

describe("DesktopStationDraftService", () => {
  it("resolves the selected Desktop Python at validation time", async () => {
    const selectedPython = join(homedir(), "anaconda3", "envs", "instrMCPdev", "bin", "python");
    let currentPython = join(homedir(), "missing-python");
    const service = new DesktopStationDraftService(
      () => currentPython,
      () => join(homedir(), "instrMCP"),
    );
    currentPython = selectedPython;

    const result = await service.validate({ name: "Selected runtime", stationYaml });

    expect(result).toMatchObject({ importable: true, source: { qcodesVersion: "0.56.0" } });
  });

  it("uses the audited instrMCP snapshot when the source checkout is unavailable", async () => {
    const selectedPython = join(homedir(), "anaconda3", "envs", "instrMCPdev", "bin", "python");
    const service = new DesktopStationDraftService(
      selectedPython,
      join(homedir(), "missing-instrmcp-checkout"),
    );

    const catalog = await service.catalog();

    expect(catalog.source).toMatchObject({
      sourceKind: "bundled-fallback",
      repositoryPath: "bundled:instrMCP",
      repositoryRef: BUNDLED_INSTRMCP_REF,
      revision: BUNDLED_INSTRMCP_REVISION,
      stationExamplePath: "config/station.yaml",
      stationExampleHash: BUNDLED_INSTRMCP_STATION_SHA256,
      fallbackReason: expect.stringMatching(/pinned local Git object/i),
      qcodesVersion: "0.56.0",
    });
    expect(catalog.canonicalExampleYaml).toContain("MockParabola");
    expect(catalog.canonicalExampleYaml).toContain("initial_value");
    expect(createHash("sha256").update(catalog.canonicalExampleYaml).digest("hex")).toBe(BUNDLED_INSTRMCP_STATION_SHA256);
    expect(catalog.safeStarterYaml).not.toContain("initial_value");
  });

  it("uses pinned Git-object bytes despite an ahead HEAD and dirty station worktree", async () => {
    const { repositoryPath, policy } = createReferenceRepository();
    writeFileSync(join(repositoryPath, "README.md"), "ahead\n", "utf8");
    git(repositoryPath, "add", "README.md");
    git(repositoryPath, "commit", "-q", "-m", "ahead work");
    writeFileSync(join(repositoryPath, "config", "station.yaml"), "instruments: {}\n# dirty and untrusted\n", "utf8");
    const catalog = await new DesktopStationDraftService(undefined, repositoryPath, undefined, policy).catalog();

    expect(git(repositoryPath, "rev-parse", "HEAD")).not.toBe(policy.revision);
    expect(git(repositoryPath, "status", "--short")).toContain("config/station.yaml");
    expect(catalog.source).toMatchObject({
      sourceKind: "pinned-git-ref",
      repositoryPath,
      repositoryRef: policy.repositoryRef,
      revision: policy.revision,
      stationExamplePath: "config/station.yaml",
      stationExampleHash: policy.stationExampleHash,
    });
    expect(catalog.source).not.toHaveProperty("fallbackReason");
    expect(catalog.canonicalExampleYaml).toBe(BUNDLED_INSTRMCP_STATION_YAML);
    expect(catalog.source.qcodesVersion).toBe("0.56.0");
    expect(catalog.source.qcodesSchemaHash).toMatch(/^[a-f0-9]{64}$/);
    expect(catalog.canonicalExampleYaml).toContain("initial_value");
    expect(catalog.safeStarterYaml).not.toContain("initial_value");
    expect(catalog.verifiedExampleDrivers).toContainEqual({
      instrumentName: "mock_parabola",
      type: "qcodes.instrument_drivers.mock_instruments.MockParabola",
    });
  });

  it("falls back when origin/main is stale or missing", async () => {
    const { repositoryPath, policy } = createReferenceRepository();
    writeFileSync(join(repositoryPath, "README.md"), "new remote revision\n", "utf8");
    git(repositoryPath, "add", "README.md");
    git(repositoryPath, "commit", "-q", "-m", "move remote ref");
    git(repositoryPath, "update-ref", "refs/remotes/origin/main", git(repositoryPath, "rev-parse", "HEAD"));

    const stale = await new DesktopStationDraftService(undefined, repositoryPath, undefined, policy).catalog();
    expect(stale.source.sourceKind).toBe("bundled-fallback");
    expect(stale.canonicalExampleYaml).toBe(policy.bundledYaml);

    git(repositoryPath, "update-ref", "-d", "refs/remotes/origin/main");
    const missing = await new DesktopStationDraftService(undefined, repositoryPath, undefined, policy).catalog();
    expect(missing.source.sourceKind).toBe("bundled-fallback");
  });

  it("falls back when a matching revision contains the wrong Station bytes", async () => {
    const { repositoryPath, policy } = createReferenceRepository();
    const bundledYaml = `${BUNDLED_INSTRMCP_STATION_YAML}\n# separately audited fallback\n`;
    const mismatchedPolicy = {
      ...policy,
      stationExampleHash: createHash("sha256").update(bundledYaml).digest("hex"),
      bundledYaml,
    };

    const catalog = await new DesktopStationDraftService(undefined, repositoryPath, undefined, mismatchedPolicy).catalog();
    expect(catalog.source.sourceKind).toBe("bundled-fallback");
    expect(catalog.canonicalExampleYaml).toBe(bundledYaml);
  });

  it("imports valid Station YAML without a descriptor as explicitly incomplete and executes no user driver code", async () => {
    const result = await new DesktopStationDraftService().validate({ name: "Imported lab", stationYaml });

    expect(result).toMatchObject({
      importable: true,
      controlReady: false,
      controlReadiness: "missing-safety",
      userDriverCodeExecuted: false,
    });
    expect(result.validatedHash).toMatch(/^[a-f0-9]{64}$/);
    expect(result.instruments).toEqual([{
      name: "source",
      driverType: "qcodes.instrument_drivers.mock_instruments.DummyInstrument",
      driverImportStatus: "not-probed",
    }]);
  });

  it("uses parsed QCoDeS content to reject invalid roots and every initial_value form", async () => {
    const service = new DesktopStationDraftService();
    const invalidRoot = await service.validate({ name: "Bad root", stationYaml: "name: invalid\ninstruments: {}\n" });
    const flowInitialValue = await service.validate({
      name: "Hidden write",
      stationYaml: [
        "instruments:",
        "  source:",
        "    type: qcodes.instrument_drivers.mock_instruments.DummyInstrument",
        "    init: {gates: [voltage]}",
        "    parameters: {voltage: {initial_value: 0}}",
        "",
      ].join("\n"),
    });

    expect(invalidRoot.importable).toBe(false);
    expect(invalidRoot.issues.map((issue) => issue.code)).toContain("QCODES_SCHEMA");
    expect(flowInitialValue.importable).toBe(false);
    expect(flowInitialValue.issues).toContainEqual(expect.objectContaining({ code: "IMPLICIT_STARTUP_WRITE" }));
  });

  it("rejects arbitrary action DSL fields and never trusts a provider declaration as control-ready", async () => {
    const service = new DesktopStationDraftService(
      undefined,
      undefined,
      (providerId, revision) => providerId === descriptor.safetyProvider.providerId
        && revision === descriptor.safetyProvider.providerRevision,
    );
    const legacyDsl = await service.validate({
      name: "Legacy unsafe draft",
      stationYaml,
      controlDescriptorJson: JSON.stringify({
        ...descriptor,
        outOfBand: true,
        method: "reset",
      }),
    });
    const reviewedProvider = await service.validate({
      name: "Provider known, driver pending",
      stationYaml,
      controlDescriptorJson: JSON.stringify(descriptor),
    });

    expect(legacyDsl.importable).toBe(false);
    expect(legacyDsl.issues.filter((issue) => issue.code === "CONTROL_UNKNOWN_FIELD")).toHaveLength(2);
    expect(reviewedProvider).toMatchObject({
      importable: true,
      controlReady: false,
      controlReadiness: "driver-unverified",
      userDriverCodeExecuted: false,
    });
  });

  it("rejects a validation-to-save race", async () => {
    const service = new DesktopStationDraftService();
    const validation = await service.validate({ name: "Stable draft", stationYaml });

    expect(() => service.parseValidatedControlDescriptor({
      name: "Stable draft",
      stationYaml: `${stationYaml}# changed\n`,
      validatedHash: validation.validatedHash!,
      instrumentNames: ["source"],
    })).toThrow(/changed after validation/i);
  });
});
