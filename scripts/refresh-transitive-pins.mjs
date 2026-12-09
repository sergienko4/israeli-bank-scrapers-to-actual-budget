#!/usr/bin/env node
/**
 * Regenerates the transitive pins of package-lock.json under the release-age
 * window, holding every pin first locked inside it, and checks that a later
 * regeneration left those pins where they are.
 *
 * `npm update --min-release-age=<days>` resolves a named package to its newest
 * release at least <days> old, so a pin locked inside the window would move
 * back to an older release. The aged lockfile is the branch as it stood one
 * window ago: the newest first-parent commit older than the window. Only
 * packages every copy of which is locked at a release that lockfile already
 * held are regenerated; the rest are held where they are. The rule is
 * `planPinRefresh` in scripts/refresh-lockfile-logic.mjs.
 *
 * A named package's new release can still pin a held one lower, and npm then
 * moves the held pin back with it. So the result is compared with the
 * lockfile before it (`findLoweredPins`). When a held pin moved back, the
 * lockfile is put back and the update runs once more without the named
 * packages that pulled it (`holdBackFor`), reported as deferred. If none
 * pulled it, or a held pin still moves back, the lockfile is put back and
 * the run fails; it is put back too when npm fails or leaves a lockfile
 * that does not parse or records no packages map.
 *
 * Usage (run from the repository root, with full history):
 *   node scripts/refresh-transitive-pins.mjs
 *   node scripts/refresh-transitive-pins.mjs --check <before> <pins>
 *
 * The first form prints `{ aged, named, held, deferred }`: the aged commit,
 * how many packages were regenerated, the held names and the names held
 * back. `--check` compares package-lock.json with the lockfile at <before>,
 * reading the held names from <pins>, a report the first form printed, and
 * fails naming every held pin that moved back; it runs no npm and no git.
 * The npm call goes through `assertAllowedNpmArgs` and execFileSync, never a
 * shell; its output goes to stderr. Exit 0 on success; exit 1 with nothing
 * on stdout on any failure, including when no commit is older than the
 * window, as in a shallow clone, or the aged or current lockfile records no
 * packages map, which would otherwise read as an empty tree.
 */

import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';

import { npmInvocation } from '../config/audit-report.mjs';
import { ALWAYS_AGE_EXEMPT, assertAllowedNpmArgs, MIN_RELEASE_AGE_DAYS } from './override-floor-logic.mjs';
import { findLoweredPins, formatLoweredPins, holdBackFor, planPinRefresh } from './refresh-lockfile-logic.mjs';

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
 * Regenerates the named packages, then puts the lockfile back when that moved
 * a held pin back, or when npm failed or left a lockfile that does not parse
 * or records no packages map.
 *
 * @param {string} original The lockfile before the regeneration.
 * @param {readonly string[]} update The packages to regenerate.
 * @param {readonly string[]} held The held names.
 * @returns {{ regenerated: string, lowered: object[] }} The regenerated lockfile and the held pins it moved back.
 * @throws {Error} When npm fails or the lockfile it leaves does not parse or records no packages map, with the lockfile put back.
 */
function regenerate(original, update, held) {
  try {
    updatePins(update);
    const regenerated = readFileSync(LOCKFILE, 'utf8');
    const lowered = findLoweredPins(original, regenerated, held);
    if (lowered.length > 0) writeFileSync(LOCKFILE, original);
    return { regenerated, lowered };
  } catch (error) {
    writeFileSync(LOCKFILE, original);
    throw error;
  }
}

/**
 * Builds the error that names the held pins a regeneration moved back.
 *
 * @param {object[]} lowered The pins moved back.
 * @returns {Error} The error.
 */
function loweredError(lowered) {
  return new Error(`held pin moved back: ${formatLoweredPins(lowered)}`);
}

/**
 * Regenerates the plan's packages, holding back, once, those whose new
 * release would move a held pin back.
 *
 * @param {string} original The lockfile before the regeneration.
 * @param {{ update: string[], held: string[] }} plan What to regenerate and what to hold.
 * @returns {{ named: number, deferred: string[] }} How many packages were regenerated, and those held back.
 * @throws {Error} When no named package pulled a held pin that moved back, or one still moves back without them.
 */
function refreshHolding(original, plan) {
  const first = regenerate(original, plan.update, plan.held);
  if (first.lowered.length === 0) return { named: plan.update.length, deferred: [] };
  const deferred = holdBackFor(original, first.regenerated, { update: plan.update, lowered: first.lowered });
  if (deferred.length === 0) throw loweredError(first.lowered);
  const update = plan.update.filter((name) => !deferred.includes(name));
  const retry = regenerate(original, update, plan.held);
  if (retry.lowered.length > 0) throw loweredError(retry.lowered);
  return { named: update.length, deferred };
}

/**
 * Plans the refresh against the aged lockfile and runs it.
 *
 * @returns {{ aged: string, named: number, held: string[], deferred: string[] }} What was regenerated, held and held back.
 */
function main() {
  const aged = agedCommit();
  const agedText = git(['show', `${aged}:${LOCKFILE}`]);
  const original = readFileSync(LOCKFILE, 'utf8');
  const plan = planPinRefresh(agedText, original, [ALWAYS_AGE_EXEMPT]);
  const { named, deferred } = refreshHolding(original, plan);
  return { aged, named, held: plan.held, deferred };
}

/**
 * Reads the held names from a report the refresh printed.
 *
 * @param {string} reportPath The report's path.
 * @returns {string[]} The held names.
 * @throws {Error} When the report lists no names under `held`.
 */
function heldNames(reportPath) {
  const report = JSON.parse(readFileSync(reportPath, 'utf8'));
  const held = report?.held;
  if (!Array.isArray(held) || !held.every((name) => typeof name === 'string')) {
    throw new Error(`${reportPath} lists no held names`);
  }
  return held;
}

/**
 * Fails when package-lock.json moved a held pin back against an earlier lockfile.
 *
 * @param {string} beforePath The lockfile as it stood before the regeneration.
 * @param {string} reportPath The refresh report naming the held packages.
 * @returns {void}
 * @throws {Error} Naming every held pin that moved back, or when either lockfile records no packages map.
 */
function check(beforePath, reportPath) {
  const held = heldNames(reportPath);
  const lowered = findLoweredPins(readFileSync(beforePath, 'utf8'), readFileSync(LOCKFILE, 'utf8'), held);
  if (lowered.length > 0) throw loweredError(lowered);
}

/**
 * Runs the form the arguments select.
 *
 * @param {string[]} args The command-line arguments.
 * @returns {void}
 * @throws {Error} On any other arguments, so a mistyped check never regenerates the lockfile.
 */
function run(args) {
  if (args.length === 0) {
    process.stdout.write(`${JSON.stringify(main())}\n`);
    return;
  }
  if (args[0] !== '--check' || args.length !== 3) throw new Error('usage: refresh-transitive-pins.mjs [--check <before> <pins>]');
  check(args[1], args[2]);
}

try {
  run(process.argv.slice(2));
} catch (error) {
  console.error(`refresh-transitive-pins failed: ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
}
