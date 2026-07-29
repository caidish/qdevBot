import { existsSync, readFileSync, statSync } from "node:fs";
import { isAbsolute, relative, resolve, sep } from "node:path";

export const LEVELS = ["L0", "L1", "L2", "L3", "L4", "L5", "L6", "L7"];
export const RUNNERS = new Set(["node-test", "commands", "vitest", "playwright"]);
const CREDENTIAL_NAME = /(?:API[_-]?KEY|BASE[_-]?URL|TOKEN|SECRET|AUTHORIZATION|CREDENTIAL)/i;
const SAFE_ID = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const UI_IDS = Array.from({ length: 43 }, (_, index) => `UI-${String(index + 1).padStart(3, "0")}`);
const GATE_IDS = [
  "GATE-PARITY-001",
  "GATE-NOREPLAY-001",
  "GATE-PAID-001",
  "GATE-SECRET-001",
  "GATE-ATTEST-001",
  "GATE-NONGOAL-001",
  "GATE-PUBLIC-DEMO-001",
];

function recordUnique(items, label, errors) {
  const seen = new Set();
  for (const item of items) {
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      errors.push(`${label} entries must be objects`);
      continue;
    }
    if (typeof item.id !== "string" || !SAFE_ID.test(item.id)) {
      errors.push(`${label} contains an invalid id`);
      continue;
    }
    if (seen.has(item.id)) errors.push(`${label} contains duplicate id ${item.id}`);
    seen.add(item.id);
  }
  return seen;
}

function repositoryFile(repoRoot, value, label, errors) {
  if (typeof value !== "string" || !value || isAbsolute(value)) {
    errors.push(`${label} must be a non-empty repository-relative path`);
    return;
  }
  const absolute = resolve(repoRoot, value);
  const back = relative(repoRoot, absolute);
  if (back === ".." || back.startsWith(`..${sep}`) || isAbsolute(back)) {
    errors.push(`${label} escapes the repository: ${value}`);
    return;
  }
  if (!existsSync(absolute) || !statSync(absolute).isFile()) errors.push(`${label} is missing: ${value}`);
}

export function validateReleaseRegistry(registry, repoRoot) {
  const errors = [];
  if (!registry || typeof registry !== "object" || Array.isArray(registry)) {
    return { errors: ["registry must be an object"], counts: { requirements: 0, suites: 0, files: 0 } };
  }
  if (registry.schemaVersion !== 2) errors.push("schemaVersion must be 2");
  for (const [field, value] of [["prd", registry.prd], ["protocol", registry.protocol], ["manualPlan", registry.manualPlan]]) {
    repositoryFile(repoRoot, value, field, errors);
  }
  if (typeof registry.artifactRoot !== "string" || !registry.artifactRoot.startsWith("artifacts/desktop-release")) {
    errors.push("artifactRoot must stay under artifacts/desktop-release");
  }

  const levels = Array.isArray(registry.levels) ? registry.levels : [];
  const levelIds = recordUnique(levels, "levels", errors);
  if (JSON.stringify([...levelIds]) !== JSON.stringify(LEVELS)) errors.push(`levels must be exactly ${LEVELS.join(", ")}`);
  for (const level of levels) {
    if (typeof level.title !== "string" || !level.title.trim()) errors.push(`${level.id}: level title is required`);
    if (typeof level.packageRequired !== "boolean") errors.push(`${level.id}: packageRequired must be boolean`);
    const expectedPackage = LEVELS.indexOf(level.id) >= LEVELS.indexOf("L4");
    if (level.packageRequired !== expectedPackage) errors.push(`${level.id}: packageRequired must be ${expectedPackage}`);
  }

  const requirements = Array.isArray(registry.requirements) ? registry.requirements : [];
  const requirementIds = recordUnique(requirements, "requirements", errors);
  const expectedRequirementIds = [...UI_IDS, ...GATE_IDS];
  for (const id of expectedRequirementIds) if (!requirementIds.has(id)) errors.push(`requirement is missing: ${id}`);
  for (const id of requirementIds) if (!expectedRequirementIds.includes(id)) errors.push(`unknown requirement id: ${id}`);

  const suites = Array.isArray(registry.suites) ? registry.suites : [];
  const suiteIds = recordUnique(suites, "suites", errors);
  let fileCount = 0;
  const suiteRequirements = new Map();
  for (const suite of suites) {
    if (!LEVELS.includes(suite.level)) errors.push(`${suite.id}: invalid level ${String(suite.level)}`);
    if (!RUNNERS.has(suite.runner)) errors.push(`${suite.id}: invalid runner ${String(suite.runner)}`);
    const expectedPackage = LEVELS.indexOf(suite.level) >= LEVELS.indexOf("L4");
    if (suite.packageRequired !== expectedPackage) errors.push(`${suite.id}: packageRequired must be ${expectedPackage}`);
    if (typeof suite.paid !== "boolean") errors.push(`${suite.id}: paid must be boolean`);
    if (suite.paid !== (suite.level === "L7")) errors.push(`${suite.id}: only L7 may be paid, and L7 must be paid`);
    if (!new Set(["off", "retain-on-failure"]).has(suite.trace)) errors.push(`${suite.id}: invalid trace policy`);
    if (suite.paid && suite.trace !== "off") errors.push(`${suite.id}: paid credential provisioning requires trace=off`);
    if (!suite.paid && (suite.optInEnvironment !== undefined || suite.requiredCredentials !== undefined)) {
      errors.push(`${suite.id}: credentials and paid opt-in belong only to the paid suite`);
    }
    if (suite.paid) {
      if (suite.optInEnvironment !== "QDEVBOT_PAID_E2E") errors.push(`${suite.id}: paid opt-in must be QDEVBOT_PAID_E2E`);
      if (!Array.isArray(suite.requiredCredentials) || suite.requiredCredentials.length === 0) {
        errors.push(`${suite.id}: paid suite must list required credentials`);
      } else if (suite.requiredCredentials.some((name) => typeof name !== "string" || !CREDENTIAL_NAME.test(name))) {
        errors.push(`${suite.id}: requiredCredentials contains a non-credential name`);
      }
    }
    if (suite.environment !== undefined) {
      if (!suite.environment || typeof suite.environment !== "object" || Array.isArray(suite.environment)) {
        errors.push(`${suite.id}: environment must be an object`);
      } else {
        for (const [name, value] of Object.entries(suite.environment)) {
          if (!/^[A-Z][A-Z0-9_]*$/.test(name) || typeof value !== "string") errors.push(`${suite.id}: invalid environment entry ${name}`);
          if (CREDENTIAL_NAME.test(name)) errors.push(`${suite.id}: credential-like environment is forbidden outside requiredCredentials`);
        }
      }
    }
    if (!Array.isArray(suite.files) || suite.files.length === 0) errors.push(`${suite.id}: files must be non-empty`);
    else {
      const seenFiles = new Set();
      for (const file of suite.files) {
        fileCount += 1;
        if (seenFiles.has(file)) errors.push(`${suite.id}: duplicate file ${file}`);
        seenFiles.add(file);
        repositoryFile(repoRoot, file, `${suite.id} file`, errors);
      }
    }
    if (suite.runner === "commands") {
      if (!Array.isArray(suite.commands) || suite.commands.length === 0) errors.push(`${suite.id}: commands runner requires commands`);
      else for (const command of suite.commands) {
        if (!Array.isArray(command) || command.length === 0 || command.some((part) => typeof part !== "string" || !part)) {
          errors.push(`${suite.id}: every command must be a non-empty string array`);
        }
      }
    } else if (suite.commands !== undefined) errors.push(`${suite.id}: commands are allowed only for commands runner`);
    if (!Array.isArray(suite.requirements) || suite.requirements.length === 0) errors.push(`${suite.id}: requirements must be non-empty`);
    else {
      suiteRequirements.set(suite.id, new Set(suite.requirements));
      for (const requirement of suite.requirements) {
        if (!requirementIds.has(requirement)) errors.push(`${suite.id}: unknown requirement ${requirement}`);
      }
    }
  }

  for (const requirement of requirements) {
    if (typeof requirement.title !== "string" || !requirement.title.trim()) errors.push(`${requirement.id}: title is required`);
    if (!Array.isArray(requirement.coveredBy) || requirement.coveredBy.length === 0) {
      errors.push(`${requirement.id}: coveredBy must be non-empty`);
      continue;
    }
    if (new Set(requirement.coveredBy).size !== requirement.coveredBy.length) errors.push(`${requirement.id}: duplicate coveredBy suite`);
    for (const suiteId of requirement.coveredBy) {
      if (!suiteIds.has(suiteId)) errors.push(`${requirement.id}: unknown suite ${suiteId}`);
      else if (!suiteRequirements.get(suiteId)?.has(requirement.id)) errors.push(`${requirement.id}: ${suiteId} does not reciprocally list the requirement`);
    }
  }

  const paidSuites = suites.filter((suite) => suite.paid);
  if (paidSuites.length !== 1 || paidSuites[0]?.id !== "native-paid") errors.push("registry must contain exactly one native-paid suite");
  return {
    errors,
    counts: { requirements: requirements.length, suites: suites.length, files: fileCount },
  };
}

export function readReleaseRegistry(path, repoRoot) {
  let registry;
  try {
    registry = JSON.parse(readFileSync(path, "utf8"));
  } catch (error) {
    return { registry: null, errors: [`registry JSON is invalid: ${error instanceof Error ? error.message : String(error)}`], counts: { requirements: 0, suites: 0, files: 0 } };
  }
  return { registry, ...validateReleaseRegistry(registry, repoRoot) };
}
