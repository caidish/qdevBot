# QDevBot Desktop complete test plan

Date: 2026-07-29

Authority: approved Desktop PRD and two-person delivery protocol

Machine registry: `tests/desktop/release-test-registry.json`

## Release claim

The first Desktop release is accepted only when one real packaged `.app` passes:

1. source contract, integration, security, and real-runtime tests;
2. a stateful packaged simulated-Station journey through the real Code OSS WebviewPanel and embedded JupyterLab;
3. packaged recovery, Stop, Emergency Stop, data, audit, Dashboard, Instrument List, navigation, Settings, Station, and Tutorial checks;
4. an opt-in paid packaged journey using exactly `gpt-5.6-terra` with `xhigh` effort;
5. the focused human clean-Mac and real-hardware plan in `manual_test.md`.

Unit tests are useful evidence for a boundary, but they do not replace the packaged journey. A component name, mocked transport, fixture route, or product-authored “pass” response is never package evidence.

## Honest suite model

The registry keeps the 43 frontend traceability IDs and seven cross-cutting gate IDs. They map many-to-many onto nine suites; there is intentionally no one-file-per-requirement or synthetic atomic-test count.

| Level | Suite | Real evidence | Package needed |
|---|---|---|---|
| L0 | `registry-self` | Registry validation plus verifier mutation tests | No |
| L1 | `compile` | Root, webview, and built-in-extension TypeScript builds | No |
| L2 | `contracts` | Existing contract, model, credential, Station, CLI, transport, and host-policy tests | No |
| L3 | `integration` | Real adapter/client, lifecycle, simulator, Tutorial, observability, data, and component integration | No |
| L3 | `real-runtime` | Real JupyterLab/InstrMCP/QCoDeS runtime integration in the selected test environment | No |
| L4 | `native-package` | Packaged Code OSS identity, built-in allowlist, managed runtime, Welcome/Station/Settings reachability | Yes |
| L5 | `native-simulated-journey` | One isolated-home packaged journey with a loopback deterministic OpenAI-compatible model fixture | Yes |
| L6 | `native-security` | Packaged extension policy, isolated HOME, credential/developer-path containment, genuine frame boundary | Yes |
| L7 | `native-paid` | Isolated-home packaged Tutorial through a redacting forward proxy and the real paid provider | Yes |

The deterministic model fixture is runner-owned infrastructure. It uses the public model configuration format and the real Agent/tool loop; it does not call a product test RPC or mutate lifecycle state. The only normal execution grant remains the real InstrMCP dialog inside JupyterLab.

## Commands

```bash
npm run test:desktop:verify-manifest
npm run test:desktop:verifier:self
npm run test:desktop:l0
npm run test:desktop:l1
npm run test:desktop:l2
npm run test:desktop:l3

QDEVBOT_DESKTOP_APP_PATH=/absolute/path/QDevBot\ Desktop.app npm run test:desktop:l4
QDEVBOT_DESKTOP_APP_PATH=/absolute/path/QDevBot\ Desktop.app npm run test:desktop:l5
QDEVBOT_DESKTOP_APP_PATH=/absolute/path/QDevBot\ Desktop.app npm run test:desktop:l6

QDEVBOT_PAID_E2E=1 \
QDEVBOT_DESKTOP_APP_PATH=/absolute/path/QDevBot\ Desktop.app \
npm run test:desktop:l7
```

`npm run test:desktop:prepackage` runs cumulatively through L3. Each level command is cumulative, so L5 first proves L0-L4. `npm run test:desktop:release` runs L0-L7. `npm run test:desktop:release:preflight` performs registry, package, opt-in, and credential readiness checks without executing tests; missing prerequisites make it exit nonzero.

## Fail-closed runner rules

The release runner rejects:

- invalid registry JSON or any missing registered file;
- an absent suite, empty file list, zero discovered tests, skip, pending, todo, interrupted, or failed test;
- a missing or malformed Vitest/Playwright report;
- L4-L7 without an existing packaged `.app`;
- L7 without explicit `QDEVBOT_PAID_E2E=1` and both paid credentials;
- credential-like environment entries in non-paid suites;
- Playwright tracing, screenshots, or video in the paid suite.

The runner writes its own command results and parsed test counts under `artifacts/desktop-release/<run-id>/`. The application has no negative-oracle RPC, test socket, ledger backdoor, runner-lineage assertion, fake route, or self-attestation contract.

## Native boundary

Playwright launches the actual executable in `QDEVBOT_DESKTOP_APP_PATH`, with a fresh temporary HOME and Code OSS user-data directory. It does not supply `--extensions-dir`. Credential-like variables, developer Python/Conda variables, and dynamic-loader injection variables are removed from the application environment.

Frame discovery requires this real hierarchy:

```text
Code OSS top-level window
└── vscode-webview: QDevBot WebviewPanel
    └── loopback /lab JupyterLab iframe
```

Top-level Code OSS locators cannot satisfy QDevBot UI checks. A Vite page, localhost demo, remote Jupyter frame, duplicate QDevBot frame, or detached iframe fails.

## Stateful simulated journey

The L5 journey runs serially in one isolated package instance:

1. prove Tutorial Skip creates no Project and can be reversed;
2. create/reopen the public Tutorial sample and included simulated Station;
3. start the real managed control combination and wait for JupyterLab frontend attachment and Station health;
4. submit the authoritative Tutorial prompt through the real Agent;
5. observe a non-empty plan, notebook cell creation, and the real JupyterLab consent dialog;
6. choose Allow in JupyterLab, execute a QCoDeS simulated scan, and retain visible notebook output;
7. verify CSV provenance, notebook hashes, live Instrument List readings, Dashboard data, and audit/data browsing;
8. inject the Tutorial recovery failure, recover with fresh Station evidence and no replay, then Stop safely;
9. restart control, inspect Stop consequences, cancel without side effects, then execute Emergency Stop through its dedicated UI;
10. reconcile the resulting safety-state-unknown lock, restart control, record its Session and owner, and close the real packaged app;
11. prove the independently attested supervisor PID remains alive, relaunch the same `.app` against the same isolated HOME, reattach the exact Session/safety owner, then Stop through the UI;
12. use Home/Back and Project navigation throughout rather than a synthetic application route.

Contract and integration suites cover additional negative paths and parameter matrices. They support the journey; they do not substitute for it.

## Paid and credential policy

Only `native-paid` receives `OPENAI_BASE_URL` and `OPENAI_API_KEY`. The runner may read them from the existing process environment or project `.env`, but does so only while constructing the paid child environment.

Before launching the packaged app, the paid fixture writes the standard QDevBot model config into the isolated HOME with directory mode `0700` and file mode `0600`. The app never inherits the credential as an environment variable. A loopback proxy forwards to the HTTPS upstream and records only request count, model, reasoning effort, any response-model field the upstream actually emits, and HTTP status. It never stores prompt text or Authorization.

The paid verdict requires every outbound request model to equal `gpt-5.6-terra`, every request effort to equal `xhigh`, all responses and the packaged Tutorial to complete successfully, no request variation/fallback, and the credential to exist only in the isolated config file. Every response-model field that is present must also equal `gpt-5.6-terra`. If the upstream emits no response-model field, evidence records `not-emitted-by-upstream`; absence is not converted into fabricated authority and does not override the exact outbound/session/end-result checks. The entire paid Playwright context runs with trace, screenshots, and video disabled. The isolated HOME is removed after the application and proxy close.

## Manual boundary

The PRD explicitly keeps real-hardware validation separate. `manual_test.md` therefore contains only checks that cannot honestly be established by a simulator or the current single-host automation: clean-Mac installation and real laboratory resource discovery, identity consent, measurement, physical finalization, Emergency Stop, failure/recovery, LabVIEW-wrapper behavior where applicable, and an accessibility/visual pass on the packaged product.

These checks remain unchecked until a qualified human runs them against identified equipment. They must never be converted into automatic “pass” records or satisfied by a fake clean-VM challenge.
