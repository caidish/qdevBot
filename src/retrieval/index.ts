/**
 * WorkspaceIndexer — FTS5-backed search over ~/.qdevbot/workspace/ knowledge files.
 *
 * Mirrors the MemoryManager pattern: lazy SQLite handle via createRequire,
 * porter+unicode61 tokenizer, BM25 ranking, LIKE fallback on FTS syntax error.
 *
 * Key differences from MemoryManager:
 *   - Per-file mtime tracking (not blanket throttle): only reindex changed files.
 *   - Section-level rows (one per markdown heading) via splitMarkdownSections.
 *   - Workspace, not memory: scope is determined by enumerateScope().
 */

import { existsSync, statSync } from "node:fs";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { createRequire } from "node:module";
import { enumerateScope } from "./scope.js";
import { splitMarkdownSections } from "./parser.js";
import type { TraceEmitter } from "../telemetry/trace.js";

const require = createRequire(import.meta.url);

export interface WorkspaceSearchResult {
  filePath: string;
  heading: string;
  headingPath: string;
  startLine: number;
  snippet: string;
  matchedTerms: string[];
  rank: number;
}

export interface WorkspaceIndexerStatus {
  filesIndexed: number;
  sectionsIndexed: number;
  lastReindexAt: number | null;
}

type BetterSqlite3Database = {
  exec(sql: string): void;
  prepare(sql: string): {
    run(...params: unknown[]): unknown;
    all(...params: unknown[]): unknown[];
    get(...params: unknown[]): unknown;
  };
  transaction<T extends (...args: any[]) => unknown>(fn: T): T;
  close(): void;
};

type BetterSqlite3Constructor = new (path: string) => BetterSqlite3Database;

// U+0001 START OF HEADING — cannot appear in markdown text, used as highlight delimiter
const HIGHLIGHT = "";

export class WorkspaceIndexer {
  private workspaceDir: string;
  private db: BetterSqlite3Database | null = null;
  private trace?: TraceEmitter;

  constructor(workspaceDir: string, trace?: TraceEmitter) {
    if (!existsSync(workspaceDir)) {
      throw new Error(`Workspace directory not found: ${workspaceDir}`);
    }
    this.workspaceDir = workspaceDir;
    this.trace = trace;
  }

  reindex(): { filesIndexed: number; sectionsIndexed: number } {
    const t0 = Date.now();
    const db = this.getDb();

    let sections = 0;
    const files = enumerateScope(this.workspaceDir);
    const tx = db.transaction((scope: typeof files) => {
      db.exec("DELETE FROM workspace_fts; DELETE FROM file_meta;");
      for (const f of scope) {
        sections += this.indexFile(db, f.absPath, f.relPath);
      }
    });
    tx(files);

    this.setLastReindex(db, Date.now());
    if (this.trace) {
      this.trace.recordWorkspaceReindex({
        files_changed: files.length,
        sections_total: sections,
        latency_ms: Date.now() - t0,
      });
    }
    return { filesIndexed: files.length, sectionsIndexed: sections };
  }

  reindexIfStale(): { filesChanged: number } {
    const t0 = Date.now();
    const db = this.getDb();
    const files = enumerateScope(this.workspaceDir);
    const presentRel = new Set(files.map((f) => f.relPath));

    let changed = 0;

    // Step 1: reindex changed/new files
    const reindexFile = db.transaction((absPath: string, relPath: string) => {
      db.prepare("DELETE FROM workspace_fts WHERE file_path = ?").run(relPath);
      this.indexFile(db, absPath, relPath);
    });

    for (const f of files) {
      let mtimeMs: number;
      try {
        mtimeMs = statSync(f.absPath).mtimeMs;
      } catch {
        continue;
      }
      const row = db.prepare("SELECT mtime_ms FROM file_meta WHERE file_path = ?").get(f.relPath) as { mtime_ms?: number } | undefined;
      if (row && typeof row.mtime_ms === "number" && mtimeMs <= row.mtime_ms) continue;
      reindexFile(f.absPath, f.relPath);
      changed++;
    }

    // Step 2: drop rows for files that disappeared
    const allMeta = db.prepare("SELECT file_path FROM file_meta").all() as Array<{ file_path: string }>;
    for (const m of allMeta) {
      if (!presentRel.has(m.file_path)) {
        db.prepare("DELETE FROM workspace_fts WHERE file_path = ?").run(m.file_path);
        db.prepare("DELETE FROM file_meta WHERE file_path = ?").run(m.file_path);
        changed++;
      }
    }

    if (changed > 0) {
      const sectionsTotal = (db.prepare("SELECT COUNT(*) AS c FROM workspace_fts").get() as { c: number }).c;
      this.setLastReindex(db, Date.now());
      if (this.trace) {
        this.trace.recordWorkspaceReindex({
          files_changed: changed,
          sections_total: sectionsTotal,
          latency_ms: Date.now() - t0,
        });
      }
    }
    return { filesChanged: changed };
  }

  search(query: string, limit: number = 5): WorkspaceSearchResult[] {
    const t0 = Date.now();
    const db = this.getDb();
    this.reindexIfStale();

    let rows: Array<{
      file_path: string; heading: string; heading_path: string;
      start_line: number; snippet: string; hl: string; rank: number;
    }>;
    try {
      rows = db.prepare(
        `SELECT file_path, heading, heading_path, start_line,
                snippet(workspace_fts, 4, '<mark>', '</mark>', '…', 30) AS snippet,
                highlight(workspace_fts, 4, ?, ?) AS hl,
                rank
         FROM workspace_fts
         WHERE workspace_fts MATCH ?
         ORDER BY rank
         LIMIT ?`
      ).all(HIGHLIGHT, HIGHLIGHT, query, limit) as typeof rows;
    } catch (err) {
      console.warn(`[retrieval] FTS5 syntax error, falling back to LIKE: ${(err as Error).message}`);
      rows = this.fallbackLike(db, query, limit);
    }

    const results = rows.map((r) => ({
      filePath: r.file_path,
      heading: r.heading,
      headingPath: r.heading_path,
      startLine: r.start_line,
      snippet: r.snippet,
      matchedTerms: extractMatchedTerms(r.hl),
      rank: r.rank,
    }));

    if (this.trace) {
      this.trace.recordSemSearch({
        query,
        results: results.length,
        latency_ms: Date.now() - t0,
      });
    }
    return results;
  }

  status(): WorkspaceIndexerStatus {
    const db = this.getDb();
    const files = (db.prepare("SELECT COUNT(*) AS c FROM file_meta").get() as { c: number }).c;
    const sections = (db.prepare("SELECT COUNT(*) AS c FROM workspace_fts").get() as { c: number }).c;
    const last = db.prepare("SELECT value FROM index_meta WHERE key = 'last_reindex_at'").get() as { value?: string } | undefined;
    return {
      filesIndexed: files,
      sectionsIndexed: sections,
      lastReindexAt: last?.value ? parseInt(last.value, 10) : null,
    };
  }

  close(): void {
    if (this.db) {
      this.db.close();
      this.db = null;
    }
  }

  // --- Private helpers ---

  private indexFile(db: BetterSqlite3Database, absPath: string, relPath: string): number {
    let body: string;
    let mtimeMs: number;
    try {
      body = readFileSync(absPath, "utf-8");
      mtimeMs = statSync(absPath).mtimeMs;
    } catch {
      return 0;
    }
    const sections = splitMarkdownSections(body, relPath);
    const insert = db.prepare(
      "INSERT INTO workspace_fts (file_path, heading, heading_path, start_line, content) VALUES (?, ?, ?, ?, ?)",
    );
    for (const s of sections) {
      insert.run(s.filePath, s.heading, s.headingPath, s.startLine, s.content);
    }
    db.prepare(
      "INSERT OR REPLACE INTO file_meta (file_path, mtime_ms, section_count) VALUES (?, ?, ?)",
    ).run(relPath, mtimeMs, sections.length);
    return sections.length;
  }

  private fallbackLike(db: BetterSqlite3Database, query: string, limit: number): Array<{
    file_path: string; heading: string; heading_path: string;
    start_line: number; snippet: string; hl: string; rank: number;
  }> {
    // Escape LIKE metachars (\, %, _) so user queries like "100%" or "_test"
    // are matched literally, not as wildcards.
    const escaped = query.replace(/[\\%_]/g, "\\$&");
    const rows = db.prepare(
      `SELECT file_path, heading, heading_path, start_line,
              substr(content, 1, 200) AS snippet,
              '' AS hl,
              0 AS rank
       FROM workspace_fts
       WHERE content LIKE ? ESCAPE '\\'
       LIMIT ?`,
    ).all(`%${escaped}%`, limit) as Array<{
      file_path: string; heading: string; heading_path: string;
      start_line: number; snippet: string; hl: string; rank: number;
    }>;
    return rows;
  }

  private setLastReindex(db: BetterSqlite3Database, epoch: number): void {
    db.prepare(
      "INSERT OR REPLACE INTO index_meta (key, value) VALUES ('last_reindex_at', ?)",
    ).run(String(epoch));
  }

  private getDb(): BetterSqlite3Database {
    if (!this.db) {
      const Database = require("better-sqlite3") as BetterSqlite3Constructor;
      const dbPath = join(this.workspaceDir, "index.sqlite");
      this.db = new Database(dbPath);
      this.db.exec(`
        PRAGMA journal_mode = WAL;
        CREATE VIRTUAL TABLE IF NOT EXISTS workspace_fts USING fts5(
          file_path UNINDEXED,
          heading UNINDEXED,
          heading_path UNINDEXED,
          start_line UNINDEXED,
          content,
          tokenize = 'porter unicode61'
        );
        CREATE TABLE IF NOT EXISTS file_meta (
          file_path TEXT PRIMARY KEY,
          mtime_ms INTEGER NOT NULL,
          section_count INTEGER NOT NULL
        );
        CREATE TABLE IF NOT EXISTS index_meta (
          key TEXT PRIMARY KEY,
          value TEXT NOT NULL
        );
      `);
    }
    return this.db;
  }
}

function extractMatchedTerms(hl: string): string[] {
  if (!hl) return [];
  const parts = hl.split(HIGHLIGHT);
  const terms = new Set<string>();
  for (let i = 1; i < parts.length; i += 2) {
    const term = parts[i].toLowerCase().trim();
    if (term) terms.add(term);
  }
  return Array.from(terms).sort();
}
