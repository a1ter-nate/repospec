import fs from "node:fs";
import path from "node:path";
import { ANY_ROOT_MODULE, type CiTfVarTargets, collectCiTfVars } from "./ciTfVars.ts";

const ENV_DOC_FILE = /(?:^|\/)\.env(?:\.example|\.schema|\.template|\.sample)?$/i;
const CI_FILE = /(?:^|\/)\.github\/(?:workflows\/[^/]+|actions\/(?:.+\/)?action)\.ya?ml$|(?:^|\/)(?:\.gitlab-ci|azure-pipelines|bitbucket-pipelines|cloudbuild)\.ya?ml$/;
const TFVARS_FILE = /\.tfvars(?:\.json)?$/;
const CHILD_MODULE_PATH = /(?:^|\/)modules\//;

export interface TfInputDeclarations {
  envDocNames: Set<string>;
  ciTfVars: CiTfVarTargets;
  tfvarsByDir: Map<string, Set<string>>;
  variablesByDir: Map<string, Set<string>>;
  calledModuleDirs: Set<string>;
}

function readText(rootDir: string, rel: string): string | null {
  try {
    return fs.readFileSync(path.join(rootDir, rel), "utf8");
  } catch {
    return null;
  }
}

function addTo(map: Map<string, Set<string>>, dir: string, name: string): void {
  const set = map.get(dir) ?? new Set<string>();
  set.add(name);
  map.set(dir, set);
}

function addEnvDocNames(text: string, decl: TfInputDeclarations): void {
  for (const m of text.matchAll(/^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]{2,})\s*=/gm)) {
    if (m[1]) decl.envDocNames.add(m[1]);
  }
}

function topLevelHclKeys(text: string): string[] {
  const keys: string[] = [];
  let depth = 0;
  let heredocTag: string | null = null;
  for (const raw of text.replace(/\/\*[\s\S]*?\*\//g, "").split("\n")) {
    if (heredocTag !== null) {
      if (raw.trim() === heredocTag) heredocTag = null;
      continue;
    }
    heredocTag = /<<-?\s*([A-Za-z_][A-Za-z0-9_]*)\s*$/.exec(raw)?.[1] ?? null;
    const line = raw.replace(/"(?:[^"\\]|\\.)*"/g, '""').replace(/(?:#|\/\/).*$/, "");
    const m = depth === 0 ? /^\s*([A-Za-z0-9_-]+)\s*=/.exec(line) : null;
    if (m?.[1]) keys.push(m[1]);
    depth = Math.max(0, depth + (line.match(/[{[(]/g)?.length ?? 0) - (line.match(/[}\])]/g)?.length ?? 0));
  }
  return keys;
}

function topLevelJsonKeys(text: string): string[] {
  try {
    const parsed: unknown = JSON.parse(text);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? Object.keys(parsed) : [];
  } catch {
    return [];
  }
}

function addTfvars(rel: string, text: string, decl: TfInputDeclarations): void {
  const dir = path.posix.dirname(rel);
  const keys = rel.endsWith(".json") ? topLevelJsonKeys(text) : topLevelHclKeys(text);
  for (const key of keys) addTo(decl.tfvarsByDir, dir, key);
}

function addModuleFile(rel: string, text: string, decl: TfInputDeclarations): void {
  const dir = path.posix.dirname(rel);
  for (const m of text.matchAll(/^\s*variable\s+"([^"]+)"\s*\{/gm)) {
    if (m[1]) addTo(decl.variablesByDir, dir, m[1]);
  }
  for (const m of text.matchAll(/^\s*source\s*=\s*"(\.{1,2}\/[^"]+)"/gm)) {
    if (m[1]) decl.calledModuleDirs.add(path.posix.normalize(path.posix.join(dir, m[1])).replace(/\/+$/, ""));
  }
}

function addFileDeclarations(rel: string, text: string, decl: TfInputDeclarations): void {
  if (ENV_DOC_FILE.test(rel)) addEnvDocNames(text, decl);
  if (TFVARS_FILE.test(rel)) addTfvars(rel, text, decl);
  if (rel.endsWith(".tf")) addModuleFile(rel, text, decl);
}

function isInputSourceFile(rel: string): boolean {
  return ENV_DOC_FILE.test(rel) || CI_FILE.test(rel) || TFVARS_FILE.test(rel) || rel.endsWith(".tf");
}

export function collectTfInputDeclarations(rootDir: string, allFiles: readonly string[]): TfInputDeclarations {
  const decl: TfInputDeclarations = {
    envDocNames: new Set(),
    ciTfVars: new Map(),
    tfvarsByDir: new Map(),
    variablesByDir: new Map(),
    calledModuleDirs: new Set(),
  };
  const ciFiles: Array<{ rel: string; text: string }> = [];
  for (const rel of allFiles) {
    if (!isInputSourceFile(rel)) continue;
    const text = readText(rootDir, rel);
    if (text === null) continue;
    if (CI_FILE.test(rel)) ciFiles.push({ rel, text });
    addFileDeclarations(rel, text, decl);
  }
  const isRootDir = (dir: string): boolean => decl.variablesByDir.has(dir) && isRootModule(decl, dir);
  for (const { rel, text } of ciFiles) collectCiTfVars(rel, text, decl.ciTfVars, isRootDir);
  return decl;
}

function isRootModule(decl: TfInputDeclarations, moduleDir: string): boolean {
  return !decl.calledModuleDirs.has(moduleDir) && !CHILD_MODULE_PATH.test(`${moduleDir}/`);
}

function rootModulesDeclaring(decl: TfInputDeclarations, varName: string): number {
  let count = 0;
  for (const [dir, names] of decl.variablesByDir) {
    if (names.has(varName) && isRootModule(decl, dir)) count += 1;
  }
  return count;
}

function tfvarsAppliesTo(tfvarsDir: string, moduleDir: string): boolean {
  if (tfvarsDir === moduleDir) return true;
  const envsDir = moduleDir === "." ? "envs" : `${moduleDir}/envs`;
  return tfvarsDir === envsDir || path.posix.dirname(tfvarsDir) === envsDir;
}

function isSetForRootModule(decl: TfInputDeclarations, moduleDir: string, varName: string): boolean {
  const targets = decl.ciTfVars.get(varName);
  if (targets?.has(moduleDir)) return true;
  if (targets?.has(ANY_ROOT_MODULE) && rootModulesDeclaring(decl, varName) === 1) return true;
  for (const [dir, names] of decl.tfvarsByDir) {
    if (names.has(varName) && tfvarsAppliesTo(dir, moduleDir)) return true;
  }
  return false;
}

export function isTfInputDocumented(decl: TfInputDeclarations, moduleDir: string, varName: string): boolean {
  const upper = varName.toUpperCase();
  if (decl.envDocNames.has(upper) || decl.envDocNames.has(`TF_VAR_${upper}`) || decl.envDocNames.has(`TF_VAR_${varName}`)) return true;
  if (!decl.variablesByDir.get(moduleDir)?.has(varName)) return false;
  return isRootModule(decl, moduleDir) && isSetForRootModule(decl, moduleDir, varName);
}
