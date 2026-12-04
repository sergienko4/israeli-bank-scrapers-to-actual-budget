import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import ConfigurationError from '../../src/Errors/ConfigurationError.js';
import openSessionEpochStore from '../../src/Portal/SessionEpochWiring.js';
import {
  resolveSessionEpochPath, resolveSessionRevocationsPath,
} from '../../src/Portal/SessionStorePaths.js';
import { isFail, isSuccess } from '../../src/Types/Index.js';

const NOW = 1_700_000_000_000;
let dir: string | undefined;

afterEach(() => {
  vi.unstubAllEnvs();
  if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
  dir = undefined;
});

describe('session store paths', () => {
  it('defaults to the Docker data volume', () => {
    vi.stubEnv('SESSION_EPOCH_PATH', undefined);
    vi.stubEnv('SESSION_REVOCATIONS_PATH', undefined);
    expect(resolveSessionEpochPath()).toBe('/app/data/session-epoch.json');
    expect(resolveSessionRevocationsPath()).toBe('/app/data/session-revocations.json');
  });

  it('falls back on a blank override', () => {
    vi.stubEnv('SESSION_EPOCH_PATH', '   ');
    expect(resolveSessionEpochPath()).toBe('/app/data/session-epoch.json');
  });

  it('honours absolute overrides', () => {
    vi.stubEnv('SESSION_EPOCH_PATH', '/data/epoch.json');
    vi.stubEnv('SESSION_REVOCATIONS_PATH', '/data/revocations.json');
    expect(resolveSessionEpochPath()).toBe('/data/epoch.json');
    expect(resolveSessionRevocationsPath()).toBe('/data/revocations.json');
  });

  it('rejects a relative epoch path', () => {
    vi.stubEnv('SESSION_EPOCH_PATH', 'data/epoch.json');
    expect(() => resolveSessionEpochPath()).toThrow(ConfigurationError);
    expect(() => resolveSessionEpochPath()).toThrow(/SESSION_EPOCH_PATH/);
  });

  it('rejects a relative revocation path', () => {
    vi.stubEnv('SESSION_REVOCATIONS_PATH', 'data/revocations.json');
    expect(() => resolveSessionRevocationsPath()).toThrow(ConfigurationError);
    expect(() => resolveSessionRevocationsPath()).toThrow(/SESSION_REVOCATIONS_PATH/);
  });

  it('opens the epoch store at the configured path', () => {
    dir = mkdtempSync(join(tmpdir(), 'session-paths-'));
    vi.stubEnv('SESSION_EPOCH_PATH', join(dir, 'epoch.json'));
    const store = openSessionEpochStore();
    const created = store.initialize(NOW);
    if (isFail(created)) throw new Error(created.message);
    expect(created.data.epoch).toBe(NOW);
    const current = store.current();
    if (isFail(current)) throw new Error(current.message);
    expect(current.data).toBe(NOW);
    expect(isSuccess(store.sweepStagedLeftovers())).toBe(true);
  });
});
