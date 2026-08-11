import { parse } from "yaml";
import { execFileSync } from "node:child_process";
import { homedir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  DesktopStationYamlBuilderService,
  type DesktopStationValueV1,
} from "../../src/desktop/station-yaml-builder-service.js";
import * as stationYamlBuilderModule from "../../src/desktop/station-yaml-builder-service.js";
import { DesktopStationDraftService } from "../../src/desktop/station-draft-service.js";

const SOURCE_DRIVER_ID = "a".repeat(64);
const METER_DRIVER_ID = "b".repeat(64);

function stringValue(value: string): DesktopStationValueV1 {
  return { kind: "string", value };
}

function numberValue(value: number): DesktopStationValueV1 {
  return { kind: "number", value };
}

function createService(): DesktopStationYamlBuilderService {
  return new DesktopStationYamlBuilderService((driverRevisionId) => {
    if (driverRevisionId === SOURCE_DRIVER_ID) return {
      driverRevisionId,
      capabilityRevisionId: "c".repeat(64),
      moduleName: "lab.drivers",
      className: "Source",
      allowedInitKeys: ["channels", "mode", "label", "nested", "gain", "now"],
      requiredInitKeys: [],
      allowsAddress: true,
      requiresAddress: false,
      allowsPort: true,
      requiresPort: false,
      allowedParameterPaths: ["voltage", "current"],
      reservedAliasNames: ["close", "snapshot"],
      capabilityEvidence: "reviewed-static",
      runtimeVerified: false,
    };
    if (driverRevisionId === METER_DRIVER_ID) return {
      driverRevisionId,
      capabilityRevisionId: "d".repeat(64),
      moduleName: "lab",
      className: "Meter",
      allowedInitKeys: [],
      requiredInitKeys: [],
      allowsAddress: false,
      requiresAddress: false,
      allowsPort: false,
      requiresPort: false,
      allowedParameterPaths: ["reading"],
      reservedAliasNames: [],
      capabilityEvidence: "reviewed-static",
      runtimeVerified: false,
    };
    throw new Error(`Unknown immutable driver revision: ${driverRevisionId}`);
  });
}

describe("DesktopStationYamlBuilderService", () => {
  const service = createService();

  it("derives driver types and renders deterministic canonical QCoDeS YAML", () => {
    const preview = service.preview({
      schemaVersion: "qdevbot.station-yaml-builder/1",
      instruments: [
        {
          name: "source_b",
          driverRevisionId: SOURCE_DRIVER_ID,
          port: 5025,
          address: "TCPIP::192.0.2.10::INSTR",
          init: [
            { name: "channels", value: { kind: "list", items: [numberValue(2), numberValue(1)] } },
            { name: "mode", value: stringValue("voltage") },
          ],
          parameters: [
            { path: "voltage", unit: "V", label: "Gate voltage", limits: [-1, 1], step: 0.01 },
          ],
        },
        { name: "source_a", driverRevisionId: SOURCE_DRIVER_ID, init: [], parameters: [] },
      ],
    });

    expect(preview.stationYamlSha256).toMatch(/^[a-f0-9]{64}$/);
    expect(preview.normalizedModelSha256).toMatch(/^[a-f0-9]{64}$/);
    expect(preview.instruments).toEqual([
      { name: "source_a", driverRevisionId: SOURCE_DRIVER_ID, driverType: "lab.drivers.Source" },
      { name: "source_b", driverRevisionId: SOURCE_DRIVER_ID, driverType: "lab.drivers.Source" },
    ]);
    expect(preview.stationYaml.indexOf("source_a:")).toBeLessThan(preview.stationYaml.indexOf("source_b:"));
    expect(preview.stationYaml).not.toMatch(/initial_value|!!|&\w|\*\w/);
    expect(parse(preview.stationYaml)).toEqual({
      instruments: {
        source_a: { type: "lab.drivers.Source" },
        source_b: {
          type: "lab.drivers.Source",
          address: "TCPIP::192.0.2.10::INSTR",
          port: 5025,
          init: { channels: [2, 1], mode: "voltage" },
          parameters: {
            voltage: { label: "Gate voltage", unit: "V", step: 0.01, limits: [-1, 1] },
          },
        },
      },
    });

    const reordered = service.preview({
      ...serviceInput(),
      instruments: [...serviceInput().instruments].reverse().map((instrument) => ({
        ...instrument,
        init: [...instrument.init].reverse(),
      })),
    });
    expect(reordered).toEqual(service.preview(serviceInput()));
  });

  it("rejects unknown fields, duplicate keys, reserved names, and caller-supplied driver types", () => {
    expect(() => service.preview({ schemaVersion: "qdevbot.station-yaml-builder/1", instruments: [] })).toThrow(/at least one instrument/i);
    expect(() => service.preview({
      schemaVersion: "qdevbot.station-yaml-builder/1",
      instruments: [
        instrument("source", SOURCE_DRIVER_ID),
        instrument("source", METER_DRIVER_ID),
      ],
    })).toThrow(/duplicate instrument/i);
    expect(() => service.preview({
      schemaVersion: "qdevbot.station-yaml-builder/1",
      instruments: [{ ...instrument("source", SOURCE_DRIVER_ID), driverType: "attacker.Driver" } as never],
    })).toThrow(/instrument contains an unknown field/i);
    expect(() => service.preview({
      schemaVersion: "qdevbot.station-yaml-builder/1",
      instruments: [instrument("bad-name", SOURCE_DRIVER_ID)],
    })).toThrow(/instrument name/i);
    expect(() => service.preview({
      schemaVersion: "qdevbot.station-yaml-builder/1",
      instruments: [instrument("config", SOURCE_DRIVER_ID)],
    })).toThrow(/QCoDeS Station API/i);
    expect(() => service.preview({
      schemaVersion: "qdevbot.station-yaml-builder/1",
      instruments: [instrument("source", "c".repeat(64))],
    })).toThrow(/unknown immutable driver revision/i);
    expect(() => service.preview({
      schemaVersion: "qdevbot.station-yaml-builder/1",
      instruments: [{
        ...instrument("source", SOURCE_DRIVER_ID),
        init: [
          { name: "mode", value: stringValue("one") },
          { name: "mode", value: stringValue("two") },
        ],
      }],
    })).toThrow(/duplicate init key/i);
  });

  it("recursively rejects prototype, credential, and non-finite material without YAML object injection", () => {
    expect(() => service.preview(modelWithInit({
      kind: "map",
      entries: [{ key: "api_key", value: stringValue("secret") }],
    }))).toThrow(/credential/i);
    expect(() => service.preview(modelWithInit({
      kind: "map",
      entries: [{ key: "__proto__", value: stringValue("polluted") }],
    }))).toThrow(/forbidden map key/i);
    expect(() => service.preview(modelWithInit(numberValue(Number.POSITIVE_INFINITY)))).toThrow(/finite/i);
    expect(() => service.preview(modelWithInit({ kind: "date", value: "2026-07-29" } as never))).toThrow(/unknown Station value field|kind/i);
    expect(() => service.preview({
      schemaVersion: "qdevbot.station-yaml-builder/1",
      instruments: [{ ...instrument("source", SOURCE_DRIVER_ID), address: "tcp://user:secret@example.invalid/device" }],
    })).toThrow(/credentials/i);
    expect(() => service.preview({
      schemaVersion: "qdevbot.station-yaml-builder/1",
      instruments: [{ ...instrument("source", SOURCE_DRIVER_ID), init: [{ name: "name", value: stringValue("override") }] }],
    })).toThrow(/init\.name/i);

    const tagged = service.preview(modelWithInit(stringValue("!!python/object:unsafe")));
    expect(parse(tagged.stationYaml).instruments.source.init.nested).toBe("!!python/object:unsafe");
    expect(tagged.stationYaml).toContain('nested: "!!python/object:unsafe"');
  });

  it("quotes every string so YAML 1.1-style scalars remain strings", () => {
    const pythonPath = join(homedir(), "anaconda3", "envs", "instrMCPdev", "bin", "python");
    const inspectWithQcodes = [
      "import json, sys",
      "from qcodes import Station",
      "station = Station(default=False)",
      "station.load_config(sys.stdin.read())",
      "value = station.config['instruments']['source']['init']['nested']",
      "print(json.dumps({'type': type(value).__name__, 'value': value}))",
    ].join("\n");
    for (const ambiguous of ["yes", "on", "null", "2026-07-29", "1e3", "~"]) {
      const preview = service.preview(modelWithInit(stringValue(ambiguous)));
      expect(parse(preview.stationYaml).instruments.source.init.nested).toBe(ambiguous);
      expect(preview.stationYaml).toContain(`nested: ${JSON.stringify(ambiguous)}`);
      expect(JSON.parse(execFileSync(pythonPath, ["-I", "-B", "-c", inspectWithQcodes], {
        encoding: "utf8",
        input: preview.stationYaml,
      }))).toEqual({ type: "str", value: ambiguous });
    }
  });

  it("produces YAML accepted by the selected real QCoDeS schema without loading the driver", async () => {
    const preview = service.preview(modelWithInit(stringValue("yes")));
    const validation = await new DesktopStationDraftService().validate({
      name: "Structured Station",
      stationYaml: preview.stationYaml,
    });

    expect(validation).toMatchObject({
      importable: true,
      controlReady: false,
      controlReadiness: "missing-safety",
      userDriverCodeExecuted: false,
      source: {
        qcodesVersion: "0.56.0",
        qcodesSchemaHash: "0fc50cbed417a036c0759ec5c698b80257a18aec6a4aa3bebbc60e0505296364",
      },
    });
    expect(validation.instruments).toEqual([{
      name: "source",
      driverType: "lab.drivers.Source",
      driverImportStatus: "not-probed",
    }]);
  });

  it("enforces bound capabilities and the strict Desktop parameter subset", () => {
    expect(() => service.preview({
      schemaVersion: "qdevbot.station-yaml-builder/1",
      instruments: [{ ...instrument("source", SOURCE_DRIVER_ID), init: [{ name: "unknown", value: numberValue(1) }] }],
    })).toThrow(/not present in the bound capability/i);
    expect(() => service.preview({
      schemaVersion: "qdevbot.station-yaml-builder/1",
      instruments: [{ ...instrument("source", SOURCE_DRIVER_ID), parameters: [{ path: "voltage", monitor: true } as never] }],
    })).toThrow(/parameter contains an unknown field/i);
    expect(() => service.preview({
      schemaVersion: "qdevbot.station-yaml-builder/1",
      instruments: [{ ...instrument("source", SOURCE_DRIVER_ID), enable_forced_reconnect: true } as never],
    })).toThrow(/instrument contains an unknown field/i);
    expect(() => service.preview({
      schemaVersion: "qdevbot.station-yaml-builder/1",
      instruments: [{ ...instrument("source", SOURCE_DRIVER_ID), parameters: [{ path: "unknown", unit: "V" }] }],
    })).toThrow(/not present in the bound capability/i);
    expect(() => service.preview({
      schemaVersion: "qdevbot.station-yaml-builder/1",
      instruments: [{ ...instrument("source", SOURCE_DRIVER_ID), parameters: [{ path: "voltage", limits: "-1,1" } as never] }],
    })).toThrow(/limits/i);
    expect(() => service.preview({
      schemaVersion: "qdevbot.station-yaml-builder/1",
      instruments: [{ ...instrument("source", SOURCE_DRIVER_ID), parameters: [{ path: "voltage", limits: [1, -1] }] }],
    })).toThrow(/lower than upper/i);
    expect(() => service.preview({
      schemaVersion: "qdevbot.station-yaml-builder/1",
      instruments: [{ ...instrument("source", SOURCE_DRIVER_ID), parameters: [{ path: "voltage", alias: "close" }] }],
    })).toThrow(/alias collides/i);
  });

  it("normalizes negative zero and rejects duplicate address or port sources", () => {
    const normalized = service.preview(modelWithInit(numberValue(-0)));
    expect(parse(normalized.stationYaml).instruments.source.init.nested).toBe(0);
    expect(normalized.stationYaml).not.toContain("-0");
    expect(() => service.preview({
      schemaVersion: "qdevbot.station-yaml-builder/1",
      instruments: [{
        ...instrument("source", SOURCE_DRIVER_ID),
        address: "TCPIP::192.0.2.10::INSTR",
        init: [{ name: "address", value: stringValue("other") }],
      }],
    })).toThrow(/init\.address is forbidden/i);
  });

  it("enforces required constructor inputs and Station-owned address and port capabilities", () => {
    const constrained = new DesktopStationYamlBuilderService((driverRevisionId) => ({
      driverRevisionId,
      capabilityRevisionId: "e".repeat(64),
      moduleName: "constrained_driver",
      className: "ConstrainedDriver",
      allowedInitKeys: ["mode"],
      requiredInitKeys: ["mode"],
      allowsAddress: true,
      requiresAddress: true,
      allowsPort: false,
      requiresPort: false,
      allowedParameterPaths: [],
      reservedAliasNames: [],
      capabilityEvidence: "reviewed-static",
      runtimeVerified: false,
    }));
    const base = instrument("source", SOURCE_DRIVER_ID);
    expect(() => constrained.preview({
      schemaVersion: "qdevbot.station-yaml-builder/1",
      instruments: [base],
    })).toThrow(/missing a required init argument/i);
    expect(() => constrained.preview({
      schemaVersion: "qdevbot.station-yaml-builder/1",
      instruments: [{ ...base, init: [{ name: "mode", value: stringValue("voltage") }] }],
    })).toThrow(/missing its required address/i);
    expect(() => constrained.preview({
      schemaVersion: "qdevbot.station-yaml-builder/1",
      instruments: [{
        ...base,
        address: "TCPIP::192.0.2.20::INSTR",
        port: 5025,
        init: [{ name: "mode", value: stringValue("voltage") }],
      }],
    })).toThrow(/does not explicitly support a port/i);
    const preview = constrained.preview({
      schemaVersion: "qdevbot.station-yaml-builder/1",
      instruments: [{
        ...base,
        address: "TCPIP::192.0.2.20::INSTR",
        init: [{ name: "mode", value: stringValue("voltage") }],
      }],
    });
    expect(parse(preview.stationYaml).instruments.source).toMatchObject({
      address: "TCPIP::192.0.2.20::INSTR",
      init: { mode: "voltage" },
    });
  });

  it("rejects malformed constructor bindings and different revisions sharing a Python module", () => {
    const malformed = new DesktopStationYamlBuilderService((driverRevisionId) => ({
      driverRevisionId,
      capabilityRevisionId: "f".repeat(64),
      moduleName: "unsafe_driver",
      className: "UnsafeDriver",
      allowedInitKeys: ["address"],
      requiredInitKeys: [],
      allowsAddress: false,
      requiresAddress: false,
      allowsPort: false,
      requiresPort: false,
      allowedParameterPaths: [],
      reservedAliasNames: [],
      capabilityEvidence: "reviewed-static",
      runtimeVerified: false,
    }));
    expect(() => malformed.preview({
      schemaVersion: "qdevbot.station-yaml-builder/1",
      instruments: [instrument("unsafe", SOURCE_DRIVER_ID)],
    })).toThrow(/Station-owned fields/i);

    const colliding = new DesktopStationYamlBuilderService((driverRevisionId) => ({
      driverRevisionId,
      capabilityRevisionId: driverRevisionId === SOURCE_DRIVER_ID ? "1".repeat(64) : "2".repeat(64),
      moduleName: "shared_module",
      className: driverRevisionId === SOURCE_DRIVER_ID ? "Source" : "Meter",
      allowedInitKeys: [],
      requiredInitKeys: [],
      allowsAddress: false,
      requiresAddress: false,
      allowsPort: false,
      requiresPort: false,
      allowedParameterPaths: [],
      reservedAliasNames: [],
      capabilityEvidence: "reviewed-static",
      runtimeVerified: false,
    }));
    expect(() => colliding.preview({
      schemaVersion: "qdevbot.station-yaml-builder/1",
      instruments: [instrument("source", SOURCE_DRIVER_ID), instrument("meter", METER_DRIVER_ID)],
    })).toThrow(/same Python module name/i);
  });

  it("allows reviewed installed-package classes from the same immutable module source", () => {
    const sharedModuleSource = "a".repeat(64);
    const builder = new DesktopStationYamlBuilderService((driverRevisionId) => ({
      driverRevisionId,
      capabilityRevisionId: driverRevisionId === SOURCE_DRIVER_ID ? "1".repeat(64) : "2".repeat(64),
      moduleName: "qcodes.instrument_drivers.mock_instruments",
      moduleSourceSha256: sharedModuleSource,
      className: driverRevisionId === SOURCE_DRIVER_ID ? "MockDAC" : "MockParabola",
      allowedInitKeys: [],
      requiredInitKeys: [],
      allowsAddress: false,
      requiresAddress: false,
      allowsPort: false,
      requiresPort: false,
      allowedParameterPaths: [],
      reservedAliasNames: [],
      capabilityEvidence: "reviewed-runtime-observation",
      runtimeVerified: false,
    }));

    expect(builder.preview({
      schemaVersion: "qdevbot.station-yaml-builder/1",
      instruments: [instrument("dac", SOURCE_DRIVER_ID), instrument("parabola", METER_DRIVER_ID)],
    }).driverBindings).toHaveLength(2);
  });

  it("resolves each immutable driver and capability revision once per preview", () => {
    let calls = 0;
    const racing = new DesktopStationYamlBuilderService((driverRevisionId) => {
      calls += 1;
      return {
        driverRevisionId,
        capabilityRevisionId: "e".repeat(64),
        moduleName: "lab",
        className: calls === 1 ? "Stable" : "Raced",
        allowedInitKeys: [],
        requiredInitKeys: [],
        allowsAddress: false,
        requiresAddress: false,
        allowsPort: false,
        requiresPort: false,
        allowedParameterPaths: [],
        reservedAliasNames: [],
        capabilityEvidence: "reviewed-static",
        runtimeVerified: false,
      };
    });
    const preview = racing.preview({
      schemaVersion: "qdevbot.station-yaml-builder/1",
      instruments: [instrument("first", SOURCE_DRIVER_ID), instrument("second", SOURCE_DRIVER_ID)],
    });

    expect(calls).toBe(1);
    expect(preview.instruments.map((entry) => entry.driverType)).toEqual(["lab.Stable", "lab.Stable"]);
    expect(preview.driverBindings).toHaveLength(1);
    expect(preview.driverBindings[0]?.capabilityRevisionId).toBe("e".repeat(64));
  });

  it("rejects auth variants without echoing submitted secret values and applies a global pre-render budget", () => {
    const secret = "sensitive-value-that-must-not-appear";
    for (const model of [
      modelWithInit({ kind: "map", entries: [{ key: "auth", value: stringValue(secret) }] }),
      modelWithInit({ kind: "map", entries: [{ key: "access_key", value: stringValue(secret) }] }),
      modelWithInit({ kind: "map", entries: [{ key: "authToken", value: stringValue(secret) }] }),
      modelWithInit({ kind: "map", entries: [{ key: "accessKeyId", value: stringValue(secret) }] }),
      modelWithInit({ kind: "map", entries: [{ key: "clientSecret", value: stringValue(secret) }] }),
      { ...modelWithInit(stringValue("safe")), instruments: [{
        ...instrument("source", SOURCE_DRIVER_ID),
        address: `https://example.invalid/device?auth=${secret}`,
      }] },
      { ...modelWithInit(stringValue("safe")), instruments: [{
        ...instrument("source", SOURCE_DRIVER_ID),
        address: `https://example.invalid/device?authToken=${secret}`,
      }] },
      { ...modelWithInit(stringValue("safe")), instruments: [{
        ...instrument("source", SOURCE_DRIVER_ID),
        address: `https://example.invalid/device?accessKeyId=${secret}`,
      }] },
      { ...modelWithInit(stringValue("safe")), instruments: [{
        ...instrument("source", SOURCE_DRIVER_ID),
        address: `https://example.invalid/device?clientSecret=${secret}`,
      }] },
      modelWithInit({ kind: secret } as never),
    ]) {
      try {
        service.preview(model);
        throw new Error("Expected Station secret material to be rejected.");
      } catch (error) {
        expect(String(error)).not.toContain(secret);
      }
    }

    const oversized = {
      schemaVersion: "qdevbot.station-yaml-builder/1" as const,
      instruments: [{
        ...instrument("source", SOURCE_DRIVER_ID),
        parameters: Array.from({ length: 40 }, () => ({ path: "voltage", unit: "x".repeat(4_000) })),
      }],
    };
    expect(() => service.preview(oversized)).toThrow(/global text budget/i);
  });

  it("builds a safe driver-unbound import template from QCoDeS-validated plain config", () => {
    const buildStationImportTemplate = (stationYamlBuilderModule as unknown as {
      buildStationImportTemplate(config: unknown): any;
    }).buildStationImportTemplate;
    const result = buildStationImportTemplate({
      instruments: {
        source: {
          type: "simple_driver.Source",
          address: "TCPIP::192.0.2.20::INSTR",
          port: 5025,
          init: {
            gain: 2,
            mode: "voltage",
            channels: [1, 2],
            nested: { enabled: false },
          },
          parameters: {
            voltage: {
              alias: "gate_voltage",
              label: "Gate voltage",
              unit: "V",
              limits: [-1, 1],
              inter_delay: 0.01,
              post_delay: 0.02,
              offset: 0,
              scale: 1,
              step: 0.001,
            },
          },
        },
      },
    });

    expect(result.template).toEqual({
      schemaVersion: "qdevbot.station-import-template/1",
      instruments: [{
        name: "source",
        driverType: "simple_driver.Source",
        address: "TCPIP::192.0.2.20::INSTR",
        port: 5025,
        init: [
          { name: "channels", value: { kind: "list", items: [{ kind: "number", value: 1 }, { kind: "number", value: 2 }] } },
          { name: "gain", value: { kind: "number", value: 2 } },
          { name: "mode", value: { kind: "string", value: "voltage" } },
          { name: "nested", value: { kind: "map", entries: [{ key: "enabled", value: { kind: "boolean", value: false } }] } },
        ],
        parameters: [{
          path: "voltage",
          alias: "gate_voltage",
          label: "Gate voltage",
          unit: "V",
          limits: [-1, 1],
          interDelay: 0.01,
          postDelay: 0.02,
          offset: 0,
          scale: 1,
          step: 0.001,
        }],
      }],
    });
    expect(JSON.stringify(result.template)).not.toContain("driverRevisionId");
    expect(result.issues).toEqual([]);
  });

  it("omits a redundant matching QCoDeS init.name but rejects a mismatch", () => {
    const buildStationImportTemplate = (stationYamlBuilderModule as unknown as {
      buildStationImportTemplate(config: unknown): any;
    }).buildStationImportTemplate;
    expect(buildStationImportTemplate({
      instruments: { device: { type: "lab.device.Device", init: { name: "device", gain: 2 } } },
    })).toMatchObject({
      template: { instruments: [{ name: "device", init: [{ name: "gain", value: { kind: "number", value: 2 } }] }] },
      issues: [],
    });
    const mismatch = buildStationImportTemplate({
      instruments: { device: { type: "lab.device.Device", init: { name: "other" } } },
    });
    expect(mismatch.template).toBeNull();
    expect(mismatch.issues).toContainEqual(expect.objectContaining({ code: "IMPORT_INSTRUMENT_UNSUPPORTED" }));
  });

  it.each([
    [
      "initial_value",
      { parameters: { voltage: { initial_value: 0 } } },
      "IMPLICIT_STARTUP_WRITE",
      "$.stationYaml.instruments.source.parameters.voltage.initial_value",
    ],
    [
      "monitor true",
      { parameters: { voltage: { monitor: true } } },
      "IMPLICIT_MONITORING",
      "$.stationYaml.instruments.source.parameters.voltage.monitor",
    ],
    [
      "monitor false",
      { parameters: { voltage: { monitor: false } } },
      "IMPLICIT_MONITORING",
      "$.stationYaml.instruments.source.parameters.voltage.monitor",
    ],
    [
      "forced reconnect",
      { enable_forced_reconnect: true },
      "FORCED_RECONNECT_UNSUPPORTED",
      "$.stationYaml.instruments.source.enable_forced_reconnect",
    ],
    [
      "add_parameters",
      { add_parameters: { voltage: { source: "get_voltage" } } },
      "ADD_PARAMETERS_UNSUPPORTED",
      "$.stationYaml.instruments.source.add_parameters",
    ],
    [
      "unknown field",
      { metadata: { owner: "lab" } },
      "IMPORT_FIELD_UNSUPPORTED",
      "$.stationYaml.instruments.source.metadata",
    ],
    [
      "credential-like init",
      { init: { api_key: "must-not-be-stored" } },
      "IMPORT_CREDENTIAL_MATERIAL",
      "$.stationYaml.instruments.source.init.api_key",
    ],
    [
      "non-numeric limits",
      { parameters: { voltage: { limits: ["low", 1] } } },
      "IMPORT_LIMITS_UNSUPPORTED",
      "$.stationYaml.instruments.source.parameters.voltage.limits",
    ],
  ])("refuses an applicable import template for %s and returns an exact issue", (_label, unsafe, code, path) => {
    const buildStationImportTemplate = (stationYamlBuilderModule as unknown as {
      buildStationImportTemplate(config: unknown): any;
    }).buildStationImportTemplate;
    const result = buildStationImportTemplate({
      instruments: {
        source: {
          type: "simple_driver.Source",
          ...unsafe,
        },
      },
    });
    expect(result.template).toBeNull();
    expect(result.issues).toContainEqual(expect.objectContaining({ severity: "error", code, path }));
  });

  it("projects installed-package dotted types without inventing a source binding", () => {
    const buildStationImportTemplate = (stationYamlBuilderModule as unknown as {
      buildStationImportTemplate(config: unknown): any;
    }).buildStationImportTemplate;
    const result = buildStationImportTemplate({
      instruments: {
        dac: {
          type: "qcodes.instrument_drivers.mock_instruments.MockDAC",
          init: { num_channels: 1 },
        },
      },
    });
    expect(result).toMatchObject({
      template: {
        instruments: [{
          name: "dac",
          driverType: "qcodes.instrument_drivers.mock_instruments.MockDAC",
          init: [{ name: "num_channels", value: { kind: "number", value: 1 } }],
        }],
      },
      issues: [],
    });
  });

  it("fails closed on cyclic or globally oversized parsed import mappings", () => {
    const buildStationImportTemplate = (stationYamlBuilderModule as unknown as {
      buildStationImportTemplate(config: unknown): any;
    }).buildStationImportTemplate;
    const cyclicInit: Record<string, unknown> = {};
    cyclicInit.self = cyclicInit;
    const cyclic = buildStationImportTemplate({
      instruments: { source: { type: "simple_driver.Source", init: cyclicInit } },
    });
    expect(cyclic.template).toBeNull();
    expect(cyclic.issues).toContainEqual(expect.objectContaining({ code: "IMPORT_CONFIG_LIMIT", path: "$.stationYaml" }));

    const oversized = buildStationImportTemplate({
      instruments: { source: { type: "simple_driver.Source", init: { note: "x".repeat(128 * 1024 + 1) } } },
    });
    expect(oversized.template).toBeNull();
    expect(oversized.issues).toContainEqual(expect.objectContaining({ code: "IMPORT_CONFIG_LIMIT", path: "$.stationYaml" }));
  });
});

function instrument(name: string, driverRevisionId: string) {
  return { name, driverRevisionId, init: [], parameters: [] };
}

function modelWithInit(value: DesktopStationValueV1) {
  return {
    schemaVersion: "qdevbot.station-yaml-builder/1" as const,
    instruments: [{
      ...instrument("source", SOURCE_DRIVER_ID),
      init: [{ name: "nested", value }],
    }],
  };
}

function serviceInput() {
  return {
    schemaVersion: "qdevbot.station-yaml-builder/1" as const,
    instruments: [
      {
        ...instrument("z_source", SOURCE_DRIVER_ID),
        init: [
          { name: "mode", value: stringValue("voltage") },
          { name: "channels", value: { kind: "list" as const, items: [numberValue(1), numberValue(2)] } },
        ],
      },
      {
        ...instrument("a_meter", METER_DRIVER_ID),
        parameters: [{ path: "reading", unit: "V" }],
      },
    ],
  };
}
