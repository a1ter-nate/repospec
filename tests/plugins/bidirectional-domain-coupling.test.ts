import { Database } from "bun:sqlite";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { scanRepo } from "@repospec/core";

const RULE_ID = "sql:bidirectional-domain-coupling";

type Module = { file: string; imports: readonly string[] };

function writeFile(root: string, rel: string, content: string): void {
  const abs = path.join(root, rel);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, content, "utf8");
}

function fnName(rel: string): string {
  const parent = path.posix.basename(path.posix.dirname(rel));
  return `${parent}${path.posix.basename(rel).replace(/\.ts$/, "")}`.replace(/[^A-Za-z0-9]/g, "") + "Fn";
}

function source(mod: Module): string {
  const lines: string[] = [];
  const uses: string[] = [];
  for (const target of mod.imports) {
    const spec = path.posix.relative(path.posix.dirname(mod.file), target);
    const name = fnName(target);
    lines.push(`import { ${name} } from "${spec.startsWith(".") ? spec : `./${spec}`}";`);
    uses.push(`${name}()`);
  }
  lines.push(`export function ${fnName(mod.file)}(): number {`);
  lines.push(`  return ${uses.length > 0 ? uses.join(" + ") : "1"};`);
  lines.push("}");
  return `${lines.join("\n")}\n`;
}

const S = "src/service";
const span = `${S}/cms/telemetrySpan.ts`;
const wikiClock = `${S}/wiki/utils/clock.ts`;
const searchTracer = `${S}/search/searchTracer.ts`;
const cmsBarrel = `${S}/cms/shared/index.ts`;
const catalogApi = `${S}/catalog/catalogApi.ts`;
const mediaUtils = `${S}/media/mediaUtils.ts`;

const modules: Module[] = [
  { file: span, imports: [] },
  { file: `${S}/catalog/listing.ts`, imports: [`${S}/search/ranking.ts`] },
  { file: `${S}/catalog/facets.ts`, imports: [`${S}/search/synonyms.ts`] },
  { file: `${S}/catalog/browse.ts`, imports: [span, searchTracer, wikiClock] },
  { file: `${S}/catalog/detail.ts`, imports: [span] },
  { file: `${S}/cms/pageBuilder.ts`, imports: [`${S}/catalog/listing.ts`, `${S}/catalog/facets.ts`, catalogApi] },
  { file: `${S}/cms/moderation.ts`, imports: [`${S}/reviews/ratings.ts`, `${S}/reviews/flags.ts`] },
  { file: `${S}/cms/landing.ts`, imports: [mediaUtils] },

  { file: `${S}/inventory/stockLevels.ts`, imports: [] },
  { file: `${S}/inventory/reorder.ts`, imports: [] },
  { file: `${S}/inventory/receiving.ts`, imports: [`${S}/pricing/priceList.ts`, span] },
  { file: `${S}/inventory/valuation.ts`, imports: [`${S}/pricing/discounts.ts`, catalogApi] },
  { file: `${S}/inventory/audits.ts`, imports: [`${S}/pricing/priceList.ts`] },
  { file: `${S}/pricing/priceList.ts`, imports: [] },
  { file: `${S}/pricing/discounts.ts`, imports: [] },
  { file: `${S}/pricing/quote.ts`, imports: [`${S}/inventory/stockLevels.ts`, span, searchTracer, wikiClock] },
  { file: `${S}/pricing/margin.ts`, imports: [`${S}/inventory/reorder.ts`, catalogApi] },
  { file: `${S}/pricing/promo.ts`, imports: [`${S}/inventory/stockLevels.ts`] },

  { file: searchTracer, imports: [`${S}/media/mediaIndex.ts`] },
  { file: `${S}/search/ranking.ts`, imports: [] },
  { file: `${S}/search/synonyms.ts`, imports: [] },
  {
    file: `${S}/search/indexer.ts`,
    imports: [`${S}/media/thumbnails.ts`, catalogApi, cmsBarrel, `${S}/inventory/reorder.ts`, `${S}/inventory/stockLevels.ts`],
  },
  { file: `${S}/search/query.ts`, imports: [catalogApi] },
  { file: `${S}/media/mediaIndex.ts`, imports: [] },
  { file: `${S}/media/thumbnails.ts`, imports: [] },
  {
    file: `${S}/media/upload.ts`,
    imports: [searchTracer, cmsBarrel, catalogApi, `${S}/inventory/stockLevels.ts`, `${S}/inventory/reorder.ts`],
  },
  { file: `${S}/media/gallery.ts`, imports: [searchTracer] },
  { file: mediaUtils, imports: [] },
  { file: `${S}/media/curation.ts`, imports: [`${S}/reviews/ratings.ts`, `${S}/reviews/flags.ts`] },

  { file: `${S}/reviews/ratings.ts`, imports: [] },
  { file: `${S}/reviews/flags.ts`, imports: [] },
  { file: `${S}/reviews/submit.ts`, imports: [cmsBarrel, catalogApi, mediaUtils] },
  { file: `${S}/reviews/feed.ts`, imports: [cmsBarrel, mediaUtils] },

  { file: wikiClock, imports: [] },
  { file: `${S}/wiki/linker.ts`, imports: [`${S}/tags/tagIndex.ts`, `${S}/tags/tagGraph.ts`] },
  { file: `${S}/tags/tagIndex.ts`, imports: [] },
  { file: `${S}/tags/tagGraph.ts`, imports: [] },
  { file: `${S}/tags/tagCloud.ts`, imports: [wikiClock] },
  { file: `${S}/tags/tagSort.ts`, imports: [wikiClock] },

  { file: catalogApi, imports: [`${S}/catalog/detail.ts`] },
];

const PROBES: ReadonlyArray<[string, string, string]> = [
  ["tenantContext", "north", "red"],
  ["invoiceFormat", "south", "green"],
  ["auditTrail", "east", "blue"],
  ["sharedWallet", "west", "cyan"],
  ["fleetUtilization", "upper", "teal"],
  ["routeCommonRules", "lower", "gold"],
];

for (const [stem, owner, partner] of PROBES) {
  const leaf = `${S}/${owner}/${stem}.ts`;
  modules.push({ file: leaf, imports: [] });
  modules.push({ file: `${S}/${partner}/useA.ts`, imports: [leaf] });
  modules.push({ file: `${S}/${partner}/useB.ts`, imports: [leaf] });
  modules.push({ file: `${S}/${partner}/coreA.ts`, imports: [] });
  modules.push({ file: `${S}/${partner}/coreB.ts`, imports: [] });
  modules.push({ file: `${S}/${owner}/calls.ts`, imports: [`${S}/${partner}/coreA.ts`, `${S}/${partner}/coreB.ts`] });
  modules.push({ file: `${S}/catalog/probe${stem}.ts`, imports: [leaf] });
  modules.push({ file: `${S}/pricing/probe${stem}.ts`, imports: [leaf] });
}

const LIB_ACCOUNT = ["src/lib/account/balance.ts", "src/lib/account/limits.ts"];
const LIB_ORDER = ["src/lib/order/history.ts", "src/lib/order/totals.ts"];
for (const leaf of [...LIB_ACCOUNT, ...LIB_ORDER]) modules.push({ file: leaf, imports: [] });
modules.push({ file: "src/lib/account/statement.ts", imports: LIB_ORDER });
modules.push({ file: "src/lib/account/export.ts", imports: LIB_ORDER });
modules.push({ file: "src/lib/order/checkout.ts", imports: LIB_ACCOUNT });
modules.push({ file: "src/lib/order/refund.ts", imports: LIB_ACCOUNT });
for (const user of ["src/lib/ledger/post.ts", "src/lib/report/run.ts"]) {
  modules.push({ file: user, imports: [...LIB_ACCOUNT, ...LIB_ORDER] });
}

describe(RULE_ID, () => {
  let tmp = "";
  let subjects = new Set<string>();

  beforeAll(async () => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), "repospec-bidir-"));
    writeFile(tmp, "package.json", JSON.stringify({ name: "bidir-demo", version: "1.0.0", type: "module" }));
    for (const mod of modules) writeFile(tmp, mod.file, source(mod));
    writeFile(
      tmp,
      cmsBarrel,
      `export { cmspageBuilderFn } from "../pageBuilder.ts";\nexport { cmslandingFn } from "../landing.ts";\n`,
    );
    const res = await scanRepo(tmp, { dbPath: path.join(tmp, ".out/spec.sqlite") });
    const db = new Database(res.dbPath, { readonly: true });
    try {
      const rows = db.query("SELECT subject FROM invariant_evidence WHERE rule_id = ?").all(RULE_ID) as Array<{ subject: string }>;
      subjects = new Set(rows.map((r) => r.subject));
    } finally {
      db.close();
    }
  });

  afterAll(() => {
    if (tmp) fs.rmSync(tmp, { recursive: true, force: true });
  });

  test("does not report a cycle that only exists through a span helper used by three domains", () => {
    expect(subjects.has("catalog <-> cms")).toBe(false);
  });

  test("does not report a cycle that only exists through a utils-folder helper used by three domains", () => {
    expect(subjects.has("tag <-> wiki")).toBe(false);
  });

  test("reports domains importing each other's widely used business leaf modules", () => {
    expect(subjects.has("inventory <-> pricing")).toBe(true);
  });

  test("reports a cycle between domains that live under a lib folder", () => {
    expect(subjects.has("account <-> order")).toBe(true);
  });

  test.each(PROBES)("does not treat %s as shared infra", (_stem, owner, partner) => {
    const subject = owner < partner ? `${owner} <-> ${partner}` : `${partner} <-> ${owner}`;
    expect(subjects.has(subject)).toBe(true);
  });

  test("keeps an infra-named module that imports another domain in the cycle graph", () => {
    expect(subjects.has("media <-> search")).toBe(true);
  });

  test("keeps a barrel in a shared folder in the cycle graph", () => {
    expect(subjects.has("cms <-> review")).toBe(true);
  });

  test("keeps an infra-named leaf used by exactly two domains in the cycle graph", () => {
    expect(subjects.has("media <-> review")).toBe(true);
  });

  test("keeps a domain public API used by six domains in the cycle graph", () => {
    expect(subjects.has("catalog <-> search")).toBe(true);
  });
});
