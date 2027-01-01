/**
 * Dependency vulnerability enforcement script.
 *
 * Replaces a bare `npm audit --audit-level=moderate` so a single unfixable
 * advisory cannot block every release while still failing on everything else.
 *
 * Checks:
 * 1. Every advisory at or above the enforced severity is either fixed or
 *    covered by an unexpired entry in config/audit-policy.mjs.
 * 2. Any accepted entry covering a package that reaches the production tree
 *    carries explicit evidence and expires inside a short, capped window.
 * 3. An expired development-tree entry that opts into `autoExtend` keeps
 *    working only while package-lock.json still holds a package that cannot
 *    take the fixed version.
 *
 * It also prints `::warning::` lines for an acceptance running past its
 * expiry, one about to lapse, and one whose advisory npm audit no longer
 * reports. The warnings never change the exit code.
 *
 * With `--base <dir>`, a folder holding the `package.json` and
 * `package-lock.json` a change builds on, only an advisory the change adds, or
 * brings into the production tree, fails the gate; any other is a warning
 * (ADR-0006). A passing audit then no longer means a clean tree, so this mode
 * also writes `audit_clean` to the step outputs for callers that need to know.
 *
 * Exit codes: 0 when clean, 1 on policy violations and on unusable arguments,
 * 2 when npm could not produce a usable report (unparseable output, an npm
 * `error` object, an advisory without an identifier, two reports that disagree
 * on what reaches production, a spawn failure). That covers the base too, which
 * is audited only when the tree itself has a violation to compare. Callers that
 * act on a red audit treat only 1 as a finding, so a registry outage never
 * triggers remediation.
 *
 * Run via: npm run audit [-- --base <dir>]
 */

import { appendFileSync } from 'node:fs';
import { parseArgs } from 'node:util';

import { inheritedWarning, splitByBase } from './audit-base.mjs';
import { AUDIT_LEVEL, auditWarnings, classifyCommittedAudit } from './audit-policy.mjs';
import { auditCommittedTree, readLockPackages } from './audit-report.mjs';

/** Exit code for an audit that ran but found unaddressed advisories. */
const EXIT_VIOLATIONS = 1;

/** Exit code for an audit that could not run, so nothing was judged. */
const EXIT_OPERATIONAL = 2;

/**
 * Audits one tree, failing operationally when npm cannot report.
 *
 * @param {string} [baseDir] The base's folder; omitted audits the committed tree.
 * @returns {import('./audit-report.d.mts').ICommittedTreeAudit} Both audit views.
 */
function auditOrExit(baseDir) {
  try {
    return auditCommittedTree(undefined, baseDir);
  } catch (error) {
    const subject = baseDir ? ' for the base' : '';
    console.error(`❌ npm audit could not produce a report${subject}: ${error instanceof Error ? error.message : String(error)}`);
    return process.exit(EXIT_OPERATIONAL);
  }
}

/**
 * Records for later jobs whether the tree carries no unaddressed advisory.
 *
 * @param {boolean} clean Whether the audit found no violation, inherited or not.
 */
function recordCleanliness(clean) {
  if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `audit_clean=${clean}\n`);
}

/**
 * Splits the committed tree's violations by whether the base carries them too.
 *
 * The base is judged by the same policy but against its own lockfile, because
 * an auto-extending acceptance holds only while that lockfile blocks the fix.
 *
 * @param {import('./audit-base.d.mts').IJudgedTree} head The committed tree.
 * @param {string} baseDir The base's folder.
 * @returns {import('./audit-base.d.mts').IViolationSplit} The added and the inherited violations.
 */
function compareWithBase(head, baseDir) {
  const baseAudit = auditOrExit(baseDir);
  const base = classifyCommittedAudit(baseAudit, readLockPackages(baseDir));
  return splitByBase(head, { violations: base.violations, productionAdvisories: baseAudit.productionAdvisories });
}

const { values: { base: baseDir } } = parseArgs({ options: { base: { type: 'string' } } });
// An unset shell variable arrives as an empty value. Running the strict audit
// on it would drop the comparison the caller asked for without saying so.
if (baseDir === '') throw new TypeError("Option '--base <dir>' needs a folder, but its value is empty");
const audit = auditOrExit();
// Kept outside auditOrExit's try: a classification error is a bug, so it must
// exit 1 like a finding, never pass for exit 2, which some callers only warn on.
const classification = classifyCommittedAudit(audit, readLockPackages());
const { violations, accepted } = classification;
if (baseDir) recordCleanliness(violations.length === 0);

for (const entry of accepted) {
  const window = entry.extended ? `past ${entry.expires} (auto-extended)` : `until ${entry.expires}`;
  console.log(`⚠️  Accepted ${entry.ghsa} (${entry.package}, ${entry.severity}) ${window}`);
  console.log(`    ${entry.reason}`);
}

for (const warning of auditWarnings(classification, audit.advisories)) console.log(warning);

const { added, inherited } = baseDir && violations.length > 0
  ? compareWithBase({ violations, productionAdvisories: audit.productionAdvisories }, baseDir)
  : { added: violations, inherited: [] };

for (const violation of inherited) console.log(inheritedWarning(violation));

if (added.length > 0) {
  console.error(`❌ ${added.length} unaddressed advisory(ies) at or above "${AUDIT_LEVEL}":`);
  for (const violation of added) {
    console.error(`  - ${violation.ghsa} ${violation.package} (${violation.severity}) — ${violation.why}`);
    console.error(`    ${violation.title}`);
  }
  console.error('Fix them, or add a justified entry to config/audit-policy.mjs.');
  process.exit(EXIT_VIOLATIONS);
}

console.log(inherited.length > 0
  ? `✅ This change adds no advisory at or above "${AUDIT_LEVEL}" (${accepted.length} accepted, ${inherited.length} open before it).`
  : `✅ No unaddressed advisories at or above "${AUDIT_LEVEL}" (${accepted.length} accepted).`);
