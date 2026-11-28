import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { analyzeRepoFlows, type FlowHazard, type FlowHazardKind } from "@repospec/flows";

const FIXTURES: Record<string, string> = {
  "src/tx/fieldNamedLikeVendor.ts": `export async function linkAccount(db, ref, link) {
  return db.runTransaction(async (tx) => {
    const doc = await tx.get(ref);
    const current = doc.data() ?? {};
    const same = current.stripe.customerId === link.customerId;
    const phone = doc.data().twilio?.number;
    tx.set(ref, { stripe: { ...link, same, bills: current?.stripe.bills ?? [] }, phone });
  });
}
`,
  "src/tx/noTransactionAtAll.ts": `import axios from "axios";
export interface TransactionReceipt { id: string }
export async function notifyTransaction(receipt: TransactionReceipt) {
  await axios.post("https://hooks.example.com/receipts", receipt);
  return SendEmail(receipt.id);
}
`,
  "src/tx/vendorClientInTransaction.ts": `import Stripe from "stripe";
const stripe = new Stripe(process.env.ACME_PAYMENTS_KEY ?? "");
export async function chargeOrder(db, ref) {
  await db.runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    await stripe.charges.create({ amount: snap.data().amount, currency: "usd" });
    tx.update(ref, { charged: true });
  });
}
`,
  "src/tx/fetchInKnexTransaction.ts": `export async function reserve(knex, id) {
  await knex.transaction(async (trx) => {
    await trx("widgets").where({ id }).update({ reserved: true });
    await fetch("https://inventory.example.com/reserve", { method: "POST" });
  });
}
`,
  "src/tx/beginCommit.ts": `export async function settle(client, id) {
  await client.query("BEGIN");
  await client.query("UPDATE orders SET settled = true WHERE id = $1", [id]);
  await fetch("https://ledger.example.com/settle");
  await client.query("COMMIT");
  await fetch("https://ledger.example.com/after-commit");
}
`,
  "src/reads/batchGetByRefs.ts": `export async function loadWidgets(db, tx, ids, params) {
  const snaps = await db.getAll(...ids.map((id) => db.collection("widgets").doc(id)));
  const again = tx ? await tx.getAll(...snaps.map((s) => s.ref)) : await db.getAll(...ids);
  const tags = params.getAll("tag");
  return { snaps, again, tags };
}
`,
  "src/reads/ormFindManyNoTake.ts": `export async function allOrders(prisma) {
  return prisma.order.findMany();
}
`,
  "src/reads/firestoreCollectionGet.ts": `export async function openOrders(db, id) {
  const everything = await db.collection("orders").orderBy("createdAt").get();
  const page = await db.collection("orders").orderBy("createdAt").limit(50).get();
  const one = await db.collection("orders").doc(id).get();
  const mine = await db.collection("orders").where("ownerId", "==", id).get();
  const lines = await db.collection("orders").doc(id).collection("lines").get();
  const orderRef = db.collection("orders").doc(id);
  const notes = await orderRef.collection("notes").get();
  return { everything, page, one, mine, lines, notes };
}
`,
  "scripts/backfillOrders.ts": `export async function backfill(db) {
  return db.collection("orders").get();
}
`,
  "src/reads/selectStarNoLimit.ts": `export async function dumpOrders(pool) {
  return pool.query("SELECT * FROM orders");
}
`,
  "src/retry/keyInOptionsObject.ts": `export async function deliver(payload, idempotencyKey: string, signal) {
  for (let retry = 0; retry < 3; retry += 1) {
    const options = { idempotencyKey, signal };
    const res = await sendEmail(payload, options);
    if (res.ok) return res;
  }
}
`,
  "src/retry/keyInHeader.ts": `export async function submit(url: string, key: string, body: string) {
  return withRetry(() => fetch(url, { method: "POST", headers: { "Idempotency-Key": key }, body }));
}
`,
  "src/retry/postUsedAsRead.ts": `export async function activeInstances(token: string) {
  return withRetry(() => fetch("https://compute.example.com/v1/groups/main/listInstances", { method: "POST", headers: { authorization: token } }));
}
export async function lookupWidgetTags(client, ids: string[]) {
  return withRetry(() => client.post("/v1/widgets/getAllTags", { ids }));
}
`,
  "src/retry/singleFetchNamedRetry.ts": `export async function retryFailedJob(base: string, id: string) {
  const res = await fetch(base + "/jobs/" + id + "/rerun", { method: "POST" });
  return res.ok;
}
`,
  "src/retry/idempotentStatusUpsert.ts": `export async function publishStatus(repo: string, sha: string, state: string) {
  return withRetry(() => fetch(\`https://api.github.com/repos/\${repo}/statuses/\${sha}\`, { method: "POST", body: JSON.stringify({ state }) }));
}
export async function setBuildStatus(client, sha: string, state: string) {
  for (let retry = 0; retry < 3; retry += 1) {
    const res = await client.post("/builds/" + sha, { state });
    if (res.ok) return;
  }
}
`,
  "src/retry/readBeforeRetry.ts": `export async function postNote(api, issue: number, body: string) {
  for (let retry = 0; retry < 3; retry += 1) {
    if (retry > 0) {
      const notes = await api.get("/issues/" + issue + "/notes");
      if (notes.some((n) => n.body === body)) return;
    }
    const res = await api.post("/issues/" + issue + "/notes", { body });
    if (res.ok) return res;
  }
}
`,
  "src/retry/onlyUnsentRequests.ts": `export async function submitOrder(url: string, order: unknown) {
  for (let retry = 0; retry < 3; retry += 1) {
    try {
      return await fetch(url, { method: "POST", body: JSON.stringify(order) });
    } catch (error) {
      if (error.code !== "ECONNREFUSED") throw error;
    }
  }
}
`,
  "src/retry/countedLoopPost.ts": `export async function pushEvent(url: string, body: string) {
  for (let i = 0; i < 3; i++) {
    await fetch(url, { method: "POST", body });
  }
}
`,
  "src/retry/wrappedVendorCharge.ts": `import Stripe from "stripe";
const stripe = new Stripe(process.env.ACME_PAYMENTS_KEY ?? "");
export async function chargeNow(amount: number) {
  return withRetry(() => stripe.charges.create({ amount, currency: "usd" }));
}
`,
  "src/retry/recursivePost.ts": `export async function sendWithRetry(url: string, body: string, left: number) {
  try {
    return await fetch(url, { method: "POST", body });
  } catch {
    return sendWithRetry(url, body, left - 1);
  }
}
`,
  "src/tx/rollbackGuardThenIo.ts": `export async function settleGuarded(client, id) {
  await client.query("BEGIN ISOLATION LEVEL SERIALIZABLE");
  const r = await client.query("SELECT 1 FROM orders WHERE id = $1", [id]);
  if (!r) { await client.query("ROLLBACK"); return; }
  await fetch("https://ledger.example.com/settle");
  await client.query("COMMIT");
}
`,
  "src/tx/manualHandles.ts": `export async function manual(knex, db) {
  const trx = await knex.transaction();
  await fetch("https://inventory.example.com/hold");
  await trx.commit();
  await fetch("https://inventory.example.com/after");
  await db.transaction().execute(async (t) => {
    await fetch("https://inventory.example.com/inside");
  });
}
`,
  "src/tx/injectedClient.ts": `import Stripe from "stripe";
export class BillingService {
  constructor(private readonly stripe: Stripe, private readonly prisma: { $transaction: (fn: (tx: unknown) => Promise<void>) => Promise<void> }) {}
  async bill(amount: number) {
    await this.prisma.$transaction(async () => {
      await this.stripe.paymentIntents.create({ amount, currency: "usd" });
    });
  }
}
`,
  "src/retry/responseOkLoop.ts": `export async function pushOk(url: string, body: string) {
  for (let attempt = 0; attempt < 3; attempt++) {
    const response = await fetch(url, { method: "POST", body });
    if (!response.ok) continue;
    return response;
  }
}
`,
  "src/retry/misleadingWords.ts": `import Stripe from "stripe";
const stripe = new Stripe(process.env.ACME_PAYMENTS_KEY ?? "");
export async function getOrCreateCustomer(email: string, delays: Map<number, number>, log: (m: string, v: unknown) => void) {
  return pRetry(() => stripe.customers.create({ email }), { retries: 3 });
}
export async function chargeLoop(amount: number, delays: Map<number, number>, metrics: { increment: (k: string) => void }) {
  for (let attempt = 0; attempt < 5; attempt++) {
    const wait = delays.get(attempt); if (attempt === 4) break;
    try { return await stripe.charges.create({ amount, currency: "usd" }); } catch { metrics.increment("count"); }
  }
}
`,
  "src/retry/notRetryLoops.ts": `export async function seed(db, obj: Record<string, string>) {
  for (const [k, v] of Object.entries(obj)) {
    await db.query("INSERT INTO kv (k, v) VALUES ($1, $2)", [k, v]);
  }
  for (let day = 0; day < 5; day++) {
    await db.query("INSERT INTO days (n) VALUES ($1)", [day]);
  }
}
`,
  "src/retry/readModifyWriteRpc.ts": `export function* reconcile(request, merge, desired) {
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    const current = yield* request({
      method: "POST",
      url: rpcUrl("widgets", "getPolicy"),
    });
    const next = merge(current, desired);
    if (!next.changed) return desired;
    const written = yield* request({
      method: "POST",
      url: rpcUrl("widgets", "setPolicy"),
      body: next.policy,
    });
    if (written.ok) return desired;
  }
}
`,
  "src/reads/selectEdgeCases.ts": `export async function edges(pool) {
  const a = await pool.query(\`SELECT * FROM "users" LIMIT 10\`);
  // SELECT * FROM users
  return a;
}
`,
};

let tmpRoot = "";
let hazards: FlowHazard[] = [];

beforeAll(() => {
  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "repospec-resilience-"));
  fs.writeFileSync(path.join(tmpRoot, "package.json"), JSON.stringify({ name: "resilience-sample", type: "module" }));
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

describe("ddia:io-inside-transaction lexical scope and vendor binding", () => {
  test("a document field spelled like a vendor is not a vendor call", () => {
    expect(linesFor("src/tx/fieldNamedLikeVendor.ts", "io_inside_transaction")).toEqual([]);
  });
  test("a file with no transaction never reports IO inside a transaction", () => {
    expect(linesFor("src/tx/noTransactionAtAll.ts", "io_inside_transaction")).toEqual([]);
  });
  test("an imported vendor client called inside runTransaction is reported with its opener", () => {
    expect(linesFor("src/tx/vendorClientInTransaction.ts", "io_inside_transaction")).toEqual([6]);
    const hit = hazards.find((h) => h.file === "src/tx/vendorClientInTransaction.ts");
    expect(hit?.summary).toContain('"runTransaction" at line 4');
  });
  test("fetch inside a .transaction callback is reported", () => {
    expect(linesFor("src/tx/fetchInKnexTransaction.ts", "io_inside_transaction")).toEqual([4]);
  });
  test("only IO between BEGIN and COMMIT is reported", () => {
    expect(linesFor("src/tx/beginCommit.ts", "io_inside_transaction")).toEqual([4]);
  });
  test("an early-exit ROLLBACK branch does not end the BEGIN scope", () => {
    expect(linesFor("src/tx/rollbackGuardThenIo.ts", "io_inside_transaction")).toEqual([5]);
  });
  test("handle-based and chained transactions open a scope", () => {
    expect(linesFor("src/tx/manualHandles.ts", "io_inside_transaction")).toEqual([3, 7]);
  });
  test("constructor-injected vendor clients resolve to the vendor import", () => {
    expect(linesFor("src/tx/injectedClient.ts", "io_inside_transaction")).toEqual([6]);
  });
});

describe("ddia:cloud-resilience-hazards unbounded reads", () => {
  test("Firestore getAll over explicit refs and URLSearchParams.getAll are bounded", () => {
    expect(linesFor("src/reads/batchGetByRefs.ts", "unbounded_pagination")).toEqual([]);
  });
  test("ORM findMany without take is reported", () => {
    expect(linesFor("src/reads/ormFindManyNoTake.ts", "unbounded_pagination")).toEqual([2]);
  });
  test("a whole-collection get() is reported; limited, filtered, subcollection and single-doc reads are not", () => {
    expect(linesFor("src/reads/firestoreCollectionGet.ts", "unbounded_pagination")).toEqual([2]);
    expect(linesFor("scripts/backfillOrders.ts", "unbounded_pagination")).toEqual([]);
  });
  test("SELECT * without LIMIT is reported", () => {
    expect(linesFor("src/reads/selectStarNoLimit.ts", "unbounded_pagination")).toEqual([2]);
  });
  test("SELECT * with quoted identifiers and LIMIT, or inside a comment, is not reported", () => {
    expect(linesFor("src/reads/selectEdgeCases.ts", "unbounded_pagination")).toEqual([]);
  });
});

describe("ddia:cloud-resilience-hazards retried writes", () => {
  const safe: Array<[string, string]> = [
    ["idempotency key in an options object", "src/retry/keyInOptionsObject.ts"],
    ["Idempotency-Key header", "src/retry/keyInHeader.ts"],
    ["read-only RPCs that use POST", "src/retry/postUsedAsRead.ts"],
    ["a single request in a function named retry", "src/retry/singleFetchNamedRetry.ts"],
    ["keyed status upserts", "src/retry/idempotentStatusUpsert.ts"],
    ["a read-before-retry dedupe guard", "src/retry/readBeforeRetry.ts"],
    ["retries gated on requests that were never sent", "src/retry/onlyUnsentRequests.ts"],
    ["data loops and index-using counted loops", "src/retry/notRetryLoops.ts"],
    ["a read-modify-write retry over POST RPC methods", "src/retry/readModifyWriteRpc.ts"],
  ];
  test.each(safe)("does not report %s", (_label, file) => {
    expect(linesFor(file, "non_idempotent_retry")).toEqual([]);
  });
  const unsafe: Array<[string, string, number]> = [
    ["a counted loop resending a POST", "src/retry/countedLoopPost.ts", 3],
    ["a retry wrapper around a vendor charge", "src/retry/wrappedVendorCharge.ts", 4],
    ["a recursive retry of a POST", "src/retry/recursivePost.ts", 3],
    ["a loop that retries on !response.ok", "src/retry/responseOkLoop.ts", 3],
  ];
  test.each(unsafe)("reports %s", (_label, file, line) => {
    expect(linesFor(file, "non_idempotent_retry")).toEqual([line]);
  });
  test("read-like function names, unrelated reads, and stray strings do not exempt vendor writes", () => {
    expect(linesFor("src/retry/misleadingWords.ts", "non_idempotent_retry")).toEqual([4, 9]);
  });
});
