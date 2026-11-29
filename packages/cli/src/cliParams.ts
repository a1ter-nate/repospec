import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { CliUsageError } from "@repospec/plugin";
import { Effect } from "effect";
import { Argument, Flag } from "effect/cli";

const isDir = (p: string): boolean => {
  try {
    return fs.statSync(p).isDirectory();
  } catch {
    return false;
  }
};

const isFile = (p: string): boolean => {
  try {
    return fs.statSync(p).isFile();
  } catch {
    return false;
  }
};

const missingDir = (p: string): string =>
  `${isFile(p) ? "a directory, but this is a file" : "an existing directory"} (got ${path.resolve(p)}). Pass a repository root, e.g. "." for the current folder`;

const resolveIndexDb = (p: string): string => (isDir(p) ? path.join(p, "repospec.sqlite") : p);

const missingDb = (p: string): string =>
  `a repospec.sqlite file or a generate output folder that contains one (got ${path.resolve(p)}). Create it first with: repospec generate <repoDir> --out <outDir>`;

const missingSpec = (p: string): string =>
  `an existing repospec.json file (got ${path.resolve(p)}). Create one with: repospec generate <repoDir> --out <outDir>`;

const resolveSpecPath = (p: string): string => (isDir(p) ? path.join(p, "repospec.json") : p);

const repoDir = (name: string, description: string) =>
  Argument.String(name).pipe(Argument.withDescription(description), Argument.filter(isDir, missingDir));

const repoDirOrCwd = (name: string, description: string) =>
  Argument.String(name).pipe(
    Argument.withDescription(`${description} (default: current directory)`),
    Argument.withDefault("."),
    Argument.filter(isDir, missingDir),
  );

const indexDbFlag = () =>
  Flag.String("db").pipe(
    Flag.withDescription("Path to repospec.sqlite, or the generate --out folder that contains it"),
    Flag.map(resolveIndexDb),
    Flag.filter(isFile, missingDb),
  );

const indexDbArg = (name: string) =>
  Argument.String(name).pipe(
    Argument.withDescription("Path to repospec.sqlite, or the generate --out folder that contains it"),
    Argument.map(resolveIndexDb),
    Argument.filter(isFile, missingDb),
  );

const specFileArg = (name: string, description: string) =>
  Argument.String(name).pipe(
    Argument.withDescription(`${description} (a repospec.json file, or the folder that contains it)`),
    Argument.map(resolveSpecPath),
    Argument.filter(isFile, missingSpec),
  );

const choiceFlag = <const C extends readonly [string, ...string[]]>(name: string, choices: C, fallback: C[number], description: string) =>
  Flag.Literals(name, choices).pipe(Flag.withDescription(`${description} (default: ${fallback})`), Flag.withDefault(fallback));

const pluginFlag = () =>
  Flag.optional(Flag.String("plugin")).pipe(Flag.withDescription("Comma-separated plugin package names or paths to load"));

const disablePluginFlag = () =>
  Flag.optional(Flag.String("disable-plugin")).pipe(Flag.withDescription("Comma-separated built-in plugin IDs to turn off"));

const outFlag = (fallback: string) =>
  Flag.optional(Flag.String("out")).pipe(Flag.withDescription(`Output folder (default: ${fallback})`));

const existingFileFlag = (name: string, description: string) =>
  Flag.optional(Flag.String(name).pipe(Flag.filter(isFile, (p) => `an existing file (got ${path.resolve(p)})`))).pipe(
    Flag.withDescription(description),
  );

const specFileFlag = (name: string, description: string) =>
  Flag.optional(Flag.String(name).pipe(Flag.map(resolveSpecPath), Flag.filter(isFile, missingSpec))).pipe(
    Flag.withDescription(`${description} (a repospec.json file, or the folder that contains it)`),
  );

const existingDirFlag = (name: string, description: string) =>
  Flag.optional(Flag.String(name).pipe(Flag.filter(isDir, missingDir))).pipe(Flag.withDescription(description));

export const CliParams = {
  pluginFlag,
  disablePluginFlag,
  outFlag,
  existingFileFlag,
  existingDirFlag,
  specFileFlag,
  repoDir,
  repoDirOrCwd,
  indexDbFlag,
  indexDbArg,
  specFileArg,
  choiceFlag,
  isDir,
  isFile,
  resolveIndexDb,
  resolveSpecPath,
} as const;

const git = (cwd: string, args: readonly string[]): string | null => {
  try {
    return execFileSync("git", [...args], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
  } catch {
    return null;
  }
};

const refsOf = (range: string): readonly string[] => {
  const clean = range.trim();
  if (clean.length === 0) return ["HEAD~1", "HEAD"];
  const sep = clean.includes("...") ? "..." : clean.includes("..") ? ".." : null;
  if (sep === null) return [`${clean}~1`, clean];
  const [base, head] = clean.split(sep);
  return [base || "HEAD~1", head || "HEAD"].filter((ref) => ref !== "WORKTREE");
};

export const quotePath = (p: string): string => (/[\s"'&|<>()]/.test(p) ? `"${p}"` : p);

export const runtimeFailure = (err: unknown): CliUsageError =>
  new CliUsageError({ message: err instanceof Error ? err.message : String(err), exitCode: 1, cause: err });

export const requireGitRange = (repo: string, range: string | undefined, command: string): Effect.Effect<void, CliUsageError> =>
  Effect.suspend(() => {
    const abs = path.resolve(repo);
    if (git(abs, ["rev-parse", "--is-inside-work-tree"]) !== "true") {
      return Effect.fail(
        new CliUsageError({
          message: `${abs} is not inside a git repository, and "repospec ${command}" compares git commits.`,
          hint: `Run it on a git checkout, or create history first with: git init, git add -A, git commit -m init`,
        }),
      );
    }
    for (const ref of refsOf(range ?? "")) {
      if (git(abs, ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`]) === null) {
        const count = git(abs, ["rev-list", "--count", "HEAD"]);
        return Effect.fail(
          new CliUsageError({
            message: `Git revision "${ref}" does not exist in ${abs}${count ? ` (the branch has ${count} commit${count === "1" ? "" : "s"})` : ""}.`,
            hint: `Pick a range that exists, e.g. HEAD~1..HEAD. List recent commits with: git -C ${quotePath(abs)} log --oneline -5`,
          }),
        );
      }
    }
    return Effect.void;
  });
