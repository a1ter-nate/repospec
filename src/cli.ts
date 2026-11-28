#!/usr/bin/env bun
import { BunRuntime, BunServices } from "@effect/platform-bun";
import { formatReportHintFooter, repospecCommand } from "@repospec/cli";
import { runGenerateRepoSpec, type GenerateResult } from "@repospec/core";
import { RepospecLive } from "@repospec/core/effect";
import { formatGeneratorVersion, type StorageMode } from "@repospec/plugin";
import { Effect, Exit, Layer } from "effect";
import { Command } from "effect/cli";

export function generateRepoSpec(
  repoDir: string,
  storageMode: StorageMode = "artifact",
  dbOutPath?: string,
): Promise<GenerateResult> {
  return runGenerateRepoSpec(repoDir, storageMode, dbOutPath);
}

export function runCliMain(): void {
  const cliLayer = Layer.mergeAll(BunServices.layer, RepospecLive);
  const program = Command.run(repospecCommand, { version: formatGeneratorVersion() }).pipe(
    Effect.onExit((exit) =>
      Exit.isFailure(exit) && !process.argv.includes("--json")
        ? Effect.sync(() => {
            const sub = process.argv.slice(2, 4).join(" ") || "<cmd>";
            console.error(`${formatReportHintFooter(undefined, undefined, "crash")} --command "repospec ${sub}"`);
          })
        : Effect.void,
    ),
    Effect.provide(cliLayer),
  );
  BunRuntime.runMain(program);
}

if (import.meta.main) {
  runCliMain();
}
