import ts from "typescript";
import { classifyCollection, enclosingLoop, isImportedConstant } from "./innerCollectionOrigin.ts";
import type { HotspotSignal } from "./types.ts";

export interface HotspotRank {
  readonly severity: "high" | "medium";
  readonly hotspotSignal: HotspotSignal;
}

const TINY_DOMAIN_WORDS = new Set(["weekday", "day", "month", "hour", "role", "scope", "locale", "language", "currency", "currencies", "column"]);
const OPS_SEGMENTS = new Set([".github", "scripts", "script", "tools", "tooling", "ci", "infra", "e2e"]);
const WORKSPACE_ROOTS = new Set(["packages", "apps", "services", "libs"]);

function isOpsPath(file: string): boolean {
  const dirs = file.split("/").slice(0, -1);
  const at = OPS_SEGMENTS.has(dirs[0] ?? "") ? 0 : WORKSPACE_ROOTS.has(dirs[0] ?? "") && OPS_SEGMENTS.has(dirs[2] ?? "") ? 2 : undefined;
  return at !== undefined && !dirs.slice(at + 1).includes("src");
}

function loopNesting(site: ts.Node): number {
  let count = 0;
  let cur = enclosingLoop(site);
  while (cur && count < 4) {
    count += 1;
    cur = enclosingLoop(cur.loop);
  }
  return count;
}

function collectionName(expr: ts.Expression | null): string {
  let cur = expr;
  while (cur) {
    if (ts.isParenthesizedExpression(cur) || ts.isAsExpression(cur) || ts.isNonNullExpression(cur)) cur = cur.expression;
    else if (ts.isCallExpression(cur) && ts.isPropertyAccessExpression(cur.expression)) cur = cur.expression.expression;
    else if (ts.isPropertyAccessExpression(cur)) return cur.name.text;
    else if (ts.isIdentifier(cur)) return cur.text;
    else return "";
  }
  return "";
}

function isBoundedDomainName(name: string): boolean {
  const words = name.split(/(?=[A-Z])|_/).filter(Boolean);
  const last = (words[words.length - 1] ?? "").toLowerCase();
  return [last, last.replace(/s$/, ""), last.replace(/es$/, ""), last.replace(/ies$/, "y")].some((w) => TINY_DOMAIN_WORDS.has(w));
}

function firstUnboundedOuterLoop(from: ts.Node): { readonly loop: ts.Node | null; readonly collection: ts.Expression | null; readonly allLiteral: boolean } {
  let cur = enclosingLoop(from);
  let sawLiteral = false;
  for (let hops = 0; cur && hops < 6; hops += 1) {
    if (classifyCollection(cur.collection).origin !== "literal") return { loop: cur.loop, collection: cur.collection, allLiteral: false };
    sawLiteral = true;
    cur = enclosingLoop(cur.loop);
  }
  return { loop: null, collection: null, allLiteral: sawLiteral };
}

export function rankLookupSite(file: string, site: ts.Node, innerExpr: ts.Expression | null): HotspotRank | null {
  const innerLoop = innerExpr ? null : enclosingLoop(site);
  const innerCollection = innerExpr ?? innerLoop?.collection ?? null;
  const inner = classifyCollection(innerCollection);
  const outer = firstUnboundedOuterLoop(innerLoop ? innerLoop.loop : site);
  if (inner.origin === "literal" || outer.allLiteral) return null;
  const perElement = inner.viaElement && loopNesting(site) < (innerExpr ? 2 : 3);
  if (!outer.loop || inner.origin === "unranked" || isImportedConstant(outer.collection)) return { severity: "medium", hotspotSignal: isOpsPath(file) ? "tooling" : "unranked" };
  if (inner.origin === "io") return { severity: "high", hotspotSignal: "io" };
  if (perElement) return { severity: "medium", hotspotSignal: "bounded" };
  if (isOpsPath(file)) return { severity: "medium", hotspotSignal: "tooling" };
  if (inner.origin === "typed" && !inner.viaElement) return { severity: "high", hotspotSignal: "input" };
  if (isBoundedDomainName(collectionName(innerCollection)) || isBoundedDomainName(collectionName(outer.collection))) return { severity: "medium", hotspotSignal: "bounded" };
  return { severity: "high", hotspotSignal: "input" };
}

export function rankStructuralSite(file: string, site: ts.Node, mutated: ts.Expression | null): HotspotRank | null {
  const origin = classifyCollection(mutated ?? enclosingLoop(site)?.collection ?? null);
  if (origin.origin === "literal" && !mutated) return null;
  if (origin.origin === "io") return { severity: "high", hotspotSignal: "structural" };
  if (isOpsPath(file)) return { severity: "medium", hotspotSignal: "tooling" };
  if (origin.origin === "unranked" || origin.origin === "literal") return { severity: "medium", hotspotSignal: "unranked" };
  return { severity: "high", hotspotSignal: "structural" };
}
