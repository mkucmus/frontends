import * as fs from "node:fs";
import * as path from "node:path";

import {
  defaultWorkspace,
  importPackages,
  isGreen,
  packPackages,
  type PullRequest,
  renderComment,
  renderReport,
  type RunOptions,
  suites,
} from "./utils";

/** The pull request of this run, from the event GitHub Actions gives the job. */
function pullRequest(): PullRequest | undefined {
  const eventPath = process.env.GITHUB_EVENT_PATH;
  if (!eventPath || !fs.existsSync(eventPath)) return undefined;
  const pr = JSON.parse(fs.readFileSync(eventPath, "utf8")).pull_request;
  return (
    pr && {
      ref: `${process.env.GITHUB_REPOSITORY}#${pr.number}`,
      title: pr.title,
      url: pr.html_url,
    }
  );
}

/**
 * pnpm run ecosystem-ci [suite...] [--branch <name>] [--from-dir <path>]
 *   [--no-verify] [--workspace <dir>]
 *
 * Without a suite name every file in ./suites runs.
 */
async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const take = (flag: string) => {
    const index = args.indexOf(flag);
    return index === -1 ? undefined : args.splice(index, 2)[1];
  };
  const branch = take("--branch");
  const fromDir = take("--from-dir");
  const workspace = path.resolve(take("--workspace") ?? defaultWorkspace());
  const verify = !args.includes("--no-verify");

  const suitesDir = path.join(__dirname, "suites");
  const known = fs
    .readdirSync(suitesDir)
    .filter((file) => file.endsWith(".ts"))
    .map((file) => file.slice(0, -3));
  const wanted = args.filter((arg) => !arg.startsWith("--"));
  const unknown = wanted.filter((name) => !known.includes(name));
  if (unknown.length) {
    throw new Error(
      `No suite ${unknown.join(", ")}. Known: ${known.join(", ")}`,
    );
  }
  const names = wanted.length ? wanted : known;
  if (fromDir && names.length !== 1) {
    throw new Error("--from-dir needs exactly one suite name.");
  }
  if (branch && !/^[\w./-]+$/.test(branch)) {
    throw new Error(`Not a branch name: ${branch}`);
  }

  fs.mkdirSync(workspace, { recursive: true });
  const options: RunOptions = {
    workspace,
    packages: packPackages(
      path.resolve(__dirname, "../.."),
      path.join(workspace, "tarballs"),
    ),
    branch,
    fromDir: fromDir && path.resolve(fromDir),
    verify,
  };

  await importPackages(options);
  for (const name of names) {
    const suite = await import(path.join(suitesDir, `${name}.ts`));
    await suite.test(options);
  }

  const pr = pullRequest();
  const ref = process.env.GITHUB_REF_NAME;
  const source = pr ? "this PR" : ref ? `\`${ref}\`` : undefined;
  const report = renderReport(options.packages, source);
  fs.writeFileSync(path.join(workspace, "report.md"), report);
  fs.writeFileSync(
    path.join(workspace, "report.json"),
    JSON.stringify({ packages: options.packages, suites }, null, 2),
  );
  if (process.env.GITHUB_STEP_SUMMARY) {
    fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, report);
  }
  if (pr) {
    const run = `${process.env.GITHUB_SERVER_URL}/${process.env.GITHUB_REPOSITORY}/actions/runs/${process.env.GITHUB_RUN_ID}`;
    fs.writeFileSync(
      path.join(workspace, "comment.md"),
      renderComment(options.packages, pr, run),
    );
  }
  console.log(`\n${report}\nReport: ${path.join(workspace, "report.md")}`);
  process.exitCode = suites.every(isGreen) ? 0 : 1;
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 2;
});
