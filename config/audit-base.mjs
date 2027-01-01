/**
 * Splits a tree's audit violations by whether the tree it builds on has them.
 *
 * An advisory is published against packages the base branch already ships, so a
 * gate that judges a change by its whole tree turns every open pull request red
 * at once, for something none of them did. The audit gate
 * (config/check-audit.mjs) uses this split to block a change only on the
 * advisories it adds. ADR-0006 records the decision and its limits.
 */

/**
 * Names one advisory on one package, the identity two audits share.
 *
 * One GHSA can cover several packages, and fixing it in one of them says
 * nothing about the others, so the package is part of the identity.
 *
 * @param {{ package: string, ghsa: string }} advisory The advisory to name.
 * @returns {string} The key.
 */
export function advisoryKey(advisory) {
  return `${advisory.package}::${advisory.ghsa}`;
}

/**
 * Splits the head's violations into those it adds and those its base carries.
 *
 * Violations are compared, not raw advisories, so a change that removes what
 * kept an accepted advisory acceptable still answers for it. An advisory that
 * the change brings into the production tree counts as added too: it then ships
 * to users, which it did not do on the base. The advisory decides that, not its
 * package, because the base may already ship another version of the package.
 *
 * @param {import('./audit-base.d.mts').IJudgedTree} head The tree under review.
 * @param {import('./audit-base.d.mts').IJudgedTree} base The tree it builds on.
 * @returns {import('./audit-base.d.mts').IViolationSplit} Both lists, in the head's order.
 */
export function splitByBase(head, base) {
  const known = new Set(base.violations.map(advisoryKey));
  const isInherited = violation => {
    const key = advisoryKey(violation);
    return known.has(key) && (!head.productionAdvisories.has(key) || base.productionAdvisories.has(key));
  };
  return {
    added: head.violations.filter(violation => !isInherited(violation)),
    inherited: head.violations.filter(isInherited),
  };
}

/**
 * Formats the annotation for an advisory the base already carries.
 *
 * @param {{ package: string, ghsa: string }} violation The inherited violation.
 * @returns {string} The GitHub Actions warning.
 */
export function inheritedWarning(violation) {
  return `::warning::${violation.ghsa} (${violation.package}) was open before this change, so it does not block it; `
    + 'the Lockfile Refresh workflow follows it up on main.';
}
