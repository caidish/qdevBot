import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, relative, resolve, sep } from "node:path";
import process from "node:process";
import { spawnSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";

const currentDir = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(currentDir, "../..");
const inventoryPath = resolve(currentDir, "cli-parity-inventory.json");
const inventory = JSON.parse(readFileSync(inventoryPath, "utf8"));
const errors = [];
const sha256 = (path) => createHash("sha256").update(readFileSync(path)).digest("hex");
const CASE_ID = /^CLI-(?:HELP|CLEAR|MEMORY|CONTEXT|COMPACT|MCP|MODEL|INSTRCFG|INDEX|SEARCH|LOOP|GOAL|EXIT|HARNESS)-\d{3}$/;

if (inventory.schemaVersion !== 2) errors.push("schemaVersion must be 2");

for (const [relativePath, expected] of Object.entries(inventory.sourceHashes ?? {})) {
  const absolute = resolve(repoRoot, relativePath);
  if (!existsSync(absolute)) {
    errors.push(`source file is missing: ${relativePath}`);
    continue;
  }
  const observed = sha256(absolute);
  if (observed !== expected) errors.push(`source hash changed: ${relativePath} (${observed})`);
}

const commandsModulePath = resolve(repoRoot, "dist/tui/commands.js");
let executableCommands = [];
try {
  const module = await import(`${pathToFileURL(commandsModulePath).href}?inventory=${Date.now()}`);
  executableCommands = module.SLASH_COMMANDS;
} catch (error) {
  errors.push(`cannot import built executable registry: ${error instanceof Error ? error.message : String(error)}`);
}

const byCommand = (left, right) => left.command.localeCompare(right.command);
const expectedSurface = (inventory.commands ?? []).map(({ command, aliases }) => ({ command, aliases })).sort(byCommand);
const actualSurface = executableCommands.map(({ name, aliases }) => ({ command: name, aliases })).sort(byCommand);
if (JSON.stringify(expectedSurface) !== JSON.stringify(actualSurface)) {
  errors.push("inventory command/alias surface differs from executable registry");
}

const expectedCaseIds = [];
const inputCaseIds = new Set();
for (const command of inventory.commands ?? []) {
  if (typeof command.command !== "string" || !command.command.startsWith("/")) {
    errors.push("command names must be slash-prefixed strings");
  }
  if (!Array.isArray(command.aliases) || command.aliases.some((alias) => typeof alias !== "string" || !alias.startsWith("/"))) {
    errors.push(`${String(command.command)}: aliases must be slash-prefixed strings`);
  }
  if (!Array.isArray(command.cases) || command.cases.length === 0) {
    errors.push(`${String(command.command)}: no parity cases`);
    continue;
  }
  for (const item of command.cases) {
    expectedCaseIds.push(item.caseId);
    inputCaseIds.add(item.caseId);
    if (!CASE_ID.test(item.caseId)) errors.push(`invalid case ID: ${String(item.caseId)}`);
    if (typeof item.input !== "string" || !item.input.startsWith("/")) errors.push(`${item.caseId}: executable input is required`);
    if (typeof item.semantic !== "string" || !item.semantic.trim()) errors.push(`${item.caseId}: semantic is required`);
  }
}
for (const item of inventory.harnessCases ?? []) {
  expectedCaseIds.push(item.caseId);
  if (!CASE_ID.test(item.caseId)) errors.push(`invalid case ID: ${String(item.caseId)}`);
  if (typeof item.semantic !== "string" || !item.semantic.trim()) errors.push(`${item.caseId}: semantic is required`);
}
const expectedCounts = new Map();
for (const id of expectedCaseIds) expectedCounts.set(id, (expectedCounts.get(id) ?? 0) + 1);
const duplicateInventoryIds = [...expectedCounts].filter(([, count]) => count !== 1).map(([id]) => id);
if (duplicateInventoryIds.length) errors.push(`duplicate inventory case IDs: ${duplicateInventoryIds.join(", ")}`);

const testFiles = inventory.executableTestFiles;
if (!Array.isArray(testFiles) || testFiles.length === 0) {
  errors.push("executableTestFiles must be a non-empty array");
} else {
  const seen = new Set();
  for (const file of testFiles) {
    if (typeof file !== "string" || !file || isAbsolute(file)) {
      errors.push("executableTestFiles entries must be repository-relative paths");
      continue;
    }
    const absolute = resolve(repoRoot, file);
    const back = relative(repoRoot, absolute);
    if (back === ".." || back.startsWith(`..${sep}`) || isAbsolute(back)) {
      errors.push(`executable test path escapes repository: ${file}`);
    } else if (!existsSync(absolute)) {
      errors.push(`executable test file is missing: ${file}`);
    }
    if (seen.has(file)) errors.push(`duplicate executable test file: ${file}`);
    seen.add(file);
  }
}

let observedCaseIds = [];
let reportedTests = 0;
if (errors.length === 0) {
  const reportDir = mkdtempSync(resolve(tmpdir(), "qdevbot-cli-parity-"));
  const reportPath = resolve(reportDir, "vitest.json");
  try {
    const vitestPath = resolve(repoRoot, "node_modules/vitest/vitest.mjs");
    const run = spawnSync(process.execPath, [
      vitestPath,
      "run",
      ...testFiles,
      "--reporter=json",
      `--outputFile=${reportPath}`,
    ], {
      cwd: repoRoot,
      encoding: "utf8",
      env: { ...process.env, NO_COLOR: "1", FORCE_COLOR: "0" },
      maxBuffer: 16 * 1024 * 1024,
    });
    if (run.error) {
      errors.push(`cannot execute parity Vitest suite: ${run.error.message}`);
    } else if (run.status !== 0) {
      const detail = [run.stdout, run.stderr].filter(Boolean).join("\n").trim().slice(-4_000);
      errors.push(`parity Vitest suite failed with exit ${String(run.status)}${detail ? `:\n${detail}` : ""}`);
    } else if (!existsSync(reportPath)) {
      errors.push("parity Vitest JSON report was not produced");
    } else {
      const report = JSON.parse(readFileSync(reportPath, "utf8"));
      const assertions = (report.testResults ?? []).flatMap((result) => result.assertionResults ?? []);
      reportedTests = assertions.length;
      for (const assertion of assertions) {
        const matches = [...String(assertion.title ?? "").matchAll(/\[(CLI-[A-Z]+-\d{3})\]/g)].map((match) => match[1]);
        if (matches.length !== 1) {
          errors.push(`every executable parity test title must bind exactly one case ID: ${String(assertion.fullName ?? assertion.title)}`);
          continue;
        }
        const id = matches[0];
        observedCaseIds.push(id);
        if (assertion.status !== "passed") errors.push(`${id}: executable assertion status is ${String(assertion.status)}`);
      }
      if (report.success !== true) errors.push("parity Vitest report did not attest a successful run");
    }
  } catch (error) {
    errors.push(`cannot read parity Vitest evidence: ${error instanceof Error ? error.message : String(error)}`);
  } finally {
    rmSync(reportDir, { recursive: true, force: true });
  }
}

const observedCounts = new Map();
for (const id of observedCaseIds) observedCounts.set(id, (observedCounts.get(id) ?? 0) + 1);
for (const id of expectedCaseIds) {
  const count = observedCounts.get(id) ?? 0;
  if (count === 0) errors.push(`${id}: no passing executable Vitest assertion`);
  else if (count !== 1) errors.push(`${id}: bound to ${count} executable assertions (expected exactly one)`);
}
for (const [id, count] of observedCounts) {
  if (!expectedCounts.has(id)) errors.push(`unexpected executable case ID: ${id}`);
  if (count !== 1 && !expectedCounts.has(id)) errors.push(`${id}: duplicated unexpected executable case ID`);
}
if (reportedTests !== expectedCaseIds.length && reportedTests > 0) {
  errors.push(`executable parity suite reported ${reportedTests} tests for ${expectedCaseIds.length} inventory cases`);
}

process.stdout.write(`${JSON.stringify({
  commands: inventory.commands?.length ?? 0,
  inputCases: inputCaseIds.size,
  cases: expectedCaseIds.length,
  executableAssertions: observedCaseIds.length,
  errors: errors.length,
}, null, 2)}\n`);
for (const error of errors) process.stderr.write(`- ${error}\n`);
if (errors.length) process.exitCode = 1;
