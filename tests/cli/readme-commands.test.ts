import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { listCommandShapes, tokenizeCommandLine, validateDocCommand } from "../../packages/cli/src/docCommands.ts";

const ROOT = path.resolve(import.meta.dir, "../..");
const SAMPLE_APP = path.join(ROOT, "tests/fixtures/sample-app");
const PLACEHOLDER_REPOS = ["repo", "web-app", "orders-svc"] as const;
const shapes = listCommandShapes();

interface DocLine {
  readonly source: string;
  readonly line: string;
}

function shellBlocks(markdown: string): string[][] {
  const blocks: string[][] = [];
  let current: string[] | null = null;
  for (const raw of markdown.replace(/\r\n?/g, "\n").split("\n")) {
    if (current === null && /^```(bash|sh|shell|console|powershell)\s*$/.test(raw.trim())) current = [];
    else if (current !== null && raw.trim() === "```") {
      blocks.push(current);
      current = null;
    } else if (current !== null) current.push(raw);
  }
  return blocks;
}

function commandLines(file: string): DocLine[] {
  const text = fs.readFileSync(path.join(ROOT, file), "utf8");
  return shellBlocks(text)
    .flat()
    .map((l) => l.trim())
    .filter((l) => l.length > 0 && !l.startsWith("#"))
    .map((line) => ({ source: file, line }));
}

const repospecTokens = (line: string): string[] | null => {
  const tokens = tokenizeCommandLine(line);
  if (tokens[0] === "bunx" && tokens[1] === "repospec") return tokens.slice(1);
  if (tokens[0] === "repospec") return tokens;
  return null;
};

const README_LINES = commandLines("README.md");
const README_REPOSPEC = README_LINES.filter((d) => repospecTokens(d.line) !== null);

describe("README never stales: static checks (R1)", () => {
  test("the README documents a real walkthrough", () => {
    expect(README_REPOSPEC.length).toBeGreaterThanOrEqual(25);
  });

  for (const doc of [...README_LINES, ...commandLines("skills/repospec/SKILL.md")]) {
    const tokens = repospecTokens(doc.line);
    if (!tokens) continue;
    test(`${doc.source}: ${doc.line}`, () => {
      expect(validateDocCommand(tokens, shapes)).toEqual([]);
    });
  }

  test("every README shell line is shell-neutral (bash, zsh, PowerShell 5) and uses only /path/to/<repo> placeholders", () => {
    const problems: string[] = [];
    for (const { line } of README_LINES) {
      if (/\\$|\$\(|&&|\|\||\s\|\s|`|~\//.test(line)) problems.push(`not shell-neutral: ${line}`);
      for (const abs of line.match(/(?<![\w.])\/[\w./-]+/g) ?? []) {
        const m = abs.match(/^\/path\/to\/([\w-]+)$/);
        if (!abs.startsWith("//") && !(m && (PLACEHOLDER_REPOS as readonly string[]).includes(m[1] ?? ""))) problems.push(`absolute path is not a placeholder: ${abs}`);
      }
    }
    expect(problems).toEqual([]);
  });

  test("README `bun run <script>` lines name real package.json scripts and the clone URL is this repo", () => {
    const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8")) as { scripts: Record<string, string>; repository: { url: string } };
    const scripts = README_LINES.map((d) => d.line.match(/^bun run ([\w:-]+)/)?.[1]).filter((x): x is string => x !== undefined);
    const clones = README_LINES.map((d) => d.line.match(/^git clone https:\/\/(\S+)/)?.[1]).filter((x): x is string => x !== undefined);
    expect(scripts.length + clones.length).toBeGreaterThan(0);
    expect(scripts.filter((name) => !(name in pkg.scripts))).toEqual([]);
    expect(clones.filter((url) => !pkg.repository.url.includes(url))).toEqual([]);
  });

  test("inline `repospec <subcommand>` mentions in prose name real subcommands", () => {
    const text = fs.readFileSync(path.join(ROOT, "README.md"), "utf8");
    const names = new Set(shapes.map((s) => s.name));
    const mentioned = [...text.matchAll(/`(?:bunx )?repospec ([a-z][a-z-]*)/g)].map((m) => m[1] ?? "");
    expect(mentioned.filter((n) => !names.has(n) && n !== "help")).toEqual([]);
  });

  test("CRLF checkouts (Windows autocrlf) parse to the same commands", () => {
    const lf = fs.readFileSync(path.join(ROOT, "README.md"), "utf8").replace(/\r\n/g, "\n");
    expect(shellBlocks(lf.replace(/\n/g, "\r\n"))).toEqual(shellBlocks(lf));
  });
});

const git = (cwd: string, args: readonly string[]) =>
  execFileSync("git", ["-c", "user.name=RepoSpec Test", "-c", "user.email=test@example.invalid", "-c", "commit.gpgsign=false", ...args], {
    cwd,
    stdio: "ignore",
  });

function makeSampleRepo(dest: string): void {
  fs.cpSync(SAMPLE_APP, dest, { recursive: true });
  git(dest, ["init", "-q", "-b", "main"]);
  git(dest, ["add", "-A"]);
  git(dest, ["commit", "-q", "-m", "initial orders service"]);
  const svc = path.join(dest, "src/services/orderService.ts");
  fs.appendFileSync(svc, "\nexport function orderCount(): number {\n  return 0;\n}\n");
  git(dest, ["commit", "-q", "-am", "add order count"]);
}

async function runServe(argv: readonly string[], cwd: string): Promise<{ status: number; output: string }> {
  const proc = Bun.spawn(argv as string[], { cwd, stdout: "pipe", stderr: "pipe" });
  let output = "";
  try {
    for await (const chunk of proc.stdout) {
      output += new TextDecoder().decode(chunk);
      const url = output.match(/"url":\s*"([^"]+)"/)?.[1];
      if (url) return { status: (await fetch(url)).status, output };
    }
    return { status: -1, output: output + (await new Response(proc.stderr).text()) };
  } finally {
    proc.kill();
    await proc.exited;
  }
}

interface RunResult {
  readonly line: string;
  readonly exitCode: number;
  readonly stderr: string;
}

async function runReadmeLine(line: string, sandbox: string): Promise<RunResult> {
  const tokens = (repospecTokens(line) ?? []).slice(1).map((t) => t.replace(/^\/path\/to\/([\w-]+)$/, (_, name: string) => path.join(sandbox, name)));
  const argv = ["bun", path.join(ROOT, "bin/repospec.mjs"), ...tokens];
  if (tokens[0] === "serve") {
    const res = await runServe(argv, sandbox);
    return { line, exitCode: res.status === 200 ? 0 : 1, stderr: res.status === 200 ? "" : `serve did not answer 200: ${res.output}` };
  }
  const res = Bun.spawnSync(argv, { cwd: sandbox, stdout: "pipe", stderr: "pipe" });
  return { line, exitCode: res.exitCode ?? 1, stderr: res.exitCode === 0 ? "" : res.stderr.toString() };
}

describe("README never stales: every repospec command runs verbatim, in order (R7)", () => {
  let sandbox = "";
  const results: RunResult[] = [];

  beforeAll(async () => {
    sandbox = fs.mkdtempSync(path.join(os.tmpdir(), "repospec-readme-"));
    for (const name of PLACEHOLDER_REPOS) makeSampleRepo(path.join(sandbox, name));
    for (const { line } of README_REPOSPEC) results.push(await runReadmeLine(line, sandbox));
  }, 600_000);

  afterAll(() => {
    if (sandbox) fs.rmSync(sandbox, { recursive: true, force: true });
  });

  test("every README repospec command was executed", () => {
    expect(results.map((r) => r.line)).toEqual(README_REPOSPEC.map((d) => d.line));
  });

  test("no README command leaves index databases inside the user's repositories", () => {
    const leaked = PLACEHOLDER_REPOS.flatMap((name) =>
      fs
        .readdirSync(path.join(sandbox, name), { recursive: true })
        .map(String)
        .filter((rel) => rel.endsWith(".sqlite") && !rel.split(/[\\/]/).includes(".git"))
        .map((rel) => `${name}/${rel}`),
    );
    expect(leaked).toEqual([]);
  });

  for (const { line } of README_REPOSPEC) {
    test(line, () => {
      const res = results.find((r) => r.line === line);
      expect({ line, exitCode: res?.exitCode, stderr: res?.stderr }).toEqual({ line, exitCode: 0, stderr: "" });
    });
  }
});
