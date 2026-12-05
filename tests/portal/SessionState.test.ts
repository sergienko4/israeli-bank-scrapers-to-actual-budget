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
import type { IFileSystem } from '../../src/Storage/FileSystemPort.js';
import createNodeFileSystem from '../../src/Storage/NodeFileSystem.js';
import { fakeSessionPayload } from '../helpers/factories.js';
import { fail, isFail, isSuccess, succeed } from '../../src/Types/Index.js';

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

  it('cuts past the revoked bound even when the epoch is newer than the cookie', () => {
    const revoked = cookie({
      jti: 'jti-revoked', iat: NOW + 60, expires: NOW + 60 + HOUR,
    });
    state.revoke(revoked.jti ?? '', revoked.expires, { iat: revoked.iat ?? 0, now: NOW + 60 });
    state.bump(NOW + 10);
    const bumped = state.bumpPast(NOW);
    if (isFail(bumped)) throw new Error(bumped.message);
    expect(bumped.data).toBeGreaterThan(NOW + 60);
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

  it('fails issuance when the epoch store is missing', () => {
    rmSync(epochPath);
    expect(isFail(state.issueTime(NOW))).toBe(true);
  });

  it('cuts an expired cookie without rejecting a newer live one', () => {
    const expired = cookie({ jti: 'jti-expired', iat: NOW, expires: NOW + HOUR });
    const live = cookie({ jti: 'jti-live', iat: NOW + 60, expires: NOW + 2 * HOUR });
    const cut = state.cutExpired(expired.iat ?? 0);
    if (isFail(cut)) throw new Error(cut.message);
    expect(isFail(state.check(expired, NOW + 2 * HOUR))).toBe(true);
    expect(isSuccess(state.check(live, NOW + 2 * HOUR))).toBe(true);
  });

  it('cuts past the durable bound when the revocation list is damaged', () => {
    const revoked = cookie({
      jti: 'jti-revoked', iat: NOW + 60, expires: NOW + 60 + HOUR,
    });
    state.revoke(revoked.jti ?? '', revoked.expires, { iat: revoked.iat ?? 0, now: NOW + 60 });
    writeFileSync(revocationsPath, 'not-json{');
    const cut = state.cutExpired(NOW);
    if (isFail(cut)) throw new Error(cut.message);
    expect(cut.data).toBeGreaterThan(NOW + 60);
  });

  it('fails the expired cut when the marker is ahead of the epoch', () => {
    writeFileSync(revocationsPath, JSON.stringify({ revoked: [], epoch: NOW + 20 }));
    expect(isFail(state.cutExpired(NOW))).toBe(true);
  });

  it('retains the observed floor when reconciliation fails', () => {
    const real = createNodeFileSystem();
    let shouldFail = true;
    const flaky: IFileSystem = {
      ...real,
      createExclusive: (filePath, contents) => {
        if (shouldFail) {
          shouldFail = false;
          return fail('transient write failure', { status: 'EIO' });
        }
        return real.createExclusive(filePath, contents);
      },
    };
    const flakyState = new SessionState(revocations, new SessionEpochStore(flaky, epochPath));
    writeFileSync(
      revocationsPath,
      JSON.stringify({
        revoked: [{ jti: 'jti-listed', expiresAt: NOW + 10 * HOUR, iat: NOW + 60 }],
        epoch: NOW + 20,
      }),
    );
    expect(isFail(flakyState.bumpPast(NOW + 10))).toBe(true);
    writeFileSync(revocationsPath, 'not-json{');
    const retried = flakyState.bumpPast(NOW + 10);
    if (isFail(retried)) throw new Error(retried.message);
    expect(retried.data).toBe(NOW + 61);
  });

  it('preserves bounds that were read when another read fails', () => {
    let failExpired = true;
    const partial = {
      marker: () => succeed(NOW + 60),
      latestIssuedAt: () => succeed(0),
      expiredIssuedAt: () => (failExpired
        ? fail('transient read failure')
        : succeed({ hasExpired: false, bound: 0 })),
      bounds: () => ({
        bounds: [NOW + 60, 0],
        complete: !failExpired,
      }),
      isRevoked: () => succeed(false),
    } as unknown as SessionRevocationStore;
    const partialState = new SessionState(partial, epoch);
    expect(isFail(partialState.bumpPast(NOW + 10))).toBe(true);
    failExpired = false;
    expect(isFail(partialState.check(cookie({ iat: NOW + 50 }), NOW))).toBe(true);
    const current = epoch.current();
    if (isFail(current)) throw new Error(current.message);
    expect(current.data).toBe(NOW + 61);
  });

  it('revokes after repairing the full listed bound', () => {
    writeFileSync(
      revocationsPath,
      JSON.stringify({
        revoked: [{ jti: 'jti-listed', expiresAt: NOW + 10 * HOUR, iat: NOW + 60 }],
        epoch: NOW + 20,
      }),
    );
    const revoked = state.revoke('jti-new', NOW + 2 * HOUR, { iat: NOW + 30, now: NOW });
    if (isFail(revoked)) throw new Error(revoked.message);
    const current = epoch.current();
    if (isFail(current)) throw new Error(current.message);
    expect(current.data).toBe(NOW + 61);
    const listed = revocations.isRevoked('jti-new', NOW);
    if (isFail(listed)) throw new Error(listed.message);
    expect(listed.data).toBe(true);
  });

  it('retries a failed repair before revoking', () => {
    const real = createNodeFileSystem();
    let shouldFail = true;
    const flaky: IFileSystem = {
      ...real,
      createExclusive: (filePath, contents) => {
        if (shouldFail) {
          shouldFail = false;
          return fail('transient write failure', { status: 'EIO' });
        }
        return real.createExclusive(filePath, contents);
      },
    };
    const flakyState = new SessionState(revocations, new SessionEpochStore(flaky, epochPath));
    writeFileSync(
      revocationsPath,
      JSON.stringify({
        revoked: [{ jti: 'jti-listed', expiresAt: NOW + 10 * HOUR, iat: NOW + 60 }],
        epoch: NOW + 20,
      }),
    );
    expect(isFail(
      flakyState.revoke('jti-new', NOW + 2 * HOUR, { iat: NOW + 30, now: NOW }),
    )).toBe(true);
    const retried = flakyState.revoke('jti-new', NOW + 2 * HOUR, { iat: NOW + 30, now: NOW });
    if (isFail(retried)) throw new Error(retried.message);
    const current = epoch.current();
    if (isFail(current)) throw new Error(current.message);
    expect(current.data).toBe(NOW + 61);
  });

  it('cuts past an expired tombstone bound before revoking', () => {
    writeFileSync(
      revocationsPath,
      JSON.stringify({
        revoked: [{ jti: 'jti-old', expiresAt: NOW - 1, iat: NOW + 80 }],
        epoch: NOW,
      }),
    );
    const revoked = state.revoke('jti-new', NOW + 2 * HOUR, { iat: NOW + 30, now: NOW });
    if (isFail(revoked)) throw new Error(revoked.message);
    const current = epoch.current();
    if (isFail(current)) throw new Error(current.message);
    expect(current.data).toBe(NOW + 81);
  });

  it('preserves the repair floor when a later bound read fails', () => {
    let failExpired = true;
    let failAll = false;
    const partial = {
      marker: () => (failAll ? fail('unavailable') : succeed(NOW + 20)),
      latestIssuedAt: () => (failAll ? fail('unavailable') : succeed(NOW + 60)),
      expiredIssuedAt: () => (failExpired
        ? fail('unavailable')
        : succeed({ hasExpired: false, bound: 0 })),
      bounds: () => ({
        bounds: failAll ? [] : [NOW + 20, NOW + 60],
        complete: !failAll,
      }),
    } as unknown as SessionRevocationStore;
    const partialState = new SessionState(partial, epoch);
    expect(isFail(
      partialState.revoke('jti-new', NOW + 2 * HOUR, { iat: NOW + 30, now: NOW }),
    )).toBe(true);
    failExpired = false;
    failAll = true;
    const bumped = partialState.bumpPast(NOW + 10);
    if (isFail(bumped)) throw new Error(bumped.message);
    expect(bumped.data).toBe(NOW + 61);
  });

  it('settles a retained repair floor before checking', () => {
    const real = createNodeFileSystem();
    let shouldFail = true;
    const flaky: IFileSystem = {
      ...real,
      createExclusive: (filePath, contents) => {
        if (shouldFail) {
          shouldFail = false;
          return fail('transient write failure', { status: 'EIO' });
        }
        return real.createExclusive(filePath, contents);
      },
    };
    const flakyEpoch = new SessionEpochStore(flaky, epochPath);
    const flakyState = new SessionState(revocations, flakyEpoch);
    writeFileSync(
      revocationsPath,
      JSON.stringify({
        revoked: [{ jti: 'jti-listed', expiresAt: NOW + 10 * HOUR, iat: NOW + 60 }],
        epoch: NOW + 20,
      }),
    );
    expect(isFail(flakyState.bumpPast(NOW + 10))).toBe(true);
    writeFileSync(revocationsPath, 'not-json{');
    expect(isFail(flakyState.check(cookie({ iat: NOW + 50 }), NOW))).toBe(true);
    writeFileSync(
      revocationsPath,
      JSON.stringify({ revoked: [], epoch: NOW + 20 }),
    );
    expect(isFail(flakyState.check(cookie({ iat: NOW + 50 }), NOW))).toBe(true);
    const current = flakyEpoch.current();
    if (isFail(current)) throw new Error(current.message);
    expect(current.data).toBe(NOW + 61);
  });

  it('retains the marker when the expired cut sees a newer one', () => {
    writeFileSync(
      revocationsPath,
      JSON.stringify({
        revoked: [{ jti: 'jti-listed', expiresAt: NOW + 10 * HOUR, iat: NOW + 60 }],
        epoch: NOW + 20,
      }),
    );
    expect(isFail(state.cutExpired(NOW + 10))).toBe(true);
    writeFileSync(revocationsPath, 'not-json{');
    const bumped = state.bumpPast(NOW + 10);
    if (isFail(bumped)) throw new Error(bumped.message);
    expect(bumped.data).toBe(NOW + 21);
  });

  it('retains the marker when the epoch read fails during revoke', () => {
    const partialEpoch = {
      current: () => fail('unavailable'),
      revokedThrough: () => epoch.revokedThrough(),
      reconcile: (minimum: number, bound: number) => epoch.reconcile(minimum, bound),
    } as unknown as SessionEpochStore;
    const partialState = new SessionState(revocations, partialEpoch);
    writeFileSync(
      revocationsPath,
      JSON.stringify({
        revoked: [{ jti: 'jti-listed', expiresAt: NOW + 10 * HOUR, iat: NOW + 60 }],
        epoch: NOW + 20,
      }),
    );
    expect(isFail(
      partialState.revoke('jti-new', NOW + 2 * HOUR, { iat: NOW + 30, now: NOW }),
    )).toBe(true);
    writeFileSync(revocationsPath, 'not-json{');
    const bumped = partialState.bumpPast(NOW + 10);
    if (isFail(bumped)) throw new Error(bumped.message);
    expect(bumped.data).toBe(NOW + 31);
  });

  it('settles listed bounds after a marker-ahead cutoff failure', () => {
    writeFileSync(
      revocationsPath,
      JSON.stringify({
        revoked: [{ jti: 'jti-listed', expiresAt: NOW + 10 * HOUR, iat: NOW + 60 }],
        epoch: NOW + 20,
      }),
    );
    expect(isFail(state.cutExpired(NOW + 10))).toBe(true);
    expect(isFail(state.check(cookie({ iat: NOW + 50 }), NOW))).toBe(true);
    const current = epoch.current();
    if (isFail(current)) throw new Error(current.message);
    expect(current.data).toBe(NOW + 61);
  });

  it('retains the cookie iat when the fallback bound read fails', () => {
    let failBound = true;
    const failingEpoch = {
      revokedThrough: () => (failBound ? fail('unavailable') : epoch.revokedThrough()),
      reconcile: (minimum: number, bound: number) => epoch.reconcile(minimum, bound),
      current: () => epoch.current(),
    } as unknown as SessionEpochStore;
    const failingState = new SessionState(revocations, failingEpoch);
    expect(isFail(failingState.bumpPast(NOW + 10))).toBe(true);
    failBound = false;
    const live = cookie({ jti: 'jti-live', iat: NOW + 10, expires: NOW + HOUR });
    expect(isFail(failingState.check(live, NOW))).toBe(true);
  });

  it('retains the cookie iat when the revocation write fails', () => {
    const failing = {
      marker: () => succeed(NOW),
      latestIssuedAt: () => succeed(0),
      expiredIssuedAt: () => succeed({ hasExpired: false, bound: 0 }),
      revoke: () => fail('unavailable'),
      isRevoked: () => succeed(false),
    } as unknown as SessionRevocationStore;
    const failingState = new SessionState(failing, epoch);
    const live = cookie({ jti: 'jti-live', iat: NOW + 10, expires: NOW + HOUR });
    expect(isFail(
      failingState.revoke('jti-live', live.expires, { iat: NOW + 10, now: NOW }),
    )).toBe(true);
    expect(isFail(failingState.check(live, NOW))).toBe(true);
  });

  it('retains the expired marker when the cutoff write fails', () => {
    const real = createNodeFileSystem();
    let shouldFail = true;
    const flaky: IFileSystem = {
      ...real,
      createExclusive: (filePath, contents) => {
        if (shouldFail) {
          shouldFail = false;
          return fail('transient write failure', { status: 'EIO' });
        }
        return real.createExclusive(filePath, contents);
      },
    };
    const flakyState = new SessionState(revocations, new SessionEpochStore(flaky, epochPath));
    const expired = cookie({ jti: 'jti-expired', iat: NOW, expires: NOW + HOUR });
    expect(isFail(flakyState.cutExpired(NOW))).toBe(true);
    expect(isFail(flakyState.check(expired, NOW + 2 * HOUR))).toBe(true);
  });

  it('repairs a marker-ahead list before a global bump', () => {
    const revoked = cookie({
      jti: 'jti-revoked', iat: NOW + 1000, expires: NOW + 1000 + HOUR,
    });
    state.revoke(revoked.jti ?? '', revoked.expires, {
      iat: revoked.iat ?? 0, now: NOW + 1000,
    });
    writeFileSync(revocationsPath, JSON.stringify({ revoked: [], epoch: NOW + 900 }));
    expect(isFail(state.check(revoked, NOW + 900))).toBe(true);
    const bumped = state.bump(NOW + 950);
    if (isFail(bumped)) throw new Error(bumped.message);
    expect(isFail(state.check(revoked, NOW + 950))).toBe(true);
  });

  it('retains the first marker when the bounds read fails', () => {
    let allFail = false;
    const partial = {
      marker: () => (allFail ? fail('unavailable') : succeed(NOW + 60)),
      bounds: () => ({ bounds: [0], complete: false }),
      latestIssuedAt: () => succeed(0),
      expiredIssuedAt: () => succeed({ hasExpired: false, bound: 0 }),
    } as unknown as SessionRevocationStore;
    const partialState = new SessionState(partial, epoch);
    expect(isFail(partialState.bumpPast(NOW + 10))).toBe(true);
    allFail = true;
    const bumped = partialState.bumpPast(NOW + 10);
    if (isFail(bumped)) throw new Error(bumped.message);
    expect(bumped.data).toBe(NOW + 61);
  });

  it('settles past a marker that is ahead of the epoch', () => {
    let failBound = true;
    const epochStub = {
      revokedThrough: () => (failBound ? fail('unavailable') : epoch.revokedThrough()),
      reconcile: (minimum: number, bound: number) => epoch.reconcile(minimum, bound),
      current: () => epoch.current(),
    } as unknown as SessionEpochStore;
    const aheadState = new SessionState(revocations, epochStub);
    expect(isFail(aheadState.bumpPast(NOW + 10))).toBe(true);
    failBound = false;
    writeFileSync(revocationsPath, JSON.stringify({ revoked: [], epoch: NOW + 60 }));
    const fresh = cookie({ iat: NOW + 60, expires: NOW + 2 * HOUR });
    expect(isFail(aheadState.check(fresh, NOW))).toBe(true);
    const current = epoch.current();
    if (isFail(current)) throw new Error(current.message);
    expect(current.data).toBe(NOW + 61);
  });

  it('retains the marker when settlement epoch read fails', () => {
    let failBound = true;
    let failCurrent = false;
    let failAll = false;
    const partialRevocations = {
      marker: () => (failAll ? fail('unavailable') : succeed(NOW + 60)),
      bounds: () => (failAll
        ? { bounds: [], complete: false }
        : { bounds: [NOW + 60, 0, 0], complete: true }),
      latestIssuedAt: () => (failAll ? fail('unavailable') : succeed(0)),
      expiredIssuedAt: () => (failAll
        ? fail('unavailable')
        : succeed({ hasExpired: false, bound: 0 })),
      isRevoked: () => succeed(false),
    } as unknown as SessionRevocationStore;
    const epochStub = {
      revokedThrough: () => (failBound ? fail('unavailable') : epoch.revokedThrough()),
      current: () => (failCurrent ? fail('unavailable') : epoch.current()),
      reconcile: (minimum: number, bound: number) => epoch.reconcile(minimum, bound),
    } as unknown as SessionEpochStore;
    const markerState = new SessionState(partialRevocations, epochStub);
    expect(isFail(markerState.bumpPast(NOW + 10))).toBe(true);
    failBound = false;
    failCurrent = true;
    expect(isFail(markerState.check(cookie({ iat: NOW + 10 }), NOW))).toBe(true);
    failAll = true;
    const bumped = markerState.bumpPast(NOW + 10);
    if (isFail(bumped)) throw new Error(bumped.message);
    expect(bumped.data).toBe(NOW + 61);
  });
});
