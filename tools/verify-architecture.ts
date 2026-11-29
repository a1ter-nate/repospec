const steps: readonly (readonly string[])[] = [
  ["bunx", "tsc", "--noEmit"],
  ["bun", "src/cli.ts", "check", "."],
];

for (const cmd of steps) {
  const proc = Bun.spawnSync([...cmd], { stdout: "inherit", stderr: "inherit" });
  if (proc.exitCode !== 0) {
    console.error(`verify-architecture: "${cmd.join(" ")}" exited ${proc.exitCode}`);
    process.exit(proc.exitCode ?? 1);
  }
}
