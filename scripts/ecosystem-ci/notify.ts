import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";

import { AS_IT_IS, defaultWorkspace, type Suite } from "./utils";

/**
 * Tells a template repository about the last run: opens an issue when the
 * template is green on its own and red with the packages of this repository,
 * and closes that issue when the run is green again.
 *
 * Needs GH_TOKEN with write access to the issues of the template repository.
 *
 * pnpm run ecosystem-ci:notify [--workspace <dir>]
 */

const source = process.env.GITHUB_REPOSITORY ?? "shopware/frontends";
const TITLE = `Ecosystem CI: red with the packages of ${source}`;

function gh(...args: string[]): string {
  const result = spawnSync("gh", args, { encoding: "utf8" });
  if (result.status !== 0) {
    throw new Error(`gh ${args.join(" ")}\n${result.stderr}`);
  }
  return result.stdout;
}

function main(): void {
  const flag = process.argv.indexOf("--workspace");
  const workspace = path.resolve(
    flag === -1 ? defaultWorkspace() : process.argv[flag + 1],
  );
  const reportFile = path.join(workspace, "report.json");
  if (!process.env.GH_TOKEN || !fs.existsSync(reportFile)) {
    console.log("No GH_TOKEN or no report: nothing to tell.");
    return;
  }
  const { suites }: { suites: Suite[] } = JSON.parse(
    fs.readFileSync(reportFile, "utf8"),
  );
  const run = process.env.GITHUB_RUN_ID
    ? `${process.env.GITHUB_SERVER_URL}/${source}/actions/runs/${process.env.GITHUB_RUN_ID}`
    : "a local run";
  const bodyFile = path.join(workspace, "issue.md");
  fs.writeFileSync(
    bodyFile,
    `${fs.readFileSync(path.join(workspace, "report.md"), "utf8")}\nRun: ${run}\n`,
  );

  for (const { repo, steps, verified } of suites) {
    if (!repo || !/^[\w.-]+\/[\w.-]+$/.test(repo)) continue;
    const failed = steps.filter((step) => !step.ok);
    // Red on its own: the repository's own CI already says that.
    // Not run on its own: nothing shows that the packages broke it.
    if (!verified || failed.some((step) => step.phase === AS_IT_IS)) continue;
    const issues: { number: number; title: string }[] = JSON.parse(
      gh(
        "issue",
        "list",
        "--repo",
        repo,
        "--state",
        "open",
        "--search",
        `"${TITLE}" in:title`,
        "--json",
        "number,title",
      ),
    );
    const open = issues.find((issue) => issue.title === TITLE);
    if (failed.length && !open) {
      console.log(
        gh(
          "issue",
          "create",
          "--repo",
          repo,
          "--title",
          TITLE,
          "--body-file",
          bodyFile,
        ),
      );
    } else if (!failed.length && open) {
      gh(
        "issue",
        "close",
        String(open.number),
        "--repo",
        repo,
        "--comment",
        `Green again. Run: ${run}`,
      );
      console.log(`Closed ${repo}#${open.number}.`);
    } else {
      console.log(`${repo}: nothing to do.`);
    }
  }
}

main();
