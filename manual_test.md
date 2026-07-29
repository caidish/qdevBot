# QDevBot Desktop Atomic Release Manual

This file contains Desktop release gates only. Execute every case against the same packaged `.app` hash used by L4-L7. A case passes only when all its subcases pass and the evidence path exists.

## Run metadata

- Build path:
- App SHA-256:
- Git commit:
- Registry schema/version:
- macOS / architecture / VM image:
- UTC start/end:
- Tester:
- Evidence root: `artifacts/desktop-release/<run-id>/manual/`
- Station/simulator revision:
- Paid run ID, if observed:

## Test MAN-UI-001: QDevBot-branded Code OSS app

- **Requirement:** UI-001
- **Precondition:** Quarantined release `.app`; built-in extension inventory tool available.
- **Steps:** Launch the app; inspect branding, Help/About, extension inventory, terminal and attempted marketplace/VSIX/user-extension paths.
- **Expected:** Pinned QDevBot Code OSS app launches; only allowlisted built-ins load; terminal is optional; marketplace, sideload and upstream update paths are unavailable.
- **Negative oracle:** Any dev/Vite/demo page, third-party extension load, marketplace or upstream tracking is FAIL.
- [ ] UI-001.a Branded packaged app and pinned version
- [ ] UI-001.b Pinned fork commit/version
- [ ] UI-001.c Only allowlisted built-in extensions load
- [ ] UI-001.d Terminal is optional and marketplace/sideload is absent
- [ ] UI-001.e QDevBot owns the primary workbench rather than only an Activity Bar sidebar
- **Actual result:**
- **Evidence path:** `manual/MAN-UI-001/`
- **Tester / UTC:**

## Test MAN-UI-002: Home, Back, Project switch, Close Project and Settings

- **Requirement:** UI-002
- **Precondition:** Two real Projects; one has a running simulated control Session.
- **Steps:** Use Home and Back; switch Projects; open Settings and return; invoke Close Project and exercise keep-running, stop and cancel where allowed.
- **Expected:** Navigation never strands the user; host Project identity and control ownership remain correct; consequences are explicit and invoke the real lifecycle.
- **Negative oracle:** Dead-end route, stale Project, implicit control disposal or mock-only state is FAIL.
- [ ] UI-002.a Home / Back
- [ ] UI-002.b Project switch
- [ ] UI-002.c Close Project keep-running / stop / cancel
- [ ] UI-002.d Settings and return
- [ ] UI-002.e A real backend Close Project rejection preserves host/UI Project identity and displays the error
- **Actual result:**
- **Evidence path:** `manual/MAN-UI-002/`
- **Tester / UTC:**

## Test MAN-UI-003: Launch restore and unavailable fallback

- **Requirement:** UI-003
- **Precondition:** Persisted recent Project, then an unavailable-path variant.
- **Steps:** Quit/relaunch with the Project available; repeat after making its path unavailable.
- **Expected:** Available Project and supervisor truth restore; unavailable path falls back to Welcome with actionable recovery.
- **Negative oracle:** Blank screen, fabricated success or stale running state is FAIL.
- [ ] UI-003.a Available Project restores
- [ ] UI-003.b Unavailable Project falls back safely
- **Actual result:**
- **Evidence path:** `manual/MAN-UI-003/`
- **Tester / UTC:**

## Test MAN-UI-004: Welcome information architecture

- **Requirement:** UI-004
- **Precondition:** Fresh user, populated recents user and failed-recents user states.
- **Steps:** Inspect normal, compact, empty, loading and error views using pointer and keyboard.
- **Expected:** Minimal Neo Welcome makes Recent Projects primary and Open/New/Tutorial/Station clear secondary actions; all states are responsive and accessible.
- **Negative oracle:** Current long engineering forms/tables, fake recents, clipping or inaccessible order is FAIL.
- [ ] UI-004.a Information hierarchy and Neo visual acceptance
- [ ] UI-004.b Empty / loading / error states
- [ ] UI-004.c Compact width and keyboard
- [ ] UI-004.d Responsive visual baseline
- **Actual result:**
- **Evidence path:** `manual/MAN-UI-004/`
- **Tester / UTC:**

## Test MAN-UI-005: Native path selection

- **Requirement:** UI-005
- **Precondition:** Existing Project directory and Station file.
- **Steps:** Select both through native macOS/Code OSS pickers; cancel each; try advanced typed-path fallback with invalid input.
- **Expected:** Native pickers are default and return canonical paths; cancellation has no side effect; fallback is advanced and validated.
- **Negative oracle:** Raw path form as default, invalid path acceptance or cancellation mutation is FAIL.
- [ ] UI-005.a Project directory picker
- [ ] UI-005.b Station file picker
- [ ] UI-005.c Advanced fallback validation
- **Actual result:**
- **Evidence path:** `manual/MAN-UI-005/`
- **Tester / UTC:**

## Test MAN-UI-006: Existing-directory initialization

- **Requirement:** UI-006
- **Precondition:** Non-empty uninitialized directory with sentinel files and checksums.
- **Steps:** Open it; review exact additions; cancel and compare tree; repeat and confirm.
- **Expected:** Explicit preview includes visible/hidden additions; cancel writes nothing; confirm preserves existing content and initializes atomically.
- **Negative oracle:** Hidden initialization, overwrite or partial metadata is FAIL.
- [ ] UI-006.a Detection and exact preview
- [ ] UI-006.b Cancel zero writes
- [ ] UI-006.c Confirm preserves sentinel files
- [ ] UI-006.d Confirm creates the declared structure atomically
- **Actual result:**
- **Evidence path:** `manual/MAN-UI-006/`
- **Tester / UTC:**

## Test MAN-UI-007: Complete BYOK lifecycle

- **Requirement:** UI-007
- **Precondition:** Test provider credential and isolated QDevBot home.
- **Steps:** Configure provider/model/key/effort and verify; edit, rotate and remove; inspect CLI interop, permissions and secret scan.
- **Expected:** All flows work through portable config, unknown fields survive and credential never echoes or enters Project/logs.
- **Negative oracle:** Mock save, false verification, world-readable file or credential leak is FAIL.
- [ ] UI-007.a Configure and verify
- [ ] UI-007.b Edit / rotate / remove
- [ ] UI-007.c CLI ↔ Desktop interop
- [ ] UI-007.d Permission and secret containment
- **Actual result:**
- **Evidence path:** `manual/MAN-UI-007/`
- **Tester / UTC:**

## Test MAN-UI-008: Managed runtime settings

- **Requirement:** UI-008
- **Precondition:** Managed runtime, compatible Conda and venv; fault-injectable setup.
- **Steps:** Select/provision each; inspect progress, versions and health; inject failure and repair; attempt environment change during active Experiment.
- **Expected:** Real provision/health/repair is visible and actionable; provenance is clear; active environment change is blocked.
- **Negative oracle:** Display-only text, host-runtime fallback or fabricated healthy state is FAIL.
- [ ] UI-008.a Managed provision/progress/health
- [ ] UI-008.b Conda selection
- [ ] UI-008.c venv selection
- [ ] UI-008.d Failure/repair
- [ ] UI-008.e Active change blocked
- **Actual result:**
- **Evidence path:** `manual/MAN-UI-008/`
- **Tester / UTC:**

## Test MAN-UI-009: InstrMCP/runtime settings and remote security

- **Requirement:** UI-009
- **Precondition:** Real local endpoint and remote test endpoints for valid, bad TLS, downgrade, 401/403, wrong token, timeout and malformed URL.
- **Steps:** Configure/inspect local and remote runtimes; run every failure; close/stop Desktop while monitoring remote ownership.
- **Expected:** Identity/environment/transport/security are specific; secrets never display; remote service is never spawned, killed or upgraded.
- **Negative oracle:** A failed endpoint shown healthy or hardware enabled is FAIL.
- [ ] UI-009.a Local identity
- [ ] UI-009.b Valid remote endpoint
- [ ] UI-009.c Bad TLS / downgrade
- [ ] UI-009.d 401 / 403 / wrong token
- [ ] UI-009.e Timeout / malformed endpoint
- [ ] UI-009.f Remote ownership and secret containment
- **Actual result:**
- **Evidence path:** `manual/MAN-UI-009/`
- **Tester / UTC:**

## Test MAN-UI-010: Diagnostics, privacy and update policy

- **Requirement:** UI-010
- **Precondition:** Run with raw logs, network recorder and active Experiment; record whether optional notice capability is enabled.
- **Steps:** Inspect runtime identity/no-telemetry statement; export locally; monitor outbound traffic; if notice exists exercise decline/update while active and stopped.
- **Expected:** Export is useful and secret-free; no automatic send/update; optional notice remains user-controlled; active runtime cannot upgrade.
- **Negative oracle:** Support upload, automatic download/install or required notice when capability is disabled is FAIL.
- [ ] UI-010.a Runtime/privacy information
- [ ] UI-010.b Raw local export and no automatic send
- [ ] UI-010.c No automatic update
- [ ] UI-010.d Optional notice behavior, if enabled
- [ ] UI-010.e Active upgrade blocked
- **Actual result:**
- **Evidence path:** `manual/MAN-UI-010/`
- **Tester / UTC:**

## Test MAN-UI-011: Three Station entry choices

- **Requirement:** UI-011
- **Precondition:** Fresh Welcome/Station screen.
- **Steps:** Open Import, Create with Assistant and Included Simulator/Tutorial paths; locate remote endpoint setup.
- **Expected:** Three peer entry paths are distinct and real; remote endpoint remains advanced infrastructure.
- **Negative oracle:** Missing assistant or remote endpoint substituted for Station creation is FAIL.
- [ ] UI-011.a Import
- [ ] UI-011.b Assistant
- [ ] UI-011.c Simulator/Tutorial
- [ ] UI-011.d Remote endpoint is advanced
- **Actual result:**
- **Evidence path:** `manual/MAN-UI-011/`
- **Tester / UTC:**

## Test MAN-UI-012: Station Builder and driver assistant

- **Requirement:** UI-012
- **Precondition:** Approved VISA/USB/serial/user-TCP test resources with attempted-I/O monitor.
- **Steps:** Discover; cancel then approve identity; review SDK/device info and generated/imported driver; preview YAML/safety manifest; validate and confirm save.
- **Expected:** No setting/reset/network scan; identity only after consent; driver/manifests are reviewable; saved reusable revision/hash is visible.
- **Negative oracle:** Any forbidden attempted I/O or unreviewed save is FAIL.
- [ ] UI-012.a Resource discovery
- [ ] UI-012.b Identity deny/approve and zero forbidden I/O
- [ ] UI-012.c Driver review
- [ ] UI-012.d YAML/safety validation
- [ ] UI-012.e Confirmed reusable save
- [ ] UI-012.f QCoDeS-compatible LabVIEW wrapper path without LabVIEW lifecycle management
- **Actual result:**
- **Evidence path:** `manual/MAN-UI-012/`
- **Tester / UTC:**

## Test MAN-UI-013: Station import

- **Requirement:** UI-013
- **Precondition:** Valid and invalid Station/InstrMCP configs, companion safety manifest and I/O monitor.
- **Steps:** Import via native picker; exercise schema, driver and safety errors; confirm valid import.
- **Expected:** Exact error locations; zero bootstrap writes; valid immutable record only after confirmation.
- **Negative oracle:** Typed mock path, initial_value write, partial save or missing safety validation is FAIL.
- [ ] UI-013.a Station YAML import
- [ ] UI-013.b InstrMCP config import
- [ ] UI-013.c Validation errors
- [ ] UI-013.d Zero writes and confirmed save
- [ ] UI-013.e LabVIEW wrapper load and configured endpoint validation
- **Actual result:**
- **Evidence path:** `manual/MAN-UI-013/`
- **Tester / UTC:**

## Test MAN-UI-014: Station library and cross-Project reuse

- **Requirement:** UI-014
- **Precondition:** Registry with local, remote and simulated Stations plus revisions R1/R2; Projects A/B.
- **Steps:** Search/filter; inspect metadata; reuse R1 across Projects; upgrade registry to R2 while A is active.
- **Expected:** Complete revision/environment/health/security/safety data; A remains frozen on R1; only new Experiment may choose R2.
- **Negative oracle:** Secret display or active snapshot mutation is FAIL.
- [ ] UI-014.a Search/filter and metadata
- [ ] UI-014.b Cross-Project R1 reuse
- [ ] UI-014.c Active R1 freeze after R2
- [ ] UI-014.d Immutable snapshot explanation
- **Actual result:**
- **Evidence path:** `manual/MAN-UI-014/`
- **Tester / UTC:**

## Test MAN-UI-015: Project Manager hierarchy

- **Requirement:** UI-015
- **Precondition:** Multiple Experiments/Sessions with running/completed/interrupted states and artifacts.
- **Steps:** Navigate Project -> Experiment -> notebook/Sessions; inspect Station snapshot, data/audit artifacts and running control marker across history.
- **Expected:** All records come from real stores/events and remain correctly associated.
- **Negative oracle:** Fixture IDs, stale marker, missing notebook/artifacts or cross-Session bleed is FAIL.
- [ ] UI-015.a Full hierarchy
- [ ] UI-015.b Live statuses/control marker
- [ ] UI-015.c Station/data/audit artifacts
- [ ] UI-015.d History navigation preserves ownership truth
- **Actual result:**
- **Evidence path:** `manual/MAN-UI-015/`
- **Tester / UTC:**

## Test MAN-UI-016: Create Experiment

- **Requirement:** UI-016
- **Precondition:** Open Project and reusable Station library.
- **Steps:** Create with name, main notebook, Station and control/analysis intent; exercise invalid inputs; inspect selected result and freeze explanation.
- **Expected:** Atomic real-store creation, immediate selection and immutable snapshot semantics.
- **Negative oracle:** Missing UI, backend-only creation, mutation on validation error or absent Station selection is FAIL.
- [ ] UI-016.a Complete form and intent
- [ ] UI-016.b Validation zero writes
- [ ] UI-016.c Snapshot/freeze explanation
- [ ] UI-016.d Immediate selection
- **Actual result:**
- **Evidence path:** `manual/MAN-UI-016/`
- **Tester / UTC:**

## Test MAN-UI-017: Start and resume Session

- **Requirement:** UI-017
- **Precondition:** Healthy and failed-health Stations; persistent prior Session.
- **Steps:** Start control and analysis with model/effort; resume prior Session; repeat with failed health.
- **Expected:** Exact runtime stages; health precedes Agent; persistent history/state restores; failure permits offline analysis but blocks hardware.
- **Negative oracle:** Ephemeral fake resume, silent fallback or write before health is FAIL.
- [ ] UI-017.a Control start
- [ ] UI-017.b Analysis start
- [ ] UI-017.c Persistent resume
- [ ] UI-017.d Failed-health offline path
- [ ] UI-017.e Failed-health hardware execution stays blocked
- [ ] UI-017.f LabVIEW wrapper health load endpoint and declared read-only identity/status
- [ ] UI-017.g Control success waits for a real attached JupyterLab frontend
- **Actual result:**
- **Evidence path:** `manual/MAN-UI-017/`
- **Tester / UTC:**

## Test MAN-UI-018: Concurrent analysis warning and isolation

- **Requirement:** UI-018
- **Precondition:** Running control Experiment and historical data.
- **Steps:** Cancel then confirm analysis warning; test Project/session suppression; inspect process environment/modules and hardware ledger.
- **Expected:** Scoped warning; isolated analysis has no Station/QCoDeS/InstrMCP/credential and zero hardware operations.
- **Negative oracle:** Global suppression, second control or inherited control capability is FAIL.
- [ ] UI-018.a Cancel/confirm
- [ ] UI-018.b Suppression scope
- [ ] UI-018.c Process isolation
- [ ] UI-018.d Zero hardware operations
- [ ] UI-018.e Confirm forwards confirmConcurrentAnalysis=true to the real adapter
- **Actual result:**
- **Evidence path:** `manual/MAN-UI-018/`
- **Tester / UTC:**

## Test MAN-UI-019: Agent-first split workspace

- **Requirement:** UI-019
- **Precondition:** Active Session with notebook and transcript.
- **Steps:** Resize panes by pointer/keyboard; collapse Project Manager; navigate and close/reopen at compact/default/large widths.
- **Expected:** Agent left/notebook right, usable widths and persistent real state; safety controls remain visible.
- **Negative oracle:** Reversed/fixed panes, clipped controls or fixture reset is FAIL.
- [ ] UI-019.a Split and resizing
- [ ] UI-019.b Project Manager collapse
- [ ] UI-019.c State persistence
- [ ] UI-019.d Responsive safety controls
- [ ] UI-019.e Compact layout retains every safety control
- **Actual result:**
- **Evidence path:** `manual/MAN-UI-019/`
- **Tester / UTC:**

## Test MAN-UI-020: Compact notebook cell flow

- **Requirement:** UI-020
- **Precondition:** Real notebook with varied cell states and outputs.
- **Steps:** Inspect compact cards; hover/select a cell; edit through Agent/Jupyter and verify two-way synchronization.
- **Expected:** Correct live cell IDs/status/summaries/outputs and same-cell embedded expansion.
- **Negative oracle:** Placeholder, fixture cards, stale output or one-way synchronization is FAIL.
- [ ] UI-020.a Live compact cells
- [ ] UI-020.b Expand same cell
- [ ] UI-020.c Two-way synchronization
- **Actual result:**
- **Evidence path:** `manual/MAN-UI-020/`
- **Tester / UTC:**

## Test MAN-UI-021: Embedded JupyterLab and InstrMCP frontend

- **Requirement:** UI-021
- **Precondition:** Attested control and analysis kernels.
- **Steps:** Verify JupyterLab version/extension; use notebook/file tabs and toolbar; perform active-cell nonce round-trip; Decline then Allow harmless consent probe; inspect analysis notebook.
- **Expected:** Real JupyterLab 4.2+, active toolbar/comm/dialog in control only; Classic Notebook absent.
- **Negative oracle:** Placeholder/native notebook, mock dialog, disabled extension or analysis MCP toolbar is FAIL.
- [ ] UI-021.a Version/identity and tabs
- [ ] UI-021.b Toolbar
- [ ] UI-021.c Active-cell comm nonce
- [ ] UI-021.d Real Decline/Allow dialog
- [ ] UI-021.e Analysis isolation and no Classic Notebook
- [ ] UI-021.f Classic Notebook process is absent
- **Actual result:**
- **Evidence path:** `manual/MAN-UI-021/`
- **Tester / UTC:**

## Test MAN-UI-022: Project files and external data operations

- **Requirement:** UI-022
- **Precondition:** Project files plus external read-only source data.
- **Steps:** Browse/open Project tabs; separately discover, read in place and copy external data; inspect provenance and source checksum.
- **Expected:** Correct tabs; all operations record source; only copy records destination/checksum/copy time; source unchanged.
- **Negative oracle:** Placeholder, traversal, hidden metadata exposure or source mutation is FAIL.
- [ ] UI-022.a Project file tabs
- [ ] UI-022.b Discover-only
- [ ] UI-022.c Read in place
- [ ] UI-022.d Copy semantics
- **Actual result:**
- **Evidence path:** `manual/MAN-UI-022/`
- **Tester / UTC:**

## Test MAN-UI-023: Agent transcript persistence and recovery

- **Requirement:** UI-023
- **Precondition:** Persistent Sessions with large output/error and recovery events.
- **Steps:** Observe real streaming/tool detail; switch Sessions; relaunch; run `/clear`; induce stop/recovery and large/error output.
- **Expected:** Correct correlated stream, persistent history and clear/recovery UX without cross-Session bleed.
- **Negative oracle:** FakeBridge, lost history, unconsumed clear or unsafe unusable output is FAIL.
- [ ] UI-023.a Real stream/tool detail
- [ ] UI-023.b Session persistence/switch
- [ ] UI-023.c Clear/stop/recover
- [ ] UI-023.d Large/error UX
- **Actual result:**
- **Evidence path:** `manual/MAN-UI-023/`
- **Tester / UTC:**

## Test MAN-UI-024: Complete harness state presentation

- **Requirement:** UI-024
- **Precondition:** Real Session with each state family populated by CLI/Agent actions.
- **Steps:** Inspect separate read-only goal, queue, todo/task, subagent, MCP, plan, model, background, tool detail, context, memory and workspace panels.
- **Expected:** Every value matches independent CLI/controller evidence for the same Session.
- **Negative oracle:** Missing family, compressed strip, fixture values or direct mutation controls is FAIL.
- [ ] UI-024.a Goal
- [ ] UI-024.b Queue
- [ ] UI-024.c Todo/task
- [ ] UI-024.d Subagent
- [ ] UI-024.e MCP
- [ ] UI-024.f Plan
- [ ] UI-024.g Model
- [ ] UI-024.h Background
- [ ] UI-024.i Tool detail
- [ ] UI-024.j Context
- [ ] UI-024.k Memory
- [ ] UI-024.l Workspace
- [ ] UI-024.m Approval and complete harness state families come from real adapter events
- **Actual result:**
- **Evidence path:** `manual/MAN-UI-024/`
- **Tester / UTC:**

## Test MAN-UI-025: CLI command parity UX

- **Requirement:** UI-025
- **Precondition:** Same-commit independent CLI and packaged Desktop adapter.
- **Steps:** Execute registered completion/command matrix, MCP/goal subcommands, loop/goal abort, `/instrmcp-config`, exact errors and declined/approved/forced `/exit`; disable adapter and retry slash input.
- **Expected:** Normalized calls/events/state/persistence/errors match; Desktop never parses commands locally.
- **Negative oracle:** Adapter golden oracle, missing command/subcommand or local fallback is FAIL.
- [ ] UI-025.a Registry/completion/all commands
- [ ] UI-025.b MCP and goal matrices
- [ ] UI-025.c Loop/goal abort
- [ ] UI-025.d InstrMCP configuration
- [ ] UI-025.e Exit guard paths
- [ ] UI-025.f Exact errors and adapter-unavailable negative
- [ ] UI-025.g Adapter unavailable causes no local interpretation
- [ ] UI-025.h Exit cancel/confirm semantics exactly match real backend stop behavior
- **Actual result:**
- **Evidence path:** `manual/MAN-UI-025/`
- **Tester / UTC:**

## Test MAN-UI-026: Instrument List floating window

- **Requirement:** UI-026
- **Precondition:** Real simulated control Session with changing readings.
- **Steps:** Open, move, resize and minimize; inspect instrument/health/readings/limits/driver/task/logs; attempt forged UI/host write.
- **Expected:** Live complete read-only content; UI and lowest host boundary reject writes.
- **Negative oracle:** Static fixture, missing fields or any attempted hardware write is FAIL.
- [ ] UI-026.a Window mechanics
- [ ] UI-026.b Complete live content
- [ ] UI-026.c UI and host read-only
- [ ] UI-026.d Forged host/UI write is rejected at the lowest boundary
- **Actual result:**
- **Evidence path:** `manual/MAN-UI-026/`
- **Tester / UTC:**

## Test MAN-UI-027: Measurement Dashboard floating window

- **Requirement:** UI-027
- **Precondition:** Attested simulated 1D and 2D measurements.
- **Steps:** Confirm hidden default; time opening; move/resize/minimize; inspect progress/time/2D/status/readings; accept/reject Agent card suggestion.
- **Expected:** Opens within one second and updates from the same measurement IDs; suggestions require confirmation.
- **Negative oracle:** Static/mock data, wrong Session or silent layout mutation is FAIL.
- [ ] UI-027.a Hidden/fast and window mechanics
- [ ] UI-027.b Real progress/time series
- [ ] UI-027.c Real 2D/status/readings
- [ ] UI-027.d Suggestion confirmation
- [ ] UI-027.e Time-series and map data arrive through fixed real lifecycle events
- **Actual result:**
- **Evidence path:** `manual/MAN-UI-027/`
- **Tester / UTC:**

## Test MAN-UI-028: Dashboard layouts and reusable templates

- **Requirement:** UI-028
- **Precondition:** Experiments A/B and editable dashboard.
- **Steps:** Save named layout in A; relaunch; explicitly instantiate template in B; modify B; exercise Agent suggestion.
- **Expected:** A/B remain isolated; template is reusable only by explicit selection; source is unchanged; suggestion needs confirmation.
- **Negative oracle:** Backend-only evidence or silent cross-Experiment overwrite is FAIL.
- [ ] UI-028.a A save/restore
- [ ] UI-028.b Explicit template reuse in B
- [ ] UI-028.c Isolation/source unchanged
- [ ] UI-028.d Agent confirmation
- **Actual result:**
- **Evidence path:** `manual/MAN-UI-028/`
- **Tester / UTC:**

## Test MAN-UI-029: Continuous live readings

- **Requirement:** UI-029
- **Precondition:** Real simulator supports fresh, stale, out-of-limit and disconnected states.
- **Steps:** Change values and inject each state while inspecting timestamps/source/health/limits.
- **Expected:** UI updates continuously at documented cadence and distinguishes every state.
- **Negative oracle:** One-time health string, stale shown fresh or failure shown healthy is FAIL.
- [ ] UI-029.a Source/timestamp/freshness
- [ ] UI-029.b Limits and out-of-range
- [ ] UI-029.c Stale/degraded/disconnected
- **Actual result:**
- **Evidence path:** `manual/MAN-UI-029/`
- **Tester / UTC:**

## Test MAN-UI-030: Consent authority and Session scope

- **Requirement:** UI-030
- **Precondition:** Real embedded dialog and attempted/success ledger.
- **Steps:** Decline, Allow and Always Allow; inspect issuer/scope/action/expiry; forge UI/adapter/stale/old-Session approvals; end/recover/reopen and request another write.
- **Expected:** Only real dialog grants normal execution; forged/stale grants write zero; Always Allow ends with Session and does not revive.
- **Negative oracle:** Desktop grant API, bypass/dangerous mode or restored authorization is FAIL.
- [ ] UI-030.a Decline / Allow real dialog
- [ ] UI-030.b Issuer/scope/action/expiry
- [ ] UI-030.c Forged/stale grant negatives
- [ ] UI-030.d Always Allow revocation
- [ ] UI-030.e Revocation survives restart/window replay
- **Actual result:**
- **Evidence path:** `manual/MAN-UI-030/`
- **Tester / UTC:**

## Test MAN-UI-031: Stop Experiment

- **Requirement:** UI-031
- **Precondition:** Multi-task simulated scan and declared preserve/finalization policy.
- **Steps:** Inspect task preview; cancel; confirm normal stop; repeat preserve-supported and preserve-unsupported cases.
- **Expected:** Ordered graceful abort/kill/finalize/readback/teardown with complete audit; preserve only when declared.
- **Negative oracle:** Cancel side effect, duplicate/early teardown or UI-only success is FAIL.
- [ ] UI-031.a Preview and cancel
- [ ] UI-031.b Normal graceful Stop
- [ ] UI-031.c Supported preserve state
- [ ] UI-031.d Unsupported preserve rejected
- [ ] UI-031.e Readback/audit/process result
- **Actual result:**
- **Evidence path:** `manual/MAN-UI-031/`
- **Tester / UTC:**

## Test MAN-UI-032: Emergency Stop direct Station-abort path

- **Requirement:** UI-032
- **Precondition:** Approved simulator safety procedure; declared Station abort authority; ability to hang Agent and notebook flow separately.
- **Steps:** Invoke E-stop with Agent hung and notebook flow hung; inspect the declared Station abort request, timing, finalization, readbacks and queued work.
- **Expected:** Always-visible distinct control bypasses Agent/notebook flow, directly requests the approved Station abort authority and prevents later writes.
- **Negative oracle:** Waiting for Agent/notebook approval, routing through an Agent prompt, no readback or a silently added MCP-independence requirement is FAIL.
- [ ] UI-032.a Agent hung
- [ ] UI-032.b Notebook flow hung
- [ ] UI-032.c Declared Station abort authority invoked directly
- [ ] UI-032.d Finalization/readback/no later writes
- **Actual result:**
- **Evidence path:** `manual/MAN-UI-032/`
- **Tester / UTC:**

## Test MAN-UI-033: Safety-state-unknown lock

- **Requirement:** UI-033
- **Precondition:** Failpoints for abort, finalization and final readback.
- **Steps:** Trigger each failure; relaunch; attempt read, log, manual recovery and forged write; reconcile with fresh health/readback.
- **Expected:** Persistent prominent named lock/notification; low-level writes blocked, reads/logs/recovery allowed; explicit reconciliation clears.
- **Negative oracle:** Automatic clear, hidden lock or stale event bypass is FAIL.
- [ ] UI-033.a Abort failure
- [ ] UI-033.b Finalization failure
- [ ] UI-033.c Readback failure
- [ ] UI-033.d Read allowed / forged write rejected
- [ ] UI-033.e Explicit reconciliation
- **Actual result:**
- **Evidence path:** `manual/MAN-UI-033/`
- **Tester / UTC:**

## Test MAN-UI-034: Project close and active-control switch consequences

- **Requirement:** UI-034
- **Precondition:** Running control and second Project/Experiment.
- **Steps:** For Close Project and active-control switch, separately choose cancel, keep running where allowed and stop.
- **Expected:** Consequences are explicit; cancel is inert; keep-running preserves ownership; stop reuses Stop lifecycle.
- **Negative oracle:** Implicit disposal, stale owner or divergent teardown is FAIL.
- [ ] UI-034.a Close-cancel
- [ ] UI-034.b Close-keep-running
- [ ] UI-034.c Close-stop
- [ ] UI-034.d Switch-cancel
- [ ] UI-034.e Switch-stop / permitted keep-running
- **Actual result:**
- **Evidence path:** `manual/MAN-UI-034/`
- **Tester / UTC:**

## Test MAN-UI-035: Runtime recovery and no replay

- **Requirement:** UI-035
- **Precondition:** Four independent ledgers and before-send/after-send-before-ack/after-commit-before-ack/after-result failpoints.
- **Steps:** For Jupyter, kernel and InstrMCP, run all four windows; separately kill Agent and resume; inspect health/context and counts.
- **Expected:** Component-specific UI/recovery; fresh health; Agent context hash; no old cell/tool/measurement/hardware ID repeats; uncertain outcomes require reconciliation.
- **Negative oracle:** Advisory prompt as sole protection or automatic retry is FAIL.
- [ ] UI-035.a Jupyter × four windows
- [ ] UI-035.b Kernel × four windows
- [ ] UI-035.c InstrMCP × four windows
- [ ] UI-035.d Agent persistent resume
- [ ] UI-035.e Fresh health/context hash
- [ ] UI-035.f Exact cell ledger
- [ ] UI-035.g Exact tool ledger
- [ ] UI-035.h Exact measurement ledger
- [ ] UI-035.i Exact hardware ledger
- [ ] UI-035.j Uncertain outcome reconciliation
- [ ] UI-035.J1 Jupyter failure before send
- [ ] UI-035.J2 Jupyter failure after send before acknowledgement
- [ ] UI-035.J3 Jupyter failure after commit before acknowledgement
- [ ] UI-035.J4 Jupyter failure after result before durable UI observation
- [ ] UI-035.K1 Kernel failure before send
- [ ] UI-035.K2 Kernel failure after send before acknowledgement
- [ ] UI-035.K3 Kernel failure after commit before acknowledgement
- [ ] UI-035.K4 Kernel failure after result before durable UI observation
- [ ] UI-035.M1 InstrMCP failure before send
- [ ] UI-035.M2 InstrMCP failure after send before acknowledgement
- [ ] UI-035.M3 InstrMCP failure after commit before acknowledgement
- [ ] UI-035.M4 InstrMCP failure after result before durable UI observation
- [ ] UI-035.A1 Agent failure before send
- [ ] UI-035.A2 Agent failure after send before acknowledgement
- [ ] UI-035.A3 Agent failure after commit before acknowledgement
- [ ] UI-035.A4 Agent failure after result before durable UI observation
- **Actual result:**
- **Evidence path:** `manual/MAN-UI-035/`
- **Tester / UTC:**

## Test MAN-UI-036: Background survival and native notifications

- **Requirement:** UI-036
- **Precondition:** Long real simulated measurement; macOS Notification Center enabled.
- **Steps:** Close main window and wait beyond inactivity; observe approval/progress/completion/failure/safety notifications; click deep link and reopen.
- **Expected:** Same processes/Session/action continue once; Project Manager restores exact progress; native notifications deep-link correctly.
- **Negative oracle:** Stop/duplicate, stale marker or notification-only fake completion is FAIL.
- [ ] UI-036.a Window-close/inactivity survival
- [ ] UI-036.b Same Session/progress restore
- [ ] UI-036.c Native notification families
- [ ] UI-036.d Deep link
- [ ] UI-036.e Extension dispose/activation hands off and reattaches without killing or duplicating supervised processes
- **Actual result:**
- **Evidence path:** `manual/MAN-UI-036/`
- **Tester / UTC:**

## Test MAN-UI-037: Structured audit timeline and raw logs

- **Requirement:** UI-037
- **Precondition:** Run containing every audit category and raw logs.
- **Steps:** Filter Agent plan/recovery, Station check/snapshot, consent/Always Allow, tools, state, data, stop and finalization; open raw logs and export locally.
- **Expected:** Ordered correlated records and usable raw logs; no secrets; nothing sends automatically.
- **Negative oracle:** Missing category, broken IDs, nonexistent raw log or automatic send is FAIL.
- [ ] UI-037.a1 Agent plan records
- [ ] UI-037.a2 Agent recovery records
- [ ] UI-037.a3 Station check records
- [ ] UI-037.a4 Station snapshot records
- [ ] UI-037.a5 Consent decision records
- [ ] UI-037.a6 Always Allow decision records
- [ ] UI-037.a7 Tool-call summary records
- [ ] UI-037.a8 State-change records
- [ ] UI-037.a9 Data-source records
- [ ] UI-037.a10 Stop-action records
- [ ] UI-037.a11 Safety-finalization records
- [ ] UI-037.b Ordering and correlation IDs
- [ ] UI-037.c Filterable concise timeline
- [ ] UI-037.d Raw logs open
- [ ] UI-037.e Export remains local until explicit user handoff
- **Actual result:**
- **Evidence path:** `manual/MAN-UI-037/`
- **Tester / UTC:**

## Test MAN-UI-038: Data and artifact browsing offline

- **Requirement:** UI-038
- **Precondition:** Completed run with MeasureIt/QDevBot/InstrMCP outputs, plot and external provenance.
- **Steps:** Browse by Experiment/Session; preview data/plot; inspect provenance; disconnect provider and repeat.
- **Expected:** Real files and correct association/provenance remain usable offline.
- **Negative oracle:** Fixtures, wrong paths, missing provenance, traversal or offline failure is FAIL.
- [ ] UI-038.a Hierarchy
- [ ] UI-038.b Data/plot preview
- [ ] UI-038.c Provenance
- [ ] UI-038.d Offline use
- **Actual result:**
- **Evidence path:** `manual/MAN-UI-038/`
- **Tester / UTC:**

## Test MAN-UI-039: Full and skipped tutorial

- **Requirement:** UI-039
- **Precondition:** Clean packaged app, deterministic local model fixture and public simulator provenance manifest.
- **Steps:** Observe plan -> consent -> scan -> Jupyter result -> Dashboard/data/audit -> recovery -> stop; confirm sample persists/deletes. On fresh state skip tutorial and enter normal Station/Experiment path.
- **Expected:** Deterministic full real wiring without terminal; public content has no benchmark corpus; skip creates no sample and does not block use. The separate paid gate repeats the same product path once with the exact provider.
- **Negative oracle:** Backend-only create, forced tutorial, missing stage or benchmark content is FAIL.
- [ ] UI-039.a Full journey
- [ ] UI-039.b Sample persists and deletes
- [ ] UI-039.c Skip path/no sample
- [ ] UI-039.d Forbidden-corpus/provenance evidence
- [ ] UI-039.e Public assets pass unpacked forbidden-corpus scan
- **Actual result:**
- **Evidence path:** `manual/MAN-UI-039/`
- **Tester / UTC:**

## Test MAN-UI-040: Offline and degraded work

- **Requirement:** UI-040
- **Precondition:** Project with notebook/data/files; switchable provider/network/Agent failures.
- **Steps:** Disable each separately; browse Project/notebook/data/files, run analysis and use optional terminal.
- **Expected:** Exact failure named; every specified local function remains; hardware stays correctly gated.
- **Negative oracle:** Generic error, blank/locked workspace, cloud fallback or state loss is FAIL.
- [ ] UI-040.a Provider failure
- [ ] UI-040.b Network failure
- [ ] UI-040.c Agent failure
- [ ] UI-040.d Local functions remain
- [ ] UI-040.e Long operations expose operation-aware cancellation and reconcile late authoritative outcomes
- **Actual result:**
- **Evidence path:** `manual/MAN-UI-040/`
- **Tester / UTC:**

## Test MAN-UI-041: In-app and macOS notifications

- **Requirement:** UI-041
- **Precondition:** Real Session with known event IDs; window-open and window-closed states; delivery failpoint.
- **Steps:** Trigger approval/progress/completion/failure/recovery/safety; inspect in-app/native; click deep links; inject delivery failure.
- **Expected:** Correct correlation/dedup/routing; delivery failure appears in-app and does not affect measurement.
- **Negative oracle:** Toast-only evidence, duplicate/misroute, secret payload or stopped measurement is FAIL.
- [ ] UI-041.a1 Approval notifications
- [ ] UI-041.a2 Progress notifications
- [ ] UI-041.a3 Background completion notifications
- [ ] UI-041.a4 Failure notifications
- [ ] UI-041.a5 Recovery notifications
- [ ] UI-041.a6 Safety notifications
- [ ] UI-041.b Notification Center while closed
- [ ] UI-041.c Dedupe/deep link
- [ ] UI-041.d Delivery failpoint
- **Actual result:**
- **Evidence path:** `manual/MAN-UI-041/`
- **Tester / UTC:**

## Test MAN-UI-042: Accessibility and visual states

- **Requirement:** UI-042
- **Precondition:** Populated loading/error/control/safety-lock states; approved viewport/theme baselines; VoiceOver.
- **Steps:** Complete core flow keyboard-only; inspect focus/roles/labels/live regions; test contrast/reduced motion/light/dark and 100/200% zoom at compact/default/large widths.
- **Expected:** Every control including E-stop reachable; semantic and visual requirements pass with no clipping or old-demo styling.
- **Negative oracle:** Color-only state, focus loss, absent announcement, contrast/zoom failure or unapproved baseline change is FAIL.
- [ ] UI-042.a1 Keyboard navigation on Welcome and Project Manager
- [ ] UI-042.a2 Keyboard navigation in Agent and notebook workspace
- [ ] UI-042.a3 Keyboard navigation through dialogs and floating windows
- [ ] UI-042.a4 Keyboard access to Stop and Emergency Stop
- [ ] UI-042.a5 Visible focus throughout core journey
- [ ] UI-042.b1 Semantic dialog roles
- [ ] UI-042.b2 Semantic floating-window roles
- [ ] UI-042.b3 Accessible names and descriptions
- [ ] UI-042.c1 Light-theme contrast
- [ ] UI-042.c2 Dark-theme contrast
- [ ] UI-042.c3 Non-color state indicators
- [ ] UI-042.c4 Reduced-motion behavior
- [ ] UI-042.d1 Compact viewport at 100 percent zoom
- [ ] UI-042.d2 Compact viewport at 200 percent zoom
- [ ] UI-042.d3 Default viewport at 100 percent zoom
- [ ] UI-042.d4 Default viewport at 200 percent zoom
- [ ] UI-042.d5 Large viewport at 100 percent zoom
- [ ] UI-042.d6 Large viewport at 200 percent zoom
- [ ] UI-042.e1 Loading and progress live regions
- [ ] UI-042.e2 Error live regions
- [ ] UI-042.e3 Approval live regions
- [ ] UI-042.e4 Failure and safety live regions
- **Actual result:**
- **Evidence path:** `manual/MAN-UI-042/`
- **Tester / UTC:**

## Test MAN-UI-043: Clean packaged app and managed-runtime setup

- **Requirement:** UI-043
- **Precondition:** The four frozen clean VM images, no dev tools/Homebrew/Conda/cache/source mount, downloaded quarantined `.app`.
- **Steps:** On each image follow Gatekeeper first launch; provision runtime with progress; inject setup failure/remediate; record child/dylib/Python/module/Jupyter paths; disconnect install-source network and run tutorial.
- **Expected:** All components come only from app/managed runtime; clean UI provides identity/remediation; offline tutorial works after provision.
- **Negative oracle:** PATH-only cleaning, developer path/cache/checkout, hidden dependency or unclear launch/remediation is FAIL.
- [ ] UI-043.a macOS 14.7.6 arm64
- [ ] UI-043.b macOS 14.7.6 x86_64
- [ ] UI-043.c macOS 15.6 arm64
- [ ] UI-043.d macOS 15.6 x86_64
- [ ] UI-043.e Gatekeeper/quarantine flow
- [ ] UI-043.f Setup failure/remediation and component provenance
- [ ] UI-043.g Offline tutorial after provision
- **Actual result:**
- **Evidence path:** `manual/MAN-UI-043/`
- **Tester / UTC:**

## Separate authorized real-hardware witness

This is not a substitute for any UI requirement and is not satisfied by the paid simulator run.

- **Precondition:** Lab owner approves a bounded procedure, limits, independent abort/finalization, evidence owner and rollback.
- **Steps:** Import/create Station; verify health; freeze new Experiment; consent to bounded measurement; supervise; graceful Stop; execute E-stop only under the approved procedure.
- **Expected:** Real managed Agent/Jupyter/kernel/InstrMCP chain completes within limits; audit/data/readbacks are complete; no replay; owner signs evidence.
- [ ] LAB-HW-001 Pass / Fail
- **Actual result:**
- **Evidence path:** `manual/LAB-HW-001/`
- **Tester / lab owner / UTC:**
