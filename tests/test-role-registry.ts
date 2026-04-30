import { mkdtempSync, writeFileSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe as describe2, it as it2, expect as expect2, afterEach as afterEach2 } from "vitest";
import { loadRoles } from "../src/subagent/role-registry.js";

describe2("loadRoles", () => {
  let tmp: string;
  afterEach2(() => {
    if (tmp) rmSync(tmp, { recursive: true, force: true });
  });

  it2("parses a frontmatter role file into RoleConfig", () => {
    tmp = mkdtempSync(join(tmpdir(), "qdev-roles-"));
    mkdirSync(join(tmp, "agents"));
    writeFileSync(
      join(tmp, "agents", "qdev-research.md"),
      `---
role: qdev-research
label: QDev Research
baseTools: [read]
customTools: [instrmcp, submit_result]
mcpAccess: shared-readonly
maxTurns: 80
maxTokens: 200000
workspaceFiles: [SOUL.md]
---

# qdev-research body
`,
    );

    const { roles, warnings } = loadRoles(tmp);

    expect2(warnings).toEqual([]);
    const cfg = roles.get("qdev-research");
    expect2(cfg).toBeDefined();
    expect2(cfg!.role).toBe("qdev-research");
    expect2(cfg!.label).toBe("QDev Research");
    expect2(cfg!.baseTools).toEqual(["read"]);
    expect2(cfg!.customTools).toEqual(["instrmcp", "submit_result"]);
    expect2(cfg!.mcpAccess).toBe("shared-readonly");
    expect2(cfg!.maxTurns).toBe(80);
    expect2(cfg!.maxTokens).toBe(200000);
    expect2(cfg!.workspaceFiles).toEqual(["SOUL.md"]);
    expect2(cfg!.promptBody).toContain("# qdev-research body");
  });
});

describe2("loadRoles — fallback + validation", () => {
  let tmp: string;
  afterEach2(() => {
    if (tmp) rmSync(tmp, { recursive: true, force: true });
  });

  it2("returns KNOWN_DEFAULT_ROLES when agents/ is missing", () => {
    tmp = mkdtempSync(join(tmpdir(), "qdev-roles-"));
    const { roles, warnings } = loadRoles(tmp);
    expect2(roles.get("scout")).toBeDefined();
    expect2(roles.get("scout")?.promptBody).toBeTruthy();
    expect2(roles.get("worker")?.mcpAccess).toBe("own-readwrite");
    expect2(warnings.length).toBeGreaterThan(0);
  });

  it2("warns and keeps fallback when role file body is empty", () => {
    tmp = mkdtempSync(join(tmpdir(), "qdev-roles-"));
    mkdirSync(join(tmp, "agents"));
    writeFileSync(
      join(tmp, "agents", "scout.md"),
      `---
role: scout
label: Scout
baseTools: [read]
customTools: [instrmcp]
mcpAccess: shared-readonly
maxTurns: 100
maxTokens: 200000
---

`,
    );
    const { roles, warnings } = loadRoles(tmp);
    expect2(roles.get("scout")?.promptBody.length).toBeGreaterThan(0); // fallback retained
    expect2(warnings.some(w => w.includes("body is empty"))).toBe(true);
  });

  it2("warns and falls back when frontmatter is malformed YAML", () => {
    tmp = mkdtempSync(join(tmpdir(), "qdev-roles-"));
    mkdirSync(join(tmp, "agents"));
    writeFileSync(join(tmp, "agents", "scout.md"), `---\nrole: scout\n  bad indent: [\n---\nbody`);
    const { roles, warnings } = loadRoles(tmp);
    // Falls back to KNOWN_DEFAULT_ROLES.scout
    expect2(roles.get("scout")?.label).toBe("Scout");
    expect2(warnings.some(w => w.includes("scout.md"))).toBe(true);
  });

  it2("warns and falls back when frontmatter fails schema check", () => {
    tmp = mkdtempSync(join(tmpdir(), "qdev-roles-"));
    mkdirSync(join(tmp, "agents"));
    writeFileSync(
      join(tmp, "agents", "scout.md"),
      `---
role: scout
label: Scout
baseTools: [read]
customTools: [instrmcp]
mcpAccess: bogus-mode
maxTurns: 100
maxTokens: 200000
---
body`,
    );
    const { roles, warnings } = loadRoles(tmp);
    expect2(roles.get("scout")?.mcpAccess).toBe("shared-readonly"); // KNOWN_DEFAULT_ROLES
    expect2(warnings.some(w => w.includes("schema invalid"))).toBe(true);
  });

  it2("loads new roles that have no built-in fallback", () => {
    tmp = mkdtempSync(join(tmpdir(), "qdev-roles-"));
    mkdirSync(join(tmp, "agents"));
    writeFileSync(
      join(tmp, "agents", "qdev-research.md"),
      `---
role: qdev-research
label: QDev Research
baseTools: [read]
customTools: [submit_result]
mcpAccess: shared-readonly
maxTurns: 80
maxTokens: 200000
---
qdev-research body`,
    );
    const { roles } = loadRoles(tmp);
    expect2(roles.get("qdev-research")?.label).toBe("QDev Research");
  });
});
