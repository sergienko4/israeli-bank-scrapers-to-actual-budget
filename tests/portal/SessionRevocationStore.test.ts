import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import SessionRevocationStore from '../../src/Portal/SessionRevocationStore.js';
import type { IFileSystem } from '../../src/Storage/FileSystemPort.js';
import createNodeFileSystem from '../../src/Storage/NodeFileSystem.js';
import { fail, isFail, isSuccess } from '../../src/Types/Index.js';

const NOW = 1_700_000_000_000;
const HOUR = 60 * 60 * 1000;

let dir: string;
let path: string;
let store: SessionRevocationStore;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'session-revocations-'));
  path = join(dir, 'session-revocations.json');
  store = new SessionRevocationStore(createNodeFileSystem(), path);
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe('SessionRevocationStore', () => {
  it('creates an empty list on first deploy', () => {
    const created = store.initialize(NOW);
    expect(isSuccess(created)).toBe(true);
    expect(JSON.parse(readFileSync(path, 'utf8'))).toEqual({ revoked: [], epoch: NOW });
    const revoked = store.isRevoked('jti-a', NOW);
    if (isFail(revoked)) throw new Error(revoked.message);
    expect(revoked.data).toBe(false);
  });



  it('marks a first-start file until the epoch is written', () => {
    expect(isSuccess(store.initializeBootstrap(NOW))).toBe(true);
    expect(JSON.parse(readFileSync(path, 'utf8'))).toEqual({
      revoked: [], epoch: NOW, bootstrap: true,
    });
    const marked = store.isBootstrap(NOW);
    if (isFail(marked)) throw new Error(marked.message);
    expect(marked.data).toBe(true);
    expect(isSuccess(store.completeBootstrap(NOW))).toBe(true);
    expect(JSON.parse(readFileSync(path, 'utf8'))).toEqual({
      revoked: [], epoch: NOW,
    });
  });

  it('revokes a jti until its expiry and persists it', () => {
    store.initialize(NOW);
    expect(isSuccess(store.revoke('jti-a', NOW + HOUR, { iat: NOW, now: NOW }))).toBe(true);
    const reopened = new SessionRevocationStore(createNodeFileSystem(), path);
    const revoked = reopened.isRevoked('jti-a', NOW + 1);
    if (isFail(revoked)) throw new Error(revoked.message);
    expect(revoked.data).toBe(true);
  });

  it('forgets a jti after the cookie expiry', () => {
    store.initialize(NOW);
    store.revoke('jti-a', NOW + HOUR, { iat: NOW, now: NOW });
    const revoked = store.isRevoked('jti-a', NOW + HOUR + 1);
    if (isFail(revoked)) throw new Error(revoked.message);
    expect(revoked.data).toBe(false);
  });

  it('reports whether the file exists without creating one', () => {
    const absent = store.exists(NOW);
    if (isFail(absent)) throw new Error(absent.message);
    expect(absent.data).toBe(false);
    store.initialize(NOW);
    const present = store.exists(NOW);
    if (isFail(present)) throw new Error(present.message);
    expect(present.data).toBe(true);
  });

  it('returns the newest revoked issue time', () => {
    store.initialize(NOW);
    store.revoke('jti-a', NOW + HOUR, { iat: NOW + 10, now: NOW });
    store.revoke('jti-b', NOW + HOUR, { iat: NOW + 20, now: NOW });
    const latest = store.latestIssuedAt(NOW);
    if (isFail(latest)) throw new Error(latest.message);
    expect(latest.data).toBe(NOW + 20);
  });

  it('reports the bound of tombstones a write would prune', () => {
    store.initialize(NOW);
    store.revoke('jti-a', NOW + HOUR, { iat: NOW + 10, now: NOW });
    const expired = store.expiredIssuedAt(NOW + HOUR + 1);
    if (isFail(expired)) throw new Error(expired.message);
    expect(expired.data).toEqual({ hasExpired: true, bound: NOW + 10 });
  });

  it('reports a zero issue time as an expired boundary', () => {
    store.initialize(0);
    store.revoke('jti-zero', NOW + HOUR, { iat: 0, now: 0 });
    const expired = store.expiredIssuedAt(NOW + HOUR + 1);
    if (isFail(expired)) throw new Error(expired.message);
    expect(expired.data).toEqual({ hasExpired: true, bound: 0 });
  });

  it('rejects an entry without a trustworthy issue time', () => {
    const stored = JSON.stringify({
      revoked: [{ jti: 'jti-a', expiresAt: NOW + HOUR }], epoch: NOW,
    });
    writeFileSync(path, stored);
    expect(isFail(store.isRevoked('jti-a', NOW))).toBe(true);
    expect(isFail(store.latestIssuedAt(NOW))).toBe(true);
    expect(isFail(store.expiredIssuedAt(NOW + HOUR + 1))).toBe(true);
    expect(isFail(store.revoke('jti-b', NOW + HOUR, { iat: NOW, now: NOW }))).toBe(true);
    expect(readFileSync(path, 'utf8')).toBe(stored);
  });

  it('treats a missing file as damage when the epoch already existed', () => {
    const initialized = store.initialize(NOW, NOW);
    expect(isFail(initialized)).toBe(true);
    if (isFail(initialized)) expect(initialized.status).toBe('missing');
    expect(isFail(store.isRevoked('jti-a', NOW))).toBe(true);
  });

  it('fails closed on a damaged file and refuses to write it', () => {
    writeFileSync(path, 'not-json{');
    expect(isFail(store.isRevoked('jti-a', NOW))).toBe(true);
    expect(isFail(store.revoke('jti-a', NOW + HOUR, { iat: NOW, now: NOW }))).toBe(true);
    expect(readFileSync(path, 'utf8')).toBe('not-json{');
  });



  it('rejects a file without an epoch marker on initialization', () => {
    writeFileSync(path, JSON.stringify({ revoked: [] }));
    const initialized = store.initialize(NOW, NOW);
    expect(isFail(initialized)).toBe(true);
    if (isFail(initialized)) expect(initialized.status).toBe('stale');
  });

  it('rejects a markerless file on read', () => {
    writeFileSync(path, JSON.stringify({ revoked: [] }));
    expect(isFail(store.isRevoked('jti-a', NOW))).toBe(true);
  });

  it('rejects an entry with an invalid shape', () => {
    store.initialize(NOW);
    writeFileSync(path, JSON.stringify({ revoked: [{ jti: 'x' }], epoch: NOW }));
    expect(isFail(store.isRevoked('x', NOW))).toBe(true);
  });

  it('retries the directory flush after a failed initialization', () => {
    const real = createNodeFileSystem();
    let failSync = true;
    const wrapped: IFileSystem = {
      ...real,
      syncDirectory: (directoryPath) => (failSync
        ? fail('sync failed', { status: 'EIO' })
        : real.syncDirectory(directoryPath)),
    };
    const synced = new SessionRevocationStore(wrapped, path);
    expect(isFail(synced.initialize(NOW))).toBe(true);
    failSync = false;
    expect(isSuccess(synced.initialize(NOW))).toBe(true);
  });

  it('retries the directory flush after a failed revocation', () => {
    const real = createNodeFileSystem();
    let failSync = false;
    const wrapped: IFileSystem = {
      ...real,
      syncDirectory: (directoryPath) => (failSync
        ? fail('sync failed', { status: 'EIO' })
        : real.syncDirectory(directoryPath)),
    };
    const synced = new SessionRevocationStore(wrapped, path);
    expect(isSuccess(synced.initialize(NOW))).toBe(true);
    failSync = true;
    expect(isFail(synced.revoke('jti-a', NOW + HOUR, { iat: NOW, now: NOW }))).toBe(true);
    failSync = false;
    expect(isSuccess(synced.revoke('jti-a', NOW + HOUR, { iat: NOW, now: NOW }))).toBe(true);
    const revoked = synced.isRevoked('jti-a', NOW);
    if (isFail(revoked)) throw new Error(revoked.message);
    expect(revoked.data).toBe(true);
  });

  it('sweeps staged leftovers', () => {
    store.initialize(NOW);
    expect(isSuccess(store.sweepStagedLeftovers())).toBe(true);
  });
});
