import { Cause, Effect, Exit, Layer, Option, Predicate } from "effect";
import { CliError, CliOutput, Command } from "effect/cli";
import { repospecCommand } from "./cliApp.ts";

export const EXIT_OK = 0;
export const EXIT_FAILED = 1;
export const EXIT_USAGE = 2;

export interface CliIo {
  readonly out: (text: string) => void;
  readonly err: (text: string) => void;
}

const defaultIo: CliIo = {
  out: (text) => process.stdout.write(`${text}\n`),
  err: (text) => process.stderr.write(`${text}\n`),
};

const subcommandNames = (): ReadonlySet<string> =>
  new Set(repospecCommand.subcommands.flatMap((g) => g.commands.map((c) => c.name)));

export function normalizeArgv(argv: readonly string[]): string[] {
  const args = [...argv];
  if (args[0] === "help") {
    const target = args[1];
    if (target === undefined) return ["--help"];
    return subcommandNames().has(target) ? [target, "--help"] : args.slice(1);
  }
  if (args.length === 2 && args[1] === "help" && subcommandNames().has(args[0] ?? "")) return [args[0] ?? "", "--help"];
  return args;
}

const helpHint = (commandPath: readonly string[]): string => {
  const shown = commandPath.length > 0 ? commandPath.join(" ") : "repospec";
  return `Hint: run "${shown} --help" for usage and copy-pasteable examples.`;
};

const exampleLine = (commandPath: readonly string[]): string | undefined => {
  const name = commandPath[1];
  const cmd = repospecCommand.subcommands.flatMap((g) => g.commands).find((c) => c.name === name);
  const first = cmd?.examples[0];
  return first ? `Example: ${first.command}` : undefined;
};

const presenter = (io: CliIo): CliOutput.Presenter => {
  const formatter = CliOutput.defaultFormatter({ colors: false });
  return {
    present: (event) =>
      Effect.sync(() => {
        if (Predicate.isTagged(event, "Version")) {
          io.out(formatter.formatVersion(event.name, event.version));
          return;
        }
        if (Predicate.isTagged(event, "Help")) {
          io.out(formatter.formatHelpDoc(event.helpDoc));
          return;
        }
        for (const error of event.errors) io.err(`Error: ${error.message}`);
        const example = exampleLine(event.commandPath);
        if (example) io.err(example);
        io.err(helpHint(event.commandPath));
      }),
  };
};

interface TaggedFailure {
  readonly tag?: string;
  readonly message?: string;
  readonly hint?: string;
  readonly exitCode?: number;
  readonly stack?: string;
  readonly cause?: unknown;
}

const USER_FACING_TAGS = new Set([
  "CliUsageError",
  "RepoDiscoveryError",
  "SqliteIndexError",
  "GitCommandError",
  "SchemaValidationError",
  "StudioServerError",
]);

const asRecord = (value: object): Readonly<Record<string, unknown>> => value as Readonly<Record<string, unknown>>;

const asFailure = (value: unknown): TaggedFailure => {
  if (typeof value !== "object" || value === null) return { message: String(value) };
  const record = asRecord(value);
  const text = (key: string): string | undefined => (typeof record[key] === "string" ? record[key] : undefined);
  const exitCode = typeof record["exitCode"] === "number" ? record["exitCode"] : undefined;
  return { tag: text("_tag"), message: text("message"), hint: text("hint"), stack: text("stack"), exitCode, cause: record["cause"] };
};

export function describeFailure(cause: Cause.Cause<unknown>, argv: readonly string[]): { readonly code: number; readonly lines: readonly string[] } {
  if (Cause.hasInterruptsOnly(cause)) return { code: 130, lines: [] };
  const error = Option.getOrUndefined(Cause.findErrorOption(cause));
  if (error !== undefined && CliError.isCliError(error)) {
    if (Predicate.isTagged(error, "ShowHelp")) {
      const errors: unknown = asRecord(error)["errors"];
      return { code: Array.isArray(errors) && errors.length > 0 ? EXIT_USAGE : EXIT_OK, lines: [] };
    }
    return { code: EXIT_USAGE, lines: [`Error: ${error.message}`, helpHint(["repospec", argv[0] ?? ""].filter(Boolean))] };
  }
  const failure = asFailure(error ?? Cause.squash(cause));
  const origin = failure.cause === undefined ? failure : asFailure(failure.cause);
  const firstLine = (failure.message ?? "Unknown failure").trim();
  const cmd = argv[0] && !argv[0].startsWith("-") ? argv[0] : undefined;
  const debug = process.env.REPOSPEC_DEBUG === "1" && origin.stack ? [origin.stack] : [];
  if (failure.tag && USER_FACING_TAGS.has(failure.tag)) {
    const code = failure.exitCode ?? (failure.tag === "CliUsageError" ? EXIT_USAGE : EXIT_FAILED);
    const hint = failure.hint ? `Hint: ${failure.hint}` : helpHint(cmd ? ["repospec", cmd] : []);
    return { code, lines: [`Error: ${firstLine}`, hint, ...debug] };
  }
  const shown = ["repospec", ...argv.slice(0, 2)].join(" ");
  return {
    code: EXIT_FAILED,
    lines: [
      `Error: RepoSpec hit an unexpected internal failure: ${firstLine}`,
      `Hint: this looks like a RepoSpec bug. Re-run with REPOSPEC_DEBUG=1 for a stack trace, then file it with: repospec report --kind crash --command "${shown}"`,
      ...debug,
    ],
  };
}

export async function runRepospecCli(params: {
  readonly argv: readonly string[];
  readonly version: string;
  readonly layer: Layer.Layer<never>;
  readonly io?: CliIo;
}): Promise<number> {
  const io = params.io ?? defaultIo;
  const argv = normalizeArgv(params.argv);
  const program = Command.runWith(repospecCommand, { version: params.version, renderErrors: true })(argv).pipe(
    Effect.provide(Layer.mergeAll(params.layer, CliOutput.layerPresenter(presenter(io)))),
  );
  const exit = await Effect.runPromiseExit(program as Effect.Effect<void, unknown>);
  if (Exit.isSuccess(exit)) return EXIT_OK;
  const { code, lines } = describeFailure(exit.cause, argv);
  for (const line of lines) io.err(line);
  return code;
}
