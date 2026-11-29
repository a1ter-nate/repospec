import os from "node:os";
import fs from "node:fs";
import path from "node:path";
import { diffFactSets, queryFactsFromDb, runGenerateRepoSpec, serializeSpec, createPluginHost, type PluginOperation } from "@repospec/core";
import { ejectJellywareTarget, parseEjectTarget } from "@repospec/core/eject";
import { generateRepoSpecEffect, RepoFs, SqliteIndexService } from "@repospec/core/effect";
import { analyzeRepoFlowsWithPlugins } from "@repospec/flows";
import { renderFlowsHtmlReport } from "@repospec/flows/svg";
import { CliUsageError } from "@repospec/plugin";
import { runCommitDiffWorktrees } from "@repospec/plugin-studio";
import { Effect, Option } from "effect";
import { Argument, Command, Flag } from "effect/cli";
import { examplesFor } from "./cliExamples.ts";
import { CliParams, requireGitRange, runtimeFailure } from "./cliParams.ts";

const printJson = (value: unknown): Effect.Effect<void> =>
  Effect.sync(() => {
    console.log(JSON.stringify(value, null, 2));
  });

export function buildPluginOperations(pluginArg?: string, disableArg?: string): PluginOperation[] {
  const ops: PluginOperation[] = [];
  if (pluginArg) {
    for (const part of pluginArg.split(",").map((s) => s.trim()).filter(Boolean)) {
      ops.push({ type: "add", target: part });
    }
  }
  if (disableArg) {
    for (const part of disableArg.split(",").map((s) => s.trim()).filter(Boolean)) {
      ops.push({ type: "remove", target: part });
    }
  }
  return ops;
}

const EJECT_TARGETS = ["show-me", "report", "ci", "extractor", "facts", "rule", "all"] as const;

export const scanCmd = Command.make(
  "scan",
  {
    repoDir: CliParams.repoDirOrCwd("repoDir", "Repository root to scan"),
    out: CliParams.outFlag("<repo>/.repospec"),
    plugin: CliParams.pluginFlag(),
    disablePlugin: CliParams.disablePluginFlag(),
  },
  (cfg) =>
    Effect.gen(function* () {
      const repoFs = yield* RepoFs;
      const absRepo = path.resolve(cfg.repoDir);
      const outDir = path.resolve(
        Option.getOrUndefined(cfg.out) ?? path.join(absRepo, ".repospec"),
      );
      yield* repoFs.mkdir(outDir);
      const sqliteOut = path.join(outDir, "repospec.sqlite");
      const specOut = path.join(outDir, "repospec.json");
      const ops = buildPluginOperations(
        Option.getOrUndefined(cfg.plugin),
        Option.getOrUndefined(cfg.disablePlugin),
      );
      const res =
        ops.length > 0
          ? yield* Effect.tryPromise({
              try: async () => {
                const host = await createPluginHost({ repoDir: absRepo, includeBuiltins: true, operations: ops });
                try {
                  return await host.scan(absRepo, { dbPath: sqliteOut, storageMode: "artifact" });
                } finally {
                  await host.dispose();
                }
              },
              catch: runtimeFailure,
            })
          : yield* generateRepoSpecEffect(absRepo, "artifact", sqliteOut);
      yield* repoFs.writeText(specOut, serializeSpec(res.spec));
      yield* printJson({
        repo: res.spec.repo.name,
        digest: res.digest,
        factsCount: res.spec.extensions.facts.length,
        metricsCount: res.spec.extensions.metrics.length,
        extractors: res.spec.repo.extractors,
        artifacts: {
          spec: specOut,
          sqlite: sqliteOut,
        },
      });
    }),
).pipe(
  Command.withDescription("Run kernel scan + storage primitives only (IR + SQLite + custom facts, zero HTML UI)."),
  Command.withExamples(examplesFor("scan")),
);

export const factsCmd = Command.make(
  "facts",
  {
    target: Argument.String("dbOrRepo").pipe(
      Argument.withDescription("A repospec.sqlite file or generate --out folder, or a repository root to scan on the fly (default: current directory)"),
      Argument.withDefault("."),
      Argument.map((p) => (CliParams.isFile(path.join(p, "repospec.sqlite")) ? path.join(p, "repospec.sqlite") : p)),
      Argument.filter((p) => fs.existsSync(p), (p) => `an existing repospec.sqlite file or repository folder (got ${path.resolve(p)})`),
    ),
    kind: Flag.optional(Flag.String("kind")).pipe(Flag.withDescription("Only facts of this kind, e.g. feature_flag")),
    file: Flag.optional(Flag.String("file")).pipe(Flag.withDescription("Only facts found in this repo-relative file")),
    diff: Flag.optional(Flag.String("diff")).pipe(Flag.withDescription("Git range to diff facts across, e.g. HEAD~1..HEAD")),
    limit: Flag.withDefault(Flag.Int("limit").pipe(Flag.filter((n) => n >= 1, () => "a positive number")), 500).pipe(
      Flag.withDescription("Maximum rows to print (default: 500)"),
    ),
  },
  (cfg) =>
    Effect.gen(function* () {
      const kind = Option.getOrUndefined(cfg.kind);
      const file = Option.getOrUndefined(cfg.file);
      const diffRange = Option.getOrUndefined(cfg.diff);

      if (diffRange) {
        yield* requireGitRange(cfg.target, diffRange, "facts --diff");
        const result = yield* Effect.tryPromise({
          try: async () => {
            const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "repospec-facts-diff-"));
            try {
              const { base, head } = await runCommitDiffWorktrees({
                repoDir: cfg.target,
                rangeArg: diffRange,
                headSqliteOut: path.join(tmpDir, "head.sqlite"),
                generateFn: (dir, dbPath) => runGenerateRepoSpec(dir, "artifact", dbPath),
              });
              return diffFactSets(base.spec.extensions.facts, head.spec.extensions.facts, kind);
            } finally {
              fs.rmSync(tmpDir, { recursive: true, force: true });
            }
          },
          catch: runtimeFailure,
        });
        yield* printJson(result);
        return;
      }

      if (cfg.target.endsWith(".sqlite")) {
        const sqlite = yield* SqliteIndexService;
        const rows = yield* sqlite.withReadonlyDb(cfg.target, (db) =>
          Effect.sync(() => queryFactsFromDb(db, { kind, file, limit: cfg.limit })),
        );
        yield* printJson(rows);
        return;
      }

      const repoFs = yield* RepoFs;
      const facts = yield* Effect.scoped(
        Effect.gen(function* () {
          const tmpDir = yield* repoFs.withTempDir("repospec-facts-");
          const { spec } = yield* generateRepoSpecEffect(cfg.target, "artifact", path.join(tmpDir, "facts.sqlite"));
          return spec.extensions.facts
            .filter((f) => (!kind || f.kind === kind) && (!file || f.file === file))
            .slice(0, cfg.limit);
        }),
      );
      yield* printJson(facts);
    }),
).pipe(
  Command.withDescription("Query or diff extracted custom facts from repospec.sqlite or a repository."),
  Command.withExamples(examplesFor("facts")),
);

export const ejectCmd = Command.make(
  "eject",
  {
    target: Argument.Literals("target", EJECT_TARGETS).pipe(Argument.withDescription(`What to scaffold: ${EJECT_TARGETS.join(", ")}`)),
    repoDir: CliParams.repoDirOrCwd("repoDir", "Repository root that receives .repospec/"),
    force: Flag.withDefault(Flag.Boolean("force"), false).pipe(Flag.withDescription("Overwrite files that already exist")),
  },
  (cfg) =>
    Effect.gen(function* () {
      const parsed = parseEjectTarget(cfg.target);
      if (!parsed) {
        return yield* Effect.fail(
          new CliUsageError({
            message: "Invalid eject target. Choose one of: show-me, report, ci, extractor, facts, rule, all.",
          }),
        );
      }
      const res = ejectJellywareTarget(cfg.repoDir, parsed, cfg.force);
      yield* printJson(res);
    }),
).pipe(
  Command.withDescription("Scaffold editable jellyware overrides or custom extractors into .repospec/."),
  Command.withExamples(examplesFor("eject")),
);

export const flowsCmd = Command.make(
  "flows",
  {
    repoDir: CliParams.repoDirOrCwd("repoDir", "Repository root to trace"),
    out: Flag.optional(Flag.String("out")).pipe(Flag.withDescription("Folder for flows.html + flows.json (default: print a summary only)")),
    traces: CliParams.existingFileFlag("traces", "OpenTelemetry trace export (JSON) to overlay real timings"),
  },
  (cfg) =>
    Effect.gen(function* () {
      const repoFs = yield* RepoFs;
      const absRepo = path.resolve(cfg.repoDir);
      const tracesPath = Option.getOrUndefined(cfg.traces);
      const bundle = yield* Effect.tryPromise({
        try: () =>
          analyzeRepoFlowsWithPlugins(
            absRepo,
            tracesPath ? { telemetryPath: path.resolve(tracesPath) } : undefined,
          ),
        catch: runtimeFailure,
      });
      const outDirOpt = Option.getOrUndefined(cfg.out);
      let htmlOut: string | null = null;
      let jsonOut: string | null = null;
      if (outDirOpt) {
        const outDir = path.resolve(outDirOpt);
        yield* repoFs.mkdir(outDir);
        htmlOut = path.join(outDir, "flows.html");
        jsonOut = path.join(outDir, "flows.json");
        yield* repoFs.writeText(jsonOut, JSON.stringify(bundle, null, 2));
        yield* repoFs.writeText(
          htmlOut,
          renderFlowsHtmlReport(bundle, `RepoSpec Flows · ${path.basename(absRepo)}`, { repoDir: absRepo }),
        );
      }
      yield* printJson({
        repo: path.basename(absRepo),
        workFlowsCount: bundle.workFlows.length,
        entityLifecyclesCount: bundle.entityLifecycles.length,
        stateMachinesCount: bundle.stateMachines.length,
        asyncHandoffsCount: bundle.asyncHandoffs.length,
        hazardsCount: bundle.hazards.length,
        topFlows: bundle.workFlows.slice(0, 10).map((f) => ({
          id: f.id,
          name: f.name,
          file: f.file,
          line: f.line,
          serialAwaitCount: f.serialAwaitCount,
          hazards: f.hazards.map((h) => h.kind),
          telemetry: f.telemetry ?? null,
        })),
        artifacts: htmlOut && jsonOut ? { html: htmlOut, json: jsonOut } : null,
      });
    }),
).pipe(
  Command.withDescription("Analyze ordered work flows, data lifecycles, state machines, async handoffs, and DDIA hazards."),
  Command.withExamples(examplesFor("flows")),
);
