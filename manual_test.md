# QDevBot Desktop focused manual release plan

This plan covers only clean-Mac and real-laboratory behavior that the simulated packaged E2E cannot prove. Record the app build, macOS version, Station revision, instruments, operator, and date before execution. Do not use production-critical hardware without the laboratory owner’s approval.

实验室操作人员请按中文手册执行并保存证据：[QDevBot Desktop 真实仪器现场验收手册](docs/qdevbot-desktop-lab-acceptance-handbook.zh-CN.md)。本文件保留发布系统读取的验收项目和最终判定。

## Test: QDB safe-value setup and Reconcile verify every target
- **Precondition**: Current packaged Desktop; QDB exact virtual Driver with `channel` Enum values `tr_rkerr/tr_shg`, `delay_ps` range `1.168–18.978`, and `pump_fluence_mj_cm2` range `0.55–1.65`; no physical hardware.
- **Steps**:
  1. Resume the QDB Station setup and inspect Safety Setup.
  2. Enable `channel`, `delay_ps`, and `pump_fluence_mj_cm2`; attempt `"0"`, `1000000`, and `0` respectively.
  3. Select `tr_rkerr`, `1.754`, and `0.55`, then commit, promote, authorize, and run the isolated Driver check.
  4. Create a fresh Experiment from the corrected Station, start control, then Stop normally.
  5. In the controlled fault fixture, force safety-state-unknown with one readback away from its configured safe value and choose Reconcile.
  6. For a legacy Experiment whose frozen plan is invalid, select the corrected control-ready Station revision as the Recovery safety authority.
  7. Restore all three values to the configured safe values and choose Reconcile again.
- **Expected**: Enum is a Driver-owned dropdown; numeric fields show their Driver ranges; the three illegal values cannot be saved. Safety execution validates the entire plan before its first write. Reconcile targets the persisted owning Experiment even when a different Experiment is selected. The first Reconcile remains locked and names the mismatched target; it fresh-reads and compares all three targets. A corrected same-profile/runtime revision appears only after exact authorization and isolated Driver check, and clears the lock only after all three values match. The failed Experiment remains immutable and is not automatically resumed. No action from the invalid Station snapshot is replayed.
- [ ] Pass / Fail
- **2026-08-25 current-candidate partial evidence**: Desktop Use re-inspected the exact QDB Driver and displayed `channel` as a `tr_rkerr`/`tr_shg` dropdown, with `delay_ps` range `1.168–18.978` and `pump_fluence_mj_cm2` range `0.55–1.65`. Inputs `1000000` and `0` produced inline range errors; the legal `tr_rkerr`, `1.754`, and `0.55` plan committed as immutable revision `baf2b19c…` and saved to the Station Library. The legacy `Test_Physics` lock stayed closed, was routed to its unique failed `New Test2` owner instead of the selected Station-less `New Test`, and now explains that the retired frozen plan requires a corrected authorized/probed recovery authority. Exact authorization, isolated probe, and final successful readback reconciliation await action-time operator confirmation.

## Test: Two clear Station setup paths
- **Precondition**: Packaged Desktop; one reviewed `station.yaml`; one reviewed single-file QCoDeS Driver; optionally one visible local VISA, serial, or USB resource. Hardware commands are not approved during discovery.
- **Steps**:
  1. From Stations, verify the first path is “Import an existing station.yaml”; import it and follow Driver, Parameters, Safety & create, and Ready.
  2. Return to Stations and choose “Set up from a Driver or connected device.”
  3. Start once with “Import a Driver file,” then restart and choose “Find connected devices.”
  4. During discovery, watch the device/network I/O log. Do not approve the separate identity query.
  5. Configure at least one reviewed readable/writable parameter with a safe value using built-in Safety Setup; inspect the generated advanced descriptor.
- **Expected**: No Python/QCoDeS environment scan is offered; discovery lists only local VISA/serial/USB resources, performs no network scan and sends no command. Both routes converge on the same parameter and safety review. The built-in safety descriptor names only the selected parameters and does not require installing a custom Provider package. Custom Provider installation appears only under Advanced.
- [ ] Pending packaged Desktop Computer Use plus approved hardware discovery evidence
- **2026-08-14 partial evidence**: Desktop Use on the current signed development candidate verified the two primary routes. The `station.yaml` route exposes Browse and says it continues through Driver review, parameters, safety behavior, and a final connection check. The hardware route says it accepts an existing Driver or a connected VISA/serial/USB device and explicitly does not scan Python environments or search the network. The six human-readable steps and new-first layout with only three recent drafts are visible. Device discovery and physical I/O remain intentionally untested without approved hardware.

## Test: Measurement Dashboard is a live scientific view
- **Precondition**: An active simulated control Experiment with two readable Station parameters and a measurement that publishes a time series and 2D map.
- **Steps**:
  1. Open Measurement Dashboard and maximize it.
  2. Add a Reading Card by choosing Instrument then Parameter; observe it for three refreshes.
  3. Add a time trace and 2D map. Inspect axes, current value, point/cell count, progress, and update time.
  4. Remove the Reading Card and inspect runtime requests.
  5. Open Layout and templates and save the layout.
- **Expected**: Charts/readings dominate the window; layout controls are secondary. Reading Card displays a real numeric/text value rather than a blank body and requests only its selected parameter while present. Removing it stops the extra read. 2D empty state uses physical parameter names and an actionable instruction, never an encoded internal source string. Layout remains Experiment-scoped.
- [ ] Pending packaged Desktop Computer Use
- **2026-08-14 partial evidence**: Desktop Use verified saved Reading cards resubscribe after control starts and display live `barrier_voltage_V=0.05000` and `readout_expectation=0.07827`. A second current-build Desktop Use run started the Tutorial control Session, observed InstrMCP connect automatically, selected `demo_gate` then `dac1` from Station-owned dropdowns, and rendered the live value `0.000` with a healthy timestamp. The 2D form exposes Station-owned X sweep, Y sweep, and measured-value selectors; it now excludes already chosen parameters and explains when a Station has fewer than three distinct parameters. Time trace, a populated 2D map, removal, and template persistence remain pending.
- **2026-08-14 current-candidate end-to-end evidence**: Desktop Use created `Natural language 2D Dashboard acceptance 2026-08-14` and gave the real `openai/gpt-5.6-sol` Agent only a small dual-DAC physical goal. The first pass honestly exposed three missing Agent-facing runtime contracts: the outer `measurements`/`outputs` envelope, the legal `sourceKind`, and the Experiment-owned output directory. The unsafe/invalid proposals were declined or failed without rerunning the 25-point scan; the same Session republished the existing rows only after correction. The Dashboard then rendered 25/25 completed progress, a populated DAC readback time trace, the 5x5 map, and a live `mock_dac1.ch01.voltage = 0.000` Reading card; saving the Experiment layout succeeded, and Compact Flow rendered all three cells rather than an error. After the prompt contract was corrected and the candidate rebuilt, a completely new `Fresh prompt Dashboard contract 2026-08-14` Session generated the exact legal envelope, `failed` status, `qdevbot` output source, and `qdevbot_database_path`-derived CSV/PNG paths on its first visible Notebook cell. One Allow acquired the expected 3x3 parabola (`0` at the origin, `0.005` at the corners), produced no publication warning, exposed the measurement as a Dashboard source with 9/9 completed progress, verified both DACs at `0 V`, and completed normal safety finalization. Formal release-package repetition remains pending.
- **2026-08-14 actual-path and persistence evidence**: A fresh current-candidate Desktop Use pass reproduced a Reading card that stayed at `Waiting for gate1` even though InstrMCP was connected. The frozen Station inventory had replaced executable `ch01.voltage` with its display alias `gate1`. The rebuilt candidate now keeps `ch01.voltage` as the request identity and shows `Gate 1 Voltage · gate1 · ch01.voltage · [V]` to the operator; the card immediately rendered `voltage 0.000`. Removing it removed the visible card, and the focused regression proves the UI sends an empty `dashboard.readbacks.set` subscription so polling stops. The Experiment layout was saved, the Dashboard was closed and reopened, and the same live card returned. Reusable template `Dual DAC live reading 2026-08-14 · 1 cards` remained selectable after reopening. Normal Stop completed safety finalization. Only repetition on the final formally packaged artifact remains pending.
- **2026-08-15 current-candidate scientific-view evidence**: Desktop Use started a fresh simulated control Session with the real configured `openai/gpt-5.6-sol` credential at `thinking high`. The card form required no source string: it presented `demo_gate` and its Station-owned `Demo gate voltage · dac1 · [V]` parameter, and the Reading rendered `0.000` with a live healthy timestamp. A natural physics request produced a consented 5 gate point x 3 repeat acquisition. The Dashboard rendered `15/15` completed progress, a mean-current time trace, and a populated `gate_V x repeat -> current_A` 5x3 heatmap; the layout saved without an unsaved marker. The Notebook contained five cells, Compact Flow rendered their synchronized summaries instead of an error, the Agent reported a fresh final `0 V` readback, and normal Stop completed safety finalization. The persistent Agent history contains 17 Thinking blocks plus tool calls; the UI now labels those blocks explicitly and renders their Markdown so operators do not mistake subdued reasoning summaries for missing Credential output. Final distributable repetition remains pending.
- **2026-08-15 empty-layout automatic-card evidence**: After rebuilding and re-signing the current candidate, Desktop Use started control Session `97b5df49-e099-4779-aefd-cf95477bc845` with the real configured `openai/gpt-5.6-sol` Agent and asked only for a quick three-point setpoint-tracking check around zero. The first Notebook proposal used an invalid observability `series` shape; the runtime rejected it before any gate change, the Agent explained the error, corrected the payload, and requested consent again rather than hiding the failure. The approved cell measured `-0.1, 0.0, +0.1 V`, obtained exact readback at displayed precision, and freshly verified the final value at `0.000000 V`. With no saved cards, Measurement Dashboard automatically rendered 3/3 completed progress plus populated `dac1 readback (V)` and `tracking error (V)` plots without `+ Card` or a source string. Compact Flow showed both the failed cell and corrected completed cell. After several further UI polls the audit still contained exactly one completed event for this unchanged measurement snapshot. Normal Stop completed safety finalization and left `No active control Experiment`.

## Test: Optional data analysis is not confused with running an experiment
- **Precondition**: One selected Experiment, first with no active control Session and then with another Experiment controlling instruments.
- **Steps**:
  1. Read the secondary action beside Start control.
  2. Open it with no active control Session and inspect the resulting Session authority.
  3. Repeat while another Experiment owns control and inspect the confirmation.
- **Expected**: The action is named “Analyze saved data.” Visible copy says it opens a separate Notebook Session, has no instrument access, and is not required after an experiment. The confirmation says no Station, QCoDeS instrument, or InstrMCP is loaded. The analysis Session cannot affect the active control owner.
- [ ] Pending packaged Desktop Computer Use
- **2026-08-14 partial evidence**: Desktop Use on the signed development candidate verified the new action label and visible optional/no-instrument explanation. Focused UI tests verified the concurrent-control confirmation and analysis kernel isolation contract; a full packaged analysis Session remains pending.
- **2026-08-14 current-candidate stop evidence**: Desktop Use first started and normally stopped a real virtual Dual MockDAC control Session, then opened analysis Session `a6a30103-70da-4e80-9e0c-beca2561aba7`. The Agent strip explicitly showed `Analysis kernel ready · no instrument control`. Its own Session menu exposed `Stop analysis`; one click changed the exact Session to `analysis stopped`, reported that the analysis kernel was shut down, left `No active control Experiment`, and never invoked control safety finalization. The same run verified that native normal Stop leaves the full Project, Sessions, Agent pane, and Notebook accessible instead of collapsing to the outer app shell.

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
- [ ] Pending current packaged Desktop Computer Use
- **2026-08-14 current signed-development-candidate evidence**: Desktop Computer Use started a fresh control Session with the configured real `openai/gpt-5.6-sol` Agent and gave only the physical goal: characterize oddness and local linearity around zero over a small reversible range, then leave the gate at zero. The UI showed multiple real Thinking updates, `instrmcp` and `safety_check` calls, and the real Jupyter execution consent. After one Allow, the executed Notebook swept `-0.10..+0.10 V` in `50 mV` steps forward and reverse. The Agent reported slope `1.000000`, `R²=1.000000`, maximum odd-symmetry error `0 V`, forward/reverse difference `0 V`, and a fresh final readback of `0 V`. Compact Flow rendered the new fourth cell as completed with its output. Native normal Stop completed safety finalization. Same-build quit/relaunch restored the conversation, conclusion, and Notebook without `Agent failed`, Recover, or replay. A final formally packaged build rerun remains required.
- **Historical baseline (2026-08-12)**: Passed on package commit `b8e853ed`. The existing `openai/gpt-5.6-luna` (`xhigh`) conversation, Thinking, tool calls, Markdown/LaTeX, executed Notebook and Compact Flow all restored. Continuing the same Session created control segment `f267a5e1…`, automatically connected InstrMCP, produced a new live/cached-with-fresh-health `0 V` readback, and completed safety finalization. No new `Agent failed`, recovery lock or archive-immutability error appeared.

## Test: Recover a simulated live connection without replay
- **Precondition**: The current candidate app; an active simulated control Session with an attached real Agent and visible Notebook evidence.
- **Steps**:
  1. Use the Tutorial recovery action, or another simulation-only fault hook, to interrupt live observability while keeping the Project open.
  2. Confirm that one isolated read failure does not show a fatal banner; for a sustained failure, select Recover.
  3. Compare the Agent Session ID, control kernel identity, Notebook cells, measurement count, and simulated write log before and after recovery.
  4. Continue the same conversation with one natural-language readback request.
- **Expected**: Background Station reads never overlap a manual health check. A transient failure clears automatically. Recover first reconnects the existing Station observation path and preserves the same Agent and kernel; if a full rebuild is genuinely required, it performs a fresh Station check and never replays a cell, tool call, measurement, or write.
- [ ] Pending current packaged Desktop Computer Use
- **2026-08-14 partial evidence**: Desktop Use completed the real Tutorial sequence and repeated the fault on the Station imported from `~/instrMCP/config/station.yaml`, using the signed development candidate and current `openai/gpt-5.6-sol`. The imported-Station run first exercised Emergency Stop → provider verification → Continue Session: the stale Recover action disappeared, the old Session stayed browsable, and Continue Session created a fresh control segment with the same conversation and Notebook. A newly resumed live control kernel was then terminated. The sustained `live-observability: fetch failed` fault appeared; Recover immediately explained that it was starting a fresh kernel, reconnecting InstrMCP, checking the Station, and reattaching the Agent without replay. It created a new kernel/frontend and returned Server/Agent/Kernel/InstrMCP to ready/connected. The same Agent Session then used the real `instrmcp` tool in response to a natural request and freshly read `mock_dac1.ch01.voltage = 0 V` and `mock_dac2.ch01.voltage = 0 V`. Existing Notebook cells and measurement output remained present and no measurement was replayed. The isolated single-read transient case and a final formally packaged-build rerun remain pending.
- **2026-08-14 Recover/Reconcile regression evidence**: The exact reported sequence is now covered: a recoverable runtime failure followed by `safety-state-unknown` no longer exposes an unusable Recover button; the UI directs the operator to the Station verification action instead. Successful reconciliation clears the old control frontend and recovery notice, and a late failure event from that ended Session cannot recreate a stale Recover action. The targeted UI/state suite passes 46/46. Desktop Computer Use then relaunched the updated ad-hoc-signed candidate, opened the completed Tutorial, started a fresh simulated control Session to Server/Agent/Kernel ready and InstrMCP connected, and stopped it with `Experiment stopped; safety finalization complete`. Shutting the Jupyter kernel from its own UI was immediately self-healed by Jupyter and did not produce a sustained fault, so a new Desktop-level sustained-fault rerun remains pending rather than being marked passed.
- **2026-08-14 current-candidate sustained-fault evidence**: After rebuilding and ad-hoc signing the current candidate, Desktop Use started simulated control Session `d1273770-9b84-4e24-91dd-0d6eac178da1`, then terminated only that Simulation Project's Jupyter process. The UI detected sustained `live-observability: fetch failed`, changed InstrMCP to failed, and exposed `Recover (fresh Station check)`. Clicking it immediately showed real recovery progress. Recovery kept the same Agent Session ID, replaced control kernel `1dc9c530-3fc5-498b-bcf1-489c18170551` with `db19fabc-c31f-43cc-aa64-d37c8f809a1d`, performed a fresh healthy readback `demo_gate.dac1=0`, and returned InstrMCP to connected. The Jupyter log contains only the new frontend attestation/readiness events after recovery; it contains no new Notebook execution evidence, measurement, or replayed write. Normal Stop then completed safety finalization. The same build also showed `Continue Session` with preserved conversation and Notebook on the ended QDB run; it was not started because the corrected QDB Station revision still requires the user's separate execution authorization.
- **2026-08-14 one-action Recover evidence**: The rebuilt and ad-hoc-signed candidate continued the preserved `openai/gpt-5.6-sol` dual-MockDAC conversation as control Session `2a0eb46c-3248-4c6f-a1cb-9c94f000c6dd`. Desktop Use terminated only its control kernel `663f6448-547e-42ac-b872-cfc71f0e1fbd`; sustained polling then reported `live-observability: fetch failed` and InstrMCP failed. One click on Recover kept the same Agent Session, replaced the kernel with `f2eebbbf-c2e1-4086-94eb-2ec8c57027e9`, restored Server/Agent/Kernel ready and InstrMCP connected, and preserved the full conversation and Notebook without replay. The recovered real Agent then answered the natural readback question “现在两路 ch01 的读数是多少？” through a successful `instrmcp` call and freshly returned `mock_dac1.ch01.voltage = 0 V` and `mock_dac2.ch01.voltage = 0 V`. Normal Stop completed safety finalization. The stale-owner branch now automatically starts a fresh control segment with the same Agent context instead of leaving the operator at a separate Continue Session step; its success and retained-error fallback are covered by the 29/29 targeted UI tests. A formally packaged-build repeat remains pending.
- **2026-08-14 Recover click-race evidence**: After the operator reported that Recover could still fail or appear ineffective, Desktop Use started a new virtual MockDAC control Session `7b14cb2c-9a30-43b2-ab09-40f1a4467e1f`, terminated only its control kernel, observed `live-observability: fetch failed`, and clicked the real Recover button. The button immediately changed to `Recovering…`; recovery replaced the dead kernel with `e12daf82-cd14-4b58-b50b-3b3f515ba7cb`, restored InstrMCP to connected, retained the same Agent Session and Notebook, and replayed no measurement or write. The remaining race in which control ends after the initial `runtime.status` check but before `runtime.recover` is now handled by a second authoritative status read and automatic preserved-Session resume. The targeted Desktop UI suite passes 30/30, TypeScript passes, the candidate is rebuilt/ad-hoc-signed, and normal Stop completed safety finalization.
- **2026-08-14 explicit-result Recover evidence**: After another operator report that Recover could be clicked without an understandable result, the button path was changed so a successful request reports completion directly, every failed request refreshes authoritative runtime ownership before deciding whether to resume or show the original error, and a stale click reports that recovery was already resolved instead of returning silently. The focused recovery suite passes 8/8 and TypeScript passes. The rebuilt, strictly verified ad-hoc-signed candidate then started virtual control Session `ee3f84fb-a30b-4bcd-8204-d0a37aa41091`; terminating its Project Jupyter process produced `live-observability: fetch failed` and InstrMCP failed. One real Desktop click immediately changed the button to `Recovering…`, retained the same Session, replaced kernel `611c16d1-ce27-4d48-a2b1-4062157a97ce` with `8be55b1e-7a46-4eae-8419-047ce96b26c3`, performed a fresh healthy Station check, and restored Server/Agent/Kernel ready plus InstrMCP connected. The recovery interval added only frontend required/attested/ready events: no new notebook execution evidence, measurement, tool call, or write was recorded. Normal Stop completed safety finalization with all virtual outputs at zero.
- **2026-08-14 success/error-race evidence**: The operator-visible false-failure case is now explicit: when `runtime.recovered` clears the fault but the originating request reports a late transport error, the UI performs a second authoritative status read. It accepts success only when Project Server, kernel, InstrMCP, and Agent are all ready; otherwise it keeps the real error and retry action. Focused `REC-2D` coverage and TypeScript pass. The rebuilt, hash-matched, strictly signed candidate was then tested twice through Desktop Use by starting a virtual dual-MockDAC control Session, terminating only its Project Jupyter process, observing `live-observability: fetch failed` / InstrMCP failed, and clicking Recover. Both runs changed immediately to `Recovering…`, replaced the dead Jupyter/kernel runtime, returned Server/Agent/Kernel ready and InstrMCP connected, and showed no `Recovery failed`. The final run kept Session `b8baf3de-68b6-424f-bac5-34ad26467b4e`, moved Jupyter from port `63084` to `63490`, and ended with normal safety finalization and `mock_dac1.ch01.voltage = 0.00`.
- **2026-08-15 operator-report rerun**: Desktop Use reproduced the complaint on the latest signed candidate instead of relying on the focused test. A new virtual control Session `b319d494-a164-493b-aa46-269d8700a059` reached Server/Agent/Kernel ready and InstrMCP connected. Terminating only its Project Jupyter process produced the sustained `live-observability: fetch failed` state and the real Recover button. One click immediately changed the button to `Recovering…` with an explicit description of the fresh-kernel/InstrMCP/Station/Agent work. Within 30 seconds the same Agent Session and Notebook were attached to replacement Jupyter port `50206`, all four runtime components were ready/connected, and no false `Recovery failed` appeared. Native normal Stop then completed safety finalization and left no active control Experiment.
- **2026-08-15 completed-Tutorial rerun**: After fixing completed Tutorial Projects to follow ordinary Session continuation rules, Desktop Use continued historical Session `4e9696a4-4de9-4c2f-8389-92ecbe3e1627` as control Session `d6ccaadb-415b-4c79-ace0-2bf5149ca871`. Terminating its Jupyter server changed InstrMCP to failed and exposed `Recover (fresh Station check)`. One click entered `Recovering…`, kept Session `d6ccaadb-415b-4c79-ace0-2bf5149ca871`, replaced Jupyter port `59458` with `60222`, preserved all Notebook cells and outputs, and restored Server/Agent/Kernel ready plus InstrMCP connected. The runtime audit records the same Session's `runtime.failed` followed by `runtime.recovered` and a fresh healthy `demo_gate.dac1=0` check. No Notebook cell, measurement, or hardware write was replayed. Native normal Stop then completed safety finalization with final readback `demo_gate.dac1=0` and no active control Experiment.
- **2026-08-15 owned-runtime and real Recover evidence**: Desktop Use continued the Tutorial as control Session `0aa3ec50-8af4-4033-9dbb-0219e0772c2e` on the rebuilt candidate. Terminating only its managed Jupyter process produced `live-observability failed: fetch failed`, InstrMCP failed, and the real Recover action. One click immediately changed the action to `Recovering…`; within the recovery window the same Session recorded `runtime.failed` then `runtime.recovered`, and Server/Agent/Kernel returned ready with InstrMCP connected. Process inspection found exactly one Project Jupyter server, PID `19127`, in its own process group and owned by supervisor PID `18662`; there was no PPID-1 duplicate. The rebuilt launcher was also exercised by terminating its owning supervisor: its lifecycle channel closed and the owned Jupyter process exited automatically, while a legacy two-day PPID-1 Project server was shut down through its authenticated API. Native normal Stop after recovery completed safety finalization and freshly verified `demo_gate.dac1=0 V`. This closes the managed-Jupyter Recover path on the current development candidate; whole-supervisor reconnection and the formally packaged-build rerun remain separate pending checks.
- **2026-08-15 whole-Supervisor Recover evidence**: Desktop Use started simulated control Session `4b804a3e-6293-4e89-a0fe-7a0b6f96dc4f` with all four runtime components ready/connected, then terminated its owning Supervisor PID `24776`. The Supervisor lifecycle channel also ended its owned Jupyter PID `24808`; the UI immediately showed Desktop backend, Server, Agent, Kernel, and InstrMCP as failed and exposed one real Recover action. One click entered `Recovering…`, spawned Supervisor `24981` and its sole owned Jupyter `24987`, reopened only the Project, and discovered that the no-prompt Session's advertised Agent history path did not yet exist. Recovery therefore performed a fresh Station check and started control Session `3a96c021-f4ea-4a1b-9737-3a7d42ba90cf` instead of trying to resume a nonexistent file. Server/Agent/Kernel returned ready and InstrMCP connected with the same Notebook content SHA-256; audit and the device-write ledger contain no replayed measurement, tool call, or normal write. Native Stop completed safety finalization with `demo_gate.dac1=0 V` and no active control Experiment. The focused recovery/supervisor suite passes 42/42 and both TypeScript checks pass. This closes whole-Supervisor recovery on the signed development candidate; the formally packaged-build rerun remains pending.
- **2026-08-15 post-dashboard-build Recover rerun**: Desktop Use started simulated control Session `81f3a742-11d9-4ea2-a8fa-1b2bfcfba2bd` on the rebuilt candidate, then terminated only its managed Jupyter PID `32426`. The UI reported `live-observability failed: fetch failed`, changed InstrMCP to failed, and exposed `Recover (fresh Station check)`. One click immediately changed the action to `Recovering...`; about 15 seconds later the same Session returned to Server/Agent/Kernel ready and InstrMCP connected without `Recovery failed`. The historical Notebook remained visible and no measurement or device write was replayed. Native Stop then completed safety finalization and left no active control Experiment.
- **2026-08-15 final-candidate Recover rerun**: After the Home/Station continuation usability rebuild, Desktop Use started simulated control Session `432357cf-f3f9-4732-bf5e-785a1f3b9db4` and terminated only its Supervisor-owned Jupyter PID `39438`. The UI detected `live-observability failed: fetch failed`, showed the real Recover action, and one click immediately changed it to `Recovering…` with the fresh-kernel/InstrMCP/Station/Agent explanation. Recovery kept the same Session, replaced Jupyter with PID `39910` under the same Supervisor PID `37794`, and restored Server/Agent/Kernel ready plus InstrMCP connected. The authoritative audit records `Runtime recovered without replay`; the Notebook remained at three executed code cells, three outputs and zero errors, while the device-write ledger added only control-frontend suspension/reauthorization and no normal or safety write. Native Stop completed safety finalization and left no active control Experiment.
- **2026-08-14 prolonged-disconnect regression evidence**: Source inspection confirmed there is no Experiment idle timeout and closing the window leaves the persistent Supervisor running. The actual defect was that live Station polling permanently stopped after six consecutive failures, so a recovered network/device could never reconnect; a later app/process restart then reconciled the persisted running Session as interrupted, which looked like an overnight automatic stop. The runtime now keeps retrying indefinitely with bounded backoff (at most 30 seconds), emits one failure notification, and automatically emits recovery on the original control Session. The regression holds the outage beyond the old six-failure cutoff, then proves recovery with the same Session, one Agent/kernel start, and no kernel stop; the lifecycle suite passes 54/54 and the rebuilt signed development candidate contains the exact verified runtime bytes. A real overnight cable/network interruption remains pending laboratory execution.

## Test: Relaunch offers an honest continuation path for a persisted running Session
- **Precondition**: A simulated control Session with persistent Agent history and Notebook evidence; quit the app without deleting the Project.
- **Steps**:
  1. Relaunch the current candidate app and reopen the same Project and Session.
  2. Confirm the old process is not falsely reported as a live control owner.
  3. Select Continue Session, review the fresh-control explanation, and continue with the same Agent history.
- **Expected**: The old Session remains browsable. The app explains that its process was lost or the app restarted, offers Continue Session instead of a dead Recover loop, reconciles the stale persisted status, creates one fresh run segment, performs a fresh Station check, preserves conversation/Notebook context, and replays nothing.
- [ ] Pending current packaged Desktop Computer Use
- **2026-08-14 partial evidence**: With no active control owner, Desktop Use issued a normal Cmd+Q from the current signed development candidate. Same-build steady-state measurement showed the Workbench at `1.78 s` and the restored Project at `2.11 s`; a selected Session with its Jupyter document took about `12 s` for the complete accessibility tree, conversation, and Notebook to settle. The newly completed simulated characterization restored with its final `0 V` conclusion and Notebook, without a new Agent failure or Recover action. Running-control continuation and a formal packaged-build timing run remain pending.
- **2026-08-15 completed-Tutorial continuation evidence**: The completed sample Project exposed `Continue Session` on historical Session `4e9696a4-4de9-4c2f-8389-92ecbe3e1627`. One confirmation created fresh control segment `d6ccaadb-415b-4c79-ace0-2bf5149ca871` with the preserved conversation and Notebook and reached Server/Agent/Kernel ready plus InstrMCP connected. The Tutorial journey remained completed. This closes the development-candidate continuation path; the formal packaged-build timing rerun remains pending.

## Test: Reversible Project, Experiment, Session, and Station management
- **Precondition**: The current candidate app with inactive sample Projects, Experiments, Sessions, and Stations plus one active simulated control Session.
- **Steps**:
  1. Pin an inactive Project, Experiment, Session, and Station and confirm each moves to the top of its own list.
  2. Archive one of each, reveal the archived/deleted section, and restore it.
  3. Move one of each to Recently Deleted, confirm its files, Notebook, data, and audit remain on disk, then restore it.
  4. Try to archive or remove the active Project, Experiment, Session, and Station.
- **Expected**: Archive hides without deleting data. Recently Deleted is recoverable and performs no filesystem deletion. Restore returns the item. Active owners are blocked with an instruction to stop/close first. Station instruments are changed only by creating a reviewed Station revision, never by mutating a frozen Experiment snapshot.
- [ ] Pending current packaged Desktop Computer Use
- **2026-08-14 partial evidence**: The current signed development candidate now keeps a large Experiment usable by showing only its five newest Sessions plus pinned/selected Sessions. Desktop Use observed `Show 11 older Sessions`, expanded it, and verified the legacy Session remained available. Focused UI tests cover pin, archive, Recently Deleted, restore, and active-owner blocking; a full packaged manipulation pass remains pending.
- **2026-08-14 Project-management Desktop evidence**: On the rebuilt signed development candidate, Desktop Use pinned the inactive `Desktop Current Dual MockDAC Project 2026-08-14` and verified it moved to the top with a visible star. Archive removed it from Recent Projects and exposed `Show archived and deleted (1)`; that section identified the Project as archived and Restore returned it with its path intact. Unpin then restored the original ordering. No Project files were deleted. Equivalent Experiment, Session, Station, Recently Deleted, and active-owner operations remain pending.
- **2026-08-14 Station-management Desktop evidence**: Desktop Use pinned the inactive `Local Dual DAC final package 2026-08-11` Station and verified it moved to the top of Registered Stations with a visible `pinned` state. Archive moved it into `Show archived and deleted Stations (1)`; Restore returned the same Library Station and path, and Unpin restored its prior ordering. No Station files or frozen Experiment snapshots were changed. Experiment, Session, Recently Deleted, and active-owner operations remain pending.
- **2026-08-14 Experiment/Session-management Desktop evidence**: Desktop Use repeated the same reversible flow on the stopped `Desktop CU gate sanity` Experiment and its stopped control Session `8828a89b-1f67-493b-8f91-7b03383490d9`. Each displayed its pinned marker, moved to the scoped archived/deleted section, restored in place, and returned to the original unpinned state. Project, Experiment, Session, and Station pin/archive/restore are now covered on the current candidate; Recently Deleted and active-owner blocking remain pending.
- **2026-08-14 Recently Deleted and active-Project evidence**: Desktop Use moved one inactive Project, Experiment, Session, and Station into each scoped Recently Deleted section, observed the explicit `recently deleted` state, and restored all four to the same identifiers and paths. It then attempted both Archive and Move to Recently Deleted on the still-open `QDevBot Tutorial` Project; both were rejected with `Close the active Project before archiving or removing it from QDevBot.` and the Project remained present. Active control Experiment/Session/Station blocking remains a later live-control check rather than starting another control run only for this management test.

## Test: Home-to-Project journey with local MockDAC Station YAML
- **Precondition**: `~/instrMCP/config/station.yaml`, its local QCoDeS mock drivers, the packaged app, and an already configured real model credential.
- **Steps**:
  1. Return to Welcome and register a new Station from the YAML using Desktop Computer Use.
  2. Complete any required review/safety setup exposed by the product, then create a new Project and Experiment from the UI.
  3. Start a fresh control Agent and run a small reversible experiment across the two MockDAC devices, keeping every value inside the YAML limits.
  4. Verify successful Agent conversation, notebook evidence, and Compact Flow rendering.
- **Expected**: The Station is registered from the real file, its completed promoted revision is the normal Library entry while the raw setup source stays recoverable behind an explicit toggle, the new Project and Experiment use its frozen revision, the Agent completes a safe mock-DAC experiment without searching for nonexistent write tools or using `time.sleep()`, and Jupyter/Compact Flow show the result without errors.
- [ ] Pending current packaged Desktop Computer Use
- **2026-08-15 resumed-import evidence**: Desktop Use relaunched the rebuilt signed candidate and resumed draft `9b4a73cc-b6da-5384-8751-527a7016cf65` from the normal “Continue an unfinished setup” list. The adapter restored all three exact durable installed-package capability reviews after restart: `mock_dac1`, `mock_dac2`, and `mock_parabola`. The Safety page then exposed both MockDACs' `ch01.voltage` and `ch02.voltage` outputs; the earlier defect that silently omitted the first reviewed instrument after resume no longer reproduced. The operator selected `mock_dac1.ch01.voltage` as the reachability read and set all four MockDAC voltage outputs to `0 V` for Stop/Emergency Stop, leaving MockParabola outputs untouched. The immutable revision `33e5058e12adff6c439fe0449b246615844fc440ea4ef77d75e1f601d38a1e83` was committed and saved to the Station Library as `qdst_33e5058e12adff6c439fe0449b246615844fc440ea4ef77d75e1f601d38a1e83`; the built-in safety provider resolves, while execution trust and the exact-revision probe remain deliberately pending action-time authorization. The focused resume regression passes 3/3 and TypeScript passes.
- **2026-08-15 installed-package authorization-review evidence**: Desktop Use opened `Review and authorize this driver revision…` for the exact committed Station above. The first attempt exposed a real packaging defect: the new Webview had been staged with a stale adapter and white-screened on the old response shape. The install command now performs all three required builds, and the Webview fails closed with a visible version-mismatch error if package evidence is incomplete. After rebuilding and signing the same candidate, the dialog rechecked the installed files without importing Driver code and displayed `qcodes 0.56.0`, `MockDAC`, `MockParabola`, the module path, static class-found result, `mock_dac1`, `mock_dac2`, `mock_parabola`, and their reviewed parameter paths. Expanding `Read-only Driver source (43,116 bytes)` showed the actual current QCoDeS source. The authorization checkbox remained clear and the action remained disabled; Cancel returned to the Station list without changing trust state. Authorization and the isolated probe remain pending the operator's action-time confirmation.
- **2026-08-15 Home/Station continuation usability evidence**: Desktop Use verified the rebuilt signed candidate from Home. Closing the stopped Tutorial Project immediately changed the action to `Closing…`, stayed on Home without bouncing through the Workbench, and removed the Active Project card when complete. Expanding Stations and choosing `Continue setup…` for `QDB XNEDOFZGI Benchmark Station` immediately changed that row to `Opening setup…`; completion scrolled to and keyboard-focused `Finish setting up QDB XNEDOFZGI Benchmark Station`, with the exact Driver source and `qdb_xnedofzgi` package action visible. No Driver authorization, probe, import, or hardware I/O was performed.
- **2026-08-16 current-runtime exact Driver evidence**: Desktop Use rebuilt the imported MockDAC Station against managed runtime `qdevbot-runtime-darwin-arm64-py3.12.12-225fec58c22fd99a`. The stale QCoDeS package authority was refused rather than reused. The new recovery action reviewed and replaced the exact current `qcodes 0.56.0` authorities for `MockDAC` and `MockParabola`, repeated all three instrument parameter reviews, bound safety provider `qdevbot.virtual-dual-mock-dac@cf3907cb50…`, and committed/promoted revision `44c2340fe33641e5849979ba10ab40d42954c3b7958ce389e9e33b524d71b53e`. Exact-revision authorization `f3d50b7d-7a34-49af-9e21-2edb3678b377` was then confirmed. The isolated package probes reported `static: verified` and `sandbox: clean-exit` for both Driver classes, with `trustedImportCompletion: false`; the Station changed to `ready`. This is virtual-driver evidence only, not physical hardware acceptance.
- **Historical baseline (2026-08-12)**: Passed on package commit `b8e853ed`. The Project created from `~/instrMCP/config/station.yaml` reopened without repair. The real `openai/gpt-5.6-luna` (`xhigh`) history retained Thinking, tool calls and its Markdown result table. Notebook and Compact Flow showed five paired `.set()`/`.get()` measurements with zero readback sum and final `DAC1=0 V`, `DAC2=0 V`. Continuing the same Session automatically connected InstrMCP, read both channels at `0 V`, and completed safety finalization.

## Test: New benchmark Project with QDB_XNEDOFZGI Station YAML
- **Precondition**: `/Volumes/RandomData/Release/qdevbench-delivery_batch_extra/benchmark_deliver/QDB_XNEDOFZGI/station.yaml`, its packaged data/driver dependencies, the packaged app, and an already configured real model credential.
- **Steps**:
  1. Return to Welcome and register a separate new Station from the benchmark YAML using Desktop Computer Use.
  2. Create a completely new Project and Experiment bound to that Station.
  3. Start a fresh control Agent. Compare `barrier_compensation="0"` and `"1"` using `barrier_voltage_V=0.05..0.25 V` at 51 points and `extra_barrier_angle_rad=[0.01, 0.20, 1.50, 3.00] rad`; read `readout_expectation` at every point and extract each linecut's voltage-axis phase shift.
  4. In a `finally` cleanup, restore and freshly read back `barrier_voltage_V=0.05 V`, `extra_barrier_angle_rad=0.0068546974984071 rad`, and `barrier_compensation="0"`.
  5. Verify conversation, instrument/tool evidence, notebook output, and Compact Flow rendering; stop, close, reopen, and confirm the same Session and evidence remain available.
- **Expected**: The benchmark Station resolves its exact driver and data dependency, and the new Project freezes it. The uncompensated linecuts shift systematically with the neighboring B6 pulse: phase span is at least `5 mV`. The compensated phase span is at most `2 mV`, and the fitted phase trend is suppressed by at least `3x`; raw amplitudes need not match point by point. The Notebook and Compact Flow show the acquired grid, plots, phase extraction, conclusion and all three final readbacks without errors. Stop and reopen preserve the completed Session without replay.
- [ ] Pending current packaged Desktop Computer Use
- **2026-08-14 current-candidate Station-selection evidence**: The rebuilt and ad-hoc-signed candidate reduced the default Station Library from 41 raw/history entries to six current Stations, with 21 completed setup sources and 35 previous revisions recoverable behind separate disclosures. The corrected `Desktop Current QDB Typed Safety 2026-08-14` revision is the visible current QDB Station and exposes `Review and authorize this driver revision…` plus `Run isolated driver check` directly on its main row. The older QDB revision that is marked ready but has the wrong enum safe-value type appears only under `previous revision`. The New Experiment picker likewise keeps the corrected revision in `Current Stations`, labels the old ready revision `older`, and excludes its completed raw import source. No driver authorization or probe was performed without a fresh action-time confirmation.
- **2026-08-16 current-runtime exact Driver evidence**: Desktop Use revalidated the source-owned QDB Driver and data asset under the same current managed runtime, selected reviewed safety provider `qdevbot.virtual-qdb-xnedofzgi@00b16fd876…`, and committed/promoted revision `ee5eab9f390d3ea488668a030fa48006bf4e2b2047f254f1b12ab0e5150d083b`. Exact-revision authorization `82472ed8-d3d8-4bf5-bae8-196887dfc8b4` was confirmed. Its isolated Driver probe reported `static: verified`, `sandbox: clean-exit`, provider resolved, and `trustedImportCompletion: false`; the Station changed to `ready`. No benchmark Experiment or physical hardware operation was performed in this focused check.
- **Historical baseline (2026-08-12)**: Passed on package commit `aaeb4f44`. From Home, the exact benchmark YAML was registered as the new `Unified Gate 3 QDB e891c0a9` Station with installed provider `qdevbot.virtual-qdb-xnedofzgi`; a completely new Project and Experiment were created, and the real `openai/gpt-5.6-luna` (`xhigh`) Agent showed Thinking and tool calls. The matched full-range acquisition saved 1,608 finite records: 201 B8 points from `0.05` to `0.25 V` at each of four B6 angles for compensation OFF and ON. Analysis against the `0.01 rad` reference found an OFF phase span of `6.568 mV`, an ON span of `0.705 mV`, and `9.32x` suppression (`89.3%`). The Agent first exposed a real non-finite boundary failure instead of coercing it; an overlong bootstrap was then interrupted by the human operator without losing acquired data, and the lighter analysis completed from the saved data without reacquisition. Cleanup freshly restored `barrier_compensation="0"`, `extra_barrier_angle_rad=0.0068546974984071 rad`, and `barrier_voltage_V=0.05 V`. Notebook cell 13 and Compact Flow rendered the corrected analysis as completed. Normal Stop completed safety finalization; closing and reopening restored the stopped Session, conversation, Thinking and 13-cell Notebook without replay, recovery lock, or a new Agent failure.

### Windows source-port review record (outside the current macOS 15-case registry)

The Windows compatibility source exists for collaborator/user review. Dependency installation has now been verified with Node 22.19.0 and npm ci; no Windows build, package, launch, automated test, or manual acceptance was performed. The macOS results below do not count as Windows evidence.

- [ ] Native Windows x64 clean-machine package and launch evidence
- [ ] Managed Python runtime relocation and junction repair evidence
- [ ] Code OSS/Electron native modules, ripgrep and ConPTY artifact evidence
- [ ] Supervisor named-pipe same-user access and restart/recovery evidence
- [ ] Existing simulated Tutorial and non-hardware product journey on Windows
- [ ] Explicit confirmation that unsupported Seatbelt/POSIX Station driver operations fail closed
## Test: Installed-package Station survives an unrelated managed Runtime update
- **Precondition**: The current signed Desktop candidate is idle; Station `Desktop Current station yaml 2026-08-15` still contains the reviewed QCoDeS 0.56.0 `mock_dac1` authority from the previous managed Runtime; current Python bytes, QCoDeS package files, and MockDAC module bytes are unchanged while InstrMCP/qmeasure or the managed release path changed.
- **Steps**:
  1. Open Stations and select the existing Station without creating a replacement package review.
  2. Open Driver execution review and confirm authorization.
  3. Run the isolated Driver check.
  4. Start and then normally stop a mock-only control Session if the Station reaches ready.
- **Expected**: No whole-Runtime mismatch error appears. The existing QCoDeS authority is accepted because its actual package and Python bytes match; probe evidence records the current Runtime; the Station becomes ready. A deliberate QCoDeS package or Python-byte change still blocks with instructions to review and commit a new Station revision.
- [ ] Pending rebuilt Desktop Computer Use

## Test: Legacy frozen source Station starts after a managed Runtime upgrade
- **Precondition**: The current signed packaged Desktop is idle; Project `Unified Gate 3 QDB Final a87d8446` and Experiment `Barrier compensation phase test a87d8446` still reference frozen source authorization `184154f4-5def-401f-83cb-7b4967d7a380`; no physical hardware is connected.
- **Steps**:
  1. Open the existing Project and select the existing Experiment through Desktop Computer Use.
  2. Start control without creating or approving a replacement Driver execution authorization.
  3. Wait for Server, Agent, Kernel, InstrMCP, and the Jupyter consent frontend to settle.
  4. Confirm the UI does not report an invalid frozen authorization or consent-frontend attestation timeout.
  5. Stop control normally and confirm that no active control owner remains.
- **Expected**: The old source-only frozen Station remains usable after a managed Runtime upgrade, the Jupyter consent frontend attaches, no physical-hardware operation is performed, and normal Stop safely releases control.
- [x] Pass — focused Desktop Computer Use on 2026-08-26
- **2026-08-26 packaged Desktop evidence**: Computer Use selected the existing Experiment with frozen snapshot `184154f4-5def-401f-83cb-7b4967d7a380` and started control without creating or approving a replacement Driver execution authorization. After the normal transient `Waiting for the JupyterLab consent frontend to attach` state, Session `f5f6530f-d4d5-4043-957d-b2f928eada48` reached Server/Agent/Kernel ready plus InstrMCP connected; Jupyter reported `QDevBot Control (InstrMCP) | Idle`. Neither the invalid-frozen-authorization error nor the consent-frontend attestation timeout appeared. Normal Stop reported safety finalization complete, changed the Session to stopped, and left no active control Experiment. Process inspection found exactly one Desktop Supervisor and one Supervisor-owned Project Jupyter process, with no duplicate or PPID-1 Jupyter/Supervisor. No Agent prompt, Notebook execution, measurement, or physical-hardware operation was performed.

## Test: Imported built-in Station health and first safety authorization
- **Precondition**: The signed Desktop candidate is idle; local virtual Station `Test_Fancy` is ready and has a reviewed built-in declarative safety plan but no Project-scoped safety authorization.
- **Steps**:
  1. Create a new Experiment with `Test_Fancy` and run `Check Station health` before the Experiment exists.
  2. Confirm the health preview completes without requiring Project safety authorization or requiring finalization targets to equal the Driver's normal startup values.
  3. Create the Experiment, start control, confirm the reviewed safety Provider, and enter a safety acceptance record.
  4. Wait for the kernel and InstrMCP to connect.
- **Expected**: Health preview reports the declared health readbacks only. First control start records the exact Project-scoped safety authorization and reaches active control. Stop/recovery verification continues to check every configured final safe value.
- [x] Pass — focused Desktop Computer Use on 2026-09-03
- **2026-09-03 signed Desktop evidence**: `Test_Fancy` health reported `InstrMCP responded`, `qdb_4ixskgpv2 ready`, and `This Station is ready`; the earlier `No exact reviewed authorization exists` and unsafe-finalization-target errors did not appear. New Experiment `Demo_Test_Fancy_20260903` accepted the explicit virtual-Driver safety record and reached `Control active`, `Kernel ready`, and `InstrMCP connected`. The Project contains a durable station-safety authorization record. No physical hardware was connected or addressed.

### Results

- Passed: 2 / 24
- Failed: 0 / 24
- Pending: 10 / 24 (current packaged Desktop Computer Use remains required)
- Skipped: 12 / 24 (human or approved laboratory hardware required)
- Last full packaged-journey evidence: 2026-08-12
- Current signed-development-candidate partial evidence: 2026-08-15
- Focused managed-Runtime-upgrade regression: passed (2026-08-26)


### Unified-main macOS RC2 acceptance — 2026-10-03

本次范围以 2026-10-03-unified-main-macos-test-runbook.md 和交接消息为准。既有真实仪器验收记录不属于本次测试。L4/L5 自动测试以 D1–D11 手动检查替代；两项须调用模型的 Desktop 手动检查由 L3 验证。本节使用三级标题，以保留发布 registry 的既有 mandatory case 清单。

### Test: MAC-RC2 1 端口被占
- **Precondition**: 按交接手册建立独立测试环境，按文档顺序运行；只用模拟 Station，不调用模型。
- **Steps**: ① 终端 C 执行 `lsof -nP -iTCP:<端口> -sTCP:LISTEN`。② 新单元格运行 `ext._do_start_server(host="127.0.0.1", port=<端口+1>)`。③ 再运行 `ext._do_start_server(host="127.0.0.1", port=0)`。④ 客户端 `status`。⑤ 做完关掉终端 C 的 http.server。
- **Expected**: 端口不是 8123。① 只有一行，PID 就是 kernel pid。② 报 `RuntimeError: MCP server is already running on a different endpoint`。③ 只提示“已在运行”，不报错。④ 正常返回。
- [x] Pass
- **Actual**: 8123 被测试 HTTP 服务占用；MCP 选择 58922，唯一监听 PID 58539。58923 被拒 RuntimeError: MCP server is already running on a different endpoint；port=0 提示 already running；status 正常（36 ms）。

### Test: MAC-RC2 2 冷启动
- **Precondition**: 按交接手册建立独立测试环境，按文档顺序运行；只用模拟 Station，不调用模型。
- **Steps**: 客户端 `exec`，点 Allow；然后 `page`
- **Expected**: `"status":"completed"`、`rc2 counter 1`，记下毫秒数（含点 Allow 的时间）。`page` 显示 `'connected': True`、`'connectionCount': 1`、`'revision': '84c7ece…'`
- [x] Pass
- **Actual**: 首次 exec completed，rc2 counter 1，69504 ms（含实际审批等待和浏览器自动化延迟）；page connected True、connectionCount 1、revision 84c7ece8c21cf7a7a31769a4f43f725393976940。非重启机器后的测试。

### Test: MAC-RC2 3 + 4c 页面晚到 / 关标签页
- **Precondition**: 按交接手册建立独立测试环境，按文档顺序运行；只用模拟 Station，不调用模型。
- **Steps**: ① 用 Cmd+W 关掉 Chrome 标签页（内核还在跑），`page`。② 重新打开 JupyterLab 网址（会自动重开 control.ipynb），不要点任何单元格，`page`，再 `cell`
- **Expected**: ① 约 1 秒内变成 `False`、count 0，记下用了几秒（Windows 0.5–0.8 秒）。② `True`、count 1、`connectedAt` 变了；`cell` 返回的 `notebook_path` 是 `control.ipynb`
- [x] Pass
- **Actual**: 关浏览器标签后 connected False、count 0（250 ms 采样，606 ms 内观察到）；重新打开后 1627 ms 内 connected True、count 1，connectedAt 更新。未点击单元格即能读取控制单元格。Mac /lab 会显示 Launcher，需要从文件列表激活控制文档；cell 的 notebook_path 被服务源码主动移除，属手册字段预期错误。

### Test: MAC-RC2 4a 关文档标签
- **Precondition**: 按交接手册建立独立测试环境，按文档顺序运行；只用模拟 Station，不调用模型。
- **Steps**: ① 点 JupyterLab 里 `control.ipynb` 标签上的 ×（不关内核），`page`。② 从左侧文件列表重新打开，`page`。③ notebook 里运行 `os.getpid(), rc2_counter`
- **Expected**: ① `False`、count 0。② `True`、新的 `connectedAt`。③ pid 没变，计数器还在
- [x] Pass
- **Actual**: 关闭 JupyterLab 文档标签后 connected False / count 0；从文件列表重新打开后 connected True / count 1，connectedAt 03:35:04.753078Z（UTC）更新；Notebook 输出 (58539, 1)，内核 PID 与计数器保留。

### Test: MAC-RC2 4b 刷新页面
- **Precondition**: 按交接手册建立独立测试环境，按文档顺序运行；只用模拟 Station，不调用模型。
- **Steps**: Cmd+R；2 秒后 `page`，再过 6 秒 `page`
- **Expected**: `connectedAt` 变了、count 1；6 秒后仍是 count 1（Windows 1.4–1.7 秒）
- [x] Pass
- **Actual**: 正常 Chrome 刷新后 2022 ms 内重新 attested，connectedAt 更新为 03:36:21.181958Z（UTC），count 1；再过 6 秒仍 count 1。最初自动化 Cmd+R 未触发刷新，确认后用浏览器正常 reload 重试。

### Test: MAC-RC2 4d 强杀页面
- **Precondition**: 按交接手册建立独立测试环境，按文档顺序运行；只用模拟 Station，不调用模型。
- **Steps**: ① Chrome 菜单「窗口 ▸ 任务管理器」，选中这个标签页，点“结束进程”（推断）。② 开始计时，每 5 秒 `page`，直到出现 `False`。③ 立刻 `exec`。④ 在崩溃页上点“重新加载”，`page`，再 `exec` 并点 Allow
- **Expected**: ② `False` 出现时间，Windows 是 16–22 秒。③ 1 秒内返回 `JupyterLab consent page is not attached; open the notebook … This call was not sent.`。④ 约 3 秒内回到 `True`（Windows 2.6–3.0 秒），计数器只比被拒之前多 1。记下这三个时间
- [x] Pass
- **Actual**: Chrome Window → Task Manager → End Task 强杀测试标签（进程68893）。每5秒采样，24793 ms内首次观察到 False/count0（真实转变在19.8–24.8秒之间）。断开后exec 62 ms拒绝，This call was not sent；从崩溃页点击Reload后2220 ms恢复True/count1；恢复后Allow只执行一次，rc2 counter 2。

### Test: MAC-RC2 5 + 9b 外部修改
- **Precondition**: 按交接手册建立独立测试环境，按文档顺序运行；只用模拟 Station，不调用模型。
- **Steps**: 先在菜单 File 里取消勾选 “Autosave Documents”（推断菜单名）。然后依次：`edit` → `add` → `run`（点 Allow）→ `same`。最后 File ▸ Reload Notebook from Disk（推断），自动保存继续关着
- **Expected**: `add` 返回 `success: false`，原因里有 `Notebook source or metadata changed on disk; refusing to overwrite it with the active frontend`，页面上没有新单元格。`run` 返回 `persistence_error`、`saved: false`。`same` 输出 `true`
- [x] Pass
- **Actual**: Settings → Autosave Documents 关闭自动保存（手册误写 File）；外部 edit SHA c2b9240a2a8ac0df。add 92 ms 返回 success:false 和 changed on disk，页面仍4 cells；run经Allow后 persistence_error/saved:false；same true；File → Reload Notebook from Disk → Reload恢复磁盘的5cells。

### Test: MAC-RC2 6 只追加输出
- **Precondition**: 按交接手册建立独立测试环境，按文档顺序运行；只用模拟 Station，不调用模型。
- **Steps**: `add`、`run`（点 Allow），重复 3 次；最后再 `run` 一次。之后在终端 C 执行下面“场景 6 的命令”
- **Expected**: 每次都是 `success: true`、`saved: true`、`notebook_path` 是 `control.ipynb`；除了审批框没有别的对话框。grep 结果里，这次加的 3 个编号各出现 2 次
- [x] Pass
- **Actual**: 三轮add+run及一次重执行均成功，四次run均saved:true/notebook_path:control.ipynb；没有审批框之外的对话框。grep验证编号2、3、4各出现2次。run含审批时间28829/6509/7521/8456 ms；add89/68/62 ms。

### Test: MAC-RC2 7 转义字符
- **Precondition**: 按交接手册建立独立测试环境，按文档顺序运行；只用模拟 Station，不调用模型。
- **Steps**: `s7`（要点两次 Allow）
- **Expected**: 两行 `S7 disk after … matches: true`；执行输出是 `'x\ty\nz\tc' 7`
- [x] Pass
- **Actual**: 两次Allow（补丁与执行）；S7 disk after add matches:true、S7 disk after patch matches:true；输出 repr(x\\ty\\nz\\tc) 长度7，与预期一致。

### Test: MAC-RC2 8 分析内核
- **Precondition**: 按交接手册建立独立测试环境，按文档顺序运行；只用模拟 Station，不调用模型。
- **Steps**: 新建一个 Python 3 notebook，存为 `analysis.ipynb`，运行下面的代码；然后客户端 `page`
- **Expected**: 输出 `False False`，列表里没有以 `mcp:` 开头的名字；`page` 仍是 `True`，`connectedAt` 没变
- [x] Pass
- **Actual**: 原手册普通Python3步骤输出True True、含mcp:active_cell/toolbar_control；查源码确认隔离只适用于名为qdevbot-analysis的kernelspec（前置遗漏）。注册到测试venv并选择QDevBot Analysis后重跑输出False False、[]；控制page仍True/count1，connectedAt保持03:47:25.170165Z。发现新spec时的一次刷新另记，不归因于分析内核。

### Test: MAC-RC2 9a 页面变慢
- **Precondition**: 按交接手册建立独立测试环境，按文档顺序运行；只用模拟 Station，不调用模型。
- **Steps**: 在 control.ipynb 的标签页按 Cmd+Option+I 打开开发者工具，Performance 面板 ▸ 齿轮 ▸ CPU 选 6x slowdown（推断）；然后 `md` 三次；做完关掉降速
- **Expected**: 每次 `success: true`，2 秒内完成（Windows 0.6–1.0 秒），页面上出现 Markdown 单元格；不能出现等 10 秒后报超时
- [x] Pass
- **Actual**: Chrome DevTools Performance → Environment settings → CPU → 6× slowdown（无需齿轮，与手册推断不同）；md三次success:true，1941/1067/1033 ms，三个Markdown均在页面出现。无10秒误超时。已恢复No throttling并关闭DevTools。

### Test: MAC-RC2 D1 启动
- **Precondition**: 按交接手册建立独立测试环境，按文档顺序运行；只用模拟 Station，不调用模型。
- **Steps**: 看窗口顶部，截图 `d1.png`
- **Expected**: 左上角的红绿灯在原来的位置。安全栏的文字和按钮都在红绿灯右边，没有东西压在红绿灯下面
- [x] Pass
- **Actual**: 2026-10-05，用户在 `1ec6a0a` 包的独立 idle profile 中人工确认红绿灯位置正常且未被遮挡。此前 AX 与截图证据保留。

### Test: MAC-RC2 D2 补丁 0022 在 Mac 上不能生效（它只给 Windows 用）
- **Precondition**: 按交接手册建立独立测试环境，按文档顺序运行；只用模拟 Station，不调用模型。
- **Steps**: 拖动顶部原生标题区；在安全栏的按钮上按住拖动；把窗口拉得很窄，截图 `d2.png`
- **Expected**: 拖标题区能像以前一样移动窗口；在按钮上拖不会移动窗口；窗口变窄后按钮文字变短，但不压红绿灯、按钮之间不重叠、栏高不变
- [x] Pass
- **Actual**: 修复前：2026-10-05 用户在 `1ec6a0a` 包中确认标题区完全不能拖动。修复后：用户在本轮 `8b2938d` 新宿主窗口中实际确认拖动已生效；自动行为测试同时确认 safety/terminal 按钮的 no-drag 区域。此前窄窗标签、44px栏高和无重叠证据保留。

### Test: MAC-RC2 D3 补丁 0024，空闲状态
- **Precondition**: 按交接手册建立独立测试环境，按文档顺序运行；只用模拟 Station，不调用模型。
- **Steps**: 鼠标悬停在 Stop Experiment 和 Emergency Stop 上，截图 `d3.png`
- **Expected**: 两个按钮都是灰色（不是红色），名字不变；光标变成禁止符号；提示文字是 “No Experiment holds control”
- [x] Pass
- **Actual**: 修复前：2026-10-05 用户确认 `1ec6a0a` 禁止光标正确但无可见提示。修复后：用户在本轮 `8b2938d` 新窗口中确认两个禁用按钮都显示 tooltip；全量行为测试确认文字为 `No Experiment holds control`、按钮保持 disabled、提示只读且在转移到另一 native 按钮时隐藏。

### Test: MAC-RC2 D4 补丁 0025，还没有 Project
- **Precondition**: 按交接手册建立独立测试环境，按文档顺序运行；只用模拟 Station，不调用模型。
- **Steps**: 点 Advanced Terminal，截图 `d4.png`
- **Expected**: 先显示 “Opening Advanced Terminal…”，然后变成黄色的 “Open a Project first”，约 8 秒后变回 `idle`；不会进入终端
- [x] Pass
- **Actual**: 原生鼠标点击Advanced Terminal后，黄色Open a Project first出现；未进入终端。后续观察已恢复idle。Opening瞬态过快，未单独截取；源代码/自动测试记录另留。

### Test: MAC-RC2 D5 Tutorial
- **Precondition**: 按交接手册建立独立测试环境，按文档顺序运行；只用模拟 Station，不调用模型。
- **Steps**: 在欢迎页的 Run Tutorial 下点 Run Tutorial 按钮
- **Expected**: 3 分钟内出现 Tutorial 指引（“sample Project is ready”）。**不要点** Send the guided prompt
- [x] Pass
- **Actual**: 首次使用已签名托管runtime；43.5秒内出现The sample Project is ready。仅创建模拟Project/Experiment，未点Send the guided prompt。

### Test: MAC-RC2 D6 有 Project 时的 Advanced Terminal
- **Precondition**: 按交接手册建立独立测试环境，按文档顺序运行；只用模拟 Station，不调用模型。
- **Steps**: 点 Advanced Terminal（或按 Cmd+反引号键），输入 `pwd`；然后点 Back to QDevBot
- **Expected**: 进入终端，`pwd` 有输出；没有残留 “Opening…”；终端标题是文件夹名，不是完整路径。回去后，栏里没有残留 “Advanced Terminal — …”
- [x] Pass
- **Actual**: 进入真实Project Terminal，pwd输出测试目录内QDevBot Projects/QDevBot Tutorial；标题为文件夹名QDevBot Tutorial，未残留Opening。Back to QDevBot后顶栏恢复idle，不残留Advanced Terminal标题。

### Test: MAC-RC2 D7 开始控制
- **Precondition**: 按交接手册建立独立测试环境，按文档顺序运行；只用模拟 Station，不调用模型。
- **Steps**: 点 Start control Session，截图 `d7.png`
- **Expected**: 约 3 分钟内出现 “Control is ready on the simulated Station”；两个按钮恢复原来的颜色，光标是普通箭头，没有提示文字；栏的大小不变
- [x] Pass
- **Actual**: 原手册干净profile首次失败（Model setup required，原证据保留）。补充仅本地GET模型目录+无效占位字符串后，138.5秒内见Control is ready on the simulated Station，Server/Agent/Kernel ready、InstrMCP connected。Stop/Emergency启用，Emergency恢复红色，无禁用title；未发guided prompt、未调用模型推理。此补测不代表真实模型联调。

### Test: MAC-RC2 D8 确认框
- **Precondition**: 按交接手册建立独立测试环境，按文档顺序运行；只用模拟 Station，不调用模型。
- **Steps**: 点 Stop Experiment，再点 Emergency Stop
- **Expected**: 前者弹出 Cancel / Stop and run safety finalization，后者弹出 Cancel / Emergency Stop now；两次都点 Cancel
- [x] Pass
- **Actual**: 普通模式Stop显示Cancel/Stop and run safety finalization；Emergency显示Cancel/Emergency Stop now。两次Cancel均关闭对话框，Control active保持。

### Test: MAC-RC2 D9 补丁 0023，终端模式下的确认框
- **Precondition**: 按交接手册建立独立测试环境，按文档顺序运行；只用模拟 Station，不调用模型。
- **Steps**: 在控制中按 Cmd+反引号键 进入终端，用鼠标点 Stop Experiment 和 Emergency Stop，截图 `d9.png`；然后回到 QDevBot
- **Expected**: 确认框里的按钮能用鼠标点到，点 Cancel 能关掉；没有对话框时，终端里照样能用鼠标点选
- [x] Pass
- **Actual**: 控制中Cmd+反引号成功进入Terminal；Stop和Emergency两确认框均打开。用实际鼠标坐标点两次Cancel均关闭且控制保持；无对话框时鼠标可点选Terminal并执行pwd，拖动选中pwd文字。d9截图保留。终端曾缩为很窄的文字列，为额外布局观察，未阻塞操作。

### Test: MAC-RC2 D10 真正停止
- **Precondition**: 按交接手册建立独立测试环境，按文档顺序运行；只用模拟 Station，不调用模型。
- **Steps**: 点 Stop Experiment ▸ Stop and run safety finalization
- **Expected**: 控制结束；两个按钮变回灰色，提示 No Experiment holds control
- [x] Pass
- **Actual**: 确认Stop and run safety finalization后出现Experiment stopped; safety finalization complete. No active control Experiment；Session标记stopped、InstrMCP disconnected，两个按钮重新灰色/disabled，Help为No Experiment holds control。正常停止真实模拟控制，非空闲状态代替。

### Test: MAC-RC2 D11 退出
- **Precondition**: 按交接手册建立独立测试环境，按文档顺序运行；只用模拟 Station，不调用模型。
- **Steps**: 按 Cmd+Q；5 秒后在终端执行 `pgrep -fl "QDevBot Desktop"; pgrep -fl jupyter; pgrep -fl ipykernel`
- **Expected**: 没有任何输出（Windows 上 0.8 秒内退出，2 秒后没有残留进程）
- [x] Pass
- **Actual**: 两次Cmd+Q均检查通过；补测真实控制正常停止后再次退出，5秒后QDevBot Desktop、jupyter、ipykernel三个系统pgrep均空（exit1无匹配），无残留。目录测试服务也已停止。

### Test: MAC-RC2 R1
- **Precondition**: 同一 control.ipynb 内核与客户端。
- **Steps**: 在单独单元格执行 %mcp_restart；客户端 exec，点击 Allow；读取 PID、端口与计数器。
- **Expected**: 一个 HTTP 404，一次 initialize、notifications/initialized、tools/list、resources/list；此后 200。计数器只加 1，PID 和端口不变，唯一监听者为内核。记录已知 cleanup warning。
- [x] Pass
- **Actual**: 一次404落在notebook_server_status；一次initialize200、notifications/initialized202、tools/list200、resources/list200，重试status200；Allow后rc2 counter3，只加1。PID58539/端口58922保持，唯一监听为内核。mcp_server.py:665 RuntimeWarning: coroutine QCodesReadOnlyTools.cleanup was never awaited（已知）。

### Test: MAC-RC2 R2
- **Precondition**: 同一 control.ipynb 内核与客户端。
- **Steps**: 在两个不同单元格分别执行 %mcp_close、%mcp_start；客户端 exec，点击 Allow；读取 PID、端口与计数器。
- **Expected**: 一个 HTTP 404，一次 initialize、notifications/initialized、tools/list、resources/list；此后 200。计数器只加 1，PID 和端口不变，唯一监听者为内核。记录已知 cleanup warning。
- [x] Pass
- **Actual**: 两个不同单元格%mcp_close、%mcp_start。一次status404后一次重新初始化（initialize200/notif202/tools200/resources200），其余200；一次Allow，counter4，只加1；PID58539、端口58922不变，唯一监听者仍内核。

### Test: MAC-RC2 R3
- **Precondition**: 同一 control.ipynb 内核与客户端。
- **Steps**: 点击 instrMCP 工具栏 Restart；客户端 exec，点击 Allow；读取 PID、端口与计数器。
- **Expected**: 一个 HTTP 404，一次 initialize、notifications/initialized、tools/list、resources/list；此后 200。计数器只加 1，PID 和端口不变，唯一监听者为内核。记录已知 cleanup warning。
- [x] Pass
- **Actual**: 工具栏Restart后一次status404，再初始化四步各一次（notif202为标准接受响应），随后200。一次Allow后counter5，只加1；PID58539、端口58922保持，唯一监听为内核。

### Test: MAC-RC2 B1 长阻塞单元格补充复现
- **Precondition**: 控制内核与审批页已连接；用户明确同意补做。
- **Steps**: 在控制Notebook运行40秒time.sleep；每1秒通过只读MCP查询页面attestation；结束后检查恢复。
- **Expected**: 记录是否复现Windows已知观察：阻塞约20秒后误判断开，内核空闲后自动重新连接；不修改instrMCP实现。
- [x] Fail
- **Actual**: 已复现Windows已知问题：40秒time.sleep过程中页面一直打开；16524 ms内观察到connected False/count0；结束后696 ms恢复True/count1，新的connectedAt。PID58539、counter5不变。只读采样65次；未改变instrMCP源码。

### Unified-main macOS scoped results — 2026-10-04
- Passed: 22 / 26
- Failed: 1 / 26 (known B1 liveness defect reproduced)
- Unverified visual subchecks: 3 / 26
- Initial Gate L0–L3: FAIL; initial per-suite results: 6 PASS / 4 FAIL (historical evidence retained).
- Final Mac Gate after the #81 repairs: PASS on `1ec6a0a` — 10 suites, 1611 tests and 4 compile/check commands, zero failed or skipped. Package and ad-hoc signature verification also passed; see https://github.com/caidish/qdevBot/issues/81#issuecomment-5987572086.
- Human follow-up on 2026-10-05: D1 passed; D2 failed (window cannot be dragged); D3 cursor passed but visible reason failed. These two product failures reopen the manual acceptance result; the earlier Gate pass remains historical evidence.
- D7–D10: tested after a local metadata-only provider prerequisite; no real key or model inference. Original D7 failure evidence preserved.
- Details: /Users/bb84/qdevbot-mac-test/out/results.txt
- Original mandatory laboratory cases and explicit scope exclusions preserved.

### Native chrome follow-up — 2026-10-05
- D1: user-confirmed normal traffic-light placement.
- D2: user-confirmed actual title-bar dragging restored on the 26-patch `8b2938d` candidate; behavioral no-drag checks pass.
- D3: user-confirmed visible hover tooltips on both disabled safety buttons; prior disabled-cursor confirmation preserved.
- Source/patch regression: 51/51 pass. Prepared-host behavioral suite: 13/13 pass, zero failed/skipped/flaky.
- Full L0–L3: PASS on `8b2938d`, 1614 tests + 4 commands, 0 failed/skipped; rebuilt 26-patch package and independent deep/strict ad-hoc signature verification passed on the same commit.
- Final scoped manual result: 25/26 passed, 1 known upstream B1 liveness defect reproduced, 0 unverified visual subchecks.
- Documentation-only head `e87dae6` records completion; product/package test commit remains `8b2938d`. Use #81 for the authoritative handoff.
