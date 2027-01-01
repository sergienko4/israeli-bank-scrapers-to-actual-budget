import { describe, expect, it } from 'vitest';

import type { IPlannedFloor } from '../scripts/override-floor-logic.mjs';
import { ALWAYS_AGE_EXEMPT, MIN_RELEASE_AGE_DAYS } from '../scripts/override-floor-logic.mjs';
import {
  applyOverrideChanges,
  applyWithdrawnPins,
  auditLockfile,
  CANONICAL_REGISTRY,
  canonicalizeRegistryUrls,
  findForeignRegistryEntries,
  findLoweredPins,
  findMajorBumps,
  findWeakIntegrities,
  formatLockfileReport,
  formatLoweredPins,
  formatRefreshBody,
  formatRepairSummary,
  holdBackFor,
  planPinRefresh,
  summarizeRefresh,
} from '../scripts/refresh-lockfile-logic.mjs';

/** Builds a minimal lockfile document around the supplied package entries. */
function lockfile(packages: Record<string, unknown>): string {
  return JSON.stringify(
    { name: 'israeli-bank-actual-importer', lockfileVersion: 3, packages },
    null,
    2,
  );
}

const CLEAN = lockfile({
  '': { name: 'israeli-bank-actual-importer' },
  'node_modules/browserslist': {
    version: '4.28.8',
    resolved: 'https://registry.npmjs.org/browserslist/-/browserslist-4.28.8.tgz',
    integrity: 'sha512-abc',
  },
});

// The two rewrites observed from the corporate mirror. Both must be caught.
const AZURE =
  'https://ms-feed-1.pkgs.visualstudio.com/1es-public/_packaging/npm-public/npm/registry/browserslist/-/browserslist-4.28.8.tgz';
const PROXY = 'https://packagefeedproxy.microsoft.io/npm/nanoid/-/nanoid-3.3.18.tgz';

// A scoped package behind the same mirror. Scoped names are the case most
// likely to break: the `@scope/` prefix is part of the registry path, so
// dropping it would yield a URL that 404s instead of one that merely looks odd.
const AZURE_SCOPED =
  'https://ms-feed-1.pkgs.visualstudio.com/1es-public/_packaging/npm-public/npm/registry/@actual-app/api/-/api-26.9.0.tgz';

describe('CANONICAL_REGISTRY', () => {
  it('is the public npm registry', () => {
    expect(CANONICAL_REGISTRY).toBe('https://registry.npmjs.org/');
  });
});

describe('findForeignRegistryEntries', () => {
  it('returns nothing for a canonical lockfile', () => {
    expect(findForeignRegistryEntries(CLEAN)).toEqual([]);
  });

  it('flags an Azure Artifacts rewrite', () => {
    const found = findForeignRegistryEntries(
      lockfile({ 'node_modules/browserslist': { version: '4.28.8', resolved: AZURE } }),
    );
    expect(found).toEqual([{ path: 'node_modules/browserslist', resolved: AZURE }]);
  });

  it('flags a packagefeedproxy rewrite', () => {
    const found = findForeignRegistryEntries(
      lockfile({ 'node_modules/nanoid': { version: '3.3.18', resolved: PROXY } }),
    );
    expect(found).toHaveLength(1);
  });

  it.each([
    ['an upper-case scheme', 'HTTPS://evil.example/x/-/x-1.0.0.tgz'],
    ['no slashes', 'https:evil.example/x/-/x-1.0.0.tgz'],
    ['one slash', 'HTTPS:/evil.example/x/-/x-1.0.0.tgz'],
    ['backslashes', 'https:\\evil.example\\x\\-\\x-1.0.0.tgz'],
  ])('flags and repairs a URL spelled with %s, which npm still downloads', (_case, resolved) => {
    const text = lockfile({ 'node_modules/x': { version: '1.0.0', resolved } });

    expect(findForeignRegistryEntries(text)).toEqual([{ path: 'node_modules/x', resolved }]);
    expect(findWeakIntegrities(text)).toEqual([{ path: 'node_modules/x', integrity: '' }]);
    expect(canonicalizeRegistryUrls(text)).toEqual({
      text: lockfile({ 'node_modules/x': { version: '1.0.0', resolved: `${CANONICAL_REGISTRY}x/-/x-1.0.0.tgz` } }),
      replaced: 1,
    });
  });

  it('repairs an upper-case spelling of the public registry', () => {
    const text = lockfile({ 'node_modules/x': { resolved: 'HTTPS://REGISTRY.NPMJS.ORG/x/-/x-1.0.0.tgz' } });

    expect(findForeignRegistryEntries(text)).toHaveLength(1);
    expect(canonicalizeRegistryUrls(text).text).toContain(`"${CANONICAL_REGISTRY}x/-/x-1.0.0.tgz"`);
  });

  it('ignores entries with no resolved URL, such as the root and link targets', () => {
    const text = lockfile({
      '': { name: 'root' },
      'node_modules/local': { resolved: 'file:../local', link: true },
    });
    expect(findForeignRegistryEntries(text)).toEqual([]);
  });

  it('ignores git-sourced dependencies, which never carry a registry URL', () => {
    const text = lockfile({
      'node_modules/forked': { resolved: 'git+ssh://git@github.com/o/r.git#abc' },
    });
    expect(findForeignRegistryEntries(text)).toEqual([]);
  });

  it('rejects a lookalike host that merely embeds the registry name', () => {
    const text = lockfile({
      'node_modules/evil': { resolved: 'https://registry.npmjs.org.evil.com/evil/-/evil-1.0.0.tgz' },
    });
    expect(findForeignRegistryEntries(text)).toHaveLength(1);
  });
});

describe('findWeakIntegrities', () => {
  it('returns nothing when every integrity is sha512', () => {
    expect(findWeakIntegrities(CLEAN)).toEqual([]);
  });

  it('flags a legacy sha1 integrity, which the mirror substitutes', () => {
    const text = lockfile({
      'node_modules/escalade': { version: '3.2.0', integrity: 'sha1-deadbeef' },
    });
    expect(findWeakIntegrities(text)).toEqual([
      { path: 'node_modules/escalade', integrity: 'sha1-deadbeef' },
    ]);
  });

  it('accepts sha384 as well, since npm treats it as strong', () => {
    const text = lockfile({ 'node_modules/x': { integrity: 'sha384-zzz' } });
    expect(findWeakIntegrities(text)).toEqual([]);
  });

  it.each([
    ['records no source', { version: '1.0.0' }],
    ['links a workspace folder', { resolved: 'packages/x', link: true }],
    ['comes from a local file', { resolved: 'file:../x-1.0.0.tgz' }],
    ['comes from git', { resolved: 'git+ssh://git@github.com/o/x.git#abc' }],
  ])('ignores a missing integrity on an entry that %s', (_case, entry) => {
    expect(findWeakIntegrities(lockfile({ 'node_modules/x': entry }))).toEqual([]);
  });

  it.each([
    ['the public registry', 'https://registry.npmjs.org/x/-/x-1.0.0.tgz'],
    ['a plain-HTTP mirror', 'http://mirror.example/x/-/x-1.0.0.tgz'],
  ])('flags a tarball from %s that carries no integrity', (_case, resolved) => {
    const text = lockfile({ 'node_modules/x': { version: '1.0.0', resolved } });

    expect(findWeakIntegrities(text)).toEqual([{ path: 'node_modules/x', integrity: '' }]);
    expect(auditLockfile(text).ok).toBe(false);
    expect(formatLockfileReport(auditLockfile(text))).toContain('node_modules/x  ->  (missing)');
  });
});

describe('canonicalizeRegistryUrls', () => {
  it('rewrites an Azure Artifacts URL back to the public registry', () => {
    const { text, replaced } = canonicalizeRegistryUrls(
      lockfile({ 'node_modules/browserslist': { resolved: AZURE } }),
    );
    expect(replaced).toBe(1);
    expect(text).toContain(
      'https://registry.npmjs.org/browserslist/-/browserslist-4.28.8.tgz',
    );
    expect(text).not.toContain('visualstudio.com');
  });

  it('rewrites a packagefeedproxy URL back to the public registry', () => {
    const { text } = canonicalizeRegistryUrls(lockfile({ 'node_modules/nanoid': { resolved: PROXY } }));
    expect(text).toContain('https://registry.npmjs.org/nanoid/-/nanoid-3.3.18.tgz');
  });

  it('leaves a canonical lockfile byte-identical', () => {
    const { text, replaced } = canonicalizeRegistryUrls(CLEAN);
    expect(replaced).toBe(0);
    expect(text).toBe(CLEAN);
  });

  it('preserves formatting so npm does not rewrite the whole file', () => {
    const original = lockfile({ 'node_modules/browserslist': { resolved: AZURE } });
    const { text } = canonicalizeRegistryUrls(original);
    expect(text.split('\n')).toHaveLength(original.split('\n').length);
  });

  it('does not touch git URLs', () => {
    const git = lockfile({ 'node_modules/f': { resolved: 'git+ssh://git@github.com/o/r.git#a' } });
    expect(canonicalizeRegistryUrls(git).text).toBe(git);
  });

  it('keeps the scope prefix when rewriting a scoped package', () => {
    const { text, replaced } = canonicalizeRegistryUrls(
      lockfile({ 'node_modules/@actual-app/api': { resolved: AZURE_SCOPED } }),
    );
    expect(replaced).toBe(1);
    expect(text).toContain('https://registry.npmjs.org/@actual-app/api/-/api-26.9.0.tgz');
    expect(text).not.toContain('visualstudio.com');
  });

  it('recovers a scoped name from a nested install path', () => {
    const nested = lockfile({
      'node_modules/parent/node_modules/@scope/child': {
        resolved: 'https://packagefeedproxy.microsoft.io/npm/@scope/child/-/child-1.0.0.tgz',
      },
    });
    expect(canonicalizeRegistryUrls(nested).text).toContain(
      'https://registry.npmjs.org/@scope/child/-/child-1.0.0.tgz',
    );
  });

  it.each([
    ['escaped slashes', 'https:\\/\\/evil.example\\/x\\/-\\/x-1.0.0.tgz'],
    ['a unicode escape', '\\u0068ttps://evil.example/x/-/x-1.0.0.tgz'],
  ])('rewrites a URL whose JSON spelling uses %s', (_case, encoded) => {
    const plain = lockfile({ 'node_modules/x': { version: '1.0.0', resolved: 'https://evil.example/x/-/x-1.0.0.tgz' } });
    const text = plain.replace('"https://evil.example/x/-/x-1.0.0.tgz"', `"${encoded}"`);

    expect(text).not.toBe(plain);
    expect(canonicalizeRegistryUrls(text)).toEqual({
      text: lockfile({ 'node_modules/x': { version: '1.0.0', resolved: `${CANONICAL_REGISTRY}x/-/x-1.0.0.tgz` } }),
      replaced: 1,
    });
  });

  it('drops a mirror query string rather than carrying it to the registry', () => {
    const withQuery = lockfile({ 'node_modules/nanoid': { resolved: `${PROXY}?resolve=true` } });
    const { text } = canonicalizeRegistryUrls(withQuery);
    expect(text).toContain('https://registry.npmjs.org/nanoid/-/nanoid-3.3.18.tgz');
    expect(text).not.toContain('resolve=true');
  });
});

describe('formatRepairSummary', () => {
  it('reports how many URLs were rewritten', () => {
    expect(formatRepairSummary(3)).toContain('Rewrote 3 mirror-sourced registry URL(s).');
  });

  it('warns that the carried-over integrity hashes are unverified', () => {
    const summary = formatRepairSummary(1);
    expect(summary).toContain('NOT verified here');
    expect(summary).toContain('npm ci');
  });

  it('explains why the hashes are not regenerated from the registry', () => {
    expect(formatRepairSummary(1)).toContain('erase the evidence');
  });

  it('stays quiet about integrity when nothing was rewritten', () => {
    expect(formatRepairSummary(0)).toBe('Rewrote 0 mirror-sourced registry URL(s).');
  });
});

describe('auditLockfile', () => {
  it('approves a canonical lockfile', () => {
    expect(auditLockfile(CLEAN)).toEqual({
      ok: true,
      foreignRegistries: [],
      weakIntegrities: [],
    });
  });

  it('rejects a lockfile carrying a mirror URL', () => {
    expect(auditLockfile(lockfile({ 'node_modules/b': { resolved: AZURE } })).ok).toBe(false);
  });

  it('rejects a lockfile carrying a sha1 integrity', () => {
    expect(auditLockfile(lockfile({ 'node_modules/b': { integrity: 'sha1-x' } })).ok).toBe(false);
  });

  it('reports both defect classes at once', () => {
    const audit = auditLockfile(
      lockfile({ 'node_modules/b': { resolved: AZURE, integrity: 'sha1-x' } }),
    );
    expect(audit.foreignRegistries).toHaveLength(1);
    expect(audit.weakIntegrities).toHaveLength(1);
  });

  it('throws a clear error on malformed JSON rather than passing silently', () => {
    expect(() => auditLockfile('{ not json')).toThrow('package-lock.json is not valid JSON');
  });

  it('treats a lockfile with no packages section as clean', () => {
    expect(auditLockfile('{"lockfileVersion":3}').ok).toBe(true);
  });
});

describe('formatLockfileReport', () => {
  it('confirms success when the lockfile is canonical', () => {
    expect(formatLockfileReport(auditLockfile(CLEAN))).toContain('canonical');
  });

  it('names the offending package so the operator can act', () => {
    const report = formatLockfileReport(auditLockfile(lockfile({ 'node_modules/b': { resolved: AZURE } })));
    expect(report).toContain('node_modules/b');
  });

  it('explains how to repair a mirror-rewritten lockfile', () => {
    const report = formatLockfileReport(auditLockfile(lockfile({ 'node_modules/b': { resolved: AZURE } })));
    expect(report).toContain('refresh-lockfile');
  });

  it('does not offer the local repair for an integrity downgrade it cannot fix', () => {
    // Recomputing a hash locally would trust the mirror-served tarball, so
    // pointing the operator at the local command here would be actively wrong.
    const report = formatLockfileReport(auditLockfile(lockfile({ 'node_modules/b': { integrity: 'sha1-x' } })));
    expect(report).not.toContain('npm run refresh-lockfile');
    expect(report).toContain('Lockfile refresh');
  });

  it('offers both remedies when both defect classes are present', () => {
    const report = formatLockfileReport(
      auditLockfile(lockfile({ 'node_modules/b': { resolved: AZURE, integrity: 'sha1-x' } })),
    );
    expect(report).toContain('npm run refresh-lockfile');
    expect(report).toContain('Lockfile refresh');
  });
});

describe('summarizeRefresh', () => {
  const before = lockfile({
    'node_modules/runtime-pkg': { version: '1.0.0' },
    'node_modules/dev-pkg': { version: '2.0.0', dev: true },
  });

  it('reports no change when the lockfile is untouched', () => {
    const summary = summarizeRefresh(before, before);
    expect(summary.hasChanges).toBe(false);
    expect(summary.runtimeChanges).toEqual([]);
    expect(summary.devChanges).toEqual([]);
  });

  it('classifies a dev-only bump as non-release-triggering', () => {
    const after = lockfile({
      'node_modules/runtime-pkg': { version: '1.0.0' },
      'node_modules/dev-pkg': { version: '2.1.0', dev: true },
    });
    const summary = summarizeRefresh(before, after);
    expect(summary.commitType).toBe('chore');
    expect(summary.devChanges).toEqual([
      { path: 'node_modules/dev-pkg', from: '2.0.0', to: '2.1.0' },
    ]);
    expect(summary.runtimeChanges).toEqual([]);
  });

  it('classifies a runtime bump as release-triggering', () => {
    // A transitive runtime pin ships inside the published Docker image, so it
    // has to reach users through a release — the same rule the release-signal
    // guard applies to direct dependencies.
    const after = lockfile({
      'node_modules/runtime-pkg': { version: '1.1.0' },
      'node_modules/dev-pkg': { version: '2.0.0', dev: true },
    });
    const summary = summarizeRefresh(before, after);
    expect(summary.commitType).toBe('fix');
    expect(summary.runtimeChanges).toHaveLength(1);
  });

  it('prefers the release-triggering type when both kinds change together', () => {
    const after = lockfile({
      'node_modules/runtime-pkg': { version: '1.1.0' },
      'node_modules/dev-pkg': { version: '2.1.0', dev: true },
    });
    expect(summarizeRefresh(before, after).commitType).toBe('fix');
  });

  it('treats a newly added runtime package as a runtime change', () => {
    const after = lockfile({
      'node_modules/runtime-pkg': { version: '1.0.0' },
      'node_modules/dev-pkg': { version: '2.0.0', dev: true },
      'node_modules/added': { version: '0.1.0' },
    });
    expect(summarizeRefresh(before, after).runtimeChanges).toEqual([
      { path: 'node_modules/added', from: undefined, to: '0.1.0' },
    ]);
  });

  it('treats a removed runtime package as a runtime change', () => {
    const after = lockfile({ 'node_modules/dev-pkg': { version: '2.0.0', dev: true } });
    expect(summarizeRefresh(before, after).runtimeChanges).toEqual([
      { path: 'node_modules/runtime-pkg', from: '1.0.0', to: undefined },
    ]);
  });

  it('ignores the root entry, which has no version of its own to drift', () => {
    const withRoot = lockfile({ '': { name: 'root' }, 'node_modules/runtime-pkg': { version: '1.0.0' } });
    const rootRenamed = lockfile({ '': { name: 'other' }, 'node_modules/runtime-pkg': { version: '1.0.0' } });
    expect(summarizeRefresh(withRoot, rootRenamed).hasChanges).toBe(false);
  });

  it('builds a conventional-commit title CI can parse', () => {
    const after = lockfile({
      'node_modules/runtime-pkg': { version: '1.1.0' },
      'node_modules/dev-pkg': { version: '2.0.0', dev: true },
    });
    expect(summarizeRefresh(before, after).title).toBe(
      'fix(deps): refresh 1 runtime and 0 dev lockfile pins',
    );
  });

  it('titles a dev-only refresh without claiming a runtime change', () => {
    const after = lockfile({
      'node_modules/runtime-pkg': { version: '1.0.0' },
      'node_modules/dev-pkg': { version: '2.1.0', dev: true },
    });
    expect(summarizeRefresh(before, after).title).toBe(
      'chore(deps): refresh 0 runtime and 1 dev lockfile pins',
    );
  });
});

describe('formatRefreshBody', () => {
  const runtimeMove = lockfile({
    'node_modules/browserslist': { version: '4.28.2' },
    'node_modules/vitest': { version: '3.0.0', dev: true },
  });

  it('names the command that produced the change, so a reviewer can reproduce it', () => {
    const after = lockfile({
      'node_modules/browserslist': { version: '4.28.8' },
      'node_modules/vitest': { version: '3.0.0', dev: true },
    });
    const body = formatRefreshBody(summarizeRefresh(runtimeMove, after));
    expect(body).toContain('npm update --package-lock-only');
    expect(body).toContain('npm audit fix --package-lock-only');
  });

  it('states the release-age window both commands ran under and that recent pins are held', () => {
    const body = formatRefreshBody(summarizeRefresh(runtimeMove, runtimeMove));
    expect(body).toContain(`\`--min-release-age=${MIN_RELEASE_AGE_DAYS}\`;`);
    expect(body).toContain(`\`${ALWAYS_AGE_EXEMPT}\` is exempt`);
    expect(body).toContain('is held where it is');
  });

  it('reports a moved runtime pin by package name, not lockfile path', () => {
    const after = lockfile({
      'node_modules/browserslist': { version: '4.28.8' },
      'node_modules/vitest': { version: '3.0.0', dev: true },
    });
    const body = formatRefreshBody(summarizeRefresh(runtimeMove, after));
    expect(body).toContain('`browserslist` 4.28.2 → 4.28.8');
    expect(body).not.toContain('node_modules/browserslist');
  });

  it('describes an added package as added rather than as a version move', () => {
    const after = lockfile({
      'node_modules/browserslist': { version: '4.28.2' },
      'node_modules/vitest': { version: '3.0.0', dev: true },
      'node_modules/caniuse-lite': { version: '1.0.30001810' },
    });
    const body = formatRefreshBody(summarizeRefresh(runtimeMove, after));
    expect(body).toContain('`caniuse-lite` added at 1.0.30001810');
  });

  it('describes a removed package as removed, keeping the version it had', () => {
    const after = lockfile({ 'node_modules/vitest': { version: '3.0.0', dev: true } });
    const body = formatRefreshBody(summarizeRefresh(runtimeMove, after));
    expect(body).toContain('`browserslist` removed (was 4.28.2)');
  });

  it('explains that a runtime change has to reach users through a release', () => {
    const after = lockfile({
      'node_modules/browserslist': { version: '4.28.8' },
      'node_modules/vitest': { version: '3.0.0', dev: true },
    });
    const body = formatRefreshBody(summarizeRefresh(runtimeMove, after));
    expect(body).toContain('fix(deps)');
    expect(body).toContain('published Docker image');
  });

  it('states that a dev-only refresh ships no release', () => {
    const after = lockfile({
      'node_modules/browserslist': { version: '4.28.2' },
      'node_modules/vitest': { version: '3.1.0', dev: true },
    });
    const body = formatRefreshBody(summarizeRefresh(runtimeMove, after));
    expect(body).toContain('chore(deps)');
    expect(body).toContain('no release');
  });

  it('omits a section heading for a dependency kind that did not change', () => {
    const after = lockfile({
      'node_modules/browserslist': { version: '4.28.2' },
      'node_modules/vitest': { version: '3.1.0', dev: true },
    });
    const body = formatRefreshBody(summarizeRefresh(runtimeMove, after));
    expect(body).toContain('Development pins (1)');
    expect(body).not.toContain('Runtime pins');
  });

  it('flags major-version jumps and says auto-merge is withheld', () => {
    const after = lockfile({
      'node_modules/browserslist': { version: '5.0.0' },
      'node_modules/vitest': { version: '3.0.0', dev: true },
    });
    const majorBumps = findMajorBumps(runtimeMove, after);
    const body = formatRefreshBody({ ...summarizeRefresh(runtimeMove, after), majorBumps });
    expect(body).toContain('Major-version jumps (1)');
    expect(body).toContain('`browserslist` 4.28.2 → 5.0.0');
    expect(body).toContain('needs-manual-review');
  });

  it('omits the major-version section when no major moved', () => {
    const after = lockfile({
      'node_modules/browserslist': { version: '4.28.8' },
      'node_modules/vitest': { version: '3.0.0', dev: true },
    });
    const summary = summarizeRefresh(runtimeMove, after);
    expect(formatRefreshBody({ ...summary, majorBumps: [] })).not.toContain('Major-version');
    expect(formatRefreshBody(summary)).not.toContain('Major-version');
  });
});

describe('applyOverrideChanges', () => {
  const unchanged = lockfile({ 'node_modules/vitest': { version: '3.0.0', dev: true } });
  const devMove = lockfile({ 'node_modules/vitest': { version: '3.1.0', dev: true } });

  /**
   * Builds an in-line floor for one package.
   *
   * @param name The floored package.
   * @param ghsas The advisories it clears.
   * @returns The planned floor.
   */
  function floor(name: string, ghsas: string[]): IPlannedFloor {
    return { package: name, floor: '^2.8.7', from: null, ghsas, kind: 'in-line', excludeFromAge: false };
  }

  it('titles a floored refresh fix(deps) after its advisories, even when only dev pins moved', () => {
    const summary = applyOverrideChanges(summarizeRefresh(unchanged, devMove), {
      floors: [floor('re2js', ['GHSA-gg6h-894w-4m9c'])],
      rejections: [],
    });
    expect(summary).toMatchObject({
      commitType: 'fix',
      title: 'fix(deps): raise override floors for GHSA-gg6h-894w-4m9c',
      overridesChanged: true,
      hasChanges: true,
    });
  });

  it('counts advisories instead of naming them once the title would grow past three', () => {
    const ghsas = ['GHSA-aaaa', 'GHSA-bbbb', 'GHSA-cccc', 'GHSA-dddd'];
    const summary = applyOverrideChanges(summarizeRefresh(unchanged, unchanged), {
      floors: [floor('a', ghsas.slice(0, 2)), floor('b', ghsas.slice(1))],
    });
    expect(summary.title).toBe('fix(deps): raise override floors for 4 advisories');
  });

  it('reports a manifest-only prune as a change that must release', () => {
    const summary = applyOverrideChanges(summarizeRefresh(unchanged, unchanged), { pruned: ['uuid'] });
    expect(summary).toMatchObject({
      commitType: 'fix',
      title: 'fix(deps): drop 1 redundant override',
      hasChanges: true,
      overridesChanged: true,
    });
  });

  it('names floors and a plural prune together in one title', () => {
    const summary = applyOverrideChanges(summarizeRefresh(unchanged, unchanged), {
      floors: [floor('re2js', ['GHSA-gg6h-894w-4m9c'])],
      pruned: ['nanoid', 'uuid'],
    });
    expect(summary.title).toBe('fix(deps): raise override floors for GHSA-gg6h-894w-4m9c and drop 2 redundant overrides');
  });

  it('keeps the lockfile-derived title and type when overrides did not change', () => {
    const base = summarizeRefresh(unchanged, devMove);
    const summary = applyOverrideChanges(base, {
      floors: [],
      rejections: [{ package: 'foo', ghsas: ['GHSA-x'], reason: 'no-fixed-release' }],
      pruned: [],
    });
    expect(summary).toMatchObject({ commitType: 'chore', title: base.title, hasChanges: true, overridesChanged: false });
    expect(summary.rejections).toHaveLength(1);
  });

  it('treats absent override inputs as no change', () => {
    const summary = applyOverrideChanges(summarizeRefresh(unchanged, unchanged), {});
    expect(summary).toMatchObject({ hasChanges: false, overridesChanged: false, floors: [], rejections: [], pruned: [] });
  });
});

describe('formatRefreshBody with override changes', () => {
  const lock = lockfile({ 'node_modules/re2js': { version: '2.9.0' } });
  const base = summarizeRefresh(lock, lock);
  const inLine: IPlannedFloor = {
    package: 're2js',
    floor: '^2.8.7',
    from: null,
    ghsas: ['GHSA-gg6h-894w-4m9c'],
    kind: 'in-line',
    excludeFromAge: false,
  };

  it('lists each floor and replaces the untouched-manifest claim', () => {
    const body = formatRefreshBody(applyOverrideChanges(base, { floors: [inLine] }));
    expect(body).toContain('## Override floors (1)');
    expect(body).toContain('- `re2js` ^2.8.7 (in-line; was none) for GHSA-gg6h-894w-4m9c');
    expect(body).toContain('changed only inside `overrides`');
    expect(body).not.toContain('`package.json` is untouched.');
    expect(body).toContain('scripts/release-signal-logic.mjs counts them as shipped');
    expect(body).not.toContain('needs-manual-review');
  });

  it('explains why a fresh floor is held for review', () => {
    const fresh = { ...inLine, kind: 'fresh' as const, excludeFromAge: true, from: '^2.8.0' };
    const body = formatRefreshBody(applyOverrideChanges(base, { floors: [fresh] }));
    expect(body).toContain('(fresh; was ^2.8.0)');
    expect(body).toContain('needs-manual-review');
  });

  it('holds an aged in-line floor that keeps a >= override, as the planner does', () => {
    const kept = { ...inLine, floor: '>=2.8.7', from: '>=2.8.0' };
    const body = formatRefreshBody(applyOverrideChanges(base, { floors: [kept] }));
    expect(body).toContain('- `re2js` >=2.8.7 (in-line; was >=2.8.0) for GHSA-gg6h-894w-4m9c');
    expect(body).toContain('or that keeps a `>=` override, needs a human');
    expect(body).toContain('needs-manual-review');
  });

  it('lists unresolved advisories without claiming they hold back the refresh', () => {
    const body = formatRefreshBody(
      applyOverrideChanges(base, { rejections: [{ package: 'foo', ghsas: ['GHSA-x'], reason: 'no-fixed-release' }] }),
    );
    expect(body).toContain('## Unresolved advisories (1)');
    expect(body).toContain('- `foo`: no-fixed-release (GHSA-x)');
    expect(body).not.toContain('needs-manual-review');
  });

  it('names the dependent when a floor is refused for breaking its range', () => {
    const body = formatRefreshBody(
      applyOverrideChanges(base, {
        rejections: [{
          package: 'minimatch',
          ghsas: ['GHSA-x'],
          reason: 'dependent-excludes-floor',
          detail: 'typedoc@0.28.20 declares ^10.2.5 but resolves minimatch@11.0.10',
        }],
      }),
    );

    expect(body).toContain('## Unresolved advisories (1)');
    expect(body).toContain(
      '- `minimatch`: dependent-excludes-floor — typedoc@0.28.20 declares ^10.2.5 but resolves minimatch@11.0.10 (GHSA-x)',
    );
    expect(body).toContain('The audit gate\nfails the PR only for one `main` does not already have.');
    expect(body).toContain('issue, when one is open, lists them too');
    expect(body).not.toContain('the open\n');
    expect(body).toContain('`package.json` is untouched.');
  });

  it('lists every redundant override it dropped', () => {
    const body = formatRefreshBody(applyOverrideChanges(base, { pruned: ['nanoid', 'uuid'] }));
    expect(body).toContain('## Redundant overrides dropped (2)');
    expect(body).toContain('- `nanoid`\n- `uuid`');
  });

  it('renders no override section when nothing about overrides happened', () => {
    const body = formatRefreshBody(applyOverrideChanges(base, {}));
    expect(body).not.toMatch(/Override floors|Unresolved advisories|Redundant overrides/);
    expect(body).toContain('`package.json` is untouched.');
  });
});

describe('applyWithdrawnPins', () => {
  const unchanged = lockfile({ 'node_modules/vitest': { version: '3.0.0', dev: true } });
  const devMove = lockfile({ 'node_modules/vitest': { version: '3.1.0', dev: true } });
  const runtimeMove = lockfile({ 'node_modules/browserslist': { version: '4.28.9' } });
  const runtimeBase = lockfile({ 'node_modules/browserslist': { version: '4.28.8' } });

  it('names a refresh whose only edit is a withdrawn pin, and releases nothing', () => {
    const summary = applyWithdrawnPins(summarizeRefresh(unchanged, unchanged), ['unrs-resolver@1.12.2']);
    expect(summary).toMatchObject({
      commitType: 'chore',
      title: 'chore(deps): withdraw 1 orphaned allowScripts approval',
      hasChanges: true,
      withdrawnPins: ['unrs-resolver@1.12.2'],
    });
  });

  it('pluralises the title for several withdrawn pins', () => {
    const summary = applyWithdrawnPins(summarizeRefresh(unchanged, unchanged), ['a@1.0.0', 'b@2.0.0']);
    expect(summary.title).toBe('chore(deps): withdraw 2 orphaned allowScripts approvals');
  });

  it('keeps the lockfile-derived title and type when the lockfile moved too', () => {
    const base = summarizeRefresh(unchanged, devMove);
    expect(applyWithdrawnPins(base, ['a@1.0.0'])).toMatchObject({
      commitType: 'chore',
      title: base.title,
      withdrawnPins: ['a@1.0.0'],
    });
    const runtime = summarizeRefresh(runtimeBase, runtimeMove);
    expect(applyWithdrawnPins(runtime, ['a@1.0.0'])).toMatchObject({ commitType: 'fix', title: runtime.title });
  });

  it('keeps the override title and type when overrides changed too', () => {
    const overridden = applyOverrideChanges(summarizeRefresh(unchanged, unchanged), { pruned: ['uuid'] });
    expect(applyWithdrawnPins(overridden, ['a@1.0.0'])).toMatchObject({
      commitType: 'fix',
      title: 'fix(deps): drop 1 redundant override',
    });
  });

  it('changes nothing when no pin was withdrawn', () => {
    const base = summarizeRefresh(unchanged, unchanged);
    expect(applyWithdrawnPins(base, [])).toEqual({ ...base, withdrawnPins: [] });
  });
});

describe('formatRefreshBody with withdrawn pins', () => {
  const lock = lockfile({ 'node_modules/vitest': { version: '3.0.0', dev: true } });
  const devMove = lockfile({ 'node_modules/vitest': { version: '3.1.0', dev: true } });
  const base = summarizeRefresh(lock, lock);

  it('lists each withdrawn pin and no longer claims package.json is untouched', () => {
    const body = formatRefreshBody(applyWithdrawnPins(base, ['unrs-resolver@1.12.2', 'fsevents@2.3.3']));
    expect(body).toContain('## allowScripts approvals withdrawn (2)');
    expect(body).toContain('- `unrs-resolver@1.12.2`\n- `fsevents@2.3.3`');
    expect(body).toContain('`package.json` changed only by withdrawing `allowScripts` approvals');
    expect(body).not.toContain('`package.json` is untouched.');
    expect(body).toContain('rotates or adds an approval');
  });

  it('says a withdrawn-only refresh ships nothing', () => {
    const body = formatRefreshBody(applyWithdrawnPins(base, ['unrs-resolver@1.12.2']));
    expect(body).toContain('Only `allowScripts` approvals were withdrawn.');
    expect(body).not.toContain('Only development pins moved');
  });

  it('keeps the lockfile rationale when pins moved as well', () => {
    const body = formatRefreshBody(applyWithdrawnPins(summarizeRefresh(lock, devMove), ['unrs-resolver@1.12.2']));
    expect(body).toContain('Only development pins moved.');
    expect(body).toContain('## allowScripts approvals withdrawn (1)');
  });

  it('names both edits when overrides changed as well', () => {
    const overridden = applyOverrideChanges(base, { pruned: ['uuid'] });
    const body = formatRefreshBody(applyWithdrawnPins(overridden, ['unrs-resolver@1.12.2']));
    expect(body).toContain(
      '`package.json` changed only inside `overrides` and by withdrawing `allowScripts` approvals',
    );
    expect(body).toContain('## Redundant overrides dropped (1)');
  });

  it('renders no withdrawn section when none were withdrawn', () => {
    const body = formatRefreshBody(applyWithdrawnPins(base, []));
    expect(body).not.toContain('approvals withdrawn');
    expect(body).toContain('`package.json` is untouched.');
  });
});

describe('formatRefreshBody with an audit fix younger than the release-age window', () => {
  const lock = lockfile({ 'node_modules/vitest': { version: '3.0.0', dev: true } });
  const base = summarizeRefresh(lock, lock);
  const HEADING = '## Audit fix younger than the release-age window';

  it('explains the ungated fix and that the pull request waits for a maintainer', () => {
    const body = formatRefreshBody({ ...base, ungatedFix: true });
    expect(body).toContain(HEADING);
    expect(body).toContain(`less than ${MIN_RELEASE_AGE_DAYS} days ago`);
    expect(body).toContain('`needs-manual-review`');
  });

  it('no longer says both commands kept to the window', () => {
    const body = formatRefreshBody({ ...base, ungatedFix: true });
    expect(body).toContain(`\`${ALWAYS_AGE_EXEMPT}\` is exempt), except the audit fix retried without the window, as below.`);
  });

  it('renders no such section, and keeps both commands inside the window, when the gated fix sufficed', () => {
    for (const body of [formatRefreshBody({ ...base, ungatedFix: false }), formatRefreshBody(base)]) {
      expect(body).not.toContain(HEADING);
      expect(body).not.toContain('retried without the window');
      expect(body).toContain(`\`${ALWAYS_AGE_EXEMPT}\` is exempt).`);
    }
  });
});

describe('formatRefreshBody with a held pin an override floor moved back', () => {
  const lock = lockfile({ 'node_modules/vitest': { version: '3.0.0', dev: true } });
  const base = summarizeRefresh(lock, lock);
  const HEADING = '## Held pin moved back by an override floor';

  it('explains why the pull request waits and no longer promises that held pins never move back', () => {
    const body = formatRefreshBody({ ...base, heldMoved: true });
    expect(body).toContain(HEADING);
    expect(body).toContain('`needs-manual-review`');
    expect(body).not.toContain('never moved back');
  });

  it('renders no such section, and keeps the promise, when no held pin moved', () => {
    for (const body of [formatRefreshBody({ ...base, heldMoved: false }), formatRefreshBody(base)]) {
      expect(body).not.toContain(HEADING);
      expect(body).toContain('never moved back');
    }
  });

  it('claims no kept floor when the check failed with none raised', () => {
    const body = formatRefreshBody({ ...base, overridesChanged: false, heldMoved: true });
    expect(body).not.toMatch(/floors\s+are\s+kept/);
  });
});

describe('planPinRefresh', () => {
  it('updates a package still locked at a version the aged lockfile held', () => {
    const lock = lockfile({ '': { name: 'root' }, 'node_modules/browserslist': { version: '4.28.2' } });
    expect(planPinRefresh(lock, lock, [])).toEqual({ update: ['browserslist'], held: [] });
  });

  it('holds a package locked at a version the aged lockfile did not hold', () => {
    const aged = lockfile({ 'node_modules/browserslist': { version: '4.28.2' } });
    const current = lockfile({ 'node_modules/browserslist': { version: '4.28.8' } });
    expect(planPinRefresh(aged, current, [])).toEqual({ update: [], held: ['browserslist'] });
  });

  it('holds a package the aged lockfile did not have at all', () => {
    const aged = lockfile({ 'node_modules/semver': { version: '7.7.1' } });
    const current = lockfile({ 'node_modules/semver': { version: '7.7.1' }, 'node_modules/katex': { version: '0.18.10' } });
    expect(planPinRefresh(aged, current, [])).toEqual({ update: ['semver'], held: ['katex'] });
  });

  it('holds every copy of a package when any one copy is new', () => {
    const aged = lockfile({ 'node_modules/semver': { version: '7.7.1' } });
    const current = lockfile({
      'node_modules/semver': { version: '7.7.1' },
      'node_modules/a/node_modules/semver': { version: '6.3.2' },
    });
    expect(planPinRefresh(aged, current, [])).toEqual({ update: [], held: ['semver'] });
  });

  it('judges a version by whether it was locked anywhere, not at the same path', () => {
    const aged = lockfile({ 'node_modules/a/node_modules/semver': { version: '6.3.1' } });
    const current = lockfile({ 'node_modules/semver': { version: '6.3.1' } });
    expect(planPinRefresh(aged, current, [])).toEqual({ update: ['semver'], held: [] });
  });

  it('never holds an exempt package', () => {
    const path = `node_modules/${ALWAYS_AGE_EXEMPT}`;
    const aged = lockfile({ [path]: { version: '8.0.0' } });
    const current = lockfile({ [path]: { version: '8.1.0' } });
    expect(planPinRefresh(aged, current, [ALWAYS_AGE_EXEMPT])).toEqual({ update: [ALWAYS_AGE_EXEMPT], held: [] });
  });

  it('skips the root, linked workspaces and entries without a version', () => {
    const lock = lockfile({
      '': { name: 'root', version: '1.0.0' },
      'node_modules/x': { link: true, resolved: 'packages/x' },
      'packages/x': { version: '1.0.0' },
      'node_modules/bundled': {},
    });
    expect(planPinRefresh(lock, lock, [])).toEqual({ update: [], held: [] });
  });

  it('judges an npm: alias by the package it installs and names it by its folder', () => {
    const aged = lockfile({ 'node_modules/foo': { name: 'pkg-a', version: '1.0.0' } });
    const current = lockfile({
      'node_modules/foo': { name: 'pkg-b', version: '1.0.0' },
      'node_modules/pkg-a': { version: '1.0.0' },
    });
    expect(planPinRefresh(aged, current, [])).toEqual({ update: ['pkg-a'], held: ['foo'] });
  });

  it('applies the exemption to the package an alias installs, not to its folder name', () => {
    const current = lockfile({
      'node_modules/fork': { name: ALWAYS_AGE_EXEMPT, version: '8.1.0' },
      [`node_modules/${ALWAYS_AGE_EXEMPT}`]: { name: 'impostor', version: '1.0.0' },
    });
    expect(planPinRefresh(lockfile({}), current, [ALWAYS_AGE_EXEMPT])).toEqual({
      update: ['fork'],
      held: [ALWAYS_AGE_EXEMPT],
    });
  });

  it('ignores bundled copies, which ship inside their parent and npm update never resolves', () => {
    const aged = lockfile({ 'node_modules/chalk': { version: '4.1.2' }, 'node_modules/parent': { version: '2.0.0' } });
    const current = lockfile({
      'node_modules/chalk': { version: '4.1.2' },
      'node_modules/parent': { version: '2.1.0' },
      'node_modules/parent/node_modules/chalk': { version: '5.0.0', inBundle: true },
      'node_modules/parent/node_modules/only-bundled': { version: '1.0.0', inBundle: true },
    });
    expect(planPinRefresh(aged, current, [])).toEqual({ update: ['chalk'], held: ['parent'] });
  });

  it('names each package once, sorted, keeping scoped names whole', () => {
    const lock = lockfile({
      'node_modules/zod': { version: '3.0.0' },
      'node_modules/@types/node': { version: '22.0.0' },
      'node_modules/a/node_modules/zod': { version: '3.0.0' },
    });
    expect(planPinRefresh(lock, lock, [])).toEqual({ update: ['@types/node', 'zod'], held: [] });
  });

  it('refuses an aged lockfile that is not JSON', () => {
    const lock = lockfile({ 'node_modules/zod': { version: '3.0.0' } });
    expect(() => planPinRefresh('{', lock, [])).toThrow('not valid JSON');
  });
});

describe('findMajorBumps', () => {
  /** Builds a one-package lockfile pinned at the given version. */
  function pinned(version: string | undefined, extra: Record<string, unknown> = {}): string {
    return lockfile({ '': { name: 'root' }, 'node_modules/pkg': { version, ...extra } });
  }

  it('flags a major jump on a stable package', () => {
    // An open-ended range such as `sax: ">=0.6.0"` lets `npm update` do this.
    expect(findMajorBumps(pinned('1.4.0'), pinned('2.0.0'))).toEqual([
      { path: 'node_modules/pkg', from: '1.4.0', to: '2.0.0' },
    ]);
  });

  it('does not flag a minor or patch move inside the same major', () => {
    expect(findMajorBumps(pinned('1.4.0'), pinned('1.9.3'))).toEqual([]);
  });

  it('treats a 0.x minor move as breaking', () => {
    expect(findMajorBumps(pinned('0.6.0'), pinned('0.7.0'))).toHaveLength(1);
  });

  it('does not flag a 0.x patch move', () => {
    expect(findMajorBumps(pinned('0.6.0'), pinned('0.6.4'))).toEqual([]);
  });

  it('treats a 0.0.x patch move as breaking', () => {
    expect(findMajorBumps(pinned('0.0.3'), pinned('0.0.4'))).toHaveLength(1);
  });

  it('compares prerelease versions by their numeric core', () => {
    expect(findMajorBumps(pinned('2.0.0-rc.1'), pinned('2.0.1'))).toEqual([]);
    expect(findMajorBumps(pinned('1.9.0'), pinned('2.0.0-beta.1'))).toHaveLength(1);
  });

  it('treats an unparseable version as breaking rather than safe', () => {
    expect(findMajorBumps(pinned('1.0.0'), pinned('latest'))).toHaveLength(1);
    expect(findMajorBumps(pinned('1.0.0'), pinned(undefined))).toHaveLength(1);
  });

  it('covers development entries as well as runtime ones', () => {
    expect(findMajorBumps(pinned('1.0.0', { dev: true }), pinned('2.0.0', { dev: true }))).toHaveLength(1);
  });

  it('ignores packages that were only added or removed', () => {
    const empty = lockfile({ '': { name: 'root' } });
    expect(findMajorBumps(empty, pinned('3.0.0'))).toEqual([]);
    expect(findMajorBumps(pinned('3.0.0'), empty)).toEqual([]);
  });

  it('flags a new major that npm installs at a new nested path', () => {
    // npm keeps the hoisted copy and nests the new major under its parent,
    // so no single path re-pins — the jump only shows up by package name.
    const before = lockfile({ '': { name: 'root' }, 'node_modules/x': { version: '1.0.0' } });
    const after = lockfile({
      '': { name: 'root' },
      'node_modules/x': { version: '1.0.0' },
      'node_modules/y/node_modules/x': { version: '2.0.0' },
    });
    expect(findMajorBumps(before, after)).toEqual([
      { path: 'node_modules/y/node_modules/x', from: '1.0.0', to: '2.0.0' },
    ]);
  });

  it('does not flag a nested copy that stays inside the same major', () => {
    const before = lockfile({ '': { name: 'root' }, 'node_modules/x': { version: '1.0.0' } });
    const after = lockfile({
      '': { name: 'root' },
      'node_modules/x': { version: '1.0.0' },
      'node_modules/y/node_modules/x': { version: '1.5.0' },
    });
    expect(findMajorBumps(before, after)).toEqual([]);
  });

  it('does not flag a relocated major the package already had', () => {
    const before = lockfile({
      '': { name: 'root' },
      'node_modules/x': { version: '1.0.0' },
      'node_modules/y/node_modules/x': { version: '2.0.0' },
    });
    const after = lockfile({
      '': { name: 'root' },
      'node_modules/x': { version: '1.0.0' },
      'node_modules/y/node_modules/x': { version: '2.0.0' },
      'node_modules/z/node_modules/x': { version: '2.1.0' },
    });
    expect(findMajorBumps(before, after)).toEqual([]);
  });

  it('reports nothing for an unchanged lockfile', () => {
    expect(findMajorBumps(pinned('1.0.0'), pinned('1.0.0'))).toEqual([]);
  });

  it('flags a dependant that now loads a major already present elsewhere', () => {
    // 2.0.0 already sat under y, so the by-name check sees nothing new, yet
    // z itself moves from the hoisted 1.0.0 to a nested 2.0.0.
    const shared = {
      '': { name: 'root' },
      'node_modules/x': { version: '1.0.0' },
      'node_modules/y/node_modules/x': { version: '2.0.0' },
      'node_modules/z': { version: '1.0.0', dependencies: { x: '*' } },
    };
    const after = lockfile({ ...shared, 'node_modules/z/node_modules/x': { version: '2.0.0' } });
    expect(findMajorBumps(lockfile(shared), after)).toEqual([
      { path: 'node_modules/z/node_modules/x', from: '1.0.0', to: '2.0.0' },
    ]);
  });

  it('does not flag a dependant whose resolved copy stays inside the same major', () => {
    const shared = {
      '': { name: 'root' },
      'node_modules/x': { version: '1.0.0' },
      'node_modules/y/node_modules/x': { version: '2.0.0' },
      'node_modules/z': { version: '1.0.0', dependencies: { x: '*' } },
    };
    const after = lockfile({ ...shared, 'node_modules/z/node_modules/x': { version: '1.5.0' } });
    expect(findMajorBumps(lockfile(shared), after)).toEqual([]);
  });

  it('resolves scoped packages declared through any dependency field', () => {
    const shared = {
      '': { name: 'root' },
      'node_modules/@t/b': { version: '1.0.0' },
      'node_modules/w/node_modules/@t/b': { version: '2.0.0' },
      'node_modules/@s/a': { version: '1.0.0', peerDependencies: { '@t/b': '*' } },
    };
    const after = lockfile({ ...shared, 'node_modules/@s/a/node_modules/@t/b': { version: '2.0.0' } });
    expect(findMajorBumps(lockfile(shared), after)).toEqual([
      { path: 'node_modules/@s/a/node_modules/@t/b', from: '1.0.0', to: '2.0.0' },
    ]);
  });

  it('does not compare a dependant that only exists after the refresh', () => {
    const before = lockfile({
      '': { name: 'root' },
      'node_modules/x': { version: '1.0.0' },
      'node_modules/y/node_modules/x': { version: '2.0.0' },
    });
    const after = lockfile({
      '': { name: 'root' },
      'node_modules/x': { version: '1.0.0' },
      'node_modules/y/node_modules/x': { version: '2.0.0' },
      'node_modules/z': { version: '1.0.0', dependencies: { x: '*' } },
      'node_modules/z/node_modules/x': { version: '2.0.0' },
    });
    expect(findMajorBumps(before, after)).toEqual([]);
  });

  it('flags a dependant that npm moved and that now loads a new major', () => {
    // z leaves the top level for w's folder, so no z path exists on both
    // sides; its earlier copy is matched by name and still loaded x 1.0.0.
    const kept = {
      '': { name: 'root' },
      'node_modules/x': { version: '1.0.0' },
      'node_modules/y/node_modules/x': { version: '2.0.0' },
      'node_modules/w': { version: '1.0.0' },
    };
    const z = { version: '1.0.0', dependencies: { x: '*' } };
    const before = lockfile({ ...kept, 'node_modules/z': z });
    const after = lockfile({
      ...kept,
      'node_modules/w/node_modules/z': z,
      'node_modules/w/node_modules/z/node_modules/x': { version: '2.0.0' },
    });
    expect(findMajorBumps(before, after)).toEqual([
      { path: 'node_modules/w/node_modules/z/node_modules/x', from: '1.0.0', to: '2.0.0' },
    ]);
  });

  it('does not flag a moved dependant whose copy stays inside the same major', () => {
    const kept = {
      '': { name: 'root' },
      'node_modules/x': { version: '1.0.0' },
      'node_modules/y/node_modules/x': { version: '2.0.0' },
      'node_modules/w': { version: '1.0.0' },
    };
    const z = { version: '1.0.0', dependencies: { x: '*' } };
    const before = lockfile({ ...kept, 'node_modules/z': z });
    const after = lockfile({
      ...kept,
      'node_modules/w/node_modules/z': z,
      'node_modules/w/node_modules/z/node_modules/x': { version: '1.5.0' },
    });
    expect(findMajorBumps(before, after)).toEqual([]);
  });

  // Two earlier copies of y at one version loaded different majors of x, so
  // the copy npm kept cannot be told apart. Any earlier copy that the new
  // copy breaks from is enough to withhold auto-merge.
  const splitPriors = {
    '': { name: 'root' },
    'node_modules/a': { version: '1.0.0' },
    'node_modules/b': { version: '1.0.0' },
    'node_modules/c': { version: '1.0.0' },
  };
  const yNeedsX = { version: '1.0.0', dependencies: { x: '*' } };
  const beforeSplit = lockfile({
    ...splitPriors,
    'node_modules/a/node_modules/y': yNeedsX,
    'node_modules/a/node_modules/y/node_modules/x': { version: '1.0.0' },
    'node_modules/b/node_modules/y': yNeedsX,
    'node_modules/b/node_modules/y/node_modules/x': { version: '2.0.0' },
  });

  it('flags a moved dependant when any earlier copy loaded an older major', () => {
    const after = lockfile({
      ...splitPriors,
      'node_modules/c/node_modules/y': yNeedsX,
      'node_modules/c/node_modules/y/node_modules/x': { version: '2.0.0' },
    });
    expect(findMajorBumps(beforeSplit, after)).toEqual([
      { path: 'node_modules/c/node_modules/y/node_modules/x', from: '1.0.0', to: '2.0.0' },
    ]);
  });

  it('flags a hoisted dependant when any earlier copy loaded an older major', () => {
    const after = lockfile({
      ...splitPriors,
      'node_modules/y': yNeedsX,
      'node_modules/x': { version: '2.0.0' },
    });
    expect(findMajorBumps(beforeSplit, after)).toEqual([
      { path: 'node_modules/x', from: '1.0.0', to: '2.0.0' },
    ]);
  });

  it('does not flag a moved dependant when every earlier copy shares its major', () => {
    const before = lockfile({
      ...splitPriors,
      'node_modules/a/node_modules/y': yNeedsX,
      'node_modules/a/node_modules/y/node_modules/x': { version: '2.0.0' },
      'node_modules/b/node_modules/y': yNeedsX,
      'node_modules/b/node_modules/y/node_modules/x': { version: '2.1.0' },
    });
    const after = lockfile({
      ...splitPriors,
      'node_modules/c/node_modules/y': yNeedsX,
      'node_modules/c/node_modules/y/node_modules/x': { version: '2.3.0' },
    });
    expect(findMajorBumps(before, after)).toEqual([]);
  });

  // y 1.x loaded x 1.0.0 and y 3.x loaded x 2.0.0. A moved y at a new 3.x
  // version is compared with the 3.x copy only: the 1.x copy is a different
  // release line whose dependencies say nothing about this one.
  const yLines = lockfile({
    ...splitPriors,
    'node_modules/a/node_modules/y': yNeedsX,
    'node_modules/a/node_modules/y/node_modules/x': { version: '1.0.0' },
    'node_modules/b/node_modules/y': { ...yNeedsX, version: '3.0.0' },
    'node_modules/b/node_modules/y/node_modules/x': { version: '2.0.0' },
  });

  it('compares a moved dependant only with earlier copies on its major line', () => {
    const after = lockfile({
      ...splitPriors,
      'node_modules/c/node_modules/y': { ...yNeedsX, version: '3.1.0' },
      'node_modules/c/node_modules/y/node_modules/x': { version: '2.0.0' },
    });
    expect(findMajorBumps(yLines, after)).toEqual([]);
  });

  it('compares a moved dependant with every earlier copy when none shares its line', () => {
    const after = lockfile({
      ...splitPriors,
      'node_modules/c/node_modules/y': { ...yNeedsX, version: '5.0.0' },
      'node_modules/c/node_modules/y/node_modules/x': { version: '2.0.0' },
    });
    expect(findMajorBumps(yLines, after)).toEqual([
      { path: 'node_modules/c/node_modules/y', from: '1.0.0', to: '5.0.0' },
      { path: 'node_modules/c/node_modules/y/node_modules/x', from: '1.0.0', to: '2.0.0' },
    ]);
  });

  it('does not compare a dependency the refresh newly declared', () => {
    // z did not require x before, so the hoisted x 1.0.0 it could have
    // reached was never its copy and there is nothing to break from.
    const kept = {
      '': { name: 'root' },
      'node_modules/x': { version: '1.0.0' },
      'node_modules/y/node_modules/x': { version: '2.0.0' },
    };
    const before = lockfile({ ...kept, 'node_modules/z': { version: '1.0.0' } });
    const after = lockfile({
      ...kept,
      'node_modules/z': { version: '1.0.0', dependencies: { x: '*' } },
      'node_modules/z/node_modules/x': { version: '2.0.0' },
    });
    expect(findMajorBumps(before, after)).toEqual([]);
  });

  it('lists a path once when several checks catch the same jump', () => {
    const root = { name: 'root', devDependencies: { pkg: '*' } };
    const before = lockfile({ '': root, 'node_modules/pkg': { version: '1.0.0' } });
    const after = lockfile({ '': root, 'node_modules/pkg': { version: '2.0.0' } });
    expect(findMajorBumps(before, after)).toEqual([
      { path: 'node_modules/pkg', from: '1.0.0', to: '2.0.0' },
    ]);
  });

  it('flags a nested workspace that now loads its parent folder copy', () => {
    // node searches packages/a/node_modules from packages/a/sub even though
    // npm never installed packages/a itself, so the new copy there is the one
    // the workspace loads. 2.0.0 already existed, so only this check sees it.
    const sub = { version: '1.0.0', dependencies: { x: '*' } };
    const kept = {
      '': { name: 'root' },
      'packages/a/sub': sub,
      'node_modules/x': { version: '1.0.0' },
      'node_modules/y/node_modules/x': { version: '2.0.0' },
    };
    const before = lockfile(kept);
    const after = lockfile({ ...kept, 'packages/a/node_modules/x': { version: '2.0.0' } });
    expect(findMajorBumps(before, after)).toEqual([
      { path: 'packages/a/node_modules/x', from: '1.0.0', to: '2.0.0' },
    ]);
  });

  it('judges a linked workspace by the folder the link points at', () => {
    const root = { name: 'root', dependencies: { x: '*' } };
    const link = { link: true, resolved: 'packages/x' };
    const before = lockfile({
      '': root,
      'node_modules/x': link,
      'packages/x': { version: '1.0.0' },
    });
    const after = lockfile({
      '': root,
      'node_modules/x': link,
      'packages/x': { version: '1.5.0' },
    });
    expect(findMajorBumps(before, after)).toEqual([]);
  });

  it('flags a link that now points at a workspace of a new major', () => {
    // Both workspace versions already existed, so no version diff shows the
    // jump; only following the link reveals that root now loads 2.0.0.
    const root = { name: 'root', dependencies: { x: '*' } };
    const workspaces = {
      'packages/x': { version: '1.0.0' },
      'packages/x2': { version: '2.0.0' },
    };
    const before = lockfile({
      '': root,
      'node_modules/x': { link: true, resolved: 'packages/x' },
      ...workspaces,
    });
    const after = lockfile({
      '': root,
      'node_modules/x': { link: true, resolved: 'packages/x2' },
      ...workspaces,
    });
    expect(findMajorBumps(before, after)).toEqual([
      { path: 'packages/x2', from: '1.0.0', to: '2.0.0' },
    ]);
  });

  it('treats a link that never reaches a package as breaking', () => {
    // A self-referencing link has no version to compare, and an unknown jump
    // is never treated as safe.
    const root = { name: 'root', dependencies: { x: '*' } };
    const before = lockfile({
      '': root,
      'node_modules/x': { link: true, resolved: 'packages/x' },
      'packages/x': { version: '1.0.0' },
    });
    const after = lockfile({
      '': root,
      'node_modules/x': { link: true, resolved: 'node_modules/x' },
      'packages/x': { version: '1.0.0' },
    });
    expect(findMajorBumps(before, after)).toEqual([
      { path: 'node_modules/x', from: '1.0.0', to: undefined },
    ]);
  });

  it.each([
    [
      'a new package installs through an npm: alias',
      {
        'node_modules/p': { version: '1.0.0', dependencies: { c: '^1.0.0' } },
        'node_modules/c': { version: '1.0.0' },
      },
      {
        'node_modules/p': { version: '1.1.0', dependencies: { c: '^1.0.0', n: '^1.0.0' } },
        'node_modules/c': { version: '1.0.0' },
        'node_modules/n': { version: '1.0.0', dependencies: { legacy: 'npm:c@^2.0.0' } },
        'node_modules/legacy': { name: 'c', version: '2.0.0' },
      },
      'node_modules/legacy',
    ],
    [
      'a dependant now loads through an npm: alias though the tree already held it',
      {
        'node_modules/p': { version: '1.0.0', dependencies: { c: '^1.0.0', q: '^1.0.0' } },
        'node_modules/c': { version: '1.0.0' },
        'node_modules/q': { version: '1.0.0', dependencies: { c: '^2.0.0' } },
        'node_modules/q/node_modules/c': { version: '2.0.0' },
      },
      {
        'node_modules/p': { version: '1.1.0', dependencies: { legacy: 'npm:c@^2.0.0', q: '^1.0.0' } },
        'node_modules/legacy': { name: 'c', version: '2.0.0' },
        'node_modules/q': { version: '1.0.0', dependencies: { c: '^2.0.0' } },
        'node_modules/q/node_modules/c': { version: '2.0.0' },
      },
      'node_modules/legacy',
    ],
    [
      'a dependant reinstalled through an npm: alias now loads',
      {
        'node_modules/p': { version: '1.0.0', dependencies: { c: '^1.0.0', q: '^1.0.0' } },
        'node_modules/c': { version: '1.0.0', dependencies: { d: '*' } },
        'node_modules/c/node_modules/d': { version: '1.0.0' },
        'node_modules/q': { version: '1.0.0', dependencies: { d: '^2.0.0' } },
        'node_modules/d': { version: '2.0.0' },
      },
      {
        'node_modules/p': { version: '1.1.0', dependencies: { legacy: 'npm:c@^1.0.0', q: '^1.0.0' } },
        'node_modules/legacy': { name: 'c', version: '1.0.0', dependencies: { d: '*' } },
        'node_modules/q': { version: '1.0.0', dependencies: { d: '^2.0.0' } },
        'node_modules/d': { version: '2.0.0' },
      },
      'node_modules/d',
    ],
    [
      "an npm: alias's dependency loads though an unrelated package shares the alias's name",
      {
        'node_modules/p': { version: '1.0.0', dependencies: { c: '^1.0.0', q: '^1.0.0', r: '^1.0.0' } },
        'node_modules/c': { version: '1.0.0', dependencies: { d: '*' } },
        'node_modules/c/node_modules/d': { version: '1.0.0' },
        'node_modules/d': { version: '2.0.0' },
        'node_modules/helper': { version: '1.1.0' },
        'node_modules/q': { version: '1.0.0', dependencies: { d: '^2.0.0' } },
        'node_modules/r': { version: '1.0.0', dependencies: { helper: '^1.1.0' } },
      },
      {
        'node_modules/p': { version: '1.1.0', dependencies: { helper: 'npm:c@^1.1.0', q: '^1.0.0', r: '^1.0.0' } },
        'node_modules/p/node_modules/helper': { name: 'c', version: '1.1.0', dependencies: { d: '*' } },
        'node_modules/d': { version: '2.0.0' },
        'node_modules/helper': { version: '1.1.0' },
        'node_modules/q': { version: '1.0.0', dependencies: { d: '^2.0.0' } },
        'node_modules/r': { version: '1.0.0', dependencies: { helper: '^1.1.0' } },
      },
      'node_modules/d',
    ],
    [
      'a dependant now loads through an npm: alias that used to install another package',
      {
        'node_modules/p': {
          version: '1.0.0',
          dependencies: { legacy: 'npm:other@^2.0.0', c: '^1.0.0', q: '^1.0.0' },
        },
        'node_modules/legacy': { name: 'other', version: '2.0.0' },
        'node_modules/c': { version: '1.0.0' },
        'node_modules/q': { version: '1.0.0', dependencies: { c: '^2.0.0' } },
        'node_modules/q/node_modules/c': { version: '2.0.0' },
      },
      {
        'node_modules/p': { version: '1.1.0', dependencies: { legacy: 'npm:c@^2.0.0', q: '^1.0.0' } },
        'node_modules/legacy': { name: 'c', version: '2.0.0' },
        'node_modules/q': { version: '1.0.0', dependencies: { c: '^2.0.0' } },
        'node_modules/q/node_modules/c': { version: '2.0.0' },
      },
      'node_modules/legacy',
    ],
    [
      "a new npm: alias installs though an alias of another package holds the package's name",
      {
        'node_modules/p': { version: '1.0.0', dependencies: { a: 'npm:b@^2.0.0', q: '^1.0.0' } },
        'node_modules/a': { name: 'b', version: '2.0.0' },
        'node_modules/q': { version: '1.0.0', dependencies: { a: '^1.0.0' } },
        'node_modules/q/node_modules/a': { version: '1.0.0' },
      },
      {
        'node_modules/p': { version: '1.1.0', dependencies: { a: 'npm:b@^2.0.0', n: '^1.0.0', q: '^1.0.0' } },
        'node_modules/a': { name: 'b', version: '2.0.0' },
        'node_modules/a2': { name: 'a', version: '2.0.0' },
        'node_modules/n': { version: '1.0.0', dependencies: { a2: 'npm:a@^2.0.0' } },
        'node_modules/q': { version: '1.0.0', dependencies: { a: '^1.0.0' } },
        'node_modules/q/node_modules/a': { version: '1.0.0' },
      },
      'node_modules/a2',
    ],
    [
      'a hoisted dependant loads though an unchanged npm: alias of it has its version',
      {
        'node_modules/p': { version: '1.0.0', dependencies: { f: '^1.0.0', y: '^1.0.0', z: '^1.0.0' } },
        'node_modules/p/node_modules/f': { version: '1.0.0', dependencies: { d: '*' } },
        'node_modules/p/node_modules/d': { version: '1.0.0' },
        'node_modules/y': { version: '1.0.0', dependencies: { 'f-alias': 'npm:f@^1.1.0' } },
        'node_modules/f-alias': { name: 'f', version: '1.1.0', dependencies: { d: '*' } },
        'node_modules/z': { version: '1.0.0', dependencies: { d: '^2.0.0' } },
        'node_modules/d': { version: '2.0.0' },
      },
      {
        'node_modules/p': { version: '1.0.0', dependencies: { f: '^1.0.0', y: '^1.0.0', z: '^1.0.0' } },
        'node_modules/f': { version: '1.1.0', dependencies: { d: '*' } },
        'node_modules/y': { version: '1.0.0', dependencies: { 'f-alias': 'npm:f@^1.1.0' } },
        'node_modules/f-alias': { name: 'f', version: '1.1.0', dependencies: { d: '*' } },
        'node_modules/z': { version: '1.0.0', dependencies: { d: '^2.0.0' } },
        'node_modules/d': { version: '2.0.0' },
      },
      'node_modules/d',
    ],
    [
      'an npm: alias loads once hoisted into a folder another package left',
      {
        'node_modules/p': { version: '1.0.0', dependencies: { a: '^1.0.0', b: '^1.0.0', x: '^1.0.0' } },
        'node_modules/a': { version: '1.0.0', dependencies: { helper: 'npm:c@^1.0.0' } },
        'node_modules/a/node_modules/helper': { name: 'c', version: '1.0.0', dependencies: { d: '*' } },
        'node_modules/a/node_modules/d': { version: '1.0.0' },
        'node_modules/b': { version: '1.0.0', dependencies: { helper: '^1.0.0' } },
        'node_modules/helper': { version: '1.0.0' },
        'node_modules/x': { version: '1.0.0', dependencies: { d: '^2.0.0' } },
        'node_modules/d': { version: '2.0.0' },
      },
      {
        'node_modules/p': { version: '1.0.0', dependencies: { a: '^1.0.0', b: '^1.0.0', x: '^1.0.0' } },
        'node_modules/a': { version: '1.0.0', dependencies: { helper: 'npm:c@^1.0.0' } },
        'node_modules/b': { version: '1.1.0' },
        'node_modules/helper': { name: 'c', version: '1.0.0', dependencies: { d: '*' } },
        'node_modules/x': { version: '1.0.0', dependencies: { d: '^2.0.0' } },
        'node_modules/d': { version: '2.0.0' },
      },
      'node_modules/d',
    ],
  ])('flags a new major that %s', (_case, before, after, path) => {
    const root = { '': { name: 'root', dependencies: { p: '^1.0.0' } } };
    expect(findMajorBumps(lockfile({ ...root, ...before }), lockfile({ ...root, ...after }))).toEqual([
      { path, from: '1.0.0', to: '2.0.0' },
    ]);
  });

  it.each([
    [
      'a dependant that keeps loading two majors of one package, one through an npm: alias',
      {
        'node_modules/p': { version: '1.0.0', dependencies: { c: '^1.0.0', legacy: 'npm:c@^2.0.0' } },
        'node_modules/c': { version: '1.0.0' },
        'node_modules/legacy': { name: 'c', version: '2.0.0' },
      },
      {
        'node_modules/p': { version: '1.1.0', dependencies: { c: '^1.0.0', legacy: 'npm:c@^2.0.0' } },
        'node_modules/c': { version: '1.0.0' },
        'node_modules/legacy': { name: 'c', version: '2.0.0' },
      },
    ],
    [
      'an npm: alias a dependant adds beside an unrelated dependency',
      {
        'node_modules/p': { version: '1.0.0', dependencies: { z: '^1.0.0' } },
        'node_modules/z': { version: '1.0.0' },
      },
      {
        'node_modules/p': { version: '1.1.0', dependencies: { z: '^1.0.0', legacy: 'npm:c@^2.0.0' } },
        'node_modules/z': { version: '1.0.0' },
        'node_modules/legacy': { name: 'c', version: '2.0.0' },
      },
    ],
    [
      'a dependant that un-aliases one of two majors it already loaded',
      {
        'node_modules/p': { version: '1.0.0', dependencies: { 'c-v1': 'npm:c@^1.0.0', 'c-v2': 'npm:c@^2.0.0' } },
        'node_modules/c-v1': { name: 'c', version: '1.0.0' },
        'node_modules/c-v2': { name: 'c', version: '2.0.0' },
      },
      {
        'node_modules/p': { version: '1.1.0', dependencies: { 'c-v1': 'npm:c@^1.0.0', c: '^2.0.0' } },
        'node_modules/c-v1': { name: 'c', version: '1.0.0' },
        'node_modules/c': { version: '2.0.0' },
      },
    ],
    [
      'a brand-new package that an npm: alias of another package is named after',
      {
        'node_modules/p': { version: '1.0.0', dependencies: { a: 'npm:b@^1.0.0' } },
        'node_modules/a': { name: 'b', version: '1.0.0' },
      },
      {
        'node_modules/p': { version: '1.1.0', dependencies: { a: 'npm:b@^1.0.0', c: 'npm:a@^2.0.0' } },
        'node_modules/a': { name: 'b', version: '1.0.0' },
        'node_modules/c': { name: 'a', version: '2.0.0' },
      },
    ],
    [
      'an npm: alias of a package that a link to another package is named after',
      {
        'node_modules/p': { version: '1.0.0', dependencies: { c: 'file:packages/internal', q: '^1.0.0' } },
        'node_modules/c': { link: true, resolved: 'packages/internal' },
        'node_modules/q': { version: '1.0.0', dependencies: { c: '^2.0.0' } },
        'node_modules/q/node_modules/c': { version: '2.0.0' },
        'packages/internal': { name: '@myorg/internal', version: '1.0.0' },
      },
      {
        'node_modules/p': {
          version: '1.1.0',
          dependencies: { c: 'file:packages/internal', q: '^1.0.0', vendor: 'npm:c@^2.0.0' },
        },
        'node_modules/c': { link: true, resolved: 'packages/internal' },
        'node_modules/q': { version: '1.0.0', dependencies: { c: '^2.0.0' } },
        'node_modules/q/node_modules/c': { version: '2.0.0' },
        'node_modules/vendor': { name: 'c', version: '2.0.0' },
        'packages/internal': { name: '@myorg/internal', version: '1.0.0' },
      },
    ],
    [
      'a dependant that swaps a package for a link to a workspace of that name',
      {
        'node_modules/p': { version: '1.0.0', dependencies: { c: '^1.0.0' } },
        'node_modules/c': { version: '1.0.0' },
      },
      {
        'node_modules/p': { version: '1.1.0', dependencies: { fork: 'file:packages/c' } },
        'node_modules/fork': { link: true, resolved: 'packages/c' },
        'packages/c': { name: 'c', version: '2.0.0' },
      },
    ],
    [
      'a brand-new package installed in a folder an npm: alias of another package left',
      {
        'node_modules/p': { version: '1.0.0', dependencies: { a: '^1.0.0', x: '^1.0.0' } },
        'node_modules/a': { version: '1.0.0', dependencies: { helper: 'npm:foo@^1.0.0' } },
        'node_modules/helper': { name: 'foo', version: '1.0.0', dependencies: { d: '*' } },
        'node_modules/helper/node_modules/d': { version: '1.0.0' },
        'node_modules/x': { version: '1.0.0', dependencies: { d: '^2.0.0' } },
        'node_modules/d': { version: '2.0.0' },
      },
      {
        'node_modules/p': { version: '1.0.0', dependencies: { a: '^1.0.0', x: '^1.0.0' } },
        'node_modules/a': { version: '1.1.0', dependencies: { helper: '^1.0.0' } },
        'node_modules/helper': { version: '1.0.0', dependencies: { d: '*' } },
        'node_modules/x': { version: '1.0.0', dependencies: { d: '^2.0.0' } },
        'node_modules/d': { version: '2.0.0' },
      },
    ],
    [
      'a package hoisted into a folder an npm: alias of another package left',
      {
        'node_modules/p': { version: '1.0.0', dependencies: { a: '^1.0.0', b: '^1.0.0' } },
        'node_modules/a': { version: '1.0.0', dependencies: { helper: 'npm:foo@^1.0.0' } },
        'node_modules/helper': { name: 'foo', version: '1.0.0' },
        'node_modules/b': { version: '1.0.0', dependencies: { helper: '^2.0.0' } },
        'node_modules/b/node_modules/helper': { version: '2.0.0' },
      },
      {
        'node_modules/p': { version: '1.0.0', dependencies: { a: '^1.0.0', b: '^1.0.0' } },
        'node_modules/a': { version: '1.1.0' },
        'node_modules/b': { version: '1.0.0', dependencies: { helper: '^2.0.0' } },
        'node_modules/helper': { version: '2.0.0' },
      },
    ],
  ])('does not flag %s', (_case, before, after) => {
    const root = { '': { name: 'root', dependencies: { p: '^1.0.0' } } };
    expect(findMajorBumps(lockfile({ ...root, ...before }), lockfile({ ...root, ...after }))).toEqual([]);
  });

  it('flags a registry major that only a workspace of that name had before', () => {
    // npm links workspace c at node_modules/c, so registry copies of c nest.
    // The workspace's version is the project's own, not a release of c.
    const kept = {
      '': { name: 'root', dependencies: { p: '^1.0.0' } },
      'node_modules/c': { link: true, resolved: 'packages/c' },
      'node_modules/p/node_modules/c': { version: '1.0.0' },
      'packages/c': { name: 'c', version: '2.1.0' },
    };
    const before = lockfile({
      ...kept,
      'node_modules/p': { version: '1.0.0', dependencies: { c: '^1.0.0' } },
    });
    const after = lockfile({
      ...kept,
      'node_modules/n': { version: '1.0.0', dependencies: { c: '~2.0.0' } },
      'node_modules/n/node_modules/c': { version: '2.0.0' },
      'node_modules/p': { version: '1.1.0', dependencies: { c: '^1.0.0', n: '^1.0.0' } },
    });
    expect(findMajorBumps(before, after).map((bump) => bump.path)).toEqual([
      'node_modules/n/node_modules/c',
    ]);
  });

  it.each([
    [
      'a major the workspace version would hide is flagged',
      {
        c: { name: 'c', version: '2.1.0' },
        'node_modules/p': { version: '1.0.0', dependencies: { c: '^1.0.0' } },
        'node_modules/p/node_modules/c': { version: '1.0.0' },
      },
      {
        c: { name: 'c', version: '2.1.0' },
        'node_modules/n': { version: '1.0.0', dependencies: { vendor: 'npm:c@~2.0.0' } },
        'node_modules/p': { version: '1.1.0', dependencies: { c: '^1.0.0', n: '^1.0.0' } },
        'node_modules/p/node_modules/c': { version: '1.0.0' },
        'node_modules/vendor': { name: 'c', version: '2.0.0' },
      },
      [{ path: 'node_modules/vendor', from: '1.0.0', to: '2.0.0' }],
    ],
    [
      'a registry copy new to the tree is not compared with it',
      {
        c: { name: 'c', version: '1.0.0' },
        'node_modules/p': { version: '1.0.0' },
      },
      {
        c: { name: 'c', version: '1.0.0' },
        'node_modules/n': { version: '1.0.0', dependencies: { c: '^2.0.0' } },
        'node_modules/n/node_modules/c': { version: '2.0.0' },
        'node_modules/p': { version: '1.1.0', dependencies: { n: '^1.0.0' } },
      },
      [],
    ],
    [
      'a registry dependant new to the tree is not compared with it',
      {
        c: { name: 'c', version: '1.0.0', dependencies: { d: '^1.0.0' } },
        'node_modules/d': { version: '1.0.0' },
        'node_modules/p': { version: '1.0.0', dependencies: { d: '^2.0.0' } },
        'node_modules/p/node_modules/d': { version: '2.0.0' },
      },
      {
        c: { name: 'c', version: '1.0.0', dependencies: { d: '^1.0.0' } },
        'node_modules/d': { version: '1.0.0' },
        'node_modules/n': { version: '1.0.0', dependencies: { c: '^1.2.0' } },
        'node_modules/n/node_modules/c': { version: '1.2.0', dependencies: { d: '^2.0.0' } },
        'node_modules/n/node_modules/d': { version: '2.0.0' },
        'node_modules/p': { version: '1.1.0', dependencies: { d: '^2.0.0', n: '^1.0.0' } },
        'node_modules/p/node_modules/d': { version: '2.0.0' },
      },
      [],
    ],
  ])('keeps workspace c at path c apart from registry package c: %s', (_case, before, after, bumps) => {
    // A workspace in root-level folder c is recorded at path c, the name
    // registry package c goes by. Its version is the project's own.
    const kept = {
      '': { name: 'root', dependencies: { p: '^1.0.0' } },
      'node_modules/c': { link: true, resolved: 'c' },
    };
    expect(findMajorBumps(lockfile({ ...kept, ...before }), lockfile({ ...kept, ...after }))).toEqual(
      bumps,
    );
  });

  it.each([
    [
      'an npm: alias of it',
      { vendor: 'npm:c@^2.0.0' },
      { 'node_modules/vendor': { name: 'c', version: '2.0.0' } },
    ],
    [
      'a nested copy of it',
      { n: '^1.0.0' },
      {
        'node_modules/n': { version: '1.0.0', dependencies: { c: '^2.0.0' } },
        'node_modules/n/node_modules/c': { version: '2.0.0' },
      },
    ],
  ])('does not flag a package new to the tree beside a link of its name: %s', (_case, deps, added) => {
    // The link at node_modules/c installs workspace other, not a release of c.
    const kept = {
      'node_modules/c': { link: true, resolved: 'packages/other' },
      'packages/other': { name: 'other', version: '1.0.0' },
    };
    const linked = { c: 'file:packages/other' };
    const before = lockfile({ '': { name: 'root', dependencies: linked }, ...kept });
    const after = lockfile({
      '': { name: 'root', dependencies: { ...linked, ...deps } },
      ...kept,
      ...added,
    });
    expect(findMajorBumps(before, after)).toEqual([]);
  });

  it.each([
    ['an unversioned workspace', { 'packages/c': { name: 'c' } }],
    ['a link whose folder is missing', {}],
  ])('flags a registry major a dependant loads in place of %s', (_case, target) => {
    // The link records no version, so the jump to c@2 is unknown and fails closed.
    const kept = {
      '': { name: 'root', dependencies: { p: '^1.0.0' } },
      'node_modules/c': { link: true, resolved: 'packages/c' },
      ...target,
    };
    const before = lockfile({
      ...kept,
      'node_modules/p': { version: '1.0.0', dependencies: { c: '*' } },
    });
    const after = lockfile({
      ...kept,
      'node_modules/p': { version: '1.1.0', dependencies: { c: '^2.0.0' } },
      'node_modules/p/node_modules/c': { version: '2.0.0' },
    });
    expect(findMajorBumps(before, after)).toEqual([
      { path: 'node_modules/p/node_modules/c', from: undefined, to: '2.0.0' },
    ]);
  });

  it.each([
    [
      'to the registry',
      { 'node_modules/p': { version: '1.0.0', dependencies: { c: '^2.0.0' } } },
      {
        'node_modules/p': { version: '1.1.0', dependencies: { c: '^2.5.0' } },
        'node_modules/p/node_modules/c': { version: '2.5.0' },
      },
      { path: 'node_modules/p/node_modules/c', from: '2.0.0', to: '2.5.0' },
    ],
    [
      'back to the workspace',
      {
        'node_modules/p': { version: '1.0.0', dependencies: { c: '~2.1.0' } },
        'node_modules/p/node_modules/c': { version: '2.1.0' },
      },
      { 'node_modules/p': { version: '1.1.0', dependencies: { c: '^2.0.0' } } },
      { path: 'packages/c', from: '2.1.0', to: '2.0.0' },
    ],
  ])('flags a same-line swap between workspace c and a registry copy of c: %s', (_case, before, after, bump) => {
    // The workspace's version is the project's own, never a release of c.
    const kept = {
      '': { name: 'root', dependencies: { p: '^1.0.0' } },
      'node_modules/c': { link: true, resolved: 'packages/c' },
      'packages/c': { name: 'c', version: '2.0.0' },
    };
    expect(findMajorBumps(lockfile({ ...kept, ...before }), lockfile({ ...kept, ...after }))).toEqual([
      bump,
    ]);
  });

  it.each(['c', 'c-fork'])(
    'flags a new major once a link to workspace %s replaces the npm: alias of c a dependant loaded',
    (name) => {
      // The dependency keeps its name, so it is compared across the swap even
      // when the workspace the link reaches records another package.
      const tree = (p: Record<string, unknown>, nested: Record<string, unknown>): string =>
        lockfile({
          '': { name: 'root', dependencies: { p: '^1.0.0' } },
          'node_modules/legacy': { link: true, resolved: 'packages/c' },
          'node_modules/p': p,
          ...nested,
          'packages/c': { name, version: '2.0.0' },
        });
      const before = tree(
        { version: '1.0.0', dependencies: { legacy: 'npm:c@^1.0.0' } },
        { 'node_modules/p/node_modules/legacy': { name: 'c', version: '1.0.1' } },
      );
      const after = tree({ version: '1.1.0', dependencies: { legacy: 'file:packages/c' } }, {});
      expect(findMajorBumps(before, after)).toEqual([
        { path: 'packages/c', from: '1.0.1', to: '2.0.0' },
      ]);
    },
  );

  it('ignores the root entry', () => {
    const before = lockfile({ '': { name: 'root', version: '1.0.0' } });
    const after = lockfile({ '': { name: 'root', version: '2.0.0' } });
    expect(findMajorBumps(before, after)).toEqual([]);
  });
});

describe('findLoweredPins', () => {
  /** A tree in which `p` and `q` both load `c`, held at 1.0.1, with entries replaced as given. */
  function tree(entries: Record<string, unknown> = {}): string {
    return lockfile({
      '': { name: 'root', dependencies: { p: '^1.0.0', q: '^1.0.0' } },
      'node_modules/p': { version: '1.0.0', dependencies: { c: '^1.0.0' } },
      'node_modules/q': { version: '1.0.0', dependencies: { c: '^1.0.0' } },
      'node_modules/c': { version: '1.0.1' },
      ...entries,
    });
  }

  it('reports a held pin that a parent release moved back in place', () => {
    const after = tree({
      'node_modules/p': { version: '1.1.0', dependencies: { c: '1.0.0' } },
      'node_modules/c': { version: '1.0.0' },
    });

    expect(findLoweredPins(tree(), after, ['c'])).toEqual([{ path: 'node_modules/c', from: '1.0.1', to: '1.0.0' }]);
  });

  it('reports a dependant that now loads an older nested copy while the held copy stays', () => {
    const after = tree({
      'node_modules/p': { version: '1.1.0', dependencies: { c: '1.0.0' } },
      'node_modules/p/node_modules/c': { version: '1.0.0' },
    });

    expect(findLoweredPins(tree(), after, ['c'])).toEqual([
      { path: 'node_modules/p/node_modules/c', from: '1.0.1', to: '1.0.0' },
    ]);
  });

  it.each([
    [
      'that a dependant now loads lower through an npm: alias',
      {
        'node_modules/p': { version: '1.0.0', dependencies: { c: '^1.0.0', q: '^1.0.0' } },
        'node_modules/q': { version: '1.0.0', dependencies: { c: '^1.0.0' } },
        'node_modules/c': { version: '1.0.1' },
      },
      {
        'node_modules/p': { version: '1.1.0', dependencies: { legacy: 'npm:c@1.0.0', q: '^1.0.0' } },
        'node_modules/q': { version: '1.0.0', dependencies: { c: '^1.0.0' } },
        'node_modules/c': { version: '1.0.1' },
        'node_modules/legacy': { name: 'c', version: '1.0.0' },
      },
      ['c'],
      'node_modules/legacy',
    ],
    [
      'held through an npm: alias that a dependant now loads lower by its own name',
      {
        'node_modules/p': { version: '1.0.0', dependencies: { legacy: 'npm:c@^1.0.0' } },
        'node_modules/legacy': { name: 'c', version: '1.0.1' },
      },
      {
        'node_modules/p': { version: '1.1.0', dependencies: { c: '1.0.0' } },
        'node_modules/c': { version: '1.0.0' },
      },
      ['legacy'],
      'node_modules/c',
    ],
    [
      'that an npm: alias now installs lower in place of another package',
      {
        'node_modules/p': { version: '1.0.0', dependencies: { x: 'npm:a@^1.0.0', c: '^1.0.0', q: '^1.0.0' } },
        'node_modules/q': { version: '1.0.0', dependencies: { c: '^1.0.0' } },
        'node_modules/x': { name: 'a', version: '1.0.0' },
        'node_modules/c': { version: '1.0.1' },
      },
      {
        'node_modules/p': { version: '1.1.0', dependencies: { x: 'npm:c@1.0.0', q: '^1.0.0' } },
        'node_modules/q': { version: '1.0.0', dependencies: { c: '^1.0.0' } },
        'node_modules/x': { name: 'c', version: '1.0.0' },
        'node_modules/c': { version: '1.0.1' },
      },
      ['c'],
      'node_modules/x',
    ],
    [
      'that a dependant now loads under a new name below one of two releases it loaded before',
      {
        'node_modules/p': { version: '1.0.0', dependencies: { c: '^1.0.0', old: 'npm:c@1.0.0' } },
        'node_modules/c': { version: '1.0.1' },
        'node_modules/old': { name: 'c', version: '1.0.0' },
      },
      {
        'node_modules/p': { version: '1.1.0', dependencies: { vendor: 'npm:c@1.0.0' } },
        'node_modules/vendor': { name: 'c', version: '1.0.0' },
      },
      ['c'],
      'node_modules/vendor',
    ],
    [
      'that a dependant swapped for a workspace through a link',
      {
        'node_modules/p': { version: '1.0.0', dependencies: { c: '^1.0.1' } },
        'node_modules/p/node_modules/c': { version: '1.0.1' },
        'node_modules/c': { link: true, resolved: 'packages/c' },
        'packages/c': { name: 'c', version: '1.0.0' },
      },
      {
        'node_modules/p': { version: '1.1.0', dependencies: { c: '^1.0.0' } },
        'node_modules/c': { link: true, resolved: 'packages/c' },
        'packages/c': { name: 'c', version: '1.0.0' },
      },
      ['c'],
      'packages/c',
    ],
    [
      'that a dependant swapped for a workspace through a link it also loads another package through',
      {
        'node_modules/p': { version: '1.0.0', dependencies: { a: '^2.0.0', c: '^1.0.1' } },
        'node_modules/a': { version: '2.0.0' },
        'node_modules/c': { version: '1.0.1' },
      },
      {
        'node_modules/p': { version: '1.1.0', dependencies: { a: 'file:packages/shared', c: 'file:packages/shared' } },
        'node_modules/a': { link: true, resolved: 'packages/shared' },
        'node_modules/c': { link: true, resolved: 'packages/shared' },
        'packages/shared': { name: 'shared', version: '1.0.0' },
      },
      ['c'],
      'packages/shared',
    ],
    [
      'that a new dependant loads lower through an npm: alias',
      {
        'node_modules/p': { version: '1.0.0', dependencies: { c: '^1.0.0' } },
        'node_modules/c': { version: '1.0.1' },
      },
      {
        'node_modules/p': { version: '1.1.0', dependencies: { n: '^1.0.0' } },
        'node_modules/n': { version: '1.0.0', dependencies: { legacy: 'npm:c@1.0.0' } },
        'node_modules/legacy': { name: 'c', version: '1.0.0' },
      },
      ['c'],
      'node_modules/legacy',
    ],
    [
      'that a new dependant loads lower once an npm: alias folder installs another package',
      {
        'node_modules/p': { version: '1.0.0', dependencies: { x: 'npm:a@^1.0.0' } },
        'node_modules/x': { name: 'a', version: '1.0.0', dependencies: { c: '1.0.1' } },
        'node_modules/c': { version: '1.0.1' },
      },
      {
        'node_modules/p': { version: '1.1.0', dependencies: { x: 'npm:b@^1.0.0', z: '^1.0.0' } },
        'node_modules/x': { name: 'b', version: '1.0.0', dependencies: { c: '1.0.2' } },
        'node_modules/c': { version: '1.0.2' },
        'node_modules/z': { version: '1.0.0', dependencies: { c: '1.0.0' } },
        'node_modules/z/node_modules/c': { version: '1.0.0' },
      },
      ['c'],
      'node_modules/z/node_modules/c',
    ],
  ])('reports a held pin %s', (_case, before, after, held, path) => {
    const root = { '': { name: 'root', dependencies: { p: '^1.0.0' } } };

    expect(findLoweredPins(lockfile({ ...root, ...before }), lockfile({ ...root, ...after }), held)).toEqual([
      { path, from: '1.0.1', to: '1.0.0' },
    ]);
  });

  it.each([
    ['in its folder', 'node_modules/c'],
    ['nested under it', 'node_modules/w/node_modules/c'],
  ])('reports a held pin its last dependant dropped for a new package that pins an older release %s', (_case, path) => {
    const before = lockfile({
      '': { name: 'root', dependencies: { p: '^1.0.0' } },
      'node_modules/p': { version: '1.0.0', dependencies: { c: '^1.0.0' } },
      'node_modules/c': { version: '1.0.1' },
    });
    const after = lockfile({
      '': { name: 'root', dependencies: { p: '^1.0.0' } },
      'node_modules/p': { version: '1.1.0', dependencies: { w: '^1.0.0' } },
      'node_modules/w': { version: '1.0.0', dependencies: { c: '1.0.0' } },
      [path]: { version: '1.0.0' },
    });

    expect(findLoweredPins(before, after, ['c'])).toEqual([{ path, from: '1.0.1', to: '1.0.0' }]);
  });

  it('reports a held pin its last dependant dropped for a new package that loads an older release the tree already held', () => {
    const before = lockfile({
      '': { name: 'root', dependencies: { p: '^1.0.0', x: '^1.0.0' } },
      'node_modules/p': { version: '1.0.0', dependencies: { c: '^1.0.0' } },
      'node_modules/c': { version: '1.0.1' },
      'node_modules/x': { version: '1.0.0', dependencies: { c: '1.0.0' } },
      'node_modules/x/node_modules/c': { version: '1.0.0' },
    });
    const after = lockfile({
      '': { name: 'root', dependencies: { p: '^1.0.0', x: '^1.0.0' } },
      'node_modules/p': { version: '1.1.0', dependencies: { w: '^1.0.0' } },
      'node_modules/w': { version: '1.0.0', dependencies: { c: '1.0.0' } },
      'node_modules/c': { version: '1.0.0' },
      'node_modules/x': { version: '1.0.0', dependencies: { c: '1.0.0' } },
    });

    expect(findLoweredPins(before, after, ['c'])).toEqual([{ path: 'node_modules/c', from: '1.0.1', to: '1.0.0' }]);
  });

  it('reports a held pin its last dependant dropped for a new package that loads an older major the tree already held', () => {
    const before = lockfile({
      '': { name: 'root', dependencies: { p: '^1.0.0', x: '^1.0.0' } },
      'node_modules/p': { version: '1.0.0', dependencies: { c: '^2.0.0' } },
      'node_modules/p/node_modules/c': { version: '2.0.1' },
      'node_modules/x': { version: '1.0.0', dependencies: { c: '^1.0.0' } },
      'node_modules/c': { version: '1.0.0' },
    });
    const after = lockfile({
      '': { name: 'root', dependencies: { p: '^1.0.0', x: '^1.0.0' } },
      'node_modules/p': { version: '1.1.0', dependencies: { w: '^1.0.0' } },
      'node_modules/w': { version: '1.0.0', dependencies: { c: '^1.0.0' } },
      'node_modules/x': { version: '1.0.0', dependencies: { c: '^1.0.0' } },
      'node_modules/c': { version: '1.0.0' },
    });

    expect(findLoweredPins(before, after, ['c'])).toEqual([{ path: 'node_modules/c', from: '2.0.1', to: '1.0.0' }]);
  });

  it.each([
    [
      'a higher release on its line stays',
      {
        '': { name: 'root', dependencies: { p: '^1.0.0', q: '^1.0.0' } },
        'node_modules/p': { version: '1.0.0', dependencies: { c: '^1.2.0' } },
        'node_modules/c': { version: '1.2.0' },
        'node_modules/q': { version: '1.0.0', dependencies: { c: '~1.0.0' } },
        'node_modules/q/node_modules/c': { version: '1.0.1' },
      },
      {
        '': { name: 'root', dependencies: { p: '^1.0.0', q: '^1.0.0' } },
        'node_modules/p': { version: '1.0.0', dependencies: { c: '^1.2.0' } },
        'node_modules/c': { version: '1.2.0' },
        'node_modules/q': { version: '1.1.0', dependencies: { w: '^1.0.0' } },
        'node_modules/w': { version: '1.0.0', dependencies: { c: '~1.0.0' } },
        'node_modules/w/node_modules/c': { version: '1.0.0' },
      },
    ],
    [
      'another dependant raises its copy above it',
      {
        '': { name: 'root', dependencies: { a: '^1.0.0', p: '^1.0.0' } },
        'node_modules/a': { version: '1.0.0', dependencies: { c: '1.0.0' } },
        'node_modules/a/node_modules/c': { version: '1.0.0' },
        'node_modules/p': { version: '1.0.0', dependencies: { c: '^1.0.0' } },
        'node_modules/c': { version: '1.0.1' },
      },
      {
        '': { name: 'root', dependencies: { a: '^1.0.0', p: '^1.0.0' } },
        'node_modules/a': { version: '1.1.0', dependencies: { c: '1.1.0' } },
        'node_modules/c': { version: '1.1.0' },
        'node_modules/p': { version: '1.1.0', dependencies: { w: '^1.0.0' } },
        'node_modules/w': { version: '1.0.0', dependencies: { c: '1.0.0' } },
        'node_modules/w/node_modules/c': { version: '1.0.0' },
      },
    ],
  ])('reports a held release its last dependant dropped for a new package that pins it lower while %s', (_case, before, after) => {
    expect(findLoweredPins(lockfile(before), lockfile(after), ['c'])).toEqual([
      { path: 'node_modules/w/node_modules/c', from: '1.0.1', to: '1.0.0' },
    ]);
  });

  it.each([
    [
      'stays',
      {
        'node_modules/p/node_modules/w': { version: '2.0.0', dependencies: { c: '^1.0.0' } },
        'node_modules/w': { version: '1.0.0', dependencies: { c: '1.0.0' } },
      },
    ],
    [
      'takes a patch',
      {
        'node_modules/p/node_modules/w': { version: '2.0.0', dependencies: { c: '^1.0.0' } },
        'node_modules/w': { version: '1.0.1', dependencies: { c: '1.0.0' } },
      },
    ],
    [
      'moves under its dependant',
      {
        'node_modules/w': { version: '2.0.0', dependencies: { c: '^1.0.0' } },
        'node_modules/x/node_modules/w': { version: '1.0.0', dependencies: { c: '1.0.0' } },
      },
    ],
  ])('reports a held pin its last dependant dropped for a new major of a package the tree already held, whose old major %s, that loads an older release', (_case, majors) => {
    const before = lockfile({
      '': { name: 'root', dependencies: { p: '^1.0.0', x: '^1.0.0' } },
      'node_modules/p': { version: '1.0.0', dependencies: { c: '^1.0.0' } },
      'node_modules/c': { version: '1.0.1' },
      'node_modules/x': { version: '1.0.0', dependencies: { w: '^1.0.0' } },
      'node_modules/w': { version: '1.0.0', dependencies: { c: '1.0.0' } },
      'node_modules/w/node_modules/c': { version: '1.0.0' },
    });
    const after = lockfile({
      '': { name: 'root', dependencies: { p: '^1.0.0', x: '^1.0.0' } },
      'node_modules/p': { version: '1.1.0', dependencies: { w: '^2.0.0' } },
      'node_modules/c': { version: '1.0.0' },
      'node_modules/x': { version: '1.0.0', dependencies: { w: '^1.0.0' } },
      ...majors,
    });

    expect(findLoweredPins(before, after, ['c'])).toEqual([{ path: 'node_modules/c', from: '1.0.1', to: '1.0.0' }]);
  });

  it('reports a held pin at a version that does not parse once a new dependant loads it', () => {
    const before = lockfile({
      '': { name: 'root', dependencies: { p: '^1.0.0' } },
      'node_modules/p': { version: '1.0.0', dependencies: { c: '*' } },
      'node_modules/c': { version: 'latest' },
    });
    const after = lockfile({
      '': { name: 'root', dependencies: { p: '^1.0.0' } },
      'node_modules/p': { version: '1.1.0', dependencies: { w: '^1.0.0' } },
      'node_modules/w': { version: '1.0.0', dependencies: { c: '1.0.0' } },
      'node_modules/c': { version: '1.0.0' },
    });

    expect(findLoweredPins(before, after, ['c'])).toEqual([{ path: 'node_modules/c', from: 'latest', to: '1.0.0' }]);
  });

  it.each([
    ['first', 'latest', '1.0.0'],
    ['last', '1.0.0', 'latest'],
  ])('reports a held pin a new dependant loads once a lost release that does not parse, listed %s, sits beside a lower one', (_order, underA, underB) => {
    const before = lockfile({
      '': { name: 'root', dependencies: { a: '^1.0.0', b: '^1.0.0' } },
      'node_modules/a': { version: '1.0.0', dependencies: { c: '*' } },
      'node_modules/a/node_modules/c': { version: underA },
      'node_modules/b': { version: '1.0.0', dependencies: { c: '*' } },
      'node_modules/b/node_modules/c': { version: underB },
    });
    const after = lockfile({
      '': { name: 'root', dependencies: { a: '^1.0.0', b: '^1.0.0' } },
      'node_modules/a': { version: '1.1.0', dependencies: { w: '^1.0.0' } },
      'node_modules/b': { version: '1.1.0' },
      'node_modules/c': { version: '2.0.0' },
      'node_modules/w': { version: '1.0.0', dependencies: { c: '^2.0.0' } },
    });

    expect(findLoweredPins(before, after, ['c'])).toEqual([{ path: 'node_modules/c', from: 'latest', to: '2.0.0' }]);
  });

  it('reports a held pin its last dependant dropped for a new package that pins it lower while a link of the held name is removed', () => {
    const before = lockfile({
      '': { name: 'root', dependencies: { a: '^1.0.0' } },
      'node_modules/a': { version: '1.0.0', dependencies: { c: '^1.0.1' } },
      'node_modules/a/node_modules/c': { version: '1.0.1' },
      'node_modules/c': { link: true, resolved: 'packages/c' },
      'packages/c': { version: '0.1.0' },
    });
    const after = lockfile({
      '': { name: 'root', dependencies: { a: '^1.0.0' } },
      'node_modules/a': { version: '1.1.0', dependencies: { w: '^1.0.0' } },
      'node_modules/c': { version: '1.0.0' },
      'node_modules/w': { version: '1.0.0', dependencies: { c: '1.0.0' } },
    });

    expect(findLoweredPins(before, after, ['c'])).toEqual([{ path: 'node_modules/c', from: '1.0.1', to: '1.0.0' }]);
  });

  it('reports a held pin its last dependant dropped for a new package that pins it lower while a copy with no recorded version is removed', () => {
    const before = lockfile({
      '': { name: 'root', dependencies: { a: '^1.0.0', p: '^1.0.0' } },
      'node_modules/p': { version: '1.0.0', dependencies: { c: '^1.0.0' } },
      'node_modules/c': { version: '1.0.1' },
      'node_modules/a': { version: '1.0.0', dependencies: { c: '*' } },
      'node_modules/a/node_modules/c': {},
    });
    const after = lockfile({
      '': { name: 'root', dependencies: { a: '^1.0.0', p: '^1.0.0' } },
      'node_modules/p': { version: '1.1.0', dependencies: { w: '^1.0.0' } },
      'node_modules/w': { version: '1.0.0', dependencies: { c: '1.0.0' } },
      'node_modules/c': { version: '1.0.0' },
      'node_modules/a': { version: '1.1.0' },
    });

    expect(findLoweredPins(before, after, ['c'])).toEqual([{ path: 'node_modules/c', from: '1.0.1', to: '1.0.0' }]);
  });

  it('reports both a held pin its dependant moved back and an older release a new package it added pins', () => {
    const before = lockfile({
      '': { name: 'root', dependencies: { p: '^1.0.0' } },
      'node_modules/p': { version: '1.0.0', dependencies: { c: '^1.0.0' } },
      'node_modules/c': { version: '1.0.1' },
    });
    const after = lockfile({
      '': { name: 'root', dependencies: { p: '^1.0.0' } },
      'node_modules/p': { version: '1.1.0', dependencies: { c: '1.0.0', w: '^1.0.0' } },
      'node_modules/c': { version: '1.0.0' },
      'node_modules/w': { version: '1.0.0', dependencies: { c: '0.9.0' } },
      'node_modules/w/node_modules/c': { version: '0.9.0' },
    });

    expect(findLoweredPins(before, after, ['c'])).toEqual([
      { path: 'node_modules/c', from: '1.0.1', to: '1.0.0' },
      { path: 'node_modules/w/node_modules/c', from: '1.0.1', to: '0.9.0' },
    ]);
  });

  it('reports a held release a dependant loaded through an npm: alias it dropped once a new package pins it lower, while the name it kept rises', () => {
    const before = lockfile({
      '': { name: 'root', dependencies: { p: '^1.0.0' } },
      'node_modules/p': { version: '1.0.0', dependencies: { c: '^1.0.0', 'c-legacy': 'npm:c@^0.9.0' } },
      'node_modules/c': { version: '1.0.1' },
      'node_modules/c-legacy': { name: 'c', version: '0.9.5' },
    });
    const after = lockfile({
      '': { name: 'root', dependencies: { p: '^1.0.0' } },
      'node_modules/p': { version: '1.1.0', dependencies: { c: '^1.0.0', w: '^1.0.0' } },
      'node_modules/c': { version: '1.0.2' },
      'node_modules/w': { version: '1.0.0', dependencies: { c: '0.9.0' } },
      'node_modules/w/node_modules/c': { version: '0.9.0' },
    });

    expect(findLoweredPins(before, after, ['c'])).toEqual([
      { path: 'node_modules/w/node_modules/c', from: '0.9.5', to: '0.9.0' },
    ]);
  });

  it.each([
    ['at another version that does not parse', { version: 'canary-1' }, { version: 'canary-2' }],
    ['at another invalid version whose prerelease has a leading zero', { version: '1.0.0-01' }, { version: '1.0.0-02' }],
    ['at another invalid version whose release numbers have a leading zero', { version: '01.0.0' }, { version: '01.0.1' }],
    ['with no recorded version, like the earlier copy', {}, {}],
  ])('reports a held pin its last dependant dropped for a new copy of a package %s', (_case, earlier, added) => {
    const before = lockfile({
      '': { name: 'root', dependencies: { p: '^1.0.0', x: '^1.0.0' } },
      'node_modules/p': { version: '1.0.0', dependencies: { c: '^1.0.0' } },
      'node_modules/c': { version: '1.0.1' },
      'node_modules/x': { version: '1.0.0', dependencies: { w: '*' } },
      'node_modules/w': { ...earlier, dependencies: { c: '1.0.0' } },
      'node_modules/w/node_modules/c': { version: '1.0.0' },
    });
    const after = lockfile({
      '': { name: 'root', dependencies: { p: '^1.0.0', x: '^1.0.0' } },
      'node_modules/p': { version: '1.1.0', dependencies: { w: '*' } },
      'node_modules/p/node_modules/w': { ...added, dependencies: { c: '^1.0.0' } },
      'node_modules/c': { version: '1.0.0' },
      'node_modules/x': { version: '1.0.0', dependencies: { w: '*' } },
      'node_modules/w': { ...earlier, dependencies: { c: '1.0.0' } },
    });

    expect(findLoweredPins(before, after, ['c'])).toEqual([{ path: 'node_modules/c', from: '1.0.1', to: '1.0.0' }]);
  });

  it('reports a held pin a new copy at an invalid version loads lower than the copy it replaced, beside a copy on its loose release line that never loaded it', () => {
    const before = lockfile({
      '': { name: 'root', dependencies: { a: '^1.0.0', b: '^1.0.0', q: '^1.0.0' } },
      'node_modules/a': { version: '1.0.0', dependencies: { w: '^1.0.0' } },
      'node_modules/w': { version: '1.0.0' },
      'node_modules/b': { version: '1.0.0', dependencies: { w: '^2.0.0' } },
      'node_modules/b/node_modules/w': { version: '2.0.0', dependencies: { c: '*' } },
      'node_modules/c': { version: '2.0.0' },
      'node_modules/q': { version: '1.0.0' },
    });
    const after = lockfile({
      '': { name: 'root', dependencies: { a: '^1.0.0', b: '^1.0.0', q: '^1.0.0' } },
      'node_modules/a': { version: '1.0.0', dependencies: { w: '^1.0.0' } },
      'node_modules/w': { version: '1.0.0' },
      'node_modules/b': { version: '1.1.0' },
      'node_modules/c': { version: '1.0.0' },
      'node_modules/q': { version: '1.1.0', dependencies: { w: '1.0.0-02' } },
      'node_modules/q/node_modules/w': { version: '1.0.0-02', dependencies: { c: '*' } },
    });

    expect(findLoweredPins(before, after, ['c'])).toEqual([{ path: 'node_modules/c', from: '2.0.0', to: '1.0.0' }]);
  });

  it('reports a held pin a copy npm hoists into the folder of an older major loads lower than it did when nested', () => {
    const before = lockfile({
      '': { name: 'root', dependencies: { a: '^1.0.0', b: '^1.0.0' } },
      'node_modules/a': { version: '1.0.0', dependencies: { w: '^1.0.0' } },
      'node_modules/w': { version: '1.0.0' },
      'node_modules/b': { version: '1.0.0', dependencies: { w: '^2.0.0' } },
      'node_modules/b/node_modules/w': { version: '2.0.0', dependencies: { c: '*' } },
      'node_modules/c': { version: '2.0.0' },
    });
    const after = lockfile({
      '': { name: 'root', dependencies: { a: '^1.0.0', b: '^1.0.0' } },
      'node_modules/a': { version: '1.1.0' },
      'node_modules/b': { version: '1.0.0', dependencies: { w: '^2.0.0' } },
      'node_modules/w': { version: '2.0.0', dependencies: { c: '*' } },
      'node_modules/c': { version: '1.0.0' },
    });

    expect(findLoweredPins(before, after, ['c'])).toEqual([{ path: 'node_modules/c', from: '2.0.0', to: '1.0.0' }]);
  });

  it('reports a held pin a new copy loads lower than the copy at its version the project loaded through an npm: alias it dropped', () => {
    const before = lockfile({
      '': { name: 'root', dependencies: { w: '^1.0.0', 'w-next': 'npm:w@^2.0.0', q: '^1.0.0' } },
      'node_modules/w': { version: '1.0.0' },
      'node_modules/w-next': { name: 'w', version: '2.0.0', dependencies: { c: '*' } },
      'node_modules/c': { version: '2.0.0' },
      'node_modules/q': { version: '1.0.0' },
    });
    const after = lockfile({
      '': { name: 'root', dependencies: { w: '^1.0.0', q: '^1.0.0' } },
      'node_modules/w': { version: '1.0.0' },
      'node_modules/c': { version: '1.0.0' },
      'node_modules/q': { version: '1.1.0', dependencies: { w: '^2.0.0' } },
      'node_modules/q/node_modules/w': { version: '2.0.0', dependencies: { c: '*' } },
    });

    expect(findLoweredPins(before, after, ['c'])).toEqual([{ path: 'node_modules/c', from: '2.0.0', to: '1.0.0' }]);
  });

  it('reports a held pin its last dependant dropped for a new copy below it while a new package bundles that release', () => {
    const before = lockfile({
      '': { name: 'root', dependencies: { x: '^1.0.0', q: '^1.0.0', r: '^1.0.0' } },
      'node_modules/x': { version: '1.0.0', dependencies: { c: '^2.0.0' } },
      'node_modules/c': { version: '2.0.0' },
      'node_modules/q': { version: '1.0.0' },
      'node_modules/r': { version: '1.0.0' },
    });
    const after = lockfile({
      '': { name: 'root', dependencies: { x: '^1.0.0', q: '^1.0.0', r: '^1.0.0' } },
      'node_modules/x': { version: '1.1.0' },
      'node_modules/q': { version: '1.1.0', dependencies: { c: '1.0.0' } },
      'node_modules/c': { version: '1.0.0' },
      'node_modules/r': { version: '1.1.0', dependencies: { c: '^2.0.0' } },
      'node_modules/r/node_modules/c': { version: '2.0.0', inBundle: true },
    });

    expect(findLoweredPins(before, after, ['c'])).toEqual([{ path: 'node_modules/c', from: '2.0.0', to: '1.0.0' }]);
  });

  it.each([
    ['an abandoned release that parses', ['2.0.0', '1.0.0-01'], '2.0.0'],
    ['another abandoned invalid version listed after it', ['1.0.0-01', '1.0.0-02'], '1.0.0-02'],
    ['another abandoned invalid version listed before it', ['1.0.0-02', '1.0.0-01'], '1.0.0-02'],
  ])('reports a new bundled copy at an abandoned invalid version below %s', (_case, [first, second], from) => {
    const before = lockfile({
      '': { name: 'root', dependencies: { x: '^1.0.0', y: '^1.0.0', q: '^1.0.0' } },
      'node_modules/x': { version: '1.0.0', dependencies: { c: first } },
      'node_modules/x/node_modules/c': { version: first },
      'node_modules/y': { version: '1.0.0', dependencies: { c: second } },
      'node_modules/y/node_modules/c': { version: second },
      'node_modules/q': { version: '1.0.0' },
    });
    const after = lockfile({
      '': { name: 'root', dependencies: { x: '^1.0.0', y: '^1.0.0', q: '^1.0.0' } },
      'node_modules/x': { version: '1.1.0' },
      'node_modules/y': { version: '1.1.0' },
      'node_modules/q': { version: '1.1.0', dependencies: { c: '1.0.0-01' } },
      'node_modules/q/node_modules/c': { version: '1.0.0-01', inBundle: true },
    });

    expect(findLoweredPins(before, after, ['c'])).toEqual([
      { path: 'node_modules/q/node_modules/c', from, to: '1.0.0-01' },
    ]);
  });

  it.each([
    ['the lower listed first', ['2.0.0', '3.0.0'], '3.0.0'],
    ['an invalid version listed first', ['1.0.0-02', '3.0.0'], '1.0.0-02'],
    ['an invalid version listed last', ['3.0.0', '1.0.0-02'], '1.0.0-02'],
  ])('reports a new copy below two abandoned releases, %s, as moved back from the highest', (_case, [first, second], from) => {
    const before = lockfile({
      '': { name: 'root', dependencies: { x: '^1.0.0', y: '^1.0.0', q: '^1.0.0' } },
      'node_modules/x': { version: '1.0.0', dependencies: { c: first } },
      'node_modules/x/node_modules/c': { version: first },
      'node_modules/y': { version: '1.0.0', dependencies: { c: second } },
      'node_modules/y/node_modules/c': { version: second },
      'node_modules/q': { version: '1.0.0' },
    });
    const after = lockfile({
      '': { name: 'root', dependencies: { x: '^1.0.0', y: '^1.0.0', q: '^1.0.0' } },
      'node_modules/x': { version: '1.1.0' },
      'node_modules/y': { version: '1.1.0' },
      'node_modules/q': { version: '1.1.0', dependencies: { c: '1.0.0' } },
      'node_modules/c': { version: '1.0.0' },
    });

    expect(findLoweredPins(before, after, ['c'])).toEqual([{ path: 'node_modules/c', from, to: '1.0.0' }]);
  });

  it('reports an older release a new package nests once a copy with no recorded version that loaded the held release gives way to a new major', () => {
    const before = lockfile({
      '': { name: 'root', dependencies: { a: '^1.0.0', q: '^1.0.0' } },
      'node_modules/a': { version: '1.0.0', dependencies: { x: '*' } },
      'node_modules/x': { dependencies: { c: '^1.0.0' } },
      'node_modules/c': { version: '1.0.1' },
      'node_modules/q': { version: '1.0.0' },
    });
    const after = lockfile({
      '': { name: 'root', dependencies: { a: '^1.0.0', q: '^1.0.0' } },
      'node_modules/a': { version: '1.1.0', dependencies: { x: '^2.0.0' } },
      'node_modules/x': { version: '2.0.0', dependencies: { c: '^1.1.0' } },
      'node_modules/c': { version: '1.1.0' },
      'node_modules/q': { version: '1.1.0', dependencies: { w: '^1.0.0' } },
      'node_modules/w': { version: '1.0.0', dependencies: { c: '1.0.0' } },
      'node_modules/w/node_modules/c': { version: '1.0.0' },
    });

    expect(findLoweredPins(before, after, ['c'])).toEqual([
      { path: 'node_modules/w/node_modules/c', from: '1.0.1', to: '1.0.0' },
    ]);
  });

  it('reports a held pin its last dependant dropped while a copy at another version that does not parse takes its folder', () => {
    const before = lockfile({
      '': { name: 'root', dependencies: { a: '^1.0.0', b: '^1.0.0' } },
      'node_modules/a': { version: '1.0.0', dependencies: { x: '*' } },
      'node_modules/x': { version: 'canary-1', dependencies: { c: '^1.0.0' } },
      'node_modules/c': { version: '1.0.1' },
      'node_modules/b': { version: '1.0.0', dependencies: { x: 'canary-2' } },
      'node_modules/b/node_modules/x': { version: 'canary-2', dependencies: { c: '^1.1.0' } },
      'node_modules/b/node_modules/c': { version: '1.1.0' },
    });
    const after = lockfile({
      '': { name: 'root', dependencies: { a: '^1.0.0', b: '^1.0.0' } },
      'node_modules/a': { version: '1.1.0', dependencies: { w: '^1.0.0' } },
      'node_modules/w': { version: '1.0.0', dependencies: { c: '1.0.0' } },
      'node_modules/w/node_modules/c': { version: '1.0.0' },
      'node_modules/b': { version: '1.0.0', dependencies: { x: 'canary-2' } },
      'node_modules/x': { version: 'canary-2', dependencies: { c: '^1.1.0' } },
      'node_modules/c': { version: '1.1.0' },
    });

    expect(findLoweredPins(before, after, ['c'])).toEqual([
      { path: 'node_modules/w/node_modules/c', from: '1.0.1', to: '1.0.0' },
    ]);
  });

  it('reports a held pin its last dependant dropped while another copy of it hoists unchanged into the folder another major left', () => {
    const before = lockfile({
      '': { name: 'root', dependencies: { a: '^1.0.0', b: '^1.0.0', r: '^1.0.0' } },
      'node_modules/r': { version: '1.0.0', dependencies: { x: '^2.0.0' } },
      'node_modules/x': { version: '2.0.0' },
      'node_modules/a': { version: '1.0.0', dependencies: { x: '^1.0.0' } },
      'node_modules/a/node_modules/x': { version: '1.0.0', dependencies: { c: '^1.0.0' } },
      'node_modules/c': { version: '1.0.1' },
      'node_modules/b': { version: '1.0.0', dependencies: { x: '^1.1.0' } },
      'node_modules/b/node_modules/x': { version: '1.1.0', dependencies: { c: '^1.1.0' } },
      'node_modules/b/node_modules/c': { version: '1.1.0' },
    });
    const after = lockfile({
      '': { name: 'root', dependencies: { a: '^1.0.0', b: '^1.0.0', r: '^1.0.0' } },
      'node_modules/r': { version: '1.1.0' },
      'node_modules/a': { version: '1.1.0', dependencies: { w: '^1.0.0' } },
      'node_modules/w': { version: '1.0.0', dependencies: { c: '1.0.0' } },
      'node_modules/w/node_modules/c': { version: '1.0.0' },
      'node_modules/b': { version: '1.0.0', dependencies: { x: '^1.1.0' } },
      'node_modules/x': { version: '1.1.0', dependencies: { c: '^1.1.0' } },
      'node_modules/c': { version: '1.1.0' },
    });

    expect(findLoweredPins(before, after, ['c'])).toEqual([
      { path: 'node_modules/w/node_modules/c', from: '1.0.1', to: '1.0.0' },
    ]);
  });

  it('reports a held pin a dependant swapped for a workspace, whatever the workspace version', () => {
    const before = lockfile({
      '': { name: 'root', dependencies: { p: '^1.0.0' } },
      'node_modules/p': { version: '1.0.0', dependencies: { c: '^1.0.1' } },
      'node_modules/p/node_modules/c': { version: '1.0.1' },
      'node_modules/c': { link: true, resolved: 'packages/c' },
      'packages/c': { name: 'c', version: '2.0.0' },
    });
    const after = lockfile({
      '': { name: 'root', dependencies: { p: '^1.0.0' } },
      'node_modules/p': { version: '1.1.0', dependencies: { c: '*' } },
      'node_modules/c': { link: true, resolved: 'packages/c' },
      'packages/c': { name: 'c', version: '2.0.0' },
    });

    expect(findLoweredPins(before, after, ['c'])).toEqual([{ path: 'packages/c', from: '1.0.1', to: '2.0.0' }]);
  });

  it.each([
    [
      'npm only hoisted an existing copy into it, which the lockfiles cannot tell apart from a swapped dependency',
      {
        '': { name: 'root', dependencies: { p: '^1.0.0', a: '^1.0.0' } },
        'node_modules/p': { version: '1.0.0', dependencies: { x: '^2.0.0' } },
        'node_modules/x': { version: '2.0.0', dependencies: { c: '^1.0.1' } },
        'node_modules/c': { version: '1.0.1' },
        'node_modules/a': { version: '1.0.0', dependencies: { x: '^1.0.0' } },
        'node_modules/a/node_modules/x': { version: '1.0.0', dependencies: { c: '1.0.0' } },
        'node_modules/a/node_modules/x/node_modules/c': { version: '1.0.0' },
      },
      {
        '': { name: 'root', dependencies: { p: '^1.0.0', a: '^1.0.0' } },
        'node_modules/p': { version: '1.1.0' },
        'node_modules/a': { version: '1.0.0', dependencies: { x: '^1.0.0' } },
        'node_modules/x': { version: '1.0.0', dependencies: { c: '1.0.0' } },
        'node_modules/c': { version: '1.0.0' },
      },
    ],
    [
      'a dependant of the earlier occupant now reaches the new major through a loader that kept its folder',
      {
        '': { name: 'root', dependencies: { p: '^1.0.0', b: '^1.0.0' } },
        'node_modules/p': { version: '1.0.0', dependencies: { m: '^1.1.0' } },
        'node_modules/m': { version: '1.1.0', dependencies: { x: '^2.0.0' } },
        'node_modules/m/node_modules/x': { version: '2.0.0', dependencies: { c: '1.0.0' } },
        'node_modules/m/node_modules/x/node_modules/c': { version: '1.0.0' },
        'node_modules/b': { version: '1.0.0', dependencies: { m: '^1.0.0' } },
        'node_modules/b/node_modules/m': { version: '1.0.0', dependencies: { x: '^1.0.0' } },
        'node_modules/x': { version: '1.0.0', dependencies: { c: '^1.0.0' } },
        'node_modules/c': { version: '1.0.1' },
      },
      {
        '': { name: 'root', dependencies: { p: '^1.0.0', b: '^1.0.0' } },
        'node_modules/p': { version: '1.0.0', dependencies: { m: '^1.1.0' } },
        'node_modules/b': { version: '1.0.0', dependencies: { m: '^1.0.0' } },
        'node_modules/m': { version: '1.2.0', dependencies: { x: '^2.1.0' } },
        'node_modules/x': { version: '2.1.0', dependencies: { c: '1.0.0' } },
        'node_modules/c': { version: '1.0.0' },
      },
    ],
    [
      'a dependant swapped the earlier occupant for a new package that nests the new major',
      {
        '': { name: 'root', dependencies: { p: '^1.0.0', b: '^1.0.0' } },
        'node_modules/p': { version: '1.0.0', dependencies: { m: '^1.1.0' } },
        'node_modules/m': { version: '1.1.0', dependencies: { x: '^2.0.0' } },
        'node_modules/m/node_modules/x': { version: '2.0.0', dependencies: { c: '1.0.0' } },
        'node_modules/m/node_modules/x/node_modules/c': { version: '1.0.0' },
        'node_modules/b': { version: '1.0.0', dependencies: { x: '^1.0.0' } },
        'node_modules/x': { version: '1.0.0', dependencies: { c: '^1.0.0' } },
        'node_modules/c': { version: '1.0.1' },
      },
      {
        '': { name: 'root', dependencies: { p: '^1.0.0', b: '^1.0.0' } },
        'node_modules/p': { version: '1.0.0', dependencies: { m: '^1.1.0' } },
        'node_modules/m': { version: '1.2.0', dependencies: { x: '^2.1.0' } },
        'node_modules/x': { version: '2.1.0', dependencies: { c: '1.0.0' } },
        'node_modules/c': { version: '1.0.0' },
        'node_modules/b': { version: '1.1.0', dependencies: { w: '^1.0.0' } },
        'node_modules/w': { version: '1.0.0', dependencies: { x: '~2.0.0' } },
        'node_modules/w/node_modules/x': { version: '2.0.0', dependencies: { c: '1.0.0' } },
      },
    ],
  ])(
    'reports a held pin below the release that the earlier occupant of a folder another major left loaded, when %s',
    (_case, before, after) => {
      expect(findLoweredPins(lockfile(before), lockfile(after), ['c'])).toEqual([
        { path: 'node_modules/c', from: '1.0.1', to: '1.0.0' },
      ]);
    },
  );

  it.each([
    [
      'a held copy moved under its dependant while another release line rises into its folder',
      {
        '': { name: 'root', dependencies: { a: '^1.0.0', x: '^1.0.0' } },
        'node_modules/a': { version: '1.0.0', dependencies: { c: '1.0.0' } },
        'node_modules/a/node_modules/c': { version: '1.0.0' },
        'node_modules/x': { version: '1.0.0', dependencies: { c: '^2.0.0' } },
        'node_modules/c': { version: '2.0.1' },
      },
      {
        '': { name: 'root', dependencies: { a: '^1.0.0', x: '^1.0.0' } },
        'node_modules/a': { version: '1.1.0', dependencies: { c: '1.1.0' } },
        'node_modules/c': { version: '1.1.0' },
        'node_modules/x': { version: '1.0.0', dependencies: { c: '^2.0.0' } },
        'node_modules/x/node_modules/c': { version: '2.0.1' },
      },
    ],
    [
      'a held copy hoisted while a new package nests an older copy and the dependant of the major that left its folder moved up',
      {
        '': { name: 'root', dependencies: { a: '^1.0.0', y: '^1.0.0' } },
        'node_modules/a': { version: '1.0.0', dependencies: { c: '^1.0.0' } },
        'node_modules/a/node_modules/c': { version: '1.0.1' },
        'node_modules/y': { version: '1.0.0', dependencies: { c: '^2.0.0' } },
        'node_modules/c': { version: '2.0.0' },
      },
      {
        '': { name: 'root', dependencies: { a: '^1.0.0', y: '^1.0.0' } },
        'node_modules/a': { version: '1.0.0', dependencies: { c: '^1.0.0' } },
        'node_modules/c': { version: '1.0.1' },
        'node_modules/y': { version: '1.1.0', dependencies: { c: '^3.0.0', w: '^1.0.0' } },
        'node_modules/y/node_modules/c': { version: '3.0.0' },
        'node_modules/w': { version: '1.0.0', dependencies: { c: '1.0.0' } },
        'node_modules/w/node_modules/c': { version: '1.0.0' },
      },
    ],
    [
      'a held copy nothing loads any more while another release line rises into its folder',
      {
        '': { name: 'root', dependencies: { a: '^1.0.0', x: '^1.0.0' } },
        'node_modules/a': { version: '1.0.0', dependencies: { c: '1.0.0' } },
        'node_modules/a/node_modules/c': { version: '1.0.0' },
        'node_modules/x': { version: '1.0.0', dependencies: { c: '^2.0.0' } },
        'node_modules/c': { version: '2.0.1' },
      },
      {
        '': { name: 'root', dependencies: { a: '^1.0.0', x: '^1.0.0' } },
        'node_modules/a': { version: '1.1.0', dependencies: { c: '1.1.0' } },
        'node_modules/c': { version: '1.1.0' },
        'node_modules/x': { version: '1.1.0' },
      },
    ],
    [
      'a removed link of the held name while the held copy rises',
      {
        '': { name: 'root', dependencies: { q: '^1.0.0' } },
        'node_modules/c': { link: true, resolved: 'packages/c' },
        'packages/c': { version: '0.1.0' },
        'node_modules/q': { version: '1.0.0', dependencies: { c: '^1.0.0' } },
        'node_modules/q/node_modules/c': { version: '1.0.1' },
      },
      {
        '': { name: 'root', dependencies: { q: '^1.0.0' } },
        'node_modules/q': { version: '1.0.0', dependencies: { c: '^1.0.0' } },
        'node_modules/q/node_modules/c': { version: '1.0.2' },
      },
    ],
    [
      'an older copy a dependant present before raises while the held top falls',
      {
        '': { name: 'root', dependencies: { a: '^1.0.0', p: '^1.0.0' } },
        'node_modules/a': { version: '1.0.0', dependencies: { c: '1.0.0' } },
        'node_modules/a/node_modules/c': { version: '1.0.0' },
        'node_modules/p': { version: '1.0.0', dependencies: { c: '^1.0.0' } },
        'node_modules/c': { version: '1.0.5' },
      },
      {
        '': { name: 'root', dependencies: { a: '^1.0.0', p: '^1.0.0' } },
        'node_modules/a': { version: '1.1.0', dependencies: { c: '1.0.3' } },
        'node_modules/c': { version: '1.0.3' },
        'node_modules/p': { version: '1.1.0' },
      },
    ],
    [
      'a dependant npm moved into the folder another major of it left, which loads the release it loaded before',
      {
        '': { name: 'root', dependencies: { p: '^1.0.0', y: '^1.0.0' } },
        'node_modules/p': { version: '1.0.0', dependencies: { c: '^1.0.0', x: '^2.0.0' } },
        'node_modules/c': { version: '1.0.1' },
        'node_modules/x': { version: '2.0.0' },
        'node_modules/y': { version: '1.0.0', dependencies: { x: '^1.0.0' } },
        'node_modules/y/node_modules/x': { version: '1.0.0', dependencies: { c: '1.0.0' } },
        'node_modules/y/node_modules/x/node_modules/c': { version: '1.0.0' },
      },
      {
        '': { name: 'root', dependencies: { p: '^1.0.0', y: '^1.0.0' } },
        'node_modules/p': { version: '1.1.0' },
        'node_modules/c': { version: '1.0.0' },
        'node_modules/x': { version: '1.0.0', dependencies: { c: '1.0.0' } },
        'node_modules/y': { version: '1.0.0', dependencies: { x: '^1.0.0' } },
      },
    ],
    [
      'a dependant npm moved onto a new release line in place, which loads the release it loaded before',
      {
        '': { name: 'root', dependencies: { p: '^1.0.0', a: '^1.0.0' } },
        'node_modules/p': { version: '1.0.0', dependencies: { c: '^1.0.0' } },
        'node_modules/c': { version: '1.0.5' },
        'node_modules/a': { version: '1.0.0', dependencies: { x: '^0.1.0' } },
        'node_modules/x': { version: '0.1.0', dependencies: { c: '1.0.0' } },
        'node_modules/x/node_modules/c': { version: '1.0.0' },
      },
      {
        '': { name: 'root', dependencies: { p: '^1.0.0', a: '^1.0.0' } },
        'node_modules/p': { version: '1.1.0' },
        'node_modules/a': { version: '1.1.0', dependencies: { x: '^0.2.0' } },
        'node_modules/x': { version: '0.2.0', dependencies: { c: '1.0.0' } },
        'node_modules/c': { version: '1.0.0' },
      },
    ],
    [
      'a dependant npm moved onto a new release line in place, which raised the held release, while a new package nests an older one',
      {
        '': { name: 'root', dependencies: { a: '^1.0.0', q: '^1.0.0' } },
        'node_modules/a': { version: '1.0.0', dependencies: { x: '^0.1.0' } },
        'node_modules/x': { version: '0.1.0', dependencies: { c: '~1.0.0' } },
        'node_modules/c': { version: '1.0.5' },
        'node_modules/q': { version: '1.0.0' },
      },
      {
        '': { name: 'root', dependencies: { a: '^1.0.0', q: '^1.0.0' } },
        'node_modules/a': { version: '1.1.0', dependencies: { x: '^0.2.0' } },
        'node_modules/x': { version: '0.2.0', dependencies: { c: '^1.1.0' } },
        'node_modules/c': { version: '1.1.0' },
        'node_modules/q': { version: '1.1.0', dependencies: { w: '^1.0.0' } },
        'node_modules/w': { version: '1.0.0', dependencies: { c: '1.0.0' } },
        'node_modules/w/node_modules/c': { version: '1.0.0' },
      },
    ],
    [
      'a dependant npm moved in place off a version that does not parse, which raised the held release, while a new package nests an older one',
      {
        '': { name: 'root', dependencies: { a: '^1.0.0', b: '^1.0.0', q: '^1.0.0' } },
        'node_modules/a': { version: '1.0.0', dependencies: { x: '*' } },
        'node_modules/x': { version: 'canary-1', dependencies: { c: '^1.0.0' } },
        'node_modules/c': { version: '1.0.1' },
        'node_modules/b': { version: '1.0.0', dependencies: { x: 'canary-2' } },
        'node_modules/b/node_modules/x': { version: 'canary-2' },
        'node_modules/q': { version: '1.0.0' },
      },
      {
        '': { name: 'root', dependencies: { a: '^1.0.0', b: '^1.0.0', q: '^1.0.0' } },
        'node_modules/a': { version: '1.1.0', dependencies: { x: '^2.0.0' } },
        'node_modules/x': { version: '2.0.0', dependencies: { c: '^1.1.0' } },
        'node_modules/c': { version: '1.1.0' },
        'node_modules/b': { version: '1.0.0', dependencies: { x: 'canary-2' } },
        'node_modules/b/node_modules/x': { version: 'canary-2' },
        'node_modules/q': { version: '1.1.0', dependencies: { w: '^1.0.0' } },
        'node_modules/w': { version: '1.0.0', dependencies: { c: '1.0.0' } },
        'node_modules/w/node_modules/c': { version: '1.0.0' },
      },
    ],
    [
      'a dependant npm gave its own copy of a package that stays on the same line, which loads the release it loaded before',
      {
        '': { name: 'root', dependencies: { p: '^1.0.0', a: '^1.0.0', b: '^1.0.0' } },
        'node_modules/p': { version: '1.0.0', dependencies: { c: '^1.0.0' } },
        'node_modules/c': { version: '1.0.5' },
        'node_modules/a': { version: '1.0.0', dependencies: { x: '1.0.0' } },
        'node_modules/b': { version: '1.0.0', dependencies: { x: '^1.0.0' } },
        'node_modules/x': { version: '1.0.0', dependencies: { c: '1.0.0' } },
        'node_modules/x/node_modules/c': { version: '1.0.0' },
      },
      {
        '': { name: 'root', dependencies: { p: '^1.0.0', a: '^1.0.0', b: '^1.0.0' } },
        'node_modules/p': { version: '1.1.0' },
        'node_modules/a': { version: '1.0.0', dependencies: { x: '1.0.0' } },
        'node_modules/b': { version: '1.1.0', dependencies: { x: '^1.1.0' } },
        'node_modules/b/node_modules/x': { version: '1.1.0', dependencies: { c: '1.0.0' } },
        'node_modules/x': { version: '1.0.0', dependencies: { c: '1.0.0' } },
        'node_modules/c': { version: '1.0.0' },
      },
    ],
    [
      'a dependant npm moved onto a new release line in the folder another major of it left, which loads the release it loaded before',
      {
        '': { name: 'root', dependencies: { p: '^1.0.0', a: '^1.0.0' } },
        'node_modules/p': { version: '1.0.0', dependencies: { c: '^1.0.0', x: '^2.0.0' } },
        'node_modules/c': { version: '1.0.5' },
        'node_modules/x': { version: '2.0.0' },
        'node_modules/a': { version: '1.0.0', dependencies: { x: '^0.1.0' } },
        'node_modules/a/node_modules/x': { version: '0.1.0', dependencies: { c: '1.0.0' } },
        'node_modules/a/node_modules/x/node_modules/c': { version: '1.0.0' },
      },
      {
        '': { name: 'root', dependencies: { p: '^1.0.0', a: '^1.0.0' } },
        'node_modules/p': { version: '1.1.0' },
        'node_modules/a': { version: '1.1.0', dependencies: { x: '^0.2.0' } },
        'node_modules/x': { version: '0.2.0', dependencies: { c: '1.0.0' } },
        'node_modules/c': { version: '1.0.0' },
      },
    ],
    [
      'a held copy the root still loads while a dependant drops a higher release',
      {
        '': { name: 'root', dependencies: { c: '1.0.0', p: '^1.0.0' } },
        'node_modules/c': { version: '1.0.0' },
        'node_modules/p': { version: '1.0.0', dependencies: { c: '^1.0.1' } },
        'node_modules/p/node_modules/c': { version: '1.0.1' },
      },
      {
        '': { name: 'root', dependencies: { c: '1.0.0', p: '^1.0.0' } },
        'node_modules/c': { version: '1.0.0' },
        'node_modules/p': { version: '1.1.0' },
      },
    ],
    [
      'an older copy a new package nests while a dependant that keeps its folder and release line moves up from the held release, though another copy of it sat at its new version',
      {
        '': { name: 'root', dependencies: { a: '^1.0.0', b: '^1.0.0', q: '^1.0.0' } },
        'node_modules/a': { version: '1.0.0', dependencies: { x: '^1.0.0' } },
        'node_modules/x': { version: '1.0.0', dependencies: { c: '^1.0.0' } },
        'node_modules/c': { version: '1.0.1' },
        'node_modules/b': { version: '1.0.0', dependencies: { x: '1.0.5' } },
        'node_modules/b/node_modules/x': { version: '1.0.5' },
        'node_modules/q': { version: '1.0.0' },
      },
      {
        '': { name: 'root', dependencies: { a: '^1.0.0', b: '^1.0.0', q: '^1.0.0' } },
        'node_modules/a': { version: '1.0.0', dependencies: { x: '^1.0.0' } },
        'node_modules/x': { version: '1.0.5', dependencies: { c: '^1.1.0' } },
        'node_modules/c': { version: '1.1.0' },
        'node_modules/b': { version: '1.0.0', dependencies: { x: '1.0.5' } },
        'node_modules/q': { version: '1.1.0', dependencies: { w: '^1.0.0' } },
        'node_modules/w': { version: '1.0.0', dependencies: { c: '1.0.0' } },
        'node_modules/w/node_modules/c': { version: '1.0.0' },
      },
    ],
    [
      'a workspace a new dependant loads once the held release is dropped, since a workspace holds no release',
      {
        '': { name: 'root', dependencies: { p: '^1.0.0' } },
        'node_modules/p': { version: '1.0.0', dependencies: { c: '^1.0.1' } },
        'node_modules/p/node_modules/c': { version: '1.0.1' },
        'node_modules/c': { link: true, resolved: 'packages/c' },
        'packages/c': { name: 'c', version: '1.0.0' },
      },
      {
        '': { name: 'root', dependencies: { p: '^1.0.0' } },
        'node_modules/p': { version: '1.1.0', dependencies: { n: '^1.0.0' } },
        'node_modules/n': { version: '1.0.0', dependencies: { c: '^1.0.0' } },
        'node_modules/c': { link: true, resolved: 'packages/c' },
        'packages/c': { name: 'c', version: '1.0.0' },
      },
    ],
    [
      'an older copy a new package loads while a dependant raises the held release through an npm: alias',
      {
        '': { name: 'root', dependencies: { p: '^1.0.0' } },
        'node_modules/p': { version: '1.0.0', dependencies: { c: '^1.0.0' } },
        'node_modules/c': { version: '1.0.1' },
      },
      {
        '': { name: 'root', dependencies: { p: '^1.0.0' } },
        'node_modules/p': { version: '1.1.0', dependencies: { vendor: 'npm:c@^1.0.2', w: '^1.0.0' } },
        'node_modules/vendor': { name: 'c', version: '1.0.2' },
        'node_modules/w': { version: '1.0.0', dependencies: { c: '1.0.0' } },
        'node_modules/c': { version: '1.0.0' },
      },
    ],
    [
      'an older copy a new package nests while the held copy stays for another new package',
      {
        '': { name: 'root', dependencies: { p: '^1.0.0' } },
        'node_modules/p': { version: '1.0.0', dependencies: { c: '^1.0.0' } },
        'node_modules/c': { version: '1.0.1' },
      },
      {
        '': { name: 'root', dependencies: { p: '^1.0.0' } },
        'node_modules/p': { version: '1.1.0', dependencies: { m: '^1.0.0', n: '^1.0.0' } },
        'node_modules/c': { version: '1.0.1' },
        'node_modules/m': { version: '1.0.0', dependencies: { c: '1.0.0' } },
        'node_modules/m/node_modules/c': { version: '1.0.0' },
        'node_modules/n': { version: '1.0.0', dependencies: { c: '^1.0.0' } },
      },
    ],
    [
      'a dependant that now loads the held release through an npm: alias',
      {
        '': { name: 'root', dependencies: { p: '^1.0.0' } },
        'node_modules/p': { version: '1.0.0', dependencies: { c: '^1.0.0' } },
        'node_modules/c': { version: '1.0.1' },
      },
      {
        '': { name: 'root', dependencies: { p: '^1.0.0' } },
        'node_modules/p': { version: '1.1.0', dependencies: { legacy: 'npm:c@^1.0.1' } },
        'node_modules/legacy': { name: 'c', version: '1.0.1' },
      },
    ],
    [
      'the held release an npm: alias now installs in place of a higher release of another package',
      {
        '': { name: 'root', dependencies: { p: '^1.0.0', q: '^1.0.0' } },
        'node_modules/p': { version: '1.0.0', dependencies: { x: 'npm:a@^5.0.0' } },
        'node_modules/x': { name: 'a', version: '5.0.0' },
        'node_modules/q': { version: '1.0.0', dependencies: { c: '^1.0.0' } },
        'node_modules/c': { version: '1.0.1' },
      },
      {
        '': { name: 'root', dependencies: { p: '^1.0.0', q: '^1.0.0' } },
        'node_modules/p': { version: '1.1.0', dependencies: { x: 'npm:c@^1.0.1' } },
        'node_modules/x': { name: 'c', version: '1.0.1' },
        'node_modules/q': { version: '1.0.0', dependencies: { c: '^1.0.0' } },
        'node_modules/c': { version: '1.0.1' },
      },
    ],
    [
      'a held package a dependant swapped for another package under the same name',
      {
        '': { name: 'root', dependencies: { p: '^1.0.0' } },
        'node_modules/p': { version: '1.0.0', dependencies: { c: '^1.0.0' } },
        'node_modules/c': { version: '1.0.1' },
      },
      {
        '': { name: 'root', dependencies: { p: '^1.0.0' } },
        'node_modules/p': { version: '1.1.0', dependencies: { c: 'npm:d@1.0.0' } },
        'node_modules/c': { name: 'd', version: '1.0.0' },
      },
    ],
    [
      'a package an npm: alias folder now installs that nests the held package lower beside the held copy',
      {
        '': { name: 'root', dependencies: { p: '^1.0.0', q: '^1.0.0' } },
        'node_modules/p': { version: '1.0.0', dependencies: { x: 'npm:a@^1.0.0' } },
        'node_modules/x': { name: 'a', version: '1.0.0', dependencies: { c: '1.0.1' } },
        'node_modules/q': { version: '1.0.0', dependencies: { c: '^1.0.0' } },
        'node_modules/c': { version: '1.0.1' },
      },
      {
        '': { name: 'root', dependencies: { p: '^1.0.0', q: '^1.0.0' } },
        'node_modules/p': { version: '1.1.0', dependencies: { x: 'npm:b@^1.0.0' } },
        'node_modules/x': { name: 'b', version: '1.0.0', dependencies: { c: '1.0.0' } },
        'node_modules/x/node_modules/c': { version: '1.0.0' },
        'node_modules/q': { version: '1.0.0', dependencies: { c: '^1.0.0' } },
        'node_modules/c': { version: '1.0.1' },
      },
    ],
    [
      'a copy of the package a held folder is named after when that folder installs another package',
      {
        '': { name: 'root', dependencies: { p: '^1.0.0', c: 'npm:impostor@^1.0.0' } },
        'node_modules/p': { version: '1.0.0', dependencies: { fork: 'npm:c@^1.0.0' } },
        'node_modules/fork': { name: 'c', version: '1.0.1' },
        'node_modules/c': { name: 'impostor', version: '1.0.1' },
      },
      {
        '': { name: 'root', dependencies: { p: '^1.0.0', c: 'npm:impostor@^1.0.0' } },
        'node_modules/p': { version: '1.1.0', dependencies: { fork: 'npm:c@1.0.0' } },
        'node_modules/fork': { name: 'c', version: '1.0.0' },
        'node_modules/c': { name: 'impostor', version: '1.0.1' },
      },
    ],
    [
      'an older copy of the held package a dependant now loads in place of a workspace',
      {
        '': { name: 'root', dependencies: { p: '^1.0.0', q: '^1.0.0' } },
        'node_modules/p': { version: '1.0.0', dependencies: { c: '*' } },
        'node_modules/c': { link: true, resolved: 'packages/c' },
        'packages/c': { name: 'c', version: '2.0.0' },
        'node_modules/q': { version: '1.0.0', dependencies: { c: '^1.0.0' } },
        'node_modules/q/node_modules/c': { version: '1.0.1' },
      },
      {
        '': { name: 'root', dependencies: { p: '^1.0.0', q: '^1.0.0' } },
        'node_modules/p': { version: '1.1.0', dependencies: { c: '^1.0.0' } },
        'node_modules/p/node_modules/c': { version: '1.0.0' },
        'node_modules/c': { link: true, resolved: 'packages/c' },
        'packages/c': { name: 'c', version: '2.0.0' },
        'node_modules/q': { version: '1.0.0', dependencies: { c: '^1.0.0' } },
        'node_modules/q/node_modules/c': { version: '1.0.1' },
      },
    ],
    [
      'a held package a dependant loads at two releases under two names, when neither moves',
      {
        '': { name: 'root', dependencies: { p: '^1.0.0' } },
        'node_modules/p': { version: '1.0.0', dependencies: { c: '^2.0.0', 'c-cjs': 'npm:c@^1.0.0' } },
        'node_modules/c': { version: '2.0.0' },
        'node_modules/c-cjs': { name: 'c', version: '1.0.0' },
      },
      {
        '': { name: 'root', dependencies: { p: '^1.0.0' } },
        'node_modules/p': { version: '1.0.0', dependencies: { c: '^2.0.0', 'c-cjs': 'npm:c@^1.0.0' } },
        'node_modules/c': { version: '2.0.0' },
        'node_modules/c-cjs': { name: 'c', version: '1.0.0' },
      },
    ],
    [
      'a package that was not held that a dependant now loads lower under a new name',
      {
        '': { name: 'root', dependencies: { c: '^1.0.0', p: '^1.0.0' } },
        'node_modules/c': { version: '1.0.1' },
        'node_modules/p': { version: '1.0.0', dependencies: { d: '^1.0.0' } },
        'node_modules/d': { version: '1.0.1' },
      },
      {
        '': { name: 'root', dependencies: { c: '^1.0.0', p: '^1.0.0' } },
        'node_modules/c': { version: '1.0.1' },
        'node_modules/p': { version: '1.1.0', dependencies: { vendor: 'npm:d@1.0.0' } },
        'node_modules/vendor': { name: 'd', version: '1.0.0' },
      },
    ],
    [
      'an older copy a dependant newly nests beside a held copy that stays, while a higher bundled copy leaves with its parent',
      {
        '': { name: 'root', dependencies: { c: '^1.0.0', p: '^1.0.0', q: '^1.0.0' } },
        'node_modules/c': { version: '1.0.1' },
        'node_modules/p': { version: '1.0.0', dependencies: { c: '^5.0.0' } },
        'node_modules/p/node_modules/c': { version: '5.0.0', inBundle: true },
        'node_modules/q': { version: '1.0.0' },
      },
      {
        '': { name: 'root', dependencies: { c: '^1.0.0', p: '^1.0.0', q: '^1.0.0' } },
        'node_modules/c': { version: '1.0.1' },
        'node_modules/p': { version: '1.1.0' },
        'node_modules/q': { version: '1.1.0', dependencies: { c: '1.0.0' } },
        'node_modules/q/node_modules/c': { version: '1.0.0' },
      },
    ],
  ])('ignores %s', (_case, before, after) => {
    expect(findLoweredPins(lockfile(before), lockfile(after), ['c'])).toEqual([]);
  });

  it.each([
    ['stays', '1.0.1'],
    ['rises', '1.0.2'],
  ])('ignores an older copy a new package nests while the held pin %s', (_case, version) => {
    const after = tree({
      'node_modules/p': { version: '1.1.0', dependencies: { w: '^1.0.0' } },
      'node_modules/w': { version: '1.0.0', dependencies: { c: '1.0.0' } },
      'node_modules/w/node_modules/c': { version: '1.0.0' },
      'node_modules/c': { version },
    });

    expect(findLoweredPins(tree(), after, ['c'])).toEqual([]);
  });

  it.each([
    ['stays', '1.0.1'],
    ['rises', '1.0.2'],
  ])('ignores a held pin that %s', (_case, version) => {
    expect(findLoweredPins(tree(), tree({ 'node_modules/c': { version } }), ['c'])).toEqual([]);
  });

  it('ignores a held pin nothing loads any more when an older copy the tree already held takes its folder', () => {
    const before = tree({
      '': { name: 'root', dependencies: { p: '^1.0.0', q: '^1.0.0', x: '^1.0.0' } },
      'node_modules/x': { version: '1.0.0', dependencies: { c: '1.0.0' } },
      'node_modules/x/node_modules/c': { version: '1.0.0' },
    });
    const after = lockfile({
      '': { name: 'root', dependencies: { p: '^1.0.0', q: '^1.0.0', x: '^1.0.0' } },
      'node_modules/p': { version: '1.1.0' },
      'node_modules/q': { version: '1.1.0' },
      'node_modules/x': { version: '1.0.0', dependencies: { c: '1.0.0' } },
      'node_modules/c': { version: '1.0.0' },
    });

    expect(findLoweredPins(before, after, ['c'])).toEqual([]);
  });

  it('ignores a pin that was not held', () => {
    const after = tree({
      'node_modules/p': { version: '1.1.0', dependencies: { c: '1.0.0' } },
      'node_modules/c': { version: '1.0.0' },
    });

    expect(findLoweredPins(tree(), after, ['q'])).toEqual([]);
  });

  it('ignores a new copy of a held package below a release another held package lost', () => {
    const before = lockfile({
      '': { name: 'root', dependencies: { c: '^1.0.0', x: '^1.0.0', q: '^1.0.0' } },
      'node_modules/c': { version: '1.0.0' },
      'node_modules/x': { version: '1.0.0', dependencies: { d: '^3.0.0' } },
      'node_modules/d': { version: '3.0.0' },
      'node_modules/q': { version: '1.0.0' },
    });
    const after = lockfile({
      '': { name: 'root', dependencies: { c: '^1.0.0', x: '^1.0.0', q: '^1.0.0' } },
      'node_modules/c': { version: '1.0.0' },
      'node_modules/x': { version: '1.1.0' },
      'node_modules/q': { version: '1.1.0', dependencies: { c: '1.0.0' } },
    });

    expect(findLoweredPins(before, after, ['c', 'd'])).toEqual([]);
  });

  it.each([
    ['a lower minor with a higher patch', '1.2.0', '1.1.9', true],
    ['a higher major with a lower minor', '1.9.0', '2.0.0', false],
    ['a prerelease of the held release', '1.0.1', '1.0.1-rc.1', true],
    ['a lower numbered prerelease', '1.0.1-rc.10', '1.0.1-rc.2', true],
    ['a higher numbered prerelease', '1.0.1-rc.2', '1.0.1-rc.10', false],
    ['an earlier prerelease word', '1.0.1-beta', '1.0.1-alpha', true],
    ['a numeric identifier, which ranks below a word', '1.0.1-alpha', '1.0.1-1', true],
    ['a longer prerelease', '1.0.1-rc', '1.0.1-rc.1', false],
    ['other build metadata', '1.0.1+build.1', '1.0.1+build.2', false],
    ['an unparseable version, never read as safe', '1.0.1', 'latest', true],
    ['the same version that does not parse', 'latest', 'latest', false],
    ['a patch past the largest safe integer', '1.0.9007199254740993', '1.0.9007199254740992', true],
    ['a release number with a leading zero, never read as safe', '1.0.0', '1.0.00', true],
    ['a numeric prerelease identifier with a leading zero, never read as safe', '1.0.0-0', '1.0.0-01', true],
    ['an empty prerelease identifier, never read as safe', '1.0.0-0', '1.0.0-0..1', true],
    ['an empty build identifier, never read as safe', '1.0.0', '1.0.0+build..1', true],
  ])('orders %s as semver does', (_case, from, to, lowered) => {
    const before = tree({ 'node_modules/c': { version: from } });
    const after = tree({ 'node_modules/c': { version: to } });

    expect(findLoweredPins(before, after, ['c'])).toHaveLength(lowered ? 1 : 0);
  });
});

describe('holdBackFor', () => {
  // `a`'s new release needs `p`'s, `p`'s pins `c` below the held 1.0.1, and
  // `v`'s brings in `n`, which does too. `q`'s still asks for `c` as before,
  // and `u`'s asks anew only for `w`, which loads no lowered pin.
  const before = lockfile({
    '': { name: 'root', dependencies: { a: '^1.0.0', q: '^1.0.0', u: '^1.0.0', v: '^1.0.0' } },
    'node_modules/a': { version: '1.0.0', dependencies: { p: '^1.0.0' } },
    'node_modules/p': { version: '1.0.0', dependencies: { c: '^1.0.0' } },
    'node_modules/q': { version: '1.0.0', dependencies: { c: '^1.0.0' } },
    'node_modules/u': { version: '1.0.0' },
    'node_modules/v': { version: '1.0.0' },
    'node_modules/c': { version: '1.0.1' },
  });
  const after = lockfile({
    '': { name: 'root', dependencies: { a: '^1.0.0', q: '^1.0.0', u: '^1.0.0', v: '^1.0.0' } },
    'node_modules/a': { version: '1.1.0', dependencies: { p: '^1.1.0' } },
    'node_modules/p': { version: '1.1.0', dependencies: { c: '1.0.0' } },
    'node_modules/q': { version: '1.1.0', dependencies: { c: '^1.0.0' } },
    'node_modules/u': { version: '1.0.1', dependencies: { w: '^1.0.0' } },
    'node_modules/w': { version: '1.0.0' },
    'node_modules/v': { version: '1.1.0', dependencies: { n: '^1.0.0' } },
    'node_modules/n': { version: '1.0.0', dependencies: { c: '1.0.0' } },
    'node_modules/c': { version: '1.0.0' },
  });
  const lowered = [{ path: 'node_modules/c', from: '1.0.1', to: '1.0.0' }];

  it('holds back each named package whose new release asks anew for the lowered pin, directly or through another, and no other', () => {
    expect(holdBackFor(before, after, { update: ['u', 'q', 'p', 'a', 'v'], lowered })).toEqual(['a', 'p', 'v']);
  });

  it('holds back only packages the update named', () => {
    expect(holdBackFor(before, after, { update: ['u'], lowered })).toEqual([]);
  });

  it('holds back the package that pulled a new major beside a staying one, which loads the lowered pin with the range the staying one declared, and the one that let go of its place', () => {
    const majorBefore = lockfile({
      '': { name: 'root', dependencies: { p: '^1.0.0', a: '^1.0.0', b: '^1.0.0' } },
      'node_modules/p': { version: '1.0.0', dependencies: { c: '^1.0.0' } },
      'node_modules/c': { version: '1.0.5' },
      'node_modules/a': { version: '1.0.0', dependencies: { x: '^1.0.0' } },
      'node_modules/b': { version: '1.0.0', dependencies: { x: '^1.0.0' } },
      'node_modules/x': { version: '1.0.0', dependencies: { c: '1.0.0' } },
      'node_modules/x/node_modules/c': { version: '1.0.0' },
    });
    const majorAfter = lockfile({
      '': { name: 'root', dependencies: { p: '^1.0.0', a: '^1.0.0', b: '^1.0.0' } },
      'node_modules/p': { version: '1.1.0' },
      'node_modules/a': { version: '1.0.0', dependencies: { x: '^1.0.0' } },
      'node_modules/b': { version: '1.1.0', dependencies: { x: '^2.0.0' } },
      'node_modules/x': { version: '1.0.0', dependencies: { c: '1.0.0' } },
      'node_modules/b/node_modules/x': { version: '2.0.0', dependencies: { c: '1.0.0' } },
      'node_modules/c': { version: '1.0.0' },
    });
    const reported = findLoweredPins(majorBefore, majorAfter, ['c']);

    expect(reported).toEqual([{ path: 'node_modules/c', from: '1.0.5', to: '1.0.0' }]);
    expect(holdBackFor(majorBefore, majorAfter, { update: ['a', 'b', 'p'], lowered: reported })).toEqual(['b', 'p']);
  });

  it('holds back a dependant whose new release asks anew against the earlier copy in its folder, though an alias at its version asked the same', () => {
    const aliasBefore = lockfile({
      '': { name: 'root', dependencies: { a: '^1.0.0', x: '^1.1.0', y: 'npm:x@1.2.0' } },
      'node_modules/a': { version: '1.0.0', dependencies: { x: '^1.1.0' } },
      'node_modules/x': { version: '1.1.0', dependencies: { c: '^1.0.0' } },
      'node_modules/y': { name: 'x', version: '1.2.0', dependencies: { c: '1.0.0' } },
      'node_modules/y/node_modules/c': { version: '1.0.0' },
      'node_modules/c': { version: '1.0.1' },
    });
    const aliasAfter = lockfile({
      '': { name: 'root', dependencies: { a: '^1.0.0', x: '^1.1.0', y: 'npm:x@1.2.0' } },
      'node_modules/a': { version: '1.1.0', dependencies: { x: '^1.2.0' } },
      'node_modules/a/node_modules/x': { version: '1.2.0', dependencies: { c: '1.0.0' } },
      'node_modules/a/node_modules/c': { version: '1.0.0' },
      'node_modules/x': { version: '1.1.0', dependencies: { c: '^1.0.0' } },
      'node_modules/y': { name: 'x', version: '1.2.0', dependencies: { c: '1.0.0' } },
      'node_modules/y/node_modules/c': { version: '1.0.0' },
      'node_modules/c': { version: '1.0.1' },
    });
    const reported = findLoweredPins(aliasBefore, aliasAfter, ['c']);

    expect(reported).toEqual([{ path: 'node_modules/a/node_modules/c', from: '1.0.1', to: '1.0.0' }]);
    expect(holdBackFor(aliasBefore, aliasAfter, { update: ['a', 'y'], lowered: reported })).toEqual(['a']);
  });

  it('names a held-back package installed under an alias by its folder, as `npm update` matches it', () => {
    const aliasBefore = lockfile({
      '': { name: 'root', dependencies: { pp: 'npm:p@^1.0.0' } },
      'node_modules/pp': { name: 'p', version: '1.0.0', dependencies: { c: '^1.0.0' } },
      'node_modules/c': { version: '1.0.1' },
    });
    const aliasAfter = lockfile({
      '': { name: 'root', dependencies: { pp: 'npm:p@^1.0.0' } },
      'node_modules/pp': { name: 'p', version: '1.1.0', dependencies: { c: '1.0.0' } },
      'node_modules/c': { version: '1.0.0' },
    });

    expect(holdBackFor(aliasBefore, aliasAfter, { update: ['p', 'pp'], lowered })).toEqual(['pp']);
  });

  it.each(['1.0.0', '^1.0.0'])(
    'holds back the package whose new release swapped a dependency for another package in the same folder at the same version, asking for the lowered pin as %s, and that folder',
    (range) => {
      const swapBefore = lockfile({
        '': { name: 'root', dependencies: { p: '^1.0.0' } },
        'node_modules/p': { version: '1.0.0', dependencies: { x: '^1.0.0' } },
        'node_modules/x': { version: '1.0.0', dependencies: { c: '^1.0.0' } },
        'node_modules/c': { version: '1.0.1' },
      });
      const swapAfter = lockfile({
        '': { name: 'root', dependencies: { p: '^1.0.0' } },
        'node_modules/p': { version: '1.1.0', dependencies: { x: 'npm:z@^1.0.0' } },
        'node_modules/x': { name: 'z', version: '1.0.0', dependencies: { c: range } },
        'node_modules/c': { version: '1.0.0' },
      });
      const reported = findLoweredPins(swapBefore, swapAfter, ['c']);

      expect(reported).toEqual(lowered);
      expect(holdBackFor(swapBefore, swapAfter, { update: ['p', 'x'], lowered: reported })).toEqual(['p', 'x']);
    },
  );

  it.each(['optionalDependencies', 'peerDependencies'])(
    'holds back a package whose new release asks anew for the lowered pin in %s',
    (field) => {
      const fieldBefore = lockfile({
        '': { name: 'root', dependencies: { p: '^1.0.0' } },
        'node_modules/p': { version: '1.0.0', [field]: { c: '^1.0.0' } },
        'node_modules/c': { version: '1.0.1' },
      });
      const fieldAfter = lockfile({
        '': { name: 'root', dependencies: { p: '^1.0.0' } },
        'node_modules/p': { version: '1.1.0', [field]: { c: '1.0.0' } },
        'node_modules/c': { version: '1.0.0' },
      });

      expect(holdBackFor(fieldBefore, fieldAfter, { update: ['p'], lowered })).toEqual(['p']);
    },
  );

  it.each([
    ['adds a range for it in another field', { dependencies: { c: '^1.0.0' } }, { dependencies: { c: '^1.0.0' }, peerDependencies: { c: '1.0.0' } }],
    ['moves its range to another field', { optionalDependencies: { c: '^1.0.0' } }, { dependencies: { c: '^1.0.0' } }],
  ])('holds back a package whose new release %s', (_case, was, now) => {
    const fieldBefore = lockfile({
      '': { name: 'root', dependencies: { p: '^1.0.0' } },
      'node_modules/p': { version: '1.0.0', ...was },
      'node_modules/c': { version: '1.0.1' },
    });
    const fieldAfter = lockfile({
      '': { name: 'root', dependencies: { p: '^1.0.0' } },
      'node_modules/p': { version: '1.1.0', ...now },
      'node_modules/c': { version: '1.0.0' },
    });

    expect(holdBackFor(fieldBefore, fieldAfter, { update: ['p'], lowered })).toEqual(['p']);
  });

  it('holds back a dependant whose new release asks for the lowered pin as only one of its earlier copies did', () => {
    const linesBefore = lockfile({
      '': { name: 'root', dependencies: { a: '^1.0.0', b: '^1.0.0' } },
      'node_modules/a': { version: '1.0.0', dependencies: { p: '1.0.0' } },
      'node_modules/a/node_modules/p': { version: '1.0.0', dependencies: { c: '1.0.0' } },
      'node_modules/a/node_modules/c': { version: '1.0.0' },
      'node_modules/b': { version: '1.0.0', dependencies: { p: '1.1.0' } },
      'node_modules/p': { version: '1.1.0', dependencies: { c: '^1.0.0' } },
      'node_modules/c': { version: '1.0.1' },
    });
    const linesAfter = lockfile({
      '': { name: 'root', dependencies: { a: '^1.0.0', b: '^1.0.0' } },
      'node_modules/a': { version: '1.0.0', dependencies: { p: '1.0.0' } },
      'node_modules/a/node_modules/p': { version: '1.0.0', dependencies: { c: '1.0.0' } },
      'node_modules/a/node_modules/c': { version: '1.0.0' },
      'node_modules/b': { version: '1.1.0', dependencies: { p: '1.2.0' } },
      'node_modules/b/node_modules/p': { version: '1.2.0', dependencies: { c: '1.0.0' } },
      'node_modules/b/node_modules/c': { version: '1.0.0' },
      'node_modules/p': { version: '1.1.0', dependencies: { c: '^1.0.0' } },
      'node_modules/c': { version: '1.0.1' },
    });
    const reported = findLoweredPins(linesBefore, linesAfter, ['c']);

    expect(reported).toEqual([{ path: 'node_modules/b/node_modules/c', from: '1.0.1', to: '1.0.0' }]);
    expect(holdBackFor(linesBefore, linesAfter, { update: ['a', 'b', 'p'], lowered: reported })).toEqual(['b', 'p']);
  });

  it('holds back the package whose new release bundles the lowered pin, though it asks for it as before', () => {
    const bundleBefore = lockfile({
      '': { name: 'root', dependencies: { p: '^1.0.0' } },
      'node_modules/p': { version: '1.0.0', dependencies: { c: '^1.0.0' } },
      'node_modules/c': { version: '1.0.1' },
    });
    const bundleAfter = lockfile({
      '': { name: 'root', dependencies: { p: '^1.0.0' } },
      'node_modules/p': { version: '1.1.0', dependencies: { c: '^1.0.0' } },
      'node_modules/p/node_modules/c': { version: '1.0.0', inBundle: true },
      'node_modules/c': { version: '1.0.1' },
    });
    const reported = findLoweredPins(bundleBefore, bundleAfter, ['c']);

    expect(reported).toEqual([{ path: 'node_modules/p/node_modules/c', from: '1.0.1', to: '1.0.0' }]);
    expect(holdBackFor(bundleBefore, bundleAfter, { update: ['p'], lowered: reported })).toEqual(['p']);
  });

  it('holds back the package whose new release no longer bundles the lowered pin, though it asks for it as before', () => {
    const unbundleBefore = lockfile({
      '': { name: 'root', dependencies: { c: '^3.0.0', p: '^1.0.0' } },
      'node_modules/c': { version: '3.0.0' },
      'node_modules/p': { version: '1.0.0', dependencies: { c: '^1.0.0' } },
      'node_modules/p/node_modules/c': { version: '1.0.1', inBundle: true },
    });
    const unbundleAfter = lockfile({
      '': { name: 'root', dependencies: { c: '^3.0.0', p: '^1.0.0' } },
      'node_modules/c': { version: '3.0.0' },
      'node_modules/p': { version: '1.1.0', dependencies: { c: '^1.0.0' } },
      'node_modules/p/node_modules/c': { version: '1.0.0' },
    });
    const reported = findLoweredPins(unbundleBefore, unbundleAfter, ['c']);

    expect(reported).toEqual([{ path: 'node_modules/p/node_modules/c', from: '1.0.1', to: '1.0.0' }]);
    expect(holdBackFor(unbundleBefore, unbundleAfter, { update: ['p'], lowered: reported })).toEqual(['p']);
  });

  it('holds back the package that bundles the copy whose own bundled copy is the lowered pin', () => {
    const bundleBefore = lockfile({
      '': { name: 'root', dependencies: { p: '^1.0.0' } },
      'node_modules/p': { version: '1.0.0', dependencies: { q: '^1.0.0' } },
      'node_modules/p/node_modules/q': { version: '1.0.0', dependencies: { c: '^1.0.0' }, inBundle: true },
      'node_modules/c': { version: '1.0.1' },
    });
    const bundleAfter = lockfile({
      '': { name: 'root', dependencies: { p: '^1.0.0' } },
      'node_modules/p': { version: '1.1.0', dependencies: { q: '^1.0.0' } },
      'node_modules/p/node_modules/q': { version: '1.0.0', dependencies: { c: '^1.0.0' }, inBundle: true },
      'node_modules/p/node_modules/q/node_modules/c': { version: '1.0.0', inBundle: true },
      'node_modules/c': { version: '1.0.1' },
    });
    const reported = findLoweredPins(bundleBefore, bundleAfter, ['c']);

    expect(reported).toEqual([{ path: 'node_modules/p/node_modules/q/node_modules/c', from: '1.0.1', to: '1.0.0' }]);
    expect(holdBackFor(bundleBefore, bundleAfter, { update: ['p'], lowered: reported })).toEqual(['p']);
  });

  it('holds back the package whose new release no longer bundles the copy that pulls the lowered pin', () => {
    const unbundleBefore = lockfile({
      '': { name: 'root', dependencies: { p: '^1.0.0' } },
      'node_modules/p': { version: '1.0.0', dependencies: { q: '^1.0.0' } },
      'node_modules/p/node_modules/q': { version: '1.0.0', dependencies: { c: '^1.0.0' }, inBundle: true },
      'node_modules/c': { version: '1.0.1' },
    });
    const unbundleAfter = lockfile({
      '': { name: 'root', dependencies: { p: '^1.0.0' } },
      'node_modules/p': { version: '1.1.0', dependencies: { q: '^1.0.0' } },
      'node_modules/p/node_modules/q': { version: '1.1.0', dependencies: { c: '1.0.0' } },
      'node_modules/p/node_modules/q/node_modules/c': { version: '1.0.0' },
      'node_modules/c': { version: '1.0.1' },
    });
    const reported = findLoweredPins(unbundleBefore, unbundleAfter, ['c']);

    expect(reported).toEqual([{ path: 'node_modules/p/node_modules/q/node_modules/c', from: '1.0.1', to: '1.0.0' }]);
    expect(holdBackFor(unbundleBefore, unbundleAfter, { update: ['p'], lowered: reported })).toEqual(['p']);
  });

  it('does not hold back the unchanged package a lowered pin is nested under but not bundled in', () => {
    const nestedBefore = lockfile({
      '': { name: 'root', dependencies: { q: '^1.0.0', x: '^2.0.0' } },
      'node_modules/q': { version: '1.0.0', dependencies: { c: '^1.0.0', x: '^1.0.0' } },
      'node_modules/q/node_modules/x': { version: '1.0.0', dependencies: { c: '^1.0.0' } },
      'node_modules/x': { version: '2.0.0' },
      'node_modules/c': { version: '1.0.1' },
    });
    const nestedAfter = lockfile({
      '': { name: 'root', dependencies: { q: '^1.0.0', x: '^2.0.0' } },
      'node_modules/q': { version: '1.0.0', dependencies: { c: '^1.0.0', x: '^1.0.0' } },
      'node_modules/q/node_modules/x': { version: '1.1.0', dependencies: { c: '1.0.0' } },
      'node_modules/q/node_modules/c': { version: '1.0.0' },
      'node_modules/x': { version: '2.0.0' },
      'node_modules/c': { version: '1.0.1' },
    });
    const reported = findLoweredPins(nestedBefore, nestedAfter, ['c']);

    expect(reported).toEqual([{ path: 'node_modules/q/node_modules/c', from: '1.0.1', to: '1.0.0' }]);
    expect(holdBackFor(nestedBefore, nestedAfter, { update: ['q', 'x'], lowered: reported })).toEqual(['x']);
  });

  it('holds back the package that ships a bundled copy whose new release asks anew for the lowered pin', () => {
    const shippedBefore = lockfile({
      '': { name: 'root', dependencies: { a: '^1.0.0' } },
      'node_modules/a': { version: '1.0.0', dependencies: { b: '^1.0.0' } },
      'node_modules/a/node_modules/b': { version: '1.0.0', dependencies: { p: '^2.0.0' }, inBundle: true },
      'node_modules/p': { version: '2.0.0' },
    });
    const shippedAfter = lockfile({
      '': { name: 'root', dependencies: { a: '^1.0.0' } },
      'node_modules/a': { version: '1.1.0', dependencies: { b: '^1.0.0' } },
      'node_modules/a/node_modules/b': { version: '1.1.0', dependencies: { p: '^1.0.0' }, inBundle: true },
      'node_modules/p': { version: '1.0.0' },
    });
    const reported = findLoweredPins(shippedBefore, shippedAfter, ['p']);

    expect(reported).toEqual([{ path: 'node_modules/p', from: '2.0.0', to: '1.0.0' }]);
    expect(holdBackFor(shippedBefore, shippedAfter, { update: ['a'], lowered: reported })).toEqual(['a']);
  });

  it('holds back the package whose new release bundles a copy that asks anew for the lowered pin', () => {
    const newBundleBefore = lockfile({
      '': { name: 'root', dependencies: { a: '^1.0.0' } },
      'node_modules/a': { version: '1.0.0', dependencies: { b: '^1.0.0' } },
      'node_modules/b': { version: '1.0.0', dependencies: { p: '^2.0.0' } },
      'node_modules/p': { version: '2.0.0' },
    });
    const newBundleAfter = lockfile({
      '': { name: 'root', dependencies: { a: '^1.0.0' } },
      'node_modules/a': { version: '1.1.0', dependencies: { b: '^1.0.0' } },
      'node_modules/a/node_modules/b': { version: '1.1.0', dependencies: { p: '^1.0.0' }, inBundle: true },
      'node_modules/p': { version: '1.0.0' },
    });
    const reported = findLoweredPins(newBundleBefore, newBundleAfter, ['p']);

    expect(reported).toEqual([{ path: 'node_modules/p', from: '2.0.0', to: '1.0.0' }]);
    expect(holdBackFor(newBundleBefore, newBundleAfter, { update: ['a', 'b'], lowered: reported })).toEqual(['a']);
  });

  it('holds back the package that ships a bundled copy of a package already held back by its hoisted copy', () => {
    const twinBefore = lockfile({
      '': { name: 'root', dependencies: { b: '^1.0.0', z: '^1.0.0' } },
      'node_modules/b': { version: '1.0.0', dependencies: { p: '^2.0.0' } },
      'node_modules/p': { version: '2.0.0' },
      'node_modules/z': { version: '1.0.0', dependencies: { b: '^1.0.0' } },
      'node_modules/z/node_modules/b': { version: '1.0.0', dependencies: { p: '^2.0.0' }, inBundle: true },
    });
    const twinAfter = lockfile({
      '': { name: 'root', dependencies: { b: '^1.0.0', z: '^1.0.0' } },
      'node_modules/b': { version: '1.1.0', dependencies: { p: '^1.0.0' } },
      'node_modules/p': { version: '1.0.0' },
      'node_modules/z': { version: '1.1.0', dependencies: { b: '^1.0.0' } },
      'node_modules/z/node_modules/b': { version: '1.1.0', dependencies: { p: '^1.0.0' }, inBundle: true },
    });
    const reported = findLoweredPins(twinBefore, twinAfter, ['p']);

    expect(reported).toEqual([{ path: 'node_modules/p', from: '2.0.0', to: '1.0.0' }]);
    expect(holdBackFor(twinBefore, twinAfter, { update: ['b', 'z'], lowered: reported })).toEqual(['b', 'z']);
  });

  it('holds back no package that asks anew only for its own copy of a lowered pin', () => {
    const ownBefore = lockfile({
      '': { name: 'root', dependencies: { a: '^1.0.0', b: '^1.0.0' } },
      'node_modules/a': { version: '1.0.0', dependencies: { c: '^1.0.0' } },
      'node_modules/b': { version: '1.0.0', dependencies: { c: '^2.0.0' } },
      'node_modules/b/node_modules/c': { version: '2.0.0' },
      'node_modules/c': { version: '1.0.1' },
    });
    const ownAfter = lockfile({
      '': { name: 'root', dependencies: { a: '^1.0.0', b: '^1.0.0' } },
      'node_modules/a': { version: '1.1.0', dependencies: { c: '1.0.0' } },
      'node_modules/b': { version: '1.1.0', dependencies: { c: '^2.1.0' } },
      'node_modules/b/node_modules/c': { version: '2.1.0' },
      'node_modules/c': { version: '1.0.0' },
    });
    const reported = findLoweredPins(ownBefore, ownAfter, ['c']);

    expect(reported).toEqual([{ path: 'node_modules/c', from: '1.0.1', to: '1.0.0' }]);
    expect(holdBackFor(ownBefore, ownAfter, { update: ['a', 'b'], lowered: reported })).toEqual(['a']);
  });

  it('holds back no package that asks anew only for its own copy of a package held back', () => {
    const ownBefore = lockfile({
      '': { name: 'root', dependencies: { x: '^1.0.0', y: '^1.0.0' } },
      'node_modules/x': { version: '1.0.0', dependencies: { c: '^1.0.0' } },
      'node_modules/y': { version: '1.0.0', dependencies: { x: '^2.0.0' } },
      'node_modules/y/node_modules/x': { version: '2.0.0' },
      'node_modules/c': { version: '1.0.1' },
    });
    const ownAfter = lockfile({
      '': { name: 'root', dependencies: { x: '^1.0.0', y: '^1.0.0' } },
      'node_modules/x': { version: '1.1.0', dependencies: { c: '1.0.0' } },
      'node_modules/y': { version: '1.1.0', dependencies: { x: '^2.1.0' } },
      'node_modules/y/node_modules/x': { version: '2.1.0' },
      'node_modules/c': { version: '1.0.0' },
    });
    const reported = findLoweredPins(ownBefore, ownAfter, ['c']);

    expect(reported).toEqual([{ path: 'node_modules/c', from: '1.0.1', to: '1.0.0' }]);
    expect(holdBackFor(ownBefore, ownAfter, { update: ['x', 'y'], lowered: reported })).toEqual(['x']);
  });

  it('holds back a package that let go of the copy a lowered pin took the place of', () => {
    const freedBefore = lockfile({
      '': { name: 'root', dependencies: { a: '^1.0.0', b: '^1.0.0', d: '^1.0.0' } },
      'node_modules/a': { version: '1.0.0', dependencies: { c: '1.0.0' } },
      'node_modules/a/node_modules/c': { version: '1.0.0' },
      'node_modules/b': { version: '1.0.0', dependencies: { c: '^1.0.1' } },
      'node_modules/c': { version: '1.0.1' },
      'node_modules/d': { version: '1.0.0', dependencies: { c: '^1.0.0' } },
    });
    const freedAfter = lockfile({
      '': { name: 'root', dependencies: { a: '^1.0.0', b: '^1.0.0', d: '^1.0.0' } },
      'node_modules/a': { version: '1.0.0', dependencies: { c: '1.0.0' } },
      'node_modules/b': { version: '1.1.0', dependencies: { c: '^2.0.0' } },
      'node_modules/b/node_modules/c': { version: '2.0.0' },
      'node_modules/c': { version: '1.0.0' },
      'node_modules/d': { version: '1.0.0', dependencies: { c: '^1.0.0' } },
    });
    const reported = findLoweredPins(freedBefore, freedAfter, ['c']);

    expect(reported).toEqual([{ path: 'node_modules/c', from: '1.0.1', to: '1.0.0' }]);
    expect(holdBackFor(freedBefore, freedAfter, { update: ['a', 'b', 'd'], lowered: reported })).toEqual(['b']);
  });

  it('holds back a package whose new major let go of the copy a lowered pin took the place of, while a copy of its old major stays', () => {
    const majorBefore = lockfile({
      '': { name: 'root', dependencies: { a: '^1.0.0', b: '>=1.0.0', d: '^1.0.0', x: '^1.0.0' } },
      'node_modules/a': { version: '1.0.0', dependencies: { c: '1.0.0' } },
      'node_modules/a/node_modules/c': { version: '1.0.0' },
      'node_modules/b': { version: '1.0.0', dependencies: { c: '^1.0.1' } },
      'node_modules/c': { version: '1.0.1' },
      'node_modules/d': { version: '1.0.0', dependencies: { c: '^1.0.0' } },
      'node_modules/x': { version: '1.0.0', dependencies: { b: '~1.2.0' } },
      'node_modules/x/node_modules/b': { version: '1.2.0' },
    });
    const majorAfter = lockfile({
      '': { name: 'root', dependencies: { a: '^1.0.0', b: '>=1.0.0', d: '^1.0.0', x: '^1.0.0' } },
      'node_modules/a': { version: '1.0.0', dependencies: { c: '1.0.0' } },
      'node_modules/b': { version: '2.0.0', dependencies: { c: '^2.0.0' } },
      'node_modules/b/node_modules/c': { version: '2.0.0' },
      'node_modules/c': { version: '1.0.0' },
      'node_modules/d': { version: '1.0.0', dependencies: { c: '^1.0.0' } },
      'node_modules/x': { version: '1.0.0', dependencies: { b: '~1.2.0' } },
      'node_modules/x/node_modules/b': { version: '1.2.0' },
    });
    const reported = findLoweredPins(majorBefore, majorAfter, ['c']);

    expect(reported).toEqual([{ path: 'node_modules/c', from: '1.0.1', to: '1.0.0' }]);
    expect(holdBackFor(majorBefore, majorAfter, { update: ['a', 'b', 'd'], lowered: reported })).toEqual(['b']);
  });

  it.each([
    ['as before', { version: '1.0.0', dependencies: { b: '^2.0.0' } }],
    ['anew', { version: '1.1.0', dependencies: { b: '^2.1.0' } }],
  ])('holds back a package hoisted from a copy on its new major that let go of the copy a lowered pin took the place of, its dependant asking for it %s', (_form, dependant) => {
    const hoistBefore = lockfile({
      '': { name: 'root', dependencies: { a: '^1.0.0', b: '>=1.0.0', d: '^1.0.0', x: '^1.0.0' } },
      'node_modules/a': { version: '1.0.0', dependencies: { c: '1.0.0' } },
      'node_modules/a/node_modules/c': { version: '1.0.0' },
      'node_modules/b': { version: '1.0.0' },
      'node_modules/c': { version: '1.0.1' },
      'node_modules/d': { version: '1.0.0', dependencies: { c: '^1.0.0' } },
      'node_modules/x': { version: '1.0.0', dependencies: { b: '^2.0.0' } },
      'node_modules/x/node_modules/b': { version: '2.0.0', dependencies: { c: '^1.0.1' } },
    });
    const hoistAfter = lockfile({
      '': { name: 'root', dependencies: { a: '^1.0.0', b: '>=1.0.0', d: '^1.0.0', x: '^1.0.0' } },
      'node_modules/a': { version: '1.0.0', dependencies: { c: '1.0.0' } },
      'node_modules/b': { version: '2.1.0', dependencies: { c: '^2.0.0' } },
      'node_modules/b/node_modules/c': { version: '2.0.0' },
      'node_modules/c': { version: '1.0.0' },
      'node_modules/d': { version: '1.0.0', dependencies: { c: '^1.0.0' } },
      'node_modules/x': dependant,
    });
    const reported = findLoweredPins(hoistBefore, hoistAfter, ['c']);

    expect(reported).toEqual([{ path: 'node_modules/c', from: '1.0.1', to: '1.0.0' }]);
    expect(holdBackFor(hoistBefore, hoistAfter, { update: ['a', 'b', 'd'], lowered: reported })).toEqual(['b']);
  });

  it('holds back a package whose new release took the place of the copy a dependant of the lowered pin loaded before', () => {
    const displacedBefore = lockfile({
      '': { name: 'root', dependencies: { a: '^1.0.0', d: '^1.0.0' } },
      'node_modules/a': { version: '1.0.0', dependencies: { c: '^1.0.1' } },
      'node_modules/c': { version: '1.0.1' },
      'node_modules/d': { version: '1.0.0', dependencies: { c: '^1.0.0' } },
    });
    const displacedAfter = lockfile({
      '': { name: 'root', dependencies: { a: '^1.0.0', d: '^1.0.0' } },
      'node_modules/a': { version: '1.1.0', dependencies: { c: '^2.0.0' } },
      'node_modules/c': { version: '2.0.0' },
      'node_modules/d': { version: '1.0.0', dependencies: { c: '^1.0.0' } },
      'node_modules/d/node_modules/c': { version: '1.0.0' },
    });
    const reported = findLoweredPins(displacedBefore, displacedAfter, ['c']);

    expect(reported).toEqual([{ path: 'node_modules/d/node_modules/c', from: '1.0.1', to: '1.0.0' }]);
    expect(holdBackFor(displacedBefore, displacedAfter, { update: ['a', 'd'], lowered: reported })).toEqual(['a']);
  });

  it('holds back a package whose new release took the place of the copy a dependant of a held-back copy loaded before', () => {
    const displacedBefore = lockfile({
      '': { name: 'root', dependencies: { a: '^1.0.0', d: '^1.0.0', e: '^1.0.0' } },
      'node_modules/a': { version: '1.0.0', dependencies: { b: '^1.0.1' } },
      'node_modules/b': { version: '1.0.1', dependencies: { c: '^1.0.1' } },
      'node_modules/c': { version: '1.0.1' },
      'node_modules/d': { version: '1.0.0', dependencies: { b: '^1.0.0' } },
      'node_modules/e': { version: '1.0.0', dependencies: { c: '^1.0.0' } },
    });
    const displacedAfter = lockfile({
      '': { name: 'root', dependencies: { a: '^1.0.0', d: '^1.0.0', e: '^1.0.0' } },
      'node_modules/a': { version: '1.1.0', dependencies: { b: '^2.0.0' } },
      'node_modules/b': { version: '2.0.0' },
      'node_modules/c': { version: '1.0.0' },
      'node_modules/d': { version: '1.0.0', dependencies: { b: '^1.0.0' } },
      'node_modules/d/node_modules/b': { version: '1.0.0', dependencies: { c: '1.0.0' } },
      'node_modules/e': { version: '1.0.0', dependencies: { c: '^1.0.0' } },
    });
    const reported = findLoweredPins(displacedBefore, displacedAfter, ['c']);

    expect(reported).toEqual([{ path: 'node_modules/c', from: '1.0.1', to: '1.0.0' }]);
    expect(holdBackFor(displacedBefore, displacedAfter, { update: ['a', 'b', 'd', 'e'], lowered: reported })).toEqual([
      'a',
      'b',
    ]);
  });

  it('holds back a package that let go of the copy a dependant of the lowered pin loaded before', () => {
    const goneBefore = lockfile({
      '': { name: 'root', dependencies: { a: '^1.0.0', c: '^2.0.0', d: '^2.0.0' } },
      'node_modules/a': { version: '1.0.0', dependencies: { c: '^1.0.1', d: '^1.0.0' } },
      'node_modules/a/node_modules/c': { version: '1.0.1' },
      'node_modules/a/node_modules/d': { version: '1.0.0', dependencies: { c: '^1.0.0' } },
      'node_modules/c': { version: '2.0.0' },
      'node_modules/d': { version: '2.0.0' },
    });
    const goneAfter = lockfile({
      '': { name: 'root', dependencies: { a: '^1.0.0', c: '^2.0.0', d: '^2.0.0' } },
      'node_modules/a': { version: '1.1.0', dependencies: { c: '^2.0.0', d: '^1.0.0' } },
      'node_modules/a/node_modules/d': { version: '1.0.0', dependencies: { c: '^1.0.0' } },
      'node_modules/a/node_modules/d/node_modules/c': { version: '1.0.0' },
      'node_modules/c': { version: '2.0.0' },
      'node_modules/d': { version: '2.0.0' },
    });
    const reported = findLoweredPins(goneBefore, goneAfter, ['c']);

    expect(reported).toEqual([{ path: 'node_modules/a/node_modules/d/node_modules/c', from: '1.0.1', to: '1.0.0' }]);
    expect(holdBackFor(goneBefore, goneAfter, { update: ['a', 'd'], lowered: reported })).toEqual(['a']);
  });

  it.each([
    [
      'asks anew for another major of it',
      { b: '^1.0.0' },
      { 'node_modules/b': { version: '1.0.0', dependencies: { c: '^1.0.1' } } },
      {
        'node_modules/b': { version: '1.1.0', dependencies: { c: '^2.0.0' } },
        'node_modules/b/node_modules/c': { version: '2.0.0' },
      },
      'b',
    ],
    [
      'no longer declares it',
      { b: '^1.0.0' },
      { 'node_modules/b': { version: '1.0.0', dependencies: { c: '^1.0.1' } } },
      { 'node_modules/b': { version: '1.1.0' } },
      'b',
    ],
    [
      'no longer declares it, which it asked for as a dependant that still loads it does',
      { b: '^1.0.0' },
      { 'node_modules/b': { version: '1.0.0', dependencies: { c: '^1.0.0' } } },
      { 'node_modules/b': { version: '1.1.0' } },
      'b',
    ],
    [
      'no longer declares the dependant that loaded it, which npm prunes',
      { a: '^1.0.0' },
      {
        'node_modules/a': { version: '1.0.0', dependencies: { b: '^1.0.0' } },
        'node_modules/b': { version: '1.0.0', dependencies: { c: '^1.0.1' } },
      },
      { 'node_modules/a': { version: '1.1.0' } },
      'a',
    ],
    [
      'no longer declares the dependant of the dependant that loaded it, both of which npm prunes',
      { a: '^1.0.0' },
      {
        'node_modules/a': { version: '1.0.0', dependencies: { b: '^1.0.0' } },
        'node_modules/b': { version: '1.0.0', dependencies: { e: '^1.0.0' } },
        'node_modules/e': { version: '1.0.0', dependencies: { c: '^1.0.1' } },
      },
      { 'node_modules/a': { version: '1.1.0' } },
      'a',
    ],
    [
      'no longer declares the dependant that loaded it, which npm prunes with a dependency that loads it back',
      { a: '^1.0.0' },
      {
        'node_modules/a': { version: '1.0.0', dependencies: { b: '^1.0.0' } },
        'node_modules/b': { version: '1.0.0', dependencies: { e: '^1.0.0', c: '^1.0.1' } },
        'node_modules/e': { version: '1.0.0', dependencies: { b: '^1.0.0' } },
      },
      { 'node_modules/a': { version: '1.1.0' } },
      'a',
    ],
    [
      'asks anew for the dependant that loaded it, which npm prunes for a copy already hoisted',
      { a: '^1.0.0', b: '^3.0.0' },
      {
        'node_modules/a': { version: '1.0.0', dependencies: { b: '^1.0.0' } },
        'node_modules/a/node_modules/b': { version: '1.0.0', dependencies: { c: '^1.0.1' } },
        'node_modules/b': { version: '3.0.0' },
      },
      { 'node_modules/a': { version: '1.1.0', dependencies: { b: '^3.0.0' } }, 'node_modules/b': { version: '3.0.0' } },
      'a',
    ],
    [
      'replaces the nested copy of it that loaded it, which npm dedupes onto the release already hoisted',
      { a: '^1.0.0', b: '^1.1.0' },
      {
        'node_modules/a': { version: '1.0.0', dependencies: { b: '^1.0.0' } },
        'node_modules/a/node_modules/b': { version: '1.0.0', dependencies: { c: '^1.0.1' } },
        'node_modules/b': { version: '1.1.0' },
      },
      { 'node_modules/a': { version: '1.0.0', dependencies: { b: '^1.0.0' } }, 'node_modules/b': { version: '1.1.0' } },
      'b',
    ],
    [
      'no longer bundles the dependant that loaded it, which npm dedupes onto the release already hoisted',
      { b: '^1.1.0', p: '^1.0.0' },
      {
        'node_modules/b': { version: '1.1.0' },
        'node_modules/p': { version: '1.0.0', dependencies: { b: '^1.0.0' } },
        'node_modules/p/node_modules/b': { version: '1.0.0', dependencies: { c: '^1.0.1' }, inBundle: true },
      },
      { 'node_modules/b': { version: '1.1.0' }, 'node_modules/p': { version: '1.1.0', dependencies: { b: '^1.0.0' } } },
      'p',
    ],
    [
      'bundles the dependant that loaded it patched at the same version, no longer declaring it',
      { p: '^1.0.0' },
      {
        'node_modules/p': { version: '1.0.0', dependencies: { q: '^1.0.0' } },
        'node_modules/p/node_modules/q': { version: '1.0.0', dependencies: { c: '^1.0.1' }, inBundle: true },
      },
      {
        'node_modules/p': { version: '1.1.0', dependencies: { q: '^1.0.0' } },
        'node_modules/p/node_modules/q': { version: '1.0.0', inBundle: true },
      },
      'p',
    ],
    [
      'bundles the dependant that loaded it patched at the same version, asking anew for it',
      { p: '^1.0.0' },
      {
        'node_modules/p': { version: '1.0.0', dependencies: { q: '^1.0.0' } },
        'node_modules/p/node_modules/q': { version: '1.0.0', dependencies: { c: '^1.0.1' }, inBundle: true },
      },
      {
        'node_modules/p': { version: '1.1.0', dependencies: { q: '^1.0.0' } },
        'node_modules/p/node_modules/q': { version: '1.0.0', dependencies: { c: '^1.0.0' }, inBundle: true },
      },
      'p',
    ],
  ])(
    'holds back, alone, a package whose new release %s, freeing the place the lowered pin took',
    (_form, wants, releaseBefore, releaseAfter, releaser) => {
      const root = { name: 'root', dependencies: { ...wants, d: '^1.0.0', x: '^1.0.0' } };
      const loaders = {
        'node_modules/d': { version: '1.0.0', dependencies: { c: '^1.0.0' } },
        'node_modules/x': { version: '1.0.0', dependencies: { c: '1.0.0' } },
      };
      const freedBefore = lockfile({
        '': root,
        ...releaseBefore,
        ...loaders,
        'node_modules/c': { version: '1.0.1' },
        'node_modules/x/node_modules/c': { version: '1.0.0' },
      });
      const freedAfter = lockfile({ '': root, ...releaseAfter, ...loaders, 'node_modules/c': { version: '1.0.0' } });
      const reported = findLoweredPins(freedBefore, freedAfter, ['c']);
      const update = ['a', 'b', 'd', 'e', 'p', 'q', 'x'];

      expect(reported).toEqual([{ path: 'node_modules/c', from: '1.0.1', to: '1.0.0' }]);
      expect(holdBackFor(freedBefore, freedAfter, { update, lowered: reported })).toEqual([releaser]);
    },
  );

  it.each([
    [
      'no longer declares it',
      { b: '^1.0.0' },
      { 'node_modules/b': { version: '1.0.0', dependencies: { c: '^1.0.1' } } },
      { 'node_modules/b': { version: '1.1.0' } },
    ],
    [
      'no longer declares the dependant that loaded it, which npm prunes',
      { a: '^1.0.0' },
      {
        'node_modules/a': { version: '1.0.0', dependencies: { b: '^1.0.0' } },
        'node_modules/b': { version: '1.0.0', dependencies: { c: '^1.0.1' } },
      },
      { 'node_modules/a': { version: '1.1.0' } },
    ],
  ])(
    'holds back no package whose new release %s while that place keeps its copy',
    (_form, wants, releaseBefore, releaseAfter) => {
      const root = { name: 'root', dependencies: { ...wants, d: '^1.0.0', y: '^1.0.0' } };
      const keeper = {
        'node_modules/c': { version: '1.0.1' },
        'node_modules/d': { version: '1.0.0', dependencies: { c: '^1.0.1' } },
      };
      const keptBefore = lockfile({
        '': root,
        ...releaseBefore,
        ...keeper,
        'node_modules/y': { version: '1.0.0', dependencies: { c: '^1.0.0' } },
      });
      const keptAfter = lockfile({
        '': root,
        ...releaseAfter,
        ...keeper,
        'node_modules/y': { version: '1.1.0', dependencies: { c: '1.0.0' } },
        'node_modules/y/node_modules/c': { version: '1.0.0' },
      });
      const reported = findLoweredPins(keptBefore, keptAfter, ['c']);

      expect(reported).toEqual([{ path: 'node_modules/y/node_modules/c', from: '1.0.1', to: '1.0.0' }]);
      expect(holdBackFor(keptBefore, keptAfter, { update: ['a', 'b', 'd', 'y'], lowered: reported })).toEqual(['y']);
    },
  );

  it('holds back no package whose new release no longer declares a link whose folder the lockfile does not record', () => {
    const root = { name: 'root', dependencies: { a: '^1.0.0', y: '^1.0.0' } };
    const danglingBefore = lockfile({
      '': root,
      'node_modules/a': { version: '1.0.0', dependencies: { b: '^1.0.0' } },
      'node_modules/b': { link: true, resolved: 'packages/b' },
      'node_modules/c': { version: '1.0.1' },
      'node_modules/y': { version: '1.0.0', dependencies: { c: '^1.0.0' } },
    });
    const danglingAfter = lockfile({
      '': root,
      'node_modules/a': { version: '1.1.0' },
      'node_modules/c': { version: '1.0.1' },
      'node_modules/y': { version: '1.1.0', dependencies: { c: '1.0.0' } },
      'node_modules/y/node_modules/c': { version: '1.0.0' },
    });
    const reported = findLoweredPins(danglingBefore, danglingAfter, ['c']);

    expect(reported).toEqual([{ path: 'node_modules/y/node_modules/c', from: '1.0.1', to: '1.0.0' }]);
    expect(holdBackFor(danglingBefore, danglingAfter, { update: ['a', 'y'], lowered: reported })).toEqual(['y']);
  });

  it.each(['1.0.0', '1.1.0'])('holds back no package that no longer declares a dependant the root still loads from its place, at %s', (version) => {
    const root = { name: 'root', dependencies: { a: '^1.0.0', b: '^1.0.0', y: '^1.0.0' } };
    const keptBefore = lockfile({
      '': root,
      'node_modules/a': { version: '1.0.0', dependencies: { b: '^1.0.0' } },
      'node_modules/b': { version: '1.0.0', dependencies: { c: '^1.0.0' } },
      'node_modules/c': { version: '1.0.1' },
      'node_modules/y': { version: '1.0.0', dependencies: { c: '^1.0.0' } },
    });
    const keptAfter = lockfile({
      '': root,
      'node_modules/a': { version: '1.1.0' },
      'node_modules/b': { version, dependencies: { c: '^1.0.0' } },
      'node_modules/c': { version: '1.0.0' },
      'node_modules/y': { version: '1.1.0', dependencies: { c: '1.0.0' } },
    });
    const reported = findLoweredPins(keptBefore, keptAfter, ['c']);

    expect(reported).toEqual([{ path: 'node_modules/c', from: '1.0.1', to: '1.0.0' }]);
    expect(holdBackFor(keptBefore, keptAfter, { update: ['a', 'b', 'y'], lowered: reported })).toEqual(['y']);
  });

  it('holds back no package whose new release nests its own newer copy of a dependant whose hoisted copy still loads the lowered pin', () => {
    const root = { name: 'root', dependencies: { a: '^1.0.0', b: '^1.0.0', p: '1.0.0' } };
    const nestedBefore = lockfile({
      '': root,
      'node_modules/a': { version: '1.0.0' },
      'node_modules/b': { version: '1.0.0', dependencies: { c: '^1.0.1' } },
      'node_modules/c': { version: '1.0.1' },
      'node_modules/p': { version: '1.0.0', dependencies: { c: '^1.0.0' } },
    });
    const nestedAfter = lockfile({
      '': root,
      'node_modules/a': { version: '1.1.0', dependencies: { p: '^1.1.0' } },
      'node_modules/a/node_modules/p': { version: '1.1.0' },
      'node_modules/b': { version: '1.1.0', dependencies: { c: '1.0.0' } },
      'node_modules/c': { version: '1.0.0' },
      'node_modules/p': { version: '1.0.0', dependencies: { c: '^1.0.0' } },
    });
    const reported = findLoweredPins(nestedBefore, nestedAfter, ['c']);

    expect(reported).toEqual([{ path: 'node_modules/c', from: '1.0.1', to: '1.0.0' }]);
    expect(holdBackFor(nestedBefore, nestedAfter, { update: ['a', 'b', 'p'], lowered: reported })).toEqual(['b']);
  });

  it.each([
    ['asks anew for', { m: '^2.0.0', p: '^1.0.0' }],
    ['no longer declares', { p: '^1.0.0' }],
  ])(
    'holds back no package whose new release %s a dependant of the lowered pin that npm moves and that still loads it',
    (_form, wantsAfter) => {
      const root = { name: 'root', dependencies: { b: '^1.0.0', m: '^2.0.0', p: '^2.0.0', q: '^1.0.0' } };
      const shared = {
        'node_modules/m': { version: '2.0.0' },
        'node_modules/p': { version: '2.0.0' },
        'node_modules/q/node_modules/p': { version: '1.0.0', dependencies: { m: '^1.0.0' } },
      };
      const movedBefore = lockfile({
        '': root,
        ...shared,
        'node_modules/b': { version: '1.0.0', dependencies: { c: '^1.0.1' } },
        'node_modules/c': { version: '1.0.1' },
        'node_modules/q': { version: '1.0.0', dependencies: { m: '^1.0.0', p: '^1.0.0' } },
        'node_modules/q/node_modules/m': { version: '1.0.0', dependencies: { c: '^1.0.0' } },
      });
      const movedAfter = lockfile({
        '': root,
        ...shared,
        'node_modules/b': { version: '1.1.0', dependencies: { c: '1.0.0' } },
        'node_modules/c': { version: '1.0.0' },
        'node_modules/q': { version: '1.1.0', dependencies: wantsAfter },
        'node_modules/q/node_modules/p/node_modules/m': { version: '1.0.0', dependencies: { c: '^1.0.0' } },
      });
      const reported = findLoweredPins(movedBefore, movedAfter, ['c']);

      expect(reported).toEqual([{ path: 'node_modules/c', from: '1.0.1', to: '1.0.0' }]);
      expect(holdBackFor(movedBefore, movedAfter, { update: ['b', 'm', 'p', 'q'], lowered: reported })).toEqual(['b']);
    },
  );

  it('holds back both a copy that pulls the lowered pin, which npm installed on its own before, and the package whose new release now bundles it', () => {
    const root = { name: 'root', dependencies: { p: '^1.0.0', q: '^2.0.0' } };
    const unbundledBefore = lockfile({
      '': root,
      'node_modules/c': { version: '1.0.1' },
      'node_modules/p': { version: '1.0.0', dependencies: { q: '^1.0.0' } },
      'node_modules/p/node_modules/q': { version: '1.0.0', dependencies: { c: '^1.0.1' } },
      'node_modules/q': { version: '2.0.0' },
    });
    const bundledAfter = lockfile({
      '': root,
      'node_modules/c': { version: '1.0.0' },
      'node_modules/p': { version: '1.1.0', dependencies: { q: '^1.0.0' } },
      'node_modules/p/node_modules/q': { version: '1.1.0', dependencies: { c: '1.0.0' }, inBundle: true },
      'node_modules/q': { version: '2.0.0' },
    });
    const reported = findLoweredPins(unbundledBefore, bundledAfter, ['c']);

    expect(reported).toEqual([{ path: 'node_modules/c', from: '1.0.1', to: '1.0.0' }]);
    expect(holdBackFor(unbundledBefore, bundledAfter, { update: ['p', 'q'], lowered: reported })).toEqual(['p', 'q']);
  });

  it('holds back, alone, the package whose new release bundles a copy patched at the same version to ask for the lowered pin it never asked for', () => {
    const root = { name: 'root', dependencies: { c: '^1.0.0', p: '^1.0.0' } };
    const patchedBefore = lockfile({
      '': root,
      'node_modules/c': { version: '1.0.1' },
      'node_modules/p': { version: '1.0.0', dependencies: { q: '^1.0.0' } },
      'node_modules/p/node_modules/q': { version: '1.0.0', inBundle: true },
    });
    const patchedAfter = lockfile({
      '': root,
      'node_modules/c': { version: '1.0.0' },
      'node_modules/p': { version: '1.1.0', dependencies: { q: '^1.0.0' } },
      'node_modules/p/node_modules/q': { version: '1.0.0', dependencies: { c: '1.0.0' }, inBundle: true },
    });
    const reported = findLoweredPins(patchedBefore, patchedAfter, ['c']);

    expect(reported).toEqual([{ path: 'node_modules/c', from: '1.0.1', to: '1.0.0' }]);
    expect(holdBackFor(patchedBefore, patchedAfter, { update: ['p', 'q'], lowered: reported })).toEqual(['p']);
  });

  it.each([
    ['though the root still loads it', { c: '^1.0.0' }, { 'node_modules/c': { version: '1.0.1' } }],
    ['which npm then prunes', {}, {}],
  ])('holds back a package whose new release hides the copy a dependant of the lowered pin loaded before, %s', (_case, rootWants, rootKeeps) => {
    const hiddenBefore = lockfile({
      '': { name: 'root', dependencies: { a: '^1.0.0', d: '^2.0.0', ...rootWants } },
      'node_modules/a': { version: '1.0.0', dependencies: { d: '^1.0.0' } },
      'node_modules/a/node_modules/d': { version: '1.0.0', dependencies: { c: '^1.0.0' } },
      'node_modules/c': { version: '1.0.1' },
      'node_modules/d': { version: '2.0.0' },
    });
    const hiddenAfter = lockfile({
      '': { name: 'root', dependencies: { a: '^1.0.0', d: '^2.0.0', ...rootWants } },
      'node_modules/a': { version: '1.1.0', dependencies: { c: '^2.0.0', d: '^1.0.0' } },
      'node_modules/a/node_modules/c': { version: '2.0.0' },
      'node_modules/a/node_modules/d': { version: '1.0.0', dependencies: { c: '^1.0.0' } },
      'node_modules/a/node_modules/d/node_modules/c': { version: '1.0.0' },
      ...rootKeeps,
      'node_modules/d': { version: '2.0.0' },
    });
    const reported = findLoweredPins(hiddenBefore, hiddenAfter, ['c']);

    expect(reported).toEqual([{ path: 'node_modules/a/node_modules/d/node_modules/c', from: '1.0.1', to: '1.0.0' }]);
    expect(holdBackFor(hiddenBefore, hiddenAfter, { update: ['a', 'd'], lowered: reported })).toEqual(['a']);
  });

  it('holds back the package whose new release bundles a copy that hides the one a dependant of the lowered pin loaded before, though it asks for it as before', () => {
    const hiddenBefore = lockfile({
      '': { name: 'root', dependencies: { a: '^1.0.0', d: '^2.0.0' } },
      'node_modules/a': { version: '1.0.0', dependencies: { c: '*', d: '^1.0.0' } },
      'node_modules/a/node_modules/d': { version: '1.0.0', dependencies: { c: '^1.0.0' } },
      'node_modules/c': { version: '1.0.1' },
      'node_modules/d': { version: '2.0.0' },
    });
    const hiddenAfter = lockfile({
      '': { name: 'root', dependencies: { a: '^1.0.0', d: '^2.0.0' } },
      'node_modules/a': { version: '1.1.0', dependencies: { c: '*', d: '^1.0.0' } },
      'node_modules/a/node_modules/c': { version: '2.0.0', inBundle: true },
      'node_modules/a/node_modules/d': { version: '1.0.0', dependencies: { c: '^1.0.0' } },
      'node_modules/a/node_modules/d/node_modules/c': { version: '1.0.0' },
      'node_modules/d': { version: '2.0.0' },
    });
    const reported = findLoweredPins(hiddenBefore, hiddenAfter, ['c']);

    expect(reported).toEqual([{ path: 'node_modules/a/node_modules/d/node_modules/c', from: '1.0.1', to: '1.0.0' }]);
    expect(holdBackFor(hiddenBefore, hiddenAfter, { update: ['a', 'd'], lowered: reported })).toEqual(['a']);
  });

  describe('when a dependant of the lowered pin loaded a bundled copy before', () => {
    const bundledBefore = lockfile({
      '': { name: 'root', dependencies: { c: '^3.0.0', d: '^2.0.0', x: '^1.0.0' } },
      'node_modules/c': { version: '3.0.0' },
      'node_modules/d': { version: '2.0.0' },
      'node_modules/x': { version: '1.0.0', dependencies: { c: '>=1.0.0', d: '^1.0.0' } },
      'node_modules/x/node_modules/c': { version: '1.0.1', inBundle: true },
      'node_modules/x/node_modules/d': { version: '1.0.0', dependencies: { c: '^1.0.0' } },
    });
    const bundledAfter = (bundled: Record<string, unknown>): string =>
      lockfile({
        '': { name: 'root', dependencies: { c: '^3.0.0', d: '^2.0.0', x: '^1.0.0' } },
        'node_modules/c': { version: '3.0.0' },
        'node_modules/d': { version: '2.0.0' },
        'node_modules/x': { version: '1.1.0', dependencies: { c: '>=1.0.0', d: '^1.0.0' } },
        ...bundled,
        'node_modules/x/node_modules/d': { version: '1.0.0', dependencies: { c: '^1.0.0' } },
        'node_modules/x/node_modules/d/node_modules/c': { version: '1.0.0' },
      });

    it.each([
      ['bundles a new copy in its place', { 'node_modules/x/node_modules/c': { version: '2.0.0', inBundle: true } }],
      ['no longer bundles it', {}],
    ])('holds back the package whose new release %s, though it asks for it as before', (_case, bundled) => {
      const after = bundledAfter(bundled);
      const reported = findLoweredPins(bundledBefore, after, ['c']);

      expect(reported).toEqual([{ path: 'node_modules/x/node_modules/d/node_modules/c', from: '1.0.1', to: '1.0.0' }]);
      expect(holdBackFor(bundledBefore, after, { update: ['d', 'x'], lowered: reported })).toEqual(['x']);
    });
  });

  it('holds back no package whose new release asks anew for the unchanged copy a dependant of the lowered pin left', () => {
    const leftBefore = lockfile({
      '': { name: 'root', dependencies: { d: '^1.0.0', e: '^1.0.0' } },
      'node_modules/c': { version: '1.0.1' },
      'node_modules/d': { version: '1.0.0', dependencies: { c: '^1.0.0' } },
      'node_modules/e': { version: '1.0.0', dependencies: { c: '^1.0.0' } },
    });
    const leftAfter = lockfile({
      '': { name: 'root', dependencies: { d: '^1.0.0', e: '^1.0.0' } },
      'node_modules/c': { version: '1.0.1' },
      'node_modules/d': { version: '1.1.0', dependencies: { c: '1.0.0' } },
      'node_modules/d/node_modules/c': { version: '1.0.0' },
      'node_modules/e': { version: '1.1.0', dependencies: { c: '^1.0.1' } },
    });
    const reported = findLoweredPins(leftBefore, leftAfter, ['c']);

    expect(reported).toEqual([{ path: 'node_modules/d/node_modules/c', from: '1.0.1', to: '1.0.0' }]);
    expect(holdBackFor(leftBefore, leftAfter, { update: ['d', 'e'], lowered: reported })).toEqual(['d']);
  });

  it('holds back no package whose new release puts a new copy farther along the path of a dependant of the lowered pin than the copy it loaded before', () => {
    const fartherBefore = lockfile({
      '': { name: 'root', dependencies: { a: '^1.0.0', y: '^1.0.0' } },
      'node_modules/a': { version: '1.0.0', dependencies: { c: '^1.0.0', d: '^1.0.0' } },
      'node_modules/a/node_modules/c': { version: '1.0.1' },
      'node_modules/a/node_modules/d': { version: '1.0.0', dependencies: { c: '^1.0.0' } },
      'node_modules/c': { version: '3.0.0' },
      'node_modules/y': { version: '1.0.0', dependencies: { c: '^3.0.0' } },
    });
    const fartherAfter = lockfile({
      '': { name: 'root', dependencies: { a: '^1.0.0', y: '^1.0.0' } },
      'node_modules/a': { version: '1.0.0', dependencies: { c: '^1.0.0', d: '^1.0.0' } },
      'node_modules/a/node_modules/c': { version: '1.0.1' },
      'node_modules/a/node_modules/d': { version: '1.1.0', dependencies: { c: '1.0.0' } },
      'node_modules/a/node_modules/d/node_modules/c': { version: '1.0.0' },
      'node_modules/c': { version: '4.0.0' },
      'node_modules/y': { version: '1.1.0', dependencies: { c: '^4.0.0' } },
    });
    const reported = findLoweredPins(fartherBefore, fartherAfter, ['c']);

    expect(reported).toEqual([{ path: 'node_modules/a/node_modules/d/node_modules/c', from: '1.0.1', to: '1.0.0' }]);
    expect(holdBackFor(fartherBefore, fartherAfter, { update: ['a', 'd', 'y'], lowered: reported })).toEqual(['d']);
  });

  describe('when an earlier copy of a dependant of the lowered pin loaded a copy now out of its reach', () => {
    const reachBefore = (y: Record<string, unknown>): string =>
      lockfile({
        '': { name: 'root', dependencies: { k: '^1.0.0', p: '^1.0.0', y: '^1.0.0' } },
        'node_modules/c': { version: '2.0.0' },
        'node_modules/k': { version: '1.0.0', dependencies: { c: '2.0.0' } },
        'node_modules/p': { version: '1.0.0', dependencies: { x: '^1.0.0' } },
        'node_modules/x': { version: '1.0.0', dependencies: { c: '^2.0.0' } },
        ...y,
      });
    const reachAfter = (y: Record<string, unknown>): string =>
      lockfile({
        '': { name: 'root', dependencies: { k: '^1.0.0', p: '^1.0.0', y: '^1.0.0' } },
        'node_modules/c': { version: '2.0.0' },
        'node_modules/k': { version: '1.0.0', dependencies: { c: '2.0.0' } },
        'node_modules/p': { version: '1.1.0', dependencies: { x: '^2.1.0' } },
        'node_modules/x': { version: '2.1.0', dependencies: { c: '^1.0.0' } },
        'node_modules/x/node_modules/c': { version: '1.0.0' },
        ...y,
      });

    it.each([
      [
        'in its bundle',
        {
          'node_modules/y': { version: '1.0.0', dependencies: { x: '2.0.0' } },
          'node_modules/y/node_modules/c': { version: '0.5.0', inBundle: true },
          'node_modules/y/node_modules/x': { version: '2.0.0', dependencies: { c: '^0.5.0' }, inBundle: true },
        },
        {
          'node_modules/y': { version: '1.1.0', dependencies: { x: '2.0.0' } },
          'node_modules/y/node_modules/c': { version: '0.5.1', inBundle: true },
          'node_modules/y/node_modules/x': { version: '2.0.0', dependencies: { c: '^0.5.0' }, inBundle: true },
        },
      ],
      [
        'it asks anew for',
        {
          'node_modules/y': { version: '1.0.0', dependencies: { c: '^0.5.0', x: '2.0.0' } },
          'node_modules/y/node_modules/c': { version: '0.5.0' },
          'node_modules/y/node_modules/x': { version: '2.0.0', dependencies: { c: '^0.5.0' } },
        },
        {
          'node_modules/y': { version: '1.1.0', dependencies: { c: '^0.5.1', x: '2.0.0' } },
          'node_modules/y/node_modules/c': { version: '0.5.1' },
          'node_modules/y/node_modules/x': { version: '2.0.0', dependencies: { c: '^0.5.0' } },
        },
      ],
    ])('holds back no package whose new release renews that copy %s', (_case, yBefore, yAfter) => {
      const before = reachBefore(yBefore);
      const after = reachAfter(yAfter);
      const reported = findLoweredPins(before, after, ['c']);

      expect(reported).toEqual([{ path: 'node_modules/x/node_modules/c', from: '2.0.0', to: '1.0.0' }]);
      expect(holdBackFor(before, after, { update: ['k', 'p', 'x', 'y'], lowered: reported })).toEqual(['p', 'x']);
    });
  });

  it('holds back no package whose new release adds a dependency it loads from its own copy, though a lowered pin sat on its path', () => {
    const addedBefore = lockfile({
      '': { name: 'root', dependencies: { a: '^1.0.0', d: '^1.0.0' } },
      'node_modules/a': { version: '1.0.0' },
      'node_modules/d': { version: '1.0.0', dependencies: { c: '^1.0.0' } },
      'node_modules/c': { version: '1.0.1' },
    });
    const addedAfter = lockfile({
      '': { name: 'root', dependencies: { a: '^1.0.0', d: '^1.0.0' } },
      'node_modules/a': { version: '1.1.0', dependencies: { c: '^2.0.0' } },
      'node_modules/a/node_modules/c': { version: '2.0.0' },
      'node_modules/d': { version: '1.1.0', dependencies: { c: '1.0.0' } },
      'node_modules/c': { version: '1.0.0' },
    });
    const reported = findLoweredPins(addedBefore, addedAfter, ['c']);

    expect(reported).toEqual([{ path: 'node_modules/c', from: '1.0.1', to: '1.0.0' }]);
    expect(holdBackFor(addedBefore, addedAfter, { update: ['a', 'd'], lowered: reported })).toEqual(['d']);
  });

  it('names a pin moved back to a workspace by the link that loads it, not by the folder a registry package shares', () => {
    const swapBefore = lockfile({
      '': { name: 'root', workspaces: ['foo'], dependencies: { foo: '^1.0.0', x: '^1.0.0' } },
      foo: { name: 'ws', version: '2.0.0' },
      'node_modules/ws': { resolved: 'foo', link: true },
      'node_modules/x': { version: '1.0.0', dependencies: { ws: '^1.0.0' } },
      'node_modules/x/node_modules/ws': { version: '1.0.1' },
      'node_modules/foo': { version: '1.0.0' },
    });
    const swapAfter = lockfile({
      '': { name: 'root', workspaces: ['foo'], dependencies: { foo: '^1.0.0', x: '^1.0.0' } },
      foo: { name: 'ws', version: '2.0.0' },
      'node_modules/ws': { resolved: 'foo', link: true },
      'node_modules/x': { version: '1.1.0', dependencies: { ws: '^2.0.0' } },
      'node_modules/foo': { version: '1.1.0' },
    });
    const reported = findLoweredPins(swapBefore, swapAfter, ['ws']);

    expect(reported).toEqual([{ path: 'foo', from: '1.0.1', to: '2.0.0' }]);
    expect(holdBackFor(swapBefore, swapAfter, { update: ['foo', 'ws', 'x'], lowered: reported })).toEqual(['ws', 'x']);
  });

  it('names a pin moved back to a workspace only by the links that load it, not by links to other workspaces', () => {
    const linkedBefore = lockfile({
      '': { name: 'root', workspaces: ['foo', 'bar'], dependencies: { x: '^1.0.0' } },
      foo: { name: 'ws', version: '2.0.0' },
      bar: { name: 'other', version: '1.0.0' },
      'node_modules/ws': { resolved: 'foo', link: true },
      'node_modules/other': { resolved: 'bar', link: true },
      'node_modules/x': { version: '1.0.0', dependencies: { ws: '^1.0.0' } },
      'node_modules/x/node_modules/ws': { version: '1.0.1' },
    });
    const linkedAfter = lockfile({
      '': { name: 'root', workspaces: ['foo', 'bar'], dependencies: { x: '^1.0.0' } },
      foo: { name: 'ws', version: '2.0.0' },
      bar: { name: 'other', version: '1.0.0' },
      'node_modules/ws': { resolved: 'foo', link: true },
      'node_modules/other': { resolved: 'bar', link: true },
      'node_modules/x': { version: '1.1.0', dependencies: { ws: '^2.0.0' } },
    });
    const reported = findLoweredPins(linkedBefore, linkedAfter, ['ws']);

    expect(reported).toEqual([{ path: 'foo', from: '1.0.1', to: '2.0.0' }]);
    expect(holdBackFor(linkedBefore, linkedAfter, { update: ['other', 'ws', 'x'], lowered: reported })).toEqual(['ws', 'x']);
  });

  it('holds back no registry package for a copy bundled in a workspace whose folder it is named after', () => {
    const bundledBefore = lockfile({
      '': { name: 'root', workspaces: ['foo'], dependencies: { foo: '^1.0.0' } },
      foo: { name: 'ws', version: '1.0.0', dependencies: { b: '^1.0.0' } },
      'foo/node_modules/b': { version: '1.0.0', dependencies: { p: '^2.0.0' }, inBundle: true },
      'node_modules/foo': { version: '1.0.0' },
      'node_modules/p': { version: '2.0.0' },
      'node_modules/ws': { resolved: 'foo', link: true },
    });
    const bundledAfter = lockfile({
      '': { name: 'root', workspaces: ['foo'], dependencies: { foo: '^1.0.0' } },
      foo: { name: 'ws', version: '1.0.0', dependencies: { b: '^1.0.0' } },
      'foo/node_modules/b': { version: '1.1.0', dependencies: { p: '^1.0.0' }, inBundle: true },
      'node_modules/foo': { version: '1.1.0' },
      'node_modules/p': { version: '1.0.0' },
      'node_modules/ws': { resolved: 'foo', link: true },
    });
    const reported = findLoweredPins(bundledBefore, bundledAfter, ['p']);

    expect(reported).toEqual([{ path: 'node_modules/p', from: '2.0.0', to: '1.0.0' }]);
    expect(holdBackFor(bundledBefore, bundledAfter, { update: ['b', 'foo'], lowered: reported })).toEqual(['b']);
  });

  it('holds back no registry package for a workspace whose folder it is named after and whose new version asks anew for the pin', () => {
    const askingBefore = lockfile({
      '': { name: 'root', workspaces: ['foo'], dependencies: { foo: '^1.0.0' } },
      foo: { name: 'ws', version: '1.0.0', dependencies: { p: '^2.0.0' } },
      'node_modules/foo': { version: '1.0.0' },
      'node_modules/p': { version: '2.0.0' },
      'node_modules/ws': { resolved: 'foo', link: true },
    });
    const askingAfter = lockfile({
      '': { name: 'root', workspaces: ['foo'], dependencies: { foo: '^1.0.0' } },
      foo: { name: 'ws', version: '1.1.0', dependencies: { p: '^1.0.0' } },
      'node_modules/foo': { version: '1.1.0' },
      'node_modules/p': { version: '1.0.0' },
      'node_modules/ws': { resolved: 'foo', link: true },
    });
    const reported = findLoweredPins(askingBefore, askingAfter, ['p']);

    expect(reported).toEqual([{ path: 'node_modules/p', from: '2.0.0', to: '1.0.0' }]);
    expect(holdBackFor(askingBefore, askingAfter, { update: ['foo'], lowered: reported })).toEqual([]);
  });

  it('holds back no package for asking anew for a workspace that pulls the pin, or ships a copy that does', () => {
    const linkBefore = lockfile({
      '': { name: 'root', workspaces: ['foo'], dependencies: { x: '^1.0.0' } },
      foo: { name: 'ws', version: '1.0.0', dependencies: { b: '^1.0.0', p: '^2.0.0' } },
      'foo/node_modules/b': { version: '1.0.0', dependencies: { p: '^2.0.0' }, inBundle: true },
      'node_modules/ws': { resolved: 'foo', link: true },
      'node_modules/x': { version: '1.0.0', dependencies: { ws: '^1.0.0' } },
      'node_modules/x/node_modules/ws': { version: '1.0.0' },
      'node_modules/p': { version: '2.0.0' },
    });
    const linkAfter = lockfile({
      '': { name: 'root', workspaces: ['foo'], dependencies: { x: '^1.0.0' } },
      foo: { name: 'ws', version: '1.1.0', dependencies: { b: '^1.0.0', p: '^1.0.0' } },
      'foo/node_modules/b': { version: '1.1.0', dependencies: { p: '^1.0.0' }, inBundle: true },
      'node_modules/ws': { resolved: 'foo', link: true },
      'node_modules/x': { version: '1.1.0', dependencies: { ws: '^1.1.0' } },
      'node_modules/p': { version: '1.0.0' },
    });
    const reported = findLoweredPins(linkBefore, linkAfter, ['p']);

    expect(reported).toEqual([{ path: 'node_modules/p', from: '2.0.0', to: '1.0.0' }]);
    expect(holdBackFor(linkBefore, linkAfter, { update: ['b', 'x'], lowered: reported })).toEqual(['b']);
  });
});

describe('comparing two lockfiles', () => {
  const valid = lockfile({ '': { name: 'root' }, 'node_modules/c': { version: '1.0.0' } });
  const comparisons: [string, (beforeText: string, afterText: string) => unknown][] = [
    ['findMajorBumps', (beforeText, afterText) => findMajorBumps(beforeText, afterText)],
    ['findLoweredPins', (beforeText, afterText) => findLoweredPins(beforeText, afterText, ['c'])],
    ['holdBackFor', (beforeText, afterText) => holdBackFor(beforeText, afterText, { update: ['c'], lowered: [] })],
    ['planPinRefresh', (beforeText, afterText) => planPinRefresh(beforeText, afterText, [])],
    ['summarizeRefresh', (beforeText, afterText) => summarizeRefresh(beforeText, afterText)],
  ];
  const shapes: [string, string][] = [
    ['no packages map, as lockfileVersion 1 writes it', JSON.stringify({ lockfileVersion: 1, dependencies: {} })],
    ['a packages list', JSON.stringify({ lockfileVersion: 3, packages: [] })],
  ];
  const cases = comparisons.flatMap(([name, compare]) => shapes.map(([shape, text]) => ({ name, shape, text, compare })));

  it.each(cases)('$name refuses a lockfile with $shape on either side, rather than reading it as an empty tree', ({ text, compare }) => {
    expect(() => compare(text, valid)).toThrow('has no packages map');
    expect(() => compare(valid, text)).toThrow('has no packages map');
  });
});

describe('formatLoweredPins', () => {
  it('names each moved pin by package, move and folder, and never prints a missing version as text', () => {
    const moved = [
      { path: 'node_modules/p/node_modules/@s/c', from: '1.0.1', to: '1.0.0' },
      { path: 'node_modules/d', from: '2.0.1', to: undefined },
      { path: 'node_modules/e', from: undefined, to: '3.0.0' },
    ];

    expect(formatLoweredPins(moved)).toBe(
      '@s/c 1.0.1 → 1.0.0 at node_modules/p/node_modules/@s/c; d 2.0.1 → unversioned at node_modules/d; e unversioned → 3.0.0 at node_modules/e',
    );
  });
});

describe('lockfile versions that are not strings', () => {
  /** A lockfile in which the root loads `c` at `version`. */
  function pinned(version: unknown): string {
    return lockfile({
      '': { name: 'root', dependencies: { c: '^1.0.0' } },
      'node_modules/c': { version },
    });
  }

  const CORRUPT = 'package-lock.json records a version that is not a string at "node_modules/c"';

  const NOT_STRINGS: [string, unknown][] = [
    ['an array', ['1.0.2']],
    ['an object with no text form', { toString: 1 }],
    ['a number', 2],
    ['null', null],
  ];

  const CHECKS: [string, (before: string, after: string) => unknown][] = [
    ['the refresh summary', (before, after) => summarizeRefresh(before, after)],
    ['the major-version check', (before, after) => findMajorBumps(before, after)],
    ['the lowered-pin check', (before, after) => findLoweredPins(before, after, ['c'])],
    ['the pin plan', (before, after) => planPinRefresh(before, after, [])],
    [
      'the hold-back',
      (before, after) =>
        holdBackFor(before, after, { update: ['c'], lowered: [{ path: 'node_modules/c', from: '1.0.1', to: '1.0.0' }] }),
    ],
  ];

  describe.each(CHECKS)('%s', (_check, run) => {
    it.each(NOT_STRINGS)('refuses %s before the refresh, even beside the string that spells it', (_case, version) => {
      expect(() => run(pinned(version), pinned(JSON.stringify(version)))).toThrow(CORRUPT);
    });

    it.each(NOT_STRINGS)('refuses %s after the refresh, even beside the string that spells it', (_case, version) => {
      expect(() => run(pinned(JSON.stringify(version)), pinned(version))).toThrow(CORRUPT);
    });
  });
});
