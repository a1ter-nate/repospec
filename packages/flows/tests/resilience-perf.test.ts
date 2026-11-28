import { describe, expect, test } from "bun:test";
import { detectGunawiResilienceHazards } from "../src/internal/resilience/index.ts";

const SIZE = 300_000;

const ADVERSARIAL: Array<[string, string]> = [
  ["unterminated return-type annotations", "a(b): ".repeat(SIZE / 6)],
  ["import keywords without from", "import a b c d e f g\n".repeat(SIZE / 20)],
  ["BEGIN statements without COMMIT", "await c.query('BEGIN'); fetch(1);\n".repeat(SIZE / 35)],
  ["deeply nested retry loops", `${"for (let attempt = 0; attempt < 3; attempt++) {\n".repeat(SIZE / 120)}await api.post(u);\n`],
  ["unclosed document chains", ("x.doc(" + "a".repeat(250) + ".collection(q).get()\n").repeat(SIZE / 280)],
  ["regex-like slashes", "x=(" + "/[".repeat(SIZE / 2)],
];

describe("detectGunawiResilienceHazards finishes on 300KB adversarial input within the default test timeout", () => {
  test.each(ADVERSARIAL)("%s", (_label, text) => {
    expect(Array.isArray(detectGunawiResilienceHazards("src/adversarial.ts", text))).toBe(true);
  });
});
