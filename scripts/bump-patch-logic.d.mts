/**
 * Ambient type declaration for the dependency-bump patch policy so TypeScript
 * tests can import it without `any` leaks. Mirrors the
 * scripts/release-signal-logic.d.mts precedent.
 */

/** A requested bump: one package to one exact version. */
export interface IBumpTarget {
  name: string;
  version: string;
}

export const BUMP_PATHS: readonly string[];
export const RENDER_PATHS: readonly string[];
export const RESOLVED_PATHS: readonly string[];
export const RESOLVED_VERSION: RegExp;
export const PACKAGE_NAME: RegExp;

export function patchStructureErrors(patch: string, allowed: readonly string[]): string[];
export function resolvedFileErrors(
  path: string,
  contents: { actual: Uint8Array; expected?: Uint8Array },
  target: IBumpTarget,
): string[];
export function lockfileErrors(lockText: string, target: IBumpTarget): string[];
export function unexpectedChanges(entries: readonly string[], allowed: readonly string[]): string[];
export function readmeErrors(path: string, beforeText: string, afterText: string): string[];
export function renderedReadmeErrors(path: string, beforeText: string, afterText: string): string[];
