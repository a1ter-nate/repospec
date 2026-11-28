import path from "node:path";
import ts from "typescript";

const CHILD_PROCESS_CALLS = new Set([
  "spawn", "spawnSync", "exec", "execSync", "execFile", "execFileSync", "fork", "execa", "execaSync", "execaNode", "execaCommand",
]);
const BUN_SPAWN_CALLS = new Set(["Bun.spawn", "Bun.spawnSync"]);
const SCRIPT_PATH = /\.[cm]?[jt]sx?$/;
const SUPPORT_FILE =
  /(?:^|\/)(?:tests?|__tests__|test-utils|test-support|testing|fixtures|mocks)\/|(?:^|\/)[^/]*setup[^/]*$|(?:^|\/)(?:vitest|jest|playwright)\.config\.|\.(?:test|spec|fixture)\.[cm]?[jt]sx?$/i;

export interface ProvidedEnvKey {
  name: string;
  pos: ts.Node;
}

export function isEnvSupportFile(rel: string): boolean {
  return SUPPORT_FILE.test(rel);
}

function propertyNameText(name: ts.PropertyName): string {
  return ts.isIdentifier(name) || ts.isStringLiteral(name) || ts.isNoSubstitutionTemplateLiteral(name) ? name.text : "";
}

export function objectLiteralKeys(obj: ts.ObjectLiteralExpression): ProvidedEnvKey[] {
  const keys: ProvidedEnvKey[] = [];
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

export function resolveObject(expr: ts.Expression, sf: ts.SourceFile): ts.ObjectLiteralExpression | null {
  if (ts.isObjectLiteralExpression(expr)) return expr;
  if (ts.isIdentifier(expr)) return findObjectInitializer(sf, expr.text);
  return null;
}

function isChildProcessCall(call: ts.CallExpression, sf: ts.SourceFile): boolean {
  const callee = call.expression;
  if (BUN_SPAWN_CALLS.has(callee.getText(sf))) return true;
  const name = ts.isIdentifier(callee) ? callee.text : ts.isPropertyAccessExpression(callee) ? callee.name.text : "";
  return CHILD_PROCESS_CALLS.has(name);
}

function envOptionKeys(arg: ts.ObjectLiteralExpression, sf: ts.SourceFile): ProvidedEnvKey[] {
  const keys: ProvidedEnvKey[] = [];
  for (const prop of arg.properties) {
    const initializer = ts.isPropertyAssignment(prop) && propertyNameText(prop.name) === "env"
      ? prop.initializer
      : ts.isShorthandPropertyAssignment(prop) && prop.name.text === "env"
        ? prop.name
        : null;
    const obj = initializer ? resolveObject(initializer, sf) : null;
    if (obj) keys.push(...objectLiteralKeys(obj));
  }
  return keys;
}

function scriptLiterals(call: ts.CallExpression): string[] {
  const out: string[] = [];
  const take = (e: ts.Expression): void => {
    if ((ts.isStringLiteral(e) || ts.isNoSubstitutionTemplateLiteral(e)) && SCRIPT_PATH.test(e.text)) out.push(e.text);
  };
  for (const arg of call.arguments) {
    take(arg);
    if (ts.isArrayLiteralExpression(arg)) arg.elements.forEach(take);
  }
  return out;
}

function childScopes(call: ts.CallExpression, rel: string, fileSet: ReadonlySet<string>): string[] {
  const dir = path.posix.dirname(rel);
  const resolved = new Set<string>();
  for (const script of scriptLiterals(call)) {
    for (const candidate of [path.posix.join(dir, script), path.posix.normalize(script)]) {
      if (fileSet.has(candidate)) resolved.add(candidate);
    }
  }
  if (resolved.size > 0) return [...resolved].sort();
  return [dir === "." ? rel : `${dir}/`];
}

export function childProcessEnv(
  call: ts.CallExpression,
  sf: ts.SourceFile,
  rel: string,
  fileSet: ReadonlySet<string>,
): { keys: ProvidedEnvKey[]; scopes: string[] } {
  if (!isChildProcessCall(call, sf)) return { keys: [], scopes: [] };
  const keys = call.arguments.flatMap((arg) => (ts.isObjectLiteralExpression(arg) ? envOptionKeys(arg, sf) : []));
  return keys.length > 0 ? { keys, scopes: childScopes(call, rel, fileSet) } : { keys: [], scopes: [] };
}
