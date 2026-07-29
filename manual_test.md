# QDevBot Desktop focused manual release plan

This plan covers only clean-Mac and real-laboratory behavior that the simulated packaged E2E cannot prove. Record the app build, macOS version, Station revision, instruments, operator, and date before execution. Do not use production-critical hardware without the laboratory owner’s approval.

## Test: Clean-Mac first launch and managed runtime
- **Precondition**: A normal macOS user account with no prior QDevBot state, Node.js, Python, Conda, Homebrew, JupyterLab, or source checkout; the exact unsigned candidate `.app`; network access for the configured model provider.
- **Steps**:
  1. Copy the candidate `.app` to Applications and follow the documented unsigned-app Gatekeeper flow.
  2. Launch QDevBot Desktop without opening Terminal.
  3. Configure a disposable BYOK credential, run the public simulated Tutorial, quit, relaunch, and reopen the sample Project.
  4. Inspect runtime identity and diagnostic/export UI, then remove the disposable credential.
- **Expected**: The app explains Gatekeeper and runtime setup, starts without developer runtimes, completes the Tutorial with notebook/data/audit history, restores the Project, keeps the key local and redacted, and provides actionable diagnostics.
- [ ] Pass / Fail

## Test: Real Station import and read-only health
- **Precondition**: An approved real `station.yaml`, its reviewed driver and safety descriptor, selected environment, and instruments in a safe idle state.
- **Steps**:
  1. Import the Station using the native file picker and review validation, driver hash/revision, dependencies, environment, endpoint, and safety sequence.
  2. Run the read-only health check.
  3. Review Instrument List identity/status/readings/limits/logs and verify the physical instrument remains unchanged.
  4. Create an Experiment and confirm its frozen Station snapshot.
- **Expected**: Import is atomic; health performs only declared reads; the UI matches physical state; no setting/reset/bootstrap write occurs; the Experiment freezes exact configuration and driver/runtime identity.
- [ ] Pass / Fail

## Test: Assistant discovery and identity-query consent
- **Precondition**: One approved VISA, USB, or serial device and, if used, a user-supplied TCP endpoint; an independent I/O monitor or instrument log.
- **Steps**:
  1. Open Create with Assistant and enumerate local resources.
  2. Confirm that no network scan occurs and that a TCP target must be supplied explicitly.
  3. Decline the identity query and verify zero device I/O.
  4. Repeat, approve the identity query, attach/import the reviewed driver, review generated `station.yaml` and safety descriptor, and save.
- **Expected**: Discovery is low-risk; identity is separately consented; declined identity produces no I/O; no setting/reset command is issued; saved YAML follows the real InstrMCP/QCoDeS schema and tracks driver provenance.
- [ ] Pass / Fail

## Test: Approved real measurement through Agent, JupyterLab, kernel, and InstrMCP
- **Precondition**: The imported Station is healthy; conservative limits and a reversible measurement are approved; output location and expected readbacks are documented.
- **Steps**:
  1. Start a control Session with the exact selected model and effort.
  2. Ask the Agent to plan the approved measurement and inspect the plan before execution.
  3. Decline the first JupyterLab InstrMCP consent and verify no physical write.
  4. Retry, choose Allow, observe the physical measurement, live readings, Dashboard progress, notebook output, data provenance, and audit timeline.
  5. Open an analysis kernel for historical data while control remains active and confirm it has no Station, QCoDeS instrument, or InstrMCP access.
- **Expected**: The real consent dialog is the only normal grant; declined work causes zero writes; allowed work stays within limits; all views agree with physical state; data/audit are reproducible; analysis cannot control hardware.
- [ ] Pass / Fail

## Test: Stop Experiment physical finalization
- **Precondition**: A safe active control measurement with the Station’s default and optional preserve-state behavior reviewed.
- **Steps**:
  1. Select Stop Experiment and inspect affected tasks and finalization consequences.
  2. Cancel and verify the measurement remains unchanged.
  3. Stop again, choose the approved finalization behavior, and independently read the instruments afterward.
- **Expected**: Cancel has no side effect; Stop performs one graceful stop and one declared safety-finalization sequence; final readbacks in UI/audit match independent physical readings; the control combination terminates once.
- [ ] Pass / Fail

## Test: Emergency Stop physical behavior
- **Precondition**: A laboratory-approved harmless run specifically prepared to test abort/finalization; an observer at the instrument and an independent I/O log.
- **Steps**:
  1. Start the run, make the Agent/notebook path busy, and invoke the always-visible Emergency Stop.
  2. Confirm the dedicated warning and execute Emergency Stop.
  3. Compare physical timing, attempted actions, finalization, readbacks, notifications, and audit records.
- **Expected**: Emergency Stop bypasses Agent/notebook flow, aborts promptly, runs the declared safety sequence once, records final readbacks, and never waits for ordinary execution consent.
- [ ] Pass / Fail

## Test: Real disconnect, recovery, and no replay
- **Precondition**: A reversible measurement with unique operation IDs and independent hardware/cell/tool logs; approved methods to interrupt JupyterLab, kernel, InstrMCP, and Agent separately.
- **Steps**:
  1. Interrupt each component at an agreed safe point after dispatch but before UI acknowledgement.
  2. Observe the component-specific failure and safety status.
  3. Recover, complete the fresh Station check, and reconcile the uncertain operation.
  4. Compare operation, notebook, Agent tool, measurement, and physical I/O logs.
- **Expected**: Desktop names the failed component, preserves local browsing/analysis, performs a fresh health check, restores Agent context when applicable, and never automatically reruns an interrupted cell, measurement, or hardware action.
- [ ] Pass / Fail

## Test: Safety-state-unknown lock and manual reconciliation
- **Precondition**: A lab-approved way to make one finalization/readback fail without risking equipment.
- **Steps**:
  1. Trigger Stop or Emergency Stop while inducing the approved finalization/readback failure.
  2. Attempt an ordinary hardware write, then inspect reads, logs, notifications, and the named failed instruments/last readings.
  3. Restore safe physical state, run independent checks, and use the explicit reconciliation flow.
- **Expected**: The app enters a prominent safety-state-unknown lock, blocks writes, permits reads/logs/manual recovery, identifies affected instruments, and clears only after explicit successful reconciliation.
- [ ] Pass / Fail

## Test: QCoDeS-compatible LabVIEW wrapper, when the release laboratory uses one
- **Precondition**: A reviewed user-provided QCoDeS wrapper for a VI, with declared endpoint and read-only identity/status query; Desktop is not responsible for launching or repairing the VI.
- **Steps**:
  1. Import or create the wrapper-backed Station and review driver/environment provenance.
  2. Start the VI outside Desktop, run health, perform one approved measurement, and stop safely.
  3. Stop the VI externally and repeat health.
- **Expected**: Desktop calls only the QCoDeS-compatible wrapper, never starts/edits/repairs the VI, reports endpoint loss honestly, and blocks hardware execution while unhealthy.
- [ ] Pass / Fail

## Test: Packaged visual and accessibility acceptance
- **Precondition**: The candidate `.app`, standard and compact window sizes, keyboard-only input, VoiceOver, increased zoom, reduced-motion preference, and light/dark system appearances.
- **Steps**:
  1. Navigate Welcome, Station Assistant, Settings, Project Manager, active workspace, Instrument List, Dashboard, consent mirror, recovery, safety lock, and dialogs using only the keyboard.
  2. Repeat key paths with VoiceOver and increased zoom at standard and compact widths.
  3. Inspect focus order/visibility, labels, live announcements, contrast, clipping, resizing, and Emergency Stop reachability.
- **Expected**: All required surfaces are understandable and operable; focus and semantic roles are correct; status is not color-only; content does not clip; reduced motion is respected; Emergency Stop remains reachable.
- [ ] Pass / Fail
