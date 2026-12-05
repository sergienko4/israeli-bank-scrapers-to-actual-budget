import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import SessionEpochStore from '../../src/Portal/SessionEpochStore.js';
import createNodeFileSystem from '../../src/Storage/NodeFileSystem.js';
import { isFail, isSuccess } from '../../src/Types/Index.js';

const NOW = 1_700_000_000_000;

let dir: string;
let path: string;
let store: SessionEpochStore;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'session-epoch-safety-'));
  path = join(dir, 'session-epoch.json');
  store = new SessionEpochStore(createNodeFileSystem(), path);
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe('SessionEpochStore safe-integer bounds', () => {
  it('rejects a persisted epoch outside the safe-integer range', () => {
    writeFileSync(path, JSON.stringify({ epoch: 1e20, revokedThrough: 0 }));
    expect(isFail(store.current())).toBe(true);
    expect(isFail(store.bump(NOW))).toBe(true);
  });

  it('rejects mutations that cannot be represented safely', () => {
    const created = store.initialize(NOW);
    if (isFail(created)) throw new Error(created.message);
    expect(isFail(store.bump(1e20))).toBe(true);
    expect(isFail(store.reconcile(1e20, 0))).toBe(true);
    expect(isFail(store.noteRevoked(1e20))).toBe(true);
    const current = store.current();
    if (isFail(current)) throw new Error(current.message);
    expect(current.data).toBe(NOW);
    expect(isSuccess(store.revokedThrough())).toBe(true);
  });
});
