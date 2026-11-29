import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { writeSyntheticRepo } from "../tests/studio/ui-fuzz/syntheticRepo.ts";

const ROOT = path.resolve(import.meta.dir, "..");
const SPEC = path.join(ROOT, "tests/studio/ui-fuzz/studio.bombadil.ts");
const BOMBADIL = path.join(ROOT, "node_modules/.bin/bombadil");

type Target = { name: string; repoDir: string };

function argValue(flag: string, fallback: string): string {
  const i = process.argv.indexOf(flag);
  return i >= 0 && process.argv[i + 1] ? String(process.argv[i + 1]) : fallback;
}

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      srv.close(() => resolve(port));
    });
  });
}

async function waitForHttp(url: string, attempts: number): Promise<void> {
  for (let i = 0; i < attempts; i += 1) {
    const ok = await fetch(url).then((r) => r.ok).catch(() => false);
    if (ok) return;
    await Bun.sleep(250);
  }
  throw new Error(`Studio server did not answer at ${url}`);
}

async function fuzzTarget(target: Target, outRoot: string, timeLimit: string): Promise<number> {
  const outDir = path.join(outRoot, target.name);
  const gen = Bun.spawnSync(["bun", "src/cli.ts", "generate", target.repoDir, "--out", outDir], { cwd: ROOT, stdout: "ignore", stderr: "pipe" });
  if (gen.exitCode !== 0) {
    console.error(`[fuzz:ui] generate failed for ${target.name}:\n${gen.stderr.toString()}`);
    return 1;
  }
  const port = await freePort();
  const server = Bun.spawn(["bun", "src/cli.ts", "serve", outDir, "--port", String(port)], { cwd: ROOT, stdout: "ignore", stderr: "inherit" });
  const url = `http://127.0.0.1:${port}/`;
  try {
    await waitForHttp(url, 80);
    const trace = path.join(outRoot, `${target.name}.trace.bin`);
    console.log(`[fuzz:ui] ${target.name}: exploring ${url} for ${timeLimit} (trace: ${trace})`);
    const run = Bun.spawn(
      [
        BOMBADIL,
        "browser",
        "test",
        "--headless",
        ...(process.env.CI ? ["--no-sandbox"] : []),
        "--exit-on-violation",
        "--time-limit",
        timeLimit,
        "--output-path",
        trace,
        "--output-path-overwrite",
        url,
        SPEC,
      ],
      { cwd: ROOT, stdout: "inherit", stderr: "inherit" },
    );
    const code = await run.exited;
    if (code !== 0) console.error(`[fuzz:ui] ${target.name}: violation found. Shrink with: bombadil browser shrink --trace ${trace} ${url} ${SPEC}`);
    return code;
  } finally {
    server.kill();
    await server.exited;
  }
}

async function main(): Promise<void> {
  const timeLimit = argValue("--time-limit", process.env.UI_FUZZ_TIME_LIMIT ?? "90s");
  const only = argValue("--target", "all");
  const outRoot = fs.mkdtempSync(path.join(os.tmpdir(), "repospec-ui-fuzz-"));
  const synthetic = writeSyntheticRepo(path.join(outRoot, "synthetic-repo"));
  const targets: Target[] = [
    { name: "synthetic", repoDir: synthetic },
    { name: "self", repoDir: ROOT },
  ].filter((t) => only === "all" || t.name === only);
  let failed = 0;
  for (const t of targets) {
    if ((await fuzzTarget(t, outRoot, timeLimit)) !== 0) failed += 1;
  }
  console.log(`[fuzz:ui] ${targets.length - failed}/${targets.length} targets passed. Artifacts: ${outRoot}`);
  process.exit(failed > 0 ? 1 : 0);
}

await main();
