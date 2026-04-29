import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createReadTool } from "../../src/tools/read.js";

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "read-test-"));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

async function callRead(cwd: string, params: any) {
  const tool = createReadTool(cwd);
  const result = await tool.execute("call-1", params);
  const text = result.content.find((c) => c.type === "text");
  return text ? JSON.parse((text as any).text) : null;
}

describe("read tool", () => {
  it("reads a small text file with line numbers", async () => {
    const path = join(dir, "small.txt");
    writeFileSync(path, "hello\nworld\n");
    const r = await callRead(dir, { file_path: path });
    expect(r.content).toContain("    1→hello");
    expect(r.content).toContain("    2→world");
    expect(r.info.total_lines).toBe(2);
    expect(r.info.start_line).toBe(1);
    expect(r.info.end_line).toBe(2);
    expect(r.info.hash.startsWith("sha256:")).toBe(true);
  });

  it("respects start_line and end_line", async () => {
    const path = join(dir, "many.txt");
    writeFileSync(path, Array.from({ length: 100 }, (_, i) => `line${i + 1}`).join("\n") + "\n");
    const r = await callRead(dir, { file_path: path, start_line: 5, end_line: 7 });
    expect(r.info.start_line).toBe(5);
    expect(r.info.end_line).toBe(7);
    expect(r.content).toContain("    5→line5");
    expect(r.content).toContain("    7→line7");
    expect(r.content).not.toContain("→line4");
    expect(r.content).not.toContain("→line8");
  });

  it("caps default range at 2000 and emits next_range_hint", async () => {
    const path = join(dir, "huge.txt");
    writeFileSync(path, Array.from({ length: 3000 }, (_, i) => `L${i + 1}`).join("\n") + "\n");
    const r = await callRead(dir, { file_path: path });
    expect(r.info.start_line).toBe(1);
    expect(r.info.end_line).toBe(2000);
    expect(r.info.total_lines).toBe(3000);
    expect(r.info.next_range_hint).toContain("start_line=2001");
  });

  it("truncates lines exceeding 500 chars", async () => {
    const path = join(dir, "wide.txt");
    writeFileSync(path, "x".repeat(700) + "\n");
    const r = await callRead(dir, { file_path: path });
    expect(r.content).toContain("[truncated, line exceeds 500 chars]");
    expect(r.info.truncated_lines).toBe(1);
  });

  it("returns image base64 + mime for PNG files", async () => {
    const path = join(dir, "tiny.png");
    // 67-byte minimal PNG (1x1 black pixel).
    const png = Buffer.from(
      "89504E470D0A1A0A0000000D49484452000000010000000108060000001F15C489" +
      "0000000D49444154789C636000020000000500017E76C6E6000000004945" +
      "4E44AE426082",
      "hex",
    );
    writeFileSync(path, png);
    const r = await callRead(dir, { file_path: path });
    expect(r.image).toBeDefined();
    expect(r.image.mime).toBe("image/png");
    expect(typeof r.image.base64).toBe("string");
    expect(r.content).toBeUndefined();
  });

  it("rejects files larger than maxFileBytes", async () => {
    const path = join(dir, "huge.bin");
    writeFileSync(path, Buffer.alloc(11 * 1024 * 1024)); // 11 MB > 10 MB default
    const r = await callRead(dir, { file_path: path });
    expect(r.ok).toBe(false);
    expect(r.error.code).toBe("FILE_TOO_LARGE");
  });

  it("returns FILE_NOT_FOUND for missing files", async () => {
    const r = await callRead(dir, { file_path: join(dir, "nope.txt") });
    expect(r.ok).toBe(false);
    expect(r.error.code).toBe("FILE_NOT_FOUND");
  });
});
