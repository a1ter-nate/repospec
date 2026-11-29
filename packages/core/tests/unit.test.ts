import { describe, expect, test } from "bun:test";
import { createPluginHost, createState, diffSpecs, mergeFragments, State } from "@repospec/core";
import { Effect } from "effect";

describe("@repospec/core unit invariants (R2)", () => {
  test("State.create tracks revisions, replays cleanly, and PluginHost boots all 16 built-ins", async () => {
    const st = createState<string[], { push: (v: string) => void }>({
      name: "core.unit.list",
      initial: () => [],
      editor: (draft) => ({ push: (v) => { draft.push(v); } }),
    });
    expect(st.revision()).toBe(0);
    const reg = st.transform((e) => e.push("item"));
    expect(st.get()).toEqual(["item"]);
    expect(st.revision()).toBe(1);
    reg.dispose();
    expect(st.get()).toEqual([]);

    const seen: string[][] = [];
    const watched = createState<string[], { push: (v: string) => void }>({
      name: "core.unit.watched",
      initial: () => [],
      editor: (draft) => ({ push: (v) => { draft.push(v); } }),
      notify: (state) => { seen.push([...state]); },
    });
    const watchedReg = watched.transform((e) => e.push("x"));
    expect(seen).toEqual([["x"]]);
    const before = watched.revision();
    watchedReg.dispose();
    expect(seen).toEqual([["x"], []]);
    expect(watched.revision()).toBe(before + 2);
    watchedReg.dispose();
    expect(seen).toEqual([["x"], []]);
    expect(watched.revision()).toBe(before + 2);

    const merged = mergeFragments([{ nodes: [], edges: [], rules: [] }]);
    expect(merged.nodes).toEqual([]);
    expect(typeof diffSpecs).toBe("function");

    const host = await createPluginHost({ includeBuiltins: true });
    try {
      const list = host.list();
      expect(list.length).toBeGreaterThanOrEqual(16);
      expect(list.every((p) => p.status === "active")).toBe(true);
    } finally {
      await host.dispose();
    }
  });

  test("batched changes notify once after the batch, and shutdown silences the state", async () => {
    const seen: string[][] = [];
    const st = createState<string[], { push: (v: string) => void }>({
      name: "core.unit.batched",
      initial: () => [],
      editor: (draft) => ({ push: (v) => { draft.push(v); } }),
      notify: (state) => { seen.push([...state]); },
    });
    State.batchSync(() => {
      st.transform((e) => e.push("a"));
      State.batchSync(() => st.transform((e) => e.push("b")));
      expect(seen).toEqual([]);
    });
    expect(seen).toEqual([["a", "b"]]);

    const closing: string[][] = [];
    const closingState = createState<string[], { push: (v: string) => void }>({
      name: "core.unit.closing",
      initial: () => [],
      editor: (draft) => ({ push: (v) => { draft.push(v); } }),
      notify: (state) => { closing.push([...state]); },
    });
    await Effect.runPromise(Effect.scoped(State.shutdown(closingState.transformEffect((e) => e.push("late")))));
    closingState.reload();
    expect(closing).toEqual([]);
    expect(closingState.get()).toEqual([]);
  });
});
