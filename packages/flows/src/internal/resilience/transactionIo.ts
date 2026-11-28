import type { FlowHazard } from "../types.ts";
import { functionSpans, innermostContaining, type CodeSpan, type ScannedSource } from "./codeScan.ts";
import { receiverCallsIn, type VendorReceiver } from "./vendorBindings.ts";

interface TransactionScope {
  opener: string;
  openAt: number;
  start: number;
  end: number;
}

interface ManualTransaction {
  handle: string;
  at: number;
}

interface ScopeOpen {
  at: number;
  opener: string;
  handle?: string;
}

interface EndMatcher {
  re: RegExp;
  text: string;
  handle?: string;
}

const CALLBACK_TX_RE = /(?:\brunTransaction|\$transaction|\.transaction|\.tx|\bwithTransaction|\binTransaction|\.transactionAsync)\s*(?:<[^>()]*>)?\s*\(/g;
const CALLBACK_ARG_RE = /=>|\bfunction\b|\|[^|]*\|\s*(?:async\s*)?(?:move\s*)?\{/;
const CHAINED_RUN_RE = /^\s*\.\s*(?:execute|run)\s*\(/;
const HANDLE_BINDING_RE = /(?:\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)|([A-Za-z_$][\w$]*))\s*(?::[^=;\n]{0,60})?=\s*(?:await\s+)?[\w$.]*$/;
const BEGIN_CALL_RE = /\b(?:beginTransaction|BeginTransaction(?:Async)?|startTransaction)\s*\(|\.begin\s*\(\s*\)/g;
const BEGIN_SQL_RE = /(["'`])\s*(?:BEGIN|START\s+TRANSACTION)\b(?:\s+(?:TRANSACTION|WORK|ISOLATION|LEVEL|SERIALIZABLE|REPEATABLE|READ|COMMITTED|UNCOMMITTED|WRITE|ONLY|DEFERRABLE))*\s*;?\s*\1/gi;
const END_CALL_RE = /\b(?:commit|Commit|CommitAsync|commitTransaction|rollback|Rollback|RollbackAsync)\s*\(/g;
const END_SQL_RE = /(["'`])\s*(?:COMMIT|ROLLBACK)\b[^"'`]*\1/gi;
const GENERIC_IO_RE = /(?<![\w$.])fetch\s*\(|\b(?:globalThis|window)\.fetch\s*\(|\b(?:send(?:Email|Sms|Push))\w*\s*\(|\b_?[hH]ttpClient\s*\.\s*[A-Za-z_$][\w$]*\s*\(|\b(?:reqwest|hyper)::/g;
const END_HANDLE_RE = /\b([A-Za-z_$][\w$]*)\s*\.\s*(?:commit|rollback)\s*\(/g;
const SCOPE_CAP = 20_000;

function callbackScopes(src: ScannedSource, manual: ManualTransaction[]): TransactionScope[] {
  const scopes: TransactionScope[] = [];
  for (const m of src.code.matchAll(CALLBACK_TX_RE)) {
    const at = m.index ?? 0;
    const opener = m[0].replace(/[\s(<].*$/s, "").replace(/^\./, "");
    const open = at + m[0].length - 1;
    const close = src.closeOf(open);
    if (close < 0) continue;
    if (CALLBACK_ARG_RE.test(src.code.slice(open, close))) {
      scopes.push({ opener, openAt: at, start: open, end: close });
      continue;
    }
    const chained = CHAINED_RUN_RE.exec(src.code.slice(close + 1, close + 40));
    if (chained) {
      const runOpen = close + chained[0].length;
      const runClose = src.closeOf(runOpen);
      if (runClose > 0) scopes.push({ opener, openAt: at, start: runOpen, end: runClose });
      continue;
    }
    const bound = HANDLE_BINDING_RE.exec(src.code.slice(Math.max(0, at - 120), at));
    const handle = bound?.[1] ?? bound?.[2];
    if (handle) manual.push({ handle, at });
  }
  return scopes;
}

function braceBalance(code: string, from: number, to: number): number {
  let depth = 0;
  for (let i = from; i < to; i += 1) {
    if (code[i] === "{") depth += 1;
    else if (code[i] === "}") depth -= 1;
  }
  return depth;
}

function firstAtSameDepth(code: string, end: EndMatcher, span: CodeSpan): number {
  const window = end.text.slice(span.start, span.end + 1);
  let depth = 0;
  let scanned = span.start;
  let firstCommit = -1;
  for (const m of window.matchAll(end.re)) {
    const at = span.start + (m.index ?? 0);
    if (end.handle !== undefined && m[1] !== end.handle) continue;
    if (firstCommit < 0 && /commit/i.test(m[0])) firstCommit = at;
    depth += braceBalance(code, scanned, at);
    scanned = at;
    if (depth <= 0) return at;
  }
  return firstCommit;
}

function scopeOpens(src: ScannedSource, manual: readonly ManualTransaction[]): ScopeOpen[] {
  const opens: ScopeOpen[] = [];
  for (const m of src.code.matchAll(BEGIN_CALL_RE)) opens.push({ at: m.index ?? 0, opener: m[0].replace(/[\s(].*$/s, "").replace(/^\./, "") });
  for (const m of src.prose.matchAll(BEGIN_SQL_RE)) opens.push({ at: m.index ?? 0, opener: "BEGIN" });
  for (const t of manual) {
    opens.push({ at: t.at, opener: `${t.handle} = transaction()`, handle: t.handle });
  }
  return opens;
}

function sequentialScopes(src: ScannedSource, manual: readonly ManualTransaction[]): TransactionScope[] {
  const fns = functionSpans(src);
  const scopes: TransactionScope[] = [];
  let openUntil = -1;
  for (const b of scopeOpens(src, manual).sort((x, y) => x.at - y.at)) {
    if (b.at <= openUntil) continue;
    const fn = innermostContaining(fns, b.at);
    const limit = Math.min(fn ? fn.end : b.at + 4000, b.at + SCOPE_CAP, src.raw.length);
    const span = { start: b.at + 1, end: limit };
    const matchers: EndMatcher[] = b.handle !== undefined
      ? [{ re: END_HANDLE_RE, text: src.code, handle: b.handle }]
      : [{ re: END_CALL_RE, text: src.code }, { re: END_SQL_RE, text: src.prose }];
    const ends = matchers.map((m) => firstAtSameDepth(src.code, m, span));
    const found = ends.filter((x) => x >= 0);
    const end = found.length > 0 ? Math.min(...found) : limit;
    openUntil = end;
    scopes.push({ opener: b.opener, openAt: b.at, start: b.at, end });
  }
  return scopes;
}

interface IoCall {
  index: number;
  token: string;
}

function ioCallsIn(src: ScannedSource, receivers: readonly VendorReceiver[], scope: TransactionScope): IoCall[] {
  const calls: IoCall[] = receiverCallsIn(src, receivers, scope.start, scope.end).map((c) => ({ index: c.index, token: c.token }));
  const slice = src.code.slice(scope.start, scope.end);
  for (const m of slice.matchAll(GENERIC_IO_RE)) {
    calls.push({ index: scope.start + (m.index ?? 0), token: m[0].replace(/\s*\($/, "").replace(/\s+/g, "") });
  }
  return calls;
}

export function detectIoInsideTransaction(relFile: string, src: ScannedSource, receivers: readonly VendorReceiver[]): FlowHazard[] {
  const hazards: FlowHazard[] = [];
  const seen = new Set<number>();
  const manual: ManualTransaction[] = [];
  const callbacks = callbackScopes(src, manual);
  const scopes = [...callbacks, ...sequentialScopes(src, manual)].sort((a, b) => a.start - b.start);
  for (const scope of scopes) {
    for (const call of ioCallsIn(src, receivers, scope)) {
      if (seen.has(call.index)) continue;
      seen.add(call.index);
      const openLine = src.lineOf(scope.openAt);
      hazards.push({
        kind: "io_inside_transaction",
        severity: "error",
        file: relFile,
        line: src.lineOf(call.index),
        subject: `${relFile}: ${call.token}`,
        summary: `Calls external service "${call.token}" inside the database transaction opened by "${scope.opener}" at line ${openLine} — move it outside the transaction or use a post-commit outbox so slow networks cannot lock DB connections.`,
        stepIndexes: [],
      });
    }
  }
  return hazards.sort((a, b) => a.line - b.line);
}
