import { scanSource, type ScannedSource } from "./codeScan.ts";

export interface ClientBinding {
  name: string;
  pkg: string;
  kind: "service" | "transport";
}

export interface ModuleExports {
  clients: Map<string, ClientBinding>;
  factories: Map<string, ClientBinding>;
}

type DirectBindings = (src: ScannedSource) => Map<string, ClientBinding>;

const EXPORT_DECL_RE = /\bexport\s+(default\s+)?(?:async\s+)?(?:const|let|var|function\s*\*?|class)\s+([A-Za-z_$][\w$]*)/g;
const EXPORT_LIST_RE = /\bexport\s*\{([^}]{0,600})\}/g;
const EXPORT_DEFAULT_NAME_RE = /\bexport\s+default\s+([A-Za-z_$][\w$]*)\s*;?\s*$/gm;
const IDENT_RE = /^[A-Za-z_$][\w$]*$/;
const DECL_RE = /\b(?:function\s*\*?|const|let|var|class)\s+([A-Za-z_$][\w$]*)/g;
const WORD_RE = /(?<![\w$.])[A-Za-z_$][\w$]*(?![\w$])/g;

function exportedLocals(code: string): Map<string, string> {
  const out = new Map<string, string>();
  for (const m of code.matchAll(EXPORT_DECL_RE)) out.set(m[1] ? "default" : (m[2] ?? ""), m[2] ?? "");
  for (const m of code.matchAll(EXPORT_LIST_RE)) {
    for (const part of (m[1] ?? "").split(",")) {
      const [local = "", exported = local] = part.trim().split(/\s+as\s+/).map((s) => s.trim());
      if (IDENT_RE.test(local) && IDENT_RE.test(exported)) out.set(exported, local);
    }
  }
  for (const m of code.matchAll(EXPORT_DEFAULT_NAME_RE)) out.set("default", m[1] ?? "");
  return out;
}

function declarationSites(code: string): Map<string, number> {
  const out = new Map<string, number>();
  for (const m of code.matchAll(DECL_RE)) if (!out.has(m[1] ?? "")) out.set(m[1] ?? "", m.index ?? 0);
  return out;
}

function declarationBody(src: ScannedSource, at: number | undefined): string {
  if (at === undefined) return "";
  const open = src.code.indexOf("{", at);
  const close = open < 0 || open - at > 300 ? -1 : src.closeOf(open);
  return close < 0 ? src.code.slice(at, at + 400) : src.code.slice(at, close + 1);
}

function referencedClient(body: string, clients: Map<string, ClientBinding>): ClientBinding | undefined {
  for (const word of body.match(WORD_RE) ?? []) {
    const hit = clients.get(word);
    if (hit) return hit;
  }
  return undefined;
}

export function moduleExports(text: string, direct: DirectBindings): ModuleExports {
  const src = scanSource("module.ts", text);
  const local = direct(src);
  const clients = new Map<string, ClientBinding>();
  const factories = new Map<string, ClientBinding>();
  if (local.size === 0) return { clients, factories };
  const sites = declarationSites(src.code);
  for (const [exported, name] of exportedLocals(src.code)) {
    const own = local.get(name);
    if (own) {
      clients.set(exported, own);
      continue;
    }
    const via = referencedClient(declarationBody(src, sites.get(name)), local);
    if (via) factories.set(exported, via);
  }
  return { clients, factories };
}
