import { describe, expect, it } from "vitest";
import { homedir } from "node:os";
import { join } from "node:path";
import type { DesktopStationControlDescriptorV1 } from "../../src/desktop/contract.js";
import { DesktopStationDraftService } from "../../src/desktop/station-draft-service.js";
import { BUNDLED_INSTRMCP_REVISION } from "../../src/desktop/instrmcp-station-reference.js";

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
      repositoryPath: "bundled:instrMCP",
      revision: BUNDLED_INSTRMCP_REVISION,
      stationExamplePath: "bundled:instrMCP/config/station.yaml",
      qcodesVersion: "0.56.0",
    });
    expect(catalog.canonicalExampleYaml).toContain("MockParabola");
    expect(catalog.canonicalExampleYaml).toContain("initial_value");
    expect(catalog.safeStarterYaml).not.toContain("initial_value");
  });

  it("derives its safe starter and verified examples from the synced instrMCP example plus selected QCoDeS schema", async () => {
    const catalog = await new DesktopStationDraftService().catalog();

    expect(catalog.source.repositoryPath).toBe("/Users/andrewwayne/instrMCP");
    expect(catalog.source.revision).toMatch(/^[a-f0-9]{40}$/);
    expect(catalog.source.qcodesVersion).toBe("0.56.0");
    expect(catalog.source.qcodesSchemaHash).toMatch(/^[a-f0-9]{64}$/);
    expect(catalog.canonicalExampleYaml).toContain("initial_value");
    expect(catalog.safeStarterYaml).not.toContain("initial_value");
    expect(catalog.verifiedExampleDrivers).toContainEqual({
      instrumentName: "mock_parabola",
      type: "qcodes.instrument_drivers.mock_instruments.MockParabola",
    });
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
