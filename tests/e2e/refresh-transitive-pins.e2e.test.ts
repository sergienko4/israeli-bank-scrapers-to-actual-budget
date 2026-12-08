/**
 * E2E tests for the transitive-pin refresh CLI.
 *
 * Drives the real `scripts/refresh-transitive-pins.mjs` as a child process in a
 * scratch git repository, the way `.github/workflows/lockfile-refresh.yml` runs
 * it. Commits are dated so the lockfile three days ago is known, and npm is
 * replaced through `npm_execpath` by a stub that logs every call. The suite
 * proves what only the process boundary can show: which commit stands for the
 * aged lockfile, that only pins it already held are regenerated, with the
 * release-age window on, and that every failure fails the run.
 */

import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const CLI = fileURLToPath(new URL('../../scripts/refresh-transitive-pins.mjs', import.meta.url));
const DAY_MS = 86_400_000;
const GATE = ['--package-lock-only', '--ignore-scripts', '--min-release-age=3', '--min-release-age-exclude=@sergienko4/israeli-bank-scrapers'];

/** The npm stand-in: logs its arguments and exits FAKE_NPM_STATUS. */
const FAKE_NPM = `
const fs = require('node:fs');
fs.appendFileSync(process.env.FAKE_NPM_LOG, process.argv.slice(2).join(' ') + '\\n');
process.exit(Number(process.env.FAKE_NPM_STATUS ?? '0'));
`;

/** Everything one CLI run produced. */
interface ICliRun {
  status: number | null;
  stdout: string;
  stderr: string;
}

let work = '';
let repo = '';

/**
 * Runs git in the scratch repository.
 *
 * @param args The git arguments.
 * @param env Extra environment variables.
 * @returns Its standard output.
 */
function git(args: string[], env: Record<string, string> = {}): string {
  return execFileSync('git', args, { cwd: repo, encoding: 'utf8', env: { ...process.env, ...env } });
}

/**
 * Commits a lockfile holding the given versions, dated some days ago.
 *
 * @param versions Locked version per top-level package.
 * @param daysAgo How long ago the commit was made.
 * @returns The commit's SHA.
 */
function commitLock(versions: Record<string, string>, daysAgo: number): string {
  const packages = Object.fromEntries(Object.entries(versions).map(([name, version]) => [`node_modules/${name}`, { version }]));
  writeFileSync(join(repo, 'package-lock.json'), `${JSON.stringify({ name: 'root', lockfileVersion: 3, packages: { '': {}, ...packages } }, null, 2)}\n`);
  const date = new Date(Date.now() - daysAgo * DAY_MS).toISOString();
  git(['add', 'package-lock.json']);
  git(['commit', '-q', '-m', `lock ${String(daysAgo)}`], { GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date });
  return git(['rev-parse', 'HEAD']).trim();
}

/**
 * Runs the CLI in the scratch repository.
 *
 * @param npmStatus The exit status the fake npm returns.
 * @returns The exit status and both streams.
 */
function runCli(npmStatus = 0): ICliRun {
  const env = { ...process.env, npm_execpath: join(work, 'fake-npm.cjs'), FAKE_NPM_LOG: join(work, 'npm-calls.log'), FAKE_NPM_STATUS: String(npmStatus) };
  const res = spawnSync(process.execPath, [CLI], { cwd: repo, env, encoding: 'utf8', timeout: 30_000 });
  if (res.error) throw res.error;
  return { status: res.status, stdout: res.stdout, stderr: res.stderr };
}

/**
 * Lists the npm calls the CLI made.
 *
 * @returns One argument string per call.
 */
function npmCalls(): string[] {
  const log = join(work, 'npm-calls.log');
  return existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n').filter(Boolean) : [];
}

beforeEach(() => {
  work = mkdtempSync(join(tmpdir(), 'refresh-pins-e2e-'));
  repo = join(work, 'repo');
  mkdirSync(repo);
  writeFileSync(join(work, 'fake-npm.cjs'), FAKE_NPM);
  git(['init', '-q', '-b', 'main']);
  git(['config', 'user.name', 'fixture']);
  git(['config', 'user.email', 'fixture@example.invalid']);
  git(['config', 'commit.gpgsign', 'false']);
});

afterEach(() => {
  rmSync(work, { recursive: true, force: true });
});

describe('refresh-transitive-pins CLI', () => {
  it('regenerates only the pins the aged lockfile held, under the release-age window', () => {
    const aged = commitLock({ browserslist: '4.28.2', semver: '7.7.1' }, 10);
    commitLock({ browserslist: '4.28.2', semver: '7.7.2', katex: '0.18.10' }, 1);

    const run = runCli();

    expect(run.status).toBe(0);
    expect(npmCalls()).toEqual([['update', 'browserslist', ...GATE].join(' ')]);
    expect(JSON.parse(run.stdout)).toEqual({ aged, named: 1, held: ['katex', 'semver'] });
  });

  it('runs no npm when every pin was locked inside the window', () => {
    const aged = commitLock({ semver: '7.7.1' }, 10);
    commitLock({ semver: '7.7.2' }, 1);

    const run = runCli();

    expect(run.status).toBe(0);
    expect(npmCalls()).toEqual([]);
    expect(JSON.parse(run.stdout)).toEqual({ aged, named: 0, held: ['semver'] });
  });

  it('fails when no commit is older than the window, as in a shallow clone', () => {
    commitLock({ semver: '7.7.1' }, 1);

    const run = runCli();

    expect(run.status).toBe(1);
    expect(run.stdout).toBe('');
    expect(run.stderr).toContain('no commit');
    expect(npmCalls()).toEqual([]);
  });

  it('fails when npm fails, so the run never reads as nothing to refresh', () => {
    commitLock({ semver: '7.7.1' }, 10);

    const run = runCli(1);

    expect(run.status).toBe(1);
    expect(run.stdout).toBe('');
    expect(npmCalls()).toEqual([['update', 'semver', ...GATE].join(' ')]);
  });
});
