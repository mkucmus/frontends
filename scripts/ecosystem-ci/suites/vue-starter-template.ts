import { runInRepo, type RunOptions } from "../utils";

// Pilot for #2941: a trial copy of templates/vue-starter-template.
export async function test(options: RunOptions): Promise<void> {
  await runInRepo({
    ...options,
    repo: "mkucmus/vue-starter-template",
    branch: options.branch ?? "main",
    build: "ecosystem-ci:build",
    test: "ecosystem-ci:test",
  });
}
