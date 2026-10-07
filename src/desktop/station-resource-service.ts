import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type {
  DesktopStationResource,
  DesktopStationResourceDiscovery,
} from "./contract.js";
import { DesktopOperationLedger } from "./operation-ledger.js";
import { isolatedExecutablePath, platformSystemEnvironment, windowsSystemExecutable } from "./platform-filesystem.js";
import { qdevbotHome } from "../qdevbot-home.js";

export interface DesktopResourceDiscoveryPart {
  resources: Array<Omit<DesktopStationResource, "resourceId">>;
  unavailableReason?: string;
}

export interface DesktopStationResourceServiceOptions {
  pythonPath: () => string;
  ledgerPath?: string;
  visaDiscovery?: () => DesktopResourceDiscoveryPart;
  serialDiscovery?: () => DesktopResourceDiscoveryPart;
  usbDiscovery?: () => DesktopResourceDiscoveryPart;
  identityQuery?: (resourceAddress: string) => string;
}

function resourceId(kind: DesktopStationResource["kind"], address: string): string {
  return `${kind}-${createHash("sha256").update(address).digest("hex").slice(0, 20)}`;
}

function sanitizeIdentity(value: string): string {
  return value.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, "").trim().slice(0, 1024);
}

function explicitTcpResource(input: { host: string; port: number }): Omit<DesktopStationResource, "resourceId"> {
  const host = input.host.trim();
  if (
    !host
    || host.length > 253
    || /[\s/@?#]/.test(host)
    || host.includes("://")
    || !Number.isInteger(input.port)
    || input.port < 1
    || input.port > 65_535
  ) {
    throw new Error("Explicit TCP resource requires a host without URL syntax and a port from 1 to 65535.");
  }
  return {
    kind: "tcp",
    displayName: `${host}:${input.port}`,
    address: `${host}:${input.port}`,
    source: "user-supplied (not scanned or connected)",
    identityQuerySupported: false,
  };
}

/** Low-risk discovery. Device commands are sent only by confirmed identityQuery(). */
export class DesktopStationResourceService {
  private readonly ledger: DesktopOperationLedger;
  private readonly visaDiscovery: () => DesktopResourceDiscoveryPart;
  private readonly serialDiscovery: () => DesktopResourceDiscoveryPart;
  private readonly usbDiscovery: () => DesktopResourceDiscoveryPart;
  private readonly identityQueryRunner: (resourceAddress: string) => string;
  private readonly discoveries = new Map<string, DesktopStationResourceDiscovery>();

  constructor(private readonly options: DesktopStationResourceServiceOptions) {
    this.ledger = new DesktopOperationLedger(
      options.ledgerPath ?? join(qdevbotHome(), "logs", "station-assistant-operations.jsonl"),
    );
    this.visaDiscovery = options.visaDiscovery ?? (() => this.discoverVisa());
    this.serialDiscovery = options.serialDiscovery ?? (() => this.discoverSerial());
    this.usbDiscovery = options.usbDiscovery ?? (() => this.discoverUsb());
    this.identityQueryRunner = options.identityQuery ?? ((address) => this.queryVisaIdentity(address));
  }

  discover(explicitTcp?: { host: string; port: number }): DesktopStationResourceDiscovery {
    const parts: Array<{ kind: "visa" | "serial" | "usb"; result: DesktopResourceDiscoveryPart }> = [
      { kind: "visa", result: this.visaDiscovery() },
      { kind: "serial", result: this.serialDiscovery() },
      { kind: "usb", result: this.usbDiscovery() },
    ];
    const raw = parts.flatMap((part) => part.result.resources);
    if (explicitTcp) raw.push(explicitTcpResource(explicitTcp));
    const resources = raw.map((resource) => ({
      ...resource,
      resourceId: resourceId(resource.kind, resource.address),
    }));
    const unique = [...new Map(resources.map((resource) => [`${resource.kind}\0${resource.address}`, resource])).values()];
    const discovery: DesktopStationResourceDiscovery = {
      discoveryId: randomUUID(),
      discoveredAt: new Date().toISOString(),
      resources: unique,
      unavailable: parts.flatMap((part) => part.result.unavailableReason
        ? [{ kind: part.kind, reason: part.result.unavailableReason }]
        : []),
      policy: {
        networkScanPerformed: false,
        deviceCommandSent: false,
        identityQueryRequiresConfirmation: true,
      },
    };
    this.discoveries.set(discovery.discoveryId, discovery);
    while (this.discoveries.size > 20) this.discoveries.delete(this.discoveries.keys().next().value!);
    return structuredClone(discovery);
  }

  identityQuery(input: { discoveryId: string; resourceId: string; confirmed: boolean }) {
    if (!input.confirmed) throw new Error("Explicit confirmation is required before an identity query.");
    const discovery = this.discoveries.get(input.discoveryId);
    if (!discovery) throw new Error("Resource discovery expired; discover visible resources again.");
    const resource = discovery.resources.find((candidate) => candidate.resourceId === input.resourceId);
    if (!resource) throw new Error("Resource was not present in the confirmed discovery result.");
    if (resource.kind !== "visa" || !resource.identityQuerySupported) {
      throw new Error("This resource has no generic reviewed identity query; use driver-specific review instead.");
    }
    return this.executeVisaIdentityQuery(resource, { source: "discovery" });
  }

  /** Execute the same fixed read-only query against an immutable resource
   * already bound to a reviewed Station driver revision. No discovery or
   * caller-provided command is accepted at this boundary. */
  queryReviewedVisaIdentity(input: {
    resource: { kind: "visa"; resourceId: string; address: string };
    stationId: string;
    stationRevisionId: string;
    driverRevisionId: string;
    sourceSha256: string;
    query: "*IDN?";
  }) {
    if (input.query !== "*IDN?") throw new Error("Only the fixed reviewed VISA identity query is allowed.");
    if (input.resource.resourceId !== resourceId("visa", input.resource.address)) {
      throw new Error("Reviewed VISA resource identity does not match its immutable address.");
    }
    return this.executeVisaIdentityQuery({
      ...input.resource,
      displayName: input.resource.address,
      source: "immutable reviewed Station driver evidence",
      identityQuerySupported: true,
    }, {
      source: "station-driver",
      stationId: input.stationId,
      stationRevisionId: input.stationRevisionId,
      driverRevisionId: input.driverRevisionId,
      sourceSha256: input.sourceSha256,
    });
  }

  private executeVisaIdentityQuery(
    resource: DesktopStationResource,
    context: Record<string, unknown>,
  ) {
    const operationId = randomUUID();
    this.ledger.append({
      operationId,
      kind: "identity-query",
      phase: "before-send",
      details: { resourceId: resource.resourceId, address: resource.address, query: "*IDN?", ...context },
    });
    try {
      this.ledger.append({ operationId, kind: "identity-query", phase: "sent" });
      const identity = sanitizeIdentity(this.identityQueryRunner(resource.address));
      if (!identity) throw new Error("Instrument returned an empty identity response.");
      this.ledger.append({
        operationId,
        kind: "identity-query",
        phase: "result-received",
        details: { responseLength: identity.length },
      });
      this.ledger.append({ operationId, kind: "identity-query", phase: "committed" });
      return { resource: structuredClone(resource), identity, query: "*IDN?" as const, operationId };
    } catch (error) {
      this.ledger.append({
        operationId,
        kind: "identity-query",
        phase: "failed",
        details: { summary: error instanceof Error ? error.message : String(error) },
      });
      throw error;
    }
  }

  private discoverVisa(): DesktopResourceDiscoveryPart {
    const script = [
      "import json",
      "try:",
      "    import pyvisa",
      "    manager = pyvisa.ResourceManager()",
      "    try:",
      "        # Enumerate only local/non-network VISA interface families. TCPIP is",
      "        # intentionally absent: explicit network targets are user supplied.",
      "        patterns = ('ASRL?*::INSTR', 'USB?*::INSTR', 'GPIB?*::INSTR', 'PXI?*::INSTR', 'VXI?*::INSTR')",
      "        names = sorted({name for pattern in patterns for name in manager.list_resources(pattern)})",
      "        resources = [{'address': name, 'displayName': name} for name in names]",
      "        print(json.dumps({'resources': resources}))",
      "    finally:",
      "        manager.close()",
      "except Exception as exc:",
      "    print(json.dumps({'resources': [], 'error': f'{type(exc).__name__}: {exc}'}))",
    ].join("\n");
    try {
      const pythonPath = this.options.pythonPath();
      const output = execFileSync(pythonPath, ["-I", "-c", script], {
        windowsHide: true,
        encoding: "utf8",
        timeout: 10_000,
        env: { ...platformSystemEnvironment(homedir()), HOME: homedir(), PATH: isolatedExecutablePath(pythonPath), PYTHONNOUSERSITE: "1" },
      });
      const result = JSON.parse(output.trim()) as {
        resources?: Array<{ address?: unknown; displayName?: unknown }>;
        error?: unknown;
      };
      return {
        resources: (result.resources ?? []).flatMap((item) => (
          typeof item.address === "string" && typeof item.displayName === "string"
            ? [{ kind: "visa" as const, address: item.address, displayName: item.displayName, source: "PyVISA local-interface enumeration (TCPIP not queried)", identityQuerySupported: true }]
            : []
        )),
        unavailableReason: typeof result.error === "string" ? result.error : undefined,
      };
    } catch (error) {
      return { resources: [], unavailableReason: error instanceof Error ? error.message : String(error) };
    }
  }

  private discoverSerial(): DesktopResourceDiscoveryPart {
    if (process.platform === "win32") {
      return this.discoverWindowsPnP(
        "Get-CimInstance Win32_SerialPort | Select-Object DeviceID,Name | ConvertTo-Json -Compress",
        "serial",
      );
    }
    if (!existsSync("/dev")) return { resources: [], unavailableReason: "/dev is unavailable." };
    const paths = readdirSync("/dev")
      .filter((name) => /^(?:cu|tty)\./.test(name))
      .map((name) => `/dev/${name}`);
    return {
      resources: paths.map((path) => ({
        kind: "serial" as const,
        address: path,
        displayName: path,
        source: "macOS /dev enumeration (not opened)",
        identityQuerySupported: false,
      })),
      unavailableReason: paths.length === 0 ? "No macOS serial device nodes are visible." : undefined,
    };
  }

  private discoverUsb(): DesktopResourceDiscoveryPart {
    if (process.platform === "win32") {
      return this.discoverWindowsPnP(
        "Get-CimInstance Win32_PnPEntity -Filter \"PNPClass='USB'\" | Select-Object DeviceID,Name | ConvertTo-Json -Compress",
        "usb",
      );
    }
    try {
      const output = execFileSync("/usr/sbin/system_profiler", ["SPUSBDataType", "-json"], {
        windowsHide: true,
        encoding: "utf8",
        timeout: 20_000,
        maxBuffer: 4 * 1024 * 1024,
        env: { PATH: "/usr/bin:/bin:/usr/sbin:/sbin" },
      });
      const root = JSON.parse(output) as unknown;
      const resources: Array<Omit<DesktopStationResource, "resourceId">> = [];
      const visit = (value: unknown) => {
        if (Array.isArray(value)) {
          value.forEach(visit);
          return;
        }
        if (!value || typeof value !== "object") return;
        const record = value as Record<string, unknown>;
        const name = typeof record._name === "string" ? record._name : undefined;
        const vendor = typeof record.vendor_id === "string" ? record.vendor_id : undefined;
        const product = typeof record.product_id === "string" ? record.product_id : undefined;
        const serial = typeof record.serial_num === "string" ? record.serial_num : undefined;
        if (name && (vendor || product || serial)) {
          const address = [vendor, product, serial].filter(Boolean).join(":") || name;
          resources.push({
            kind: "usb",
            address,
            displayName: name,
            source: "macOS system_profiler SPUSBDataType (not opened)",
            identityQuerySupported: false,
          });
        }
        Object.values(record).forEach(visit);
      };
      visit(root);
      return {
        resources,
        unavailableReason: resources.length === 0 ? "No USB device metadata is visible." : undefined,
      };
    } catch (error) {
      return { resources: [], unavailableReason: error instanceof Error ? error.message : String(error) };
    }
  }

  private discoverWindowsPnP(
    command: string,
    kind: "serial" | "usb",
  ): DesktopResourceDiscoveryPart {
    try {
      // Absolute %SystemRoot% path and a fixed PATH, mirroring how the macOS
      // branch pins /usr/sbin/system_profiler: discovery must not be hijackable.
      const powershell = windowsSystemExecutable("System32\\WindowsPowerShell\\v1.0\\powershell.exe");
      const output = execFileSync(powershell, [
        "-NoLogo",
        "-NoProfile",
        "-NonInteractive",
        "-Command",
        command,
      ], {
        encoding: "utf8",
        timeout: 20_000,
        maxBuffer: 4 * 1024 * 1024,
        windowsHide: true,
        env: { ...platformSystemEnvironment(), PATH: isolatedExecutablePath(powershell) },
      });
      const parsed = output.trim() ? JSON.parse(output) as unknown : [];
      const entries = Array.isArray(parsed) ? parsed : [parsed];
      const resources = entries.flatMap((value) => {
        if (!value || typeof value !== "object") return [];
        const item = value as { DeviceID?: unknown; Name?: unknown };
        if (typeof item.DeviceID !== "string" || typeof item.Name !== "string") return [];
        return [{
          kind,
          address: item.DeviceID,
          displayName: item.Name,
          source: `Windows PnP ${kind} metadata (not opened)`,
          identityQuerySupported: false,
        }];
      });
      return {
        resources,
        unavailableReason: resources.length === 0 ? `No Windows ${kind} device metadata is visible.` : undefined,
      };
    } catch (error) {
      return { resources: [], unavailableReason: error instanceof Error ? error.message : String(error) };
    }
  }

  private queryVisaIdentity(address: string): string {
    const script = [
      "import pyvisa, sys",
      "manager = pyvisa.ResourceManager()",
      "instrument = None",
      "try:",
      "    instrument = manager.open_resource(sys.argv[1], open_timeout=2000)",
      "    instrument.timeout = 2000",
      "    print(instrument.query('*IDN?'), end='')",
      "finally:",
      "    if instrument is not None: instrument.close()",
      "    manager.close()",
    ].join("\n");
    const pythonPath = this.options.pythonPath();
    return execFileSync(pythonPath, ["-I", "-c", script, address], {
      windowsHide: true,
      encoding: "utf8",
      timeout: 5_000,
      maxBuffer: 16 * 1024,
      env: { ...platformSystemEnvironment(homedir()), HOME: homedir(), PATH: isolatedExecutablePath(pythonPath), PYTHONNOUSERSITE: "1" },
    });
  }
}
