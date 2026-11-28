import ts from "typescript";
import { collectFunctionSteps } from "./effectSteps/collect.ts";
import { buildStepScope, hasRealTimeBound, type StepScope } from "./effectSteps/stepScope.ts";
import { isProvisioningCall } from "./effectSteps/guards.ts";
import type {
  DeclarativeFlowAnchor,
  FlowHazard,
  FlowStep,
  WorkFlowRecord,
} from "./types.ts";

const ENTRY_PATH_RE =
  /(?:controller|controllers|route|routes|handler|handlers|endpoint|endpoints|api|functions|service\/device|jobs|workers|triggers)\//i;
const TEST_FILE_RE = /(?:__tests__|\.test\.|\.spec\.|(?:^|\/)tests?\/|fixtures\/|_tests?\.rs$|Tests?\.cs$)/i;
const FRONTEND_OR_SCRIPT_RE = /\.(?:tsx|jsx)$|(?:^|\/)(?:wwwroot|public|static|assets|client|components|pages|ui|browser|scripts|tools|cli|e2e)\//i;
const NONCRITICAL_IO_RE = /(?:capture|timezone|geocode|analytics|telemetry|audit|diagnostic|metrics|logEvent)/i;
const WEBHOOK_RE = /webhook/i;
const STORE_RECEIVER_RE = /(?:store|repo|repository|db|dao|model|table|collection|service)s?$/i;
const WEBHOOK_INTAKE_RE = /(?:receive|process|handle|persist|store|save|record|ingest|verify|construct)/i;
const POLL_NAME_RE = /\b(?:getUpdates|poll(?:er|ing|s)?|heartbeat|check_?in|syncStatus|fetchUpdates)\b/i;
const WRITE_HANDLER_PREFIX_RE =
  /^(?:set|put|post|patch|update|create|save|write|delete|remove|configure|record|upsert|register|enable|disable|clear|reset|ack|close|cancel|submit|approve|reject)(?:[_-]|[A-Z])/;

function lineOf(sf: ts.SourceFile, node: ts.Node): number {
  return sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
}

function isWriteStep(s: FlowStep): boolean {
  return s.op === "db_write" || s.op === "tx_commit";
}

function normResource(r: string): string {
  return r.toLowerCase().replace(/[^a-z0-9]/g, "").replace(/s$/, "");
}

function sameCollection(del: FlowStep, write: FlowStep): boolean {
  if (!del.resource || !write.resource) return false;
  const wanted = normResource(write.resource);
  return del.resource.split(":").some((seg) => normResource(seg) === wanted);
}

function pairsWithInvalidation(del: FlowStep, write: FlowStep): boolean {
  if (write.index < del.index) return sameCollection(del, write);
  return !del.resource || !write.resource || sameCollection(del, write);
}

function nameWords(name: string): string[] {
  return name
    .split(/[^A-Za-z0-9]+/)
    .flatMap((part) => part.split(/(?<=[a-z0-9])(?=[A-Z])/))
    .map((w) => w.toLowerCase().replace(/s$/, ""))
    .filter(Boolean);
}

function isEndpointPurpose(s: FlowStep, flowName: string): boolean {
  const parts = s.fn.split(".");
  const receiver = parts[parts.length - 2];
  if (receiver !== undefined && !STORE_RECEIVER_RE.test(receiver)) return false;
  const calleeWords = nameWords(s.fn.split(".").pop() ?? s.fn);
  const handlerWords = new Set(nameWords(flowName));
  return calleeWords.some((w, i) => i > 0 && NONCRITICAL_IO_RE.test(w) && handlerWords.has(w));
}

function isNoncriticalBlocking(s: FlowStep, flowName: string, isWebhook: boolean, responseDeps: Set<number>): boolean {
  if (s.bounded || responseDeps.has(s.index)) return false;
  if (NONCRITICAL_IO_RE.test(s.fn)) return !isEndpointPurpose(s, flowName);
  return s.op === "external_http" && !(isWebhook && WEBHOOK_INTAKE_RE.test(s.fn));
}

export function detectFlowHazards(
  flowName: string,
  relFile: string,
  steps: FlowStep[],
  responseIdx: number | null,
  commitIdx: number | null,
): FlowHazard[] {
  const hazards: FlowHazard[] = [];
  const ioSteps = steps.filter((s) => s.op !== "span" && s.op !== "response_send");

  if (commitIdx !== null) {
    const commitStep = steps[commitIdx];
    const notifyBefore = steps.filter(
      (s) => s.index < commitIdx && (s.op === "notify" || s.op === "async_enqueue"),
    );
    for (const nb of notifyBefore) {
      hazards.push({
        kind: "notify_before_commit",
        severity: "error",
        file: relFile,
        line: nb.line,
        subject: `${flowName}: ${nb.fn}`,
        summary: `${nb.fn} (line ${nb.line}) fires before durable write ${commitStep?.fn ?? "commit"} (line ${commitStep?.line ?? 0}).`,
        stepIndexes: [nb.index, commitIdx],
      });
    }

  }

  const writes = steps.filter(isWriteStep);
  for (const db of steps.filter((s) => s.op === "cache_del")) {
    const paired = writes.filter((w) => pairsWithInvalidation(db, w));
    const laterWrite = paired.find((w) => w.index > db.index);
    if (!laterWrite || paired.some((w) => w.index < db.index)) continue;
    hazards.push({
      kind: "invalidate_before_write",
      severity: "error",
      file: relFile,
      line: db.line,
      subject: `${flowName}: ${db.fn}`,
      summary: `${db.fn} (line ${db.line}) invalidates cache before DB write ${laterWrite.fn} (line ${laterWrite.line}).`,
      stepIndexes: [db.index, laterWrite.index],
    });
  }

  const parallelIdiom = relFile.endsWith(".rs")
    ? "tokio::join!/try_join!"
    : relFile.endsWith(".cs")
      ? "Task.WhenAll"
      : relFile.endsWith(".py")
        ? "asyncio.gather"
        : "Promise.all/allSettled";

  let runStart: FlowStep | null = null;
  let runIndexes: number[] = [];
  const flushRun = (): void => {
    if (runStart && runIndexes.length >= 2) {
      hazards.push({
        kind: "serial_independent_awaits",
        severity: "warn",
        file: relFile,
        line: runStart.line,
        subject: `${flowName} (${runIndexes.length} serial ${runStart.op})`,
        summary: `${runIndexes.length} consecutive independent ${runStart.op} steps starting at ${runStart.fn} (line ${runStart.line}) can run concurrently with ${parallelIdiom}.`,
        stepIndexes: [...runIndexes],
      });
    }
    runStart = null;
    runIndexes = [];
  };

  for (const s of ioSteps) {
    if (s.parallelGroup === undefined && (s.op === "notify" || s.op === "db_read")) {
      const sameScope = runStart !== null && runStart.scopeId === s.scopeId;
      const dependsOnRun = s.dependsOnSteps?.some((dep) => runIndexes.includes(dep)) ?? false;
      if (runStart && runStart.op === s.op && sameScope && !dependsOnRun) {
        runIndexes.push(s.index);
      } else {
        flushRun();
        runStart = s;
        runIndexes = [s.index];
      }
    } else {
      flushRun();
    }
  }
  flushRun();

  if (responseIdx !== null && !FRONTEND_OR_SCRIPT_RE.test(relFile)) {
    const isWebhook = WEBHOOK_RE.test(relFile) || WEBHOOK_RE.test(flowName);
    const responseDeps = new Set(
      steps.filter((s) => s.op === "response_send").flatMap((s) => s.dependsOnSteps ?? []),
    );
    const blockingNonCritical = steps.filter(
      (s) => s.index < responseIdx && isNoncriticalBlocking(s, flowName, isWebhook, responseDeps),
    );
    for (const bc of blockingNonCritical) {
      hazards.push({
        kind: "blocking_noncritical_io",
        severity: "warn",
        file: relFile,
        line: bc.line,
        subject: `${flowName}: ${bc.fn}`,
        summary: `${bc.fn} (line ${bc.line}) blocks HTTP response at line ${steps[responseIdx]?.line ?? 0}; candidate for async offload.`,
        stepIndexes: [bc.index, responseIdx],
      });
    }
  }

  if (POLL_NAME_RE.test(flowName) && !WRITE_HANDLER_PREFIX_RE.test(flowName.trim())) {
    const pollWrites = steps.filter(
      (s) => isWriteStep(s) && !s.afterResponse && !s.guard && !/install/i.test(s.fn),
    );
    for (const pw of pollWrites) {
      hazards.push({
        kind: "write_on_poll",
        severity: "warn",
        file: relFile,
        line: pw.line,
        subject: `${flowName}: ${pw.fn}`,
        summary: `Polling endpoint ${flowName} performs synchronous write ${pw.fn} (line ${pw.line}) on every poll.`,
        stepIndexes: [pw.index],
      });
    }
  }

  return hazards;
}

function isCandidateFlowFunction(
  relFile: string,
  fnName: string,
  steps: FlowStep[],
  anchorMatch: DeclarativeFlowAnchor | undefined,
): boolean {
  if (anchorMatch) return steps.length >= 1;
  const ioCount = steps.filter((s) => s.op !== "span" && s.op !== "call").length;
  if (ioCount < 2) return false;
  if (ENTRY_PATH_RE.test(relFile)) return true;
  if (steps.some((s) => s.op === "response_send" || s.op === "span")) return true;
  if (/(?:Handler|Controller|Updater|Workflow|Job|Worker|Sync|Ingest|Process|Update)$/.test(fnName)) {
    return ioCount >= 3;
  }
  return false;
}

function hasProvisioningCall(body: ts.Node, ctx: StepScope): boolean {
  let found = false;
  const walk = (n: ts.Node): void => {
    if (found) return;
    if (ts.isCallExpression(n) && isProvisioningCall(n, ctx.messagingNames)) found = true;
    else ts.forEachChild(n, walk);
  };
  walk(body);
  return found;
}

export function extractWorkFlowsFromSource(
  sf: ts.SourceFile,
  relFile: string,
  unitSlug: string,
  anchors: readonly DeclarativeFlowAnchor[] = [],
  repoDir?: string,
): WorkFlowRecord[] {
  if (TEST_FILE_RE.test(relFile)) return [];
  const fileAnchors = anchors.filter((a) => relFile.endsWith(a.entryFile) || relFile === a.entryFile);
  const flows: WorkFlowRecord[] = [];
  const ctx = buildStepScope(sf, relFile, repoDir);
  const localBodies = ctx.localBodies;
  const boundedCallee = new Map<string, boolean>();
  const isBoundedCallee = (name: string): boolean => {
    let hit = boundedCallee.get(name);
    if (hit === undefined) {
      const text = ctx.calleeBodyText(name);
      hit = text !== undefined && hasRealTimeBound(text);
      boundedCallee.set(name, hit);
    }
    return hit;
  };
  const isProvisioningHelper = (name: string): boolean => {
    const body = localBodies.get(name);
    return body !== undefined && hasProvisioningCall(body, ctx) && !collectFunctionSteps(sf, relFile, body, ctx).some(isWriteStep);
  };
  const calleeGuarded = new Map<string, boolean>();
  const writesAllGuarded = (name: string, depth: number): boolean => {
    const cached = calleeGuarded.get(name);
    if (cached !== undefined) return cached;
    const body = localBodies.get(name);
    if (!body || depth > 3) return false;
    calleeGuarded.set(name, false);
    const calleeWrites = collectFunctionSteps(sf, relFile, body, ctx).filter(isWriteStep);
    const guarded =
      calleeWrites.length > 0 &&
      calleeWrites.every((w) => w.guard !== undefined || (!w.fn.includes(".") && writesAllGuarded(w.fn, depth + 1)));
    calleeGuarded.set(name, guarded);
    return guarded;
  };

  const inspectFn = (name: string, body: ts.ConciseBody, startNode: ts.Node): void => {
    const steps = collectFunctionSteps(sf, relFile, body, ctx);
    if (steps.length === 0) return;
    for (const s of steps) {
      if (s.fn.includes(".")) continue;
      if (isWriteStep(s) && isProvisioningHelper(s.fn)) {
        s.op = "call";
        s.lane = "handler";
      }
      if (isWriteStep(s) && !s.guard && writesAllGuarded(s.fn, 0)) s.guard = "callee";
      if (s.op !== "call" && s.op !== "response_send" && isBoundedCallee(s.fn)) s.bounded = true;
    }
    const anchor = fileAnchors.find((a) => !a.entryFn || a.entryFn === name);
    if (!isCandidateFlowFunction(relFile, name, steps, anchor)) return;

    const responseSteps = steps.filter((s) => s.op === "response_send");
    const responseStep = responseSteps.length > 0 ? responseSteps[responseSteps.length - 1] ?? null : null;
    const writeSteps = steps.filter((s) => s.op === "tx_commit" || s.op === "db_write");
    const commitStep = writeSteps.length > 0 ? writeSteps[writeSteps.length - 1] ?? null : null;
    const responseIdx = responseStep ? responseStep.index : null;
    const commitIdx = commitStep ? commitStep.index : null;
    const serialAwaitCount = steps.filter(
      (s) =>
        s.op !== "span" &&
        s.op !== "response_send" &&
        s.parallelGroup === undefined &&
        (responseIdx === null || s.index < responseIdx),
    ).length;

    const triggerKind: WorkFlowRecord["triggerKind"] = anchor
      ? "journey"
      : responseStep
        ? "http"
        : steps.some((s) => s.op === "span")
          ? "span"
          : /cron|schedul/i.test(relFile + name)
            ? "cron"
            : "trigger";

    const flowName = anchor ? anchor.name : name;
    const hazards = detectFlowHazards(flowName, relFile, steps, responseIdx, commitIdx);

    const record: WorkFlowRecord = {
      id: anchor ? anchor.id : `flow:${unitSlug}:${relFile}:${name}`,
      name: flowName,
      entryFn: name,
      triggerKind,
      file: relFile,
      line: lineOf(sf, startNode),
      unit: unitSlug,
      steps,
      responseStepIndex: responseIdx,
      commitStepIndex: commitIdx,
      serialAwaitCount,
      hazards,
    };
    if (anchor?.tags && anchor.tags.length > 0) record.tags = [...anchor.tags];
    flows.push(record);
  };

  const visitTop = (node: ts.Node): void => {
    if (ts.isFunctionDeclaration(node) && node.name && node.body) {
      inspectFn(node.name.text, node.body, node);
      return;
    }
    if (ts.isVariableStatement(node)) {
      for (const decl of node.declarationList.declarations) {
        if (
          ts.isIdentifier(decl.name) &&
          decl.initializer &&
          (ts.isArrowFunction(decl.initializer) || ts.isFunctionExpression(decl.initializer))
        ) {
          inspectFn(decl.name.text, decl.initializer.body, decl);
        }
      }
      return;
    }
    if (ts.isClassDeclaration(node)) {
      for (const member of node.members) {
        if (ts.isMethodDeclaration(member) && ts.isIdentifier(member.name) && member.body) {
          inspectFn(`${node.name?.text ?? "Class"}.${member.name.text}`, member.body, member);
        }
      }
      return;
    }
    ts.forEachChild(node, visitTop);
  };

  visitTop(sf);
  return flows;
}
