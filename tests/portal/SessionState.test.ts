import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import type { ISessionPayload } from '../../src/Portal/PortalSession.js';
import SessionEpochStore from '../../src/Portal/SessionEpochStore.js';
import SessionRevocationStore from '../../src/Portal/SessionRevocationStore.js';
import SessionState from '../../src/Portal/SessionState.js';
import createNodeFileSystem from '../../src/Storage/NodeFileSystem.js';
import { isFail, isSuccess } from '../../src/Types/Index.js';

const NOW = 1_700_000_000_000;
const HOUR = 60 * 60 * 1000;

let dir: string;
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
  return {
    google: false,
    password: true,
    fingerprint: 'fp',
    typ: 'cookie',
    jti: 'jti-a',
    iat: NOW,
    expires: NOW + HOUR,
    ...over,
  };
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'session-state-'));
  revocationsPath = join(dir, 'revocations.json');
  revocations = new SessionRevocationStore(createNodeFileSystem(), revocationsPath);
  epoch = new SessionEpochStore(createNodeFileSystem(), join(dir, 'epoch.json'));
  revocations.initialize(NOW, false);
  epoch.initialize(NOW);
  state = new SessionState(revocations, epoch);
});

afterEach(() => {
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
    const access: ISessionPayload = {
      google: false, password: true, fingerprint: 'fp', typ: 'access', expires: NOW + HOUR,
    };
    expect(isSuccess(state.check(access, NOW))).toBe(true);
  });

  it('rejects a revoked jti', () => {
    state.revoke('jti-a', NOW + HOUR, NOW);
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
    writeFileSync(revocationsPath, JSON.stringify({ revoked: [] }));
    expect(isFail(state.check(cookie({ iat: NOW }), NOW + 1))).toBe(true);
  });

  it('bumps again on a second damage-and-repair cycle', () => {
    writeFileSync(revocationsPath, 'not-json{');
    expect(isFail(state.check(cookie(), NOW))).toBe(true);
    writeFileSync(revocationsPath, JSON.stringify({ revoked: [] }));
    const live = cookie({ jti: 'jti-b', iat: NOW + 10 });
    expect(isSuccess(state.check(live, NOW + 11))).toBe(true);
    writeFileSync(revocationsPath, 'not-json{');
    expect(isFail(state.check(live, NOW + 12))).toBe(true);
    writeFileSync(revocationsPath, JSON.stringify({ revoked: [] }));
    expect(isFail(state.check(live, NOW + 13))).toBe(true);
  });
});
