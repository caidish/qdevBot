/**
 * Pure markdown section parser for the retrieval indexer.
 *
 * Splits a markdown document into one row per heading (#, ##, ###, ...).
 * Handles code-fence safety, YAML frontmatter strip, preamble, no-headings,
 * and nested heading inclusion (parent content includes children's bodies).
 */

export interface SectionRow {
  filePath: string;
  heading: string;
  headingPath: string;
  startLine: number;
  endLine: number;
  content: string;
}

interface OpenSection {
  level: number;
  heading: string;
  startLine: number;  // 1-based
  startIdx: number;   // 0-based line array index where section begins
  parentPath: string[];
}

export function splitMarkdownSections(text: string, filePath: string): SectionRow[] {
  const stripped = stripFrontmatter(text);
  const allLines = stripped.text.split("\n");
  const lineOffset = stripped.offset;  // number of lines we skipped (frontmatter)

  // Detect headings while honoring code fences.
  type HeadingHit = { level: number; title: string; lineIdx: number };
  const hits: HeadingHit[] = [];
  let inFence = false;
  for (let i = 0; i < allLines.length; i++) {
    const line = allLines[i];
    const trimmed = line.trim();
    if (/^`{3,}/.test(trimmed)) {
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;
    const m = /^(#{1,6})\s+(.+?)\s*$/.exec(line);
    if (m) {
      hits.push({ level: m[1].length, title: m[2], lineIdx: i });
    }
  }

  if (hits.length === 0) {
    if (allLines.length === 1 && allLines[0] === "") {
      return [{
        filePath,
        heading: "(file)",
        headingPath: filePath,
        startLine: 1,
        endLine: 1,
        content: "",
      }];
    }
    return [{
      filePath,
      heading: "(file)",
      headingPath: filePath,
      startLine: 1,
      endLine: allLines.length,
      content: allLines.join("\n"),
    }];
  }

  const rows: SectionRow[] = [];

  // Preamble (content before first heading)
  if (hits[0].lineIdx > 0) {
    const preLines = allLines.slice(0, hits[0].lineIdx);
    rows.push({
      filePath,
      heading: "(preamble)",
      headingPath: `${filePath} > (preamble)`,
      startLine: 1 + lineOffset,
      endLine: hits[0].lineIdx + lineOffset,  // last line before first heading
      content: preLines.join("\n"),
    });
  }

  // Walk hits with a stack of open sections
  const stack: OpenSection[] = [];
  for (const hit of hits) {
    // Close any open sections at level >= hit.level
    while (stack.length > 0 && stack[stack.length - 1].level >= hit.level) {
      const closed = stack.pop()!;
      rows.push(closeSection(closed, hit.lineIdx - 1, allLines, filePath, lineOffset));
    }
    const parentPath = stack.map((s) => s.heading);
    stack.push({
      level: hit.level,
      heading: hit.title,
      startLine: hit.lineIdx + 1,
      startIdx: hit.lineIdx,
      parentPath,
    });
  }
  // Close remaining open sections at end of file
  while (stack.length > 0) {
    const closed = stack.pop()!;
    rows.push(closeSection(closed, allLines.length - 1, allLines, filePath, lineOffset));
  }

  // Sort rows by startLine for deterministic output (parent before child)
  rows.sort((a, b) => a.startLine - b.startLine || b.endLine - a.endLine);
  return rows;
}

function closeSection(
  s: OpenSection,
  endIdx: number,
  allLines: string[],
  filePath: string,
  lineOffset: number,
): SectionRow {
  const sliceLines = allLines.slice(s.startIdx, endIdx + 1);
  const headingPath = [filePath, ...s.parentPath, s.heading].join(" > ");
  return {
    filePath,
    heading: s.heading,
    headingPath,
    startLine: s.startLine + lineOffset,
    endLine: endIdx + 1 + lineOffset,
    content: sliceLines.join("\n"),
  };
}

function stripFrontmatter(text: string): { text: string; offset: number } {
  const lines = text.split("\n");
  if (lines.length === 0 || lines[0].trim() !== "---") return { text, offset: 0 };
  for (let i = 1; i < lines.length; i++) {
    if (lines[i].trim() === "---") {
      const remaining = lines.slice(i + 1).join("\n");
      return { text: remaining, offset: i + 1 };
    }
  }
  // Unterminated frontmatter — treat as no frontmatter
  return { text, offset: 0 };
}
