import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, sep } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import applyContainedDataDir from '../../src/Config/ContainedDataDir.js';
import type { IImporterConfig } from '../../src/Types/Index.js';
import { isFail } from '../../src/Types/Index.js';
import { fakeImporterConfig } from '../helpers/factories.js';

const { mockLogger } = vi.hoisted(() => ({
  mockLogger: { info: vi.fn(), debug: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));
vi.mock('../../src/Logger/Index.js', () => ({ getLogger: () => mockLogger }));

const FALLBACK_WARNING =
  '⚠️  actual.init.dataDir is outside ACTUAL_DATA_DIR; using ACTUAL_DATA_DIR instead';
const previousBase = process.env.ACTUAL_DATA_DIR;

let root: string;
let base: string;
let outside: string;

/**
 * Builds a config whose `actual.init.dataDir` is the given value.
 * @param dataDir - The configured value, possibly absent or not a string.
 * @returns The config.
 */
function withDataDir(dataDir: unknown): IImporterConfig {
  const config = fakeImporterConfig();
  const init = { ...config.actual.init, dataDir: dataDir as string };
  return { ...config, actual: { ...config.actual, init } };
}

/**
 * Applies containment to the config, which must succeed.
 * @param config - The config to contain.
 * @returns The data directory the contained copy carries.
 */
function containedDataDir(config: IImporterConfig): string {
  const result = applyContainedDataDir(config);
  if (isFail(result)) throw new Error(result.message);
  return result.data.actual.init.dataDir;
}

/**
 * Creates a symlink inside the base that points at the given target.
 * @param target - Where the link points.
 * @returns The link's path.
 */
function linkInBase(target: string): string {
  const link = join(base, 'link');
  symlinkSync(target, link);
  return link;
}

beforeEach(() => {
  vi.clearAllMocks();
  root = mkdtempSync(join(tmpdir(), 'contained-data-'));
  base = join(root, 'base');
  outside = join(root, 'outside');
  mkdirSync(base);
  mkdirSync(outside);
  process.env.ACTUAL_DATA_DIR = base;
});

afterEach(() => {
  if (previousBase === undefined) delete process.env.ACTUAL_DATA_DIR;
  else process.env.ACTUAL_DATA_DIR = previousBase;
  rmSync(root, { recursive: true, force: true });
});

describe('applyContainedDataDir', () => {
  it('keeps a data directory inside ACTUAL_DATA_DIR and leaves the input unchanged', () => {
    const config = withDataDir(join(base, 'budget'));
    const result = applyContainedDataDir(config);
    if (isFail(result)) throw new Error(result.message);
    const init = { ...config.actual.init, dataDir: join(realpathSync(base), 'budget') };
    expect(result.data).toEqual({ ...config, actual: { ...config.actual, init } });
    expect(config.actual.init.dataDir).toBe(join(base, 'budget'));
    expect(mockLogger.warn).not.toHaveBeenCalled();
  });

  it.each([
    ['an absolute path outside it', (): string => outside],
    ['a path with a parent segment', (): string => [base, '..', 'outside'].join(sep)],
    ['a symlink that leads outside it', (): string => linkInBase(outside)],
    ['a dangling symlink', (): string => linkInBase(join(outside, 'missing'))],
  ])('uses ACTUAL_DATA_DIR, with one path-free warning, for %s', (_case, dataDirOf) => {
    expect(containedDataDir(withDataDir(dataDirOf()))).toBe(realpathSync(base));
    expect(mockLogger.warn).toHaveBeenCalledTimes(1);
    expect(mockLogger.warn).toHaveBeenCalledWith(FALLBACK_WARNING);
  });

  it.each([
    ['absent', undefined],
    ['blank', '   '],
    ['not a string', 42],
  ])('uses ACTUAL_DATA_DIR without a warning when dataDir is %s', (_case, dataDir) => {
    expect(containedDataDir(withDataDir(dataDir))).toBe(realpathSync(base));
    expect(mockLogger.warn).not.toHaveBeenCalled();
  });

  it('uses ACTUAL_DATA_DIR without a warning when dataDir repeats its parent-segment value', () => {
    const baseWithParent = [base, 'sub', '..'].join(sep);
    process.env.ACTUAL_DATA_DIR = baseWithParent;
    expect(containedDataDir(withDataDir(baseWithParent))).toBe(realpathSync(base));
    expect(mockLogger.warn).not.toHaveBeenCalled();
  });

  it('fails with a config error, without a warning, when ACTUAL_DATA_DIR is unusable', () => {
    const danglingBase = join(root, 'dangling-base');
    symlinkSync(join(root, 'missing'), danglingBase);
    process.env.ACTUAL_DATA_DIR = danglingBase;
    const result = applyContainedDataDir(withDataDir(outside));
    expect(isFail(result) && result.status).toBe('config-error');
    expect(isFail(result) && result.message)
      .toBe('ACTUAL_DATA_DIR cannot be resolved to a usable directory');
    expect(mockLogger.warn).not.toHaveBeenCalled();
  });
});
