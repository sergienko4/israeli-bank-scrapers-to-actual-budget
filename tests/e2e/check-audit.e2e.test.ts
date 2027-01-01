/**
 * E2E tests for the audit gate's exit-code contract.
 *
 * Drives the real `config/check-audit.mjs` as a child process the way
 * `npm run audit` and the workflows run it. npm itself is replaced through
 * `npm_execpath` (the hook `config/audit-report.mjs` uses to find the CLI) by a
 * stub that replays canned reports, so the suite is offline and deterministic.
 *
 * The contract matters because the lockfile refresh acts only on exit 1: a
 * registry outage (exit 2) must never look like a finding, and a finding must
 * never look like an outage. With `--base`, exit 1 also has to mean that the
 * change itself brought the advisory in (ADR-0006).
 */

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';

import { ACCEPTED_ADVISORIES } from '../../config/audit-policy.mjs';
import { autoExtendingEntries, pastExpiryMs, writeFrozenClock } from '../helpers/autoExtendClock.js';

const CLI = fileURLToPath(new URL('../../config/check-audit.mjs', import.meta.url));

/**
 * The npm stand-in: prints the report the audited folder holds, records the
 * flags it saw, and exits the way npm does (1 when anything is vulnerable).
 *
 * It reads from its own working directory, as npm does, so a base audit that
 * ran in the wrong folder would replay the wrong tree's report.
 */
const FAKE_NPM = `
const { appendFileSync, readFileSync } = require('node:fs');
const args = process.argv.slice(2);
appendFileSync(process.env.FAKE_NPM_LOG, args.join(' ') + '\\n');
const text = readFileSync(args.includes('--omit=dev') ? 'npm-prod.json' : 'npm-full.json', 'utf8');
process.stdout.write(text);
const report = JSON.parse(text);
process.exit(report.error || Object.keys(report.vulnerabilities ?? {}).length > 0 ? 1 : 0);
`;

const VULNERABLE = {
  re2js: {
    via: [
      {
        name: 're2js',
        url: 'https://github.com/advisories/GHSA-gg6h-894w-4m9c',
        severity: 'high',
        title: 'Quadratic-time denial of service',
        range: '>=2.2.0 <2.8.7',
      },
    ],
  },
};

/** A second finding, for trees that carry two. */
const ALSO_VULNERABLE = {
  glob: {
    via: [
      {
        name: 'glob',
        url: 'https://github.com/advisories/GHSA-ph72-6qx5-m2gq',
        severity: 'moderate',
        title: 'Pattern matching ignores a child-match filter',
        range: '>=10.4.0 <=15.0.4',
      },
    ],
  },
};

/** A glob advisory npm gives no URL for, on the 10.x line only. */
const GLOB_10 = { name: 'glob', source: 101, severity: 'high', title: 'Advisory 101', range: '>=10.4.0 <11.0.0' };

/** Another one, on versions the first does not touch, so a tree can ship either alone. */
const GLOB_14 = { name: 'glob', source: 102, severity: 'high', title: 'Advisory 102', range: '>=14.0.0 <15.0.5' };

/**
 * Builds a report of glob advisories.
 *
 * @param via The findings, as npm lists them.
 * @returns The report.
 */
function globReport(...via: object[]): object {
  return { vulnerabilities: { glob: { via } } };
}

/** Everything one gate run produced. */
interface IGateRun {
  status: number | null;
  stdout: string;
  stderr: string;
  npmCalls: string[];
  /** What the run wrote to its step outputs. */
  outputs: string;
}

/** One dependency tree: what npm reports about it, and its lockfile. */
interface ITree {
  /** The report the full audit prints. */
  full: object;
  /** The report the `--omit=dev` audit prints. */
  production: object;
  /** The `package-lock.json` the gate reads; omitted means no lockfile. */
  lock?: object | undefined;
}

/** How one gate run departs from the defaults. */
interface IGateOptions {
  /** The `package-lock.json` the gate reads; omitted means no lockfile. */
  lock?: object;
  /** Extra `node` arguments placed before the CLI, such as a clock preload. */
  nodeArgs?: string[];
  /** The tree passed as `--base`; omitted runs the gate without one. */
  base?: ITree;
  /** Arguments passed to the gate verbatim, in place of `base`. */
  args?: string[];
}

let root: string;
let runCount = 0;

/**
 * Writes one tree's folder: the reports npm replays there and its lockfile.
 *
 * Each tree gets its own folder, so a lockfile written for one case never
 * leaks into another. Without a lockfile the gate sees no locked packages.
 *
 * @param name The folder's name.
 * @param tree What the folder holds.
 * @returns The folder's path.
 */
function writeTree(name: string, tree: ITree): string {
  const dir = join(root, name);
  mkdirSync(dir);
  writeFileSync(join(dir, 'npm-full.json'), JSON.stringify(tree.full));
  writeFileSync(join(dir, 'npm-prod.json'), JSON.stringify(tree.production));
  if (tree.lock !== undefined) writeFileSync(join(dir, 'package-lock.json'), JSON.stringify(tree.lock));
  return dir;
}

/**
 * Runs the gate against canned full and production reports.
 *
 * @param full The report the full audit prints.
 * @param production The report the `--omit=dev` audit prints.
 * @param options The lockfile, base tree and extra arguments for this run.
 * @returns The exit status, both streams, the npm arguments seen and the step outputs.
 */
function runGate(full: object, production: object, options: IGateOptions = {}): IGateRun {
  const id = ++runCount;
  const cwd = writeTree(`run-${id}`, { full, production, lock: options.lock });
  const gateArgs = options.base ? ['--base', writeTree(`base-${id}`, options.base)] : options.args ?? [];
  const paths = { log: join(root, `npm-${id}.log`), outputs: join(root, `outputs-${id}`) };
  writeFileSync(paths.log, '');
  writeFileSync(paths.outputs, '');
  const env = { ...process.env, npm_execpath: join(root, 'fake-npm.cjs'), FAKE_NPM_LOG: paths.log, GITHUB_OUTPUT: paths.outputs };
  const res = spawnSync(process.execPath, [...(options.nodeArgs ?? []), CLI, ...gateArgs], { cwd, env, encoding: 'utf8', timeout: 30_000 });
  if (res.error) throw res.error;
  const npmCalls = readFileSync(paths.log, 'utf8').split('\n').filter(Boolean);
  return { status: res.status, stdout: res.stdout, stderr: res.stderr, npmCalls, outputs: readFileSync(paths.outputs, 'utf8') };
}

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), 'check-audit-e2e-'));
  writeFileSync(join(root, 'fake-npm.cjs'), FAKE_NPM);
});

afterAll(() => {
  rmSync(root, { recursive: true, force: true });
});

describe('check-audit exit codes', () => {
  it('exits 0 on a clean tree, auditing the lockfile only', () => {
    const run = runGate({ vulnerabilities: {} }, { vulnerabilities: {} });

    expect(run.status).toBe(0);
    expect(run.stdout).toContain('✅ No unaddressed advisories at or above "moderate"');
    expect(run.npmCalls).toEqual(['audit --json --package-lock-only', 'audit --json --package-lock-only --include=prod --omit=dev']);
  });

  it('exits 1 on an unaccepted advisory and names it', () => {
    const run = runGate({ vulnerabilities: VULNERABLE }, { vulnerabilities: {} });

    expect(run.status).toBe(1);
    expect(run.stderr).toContain('GHSA-gg6h-894w-4m9c re2js (high) — no accepted-advisory entry');
    expect(run.outputs).toBe('');
  });

  it('exits 2 when npm reports an error object instead of findings', () => {
    const run = runGate({ error: { code: 'EAI_AGAIN', summary: 'registry unreachable' } }, { vulnerabilities: {} });

    expect(run.status).toBe(2);
    expect(run.stderr).toContain('npm audit could not produce a report');
    expect(run.stdout).not.toContain('✅');
  });

  it('exits 2 when npm reports an advisory without an identifier', () => {
    const run = runGate({ vulnerabilities: { glob: { via: [{ name: 'glob', severity: 'low' }] } } }, { vulnerabilities: {} });

    expect(run.status).toBe(2);
    expect(run.stderr).toContain('npm audit reported an advisory for glob without an identifier');
    expect(run.stdout).not.toContain('✅');
  });
});

describe('check-audit --base', () => {
  const clean = { vulnerabilities: {} };
  const red = { vulnerabilities: VULNERABLE };
  const inheritedRe2js = '::warning::GHSA-gg6h-894w-4m9c (re2js) was open before this change, so it does not block it';

  it('warns and exits 0 on an advisory the base already carries', () => {
    const run = runGate(red, clean, { base: { full: red, production: clean } });

    expect(run.status).toBe(0);
    expect(run.stdout).toContain(inheritedRe2js);
    expect(run.stdout).toContain('✅ This change adds no advisory at or above "moderate"');
    expect(run.stderr).toBe('');
    expect(run.outputs).toBe('audit_clean=false\n');
  });

  it('exits 1 on an advisory the base does not carry', () => {
    const run = runGate(red, clean, { base: { full: clean, production: clean } });

    expect(run.status).toBe(1);
    expect(run.stderr).toContain('GHSA-gg6h-894w-4m9c re2js (high) — no accepted-advisory entry');
    expect(run.stdout).not.toContain('was open before this change');
    expect(run.outputs).toBe('audit_clean=false\n');
  });

  it('blocks on the added advisory alone when the base carries the other one', () => {
    const both = { vulnerabilities: { ...VULNERABLE, ...ALSO_VULNERABLE } };
    const run = runGate(both, clean, { base: { full: red, production: clean } });

    expect(run.status).toBe(1);
    expect(run.stdout).toContain(inheritedRe2js);
    expect(run.stderr).toContain('❌ 1 unaddressed advisory(ies)');
    expect(run.stderr).toContain('GHSA-ph72-6qx5-m2gq glob (moderate)');
    expect(run.stderr).not.toContain('re2js');
  });

  it('tells an added advisory from an inherited one by npm\'s own id when neither has a URL', () => {
    const run = runGate(globReport(GLOB_10, GLOB_14), clean, { base: { full: globReport(GLOB_10), production: clean } });

    expect(run.status).toBe(1);
    expect(run.stdout).toContain('::warning::npm-101 (glob) was open before this change');
    expect(run.stderr).toContain('❌ 1 unaddressed advisory(ies)');
    expect(run.stderr).toContain('npm-102 glob (high)');
  });

  it('exits 1 when a development-only advisory starts to reach production', () => {
    const run = runGate(red, red, { base: { full: red, production: clean } });

    expect(run.status).toBe(1);
    expect(run.stderr).toContain('GHSA-gg6h-894w-4m9c re2js (high)');
  });

  // The base ships one affected copy of the package already, which must not
  // hide that the change starts to ship another copy's advisory too.
  it('exits 1 when an advisory reaches production beside another one of the same package', () => {
    const both = globReport(GLOB_10, GLOB_14);
    const run = runGate(both, both, { base: { full: both, production: globReport(GLOB_14) } });

    expect(run.status).toBe(1);
    expect(run.stdout).toContain('::warning::npm-102 (glob) was open before this change');
    expect(run.stderr).toContain('❌ 1 unaddressed advisory(ies)');
    expect(run.stderr).toContain('npm-101 glob (high)');
  });

  // One report names the advisory by its URL, the other by npm's own id. Read
  // as two advisories, the one that reaches production would look unshipped.
  it('exits 2 when npm names an advisory differently for the production tree', () => {
    const named = globReport({ ...GLOB_14, url: 'https://github.com/advisories/GHSA-ph72-6qx5-m2gq' });
    const run = runGate(named, globReport(GLOB_14), { base: { full: named, production: clean } });

    expect(run.status).toBe(2);
    expect(run.stderr).toContain('npm audit reported npm-102 (glob) for the production tree but not for the whole tree');
    expect(run.stdout).not.toContain('✅');
    expect(run.outputs).toBe('');
  });

  it('exits 2, not 1, when npm names an advisory differently for the base\'s production tree', () => {
    const named = globReport({ ...GLOB_14, url: 'https://github.com/advisories/GHSA-ph72-6qx5-m2gq' });
    const run = runGate(named, named, { base: { full: named, production: globReport(GLOB_14) } });

    expect(run.status).toBe(2);
    expect(run.stderr).toContain('npm audit could not produce a report for the base: npm audit reported npm-102 (glob)');
  });

  it('refuses an empty --base before auditing anything', () => {
    const run = runGate(clean, clean, { args: ['--base', ''] });

    expect(run.status).toBe(1);
    expect(run.stderr).toContain("Option '--base <dir>' needs a folder");
    expect(run.npmCalls).toEqual([]);
  });

  it('never audits the base of a tree that is clean itself', () => {
    const run = runGate(clean, clean, { base: { full: red, production: red } });

    expect(run.status).toBe(0);
    expect(run.npmCalls).toHaveLength(2);
    expect(run.outputs).toBe('audit_clean=true\n');
  });

  it('exits 2 when npm cannot report on the base', () => {
    const outage = { error: { code: 'EAI_AGAIN', summary: 'registry unreachable' } };
    const run = runGate(red, clean, { base: { full: outage, production: clean } });

    expect(run.status).toBe(2);
    expect(run.stderr).toContain('npm audit could not produce a report for the base');
    expect(run.stdout).not.toContain('✅');
  });
});

describe('check-audit warnings', () => {
  it('flags every acceptance a clean tree no longer needs, and still exits 0', () => {
    const run = runGate({ vulnerabilities: {} }, { vulnerabilities: {} });
    const unusedLines = run.stdout.split(/\r?\n/).filter(line => line.includes('is no longer reported by npm audit'));

    expect(run.status).toBe(0);
    expect(unusedLines).toEqual(ACCEPTED_ADVISORIES.map(
      entry => `::warning::${entry.ghsa} (${entry.package}) is no longer reported by npm audit; `
        + 'remove its entry from config/audit-policy.mjs.',
    ));
  });
});

describe.each(autoExtendingEntries())("check-audit past the $ghsa acceptance's expiry", entry => {
  // The clock is frozen inside the gate's process, a day and a half past the
  // shipped entry's expiry, so these cases run the date the gate will
  // actually face rather than today's. The suite is built from a table, so
  // a tree that ships no auto-extending entry registers none instead of
  // failing the whole file.
  const { ghsa, package: pkg, expires } = entry;
  const { fixedIn } = entry.autoExtend;
  const full = {
    vulnerabilities: {
      [pkg]: { via: [{ name: pkg, url: `https://github.com/advisories/${ghsa}`, severity: 'moderate', title: 'Expired acceptance', range: `<${fixedIn}` }] },
    },
  };
  const holderLock = {
    lockfileVersion: 3,
    packages: {
      '': {},
      [`node_modules/holds-${pkg}`]: { version: '1.0.0', dev: true, dependencies: { [pkg]: `<${fixedIn}` } },
      // The copy the holder resolves to. Without an installed copy below the
      // fix, the holder blocks nothing.
      [`node_modules/${pkg}`]: { version: '0.0.0', dev: true },
    },
  };
  let pastExpiry: string[];

  beforeAll(() => {
    pastExpiry = writeFrozenClock(root, pastExpiryMs(expires));
  });

  it('accepts the advisory and warns while a locked package still blocks the fix', () => {
    const run = runGate(full, { vulnerabilities: {} }, { lock: holderLock, nodeArgs: pastExpiry });

    expect(run.status).toBe(0);
    expect(run.stdout).toContain(`Accepted ${ghsa} (${pkg}, moderate) past ${expires} (auto-extended)`);
    expect(run.stdout).toContain(
      `::warning::${ghsa} (${pkg}) acceptance expired on ${expires}; auto-extended while holds-${pkg}@1.0.0 cannot take ${pkg} ${fixedIn}.`,
    );
    // The advisory is still reported, so the acceptance is in use. Warning that
    // it is gone would send someone to delete the entry that keeps the gate green.
    expect(run.stdout).not.toContain(`::warning::${ghsa} (${pkg}) is no longer reported by npm audit`);
  });

  it('exits 1 once no locked package blocks the fix', () => {
    const run = runGate(full, { vulnerabilities: {} }, { nodeArgs: pastExpiry });

    expect(run.status).toBe(1);
    expect(run.stderr).toContain(
      `${ghsa} ${pkg} (moderate) — exception expired on ${expires}; it auto-extends only while a locked package blocks ${pkg} ${fixedIn}, and none does`,
    );
  });

  it('exits 1 when the change itself removes the last package blocking the fix', () => {
    const base = { full, production: { vulnerabilities: {} }, lock: holderLock };
    const run = runGate(full, { vulnerabilities: {} }, { nodeArgs: pastExpiry, base });

    expect(run.status).toBe(1);
    expect(run.stderr).toContain(`${ghsa} ${pkg} (moderate) — exception expired on ${expires}`);
  });

  it('warns and exits 0 when the acceptance had already lapsed on the base', () => {
    const base = { full, production: { vulnerabilities: {} } };
    const run = runGate(full, { vulnerabilities: {} }, { nodeArgs: pastExpiry, base });

    expect(run.status).toBe(0);
    expect(run.stdout).toContain(`::warning::${ghsa} (${pkg}) was open before this change`);
  });
});
