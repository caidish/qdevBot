import { describe, expect, it } from "vitest";
import { buildDriverStarter } from "../../desktop/webview/src/features/station/driver-starter";

describe("Station Driver Assistant starter generation", () => {
  it("generates a VISA QCoDeS driver with exactly one read-only identity query", () => {
    const starter = buildDriverStarter({
      className: "ExampleDmm",
      manufacturer: "Example Instruments",
      model: "DMM-1",
      transport: "visa",
      resourceAddress: "USB0::0x1AB1::INSTR",
    });

    expect(starter.connectivity).toBe("visa-read-only-idn");
    expect(starter.dependencies).toEqual(["qcodes==0.56.0", "pyvisa"]);
    expect(starter.source).toContain("class ExampleDmm(VisaInstrument)");
    expect(starter.source.match(/\*IDN\?/g)).toHaveLength(1);
    expect(starter.source).not.toMatch(/write\(|set_cmd|reset|\*RST/i);
  });

  it("refuses to hallucinate commands for an unsupported transport", () => {
    const starter = buildDriverStarter({
      className: "SerialMeter",
      manufacturer: "Lab Devices",
      model: "Meter 2",
      transport: "serial",
      resourceAddress: "/dev/cu.usbserial-1",
    });

    expect(starter.connectivity).toBe("implementation-required");
    expect(starter.source).toContain("No vendor command was inferred");
    expect(starter.source).toContain("Implement the documented read-only identity query");
    expect(starter.source).not.toMatch(/\*IDN\?|write\(|set_cmd|reset|\*RST/i);
  });

  it("rejects a class-name injection before generating source", () => {
    expect(() => buildDriverStarter({
      className: "Driver:\n    pass",
      manufacturer: "Example",
      model: "X",
      transport: "visa",
    })).toThrow(/valid Python class name/);
  });
});
