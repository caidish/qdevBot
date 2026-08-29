import { existsSync, readFileSync, statSync } from "node:fs";
import { isAbsolute, relative, resolve, sep } from "node:path";
import ts from "typescript";

export const LEVELS = ["L0", "L1", "L2", "L3", "L4", "L5", "L6", "L7"];
export const RUNNERS = new Set(["node-test", "commands", "vitest", "playwright"]);
export const EVIDENCE_CLASSES = new Set(["unit", "codeoss-fixture", "packaged-native"]);
export const HOST_PLATFORMS = ["darwin", "linux", "win32"];
const PLATFORM_SCOPED_SUITES = new Map([
  ["native-driver-probe-macos", ["darwin"]],
  ["native-driver-capability-windows", ["win32"]],
  ["native-driver-probe-windows", ["win32"]],
]);
const BEHAVIORAL_COMPONENTS = new Set(["instrmcp", "qcodes"]);
export const CREDENTIAL_NAME = /(?:API[_-]?KEY|BASE[_-]?URL|TOKEN|SECRET|AUTHORIZATION|CREDENTIAL|PASS(?:WORD|PHRASE)|PRIVATE[_-]?KEY|PFX)/i;
const RUNTIME_INJECTION_NAME = /^(?:NODE_OPTIONS|NODE_PATH|PYTHONPATH|PYTHONHOME|CONDA_PREFIX|VIRTUAL_ENV|LD_PRELOAD|LD_LIBRARY_PATH|DYLD_INSERT_LIBRARIES|DYLD_LIBRARY_PATH|ELECTRON_RUN_AS_NODE)$/;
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

function executableTestDeclarations(path) {
  const file = ts.createSourceFile(path, readFileSync(path, "utf8"), ts.ScriptTarget.Latest, true, path.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
  const titles = [];
  const callTerminal = (expression) => {
    if (ts.isIdentifier(expression)) return expression.text;
    if (ts.isPropertyAccessExpression(expression)) return expression.name.text;
    return "";
  };
  const visit = (node) => {
    if (ts.isCallExpression(node) && new Set(["test", "it"]).has(callTerminal(node.expression))) {
      const title = node.arguments[0];
      if (title && (ts.isStringLiteral(title) || ts.isNoSubstitutionTemplateLiteral(title))) {
        titles.push(title.text);
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(file);
  return titles;
}

export function validateGlobalOracleTitleBindings(oracles, executableDeclarations) {
  const errors = [];
  const declarations = [...executableDeclarations.entries()].flatMap(([file, titles]) => (
    titles.map((title) => ({ file, title }))
  ));
  for (const oracle of Array.isArray(oracles) ? oracles : []) {
    if (oracle?.manual === true || typeof oracle?.id !== "string") continue;
    const escaped = oracle.id.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const standalone = new RegExp(`(?:^|[^A-Za-z0-9._-])${escaped}(?=$|[^A-Za-z0-9._-])`);
    const matches = declarations.filter(({ title }) => standalone.test(title));
    if (matches.length !== 1) {
      errors.push(`${oracle.id}: standalone oracle ID must occur in exactly one discovered executable title globally; found ${matches.length}`);
      continue;
    }
    if (matches[0].file !== oracle.file || matches[0].title !== oracle.test) {
      errors.push(`${oracle.id}: the unique standalone oracle-ID title must be the registered file and exact test title`);
    }
  }
  return errors;
}

export function validateReleaseRegistry(registry, repoRoot) {
  const errors = [];
  if (!registry || typeof registry !== "object" || Array.isArray(registry)) {
    return { errors: ["registry must be an object"], counts: { requirements: 0, suites: 0, files: 0, oracles: 0 } };
  }
  if (registry.schemaVersion !== 2) errors.push("schemaVersion must be 2");
  for (const [field, value] of [["prd", registry.prd], ["protocol", registry.protocol], ["oraclePlan", registry.oraclePlan], ["manualPlan", registry.manualPlan]]) {
    repositoryFile(repoRoot, value, field, errors);
  }
  const manualCases = Array.isArray(registry.manualCases) ? registry.manualCases : [];
  const manualCaseIds = recordUnique(manualCases, "manualCases", errors);
  const manualCaseTitles = new Set();
  for (const entry of manualCases) {
    if (typeof entry?.test !== "string" || !entry.test.trim()) errors.push(`${String(entry?.id)}: manual case title is required`);
    else if (manualCaseTitles.has(entry.test)) errors.push(`manualCases contains duplicate title ${entry.test}`);
    else manualCaseTitles.add(entry.test);
  }
  try {
    const manual = readFileSync(resolve(repoRoot, registry.manualPlan), "utf8");
    const headings = [...manual.matchAll(/^## (.+)$/gm)].map((match) => match[1].trim());
    if (headings.length === 0) errors.push("manualPlan must contain at least one level-two test heading");
    if (new Set(headings).size !== headings.length) errors.push("manualPlan contains duplicate level-two headings");
    const unregistered = headings.filter((heading) => !manualCaseTitles.has(heading));
    const invented = [...manualCaseTitles].filter((heading) => !headings.includes(heading));
    if (unregistered.length > 0) errors.push(`manualPlan has unregistered mandatory case(s): ${unregistered.join(", ")}`);
    if (invented.length > 0) errors.push(`manualCases has heading(s) absent from manualPlan: ${invented.join(", ")}`);
  } catch {
    // repositoryFile already records an absent or unreadable manual plan.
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
    if (!EVIDENCE_CLASSES.has(suite.evidenceClass)) errors.push(`${suite.id}: invalid evidenceClass ${String(suite.evidenceClass)}`);
    const expectedPlatforms = PLATFORM_SCOPED_SUITES.get(suite.id);
    if (suite.platforms === undefined) {
      if (expectedPlatforms) errors.push(`${suite.id}: platforms must equal ${JSON.stringify(expectedPlatforms)}`);
    } else {
      if (
        !Array.isArray(suite.platforms) || suite.platforms.length === 0 ||
        suite.platforms.some((platform) => !HOST_PLATFORMS.includes(platform))
      ) errors.push(`${suite.id}: platforms must be a non-empty supported host-platform array`);
      else if (new Set(suite.platforms).size !== suite.platforms.length) errors.push(`${suite.id}: platforms contains duplicates`);
      else if (JSON.stringify(suite.platforms) !== JSON.stringify(HOST_PLATFORMS.filter((platform) => suite.platforms.includes(platform)))) {
        errors.push(`${suite.id}: platforms must use canonical host-platform order`);
      }
      if (!expectedPlatforms) errors.push(`${suite.id}: platforms are allowed only for a registered native boundary suite`);
      else if (JSON.stringify(suite.platforms) !== JSON.stringify(expectedPlatforms)) {
        errors.push(`${suite.id}: platforms must equal ${JSON.stringify(expectedPlatforms)}`);
      }
    }
    if (typeof suite.finalProductEvidence !== "boolean") errors.push(`${suite.id}: finalProductEvidence must be boolean`);
    for (const field of ["allowedProductMocks", "allowedExternalBoundaryFixtures", "requiresRealComponents"]) {
      if (!Array.isArray(suite[field]) || suite[field].some((value) => typeof value !== "string" || !value)) {
        errors.push(`${suite.id}: ${field} must be a string array`);
      } else if (new Set(suite[field]).size !== suite[field].length) {
        errors.push(`${suite.id}: ${field} contains duplicates`);
      }
    }
    const behavioral = suite.requiresBehavioralComponents ?? {};
    if (!behavioral || typeof behavioral !== "object" || Array.isArray(behavioral)) {
      errors.push(`${suite.id}: requiresBehavioralComponents must be an object when present`);
    } else {
      for (const [component, oracleId] of Object.entries(behavioral)) {
        if (!BEHAVIORAL_COMPONENTS.has(component)) errors.push(`${suite.id}: unknown behavioral component ${component}`);
        if (typeof oracleId !== "string" || !SAFE_ID.test(oracleId)) errors.push(`${suite.id}: ${component} must name one safe oracle ID`);
        if (suite.requiresRealComponents?.includes(component)) errors.push(`${suite.id}: ${component} cannot be both process and behavioral evidence`);
      }
      if (Object.keys(behavioral).length > 0 && !suite.finalProductEvidence) {
        errors.push(`${suite.id}: behavioral component evidence requires packaged-native final-product evidence`);
      }
    }
    if (suite.finalProductEvidence) {
      if (suite.evidenceClass !== "packaged-native") errors.push(`${suite.id}: finalProductEvidence requires evidenceClass packaged-native`);
      if (suite.packageRequired !== true) errors.push(`${suite.id}: finalProductEvidence requires packageRequired true`);
      if (suite.allowedProductMocks?.length !== 0) errors.push(`${suite.id}: finalProductEvidence forbids product mocks`);
      if (!suite.requiresRealComponents?.includes("packaged-app")) errors.push(`${suite.id}: finalProductEvidence requires the real packaged-app`);
    }
    if (suite.packageRequired && suite.evidenceClass !== "packaged-native") {
      errors.push(`${suite.id}: packageRequired suites must use packaged-native evidence`);
    }
    if (!suite.packageRequired && suite.evidenceClass === "packaged-native") {
      errors.push(`${suite.id}: packaged-native evidence requires packageRequired true`);
    }
    if (suite.allowedProductMocks?.length > 0) errors.push(`${suite.id}: product-authored mocks are forbidden release evidence`);
    const allowedExternal = new Set(["native-simulated-journey", "native-simulated-boundaries", "native-simulated-csp", "native-accessibility"]).has(suite.id)
      ? ["deterministic-model-provider"]
      : [];
    if (JSON.stringify(suite.allowedExternalBoundaryFixtures ?? []) !== JSON.stringify(allowedExternal)) {
      errors.push(`${suite.id}: allowedExternalBoundaryFixtures must equal ${JSON.stringify(allowedExternal)}`);
    }
    if (typeof suite.paid !== "boolean") errors.push(`${suite.id}: paid must be boolean`);
    if (suite.paid !== (suite.level === "L7")) errors.push(`${suite.id}: only L7 may be paid, and L7 must be paid`);
    const disposableColdLaunch = suite.id === "native-cold-deeplink";
    if (disposableColdLaunch) {
      if (suite.requiresDisposableGuiSession !== true) errors.push(`${suite.id}: requiresDisposableGuiSession must be true`);
      if (suite.disposableSessionAttestationEnvironment !== "QDEVBOT_DISPOSABLE_SESSION_ATTESTATION") {
        errors.push(`${suite.id}: disposableSessionAttestationEnvironment must be QDEVBOT_DISPOSABLE_SESSION_ATTESTATION`);
      }
    } else {
      if (suite.requiresDisposableGuiSession !== undefined) errors.push(`${suite.id}: requiresDisposableGuiSession belongs only to native-cold-deeplink`);
      if (suite.disposableSessionAttestationEnvironment !== undefined) errors.push(`${suite.id}: disposableSessionAttestationEnvironment belongs only to native-cold-deeplink`);
    }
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
          if (RUNTIME_INJECTION_NAME.test(name)) errors.push(`${suite.id}: runtime-injection environment is forbidden`);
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
    if (suite.runner === "playwright") {
      repositoryFile(repoRoot, suite.playwrightConfig ?? "tests/desktop-release/playwright.config.ts", `${suite.id} playwrightConfig`, errors);
    } else if (suite.playwrightConfig !== undefined) errors.push(`${suite.id}: playwrightConfig is allowed only for the Playwright runner`);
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

  for (const requirementId of ["UI-001", "UI-005", "UI-021", "UI-031", "UI-032", "UI-036", "UI-041", "UI-043"]) {
    const requirement = requirements.find((entry) => entry.id === requirementId);
    const finalSuites = (requirement?.coveredBy ?? []).filter((suiteId) => suites.find((suite) => suite.id === suiteId)?.finalProductEvidence);
    if (finalSuites.length === 0) errors.push(`${requirementId}: requires packaged-native final-product closure`);
  }

  const oracles = Array.isArray(registry.oracles) ? registry.oracles : [];
  const oracleIds = recordUnique(oracles, "oracles", errors);
  let expectedOracleIds = [];
  try {
    expectedOracleIds = [...new Set(readFileSync(resolve(repoRoot, registry.oraclePlan), "utf8").match(/`(WB-[A-Z0-9-]+)`/g)?.map((match) => match.slice(1, -1)) ?? [])].sort();
  } catch (error) {
    errors.push(`oraclePlan could not be audited: ${error instanceof Error ? error.message : String(error)}`);
  }
  for (const id of expectedOracleIds) if (!oracleIds.has(id)) errors.push(`approved oracle is missing: ${id}`);
  for (const id of oracleIds) if (!expectedOracleIds.includes(id)) errors.push(`oracle is not present in the approved plan: ${id}`);
  for (const suite of suites) {
    if (suite.finalProductEvidence && !oracles.some((oracle) => oracle?.manual !== true && oracle?.suite === suite.id)) {
      errors.push(`${suite.id}: finalProductEvidence requires at least one exact automated oracle`);
    }
  }
  const executableDeclarations = new Map();
  for (const suite of suites) {
    for (const file of suite.files ?? []) {
      const absolute = resolve(repoRoot, file);
      if (!/\.(?:ts|tsx|js|mjs|cjs)$/.test(file) || !existsSync(absolute)) continue;
      try {
        executableDeclarations.set(file, executableTestDeclarations(absolute));
      } catch (error) {
        errors.push(`${suite.id}: executable tests could not be discovered from ${file}: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
  }
  const claimedExecutableTests = new Map();
  for (const oracle of oracles) {
    if (typeof oracle.test !== "string" || !oracle.test.trim()) errors.push(`${oracle.id}: exact executable test title is required`);
    repositoryFile(repoRoot, oracle.file, `${oracle.id} oracle file`, errors);
    if (oracle.manual === true) {
      if (oracle.id !== "WB-A11Y-VO-01") errors.push(`${oracle.id}: only VoiceOver may use manual evidence`);
      if (oracle.suite !== undefined) errors.push(`${oracle.id}: manual oracle cannot claim an automated suite`);
      if (oracle.file !== registry.manualPlan) errors.push(`${oracle.id}: manual oracle must point to manualPlan`);
      if (!manualCaseIds.has(oracle.id) || !manualCaseTitles.has(oracle.test)) errors.push(`${oracle.id}: manual oracle must also be a mandatory registered manual case`);
      if (typeof oracle.test === "string" && oracle.test) {
        try {
          const manual = readFileSync(resolve(repoRoot, oracle.file), "utf8");
          const count = manual.split(oracle.test).length - 1;
          if (count !== 1) errors.push(`${oracle.id}: exact manual oracle heading must occur once; found ${count}`);
        } catch {
          // repositoryFile already records the missing/unreadable manual plan.
        }
      }
    } else {
      if (typeof oracle.suite !== "string" || !suiteIds.has(oracle.suite)) errors.push(`${oracle.id}: oracle suite is missing or unknown`);
      const suite = suites.find((entry) => entry.id === oracle.suite);
      if (!suite?.files?.includes(oracle.file)) errors.push(`${oracle.id}: oracle file is not registered by suite ${String(oracle.suite)}`);
      const discovered = executableDeclarations.get(oracle.file) ?? [];
      const exactMatches = discovered.filter((title) => title === oracle.test);
      if (exactMatches.length !== 1) {
        errors.push(`${oracle.id}: exact executable test title must be discovered once in ${oracle.file}; found ${exactMatches.length}`);
      }
      if (typeof oracle.test === "string" && !oracle.test.split(/\s+/).includes(oracle.id)) {
        errors.push(`${oracle.id}: exact executable test title must contain its standalone oracle ID`);
      }
      const key = `${oracle.file}\u0000${oracle.test}`;
      const previous = claimedExecutableTests.get(key);
      if (previous) errors.push(`${oracle.id}: executable test is already claimed by ${previous}`);
      else claimedExecutableTests.set(key, oracle.id);
    }
  }
  for (const suite of suites) {
    for (const [component, oracleId] of Object.entries(suite.requiresBehavioralComponents ?? {})) {
      const oracle = oracles.find((entry) => entry.id === oracleId);
      if (!oracle) errors.push(`${suite.id}: behavioral component ${component} names unknown oracle ${String(oracleId)}`);
      else if (oracle.manual === true || oracle.suite !== suite.id) {
        errors.push(`${suite.id}: behavioral component ${component} must use an automated oracle in the same suite`);
      }
    }
  }
  errors.push(...validateGlobalOracleTitleBindings(oracles, executableDeclarations));

  const paidSuites = suites.filter((suite) => suite.paid);
  if (paidSuites.length !== 1 || paidSuites[0]?.id !== "native-paid") errors.push("registry must contain exactly one native-paid suite");
  return {
    errors,
    counts: { requirements: requirements.length, suites: suites.length, files: fileCount, oracles: oracles.length },
  };
}

export function readReleaseRegistry(path, repoRoot) {
  let registry;
  try {
    registry = JSON.parse(readFileSync(path, "utf8"));
  } catch (error) {
    return { registry: null, errors: [`registry JSON is invalid: ${error instanceof Error ? error.message : String(error)}`], counts: { requirements: 0, suites: 0, files: 0, oracles: 0 } };
  }
  return { registry, ...validateReleaseRegistry(registry, repoRoot) };
}
