import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const ROOT = path.resolve(import.meta.dir, "../..");
const SAMPLE_APP = path.join(ROOT, "tests/fixtures/sample-app");

function generate(repo: string, out: string): { digest: string; json: string } {
  const res = Bun.spawnSync(["bun", path.join(ROOT, "bin/repospec.mjs"), "generate", repo, "--out", out], { stdout: "pipe", stderr: "pipe" });
  if (res.exitCode !== 0) throw new Error(res.stderr.toString());
  return { digest: (JSON.parse(res.stdout.toString()) as { digest: string }).digest, json: fs.readFileSync(path.join(out, "repospec.json"), "utf8") };
}

function copyWithLineEndings(src: string, dest: string, eol: "\n" | "\r\n"): void {
  fs.cpSync(src, dest, { recursive: true });
  for (const entry of fs.readdirSync(dest, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile()) continue;
    const file = path.join(entry.parentPath, entry.name);
    fs.writeFileSync(file, fs.readFileSync(file, "utf8").replace(/\r\n/g, "\n").replace(/\n/g, eol));
  }
}

describe("Windows portability invariants (R7)", () => {
  let sandbox = "";
  let lf = { digest: "", json: "" };
  let crlf = { digest: "", json: "" };
  let native = "";
  let sources: string[] = [];

  beforeAll(() => {
    sandbox = fs.mkdtempSync(path.join(os.tmpdir(), "repospec-portability-"));
    copyWithLineEndings(SAMPLE_APP, path.join(sandbox, "lf", "sample-app"), "\n");
    copyWithLineEndings(SAMPLE_APP, path.join(sandbox, "crlf", "sample-app"), "\r\n");
    lf = generate(path.join(sandbox, "lf", "sample-app"), path.join(sandbox, "out-lf"));
    crlf = generate(path.join(sandbox, "crlf", "sample-app"), path.join(sandbox, "out-crlf"));
    native = generate(SAMPLE_APP, path.join(sandbox, "out-native")).json;
    sources = execFileSync("git", ["ls-files", "--", "packages/*/src/*.ts", "packages/*/src/**/*.ts", "packages/plugins/*/src/**/*.ts", "src/*.ts"], { cwd: ROOT, encoding: "utf8" })
      .split("\n")
      .filter((f) => f.endsWith(".ts"));
  }, 120_000);

  afterAll(() => {
    if (sandbox) fs.rmSync(sandbox, { recursive: true, force: true });
  });

  test("a CRLF checkout produces a byte-identical spec to an LF checkout", () => {
    expect(crlf.digest).toBe(lf.digest);
    expect(crlf.json).toBe(lf.json);
  });

  test("repospec.json never carries OS-specific path separators", () => {
    const backslashPaths = [...native.matchAll(/"[^"\n]*\\\\[^"\n]*"/g)].map((m) => m[0]).filter((s) => /[\w-]\\\\[\w.-]/.test(s));
    expect(backslashPaths).toEqual([]);
  });

  test("every owned bun:sqlite handle is closed with close(true) so Windows can delete the index file", () => {
    const deferred = sources
      .filter((f) => /\b(?:db|handle|database)\.close\(\s*\)/.test(fs.readFileSync(path.join(ROOT, f), "utf8")))
      .sort();
    expect(sources.length).toBeGreaterThan(20);
    expect(deferred).toEqual([]);
  });

  test(".gitattributes pins LF for sources and fixtures and marks binaries", () => {
    const attrs = fs.readFileSync(path.join(ROOT, ".gitattributes"), "utf8");
    expect(attrs).toMatch(/^\* text=auto eol=lf$/m);
    for (const ext of ["png", "sqlite"]) expect(attrs).toMatch(new RegExp(`^\\*\\.${ext} binary$`, "m"));
  });
});
