import { Database } from "bun:sqlite";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { scanRepo } from "@repospec/core";

const RULE_ID = "sql:bidirectional-domain-coupling";
const S = "src/service";
const P = "src/platform";

type Module = { file: string; imports: readonly string[]; body?: string };
type LeafCase = {
  label: string;
  leaf: string;
  owner: string;
  partner: string;
  leafImports?: readonly string[];
  bystanders?: number;
  body?: string;
};

function writeFile(root: string, rel: string, content: string): void {
  const abs = path.join(root, rel);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, content, "utf8");
}

function fnName(rel: string): string {
  const parent = path.posix.basename(path.posix.dirname(rel));
  return (
    `${parent}${path.posix.basename(rel).replace(/\.ts$/, "")}`.replace(/[^A-Za-z0-9]/g, "") + "Fn"
  );
}

function specifier(from: string, target: string): string {
  const spec = path.posix.relative(path.posix.dirname(from), target);
  return spec.startsWith(".") ? spec : `./${spec}`;
}

function source(mod: Module): string {
  if (mod.body) return mod.body;
  const lines: string[] = [];
  const uses: string[] = [];
  for (const target of mod.imports) {
    const name = fnName(target);
    lines.push(`import { ${name} } from "${specifier(mod.file, target)}";`);
    uses.push(`${name}()`);
  }
  lines.push(`export function ${fnName(mod.file)}(): number {`);
  lines.push(`  return ${uses.length > 0 ? uses.join(" + ") : "1"};`);
  lines.push("}");
  return `${lines.join("\n")}\n`;
}

function subjectOf(a: string, b: string): string {
  return a < b ? `${a} <-> ${b}` : `${b} <-> ${a}`;
}

const EXEMPT: readonly LeafCase[] = [
  { label: "helpers folder", leaf: `${P}/helpers/clock.ts`, owner: "helper", partner: "amber" },
  { label: "infra folder", leaf: `${P}/infra/queue.ts`, owner: "infra", partner: "birch" },
  { label: "logging folder", leaf: `${P}/logging/log.ts`, owner: "logging", partner: "cedar" },
  {
    label: "observability folder",
    leaf: `${P}/observability/probe.ts`,
    owner: "observability",
    partner: "dahlia",
  },
  { label: "telemetry folder", leaf: `${P}/telemetry/emit.ts`, owner: "telemetry", partner: "elm" },
  { label: "tracing folder", leaf: `${P}/tracing/tracer.ts`, owner: "tracing", partner: "fern" },
];

const FIRES: readonly LeafCase[] = [
  {
    label: "revenueMetrics in a business domain",
    leaf: `${S}/analytics/revenueMetrics.ts`,
    owner: "analytic",
    partner: "grove",
  },
  {
    label: "metrics in a business domain",
    leaf: `${S}/analytics/metrics.ts`,
    owner: "analytic",
    partner: "hazel",
  },
  {
    label: "pricingHelpers in a business domain",
    leaf: `${S}/pricing/pricingHelpers.ts`,
    owner: "pricing",
    partner: "juniper",
  },
  {
    label: "auditLogger in a business domain",
    leaf: `${S}/compliance/auditLogger.ts`,
    owner: "compliance",
    partner: "kelp",
  },
  {
    label: "timeSpan in a business domain",
    leaf: `${S}/scheduling/timeSpan.ts`,
    owner: "scheduling",
    partner: "larch",
  },
  {
    label: "span in a business domain",
    leaf: `${S}/scheduling/span.ts`,
    owner: "scheduling",
    partner: "maple",
  },
  {
    label: "telemetrySpan in a business domain",
    leaf: `${S}/cms/telemetrySpan.ts`,
    owner: "cms",
    partner: "nettle",
  },
  {
    label: "utils folder inside a business domain",
    leaf: `${S}/wiki/utils/clock.ts`,
    owner: "wiki",
    partner: "oak",
  },
  { label: "tenantContext", leaf: `${S}/north/tenantContext.ts`, owner: "north", partner: "pine" },
  {
    label: "invoiceFormat",
    leaf: `${S}/south/invoiceFormat.ts`,
    owner: "south",
    partner: "quince",
  },
  { label: "auditTrail", leaf: `${S}/east/auditTrail.ts`, owner: "east", partner: "rowan" },
  { label: "sharedWallet", leaf: `${S}/west/sharedWallet.ts`, owner: "west", partner: "sage" },
  {
    label: "fleetUtilization",
    leaf: `${S}/upper/fleetUtilization.ts`,
    owner: "upper",
    partner: "teak",
  },
  {
    label: "routeCommonRules",
    leaf: `${S}/lower/routeCommonRules.ts`,
    owner: "lower",
    partner: "umber",
  },
  {
    label: "business leaf under a lib folder",
    leaf: "src/lib/account/balance.ts",
    owner: "account",
    partner: "vine",
  },
];

const GUARDS: readonly LeafCase[] = [
  {
    label: "infra leaf that imports another domain",
    leaf: `${P}/tracing/spanExport.ts`,
    owner: "tracing",
    partner: "willow",
    leafImports: [`${S}/zinnia/core.ts`],
  },
  {
    label: "infra leaf used by exactly two domains",
    leaf: `${P}/logging/sink.ts`,
    owner: "logging",
    partner: "yarrow",
    bystanders: 1,
  },
  {
    label: "infra barrel that re-exports another domain",
    leaf: `${P}/telemetry/index.ts`,
    owner: "telemetry",
    partner: "aster",
    body: `export { zinniacoreFn as telemetryindexFn } from "../../service/zinnia/core.ts";\n`,
  },
];

function addCase(modules: Module[], c: LeafCase, i: number): void {
  const ownerDir = path.posix.dirname(c.leaf);
  const partnerDir = `${S}/${c.partner}`;
  modules.push({ file: c.leaf, imports: c.leafImports ?? [], body: c.body });
  modules.push({ file: `${partnerDir}/useA.ts`, imports: [c.leaf] });
  modules.push({ file: `${partnerDir}/useB.ts`, imports: [c.leaf] });
  modules.push({ file: `${partnerDir}/coreA.ts`, imports: [] });
  modules.push({ file: `${partnerDir}/coreB.ts`, imports: [] });
  modules.push({
    file: `${ownerDir}/calls${i}.ts`,
    imports: [`${partnerDir}/coreA.ts`, `${partnerDir}/coreB.ts`],
  });
  for (const bystander of ["kiosk", "lobby"].slice(0, c.bystanders ?? 2)) {
    modules.push({ file: `${S}/${bystander}/probe${i}.ts`, imports: [c.leaf] });
  }
}

describe(RULE_ID, () => {
  let tmp = "";
  let subjects = new Set<string>();

  beforeAll(async () => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), "repospec-bidir-"));
    const modules: Module[] = [{ file: `${S}/zinnia/core.ts`, imports: [] }];
    for (const [i, c] of [...EXEMPT, ...FIRES, ...GUARDS].entries()) addCase(modules, c, i);
    writeFile(
      tmp,
      "package.json",
      JSON.stringify({ name: "bidir-demo", version: "1.0.0", type: "module" }),
    );
    for (const mod of modules) writeFile(tmp, mod.file, source(mod));
    const res = await scanRepo(tmp, { dbPath: path.join(tmp, ".out/spec.sqlite") });
    const db = new Database(res.dbPath, { readonly: true });
    try {
      const rows = db
        .query("SELECT subject FROM invariant_evidence WHERE rule_id = ?")
        .all(RULE_ID) as Array<{ subject: string }>;
      subjects = new Set(rows.map((r) => r.subject));
    } finally {
      db.close();
    }
  });

  afterAll(() => {
    if (tmp) fs.rmSync(tmp, { recursive: true, force: true });
  });

  test.each(EXEMPT.map((c) => [c.label, subjectOf(c.owner, c.partner)]))(
    "does not report a cycle that only exists through a shared leaf in an infra domain: %s",
    (_label, subject) => {
      expect(subjects.has(subject)).toBe(false);
    },
  );

  test.each(FIRES.map((c) => [c.label, subjectOf(c.owner, c.partner)]))(
    "reports a cycle through a widely used leaf: %s",
    (_label, subject) => {
      expect(subjects.has(subject)).toBe(true);
    },
  );

  test.each(GUARDS.map((c) => [c.label, subjectOf(c.owner, c.partner)]))(
    "keeps the cycle for an %s",
    (_label, subject) => {
      expect(subjects.has(subject)).toBe(true);
    },
  );
});
