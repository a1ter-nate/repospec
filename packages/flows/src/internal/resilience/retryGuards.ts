import { innermostContaining, type CodeSpan, type FunctionSpan, type ScannedSource } from "./codeScan.ts";

export interface WriteCall {
  index: number;
  token: string;
  transport: boolean;
}

export type RetryExemption = "idempotency" | "read-over-post" | "upsert" | "dedupe-guard" | "unsent-only";

const IDEMPOTENCY_IDENT_RE = /\b(?:idempoten\w*|\w*[dD]edup\w*Key\w*|client_?[tT]oken)\b/;
const IDEMPOTENCY_STRING_RE = /idempoten|\bon\s+conflict\b|\bif\s+not\s+exists\b/i;
const QUOTED_RE = /(["'`])((?:(?!\1)[^\\\n]|\\.)*)\1/g;
const READ_PATH_RE = /[/:.](?:get|list|search|lookup|query|find|count|batchGet)(?:[A-Z]\w*)?(?=$|[/?:.])/;
const READ_FN_RE = /^(?:get|list|search|lookup|query|find|count)(?:[A-Z_]|$)/;
const WRITE_WORD_RE = /Create|Insert|Add|Send|Submit|Save|Post|Write|Update|Upsert|Charge/;
const UPSERT_PATH_RE = /\/statuses\/|:upsert\b/i;
const UPSERT_FN_RE = /^(?:upsert|set[A-Z]\w*Status)/;
const DEDUPE_CALL_RE = /\b(?:find|get|list|fetch|load|lookup|search)\w*(?:Existing|Duplicate|Persisted|Previous)\w*\s*\(/;
const DEDUPE_IF_RE = /\bif\s*\(\s*!?\s*(?:existing|duplicate|persisted|already[A-Z]\w*)\b/;
const AWAITED_BINDING_RE = /\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*(?::[^=;\n]{0,80})?=\s*(?:await|yield\s*\*)\s/g;
const READ_STATEMENT_RE = /\.(?:get|list|find|search|lookup)\w*\s*\(|\bmethod\s*:\s*["'`]GET["'`]/;
const RPC_READ_NAME_RE = /^(?:get|list|search|lookup|query|batchGet)[A-Z]\w*$/;
const UNSENT_GATE_RE = /ECONNREFUSED|ENOTFOUND|EAI_AGAIN|EHOSTUNREACH|ENETUNREACH|!\s*response\s*[)&|]|response\s*===?\s*(?:undefined|null)\b|\bnot[\s_-]?sent\b|\b[uU]nsent\w*|\bwasSent\b|before[\s_-]?send(?:ing)?\b/;
const GUARD_WINDOW = 3000;
const STRING_ASSIGN_RE = /\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*(?::[^=;\n]{0,60})?=\s*(["'`])((?:(?!\2)[^\\]|\\.)*)\2/g;
const ARG_IDENT_RE = /(?<![\w$.])[A-Za-z_$][\w$]*(?![\w$(])/g;
const BARE_IDENT_RE = /(?<![\w$])[A-Za-z_$][\w$]*(?![\w$])/g;
const EARLY_EXIT_IF_RE = /\bif\s*\(([^;{]*)\)\s*\{?\s*(?:return|continue|break)\b/g;
const BINDING_RHS_RE = /\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=([^;]*)/g;

function quotedStrings(text: string): string[] {
  return [...text.matchAll(QUOTED_RE)].map((q) => q[2] ?? "");
}

function isReadTarget(s: string): boolean {
  return READ_PATH_RE.test(s) || RPC_READ_NAME_RE.test(s);
}

function enclosingCall(src: ScannedSource, write: WriteCall): CodeSpan | null {
  const code = src.code;
  if (write.token === "post") {
    const open = code.indexOf("(", write.index);
    const close = open < 0 ? -1 : src.closeOf(open);
    return close < 0 ? null : { start: open, end: close };
  }
  let depth = 0;
  for (let i = write.index - 1; i >= Math.max(0, write.index - 2000); i -= 1) {
    const c = code[i];
    if (c === ")") depth += 1;
    else if (c === "(") {
      if (depth === 0) {
        const close = src.closeOf(i);
        return close < 0 ? null : { start: i, end: close };
      }
      depth -= 1;
    }
  }
  return null;
}

function stringAssignments(text: string): Map<string, string> {
  const out = new Map<string, string>();
  for (const m of text.matchAll(STRING_ASSIGN_RE)) out.set(m[1] ?? "", m[3] ?? "");
  return out;
}

function targetStrings(src: ScannedSource, write: WriteCall): string[] {
  const call = enclosingCall(src, write);
  if (!call) return [];
  const strings = quotedStrings(src.prose.slice(call.start, call.end + 1));
  const idents = src.code.slice(call.start + 1, call.end).match(ARG_IDENT_RE) ?? [];
  const assigned = stringAssignments(src.prose.slice(Math.max(0, call.start - 1500), call.start));
  for (const id of idents.slice(0, 4)) {
    const value = assigned.get(id);
    if (value) strings.push(value);
  }
  return strings;
}

function hasIdempotency(src: ScannedSource, span: CodeSpan): boolean {
  if (IDEMPOTENCY_IDENT_RE.test(src.code.slice(span.start, span.end))) return true;
  return quotedStrings(src.prose.slice(span.start, span.end)).some((s) => IDEMPOTENCY_STRING_RE.test(s));
}

function statementText(text: string, from: number): string {
  const semi = text.indexOf(";", from);
  return text.slice(from, semi < 0 ? Math.min(text.length, from + 600) : Math.min(semi, from + 600));
}

function identifiersIn(text: string): Set<string> {
  return new Set(text.match(BARE_IDENT_RE) ?? []);
}

function guardedBy(after: string, names: ReadonlySet<string>): boolean {
  for (const m of after.matchAll(EARLY_EXIT_IF_RE)) {
    for (const id of identifiersIn(m[1] ?? "")) if (names.has(id)) return true;
  }
  return false;
}

function withDerived(after: string, name: string): Set<string> {
  const names = new Set([name]);
  for (const m of after.matchAll(BINDING_RHS_RE)) {
    if (identifiersIn(m[2] ?? "").has(name)) names.add(m[1] ?? "");
  }
  return names;
}

function hasReadBeforeRetry(before: string): boolean {
  if (DEDUPE_CALL_RE.test(before) || DEDUPE_IF_RE.test(before)) return true;
  for (const m of before.matchAll(AWAITED_BINDING_RE)) {
    const start = (m.index ?? 0) + m[0].length;
    const statement = statementText(before, start);
    if (!READ_STATEMENT_RE.test(statement) && !quotedStrings(statement).some(isReadTarget)) continue;
    const name = m[1] ?? "";
    const after = before.slice(start + statement.length);
    if (guardedBy(after, withDerived(after, name))) return true;
  }
  return false;
}

export function retryExemption(src: ScannedSource, fns: readonly FunctionSpan[], scope: CodeSpan, write: WriteCall): RetryExemption | null {
  const host = innermostContaining(fns, scope.start);
  if (hasIdempotency(src, host ?? scope)) return "idempotency";
  const caller = innermostContaining(fns, write.index);
  const callerName = caller?.name ?? "";
  const paths = targetStrings(src, write);
  if (write.transport && (paths.some(isReadTarget) || (READ_FN_RE.test(callerName) && !WRITE_WORD_RE.test(callerName)))) return "read-over-post";
  if (paths.some((s) => UPSERT_PATH_RE.test(s)) || UPSERT_FN_RE.test(callerName)) return "upsert";
  const before = src.prose.slice(Math.max(scope.start, write.index - GUARD_WINDOW), write.index);
  if (hasReadBeforeRetry(before)) return "dedupe-guard";
  if (UNSENT_GATE_RE.test(src.prose.slice(scope.start, Math.min(scope.end, scope.start + GUARD_WINDOW * 2)))) return "unsent-only";
  return null;
}
