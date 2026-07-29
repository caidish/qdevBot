# QDevBot Desktop Atomic Release Test Plan

**Status:** Current release verdict is **FAIL**.

**Reason:** All 43 frontend audit rows are Missing, Partial, Display-only, Backend-only, or Mock-only. A typed transport prototype and its passing unit tests are not a PRD-complete Desktop UI.

**Authoritative machine registry:** `tests/desktop/release-test-registry.json`

## 1. Fail-closed completion rule

A requirement is complete only if the registry verifier proves all of the following for the same hashed packaged `.app`:

1. The audit row has one stable requirement ID and unique automatic/manual IDs.
2. Its registered executable test file exists, is discovered by the declared native runner, and emits exactly one passing native result for every `[automaticTestId] [caseId]` pair.
3. The test runs at the declared layer with `mockAllowed: false`; source comments and self-written pass counts never count as execution.
4. The real-wiring oracle and negative oracle both pass using the same Project, Experiment, Session, request, operation and component identities.
5. Registry `currentStatus` is `PRESENT_REAL_WIRING`.
6. No test is skipped, focused with `.only`, silently quarantined, undiscovered, or missing evidence.

`FAIL_MISSING`, `FAIL_PARTIAL`, `FAIL_MOCK_ONLY`, `FAIL_DISPLAY_ONLY`, `FAIL_BACKEND_ONLY`, `FAIL_UNREGISTERED`, and `FAIL_UNVERIFIABLE` are release failures. A future plan, backend endpoint without UI, mock-backed component, screenshot without a backend oracle, or one composite journey cited for several missing components cannot be counted as coverage.

Run the schema audit independently from release readiness:

```bash
npm run test:desktop:verify-manifest:schema
npm run test:desktop:verify-manifest
npm run test:desktop:verifier:self
```

The first command validates traceability structure. `npm run test:desktop:release:preflight` audits frozen-source, packaged-app, registered-spec and manual-evidence readiness without executing product tests. The full command intentionally exits nonzero against the current incomplete product and prints every missing test/status. It may become green only after real tests and evidence exist.

## 2. Fixed release interfaces

These names are the release API; they are not suggestions. A missing script, zero discovered tests or absent machine-readable report is a failed gate.

| Gate | Required command | Required report | Mock policy |
|---|---|---|---|
| Registry | `npm run test:desktop:verify-manifest` | hashed `run-manifest.json` plus per-gate native reports | No mocks |
| L0 build/static | `npm run test:desktop:l0` | type, build, forbidden-import and package-capability reports | No mocks |
| L1 unit | `npm run test:desktop:l1` | backend/frontend native Vitest JSON, with zero discovery or any skip rejected | Mocks allowed only for pure unit dependencies |
| L2 parity/contract | `npm run test:desktop:l2` | schema plus independent CLI/Desktop parity report | Adapter cannot be mocked |
| L3 real integration | `npm run test:desktop:l3` | component attestation, process graph and wiring results | No internal boundary mocked |
| L4 packaged UI | `npm run test:desktop:l4` | Playwright traces/screenshots/network/process evidence | Packaged app only; no Vite/demo |
| L5 failure/safety | `npm run test:desktop:l5` | fault-window ledgers, stop/recovery/safety evidence | Real processes + fault-injectable simulator |
| L6 clean package | `npm run test:desktop:l6` | per-VM package/Gatekeeper/runtime provenance | No developer runtimes/caches/mounts |
| L7 paid | `QDEVBOT_PAID_E2E=1 npm run test:desktop:l7` | redacted request/response authority, cost, secret scan | Exact real provider only; no fallback |
| Full release | `npm run test:desktop:release` | consolidated hashed manifest and strict-schema evidence | Runs Registry then L0-L7 |

All commands above now exist. The runner executes Vitest or native Playwright directly, parses their JSON reports and fails on missing files, reports, dependencies, case IDs, components, evidence or packaged-app identity. The product remains red because the 50 registered release spec files and packaged app evidence are not yet present. `--preflight` may audit readiness without executing product tests; it cannot produce a passing release.

Native tests run only in a disposable release account/VM explicitly marked with `QDEVBOT_RELEASE_ISOLATED_MACHINE=1`. The harness creates isolated Code OSS user-data and extension directories, rejects Vite/demo URLs and removes credential-like and runtime-injection environment variables before launching the packaged app. The Playwright controller may use the authorized credential to complete BYOK through the UI; Electron and its Jupyter/InstrMCP children must not inherit it.

## 3. One-to-one frontend audit registry

The registry below mirrors every row of `docs/reports/qdevbot-desktop-frontend-prd-gap-audit.md`. Full real/negative oracles, exact test names, atomic assertion markers and evidence paths are stored in the machine registry.

| Requirement | Audit surface | Automatic / manual | Layer | Current result |
|---|---|---|---|---|
| UI-001 | QDevBot-branded Code OSS app | AUTO-UI-001 / MAN-UI-001 | L6 package | FAIL_MISSING |
| UI-002 | App navigation | AUTO-UI-002 / MAN-UI-002 | L4 native UI | FAIL_MISSING |
| UI-003 | Launch restore | AUTO-UI-003 / MAN-UI-003 | L4 native UI | FAIL_MISSING |
| UI-004 | Welcome information architecture | AUTO-UI-004 / MAN-UI-004 | L4 native UI | FAIL_MOCK_ONLY |
| UI-005 | Native path selection | AUTO-UI-005 / MAN-UI-005 | L4 native UI | FAIL_MISSING |
| UI-006 | Existing-directory initialization | AUTO-UI-006 / MAN-UI-006 | L3 integration | FAIL_MISSING |
| UI-007 | BYOK first setup | AUTO-UI-007 / MAN-UI-007 | L3 integration | FAIL_MOCK_ONLY |
| UI-008 | Managed runtime settings | AUTO-UI-008 / MAN-UI-008 | L3 integration | FAIL_DISPLAY_ONLY |
| UI-009 | InstrMCP/runtime settings | AUTO-UI-009 / MAN-UI-009 | L3 integration | FAIL_MISSING |
| UI-010 | Diagnostics/privacy/update settings | AUTO-UI-010 / MAN-UI-010 | L4 native UI | FAIL_MISSING |
| UI-011 | Station entry choice | AUTO-UI-011 / MAN-UI-011 | L4 native UI | FAIL_MOCK_ONLY |
| UI-012 | Station Builder / driver assistant | AUTO-UI-012 / MAN-UI-012 | L3 integration | FAIL_MISSING |
| UI-013 | Station import | AUTO-UI-013 / MAN-UI-013 | L3 integration | FAIL_MOCK_ONLY |
| UI-014 | Station library | AUTO-UI-014 / MAN-UI-014 | L3 integration | FAIL_MOCK_ONLY |
| UI-015 | Project Manager hierarchy | AUTO-UI-015 / MAN-UI-015 | L4 native UI | FAIL_MOCK_ONLY |
| UI-016 | Create Experiment | AUTO-UI-016 / MAN-UI-016 | L3 integration | FAIL_MISSING |
| UI-017 | Start/resume Session | AUTO-UI-017 / MAN-UI-017 | L3 integration | FAIL_MISSING |
| UI-018 | Concurrent analysis warning | AUTO-UI-018 / MAN-UI-018 | L3 integration | FAIL_MISSING |
| UI-019 | Agent-first split workspace | AUTO-UI-019 / MAN-UI-019 | L4 native UI | FAIL_MOCK_ONLY |
| UI-020 | Compact notebook cell flow | AUTO-UI-020 / MAN-UI-020 | L4 native UI | FAIL_MISSING |
| UI-021 | Embedded JupyterLab 4.2+ | AUTO-UI-021 / MAN-UI-021 | L5 real runtime | FAIL_MISSING |
| UI-022 | Project file tabs | AUTO-UI-022 / MAN-UI-022 | L4 native UI | FAIL_MISSING |
| UI-023 | Agent transcript | AUTO-UI-023 / MAN-UI-023 | L3 integration | FAIL_MOCK_ONLY |
| UI-024 | Harness state presentation | AUTO-UI-024 / MAN-UI-024 | L3 integration | FAIL_MOCK_ONLY |
| UI-025 | CLI command parity UX | AUTO-UI-025 / MAN-UI-025 | L4 native UI | FAIL_PARTIAL |
| UI-026 | Instrument List floating window | AUTO-UI-026 / MAN-UI-026 | L4 native UI | FAIL_MISSING |
| UI-027 | Measurement Dashboard floating window | AUTO-UI-027 / MAN-UI-027 | L4 native UI | FAIL_MISSING |
| UI-028 | Dashboard layout/template | AUTO-UI-028 / MAN-UI-028 | L3 integration | FAIL_BACKEND_ONLY |
| UI-029 | Live readings | AUTO-UI-029 / MAN-UI-029 | L5 real runtime | FAIL_MISSING |
| UI-030 | Consent | AUTO-UI-030 / MAN-UI-030 | L5 real runtime | FAIL_MISSING |
| UI-031 | Stop Experiment | AUTO-UI-031 / MAN-UI-031 | L5 failure E2E | FAIL_MISSING |
| UI-032 | Emergency Stop | AUTO-UI-032 / MAN-UI-032 | L5 failure E2E | FAIL_MISSING |
| UI-033 | Safety-state-unknown lock | AUTO-UI-033 / MAN-UI-033 | L5 failure E2E | FAIL_MISSING |
| UI-034 | Project close/switch consequences | AUTO-UI-034 / MAN-UI-034 | L5 failure E2E | FAIL_MISSING |
| UI-035 | Runtime recovery | AUTO-UI-035 / MAN-UI-035 | L5 failure E2E | FAIL_MISSING |
| UI-036 | Background survival | AUTO-UI-036 / MAN-UI-036 | L5 failure E2E | FAIL_MISSING |
| UI-037 | Structured audit timeline | AUTO-UI-037 / MAN-UI-037 | L3 integration | FAIL_MISSING |
| UI-038 | Data/artifact browsing | AUTO-UI-038 / MAN-UI-038 | L3 integration | FAIL_MISSING |
| UI-039 | Tutorial journey | AUTO-UI-039 / MAN-UI-039 | L4 native UI | FAIL_BACKEND_ONLY |
| UI-040 | Offline/degraded mode | AUTO-UI-040 / MAN-UI-040 | L5 failure E2E | FAIL_MISSING |
| UI-041 | Notifications | AUTO-UI-041 / MAN-UI-041 | L4 native UI | FAIL_MOCK_ONLY |
| UI-042 | Accessibility | AUTO-UI-042 / MAN-UI-042 | L4 native UI | FAIL_MISSING |
| UI-043 | Managed-runtime setup / packaging UI | AUTO-UI-043 / MAN-UI-043 | L6 clean macOS | FAIL_MISSING |

No row is presently `PRESENT_REAL_WIRING`; therefore no frontend-complete claim is allowed.

## 4. Native runner and evidence contract

The registry currently enumerates 43 UI requirements, seven cross-cutting gates, 263 UI atomic cases, 102 cross-cutting atomic cases and 85 CLI/harness inventory cases. Adding one negative-oracle case to every automatic gate and one user-route reachability case to every UI requirement yields 543 exact native result IDs. `manual_test.md` independently carries 263 UI checkboxes.

Vitest and Playwright test titles must contain one exact `[AUTO-…] [case-id]` pair. Every native result may satisfy exactly one registered case, and native-result count must equal expected-case count; a single title containing several case tags fails. The base Vitest configuration excludes `tests/desktop-release/**`; a separate release Vitest configuration admits only contract/integration specs, while Playwright admits only native UI/E2E/package/paid/security specs. The release runner rejects zero discovery, missing or duplicate IDs, untagged cases, failed/pending/todo/skipped/interrupted results, nonzero runner exit and absent native report. Per-gate `result.json` is generated from the parsed native report; test code cannot declare its own counts.

The 43 `REACH-UI-…` cases run together under native `AUTO-GATE-ATTEST-001`, not inside L3 Vitest suites. Starting from packaged-app navigation, each case must expose its registered accessible landmark; the gate's strict attestation contains the exact 43 route/landmark/window observations in audit order. The packaged app is a worker-scoped fixture, so all observations share one root PID. The Playwright runner—not spec code—automatically records the trace. After the native run, the release runner binds each observation to the unique passed `REACH-UI-…` test ID and its sole automatic `trace` attachment; zero, duplicate, custom or spec-supplied traces fail. Each observation must also match the probed packaged-app root PID, one visible locator, the installed Playwright context metadata, and a trace frame snapshot containing the actual release-window URL; development, fake, out-of-build and out-of-order observations fail. This preserves backend integration layers while still proving every visible surface in the packaged host.

Five strict JSON Schemas cover run manifest, runner result, real-wiring attestation, negative observation and manual evidence. They are compiled and executed on artifact write/read, not merely checked for parseability. A per-gate unpredictable challenge binds the observed component paths/hashes/PIDs/transport peers to the run, app hash, registry hash and Project/Experiment/Session/request/operation/event correlation chain. A runner-owned live-probe monitor reads the attestation while the native worker is still alive, independently probes paths/hashes/PIDs/argv, sanitized launch environment, runner ancestry and OS-visible stdio/Unix-socket/TCP peers, and only then permits fixture teardown. The parent sends an ephemeral Ed25519 private key to that monitor over a private pipe; the monitor signs its probe record, and the parent rejects post-ACK rewrites before using it. The validator also rejects reused PIDs/paths, invented versions, command-line path mentions that are not the executed artifact, untrusted runtime injection, processes outside the runner launch lineage, self-peers, TCP listeners/same-port wrong hosts and unobserved transport.

Negative expected values are fixed per gate in `negativeExpectedByRequirement`. The runner selects the producer component by immutable layer/requirement policy and fixes both the per-gate Unix-socket path and ledger path before test execution. The monitor accepts only that socket when it is OS-observed on the selected live component and sends the unpredictable gate challenge; after the response it probes again and requires that same component to retain an open descriptor for the fixed ledger. Its signed record captures both the runtime's structured response and this ownership observation. Each gate uses a genesis-only append ledger: exactly one correlated `sequence: 1` entry, a zero previous hash and a recomputed entry hash. The runner-owned oracle probe parses that strict ledger, recomputes every check, discards any spec-authored expected/observed/pass fields, then binds the expected registry value and signed runtime observation to the unique native `NEG-…` result. A test-selected endpoint/path, arbitrary JSON renamed as a ledger, test-writable pass claim, self-declared producer/PID, empty expectation, or unmentioned observed field is not an oracle.

The verifier self-suite executes a real all-green Vitest fixture and proves that comment-only registration, conditional skip, failure, missing VM case, cross-runner test discovery, one-result/many-case compression, fake `transport: real`, empty or reused components, fake surface URLs, contradictory, empty or extra-field negative observations, wrong app hash, stale or cross-Session evidence, malformed schema artifacts and wrong negative oracle all fail closed.

## 5. Real-wiring evidence rules

An L3-L7 run records the following before any product assertion:

- packaged app SHA-256 and Code OSS commit/version;
- built-in extension allowlist hashes and loaded-extension inventory;
- adapter binary path/hash;
- Jupyter version, server PID/root/endpoint and loaded extension registry;
- control/analysis kernel IDs, absolute interpreter and environment-key names;
- `instrmcp` and `qcodes` distribution version plus module `__file__`;
- InstrMCP remote/commit/clean status or immutable environment lock hash;
- Station YAML/safety-manifest/driver hashes;
- transport peer endpoint and MCP protocol challenge response;
- active-cell comm nonce round-trip;
- Project, Experiment, Session, request, operation and event IDs.

A same-name stub, dirty unmanaged checkout, wrong Conda environment, mock module path, Vite/dev/demo URL or unregistered endpoint fails `AUTO-GATE-ATTEST-001` even if the visible UI appears correct.

## 6. CLI/TUI parity gate

`AUTO-UI-025` and `AUTO-GATE-PARITY-001` build their inventory from the same-commit CLI registry, then run independent CLI and Desktop child processes. Adapter-generated golden fixtures are forbidden.

Atomic coverage includes:

- every slash command and subcommand, completion, normalized output/event/state, persistence and exact errors;
- `/mcp` matrix and real `/instrmcp-config`/`/params` operations;
- `/goal` lifecycle and queue matrix;
- loop/goal abort, doom/hard cap and goal pause behavior;
- declined, approved and forced `/exit`, followed by the host Stop lifecycle;
- hooks, skills, prompt/profile composition, memory and permission/safety behavior;
- persistent Session resume and Station-health continuation context;
- negative adapter-unavailable test proving Desktop does not interpret slash commands locally.
- each fixed adapter request (`initialize`, `prompt`, `complete`, `abort`, `dispose`, `session.resume`), the typed envelope fields (`schemaVersion`, `requestId`, `sessionId`, `eventType`, `payload`), and explicit invalid/unavailable error envelopes;
- analysis confirmation forwarding, rejected Close Project state preservation, extension ownership handoff/reattach, operation-aware deadlines and exact `/exit` cancel/confirmed-stop behavior;
- every fixed lifecycle event and required payload: `project.server.ready`, `experiment.control.ready` with an attached Jupyter frontend, `experiment.analysis.ready`, `station.health`, `runtime.failed`, `runtime.recovered`, `experiment.stopped` with final readbacks, `measurement.series`, `measurement.map`, approval transitions and all harness state families.

The packaged-product regressions also require the QDevBot UI to own the primary workbench rather than only an Activity Bar sidebar, prevent control readiness before JupyterLab attaches, preserve Project identity when the host rejects Close Project, survive extension dispose/reactivation without killing supervised work, and reconcile a late authoritative result instead of presenting a false failure from a uniform 30-second client timeout. These checks use the pinned host/adapter lifecycle ledger; mock transport output cannot satisfy them.

Benchmark `setup`, destructive `uninstall`, and JSON/qdevbench RPC presentation remain CLI regression gates and must not appear as Desktop controls.

## 7. Consent authority and safety

The only normal execution grant is the real InstrMCP dialog in embedded JupyterLab. Desktop supervision may mirror pending/session scope but exposes no grant API. At the lowest write boundary the evidence records issuer, Session, scope, operation ID and expiry.

Negative tests forge Desktop UI, adapter, stale/replayed event and old-Session approval tokens. Each must be rejected before hardware and leave attempted/success ledgers at zero. `INSTRMCP_CONSENT_BYPASS`, dangerous mode and restored Always Allow are prohibited. Ending a Session, process recovery or event replay revokes Session authorization.

Emergency Stop is separately privileged. In accordance with the current PRD, it must bypass Agent and notebook flow and directly request the declared current-Station abort/finalization authority. The gate independently hangs Agent and notebook flow and records the authority implementation. MCP/kernel independence is not silently imposed unless that stronger architecture is approved in the PRD.

## 8. No-replay gate

Four append-only ledgers use immutable IDs:

1. notebook cell execution;
2. Agent tool enqueue/call;
3. measurement run start/result;
4. hardware attempted/committed action.

For Jupyter, control-kernel and InstrMCP loss, inject each window independently: before-send, after-send-before-ack, after-commit-before-ack and after-result. Recovery asserts exact counts in all four ledgers. Sent or uncertain outcomes enter reconciliation/safety lock and are never retried automatically. A “do not replay” continuation prompt is advisory and cannot satisfy the gate.

## 9. Deterministic tutorial and paid model gates

`AUTO-UI-039` runs the full packaged tutorial state machine at L4 with a deterministic local model fixture and the real public simulator path. It proves plan, approval, scan, notebook, Dashboard/data/audit, recovery, stop, persistence/deletion and skip behavior without provider availability controlling the ordinary tutorial verdict.

The separate L7 gate reuses that product path against the paid provider:

The packaged UI selects exactly `gpt-5.6-terra` and `xhigh`. A local redacting forward proxy records only provider host, request ID, outbound model, reasoning/thinking effort and nonce hash. It never stores Authorization or the full prompt.

UI selection, owner-only config, adapter Session and outbound request must agree. The provider's authoritative response-model field must equal `gpt-5.6-terra`; absence or mismatch is `FAIL_UNVERIFIABLE`. All fallback providers/models are disabled and the network destination list contains one provider host. Resume sends a second independently verified request with the same model/effort. A retry uses a new run ID and Session.

## 10. Credential containment gate

The scanner first injects a synthetic canary and must detect it; otherwise the scanner itself fails. It then:

- recursively unpacks trace/export/package/diagnostic archives;
- scans exact, Bearer, URL-encoded and base64 forms;
- OCRs screenshots and samples frames around every UI-state transition;
- inspects redacted child environment key names and proves credentials reach only the Agent/provider process, never Jupyter, kernels, InstrMCP or analysis;
- scans macOS unified logs, Electron crash reports, Jupyter/shell history and temporary directories;
- deletes the temporary QDevBot home after the paid run;
- scans the complete release evidence bundle again.

Reports contain file names and counts only, never matching values.

## 11. Clean macOS/package gate

Frozen matrix:

| VM image | macOS | Architecture |
|---|---|---|
| qdb-macos-14.7.6-arm64-clean-v1 | 14.7.6 | arm64 |
| qdb-macos-14.7.6-x86_64-clean-v1 | 14.7.6 | x86_64 |
| qdb-macos-15.6-arm64-clean-v1 | 15.6 | arm64 |
| qdb-macos-15.6-x86_64-clean-v1 | 15.6 | x86_64 |

Images have no developer tools, Homebrew, Conda, user runtime cache, source checkout/mount or prior QDevBot state. Merely changing `PATH` is invalid. The quarantined unsigned app follows the documented Gatekeeper first-launch flow. Every child executable, loaded dylib, Python `sys.executable`, Python module and Jupyter extension path must resolve under the `.app` or its newly created managed runtime. After provisioning, installation-source network is disabled before the tutorial.

`AUTO-UI-043` cannot be satisfied by four case titles on the current host. The release runner requires `QDEVBOT_CLEAN_MAC_MATRIX_ROOT` from an external VM orchestrator and aggregates four distinct per-VM child results in frozen order. Every VM result must carry the current challenge and an Ed25519 signature from the provider key pinned by path and hash in the registry; the signature also binds the runtime-provenance artifact hash. Every row binds one provider run ID, image ID, exact OS/architecture, unique hashed host identity, virtualization provider, the common app and source-snapshot hashes, quarantine/Gatekeeper result, runtime provenance, child-result hashes and timestamp. Missing, unsigned, tampered, reused, locally substituted or cross-build evidence fails.

Any support-matrix change requires a reviewed registry schema/version update and reruns L6-L7.

## 12. Parameter matrices, notifications, update, demo and non-goal rules

- Runtime recovery enumerates every Jupyter, kernel, InstrMCP and Agent × before-send, after-send-before-ack, after-commit-before-ack and after-result window as an independent native result.
- Audit categories, notification families and compact/default/large viewport × 100/200% zoom cases are independently registered. The four clean-macOS VM rows carry frozen case IDs. Missing one parameter result fails exact accounting.

- Automated notification testing uses a host adapter spy for payload/dedup/deep-link. `MAN-UI-041` proves real Notification Center while the window is closed using the same Session/event IDs. Delivery failure must not affect measurement and must appear in the in-app timeline.
- Release notice is optional. All builds must prove no automatic update. If the capability is absent, the manifest records `disabled`; if present, it additionally proves user choice and no in-place active-runtime update.
- Public tutorial assets have an independent provenance manifest. The package, extension, source maps and compressed assets are compared against maintained QDevBench forbidden hashes/fragments.
- Capability denylist covers cloud accounts, managed billing, team/co-editing, cloud sync, telemetry, marketplace/third-party extensions, native notebook replacement, LabVIEW lifecycle management, SSH/remote lifecycle and Windows release modules across UI, commands, settings, protocols, network and package. This does not remove the PRD's supported QCoDeS-compatible LabVIEW wrapper path: UI-012/013/017 separately prove wrapper catalog/import, load, endpoint and declared read-only identity/status health with zero implicit hardware writes.

## 13. Manual release gate

`manual_test.md` contains Desktop-only `MAN-UI-001` through `MAN-UI-043`. Schema mode accepts `[ ]`, `[x]` or `[X]` exactly once per registered UI case. Release mode accepts only completed checkboxes plus nonempty run metadata, actual result, tester/time and a strict `manual-result.json` whose app/registry hashes and correlations match its automatic gate. Template, partial and fully checked states are regression-tested. A parent case passes only when every required subcase passes.

The previous Evolve E1-E5 checks have moved to `docs/superpowers/plans/evolve-mvp1-manual-regression.md`; they are not Desktop release gates.

Real-hardware validation is a separately authorized laboratory witness attached to the release evidence manifest. It never reuses a paid simulated run as hardware evidence.

## 14. Evidence and release aggregation

All L4-L7 and manual evidence comes from one hashed `.app`. Rebuilding invalidates it. Each automatic directory contains machine report, attestation, relevant Playwright trace/screenshots, redacted logs and its positive/negative oracle output. The aggregate report lists expected, discovered, run, pass, fail and skip counts per layer and ID. Any expected/run mismatch, missing evidence path, `.only`, undeclared quarantine or skip fails release.

The release evidence bundle is itself scanned before sharing. Only after registry status and every release-gating entry are green may the frontend or Desktop be described as complete.
