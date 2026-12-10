import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import Fastify, { type FastifyInstance, type LightMyRequestResponse } from 'fastify';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { registerAppRefreshRoutes, rotateTokens } from '../../src/Portal/AppRefreshRoutes.js';
import {
  AppTokenStore, ROTATION_OVERLAP_MS, type TokenGrant,
} from '../../src/Portal/AppTokenStore.js';
import { MINUTE_MS } from '../../src/Portal/AppTokenRoutes.js';
import { credentialFingerprint, type IPortalRuntime } from '../../src/Portal/PortalRuntime.js';
import { SESSION_NOT_ISSUED } from '../../src/Portal/PortalSession.js';
import { verifyToken } from '../../src/Portal/PortalTokenAuth.js';
import type SessionEpochStore from '../../src/Portal/SessionEpochStore.js';
import type SessionState from '../../src/Portal/SessionState.js';
import { fail, isFail, succeed } from '../../src/Types/Index.js';
import createNodeFileSystem from '../../src/Storage/NodeFileSystem.js';
import openSessionState from '../helpers/openSessionState.js';
import { fakePortalConfig, fakePortalRuntime } from '../helpers/portalFactories.js';
import FakeFileSystem from '../storage/FakeFileSystem.js';

const { mockLogger } = vi.hoisted(() => ({
  mockLogger: { info: vi.fn(), debug: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

vi.mock('../../src/Logger/Index.js', () => ({
  getLogger: () => mockLogger,
  createLogger: vi.fn(),
  getLogBuffer: vi.fn(),
  deriveLogFormat: vi.fn(() => 'words'),
}));

const REDIRECT = 'bankimporter://auth';
const DAY_MS = 24 * 60 * 60 * 1000;

let app: FastifyInstance;
let tokens: AppTokenStore;
let runtime: IPortalRuntime;
let dir: string;
let unreadableToken: string;
let state: SessionState;
let epoch: SessionEpochStore;
let epochPath: string;

/**
 * Builds a runtime with app sign-in enabled.
 * @param authMode - Auth mode the portal should enforce.
 * @returns Portal runtime fixture.
 */
function enabledRuntime(authMode: IPortalRuntime['authMode'] = 'password'): IPortalRuntime {
  const portal = fakePortalConfig({
    authMode,
    app: { enabled: true, redirectUris: [REDIRECT] },
  });
  return fakePortalRuntime({ portal });
}

/**
 * Issues a refresh token the way a successful code exchange would.
 * @param overrides - Fields to override on the grant.
 * @returns The clear refresh token handed to the app.
 */
function issueToken(overrides: Partial<TokenGrant> = {}): string {
  const fingerprint = credentialFingerprint(runtime);
  const grant: TokenGrant = {
    deviceName: 'Pixel',
    factors: { google: false, password: true },
    fingerprint,
    ...overrides,
  };
  const issued = tokens.issue(grant);
  return issued.token;
}

/**
 * Moves the clock past the overlap a rotation made just now leaves open.
 * Only `Date` is faked, so Fastify's own timers keep running.
 */
function passOverlap(): void {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(Date.now() + ROTATION_OVERLAP_MS + 1);
}

/**
 * Posts to one of the refresh endpoints.
 * @param url - Route to post to.
 * @param body - Request body to send.
 * @returns The Fastify inject response.
 */
async function post(url: string, body: Record<string, unknown>): Promise<LightMyRequestResponse> {
  return app.inject({ method: 'POST', url, payload: body });
}

describe('AppRefreshRoutes', () => {
  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), 'app-refresh-'));
    runtime = enabledRuntime();
    const path = join(dir, 'app-tokens.json');
    tokens = new AppTokenStore(createNodeFileSystem(), path);
    const openTokens = (ttlDays: number): AppTokenStore =>
      new AppTokenStore(createNodeFileSystem(), path, ttlDays);
    ({ state, epoch, epochPath } = openSessionState(dir));
    app = Fastify({ logger: false });
    registerAppRefreshRoutes(app, { live: () => runtime, openTokens, state });
    await app.ready();
  });
  afterEach(async () => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.clearAllMocks();
    await app.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it('reports 503 when app sign-in is disabled', async () => {
    runtime = fakePortalRuntime();
    const res = await post('/auth/app/refresh', { refreshToken: 'x' });
    expect(res.statusCode).toBe(503);
  });

  it('rejects a body without a refresh token', async () => {
    const res = await post('/auth/app/refresh', {});
    expect(res.statusCode).toBe(400);
    expect(res.json().error).toBe('invalid_request');
  });

  it('rejects an unknown refresh token', async () => {
    const res = await post('/auth/app/refresh', { refreshToken: 'nope' });
    expect(res.statusCode).toBe(400);
    expect(res.json().error).toBe('invalid_grant');
  });

  it('returns a fresh pair and a working access token', async () => {
    const token = issueToken();
    const res = await post('/auth/app/refresh', { refreshToken: token });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.tokenType).toBe('Bearer');
    expect(body.expiresIn).toBe(900);
    expect(body.refreshToken).not.toBe(token);
    const verified = verifyToken(body.accessToken, runtime, { expected: 'access', familyStatus: () => succeed(true) });
    expect(verified.success).toBe(true);
  });

  it('refuses the old token once the overlap after its rotation has passed', async () => {
    const token = issueToken();
    const first = await post('/auth/app/refresh', { refreshToken: token });
    expect(first.statusCode).toBe(200);
    passOverlap();
    const second = await post('/auth/app/refresh', { refreshToken: token });
    expect(second.statusCode).toBe(400);
    expect(second.json().error).toBe('invalid_grant');
  });

  it('revokes the whole family when a rotated token is replayed', async () => {
    const token = issueToken();
    const first = await post('/auth/app/refresh', { refreshToken: token });
    const rotated = first.json().refreshToken;
    passOverlap();
    await post('/auth/app/refresh', { refreshToken: token });
    const res = await post('/auth/app/refresh', { refreshToken: rotated });
    expect(res.statusCode).toBe(400);
    expect(tokens.list()).toHaveLength(0);
  });

  it.each([
    ['/auth/app/refresh', 400],
    ['/auth/app/revoke', 200],
  ])('ends a sign-in when %s gets a spent token back after another sign-in let it go', async (url, status) => {
    const token = issueToken();
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(Date.now() + 30 * DAY_MS);
    const rotated = await post('/auth/app/refresh', { refreshToken: token });
    expect(rotated.statusCode).toBe(200);
    vi.setSystemTime(Date.now() + 31 * DAY_MS);
    issueToken({ deviceName: 'iPhone' });
    const replay = await post(url, { refreshToken: token });
    expect(replay.statusCode).toBe(status);
    const successor = await post('/auth/app/refresh', { refreshToken: rotated.json().refreshToken });
    expect(successor.statusCode).toBe(400);
    expect(tokens.list().map((record) => record.deviceName)).toEqual(['iPhone']);
  });

  it('re-grants a rotated token presented again within the overlap', async () => {
    const token = issueToken();
    const first = await post('/auth/app/refresh', { refreshToken: token });
    const lost = first.json().refreshToken;
    const again = await post('/auth/app/refresh', { refreshToken: token });
    expect(again.statusCode).toBe(200);
    const body = again.json();
    expect(body.refreshToken).not.toBe(lost);
    expect(verifyToken(body.accessToken, runtime, { expected: 'access', familyStatus: () => succeed(true) }).success).toBe(true);
    const stale = await post('/auth/app/refresh', { refreshToken: lost });
    expect(stale.statusCode).toBe(400);
    expect(tokens.list()).toHaveLength(0);
  });

  it('still revokes a re-grant whose factors no longer satisfy the live auth mode', async () => {
    const token = issueToken();
    await post('/auth/app/refresh', { refreshToken: token });
    runtime = enabledRuntime('both');
    const again = await post('/auth/app/refresh', { refreshToken: token });
    expect(again.statusCode).toBe(400);
    expect(again.json().error).toBe('invalid_grant');
    expect(tokens.list()).toHaveLength(0);
  });

  it('revokes a drifted re-grant at the instant its rotation was refused', () => {
    const issued = tokens.issue({
      deviceName: 'Pixel', factors: { google: false, password: true },
      fingerprint: credentialFingerprint(runtime),
    });
    const rotatedAt = issued.record.expiresAt - 1000;
    if (isFail(tokens.rotate(issued.token, rotatedAt))) throw new Error('expected rotation');
    const presentedAt = rotatedAt + ROTATION_OVERLAP_MS;
    runtime = enabledRuntime('both');
    vi.spyOn(Date, 'now').mockReturnValueOnce(presentedAt).mockReturnValue(presentedAt + 1);
    const refused = rotateTokens(issued.token, { tokens, runtime, state });
    expect(isFail(refused) && refused.message).toBe('invalid_grant');
    expect(tokens.list(presentedAt + 1)).toHaveLength(0);
  });

  it('refuses a token minted against different credentials', async () => {
    const token = issueToken({ fingerprint: 'stale-fingerprint' });
    const res = await post('/auth/app/refresh', { refreshToken: token });
    expect(res.statusCode).toBe(400);
    expect(res.json().error).toBe('invalid_grant');
    expect(tokens.list()).toHaveLength(0);
  });

  it('refuses a token whose factors no longer satisfy the live auth mode', async () => {
    const token = issueToken();
    runtime = enabledRuntime('both');
    const res = await post('/auth/app/refresh', { refreshToken: token });
    expect(res.statusCode).toBe(400);
    expect(res.json().error).toBe('invalid_grant');
  });

  it('rotates into a token that lives as long as the live config says', async () => {
    const app7 = { enabled: true, redirectUris: [REDIRECT], refreshTokenTtlDays: 7 };
    runtime = fakePortalRuntime({ portal: fakePortalConfig({ authMode: 'password', app: app7 }) });
    const token = issueToken();
    const res = await post('/auth/app/refresh', { refreshToken: token });
    expect(res.statusCode).toBe(200);
    const [rotated] = tokens.list();
    expect(rotated.expiresAt - rotated.issuedAt).toBe(7 * DAY_MS);
  });

  describe('issue-time reservation', () => {
    const accessOptions = (): Parameters<typeof verifyToken>[2] => (
      { expected: 'access', familyStatus: () => succeed(true), state }
    );

    it('answers 503 without rotating when no issue time can be reserved', async () => {
      const token = issueToken();
      vi.spyOn(state, 'issueTime').mockReturnValueOnce(fail('Session state is unavailable'));
      const refused = await post('/auth/app/refresh', { refreshToken: token });
      expect(refused.statusCode).toBe(503);
      expect(refused.json()).toEqual({ error: SESSION_NOT_ISSUED });
      expect(mockLogger.warn).toHaveBeenCalledWith(
        expect.any(String), { event: 'refresh-deferred' },
      );
      passOverlap();
      const retry = await post('/auth/app/refresh', { refreshToken: token });
      expect(retry.statusCode).toBe(200);
    });

    it('refuses an unknown refresh token without writing the session epoch', async () => {
      const before = readFileSync(epochPath, 'utf8');
      const issueTime = vi.spyOn(state, 'issueTime');
      const res = await post('/auth/app/refresh', { refreshToken: 'nope' });
      expect(res.json().error).toBe('invalid_grant');
      expect(issueTime).not.toHaveBeenCalled();
      expect(readFileSync(epochPath, 'utf8')).toBe(before);
    });

    it('mints an access token the session state accepts while the epoch is ahead of the clock', async () => {
      const raised = epoch.bump(Date.now() + MINUTE_MS);
      if (isFail(raised)) throw new Error(raised.message);
      const res = await post('/auth/app/refresh', { refreshToken: issueToken() });
      expect(res.statusCode).toBe(200);
      expect(verifyToken(res.json().accessToken, runtime, accessOptions()).success).toBe(true);
    });

    it('leaves the token unrotated when the reservation fails, even if a lookup would miss it', async () => {
      const token = issueToken();
      vi.spyOn(AppTokenStore.prototype, 'findByToken').mockReturnValue(undefined);
      vi.spyOn(state, 'issueTime').mockReturnValueOnce(fail('Session state is unavailable'));
      const refused = await post('/auth/app/refresh', { refreshToken: token });
      expect(refused.statusCode).toBe(503);
      passOverlap();
      const retry = await post('/auth/app/refresh', { refreshToken: token });
      expect(retry.statusCode).toBe(200);
    });

    it('revokes the family of a replayed token even while no issue time can be reserved', async () => {
      const token = issueToken();
      const first = await post('/auth/app/refresh', { refreshToken: token });
      expect(first.statusCode).toBe(200);
      passOverlap();
      const issueTime = vi.spyOn(state, 'issueTime').mockReturnValue(fail('Session state is unavailable'));
      const replay = await post('/auth/app/refresh', { refreshToken: token });
      expect(replay.statusCode).toBe(400);
      expect(replay.json().error).toBe('invalid_grant');
      expect(issueTime).not.toHaveBeenCalled();
      expect(tokens.list()).toHaveLength(0);
    });

    it('refuses a signed-out token without writing the session epoch', async () => {
      const token = issueToken();
      await post('/auth/app/revoke', { refreshToken: token });
      const before = readFileSync(epochPath, 'utf8');
      const issueTime = vi.spyOn(state, 'issueTime');
      const res = await post('/auth/app/refresh', { refreshToken: token });
      expect(res.json().error).toBe('invalid_grant');
      expect(issueTime).not.toHaveBeenCalled();
      expect(readFileSync(epochPath, 'utf8')).toBe(before);
    });

    it('refuses a token minted against different credentials without writing the session epoch', async () => {
      const token = issueToken({ fingerprint: 'stale-fingerprint' });
      const before = readFileSync(epochPath, 'utf8');
      const issueTime = vi.spyOn(state, 'issueTime');
      const res = await post('/auth/app/refresh', { refreshToken: token });
      expect(res.json().error).toBe('invalid_grant');
      expect(issueTime).not.toHaveBeenCalled();
      expect(readFileSync(epochPath, 'utf8')).toBe(before);
      expect(tokens.list()).toHaveLength(0);
    });
  });

  it('revokes a refresh token and everything issued alongside it', async () => {
    const token = issueToken();
    const res = await post('/auth/app/revoke', { refreshToken: token });
    expect(res.statusCode).toBe(200);
    expect(res.json().ok).toBe(true);
    expect(tokens.list()).toHaveLength(0);
  });

  it('answers a revoke the same way for a token that never existed', async () => {
    const res = await post('/auth/app/revoke', { refreshToken: 'never-issued' });
    expect(res.statusCode).toBe(200);
    expect(res.json().ok).toBe(true);
  });

  it('answers a revoke without a token the same way', async () => {
    const res = await post('/auth/app/revoke', {});
    expect(res.statusCode).toBe(200);
    expect(res.json().ok).toBe(true);
  });

  describe('when the token file cannot be read', () => {
    const tokensPath = '/data/app-tokens.json';

    beforeEach(async () => {
      await app.close();
      const fileSystem = new FakeFileSystem();
      const seeded = new AppTokenStore(fileSystem, tokensPath);
      tokens = seeded;
      unreadableToken = issueToken();
      fileSystem.forcedFailures.set('openForRead', 'EACCES');
      app = Fastify({ logger: false });
      registerAppRefreshRoutes(app, { live: () => runtime, openTokens: () => seeded, state });
      await app.ready();
    });

    it('answers a revoke with 500 instead of claiming the token is gone', async () => {
      const res = await post('/auth/app/revoke', { refreshToken: unreadableToken });
      expect(res.statusCode).toBe(500);
      expect(res.body).not.toContain('"ok":true');
    });

    it('answers a refresh with 500', async () => {
      const res = await post('/auth/app/refresh', { refreshToken: unreadableToken });
      expect(res.statusCode).toBe(500);
    });

    it('still answers a revoke without a token the same way', async () => {
      const res = await post('/auth/app/revoke', {});
      expect(res.statusCode).toBe(200);
      expect(res.json().ok).toBe(true);
    });
  });
});
