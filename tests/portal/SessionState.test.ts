import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  createSession, readSession, type ISessionPayload,
} from '../../src/Portal/PortalSession.js';
import SessionEpochStore from '../../src/Portal/SessionEpochStore.js';
import SessionRevocationStore from '../../src/Portal/SessionRevocationStore.js';
import SessionState from '../../src/Portal/SessionState.js';
import createNodeFileSystem from '../../src/Storage/NodeFileSystem.js';
import type { IFileSystem } from '../../src/Storage/FileSystemPort.js';
import { fakeSessionPayload } from '../helpers/factories.js';
import { fail, isFail, isSuccess } from '../../src/Types/Index.js';

const NOW = 1_700_000_000_000;
const HOUR = 60 * 60 * 1000;

let dir: string;
let epochPath: string;
let revocationsPath: string;
let revocations: SessionRevocationStore;
let epoch: SessionEpochStore;
let state: SessionState;

/**
 * Builds a cookie payload with a live jti/iat.
 * @param over - Fields to override.
 * @returns A complete session payload.
 */
function cookie(over: Partial<ISessionPayload> = {}): ISessionPayload {
  return fakeSessionPayload({ jti: 'jti-a', iat: NOW, expires: NOW + HOUR, ...over });
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'session-state-'));
  epochPath = join(dir, 'epoch.json');
  revocationsPath = join(dir, 'revocations.json');
  revocations = new SessionRevocationStore(createNodeFileSystem(), revocationsPath);
  epoch = new SessionEpochStore(createNodeFileSystem(), epochPath);
  revocations.initialize(NOW);
  epoch.initialize(NOW);
  state = new SessionState(revocations, epoch);
});

afterEach(() => {
  vi.useRealTimers();
  rmSync(dir, { recursive: true, force: true });
});

describe('SessionState', () => {
  it('accepts a live cookie payload', () => {
    expect(isSuccess(state.check(cookie(), NOW))).toBe(true);
  });

  it('rejects a legacy cookie without jti/iat', () => {
    const { jti: _jti, iat: _iat, ...legacy } = cookie();
    expect(isFail(state.check(legacy, NOW))).toBe(true);
  });

  it('accepts a legacy access token without jti/iat', () => {
    const { jti: _jti, iat: _iat, ...access } = fakeSessionPayload({
      typ: 'access', expires: NOW + HOUR,
    });
    expect(isSuccess(state.check(access, NOW))).toBe(true);
  });

  it('rejects a revoked jti', () => {
    state.revoke('jti-a', NOW + HOUR, { iat: NOW, now: NOW });
    expect(isFail(state.check(cookie(), NOW + 1))).toBe(true);
  });

  it('rejects an issue time older than the epoch', () => {
    state.bump(NOW + 10);
    expect(isFail(state.check(cookie({ iat: NOW }), NOW + 11))).toBe(true);
  });

  it('fails closed when the revocation store is damaged', () => {
    writeFileSync(revocationsPath, 'not-json{');
    expect(isFail(state.check(cookie(), NOW))).toBe(true);
  });

  it('advances the epoch when revocation state is lost', () => {
    writeFileSync(revocationsPath, 'not-json{');
    expect(isFail(state.check(cookie(), NOW))).toBe(true);
    const current = epoch.current();
    if (isFail(current)) throw new Error(current.message);
    writeFileSync(revocationsPath, JSON.stringify({ revoked: [], epoch: current.data }));
    expect(isFail(state.check(cookie({ iat: NOW }), NOW + 1))).toBe(true);
  });

  it('bumps again on a second damage-and-repair cycle', () => {
    writeFileSync(revocationsPath, 'not-json{');
    expect(isFail(state.check(cookie(), NOW))).toBe(true);
    const first = epoch.current();
    if (isFail(first)) throw new Error(first.message);
    writeFileSync(revocationsPath, JSON.stringify({ revoked: [], epoch: first.data }));
    const live = cookie({ jti: 'jti-b', iat: NOW + 10 });
    expect(isSuccess(state.check(live, NOW + 11))).toBe(true);
    writeFileSync(revocationsPath, 'not-json{');
    expect(isFail(state.check(live, NOW + 12))).toBe(true);
    const second = epoch.current();
    if (isFail(second)) throw new Error(second.message);
    writeFileSync(revocationsPath, JSON.stringify({ revoked: [], epoch: second.data }));
    expect(isFail(state.check(live, NOW + 13))).toBe(true);
  });

  it('advances past a cookie issued in the damage millisecond', () => {
    const live = cookie({ iat: NOW });
    writeFileSync(revocationsPath, 'not-json{');
    expect(isFail(state.check(live, NOW))).toBe(true);
    const current = epoch.current();
    if (isFail(current)) throw new Error(current.message);
    writeFileSync(revocationsPath, JSON.stringify({ revoked: [], epoch: current.data }));
    expect(isFail(state.check(live, NOW))).toBe(true);
  });

  it('advances past a cookie when the clock rolls back', () => {
    const future = cookie({ jti: 'jti-d', iat: NOW + 10 });
    writeFileSync(revocationsPath, 'not-json{');
    expect(isFail(state.check(future, NOW))).toBe(true);
    const current = epoch.current();
    if (isFail(current)) throw new Error(current.message);
    expect(current.data).toBeGreaterThan(future.iat ?? 0);
    writeFileSync(revocationsPath, JSON.stringify({ revoked: [], epoch: current.data }));
    expect(isFail(state.check(future, NOW + 1))).toBe(true);
  });

  it('retries a failed damage bump before accepting a repaired session', () => {
    const old = cookie({ iat: NOW });
    writeFileSync(epochPath, 'not-json{');
    writeFileSync(revocationsPath, 'not-json{');
    expect(isFail(state.check(old, NOW + 1))).toBe(true);
    writeFileSync(revocationsPath, JSON.stringify({ revoked: [], epoch: NOW }));
    expect(isFail(state.check(old, NOW + 2))).toBe(true);
    writeFileSync(epochPath, JSON.stringify({ epoch: NOW, revokedThrough: 0 }));
    expect(isFail(state.check(old, NOW + 3))).toBe(true);
    const recovered = epoch.current();
    if (isFail(recovered)) throw new Error(recovered.message);
    const fresh = cookie({ jti: 'jti-c', iat: recovered.data });
    expect(isSuccess(state.check(fresh, NOW + 4))).toBe(true);
  });

  it('rejects a runtime repair whose marker is newer than the epoch', () => {
    const live = cookie({ jti: 'jti-a', iat: NOW + 10 });
    writeFileSync(
      revocationsPath, JSON.stringify({ revoked: [], epoch: NOW + 20 }),
    );
    expect(isFail(state.check(live, NOW + 11))).toBe(true);
  });

  it('invalidates a revoked cookie issued after the damage trigger', () => {
    const revoked = cookie({
      jti: 'jti-revoked', iat: NOW + 60, expires: NOW + 60 + HOUR,
    });
    const trigger = cookie({
      jti: 'jti-trigger', iat: NOW + 10, expires: NOW + 10 + HOUR,
    });
    state.revoke(revoked.jti ?? '', revoked.expires, { iat: revoked.iat ?? 0, now: NOW + 60 });
    writeFileSync(revocationsPath, 'not-json{');
    expect(isFail(state.check(trigger, NOW + 10))).toBe(true);
    const current = epoch.current();
    if (isFail(current)) throw new Error(current.message);
    expect(current.data).toBeGreaterThan(NOW + 60);
    writeFileSync(revocationsPath, JSON.stringify({ revoked: [], epoch: current.data }));
    expect(isFail(state.check(revoked, NOW + 11))).toBe(true);
    const fresh = cookie({
      jti: 'jti-fresh', iat: current.data, expires: current.data + HOUR,
    });
    expect(isSuccess(state.check(fresh, NOW + 12))).toBe(true);
  });

  it('does not revive a tombstone pruned after its expiry', () => {
    const first = cookie({ jti: 'jti-a', iat: NOW, expires: NOW + HOUR });
    state.revoke(first.jti ?? '', first.expires, { iat: first.iat ?? 0, now: NOW + 10 });
    const later = NOW + HOUR + 1;
    const second = cookie({
      jti: 'jti-b', iat: later, expires: later + HOUR,
    });
    state.revoke(second.jti ?? '', second.expires, { iat: second.iat ?? 0, now: later });
    const current = epoch.current();
    if (isFail(current)) throw new Error(current.message);
    expect(current.data).toBeGreaterThan(first.iat ?? 0);
    const live = cookie({
      jti: 'jti-c', iat: NOW + HOUR / 2, expires: NOW + HOUR / 2 + HOUR,
    });
    expect(isSuccess(state.check(live, later))).toBe(true);
    expect(isFail(state.check(first, NOW + 10))).toBe(true);
  });

  it('raises the epoch for an expired tombstone issued at zero', () => {
    writeFileSync(epochPath, JSON.stringify({ epoch: 0, revokedThrough: 0 }));
    writeFileSync(revocationsPath, JSON.stringify({ revoked: [], epoch: 0 }));
    const first = cookie({ jti: 'jti-zero', iat: 0, expires: NOW + HOUR });
    state.revoke(first.jti ?? '', first.expires, { iat: 0, now: NOW });
    const later = NOW + HOUR + 1;
    const second = cookie({ jti: 'jti-next', iat: later, expires: later + HOUR });
    state.revoke(second.jti ?? '', second.expires, { iat: second.iat ?? 0, now: later });
    const current = epoch.current();
    if (isFail(current)) throw new Error(current.message);
    expect(current.data).toBeGreaterThan(0);
    expect(isFail(state.check(first, NOW + 10))).toBe(true);
  });

  it('cuts past the persisted revoked bound on logout fallback', () => {
    const revoked = cookie({
      jti: 'jti-revoked', iat: NOW + 60, expires: NOW + 60 + HOUR,
    });
    state.revoke(revoked.jti ?? '', revoked.expires, { iat: revoked.iat ?? 0, now: NOW + 60 });
    writeFileSync(revocationsPath, 'not-json{');
    const bumped = state.bumpPast(NOW + 10);
    if (isFail(bumped)) throw new Error(bumped.message);
    expect(bumped.data).toBeGreaterThan(NOW + 60);
    writeFileSync(revocationsPath, JSON.stringify({ revoked: [], epoch: bumped.data }));
    expect(isFail(state.check(revoked, NOW + 11))).toBe(true);
  });

  it('leaves the epoch alone when it already rejects the cookie', () => {
    const raised = state.bump(NOW + 60);
    if (isFail(raised)) throw new Error(raised.message);
    const bumped = state.bumpPast(NOW + 10);
    if (isFail(bumped)) throw new Error(bumped.message);
    expect(bumped.data).toBe(raised.data);
    const current = epoch.current();
    if (isFail(current)) throw new Error(current.message);
    expect(current.data).toBe(raised.data);
    expect(isSuccess(state.check(cookie({ iat: raised.data + 1 }), NOW + 121))).toBe(true);
  });

  it('keeps sessions issued after the logged-out one across fallback logouts', () => {
    const signedOut = cookie({ jti: 'jti-a', iat: NOW + 10, expires: NOW + 10 + HOUR });
    const sibling = cookie({ jti: 'jti-c', iat: NOW + 15, expires: NOW + 15 + HOUR });
    const first = state.bumpPast(signedOut.iat ?? 0);
    if (isFail(first)) throw new Error(first.message);
    expect(isFail(state.check(signedOut, NOW + 21))).toBe(true);
    expect(isSuccess(state.check(sibling, NOW + 21))).toBe(true);
    const other = cookie({ jti: 'jti-b', iat: NOW + 30, expires: NOW + 30 + HOUR });
    state.revoke(other.jti ?? '', other.expires, { iat: other.iat ?? 0, now: NOW + 40 });
    const later = cookie({ jti: 'jti-d', iat: NOW + 35, expires: NOW + 35 + HOUR });
    const repeat = state.bumpPast(signedOut.iat ?? 0);
    if (isFail(repeat)) throw new Error(repeat.message);
    expect(isFail(state.check(other, NOW + 51))).toBe(true);
    expect(isFail(state.check(sibling, NOW + 51))).toBe(true);
    expect(isSuccess(state.check(later, NOW + 51))).toBe(true);
  });

  it('still fails a repeated fallback logout whose epoch file cannot be made durable', () => {
    const real = createNodeFileSystem();
    let failSync = false;
    const wrapped: IFileSystem = {
      ...real,
      syncDirectory: (directoryPath) => (failSync
        ? fail('EIO')
        : real.syncDirectory(directoryPath)),
    };
    const flaky = new SessionState(revocations, new SessionEpochStore(wrapped, epochPath));
    const first = flaky.bumpPast(NOW + 10);
    if (isFail(first)) throw new Error(first.message);
    failSync = true;
    expect(isFail(flaky.bumpPast(NOW + 10))).toBe(true);
  });

  it('records revocation damage before refusing to issue a token', () => {
    const revoked = cookie({
      jti: 'jti-revoked', iat: NOW + 60, expires: NOW + 60 + HOUR,
    });
    state.revoke(revoked.jti ?? '', revoked.expires, { iat: revoked.iat ?? 0, now: NOW + 60 });
    writeFileSync(revocationsPath, 'not-json{');
    expect(isFail(state.issueTime(NOW + 10))).toBe(true);
    const current = epoch.current();
    if (isFail(current)) throw new Error(current.message);
    expect(current.data).toBeGreaterThan(NOW + 60);
    writeFileSync(revocationsPath, JSON.stringify({ revoked: [], epoch: current.data }));
    const issued = state.issueTime(NOW + 11);
    if (isFail(issued)) throw new Error(issued.message);
    expect(issued.data).toBeGreaterThanOrEqual(current.data);
  });

  it('repairs check-recorded damage before issuing a token', () => {
    const trigger = cookie({ jti: 'jti-trigger', iat: NOW + 10 });
    writeFileSync(revocationsPath, 'not-json{');
    expect(isFail(state.check(trigger, NOW + 10))).toBe(true);
    const current = epoch.current();
    if (isFail(current)) throw new Error(current.message);
    writeFileSync(revocationsPath, JSON.stringify({ revoked: [], epoch: current.data }));
    const issued = state.issueTime(NOW + 11);
    expect(isSuccess(issued)).toBe(true);
  });

  it('issues unique sessions above a persisted future epoch', () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    state.bump(NOW + 60);
    const issued = state.issueTime(NOW + 10);
    if (isFail(issued)) throw new Error(issued.message);
    expect(issued.data).toBe(NOW + 61);
    const second = state.issueTime(NOW + 10);
    if (isFail(second)) throw new Error(second.message);
    expect(second.data).toBeGreaterThan(issued.data);
    const token = createSession(
      { google: false, password: true, fingerprint: 'fp', typ: 'cookie' },
      'secret', { ttlMs: HOUR, issuedAt: issued.data },
    );
    const parsed = readSession(token, 'secret');
    if (isFail(parsed)) throw new Error(parsed.message);
    expect(parsed.data.iat).toBe(NOW + 61);
    expect(isSuccess(state.check(parsed.data, NOW + 11))).toBe(true);
  });

  it('ends a session issued after the clock is set back on time', () => {
    expect(isSuccess(state.issueTime(NOW))).toBe(true);
    const setBack = NOW - 30 * 24 * HOUR;
    vi.useFakeTimers();
    vi.setSystemTime(setBack);
    const issued = state.issueTime(setBack);
    if (isFail(issued)) throw new Error(issued.message);
    const token = createSession(
      { google: false, password: true, fingerprint: 'fp', typ: 'cookie' },
      'secret', { ttlMs: HOUR, issuedAt: issued.data },
    );
    const parsed = readSession(token, 'secret');
    if (isFail(parsed)) throw new Error(parsed.message);
    expect(isSuccess(state.check(parsed.data, setBack))).toBe(true);
    vi.setSystemTime(setBack + HOUR);
    expect(isFail(readSession(token, 'secret'))).toBe(true);
  });

  it('fails issuance when the epoch store is missing', () => {
    rmSync(epochPath);
    expect(isFail(state.issueTime(NOW))).toBe(true);
  });
});
