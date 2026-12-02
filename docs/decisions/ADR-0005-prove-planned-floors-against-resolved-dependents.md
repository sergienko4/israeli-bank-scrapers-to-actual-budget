# ADR-0005: Prove a planned floor against the lockfile npm produced

- **Status:** Accepted
- **Date:** 2026-12-02
- **Deciders:** Repository maintainer
- **Amends:** [ADR-0003](https://github.com/sergienko4/israeli-bank-scrapers-to-actual-budget/blob/main/docs/decisions/ADR-0003-automated-override-floors.md)

## Context

`GHSA-c859-jr93-m5j4` against `minimatch` reached the tree in December 2026.
The four-hourly refresh ran `npm update`, which fixed every copy except
typedoc's nested `minimatch@10.2.6`, then planned `minimatch ^11.0.8` as a
`breaking-line` floor. TypeDoc 0.28.20 declares `^10.2.5` and calls
`matchOne`, which minimatch 11 makes private, so the floor passed the audit
but broke `npm run docs`. PR #945 was the red result.

R2 checked every *locked copy*, but not the *declared range* of the package
that loads it. The affected typedoc copy was inside the advisory range, so it
was in `scope`; `guardBystanders` never saw typedoc's `^10.2.5` contract.

A blanket "re-prove every existing floor" check is not viable. Eight current
overrides deliberately resolve outside a dependent's declared range
(`glob`, `adm-zip`, `joi`, `js-yaml`, `markdown-it`, `re2js`, `katex`,
`fast-uri`), and would mark every refresh `needs-manual-review`.

## Decision

1. **Prove the actual lockfile, not a prediction.** When `--apply` has planned
   floors, it runs `npm update <floors>`, reads the regenerated
   `package-lock.json` strictly, and compares each floor's dependents with the
   base lockfile. A dependent is a conflict when its **nearest resolved copy**
   falls outside its declared range. Only a new or changed contract against
   the base blocks the floor; the resolved version alone must not make an
   existing conflict look new.
2. **Fail closed.** An unreadable range is always a conflict and is never
   suppressed by a matching base record **for an active floor**. For a package
   whose floor was already rejected, the base diff suppresses a pre-existing
   unreadable conflict, so it cannot falsely roll back a safe floor. A `*`
   alternative admits everything. Root and workspace records, links,
   version-less records, aliases and copies whose version does not parse are
   skipped, matching how npm resolves them.
3. **One rejection, one reason.** A conflict rejects the floor with
   `dependent-excludes-floor` and a `detail` naming the dependent and range.
   `dependent-excludes-floor` takes precedence over `floor-ineffective` when
   both apply. Every floor that failed the pass is removed and the rest are
   retried until a pass has no failure. Every retry rechecks every originally
   planned package no longer active, regardless of why it was rejected: a
   survivor that recreates its conflict is rolled back and labelled
   `floor-ineffective`, and the original rejection stays. The plan restores
   both files and leaves the audit red for a human.
4. **`--check` is a plan; `--apply` is the proof.** Only `--apply` runs
   `npm update` and reads the actual lockfile, so the 4-hourly advisory job
   and the refresh use it. `--check` stays cheap and read-only.
5. **Existing floors are out of scope.** They are reviewed deliberately under
   ADR-0003 and some intentionally cross a dependent range. A later update is
   covered by the docs, lint and E2E gates; a report-only baseline is a
   possible follow-up.

## Alternatives considered

| Alternative | Why rejected |
| --- | --- |
| Re-prove every existing floor | Eight deliberate overrides already cross a dependent range; every refresh would be labelled and never armed. |
| Require every dependent to admit the floor version | False positives when npm resolves a newer compatible version: `^11.0.9` admits the resolved 11.0.10 but not the floor 11.0.8. |
| Predict the resolved version from publish times | Unproven if npm resolves differently (a yank, an engines/peer conflict, a different registry view). |
| Run `npm run docs`/`lint` inside the refresh job | The job installs nothing and later holds `RELEASE_TOKEN`; executing third-party install scripts there is a larger risk. |
| Accept the advisory instead of fixing the floor | The production copy was already fixed; the development copy was the only affected one, and an acceptance would not prevent the next unsafe floor. |

## Consequences

**Positive**

- A planned floor cannot ship a resolution that breaks a dependent's declared
  range. The rejection names the dependent and range, so a human sees the
  exact incompatibility.
- Only new conflicts block a floor, so the eight deliberate overrides keep
  working.
- The existing dependency-update, docs and E2E gates remain the backstop for
  later updates.

**Negative**

- A later `npm update` of an existing floor is not re-proven. The regular
  gates catch a tool break; a report-only baseline could close the gap later.
- An unreadable range (a partial like `>=8`, an x-range, a protocol spec)
  rejects conservatively. That is intentional: the guard cannot prove it safe.
- The refresh job runs one more `npm update` per failing pass, at most one per
  failed floor, while it removes the failures.

## Post-merge verification

1. A four-hourly refresh on a clean `main` plans no floor and stays green.
2. A new advisory shaped like GHSA-c859 (a fix that crosses a dependent's
   declared range) produces a `dependent-excludes-floor` rejection naming the
   dependent, not a red floor PR.
3. The eight existing overrides still plan, merge and prune as before; they
   are not re-proven by this guard.
4. A later update that breaks a tool is caught by the docs/lint/E2E gates and
   handled in its own pull request.
