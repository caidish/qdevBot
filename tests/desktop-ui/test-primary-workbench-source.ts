import { existsSync, readFileSync, realpathSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import ts from "typescript";
import { describe, expect, it } from "vitest";
import { fileURLToPath } from "node:url";

const repositoryRoot = resolve(fileURLToPath(new URL("../..", import.meta.url)));
const pin = JSON.parse(readFileSync(join(repositoryRoot, "desktop/shell/UPSTREAM.json"), "utf8")) as { commit: string };
const preparedRoot = realpathSync(resolve(
  process.env.QDEVBOT_SHELL_CACHE ?? join(repositoryRoot, ".cache/qdevbot-desktop-shell"),
  `vscode-${pin.commit}`,
));
const hostPath = join(preparedRoot, "src/vs/workbench/contrib/qdevbot/electron-sandbox/qdevbotWorkbenchHost.ts");
const safetyClientPath = join(preparedRoot, "src/vs/workbench/contrib/qdevbot/electron-sandbox/qdevbotSafetyClient.ts");
const applicationPath = join(preparedRoot, "src/vs/code/electron-main/app.ts");
const mainSupervisorClientPath = join(preparedRoot, "src/vs/code/electron-main/qdevbotMainSupervisorClient.ts");
const desktopStartupPath = join(preparedRoot, "src/vs/workbench/electron-sandbox/desktop.main.ts");
const webviewElementPath = join(preparedRoot, "src/vs/workbench/contrib/webview/browser/webviewElement.ts");
const workbenchServicesPath = join(preparedRoot, "src/vs/workbench/contrib/qdevbot/electron-sandbox/qdevbotWorkbenchServices.ts");
const menubarPath = join(preparedRoot, "src/vs/platform/menubar/electron-main/menubar.ts");
const electronUrlListenerPath = join(preparedRoot, "src/vs/platform/url/electron-main/electronUrlListener.ts");
const windowsPath = join(preparedRoot, "src/vs/platform/windows/electron-main/windows.ts");
const windowImplPath = join(preparedRoot, "src/vs/platform/windows/electron-main/windowImpl.ts");
const extensionManifestPath = join(repositoryRoot, "desktop/extension/package.json");
const extensionEntryPath = join(repositoryRoot, "desktop/extension/src/extension.ts");

function sourceFile(path: string): ts.SourceFile {
  if (!existsSync(path)) throw new Error(`Required production source is missing: ${path}`);
  return ts.createSourceFile(path, readFileSync(path, "utf8"), ts.ScriptTarget.Latest, true, path.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
}

function walk(root: ts.Node): ts.Node[] {
  const nodes: ts.Node[] = [];
  const visit = (node: ts.Node): void => {
    nodes.push(node);
    ts.forEachChild(node, visit);
  };
  visit(root);
  return nodes;
}

function expressionName(node: ts.Expression): string {
  if (ts.isIdentifier(node)) return node.text;
  if (ts.isPropertyAccessExpression(node)) return `${expressionName(node.expression)}.${node.name.text}`;
  if (ts.isElementAccessExpression(node) && node.argumentExpression && ts.isStringLiteral(node.argumentExpression)) {
    return `${expressionName(node.expression)}.${node.argumentExpression.text}`;
  }
  return node.getText();
}

function calls(root: ts.Node, terminalName: string): ts.CallExpression[] {
  return walk(root).filter((node): node is ts.CallExpression => (
    ts.isCallExpression(node) && expressionName(node.expression).split(".").at(-1) === terminalName
  ));
}

function literalStrings(file: ts.SourceFile): string[] {
  return walk(file).flatMap((node) => {
    if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) return [node.text];
    if (ts.isTemplateExpression(node)) return [node.head.text, ...node.templateSpans.map((span) => span.literal.text)];
    return [];
  });
}

/** Rules of the literal style sheet assigned to `<element>.textContent`, keyed by selector; at-rule blocks are skipped. */
function styleRules(file: ts.SourceFile, element: string): Map<string, Map<string, string>> {
  const assignment = walk(file).find((node): node is ts.BinaryExpression => (
    ts.isBinaryExpression(node)
    && node.operatorToken.kind === ts.SyntaxKind.EqualsToken
    && node.left.getText(file) === `${element}.textContent`
  ));
  if (!assignment || !ts.isNoSubstitutionTemplateLiteral(assignment.right)) throw new Error(`${element}.textContent is not a literal style sheet`);
  const rules = new Map<string, Map<string, string>>();
  let depth = 0;
  let selector = "";
  let body = "";
  for (const character of assignment.right.text) {
    if (character === "{" && ++depth === 1) continue;
    if (character === "}" && --depth === 0) {
      const name = selector.trim().split(/\s+/).join(" ");
      if (!name.startsWith("@")) {
        rules.set(name, new Map(body.split(";").map((part) => part.trim()).filter(Boolean).map((declaration): [string, string] => {
          const colon = declaration.indexOf(":");
          return [declaration.slice(0, colon).trim(), declaration.slice(colon + 1).trim()];
        })));
      }
      selector = "";
      body = "";
      continue;
    }
    if (depth === 0) selector += character;
    else body += character;
  }
  return rules;
}

/** WCAG contrast ratio of two #rrggbb colours. */
function contrastRatio(foreground: string, background: string): number {
  const luminance = (hex: string): number => {
    const match = /^#([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i.exec(hex);
    if (!match) throw new Error(`not a #rrggbb colour: ${hex}`);
    const [r, g, b] = match.slice(1).map((part) => {
      const channel = parseInt(part, 16) / 255;
      return channel <= 0.03928 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;
    });
    return 0.2126 * r + 0.7152 * g + 0.0722 * b;
  };
  const [light, dark] = [luminance(foreground), luminance(background)].sort((a, b) => b - a);
  return (light + 0.05) / (dark + 0.05);
}

function importGraph(entryPaths: string[]): Map<string, ts.SourceFile> {
  const graph = new Map<string, ts.SourceFile>();
  const pending = [...entryPaths];
  while (pending.length > 0) {
    const path = pending.pop()!;
    if (graph.has(path)) continue;
    const file = sourceFile(path);
    graph.set(path, file);
    for (const declaration of file.statements) {
      if (!ts.isImportDeclaration(declaration) || !ts.isStringLiteral(declaration.moduleSpecifier)) continue;
      const specifier = declaration.moduleSpecifier.text;
      if (!specifier.startsWith(".")) continue;
      const base = resolve(dirname(path), specifier.replace(/\.js$/, ""));
      const candidate = [base, `${base}.ts`, `${base}.tsx`, join(base, "index.ts")].find(existsSync);
      if (candidate) pending.push(candidate);
    }
  }
  return graph;
}

function objectBoolean(object: ts.ObjectLiteralExpression, name: string): boolean | undefined {
  const property = object.properties.find((entry): entry is ts.PropertyAssignment => (
    ts.isPropertyAssignment(entry) && entry.name.getText().replace(/["']/g, "") === name
  ));
  if (!property) return undefined;
  if (property.initializer.kind === ts.SyntaxKind.TrueKeyword) return true;
  if (property.initializer.kind === ts.SyntaxKind.FalseKeyword) return false;
  return undefined;
}

interface StableBinding {
  declaration: ts.VariableDeclaration;
  identifier: ts.Identifier;
  name: string;
}

function identifierDeclarations(file: ts.SourceFile, name: string): ts.Identifier[] {
  return walk(file).flatMap((node) => {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.name.text === name) return [node.name];
    if (ts.isParameter(node) && ts.isIdentifier(node.name) && node.name.text === name) return [node.name];
    if (ts.isFunctionDeclaration(node) && node.name?.text === name) return [node.name];
    if (ts.isClassDeclaration(node) && node.name?.text === name) return [node.name];
    if (ts.isImportSpecifier(node) && node.name.text === name) return [node.name];
    if (ts.isImportClause(node) && node.name?.text === name) return [node.name];
    return [];
  });
}

function isIdentifierWrite(identifier: ts.Identifier): boolean {
  const parent = identifier.parent;
  if (ts.isBinaryExpression(parent) && parent.left === identifier) {
    return parent.operatorToken.kind >= ts.SyntaxKind.FirstAssignment
      && parent.operatorToken.kind <= ts.SyntaxKind.LastAssignment;
  }
  return (ts.isPrefixUnaryExpression(parent) || ts.isPostfixUnaryExpression(parent))
    && (parent.operator === ts.SyntaxKind.PlusPlusToken || parent.operator === ts.SyntaxKind.MinusMinusToken);
}

function stableConstBinding(call: ts.CallExpression, file: ts.SourceFile, label: string): StableBinding {
  const declaration = call.parent;
  expect(ts.isVariableDeclaration(declaration) && declaration.initializer === call && ts.isIdentifier(declaration.name), `${label} must be assigned directly to one named value`).toBe(true);
  const variable = declaration as ts.VariableDeclaration;
  const list = variable.parent;
  expect(ts.isVariableDeclarationList(list) && (list.flags & ts.NodeFlags.Const) !== 0, `${label} must be an immutable const binding`).toBe(true);
  const identifier = variable.name as ts.Identifier;
  const name = identifier.text;
  expect(identifierDeclarations(file, name), `${label} binding name must not be shadowed or redeclared anywhere in the module`).toEqual([identifier]);
  expect(walk(file).filter((node): node is ts.Identifier => ts.isIdentifier(node) && node.text === name && isIdentifierWrite(node)), `${label} binding must never be reassigned`).toEqual([]);
  const aliases = walk(file).filter((node): node is ts.VariableDeclaration => (
    ts.isVariableDeclaration(node)
    && node !== variable
    && node.initializer !== undefined
    && walk(node.initializer).some((candidate) => ts.isIdentifier(candidate) && candidate.text === name)
  ));
  expect(aliases, `${label} binding must not escape through a variable alias`).toEqual([]);
  return { declaration: variable, identifier, name };
}

function stableSingleAssignmentBinding(call: ts.CallExpression, file: ts.SourceFile, label: string): StableBinding {
  const assignment = call.parent;
  expect(
    ts.isBinaryExpression(assignment)
      && assignment.right === call
      && assignment.operatorToken.kind === ts.SyntaxKind.EqualsToken
      && ts.isIdentifier(assignment.left),
    `${label} must be assigned directly to one named value`,
  ).toBe(true);
  const assignedIdentifier = (assignment as ts.BinaryExpression).left as ts.Identifier;
  const name = assignedIdentifier.text;
  const declarations = identifierDeclarations(file, name);
  expect(declarations, `${label} binding name must not be shadowed or redeclared anywhere in the module`).toHaveLength(1);
  const identifier = declarations[0]!;
  const declaration = identifier.parent;
  expect(
    ts.isVariableDeclaration(declaration)
      && declaration.initializer === undefined
      && ts.isVariableDeclarationList(declaration.parent)
      && (declaration.parent.flags & ts.NodeFlags.Let) !== 0,
    `${label} late binding must be one uninitialized let declaration`,
  ).toBe(true);
  const writes = walk(file).filter((node): node is ts.Identifier => (
    ts.isIdentifier(node) && node.text === name && isIdentifierWrite(node)
  ));
  expect(writes, `${label} late binding must have exactly one direct assignment and no later reassignment`).toEqual([assignedIdentifier]);
  const aliases = walk(file).filter((node): node is ts.VariableDeclaration => (
    ts.isVariableDeclaration(node)
      && node !== declaration
      && node.initializer !== undefined
      && transparentIdentifier(node.initializer)?.text === name
  ));
  expect(aliases, `${label} binding must not escape through a variable alias`).toEqual([]);
  return { declaration: declaration as ts.VariableDeclaration, identifier, name };
}

function transparentIdentifier(expression: ts.Expression): ts.Identifier | undefined {
  let current = expression;
  while (
    ts.isParenthesizedExpression(current)
    || ts.isAsExpression(current)
    || ts.isTypeAssertionExpression(current)
    || ts.isNonNullExpression(current)
    || ts.isSatisfiesExpression(current)
  ) {
    current = current.expression;
  }
  return ts.isIdentifier(current) ? current : undefined;
}

function containingFunction(node: ts.Node): ts.FunctionLikeDeclaration | undefined {
  for (let current = node.parent; current; current = current.parent) {
    if (ts.isFunctionDeclaration(current) || ts.isMethodDeclaration(current) || ts.isConstructorDeclaration(current)
      || ts.isGetAccessorDeclaration(current) || ts.isSetAccessorDeclaration(current)
      || ts.isFunctionExpression(current) || ts.isArrowFunction(current)) return current;
  }
  return undefined;
}

function markerOwner(file: ts.SourceFile, marker: string): string {
  const owners = walk(file).flatMap((node) => {
    if (ts.isCallExpression(node) && expressionName(node.expression).endsWith(".setAttribute")
      && ts.isStringLiteral(node.arguments[0]) && node.arguments[0].text === marker
      && ts.isPropertyAccessExpression(node.expression) && ts.isIdentifier(node.expression.expression)) {
      return [node.expression.expression.text];
    }
    if (ts.isBinaryExpression(node) && ts.isStringLiteral(node.right)) {
      const left = expressionName(node.left as ts.Expression);
      if (marker === "data-qdevbot-primary-workbench" && left.endsWith(".dataset.qdevbotPrimaryWorkbench")) return [left.split(".")[0]];
      if (marker === "data-qdevbot-webview-mount" && left.endsWith(".dataset.qdevbotWebviewMount")) return [left.split(".")[0]];
    }
    return [];
  });
  expect(owners, `${marker} must be assigned to exactly one named element`).toHaveLength(1);
  const name = owners[0];
  const declarations = walk(file).filter((node): node is ts.VariableDeclaration => (
    ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.name.text === name
  ));
  expect(declarations, `${marker} owner must have one unshadowed declaration`).toHaveLength(1);
  const declaration = declarations[0];
  expect(ts.isVariableDeclarationList(declaration.parent) && (declaration.parent.flags & ts.NodeFlags.Const) !== 0, `${marker} owner must be const`).toBe(true);
  expect(declaration.initializer && ts.isCallExpression(declaration.initializer), `${marker} owner must be created directly`).toBe(true);
  const initializer = declaration.initializer as ts.CallExpression;
  expect(expressionName(initializer.expression)).toBe("document.createElement");
  expect(initializer.arguments).toHaveLength(1);
  const expectedElement = marker === "data-qdevbot-primary-workbench" ? "main" : "div";
  expect(ts.isStringLiteral(initializer.arguments[0]) && initializer.arguments[0].text === expectedElement).toBe(true);
  expect(identifierDeclarations(file, name), `${marker} owner must not be shadowed or redeclared`).toEqual([declaration.name as ts.Identifier]);
  expect(walk(file).filter((node): node is ts.Identifier => ts.isIdentifier(node) && node.text === name && isIdentifierWrite(node)), `${marker} owner must never be reassigned`).toEqual([]);
  return name;
}

function explicitContentOptions(file: ts.SourceFile, webviewIdentifier: string): ts.ObjectLiteralExpression {
  const candidates = walk(file).flatMap((node) => (
    ts.isBinaryExpression(node)
    && expressionName(node.left as ts.Expression) === `${webviewIdentifier}.contentOptions`
    && ts.isObjectLiteralExpression(node.right)
      ? [node.right]
      : []
  ));
  expect(candidates, "the mounted IWebviewElement must receive one explicit contentOptions object").toHaveLength(1);
  return candidates[0];
}

function assignedTemplate(file: ts.SourceFile, webviewIdentifier: string): ts.TemplateExpression {
  const htmlAssignments = walk(file).filter((node): node is ts.BinaryExpression => (
    ts.isBinaryExpression(node) && expressionName(node.left as ts.Expression) === `${webviewIdentifier}.html`
  ));
  expect(htmlAssignments, "the mounted IWebviewElement must receive exactly one HTML value").toHaveLength(1);
  const right = htmlAssignments[0].right;
  if (ts.isTemplateExpression(right)) return right;
  expect(ts.isIdentifier(right), "IWebviewElement.html must receive the CSP template directly or through one named value").toBe(true);
  const templateIdentifier = right.getText(file);
  const declarations = walk(file).filter((node): node is ts.VariableDeclaration => (
    ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.name.text === templateIdentifier
  ));
  expect(declarations, "the exact HTML value assigned to IWebviewElement must have one unshadowed declaration").toHaveLength(1);
  const declaration = declarations[0];
  expect(ts.isVariableDeclarationList(declaration.parent) && (declaration.parent.flags & ts.NodeFlags.Const) !== 0, "the HTML template binding must be const").toBe(true);
  expect(declaration.initializer && ts.isTemplateExpression(declaration.initializer), "the exact HTML value assigned to IWebviewElement must be an AST-visible CSP template").toBe(true);
  expect(walk(file).filter((node): node is ts.Identifier => ts.isIdentifier(node) && node.text === templateIdentifier && isIdentifierWrite(node)), "the HTML template binding must never be reassigned").toEqual([]);
  return declaration.initializer as ts.TemplateExpression;
}

function directTopLevelInvocation(file: ts.SourceFile, functionNode: ts.FunctionLikeDeclaration): ts.CallExpression {
  let bindingName: string | undefined;
  if (ts.isFunctionDeclaration(functionNode)) bindingName = functionNode.name?.text;
  else if ((ts.isArrowFunction(functionNode) || ts.isFunctionExpression(functionNode))
    && ts.isVariableDeclaration(functionNode.parent) && ts.isIdentifier(functionNode.parent.name)) {
    bindingName = functionNode.parent.name.text;
    expect(ts.isVariableDeclarationList(functionNode.parent.parent) && (functionNode.parent.parent.flags & ts.NodeFlags.Const) !== 0, "startup function expression must be const").toBe(true);
  }
  expect(bindingName, "the QDevBot startup function must have one statically traceable name").toBeDefined();
  expect(identifierDeclarations(file, bindingName!), "the startup function name must not be shadowed or redeclared").toHaveLength(1);
  const invocations = calls(file, bindingName!).filter((call) => {
    if (!ts.isIdentifier(call.expression) || call.expression.text !== bindingName || containingFunction(call)) return false;
    let current: ts.Node = call;
    while (current.parent && !ts.isSourceFile(current.parent)) {
      if (ts.isIfStatement(current.parent) || ts.isConditionalExpression(current.parent)
        || ts.isForStatement(current.parent) || ts.isForInStatement(current.parent)
        || ts.isForOfStatement(current.parent) || ts.isWhileStatement(current.parent)
        || ts.isDoStatement(current.parent) || ts.isSwitchStatement(current.parent)
        || ts.isTryStatement(current.parent)) return false;
      current = current.parent;
    }
    return ts.isExpressionStatement(current.parent ? current : call.parent);
  });
  expect(invocations, "the startup function must be invoked exactly once by an unconditional top-level expression").toHaveLength(1);
  return invocations[0];
}

function requireStartupSideEffectImport(): void {
  const startup = sourceFile(desktopStartupPath);
  const imports = startup.statements.filter(ts.isImportDeclaration).filter((entry) => (
    ts.isStringLiteral(entry.moduleSpecifier) && /(?:^|\/)qdevbotWorkbenchHost\.js$/.test(entry.moduleSpecifier.text)
  ));
  expect(imports, "desktop.main.ts must load the QDevBot host exactly once on the real startup path").toHaveLength(1);
  expect(imports[0].importClause, "the startup edge must be a side-effect import so host initialization cannot remain an unused decoy").toBeUndefined();
}

function normalizedCspFromTemplate(
  template: ts.TemplateExpression,
  file: ts.SourceFile,
  webviewIdentifier: string,
): Array<[string, string[]]> {
  let rendered = template.head.text;
  for (const span of template.templateSpans) {
    const expression = span.expression.getText(file);
    const marker = expression === "nonce"
      ? "__QDB_NONCE__"
      : expression === `${webviewIdentifier}.cspSource`
        ? "__QDB_CSP_SOURCE__"
        : `__QDB_OTHER_EXPRESSION_${span.expression.pos}__`;
    rendered += marker + span.literal.text;
  }
  const matches = [...rendered.matchAll(/<meta\s+http-equiv=["']Content-Security-Policy["']\s+content="([^"]*)"\s*\/?>/gi)];
  expect(matches, "the mounted HTML must contain exactly one statically inspectable CSP meta element").toHaveLength(1);
  expect(matches[0][1]).not.toContain("__QDB_OTHER_EXPRESSION_");
  const directives = matches[0][1].split(";").map((part) => part.trim()).filter(Boolean).map((part): [string, string[]] => {
    const [name, ...sources] = part.split(/\s+/);
    return [name.toLowerCase(), sources];
  });
  expect(new Set(directives.map(([name]) => name)).size, "CSP directive names must be unique after normalization").toBe(directives.length);
  return directives.sort(([left], [right]) => left.localeCompare(right));
}

describe("primary Workbench executable source architecture", () => {
  it("WB-MOUNT-01 constructs one body-direct primary root and one distinct descendant mount slot", () => {
    const host = sourceFile(hostPath);
    const strings = literalStrings(host);
    expect(strings.filter((value) => value === "qdevbot-primary-workbench")).toHaveLength(1);
    expect(strings.filter((value) => value === "data-qdevbot-primary-workbench")).toHaveLength(1);
    expect(strings.filter((value) => value === "data-qdevbot-webview-mount")).toHaveLength(1);
    const root = markerOwner(host, "data-qdevbot-primary-workbench");
    const slot = markerOwner(host, "data-qdevbot-webview-mount");
    expect(slot).not.toBe(root);
    const bodyRoot = calls(host, "appendChild").filter((call) => expressionName(call.expression) === "document.body.appendChild" && call.arguments[0]?.getText(host) === root);
    const rootSlot = calls(host, "appendChild").filter((call) => expressionName(call.expression) === `${root}.appendChild` && call.arguments[0]?.getText(host) === slot);
    expect(bodyRoot, "document.body must append the exact branded root once").toHaveLength(1);
    expect(rootSlot, "the exact branded root must append the distinct mount slot once").toHaveLength(1);
    expect(containingFunction(bodyRoot[0])).toBe(containingFunction(rootSlot[0]));
    expect(bodyRoot[0].getStart(host)).toBeLessThan(rootSlot[0].getStart(host));
  });

  it("WB-MOUNT-02 passes only the distinct slot to upstream mountTo before its ID overwrite", () => {
    const host = sourceFile(hostPath);
    const mountCalls = calls(host, "mountTo");
    expect(mountCalls).toHaveLength(1);
    expect(mountCalls[0].arguments).toHaveLength(2);
    expect(ts.isIdentifier(mountCalls[0].arguments[0])).toBe(true);
    const mountIdentifier = mountCalls[0].arguments[0].getText(host);
    const rootIdentifier = markerOwner(host, "data-qdevbot-primary-workbench");
    const slotIdentifier = markerOwner(host, "data-qdevbot-webview-mount");
    expect(mountIdentifier).toBe(slotIdentifier);
    expect(mountIdentifier).not.toBe(rootIdentifier);

    const upstream = sourceFile(webviewElementPath);
    const mountMethod = walk(upstream).find((node): node is ts.MethodDeclaration => (
      ts.isMethodDeclaration(node) && node.name.getText(upstream) === "mountTo" && Boolean(node.body)
    ));
    expect(mountMethod, "audited upstream WebviewElement.mountTo must exist").toBeDefined();
    const assignments = walk(mountMethod!).filter((node): node is ts.BinaryExpression => ts.isBinaryExpression(node));
    const overwrite = assignments.find((node) => expressionName(node.left as ts.Expression) === "element.id" && expressionName(node.right as ts.Expression) === "this.id");
    const append = calls(mountMethod!.body!, "appendChild").find((call) => expressionName(call.expression) === "element.appendChild" && call.arguments[0]?.getText(upstream) === "this.element");
    expect(overwrite).toBeDefined();
    expect(append).toBeDefined();
    expect(overwrite!.getStart(upstream)).toBeLessThan(append!.getStart(upstream));
  });

  it("WB-IVW-01 calls createWebviewElement exactly once and createWebviewOverlay zero times", () => {
    const graph = importGraph([hostPath]);
    const all = [...graph.values()];
    expect(all.flatMap((file) => calls(file, "createWebviewElement"))).toHaveLength(1);
    expect(all.flatMap((file) => calls(file, "createWebviewOverlay"))).toHaveLength(0);
  });

  it("WB-IVW-02 has no WebviewPanel, editor, pane, serializer, view, or overlay dependency in the QDevBot import graph", () => {
    const graph = importGraph([hostPath, extensionEntryPath]);
    const forbidden = new Set([
      "WebviewInput", "LazilyResolvedWebviewEditorInput", "IWebviewWorkbenchService", "openWebview",
      "createWebviewPanel", "registerWebviewPanelSerializer", "WebviewPanel", "TreeDataProvider",
      "registerTreeDataProvider", "createWebviewOverlay",
    ]);
    const observed = new Set<string>();
    for (const file of graph.values()) {
      for (const node of walk(file)) {
        if (ts.isIdentifier(node) && forbidden.has(node.text)) observed.add(node.text);
        if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
          const value = node.moduleSpecifier.text;
          const normalized = value.toLowerCase();
          if (["webviewpanel", "webvieweditor", "editorpane", "views/browser"].some((fragment) => normalized.includes(fragment))) observed.add(value);
        }
      }
    }
    expect([...observed].sort()).toEqual([]);
  });

  it("WB-IVW-03 exposes only the three internal command-router activations in the built-in extension manifest", () => {
    const manifest = JSON.parse(readFileSync(extensionManifestPath, "utf8")) as Record<string, any>;
    const commands = manifest.contributes?.commands?.map((entry: { command: string }) => entry.command).sort();
    expect(manifest.activationEvents?.sort()).toEqual([
      "onCommand:qdevbot.internal.attach",
      "onCommand:qdevbot.internal.detach",
      "onCommand:qdevbot.internal.request",
    ]);
    expect(commands).toEqual(["qdevbot.internal.attach", "qdevbot.internal.detach", "qdevbot.internal.request"]);
    for (const key of ["views", "viewsContainers", "webviewPanels", "customEditors"]) expect(manifest.contributes?.[key]).toBeUndefined();
  });

  it("WB-HOST-01 synchronously creates skeleton before async startup and fatal exposes only Retry, Diagnostics, and Quit", () => {
    const host = sourceFile(hostPath);
    const root = markerOwner(host, "data-qdevbot-primary-workbench");
    const bodyAppend = calls(host, "appendChild").filter((call) => expressionName(call.expression) === "document.body.appendChild" && call.arguments[0]?.getText(host) === root);
    expect(bodyAppend).toHaveLength(1);
    const startup = containingFunction(bodyAppend[0]);
    expect(startup?.body, "root/skeleton creation must occur inside one startup function").toBeDefined();
    directTopLevelInvocation(host, startup!);
    requireStartupSideEffectImport();
    const boundaries = walk(startup!.body!).filter((node) => ts.isAwaitExpression(node) || (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword));
    expect(boundaries.length).toBeGreaterThan(0);
    const firstBoundary = boundaries.sort((left, right) => left.getStart(host) - right.getStart(host))[0];
    const skeletonStates = walk(startup!.body!).filter((node): node is ts.CallExpression => (
      ts.isCallExpression(node)
      && expressionName(node.expression) === `${root}.setAttribute`
      && node.arguments[0]?.getText(host) === '"data-qdevbot-state"'
      && node.arguments[1]?.getText(host) === '"skeleton"'
    ));
    const firstFrameMarks = walk(startup!.body!).filter((node): node is ts.CallExpression => (
      ts.isCallExpression(node)
      && expressionName(node.expression) === "performance.mark"
      && node.arguments[0]?.getText(host) === '"qdevbot-skeleton-painted"'
    ));
    expect(skeletonStates, "the exact root must enter skeleton state once").toHaveLength(1);
    expect(firstFrameMarks, "the startup function must emit one exact first-frame mark").toHaveLength(1);
    expect(bodyAppend[0].getStart(host)).toBeLessThan(firstBoundary.getStart(host));
    expect(skeletonStates[0].getStart(host)).toBeLessThan(firstBoundary.getStart(host));
    expect(firstFrameMarks[0].getStart(host)).toBeLessThan(firstBoundary.getStart(host));
    expect(bodyAppend[0].getStart(host)).toBeLessThan(firstFrameMarks[0].getStart(host));
    const fatalActions = walk(host).flatMap((node) => {
      if (!ts.isVariableDeclaration(node) || !ts.isIdentifier(node.name) || node.name.text !== "fatalActions" || !node.initializer || !ts.isArrayLiteralExpression(node.initializer)) return [];
      return node.initializer.elements.flatMap((element) => ts.isStringLiteral(element) ? [element.text] : []);
    });
    expect(fatalActions).toEqual(["Retry", "Diagnostics", "Quit"]);
    expect(host.getText()).toContain("hostReloadAlreadyRotated = true;\n\t\t\t\trequestedReloadCause = 'webview-crash';");
    expect(host.getText()).toContain("void rotate('webview-crash').then(() =>");
    expect(host.getText()).toContain("webview.recoverFromCrash(slot)");
    const webviewElement = sourceFile(webviewElementPath).getText();
    expect(webviewElement).toContain("recoverFromCrash(recoveryParent: HTMLElement)");
    expect(webviewElement).toContain("else parent.appendChild(replacement)");
    const startupTimeouts = calls(host, "setTimeout").filter((call) => expressionName(call.expression) === "window.setTimeout");
    expect(startupTimeouts, "a WebApp that never reports ready must leave the skeleton for the fatal recovery surface").toHaveLength(1);
    expect(startupTimeouts[0].arguments[1]?.getText(host)).toBe("8000");
    expect(startupTimeouts[0].getText(host)).toContain("showFatalError('QDevBot WebApp did not report ready within 8 seconds.')");
    const startupTimeoutStarts = calls(host, "startRendererStartupTimeout");
    expect(startupTimeoutStarts, "initial mount, renderer reload, product reload, and crash recovery must arm the startup deadline").toHaveLength(4);
    const mount = calls(host, "mountTo");
    expect(mount).toHaveLength(1);
    expect(startupTimeoutStarts.some((call) => call.getStart(host) > mount[0].getStart(host))).toBe(true);
    expect(host.getText()).toContain("if (root.getAttribute('data-qdevbot-state') === 'fatal') return");
    expect(host.getText()).toContain("stopRendererStartupTimeout();");
    expect(host.getText()).toContain("void rotate(cause).catch(error => showFatalError");
    expect(host.getText()).not.toContain("void rotate(cause).then(async");
    const reloadCommands = calls(host, "registerCommand").filter((call) => (
      ts.isStringLiteral(call.arguments[0]) && call.arguments[0].text === "qdevbot.action.reloadInterface"
    ));
    expect(reloadCommands, "Reload Interface must target the body-owned QDevBot WebApp").toHaveLength(1);
    const reloadCommand = reloadCommands[0].getText(host);
    expect(reloadCommand).toContain("await rotate('reload')");
    expect(reloadCommand).toContain("webview.reload()");
    expect(reloadCommand.indexOf("await rotate('reload')")).toBeLessThan(reloadCommand.indexOf("webview.reload()"));
    expect(sourceFile(menubarPath).getText()).toContain("invoke('qdevbot.action.reloadInterface')");
    const closeWindowBindings = calls(host, "registerKeybindingRule").filter((call) => (
      ts.isObjectLiteralExpression(call.arguments[0])
      && call.arguments[0].properties.some((property) => (
        ts.isPropertyAssignment(property)
        && property.name.getText(host) === "id"
        && ts.isStringLiteral(property.initializer)
        && property.initializer.text === "workbench.action.closeWindow"
      ))
    ));
    expect(closeWindowBindings, "QDevBot must own one unconditional Cmd+W close-window binding above stock editor bindings").toHaveLength(1);
    expect(closeWindowBindings[0].arguments[0].getText(host)).toContain("KeyMod.CtrlCmd | KeyCode.KeyW");

    const menubar = sourceFile(menubarPath);
    const nativeCloseItems = walk(menubar).filter((node): node is ts.NewExpression => (
      ts.isNewExpression(node)
      && expressionName(node.expression) === "MenuItem"
      && node.arguments?.some((argument) => ts.isObjectLiteralExpression(argument) && argument.properties.some((property) => (
        ts.isPropertyAssignment(property)
        && property.name.getText(menubar) === "id"
        && ts.isStringLiteral(property.initializer)
        && property.initializer.text === "qdevbot.closeWindow"
      ))) === true
    ));
    expect(nativeCloseItems, "QDevBot must own one native Close Window menu item").toHaveLength(1);
    expect(nativeCloseItems[0].getText(menubar)).toContain("this.closeQdevbotWindow()");
    const nativeCloseMethods = menubar.statements.flatMap((statement) => walk(statement)).filter((node): node is ts.MethodDeclaration => (
      ts.isMethodDeclaration(node) && node.name.getText(menubar) === "closeQdevbotWindow"
    ));
    expect(nativeCloseMethods, "the native menu must close the managed BrowserWindow in the main process").toHaveLength(1);
    expect(nativeCloseMethods[0].getText(menubar)).toContain("this.windowsMainService.getFocusedWindow()");
    expect(nativeCloseMethods[0].getText(menubar)).toContain("this.windowsMainService.getLastActiveWindow()");
    expect(nativeCloseMethods[0].getText(menubar)).toContain("window?.win?.close()");
  });

  it("WB-TERM-SRC-01 gives the advanced terminal a Project-specific accessible name", () => {
    const services = sourceFile(workbenchServicesPath).getText();
    expect(services).toContain("Project Terminal`");
    // The name is the Project folder, so the separator has to be normalized
    // before the split: on Windows `activeProjectPath` is `C:\\...`, and a bare
    // split on '/' hands the whole path back as the folder name.
    expect(services).toContain("input.activeProjectPath.replace(/\\\\/g, '/').split('/').filter(Boolean).at(-1)");
    // The visible Advanced Terminal title in the top bar names the same folder, and clips instead of running
    // under the Back button next to it.
    const host = sourceFile(hostPath);
    const title = walk(host).find((node): node is ts.BinaryExpression => (
      ts.isBinaryExpression(node) && node.left.getText(host) === "terminalTitle.textContent"
    ));
    expect(title?.right.getText(host), "the title splits Windows paths too").toContain("project.path.replace(/\\\\/g, '/').split('/').filter(Boolean).at(-1)");
    const inlineStyle = (element: string) => {
      const assignment = walk(host).find((node): node is ts.BinaryExpression => (
        ts.isBinaryExpression(node) && node.left.getText(host) === `${element}.style.cssText` && ts.isStringLiteral(node.right)
      ));
      return assignment && ts.isStringLiteral(assignment.right) ? assignment.right.text.split(";") : [];
    };
    for (const declaration of ["min-width:0", "overflow:hidden", "text-overflow:ellipsis", "white-space:nowrap"]) {
      expect(inlineStyle("terminalTitle"), `terminal title ${declaration}`).toContain(declaration);
    }
    expect(inlineStyle("terminalContext"), "the terminal context clips its contents").toContain("overflow:hidden");
    // Its inline display:flex would override the hidden attribute, leaving the title and path in the bar after
    // Back to QDevBot; a rule must make hidden win.
    expect(inlineStyle("terminalContext")).toContain("display:flex");
    expect(styleRules(host, "terminalStyle").get("[data-qdevbot-terminal-context][hidden]")?.get("display"), "the hidden terminal context is not displayed")
      .toBe("none!important");
  });

  it("WB-A11Y-SRC-01 preserves a system-color focus boundary on native safety actions", () => {
    const host = sourceFile(hostPath).getText();
    expect(host).toContain("[data-qdevbot-native-stop]:focus-visible");
    expect(host).toContain("[data-qdevbot-native-estop]:focus-visible");
    expect(host).toContain("outline:2px solid Highlight");
    expect(host).toContain("QDevBot WebApp frame was removed unexpectedly.");
    expect(host).toContain("if (!nativeChrome.contains(document.activeElement)) fatal.querySelector<HTMLButtonElement>('[data-qdevbot-fatal-action=\"Retry\"]')?.focus()");
    expect(host).toContain("event.key !== 'F6'");
    expect(host).toContain("terminalBack.focus()");
    const safetyClient = sourceFile(safetyClientPath).getText();
    expect(safetyClient).toContain("dialog.setAttribute('aria-modal', 'true')");
    expect(safetyClient).toContain("requestAnimationFrame(focusAnnouncement)");
  });

  it("WB-MACCTRL-SRC-01 restores Mac title-bar dragging while keeping safety buttons interactive", () => {
    const host = sourceFile(hostPath);
    const mark = calls(host, "setAttribute").find((call) => (
      ts.isStringLiteral(call.arguments[0]) && call.arguments[0].text === "data-qdevbot-macos-titlebar"
    ));
    expect(mark).toBeDefined();
    let guard: ts.Node | undefined = mark?.parent;
    while (guard && !ts.isIfStatement(guard)) guard = guard.parent;
    expect(guard && ts.isIfStatement(guard) ? guard.expression.getText(host) : undefined).toBe("isMacintosh");
    const rules = styleRules(host, "terminalStyle");
    const bar = "[data-qdevbot-safety-chrome][data-qdevbot-macos-titlebar]";
    expect(rules.get(bar)?.get("-webkit-app-region")).toBe("drag");
    expect([...rules].some(([selector, declarations]) => selector.startsWith(`${bar} `)
      && selector.includes("button") && declarations.get("-webkit-app-region") === "no-drag")).toBe(true);
  });

  it("WB-WINCTRL-SRC-01 keeps the native window controls clear and makes the bar the drag region on Windows", () => {
    const host = sourceFile(hostPath);
    const marks = calls(host, "setAttribute").filter((call) => (
      ts.isStringLiteral(call.arguments[0]) && call.arguments[0].text === "data-qdevbot-window-controls"
    ));
    expect(marks, "the native bar is marked once as hosting the window controls").toHaveLength(1);
    let guard: ts.Node | undefined = marks[0].parent;
    while (guard && !ts.isIfStatement(guard)) guard = guard.parent;
    // Only Windows draws the controls over the window (Linux is not a product target), and the guard is
    // Code OSS's own platform flag rather than a user-agent probe.
    expect(guard && ts.isIfStatement(guard) && ts.isIdentifier(guard.expression) ? guard.expression.text : undefined, "the mark is gated on Windows").toBe("isWindows");
    const platformImport = host.statements.find((statement): statement is ts.ImportDeclaration => (
      ts.isImportDeclaration(statement)
      && ts.isStringLiteral(statement.moduleSpecifier)
      && statement.moduleSpecifier.text.endsWith("/base/common/platform.js")
    ));
    const platformBindings = platformImport?.importClause?.namedBindings;
    expect(platformBindings && ts.isNamedImports(platformBindings) ? platformBindings.elements.map((element) => element.name.text) : [], "isWindows comes from Code OSS's platform module")
      .toContain("isWindows");

    const rules = styleRules(host, "terminalStyle");
    const bar = "[data-qdevbot-safety-chrome][data-qdevbot-window-controls]";
    // The right padding is the overlay's width (from the window-controls-overlay environment) plus a margin.
    const reservesOverlay = (value: string | undefined) => ["env(titlebar-area-x", "env(titlebar-area-width", "100vw"].every((part) => (value ?? "").includes(part))
      && (value ?? "").endsWith("!important");
    expect(rules.get(bar)?.get("-webkit-app-region")).toBe("drag");
    // The window's top resize border takes about 7 DIP at the top of a frameless Windows window; the bar's
    // controls start below it instead of losing their top pixels to window resizing.
    expect(Number.parseFloat(rules.get(bar)?.get("padding-top") ?? "0"), "controls start below the top resize band").toBeGreaterThanOrEqual(4);
    expect(reservesOverlay(rules.get(bar)?.get("padding-right")), "the bar's right padding reserves the overlay").toBe(true);
    // The compact rule's own !important padding must not drop the reservation.
    expect(reservesOverlay(rules.get(`${bar}[data-qdevbot-compact]`)?.get("padding-right")), "compact padding reserves the overlay").toBe(true);
    const noDrag = [...rules].find(([selector, declarations]) => selector.startsWith(`${bar} `) && declarations.get("-webkit-app-region") === "no-drag");
    for (const interactive of ["button", "[role=\"status\"]", "[data-qdevbot-terminal-context]"]) {
      expect(noDrag?.[0], `${interactive} stays clickable inside the drag region`).toContain(interactive);
    }

    const compact = walk(host).find((node): node is ts.VariableDeclaration => (
      ts.isVariableDeclaration(node) && node.name.getText(host) === "updateCompactSafetyChrome"
    ));
    const compactCalls = compact?.initializer ? walk(compact.initializer).filter((node): node is ts.CallExpression => ts.isCallExpression(node)) : [];
    const calledName = (call: ts.CallExpression) => expressionName(call.expression).split(".").at(-1);
    const toggled = compactCalls.filter((call) => calledName(call) === "toggleAttribute" && ts.isStringLiteral(call.arguments[0])).map((call) => (call.arguments[0] as ts.StringLiteral).text);
    expect(compactCalls.some((call) => calledName(call) === "getTitlebarAreaRect"), "labels compact by the width left beside the controls").toBe(true);
    expect(toggled).toEqual(expect.arrayContaining(["data-qdevbot-compact", "data-qdevbot-ultracompact", "data-qdevbot-stacked"]));
    expect(calls(host, "addEventListener").some((call) => (
      ts.isStringLiteral(call.arguments[0]) && call.arguments[0].text === "geometrychange" && call.arguments[1]?.getText(host) === "updateCompactSafetyChrome"
    )), "the tiers follow window-controls geometry changes").toBe(true);

    // Nothing but the status text gives way: it ellipsizes, while the safety controls and the terminal
    // launcher never shrink or wrap.
    const windowsRule = (part: string) => [...rules].filter(([selector]) => selector.startsWith(bar) && selector.includes(part)).map(([, declarations]) => declarations);
    const stateRule = windowsRule("[data-qdevbot-safety-state]").find((declarations) => declarations.get("text-overflow") === "ellipsis");
    expect(stateRule?.get("min-width"), "the status text can shrink").toBe("0");
    expect(stateRule?.get("overflow")).toBe("hidden");
    expect(stateRule?.get("white-space")).toBe("nowrap");
    // In Advanced Terminal mode the title and path give way instead: while they are shown the status does not
    // shrink at all (proportional shrink factors would still cut it by a fraction of a pixel, which already
    // ellipsizes it).
    const terminalStateRule = [...rules].find(([selector]) => selector.startsWith(bar) && selector.includes(":has(")
      && selector.includes("[data-qdevbot-terminal-context]:not([hidden])") && selector.endsWith("[data-qdevbot-safety-state]"))?.[1];
    expect(terminalStateRule?.get("flex-shrink"), "while the terminal context is shown, the status does not shrink").toBe("0");
    const fixedRule = windowsRule("[data-qdevbot-native-estop]").find((declarations) => declarations.get("flex-shrink") === "0");
    expect(fixedRule, "Stop and Emergency Stop never shrink").toBeDefined();
    expect(fixedRule?.get("white-space")).toBe("nowrap");
    expect([...rules].find(([selector, declarations]) => declarations === fixedRule)?.[0]).toContain("[data-qdevbot-native-stop]");
    // When even the shortest labels do not fit beside the window controls, the content moves below them.
    const stacked = windowsRule("[data-qdevbot-stacked]").find((declarations) => declarations.has("flex-wrap"));
    expect(stacked?.get("flex-wrap")).toBe("wrap");
    expect(stacked?.get("padding-top"), "stacked content starts below the window controls").toContain("env(titlebar-area-height");
    expect(compactCalls.some((call) => calledName(call) === "getBoundingClientRect"), "stacking is decided by measuring the unstacked bar").toBe(true);
    // Panels placed below the bar follow its measured height.
    expect(walk(host).some((node) => ts.isNewExpression(node) && node.expression.getText(host) === "ResizeObserver"), "the bar height is observed").toBe(true);
    expect(calls(host, "setProperty").some((call) => ts.isStringLiteral(call.arguments[0]) && call.arguments[0].text === "--qdevbot-safety-chrome-height")).toBe(true);
    const panelRule = [...rules].find(([selector]) => selector.endsWith(".part.panel"));
    expect(panelRule?.[1].get("inset"), "the Advanced Terminal panel starts below the bar").toContain("var(--qdevbot-safety-chrome-height");
    const fatal = walk(host).find((node): node is ts.BinaryExpression => ts.isBinaryExpression(node) && node.left.getText(host) === "fatal.style.cssText");
    expect((fatal && ts.isStringLiteral(fatal.right) ? fatal.right.text.split(";") : []).find((declaration) => declaration.startsWith("inset:")), "the fatal panel starts below the bar")
      .toContain("var(--qdevbot-safety-chrome-height");
    // The launcher collapses to an icon at the narrowest tier and keeps its name and a tooltip.
    expect(windowsRule("[data-qdevbot-advanced-terminal]::after").some((declarations) => declarations.get("content") === "'>_'")).toBe(true);
    expect(walk(host).some((node) => (
      ts.isBinaryExpression(node) && node.left.getText(host) === "terminalLauncher.title" && ts.isStringLiteral(node.right) && node.right.text === "Advanced Terminal"
    )), "the launcher has a tooltip").toBe(true);
    // macOS keeps its traffic-light inset: the bar's left padding is still chosen for macOS in the safety chrome.
    const chromeStyle = walk(sourceFile(safetyClientPath)).find((node): node is ts.BinaryExpression => (
      ts.isBinaryExpression(node) && node.left.getText() === "chrome.style.cssText"
    ));
    expect(chromeStyle?.right.getText()).toMatch(/Macintosh[\s\S]*84px/);
  });

  it("WB-SAFE-POINTER-SRC-01 keeps the native safety dialogs and fatal actions clickable in Advanced Terminal mode", () => {
    const host = sourceFile(hostPath);
    expect(host.getText(), "Advanced Terminal passes the mouse through the primary root").toContain("root.style.pointerEvents = 'none'");
    const safetyClient = sourceFile(safetyClientPath);
    const factory = walk(safetyClient).find((node): node is ts.FunctionDeclaration => (
      ts.isFunctionDeclaration(node) && node.name?.text === "createConfirmationDialog"
    ));
    const optsIn = factory && walk(factory).some((node) => (
      ts.isBinaryExpression(node)
      && node.operatorToken.kind === ts.SyntaxKind.EqualsToken
      && node.left.getText(safetyClient) === "dialog.style.pointerEvents"
      && ts.isStringLiteral(node.right) && node.right.text === "auto"
    ));
    expect(optsIn, "Stop and Emergency Stop confirmations opt back in to pointer events").toBe(true);
    // Electron cuts window-drag regions by geometry, ignoring stacking: a modal or panel that overlaps the
    // Windows top bar must be a no-drag hole itself.
    const noDrag = factory && walk(factory).some((node) => (
      ts.isCallExpression(node)
      && node.expression.getText(safetyClient) === "dialog.style.setProperty"
      && node.arguments.length === 2
      && ts.isStringLiteral(node.arguments[0]) && node.arguments[0].text === "-webkit-app-region"
      && ts.isStringLiteral(node.arguments[1]) && node.arguments[1].text === "no-drag"
    ));
    expect(noDrag, "Stop and Emergency Stop confirmations are no-drag").toBe(true);
    const fatalStyle = walk(host).find((node): node is ts.BinaryExpression => (
      ts.isBinaryExpression(node) && node.left.getText(host) === "fatal.style.cssText"
    ));
    const fatalDeclarations = fatalStyle && ts.isStringLiteral(fatalStyle.right) ? fatalStyle.right.text.split(";") : [];
    expect(fatalDeclarations, "the fatal panel's Retry/Diagnostics/Quit stay clickable").toContain("pointer-events:auto");
    expect(fatalDeclarations, "the fatal panel is no-drag").toContain("-webkit-app-region:no-drag");
  });

  it("WB-SAFE-INACTIVE-SRC-01 explains and visibly de-emphasizes unavailable safety actions", () => {
    const safetyClient = sourceFile(safetyClientPath);
    // A style rule on :disabled, so it holds whatever disabled the actions (no control, stopping, Emergency Stop).
    const rules = styleRules(safetyClient, "inactiveStyle");
    const both = rules.get("[data-qdevbot-native-stop]:disabled, [data-qdevbot-native-estop]:disabled");
    expect(both?.get("cursor"), "disabled safety actions show the not-allowed cursor").toBe("not-allowed!important");
    const background = both?.get("background")?.replace("!important", "") ?? "";
    const color = both?.get("color")?.replace("!important", "") ?? "";
    for (const live of ["#b42318", "#273449"]) expect(background, "a disabled safety action does not keep its live colour").not.toBe(live);
    expect(contrastRatio(color, background), "disabled labels stay legible").toBeGreaterThanOrEqual(4.5);
    // The same box in both states, so starting or ending control does not move the bar.
    for (const [selector, declarations] of rules) {
      if (!selector.includes(":disabled")) continue;
      for (const property of declarations.keys()) {
        expect(property, `${selector} keeps the size`).not.toMatch(/^(padding.*|margin.*|border|border-width|border-(top|right|bottom|left)(-width)?|font.*|width|height|line-height)$/);
      }
    }
    // They say why (hover tooltip, and the accessible description) and keep their accessible names.
    expect(literalStrings(safetyClient)).toContain("No Experiment holds control");
    const titledWithReason = walk(safetyClient).some((node) => (
      ts.isBinaryExpression(node)
      && node.operatorToken.kind === ts.SyntaxKind.EqualsToken
      && node.left.getText(safetyClient) === "button.title"
      && node.right.getText(safetyClient) === "reason"
    ));
    expect(titledWithReason, "a disabled safety action's title is the reason").toBe(true);
    const nameWrites = calls(safetyClient, "setAttribute").filter((call) => (
      ["stop", "estop"].includes(expressionName(call.expression).split(".")[0])
      && ts.isStringLiteral(call.arguments[0]) && call.arguments[0].text === "aria-label"
    ));
    expect(nameWrites.map((call) => call.arguments[1].getText(safetyClient)), "accessible names never change").toEqual(["'Stop Experiment'", "'Emergency Stop'"]);
  });

  it("WB-TERM-FEEDBACK-SRC-01 answers every Advanced Terminal click in the bar and leaves no stale message", () => {
    const host = sourceFile(hostPath);
    const handler = calls(host, "addEventListener").find((call) => (
      expressionName(call.expression) === "terminalLauncher.addEventListener"
      && ts.isStringLiteral(call.arguments[0]) && call.arguments[0].text === "click"
    ));
    expect(handler, "the Advanced Terminal click handler").toBeDefined();
    const notices = calls(handler!, "notify")
      .filter((call) => expressionName(call.expression) === "safetyChrome.notify")
      .map((call) => call.arguments[0].getText(host));
    expect(notices, "launching, cleared once the terminal is open, no Project, any other failure").toEqual([
      "'Opening Advanced Terminal…'", "null", "'Open a Project first'", "'Advanced Terminal did not open'",
    ]);
    const clearsLastError = calls(handler!, "removeAttribute").some((call) => (
      expressionName(call.expression) === "root.removeAttribute"
      && ts.isStringLiteral(call.arguments[0]) && call.arguments[0].text === "data-qdevbot-terminal-error"
    ));
    expect(clearsLastError, "a new click clears the previous click's error").toBe(true);
    // The notice is the safety status text (role=status, aria-live): it expires and never enables or
    // disables a safety action.
    const safetyClient = sourceFile(safetyClientPath);
    const notify = walk(safetyClient).find((node): node is ts.MethodDeclaration => (
      ts.isMethodDeclaration(node) && node.name.getText(safetyClient) === "notify"
    ));
    expect(notify, "the safety chrome shows notices").toBeDefined();
    expect(calls(notify!, "setTimeout"), "a notice expires").toHaveLength(1);
    expect(walk(notify!).some((node) => ts.isIdentifier(node) && ["stop", "estop", "render"].includes(node.text)), "a notice changes only the status text").toBe(false);
  });

  it("WB-HOST-02 owns exact macOS Command-W and Command-Q before nested WebContents can consume them", () => {
    const application = sourceFile(applicationPath);
    const inputListeners = calls(application, "on").filter((call) => (
      ts.isStringLiteral(call.arguments[0]) && call.arguments[0].text === "before-input-event"
    ));
    expect(inputListeners, "QDevBot must register one native input boundary for every WebContents").toHaveLength(1);
    const listener = inputListeners[0];
    let guard: ts.Node | undefined = listener.parent;
    while (guard && !ts.isIfStatement(guard)) guard = guard.parent;
    expect(guard?.getText(application)).toContain("this.productService.applicationName === 'qdevbot-desktop' && isMacintosh");
    const source = listener.getText(application);
    for (const required of [
      "input.type !== 'keyDown'",
      "const key = input.key.toLowerCase()",
      "key !== 'q' && key !== 'w'",
      "!input.meta",
      "input.control || input.alt || input.shift || input.isAutoRepeat",
      "void app.emit('qdevbot-quit-requested')",
      "BrowserWindow.fromWebContents(contents)",
      "BrowserWindow.fromWebContents(contents.hostWebContents)",
      "event.preventDefault()",
      "owner.close()",
    ]) expect(source).toContain(required);
  });

  it("WB-FIRSTFRAME-SRC-01 keeps QDevBot hidden until its branded renderer reports ready", () => {
    const windows = sourceFile(windowsPath);
    const defaults = walk(windows).find((node): node is ts.FunctionDeclaration => (
      ts.isFunctionDeclaration(node) && node.name?.text === "defaultBrowserWindowOptions"
    ));
    expect(defaults?.getText(windows)).toContain("show: productService.applicationName === 'qdevbot-desktop' ? false");
    expect(defaults?.getText(windows)).toContain("productService.applicationName === 'qdevbot-desktop' ? { backgroundThrottling: false } : {}");

    const implementation = sourceFile(windowImplPath);
    const methods = walk(implementation).filter((node): node is ts.MethodDeclaration => ts.isMethodDeclaration(node));
    const applyState = methods.find((node) => node.name.getText(implementation) === "applyState");
    const setReady = methods.find((node) => node.name.getText(implementation) === "setReady");
    expect(applyState?.getText(implementation)).toContain("showWindow = true");
    expect(applyState?.getText(implementation)).toContain("if (showWindow) this._win?.show()");
    expect(implementation.getText()).toContain("this.applyState(this.windowState, hasMultipleDisplays, productService.applicationName !== 'qdevbot-desktop')");
    expect(setReady?.getText(implementation)).toContain("this.productService.applicationName === 'qdevbot-desktop'");
    expect(setReady?.getText(implementation)).toContain("this._win.show()");
  });

  it("WB-PROTOCOL-SRC-01 leaves the verified Windows URL registration under installer ownership", () => {
    const listener = sourceFile(electronUrlListenerPath).getText();
    expect(listener).toContain("isWindows && productService.applicationName !== 'qdevbot-desktop'");
    expect(listener).toContain("app.setAsDefaultProtocolClient(productService.urlProtocol, process.execPath, windowsParameters)");
  });

  it("WB-MENU-SRC-01 gives the safe Quit action a stable native menu identity", () => {
    const menubar = sourceFile(menubarPath);
    const quitItems = walk(menubar).filter((node): node is ts.NewExpression => (
      ts.isNewExpression(node)
      && expressionName(node.expression) === "MenuItem"
      && node.arguments?.some((argument) => ts.isObjectLiteralExpression(argument) && argument.properties.some((property) => (
        ts.isPropertyAssignment(property)
        && property.name.getText(menubar) === "id"
        && ts.isStringLiteral(property.initializer)
        && property.initializer.text === "qdevbot.quit"
      ))) === true
    ));
    expect(quitItems).toHaveLength(1);
    expect(quitItems[0].getText(menubar)).toContain("qdevbot-quit-requested");
    expect(quitItems[0].getText(menubar)).toContain("CommandOrControl+Q");
    expect(menubar.getText()).toContain("fileMenu.append(quitItem)");
    const application = sourceFile(applicationPath).getText();
    expect(application).toContain("await this.shutdownQdevbotSupervisor()");
    expect(application).toContain("Leave Running");
    expect(application).toContain("if (choice.response === 2)");
    // Quit waits for the supervisor's acknowledgement (its authenticated
    // connection closing after cleanup) through client.shutdown(), disposes
    // the client only once that is confirmed, and tells an unconfirmed close
    // apart from a failed safety stop in the dialog.
    const shutdownStart = application.indexOf("private async shutdownQdevbotSupervisor()");
    const shutdownEnd = application.indexOf("private async requestQdevbotQuit()");
    expect(shutdownStart).toBeGreaterThan(-1);
    const shutdown = application.slice(shutdownStart, shutdownEnd);
    const wait = shutdown.indexOf("await client.shutdown(30_000)");
    const dispose = shutdown.indexOf("client.dispose()");
    expect(wait).toBeGreaterThan(-1);
    expect(dispose).toBeGreaterThan(wait);
    expect(shutdown).not.toContain("client.request(");
    expect(application).toContain("error.name === 'QdevbotSupervisorCloseUnconfirmed'");
    expect(application).toContain("QDevBot could not confirm that its background service finished closing.");
    expect(application).toContain("Try Quit again in a moment.");
    const client = sourceFile(mainSupervisorClientPath).getText();
    expect(client).toContain("error.name = 'QdevbotSupervisorCloseUnconfirmed';");
    expect(client).toContain("async shutdown(timeoutMs: number): Promise<void> {");
    expect(client).toContain("this.request('desktop.supervisor.shutdown', {}, timeoutMs)");
    expect(client).toContain("export function readQdevbotSupervisorPid(");
    expect(client).toContain("export function qdevbotSupervisorResidue(");
    expect(client).not.toContain("qdevbotProcessIsAlive");
    expect(client).toContain("if (!this.shutdownInProgress) this.scheduleReconnect(250);");
  });

  it("WB-SAFE-SRC-01 constructs the outer typed safety client before any WebApp or extension-host work", () => {
    const host = sourceFile(hostPath);
    const imports = host.statements.filter(ts.isImportDeclaration).map((node) => ({
      module: ts.isStringLiteral(node.moduleSpecifier) ? node.moduleSpecifier.text : "",
      names: node.importClause?.namedBindings && ts.isNamedImports(node.importClause.namedBindings)
        ? node.importClause.namedBindings.elements.map((entry) => entry.name.text)
        : [],
    }));
    const safetyImports = imports.filter((entry) => entry.names.some((name) => name.toLowerCase().includes("safety")));
    expect(safetyImports).toHaveLength(1);
    expect(safetyImports[0].module).toContain("qdevbotSafetyClient");
    const clients = calls(host, "createQdevbotSafetyClient");
    expect(clients).toHaveLength(1);
    const clientBinding = stableConstBinding(clients[0], host, "typed safety client");
    const safety = calls(host, "createQdevbotSafetyChrome");
    const webview = calls(host, "createWebviewElement");
    expect(safety).toHaveLength(1);
    expect(webview).toHaveLength(1);
    expect(safety[0].arguments.filter((argument) => ts.isIdentifier(argument) && argument.text === clientBinding.name), "the exact typed safety-client binding must flow directly into native chrome once").toHaveLength(1);
    const clientReferences = walk(host).filter((node): node is ts.Identifier => ts.isIdentifier(node) && node.text === clientBinding.name);
    expect(clientReferences, "the typed safety client may exist only at its definition and direct native-chrome use; aliases or decoy flows are rejected").toHaveLength(2);
    expect(containingFunction(clients[0])).toBe(containingFunction(safety[0]));
    expect(containingFunction(safety[0])).toBe(containingFunction(webview[0]));
    expect(clients[0].getStart(host)).toBeLessThan(safety[0].getStart(host));
    expect(safety[0].getStart(host)).toBeLessThan(webview[0].getStart(host));
  });

  it("WB-SAFE-CHROME-SRC-01 refreshes native safety state from real control lifecycle events", () => {
    const events = literalStrings(sourceFile(safetyClientPath));
    expect(events).toContain("experiment.control.ready");
    expect(events).toContain("experiment.control.safety-only.ready");
    expect(events).toContain("runtime.recovered");
    expect(events).not.toContain("experiment.started");
    expect(events).toContain("This bypasses the Agent and the notebook, aborts control immediately, and reconciles final instrument state.");
  });

  it("WB-SAFE-MAIN-SRC-01 routes native safety through validated main-frame IPC and the direct supervisor socket", () => {
    const application = sourceFile(applicationPath);
    const client = sourceFile(mainSupervisorClientPath);
    const applicationImports = application.statements.filter(ts.isImportDeclaration).map((node) => (
      ts.isStringLiteral(node.moduleSpecifier) ? node.moduleSpecifier.text : ""
    ));
    expect(applicationImports.filter((value) => value === "./qdevbotMainSupervisorClient.js")).toHaveLength(1);
    expect(applicationImports.filter((value) => value === "./qdevbotSafetyMain.js")).toHaveLength(1);
    const clients = walk(application).filter((node): node is ts.NewExpression => (
      ts.isNewExpression(node) && node.expression.getText(application) === "QdevbotMainSupervisorClient"
    ));
    expect(clients, "Electron main must construct exactly one direct supervisor client").toHaveLength(1);
    const handlers = calls(application, "handle").filter((call) => (
      expressionName(call.expression) === "validatedIpcMain.handle"
      && ts.isStringLiteral(call.arguments[0])
      && call.arguments[0].text === "vscode:qdevbotSafety"
    ));
    expect(handlers, "native safety must cross validated main-frame IPC exactly once").toHaveLength(1);
    const terminalHandlers = calls(application, "handle").filter((call) => (
      expressionName(call.expression) === "validatedIpcMain.handle"
      && ts.isStringLiteral(call.arguments[0])
      && call.arguments[0].text === "vscode:qdevbotCanonicalProjectPath"
    ));
    expect(terminalHandlers, "terminal Project authorization must cross its own validated main-frame IPC exactly once").toHaveLength(1);
    expect(calls(terminalHandlers[0]!, "request").flatMap((call) => (
      ts.isStringLiteral(call.arguments[0]) ? [call.arguments[0].text] : []
    ))).toEqual(["desktop.state.get"]);
    const requestMethods = calls(application, "request").flatMap((call) => (
      ts.isStringLiteral(call.arguments[0]) ? [call.arguments[0].text] : []
    ));
    expect(requestMethods.sort()).toEqual([
      "desktop.state.get",
      "desktop.state.get",
      "experiment.emergencyStop",
      "experiment.stop",
      "experiment.stop.preview",
    ]);
    // The shutdown request lives in the client (client.shutdown()), which is
    // the only place that may send it.
    expect(calls(client, "request").flatMap((call) => (
      ts.isStringLiteral(call.arguments[0]) ? [call.arguments[0].text] : []
    ))).toEqual(["desktop.supervisor.shutdown"]);
    const clientImports = client.statements.filter(ts.isImportDeclaration).map((node) => (
      ts.isStringLiteral(node.moduleSpecifier) ? node.moduleSpecifier.text : ""
    ));
    expect(clientImports).toContain("node:net");
    expect(clientImports).toContain("node:child_process");
    expect(literalStrings(client)).toContain("1.0.0");
    const spawnCalls = calls(client, "spawn");
    expect(spawnCalls, "Electron main may launch only the supervisor and its attested Windows pipe proxy").toHaveLength(2);
    const spawnLiteralSets = spawnCalls.map((call) => new Set(walk(call).flatMap((node) => (
      ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node) ? [node.text] : []
    ))));
    expect(spawnLiteralSets.filter((strings) => strings.has("--proxy-pipe")), "Windows pipe access must use the attested helper").toHaveLength(1);
    expect(spawnLiteralSets.filter((strings) => strings.has("--mode") && strings.has("desktop-supervisor")), "Electron main must own exactly one supervisor launch path").toHaveLength(1);
    expect(literalStrings(client)).toContain("qdevbot-windows-sandbox-host.exe");
    expect(literalStrings(client)).toContain("INSTALL-MANIFEST.json");
    expect(calls(client, "createConnection")).toHaveLength(1);
    const readFileTargets = calls(client, "readFileSync").map((call) => call.arguments[0]?.getText(client));
    expect(readFileTargets.filter((target) => target === "this.pidPath"), "Electron main must attest the supervisor PID file before trusting the endpoint").toHaveLength(1);
    expect(readFileTargets.filter((target) => target === "attestationPath"), "Electron main must read the Windows proxy attestation once").toHaveLength(1);
    expect(readFileTargets.filter((target) => target === "executable"), "Electron main must hash the Windows proxy executable once").toHaveLength(1);
    expect(readFileTargets.filter((target) => target === "manifestPath"), "Electron main must read the installed extension identity once").toHaveLength(1);
    expect(client.getFullText()).toContain("QDEVBOT_DESKTOP_BUILD_ID: this.supervisorBuildId");
    expect(sourceFile(extensionEntryPath).getFullText()).toContain(
      "spawnSupervisorIfMissing: context.extensionMode !== vscode.ExtensionMode.Production",
    );
    const processKills = calls(client, "kill").filter((call) => call.expression.getText(client) === "process.kill");
    // One liveness probe (signal 0), the attested PID on connect. Quit does
    // not probe a PID (a reused PID must not block it) and Electron main never
    // signals a supervisor.
    expect(processKills, "Electron main must require the attested supervisor PID to be live").toHaveLength(1);
    expect(processKills.map((call) => call.arguments[1]?.getText(client))).toEqual(["0"]);
    expect(calls(client, "write")).toHaveLength(1);
    const safetyClient = sourceFile(safetyClientPath).getFullText();
    expect(safetyClient).toContain("if (!current.projectId || !current.experimentId) await refresh();");
    expect(safetyClient).toContain("render({ state: 'checking', projectId: null, experimentId: null });");
  });

  it("WB-NOTIFY-SRC-01 subscribes Electron main directly and delivers validated notification clicks through the fixed native channel", () => {
    const application = sourceFile(applicationPath);
    const imports = application.statements.filter(ts.isImportDeclaration).map((node) => (
      ts.isStringLiteral(node.moduleSpecifier) ? node.moduleSpecifier.text : ""
    ));
    expect(imports.filter((value) => value === "./qdevbotBackgroundNotifications.js")).toHaveLength(1);
    const notifications = walk(application).filter((node): node is ts.NewExpression => (
      ts.isNewExpression(node) && node.expression.getText(application) === "QdevbotBackgroundNotifications"
    ));
    expect(notifications, "Electron main must construct one background event mapper").toHaveLength(1);
    expect(calls(application, "onEvent").filter((call) => expressionName(call.expression) === "client.onEvent"), "the mapper must subscribe to the direct supervisor client").toHaveLength(1);
    expect(calls(application, "send").filter((call) => (
      expressionName(call.expression) === "window.webContents.send"
      && ts.isStringLiteral(call.arguments[0])
      && call.arguments[0].text === "vscode:qdevbotDeepLink"
    )), "notification activation must use the one fixed native deep-link channel").toHaveLength(1);
    expect(walk(application).filter((node): node is ts.NewExpression => ts.isNewExpression(node) && node.expression.getText(application) === "Notification")).toHaveLength(1);
  });

  it("WB-DEEP-SRC-02 sends rejected OS URLs only to the fixed branded safe-state channel", () => {
    const application = sourceFile(applicationPath);
    const host = sourceFile(hostPath);
    const services = sourceFile(join(preparedRoot, "src/vs/workbench/contrib/qdevbot/electron-sandbox/qdevbotWorkbenchServices.ts"));
    const sends = calls(application, "sendToFocused").filter((call) => (
      expressionName(call.expression) === "windowsMainService.sendToFocused"
      && ts.isStringLiteral(call.arguments[0])
      && call.arguments[0].text === "vscode:qdevbotDeepLinkSafeState"
    ));
    expect(sends, "Electron main must emit one payload-free safe-state signal for invalid URLs").toHaveLength(1);
    expect(literalStrings(services).filter((value) => value === "vscode:qdevbotDeepLinkSafeState")).toHaveLength(2);
    expect(literalStrings(host).filter((value) => value === "deep-link-safe-state")).toHaveLength(1);
  });

  it("WB-DEEP-SRC-03 exposes only fixed, identifier-free navigation states in the native window title", () => {
    const host = sourceFile(hostPath);
    const source = host.getFullText();
    const webviewMain = readFileSync(join(repositoryRoot, "desktop/webview/src/app/main.tsx"), "utf8");
    const webviewTransport = readFileSync(join(repositoryRoot, "desktop/webview/src/transport/vscode.ts"), "utf8");
    expect(source).toContain("type NativeNavigationState = 'clear' | 'invalid-link' | 'not-found'");
    expect(source).toContain("if (state !== 'clear' && state !== 'invalid-link' && state !== 'not-found') return;");
    expect(source).toContain("desiredProductTitle = nativeNavigationTitles[state]");
    expect(source).toContain("if (document.title !== desiredProductTitle) document.title = desiredProductTitle");
    expect(source).toContain("clear: productTitle");
    expect(source).toContain("'invalid-link': `${productTitle} - invalid link - safe state`");
    expect(source).toContain("'not-found': `${productTitle} - item not found - safe state`");
    expect(webviewMain).toContain('const state = store.getState().deepLinkSafeState ?? "clear"');
    expect(webviewMain).toContain("transport.setNativeNavigationState(state)");
    expect(webviewMain).toContain("store.subscribe(syncNativeNavigationState)");
    expect(webviewTransport).toContain('api.postMessage({ channel: "native-navigation-state", state })');
    expect(source).not.toContain("missing-cold-project");
    expect(source).not.toContain("missing-cold-experiment");
    expect(source).not.toContain("missing-cold-session");
  });

  it("WB-CSP-SRC-01 emits the exact nonce policy and explicit form-capable content options", () => {
    const host = sourceFile(hostPath);
    const webviewCalls = calls(host, "createWebviewElement");
    expect(webviewCalls).toHaveLength(1);
    const webviewBinding = stableSingleAssignmentBinding(webviewCalls[0], host, "IWebviewElement");
    const webviewIdentifier = webviewBinding.name;
    const mountCalls = calls(host, "mountTo").filter((call) => expressionName(call.expression) === `${webviewIdentifier}.mountTo`);
    expect(mountCalls, "the exact createWebviewElement value must be the sole mounted IWebviewElement").toHaveLength(1);
    const options = explicitContentOptions(host, webviewIdentifier);
    expect(objectBoolean(options, "allowScripts")).toBe(true);
    expect(objectBoolean(options, "allowForms")).toBe(true);
    expect(objectBoolean(options, "enableCommandUris")).toBe(false);
    const policyTemplate = assignedTemplate(host, webviewIdentifier);
    expect(policyTemplate.getText(host)).toContain('<html lang="en">');
    expect(policyTemplate.getText(host)).toContain("<title>QDevBot Desktop</title>");
    const htmlAssignments = walk(host).filter((node): node is ts.BinaryExpression => (
      ts.isBinaryExpression(node) && expressionName(node.left as ts.Expression) === `${webviewIdentifier}.html`
    ));
    expect(htmlAssignments).toHaveLength(1);
    expect(containingFunction(webviewCalls[0])).toBe(containingFunction(options.parent));
    expect(containingFunction(options.parent)).toBe(containingFunction(htmlAssignments[0]));
    expect(containingFunction(htmlAssignments[0])).toBe(containingFunction(mountCalls[0]));
    expect(options.parent.getStart(host)).toBeLessThan(mountCalls[0].getStart(host));
    expect(htmlAssignments[0].getStart(host)).toBeLessThan(mountCalls[0].getStart(host));
    expect(normalizedCspFromTemplate(policyTemplate, host, webviewIdentifier)).toEqual([
      ["base-uri", ["'none'"]],
      ["connect-src", ["'none'"]],
      ["default-src", ["'none'"]],
      ["font-src", ["__QDB_CSP_SOURCE__"]],
      ["form-action", ["'none'"]],
      ["frame-src", ["http://127.0.0.1:*", "http://localhost:*"]],
      ["img-src", ["__QDB_CSP_SOURCE__", "data:"]],
      ["object-src", ["'none'"]],
      ["script-src", ["'nonce-__QDB_NONCE__'"]],
      ["style-src-attr", ["'unsafe-inline'"]],
      ["style-src-elem", ["__QDB_CSP_SOURCE__", "'nonce-__QDB_NONCE__'"]],
    ]);
    const nonceExpressions = policyTemplate.templateSpans.map((span) => span.expression.getText(host)).filter((value) => value === "nonce");
    expect(nonceExpressions).toHaveLength(2);
    const nonceDeclarations = walk(host).filter((node): node is ts.VariableDeclaration => (
      ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.name.text === "nonce"
    ));
    expect(nonceDeclarations, "the CSP nonce must have one unshadowed binding").toHaveLength(1);
    expect(ts.isVariableDeclarationList(nonceDeclarations[0].parent) && (nonceDeclarations[0].parent.flags & ts.NodeFlags.Const) !== 0, "the CSP nonce must be immutable").toBe(true);
    expect(walk(host).filter((node): node is ts.Identifier => ts.isIdentifier(node) && node.text === "nonce" && isIdentifierWrite(node)), "the CSP nonce must never be reassigned").toEqual([]);
    const webviewReferences = walk(host).filter((node): node is ts.Identifier => ts.isIdentifier(node) && node.text === webviewIdentifier);
    const allowedWebviewUses = new Set(["contentOptions", "html", "mountTo", "cspSource", "reload", "recoverFromCrash"]);
    for (const reference of webviewReferences) {
      if (reference === webviewBinding.identifier || isIdentifierWrite(reference)) continue;
      expect(ts.isPropertyAccessExpression(reference.parent) && reference.parent.expression === reference && allowedWebviewUses.has(reference.parent.name.text), `IWebviewElement has an untraceable alias/escape at ${reference.getStart(host)}`).toBe(true);
    }
  });

  it("WB-JUPYTER-COOKIE-SRC-01 removes only legacy port-named localhost login cookies", () => {
    const application = sourceFile(applicationPath).getText();
    expect(application).toContain("this.removeLegacyQdevbotJupyterCookies();");
    expect(application).toContain("cookies.get({ domain: 'localhost' })");
    expect(application).toContain("/^username-localhost-(\\d{1,5})$/");
    expect(application).toContain("cookie.domain === 'localhost' && cookie.path === '/' && cookie.httpOnly");
    expect(application).toContain("port > 0 && port <= 65535");
    expect(application).toContain("cookies.remove(`${cookie.secure ? 'https' : 'http'}://localhost/`, cookie.name)");
  });
});
