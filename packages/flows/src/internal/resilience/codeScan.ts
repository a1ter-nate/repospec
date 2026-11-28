import { maskSource } from "./sourceMask.ts";

export interface ScannedSource {
  readonly raw: string;
  readonly code: string;
  readonly prose: string;
  lineOf(idx: number): number;
  closeOf(openIdx: number): number;
}

const OPEN_TO_CLOSE: Readonly<Record<string, string>> = { "(": ")", "{": "}", "[": "]" };

function buildLineStarts(text: string): number[] {
  const starts = [0];
  for (let i = 0; i < text.length; i += 1) {
    if (text.charCodeAt(i) === 10) starts.push(i + 1);
  }
  return starts;
}

function matchBrackets(code: string): Int32Array {
  const matches = new Int32Array(code.length).fill(-1);
  const stacks: Record<string, number[]> = { "(": [], "{": [], "[": [] };
  const closers: Record<string, string> = { ")": "(", "}": "{", "]": "[" };
  for (let i = 0; i < code.length; i += 1) {
    const c = code[i] ?? "";
    const stack = stacks[c];
    if (stack) {
      stack.push(i);
      continue;
    }
    const opener = closers[c];
    if (!opener) continue;
    const open = stacks[opener]?.pop();
    if (open !== undefined) matches[open] = i;
  }
  return matches;
}

export function scanSource(relFile: string, text: string): ScannedSource {
  const { code, prose } = maskSource(text, /\.rs$/i.test(relFile));
  const starts = buildLineStarts(text);
  const matches = matchBrackets(code);
  return {
    raw: text,
    code,
    prose,
    lineOf(idx: number): number {
      let lo = 0;
      let hi = starts.length - 1;
      while (lo < hi) {
        const mid = (lo + hi + 1) >> 1;
        if ((starts[mid] ?? 0) <= idx) lo = mid;
        else hi = mid - 1;
      }
      return lo + 1;
    },
    closeOf(openIdx: number): number {
      return OPEN_TO_CLOSE[code[openIdx] ?? ""] ? (matches[openIdx] ?? -1) : -1;
    },
  };
}

export interface CodeSpan {
  start: number;
  end: number;
}

const FUNCTION_HEAD_RE = /\b(?:async\s+)?function\s*\*?\s*([A-Za-z_$][\w$]*)?\s*\(|([A-Za-z_$][\w$]*)\s*[:=]\s*(?:async\s+)?(?:function\b[^(]*)?\(|\b([A-Za-z_$][\w$]*)\s*\([^()]*\)\s*(?::[^{;=]*)?\{|\bfn\s+([A-Za-z_]\w*)/g;

export interface FunctionSpan extends CodeSpan {
  name: string;
}

function bodyOpenAfterHead(src: ScannedSource, headEnd: number, rustFn: boolean): number {
  const code = src.code;
  if (code[headEnd] === "{") return headEnd;
  if (rustFn) {
    const open = code.indexOf("{", headEnd);
    const semi = code.indexOf(";", headEnd);
    return open >= 0 && (semi < 0 || open < semi) ? open : -1;
  }
  const paramsClose = src.closeOf(headEnd);
  if (paramsClose < 0) return -1;
  const tail = /^\s*(?::\s*[^{;=]{0,200}?)?(?:=>\s*)?\{/.exec(code.slice(paramsClose + 1, paramsClose + 260));
  return tail ? paramsClose + tail[0].length : -1;
}

export function functionSpans(src: ScannedSource): FunctionSpan[] {
  const spans: FunctionSpan[] = [];
  const keywords = new Set(["if", "for", "while", "switch", "catch", "return", "await", "typeof", "new"]);
  for (const m of src.code.matchAll(FUNCTION_HEAD_RE)) {
    const name = m[1] ?? m[2] ?? m[3] ?? m[4] ?? "";
    if (keywords.has(name)) continue;
    const at = m.index ?? 0;
    const headEnd = at + m[0].length - 1;
    const bodyOpen = bodyOpenAfterHead(src, headEnd, m[4] !== undefined);
    if (bodyOpen < 0) continue;
    const close = src.closeOf(bodyOpen);
    if (close < 0) continue;
    spans.push({ name, start: at, end: close });
  }
  return spans;
}

export function innermostContaining<T extends CodeSpan>(spans: readonly T[], idx: number): T | undefined {
  let best: T | undefined;
  for (const s of spans) {
    if (s.start <= idx && idx <= s.end && (!best || s.end - s.start < best.end - best.start)) best = s;
  }
  return best;
}
