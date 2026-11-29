import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describeFailure } from "@repospec/cli";
import { Cause } from "effect";
import { listCommandShapes } from "../../packages/cli/src/docCommands.ts";
import { runCli } from "../../src/cli.ts";

const REPOSPEC_ROOT = path.resolve(import.meta.dir, "../..");

interface Captured {
  readonly code: number;
  readonly out: string[];
  readonly err: string[];
}

async function invoke(argv: readonly string[]): Promise<Captured> {
  const out: string[] = [];
  const err: string[] = [];
  const code = await runCli(argv, { out: (t) => out.push(t), err: (t) => err.push(t) });
  return { code, out, err };
}

const STACK_LINE = /^\s+at\s/m;

describe("CLI front door: discovery and help (R2)", () => {
  for (const argv of [[], ["--help"], ["-h"], ["help"], ["help", "generate"], ["generate", "help"], ["generate", "--help"], ["--version"]]) {
    test(`repospec ${argv.join(" ")} exits 0 and prints to stdout only`, async () => {
      const res = await invoke(argv);
      expect(res.code).toBe(0);
      expect(res.err).toEqual([]);
      expect(res.out.join("\n").length).toBeGreaterThan(5);
    });
  }

  test("subcommand help ends with copy-pasteable EXAMPLES", async () => {
    const res = await invoke(["help", "serve"]);
    expect(res.out.join("\n")).toContain("EXAMPLES");
    expect(res.out.join("\n")).toContain("repospec serve ./out/my-repo");
  });

  test("a typo in a subcommand suggests the right one, concisely", async () => {
    const res = await invoke(["genrate", "."]);
    expect(res.code).toBe(2);
    expect(res.out).toEqual([]);
    const text = res.err.join("\n");
    expect(text).toContain("Did you mean");
    expect(text).toContain("generate");
    expect(text).toContain("Hint:");
    expect(res.err.length).toBeLessThan(8);
  });

  test("a typo in a flag suggests the right flag", async () => {
    const res = await invoke(["generate", ".", "--oot", "x"]);
    expect(res.code).toBe(2);
    expect(res.err.join("\n")).toContain("--out");
  });
});

describe("CLI front door: every subcommand rejects bad input upfront with an actionable hint (R2)", () => {
  let sandbox = "";
  let cwd = "";
  const missing = () => path.join(sandbox, "does-not-exist");

  const BAD_INPUT: Readonly<Record<string, () => readonly string[]>> = {
    generate: () => ["generate", missing()],
    scan: () => ["scan", missing()],
    facts: () => ["facts", missing()],
    flows: () => ["flows", missing()],
    eject: () => ["eject", "everything", sandbox],
    serve: () => ["serve", missing()],
    timeline: () => ["timeline", missing()],
    aggregate: () => ["aggregate", missing()],
    check: () => ["check", missing()],
    "diff-view": () => ["diff-view", sandbox, "HEAD~1..HEAD"],
    "show-me": () => ["show-me", sandbox],
    report: () => ["report", "--kind", "typo"],
    explain: () => ["explain", "src/index.ts", "--db", missing()],
    contraction: () => ["contraction", "src/index.ts", "--db", missing()],
    impact: () => ["impact", "HEAD~1..HEAD", "--db", missing()],
    precedents: () => ["precedents", "--path", "src/x.ts", "--db", missing()],
    validate: () => ["validate", missing()],
    diff: () => ["diff", missing(), missing()],
    query: () => ["query", missing(), "--named", "modules"],
    schema: () => ["schema", "unexpected-extra-argument"],
  };

  beforeAll(() => {
    sandbox = fs.mkdtempSync(path.join(os.tmpdir(), "repospec-front-door-"));
    cwd = process.cwd();
    process.chdir(sandbox);
  });

  afterAll(() => {
    process.chdir(cwd);
    if (sandbox) fs.rmSync(sandbox, { recursive: true, force: true });
  });

  test("the bad-input table covers every registered subcommand", () => {
    expect(Object.keys(BAD_INPUT).sort()).toEqual(listCommandShapes().map((s) => s.name).sort());
  });

  for (const [name, argvFor] of Object.entries(BAD_INPUT)) {
    test(`${name}: exit 2, "Error:" + "Hint:", no stack trace, no crash-report footer, nothing written`, async () => {
      const before = fs.readdirSync(sandbox).sort();
      const res = await invoke(argvFor());
      const text = res.err.join("\n");
      expect({ name, code: res.code }).toEqual({ name, code: 2 });
      expect(res.err[0]).toStartWith("Error:");
      expect(text).toContain("Hint:");
      expect(STACK_LINE.test(text)).toBe(false);
      expect(text).not.toContain("--kind crash");
      expect(text).not.toMatch(/&&|\|\||\$\(/);
      expect(fs.readdirSync(sandbox).sort()).toEqual(before);
    });
  }
});

describe("CLI front door: failure classification (R2)", () => {
  test("unexpected defects say so, point at REPOSPEC_DEBUG and the crash report, and hide the stack by default", () => {
    const boom = new TypeError("cannot read properties of undefined");
    const res = describeFailure(Cause.die(boom), ["generate", "."]);
    expect(res.code).toBe(1);
    expect(res.lines.join("\n")).toContain("unexpected internal failure");
    expect(res.lines.join("\n")).toContain("REPOSPEC_DEBUG=1");
    expect(res.lines.join("\n")).toContain('report --kind crash --command "repospec generate ."');
    expect(STACK_LINE.test(res.lines.join("\n"))).toBe(false);
  });

  test("a failing check is exit 1 (gate failed), not 2 (usage)", () => {
    const res = describeFailure(Cause.fail({ _tag: "CliUsageError", message: "RepoSpec verification check failed.", exitCode: 1 }), ["check"]);
    expect(res.code).toBe(1);
    expect(res.lines[0]).toBe("Error: RepoSpec verification check failed.");
  });
});

describe("CLI front door: runtime failures vs usage errors on a real index (R7)", () => {
  let sandbox = "";
  let out = "";
  let repo = "";
  const res: Record<string, Captured> = {};
  let failedCheck: ReturnType<typeof Bun.spawnSync> | undefined;

  beforeAll(async () => {
    sandbox = fs.mkdtempSync(path.join(os.tmpdir(), "repospec-classify-"));
    repo = path.join(sandbox, "sample-app");
    out = path.join(sandbox, "out");
    fs.cpSync(path.join(REPOSPEC_ROOT, "tests/fixtures/sample-app"), repo, { recursive: true });
    fs.mkdirSync(path.join(sandbox, "empty"));
    fs.writeFileSync(path.join(sandbox, "broken.json"), "{ not json");
    res.generate = await invoke(["generate", repo, "--out", out]);
    res.badSql = await invoke(["query", out, "select * from no_such_table"]);
    res.badJson = await invoke(["validate", path.join(sandbox, "broken.json")]);
    res.emptyAggregate = await invoke(["aggregate", path.join(sandbox, "empty"), "--out", path.join(sandbox, "agg")]);
    res.helpTypo = await invoke(["help", "genrate"]);
    fs.writeFileSync(path.join(repo, "src/services/extra.ts"), "export const extra = 1;\n");
    failedCheck = Bun.spawnSync(["bun", path.join(REPOSPEC_ROOT, "bin/repospec.mjs"), "check", repo, "--spec", out], { stdout: "pipe", stderr: "pipe" });
  }, 120_000);

  afterAll(() => {
    if (sandbox) fs.rmSync(sandbox, { recursive: true, force: true });
  });

  test("generate on the fixture succeeds", () => {
    expect(res.generate?.code).toBe(0);
  });

  test("bad ad-hoc SQL is a usage error with a schema hint, not a RepoSpec bug", () => {
    expect(res.badSql?.code).toBe(2);
    expect(res.badSql?.err.join("\n")).toContain("SQL failed");
    expect(res.badSql?.err.join("\n")).toContain("sqlite_master");
    expect(res.badSql?.err.join("\n")).not.toContain("internal failure");
  });

  test("a corrupt spec file is reported as invalid JSON, not as a crash", () => {
    expect(res.badJson?.code).toBe(1);
    expect(res.badJson?.err.join("\n")).toContain("not valid JSON");
    expect(res.badJson?.err.join("\n")).not.toContain("internal failure");
  });

  test("a runtime failure after validation exits 1, not the usage code 2", () => {
    expect(res.emptyAggregate?.code).toBe(1);
    expect(res.emptyAggregate?.err[0]).toStartWith("Error:");
  });

  test("help <typo> suggests the real command instead of printing root help", () => {
    expect(res.helpTypo?.code).toBe(2);
    expect(res.helpTypo?.err.join("\n")).toContain("generate");
  });

  test("drift against a committed spec fails the gate with exit 1", () => {
    expect(failedCheck?.exitCode).toBe(1);
    expect(STACK_LINE.test(failedCheck?.stderr?.toString() ?? "")).toBe(false);
  });
});

const runBin = (args: readonly string[]) =>
  Bun.spawnSync(["bun", path.join(REPOSPEC_ROOT, "bin/repospec.mjs"), ...args], { cwd: os.tmpdir(), stdout: "pipe", stderr: "pipe" });

describe("CLI front door: real process exit codes (R7 subprocess)", () => {
  let help: ReturnType<typeof runBin> | undefined;
  let bad: ReturnType<typeof runBin> | undefined;

  beforeAll(() => {
    help = runBin(["help"]);
    bad = runBin(["generate", path.join(os.tmpdir(), "repospec-definitely-missing-dir")]);
  });

  test("help is exit 0, usage error is exit 2, and stderr never carries a stack trace", () => {
    expect(help?.exitCode).toBe(0);
    expect(bad?.exitCode).toBe(2);
    expect(STACK_LINE.test(bad?.stderr.toString() ?? "")).toBe(false);
    expect(bad?.stdout.toString()).toBe("");
  });
});
