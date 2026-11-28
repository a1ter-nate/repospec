import fs from "node:fs";
import path from "node:path";

const IMPORT_RE = /\bimport\s+(?:type\s+)?([^;]*?)\s+from\s+["']([^"']+)["']/g;
const REQUIRE_RE = /\b(?:const|let|var)\s+([^=;]+?)\s*=\s*require\(\s*["']([^"']+)["']\s*\)/g;
const LOCAL_SPEC_RE = /^(?:\.|\/|~|#|@\/|node:)/;

export type InternalSpecifier = (spec: string) => boolean;

function boundNames(clause: string): string[] {
  const names: string[] = [];
  for (const raw of clause.replace(/[{}]/g, ",").split(",")) {
    const part = raw
      .trim()
      .replace(/^type\s+/, "")
      .replace(/^\*\s+as\s+/, "");
    if (!part) continue;
    const renamed = part.match(/(?:\bas\s+|:\s*)([A-Za-z_$][\w$]*)$/);
    const name = renamed?.[1] ?? part.match(/^([A-Za-z_$][\w$]*)/)?.[1];
    if (name) names.push(name);
  }
  return names;
}

export function leakedTypeSource(
  text: string,
  leakedType: string,
  isInternal: InternalSpecifier = () => false,
): string | null {
  const root = leakedType.split(/\.|::/)[0] ?? leakedType;
  for (const re of [IMPORT_RE, REQUIRE_RE]) {
    re.lastIndex = 0;
    for (let m = re.exec(text); m !== null; m = re.exec(text)) {
      const spec = m[2] ?? "";
      if (!boundNames(m[1] ?? "").includes(root)) continue;
      return LOCAL_SPEC_RE.test(spec) || isInternal(spec) ? null : spec;
    }
  }
  return null;
}

const MAX_EXTENDS_DEPTH = 5;
const CODE_FILE_RE = /\.[cm]?[jt]sx?$/;

type TsconfigShape = {
  extends?: unknown;
  compilerOptions?: { paths?: Record<string, unknown>; baseUrl?: unknown };
};

type ResolvedOptions = { pathKeys: string[]; baseUrlDir: string | null };

function scanJsonc(
  text: string,
  onChar: (out: string[], text: string, i: number) => number,
): string {
  const out: string[] = [];
  let i = 0;
  while (i < text.length) {
    const ch = text[i] ?? "";
    if (ch === '"') {
      let j = i + 1;
      while (j < text.length && text[j] !== '"') j += text[j] === "\\" ? 2 : 1;
      out.push(text.slice(i, j + 1));
      i = j + 1;
      continue;
    }
    i = onChar(out, text, i);
  }
  return out.join("");
}

export function stripJsonc(text: string): string {
  const noComments = scanJsonc(text, (out, src, i) => {
    if (src.startsWith("//", i)) {
      const end = src.indexOf("\n", i);
      return end === -1 ? src.length : end;
    }
    if (src.startsWith("/*", i)) {
      const end = src.indexOf("*/", i + 2);
      out.push(" ");
      return end === -1 ? src.length : end + 2;
    }
    out.push(src[i] ?? "");
    return i + 1;
  });
  return scanJsonc(noComments, (out, src, i) => {
    if (src[i] === "," && /^\s*[}\]]/.test(src.slice(i + 1))) return i + 1;
    out.push(src[i] ?? "");
    return i + 1;
  });
}

function parseTsconfig(file: string): TsconfigShape | null {
  try {
    return JSON.parse(stripJsonc(fs.readFileSync(file, "utf8"))) as TsconfigShape;
  } catch {
    return null;
  }
}

function extendsTargets(file: string, parsed: TsconfigShape): string[] {
  const dir = path.dirname(file);
  return (Array.isArray(parsed.extends) ? parsed.extends : [parsed.extends])
    .filter((e): e is string => typeof e === "string")
    .map((e) => path.resolve(dir, e.endsWith(".json") ? e : `${e}.json`));
}

function readTsconfig(file: string): ResolvedOptions {
  const resolved: ResolvedOptions = { pathKeys: [], baseUrlDir: null };
  const stack: Array<{ file: string; depth: number; parsed: TsconfigShape | null }> = [
    { file, depth: 0, parsed: null },
  ];
  while (stack.length > 0) {
    const item = stack.pop();
    if (!item) break;
    if (item.parsed) {
      const options = item.parsed.compilerOptions ?? {};
      if (options.paths) resolved.pathKeys = Object.keys(options.paths);
      if (typeof options.baseUrl === "string") {
        resolved.baseUrlDir = path.resolve(path.dirname(item.file), options.baseUrl);
      }
      continue;
    }
    const parsed = parseTsconfig(item.file);
    if (!parsed) continue;
    stack.push({ ...item, parsed });
    if (item.depth >= MAX_EXTENDS_DEPTH) continue;
    const parents = extendsTargets(item.file, parsed);
    for (let i = parents.length - 1; i >= 0; i -= 1) {
      stack.push({ file: parents[i] ?? "", depth: item.depth + 1, parsed: null });
    }
  }
  return resolved;
}

function topLevelNames(dir: string): string[] {
  try {
    return fs
      .readdirSync(dir, { withFileTypes: true })
      .map((e) => (e.isDirectory() ? e.name : e.name.replace(CODE_FILE_RE, "")));
  } catch {
    return [];
  }
}

function tsconfigInternals(
  rootDir: string,
  unitDirs: readonly string[],
): { prefixes: string[]; baseNames: Set<string> } {
  const files = [
    path.join(rootDir, "tsconfig.json"),
    path.join(rootDir, "tsconfig.base.json"),
    ...unitDirs.map((d) => path.join(rootDir, d, "tsconfig.json")),
  ];
  const prefixes = new Set<string>();
  const baseNames = new Set<string>();
  for (const file of new Set(files)) {
    const resolved = readTsconfig(file);
    for (const key of resolved.pathKeys) {
      const prefix = key.replace(/\*$/, "");
      if (prefix.length > 0) prefixes.add(prefix);
    }
    if (resolved.baseUrlDir)
      for (const name of topLevelNames(resolved.baseUrlDir)) baseNames.add(name);
  }
  return { prefixes: [...prefixes], baseNames };
}

export function internalSpecifierMatcher(
  rootDir: string,
  workspaceNames: readonly string[],
  unitDirs: readonly string[] = [],
): InternalSpecifier {
  const { prefixes, baseNames } = tsconfigInternals(rootDir, unitDirs);
  const names = new Set(workspaceNames);
  return (spec) => {
    if (names.has(spec) || [...names].some((n) => spec.startsWith(`${n}/`))) return true;
    if (baseNames.has(spec.split("/")[0] ?? "")) return true;
    return prefixes.some((p) => (p.endsWith("/") ? spec.startsWith(p) : spec === p));
  };
}
