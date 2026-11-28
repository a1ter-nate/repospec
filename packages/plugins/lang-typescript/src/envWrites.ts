import ts from "typescript";

const calledCache = new WeakMap<ts.SourceFile, Set<string>>();

function unwrapCall(expr: ts.Expression): string | null {
  let cur: ts.Expression = expr;
  while (ts.isAwaitExpression(cur) || ts.isVoidExpression(cur) || ts.isParenthesizedExpression(cur)) cur = cur.expression;
  while (ts.isCallExpression(cur) && ts.isPropertyAccessExpression(cur.expression) && ts.isCallExpression(cur.expression.expression)) {
    cur = cur.expression.expression;
  }
  return ts.isCallExpression(cur) && ts.isIdentifier(cur.expression) ? cur.expression.text : null;
}

function topLevelCalledFunctions(sf: ts.SourceFile): Set<string> {
  const cached = calledCache.get(sf);
  if (cached) return cached;
  const called = new Set<string>();
  for (const stmt of sf.statements) {
    const name = ts.isExpressionStatement(stmt) ? unwrapCall(stmt.expression) : null;
    if (name) called.add(name);
  }
  calledCache.set(sf, called);
  return called;
}

function enclosingStatement(node: ts.Node): ts.ExpressionStatement | null {
  let cur = node.parent;
  while (
    ts.isParenthesizedExpression(cur) ||
    (ts.isBinaryExpression(cur) && cur.operatorToken.kind === ts.SyntaxKind.EqualsToken)
  ) {
    cur = cur.parent;
  }
  return ts.isExpressionStatement(cur) ? cur : null;
}

function topLevelFunctionName(fn: ts.Node): string | null {
  if (ts.isFunctionDeclaration(fn)) return fn.name && ts.isSourceFile(fn.parent) ? fn.name.text : null;
  if (!ts.isArrowFunction(fn) && !ts.isFunctionExpression(fn)) return null;
  const decl = fn.parent;
  if (!ts.isVariableDeclaration(decl) || !ts.isIdentifier(decl.name)) return null;
  const statement = decl.parent.parent;
  return ts.isVariableStatement(statement) && ts.isSourceFile(statement.parent) ? decl.name.text : null;
}

function runsUnconditionally(stmt: ts.ExpressionStatement, sf: ts.SourceFile): boolean {
  const container = stmt.parent;
  if (ts.isSourceFile(container)) return true;
  if (!ts.isBlock(container)) return false;
  const name = topLevelFunctionName(container.parent);
  return name !== null && topLevelCalledFunctions(sf).has(name);
}

export function unconditionalWriteEndLine(node: ts.Node, sf: ts.SourceFile): number | null {
  const stmt = enclosingStatement(node);
  if (!stmt || !runsUnconditionally(stmt, sf)) return null;
  return sf.getLineAndCharacterOfPosition(stmt.getEnd()).line + 1;
}
