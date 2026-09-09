import { readFileSync } from "node:fs";

function finiteCount(value) {
  return Number.isInteger(value) && value >= 0 ? value : null;
}

export function evaluateVitestReport(report) {
  const errors = [];
  if (!report || typeof report !== "object" || Array.isArray(report)) return { tests: 0, titles: [], errors: ["Vitest report is not an object"] };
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
  const titles = [];
  for (const result of Array.isArray(report.testResults) ? report.testResults : []) {
    for (const assertion of Array.isArray(result.assertionResults) ? result.assertionResults : []) {
      if (typeof assertion.title === "string" && assertion.title) titles.push(assertion.title);
    }
  }
  if (total !== null && titles.length !== total) errors.push(`Vitest executable title count ${titles.length} does not equal discovered count ${total}`);
  return { tests: total ?? 0, titles, errors };
}

export function evaluateVitestSurveyReport(report) {
  const empty = { tests: 0, passed: 0, failed: 0, pending: 0, todo: 0, failedFiles: [], errors: [] };
  if (!report || typeof report !== "object" || Array.isArray(report)) {
    return { ...empty, errors: ["Vitest survey report is not an object"] };
  }
  const total = finiteCount(report.numTotalTests);
  const passed = finiteCount(report.numPassedTests);
  const failed = finiteCount(report.numFailedTests);
  const pending = finiteCount(report.numPendingTests);
  const todo = finiteCount(report.numTodoTests);
  const errors = [];
  if ([total, passed, failed, pending, todo].includes(null)) errors.push("Vitest survey report has invalid counters");
  if (total === 0) errors.push("Vitest survey discovered zero tests");
  if (total !== null && passed !== null && failed !== null && pending !== null && todo !== null
    && passed + failed + pending + todo !== total) {
    errors.push("Vitest survey counters do not add up to the total");
  }
  if (failed !== 0) errors.push(`Vitest survey reported ${failed} failed test(s)`);
  if (report.success !== true) errors.push("Vitest survey report success is not true");
  const results = Array.isArray(report.testResults) ? report.testResults : [];
  if (results.length === 0) errors.push("Vitest survey contains no test files");
  const failedFiles = results
    .filter((result) => result?.status !== "passed")
    .map((result) => typeof result?.name === "string" && result.name ? result.name : "<unnamed>");
  if (failedFiles.length > 0) errors.push(`Vitest survey reported ${failedFiles.length} non-passing test file(s)`);
  return {
    tests: total ?? 0,
    passed: passed ?? 0,
    failed: failed ?? 0,
    pending: pending ?? 0,
    todo: todo ?? 0,
    failedFiles,
    errors,
  };
}

function collectPlaywrightTests(suites, output) {
  for (const suite of Array.isArray(suites) ? suites : []) {
    for (const spec of Array.isArray(suite.specs) ? suite.specs : []) {
      for (const test of Array.isArray(spec.tests) ? spec.tests : []) {
        output.push({ title: typeof spec.title === "string" ? spec.title : "", test });
      }
    }
    collectPlaywrightTests(suite.suites, output);
  }
}

export function evaluatePlaywrightReport(report) {
  const errors = [];
  if (!report || typeof report !== "object" || Array.isArray(report)) return { tests: 0, titles: [], errors: ["Playwright report is not an object"] };
  const tests = [];
  collectPlaywrightTests(report.suites, tests);
  if (tests.length === 0) errors.push("Playwright discovered zero tests");
  for (const entry of tests) {
    const { test, title } = entry;
    const displayTitle = [test.projectName, title].filter(Boolean).join(" / ");
    if (!title) errors.push("Playwright spec has no executable title");
    const results = Array.isArray(test.results) ? test.results : [];
    const final = results.at(-1);
    if (!final) errors.push(`Playwright test has no result: ${displayTitle}`);
    else if (final.status !== "passed") errors.push(`Playwright test did not pass (${final.status}): ${displayTitle}`);
    if (test.status !== "expected") errors.push(`Playwright expected status is ${String(test.status)}: ${displayTitle}`);
  }
  const unexpected = finiteCount(report.stats?.unexpected);
  const skipped = finiteCount(report.stats?.skipped);
  const expected = finiteCount(report.stats?.expected);
  if (unexpected === null || skipped === null || expected === null) errors.push("Playwright report has invalid counters");
  if (unexpected !== 0) errors.push(`Playwright reported ${unexpected} unexpected test(s)`);
  if (skipped !== 0) errors.push(`Playwright reported ${skipped} skipped test(s)`);
  if (expected !== null && expected !== tests.length) errors.push(`Playwright expected count ${expected} does not equal discovered count ${tests.length}`);
  const titles = tests.map((entry) => entry.title).filter(Boolean);
  if (titles.length !== tests.length) errors.push(`Playwright executable title count ${titles.length} does not equal discovered count ${tests.length}`);
  return { tests: tests.length, titles, errors };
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
  const titles = [...value.matchAll(/^\s*# Subtest: (.+)$/gm)].map((match) => match[1].trim());
  if (tests !== null && titles.length !== tests) errors.push(`Node TAP executable title count ${titles.length} does not equal discovered count ${tests}`);
  return { tests: tests ?? 0, titles, errors };
}

export function verifyRuntimeOracleTitles(oracles, titles) {
  const errors = [];
  const counts = new Map();
  for (const title of Array.isArray(titles) ? titles : []) counts.set(title, (counts.get(title) ?? 0) + 1);
  const claimed = new Set();
  for (const oracle of Array.isArray(oracles) ? oracles : []) {
    const count = counts.get(oracle.test) ?? 0;
    if (count !== 1) errors.push(`${oracle.id}: runtime executable test title must be reported once; found ${count}`);
    if (claimed.has(oracle.test)) errors.push(`${oracle.id}: runtime executable test title is claimed more than once`);
    claimed.add(oracle.test);
  }
  return errors;
}

export function verifyBehavioralComponentOracleTitles(components, oracles, titles) {
  const errors = [];
  const counts = new Map();
  for (const title of Array.isArray(titles) ? titles : []) counts.set(title, (counts.get(title) ?? 0) + 1);
  for (const [component, oracleId] of Object.entries(components ?? {})) {
    const matches = (Array.isArray(oracles) ? oracles : []).filter((oracle) => oracle?.id === oracleId);
    if (matches.length !== 1) {
      errors.push(`${component}: behavioral evidence oracle ${String(oracleId)} is not uniquely registered in this suite`);
      continue;
    }
    const count = counts.get(matches[0].test) ?? 0;
    if (count !== 1) errors.push(`${component}: behavioral evidence oracle ${oracleId} did not pass exactly once; found ${count}`);
  }
  return errors;
}

export function evaluateManualOraclePlan(markdown, oracles) {
  const value = typeof markdown === "string" ? markdown : "";
  const errors = [];
  const evidence = [];
  for (const oracle of Array.isArray(oracles) ? oracles : []) {
    const heading = `## ${oracle.test}`;
    const starts = [];
    let cursor = 0;
    while ((cursor = value.indexOf(heading, cursor)) >= 0) {
      starts.push(cursor);
      cursor += heading.length;
    }
    if (starts.length !== 1) {
      errors.push(`${oracle.id}: manual oracle heading must occur exactly once; found ${starts.length}`);
      evidence.push({ id: oracle.id, title: oracle.test, status: "invalid" });
      continue;
    }
    const sectionStart = starts[0] + heading.length;
    const nextHeading = value.indexOf("\n## ", sectionStart);
    const section = value.slice(sectionStart, nextHeading >= 0 ? nextHeading : value.length);
    const statusLines = section.match(/^\s*- \[[ xX]\] .+$/gm) ?? [];
    if (statusLines.length !== 1) {
      errors.push(`${oracle.id}: manual oracle must contain exactly one checklist verdict; found ${statusLines.length}`);
      evidence.push({ id: oracle.id, title: oracle.test, status: "invalid" });
      continue;
    }
    const passed = /^\s*- \[[xX]\] Pass\s*$/.test(statusLines[0]);
    if (!passed) errors.push(`${oracle.id}: mandatory human sign-off is not passed (${statusLines[0].trim()})`);
    evidence.push({ id: oracle.id, title: oracle.test, status: passed ? "passed" : "not-passed" });
  }
  return { evidence, errors };
}

export function readJsonReport(path, label) {
  try {
    return { value: JSON.parse(readFileSync(path, "utf8")), error: null };
  } catch (error) {
    return { value: null, error: `${label} is missing or invalid: ${error instanceof Error ? error.message : String(error)}` };
  }
}
