import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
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
  dir = mkdtempSync(join(tmpdir(), 'session-epoch-'));
  path = join(dir, 'session-epoch.json');
  store = new SessionEpochStore(createNodeFileSystem(), path);
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe('SessionEpochStore', () => {
  it('creates the epoch on first use and reports it persisted', () => {
    const created = store.initialize(NOW);
    if (isFail(created)) throw new Error(created.message);
    expect(created.data).toEqual({ epoch: NOW, created: true });
    expect(JSON.parse(readFileSync(path, 'utf8'))).toEqual({ epoch: NOW });

    const current = store.current();
    if (isFail(current)) throw new Error(current.message);
    expect(current.data).toBe(NOW);
  });

  it('fails current when no epoch has been created', () => {
    expect(isFail(store.current())).toBe(true);
  });

  it('reports whether a valid epoch exists without creating one', () => {
    const absent = store.exists();
    if (isFail(absent)) throw new Error(absent.message);
    expect(absent.data).toBe(false);
    store.initialize(NOW);
    const present = store.exists();
    if (isFail(present)) throw new Error(present.message);
    expect(present.data).toBe(true);
  });

  it('bumps the epoch past the clock and persists it', () => {
    store.initialize(NOW);
    const bumped = store.bump(NOW + 5);
    if (isFail(bumped)) throw new Error(bumped.message);
    expect(bumped.data).toBe(NOW + 5);
    const current = store.current();
    if (isFail(current)) throw new Error(current.message);
    expect(current.data).toBe(NOW + 5);
  });

  it('never moves the epoch backwards', () => {
    store.initialize(NOW);
    store.bump(NOW + 100);
    const bumped = store.bump(NOW + 10);
    if (isFail(bumped)) throw new Error(bumped.message);
    expect(bumped.data).toBe(NOW + 101);
  });

  it('fails closed on a damaged file', () => {
    writeFileSync(path, 'not-json{');
    const current = store.current();
    expect(isFail(current)).toBe(true);
    expect(isFail(store.bump(NOW))).toBe(true);
  });

  it('rejects a healthy file without an epoch', () => {
    writeFileSync(path, JSON.stringify({ other: 1 }));
    expect(isFail(store.current())).toBe(true);
  });

  it('rejects a non-numeric epoch', () => {
    writeFileSync(path, JSON.stringify({ epoch: 'now' }));
    expect(isFail(store.current())).toBe(true);
  });

  it('sweeps staged leftovers', () => {
    store.initialize(NOW);
    expect(isSuccess(store.sweepStagedLeftovers())).toBe(true);
  });
});
