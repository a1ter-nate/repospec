import fs from "node:fs";
import path from "node:path";
import { createPluginHost, runGenerateRepoSpec } from "@repospec/core";
import { checkRepoSpecEffect } from "@repospec/core/effect";
import { CliUsageError } from "@repospec/plugin";
import { renderVisualHtml } from "@repospec/plugin-studio";
import { runShowMeBundle } from "@repospec/show-me";
import { Effect, Option } from "effect";
import { Argument, Command, Flag } from "effect/cli";
import { examplesFor } from "./cliExamples.ts";
import { runAggregateCommand, runDiffViewCommand, runServeCommand, runTimelineCommand } from "./cliCommands.ts";
import { CliParams, quotePath, requireGitRange, runtimeFailure } from "./cliParams.ts";
import { generateCmd } from "./generateCli.ts";
import { buildPluginOperations, ejectCmd, factsCmd, flowsCmd, scanCmd } from "./jellyCli.ts";
import { querySubcommands } from "./queryCli.ts";
import { formatReportHintFooter, reportCmd } from "./reportCli.ts";

const printJson = (value: unknown): Effect.Effect<void> =>
  Effect.sync(() => {
    console.log(JSON.stringify(value, null, 2));
  });

const requireServeTarget = (target: string, watching: boolean): Effect.Effect<void, CliUsageError> =>
  Effect.suspend(() => {
    const abs = path.resolve(target);
    if (watching && (!fs.existsSync(abs) || CliParams.isDir(abs))) return Effect.void;
    const html = CliParams.isDir(abs) ? path.join(abs, "repospec.html") : abs;
    if (CliParams.isFile(html)) return Effect.void;
    const looksLikeRepo = CliParams.isDir(abs) && fs.readdirSync(abs).length > 0;
    const repo = looksLikeRepo ? quotePath(target) : ".";
    const out = looksLikeRepo || target === "." ? `./out/${path.basename(abs) || "my-repo"}` : quotePath(target);
    return Effect.fail(
      new CliUsageError({
        message: CliParams.isDir(abs) ? `No repospec.html in ${abs}.` : `${abs} does not exist.`,
        hint: `Generate a Studio first: repospec generate ${repo} --out ${out}, then: repospec serve ${out}. Or rebuild it live from source: repospec serve ${out} --watch ${repo}`,
      }),
    );
  });

const checkCmd = Command.make(
  "check",
  {
    repoDir: CliParams.repoDirOrCwd("repoDir", "Repository root to check"),
    spec: CliParams.specFileFlag("spec", "Committed spec for SHA-256 drift comparison"),
    allowFail: Flag.withDefault(Flag.Boolean("allow-fail"), false).pipe(Flag.withDescription("Exit 0 even when invariants or CI gates fail")),
    json: Flag.withDefault(Flag.Boolean("json"), true).pipe(Flag.withDescription("Emit machine-readable JSON output (default: true)")),
    maxPc: Flag.optional(Flag.Finite("max-pc")).pipe(Flag.withDescription("Fail when DSM Propagation Cost (PC%) exceeds this number, e.g. 25")),
    plugin: CliParams.pluginFlag(),
    disablePlugin: CliParams.disablePluginFlag(),
  },
  (cfg) =>
    Effect.gen(function* () {
      const ops = buildPluginOperations(
        Option.getOrUndefined(cfg.plugin),
        Option.getOrUndefined(cfg.disablePlugin),
      );
      const summary =
        ops.length > 0
          ? yield* Effect.tryPromise({
              try: async () => {
                const host = await createPluginHost({ repoDir: cfg.repoDir, includeBuiltins: true, operations: ops });
                try {
                  return await host.check(cfg.repoDir, {
                    specPath: Option.getOrUndefined(cfg.spec),
                    allowFail: cfg.allowFail,
                  });
                } finally {
                  await host.dispose();
                }
              },
              catch: runtimeFailure,
            })
          : yield* checkRepoSpecEffect({
              repoDir: cfg.repoDir,
              specPath: Option.getOrUndefined(cfg.spec),
              allowFail: cfg.allowFail,
            });
      const maxPc = Option.getOrUndefined(cfg.maxPc);
      if (maxPc !== undefined) {
        const scanRes = yield* Effect.tryPromise({
          try: () => runGenerateRepoSpec(cfg.repoDir, "artifact"),
          catch: runtimeFailure,
        });
        const pcMetric = scanRes.spec.extensions.metrics.find(
          (m) => m.scopeKind === "repo" && m.name === "dsm_propagation_cost_pct",
        )?.valueNum;
        if (pcMetric !== undefined && pcMetric > maxPc) {
          yield* printJson({ ...summary, ok: false, propagationCostPct: pcMetric, maxPc });
          return yield* Effect.fail(
            new CliUsageError({ message: `DSM Propagation Cost ${pcMetric}% exceeds --max-pc ${maxPc}%.`, exitCode: 1, hint: "Untangle module dependencies, or raise --max-pc deliberately." }),
          );
        }
      }
      if (cfg.json) {
        yield* printJson(summary);
      } else {
        yield* Effect.sync(() => {
          const statusLabel = summary.ok ? "PASS" : "FAIL";
          console.log(
            `RepoSpec check [${statusLabel}]: ${summary.verification.invariantsPassed} pass, ${summary.verification.invariantsWarned} warn, ${summary.verification.invariantsFailed} fail`,
          );
          for (const inv of summary.failedInvariants) {
            console.log(`  - [FAIL] ${inv.id}: ${inv.name} (${inv.count})`);
          }
          if (summary.verification.invariantsFailed > 0 || summary.verification.invariantsWarned > 0) {
            const firstRule = summary.failedInvariants[0]?.id ?? "<id>";
            console.log(formatReportHintFooter(firstRule, "<path:line>"));
          }
        });
      }
      if (!summary.ok) {
        return yield* Effect.fail(
          new CliUsageError({
            message: "RepoSpec verification check failed.",
            exitCode: 1,
            hint: "See failedInvariants above. Use --allow-fail to report without failing, or explain a file with: repospec explain <file> --db <out>",
          }),
        );
      }
    }),
).pipe(
  Command.withDescription("Evaluate architectural invariants and drift on a repository."),
  Command.withExamples(examplesFor("check")),
);

const diffViewCmd = Command.make(
  "diff-view",
  {
    repoDir: CliParams.repoDir("repoDir", "Git repository to compare"),
    range: Argument.optional(Argument.String("range")).pipe(Argument.withDescription("Git range, e.g. HEAD~1..HEAD or main..HEAD (default: HEAD~1..HEAD)")),
    out: CliParams.outFlag("./out/<repo-name>-diff"),
  },
  (cfg) =>
    requireGitRange(cfg.repoDir, Option.getOrUndefined(cfg.range), "diff-view").pipe(Effect.andThen(Effect.tryPromise({
      try: () =>
        runDiffViewCommand({
          repoDir: cfg.repoDir,
          rangeArg: Option.getOrUndefined(cfg.range),
          outDir:
            Option.getOrUndefined(cfg.out) ??
            path.join(process.cwd(), "out", `${path.basename(path.resolve(cfg.repoDir))}-diff`),
          generateFn: (dir, dbPath) => runGenerateRepoSpec(dir, "artifact", dbPath),
          renderHtmlFn: renderVisualHtml,
        }),
      catch: runtimeFailure,
    }))),
).pipe(
  Command.withDescription("Generate a visual architectural diff Studio bundle."),
  Command.withExamples(examplesFor("diff-view")),
);

const serveCmd = Command.make(
  "serve",
  {
    target: Argument.String("target").pipe(
      Argument.withDescription("A generate --out folder or its repospec.html (default: current directory)"),
      Argument.withDefault("."),
    ),
    port: Flag.optional(Flag.Int("port").pipe(Flag.filter((n) => n >= 0 && n <= 65535, () => "a TCP port between 0 and 65535"))).pipe(
      Flag.withDescription("Port to listen on (default: 4173, next free port if taken; 0 picks any free port)"),
    ),
    ollama: Flag.optional(Flag.String("ollama")).pipe(Flag.withDescription("Local Ollama base URL for the opt-in Ask Local AI button")),
    watch: CliParams.existingDirFlag("watch", "Repository to watch; the Studio is rebuilt when its files change"),
    diff: Flag.withDefault(Flag.Boolean("diff"), false).pipe(Flag.withDescription("With --watch, overlay uncommitted changes as an architecture diff")),
    plugin: CliParams.pluginFlag(),
    disablePlugin: CliParams.disablePluginFlag(),
  },
  (cfg) =>
    requireServeTarget(cfg.target, Option.isSome(cfg.watch)).pipe(Effect.andThen(Effect.tryPromise({
      try: async () => {
        const ops = buildPluginOperations(
          Option.getOrUndefined(cfg.plugin),
          Option.getOrUndefined(cfg.disablePlugin),
        );
        if (ops.length === 0) {
          return runServeCommand({
            target: cfg.target,
            port: Option.getOrUndefined(cfg.port),
            ollamaUrl: Option.getOrUndefined(cfg.ollama),
            watchRepo: Option.getOrUndefined(cfg.watch),
            liveDiff: cfg.diff,
            generateFn: (dir, dbPath) => runGenerateRepoSpec(dir, "artifact", dbPath),
            renderHtmlFn: renderVisualHtml,
          });
        }
        const host = await createPluginHost({ repoDir: cfg.target, includeBuiltins: true, operations: ops });
        return runServeCommand({
          target: cfg.target,
          port: Option.getOrUndefined(cfg.port),
          ollamaUrl: Option.getOrUndefined(cfg.ollama),
          watchRepo: Option.getOrUndefined(cfg.watch),
          liveDiff: cfg.diff,
          generateFn: (dir, dbPath) => host.scan(dir, { dbPath, storageMode: "artifact" }),
          renderHtmlFn: (spec, digest, opts) => host.renderStudio({ spec, digest, ...opts }),
        });
      },
      catch: runtimeFailure,
    }))),
).pipe(
  Command.withDescription("Serve RepoSpec Studio with optional live watch and local Ollama proxy."),
  Command.withExamples(examplesFor("serve")),
);

const timelineCmd = Command.make(
  "timeline",
  {
    repoDir: CliParams.repoDir("repoDir", "Git repository to walk back through"),
    commits: Flag.withDefault(Flag.Int("commits").pipe(Flag.filter((n) => n >= 1, () => "a positive number of commits")), 8).pipe(
      Flag.withDescription("How many recent commits to include (default: 8)"),
    ),
    out: CliParams.outFlag("./out/<repo-name>-timeline"),
  },
  (cfg) =>
    requireGitRange(cfg.repoDir, "HEAD", "timeline").pipe(Effect.andThen(Effect.tryPromise({
      try: () =>
        runTimelineCommand({
          repoDir: cfg.repoDir,
          commits: cfg.commits,
          outDir:
            Option.getOrUndefined(cfg.out) ??
            path.join(process.cwd(), "out", `${path.basename(path.resolve(cfg.repoDir))}-timeline`),
          generateFn: (dir, dbPath) => runGenerateRepoSpec(dir, "artifact", dbPath),
          renderHtmlFn: renderVisualHtml,
        }),
      catch: runtimeFailure,
    }).pipe(Effect.asVoid))),
).pipe(
  Command.withDescription("Build an architectural timeline across recent git commits."),
  Command.withExamples(examplesFor("timeline")),
);

const aggregateCmd = Command.make(
  "aggregate",
  {
    inputs: Argument.variadic(
      Argument.String("specOrDir").pipe(
        Argument.filter((p) => fs.existsSync(p), (p) => `an existing repospec.json or generate --out folder (got ${path.resolve(p)})`),
      ),
    ).pipe(Argument.withDescription("Two or more repospec.json files or generate --out folders")),
    out: CliParams.outFlag("./out/distributed-system"),
    name: Flag.optional(Flag.String("name")).pipe(Flag.withDescription("Display name for the federated mesh")),
    links: CliParams.existingFileFlag("links", "JSON file of explicit cross-repo links ({ links: [...] })"),
  },
  (cfg) =>
    Effect.gen(function* () {
      if (cfg.inputs.length === 0) {
        return yield* Effect.fail(
          new CliUsageError({
            message: "Provide at least one <specOrDir> input.",
            hint: "Generate each repo first, then: repospec aggregate ./out/web-app ./out/orders-svc --out ./out/platform",
          }),
        );
      }
      yield* Effect.try({
        try: () =>
          runAggregateCommand({
            inputPaths: [...cfg.inputs],
            outDir: Option.getOrUndefined(cfg.out) ?? path.join(process.cwd(), "out", "distributed-system"),
            name: Option.getOrUndefined(cfg.name),
            linksPath: Option.getOrUndefined(cfg.links),
            renderHtmlFn: renderVisualHtml,
          }),
        catch: runtimeFailure,
      });
    }),
).pipe(
  Command.withDescription("Aggregate multiple repository specs into one federated mesh."),
  Command.withExamples(examplesFor("aggregate")),
);

const showMeCmd = Command.make(
  "show-me",
  {
    repoDir: CliParams.repoDirOrCwd("repoDir", "Git repository to compare"),
    range: Argument.optional(Argument.String("range")).pipe(Argument.withDescription("Git range, e.g. HEAD~1..HEAD (default: HEAD~1..HEAD)")),
    out: CliParams.outFlag("./out/<repo-name>-show-me"),
    top: Flag.withDefault(Flag.Int("top").pipe(Flag.filter((n) => n >= 1, () => "a positive number")), 3).pipe(
      Flag.withDescription("How many diagrams to render (default: 3)"),
    ),
    rank: CliParams.choiceFlag("rank", ["risk", "hotspot", "contract", "blast"], "risk", "Ranking preset"),
    format: CliParams.choiceFlag("format", ["both", "svg", "png"], "both", "Image format"),
    focus: CliParams.choiceFlag("focus", ["auto", "always", "off"], "auto", "Zoom diagrams onto changed nodes"),
    theme: CliParams.choiceFlag("theme", ["auto", "light", "dark"], "auto", "Diagram colour theme"),
    imageBaseUrl: Flag.optional(Flag.String("image-base-url")).pipe(Flag.withDescription("Public URL prefix for images in the PR comment")),
    noTopFile: Flag.withDefault(Flag.Boolean("no-top-file"), false).pipe(Flag.withDescription("Skip the top changed-file card")),
  },
  (cfg) =>
    requireGitRange(cfg.repoDir, Option.getOrUndefined(cfg.range), "show-me").pipe(Effect.andThen(Effect.tryPromise({
      try: () =>
        runShowMeBundle({
          repoDir: cfg.repoDir,
          rangeArg: Option.getOrUndefined(cfg.range),
          outDir:
            Option.getOrUndefined(cfg.out) ??
            path.join(process.cwd(), "out", `${path.basename(path.resolve(cfg.repoDir))}-show-me`),
          top: cfg.top,
          rank: cfg.rank,
          format: cfg.format,
          focus: cfg.focus,
          theme: cfg.theme,
          includeTopFile: !cfg.noTopFile,
          imageBaseUrl: Option.getOrUndefined(cfg.imageBaseUrl),
          generateFn: (dir, dbPath) => runGenerateRepoSpec(dir, "artifact", dbPath),
        }),
      catch: runtimeFailure,
    }).pipe(Effect.flatMap(printJson)))),
).pipe(
  Command.withDescription("Generate priority-ranked architectural diff screenshots (SVG/PNG) and a /show-me PR comment."),
  Command.withExamples(examplesFor("show-me")),
);

export const repospecCommand = Command.make("repospec").pipe(
  Command.withDescription("Deterministic canonical RepoSpec IR, SQLite graph index, and interactive visual Studio."),
  Command.withSubcommands([
    generateCmd,
    scanCmd,
    factsCmd,
    flowsCmd,
    ejectCmd,
    serveCmd,
    timelineCmd,
    aggregateCmd,
    checkCmd,
    diffViewCmd,
    showMeCmd,
    reportCmd,
    ...querySubcommands,
  ]),
);
