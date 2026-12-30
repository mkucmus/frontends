import { runInRepo, type RunOptions } from "../utils";

// Pilot for #2941: a trial copy of templates/vue-starter-template.
export async function test(options: RunOptions): Promise<void> {
  await runInRepo({
    ...options,
    repo: "mkucmus/vue-starter-template",
    branch: options.branch ?? "main",
    build: "ecosystem-ci:build",
    // Two steps: a known type error does not stop the unit tests.
    test: ["typecheck", "test"],
  });
}
