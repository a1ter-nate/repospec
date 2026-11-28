import path from "node:path";
import yaml from "js-yaml";

export const ANY_ROOT_MODULE = "*";

const GITHUB_CI_FILE = /(?:^|\/)\.github\/(?:workflows\/[^/]+|actions\/(?:.+\/)?action)\.ya?ml$/;
const CLOUD_BUILD_FILE = /(?:^|\/)cloudbuild\.ya?ml$/;
const TF_ACTION = /terraform|tofu|terragrunt/i;
const TF_ACTION_DIR_KEYS = ["path", "working_directory", "working-directory"];
const TF_VAR_KEY = /^TF_VAR_([A-Za-z0-9_-]+)$/;
const SHELL_ASSIGN = /^\s*(?:export\s+)?TF_VAR_([A-Za-z0-9_-]+)=/;
const ENV_KEYS = new Set(["env", "variables"]);

type Mapping = Record<string, unknown>;
export type CiTfVarTargets = Map<string, Set<string>>;

function asMapping(value: unknown): Mapping | null {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Mapping) : null;
}

function asSteps(value: unknown): Mapping[] {
  return Array.isArray(value) ? value.map(asMapping).filter((s): s is Mapping => s !== null) : [];
}

function str(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function stripShellNoise(line: string): string {
  if (line.trimStart().startsWith("#")) return "";
  return line.replace(/"[^"]*"|'[^']*'/g, '""').replace(/\s#.*$/, "");
}

function shellTfVarAssignments(script: string): string[] {
  const names: string[] = [];
  for (const raw of script.split("\n")) {
    for (const command of stripShellNoise(raw).split(/&&|\|\||;/)) {
      const m = SHELL_ASSIGN.exec(command);
      if (m?.[1]) names.push(m[1]);
    }
  }
  return names;
}

function cleanDir(dir: string): string | null {
  const unquoted = dir.replace(/^["']|["']$/g, "");
  if (!unquoted || unquoted.includes("$")) return null;
  const normalized = path.posix.normalize(unquoted).replace(/\/+$/, "");
  return normalized.startsWith("..") || normalized.startsWith("/") ? null : normalized;
}

function present(dirs: Array<string | null>): string[] {
  return dirs.filter((d): d is string => d !== null);
}

function shellTargetDirs(script: string, base: string): string[] {
  const cdDirs = present([...script.matchAll(/(?:^|&&|;|\n)\s*cd\s+([^\s;&]+)/g)].map((m) => cleanDir(m[1] ?? "")));
  const chdirs = present([...script.matchAll(/-chdir=([^\s;&]+)/g)].map((m) => cleanDir(m[1] ?? "")));
  const roots = cdDirs.length > 0 ? cdDirs.map((d) => path.posix.join(base, d)) : [base];
  if (chdirs.length === 0) return cdDirs.length > 0 ? roots : [];
  return roots.flatMap((r) => chdirs.map((c) => path.posix.join(r, c)));
}

function stepDirs(step: Mapping, inheritedWorkdir: string): string[] {
  if (TF_ACTION.test(str(step.uses))) {
    const withMap = asMapping(step.with);
    return present(TF_ACTION_DIR_KEYS.map((k) => cleanDir(str(withMap?.[k]))));
  }
  const workdir = str(step["working-directory"]) || inheritedWorkdir;
  const base = cleanDir(workdir) ?? ".";
  const fromScript = shellTargetDirs(str(step.run), base);
  return fromScript.length > 0 ? fromScript : workdir ? [base] : [];
}

function addTargets(into: CiTfVarTargets, names: Iterable<string>, dirs: string[]): void {
  const targets = dirs.length > 0 ? dirs : [ANY_ROOT_MODULE];
  for (const name of names) {
    const set = into.get(name) ?? new Set<string>();
    for (const dir of targets) set.add(dir);
    into.set(name, set);
  }
}

function envTfVars(env: unknown): string[] {
  return Object.keys(asMapping(env) ?? {}).flatMap((key) => {
    const m = TF_VAR_KEY.exec(key);
    return m?.[1] ? [m[1]] : [];
  });
}

function workdirOf(owner: Mapping | null): string {
  return str(asMapping(asMapping(owner?.defaults)?.run)?.["working-directory"]);
}

function collectSteps(steps: Mapping[], workdir: string, into: CiTfVarTargets): string[] {
  const all: string[] = [];
  for (const step of steps) {
    const dirs = stepDirs(step, workdir);
    all.push(...dirs);
    addTargets(into, [...envTfVars(step.env), ...shellTfVarAssignments(str(step.run))], dirs);
  }
  return all;
}

function collectGithub(doc: Mapping, into: CiTfVarTargets): void {
  const workflowDirs: string[] = [];
  const rootWorkdir = workdirOf(doc);
  for (const job of Object.values(asMapping(doc.jobs) ?? {})) {
    const jobMap = asMapping(job);
    if (!jobMap) continue;
    const jobDirs = collectSteps(asSteps(jobMap.steps), workdirOf(jobMap) || rootWorkdir, into);
    addTargets(into, envTfVars(jobMap.env), jobDirs);
    workflowDirs.push(...jobDirs);
  }
  const runs = asMapping(doc.runs);
  workflowDirs.push(...collectSteps(asSteps(runs?.steps), "", into));
  addTargets(into, [...envTfVars(doc.env), ...envTfVars(runs?.env)], [...new Set(workflowDirs)]);
}

function scanGeneric(root: unknown): { tfVars: string[]; scripts: string[] } {
  const tfVars: string[] = [];
  const scripts: string[] = [];
  const stack: Array<{ value: unknown; parentKey: string }> = [{ value: root, parentKey: "" }];
  while (stack.length > 0) {
    const { value, parentKey } = stack.pop() ?? { value: null, parentKey: "" };
    if (typeof value === "string") {
      scripts.push(value);
      tfVars.push(...shellTfVarAssignments(value));
    } else if (Array.isArray(value)) {
      for (const item of value) stack.push({ value: item, parentKey: "" });
    } else if (value && typeof value === "object") {
      if (ENV_KEYS.has(parentKey)) tfVars.push(...envTfVars(value));
      for (const [key, child] of Object.entries(value as Mapping)) stack.push({ value: child, parentKey: key });
    }
  }
  return { tfVars, scripts };
}

function collectGeneric(doc: unknown, rel: string, into: CiTfVarTargets, isRootDir: (dir: string) => boolean): void {
  const fileDir = path.posix.dirname(rel);
  const defaultDirs = CLOUD_BUILD_FILE.test(rel) && isRootDir(fileDir) ? [fileDir] : [];
  const allDirs: string[] = [];
  for (const [key, value] of Object.entries(asMapping(doc) ?? {})) {
    if (ENV_KEYS.has(key)) continue;
    const { tfVars, scripts } = scanGeneric(value);
    const dirs = [...new Set(scripts.flatMap((s) => shellTargetDirs(s, ".")))];
    const targets = dirs.length > 0 ? dirs : defaultDirs;
    allDirs.push(...targets);
    addTargets(into, tfVars, targets);
  }
  const top = asMapping(doc);
  addTargets(into, [...envTfVars(top?.env), ...envTfVars(top?.variables)], allDirs.length > 0 ? [...new Set(allDirs)] : defaultDirs);
}

export function collectCiTfVars(rel: string, text: string, into: CiTfVarTargets, isRootDir: (dir: string) => boolean): void {
  let doc: unknown;
  try {
    doc = yaml.load(text);
  } catch {
    return;
  }
  const mapping = asMapping(doc);
  if (GITHUB_CI_FILE.test(rel) && mapping) collectGithub(mapping, into);
  else collectGeneric(doc, rel, into, isRootDir);
}
