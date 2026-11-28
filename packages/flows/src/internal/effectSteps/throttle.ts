import ts from "typescript";
import { chainRoot, unwrap } from "./ast.ts";

export interface GuardSpec {
  cond: ts.Expression;
  mode: "then" | "else" | "exit";
}

type Pol = "stale" | "fresh" | "equal" | "neutral" | "ignore";

interface EvalCtx {
  aliases: ReadonlyMap<string, ts.Expression>;
  localBodies: ReadonlyMap<string, ts.ConciseBody>;
  values: ReadonlyMap<string, ts.Expression>;
  depth: number;
}

const ALIAS_DEPTH = 3;
const PREDICATE_DEPTH = 2;
const DURATION_NAME_RE = /^[A-Z][A-Z0-9_]*$/;
const NOW_NAME_RE = /^(?:now|current\w*)$/i;
const NON_GUARD_KEYS = new Set(["id", "uid", "key", "type", "kind"]);

function writtenValues(callExpr: ts.CallExpression): Map<string, ts.Expression> {
  const values = new Map<string, ts.Expression>();
  for (const arg of callExpr.arguments) {
    if (!ts.isObjectLiteralExpression(arg)) continue;
    for (const prop of arg.properties) {
      if (ts.isShorthandPropertyAssignment(prop)) values.set(prop.name.text, prop.name);
      else if (ts.isPropertyAssignment(prop) && (ts.isIdentifier(prop.name) || ts.isStringLiteral(prop.name))) {
        values.set(prop.name.text, prop.initializer);
      }
    }
  }
  for (const k of NON_GUARD_KEYS) values.delete(k);
  return values;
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

function resolveAlias(e: ts.Expression, ctx: EvalCtx, depth = 0): ts.Expression {
  const cur = unwrap(e);
  const next = ts.isIdentifier(cur) ? ctx.aliases.get(cur.text) : undefined;
  return next && depth < ALIAS_DEPTH ? resolveAlias(next, ctx, depth + 1) : cur;
}

function namesIn(e: ts.Node, ctx: EvalCtx, out = new Set<string>(), depth = 0): Set<string> {
  const walk = (n: ts.Node): void => {
    if (ts.isIdentifier(n)) {
      out.add(n.text);
      const alias = ctx.aliases.get(n.text);
      if (alias && depth < ALIAS_DEPTH) namesIn(alias, ctx, out, depth + 1);
    }
    ts.forEachChild(n, walk);
  };
  walk(e);
  return out;
}

function durationOf(e: ts.Expression): "zero" | "span" | null {
  const cur = unwrap(e);
  if (ts.isNumericLiteral(cur)) return Number(cur.text.replace(/_/g, "")) === 0 ? "zero" : "span";
  if (ts.isIdentifier(cur)) return DURATION_NAME_RE.test(cur.text) ? "span" : null;
  if (ts.isPropertyAccessExpression(cur)) return DURATION_NAME_RE.test(cur.name.text) ? "span" : null;
  if (ts.isBinaryExpression(cur) && cur.operatorToken.kind === ts.SyntaxKind.AsteriskToken) {
    return durationOf(cur.left) && durationOf(cur.right) ? "span" : null;
  }
  return null;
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

function isGreater(k: ts.SyntaxKind): boolean {
  return k === ts.SyntaxKind.GreaterThanToken || k === ts.SyntaxKind.GreaterThanEqualsToken;
}

function isRelational(k: ts.SyntaxKind): boolean {
  return isGreater(k) || k === ts.SyntaxKind.LessThanToken || k === ts.SyntaxKind.LessThanEqualsToken;
}

function isEquality(k: ts.SyntaxKind): "same" | "changed" | null {
  if (k === ts.SyntaxKind.EqualsEqualsEqualsToken || k === ts.SyntaxKind.EqualsEqualsToken) return "same";
  if (k === ts.SyntaxKind.ExclamationEqualsEqualsToken || k === ts.SyntaxKind.ExclamationEqualsToken) return "changed";
  return null;
}

function elapsedPol(n: ts.BinaryExpression, ctx: EvalCtx): Pol | null {
  const k = n.operatorToken.kind;
  if (!isRelational(k)) return null;
  for (const [elapsed, bound, onLeft] of [[n.left, n.right, true], [n.right, n.left, false]] as const) {
    const span = durationOf(bound);
    const resolved = resolveAlias(elapsed, ctx);
    if (!span || !ts.isBinaryExpression(resolved) || resolved.operatorToken.kind !== ts.SyntaxKind.MinusToken) continue;
    const nowSide = namesIn(resolved.left, ctx);
    const nowLike = resolved.left.getText().includes("Date.now") || [...nowSide].some((x) => NOW_NAME_RE.test(x));
    if (!nowLike) continue;
    const stored = namesIn(resolved.right, ctx);
    if (![...ctx.values.keys()].some((key) => stored.has(key))) return "neutral";
    if (span === "zero") return "ignore";
    return (onLeft ? isGreater(k) : !isGreater(k)) ? "stale" : "fresh";
  }
  return null;
}

function incomingIsLeft(n: ts.BinaryExpression, value: ts.Expression): boolean | null {
  const valueSrc = unwrap(value).getText();
  if (valueSrc === unwrap(n.left).getText()) return true;
  if (valueSrc === unwrap(n.right).getText()) return false;
  const root = chainRoot(value);
  const leftRoot = chainRoot(n.left);
  const rightRoot = chainRoot(n.right);
  if (root && root === leftRoot && root !== rightRoot) return false;
  if (root && root === rightRoot && root !== leftRoot) return true;
  return null;
}

function versionPol(n: ts.BinaryExpression, ctx: EvalCtx): Pol | null {
  const k = n.operatorToken.kind;
  const eq = isEquality(k);
  if (!eq && !isRelational(k)) return null;
  const field = terminalName(n.left);
  if (!field || field !== terminalName(n.right) || unwrap(n.left).getText() === unwrap(n.right).getText()) return null;
  for (const [key, value] of ctx.values) {
    if (key !== field && key !== chainRoot(n.left) && key !== chainRoot(n.right)) continue;
    const left = incomingIsLeft(n, value);
    if (left === null) continue;
    if (eq) return eq === "changed" ? "stale" : "equal";
    const incomingGreater = left ? isGreater(k) : !isGreater(k);
    const strict = k === ts.SyntaxKind.GreaterThanToken || k === ts.SyntaxKind.LessThanToken;
    if (incomingGreater && strict) return "stale";
    if (!incomingGreater && !strict) return "fresh";
    return "neutral";
  }
  return "neutral";
}

function flip(p: Pol): Pol {
  if (p === "stale") return "fresh";
  if (p === "fresh" || p === "equal") return "stale";
  return p;
}

function combine(parts: Pol[], conjunction: boolean): Pol {
  let live = parts.filter((p) => p !== "ignore");
  if (live.length === 0) return "ignore";
  if (conjunction && live.includes("stale") && live.every((p) => p === "stale" || p === "equal")) return "stale";
  live = live.map((p) => (p === "equal" ? "fresh" : p));
  const first = live[0] ?? "neutral";
  return live.every((p) => p === first) ? first : "neutral";
}

function predicatePol(body: ts.ConciseBody, ctx: EvalCtx): Pol {
  const inner: EvalCtx = { ...ctx, aliases: aliasesIn(body), depth: ctx.depth + 1 };
  if (!ts.isBlock(body)) return evaluate(body, inner);
  const results: Pol[] = [];
  const walk = (n: ts.Node): void => {
    if (ts.isFunctionLike(n)) return;
    if (ts.isReturnStatement(n) && n.expression) {
      const e = unwrap(n.expression);
      if (e.kind !== ts.SyntaxKind.TrueKeyword && e.kind !== ts.SyntaxKind.FalseKeyword) results.push(evaluate(e, inner));
    }
    ts.forEachChild(n, walk);
  };
  body.statements.forEach(walk);
  return combine(results, true);
}

function evaluate(expr: ts.Expression, ctx: EvalCtx): Pol {
  const e = unwrap(expr);
  if (ts.isPrefixUnaryExpression(e) && e.operator === ts.SyntaxKind.ExclamationToken) return flip(evaluate(e.operand, ctx));
  if (ts.isBinaryExpression(e)) {
    const k = e.operatorToken.kind;
    if (k === ts.SyntaxKind.AmpersandAmpersandToken || k === ts.SyntaxKind.BarBarToken) {
      return combine([evaluate(e.left, ctx), evaluate(e.right, ctx)], k === ts.SyntaxKind.AmpersandAmpersandToken);
    }
    if (k === ts.SyntaxKind.InstanceOfKeyword) return "ignore";
    const timed = elapsedPol(e, ctx) ?? versionPol(e, ctx);
    if (timed) return timed;
    if (isEquality(k) && [e.left, e.right].some((s) => ts.isLiteralExpression(unwrap(s)) || ts.isTypeOfExpression(unwrap(s)) || unwrap(s).kind === ts.SyntaxKind.NullKeyword || (ts.isIdentifier(unwrap(s)) && unwrap(s).getText() === "undefined"))) {
      return "ignore";
    }
    return "neutral";
  }
  if (ts.isIdentifier(e) || ts.isPropertyAccessExpression(e)) return "ignore";
  if (ts.isCallExpression(e) && ts.isIdentifier(e.expression) && ctx.depth < PREDICATE_DEPTH) {
    const body = ctx.localBodies.get(e.expression.text);
    if (body) return predicatePol(body, ctx);
  }
  return "neutral";
}

export function isThrottledWrite(
  spec: GuardSpec,
  callExpr: ts.CallExpression,
  aliases: ReadonlyMap<string, ts.Expression>,
  localBodies: ReadonlyMap<string, ts.ConciseBody>,
): boolean {
  const values = writtenValues(callExpr);
  if (values.size === 0) return false;
  const pol = evaluate(spec.cond, { aliases, localBodies, values, depth: 0 });
  return spec.mode === "then" ? pol === "stale" : pol === "fresh" || pol === "equal";
}
