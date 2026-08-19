import { readdirSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import ts from "typescript";
import { describe, expect, it } from "vitest";
import { fileURLToPath } from "node:url";

const sourceRoot = resolve(fileURLToPath(new URL("../../desktop/webview/src", import.meta.url)));

type InventoryEntry = {
  file: string;
  node: ts.JsxOpeningLikeElement;
  sourceFile: ts.SourceFile;
  checker: ts.TypeChecker;
};

function tsxFiles(directory: string): string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const path = join(directory, entry.name);
    return entry.isDirectory() ? tsxFiles(path) : entry.isFile() && entry.name.endsWith(".tsx") ? [path] : [];
  });
}

function jsxInventory(): { forms: InventoryEntry[]; styles: InventoryEntry[] } {
  const forms: InventoryEntry[] = [];
  const styles: InventoryEntry[] = [];
  const paths = tsxFiles(sourceRoot);
  const program = ts.createProgram(paths, {
    allowJs: false,
    jsx: ts.JsxEmit.ReactJSX,
    module: ts.ModuleKind.NodeNext,
    moduleResolution: ts.ModuleResolutionKind.NodeNext,
    noEmit: true,
    skipLibCheck: true,
    target: ts.ScriptTarget.ES2022,
  });
  const checker = program.getTypeChecker();
  for (const path of paths) {
    const sourceFile = program.getSourceFile(path);
    if (!sourceFile) throw new Error(`TypeScript Program omitted ${path}`);
    const visit = (node: ts.Node): void => {
      if (ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) {
        const entry = { file: relative(sourceRoot, path).replaceAll("\\", "/"), node, sourceFile, checker };
        if (node.tagName.getText(sourceFile) === "form") forms.push(entry);
        if (node.attributes.properties.some((property) => ts.isJsxAttribute(property) && property.name.getText(sourceFile) === "style")) {
          styles.push(entry);
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(sourceFile);
  }
  return { forms, styles };
}

function attribute(entry: InventoryEntry, name: string): ts.JsxAttribute | undefined {
  return entry.node.attributes.properties.find(
    (property): property is ts.JsxAttribute => ts.isJsxAttribute(property) && property.name.getText(entry.sourceFile) === name,
  );
}

function staticAttributeValue(entry: InventoryEntry, name: string): string | null {
  const initializer = attribute(entry, name)?.initializer;
  if (!initializer) return null;
  if (ts.isStringLiteral(initializer)) return initializer.text;
  if (ts.isJsxExpression(initializer) && initializer.expression && ts.isStringLiteral(initializer.expression)) return initializer.expression.text;
  return null;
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

function handlerFunction(entry: InventoryEntry): ts.ArrowFunction | ts.FunctionExpression | ts.FunctionDeclaration {
  const onSubmit = attribute(entry, "onSubmit");
  expect(onSubmit, `${entry.file} form must have onSubmit`).toBeDefined();
  const initializer = onSubmit?.initializer;
  expect(initializer ? ts.isJsxExpression(initializer) : false, `${entry.file} onSubmit must be a JSX expression`).toBe(true);
  if (!initializer || !ts.isJsxExpression(initializer) || !initializer.expression) {
    throw new Error(`${entry.file} onSubmit must contain a JSX expression`);
  }
  const expression = initializer.expression;
  if (ts.isArrowFunction(expression) || ts.isFunctionExpression(expression)) return expression;
  if (ts.isIdentifier(expression)) {
    const symbol = entry.checker.getSymbolAtLocation(expression);
    expect(symbol, `${entry.file} must lexically resolve ${expression.text} at this exact JSX onSubmit`).toBeDefined();
    if (!symbol) throw new Error(`${entry.file} could not resolve ${expression.text}`);
    const declarations = symbol.declarations ?? [];
    expect(declarations, `${entry.file} ${expression.text} must have one unambiguous lexical declaration`).toHaveLength(1);
    const declaration = declarations[0];
    expect(declaration?.getSourceFile(), `${entry.file} ${expression.text} must be declared in the same module`).toBe(entry.sourceFile);
    let found: ts.ArrowFunction | ts.FunctionExpression | ts.FunctionDeclaration | undefined;
    if (declaration && ts.isFunctionDeclaration(declaration) && declaration.body) {
      found = declaration;
    } else if (declaration && ts.isVariableDeclaration(declaration)) {
      const declarationList = declaration.parent;
      expect(ts.isVariableDeclarationList(declarationList) && (declarationList.flags & ts.NodeFlags.Const) !== 0,
        `${entry.file} ${expression.text} must be a direct const binding`).toBe(true);
      expect(declaration.initializer && (ts.isArrowFunction(declaration.initializer) || ts.isFunctionExpression(declaration.initializer)),
        `${entry.file} ${expression.text} cannot resolve through a mutable alias`).toBe(true);
      if (declaration.initializer && (ts.isArrowFunction(declaration.initializer) || ts.isFunctionExpression(declaration.initializer))) {
        found = declaration.initializer;
      }
    }
    expect(found, `${entry.file} must define the lexically resolved ${expression.text} submit handler as a function`).toBeDefined();

    const writes: string[] = [];
    const visit = (node: ts.Node): void => {
      if (ts.isIdentifier(node) && entry.checker.getSymbolAtLocation(node) === symbol && isIdentifierWrite(node)) {
        writes.push(node.getText(entry.sourceFile));
      }
      ts.forEachChild(node, visit);
    };
    visit(entry.sourceFile);
    expect(writes, `${entry.file} ${expression.text} lexical binding cannot be reassigned`).toEqual([]);
    return found!;
  }
  throw new Error(`${entry.file} uses an unsupported onSubmit expression: ${expression.getText(entry.sourceFile)}`);
}

function isExactPreventDefault(statement: ts.Statement, eventName: string): boolean {
  if (!ts.isExpressionStatement(statement) || !ts.isCallExpression(statement.expression)) return false;
  const call = statement.expression;
  return call.arguments.length === 0
    && ts.isPropertyAccessExpression(call.expression)
    && call.expression.name.text === "preventDefault"
    && ts.isIdentifier(call.expression.expression)
    && call.expression.expression.text === eventName;
}

describe("Workbench WebApp CSP inventory", () => {
  it("WB-CSP-INV-01 AST-audits the exact seven styles, fifteen forms, and unconditional submit cancellation", () => {
    const { forms, styles } = jsxInventory();
    expect(styles.map((entry) => entry.file).sort()).toEqual([
      "features/layout/SplitPane.tsx",
      "features/layout/SplitPane.tsx",
      "features/observability/DashboardCard.tsx",
      "features/observability/DashboardCard.tsx",
      "features/observability/DashboardCard.tsx",
      "features/observability/FloatingWindow.tsx",
      "features/settings/RuntimeSetupSection.tsx",
    ].sort());
    expect(forms.map((entry) => entry.file).sort()).toEqual([
      "features/audit/AuditDataPane.tsx",
      "features/experiment/ExperimentBar.tsx",
      "features/observability/DashboardWindow.tsx",
      "features/observability/DashboardWindow.tsx",
      "features/settings/SettingsScreen.tsx",
      "features/settings/SettingsScreen.tsx",
      "features/station/DriverAttachmentPanel.tsx",
      "features/station/StationAssistant.tsx",
      "features/station/StationAssistant.tsx",
      "features/station/StationModelEditor.tsx",
      "features/welcome/StationBuilder.tsx",
      "features/welcome/WelcomeScreen.tsx",
      "features/welcome/WelcomeScreen.tsx",
      "features/welcome/WelcomeScreen.tsx",
      "features/welcome/WelcomeScreen.tsx",
    ].sort());
    expect(forms.map((entry) => staticAttributeValue(entry, "data-testid")).sort()).toEqual([
      "experiment-create", "model-add-form", "driver-stage-form", "assistant-create-form", "assistant-resume-form",
      "record-output-form", "builder-form", "open-project-form", "new-project-form", "import-station-form",
      "endpoint-form", "dashboard-template-form", "dashboard-add-form", "save-provider-form", "diagnostics-export-form",
    ].sort());
    expect(forms).toHaveLength(15);
    for (const form of forms) {
      const handler = handlerFunction(form);
      expect(handler.parameters, `${form.file} submit handler must accept the submit event`).toHaveLength(1);
      const parameter = handler.parameters[0]?.name;
      expect(parameter && ts.isIdentifier(parameter), `${form.file} submit event parameter must be a simple identifier`).toBe(true);
      const body = handler.body;
      expect(body && ts.isBlock(body), `${form.file} submit handler must use a block so dominance is auditable`).toBe(true);
      if (!parameter || !ts.isIdentifier(parameter) || !body || !ts.isBlock(body)) continue;
      const executable = body.statements.filter((statement) => !ts.isEmptyStatement(statement));
      expect(executable.length, `${form.file} submit handler cannot be empty`).toBeGreaterThan(0);
      expect(
        isExactPreventDefault(executable[0], parameter.text),
        `${form.file} preventDefault must be the unconditional first executable statement and therefore dominate validation/mutation/RPC`,
      ).toBe(true);
    }
  });
});
