import type { Command } from "effect/cli";

type Example = Command.Command.Example;

const COMMAND_EXAMPLES: Readonly<Record<string, readonly Example[]>> = {
  generate: [
    { command: "repospec generate . --out ./out/my-repo", description: "Index the current repo and write the Studio to ./out/my-repo/repospec.html" },
    { command: "repospec generate /path/to/repo --out ./out/my-repo --timeline 8", description: "Also embed an 8-commit architecture timeline" },
    { command: "repospec generate . --in-place", description: "Refresh committed artifacts in ./.repospec/" },
  ],
  scan: [{ command: "repospec scan . --out ./out/my-repo", description: "Write repospec.json + repospec.sqlite without the HTML Studio" }],
  facts: [
    { command: "repospec facts ./out/my-repo/repospec.sqlite --kind feature_flag", description: "List extracted custom facts of one kind" },
    { command: "repospec facts . --diff HEAD~1..HEAD", description: "Show facts added or removed by the last commit" },
  ],
  flows: [{ command: "repospec flows . --out ./out/my-repo-flows", description: "Trace entrypoint flows and write flows.html" }],
  eject: [{ command: "repospec eject report .", description: "Scaffold an editable .repospec/report.ts" }],
  serve: [
    { command: "repospec serve ./out/my-repo --port 4173", description: "Open a generated Studio at http://localhost:4173" },
    { command: "repospec serve ./out/my-repo --watch .", description: "Rebuild the Studio whenever files in the repo change" },
  ],
  timeline: [{ command: "repospec timeline . --commits 12 --out ./out/my-repo-timeline", description: "Chart architecture drift over the last 12 commits" }],
  aggregate: [
    { command: "repospec aggregate ./out/web-app ./out/orders-svc --name platform --out ./out/platform", description: "Federate several generated repos into one mesh" },
  ],
  check: [
    { command: "repospec check .", description: "Fail (exit 1) when an architectural invariant fails" },
    { command: "repospec check . --spec ./out/my-repo/repospec.json --json false", description: "Also detect drift against a committed spec, with a one-line summary" },
  ],
  "diff-view": [{ command: "repospec diff-view . HEAD~1..HEAD --out ./out/my-repo-diff", description: "Visualize what the last commit changed architecturally" }],
  "show-me": [{ command: "repospec show-me . HEAD~1..HEAD --out ./out/show-me --format svg", description: "Render ranked PR diff cards and a PR comment" }],
  report: [{ command: "repospec report --rule sql:layer-inversion --file src/app.ts:12 --reason \"expected import\"", description: "Draft a privacy-scrubbed false-positive report" }],
  explain: [{ command: "repospec explain src/index.ts --db ./out/my-repo", description: "Show the passport for one file (accepts the generate --out folder)" }],
  contraction: [{ command: "repospec contraction src/index.ts --db ./out/my-repo", description: "Estimate what deleting a module would break" }],
  impact: [{ command: "repospec impact HEAD~1..HEAD --db ./out/my-repo --repo . --format github", description: "PR blast-radius brief as GitHub Markdown" }],
  precedents: [{ command: "repospec precedents --path src/orders/newService.ts --db ./out/my-repo", description: "Check where similar code already lives before adding a file" }],
  validate: [{ command: "repospec validate ./out/my-repo/repospec.json", description: "Validate a spec against the schema" }],
  diff: [{ command: "repospec diff ./out/base/repospec.json ./out/my-repo/repospec.json", description: "Structural diff of two specs" }],
  query: [
    { command: "repospec query ./out/my-repo --named modules", description: "Run a named query (see --help for the list)" },
    { command: "repospec query ./out/my-repo \"select file, layer from files limit 5\"", description: "Run ad-hoc read-only SQL" },
  ],
  schema: [{ command: "repospec schema", description: "Print the JSON Schema for repospec.json" }],
};

export const examplesFor = (name: string): readonly Example[] => COMMAND_EXAMPLES[name] ?? [];
