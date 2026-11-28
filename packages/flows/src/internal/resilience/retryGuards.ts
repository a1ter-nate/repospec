import { innermostContaining, type CodeSpan, type FunctionSpan, type ScannedSource } from "./codeScan.ts";

export interface WriteCall {
  index: number;
  token: string;
  transport: boolean;
  callOpen: number;
}

export type RetryExemption = "idempotency" | "read-over-post" | "upsert" | "dedupe-guard" | "unsent-only";

const IDEMPOTENCY_IDENT_RE = /\b(?:idempotency\w*|\w*[dD]edup\w*Key\w*|client_?[tT]oken)\b/;
const IDEMPOTENCY_STRING_RE = /idempotency|\bon\s+conflict\b|\bif\s+not\s+exists\b/i;
const QUOTED_RE = /(["'`])((?:(?!\1)[^\\\n]|\\.)*)\1/g;
const READ_PATH_RE = /[/:.]((?:get|list|search|lookup|query|find|count|batchGet)(?:[A-Z]\w*)?)(?=$|[/?:.])/;
const RPC_READ_NAME_RE = /^(?:get|list|search|lookup|query|batchGet)[A-Z]\w*$/;
const MINT_WORD_RE = /token|session|create|issue|mint|generate|new|start|open|send|submit/i;
const UPSERT_PATH_RE = /\/statuses\/|:upsert\b/i;
const UPSERT_FN_RE = /^(?:upsert|set[A-Z]\w*Status)/;
const DEDUPE_CALL_RE = /\b(?:find|get|list|fetch|load|lookup|search)\w*(?:Existing|Duplicate|Persisted|Previous)\w*\s*\(/;
const DEDUPE_IF_RE = /\bif\s*\(\s*!?\s*(?:existing|duplicate|persisted|already[A-Z]\w*)\b/;
const AWAITED_BINDING_RE = /\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*(?::[^=;\n]{0,80})?=\s*(?:await|yield\s*\*)\s/g;
const READ_STATEMENT_RE = /\.(?:get|list|find|search|lookup)\w*\s*\(|\bmethod\s*:\s*["'`]GET["'`]/;
const UNSENT_CODE_RE = /ECONNREFUSED|ENOTFOUND|EAI_AGAIN|ENETUNREACH/;
const UNSENT_FLAG_RE = /!\s*(sent|wasSent|requestSent|request)\b(?!\s*\??\.)/;
const RPC_VERB_RE = /^(?:get|list|search|lookup|query|batchGet|set|update|create|put|patch|delete|insert|add|upsert)(?=[A-Z])/;
const ID_LIKE_RE = /(?:^|[a-z])(?:Id|ID|Key|Token)$|^(?:id|key|token)$/;
const CATCH_RE = /\bcatch\s*(?:\([^()]{0,120}\))?\s*\{/g;
const CONTINUE_RE = /\bcontinue\b/g;
const GUARD_WINDOW = 3000;
const BINDING_RE = /\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*(?::[^=;\n]{0,60})?=\s*/g;
const VALUE_IDENT_RE = /(?<![\w$.])[A-Za-z_$][\w$]*(?![\w$(])(?!\s*:)/g;
const BARE_IDENT_RE = /(?<![\w$])[A-Za-z_$][\w$]*(?![\w$])/g;
const EARLY_EXIT_IF_RE = /\bif\s*\(([^;{]*)\)\s*\{?\s*(?:return|continue|break)\b/g;
const BINDING_RHS_RE = /\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=([^;]*)/g;
const NOISE_IDENTS = new Set(["await", "yield", "new", "true", "false", "null", "undefined", "this", "JSON", "String", "Number", "Object"]);
const HTTP_VERBS = new Set(["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD"]);

function quotedStrings(text: string): string[] {
  return [...text.matchAll(QUOTED_RE)].map((q) => q[2] ?? "");
}

function isReadTarget(s: string): boolean {
  const segment = READ_PATH_RE.exec(s)?.[1] ?? (RPC_READ_NAME_RE.test(s) ? s : "");
  return segment !== "" && !MINT_WORD_RE.test(segment.replace(/^(?:get|list|search|lookup|query|find|count|batchGet)/, ""));
}

function valueIdents(code: string): Set<string> {
  return new Set((code.match(VALUE_IDENT_RE) ?? []).filter((id) => !NOISE_IDENTS.has(id)));
}

function writeCallSpan(src: ScannedSource, write: WriteCall): CodeSpan | null {
  if (write.callOpen >= 0) {
    const close = src.closeOf(write.callOpen);
    return close < 0 ? null : { start: write.callOpen, end: close };
  }
  let depth = 0;
  for (let i = write.index - 1; i >= Math.max(0, write.index - 2000); i -= 1) {
    const c = src.code[i];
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

function bindingSpans(src: ScannedSource, from: number, to: number): Map<string, CodeSpan> {
  const out = new Map<string, CodeSpan>();
  for (const m of src.code.slice(from, to).matchAll(BINDING_RE)) {
    const start = from + (m.index ?? 0) + m[0].length;
    const close = "{[(".includes(src.code[start] ?? "") ? src.closeOf(start) : -1;
    const semi = src.code.indexOf(";", start);
    const end = close >= 0 ? close + 1 : semi < 0 ? Math.min(to, start + 400) : Math.min(semi, start + 400);
    out.set(m[1] ?? "", { start, end });
  }
  return out;
}

interface WriteArgs {
  spans: CodeSpan[];
  idents: Set<string>;
  strings: string[];
}

function writeArguments(src: ScannedSource, write: WriteCall): WriteArgs | null {
  const call = writeCallSpan(src, write);
  if (!call) return null;
  const idents = valueIdents(src.code.slice(call.start + 1, call.end));
  const bound = bindingSpans(src, Math.max(0, call.start - 1500), call.start);
  const spans = [call];
  for (const id of idents) {
    const span = bound.get(id);
    if (span) spans.push(span);
  }
  const strings = spans.flatMap((s) => quotedStrings(src.prose.slice(s.start, s.end + 1)));
  return { spans, idents, strings };
}

function hasIdempotency(src: ScannedSource, args: WriteArgs): boolean {
  return args.spans.some((s) => IDEMPOTENCY_IDENT_RE.test(src.code.slice(s.start, s.end))) || args.strings.some((s) => IDEMPOTENCY_STRING_RE.test(s));
}

function endOfStatement(code: string, from: number): number {
  const semi = code.indexOf(";", from);
  return semi < 0 ? Math.min(code.length, from + 600) : Math.min(semi, from + 600);
}

function identifiersIn(text: string): Set<string> {
  return new Set(text.match(BARE_IDENT_RE) ?? []);
}

function guardConditions(after: string, names: ReadonlySet<string>): string[] {
  const out: string[] = [];
  for (const m of after.matchAll(EARLY_EXIT_IF_RE)) {
    const cond = m[1] ?? "";
    for (const id of identifiersIn(cond)) {
      if (names.has(id)) {
        out.push(cond);
        break;
      }
    }
  }
  return out;
}

function withDerived(after: string, name: string): Set<string> {
  const names = new Set([name]);
  for (const m of after.matchAll(BINDING_RHS_RE)) {
    if (identifiersIn(m[2] ?? "").has(name)) names.add(m[1] ?? "");
  }
  return names;
}

function resourceKeys(strings: readonly string[]): Set<string> {
  const keys = new Set<string>();
  for (const s of strings) {
    if (s.length < 3 || HTTP_VERBS.has(s)) continue;
    keys.add(s);
    const rpc = s.replace(RPC_VERB_RE, "");
    if (rpc !== s && rpc.length >= 3) keys.add(`rpc:${rpc}`);
  }
  return keys;
}

function vendorResource(write: WriteCall): string {
  const parts = write.token.split(".");
  return write.transport || parts.length < 3 ? "" : parts.slice(0, -1).join(".");
}

function readsWriteTarget(readProse: string, args: WriteArgs, write: WriteCall): boolean {
  const resource = vendorResource(write);
  if (resource && readProse.replace(/\s+/g, "").includes(`${resource}.`)) return true;
  const writeKeys = resourceKeys(args.strings);
  for (const key of resourceKeys(quotedStrings(readProse))) if (writeKeys.has(key)) return true;
  return false;
}

function comparesCreatedValue(conditions: readonly string[], args: WriteArgs): boolean {
  const created = [...args.idents].filter((id) => ID_LIKE_RE.test(id));
  return conditions.some((c) => created.some((id) => identifiersIn(c).has(id)));
}

function hasKeyedReadBeforeRetry(src: ScannedSource, from: number, write: WriteCall, args: WriteArgs | null): boolean {
  const beforeProse = src.prose.slice(from, write.index);
  if (DEDUPE_CALL_RE.test(beforeProse) || DEDUPE_IF_RE.test(beforeProse)) return true;
  if (!args) return false;
  for (const m of src.code.slice(from, write.index).matchAll(AWAITED_BINDING_RE)) {
    const start = from + (m.index ?? 0) + m[0].length;
    const end = endOfStatement(src.code, start);
    const readProse = src.prose.slice(start, end);
    if (!READ_STATEMENT_RE.test(readProse) && !quotedStrings(readProse).some(isReadTarget)) continue;
    const after = src.prose.slice(end, write.index);
    const conditions = guardConditions(after, withDerived(after, m[1] ?? ""));
    if (conditions.length === 0) continue;
    if (readsWriteTarget(readProse, args, write) || comparesCreatedValue(conditions, args)) return true;
  }
  return false;
}

function catchBlocks(src: ScannedSource, scope: CodeSpan): CodeSpan[] {
  const blocks: CodeSpan[] = [];
  for (const m of src.code.slice(scope.start, scope.end).matchAll(CATCH_RE)) {
    const open = scope.start + (m.index ?? 0) + m[0].length - 1;
    const close = src.closeOf(open);
    if (close > open) blocks.push({ start: open, end: close });
  }
  return blocks;
}

function unsentGate(src: ScannedSource, scope: CodeSpan, write: WriteCall, block: CodeSpan): boolean {
  const body = src.prose.slice(block.start, block.end);
  if (UNSENT_CODE_RE.test(body)) return true;
  const flag = UNSENT_FLAG_RE.exec(src.code.slice(block.start, block.end))?.[1];
  if (!flag) return false;
  return identifiersIn(src.code.slice(scope.start, write.index)).has(flag);
}

function onlyRetriesUnsent(src: ScannedSource, scope: CodeSpan, write: WriteCall): boolean {
  const blocks = catchBlocks(src, scope);
  if (blocks.length === 0) return false;
  const gated = blocks.every((b) => unsentGate(src, scope, write, b) && /\bthrow\b/.test(src.code.slice(b.start, b.end)));
  if (!gated) return false;
  for (const m of src.code.slice(write.index, scope.end).matchAll(CONTINUE_RE)) {
    const at = write.index + (m.index ?? 0);
    if (!blocks.some((b) => b.start <= at && at <= b.end)) return false;
  }
  return true;
}

export function retryExemption(src: ScannedSource, fns: readonly FunctionSpan[], scope: CodeSpan, write: WriteCall): RetryExemption | null {
  const args = writeArguments(src, write);
  if (args && hasIdempotency(src, args)) return "idempotency";
  const callerName = innermostContaining(fns, write.index)?.name ?? "";
  const paths = (args?.strings ?? []).filter((s) => s.includes("/") || s.startsWith(":") || RPC_READ_NAME_RE.test(s));
  if (write.transport && paths.some(isReadTarget)) return "read-over-post";
  if (write.transport && (paths.some((s) => UPSERT_PATH_RE.test(s)) || UPSERT_FN_RE.test(callerName))) return "upsert";
  if (hasKeyedReadBeforeRetry(src, Math.max(scope.start, write.index - GUARD_WINDOW), write, args)) return "dedupe-guard";
  if (onlyRetriesUnsent(src, scope, write)) return "unsent-only";
  return null;
}
