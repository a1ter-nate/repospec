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

type DeclaredCase = {
  label: string;
  leaf: string;
  owner: string;
  partner: string;
  leafImports?: readonly string[];
  bystanders?: number;
};

const ROOT_EXEMPT: readonly DeclaredCase[] = [
  {
    label: "src/util with a declared business domain",
    leaf: "src/util/auditTrailContext.ts",
    owner: "operations",
    partner: "billing",
  },
  ...[
    "utils",
    "helpers",
    "shared",
    "common",
    "lib",
    "infra",
    "telemetry",
    "tracing",
    "observability",
    "logging",
  ].map((folder, i): DeclaredCase => ({
    label: `src/${folder}`,
    leaf: `src/${folder}/kit.ts`,
    owner: `owner${i}`,
    partner: `partner${i}`,
  })),
  {
    label: "functions/util",
    leaf: "functions/util/kit.ts",
    owner: "ownerfn",
    partner: "partnerfn",
  },
  { label: "app/util", leaf: "app/util/kit.ts", owner: "ownerapp", partner: "partnerapp" },
  { label: "lib/util", leaf: "lib/util/kit.ts", owner: "ownerlib", partner: "partnerlib" },
  {
    label: "util at the unit root",
    leaf: "util/kit.ts",
    owner: "ownerroot",
    partner: "partnerroot",
  },
  {
    label: "src/util inside a package unit",
    leaf: "packages/core/src/util/kit.ts",
    owner: "ownerpkg",
    partner: "partnerpkg",
  },
];

const ROOT_FIRES: readonly DeclaredCase[] = [
  {
    label: "a util folder inside a domain folder",
    leaf: "src/billing/util/auditTrailContext.ts",
    owner: "billingutil",
    partner: "support",
  },
  {
    label: "a helpers folder inside a feature folder",
    leaf: "src/features/billing/helpers/kit.ts",
    owner: "featurehelpers",
    partner: "shipping",
  },
  {
    label: "a shared folder inside a library",
    leaf: "libs/account/src/lib/shared/kit.ts",
    owner: "libshared",
    partner: "ledger",
  },
  {
    label: "a file nested below a root util folder",
    leaf: "src/util/audit/kit.ts",
    owner: "nestedutil",
    partner: "refunds",
  },
  {
    label: "a root folder that is not an infra name",
    leaf: "src/models/kit.ts",
    owner: "models",
    partner: "catalog",
  },
];

const ROOT_GUARDS: readonly DeclaredCase[] = [
  {
    label: "root util leaf that imports another domain",
    leaf: "src/common/linked.ts",
    owner: "linkedowner",
    partner: "linkedpartner",
    leafImports: ["src/domains/elsewhere/core.ts"],
  },
  {
    label: "root util leaf used by exactly two domains",
    leaf: "src/shared/pair.ts",
    owner: "pairowner",
    partner: "pairpartner",
    bystanders: 1,
  },
];

function addDeclaredCase(
  modules: Module[],
  owned: Map<string, string[]>,
  c: DeclaredCase,
  i: number,
): void {
  const own = (domain: string, p: string) => owned.set(domain, [...(owned.get(domain) ?? []), p]);
  const ownerDir = `src/domains/${c.owner}`;
  const partnerDir = `src/domains/${c.partner}`;
  own(c.owner, c.leaf);
  own(c.owner, ownerDir);
  own(c.partner, partnerDir);
  modules.push({ file: c.leaf, imports: c.leafImports ?? [] });
  modules.push({ file: `${partnerDir}/useA${i}.ts`, imports: [c.leaf] });
  modules.push({ file: `${partnerDir}/useB${i}.ts`, imports: [c.leaf] });
  modules.push({ file: `${partnerDir}/coreA${i}.ts`, imports: [] });
  modules.push({ file: `${partnerDir}/coreB${i}.ts`, imports: [] });
  modules.push({
    file: `${ownerDir}/calls${i}.ts`,
    imports: [`${partnerDir}/coreA${i}.ts`, `${partnerDir}/coreB${i}.ts`],
  });
  for (const bystander of ["kiosk", "lobby"].slice(0, c.bystanders ?? 2)) {
    modules.push({ file: `src/domains/${bystander}/probe${i}.ts`, imports: [c.leaf] });
  }
}

describe(`${RULE_ID} with declared domains`, () => {
  let tmp = "";
  let subjects = new Set<string>();

  beforeAll(async () => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), "repospec-bidir-declared-"));
    const modules: Module[] = [{ file: "src/domains/elsewhere/core.ts", imports: [] }];
    const owned = new Map<string, string[]>([
      ["kiosk", ["src/domains/kiosk"]],
      ["lobby", ["src/domains/lobby"]],
      ["elsewhere", ["src/domains/elsewhere"]],
    ]);
    for (const [i, c] of [...ROOT_EXEMPT, ...ROOT_FIRES, ...ROOT_GUARDS].entries())
      addDeclaredCase(modules, owned, c, i);
    writeFile(
      tmp,
      "package.json",
      JSON.stringify({ name: "bidir-declared", version: "1.0.0", type: "module" }),
    );
    writeFile(
      tmp,
      "packages/core/package.json",
      JSON.stringify({ name: "@declared/core", version: "1.0.0", type: "module" }),
    );
    const domains = [...owned.entries()].map(([id, ownedPaths]) => ({ id, ownedPaths }));
    writeFile(tmp, "tools/domains.json", JSON.stringify({ domains }));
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

  test.each(ROOT_EXEMPT.map((c) => [c.label, subjectOf(c.owner, c.partner)]))(
    "does not report a cycle that only exists through a root-level shared folder: %s",
    (_label, subject) => {
      expect(subjects.has(subject)).toBe(false);
    },
  );

  test.each(ROOT_FIRES.map((c) => [c.label, subjectOf(c.owner, c.partner)]))(
    "reports a cycle through %s",
    (_label, subject) => {
      expect(subjects.has(subject)).toBe(true);
    },
  );

  test.each(ROOT_GUARDS.map((c) => [c.label, subjectOf(c.owner, c.partner)]))(
    "keeps the cycle for a %s",
    (_label, subject) => {
      expect(subjects.has(subject)).toBe(true);
    },
  );
});
