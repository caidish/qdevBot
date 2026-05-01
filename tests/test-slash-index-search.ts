import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WorkspaceIndexer } from "../src/retrieval/index.js";
import { formatIndexText, formatSearchText, SLASH_COMMANDS } from "../src/tui/commands.js";

describe("slash commands /index and /search", () => {
  let dir: string;
  let indexer: WorkspaceIndexer;
  let prevHome: string | undefined;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "qdev-slash-"));
    mkdirSync(join(dir, ".qdevbot/workspace/agents"), { recursive: true });
    writeFileSync(join(dir, ".qdevbot/workspace/SOUL.md"), "# SOUL\nThe planner role designs measurements.");
    writeFileSync(join(dir, ".qdevbot/workspace/agents/scout.md"), "---\nrole: scout\n---\n# Scout\nThe scout role explores.");
    prevHome = process.env.HOME;
    process.env.HOME = dir;  // so getWorkspaceDir returns this path
    indexer = new WorkspaceIndexer(join(dir, ".qdevbot/workspace"));
    indexer.reindex();
  });

  afterEach(() => {
    indexer.close();
    if (prevHome !== undefined) {
      process.env.HOME = prevHome;
    } else {
      delete process.env.HOME;
    }
    rmSync(dir, { recursive: true, force: true });
  });

  it("registers /index and /search in SLASH_COMMANDS", () => {
    const names = SLASH_COMMANDS.map((c) => c.name);
    expect(names).toContain("/index");
    expect(names).toContain("/search");
  });

  it("formatIndexText() defaults to status", () => {
    const out = formatIndexText(indexer);
    expect(out).toContain("Workspace Index");
    expect(out).toContain("**Files:**");
    expect(out).toContain("**Sections:**");
    expect(out).toContain("**Last reindex:**");
  });

  it("formatIndexText('rebuild') rebuilds and reports", () => {
    const out = formatIndexText(indexer, "rebuild");
    expect(out).toMatch(/Rebuilt index: \d+ files, \d+ sections in \d+ms/);
  });

  it("formatIndexText() with unknown subcommand notes it then shows status", () => {
    const out = formatIndexText(indexer, "foo");
    expect(out).toContain("Unknown subcommand 'foo'");
    expect(out).toContain("Workspace Index");
  });

  it("formatSearchText('') returns usage hint", () => {
    const out = formatSearchText(indexer, "");
    expect(out).toContain("Usage:");
    expect(out).toContain("/search <query>");
  });

  it("formatSearchText(query) returns markdown with hits", () => {
    const out = formatSearchText(indexer, "planner");
    expect(out).toContain("## Search: planner");
    expect(out.toLowerCase()).toContain("planner");
  });

  it("formatSearchText(query) returns 'No matches' when empty", () => {
    const out = formatSearchText(indexer, "zzz-nonexistent-zzz");
    expect(out).toContain("No matches for: zzz-nonexistent-zzz");
  });

  it("formatSearchText converts <mark> to **bold**", () => {
    const out = formatSearchText(indexer, "planner");
    expect(out).not.toContain("<mark>");
    expect(out).not.toContain("</mark>");
  });
});
