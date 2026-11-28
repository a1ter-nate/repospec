import { afterAll, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { internalSpecifierMatcher, leakedTypeSource, stripJsonc } from "../src/leakSource.ts";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "repospec-leak-source-"));
fs.writeFileSync(
  path.join(tmp, "tsconfig.json"),
  JSON.stringify({ compilerOptions: { paths: { "app/*": ["./src/*"] } } }),
);
const internal = internalSpecifierMatcher(tmp, ["@demo/db"]);

const CASES: ReadonlyArray<[string, string, string, string | null]> = [
  ["named import", `import { AxiosResponse } from "axios";`, "AxiosResponse", "axios"],
  ["type import", `import type { AxiosResponse } from "axios";`, "AxiosResponse", "axios"],
  ["default import", `import Stripe from "stripe";`, "Stripe.Customer", "stripe"],
  ["namespace import", `import * as Stripe from "stripe";`, "Stripe.Customer", "stripe"],
  ["aliased import", `import { Pool as PgPool } from "pg";`, "PgPool", "pg"],
  [
    "subpath import",
    `import type { AxiosResponse } from "axios/index";`,
    "AxiosResponse",
    "axios/index",
  ],
  ["require binding", `const Stripe = require("stripe");`, "Stripe.Customer", "stripe"],
  [
    "require destructuring",
    `const { Octokit } = require("@octokit/rest");`,
    "Octokit",
    "@octokit/rest",
  ],
  [
    "require rename binds the local name",
    `const { Firestore: Fs } = require("@acme/docstore");`,
    "Fs",
    "@acme/docstore",
  ],
  [
    "require rename hides the original name",
    `const { Firestore: Fs } = require("@acme/docstore");`,
    "Firestore",
    null,
  ],
  ["not imported", `import { z } from "zod";`, "Firestore", null],
  ["relative import", `import type { AxiosResponse } from "./http";`, "AxiosResponse", null],
  ["absolute import", `import type { AxiosResponse } from "/opt/http";`, "AxiosResponse", null],
  ["node import", `import type { AxiosResponse } from "node:http";`, "AxiosResponse", null],
  ["tilde alias", `import type { AxiosResponse } from "~/lib/http";`, "AxiosResponse", null],
  ["at alias", `import type { AxiosResponse } from "@/lib/http";`, "AxiosResponse", null],
  ["hash import", `import type { AxiosResponse } from "#lib/http";`, "AxiosResponse", null],
  ["tsconfig paths alias", `import type { AxiosResponse } from "app/http";`, "AxiosResponse", null],
  ["workspace package", `import type { AxiosResponse } from "@demo/db";`, "AxiosResponse", null],
  [
    "workspace subpath",
    `import type { AxiosResponse } from "@demo/db/http";`,
    "AxiosResponse",
    null,
  ],
];

describe("leakedTypeSource", () => {
  afterAll(() => {
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  test.each(CASES)("%s", (_label, text, leaked, expected) => {
    expect(leakedTypeSource(text, leaked, internal)).toBe(expected);
  });
});

const roots: string[] = [];

function matcherFor(files: Record<string, string>, unitDirs: readonly string[] = []) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "repospec-tsconfig-"));
  roots.push(root);
  for (const [rel, content] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
    fs.writeFileSync(path.join(root, rel), content);
  }
  return internalSpecifierMatcher(root, [], unitDirs);
}

const TSCONFIG_CASES: ReadonlyArray<[string, Record<string, string>, readonly string[], string]> = [
  [
    "trailing commas",
    { "tsconfig.json": '{"compilerOptions": {"paths": {"tc/*": ["./x/*"],},},}' },
    [],
    "tc/http",
  ],
  [
    "inline line comment",
    { "tsconfig.json": '{"compilerOptions": {"paths": {"ic/*": ["./x/*"]} // aliases\n}}' },
    [],
    "ic/http",
  ],
  [
    "block comment",
    {
      "tsconfig.json": '/* shared */ {"compilerOptions": {/* map */ "paths": {"bc/*": ["./x/*"]}}}',
    },
    [],
    "bc/http",
  ],
  [
    "comment markers inside strings",
    { "tsconfig.json": '{"compilerOptions": {"paths": {"sl/*": ["./a//b/*", "./c/*/d"]}}}' },
    [],
    "sl/http",
  ],
  [
    "relative extends",
    {
      "tsconfig.json": '{"extends": "./config/paths", "compilerOptions": {"strict": true}}',
      "config/paths.json": '{"compilerOptions": {"paths": {"ex/*": ["../x/*"]}}}',
    },
    [],
    "ex/http",
  ],
  [
    "root tsconfig.base.json",
    {
      "tsconfig.base.json": '{"compilerOptions": {"paths": {"@org/ui": ["libs/ui/src/index.ts"]}}}',
    },
    [],
    "@org/ui",
  ],
  [
    "per-unit alias",
    { "apps/web/tsconfig.json": '{"compilerOptions": {"paths": {"web/*": ["./src/*"]}}}' },
    ["apps/web"],
    "web/http",
  ],
  [
    "bare import under baseUrl",
    {
      "tsconfig.json": '{"compilerOptions": {"baseUrl": "src"}}',
      "src/models/user.ts": "export {};\n",
    },
    [],
    "models/user",
  ],
];

const MORE_TSCONFIG_CASES: ReadonlyArray<[string, Record<string, string>, string]> = [
  [
    "bare import of a file under baseUrl",
    {
      "tsconfig.json": '{"compilerOptions": {"baseUrl": "src"}}',
      "src/settings.ts": "export {};\n",
    },
    "settings",
  ],
  [
    "baseUrl inherited through extends",
    {
      "tsconfig.json": '{"extends": "./tsconfig.shared.json"}',
      "tsconfig.shared.json": '{"compilerOptions": {"baseUrl": "./lib"}}',
      "lib/money/index.ts": "export {};\n",
    },
    "money",
  ],
  [
    "array extends",
    {
      "tsconfig.json": '{"extends": ["./one.json", "./two.json"]}',
      "one.json": "{}",
      "two.json": '{"compilerOptions": {"paths": {"ar/*": ["./x/*"]}}}',
    },
    "ar/http",
  ],
];

describe("internalSpecifierMatcher tsconfig parsing", () => {
  afterAll(() => {
    for (const root of roots) fs.rmSync(root, { recursive: true, force: true });
  });

  test.each(TSCONFIG_CASES)("treats an alias as internal: %s", (_label, files, unitDirs, spec) => {
    expect(matcherFor(files, unitDirs)(spec)).toBe(true);
  });

  test.each(MORE_TSCONFIG_CASES)("treats an alias as internal: %s", (_label, files, spec) => {
    expect(matcherFor(files)(spec)).toBe(true);
  });

  test("keeps vendor packages external when baseUrl is set", () => {
    const isInternal = matcherFor({
      "tsconfig.json": '{"compilerOptions": {"baseUrl": "src"}}',
      "src/models/user.ts": "",
    });
    expect(isInternal("stripe")).toBe(false);
  });

  test("stops at the extends depth cap on a cycle", () => {
    const isInternal = matcherFor({ "tsconfig.json": '{"extends": "./tsconfig.json"}' });
    expect(isInternal("stripe")).toBe(false);
  });

  test.each([
    [5, true],
    [6, false],
  ])("follows an extends chain of %i levels: %p", (levels, followed) => {
    const files: Record<string, string> = {
      "tsconfig.json": '{"extends": "./c1.json"}',
    };
    for (let i = 1; i < levels; i += 1) files[`c${i}.json`] = `{"extends": "./c${i + 1}.json"}`;
    files[`c${levels}.json`] = '{"compilerOptions": {"paths": {"deep/*": ["./x/*"]}}}';
    expect(matcherFor(files)("deep/http")).toBe(followed);
  });

  test("lets the later array extends entry and then the config itself win", () => {
    const isInternal = matcherFor(
      {
        "tsconfig.json": '{"extends": ["./one.json", "./two.json"]}',
        "one.json": '{"compilerOptions": {"paths": {"first/*": ["./x/*"]}}}',
        "two.json": '{"compilerOptions": {"paths": {"second/*": ["./x/*"]}}}',
        "apps/api/tsconfig.json":
          '{"extends": "./base.json", "compilerOptions": {"paths": {"own/*": ["./x/*"]}}}',
        "apps/api/base.json": '{"compilerOptions": {"paths": {"parent/*": ["./x/*"]}}}',
      },
      ["apps/api"],
    );
    expect([
      isInternal("first/a"),
      isInternal("second/a"),
      isInternal("own/a"),
      isInternal("parent/a"),
    ]).toEqual([false, true, true, false]);
  });

  test("strips comments and trailing commas but keeps strings intact", () => {
    expect(JSON.parse(stripJsonc('{"a": "x//y", /* c */ "b": [1, 2,], // d\n}'))).toEqual({
      a: "x//y",
      b: [1, 2],
    });
  });
});
