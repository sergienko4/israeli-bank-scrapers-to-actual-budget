/**
 * Runs `npm audit` against the committed dependency tree and flattens the
 * report into one record per advisory.
 *
 * Shared by the audit gate (config/check-audit.mjs) and the override-floor
 * planner (scripts/plan-override-floors.mjs), so both read the same findings.
 * Every run passes `--package-lock-only`: the audit reads package-lock.json, not
 * node_modules, so it can run in a job that installs nothing and it always
 * judges exactly what is committed. For the same reason the lockfile's
 * `packages` map, which auto-extending acceptances are resolved against, is
 * read from the same directory the audit reads.
 */

import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { advisoryKey } from './audit-base.mjs';

/**
 * Resolves how to invoke the npm CLI without going through a shell.
 *
 * npm scripts expose the CLI entry point as npm_execpath, so it can be run
 * directly with the current Node binary. That keeps the call free of shell
 * interpolation, which the repository's CodeQL rules require.
 *
 * @param {string[]} args Arguments to pass to npm.
 * @param {NodeJS.ProcessEnv} [env] Environment to read npm_execpath from.
 * @returns {{ command: string, args: string[] }} The command and arguments to spawn.
 */
export function npmInvocation(args, env = process.env) {
  const cli = env.npm_execpath;
  if (cli) return { command: process.execPath, args: [cli, ...args] };
  return { command: process.platform === 'win32' ? 'npm.cmd' : 'npm', args };
}

/**
 * Parses an npm audit report and rejects anything that is not one.
 *
 * On operational failures (ENOLOCK, registry auth, network) npm still writes
 * valid JSON to stdout, but it carries an `error` object instead of findings.
 * Returning that would make the gate report success having audited nothing, so
 * a report with an `error` object, or without a vulnerabilities object, is
 * treated as a failed run — even an `error` beside an empty vulnerabilities
 * map, which would otherwise read as clean.
 *
 * Arrays are rejected too: `typeof [] === 'object'`, so an array would satisfy a
 * naive object check while yielding no findings, which is the same silent pass.
 * A real report keys vulnerabilities by package name, never by index.
 *
 * @param {string} stdout Raw stdout captured from npm audit.
 * @param {Error} [cause] The child-process error, when the run exited non-zero.
 * @returns {object} The validated audit report.
 */
export function parseAuditReport(stdout, cause) {
  const report = JSON.parse(stdout);
  const findings = report?.vulnerabilities;
  if (report?.error || !findings || typeof findings !== 'object' || Array.isArray(findings)) {
    throw cause ?? new Error('npm audit did not return a vulnerability report');
  }
  return report;
}

/**
 * Runs `npm audit --json --package-lock-only` and returns the parsed report.
 *
 * npm exits non-zero whenever it finds advisories, so a thrown error still
 * carries the report on stdout and is not itself a failure signal.
 *
 * @param {string[]} extraArgs Additional npm audit arguments.
 * @param {import('./audit-report.d.mts').NpmExec} [exec] Process runner, injectable for tests.
 * @param {string} [cwd] Directory holding the manifests to audit.
 * @returns {object} The parsed audit report.
 */
export function runAudit(extraArgs, exec = execFileSync, cwd = process.cwd()) {
  const { command, args } = npmInvocation(['audit', '--json', '--package-lock-only', ...extraArgs]);
  try {
    return parseAuditReport(
      exec(command, args, { cwd, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'] }),
    );
  } catch (error) {
    const stdout = error?.stdout;
    if (!stdout) throw error;
    return parseAuditReport(stdout, error);
  }
}

/** A GitHub advisory identifier, wherever it stands in an advisory URL. */
const GHSA_ID = /GHSA(?:-[a-z0-9]{4}){3}/i;

/**
 * Identifies the advisory behind one npm audit finding.
 *
 * Two advisories must never share an identifier: findings are deduplicated by
 * it, and the audit gate tells a change's advisories from its base's by it, so
 * a shared one would hide an advisory. npm's own id therefore stands in when
 * the URL names no GHSA, and a finding with neither makes the report unusable.
 *
 * @param {Record<string, string | number | undefined>} via One advisory of a vulnerability's `via` list.
 * @returns {string} The GHSA identifier, or npm's own id for the advisory.
 * @throws {Error} When the finding carries neither.
 */
function advisoryId(via) {
  const ghsa = GHSA_ID.exec(via.url ?? '')?.[0];
  if (ghsa) return ghsa;
  if (!via.source) throw new Error(`npm audit reported an advisory for ${via.name} without an identifier`);
  return `npm-${via.source}`;
}

/**
 * Flattens an npm audit report into one record per distinct advisory.
 *
 * `range` is the vulnerable version range npm reports, or null when it omits
 * one; the override-floor planner refuses to act on a null range.
 *
 * @param {object} report The parsed npm audit report.
 * @returns {import('./audit-report.d.mts').IAuditAdvisory[]} The advisories.
 * @throws {Error} When an advisory carries no identifier.
 */
export function collectAdvisories(report) {
  const advisories = new Map();
  for (const vulnerability of Object.values(report.vulnerabilities ?? {})) {
    for (const via of vulnerability.via ?? []) {
      if (typeof via !== 'object') continue;
      const advisory = {
        ghsa: advisoryId(via),
        package: via.name,
        severity: via.severity ?? 'unknown',
        title: via.title ?? 'no title reported',
        range: via.range ?? null,
      };
      advisories.set(advisoryKey(advisory), advisory);
    }
  }
  return [...advisories.values()];
}

/**
 * Refuses two reports on one tree that do not name its advisories alike.
 *
 * Production is part of the whole tree, so an advisory only the production
 * report names means npm identified it differently in the other one, or learned
 * of it between the two runs. Which advisories reach production is then unknown.
 *
 * @param {import('./audit-report.d.mts').IAuditAdvisory[]} advisories Every advisory in the tree.
 * @param {import('./audit-report.d.mts').IAuditAdvisory[]} production Those reported for its production part.
 * @throws {Error} When the production report names an advisory the full one lacks.
 */
function assertReportsAgree(advisories, production) {
  const known = new Set(advisories.map(advisoryKey));
  const stray = production.find(advisory => !known.has(advisoryKey(advisory)));
  if (stray) throw new Error(`npm audit reported ${stray.ghsa} (${stray.package}) for the production tree but not for the whole tree`);
}

/**
 * Audits the committed tree: every advisory, plus which of them reach the
 * production (`--omit=dev`) tree and the packages that carry those.
 *
 * @param {import('./audit-report.d.mts').NpmExec} [exec] Process runner, injectable for tests.
 * @param {string} [cwd] Directory holding the tree's manifests.
 * @returns {import('./audit-report.d.mts').ICommittedTreeAudit} Both audit views.
 * @throws {Error} When npm gives no usable report, or its two reports disagree.
 */
export function auditCommittedTree(exec = execFileSync, cwd = process.cwd()) {
  const advisories = collectAdvisories(runAudit([], exec, cwd));
  // An `include=dev` npm setting cancels `--omit=dev`; an explicit include on
  // the command line replaces that setting.
  const production = collectAdvisories(runAudit(['--include=prod', '--omit=dev'], exec, cwd));
  assertReportsAgree(advisories, production);
  return {
    advisories,
    productionPackages: new Set(production.map(advisory => advisory.package)),
    productionAdvisories: new Set(production.map(advisoryKey)),
  };
}

/**
 * Reads the committed lockfile's `packages` map from a project directory.
 *
 * A missing or malformed lockfile yields an empty map instead of an error. An
 * empty map has no blockers, so an expired auto-extending acceptance simply
 * expires and the gate fails closed; it can never extend on a lockfile that
 * was not read.
 *
 * @param {string} [cwd] Directory holding package-lock.json, the one npm audit reads.
 * @returns {Record<string, object>} The lockfile's packages, or an empty map.
 */
export function readLockPackages(cwd = process.cwd()) {
  try {
    const packages = JSON.parse(readFileSync(join(cwd, 'package-lock.json'), 'utf8'))?.packages;
    return packages && typeof packages === 'object' && !Array.isArray(packages) ? packages : {};
  } catch {
    return {};
  }
}
