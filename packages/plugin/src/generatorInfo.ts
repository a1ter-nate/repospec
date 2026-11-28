import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export interface GeneratorInfo {
  readonly version: string;
  readonly packageRoot: string | null;
}

const UNKNOWN_GENERATOR: GeneratorInfo = { version: "0.0.0-unknown", packageRoot: null };
const MAX_ASCENT = 8;

function readRepospecManifest(dir: string): string | null {
  const manifest = path.join(dir, "package.json");
  if (!fs.existsSync(manifest)) return null;
  try {
    const parsed = JSON.parse(fs.readFileSync(manifest, "utf8")) as {
      name?: unknown;
      version?: unknown;
    };
    if (
      parsed.name !== "repospec" ||
      typeof parsed.version !== "string" ||
      parsed.version.length === 0
    )
      return null;
    return parsed.version;
  } catch (error) {
    if (error instanceof SyntaxError) return null;
    throw error;
  }
}

export function resolveGeneratorInfo(
  startDir: string = path.dirname(fileURLToPath(import.meta.url)),
): GeneratorInfo {
  let dir = path.resolve(startDir);
  for (let depth = 0; depth < MAX_ASCENT; depth++) {
    const version = readRepospecManifest(dir);
    if (version !== null) return { version, packageRoot: dir };
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return UNKNOWN_GENERATOR;
}

export function formatGeneratorVersion(info: GeneratorInfo = resolveGeneratorInfo()): string {
  return info.packageRoot === null ? info.version : `${info.version} (${info.packageRoot})`;
}
