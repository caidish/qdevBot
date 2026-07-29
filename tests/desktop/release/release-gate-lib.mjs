import { readFileSync } from "node:fs";

function finiteCount(value) {
  return Number.isInteger(value) && value >= 0 ? value : null;
}

export function evaluateVitestReport(report) {
  const errors = [];
  if (!report || typeof report !== "object" || Array.isArray(report)) return { tests: 0, errors: ["Vitest report is not an object"] };
  const total = finiteCount(report.numTotalTests);
  const passed = finiteCount(report.numPassedTests);
  const failed = finiteCount(report.numFailedTests);
  const pending = finiteCount(report.numPendingTests);
  const todo = finiteCount(report.numTodoTests);
  if ([total, passed, failed, pending, todo].includes(null)) errors.push("Vitest report has invalid counters");
  if (total === 0) errors.push("Vitest discovered zero tests");
  if (failed !== 0) errors.push(`Vitest reported ${failed} failed test(s)`);
  if (pending !== 0) errors.push(`Vitest reported ${pending} skipped/pending test(s)`);
  if (todo !== 0) errors.push(`Vitest reported ${todo} todo test(s)`);
  if (total !== null && passed !== null && total !== passed) errors.push(`Vitest passed ${passed}/${total} tests`);
  if (report.success !== true) errors.push("Vitest report success is not true");
  return { tests: total ?? 0, errors };
}

function collectPlaywrightTests(suites, output) {
  for (const suite of Array.isArray(suites) ? suites : []) {
    for (const spec of Array.isArray(suite.specs) ? suite.specs : []) {
      for (const test of Array.isArray(spec.tests) ? spec.tests : []) output.push(test);
    }
    collectPlaywrightTests(suite.suites, output);
  }
}

export function evaluatePlaywrightReport(report) {
  const errors = [];
  if (!report || typeof report !== "object" || Array.isArray(report)) return { tests: 0, errors: ["Playwright report is not an object"] };
  const tests = [];
  collectPlaywrightTests(report.suites, tests);
  if (tests.length === 0) errors.push("Playwright discovered zero tests");
  for (const test of tests) {
    const title = [test.projectName, test.title].filter(Boolean).join(" / ");
    const results = Array.isArray(test.results) ? test.results : [];
    const final = results.at(-1);
    if (!final) errors.push(`Playwright test has no result: ${title}`);
    else if (final.status !== "passed") errors.push(`Playwright test did not pass (${final.status}): ${title}`);
    if (test.status !== "expected") errors.push(`Playwright expected status is ${String(test.status)}: ${title}`);
  }
  const unexpected = finiteCount(report.stats?.unexpected);
  const skipped = finiteCount(report.stats?.skipped);
  const expected = finiteCount(report.stats?.expected);
  if (unexpected === null || skipped === null || expected === null) errors.push("Playwright report has invalid counters");
  if (unexpected !== 0) errors.push(`Playwright reported ${unexpected} unexpected test(s)`);
  if (skipped !== 0) errors.push(`Playwright reported ${skipped} skipped test(s)`);
  if (expected !== null && expected !== tests.length) errors.push(`Playwright expected count ${expected} does not equal discovered count ${tests.length}`);
  return { tests: tests.length, errors };
}

export function evaluateNodeTap(text) {
  const errors = [];
  const value = typeof text === "string" ? text : "";
  const number = (name) => {
    const match = value.match(new RegExp(`^# ${name} (\\d+)$`, "m"));
    return match ? Number(match[1]) : null;
  };
  const tests = number("tests");
  const pass = number("pass");
  const fail = number("fail");
  const skipped = number("skipped");
  const todo = number("todo");
  if ([tests, pass, fail, skipped, todo].includes(null)) errors.push("Node TAP summary is incomplete");
  if (tests === 0) errors.push("Node test runner discovered zero tests");
  if (fail !== 0) errors.push(`Node test runner reported ${fail} failure(s)`);
  if (skipped !== 0) errors.push(`Node test runner reported ${skipped} skipped test(s)`);
  if (todo !== 0) errors.push(`Node test runner reported ${todo} todo test(s)`);
  if (tests !== null && pass !== null && tests !== pass) errors.push(`Node test runner passed ${pass}/${tests} tests`);
  return { tests: tests ?? 0, errors };
}

export function readJsonReport(path, label) {
  try {
    return { value: JSON.parse(readFileSync(path, "utf8")), error: null };
  } catch (error) {
    return { value: null, error: `${label} is missing or invalid: ${error instanceof Error ? error.message : String(error)}` };
  }
}
