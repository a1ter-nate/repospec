#!/usr/bin/env bun
import fs from "node:fs";
import path from "node:path";
import { BunServices } from "@effect/platform-bun";
import { runRepospecCli, type CliIo } from "@repospec/cli";
import { runGenerateRepoSpec, type GenerateResult } from "@repospec/core";
import { RepospecLive } from "@repospec/core/effect";
import type { StorageMode } from "@repospec/plugin";
import { Layer } from "effect";

function readPackageVersion(): string {
  const candidates = [
    path.resolve(import.meta.dir, "../package.json"),
    path.resolve(import.meta.dir, "../../package.json"),
  ];
  for (const p of candidates) {
    if (!fs.existsSync(p)) continue;
    try {
      const parsed = JSON.parse(fs.readFileSync(p, "utf8")) as { version?: string };
      if (typeof parsed.version === "string" && parsed.version.length > 0) return parsed.version;
    } catch {
      continue;
    }
  }
  return "5.0.1";
}

export function generateRepoSpec(
  repoDir: string,
  storageMode: StorageMode = "artifact",
  dbOutPath?: string,
): Promise<GenerateResult> {
  return runGenerateRepoSpec(repoDir, storageMode, dbOutPath);
}

export async function runCli(argv: readonly string[], io?: CliIo): Promise<number> {
  return runRepospecCli({
    argv,
    version: readPackageVersion(),
    layer: Layer.mergeAll(BunServices.layer, RepospecLive) as Layer.Layer<never>,
    io,
  });
}

export function runCliMain(): void {
  void runCli(process.argv.slice(2)).then((code) => {
    process.exitCode = code;
  });
}

if (import.meta.main) {
  runCliMain();
}
