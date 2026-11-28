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

function tsconfigPathPrefixes(rootDir: string): string[] {
  try {
    const raw = fs.readFileSync(path.join(rootDir, "tsconfig.json"), "utf8");
    const parsed = JSON.parse(raw.replace(/^\s*\/\/.*$/gm, "")) as {
      compilerOptions?: { paths?: Record<string, unknown> };
    };
    return Object.keys(parsed.compilerOptions?.paths ?? {}).map((key) => key.replace(/\*$/, ""));
  } catch {
    return [];
  }
}

export function internalSpecifierMatcher(
  rootDir: string,
  workspaceNames: readonly string[],
): InternalSpecifier {
  const prefixes = tsconfigPathPrefixes(rootDir).filter((p) => p.length > 0);
  const names = new Set(workspaceNames);
  return (spec) => {
    if (names.has(spec) || [...names].some((n) => spec.startsWith(`${n}/`))) return true;
    return prefixes.some((p) => (p.endsWith("/") ? spec.startsWith(p) : spec === p));
  };
}
