# CI/CD Pipeline Architecture

This document describes the CI/CD architecture for this project. Source of
truth for all CI values lives in [`.github/config/ci-config.yml`](https://github.com/sergienko4/israeli-bank-scrapers-to-actual-budget/blob/main/.github/config/ci-config.yml).

## Overview

The PR DAG lives **inline in `pr.yml`** as the single source of truth. Other
workflows (`release.yml`, `e2e-schedule.yml`, etc.) compose the same logic via
**composite actions** under `.github/actions/*`. Shared values live in
`.github/config/ci-config.yml`. The only reusable workflow is
`_e2e-suite.yml`, which is shared by `pr.yml` (per-PR) and `e2e-schedule.yml`
(weekly cron).

> **Looking for the release → deploy flow** (merge → `release-please` → tag →
> `release.yml` images + `docs.yml` site)? That end-to-end journey has its own
> page: [Release &amp; Deployment Pipeline](https://github.com/sergienko4/israeli-bank-scrapers-to-actual-budget/blob/main/docs/architecture/release-pipeline.md). This page
> covers the **PR gate** that precedes it.

```mermaid
graph TD
  subgraph Workflows["Workflows (triggers + jobs)"]
    PR[pr.yml<br/>PR + push to main]
    REL[release.yml<br/>tag push v*]
    SCH[release-please.yml<br/>push to main]
    DOCS[docs.yml<br/>tag push v*]
    E2ES[e2e-schedule.yml<br/>weekly]
    LFR[lockfile-refresh.yml<br/>weekly + 4-hourly cron + push to main]
    DMR[dependabot-meta-render.yml<br/>after PR Pipeline]
    DAM[dependabot-auto-merge.yml<br/>after PR Pipeline + push/cron]
    LFS[lockfile-sync.yml<br/>PR edits manifest]
    LFG[lockfile-refresh-guard.yml<br/>refresh PR push]
  end

  subgraph Reusable["Reusable workflows"]
    E2E[_e2e-suite.yml<br/>shared E2E pipeline]
  end

  subgraph Composites[".github/actions/* composites"]
    SETUP[ci/setup<br/>node + npm ci]
    CAM[docker/camoufox-cache]
    BUILD[docker/build-image<br/>NEW]
    TRIVY[security/trivy-scan]
  end

  PR --> E2E
  PR -.triggers.-> DMR
  PR -.triggers.-> DAM
  E2ES --> E2E
  LFR -.opens PR.-> PR
  LFS -.uploads lockfile artifact.-> PR
  LFG -.disarms refresh PR.-> PR
  PR -.uses.-> SETUP
  PR -.uses.-> BUILD
  PR -.uses.-> TRIVY
  REL -.uses.-> BUILD
  E2E -.uses.-> SETUP
  E2E -.uses.-> BUILD
  SCH -.uses.-> SETUP
  DOCS -.uses.-> SETUP
  E2E -.uses.-> CAM
  SCH -.uses.-> CAM
```

> **Why inline, not a `_ci.yml` reusable workflow?** Reusable workflows
> always prefix nested job check-names with the calling job's name
> (e.g. `ci / Build & Audit`). The branch-protection ruleset on `main`
> requires bare names (e.g. `Build & Audit`), so the PR DAG MUST live
> at the top level of `pr.yml`. DRY across workflows is achieved through
> composites and central config instead.

## The PR DAG (`pr.yml`)

```mermaid
graph LR
  build[Build & Audit]
  validate[Test & Lint]
  docs[Documentation Quality]
  security[CodeQL Security Scan]
  semgrep[Semgrep Security Scan]
  trivy[Container Security Scan]
  licenses[License Compliance]
  sonar[SonarCloud Analysis]
  e2e[E2E Tests]
  pass[CI Pass aggregator]

  build -->|dist ready| validate
  build -->|dist ready| e2e
  validate --> sonar
  build --> pass
  validate --> pass
  docs --> pass
  security --> pass
  semgrep --> pass
  trivy --> pass
  licenses --> pass
  sonar --> pass
  e2e --> pass
```

9 parallel jobs at peak (well under GitHub Free's 20-concurrent limit).

`Audit dependencies` is the last step of `Build & Audit`. Right after `dist`
is uploaded, the `Mark dist ready` step sets the job's `dist_ready` output.
`Test & Lint` and `E2E Tests` wait for that output, not for the job result.
A pull request that adds an advisory therefore fails `Build & Audit` and
`CI Pass`, and its tests still run and report. `SonarCloud Analysis` runs
whenever `Test & Lint` passes.

The audit compares the change with the commit it builds on, `HEAD^1`: the
`main` commit a pull request's merge commit was built on, or the previous
commit on a push to `main`. Only an advisory the change adds, or brings into
the production tree, fails the step. Any other is a warning, because no change
in the pull request caused it; the `advisory` job of
[`lockfile-refresh.yml`](https://github.com/sergienko4/israeli-bank-scrapers-to-actual-budget/blob/main/docs/architecture/ci-pipeline.md#lockfile-refresh-lockfile-refreshyml)
follows it up on `main`. Rationale and rejected alternatives:
[ADR-0006](https://github.com/sergienko4/israeli-bank-scrapers-to-actual-budget/blob/main/docs/decisions/ADR-0006-block-only-added-advisories.md).

`E2E Tests` receives its secrets only when the audit found the tree clean
(the job's `audit_clean` output). A tree with an advisory that
`config/audit-policy.mjs` does not accept never runs next to them, including
one the audit let through because `main` already has it. Without them
the Telegram suites and the Google OAuth smoke skip themselves, so until
`main` audits clean a green `E2E Tests` covers only the suites that need no
secret, and a pull request can merge without the others having run.
Re-running the workflow audits again against the live advisory database, so
`E2E Tests` gets its secrets back only when that audit finds nothing. A new
push or a rebase works the same way.

## Required check-name preservation

Branch protection requires these 8 exact names. Every `name:` in `pr.yml`
matches this list verbatim:

| Required name              | Emitter                                |
|----------------------------|----------------------------------------|
| `Build & Audit`            | `pr.yml` → `build` job                 |
| `Test & Lint`              | `pr.yml` → `validate` job              |
| `Documentation Quality`    | `pr.yml` → `docs` job                  |
| `CodeQL Security Scan`     | `pr.yml` → `security` job              |
| `Container Security Scan`  | `pr.yml` → `trivy` job                 |
| `License Compliance`       | `pr.yml` → `licenses` job              |
| `SonarCloud Analysis`      | `pr.yml` → `sonar` job                 |
| `E2E Tests / E2E Tests`    | `pr.yml` → `e2e` job → `_e2e-suite.yml`|

Optional new checks (not required — adding a name to the ruleset is a
maintainer action, so new jobs gate merges through `ci-pass` instead):

| Optional name            | Emitter                          |
|--------------------------|----------------------------------|
| `CI Pass`                | `pr.yml` → `ci-pass` aggregator  |
| `Semgrep Security Scan`  | `pr.yml` → `semgrep` job         |

## Release signal guard

`Build & Audit` runs a `Release signal guard` step on pull requests. It fails
the PR when `package.json` `dependencies` or `overrides` change, or when the
Dockerfile `FROM` base image changes, under a title release-please will not
release on — so a bump that ships inside the image can never merge silently.
The Dockerfile is watched because Dependabot's `docker` ecosystem edits only
that file, which a manifest-only comparison cannot see. The step lives inside
an already-required job deliberately — a new top-level job would need a
branch-protection ruleset change to be enforced. Policy:
`scripts/release-signal-logic.mjs`; see
[release-pipeline.md](https://github.com/sergienko4/israeli-bank-scrapers-to-actual-budget/blob/main/docs/architecture/release-pipeline.md).

## Central config: `.github/config/ci-config.yml`

Holds all CI-only constants in one file:

| Section    | Contents                                            |
|------------|-----------------------------------------------------|
| `project`  | name, owner, repo, repo_url, dockerhub_repo, license|
| `runtime`  | node version, npm version, python version           |
| `docker`   | image name, tag aliases, platforms                  |
| `ci`       | runner OS, timeouts, trivy severity list            |
| `paths`    | config file locations                               |
| `badges`   | shields.io / gist endpoints                         |
| `actions`  | pinned action major versions (single allow-list)    |
| `readme`   | marker allow-list + supported-banks data            |

## Marker fragments

`scripts/render-readme-meta.mjs` reads `.github/config/ci-config.yml` +
`package.json` and rewrites only the content between markers like:

```markdown
<!-- meta:badges:start -->
... rendered content ...
<!-- meta:badges:end -->
```

| Marker name        | Rendered in                                   |
|--------------------|-----------------------------------------------|
| `badges`           | README.md, README.docker-hub.md               |
| `supported-banks`  | README.md, README.docker-hub.md               |
| `tech-stack`       | README.md                                     |
| `docker-image`     | README.md                                     |
| `dockerhub-tags`   | README.docker-hub.md                          |

Run modes:

```bash
npm run meta:render   # write changes
npm run meta:check    # exit 1 on drift (used in CI)
npm run meta:markers  # bash-validate marker pair structure
```

The renderer is **idempotent** (running twice produces identical bytes) and
**refuses** to run on malformed markers or unknown marker names.

### Dependabot auto-render

`tech-stack` embeds versions Dependabot bumps
(`@sergienko4/israeli-bank-scrapers`, `@actual-app/api`, `typescript`,
`vitest`, `engines.node`), and Dependabot cannot run `meta:render` itself, so
every such bump used to fail `Documentation Quality` on drift.

`dependabot-meta-render.yml` closes that gap: after `PR Pipeline` finishes on a
Dependabot pull request, it re-renders the fragments and commits them onto the
Dependabot branch, keeping the gate strict rather than relaxing it. It also
accepts a `workflow_dispatch` with a PR number, for pull requests opened before
the workflow existed.

Two constraints shape the trigger and the token:

- **`workflow_run`, not `pull_request`/`pull_request_target`.** A workflow
  initiated by Dependabot through `pull_request` gets a read-only
  `GITHUB_TOKEN` and no Actions secrets, and `pull_request_target` is
  restricted identically when the PR was *created by* Dependabot. `workflow_run`
  is GitHub's documented two-step handoff: it runs from the default branch,
  outside Dependabot's context, with normal secret access.
- **`RELEASE_TOKEN`, not `GITHUB_TOKEN`, for the push.** A `GITHUB_TOKEN` push
  does not start new workflow runs, which would leave the PR head with no
  status checks at all.

The commit subject carries `[dependabot skip]` so Dependabot keeps rebasing the
branch.

Privilege containment — **no head-supplied code executes**, and the job that
runs package code holds no secret. Three jobs split the work:

- **`resolve`** reads the pull request through the API with the read-only
  `GITHUB_TOKEN`, checking nothing out. The run skips (successfully, without
  rendering) unless the PR is open, authored by `dependabot[bot]`, headed in
  this repository, changes `package.json`, and changes nothing outside the
  manifest and the two rendered documents.
- **`render`** holds no secret. It checks out the default branch, installs from
  the default branch's lockfile with `--ignore-scripts`, overlays only data
  files (`package.json`, `README.md`, `README.docker-hub.md`) from the head,
  invokes the renderer through `node` rather than `npm run`, and hands the
  result on as a patch.
- **`push`** holds `RELEASE_TOKEN` and runs no package code. It applies the
  patch to a fresh checkout of the head `resolve` settled, only if
  `scripts/verify-bump-patch.mjs --mode meta-render` finds it changes nothing
  but the READMEs' generated blocks, then rotates the `allowScripts` pins
  itself and commits.

The push is never forced, so a concurrent Dependabot rebase rejects it and the
next run renders the newer head.

### Dependabot auto-merge

`dependabot-auto-merge.yml` lands safe Dependabot updates on `main` with no
human step. The decision itself lives in a pure, unit-tested module,
`scripts/dependabot-automerge-logic.mjs`, which reads the
`updated-dependencies` metadata block from the PR's one Dependabot commit:

| Update                                            | Action                          |
|---------------------------------------------------|---------------------------------|
| npm patch / minor                                 | approve + arm auto-merge        |
| GitHub Actions patch / minor                      | approve + arm auto-merge        |
| Docker patch, or a digest-only refresh            | approve + arm auto-merge        |
| npm, Actions or Docker major, or a Docker minor   | label `needs-manual-review`     |
| rotated install-script pin                        | skip (human approves the pin)   |
| any pip update (the docs toolchain)               | skip (a human merges it)        |
| unknown ecosystem, unclassified or unparseable    | skip (fail closed)              |

A skip outranks a label: one entry the policy cannot classify skips the whole
PR, even when another entry is a major.

Dependabot writes no `update-type` for Docker, so a Docker entry is
classified from the tag pair in its bump line. A tag change that alters the
variant suffix or the version precision, moves backwards or uses a named tag
is unclassified and skipped.

It runs on `workflow_run` after `PR Pipeline` completes, on a push to `main`,
every six hours, and on `workflow_dispatch` with a PR number. The same two
constraints as the meta-render workflow apply: `workflow_run` is the documented way
to reach secrets for a Dependabot-created PR, and every write uses
`RELEASE_TOKEN`, whose owner is the code owner the ruleset requires a review
from.

- **Pinned to the judged head.** The approval carries the head SHA as its
  `commit_id`, and auto-merge is armed with `--match-head-commit`, so a later
  push cannot ride an earlier verdict. The ruleset's required checks still gate
  the merge itself.
- **Vetted commits.** An author login comes from a commit's e-mail and a
  subject is free text; anyone with push access can set both, so neither is
  trusted on its own. The first commit must be `dependabot[bot]`'s and the
  only Dependabot commit: Dependabot rewrites its branch as a single commit,
  so a second one is not its shape, and its metadata would never be read.
  That commit must carry a valid signature from GitHub's `web-flow` key and
  Dependabot's exact author e-mail. That key signs every commit made through
  GitHub's web UI or API, so it proves GitHub made the commit, not
  Dependabot; write access stays the trust boundary. Meta-render
  commits are unsigned, so each `github-actions[bot]` commit is vetted by
  content: one parent, one of the three subjects meta-render writes, and a
  diff limited to the two rendered READMEs plus, for a prune or a rotation
  only, the `allowScripts` block of `package.json` with every other key
  unchanged. A prune may only drop pins. More than 20 commits, any other
  author, a failed vet or an API error means a human owns the merge.
- **Trusted policy.** The policy is checked out from the default branch, never
  from the PR head, and values reach the shell only through `env:`.
- **Fail closed.** A skip verdict, a policy error, an untrusted branch (a
  fork or a non-Dependabot ref), an unexpected or unvetted commit, or any CI
  conclusion other than success for the current head disarms any earlier
  arming. A lookup error never approves or arms. Once the run has confirmed
  it judges the current head of an open Dependabot PR, a later lookup error
  also withdraws any earlier arming. A failure before that point, or a
  cancelled run, touches nothing: the newest head's run or a manual dispatch
  decides. A green re-run comes back through the job and re-arms.
- **Stale runs change nothing.** A run whose pull request is closed, not
  opened by Dependabot or already on a newer head than CI tested exits
  without a write, because a later run owns that decision.
- **One decision per PR at a time.** A read-only `pr` job first names the
  pull request: the dispatch input, or the open PR for the head CI tested.
  The decision job queues on that number, so a dispatch and a CI run for the
  same PR never decide side by side. The queue keeps every waiting run
  (`queue: max`). By default a newly queued run cancels the one already
  waiting, so a delayed run for an older head could cancel the current
  head's run and then exit as stale. No number, a non-canonical one such as
  `0786`, or a failed lookup skips the decision with no write.
- **The CI verdict is read, not carried.** The queue keeps the order runs
  reach it, not the order they were triggered, so no run trusts the
  conclusion its trigger carried. Each run, a manual dispatch included,
  reads the newest PR Pipeline run for the current head (a re-run counts
  from its own start) and decides on that: success may arm, any other
  conclusion disarms, and a run still in progress writes nothing because
  its completion triggers a run of its own. Runs that execute in any order
  converge on the latest verdict. Every page of the run list is read, since
  a re-run keeps its original place in it; a list GitHub cut short (at most
  1,000 runs per filtered query) fails the run, withdrawing any arming.
- **Rotated pins never auto-merge.** When meta-render rotates an
  `allowScripts` pin, the PR is held for a human: either the rotation comment
  or the rotation commit subject is enough. The comment marker counts only
  when the `RELEASE_TOKEN` owner posted it, since anyone can paste the text.
  A meta-render push also dismisses the stale approval, and the run for the
  new head re-decides.
- **An advisory `main` already has needs no handling here.** The audit gate
  fails a PR only for an advisory the PR adds. A PR that adds one fails CI
  like any other red PR and waits for a human.

A strict required-check set keeps an armed PR from merging once `main` moves
ahead of it. The `rebase-behind` job therefore posts `@dependabot rebase` on
**one** armed, behind PR per run, oldest first; it waits two hours between
nudges to the same head and warns after two unanswered nudges. A PR whose
comparison, head commit or comments cannot be read or parsed is skipped
with a warning so the rest of the queue still moves. Dependabot's own
rebase is used instead of the "update branch" button so Dependabot keeps
ownership of the branch.

Scope is `dependabot[bot]` PRs only. A `dependency-bump.yml` PR is still a
human merge. Rationale and rejected alternatives:
[ADR-0002](https://github.com/sergienko4/israeli-bank-scrapers-to-actual-budget/blob/main/docs/decisions/ADR-0002-dependency-auto-merge.md); the audit
gate:
[ADR-0006](https://github.com/sergienko4/israeli-bank-scrapers-to-actual-budget/blob/main/docs/decisions/ADR-0006-block-only-added-advisories.md).

## Pinning policy

- **GitHub Actions:** pinned to the **major tag** (e.g., `actions/checkout@v7`).
  See the `actions.pinned_versions` array in `ci-config.yml` for the
  authoritative list. Workflows MUST use a tag from that list and MUST NOT
  inline a different version.
- **Dockerfile base image:** pinned to a **SHA digest** (supply-chain
  hardening for the runtime image).
- **SHA pinning of actions** is **deferred**. Tradeoff: at current scale the
  maintenance burden (manually bumping ~25 SHAs every minor) outweighs the
  supply-chain marginal benefit on top of Dependabot's scheduled grouped
  updates. Revisit when the repo reaches > 50 actions or after a supply-chain
  incident in this ecosystem.
- **Docs Python toolchain:** every package pinned with `==` and its hashes,
  in pip-compile locks; see
  [Docs Python toolchain](https://github.com/sergienko4/israeli-bank-scrapers-to-actual-budget/blob/main/docs/architecture/ci-pipeline.md#docs-python-toolchain).

## Docs Python toolchain

The docs site is built with MkDocs, installed from two pip-compile locks.
Each lock pins every package, transitive ones included, with `==` and its
`--hash` lines, and every install passes `--require-hashes`, so a download
that does not match the lock fails the install instead of running.

| File                          | Holds                                             |
|-------------------------------|---------------------------------------------------|
| `requirements-docs.in`        | the MkDocs packages the site uses, pinned by hand |
| `requirements-docs.txt`       | its lock                                          |
| `requirements-docs-build.in`  | `setuptools`, to build the packages with no wheel |
| `requirements-docs-build.txt` | its lock                                          |

Two of the packages, `csscompressor` and `jsmin`, are published only as
source, so pip builds them. In its default isolated build, pip fetches the
build backend (setuptools) without checking any hash
([pypa/pip#11974](https://github.com/pypa/pip/issues/11974)). So
`docs.yml`, the PR `Documentation Quality` job and `npm run docs:site` all
install in two passes:

```bash
pip install --require-hashes --only-binary :all: -r requirements-docs-build.txt
pip install --require-hashes --no-build-isolation -r requirements-docs.txt
```

The first installs the hashed setuptools from wheels only. The second
builds the two source packages with it instead of fetching one.
`tests/dependency-workflow-gates.test.ts` lists every line, or `&&` part
of one, naming pip (`pip3`, `python -m pip`, `uv pip` and the like) in a
workflow or action step, `package.json` script, git hook, shell script or
Dockerfile, and fails unless it is exactly these two installs in
`docs.yml`, `pr.yml` and `package.json`. Add any new install, in this
form, to that list. The test reads text, not shell: it catches a mistake,
not a disguised install. It also fails when a lock is missing; holds an
encoding declaration, a character other than printable ASCII, or a line
other than a comment or a hash-pinned `==` pin as pip-compile writes it;
or no longer pins each package of its `.in` file at that version.

To change a pin, edit the `.in` file, then regenerate both locks:

```bash
docker run --rm -v "$PWD":/w -w /w python:3.12-slim sh -c 'pip install -q pip-tools==7.7.0 && for n in requirements-docs requirements-docs-build; do pip-compile --allow-unsafe --generate-hashes --no-emit-index-url --strip-extras --output-file=$n.txt $n.in; done'
```

Use pip-tools 7.7.0 or later: 7.5.2 with current click writes a stray
`--no-index` into each lock's header command. Dependabot's weekly pip
updates recompile the locks with the same options.

Both locks pin setuptools. pip-compile keeps a version a lock already
pins, so after changing setuptools in `requirements-docs-build.in`, also
pass `--upgrade-package setuptools==<version>` when compiling
`requirements-docs.txt`, to keep the two equal.

## Composite: `docker/build-image`

Consolidates the Docker build sequence used by `pr.yml` (trivy), `release.yml`
(one native build per architecture, pushed by digest), and `_e2e-suite.yml`.
Wraps:

1. `docker/setup-buildx-action`
2. `docker/build-push-action`
3. `df -h /`, even when the build fails, so a disk regression is visible

Inputs: `tag`, `platforms`, `push`, `load`, `push-by-digest`, `labels`,
`provenance`, `sbom`. Output: `digest`.

With `push-by-digest: 'true'` the image is pushed untagged and `tag` is the
bare image name; the digest output names it.

No step frees runner disk: an `ubuntu-24.04` runner starts with about 86 GB
free, and a release build leg still has about 78 GB left after its build. The
`df` output after each build shows the real headroom.

No build uses a remote layer cache. A PR build's own steps take about 80 s,
while exporting the GHA cache took about 300 s, and each release cache export
took about 170 s.

## Composite: `security/trivy-scan`

Used by the `pr.yml` `trivy` job (check name `Container Security Scan`).
Input: `image-ref`. One `trivy-action` scan writes `trivy-results.json` with
every severity, and every later step reads that report instead of scanning
the image again (each scan re-reads every layer):

| Step | Reads from the report | Fails the job when |
|------|-----------------------|--------------------|
| SARIF (`trivy convert`) + upload | every finding, all severities | the report cannot be converted or uploaded |
| Vulnerability gate | fixable `CRITICAL`/`HIGH` vulnerabilities | any is found; prints Trivy's table |
| Secret gate | secrets of any severity | any is found |

Every step after the scan runs even when an earlier one failed (but not once
the run is cancelled), so a failed SARIF upload cannot hide a gate's result
and one run reports both gates.
Both gates also fail unless the report is Trivy's report of the scanned image
(right artifact name and type, and the image ID Trivy read), so a missing,
empty or unrelated report never reads as clean. The secret gate logs rule,
file and line, never the matched text, and the vulnerability table is drawn
from a copy without the secrets, so no step prints a secret's source lines.
Secret false positives are allow-listed in `config/trivy/secret.yaml`, passed
through `TRIVY_SECRET_CONFIG`: the action's `trivy-config` input would
silently ignore its `allow-rules`. `tests/trivy-scan-gates.test.ts` runs both
gate scripts from the composite against sample reports.

## Secrets matrix

NO `secrets: inherit` anywhere. Every reusable workflow call lists explicit
mappings.

| Secret                  | Used by                                  |
|-------------------------|------------------------------------------|
| `GITHUB_TOKEN` (built-in) | many                                   |
| `RELEASE_TOKEN`         | release.yml, release-please.yml, dependabot-meta-render.yml, dependabot-auto-merge.yml, lockfile-refresh.yml, lockfile-refresh-guard.yml |
| `SONAR_TOKEN`           | `pr.yml` → sonar job                     |
| `SONAR_ORG`             | `pr.yml` → sonar job                     |
| `SONAR_PROJECT_KEY`     | `pr.yml` → sonar job                     |
| `DOCKERHUB_USERNAME`    | release.yml                              |
| `DOCKERHUB_TOKEN`       | release.yml                              |
| `GIST_SECRET`           | release-please.yml (badge job)           |
| `E2E_TELEGRAM_BOT_TOKEN`| `pr.yml` → e2e → `_e2e-suite.yml`        |
| `E2E_TELEGRAM_CHAT_ID`  | `pr.yml` → e2e → `_e2e-suite.yml`        |

## Job token scopes

Every workflow sets `permissions:`. A job's own `permissions:` replace its
workflow's, so the workflow's apply only to a job that sets none. Only
these jobs can write with the job token (`GITHUB_TOKEN`):

| Job                               | Writes              | For                              |
|-----------------------------------|---------------------|----------------------------------|
| `docs.yml` → deploy               | `pages`, `id-token` | publishing the docs site         |
| `lockfile-refresh.yml` → advisory | `issues`            | the advisory tracking issue      |
| `pr-status-watch.yml` → reflect   | `pull-requests`     | the sticky PR status comment     |
| `pr.yml` → security               | `security-events`   | the CodeQL SARIF upload          |
| `pr.yml` → trivy                  | `security-events`   | the Trivy SARIF upload           |
| `release.yml` → build             | `packages`          | GHCR candidate images            |
| `release.yml` → publish           | `packages`          | GHCR release tags                |
| `stale.yml` → stale               | `issues`            | marking and closing stale issues |

Uploading or downloading an artifact of the same run needs no `actions`
scope: the artifact actions authenticate with the runner's runtime token,
not the job token. Every checkout in these jobs passes
`persist-credentials: false`, so no later step can read the token from
`.git/config`. `tests/dependency-workflow-gates.test.ts` pins the same list,
so a new write scope fails it until the job is added there; add it to this
table too. The test also fails when such a job keeps the token on checkout,
or calls a reusable workflow of another repository, whose checkouts no file
here shows.

## Dependabot grouping

`.github/dependabot.yml` batches related updates into per-group PRs (06:00
Asia/Jerusalem), bounded by each ecosystem’s `open-pull-requests-limit`:

- **npm** — **daily**, via a `cron` schedule, limit 10. Four groups:
  `dev-dependencies` (development minor/patch), `dev-dependencies-major`
  (development majors, kept apart so a major never blocks the safe batch),
  `pino` (the `pino` + `pino-pretty` production pair, minor/patch) and
  `pino-major` (that pair's majors). All other production dependencies stay
  individually reviewable, one PR per package. Dependabot owns ALL npm deps,
  including the critical `@actual-app/api` and
  `@sergienko4/israeli-bank-scrapers` packages. A version update waits until
  a release is three days old (`cooldown: default-days: 3`). The value is
  explicit because a block holding only `exclude` reaches Dependabot's update
  job as `default-days: 0`, not the documented three days. The scraper is
  excluded, so a scraper fix is proposed at the next daily run. Security
  updates ignore the cooldown.
- **docker** — weekly on Monday, base image bumps only, no groups. The
  Dockerfile has one base image, so each PR already holds one update.
- **github-actions** — weekly on Monday. Four minor/patch groups
  (actions-core, docker-actions, codeql, security-actions), then
  `actions-major`, which must stay last because a group takes the first
  match. Group patterns match the `owner/repo` dependency name, never a
  sub-path, so the codeql group names `github/codeql-action` exactly.
- **pip** — weekly on Monday, limit 2, for the docs site's
  [Python toolchain](https://github.com/sergienko4/israeli-bank-scrapers-to-actual-budget/blob/main/docs/architecture/ci-pipeline.md#docs-python-toolchain).
  Two groups: `docs-python` (minor/patch) and `docs-python-major`.
  `allow: dependency-type: all` also moves the packages a lock pins only
  as dependencies of the ones its `.in` file names. The auto-merge policy
  does not handle pip, so every pip PR waits for a human.

Every unattended group is limited to minor/patch, and majors are routed to
their own `*-major` group or an ungrouped PR, so a major never shares a PR
with a safe bump. Majors therefore arrive in their own PR, and the
[auto-merge policy](https://github.com/sergienko4/israeli-bank-scrapers-to-actual-budget/blob/main/docs/architecture/ci-pipeline.md#dependabot-auto-merge) labels an
npm, Actions or Docker major `needs-manual-review` instead of arming it; it
skips every pip PR, major or not, without a label.

## Lockfile refresh (`lockfile-refresh.yml`)

Dependabot raises versions **declared** in `package.json`. It does not raise
transitive versions recorded **inside** `package-lock.json` once their parents'
ranges already allow a newer release — npm only re-resolves those when
something regenerates the lockfile.

That gap blocked four unrelated Dependabot PRs at once: `browserslist` sat at
`4.28.2` while its parent `header-generator` declared `^4.21.1`, a range that
already allowed the patched `4.28.8`. A CVE against `4.28.2` then failed both
`npm audit` and Trivy on the production tree.

`lockfile-refresh.yml` closes it. Every Thursday 05:00 UTC (also on
`workflow_dispatch`, after a push to main that leaves an open refresh
behind, and every four hours while `main`'s audit is red) it runs
`npm update --package-lock-only --ignore-scripts`,
then a best-effort `npm audit fix --package-lock-only --ignore-scripts`,
both taking only releases at least three days old,
then raises any `overrides` floor an advisory needs, and
opens a PR when anything moved (on the four-hourly trigger, only when that
clears an advisory `main` has):

- **Scope is transitive refresh only**, within ranges parents already permit,
  plus `overrides` floors for advisories an exact pin keeps out of reach.
  Raising a declared range stays Dependabot's job. This is **not** a
  Dependabot replacement.
- **No third-party code executes.** `--package-lock-only` ignores
  `node_modules` and downloads nothing, so no install script exists to run.
  The job uses the npm bundled with the runner's Node rather than installing
  the image's pinned one, as `lockfile-sync.yml` does: this job later holds
  `RELEASE_TOKEN`, so nothing fetched from the registry may run in it.
- **The commit type is computed, not hard-coded** —
  `scripts/summarize-refresh.mjs` emits `fix(deps)` when a non-`dev` entry
  moved, `chore(deps)` otherwise. `npm update` never edits `package.json`, so
  the [release signal guard](https://github.com/sergienko4/israeli-bank-scrapers-to-actual-budget/blob/main/docs/architecture/ci-pipeline.md#release-signal-guard) cannot see a runtime bump
  made here; a hard-coded `chore` would ship it to users with no release.
- **Pushes with `RELEASE_TOKEN`**, because a PR opened with `GITHUB_TOKEN`
  raises no `pull_request` event — every gate in `pr.yml` would be skipped.
- **Audit fixes stay inside declared ranges.** `--force` is never passed, so
  no declared range is raised. If a fix wants to edit `package.json`, both
  files are restored to their state before it: raising a declared range is
  a reviewed change. The step never fails the job.
- **Both commands take only releases at least three days old.**
  `--min-release-age=3` (the scraper fork exempt) keeps a release that is
  published and pulled within days off `main`. Under that window
  `npm update` would move a pin first locked inside it back to an older
  release, so `scripts/refresh-transitive-pins.mjs` names only packages whose
  every locked version `main`'s lockfile already held three days ago (the
  newest first-parent commit older than that, read from full history) and
  holds the rest where they are. A named package whose new release pins a
  held one lower, directly or through a package it newly loads, would still
  move it back, so the script compares every held pin with the committed
  lockfile. It runs the update once more without the named packages that
  pulled one back, lists them as deferred, and fails if none did or a held
  pin still moves. `--check` repeats that comparison against the committed
  lockfile, never the one a step started from, which no longer records a
  held release an earlier step removed: after the gated audit fix, whose
  changes are discarded when a held pin moved back, and after the floors,
  which then wait for a maintainer, the PR body saying why. The run summary
  names the aged commit, how many packages were regenerated, each held pin
  and each package held back. A failure, or a report missing a field, fails
  the run. When `config/check-audit.mjs` still exits 1 after
  the gated audit fix, the fix runs once more without the window, and is
  discarded, too, when a held pin moved back. If that
  retry changed the lockfile, the PR body says so and the PR is labelled
  `needs-manual-review`, never armed.
- **An exact pin gets an `overrides` floor.** When a parent pins a vulnerable
  transitive package exactly, neither command above can move it.
  `scripts/plan-override-floors.mjs --apply` plans one floor per such
  package under rules R1–R7 (`scripts/override-floor-logic.mjs`):
    - transitive packages only, whose copies an advisory reaches share one
      locked caret line, and every other copy satisfies the floor: it sits on
      the floor's caret line under `^`, or not below the floor under `>=`;
    - advisory ranges it can parse;
    - the lowest published version that clears every advisory, preferring the
      same line and releases at least three days old;
    - an existing override keeps its operator and is only raised;
    - every dependent's declared range admits the copy it resolves in the
      lockfile `npm update` actually produced; a new or unreadable conflict is
      `dependent-excludes-floor` with a detail naming the dependent (ADR-0005).

    It regenerates only the floored packages with `npm update` under the same
    three-day release-age rule as Dependabot, re-audits, and drops every floor
    that failed the pass, retrying the rest until a pass has no failure: a floor
    whose package still has an advisory, accepted or not, or one that broke a
    dependent's declared range. It rechecks every originally planned package on
    each retry, regardless of why it was rejected, and rolls back a survivor
    that recreates a dependent conflict. Only active floors treat unreadable
    ranges as always conflicting; a pre-existing unreadable conflict on a
    rejected package is diffed against the base. It drops every floor in a pass
    that left a blocking advisory on
    another package the tree did not have before, and drops any rejection whose
    package no longer blocks in the floored tree. Every npm call
    passes an allow-list, so no install, `ci`, `exec` or `npx` runs. A failure
    restores both files and the refresh carries no floor. The next step fails
    the job if `package.json` differs anywhere outside the override keys the
    floor and prune steps reported, apart from removed orphan pins (below). A
    refresh that changes `overrides` is titled
    `fix(deps): raise override floors for <GHSAs>`, so it releases. It arms
    only when every floor is an aged same-line release that does not keep a
    `>=` override and no held pin moved back. Any other result is
    labelled `needs-manual-review`. An advisory no floor could clear does not
    hold the refresh: a rejected floor leaves nothing in it to review, and the
    PR's own audit gate fails only for an advisory `main` does not have
    (ADR-0006).

- **An orphaned `allowScripts` pin is dropped, never rotated.** When
  `npm update` moves a package to a release without an install script, its
  pin no longer matches anything and `npm run lint:allow-scripts` fails the
  pull request, on a branch protected against pushes.
  `scripts/check-allow-scripts.mjs --drop-orphans` removes such pins in the
  same commit. It never rotates a pin to a new version and never approves a
  package, since either would approve an install script nobody reviewed. A
  package that still has another unapproved version in the tree keeps its
  pins (`withdrawableOrphans`).
  `--verify-manifest` accepts the result only when every difference in
  `allowScripts` is the removal of an exact pin the lockfile no longer needs.
  The step records the removed pins in `orphans.json`, which the summary step
  passes to `summarize-refresh.mjs --orphans`, so the pull request body lists
  each one under "allowScripts approvals withdrawn". A refresh that only
  withdraws pins is titled `chore(deps): withdraw <n> orphaned allowScripts
  approval(s)`.
  The step is best effort: a failure restores `package.json` and the gate
  decides. `allowScripts` is not a shipped manifest field, so it does not
  change the commit type.
- **The weekly and dispatched runs prune.** Before planning floors, they try
  removing each plain floor override (`^x.y.z` or `>=x.y.z`); any other shape
  may encode a cap and is kept. The removal stands only when the regenerated
  lockfile locks exactly the same version of every package. The PR is titled
  `fix(deps): drop <n> redundant overrides`.
- **An `advisory` job watches `main` every four hours.** It runs
  `config/check-audit.mjs` on `main`, which exits 0 when clean, 1 on an
  advisory and 2 when npm could not produce a report. On the four-hourly
  trigger the refresh runs only after exit 1. Exit 2 fails the job, so
  nothing is remediated while the registry is down. The job applies the
  floor plan in its own throwaway checkout, so a floor that proves
  ineffective counts as a rejection. When the planner rejects
  an advisory, or a floor holds the refresh for a maintainer, the job keeps
  one open issue, "Unresolved dependency advisories" (label
  `blocked-by-advisory`), listing each rejected package and its
  reason. Once every advisory has a floor, the body says so instead, and
  whether a floor holds the refresh for a maintainer. It
  closes the issue once `main` audits clean. The job holds the
  workflow token with `issues: write` only; its audit and planner steps hold
  no token.
- **The four-hourly run opens only what clears an advisory.** It runs
  `config/check-audit.mjs` on `main`'s files with the refreshed tree as the
  base. When `main` has no advisory that the refresh lacks, it opens nothing,
  and the other moved pins wait for the weekly run. Without that check, for as
  long as an advisory has no fix, each run that found a newly aged pin would
  open and arm a PR, and every merge puts the other open PRs behind.
- **The four-hourly run opens each change once.** While `main` stays red,
  each run computes the same change. The run opens nothing when an open
  refresh PR already carries byte-identical `package.json` and
  `package-lock.json`, is not behind `main`, and has the same review label —
  and, when this run would arm, already has auto-merge armed. A refresh whose
  arming failed is replaced, which re-arms it. A fresh `^` floor that ages
  past three days changes the label, so it is reopened armed and supersedes
  the labelled PR. A raised `>=` override is never armed, so aging changes
  nothing for it.
- **A newer run supersedes the open refresh PR.** Once this run has opened
  its own PR, or proved main already carries every pin, any other open
  same-repository `chore/lockfile-refresh-*` PR is closed (branch deleted).
  The proof needs the floor planner to have finished with no rejection: a
  run whose planner failed or rejected an advisory never closes an open
  floor PR this way. A replacement supersedes only when its floor planner
  finished, so a run whose planner failed leaves the older PR open.
  The close runs last, so a failed run never leaves the week without a
  refresh, and a stuck PR never blocks the next week.
- **A refresh that main moves past is regenerated.** The ruleset requires a
  branch to be up to date with main, so such a refresh can never merge, and
  updating its branch would merge two lockfiles (usually a conflict) instead
  of regenerating one. On every push to main a read-only `behind` job lists
  the open same-repository `chore/lockfile-refresh-*` PRs and compares each
  head with main. If any is behind, the refresh runs from current main and
  its result supersedes the stale PR; otherwise the run ends there, as it
  does after a refresh's own merge. A comparison that cannot be read skips
  that PR, so the next push or the weekly run looks again. Runs queue
  (`queue: max`), so a push never cancels a waiting weekly or dispatched run.
- **Auto-merge is armed only on a push-locked branch,** with `RELEASE_TOKEN`
  and `--match-head-commit`, so the PR squash-merges once every required
  check passes. The match holds only at arming time, so the run first proves
  the [lockfile refresh guard](https://github.com/sergienko4/israeli-bank-scrapers-to-actual-budget/blob/main/docs/architecture/ci-pipeline.md#lockfile-refresh-guard) ruleset is in force.
  Without that proof, a refresh that would otherwise arm is labelled
  `needs-manual-review`, left unarmed, and the run fails red.
- **A refresh that crosses a major is not armed.** A loose range (`*`,
  `>=1.0.0`) lets `npm update` or `npm audit fix` move a transitive pin
  across a major while staying inside it. The summary compares main's
  lockfile with the refreshed one, including relocated packages; when it
  counts a major, the PR is labelled `needs-manual-review` instead. A summary
  without a title, a body or a `majorBumps` list, or a non-numeric count,
  fails the run before anything is pushed.

`lockfile-sync.yml` covers the opposite direction: a same-repository PR that
edits `package.json` (an `overrides` floor, say) from a machine that cannot
reach the registry. It refuses a branch-supplied `.npmrc`, installs the npm
the Dockerfile pins, runs
`npm install --package-lock-only --ignore-scripts` on the runner against the
pinned public registry, and requires a working tree that is clean or differs
by `package-lock.json` alone (untracked files included), then applies the
canonical-form guard. It applies no release-age window: a maintainer runs it
on their own PR, and a deliberately fresh security floor must lock
([ADR-0001](https://github.com/sergienko4/israeli-bank-scrapers-to-actual-budget/blob/main/docs/decisions/ADR-0001-scheduled-lockfile-refresh.md)).
When the committed lockfile is out of date, it uploads
the regenerated one as the `package-lock` artifact and fails the check; the
run summary lists the commands that download and commit it. The job holds no
secret and only `contents: read`: a `pull_request` workflow runs the branch's
own definition, so a token there would be readable by the code under review.
After the commit, the next run finds no diff and passes. It triggers on
`package.json` only, so a PR that edits just the lockfile is never checked,
and it skips Dependabot, release-please and refresh branches, which commit
their own lockfile.

A companion gate, `npm run lint:lockfile` (in `validate:ci`), fails the build
on a `resolved` URL pointing anywhere but `registry.npmjs.org`, on a `sha1-`
integrity, or on a registry tarball recorded with no integrity — each a
symptom of a proxy, mirror or hand edit rewriting the lockfile.
`npm run refresh-lockfile` repairs foreign hosts in place; missing or
downgraded integrity fails closed, since only a run against the public
registry can restore the hash (the Lockfile refresh's `npm update` does).
Rationale and rejected alternatives:
[ADR-0001](https://github.com/sergienko4/israeli-bank-scrapers-to-actual-budget/blob/main/docs/decisions/ADR-0001-scheduled-lockfile-refresh.md). The
auto-merge decision is recorded in
[ADR-0002](https://github.com/sergienko4/israeli-bank-scrapers-to-actual-budget/blob/main/docs/decisions/ADR-0002-dependency-auto-merge.md), the override floors, prune and
advisory watch in
[ADR-0003](https://github.com/sergienko4/israeli-bank-scrapers-to-actual-budget/blob/main/docs/decisions/ADR-0003-automated-override-floors.md), and
the audit gate and the four-hourly condition in
[ADR-0006](https://github.com/sergienko4/israeli-bank-scrapers-to-actual-budget/blob/main/docs/decisions/ADR-0006-block-only-added-advisories.md).

## Lockfile refresh guard

`lockfile-refresh.yml` arms auto-merge with `--match-head-commit`, but that
check runs once, at arming time. A refresh needs no approving review, so a
commit pushed to the branch afterwards would merge unseen once the required
checks pass. Two controls cover that window.

**Preventive — repository ruleset (manual setting).** Create a branch ruleset
under Settings → Rules → Rulesets:

| Field | Value |
|---|---|
| Enforcement | Active |
| Target branches | Include by pattern `chore/lockfile-refresh-*` |
| Bypass list | None |
| Rules | Restrict updates only |

No bypass is needed. Each run pushes a new `chore/lockfile-refresh-<run_id>`
branch, and creating a branch falls under "Restrict creations", which stays
off. Every later push is rejected, including an admin's and the GitHub
"Update branch" button. A refresh that falls behind `main` is not updated;
the next run regenerates it from `main` and closes the stale one. Leave
"Restrict deletions" unchecked: it is on by default and would stop the merged
or superseded branch from being deleted. Disabling auto-merge is not a push,
so the ruleset never blocks the guard below. See
[Restrict updates](https://docs.github.com/en/repositories/configuring-branches-and-merges-in-your-repository/managing-rulesets/available-rules-for-rulesets#restrict-updates).

**Checked before arming.** The refresh run does not assume the ruleset
exists. Before arming, it asks the API which rules apply to its branch name
and needs one ruleset that is active, restricts updates and lists no bypass
actor. GitHub returns a ruleset's bypass list only to a token with write
access to the ruleset, so `RELEASE_TOKEN` needs that access.
With no such ruleset, a bypass actor, a hidden bypass list or an API error,
a refresh that would otherwise arm is opened, labelled
`needs-manual-review` and not armed, and the run fails red until the setting
is restored. A refresh that crosses a major is labelled and left unarmed
either way, and its run stays green. See
[Get a repository ruleset](https://docs.github.com/en/rest/repos/rules#get-a-repository-ruleset).

**Best effort — `lockfile-refresh-guard.yml`.** Any push to an open refresh
branch withdraws auto-merge and labels the PR `needs-manual-review`. It runs
on `pull_request_target`, checks out nothing and runs no PR code. It reacts
after the push, so a merge can win the race when the checks finish first or
Actions is down. It re-reads the state and retries the disable three times;
if disarming cannot be confirmed, it still labels the PR and fails red.

## Git hooks

Local verification is split across two stages, each sized to the question
it answers. Every hook gate also runs in CI, and
`tests/hook-ci-parity.test.ts` fails when a hook gate has no CI counterpart.

### Commit stage — `.husky/pre-commit`

Answers **"are the files I am committing clean?"** — 6 gates:

| Gate | Scope |
| --- | --- |
| `type-check` | `src/`, incremental |
| `lint:staged` | ESLint on staged `src/` TS and staged portal JS |
| `lint:biome:staged` | Biome on staged files |
| `lint:config-structure` | whole repo |
| `lint:allow-scripts` | `package.json` against `package-lock.json` |
| `lint:pii` | `src/` |

The staged gates lint the staged path set as it is in the working tree, so
a partially staged file is judged by its on-disk content: a bad staged
version fixed only on disk passes, and a clean staged version with an
unstaged error blocks. CI judges the committed tree.

`type-check`, `type-check:test` and `type-check:e2e` keep TypeScript build
info under `node_modules/.cache/tsc/`, so a warm run re-checks only what changed and
what depends on it. ESLint keeps content caches under
`node_modules/.cache/eslint/`. The previous `lint:cached` never hit its
cache: `lint:portal-js` runs ESLint without `--cache`, and ESLint deletes
the default `.eslintcache` whenever it does.

### Push stage — `.husky/pre-push`

Answers **"is what leaves this machine correct as a whole?"** — 7 gates:
`type-check:test` (`src/` and `tests/`, incremental), `type-check:e2e`
(`tests/e2e` on its own, incremental), `docs:check` (TypeDoc
validation with `--emit none`), `lint` (uncached ESLint), `lint:docs`
(markdownlint), `lint:circular`, `coupling:check`.

A push that only deletes a remote branch ships no code, so the hook detects
the all-zero local SHA and exits without running anything.

ESLint appears in both stages deliberately. The commit-stage cache keys on
file content, so it cannot see that a file's imports changed, and a typed
rule can start failing a file that did not. The push stage lints the whole
tree uncached, and that run is what the branch is judged on.

TypeDoc is a push gate rather than a CI-only one because it fails on a
class of error nothing else catches: an interface referenced by an exported
signature but not itself exported. `docs:check` validates without writing
the site; the full `docs` build runs in CI.

### Why this split

Gates run in parallel, so a stage costs its slowest gate plus the
contention between them. Measured on this repo (minimum of three runs):

| Stage | Before | After |
| --- | --- | --- |
| Commit, 1 staged file, warm caches | 40s | 9s |
| Commit, 5 staged files, all caches cold | — | 17s |
| Push, warm caches | 76s | 43s |

The commit stage now scales with the files being committed rather than with
`src/`. The push stage's tall pole is the full uncached ESLint run.

The build and `npm audit` left the push stage for CI. The build compiles
the sources `type-check` already checks, and audit needs the network and
reports advisories rather than defects in the change.

`type-check:e2e` stays separate from `type-check:test`, and now runs in CI
too. A `/// <reference lib="dom" />` in a unit test adds DOM globals to the
whole `tsconfig.test.json` program, so that program accepts an e2e file
that uses `document`; only the e2e program on its own rejects it.

### Acceptance stage — CI only

Every acceptance-stage gate runs in CI and **only** in CI:

| Gate | Owning CI job |
| --- | --- |
| build, `npm audit`, TypeDoc site build | `build` |
| unit tests + coverage thresholds | `validate` (`validate:ci`) |
| ESLint canary fixtures | `validate` (`validate:ci`) |
| lockfile canonicality (`lint:lockfile`) | `validate` (`validate:ci`) |
| config manifest SSoT | `validate` |
| markdown link check (lychee) | `docs` |
| Semgrep | `semgrep` |
| CodeQL | `security` |
| Trivy + Docker image build | `trivy` |
| mocked + Telegram E2E | `e2e` (`_e2e-suite.yml`) |

Those gates left the hooks because they are slow, need Docker or the
network, and already have to pass before merge — running them twice
bought no safety. The unit-test gate was also actively harmful locally:
vitest spawns one fork per CPU, and on a busy workstation a fork that
misses vitest's hardcoded 60-second startup budget is killed. Its tests
then silently never run, and the resulting coverage shortfall fails the
commit for a defect that does not exist. CI runs it on a quiet,
right-sized machine.

Neither hook shells out to Docker, so a stopped Docker Desktop cannot
block a commit or a push.

Nothing is unguarded: `ci-pass` aggregates every job above, so a gate
that is missing locally still blocks the merge.

## Adding a new check

1. Add the job to `pr.yml` with a clear `name:`.
2. If it needs new secrets, reference them via `${{ secrets.X }}` in the
   job's `env:` block; secret presence checks belong in steps (job-level
   `if:` cannot access the `secrets` context).
3. If it needs a new central value, add it to `.github/config/ci-config.yml`
   under the appropriate section.
4. If it's branch-protection-required, add the exact `name:` to the ruleset.
5. If it needs a job-token write scope, grant it in the job's own
   `permissions:`, check out with `persist-credentials: false`, and add the
   job to the table under "Job token scopes" and to its test.
6. Update the table in this document.

## Rollback plan

If `pr.yml` breaks post-merge (e.g., required check name not emitting):

1. Revert the squash-merge commit.
2. Restore the pre-PR state of: `pr.yml`, `release.yml`, `release-please.yml`,
   `docs.yml`, `_e2e-suite.yml`, `package.json`.
3. Delete the new infra: `.github/config/`,
   `.github/actions/docker/build-image/`, `scripts/render-readme-meta.mjs`,
   `scripts/check-readme-markers.sh`, `tests/render-readme-meta.test.ts`,
   `.github/dependabot.yml` (revert to previous form), this file.

No data involved.
