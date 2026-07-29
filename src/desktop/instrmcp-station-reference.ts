/**
 * Audited fallback copied from instrMCP origin/main at the revision below.
 * Desktop prefers a configured/synced repository, but packaged builds use
 * this reference instead of inventing a QCoDeS Station shape.
 */
export const BUNDLED_INSTRMCP_REVISION = "7f5d8544dc107da995e0f99f78b19083dd005f49";
export const BUNDLED_INSTRMCP_REF = "origin/main";
export const BUNDLED_INSTRMCP_STATION_PATH = "config/station.yaml";
export const BUNDLED_INSTRMCP_STATION_SHA256 = "e09aa4f05e73715f751422339459a56d47dd777a03f7163edc7af3460b34cee4";
export const BUNDLED_INSTRMCP_STATION_YAML = `# Standard QCoDeS Station Configuration
# This file uses the official QCoDeS station YAML format
#
# IMPORTANT: This configuration file uses the instrMCP_PATH environment variable
# Set this variable to point to your instrMCP installation directory:
#   export instrMCP_PATH="/path/to/your/instrMCP"
# Add this line to your shell configuration file (~/.bashrc, ~/.zshrc, etc.)

instruments:
  # Mock instruments for testing and development
  mock_dac1:
    type: qcodes.instrument_drivers.mock_instruments.MockDAC
    init:
      num_channels: 2
    parameters:
      ch01.voltage:
        alias: gate1
        label: Gate 1 Voltage
        unit: V
        limits: [-10.0, 10.0]
        initial_value: 0.1
        monitor: true
      ch02.voltage:
        alias: gate2
        label: Gate 2 Voltage
        unit: V
        limits: [-10.0, 10.0]
        initial_value: 0.2
${"        "}
  mock_dac2:
    type: qcodes.instrument_drivers.mock_instruments.MockDAC
    init:
      num_channels: 2
    parameters:
      ch01.voltage:
        alias: gate1
        label: Gate 1 Voltage
        unit: V
        limits: [-10.0, 10.0]
        initial_value: 1.1
        monitor: true
      ch02.voltage:
        alias: gate2
        label: Gate 2 Voltage
        unit: V
        limits: [-10.0, 10.0]
        initial_value: 1.2

  mock_parabola:
    type: qcodes.instrument_drivers.mock_instruments.MockParabola
    parameters:
      x:
        label: X
        unit: a.u.
        initial_value: 0.0
      y:
        label: Y
        unit: a.u.
        initial_value: 0.0
      z:
        label: Z
        unit: a.u.
        initial_value: 0.0
      noise:
        initial_value: 1.0`;
