import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import Fastify, { type FastifyInstance, type LightMyRequestResponse } from 'fastify';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { registerAppRefreshRoutes } from '../../src/Portal/AppRefreshRoutes.js';
import {
  AppTokenStore, ROTATION_OVERLAP_MS, type TokenGrant,
} from '../../src/Portal/AppTokenStore.js';
import { credentialFingerprint, type IPortalRuntime } from '../../src/Portal/PortalRuntime.js';
import { verifyToken } from '../../src/Portal/PortalTokenAuth.js';
import { fail, succeed } from '../../src/Types/Index.js';
import createNodeFileSystem from '../../src/Storage/NodeFileSystem.js';
import { fakePortalConfig, fakePortalRuntime } from '../helpers/portalFactories.js';
import FakeFileSystem from '../storage/FakeFileSystem.js';

const REDIRECT = 'bankimporter://auth';
const DAY_MS = 24 * 60 * 60 * 1000;

let app: FastifyInstance;
let tokens: AppTokenStore;
let runtime: IPortalRuntime;
let dir: string;
let unreadableToken: string;
let failIssue: boolean;
let issueAt: number;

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
    failIssue = false;
    issueAt = 0;
    app = Fastify({ logger: false });
    registerAppRefreshRoutes(app, {
      live: () => runtime,
      openTokens,
      issueTime: () => (failIssue ? fail('unavailable') : succeed(issueAt || Date.now())),
    });
    await app.ready();
  });
  afterEach(async () => {
    vi.useRealTimers();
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

  it('returns 500 when the durable issue-time source fails, then retries', async () => {
    const token = issueToken();
    failIssue = true;
    const res = await post('/auth/app/refresh', { refreshToken: token });
    expect(res.statusCode).toBe(500);
    expect(res.json().error).toBe('Token issuance failed');
    failIssue = false;
    const retry = await post('/auth/app/refresh', { refreshToken: token });
    expect(retry.statusCode).toBe(200);
  });

  it('mints the rotated access token at the durable issue time', async () => {
    const token = issueToken();
    issueAt = Date.now() + 60_000;
    const res = await post('/auth/app/refresh', { refreshToken: token });
    expect(res.statusCode).toBe(200);
    const checked = verifyToken(res.json().accessToken, runtime, {
      expected: 'access', familyStatus: () => succeed(true),
    });
    if (!checked.success) throw new Error(checked.message);
    expect(checked.data.iat).toBe(issueAt);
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
      registerAppRefreshRoutes(app, { live: () => runtime, openTokens: () => seeded });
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
