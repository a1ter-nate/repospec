# Changelog

## 5.0.38 (unreleased)

Changes since the last npm release, 5.0.37.

### New SQL rules

These rule files ship in `rules/` and `dist/perf-rules/`. None of them were in the 5.0.37 tarball.

- `sql:parnas-secret-leak`: internal database or vendor types leaked in a public API (`rules/uncomplect/01-parnas-secret-leak.sql`)
- `sql:disjoint-caller-cohesion`: grab-bag file serving unrelated callers
- `sql:invisible-coupling`: files that always change together without an explicit link
- `sql:unstable-interface`: widely used core file that changes too often
- `sql:crossing-hub`: overloaded central hub file
- `sql:unhealthy-hierarchy`: deep class inheritance chain
- `sql:near-duplicate-types`: duplicate data shapes and field-copying mappers
- `sql:passthrough-wrapper`: empty pass-through wrapper class
- `sql:projection-authority-leak`: view formatter or projection that mutates saved data
- `sql:paved-path-and-retiring`: competing libraries, or retired code that is still imported
- `sql:iac-undeclared-deploy-input`: cloud resource controlled by an undocumented deploy flag
- `ddia:derived-state-sync`: summary or cached field kept in sync by hand across files
- `ddia:io-inside-transaction`: slow external API call inside an open database transaction
- `ddia:cloud-resilience-hazards`: retries without duplicate protection, and unbounded list queries
- `perf:quadratic-hotspots`: nested loop work that slows down as data grows
- `perf:exponential-recursion`: recursive branching without caching

### Renamed

- `rules/01-layer-bypass-firestore.sql` is now `rules/01-layer-bypass-datastore.sql`. The rule id `sql:layer-bypass-datastore` stays the same.

### CLI

- `repospec --version` reads the version from the installed `package.json` at runtime and prints the install path: `repospec v5.0.38 (/path/to/repospec)`. 5.0.37 printed a hardcoded `5.0.7`.
- `repospec.sqlite` now has a `generatorVersion` row in `meta`. `repospec.json` does not record the generator version. That file must stay byte-identical for the same commit, and including the version would change its digest on every tool upgrade even when the repo has not changed.
- The package `bin` is now `bin/repospec.mjs`. It loads the bundled `dist/` CLI. Under Node it exits with code 1 before loading any `bun:` module and prints `repospec requires Bun >= 1.2 (running under Node vX) … run with 'bunx repospec ...'`. Loading `dist/cli.mjs` in Node directly still fails with `ERR_UNSUPPORTED_ESM_URL_SCHEME`, because the index uses `bun:sqlite`. Bun versions older than 1.2 are rejected the same way.
- The README explains how to find and fix a stale `bunx` build.
