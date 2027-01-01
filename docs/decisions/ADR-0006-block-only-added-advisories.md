# ADR-0006: Block a pull request only for the advisories it adds

- **Status:** Accepted
- **Date:** 2027-01-01
- **Amended:** 2027-01-01 (Alternatives considered and verification)
- **Deciders:** Repository maintainer
- **Amends:** [ADR-0002](https://github.com/sergienko4/israeli-bank-scrapers-to-actual-budget/blob/main/docs/decisions/ADR-0002-dependency-auto-merge.md),
  [ADR-0003](https://github.com/sergienko4/israeli-bank-scrapers-to-actual-budget/blob/main/docs/decisions/ADR-0003-automated-override-floors.md),
  [ADR-0004](https://github.com/sergienko4/israeli-bank-scrapers-to-actual-budget/blob/main/docs/decisions/ADR-0004-auto-extending-dev-acceptances.md)

## Context

`Build & Audit` is a required check, and it audited the whole tree. An
advisory is published against packages `main` already ships, so the day one
appears, `main` and every open pull request turn red, whatever they change.

`GHSA-ph72-6qx5-m2gq`, a moderate advisory against `glob`
`>=10.4.0 <=15.0.4`, was published on 2026-12-30. The lockfile holds `glob`
14.0.9. Dependabot pull requests #1102 and #1103 and lockfile refresh #1107
failed `Build & Audit` for it, and none of them touches `glob`. It was at
least the fifth time since late October that an advisory turned the audit of
`main` red, after `re2js` (#825,
[ADR-0003](https://github.com/sergienko4/israeli-bank-scrapers-to-actual-budget/blob/main/docs/decisions/ADR-0003-automated-override-floors.md)),
`glob` with `minimatch` (#853, #854 and #857,
[ADR-0004](https://github.com/sergienko4/israeli-bank-scrapers-to-actual-budget/blob/main/docs/decisions/ADR-0004-auto-extending-dev-acceptances.md)),
`picomatch` (#903) and `minimatch` again (#944).

What those incidents added does not reach this one:

- **The floor planner** clears an advisory when an override can carry the fix.
  Here the fix is `glob` 15 and `@fastify/static` 11 declares `^14.0.0`, so the
  floor is rejected as `dependent-excludes-floor`
  ([ADR-0005](https://github.com/sergienko4/israeli-bank-scrapers-to-actual-budget/blob/main/docs/decisions/ADR-0005-prove-planned-floors-against-resolved-dependents.md)).
- **The recovery of blocked pull requests** starts once `main` audits clean.
  With no installable fix that day never comes, so they stay red until
  upstream releases.
- **Auto-extending acceptances** cover development packages only, and `glob`
  is in the production tree.

The refresh was stuck twice. A green #1107 would still have waited for a
maintainer, because a rejected advisory labelled the refresh
`needs-manual-review`, although a rejected floor leaves nothing in the diff
to review.

The cost is measurable. Of the last 100 failed PR Pipeline runs (2026-11-03 to
2026-12-31), the audit step failed in 23 and was the only failure in 20. Since
2026-10-31, at least 13 pull requests carried `blocked-by-advisory`; a
recovered one loses the label, so the real number is higher.

A failure the author neither caused nor can fix says nothing about the change.
The advisory itself is already followed up where it lives: the four-hourly
`advisory` job audits `main` and keeps an issue open for what the refresh
cannot fix, and Trivy reports every fixable vulnerability in the image to code
scanning.

## Decision

Fail a change only for an advisory it adds. Follow up the ones `main` already
carries on `main`, where they can be fixed.

1. **The gate compares the change with its base.**
   `config/check-audit.mjs --base <dir>` audits the committed tree. When that
   finds a violation, it also audits the `package.json` and
   `package-lock.json` in `<dir>`. A violation the base has too becomes a
   `::warning::`; any other fails the gate.

    - **Identity.** Two violations match when the package and the GHSA match;
      npm's own advisory id stands in where the report names no GHSA.
      Violations are compared, not raw advisories. A pull request that removes
      the last blocker of an auto-extended acceptance, while its tree still
      carries the advisory, therefore fails, as ADR-0004 intends: its base
      accepts that advisory and it does not.
    - **Production reach.** An advisory also counts as added when it reaches
      the change's production tree and not the base's, since it then ships to
      users. The advisory decides, not its package: `main` may already ship
      another version of the package, one this advisory does not affect.
    - **Policy.** Both trees are judged by the change's own
      `config/audit-policy.mjs`, each against its own lockfile. An acceptance
      that has expired has expired for both, so it counts as inherited.
    - **Exit codes** keep their meaning (ADR-0003, Decision 1), and 2 now also
      covers a base npm cannot audit, an advisory it gives no identifier, and
      two reports on one tree that name an advisory differently. Without
      `--base` the gate is as strict as it was.

2. **The base is the first parent of the commit under test.** `pr.yml` checks
   out two commits and reads both files from `HEAD^1`. For a pull request that
   is the `main` commit its merge commit was built on; for a push to `main`,
   the previous commit. Both follow the same rule, so merging a green pull
   request does not turn `main` red for an advisory it already had. Two files
   describe the whole tree because the repository has no npm workspaces; a
   workspace's manifest would have to be extracted too.

3. **A green gate no longer means a clean tree.** With `--base` the gate
   writes the step output `audit_clean`, true only when the tree has no
   violation at all, inherited ones included. `E2E Tests` receives its secrets
   only when it is true, so a tree with a known advisory still never runs next
   to them.

4. **Dependabot triage is withdrawn.** An inherited advisory blocks nothing,
   so nothing has to recover. `dependabot-auto-merge.yml` no longer reads
   which step failed, audits the merge base or `main`, or labels a pull
   request `blocked-by-advisory`, and `rebase-behind` queues armed pull
   requests only. This replaces ADR-0003, Decision 7. A Dependabot pull request
   that adds an advisory fails, is not armed and waits for a human. The label
   remains on the tracking issue.

5. **A rejected advisory no longer holds a refresh.** The planner takes a
   rejected floor out of both files, so the pull request carries nothing of it
   to review. The body still lists the rejection. A floor that is not an aged
   same-line `^` release still waits for a maintainer, as do a held pin that
   moved back, a pin that crossed a major and an audit fix taken without the
   release-age window.

6. **The four-hourly refresh opens only when it clears something.** While an
   advisory was rejected, every refresh from that run used to wait for review.
   Now it would arm, and each newly aged pin would merge one within hours and
   put every other pull request behind again. The step "Check the refresh
   clears an advisory main has" therefore runs the gate with the trees
   swapped, `main` as the change and the refresh as its base: what only `main`
   has is what the refresh clears. When that is nothing, the run opens nothing
   and its pins wait for the weekly run.

7. **What stays strict.** The `advisory` job audits `main` without `--base` on
   every trigger, and its issue stays open until `main` audits clean. Trivy
   still fails on a fixable CRITICAL or HIGH vulnerability in the image,
   inherited or not. The unit suite still fails when an auto-extending
   acceptance loses its last blocker.

## Alternatives considered

| Alternative | Why rejected |
| --- | --- |
| Drop the audit, or only warn, and rely on security alerts | A pull request that adds a vulnerable package would merge green. An alert comes after the merge, and Dependabot's took from minutes to 17 days here. |
| Accept `glob` in `config/audit-policy.mjs` | It clears one advisory. The next one blocks every pull request again, and a production acceptance lapses within 30 days. |
| Audit with `--omit=dev`, or raise `AUDIT_LEVEL` | Both hide a whole scope or severity (ADR-0004), including what a pull request adds. |
| Force `glob` 15 with an override | `@fastify/static` excludes it, the kind of floor ADR-0005 rejects, and the next advisory would block everything again. |
| Compare raw advisories instead of violations | A pull request that removes the last blocker of an acceptance would pass with the advisory still in its tree. |
| Compare production reach per package | `main` can ship a package at a version one advisory affects while another advisory affects only the version a development tool holds. Moving the second into production would pass. |
| Compare install paths too | A harmless bump can move a package to another path in `node_modules` and would fail for it. |
| Read the base from the event's `pull_request.base.sha` | It can lag the `main` commit the merge commit was built on, and the gate would then blame the pull request for a change on `main`. |
| Keep the label and widen the recovery | Recovery needs a clean `main`, which is what an advisory without an installable fix prevents. |

> **Amended 2027-01-01.** `glob` 15 is now forced with an override after all, in
> its own reviewed pull request. It is not there to unblock pull requests, which
> Decision 1 already does. It clears the advisory itself, and
> `GHSA-w4g8-mp59-hhc3` with it. Crossing the declared range is harmless here:
> `@fastify/static` calls `glob` only under `wildcard: false`, which the Portal
> does not set, and upstream moved to `^15.0.0` without a code change
> (fastify/fastify-static#635, not in a stable release yet). A later fix within
> 15.x should need no hand edit: while `@fastify/static` declares the same
> range, the crossing is not new, so the refresh can raise the floor itself
> (ADR-0005, Decision 1).

## Consequences

**Positive**

- A new advisory no longer turns open pull requests red. Only the change that
  brings one in fails, and the failure names it.
- Dependabot and the lockfile refresh keep merging while an advisory has no
  installable fix.
- `dependabot-auto-merge.yml` loses the triage, its audit of `main` on every
  run, and the ways a label could outlive its cause.

**Negative**

- `PR Pipeline` can be green on a `main` that carries an advisory. The signals
  left are the tracking issue, the warning on every run, and code scanning.
- An acceptance that expires on `main` warns on pull requests instead of
  failing them. The next four-hourly run raises a floor for it or opens the
  issue.
- Pull requests merge without the Telegram suites and the Google smoke for as
  long as an advisory is open. They were skipped before too, but nothing could
  merge then.
- Three changes count as inherited: another copy of a package the advisory
  already reached, a bump from one affected version to another, and removing a
  policy entry whose advisory is still in the tree. None adds an advisory that
  `main` did not have.
- The gate runs the change's own audit script, policy and npm settings, as it
  did before. It judges honest changes and cannot stop one that alters the
  gate itself: an `.npmrc` with `omit=dev`, for example, hides development
  advisories.
- While an advisory is open, each run makes two more `npm audit` calls for the
  base, and a registry failure there fails the job with exit 2.

**Neutral**

- `npm run audit` without `--base` still fails on every open advisory, on a
  laptop as in the `advisory` job.

## Post-merge verification

Check each one and record the result here.

1. #1102 and #1103 rebase onto the new `main`, pass `Build & Audit` with a
   warning for `GHSA-ph72-6qx5-m2gq`, arm and merge.

    > **Recorded 2027-01-01.** Confirmed on #1114, which replaced #1102: it
    > passed with the warning and the automation merged it. #1103 passed and
    > armed too, then closed because #1113 already carried its update.

2. The next lockfile refresh, the successor of #1107 and #1108, lists the `glob`
   rejection and arms itself.

    > **Recorded 2027-01-01.** Confirmed on #1113, which then merged. With
    > `glob` 15 forced, the warning and the rejection no longer appear.

3. A pull request that adds a vulnerable package fails `Audit dependencies`,
   and the log names the package.
4. A four-hourly run whose refresh clears nothing opens no pull request and
   prints a notice.
5. "Unresolved dependency advisories" (#1104) stays open while `glob` is
   affected and closes once `main` audits clean.
