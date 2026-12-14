/**
 * E2E tests for the transitive-pin refresh CLI.
 *
 * Drives the real `scripts/refresh-transitive-pins.mjs` as a child process in a
 * scratch git repository. Commits are dated so the lockfile three days ago is
 * known, and npm is replaced through `npm_execpath` by a stub that logs every
 * call; one case runs the real npm against a local registry instead. The suite
 * proves what only the process boundary can show: which commit stands for the
 * aged lockfile, that only pins it already held are regenerated, with the
 * release-age window on, that a safe refresh is kept, and that every failure
 * fails the run.
 */

import { execFile, execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const CLI = fileURLToPath(new URL('../../scripts/refresh-transitive-pins.mjs', import.meta.url));
const DAY_MS = 86_400_000;
const GATE = ['--package-lock-only', '--ignore-scripts', '--min-release-age=3', '--min-release-age-exclude=@sergienko4/israeli-bank-scrapers'];

/**
 * The npm stand-in: logs its arguments and exits FAKE_NPM_STATUS. When
 * FAKE_NPM_LOWER_WITH names a package it was asked to update, or is `*`, it
 * writes the lockfile at FAKE_NPM_LOWERED first, as a parent release that
 * pins a held package lower would. Otherwise it writes the lockfile at
 * FAKE_NPM_REFRESHED, when set, as a safe refresh would.
 */
const FAKE_NPM = `
const fs = require('node:fs');
const args = process.argv.slice(2);
fs.appendFileSync(process.env.FAKE_NPM_LOG, args.join(' ') + '\\n');
const trigger = process.env.FAKE_NPM_LOWER_WITH;
if (trigger !== undefined && (trigger === '*' || args.includes(trigger))) {
  fs.copyFileSync(process.env.FAKE_NPM_LOWERED, 'package-lock.json');
} else if (process.env.FAKE_NPM_REFRESHED !== undefined) {
  fs.copyFileSync(process.env.FAKE_NPM_REFRESHED, 'package-lock.json');
}
process.exit(Number(process.env.FAKE_NPM_STATUS ?? '0'));
`;

/** Everything one CLI run produced. */
interface ICliRun {
  status: number | null;
  stdout: string;
  stderr: string;
}

/** How one CLI run is set up. */
interface ICliOptions {
  /** The exit status the fake npm returns. */
  npmStatus?: number;
  /** Extra environment variables. */
  env?: Record<string, string>;
  /** The CLI's arguments. */
  args?: string[];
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
  return execFileSync('git', args, {
    cwd: repo, encoding: 'utf8', env: { ...process.env, ...env }, timeout: 30_000,
  });
}

/**
 * Renders a lockfile from its package entries.
 *
 * @param packages The entries by path, the root included.
 * @returns The lockfile text.
 */
function lockText(packages: Record<string, unknown>): string {
  return `${JSON.stringify({ name: 'root', lockfileVersion: 3, packages }, null, 2)}\n`;
}

/**
 * Commits a lockfile, dated some days ago.
 *
 * @param text The lockfile text.
 * @param daysAgo How long ago the commit was made.
 * @returns The commit's SHA.
 */
function commitText(text: string, daysAgo: number): string {
  writeFileSync(join(repo, 'package-lock.json'), text);
  const date = isoDaysAgo(daysAgo);
  git(['add', 'package-lock.json']);
  git(['commit', '-q', '-m', `lock ${String(daysAgo)}`], { GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date });
  return git(['rev-parse', 'HEAD']).trim();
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
  return commitText(lockText({ '': {}, ...packages }), daysAgo);
}

/**
 * Runs the CLI in the scratch repository.
 *
 * @param options The fake npm's exit status, extra environment and CLI arguments.
 * @returns The exit status and both streams.
 */
function runCli(options: ICliOptions = {}): ICliRun {
  const env = {
    ...process.env,
    npm_execpath: join(work, 'fake-npm.cjs'),
    FAKE_NPM_LOG: join(work, 'npm-calls.log'),
    FAKE_NPM_STATUS: String(options.npmStatus ?? 0),
    ...options.env,
  };
  const res = spawnSync(process.execPath, [CLI, ...(options.args ?? [])], { cwd: repo, env, encoding: 'utf8', timeout: 30_000 });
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

const execFileAsync = promisify(execFile);
const FORK = '@sergienko4/israeli-bank-scrapers';

/** One release the local registry serves. */
interface IRelease {
  /** How many days ago it was published. */
  readonly age: number;
  /** What it depends on, by name. */
  readonly dependencies?: Readonly<Record<string, string>>;
}

/**
 * The local registry: `c` 1.0.1 is inside the window, `p` 1.1.0 pins `c`
 * 1.0.0, `s` 1.0.2 is inside the window and the fork's 1.0.1 too.
 */
const RELEASES: Readonly<Record<string, Readonly<Record<string, IRelease>>>> = {
  c: { '1.0.0': { age: 10 }, '1.0.1': { age: 2 } },
  p: { '1.0.0': { age: 10, dependencies: { c: '^1.0.0' } }, '1.1.0': { age: 5, dependencies: { c: '1.0.0' } } },
  s: {
    '1.0.0': { age: 10, dependencies: { c: '^1.0.0' } },
    '1.0.1': { age: 5, dependencies: { c: '^1.0.0' } },
    '1.0.2': { age: 1, dependencies: { c: '^1.0.0' } },
  },
  [FORK]: { '1.0.0': { age: 10 }, '1.0.1': { age: 1 } },
};

/**
 * Dates a moment some days ago.
 *
 * @param days How many days ago.
 * @returns The moment as an ISO string.
 */
function isoDaysAgo(days: number): string {
  return new Date(Date.now() - days * DAY_MS).toISOString();
}

/**
 * Renders a package's registry document, with the publish times the
 * release-age window reads. npm never fetches a tarball with
 * `--package-lock-only`, so each integrity only has to be well formed.
 *
 * @param name The package name.
 * @param releases Its releases by version.
 * @param base The registry's base URL.
 * @returns The document.
 */
function packument(name: string, releases: Readonly<Record<string, IRelease>>, base: string): object {
  const versions: Record<string, object> = {};
  const time: Record<string, string> = { created: isoDaysAgo(30), modified: isoDaysAgo(1) };
  for (const [version, { age, dependencies = {} }] of Object.entries(releases)) {
    const integrity = `sha512-${createHash('sha512').update(`${name}@${version}`).digest('base64')}`;
    versions[version] = { name, version, dependencies, dist: { tarball: `${base}/${name}/-/${version}.tgz`, integrity } };
    time[version] = isoDaysAgo(age);
  }
  return { name, 'dist-tags': { latest: Object.keys(versions).at(-1) }, versions, time };
}

/**
 * Answers a registry request from RELEASES, 404 for any other package.
 *
 * @param req The request.
 * @param res The response.
 * @returns void.
 */
function serveRelease(req: IncomingMessage, res: ServerResponse): void {
  const name = decodeURIComponent((req.url ?? '/').slice(1));
  if (!Object.hasOwn(RELEASES, name)) {
    res.writeHead(404, { 'content-type': 'application/json' }).end('{}');
    return;
  }
  const document = packument(name, RELEASES[name] ?? {}, `http://${req.headers.host ?? '127.0.0.1'}`);
  res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(document));
}

/**
 * Runs a command in the scratch repository against the local registry,
 * without blocking the event loop the registry answers on. No inherited npm
 * or proxy setting reaches it: npm comes from PATH, never through
 * npm_execpath, and asks the local registry directly.
 *
 * @param file The executable.
 * @param args Its arguments.
 * @param registry The registry URL.
 * @returns Its standard output.
 */
async function runWithRegistry(file: string, args: string[], registry: string): Promise<string> {
  const inherited = /^(?:npm_|(?:https?|all|no)_proxy$)/i;
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !inherited.test(key)));
  Object.assign(env, {
    npm_config_registry: registry,
    npm_config_cache: join(work, 'npm-cache'),
    npm_config_userconfig: join(work, 'npmrc'),
    npm_config_globalconfig: join(work, 'global-npmrc'),
    npm_config_audit: 'false',
    npm_config_fund: 'false',
    npm_config_update_notifier: 'false',
  });
  const { stdout } = await execFileAsync(file, args, { cwd: repo, env, encoding: 'utf8', timeout: 60_000 });
  return stdout;
}

/**
 * Reads the version locked at each package path under node_modules.
 *
 * @returns The locked version by path, `node_modules/` dropped.
 */
function lockedVersions(): Record<string, string> {
  const lock = JSON.parse(readFileSync(join(repo, 'package-lock.json'), 'utf8')) as { packages: Record<string, { version?: string }> };
  return Object.fromEntries(
    Object.entries(lock.packages)
      .filter(([path]) => path.startsWith('node_modules/'))
      .map(([path, entry]) => [path.slice('node_modules/'.length), entry.version ?? '']),
  );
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
    expect(JSON.parse(run.stdout)).toEqual({ aged, named: 1, held: ['katex', 'semver'], deferred: [] });
  });

  it('runs no npm when every pin was locked inside the window', () => {
    const aged = commitLock({ semver: '7.7.1' }, 10);
    commitLock({ semver: '7.7.2' }, 1);

    const run = runCli();

    expect(run.status).toBe(0);
    expect(npmCalls()).toEqual([]);
    expect(JSON.parse(run.stdout)).toEqual({ aged, named: 0, held: ['semver'], deferred: [] });
  });

  it('fails when no commit is older than the window, as in a shallow clone', () => {
    commitLock({ semver: '7.7.1' }, 1);

    const run = runCli();

    expect(run.status).toBe(1);
    expect(run.stdout).toBe('');
    expect(run.stderr).toContain('no commit');
    expect(npmCalls()).toEqual([]);
  });

  it('fails, running no npm, when the aged lockfile has no packages map rather than holding every pin', () => {
    commitText(JSON.stringify({ lockfileVersion: 1, dependencies: {} }), 10);
    commitLock({ semver: '7.7.1' }, 1);

    const run = runCli();

    expect(run.status).toBe(1);
    expect(run.stdout).toBe('');
    expect(run.stderr).toContain('has no packages map');
    expect(npmCalls()).toEqual([]);
  });

  it('fails when npm fails, so the run never reads as nothing to refresh', () => {
    commitLock({ semver: '7.7.1' }, 10);

    const run = runCli({ npmStatus: 1 });

    expect(run.status).toBe(1);
    expect(run.stdout).toBe('');
    expect(npmCalls()).toEqual([['update', 'semver', ...GATE].join(' ')]);
  });
});

/** `p` and `s` were locked before the window; `c` 1.0.1, which `p` loads, inside it. */
const HELD: Record<string, unknown> = {
  '': { dependencies: { p: '^1.0.0', s: '^1.0.0' } },
  'node_modules/p': { version: '1.0.0', dependencies: { c: '^1.0.0' } },
  'node_modules/s': { version: '1.0.0' },
  'node_modules/c': { version: '1.0.1' },
};

/** What regenerating `p` writes: its new release pins `c` back at 1.0.0. */
const LOWERED: Record<string, unknown> = {
  ...HELD,
  'node_modules/p': { version: '1.1.0', dependencies: { c: '1.0.0' } },
  'node_modules/c': { version: '1.0.0' },
};

/** The aged lockfile: HELD before `c` 1.0.1 was locked. */
const AGED: Record<string, unknown> = { ...HELD, 'node_modules/c': { version: '1.0.0' } };

/** `p` and `s` load `c` 1.0.1, locked inside the window; `x` pins its own copy at 1.0.0. */
const DROPPING: Record<string, unknown> = {
  '': { dependencies: { p: '^1.0.0', s: '^1.0.0', x: '^1.0.0' } },
  'node_modules/p': { version: '1.0.0', dependencies: { c: '^1.0.1' } },
  'node_modules/s': { version: '1.0.0', dependencies: { c: '^1.0.0' } },
  'node_modules/x': { version: '1.0.0', dependencies: { c: '1.0.0' } },
  'node_modules/x/node_modules/c': { version: '1.0.0' },
  'node_modules/c': { version: '1.0.1' },
};

/** What regenerating `p` writes: its new release drops `c`, and the copy `x` pins takes the freed place `s` loads. */
const DROPPED: Record<string, unknown> = {
  '': { dependencies: { p: '^1.0.0', s: '^1.0.0', x: '^1.0.0' } },
  'node_modules/p': { version: '1.1.0' },
  'node_modules/s': { version: '1.0.0', dependencies: { c: '^1.0.0' } },
  'node_modules/x': { version: '1.0.0', dependencies: { c: '1.0.0' } },
  'node_modules/c': { version: '1.0.0' },
};

/** DROPPING, but `p` ships `q` in its bundle, and `q` loads `c` 1.0.1. */
const PATCHING: Record<string, unknown> = {
  ...DROPPING,
  'node_modules/p': { version: '1.0.0', dependencies: { q: '^1.0.0' } },
  'node_modules/p/node_modules/q': { version: '1.0.0', dependencies: { c: '^1.0.1' }, inBundle: true },
};

/**
 * What regenerating `p` writes: its new release ships `q` patched at the same
 * version to drop `c`, freeing its place as in DROPPED.
 */
const PATCHED: Record<string, unknown> = {
  ...DROPPED,
  'node_modules/p': { version: '1.1.0', dependencies: { q: '^1.0.0' } },
  'node_modules/p/node_modules/q': { version: '1.0.0', inBundle: true },
};

describe('refresh-transitive-pins CLI holding pins in place', () => {
  /**
   * Commits the aged and current lockfiles and stages what npm writes when it lowers `c`.
   *
   * @param lowered The entries npm writes.
   * @param held The current lockfile's entries; the aged one records `c` at 1.0.0.
   * @returns The aged commit and the current lockfile text.
   */
  function stageLowering(
    lowered: Record<string, unknown> = LOWERED,
    held: Record<string, unknown> = HELD,
  ): { aged: string; current: string } {
    const aged = commitText(lockText({ ...held, 'node_modules/c': { version: '1.0.0' } }), 10);
    const current = lockText(held);
    commitText(current, 1);
    writeFileSync(join(work, 'lowered.json'), lockText(lowered));
    return { aged, current };
  }

  it('holds back, once, a package whose new release would move a held pin back', () => {
    const { aged, current } = stageLowering();

    const run = runCli({ env: { FAKE_NPM_LOWER_WITH: 'p', FAKE_NPM_LOWERED: join(work, 'lowered.json') } });

    expect(run.status).toBe(0);
    expect(npmCalls()).toEqual([['update', 'p', 's', ...GATE].join(' '), ['update', 's', ...GATE].join(' ')]);
    expect(JSON.parse(run.stdout)).toEqual({ aged, named: 1, held: ['c'], deferred: ['p'] });
    expect(readFileSync(join(repo, 'package-lock.json'), 'utf8')).toBe(current);
  });

  it.each([
    ['drops a held pin', DROPPED, DROPPING],
    ['bundles a copy patched at the same version to drop a held pin', PATCHED, PATCHING],
  ])('holds back, once, a package whose new release %s, freeing its place for a lower copy', (_form, lowered, held) => {
    const { aged, current } = stageLowering(lowered, held);

    const run = runCli({ env: { FAKE_NPM_LOWER_WITH: 'p', FAKE_NPM_LOWERED: join(work, 'lowered.json') } });

    expect(run.status).toBe(0);
    expect(npmCalls()).toEqual([['update', 'p', 's', 'x', ...GATE].join(' '), ['update', 's', 'x', ...GATE].join(' ')]);
    expect(JSON.parse(run.stdout)).toEqual({ aged, named: 2, held: ['c'], deferred: ['p'] });
    expect(readFileSync(join(repo, 'package-lock.json'), 'utf8')).toBe(current);
  });

  it.each([
    ['at once', {}, 2, []],
    ['after holding a package back', { FAKE_NPM_LOWER_WITH: 'p' }, 1, ['p']],
  ])('keeps the lockfile a safe refresh wrote %s', (_when, lowering, named, deferred) => {
    const { aged } = stageLowering();
    const refreshed = lockText({ ...HELD, 'node_modules/s': { version: '1.0.1' } });
    writeFileSync(join(work, 'refreshed.json'), refreshed);
    const env = { ...lowering, FAKE_NPM_LOWERED: join(work, 'lowered.json'), FAKE_NPM_REFRESHED: join(work, 'refreshed.json') };

    const run = runCli({ env });

    expect(run.status).toBe(0);
    expect(JSON.parse(run.stdout)).toEqual({ aged, named, held: ['c'], deferred });
    expect(readFileSync(join(repo, 'package-lock.json'), 'utf8')).toBe(refreshed);
  });

  it('fails with the lockfile put back when a held pin still moves back without them', () => {
    const { current } = stageLowering();

    const run = runCli({ env: { FAKE_NPM_LOWER_WITH: '*', FAKE_NPM_LOWERED: join(work, 'lowered.json') } });

    expect(run.status).toBe(1);
    expect(run.stdout).toBe('');
    expect(run.stderr).toContain('c 1.0.1 → 1.0.0 at node_modules/c');
    expect(npmCalls()).toHaveLength(2);
    expect(readFileSync(join(repo, 'package-lock.json'), 'utf8')).toBe(current);
  });

  it('fails at once, with the lockfile put back, when no named package pulled the held pin back', () => {
    const { current } = stageLowering(AGED);

    const run = runCli({ env: { FAKE_NPM_LOWER_WITH: '*', FAKE_NPM_LOWERED: join(work, 'lowered.json') } });

    expect(run.status).toBe(1);
    expect(run.stdout).toBe('');
    expect(run.stderr).toContain('c 1.0.1 → 1.0.0 at node_modules/c');
    expect(npmCalls()).toEqual([['update', 'p', 's', ...GATE].join(' ')]);
    expect(readFileSync(join(repo, 'package-lock.json'), 'utf8')).toBe(current);
  });

  it.each([
    ['npm fails after writing it', 1, lockText(LOWERED)],
    ['npm writes one that does not parse', 0, '{'],
    ['npm writes one with no packages map', 0, JSON.stringify({ lockfileVersion: 1, dependencies: {} })],
  ])('fails with the lockfile put back when %s', (_case, npmStatus, written) => {
    const { current } = stageLowering();
    writeFileSync(join(work, 'lowered.json'), written);

    const run = runCli({ npmStatus, env: { FAKE_NPM_LOWER_WITH: '*', FAKE_NPM_LOWERED: join(work, 'lowered.json') } });

    expect(run.status).toBe(1);
    expect(run.stdout).toBe('');
    expect(npmCalls()).toEqual([['update', 'p', 's', ...GATE].join(' ')]);
    expect(readFileSync(join(repo, 'package-lock.json'), 'utf8')).toBe(current);
  });
});

describe('refresh-transitive-pins --check', () => {
  /**
   * Runs the check over a regenerated lockfile, against the lockfile before it.
   *
   * @param after The regenerated lockfile's entries, or its raw text.
   * @param report The pins report the held names are read from.
   * @param before The entries of the lockfile it is compared with.
   * @returns The run.
   */
  function check(after: Record<string, unknown> | string, report: unknown, before: Record<string, unknown> = HELD): ICliRun {
    writeFileSync(join(work, 'before.json'), lockText(before));
    writeFileSync(join(work, 'pins.json'), JSON.stringify(report));
    writeFileSync(join(repo, 'package-lock.json'), typeof after === 'string' ? after : lockText(after));
    return runCli({ args: ['--check', join(work, 'before.json'), join(work, 'pins.json')] });
  }

  it('fails a lockfile that moved a held pin back, naming it', () => {
    const run = check(LOWERED, { held: ['c'] });

    expect(run.status).toBe(1);
    expect(run.stderr).toContain('c 1.0.1 → 1.0.0 at node_modules/c');
    expect(npmCalls()).toEqual([]);
  });

  it('fails a held release one step removed and a later one brought back older, against the committed lockfile', () => {
    const removed = { '': HELD[''], 'node_modules/p': { version: '1.0.1' }, 'node_modules/s': { version: '1.0.0' } };
    const back = { ...removed, 'node_modules/p': { version: '1.0.2', dependencies: { c: '1.0.0' } }, 'node_modules/c': { version: '1.0.0' } };

    expect(check(back, { held: ['c'] }, removed).status).toBe(0);
    const run = check(back, { held: ['c'] });
    expect(run.status).toBe(1);
    expect(run.stderr).toContain('c 1.0.1 → 1.0.0');
  });

  it('passes a lockfile that kept every held pin', () => {
    expect(check(HELD, { held: ['c'] }).status).toBe(0);
  });

  it('fails a lockfile with no packages map rather than reading it as an empty tree', () => {
    const run = check(JSON.stringify({ lockfileVersion: 1, dependencies: {} }), { held: ['c'] });

    expect(run.status).toBe(1);
    expect(run.stderr).toContain('has no packages map');
  });

  it('fails when the pins report lacks the held list', () => {
    const run = check(HELD, {});

    expect(run.status).toBe(1);
    expect(run.stderr).toContain('lists no held names');
  });

  it.each([
    ['a check missing its pins report', ['--check', 'before.json']],
    ['a mistyped check', ['--chek', 'before.json', 'pins.json']],
  ])('refuses %s without regenerating anything', (_case, args) => {
    commitLock({ semver: '7.7.1' }, 10);

    const run = runCli({ args });

    expect(run.status).toBe(1);
    expect(run.stderr).toContain('usage');
    expect(npmCalls()).toEqual([]);
  });
});

describe.skipIf(process.platform === 'win32')('refresh-transitive-pins CLI with the real npm', () => {
  let server: Server;
  let registry = '';

  beforeEach(async () => {
    server = createServer(serveRelease).listen(0, '127.0.0.1');
    await once(server, 'listening');
    registry = `http://127.0.0.1:${String((server.address() as AddressInfo).port)}/`;
  });

  afterEach(async () => {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  });

  it('holds a pin locked inside the window, defers the parent that pins it lower and exempts the fork', async () => {
    const manifest = { name: 'root', version: '1.0.0', dependencies: { p: '^1.0.0', s: '^1.0.0', [FORK]: '^1.0.0' } };
    writeFileSync(join(repo, 'package.json'), JSON.stringify(manifest));
    await runWithRegistry('npm', ['install', '--package-lock-only', '--ignore-scripts', `--before=${isoDaysAgo(8)}`], registry);
    const aged = commitText(readFileSync(join(repo, 'package-lock.json'), 'utf8'), 10);
    await runWithRegistry('npm', ['update', 'c', '--package-lock-only', '--ignore-scripts'], registry);
    commitText(readFileSync(join(repo, 'package-lock.json'), 'utf8'), 1);

    const stdout = await runWithRegistry(process.execPath, [CLI], registry);

    expect(JSON.parse(stdout)).toEqual({ aged, named: 2, held: ['c'], deferred: ['p'] });
    expect(lockedVersions()).toEqual({ c: '1.0.1', p: '1.0.0', s: '1.0.1', [FORK]: '1.0.1' });
  }, 120_000);
});
