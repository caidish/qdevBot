import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { evaluateNodeTap, evaluatePlaywrightReport, evaluateVitestReport } from "./release-gate-lib.mjs";
import { validateReleaseRegistry } from "./registry-lib.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, "../../..");
const registry = JSON.parse(readFileSync(resolve(repoRoot, "tests/desktop/release-test-registry.json"), "utf8"));
const clone = () => structuredClone(registry);

test("the checked-in release registry is valid and intentionally small", () => {
  const result = validateReleaseRegistry(registry, repoRoot);
  assert.deepEqual(result.errors, []);
  assert.deepEqual(result.counts, { requirements: 50, suites: 9, files: 89 });
});

test("registry validation fails closed on a missing registered file", () => {
  const candidate = clone();
  candidate.suites[0].files[0] = "tests/desktop/release/does-not-exist.mjs";
  assert.match(validateReleaseRegistry(candidate, repoRoot).errors.join("\n"), /file is missing/);
});

test("registry validation rejects missing, duplicate, and one-way requirement coverage", () => {
  const missing = clone();
  missing.requirements = missing.requirements.filter((entry) => entry.id !== "UI-043");
  assert.match(validateReleaseRegistry(missing, repoRoot).errors.join("\n"), /requirement is missing: UI-043/);

  const duplicate = clone();
  duplicate.suites.push(structuredClone(duplicate.suites[0]));
  assert.match(validateReleaseRegistry(duplicate, repoRoot).errors.join("\n"), /duplicate id registry-self/);

  const oneWay = clone();
  oneWay.requirements.find((entry) => entry.id === "UI-001").coveredBy.push("contracts");
  assert.match(validateReleaseRegistry(oneWay, repoRoot).errors.join("\n"), /contracts does not reciprocally list/);
});

test("registry validation keeps package and credentials at their real boundaries", () => {
  const packageLie = clone();
  packageLie.suites.find((entry) => entry.id === "native-package").packageRequired = false;
  assert.match(validateReleaseRegistry(packageLie, repoRoot).errors.join("\n"), /packageRequired must be true/);

  const credentialLeak = clone();
  credentialLeak.suites.find((entry) => entry.id === "contracts").environment = { OPENAI_API_KEY: "unsafe" };
  assert.match(validateReleaseRegistry(credentialLeak, repoRoot).errors.join("\n"), /credential-like environment is forbidden/);

  const paidTrace = clone();
  paidTrace.suites.find((entry) => entry.id === "native-paid").trace = "retain-on-failure";
  assert.match(validateReleaseRegistry(paidTrace, repoRoot).errors.join("\n"), /credential provisioning requires trace=off/);
});

test("Vitest report evaluation rejects zero discovery, skip, todo, and failure", () => {
  const pass = { numTotalTests: 2, numPassedTests: 2, numFailedTests: 0, numPendingTests: 0, numTodoTests: 0, success: true };
  assert.deepEqual(evaluateVitestReport(pass), { tests: 2, errors: [] });
  for (const report of [
    { ...pass, numTotalTests: 0, numPassedTests: 0 },
    { ...pass, numPassedTests: 1, numPendingTests: 1 },
    { ...pass, numPassedTests: 1, numTodoTests: 1 },
    { ...pass, numPassedTests: 1, numFailedTests: 1, success: false },
  ]) assert.notEqual(evaluateVitestReport(report).errors.length, 0);
});

test("Playwright report evaluation rejects zero discovery and skipped/unexpected results", () => {
  const passedTest = { title: "journey", status: "expected", results: [{ status: "passed" }] };
  const pass = { suites: [{ specs: [{ tests: [passedTest] }] }], stats: { expected: 1, skipped: 0, unexpected: 0 } };
  assert.deepEqual(evaluatePlaywrightReport(pass), { tests: 1, errors: [] });
  assert.notEqual(evaluatePlaywrightReport({ suites: [], stats: { expected: 0, skipped: 0, unexpected: 0 } }).errors.length, 0);
  assert.notEqual(evaluatePlaywrightReport({ suites: [{ specs: [{ tests: [{ ...passedTest, status: "skipped", results: [{ status: "skipped" }] }] }] }], stats: { expected: 0, skipped: 1, unexpected: 0 } }).errors.length, 0);
});

test("Node TAP evaluation rejects zero discovery and skips", () => {
  assert.deepEqual(evaluateNodeTap("# tests 2\n# pass 2\n# fail 0\n# skipped 0\n# todo 0\n"), { tests: 2, errors: [] });
  assert.notEqual(evaluateNodeTap("# tests 0\n# pass 0\n# fail 0\n# skipped 0\n# todo 0\n").errors.length, 0);
  assert.notEqual(evaluateNodeTap("# tests 2\n# pass 1\n# fail 0\n# skipped 1\n# todo 0\n").errors.length, 0);
});

test("L4 fails before executing any suite when the packaged app is absent", () => {
  const environment = { ...process.env };
  delete environment.QDEVBOT_DESKTOP_APP_PATH;
  delete environment.QDEVBOT_DESKTOP_APP_EXECUTABLE;
  const result = spawnSync(process.execPath, [resolve(here, "run-release-gate.mjs"), "--level", "L4"], {
    cwd: repoRoot,
    env: environment,
    encoding: "utf8",
  });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /QDEVBOT_DESKTOP_APP_PATH is required/);
  assert.doesNotMatch(result.stdout, /\[desktop-release\]/);
});
