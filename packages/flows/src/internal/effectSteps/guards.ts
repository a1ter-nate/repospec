import ts from "typescript";
import type { FlowEffectKind } from "../types.ts";

const PROVISION_METHOD_RE = /^(?:create|ensure|declare|assert)(?:Topic|Queue|Exchange|(?:Push|Pull)?Subscription)s?$/;
const PROVISION_HANDLE_RE = /^(?:topic|queue|subscription|exchange)$/;
const OPTIONS_THIRD_ARG_RE = /^(?:post|put|patch)$/i;
const LATENCY_BUDGET_MAX_MS = 1500;
const RESOURCE_CALL_RE = /^(?:collection|collectionGroup|doc|table|from|ref|child)$/;
const DURATION_NAME_RE = /^[A-Z][A-Z0-9_]*$/;
const NON_GUARD_KEYS = new Set(["id", "uid", "key", "type", "kind"]);
const ALIAS_DEPTH = 3;

export type Aliases = ReadonlyMap<string, ts.Expression>;

export function callNameOf(expr: ts.Expression): string {
  if (ts.isIdentifier(expr)) return expr.text;
  if (ts.isPropertyAccessExpression(expr)) {
    const left = callNameOf(expr.expression);
    return left ? `${left}.${expr.name.text}` : expr.name.text;
  }
  return "";
}

function unwrap(e: ts.Expression): ts.Expression {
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

function resolveAlias(e: ts.Expression, aliases: Aliases, depth = 0): ts.Expression {
  const cur = unwrap(e);
  const next = ts.isIdentifier(cur) ? aliases.get(cur.text) : undefined;
  return next && depth < ALIAS_DEPTH ? resolveAlias(next, aliases, depth + 1) : cur;
}

function chainRoot(expr: ts.Expression): string | undefined {
  let cur = unwrap(expr);
  while (ts.isPropertyAccessExpression(cur) || ts.isCallExpression(cur) || ts.isElementAccessExpression(cur)) {
    cur = unwrap(cur.expression);
  }
  return ts.isIdentifier(cur) ? cur.text : undefined;
}

export function isProvisioningCall(callExpr: ts.CallExpression, messagingNames: ReadonlySet<string>): boolean {
  const callee = callExpr.expression;
  if (!ts.isPropertyAccessExpression(callee)) return false;
  const method = callee.name.text;
  if (PROVISION_METHOD_RE.test(method)) {
    const root = chainRoot(callee.expression);
    return root !== undefined && messagingNames.has(root);
  }
  const handle = unwrap(callee.expression);
  return (
    method === "create" &&
    ts.isCallExpression(handle) &&
    ts.isPropertyAccessExpression(handle.expression) &&
    PROVISION_HANDLE_RE.test(handle.expression.name.text)
  );
}

function aliasesIn(node: ts.Node): Map<string, ts.Expression> {
  const aliases = new Map<string, ts.Expression>();
  const walk = (n: ts.Node): void => {
    if (ts.isVariableDeclaration(n) && ts.isIdentifier(n.name) && n.initializer) aliases.set(n.name.text, n.initializer);
    ts.forEachChild(n, walk);
  };
  walk(node);
  return aliases;
}

function namesIn(e: ts.Node, aliases: Aliases, out: Set<string>, depth = 0): void {
  const walk = (n: ts.Node): void => {
    if (ts.isIdentifier(n)) {
      out.add(n.text);
      const alias = aliases.get(n.text);
      if (alias && depth < ALIAS_DEPTH) namesIn(alias, aliases, out, depth + 1);
    }
    ts.forEachChild(n, walk);
  };
  walk(e);
}

function isDuration(e: ts.Expression): boolean {
  const cur = unwrap(e);
  if (ts.isNumericLiteral(cur)) return true;
  if (ts.isIdentifier(cur)) return DURATION_NAME_RE.test(cur.text);
  if (ts.isPropertyAccessExpression(cur)) return DURATION_NAME_RE.test(cur.name.text);
  return ts.isBinaryExpression(cur) && cur.operatorToken.kind === ts.SyntaxKind.AsteriskToken && isDuration(cur.left) && isDuration(cur.right);
}

function terminalName(e: ts.Expression): string | undefined {
  const cur = unwrap(e);
  if (ts.isIdentifier(cur)) return cur.text;
  if (ts.isPropertyAccessExpression(cur)) return cur.name.text;
  if (ts.isCallExpression(cur) && cur.arguments.length === 0 && ts.isPropertyAccessExpression(cur.expression)) {
    return terminalName(cur.expression.expression);
  }
  return undefined;
}

function isMinus(e: ts.Expression): e is ts.BinaryExpression {
  return ts.isBinaryExpression(e) && e.operatorToken.kind === ts.SyntaxKind.MinusToken;
}

function compareKind(k: ts.SyntaxKind): "relational" | "equality" | null {
  if (
    k === ts.SyntaxKind.LessThanToken ||
    k === ts.SyntaxKind.GreaterThanToken ||
    k === ts.SyntaxKind.LessThanEqualsToken ||
    k === ts.SyntaxKind.GreaterThanEqualsToken
  ) {
    return "relational";
  }
  if (
    k === ts.SyntaxKind.EqualsEqualsEqualsToken ||
    k === ts.SyntaxKind.ExclamationEqualsEqualsToken ||
    k === ts.SyntaxKind.EqualsEqualsToken ||
    k === ts.SyntaxKind.ExclamationEqualsToken
  ) {
    return "equality";
  }
  return null;
}

function collectThrottleFields(node: ts.Node, aliases: Aliases, out: Set<string>): void {
  const walk = (n: ts.Node): void => {
    if (ts.isBinaryExpression(n)) {
      const kind = compareKind(n.operatorToken.kind);
      if (kind === "relational") {
        for (const [span, bound] of [[n.left, n.right], [n.right, n.left]] as const) {
          const resolved = resolveAlias(span, aliases);
          if (isDuration(bound) && isMinus(resolved)) namesIn(resolved, aliases, out);
        }
      }
      if (kind) {
        const left = terminalName(n.left);
        if (left && left === terminalName(n.right) && unwrap(n.left).getText() !== unwrap(n.right).getText()) {
          out.add(left);
          for (const side of [n.left, n.right]) {
            const root = chainRoot(side);
            if (root) out.add(root);
          }
        }
      }
    }
    ts.forEachChild(n, walk);
  };
  walk(node);
}

export function throttleFieldsOf(
  cond: ts.Expression,
  aliases: Aliases,
  localBodies: ReadonlyMap<string, ts.ConciseBody>,
): Set<string> | null {
  const fields = new Set<string>();
  collectThrottleFields(cond, aliases, fields);
  const visit = (n: ts.Node): void => {
    if (ts.isCallExpression(n) && ts.isIdentifier(n.expression)) {
      const body = localBodies.get(n.expression.text);
      if (body) collectThrottleFields(body, aliasesIn(body), fields);
    }
    ts.forEachChild(n, visit);
  };
  visit(cond);
  return fields.size > 0 ? fields : null;
}

export function writtenKeysOf(callExpr: ts.CallExpression): string[] {
  const keys: string[] = [];
  for (const arg of callExpr.arguments) {
    if (!ts.isObjectLiteralExpression(arg)) continue;
    for (const prop of arg.properties) {
      if (ts.isShorthandPropertyAssignment(prop)) keys.push(prop.name.text);
      else if (ts.isPropertyAssignment(prop) && (ts.isIdentifier(prop.name) || ts.isStringLiteral(prop.name))) {
        keys.push(prop.name.text);
      }
    }
  }
  return keys.filter((k) => !NON_GUARD_KEYS.has(k));
}

function keySegments(arg: ts.Expression): string | undefined {
  const pieces = ts.isStringLiteralLike(arg)
    ? [arg.text]
    : ts.isTemplateExpression(arg)
      ? [arg.head.text, ...arg.templateSpans.map((s) => s.literal.text)]
      : [];
  const segments = pieces.flatMap((p) => p.split(/[:/]+/)).map((p) => p.trim()).filter((p) => /[A-Za-z]/.test(p));
  return segments.length > 0 ? segments.join(":") : undefined;
}

function collectionNameOf(expr: ts.Expression, aliases: Aliases, depth = 0): string | undefined {
  let cur = unwrap(expr);
  let found: string | undefined;
  while (ts.isPropertyAccessExpression(cur) || ts.isCallExpression(cur)) {
    if (ts.isCallExpression(cur)) {
      const name = callNameOf(cur.expression).split(".").pop() ?? "";
      const first = cur.arguments[0];
      if (RESOURCE_CALL_RE.test(name) && first && ts.isStringLiteralLike(first)) found = first.text.split("/")[0];
    }
    cur = unwrap(cur.expression);
  }
  const alias = ts.isIdentifier(cur) ? aliases.get(cur.text) : undefined;
  if (!found && alias && depth < ALIAS_DEPTH) return collectionNameOf(alias, aliases, depth + 1);
  return found;
}

export function resourceOfCall(callExpr: ts.CallExpression, op: FlowEffectKind, aliases: Aliases): string | undefined {
  if (op === "cache_del") {
    const keyed = callExpr.arguments.filter((a) => ts.isStringLiteralLike(a) || ts.isTemplateExpression(a));
    const last = keyed[keyed.length - 1];
    return last ? keySegments(last) : undefined;
  }
  const fromChain = collectionNameOf(callExpr.expression, aliases);
  const first = callExpr.arguments[0];
  return fromChain ?? (first ? collectionNameOf(first, aliases) : undefined);
}

function boundedMs(e: ts.Expression): boolean {
  const cur = unwrap(e);
  if (ts.isNumericLiteral(cur)) {
    const ms = Number(cur.text.replace(/_/g, ""));
    return ms > 0 && ms <= LATENCY_BUDGET_MAX_MS;
  }
  if (ts.isCallExpression(cur) && callNameOf(cur.expression) === "AbortSignal.timeout") {
    const ms = cur.arguments[0];
    return ms !== undefined && boundedMs(ms);
  }
  return false;
}

export function isBoundedCall(callExpr: ts.CallExpression): boolean {
  const method = callNameOf(callExpr.expression).split(".").pop() ?? "";
  const args = callExpr.arguments;
  const optionsIdx = OPTIONS_THIRD_ARG_RE.test(method) ? 2 : args.length >= 2 ? args.length - 1 : -1;
  const options = optionsIdx >= 0 ? args[optionsIdx] : undefined;
  if (!options || !ts.isObjectLiteralExpression(options)) return false;
  return options.properties.some((p) => {
    if (!ts.isPropertyAssignment(p) || !ts.isIdentifier(p.name)) return false;
    return /^(?:timeout|timeoutMs|signal)$/.test(p.name.text) && boundedMs(p.initializer);
  });
}
