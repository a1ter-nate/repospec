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

function variables(names: string[]): string {
  return names.map((name) => `variable "${name}" {\n  type = bool\n}\n`).join("\n");
}

function toggled(name: string, input: string): string {
  return `resource "google_storage_bucket" "${name}" {\n  count = var.${input} ? 1 : 0\n  name  = "${name}"\n}\n`;
}

const ROOT_INPUTS = [
  "enable_widgets",
  "enable_search_index",
  "enable_queue",
  "enable_reports",
  "enable_staging_only",
  "enable_nested",
  "enable_json_top",
  "enable_json_nested",
  "enable_commented",
  "enable_echoed",
  "enable_uppercase_mismatch",
  "enable_ghost",
  "enable_backups",
  "enable_stray_tfvars",
  "enable_heredoc_key",
  "enable_block_commented",
];

const ROOT_TF = `${variables(ROOT_INPUTS)}
variable "enable_alerts" {
  type    = bool
  default = true
}

module "cache" {
  source = "./modules/cache"
}

${[...ROOT_INPUTS, "enable_alerts", "enable_undeclared"].map((input) => toggled(input.replace(/^enable_/, ""), input)).join("\n")}`;

const CACHE_TF = `${variables(["enable_widgets", "enable_cache_tier"])}
${toggled("cache_widgets", "enable_widgets")}
${toggled("cache_tier", "enable_cache_tier")}`;

const WEB_TF = `${variables(["enable_shadow", "enable_fallback"])}
${toggled("web_shadow", "enable_shadow")}
${toggled("web_fallback", "enable_fallback")}`;

const APPLY_WORKFLOW = `name: infra-apply
on: [push]
env:
  TF_VAR_enable_widgets: "true"
  TF_VAR_ENABLE_UPPERCASE_MISMATCH: "true"
jobs:
  apply:
    runs-on: ubuntu-latest
    env:
      TF_VAR_enable_search_index: "true"
      TF_VAR_enable_shadow: "true"
    steps:
      - if: env.TF_VAR_enable_backups == 'true'
        run: echo "backups requested"
      # TF_VAR_enable_backups: "true"
      - run: |
          # export TF_VAR_enable_commented=true
          echo "export TF_VAR_enable_echoed=true"
          export TF_VAR_enable_queue=true
          tofu -chdir=infra apply -auto-approve
`;

const FALLBACK_WORKFLOW = `name: stack-apply
on: [push]
jobs:
  apply:
    runs-on: ubuntu-latest
    env:
      TF_VAR_enable_fallback: "true"
    steps:
      - run: tofu apply -auto-approve
`;

const STAGE_INPUTS = ["enable_action_path", "enable_wrapper_script", "enable_gitlab_cd", "enable_cloud_build"];

const STAGE_TF = `${variables(STAGE_INPUTS)}
${STAGE_INPUTS.map((input) => toggled(`STAGE_${input.replace(/^enable_/, "")}`, input)).join("\n")}`;

const STAGES_WORKFLOW = `name: stages
on: [push]
jobs:
  staging:
    runs-on: ubuntu-latest
    steps:
      - uses: dflook/terraform-apply@v1
        env:
          TF_VAR_enable_action_path: "true"
        with:
          path: envs/staging
  wrapper:
    runs-on: ubuntu-latest
    env:
      TF_VAR_enable_wrapper_script: "true"
    steps:
      - run: ./scripts/terraform.sh staging apply
`;

const GITLAB_CI = `apply_staging:
  variables:
    TF_VAR_enable_gitlab_cd: "true"
  script:
    - cd envs/staging && tofu apply -auto-approve
`;

const CLOUD_BUILD = `steps:
  - name: hashicorp/terraform
    args: ["apply", "-auto-approve"]
    env:
      - TF_VAR_enable_cloud_build=true
`;

describe("sql:iac-undeclared-deploy-input resolves Terraform variable declarations and TF_VAR_* inputs", () => {
  let tmp = "";
  let flagged = new Set<string>();

  beforeAll(async () => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), "repospec-iac-input-"));
    writeFile(tmp, "package.json", JSON.stringify({ name: "acme-infra", version: "1.0.0" }));
    writeFile(tmp, ".env.example", "ACME_REGION=\n");
    writeFile(tmp, "infra/main.tf", ROOT_TF);
    writeFile(tmp, "infra/modules/cache/main.tf", CACHE_TF);
    writeFile(tmp, "infra/modules/cache/terraform.tfvars", "enable_cache_tier = true\n");
    writeFile(tmp, "stacks/web/main.tf", WEB_TF);
    writeFile(tmp, "envs/staging/main.tf", STAGE_TF.replace(/STAGE/g, "staging"));
    writeFile(tmp, "envs/prod/main.tf", STAGE_TF.replace(/STAGE/g, "prod"));
    writeFile(tmp, ".github/workflows/stages.yml", STAGES_WORKFLOW);
    writeFile(tmp, ".gitlab-ci.yml", GITLAB_CI);
    writeFile(tmp, "envs/staging/cloudbuild.yaml", CLOUD_BUILD);
    writeFile(tmp, "infra/prod.auto.tfvars", "enable_reports = true\nlabels = {\n  enable_nested = true\n}\nnotes = <<EOT\nenable_heredoc_key = true\nEOT\n/*\nenable_block_commented = true\n*/\n");
    writeFile(tmp, "infra/extra.auto.tfvars.json", JSON.stringify({ enable_json_top: true, tags: { enable_json_nested: true } }));
    writeFile(tmp, "infra/envs/staging/terraform.tfvars", "enable_staging_only = true\n");
    writeFile(tmp, "ops/other/terraform.tfvars", "enable_stray_tfvars = true\nenable_ghost = true\n");
    writeFile(tmp, ".github/workflows/infra-apply.yml", APPLY_WORKFLOW);
    writeFile(tmp, ".github/workflows/stack-apply.yml", FALLBACK_WORKFLOW);
    const res = await scanRepo(tmp, { dbPath: path.join(tmp, ".out", "spec.sqlite") });
    const db = new Database(res.dbPath, { readonly: true });
    try {
      const rows = db
        .query("SELECT subject FROM invariant_evidence WHERE rule_id = 'sql:iac-undeclared-deploy-input'")
        .all() as Array<{ subject: string }>;
      flagged = new Set(rows.map((r) => r.subject.replace(/^google_storage_bucket\./, "")));
    } finally {
      db.close();
    }
  });

  afterAll(() => {
    if (tmp) fs.rmSync(tmp, { recursive: true, force: true });
  });

  test("TF_VAR_<name> set as a workflow/job env key or a shell export documents the targeted root module", () => {
    for (const name of ["widgets", "search_index", "queue"]) expect(flagged.has(name)).toBe(false);
  });

  test("top-level tfvars keys in the root module dir or its envs/ directory are documented", () => {
    for (const name of ["reports", "json_top", "staging_only"]) expect(flagged.has(name)).toBe(false);
  });

  test("CI TF_VAR_ with no determinable target documents any root module", () => {
    expect(flagged.has("web_fallback")).toBe(false);
  });

  test("a default alone does not document a deploy input", () => {
    expect(flagged.has("alerts")).toBe(true);
  });

  test("TF_VAR_ in if: comparisons, YAML or shell comments, and echo text does not set the variable", () => {
    for (const name of ["backups", "commented", "echoed"]) expect(flagged.has(name)).toBe(true);
  });

  test("CI TF_VAR_ reaches only the root module its step targets, never a child module", () => {
    expect(flagged.has("web_shadow")).toBe(true);
    expect(flagged.has("cache_widgets")).toBe(true);
  });

  test("nested tfvars keys, child-module tfvars, and unrelated tfvars do not count", () => {
    for (const name of ["nested", "json_nested", "heredoc_key", "block_commented", "cache_tier", "stray_tfvars", "ghost"]) expect(flagged.has(name)).toBe(true);
  });

  test("a stage-targeted TF_VAR_ documents only that stage, and an untargeted one never picks among several roots", () => {
    for (const name of ["staging_action_path", "staging_gitlab_cd", "staging_cloud_build"]) expect(flagged.has(name)).toBe(false);
    for (const name of ["prod_action_path", "prod_wrapper_script", "prod_gitlab_cd", "prod_cloud_build", "staging_wrapper_script"]) {
      expect(flagged.has(name)).toBe(true);
    }
  });

  test("undeclared variables and case-mismatched TF_VAR_ names still fire", () => {
    expect(flagged.has("undeclared")).toBe(true);
    expect(flagged.has("uppercase_mismatch")).toBe(true);
  });
});
