/**
 * Logout ends the session on the server, not only in the browser: a cookie
 * copied before logout is refused afterwards, a store outage falls back to the
 * epoch, and a repeated logout never ends sessions issued in between.
 */
import { rmSync } from 'node:fs';

import type { FastifyInstance, LightMyRequestResponse } from 'fastify';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { mockLogger } = vi.hoisted(() => ({
  mockLogger: { info: vi.fn(), debug: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

vi.mock('../../src/Logger/Index.js', () => ({
  getLogger: () => mockLogger,
  createLogger: vi.fn(),
  getLogBuffer: vi.fn(),
  deriveLogFormat: vi.fn(() => 'words'),
}));

const { default: PortalConfigStore } = await import('../../src/Portal/PortalConfigStore.js');
const { buildPortal } = await import('../../src/Portal/PortalServer.js');
const { LOGOUT_MAX } = await import('../../src/Portal/PortalRateLimit.js');
const { COOKIE_TTL_MS } = await import('../../src/Portal/PortalSession.js');
const { default: SessionState } = await import('../../src/Portal/SessionState.js');
const { fail } = await import('../../src/Types/Index.js');
const { fakeImporterConfig } = await import('../helpers/factories.js');
const { default: isolateSessionStores } = await import('../helpers/isolateSessionStores.js');
const {
  fakePortalConfig, fakePortalRuntime, PORTAL_TEST_PASSWORD, seedConfigDir,
} = await import('../helpers/portalFactories.js');

const REDIRECT = 'bankimporter://auth';
const CHALLENGE = 'E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM';
const SECOND_MS = 1000;
const NOT_RECORDED = { error: 'Logout could not be recorded' };
const CONSENT_PREFIX = '/approve.html?';

let app: FastifyInstance;
let dir: string;
let restoreStores: () => void;

/**
 * Logs in with the seeded password and returns the session cookie.
 * @returns The portal_session cookie value.
 */
async function loginCookie(): Promise<string> {
  const res = await app.inject({
    method: 'POST', url: '/auth/login', payload: { password: PORTAL_TEST_PASSWORD },
  });
  expect(res.statusCode).toBe(200);
  const value = res.cookies.find((c) => c.name === 'portal_session')?.value;
  if (value === undefined) throw new Error('login set no cookie');
  return value;
}

/**
 * Posts a logout, presenting a cookie when one is given.
 * @param cookie - The portal_session value to present, if any.
 * @returns The logout response.
 */
async function logout(cookie?: string): Promise<LightMyRequestResponse> {
  const cookies: Record<string, string> = cookie === undefined ? {} : { portal_session: cookie };
  return await app.inject({ method: 'POST', url: '/auth/logout', cookies });
}

/**
 * Whether a reply clears the portal_session cookie.
 * @param res - Inject response.
 * @returns True when Set-Cookie expires portal_session.
 */
function clearsSession(res: LightMyRequestResponse): boolean {
  const header = res.headers['set-cookie'];
  const entries = Array.isArray(header) ? header : [String(header)];
  const cleared = entries.find((entry) => entry.startsWith('portal_session='));
  return cleared !== undefined && /max-age=0|expires=thu, 01 jan 1970/i.test(cleared);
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
  const query = new URLSearchParams({
    redirect_uri: REDIRECT, code_challenge: CHALLENGE,
    code_challenge_method: 'S256', state: 'state-123',
  }).toString();
  const asked = await app.inject({
    method: 'GET', url: `/auth/app/authorize?${query}`, cookies: { portal_session: cookie },
  });
  const location = String(asked.headers.location);
  if (!location.startsWith(CONSENT_PREFIX)) return location;
  const approved = await app.inject({
    method: 'GET', url: `/auth/app/authorize?${location.slice(CONSENT_PREFIX.length)}`,
    cookies: { portal_session: cookie },
  });
  return String(approved.headers.location);
}

/** Makes the revocation store refuse every write. */
function failRevocation(): void {
  vi.spyOn(SessionState.prototype, 'revoke').mockReturnValue(fail('store unavailable'));
}

describe('POST /auth/logout', () => {
  beforeEach(async () => {
    const portal = fakePortalConfig({ app: { enabled: true, redirectUris: [REDIRECT] } });
    const seed = seedConfigDir(fakeImporterConfig({ portal }));
    dir = seed.dir;
    restoreStores = isolateSessionStores(dir);
    app = await buildPortal(fakePortalRuntime({ portal }), new PortalConfigStore(seed.path));
  });

  afterEach(async () => {
    await app.close();
    rmSync(dir, { recursive: true, force: true });
    restoreStores();
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.clearAllMocks();
  });

  it('answers 200 and clears the cookie when no session is presented', async () => {
    const revoke = vi.spyOn(SessionState.prototype, 'revoke');
    const res = await logout();
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ ok: true });
    expect(clearsSession(res)).toBe(true);
    expect(revoke).not.toHaveBeenCalled();
  });

  it('treats a tampered cookie as no session', async () => {
    const cookie = await loginCookie();
    const revoke = vi.spyOn(SessionState.prototype, 'revoke');
    const flipped = cookie.endsWith('0') ? '1' : '0';
    const res = await logout(`${cookie.slice(0, -1)}${flipped}`);
    expect(res.statusCode).toBe(200);
    expect(revoke).not.toHaveBeenCalled();
    expect(await apiStatus(cookie)).toBe(200);
  });

  it('refuses a cookie replayed after logout', async () => {
    const cookie = await loginCookie();
    expect(await authorizeEnd(cookie)).toMatch(/^bankimporter:\/\/auth\?code=/);
    const res = await logout(cookie);
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ ok: true });
    expect(clearsSession(res)).toBe(true);
    expect(await apiStatus(cookie)).toBe(401);
    expect(await authorizeEnd(cookie)).toMatch(/^\/\?next=/);
  });

  it('falls back to the epoch when the revocation cannot be recorded', async () => {
    const cookie = await loginCookie();
    failRevocation();
    const res = await logout(cookie);
    expect(res.statusCode).toBe(200);
    expect(await apiStatus(cookie)).toBe(401);
    expect(mockLogger.warn).toHaveBeenCalledWith(
      'Logout fell back to the session epoch', { event: 'logout-fallback-epoch' },
    );
  });

  it('answers 503 and still clears the cookie when nothing can be recorded', async () => {
    const cookie = await loginCookie();
    failRevocation();
    vi.spyOn(SessionState.prototype, 'bumpPast').mockReturnValue(fail('epoch unavailable'));
    const res = await logout(cookie);
    expect(res.statusCode).toBe(503);
    expect(res.json()).toEqual(NOT_RECORDED);
    expect(clearsSession(res)).toBe(true);
    expect(mockLogger.error).toHaveBeenCalledWith(
      'Logout could not be recorded', { event: 'logout-failed' },
    );
  });

  it('keeps a later session when an old cookie logs out again', async () => {
    const old = await loginCookie();
    expect((await logout(old)).statusCode).toBe(200);
    const later = await loginCookie();
    expect((await logout(old)).statusCode).toBe(200);
    expect(await apiStatus(later)).toBe(200);
  });

  it('keeps a later session when a fallback logout repeats', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(Date.now());
    failRevocation();
    const old = await loginCookie();
    expect((await logout(old)).statusCode).toBe(200);
    vi.setSystemTime(Date.now() + SECOND_MS);
    const later = await loginCookie();
    vi.setSystemTime(Date.now() + SECOND_MS);
    expect((await logout(old)).statusCode).toBe(200);
    expect(await apiStatus(later)).toBe(200);
  });

  it('keeps a session issued before a first fallback logout of an older one', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(Date.now());
    const old = await loginCookie();
    const sibling = await loginCookie();
    vi.setSystemTime(Date.now() + SECOND_MS);
    failRevocation();
    expect((await logout(old)).statusCode).toBe(200);
    expect(await apiStatus(old)).toBe(401);
    expect(await apiStatus(sibling)).toBe(200);
  });

  it.each([
    ['on time', 0],
    ['while the clock runs past its expiry', COOKIE_TTL_MS + SECOND_MS],
    ['while the clock runs far past its expiry', 10 * COOKIE_TTL_MS],
  ])('keeps a cookie signed out %s dead once the clock is back', async (_when, skew) => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const start = Date.now();
    vi.setSystemTime(start);
    const cookie = await loginCookie();
    vi.setSystemTime(start + skew);
    expect((await logout(cookie)).statusCode).toBe(200);
    vi.setSystemTime(start + SECOND_MS);
    expect(await apiStatus(cookie)).toBe(401);
  });

  it('keeps a skewed logout dead after a later write prunes its record', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const start = Date.now();
    vi.setSystemTime(start);
    const first = await loginCookie();
    const second = await loginCookie();
    const untouched = await loginCookie();
    vi.setSystemTime(start + COOKIE_TTL_MS + SECOND_MS);
    expect((await logout(first)).statusCode).toBe(200);
    expect((await logout(second)).statusCode).toBe(200);
    vi.setSystemTime(start + SECOND_MS);
    expect(await apiStatus(first)).toBe(401);
    expect(await apiStatus(second)).toBe(401);
    expect(await apiStatus(untouched)).toBe(200);
  });

  it('caps logout at its own rate-limit ceiling', async () => {
    const res = await logout();
    expect(Number(res.headers['x-ratelimit-limit'])).toBe(LOGOUT_MAX);
  });

  it('leaves an access token usable when it is presented as the cookie', async () => {
    const issued = await app.inject({
      method: 'POST', url: '/auth/token', payload: { password: PORTAL_TEST_PASSWORD },
    });
    const token = (issued.json() as { token: string }).token;
    expect((await logout(token)).statusCode).toBe(200);
    const res = await app.inject({
      method: 'GET', url: '/api/config', headers: { authorization: `Bearer ${token}` },
    });
    expect(res.statusCode).toBe(200);
  });
});
