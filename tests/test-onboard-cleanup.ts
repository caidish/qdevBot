import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, existsSync, readFileSync, symlinkSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { syncWorkspaceFromTemplate } from "../src/config.js";

/**
 * Bug under test: initializeUserDir() used cpSync(template, workspace, { recursive: true }),
 * which is additive only — items removed from the template (e.g. workspace/subagent/* deleted
 * in commit 8599ce6, plus MEASUREIT.md, RESPONSE_FORMAT.md, skills/instruments/, skills/safety/
 * removed earlier) survive every `qdevbot onboard` refresh.
 *
 * The pure helper syncWorkspaceFromTemplate(templateDir, targetDir) must:
 *   1. Mirror the template: anything not in the template gets removed from the target.
 *   2. Preserve user-owned paths (memory/, plans/, index.sqlite sidecars,
 *      compaction/{safety,device-state,data-file}.md).
 *   3. Overwrite template-managed files with the current template content.
 */
describe("syncWorkspaceFromTemplate — mirror sync with user-data preservation", () => {
  let tmpRoot: string;
  let templateDir: string;
  let targetDir: string;

  beforeEach(() => {
    tmpRoot = mkdtempSync(join(tmpdir(), "qdevbot-onboard-cleanup-"));
    templateDir = join(tmpRoot, "template");
    targetDir = join(tmpRoot, "workspace");
    mkdirSync(templateDir, { recursive: true });
    mkdirSync(targetDir, { recursive: true });
  });

  afterEach(() => {
    rmSync(tmpRoot, { recursive: true, force: true });
  });

  /** Build a template snapshot matching today's repo (no subagent/, no legacy files). */
  function seedCurrentTemplate(): void {
    mkdirSync(join(templateDir, "skills", "physicist"), { recursive: true });
    mkdirSync(join(templateDir, "skills", "measureit"), { recursive: true });
    mkdirSync(join(templateDir, "compaction"), { recursive: true });
    mkdirSync(join(templateDir, "memory"), { recursive: true });

    writeFileSync(join(templateDir, "SOUL.md"), "# soul v2\n");
    writeFileSync(join(templateDir, "AGENTS.md"), "# agents v2\n");
    writeFileSync(join(templateDir, "skills", "physicist", "SKILL.md"), "phys\n");
    writeFileSync(join(templateDir, "skills", "measureit", "SKILL.md"), "mit\n");
    writeFileSync(join(templateDir, "compaction", "COMPACT.md"), "compact\n");
  }

  /**
   * Build a target that simulates an upgraded install:
   *   - has everything the current template has (older content — overwrite cases), AND
   *   - has legacy files/dirs that previous template revisions used to ship, AND
   *   - has user-owned data that MUST survive.
   */
  function seedUpgradedTarget(): void {
    mkdirSync(join(targetDir, "skills", "physicist"), { recursive: true });
    mkdirSync(join(targetDir, "skills", "measureit"), { recursive: true });
    mkdirSync(join(targetDir, "compaction"), { recursive: true });
    writeFileSync(join(targetDir, "SOUL.md"), "# soul v1 (old)\n");
    writeFileSync(join(targetDir, "AGENTS.md"), "# agents v1 (old)\n");
    writeFileSync(join(targetDir, "skills", "physicist", "SKILL.md"), "phys old\n");
    writeFileSync(join(targetDir, "skills", "measureit", "SKILL.md"), "mit old\n");
    writeFileSync(join(targetDir, "compaction", "COMPACT.md"), "compact old\n");

    mkdirSync(join(targetDir, "subagent"), { recursive: true });
    writeFileSync(join(targetDir, "subagent", "ANALYST.md"), "stale\n");
    writeFileSync(join(targetDir, "subagent", "PLANNER.md"), "stale\n");
    writeFileSync(join(targetDir, "subagent", "SCOUT.md"), "stale\n");
    writeFileSync(join(targetDir, "subagent", "WORKER.md"), "stale\n");
    writeFileSync(join(targetDir, "MEASUREIT.md"), "stale\n");
    writeFileSync(join(targetDir, "RESPONSE_FORMAT.md"), "stale\n");
    mkdirSync(join(targetDir, "skills", "instruments"), { recursive: true });
    mkdirSync(join(targetDir, "skills", "safety"), { recursive: true });
    writeFileSync(join(targetDir, "skills", "instruments", "SKILL.md"), "stale\n");
    writeFileSync(join(targetDir, "skills", "safety", "SKILL.md"), "stale\n");

    mkdirSync(join(targetDir, "memory", "log"), { recursive: true });
    writeFileSync(join(targetDir, "memory", "log", "2026-05-01.md"), "today I learned\n");
    writeFileSync(join(targetDir, "memory", "knowledge.md"), "k\n");
    writeFileSync(join(targetDir, "memory", "procedures.md"), "p\n");
    writeFileSync(join(targetDir, "memory", "preferences.md"), "pref\n");
    writeFileSync(join(targetDir, "memory", "index.sqlite"), "SQLITE_BYTES");

    mkdirSync(join(targetDir, "plans"), { recursive: true });
    writeFileSync(join(targetDir, "plans", "foo.md"), "plan foo\n");

    writeFileSync(join(targetDir, "index.sqlite"), "ROOT_SQLITE_BYTES");
    writeFileSync(join(targetDir, "index.sqlite-wal"), "ROOT_SQLITE_WAL_BYTES");
    writeFileSync(join(targetDir, "index.sqlite-shm"), "ROOT_SQLITE_SHM_BYTES");
    writeFileSync(join(targetDir, "index.sqlite-journal"), "ROOT_SQLITE_JOURNAL_BYTES");

    writeFileSync(join(targetDir, "compaction", "safety.md"), "safety state\n");
    writeFileSync(join(targetDir, "compaction", "device-state.md"), "device state\n");
    writeFileSync(join(targetDir, "compaction", "data-file.md"), "data file state\n");
  }

  it("removes legacy template files that no longer exist in the template", () => {
    seedCurrentTemplate();
    seedUpgradedTarget();

    syncWorkspaceFromTemplate(templateDir, targetDir);

    expect(existsSync(join(targetDir, "subagent", "ANALYST.md"))).toBe(false);
    expect(existsSync(join(targetDir, "subagent", "PLANNER.md"))).toBe(false);
    expect(existsSync(join(targetDir, "subagent", "SCOUT.md"))).toBe(false);
    expect(existsSync(join(targetDir, "subagent", "WORKER.md"))).toBe(false);
    expect(existsSync(join(targetDir, "subagent"))).toBe(false);

    expect(existsSync(join(targetDir, "MEASUREIT.md"))).toBe(false);
    expect(existsSync(join(targetDir, "RESPONSE_FORMAT.md"))).toBe(false);

    expect(existsSync(join(targetDir, "skills", "instruments", "SKILL.md"))).toBe(false);
    expect(existsSync(join(targetDir, "skills", "instruments"))).toBe(false);
    expect(existsSync(join(targetDir, "skills", "safety", "SKILL.md"))).toBe(false);
    expect(existsSync(join(targetDir, "skills", "safety"))).toBe(false);
  });

  it("overwrites template-managed files with the current template content", () => {
    seedCurrentTemplate();
    seedUpgradedTarget();

    syncWorkspaceFromTemplate(templateDir, targetDir);

    expect(readFileSync(join(targetDir, "AGENTS.md"), "utf-8")).toBe("# agents v2\n");
    expect(readFileSync(join(targetDir, "SOUL.md"), "utf-8")).toBe("# soul v2\n");
    expect(readFileSync(join(targetDir, "skills", "physicist", "SKILL.md"), "utf-8")).toBe("phys\n");
    expect(readFileSync(join(targetDir, "skills", "measureit", "SKILL.md"), "utf-8")).toBe("mit\n");
  });

  it("preserves user data even when the template does not ship those paths", () => {
    seedCurrentTemplate();
    seedUpgradedTarget();

    syncWorkspaceFromTemplate(templateDir, targetDir);

    expect(existsSync(join(targetDir, "memory", "log", "2026-05-01.md"))).toBe(true);
    expect(readFileSync(join(targetDir, "memory", "log", "2026-05-01.md"), "utf-8"))
      .toBe("today I learned\n");
    expect(readFileSync(join(targetDir, "memory", "knowledge.md"), "utf-8")).toBe("k\n");
    expect(readFileSync(join(targetDir, "memory", "procedures.md"), "utf-8")).toBe("p\n");
    expect(readFileSync(join(targetDir, "memory", "preferences.md"), "utf-8")).toBe("pref\n");
    expect(readFileSync(join(targetDir, "memory", "index.sqlite"), "utf-8")).toBe("SQLITE_BYTES");

    expect(readFileSync(join(targetDir, "plans", "foo.md"), "utf-8")).toBe("plan foo\n");

    expect(readFileSync(join(targetDir, "index.sqlite"), "utf-8")).toBe("ROOT_SQLITE_BYTES");
    expect(readFileSync(join(targetDir, "index.sqlite-wal"), "utf-8")).toBe("ROOT_SQLITE_WAL_BYTES");
    expect(readFileSync(join(targetDir, "index.sqlite-shm"), "utf-8")).toBe("ROOT_SQLITE_SHM_BYTES");
    expect(readFileSync(join(targetDir, "index.sqlite-journal"), "utf-8")).toBe("ROOT_SQLITE_JOURNAL_BYTES");

    expect(readFileSync(join(targetDir, "compaction", "safety.md"), "utf-8")).toBe("safety state\n");
    expect(readFileSync(join(targetDir, "compaction", "device-state.md"), "utf-8"))
      .toBe("device state\n");
    expect(readFileSync(join(targetDir, "compaction", "data-file.md"), "utf-8"))
      .toBe("data file state\n");

    expect(readFileSync(join(targetDir, "compaction", "COMPACT.md"), "utf-8")).toBe("compact\n");
  });

  it("is a no-op on first install (target is empty, template is fully copied)", () => {
    seedCurrentTemplate();

    syncWorkspaceFromTemplate(templateDir, targetDir);

    expect(readFileSync(join(targetDir, "AGENTS.md"), "utf-8")).toBe("# agents v2\n");
    expect(readFileSync(join(targetDir, "SOUL.md"), "utf-8")).toBe("# soul v2\n");
    expect(existsSync(join(targetDir, "skills", "physicist", "SKILL.md"))).toBe(true);
    expect(existsSync(join(targetDir, "skills", "measureit", "SKILL.md"))).toBe(true);
    expect(existsSync(join(targetDir, "compaction", "COMPACT.md"))).toBe(true);
  });

  it("does not overwrite a user-edited file at a preserved path even when the template ships it", () => {
    // Mirrors the real-world case: workspace/memory/knowledge.md ships sample
    // content in the template, but the user has edited their copy.
    seedCurrentTemplate();
    mkdirSync(join(templateDir, "memory"), { recursive: true });
    writeFileSync(join(templateDir, "memory", "knowledge.md"), "TEMPLATE SAMPLE\n");
    writeFileSync(join(templateDir, "memory", ".gitkeep"), "");

    mkdirSync(join(targetDir, "memory"), { recursive: true });
    writeFileSync(join(targetDir, "memory", "knowledge.md"), "USER EDITED VALUE\n");

    syncWorkspaceFromTemplate(templateDir, targetDir);

    expect(readFileSync(join(targetDir, "memory", "knowledge.md"), "utf-8")).toBe("USER EDITED VALUE\n");
  });

  it("seeds preserved-path templates on first install when the user has no copy yet", () => {
    seedCurrentTemplate();
    mkdirSync(join(templateDir, "memory"), { recursive: true });
    writeFileSync(join(templateDir, "memory", "knowledge.md"), "TEMPLATE SAMPLE\n");

    syncWorkspaceFromTemplate(templateDir, targetDir);

    expect(readFileSync(join(targetDir, "memory", "knowledge.md"), "utf-8")).toBe("TEMPLATE SAMPLE\n");
  });

  it("throws on missing templateDir before pruning, so a broken setup never wipes the workspace", () => {
    seedUpgradedTarget();
    const beforeEntries = readdirSync(targetDir).sort();

    expect(() => syncWorkspaceFromTemplate(join(tmpRoot, "does-not-exist"), targetDir))
      .toThrow(/templateDir not found/);

    // Target is untouched: the prune phase must not have run.
    expect(readdirSync(targetDir).sort()).toEqual(beforeEntries);
    expect(existsSync(join(targetDir, "subagent", "ANALYST.md"))).toBe(true);
    expect(existsSync(join(targetDir, "memory", "log", "2026-05-01.md"))).toBe(true);
  });

  it("refuses to sync if targetDir is a symlink", () => {
    seedCurrentTemplate();
    const realTarget = join(tmpRoot, "real-workspace");
    mkdirSync(realTarget, { recursive: true });
    writeFileSync(join(realTarget, "do-not-touch.md"), "important\n");

    const linkedTarget = join(tmpRoot, "linked-workspace");
    rmSync(linkedTarget, { recursive: true, force: true });
    symlinkSync(realTarget, linkedTarget);

    expect(() => syncWorkspaceFromTemplate(templateDir, linkedTarget))
      .toThrow(/targetDir is a symlink/);

    expect(readFileSync(join(realTarget, "do-not-touch.md"), "utf-8")).toBe("important\n");
  });

  it("refuses to sync if targetDir is a dangling symlink (no cryptic ENOENT)", () => {
    seedCurrentTemplate();
    const linkedTarget = join(tmpRoot, "dangling-workspace");
    symlinkSync(join(tmpRoot, "missing-target"), linkedTarget);

    expect(() => syncWorkspaceFromTemplate(templateDir, linkedTarget))
      .toThrow(/targetDir is a symlink/);
  });

  it("seeds template files inside a preserved dir while preserving the user's existing files there", () => {
    // Future-proofing: if the template ships `memory/README.md` (new seed file)
    // and the user already has `memory/knowledge.md`, the filter must let cpSync
    // recurse into memory/ so the new file installs, while still skipping the
    // overwrite of the user's existing knowledge.md.
    seedCurrentTemplate();
    mkdirSync(join(templateDir, "memory"), { recursive: true });
    writeFileSync(join(templateDir, "memory", "knowledge.md"), "TEMPLATE SAMPLE\n");
    writeFileSync(join(templateDir, "memory", ".gitkeep"), "");
    writeFileSync(join(templateDir, "memory", "README.md"), "memory readme\n");

    mkdirSync(join(targetDir, "memory"), { recursive: true });
    writeFileSync(join(targetDir, "memory", "knowledge.md"), "USER EDITED VALUE\n");

    syncWorkspaceFromTemplate(templateDir, targetDir);

    expect(readFileSync(join(targetDir, "memory", "knowledge.md"), "utf-8")).toBe("USER EDITED VALUE\n");
    expect(readFileSync(join(targetDir, "memory", ".gitkeep"), "utf-8")).toBe("");
    expect(readFileSync(join(targetDir, "memory", "README.md"), "utf-8")).toBe("memory readme\n");
  });

  it("removes a stale symlink that is absent from the template and not preserved", () => {
    seedCurrentTemplate();
    const outsidePayload = join(tmpRoot, "outside.md");
    writeFileSync(outsidePayload, "do not delete me\n");
    symlinkSync(outsidePayload, join(targetDir, "legacy-alias.md"));

    syncWorkspaceFromTemplate(templateDir, targetDir);

    expect(existsSync(join(targetDir, "legacy-alias.md"))).toBe(false);
    // The thing the symlink pointed to must NOT have been touched.
    expect(readFileSync(outsidePayload, "utf-8")).toBe("do not delete me\n");
  });

  it("does not write through a preserved symlink (e.g. memory/ → outside dir)", () => {
    // User intentionally symlinked their memory/ to external storage. The
    // symlink itself is preserved, but cpSync must not follow it and pollute
    // the outside dir with template seed content — neither files nor subdirs.
    seedCurrentTemplate();
    mkdirSync(join(templateDir, "memory", "nested-template-dir"), { recursive: true });
    writeFileSync(join(templateDir, "memory", "knowledge.md"), "TEMPLATE SAMPLE\n");
    writeFileSync(join(templateDir, "memory", ".gitkeep"), "");
    writeFileSync(join(templateDir, "memory", "nested-template-dir", "leaf.md"), "nested leaf\n");

    const outsideMemory = join(tmpRoot, "outside-memory");
    mkdirSync(outsideMemory, { recursive: true });
    writeFileSync(join(outsideMemory, "user-data.md"), "private notes\n");
    symlinkSync(outsideMemory, join(targetDir, "memory"));

    syncWorkspaceFromTemplate(templateDir, targetDir);

    // The symlink survives (preserved-path policy).
    expect(existsSync(join(targetDir, "memory"))).toBe(true);
    // The outside dir is NOT mutated: no template files OR subdirs created.
    expect(existsSync(join(outsideMemory, "knowledge.md"))).toBe(false);
    expect(existsSync(join(outsideMemory, ".gitkeep"))).toBe(false);
    expect(existsSync(join(outsideMemory, "nested-template-dir"))).toBe(false);
    expect(readFileSync(join(outsideMemory, "user-data.md"), "utf-8")).toBe("private notes\n");
  });

  it("unlinks a symlink at a template-managed path so cpSync cannot write through it", () => {
    // Without this guard, a user (or a buggy setup) with `target/skills` as
    // a symlink to an outside dir would have the template's skills/* written
    // through the link, mutating files outside the workspace.
    seedCurrentTemplate();
    const outsideSkills = join(tmpRoot, "outside-skills");
    mkdirSync(outsideSkills, { recursive: true });
    writeFileSync(join(outsideSkills, "hands-off.md"), "outside payload\n");
    rmSync(join(targetDir, "skills"), { recursive: true, force: true });
    symlinkSync(outsideSkills, join(targetDir, "skills"));

    syncWorkspaceFromTemplate(templateDir, targetDir);

    // Symlink is gone; target/skills is now a real dir populated from template.
    expect(existsSync(join(targetDir, "skills", "physicist", "SKILL.md"))).toBe(true);
    expect(readFileSync(join(targetDir, "skills", "physicist", "SKILL.md"), "utf-8")).toBe("phys\n");
    // The outside dir we pointed to must NOT have been mutated.
    expect(existsSync(join(outsideSkills, "physicist"))).toBe(false);
    expect(readFileSync(join(outsideSkills, "hands-off.md"), "utf-8")).toBe("outside payload\n");
  });
});
