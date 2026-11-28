import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { analyzeRepoFlows, type FlowHazard, type FlowHazardKind } from "@repospec/flows";

const PAYMENTS_MODULE = `import Stripe from "stripe";
export const stripe = new Stripe(process.env.ACME_PAYMENTS_KEY ?? "");
`;

const SMS_MODULE = `import twilio from "twilio";
export function createSmsClient() {
  return twilio(process.env.ACME_SMS_SID, process.env.ACME_SMS_SECRET);
}
`;

const CHARGE_IN_TX = `export async function pay(db, amount: number) {
  await db.runTransaction(async (tx) => {
    tx.set({ amount });
    await stripe.charges.create({ amount });
  });
}
`;

const FIXTURES: Record<string, string> = {
  "src/lib/payments.ts": PAYMENTS_MODULE,
  "src/lib/sms.ts": SMS_MODULE,
  "src/tx/relativeModuleClient.ts": `import { stripe } from "../lib/payments";
${CHARGE_IN_TX}`,
  "src/tx/aliasModuleClient.ts": `import { stripe } from "@/lib/payments";
${CHARGE_IN_TX}`,
  "src/tx/unresolvedCanonicalClient.ts": `import { stripe } from "@/missing/clients";
${CHARGE_IN_TX}`,
  "src/tx/injectedUntypedField.ts": `export class Billing {
  constructor(private readonly stripe) {}
  async pay(db, amount: number) {
    await db.runTransaction(async (tx) => {
      tx.set({ amount });
      await this.stripe.charges.create({ amount });
    });
  }
}
`,
  "src/tx/localFactoryField.ts": `import { createSmsClient } from "../lib/sms";
export class Alerts {
  private twilio;
  constructor() {
    this.twilio = createSmsClient();
  }
  async notify(db, to: string) {
    await db.runTransaction(async (tx) => {
      tx.set({ to });
      await this.twilio.messages.create({ to, body: "ready" });
    });
  }
}
`,
  "src/tx/documentFieldNamedLikeVendor.ts": `export async function relink(db, ref) {
  await db.runTransaction(async (tx) => {
    const current = (await tx.get(ref)).data();
    tx.update(ref, { linkedId: current.stripe.linkedId });
    await current.stripe.linkedId.trim();
  });
}
`,
  "src/retry/unrelatedRecordGuard.ts": `export async function welcome(db, mailer, userId: string) {
  for (let attempt = 0; attempt < 3; attempt++) {
    const user = await db.users.findOne({ id: userId });
    if (!user) return;
    try { return await mailer.sendEmail({ userId, template: "welcome" }); } catch { await sleep(200); }
  }
}
`,
  "src/retry/axiosMissingResponse.ts": `export async function submit(api, payload) {
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      return await api.post("https://api.example.com/widgets", payload);
    } catch (error) {
      const { response } = error;
      if (!response) {
        await sleep(100);
        continue;
      }
      throw error;
    }
  }
}
`,
  "src/retry/recursiveCounter.ts": `export async function deliverWebhook(url: string, ev, retryCount = 0) {
  try {
    await fetch(url, { method: "POST", body: JSON.stringify(ev) });
  } catch {
    if (retryCount < 3) return deliverWebhook(url, ev, retryCount + 1);
  }
}
`,
  "src/retry/delaySeries.ts": `export async function push(url: string, body: string) {
  const delays = [100, 400, 1600];
  for (const ms of delays) {
    try {
      return await fetch(url, { method: "POST", body });
    } catch {
      await sleep(ms);
    }
  }
}
`,
  "src/retry/readNamedCreate.ts": `export async function getPaymentLink(api, amount: number) {
  return withRetry(() => api.post("https://api.example.com/v1/payment_links", { amount }));
}
`,
  "src/reads/storageListAll.ts": `import { getStorage, listAll, ref } from "firebase/storage";
export async function files(prefix: string) {
  const all = await listAll(ref(getStorage(), prefix));
  const storageRef = ref(getStorage(), "uploads");
  const uploads = await listAll(storageRef);
  return [all, uploads];
}
`,
  "src/reads/repoGetAll.ts": `export async function groups(repo, groupId: string) {
  return repo.getAll(groupId);
}
`,
};

let tmpRoot = "";
let hazards: FlowHazard[] = [];

beforeAll(() => {
  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "repospec-resilience-final-"));
  fs.writeFileSync(path.join(tmpRoot, "package.json"), JSON.stringify({ name: "resilience-final", type: "module" }));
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

describe("ddia:io-inside-transaction binds clients across one module hop", () => {
  const cases: Array<[string, string, number[]]> = [
    ["a client exported from a relative local module binds", "src/tx/relativeModuleClient.ts", [5]],
    ["a client exported from an aliased local module binds", "src/tx/aliasModuleClient.ts", [5]],
    ["an unresolved module import with a canonical vendor name binds", "src/tx/unresolvedCanonicalClient.ts", [5]],
    ["an untyped injected field with a canonical vendor name binds", "src/tx/injectedUntypedField.ts", [6]],
    ["a field assigned from a local vendor factory binds", "src/tx/localFactoryField.ts", [10]],
    ["a document field named like a vendor stays silent", "src/tx/documentFieldNamedLikeVendor.ts", []],
  ];
  test.each(cases)("%s", (_label, file, lines) => {
    expect(linesFor(file, "io_inside_transaction")).toEqual(lines);
  });
});

describe("ddia:cloud-resilience-hazards retry exemptions need real evidence", () => {
  const cases: Array<[string, string, number[]]> = [
    ["a read of an unrelated record is not a dedupe guard", "src/retry/unrelatedRecordGuard.ts", [5]],
    ["a missing error.response check is not a never-sent gate", "src/retry/axiosMissingResponse.ts", [4]],
    ["a self-call with an incremented retry counter is a retry", "src/retry/recursiveCounter.ts", [3]],
    ["a loop over a delay series that sleeps in its catch is a retry loop", "src/retry/delaySeries.ts", [5]],
    ["a read-named caller does not exempt a POST to a creatable resource", "src/retry/readNamedCreate.ts", [2]],
  ];
  test.each(cases)("%s", (_label, file, lines) => {
    expect(linesFor(file, "non_idempotent_retry")).toEqual(lines);
  });
});

describe("ddia:cloud-resilience-hazards storage listings", () => {
  test("listAll over a storage ref is an unbounded read", () => {
    expect(linesFor("src/reads/storageListAll.ts", "unbounded_pagination")).toEqual([3, 5]);
  });
  test("a repository getAll with arguments stays silent", () => {
    expect(linesFor("src/reads/repoGetAll.ts", "unbounded_pagination")).toEqual([]);
  });
});
