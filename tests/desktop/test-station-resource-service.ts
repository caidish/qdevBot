import { mkdtempSync, readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { rmSync } from "node:fs";
import { DesktopStationResourceService, type DesktopResourceDiscoveryPart } from "../../src/desktop/station-resource-service.js";

function part(
  resources: DesktopResourceDiscoveryPart["resources"] = [],
  unavailableReason?: string,
): DesktopResourceDiscoveryPart {
  return { resources, unavailableReason };
}

function visa(address = "USB0::0x1234::0x5678::SERIAL::INSTR") {
  return {
    kind: "visa" as const,
    address,
    displayName: address,
    source: "test VISA enumeration",
    identityQuerySupported: true,
  };
}

function makeService(input?: {
  visa?: DesktopResourceDiscoveryPart;
  serial?: DesktopResourceDiscoveryPart;
  usb?: DesktopResourceDiscoveryPart;
  identity?: (address: string) => string;
}) {
  const root = mkdtempSync(join(tmpdir(), "qdevbot-resource-service-"));
  ownedRoots.add(root);
  const ledgerPath = join(root, "operations.jsonl");
  const identity = vi.fn(input?.identity ?? (() => "QDEV,SAFE-SIM,1,1.0\n"));
  const visaDiscovery = vi.fn(() => input?.visa ?? part([visa()]));
  const serialDiscovery = vi.fn(() => input?.serial ?? part());
  const usbDiscovery = vi.fn(() => input?.usb ?? part());
  const service = new DesktopStationResourceService({
    pythonPath: () => "/not/invoked/python",
    ledgerPath,
    visaDiscovery,
    serialDiscovery,
    usbDiscovery,
    identityQuery: identity,
  });
  return { service, ledgerPath, identity, visaDiscovery, serialDiscovery, usbDiscovery };
}

const ownedRoots = new Set<string>();
afterEach(() => {
  for (const root of ownedRoots) rmSync(root, { recursive: true, force: true });
  ownedRoots.clear();
});

function readLedger(path: string) {
  try {
    return readFileSync(path, "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line));
  } catch {
    return [];
  }
}

describe("DesktopStationResourceService", () => {
  it("enumerates low-risk sources without sending an identity command or scanning an explicit TCP target", () => {
    const { service, identity, visaDiscovery, serialDiscovery, usbDiscovery } = makeService({
      serial: part([{
        kind: "serial",
        address: "/dev/cu.usb-test",
        displayName: "/dev/cu.usb-test",
        source: "test node enumeration",
        identityQuerySupported: false,
      }]),
      usb: part([{
        kind: "usb",
        address: "0x1234:0x5678:SERIAL",
        displayName: "Test USB device",
        source: "test metadata enumeration",
        identityQuerySupported: false,
      }]),
    });

    const result = service.discover({ host: "192.0.2.10", port: 5025 });

    expect(visaDiscovery).toHaveBeenCalledOnce();
    expect(serialDiscovery).toHaveBeenCalledOnce();
    expect(usbDiscovery).toHaveBeenCalledOnce();
    expect(identity).not.toHaveBeenCalled();
    expect(result.policy).toEqual({
      networkScanPerformed: false,
      deviceCommandSent: false,
      identityQueryRequiresConfirmation: true,
    });
    expect(result.resources).toEqual(expect.arrayContaining([
      expect.objectContaining({ kind: "visa", identityQuerySupported: true }),
      expect.objectContaining({ kind: "serial", identityQuerySupported: false }),
      expect.objectContaining({ kind: "usb", identityQuerySupported: false }),
      expect.objectContaining({
        kind: "tcp",
        address: "192.0.2.10:5025",
        source: "user-supplied (not scanned or connected)",
        identityQuerySupported: false,
      }),
    ]));
  });

  it("requires a fresh explicit confirmation and sends only the fixed VISA identity query", () => {
    const { service, identity, ledgerPath } = makeService({
      identity: (address) => `QDEV,${address},\u0000MODEL,1.0\n`,
    });
    const discovery = service.discover();
    const resource = discovery.resources[0]!;

    expect(() => service.identityQuery({
      discoveryId: discovery.discoveryId,
      resourceId: resource.resourceId,
      confirmed: false,
    })).toThrow(/explicit confirmation/i);
    expect(identity).not.toHaveBeenCalled();
    expect(readLedger(ledgerPath)).toEqual([]);

    const result = service.identityQuery({
      discoveryId: discovery.discoveryId,
      resourceId: resource.resourceId,
      confirmed: true,
    });

    expect(identity).toHaveBeenCalledOnce();
    expect(identity).toHaveBeenCalledWith(resource.address);
    expect(result.query).toBe("*IDN?");
    expect(result.identity).toBe(`QDEV,${resource.address},MODEL,1.0`);
    expect(readLedger(ledgerPath).map((entry) => entry.phase)).toEqual([
      "before-send",
      "sent",
      "result-received",
      "committed",
    ]);
    expect(readLedger(ledgerPath)[0].details.query).toBe("*IDN?");
  });

  it("CONNECT-RESOURCE-1 executes a reviewed Station VISA identity query with exact immutable authority in the operation ledger", () => {
    const { service, identity, ledgerPath } = makeService();
    const address = "USB0::0x1234::0x5678::SERIAL::INSTR";
    const resourceId = `visa-${createHash("sha256").update(address).digest("hex").slice(0, 20)}`;
    const authority = {
      stationId: `qdst_${"1".repeat(64)}`,
      stationRevisionId: "1".repeat(64),
      driverRevisionId: "2".repeat(64),
      sourceSha256: "3".repeat(64),
    };

    const result = service.queryReviewedVisaIdentity({
      resource: { kind: "visa", resourceId, address },
      ...authority,
      query: "*IDN?",
    });

    expect(identity).toHaveBeenCalledOnce();
    expect(identity).toHaveBeenCalledWith(address);
    expect(result).toMatchObject({ identity: "QDEV,SAFE-SIM,1,1.0", query: "*IDN?" });
    const entries = readLedger(ledgerPath);
    expect(entries.map((entry) => entry.phase)).toEqual(["before-send", "sent", "result-received", "committed"]);
    expect(entries[0].details).toMatchObject({
      source: "station-driver",
      resourceId,
      address,
      query: "*IDN?",
      ...authority,
    });
  });

  it("CONNECT-RESOURCE-2 rejects forged reviewed resource identity and non-fixed commands before I/O or ledger mutation", () => {
    const { service, identity, ledgerPath } = makeService();
    const base = {
      resource: { kind: "visa" as const, resourceId: "visa-forged", address: "USB0::1::INSTR" },
      stationId: `qdst_${"1".repeat(64)}`,
      stationRevisionId: "1".repeat(64),
      driverRevisionId: "2".repeat(64),
      sourceSha256: "3".repeat(64),
    };

    expect(() => service.queryReviewedVisaIdentity({ ...base, query: "*IDN?" })).toThrow(/immutable address/i);
    expect(() => service.queryReviewedVisaIdentity({ ...base, query: "*RST" as "*IDN?" })).toThrow(/fixed/i);
    expect(identity).not.toHaveBeenCalled();
    expect(readLedger(ledgerPath)).toEqual([]);
  });

  it("rejects expired, foreign, and unsupported resources without any device command", () => {
    const { service, identity } = makeService();
    const discovery = service.discover({ host: "instrument.example", port: 5025 });
    const tcp = discovery.resources.find((resource) => resource.kind === "tcp")!;

    expect(() => service.identityQuery({
      discoveryId: "not-a-discovery",
      resourceId: tcp.resourceId,
      confirmed: true,
    })).toThrow(/expired/i);
    expect(() => service.identityQuery({
      discoveryId: discovery.discoveryId,
      resourceId: "foreign-resource",
      confirmed: true,
    })).toThrow(/not present/i);
    expect(() => service.identityQuery({
      discoveryId: discovery.discoveryId,
      resourceId: tcp.resourceId,
      confirmed: true,
    })).toThrow(/no generic reviewed identity query/i);
    expect(identity).not.toHaveBeenCalled();
  });

  it("records failures without a committed phase and never records the identity response", () => {
    const { service, ledgerPath } = makeService({
      identity: () => {
        throw new Error("VISA timeout for token=must-not-leak");
      },
    });
    const discovery = service.discover();

    expect(() => service.identityQuery({
      discoveryId: discovery.discoveryId,
      resourceId: discovery.resources[0]!.resourceId,
      confirmed: true,
    })).toThrow(/VISA timeout/);

    const entries = readLedger(ledgerPath);
    expect(entries.map((entry) => entry.phase)).toEqual(["before-send", "sent", "failed"]);
    expect(entries.some((entry) => entry.phase === "committed")).toBe(false);
    expect(JSON.stringify(entries)).not.toContain("must-not-leak");
  });

  it("reports unavailable interfaces and deduplicates resources without inventing support", () => {
    const duplicate = visa();
    const { service } = makeService({
      visa: part([duplicate, duplicate], "VISA backend unavailable"),
      serial: part([], "No serial nodes"),
      usb: part([], "USB metadata unavailable"),
    });

    const result = service.discover();

    expect(result.resources).toHaveLength(1);
    expect(result.unavailable).toEqual([
      { kind: "visa", reason: "VISA backend unavailable" },
      { kind: "serial", reason: "No serial nodes" },
      { kind: "usb", reason: "USB metadata unavailable" },
    ]);
  });

  it.each([
    { host: "", port: 5025 },
    { host: "https://instrument.example", port: 5025 },
    { host: "user@instrument.example", port: 5025 },
    { host: "instrument.example?token=secret", port: 5025 },
    { host: "instrument example", port: 5025 },
    { host: "instrument.example", port: 0 },
    { host: "instrument.example", port: 65_536 },
    { host: "instrument.example", port: 12.5 },
  ])("rejects unsafe explicit TCP input %#", (explicitTcp) => {
    const { service, identity } = makeService();
    expect(() => service.discover(explicitTcp)).toThrow(/requires a host/i);
    expect(identity).not.toHaveBeenCalled();
  });

  it("requires a new confirmed operation for every repeated identity query", () => {
    const { service, identity, ledgerPath } = makeService();
    const discovery = service.discover();
    const input = {
      discoveryId: discovery.discoveryId,
      resourceId: discovery.resources[0]!.resourceId,
      confirmed: true,
    };

    const first = service.identityQuery(input);
    const second = service.identityQuery(input);

    expect(first.operationId).not.toBe(second.operationId);
    expect(identity).toHaveBeenCalledTimes(2);
    expect(readLedger(ledgerPath).filter((entry) => entry.phase === "before-send")).toHaveLength(2);
    expect(readLedger(ledgerPath).filter((entry) => entry.phase === "committed")).toHaveLength(2);
  });
});
