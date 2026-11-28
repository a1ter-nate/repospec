import { classifyExternalPackage } from "@repospec/plugin";
import type { ScannedSource } from "./codeScan.ts";

export interface VendorReceiver {
  name: string;
  pkg: string;
  kind: "service" | "transport";
}

const IMPORT_FROM_RE = /\bimport\s+(?:type\s+)?([\w$*{},\s]{1,400}?)\s+from\s*(["'])([^"'\n]{1,200})\2/g;
const REQUIRE_RE = /\b(?:const|let|var)\s+(\{[^}]{0,400}\}|[A-Za-z_$][\w$]*)\s*=\s*require\s*\(\s*(["'])([^"'\n]{1,200})\2\s*\)/g;
const IDENT_RE = /^[A-Za-z_$][\w$]*$/;

function importedNames(clause: string): string[] {
  const names: string[] = [];
  const braced = /\{([^}]*)\}/.exec(clause);
  if (braced) {
    for (const part of (braced[1] ?? "").split(",")) {
      const alias = part.replace(/^\s*type\s+/, "").split(/\s+as\s+/).pop()?.trim() ?? "";
      if (IDENT_RE.test(alias)) names.push(alias);
    }
  }
  const rest = clause.replace(/\{[^}]*\}/, "");
  for (const part of rest.split(",")) {
    const name = part.replace(/^\s*\*\s*as\s+/, "").trim();
    if (IDENT_RE.test(name)) names.push(name);
  }
  return names;
}

function packageRootOf(spec: string): string {
  if (spec.startsWith(".") || spec.startsWith("/")) return "";
  const parts = spec.split("/");
  return spec.startsWith("@") ? parts.slice(0, 2).join("/") : (parts[0] ?? "");
}

function classify(spec: string): VendorReceiver["kind"] | null {
  const root = packageRootOf(spec);
  if (!root) return null;
  const info = classifyExternalPackage(spec) ?? classifyExternalPackage(root);
  if (!info || info.kind === "observability") return null;
  return info.kind;
}

const CTOR_RE = /(?:\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)|\bthis\.([A-Za-z_$][\w$]*)|\b(?:private|public|protected|readonly)\s+(?:readonly\s+)?([A-Za-z_$][\w$]*))\s*(?::[^=;\n]{0,80})?=\s*(?:new\s+)?([A-Za-z_$][\w$]*)(?:\.[\w$]+)*\s*\(/g;
const TYPED_RE = /(?<![\w$.])(?:(private|public|protected|readonly)\s+(?:readonly\s+)?)?([A-Za-z_$][\w$]*)\s*\??:\s*([A-Za-z_$][\w$]*)(?![\w$])/g;
const CALL_CHAIN_RE = /(?<![\w$.]|\?\.)(?<!\bnew\s)((?:this\.)?[A-Za-z_$][\w$]*)((?:\s*\??\.\s*[A-Za-z_$][\w$]*)*)\s*\(/g;

function importedReceivers(raw: string): Map<string, VendorReceiver> {
  const found = new Map<string, VendorReceiver>();
  for (const re of [IMPORT_FROM_RE, REQUIRE_RE]) {
    for (const m of raw.matchAll(re)) {
      const pkg = m[3] ?? "";
      const kind = classify(pkg);
      if (!kind) continue;
      for (const name of importedNames(m[1] ?? "")) if (!found.has(name)) found.set(name, { name, pkg, kind });
    }
  }
  return found;
}

export function vendorReceivers(src: ScannedSource): VendorReceiver[] {
  const imported = importedReceivers(src.prose);
  const found = new Map(imported);
  const bind = (name: string, from: VendorReceiver | undefined): void => {
    if (from && !found.has(name)) found.set(name, { name, pkg: from.pkg, kind: from.kind });
  };
  for (const m of src.code.matchAll(CTOR_RE)) {
    const local = m[1] ?? m[2] ?? m[3];
    if (local) bind(m[1] ? local : `this.${local}`, imported.get(m[4] ?? ""));
  }
  for (const m of src.code.matchAll(TYPED_RE)) {
    const name = m[2] ?? "";
    const from = imported.get(m[3] ?? "");
    if (!m[1]) bind(name, from);
    bind(`this.${name}`, from);
  }
  return Array.from(found.values());
}

export interface ReceiverCall {
  receiver: VendorReceiver;
  index: number;
  token: string;
}

export function receiverCallsIn(src: ScannedSource, receivers: readonly VendorReceiver[], start: number, end: number): ReceiverCall[] {
  const calls: ReceiverCall[] = [];
  if (receivers.length === 0) return calls;
  const byName = new Map(receivers.map((r) => [r.name, r]));
  for (const m of src.code.slice(start, end).matchAll(CALL_CHAIN_RE)) {
    const receiver = byName.get(m[1] ?? "");
    if (!receiver) continue;
    const chain = (m[2] ?? "").replace(/\s+/g, "");
    if (receiver.kind === "service" && !chain.includes(".")) continue;
    calls.push({ receiver, index: start + (m.index ?? 0), token: `${receiver.name}${chain}` });
  }
  return calls;
}
