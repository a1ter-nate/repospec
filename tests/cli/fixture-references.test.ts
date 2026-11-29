import { beforeAll, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const ROOT = path.resolve(import.meta.dir, "../..");

describe("no phantom fixtures (R1)", () => {
  let referenced: string[] = [];

  beforeAll(() => {
    const grep = execFileSync("git", ["grep", "-hoE", "[\"'`]tests/fixtures/[A-Za-z0-9._-]+", "--", "tests", "packages", "tools", "src"], { cwd: ROOT, encoding: "utf8" });
    referenced = [...new Set(grep.split("\n").filter(Boolean).map((m) => m.slice(1)))];
  });

  test("every tests/fixtures/<name> path referenced by tests and tools exists on disk", () => {
    expect(referenced.length).toBeGreaterThan(0);
    expect(referenced.filter((rel) => !fs.existsSync(path.join(ROOT, rel)))).toEqual([]);
  });
});
