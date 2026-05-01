import { describe, it, expect } from "vitest";
import { splitMarkdownSections } from "../src/retrieval/parser.js";

describe("splitMarkdownSections", () => {
  it("splits on # / ## / ### headings", () => {
    const text = `# A
body of A

## B
body of B

### C
body of C

# D
body of D`;
    const rows = splitMarkdownSections(text, "test.md");
    expect(rows.map((r) => r.heading)).toEqual(["A", "B", "C", "D"]);
    expect(rows.map((r) => r.startLine)).toEqual([1, 4, 7, 10]);
  });

  it("includes nested children's bodies in parent section content", () => {
    const text = `## A
body of A

### B
body of B

## C
body of C`;
    const rows = splitMarkdownSections(text, "x.md");
    const a = rows.find((r) => r.heading === "A")!;
    const b = rows.find((r) => r.heading === "B")!;
    expect(a.content).toContain("body of A");
    expect(a.content).toContain("body of B");
    expect(a.content).toContain("### B");
    expect(b.content).toContain("body of B");
    expect(b.content).not.toContain("body of C");
  });

  it("emits a heading-only row for empty sections (preserves navigation)", () => {
    const text = `# A
## B
## C
body C`;
    const rows = splitMarkdownSections(text, "x.md");
    const b = rows.find((r) => r.heading === "B")!;
    expect(b).toBeDefined();
    expect(b.content.trim()).toBe("## B");
  });

  it("returns one row with heading '(file)' when there are no headings", () => {
    const text = `just some text\nmore text`;
    const rows = splitMarkdownSections(text, "x.md");
    expect(rows).toHaveLength(1);
    expect(rows[0].heading).toBe("(file)");
    expect(rows[0].headingPath).toBe("x.md");
    expect(rows[0].startLine).toBe(1);
    expect(rows[0].content).toBe(text);
  });

  it("returns a '(preamble)' synthetic section for content before first heading", () => {
    const text = `intro text
more intro

# A
body of A`;
    const rows = splitMarkdownSections(text, "x.md");
    const pre = rows[0];
    expect(pre.heading).toBe("(preamble)");
    expect(pre.headingPath).toBe("x.md > (preamble)");
    expect(pre.startLine).toBe(1);
    expect(pre.content).toContain("intro text");
    expect(pre.content).not.toContain("# A");
  });

  it("does not treat # inside fenced code blocks as a heading", () => {
    const text = `# Real heading
\`\`\`python
# this is a comment
def foo():
    pass
\`\`\`
after fence
## Another heading`;
    const rows = splitMarkdownSections(text, "x.md");
    expect(rows.map((r) => r.heading)).toEqual(["Real heading", "Another heading"]);
  });

  it("strips YAML frontmatter before parsing", () => {
    const text = `---
role: scout
customTools: [foo]
---
# Real Heading
body`;
    const rows = splitMarkdownSections(text, "x.md");
    expect(rows).toHaveLength(1);
    expect(rows[0].heading).toBe("Real Heading");
    expect(rows[0].content).toContain("body");
    expect(rows[0].content).not.toContain("role:");
  });

  it("builds heading_path breadcrumb across nested levels", () => {
    const text = `# Top
## Middle
### Leaf
body`;
    const rows = splitMarkdownSections(text, "x.md");
    const leaf = rows.find((r) => r.heading === "Leaf")!;
    expect(leaf.headingPath).toBe("x.md > Top > Middle > Leaf");
  });

  it("computes endLine correctly", () => {
    const text = `# A
line 2
line 3
# B
line 5`;
    const rows = splitMarkdownSections(text, "x.md");
    const a = rows.find((r) => r.heading === "A")!;
    const b = rows.find((r) => r.heading === "B")!;
    expect(a.startLine).toBe(1);
    expect(a.endLine).toBe(3);
    expect(b.startLine).toBe(4);
    expect(b.endLine).toBe(5);
  });

  it("handles deeply nested levels (#### and beyond)", () => {
    const text = `# H1
## H2
### H3
#### H4
##### H5
body`;
    const rows = splitMarkdownSections(text, "x.md");
    expect(rows.map((r) => r.heading)).toEqual(["H1", "H2", "H3", "H4", "H5"]);
    const h5 = rows.find((r) => r.heading === "H5")!;
    expect(h5.headingPath).toBe("x.md > H1 > H2 > H3 > H4 > H5");
  });

  it("handles empty file", () => {
    const rows = splitMarkdownSections("", "empty.md");
    expect(rows).toHaveLength(1);
    expect(rows[0].heading).toBe("(file)");
  });
});
