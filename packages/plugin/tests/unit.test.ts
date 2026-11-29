import { describe, expect, test } from "bun:test";
import {
  buildRepoSpecJsonSchema,
  createEmptyAst,
  diffFactSets,
  fromPromise,
  inferNodeRole,
  isSecretEnvName,
  Plugin,
  resolveLayerSemantics,
} from "@repospec/plugin";

const fact = (kind: string, key: string) => ({ extractorId: "a", kind, key, file: "f.ts", line: 1, unit: "u", payload: {} });

describe("@repospec/plugin SDK unit invariants (R2)", () => {
  test("define, fromPromise, taxonomy, diffFactSets, and JSON schema work standalone", () => {
    const p = Plugin.define({ id: "sdk.unit.test", setup() {} });
    const adapted = fromPromise(p);
    expect(typeof adapted.effect).toBe("function");
    expect(adapted.id).toBe("sdk.unit.test");
    expect(createEmptyAst().files).toEqual([]);
    expect(resolveLayerSemantics("service", "domain").rank).toBeGreaterThanOrEqual(0);
    expect(buildRepoSpecJsonSchema().type).toBe("object");
    const diff = diffFactSets(
      [{ extractorId: "a", kind: "k", key: "1", file: "f.ts", line: 1, unit: "u", payload: {} }],
      [{ extractorId: "a", kind: "k", key: "2", file: "f.ts", line: 2, unit: "u", payload: {} }],
      "k",
    );
    expect(diff.added.length).toBe(1);
    expect(diff.removed.length).toBe(1);
  });

  test("diffFactSets with a kind ignores facts of other kinds", () => {
    const diff = diffFactSets([fact("k", "1"), fact("other", "x")], [fact("k", "1"), fact("other", "y")], "k");
    expect(diff).toEqual({ kind: "k", added: [], removed: [], unchangedCount: 1 });
    const all = diffFactSets([fact("k", "1"), fact("other", "x")], [fact("k", "1"), fact("other", "y")]);
    expect([all.added.length, all.removed.length, all.unchangedCount]).toEqual([1, 1, 1]);
  });

  test.each([
    ["STRIPE_SECRET", true],
    ["SIGNING_KEY", true],
    ["DATABASE_URL", true],
    ["SERVICE_PORT", false],
    ["API_TOKEN_URL", false],
    ["LOG_LEVEL", false],
  ] as const)("isSecretEnvName(%s) is %p", (name, expected) => {
    expect(isSecretEnvName(name)).toBe(expected);
  });

  test.each([
    ["iac_resource", {}, "iac"],
    ["iac_container", {}, "iac"],
    ["iac_datastore_rule", {}, "iac"],
    ["iac_resource", { plane: "network" }, "ingress"],
    ["code_layer", {}, "layer"],
    ["domain_area", {}, "domain"],
  ] as const)("inferNodeRole(%s, %o) is %s", (kind, meta, expected) => {
    expect(inferNodeRole(kind, meta)).toBe(expected);
  });
});
