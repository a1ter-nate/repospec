import type { RepoSpecV4 } from "@repospec/plugin";
import type { DrilldownIndex } from "../studio/drilldown.ts";

export const FIX_NEXT_HIT_LIMIT = 12;

export type CheckTier = "broken" | "fix_next" | "patterns" | "housekeeping" | "holding";

export interface CheckJumpTarget {
  kind: "map" | "flows" | "surfaces_config" | "surfaces_data" | "matrix";
  label: string;
  flowId?: string | null;
  file?: string | null;
}

export interface CheckFileGroup {
  file: string;
  unit: string;
  count: number;
  lines: number[];
  items: Array<{ line: number; subject: string; detail: string }>;
}

export interface CheckUnitGroup {
  unit: string;
  count: number;
  files: CheckFileGroup[];
}

export type CheckIconKind =
  | "layers"
  | "plug"
  | "bolt"
  | "clock"
  | "cycle"
  | "db"
  | "key"
  | "shield"
  | "doc"
  | "state";

export interface CheckItemModel {
  id: string;
  name: string;
  shortTitle: string;
  iconKind: CheckIconKind;
  status: "fail" | "warn" | "pass" | "na";
  severity: "error" | "warn" | "info";
  rung: string;
  tier: CheckTier;
  violationCount: number;
  loadedCount: number;
  statement: string;
  why: string;
  fix: string;
  benefit: string;
  sources: Array<{ label: string; url: string }>;
  applicabilityReason: string | null;
  wherePreview: string;
  unitSummary: string;
  unitGroups: CheckUnitGroup[];
  fileGroups: CheckFileGroup[];
  jumpTarget: CheckJumpTarget | null;
  isEnvDrift: boolean;
}

export interface CheckPlaceFinding {
  checkId: string;
  checkName: string;
  tier: CheckTier;
  line: number;
  subject: string;
  detail: string;
  fix: string;
}

export interface CheckPlaceModel {
  file: string;
  baseName: string;
  unit: string;
  hasSource: boolean;
  checkCount: number;
  hitCount: number;
  hasBroken: boolean;
  findings: CheckPlaceFinding[];
}

export interface ChecksModel {
  verdict: string;
  counts: {
    broken: number;
    brokenHits: number;
    fixNext: number;
    fixNextHits: number;
    patterns: number;
    patternHits: number;
    housekeeping: number;
    housekeepingHits: number;
    passed: number;
    na: number;
  };
  items: CheckItemModel[];
  places: CheckPlaceModel[];
  defaultCheckId: string | null;
}

export interface ChecksSpecInput {
  invariants: RepoSpecV4["invariants"];
}

export function classifyCheckTier(inv: {
  status: "fail" | "warn" | "pass" | "na";
  severity: "error" | "warn" | "info";
  violationCount: number;
}): CheckTier {
  if (inv.status === "fail") return "broken";
  if (inv.status === "pass" || inv.status === "na") return "holding";
  if (inv.severity === "info") return "housekeeping";
  return inv.violationCount <= FIX_NEXT_HIT_LIMIT ? "fix_next" : "patterns";
}

const SHORT_CHECK_META: ReadonlyArray<{
  match: string;
  title: string;
  icon: CheckIconKind;
}> = [
  { match: "layer-inversion", title: "Wrong layer direction", icon: "layers" },
  { match: "layer-bypass-datastore", title: "Direct database bypass", icon: "db" },
  { match: "vendor-leak", title: "Vendor SDK outside adapter", icon: "plug" },
  { match: "notify-before-commit", title: "Alert sent before save", icon: "bolt" },
  { match: "invalidate-before-write", title: "Cache cleared before save", icon: "bolt" },
  { match: "write-on-poll", title: "Database write on every poll", icon: "db" },
  { match: "blocking-noncritical-io", title: "Slow call blocking response", icon: "clock" },
  { match: "serial-independent-awaits", title: "Slow sequential waits", icon: "clock" },
  { match: "multi-writer", title: "Shared field without owner", icon: "db" },
  { match: "derived-state-sync", title: "Manually synced summary field", icon: "db" },
  { match: "io-inside-transaction", title: "External call inside DB lock", icon: "bolt" },
  { match: "cloud-resilience", title: "Unsafe retries or open queries", icon: "shield" },
  { match: "multi-domain-entity", title: "Shared table across teams", icon: "db" },
  { match: "bidirectional-domain", title: "Two-way domain loop", icon: "cycle" },
  { match: "module-tangle", title: "Circular module tangle", icon: "cycle" },
  { match: "workspace-cycles", title: "Circular package loop", icon: "cycle" },
  { match: "untested-high-fanin", title: "Untested core file", icon: "shield" },
  { match: "duplicate-state-enums", title: "Duplicate status lists", icon: "state" },
  { match: "env-contract-drift", title: "Undocumented env vars", icon: "key" },
  { match: "doc-path-drift", title: "Broken doc file links", icon: "doc" },
  { match: "runtime-imports-ops", title: "App imports dev script", icon: "plug" },
  { match: "iac-unlinked", title: "Unlinked cloud service", icon: "plug" },
  { match: "iac-undeclared-deploy-input", title: "Hidden deploy config flag", icon: "key" },
  { match: "unwired-quality-gates", title: "Check missing from CI", icon: "shield" },
  { match: "parnas-secret-leak", title: "Internal DB/SDK types leaked", icon: "key" },
  { match: "disjoint-caller-cohesion", title: "Grab-bag file for unrelated callers", icon: "layers" },
  { match: "invisible-coupling", title: "Hidden co-changing files", icon: "cycle" },
  { match: "unstable-interface", title: "Frequently changing core API", icon: "bolt" },
  { match: "crossing-hub", title: "Overloaded central hub file", icon: "cycle" },
  { match: "unhealthy-hierarchy", title: "Deep inheritance chain", icon: "layers" },
  { match: "near-duplicate-types", title: "Duplicate data shapes & mappers", icon: "doc" },
  { match: "passthrough-wrapper", title: "Empty pass-through wrapper", icon: "plug" },
  { match: "projection-authority-leak", title: "View formatter mutates data", icon: "db" },
  { match: "paved-path-and-retiring", title: "Duplicate libs or retired code", icon: "plug" },
  { match: "quadratic-hotspots-low", title: "Nested loops over small lists", icon: "clock" },
  { match: "quadratic-hotspots", title: "Slow nested loop work", icon: "clock" },
  { match: "exponential-recursion", title: "Runaway recursive branching", icon: "bolt" },
];

function resolveShortCheckMeta(id: string, name: string): { shortTitle: string; iconKind: CheckIconKind } {
  const lower = id.toLowerCase();
  for (const entry of SHORT_CHECK_META) {
    if (lower.includes(entry.match)) return { shortTitle: entry.title, iconKind: entry.icon };
  }
  const trimmed = name.length <= 26 ? name : name.split(" ").slice(0, 3).join(" ");
  const iconKind: CheckIconKind = lower.includes("ddia") ? "bolt" : lower.includes("env") ? "key" : lower.includes("cycle") ? "cycle" : "shield";
  return { shortTitle: trimmed, iconKind };
}

function unitFromFile(file: string): string {
  const parts = file.split("/").filter(Boolean);
  if (parts.length >= 2 && (parts[0] === "apps" || parts[0] === "packages" || parts[0] === "services" || parts[0] === "crates" || parts[0] === "infra" || parts[0] === "tools")) {
    return parts[0] + "/" + parts[1];
  }
  return parts[0] ?? "repo";
}

function buildWherePreview(ev: RepoSpecV4["invariants"][number]["evidence"]): string {
  const seen = new Set<string>();
  const chips: string[] = [];
  for (const item of ev) {
    if (!item.file || item.file === ".") continue;
    const base = item.file.split("/").pop() ?? item.file;
    const tag = item.line ? base + ":" + item.line : base;
    if (seen.has(tag)) continue;
    seen.add(tag);
    chips.push(tag);
    if (chips.length >= 2) break;
  }
  const uniqueFiles = new Set(ev.map((e) => e.file).filter((f) => f && f !== ".")).size;
  if (chips.length === 0) return "";
  if (uniqueFiles > chips.length) return chips.join(" · ") + " +" + (uniqueFiles - chips.length);
  return chips.join(" · ");
}

function inferJumpTarget(
  inv: RepoSpecV4["invariants"][number],
  flowByFile: Map<string, string>,
): CheckJumpTarget | null {
  const hasAnchor = inv.evidence.some((e) => e.anchors && e.anchors.length > 0);
  if (inv.id.includes("env-contract")) return { kind: "surfaces_config", label: "Open in Config" };
  if (inv.id.startsWith("ddia:")) {
    const matched = inv.evidence.find((e) => flowByFile.has(e.file));
    return {
      kind: "flows",
      label: "Open in Flows",
      flowId: matched ? (flowByFile.get(matched.file) ?? null) : null,
      file: inv.evidence[0]?.file ?? null,
    };
  }
  if (hasAnchor) return { kind: "map", label: "Show on map" };
  if (inv.id.includes("entity") || inv.id.includes("collection")) {
    return { kind: "surfaces_data", label: "Open in Data" };
  }
  if (inv.id.includes("tangle") || inv.id.includes("cycle") || inv.id.includes("coupling")) {
    return { kind: "matrix", label: "Open matrix" };
  }
  return null;
}

function buildVerdict(c: ChecksModel["counts"]): string {
  const parts: string[] = [];
  if (c.broken > 0) {
    parts.push(
      c.broken + " rule" + (c.broken === 1 ? "" : "s") + " broken in " + c.brokenHits + " place" + (c.brokenHits === 1 ? "" : "s") + ".",
    );
  }
  if (c.fixNext > 0) {
    parts.push(c.fixNext + " small fix" + (c.fixNext === 1 ? "" : "es") + ".");
  }
  const later: string[] = [];
  if (c.patterns > 0) later.push(c.patterns + " pattern" + (c.patterns === 1 ? "" : "s"));
  if (c.housekeeping > 0) later.push(c.housekeeping + " chore" + (c.housekeeping === 1 ? "" : "s"));
  if (later.length > 0) parts.push(later.join(" and ") + " can wait.");
  if (parts.length === 0) {
    return "All " + c.passed + " applicable architectural guardrails hold.";
  }
  return parts.join(" ");
}

export function buildChecksModel(
  spec: ChecksSpecInput,
  workFlows: readonly { id: string; file: string }[],
  drilldown?: { files: readonly Pick<DrilldownIndex["files"][number], "p">[] },
): ChecksModel {
  const indexedFiles = new Set((drilldown?.files ?? []).map((f) => f.p));
  const flowByFile = new Map<string, string>();
  for (const wf of workFlows) {
    if (wf.file && !flowByFile.has(wf.file)) flowByFile.set(wf.file, wf.id);
  }

  const placeMap = new Map<
    string,
    {
      file: string;
      unit: string;
      checkIds: Set<string>;
      hasBroken: boolean;
      findings: CheckPlaceFinding[];
    }
  >();

  const items: CheckItemModel[] = spec.invariants.map((inv) => {
    const tier = classifyCheckTier(inv);
    const fileMap = new Map<string, CheckFileGroup>();
    const unitMap = new Map<string, { unit: string; count: number; files: Map<string, CheckFileGroup> }>();
    for (const ev of inv.evidence) {
      const f = ev.file || ".";
      const u = unitFromFile(f);
      const fg = fileMap.get(f) ?? { file: f, unit: u, count: 0, lines: [], items: [] };
      fg.count += 1;
      if (ev.line) fg.lines.push(ev.line);
      fg.items.push({ line: ev.line ?? 0, subject: ev.subject || "", detail: ev.detail || "" });
      fileMap.set(f, fg);

      const ug = unitMap.get(u) ?? { unit: u, count: 0, files: new Map<string, CheckFileGroup>() };
      ug.count += 1;
      ug.files.set(f, fg);
      unitMap.set(u, ug);

      if ((inv.status === "fail" || inv.status === "warn") && f !== ".") {
        const pm = placeMap.get(f) ?? {
          file: f,
          unit: u,
          checkIds: new Set<string>(),
          hasBroken: false,
          findings: [],
        };
        pm.checkIds.add(inv.id);
        if (tier === "broken") pm.hasBroken = true;
        pm.findings.push({
          checkId: inv.id,
          checkName: inv.name,
          tier,
          line: ev.line ?? 0,
          subject: ev.subject || "",
          detail: ev.detail || "",
          fix: inv.fix || "",
        });
        placeMap.set(f, pm);
      }
    }

    const fileGroups = Array.from(fileMap.values()).sort((a, b) =>
      b.count !== a.count ? b.count - a.count : a.file.localeCompare(b.file),
    );
    const unitGroups: CheckUnitGroup[] = Array.from(unitMap.values())
      .sort((a, b) => (b.count !== a.count ? b.count - a.count : a.unit.localeCompare(b.unit)))
      .map((u) => ({
        unit: u.unit,
        count: u.count,
        files: Array.from(u.files.values()).sort((a, b) =>
          b.count !== a.count ? b.count - a.count : a.file.localeCompare(b.file),
        ),
      }));

    const unitSummary =
      unitGroups.length === 0
        ? ""
        : unitGroups.length === 1
          ? "all in " + unitGroups[0]?.unit
          : unitGroups.length + " units (" + unitGroups.slice(0, 2).map((u) => u.unit).join(", ") + ")";

    const meta = resolveShortCheckMeta(inv.id, inv.name);
    return {
      id: inv.id,
      name: inv.name,
      shortTitle: meta.shortTitle,
      iconKind: meta.iconKind,
      status: inv.status,
      severity: inv.severity,
      rung: inv.rung,
      tier,
      violationCount: inv.violationCount,
      loadedCount: inv.evidence.length,
      statement: inv.statement,
      why: inv.why ?? "",
      fix: inv.fix ?? "",
      benefit: inv.benefit ?? "",
      sources: inv.sources ?? [],
      applicabilityReason: inv.applicabilityReason ?? null,
      wherePreview: buildWherePreview(inv.evidence),
      unitSummary,
      unitGroups,
      fileGroups,
      jumpTarget: inv.status === "fail" || inv.status === "warn" ? inferJumpTarget(inv, flowByFile) : null,
      isEnvDrift: inv.id.includes("env-contract"),
    };
  });

  const tierRank: Record<CheckTier, number> = {
    broken: 0,
    fix_next: 1,
    patterns: 2,
    housekeeping: 3,
    holding: 4,
  };
  items.sort((a, b) => {
    const tr = tierRank[a.tier] - tierRank[b.tier];
    if (tr !== 0) return tr;
    if (a.tier === "patterns") return b.violationCount - a.violationCount || a.name.localeCompare(b.name);
    return a.violationCount - b.violationCount || a.name.localeCompare(b.name);
  });

  const places: CheckPlaceModel[] = Array.from(placeMap.values())
    .filter((p) => p.checkIds.size >= 2)
    .map((p) => ({
      file: p.file,
      baseName: p.file.split("/").pop() ?? p.file,
      unit: p.unit,
      hasSource: indexedFiles.has(p.file),
      checkCount: p.checkIds.size,
      hitCount: p.findings.length,
      hasBroken: p.hasBroken,
      findings: p.findings.sort((a, b) => (a.line || 999999) - (b.line || 999999) || a.checkName.localeCompare(b.checkName)),
    }))
    .sort((a, b) => (b.hasBroken ? 1 : 0) - (a.hasBroken ? 1 : 0) || b.checkCount - a.checkCount || b.hitCount - a.hitCount || a.file.localeCompare(b.file));

  const counts: ChecksModel["counts"] = {
    broken: items.filter((i) => i.tier === "broken").length,
    brokenHits: items.filter((i) => i.tier === "broken").reduce((s, i) => s + i.violationCount, 0),
    fixNext: items.filter((i) => i.tier === "fix_next").length,
    fixNextHits: items.filter((i) => i.tier === "fix_next").reduce((s, i) => s + i.violationCount, 0),
    patterns: items.filter((i) => i.tier === "patterns").length,
    patternHits: items.filter((i) => i.tier === "patterns").reduce((s, i) => s + i.violationCount, 0),
    housekeeping: items.filter((i) => i.tier === "housekeeping").length,
    housekeepingHits: items.filter((i) => i.tier === "housekeeping").reduce((s, i) => s + i.violationCount, 0),
    passed: items.filter((i) => i.status === "pass").length,
    na: items.filter((i) => i.status === "na").length,
  };

  const firstActive = items.find((i) => i.tier !== "holding") ?? items[0] ?? null;

  return {
    verdict: buildVerdict(counts),
    counts,
    items,
    places,
    defaultCheckId: firstActive?.id ?? null,
  };
}
