import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, sep } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import resolveWithin, { resolveDataDir, resolveLogDir } from '../../src/Storage/PathContainment.js';

const roots: string[] = [];

/**
 * Creates a temporary base and an outside directory.
 * @returns Base and outside paths.
 */
function makeRoots(): { base: string; outside: string } {
  const root = mkdtempSync(join(tmpdir(), 'containment-'));
  roots.push(root);
  const base = join(root, 'base');
  const outside = join(root, 'outside');
  mkdirSync(base);
  mkdirSync(outside);
  return { base, outside };
}

afterEach(() => {
  while (roots.length) rmSync(roots.pop() as string, { recursive: true, force: true });
});

describe('resolveWithin', () => {
  it('accepts a relative child and a nonexistent child', () => {
    const { base } = makeRoots();
    expect(resolveWithin(base, join(base, 'child'))).toContain('child');
    expect(resolveWithin(base, join(base, 'new/nested'))).toContain('nested');
  });

  it('rejects a parent traversal', () => {
    const { base } = makeRoots();
    expect(() => resolveWithin(base, join(base, '../outside'))).toThrow(/escapes/);
  });

  it('rejects a parent segment even when it normalizes inside the base', () => {
    const { base } = makeRoots();
    expect(() => resolveWithin(base, [join(base, 'sub'), '..', 'child'].join(sep))).toThrow(/escapes/);
  });

  it('accepts the filesystem root as the base', () => {
    expect(() => resolveWithin('/', '/tmp')).not.toThrow();
  });

  it('rejects an absolute escape', () => {
    const { base, outside } = makeRoots();
    expect(() => resolveWithin(base, outside)).toThrow(/escapes/);
  });

  it('rejects a symlink escape', () => {
    const { base, outside } = makeRoots();
    symlinkSync(outside, join(base, 'link'));
    expect(() => resolveWithin(base, join(base, 'link/secret'))).toThrow(/escapes/);
  });

  it('rejects a symlinked candidate directory itself', () => {
    const { base, outside } = makeRoots();
    symlinkSync(outside, join(base, 'link'));
    expect(() => resolveWithin(base, join(base, 'link'))).toThrow(/escapes/);
  });

  it('resolves a nonexistent base through its symlinked ancestor', () => {
    const { base } = makeRoots();
    symlinkSync(base, join(base, 'alias'));
    const newBase = join(base, 'alias', 'newbase');
    expect(resolveWithin(newBase, join(newBase, 'child'))).toContain('child');
  });

  it('rejects a dangling symlink candidate', () => {
    const { base, outside } = makeRoots();
    symlinkSync(join(outside, 'missing'), join(base, 'dangling'));
    expect(() => resolveWithin(base, join(base, 'dangling'))).toThrow(/dangling/);
  });

  it('rejects a dangling symlink in the ancestor chain', () => {
    const { base, outside } = makeRoots();
    symlinkSync(join(outside, 'missing'), join(base, 'dangling'));
    expect(() => resolveWithin(base, join(base, 'dangling/child'))).toThrow(/dangling/);
  });

  it('rejects a dangling symlink with a trailing separator', () => {
    const { base, outside } = makeRoots();
    symlinkSync(join(outside, 'missing'), join(base, 'dangling'));
    expect(() => resolveWithin(base, `${join(base, 'dangling')}${sep}`)).toThrow(/dangling/);
  });

  it('rejects a dangling symlink with duplicate separators', () => {
    const { base, outside } = makeRoots();
    symlinkSync(join(outside, 'missing'), join(base, 'dangling'));
    expect(() => resolveWithin(base, `${join(base, 'dangling')}${sep}${sep}child`)).toThrow(/dangling/);
  });

  it('trims surrounding whitespace in the data directory', () => {
    expect(resolveDataDir(' ./data ')).toBe(resolveDataDir('./data'));
  });

  it('resolves an absent or blank data directory to ACTUAL_DATA_DIR, even with a parent segment', () => {
    const { base } = makeRoots();
    const previous = process.env.ACTUAL_DATA_DIR;
    process.env.ACTUAL_DATA_DIR = [base, 'sub', '..'].join(sep);
    try {
      expect(resolveDataDir()).toBe(realpathSync(base));
      expect(resolveDataDir('  ')).toBe(realpathSync(base));
    } finally {
      if (previous === undefined) delete process.env.ACTUAL_DATA_DIR;
      else process.env.ACTUAL_DATA_DIR = previous;
    }
  });

  it('ignores an empty ACTUAL_DATA_DIR base', () => {
    const previous = process.env.ACTUAL_DATA_DIR;
    process.env.ACTUAL_DATA_DIR = '';
    try {
      expect(() => resolveDataDir('./config')).toThrow(/escapes/);
    } finally {
      if (previous === undefined) delete process.env.ACTUAL_DATA_DIR;
      else process.env.ACTUAL_DATA_DIR = previous;
    }
  });

  it('ignores an empty LOG_DIR base', () => {
    const previous = process.env.LOG_DIR;
    process.env.LOG_DIR = '';
    try {
      expect(() => resolveLogDir('./config')).toThrow(/escapes/);
    } finally {
      if (previous === undefined) delete process.env.LOG_DIR;
      else process.env.LOG_DIR = previous;
    }
  });
});
