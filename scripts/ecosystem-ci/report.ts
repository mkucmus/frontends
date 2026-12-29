import * as path from "node:path";

import { defaultWorkspace, report } from "./utils";

/**
 * Writes the report of the last run: the job summary and the PR comment. With
 * GH_TOKEN it asks GitHub which breaks are wanted, so its own step in CI has
 * the token and the step that runs the templates has none.
 *
 * pnpm run ecosystem-ci:report [--workspace <dir>]
 */
const flag = process.argv.indexOf("--workspace");
process.exitCode = report(
  path.resolve(flag === -1 ? defaultWorkspace() : process.argv[flag + 1]),
);
