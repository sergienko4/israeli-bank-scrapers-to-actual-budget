/**
 * Ambient type declaration for the audit base module, read by its JSDoc and by
 * any TypeScript importer. Mirrors the config/audit-policy.d.mts precedent.
 */

import type { IAdvisory, IClassifiedAdvisory } from './audit-policy.mjs';

/** One side of the comparison: a tree's violations and its production reach. */
export interface IJudgedTree {
  /** The advisories the policy blocks on in this tree. */
  violations: readonly IClassifiedAdvisory[];
  /** Keys ({@link advisoryKey}) of the advisories that reach the production tree. */
  productionAdvisories: ReadonlySet<string>;
}

/** The head's violations, each in exactly one of the two lists. */
export interface IViolationSplit {
  /** Violations the change answers for; the gate blocks on these. */
  added: IClassifiedAdvisory[];
  /** Violations the base already carries; the gate only warns on these. */
  inherited: IClassifiedAdvisory[];
}

/** Names one advisory on one package, the identity two audits share. */
export function advisoryKey(advisory: Pick<IAdvisory, 'package' | 'ghsa'>): string;

/** Splits the head's violations into those it adds and those its base carries. */
export function splitByBase(head: IJudgedTree, base: IJudgedTree): IViolationSplit;

/** Formats the annotation for an advisory the base already carries. */
export function inheritedWarning(violation: Pick<IAdvisory, 'package' | 'ghsa'>): string;
