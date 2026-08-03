/**
 * MemoryManager — categorized memory system for qdevBot.
 *
 * Four categories stored as markdown files in ~/.qdevbot/workspace/memory/:
 *   knowledge.md   — factual (device params, results, configs)
 *   procedures.md  — experiential (workflows, recipes, how-tos)
 *   preferences.md — user habits (settings, conventions)
 *   log/YYYY-MM-DD.md — daily episodic observations
 *
 * Search uses SQLite FTS5 (better-sqlite3).
 */

import { readFileSync, writeFileSync, existsSync, mkdirSync, readdirSync, statSync } from "fs";
import { join } from "path";
import { createRequire } from "module";
import {
  type MemoryEntry,
  type MemoryCategory,
  parseMemoryFile,
  serializeEntry,
  nowTimestamp,
  categoryToPath,
  todayDateStr,
  yesterdayDateStr,
} from "./parser.js";

// Use createRequire for native CJS module (better-sqlite3)
const require = createRequire(import.meta.url);

export interface CategorizedMemory {
  preferences: string | null;
  knowledge: string | null;
  procedures: string | null;
  todayLog: string | null;
  yesterdayLog: string | null;
}

export interface SearchResult {
  file: string;
  category: string;
  timestamp: string;
  tags: string[];
  content: string;
  rank?: number;
}

export interface MemoryStatus {
  categories: MemoryCategory[];
  updatedAt?: string;
}

type BetterSqlite3Database = {
  exec(sql: string): void;
  prepare(sql: string): {
    run(...params: unknown[]): unknown;
    all(...params: unknown[]): unknown[];
  };
  transaction<T extends (...args: any[]) => void>(fn: T): T;
  close(): void;
};

type BetterSqlite3Constructor = new (path: string) => BetterSqlite3Database;

export class MemoryManager {
  private memoryDir: string;
  private db: BetterSqlite3Database | null = null;
  private lastReindexTime: number = 0;

  constructor(memoryDir: string) {
    this.memoryDir = memoryDir;
    this.ensureDirs();
  }

  /**
   * Save a memory entry by appending to the appropriate category file.
   */
  save(category: MemoryCategory, content: string, tags: string[] = []): string {
    const filePath = categoryToPath(category, this.memoryDir);
    // Ensure parent directory exists (for log/)
    const dir = filePath.substring(0, filePath.lastIndexOf("/"));
    if (!existsSync(dir)) {
      mkdirSync(dir, { recursive: true });
    }

    const entry = serializeEntry({
      timestamp: nowTimestamp(),
      tags,
      content,
    });

    // Append to file (create if needed)
    const existing = existsSync(filePath)
      ? readFileSync(filePath, "utf-8")
      : "";
    const separator = existing && !existing.endsWith("\n") ? "\n\n" : existing ? "\n" : "";
    writeFileSync(filePath, existing + separator + entry, "utf-8");

    return filePath;
  }

  /**
   * Load recent memories for inclusion in the system prompt.
   *
   * - preferences.md: all content (small file)
   * - knowledge.md: last 20 lines
   * - procedures.md: last 20 lines
   * - today + yesterday daily logs
   */
  loadRecentForPrompt(): CategorizedMemory {
    return {
      preferences: this.readFileOrNull("preferences.md"),
      knowledge: this.lastNLines("knowledge.md", 20),
      procedures: this.lastNLines("procedures.md", 20),
      todayLog: this.readFileOrNull(`log/${todayDateStr()}.md`),
      yesterdayLog: this.readFileOrNull(`log/${yesterdayDateStr()}.md`),
    };
  }

  /**
   * Reindex only if the last reindex was more than maxAgeMs ago.
   * Used by auto-recall to avoid redundant reindexing on every LLM turn.
   */
  reindexIfStale(maxAgeMs: number = 5000): void {
    const now = Date.now();
    if (now - this.lastReindexTime >= maxAgeMs) {
      this.reindex();
    }
  }

  /**
   * Rebuild FTS5 index from all markdown files in memory directory.
   */
  reindex(): void {
    const db = this.getDb();

    db.exec("DELETE FROM memory_fts");

    const insert = db.prepare(
      "INSERT INTO memory_fts (file, category, timestamp, tags, content) VALUES (?, ?, ?, ?, ?)"
    );

    const insertAll = db.transaction((entries: Array<{
      file: string; category: string; timestamp: string; tags: string; content: string;
    }>) => {
      for (const e of entries) {
        insert.run(e.file, e.category, e.timestamp, e.tags, e.content);
      }
    });

    const allEntries: Array<{
      file: string; category: string; timestamp: string; tags: string; content: string;
    }> = [];

    // Index category files
    for (const cat of ["knowledge", "procedures", "preferences"] as const) {
      const filePath = join(this.memoryDir, `${cat}.md`);
      if (existsSync(filePath)) {
        const content = readFileSync(filePath, "utf-8");
        const entries = parseMemoryFile(content, filePath);
        for (const entry of entries) {
          allEntries.push({
            file: `${cat}.md`,
            category: cat,
            timestamp: entry.timestamp,
            tags: entry.tags.join(", "),
            content: entry.content,
          });
        }
      }
    }

    // Index daily log files
    const logDir = join(this.memoryDir, "log");
    if (existsSync(logDir)) {
      for (const name of readdirSync(logDir)) {
        if (!name.endsWith(".md")) continue;
        const filePath = join(logDir, name);
        const content = readFileSync(filePath, "utf-8");
        const entries = parseMemoryFile(content, filePath);
        for (const entry of entries) {
          allEntries.push({
            file: `log/${name}`,
            category: "log",
            timestamp: entry.timestamp,
            tags: entry.tags.join(", "),
            content: entry.content,
          });
        }
      }
    }

    insertAll(allEntries);
    this.lastReindexTime = Date.now();
  }

  /**
   * Search memories using FTS5 full-text search.
   */
  search(query: string, category?: MemoryCategory, limit: number = 10): SearchResult[] {
    const db = this.getDb();

    // Rebuild index before searching (throttled to avoid redundant work)
    this.reindexIfStale();

    let sql: string;
    const params: unknown[] = [];

    if (category) {
      sql =
        "SELECT file, category, timestamp, tags, content, rank " +
        "FROM memory_fts WHERE memory_fts MATCH ? AND category = ? " +
        "ORDER BY rank LIMIT ?";
      params.push(query, category, limit);
    } else {
      sql =
        "SELECT file, category, timestamp, tags, content, rank " +
        "FROM memory_fts WHERE memory_fts MATCH ? " +
        "ORDER BY rank LIMIT ?";
      params.push(query, limit);
    }

    try {
      const rows = db.prepare(sql).all(...params) as Array<{
        file: string;
        category: string;
        timestamp: string;
        tags: string;
        content: string;
        rank: number;
      }>;

      return rows.map((r) => ({
        file: r.file,
        category: r.category,
        timestamp: r.timestamp,
        tags: r.tags ? r.tags.split(", ").filter(Boolean) : [],
        content: r.content,
        rank: r.rank,
      }));
    } catch {
      // If the query is not valid FTS5 syntax, fall back to simple LIKE search
      return this.fallbackSearch(query, category, limit);
    }
  }

  /**
   * Close the database connection.
   */
  close(): void {
    if (this.db) {
      this.db.close();
      this.db = null;
    }
  }

  /** Filesystem-backed status used by CLI/Desktop state projections. */
  status(): MemoryStatus {
    const categories: MemoryCategory[] = [];
    const mtimes: number[] = [];
    for (const category of ["preferences", "knowledge", "procedures"] as const) {
      const path = join(this.memoryDir, `${category}.md`);
      if (!existsSync(path)) continue;
      categories.push(category);
      mtimes.push(statSync(path).mtimeMs);
    }
    const logDir = join(this.memoryDir, "log");
    const logs = existsSync(logDir)
      ? readdirSync(logDir).filter((name) => name.endsWith(".md"))
      : [];
    if (logs.length > 0) {
      categories.push("log");
      for (const name of logs) mtimes.push(statSync(join(logDir, name)).mtimeMs);
    }
    const latest = mtimes.length > 0 ? Math.max(...mtimes) : undefined;
    return {
      categories,
      updatedAt: latest === undefined ? undefined : new Date(latest).toISOString(),
    };
  }

  // --- Private helpers ---

  private ensureDirs(): void {
    if (!existsSync(this.memoryDir)) {
      mkdirSync(this.memoryDir, { recursive: true });
    }
    const logDir = join(this.memoryDir, "log");
    if (!existsSync(logDir)) {
      mkdirSync(logDir, { recursive: true });
    }
  }

  private getDb(): BetterSqlite3Database {
    if (!this.db) {
      const Database = require("better-sqlite3") as BetterSqlite3Constructor;
      const dbPath = join(this.memoryDir, "index.sqlite");
      this.db = new Database(dbPath);

      // Create FTS5 virtual table if it doesn't exist
      this.db.exec(`
        CREATE VIRTUAL TABLE IF NOT EXISTS memory_fts USING fts5(
          file,
          category,
          timestamp,
          tags,
          content,
          tokenize='porter unicode61'
        )
      `);
    }
    return this.db;
  }

  private readFileOrNull(relPath: string): string | null {
    const filePath = join(this.memoryDir, relPath);
    if (existsSync(filePath)) {
      const content = readFileSync(filePath, "utf-8").trim();
      return content || null;
    }
    return null;
  }

  private lastNLines(relPath: string, n: number): string | null {
    const filePath = join(this.memoryDir, relPath);
    if (!existsSync(filePath)) return null;
    const content = readFileSync(filePath, "utf-8").trim();
    if (!content) return null;
    const lines = content.split("\n");
    if (lines.length <= n) return content;
    return lines.slice(-n).join("\n");
  }

  private fallbackSearch(query: string, category?: MemoryCategory, limit: number = 10): SearchResult[] {
    const results: SearchResult[] = [];
    const queryLower = query.toLowerCase();

    const searchFile = (relPath: string, cat: string) => {
      const filePath = join(this.memoryDir, relPath);
      if (!existsSync(filePath)) return;
      const content = readFileSync(filePath, "utf-8");
      const entries = parseMemoryFile(content, filePath);
      for (const entry of entries) {
        if (entry.content.toLowerCase().includes(queryLower) ||
            entry.tags.some(t => t.toLowerCase().includes(queryLower))) {
          results.push({
            file: relPath,
            category: cat,
            timestamp: entry.timestamp,
            tags: entry.tags,
            content: entry.content,
          });
        }
      }
    };

    if (!category || category !== "log") {
      for (const cat of ["knowledge", "procedures", "preferences"] as const) {
        if (category && category !== cat) continue;
        searchFile(`${cat}.md`, cat);
      }
    }

    if (!category || category === "log") {
      const logDir = join(this.memoryDir, "log");
      if (existsSync(logDir)) {
        for (const name of readdirSync(logDir)) {
          if (name.endsWith(".md")) {
            searchFile(`log/${name}`, "log");
          }
        }
      }
    }

    return results.slice(0, limit);
  }
}

export { type MemoryEntry, type MemoryCategory } from "./parser.js";
export { parseMemoryFile, serializeEntry } from "./parser.js";
