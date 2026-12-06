import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import Fastify, { type FastifyInstance, type LightMyRequestResponse } from 'fastify';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { AppAuthCodes, type AuthCodeInput } from '../../src/Portal/AppAuthCodes.js';
import { AppTokenStore } from '../../src/Portal/AppTokenStore.js';
import { MINUTE_MS, registerAppTokenRoutes } from '../../src/Portal/AppTokenRoutes.js';
import { credentialFingerprint, type IPortalRuntime } from '../../src/Portal/PortalRuntime.js';
import { SESSION_NOT_ISSUED } from '../../src/Portal/PortalSession.js';
import { verifyToken } from '../../src/Portal/PortalTokenAuth.js';
import type SessionEpochStore from '../../src/Portal/SessionEpochStore.js';
import type SessionState from '../../src/Portal/SessionState.js';
import { fail, isFail, succeed } from '../../src/Types/Index.js';
import createNodeFileSystem from '../../src/Storage/NodeFileSystem.js';
import openSessionState from '../helpers/openSessionState.js';
import { fakePortalConfig, fakePortalRuntime } from '../helpers/portalFactories.js';

const REDIRECT = 'bankimporter://auth';
const VERIFIER = 'dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk';
const CHALLENGE = 'E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM';
const DAY_MS = 24 * 60 * 60 * 1000;

let app: FastifyInstance;
let codes: AppAuthCodes;
let tokens: AppTokenStore;
let runtime: IPortalRuntime;
let dir: string;
let state: SessionState;
let epoch: SessionEpochStore;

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
 * Builds an app-enabled runtime whose refresh tokens live a given number of days.
 * @param days - The configured refresh-token lifetime.
 * @returns Portal runtime fixture.
 */
function runtimeWithLifetime(days: number): IPortalRuntime {
  const app = { enabled: true, redirectUris: [REDIRECT], refreshTokenTtlDays: days };
  const portal = fakePortalConfig({ authMode: 'password', app });
  return fakePortalRuntime({ portal });
}

/**
 * Mints an authorization code bound to the RFC test challenge.
 * @param overrides - Fields to override on the minted code.
 * @returns The minted code string.
 */
function mintCode(overrides: Partial<AuthCodeInput> = {}): string {
  const fingerprint = credentialFingerprint(runtime);
  const input: AuthCodeInput = {
    challenge: CHALLENGE,
    redirectUri: REDIRECT,
    factors: { google: false, password: true },
    fingerprint,
    deviceName: 'Pixel',
    ...overrides,
  };
  const record = codes.mint(input);
  return record.code;
}

/**
 * Posts a token request.
 * @param body - Request body to send.
 * @returns The Fastify inject response.
 */
async function post(body: Record<string, unknown>): Promise<LightMyRequestResponse> {
  return app.inject({ method: 'POST', url: '/auth/app/token', payload: body });
}

describe('AppTokenRoutes', () => {
  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), 'app-tokens-'));
    runtime = enabledRuntime();
    codes = new AppAuthCodes();
    const path = join(dir, 'app-tokens.json');
    tokens = new AppTokenStore(createNodeFileSystem(), path);
    const openTokens = (ttlDays: number): AppTokenStore =>
      new AppTokenStore(createNodeFileSystem(), path, ttlDays);
    ({ state, epoch } = openSessionState(dir));
    app = Fastify({ logger: false });
    registerAppTokenRoutes(app, { live: () => runtime, codes, openTokens, state });
    await app.ready();
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    await app.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it('reports 503 when app sign-in is disabled', async () => {
    runtime = fakePortalRuntime();
    const res = await post({ code: 'x', code_verifier: VERIFIER, redirect_uri: REDIRECT });
    expect(res.statusCode).toBe(503);
  });

  it('rejects a body missing the verifier', async () => {
    const res = await post({ code: 'x', redirect_uri: REDIRECT });
    expect(res.statusCode).toBe(400);
    expect(res.json().error).toBe('invalid_request');
  });

  it('rejects an oversized field', async () => {
    const code = 'a'.repeat(513);
    const res = await post({ code, code_verifier: VERIFIER, redirect_uri: REDIRECT });
    expect(res.json().error).toBe('invalid_request');
  });

  it('rejects an unknown code', async () => {
    const res = await post({ code: 'nope', code_verifier: VERIFIER, redirect_uri: REDIRECT });
    expect(res.statusCode).toBe(400);
    expect(res.json().error).toBe('invalid_grant');
  });

  it('rejects a redirect URI the code was not bound to', async () => {
    const code = mintCode();
    const res = await post({ code, code_verifier: VERIFIER, redirect_uri: 'other://x' });
    expect(res.json().error).toBe('invalid_grant');
  });

  it('rejects a verifier that does not prove the challenge', async () => {
    const code = mintCode();
    const wrong = 'x'.repeat(43);
    const res = await post({ code, code_verifier: wrong, redirect_uri: REDIRECT });
    expect(res.json().error).toBe('invalid_grant');
  });

  it('does not spend a code on a bad redirect URI', async () => {
    const code = mintCode();
    await post({ code, code_verifier: VERIFIER, redirect_uri: 'other://x' });
    const retry = await post({ code, code_verifier: VERIFIER, redirect_uri: REDIRECT });
    expect(retry.statusCode).toBe(200);
  });

  it('does not spend a code on a bad verifier', async () => {
    const code = mintCode();
    await post({ code, code_verifier: 'x'.repeat(43), redirect_uri: REDIRECT });
    const retry = await post({ code, code_verifier: VERIFIER, redirect_uri: REDIRECT });
    expect(retry.statusCode).toBe(200);
  });

  it('rejects a code minted under different credentials', async () => {
    const code = mintCode({ fingerprint: 'stale-fingerprint' });
    const res = await post({ code, code_verifier: VERIFIER, redirect_uri: REDIRECT });
    expect(res.json().error).toBe('invalid_grant');
  });

  it('rejects factors that no longer satisfy the live auth mode', async () => {
    const code = mintCode();
    runtime.authMode = 'both';
    const res = await post({ code, code_verifier: VERIFIER, redirect_uri: REDIRECT });
    expect(res.json().error).toBe('invalid_grant');
  });

  it('exchanges a valid code for a token pair', async () => {
    const code = mintCode();
    const res = await post({ code, code_verifier: VERIFIER, redirect_uri: REDIRECT });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.tokenType).toBe('Bearer');
    expect(body.expiresIn).toBe(900);
    expect(body.refreshToken.length).toBeGreaterThan(20);
    expect(body.sessionId.length).toBe(22);
  });

  it('mints an access token that only the access transport accepts', async () => {
    const code = mintCode();
    const res = await post({ code, code_verifier: VERIFIER, redirect_uri: REDIRECT });
    const accessToken = res.json().accessToken;
    const accepted = verifyToken(accessToken, runtime, { expected: 'access', familyStatus: () => succeed(true) });
    const rejected = verifyToken(accessToken, runtime, { expected: 'cookie' });
    expect(accepted.success).toBe(true);
    expect(rejected.success).toBe(false);
  });

  it('refuses a second exchange of the same code', async () => {
    const code = mintCode();
    await post({ code, code_verifier: VERIFIER, redirect_uri: REDIRECT });
    const res = await post({ code, code_verifier: VERIFIER, redirect_uri: REDIRECT });
    expect(res.json().error).toBe('invalid_grant');
  });

  it('revokes the tokens the first exchange handed out when a code is replayed', async () => {
    const code = mintCode();
    const first = await post({ code, code_verifier: VERIFIER, redirect_uri: REDIRECT });
    const refreshToken = first.json().refreshToken;
    await post({ code, code_verifier: VERIFIER, redirect_uri: REDIRECT });
    const found = tokens.findByToken(refreshToken);
    expect(found?.revokedAt).toBeGreaterThan(0);
  });

  describe('issue-time reservation', () => {
    it('reserves no issue time for a code that fails validation', async () => {
      const issueTime = vi.spyOn(state, 'issueTime');
      const code = mintCode();
      await post({ code, code_verifier: 'x'.repeat(43), redirect_uri: REDIRECT });
      expect(issueTime).not.toHaveBeenCalled();
    });

    it('answers 503 and leaves the code redeemable once when no issue time can be reserved', async () => {
      vi.spyOn(state, 'issueTime').mockReturnValueOnce(fail('Session state is unavailable'));
      const body = { code: mintCode(), code_verifier: VERIFIER, redirect_uri: REDIRECT };
      const refused = await post(body);
      expect(refused.statusCode).toBe(503);
      expect(refused.json()).toEqual({ error: SESSION_NOT_ISSUED });
      expect(tokens.list()).toHaveLength(0);
      const retry = await post(body);
      expect(retry.statusCode).toBe(200);
      const replay = await post(body);
      expect(replay.json().error).toBe('invalid_grant');
    });

    it('mints an access token the session state accepts while the epoch is ahead of the clock', async () => {
      const raised = epoch.bump(Date.now() + MINUTE_MS);
      if (isFail(raised)) throw new Error(raised.message);
      const res = await post({ code: mintCode(), code_verifier: VERIFIER, redirect_uri: REDIRECT });
      expect(res.statusCode).toBe(200);
      const options = { expected: 'access' as const, familyStatus: () => succeed(true), state };
      expect(verifyToken(res.json().accessToken, runtime, options).success).toBe(true);
    });
  });

  describe('the refresh-token lifetime', () => {
    it('issues a token that lives as long as the live config says', async () => {
      runtime = runtimeWithLifetime(7);
      const res = await post({ code: mintCode(), code_verifier: VERIFIER, redirect_uri: REDIRECT });
      expect(res.statusCode).toBe(200);
      const [record] = tokens.list();
      expect(record.expiresAt - record.issuedAt).toBe(7 * DAY_MS);
    });

    it('gives the next token a lifetime changed after start, and keeps the old one', async () => {
      runtime = runtimeWithLifetime(7);
      await post({ code: mintCode(), code_verifier: VERIFIER, redirect_uri: REDIRECT });
      runtime = runtimeWithLifetime(30);
      await post({ code: mintCode(), code_verifier: VERIFIER, redirect_uri: REDIRECT });
      const lifetimes = tokens.list().map((record) => record.expiresAt - record.issuedAt);
      expect(lifetimes).toEqual([7 * DAY_MS, 30 * DAY_MS]);
    });
  });
});
