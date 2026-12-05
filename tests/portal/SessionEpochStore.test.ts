import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import SessionEpochStore from '../../src/Portal/SessionEpochStore.js';
import type { IFileSystem } from '../../src/Storage/FileSystemPort.js';
import createNodeFileSystem from '../../src/Storage/NodeFileSystem.js';
import { fail, isFail, isSuccess } from '../../src/Types/Index.js';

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
    expect(JSON.parse(readFileSync(path, 'utf8'))).toEqual({
      epoch: NOW, revokedThrough: 0, issuedThrough: 0,
    });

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

  it('rejects an epoch-only file as damage', () => {
    const stored = JSON.stringify({ epoch: NOW });
    writeFileSync(path, stored);
    expect(isFail(store.current())).toBe(true);
    expect(isFail(store.revokedThrough())).toBe(true);
    expect(isFail(store.bump(NOW + 1))).toBe(true);
    expect(readFileSync(path, 'utf8')).toBe(stored);
  });

  it('rejects non-finite initialization values', () => {
    expect(isFail(store.initialize(Number.NaN))).toBe(true);
    expect(isFail(store.initialize(0, Number.POSITIVE_INFINITY))).toBe(true);
    expect(isFail(store.current())).toBe(true);
  });

  it('rejects non-finite mutations without changing valid state', () => {
    store.initialize(NOW);
    expect(isFail(store.bump(Number.POSITIVE_INFINITY))).toBe(true);
    expect(isFail(store.reconcile(Number.NaN, 0))).toBe(true);
    expect(isFail(store.reconcile(NOW, Number.NaN))).toBe(true);
    const current = store.current();
    if (isFail(current)) throw new Error(current.message);
    expect(current.data).toBe(NOW);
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

  it('records the newest revoked issue time without moving the epoch', () => {
    store.initialize(NOW);
    const noted = store.noteRevoked(NOW + 60);
    if (isFail(noted)) throw new Error(noted.message);
    expect(noted.data).toBe(NOW + 60);
    const epoch = store.current();
    if (isFail(epoch)) throw new Error(epoch.message);
    expect(epoch.data).toBe(NOW);
    const bound = store.revokedThrough();
    if (isFail(bound)) throw new Error(bound.message);
    expect(bound.data).toBe(NOW + 60);
    expect(JSON.parse(readFileSync(path, 'utf8'))).toEqual({
      epoch: NOW, revokedThrough: NOW + 60, issuedThrough: 0,
    });
  });

  it('reserves unique issue times above the epoch and persists them', () => {
    store.initialize(NOW);
    const first = store.reserveIssueTime(NOW);
    if (isFail(first)) throw new Error(first.message);
    expect(first.data).toBe(NOW + 1);
    const second = store.reserveIssueTime(NOW);
    if (isFail(second)) throw new Error(second.message);
    expect(second.data).toBe(NOW + 2);

    const reopened = new SessionEpochStore(createNodeFileSystem(), path);
    const third = reopened.reserveIssueTime(NOW);
    if (isFail(third)) throw new Error(third.message);
    expect(third.data).toBe(NOW + 3);

    const current = reopened.current();
    if (isFail(current)) throw new Error(current.message);
    expect(current.data).toBe(NOW);
    expect(JSON.parse(readFileSync(path, 'utf8'))).toEqual({
      epoch: NOW, revokedThrough: 0, issuedThrough: NOW + 3,
    });
  });

  it('reserves above a future epoch so later tokens skip the cutoff', () => {
    store.initialize(NOW);
    const raised = store.reconcile(NOW + 100, 0);
    if (isFail(raised)) throw new Error(raised.message);
    const first = store.reserveIssueTime(NOW);
    if (isFail(first)) throw new Error(first.message);
    expect(first.data).toBe(NOW + 101);
    const second = store.reserveIssueTime(NOW);
    if (isFail(second)) throw new Error(second.message);
    expect(second.data).toBe(NOW + 102);
  });

  it('keeps the reserved stamp across an epoch bump', () => {
    store.initialize(NOW);
    const first = store.reserveIssueTime(NOW + 60);
    if (isFail(first)) throw new Error(first.message);
    const bumped = store.bump(NOW + 10);
    if (isFail(bumped)) throw new Error(bumped.message);
    const second = store.reserveIssueTime(NOW + 10);
    if (isFail(second)) throw new Error(second.message);
    expect(second.data).toBeGreaterThan(first.data);
    expect(JSON.parse(readFileSync(path, 'utf8'))).toEqual({
      epoch: bumped.data, revokedThrough: 0, issuedThrough: second.data,
    });
  });

  it('fails issuance when the epoch is missing or damaged', () => {
    expect(isFail(store.reserveIssueTime(NOW))).toBe(true);
    writeFileSync(path, 'not-json{');
    expect(isFail(store.reserveIssueTime(NOW))).toBe(true);
  });

  it('rejects issuance stamps that cannot advance safely', () => {
    store.initialize(NOW);
    writeFileSync(path, JSON.stringify({
      epoch: NOW, revokedThrough: 0, issuedThrough: Number.MAX_SAFE_INTEGER,
    }));
    expect(isFail(store.reserveIssueTime(NOW))).toBe(true);

    writeFileSync(path, JSON.stringify({
      epoch: NOW, revokedThrough: 0, issuedThrough: 1e20,
    }));
    expect(isFail(store.reserveIssueTime(NOW))).toBe(true);
  });

  it('never lowers the revoked bound', () => {
    store.initialize(NOW, 0, NOW + 60);
    expect(isSuccess(store.noteRevoked(NOW + 10))).toBe(true);
    const bound = store.revokedThrough();
    if (isFail(bound)) throw new Error(bound.message);
    expect(bound.data).toBe(NOW + 60);
  });

  it('raises the epoch and bound together without lowering either', () => {
    store.initialize(NOW);
    const raised = store.reconcile(NOW + 10, NOW + 60);
    if (isFail(raised)) throw new Error(raised.message);
    expect(raised.data).toBe(NOW + 10);
    const bound = store.revokedThrough();
    if (isFail(bound)) throw new Error(bound.message);
    expect(bound.data).toBe(NOW + 60);
    const again = store.reconcile(NOW + 5, NOW + 20);
    if (isFail(again)) throw new Error(again.message);
    expect(again.data).toBe(NOW + 10);
  });

  it('fails closed on a damaged file', () => {
    writeFileSync(path, 'not-json{');
    const current = store.current();
    expect(isFail(current)).toBe(true);
    expect(isFail(store.bump(NOW))).toBe(true);
  });

  it('reports failure when the parent directory cannot be synced', () => {
    const real = createNodeFileSystem();
    let failSync = false;
    const wrapped: IFileSystem = {
      ...real,
      syncDirectory: (directoryPath) => (failSync
        ? fail('sync failed', { status: 'EIO' })
        : real.syncDirectory(directoryPath)),
    };
    const syncedStore = new SessionEpochStore(wrapped, path);
    const created = syncedStore.initialize(NOW);
    if (isFail(created)) throw new Error(created.message);
    failSync = true;
    expect(isFail(syncedStore.bump(NOW + 1))).toBe(true);
  });

  it('retries the directory flush before accepting existing state', () => {
    const real = createNodeFileSystem();
    let failSync = false;
    const wrapped: IFileSystem = {
      ...real,
      syncDirectory: (directoryPath) => (failSync
        ? fail('sync failed', { status: 'EIO' })
        : real.syncDirectory(directoryPath)),
    };
    const syncedStore = new SessionEpochStore(wrapped, path);
    const created = syncedStore.initialize(NOW);
    if (isFail(created)) throw new Error(created.message);
    const noted = syncedStore.noteRevoked(NOW + 60);
    if (isFail(noted)) throw new Error(noted.message);

    failSync = true;
    expect(isFail(syncedStore.reconcile(NOW, NOW + 60))).toBe(true);
    expect(isFail(syncedStore.noteRevoked(NOW + 60))).toBe(true);
    expect(isFail(syncedStore.initialize(NOW))).toBe(true);
    const reopened = new SessionEpochStore(wrapped, path);
    expect(isFail(reopened.initialize(NOW))).toBe(true);

    failSync = false;
    expect(isSuccess(reopened.initialize(NOW))).toBe(true);
  });

  it('accepts the winner when another writer creates the epoch first', () => {
    const real = createNodeFileSystem();
    let inject = false;
    const racing: IFileSystem = {
      ...real,
      publishExclusive: (stagePath, finalPath) => {
        if (inject) {
          inject = false;
          writeFileSync(
            finalPath, JSON.stringify({ epoch: NOW - 1, revokedThrough: 0 }),
          );
        }
        return real.publishExclusive(stagePath, finalPath);
      },
    };
    const racingStore = new SessionEpochStore(racing, path);
    inject = true;
    const created = racingStore.initialize(NOW);
    if (isFail(created)) throw new Error(created.message);
    expect(created.data.created).toBe(false);
    expect(created.data.epoch).toBe(NOW - 1);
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
