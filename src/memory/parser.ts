/**
 * Memory entry parser/serializer.
 *
 * Entry format in markdown files:
 *   ## 2025-01-15T14:30:00 | tag1, tag2
 *   Content here (can be multi-line)...
 */

export interface MemoryEntry {
  timestamp: string;
  tags: string[];
  content: string;
  /** Source file (set during search, not serialized) */
  file?: string;
  /** Line range in source file */
  lineRange?: [number, number];
}

export type MemoryCategory = "knowledge" | "procedures" | "preferences" | "log";

const ENTRY_HEADER_RE = /^## (\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(?:\s*\|\s*(.*))?$/;

/**
 * Parse a memory markdown file into individual entries.
 */
export function parseMemoryFile(content: string, file?: string): MemoryEntry[] {
  const lines = content.split("\n");
  const entries: MemoryEntry[] = [];
  let current: MemoryEntry | null = null;
  let currentStartLine = 0;

  for (let i = 0; i < lines.length; i++) {
    const match = lines[i].match(ENTRY_HEADER_RE);
    if (match) {
      // Close previous entry
      if (current) {
        current.content = current.content.trimEnd();
        current.lineRange = [currentStartLine, i - 1];
        entries.push(current);
      }
      // Start new entry
      const tags = match[2]
        ? match[2].split(",").map((t) => t.trim()).filter(Boolean)
        : [];
      current = {
        timestamp: match[1],
        tags,
        content: "",
        file,
      };
      currentStartLine = i;
    } else if (current) {
      // Accumulate content lines (skip leading blank line after header)
      if (current.content === "" && lines[i].trim() === "") continue;
      current.content += (current.content ? "\n" : "") + lines[i];
    }
  }

  // Close last entry
  if (current) {
    current.content = current.content.trimEnd();
    current.lineRange = [currentStartLine, lines.length - 1];
    entries.push(current);
  }

  return entries;
}

/**
 * Serialize a memory entry to markdown string.
 */
export function serializeEntry(entry: Pick<MemoryEntry, "timestamp" | "tags" | "content">): string {
  const tagStr = entry.tags.length > 0 ? ` | ${entry.tags.join(", ")}` : "";
  return `## ${entry.timestamp}${tagStr}\n${entry.content}\n`;
}

/**
 * Get current ISO timestamp (without milliseconds).
 */
export function nowTimestamp(): string {
  return new Date().toISOString().replace(/\.\d{3}Z$/, "");
}

/**
 * Get today's date string for daily log filenames.
 */
export function todayDateStr(): string {
  return new Date().toISOString().slice(0, 10);
}

/**
 * Get yesterday's date string.
 */
export function yesterdayDateStr(): string {
  const d = new Date();
  d.setDate(d.getDate() - 1);
  return d.toISOString().slice(0, 10);
}

/**
 * Map a category to its file path relative to the memory directory.
 */
export function categoryToPath(category: MemoryCategory, memoryDir: string): string {
  if (category === "log") {
    return `${memoryDir}/log/${todayDateStr()}.md`;
  }
  return `${memoryDir}/${category}.md`;
}
