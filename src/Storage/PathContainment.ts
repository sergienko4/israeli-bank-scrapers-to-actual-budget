/**
 * Path-containment helpers for owner-controlled data and log directories.
 *
 * Rejects `..`, absolute escapes and symlink escapes while keeping documented
 * relative paths and env-controlled absolute bases working.
 */

import { existsSync, realpathSync } from 'node:fs';
import { dirname, isAbsolute, relative, resolve, sep } from 'node:path';

import ConfigurationError from '../Errors/ConfigurationError.js';

/**
 * Returns the nearest existing ancestor of a path.
 * @param path - Path that may not exist yet.
 * @returns The nearest existing ancestor.
 */
function nearestExisting(path: string): string {
  let current = path;
  while (!existsSync(current)) current = dirname(current);
  return current;
}

/**
 * Resolves a candidate under a base directory, rejecting escapes.
 * @param base - Owner-controlled base directory.
 * @param candidate - Relative or absolute candidate path.
 * @returns The real resolved path inside the base.
 * @throws ConfigurationError when the candidate escapes the base.
 */
export default function resolveWithin(base: string, candidate: string): string {
  const baseAbs = resolve(base);
  const baseReal = existsSync(baseAbs) ? realpathSync(baseAbs) : baseAbs;
  const cwd = process.cwd();
  const relativeCandidate = resolve(cwd, candidate);
  const candidateAbs = isAbsolute(candidate) ? candidate : relativeCandidate;
  const candidateParent = dirname(candidateAbs);
  const parent = nearestExisting(candidateParent);
  const parentReal = realpathSync(parent);
  const suffix = relative(parent, candidateAbs);
  const resolved = resolve(parentReal, suffix);
  const isContained = resolved === baseReal || resolved.startsWith(`${baseReal}${sep}`);
  if (!isContained) {
    throw new ConfigurationError('path escapes the configured base directory');
  }
  return resolved;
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
