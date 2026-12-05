import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { FastifyReply, FastifyRequest } from 'fastify';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import SessionEpochStore from '../../src/Portal/SessionEpochStore.js';
import { logout } from '../../src/Portal/PortalSessionLifecycle.js';
import {
  readSession, readSessionIgnoringExpiry,
} from '../../src/Portal/PortalSession.js';
import SessionRevocationStore from '../../src/Portal/SessionRevocationStore.js';
import SessionState from '../../src/Portal/SessionState.js';
import type { IFileSystem } from '../../src/Storage/FileSystemPort.js';
import createNodeFileSystem from '../../src/Storage/NodeFileSystem.js';
import { fail, isFail, isSuccess } from '../../src/Types/Index.js';
import { fakeSessionCookie } from '../helpers/factories.js';
import { fakePortalRuntime } from '../helpers/portalFactories.js';

const NOW = 1_700_000_000_000;
const HOUR = 60 * 60 * 1000;

let dir: string;
let epoch: SessionEpochStore;
let revocations: SessionRevocationStore;
let state: SessionState;

/**
 * Builds a request carrying a signed cookie for the fake runtime.
 * @param token - Session token value.
 * @returns Minimal request double.
 */
function reqWith(token: string): FastifyRequest {
  return { cookies: { portal_session: token } } as unknown as FastifyRequest;
}

/**
 * Builds a reply double recording the status and cookie clears.
 * @returns The reply and its spies.
 */
function replyDouble(): { reply: FastifyReply; clearCookie: ReturnType<typeof vi.fn>; code: ReturnType<typeof vi.fn> } {
  const clearCookie = vi.fn();
  const code = vi.fn();
  const send = vi.fn();
  const reply = { clearCookie, code, send } as unknown as FastifyReply;
  code.mockReturnValue(reply);
  clearCookie.mockReturnValue(reply);
  return { reply, clearCookie, code };
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'logout-'));
  epoch = new SessionEpochStore(createNodeFileSystem(), join(dir, 'epoch.json'));
  revocations = new SessionRevocationStore(createNodeFileSystem(), join(dir, 'revocations.json'));
  epoch.initialize(NOW);
  revocations.initialize(NOW);
  state = new SessionState(revocations, epoch);
});

afterEach(() => {
  vi.useRealTimers();
  rmSync(dir, { recursive: true, force: true });
});

describe('logout', () => {
  it('revokes the cookie and clears it', async () => {
    const rt = fakePortalRuntime();
    const token = fakeSessionCookie(rt, HOUR);
    const { reply, clearCookie } = replyDouble();
    await logout(reqWith(token), reply, { rt, state });
    expect(clearCookie).toHaveBeenCalled();
  });

  it('bumps past the cookie when revocation fails but the epoch is writable', async () => {
    const rt = fakePortalRuntime();
    const token = fakeSessionCookie(rt, HOUR);
    writeFileSync(join(dir, 'revocations.json'), 'not-json{');
    const { reply, clearCookie } = replyDouble();
    await logout(reqWith(token), reply, { rt, state });
    expect(clearCookie).toHaveBeenCalled();
    const session = readSession(token, rt.sessionSecret);
    if (!isSuccess(session)) throw new Error(session.message);
    const current = epoch.current();
    if (!isSuccess(current)) throw new Error(current.message);
    writeFileSync(join(dir, 'revocations.json'), JSON.stringify({ revoked: [], epoch: current.data }));
    const parsed = revocations.isRevoked('missing', NOW);
    expect(isSuccess(parsed)).toBe(true);
    expect(current.data).toBeGreaterThan(session.data.iat ?? 0);
    expect(isFail(state.check(session.data))).toBe(true);
  });

  it('cuts past an expired cookie so a clock correction cannot revive it', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    const rt = fakePortalRuntime();
    const token = fakeSessionCookie(rt, HOUR);
    const parsed = readSessionIgnoringExpiry(token, rt.sessionSecret);
    if (!isSuccess(parsed)) throw new Error(parsed.message);
    vi.setSystemTime(NOW + 2 * HOUR);
    const { reply, clearCookie } = replyDouble();
    await logout(reqWith(token), reply, { rt, state });
    expect(clearCookie).toHaveBeenCalled();
    const current = epoch.current();
    if (!isSuccess(current)) throw new Error(current.message);
    expect(current.data).toBeGreaterThan(parsed.data.iat ?? 0);
    vi.setSystemTime(NOW + 10);
    expect(isFail(state.check(parsed.data))).toBe(true);
  });

  it('does not keep bumping the epoch for the same expired cookie', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    const rt = fakePortalRuntime();
    const expired = fakeSessionCookie(rt, HOUR);
    vi.setSystemTime(NOW + 2 * HOUR);
    const firstReply = replyDouble();
    await logout(reqWith(expired), firstReply.reply, { rt, state });
    const first = epoch.current();
    if (!isSuccess(first)) throw new Error(first.message);

    const newer = fakeSessionCookie(rt, HOUR);
    const parsedNewer = readSessionIgnoringExpiry(newer, rt.sessionSecret);
    if (!isSuccess(parsedNewer)) throw new Error(parsedNewer.message);

    vi.setSystemTime(NOW + 3 * HOUR);
    const secondReply = replyDouble();
    await logout(reqWith(expired), secondReply.reply, { rt, state });
    const second = epoch.current();
    if (!isSuccess(second)) throw new Error(second.message);
    expect(second.data).toBe(first.data);
    expect(isSuccess(state.check(parsedNewer.data))).toBe(true);
  });

  it('fails closed when the revocation marker is newer than the epoch', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    const rt = fakePortalRuntime();
    writeFileSync(
      join(dir, 'revocations.json'),
      JSON.stringify({ revoked: [], epoch: NOW + 100 }),
    );
    const future = fakeSessionCookie(rt, { ttlMs: HOUR, issuedAt: NOW + 100 });
    const futureSession = readSessionIgnoringExpiry(future, rt.sessionSecret);
    if (!isSuccess(futureSession)) throw new Error(futureSession.message);
    expect(isFail(state.check(futureSession.data))).toBe(true);

    const expired = fakeSessionCookie(rt, HOUR);
    vi.setSystemTime(NOW + 2 * HOUR);
    const { reply, clearCookie, code } = replyDouble();
    await logout(reqWith(expired), reply, { rt, state });
    expect(code).toHaveBeenCalledWith(500);
    expect(clearCookie).not.toHaveBeenCalled();
    expect(isFail(state.check(futureSession.data))).toBe(true);
  });

  it('keeps an omitted revoked cookie rejected when a live logout sees a newer marker', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW + 2 * HOUR);
    const rt = fakePortalRuntime();
    const noted = epoch.noteRevoked(NOW + 60);
    if (isFail(noted)) throw new Error(noted.message);
    writeFileSync(
      join(dir, 'revocations.json'),
      JSON.stringify({
        revoked: [{ jti: 'jti-expired', expiresAt: NOW + HOUR, iat: NOW + 30 }],
        epoch: NOW + 20,
      }),
    );
    const omitted = fakeSessionCookie(rt, { ttlMs: 2 * HOUR, issuedAt: NOW + 60 });
    const omittedSession = readSessionIgnoringExpiry(omitted, rt.sessionSecret);
    if (!isSuccess(omittedSession)) throw new Error(omittedSession.message);
    expect(isFail(state.check(omittedSession.data, NOW + 2 * HOUR))).toBe(true);

    const live = fakeSessionCookie(rt, { ttlMs: 3 * HOUR, issuedAt: NOW + 10 });
    const { reply, clearCookie } = replyDouble();
    await logout(reqWith(live), reply, { rt, state });
    expect(clearCookie).toHaveBeenCalled();
    const after = epoch.current();
    if (!isSuccess(after)) throw new Error(after.message);
    expect(after.data).toBe(NOW + 61);
    expect(isFail(state.check(omittedSession.data, NOW + 2 * HOUR))).toBe(true);
  });

  it('cuts past the listed bound when a live logout sees a newer marker', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    const rt = fakePortalRuntime();
    writeFileSync(
      join(dir, 'revocations.json'),
      JSON.stringify({
        revoked: [{ jti: 'jti-listed', expiresAt: NOW + 10 * HOUR, iat: NOW + 60 }],
        epoch: NOW + 20,
      }),
    );
    const omitted = fakeSessionCookie(rt, { ttlMs: 5 * HOUR, issuedAt: NOW + 50 });
    const omittedSession = readSessionIgnoringExpiry(omitted, rt.sessionSecret);
    if (!isSuccess(omittedSession)) throw new Error(omittedSession.message);
    expect(isFail(state.check(omittedSession.data, NOW))).toBe(true);

    const live = fakeSessionCookie(rt, { ttlMs: 5 * HOUR, issuedAt: NOW + 30 });
    const { reply, clearCookie } = replyDouble();
    await logout(reqWith(live), reply, { rt, state });
    expect(clearCookie).toHaveBeenCalled();
    const after = epoch.current();
    if (!isSuccess(after)) throw new Error(after.message);
    expect(after.data).toBe(NOW + 61);
    expect(isFail(state.check(omittedSession.data, NOW))).toBe(true);
  });

  it('retries the full marker repair when the first write fails', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    const rt = fakePortalRuntime();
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
    const flakyEpoch = new SessionEpochStore(flaky, join(dir, 'epoch.json'));
    const flakyState = new SessionState(revocations, flakyEpoch);
    writeFileSync(
      join(dir, 'revocations.json'),
      JSON.stringify({
        revoked: [{ jti: 'jti-listed', expiresAt: NOW + 10 * HOUR, iat: NOW + 60 }],
        epoch: NOW + 20,
      }),
    );
    const omitted = fakeSessionCookie(rt, { ttlMs: 5 * HOUR, issuedAt: NOW + 50 });
    const omittedSession = readSessionIgnoringExpiry(omitted, rt.sessionSecret);
    if (!isSuccess(omittedSession)) throw new Error(omittedSession.message);
    expect(isFail(flakyState.check(omittedSession.data, NOW))).toBe(true);

    const live = fakeSessionCookie(rt, { ttlMs: 5 * HOUR, issuedAt: NOW + 30 });
    const { reply, clearCookie } = replyDouble();
    await logout(reqWith(live), reply, { rt, state: flakyState });
    expect(clearCookie).toHaveBeenCalled();
    expect(shouldFail).toBe(false);
    const after = flakyEpoch.current();
    if (!isSuccess(after)) throw new Error(after.message);
    expect(after.data).toBe(NOW + 61);
    expect(isFail(flakyState.check(omittedSession.data, NOW))).toBe(true);
  });

  it('keeps the repair floor when fallback reads fail', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    const rt = fakePortalRuntime();
    const real = createNodeFileSystem();
    let shouldFail = true;
    const flaky: IFileSystem = {
      ...real,
      createExclusive: (filePath, contents) => {
        if (shouldFail) {
          shouldFail = false;
          writeFileSync(join(dir, 'revocations.json'), 'not-json{');
          return fail('transient write failure', { status: 'EIO' });
        }
        return real.createExclusive(filePath, contents);
      },
    };
    const flakyEpoch = new SessionEpochStore(flaky, join(dir, 'epoch.json'));
    const flakyState = new SessionState(revocations, flakyEpoch);
    writeFileSync(
      join(dir, 'revocations.json'),
      JSON.stringify({
        revoked: [{ jti: 'jti-listed', expiresAt: NOW + 10 * HOUR, iat: NOW + 60 }],
        epoch: NOW + 20,
      }),
    );
    const omitted = fakeSessionCookie(rt, { ttlMs: 5 * HOUR, issuedAt: NOW + 50 });
    const omittedSession = readSessionIgnoringExpiry(omitted, rt.sessionSecret);
    if (!isSuccess(omittedSession)) throw new Error(omittedSession.message);

    const live = fakeSessionCookie(rt, { ttlMs: 5 * HOUR, issuedAt: NOW + 30 });
    const { reply, clearCookie } = replyDouble();
    await logout(reqWith(live), reply, { rt, state: flakyState });
    expect(clearCookie).toHaveBeenCalled();
    const after = flakyEpoch.current();
    if (!isSuccess(after)) throw new Error(after.message);
    expect(after.data).toBe(NOW + 61);

    writeFileSync(
      join(dir, 'revocations.json'),
      JSON.stringify({ revoked: [], epoch: NOW + 20 }),
    );
    expect(isFail(flakyState.check(omittedSession.data, NOW))).toBe(true);
  });

  it('keeps the repair floor across two failed writes', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    const rt = fakePortalRuntime();
    const real = createNodeFileSystem();
    let failures = 2;
    const flaky: IFileSystem = {
      ...real,
      createExclusive: (filePath, contents) => {
        if (failures > 0) {
          failures -= 1;
          return fail('transient write failure', { status: 'EIO' });
        }
        return real.createExclusive(filePath, contents);
      },
    };
    const flakyEpoch = new SessionEpochStore(flaky, join(dir, 'epoch.json'));
    const flakyState = new SessionState(revocations, flakyEpoch);
    writeFileSync(
      join(dir, 'revocations.json'),
      JSON.stringify({
        revoked: [{ jti: 'jti-listed', expiresAt: NOW + 10 * HOUR, iat: NOW + 60 }],
        epoch: NOW + 20,
      }),
    );
    const omitted = fakeSessionCookie(rt, { ttlMs: 5 * HOUR, issuedAt: NOW + 50 });
    const omittedSession = readSessionIgnoringExpiry(omitted, rt.sessionSecret);
    if (!isSuccess(omittedSession)) throw new Error(omittedSession.message);

    const live = fakeSessionCookie(rt, { ttlMs: 5 * HOUR, issuedAt: NOW + 30 });
    const first = replyDouble();
    await logout(reqWith(live), first.reply, { rt, state: flakyState });
    expect(first.code).toHaveBeenCalledWith(500);
    expect(first.clearCookie).not.toHaveBeenCalled();

    writeFileSync(
      join(dir, 'revocations.json'),
      JSON.stringify({ revoked: [], epoch: NOW + 20 }),
    );
    const second = replyDouble();
    await logout(reqWith(live), second.reply, { rt, state: flakyState });
    expect(second.clearCookie).toHaveBeenCalled();
    const after = flakyEpoch.current();
    if (!isSuccess(after)) throw new Error(after.message);
    expect(after.data).toBe(NOW + 61);
    expect(isFail(flakyState.check(omittedSession.data, NOW))).toBe(true);
  });

  it('keeps a live cookie between an expired cookie and a later revoked one', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    const rt = fakePortalRuntime();
    const first = fakeSessionCookie(rt, HOUR);
    vi.setSystemTime(NOW + 30 * 60_000);
    const live = fakeSessionCookie(rt, 2 * HOUR);
    const liveSession = readSessionIgnoringExpiry(live, rt.sessionSecret);
    if (!isSuccess(liveSession)) throw new Error(liveSession.message);

    vi.setSystemTime(NOW + 45 * 60_000);
    const later = fakeSessionCookie(rt, 2 * HOUR);
    const laterSession = readSessionIgnoringExpiry(later, rt.sessionSecret);
    if (!isSuccess(laterSession)) throw new Error(laterSession.message);
    vi.setSystemTime(NOW + 50 * 60_000);
    await logout(reqWith(later), replyDouble().reply, { rt, state });

    vi.setSystemTime(NOW + 2 * HOUR);
    await logout(reqWith(first), replyDouble().reply, { rt, state });
    expect(isSuccess(state.check(liveSession.data))).toBe(true);
    expect(isFail(state.check(laterSession.data))).toBe(true);
  });

  it('cuts an expired cookie only past its own issue time', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    const rt = fakePortalRuntime();
    const first = fakeSessionCookie(rt, HOUR);
    await logout(reqWith(first), replyDouble().reply, { rt, state });

    vi.setSystemTime(NOW + 30 * 60_000);
    const live = fakeSessionCookie(rt, 2 * HOUR);
    const liveSession = readSessionIgnoringExpiry(live, rt.sessionSecret);
    if (!isSuccess(liveSession)) throw new Error(liveSession.message);

    vi.setSystemTime(NOW + 2 * HOUR);
    await logout(reqWith(first), replyDouble().reply, { rt, state });
    expect(isSuccess(state.check(liveSession.data))).toBe(true);
  });

  it('keeps a live session when an old expired cookie is replayed after logout', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    const rt = fakePortalRuntime();
    const expired = fakeSessionCookie(rt, HOUR);
    vi.setSystemTime(NOW + 2 * HOUR);
    await logout(reqWith(expired), replyDouble().reply, { rt, state });

    const newer = fakeSessionCookie(rt, 2 * HOUR);
    vi.setSystemTime(NOW + 2 * HOUR + 1);
    const live = fakeSessionCookie(rt, 2 * HOUR);
    const liveSession = readSessionIgnoringExpiry(live, rt.sessionSecret);
    if (!isSuccess(liveSession)) throw new Error(liveSession.message);

    vi.setSystemTime(NOW + 3 * HOUR);
    await logout(reqWith(newer), replyDouble().reply, { rt, state });
    await logout(reqWith(expired), replyDouble().reply, { rt, state });
    const after = epoch.current();
    if (!isSuccess(after)) throw new Error(after.message);
    expect(after.data).toBeLessThan(NOW + 2 * HOUR);
    expect(isSuccess(state.check(liveSession.data))).toBe(true);
  });

  it('revokes an unexpired cookie whose fingerprint is stale', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    const rt = fakePortalRuntime();
    const token = fakeSessionCookie(rt, { ttlMs: HOUR, fingerprint: 'stale' });
    const parsed = readSessionIgnoringExpiry(token, rt.sessionSecret);
    if (!isSuccess(parsed)) throw new Error(parsed.message);
    const { reply, clearCookie } = replyDouble();
    await logout(reqWith(token), reply, { rt, state });
    expect(clearCookie).toHaveBeenCalled();
    expect(isFail(state.check(parsed.data))).toBe(true);
  });

  it('does not bump for an expired stale-fingerprint cookie', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    const rt = fakePortalRuntime();
    const token = fakeSessionCookie(rt, { ttlMs: HOUR, fingerprint: 'stale' });
    const before = epoch.current();
    if (!isSuccess(before)) throw new Error(before.message);
    vi.setSystemTime(NOW + 2 * HOUR);
    const { reply, clearCookie } = replyDouble();
    await logout(reqWith(token), reply, { rt, state });
    expect(clearCookie).toHaveBeenCalled();
    const after = epoch.current();
    if (!isSuccess(after)) throw new Error(after.message);
    expect(after.data).toBe(before.data);
  });

  it('keeps the cookie and fails when revocation and the epoch bump both fail', async () => {
    const rt = fakePortalRuntime();
    const token = fakeSessionCookie(rt, HOUR);
    writeFileSync(join(dir, 'revocations.json'), 'not-json{');
    writeFileSync(join(dir, 'epoch.json'), 'not-json{');
    const { reply, clearCookie, code } = replyDouble();
    await logout(reqWith(token), reply, { rt, state });
    expect(code).toHaveBeenCalledWith(500);
    expect(clearCookie).not.toHaveBeenCalled();
  });
});
