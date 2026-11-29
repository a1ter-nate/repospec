import type { Command } from "effect/cli";
import { repospecCommand } from "./cliApp.ts";

interface ParamDoc {
  readonly name: string;
  readonly aliases?: readonly string[];
  readonly type: string;
  readonly required: boolean;
  readonly variadic?: boolean;
  readonly description: unknown;
}

export interface CommandShape {
  readonly name: string;
  readonly description: string | undefined;
  readonly examples: readonly Command.Command.Example[];
  readonly flags: readonly ParamDoc[];
  readonly args: readonly ParamDoc[];
}

const GLOBAL_FLAGS: ReadonlySet<string> = new Set(["help", "h", "version", "v", "wizard", "completions", "log-level"]);

type HelpDocBuilder = { readonly buildHelpDoc: (path: readonly string[]) => { flags: readonly ParamDoc[]; args?: readonly ParamDoc[] } };

const hasHelpDocBuilder = (cmd: unknown): cmd is HelpDocBuilder =>
  typeof cmd === "object" && cmd !== null && typeof (cmd as Partial<HelpDocBuilder>).buildHelpDoc === "function";

export function listCommandShapes(): readonly CommandShape[] {
  return repospecCommand.subcommands
    .flatMap((g) => g.commands)
    .map((cmd) => {
      if (!hasHelpDocBuilder(cmd)) throw new Error(`effect/cli command "${cmd.name}" no longer exposes buildHelpDoc`);
      const doc = cmd.buildHelpDoc(["repospec", cmd.name]);
      return { name: cmd.name, description: cmd.description, examples: cmd.examples, flags: doc.flags, args: doc.args ?? [] };
    });
}

export function tokenizeCommandLine(line: string): string[] {
  const tokens: string[] = [];
  let current = "";
  let quote: '"' | "'" | null = null;
  let started = false;
  for (const ch of line) {
    if (quote) {
      if (ch === quote) quote = null;
      else current += ch;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      started = true;
      continue;
    }
    if (/\s/.test(ch)) {
      if (started) tokens.push(current);
      current = "";
      started = false;
      continue;
    }
    current += ch;
    started = true;
  }
  if (quote) throw new Error(`Unterminated ${quote} quote in: ${line}`);
  if (started) tokens.push(current);
  return tokens;
}

const BOOLEAN_LITERALS = new Set(["true", "false"]);

export function validateDocCommand(tokens: readonly string[], shapes: readonly CommandShape[] = listCommandShapes()): string[] {
  const problems: string[] = [];
  const [bin, sub, ...rest] = tokens;
  if (bin !== "repospec") return [`expected "repospec" as the first word, got "${bin ?? ""}"`];
  if (sub === undefined || sub.startsWith("-")) return sub && GLOBAL_FLAGS.has(sub.replace(/^-+/, "")) ? [] : ["missing subcommand"];
  const shape = shapes.find((s) => s.name === sub);
  if (!shape) return [`unknown subcommand "${sub}"`];
  const positionals: string[] = [];
  for (let i = 0; i < rest.length; i++) {
    const token = rest[i] ?? "";
    if (!token.startsWith("-") || token === "-") {
      positionals.push(token);
      continue;
    }
    const [rawName, inlineValue] = token.replace(/^-+/, "").split("=", 2) as [string, string | undefined];
    if (GLOBAL_FLAGS.has(rawName)) continue;
    const flag = shape.flags.find((f) => f.name === rawName || (f.aliases ?? []).includes(rawName));
    if (!flag) {
      problems.push(`"${sub}" has no flag --${rawName}`);
      continue;
    }
    if (inlineValue !== undefined) continue;
    const next = rest[i + 1];
    if (flag.type === "boolean") {
      if (next !== undefined && BOOLEAN_LITERALS.has(next)) i++;
      continue;
    }
    if (next === undefined || next.startsWith("--")) problems.push(`--${rawName} needs a value`);
    else i++;
  }
  const variadic = shape.args.some((a) => a.variadic);
  const required = shape.args.filter((a) => a.required).length;
  if (!variadic && positionals.length > shape.args.length) {
    problems.push(`"${sub}" takes at most ${shape.args.length} positional argument(s), got ${positionals.length}: ${positionals.join(" ")}`);
  }
  if (positionals.length < required) problems.push(`"${sub}" needs ${required} positional argument(s), got ${positionals.length}`);
  return problems;
}
