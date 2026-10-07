/**
 * Production import-graph guard (SRC-GRAPH): the extension-bundle entry
 * main.tsx must never reach the UI-only mock transport or its fixtures.
 * dev.tsx and the transport layer itself are exempt by construction — this
 * walks ONLY modules reachable from main.tsx, catching source-level
 * regressions the bundle sentinel test cannot see before a build.
 */

import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { describe, expect, it } from "vitest";

const ENTRY = resolve(__dirname, "../../desktop/webview/src/app/main.tsx");
const FORBIDDEN = [/[/\\]transport[/\\]fixtures\.ts$/, /[/\\]transport[/\\]mock\.ts$/];

/** Relative ES import/export specifiers (static, dynamic, and bare side-effect). */
const IMPORT_PATTERN =
  /(?:import|export)\s[^'"]*?\sfrom\s+["']([^"']+)["']|import\s*\(\s*["']([^"']+)["']\s*\)|import\s+["']([^"']+)["']/g;

function resolveSpecifier(specifier: string, fromFile: string): string | null {
  if (!specifier.startsWith(".")) return null; // package imports are not our modules
  const base = resolve(dirname(fromFile), specifier);
  for (const candidate of [base, `${base}.ts`, `${base}.tsx`, `${base}/index.ts`, `${base}/index.tsx`]) {
    try {
      readFileSync(candidate);
      return candidate;
    } catch {
      // try the next candidate
    }
  }
  return null;
}

function reachableFrom(entry: string): Set<string> {
  const seen = new Set<string>();
  const queue = [entry];
  while (queue.length > 0) {
    const file = queue.pop()!;
    if (seen.has(file)) continue;
    seen.add(file);
    const source = readFileSync(file, "utf8");
    for (const match of source.matchAll(IMPORT_PATTERN)) {
      const specifier = match[1] ?? match[2] ?? match[3];
      if (!specifier) continue;
      const target = resolveSpecifier(specifier, file);
      if (target && !seen.has(target)) queue.push(target);
    }
  }
  return seen;
}

describe("SRC-GRAPH: production import graph", () => {
  it("SRC-GRAPH-1 main.tsx never reaches transport/mock or transport/fixtures", () => {
    const reachable = reachableFrom(ENTRY);
    const offenders = [...reachable].filter((file) => FORBIDDEN.some((pattern) => pattern.test(file)));
    expect(offenders).toEqual([]);
    // Sanity: the walk actually traversed the production graph.
    expect([...reachable].some((file) => file.endsWith("desktop-store.ts"))).toBe(true);
  });
});
