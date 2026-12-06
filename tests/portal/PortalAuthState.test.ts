import { createHmac } from 'node:crypto';
import { rmSync } from 'node:fs';

import type { FastifyInstance, LightMyRequestResponse } from 'fastify';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import PortalConfigStore from '../../src/Portal/PortalConfigStore.js';
import { credentialFingerprint } from '../../src/Portal/PortalRuntime.js';
import { COOKIE_TTL_MS, createSession, readSession } from '../../src/Portal/PortalSession.js';
import { buildPortal } from '../../src/Portal/PortalServer.js';
import SessionEpochStore from '../../src/Portal/SessionEpochStore.js';
import SessionRevocationStore from '../../src/Portal/SessionRevocationStore.js';
import SessionState from '../../src/Portal/SessionState.js';
import createNodeFileSystem from '../../src/Storage/NodeFileSystem.js';
import { fail, isFail, isSuccess } from '../../src/Types/Index.js';
import { fakeImporterConfig } from '../helpers/factories.js';
import isolateSessionStores from '../helpers/isolateSessionStores.js';
import {
  fakeGoogleConfig, fakePortalConfig, fakePortalRuntime, PORTAL_TEST_PASSWORD, seedConfigDir,
} from '../helpers/portalFactories.js';

const REDIRECT = 'bankimporter://auth';
const CHALLENGE = 'E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM';
const ALLOWED_EMAIL = 'allowed@example.com';
const ELEVEN_HOURS_MS = 11 * 60 * 60 * 1000;
const MINUTE_MS = 60 * 1000;
const NOT_ISSUED = { error: 'Session could not be issued' };
const CONSENT_PREFIX = '/approve.html?';
const LOGIN_BOUNCE = /^\/\?next=/;

let app: FastifyInstance;
let dir: string;
let runtime: ReturnType<typeof fakePortalRuntime>;

/**
 * Logs in with the seeded password and returns the session cookie.
 * @returns The portal_session cookie value.
 */
async function loginCookie(): Promise<string> {
  const res = await app.inject({
    method: 'POST', url: '/auth/login', payload: { password: PORTAL_TEST_PASSWORD },
  });
  expect(res.statusCode).toBe(200);
  return res.cookies[0].value;
}

/**
 * Revokes one session by its signed jti.
 * @param cookie - Signed portal cookie.
 */
function revokeCookie(cookie: string): void {
  const session = readSession(cookie, runtime.sessionSecret);
  if (!isSuccess(session)) throw new Error(session.message);
  const { jti, iat, expires } = session.data;
  if (jti === undefined || iat === undefined) throw new Error('missing session identity');
  const store = new SessionRevocationStore(
    createNodeFileSystem(), process.env.SESSION_REVOCATIONS_PATH ?? '',
  );
  const revoked = store.revoke(jti, expires, { iat, now: Date.now() });
  if (isFail(revoked)) throw new Error(revoked.message);
}

/**
 * Builds the app-authorize URL for the enabled test app.
 * @returns The URL with valid PKCE parameters.
 */
function authorizeUrl(): string {
  const params = new URLSearchParams({
    redirect_uri: REDIRECT,
    code_challenge: CHALLENGE,
    code_challenge_method: 'S256',
    state: 'state-123',
  });
  return `/auth/app/authorize?${params.toString()}`;
}

/**
 * Picks the portal_session value out of a reply's Set-Cookie header.
 * @param res - Inject response.
 * @returns The cookie value, or undefined when none was set.
 */
function sessionCookieOf(res: LightMyRequestResponse): string | undefined {
  return res.cookies.find((c) => c.name === 'portal_session')?.value;
}

/**
 * Logs in with the seeded password, presenting a prior cookie when given.
 * @param prior - Cookie the browser already holds, if any.
 * @returns The login response.
 */
async function loginWith(prior?: string): Promise<LightMyRequestResponse> {
  const cookies: Record<string, string> = prior === undefined ? {} : { portal_session: prior };
  return await app.inject({
    method: 'POST', url: '/auth/login', cookies, payload: { password: PORTAL_TEST_PASSWORD },
  });
}

/**
 * Returns the session cookie a successful password login grants.
 * @param prior - Cookie the browser already holds, if any.
 * @returns The new portal_session cookie value.
 */
async function passwordCookie(prior?: string): Promise<string> {
  const res = await loginWith(prior);
  expect(res.statusCode).toBe(200);
  const value = sessionCookieOf(res);
  if (value === undefined) throw new Error('login set no cookie');
  return value;
}

/**
 * Calls a guarded API route with a cookie.
 * @param cookie - The portal_session value to present.
 * @returns HTTP status of GET /api/config.
 */
async function apiStatus(cookie: string): Promise<number> {
  const res = await app.inject({
    method: 'GET', url: '/api/config', cookies: { portal_session: cookie },
  });
  return res.statusCode;
}

/**
 * Walks the app-authorize consent with a cookie and returns where it ends.
 * @param cookie - The portal_session value to present.
 * @returns The login bounce, or where the approved consent redirects.
 */
async function authorizeEnd(cookie: string): Promise<string> {
  const asked = await app.inject({
    method: 'GET', url: authorizeUrl(), cookies: { portal_session: cookie },
  });
  const location = String(asked.headers.location);
  if (!location.startsWith(CONSENT_PREFIX)) return location;
  const approved = await app.inject({
    method: 'GET', url: `/auth/app/authorize?${location.slice(CONSENT_PREFIX.length)}`,
    cookies: { portal_session: cookie },
  });
  return String(approved.headers.location);
}

/**
 * Builds a validly signed cookie in the format without jti/iat.
 * @returns Signed legacy cookie carrying only the Google factor.
 */
function legacyGoogleCookie(): string {
  const payload = {
    google: true, password: false, email: ALLOWED_EMAIL,
    expires: Date.now() + 60 * 60 * 1000,
    fingerprint: credentialFingerprint(runtime), typ: 'cookie',
  };
  const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
  const sig = createHmac('sha256', runtime.sessionSecret).update(body).digest('hex');
  return `${body}.${sig}`;
}

/**
 * Builds an id_token JWT for the stubbed Google token exchange.
 * @param email - Email claim to embed.
 * @returns Compact JWT string.
 */
function jwtWithEmail(email: string): string {
  const claims = {
    email, email_verified: true, iss: 'https://accounts.google.com',
    aud: fakeGoogleConfig().clientId, exp: Math.floor(Date.now() / 1000) + 3600,
  };
  return `h.${Buffer.from(JSON.stringify(claims)).toString('base64url')}.s`;
}

/**
 * Completes the Google step (Google's token endpoint stubbed).
 * @param prior - Cookie the browser already holds, if any.
 * @returns The callback response.
 */
async function googleCallback(prior?: string): Promise<LightMyRequestResponse> {
  const idToken = jwtWithEmail(ALLOWED_EMAIL);
  const exchange = { ok: true, status: 200, json: () => Promise.resolve({ id_token: idToken }) };
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue(exchange));
  const start = await app.inject({ method: 'GET', url: '/auth/google' });
  const state = start.cookies.find((c) => c.name === 'portal_oauth_state')?.value ?? '';
  const session: Record<string, string> = prior === undefined ? {} : { portal_session: prior };
  return await app.inject({
    method: 'GET', url: `/auth/google/callback?code=ok&state=${state}`,
    cookies: { portal_oauth_state: state, ...session },
  });
}

/**
 * Returns the session cookie a successful Google step grants.
 * @param prior - Cookie the browser already holds, if any.
 * @returns The new portal_session cookie value.
 */
async function googleCookie(prior?: string): Promise<string> {
  const res = await googleCallback(prior);
  expect(res.statusCode).toBe(302);
  const value = sessionCookieOf(res);
  if (value === undefined) throw new Error('callback set no cookie');
  return value;
}

describe('portal auth state wiring', () => {
  beforeEach(async () => {
    const portal = fakePortalConfig({
      app: { enabled: true, redirectUris: [REDIRECT] },
    });
    const seed = seedConfigDir(fakeImporterConfig({ portal }));
    dir = seed.dir;
    runtime = fakePortalRuntime({ portal });
    app = await buildPortal(runtime, new PortalConfigStore(seed.path));
  });

  afterEach(async () => {
    await app.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it('reports a revoked cookie as unauthorized on /auth/status', async () => {
    const cookie = await loginCookie();
    revokeCookie(cookie);
    const res = await app.inject({
      method: 'GET', url: '/auth/status', cookies: { portal_session: cookie },
    });
    expect(res.json()).toMatchObject({
      google: false, password: false, authorized: false,
    });
  });

  it('rejects a revoked bearer token on /api', async () => {
    const issued = await app.inject({
      method: 'POST', url: '/auth/token', payload: { password: PORTAL_TEST_PASSWORD },
    });
    expect(issued.statusCode).toBe(200);
    const token = (issued.json() as { token: string }).token;
    revokeCookie(token);
    const res = await app.inject({
      method: 'GET', url: '/api/config', headers: { authorization: `Bearer ${token}` },
    });
    expect(res.statusCode).toBe(401);
  });

  it('bounces a revoked cookie from /auth/app/authorize to login', async () => {
    const cookie = await loginCookie();
    revokeCookie(cookie);
    const res = await app.inject({
      method: 'GET', url: authorizeUrl(), cookies: { portal_session: cookie },
    });
    expect(res.statusCode).toBe(302);
    expect(String(res.headers.location)).toMatch(/^\/\?next=/);
  });
});

describe('factor grant honours durable session state (both mode)', () => {
  beforeEach(async () => {
    const portal = fakePortalConfig({
      authMode: 'both', google: fakeGoogleConfig(),
      app: { enabled: true, redirectUris: [REDIRECT] },
    });
    const seed = seedConfigDir(fakeImporterConfig({ portal }));
    dir = seed.dir;
    runtime = fakePortalRuntime({ authMode: 'both', portal });
    app = await buildPortal(runtime, new PortalConfigStore(seed.path));
  });

  afterEach(async () => {
    await app.close();
    rmSync(dir, { recursive: true, force: true });
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('accepts a live Google cookie upgraded by the password', async () => {
    const google = await googleCookie();
    const both = await passwordCookie(google);
    expect(await apiStatus(both)).toBe(200);
    expect(await authorizeEnd(both)).toMatch(/^bankimporter:\/\/auth\?code=/);
  });

  it('drops the factor of a revoked Google cookie at password login', async () => {
    const google = await googleCookie();
    revokeCookie(google);
    const laundered = await passwordCookie(google);
    expect(await apiStatus(laundered)).toBe(401);
    expect(await authorizeEnd(laundered)).toMatch(LOGIN_BOUNCE);
  });

  it('drops the factor of a legacy Google cookie at password login', async () => {
    const legacy = legacyGoogleCookie();
    expect(isSuccess(readSession(legacy, runtime.sessionSecret))).toBe(true);
    const laundered = await passwordCookie(legacy);
    expect(await apiStatus(laundered)).toBe(401);
  });

  it('drops the factor of a Google cookie issued before the epoch', async () => {
    const stale = createSession({
      google: true, password: false, email: ALLOWED_EMAIL,
      fingerprint: credentialFingerprint(runtime), typ: 'cookie',
    }, runtime.sessionSecret, { ttlMs: COOKIE_TTL_MS, issuedAt: Date.now() - ELEVEN_HOURS_MS });
    expect(isSuccess(readSession(stale, runtime.sessionSecret))).toBe(true);
    const laundered = await passwordCookie(stale);
    expect(await apiStatus(laundered)).toBe(401);
  });

  it('accepts a live password cookie upgraded at the Google step', async () => {
    const both = await googleCookie(await passwordCookie());
    expect(await apiStatus(both)).toBe(200);
    expect(await authorizeEnd(both)).toMatch(/^bankimporter:\/\/auth\?code=/);
  });

  it('drops the factor of a revoked password cookie at the Google step', async () => {
    const password = await passwordCookie();
    revokeCookie(password);
    const laundered = await googleCookie(password);
    expect(await apiStatus(laundered)).toBe(401);
    expect(await authorizeEnd(laundered)).toMatch(LOGIN_BOUNCE);
  });

  it('answers 503 without a cookie when login cannot reserve an issue time', async () => {
    vi.spyOn(SessionState.prototype, 'issueTime').mockReturnValue(fail('Session state is unavailable'));
    const res = await app.inject({
      method: 'POST', url: '/auth/login', payload: { password: PORTAL_TEST_PASSWORD },
    });
    expect(res.statusCode).toBe(503);
    expect(res.json()).toEqual(NOT_ISSUED);
    expect(sessionCookieOf(res)).toBeUndefined();
  });

  it('answers 503 without a cookie when the Google step cannot reserve an issue time', async () => {
    vi.spyOn(SessionState.prototype, 'issueTime').mockReturnValue(fail('Session state is unavailable'));
    const res = await googleCallback();
    expect(res.statusCode).toBe(503);
    expect(res.json()).toEqual(NOT_ISSUED);
    expect(sessionCookieOf(res)).toBeUndefined();
  });
});

describe('bearer token issuance reserves an issue time', () => {
  let restoreStores: () => void;

  beforeEach(async () => {
    const seed = seedConfigDir();
    dir = seed.dir;
    restoreStores = isolateSessionStores(dir);
    runtime = fakePortalRuntime();
    app = await buildPortal(runtime, new PortalConfigStore(seed.path));
  });

  afterEach(async () => {
    await app.close();
    rmSync(dir, { recursive: true, force: true });
    restoreStores();
    vi.restoreAllMocks();
  });

  /**
   * Requests a bearer token with the seeded password.
   * @returns The token response.
   */
  async function requestToken(): Promise<LightMyRequestResponse> {
    return await app.inject({
      method: 'POST', url: '/auth/token', payload: { password: PORTAL_TEST_PASSWORD },
    });
  }

  it('mints a token the guard accepts while the epoch is ahead of the clock', async () => {
    const epoch = new SessionEpochStore(
      createNodeFileSystem(), process.env.SESSION_EPOCH_PATH ?? '',
    );
    const raised = epoch.bump(Date.now() + MINUTE_MS);
    if (isFail(raised)) throw new Error(raised.message);
    const issued = await requestToken();
    expect(issued.statusCode).toBe(200);
    const token = (issued.json() as { token: string }).token;
    const res = await app.inject({
      method: 'GET', url: '/api/config', headers: { authorization: `Bearer ${token}` },
    });
    expect(res.statusCode).toBe(200);
  });

  it('answers 503 without a token when no issue time can be reserved', async () => {
    vi.spyOn(SessionState.prototype, 'issueTime').mockReturnValue(fail('Session state is unavailable'));
    const res = await requestToken();
    expect(res.statusCode).toBe(503);
    expect(res.json()).toEqual(NOT_ISSUED);
  });
});
