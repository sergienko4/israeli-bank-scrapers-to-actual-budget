/**
 * Path-containment helpers for owner-controlled data and log directories.
 *
 * Rejects `..`, absolute escapes and symlink escapes while keeping documented
 * relative paths and env-controlled absolute bases working.
 */

import { existsSync, lstatSync, realpathSync } from 'node:fs';
import { dirname, isAbsolute, relative, resolve, sep } from 'node:path';

/** Error raised when a configured path escapes its base. */
class PathContainmentError extends Error {
  public override readonly name = 'PathContainmentError';
}

/**
 * Returns the nearest existing ancestor of a path.
 * @param path - Path that may not exist yet.
 * @returns The nearest existing ancestor, stopping at the filesystem root.
 */
function nearestExisting(path: string): string {
  let current = path;
  while (!existsSync(current)) {
    if (isDanglingSymlink(current)) throw new PathContainmentError('path is a dangling symlink');
    const parent = dirname(current);
    if (parent === current) return current;
    current = parent;
  }
  return current;
}

/**
 * Realpaths a path with a fallback when the filesystem mock returns nothing.
 * @param path - Path to resolve.
 * @param fallback - Value to use when realpath is unavailable.
 * @returns The real path or the fallback.
 */
function safeRealpath(path: string, fallback: string): string {
  try {
    const real = realpathSync(path);
    return typeof real === 'string' && real.length > 0 ? real : fallback;
  } catch {
    return fallback;
  }
}

/**
 * Reports whether a path is a dangling symlink.
 * @param candidate - Path that does not exist.
 * @returns True when the path is a symlink whose target is missing.
 */
function isDanglingSymlink(candidate: string): boolean {
  try {
    return lstatSync(candidate).isSymbolicLink();
  } catch {
    return false;
  }
}

/**
 * Resolves a candidate path, following an existing candidate itself.
 * @param candidate - Absolute candidate path.
 * @returns The resolved path.
 * @throws PathContainmentError for a dangling symlink.
 */
function resolveCandidate(candidate: string): string {
  if (existsSync(candidate)) return safeRealpath(candidate, candidate);
  if (isDanglingSymlink(candidate)) throw new PathContainmentError('path is a dangling symlink');
  const candidateParent = dirname(candidate);
  const parent = nearestExisting(candidateParent);
  const parentReal = safeRealpath(parent, parent);
  const suffix = relative(parent, candidate);
  return resolve(parentReal, suffix);
}

/**
 * Resolves a base directory through its nearest existing ancestor.
 * @param baseAbs - Absolute base path, which may not exist yet.
 * @returns The real base path.
 */
function realBase(baseAbs: string): string {
  if (existsSync(baseAbs)) return safeRealpath(baseAbs, baseAbs);
  const baseParent = dirname(baseAbs);
  const parent = nearestExisting(baseParent);
  const parentReal = safeRealpath(parent, parent);
  const suffix = relative(parent, baseAbs);
  return resolve(parentReal, suffix);
}

/**
 * Resolves a candidate under a base directory, rejecting escapes.
 * @param base - Owner-controlled base directory.
 * @param candidate - Relative or absolute candidate path.
 * @returns The real resolved path inside the base.
 * @throws PathContainmentError when the candidate escapes the base.
 */
export default function resolveWithin(base: string, candidate: string): string {
  const baseAbs = resolve(base);
  const baseReal = realBase(baseAbs);
  const cwd = process.cwd();
  const relativeCandidate = resolve(cwd, candidate);
  const candidateAbs = isAbsolute(candidate) ? candidate : relativeCandidate;
  const segments = candidate.split(/[\\/]/);
  if (segments.includes('..')) {
    throw new PathContainmentError('path escapes the configured base directory');
  }
  const resolved = resolveCandidate(candidateAbs);
  const basePrefix = baseReal.endsWith(sep) ? baseReal : `${baseReal}${sep}`;
  const isContained = resolved === baseReal || resolved.startsWith(basePrefix);
  if (!isContained) {
    throw new PathContainmentError('path escapes the configured base directory');
  }
  return resolved;
}

/**
 * Resolves a configured data directory under the owner-controlled data base.
 * @param dataDir - Configured data directory (optional, defaults to ./data).
 * @returns The real resolved data path.
 */
export function resolveDataDir(dataDir?: string): string {
  const candidate = dataDir?.trim() || './data';
  return resolveWithin(process.env.ACTUAL_DATA_DIR ?? './data', candidate);
}

/**
 * Resolves a configured log directory under the owner-controlled log base.
 * @param logDir - Configured log directory.
 * @returns The real resolved log path.
 */
export function resolveLogDir(logDir: string): string {
  const base = process.env.LOG_DIR ?? './logs';
  return resolveWithin(base, logDir);
}
