import { spawn, spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { stripVTControlCharacters } from "node:util";

/**
 * Tests a template that lives in its own repository against the packages of
 * this checkout.
 *
 * The suite format and the flow follow vitejs/vite-ecosystem-ci (MIT): run the
 * repository as it is, then again with the packages under test. Only a
 * repository that is green on its own can be broken by a change here.
 */

export type Task = string | string[];

export type RepoOptions = {
  /** `owner/name` on GitHub, or a git URL. */
  repo: string;
  /** Defaults to `main`. */
  branch?: string;
  /** A script of the repository, or a shell command. */
  build?: Task;
  test?: Task;
};

export type Packages = Record<string, { tarball: string; version: string }>;

export type RunOptions = {
  /** Where the repositories are cloned. */
  workspace: string;
  /** The packed packages of this checkout, by name. */
  packages: Packages;
  /** Overrides the branch a suite names. */
  branch?: string;
  /** Copies this directory in place of a clone. For a local run. */
  fromDir?: string;
  /** `false` skips the run of the repository as it is. */
  verify: boolean;
};

export type Step = {
  phase: string;
  name: string;
  ok: boolean;
  seconds: number;
  tail: string;
};

/** Is a break of a template wanted? Both parts make it accepted. */
export type Acceptance = {
  /** The PR that decides, as `owner/name#123`: the one of this run, or a merged one. */
  pr: string;
  /** An open issue in the template repository that links that PR. */
  issue?: string;
  /** That PR has the label. */
  label: boolean;
};

export type Suite = {
  name: string;
  repo?: string;
  /** The repository ran as it is first. */
  verified?: boolean;
  /** Set by the report for a template that the packages break. */
  acceptance?: Acceptance;
  steps: Step[];
};

export type PullRequest = {
  number: number;
  /** `owner/name#123`. */
  ref: string;
  title: string;
  url: string;
};

export const AS_IT_IS = "as it is";
export const WITH_PACKAGES = "with the packages of this checkout";

/** A maintainer sets it on a PR that breaks a template on purpose. */
export const ACCEPT_LABEL = "accept-template-break";

/** GitHub takes 65536 characters in a comment or an issue body. */
const REPORT_LIMIT = 50_000;

/** A static image, so no repository name goes to the badge service. */
const ISSUE_BUTTON =
  "https://img.shields.io/badge/Open%20an%20issue-1f883d?logo=github&logoColor=white";

/** First line of the PR comment. The workflow finds its own comment by it. */
const COMMENT_MARKER = "<!-- ecosystem-ci -->";

/** Start of the title of an issue that tracks a break: `Adapt to owner/name#123`. */
const ISSUE_TITLE = "Adapt to";

/** The suite that imports every package in an empty project. */
const IMPORT_CHECK = "packages in an empty project";

export const suites: Suite[] = [];

const inActions = !!process.env.GITHUB_ACTIONS;

/** Outside the checkout, so a cloned repository never reads its config. */
export function defaultWorkspace(): string {
  return path.join(process.env.RUNNER_TEMP ?? os.tmpdir(), "ecosystem-ci");
}

/** Runs the GitHub CLI. It needs GH_TOKEN. */
export function gh(...args: string[]): string {
  const result = spawnSync("gh", args, { encoding: "utf8" });
  if (result.status !== 0) {
    throw new Error(`gh ${args.join(" ")}\n${result.stderr}`);
  }
  return result.stdout;
}

/** Runs a shell command, prints its output and keeps the end of it. */
export function sh(
  command: string,
  cwd: string,
): Promise<Pick<Step, "ok" | "seconds" | "tail">> {
  const started = Date.now();
  console.log(inActions ? `::group::${command}` : `\n$ ${command}  (${cwd})`);
  return new Promise((resolve) => {
    const child = spawn(command, {
      cwd,
      shell: true,
      env: {
        ...process.env,
        CI: "true",
        // Lets a repository skip tests that make no sense in this run.
        ECOSYSTEM_CI: "true",
        NUXT_TELEMETRY_DISABLED: "1",
        DO_NOT_TRACK: "1",
      },
    });
    let output = "";
    const keep = (chunk: Buffer | string) => {
      process.stdout.write(chunk);
      output = (output + chunk.toString()).slice(-20_000);
    };
    let finished = false;
    const done = (ok: boolean) => {
      if (finished) return;
      finished = true;
      if (inActions) console.log("::endgroup::");
      resolve({
        ok,
        seconds: Math.round((Date.now() - started) / 100) / 10,
        tail: stripVTControlCharacters(output)
          .trim()
          .split("\n")
          .slice(-60)
          .join("\n"),
      });
    };
    child.stdout.on("data", keep);
    child.stderr.on("data", keep);
    child.on("error", (error) => {
      keep(`${error}\n`);
      done(false);
    });
    child.on("close", (code) => done(code === 0));
  });
}

/** Packs every published package of this checkout, as a release would. */
export function packPackages(rootDir: string, dest: string): Packages {
  fs.rmSync(dest, { recursive: true, force: true });
  fs.mkdirSync(dest, { recursive: true });
  const packages: Packages = {};
  const packagesDir = path.join(rootDir, "packages");
  for (const entry of fs.readdirSync(packagesDir).sort()) {
    const dir = path.join(packagesDir, entry);
    const manifestPath = path.join(dir, "package.json");
    if (!fs.existsSync(manifestPath)) continue;
    const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
    if (manifest.private) continue;
    if (
      manifest.files?.includes("dist") &&
      !fs.existsSync(path.join(dir, "dist"))
    ) {
      throw new Error(
        `${manifest.name} is not built. Run: pnpm run build --filter='./packages/*'`,
      );
    }
    const packed = spawnSync("pnpm", ["pack", "--pack-destination", dest], {
      cwd: dir,
      encoding: "utf8",
    });
    const tarball = path.join(
      dest,
      `${manifest.name.replace("@", "").replace("/", "-")}-${manifest.version}.tgz`,
    );
    if (packed.status !== 0 || !fs.existsSync(tarball)) {
      throw new Error(
        `pnpm pack failed for ${manifest.name}:\n${packed.stdout}${packed.stderr}`,
      );
    }
    packages[manifest.name] = { tarball, version: manifest.version };
  }
  return packages;
}

/**
 * Adds the packages under test to a `pnpm-workspace.yaml`. Overrides reach
 * direct and transitive dependencies alike.
 *
 * Two guards are turned off for the tarballs, as in vite-ecosystem-ci.
 * `strictDepBuilds` stays as the repository has it: a new build script in a
 * package would stop a shop's install too, so the run should fail on it.
 */
export function withOverrides(yaml: string, packages: Packages): string {
  const block = Object.entries(packages)
    .map(([name, { tarball }]) => `  "${name}": "file:${tarball}"\n`)
    .join("");
  let result = /^overrides:[ \t]*$/m.test(yaml)
    ? yaml.replace(/^overrides:[ \t]*\r?\n/m, `overrides:\n${block}`)
    : `${yaml.trimEnd()}\n\noverrides:\n${block}`;
  for (const [key, value] of [
    ["minimumReleaseAge", "0"],
    ["blockExoticSubdeps", "false"],
  ]) {
    const line = new RegExp(`^${key}:.*$`, "m");
    result = line.test(result)
      ? result.replace(line, `${key}: ${value}`)
      : `${result.trimEnd()}\n${key}: ${value}\n`;
  }
  return result;
}

/**
 * Two copies of a package break `instanceof` between them. A registry copy of
 * a package under test means an override missed it.
 */
export function copiesStep(
  phase: string,
  lockfile: string,
  underTest: string[],
): Step {
  const versions: Record<string, Set<string>> = {};
  for (const [, name, version] of lockfile.matchAll(
    /^ {2}'(@shopware\/[^@']+)@([^'(]+)/gm,
  )) {
    versions[name] ??= new Set();
    versions[name].add(version);
  }
  const problems = Object.entries(versions)
    .filter(
      ([name, found]) =>
        found.size > 1 ||
        (underTest.includes(name) && ![...found][0].startsWith("file:")),
    )
    .map(([name, found]) => `${name}: ${[...found].join(", ")}`);
  return {
    phase,
    name: "one copy of every @shopware/* package",
    ok: problems.length === 0,
    seconds: 0,
    tail: problems.join("\n"),
  };
}

export async function runInRepo(
  options: RunOptions & RepoOptions,
): Promise<void> {
  const name = options.repo
    .replace(/\.git$/, "")
    .split("/")
    .pop() as string;
  const dir = path.join(options.workspace, name);
  const suite: Suite = {
    name,
    repo: options.repo,
    verified: options.verify,
    steps: [],
  };
  suites.push(suite);
  const step = async (
    phase: string,
    stepName: string,
    command: string,
    cwd = dir,
  ) => {
    const result = await sh(command, cwd);
    suite.steps.push({ phase, name: stepName, ...result });
    return result.ok;
  };
  const lockfile = () =>
    fs.readFileSync(path.join(dir, "pnpm-lock.yaml"), "utf8");

  fs.rmSync(dir, { recursive: true, force: true });
  if (options.fromDir) {
    fs.cpSync(options.fromDir, dir, {
      recursive: true,
      filter: (source) =>
        !/\/(node_modules|\.nuxt|\.output|\.git)$/.test(source),
    });
  } else {
    const url = options.repo.includes(":")
      ? options.repo
      : `https://github.com/${options.repo}.git`;
    const clone = `git clone --depth=1 --branch ${options.branch ?? "main"} "${url}" "${dir}"`;
    if (!(await step(AS_IT_IS, "clone", clone, options.workspace))) return;
  }

  const { scripts = {} } = JSON.parse(
    fs.readFileSync(path.join(dir, "package.json"), "utf8"),
  );
  const tasks = [options.build ?? [], options.test ?? []].flat();
  const command = (task: string) => (scripts[task] ? `pnpm run ${task}` : task);

  if (options.verify) {
    let green = await step(
      AS_IT_IS,
      "install",
      "pnpm install --frozen-lockfile",
    );
    if (green) {
      const copies = copiesStep(AS_IT_IS, lockfile(), []);
      suite.steps.push(copies);
      green = copies.ok;
    }
    for (const task of tasks) {
      green = green && (await step(AS_IT_IS, task, command(task)));
    }
    if (!green) return;
  }

  const workspaceFile = path.join(dir, "pnpm-workspace.yaml");
  fs.writeFileSync(
    workspaceFile,
    withOverrides(
      fs.existsSync(workspaceFile)
        ? fs.readFileSync(workspaceFile, "utf8")
        : "",
      options.packages,
    ),
  );
  for (const leftover of ["node_modules", ".nuxt", ".output"]) {
    fs.rmSync(path.join(dir, leftover), { recursive: true, force: true });
  }
  if (
    !(await step(WITH_PACKAGES, "install", "pnpm install --no-frozen-lockfile"))
  ) {
    return;
  }
  suite.steps.push(
    copiesStep(WITH_PACKAGES, lockfile(), Object.keys(options.packages)),
  );
  // No early exit: the report should show everything that broke.
  for (const task of tasks) {
    await step(WITH_PACKAGES, task, command(task));
  }
}

function jsEntries(manifest: {
  exports?: unknown;
  main?: string;
  module?: string;
}): string[] {
  const isJs = (target: unknown) =>
    typeof target === "string" && /\.(mjs|cjs|js)$/.test(target);
  if (!manifest.exports) {
    return isJs(manifest.module ?? manifest.main) ? ["."] : [];
  }
  const reaches = (target: unknown): boolean =>
    isJs(target) ||
    (!!target &&
      typeof target === "object" &&
      Object.values(target).some(reaches));
  return typeof manifest.exports === "object"
    ? Object.entries(manifest.exports as object)
        .filter(([key, target]) => key.startsWith(".") && reaches(target))
        .map(([key]) => key)
    : ["."];
}

/**
 * Imports every JavaScript entry point of each package in an empty project. A
 * runtime dependency that is not declared cannot hide behind a template's tree
 * there.
 */
export async function importPackages(options: RunOptions): Promise<void> {
  const suite: Suite = { name: IMPORT_CHECK, steps: [] };
  suites.push(suite);
  for (const [name, { tarball }] of Object.entries(options.packages)) {
    const manifest = JSON.parse(
      spawnSync("tar", ["-xOzf", tarball, "package/package.json"], {
        encoding: "utf8",
      }).stdout,
    );
    const entries = jsEntries(manifest);
    if (!entries.length) continue;
    const dir = path.join(options.workspace, "imports", name.replace("/", "+"));
    fs.rmSync(dir, { recursive: true, force: true });
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(
      path.join(dir, "package.json"),
      JSON.stringify({
        name: "probe",
        private: true,
        type: "module",
        dependencies: { [name]: `file:${tarball}` },
      }),
    );
    fs.writeFileSync(
      path.join(dir, "pnpm-workspace.yaml"),
      withOverrides("", options.packages),
    );
    fs.writeFileSync(
      path.join(dir, "probe.mjs"),
      entries
        .map(
          (entry) =>
            `await import(${JSON.stringify(path.posix.join(name, entry))});\n`,
        )
        .join(""),
    );
    const result = await sh(
      "pnpm install --ignore-scripts && node probe.mjs",
      dir,
    );
    suite.steps.push({
      phase: WITH_PACKAGES,
      name: `import ${name}`,
      ...result,
    });
  }
}

export function isGreen(suite: Suite): boolean {
  return suite.steps.every((step) => step.ok);
}

/** The break is wanted: a labelled PR, and an open issue that links it. */
export function isAccepted(suite: Suite): boolean {
  return !!suite.acceptance?.issue && suite.acceptance.label;
}

const passes = (suite: Suite) => isGreen(suite) || isAccepted(suite);

/** The lines of a failed step that say what broke. */
function errorLines(step: Step, max = 10): string[] {
  const lines = [
    ...new Set(
      step.tail
        .split("\n")
        .map((line) => line.trim())
        .filter(Boolean),
    ),
  ];
  const errors = lines.filter((line) => /error|\bFAIL\b|ERR_/i.test(line));
  return (errors.length ? errors : lines.slice(-5))
    .slice(0, max)
    .map((line) => line.slice(0, 240));
}

/** Green on its own and red with the packages: the change broke it. */
function brokenByPackages(suite: Suite): boolean {
  return (
    /^[\w.-]+\/[\w.-]+$/.test(suite.repo ?? "") &&
    !!suite.verified &&
    !isGreen(suite) &&
    suite.steps.every((step) => step.ok || step.phase === WITH_PACKAGES)
  );
}

/**
 * A break is wanted when a PR has the label and the template repository has an
 * open issue for that PR. The title of the issue names the PR, as the button in
 * the comment writes it. A mention in a text does not count: a bug report may
 * name an old PR. The PR is the one of this run, or a merged one: then the
 * break is on the base branch, and no later PR caused it.
 */
export function findAcceptance(
  repo: string,
  source: string,
  own?: number,
): Acceptance | undefined {
  const linked = new Map<number, string>();
  const issues = gh(
    "api",
    `repos/${repo}/issues?state=open&per_page=100`,
    "--paginate",
    "--jq",
    ".[] | select(.pull_request | not) | [.html_url, .title] | @json",
  );
  for (const line of issues.split("\n").filter(Boolean)) {
    const [url, title]: string[] = JSON.parse(line);
    const prefix = `${ISSUE_TITLE} ${source}#`;
    const number = title.startsWith(prefix)
      ? Number(/^\d+/.exec(title.slice(prefix.length))?.[0])
      : 0;
    if (number && !linked.has(number)) linked.set(number, url);
  }
  const pull = (number: number) => {
    const [merged, labels]: [boolean, string[]] = JSON.parse(
      gh(
        "api",
        `repos/${source}/pulls/${number}`,
        "--jq",
        "[.merged, [.labels[].name]] | @json",
      ),
    );
    return { merged, label: labels.includes(ACCEPT_LABEL) };
  };
  const mine: Acceptance | undefined = own
    ? { pr: `${source}#${own}`, issue: linked.get(own), label: pull(own).label }
    : undefined;
  if (mine?.issue && mine.label) return mine;
  for (const [number, issue] of [...linked].slice(0, 20)) {
    if (number === own) continue;
    try {
      const { merged, label } = pull(number);
      if (merged && label) return { pr: `${source}#${number}`, issue, label };
    } catch {
      // The number is an issue, not a pull request.
    }
  }
  return mine;
}

/** A link that opens a filled-in issue in the template repository. */
function issueUrl(suite: Suite, pr: PullRequest, run: string): string {
  const failed = suite.steps.filter((step) => !step.ok);
  const body = [
    "### Problem",
    "",
    `- The packages of ${pr.url} break this template.`,
    `- Failed: ${failed.map((step) => `\`${step.name}\``).join(", ")}`,
    `- Run: ${run}`,
    "",
    "### Errors",
    "",
    "```text",
    ...failed.flatMap((step) => errorLines(step)).slice(0, 10),
    "```",
  ].join("\n");
  const query = new URLSearchParams({
    title: `${ISSUE_TITLE} ${pr.ref}: ${pr.title}`,
    body,
  });
  return `https://github.com/${suite.repo}/issues/new?${query}`;
}

/** One failed step: the lines that say what broke, and the end of its output. */
function renderStep(step: Step): string {
  return [
    `\`${step.name}\` failed:`,
    "",
    "````text",
    ...errorLines(step),
    "````",
    "",
    "<details><summary>End of the output</summary>",
    "",
    "````text",
    step.tail.slice(-2000),
    "````",
    "",
    "</details>",
  ].join("\n");
}

/** The result table, and what failed in each suite. `own` is the PR of the run. */
function renderResults(source: string, own?: string): string[] {
  const cell = (suite: Suite, phase: string) => {
    const steps = suite.steps.filter((step) => step.phase === phase);
    const failed = steps.filter((step) => !step.ok);
    if (failed.length) {
      return `❌ ${failed.map((step) => `\`${step.name}\``).join(", ")}${isAccepted(suite) ? " (accepted)" : ""}`;
    }
    const skipped = phase === AS_IT_IS ? !suite.verified : !steps.length;
    return skipped ? "not run" : "✅";
  };
  let title = "❌ Ecosystem CI: failed";
  if (suites.every(isGreen)) title = "✅ Ecosystem CI: passed";
  else if (suites.every(passes)) title = "⚠️ Ecosystem CI: accepted break";
  const lines = [`## ${title}`, ""];
  const templates = suites.filter((suite) => suite.repo);
  if (templates.length) {
    lines.push(
      `| Template | On its own | With the packages of ${source} |`,
      "| :-- | :-- | :-- |",
      ...templates.map((suite) => {
        const name = /^[\w.-]+\/[\w.-]+$/.test(suite.repo ?? "")
          ? `[${suite.name}](https://github.com/${suite.repo})`
          : suite.name;
        return `| ${name} | ${cell(suite, AS_IT_IS)} | ${cell(suite, WITH_PACKAGES)} |`;
      }),
      "",
    );
  }
  const imports = suites.find((suite) => suite.name === IMPORT_CHECK);
  if (imports) {
    lines.push(
      isGreen(imports)
        ? "✅ Every package loads in an empty project."
        : "❌ A package does not load in an empty project.",
      "",
    );
  }

  const blocks = suites.flatMap((suite) => {
    const failed = suite.steps.filter((step) => !step.ok);
    if (!failed.length) return [];
    let verdict = `Green on its own, red with the packages of ${source}.`;
    if (failed[0].phase === AS_IT_IS) {
      verdict = `Red on its own. The packages of ${source} did not break it.`;
    } else if (!suite.verified) {
      verdict = `Red with the packages of ${source}. It did not run on its own first.`;
    }
    if (suite.acceptance && isAccepted(suite)) {
      const { pr, issue } = suite.acceptance;
      verdict += `\n\nAccepted while ${issue} is open: ${pr === own ? "this PR" : pr} has the label \`${ACCEPT_LABEL}\`.`;
    }
    const heading = suite.repo
      ? `### ${suite.name}\n\n${verdict}`
      : `### ${suite.name[0].toUpperCase()}${suite.name.slice(1)}`;
    return [heading, ...failed.map(renderStep)];
  });
  let size = lines.join("\n").length;
  for (const block of blocks) {
    size += block.length;
    if (size > REPORT_LIMIT) {
      lines.push("More steps failed. The full run has them.", "");
      break;
    }
    lines.push(block, "");
  }
  return lines;
}

/** The packages under test, folded: they are the same in every run of a PR. */
function renderPackages(packages: Packages): string {
  const names = Object.entries(packages).map(
    ([name, { version }]) => `\`${name}@${version}\``,
  );
  return [
    `<details><summary>${names.length} packages under test</summary>`,
    "",
    names.join(", "),
    "",
    "</details>",
  ].join("\n");
}

/**
 * The run in the shape of a job summary or an issue body. `source` says where
 * the packages come from, such as "this PR". `own` is the PR of the run.
 */
export function renderReport(
  packages: Packages,
  source = "this checkout",
  own?: string,
): string {
  return `${[...renderResults(source, own), renderPackages(packages)].join("\n")}\n`;
}

/** The report as a PR comment: what broke, and what to do about it. */
export function renderComment(
  packages: Packages,
  pr: PullRequest,
  run: string,
): string {
  const lines = [COMMENT_MARKER, ...renderResults("this PR", pr.ref)];
  const open = suites.filter(
    (suite) => brokenByPackages(suite) && !isAccepted(suite),
  );
  if (open.length) {
    const labelled = open.some((suite) => suite.acceptance?.label);
    lines.push(
      "### What now",
      "",
      "- **The break is not wanted:** fix it in this PR.",
      "- **The change is wanted:** the template has to follow. This check passes after these steps:",
      ...open.map((suite, index) =>
        suite.acceptance?.issue
          ? `  ${index + 1}. ✅ An issue in \`${suite.repo}\` tracks this PR: ${suite.acceptance.issue}`
          : `  ${index + 1}. Open an issue in \`${suite.repo}\`. The errors and a link to this PR are filled in. [![Open an issue](${ISSUE_BUTTON})](${issueUrl(suite, pr, run)})${labelled ? ` Then [run this check again](${run}).` : ""}`,
      ),
      labelled
        ? `  ${open.length + 1}. ✅ This PR has the label \`${ACCEPT_LABEL}\`.`
        : `  ${open.length + 1}. Add the label \`${ACCEPT_LABEL}\` to this PR. That starts this check again.`,
      "",
    );
  }
  lines.push(
    "---",
    "",
    renderPackages(packages),
    "",
    `<sub>[Full run](${run})</sub>`,
  );
  return `${lines.join("\n")}\n`;
}

/** The pull request of this run, from the event GitHub Actions gives the job. */
function pullRequest(): PullRequest | undefined {
  const eventPath = process.env.GITHUB_EVENT_PATH;
  if (!eventPath || !fs.existsSync(eventPath)) return undefined;
  const pr = JSON.parse(fs.readFileSync(eventPath, "utf8")).pull_request;
  return (
    pr && {
      number: pr.number,
      ref: `${process.env.GITHUB_REPOSITORY}#${pr.number}`,
      title: pr.title,
      url: pr.html_url,
    }
  );
}

/**
 * Reads the results of a run and writes the report, the job summary and the PR
 * comment. With GH_TOKEN it asks GitHub which breaks are wanted. Returns the
 * exit code.
 */
export function report(workspace: string): number {
  const file = path.join(workspace, "report.json");
  const { packages, suites: ran }: { packages: Packages; suites: Suite[] } =
    JSON.parse(fs.readFileSync(file, "utf8"));
  suites.splice(0, suites.length, ...ran);
  const pr = pullRequest();
  const repository = process.env.GITHUB_REPOSITORY;
  for (const suite of suites) {
    delete suite.acceptance;
    if (!process.env.GH_TOKEN || !repository || !brokenByPackages(suite)) {
      continue;
    }
    try {
      suite.acceptance = findAcceptance(
        suite.repo as string,
        repository,
        pr?.number,
      );
    } catch (error) {
      console.warn(
        `No answer from GitHub about ${suite.repo}:\n${error instanceof Error ? error.message : error}`,
      );
    }
  }

  const ref = process.env.GITHUB_REF_NAME;
  const source = pr ? "this PR" : ref ? `\`${ref}\`` : undefined;
  const text = renderReport(packages, source, pr?.ref);
  fs.writeFileSync(path.join(workspace, "report.md"), text);
  fs.writeFileSync(file, JSON.stringify({ packages, suites }, null, 2));
  if (process.env.GITHUB_STEP_SUMMARY) {
    fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, text);
  }
  if (pr) {
    const run = `${process.env.GITHUB_SERVER_URL}/${repository}/actions/runs/${process.env.GITHUB_RUN_ID}`;
    fs.writeFileSync(
      path.join(workspace, "comment.md"),
      renderComment(packages, pr, run),
    );
  }
  console.log(`\n${text}\nReport: ${path.join(workspace, "report.md")}`);
  return suites.every(passes) ? 0 : 1;
}
