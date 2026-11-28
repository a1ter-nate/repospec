import { afterAll, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { internalSpecifierMatcher, leakedTypeSource } from "../src/leakSource.ts";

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
