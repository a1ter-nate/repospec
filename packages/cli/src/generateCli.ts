import path from "node:path";
import { createPluginHost, runGenerateRepoSpec, serializeSpec } from "@repospec/core";
import { generateRepoSpecEffect, RepoFs } from "@repospec/core/effect";
import { buildRepoSpecJsonSchema, type StorageMode } from "@repospec/plugin";
import {
  buildArchTimeline,
  renderVisualHtml,
  runCommitDiffWorktrees,
  type ArchTimelineData,
  type CommitArchDiff,
  type ReportCustomization,
} from "@repospec/plugin-studio";
import { Effect, Option } from "effect";
import { Command, Flag } from "effect/cli";
import { examplesFor } from "./cliExamples.ts";
import { CliParams, requireGitRange, runtimeFailure } from "./cliParams.ts";
import { buildPluginOperations } from "./jellyCli.ts";

const printJson = (value: unknown): Effect.Effect<void> =>
  Effect.sync(() => {
    console.log(JSON.stringify(value, null, 2));
  });

export function resolveGenerateOutDir(params: {
  readonly repoDir: string;
  readonly explicitOut?: string;
  readonly inPlace: boolean;
  readonly storageMode: StorageMode;
  readonly hasExistingDotRepospec: boolean;
  readonly cwd?: string;
}): { readonly outDir: string; readonly outputHint?: string } {
  const absRepo = path.resolve(params.repoDir);
  if (params.explicitOut) return { outDir: params.explicitOut };
  if (params.inPlace || params.storageMode === "commit" || params.hasExistingDotRepospec) {
    return { outDir: path.join(absRepo, ".repospec") };
  }
  const baseCwd = params.cwd ?? process.cwd();
  return {
    outDir: path.join(baseCwd, "out", path.basename(absRepo)),
    outputHint: "Written outside the repo. Pass --in-place or --out .repospec (or create .repospec/) to refresh .repospec/ artifacts in place.",
  };
}

export const generateCmd = Command.make(
  "generate",
  {
    repoDir: CliParams.repoDir("repoDir", "Repository root to index"),
    out: Flag.optional(Flag.String("out")).pipe(Flag.withDescription("Output folder (default: ./out/<repo-name>, or <repo>/.repospec when it exists)")),
    mode: CliParams.choiceFlag("mode", ["artifact", "commit"], "artifact", "artifact = local build output; commit = write committed artifacts into <repo>/.repospec"),
    inPlace: Flag.withDefault(Flag.Boolean("in-place"), false).pipe(Flag.withDescription("Write into <repo>/.repospec instead of ./out/<repo-name>")),
    diff: Flag.optional(Flag.String("diff")).pipe(Flag.withDescription("Git range to overlay as an architecture diff, e.g. HEAD~1..HEAD")),
    timeline: Flag.optional(Flag.Int("timeline").pipe(Flag.filter((n) => n >= 1, () => "a positive number of commits"))).pipe(
      Flag.withDescription("Embed an architecture timeline over this many recent commits"),
    ),
    plugin: CliParams.pluginFlag(),
    disablePlugin: CliParams.disablePluginFlag(),
  },
  (cfg) =>
    Effect.gen(function* () {
      const repoFs = yield* RepoFs;
      const storageMode: StorageMode = cfg.mode;
      const diffRangeArg = Option.getOrUndefined(cfg.diff);
      if (diffRangeArg) yield* requireGitRange(cfg.repoDir, diffRangeArg, "generate --diff");
      if (Option.isSome(cfg.timeline)) yield* requireGitRange(cfg.repoDir, "HEAD", "generate --timeline");
      const dotRepospecPath = path.join(path.resolve(cfg.repoDir), ".repospec");
      const hasExistingDotRepospec = yield* repoFs.exists(dotRepospecPath);
      const { outDir, outputHint } = resolveGenerateOutDir({
        repoDir: cfg.repoDir,
        explicitOut: Option.getOrUndefined(cfg.out),
        inPlace: cfg.inPlace,
        storageMode,
        hasExistingDotRepospec,
      });
      yield* repoFs.mkdir(outDir);
      const sqliteOut = path.join(outDir, "repospec.sqlite");

      const ops = buildPluginOperations(Option.getOrUndefined(cfg.plugin), Option.getOrUndefined(cfg.disablePlugin));
      const diffRange = diffRangeArg;
      const timelineCount = Option.getOrElse(cfg.timeline, () => 0);

      let commitDiff: CommitArchDiff | undefined;
      let timeline: ArchTimelineData | undefined;
      let htmlOutput = "";
      let genSpec;
      let genDigest = "";
      let genIds = "";
      let genSdk = "";

      if (ops.length > 0) {
        const res = yield* Effect.tryPromise({
          try: async () => {
            const host = await createPluginHost({ repoDir: cfg.repoDir, includeBuiltins: true, operations: ops });
            try {
              const scanRes = await host.scan(cfg.repoDir, { dbPath: sqliteOut, storageMode });
              const rendered = host.renderStudio({ ...scanRes, inline: false });
              return { scanRes, rendered };
            } finally {
              await host.dispose();
            }
          },
          catch: runtimeFailure,
        });
        genSpec = res.scanRes.spec;
        genDigest = res.scanRes.digest;
        genIds = res.scanRes.idsModule;
        genSdk = res.scanRes.sdkModule;
        htmlOutput = res.rendered;
      } else {
        let genRes;
        if (diffRange) {
          const diffOut = yield* Effect.tryPromise({
            try: () =>
              runCommitDiffWorktrees({
                repoDir: cfg.repoDir,
                rangeArg: diffRange,
                headSqliteOut: sqliteOut,
                generateFn: (dir, dbPath) => runGenerateRepoSpec(dir, storageMode, dbPath),
              }),
            catch: runtimeFailure,
          });
          genRes = { ...diffOut.head, repoExtensions: { studioCustomizations: [] as unknown[] } };
          commitDiff = diffOut.commitDiff;
        } else {
          genRes = yield* generateRepoSpecEffect(cfg.repoDir, storageMode, sqliteOut);
        }

        if (timelineCount > 0) {
          timeline = yield* Effect.tryPromise({
            try: () =>
              buildArchTimeline({
                repoDir: cfg.repoDir,
                count: timelineCount,
                generateFn: (dir, dbPath) => runGenerateRepoSpec(dir, storageMode, dbPath),
              }),
            catch: runtimeFailure,
          });
        }

        genSpec = genRes.spec;
        genDigest = genRes.digest;
        genIds = "idsModule" in genRes ? genRes.idsModule : "";
        genSdk = "sdkModule" in genRes ? genRes.sdkModule : "";
        const lastUi = genRes.repoExtensions.studioCustomizations.at(-1);
        const reportUi = lastUi && typeof lastUi === "object" ? (lastUi as ReportCustomization) : undefined;
        htmlOutput = renderVisualHtml(genSpec, genDigest, {
          inline: false,
          drilldown: genRes.drilldown,
          commitDiff,
          timeline,
          ui: reportUi,
        });
      }

      const specOut = path.join(outDir, "repospec.json");
      const schemaOut = path.join(outDir, "repospec.schema.json");
      const idsOut = path.join(outDir, "repospec.ids.ts");
      const sdkOut = path.join(outDir, "repospec.sdk.ts");
      const htmlOut = path.join(outDir, "repospec.html");

      yield* Effect.all(
        [
          repoFs.writeText(specOut, serializeSpec(genSpec)),
          repoFs.writeText(schemaOut, `${JSON.stringify(buildRepoSpecJsonSchema(), null, 2)}\n`),
          repoFs.writeText(idsOut, genIds),
          repoFs.writeText(sdkOut, genSdk),
          repoFs.writeText(htmlOut, htmlOutput),
        ],
        { concurrency: 4 },
      );

      yield* printJson({
        repo: genSpec.repo.name,
        ecosystem: genSpec.repo.ecosystem,
        languages: genSpec.repo.languages,
        commitSha: genSpec.repo.commitSha,
        remote: genSpec.repo.remote,
        storageMode,
        digest: genDigest,
        verification: genSpec.verification,
        diagnostics: genSpec.diagnostics,
        summary: genSpec.summary,
        outputHint,
        artifacts: {
          spec: path.resolve(specOut),
          schema: path.resolve(schemaOut),
          sqlite: path.resolve(sqliteOut),
          ids: path.resolve(idsOut),
          sdk: path.resolve(sdkOut),
          html: path.resolve(htmlOut),
        },
      });
    }),
).pipe(
  Command.withDescription("Generate canonical RepoSpec IR, SQLite graph index, SDK, and visual Studio HTML."),
  Command.withExamples(examplesFor("generate")),
);

