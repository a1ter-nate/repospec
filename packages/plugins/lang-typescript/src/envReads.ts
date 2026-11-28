import ts from "typescript";
import type { AstIndexData, FactEdgeRecord } from "@repospec/plugin";
import { isSecretEnvName } from "@repospec/plugin";
import { childProcessEnv, isEnvSupportFile, objectLiteralKeys, resolveObject, type ProvidedEnvKey } from "./childProcessEnv.ts";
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

const VITE_BUILTIN_ENV = new Set(["PROD", "DEV", "MODE", "SSR", "BASE_URL"]);
const ASSIGN_OPERATORS = new Set([
  ts.SyntaxKind.EqualsToken,
  ts.SyntaxKind.QuestionQuestionEqualsToken,
  ts.SyntaxKind.BarBarEqualsToken,
  ts.SyntaxKind.AmpersandAmpersandEqualsToken,
]);

type EnvAccessRole = "read" | "write" | "delete";
type EnvSourceKind = "code_read" | "code_provided" | "ci_config";

function envAccessRole(node: ts.Expression): EnvAccessRole {
  const parent = node.parent;
  if (ts.isDeleteExpression(parent)) return "delete";
  if (ts.isBinaryExpression(parent) && parent.left === node && ASSIGN_OPERATORS.has(parent.operatorToken.kind)) return "write";
  return "read";
}

function objectAssignKeys(call: ts.CallExpression, sf: ts.SourceFile): ProvidedEnvKey[] {
  const [target, ...sources] = call.arguments;
  if (call.expression.getText(sf) !== "Object.assign" || !target || !isEnvObjectExpr(target, sf)) return [];
  return sources.flatMap((src) => {
    const obj = resolveObject(src, sf);
    return obj ? objectLiteralKeys(obj) : [];
  });
}

interface PushOptions {
  sourceKind?: EnvSourceKind;
  scope?: string;
  line?: number;
}

type PushEnv = (envName: string, pos: number, opts?: PushOptions) => void;

function collectProvidedFromCall(
  call: ts.CallExpression,
  ctx: { sf: ts.SourceFile; rel: string; fileSet: ReadonlySet<string> },
  pushEnv: PushEnv,
): void {
  const { sf, rel, fileSet } = ctx;
  for (const name of githubEnvExportNames(call, sf)) pushEnv(name, call.getStart(sf), { sourceKind: "ci_config" });
  for (const key of objectAssignKeys(call, sf)) pushEnv(key.name, key.pos.getStart(sf), { sourceKind: "code_provided" });
  const child = childProcessEnv(call, sf, rel, fileSet);
  for (const key of child.keys) {
    const pos = key.pos.getStart(sf);
    for (const childFile of child.childFiles) pushEnv(key.name, pos, { sourceKind: "code_provided", scope: childFile, line: 0 });
    if (child.childFiles.length === 0) pushEnv(key.name, pos, { sourceKind: "code_provided" });
  }
}

export function collectTsEnvRead(params: {
  node: ts.Node;
  sf: ts.SourceFile;
  rel: string;
  unitName: string;
  isTest: boolean;
  fileSet: ReadonlySet<string>;
  ast: AstIndexData;
}): void {
  const { node, sf, rel, unitName, isTest, fileSet, ast } = params;
  if (isTest) return;
  const isSupport = isEnvSupportFile(rel);

  const pushEnv: PushEnv = (envName, pos, opts = {}) => {
    if (!/^[A-Z][A-Z0-9_]{2,}$/.test(envName)) return;
    ast.envBindings.push({
      envName,
      sourceKind: opts.sourceKind ?? "code_read",
      unit: unitName,
      file: opts.scope ?? rel,
      line: opts.line ?? sf.getLineAndCharacterOfPosition(pos).line + 1,
      isSecret: isSecretEnvName(envName),
    });
  };

  const pushAccess = (access: ts.Expression, envObj: ts.Expression, envName: string): void => {
    if (envObj.getText(sf) === "import.meta.env" && VITE_BUILTIN_ENV.has(envName)) return;
    const role = envAccessRole(access);
    if (role === "read") pushEnv(envName, access.getStart(sf));
    else if (role === "write" && !isSupport) pushEnv(envName, access.getStart(sf), { sourceKind: "code_provided" });
  };

  if (ts.isCallExpression(node)) {
    if (!isSupport) collectProvidedFromCall(node, { sf, rel, fileSet }, pushEnv);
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
