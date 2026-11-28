import ts from "typescript";
import type { FlowEffectKind } from "../types.ts";
import { callNameOf, chainRoot, isLatencyBudgetMs, unwrap } from "./ast.ts";

const PROVISION_METHOD_RE = /^(?:create|ensure|declare|assert)(?:Topic|Queue|Exchange|(?:Push|Pull)?Subscription)s?$/;
const PROVISION_HANDLE_RE = /^(?:topic|queue|subscription|exchange)$/;
const OPTIONS_THIRD_ARG_RE = /^(?:post|put|patch)$/i;
const RESOURCE_CALL_RE = /^(?:collection|collectionGroup|doc|table|from|ref|child)$/;
const ALIAS_DEPTH = 3;

export type Aliases = ReadonlyMap<string, ts.Expression>;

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
  if (ts.isNumericLiteral(cur)) return isLatencyBudgetMs(Number(cur.text.replace(/_/g, "")));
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
