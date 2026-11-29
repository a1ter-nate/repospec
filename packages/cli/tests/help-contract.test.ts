import { describe, expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { listCommandShapes, tokenizeCommandLine, validateDocCommand } from "../src/docCommands.ts";

const shapes = listCommandShapes();

const describedText = (description: unknown): string => {
  if (typeof description === "string") return description;
  if (typeof description === "object" && description !== null && "value" in description) {
    const value = (description as { readonly value?: unknown }).value;
    return typeof value === "string" ? value : "";
  }
  return "";
};

describe("every repospec subcommand is self-documenting (R2)", () => {
  test("the command tree is non-trivial", () => {
    expect(shapes.length).toBeGreaterThanOrEqual(19);
  });

  for (const shape of shapes) {
    test(`${shape.name}: description, examples, and a description on every flag and argument`, () => {
      expect(shape.description?.trim().length ?? 0).toBeGreaterThan(10);
      expect(shape.examples.length).toBeGreaterThanOrEqual(1);
      const undocumented = [...shape.flags.map((f) => `--${f.name}`), ...shape.args.map((a) => `<${a.name}>`)].filter((_, i) => {
        const param = i < shape.flags.length ? shape.flags[i] : shape.args[i - shape.flags.length];
        return describedText(param?.description).trim().length < 8;
      });
      expect(undocumented).toEqual([]);
    });

    test(`${shape.name}: every --help example parses against the real command tree`, () => {
      for (const example of shape.examples) {
        const tokens = tokenizeCommandLine(example.command);
        expect(tokens[1]).toBe(shape.name);
        expect({ example: example.command, problems: validateDocCommand(tokens, shapes) }).toEqual({ example: example.command, problems: [] });
        expect(example.description?.trim().length ?? 0).toBeGreaterThan(5);
      }
    });
  }
});

describe("doc command validator catches drift (R2 tests-as-data)", () => {
  const cases: ReadonlyArray<readonly [string, string | null]> = [
    ["repospec generate . --out ./out/x", null],
    ["repospec generate . --oot ./out/x", "no flag --oot"],
    ["repospec genrate .", "unknown subcommand"],
    ["repospec generate", "needs 1 positional"],
    ["repospec generate . extra", "at most 1 positional"],
    ["repospec check . --json false", null],
    ["repospec query ./out/x \"select 1\"", null],
    ["repospec --version", null],
    ["repospec generate . --out", "needs a value"],
  ];
  for (const [line, expected] of cases) {
    test(line, () => {
      const joined = validateDocCommand(tokenizeCommandLine(line), shapes).join("\n");
      expect(expected === null ? joined : joined.includes(expected)).toBe(expected === null ? "" : true);
    });
  }

  test("tokenizer keeps quoted SQL as one argument and tolerates CRLF", () => {
    expect(tokenizeCommandLine("repospec query db \"select a, b from t\"\r")).toEqual(["repospec", "query", "db", "select a, b from t"]);
    expect(tokenizeCommandLine("repospec aggregate a b --name 'platform mesh'")).toEqual(["repospec", "aggregate", "a", "b", "--name", "platform mesh"]);
  });
});

describe("runtime failures keep their exit code (R1)", () => {
  test("no CLI module wraps thrown errors as bare usage errors; they go through runtimeFailure", () => {
    const srcDir = path.join(import.meta.dir, "../src");
    const offenders = fs
      .readdirSync(srcDir)
      .filter((f) => f.endsWith(".ts"))
      .filter((f) => /new CliUsageError\(\{\s*message:\s*err instanceof Error \? err\.message : String\(err\)\s*\}\)/.test(fs.readFileSync(path.join(srcDir, f), "utf8")));
    expect(offenders).toEqual([]);
  });
});
