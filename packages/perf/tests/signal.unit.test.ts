import { describe, expect, test } from "bun:test";
import { analyzeComplexityProfile, analyzeSourcePerformance } from "@repospec/perf";

const QUADRATIC_PATTERNS = new Set(["linear-lookup-in-loop", "nested-loop-join", "array-shift-unshift-in-loop", "spread-accumulator-in-reduce"]);

function quadraticHits(code: string, file = "src/orders.ts"): ReadonlyArray<{ readonly severity: string; readonly patternId: string }> {
  return analyzeSourcePerformance(code, file).filter((h) => QUADRATIC_PATTERNS.has(h.patternId));
}

function timeOf(code: string, symbol: string): string | undefined {
  return analyzeComplexityProfile(code, "src/walk.ts").find((p) => p.symbol === symbol)?.timeComplexity;
}

describe("@repospec/perf exponential-recursion and quadratic-hotspot signal", () => {
  test.each([
    {
      name: "binary tree walk over distinct children",
      symbol: "depth",
      code: "type Tree = { left?: Tree; right?: Tree }; export function depth(node: Tree | undefined): number { if (!node) return 0; return 1 + Math.max(depth(node.left), depth(node.right)); }",
    },
    {
      name: "binary tree walk that also steps a depth counter",
      symbol: "paint",
      code: "type Tree = { left?: Tree; right?: Tree }; export function paint(node: Tree | undefined, level: number): void { if (!node) return; paint(node.left, level + 1); paint(node.right, level + 1); }",
    },
    {
      name: "multi-child walk with a level counter",
      symbol: "gatherNodes",
      code: "type Item = { kids: Item[]; links: Item[] }; export function gatherNodes(item: Item, level: number, sink: Item[]): void { sink.push(item); item.kids.forEach((k) => gatherNodes(k, level + 1, sink)); for (const l of item.links) gatherNodes(l, level + 1, sink); }",
    },
    {
      name: "visited-set guarded dependency resolution",
      symbol: "resolve",
      code: "export function resolve(name: string, graph: Map<string, string[]>, seen: Set<string>): string[] { if (seen.has(name)) return []; seen.add(name); const deps = graph.get(name) ?? []; const direct = deps.flatMap((d) => resolve(d, graph, seen)); const optional = deps.flatMap((d) => resolve(`${d}?`, graph, seen)); return [name, ...direct, ...optional]; }",
    },
    {
      name: "size-split chunk sender (divide and conquer)",
      symbol: "sendChunk",
      code: "declare function transmit(items: string[]): void; const LIMIT = 500; export function sendChunk(items: string[]): void { if (items.length > LIMIT) { const half = Math.ceil(items.length / 2); sendChunk(items.slice(0, half)); sendChunk(items.slice(half)); return; } transmit(items); }",
    },
    {
      name: "single-path unwrapper with self-calls in exclusive branches",
      symbol: "unwrapValue",
      code: "export function unwrapValue(input: unknown): unknown { if (input instanceof Array) { return input.map((entry) => unwrapValue(entry)); } return typeof input === 'object' && input !== null && 'inner' in input ? unwrapValue((input as { inner: unknown }).inner) : input; }",
    },
    {
      name: "arithmetic self-calls behind an early return",
      symbol: "countdown",
      code: "export function countdown(n: number, odd: boolean): number { if (n <= 0) return 0; if (odd) return countdown(n - 1, false); return countdown(n - 2, true); }",
    },
    {
      name: "arithmetic self-calls in exclusive ternary arms",
      symbol: "stride",
      code: "export function stride(n: number, wide: boolean): number { return n <= 0 ? 0 : wide ? stride(n - 2, false) : stride(n - 1, true); }",
    },
    {
      name: "arithmetic self-calls in switch arms that break or return",
      symbol: "arm",
      code: "export function arm(n: number, k: number): number { let t = 0; switch (k) { case 0: return arm(n - 1, 1); case 1: t = arm(n - 2, 0); break; default: t = 0; } return t; }",
    },
    {
      name: "a loop that returns after its first recursive call",
      symbol: "extend",
      code: "declare function tryNext(item: string): Promise<string | null>; export async function extend(item: string, queue: string[], depth: number): Promise<void> { if (depth > 5) return; for (const next of queue) { const found = await tryNext(next); if (found) { await extend(found, queue, depth + 1); return; } } }",
    },
    {
      name: "self-calls that step different parameters",
      symbol: "split",
      code: "export function split(a: number, b: number): number { if (a <= 0 || b <= 0) return 1; return split(a - 1, 0) + split(0, b - 1); }",
    },
    {
      name: "a merge sort over two halves split at one midpoint",
      symbol: "msort",
      code: "declare function merge(a: number[], b: number[]): number[]; export function msort(items: number[]): number[] { if (items.length <= 1) return items; const mid = items.length >> 1; return merge(msort(items.slice(0, mid)), msort(items.slice(mid))); }",
    },
    {
      name: "a range sum over two halves",
      symbol: "sumHalves",
      code: "export function sumHalves(items: number[]): number { if (items.length === 1) return items[0] ?? 0; const mid = Math.floor(items.length / 2); return sumHalves(items.slice(0, mid)) + sumHalves(items.slice(mid)); }",
    },
    {
      name: "a children walk alongside a head slice",
      symbol: "flatten",
      code: "type N = { children: N[] }; export function flatten(nodes: N[]): number { if (nodes.length === 0) return 0; const [head] = nodes; return 1 + (head ? head.children.reduce((s, c) => s + flatten([c]), 0) : 0) + flatten(nodes.slice(1)); }",
    },
  ])("does not report $name as O(2^n)", ({ code, symbol }) => {
    const time = timeOf(code, symbol);
    expect(time).toBeDefined();
    expect(time).not.toBe("O(2^n)");
  });

  test.each([
    { name: "naive fibonacci", symbol: "fib", code: "export function fib(n: number): number { if (n <= 1) return n; return fib(n - 1) + fib(n - 2); }" },
    { name: "naive step counting", symbol: "count", code: "export function count(n: number): number { if (n < 0) return 0; if (n === 0) return 1; const one = count(n - 1); const two = count(n - 2); return one + two; }" },
    {
      name: "two-index LCS without memo",
      symbol: "lcs",
      code: "export function lcs(a: string, b: string, i: number, j: number): number { if (i === a.length || j === b.length) return 0; if (a[i] === b[j]) return 1 + lcs(a, b, i + 1, j + 1); return Math.max(lcs(a, b, i + 1, j), lcs(a, b, i, j + 1)); }",
    },
    { name: "method recursion through this", symbol: "paths", code: "export class Grid { paths(n: number): number { return n <= 1 ? 1 : this.paths(n - 1) + this.paths(n - 2); } }" },
    { name: "switch fall-through into a second call", symbol: "fall", code: "export function fall(n: number, k: number): number { let t = 0; switch (k) { case 1: t += fall(n - 1, k); case 2: t += fall(n - 2, k); break; } return t; }" },
    { name: "calls carrying literal path arguments", symbol: "trail", code: "export function trail(n: number, path: string[]): number { if (n <= 0) return 1; return trail(n - 1, [...path, 'L']) + trail(n - 2, [...path, 'R']); }" },
    { name: "nested arithmetic and negative literals", symbol: "hop", code: "export function hop(n: number, d: number): number { if (n <= 0) return 0; return hop(n - 1 - 1, -1) + hop(n - 1, d); }" },
    { name: "single self-call inside a loop (coin change)", symbol: "ways", code: "export function ways(n: number, coins: number[]): number { if (n === 0) return 1; if (n < 0) return 0; let total = 0; for (const c of coins) total += ways(n - c, coins); return total; }" },
    { name: "string-building arguments", symbol: "gen", code: "export function gen(n: number, s: string): string[] { if (n === 0) return [s]; return [...gen(n - 1, s + '('), ...gen(n - 1, s + ')')]; }" },
    { name: "accumulator method-call arguments", symbol: "routes", code: "export function routes(n: number, acc: number[]): number { if (n <= 0) return acc.length; return routes(n - 1, acc.concat(1)) + routes(n - 2, acc.concat(2)); }" },
    { name: "a local argument", symbol: "tally", code: "export function tally(n: number, seed: number): number { if (n <= 1) return seed; const next = seed + 1; return tally(n - 1, next) + tally(n - 2, next); }" },
    { name: "multiplied side arguments", symbol: "grow", code: "export function grow(n: number, k: number): number { if (n <= 0) return k; return grow(n - 1, k * 2) + grow(n - 2, k * 3); }" },
    { name: "a local alias of the stepped parameter", symbol: "alias", code: "export function alias(n: number): number { if (n <= 1) return n; const m = n - 1; return alias(m) + alias(m - 1); }" },
    { name: "an identifier that only looks like a cache", symbol: "fetchTree", code: "export function fetchTree(n: number, cacheDir: string): number { return n <= 1 ? 1 : fetchTree(n - 1, cacheDir) + fetchTree(n - 2, cacheDir); }" },
    { name: "a single stepping call inside a reduce callback", symbol: "ways", code: "export function ways(n: number, coins: number[]): number { if (n <= 0) return n === 0 ? 1 : 0; return coins.reduce((acc, c) => { return acc + ways(n - c, coins); }, 0); }" },
    { name: "a single stepping call inside a map callback", symbol: "ways2", code: "export function ways2(n: number, coins: number[]): number { if (n <= 0) return 1; return coins.map((c) => { const sub = ways2(n - c, coins); return sub; }).length; }" },
    { name: "calls sharing an identical descended argument", symbol: "fibd", code: "export function fibd(n: number, cfg: { base: number }): number { if (n <= 1) return 1; return fibd(n - 1, cfg.base as never) + fibd(n - 2, cfg.base as never); }" },
    { name: "a looped call stepping by the loop element", symbol: "combos", code: "export function combos(n: number, coins: number[], start: number): number { if (n === 0) return 1; let t = 0; for (const c of coins) if (c >= start && c <= n) t += combos(n - c, coins, c); return t; }" },
    { name: "subset enumeration with a scratch array", symbol: "subsets", code: "export function subsets(i: number, n: number, pick: number[], out: number[][]): void { if (i === n) { out.push([...pick]); return; } pick.push(i); subsets(i + 1, n, pick, out); pick.pop(); subsets(i + 1, n, pick, out); }" },
    { name: "a context Map read with a constant key", symbol: "grid", code: "export function grid(n: number, ctx: Map<string, number>): number { const scale = ctx.get('scale') ?? 1; if (n <= 1) { ctx.set('last', n); return scale; } return grid(n - 1, ctx) + grid(n - 2, ctx); }" },
    { name: "a non-memo wrapper around an arrow", symbol: "fw", code: "declare function wrap<T>(f: T): T; export const fw = wrap((n: number): number => (n <= 1 ? n : fw(n - 1) + fw(n - 2)));" },
    { name: "decode-ways over string slices", symbol: "decode", code: "export function decode(s: string): number { if (s.length === 0) return 1; if (s[0] === '0') return 0; let n = decode(s.slice(1)); if (s.length > 1 && Number(s.slice(0, 2)) <= 26) n += decode(s.slice(2)); return n; }" },
    { name: "subset-sum over array slices", symbol: "canSum", code: "export function canSum(nums: number[], t: number): boolean { if (t === 0) return true; if (nums.length === 0) return false; return canSum(nums.slice(1), t - (nums[0] ?? 0)) || canSum(nums.slice(1), t); }" },
    { name: "front and back slices of one string", symbol: "pp", code: "export function pp(s: string): number { if (s.length <= 1) return 0; return 1 + Math.min(pp(s.slice(1)), pp(s.slice(0, -1))); }" },
    { name: "substring and subarray steps", symbol: "trimWays", code: "export function trimWays(s: string, b: Uint8Array): number { if (s.length === 0 || b.length === 0) return 1; return trimWays(s.substring(1), b) + trimWays(s, b.subarray(1)); }" },
    { name: "an object spread with a stepped field", symbol: "solve", code: "type S = { n: number; k: number }; export function solve(state: S): number { if (state.n <= 1) return 1; return solve({ ...state, n: state.n - 1 }) + solve({ ...state, n: state.n - 2 }); }" },
  ])("still reports $name as O(2^n)", ({ code, symbol }) => {
    expect(timeOf(code, symbol)).toBe("O(2^n)");
  });

  test.each([
    { name: "a Map memo read and written in the function", symbol: "lcsMemo", code: "export function lcsMemo(a: string, b: string, i: number, j: number, memo: Map<string, number>): number { const k = `${i}:${j}`; const hit = memo.get(k); if (hit !== undefined) return hit; if (i === a.length || j === b.length) return 0; const v = Math.max(lcsMemo(a, b, i + 1, j, memo), lcsMemo(a, b, i, j + 1, memo)); memo.set(k, v); return v; }" },
    { name: "a closure array table", symbol: "steps", code: "const table: number[] = []; export function steps(n: number): number { if (n <= 1) return 1; if (table[n] !== undefined) return table[n]; table[n] = steps(n - 1) + steps(n - 2); return table[n]; }" },
    { name: "a memoize() wrapper around an arrow", symbol: "fm", code: "declare function memoize<T>(f: T): T; export const fm = memoize((n: number): number => (n <= 1 ? n : fm(n - 1) + fm(n - 2)));" },
  ])("treats $name as memoized", ({ code, symbol }) => {
    const time = timeOf(code, symbol);
    expect(time).toBeDefined();
    expect(time).not.toBe("O(2^n)");
  });

  test.each([
    { name: "an undeclared global list", code: "export function f(ids: string[]) { return ids.map((id) => USERS.find((u) => u.id === id)); }" },
    { name: "a mutated imported registry", code: "import { REGISTRY } from './registry'; export function f(names: string[]) { for (const n of names) if (!REGISTRY.includes(n)) REGISTRY.push(n); }" },
  ])("still ranks $name", ({ code }) => {
    expect(quadraticHits(code).length).toBeGreaterThan(0);
  });

  test.each([
    { name: "an inline literal array", code: "export function pick(xs: Array<{ kind: string }>) { return xs.filter((x) => ['a', 'b', 'c'].includes(x.kind)); }" },
    { name: "a module as-const tuple", code: "const KINDS = ['a', 'b'] as const; export function pick(xs: Array<{ kind: 'a' | 'b' }>) { return xs.filter((x) => KINDS.includes(x.kind)); }" },
    { name: "an upper-case constant bound to a literal list", code: "const ALLOWED_STATES = ['open', 'held']; export function pick(xs: Array<{ state: string }>) { return xs.filter((x) => ALLOWED_STATES.includes(x.state)); }" },
    { name: "a lower-case literal list", code: "const allowed = ['draft', 'sent']; export function pick(xs: Array<{ state: string }>) { const out = []; for (const x of xs) if (allowed.indexOf(x.state) >= 0) out.push(x); return out; }" },
    { name: "Object.values of an enum", code: "enum Color { Red = 'r', Blue = 'b' } export function pick(xs: Array<{ c: string }>) { return xs.filter((x) => Object.values(Color).some((v) => v === x.c)); }" },
    { name: "an outer literal list", code: "export function lookup(orders: Array<{ id: string }>) { return ['open', 'closed'].map((s) => orders.find((o) => o.id === s)); }" },
  ])("skips quadratic lookups over $name", ({ code }) => {
    expect(quadraticHits(code)).toHaveLength(0);
  });

  test.each([
    { name: "a non-I/O lookup in a CI/tooling path", file: "scripts/report.ts", code: "export function shared(ids: string[], rows: Array<{ id: string }>) { return rows.filter((r) => ids.includes(r.id)); }" },
    { name: "an untyped tiny-domain name", file: "src/talks.ts", code: "export function speakersFor(talks, locales) { const out = []; for (const t of talks) if (locales.indexOf(t.locale) >= 0) out.push(t); return out; }" },
    { name: "a tiny-domain sub-array of a typed element", file: "src/venues.ts", code: "type Venue = { currencies: string[] }; export function accepting(venues: Venue[], wanted: string[]) { return wanted.map((cur) => venues.filter((v) => v.currencies.indexOf(cur) !== -1)); }" },
    { name: "a per-item sub-array", file: "src/orders.ts", code: "export function withSku(orders: Array<{ lineItems: Array<{ sku: string }> }>, sku: string) { return orders.filter((o) => o.lineItems.some((li) => li.sku === sku)); }" },
    { name: "a collection of unknown origin", file: "src/orders.ts", code: "declare function build(): string[]; export function tag(orders: Array<{ id: string }>) { const lookup = build(); return orders.filter((o) => lookup.includes(o.id)); }" },
    { name: "Object.keys of a map filled in a loop", file: "src/orders.ts", code: "export function known(rows: Array<{ id: string }>, ids: string[]) { const byId: Record<string, unknown> = {}; for (const r of rows) byId[r.id] = r; return ids.filter((id) => Object.keys(byId).includes(id)); }" },
    { name: "a bare list() helper result", file: "src/orders.ts", code: "declare function list(x: unknown): string[]; export function f(orders: Array<{ notes: unknown; id: string }>) { return orders.filter((o) => list(o.notes).some((n) => n === o.id)); }" },
    { name: "a string search over file text", file: "src/check.ts", code: "import { readFile } from 'node:fs/promises'; export async function f(files: string[], needles: string[]) { const out = []; for (const file of files) for (const n of needles) if ((await readFile(file, 'utf8')).includes(n)) out.push(file); return out; }" },
    { name: "an imported upper-case constant as the outer list", file: "src/orders.ts", code: "import { ALL_KINDS } from './kinds'; export function f(kinds: string[]) { return ALL_KINDS.filter((k) => !kinds.includes(k)); }" },
    { name: "an imported upper-case data table", file: "src/orders.ts", code: "import { POSTAL_TABLE } from './data/postal'; export function f(addrs: Array<{ zip: string }>) { return addrs.filter((a) => POSTAL_TABLE.includes(a.zip)); }" },
  ])("down-ranks $name to medium (info)", ({ code, file }) => {
    const hits = quadraticHits(code, file);
    expect(hits.length).toBeGreaterThan(0);
    expect(hits.every((h) => h.severity === "medium")).toBe(true);
  });

  test.each([
    { name: "two awaited list queries", code: "declare const db: { list(c: string): Promise<Array<{ id: string; customerId: string }>> }; export async function join() { const orders = await db.list('orders'); const customers = await db.list('customers'); return orders.map((o) => customers.find((c) => c.id === o.customerId)); }" },
    { name: "plural array parameters in a for-of loop", code: "export function overlap(skus: string[], orders: Array<{ sku: string }>) { const out = []; for (const o of orders) if (skus.indexOf(o.sku) !== -1) out.push(o); return out; }" },
    { name: "snapshot docs", code: "declare const col: { get(): Promise<{ docs: Array<{ id: string }> }> }; export async function missing(existing: Array<{ id: string }>) { const snap = await col.get(); const out = []; for (const doc of snap.docs) if (!existing.some((e) => e.id === doc.id)) out.push(doc); return out; }" },
    { name: "a snapshot-named bare identifier", code: "export function stale(ids: string[], ordersSnapshot) { return ids.filter((id) => !ordersSnapshot.some((o) => o.id === id)); }" },
    { name: "dedupe into a growing output", code: "export function merge(a: Array<{ v: string }>, b: Array<{ v: string }>) { const merged = a.concat(b); const out: Array<{ v: string }> = []; for (const item of merged) if (out.findIndex((o) => o.v === item.v) === -1) out.push(item); return out; }" },
    { name: "a per-item sub-array inside a second loop", code: "export function ownersOf(tickets: Array<{ id: string }>, teams: Array<{ members: Array<{ ticketId: string }> }>) { const out = []; for (const t of tickets) for (const team of teams) if (team.members.some((m) => m.ticketId === t.id)) out.push(team); return out; }" },
    { name: "a seeded accumulator that grows", code: "export function uniq(users: Array<{ id: string }>) { const seen = [users[0]]; for (const u of users) if (!seen.includes(u)) seen.push(u); return seen; }" },
    { name: "a seeded accumulator grown through a helper", code: "declare function addTo(list: unknown[], x: unknown): void; declare const first: unknown; export function uniq(users: unknown[]) { const seen = [first]; for (const u of users) if (!seen.includes(u)) addTo(seen, u); return seen; }" },
    { name: "a real outer loop behind a literal middle loop", code: "export function cross(users: Array<{ id: string }>, orders: Array<{ uid: string }>) { for (const u of users) ['a', 'b'].forEach(() => orders.find((o) => o.uid === u.id)); }" },
    { name: "an upper-case name bound to an awaited query", code: "declare const db: { all(): Promise<Array<{ id: string }>> }; export async function f(xs: Array<{ id: string }>) { const ROWS = await db.all(); return xs.map((x) => ROWS.find((r) => r.id === x.id)); }" },
    { name: "a BFS queue seeded with the root", code: "type N = { children: N[] }; export function bfs(root: N) { const queue = [root]; let n = 0; while (queue.length > 0) { const cur = queue.shift(); n += 1; for (const c of cur?.children ?? []) queue.push(c); } return n; }" },
    { name: "array shift on an input queue", code: "export function drain(jobs: string[]) { let n = 0; while (jobs.length > 0) { jobs.shift(); n += 1; } return n; }" },
    { name: "an awaited list with a tiny-domain name", code: "declare const db: { list(): Promise<Array<{ id: string }>> }; export async function f(products: Array<{ optionId: string }>) { const options = await db.list(); return products.filter((p) => options.some((o) => o.id === p.optionId)); }" },
    { name: "awaited status rows", code: "declare const db: { list(): Promise<Array<{ code: string }>> }; export async function f(items: Array<{ code: string }>) { const statuses = await db.list(); return items.map((i) => statuses.find((s) => s.code === i.code)); }" },
    { name: "docs-derived tags", code: "declare const col: { get(): Promise<{ docs: Array<{ id: string }> }> }; export async function f(posts: Array<{ tagId: string }>) { const tags = (await col.get()).docs.map((d) => d.id); return posts.filter((p) => tags.includes(p.tagId)); }" },
    { name: "an array-typed name parameter", code: "export function f(posts: Array<{ author: string }>, authorHandles: string[]) { return posts.filter((p) => authorHandles.includes(p.author)); }" },
    { name: "array-typed columns crossed with rows", code: "type Col = { key: string }; export function f(rows: Array<Record<string, string>>, columns: Col[], keys: string[]) { return rows.map((r) => keys.map((k) => columns.find((c) => c.key === k))); }" },
    { name: "an upper-case list read from a file", code: "import fs from 'node:fs'; const BLOCKLIST = fs.readFileSync('block.txt', 'utf8').split('\\n'); export function f(emails: string[]) { return emails.filter((e) => !BLOCKLIST.includes(e)); }" },
    { name: "an upper-case list parsed from JSON", code: "import fs from 'node:fs'; const ALLOWED = JSON.parse(fs.readFileSync('allow.json', 'utf8')); export function f(ids: string[]) { return ids.filter((id) => ALLOWED.includes(id)); }" },
    { name: "an upper-case list required from JSON", code: "const KNOWN = require('./known.json'); export function f(ids: string[]) { return ids.filter((id) => KNOWN.includes(id)); }" },
    { name: "a large prop inside a JSX attribute", file: "src/Table.tsx", code: "type U = { id: string }; export function Table({ rows, users }: { rows: Array<{ ownerId: string }>; users: U[] }) { return <ul>{rows.map((row) => <li data-owner={users.find((u) => u.id === row.ownerId)?.id} />)}</ul>; }" },
    { name: "a large prop inside a JSX child", file: "src/Table.tsx", code: "type U = { id: string; name: string }; export function Table({ rows, users }: { rows: Array<{ ownerId: string }>; users: U[] }) { return <ul>{rows.map((row) => <li>{users.find((u) => u.id === row.ownerId)?.name}</li>)}</ul>; }" },
    { name: "a plural this property", code: "export class Store { records: Array<{ id: string }> = []; pick(ids: string[]) { return ids.map((id) => this.records.find((r) => r.id === id)); } }" },
    { name: "a list-loading call", code: "import { loadInvoices } from './billing'; export function f(refs: string[]) { const invoices = loadInvoices(); return refs.map((r) => invoices.find((inv) => inv.ref === r)); }" },
    { name: "a local array type alias", code: "type Catalog = Array<{ sku: string }>; export function f(catalog: Catalog, wanted: string[]) { return wanted.map((w) => catalog.find((c) => c.sku === w)); }" },
    { name: "an I/O lookup in a backfill script", file: "scripts/backfill.ts", code: "declare const db: { list(): Promise<Array<{ id: string }>> }; export async function run(ids: string[]) { const rows = await db.list(); return ids.filter((id) => !rows.some((r) => r.id === id)); }" },
    { name: "an imported namespace-like root", code: "import { DB } from './db'; export function f(ids: string[]) { return ids.map((id) => DB.users.find((u) => u.id === id)); }" },
    { name: "a config chain", code: "import { CONFIG } from './config'; export function f(items: Array<{ id: string }>) { return items.filter((i) => CONFIG.allowedIds.includes(i.id)); }" },
    { name: "a namespace import chain", code: "import * as S from './store'; export function f(ids: string[]) { return ids.map((id) => S.users.find((u) => u.id === id)); }" },
    { name: "a plural property on a nested this-chain", code: "export class Svc { store = { members: [] as Array<{ id: string }> }; pick(ids: string[]) { return ids.map((id) => this.store.members.find((m) => m.id === id)); } }" },
    { name: "a synchronous prepared-statement query", code: "declare const db: { prepare(sql: string): { all(): Array<{ id: string }> } }; export function f(ids: string[]) { const found = db.prepare('select id from t').all(); return ids.filter((id) => found.some((r) => r.id === id)); }" },
    { name: "a bare list() call that is not a local helper", code: "import { list } from './api'; export function f(ids: string[]) { const people = list('people'); return ids.map((id) => people.find((p) => p.id === id)); }" },
    { name: "file text split from a variable", code: "import { readFile } from 'node:fs/promises'; export async function f(emails: string[]) { const text = await readFile('deny.txt', 'utf8'); const deny = text.split('\\n'); return emails.filter((e) => !deny.includes(e)); }" },
    { name: "JSON parsed from a file-text variable", code: "import fs from 'node:fs'; export function f(ids: string[]) { const raw = fs.readFileSync('allow.json', 'utf8'); const allow = JSON.parse(raw); return ids.filter((id) => allow.includes(id)); }" },
    { name: "an imported plural array type alias", code: "import type { Catalog } from './types'; export function f(catalog: Catalog, wanted: string[]) { return wanted.map((w) => catalog.find((c) => c.sku === w)); }" },
    { name: "a package-level src folder named like tooling", file: "packages/tools/src/x.ts", code: "export function shared(ids: string[], rows: Array<{ id: string }>) { return rows.filter((r) => ids.includes(r.id)); }" },
    { name: "an infra package with a src folder", file: "packages/infra/src/x.ts", code: "export function shared(ids: string[], rows: Array<{ id: string }>) { return rows.filter((r) => ids.includes(r.id)); }" },
    { name: "an I/O element's sub-array", code: "declare const db: { list(): Promise<Array<{ tags: string[] }>> }; export async function f(tag: string) { const posts = await db.list(); return posts.filter((p) => p.tags.includes(tag)); }" },
    { name: "a tools folder inside an app's src", file: "src/agent/tools/rank.ts", code: "export function shared(ids: string[], rows: Array<{ id: string }>) { return rows.filter((r) => ids.includes(r.id)); }" },
    { name: "a tools folder under a server src", file: "server/src/tools/merge.ts", code: "export function shared(ids: string[], rows: Array<{ id: string }>) { return rows.filter((r) => ids.includes(r.id)); }" },
    { name: "a singular class field typed as an array", code: "export class Worker { queue: Array<{ id: string }> = []; waiting(ids: string[]) { return ids.filter((id) => this.queue.some((j) => j.id === id)); } }" },
    { name: "an annotated local array", code: "type Row = { id: string }; declare function applyFilters(): Row[]; export function f(ids: string[]) { const visible: Row[] = applyFilters(); return ids.map((id) => visible.find((r) => r.id === id)); }" },
    { name: "an inner index loop with a cached length", code: "type R = { id: string }; export function common(a: R[], b: R[]) { let n = 0; for (let i = 0; i < a.length; i++) { for (let j = 0, m = b.length; j < m; j++) { if (a[i].id === b[j].id) n += 1; } } return n; }" },
    { name: "a lookup inside a non-element arrow in a loop", code: "declare function limit<T>(f: () => T): T; export function f(ids: string[], users: Array<{ id: string }>) { return ids.map((id) => limit(() => users.find((u) => u.id === id))); }" },
    { name: "a plural sub-array of a found element", code: "export function starred(users: Array<{ id: string; starredItemIds: string[] }>, uid: string, items: Array<{ id: string }>) { const user = users.find((u) => u.id === uid); return items.filter((it) => user?.starredItemIds.includes(it.id)); }" },
  ])("keeps $name at high (warn)", ({ code, file }) => {
    expect(quadraticHits(code, file).some((h) => h.severity === "high")).toBe(true);
  });
});
