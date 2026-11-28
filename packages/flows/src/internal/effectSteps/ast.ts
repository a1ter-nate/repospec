import ts from "typescript";

const LATENCY_BUDGET_MAX_MS = 1500;
const HELPER_BUDGET_MAX_MS = 5000;

export function callNameOf(expr: ts.Expression): string {
  if (ts.isIdentifier(expr)) return expr.text;
  if (ts.isPropertyAccessExpression(expr)) {
    const left = callNameOf(expr.expression);
    return left ? `${left}.${expr.name.text}` : expr.name.text;
  }
  return "";
}

export function unwrap(e: ts.Expression): ts.Expression {
  let cur = e;
  while (
    ts.isParenthesizedExpression(cur) ||
    ts.isAsExpression(cur) ||
    ts.isNonNullExpression(cur) ||
    ts.isTypeAssertionExpression(cur) ||
    ts.isAwaitExpression(cur)
  ) {
    cur = cur.expression;
  }
  return cur;
}

export function chainRoot(expr: ts.Expression): string | undefined {
  let cur = unwrap(expr);
  while (
    ts.isPropertyAccessExpression(cur) ||
    ts.isCallExpression(cur) ||
    ts.isElementAccessExpression(cur) ||
    ts.isNewExpression(cur)
  ) {
    cur = unwrap(cur.expression);
  }
  return ts.isIdentifier(cur) ? cur.text : undefined;
}

export function isLatencyBudgetMs(ms: number): boolean {
  return Number.isFinite(ms) && ms > 0 && ms <= LATENCY_BUDGET_MAX_MS;
}

export function isHelperBudgetMs(ms: number): boolean {
  return Number.isFinite(ms) && ms > 0 && ms <= HELPER_BUDGET_MAX_MS;
}
