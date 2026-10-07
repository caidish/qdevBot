import type { DesktopStationDriverTransport } from "../../../../../src/desktop/contract";

export interface DriverStarterInput {
  className: string;
  manufacturer: string;
  model: string;
  transport: DesktopStationDriverTransport;
  resourceAddress?: string;
}

export interface DriverStarter {
  source: string;
  dependencies: string[];
  connectivity: "visa-read-only-idn" | "implementation-required";
}

const PYTHON_CLASS = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;

/**
 * Generate a reviewable QCoDeS starter without inventing vendor commands.
 * VISA-family resources get one read-only *IDN? parameter; every other
 * transport receives an explicit implementation-required identity method.
 */
export function buildDriverStarter(input: DriverStarterInput): DriverStarter {
  if (!PYTHON_CLASS.test(input.className)) throw new Error("Enter a valid Python class name before generating.");
  if (!input.manufacturer.trim() || !input.model.trim()) throw new Error("Manufacturer and model are required before generating.");
  const address = input.resourceAddress?.trim() ?? "";
  const visaFamily = input.transport === "visa" || /^(?:ASRL|USB|TCPIP)\d*::/i.test(address);
  const evidence = `${input.manufacturer.trim()} ${input.model.trim()}`;

  if (visaFamily) {
    return {
      dependencies: ["qcodes==0.56.0", "pyvisa"],
      connectivity: "visa-read-only-idn",
      source: `from qcodes.instrument import VisaInstrument\n\n\nclass ${input.className}(VisaInstrument):\n    \"\"\"Reviewable starter for ${pythonString(evidence)}.\"\"\"\n\n    def __init__(self, name: str, address: str, **kwargs):\n        super().__init__(name, address, **kwargs)\n        self.add_parameter(\n            \"identity\",\n            label=\"Read-only identity\",\n            get_cmd=\"*IDN?\",\n        )\n`,
    };
  }

  return {
    dependencies: ["qcodes==0.56.0"],
    connectivity: "implementation-required",
    source: `from qcodes.instrument import Instrument\n\n\nclass ${input.className}(Instrument):\n    \"\"\"Reviewable starter for ${pythonString(evidence)}.\n\n    No vendor command was inferred. Implement _read_identity from the\n    referenced device manual before authorizing this driver for execution.\n    \"\"\"\n\n    def __init__(self, name: str, address: str | None = None, **kwargs):\n        super().__init__(name, **kwargs)\n        self.address = address\n        self.add_parameter(\n            \"identity\",\n            label=\"Read-only identity\",\n            get_cmd=self._read_identity,\n        )\n\n    def _read_identity(self) -> str:\n        raise RuntimeError(\n            \"Implement the documented read-only identity query before execution\"\n        )\n`,
  };
}

function pythonString(value: string): string {
  return value.replace(/\\/g, "\\\\").replace(/\"/g, "\\\"").replace(/[\r\n]+/g, " ");
}
