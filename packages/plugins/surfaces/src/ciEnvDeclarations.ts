import yaml from "js-yaml";
import type { AstIndexData } from "@repospec/plugin";
import { isSecretEnvName } from "@repospec/plugin";

const ENV_NAME = /^[A-Z][A-Z0-9_]{2,}$/;
const WORKFLOW_FILE = /^\.github\/workflows\/[^/]+\.ya?ml$/;
const ACTION_FILE = /(?:^|\/)\.github\/actions\/(?:.+\/)?action\.ya?ml$/;
const TURBO_FILE = /(?:^|\/)turbo\.json$/;

type Mapping = Record<string, unknown>;

function asMapping(value: unknown): Mapping | null {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Mapping) : null;
}

function asList(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

function envKeys(value: unknown): string[] {
  return Object.keys(asMapping(value) ?? {});
}

function stepEnvKeys(steps: unknown): string[] {
  return asList(steps).flatMap((step) => envKeys(asMapping(step)?.env));
}

function workflowEnvNames(doc: Mapping): string[] {
  const names = envKeys(doc.env);
  for (const job of Object.values(asMapping(doc.jobs) ?? {})) {
    const jobMap = asMapping(job);
    if (!jobMap) continue;
    names.push(...envKeys(jobMap.env), ...envKeys(asMapping(jobMap.container)?.env), ...stepEnvKeys(jobMap.steps));
  }
  return names;
}

function actionEnvNames(doc: Mapping): string[] {
  const runs = asMapping(doc.runs);
  const names = [...envKeys(runs?.env), ...stepEnvKeys(runs?.steps)];
  if (runs?.using !== "composite") {
    for (const input of Object.keys(asMapping(doc.inputs) ?? {})) {
      names.push(`INPUT_${input.replace(/ /g, "_").toUpperCase()}`);
    }
  }
  return names;
}

function listed(value: unknown): string[] {
  return asList(value).filter((v): v is string => typeof v === "string");
}

function turboEnvNames(doc: Mapping): string[] {
  const names = [...listed(doc.globalEnv), ...listed(doc.globalPassThroughEnv)];
  const tasks = asMapping(doc.tasks) ?? asMapping(doc.pipeline) ?? {};
  for (const task of Object.values(tasks)) {
    const taskMap = asMapping(task);
    if (taskMap) names.push(...listed(taskMap.env), ...listed(taskMap.passThroughEnv));
  }
  return names;
}

function isKeyLine(line: string, name: string): boolean {
  const key = line.trimStart().replace(/^-\s+/, "").replace(/^["']/, "");
  if (!key.startsWith(name)) return false;
  return /^["']?\s*:/.test(key.slice(name.length));
}

function lineOfKey(text: string, name: string): number {
  const lines = text.split("\n");
  const idx = lines.findIndex((l) => isKeyLine(l, name));
  return idx >= 0 ? idx + 1 : 1;
}

function parseDoc(rel: string, text: string): Mapping | null {
  try {
    return asMapping(TURBO_FILE.test(rel) ? JSON.parse(text) : yaml.load(text));
  } catch {
    return null;
  }
}

export function isCiEnvDeclarationFile(rel: string): boolean {
  return WORKFLOW_FILE.test(rel) || ACTION_FILE.test(rel) || TURBO_FILE.test(rel);
}

export function collectCiEnvBindings(params: { rel: string; text: string; unit: string; ast: AstIndexData }): void {
  const { rel, text, unit, ast } = params;
  const doc = parseDoc(rel, text);
  if (!doc) return;
  const names = TURBO_FILE.test(rel) ? turboEnvNames(doc) : WORKFLOW_FILE.test(rel) ? workflowEnvNames(doc) : actionEnvNames(doc);
  const seen = new Set<string>();
  for (const envName of names) {
    if (!ENV_NAME.test(envName) || seen.has(envName)) continue;
    seen.add(envName);
    ast.envBindings.push({
      envName,
      sourceKind: "ci_config",
      unit,
      file: rel,
      line: TURBO_FILE.test(rel) ? 1 : lineOfKey(text, envName),
      isSecret: isSecretEnvName(envName),
    });
  }
}
