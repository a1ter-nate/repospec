import { classifyExternalPackage } from "@repospec/plugin";
import type { ScannedSource } from "./codeScan.ts";
import { moduleExports, type ModuleExports } from "./localClients.ts";
import type { ModuleReader } from "./moduleResolver.ts";

export interface VendorReceiver {
  name: string;
  pkg: string;
  kind: "service" | "transport";
}

interface ImportBinding {
  local: string;
  imported: string;
  spec: string;
}

const IMPORT_FROM_RE = /\bimport\s+(?:type\s+)?([\w$*{},\s]{1,400}?)\s+from\s*(["'])([^"'\n]{1,200})\2/g;
const REQUIRE_RE = /\b(?:const|let|var)\s+(\{[^}]{0,400}\}|[A-Za-z_$][\w$]*)\s*=\s*require\s*\(\s*(["'])([^"'\n]{1,200})\2\s*\)/g;
const IDENT_RE = /^[A-Za-z_$][\w$]*$/;
const CANONICAL_NAME_RE = /^[a-z]+$/;
const CTOR_RE = /(?:\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)|\bthis\.([A-Za-z_$][\w$]*)|\b(?:private|public|protected|readonly)\s+(?:readonly\s+)?([A-Za-z_$][\w$]*))\s*(?::[^=;\n]{0,80})?=\s*(?:await\s+)?(?:new\s+)?([A-Za-z_$][\w$]*)(?:\.[\w$]+)*\s*\(/g;
const TYPED_RE = /(?<![\w$.])(?:(private|public|protected|readonly)\s+(?:readonly\s+)?)?([A-Za-z_$][\w$]*)\s*\??:\s*([A-Za-z_$][\w$]*)(?![\w$])/g;
const UNTYPED_FIELD_RE = /\b(?:private|public|protected|readonly)\s+(?:readonly\s+)?([A-Za-z_$][\w$]*)\s*(?=[,)=])/g;
const CALL_CHAIN_RE = /(?<![\w$.]|\?\.)(?<!\bnew\s)((?:this\.)?[A-Za-z_$][\w$]*)((?:\s*\??\.\s*[A-Za-z_$][\w$]*)*)\s*\(/g;

function clauseBindings(clause: string, spec: string): ImportBinding[] {
  const out: ImportBinding[] = [];
  const braced = /\{([^}]*)\}/.exec(clause);
  for (const part of (braced?.[1] ?? "").split(",")) {
    const [imported = "", local = imported] = part.replace(/^\s*type\s+/, "").trim().split(/\s+as\s+/).map((x) => x.trim());
    if (IDENT_RE.test(local)) out.push({ local, imported, spec });
  }
  for (const part of clause.replace(/\{[^}]*\}/, "").split(",")) {
    const star = /^\s*\*\s*as\s+/.test(part);
    const local = part.replace(/^\s*\*\s*as\s+/, "").trim();
    if (IDENT_RE.test(local)) out.push({ local, imported: star ? "*" : "default", spec });
  }
  return out;
}

function importBindings(prose: string): ImportBinding[] {
  const out: ImportBinding[] = [];
  for (const m of prose.matchAll(IMPORT_FROM_RE)) out.push(...clauseBindings(m[1] ?? "", m[3] ?? ""));
  for (const m of prose.matchAll(REQUIRE_RE)) out.push(...clauseBindings(m[1] ?? "", m[3] ?? ""));
  return out;
}

function packageRootOf(spec: string): string {
  if (spec.startsWith(".") || spec.startsWith("/") || /^[@~#]\//.test(spec)) return "";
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

function canonicalClient(name: string): VendorReceiver | undefined {
  if (!CANONICAL_NAME_RE.test(name)) return undefined;
  const kind = classify(name);
  return kind ? { name, pkg: name, kind } : undefined;
}

function bindAll(found: Map<string, VendorReceiver>, imported: ReadonlyMap<string, VendorReceiver>, src: ScannedSource): void {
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
  for (const m of src.code.matchAll(UNTYPED_FIELD_RE)) bind(`this.${m[1] ?? ""}`, canonicalClient(m[1] ?? ""));
}

function packageImports(bindings: readonly ImportBinding[]): Map<string, VendorReceiver> {
  const found = new Map<string, VendorReceiver>();
  for (const b of bindings) {
    const kind = classify(b.spec);
    if (kind && !found.has(b.local)) found.set(b.local, { name: b.local, pkg: b.spec, kind });
  }
  return found;
}

export function directReceivers(src: ScannedSource): Map<string, VendorReceiver> {
  const imported = packageImports(importBindings(src.prose));
  const found = new Map(imported);
  bindAll(found, imported, src);
  return found;
}

function loadModule(cache: Map<string, ModuleExports | null>, spec: string, readModule: ModuleReader | undefined): ModuleExports | null {
  const cached = cache.get(spec);
  if (cached !== undefined) return cached;
  const text = readModule?.(spec) ?? null;
  const mod = text === null ? null : moduleExports(text, directReceivers);
  cache.set(spec, mod);
  return mod;
}

function localModuleBindings(bindings: readonly ImportBinding[], readModule: ModuleReader | undefined): Map<string, VendorReceiver> {
  const out = new Map<string, VendorReceiver>();
  const cache = new Map<string, ModuleExports | null>();
  for (const b of bindings) {
    if (packageRootOf(b.spec) !== "" || b.imported === "*") continue;
    const mod = loadModule(cache, b.spec, readModule);
    const hit = mod ? (mod.clients.get(b.imported) ?? mod.factories.get(b.imported)) : canonicalClient(b.local);
    if (hit) out.set(b.local, { name: b.local, pkg: hit.pkg, kind: hit.kind });
  }
  return out;
}

export function vendorReceivers(src: ScannedSource, readModule?: ModuleReader): VendorReceiver[] {
  const bindings = importBindings(src.prose);
  const imported = packageImports(bindings);
  for (const [name, r] of localModuleBindings(bindings, readModule)) if (!imported.has(name)) imported.set(name, r);
  const found = new Map(imported);
  bindAll(found, imported, src);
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
