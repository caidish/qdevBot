import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import process from "node:process";
import { fileURLToPath, pathToFileURL } from "node:url";

const currentDir = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(currentDir, "../..");
const inventory = JSON.parse(readFileSync(resolve(currentDir, "cli-parity-inventory.json"), "utf8"));
const errors = [];
const sha256 = (path) => createHash("sha256").update(readFileSync(path)).digest("hex");

for (const [relativePath, expected] of Object.entries(inventory.sourceHashes)) {
  const observed = sha256(resolve(repoRoot, relativePath));
  if (observed !== expected) errors.push(`source hash changed: ${relativePath} (${observed})`);
}

const commandsModulePath = resolve(repoRoot, "dist/tui/commands.js");
let executableCommands = [];
try {
  const module = await import(`${pathToFileURL(commandsModulePath).href}?inventory=${Date.now()}`);
  executableCommands = module.SLASH_COMMANDS;
} catch (error) {
  errors.push(`cannot import built executable registry: ${error.message}`);
}

const byCommand = (left, right) => left.command.localeCompare(right.command);
const expectedSurface = inventory.commands.map(({ command, aliases }) => ({ command, aliases })).sort(byCommand);
const actualSurface = executableCommands.map(({ name, aliases }) => ({ command: name, aliases })).sort(byCommand);
if (JSON.stringify(expectedSurface) !== JSON.stringify(actualSurface)) {
  errors.push(`inventory command/alias surface differs from executable registry`);
}

const caseIds = [];
for (const command of inventory.commands) {
  if (!Array.isArray(command.cases) || command.cases.length === 0) errors.push(`${command.command}: no parity cases`);
  for (const item of command.cases) caseIds.push(item.caseId);
}
for (const item of inventory.harnessCases) caseIds.push(item.caseId);
const duplicates = caseIds.filter((id, index) => caseIds.indexOf(id) !== index);
if (duplicates.length) errors.push(`duplicate case IDs: ${[...new Set(duplicates)].join(", ")}`);

process.stdout.write(`${JSON.stringify({ commands: inventory.commands.length, cases: caseIds.length, errors: errors.length }, null, 2)}\n`);
for (const error of errors) process.stderr.write(`- ${error}\n`);
if (errors.length) process.exitCode = 1;
