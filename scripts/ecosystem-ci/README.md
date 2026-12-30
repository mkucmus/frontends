# Ecosystem CI

Tests the templates that live in their own repositories against the packages of this checkout. A pilot for #2941.

The suite format and the flow follow [vite-ecosystem-ci](https://github.com/vitejs/vite-ecosystem-ci).

## What a run does

1. Packs every published package in `packages/*`, as a release would.
2. Imports each package in an empty project. A runtime dependency that is not declared fails here.
3. For each suite:
   - Clones the template repository and runs it as it is: frozen install, build, test. A template that is red on its own is reported as such and not tested further.
   - Overrides every `@shopware/*` package with the packed one, installs again, and runs build and test again.
   - Checks that the install has one copy of every `@shopware/*` package.

The report goes to the job summary, and to a comment on the pull request. Locally it is `report.md` in the workspace.

## Run it

```bash
pnpm run build --filter='./packages/*'
pnpm run ecosystem-ci                         # every suite
pnpm run ecosystem-ci vue-starter-template    # one suite
pnpm run ecosystem-ci vue-starter-template --branch my-fix
pnpm run ecosystem-ci vue-starter-template --from-dir ../vue-starter-template
```

- `--branch` tests another branch of the template repository.
- `--from-dir` copies a local checkout in place of a clone.
- `--no-verify` skips the run of the template as it is.
- `--no-report` only writes `report.json`. `pnpm run ecosystem-ci:report` then writes the report. CI runs the two as separate steps.
- `--workspace` sets the working directory. The default is a folder in the system temp directory.

## Add a template

Add `suites/<template id>.ts`. The template repository needs:

- a committed `pnpm-lock.yaml`,
- the scripts the suite names: `ecosystem-ci:build`, `typecheck` and `test` for the starter. Name each check on its own. A known type error then does not hide a failed unit test,
- no `prepare`, `prepack` or `postinstall` script, when projects install it as a Nuxt layer from GitHub.

## In CI

`.github/workflows/ecosystem-ci.yml` runs the suites for pull requests that change `packages/**`, every night, and by hand.

A pull request gets the report as one comment:

- It lists the errors of each failed step. A later run updates the same comment. A green run posts no new one.
- When the change breaks a template that is green on its own, the comment has a button. It opens an issue in the template repository, filled in with the errors and a link to the pull request.
- When a step before the suites fails, such as the package build, the comment says so.
- A second job posts it. The job that runs the code of the pull request has no write access.
- A pull request from a fork gets no comment, because its token is read-only. Its report stays in the job summary.

### A break that is wanted

A change may break a template on purpose. The check then passes when both are true:

- The template repository has an open issue for the pull request. Its title starts with `Adapt to <owner>/<name>#<number>`. The button in the comment opens it with that title.
- The pull request has the label `accept-template-break`. Adding the label starts the check again.

The comment shows which of the two is still missing. More to know:

- Close the issue when the template follows. Until then its errors are known, see below.
- Only the title counts. An issue that names the pull request in its text does not accept anything.
- Only a template that is green on its own can be accepted. A failed import check cannot.
- An issue that is opened after the label starts nothing, because it is in another repository. Run the check again then. The comment links the run.
- The step that writes the report reads the labels and the issues with the token of the job. The step that runs the templates has no token.
- The job needs `pull-requests: read` and `issues: read`. Without `issues: read` GitHub answers with an empty list of issues and no error, so no break is ever accepted.

### A break that is merged already

A later pull request shows only what it breaks itself:

- An error counts as known when an open issue for a merged, labelled pull request lists it.
- Known errors are left out of the report. One line links the issue.
- Only known errors left: the check passes, and there is no comment. The nightly run opens no second issue.
- Any other error fails the check, and the button opens an issue with only the new errors.
- The line number and versions do not matter in the comparison. The file and the message do.
- An error that the issue does not list counts as new. Add the line to the issue to make it known.

### A template branch

A run by hand takes a branch of the template repository. Use it for a template branch that follows a breaking change, and start the run on the branch of the pull request:

- The template does not run as it is first. That branch needs the packages of the checkout, so on its own it is red until they are released.
- The run does not open or close the nightly issue.

The nightly run opens an issue in the template repository when the template is red with the packages of `main`. It closes the issue when the run is green again. That needs the secret `ECOSYSTEM_CI_TOKEN` with write access to the issues there.

A failed run on `main` also notifies Slack through `failed-job-check.yml`. A run for a pull request does not. A break that is accepted does not either, because that run is green.
