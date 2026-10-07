import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createStationOnboardingTool } from "../src/tools/station-onboarding.js";

const tempRoots: string[] = [];

afterEach(() => {
  for (const root of tempRoots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function parseResult(value: Awaited<ReturnType<any>>): any {
  return JSON.parse(value.content[0].text);
}

async function call(tool: ReturnType<typeof createStationOnboardingTool>, input: Record<string, unknown>): Promise<any> {
  return parseResult(await (tool.execute as any)("test", input));
}

function fixture(options: Parameters<typeof createStationOnboardingTool>[0] = {}): {
  root: string;
  storageRoot: string;
  profilesRoot: string;
  sourceFile: string;
  tool: ReturnType<typeof createStationOnboardingTool>;
} {
  const root = mkdtempSync(join(tmpdir(), "qdevbot-station-onboarding-"));
  tempRoots.push(root);
  const storageRoot = join(root, "station-agent");
  const profilesRoot = join(root, "profiles");
  mkdirSync(profilesRoot, { recursive: true });
  const sourceFile = join(root, "sg384_hardware.py");
  writeFileSync(sourceFile, [
    "import pyvisa",
    "",
    "class SG384Hardware:",
    "    def connect(self):",
    "        raise NotImplementedError",
    "",
    "    def get_frequency(self):",
    "        raise NotImplementedError",
    "",
  ].join("\n"));
  return {
    root,
    storageRoot,
    profilesRoot,
    sourceFile,
    tool: createStationOnboardingTool({ storageRoot, instrmcpProfilesRoot: profilesRoot, ...options }),
  };
}

function writeSafeSg384Source(sourceFile: string): void {
  writeFileSync(sourceFile, [
    "import pyvisa",
    "",
    "class SG380Hardware:",
    "    def SetFreq(self, value):",
    "        self.sg_write('FREQ' + str(value))",
    "",
    "    def ReadFreq(self):",
    "        self.sg_write(\"FREQ?\")",
    "",
    "    def SetRFAmplitude(self, value):",
    "        self.sg_write('AMPR' + str(value))",
    "",
    "    def ReadRFAmp(self):",
    "        self.sg_write(\"AMPR?\")",
    "",
    "    def ON_RFOutput(self):",
    "        self.sg_write(\"ENBR 1\")",
    "",
    "    def OFF_RFOutput(self):",
    "        self.sg_write(\"ENBR 0\")",
    "",
    "    def ReadRFOutput(self):",
    "        self.sg_write(\"ENBR?\")",
    "",
    // No ENBL commands on purpose: the front BNC interlock is part of the
    // fixed safety template, so a lab source that never touches BNC must
    // still install.
  ].join("\n"));
}

function writeKcubeSource(sourceFile: string): void {
  writeFileSync(sourceFile, [
    "from pylablib.devices import Thorlabs",
    "",
    "class KcubeHardware:",
    "    def ConnectDevice(self, address):",
    "        self.stage = Thorlabs.KinesisMotor(address, scale='stage')",
    "",
    "    def readout(self):",
    "        return self.stage.get_position() * 1000",
    "",
    "    def Close(self):",
    "        self.stage.close()",
    "",
  ].join("\n"));
}

describe("station_onboard", () => {
  it("inspects legacy Python source without executing it", async () => {
    const { tool, sourceFile } = fixture();
    const inspected = await call(tool, { operation: "inspect_source", source_file: sourceFile });

    expect(inspected).toMatchObject({
      status: "inspected",
      sourceExecuted: false,
      classNames: ["SG384Hardware"],
      publicMethods: ["connect", "get_frequency"],
      imports: ["pyvisa"],
    });
    expect(inspected.sha256).toMatch(/^[a-f0-9]{64}$/);
  });

  it("installs a deterministic lazy read-only VISA identity adapter", async () => {
    const { tool, sourceFile, storageRoot } = fixture();
    const inspected = await call(tool, { operation: "inspect_source", source_file: sourceFile });
    const installed = await call(tool, {
      operation: "install_readonly_visa_identity",
      instrument_name: "sg384",
      device_role: "rf_signal_generator",
      address: "TCPIP0::192.168.2.17::inst0::INSTR",
      expected_identity: "Stanford Research Systems,SG384,s/n003862,ver1.25.26",
      source_file: sourceFile,
      source_sha256: inspected.sha256,
    });

    expect(installed).toMatchObject({
      status: "installed",
      sourceExecuted: false,
      hardwareContacted: false,
      restartRequired: true,
    });
    const adapter = readFileSync(join(storageRoot, "adapters", "sg384.py"), "utf8");
    expect(adapter).toContain('resource.query("*IDN?")');
    expect(adapter).toContain("set_cmd=False");
    expect(adapter).toContain("snapshot_get=False");
    expect(adapter).not.toContain("resource.write(");
    expect(adapter).not.toContain("set_frequency");

    const manifest = JSON.parse(readFileSync(join(storageRoot, "manifest.json"), "utf8"));
    expect(manifest.instruments).toHaveLength(1);
    expect(manifest.instruments[0]).toMatchObject({
      name: "sg384",
      kind: "readonly-visa-identity",
      address: "TCPIP0::192.168.2.17::inst0::INSTR",
    });
    const startup = readFileSync(join(storageRoot, "startup.py"), "utf8");
    expect(startup).toContain("def _load_managed_station():");
    expect(startup).toContain("globals().update(_qdevbot_instruments)");
  });

  it("installs reviewed SG384 frequency, RF power, and output readbacks without setters", async () => {
    const { tool, sourceFile, storageRoot } = fixture();
    writeFileSync(sourceFile, [
      "import pyvisa",
      "",
      "class SG380Hardware:",
      "    def ReadFreq(self):",
      "        self.sg_write(\"FREQ?\")",
      "",
      "    def ReadRFAmp(self):",
      "        self.sg_write(\"AMPR?\")",
      "",
      "    def ReadRFOutput(self):",
      "        self.sg_write(\"ENBR?\")",
      "",
    ].join("\n"));
    const inspected = await call(tool, { operation: "inspect_source", source_file: sourceFile });
    const installed = await call(tool, {
      operation: "install_sg384_readonly_controls",
      instrument_name: "sg384",
      device_role: "rf_signal_generator",
      address: "TCPIP0::192.168.2.17::inst0::INSTR",
      expected_identity: "Stanford Research Systems,SG384,s/n003862,ver1.25.26",
      source_file: sourceFile,
      source_sha256: inspected.sha256,
    });

    expect(installed).toMatchObject({
      status: "installed",
      sourceExecuted: false,
      hardwareContacted: false,
      capabilities: ["live_identity", "frequency", "rf_power", "rf_output_enabled"],
      writableParameters: [],
    });
    const adapter = readFileSync(join(storageRoot, "adapters", "sg384.py"), "utf8");
    expect(adapter).toContain('self._read_float("FREQ?", "frequency")');
    expect(adapter).toContain('self._read_float("AMPR?", "RF power")');
    expect(adapter).toContain('self._query("ENBR?")');
    expect(adapter).toContain("snapshot_get=False");
    expect(adapter).toContain("set_cmd=False");
    expect(adapter).not.toContain("resource.write(");
    expect(adapter).not.toContain("set_frequency");
    expect(adapter).not.toContain("set_rf_power");
    expect(adapter).not.toContain("set_rf_output");

    const manifest = JSON.parse(readFileSync(join(storageRoot, "manifest.json"), "utf8"));
    expect(manifest.instruments[0]).toMatchObject({
      name: "sg384",
      kind: "sg384-readonly-controls",
      address: "TCPIP0::192.168.2.17::inst0::INSTR",
    });
  });

  it("rejects SG384 control readbacks not evidenced by the reviewed source", async () => {
    const { tool, sourceFile } = fixture();
    const inspected = await call(tool, { operation: "inspect_source", source_file: sourceFile });
    const installed = await call(tool, {
      operation: "install_sg384_readonly_controls",
      instrument_name: "sg384",
      address: "TCPIP0::192.168.2.17::inst0::INSTR",
      expected_identity: "Stanford Research Systems,SG384,s/n003862,ver1.25.26",
      source_file: sourceFile,
      source_sha256: inspected.sha256,
    });

    expect(installed.status).toBe("error");
    expect(installed.message).toMatch(/missing required read commands/i);
  });

  it("installs confirmed SG384 setters with fixed bounds, OFF interlock, and readback verification", async () => {
    const { tool, sourceFile, storageRoot } = fixture();
    writeSafeSg384Source(sourceFile);
    const inspected = await call(tool, { operation: "inspect_source", source_file: sourceFile });
    const installed = await call(tool, {
      operation: "install_sg384_safe_controls",
      instrument_name: "sg384",
      device_role: "rf_signal_generator",
      address: "TCPIP0::192.168.2.17::inst0::INSTR",
      expected_identity: "Stanford Research Systems,SG384,s/n003862,ver1.25.26",
      source_file: sourceFile,
      source_sha256: inspected.sha256,
      frequency_min_hz: 950_000,
      frequency_max_hz: 4_050_000_000,
      rf_power_min_dbm: -110,
      rf_power_max_dbm_exclusive: 7,
      safe_rf_output_enabled: false,
      confirm: true,
    });

    expect(installed).toMatchObject({
      status: "installed",
      sourceExecuted: false,
      hardwareContacted: false,
      writableParameters: ["frequency", "rf_power", "rf_output_enabled"],
      instrument: {
        kind: "sg384-safe-controls",
        safetyPolicy: {
          frequencyMinHz: 950_000,
          frequencyMaxHz: 4_050_000_000,
          rfPowerMinDbm: -110,
          rfPowerMaxDbmExclusive: 7,
          safeRfOutputEnabled: false,
        },
      },
    });
    const adapter = readFileSync(join(storageRoot, "adapters", "sg384.py"), "utf8");
    expect(adapter).toContain("Numbers(FREQUENCY_MIN_HZ, FREQUENCY_MAX_HZ)");
    expect(adapter).toContain("Numbers(RF_POWER_MIN_DBM, RF_POWER_MAX_DBM)");
    expect(adapter).toContain("RF_POWER_MAX_DBM = 6.99");
    expect(adapter).toContain("SAFE_RF_OUTPUT_ENABLED = False");
    expect(adapter).toContain("self._require_outputs_off()");
    expect(adapter).toContain('resource.query("LERR?")');
    expect(adapter).toContain('resource.write_termination = "\\n"');
    expect(adapter).toContain("stale_errors = self._drain_errors(resource)");
    expect(adapter).toContain("SG384 error queue did not drain within 20 entries");
    expect(adapter).toContain("Frequency readback mismatch");
    expect(adapter).toContain("RF power readback mismatch");
    expect(adapter).toContain("RF output readback mismatch");
    expect(adapter).toContain('resource.write("ENBR 0")');
    expect(adapter).toContain('resource.write("ENBL 0")');
    expect(adapter).toContain('resource.query("ENBL?")');
    expect(adapter).toContain("Both Type-N RF and front BNC RF outputs must be OFF");
    expect(adapter).toContain("Type-N RF and front BNC RF outputs OFF");
    expect(adapter).toContain("snapshot_get=False");
  });

  it("rejects unconfirmed or drifting SG384 safety policy", async () => {
    const { tool, sourceFile } = fixture();
    writeSafeSg384Source(sourceFile);
    const inspected = await call(tool, { operation: "inspect_source", source_file: sourceFile });
    const base = {
      operation: "install_sg384_safe_controls",
      instrument_name: "sg384",
      address: "TCPIP0::192.168.2.17::inst0::INSTR",
      expected_identity: "Stanford Research Systems,SG384,s/n003862,ver1.25.26",
      source_file: sourceFile,
      source_sha256: inspected.sha256,
      frequency_min_hz: 950_000,
      frequency_max_hz: 4_050_000_000,
      rf_power_min_dbm: -110,
      rf_power_max_dbm_exclusive: 7,
      safe_rf_output_enabled: false,
    };

    const unconfirmed = await call(tool, base);
    expect(unconfirmed.status).toBe("error");
    expect(unconfirmed.message).toMatch(/explicit confirmation/i);

    const drifted = await call(tool, { ...base, confirm: true, rf_power_max_dbm_exclusive: 7.01 });
    expect(drifted.status).toBe("error");
    expect(drifted.message).toMatch(/safety policy/i);
  });

  it("installs a read-only Thorlabs Kinesis adapter backed by an external Python runtime", async () => {
    const { root, tool, sourceFile, storageRoot } = fixture();
    writeKcubeSource(sourceFile);
    const pythonExecutable = join(root, "python.exe");
    writeFileSync(pythonExecutable, "fake python executable");
    const inspected = await call(tool, { operation: "inspect_source", source_file: sourceFile });

    const installed = await call(tool, {
      operation: "install_thorlabs_kinesis_readonly",
      instrument_name: "kcube_x",
      device_role: "linear_stage",
      expected_identity: "Thorlabs,KDC101,27602340,1.2.3",
      source_file: sourceFile,
      source_sha256: inspected.sha256,
      python_executable: pythonExecutable,
      device_serial: "27602340",
    });

    expect(installed).toMatchObject({
      status: "installed",
      sourceExecuted: false,
      hardwareContacted: false,
      capabilities: ["live_identity", "model", "firmware", "position_mm", "connection_state"],
      writableParameters: [],
      instrument: {
        kind: "thorlabs-kinesis-readonly",
        address: "sdk://thorlabs-kinesis/27602340",
        sdkRuntime: {
          provider: "thorlabs_kinesis",
          pythonExecutable,
          serialNumber: "27602340",
        },
      },
    });

    const worker = readFileSync(join(storageRoot, "sdk_workers", "thorlabs_kinesis_worker.py"), "utf8");
    expect(worker).toContain("list_kinesis_devices")
    expect(worker).toContain("get_device_info")
    expect(worker).toContain("get_position")
    expect(worker).toContain("device.close()")
    expect(worker).not.toContain("move_to(")
    expect(worker).not.toContain("move_by(")
    expect(worker).not.toContain("home(")

    const adapter = readFileSync(join(storageRoot, "adapters", "kcube_x.py"), "utf8");
    expect(adapter).toContain("class ReadOnlyThorlabsKinesisInstrument")
    expect(adapter).toContain("set_cmd=False")
    expect(adapter).toContain("position_mm")
    expect(adapter).not.toContain("move_to")
    expect(adapter).not.toContain("set_position")
  });

  it("inspects and probes only explicit KCube serials through the bounded SDK runner", async () => {
    const calls: string[][] = [];
    const sdkWorkerRunner = async (_python: string, _worker: string, args: string[]): Promise<Record<string, unknown>> => {
      calls.push(args);
      if (args[0] === "runtime") {
        return { status: "success", pylablib_version: "1.4.5", hardware_contacted: false };
      }
      if (args[0] === "enumerate") {
        return {
          status: "success",
          devices: [
            { serial_number: "27602340", description: "KCube X" },
            { serial_number: "27265597", description: "KCube Y" },
            { serial_number: "27265549", description: "KCube Z" },
          ],
        };
      }
      return {
        status: "success",
        serial_number: args[1],
        identity: `Thorlabs,KDC101,${args[1]},1.2.3`,
        device_info: { model_no: "KDC101", fw_ver: "1.2.3" },
        position_mm: 1.25,
        motion_command_called: false,
        closed: true,
      };
    };
    const { root, tool } = fixture({ sdkWorkerRunner });
    const pythonExecutable = join(root, "python.exe");
    writeFileSync(pythonExecutable, "fake python executable");

    const inspected = await call(tool, {
      operation: "inspect_python_sdk_runtime",
      python_executable: pythonExecutable,
    });
    expect(inspected).toMatchObject({
      status: "inspected",
      provider: "thorlabs_kinesis",
      pylablibVersion: "1.4.5",
      hardwareContacted: false,
      motionCommandsAvailable: false,
    });

    const unconfirmed = await call(tool, {
      operation: "probe_thorlabs_kinesis_readonly",
      python_executable: pythonExecutable,
      device_serials: ["27602340"],
    });
    expect(unconfirmed.status).toBe("error");
    expect(unconfirmed.message).toMatch(/confirmation/i);

    const serials = ["27602340", "27265597", "27265549"];
    const probed = await call(tool, {
      operation: "probe_thorlabs_kinesis_readonly",
      python_executable: pythonExecutable,
      device_serials: serials,
      confirm: true,
    });
    expect(probed).toMatchObject({
      status: "success",
      hardwareContacted: true,
      motionCommandCalled: false,
    });
    expect(probed.snapshots).toHaveLength(3);
    expect(calls).toEqual([
      ["runtime"],
      ["enumerate"],
      ["snapshot", "27602340"],
      ["snapshot", "27265597"],
      ["snapshot", "27265549"],
    ]);
  });

  it("rejects unsafe or unsupported Thorlabs Kinesis onboarding inputs", async () => {
    const { root, tool, sourceFile } = fixture();
    writeKcubeSource(sourceFile);
    const pythonExecutable = join(root, "python.exe");
    writeFileSync(pythonExecutable, "fake python executable");
    const inspected = await call(tool, { operation: "inspect_source", source_file: sourceFile });
    const base = {
      operation: "install_thorlabs_kinesis_readonly",
      instrument_name: "kcube_x",
      expected_identity: "Thorlabs,KDC101,27602340,1.2.3",
      source_file: sourceFile,
      source_sha256: inspected.sha256,
      python_executable: pythonExecutable,
    };

    const invalidSerial = await call(tool, { ...base, device_serial: "27602340; move" });
    expect(invalidSerial.status).toBe("error");
    expect(invalidSerial.message).toMatch(/serial/i);

    writeFileSync(sourceFile, "class KcubeHardware:\n    pass\n");
    const missingEvidenceInspection = await call(tool, { operation: "inspect_source", source_file: sourceFile });
    const missingEvidence = await call(tool, {
      ...base,
      source_sha256: missingEvidenceInspection.sha256,
      device_serial: "27602340",
    });
    expect(missingEvidence.status).toBe("error");
    expect(missingEvidence.message).toMatch(/missing required sdk evidence/i);
  });

  it("rejects a source that changed after inspection", async () => {
    const { tool, sourceFile, storageRoot } = fixture();
    const inspected = await call(tool, { operation: "inspect_source", source_file: sourceFile });
    writeFileSync(sourceFile, "class Changed: pass\n");

    const installed = await call(tool, {
      operation: "install_readonly_visa_identity",
      instrument_name: "sg384",
      address: "TCPIP0::192.168.2.17::inst0::INSTR",
      expected_identity: "Stanford Research Systems,SG384,s/n003862,ver1.25.26",
      source_file: sourceFile,
      source_sha256: inspected.sha256,
    });

    expect(installed.status).toBe("error");
    expect(installed.message).toMatch(/changed after inspection/i);
    expect(() => readFileSync(join(storageRoot, "manifest.json"))).toThrow();
  });

  it("rejects names that collide with Windows, Python, startup, or existing names", async () => {
    const { tool, sourceFile } = fixture();
    const inspected = await call(tool, { operation: "inspect_source", source_file: sourceFile });
    const base = {
      operation: "install_readonly_visa_identity",
      address: "TCPIP0::192.168.2.17::inst0::INSTR",
      expected_identity: "Stanford Research Systems,SG384,s/n003862,ver1.25.26",
      source_file: sourceFile,
      source_sha256: inspected.sha256,
    };
    for (const name of ["CON", "com1", "class", "station"]) {
      const rejected = await call(tool, { ...base, instrument_name: name });
      expect(rejected.status).toBe("error");
      expect(rejected.message).toMatch(/must not|shadow/i);
    }
    const installed = await call(tool, { ...base, instrument_name: "sg384" });
    expect(installed.status).toBe("installed");
    const collision = await call(tool, { ...base, instrument_name: "SG384" });
    expect(collision.status).toBe("error");
    expect(collision.message).toMatch(/case-insensitively/i);
  });

  it("activates only an explicitly confirmed profile inside the configured profile root", async () => {
    const { tool, sourceFile, profilesRoot, storageRoot, root } = fixture();
    const inspected = await call(tool, { operation: "inspect_source", source_file: sourceFile });
    await call(tool, {
      operation: "install_readonly_visa_identity",
      instrument_name: "sg384",
      address: "TCPIP0::192.168.2.17::inst0::INSTR",
      expected_identity: "Stanford Research Systems,SG384,s/n003862,ver1.25.26",
      source_file: sourceFile,
      source_sha256: inspected.sha256,
    });
    const profileFile = join(profilesRoot, "qdevbot.yaml");
    writeFileSync(profileFile, "name: qdevbot\njupyter:\n  kernel_name: instrmcp-qdevbot\n");

    const activated = await call(tool, {
      operation: "activate_instrmcp_profile",
      profile_file: profileFile,
      confirm: true,
    });

    expect(activated).toMatchObject({ status: "activated", restartRequired: true });
    expect(readFileSync(profileFile, "utf8")).toContain(`startup_file: ${join(storageRoot, "startup.py")}`);
    expect(readFileSync(`${profileFile}.pre-qdevbot-station-agent.bak`, "utf8")).toContain("kernel_name: instrmcp-qdevbot");

    const outsideProfile = join(root, "outside.yaml");
    writeFileSync(outsideProfile, "name: outside\n");
    const rejected = await call(tool, {
      operation: "activate_instrmcp_profile",
      profile_file: outsideProfile,
      confirm: true,
    });
    expect(rejected.status).toBe("error");
    expect(rejected.message).toMatch(/must be under/i);
  });
});
