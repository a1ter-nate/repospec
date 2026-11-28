import fs from "node:fs";
import path from "node:path";
import ts from "typescript";
import { classifyVendorPackage } from "@repospec/plugin";

const MODULE_IMPORT_RE = /(?:from\s+|require\(\s*|import\(\s*)["']([^"']+)["']/g;
const MODULE_EXTENSIONS = [".ts", ".tsx", ".mts", ".js", "/index.ts", "/index.js", ""];

const RACE_RE = /Promise\.race\s*\(/;
const TIMER_RE = /\b(?:setTimeout|sleep|delay|AbortSignal\.timeout)\s*\(/;
const ABORT_RE = /AbortSignal\.timeout\s*\(|\.abort\s*\(/;

export function hasRealTimeBound(text: string): boolean {
  return (RACE_RE.test(text) && TIMER_RE.test(text)) || (ABORT_RE.test(text) && TIMER_RE.test(text));
}

export interface StepScope {
  localBodies: ReadonlyMap<string, ts.ConciseBody>;
  messagingNames: ReadonlySet<string>;
  calleeBodyText(name: string): string | undefined;
}

interface ImportRef {
  spec: string;
  imported: string;
}

const moduleCache = new Map<string, ts.SourceFile | null>();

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

function importsMessagingSdk(text: string): boolean {
  return [...text.matchAll(MODULE_IMPORT_RE)].some((m) => m[1] !== undefined && classifyVendorPackage(m[1]) === "messaging");
}

function chainHeadName(expr: ts.Expression): string | undefined {
  let cur: ts.Expression = expr;
  while (ts.isPropertyAccessExpression(cur) || ts.isCallExpression(cur) || ts.isNewExpression(cur) || ts.isAwaitExpression(cur)) {
    cur = cur.expression;
  }
  return ts.isIdentifier(cur) ? cur.text : undefined;
}

function collectMessagingNames(
  sf: ts.SourceFile,
  imports: ReadonlyMap<string, ImportRef>,
  isMessagingModule: (spec: string) => boolean,
): Set<string> {
  const names = new Set<string>();
  for (const [local, binding] of imports) if (isMessagingModule(binding.spec)) names.add(local);
  if (names.size === 0) return names;
  const visit = (node: ts.Node): void => {
    if (ts.isParameter(node) && ts.isIdentifier(node.name) && node.type && ts.isTypeReferenceNode(node.type)) {
      if (names.has(node.type.typeName.getText(sf))) names.add(node.name.text);
    }
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer) {
      const root = chainHeadName(node.initializer);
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
  const isMessagingModule = (spec: string): boolean => {
    if (classifyVendorPackage(spec) === "messaging") return true;
    const mod = loadRelativeModule(repoDir, relFile, spec);
    return mod !== null && importsMessagingSdk(mod.text);
  };
  const messagingNames = collectMessagingNames(sf, imports, isMessagingModule);
  const calleeBodyText = (name: string): string | undefined => {
    const local = localBodies.get(name);
    if (local) return local.getText(sf);
    const binding = imports.get(name);
    if (!binding || binding.imported === "*") return undefined;
    const mod = loadRelativeModule(repoDir, relFile, binding.spec);
    return mod ? functionBodies(mod).get(binding.imported)?.getText(mod) : undefined;
  };
  return { localBodies, messagingNames, calleeBodyText };
}
