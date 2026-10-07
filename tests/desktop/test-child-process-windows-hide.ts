import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import ts from "typescript";
import { describe, expect, it } from "vitest";

/**
 * The Desktop supervisor has no console of its own on Windows. A console
 * program it starts without `windowsHide` (python.exe, tar.exe, PowerShell,
 * rg.exe) therefore gets a new, visible console window: starting the
 * Tutorial opened one titled with the managed interpreter's path that stayed
 * until JupyterLab exited. Every child_process call in the code the
 * supervisor runs must ask for a hidden window.
 */
const REPOSITORY = resolve(__dirname, "..", "..");
const SUPERVISOR_SOURCES = [join(REPOSITORY, "src", "desktop"), join(REPOSITORY, "src", "tools")];
const CHILD_PROCESS_FUNCTIONS = new Set(["spawn", "spawnSync", "execFile", "execFileSync", "exec", "execSync", "fork"]);

function sourceFiles(directory: string): string[] {
  return readdirSync(directory).flatMap((entry) => {
    const path = join(directory, entry);
    if (statSync(path).isDirectory()) return sourceFiles(path);
    return /\.(ts|mts|mjs|js)$/.test(entry) ? [path] : [];
  });
}

type ChildProcessCall = { location: string; call: string; hidden: boolean };

function childProcessCalls(path: string): ChildProcessCall[] {
  const text = readFileSync(path, "utf8");
  const source = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true);
  // Local names bound to child_process functions: named imports, and
  // `const x = promisify(execFile)`.
  const bound = new Map<string, string>();
  const namespaces = new Set<string>();
  const collect = (node: ts.Node): void => {
    if (
      ts.isImportDeclaration(node)
      && ts.isStringLiteral(node.moduleSpecifier)
      && ["child_process", "node:child_process"].includes(node.moduleSpecifier.text)
    ) {
      const clause = node.importClause;
      if (clause?.name) namespaces.add(clause.name.text);
      const bindings = clause?.namedBindings;
      if (bindings && ts.isNamespaceImport(bindings)) namespaces.add(bindings.name.text);
      if (bindings && ts.isNamedImports(bindings)) {
        for (const element of bindings.elements) {
          const imported = (element.propertyName ?? element.name).text;
          if (CHILD_PROCESS_FUNCTIONS.has(imported)) bound.set(element.name.text, imported);
        }
      }
    }
    if (
      ts.isVariableDeclaration(node)
      && ts.isIdentifier(node.name)
      && node.initializer
      && ts.isCallExpression(node.initializer)
      && ts.isIdentifier(node.initializer.expression)
      && node.initializer.expression.text === "promisify"
      && node.initializer.arguments.length === 1
      && ts.isIdentifier(node.initializer.arguments[0]!)
      && bound.has(node.initializer.arguments[0]!.text)
    ) {
      bound.set(node.name.text, bound.get(node.initializer.arguments[0]!.text)!);
    }
    ts.forEachChild(node, collect);
  };
  collect(source);

  const calls: ChildProcessCall[] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node)) {
      let call: string | undefined;
      if (ts.isIdentifier(node.expression)) call = bound.get(node.expression.text);
      else if (
        ts.isPropertyAccessExpression(node.expression)
        && ts.isIdentifier(node.expression.expression)
        && namespaces.has(node.expression.expression.text)
        && CHILD_PROCESS_FUNCTIONS.has(node.expression.name.text)
      ) call = node.expression.name.text;
      if (call) {
        const options = node.arguments.slice(1).find(ts.isObjectLiteralExpression);
        const hidden = options?.properties.some((property) => (
          ts.isPropertyAssignment(property)
          && ts.isIdentifier(property.name)
          && property.name.text === "windowsHide"
          && property.initializer.kind === ts.SyntaxKind.TrueKeyword
        )) ?? false;
        const { line } = source.getLineAndCharacterOfPosition(node.getStart(source));
        calls.push({ location: `${relative(REPOSITORY, path).replaceAll("\\", "/")}:${line + 1}`, call, hidden });
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return calls;
}

describe("child processes started by the Desktop supervisor", () => {
  it("never open a console window on Windows", () => {
    const calls = SUPERVISOR_SOURCES.flatMap(sourceFiles).flatMap(childProcessCalls);
    // The scan must see the launches it is meant to guard.
    expect(calls.map((entry) => entry.location)).toEqual(expect.arrayContaining([
      expect.stringMatching(/^src\/desktop\/local-runtime-driver\.ts:/),
      expect.stringMatching(/^src\/desktop\/station-draft-service\.ts:/),
    ]));
    expect(calls.length).toBeGreaterThan(20);
    expect(calls.filter((entry) => !entry.hidden).map((entry) => `${entry.location} ${entry.call}`)).toEqual([]);
  });
});
