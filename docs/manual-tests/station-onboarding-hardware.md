# Station onboarding hardware record

This record preserves the hardware cases and results carried by PR #68. They
date from 2026-08-27 and were not re-run during the standalone-surface port.

## KCube read-only onboarding

- **Scope:** KCube X, KCube Y, and KCube Z through the standalone qdevBot/Pi
  Agent path and instrMCP.
- **Expected:** Install the three reviewed components, restart only the
  dedicated kernel, read exact identities and positions, expose no writable or
  motion parameters, and access no unrelated instrument.
- **Result:** KCube X and KCube Z were installed, survived the dedicated kernel
  restart, and returned exact live identities and finite positions through
  Pi Agent/instrMCP with no writable parameters. KCube Y was not installed
  because its serial was not detected, so the three-component expectation was
  not met.
- **Status:** Failed, 2 / 5 hardware cases passed overall.

These are historical manual-test results only. This port does not contact
hardware.
