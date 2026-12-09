/**
 * Ambient type declaration for the lockfile-canonicality module so TypeScript
 * tests can import it without `any` leaks. Mirrors the
 * scripts/release-signal-logic.d.mts precedent.
 */

import type { IPlannedFloor, IRejection } from './override-floor-logic.mjs';

/** A package whose tarball resolves from outside the public npm registry. */
export interface IForeignRegistryEntry {
  path: string;
  resolved: string;
}

/**
 * A package recorded with an integrity hash weaker than npm's default, or a
 * registry tarball recorded with none (`integrity` is then `''`).
 */
export interface IWeakIntegrityEntry {
  path: string;
  integrity: string;
}

/** The canonicality verdict and the evidence behind it. */
export interface ILockfileAudit {
  ok: boolean;
  foreignRegistries: IForeignRegistryEntry[];
  weakIntegrities: IWeakIntegrityEntry[];
}

/** The result of rewriting mirror-sourced registry URLs. */
export interface ICanonicalizeResult {
  text: string;
  replaced: number;
}

/**
 * One package whose pinned version moved. `from`/`to` are `undefined` when the
 * package was added or removed rather than re-pinned.
 */
export interface IVersionChange {
  path: string;
  from: string | undefined;
  to: string | undefined;
}

/** What a lockfile refresh changed, and the commit type that change demands. */
export interface IRefreshSummary {
  runtimeChanges: IVersionChange[];
  devChanges: IVersionChange[];
  commitType: 'fix' | 'chore';
  title: string;
  hasChanges: boolean;
}

/** The only registry a tarball in this repository may resolve from. */
export const CANONICAL_REGISTRY: string;

/** Lists every package whose tarball resolves from outside public npm. */
export function findForeignRegistryEntries(lockText: string): IForeignRegistryEntry[];

/** Lists every package recorded with a downgraded integrity hash. */
export function findWeakIntegrities(lockText: string): IWeakIntegrityEntry[];

/** Rewrites every mirror-sourced `resolved` URL back to the public registry. */
export function canonicalizeRegistryUrls(lockText: string): ICanonicalizeResult;

/** Reports what the repair changed, and which part of it stays unverified. */
export function formatRepairSummary(replaced: number): string;

/** Judges a lockfile against both canonicality rules at once. */
export function auditLockfile(lockText: string): ILockfileAudit;

/** Renders the audit verdict as operator-facing console output. */
export function formatLockfileReport(audit: ILockfileAudit): string;

/** Describes what a refresh changed and whether it must ship as a release. */
export function summarizeRefresh(beforeText: string, afterText: string): IRefreshSummary;

/**
 * Lists every package whose installed version crossed a semver-breaking
 * boundary, whether re-pinned at the same path or installed at a new one.
 */
export function findMajorBumps(beforeText: string, afterText: string): IVersionChange[];

/** The `overrides` edits a refresh made, as the floor plan and prune report them. */
export interface IOverrideChanges {
  floors?: IPlannedFloor[];
  rejections?: IRejection[];
  pruned?: string[];
}

/** A refresh summary that also accounts for its `overrides` edits. */
export interface IOverrideAwareSummary extends IRefreshSummary {
  floors: IPlannedFloor[];
  rejections: IRejection[];
  pruned: string[];
  overridesChanged: boolean;
}

/** Folds the `overrides` edits of a refresh into its summary. */
export function applyOverrideChanges(summary: IRefreshSummary, overrides: IOverrideChanges): IOverrideAwareSummary;

/** Folds the withdrawn `allowScripts` approvals into a summary, naming a refresh that changed nothing else. */
export function applyWithdrawnPins<T extends IRefreshSummary>(
  summary: T,
  withdrawn: readonly string[],
): T & { withdrawnPins: string[] };

/** Renders the pull-request body describing an automated refresh. */
export function formatRefreshBody(
  summary: IRefreshSummary &
    Partial<Omit<IOverrideAwareSummary, keyof IRefreshSummary>> & {
      majorBumps?: IVersionChange[];
      withdrawnPins?: readonly string[];
      ungatedFix?: boolean;
      heldMoved?: boolean;
    },
): string;

/** The packages a transitive-pin refresh regenerates, and those it holds where they are. */
export interface IPinRefreshPlan {
  update: string[];
  held: string[];
}

/** Splits the current lockfile's packages into those to regenerate and those locked inside the release-age window. */
export function planPinRefresh(agedText: string, currentText: string, exempt: readonly string[]): IPinRefreshPlan;

/**
 * Lists the held pins a regeneration moved back: each copy a dependant present before now loads below a release it
 * loaded, and each copy a dependant newly loads below a release of the held package that no unbundled copy holds any
 * more and no dependant still loads or moved up from.
 */
export function findLoweredPins(beforeText: string, afterText: string, held: readonly string[]): IVersionChange[];

/** The folder names a regeneration updated, and the held pins it moved back. */
export interface IHoldBackRequest {
  update: readonly string[];
  lowered: readonly IVersionChange[];
}

/**
 * Lists the named packages that pulled a lowered pin: the pin itself and those whose new release asks anew for a
 * dependency through which it loads a held copy, or asks anew for or no longer declares one through which one of its
 * earlier copies, since removed or replaced, loaded one, directly or through copies pruned since, or through which it
 * let go of, replaced or hid the copy, within its reach, that a dependant of a held copy loaded before, directly or
 * through another changed package; those whose copy npm removed, moving a dependant that asks for it as before onto
 * another release, when it let go of one; each with the package that ships the pin, such a package or a copy so
 * displaced in its bundle, before or after the regeneration, which alone is held for a copy it ships in each lockfile
 * that records it, even one it patched at the same version. A copy npm moved, still loaded as before, lets go of none.
 */
export function holdBackFor(beforeText: string, afterText: string, request: IHoldBackRequest): string[];

/** Renders held pins a regeneration moved back on one line. */
export function formatLoweredPins(lowered: readonly IVersionChange[]): string;
