import fs from "node:fs";
import path from "node:path";

export type ModuleReader = (spec: string) => string | null;

const EXTENSIONS = [".ts", ".tsx", ".mts", ".js", ".mjs", "/index.ts", "/index.tsx", "/index.js"];
const ALIAS_RE = /^(?:@|~|#)\//;
const MAX_MODULE_BYTES = 300_000;

function readFirst(base: string, shared: Map<string, string | null>): string | null {
  const candidates = /\.[cm]?[jt]sx?$/.test(base) ? [base, base.replace(/\.js$/, ".ts")] : EXTENSIONS.map((ext) => base + ext);
  for (const file of candidates) {
    const text = readFile(file, shared);
    if (text !== null) return text;
  }
  return null;
}

function readFile(file: string, shared: Map<string, string | null>): string | null {
  const cached = shared.get(file);
  if (cached !== undefined) return cached;
  let text: string | null = null;
  try {
    const stat = fs.statSync(file);
    if (stat.isFile() && stat.size <= MAX_MODULE_BYTES) text = fs.readFileSync(file, "utf8");
  } catch {
    text = null;
  }
  shared.set(file, text);
  return text;
}

function aliasBases(repoDir: string, fromDir: string, rest: string): string[] {
  const bases: string[] = [];
  let dir = fromDir;
  while (dir.startsWith(repoDir)) {
    bases.push(path.join(dir, "src", rest), path.join(dir, rest));
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return bases;
}

export function localModuleReader(repoDir: string, relFile: string, shared: Map<string, string | null> = new Map()): ModuleReader {
  const fromDir = path.dirname(path.join(repoDir, relFile));
  const cache = new Map<string, string | null>();
  return (spec) => {
    const cached = cache.get(spec);
    if (cached !== undefined) return cached;
    let text: string | null = null;
    if (spec.startsWith(".")) text = readFirst(path.resolve(fromDir, spec), shared);
    else if (ALIAS_RE.test(spec)) {
      const rest = spec.replace(ALIAS_RE, "");
      for (const base of aliasBases(repoDir, fromDir, rest)) {
        text = readFirst(base, shared);
        if (text !== null) break;
      }
    }
    cache.set(spec, text);
    return text;
  };
}
