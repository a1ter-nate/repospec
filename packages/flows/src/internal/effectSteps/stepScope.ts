import fs from "node:fs";
import path from "node:path";
import ts from "typescript";
import { classifyVendorPackage } from "@repospec/plugin";
import { callNameOf, chainRoot, isLatencyBudgetMs, unwrap } from "./ast.ts";

const MODULE_EXTENSIONS = [".ts", ".tsx", ".mts", ".js", "/index.ts", "/index.js", ""];
const SLEEP_FN_RE = /^(?:sleep|delay|wait)$/;

export interface StepScope {
  localBodies: ReadonlyMap<string, ts.ConciseBody>;
  messagingNames: ReadonlySet<string>;
  calleeHasTimeBound(name: string): boolean;
}

interface ImportRef {
  spec: string;
  imported: string;
}

const moduleCache = new Map<string, ts.SourceFile | null>();
const messagingExportCache = new Map<ts.SourceFile, Set<string>>();

export function resetStepScopeCache(): void {
  moduleCache.clear();
  messagingExportCache.clear();
}

function functionBodies(sf: ts.SourceFile): Map<string, ts.ConciseBody> {
  const bodies = new Map<string, ts.ConciseBody>();
  for (const stmt of sf.statements) {
    if (ts.isFunctionDeclaration(stmt) && stmt.name && stmt.body) bodies.set(stmt.name.text, stmt.body);
    if (!ts.isVariableStatement(stmt)) continue;
    for (const decl of stmt.declarationList.declarations) {
      const init = decl.initializer;
      if (ts.isIdentifier(decl.name) && init && (ts.isArrowFunction(init) || ts.isFunctionExpression(init))) {
        bodies.set(decl.name.text, init.body);
      }
    }
  }
  return bodies;
}

function importBindings(sf: ts.SourceFile): Map<string, ImportRef> {
  const out = new Map<string, ImportRef>();
  for (const stmt of sf.statements) {
    if (!ts.isImportDeclaration(stmt) || !ts.isStringLiteral(stmt.moduleSpecifier) || !stmt.importClause) continue;
    const spec = stmt.moduleSpecifier.text;
    const clause = stmt.importClause;
    if (clause.name) out.set(clause.name.text, { spec, imported: "default" });
    const named = clause.namedBindings;
    if (named && ts.isNamespaceImport(named)) out.set(named.name.text, { spec, imported: "*" });
    if (named && ts.isNamedImports(named)) {
      for (const el of named.elements) out.set(el.name.text, { spec, imported: (el.propertyName ?? el.name).text });
    }
  }
  return out;
}

function loadRelativeModule(repoDir: string | undefined, relFile: string, spec: string): ts.SourceFile | null {
  if (!repoDir || !spec.startsWith(".")) return null;
  const base = path.resolve(repoDir, path.dirname(relFile), spec);
  if (moduleCache.has(base)) return moduleCache.get(base) ?? null;
  let found: ts.SourceFile | null = null;
  for (const ext of MODULE_EXTENSIONS) {
    const probePath = base + ext;
    try {
      if (!fs.statSync(probePath).isFile()) continue;
      found = ts.createSourceFile(probePath, fs.readFileSync(probePath, "utf8"), ts.ScriptTarget.Latest, true);
      break;
    } catch {
      continue;
    }
  }
  moduleCache.set(base, found);
  return found;
}

function isExported(node: ts.Node): boolean {
  return ts.canHaveModifiers(node) && (ts.getModifiers(node) ?? []).some((m) => m.kind === ts.SyntaxKind.ExportKeyword);
}

function references(node: ts.Node, names: ReadonlySet<string>): boolean {
  let hit = false;
  const walk = (n: ts.Node): void => {
    if (hit) return;
    if (ts.isIdentifier(n) && names.has(n.text)) hit = true;
    else ts.forEachChild(n, walk);
  };
  walk(node);
  return hit;
}

function typeRefName(type: ts.TypeNode | undefined): string | undefined {
  return type && ts.isTypeReferenceNode(type) && ts.isIdentifier(type.typeName) ? type.typeName.text : undefined;
}

function messagingExportsOf(mod: ts.SourceFile): Set<string> {
  const cached = messagingExportCache.get(mod);
  if (cached) return cached;
  const sdkNames = new Set<string>();
  for (const [local, binding] of importBindings(mod)) {
    if (classifyVendorPackage(binding.spec) === "messaging") sdkNames.add(local);
  }
  const out = new Set<string>();
  const mark = (name: string, type: ts.TypeNode | undefined): void => {
    out.add(name);
    const typeName = typeRefName(type);
    if (typeName) out.add(typeName);
  };
  for (const stmt of sdkNames.size > 0 ? mod.statements : []) {
    if (!isExported(stmt)) continue;
    if (ts.isFunctionDeclaration(stmt) && stmt.name && stmt.body && references(stmt.body, sdkNames)) mark(stmt.name.text, stmt.type);
    if (!ts.isVariableStatement(stmt)) continue;
    for (const decl of stmt.declarationList.declarations) {
      if (ts.isIdentifier(decl.name) && decl.initializer && references(decl.initializer, sdkNames)) mark(decl.name.text, decl.type);
    }
  }
  messagingExportCache.set(mod, out);
  return out;
}

function numericConsts(sf: ts.SourceFile): Map<string, number> {
  const out = new Map<string, number>();
  for (const stmt of sf.statements) {
    if (!ts.isVariableStatement(stmt)) continue;
    for (const decl of stmt.declarationList.declarations) {
      const init = decl.initializer ? unwrap(decl.initializer) : undefined;
      if (ts.isIdentifier(decl.name) && init && ts.isNumericLiteral(init)) out.set(decl.name.text, Number(init.text.replace(/_/g, "")));
    }
  }
  return out;
}

function hasLatencyBound(body: ts.Node, sf: ts.SourceFile): boolean {
  const consts = numericConsts(sf);
  const underCap = (arg: ts.Expression | undefined): boolean => {
    const e = arg ? unwrap(arg) : undefined;
    if (!e) return false;
    if (ts.isNumericLiteral(e)) return isLatencyBudgetMs(Number(e.text.replace(/_/g, "")));
    return ts.isIdentifier(e) && isLatencyBudgetMs(consts.get(e.text) ?? Number.NaN);
  };
  let race = false;
  let abort = false;
  let timer = false;
  let signal = false;
  const walk = (n: ts.Node): void => {
    if (ts.isCallExpression(n)) {
      const name = callNameOf(n.expression);
      if (name === "Promise.race") race = true;
      if (name.endsWith(".abort")) abort = true;
      if (name === "AbortSignal.timeout" && underCap(n.arguments[0])) signal = true;
      if (name === "setTimeout" && underCap(n.arguments[1])) timer = true;
      if (SLEEP_FN_RE.test(name) && underCap(n.arguments[0])) timer = true;
    }
    ts.forEachChild(n, walk);
  };
  walk(body);
  return signal || (timer && (race || abort));
}

function collectMessagingNames(
  sf: ts.SourceFile,
  imports: ReadonlyMap<string, ImportRef>,
  isMessagingBinding: (binding: ImportRef) => boolean,
): Set<string> {
  const names = new Set<string>();
  for (const [local, binding] of imports) if (isMessagingBinding(binding)) names.add(local);
  if (names.size === 0) return names;
  const visit = (node: ts.Node): void => {
    if (ts.isParameter(node) && ts.isIdentifier(node.name) && node.type && ts.isTypeReferenceNode(node.type)) {
      if (names.has(node.type.typeName.getText(sf))) names.add(node.name.text);
    }
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer) {
      const root = chainRoot(node.initializer);
      if (root && names.has(root)) names.add(node.name.text);
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  visit(sf);
  return names;
}

export function buildStepScope(sf: ts.SourceFile, relFile: string, repoDir?: string): StepScope {
  const localBodies = functionBodies(sf);
  const imports = importBindings(sf);
  const isMessagingBinding = (binding: ImportRef): boolean => {
    if (classifyVendorPackage(binding.spec) === "messaging") return true;
    const mod = loadRelativeModule(repoDir, relFile, binding.spec);
    return mod !== null && messagingExportsOf(mod).has(binding.imported);
  };
  const messagingNames = collectMessagingNames(sf, imports, isMessagingBinding);
  const calleeHasTimeBound = (name: string): boolean => {
    const local = localBodies.get(name);
    if (local) return hasLatencyBound(local, sf);
    const binding = imports.get(name);
    if (!binding || binding.imported === "*") return false;
    const mod = loadRelativeModule(repoDir, relFile, binding.spec);
    const body = mod ? functionBodies(mod).get(binding.imported) : undefined;
    return mod !== null && body !== undefined && hasLatencyBound(body, mod);
  };
  return { localBodies, messagingNames, calleeHasTimeBound };
}
