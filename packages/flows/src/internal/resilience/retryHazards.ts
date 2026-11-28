import type { FlowHazard } from "../types.ts";
import { functionSpans, type CodeSpan, type FunctionSpan, type ScannedSource } from "./codeScan.ts";
import { retryExemption, type WriteCall } from "./retryGuards.ts";
import { receiverCallsIn, type VendorReceiver } from "./vendorBindings.ts";

interface RetryScope extends CodeSpan {
  how: string;
}

const RETRY_WORD_RE = /attempt|retr(?:y|ies|ied)|\btries\b|backoff/i;
const RETRY_SIGNAL_RE = /\bcatch\b|sleep|delay|backoff|setTimeout|\bwait\w*\s*\(/i;
const LOOP_HEAD_RE = /\b(for|while)\s*\(/g;
const DO_HEAD_RE = /\bdo\s*\{/g;
const WRAPPER_RE = /(?<![\w$.]|function\s)((?:with)?(?:retry|retries|backoff)[\w$]*|pRetry|asyncRetry|[\w$]+With(?:Retry|Retries|Backoff))\s*(?:<[^>()]*>)?\s*\(/gi;
const WRITE_CODE_RE = /\.post\s*\(|\b(?:createCharge|chargeCard|transferFunds|insertOrder|sendEmail|sendSms)\w*\s*\(/gi;
const WRITE_PROSE_RE = /\bmethod\s*:\s*(["'`])POST\1|[(,]\s*(["'`])POST\2\s*[,)]|\bINSERT\s+INTO\b/gi;
const VENDOR_WRITE_TAIL_RE = /\.(?:create|send|post|charge|capture|transfer|insert|add|submit)\w*$/i;
const MAX_WRITES_PER_SCOPE = 40;
const MAX_SCOPE_CHARS = 20_000;

function statementEnd(code: string, from: number): number {
  const semi = code.indexOf(";", from);
  const nl = code.indexOf("\n", from);
  const cands = [semi, nl].filter((x) => x >= 0);
  return cands.length > 0 ? Math.min(...cands) : code.length;
}

function loopBody(src: ScannedSource, afterHeader: number): CodeSpan | null {
  const rest = /^\s*/.exec(src.code.slice(afterHeader + 1, afterHeader + 200));
  const at = afterHeader + 1 + (rest?.[0].length ?? 0);
  if (src.code[at] === ";") return null;
  if (src.code[at] === "{") {
    const close = src.closeOf(at);
    return close < 0 ? null : { start: at, end: close };
  }
  return { start: at, end: statementEnd(src.code, at) };
}

const BARE_IDENT_RE = /(?<![\w$.])[A-Za-z_$][\w$]*(?![\w$])/g;
const CALLEE_RE = /(?<![\w$.])([A-Za-z_$][\w$]*)\s*\(/g;

function identifiersIn(text: string): Set<string> {
  return new Set(text.match(BARE_IDENT_RE) ?? []);
}

function callsItself(code: string, fn: FunctionSpan, bodyStart: number): boolean {
  for (const m of code.slice(bodyStart, fn.end).matchAll(CALLEE_RE)) if (m[1] === fn.name) return true;
  return false;
}

function isRetryLoop(header: string, readBody: () => string): boolean {
  if (/^\(\s*(?:const|let|var)?\s*[^;]*\s(?:of|in)\s/.test(header)) return RETRY_WORD_RE.test(header);
  if (RETRY_WORD_RE.test(header)) return true;
  const counted = /^\(\s*(?:let|var)?\s*([A-Za-z_$][\w$]*)\s*=\s*\d+\s*;\s*\1\s*<=?\s*(\d+)\s*;/.exec(header);
  if (counted) {
    if (Number(counted[2]) > 10) return false;
    const body = readBody();
    return !identifiersIn(body).has(counted[1] ?? "") || RETRY_SIGNAL_RE.test(body);
  }
  const forever = /^\(\s*(?:;\s*;|true|1)\s*\)$/.test(header);
  return forever && RETRY_WORD_RE.test(readBody());
}

function loopScopes(src: ScannedSource): RetryScope[] {
  const scopes: RetryScope[] = [];
  const code = src.code;
  for (const m of code.matchAll(LOOP_HEAD_RE)) {
    const open = (m.index ?? 0) + m[0].length - 1;
    const close = src.closeOf(open);
    if (close < 0) continue;
    const body = loopBody(src, close);
    if (!body) continue;
    if (isRetryLoop(code.slice(open, close + 1), () => code.slice(body.start, body.end))) scopes.push({ ...body, how: `${m[1]} loop` });
  }
  for (const m of code.matchAll(DO_HEAD_RE)) {
    const open = (m.index ?? 0) + m[0].length - 1;
    const close = src.closeOf(open);
    if (close < 0) continue;
    const tail = /^\s*while\s*\(/.exec(code.slice(close + 1, close + 40));
    const condOpen = tail ? close + tail[0].length : -1;
    const cond = condOpen > 0 ? code.slice(condOpen, src.closeOf(condOpen) + 1) : "";
    if (RETRY_WORD_RE.test(cond) || RETRY_WORD_RE.test(code.slice(open, Math.min(close, open + MAX_SCOPE_CHARS)))) scopes.push({ start: open, end: close, how: "do loop" });
  }
  return scopes;
}

function capped(scope: RetryScope): RetryScope {
  return { ...scope, end: Math.min(scope.end, scope.start + MAX_SCOPE_CHARS) };
}

function retryScopes(src: ScannedSource, fns: readonly FunctionSpan[]): RetryScope[] {
  return uncappedRetryScopes(src, fns).map(capped);
}

function uncappedRetryScopes(src: ScannedSource, fns: readonly FunctionSpan[]): RetryScope[] {
  const scopes = loopScopes(src);
  const code = src.code;
  for (const m of code.matchAll(WRAPPER_RE)) {
    const open = (m.index ?? 0) + m[0].length - 1;
    const close = src.closeOf(open);
    if (close > open) scopes.push({ start: open, end: close, how: `${m[1] ?? "retry"}()` });
  }
  for (const fn of fns) {
    if (!fn.name || !RETRY_WORD_RE.test(fn.name)) continue;
    const bodyStart = code.indexOf("{", fn.start);
    if (callsItself(code, fn, bodyStart)) scopes.push({ start: bodyStart, end: fn.end, how: `recursive ${fn.name}()` });
  }
  return scopes;
}

function writesIn(src: ScannedSource, receivers: readonly VendorReceiver[], scope: CodeSpan): WriteCall[] {
  const writes: WriteCall[] = [];
  for (const m of src.code.slice(scope.start, scope.end).matchAll(WRITE_CODE_RE)) {
    const token = m[0].replace(/[\s(]+$/, "").replace(/^\./, "");
    writes.push({ index: scope.start + (m.index ?? 0), token, transport: token === "post" });
  }
  for (const m of src.prose.slice(scope.start, scope.end).matchAll(WRITE_PROSE_RE)) {
    const at = scope.start + (m.index ?? 0);
    const isSql = /INSERT/i.test(m[0]);
    if (!isSql && src.code[at] !== src.raw[at]) continue;
    writes.push({ index: at, token: isSql ? "INSERT INTO" : "POST", transport: !isSql });
  }
  for (const c of receiverCallsIn(src, receivers, scope.start, scope.end)) {
    if (c.receiver.kind === "service" && VENDOR_WRITE_TAIL_RE.test(c.token)) writes.push({ index: c.index, token: c.token, transport: false });
  }
  return writes.sort((a, b) => a.index - b.index).slice(0, MAX_WRITES_PER_SCOPE);
}

export function detectNonIdempotentRetries(relFile: string, src: ScannedSource, receivers: readonly VendorReceiver[]): FlowHazard[] {
  const fns = functionSpans(src);
  const hazards: FlowHazard[] = [];
  const seen = new Set<number>();
  for (const scope of retryScopes(src, fns)) {
    for (const write of writesIn(src, receivers, scope)) {
      if (seen.has(write.index)) continue;
      seen.add(write.index);
      if (retryExemption(src, fns, scope, write)) continue;
      hazards.push({
        kind: "non_idempotent_retry",
        severity: "warn",
        file: relFile,
        line: src.lineOf(write.index),
        subject: `${relFile}: ${write.token}`,
        summary: `Retries "${write.token}" inside a ${scope.how} without an idempotency key or dedupe check — a network timeout could cause duplicate charges, emails, or records.`,
        stepIndexes: [],
      });
    }
  }
  return hazards.sort((a, b) => a.line - b.line);
}
