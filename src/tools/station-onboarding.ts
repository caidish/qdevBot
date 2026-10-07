/**
 * Non-Desktop Station onboarding for the main qdevBot agent.
 *
 * The agent may inspect legacy Python driver source, but this tool never imports
 * or executes that source.  It freezes source evidence and deterministically
 * generates a lazy, read-only QCoDeS VISA identity adapter.
 */

import { createHash, randomUUID } from "node:crypto";
import { execFile } from "node:child_process";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { homedir } from "node:os";
import { TextDecoder } from "node:util";
import { Type, type Static } from "typebox";
import type { AgentToolResult } from "@earendil-works/pi-agent-core";
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import { parseDocument } from "yaml";
import { getQdevBotDir } from "../config.js";

const MAX_SOURCE_BYTES = 512 * 1024;
const MAX_PROFILE_BYTES = 256 * 1024;
const SHA256_PATTERN = /^[a-f0-9]{64}$/;
const INSTRUMENT_NAME_PATTERN = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;
const KINESIS_SERIAL_PATTERN = /^\d{8}$/;
const WINDOWS_RESERVED_NAMES = new Set([
  "con", "prn", "aux", "nul",
  ...Array.from({ length: 9 }, (_, index) => `com${index + 1}`),
  ...Array.from({ length: 9 }, (_, index) => `lpt${index + 1}`),
]);
const PYTHON_KEYWORDS = new Set([
  "and", "as", "assert", "async", "await", "break", "case", "class", "continue", "def", "del",
  "elif", "else", "except", "finally", "for", "from", "global", "if", "import", "in", "is",
  "lambda", "match", "nonlocal", "not", "or", "pass", "raise", "return", "try", "while", "with",
  "yield", "False", "None", "True",
]);
const STARTUP_GLOBAL_NAMES = new Set([
  "station", "_qdevbot_instruments", "qdevbot_station_failures", "manifest_path", "_load_managed_station",
  "manifest", "loaded_station", "instruments", "failures", "index", "entry", "name", "adapter_path",
  "module_name", "spec", "instrument", "exc",
]);
const MANIFEST_SCHEMA = "qdevbot.managed-station/1" as const;
const SG384_FREQUENCY_MIN_HZ = 950_000;
const SG384_FREQUENCY_MAX_HZ = 4_050_000_000;
const SG384_RF_POWER_MIN_DBM = -110;
const SG384_RF_POWER_MAX_DBM_EXCLUSIVE = 7;

interface FrozenSource {
  originalPath: string;
  frozenPath: string;
  sha256: string;
}

interface ManagedInstrument {
  kind: "readonly-visa-identity" | "sg384-readonly-controls" | "sg384-safe-controls" | "thorlabs-kinesis-readonly";
  name: string;
  deviceRole: string;
  address: string;
  expectedIdentity: string;
  adapterPath: string;
  source: FrozenSource;
  safetyPolicy?: {
    frequencyMinHz: number;
    frequencyMaxHz: number;
    rfPowerMinDbm: number;
    rfPowerMaxDbmExclusive: number;
    safeRfOutputEnabled: false;
  };
  sdkRuntime?: {
    provider: "thorlabs_kinesis";
    pythonExecutable: string;
    serialNumber: string;
    workerPath: string;
  };
}

interface ManagedStationManifest {
  schemaVersion: typeof MANIFEST_SCHEMA;
  instruments: ManagedInstrument[];
}

export interface StationOnboardingOptions {
  storageRoot?: string;
  instrmcpProfilesRoot?: string;
  sdkWorkerRunner?: (
    pythonExecutable: string,
    workerPath: string,
    args: string[],
  ) => Promise<Record<string, unknown>>;
}

// Keep the tool schema as a top-level object. Some OpenAI-compatible providers
// reject or silently ignore function schemas whose root is anyOf/oneOf.
const params = Type.Object({
  operation: Type.Union([
    Type.Literal("status"),
    Type.Literal("inspect_source"),
    Type.Literal("install_readonly_visa_identity"),
    Type.Literal("install_sg384_readonly_controls"),
    Type.Literal("install_sg384_safe_controls"),
    Type.Literal("inspect_python_sdk_runtime"),
    Type.Literal("probe_thorlabs_kinesis_readonly"),
    Type.Literal("install_thorlabs_kinesis_readonly"),
    Type.Literal("activate_instrmcp_profile"),
  ]),
  source_file: Type.Optional(Type.String({
    description: "Absolute legacy Python source path; required for inspect/install.",
  })),
  source_sha256: Type.Optional(Type.String({
    description: "SHA-256 returned by inspect_source; required for install.",
  })),
  instrument_name: Type.Optional(Type.String({
    description: "QCoDeS/Station name; required for install.",
  })),
  device_role: Type.Optional(Type.String({ description: "Optional inventory role label." })),
  address: Type.Optional(Type.String({ description: "Exact PyVISA address; required for install." })),
  expected_identity: Type.Optional(Type.String({ description: "Exact *IDN? response; required for install." })),
  frequency_min_hz: Type.Optional(Type.Number({ description: "Reviewed minimum Type-N RF frequency in Hz." })),
  frequency_max_hz: Type.Optional(Type.Number({ description: "Reviewed maximum Type-N RF frequency in Hz." })),
  rf_power_min_dbm: Type.Optional(Type.Number({ description: "Reviewed minimum Type-N RF power in dBm." })),
  rf_power_max_dbm_exclusive: Type.Optional(Type.Number({ description: "Reviewed exclusive Type-N RF power ceiling in dBm." })),
  safe_rf_output_enabled: Type.Optional(Type.Boolean({ description: "Reviewed RF output safe state; SG384 control install requires false." })),
  python_executable: Type.Optional(Type.String({
    description: "Absolute external Python executable path for a reviewed SDK provider.",
  })),
  device_serial: Type.Optional(Type.String({
    description: "Exact eight-digit Thorlabs Kinesis serial for one installed component.",
  })),
  device_serials: Type.Optional(Type.Array(Type.String(), {
    description: "Exact eight-digit Thorlabs Kinesis serials to probe read-only.",
    maxItems: 16,
  })),
  profile_file: Type.Optional(Type.String({
    description: "Absolute instrMCP YAML profile path; required for activation.",
  })),
  confirm: Type.Optional(Type.Boolean({
    description: "Must be true to activate an instrMCP profile.",
  })),
});

type StationOnboardingParams = Static<typeof params>;

function sha256(value: Buffer | string): string {
  return createHash("sha256").update(value).digest("hex");
}

function result(value: unknown): AgentToolResult<unknown> {
  return { content: [{ type: "text", text: JSON.stringify(value) }], details: {} };
}

function requiredString(value: string | undefined, name: string): string {
  if (typeof value !== "string" || value.length === 0) throw new Error(`${name} is required.`);
  return value;
}

function atomicWrite(path: string, content: string | Buffer): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const temporary = join(dirname(path), `.${basename(path)}.${process.pid}.${randomUUID()}.tmp`);
  writeFileSync(temporary, content, { flag: "wx", mode: 0o600 });
  renameSync(temporary, path);
}

function assertRegularFile(path: string, maxBytes: number, label: string): Buffer {
  if (!isAbsolute(path)) throw new Error(`${label} must be an absolute path.`);
  const info = lstatSync(path);
  if (!info.isFile() || info.isSymbolicLink()) throw new Error(`${label} must be a regular, non-symlink file.`);
  if (info.size > maxBytes) throw new Error(`${label} exceeds ${maxBytes} bytes.`);
  return readFileSync(path);
}

function assertExecutableFile(path: string): string {
  if (!isAbsolute(path)) throw new Error("python_executable must be an absolute path.");
  const resolvedPath = resolve(path);
  const info = lstatSync(resolvedPath);
  if (!info.isFile() || info.isSymbolicLink()) {
    throw new Error("python_executable must be a regular, non-symlink file.");
  }
  return resolvedPath;
}

function requiredKinesisSerial(value: string | undefined): string {
  const serial = requiredString(value, "device_serial");
  if (!KINESIS_SERIAL_PATTERN.test(serial)) {
    throw new Error("device_serial must be exactly eight decimal digits.");
  }
  return serial;
}

function validateInstrumentName(name: string): void {
  if (!INSTRUMENT_NAME_PATTERN.test(name)) {
    throw new Error("instrument_name must be a valid Python/QCoDeS identifier up to 64 characters.");
  }
  const normalized = name.toLowerCase();
  if (WINDOWS_RESERVED_NAMES.has(normalized)) {
    throw new Error("instrument_name must not be a Windows reserved name.");
  }
  if (PYTHON_KEYWORDS.has(name) || PYTHON_KEYWORDS.has(normalized)) {
    throw new Error("instrument_name must not be a Python keyword.");
  }
  if (STARTUP_GLOBAL_NAMES.has(name) || STARTUP_GLOBAL_NAMES.has(normalized)) {
    throw new Error("instrument_name would shadow a generated Station startup global.");
  }
}

function assertUniqueInstrumentName(manifest: ManagedStationManifest, name: string): void {
  const normalized = name.toLowerCase();
  if (manifest.instruments.some((entry) => entry.name.toLowerCase() === normalized && entry.name !== name)) {
    throw new Error("instrument_name collides case-insensitively with an existing managed instrument.");
  }
}

function decodePythonSource(bytes: Buffer): string {
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    throw new Error("Driver source is not valid UTF-8.");
  }
}

function inspectPythonSource(sourceFile: string): Record<string, unknown> {
  const bytes = assertRegularFile(sourceFile, MAX_SOURCE_BYTES, "Driver source");
  const source = decodePythonSource(bytes);
  const classNames = [...source.matchAll(/^class\s+([A-Za-z_][A-Za-z0-9_]*)\b/gm)].map((match) => match[1]!);
  const publicMethods = [...source.matchAll(/^\s+def\s+([A-Za-z_][A-Za-z0-9_]*)\s*\(/gm)]
    .map((match) => match[1]!)
    .filter((name) => !name.startsWith("_"));
  const imports = [...source.matchAll(/^\s*(?:from|import)\s+([A-Za-z_][A-Za-z0-9_.]*)/gm)]
    .map((match) => match[1]!);
  return {
    status: "inspected",
    sourceFile: resolve(sourceFile),
    sha256: sha256(bytes),
    sizeBytes: bytes.length,
    classNames: [...new Set(classNames)],
    publicMethods: [...new Set(publicMethods)],
    imports: [...new Set(imports)],
    sourceExecuted: false,
  };
}

function emptyManifest(): ManagedStationManifest {
  return { schemaVersion: MANIFEST_SCHEMA, instruments: [] };
}

function loadManifest(path: string): ManagedStationManifest {
  if (!existsSync(path)) return emptyManifest();
  const parsed = JSON.parse(readFileSync(path, "utf8")) as ManagedStationManifest;
  if (parsed.schemaVersion !== MANIFEST_SCHEMA || !Array.isArray(parsed.instruments)) {
    throw new Error("Managed Station manifest has an unsupported format.");
  }
  return parsed;
}

function pythonString(value: string): string {
  return JSON.stringify(value);
}

function identityParts(identity: string): { vendor: string; model: string; serial: string; firmware: string } {
  const [vendor = "", model = "", serial = "", firmware = ""] = identity.split(",").map((part) => part.trim());
  return {
    vendor,
    model,
    serial: serial.replace(/^s\/n/i, ""),
    firmware: firmware.replace(/^ver/i, ""),
  };
}

const SDK_JSON_PREFIX = "QDEVBOT_SDK_JSON:";

function renderThorlabsKinesisWorker(): string {
  return `"""Bounded qdevBot worker for read-only Thorlabs Kinesis access."""

import importlib.metadata
import json
import math
import sys

PREFIX = ${pythonString(SDK_JSON_PREFIX)}


def emit(payload):
    print(PREFIX + json.dumps(payload, sort_keys=True), flush=True)


def runtime_info():
    return {
        "status": "success",
        "provider": "thorlabs_kinesis",
        "pylablib_version": importlib.metadata.version("pylablib"),
        "python_executable": sys.executable,
        "hardware_contacted": False,
    }


def enumerate_devices():
    from pylablib.devices import Thorlabs

    devices = []
    for item in Thorlabs.list_kinesis_devices():
        if isinstance(item, (list, tuple)) and len(item) >= 2:
            connection, description = item[0], item[1]
        else:
            connection, description = item, ""
        devices.append({
            "serial_number": str(connection),
            "description": str(description),
        })
    return {
        "status": "success",
        "provider": "thorlabs_kinesis",
        "devices": devices,
        "hardware_contacted": True,
        "motion_command_called": False,
    }


def snapshot(serial_number):
    if len(serial_number) != 8 or not serial_number.isdecimal():
        raise ValueError("serial_number must be exactly eight decimal digits")

    from pylablib.devices import Thorlabs

    device = None
    try:
        device = Thorlabs.KinesisMotor(serial_number, scale="stage")
        device_info_value = device.get_device_info()
        if hasattr(device_info_value, "_asdict"):
            device_info = dict(device_info_value._asdict())
        else:
            device_info = {"value": str(device_info_value)}
        position_mm = float(device.get_position()) * 1000.0
        if not math.isfinite(position_mm):
            raise RuntimeError("KCube position is not finite")
        model = str(device_info.get("model_no", ""))
        firmware = str(device_info.get("fw_ver", ""))
        serial = str(device_info.get("serial_no", serial_number))
        return {
            "status": "success",
            "provider": "thorlabs_kinesis",
            "serial_number": serial,
            "identity": f"Thorlabs,{model},{serial},{firmware}",
            "device_info": device_info,
            "position_mm": position_mm,
            "connection_state": "available",
            "hardware_contacted": True,
            "motion_command_called": False,
            "closed": True,
        }
    finally:
        if device is not None:
            device.close()


def main():
    if len(sys.argv) < 2:
        raise ValueError("operation is required")
    operation = sys.argv[1]
    if operation == "runtime":
        payload = runtime_info()
    elif operation == "enumerate":
        payload = enumerate_devices()
    elif operation == "snapshot" and len(sys.argv) == 3:
        payload = snapshot(sys.argv[2])
    else:
        raise ValueError("unsupported worker operation")
    emit(payload)


if __name__ == "__main__":
    try:
        main()
    except Exception as exc:
        emit({"status": "error", "error_type": type(exc).__name__, "message": str(exc)})
        raise SystemExit(1)
`;
}

async function runSdkWorker(
  pythonExecutable: string,
  workerPath: string,
  args: string[],
): Promise<Record<string, unknown>> {
  return await new Promise((resolveResult, rejectResult) => {
    execFile(
      pythonExecutable,
      [workerPath, ...args],
      {
        encoding: "utf8",
        windowsHide: true,
        timeout: 20_000,
        maxBuffer: 1024 * 1024,
      },
      (error, stdout, stderr) => {
        const payloadLine = stdout
          .split(/\r?\n/)
          .reverse()
          .find((line) => line.startsWith(SDK_JSON_PREFIX));
        if (!payloadLine) {
          const detail = stderr.trim().slice(0, 1000);
          rejectResult(new Error(`SDK worker returned no structured result${detail ? `: ${detail}` : ""}`));
          return;
        }
        let payload: Record<string, unknown>;
        try {
          payload = JSON.parse(payloadLine.slice(SDK_JSON_PREFIX.length)) as Record<string, unknown>;
        } catch (parseError) {
          rejectResult(new Error(`SDK worker returned invalid JSON: ${String(parseError)}`));
          return;
        }
        if (error || payload.status !== "success") {
          rejectResult(new Error(String(payload.message ?? error?.message ?? "SDK worker failed")));
          return;
        }
        resolveResult(payload);
      },
    );
  });
}

function ensureThorlabsKinesisWorker(storageRoot: string): string {
  const workerPath = join(storageRoot, "sdk_workers", "thorlabs_kinesis_worker.py");
  const content = renderThorlabsKinesisWorker();
  if (!existsSync(workerPath) || readFileSync(workerPath, "utf8") !== content) {
    atomicWrite(workerPath, content);
  }
  return workerPath;
}

function renderThorlabsKinesisAdapter(
  spec: Omit<ManagedInstrument, "adapterPath" | "source">,
  source: FrozenSource,
): string {
  const runtime = spec.sdkRuntime!;
  const idn = identityParts(spec.expectedIdentity);
  return `"""Auto-generated qdevBot read-only Thorlabs Kinesis Station adapter."""

import json
import os
import subprocess

from qcodes.instrument import Instrument

SOURCE_FILE = ${pythonString(source.originalPath)}
SOURCE_SHA256 = ${pythonString(source.sha256)}
EXPECTED_IDENTITY = ${pythonString(spec.expectedIdentity)}
PYTHON_EXECUTABLE = ${pythonString(runtime.pythonExecutable)}
WORKER_PATH = ${pythonString(runtime.workerPath)}
SERIAL_NUMBER = ${pythonString(runtime.serialNumber)}
RESULT_PREFIX = ${pythonString(SDK_JSON_PREFIX)}


class ReadOnlyThorlabsKinesisInstrument(Instrument):
    """Read-only KCube identity and position through an isolated SDK process."""

    def __init__(self, name: str) -> None:
        self.address = ${pythonString(spec.address)}
        self._idn = {
            "vendor": ${pythonString(idn.vendor)},
            "model": ${pythonString(idn.model)},
            "serial": ${pythonString(idn.serial)},
            "firmware": ${pythonString(idn.firmware)},
        }
        super().__init__(name)
        inventory = {
            "device_role": ${pythonString(spec.deviceRole)},
            "detected_identity": EXPECTED_IDENTITY,
            "configured_connection": self.address,
            "availability": "configured",
            "probe_mode": "lazy-external-sdk-readonly",
            "sdk_provider": "thorlabs_kinesis",
            "sdk_python": PYTHON_EXECUTABLE,
            "serial_number": SERIAL_NUMBER,
        }
        for parameter_name, value in inventory.items():
            self.add_parameter(parameter_name, get_cmd=lambda captured=value: captured, set_cmd=False)
        self.add_parameter("live_identity", get_cmd=lambda: self._snapshot()["identity"], set_cmd=False, snapshot_get=False)
        self.add_parameter("model", get_cmd=lambda: self._snapshot()["device_info"]["model_no"], set_cmd=False, snapshot_get=False)
        self.add_parameter("firmware", get_cmd=lambda: self._snapshot()["device_info"]["fw_ver"], set_cmd=False, snapshot_get=False)
        self.add_parameter(
            "position_mm",
            label="KCube position",
            unit="mm",
            get_cmd=lambda: self._snapshot()["position_mm"],
            set_cmd=False,
            snapshot_get=False,
        )
        self.add_parameter("connection_state", get_cmd=lambda: self._snapshot()["connection_state"], set_cmd=False, snapshot_get=False)

    def _snapshot(self) -> dict:
        creation_flags = subprocess.CREATE_NO_WINDOW if os.name == "nt" else 0
        completed = subprocess.run(
            [PYTHON_EXECUTABLE, WORKER_PATH, "snapshot", SERIAL_NUMBER],
            capture_output=True,
            text=True,
            timeout=20,
            creationflags=creation_flags,
            check=False,
        )
        payload_line = next(
            (line for line in reversed(completed.stdout.splitlines()) if line.startswith(RESULT_PREFIX)),
            None,
        )
        if payload_line is None:
            raise RuntimeError(f"KCube SDK worker returned no structured result: {completed.stderr.strip()}")
        payload = json.loads(payload_line[len(RESULT_PREFIX):])
        if completed.returncode != 0 or payload.get("status") != "success":
            raise RuntimeError(payload.get("message", "KCube SDK worker failed"))
        if payload.get("motion_command_called") is not False:
            raise RuntimeError("KCube worker did not attest to read-only operation")
        return payload

    def get_idn(self) -> dict[str, str]:
        return dict(self._idn)


def create_instrument() -> ReadOnlyThorlabsKinesisInstrument:
    return ReadOnlyThorlabsKinesisInstrument(${pythonString(spec.name)})
`;
}

function renderAdapter(spec: Omit<ManagedInstrument, "adapterPath" | "source">, source: FrozenSource): string {
  const idn = identityParts(spec.expectedIdentity);
  return `"""Auto-generated qdevBot read-only Station adapter. Do not edit by hand."""

import pyvisa
from qcodes.instrument import Instrument

SOURCE_FILE = ${pythonString(source.originalPath)}
SOURCE_SHA256 = ${pythonString(source.sha256)}
EXPECTED_IDENTITY = ${pythonString(spec.expectedIdentity)}


class ReadOnlyVisaIdentityInstrument(Instrument):
    """Lazy VISA identity reader with no writable QCoDeS parameters."""

    def __init__(self, name: str, address: str) -> None:
        self.address = address
        self._idn = {
            "vendor": ${pythonString(idn.vendor)},
            "model": ${pythonString(idn.model)},
            "serial": ${pythonString(idn.serial)},
            "firmware": ${pythonString(idn.firmware)},
        }
        super().__init__(name)
        inventory = {
            "device_role": ${pythonString(spec.deviceRole)},
            "detected_identity": EXPECTED_IDENTITY,
            "configured_connection": address,
            "availability": "configured",
            "probe_mode": "lazy-readonly",
        }
        for parameter_name, value in inventory.items():
            self.add_parameter(
                parameter_name,
                get_cmd=lambda captured=value: captured,
                set_cmd=False,
            )
        self.add_parameter(
            "live_identity",
            get_cmd=self._read_live_identity,
            set_cmd=False,
            snapshot_get=False,
        )

    def _read_live_identity(self) -> str:
        resource_manager = pyvisa.ResourceManager()
        resource = resource_manager.open_resource(self.address, open_timeout=3000)
        try:
            resource.timeout = 3000
            identity = resource.query("*IDN?").strip()
        finally:
            resource.close()
        if not identity:
            raise RuntimeError(f"No identity response from {self.address}")
        return identity

    def get_idn(self) -> dict[str, str]:
        return dict(self._idn)


def create_instrument() -> ReadOnlyVisaIdentityInstrument:
    return ReadOnlyVisaIdentityInstrument(
        ${pythonString(spec.name)},
        ${pythonString(spec.address)},
    )
`;
}

function renderSg384ReadonlyAdapter(
  spec: Omit<ManagedInstrument, "adapterPath" | "source">,
  source: FrozenSource,
): string {
  const idn = identityParts(spec.expectedIdentity);
  return `"""Auto-generated qdevBot SG384 read-only Station adapter. Do not edit by hand."""

import pyvisa
from qcodes.instrument import Instrument

SOURCE_FILE = ${pythonString(source.originalPath)}
SOURCE_SHA256 = ${pythonString(source.sha256)}
EXPECTED_IDENTITY = ${pythonString(spec.expectedIdentity)}


class ReadOnlySg384Instrument(Instrument):
    """Lazy SG384 readbacks with no writable QCoDeS parameters."""

    def __init__(self, name: str, address: str) -> None:
        self.address = address
        self._idn = {
            "vendor": ${pythonString(idn.vendor)},
            "model": ${pythonString(idn.model)},
            "serial": ${pythonString(idn.serial)},
            "firmware": ${pythonString(idn.firmware)},
        }
        super().__init__(name)
        inventory = {
            "device_role": ${pythonString(spec.deviceRole)},
            "detected_identity": EXPECTED_IDENTITY,
            "configured_connection": address,
            "availability": "configured",
            "probe_mode": "lazy-readonly",
        }
        for parameter_name, value in inventory.items():
            self.add_parameter(
                parameter_name,
                get_cmd=lambda captured=value: captured,
                set_cmd=False,
            )
        self.add_parameter(
            "live_identity",
            get_cmd=lambda: self._query("*IDN?"),
            set_cmd=False,
            snapshot_get=False,
        )
        self.add_parameter(
            "frequency",
            label="RF frequency",
            unit="Hz",
            get_cmd=lambda: self._read_float("FREQ?", "frequency"),
            set_cmd=False,
            snapshot_get=False,
        )
        self.add_parameter(
            "rf_power",
            label="Type-N RF power",
            unit="dBm",
            get_cmd=lambda: self._read_float("AMPR?", "RF power"),
            set_cmd=False,
            snapshot_get=False,
        )
        self.add_parameter(
            "rf_output_enabled",
            label="Type-N RF output enabled",
            get_cmd=self._read_rf_output_enabled,
            set_cmd=False,
            snapshot_get=False,
        )

    def _query(self, command: str) -> str:
        resource_manager = pyvisa.ResourceManager()
        resource = None
        try:
            resource = resource_manager.open_resource(self.address, open_timeout=3000)
            resource.timeout = 3000
            response = resource.query(command).strip()
        finally:
            if resource is not None:
                resource.close()
            resource_manager.close()
        if not response:
            raise RuntimeError(f"No response to {command!r} from {self.address}")
        return response

    def _read_float(self, command: str, label: str) -> float:
        response = self._query(command)
        try:
            return float(response)
        except ValueError as exc:
            raise RuntimeError(f"Invalid {label} response: {response!r}") from exc

    def _read_rf_output_enabled(self) -> bool:
        response = self._query("ENBR?")
        if response not in {"0", "1"}:
            raise RuntimeError(f"Invalid RF output response: {response!r}")
        return response == "1"

    def get_idn(self) -> dict[str, str]:
        return dict(self._idn)


def create_instrument() -> ReadOnlySg384Instrument:
    return ReadOnlySg384Instrument(
        ${pythonString(spec.name)},
        ${pythonString(spec.address)},
    )
`;
}

function renderSg384SafeAdapter(
  spec: Omit<ManagedInstrument, "adapterPath" | "source">,
  source: FrozenSource,
  policy: NonNullable<ManagedInstrument["safetyPolicy"]>,
): string {
  const idn = identityParts(spec.expectedIdentity);
  const maximumAllowedPower = policy.rfPowerMaxDbmExclusive - 0.01;
  return `"""Auto-generated qdevBot SG384 safe-control Station adapter. Do not edit by hand."""

import math

import pyvisa
from qcodes.instrument import Instrument
from qcodes.validators import Bool, Numbers

SOURCE_FILE = ${pythonString(source.originalPath)}
SOURCE_SHA256 = ${pythonString(source.sha256)}
EXPECTED_IDENTITY = ${pythonString(spec.expectedIdentity)}
FREQUENCY_MIN_HZ = ${policy.frequencyMinHz}
FREQUENCY_MAX_HZ = ${policy.frequencyMaxHz}
RF_POWER_MIN_DBM = ${policy.rfPowerMinDbm}
RF_POWER_MAX_DBM_EXCLUSIVE = ${policy.rfPowerMaxDbmExclusive}
RF_POWER_MAX_DBM = ${maximumAllowedPower}
SAFE_RF_OUTPUT_ENABLED = False


class SafeSg384Instrument(Instrument):
    """SG384 controls with Type-N and front BNC outputs interlocked off."""

    def __init__(self, name: str, address: str) -> None:
        self.address = address
        self._idn = {
            "vendor": ${pythonString(idn.vendor)},
            "model": ${pythonString(idn.model)},
            "serial": ${pythonString(idn.serial)},
            "firmware": ${pythonString(idn.firmware)},
        }
        super().__init__(name)
        inventory = {
            "device_role": ${pythonString(spec.deviceRole)},
            "detected_identity": EXPECTED_IDENTITY,
            "configured_connection": address,
            "availability": "configured",
            "probe_mode": "lazy-safe-control",
            "safe_state": "Type-N RF and front BNC RF outputs OFF",
            "write_policy": "both outputs must be OFF before frequency or power changes; every write is read back",
        }
        for parameter_name, value in inventory.items():
            self.add_parameter(
                parameter_name,
                get_cmd=lambda captured=value: captured,
                set_cmd=False,
            )
        self.add_parameter(
            "live_identity",
            get_cmd=lambda: self._query("*IDN?"),
            set_cmd=False,
            snapshot_get=False,
        )
        self.add_parameter(
            "frequency",
            label="RF frequency",
            unit="Hz",
            get_cmd=lambda: self._read_float("FREQ?", "frequency"),
            set_cmd=self._set_frequency,
            vals=Numbers(FREQUENCY_MIN_HZ, FREQUENCY_MAX_HZ),
            snapshot_get=False,
        )
        self.add_parameter(
            "rf_power",
            label="Type-N RF power",
            unit="dBm",
            get_cmd=lambda: self._read_float("AMPR?", "RF power"),
            set_cmd=self._set_rf_power,
            vals=Numbers(RF_POWER_MIN_DBM, RF_POWER_MAX_DBM),
            snapshot_get=False,
        )
        self.add_parameter(
            "rf_output_enabled",
            label="Type-N RF output enabled",
            get_cmd=self._read_rf_output_enabled,
            set_cmd=self._set_rf_output_enabled,
            vals=Bool(),
            snapshot_get=False,
        )

    def _open_resource(self):
        resource_manager = pyvisa.ResourceManager()
        try:
            resource = resource_manager.open_resource(self.address, open_timeout=3000)
        except Exception:
            resource_manager.close()
            raise
        resource.timeout = 3000
        resource.write_termination = "\\n"
        return resource_manager, resource

    def _query(self, command: str) -> str:
        resource_manager, resource = self._open_resource()
        try:
            response = resource.query(command).strip()
        finally:
            resource.close()
            resource_manager.close()
        if not response:
            raise RuntimeError(f"No response to {command!r} from {self.address}")
        return response

    @staticmethod
    def _parse_error_code(response: str) -> int:
        try:
            return int(response)
        except ValueError as exc:
            raise RuntimeError(f"Invalid SG384 error response: {response!r}") from exc

    def _drain_errors(self, resource) -> list[int]:
        errors = []
        for _ in range(21):
            error_response = resource.query("LERR?").strip()
            error_code = self._parse_error_code(error_response)
            if error_code == 0:
                return errors
            errors.append(error_code)
            if len(errors) > 20:
                break
        raise RuntimeError("SG384 error queue did not drain within 20 entries")

    def _write_and_read(self, command: str, readback_command: str) -> str:
        resource_manager, resource = self._open_resource()
        try:
            stale_errors = self._drain_errors(resource)
            resource.write(command)
            write_errors = self._drain_errors(resource)
            response = resource.query(readback_command).strip()
            readback_errors = self._drain_errors(resource)
        finally:
            resource.close()
            resource_manager.close()
        if not response:
            raise RuntimeError(f"No readback for {command!r}")
        if write_errors or readback_errors:
            details = f"write errors {write_errors}, readback errors {readback_errors}"
            if stale_errors:
                details += f"; stale errors drained before write {stale_errors}"
            raise RuntimeError(f"SG384 rejected {command!r}: {details}")
        return response

    def _read_float(self, command: str, label: str) -> float:
        response = self._query(command)
        try:
            return float(response)
        except ValueError as exc:
            raise RuntimeError(f"Invalid {label} response: {response!r}") from exc

    def _read_rf_output_enabled(self) -> bool:
        response = self._query("ENBR?")
        if response not in {"0", "1"}:
            raise RuntimeError(f"Invalid RF output response: {response!r}")
        return response == "1"

    def _read_bnc_output_enabled(self) -> bool:
        response = self._query("ENBL?")
        if response not in {"0", "1"}:
            raise RuntimeError(f"Invalid front BNC output response: {response!r}")
        return response == "1"

    def _require_outputs_off(self) -> None:
        if self._read_rf_output_enabled() or self._read_bnc_output_enabled():
            raise RuntimeError("Both Type-N RF and front BNC RF outputs must be OFF before changing frequency or RF power or enabling Type-N RF")

    def _force_rf_off(self) -> None:
        try:
            resource_manager, resource = self._open_resource()
            try:
                self._drain_errors(resource)
                resource.write("ENBL 0")
                bnc_write_errors = self._drain_errors(resource)
                resource.write("ENBR 0")
                rf_write_errors = self._drain_errors(resource)
                bnc_response = resource.query("ENBL?").strip()
                response = resource.query("ENBR?").strip()
                readback_errors = self._drain_errors(resource)
                if bnc_write_errors or rf_write_errors or readback_errors or bnc_response != "0" or response != "0":
                    raise RuntimeError("Emergency Type-N and front BNC RF OFF could not be verified")
            finally:
                resource.close()
                resource_manager.close()
        except Exception:
            pass

    def _set_frequency(self, value: float) -> None:
        requested = float(value)
        self._require_outputs_off()
        try:
            response = self._write_and_read(f"FREQ {requested:.12g} Hz", "FREQ?")
            actual = float(response)
            if not math.isclose(actual, requested, rel_tol=1e-12, abs_tol=1e-6):
                raise RuntimeError(f"Frequency readback mismatch: requested {requested}, got {actual}")
        except Exception:
            self._force_rf_off()
            raise

    def _set_rf_power(self, value: float) -> None:
        requested = float(value)
        rounded = round(requested, 2)
        if not math.isclose(requested, rounded, rel_tol=0.0, abs_tol=1e-12):
            raise ValueError("RF power must use the SG384 0.01 dBm resolution")
        self._require_outputs_off()
        try:
            response = self._write_and_read(f"AMPR {rounded:.2f} dBm", "AMPR?")
            actual = float(response)
            if not math.isclose(actual, rounded, rel_tol=0.0, abs_tol=0.005):
                raise RuntimeError(f"RF power readback mismatch: requested {rounded}, got {actual}")
        except Exception:
            self._force_rf_off()
            raise

    def _set_rf_output_enabled(self, enabled: bool) -> None:
        requested = bool(enabled)
        if requested:
            self._require_outputs_off()
            frequency = self._read_float("FREQ?", "frequency")
            power = self._read_float("AMPR?", "RF power")
            if not FREQUENCY_MIN_HZ <= frequency <= FREQUENCY_MAX_HZ:
                raise RuntimeError(f"Cannot enable RF at out-of-range frequency {frequency} Hz")
            if not RF_POWER_MIN_DBM <= power < RF_POWER_MAX_DBM_EXCLUSIVE:
                raise RuntimeError(f"Cannot enable RF at out-of-range power {power} dBm")
        try:
            response = self._write_and_read(f"ENBR {1 if requested else 0}", "ENBR?")
            actual = response == "1" if response in {"0", "1"} else None
            if actual is None or actual is not requested:
                raise RuntimeError(f"RF output readback mismatch: requested {requested}, got {response!r}")
        except Exception:
            self._force_rf_off()
            raise

    def get_idn(self) -> dict[str, str]:
        return dict(self._idn)


def create_instrument() -> SafeSg384Instrument:
    return SafeSg384Instrument(
        ${pythonString(spec.name)},
        ${pythonString(spec.address)},
    )
`;
}

function renderStartup(manifestPath: string): string {
  return `"""Auto-generated qdevBot managed Station startup. Do not edit by hand."""

import importlib.util
import json
from pathlib import Path

from qcodes.station import Station

MANIFEST_PATH = Path(${pythonString(manifestPath)})


def _load_managed_station():
    manifest = json.loads(MANIFEST_PATH.read_text(encoding="utf-8"))
    loaded_station = Station()
    instruments = {}
    failures = {}
    for index, entry in enumerate(manifest.get("instruments", [])):
        name = entry["name"]
        try:
            adapter_path = Path(entry["adapterPath"])
            module_name = f"_qdevbot_station_adapter_{index}_{name}"
            spec = importlib.util.spec_from_file_location(module_name, adapter_path)
            if spec is None or spec.loader is None:
                raise ImportError(f"Cannot load adapter: {adapter_path}")
            module = importlib.util.module_from_spec(spec)
            spec.loader.exec_module(module)
            instrument = module.create_instrument()
            loaded_station.add_component(instrument)
            instruments[name] = instrument
        except Exception as exc:
            failures[name] = f"{type(exc).__name__}: {exc}"
    return loaded_station, instruments, failures


station, _qdevbot_instruments, qdevbot_station_failures = _load_managed_station()
globals().update(_qdevbot_instruments)
del _qdevbot_instruments
print(
    "[qdevbot] managed QCoDeS Station loaded: "
    + ", ".join(sorted(station.components.keys()))
)
if qdevbot_station_failures:
    print(f"[qdevbot] managed Station failures: {qdevbot_station_failures}")
`;
}

function isWithin(path: string, root: string): boolean {
  const rel = relative(resolve(root), resolve(path));
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

export function createStationOnboardingTool(options: StationOnboardingOptions = {}): ToolDefinition {
  const storageRoot = resolve(options.storageRoot ?? join(getQdevBotDir(), "station-agent"));
  const profilesRoot = resolve(options.instrmcpProfilesRoot ?? join(homedir(), ".instrmcp", "profiles"));
  const manifestPath = join(storageRoot, "manifest.json");
  const startupPath = join(storageRoot, "startup.py");
  const sdkWorkerRunner = options.sdkWorkerRunner ?? runSdkWorker;

  return {
    name: "station_onboard",
    label: "Station Onboard",
    description:
      "Onboard legacy Python hardware into a non-Desktop managed QCoDeS Station. " +
      "Workflow: inspect_source first (never executes source), then install_readonly_visa_identity using the returned SHA-256, " +
      "or install_sg384_readonly_controls for reviewed FREQ?/AMPR?/ENBR? readbacks, then activate_instrmcp_profile only after " +
      "explicit user approval. install_sg384_safe_controls is a separate confirmed step with fixed model limits, an RF-OFF " +
      "interlock, readback verification, and fail-safe OFF behavior. Thorlabs Kinesis onboarding uses an explicitly selected " +
      "external Python runtime and a fixed read-only worker; it never exposes motion commands.",
    parameters: params,
    async execute(_toolCallId: string, input: StationOnboardingParams): Promise<AgentToolResult<unknown>> {
      try {
        if (input.operation === "status") {
          const manifest = loadManifest(manifestPath);
          return result({
            status: "ok",
            storageRoot,
            manifestPath,
            startupPath,
            instruments: manifest.instruments,
          });
        }

        if (input.operation === "inspect_source") {
          return result(inspectPythonSource(requiredString(input.source_file, "source_file")));
        }

        if (input.operation === "inspect_python_sdk_runtime") {
          const pythonExecutable = assertExecutableFile(requiredString(input.python_executable, "python_executable"));
          const workerPath = ensureThorlabsKinesisWorker(storageRoot);
          const runtime = await sdkWorkerRunner(pythonExecutable, workerPath, ["runtime"]);
          return result({
            status: "inspected",
            provider: "thorlabs_kinesis",
            pythonExecutable,
            workerPath,
            pylablibVersion: runtime.pylablib_version,
            hardwareContacted: false,
            motionCommandsAvailable: false,
          });
        }

        if (input.operation === "probe_thorlabs_kinesis_readonly") {
          if (input.confirm !== true) {
            throw new Error("Explicit confirmation is required for a live Thorlabs Kinesis probe.");
          }
          const pythonExecutable = assertExecutableFile(requiredString(input.python_executable, "python_executable"));
          const workerPath = ensureThorlabsKinesisWorker(storageRoot);
          const requestedSerials = input.device_serials ?? [];
          if (requestedSerials.length > 16) throw new Error("At most 16 KCube serials can be probed at once.");
          for (const serial of requestedSerials) {
            if (!KINESIS_SERIAL_PATTERN.test(serial)) {
              throw new Error("Every KCube serial must be exactly eight decimal digits.");
            }
          }
          if (new Set(requestedSerials).size !== requestedSerials.length) {
            throw new Error("KCube serials must be unique.");
          }
          const enumeration = await sdkWorkerRunner(pythonExecutable, workerPath, ["enumerate"]);
          const devices = Array.isArray(enumeration.devices) ? enumeration.devices : [];
          const detectedSerials = new Set(
            devices.map((entry) => String((entry as Record<string, unknown>).serial_number ?? "")),
          );
          const missingSerials = requestedSerials.filter((serial) => !detectedSerials.has(serial));
          if (missingSerials.length > 0) {
            throw new Error(`Requested KCube serials were not detected: ${missingSerials.join(", ")}.`);
          }
          const snapshots: Record<string, unknown>[] = [];
          for (const serial of requestedSerials) {
            snapshots.push(await sdkWorkerRunner(pythonExecutable, workerPath, ["snapshot", serial]));
          }
          return result({
            status: "success",
            provider: "thorlabs_kinesis",
            pythonExecutable,
            devices,
            snapshots,
            hardwareContacted: true,
            motionCommandCalled: false,
          });
        }

        if (
          input.operation === "install_readonly_visa_identity"
          || input.operation === "install_sg384_readonly_controls"
          || input.operation === "install_sg384_safe_controls"
          || input.operation === "install_thorlabs_kinesis_readonly"
        ) {
          const isKinesis = input.operation === "install_thorlabs_kinesis_readonly";
          const instrumentName = requiredString(input.instrument_name, "instrument_name");
          const serialNumber = isKinesis ? requiredKinesisSerial(input.device_serial) : undefined;
          const address = isKinesis
            ? `sdk://thorlabs-kinesis/${serialNumber}`
            : requiredString(input.address, "address");
          const expectedIdentity = requiredString(input.expected_identity, "expected_identity");
          const sourceFile = requiredString(input.source_file, "source_file");
          const sourceDigest = requiredString(input.source_sha256, "source_sha256");
          const existingManifest = loadManifest(manifestPath);
          assertUniqueInstrumentName(existingManifest, instrumentName);
          validateInstrumentName(instrumentName);
          if (!SHA256_PATTERN.test(sourceDigest)) throw new Error("source_sha256 must be a lowercase SHA-256 digest.");
          if (!isKinesis && (address.length > 512 || /[\r\n\0]/.test(address))) {
            throw new Error("VISA address is invalid.");
          }
          if (expectedIdentity.length > 1024 || /[\r\n\0]/.test(expectedIdentity)) {
            throw new Error("Expected identity is invalid.");
          }
          const sourceBytes = assertRegularFile(sourceFile, MAX_SOURCE_BYTES, "Driver source");
          const actualDigest = sha256(sourceBytes);
          if (actualDigest !== sourceDigest) {
            throw new Error("Driver source changed after inspection; inspect it again before installing.");
          }
          let sdkRuntime: ManagedInstrument["sdkRuntime"];
          if (isKinesis) {
            const sourceText = decodePythonSource(sourceBytes);
            const missingEvidence = [
              ["pylablib Thorlabs import", /pylablib\.devices\s+import\s+Thorlabs/],
              ["KinesisMotor", /Thorlabs\.KinesisMotor\s*\(/],
              ["get_position", /\.get_position\s*\(/],
              ["close", /\.close\s*\(/],
            ].filter(([, pattern]) => !(pattern as RegExp).test(sourceText)).map(([label]) => label);
            if (missingEvidence.length > 0) {
              throw new Error(`Reviewed KCube source is missing required SDK evidence: ${missingEvidence.join(", ")}.`);
            }
            const pythonExecutable = assertExecutableFile(requiredString(input.python_executable, "python_executable"));
            const workerPath = ensureThorlabsKinesisWorker(storageRoot);
            sdkRuntime = {
              provider: "thorlabs_kinesis",
              pythonExecutable,
              serialNumber: serialNumber!,
              workerPath,
            };
          }
          if (
            input.operation === "install_sg384_readonly_controls"
            || input.operation === "install_sg384_safe_controls"
          ) {
            const sourceText = decodePythonSource(sourceBytes);
            const missingCommands = ["FREQ?", "AMPR?", "ENBR?"].filter(
              (command) => !new RegExp(`[\"']${command.replace("?", "\\?")}[\"']`).test(sourceText),
            );
            if (missingCommands.length > 0) {
              throw new Error(`Reviewed SG384 source is missing required read commands: ${missingCommands.join(", ")}.`);
            }
            if (input.operation === "install_sg384_safe_controls" && !/["']ENBL\?["']/.test(sourceText)) {
              throw new Error("Reviewed SG384 source is missing required front BNC read command: ENBL?.");
            }
            if (identityParts(expectedIdentity).model.toUpperCase() !== "SG384") {
              throw new Error("SG384 control installation requires an SG384 expected identity.");
            }
            if (input.operation === "install_sg384_safe_controls") {
              const requiredWriteEvidence: Array<[string, RegExp]> = [
                ["SetFreq", /def\s+SetFreq\s*\(/],
                ["SetRFAmplitude", /def\s+SetRFAmplitude\s*\(/],
                ["ON_RFOutput", /def\s+ON_RFOutput\s*\(/],
                ["OFF_RFOutput", /def\s+OFF_RFOutput\s*\(/],
                ["FREQ", /[\"']FREQ[\"']/],
                ["AMPR", /[\"']AMPR[\"']/],
                ["ENBR 1", /[\"']ENBR 1[\"']/],
                ["ENBR 0", /[\"']ENBR 0[\"']/],
              ];
              const missingWriteEvidence = requiredWriteEvidence
                .filter(([, pattern]) => !pattern.test(sourceText))
                .map(([label]) => label);
              if (missingWriteEvidence.length > 0) {
                throw new Error(`Reviewed SG384 source is missing required write evidence: ${missingWriteEvidence.join(", ")}.`);
              }
            }
          }

          let safetyPolicy: ManagedInstrument["safetyPolicy"];
          if (input.operation === "install_sg384_safe_controls") {
            if (input.confirm !== true) throw new Error("Explicit confirmation is required for SG384 writable controls.");
            if (
              input.frequency_min_hz !== SG384_FREQUENCY_MIN_HZ
              || input.frequency_max_hz !== SG384_FREQUENCY_MAX_HZ
              || input.rf_power_min_dbm !== SG384_RF_POWER_MIN_DBM
              || input.rf_power_max_dbm_exclusive !== SG384_RF_POWER_MAX_DBM_EXCLUSIVE
              || input.safe_rf_output_enabled !== false
            ) {
              throw new Error(
                "SG384 safety policy must be 950 kHz to 4.05 GHz, -110 dBm to strictly below 7 dBm, with Type-N RF and front BNC RF outputs OFF as the safe state.",
              );
            }
            safetyPolicy = {
              frequencyMinHz: SG384_FREQUENCY_MIN_HZ,
              frequencyMaxHz: SG384_FREQUENCY_MAX_HZ,
              rfPowerMinDbm: SG384_RF_POWER_MIN_DBM,
              rfPowerMaxDbmExclusive: SG384_RF_POWER_MAX_DBM_EXCLUSIVE,
              safeRfOutputEnabled: false,
            };
          }

          const sourceDirectory = join(storageRoot, "sources", actualDigest);
          const frozenSourcePath = join(sourceDirectory, basename(sourceFile));
          if (existsSync(frozenSourcePath)) {
            if (sha256(readFileSync(frozenSourcePath)) !== actualDigest) {
              throw new Error("Frozen source evidence does not match its recorded digest.");
            }
          } else {
            atomicWrite(frozenSourcePath, sourceBytes);
          }
          const frozenSource: FrozenSource = {
            originalPath: resolve(sourceFile),
            frozenPath: frozenSourcePath,
            sha256: actualDigest,
          };
          const baseSpec: Omit<ManagedInstrument, "adapterPath" | "source"> = {
            kind: input.operation === "install_sg384_safe_controls"
              ? "sg384-safe-controls"
              : input.operation === "install_sg384_readonly_controls"
                ? "sg384-readonly-controls"
                : input.operation === "install_thorlabs_kinesis_readonly"
                  ? "thorlabs-kinesis-readonly"
                  : "readonly-visa-identity",
            name: instrumentName,
            deviceRole: input.device_role?.trim() || "instrument",
            address,
            expectedIdentity,
            safetyPolicy,
            sdkRuntime,
          };
          const adapterPath = join(storageRoot, "adapters", `${input.instrument_name}.py`);
          atomicWrite(
            adapterPath,
            input.operation === "install_sg384_safe_controls"
              ? renderSg384SafeAdapter(baseSpec, frozenSource, safetyPolicy!)
              : input.operation === "install_sg384_readonly_controls"
                ? renderSg384ReadonlyAdapter(baseSpec, frozenSource)
                : input.operation === "install_thorlabs_kinesis_readonly"
                  ? renderThorlabsKinesisAdapter(baseSpec, frozenSource)
                  : renderAdapter(baseSpec, frozenSource),
          );

          const manifest = loadManifest(manifestPath);
          const installed: ManagedInstrument = { ...baseSpec, adapterPath, source: frozenSource };
          manifest.instruments = manifest.instruments
            .filter((entry) => entry.name !== installed.name)
            .concat(installed)
            .sort((left, right) => left.name.localeCompare(right.name));
          atomicWrite(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
          atomicWrite(startupPath, renderStartup(manifestPath));

          return result({
            status: "installed",
            instrument: installed,
            manifestPath,
            startupPath,
            sourceExecuted: false,
            hardwareContacted: false,
            capabilities: input.operation === "install_sg384_readonly_controls"
              || input.operation === "install_sg384_safe_controls"
              ? ["live_identity", "frequency", "rf_power", "rf_output_enabled"]
              : input.operation === "install_thorlabs_kinesis_readonly"
                ? ["live_identity", "model", "firmware", "position_mm", "connection_state"]
                : ["live_identity"],
            writableParameters: input.operation === "install_sg384_safe_controls"
              ? ["frequency", "rf_power", "rf_output_enabled"]
              : [],
            restartRequired: true,
          });
        }

        if (input.confirm !== true) throw new Error("Explicit confirmation is required.");
        const profilePath = resolve(requiredString(input.profile_file, "profile_file"));
        if (!isWithin(profilePath, profilesRoot)) {
          throw new Error(`instrMCP profile must be under ${profilesRoot}.`);
        }
        const profileBytes = assertRegularFile(profilePath, MAX_PROFILE_BYTES, "instrMCP profile");
        const profileText = new TextDecoder("utf-8", { fatal: true }).decode(profileBytes);
        const document = parseDocument(profileText);
        if (document.errors.length > 0) throw new Error(`Invalid instrMCP profile YAML: ${document.errors[0]!.message}`);
        const previousStartupFile = document.getIn(["jupyter", "startup_file"]);
        document.setIn(["jupyter", "startup_file"], startupPath);
        const backupPath = `${profilePath}.pre-qdevbot-station-agent.bak`;
        if (!existsSync(backupPath)) atomicWrite(backupPath, profileBytes);
        atomicWrite(profilePath, document.toString());
        return result({
          status: "activated",
          profilePath,
          previousStartupFile: typeof previousStartupFile === "string" ? previousStartupFile : null,
          startupPath,
          backupPath,
          restartRequired: true,
        });
      } catch (error) {
        return result({
          status: "error",
          message: error instanceof Error ? error.message : String(error),
        });
      }
    },
  } as ToolDefinition;
}
