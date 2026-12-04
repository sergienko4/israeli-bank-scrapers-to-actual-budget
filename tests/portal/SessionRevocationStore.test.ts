import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import SessionRevocationStore from '../../src/Portal/SessionRevocationStore.js';
import createNodeFileSystem from '../../src/Storage/NodeFileSystem.js';
import { isFail, isSuccess } from '../../src/Types/Index.js';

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
    const created = store.initialize(NOW, false);
    expect(isSuccess(created)).toBe(true);
    expect(JSON.parse(readFileSync(path, 'utf8'))).toEqual({ revoked: [] });
    const revoked = store.isRevoked('jti-a', NOW);
    if (isFail(revoked)) throw new Error(revoked.message);
    expect(revoked.data).toBe(false);
  });

  it('revokes a jti until its expiry and persists it', () => {
    store.initialize(NOW, false);
    expect(isSuccess(store.revoke('jti-a', NOW + HOUR, NOW))).toBe(true);
    const reopened = new SessionRevocationStore(createNodeFileSystem(), path);
    const revoked = reopened.isRevoked('jti-a', NOW + 1);
    if (isFail(revoked)) throw new Error(revoked.message);
    expect(revoked.data).toBe(true);
  });

  it('forgets a jti after the cookie expiry', () => {
    store.initialize(NOW, false);
    store.revoke('jti-a', NOW + HOUR, NOW);
    const revoked = store.isRevoked('jti-a', NOW + HOUR + 1);
    if (isFail(revoked)) throw new Error(revoked.message);
    expect(revoked.data).toBe(false);
  });

  it('treats a missing file as damage when the epoch already existed', () => {
    const initialized = store.initialize(NOW, true);
    expect(isFail(initialized)).toBe(true);
    if (isFail(initialized)) expect(initialized.status).toBe('missing');
    expect(isFail(store.isRevoked('jti-a', NOW))).toBe(true);
  });

  it('fails closed on a damaged file and refuses to write it', () => {
    writeFileSync(path, 'not-json{');
    expect(isFail(store.isRevoked('jti-a', NOW))).toBe(true);
    expect(isFail(store.revoke('jti-a', NOW + HOUR, NOW))).toBe(true);
    expect(readFileSync(path, 'utf8')).toBe('not-json{');
  });

  it('rejects an entry with an invalid shape', () => {
    store.initialize(NOW, false);
    writeFileSync(path, JSON.stringify({ revoked: [{ jti: 'x' }] }));
    expect(isFail(store.isRevoked('x', NOW))).toBe(true);
  });

  it('sweeps staged leftovers', () => {
    store.initialize(NOW, false);
    expect(isSuccess(store.sweepStagedLeftovers())).toBe(true);
  });
});
