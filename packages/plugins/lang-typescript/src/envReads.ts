import ts from "typescript";
import type { AstIndexData, FactEdgeRecord } from "@repospec/plugin";
import { isSecretEnvName } from "@repospec/plugin";
import { githubEnvExportNames } from "./githubEnvExports.ts";

function isEnvObjectExpr(expr: ts.Expression, sf: ts.SourceFile): boolean {
  const t = expr.getText(sf);
  return t === "process.env" || t === "Bun.env" || t === "import.meta.env";
}

export function collectTsSymbolImports(params: {
  node: ts.ImportDeclaration | ts.ExportDeclaration;
  fromFile: string;
  toFile: string;
  line: number;
  factEdges: FactEdgeRecord[];
}): void {
  const { node, fromFile, toFile, line, factEdges } = params;
  const pushSym = (symbol: string): void => {
    factEdges.push({
      extractorId: "arch.code-ast.v5",
      kind: "imports_symbol",
      fromRef: fromFile,
      toRef: toFile,
      file: fromFile,
      line,
      payload: { symbol },
    });
  };
  if (ts.isImportDeclaration(node)) {
    const clause = node.importClause;
    if (!clause) return;
    if (clause.name) pushSym("default");
    const bindings = clause.namedBindings;
    if (!bindings) return;
    if (ts.isNamespaceImport(bindings)) {
      pushSym("*");
    } else if (ts.isNamedImports(bindings)) {
      for (const el of bindings.elements) {
        pushSym(el.propertyName ? el.propertyName.text : el.name.text);
      }
    }
    return;
  }
  const expClause = node.exportClause;
  if (!expClause) {
    pushSym("*");
  } else if (ts.isNamespaceExport(expClause)) {
    pushSym("*");
  } else if (ts.isNamedExports(expClause)) {
    for (const el of expClause.elements) {
      pushSym(el.propertyName ? el.propertyName.text : el.name.text);
    }
  }
}

const TEST_SUFFIX = /\.(?:test|spec)\.[cm]?[jt]sx?$/;
const VITE_BUILTIN_ENV = new Set(["PROD", "DEV", "MODE", "SSR", "BASE_URL"]);
const CHILD_PROCESS_CALLS = new Set([
  "spawn", "spawnSync", "exec", "execSync", "execFile", "execFileSync", "fork", "execa", "execaSync", "execaNode", "execaCommand",
]);
const ASSIGN_OPERATORS = new Set([
  ts.SyntaxKind.EqualsToken,
  ts.SyntaxKind.QuestionQuestionEqualsToken,
  ts.SyntaxKind.BarBarEqualsToken,
  ts.SyntaxKind.AmpersandAmpersandEqualsToken,
]);

type EnvAccessRole = "read" | "write" | "delete";

function envAccessRole(node: ts.Expression): EnvAccessRole {
  const parent = node.parent;
  if (ts.isDeleteExpression(parent)) return "delete";
  if (ts.isBinaryExpression(parent) && parent.left === node && ASSIGN_OPERATORS.has(parent.operatorToken.kind)) return "write";
  return "read";
}

function propertyNameText(name: ts.PropertyName): string {
  return ts.isIdentifier(name) || ts.isStringLiteral(name) || ts.isNoSubstitutionTemplateLiteral(name) ? name.text : "";
}

function objectLiteralKeys(obj: ts.ObjectLiteralExpression): Array<{ name: string; pos: ts.Node }> {
  const keys: Array<{ name: string; pos: ts.Node }> = [];
  for (const prop of obj.properties) {
    if (ts.isPropertyAssignment(prop) || ts.isMethodDeclaration(prop)) {
      const name = propertyNameText(prop.name);
      if (name) keys.push({ name, pos: prop });
    } else if (ts.isShorthandPropertyAssignment(prop)) {
      keys.push({ name: prop.name.text, pos: prop });
    }
  }
  return keys;
}

function findObjectInitializer(sf: ts.SourceFile, name: string): ts.ObjectLiteralExpression | null {
  let found: ts.ObjectLiteralExpression | null = null;
  const visit = (n: ts.Node): void => {
    if (found) return;
    if (ts.isVariableDeclaration(n) && ts.isIdentifier(n.name) && n.name.text === name && n.initializer && ts.isObjectLiteralExpression(n.initializer)) {
      found = n.initializer;
      return;
    }
    ts.forEachChild(n, visit);
  };
  visit(sf);
  return found;
}

function resolveObject(expr: ts.Expression, sf: ts.SourceFile): ts.ObjectLiteralExpression | null {
  if (ts.isObjectLiteralExpression(expr)) return expr;
  if (ts.isIdentifier(expr)) return findObjectInitializer(sf, expr.text);
  return null;
}

function calleeName(call: ts.CallExpression): string {
  const callee = call.expression;
  if (ts.isIdentifier(callee)) return callee.text;
  if (ts.isPropertyAccessExpression(callee)) return callee.name.text;
  return "";
}

function childProcessEnvKeys(call: ts.CallExpression, sf: ts.SourceFile): Array<{ name: string; pos: ts.Node }> {
  if (!CHILD_PROCESS_CALLS.has(calleeName(call)) && call.expression.getText(sf) !== "Bun.spawn" && call.expression.getText(sf) !== "Bun.spawnSync") return [];
  const keys: Array<{ name: string; pos: ts.Node }> = [];
  for (const arg of call.arguments) {
    if (!ts.isObjectLiteralExpression(arg)) continue;
    for (const prop of arg.properties) {
      const initializer = ts.isPropertyAssignment(prop) && propertyNameText(prop.name) === "env"
        ? prop.initializer
        : ts.isShorthandPropertyAssignment(prop) && prop.name.text === "env"
          ? prop.name
          : null;
      const obj = initializer ? resolveObject(initializer, sf) : null;
      if (obj) keys.push(...objectLiteralKeys(obj));
    }
  }
  return keys;
}

function providedEnvKeys(call: ts.CallExpression, sf: ts.SourceFile): Array<{ name: string; pos: ts.Node }> {
  const [target, ...sources] = call.arguments;
  if (call.expression.getText(sf) === "Object.assign" && target && isEnvObjectExpr(target, sf)) {
    return sources.flatMap((src) => {
      const obj = resolveObject(src, sf);
      return obj ? objectLiteralKeys(obj) : [];
    });
  }
  const exported = githubEnvExportNames(call, sf).map((name) => ({ name, pos: call as ts.Node }));
  return [...exported, ...childProcessEnvKeys(call, sf)];
}

export function collectTsEnvRead(params: {
  node: ts.Node;
  sf: ts.SourceFile;
  rel: string;
  unitName: string;
  isTest: boolean;
  ast: AstIndexData;
}): void {
  const { node, sf, rel, unitName, isTest, ast } = params;
  if (isTest) return;

  const pushEnv = (envName: string, pos: number, sourceKind: "code_read" | "code_provided" = "code_read"): void => {
    if (!/^[A-Z][A-Z0-9_]{2,}$/.test(envName)) return;
    ast.envBindings.push({
      envName,
      sourceKind,
      unit: unitName,
      file: rel,
      line: sf.getLineAndCharacterOfPosition(pos).line + 1,
      isSecret: isSecretEnvName(envName),
    });
  };

  const pushAccess = (access: ts.Expression, envObj: ts.Expression, envName: string): void => {
    if (envObj.getText(sf) === "import.meta.env" && VITE_BUILTIN_ENV.has(envName)) return;
    const role = envAccessRole(access);
    if (role === "delete" || (role === "write" && TEST_SUFFIX.test(rel))) return;
    pushEnv(envName, access.getStart(sf), role === "write" ? "code_provided" : "code_read");
  };

  if (ts.isCallExpression(node)) {
    if (TEST_SUFFIX.test(rel)) return;
    for (const key of providedEnvKeys(node, sf)) pushEnv(key.name, key.pos.getStart(sf), "code_provided");
    return;
  }

  if (ts.isPropertyAccessExpression(node) && isEnvObjectExpr(node.expression, sf)) {
    pushAccess(node, node.expression, node.name.text);
    return;
  }

  if (
    ts.isElementAccessExpression(node) &&
    isEnvObjectExpr(node.expression, sf) &&
    node.argumentExpression &&
    (ts.isStringLiteral(node.argumentExpression) || ts.isNoSubstitutionTemplateLiteral(node.argumentExpression))
  ) {
    pushAccess(node, node.expression, node.argumentExpression.text);
    return;
  }
  if (
    ts.isVariableDeclaration(node) &&
    ts.isObjectBindingPattern(node.name) &&
    node.initializer &&
    isEnvObjectExpr(node.initializer, sf)
  ) {
    for (const el of node.name.elements) {
      const propName =
        el.propertyName && (ts.isIdentifier(el.propertyName) || ts.isStringLiteral(el.propertyName))
          ? el.propertyName.text
          : ts.isIdentifier(el.name)
            ? el.name.text
            : "";
      if (propName) pushEnv(propName, el.getStart(sf));
    }
  }
}
