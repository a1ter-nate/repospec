import ts from "typescript";

const SHRINK_OPERATORS = new Set([ts.SyntaxKind.MinusToken, ts.SyntaxKind.PlusToken]);
const SLICE_METHODS = new Set(["slice", "substring", "subarray"]);

function unwrap(expr: ts.Expression): ts.Expression {
  let cur = expr;
  while (ts.isParenthesizedExpression(cur) || ts.isAsExpression(cur) || ts.isNonNullExpression(cur)) cur = cur.expression;
  return cur;
}

function isStepOperand(expr: ts.Expression): boolean {
  return !ts.isStringLiteralLike(unwrap(expr));
}

interface StepContext {
  readonly params: ReadonlySet<string>;
  readonly aliases: ReadonlyMap<string, string>;
}

function steppedName(id: ts.Expression, ctx: StepContext): string | null {
  if (!ts.isIdentifier(id)) return null;
  if (ctx.params.has(id.text)) return id.text;
  return ctx.aliases.get(id.text) ?? null;
}

function isZero(expr: ts.Expression | undefined): boolean {
  const e = expr ? unwrap(expr) : undefined;
  return e !== undefined && ts.isNumericLiteral(e) && Number(e.text) === 0;
}

function isNegative(expr: ts.Expression | undefined): boolean {
  if (!expr) return false;
  const e = unwrap(expr);
  return ts.isPrefixUnaryExpression(e) && e.operator === ts.SyntaxKind.MinusToken;
}

function slicedParameter(e: ts.Expression, ctx: StepContext): string | null {
  if (!ts.isCallExpression(e) || !ts.isPropertyAccessExpression(e.expression) || !SLICE_METHODS.has(e.expression.name.text)) return null;
  const name = steppedName(unwrap(e.expression.expression), ctx);
  if (!name) return null;
  const [start, end] = e.arguments;
  if (start && !isZero(start) && end === undefined) return name;
  return isZero(start) && isNegative(end) ? name : null;
}

function spreadStepParameter(e: ts.Expression, ctx: StepContext): string | null {
  if (!ts.isObjectLiteralExpression(e)) return null;
  const spread = e.properties.find(ts.isSpreadAssignment);
  const base = spread ? unwrap(spread.expression) : undefined;
  if (!base || !ts.isIdentifier(base) || !ctx.params.has(base.text)) return null;
  const stepped = e.properties.some((p) => {
    if (!ts.isPropertyAssignment(p)) return false;
    const v = unwrap(p.initializer);
    if (!ts.isBinaryExpression(v) || !SHRINK_OPERATORS.has(v.operatorToken.kind) || !isStepOperand(v.right)) return false;
    const left = unwrap(v.left);
    const owner = ts.isPropertyAccessExpression(left) ? unwrap(left.expression) : undefined;
    return owner !== undefined && ts.isIdentifier(owner) && owner.text === base.text;
  });
  return stepped ? base.text : null;
}

function steppedParameter(arg: ts.Expression, ctx: StepContext): string | null {
  const e = unwrap(arg);
  const alias = ts.isIdentifier(e) ? ctx.aliases.get(e.text) : undefined;
  if (alias) return alias;
  const structural = slicedParameter(e, ctx) ?? spreadStepParameter(e, ctx);
  if (structural) return structural;
  if (!ts.isBinaryExpression(e) || !SHRINK_OPERATORS.has(e.operatorToken.kind)) return null;
  const left = unwrap(e.left);
  const right = unwrap(e.right);
  if (!isStepOperand(right)) return null;
  const direct = steppedName(left, ctx);
  if (direct) return direct;
  if (ts.isBinaryExpression(left)) return steppedParameter(left, ctx);
  return e.operatorToken.kind === ts.SyntaxKind.PlusToken ? steppedName(right, ctx) : null;
}

function steppedParameters(call: ts.CallExpression, ctx: StepContext): ReadonlySet<string> {
  const out = new Set<string>();
  for (const arg of call.arguments) {
    const p = steppedParameter(arg, ctx);
    if (p) out.add(p);
  }
  return out;
}

function referencedParameters(call: ts.CallExpression, ctx: StepContext): ReadonlySet<string> {
  const out = new Set<string>();
  for (const arg of call.arguments) {
    const e = unwrap(arg);
    if (ts.isIdentifier(e) && ctx.params.has(e.text)) out.add(e.text);
    const stepped = steppedParameter(arg, ctx);
    if (stepped) out.add(stepped);
  }
  return out;
}

function collectAliases(body: ts.Node, params: ReadonlySet<string>): ReadonlyMap<string, string> {
  const aliases = new Map<string, string>();
  const ctx: StepContext = { params, aliases: new Map() };
  const visit = (n: ts.Node): void => {
    if (ts.isVariableDeclaration(n) && ts.isIdentifier(n.name) && n.initializer) {
      const p = steppedParameter(n.initializer, ctx);
      if (p) aliases.set(n.name.text, p);
    }
    ts.forEachChild(n, visit);
  };
  visit(body);
  return aliases;
}

function rootIdentifier(expr: ts.Expression): ts.Identifier | null {
  let cur = unwrap(expr);
  while (ts.isPropertyAccessExpression(cur) || ts.isElementAccessExpression(cur)) cur = unwrap(cur.expression);
  return ts.isIdentifier(cur) ? cur : null;
}

function boundByLoopOrCallback(call: ts.Node, root: ts.Node): ReadonlySet<string> {
  const names = new Set<string>();
  const addBinding = (name: ts.BindingName): void => {
    if (ts.isIdentifier(name)) names.add(name.text);
    else for (const el of name.elements) if (!ts.isOmittedExpression(el)) addBinding(el.name);
  };
  let cur: ts.Node | undefined = call.parent;
  while (cur && cur !== root) {
    if ((ts.isForOfStatement(cur) || ts.isForInStatement(cur)) && ts.isVariableDeclarationList(cur.initializer)) for (const d of cur.initializer.declarations) addBinding(d.name);
    if (ts.isArrowFunction(cur) || ts.isFunctionExpression(cur)) for (const p of cur.parameters) addBinding(p.name);
    cur = cur.parent;
  }
  return names;
}

function descentAt(arg: ts.Expression, ctx: StepContext, bound: ReadonlySet<string>): string | null {
  const e = unwrap(arg);
  if (ts.isIdentifier(e)) return bound.has(e.text) ? e.text : null;
  if (!ts.isPropertyAccessExpression(e) && !ts.isElementAccessExpression(e)) return null;
  const root = rootIdentifier(e);
  return root !== null && (ctx.params.has(root.text) || bound.has(root.text)) ? e.getText() : null;
}

function descents(call: ts.CallExpression, ctx: StepContext, body: ts.Node): ReadonlyMap<number, string> {
  const bound = boundByLoopOrCallback(call, body);
  const out = new Map<number, string>();
  call.arguments.forEach((arg, i) => {
    const d = descentAt(arg, ctx, bound);
    if (d !== null) out.set(i, d);
  });
  return out;
}

function sameDescents(a: ts.CallExpression, b: ts.CallExpression, ctx: StepContext, body: ts.Node): boolean {
  const da = descents(a, ctx, body);
  const db = descents(b, ctx, body);
  for (const i of new Set([...da.keys(), ...db.keys()])) {
    if (da.get(i) !== db.get(i)) return false;
  }
  return true;
}

function stepsByBoundElement(call: ts.CallExpression, ctx: StepContext, body: ts.Node): boolean {
  const bound = boundByLoopOrCallback(call, body);
  if (bound.size === 0) return false;
  let found = false;
  const visit = (n: ts.Node): void => {
    if (ts.isIdentifier(n) && bound.has(n.text)) found = true;
    else ts.forEachChild(n, visit);
  };
  for (const arg of call.arguments) if (steppedParameter(arg, ctx) !== null) visit(arg);
  return found;
}

function ancestors(node: ts.Node, stop: ts.Node): ts.Node[] {
  const chain: ts.Node[] = [];
  let cur: ts.Node | undefined = node;
  while (cur && cur !== stop) {
    chain.push(cur);
    cur = cur.parent;
  }
  chain.push(stop);
  const rootFirst: ts.Node[] = [];
  for (let i = chain.length - 1; i >= 0; i -= 1) {
    const n = chain[i];
    if (n) rootFirst.push(n);
  }
  return rootFirst;
}

function alwaysExits(stmt: ts.Statement): boolean {
  if (ts.isReturnStatement(stmt) || ts.isThrowStatement(stmt)) return true;
  if (ts.isBlock(stmt)) {
    const last = stmt.statements[stmt.statements.length - 1];
    return last ? alwaysExits(last) : false;
  }
  if (ts.isIfStatement(stmt)) return Boolean(stmt.elseStatement) && alwaysExits(stmt.thenStatement) && alwaysExits(stmt.elseStatement as ts.Statement);
  return false;
}

function clauseExits(clause: ts.CaseClause | ts.DefaultClause): boolean {
  const last = clause.statements[clause.statements.length - 1];
  if (!last) return false;
  return ts.isBreakStatement(last) || ts.isContinueStatement(last) || alwaysExits(last);
}

function exitsAfter(child: ts.Node, block: ts.Block): boolean {
  const idx = block.statements.findIndex((st) => st === child);
  return idx >= 0 && block.statements.slice(idx + 1).some((st) => ts.isBreakStatement(st) || alwaysExits(st));
}

function repeatedByLoop(node: ts.Node, root: ts.Node): boolean {
  let child: ts.Node = node;
  let cur: ts.Node | undefined = node.parent;
  let exits = false;
  while (cur && cur !== root) {
    if ((ts.isArrowFunction(cur) || ts.isFunctionExpression(cur)) && ts.isCallExpression(cur.parent)) return true;
    if (ts.isIterationStatement(cur, false)) return !exits;
    if (ts.isBlock(cur) && exitsAfter(child, cur)) exits = true;
    child = cur;
    cur = cur.parent;
  }
  return false;
}

function earlyExitBranch(stmt: ts.Node, toward: ts.Node | undefined): boolean {
  if (!ts.isIfStatement(stmt)) return false;
  if (toward === stmt.thenStatement) return alwaysExits(stmt.thenStatement);
  if (toward === stmt.elseStatement && stmt.elseStatement) return alwaysExits(stmt.elseStatement);
  return false;
}

function mutuallyExclusive(a: ts.Node, b: ts.Node, root: ts.Node): boolean {
  const pa = ancestors(a, root);
  const pb = ancestors(b, root);
  let i = 0;
  while (i < pa.length && i < pb.length && pa[i] === pb[i]) i += 1;
  const lca = pa[i - 1];
  const ca = pa[i];
  const cb = pb[i];
  if (!lca || !ca || !cb) return false;
  if (ts.isIfStatement(lca) || ts.isConditionalExpression(lca)) return !isCondition(lca, ca) && !isCondition(lca, cb);
  if (ts.isCaseBlock(lca)) {
    const first = ca.getStart() <= cb.getStart() ? ca : cb;
    return (ts.isCaseClause(first) || ts.isDefaultClause(first)) && clauseExits(first);
  }
  if (ts.isBlock(lca) || ts.isSourceFile(lca) || ts.isCaseClause(lca) || ts.isDefaultClause(lca)) {
    const first = ca.getStart() <= cb.getStart() ? { stmt: ca, path: pa } : { stmt: cb, path: pb };
    return earlyExitBranch(first.stmt, first.path[i + 1]);
  }
  return false;
}

function isCondition(node: ts.IfStatement | ts.ConditionalExpression, child: ts.Node): boolean {
  return ts.isIfStatement(node) ? child === node.expression : child === node.condition;
}

export function parameterNames(fn: ts.SignatureDeclaration): ReadonlySet<string> {
  const out = new Set<string>();
  for (const p of fn.parameters) if (ts.isIdentifier(p.name)) out.add(p.name.text);
  return out;
}

export function hasOverlappingRecursion(selfCalls: readonly ts.CallExpression[], params: ReadonlySet<string>, body: ts.Node): boolean {
  const ctx: StepContext = { params, aliases: collectAliases(body, params) };
  const shrinking = selfCalls.filter((c) => steppedParameters(c, ctx).size > 0);
  const looped = shrinking.some((c) => repeatedByLoop(c, body) && (descents(c, ctx, body).size === 0 || stepsByBoundElement(c, ctx, body)));
  if (looped) return true;
  for (let i = 0; i < shrinking.length; i += 1) {
    for (let j = i + 1; j < shrinking.length; j += 1) {
      const a = shrinking[i];
      const b = shrinking[j];
      if (!a || !b || mutuallyExclusive(a, b, body) || !sameDescents(a, b, ctx, body)) continue;
      const shared = [...referencedParameters(a, ctx)].some((p) => referencedParameters(b, ctx).has(p));
      if (shared) return true;
    }
  }
  return false;
}

function isMemoWrapped(fn: ts.Node): boolean {
  const call = fn.parent;
  if (!call || !ts.isCallExpression(call) || call.arguments[0] !== fn) return false;
  const callee = call.expression;
  const name = ts.isIdentifier(callee) ? callee.text : ts.isPropertyAccessExpression(callee) ? callee.name.text : "";
  return /memo|cache/i.test(name);
}

function keyedOnParameters(key: ts.Expression | undefined, params: ReadonlySet<string>, locals: ReadonlyMap<string, ts.Expression>, hops = 0): boolean {
  if (!key) return false;
  let found = false;
  const visit = (n: ts.Node): void => {
    if (found) return;
    if (ts.isIdentifier(n)) {
      const local = locals.get(n.text);
      found = params.has(n.text) || (local !== undefined && hops < 2 && keyedOnParameters(local, params, locals, hops + 1));
    } else ts.forEachChild(n, visit);
  };
  visit(key);
  return found;
}

export function hasMemoTable(fn: ts.Node, body: ts.Node, params: ReadonlySet<string>): boolean {
  if (isMemoWrapped(fn)) return true;
  const locals = new Map<string, ts.Expression>();
  const reads = new Set<string>();
  const writes = new Set<string>();
  const collect = (n: ts.Node): void => {
    if (ts.isVariableDeclaration(n) && ts.isIdentifier(n.name) && n.initializer) locals.set(n.name.text, n.initializer);
    ts.forEachChild(n, collect);
  };
  collect(body);
  const visit = (n: ts.Node): void => {
    if (ts.isCallExpression(n) && ts.isPropertyAccessExpression(n.expression)) {
      const root = rootIdentifier(n.expression.expression);
      const m = n.expression.name.text;
      const keyed = keyedOnParameters(n.arguments[0], params, locals);
      if (root && keyed && (m === "get" || m === "has")) reads.add(root.text);
      if (root && keyed && m === "set") writes.add(root.text);
    } else if (ts.isElementAccessExpression(n)) {
      const root = rootIdentifier(n.expression);
      const assigned = ts.isBinaryExpression(n.parent) && n.parent.left === n && n.parent.operatorToken.kind === ts.SyntaxKind.EqualsToken;
      if (root && keyedOnParameters(n.argumentExpression, params, locals)) (assigned ? writes : reads).add(root.text);
    }
    ts.forEachChild(n, visit);
  };
  visit(body);
  return [...reads].some((r) => writes.has(r));
}
