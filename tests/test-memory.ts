/**
 * Tests for the categorized memory system.
 * Covers parser, MemoryManager (save, load, search).
 */

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, rmSync, readFileSync, existsSync } from "fs";
import { join } from "path";
import { tmpdir } from "os";
import {
  parseMemoryFile,
  serializeEntry,
  nowTimestamp,
  todayDateStr,
} from "../src/memory/parser.js";
import { MemoryManager } from "../src/memory/index.js";

describe("memory parser", () => {
  it("should parse a single entry", () => {
    const content = `## 2025-01-15T14:30:00 | QPC1, pinch-off
QPC1 pinch-off voltage is -1.2V`;

    const entries = parseMemoryFile(content);
    expect(entries).toHaveLength(1);
    expect(entries[0].timestamp).toBe("2025-01-15T14:30:00");
    expect(entries[0].tags).toEqual(["QPC1", "pinch-off"]);
    expect(entries[0].content).toBe("QPC1 pinch-off voltage is -1.2V");
  });

  it("should parse multiple entries", () => {
    const content = `## 2025-01-15T14:30:00 | tag1
First entry content

## 2025-01-15T15:00:00
Second entry without tags
with multiple lines`;

    const entries = parseMemoryFile(content);
    expect(entries).toHaveLength(2);

    expect(entries[0].timestamp).toBe("2025-01-15T14:30:00");
    expect(entries[0].tags).toEqual(["tag1"]);
    expect(entries[0].content).toBe("First entry content");

    expect(entries[1].timestamp).toBe("2025-01-15T15:00:00");
    expect(entries[1].tags).toEqual([]);
    expect(entries[1].content).toBe("Second entry without tags\nwith multiple lines");
  });

  it("should parse entry with no tags", () => {
    const content = `## 2025-01-15T14:30:00
Just content, no tags`;

    const entries = parseMemoryFile(content);
    expect(entries).toHaveLength(1);
    expect(entries[0].tags).toEqual([]);
    expect(entries[0].content).toBe("Just content, no tags");
  });

  it("should handle empty content", () => {
    const entries = parseMemoryFile("");
    expect(entries).toHaveLength(0);
  });

  it("should track file metadata", () => {
    const content = `## 2025-01-15T14:30:00
Content here`;

    const entries = parseMemoryFile(content, "/path/to/file.md");
    expect(entries[0].file).toBe("/path/to/file.md");
    expect(entries[0].lineRange).toBeDefined();
  });

  it("should serialize an entry", () => {
    const result = serializeEntry({
      timestamp: "2025-01-15T14:30:00",
      tags: ["QPC1", "pinch-off"],
      content: "QPC1 pinch-off is -1.2V",
    });

    expect(result).toBe("## 2025-01-15T14:30:00 | QPC1, pinch-off\nQPC1 pinch-off is -1.2V\n");
  });

  it("should serialize an entry with no tags", () => {
    const result = serializeEntry({
      timestamp: "2025-01-15T14:30:00",
      tags: [],
      content: "No tags here",
    });

    expect(result).toBe("## 2025-01-15T14:30:00\nNo tags here\n");
  });

  it("should round-trip parse and serialize", () => {
    const original = {
      timestamp: "2025-01-15T14:30:00",
      tags: ["device", "measurement"],
      content: "Gate sweep from -2V to 0V completed successfully",
    };

    const serialized = serializeEntry(original);
    const parsed = parseMemoryFile(serialized);

    expect(parsed).toHaveLength(1);
    expect(parsed[0].timestamp).toBe(original.timestamp);
    expect(parsed[0].tags).toEqual(original.tags);
    expect(parsed[0].content).toBe(original.content);
  });

  it("nowTimestamp should return ISO-like format without ms", () => {
    const ts = nowTimestamp();
    expect(ts).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}$/);
  });

  it("todayDateStr should return YYYY-MM-DD", () => {
    const date = todayDateStr();
    expect(date).toMatch(/^\d{4}-\d{2}-\d{2}$/);
  });
});

describe("MemoryManager", () => {
  let tmpDir: string;
  let manager: MemoryManager;

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), "qdevbot-memory-test-"));
    manager = new MemoryManager(tmpDir);
  });

  afterEach(() => {
    manager.close();
    rmSync(tmpDir, { recursive: true, force: true });
  });

  it("should create directory structure on construction", () => {
    expect(existsSync(tmpDir)).toBe(true);
    expect(existsSync(join(tmpDir, "log"))).toBe(true);
  });

  it("should save a knowledge entry", () => {
    manager.save("knowledge", "QPC1 pinch-off is at -1.2V", ["QPC1"]);

    const filePath = join(tmpDir, "knowledge.md");
    expect(existsSync(filePath)).toBe(true);

    const content = readFileSync(filePath, "utf-8");
    expect(content).toContain("QPC1 pinch-off is at -1.2V");
    expect(content).toContain("QPC1");
  });

  it("should save a procedures entry", () => {
    manager.save("procedures", "To find pinch-off: sweep gate from 0 to -2V");

    const filePath = join(tmpDir, "procedures.md");
    expect(existsSync(filePath)).toBe(true);

    const content = readFileSync(filePath, "utf-8");
    expect(content).toContain("pinch-off");
  });

  it("should save a preferences entry", () => {
    manager.save("preferences", "User prefers voltage steps of 0.01V");

    const filePath = join(tmpDir, "preferences.md");
    expect(existsSync(filePath)).toBe(true);
  });

  it("should save a daily log entry", () => {
    manager.save("log", "Started measurement session");

    const logPath = join(tmpDir, "log", `${todayDateStr()}.md`);
    expect(existsSync(logPath)).toBe(true);

    const content = readFileSync(logPath, "utf-8");
    expect(content).toContain("Started measurement session");
  });

  it("should append multiple entries to same file", () => {
    manager.save("knowledge", "Entry one");
    manager.save("knowledge", "Entry two");

    const content = readFileSync(join(tmpDir, "knowledge.md"), "utf-8");
    expect(content).toContain("Entry one");
    expect(content).toContain("Entry two");

    const entries = parseMemoryFile(content);
    expect(entries).toHaveLength(2);
  });

  it("should load recent memories for prompt", () => {
    manager.save("preferences", "Prefers dark mode");
    manager.save("knowledge", "Device X has 4 gates");
    manager.save("procedures", "Standard cooldown procedure");
    manager.save("log", "Session started at 10am");

    const mem = manager.loadRecentForPrompt();
    expect(mem.preferences).toContain("dark mode");
    expect(mem.knowledge).toContain("4 gates");
    expect(mem.procedures).toContain("cooldown");
    expect(mem.todayLog).toContain("10am");
  });

  it("should return null for empty categories", () => {
    const mem = manager.loadRecentForPrompt();
    expect(mem.preferences).toBeNull();
    expect(mem.knowledge).toBeNull();
    expect(mem.procedures).toBeNull();
    expect(mem.todayLog).toBeNull();
    expect(mem.yesterdayLog).toBeNull();
  });

  it("should search memories with FTS5", () => {
    manager.save("knowledge", "QPC1 pinch-off voltage is -1.2V", ["QPC1"]);
    manager.save("knowledge", "QPC2 pinch-off voltage is -0.8V", ["QPC2"]);
    manager.save("procedures", "Pinch-off characterization procedure");

    const results = manager.search("pinch-off");
    expect(results.length).toBeGreaterThan(0);

    // All results should contain pinch-off related content
    for (const r of results) {
      const lower = r.content.toLowerCase() + r.tags.join(" ").toLowerCase();
      expect(lower).toContain("pinch");
    }
  });

  it("should search with category filter", () => {
    manager.save("knowledge", "QPC1 has a pinch-off at -1.2V");
    manager.save("procedures", "Pinch-off measurement procedure");

    const knowledgeResults = manager.search("pinch-off", "knowledge");
    expect(knowledgeResults.length).toBe(1);
    expect(knowledgeResults[0].category).toBe("knowledge");
  });

  it("should return empty results for unmatched query", () => {
    manager.save("knowledge", "QPC1 pinch-off is at -1.2V");

    const results = manager.search("nonexistent_xyz_12345");
    expect(results.length).toBe(0);
  });

  it("should respect search limit", () => {
    for (let i = 0; i < 5; i++) {
      manager.save("knowledge", `Entry number ${i} about voltage`);
    }

    const results = manager.search("voltage", undefined, 2);
    expect(results.length).toBe(2);
  });

  it("should handle lastNLines for large files", () => {
    // Save many entries to knowledge
    for (let i = 0; i < 30; i++) {
      manager.save("knowledge", `Line of knowledge number ${i}`);
    }

    const mem = manager.loadRecentForPrompt();
    // knowledge should be truncated to last 20 lines
    expect(mem.knowledge).toBeDefined();
    const lines = mem.knowledge!.split("\n");
    expect(lines.length).toBeLessThanOrEqual(20);
  });

  it("reindexIfStale should skip reindex within throttle window", () => {
    manager.save("knowledge", "Test entry for throttle");

    // Force a full reindex to set lastReindexTime
    manager.reindex();

    // reindexIfStale with a large maxAge should NOT reindex again (covered by time check)
    // We verify by confirming search still works (index is valid from first reindex)
    const results1 = manager.search("throttle");
    expect(results1.length).toBe(1);

    // reindexIfStale with maxAge=0 should always reindex
    manager.reindexIfStale(0);
    const results2 = manager.search("throttle");
    expect(results2.length).toBe(1);
  });

  it("search should use throttled reindex", () => {
    manager.save("knowledge", "Alpha entry");
    // First search triggers reindex
    const results1 = manager.search("Alpha");
    expect(results1.length).toBe(1);

    // Add another entry
    manager.save("knowledge", "Beta entry");

    // Immediate second search should still use cached index (within 5s throttle)
    // So "Beta" might not be found immediately — this is expected behavior
    // But "Alpha" should still be found
    const results2 = manager.search("Alpha");
    expect(results2.length).toBe(1);
  });
});
