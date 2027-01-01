/**
 * E2E tests for the lockfile refresh summary CLI.
 *
 * Drives the real `scripts/summarize-refresh.mjs` as a child process the way
 * `.github/workflows/lockfile-refresh.yml` runs it: two lockfile paths in,
 * one JSON object on stdout. The unit suite `tests/refresh-lockfile-logic.test.ts`
 * covers the policy in isolation; this suite proves the CLI hands that policy
 * the right inputs and publishes every field the workflow reads — above all
 * `majorBumps`, whose count decides whether a refresh may auto-merge.
 */

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';

const CLI = fileURLToPath(new URL('../../scripts/summarize-refresh.mjs', import.meta.url));
const MAJOR_SECTION = '## Major-version jumps';

/** Everything one CLI run produced. */
interface ICliRun {
  status: number | null;
  stdout: string;
  stderr: string;
}

let root: string;
let fileCount = 0;

/**
 * Writes a lockfile holding the given package entries to a fresh file.
 *
 * @param packages The `packages` map, keyed by install path.
 * @returns The path of the written lockfile.
 */
function writeLockfile(packages: Record<string, unknown>): string {
  const path = join(root, `package-lock-${++fileCount}.json`);
  writeFileSync(path, JSON.stringify({ name: 'root', lockfileVersion: 3, packages: { '': { name: 'root' }, ...packages } }));
  return path;
}

/**
 * Writes a JSON document to a fresh file.
 *
 * @param value The document.
 * @returns The path of the written file.
 */
function writeJson(value: unknown): string {
  const path = join(root, `result-${++fileCount}.json`);
  writeFileSync(path, JSON.stringify(value));
  return path;
}

/**
 * Runs the summary CLI.
 *
 * @param args The command-line arguments.
 * @returns The exit status and both streams.
 */
function runCli(args: string[]): ICliRun {
  const res = spawnSync(process.execPath, [CLI, ...args], { cwd: root, encoding: 'utf8', timeout: 30_000 });
  if (res.error) throw res.error;
  return { status: res.status, stdout: res.stdout, stderr: res.stderr };
}

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), 'summarize-refresh-e2e-'));
});

afterAll(() => {
  rmSync(root, { recursive: true, force: true });
});

describe('summarize-refresh CLI', () => {
  it('publishes a runtime major jump in majorBumps and the body', () => {
    const before = writeLockfile({
      'node_modules/sax': { version: '1.4.0' },
      'node_modules/vitest': { version: '3.0.0', dev: true },
    });
    const after = writeLockfile({
      'node_modules/sax': { version: '2.0.0' },
      'node_modules/vitest': { version: '3.0.1', dev: true },
    });

    const run = runCli([before, after]);

    expect(run.status).toBe(0);
    const summary = JSON.parse(run.stdout);
    expect(summary).toMatchObject({
      hasChanges: true,
      commitType: 'fix',
      title: 'fix(deps): refresh 1 runtime and 1 dev lockfile pins',
      majorBumps: [{ path: 'node_modules/sax', from: '1.4.0', to: '2.0.0' }],
    });
    expect(summary.body).toContain(`${MAJOR_SECTION} (1)`);
  });

  it('publishes an empty majorBumps list when every move stays inside its major', () => {
    const before = writeLockfile({ 'node_modules/vitest': { version: '3.0.0', dev: true } });
    const after = writeLockfile({ 'node_modules/vitest': { version: '3.2.4', dev: true } });

    const run = runCli([before, after]);

    expect(run.status).toBe(0);
    const summary = JSON.parse(run.stdout);
    expect(summary).toMatchObject({ hasChanges: true, commitType: 'chore', majorBumps: [] });
    expect(summary.body).not.toContain(MAJOR_SECTION);
  });

  it('reports no change for identical lockfiles', () => {
    const lockfile = writeLockfile({ 'node_modules/sax': { version: '1.4.0' } });

    const run = runCli([lockfile, lockfile]);

    expect(run.status).toBe(0);
    expect(JSON.parse(run.stdout)).toMatchObject({ hasChanges: false, majorBumps: [] });
  });

  it('explains an audit fix younger than the release-age window only when --ungated-fix is given', () => {
    const before = writeLockfile({ 'node_modules/sax': { version: '1.4.0' } });
    const after = writeLockfile({ 'node_modules/sax': { version: '1.4.1' } });
    const heading = '## Audit fix younger than the release-age window';

    const flagged = runCli([before, after, '--ungated-fix']);
    const plain = runCli([before, after]);

    expect(flagged.status).toBe(0);
    expect(JSON.parse(flagged.stdout).body).toContain(heading);
    expect(JSON.parse(plain.stdout).body).not.toContain(heading);
  });

  it('explains a held pin an override floor moved back only when --held-moved is given', () => {
    const before = writeLockfile({ 'node_modules/sax': { version: '1.4.0' } });
    const after = writeLockfile({ 'node_modules/sax': { version: '1.4.1' } });
    const heading = '## Held pin moved back by an override floor';

    const flagged = runCli([before, after, '--held-moved']);
    const plain = runCli([before, after]);

    expect(flagged.status).toBe(0);
    expect(JSON.parse(flagged.stdout).body).toContain(heading);
    expect(JSON.parse(plain.stdout).body).not.toContain(heading);
  });

  it('fails without output when a lockfile cannot be read', () => {
    const before = writeLockfile({ 'node_modules/sax': { version: '1.4.0' } });

    const run = runCli([before, join(root, 'missing.json')]);

    expect(run.status).toBe(1);
    expect(run.stdout).toBe('');
    expect(run.stderr).toContain('Unable to read');
  });

  it('turns a floor plan and a prune result into a fix(deps) override refresh', () => {
    const lockfile = writeLockfile({ 'node_modules/re2js': { version: '2.9.0' } });
    const plan = writeJson({
      floors: [{ package: 're2js', floor: '^2.8.7', from: null, ghsas: ['GHSA-gg6h-894w-4m9c'], kind: 'in-line', excludeFromAge: false }],
      rejections: [],
      requiresReview: false,
    });
    const pruned = writeJson({ pruned: ['uuid'], kept: [] });

    const run = runCli([lockfile, lockfile, '--floors', plan, '--prune', pruned]);

    expect(run.status).toBe(0);
    const summary = JSON.parse(run.stdout);
    expect(summary).toMatchObject({
      hasChanges: true,
      commitType: 'fix',
      overridesChanged: true,
      title: 'fix(deps): raise override floors for GHSA-gg6h-894w-4m9c and drop 1 redundant override',
    });
    expect(summary.body).toContain('## Override floors (1)');
    expect(summary.body).toContain('## Redundant overrides dropped (1)');
  });

  it('names the dependent when a floor is refused for breaking its range', () => {
    const lockfile = writeLockfile({ 'node_modules/minimatch': { version: '11.0.10' } });
    const plan = writeJson({
      floors: [],
      rejections: [{
        package: 'minimatch',
        ghsas: ['GHSA-x'],
        reason: 'dependent-excludes-floor',
        detail: 'typedoc@0.28.20 declares ^10.2.5 but resolves minimatch@11.0.10',
      }],
      requiresReview: false,
    });

    const run = runCli([lockfile, lockfile, '--floors', plan]);

    expect(run.status).toBe(0);
    const summary = JSON.parse(run.stdout);
    expect(summary.body).toContain('## Unresolved advisories (1)');
    expect(summary.body).toContain(
      '- `minimatch`: dependent-excludes-floor — typedoc@0.28.20 declares ^10.2.5 but resolves minimatch@11.0.10 (GHSA-x)',
    );
  });

  it('fails without output when a floor plan lacks its lists', () => {
    const lockfile = writeLockfile({});

    const run = runCli([lockfile, lockfile, '--floors', writeJson({ floors: [] })]);

    expect(run.status).toBe(1);
    expect(run.stdout).toBe('');
    expect(run.stderr).toContain('lacks the rejections list');
  });

  it('turns a withdrawn-only refresh into a chore that names the pins', () => {
    const lockfile = writeLockfile({ 'node_modules/vitest': { version: '3.0.0', dev: true } });
    const orphans = writeJson({ dropped: ['unrs-resolver@1.12.2', 'fsevents@2.3.3'] });

    const run = runCli([lockfile, lockfile, '--orphans', orphans]);

    expect(run.status).toBe(0);
    const summary = JSON.parse(run.stdout);
    expect(summary).toMatchObject({
      hasChanges: true,
      commitType: 'chore',
      overridesChanged: false,
      title: 'chore(deps): withdraw 2 orphaned allowScripts approvals',
    });
    expect(summary.body).toContain('## allowScripts approvals withdrawn (2)');
    expect(summary.body).toContain('- `unrs-resolver@1.12.2`\n- `fsevents@2.3.3`');
    expect(summary.body).not.toContain('`package.json` is untouched.');
  });

  it('keeps the lockfile title and still lists the pins when the lockfile moved too', () => {
    const before = writeLockfile({ 'node_modules/sax': { version: '1.4.0' } });
    const after = writeLockfile({ 'node_modules/sax': { version: '1.4.1' } });

    const run = runCli([before, after, '--orphans', writeJson({ dropped: ['unrs-resolver@1.12.2'] })]);

    expect(run.status).toBe(0);
    const summary = JSON.parse(run.stdout);
    expect(summary).toMatchObject({ commitType: 'fix', title: 'fix(deps): refresh 1 runtime and 0 dev lockfile pins' });
    expect(summary.body).toContain('## allowScripts approvals withdrawn (1)');
  });

  it('treats an empty dropped list as no withdrawal', () => {
    const lockfile = writeLockfile({});

    const run = runCli([lockfile, lockfile, '--orphans', writeJson({ dropped: [] })]);

    expect(run.status).toBe(0);
    const summary = JSON.parse(run.stdout);
    expect(summary.hasChanges).toBe(false);
    expect(summary.body).not.toContain('approvals withdrawn');
  });

  it('fails without output when an orphans file lacks its list', () => {
    const lockfile = writeLockfile({});

    const run = runCli([lockfile, lockfile, '--orphans', writeJson({ names: ['a@1.0.0'] })]);

    expect(run.status).toBe(1);
    expect(run.stdout).toBe('');
    expect(run.stderr).toContain('lacks the dropped list');
  });

  it('fails without output when an orphans file is not JSON', () => {
    const lockfile = writeLockfile({});
    const broken = join(root, 'broken-orphans.json');
    writeFileSync(broken, '{"dropped": [');

    const run = runCli([lockfile, lockfile, '--orphans', broken]);

    expect(run.status).toBe(1);
    expect(run.stdout).toBe('');
    expect(run.stderr).toContain('is not valid JSON');
  });

  it('fails without output when a prune result is not JSON', () => {
    const lockfile = writeLockfile({});
    const broken = join(root, 'broken.json');
    writeFileSync(broken, '{"pruned": [');

    const run = runCli([lockfile, lockfile, '--prune', broken]);

    expect(run.status).toBe(1);
    expect(run.stdout).toBe('');
    expect(run.stderr).toContain('is not valid JSON');
  });

  it('fails without output when a lockfile records a version that is not a string', () => {
    const before = writeLockfile({ 'node_modules/c': { version: '2' } });
    const after = writeLockfile({ 'node_modules/c': { version: 2 } });

    const run = runCli([before, after]);

    expect(run.status).toBe(1);
    expect(run.stdout).toBe('');
    expect(run.stderr).toContain('records a version that is not a string at "node_modules/c"');
  });

  it('fails without output on an unknown flag', () => {
    const lockfile = writeLockfile({});

    const run = runCli([lockfile, lockfile, '--plan', lockfile]);

    expect(run.status).toBe(1);
    expect(run.stdout).toBe('');
    expect(run.stderr).toContain('Usage:');
  });

  it('fails without output when a lockfile path is missing', () => {
    const run = runCli([writeLockfile({})]);

    expect(run.status).toBe(1);
    expect(run.stdout).toBe('');
    expect(run.stderr).toContain('Usage:');
  });
});
