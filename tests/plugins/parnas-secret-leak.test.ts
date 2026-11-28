import { Database } from "bun:sqlite";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { scanRepo } from "@repospec/core";

const RULE_ID = "sql:parnas-secret-leak";

const FIXTURES: Record<string, string> = {
  "tsconfig.json": JSON.stringify({
    compilerOptions: { paths: { "vendored/*": ["./src/vendored/*"] } },
  }),
  "packages/db/package.json": JSON.stringify({
    name: "@demo/db",
    version: "1.0.0",
    type: "module",
  }),
  "packages/db/src/index.ts": "export type AxiosResponse = { status: number };\n",
  "src/gateways/payments.ts": `import type Stripe from "stripe";
export function readLabel(entry: Stripe.Customer): string {
  return entry.email ?? "";
}
`,
  "src/gateways/pgPool.ts": `import { Pool as PgPool } from "pg";
export function openPool(): PgPool {
  return new PgPool();
}
`,
  "src/sdk/deepImport.ts": `import type { AxiosResponse } from "axios/index";
export function unwrap(res: AxiosResponse): AxiosResponse {
  return res;
}
`,
  "src/vendors/ghRest.ts": `const { Octokit } = require("@octokit/rest");
export function makeClient(): Octokit {
  return new Octokit();
}
`,
  "src/billing/invoiceService.ts": `import { Firestore } from "@acme/docstore";
export function loadInvoices2(db: Firestore): Firestore {
  return db;
}
`,
  "src/providers/ApiProvider.tsx": `import type { AxiosResponse } from "axios";
export function lastBody(res: AxiosResponse): AxiosResponse {
  return res;
}
`,
  "src/adapters/rowsStore.ts": `import { Firestore } from "@acme/docstore";
export function openRows(db: Firestore): Firestore {
  return db;
}
`,
  "src/clients/http.ts": `import type { AxiosResponse } from "axios";
export function lastStatus(res: AxiosResponse): number {
  return res.status;
}
`,
  "src/integrations/mailer.ts": `import type { AxiosResponse } from "axios";
export function mailReply(res: AxiosResponse): AxiosResponse {
  return res;
}
`,
  "src/billing/ledgerClient.ts": `import type Stripe from "stripe";
export function clientLabel(entry: Stripe.Customer): string {
  return entry.email ?? "";
}
`,
  "src/billing/ledgerAdapter.ts": `import type Stripe from "stripe";
export function adapterLabel(entry: Stripe.Customer): string {
  return entry.email ?? "";
}
`,
  "src/billing/ledgerGateway.ts": `import type Stripe from "stripe";
export function gatewayLabel(entry: Stripe.Customer): string {
  return entry.email ?? "";
}
`,
  "src/billing/ledgerSdk.ts": `import type Stripe from "stripe";
export function sdkLabel(entry: Stripe.Customer): string {
  return entry.email ?? "";
}
`,
  "src/billing/stripeSync.ts": `import Stripe from "stripe";
export function pullLedger(db: Firestore, client: Stripe): Firestore {
  void client;
  return db;
}
`,
  "src/providers/reactProvider.ts": `import { useState } from "react";
export function lastReply(res: AxiosResponse): AxiosResponse {
  void useState;
  return res;
}
`,
  "src/gateways/orderGateway.ts": `import { v4 } from "uuid";
export function rowStore(db: Firestore): Firestore {
  void v4;
  return db;
}
`,
  "src/providers/plainProvider.ts": `export function passThrough(res: AxiosResponse): AxiosResponse {
  return res;
}
`,
  "src/gateways/relativeGateway.ts": `import type { AxiosResponse } from "./httpTypes.ts";
export function relay(res: AxiosResponse): AxiosResponse {
  return res;
}
`,
  "src/gateways/httpTypes.ts": "export type AxiosResponse = { status: number };\n",
  "src/gateways/nodeGateway.ts": `import type { AxiosResponse } from "node:http";
export function relayNode(res: AxiosResponse): AxiosResponse {
  return res;
}
`,
  "src/gateways/tildeGateway.ts": `import type { AxiosResponse } from "~/vendor/http";
export function relayTilde(res: AxiosResponse): AxiosResponse {
  return res;
}
`,
  "src/gateways/atGateway.ts": `import type { AxiosResponse } from "@/vendor/http";
export function relayAt(res: AxiosResponse): AxiosResponse {
  return res;
}
`,
  "src/gateways/hashGateway.ts": `import type { AxiosResponse } from "#vendor/http";
export function relayHash(res: AxiosResponse): AxiosResponse {
  return res;
}
`,
  "src/gateways/aliasGateway.ts": `import type { AxiosResponse } from "vendored/http";
export function relayAlias(res: AxiosResponse): AxiosResponse {
  return res;
}
`,
  "src/gateways/workspaceGateway.ts": `import type { AxiosResponse } from "@demo/db";
export function relayWorkspace(res: AxiosResponse): AxiosResponse {
  return res;
}
`,
  "src/agent/tools/rowLookup.ts": `export function lookupStore(db: Firestore): Firestore {
  return db;
}
`,
  "src/orders/orderService.ts": `import { Pool as PgPool } from "pg";
export function rowsPool(): PgPool {
  return new PgPool();
}
`,
  "scripts/rebuild/dbClient.ts": `export function openDb(db: Firestore): Firestore {
  return db;
}
`,
  "tools/audit/dump.ts": `export function dumpDb(db: Firestore): Firestore {
  return db;
}
`,
  "tests/e2e/support/checks.ts": `export function pollRepo(client: Octokit): Octokit {
  return client;
}
`,
};

const FIRES: ReadonlyArray<[string, string]> = [
  ["billing service importing the leaked type from its package", "src/billing/invoiceService.ts"],
  [
    "provider component importing the leaked type from its package",
    "src/providers/ApiProvider.tsx",
  ],
  ["billing module importing another vendor", "src/billing/stripeSync.ts"],
  ["provider importing react", "src/providers/reactProvider.ts"],
  ["gateway importing uuid", "src/gateways/orderGateway.ts"],
  ["adapter with no package import", "src/providers/plainProvider.ts"],
  ["relative import", "src/gateways/relativeGateway.ts"],
  ["node: import", "src/gateways/nodeGateway.ts"],
  ["~ path alias", "src/gateways/tildeGateway.ts"],
  ["@/ path alias", "src/gateways/atGateway.ts"],
  ["# subpath import", "src/gateways/hashGateway.ts"],
  ["tsconfig paths alias", "src/gateways/aliasGateway.ts"],
  ["workspace package", "src/gateways/workspaceGateway.ts"],
  ["business module importing the vendor", "src/orders/orderService.ts"],
  ["production module under a nested tools folder", "src/agent/tools/rowLookup.ts"],
];

const EXEMPT: ReadonlyArray<[string, string]> = [
  ["gateways folder with an aliased named import", "src/gateways/pgPool.ts"],
  ["vendors folder with a require binding", "src/vendors/ghRest.ts"],
  ["gateways folder", "src/gateways/payments.ts"],
  ["sdk folder with a vendor subpath import", "src/sdk/deepImport.ts"],
  ["Client stem", "src/billing/ledgerClient.ts"],
  ["Adapter stem", "src/billing/ledgerAdapter.ts"],
  ["Gateway stem", "src/billing/ledgerGateway.ts"],
  ["Sdk stem", "src/billing/ledgerSdk.ts"],
  ["top-level scripts", "scripts/rebuild/dbClient.ts"],
  ["top-level tools", "tools/audit/dump.ts"],
  ["top-level tests", "tests/e2e/support/checks.ts"],
];

describe(RULE_ID, () => {
  let tmp = "";
  let flagged = new Set<string>();
  let leakFactFiles = new Set<string>();

  beforeAll(async () => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), "repospec-parnas-"));
    const all = {
      ...FIXTURES,
      "package.json": JSON.stringify({ name: "parnas-demo", version: "1.0.0", type: "module" }),
    };
    for (const [rel, content] of Object.entries(all)) {
      const abs = path.join(tmp, rel);
      fs.mkdirSync(path.dirname(abs), { recursive: true });
      fs.writeFileSync(abs, content, "utf8");
    }
    const res = await scanRepo(tmp, { dbPath: path.join(tmp, ".out/spec.sqlite") });
    const db = new Database(res.dbPath, { readonly: true });
    try {
      const hits = db
        .query("SELECT file FROM invariant_evidence WHERE rule_id = ?")
        .all(RULE_ID) as Array<{ file: string }>;
      flagged = new Set(hits.map((r) => r.file));
      const facts = db
        .query("SELECT DISTINCT file FROM facts WHERE kind = 'secret_leak'")
        .all() as Array<{ file: string }>;
      leakFactFiles = new Set(facts.map((r) => r.file));
    } finally {
      db.close();
    }
  });

  afterAll(() => {
    if (tmp) fs.rmSync(tmp, { recursive: true, force: true });
  });

  test.each(FIRES)("flags a leak: %s", (_label, file) => {
    expect(flagged.has(file)).toBe(true);
  });

  test.each(EXEMPT)("does not flag: %s", (_label, file) => {
    expect(flagged.has(file)).toBe(false);
  });

  test.each(["src/adapters/rowsStore.ts", "src/clients/http.ts", "src/integrations/mailer.ts"])(
    "the extractor already skips adapter folders: %s",
    (file) => {
      expect(leakFactFiles.has(file)).toBe(false);
      expect(flagged.has(file)).toBe(false);
    },
  );

  test("treats a top-level tests folder as test code in the extractor", () => {
    expect(leakFactFiles.has("tests/e2e/support/checks.ts")).toBe(false);
  });
});
