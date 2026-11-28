import ts from "typescript";

export type CollectionOrigin = "literal" | "unranked" | "input" | "typed" | "io";

export interface Origin {
  readonly origin: CollectionOrigin;
  readonly viaElement: boolean;
}

const ORIGIN_RANK: Record<CollectionOrigin, number> = { literal: 0, unranked: 1, input: 2, typed: 3, io: 4 };
const ELEMENT_METHODS = new Set(["forEach", "map", "filter", "reduce", "reduceRight", "flatMap", "some", "every", "find", "findIndex", "findLast", "sort"]);
const ELEMENT_RETURNING_METHODS = new Set(["find", "findLast", "at", "pop", "shift"]);
const PASS_THROUGH_METHODS = new Set(["filter", "map", "flatMap", "slice", "concat", "sort", "toSorted", "reverse", "flat", "values", "keys", "entries", "from", "split"]);
const IO_MEMBERS = new Set(["docs", "rows"]);
const SNAPSHOT_RE = /snapshot$/i;
const MUTATING_METHODS = new Set(["push", "unshift", "splice", "add", "set"]);
const PLURAL_RE = /(?:[^su]s|ies|list|array|items|rows|entries|records|dataset|data|dict|dictionary)$/i;
const IO_CALLS = new Set(["readdirSync", "readdir", "require", "fetch"]);
const FILE_TEXT_CALLS = new Set(["readFileSync", "readFile"]);
const TEXT_METHODS = new Set(["trim", "toString", "trimEnd", "trimStart"]);
const LIST_CALL_RE = /^(?:list|fetch|load|query|search|scan|select)[A-Z]|^find(?:All|Many)|All(?:[A-Z]|$)|^get[A-Z]\w*s$/;
const BARE_LIST_CALLS = new Set(["list", "all", "query", "select", "search", "scan", "findAll", "findMany", "getAll"]);
const ARRAYISH_TYPE_RE = /(?:List|Collection|Catalog|Array|Set)$/;
const NON_ARRAY_TYPE_RE = /(?:Props|Options|Params|Args|Settings|Status|Details|Attributes|Fields)$/;
const CONSTANT_NAME_RE = /^[A-Z][A-Z0-9_]*$/;
const READ_ONLY_CALLS = new Set(["includes", "indexOf", "has", "some", "every", "find", "findIndex", "stringify", "log", "warn", "error", "info", "debug", "isArray", "String", "Boolean", "Number"]);
const MAX_ALIAS_HOPS = 4;
const MAX_DEPTH = 12;
const UNRANKED: Origin = { origin: "unranked", viaElement: false };
const LITERAL: Origin = { origin: "literal", viaElement: false };
const TYPED: Origin = { origin: "typed", viaElement: false };

type Declared =
  | { readonly kind: "param"; readonly type: ts.TypeNode | undefined; readonly fn: ts.SignatureDeclaration }
  | { readonly kind: "var"; readonly decl: ts.VariableDeclaration }
  | { readonly kind: "loop"; readonly iterated: ts.Expression | undefined }
  | { readonly kind: "enum" }
  | { readonly kind: "import"; readonly namespace: boolean }
  | { readonly kind: "none" };

function strongest(a: Origin, b: Origin): Origin {
  if (ORIGIN_RANK[a.origin] !== ORIGIN_RANK[b.origin]) return ORIGIN_RANK[a.origin] > ORIGIN_RANK[b.origin] ? a : b;
  return a.viaElement ? b : a;
}

function unwrap(expr: ts.Expression): ts.Expression {
  let cur = expr;
  while (ts.isParenthesizedExpression(cur) || ts.isAsExpression(cur) || ts.isNonNullExpression(cur) || ts.isSatisfiesExpression(cur) || ts.isTypeAssertionExpression(cur)) {
    cur = cur.expression;
  }
  return cur;
}

function localTypeAlias(ref: ts.TypeReferenceNode): ts.TypeNode | "unresolved" | "declared" {
  const name = ref.typeName.getText();
  for (const st of ref.getSourceFile().statements) {
    if (ts.isTypeAliasDeclaration(st) && st.name.text === name) return st.type;
    if ((ts.isInterfaceDeclaration(st) || ts.isClassDeclaration(st) || ts.isEnumDeclaration(st)) && st.name?.text === name) return "declared";
  }
  return "unresolved";
}

function arrayishTypeName(name: string): boolean {
  if (NON_ARRAY_TYPE_RE.test(name)) return false;
  return ARRAYISH_TYPE_RE.test(name) || PLURAL_RE.test(name);
}

function isArrayType(type: ts.TypeNode | undefined, hops = 0): boolean {
  if (!type || hops > MAX_ALIAS_HOPS) return false;
  if (ts.isArrayTypeNode(type) || ts.isTupleTypeNode(type)) return true;
  if (ts.isTypeOperatorNode(type)) return isArrayType(type.type, hops);
  if (ts.isUnionTypeNode(type)) return type.types.some((t) => isArrayType(t, hops));
  if (!ts.isTypeReferenceNode(type)) return false;
  if (/^(?:Array|ReadonlyArray)$/.test(type.typeName.getText())) return true;
  const alias = localTypeAlias(type);
  if (alias === "declared") return false;
  if (alias === "unresolved") return type.typeArguments === undefined && arrayishTypeName(type.typeName.getText());
  return isArrayType(alias, hops + 1);
}

function bindingMatches(name: ts.BindingName, target: string): ts.BindingElement | ts.Identifier | null {
  if (ts.isIdentifier(name)) return name.text === target ? name : null;
  for (const el of name.elements) {
    if (ts.isOmittedExpression(el)) continue;
    if (ts.isIdentifier(el.name) && el.name.text === target) return el;
    const nested = bindingMatches(el.name, target);
    if (nested) return nested;
  }
  return null;
}

function memberType(type: ts.TypeNode | undefined, member: string): ts.TypeNode | undefined {
  if (!type || !ts.isTypeLiteralNode(type)) return undefined;
  for (const m of type.members) {
    if (ts.isPropertySignature(m) && m.name.getText() === member) return m.type;
  }
  return undefined;
}

function paramDeclared(fn: ts.SignatureDeclaration, target: string): Declared | null {
  for (const p of fn.parameters) {
    const hit = bindingMatches(p.name, target);
    if (!hit) continue;
    const type = ts.isIdentifier(hit) ? p.type : memberType(p.type, ts.isBindingElement(hit) && hit.propertyName ? hit.propertyName.getText() : target);
    return { kind: "param", type, fn };
  }
  return null;
}

function statementDeclared(statements: ts.NodeArray<ts.Statement>, target: string): Declared | null {
  for (const st of statements) {
    if (ts.isVariableStatement(st)) {
      const decl = st.declarationList.declarations.find((d) => bindingMatches(d.name, target));
      if (decl) return { kind: "var", decl };
    } else if (ts.isEnumDeclaration(st) && st.name.text === target) {
      return { kind: "enum" };
    }
  }
  return null;
}

function importDeclared(sf: ts.SourceFile, target: string): Declared | null {
  for (const st of sf.statements) {
    if (!ts.isImportDeclaration(st) || !st.importClause || st.importClause.isTypeOnly) continue;
    const clause = st.importClause;
    if (clause.name?.text === target) return { kind: "import", namespace: false };
    const bindings = clause.namedBindings;
    if (bindings && ts.isNamespaceImport(bindings) && bindings.name.text === target) return { kind: "import", namespace: true };
    if (bindings && ts.isNamedImports(bindings) && bindings.elements.some((el) => el.name.text === target)) return { kind: "import", namespace: false };
  }
  return null;
}

function isLocalFunction(sf: ts.SourceFile, name: string): boolean {
  return sf.statements.some(
    (st) =>
      (ts.isFunctionDeclaration(st) && st.name?.text === name) ||
      (ts.isVariableStatement(st) && st.declarationList.declarations.some((d) => ts.isIdentifier(d.name) && d.name.text === name)),
  );
}

function resolveDeclaration(id: ts.Identifier): Declared {
  const target = id.text;
  let cur: ts.Node | undefined = id.parent;
  while (cur) {
    if (ts.isFunctionLike(cur)) {
      const hit = paramDeclared(cur, target);
      if (hit) return hit;
    } else if ((ts.isForOfStatement(cur) || ts.isForInStatement(cur)) && ts.isVariableDeclarationList(cur.initializer)) {
      if (cur.initializer.declarations.some((d) => bindingMatches(d.name, target))) return { kind: "loop", iterated: ts.isForOfStatement(cur) ? cur.expression : undefined };
    } else if (ts.isForStatement(cur) && cur.initializer && ts.isVariableDeclarationList(cur.initializer)) {
      const decl = cur.initializer.declarations.find((d) => bindingMatches(d.name, target));
      if (decl) return { kind: "var", decl };
    } else if (ts.isBlock(cur) || ts.isSourceFile(cur) || ts.isModuleBlock(cur) || ts.isCaseClause(cur) || ts.isDefaultClause(cur)) {
      const hit = statementDeclared(cur.statements, target);
      if (hit) return hit;
      if (ts.isSourceFile(cur)) return importDeclared(cur, target) ?? { kind: "none" };
    }
    cur = cur.parent;
  }
  return { kind: "none" };
}

function elementSource(fn: ts.Node): ts.Expression | null {
  const call = fn.parent;
  if (!call || !ts.isCallExpression(call) || !ts.isPropertyAccessExpression(call.expression)) return null;
  return ELEMENT_METHODS.has(call.expression.name.text) ? call.expression.expression : null;
}

function asElement(parent: Origin): Origin {
  return parent.origin === "literal" ? LITERAL : { origin: parent.origin, viaElement: true };
}

function isFileText(expr: ts.Expression, hops = 0): boolean {
  let e = unwrap(expr);
  if (ts.isAwaitExpression(e)) e = unwrap(e.expression);
  if (ts.isIdentifier(e) && hops < MAX_ALIAS_HOPS) {
    const declared = resolveDeclaration(e);
    return declared.kind === "var" && declared.decl.initializer !== undefined && isFileText(declared.decl.initializer, hops + 1);
  }
  if (!ts.isCallExpression(e)) return false;
  if (ts.isPropertyAccessExpression(e.expression) && TEXT_METHODS.has(e.expression.name.text)) return isFileText(e.expression.expression, hops);
  return FILE_TEXT_CALLS.has(calleeName(e));
}

function isIoShaped(e: ts.Expression): boolean {
  if (ts.isAwaitExpression(e)) return !isFileText(e);
  if (ts.isIdentifier(e)) return SNAPSHOT_RE.test(e.text);
  if (ts.isPropertyAccessExpression(e)) return IO_MEMBERS.has(e.name.text) || SNAPSHOT_RE.test(e.name.text);
  return ts.isCallExpression(e) && e.arguments.length === 0 && ts.isPropertyAccessExpression(e.expression) && e.expression.name.text === "json";
}

function isConstantElement(e: ts.Expression): boolean {
  return (
    ts.isStringLiteralLike(e) ||
    ts.isNumericLiteral(e) ||
    ts.isIdentifier(e) ||
    ts.isPropertyAccessExpression(e) ||
    ts.isObjectLiteralExpression(e) ||
    ts.isArrayLiteralExpression(e) ||
    ts.isPrefixUnaryExpression(e) ||
    e.kind === ts.SyntaxKind.TrueKeyword ||
    e.kind === ts.SyntaxKind.FalseKeyword ||
    e.kind === ts.SyntaxKind.NullKeyword
  );
}

const mutatedByScope = new WeakMap<ts.Node, ReadonlySet<string>>();

function targetName(expr: ts.Expression): string | null {
  const e = unwrap(expr);
  if (ts.isIdentifier(e)) return e.text;
  if (!ts.isPropertyAccessExpression(e) && !ts.isElementAccessExpression(e)) return null;
  const base = unwrap(e.expression);
  return ts.isIdentifier(base) ? base.text : null;
}

function mutatedNames(scope: ts.Node): ReadonlySet<string> {
  const cached = mutatedByScope.get(scope);
  if (cached) return cached;
  const names = new Set<string>();
  const add = (name: string | null): void => {
    if (name !== null) names.add(name);
  };
  const visit = (n: ts.Node): void => {
    if (ts.isCallExpression(n) && ts.isPropertyAccessExpression(n.expression) && MUTATING_METHODS.has(n.expression.name.text)) add(targetName(n.expression.expression));
    if (ts.isBinaryExpression(n) && n.operatorToken.kind === ts.SyntaxKind.EqualsToken) add(targetName(n.left));
    if (ts.isCallExpression(n) && !READ_ONLY_CALLS.has(calleeName(n))) for (const a of n.arguments) if (ts.isIdentifier(unwrap(a))) add(targetName(a));
    ts.forEachChild(n, visit);
  };
  visit(scope);
  mutatedByScope.set(scope, names);
  return names;
}

function isMutated(decl: ts.Node, name: string): boolean {
  let scope: ts.Node = decl;
  while (scope.parent && !ts.isBlock(scope) && !ts.isSourceFile(scope)) scope = scope.parent;
  return mutatedNames(scope).has(name);
}

function originOfVar(decl: ts.VariableDeclaration, name: string, plural: boolean, depth: number): Origin {
  const init = decl.initializer;
  const typed = isArrayType(decl.type);
  if (!init) return typed ? TYPED : UNRANKED;
  if (typed) {
    const inferred = originOfInit(decl, init, name, plural, depth);
    return inferred.origin === "literal" ? inferred : strongest(inferred, TYPED);
  }
  return originOfInit(decl, init, name, plural, depth);
}

function originOfInit(decl: ts.VariableDeclaration, init: ts.Expression, name: string, plural: boolean, depth: number): Origin {
  const e = unwrap(init);
  const seeded = ts.isArrayLiteralExpression(e) || ts.isObjectLiteralExpression(e);
  if (seeded && isMutated(decl, name)) return ts.isArrayLiteralExpression(e) ? { origin: "input", viaElement: false } : UNRANKED;
  if (plural && isEmptyArray(init)) return { origin: "input", viaElement: false };
  return originOf(init, plural, depth + 1);
}

function calleeName(call: ts.CallExpression): string {
  const callee = call.expression;
  if (ts.isIdentifier(callee)) return callee.text;
  if (ts.isPropertyAccessExpression(callee)) return callee.name.text;
  return "";
}

function originOfIdentifier(id: ts.Identifier, plural: boolean, depth: number, chained: boolean): Origin {
  const declared = resolveDeclaration(id);
  const pluralHere = plural || PLURAL_RE.test(id.text);
  const unresolved: Origin = pluralHere ? { origin: "input", viaElement: false } : UNRANKED;
  switch (declared.kind) {
    case "enum":
      return LITERAL;
    case "none":
      return unresolved;
    case "import":
      if (chained || declared.namespace) return unresolved;
      return CONSTANT_NAME_RE.test(id.text) && !isMutated(id.getSourceFile(), id.text) ? UNRANKED : unresolved;
    case "loop":
      return declared.iterated ? asElement(originOf(declared.iterated, false, depth + 1)) : UNRANKED;
    case "param": {
      const source = elementSource(declared.fn);
      if (source && !isArrayType(declared.type)) return asElement(originOf(source, false, depth + 1));
      if (isArrayType(declared.type)) return { origin: "typed", viaElement: false };
      return pluralHere ? { origin: "input", viaElement: false } : UNRANKED;
    }
    case "var":
      return originOfVar(declared.decl, id.text, pluralHere, depth);
    default: {
      const exhaustive: never = declared;
      throw new Error(`Unhandled declaration kind: ${String(exhaustive)}`);
    }
  }
}

function isPromiseCombinator(callee: ts.Expression): boolean {
  return ts.isPropertyAccessExpression(callee) && ts.isIdentifier(callee.expression) && callee.expression.text === "Promise";
}

function isEmptyArray(expr: ts.Expression): boolean {
  const e = unwrap(expr);
  return ts.isArrayLiteralExpression(e) && e.elements.length === 0;
}

function originOfCall(call: ts.CallExpression, plural: boolean, depth: number): Origin {
  const callee = call.expression;
  if (ts.isPropertyAccessExpression(callee)) {
    const recv = unwrap(callee.expression);
    if (ts.isIdentifier(recv) && recv.text === "JSON" && callee.name.text === "parse") {
      const arg = call.arguments[0];
      if (arg && isFileText(arg)) return { origin: "io", viaElement: false };
      return arg ? originOf(arg, plural, depth + 1) : UNRANKED;
    }
    if (callee.name.text === "split" && isFileText(recv)) return { origin: "io", viaElement: false };
    if (ts.isIdentifier(recv) && (recv.text === "Object" || recv.text === "Array")) {
      const arg = call.arguments[0];
      return arg && !ts.isObjectLiteralExpression(unwrap(arg)) ? originOf(arg, plural, depth + 1) : UNRANKED;
    }
    if (PASS_THROUGH_METHODS.has(callee.name.text)) return originOf(recv, plural, depth + 1);
    if (ELEMENT_RETURNING_METHODS.has(callee.name.text)) return plural ? originOf(recv, false, depth + 1) : asElement(originOf(recv, false, depth + 1));
  }
  const name = calleeName(call);
  if (IO_CALLS.has(name) || LIST_CALL_RE.test(name)) return { origin: "io", viaElement: false };
  if (BARE_LIST_CALLS.has(name) && !isPromiseCombinator(callee) && !(ts.isIdentifier(callee) && isLocalFunction(call.getSourceFile(), name))) return { origin: "io", viaElement: false };
  if (!plural) return UNRANKED;
  return call.arguments.reduce<Origin>((best, arg) => {
    const o = originOf(arg, plural, depth + 1);
    return o.origin === "literal" ? best : strongest(best, o);
  }, UNRANKED);
}

function originOf(expr: ts.Expression, plural: boolean, depth: number): Origin {
  if (depth > MAX_DEPTH) return UNRANKED;
  const e = unwrap(expr);
  if (isIoShaped(e)) return { origin: "io", viaElement: false };
  if (ts.isArrayLiteralExpression(e)) {
    const spreads = e.elements.filter(ts.isSpreadElement);
    if (spreads.length === 0) return e.elements.length > 0 && e.elements.every(isConstantElement) ? LITERAL : UNRANKED;
    return spreads.reduce<Origin>((acc, s) => strongest(acc, originOf(s.expression, plural, depth + 1)), LITERAL);
  }
  if (ts.isObjectLiteralExpression(e)) return e.properties.length > 0 ? LITERAL : UNRANKED;
  if (ts.isStringLiteralLike(e)) return LITERAL;
  if (ts.isCallExpression(e)) return originOfCall(e, plural, depth);
  if (ts.isConditionalExpression(e)) return strongest(originOf(e.whenTrue, plural, depth + 1), originOf(e.whenFalse, plural, depth + 1));
  if (ts.isBinaryExpression(e)) return strongest(originOf(e.left, plural, depth + 1), originOf(e.right, plural, depth + 1));
  if (ts.isPropertyAccessExpression(e) && e.expression.kind === ts.SyntaxKind.ThisKeyword) {
    if (isArrayType(classFieldType(e))) return TYPED;
    return plural || PLURAL_RE.test(e.name.text) ? { origin: "input", viaElement: false } : UNRANKED;
  }
  if (ts.isPropertyAccessExpression(e)) {
    const base = unwrap(e.expression);
    const pluralHere = plural || PLURAL_RE.test(e.name.text);
    return ts.isIdentifier(base) ? originOfIdentifier(base, pluralHere, depth + 1, true) : originOf(base, pluralHere, depth + 1);
  }
  if (ts.isElementAccessExpression(e)) return asElement(originOf(e.expression, false, depth + 1));
  if (ts.isIdentifier(e)) return originOfIdentifier(e, plural, depth, false);
  return UNRANKED;
}

function classFieldType(access: ts.PropertyAccessExpression): ts.TypeNode | undefined {
  let cur: ts.Node | undefined = access.parent;
  while (cur && !ts.isClassLike(cur)) cur = cur.parent;
  if (!cur) return undefined;
  for (const m of cur.members) {
    if (ts.isPropertyDeclaration(m) && m.name.getText() === access.name.text) return m.type;
  }
  return undefined;
}

export function isImportedConstant(expr: ts.Expression | null): boolean {
  const e = expr ? unwrap(expr) : null;
  if (!e || !ts.isIdentifier(e) || !CONSTANT_NAME_RE.test(e.text)) return false;
  const declared = resolveDeclaration(e);
  return declared.kind === "import" && !declared.namespace && !isMutated(e.getSourceFile(), e.text);
}

export function classifyCollection(expr: ts.Expression | null): Origin {
  return expr ? originOf(expr, false, 0) : UNRANKED;
}

function indexLoopCollection(loop: ts.ForStatement): ts.Expression | null {
  const cond = loop.condition;
  if (!cond || !ts.isBinaryExpression(cond)) return null;
  const bound = unwrap(cond.right);
  if (ts.isPropertyAccessExpression(bound) && bound.name.text === "length") return bound.expression;
  if (!ts.isIdentifier(bound) || !loop.initializer || !ts.isVariableDeclarationList(loop.initializer)) return null;
  const cached = loop.initializer.declarations.find((d) => ts.isIdentifier(d.name) && d.name.text === bound.text)?.initializer;
  const len = cached ? unwrap(cached) : undefined;
  return len && ts.isPropertyAccessExpression(len) && len.name.text === "length" ? len.expression : null;
}

export function enclosingLoop(node: ts.Node): { readonly loop: ts.Node; readonly collection: ts.Expression | null } | null {
  let cur: ts.Node | undefined = node.parent;
  while (cur) {
    if (ts.isForOfStatement(cur)) return { loop: cur, collection: cur.expression };
    if (ts.isForStatement(cur)) return { loop: cur, collection: indexLoopCollection(cur) };
    if (ts.isWhileStatement(cur) || ts.isDoStatement(cur) || ts.isForInStatement(cur)) return { loop: cur, collection: null };
    if (ts.isArrowFunction(cur) || ts.isFunctionExpression(cur)) {
      const source = elementSource(cur);
      if (source) return { loop: cur, collection: source };
      if (!ts.isCallExpression(cur.parent) || !cur.parent.arguments.includes(cur as ts.Expression)) return null;
      cur = cur.parent.parent;
      continue;
    }
    if (ts.isFunctionLike(cur)) return null;
    cur = cur.parent;
  }
  return null;
}
