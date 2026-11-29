import path from "node:path";
import { NAMED_QUERIES } from "@repospec/core";
import { diffSpecFilesEffect, SqliteIndexService, validateSpecFileEffect } from "@repospec/core/effect";
import { buildRepoSpecJsonSchema, CliUsageError } from "@repospec/plugin";
import {
  buildContractionReport,
  buildFilePassport,
  buildImpactReport,
  buildPrecedentsReport,
  buildUnitPassport,
  formatImpactAsGithubMarkdown,
} from "@repospec/plugin-passport";
import { Effect, Option } from "effect";
import { Argument, Command, Flag } from "effect/cli";
import { examplesFor } from "./cliExamples.ts";
import { CliParams, quotePath, requireGitRange } from "./cliParams.ts";

const printJson = (value: unknown): Effect.Effect<void> =>
  Effect.sync(() => {
    console.log(JSON.stringify(value, null, 2));
  });

const NAMED_QUERY_KEYS = Object.keys(NAMED_QUERIES) as [string, ...string[]];

const schemaCmd = Command.make("schema", {}, () => printJson(buildRepoSpecJsonSchema())).pipe(
  Command.withDescription("Emit the RepoSpec v5.0.0 Draft 2020-12 JSON Schema."),
  Command.withExamples(examplesFor("schema")),
);

const explainCmd = Command.make(
  "explain",
  {
    subject: Argument.String("path-or-unit").pipe(Argument.withDescription("Repo-relative file path (e.g. src/index.ts) or unit/package name")),
    db: CliParams.indexDbFlag(),
  },
  (cfg) =>
    Effect.gen(function* () {
      const sqlite = yield* SqliteIndexService;
      const result = yield* sqlite.withReadonlyDb(cfg.db, (db) =>
        Effect.sync(() => {
          const looksLikeFile = cfg.subject.includes("/") || /\.[a-zA-Z0-9]+$/.test(cfg.subject);
          return looksLikeFile ? buildFilePassport(db, cfg.subject) : buildUnitPassport(db, cfg.subject);
        }),
      );
      yield* printJson(result);
      if ("found" in result) {
        return yield* Effect.fail(
          new CliUsageError({
            message: `Not found in the index: ${cfg.subject}`,
            exitCode: 1,
            hint: `Use a repo-relative path as indexed. List known files with: repospec query ${quotePath(cfg.db)} "select file from files limit 20"`,
          }),
        );
      }
    }),
).pipe(Command.withDescription("Explain a file or unit passport from repospec.sqlite."), Command.withExamples(examplesFor("explain")));

const impactCmd = Command.make(
  "impact",
  {
    range: Argument.String("range").pipe(Argument.withDescription("Git range to analyze, e.g. HEAD~1..HEAD")),
    db: CliParams.indexDbFlag(),
    repo: Flag.withDefault(Flag.String("repo").pipe(Flag.filter(CliParams.isDir, () => "an existing repository folder")), ".").pipe(
      Flag.withDescription("Repository the range belongs to (default: current directory)"),
    ),
    format: CliParams.choiceFlag("format", ["json", "github"], "json", "Output format"),
  },
  (cfg) =>
    Effect.gen(function* () {
      yield* requireGitRange(cfg.repo, cfg.range, "impact");
      const sqlite = yield* SqliteIndexService;
      const report = yield* sqlite.withReadonlyDb(cfg.db, (db) =>
        Effect.sync(() => buildImpactReport(db, path.resolve(cfg.repo), cfg.range)),
      );
      if (cfg.format === "github") {
        yield* Effect.sync(() => console.log(formatImpactAsGithubMarkdown(report)));
      } else {
        yield* printJson(report);
      }
    }),
).pipe(Command.withDescription("Compute blast-radius impact for a git diff range."), Command.withExamples(examplesFor("impact")));

const precedentsCmd = Command.make(
  "precedents",
  {
    db: CliParams.indexDbFlag(),
    path: Flag.optional(Flag.String("path")).pipe(Flag.withDescription("Repo-relative path of the file you plan to add")),
    intent: Flag.optional(Flag.String("intent")).pipe(Flag.withDescription("Plain-English description of the code you plan to add")),
  },
  (cfg) =>
    Effect.gen(function* () {
      const targetPath = Option.getOrUndefined(cfg.path);
      const intent = Option.getOrUndefined(cfg.intent);
      if (!targetPath && !intent) {
        return yield* Effect.fail(
          new CliUsageError({
            message: "Provide --path <relpath> or --intent <text>.",
            hint: `e.g. repospec precedents --path src/orders/newService.ts --db ${quotePath(cfg.db)}`,
          }),
        );
      }
      const sqlite = yield* SqliteIndexService;
      const report = yield* sqlite.withReadonlyDb(cfg.db, (db) =>
        Effect.sync(() => buildPrecedentsReport(db, { path: targetPath, intent })),
      );
      yield* printJson(report);
    }),
).pipe(Command.withDescription("Find architectural precedents by path or intent."), Command.withExamples(examplesFor("precedents")));

const queryCmd = Command.make(
  "query",
  {
    dbFile: CliParams.indexDbArg("db"),
    sql: Argument.optional(Argument.String("sql")).pipe(Argument.withDescription("Read-only SQL to run (quote it)")),
    named: Flag.optional(Flag.Literals("named", NAMED_QUERY_KEYS)).pipe(Flag.withDescription(`Named query: ${NAMED_QUERY_KEYS.join(", ")}`)),
  },
  (cfg) =>
    Effect.gen(function* () {
      const namedKey = Option.getOrUndefined(cfg.named);
      const sqlText = namedKey ? NAMED_QUERIES[namedKey] : Option.getOrUndefined(cfg.sql);
      if (!sqlText) {
        return yield* Effect.fail(
          new CliUsageError({
            message: "Provide --named <query> or a SQL string.",
            hint: `e.g. repospec query ${quotePath(cfg.dbFile)} --named modules  (named queries: ${NAMED_QUERY_KEYS.join(", ")})`,
          }),
        );
      }
      const sqlite = yield* SqliteIndexService;
      const rows = yield* sqlite.withReadonlyDb(cfg.dbFile, (db) =>
        Effect.try({
          try: () => db.query(sqlText).all(),
          catch: (err) =>
            new CliUsageError({
              message: `SQL failed: ${err instanceof Error ? err.message : String(err)}`,
              hint: `The index is read-only. List its tables with: repospec query ${quotePath(cfg.dbFile)} "select name from sqlite_master where type = 'table'"`,
            }),
        }),
      );
      yield* printJson(rows);
    }),
).pipe(Command.withDescription("Run a named or ad-hoc read-only SQL query on repospec.sqlite."), Command.withExamples(examplesFor("query")));

const validateCmd = Command.make("validate", { specPath: CliParams.specFileArg("spec", "Spec to validate") }, (cfg) =>
  validateSpecFileEffect(cfg.specPath).pipe(Effect.flatMap(printJson)),
).pipe(Command.withDescription("Validate a repospec.json file against Effect Schema."), Command.withExamples(examplesFor("validate")));

const diffCmd = Command.make(
  "diff",
  { base: CliParams.specFileArg("base", "Older spec"), head: CliParams.specFileArg("head", "Newer spec") },
  (cfg) => diffSpecFilesEffect(cfg.base, cfg.head).pipe(Effect.flatMap(printJson)),
).pipe(Command.withDescription("Diff two canonical repospec.json specs."), Command.withExamples(examplesFor("diff")));

const contractionCmd = Command.make(
  "contraction",
  {
    target: Argument.String("path-or-unit").pipe(Argument.withDescription("Repo-relative file path or unit/package name")),
    db: CliParams.indexDbFlag(),
  },
  (cfg) =>
    Effect.gen(function* () {
      const sqlite = yield* SqliteIndexService;
      const report = yield* sqlite.withReadonlyDb(cfg.db, (db) =>
        Effect.sync(() => buildContractionReport(db, cfg.target)),
      );
      yield* printJson(report);
    }),
).pipe(Command.withDescription("Compute Parnas/Young contraction & cartridge deletability blast radius."), Command.withExamples(examplesFor("contraction")));

export const querySubcommands = [
  explainCmd,
  contractionCmd,
  impactCmd,
  precedentsCmd,
  validateCmd,
  diffCmd,
  queryCmd,
  schemaCmd,
] as const;
