import { Database } from "bun:sqlite";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { scanRepo } from "@repospec/core";

function writeFile(root: string, rel: string, content: string): void {
  const abs = path.join(root, rel);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, content, "utf8");
}

const WORKFLOW = `name: deploy
on: [push]
env:
  ACME_WF_LEVEL: "1"
jobs:
  ship:
    runs-on: ubuntu-latest
    env:
      ACME_JOB_LEVEL: "1"
    steps:
      - uses: actions/checkout@v4
      - run: node scripts/ci/run.mjs
        env:
          ACME_STEP_LEVEL: \${{ vars.LEVEL }}
`;

const COMPOSITE_ACTION = `name: setup-cache
runs:
  using: composite
  steps:
    - shell: bash
      run: node "$GITHUB_ACTION_PATH/configure.mjs"
      env:
        ACME_CACHE_MODE: \${{ inputs.mode }}
`;

const NODE_ACTION = `name: notify
inputs:
  channel:
    description: target channel
runs:
  using: node20
  main: index.mjs
`;

const CI_SCRIPT = `const levels = [process.env.ACME_WF_LEVEL, process.env.ACME_JOB_LEVEL, process.env.ACME_STEP_LEVEL];
const mode = process.env.ACME_CACHE_MODE;
const channel = process.env.INPUT_CHANNEL;
const flag = process.env.ACME_UNDECLARED_FLAG;
console.log(levels, mode, channel, flag);
`;

const WRITER = `process.env.ACME_WRITTEN = "true";
process.env["ACME_WRITTEN_B"] = "1";
process.env.ACME_DEFAULTED ??= "on";
Object.assign(process.env, { ACME_ASSIGNED: "1" });
delete process.env.ACME_DELETED;
process.env.ACME_COPY_TARGET = process.env.ACME_COPY_SOURCE ?? "";
process.env.ACME_WRITTEN_ELSEWHERE = "1";
export const readBack = [process.env.ACME_WRITTEN, process.env.ACME_WRITTEN_B, process.env.ACME_DEFAULTED, process.env.ACME_ASSIGNED];
`;

const WRITER_READER = `export const written = process.env.ACME_WRITTEN_ELSEWHERE;
`;

const SETUP_FILE = `process.env.ACME_BILLING_SECRET = "dummy";
process.env.ACME_SETUP_ONLY = "1";
`;

const BILLING = `export const billingKey = process.env.ACME_BILLING_SECRET;
export const proxy = process.env.HTTPS_PROXY;
`;

const E2E_RUNNER = `import { spawn } from "node:child_process";
spawn("npx", ["playwright", "test"], { env: { ...process.env, ACME_WEBHOOK_SECRET: "whsec", ACME_E2E_PORT: "4000" } });
`;

const E2E_SERVER = `export const port = process.env.ACME_E2E_PORT;
`;

const WEBHOOK = `export const webhookSecret = process.env.ACME_WEBHOOK_SECRET;
`;

const SECRET_CLEAR = `export const key = process.env.ACME_CLEARED_SECRET;
process.env.ACME_CLEARED_SECRET = "";
process.env.ACME_TOP_DEFAULT = "x";
export function topDefault(): string | undefined {
  return process.env.ACME_TOP_DEFAULT;
}
`;

const MEDIA_ENCODER = `import { exec, spawn } from "node:child_process";
spawn("ffmpeg", ["-i", "in.mp4"], { env: { ...process.env, ACME_PAY_SECRET: "p" } });
exec("vite build", { env: { ...process.env, ACME_BUILD_FLAG: "1" } });
`;

const MIGRATE = `import { execSync } from "node:child_process";
import { execa } from "execa";
execSync("npx dbtool migrate deploy", { env: { ...process.env, ACME_DB_DSN: "postgres://local" } });
export const dsn = process.env.ACME_DB_DSN;
await execa("chromium", ["--headless"], { env: { ACME_BROWSER_PATH: "/usr/bin/chromium" } });
export const browser = process.env.ACME_BROWSER_PATH;
`;

const CONDITIONAL = `process.env.ACME_SELF_DEFAULT =
  process.env.ACME_SELF_DEFAULT ?? "x";
if (process.argv.includes("--local")) process.env.ACME_LOCAL_KEY = "k";
const devDefaults = { ACME_DEV_DEFAULT: "1" };
if (process.env.NODE_ENV !== "production") Object.assign(process.env, devDefaults);
process.argv.length > 2 ? (process.env.ACME_TERNARY_KEY = "t") : undefined;
function configureUncalled(): void {
  process.env.ACME_UNCALLED = "1";
}
function configureCalled(): void {
  process.env.ACME_CALLED = "1";
}
configureCalled();
process.env.ACME_OR_DEFAULTED ||= "on";
export const values = [
  process.env.ACME_SELF_DEFAULT,
  process.env.ACME_LOCAL_KEY,
  process.env.ACME_DEV_DEFAULT,
  process.env.ACME_TERNARY_KEY,
  process.env.ACME_UNCALLED,
  process.env.ACME_CALLED,
  process.env.ACME_OR_DEFAULTED,
];
export { configureUncalled };
`;

const MEDIA_CONFIG = `export const pay = process.env.ACME_PAY_SECRET;
export const build = process.env.ACME_BUILD_FLAG;
`;

const CHILD_SIBLING = `console.log(process.env.ACME_CHILD_SCOPED);
`;

const KEY_LINES_WORKFLOW = `name: keys
on: [push]
env:
  ACME_MY_API_KEY: a
  API_KEY: b
jobs:
  noop:
    runs-on: ubuntu-latest
    steps:
      - run: "true"
`;

const PARENT = `import { fork, spawn } from "node:child_process";
spawn("node", ["child.mjs"], { env: { ...process.env, ACME_CHILD_TOKEN: "x", "ACME_CHILD_QUOTED": "y", ACME_CHILD_SCOPED: "s" } });
const workerVars = { ACME_CHILD_VIA_VAR: "z" };
fork("child.mjs", [], { env: workerVars });
`;

const EXPORTER = `import { appendFileSync } from "node:fs";
appendFileSync(process.env.GITHUB_ENV, \`ACME_EXPORT_PRESENT=\${Date.now() > 0}\\n\`);
const values = { ACME_EXPORT_USER: "u", ACME_EXPORT_KEY: "k" };
for (const [key, value] of Object.entries(values)) {
  appendFileSync(process.env.GITHUB_ENV, \`\${key}=\${value}\\n\`);
}
`;

const EXPORT_READER = `console.log(process.env.ACME_EXPORT_PRESENT, process.env.ACME_EXPORT_USER, process.env.ACME_EXPORT_KEY, process.env.ACME_EXPORT_OTHER);
`;

const CHILD = `console.log(process.env.ACME_CHILD_TOKEN, process.env.ACME_CHILD_QUOTED, process.env.ACME_CHILD_VIA_VAR, process.env.ACME_CHILD_MISSING);
`;

const PLATFORM = `export const flags = [
  process.env.VITEST,
  process.env.NODE_TEST_CONTEXT,
  process.env.FIREBASE_CONFIG,
  process.env.PUBSUB_EMULATOR_HOST,
  process.env.GOOGLE_APPLICATION_CREDENTIALS,
  process.env.NO_PROXY,
  process.env.MODE,
];
`;

const VITE_CONFIG = `export const viteFlags = {
  prod: import.meta.env.PROD,
  dev: import.meta.env.DEV,
  mode: import.meta.env.MODE,
  ssr: import.meta.env.SSR,
  base: import.meta.env.BASE_URL,
  api: import.meta.env.VITE_ACME_API_URL,
};
`;

const TURBO_READER = `export const turbo = [process.env.ACME_NESTED_TURBO, process.env.ACME_TASK_PASS, process.env.ACME_GLOBAL_PASS, process.env.ACME_ROOT_TASK_PASS];
`;

describe("sql:env-contract-drift declarations from CI, child-process env, writes, and platform runtimes", () => {
  let tmp = "";
  let flagged = new Set<string>();
  let apiKeyLine = 0;

  beforeAll(async () => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), "repospec-env-drift-"));
    writeFile(tmp, "package.json", JSON.stringify({ name: "acme-env", version: "1.0.0", type: "module" }));
    writeFile(tmp, ".env.example", "ACME_DB_URL=\n");
    writeFile(tmp, ".github/workflows/deploy.yml", WORKFLOW);
    writeFile(tmp, ".github/actions/setup-cache/action.yml", COMPOSITE_ACTION);
    writeFile(tmp, ".github/actions/notify/action.yml", NODE_ACTION);
    writeFile(tmp, "scripts/ci/run.mjs", CI_SCRIPT);
    writeFile(tmp, "scripts/writer.mjs", WRITER);
    writeFile(tmp, "src/written.ts", WRITER_READER);
    writeFile(tmp, "scripts/parent.mjs", PARENT);
    writeFile(tmp, "scripts/child.mjs", CHILD);
    writeFile(tmp, "src/platform.ts", PLATFORM);
    writeFile(tmp, "src/viteConfig.ts", VITE_CONFIG);
    writeFile(tmp, "src/turboReads.ts", TURBO_READER);
    writeFile(tmp, "scripts/ci/export.mjs", EXPORTER);
    writeFile(tmp, "scripts/ci/probe.mjs", EXPORT_READER);
    writeFile(tmp, "vitest.setup.ts", SETUP_FILE);
    writeFile(tmp, "src/billing.ts", BILLING);
    writeFile(tmp, "tools/browser/run.ts", E2E_RUNNER);
    writeFile(tmp, "tools/browser/server/start.ts", E2E_SERVER);
    writeFile(tmp, "src/webhook.ts", WEBHOOK);
    writeFile(tmp, "scripts/other.mjs", CHILD_SIBLING);
    writeFile(tmp, "src/secretClear.ts", SECRET_CLEAR);
    writeFile(tmp, "tools/media/encode.ts", MEDIA_ENCODER);
    writeFile(tmp, "tools/media/config.ts", MEDIA_CONFIG);
    writeFile(tmp, "tools/db/migrate.ts", MIGRATE);
    writeFile(tmp, "src/conditional.ts", CONDITIONAL);
    writeFile(tmp, ".github/workflows/keys.yml", KEY_LINES_WORKFLOW);
    writeFile(tmp, "scripts/tool.mjs", "console.log(process.env.ACME_TOOL_BIN);\n");
    writeFile(
      tmp,
      "scripts/tool.test.mjs",
      'import { spawnSync } from "node:child_process";\nprocess.env.ACME_TOOL_BIN = "/bin/true";\nspawnSync("node", ["tool.mjs"], { env: { ...process.env, ACME_TOOL_BIN: "/bin/true" } });\n',
    );
    writeFile(tmp, "src/db.ts", "export const db = process.env.ACME_DB_URL;\n");
    writeFile(
      tmp,
      "turbo.json",
      JSON.stringify({ globalPassThroughEnv: ["ACME_GLOBAL_PASS"], tasks: { build: { passThroughEnv: ["ACME_ROOT_TASK_PASS"] } } }),
    );
    writeFile(
      tmp,
      "apps/web/turbo.json",
      JSON.stringify({ extends: ["//"], tasks: { build: { env: ["WEB_PUBLIC_*", "ACME_NESTED_TURBO"], passThroughEnv: ["ACME_TASK_PASS"] } } }),
    );

    const res = await scanRepo(tmp, { dbPath: path.join(tmp, ".out", "spec.sqlite") });
    const db = new Database(res.dbPath, { readonly: true });
    try {
      const rows = db
        .query("SELECT subject FROM invariant_evidence WHERE rule_id = 'sql:env-contract-drift'")
        .all() as Array<{ subject: string }>;
      flagged = new Set(rows.map((r) => r.subject));
      const keyRow = db
        .query("SELECT line FROM env_bindings WHERE env_name = 'API_KEY' AND file = '.github/workflows/keys.yml'")
        .get() as { line: number } | null;
      apiKeyLine = keyRow?.line ?? 0;
    } finally {
      db.close();
    }
  });

  afterAll(() => {
    if (tmp) fs.rmSync(tmp, { recursive: true, force: true });
  });

  test("workflow, job, and step env plus action step env and node action inputs count as declared", () => {
    for (const name of ["ACME_WF_LEVEL", "ACME_JOB_LEVEL", "ACME_STEP_LEVEL", "ACME_CACHE_MODE", "INPUT_CHANNEL"]) {
      expect(flagged.has(name)).toBe(false);
    }
  });

  test("process.env assignments, Object.assign, and delete are not undeclared reads", () => {
    for (const name of ["ACME_WRITTEN", "ACME_WRITTEN_B", "ACME_ASSIGNED", "ACME_DELETED", "ACME_COPY_TARGET"]) {
      expect(flagged.has(name)).toBe(false);
    }
  });

  test("env passed to spawned child processes counts as declared", () => {
    for (const name of ["ACME_CHILD_TOKEN", "ACME_CHILD_QUOTED", "ACME_CHILD_VIA_VAR"]) {
      expect(flagged.has(name)).toBe(false);
    }
  });

  test("variables exported to later workflow steps through GITHUB_ENV count as declared", () => {
    for (const name of ["ACME_EXPORT_PRESENT", "ACME_EXPORT_USER", "ACME_EXPORT_KEY"]) {
      expect(flagged.has(name)).toBe(false);
    }
  });

  test("platform, test-runner, and Vite built-in variables are ignored", () => {
    for (const name of ["VITEST", "NODE_TEST_CONTEXT", "FIREBASE_CONFIG", "PUBSUB_EMULATOR_HOST", "GOOGLE_APPLICATION_CREDENTIALS", "NO_PROXY", "PROD", "DEV", "SSR", "BASE_URL"]) {
      expect(flagged.has(name)).toBe(false);
    }
  });

  test("nested turbo.json env and every passThroughEnv form count as declared", () => {
    for (const name of ["ACME_NESTED_TURBO", "ACME_TASK_PASS", "ACME_GLOBAL_PASS", "ACME_ROOT_TASK_PASS"]) {
      expect(flagged.has(name)).toBe(false);
    }
  });

  test("process.env writes in setup files and other files do not declare a production read", () => {
    for (const name of ["ACME_BILLING_SECRET", "ACME_WRITTEN_ELSEWHERE"]) {
      expect(flagged.has(name)).toBe(true);
    }
  });

  test("child-process env covers only the resolved child script", () => {
    expect(flagged.has("ACME_CHILD_SCOPED")).toBe(true);
    expect(flagged.has("ACME_WEBHOOK_SECRET")).toBe(true);
  });

  test("env for a child that is not a resolvable script covers only the spawning file", () => {
    for (const name of ["ACME_E2E_PORT", "ACME_PAY_SECRET", "ACME_BUILD_FLAG"]) {
      expect(flagged.has(name)).toBe(true);
    }
  });

  test("env passed to a child never declares the parent's own reads", () => {
    for (const name of ["ACME_DB_DSN", "ACME_BROWSER_PATH"]) expect(flagged.has(name)).toBe(true);
  });

  test("conditional, self-defaulting, compound, and uncalled-function writes are not declarations", () => {
    for (const name of ["ACME_SELF_DEFAULT", "ACME_LOCAL_KEY", "ACME_DEV_DEFAULT", "ACME_TERNARY_KEY", "ACME_UNCALLED", "ACME_DEFAULTED", "ACME_OR_DEFAULTED"]) {
      expect(flagged.has(name)).toBe(true);
    }
    expect(flagged.has("ACME_CALLED")).toBe(false);
  });

  test("a same-file write covers only reads that come after it", () => {
    expect(flagged.has("ACME_CLEARED_SECRET")).toBe(true);
    expect(flagged.has("ACME_TOP_DEFAULT")).toBe(false);
  });

  test("operator-set proxy variables are still reported", () => {
    expect(flagged.has("HTTPS_PROXY")).toBe(true);
  });

  test("CI declaration lines match the whole key, not a longer key that contains it", () => {
    expect(apiKeyLine).toBe(5);
  });

  test("undeclared reads still fire", () => {
    for (const name of ["ACME_UNDECLARED_FLAG", "ACME_TOOL_BIN", "ACME_COPY_SOURCE", "ACME_CHILD_MISSING", "ACME_EXPORT_OTHER", "MODE", "VITE_ACME_API_URL"]) {
      expect(flagged.has(name)).toBe(true);
    }
    expect(flagged.has("ACME_DB_URL")).toBe(false);
  });
});
