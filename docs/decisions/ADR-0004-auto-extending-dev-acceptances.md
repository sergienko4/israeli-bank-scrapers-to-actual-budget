# ADR-0004: Let a development-tree acceptance outlive its expiry while its fix is blocked

- **Status:** Accepted
- **Date:** 2026-11-06
- **Amended:** 2027-01-01 (Context, Decisions 3 and 5, Alternatives, Consequences and verification)
- **Deciders:** Repository maintainer
- **Amends:** [ADR-0003](https://github.com/sergienko4/israeli-bank-scrapers-to-actual-budget/blob/main/docs/decisions/ADR-0003-automated-override-floors.md)

## Context

In November 2026 two moderate advisories turned `npm run audit` red on
`main`, and with it every pull request built on `main`: Dependabot pull
requests #853 and #854 and lockfile refresh #857 all failed `Build & Audit`
and `CI Pass` for reasons unrelated to their own changes.

- `GHSA-3g3m-2fjr-6pw4` against `glob` `>=9.0.0 <=14.0.1`. The copy in the
  production tree was fixed with an `overrides` floor, `"glob": "^14.0.2"`.
- `GHSA-g3hv-75wg-m249` against `minimatch` `>=7.0.0 <11.0.1`. `glob` 14
  depends on `minimatch` 11, so the production copy went with the floor
  above. Six locked development tools still declare ranges that stop below
  11: `eslint`, `@eslint/config-array`, `@typescript-eslint/typescript-estree`,
  `eslint-plugin-import-x`, `eslint-plugin-sonarjs` and `typedoc`.

The first fixed `minimatch` is 11.0.1, and `minimatch` 11 changes API those
tools call: it removes `makeRe`, which `eslint-plugin-import-x` 4.17.1 then
imported, and makes `matchOne` private, which `typedoc` 0.28.20 calls. A global
floor broke `npm run lint` and `npm run docs`, so no floor
[ADR-0003](https://github.com/sergienko4/israeli-bank-scrapers-to-actual-budget/blob/main/docs/decisions/ADR-0003-automated-override-floors.md)
could plan would help: the fix crosses a major line that the locked versions
of these tools exclude. The development copies were accepted in
`config/audit-policy.mjs`, a deferral that never reaches the published image.

By December 2026 every one of those tools except `typedoc` accepted
`minimatch` 11: `eslint` 10.16.0, `@eslint/config-array`,
`@typescript-eslint/typescript-estree`, `eslint-plugin-import-x` 4.18.1 and
`eslint-plugin-sonarjs` 4.2.3. `typedoc` 0.28.20 still declares `^10.2.5`
and loads 10.2.6 because minimatch 11 makes `matchOne` private and typedoc
calls it; a global floor therefore still breaks `npm run docs`. A second
moderate advisory, `GHSA-c859-jr93-m5j4` against `minimatch`
`>=7.4.0 <=11.0.7`, arrived in the same tree. Both advisories now reach only
the typedoc copy, and each has its own auto-extending entry.

> **Amended 2027-01-01.** The paragraph above is the state of December 2026.
> typedoc now runs on `minimatch` 11, no 10.x copy is left and both entries are
> gone. The note under "Alternatives considered" says how.

Every acceptance has a hard `expires` date. That is the point of one: a
deferral that nobody revisits expires into a build failure. But here the
failure carries no information. If the tools still exclude the fix on the
expiry date, the build goes red on `main` and on every pull request, the
incident above repeats, and the only remedy is a pull request that moves a
date. Picking a far-off date instead removes the forcing function entirely,
including on the day the fix becomes installable.

## Decision

Let a development-tree acceptance opt into running past its expiry for exactly
as long as the committed lockfile proves its fix cannot be installed, and make
every such extension visible on every audit run.

1. **Opt-in, development tree only.** An entry in `ACCEPTED_ADVISORIES` may set
   `autoExtend: { fixedIn }`, the lowest version that fixes the advisory, as a
   plain `MAJOR.MINOR.PATCH`. The gate checks an entry when the audit reports
   its advisory at or above `AUDIT_LEVEL`; any other `fixedIn` value then
   fails the gate with `exception has an invalid autoExtend.fixedIn version`.
   An entry that matches no such advisory is inert. When the advisory reaches
   the production tree, an auto-extending entry is refused outright, with
   `reaches the production tree; an auto-extending exception is development-only`: shipping a known
   vulnerability stays capped at 30 days and dated.

2. **Blockers come from the committed lockfile.** `config/audit-blockers.mjs`
   lists every installed package under `node_modules/` whose declared range
   for the vulnerable package cannot reach `fixedIn` while the copy it loads is
   still affected. The root, workspace folders and links are skipped: this
   repository controls their manifests and can always take the fix. The
   declared range is read in npm's precedence, `optionalDependencies` over
   `dependencies` over `peerDependencies`, and every `||` alternative must stay
   below the fix. The copy is the nearest `node_modules/<package>` on the
   package's install path, as Node resolves it. It is affected only while it is
   installed, is the package itself rather than an `npm:` alias for another
   one, is below `fixedIn`, and lies inside both the vulnerable range
   `npm audit` reports for the advisory and the range the package declares; a
   copy that fails any of these, such as one an override placed, blocks
   nothing, even when the range would. A missing or unreadable advisory range,
   or an advisory the audit no longer reports, blocks nothing. It reads only
   comparators made of an optional operator and a plain version; an x-range,
   hyphen range, prerelease, `*` or dist-tag counts as not blocking. A range or
   version it cannot read therefore fails closed into a build failure, never
   into a longer waiver. The module is pure and reads no registry, so the
   verdict is reproducible from the commit and its audit report alone.

3. **An expired entry stands only while something blocks the fix.** Before
   `expires` an auto-extending entry is an ordinary deferral. From `expires`
   on, it stands only while the blocker list is non-empty. Once the list is
   empty, no locked package provably blocks the fix, and the gate fails with
   `exception expired on <date>; it auto-extends only while a locked package blocks <package> <fixedIn>, and none does`:
   take the fix and remove the entry. The blocker list lives under a `Symbol`
   key that only `resolveAutoExtensions` writes, so a `blockers` field typed
   into the policy file cannot vouch for an entry.

    > **Amended 2027-01-01.** On a pull request the gate fails only for an
    > advisory the change adds, so an entry that lapsed on `main` warns there
    > instead, unless the change also brings the advisory into the production
    > tree. The four-hourly audit of `main` still fails on it. A pull request
    > that removes the last blocker of an extended entry, but not the advisory,
    > still fails, because its base accepts the advisory and it does not. See
    > [ADR-0006](https://github.com/sergienko4/israeli-bank-scrapers-to-actual-budget/blob/main/docs/decisions/ADR-0006-block-only-added-advisories.md).

4. **One entry point.** `classifyCommittedAudit(audit, lockPackages)` resolves
   the blockers and classifies the audit in one call. `config/check-audit.mjs`
   and `scripts/plan-override-floors.mjs` both pass the committed lockfile, so
   the gate and the floor planner cannot disagree about an entry. A missing or
   unreadable lockfile yields no packages, so nothing extends.

5. **Warnings, never verdicts.** The gate prints GitHub Actions `::warning::`
   annotations, in this order: each acceptance running past its expiry, naming
   the packages that block its fix; each acceptance that expires within 21 days
   (`EXPIRY_WARNING_DAYS`) and is not still blocked; and each entry whose
   advisory `npm audit` no longer reports at any severity. Every workflow reads
   only the gate's exit code (ADR-0003, Decision 1), so a warning never changes
   a verdict.

    > **Amended 2027-01-01.** `pr.yml` also reads the gate's `audit_clean`
    > output, which decides whether `E2E Tests` receives its secrets
    > (ADR-0006). A warning still changes no verdict.

6. **The shipped data is tested, not only the rules.** The unit suite pins the
   list of opted-in entries, so opting another entry in, or moving its
   `fixedIn`, is a reviewed change to that test. On a date past each entry's
   expiry, it classifies the entry against the committed lockfile and the
   vulnerable range npm reports for it, which the test pins too. The suite
   therefore fails as soon as the last blocker leaves the committed lockfile,
   before the expiry date, and forces the entry's removal; removing the entry
   means updating the pin as well. A frozen clock exercises each entry past
   its expiry in the gate and the planner as child processes, before the
   calendar gets there.

## Alternatives considered

| Alternative | Why rejected |
| --- | --- |
| Renew the date by hand when it lapses | The trigger is a red `main` and red pull requests, and the remedy is a pull request that carries no information. |
| Set a far-off expiry | It removes the forcing function, including on the day the fix becomes installable. Auto-extension ends as soon as no locked package provably blocks the fix. |
| Override `minimatch` to `^11.0.1` everywhere | It breaks `npm run docs` through typedoc's `matchOne`; lint no longer imports `makeRe`, but the docs break is enough. |
| Audit with `--omit=dev`, or raise `AUDIT_LEVEL` | Both suppress a scope or a severity rather than one advisory, and hide every future development-tree advisory with it. |
| Patch or fork the tools | A patch per tool release to maintain, for code that never ships. |
| Let production entries auto-extend too | A shipped vulnerability must stay a deliberate, dated risk with a 30-day cap. |
| Ask the registry who blocks the fix | It puts the network into the gate's verdict. The committed lockfile is versioned, reviewed and reproducible. |

> **Amended 2027-01-01.** A `minimatch` override is now in place. It applies to
> `typedoc` only, so every other package keeps the range it declares. The
> TypeDoc plugin `config/typedoc-minimatch.mjs` gives minimatch 11 a `matchOne`
> built on its public `match()`, so `npm run docs` works. It changes no file of
> typedoc, so there is no patch to redo for every release. It is verified with
> typedoc 0.28.20; if a later release needs more, `npm run docs:check` fails.
> The last affected copy is gone, and both `minimatch` entries went with it. No
> acceptance ships today; the rules here apply to the next one.

## Consequences

**Positive**

- An expiry no longer turns `main` and every pull request red while the fix
  still cannot be installed.
- The day no locked package provably blocks the fix, the unit suite fails and
  asks for the entry's removal, and from the expiry on the gate fails too,
  instead of a date someone picked months before. While the fix stays blocked,
  the date alone never fails the gate.
- Every audit run names the packages that hold an extended acceptance open,
  warns three weeks before an ordinary expiry, and flags entries that have
  outlived their advisory.

**Negative**

- An extended acceptance has no end date while upstream does not move. Only
  the warnings keep it visible, and the pinned opt-in list keeps each one a
  reviewed decision.
- A blocker is whatever the committed lockfile says a package declares and
  loads, so a hand-edited lockfile could invent one. Dependabot, the lockfile
  refresh and the `Lockfile sync` job all resolve against the registry; a hand
  edit has to get past review.
- Blockers trust the vulnerable range `npm audit` reports.
  `config/audit-report.mjs` keeps one range per package and advisory, so if
  npm ever reports several, an entry can lapse early. That fails closed into a
  red build, never into a longer waiver.
- `fixedIn` is a reviewed pin. The gate neither derives it from the advisory
  nor checks it against the range `npm audit` reports, so it has to be the
  lowest version that fixes the advisory. Set too high, or left behind when a
  fix is later backported onto an older line, it makes a locked package that
  can already take a fix count as a blocker, and the acceptance keeps
  extending until someone lowers it.
- There is no grace period. The unit suite fails the first time the committed
  lockfile has no blocker left, and the audit gate fails from the expiry on.
  The failing run is usually the Dependabot or lockfile refresh pull request
  that removed the last blocker, so a bump can turn red for a package it does
  not name. The remedy is to remove the entry, and its pin in the unit suite,
  and take the fix, in that same pull request.

**Neutral**

- Production acceptances keep their evidence rules, their 30-day cap and their
  hard expiry.
- The warnings add lines to the audit step's log and annotations to the run
  summary, and change no workflow's behaviour.

> **Amended 2027-01-01.** Where a point above says the gate fails, it now
> means the strict audit of `main`, and a pull request that removes an entry's
> last blocker while its tree still carries the advisory, or that brings the
> advisory into the production tree. Any other pull request only warns about
> an entry that lapsed on `main` (ADR-0006).

## Post-merge verification

These depend on the calendar and on upstream releases. Check each one and
record the result here.

1. If typedoc still pins `minimatch` below 11.0.1 on 2027-01-29, `Audit
   dependencies` on `main` stays green and prints
   `::warning::GHSA-g3hv-75wg-m249 (minimatch) acceptance expired on 2027-01-29; auto-extended while …`,
   naming typedoc. The same warning appears for `GHSA-c859-jr93-m5j4` below
   11.0.8.
2. When typedoc takes `minimatch` 11, the unit suite fails with `… has no
   blocker left; remove its entry`. One manual PR from `main` must bump
   typedoc and remove **both** entries, their pin, and the test `honours each
   minimatch acceptance only while minimatch stays out of the production
   tree` together. Do not split it: removing the entries while a 10.x copy
   remains turns the audit red, and the Dependabot typedoc PR alone fails the
   shipped-data test. Once npm stops reporting the advisories, the gate also
   warns that the entries are no longer reported. If, after 2027-01-29, a
   `minimatch` 10 copy lingers although nothing blocks the fix, the gate
   fails with `… and none does`; `npm update minimatch` or a floor clears it.

    > **Amended 2027-01-01.** Removing the entries while a 10.x copy remains
    > now turns only the four-hourly audit of `main` red; the pull request
    > that removes them just warns (ADR-0006). The bump and the removal still
    > belong in one pull request, because of the shipped-data test.

> **Amended 2027-01-01.** Both checks are closed before their date. The override
> and the plugin described under "Alternatives considered" removed the 10.x
> copy, and the entries, their pin and that test went in the same pull request.
> Once typedoc accepts `minimatch` 11, remove the plugin and the override.
