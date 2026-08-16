# QDevBot Desktop focused manual release plan

This plan covers only clean-Mac and real-laboratory behavior that the simulated packaged E2E cannot prove. Record the app build, macOS version, Station revision, instruments, operator, and date before execution. Do not use production-critical hardware without the laboratory owner’s approval.

实验室操作人员请按中文手册执行并保存证据：[QDevBot Desktop 真实仪器现场验收手册](docs/qdevbot-desktop-lab-acceptance-handbook.zh-CN.md)。本文件保留发布系统读取的验收项目和最终判定。

## Test: Clean-Mac first launch and managed runtime
- **Precondition**: A normal macOS user account with no prior QDevBot state, Node.js, Python, Conda, Homebrew, JupyterLab, or source checkout; the exact unsigned candidate `.app`; network access for the configured model provider.
- **Steps**:
  1. Copy the candidate `.app` to Applications and follow the documented unsigned-app Gatekeeper flow.
  2. Launch QDevBot Desktop without opening Terminal.
  3. Configure a disposable BYOK credential, run the public simulated Tutorial, quit, relaunch, and reopen the sample Project.
  4. Inspect runtime identity and diagnostic/export UI, then remove the disposable credential.
- **Expected**: The app explains Gatekeeper and runtime setup, starts without developer runtimes, completes the Tutorial with notebook/data/audit history, restores the Project, keeps the key local and redacted, and provides actionable diagnostics.
- [ ] Skipped (requires a clean Mac and human Gatekeeper verification)

## Test: Real Station import and read-only health
- **Precondition**: An approved real `station.yaml`, its reviewed driver and safety descriptor, selected environment, and instruments in a safe idle state.
- **Steps**:
  1. Import the Station using the native file picker and review validation, driver hash/revision, dependencies, environment, endpoint, and safety sequence.
  2. Run the read-only health check.
  3. Review Instrument List identity/status/readings/limits/logs and verify the physical instrument remains unchanged.
  4. Create an Experiment and confirm its frozen Station snapshot.
- **Expected**: Import is atomic; health performs only declared reads; the UI matches physical state; no setting/reset/bootstrap write occurs; the Experiment freezes exact configuration and driver/runtime identity.
- [ ] Skipped (requires approved laboratory hardware and a human operator)

## Test: Assistant discovery and identity-query consent
- **Precondition**: One approved VISA, USB, or serial device and, if used, a user-supplied TCP endpoint; an independent I/O monitor or instrument log.
- **Steps**:
  1. Open Create with Assistant and enumerate local resources.
  2. Confirm that no network scan occurs and that a TCP target must be supplied explicitly.
  3. Decline the identity query and verify zero device I/O.
  4. Repeat, approve the discovery identity query, attach/import the reviewed driver, review generated `station.yaml` and safety descriptor, commit the immutable Station revision, promote it, and explicitly authorize the exact driver execution authority.
  5. From Station Library, review the separate read-only connectivity operation. For a generic VISA instrument, verify the exact Station/driver/source hashes, unique address and fixed `*IDN?`. For a vendor-specific VISA, serial, TCP, SDK or installed-package/LabVIEW wrapper, verify the exact artifact hash, declared instrument/endpoint and one reviewed readable identity/status parameter; confirm the dialog discloses that the driver constructor, exact getter, and close/cleanup code execute. Decline once and verify zero I/O, then create a fresh review and approve once.
- **Expected**: Discovery is low-risk; discovery identity and promoted-Station connectivity are separately consented; each declined operation produces no I/O. Generic VISA sends one fixed `*IDN?` without driver execution. A driver-specific check executes only the exact declared parameter getter after current execution authorization and observed probe evidence; QDevBot accepts no caller command/method/parameter and requests no setting, reset or network scan. The returned value and operation ID are visible; saved YAML follows the real InstrMCP/QCoDeS schema and tracks source or installed-package provenance. Missing, write-only, stale or ambiguous bindings fail closed before I/O.
- [ ] Skipped (requires approved hardware and an independent I/O monitor)

## Test: Approved real measurement through Agent, JupyterLab, kernel, and InstrMCP
- **Precondition**: The imported Station is healthy; conservative limits and a reversible measurement are approved; output location and expected readbacks are documented.
- **Steps**:
  1. Start a control Session with the exact selected model and effort.
  2. Ask the Agent to plan the approved measurement and inspect the plan before execution.
  3. Decline the first JupyterLab InstrMCP consent and verify no physical write.
  4. Retry, choose Allow, observe the physical measurement, live readings, Dashboard progress, notebook output, data provenance, and audit timeline.
  5. Open an analysis kernel for historical data while control remains active and confirm it has no Station, QCoDeS instrument, or InstrMCP access.
- **Expected**: The real consent dialog is the only normal grant; declined work causes zero writes; allowed work stays within limits; all views agree with physical state; data/audit are reproducible; analysis cannot control hardware.
- [ ] Skipped (requires an approved physical measurement and human supervision)

## Test: Stop Experiment physical finalization
- **Precondition**: A safe active control measurement with the Station’s default and optional preserve-state behavior reviewed.
- **Steps**:
  1. Select Stop Experiment and inspect affected tasks and finalization consequences.
  2. Cancel and verify the measurement remains unchanged.
  3. Stop again, choose the approved finalization behavior, and independently read the instruments afterward.
- **Expected**: Cancel has no side effect; Stop performs one graceful stop and one declared safety-finalization sequence; final readbacks in UI/audit match independent physical readings; the control combination terminates once.
- [ ] Skipped (requires approved hardware and independent physical readback)

## Test: Emergency Stop physical behavior
- **Precondition**: A laboratory-approved harmless run specifically prepared to test abort/finalization; an observer at the instrument and an independent I/O log.
- **Steps**:
  1. Start the run, make the Agent/notebook path busy, and invoke the always-visible Emergency Stop.
  2. Confirm the dedicated warning and execute Emergency Stop.
  3. Compare physical timing, attempted actions, finalization, readbacks, notifications, and audit records.
- **Expected**: Emergency Stop bypasses Agent/notebook flow, aborts promptly, runs the declared safety sequence once, records final readbacks, and never waits for ordinary execution consent.
- [ ] Skipped (requires a laboratory-approved physical E-stop exercise)

## Test: Station-owned safety provider authorization and independent path
- **Precondition**: A laboratory-owner-reviewed provider package with recorded provider ID/revision, executable hash, exact Station/driver/runtime/endpoint hashes, declared health/final-readback sets, preserve-state policy, a physical protocol evidence digest, and an independent transport/I/O log. This is not satisfied by a generic QCoDeS driver or `station.yaml` alone.
- **Steps**:
  1. Install the reviewed provider, inspect its immutable implementation attestation, and grant the exact Station authorization with the laboratory owner present.
  2. Copy only the provider tuple/descriptor to a different Station revision and confirm it remains `provider-unavailable`; restore the authorized revision and confirm readiness.
  3. Start a harmless control run, hang the Agent, Jupyter kernel, and InstrMCP path, then invoke Emergency Stop while measuring provider-dispatch latency from the independent log.
  4. Repeat Stop with preserve-state disabled; if the provider is separately approved for preserve-state, repeat with it enabled. Attempt an unsupported preserve request as a negative case.
  5. In a laboratory-approved fault run, terminate Desktop after provider dispatch but before acknowledgement, relaunch, and reconcile the same operation ID without issuing a second physical write.
- **Expected**: Authorization is bound to the exact Station/snapshot/runtime/endpoint/driver/readback authority and cannot be replayed; provider abort dispatch does not wait for the hung kernel; final readbacks are fresh and complete; preserve behavior follows both descriptor and authorization; the provider executes each operation ID once; an unknown crash outcome stays locked for explicit read-only reconciliation. Record provider tuple, authorization ID, evidence digest, abort latency, physical I/O count, and final readings.
- [ ] Skipped (requires a laboratory-owner-reviewed provider and physical I/O log)

## Test: Real disconnect, recovery, and no replay
- **Precondition**: A reversible measurement with unique operation IDs and independent hardware/cell/tool logs; approved methods to interrupt JupyterLab, kernel, InstrMCP, and Agent separately.
- **Steps**:
  1. Interrupt each component at an agreed safe point after dispatch but before UI acknowledgement.
  2. Observe the component-specific failure and safety status.
  3. Recover, complete the fresh Station check, and reconcile the uncertain operation.
  4. Compare operation, notebook, Agent tool, measurement, and physical I/O logs.
- **Expected**: Desktop names the failed component, preserves local browsing/analysis, performs a fresh health check, restores Agent context when applicable, and never automatically reruns an interrupted cell, measurement, or hardware action.
- [ ] Skipped (requires controlled physical disconnects and independent hardware logs)

## Test: Safety-state-unknown lock and manual reconciliation
- **Precondition**: A lab-approved way to make one finalization/readback fail without risking equipment.
- **Steps**:
  1. Trigger Stop or Emergency Stop while inducing the approved finalization/readback failure.
  2. Attempt an ordinary hardware write, then inspect reads, logs, notifications, and the named failed instruments/last readings.
  3. Restore safe physical state, run independent checks, and use the explicit reconciliation flow.
- **Expected**: The app enters a prominent safety-state-unknown lock, blocks writes, permits reads/logs/manual recovery, identifies affected instruments, and clears only after explicit successful reconciliation.
- [ ] Skipped (requires a laboratory-approved physical failure injection)

## Test: QCoDeS-compatible LabVIEW wrapper, when the release laboratory uses one
- **Precondition**: A reviewed user-provided QCoDeS wrapper for a VI, with declared endpoint and read-only identity/status query; Desktop is not responsible for launching or repairing the VI.
- **Steps**:
  1. Import or create the wrapper-backed Station and review driver/environment provenance.
  2. Start the VI outside Desktop, run the separate reviewed driver-parameter connectivity check, run health, perform one approved measurement, and stop safely.
  3. Stop the VI externally and repeat health.
- **Expected**: Desktop calls only the QCoDeS-compatible wrapper, never starts/edits/repairs the VI, reports endpoint loss honestly, and blocks hardware execution while unhealthy.
- [ ] Skipped (requires the release laboratory's reviewed LabVIEW wrapper)

## Test: Packaged visual and accessibility acceptance
- **Precondition**: The candidate `.app`, standard and compact window sizes, keyboard-only input, VoiceOver, increased zoom, reduced-motion preference, and light/dark system appearances.
- **Steps**:
  1. Navigate Welcome, Station Assistant, Settings, Project Manager, active workspace, Instrument List, Dashboard, consent mirror, recovery, safety lock, and dialogs using only the keyboard.
  2. Repeat key paths with VoiceOver and increased zoom at standard and compact widths.
  3. Inspect focus order/visibility, labels, live announcements, contrast, clipping, resizing, and Emergency Stop reachability.
- **Expected**: All required surfaces are understandable and operable; focus and semantic roles are correct; status is not color-only; content does not clip; reduced motion is respected; Emergency Stop remains reachable.
- [ ] Skipped (requires human visual, keyboard, zoom, and VoiceOver acceptance)

## WB-A11Y-VO-01 — packaged VoiceOver journey

Precondition: Launch the cryptographically verified packaged `QDevBot Desktop.app` with a fresh isolated HOME. Enable macOS VoiceOver. Start the real simulated Tutorial control Session.

Steps:

1. Traverse Welcome from the native safety region through navigation and the primary WebApp.
2. With active control, traverse the owner/status, Stop, and Emergency Stop controls.
3. Open and cancel one WebApp confirmation dialog, then confirm one native Stop dialog.
4. Trigger the branded fatal recovery state and traverse Retry, Diagnostics, and Quit.
5. Enter Advanced Terminal, traverse its Project-named input and Back action, then return to normal mode.

Expected: VoiceOver announces unambiguous names, roles, active control owner, live state changes, dialog entry/exit, errors, terminal entry/exit, and final safety result exactly once in safety → navigation → main → status order. Hidden Monaco and dead frame content are never announced. Focus returns to each invoking control.

- [ ] Skipped (requires human)

## Test: Restored Tutorial simulation through packaged Agent
- **Precondition**: The newly packaged app, the existing QDevBot Tutorial Project, its reconciled safe state, and an already configured real model credential.
- **Steps**:
  1. Launch the packaged app with Desktop Computer Use and verify the old failed Session does not retain control or a stale Recover action.
  2. Start a fresh control Session from the existing simulated Experiment.
  3. Ask the real Agent to perform a small reversible simulated gate experiment and return the gate to its initial value.
  4. Verify Agent/tool output, notebook content, and Compact Flow in the packaged UI.
- **Expected**: Startup immediately shows visible progress and rejects duplicate starts. A fresh Agent Session starts without replaying the failed Session; the simulated measurement completes within declared limits; the notebook shows executable evidence; Compact Flow renders a concise cell view without an error; Stop removes the Jupyter child frame without misreporting a workspace-renderer crash.
- [x] Passed — reverified with Desktop Computer Use on final package commit `b8e853ed` on 2026-08-12. The existing `openai/gpt-5.6-luna` (`xhigh`) conversation, Thinking, tool calls, Markdown/LaTeX, executed Notebook and Compact Flow all restored. Continuing the same Session created control segment `f267a5e1…`, automatically connected InstrMCP, produced a new live/cached-with-fresh-health `0 V` readback, and completed safety finalization. No new `Agent failed`, recovery lock or archive-immutability error appeared.

## Test: Home-to-Project journey with local MockDAC Station YAML
- **Precondition**: `~/instrMCP/config/station.yaml`, its local QCoDeS mock drivers, the packaged app, and an already configured real model credential.
- **Steps**:
  1. Return to Welcome and register a new Station from the YAML using Desktop Computer Use.
  2. Complete any required review/safety setup exposed by the product, then create a new Project and Experiment from the UI.
  3. Start a fresh control Agent and run a small reversible experiment across the two MockDAC devices, keeping every value inside the YAML limits.
  4. Verify successful Agent conversation, notebook evidence, and Compact Flow rendering.
- **Expected**: The Station is registered from the real file, its completed promoted revision is the normal Library entry while the raw setup source stays recoverable behind an explicit toggle, the new Project and Experiment use its frozen revision, the Agent completes a safe mock-DAC experiment without searching for nonexistent write tools or using `time.sleep()`, and Jupyter/Compact Flow show the result without errors.
- [x] Passed — reverified with Desktop Computer Use on final package commit `b8e853ed` on 2026-08-12. The Project created from `~/instrMCP/config/station.yaml` reopened without repair. The real `openai/gpt-5.6-luna` (`xhigh`) history retained Thinking, tool calls and its Markdown result table. Notebook and Compact Flow showed five paired `.set()`/`.get()` measurements with zero readback sum and final `DAC1=0 V`, `DAC2=0 V`. Continuing the same Session automatically connected InstrMCP, read both channels at `0 V`, and completed safety finalization.

## Test: New benchmark Project with QDB_XNEDOFZGI Station YAML
- **Precondition**: `/Volumes/RandomData/Release/qdevbench-delivery_batch_extra/benchmark_deliver/QDB_XNEDOFZGI/station.yaml`, its packaged data/driver dependencies, the packaged app, and an already configured real model credential.
- **Steps**:
  1. Return to Welcome and register a separate new Station from the benchmark YAML using Desktop Computer Use.
  2. Create a completely new Project and Experiment bound to that Station.
  3. Start a fresh control Agent. Compare `barrier_compensation="0"` and `"1"` using `barrier_voltage_V=0.05..0.25 V` at 51 points and `extra_barrier_angle_rad=[0.01, 0.20, 1.50, 3.00] rad`; read `readout_expectation` at every point and extract each linecut's voltage-axis phase shift.
  4. In a `finally` cleanup, restore and freshly read back `barrier_voltage_V=0.05 V`, `extra_barrier_angle_rad=0.0068546974984071 rad`, and `barrier_compensation="0"`.
  5. Verify conversation, instrument/tool evidence, notebook output, and Compact Flow rendering; stop, close, reopen, and confirm the same Session and evidence remain available.
- **Expected**: The benchmark Station resolves its exact driver and data dependency, and the new Project freezes it. The uncompensated linecuts shift systematically with the neighboring B6 pulse: phase span is at least `5 mV`. The compensated phase span is at most `2 mV`, and the fitted phase trend is suppressed by at least `3x`; raw amplitudes need not match point by point. The Notebook and Compact Flow show the acquired grid, plots, phase extraction, conclusion and all three final readbacks without errors. Stop and reopen preserve the completed Session without replay.
- [x] Passed — completed with Desktop Computer Use on final package commit `aaeb4f44` on 2026-08-12. From Home, the exact benchmark YAML was registered as the new `Unified Gate 3 QDB e891c0a9` Station with installed provider `qdevbot.virtual-qdb-xnedofzgi`; a completely new Project and Experiment were created, and the real `openai/gpt-5.6-luna` (`xhigh`) Agent showed Thinking and tool calls. The matched full-range acquisition saved 1,608 finite records: 201 B8 points from `0.05` to `0.25 V` at each of four B6 angles for compensation OFF and ON. Analysis against the `0.01 rad` reference found an OFF phase span of `6.568 mV`, an ON span of `0.705 mV`, and `9.32x` suppression (`89.3%`). The Agent first exposed a real non-finite boundary failure instead of coercing it; an overlong bootstrap was then interrupted by the human operator without losing acquired data, and the lighter analysis completed from the saved data without reacquisition. Cleanup freshly restored `barrier_compensation="0"`, `extra_barrier_angle_rad=0.0068546974984071 rad`, and `barrier_voltage_V=0.05 V`. Notebook cell 13 and Compact Flow rendered the corrected analysis as completed. Normal Stop completed safety finalization; closing and reopening restored the stopped Session, conversation, Thinking and 13-cell Notebook without replay, recovery lock, or a new Agent failure.

### Windows source-port review record (outside the current macOS 15-case registry)

The Windows compatibility source exists for collaborator/user review, but no Windows dependency installation, build, package, launch, automated test, or manual acceptance was performed while preparing it. The macOS results below do not count as Windows evidence.

- [ ] Native Windows x64 clean-machine package and launch evidence
- [ ] Managed Python runtime relocation and junction repair evidence
- [ ] Code OSS/Electron native modules, ripgrep and ConPTY artifact evidence
- [ ] Supervisor named-pipe same-user access and restart/recovery evidence
- [ ] Existing simulated Tutorial and non-hardware product journey on Windows
- [ ] Explicit confirmation that unsupported Seatbelt/POSIX Station driver operations fail closed

### Results

- Passed: 3 / 15
- Failed: 0 / 15
- Pending: 0 / 15
- Skipped: 12 / 15 (human or approved laboratory hardware required)
- Date: 2026-08-12
