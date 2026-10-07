# Station onboarding hardware record

The following record is copied verbatim from PR #68 by harleyru. It dates from
2026-08-27 and was not re-run during this follow-up.

# Manual Test Plan

## Test: Generate a bounded external-SDK Station adapter offline
- **Precondition**: The qdevBot source change and automated fake-SDK tests are present.
- **Steps**:
  1. Build qdevBot and run the focused Station onboarding tests.
  2. Inspect the generated Thorlabs Kinesis worker and QCoDeS adapter.
  3. Confirm the worker only supports SDK metadata, enumeration, device information, position readback, and close.
- **Expected**: Tests pass; no movement, homing, jogging, setting, or arbitrary Python operation is generated or exposed.
- [x] Pass

## Test: Inspect the Quant_Dev SDK runtime without hardware contact
- **Precondition**: `C:\Users\qpgroup\.conda\envs\Quant_Dev\python.exe` exists.
- **Steps**:
  1. Ask the bounded onboarding tool to inspect the `thorlabs_kinesis` provider runtime.
  2. Verify the selected interpreter path and installed pylablib version.
- **Expected**: Runtime inspection succeeds with pylablib 1.4.5 and explicitly reports that no hardware was contacted.
- [x] Pass

## Test: Enumerate only the expected KCube serials
- **Precondition**: The user approved a read-only SDK hardware probe and the KCube devices are connected.
- **Steps**:
  1. Run the fixed Thorlabs Kinesis enumeration operation in the Quant_Dev subprocess.
  2. Verify the result contains serials 27602340, 27265597, and 27265549.
  3. Confirm no device movement method is called.
- **Expected**: The three expected serials are detected; the process exits cleanly without moving any axis.
- [x] Fail
- **Actual**: `27602340` and `27265549` were enumerated as Brushed Motor Controllers, but `27265597` was not detected. No motion command was called.

## Test: Read each KCube identity and position without movement
- **Precondition**: Enumeration passed.
- **Steps**:
  1. Open serials 27602340, 27265597, and 27265549 one at a time through the bounded worker.
  2. Read device information and current position.
  3. Close each device in a `finally` path.
- **Expected**: Each serial returns device information and a finite position; every connection closes; no move, home, jog, or setter is invoked.
- [x] Fail
- **Actual**: X (`27602340`) and Z (`27265549`) returned KDC101 firmware 2.2.6, finite positions 6.164762126865671 mm and 7.2727670242537314 mm, `closed=true`, and `motion_command_called=false`. Y (`27265597`) was not detected, so it returned no identity or position.

## Test: Persist KCube read-only components and verify through Pi Agent
- **Precondition**: All direct SDK probes passed.
- **Steps**:
  1. Use standalone qdevBot/Pi Agent onboarding to install `kcube_x`, `kcube_y`, and `kcube_z` from the reviewed hardware source and exact serial mapping.
  2. Activate the existing qdevbot instrMCP profile and restart only the dedicated kernel.
  3. Through Pi Agent and instrMCP, query exact component metadata and fresh identity/position parameters for only the three KCubes.
- **Expected**: All three components survive restart, provide live read-only values, expose no writable/motion parameters, and no unrelated instrument is accessed.
- [x] Fail
- **Actual**: `kcube_x` and `kcube_z` were installed, survived the dedicated kernel restart, and returned exact live identities and finite positions through Pi Agent/instrMCP with no writable parameters. `kcube_y` was intentionally not installed because its serial was not detected, so the three-component expectation was not met.

## Results
- Passed: 2 / 5
- Failed: 3 / 5
- Date: 2026-08-27
