import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, utimesSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WorkspaceIndexer } from "../src/retrieval/index.js";

describe("WorkspaceIndexer", () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "qdev-indexer-"));
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  function touch(rel: string, body: string): void {
    const abs = join(dir, rel);
    mkdirSync(join(abs, ".."), { recursive: true });
    writeFileSync(abs, body, "utf8");
  }

  it("reindex() populates FTS over all scope files", () => {
    touch("SOUL.md", "# Welcome\nThe purpose of qdevBot is to measure quantum devices.");
    touch("agents/scout.md", "---\nrole: scout\n---\n# Scout\nThe scout role explores instruments.");
    const idx = new WorkspaceIndexer(dir);
    const r = idx.reindex();
    expect(r.filesIndexed).toBe(2);
    expect(r.sectionsIndexed).toBeGreaterThanOrEqual(2);
    const status = idx.status();
    expect(status.filesIndexed).toBe(2);
    expect(status.lastReindexAt).toBeGreaterThan(0);
    idx.close();
  });

  it("search() returns ranked results with snippet and matched terms", () => {
    touch("WORKFLOW.md", "# Phase 1\nUse the planner role for strategic plans.\n# Phase 2\nExecute measurements.");
    touch("AGENTS.md", "# Roles\nScout, planner, worker, analyst.");
    const idx = new WorkspaceIndexer(dir);
    idx.reindex();
    const results = idx.search("planner", 5);
    expect(results.length).toBeGreaterThan(0);
    expect(results[0].filePath).toMatch(/\.md$/);
    expect(results[0].matchedTerms).toContain("planner");
    expect(results[0].snippet.length).toBeGreaterThan(0);
    idx.close();
  });

  it("reindexIfStale() only reindexes changed files", () => {
    touch("A.md", "# A\nalpha content here");
    touch("B.md", "# B\nbeta content here");
    const idx = new WorkspaceIndexer(dir);
    idx.reindex();

    // No changes → reindexIfStale should report 0
    const r1 = idx.reindexIfStale();
    expect(r1.filesChanged).toBe(0);

    // Touch A.md with a future mtime
    const future = Date.now() / 1000 + 10;
    utimesSync(join(dir, "A.md"), future, future);
    writeFileSync(join(dir, "A.md"), "# A\nalpha modified");
    utimesSync(join(dir, "A.md"), future, future);

    const r2 = idx.reindexIfStale();
    expect(r2.filesChanged).toBe(1);
    const results = idx.search("modified", 5);
    expect(results.some((r) => r.filePath === "A.md")).toBe(true);
    idx.close();
  });

  it("reindexIfStale() removes rows for deleted files", () => {
    touch("A.md", "# A\nunique-sentinel-zzx");
    touch("B.md", "# B\nbeta content");
    const idx = new WorkspaceIndexer(dir);
    idx.reindex();
    expect(idx.search("unique-sentinel-zzx", 5)).toHaveLength(1);

    unlinkSync(join(dir, "A.md"));
    const r = idx.reindexIfStale();
    expect(r.filesChanged).toBeGreaterThanOrEqual(1);
    expect(idx.search("unique-sentinel-zzx", 5)).toHaveLength(0);
    idx.close();
  });

  it("falls back to LIKE search on FTS5 syntax error", () => {
    touch("SOUL.md", "# Soul\nsome text with quote: foo:bar\nand more");
    const idx = new WorkspaceIndexer(dir);
    idx.reindex();
    // ":" is not a valid FTS5 token in this position
    const results = idx.search("foo:bar(", 5);
    // Should not throw; either returns LIKE matches or empty array
    expect(Array.isArray(results)).toBe(true);
    idx.close();
  });

  it("LIKE fallback escapes %% and _ in user queries", () => {
    // Wildcard-bait fixture: contains "100" and "(" separately but never literal "100%(" .
    // Without escape: pattern %100%(% would match (% acts as wildcard between 100 and ()
    // With escape:    pattern %100\%(% would NOT match (literal % required between 100 and ()
    touch("C.md", "# C\nvalue 100 then computed ( open paren no percent between");
    touch("D.md", "# D\nshould-not-match content with neither special char");
    const idx = new WorkspaceIndexer(dir);
    idx.reindex();
    // "(" is invalid FTS5 syntax, forcing the LIKE fallback path.
    const results = idx.search("100%(", 5);
    // C.md must NOT appear: that would mean % is acting as a wildcard between 100 and (.
    expect(results.every((r) => r.filePath !== "C.md")).toBe(true);
    expect(results.every((r) => r.filePath !== "D.md")).toBe(true);
    idx.close();
  });

  it("close() releases the database handle", () => {
    const idx = new WorkspaceIndexer(dir);
    idx.reindex();
    idx.close();
    // Should not throw on second close
    idx.close();
  });

  it("status() returns zeroes for an empty index", () => {
    const idx = new WorkspaceIndexer(dir);
    const status = idx.status();
    expect(status.filesIndexed).toBe(0);
    expect(status.sectionsIndexed).toBe(0);
    expect(status.lastReindexAt).toBeNull();
    idx.close();
  });

  it("constructor throws when workspaceDir does not exist", () => {
    const missing = join(dir, "nope");
    expect(() => new WorkspaceIndexer(missing)).toThrow();
  });

  it("emits workspace_reindex telemetry when trace provided", () => {
    touch("A.md", "# A\nalpha");
    const events: any[] = [];
    const trace = { recordWorkspaceReindex: (info: any) => events.push(info), recordSemSearch: () => {} } as any;
    const idx = new WorkspaceIndexer(dir, trace);
    idx.reindex();
    expect(events.length).toBe(1);
    expect(events[0].sections_total).toBeGreaterThan(0);
    idx.close();
  });

  it("emits sem_search telemetry when trace provided", () => {
    touch("A.md", "# A\npinch-off voltage");
    const events: any[] = [];
    const trace = { recordSemSearch: (info: any) => events.push(info), recordWorkspaceReindex: () => {} } as any;
    const idx = new WorkspaceIndexer(dir, trace);
    idx.reindex();
    idx.search("pinch", 5);
    expect(events.length).toBe(1);
    expect(events[0].query).toBe("pinch");
    idx.close();
  });
});
