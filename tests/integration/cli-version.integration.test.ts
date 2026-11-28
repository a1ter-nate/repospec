import { Database } from "bun:sqlite";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createAndPopulateIndexDb } from "@repospec/core";
import { createEmptyAst, resolveGeneratorInfo } from "@repospec/plugin";

const REPOSPEC_ROOT = path.resolve(import.meta.dir, "../..");
const PACKAGE_VERSION = (
  JSON.parse(fs.readFileSync(path.join(REPOSPEC_ROOT, "package.json"), "utf8")) as {
    version: string;
  }
).version;
const NODE_BIN = Bun.which("node");

interface SpawnResult {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
}

function spawnText(cmd: readonly string[]): SpawnResult {
  const proc = Bun.spawnSync([...cmd], {
    cwd: REPOSPEC_ROOT,
    stdout: "pipe",
    stderr: "pipe",
    env: { ...process.env, NO_COLOR: "1" },
  });
  return {
    exitCode: proc.exitCode ?? 1,
    stdout: proc.stdout.toString(),
    stderr: proc.stderr.toString(),
  };
}

describe("R4 CLI version provenance", () => {
  let tmpDir = "";
  let bunVersionRun: SpawnResult = { exitCode: 1, stdout: "", stderr: "" };
  let nodeVersionRun: SpawnResult = { exitCode: 1, stdout: "", stderr: "" };

  beforeAll(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "repospec-r4-version-"));
    const bin = path.join(REPOSPEC_ROOT, "bin/repospec.mjs");
    bunVersionRun = spawnText(["bun", bin, "--version"]);
    if (NODE_BIN !== null) nodeVersionRun = spawnText([NODE_BIN, bin, "--version"]);
  });

  afterAll(() => {
    if (tmpDir) fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  test("resolveGeneratorInfo reads the root package.json version and install root", () => {
    const info = resolveGeneratorInfo();
    expect(info.version).toBe(PACKAGE_VERSION);
    expect(info.packageRoot).toBe(REPOSPEC_ROOT);
  });

  test("resolveGeneratorInfo walks up from a bundled dist chunk directory", () => {
    const pkgRoot = path.join(tmpDir, "installed", "node_modules", "repospec");
    fs.mkdirSync(path.join(pkgRoot, "dist", "core"), { recursive: true });
    fs.writeFileSync(
      path.join(pkgRoot, "package.json"),
      JSON.stringify({ name: "repospec", version: "9.8.7" }),
    );
    fs.writeFileSync(
      path.join(pkgRoot, "dist", "package.json"),
      JSON.stringify({ name: "not-repospec", version: "1.0.0" }),
    );
    const info = resolveGeneratorInfo(path.join(pkgRoot, "dist", "core"));
    expect(info).toEqual({ version: "9.8.7", packageRoot: pkgRoot });
  });

  test("resolveGeneratorInfo reports an explicit unknown version when no repospec package.json exists", () => {
    const orphan = path.join(tmpDir, "orphan", "dist");
    fs.mkdirSync(orphan, { recursive: true });
    expect(resolveGeneratorInfo(orphan)).toEqual({ version: "0.0.0-unknown", packageRoot: null });
  });

  test("repospec --version prints the package.json version and the resolved install path", () => {
    const res = bunVersionRun;
    expect(res.exitCode).toBe(0);
    expect(res.stdout.trim()).toBe(`repospec v${PACKAGE_VERSION} (${REPOSPEC_ROOT})`);
  });

  test("index sqlite meta records the generator version", () => {
    const dbPath = path.join(tmpDir, "meta.sqlite");
    const db = createAndPopulateIndexDb({
      dbPath,
      repoName: "meta-fixture",
      commitSha: null,
      scopeRootRel: ".",
      units: [],
      nodes: [],
      edges: [],
      rules: [],
      ast: createEmptyAst(),
      stateMachines: [],
      loops: [],
      catalogArtifacts: [],
    });
    db.close();
    const ro = new Database(dbPath, { readonly: true });
    const rows = ro.query("SELECT key, value FROM meta WHERE key = 'generatorVersion'").all();
    ro.close();
    expect(rows).toEqual([{ key: "generatorVersion", value: PACKAGE_VERSION }]);
  });

  test.skipIf(NODE_BIN === null)(
    "bin/repospec.mjs under Node exits 1 with a clear Bun requirement before loading bun: modules",
    () => {
      const res = nodeVersionRun;
      expect(res.exitCode).toBe(1);
      expect(res.stdout).toBe("");
      expect(res.stderr).toContain("repospec requires Bun >= 1.2");
      expect(res.stderr).toContain("bunx repospec");
      expect(res.stderr).not.toContain("ERR_UNSUPPORTED_ESM_URL_SCHEME");
    },
  );
});
