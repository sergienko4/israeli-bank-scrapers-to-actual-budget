#!/usr/bin/env node
/**
 * Regenerates the transitive pins of package-lock.json under the release-age
 * window, holding every pin first locked inside it.
 *
 * `npm update --min-release-age=<days>` resolves a named package to its newest
 * release at least <days> old, so a pin locked inside the window would move
 * back to an older release. The aged lockfile is main as it stood one window
 * ago: the newest first-parent commit older than the window. Only packages
 * every copy of which is locked at a version that lockfile already held are
 * regenerated; the rest are held where they are. The rule is `planPinRefresh`
 * in scripts/refresh-lockfile-logic.mjs, driven by
 * .github/workflows/lockfile-refresh.yml.
 *
 * Usage (run from the repository root, with full history):
 *   node scripts/refresh-transitive-pins.mjs
 *
 * Prints `{ aged, named, held }`: the aged commit, how many packages were
 * regenerated, and the held names. The npm call goes through
 * `assertAllowedNpmArgs` and execFileSync, never a shell; its output goes to
 * stderr. Exit 0 on success; exit 1 with nothing on stdout on any failure,
 * including when no commit is older than the window, as in a shallow clone.
 */

import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';

import { npmInvocation } from '../config/audit-report.mjs';
import { ALWAYS_AGE_EXEMPT, assertAllowedNpmArgs, MIN_RELEASE_AGE_DAYS } from './override-floor-logic.mjs';
import { planPinRefresh } from './refresh-lockfile-logic.mjs';

const LOCKFILE = 'package-lock.json';
const DAY_MS = 86_400_000;
const MAX_BUFFER = 64 * 1024 * 1024;

/**
 * Runs git and returns its stdout.
 *
 * @param {string[]} args The git arguments.
 * @returns {string} The captured stdout.
 */
function git(args) {
  return execFileSync('git', args, { encoding: 'utf8', maxBuffer: MAX_BUFFER, stdio: ['ignore', 'pipe', 'pipe'] });
}

/**
 * Finds the newest first-parent commit older than the release-age window.
 *
 * @returns {string} The commit's SHA.
 * @throws {Error} When no commit is that old, as in a shallow clone.
 */
function agedCommit() {
  const cutoff = new Date(Date.now() - MIN_RELEASE_AGE_DAYS * DAY_MS).toISOString();
  const sha = git(['rev-list', '-1', '--first-parent', `--before=${cutoff}`, 'HEAD']).trim();
  if (sha === '') throw new Error(`no commit is older than ${MIN_RELEASE_AGE_DAYS} days; fetch the full history`);
  return sha;
}

/**
 * Regenerates the named packages under the release-age window. Does nothing
 * when no package is named.
 *
 * @param {readonly string[]} names The packages to regenerate.
 * @returns {void}
 */
function updatePins(names) {
  if (names.length === 0) return;
  const args = [
    'update',
    ...names,
    '--package-lock-only',
    '--ignore-scripts',
    `--min-release-age=${MIN_RELEASE_AGE_DAYS}`,
    `--min-release-age-exclude=${ALWAYS_AGE_EXEMPT}`,
  ];
  assertAllowedNpmArgs(args);
  const { command, args: argv } = npmInvocation(args);
  execFileSync(command, argv, { stdio: ['ignore', 2, 2] });
}

/**
 * Plans the refresh against the aged lockfile and runs it.
 *
 * @returns {{ aged: string, named: number, held: string[] }} What was regenerated and held.
 */
function main() {
  const aged = agedCommit();
  const agedText = git(['show', `${aged}:${LOCKFILE}`]);
  const { update, held } = planPinRefresh(agedText, readFileSync(LOCKFILE, 'utf8'), [ALWAYS_AGE_EXEMPT]);
  updatePins(update);
  return { aged, named: update.length, held };
}

try {
  process.stdout.write(`${JSON.stringify(main())}\n`);
} catch (error) {
  console.error(`refresh-transitive-pins failed: ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
}
