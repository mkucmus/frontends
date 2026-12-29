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

export type Suite = { name: string; repo?: string; steps: Step[] };

export const AS_IT_IS = "as it is";
export const WITH_PACKAGES = "with the packages of this checkout";

export const suites: Suite[] = [];

const inActions = !!process.env.GITHUB_ACTIONS;

/** Outside the checkout, so a cloned repository never reads its config. */
export function defaultWorkspace(): string {
  return path.join(process.env.RUNNER_TEMP ?? os.tmpdir(), "ecosystem-ci");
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
  const suite: Suite = { name, repo: options.repo, steps: [] };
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
  const suite: Suite = { name: "packages in an empty project", steps: [] };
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

/** The run in the shape of a job summary, a PR comment or an issue body. */
export function renderReport(packages: Packages): string {
  const cell = (suite: Suite, phase: string) => {
    const steps = suite.steps.filter((step) => step.phase === phase);
    const failed = steps.filter((step) => !step.ok);
    if (!steps.length)
      return suite.repo && phase === WITH_PACKAGES ? "not run" : "-";
    return failed.length
      ? `**failed**: ${failed.map((step) => `\`${step.name}\``).join(", ")}`
      : "passed";
  };
  const lines = [
    `## Ecosystem CI: ${suites.every(isGreen) ? "passed" : "failed"}`,
    "",
    `Packages under test: ${Object.entries(packages)
      .map(([name, { version }]) => `\`${name}@${version}\``)
      .join(", ")}`,
    "",
    `| Suite | As it is | With the packages of this checkout |`,
    "| --- | --- | --- |",
    ...suites.map(
      (suite) =>
        `| ${suite.name} | ${cell(suite, AS_IT_IS)} | ${cell(suite, WITH_PACKAGES)} |`,
    ),
  ];
  for (const suite of suites) {
    const failed = suite.steps.filter((step) => !step.ok);
    if (!failed.length) continue;
    if (suite.repo) {
      lines.push(
        "",
        failed[0].phase === AS_IT_IS
          ? `\`${suite.repo}\` is red on its own. This checkout did not break it.`
          : `\`${suite.repo}\` is green on its own and red with the packages of this checkout.`,
      );
    }
    for (const step of failed) {
      lines.push(
        "",
        `<details><summary>${suite.name}: ${step.name}, ${step.phase}</summary>`,
        "",
        "````",
        step.tail,
        "````",
        "",
        "</details>",
      );
    }
  }
  return `${lines.join("\n")}\n`;
}
