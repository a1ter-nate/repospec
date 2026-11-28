import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { analyzeRepoFlows, type FlowHazard, type FlowHazardKind } from "@repospec/flows";

const STRIPE_CLIENT = `import Stripe from "stripe";
const stripe = new Stripe(process.env.ACME_PAYMENTS_KEY ?? "");
`;

const FIXTURES: Record<string, string> = {
  "src/tx/typedParamClient.ts": `import type Stripe from "stripe";
export async function pay(db, ref, payments: Stripe) {
  await db.runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    await payments.charges.create({ amount: snap.data().amount });
  });
}
`,
  "src/tx/commentedImport.ts": `// import Stripe from "stripe";
export async function pay(db, payments: Stripe) {
  await db.runTransaction(async (tx) => {
    await payments.charges.create({ amount: 1 });
  });
}
`,
  "src/tx/factoryCallIsNotIo.ts": `import twilio from "twilio";
export async function prepare(db, sid: string, secret: string) {
  await db.runTransaction(async (tx) => {
    const sms = twilio(sid, secret);
    tx.set({ ready: Boolean(sms) });
  });
}
`,
  "src/retry/statusNamedVendorCharge.ts": `${STRIPE_CLIENT}export async function setOrderStatus(amount: number) {
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      await stripe.charges.create({ amount, currency: "usd" });
      return;
    } catch { await sleep(500); }
  }
}
`,
  "src/retry/unrelatedReadGuard.ts": `${STRIPE_CLIENT}export async function charge(db, amount: number) {
  for (let attempt = 0; attempt < 3; attempt++) {
    const config = await db.get("config");
    if (!config) return;
    try { return await stripe.charges.create({ amount }); } catch { await sleep(100); }
  }
}
`,
  "src/retry/unrelatedListGuard.ts": `export async function submit(api, payload) {
  for (let attempt = 0; attempt < 3; attempt++) {
    const flags = await api.getSwitches();
    if (!flags.enabled) return;
    try { return await api.post("https://api.example.com/widgets", payload); } catch { await sleep(100); }
  }
}
`,
  "src/retry/missingResponseAfterSend.ts": `${STRIPE_CLIENT}export async function charge(amount: number) {
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const response = await stripe.charges.create({ amount });
      if (!response) continue;
      return response;
    } catch { await sleep(100); }
  }
}
`,
  "src/retry/refusedThenTimeouts.ts": `export async function submit(api, payload) {
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      return await api.post("https://api.example.com/widgets", payload);
    } catch (e) {
      if (e.code === "ECONNREFUSED") continue;
      await sleep(200);
    }
  }
}
`,
  "src/retry/strayIdempotentWord.ts": `${STRIPE_CLIENT}export async function charge(amount: number) {
  const idempotentOps = ["refund"];
  for (let attempt = 0; attempt < 3; attempt++) {
    try { return await stripe.charges.create({ amount }); } catch { await sleep(100); }
  }
  return idempotentOps;
}
`,
  "src/retry/keyOnOtherCall.ts": `${STRIPE_CLIENT}export async function run(amount: number, key: string) {
  await stripe.refunds.create({ charge: "c" }, { idempotencyKey: key });
  for (let attempt = 0; attempt < 3; attempt++) {
    try { return await stripe.charges.create({ amount }); } catch { await sleep(100); }
  }
}
`,
  "src/retry/mintTokenPath.ts": `export async function mint(api, user: string) {
  for (let attempt = 0; attempt < 3; attempt++) {
    try { return await api.post("/api/getSession", { user }); } catch { await sleep(500); }
  }
}
`,
  "src/retry/readNamedTransport.ts": `export async function listWidgets(api) {
  return withRetry(() => api.post("https://api.example.com/v1/widgets", { page: 1 }));
}
`,
  "src/retry/getOrCreateTransport.ts": `export async function getOrCreateWidget(api, name: string) {
  return withRetry(() => api.post("https://api.example.com/v1/widgets", { name }));
}
`,
  "src/retry/longCountedLoop.ts": `export async function burst(url: string) {
  for (let i = 0; i < 50; i++) {
    await fetch(url, { method: "POST" });
  }
}
`,
  "src/retry/whileTrueCatchSleep.ts": `${STRIPE_CLIENT}export async function charge(amount: number) {
  while (true) {
    try { return await stripe.charges.create({ amount }); } catch { await sleep(1000); }
  }
}
`,
  "src/retry/whileFlagBounded.ts": `${STRIPE_CLIENT}export async function charge(amount: number) {
  let ok = false;
  let n = 0;
  while (!ok && n < 3) {
    try { await stripe.charges.create({ amount }); ok = true; } catch { n++; await sleep(1000); }
  }
}
`,
  "src/reads/selectWithWhere.ts": `export async function one(pool, id: string) {
  return pool.query("SELECT * FROM orders WHERE id = $1", [id]);
}
`,
  "packages/server/src/scripts/exportOrders.ts": `export async function dumpAll(db) {
  return db.collection("orders").get();
}
`,
  "apps/web/scripts/reindex.ts": `export async function reindex(db) {
  return db.collection("orders").get();
}
`,
};

let tmpRoot = "";
let hazards: FlowHazard[] = [];

beforeAll(() => {
  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "repospec-resilience-review-"));
  fs.writeFileSync(path.join(tmpRoot, "package.json"), JSON.stringify({ name: "resilience-review", type: "module" }));
  for (const [rel, content] of Object.entries(FIXTURES)) {
    fs.mkdirSync(path.dirname(path.join(tmpRoot, rel)), { recursive: true });
    fs.writeFileSync(path.join(tmpRoot, rel), content, "utf8");
  }
  hazards = analyzeRepoFlows(tmpRoot).hazards;
});

afterAll(() => {
  fs.rmSync(tmpRoot, { recursive: true, force: true });
});

function linesFor(file: string, kind: FlowHazardKind): number[] {
  return hazards.filter((h) => h.file === file && h.kind === kind).map((h) => h.line);
}

describe("ddia:io-inside-transaction vendor binding (review)", () => {
  const cases: Array<[string, string, number[]]> = [
    ["a parameter typed with an imported vendor type is a vendor client", "src/tx/typedParamClient.ts", [5]],
    ["a commented-out import binds nothing", "src/tx/commentedImport.ts", []],
    ["calling a vendor factory without a method chain is not IO", "src/tx/factoryCallIsNotIo.ts", []],
  ];
  test.each(cases)("%s", (_label, file, lines) => {
    expect(linesFor(file, "io_inside_transaction")).toEqual(lines);
  });
});

describe("ddia:cloud-resilience-hazards exemptions stay narrow (review)", () => {
  const cases: Array<[string, string, number[]]> = [
    ["a status-named function does not exempt a vendor charge", "src/retry/statusNamedVendorCharge.ts", [6]],
    ["an unrelated read before the write is not a dedupe guard", "src/retry/unrelatedReadGuard.ts", [7]],
    ["an unrelated list call before the write is not a dedupe guard", "src/retry/unrelatedListGuard.ts", [5]],
    ["a missing-response check after the send is not a never-sent gate", "src/retry/missingResponseAfterSend.ts", [6]],
    ["a connection-refused gate that still retries timeouts does not exempt", "src/retry/refusedThenTimeouts.ts", [4]],
    ["a stray idempotent-sounding identifier does not exempt", "src/retry/strayIdempotentWord.ts", [6]],
    ["an idempotency key on a different call does not exempt", "src/retry/keyOnOtherCall.ts", [6]],
    ["a token-minting path is not a read", "src/retry/mintTokenPath.ts", [3]],
    ["an unbounded loop that catches and sleeps is a retry loop", "src/retry/whileTrueCatchSleep.ts", [5]],
    ["a small-bounded while loop that catches and sleeps is a retry loop", "src/retry/whileFlagBounded.ts", [7]],
    ["a read-named caller does not exempt a transport POST", "src/retry/readNamedTransport.ts", [2]],
    ["a read-named caller with a create verb over a transport POST is still a write", "src/retry/getOrCreateTransport.ts", [2]],
    ["a counted loop above ten iterations is not a retry loop", "src/retry/longCountedLoop.ts", []],
  ];
  test.each(cases)("%s", (_label, file, lines) => {
    expect(linesFor(file, "non_idempotent_retry")).toEqual(lines);
  });
});

describe("ddia:cloud-resilience-hazards unbounded reads (review)", () => {
  test("SELECT * with a WHERE clause is not an unbounded scan", () => {
    expect(linesFor("src/reads/selectWithWhere.ts", "unbounded_pagination")).toEqual([]);
  });
  test("only root or package-root scripts folders are excluded", () => {
    expect(linesFor("packages/server/src/scripts/exportOrders.ts", "unbounded_pagination")).toEqual([2]);
    expect(linesFor("apps/web/scripts/reindex.ts", "unbounded_pagination")).toEqual([]);
  });
});
