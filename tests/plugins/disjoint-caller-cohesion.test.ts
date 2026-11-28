import { Database } from "bun:sqlite";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { scanRepo } from "@repospec/core";

const RULE_ID = "sql:disjoint-caller-cohesion";

function writeFile(root: string, rel: string, content: string): void {
  const abs = path.join(root, rel);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, content, "utf8");
}

function runtimeModule(names: readonly string[], bodyLines: number): string {
  const out: string[] = [];
  for (const name of names) {
    out.push(`export function ${name}(input: number): number {`);
    out.push("  let acc = input;");
    for (let i = 0; i < bodyLines; i += 1) out.push(`  acc = acc * ${i + 2} + ${name.length};`);
    out.push("  return acc;");
    out.push("}");
    out.push("");
  }
  return out.join("\n");
}

function caller(fromRel: string, toRel: string, symbol: string): [string, string] {
  const spec = path.posix.relative(path.posix.dirname(fromRel), toRel);
  const rel = spec.startsWith(".") ? spec : `./${spec}`;
  return [fromRel, `import { ${symbol} } from "${rel}";\nexport const use_${symbol} = ${symbol};\n`];
}

function spread(files: Array<[string, string]>, target: string, symbols: readonly string[], dirs: readonly string[]): void {
  for (const [i, sym] of symbols.entries()) {
    const dir = dirs[i % dirs.length] ?? "src/misc";
    files.push(caller(`${dir}/use_${sym}.ts`, target, sym));
  }
}

const SIX = (p: string): string[] => ["A", "B", "C", "D", "E", "F"].map((s) => `${p}${s}`);
const FOREIGN = ["src/alpha", "src/beta", "src/gamma", "src/delta", "src/epsilon", "src/zeta"];

function grabBag(files: Array<[string, string]>, rel: string, prefix: string): void {
  files.push([rel, runtimeModule(SIX(prefix), 15)]);
  spread(files, rel, SIX(prefix), FOREIGN);
}

const NAME_CASES: ReadonlyArray<[string, string]> = [
  ["types infix", "glyph.types.ts"],
  ["schema infix", "glyph.schema.ts"],
  ["dto infix", "glyph.dto.ts"],
  ["types stem", "types.ts"],
  ["schema stem", "schema.ts"],
  ["schemas stem", "schemas.ts"],
  ["dto stem", "dto.ts"],
  ["dtos stem", "dtos.ts"],
  ["kebab types", "glyph-types.ts"],
  ["snake types", "glyph_types.ts"],
  ["camel Types", "glyphTypes.ts"],
  ["camel Schema", "glyphSchema.ts"],
  ["camel Schemas", "glyphSchemas.ts"],
  ["camel Dto", "glyphDto.ts"],
  ["camel Dtos", "glyphDtos.ts"],
];

const nameCaseFile = (i: number, base: string): string => `src/names/case${i}/${base}`;

describe(RULE_ID, () => {
  let tmp = "";
  let flagged = new Set<string>();

  beforeAll(async () => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), "repospec-disjoint-"));
    writeFile(tmp, "package.json", JSON.stringify({ name: "disjoint-demo", version: "1.0.0", type: "module" }));
    writeFile(tmp, "packages/app/package.json", JSON.stringify({ name: "@demo/app", version: "1.0.0", type: "module" }));
    const files: Array<[string, string]> = [];

    grabBag(files, "src/platform/runtime.ts", "run");
    grabBag(files, "src/runtime.ts", "root");
    grabBag(files, "src/services/schemaMigrator.ts", "mig");
    grabBag(files, "src/models/prototypes.ts", "pro");
    grabBag(files, "src/models/archetypes.ts", "arc");
    grabBag(files, "src/hub/index.ts", "hub");

    files.push(["packages/app/src/kernel.ts", runtimeModule(SIX("ker"), 15)]);
    spread(files, "packages/app/src/kernel.ts", SIX("ker"), FOREIGN.map((d) => `packages/app/${d}`));

    const kit: string[] = [runtimeModule(SIX("kit"), 12)];
    for (const fn of SIX("kit")) {
      kit.push(`export interface ${fn}Options { a: string; b: number; }`);
      kit.push(`export interface ${fn}Result { ok: boolean; }`);
    }
    files.push(["src/kits/toolkit.ts", `${kit.join("\n")}\n`]);
    spread(files, "src/kits/toolkit.ts", SIX("kit"), FOREIGN);

    files.push(["src/schema-tools/utils.ts", runtimeModule(["toolA", "toolB", "toolC", "toolD"], 1)]);
    spread(files, "src/schema-tools/utils.ts", ["toolA", "toolB", "toolC", "toolD"], ["src/alpha"]);
    files.push(["src/text/stringUtils.ts", runtimeModule(["padA", "padB", "padC", "padD"], 1)]);
    spread(files, "src/text/stringUtils.ts", ["padA", "padB", "padC", "padD"], ["src/beta"]);
    files.push(["src/time/date-utils.ts", runtimeModule(["dayA", "dayB", "dayC", "dayD"], 1)]);
    spread(files, "src/time/date-utils.ts", ["dayA", "dayB", "dayC", "dayD"], ["src/gamma"]);

    files.push(["src/kernel/fiveExports.ts", runtimeModule(["fivA", "fivB", "fivC", "fivD", "fivE"], 18)]);
    spread(files, "src/kernel/fiveExports.ts", ["fivA", "fivB", "fivC", "fivD", "fivE"], FOREIGN);
    files.push(["src/kernel/shortModule.ts", runtimeModule(SIX("sho"), 5)]);
    spread(files, "src/kernel/shortModule.ts", SIX("sho"), FOREIGN);

    files.push(["src/kernel/engine.ts", runtimeModule(SIX("eng"), 15)]);
    files.push(caller("src/alpha/plan.ts", "src/kernel/engine.ts", "engA"));
    files.push(caller("src/beta/run.ts", "src/kernel/engine.ts", "engB"));
    files.push(caller("src/gamma/engine-c.test.mjs", "src/kernel/engine.ts", "engC"));
    files.push(caller("src/delta/engine-d.test.mjs", "src/kernel/engine.ts", "engD"));

    files.push(["src/kernel/specced.ts", runtimeModule(SIX("spc"), 15)]);
    files.push(caller("src/alpha/specPlan.ts", "src/kernel/specced.ts", "spcA"));
    files.push(caller("src/beta/specRun.ts", "src/kernel/specced.ts", "spcB"));
    files.push(caller("src/gamma/specced-c.spec.mjs", "src/kernel/specced.ts", "spcC"));
    files.push(caller("src/delta/specced-d.spec.mjs", "src/kernel/specced.ts", "spcD"));

    files.push(["src/kernel/jobsCore.ts", runtimeModule(SIX("job"), 15)]);
    files.push(caller("src/alpha/jobs.ts", "src/kernel/jobsCore.ts", "jobA"));
    files.push(caller("src/beta/jobs.ts", "src/kernel/jobsCore.ts", "jobB"));
    files.push(caller("scripts/rebuild/jobC.ts", "src/kernel/jobsCore.ts", "jobC"));
    files.push(caller("tools/audit/jobD.ts", "src/kernel/jobsCore.ts", "jobD"));

    const schemaConsts: string[] = [];
    for (const name of SIX("Stock")) {
      schemaConsts.push(`export const ${name}Schema = {`);
      for (let i = 0; i < 16; i += 1) schemaConsts.push(`  field${i}: "string",`);
      schemaConsts.push("};");
    }
    files.push(["src/inventory/stockRules.ts", `${schemaConsts.join("\n")}\n`]);
    spread(files, "src/inventory/stockRules.ts", SIX("Stock").map((n) => `${n}Schema`), FOREIGN);

    const typeLines: string[] = [];
    for (const t of SIX("Page")) {
      typeLines.push(`export interface ${t} {`);
      for (let i = 0; i < 16; i += 1) typeLines.push(`  field${i}: string;`);
      typeLines.push("}");
    }
    typeLines.push("export function pageKey(p: { id: string }): string { return p.id; }");
    files.push(["src/cms/pageModel.ts", `${typeLines.join("\n")}\n`]);
    spread(files, "src/cms/pageModel.ts", SIX("Page"), FOREIGN);

    files.push(["src/inventory/stock.ts", runtimeModule(SIX("stk"), 15)]);
    files.push(caller("src/inventory/api/readA.ts", "src/inventory/stock.ts", "stkA"));
    files.push(caller("src/inventory/api/readB.ts", "src/inventory/stock.ts", "stkB"));
    files.push(caller("src/inventory/jobs/syncC.ts", "src/inventory/stock.ts", "stkC"));
    files.push(caller("src/inventory/jobs/syncD.ts", "src/inventory/stock.ts", "stkD"));
    files.push(caller("src/alpha/stockE.ts", "src/inventory/stock.ts", "stkE"));
    files.push(caller("src/beta/stockF.ts", "src/inventory/stock.ts", "stkF"));

    files.push(["src/kernel/oneConsumer.ts", runtimeModule(SIX("one"), 15)]);
    spread(files, "src/kernel/oneConsumer.ts", ["oneA", "oneB", "oneC", "oneD"], ["src/omega"]);

    for (const [i, [, base]] of NAME_CASES.entries()) grabBag(files, nameCaseFile(i, base), `nc${i}x`);

    for (const [rel, content] of files) writeFile(tmp, rel, content);

    const res = await scanRepo(tmp, { dbPath: path.join(tmp, ".out/spec.sqlite") });
    const db = new Database(res.dbPath, { readonly: true });
    try {
      const rows = db.query("SELECT file FROM invariant_evidence WHERE rule_id = ?").all(RULE_ID) as Array<{ file: string }>;
      flagged = new Set(rows.map((r) => r.file));
    } finally {
      db.close();
    }
  });

  afterAll(() => {
    if (tmp) fs.rmSync(tmp, { recursive: true, force: true });
  });

  test("flags a grab-bag whose six callers in six features each import one export", () => {
    expect(flagged.has("src/platform/runtime.ts")).toBe(true);
  });

  test("flags a grab-bag at a source root", () => {
    expect(flagged.has("src/runtime.ts")).toBe(true);
    expect(flagged.has("packages/app/src/kernel.ts")).toBe(true);
  });

  test("flags a grab-bag whose name only contains the word schema", () => {
    expect(flagged.has("src/services/schemaMigrator.ts")).toBe(true);
  });

  test("does not mistake words ending in types for type modules", () => {
    expect(flagged.has("src/models/prototypes.ts")).toBe(true);
    expect(flagged.has("src/models/archetypes.ts")).toBe(true);
  });

  test("flags a function module that also exports option and result interfaces", () => {
    expect(flagged.has("src/kits/toolkit.ts")).toBe(true);
  });

  test("flags a utils module that lives under a schema-named folder", () => {
    expect(flagged.has("src/schema-tools/utils.ts")).toBe(true);
  });

  test("flags small modules whose stem contains utils", () => {
    expect(flagged.has("src/text/stringUtils.ts")).toBe(true);
    expect(flagged.has("src/time/date-utils.ts")).toBe(true);
  });

  test("ignores package entry-point index files", () => {
    expect(flagged.has("src/hub/index.ts")).toBe(false);
  });

  test("requires at least six exports", () => {
    expect(flagged.has("src/kernel/fiveExports.ts")).toBe(false);
  });

  test("requires at least one hundred lines", () => {
    expect(flagged.has("src/kernel/shortModule.ts")).toBe(false);
  });

  test("ignores callers that are test or spec files", () => {
    expect(flagged.has("src/kernel/engine.ts")).toBe(false);
    expect(flagged.has("src/kernel/specced.ts")).toBe(false);
  });

  test("ignores callers in scripts and tools", () => {
    expect(flagged.has("src/kernel/jobsCore.ts")).toBe(false);
  });

  test("ignores modules whose exports are mostly schemas", () => {
    expect(flagged.has("src/inventory/stockRules.ts")).toBe(false);
  });

  test("ignores modules with at most one runtime export", () => {
    expect(flagged.has("src/cms/pageModel.ts")).toBe(false);
  });

  test("counts only callers from other features", () => {
    expect(flagged.has("src/inventory/stock.ts")).toBe(false);
  });

  test("ignores a module used by a single other feature", () => {
    expect(flagged.has("src/kernel/oneConsumer.ts")).toBe(false);
  });

  test.each(NAME_CASES.map(([label, base], i) => [label, nameCaseFile(i, base)]))(
    "ignores schema, DTO and type modules by name: %s",
    (_label, file) => {
      expect(flagged.has(file)).toBe(false);
    },
  );
});
