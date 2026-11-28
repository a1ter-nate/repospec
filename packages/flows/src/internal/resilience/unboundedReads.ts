import type { FlowHazard } from "../types.ts";
import type { ScannedSource } from "./codeScan.ts";

const BOUND_RE = /\b(?:limit|take|first|last|pageSize|page_size|maxResults|max_results|per_page|perPage|cursor|nextToken|next_token|offset|skip|top|startAfter|startAt|endBefore|limitToLast|count)\b|\bslice\s*\(/i;
const STORAGE_REF_ARG_RE = /^\s*(?:ref\s*\(|[\w$]*(?:storageRef|StorageRef|folderRef|FolderRef|dirRef|DirRef)\b|[\w$]*\.ref\s*\()/;
const LIST_CALL_RE = /(?<![\w$])(findMany|fetch_all|listAll|getAll)\s*\(/g;
const SELECT_ALL_RE = /\bSELECT\s+\*\s+FROM\s+[A-Za-z0-9_."]+/gi;
const COLLECTION_HEAD_RE = /(?:\.collection|\.collectionGroup|(?<![\w$.])collectionGroup)\s*\(/g;
const GET_DOCS_RE = /(?<![\w$.])getDocs\s*\(/g;
const FILTER_SEGMENT_RE = /^(?:doc|where|findNearest)$/;
const REF_NAME_RE = /^(?:ref|[\w$]*Ref)$/;
const MAINTENANCE_SCRIPT_RE = /^(?:(?:packages|apps|services|libs)\/[^/]+\/)?scripts\//;
const CHAIN_SEGMENT_RE = /^\s*\??\.\s*([A-Za-z_$][\w$]*)\s*(?=\()/;

interface Unbounded {
  index: number;
  token: string;
}

function hazard(relFile: string, src: ScannedSource, hit: Unbounded): FlowHazard {
  return {
    kind: "unbounded_pagination",
    severity: "warn",
    file: relFile,
    line: src.lineOf(hit.index),
    subject: `${relFile}: ${hit.token}`,
    summary: `Fetches all records via "${hit.token}" without a LIMIT, cursor, or page size — this can slow down or run out of memory as data grows.`,
    stepIndexes: [],
  };
}

function listCalls(src: ScannedSource): Unbounded[] {
  const hits: Unbounded[] = [];
  for (const m of src.code.matchAll(LIST_CALL_RE)) {
    const name = m[1] ?? "";
    const open = (m.index ?? 0) + m[0].length - 1;
    const close = src.closeOf(open);
    if (close < 0) continue;
    const args = src.code.slice(open + 1, close);
    const storageList = name === "listAll" && STORAGE_REF_ARG_RE.test(args);
    if ((name === "getAll" || name === "listAll") && args.trim() !== "" && !storageList) continue;
    if (BOUND_RE.test(args)) continue;
    hits.push({ index: m.index ?? 0, token: storageList ? "listAll(storage ref)" : name });
  }
  return hits;
}

function stringEnd(text: string, from: number): number {
  let open = from - 1;
  while (open >= 0 && !"\"'`".includes(text[open] ?? "") && from - open < 400) open -= 1;
  const quote = text[open];
  if (!quote || !"\"'`".includes(quote)) return text.length;
  const close = text.indexOf(quote, from);
  return close < 0 ? text.length : close;
}

function selectAll(src: ScannedSource): Unbounded[] {
  const hits: Unbounded[] = [];
  for (const m of src.prose.matchAll(SELECT_ALL_RE)) {
    const at = m.index ?? 0;
    const statement = src.prose.slice(at, stringEnd(src.prose, at));
    if (/\b(?:LIMIT|TOP|FETCH\s+FIRST|WHERE)\b/i.test(statement)) continue;
    hits.push({ index: at, token: m[0].replace(/\s+/g, " ") });
  }
  return hits;
}

function chainSegments(src: ScannedSource, open: number): { names: string[]; lastClose: number } {
  const names: string[] = [];
  let close = src.closeOf(open);
  while (close > 0) {
    const seg = CHAIN_SEGMENT_RE.exec(src.code.slice(close + 1, close + 200));
    if (!seg) break;
    names.push(seg[1] ?? "");
    close = src.closeOf(close + 1 + seg[0].length);
  }
  return { names, lastClose: close };
}

function isDocumentReceiver(src: ScannedSource, at: number): boolean {
  const code = src.code;
  let i = at - 1;
  while (i >= 0 && /\s/.test(code[i] ?? "")) i -= 1;
  if (code[i] !== ")") {
    let j = i;
    while (j >= 0 && /[\w$]/.test(code[j] ?? "")) j -= 1;
    return REF_NAME_RE.test(code.slice(j + 1, i + 1));
  }
  let depth = 0;
  for (let k = i; k >= Math.max(0, i - 2000); k -= 1) {
    if (code[k] === ")") depth += 1;
    else if (code[k] === "(" && --depth === 0) return /\.doc\s*$/.test(code.slice(Math.max(0, k - 20), k));
  }
  return false;
}

function collectionGets(relFile: string, src: ScannedSource): Unbounded[] {
  const hits: Unbounded[] = [];
  if (MAINTENANCE_SCRIPT_RE.test(relFile)) return hits;
  for (const m of src.code.matchAll(COLLECTION_HEAD_RE)) {
    const open = (m.index ?? 0) + m[0].length - 1;
    const { names } = chainSegments(src, open);
    if (names[names.length - 1] !== "get") continue;
    const path = names.slice(0, -1);
    if (path.some((n) => FILTER_SEGMENT_RE.test(n) || BOUND_RE.test(n))) continue;
    if (isDocumentReceiver(src, m.index ?? 0)) continue;
    hits.push({ index: m.index ?? 0, token: `${m[0].replace(/[\s(]+$/, "").replace(/^\./, "")}(…).get()` });
  }
  for (const m of src.code.matchAll(GET_DOCS_RE)) {
    const open = (m.index ?? 0) + m[0].length - 1;
    const close = src.closeOf(open);
    if (close < 0) continue;
    const args = src.code.slice(open + 1, close);
    if (!/^\s*collection(?:Group)?\s*\(/.test(args) || /\b(?:where|doc)\s*\(/.test(args) || BOUND_RE.test(args)) continue;
    hits.push({ index: m.index ?? 0, token: "getDocs(collection(…))" });
  }
  return hits;
}

export function detectUnboundedReads(relFile: string, src: ScannedSource): FlowHazard[] {
  return [...listCalls(src), ...selectAll(src), ...collectionGets(relFile, src)]
    .sort((a, b) => a.index - b.index)
    .map((hit) => hazard(relFile, src, hit));
}
