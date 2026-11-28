import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { analyzeRepoFlows } from "@repospec/flows";
import type { FlowAnalysisBundle } from "@repospec/flows";

let tmpRoot = "";
let bundle: FlowAnalysisBundle;

function put(rel: string, body: string): void {
  const abs = path.join(tmpRoot, rel);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, body, "utf8");
}

function hazardsOf(kind: string, file: string): string[] {
  return bundle.hazards.filter((h) => h.kind === kind && h.file === file).map((h) => h.subject);
}

function fixtureFiles(): Record<string, string> {
  return {
  "src/controller/kioskCheckin.ts": `const PING_WINDOW_MS = 60_000;
function pingIsFresh(kiosk: { pingedAt?: number }, now: number): boolean {
  return typeof kiosk.pingedAt === "number" && now - kiosk.pingedAt < PING_WINDOW_MS;
}
async function notePing(id: string, kiosk: { pingedAt?: number }) {
  const now = Date.now();
  if (pingIsFresh(kiosk, now)) return;
  await kioskStore.updateKiosk(id, { pingedAt: now });
}
export async function checkin(req: any, res: any) {
  const kiosk = await kioskStore.getKiosk(req.body.id);
  await notePing(kiosk.id, kiosk);
  const last = await kioskStore.getPing(kiosk.id);
  if (Date.now() - last.pingedAt > 60_000) {
    await kioskStore.updatePing(kiosk.id, { pingedAt: Date.now() });
  }
  const stored = await kioskStore.getLayout(kiosk.id);
  if (req.body.layoutSerial > stored.layoutSerial) {
    await kioskStore.updateKiosk(kiosk.id, { layoutSerial: req.body.layoutSerial });
  }
  res.status(200).json({ ok: true });
}
`,
  "src/controller/sensorSync.ts": `async function saveSensorSeen(id: string) {
  await sensorStore.updateSensor(id, { seenAt: Date.now() });
}
export async function syncStatus(req: any, res: any) {
  const sensor = await sensorStore.getSensor(req.body.id);
  if (!sensor) {
    res.status(404).json({ error: "missing" });
    return;
  }
  await saveSensorSeen(sensor.id);
  await sensorStore.updateSensor(sensor.id, { lastReading: req.body.reading });
  res.status(200).json({ ok: true });
}
`,
  "src/controller/inboxPoll.ts": `export async function poll(req: any, res: any) {
  const inbox = await inboxStore.getInbox(req.body.id);
  if (req.body.items.length > 50) {
    res.status(413).json({ error: "too many" });
    return;
  }
  if (inbox.ownerId !== req.uid) {
    res.status(403).json({ error: "denied" });
    return;
  }
  if (await rota.isOperatorOnShift(req.uid)) return;
  await inboxStore.updateInbox(inbox.id, { polledBy: req.uid });
  res.status(200).json({ ok: true });
}
`,
  "src/controller/kioskSession.ts": `function tokenIsExpired(s: { lapsesAt: number }): boolean {
  return s.lapsesAt < Date.now();
}
export async function checkin(req: any, res: any) {
  const session = await tokens.findToken(req.headers.token);
  if (session.lapsesAt < Date.now()) return res.status(401).json({ error: "expired" });
  await kioskStore.updateKiosk(session.kioskId, { pingedAt: Date.now() });
  res.status(200).json({ ok: true });
}
export async function fetchUpdates(req: any, res: any) {
  const session = await tokens.findToken(req.headers.token);
  if (tokenIsExpired(session)) return res.status(401).json({ error: "expired" });
  await kioskStore.updateKiosk(session.kioskId, { pingedAt: Date.now() });
  res.status(200).json({ ok: true });
}
`,
  "src/controller/queueSync.ts": `export async function syncStatus(req: any, res: any) {
  const id = req.body.id;
  if (req.body.bufferLevel >= 0) {
    await sensorStore.updateSensor(id, { seenAt: Date.now() });
  }
  res.status(200).json({ ok: true });
}
`,
  "src/handlers/noteDelete.ts": `export async function deleteNoteHandler(noteId: string) {
  await db.collection("notes").doc(noteId).delete();
  invalidateCacheKey(noteId, "notes");
  await db.collection("auditTrail").doc(noteId).set({ action: "deleted", noteId });
}
`,
  "src/handlers/noteSave.ts": `export async function saveNoteHandler(noteId: string, patch: Record<string, unknown>) {
  const note = await db.collection("notes").doc(noteId).get();
  invalidateCacheKey(noteId, "notes");
  await db.collection("notes").doc(noteId).update({ ...patch, layoutSerial: note.layoutSerial });
}
`,
  "src/handlers/gadgetSave.ts": `export async function saveGadgetHandler(id: string, patch: Record<string, unknown>) {
  await auditLog.writeAuditEntry({ id, action: "save" });
  await cache.del(\`gadget:\${id}\`);
  await db.collection("gadgets").doc(id).update(patch);
}
`,
  "src/handlers/userRename.ts": `export async function renameUserHandler(id: string, name: string) {
  cache.del("users:list");
  await db.collection("users").doc(id).update({ name });
}
`,
  "src/handlers/channelForwarder.ts": `import { Kafka } from "kafkajs";
const broker = new Kafka({ clientId: "acme-forwarder", brokers: ["broker:9092"] });
const admin = broker.admin();
async function createChannel(name: string) {
  await admin.createTopics({ topics: [{ topic: name }] });
}
export async function forwardSampleHandler(topic: string, payload: string) {
  const channel = await channelRepo.getChannel(topic);
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const sent = await bus.publish(channel.name, payload);
    if (sent) return;
    await admin.createTopics({ topics: [{ topic: channel.name }] });
  }
}
export async function relaySampleHandler(topic: string, payload: string) {
  const channel = await channelRepo.getChannel(topic);
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const sent = await bus.publish(channel.name, payload);
    if (sent) return;
    await createChannel(channel.name);
  }
}
`,
  "src/handlers/forumFanout.ts": `export async function followThreadHandler(threadId: string, uid: string) {
  await bus.publish("threads", threadId);
  await forumTopics.createSubscription({ threadId, uid });
}
export async function listPairHandler(pair: string) {
  await bus.publish("pairs", pair);
  await exchangeRepo.createExchange({ pair });
}
`,
  "src/handlers/orderShip.ts": `export async function shipOrderHandler(client: any, orderId: string) {
  await bus.publish("orders-shipped", orderId);
  await db.collection("orders").doc(orderId).update({ status: "shipped" });
}
`,
  "src/handlers/queueEntries.ts": `export async function enqueueOrderHandler(client: any, orderId: string) {
  await bus.publish("orders", orderId);
  await queueStore.createQueueEntry({ orderId });
}
export async function refreshRatesHandler(client: any, pair: string) {
  await bus.publish("rates", pair);
  await rateStore.createExchangeRate({ pair });
}
`,
  "src/controller/orderEdit.ts": `export async function editOrder(req: any) {
  await orderStore.updateOrderFields(req.params.id, { giftNote: req.body.giftNote, couponCode: req.body.couponCode });
}
`,
  "src/dao/orderDigest.ts": `export async function listOrderDigests(docs: any[]) {
  const orders = new Map<string, Record<string, unknown>>();
  for (const doc of docs) {
    const data = doc.data();
    orders.set(doc.id, { giftNote: data.giftNote, couponCode: data.couponCode });
  }
  return [...orders.values()];
}
`,
  "tests/seed/orderSeed.ts": `export async function seedOrder(db: any, id: string) {
  await db.collection("orders").doc(id).set({ giftNote: "hello", couponCode: "NONE" });
}
`,
  "src/controller/loyalty.ts": `export async function promoteUser(id: string) {
  await db.collection("users").doc(id).update({ loyaltyTier: "gold" });
}
`,
  "src/service/loyaltyReset.ts": `export async function resetUserTier(id: string) {
  await userRepo.upsertUser(id, { loyaltyTier: "none" });
}
`,
  "src/jobs/loyaltyNightly.ts": `export async function nightlyUserTier(id: string) {
  await tierDb.setUserTier(id, { loyaltyTier: "silver" });
}
`,
  "src/controller/weatherLookup.ts": `export async function lookupCityWeather(req: any, res: any) {
  const weather = await weatherApi.geocodeCity(req.params.city);
  res.status(200).send(weather);
}
`,
  "src/controller/listingEdit.ts": `import { geocodeCapped } from "./weatherBudget";
async function geocodeWithinBudget(id: string) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const budget = new Promise((resolve) => {
    timer = setTimeout(() => resolve("late"), 800);
  });
  try {
    return await Promise.race([geocodeCity(id), budget]);
  } finally {
    clearTimeout(timer);
  }
}
export async function editListing(req: any, res: any) {
  await geocodeCapped(req.params.id);
  await listingStore.updateListing(req.params.id, req.body);
  await geocodeWithinBudget(req.params.id);
  await geocodeCity(req.params.id, { signal: AbortSignal.timeout(1500) });
  await Promise.race([geocodeCity(req.params.id), sleep(1500)]);
  res.status(200).json({ ok: true });
}
`,
  "src/controller/inbound/repoEvents.ts": `export async function receiveRepoWebhook(req: any, res: any) {
  await githubLedger.recordHookEvent(req.rawBody);
  res.status(200).send({ ok: true });
}
`,
  "src/controller/weatherBudget.ts": `export async function geocodeCapped(id: string) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 700);
  try {
    return await weatherApi.lookup(id, { signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}
`,
  "src/controller/complianceAudit.ts": `export async function submitAudit(req: any, res: any) {
  await saveAuditEntry(req.params.id, req.body);
  res.status(200).send({ success: true });
}
`,
  "src/controller/listingSave.ts": `export async function saveListing(req: any, res: any) {
  await listingStore.updateListing(req.params.id, req.body);
  await auditStore.recordAuditEntry("listing_saved");
  await geocodeCity(req.params.id);
  res.status(200).json({ ok: true });
}
`,
  "src/controller/inbound/parcels.ts": `export async function receiveParcelWebhook(req: any, res: any) {
  await parcelStore.saveParcel(req.body);
  await metricsStore.writeMetrics("parcels");
  await fetch("https://hooks.example.com/notify-parcels");
  res.status(200).send({ ok: true });
}
`,
  "src/controller/analyticsTimeout.ts": `export async function saveWidget(req: any, res: any) {
  await widgetStore.updateWidget(req.params.id, req.body);
  await axios.post(ANALYTICS_URL, { evt: "saved" }, { timeout: 5000 });
  res.json({ ok: true });
}
`,
  "src/controller/charges.ts": `export async function capturePayment(req: any, res: any) {
  await chargeStore.updateCharge(req.params.id, { state: "settled" });
  await posthog.capture({ event: "charge_settled" });
  res.json({ ok: true });
}
`,
  "src/controller/leasePoll.ts": `export async function fetchUpdates(req: any, res: any) {
  const lease = await leaseRepo.getLease(req.body.id);
  if (lease.leaseEnd < Date.now()) return res.status(401).json({ error: "lapsed" });
  await leaseRepo.updateLease(lease.id, { leaseEnd: Date.now() + 600000 });
  res.status(200).json({ ok: true });
}
`,
  "src/controller/quotaPoll.ts": `export async function poll(req: any, res: any) {
  const a = await quotaRepo.getAllowance(req.body.id);
  if (a.pings < a.maxPings) {
    await quotaRepo.updateAllowance(a.id, { pings: a.pings + 1 });
  }
  res.status(200).json({ ok: true });
}
`,
  "src/controller/beaconPoll.ts": `export async function checkin(req: any, res: any) {
  const k = await beaconRepo.getBeacon(req.body.id);
  const lastBlink = Date.now();
  if (k.lastBlink >= 0) {
    await beaconRepo.updateBeacon(k.id, { lastBlink });
  }
  res.status(200).json({ ok: true });
}
`,
  "src/handlers/memberSave.ts": `export async function saveMemberHandler(id: string, patch: Record<string, unknown>) {
  await trail.insertMemberTrail({ id });
  await cache.del(\`member:\${id}\`);
  await db.collection("members").doc(id).update(patch);
}
export async function renameMemberHandler(id: string, name: string) {
  await cache.del(\`app:members:\${id}\`);
  await db.collection("members").doc(id).update({ name });
}
`,
  "src/controller/nudges.ts": `async function geocodeWithinBudget(id: string) {
  return await geocodeCity(id);
}
export async function saveReminder(req: any, res: any) {
  await reminderStore.updateReminder(req.params.id, req.body);
  await slack.postDeadlineReminder(req.params.id);
  await geocodeWithinBudget(req.params.id);
  await axios.post(HOOK_URL, { timeout: 900 });
  res.json({ ok: true });
}
`,
  "src/controller/chargeEvents.ts": `export async function captureCharge2(req: any, res: any) {
  await chargeStore.updateCharge(req.params.id, { state: "settled" });
  await posthog.recordCapture({ event: "charge" });
  res.json({ ok: true });
}
`,
  "src/controller/visitTouch.ts": `const VISIT_IDLE_MS = 900_000;
const GRACE = 60_000;
function isOnline(agent: { seenAt: number }): boolean {
  return Date.now() - agent.seenAt <= GRACE;
}
export async function checkin(req: any, res: any) {
  const now = Date.now();
  const visit = await visitStore.getVisit(req.body.id);
  if (now - visit.lastTouchAt < VISIT_IDLE_MS) await visitStore.updateVisit(visit.id, { lastTouchAt: now });
  const agent = await agentStore.getAgent(req.body.agentId);
  if (isOnline(agent)) await agentStore.updateAgent(agent.id, { seenAt: Date.now() });
  res.status(200).json({ ok: true });
}
`,
  "src/controller/kioskSchema.ts": `export async function fetchUpdates(req: any, res: any) {
  const { layoutEpoch } = req.body;
  const kiosk = await kioskStore.getKiosk(req.body.id);
  if (req.body.layoutEpoch !== kiosk.layoutEpoch) return res.status(409).json({ error: "schema" });
  await kioskStore.updateKiosk(kiosk.id, { layoutEpoch, pingedAt: Date.now() });
  res.status(200).json({ ok: true });
}
`,
  "src/controller/depotSave.ts": `const GEOCODE_BUDGET_MS = 4000;
async function geocodeOnSave(id: string) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const budget = new Promise((resolve) => {
    timer = setTimeout(() => resolve(undefined), GEOCODE_BUDGET_MS);
  });
  try {
    return await Promise.race([geocodeCity(id), budget]);
  } finally {
    clearTimeout(timer);
  }
}
export async function saveDepot(req: any, res: any) {
  await depotStore.updateDepot(req.params.id, req.body);
  await geocodeOnSave(req.params.id);
  res.json({ ok: true });
}
`,
  "src/controller/routeSave.ts": `async function geocodeLongSignal(id: string) {
  return await geocodeCity(id, { signal: AbortSignal.timeout(10_000) });
}
async function geocodeLongAbort(id: string) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 30_000);
  try {
    return await geocodeCity(id, { signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}
async function geocodeSixSecond(id: string) {
  return await Promise.race([geocodeCity(id), sleep(6000)]);
}
export async function saveRoute(req: any, res: any) {
  await routeStore.updateRoute(req.params.id, req.body);
  await geocodeLongSignal(req.params.id);
  await geocodeLongAbort(req.params.id);
  await geocodeSixSecond(req.params.id);
  res.json({ ok: true });
}
`,
  "src/handlers/profileSave.ts": `export async function saveProfileHandler(uid: string, patch: Record<string, unknown>) {
  await cache.del(\`profile:\${uid}\`);
  await db.collection("users").doc(uid).update(patch);
}
`,
  "src/handlers/orderRefund.ts": `export async function refundOrderHandler(id: string) {
  await db.collection("orders").doc(id).update({ state: "reversing" });
  await cache.del(\`orders:\${id}\`);
  await refunds.issueRefund(id);
  await db.collection("orders").doc(id).update({ state: "reversed" });
}
`,
  "src/handlers/clients.ts": `import { Kafka } from "kafkajs";
import { Resend } from "resend";
export const broker = new Kafka({ clientId: "acme-clients", brokers: ["broker:9092"] });
export const mailer = new Resend("re_test");
`,
  "src/handlers/digestQueue.ts": `import { mailer } from "./clients";
export async function queueDigestHandler(id: string) {
  await bus.publish("digests", id);
  await mailer.createQueue({ id });
}
`,
  "src/controller/orderCapture.ts": `export async function captureOrder(req: any, res: any) {
  await orderStore.updateOrder(req.params.id, { state: "held" });
  await analyticsService.recordCapture({ event: "order" });
  res.json({ ok: true });
}
`,
  "src/controller/rewards.ts": `export async function grantReward(id: string) {
  await orderStore.set(id, { rewardLevel: "gold" });
}
`,
  "src/service/rewardReset.ts": `export async function resetReward(id: string) {
  await orderStore.set(id, { rewardLevel: "none" });
}
`,
  "src/jobs/rewardNightly.ts": `export async function nightlyReward(id: string) {
  await orderStore.set(id, { rewardLevel: "silver" });
}
`,
  };
}

const CASES: ReadonlyArray<readonly [string, string, readonly string[]]> = [
  ["write_on_poll", "src/controller/kioskCheckin.ts", []],
  ["write_on_poll", "src/controller/sensorSync.ts", ["syncStatus: saveSensorSeen", "syncStatus: sensorStore.updateSensor"]],
  ["write_on_poll", "src/controller/inboxPoll.ts", ["poll: inboxStore.updateInbox"]],
  ["write_on_poll", "src/controller/kioskSession.ts", ["checkin: kioskStore.updateKiosk", "fetchUpdates: kioskStore.updateKiosk"]],
  ["write_on_poll", "src/controller/queueSync.ts", ["syncStatus: sensorStore.updateSensor"]],
  ["invalidate_before_write", "src/handlers/noteDelete.ts", []],
  ["invalidate_before_write", "src/handlers/noteSave.ts", ["saveNoteHandler: invalidateCacheKey"]],
  ["invalidate_before_write", "src/handlers/gadgetSave.ts", ["saveGadgetHandler: cache.del"]],
  ["invalidate_before_write", "src/handlers/userRename.ts", ["renameUserHandler: cache.del"]],
  ["notify_before_commit", "src/handlers/channelForwarder.ts", []],
  ["notify_before_commit", "src/handlers/forumFanout.ts", ["followThreadHandler: bus.publish", "listPairHandler: bus.publish"]],
  ["notify_before_commit", "src/handlers/orderShip.ts", ["shipOrderHandler: bus.publish"]],
  ["notify_before_commit", "src/handlers/queueEntries.ts", ["enqueueOrderHandler: bus.publish", "refreshRatesHandler: bus.publish"]],
  ["multi_writer_unowned_field", "src/controller/orderEdit.ts", []],
  ["multi_writer_unowned_field", "src/dao/orderDigest.ts", []],
  ["multi_writer_unowned_field", "tests/seed/orderSeed.ts", []],
  ["multi_writer_unowned_field", "src/controller/loyalty.ts", ["users.loyaltyTier (3 writer files)"]],
  ["blocking_noncritical_io", "src/controller/weatherLookup.ts", []],
  ["blocking_noncritical_io", "src/controller/listingEdit.ts", []],
  ["blocking_noncritical_io", "src/controller/inbound/repoEvents.ts", []],
  ["blocking_noncritical_io", "src/controller/complianceAudit.ts", []],
  ["blocking_noncritical_io", "src/controller/listingSave.ts", ["saveListing: auditStore.recordAuditEntry", "saveListing: geocodeCity"]],
  ["blocking_noncritical_io", "src/controller/inbound/parcels.ts", ["receiveParcelWebhook: metricsStore.writeMetrics", "receiveParcelWebhook: fetch"]],
  ["blocking_noncritical_io", "src/controller/analyticsTimeout.ts", ["saveWidget: axios.post"]],
  ["blocking_noncritical_io", "src/controller/charges.ts", ["capturePayment: posthog.capture"]],
  ["write_on_poll", "src/controller/leasePoll.ts", ["fetchUpdates: leaseRepo.updateLease"]],
  ["write_on_poll", "src/controller/quotaPoll.ts", ["poll: quotaRepo.updateAllowance"]],
  ["write_on_poll", "src/controller/beaconPoll.ts", ["checkin: beaconRepo.updateBeacon"]],
  ["invalidate_before_write", "src/handlers/memberSave.ts", ["saveMemberHandler: cache.del", "renameMemberHandler: cache.del"]],
  ["blocking_noncritical_io", "src/controller/nudges.ts", ["saveReminder: slack.postDeadlineReminder", "saveReminder: geocodeWithinBudget", "saveReminder: axios.post"]],
  ["blocking_noncritical_io", "src/controller/chargeEvents.ts", ["captureCharge2: posthog.recordCapture"]],
  ["write_on_poll", "src/controller/visitTouch.ts", ["checkin: visitStore.updateVisit", "checkin: agentStore.updateAgent"]],
  ["write_on_poll", "src/controller/kioskSchema.ts", ["fetchUpdates: kioskStore.updateKiosk"]],
  ["blocking_noncritical_io", "src/controller/depotSave.ts", []],
  ["blocking_noncritical_io", "src/controller/routeSave.ts", ["saveRoute: geocodeLongSignal", "saveRoute: geocodeLongAbort", "saveRoute: geocodeSixSecond"]],
  ["invalidate_before_write", "src/handlers/profileSave.ts", ["saveProfileHandler: cache.del"]],
  ["invalidate_before_write", "src/handlers/orderRefund.ts", ["refundOrderHandler: cache.del"]],
  ["notify_before_commit", "src/handlers/digestQueue.ts", ["queueDigestHandler: bus.publish"]],
  ["blocking_noncritical_io", "src/controller/orderCapture.ts", ["captureOrder: analyticsService.recordCapture"]],
  ["multi_writer_unowned_field", "src/controller/rewards.ts", ["orders.rewardLevel (3 writer files)"]],
];

beforeAll(() => {
  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "repospec-ddia-guarded-"));
  put("package.json", JSON.stringify({ name: "ddia-guarded", private: true, type: "module" }));
  for (const [rel, body] of Object.entries(fixtureFiles())) put(rel, body);
  bundle = analyzeRepoFlows(tmpRoot);
});

afterAll(() => {
  if (tmpRoot) fs.rmSync(tmpRoot, { recursive: true, force: true });
});

describe("DDIA hazards ignore already-guarded effects", () => {
  test.each(CASES)("%s in %s", (kind, file, expected) => {
    expect(hazardsOf(kind, file)).toEqual([...expected]);
  });
});
