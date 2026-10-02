import { execFileSync } from "node:child_process";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { expect, it } from "vitest";
import { writeFakeInterpreter } from "./fake-interpreter.js";

it.skipIf(process.platform !== "win32")("keeps argv handoff files in the test-owned interpreter directory", () => {
  const root = mkdtempSync(join(tmpdir(), "qdevbot-fake-temp-"));
  try {
    const interpreter = writeFakeInterpreter(root, "python", `
      const fs = require("node:fs");
      const path = require("node:path");
      // Read the handoff while the host is alive, before its finally can delete it.
      const roots = [path.dirname(__filename), require("node:os").tmpdir()];
      console.log(JSON.stringify(roots.flatMap(root => fs.readdirSync(root)
        .filter(name => name.startsWith("qdevbot-fake-argv-")).map(name => path.join(root, name)))));
    `);
    const files = JSON.parse(execFileSync(interpreter, ["-c", "quoted \"argument\"\n"], {
      encoding: "utf8", timeout: 15_000, windowsHide: true,
    })) as string[];
    expect(files).toHaveLength(1);
    expect(dirname(files[0])).toBe(root);
    expect(readdirSync(root).filter(name => name.startsWith("qdevbot-fake-argv-"))).toEqual([]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
