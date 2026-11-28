export interface MaskedSource {
  code: string;
  prose: string;
}

interface MaskState {
  text: string;
  out: string[];
  prose: string[];
  rustLike: boolean;
  templateDepth: number[];
  braceDepth: number;
}

const REGEX_LEAD_CHARS = new Set(["(", ",", "=", ":", "[", "!", "&", "|", "?", "{", "}", ";", "+", "-", "*", "%", "~", "^"]);
const REGEX_LEAD_WORDS = new Set(["return", "typeof", "case"]);
const REGEX_SCAN_CAP = 400;

function blank(out: string[], from: number, to: number): void {
  for (let k = from; k < to && k < out.length; k += 1) {
    if (out[k] !== "\n") out[k] = " ";
  }
}

function regexLiteralAllowed(out: readonly string[], i: number): boolean {
  let p = i - 1;
  while (p >= 0 && /\s/.test(out[p] ?? "")) p -= 1;
  const ch = out[p] ?? "";
  if (ch === "" || REGEX_LEAD_CHARS.has(ch)) return true;
  let w = p;
  while (w >= 0 && /[A-Za-z_$]/.test(out[w] ?? "")) w -= 1;
  return REGEX_LEAD_WORDS.has(out.slice(w + 1, p + 1).join(""));
}

function skipQuoted(text: string, start: number, quote: string): number {
  let i = start + 1;
  while (i < text.length) {
    const c = text[i];
    if (c === "\\") i += 2;
    else if (c === quote || c === "\n") return i;
    else i += 1;
  }
  return text.length - 1;
}

function rustCharLiteralEnd(text: string, i: number): number {
  if (text[i + 1] === "\\") {
    const end = text.indexOf("'", i + 2);
    return end > 0 && end - i <= 10 ? end : -1;
  }
  return text[i + 2] === "'" ? i + 2 : -1;
}

function maskComment(st: MaskState, i: number): number {
  const next = st.text[i + 1];
  if (next !== "/" && next !== "*") return -1;
  const end = next === "/" ? st.text.indexOf("\n", i) : st.text.indexOf("*/", i + 2);
  const stop = end < 0 ? st.text.length : next === "/" ? end : end + 2;
  blank(st.out, i, stop);
  blank(st.prose, i, stop);
  return stop;
}

function maskQuoted(st: MaskState, i: number, quote: string): number {
  if (quote === "'" && st.rustLike) {
    const end = rustCharLiteralEnd(st.text, i);
    if (end > 0) blank(st.out, i + 1, end);
    return end > 0 ? end + 1 : i + 1;
  }
  const end = skipQuoted(st.text, i, quote);
  blank(st.out, i + 1, end);
  return end + 1;
}

function maskTemplateRun(st: MaskState, i: number): number {
  const text = st.text;
  let j = i + 1;
  while (j < text.length && text[j] !== "`") {
    if (text[j] === "\\") j += 2;
    else if (text[j] === "$" && text[j + 1] === "{") break;
    else j += 1;
  }
  blank(st.out, i + 1, j);
  if (text[j] !== "$") return j + 1;
  st.templateDepth.push(st.braceDepth);
  return j + 2;
}

function maskRegexLiteral(st: MaskState, i: number): number {
  const text = st.text;
  const cap = Math.min(text.length, i + REGEX_SCAN_CAP);
  let inClass = false;
  for (let j = i + 1; j < cap && text[j] !== "\n"; j += 1) {
    const c = text[j];
    if (c === "\\") j += 1;
    else if (c === "[") inClass = true;
    else if (c === "]") inClass = false;
    else if (c === "/" && !inClass) {
      blank(st.out, i + 1, j);
      return j + 1;
    }
  }
  return -1;
}

function resumesTemplate(st: MaskState): boolean {
  const top = st.templateDepth[st.templateDepth.length - 1];
  return top !== undefined && top === st.braceDepth;
}

function step(st: MaskState, i: number): number {
  const c = st.text[i] ?? "";
  if (c === "/") {
    const afterComment = maskComment(st, i);
    if (afterComment >= 0) return afterComment;
    const afterRegex = !st.rustLike && regexLiteralAllowed(st.out, i) ? maskRegexLiteral(st, i) : -1;
    if (afterRegex >= 0) return afterRegex;
  }
  if (c === "\"" || c === "'") return maskQuoted(st, i, c);
  if (c === "`" && !st.rustLike) return maskTemplateRun(st, i);
  if (c === "}" && resumesTemplate(st)) {
    st.templateDepth.pop();
    return maskTemplateRun(st, i);
  }
  if (c === "{") st.braceDepth += 1;
  else if (c === "}") st.braceDepth -= 1;
  return i + 1;
}

export function maskSourceCode(text: string, rustLike: boolean): MaskedSource {
  const st: MaskState = { text, out: text.split(""), prose: text.split(""), rustLike, templateDepth: [], braceDepth: 0 };
  let i = 0;
  while (i < text.length) i = step(st, i);
  return { code: st.out.join(""), prose: st.prose.join("") };
}
